import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Activity, ArrowDown, ArrowUp, ChevronDown, ChevronRight, ChevronUp, Circle, CircleCheck, CircleDashed, CircleHelp, CircleSlash, CircleStop, CircleX, GitBranch, Hand, LoaderCircle, LogIn, MessageCircleQuestionMark, Network, PanelRight, RefreshCw, Signpost, Target, Undo2, Waypoints, File, FileArchive, FileAudio, FileSpreadsheet, FileText, FileVideo, Folder, Image as ImageIcon, NotebookPen, Paperclip, Pause, Pencil, Play, Shuffle, Square, TimerReset, TriangleAlert, X, type LucideIcon } from 'lucide-react';
import { Ico } from '../icons';
import type { AdvisorConfig, AgentRunInfo, AssignmentResult, Attachment, HumanDecision, ModelInfo, PermissionLevel, PreflightItem, ProviderInfo, WorkflowConfig, WorkflowRun, WorkflowStatus } from '../../../core/src/types';
import { fileUrl, hub, useAgentEvents, useDeleted, useHostInfo, useProviders, useThreads, useUsage, useWorkflow, useWorkflows } from '../api';
import { QuotaLine, SwitchChoices } from '../components/AccountSwitch';
import { quotaLeft, quotaText, quotaUsers } from '../quota';
import { profileForInputs, readability, type Reason } from '../../../core/src/readability';
import { decideProblemText, decideProblems } from '../../../core/src/reviewDecide';
import { heldBy } from '../../../core/src/quotaWait';
import { goOn, navigate, pageNow, useWide } from '../App';
import { AgentMap, agentState } from '../components/AgentMap';
import { WorkDetailWindow, WorkPanel, type WorkDetail } from '../components/WorkPanel';
import { GraphWindow, useGraphViews } from '../components/GraphWindow';
import { DamagedRecord } from '../components/Damaged';
import { DeniedActions } from '../components/DeniedActions';
import { AgentTurn } from '../components/AgentTurn';
import { deleteConversation, PreflightList, RunMenu, useMenuKeys } from '../components/RunTools';
import { Replies, type Reply } from '../components/Replies';
import { Outputs } from '../components/Outputs';
import { Approvals, FullAccessBanner, OutsideChanges, WorktreeCard } from '../components/Safety';
import { CompactFailedAsk, ContextAsk, ContextPie } from '../components/ContextPie';
import { ProgressList, ProgressPanel, ProgressToggle, progressSettled } from '../components/Progress';
import { RenameInput } from '../components/Rename';
import { defaultDraft, isAuto, RolePills, RoleSettings, useAssignPreview, type FlowControl, type RoleDraft, type Started } from '../components/RoleSettings';
import { saveSettings, useAppSettings, useT, type T } from '../i18n';
import { draftInit, forNewConversations, forNextMessage, onceOnly, runChange, runPatch, withKept, type DraftInit } from '../draftInit';
import { flowInUse, settingsOf, setupOf, withSettings, type Setup } from '../../../core/src/flowMode';
import { followUpGoal } from '../followUp';
import { chatLines, deliverableRows, isLive, procAlive, resultText, verificationStates, workItems, type ChatLine, type VerificationState } from '../timeline';
import { CheckRows } from '../components/Checks';
import { QuotaUsed } from '../components/QuotaUsed';
import { FinalWho, ReviewResult, reviewShown } from '../components/ReviewResult';
import { cx, duration, folderName, fullTime, modelLabel, msgTime, providerName, recentFolders, resetAt, resetWord, roleLabel, saidOwner, timedText, waitKind, waitWord, wfStatus, type WaitKind } from '../util';
import { Markdown } from '../components/Markdown';
import { CopyButton } from '../components/CopyButton';
import { headClickToggles, isFolded, previewLine, setFolded } from '../finalFold';
import { allOnWay, answered, attach, dropUnsent, handOver, keepAnswer, keepUnsent, NEW_CHAT, sent, takeOut, unsentOf, useUnsent, type Pending } from '../unsent';
import { ask } from '../components/Ask';
import { ErrorNote } from '../components/Kit';
import { RememberButton } from '../components/Memory';
import { MsgTime } from '../components/MsgTime';

const discard = (attachment: Attachment) => void hub.call('attachments.discard', { attachment }).catch(() => undefined);
// A conversation deleted, here or in another window: what was written for it and not sent goes with it.
hub.on('deleted', (d: { id?: string }) => d?.id && dropUnsent(d.id, discard));

/** Whether the last thing the user did was a tap on the screen (not a click, not a key). */
export let tapped = false;
for (const ev of ['pointerdown', 'keydown']) window.addEventListener(ev, (e) => (tapped = (e as PointerEvent).pointerType === 'touch'), true);

/** The conversation a workflow belongs to: what is written for it is kept by this, the same for each of its messages. */
const threadOf = (run: WorkflowRun) => run.config.threadId ?? run.id;
/** How it uses the project memory. A workflow at work takes another mode by a call of its own, not with its settings. */
const memoryMode = (c: Pick<WorkflowConfig, 'memory'>) => c.memory?.mode ?? 'full';

type Item = { ts: number; key: string } & ({ type: 'user'; text: string; midRun?: boolean; files?: Attachment[]; delivered?: number; replies?: Reply[]; planUpdated?: boolean } | { type: 'agent'; agent: AgentRunInfo } | { type: 'divider'; line: ChatLine });

/** Whether the thread shows its newest entries (then it follows them). */
const atEnd = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight < 80;

/** Whether a result card closes this message's thread: the final result (or plan), or an independent review's report. */
const resultShown = (run: WorkflowRun) => !!finalText(run) || reviewShown(run);

/**
 * The thread of a message. `endNote`: the latest message, whose end gives the failure's or the unmet goal's reason in a
 * note of its own (an earlier message has none there: its record line keeps the reason).
 */
function timeline(run: WorkflowRun, t: T, endNote: boolean): Item[] {
  // A follow-up's goal carries the earlier task as context; show only what the user wrote.
  const items: Item[] = [{ type: 'user', text: run.config.goal.replace(/\n\n\(Context: this continues[\s\S]*$/, ''), ts: run.createdAt, key: 'goal' }];
  for (const a of Object.values(run.agents)) if (!a.parentId) items.push({ type: 'agent', agent: a, ts: a.startedAt ?? run.updatedAt, key: a.id });
  // The record's lines, each said once: a heading where a stage starts, the events nothing else on the page says.
  for (const line of chatLines(t, run, resultShown(run), endNote)) items.push({ type: 'divider', line, ts: line.ts, key: line.key });
  // A message sent while an agent worked shows among that agent's steps; one sent between agents stands alone.
  (run.userMessages ?? []).forEach((m, i) => {
    if (!saidOwner(run, m.ts)) items.push({ type: 'user', text: m.text, ts: m.ts, key: `say${i}`, midRun: true, files: m.attachments, delivered: m.deliveredTo?.length, replies: m.replies, planUpdated: m.planUpdated });
  });
  const order = new Map(items.map((it, i) => [it.key, i]));
  return items.sort((a, b) => a.ts - b.ts || (a.type === b.type ? order.get(a.key)! - order.get(b.key)! : a.type === 'divider' ? -1 : 1));
}

/**
 * The chat's working folder under its header, quiet but always in view: the folders above it muted, its own name in the
 * text colour. A long path keeps its end in one line; then a click, Enter, Space or a tap shows it whole (wrapped), for
 * keyboard and touch too, not only in the mouse's tooltip. The whole path is the button's text either way, so a screen
 * reader reads it all. The folder button at the end opens it in the file manager (the folder the agents work in: the
 * isolated copy while there is one, its path in the tooltip).
 */
function CwdBar({ run }: { run: WorkflowRun }) {
  const t = useT();
  const dir = run.worktree?.origCwd ?? run.config.cwd;
  const end = Math.max(dir.replace(/[\\/]+$/, '').lastIndexOf('\\'), dir.replace(/[\\/]+$/, '').lastIndexOf('/'));
  const parent = end > 0 ? dir.slice(0, end + 1) : '';
  const leaf = end > 0 ? dir.slice(end + 1) : dir;
  const isolated = run.worktree?.state === 'active';
  const [whole, setWhole] = useState(false);
  const [cut, setCut] = useState(false);
  const path = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const el = path.current;
    if (!el) return;
    const measure = () => setCut(el.scrollWidth > el.clientWidth + 1);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [dir, whole]);
  return (
    <div className={cx('run-cwd', whole && 'whole')}>
      <span className="run-cwd-label">{t('工作資料夾', 'Folder')}</span>
      <button
        type="button"
        className="run-cwd-btn"
        title={dir}
        aria-expanded={cut || whole ? whole : undefined}
        onClick={() => (cut || whole) && setWhole(!whole)}
      >
        <span className="run-cwd-path" ref={path}>
          <bdi dir="ltr">
            <span className="run-cwd-parent">{parent}</span>
            <span className="run-cwd-leaf">{leaf}</span>
          </bdi>
        </span>
        {(cut || whole) && <Ico i={whole ? ChevronUp : ChevronDown} size={14} label={whole ? t('收起路徑', 'Shorten the path') : t('顯示完整路徑', 'Show the whole path')} />}
      </button>
      {isolated && (
        <span className="run-cwd-note" title={t('在隔離副本中工作', 'Works in an isolated copy')}>
          <Ico i={GitBranch} size={14} />
          <span className="run-cwd-note-long">{t('在隔離副本中工作', 'Works in an isolated copy')}</span>
          <span className="run-cwd-note-short" aria-hidden="true">
            {t('隔離副本', 'Isolated')}
          </span>
        </span>
      )}
      <button
        type="button"
        className="icon-btn run-cwd-open"
        title={isolated ? `${t('開啟資料夾', 'Open folder')}：${run.config.cwd}` : t('開啟資料夾', 'Open folder')}
        aria-label={t('開啟資料夾', 'Open folder')}
        onClick={() => void hub.call('host.openPath', { path: run.config.cwd }).catch(() => undefined)}
      >
        <Ico i={Folder} size={16} />
      </button>
    </div>
  );
}

/** A workflow's state by its icon (the word beside it says it too); waiting for you, by what it waits for. */
const STATUS_ICON: Record<WorkflowStatus, LucideIcon> = { running: LoaderCircle, paused: Pause, waiting_human: MessageCircleQuestionMark, completed: CircleCheck, incomplete: TriangleAlert, failed: CircleX, cancelled: CircleStop, interrupted: CircleSlash };
const WAIT_ICON: Record<WaitKind, LucideIcon> = { question: MessageCircleQuestionMark, approval: Hand, decision: Signpost };

/** Stopping a workflow asks once, in one wording, from the header's 停止 and from the send button's right-click alike. */
const confirmStop = (t: T) =>
  ask(t('停止這個工作流？', 'Stop this workflow?'), {
    detail: t('已改動的檔案和紀錄都會保留。送出新訊息之前，可以按「接續原工作流」繼續。', 'Files changed and records are kept. Until you send a new message, "Resume this workflow" carries on.'),
    danger: true,
    ok: t('停止工作流', 'Stop the workflow'),
    cancel: t('取消', 'Cancel'),
  });

/**
 * The providers on a new chat, in one line: how many can work and how many are signed out, with a link to manage them;
 * the line opens to each provider and its state, and what is left of its quota (also in its tooltip).
 */
function ProviderLine({ providers }: { providers: ProviderInfo[] }) {
  const t = useT();
  const usage = useUsage();
  const [open, setOpen] = useState(false);
  if (!providers.length) return null;
  const state = (p: ProviderInfo) =>
    p.auth.state === 'checking' ? 'checking' : p.installed && p.auth.state === 'logged_in' ? 'ready' : p.installed && p.auth.state === 'unknown' ? 'unknown' : p.installed ? 'out' : 'missing';
  const word = { ready: t('已登入', 'signed in'), checking: t('檢查中', 'checking'), unknown: t('狀態不明', 'state unknown'), out: t('未登入', 'signed out'), missing: t('未安裝', 'not installed') };
  const icon = { ready: CircleCheck, checking: LoaderCircle, unknown: CircleHelp, out: Circle, missing: CircleDashed };
  const ready = providers.filter((p) => state(p) === 'ready').length;
  const out = providers.filter((p) => state(p) === 'out').length;
  const checking = providers.filter((p) => state(p) === 'checking').length;
  // The tightest quota behind the state; all of them, when they were read or why they could not be, in the tooltip.
  const quota = (p: ProviderInfo) => {
    const u = usage.find((x) => x.providerId === p.spec.id);
    const left = state(p) === 'ready' ? quotaLeft(t, p, u) : '';
    return left ? { left, all: [quotaText(t, u), u?.official ? t(`${msgTime(u.official.updatedAt)} 查詢`, `read ${msgTime(u.official.updatedAt)}`) : u?.officialError].filter(Boolean).join(t('，', ', ')) } : undefined;
  };
  const said = (p: ProviderInfo) => [word[state(p)], quota(p)?.left].filter(Boolean).join(t('，', ', '));
  return (
    <div className="home-providers">
      <button type="button" className="home-prov-btn" aria-expanded={open} aria-controls="home-prov-list" title={providers.map((p) => `${p.spec.name}：${said(p)}`).join('\n')} onClick={() => setOpen(!open)}>
        <Ico i={open ? ChevronDown : ChevronRight} size={14} />
        {[t(`可用 ${ready} 家`, `${ready} available`), out ? t(`${out} 家未登入`, `${out} signed out`) : '', checking ? t('檢查登入狀態中…', 'Checking sign-ins…') : ''].filter(Boolean).join(t('，', ', '))}
      </button>
      <span className="home-sep" aria-hidden="true">
        ·
      </span>
      <a href="#/settings/providers">{t('管理供應商', 'Manage providers')}</a>
      {open && (
        <ul id="home-prov-list" className="home-prov-list">
          {providers.map((p) => (
            <li key={p.spec.id} className={state(p)} title={quota(p)?.all}>
              <Ico i={icon[state(p)]} size={14} className={state(p) === 'checking' ? 'spin' : undefined} /> {p.spec.name} <span className="muted">{said(p)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** A log line as shown: the records' ✅ (in old chats too) drawn as the same check icon as everywhere else. */
function logText(text: string): ReactNode {
  if (!text.includes('✅')) return text;
  return text.split('✅').flatMap((part, i) => (i ? [<Ico key={i} i={CircleCheck} size={14} className="ok" />, part] : [part]));
}

/** An event's icon: what it is about (a question to you, a stop, work sent back, a failure), else a warning's or an error's. */
const lineIcon = (line: ChatLine): LucideIcon | undefined =>
  line.tone === 'question' ? MessageCircleQuestionMark : line.tone === 'stopped' ? CircleStop : line.tone === 'revise' ? Undo2 : line.tone === 'failed' || line.level === 'error' ? CircleX : line.level === 'warn' ? TriangleAlert : undefined;

/**
 * A line of the workflow's record in the thread: a stage's heading (「計畫」「實作」「驗收」, another round with why it
 * came back) at the left with its time and a rule, or an event in a sentence, quiet unless it is a warning or an error;
 * the icon says what it is about.
 */
function ChatLineView({ line }: { line: ChatLine }) {
  const icon = lineIcon(line);
  return line.kind === 'stage' ? (
    <h2 className="divider stage">
      <span className="stage-name">{line.text}</span>
      {line.detail && <span className="stage-detail">{line.detail}</span>}
      <MsgTime ts={line.ts} />
    </h2>
  ) : (
    <div className={cx('divider', 'event', line.level)}>
      {icon && <Ico i={icon} size={14} />}
      <span>
        {logText(line.text)} <MsgTime ts={line.ts} />
      </span>
    </div>
  );
}

/** A message sent while the agents were working: handed to them right away. */
function MidRunMessage({ runId, ts, text, files, onImage, delivered, replies, planUpdated }: { runId: string; ts: number; text: string; files?: Attachment[]; onImage: (src: string) => void; delivered?: number; replies?: Reply[]; planUpdated?: boolean }) {
  const t = useT();
  return (
    <div className="user-msg-wrap">
      {!!files?.length && (
        <div className="atts right">
          {files.map((a) => (
            <AttachmentChip key={a.path} name={a.name} size={a.size} src={fileUrl(a.path)} onOpen={() => onImage(fileUrl(a.path))} />
          ))}
        </div>
      )}
      {text && <div className="user-msg">{text}</div>}
      {text && <RememberButton runId={runId} text={text} ts={ts} className="user-remember" />}
      <Replies replies={replies} planUpdated={planUpdated} />
      <div className="muted tiny mid-run-tag">
        <MsgTime ts={ts} /> ·{' '}
        {delivered
          ? t(`執行中追加 · 已送達 ${delivered} 個 agent`, `Sent while working · reached ${delivered} agent(s)`)
          : t('執行中追加 · 會交給下一個開始工作的 agent', 'Sent while working · goes to the next agent that starts')}
      </div>
    </div>
  );
}

const attKey = (a: Attachment) => `${a.name}|${a.size}`;

/**
 * The files this message itself added. Follow-ups carry the earlier files along (marked "earlier"); messages
 * saved before that mark existed are matched by name and size against the conversation's earlier messages.
 */
function ownAttachments(run: WorkflowRun, before: WorkflowRun[]): Attachment[] {
  // Files sent with a mid-run message belong to that message.
  const midRun = new Set((run.userMessages ?? []).flatMap((m) => m.attachments ?? []).map((x) => x.path));
  const list = (run.config.attachments ?? []).filter((x) => !midRun.has(x.path));
  if (list.some((a) => a.earlier !== undefined)) return list.filter((a) => !a.earlier);
  const seen = new Set(before.flatMap((r) => r.config.attachments ?? []).map(attKey));
  return list.filter((a) => !seen.has(attKey(a)));
}

/** An earlier message of the same conversation, read-only above the latest one. */
function EarlierMessage({ run, before, providers, onImage }: { run: WorkflowRun; before: WorkflowRun[]; providers: ProviderInfo[]; onImage: (src: string) => void }) {
  const t = useT();
  const items = useMemo(() => timeline(run, t, false), [run, t]);
  const own = ownAttachments(run, before);
  return (
    <div className="earlier-msg">
      {items.map((it) =>
        it.type === 'user' && it.midRun ? (
          <MidRunMessage key={it.key} runId={run.id} ts={it.ts} text={it.text} files={it.files} onImage={onImage} delivered={it.delivered} replies={it.replies} planUpdated={it.planUpdated} />
        ) : it.type === 'user' ? (
          <div key={it.key} className="user-block">
            {own.length > 0 && (
              <div className="atts right">
                {own.map((a) => (
                  <AttachmentChip key={a.path} name={a.name} size={a.size} src={fileUrl(a.path)} onOpen={() => onImage(fileUrl(a.path))} />
                ))}
              </div>
            )}
            <div className="user-msg-wrap">
              <div className="user-msg">{it.text}</div>
              <div className="user-actions">
                <MsgTime ts={it.ts} />
              </div>
            </div>
          </div>
        ) : it.type === 'divider' ? (
          <ChatLineView key={it.key} line={it.line} />
        ) : (
          <AgentTurn key={it.key} run={run} agent={it.agent} providers={providers} />
        ),
      )}
      <FinalResult run={run} providers={providers} />
      <ReviewResult run={run} providers={providers} />
      <Outputs run={run} onImage={onImage} />
      <DeniedActions run={run} providers={providers} />
      <OutsideChanges run={run} />
      {/* (Its isolated copy may still wait to be applied, kept or discarded; then what became of it.) */}
      <WorktreeCard run={run} />
    </div>
  );
}

/**
 * An agent's question (ask_user): pick one of its answers, or "Other" to write your own; either way the box takes what
 * to add (a condition, a detail). Nothing is sent until "Send the answer" (or Ctrl+Enter in the box); until then it is
 * kept, also while other pages are looked at.
 */
export function Question({ run, d }: { run: WorkflowRun; d: HumanDecision }) {
  const t = useT();
  const answers = d.options.filter((o) => o.id === 'answer' || o.id.startsWith('answer:'));
  const actions = d.options.filter((o) => !answers.includes(o));
  // The agent gave no answers to pick from: only the box.
  const freeOnly = answers.length === 1 && answers[0].id === 'answer';
  const begun = useUnsent(threadOf(run), (u) => (u.answer?.id === d.id ? u.answer : undefined));
  const picked = begun?.picked ?? (freeOnly ? 'answer' : undefined);
  const text = begun?.text ?? '';
  const keep = (change: { picked?: string; text?: string }) => keepAnswer(threadOf(run), d.id, change);
  const [error, setError] = useState<string>();
  const [sending, setSending] = useState(false);
  const own = picked === 'answer';
  const ready = !!picked && (!own || !!text.trim()) && !sending;
  const send = (optionId: string, value: string) => {
    if (sending) return;
    setSending(true);
    setError(undefined);
    hub.call('workflows.decide', { id: run.id, decisionId: d.id, optionId, text: value }).then(
      () => answered(threadOf(run), d.id),
      (e) => {
        setError(e.message);
        setSending(false);
      },
    );
  };
  const submit = () => {
    if (ready) send(picked!, text);
  };
  const qid = `question-${d.id}`;
  return (
    <div className="decision question">
      <div className="decision-q" id={qid}>
        {d.message}
      </div>
      {!freeOnly && (
        <div className="answer-choices" role="radiogroup" aria-labelledby={qid}>
          {answers.map((o) => (
            <label key={o.id} className={cx('answer-choice', picked === o.id && 'on', o.id === 'answer' && 'own')}>
              <input type="radio" name={qid} value={o.id} aria-label={o.label} checked={picked === o.id} onChange={() => keep({ picked: o.id })} />
              <span>{o.label}</span>
            </label>
          ))}
        </div>
      )}
      <textarea
        rows={2}
        aria-label={own ? t('你的回答', 'Your answer') : t('補充說明', 'Anything to add')}
        placeholder={own ? t('寫下你的回答，必填', 'Write your answer, required') : t('補充說明或額外條件，選填', 'Anything to add, such as a condition, optional')}
        value={text}
        // Writing before picking anything: an answer of your own.
        onChange={(e) => keep({ text: e.target.value, ...(!picked && e.target.value.trim() ? { picked: 'answer' } : {}) })}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            submit();
          }
        }}
      />
      <div className="row gap wrap">
        {/* (On its way: off, but not disabled, which would take the focus from it; so on every card that asks.) */}
        <button className="btn primary" disabled={!ready && !sending} aria-disabled={sending || undefined} onClick={submit}>
          {t('送出回答', 'Send the answer')}
        </button>
        {actions.map((o) => (
          <button key={o.id} className={cx('btn', o.id === 'abort' && 'danger')} aria-disabled={sending || undefined} onClick={() => send(o.id, text)}>
            {o.label}
          </button>
        ))}
        {!ready && !sending && (
          <span className="muted small">
            {freeOnly
              ? t('請寫下你的回答', 'Write your answer')
              : !picked
                ? t('選一個答案，或選「其他」自己寫', 'Pick an answer, or "Other" to write your own')
                : t('選了「其他」：請寫下你的回答', 'You chose "Other": write your answer')}
          </span>
        )}
      </div>
      {error && <div className="note err">{error}</div>}
    </div>
  );
}

/** A decision. One Aivenue takes by itself later (`auto`: it waits for a quota reset) stands there in grey, with nothing that has to be pressed. */
export function Decision({ run, d }: { run: WorkflowRun; d: HumanDecision }) {
  const t = useT();
  const begun = useUnsent(threadOf(run), (u) => (u.answer?.id === d.id ? u.answer : undefined));
  const text = begun?.text ?? '';
  const keep = (change: { picked?: string; text?: string; num?: string }) => keepAnswer(threadOf(run), d.id, change);
  const [error, setError] = useState<string>();
  const providers = useProviders();
  const usage = useUsage();
  // Decided: its card goes a moment later, and a second press until then would only be refused.
  const [sending, setSending] = useState(false);
  const choose = (optionId: string, value = text) => {
    if (sending) return;
    setSending(true);
    setError(undefined);
    hub.call('workflows.decide', { id: run.id, decisionId: d.id, optionId, text: value }).then(
      () => answered(threadOf(run), d.id),
      (e) => {
        setError(e.message);
        setSending(false);
      },
    );
  };
  // An option that takes a number (e.g. a new usage cap): its box opens beside the button, and takes the focus then
  // (not when the page is opened again with the number begun).
  const entering = begun?.picked;
  const num = begun?.num ?? '';
  const [opened, setOpened] = useState(false);
  const options = d.options.map((o) => ({ ...o, label: timedText(o, o.label) }));
  // "Use … instead": one button per tool, its accounts in a menu with the quota each has left.
  const switches = options.filter((o) => o.id.startsWith('switch:'));
  const at = options.findIndex((o) => o.id.startsWith('switch:'));
  return (
    <div className={cx('decision', d.auto && 'auto')}>
      <div className="decision-q">
        {d.auto && (
          <>
            <Ico i={TimerReset} size={16} />{' '}
          </>
        )}
        {timedText(d, d.message)}
      </div>
      {d.allowText && <textarea rows={2} placeholder={t('給 agent 的意見，選填', 'A note for the agent, optional')} value={text} onChange={(e) => keep({ text: e.target.value })} />}
      <div className="row gap wrap">
        {options.map((o, i) =>
          o.id.startsWith('switch:') ? (
            i === at && <SwitchChoices key="switch" options={switches} providers={providers} usage={usage} onChoose={choose} disabled={sending} first={at === 0 && !d.auto} />
          ) : o.input ? (
            <span key={o.id} className={cx('choice-input', entering === o.id && 'open')}>
              <button
                className={cx('btn', i === 0 && !d.auto && 'primary', entering === o.id && 'active')}
                aria-disabled={sending || undefined}
                onClick={() => {
                  if (sending) return;
                  setOpened(true);
                  keep({ picked: entering === o.id ? undefined : o.id, num: String(o.input!.value ?? '') });
                }}
              >
                {o.label}
              </button>
              {entering === o.id && (
                <form
                  className="row gap"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const n = Number(num);
                    if (!(n >= o.input!.min && n <= o.input!.max)) return setError(t(`請輸入 ${o.input!.min} 到 ${o.input!.max}`, `Enter ${o.input!.min} to ${o.input!.max}`));
                    choose(o.id, [num, text.trim()].filter(Boolean).join('\n'));
                  }}
                >
                  <input type="number" className="choice-num" autoFocus={opened} min={o.input.min} max={o.input.max} value={num} onChange={(e) => keep({ num: e.target.value })} aria-label={o.label} />
                  {o.input.suffix && <span className="muted">{o.input.suffix}</span>}
                  <button type="submit" className="btn primary" aria-disabled={sending || undefined}>
                    {t('確定', 'OK')}
                  </button>
                </form>
              )}
            </span>
          ) : (
            <button key={o.id} className={cx('btn', i === 0 && !d.auto && 'primary', o.id === 'abort' && 'danger')} aria-disabled={sending || undefined} onClick={() => choose(o.id)}>
              {o.label}
            </button>
          ),
        )}
      </div>
      {error && <div className="note err">{error}</div>}
    </div>
  );
}

function missingProviders(cfg: RoleDraft, providers: ProviderInfo[]): string[] {
  const used = new Set<string>();
  for (const s of [cfg.plan, cfg.implement]) {
    if (!s.enabled) continue;
    used.add(s.author.provider);
    if (s.reviewer) used.add(s.reviewer.provider);
  }
  return [...used].filter((id) => providers.find((p) => p.spec.id === id)?.auth.state !== 'logged_in').map((id) => providerName(providers, id));
}

const fmtSize = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const isImg = (name: string) => /\.(png|jpe?g|gif|webp|bmp)$/i.test(name);

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

export function AttachmentChip({ name, size, src, status, error, onRemove, onOpen, icon }: { name: string; size: number; src?: string; status?: Pending['status']; error?: string; onRemove?: () => void; onOpen?: () => void; icon?: LucideIcon }) {
  const t = useT();
  return (
    <div className={cx('att', status === 'error' && 'bad')} title={error ?? name}>
      {/* A picture sent with a message: a button that enlarges it (Tab, Enter, Space). */}
      {src && isImg(name) ? (
        onOpen ? (
          <button type="button" className="att-open" onClick={onOpen} aria-label={t(`放大 ${name}`, `Enlarge ${name}`)}>
            <img src={src} alt="" />
          </button>
        ) : (
          <img src={src} alt="" />
        )
      ) : (
        <span className="att-icon"><Ico i={icon ?? FileText} size={18} /></span>
      )}
      <span className="att-meta">
        <span className="att-name">{name}</span>
        <span className="att-size">{status === 'uploading' ? '…' : status === 'error' ? <Ico i={CircleX} size={12} /> : fmtSize(size)}</span>
      </span>
      {onRemove && (
        <button type="button" className="att-x" onClick={onRemove} aria-label={t(`移除 ${name}`, `Remove ${name}`)}>
          <Ico i={X} size={12} />
        </button>
      )}
    </div>
  );
}

const reasonText = (t: ReturnType<typeof useT>, r: Reason) =>
  ({
    'no-vision': t('不支援圖片', 'cannot view images'),
    'image-format': t('不支援此圖片格式，請轉成 PNG/JPG', 'image format not supported; use PNG/JPG'),
    'legacy-office': t('舊版 Office 格式，請另存為 docx/xlsx/pptx 或 PDF', 'old Office format; save as docx/xlsx/pptx or PDF'),
    'no-audio': t('不支援音訊', 'cannot process audio'),
    'no-video': t('不支援影片', 'cannot process video'),
    binary: t('二進位檔，沒有可讀內容', 'binary file, nothing readable'),
    'scanned-pdf': t('掃描版 PDF 且不支援圖片', 'scanned PDF and no image support'),
  })[r];

/** Which of the chosen agents cannot read which attachment. */
/** A role that will see the attachments: its provider and the model it runs (none = the provider default). */
type RoleTarget = { provider: string; model?: string };

/** What each role's model cannot read, judged by the model's own input types when its list says (else the provider's). */
function compatWarnings(t: ReturnType<typeof useT>, files: Attachment[], targets: RoleTarget[], providers: ProviderInfo[], models: Record<string, ModelInfo[]>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const a of files) {
    for (const r0 of targets) {
      const p = providers.find((x) => x.spec.id === r0.provider);
      const id = r0.model ?? p?.defaultModel ?? p?.spec.defaultModel;
      const key = `${r0.provider}|${id ?? ''}|${a.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const r = readability(a, profileForInputs(p?.spec.profile, models[r0.provider]?.find((m) => m.id === id)?.inputs));
      const who = `${p?.spec.name ?? r0.provider}${id ? ` ${modelLabel(id)}` : ''}`;
      if (!r.ok) out.push(t(`${who} 無法讀取 ${a.name}：${reasonText(t, r.reason!)}`, `${who} cannot read ${a.name}: ${reasonText(t, r.reason!)}`));
    }
  }
  return out;
}

const KIND_ICON: Record<string, LucideIcon> = { image: ImageIcon, 'image-other': ImageIcon, pdf: FileText, office: FileSpreadsheet, 'legacy-office': FileText, notebook: NotebookPen, archive: FileArchive, audio: FileAudio, video: FileVideo, text: FileText, binary: File };

export function Composer({
  draftKey,
  focusOnOpen,
  draft,
  providers,
  disabled,
  placeholder,
  onSend,
  onOpenRoles,
  busy,
  canPickFiles,
  preview,
  roleProviders,
  compact,
  onSafety,
  onAdvisor,
  flow,
  runState,
  onPause,
  onResume,
  onSay,
  onStop,
  unassigned,
  extra,
}: {
  /** Where its text and files are kept until they are sent (unsent.ts). */
  draftKey: string;
  /** The page opened to write in it (a new chat): the cursor goes into the box. */
  focusOnOpen?: boolean;
  draft: RoleDraft;
  providers: ProviderInfo[];
  disabled: boolean;
  placeholder: string;
  onSend: (text: string, attachments: Attachment[]) => Promise<boolean>;
  onOpenRoles: () => void;
  busy: boolean;
  canPickFiles: boolean;
  preview?: AssignmentResult;
  roleProviders: RoleTarget[];
  compact?: boolean;
  onSafety?: (v: { permission?: PermissionLevel; isolation?: boolean }) => void;
  onAdvisor?: (v: AdvisorConfig) => void;
  flow?: FlowControl;
  /** The send button becomes pause while agents work, and resume while paused. */
  runState?: 'running' | 'paused';
  /** Shown after the role pills (the shared-context pie). */
  extra?: ReactNode;
  onPause?: () => void;
  /** End the workflow for good (from the send button's right-click menu while it runs or is paused; it asks first). */
  onStop?: () => void;
  /** Nothing can be assigned (no provider signed in): the roles summary says so instead of naming providers. */
  unassigned?: boolean;
  /** Resume; what the user typed meanwhile is passed to the agents. */
  onResume?: (note: string) => Promise<boolean>;
  /** While agents work: hand a message (and files) to them right away. */
  onSay?: (text: string, attachments: Attachment[]) => Promise<boolean>;
}) {
  const t = useT();
  const text = useUnsent(draftKey, (u) => u.text);
  const files = useUnsent(draftKey, (u) => u.files);
  const onWay = useUnsent(draftKey, allOnWay);
  const [dragging, setDragging] = useState(false);
  // The send button's right-click menu (a shortcut to stopping the workflow), above the button: a menu by the keyboard
  // too (Esc or Tab closes it and the focus goes back to the button); a click outside closes it.
  const [stopMenu, setStopMenu] = useState(false);
  const sendWrap = useRef<HTMLSpanElement>(null);
  const stopList = useRef<HTMLSpanElement>(null);
  const sendBtn = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!stopMenu) return;
    const close = (e: MouseEvent) => !sendWrap.current?.contains(e.target as Node) && setStopMenu(false);
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [stopMenu]);
  useMenuKeys(stopMenu, stopList, sendBtn, () => setStopMenu(false));
  const ref = useRef<HTMLTextAreaElement>(null);
  const input = useRef<HTMLInputElement>(null);
  // The box fits its text — again when the window or the hint changes (a size taken while the window was tiny
  // would otherwise stay and squeeze the conversation).
  const fit = () => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 320) + 'px';
    el.classList.toggle('scroll', el.scrollHeight > 320);
  };
  useLayoutEffect(fit, [text, placeholder]);
  useEffect(() => {
    // Measured before it had its width (every character on a line of its own): fit again once the width is known.
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let width = el.clientWidth;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth !== width) {
        width = el.clientWidth;
        fit();
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const el = ref.current;
    // Not when a tap opened it (the screen's keyboard would come up), nor in a window one is not working in (VS Code's
    // side bar opening while one types in the editor).
    if (!focusOnOpen || !el || tapped || !document.hasFocus()) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const addFiles = (list: FileList | File[]) => attach(draftKey, Array.from(list), async (file, name) => hub.call<Attachment>('attachments.upload', { name, mime: file.type, data: await readBase64(file) }), discard);
  const pick = async () => {
    if (!canPickFiles) return input.current?.click();
    const atts = await hub.call<Attachment[]>('attachments.pick').catch(() => []);
    keepUnsent(draftKey, (u) => ({ files: [...u.files, ...atts.map((att) => ({ key: Math.random().toString(36).slice(2), name: att.name, size: att.size, status: 'ready' as const, att }))] }));
  };
  const remove = (f: Pending) => {
    if (f.att) discard(f.att);
    takeOut(draftKey, [f]);
  };

  // Model lists of the roles' providers, for what each model can read (only while files are attached).
  const [roleModels, setRoleModels] = useState<Record<string, ModelInfo[]>>({});
  const roleIds = [...new Set(roleProviders.map((r) => r.provider))].sort().join(',');
  useEffect(() => {
    if (!files.length || !roleIds) return;
    let live = true;
    Promise.all(roleIds.split(',').map((id) => hub.call<ModelInfo[]>('providers.models', { id }).then((m) => [id, m] as const).catch(() => [id, []] as const))).then((list) => live && setRoleModels(Object.fromEntries(list)));
    return () => {
      live = false;
    };
  }, [roleIds, files.length > 0]); // eslint-disable-line react-hooks/exhaustive-deps
  const uploading = files.some((f) => f.status === 'uploading');
  const send = async () => {
    const ready = files.filter((f) => f.status === 'ready' && f.att).map((f) => f.att!);
    if (runState === 'running' && onSay) {
      if (!uploading) await handOver(draftKey, onSay);
      return;
    }
    // Paused: Enter does what the ▶ button does (resume, with what was typed), not start a second message on this chat.
    if (runState === 'paused' && onResume) {
      if (text.trim()) await resume();
      return;
    }
    if (!text.trim() || disabled || busy || uploading) return;
    if (await onSend(text.trim(), ready)) sent(draftKey, text, files);
  };
  // (Files stay in the box: they go with the next message.)
  const resume = async () => {
    if (await onResume?.(text.trim())) sent(draftKey, text);
  };

  return (
    <div
      className={cx('composer', disabled && 'disabled', dragging && 'drop')}
      onDragOver={(e) => {
        if (disabled || !e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        if (!disabled && e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
      }}
    >
      {dragging && <div className="drop-hint">{t('放開以附加檔案', 'Drop to attach')}</div>}
      {files.length > 0 && (
        <div className="atts">
          {files.map((f) => (
            <AttachmentChip key={f.key} name={f.name} size={f.size} status={f.status} error={f.error} icon={f.att?.kind && KIND_ICON[f.att.kind]} src={f.preview ?? (f.att ? fileUrl(f.att.path) : undefined)} onRemove={() => remove(f)} />
          ))}
        </div>
      )}
      {(() => {
        const warn = compatWarnings(t, files.filter((f) => f.att).map((f) => f.att!), roleProviders, providers, roleModels);
        return warn.length ? (
          <div className="att-warn">
            {warn.map((w, i) => (
              <div key={i}><Ico i={TriangleAlert} size={14} /> {w}</div>
            ))}
            <div className="muted">{t('這些 agent 會在回覆中說明讀不到哪些檔案，不會猜測內容。', 'These agents will say which files they could not read instead of guessing.')}</div>
          </div>
        ) : null;
      })()}
      <textarea
        ref={ref}
        rows={1}
        disabled={disabled}
        placeholder={placeholder}
        value={text}
        onChange={(e) => keepUnsent(draftKey, () => ({ text: e.target.value }))}
        onPaste={(e) => {
          if (e.clipboardData.files.length) {
            e.preventDefault();
            addFiles(e.clipboardData.files);
          }
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void send();
          }
        }}
      />
      {/* One row, in the order it is read and tabbed through: attach, the settings of the next message (one summary on a
          narrow composer), the context ring, send. */}
      <div className="composer-bar">
        <button className="clip" disabled={disabled} onClick={pick} title={t('附加圖片或檔案，也可以拖曳或貼上', 'Attach images or files, or drag & drop or paste them')} aria-label={t('附加檔案', 'Attach files')}>
          <Ico i={Paperclip} size={16} />
        </button>
        <input
          ref={input}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files) addFiles(e.target.files);
            e.target.value = '';
          }}
        />
        <RolePills draft={draft} providers={providers} onOpen={onOpenRoles} preview={preview} compact={compact} onSafety={onSafety} onAdvisor={onAdvisor} unassigned={unassigned} flow={flow} />
        {extra}
        {/* Right-click while it runs or is paused: a shortcut to stopping it (the header's 停止 is the way in view; both
            ask the same question). */}
        <span
          className="send-wrap"
          ref={sendWrap}
          onContextMenu={(e) => {
            if (!runState || !onStop) return;
            e.preventDefault();
            sendBtn.current = sendWrap.current?.querySelector<HTMLElement>('button.send') ?? null;
            setStopMenu(true);
          }}
          // One button that is another one as soon as it was pressed (send, pause, resume): the second click of a double
          // click must not press that one.
          onClickCapture={(e) => e.detail > 1 && e.stopPropagation()}
        >
        {runState === 'running' && (text.trim() || files.some((f) => f.status === 'ready')) ? (
          <button
            className="send"
            disabled={onWay}
            onClick={(e) => {
              // (By keyboard: back into the box, as this button is about to be 暫停.)
              if (!e.detail) ref.current?.focus();
              void send();
            }}
            title={t('交給正在工作的 agent：它們會停下來看這則訊息，再接著做', 'Hand it to the working agents: they stop, read it and carry on')}
            aria-label={t('送出', 'Send')}
          >
            <Ico i={ArrowUp} size={16} />
          </button>
        ) : runState === 'running' ? (
          <button className="send pause" onClick={onPause} title={t('暫停：停下正在工作的 agent，之後可以繼續', 'Pause: stop the working agents; you can resume later')} aria-label={t('暫停', 'Pause')}>
            <Ico i={Pause} size={16} />
          </button>
        ) : runState === 'paused' ? (
          <button
            className="send resume"
            onClick={() => void resume()}
            title={text.trim() ? t('繼續，並把輸入的內容交給 agent', 'Resume and pass what you typed to the agents') : t('繼續', 'Resume')}
            aria-label={t('繼續', 'Resume')}
          >
            <Ico i={Play} size={16} />
          </button>
        ) : (
          <button className="send" disabled={disabled || busy || uploading || !text.trim()} onClick={send} aria-label={t('送出', 'Send')}>
            <Ico i={ArrowUp} size={16} />
          </button>
        )}
        {stopMenu && (
          <span className="ctx-menu" role="menu" aria-label={t('工作流', 'Workflow')} ref={stopList}>
            <button
              role="menuitem"
              tabIndex={-1}
              className="danger"
              onClick={() => {
                setStopMenu(false);
                // Back on the send button first: the confirmation gives the focus back there.
                sendBtn.current?.focus();
                onStop?.();
              }}
            >
              <Ico i={Square} size={14} /> {t('停止工作流…', 'Stop the workflow…')}
            </button>
          </span>
        )}
        </span>
      </div>
    </div>
  );
}

/** The cursor stands after what is written, in view, when the edit box opens. */
const toEnd = (el: HTMLTextAreaElement | null) => {
  if (!el) return;
  el.setSelectionRange(el.value.length, el.value.length);
  el.scrollTop = el.scrollHeight;
};

/**
 * The user's message, editable: saving stops this workflow if it still runs and re-sends the edited text
 * (same settings) as a new one; this one stays in history, linked to the new version. What is written in the edit box, and
 * that it is on its way, is kept while other pages are looked at (unsent.ts), until it was sent or cancelled.
 */
function UserMessage({ run, text, active, config }: { run: WorkflowRun; text: string; active: boolean; config: WorkflowConfig }) {
  const t = useT();
  const value = useUnsent(run.id, (u) => u.edit);
  const setValue = (edit?: string) => keepUnsent(run.id, () => ({ edit }));
  // The cursor goes into the box when it is opened, not when the page is opened again with it.
  const [opened, setOpened] = useState(false);
  const busy = useUnsent(run.id, (u) => !!u.sending);
  const [error, setError] = useState<string>();
  /** Sends it again as `goal`; the reason when that did not work. */
  const resend = async (goal: string): Promise<string | undefined> => {
    const from = pageNow();
    keepUnsent(run.id, () => ({ sending: true }));
    try {
      const id = await hub.call<string>('workflows.edit', { id: run.id, goal, config });
      // The settings chosen for the next message went with it (`config`).
      keepUnsent(threadOf(run), () => ({ settings: undefined }));
      setValue(undefined);
      goOn(from, id);
      return undefined;
    } catch (e) {
      return (e as Error).message;
    } finally {
      keepUnsent(run.id, () => ({ sending: false }));
    }
  };
  if (value === undefined)
    return (
      <div className="user-msg-wrap">
        <div className="user-msg">{text}</div>
        {/* Always in view (quiet): touch and keyboard users find them without hovering. */}
        <div className="user-actions">
          <MsgTime ts={run.createdAt} />
          <RememberButton runId={run.id} text={text} ts={run.createdAt} className="user-remember" />
          {!run.replacedBy && (
            <button
              className="link tiny user-edit"
              title={active ? t('編輯後會停止目前的工作流，用新內容重新執行', 'Editing stops the current workflow and runs the new text') : t('編輯並重新送出', 'Edit and re-send')}
              onClick={() => {
                setOpened(true);
                setValue(text);
              }}
            >
              <Ico i={Pencil} size={13} /> {t('編輯', 'Edit')}
            </button>
          )}
          {!run.replacedBy && (
            <button
              className="link tiny user-edit"
              disabled={busy}
              title={active ? t('停止目前的工作流，用同一則訊息重新執行', 'Stop the current workflow and run the same message again') : t('用同一則訊息和設定重新執行一次', 'Run the same message with the same settings again')}
              onClick={async () => {
                if (active && !(await ask(t('重新送出會停止目前的工作流，用同一則訊息重新執行。要繼續嗎？', 'Re-sending stops the current workflow and runs the same message again. Continue?')))) return;
                const failed = await resend(text);
                if (failed) await ask(failed, { ok: t('知道了', 'OK'), cancel: false });
              }}
            >
              <Ico i={RefreshCw} size={13} /> {t('重新送出', 'Re-send')}
            </button>
          )}
        </div>
      </div>
    );
  // (Sent again in another window meanwhile: this version has its successor, the note below says so.)
  const ready = !busy && !run.replacedBy && !!value.trim() && value.trim() !== text.trim();
  const submit = async () => {
    if (!ready) return;
    setError(undefined);
    setError(await resend(value));
  };
  return (
    <div className="user-edit-box">
      <textarea
        ref={toEnd}
        value={value}
        autoFocus={opened}
        rows={Math.min(12, Math.max(3, value.split('\n').length + 1))}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') setValue(undefined);
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void submit();
        }}
      />
      {active && <div className="note warn small">{t('送出後會立刻停止目前正在執行的 agent，再用新內容重新開始。已經改動的檔案不會自動還原。', 'Sending stops the agents that are working now, then starts over with the new text. Files already changed are not rolled back.')}</div>}
      {error && <div className="note err small">{error}</div>}
      <div className="row gap">
        <span className="grow muted tiny">{t('Ctrl+Enter 送出，Esc 取消', 'Ctrl+Enter to send, Esc to cancel')}</span>
        <button className="btn" disabled={busy} onClick={() => setValue(undefined)}>
          {t('取消', 'Cancel')}
        </button>
        <button className="btn primary" disabled={!ready} onClick={() => void submit()}>
          {busy ? t('處理中…', 'Working…') : active ? t('停止並重新執行', 'Stop and re-run') : t('重新送出', 'Re-send')}
        </button>
      </div>
    </div>
  );
}

/** The last main agent of a role that completed (the one whose words the result repeats). */
function lastMain(run: WorkflowRun, role: AgentRunInfo['role']): AgentRunInfo | undefined {
  return Object.values(run.agents)
    .filter((a) => a.depth === 0 && a.status === 'completed' && a.role === role)
    .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))[0];
}

/** What a completed workflow's result card repeats: the last implementer's account, or the plan when only planning ran. */
function finalText(run: WorkflowRun): string | undefined {
  if (run.status !== 'completed') return undefined;
  const exec = lastMain(run, 'executor');
  const implRound = run.stages.implement.rounds.at(-1);
  return exec ? resultText(exec.finalText, implRound?.submission?.summary) : run.plan ? run.plan.markdown?.trim() || run.plan.summary : undefined;
}

/**
 * The answer, repeated at the bottom once the workflow is done, so nobody has to scroll back up past the reviews: the
 * last implementer's reply (or the plan when only planning ran) plus the final verdict. The one framed card of a finished
 * conversation, its frame neutral: colour only on the states (the review in the header, each verification state).
 */
function FinalResult({ run, providers }: { run: WorkflowRun; providers: ProviderInfo[] }) {
  const t = useT();
  const [progress, setProgress] = useState(false);
  // Open by default; folded or opened again by its head, remembered per run while the app runs.
  const [open, setOpenState] = useState(() => !isFolded(run.id));
  const bodyId = useId();
  const text = finalText(run);
  if (!text) return null;
  const setOpen = (v: boolean) => {
    setFolded(run.id, !v);
    setOpenState(v);
  };
  const exec = lastMain(run, 'executor');
  const implRound = run.stages.implement.rounds.at(-1);
  const planRound = run.stages.plan.rounds.at(-1);
  const author = exec ?? lastMain(run, 'planner');
  const review = (exec ? implRound : planRound)?.review;
  const rows = deliverableRows(run);
  const states = verificationStates(t, run);
  const checks = exec ? implRound?.submission?.checks : undefined;
  const lastVerification = [...(run.stages.verify?.rounds ?? [])].reverse().find((r) => r.verification)?.verification;
  // Its steps all done: the progress panel above the input gives way, its list opens here.
  const settled = progressSettled(run, providers, t);
  return (
    <div className={cx('final-result', !open && 'folded')}>
      {/* Title and the review first (who did it gives way in a narrow column, whole in its tooltip and its turn above);
          the progress, time and copy button after, on a line of their own when they do not fit. The title is the
          fold's button (keyboard, aria-expanded); a click elsewhere on the head folds too, except on its own controls. */}
      <div className="final-head fold-head" onClick={(e) => headClickToggles(e.target as Element) && setOpen(!open)}>
        <h2 className="final-title">
          <button type="button" className="final-fold" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(!open)}>
            <Ico i={ChevronRight} size={16} className={cx('fold-chev', open && 'open')} />
            {exec ? t('最終結果', 'Final result') : t('最終計畫', 'Final plan')}
          </button>
        </h2>
        {review && (
          <span className={cx('state-word', review.verdict === 'approve' ? 'ok' : 'warn')}>
            <Ico i={review.verdict === 'approve' ? CircleCheck : TriangleAlert} size={14} /> {review.verdict === 'approve' ? t('審查通過', 'Approved') : t('未通過即結束', 'Ended without approval')}
          </span>
        )}
        {author && <FinalWho text={`${providerName(providers, author.provider)}${author.model ? ` · ${modelLabel(author.model)}` : ''}`} />}
        <span className="final-tools">
          {settled && <ProgressToggle run={run} providers={providers} open={progress} onToggle={() => setProgress(!progress)} />}
          <MsgTime ts={run.endedAt} className="final-time" />
          {/* The result as written (Markdown), as shown below. */}
          <CopyButton text={text} label={exec ? t('複製結果', 'Copy result') : t('複製計畫', 'Copy plan')} className="final-copy" />
        </span>
      </div>
      {settled && progress && <ProgressList run={run} providers={providers} />}
      {/* Folded: one muted line of the text, cut to the width; everything below stays as it is when open. */}
      {!open && <div className="muted small final-preview">{previewLine(text)}</div>}
      {open && (
      <div id={bodyId} className="final-body">
      {/* What was delivered, from the workflow's file list (not an agent's account): each file with where it came from. */}
      {rows.length > 0 && (
        <div className="final-row">
          <span className="final-label">{t('交付', 'Delivered')}</span>
          <div className="final-files">
            {rows.slice(0, 8).map((r) => (
              <DeliverableRow key={r.path} run={run} row={r} />
            ))}
            {rows.length > 8 && <span className="muted small">{t(`共 ${rows.length} 個，完整清單在下方「檔案」`, `${rows.length} in all, the full list under Files below`)}</span>}
          </div>
        </div>
      )}
      {/* How far it was checked, each state apart and with its reason in view: a failed check, no check run, a
          re-check after a change and too little evidence are different things to the reader. Each its own icon and
          colour, as text (no box). */}
      {states.length > 0 && (
        <div className="final-row">
          <span className="final-label">{t('驗證範圍', 'Checked')}</span>
          <div className="vstates">
            {states.map((v) => (
              <div key={v.kind + v.label} className="vstate-row">
                <span className={cx('vstate', 'state-word', v.cls)}>
                  <Ico i={V_ICON[v.kind]} size={14} /> {v.label}
                </span>
                {v.detail && <span className="vstate-detail">{v.detail}</span>}
              </div>
            ))}
          </div>
        </div>
      )}
      {/* Every check once, with its state: a rerun, the user's scope, a later file change are on its own row. */}
      {!!checks?.length && (
        <div className="final-row">
          <span className="final-label">{t('檢查', 'Checks')}</span>
          <CheckRows checks={checks} />
        </div>
      )}
      {/* The author's own account, in full, once: the card above keeps one line, its details keep the same text. */}
      <div className="final-text">
        <div className="final-text-label">
          {exec ? (
            <>
              {t('實作者的說明', "The implementer's account")}{' '}
              <span className="self-tag">{t('agent 自述', 'its own words')}</span>
            </>
          ) : (
            t('計畫', 'Plan')
          )}
        </div>
        <Markdown className="prose" text={text} />
      </div>
      {/* The goal verification's own evidence, kept even when it is out of date (what was measured, on what). */}
      {lastVerification && (
        <details className="final-evidence">
          <summary className="small">
            <Ico i={ChevronRight} size={14} className="fold-chev" /> {lastVerification.stale ? t('上次驗收的證據 · 之後有改動', 'Evidence of the last verification · changed since') : t('驗收證據', 'Verification evidence')}
          </summary>
          {lastVerification.evidence && (
            <div className="muted tiny">
              {t('量測於版本', 'Measured on version')} {(lastVerification.evidence.commit ?? lastVerification.evidence.treeHash).slice(0, 8)}
              {t('，', ', ')}
              {lastVerification.evidence.commit ? `commit ${lastVerification.evidence.commit}${t('，', ', ')}` : ''}git tree {lastVerification.evidence.treeHash.slice(0, 8)}
              {t('，', ', ')}
              {new Date(lastVerification.evidence.at).toLocaleString()}
            </div>
          )}
          {lastVerification.metrics.map((m) => (
            <div key={m.id} className="small">
              <Ico i={m.met ? CircleCheck : CircleX} size={14} className={m.met ? 'ok' : 'bad'} /> <b>{m.id}</b> {run.plan?.goal?.metrics.find((x) => x.id === m.id)?.name ?? ''} — {m.value}
              {m.evidence && <div className="muted tiny mono">{m.evidence}</div>}
            </div>
          ))}
        </details>
      )}
      <QuotaUsed run={run} providers={providers} />
      </div>
      )}
    </div>
  );
}

const V_ICON: Record<VerificationState['kind'], LucideIcon> = { failed: CircleX, not_run: CircleDashed, recheck: RefreshCw, weak: CircleHelp, passed: CircleCheck, goal: Target };

/**
 * A delivered file: added or modified (a quiet word), its path, and — behind the row, a button — whether an agent's edit
 * tool changed it, or only the folder's comparison found it (then the commands that name it).
 */
function DeliverableRow({ run, row }: { run: WorkflowRun; row: ReturnType<typeof deliverableRows>[number] }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <div className={cx('deliverable', open && 'open')}>
      {/* The chevron in a column of its own: a wrapped path stays beside it, under its first line. */}
      <button type="button" className="deliverable-head" aria-expanded={open} onClick={() => setOpen(!open)} title={t('這個檔案的來源', 'Where this file came from')}>
        <Ico i={open ? ChevronDown : ChevronRight} size={14} className="check-caret" />
        <span className="row-main">
          <span className="deliverable-kind">{row.status === 'added' ? t('新增', 'added') : t('修改', 'modified')}</span>
          <code>{row.path.replace(/\\/g, '/')}</code>
          {row.count ? <span className="muted small">{t(`${row.count} 個檔案`, `${row.count} files`)}</span> : null}
        </span>
      </button>
      {open && <DeliverableSource run={run} row={row} />}
    </div>
  );
}

function DeliverableSource({ run, row }: { run: WorkflowRun; row: ReturnType<typeof deliverableRows>[number] }) {
  const t = useT();
  const exec = Object.values(run.agents).filter((a) => a.role === 'executor').sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))[0];
  const events = useAgentEvents(run.id, exec?.id ?? '');
  const name = row.path.split(/[\\/]/).pop() ?? row.path;
  // A file no edit tool changed: the implementer's commands whose text names it (latest state of each call), to look at.
  const named = row.editedBy.length ? [] : [...new Map(events.filter((e) => e.kind === 'tool' && e.tool?.category === 'command').map((e) => [e.seq, e])).values()].filter((e) => e.tool!.title.includes(name));
  return (
    <div className="deliverable-body small">
      {row.editedBy.length ? (
        <div title={t('agent 用編輯工具改的', 'Changed with an edit tool')}>{t(`改動者：${row.editedBy.map((id) => roleLabel(t, run.agents[id]?.role ?? 'executor')).join('、')}`, `Changed by: ${row.editedBy.map((id) => roleLabel(t, run.agents[id]?.role ?? 'executor')).join(', ')}`)}</div>
      ) : (
        <div className="muted">{t('由資料夾比對發現：工作流結束時比對工作資料夾得知這個改動，紀錄裡沒有哪個 agent 用編輯工具改了這個檔案。', 'Found by comparing the folder: the working folder changed here when the workflow ended; no agent edited this file with the edit tool in the records.')}</div>
      )}
      {named.map((e) => (
        <div key={e.seq} className="deliverable-cmd">
          <div className="muted tiny">{t(`指令文字提到這個檔名，活動紀錄第 ${e.seq} 筆。只是文字比對，不一定是它寫的。`, `A command whose text has this file name, activity log event ${e.seq}. A text match only, not proof that it wrote the file.`)}</div>
          <pre>{e.tool!.title}</pre>
        </div>
      ))}
    </div>
  );
}

/** The file name an image's address (fileUrl) points at, for its text alternative. */
function imageName(src: string): string {
  try {
    return (new URL(src).searchParams.get('path') ?? '').split(/[\\/]/).pop() ?? '';
  } catch {
    return '';
  }
}

/**
 * An image enlarged over the page: a click, Enter, Space or Esc closes it. It takes the focus when it opens and keeps it
 * while open (Tab does not move behind it); closed, the focus goes back to what opened it (the thumbnail or attachment).
 */
function Lightbox({ src, onClose }: { src: string; onClose: () => void }) {
  const t = useT();
  const [opener] = useState(() => (document.activeElement instanceof HTMLElement ? document.activeElement : null));
  const close = () => {
    onClose();
    opener?.focus();
  };
  const name = imageName(src) || t('圖片', 'image');
  return (
    <button
      type="button"
      className="lightbox"
      autoFocus
      onClick={close}
      onKeyDown={(e) => {
        // (Esc closes only this, not what it was opened from.)
        if (e.key === 'Escape' || e.key === 'Tab') e.preventDefault();
        if (e.key === 'Escape') close();
      }}
      aria-label={t(`關閉放大的圖片：${name}`, `Close the enlarged image: ${name}`)}
    >
      <img src={src} alt={name} />
    </button>
  );
}

/** The conversation shown last and whether the work panel was there: its next message starts with it, until its earlier ones are loaded. */
let panelWas = { thread: '', panel: false };

export function Chat({ id }: { id?: string }) {
  const t = useT();
  const settings = useAppSettings();
  const providers = useProviders();
  const host = useHostInfo();
  const run = useWorkflow(id);
  const deleted = useDeleted(id);
  // The conversation this message belongs to, and its earlier messages (shown above it, oldest first).
  const summaries = useWorkflows();
  const threads = useThreads();
  const thread = threads.find((th) => !!run && th.ids.includes(run.id));
  // Renaming the conversation: from ⋯, a double click on the title or F2 on it (its row in the chat list does it too).
  // Done, the focus goes back to the title.
  const [renaming, setRenaming] = useState(false);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const wasRenaming = useRef(false);
  useEffect(() => {
    if (renaming) {
      wasRenaming.current = true;
      return;
    }
    if (!wasRenaming.current) return;
    wasRenaming.current = false;
    if (!document.activeElement || document.activeElement === document.body) titleRef.current?.focus();
  }, [renaming]);
  const threadKey = run ? run.config.threadId ?? run.id : '';
  const earlierIds = run
    ? summaries
        // (One that cannot be read is asked for once it can.)
        .filter((s) => (s.threadId ?? s.id) === threadKey && s.createdAt < run.createdAt && !s.replacedBy && !s.damaged)
        .sort((a, b) => a.createdAt - b.createdAt)
        .map((s) => s.id)
    : [];
  const earlierKey = earlierIds.join(',');
  // Opened by its link (or the way back): the messages after it are not on this page.
  const newer = run ? summaries.filter((s) => (s.threadId ?? s.id) === threadKey && s.createdAt > run.createdAt && !s.replacedBy).sort((a, b) => b.createdAt - a.createdAt) : [];
  const [{ key: loadedKey, runs: earlier }, setEarlier] = useState<{ key: string; runs: WorkflowRun[] }>({ key: '', runs: [] });
  useEffect(() => {
    let live = true;
    Promise.all(earlierIds.map((eid) => hub.call<WorkflowRun>('workflows.get', { id: eid }).catch(() => null))).then((list) => live && setEarlier({ key: earlierKey, runs: list.filter((r): r is WorkflowRun => !!r) }));
    return () => {
      live = false;
    };
  }, [earlierKey]); // eslint-disable-line react-hooks/exhaustive-deps
  // One that is over can still change: a process it left running ends.
  useEffect(() => hub.on('workflow', (d: WorkflowRun) => setEarlier((e) => (e.runs.some((r) => r.id === d?.id) ? { ...e, runs: e.runs.map((r) => (r.id === d.id ? d : r)) } : e))), []);
  const [draft, setDraft] = useState<RoleDraft | null>(null);
  // The settings window; opened with what the check before sending found, it shows the part an error is about.
  const [rolesOpen, setRolesOpen] = useState<boolean | PreflightItem[]>(false);
  const [error, setError] = useState<string>();
  // What is written here and not sent is kept by the conversation (its next message is another page). By `id`, not by
  // whether the workflow is there: until an existing conversation is loaded it is not the new-chat page.
  const draftKey = id ? threadKey || id : NEW_CHAT;
  const sending = useUnsent(draftKey, (u) => !!u.sending);
  const held = useUnsent(draftKey, (u) => u.held);
  const [lightbox, setLightbox] = useState<string>();
  const [agentMap, setAgentMap] = useState(false);
  const [graphOpen, setGraphOpen] = useState(false);
  const [, tick] = useState(0);
  const scroller = useRef<HTMLDivElement>(null);
  // Following the newest entries while the user is at the bottom; reading older ones (scrolled up, or opened something
  // above) keeps the place, with a way back to the newest.
  const follow = useRef(true);
  const [away, setAway] = useState(false);
  const toLatest = () => {
    follow.current = true;
    setAway(false);
    if (scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
  };

  // The saved draft, or the default only when the saved settings were read and hold none (draftInit.ts). Until then
  // the page shows "loading" (or the read error with a retry), so nothing can save over the saved draft.
  const [draftError, setDraftError] = useState<string | null>(null);
  const latest = useRef({ providers, host });
  latest.current = { providers, host };
  const init = useRef<DraftInit<RoleDraft> | undefined>(undefined);
  init.current ??= draftInit<RoleDraft>({
    read: () => hub.call('settings.get'),
    makeDefault: () => defaultDraft(latest.current.providers, latest.current.host?.defaultCwd ?? ''),
    set: (d) => {
      const cwd = d.cwd || latest.current.host?.defaultCwd || '';
      // (settingsOf: an earlier version saved a message's own fields with them.)
      setDraft((cur) => cur ?? { ...settingsOf(d), cwd, ...unsentOf(NEW_CHAT).settings });
    },
    fail: setDraftError,
  });
  useEffect(() => {
    if (host && providers.length) void init.current!.start();
  }, [!!host, providers.length > 0]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => init.current!.saved(settings.draft), [settings.draft]);
  useEffect(() => hub.on('reconnect', () => void init.current!.retry()), []);

  useEffect(() => {
    if (run?.status !== 'running' && run?.status !== 'waiting_human' && run?.status !== 'paused') return;
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [run?.status]);

  const items = useMemo(() => (run ? timeline(run, t, true) : []), [run, t]);
  // The work panel (the desktop app; VS Code's side bar has no room). Beside the chat, as the user left it, and by itself
  // once there is something in it until they first choose; over the chat in a narrow window, only while asked for.
  const work = useMemo(() => (run ? workItems([...earlier, run]) : undefined), [earlier, run]);
  const isWide = useWide();
  const [panelOver, setPanelOver] = useState(false);
  const panelBtn = useRef<HTMLButtonElement>(null);
  const hasPanel = !!work && !!host && host.host !== 'vscode';
  const allLoaded = !!run && loadedKey === earlierKey && summaries.some((s) => s.id === run.id);
  const panel = hasPanel && (isWide ? (settings.workPanel ?? (work.any || (!allLoaded && panelWas.thread === threadKey && panelWas.panel))) : panelOver);
  useEffect(() => {
    if (allLoaded && isWide) panelWas = { thread: threadKey, panel };
  }, [allLoaded, isWide, panel, threadKey]);
  // Over the chat only while asked for there: not again when the window gets narrow the next time.
  useEffect(() => {
    if (isWide) setPanelOver(false);
  }, [isWide]);
  const [detail, setDetail] = useState<WorkDetail>();
  // A choice that could not be saved (a panel open or not) is said until one is, or the note is closed. What else went
  // wrong stays.
  const unsaved = useRef<string>(undefined);
  const onSaved = (failed?: string) => {
    const last = unsaved.current;
    unsaved.current = failed;
    setError((now) => failed ?? (now === last ? undefined : now));
  };
  const showPanel = (v: boolean) => {
    if (!v) panelBtn.current?.focus();
    if (!isWide) return setPanelOver(v);
    saveSettings({ workPanel: v }).then(
      () => onSaved(),
      (e: Error) => onSaved(t(`工作面板的開合沒有存下來：${e.message}`, `Whether the work panel is open was not saved: ${e.message}`)),
    );
  };
  /** Show an agent's card, as its window's button asks: the page then stays there instead of following the newest entries. */
  const showCard = (a: AgentRunInfo) => {
    if (panelOver) showPanel(false);
    const el = scroller.current;
    if (!el) return;
    follow.current = false;
    // A sub-agent's card may be folded in its batch's row, and that row with the finished ones: then that of the agent above it.
    let card: Element | null = null;
    for (let x: AgentRunInfo | undefined = a; x && !card; x = run?.agents[x.parentId ?? '']) card = el.querySelector(`[data-agent-id="${x.id}"], [data-batch~="${x.id}"]`);
    card?.scrollIntoView({ block: 'start' });
    follow.current = atEnd(el);
    setAway(!follow.current);
  };

  // Content that grows on its own (a card's records arriving, a live step) keeps a following view at the bottom.
  const lastInput = useRef(0);
  const column = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = column.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (follow.current && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [!!run]); // eslint-disable-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    if (follow.current && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
  });

  // The user's own setup, once another flow was picked over it (`own` below), to come back to with 「原本的設定」: a
  // conversation's is kept while the app runs, the one for new conversations in the settings (here too, until the saved
  // one arrives). A conversation without one of its own, such as one started in that flow, goes back to the latter.
  const ownNew = useRef<Setup | undefined>(undefined);
  const ownKept = useUnsent(draftKey, (u) => u.own);
  const before = (run ? ownKept : ownNew.current) ?? settings.flowBefore;
  /** Whether it was saved. */
  const updateDraft = (d: RoleDraft, own?: RoleDraft): Promise<boolean> => {
    setError(undefined);
    setDraft(d);
    if (own) ownNew.current = forNewConversations(setupOf(own));
    keepUnsent(NEW_CHAT, () => ({ settings: onceOnly(d), picked: d }));
    // What is for one conversation only (whole-computer access, the security check, an independent review) is not kept
    // for new ones.
    return saveSettings({ draft: forNewConversations(d, settings.draft ?? ownNew.current), ...(own ? { flowBefore: ownNew.current } : {}) }).then(
      () => true,
      (e) => (setError((e as Error).message), false),
    );
  };

  const active = !!run && (run.status === 'running' || run.status === 'paused' || run.status === 'waiting_human');
  const paused = run?.status === 'paused';
  // In a conversation the settings stay editable: a running workflow takes them from the next agent on,
  // a finished one uses them for the follow-up message. Shown are the workflow's own as they are now (it changes them
  // too: automatic failover, another window), with what was chosen here over them: for the next message (`next`), and for
  // the running one until it shows that itself (`told`; `done`: the hub has it, so the next state of it does).
  const [next, setNext] = useState<Partial<WorkflowConfig>>();
  const [told, setTold] = useState<{ settings: Partial<WorkflowConfig>; done?: boolean }[]>([]);
  // Chosen for the next message, so kept with its text: opening the conversation again shows both.
  useEffect(() => setNext(run ? unsentOf(draftKey).settings : undefined), [id, !!run]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => setTold((list) => (list.some((c) => c.done) ? list.filter((c) => !c.done) : list)), [run]);
  const runDraft = useMemo<RoleDraft | null>(() => (run && (next || told.length) ? Object.assign({ ...withKept(run.config, next ?? {}, active) }, ...told.map((c) => c.settings)) : null), [run, next, told, active]);
  const runShown: RoleDraft | null = run ? (runDraft ?? run.config) : draft;
  // An isolated run's config points at its temporary copy; follow-ups start from the user's project (see send), so
  // the composer and the settings show that folder too, unless another one was picked.
  const origCwd = run?.worktree?.origCwd;
  const shown: RoleDraft | null = useMemo(
    () => (run && runShown && origCwd && runShown.cwd === run.config.cwd ? { ...runShown, cwd: origCwd } : runShown),
    [run, runShown, origCwd],
  );
  // What a workflow keeps as it started: while it is at work the controls show its own. What was chosen here instead waits
  // for the next message (`shown` has it, so nothing of it is lost), and is said.
  const own: (Started & Pick<WorkflowConfig, 'review'>) | undefined = run ? { cwd: origCwd ?? run.config.cwd, isolation: run.config.isolation, securityReview: run.config.securityReview, review: run.config.review } : undefined;
  const started = active ? own : undefined;
  const apart = shown?.isolation === 'worktree';
  const waits =
    own && shown
      ? [
          apart !== (own.isolation === 'worktree') && (apart ? t('改用隔離模式', 'isolation on') : t('不用隔離模式', 'isolation off')),
          shown.cwd !== own.cwd && t(`工作資料夾改成 ${folderName(shown.cwd)}`, `working folder ${folderName(shown.cwd)}`),
          !shown.review !== !own.review && (shown.review ? t('改成獨立審查', 'review only') : t('不再是獨立審查', 'no longer a review only')),
          !shown.securityReview !== !own.securityReview && (shown.securityReview ? t('開啟安全檢查', 'security check on') : t('關閉安全檢查', 'security check off')),
        ]
          .filter(Boolean)
          .join(t('、', ', '))
      : '';
  // Said where a stopped workflow is taken up again, before its agents start.
  const asBefore = waits && t(` 這些改動從下一則訊息起才生效，接續的工作流不會套用：${waits}。`, ` These changes apply from the next message on, not to the resumed workflow: ${waits}.`);
  // Who automatic assignment would pick for the next message: a new one, or the follow-up of one that is over.
  const preview = useAssignPreview(active ? null : shown, providers);
  const changeSettings = (d: RoleDraft, own?: RoleDraft) => {
    if (!run || !shown) return void updateDraft(d, own);
    setError(undefined);
    const later = forNextMessage(d, run.config, active);
    // (Whole-computer access for the next message shows here only: it is not kept.)
    setNext(!active && d.permission === 'full' ? { ...later, permission: 'full' } : later);
    keepUnsent(draftKey, () => ({ settings: later, picked: d, ...(own ? { own: setupOf(own) } : {}) }));
    if (!active) return;
    const tell = (settings: Partial<WorkflowConfig>, call: Promise<unknown>) => {
      const change = { settings };
      setTold((list) => [...list, change]);
      call.then(
        () => setTold((list) => list.map((c) => (c === change ? { ...c, done: true } : c))),
        (e) => {
          // Refused: the settings as they really are, and why.
          setTold((list) => list.filter((c) => c !== change));
          setError((e as Error).message);
        },
      );
    };
    if (memoryMode(d) !== memoryMode(shown)) tell({ memory: d.memory }, hub.call('workflows.setMemoryMode', { id: run.id, mode: memoryMode(d) }));
    const patch = runChange(shown, d, run.config);
    if (Object.keys(patch).length) tell(Object.fromEntries(Object.keys(patch).map((k) => [k, d[k as keyof RoleDraft]])), hub.call('workflows.updateConfig', { id: run.id, patch }));
  };
  // Pressed again before the page shows that it goes on (a moment after the answer), it is not resumed a second time.
  const resuming = useRef(false);
  const resume = async (note: string): Promise<boolean> => {
    if (!run || resuming.current) return false;
    resuming.current = true;
    try {
      await hub.call('workflows.resume', { id: run.id, note });
      setTimeout(() => (resuming.current = false), 1000);
      return true;
    } catch (e) {
      resuming.current = false;
      setError((e as Error).message);
      return false;
    }
  };
  // Takes up a stopped or interrupted workflow again, with what the page shows: settings changed here meanwhile were kept
  // for the next message, so they are handed over first.
  const resumeStopped = async () => {
    if (!run || resuming.current) return;
    resuming.current = true;
    setError(undefined);
    const now = runDraft ?? run.config;
    const patch = runChange(run.config, now, run.config);
    try {
      if (Object.keys(patch).length) await hub.call('workflows.updateConfig', { id: run.id, patch });
      if (memoryMode(now) !== memoryMode(run.config)) await hub.call('workflows.setMemoryMode', { id: run.id, mode: memoryMode(now) });
      await hub.call('workflows.resumeInterrupted', { id: run.id });
      setTimeout(() => (resuming.current = false), 1000);
      const later = forNextMessage(now, run.config, true);
      setNext(later);
      keepUnsent(draftKey, () => ({ settings: later }));
    } catch (e) {
      resuming.current = false;
      setError((e as Error).message);
    }
  };
  const applyNow = () => {
    if (!run) return;
    setError(undefined);
    hub
      .call('workflows.updateConfig', { id: run.id, patch: runPatch(runDraft ?? run.config, run.config), restart: true })
      .then(() => setRolesOpen(false))
      .catch((e) => setError((e as Error).message));
  };
  // Found before sending, an error or a warning to ask about (another chat's workflow in the same folder): the user
  // decides to send anyway or not yet. Leaving the page with the question open is "not yet"; so is changing the text, a
  // file or a setting: "send anyway" would send what was checked, not what the page shows.
  const [pre, setPre] = useState<{ items: PreflightItem[]; decide: (go: boolean) => void }>();
  const asked = useUnsent(draftKey, (u) => (pre ? u : undefined));
  useEffect(() => () => pre?.decide(false), [pre, asked]);
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);
  const dryRun = async () => {
    if (!draft?.cwd) return;
    const from = pageNow();
    setRolesOpen(false);
    try {
      const newId = await hub.call<string>('workflows.start', { config: { ...draft, dryRun: true, title: t('試跑', 'Dry run'), goal: t('試跑：只檢查環境、路徑、資源與恢復，不執行 agent', 'Dry run: check environment, paths, resources and recovery; no agent runs') } });
      goOn(from, newId);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const send = async (goal: string, attachments: Attachment[]): Promise<boolean> => {
    if (!draft) return false;
    const from = pageNow();
    setError(undefined);
    let config: WorkflowConfig;
    if (run) {
      config = {
        ...settingsOf(runDraft ?? run.config),
        // An isolated run worked in a temporary copy; follow-ups start from the user's project (unless a new folder was picked).
        cwd: runDraft && runDraft.cwd !== run.config.cwd ? runDraft.cwd : (run.worktree?.origCwd ?? run.config.cwd),
        title: goal.split('\n')[0].slice(0, 60),
        goal: followUpGoal(goal, run),
        // What the user wrote, kept apart from the context added above: Aivenue carries it verbatim to later messages.
        userText: goal,
        userTextNote: undefined,
        continueFrom: run.id,
      };
    } else {
      config = { ...draft, title: goal.split('\n')[0].slice(0, 60), goal, userText: goal, userTextNote: undefined };
    }
    // Follow-ups keep the earlier files available to agents (copied into the new run), marked so this message does not show them.
    config.attachments = [...(run?.config.attachments ?? []).map((a) => ({ ...a, earlier: true })), ...attachments.map((a) => ({ ...a, earlier: false }))];
    if (!config.cwd) {
      setRolesOpen(true);
      setError(t('請先選擇工作資料夾', 'Choose a working folder first'));
      return false;
    }
    // Decisions over their limits: not sent (the hub would refuse them; nothing is cut). The settings open on the field,
    // which names the lines.
    const decideOver = config.review ? decideProblems(config.review.decide) : [];
    if (decideOver.length) {
      setRolesOpen(true);
      setError(decideProblemText(t, decideOver));
      // The field itself, in view and focused, once the settings are drawn, with the first line over a limit selected.
      setTimeout(() => {
        const field = document.getElementById('review-decide') as HTMLTextAreaElement | null;
        if (!field) return;
        field.scrollIntoView({ block: 'center' });
        field.focus();
        const lines = field.value.split('\n');
        const n = decideOver[0].line - 1;
        const start = lines.slice(0, n).reduce((sum, l) => sum + l.length + 1, 0);
        field.setSelectionRange(start, start + (lines[n]?.length ?? 0));
        // Selecting does not always scroll a textarea: the line brought to its middle.
        const lineHeight = parseFloat(getComputedStyle(field).lineHeight) || 20;
        field.scrollTop = Math.max(0, n * lineHeight - field.clientHeight / 2);
      }, 50);
      return false;
    }
    keepUnsent(draftKey, () => ({ sending: true, held: undefined }));
    const was = unsentOf(draftKey);
    // Not sent, and the user did not say so: what was written is kept, with the reason beside it.
    const hold = (why: 'left' | 'changed', found: PreflightItem[]) => (keepUnsent(draftKey, () => ({ held: { why, found } })), false);
    try {
      const checks = await hub.call<PreflightItem[]>('workflows.preflight', { config }).catch(() => [] as PreflightItem[]);
      const found = checks.filter((c) => c.level === 'error' || c.ask);
      // (With nothing to ask, what was written on meanwhile is the next message; the settings are this one's.)
      if (found.length ? unsentOf(draftKey) !== was : unsentOf(draftKey).picked !== was.picked) return hold('changed', found);
      if (found.length) {
        // The page was left while it was checked: nobody to ask.
        const go = here.current && (await new Promise<boolean>((resolve) => setPre({ items: checks, decide: resolve })));
        setPre(undefined);
        if (!go) return here.current ? false : hold('left', found);
      }
      const newId = await hub.call<string>('workflows.start', { config });
      keepUnsent(draftKey, () => ({ settings: undefined }));
      follow.current = true;
      // The next new conversation starts at Full auto again; this one keeps whole-computer access in its own config.
      if (draft?.permission === 'full') setDraft({ ...draft, permission: 'auto' });
      goOn(from, newId);
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      keepUnsent(draftKey, () => ({ sending: false }));
    }
  };

  if (!shown)
    return draftError ? (
      <div className="center-fill">
        <div className="err-text small">{t(`讀不到已存的工作流設定：${draftError}。為了不覆蓋它，先不建立新的設定，連線恢復後會自動重試。`, `Could not read the saved workflow settings: ${draftError}. So as not to overwrite them, no new settings are made yet; this retries when the connection is back.`)}</div>
        <button className="btn" onClick={() => void init.current!.retry()}>
          {t('重試', 'Retry')}
        </button>
      </div>
    ) : (
      <div className="center-fill muted">{t('載入中…', 'Loading…')}</div>
    );
  // Providers that will see the attachments: whom auto picks for the next message, or the configured roles.
  const auto = !active && isAuto(shown);
  const roleProviders = ((): RoleTarget[] => {
    const a = auto ? preview.result : undefined;
    // Auto picks run each provider's default model; configured roles may name their own.
    const of = (picked: string | undefined, role: { provider?: string; model?: string } | null | undefined): RoleTarget | undefined =>
      picked ? { provider: picked } : role?.provider ? { provider: role.provider, model: role.model } : undefined;
    const list: (RoleTarget | undefined)[] = [];
    // An independent review runs its reviewer alone, whatever the other stages say.
    if (shown.review) list.push(of(a?.implement.reviewer, shown.implement.reviewer ?? shown.implement.author));
    if (!shown.review && shown.plan.enabled) list.push(of(a?.plan.author, shown.plan.author), shown.plan.reviewer ? of(a?.plan.reviewer, shown.plan.reviewer) : undefined);
    if (!shown.review && shown.implement.enabled) list.push(of(a?.implement.author, shown.implement.author), shown.implement.reviewer ? of(a?.implement.reviewer, shown.implement.reviewer) : undefined);
    return list.filter((x): x is RoleTarget => !!x);
  })();
  // No provider signed in at all (a new chat): one empty state says so and leads to signing in; the notes that would say
  // the same give way, and the roles summary says nothing can be assigned instead of naming providers.
  // Not while sign-ins are still being checked (each start checks them again) or one could not be read: that would flash
  // the empty state, or keep it for a provider that may well be signed in.
  const checkingProviders = providers.some((p) => p.auth.state === 'checking' || (p.installed && p.auth.state === 'unknown'));
  const noProvider = !run && providers.length > 0 && !checkingProviders && !providers.some((p) => p.installed && p.auth.state === 'logged_in');
  const unassigned = !run && !checkingProviders && (noProvider || (isAuto(shown) && !!preview.error));
  // A new chat offers the folders of the latest conversations, one click each (from the chat list: nothing new is kept).
  const recent = run ? [] : recentFolders(threads, shown.cwd);
  const missing = !run && !noProvider && !isAuto(shown) ? missingProviders(shown, providers) : [];
  // The header's state: what the workflow waits for from you when it does (an answer, an approval, a decision), else its
  // state; an icon and a short word, coloured only while it runs, waits for you, missed its goal or failed.
  const head = run
    ? (() => {
        const k = waitKind(run);
        if (k) return { word: waitWord(t, k), cls: 'warn', icon: WAIT_ICON[k], spin: false };
        const reset = resetAt(run);
        if (reset) return { word: resetWord(t, reset), cls: 'reset', icon: TimerReset, spin: false };
        const st = wfStatus(t, run.status);
        return { word: st.label, cls: st.cls, icon: STATUS_ICON[run.status], spin: run.status === 'running' };
      })()
    : null;
  // How long it ran (to its end, or so far), in words; when it started and ended in the tooltip. An interrupted one (the
  // app closed while it ran) counts to when it was interrupted, never on to now.
  const end = run ? (run.endedAt ?? (run.status === 'interrupted' ? (run.interruptedAt ?? run.updatedAt) : undefined)) : undefined;
  // (Less the time it lay interrupted or stopped before it was resumed, or waited for a quota reset.)
  const began = run ? run.createdAt + (run.timing?.idleMs ?? 0) + (run.timing?.idleSince ? Date.now() - run.timing.idleSince : 0) : 0;
  const took = run ? duration(t, began, end, 1) : '';
  const tookS = run ? Math.max(0, Math.round(((end ?? Date.now()) - began) / 1000)) : 0;
  const when = run
    ? end
      ? run.endedAt
        ? t(`開始 ${fullTime(run.createdAt)}，結束 ${fullTime(end)}`, `Started ${fullTime(run.createdAt)}, ended ${fullTime(end)}`)
        : t(`開始 ${fullTime(run.createdAt)}，中斷 ${fullTime(end)}`, `Started ${fullTime(run.createdAt)}, interrupted ${fullTime(end)}`)
      : t(`開始 ${fullTime(run.createdAt)}`, `Started ${fullTime(run.createdAt)}`)
    : '';
  const title = run ? (thread?.title ?? run.config.title) : '';
  const stopRun = async () => {
    if (run && (await confirmStop(t))) hub.call('workflows.cancel', { id: run.id }).catch((e) => setError((e as Error).message));
  };
  const deleteRun = async () => {
    if (run && (await deleteConversation(t, thread?.ids ?? [run.id], thread ?? { copyLeft: run.worktree?.state === 'active', filesLeft: run.worktree?.filesLeft, processes: run.processes?.filter(procAlive).length }))) navigate('new');
  };
  // A failure is said once: when a turn's error line already gives it whole, the end of the chat does not repeat it (the
  // record line 「工作流失敗」 says the state there; without that line, a note with the word does).
  const failure = run?.status === 'failed' ? run.error?.trim() : undefined;
  // External actions known to be done.
  const doneOutside = run?.sideEffects?.filter((e) => !e.unsure).length;
  const failureInTurn = !!run && !!failure && Object.values(run.agents).some((a) => !a.parentId && a.status === 'failed' && !!a.error && a.error.includes(failure));
  const failureLine = items.some((it) => it.type === 'divider' && it.line.tone === 'failed');

  const composer = (
    <>
      {missing.length > 0 && (
        <div className="note warn">
          {t(`${missing.join('、')} 尚未登入。`, `${missing.join(', ')} not signed in. `)}
          <a href="#/settings/providers">{t('前往登入', 'Sign in')}</a>
        </div>
      )}
      {/* (While the settings window is open it stands there, not behind it.) */}
      {error && !rolesOpen && <ErrorNote onClose={() => setError(undefined)}>{error}</ErrorNote>}
      {held && (
        <ErrorNote onClose={() => keepUnsent(draftKey, () => ({ held: undefined }))}>
          {held.why === 'left'
            ? t('這則訊息還沒有送出：預檢發現以下問題，而你離開了這個頁面。', 'This message was not sent: the check found the problems below, and you had left this page.')
            : t('這則訊息還沒有送出：預檢完成前，內容或設定改過了。要送出現在的內容，請再送一次。', 'This message was not sent: its text or settings changed before the check ended. Send it again to send it as it is now.')}
          <PreflightList items={held.found} />
        </ErrorNote>
      )}
      {pre && (
        <div className={cx('note', pre.items.some((c) => c.level === 'error') ? 'err' : 'warn')} role="alert">
          <div>{t('送出前的預檢發現問題：', 'The check before sending found problems:')}</div>
          <PreflightList items={pre.items} />
          <div className="row gap">
            <button
              className="btn small"
              onClick={() => {
                pre.decide(false);
                const errors = pre.items.filter((c) => c.level === 'error');
                // (Back to writing. The question is gone, and the button with it.)
                if (!errors.length) return void (tapped || document.querySelector<HTMLElement>('.composer textarea')?.focus());
                setRolesOpen(pre.items);
                setError(errors.map((c) => c.message).join('\n'));
              }}
            >
              {pre.items.some((c) => c.level === 'error') ? t('先不送，我去處理', 'Not yet, I will fix it') : t('先不送', 'Not yet')}
            </button>
            <button className="btn small danger" onClick={() => pre.decide(true)}>
              {t('仍然送出', 'Send anyway')}
            </button>
          </div>
        </div>
      )}
      {!run && !noProvider && preview.error && <div className="note warn">{preview.error}</div>}
      <Composer
        draftKey={draftKey}
        focusOnOpen={!id}
        draft={{ ...shown, ...started }}
        providers={providers}
        preview={run ? undefined : preview.result}
        roleProviders={roleProviders}
        canPickFiles={!!host?.canPickFiles}
        busy={sending}
        disabled={active && !paused && run?.status !== 'running'}
        onSend={send}
        runState={run?.status === 'running' ? 'running' : paused ? 'paused' : undefined}
        onPause={() => run && hub.call('workflows.pause', { id: run.id }).catch((e) => setError((e as Error).message))}
        onStop={() => void stopRun()}
        unassigned={unassigned}
        onResume={resume}
        onSay={(text, attachments) =>
          run
            ? hub.call('workflows.say', { id: run.id, text, attachments }).then(
                () => true,
                (e) => (setError((e as Error).message), false),
              )
            : Promise.resolve(false)
        }
        onOpenRoles={() => setRolesOpen(true)}
        // VS Code keeps the composer minimal: attach, permission, roles.
        compact={host?.host === 'vscode'}
        onAdvisor={(advisor) => changeSettings({ ...shown, advisor })}
        flow={{ draft: shown, before, running: active ? (run.config.review ? 'review' : 'build') : undefined, onChange: changeSettings }}
        extra={run ? <ContextPie run={run} providers={providers} /> : undefined}
        onSafety={(v) => changeSettings({ ...shown, ...(v.permission ? { permission: v.permission } : {}), ...(v.isolation !== undefined && !active ? { isolation: v.isolation ? 'worktree' : 'none' } : {}) })}
        placeholder={
          active
            ? run!.status === 'waiting_human'
              ? t('請先回應上方的問題', 'Answer the question above first')
              : paused
                ? t('已暫停，可以補充說明後按繼續', 'Paused: add a note if you like, then resume')
                : resetAt(run!)
                ? t('在等額度重置，訊息會在繼續時交給 agent', 'Waiting for a quota reset: a message goes to the agent when it goes on')
                : t('agent 正在工作，訊息會立刻交給它們', 'Agents are working; a message goes to them right away')
            : run
              ? t('接著要做什麼？', 'What next?')
              : t('描述要完成的任務…', 'Describe the task…')
        }
      />
      {active && waits && <div className="muted tiny next-line" role="status">{t(`從下一則訊息起生效：${waits}。目前的工作流不受影響`, `From the next message on: ${waits}. The workflow at work is not affected`)}</div>}
      {/* Where the next message starts a workflow (one at work already has its accounts), and once it is known whom auto
          assignment would pick. */}
      {!active && !noProvider && !(auto && !preview.result) && <QuotaLine ids={quotaUsers(shown, roleProviders.map((r) => r.provider))} providers={providers} onOpen={() => setRolesOpen(true)} />}
    </>
  );

  // Deleted while open (here or in another window): said so, with nothing left to act on, and a way out.
  if (id && deleted && !run)
    return (
      <div className="chat">
        <div className="chat-deleted">
          <div className="note warn" role="status">
            {t('這段對話已刪除，可能是在另一個視窗刪的，不能再接續或操作。', 'This chat was deleted, perhaps in another window: it cannot be continued or changed.')}
          </div>
          <button className="btn primary" onClick={() => navigate('new')}>
            {t('開新對話', 'Start a new chat')}
          </button>
        </div>
      </div>
    );

  // A record that cannot be read: this whole chat's (there is no workflow to show), or its first message's.
  const lost = summaries.find((s) => s.damaged && s.id === (run ? threadKey : id));
  if (lost && !run)
    return (
      <div className="chat">
        <div className="chat-deleted">
          <h1 className="home-title">{lost.title}</h1>
          <DamagedRecord w={lost}>
            {lost.held
              ? t('這段對話的紀錄現在讀不出來，可能有別的程式正在使用。過一會兒按「再讀一次」，讀得出來就會顯示，也回到清單。', 'The record of this chat cannot be read right now; another program may be using it. Press "Read again" in a while: once it can be read, the chat is shown and back in the list.')
              : t('這段對話的紀錄讀不出來，所以看不到內容。', 'The record of this chat could not be read, so there is nothing to show.')}
          </DamagedRecord>
          <div className="row gap">
            <button className="btn primary" onClick={() => navigate('new')}>
              {t('開新對話', 'Start a new chat')}
            </button>
            <button className="btn danger" onClick={() => void deleteConversation(t, [lost.id], lost).then((gone) => gone && navigate('new'))}>
              {t('刪除對話…', 'Delete chat…')}
            </button>
          </div>
        </div>
      </div>
    );

  // An existing conversation's page is never the new chat's: what is written there would start another one.
  if (id && !run)
    return run === undefined ? (
      <div className="center-fill muted loading">{t('載入中…', 'Loading…')}</div>
    ) : (
      <div className="chat">
        <div className="chat-deleted">
          <div className="note warn" role="status">
            {t('找不到這段對話，可能已經刪除，或這是舊的連結。', 'This chat is not here: it may have been deleted, or the link is an old one.')}
          </div>
          <button className="btn primary" onClick={() => navigate('new')}>
            {t('開新對話', 'Start a new chat')}
          </button>
        </div>
      </div>
    );

  return (
    <div className={cx('chat', panel && 'paneled')}>
      {run && (
        <>
        {/* One row: the title (cut first, two lines at most in a narrow column; F2 or a double click renames it), its
            state in an icon and a word, how long it ran (the first to go when room runs out, still in the title's
            tooltip and read out); then the agent map, ⋯ (rename, the records, delete) and 停止 while it runs. */}
        <header className="topbar">
          <div className="topbar-title">
            {renaming ? (
              <RenameInput id={run.id} title={title} onDone={() => setRenaming(false)} className="title-rename" />
            ) : (
              <h1
                ref={titleRef}
                className="title-text"
                tabIndex={0}
                title={[title, [head!.word, took].filter(Boolean).join(' · '), t('按 F2 或連按兩下重新命名', 'F2 or a double click renames it')].join('\n')}
                onDoubleClick={() => setRenaming(true)}
                onKeyDown={(e) => {
                  if (e.key === 'F2') {
                    e.preventDefault();
                    setRenaming(true);
                  }
                }}
              >
                {title}
              </h1>
            )}
            <span className={cx('status', head!.cls)} aria-live="polite">
              <Ico i={head!.icon} size={14} className={head!.spin ? 'spin' : undefined} /> {head!.word}
            </span>
            {took && (
              <time className="run-time" dateTime={`PT${tookS}S`} title={when}>
                {took}
              </time>
            )}
          </div>
          <div className="topbar-actions">
            <AgentMapButton run={run} thread={earlier.length > 0} onOpen={() => setAgentMap(true)} />
            <GraphButton cwd={run.config.cwd} onOpen={() => setGraphOpen(true)} />
            <RunMenu run={run} providers={providers} onRename={() => setRenaming(true)} onDelete={active ? undefined : () => void deleteRun()} />
            {active && (
              <button className="btn small danger" onClick={() => void stopRun()}>
                {t('停止', 'Stop')}
              </button>
            )}
            {hasPanel && (
              <button ref={panelBtn} type="button" className={cx('icon-btn', panel && 'on')} aria-expanded={panel} aria-controls={panel ? 'work-panel' : undefined} aria-label={t('工作面板', 'Work panel')} title={t('工作面板：產出的檔案、背景程序、正在工作的 agent', 'Work panel: the files made, background processes, agents at work')} onClick={() => showPanel(!panel)}>
                <Ico i={PanelRight} size={16} />
              </button>
            )}
          </div>
        </header>
        {/* The folder this chat works in, whole: it never follows the window it is viewed from. */}
        <CwdBar run={run} />
        </>
      )}

      {!run ? (
        // A new chat: a working header at the column's left, not a greeting. Its title, then (with no provider signed in)
        // the one thing to do first, the composer, and the providers in one line.
        <div className="home">
          <div className="home-col">
            <h1 className="home-title">{t('新對話', 'New chat')}</h1>
            {noProvider && (
              <div className="home-empty">
                <span className="home-empty-text">
                  <Ico i={LogIn} size={16} /> {t('還沒有登入任何供應商', 'No provider is signed in yet')}
                </span>
                <a className="btn primary" href="#/settings/providers">
                  {t('前往登入', 'Sign in')}
                </a>
              </div>
            )}
            <div className="home-composer">{composer}</div>
            {recent.length > 0 && (
              <div className="home-recent" role="group" aria-labelledby="home-recent-label">
                <span className="home-recent-label" id="home-recent-label">
                  {t('最近的資料夾', 'Recent folders')}
                </span>
                {recent.map((dir) => (
                  <button key={dir} type="button" className="home-recent-btn" title={dir} onClick={() => updateDraft({ ...shown, cwd: dir })}>
                    <Ico i={Folder} size={14} />
                    <bdi className="home-recent-name">{folderName(dir)}</bdi>
                  </button>
                ))}
              </div>
            )}
            {!noProvider && <ProviderLine providers={providers} />}
          </div>
        </div>
      ) : (
        <>
          <div
            className="thread"
            ref={scroller}
            onScroll={() => {
              const el = scroller.current!;
              // Only the user leaves the newest entries (wheel, touch, keys, the scroll bar): a scroll the page made
              // itself while content grew is put back at the bottom.
              if (atEnd(el)) follow.current = true;
              else if (Date.now() - lastInput.current < 1000) follow.current = false;
              else if (follow.current) el.scrollTop = el.scrollHeight;
              setAway(!follow.current);
            }}
            onWheel={() => (lastInput.current = Date.now())}
            onTouchMove={() => (lastInput.current = Date.now())}
            onKeyDown={() => (lastInput.current = Date.now())}
            onMouseDown={() => (lastInput.current = Date.now())}
            onClickCapture={(e) => {
              // Opening something that is not at the bottom (an output, a log) keeps it where it is.
              const el = scroller.current!;
              const box = (e.target as HTMLElement).getBoundingClientRect();
              if (box.bottom < el.getBoundingClientRect().bottom - 160) {
                follow.current = false;
                setAway(true);
              }
            }}
          >
            <div className="column" ref={column}>
              <FullAccessBanner run={run} />
              {lost && (
                <DamagedRecord w={lost}>
                  {t(`這段對話的第一則訊息（${msgTime(lost.createdAt)}）${lost.held ? '現在讀不出來，可能有別的程式正在使用' : '讀不出來'}。`, `The first message of this chat (${msgTime(lost.createdAt)}) ${lost.held ? 'cannot be read right now; another program may be using it' : 'could not be read'}.`)}
                </DamagedRecord>
              )}
              {earlier.map((r, i) => (
                <EarlierMessage key={r.id} run={r} before={earlier.slice(0, i)} providers={providers} onImage={setLightbox} />
              ))}
              {items.map((it) => {
                if (it.type === 'user' && it.midRun) return <MidRunMessage key={it.key} runId={run.id} ts={it.ts} text={it.text} files={it.files} onImage={setLightbox} delivered={it.delivered} replies={it.replies} planUpdated={it.planUpdated} />;
                if (it.type === 'user')
                  return (
                    <div key={it.key} className="user-block">
                      {ownAttachments(run, earlier).length > 0 && (
                        <div className="atts right">
                          {ownAttachments(run, earlier).map((a) => (
                            <AttachmentChip key={a.path} name={a.name} size={a.size} src={fileUrl(a.path)} onOpen={() => setLightbox(fileUrl(a.path))} />
                          ))}
                        </div>
                      )}
                      {run.config.replaces && (
                        <div className="muted tiny edit-link">
                          <Ico i={Pencil} size={12} /> {t('這是重新送出的版本', 'This is the re-sent version')} ·{' '}
                          <a href={`#/run/${run.config.replaces}`}>{t('查看原版本', 'See the original')}</a>
                        </div>
                      )}
                      <UserMessage run={run} text={it.text} active={active} config={runDraft ? withSettings(run.config, runDraft) : run.config} />
                      {run.replacedBy && (
                        <div className="note small edit-link">
                          {t('這則訊息已重新送出。', 'This message was re-sent.')} <a href={`#/run/${run.replacedBy}`}>{t('前往新版本', 'Go to the new version')}</a>
                        </div>
                      )}
                      {run.assignment && (
                        <details className="assign-card">
                          <summary><Ico i={Shuffle} size={14} /> {t('自動指派', 'Auto assignment')}</summary>
                          {run.assignment.notes.map((n, i) => (
                            <div key={i}>{n}</div>
                          ))}
                        </details>
                      )}
                    </div>
                  );
                if (it.type === 'divider') return <ChatLineView key={it.key} line={it.line} />;
                return <AgentTurn key={it.key} run={run} agent={it.agent} providers={providers} />;
              })}
              <FinalResult run={run} providers={providers} />
              <ReviewResult run={run} providers={providers} />
              {/* The files, one quiet row right under the result. */}
              <Outputs run={run} onImage={setLightbox} />
              <DeniedActions run={run} providers={providers} />
              <OutsideChanges run={run} />
              {/* Those no agent's card shows: the agent has ended, or is not one of this message. */}
              <Approvals run={run} providers={providers} from={(id) => !run.agents[id] || !isLive(run.agents[id])} />
              <WorktreeCard run={run} />
              <ContextAsk run={run} providers={providers} />
              <CompactFailedAsk run={run} providers={providers} />
              {run.pending && (run.pending.question ? <Question key={run.pending.id} run={run} d={run.pending} /> : <Decision key={run.pending.id} run={run} d={run.pending} />)}
              {failure && !failureInTurn && <div className="note err">{run.error}</div>}
              {failure && failureInTurn && !failureLine && (
                <div className="note err">
                  <Ico i={CircleX} size={14} /> {t('工作流失敗', 'Workflow failed')}
                </div>
              )}
              {run.status === 'incomplete' && (
                <div className="note warn">
                  {t(`未完成：${run.incompleteReason ?? '目標沒有達成'}。可以在下方輸入訊息，用相同設定接續。`, `Incomplete: ${run.incompleteReason ?? 'the goal was not met'}. Send a message below to continue with the same setup.`)}
                </div>
              )}
              {run.dryRun && run.preflight && <PreflightList items={run.preflight} showOk />}
              {run.status === 'cancelled' &&
                Object.values(run.stages).some((s) => s?.status === 'cancelled') &&
                !summaries.some((s) => (s.threadId ?? s.id) === threadKey && s.createdAt > run.createdAt) && (
                  <div className="note">
                    {t('這個工作流已停止。按「接續原工作流」會從停下的階段與輪次繼續，計畫、步驟進度、審查與共用上下文都保留。在下方送出新訊息會用相同設定開始下一段工作流，之後就不能再接續這一個。', 'This workflow was stopped. "Resume this workflow" continues it from the stage and round it stopped in, keeping the plan, step progress, reviews and shared context. A new message below starts the next workflow with the same setup, after which this one can no longer be resumed.')}
                    {asBefore}
                    <div className="row gap" style={{ marginTop: 8 }}>
                      <button className="btn small" onClick={() => void resumeStopped()}>
                        {t('接續原工作流', 'Resume this workflow')}
                      </button>
                    </div>
                  </div>
                )}
              {newer.length > 0 && !run.replacedBy && (
                <div className="note small newer-msgs">
                  {t(`這段對話後面還有 ${newer.length} 則訊息。`, newer.length > 1 ? `${newer.length} newer messages follow in this chat.` : 'A newer message follows in this chat.')} <a href={`#/run/${newer[0].id}`}>{t('前往最新的訊息', 'Go to the newest one')}</a>
                </div>
              )}
              {run.status === 'interrupted' && (
                <div className="note warn">
                  {run.interruptedFrom === 'paused'
                    ? t('這個工作流在 Aivenue 重新啟動前已暫停，例如更新時。按「繼續」會從暫停的地方接著做，計畫、步驟進度、審查與共用上下文都保留。', 'This workflow was paused before Aivenue restarted, for example for an update. Continue picks up where it was paused; the plan, step progress, reviews and shared context are kept.')
                    : run.interruptedFrom
                      ? t('Aivenue 重新啟動時這個工作流仍在執行，已中斷，例如更新時。按「接續」會從中斷的階段與輪次接著做，計畫、步驟進度、審查與共用上下文都保留。', 'Aivenue restarted, for example for an update, while this workflow ran, so it was interrupted. Resume picks up from the stage and round it stopped in; the plan, step progress, reviews and shared context are kept.')
                      : t('Aivenue 關閉時這個工作流仍在執行，已中斷。可以在下方輸入訊息，用相同設定接續。', 'Aivenue was closed while this workflow ran, so it was interrupted. Send a message below to continue with the same setup.')}
                  {(run.waits ?? []).some((w) => w.state === 'waiting' && w.timeoutAt > Date.now()) &&
                    t(
                      ` 中斷時有 ${(run.waits ?? []).filter((w) => w.state === 'waiting').length} 個條件在等待：${(run.waits ?? []).filter((w) => w.state === 'waiting').map((w) => w.check.slice(0, 40)).join('、')}。接續時會交給 agent 用同一個 wait_id 繼續等，原本的逾時時間不變。`,
                      ` ${(run.waits ?? []).filter((w) => w.state === 'waiting').length} condition wait(s) were open; continuing hands them to the agents to keep waiting with the same wait_id and deadline.`,
                    )}
                  {Object.entries(run.resets ?? {}).map(([id, r]) =>
                    heldBy(run)?.account === id
                      ? t(` 中斷時在等 ${providerName(providers, id)} 的額度重置（${msgTime(r.at)}），接續後還沒到就繼續等。`, ` It was waiting for ${providerName(providers, id)}'s quota to reset (${msgTime(r.at)}); if that is still to come, it waits on.`)
                      : run.agents[r.agentId ?? '']
                        ? t(` 中斷時裁定者在等 ${providerName(providers, id)} 的額度重置（${msgTime(r.at)}）；接續後不等裁定，由作者繼續修改。`, ` The one who rules on a dispute was waiting for ${providerName(providers, id)}'s quota to reset (${msgTime(r.at)}); on Resume no ruling is waited for, and the author goes on fixing.`)
                        : t(` 中斷時有子 agent 在等 ${providerName(providers, id)} 的額度重置（${msgTime(r.at)}）；接續後，派它的 agent 會馬上開始。`, ` A sub-agent was waiting for ${providerName(providers, id)}'s quota to reset (${msgTime(r.at)}); on Resume, the agent that started it begins at once.`),
                  )}
                  {!!doneOutside && t(` 已做過的 ${doneOutside} 個對外動作不會重做。`, ` The ${doneOutside} external action(s) already done will not be repeated.`)}
                  {!!run.interruptedFrom && asBefore}
                  {!!run.interruptedFrom && (
                    <div className="row gap" style={{ marginTop: 8 }}>
                      <button className="btn primary small" onClick={() => void resumeStopped()}>
                        {run.interruptedFrom === 'paused' ? t('繼續', 'Continue') : t('接續', 'Resume')}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
          <div className="dock">
            <div className="column">
              {/* Back to the newest entries: a small button at the thread's right edge, above the input, never over the
                  text (it takes a line of its own while the reader is away from the end). */}
              {away && (
                <div className="to-latest-row">
                  <button type="button" className="to-latest" onClick={toLatest}>
                    <Ico i={ArrowDown} size={14} /> {t('回到最新', 'Back to latest')}
                  </button>
                </div>
              )}
              <ProgressPanel key={run.id} run={run} providers={providers} onGo={showCard} resultShown={resultShown(run)} beside={panel && isWide} wide={isWide} side={host?.host === 'vscode' ? 'vscode' : 'app'} onSaved={onSaved} />
              {composer}
            </div>
          </div>
          {panel && !isWide && <div className="panel-scrim" onClick={() => showPanel(false)} />}
          {panel && <WorkPanel run={run} items={work} providers={providers} onImage={setLightbox} onOpen={setDetail} onClose={() => showPanel(false)} over={!isWide} />}
          {detail && <WorkDetailWindow detail={detail} runs={[...earlier, run]} providers={providers} opener={panelBtn} onGo={showCard} onClose={() => setDetail(undefined)} />}
        </>
      )}

      {lightbox && <Lightbox src={lightbox} onClose={() => setLightbox(undefined)} />}
      {graphOpen && run && <GraphWindow cwd={run.config.cwd} onClose={() => setGraphOpen(false)} />}
      {agentMap && run && <AgentMap run={{ ...run, agents: earlier.length ? Object.assign({}, ...earlier.map((r) => r.agents), run.agents) : run.agents, processes: [...earlier, run].flatMap((r) => (r.processes ?? []).map((p) => ({ ...p, workflowId: r.id }))) }} providers={providers} onClose={() => setAgentMap(false)} />}
      {rolesOpen && (
        <RoleSettings
          draft={shown}
          providers={providers}
          started={started}
          onApplyNow={active ? applyNow : undefined}
          onDryRun={!run ? dryRun : undefined}
          runId={run?.id}
          notice={
            active
              ? t(
                  '這段對話正在執行，改動在下一個開始的 agent 回合生效，按「立即重新派發」可馬上生效。模型、推理強度、權限、驗收與限制在下一個開始的 agent 回合生效，正在工作的 agent 不受影響。換成獨立審查或從獨立審查換走，從下一則訊息起生效。Skill 與角色指示要新開的對話才生效，接續中的對話不重送。按「立即重新派發」時，受影響的 agent 會停下並用新設定重新派發。你中途送出的訊息會立即送到正在工作的 agent。',
                  'This conversation is running: changes apply from the next agent turn that starts, or now with "Re-dispatch now". Model, effort, permission, verification and limits apply from the next agent turn that starts; working agents keep theirs. Switching to or from an independent review applies from the next message. Skills and role instructions apply to new conversations; a continued one is not sent them again. "Re-dispatch now" has affected agents stop and re-dispatch with the new settings. Messages you send mid-run reach the working agents right away.',
                )
              : run
                ? t('變更會套用到你在這段對話接著送出的訊息。', 'Changes apply to the next message you send in this conversation.')
                : undefined
          }
          canPickFolder={!!host?.canPickFolder}
          before={before}
          found={rolesOpen === true ? undefined : rolesOpen}
          error={error}
          onErrorClose={() => setError(undefined)}
          onChange={changeSettings}
          onClose={() => {
            setRolesOpen(false);
            setError(undefined);
          }}
          onReuse={async () => {
            const from = pageNow();
            setRolesOpen(false);
            if (run) {
              const d = forNewConversations({ ...shown, ...started, cwd: run.worktree?.origCwd ?? run.config.cwd });
              // The user's own setup for new conversations is kept when this one brings another flow. Saved first: the
              // new page starts with the settings there are when it opens.
              if (!(await updateDraft(d, draft && flowInUse(draft) === 'custom' && flowInUse(d) !== 'custom' ? draft : undefined))) return;
            }
            if (pageNow() === from) navigate('new');
          }}
        />
      )}
    </div>
  );
}

/**
 * Opens the agent map; shown when sub-agents are on or anyone was spawned. The numbers are what works right now
 * (sub-agents and advisors, background processes still alive), so a lone main agent never shows one.
 */
function AgentMapButton({ run, onOpen, thread }: { run: WorkflowRun; onOpen: () => void; thread?: boolean }) {
  const t = useT();
  const all = Object.values(run.agents);
  const helpers = all.filter((a) => a.role === 'subagent' || a.role === 'advisor');
  // Also for a conversation of several messages: the map shows every message's agents.
  // Also for background processes: once ended they are listed there, next to the round that started them.
  const procs = run.processes ?? [];
  if (!thread && !run.config.subagents?.enabled && helpers.length === 0 && !procs.length) return null;
  const running = helpers.filter((a) => agentState(t, run, a).works).length;
  const alive = procs.filter((p) => p.alive !== false && !p.endedAt).length;
  const title = [
    t('查看所有 agent 與子 agent：誰、用什麼模型、正在做什麼', 'See every agent and sub-agent: who, which model, what it is doing'),
    helpers.length ? t(`這則訊息派出的 agent：${running} 個執行中，共 ${helpers.length} 個`, `Agents started in this message: ${running} running of ${helpers.length}`) : '',
    procs.length ? t(`背景程序：${alive} 個執行中，共 ${procs.length} 個`, `Background processes: ${alive} running of ${procs.length}`) : '',
  ]
    .filter(Boolean)
    .join('\n');
  // A narrow header keeps its icon (under 400px not the numbers either); the name and the numbers stay in the tooltip
  // and for screen readers.
  return (
    <button className="btn small am-open" onClick={onOpen} title={title}>
      <Ico i={Network} size={14} />
      {running > 0 && <span className="am-dot live" aria-hidden="true" />}
      <span className="am-open-label">{t('分工圖', 'Agent map')}</span>
      {running > 0 && <span className="am-open-count muted">· {running}</span>}
      {alive > 0 && (
        <span className="am-open-count muted">
          <Ico i={Activity} size={14} /> {alive}
        </span>
      )}
    </button>
  );
}

/**
 * Opens the graph window (圖譜): shown while Graphify is on and installed and this chat's folder has a graph or one is
 * being built (then with a spinner and the word for it). The name stays in the tooltip and for screen readers when narrow.
 */
function GraphButton({ cwd, onOpen }: { cwd: string; onOpen: () => void }) {
  const t = useT();
  const views = useGraphViews(cwd);
  // Either tool's graph: the window opens on the tab that has one.
  const live = (['graphify', 'codegraph'] as const).filter((k) => views[k]?.active && (views[k]!.exists || views[k]!.state === 'building'));
  if (!live.length) return null;
  const building = live.some((k) => views[k]!.state === 'building');
  const g = views.graphify;
  const c = views.codegraph;
  const title = [
    t('開啟這個資料夾的圖譜：檔案、函式與它們的呼叫關係', "Open this folder's graph: files, functions and how they call each other"),
    g?.exists ? (g.nodes !== undefined ? t(`Graphify：${g.nodes} 個節點`, `Graphify: ${g.nodes} nodes`) : t('Graphify：有圖譜', 'Graphify: has a graph')) : '',
    c?.exists ? (c.nodes !== undefined ? t(`CodeGraph：${c.nodes} 個符號`, `CodeGraph: ${c.nodes} symbols`) : t('CodeGraph：有索引', 'CodeGraph: indexed')) : '',
    building ? t('正在更新', 'Updating') : '',
  ]
    .filter(Boolean)
    .join('\n');
  return (
    <button className="btn small am-open" onClick={onOpen} title={title} aria-label={building ? t('圖譜，更新中', 'Graph, updating') : t('圖譜', 'Graph')}>
      <Ico i={building ? LoaderCircle : Waypoints} size={14} className={building ? 'spin' : undefined} />
      <span className="am-open-label">{t('圖譜', 'Graph')}</span>
      {building && <span className="am-open-count muted">{t('更新中', 'updating')}</span>}
    </button>
  );
}