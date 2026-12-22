import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ArrowLeftRight, Asterisk, ChevronDown, ChevronRight, CircleOff, Folder, GitBranch, Lightbulb, Shuffle, Workflow, X } from 'lucide-react';
import { Ico } from '../icons';
import type { AdvisorConfig, AssignmentResult, AutoAssignPrefs, ContextConfig, ContextSharing, LimitsConfig, MemoryMode, PermissionLevel, PreflightItem, ProviderInfo, ReviewTask, RoleConfig, StageConfig, VerifyConfig, WorkflowConfig, WorkflowPreset } from '../../../core/src/types';
import { PreflightList, useMenuKeys } from './RunTools';
import { ModelPicker } from './ModelPicker';
import { PERMISSION_ICON, PermissionButton, permissionLabel, permissionRisk, SafetySection, useOpensDown } from './Safety';
import { hub, useModels, useQuotas } from '../api';
import { advisorPairing } from '../../../core/src/advisorPairing';
import { DECIDE_ITEM_MAX, DECIDE_MAX, decideItems, decideProblemText, decideProblems } from '../../../core/src/reviewDecide';
import { fmtContext } from '../../../core/src/modelContext';
import { editFlow, flowModeOf, setupOf, STANDARD_ROUNDS, type Setup } from '../../../core/src/flowMode';
import { FlowButton, roleCount, useFitsRight, useFlowPick, usePresets } from './FlowMenu';
import { useT } from '../i18n';
import { cx, modelLabel, providerColor, providerName } from '../util';
import { Dialog, ErrorNote, FoldSect, Hint, RadioList, Seg, Switch } from './Kit';
import { folderExample } from '../settingsView';

export type RoleDraft = Omit<WorkflowConfig, 'goal' | 'title'>;

/**
 * Picking another flow: the settings after it and, when the user's own setup is left, that one (`own`), which `before`
 * is from then on. `running`: what the conversation's workflow is doing now, when it is not over.
 */
export interface FlowControl {
  before?: Setup;
  running?: 'build' | 'review';
  /** What a pick starts from, when that is not what is shown: see RoleSettings. */
  from?: RoleDraft;
  onChange: (d: RoleDraft, own?: RoleDraft) => void;
}

export function defaultDraft(providers: ProviderInfo[], cwd = ''): RoleDraft {
  const ready = providers.filter((p) => p.installed && p.auth.state === 'logged_in').map((p) => p.spec.id);
  const ids = ready.length ? ready : providers.filter((p) => p.installed).map((p) => p.spec.id);
  const author = ids.includes('claude') ? 'claude' : ids[0] ?? 'claude';
  const reviewer = ids.includes('codex') && author !== 'codex' ? 'codex' : ids.find((x) => x !== author) ?? author;
  const stage = (): StageConfig => ({ enabled: true, author: { provider: author }, reviewer: { provider: reviewer }, maxRounds: 3, humanGate: false });
  return {
    cwd,
    plan: stage(),
    implement: stage(),
    subagents: { enabled: true, allowed: ids, maxDepth: 1, maxConcurrent: 2 },
    assignment: { mode: 'auto', auto: DEFAULT_AUTO },
  };
}

export const DEFAULT_AUTO: AutoAssignPrefs = { priority: 'balanced', crossReview: true, failover: true };

export const isAuto = (d: RoleDraft) => d.assignment?.mode === 'auto';

/** Live preview of what auto mode would pick right now (it steps back from an account with little quota left). */
export function useAssignPreview(draft: RoleDraft | null, providers: ProviderInfo[]): { result?: AssignmentResult; error?: string } {
  const [state, setState] = useState<{ result?: AssignmentResult; error?: string }>({});
  const quotas = useQuotas();
  const key = JSON.stringify([draft?.assignment, providers.map((p) => [p.spec.id, p.auth.state, p.installed]), quotas]);
  useEffect(() => {
    if (!draft || !isAuto(draft)) return setState({});
    let alive = true;
    hub
      .call<AssignmentResult>('assign.preview', { config: { assignment: draft.assignment } })
      .then((result) => alive && setState({ result }))
      .catch((e) => alive && setState({ error: e.message }));
    return () => {
      alive = false;
    };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return state;
}

/**
 * The workflow's security check (docs/next-task-security-audit-skill.md): its code reviewer also reviews with the
 * bundled security-audit skill, statically. Says when it cannot run, so it is never on without effect.
 */
function SecurityCheck({ draft, disabled, locked, onChange }: { draft: RoleDraft; disabled?: boolean; locked?: boolean; onChange: (on: boolean) => void }) {
  const t = useT();
  const on = !!draft.securityReview;
  const noReviewer = !draft.implement.enabled || !draft.implement.reviewer;
  return (
    <section className="sect">
      <label className="check">
        {/* Set before the workflow starts: a running one keeps what it started with (the hub does not take it mid-run). */}
        <input type="checkbox" disabled={disabled || locked} checked={on} onChange={(e) => onChange(e.target.checked)} />
        {t('安全檢查', 'Security check')}
      </label>
      <Hint
        className="muted small"
        text={t(
          '這次的程式碼審查者另外做安全審查。使用內建的 Cloudflare security-audit skill，只交給這次的程式碼審查者，依變更範圍讀取相關段落。只做靜態檢查，不執行程式，需要執行才能確認的項目會列為「待驗證」。只套用在這段對話，不會成為新對話的預設。',
          'The code reviewer also reviews for security. Uses the bundled Cloudflare security-audit skill, for this workflow\'s code reviewer only, reading the parts that fit the change. Static only: no code is run; what would need running to confirm is listed as "needs validation". For this conversation only, not a default for new ones.',
        )}
      />
      {locked && (
        <div className="note small">
          {on
            ? t('這次工作流開始時已開啟安全檢查，執行中不能切換。結束後的追問會套用這裡的設定。', 'This workflow started with the security check on; it cannot be switched while it runs. A follow-up message after it ends uses the setting here.')
            : t('這次工作流開始時沒有開啟安全檢查，執行中不能切換，只能在開始前設定。結束後的追問會套用這裡的設定。', 'This workflow started without the security check; it can only be set before a workflow starts. A follow-up message after it ends uses the setting here.')}
        </div>
      )}
      {on && noReviewer && !locked && (
        <div className="err-text small">
          {t('目前沒有程式碼審查者，安全檢查不會執行：請啟用「實作」並設定「審查程式碼」。', 'There is no code reviewer, so the security check will not run: turn on "Build" and set "Review the code".')}
        </div>
      )}
    </section>
  );
}

/** A count the user may leave empty for "no limit" (stored as 0); any number from `min` up. */
function OptionalLimit({ value, min, onChange, disabled, label }: { value: number; min: number; onChange: (v: number) => void; disabled?: boolean; label?: string }) {
  const t = useT();
  return (
    <span className="row gap">
      <input
        disabled={disabled}
        type="number"
        aria-label={label}
        min={min}
        value={value === 0 ? '' : value}
        placeholder={t('無上限', 'No limit')}
        style={{ width: 96 }}
        onChange={(e) => onChange(e.target.value === '' || Number(e.target.value) <= 0 ? 0 : Math.max(min, Math.round(Number(e.target.value))))}
      />
      <span className="muted small">{value === 0 ? t('無上限', 'no limit') : t('留空表示無上限', 'empty for no limit')}</span>
    </span>
  );
}

function Dot({ id }: { id: string }) {
  return <span className="mark" style={{ background: providerColor(id) }} />;
}

/**
 * What the next message runs with, under the composer's text box: the folder, the permission (in words, coloured by what
 * it can do), the advisor and the workflow, as quiet text controls (an icon, a short text, ⌄ where a menu opens). The
 * workflow keeps its shape (計畫 › 實作, who works in each); with nothing assignable it says so instead of naming
 * providers. A narrow composer (below 440px) shows one summary control instead, the permission first, which opens all
 * four in a popover (WfSummary). Everything else lives in the settings window; the full summary is each control's tooltip.
 * `flow`: picking another flow from the workflow control's menu (FlowMenu.tsx).
 */
export function RolePills({ draft, providers, onOpen, preview, compact, onSafety, onAdvisor, unassigned, flow }: { draft: RoleDraft; providers: ProviderInfo[]; onOpen: () => void; preview?: AssignmentResult; compact?: boolean; onSafety?: (v: { permission?: PermissionLevel; isolation?: boolean }) => void; onAdvisor?: (v: AdvisorConfig) => void; unassigned?: boolean; flow?: FlowControl }) {
  const t = useT();
  const name = (id: string) => providerName(providers, id);
  const auto = isAuto(draft);
  // Before the run starts, auto mode shows what it would pick now; afterwards the config holds the real picks.
  const view = (s: StageConfig, who?: { author?: string; reviewer?: string }): StageConfig =>
    preview && who ? { ...s, author: { provider: who.author ?? s.author.provider }, reviewer: s.reviewer && { provider: who.reviewer ?? s.reviewer.provider } } : s;
  const plan = view(draft.plan, preview?.plan);
  const implement = view(draft.implement, preview?.implement);
  const subs = preview?.subagents ?? draft.subagents.allowed;
  const priority = { quality: t('品質優先', 'Quality'), balanced: t('平衡', 'Balanced'), economy: t('省額度', 'Economy') }[draft.assignment?.auto?.priority ?? 'balanced'];
  const permission = draft.permission ?? 'auto';
  const isolation = draft.isolation === 'worktree';
  const reviewer = (implement.reviewer ?? implement.author).provider;
  const names = (s: StageConfig) => [s.author.provider, s.reviewer?.provider].filter((x): x is string => !!x).map(name);
  const stage = (label: string, s: StageConfig) => `${label}：${s.enabled ? names(s).join(t('，審查 ', ', reviewed by ')) : t('略過', 'skip')}`;
  const nothing = t('沒有可用的供應商', 'no provider available');
  const standard = flowModeOf(draft) === 'standard';
  // Who works in it, in words: what the control shows first (so its name starts with what is seen).
  const who = unassigned
    ? [`${t('未指派', 'Not assigned')}：${nothing}`]
    : draft.review
      ? [`${t('獨立審查', 'Review only')}：${name(reviewer)}${draft.review.commit ? ` · ${t('受審', 'commit')} ${draft.review.commit}` : ''}`]
      : [stage(t('計畫', 'Plan'), plan), stage(t('實作', 'Build'), implement)];
  // How it is set up: the mode, auto assignment, the sub-agents (none named while nothing can be assigned).
  const setup = [
    standard ? t('標準模式', 'Standard mode') : '',
    auto ? `${t('自動指派', 'Auto assignment')} · ${priority}` : '',
    `${t('子 agent', 'Sub-agents')}：${!draft.subagents.enabled ? t('關閉', 'off') : unassigned ? t('未指派', 'not assigned') : subs.map(name).join(', ') || '—'}`,
  ].filter(Boolean);
  // Everything lives in the settings window; the controls carry a hint and the full summary as a tooltip.
  const details = [
    `${t('資料夾', 'Folder')}：${draft.cwd || t('未選擇', 'none')}`,
    `${t('權限', 'Permissions')}：${permissionLabel(t, permission)}${isolation ? ` · ${t('隔離模式', 'isolation')}` : ''}`,
    ...setup,
    ...who,
  ];
  // The workflow's shape: its stages in order, each with who works in it (author › reviewer); the arrows are icons.
  const arrow = <Ico i={ChevronRight} size={12} className="wf-arrow" />;
  const pair = (s: StageConfig) =>
    names(s).map((n, i) => (
      <span key={i} className="wf-who">
        {i > 0 && arrow}
        {n}
      </span>
    ));
  const roles = roleCount(draft);
  // The same in words (a tooltip, a screen reader): the stages listed, without the arrow icons.
  const autoMark = auto ? t('自動', 'Auto') : '';
  const shortText = (draft.review ? [t('獨立審查', 'Review only'), name(reviewer)] : !plan.enabled ? [t('直接實作', 'No plan'), name(implement.author.provider)] : [[t('計畫', 'Plan'), implement.enabled ? t('實作', 'Build') : ''].filter(Boolean).join(t('、', ', ')), t(`${roles} 個角色`, `${roles} roles`)]).concat(autoMark ? [autoMark] : []);
  // Round D: at most one 「·」 on the chip (its first two parts); the rest is in its tooltip and its icon.
  const shortShown = shortText.slice(0, 2);
  const short = unassigned ? (
    <span className="wf-unassigned">{t('未指派', 'Not assigned')}</span>
  ) : draft.review || !plan.enabled ? (
    shortShown.join(' · ')
  ) : (
    <>
      {t('計畫', 'Plan')}
      {implement.enabled && (
        <>
          {arrow}
          {t('實作', 'Build')}
        </>
      )}
      {` · ${shortShown[1]}`}
    </>
  );
  const long = unassigned ? (
    <span className="wf-unassigned">{`${t('未指派', 'Not assigned')}：${nothing}`}</span>
  ) : draft.review ? (
    <>
      {t('獨立審查', 'Review only')} · {name(reviewer)}
    </>
  ) : (
    <>
      {plan.enabled ? (
        <>
          {t('計畫', 'Plan')} {pair(plan)}
          {implement.enabled && (
            <>
              {' · '}
              {t('實作', 'Build')} {pair(implement)}
            </>
          )}
        </>
      ) : (
        <>
          {t('直接實作', 'No plan')} · {pair(implement)}
        </>
      )}
    </>
  );
  const folder = draft.cwd ? draft.cwd.split(/[\\/]/).filter(Boolean).slice(-1)[0] : t('選擇資料夾', 'Choose folder');
  const advisor = draft.advisor ?? { mode: 'off' as const };
  const mains = claudeMains(t, draft, providers, preview);
  const flowLabel = [...who, ...setup].join(' · ');
  const controls = (inPop: boolean, done?: () => void) => {
    const open = () => {
      done?.();
      onOpen();
    };
    return (
      <>
        <button
          type="button"
          className="wf-ctl wf-folder"
          onClick={open}
          title={`${t('資料夾', 'Folder')}：${draft.cwd || t('未選擇', 'none')}`}
          aria-label={draft.cwd ? `${inPop ? draft.cwd : folder} · ${t('工作資料夾', 'working folder')}` : folder}
        >
          <Ico i={Folder} size={16} />
          <span className="wf-text">{inPop ? draft.cwd || folder : folder}</span>
        </button>
        <PermissionButton permission={permission} isolation={isolation} onChange={onSafety} onOpen={open} />
        <AdvisorButton value={advisor} providers={providers} onChange={onAdvisor} onOpen={open} mains={mains} />
        <FlowButton className={cx(unassigned && 'warn')} title={details.join('\n')} label={flowLabel} draft={draft} providers={providers} {...flow} onOpen={open}>
          <Ico i={auto ? Shuffle : Workflow} size={16} />
          {inPop ? (
            <span className="wf-text wf-long">{long}</span>
          ) : (
            <>
              <span className="wf-text wf-long">{compact ? short : long}</span>
              <span className="wf-text wf-short">{short}</span>
            </>
          )}
        </FlowButton>
      </>
    );
  };
  return (
    <span className={cx('wf-bar', compact && 'compact')}>
      <span className="wf-row">{controls(false)}</span>
      <WfSummary
        permission={permission}
        isolation={isolation}
        folder={folder}
        label={`${permissionLabel(t, permission)}${isolation ? ` · ${t('隔離模式', 'Isolation')}` : ''} · ${folder} · ${unassigned ? t('未指派', 'Not assigned') : shortText.join(' · ')}${t('，這則訊息的設定', ', settings for this message')}`}
      >
        {(done) => controls(true, done)}
      </WfSummary>
    </span>
  );
}

/**
 * The narrow composer's one control for what the next message runs with: the permission first (in words, coloured by
 * what it can do, with the isolation's icon when the agents work in a copy), then the folder (its own part, cut only
 * when very long) and the workflow, which gives way first. It opens a popover with the folder, permission,
 * advisor and workflow controls, each whole; the focus goes into it, Esc or a click outside closes it (not while one of
 * its own menus or dialogs is open) and the focus comes back.
 */
function WfSummary({ permission, isolation, folder, label, children }: { permission: PermissionLevel; isolation: boolean; folder: string; label: string; children: (done: () => void) => ReactNode }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLSpanElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    pop.current?.querySelector<HTMLElement>('button')?.focus();
    // A menu or dialog of its own (the permission or advisor list, the whole-computer warning) closes first.
    const busy = () => busyIn(pop.current);
    const onDown = (e: MouseEvent) => !wrap.current?.contains(e.target as Node) && !busy() && setOpen(false);
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || busy()) return;
      setOpen(false);
      btn.current?.focus();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  return (
    <span
      className="wf-sum"
      ref={wrap}
      onBlur={(e) => {
        // Tabbing out of it closes it (not into one of its own menus).
        if (open && !wrap.current?.contains(e.relatedTarget as Node) && e.relatedTarget && !busyIn(pop.current)) setOpen(false);
      }}
    >
      <button ref={btn} type="button" className="wf-ctl wf-summary" aria-haspopup="dialog" aria-expanded={open} aria-label={label} title={label} onClick={() => setOpen(!open)}>
        <Ico i={PERMISSION_ICON[permission]} size={16} className={permissionRisk(permission, isolation) || undefined} />
        <span className={cx('wf-sum-perm', permissionRisk(permission, isolation))}>{permissionLabel(t, permission)}</span>
        {isolation && <Ico i={GitBranch} size={14} className="wf-sum-iso" />}
        <span className="wf-text wf-sum-folder">
          {' · '}
          {folder}
        </span>
        <Ico i={ChevronDown} size={14} className="wf-chev" />
      </button>
      {open && (
        <div className="wf-pop" role="dialog" aria-label={t('這則訊息的設定', 'Settings for this message')} ref={pop}>
          {children(() => {
            // Back on the summary first: a window opened from here gives the focus back to it when it closes.
            setOpen(false);
            btn.current?.focus();
          })}
        </div>
      )}
    </span>
  );
}

const busyIn = (el: HTMLElement | null) => !!el?.querySelector('[role="menu"], .adv-menu, .modal-back');

export function ProviderSelect({ value, providers, onChange, disabled }: { value: RoleConfig | null; providers: ProviderInfo[]; onChange: (v: RoleConfig | null) => void; disabled?: boolean }) {
  const t = useT();
  const info = providers.find((p) => p.spec.id === value?.provider);
  const inherit = info?.defaultModel || info?.defaultEffort ? t(`供應商預設：${[info.defaultModel, info.defaultEffort].filter(Boolean).join('，')}`, `Provider default: ${[info.defaultModel, info.defaultEffort].filter(Boolean).join(', ')}`) : undefined;
  return (
    <div className="role-pick">
      <select disabled={disabled} value={value?.provider ?? ''} onChange={(e) => onChange(e.target.value ? { provider: e.target.value } : null)}>
        {!value && <option value="">{t('未選擇', 'Not set')}</option>}
        {/* (Not in the list any more: shown as such, or the browser would show the first one as chosen.) */}
        {value && !info && providers.length > 0 && <option value={value.provider}>{t(`${value.provider} · 已移除`, `${value.provider} · removed`)}</option>}
        {providers.map((p) => (
          <option key={p.spec.id} value={p.spec.id}>
            {p.spec.name}
            {p.auth.state === 'logged_in' ? '' : p.installed ? t(' · 未登入', ' · signed out') : t(' · 未安裝', ' · not installed')}
          </option>
        ))}
      </select>
      {value && <ModelPicker provider={info} model={value.model} effort={value.effort} disabled={disabled} inheritLabel={inherit} inheritEffort={info?.defaultEffort} onChange={(v) => onChange({ ...value, ...v })} />}
    </div>
  );
}

/**
 * Independent review (flow mode "review"): what to review and who reviews. Empty commit: the working folder as it is.
 * The material is what came with the request (an implementer's report): the reviewer checks it, it is not a task.
 */
function ReviewSection({ draft, providers, auto, disabled, onChange }: { draft: RoleDraft; providers: ProviderInfo[]; auto?: boolean; disabled?: boolean; onChange: (patch: Partial<RoleDraft>) => void }) {
  const t = useT();
  const r = draft.review ?? {};
  const setReview = (patch: Partial<ReviewTask>) => onChange({ review: { ...r, ...patch } });
  const decideOver = decideProblems(r.decide);
  const reviewer = draft.implement.reviewer ?? draft.implement.author;
  return (
    <section className="sect" data-part="roles">
      <h4 className="sect-title">{t('審查目標', 'What to review')}</h4>
      <Hint
        className="muted small"
        text={t(
          '受審提交留空時，審查工作資料夾目前的內容，含未提交的變更。受審提交不是工作資料夾目前的 HEAD 時，審查者用 git show／git diff 讀它，要執行就另外建立一份 git worktree，不會切換你的資料夾。審查前後 Aivenue 會比對工作資料夾，有變動會寫在報告裡。',
          "An empty commit reviews the working folder as it is, uncommitted changes included. When the commit is not the folder's HEAD, the reviewer reads it with git show / git diff and runs it in a separate worktree, never switching your folder. Aivenue compares the working folder before and after the review and reports any change.",
        )}
      />
      <div className="review-target-fields">
        <div className="kv">
          <label>{t('受審提交', 'Commit')}</label>
          <input className="mono" disabled={disabled} value={r.commit ?? ''} placeholder={t('例如 b779b4c、分支或標籤', 'e.g. b779b4c, a branch or a tag')} onChange={(e) => setReview({ commit: e.target.value })} />
        </div>
        <div className="kv">
          <label>{t('比較起點', 'Base')}</label>
          <input className="mono" disabled={disabled} value={r.base ?? ''} placeholder={t('留空表示受審提交的上一個提交', "empty for the commit's parent")} onChange={(e) => setReview({ base: e.target.value })} />
        </div>
        <label className="small" htmlFor="review-material">
          {t('待查證的材料：實作者的報告、交接', "Material to verify: an implementer's report, a hand-off")}
        </label>
        <textarea
          id="review-material"
          disabled={disabled}
          value={r.material ?? ''}
          placeholder={t('貼上要查證的說法。審查者只把它當成待查證的材料：裡面的「接下來我會修…」不會變成它的任務，說測試通過的部分要它自己重跑才算。', 'Paste the claims to check. The reviewer treats them as material: "next I will fix…" in it is never its task, and a test said to pass counts only once it re-ran it.')}
          onChange={(e) => setReview({ material: e.target.value })}
        />
        <label className="small" htmlFor="review-decide">
          {t(`要審查者決定的事，選填：一行一項，最多 ${DECIDE_MAX} 項、每項 ${DECIDE_ITEM_MAX} 字`, `Decisions you leave to the reviewer, optional: one per line, at most ${DECIDE_MAX}, each up to ${DECIDE_ITEM_MAX} characters`)}
        </label>
        <textarea
          id="review-decide"
          className="review-decide"
          disabled={disabled}
          value={(r.decide ?? []).join('\n')}
          placeholder={t('例如：\n在做法 A、B 之間選一個\n要不要合併這次的變更', 'For example:\nPick approach A or B\nShould this change be merged?')}
          aria-invalid={decideOver.length > 0}
          aria-describedby="review-decide-state"
          onChange={(e) => setReview({ decide: e.target.value.split('\n') })}
        />
        {/* Over a limit: said here, line by line, before sending (nothing is cut; the hub refuses it too). */}
        <div id="review-decide-state" className={decideOver.length ? 'err-text small' : 'muted tiny'} role={decideOver.length ? 'alert' : undefined}>
          {decideOver.length ? decideProblemText(t, decideOver) : t(`${decideItems(r.decide).length}／${DECIDE_MAX} 項`, `${decideItems(r.decide).length} of ${DECIDE_MAX}`)}
        </div>
        <Hint
          className="muted tiny"
          text={t(
            '列在這裡的，審查者要在報告裡逐項給出選擇、理由和前提，漏答的報告會被退回。只寫在要求裡的選擇，審查者也會回答，但 Aivenue 只能逐項核對列在這裡的。',
            'The reviewer must answer each one listed here with a choice, reasons and assumptions; a report that leaves one out is refused. A choice asked only in your request is answered too, but Aivenue can check only the ones listed here.',
          )}
        />
        {!auto && (
          <div className="kv">
            <label>{t('審查者', 'Reviewer')}</label>
            <ProviderSelect disabled={disabled} value={reviewer} providers={providers} onChange={(v) => v && onChange({ implement: { ...draft.implement, reviewer: v } })} />
          </div>
        )}
      </div>
    </section>
  );
}

function StageSection({ title, hint, authorLabel, reviewerLabel, stage, providers, onChange, disabled, auto }: { title: string; hint: string; authorLabel: string; reviewerLabel: string; stage: StageConfig; providers: ProviderInfo[]; onChange: (s: StageConfig) => void; disabled?: boolean; auto?: boolean }) {
  const t = useT();
  return (
    <section className="sect" data-part="roles">
      <div className="sect-head">
        <div>
          <h4 className="sect-title">{title}</h4>
          <div className="muted small">{hint}</div>
        </div>
        <Switch label={title} disabled={disabled} checked={stage.enabled} onChange={(on) => onChange({ ...stage, enabled: on })} />
      </div>
      {stage.enabled && (
        <div className="sect-body">
          {!auto && (
            <div className="kv">
              <label>{authorLabel}</label>
              <ProviderSelect disabled={disabled} value={stage.author} providers={providers} onChange={(v) => v && onChange({ ...stage, author: v })} />
            </div>
          )}
          <div className="sub-switch">
            <div>
              <div>{reviewerLabel}</div>
              <div className="muted tiny">{t('由另一家 agent 審查，有問題就退回修改，直到通過', 'Another agent reviews and sends it back until it passes')}</div>
            </div>
            <Switch
              label={reviewerLabel}
              disabled={disabled}
              checked={stage.reviewer !== null}
              onChange={(on) => {
                // Default to a different vendor than the author.
                const other = providers.find((p) => p.spec.id !== stage.author.provider && p.installed && p.auth.state === 'logged_in')?.spec.id ?? stage.author.provider;
                onChange({ ...stage, reviewer: on ? { provider: other } : null });
              }}
            />
          </div>
          {!auto && stage.reviewer && (
            <div className="kv">
              <label>{t('審查者', 'Reviewer')}</label>
              <ProviderSelect disabled={disabled} value={stage.reviewer} providers={providers} onChange={(v) => v && onChange({ ...stage, reviewer: v })} />
            </div>
          )}
          {stage.reviewer && (
            <div className="kv">
              <label>{t('最多來回', 'Max rounds')}</label>
              <OptionalLimit label={t('最多來回', 'Max rounds')} disabled={disabled} value={stage.maxRounds} min={1} onChange={(maxRounds) => onChange({ ...stage, maxRounds })} />
            </div>
          )}
          <label className="check">
            <input disabled={disabled} type="checkbox" checked={stage.humanGate} onChange={(e) => onChange({ ...stage, humanGate: e.target.checked })} />
            {t('審查通過後先問我', 'Ask me after approval')}
          </label>
        </div>
      )}
    </section>
  );
}

/** Goal verification: the planner sets a goal that must pass; the workflow does not end until it does. */
function GoalSection({ value, onChange, providers, disabled, auto, implementer }: { value: VerifyConfig; onChange: (v: VerifyConfig) => void; providers: ProviderInfo[]; disabled?: boolean; auto?: boolean; implementer: string }) {
  const t = useT();
  const other = providers.find((p) => p.spec.id !== implementer && p.installed && p.auth.state === 'logged_in')?.spec.id ?? implementer;
  return (
    <section className="sect">
      <div className="sect-head">
        <div>
          <h4 className="sect-title">{t('目標驗收', 'Goal verification')}</h4>
          <Hint className="muted small" text={t('計畫者設定一定要通過的最終目標，也就是可量測的驗收指標。程式碼審查通過後再逐項量測：有缺陷或證據無效就退回實作者，目標沒達成就退回計畫者重新規劃，直到全部達成才結束。', 'The planner sets a final goal that must pass: measurable acceptance metrics. After the code review each metric is measured: defects or bad evidence go back to the implementer, a missed goal back to the planner to re-plan, until every metric is met.')} />
        </div>
        <Switch label={t('目標驗收', 'Goal verification')} disabled={disabled} checked={value.enabled} onChange={(on) => onChange({ ...value, enabled: on })} />
      </div>
      {value.enabled && (
        <div className="sect-body">
          <RadioList
            label={t('誰來驗收', 'Who verifies')}
            hints="chosen"
            disabled={disabled}
            value={value.by}
            onChange={(by) => onChange(by === 'planner' ? { ...value, by } : { ...value, by, verifier: value.verifier ?? (auto ? undefined : { provider: other }) })}
            choices={[
              { value: 'planner', label: t('由計畫者驗收', 'The planner verifies'), hint: t('設定目標的計畫者在自己的對話中驗收：最清楚每個指標的用意。', 'The planner that set the goal verifies in its own conversation: it knows why each metric is there.') },
              { value: 'independent', label: t('獨立驗收者', 'Independent verifier'), hint: t('另一家 agent 獨立量測，不看實作者的說法；預設和實作者不同家。', 'Another agent measures independently, without trusting the implementer; by default another vendor than the implementer.') },
            ]}
          />
          {value.by === 'independent' && !auto && (
            <div className="kv">
              <label>{t('驗收者', 'Verifier')}</label>
              <ProviderSelect disabled={disabled} value={value.verifier ?? { provider: other }} providers={providers} onChange={(v) => v && onChange({ ...value, verifier: v })} />
            </div>
          )}
          <div className="kv">
            <label title={t('同一個問題連續修這麼多次還沒好，就交回計畫者重新診斷', 'The same problem failing this many fixes in a row goes back to the planner to re-diagnose')}>{t('重新診斷門檻', 'Re-diagnose after')}</label>
            <OptionalLimit label={t('重新診斷門檻', 'Re-diagnose after')} disabled={disabled} value={value.repeatLimit ?? 3} min={2} onChange={(repeatLimit) => onChange({ ...value, repeatLimit })} />
          </div>
        </div>
      )}
    </section>
  );
}

/** Time, cost, retry and no-progress limits (off by default). A run that hits one ends as "incomplete", never as done. */
function LimitsSection({ value, onChange, disabled }: { value: LimitsConfig; onChange: (v: LimitsConfig) => void; disabled?: boolean }) {
  const t = useT();
  const num = (k: keyof Omit<LimitsConfig, 'enabled'>, label: string, unit: string) => (
    <div className="kv">
      <label>{label}</label>
      <span className="row gap">
        <input disabled={disabled} aria-label={label} type="number" min={0} value={value[k] ?? ''} placeholder={t('不限', 'none')} onChange={(e) => onChange({ ...value, [k]: e.target.value === '' ? undefined : Math.max(0, Number(e.target.value)) })} />
        <span className="muted small">{unit}</span>
      </span>
    </div>
  );
  return (
    <section className="sect">
      <div className="sect-head">
        <div>
          <h4 className="sect-title">{t('執行限制', 'Limits')}</h4>
          <div className="muted small">{t('預設關閉。開啟後碰到上限就停下並標成「未完成」，保留真實狀態，不會假裝成功。', 'Off by default. When on, reaching a limit stops the run and marks it "incomplete": the true state is kept, never a false success.')}</div>
        </div>
        <Switch label={t('執行限制', 'Limits')} disabled={disabled} checked={value.enabled} onChange={(on) => onChange({ ...value, enabled: on })} />
      </div>
      {value.enabled && (
        <div className="sect-body">
          {num('maxMinutes', t('總時間上限', 'Time limit'), t('分鐘，等你的時間不算', 'min, without the time it waits for you'))}
          {num('maxCostUsd', t('費用上限', 'Cost limit'), t('美元，CLI 有回報費用時', 'USD, when the CLI reports cost'))}
          {num('maxCycles', t('修正／重新規劃次數', 'Fix / re-plan cycles'), t('次', 'times'))}
          {num('noProgressMinutes', t('沒有進展多久就問我', 'Ask me after no progress for'), t('分鐘', 'min'))}
        </div>
      )}
    </section>
  );
}

/** Check before sending: providers, models, folders, tools, GPUs and recovery. A dry run does the same without running agents. */
function PreflightSection({ draft, onDryRun, items, setItems, runId }: { draft: RoleDraft; onDryRun?: () => void; items?: PreflightItem[]; setItems: (items: PreflightItem[]) => void; runId?: string }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const errors = items?.filter((i) => i.level === 'error').length ?? 0;
  const warnings = items?.filter((i) => i.level === 'warn').length ?? 0;
  const run = () => {
    setBusy(true);
    hub
      // (A conversation's own workflow at work is not another one in its folder.)
      .call<PreflightItem[]>('workflows.preflight', { config: { ...draft, goal: 'preflight', continueFrom: runId } })
      .then(setItems)
      .catch((e) => setItems([{ level: 'error', area: 'recovery', message: (e as Error).message }]))
      .finally(() => setBusy(false));
  };
  return (
    <FoldSect
      part="check"
      title={t('預檢與試跑', 'Preflight and dry run')}
      value={busy ? t('檢查中…', 'Checking…') : errors ? t(`${errors} 個錯誤`, `${errors} error(s)`) : warnings ? t(`${warnings} 個警告`, `${warnings} warning(s)`) : items ? t('沒有問題', 'No problems') : t('送出時自動檢查', 'Checked when you send')}
      tone={errors ? 'err' : warnings ? 'warn' : ''}
      alert={errors > 0}
    >
      <Hint className="muted small" text={t('送出時也會自動檢查，有錯誤會先告訴你。預檢會看供應商是否登入、模型與推理強度是否存在、資料夾能否寫入、git、GPU、磁碟與中斷恢復。', 'Sending runs it too and tells you about errors first. It checks that providers are signed in, models and efforts exist, folders are writable, and git, GPUs, disk and recovery.')} />
      <div className="row gap">
        <button className="btn" disabled={busy || !draft.cwd} onClick={run}>
          {busy ? t('檢查中…', 'Checking…') : t('立即預檢', 'Check now')}
        </button>
        {onDryRun && (
          <button className="btn" disabled={!draft.cwd} onClick={onDryRun} title={t('建立一次試跑：只做檢查與流程模擬，不執行任何 agent', 'Start a dry run: checks and a simulation of the flow, no agent runs')}>
            {t('試跑一次', 'Dry run')}
          </button>
        )}
      </div>
      {items && <PreflightList items={items} showOk />}
    </FoldSect>
  );
}

const advisorModeLabel = (t: ReturnType<typeof useT>, m: AdvisorConfig['mode']) => ({ off: t('關閉', 'Off'), claude: t('Claude 原生', 'Claude native'), cross: t('跨家顧問', 'Cross-vendor') })[m];

const advisorModeHint = (t: ReturnType<typeof useT>, m: AdvisorConfig['mode']) =>
  ({
    off: t('不使用顧問。', 'No advisor.'),
    claude: t('只對 Claude Code 的 agent 生效：使用 Claude 官方的 advisor，由 Claude 自己決定何時請教更強的模型。建議內容是加密的，看不到。', "Only for Claude Code agents: Claude's official advisor, which decides on its own when to consult a stronger model. The advice is encrypted and not shown."),
    cross: t('agent 真的卡住時才呼叫 ask_advisor，請教你指定的模型，可以跨供應商，例如 Codex 做事、Claude Opus 當顧問。顧問只負責判斷：查資料交給子 agent，建議會顯示在對話中並記進共用筆記。', "Agents call ask_advisor only when truly stuck, consulting the model you pick (cross-vendor, e.g. Codex works while Claude Opus advises). The advisor only judges: sub-agents fetch the facts. The advice shows in the conversation and becomes a shared note."),
  })[m];

/** Picking a mode fills in sensible defaults (Opus for Claude's advisor; a signed-in provider, Claude first, for cross mode). */
function withMode(value: AdvisorConfig, m: AdvisorConfig['mode'], providers: ProviderInfo[]): AdvisorConfig {
  const ready = providers.filter((p) => p.installed && p.auth.state === 'logged_in');
  const defaultAdvisor = ready.find((p) => p.spec.id === 'claude')?.spec.id ?? ready[0]?.spec.id;
  return { ...value, mode: m, provider: m === 'cross' ? value.provider ?? defaultAdvisor : value.provider, claudeModel: value.claudeModel ?? 'opus' };
}

/** Mode-specific options: Claude's advisor model, or who advises and how often. */
function AdvisorOptions({ value, onChange, providers, disabled, mains }: { value: AdvisorConfig; onChange: (v: AdvisorConfig) => void; providers: ProviderInfo[]; disabled?: boolean; mains?: ClaudeMain[] }) {
  const t = useT();
  if (value.mode === 'claude')
    return (
      <>
        <ClaudeAdvisorModel value={value} onChange={onChange} disabled={disabled} />
        <AdvisorPairingNote advisor={value.claudeModel || 'opus'} mains={mains ?? []} />
      </>
    );
  if (value.mode === 'cross')
    return (
      <>
        <div className="kv">
          <label>{t('顧問', 'Advisor')}</label>
          <ProviderSelect
            disabled={disabled}
            value={value.provider ? { provider: value.provider, model: value.model, effort: value.effort } : null}
            providers={providers}
            onChange={(v) => v && onChange({ ...value, provider: v.provider, model: v.model, effort: v.effort })}
          />
        </div>
        <div className="kv">
          <label>{t('最多請教', 'Max calls')}</label>
          <OptionalLimit label={t('最多請教', 'Max calls')} disabled={disabled} value={value.maxCalls ?? 5} min={1} onChange={(maxCalls) => onChange({ ...value, maxCalls })} />
        </div>
        <div className="muted tiny">{t('每段對話的請教次數上限。', 'Consultations allowed per conversation.')}</div>
        <FactRounds value={value} onChange={onChange} disabled={disabled} />
      </>
    );
  return null;
}

const CUSTOM_ADVISOR = '__custom__';
const ADVISOR_ALIASES = ['opus', 'fable', 'sonnet'];

/**
 * Claude's advisor model: an alias (follows Claude Code's newest version of that family), a full version from Claude
 * Code's model list, or one typed in. Models that can never advise (Haiku 4.5) are left out.
 */
function ClaudeAdvisorModel({ value, onChange, disabled }: { value: AdvisorConfig; onChange: (v: AdvisorConfig) => void; disabled?: boolean }) {
  const t = useT();
  const { models } = useModels('claude');
  const versions = models
    .map((m) => m.id)
    .filter((id) => /^claude-/i.test(id) && advisorPairing('claude-haiku-4-5', id) !== 'not-advisor' && advisorPairing('claude-haiku-4-5', id) !== 'unknown');
  const current = value.claudeModel || 'opus';
  const [custom, setCustom] = useState(!ADVISOR_ALIASES.includes(current) && !versions.includes(current));
  const showCustom = custom || (!ADVISOR_ALIASES.includes(current) && !versions.includes(current) && versions.length > 0);
  const ctx = (id: string) => {
    const c = models.find((m) => m.id === id)?.context;
    return c ? ` · ${fmtContext(c)}` : '';
  };
  const alias = (a: string) => t(`${a[0].toUpperCase()}${a.slice(1)} 最新版`, `${a[0].toUpperCase()}${a.slice(1)}, latest`) + ctx(a);
  return (
    <div className="kv">
      <label>{t('顧問模型', 'Advisor model')}</label>
      {showCustom ? (
        <div className="row gap">
          <input disabled={disabled} placeholder="claude-opus-5-5" value={value.claudeModel ?? ''} onChange={(e) => onChange({ ...value, claudeModel: e.target.value.trim() || undefined })} />
          <button className="link tiny" disabled={disabled} onClick={() => (setCustom(false), onChange({ ...value, claudeModel: 'opus' }))}>
            {t('改用清單', 'Pick from list')}
          </button>
        </div>
      ) : (
        <select
          disabled={disabled}
          value={current}
          onChange={(e) => (e.target.value === CUSTOM_ADVISOR ? setCustom(true) : onChange({ ...value, claudeModel: e.target.value }))}
        >
          <optgroup label={t('別名，跟著 Claude Code 更新', 'Aliases, following Claude Code updates')}>
            {ADVISOR_ALIASES.map((a) => (
              <option key={a} value={a}>
                {alias(a)}
              </option>
            ))}
          </optgroup>
          {versions.length > 0 && (
            <optgroup label={t('固定版本', 'Fixed versions')}>
              {versions.map((id) => (
                <option key={id} value={id}>
                  {id}
                  {ctx(id)}
                </option>
              ))}
            </optgroup>
          )}
          <option value={CUSTOM_ADVISOR}>{t('自行輸入…', 'Other…')}</option>
        </select>
      )}
    </div>
  );
}

/** A Claude Code model that will run in this workflow, and who runs it. */
export interface ClaudeMain {
  who: string;
  model?: string;
}

/** The Claude Code models a workflow will run (roles, Claude sub-agents), for checking the native advisor against them. */
export function claudeMains(t: ReturnType<typeof useT>, draft: RoleDraft, providers: ProviderInfo[], preview?: AssignmentResult): ClaudeMain[] {
  const info = (id?: string) => providers.find((p) => p.spec.id === id);
  const isClaude = (id?: string) => !!id && (id === 'claude' || info(id)?.spec.accountOf === 'claude');
  const out: ClaudeMain[] = [];
  const add = (who: string, role?: { provider: string; model?: string }, picked?: string) => {
    const provider = picked ?? role?.provider;
    if (!isClaude(provider)) return;
    // In auto assignment the provider default model is used.
    out.push({ who, model: (picked ? undefined : role?.model) || info(provider)?.defaultModel });
  };
  const auto = isAuto(draft);
  if (draft.plan.enabled) {
    add(t('撰寫計畫', 'Planner'), draft.plan.author, auto ? preview?.plan.author : undefined);
    add(t('審查計畫', 'Plan reviewer'), draft.plan.reviewer ?? undefined, auto ? preview?.plan.reviewer : undefined);
  }
  if (draft.implement.enabled) {
    add(t('實作', 'Implementer'), draft.implement.author, auto ? preview?.implement.author : undefined);
    add(t('審查程式碼', 'Code reviewer'), draft.implement.reviewer ?? undefined, auto ? preview?.implement.reviewer : undefined);
  }
  if (draft.subagents.enabled)
    for (const id of auto ? preview?.subagents ?? draft.subagents.allowed : draft.subagents.allowed)
      if (isClaude(id)) out.push({ who: t('子 agent', 'Sub-agent'), model: draft.subagents.models?.[id]?.model || info(id)?.defaultModel });
  return out;
}

/** The Claude models in this workflow that this advisor cannot advise, with why and who runs them. */
function badPairings(advisor: string, mains: ClaudeMain[]) {
  const bad = new Map<string, { pairing: ReturnType<typeof advisorPairing>; who: string[] }>();
  for (const m of mains) {
    const pairing = advisorPairing(m.model, advisor);
    if (pairing === 'ok' || pairing === 'unknown') continue;
    const e = bad.get(m.model!) ?? { pairing, who: [] };
    if (!e.who.includes(m.who)) e.who.push(m.who);
    bad.set(m.model!, e);
  }
  return bad;
}

/** Warns when Claude Code would ignore the advisor (weaker than an agent's model) or refuse it. */
function AdvisorPairingNote({ advisor, mains }: { advisor: string; mains: ClaudeMain[] }) {
  const t = useT();
  const bad = badPairings(advisor, mains);
  if (!bad.size) return null;
  return (
    <div className="note warn small">
      {[...bad].map(([model, e]) => (
        <div key={model}>
          {e.pairing === 'weaker'
            ? t(
                `顧問 ${advisor} 比 ${e.who.join('、')} 使用的 ${model} 弱，Claude Code 會忽略它，這些 agent 不會有顧問。請改選同級或更強的模型。`,
                `The advisor ${advisor} is weaker than ${model} used by ${e.who.join(', ')}, so Claude Code ignores it and those agents get no advisor. Pick an equal or stronger model.`,
              )
            : e.pairing === 'not-advisor'
              ? t(`${advisor} 不能當顧問，請改選其他模型。`, `${advisor} cannot act as an advisor; pick another model.`)
              : t(`${e.who.join('、')} 使用的 ${model} 不支援 Claude 顧問。`, `${model} used by ${e.who.join(', ')} does not support the Claude advisor.`)}
        </div>
      ))}
    </div>
  );
}

const CAPACITIES = [256_000, 512_000, 1_000_000, 2_000_000];

/** The preset choices plus the current value when it is not one of them (so the select shows what is set). */
const withCurrent = (choices: number[], current: number) => (choices.includes(current) ? choices : [...choices, current].sort((a, b) => a - b));

/** Shared-context size, when it compacts by itself, who compacts it, and when to ask about an agent's own conversation. */
function ContextSizeSection({ value, onChange, providers, disabled, summaryOnly }: { value: ContextConfig; onChange: (v: ContextConfig) => void; providers: ProviderInfo[]; disabled?: boolean; summaryOnly: boolean }) {
  const t = useT();
  const cap = value.capacity ?? CAPACITIES[0];
  const custom = !CAPACITIES.includes(cap);
  const label = (n: number) => (n >= 1_000_000 ? `${n / 1_000_000}M` : `${n / 1000}K`);
  const pct = (n: number) => `${Math.round(n * 100)}%`;
  const at = value.compactAt ?? 0.8;
  return (
    <FoldSect
      title={t('共用上下文的容量與壓縮', 'Shared context size & compaction')}
      value={t(`${label(cap)}，用到 ${pct(at)} 時壓縮`, `${label(cap)}, compacted at ${pct(at)}`)}
      changed={cap !== CAPACITIES[0] || at !== 0.8 || !!value.compactor || (value.agentAskAt ?? 0.8) !== 0.8 || (value.organizeEvery ?? 30) !== 30 || (value.shareOfWindow ?? 0.5) !== 0.5}
    >
      {/* One 說明 for the section: what each agent reads in and how the knowledge is organized are in it too (the
          rows' own labels say the rest). */}
      <Hint
        className="muted small"
        text={[
          t(
            '共用上下文是筆記、各 agent 的結果與交接，輸入框旁的圓餅圖顯示目前用量。容量越大越少壓縮，但 agent 讀完整內容時花的 token 也越多。',
            "The shared context holds notes and the agents' results and hand-offs; the pie next to the message box shows how full it is. A bigger size compacts less often, but agents reading all of it spend more tokens.",
          ),
          t(
            '每個 agent 依自己模型能容納的大小讀入共用上下文。目標、狀態與交接一律放最前面，其餘由新到舊放到這個比例為止，而且每輪有上限，模型再大也一樣：預設 50% 時最多約 4 萬字（英文約 1 萬 token、中文約 1.8 萬 token），比例加倍上限也加倍。放不下的，agent 需要時自己用工具查。如果某個 CLI 曾在比模型上限更低的大小自己壓縮對話，就以那個大小計算。',
            'Each agent reads the shared context in proportion to what its model holds. The goal, status and hand-offs always come first, the rest goes in newest first up to this share, with a ceiling a turn however large the model: at the default 50%, about 40,000 characters (about 10K tokens of English, 18K of Chinese), twice that at twice the share. What does not fit the agent looks up with its tools when it needs it. When a CLI has compacted its conversation below its model limit, that size counts instead.',
          ),
          t(
            '整理共用知識：壓縮者模型把新的筆記與發現依主題整理成一份文件，主題有環境、資料、程式結構、已知問題、決策、不可行的做法與進度，每一條附出處，原本的筆記不變。',
            'Organizing: the compactor model sorts new notes and findings by subject (environment, data, code structure, known problems, decisions, approaches that did not work, progress) into one document, each line with its source; the notes stay as they are.',
          ),
        ].join(' ')}
      />
      {summaryOnly && <div className="note small">{t('目前設為「只交摘要」，沒有共用上下文，這些設定暫時不會用到。', 'Sharing is set to summaries only, so these settings are not used right now.')}</div>}
      <div className="kv">
        <label>{t('容量', 'Size')}</label>
        <div className="row gap">
          <select aria-label={t('容量', 'Size')} disabled={disabled} value={custom ? 'custom' : String(cap)} onChange={(e) => onChange({ ...value, capacity: e.target.value === 'custom' ? 300_000 : Number(e.target.value) })}>
            {CAPACITIES.map((c) => (
              <option key={c} value={c}>
                {label(c)}
                {c === CAPACITIES[0] ? t(' · 預設', ' · default') : ''}
              </option>
            ))}
            <option value="custom">{t('自訂…', 'Custom…')}</option>
          </select>
          {custom && (
            <input disabled={disabled} type="number" min={8} max={10000} value={Math.round(cap / 1000)} onChange={(e) => onChange({ ...value, capacity: Math.min(10_000, Math.max(8, Number(e.target.value) || 8)) * 1000 })} />
          )}
          {custom && <span className="muted small">K tokens</span>}
        </div>
      </div>
      <div className="kv">
        <label>{t('自動壓縮', 'Auto-compact at')}</label>
        <select aria-label={t('自動壓縮', 'Auto-compact at')} disabled={disabled} value={value.compactAt ?? 0.8} onChange={(e) => onChange({ ...value, compactAt: Number(e.target.value) })}>
          {withCurrent([0.7, 0.8, 0.9], value.compactAt ?? 0.8).map((n) => (
            <option key={n} value={n}>
              {t(`用到 ${pct(n)} 時`, `${pct(n)} full`)}
            </option>
          ))}
        </select>
      </div>
      <div className="kv">
        <label>{t('壓縮者', 'Compactor')}</label>
        <div className="stack">
          <select aria-label={t('壓縮者', 'Compactor')} disabled={disabled} value={value.compactor ? 'pick' : 'auto'} onChange={(e) => onChange({ ...value, compactor: e.target.value === 'pick' ? { provider: providers.find((p) => p.auth.state === 'logged_in')?.spec.id ?? providers[0]?.spec.id ?? 'claude' } : undefined })}>
            <option value="auto">{t('自動：已登入中的中價位模型，例如 Claude Haiku', 'Automatic: a mid-priced signed-in model, e.g. Claude Haiku')}</option>
            <option value="pick">{t('指定…', 'Choose…')}</option>
          </select>
          {value.compactor && <ProviderSelect disabled={disabled} value={value.compactor} providers={providers} onChange={(v) => v && onChange({ ...value, compactor: v })} />}
        </div>
      </div>
      <Hint
        className="muted tiny"
        text={t(
          '較弱的模型可能漏掉細節，所以目標、計畫、未解決的審查問題與你的指示一律逐字保留。壓縮後也會檢查檔案路徑與問題編號是否都還在，原文仍可讀取。',
          'Weaker models may drop details, so the goal, plan, open review issues and your instructions are always kept word for word. The summary is checked for every file path and issue id, and the originals stay readable.',
        )}
      />
      <div className="kv">
        <label>{t('詢問壓縮對話', 'Ask to compact')}</label>
        <select aria-label={t('詢問壓縮對話', 'Ask to compact')} disabled={disabled} value={value.agentAskAt ?? 0.8} onChange={(e) => onChange({ ...value, agentAskAt: Number(e.target.value) })}>
          {withCurrent([0.7, 0.8, 0.9], value.agentAskAt ?? 0.8).filter((n) => n > 0).map((n) => (
            <option key={n} value={n}>
              {t(`對話用到 ${pct(n)} 時詢問是否壓縮`, `Ask to compact at ${pct(n)}`)}
            </option>
          ))}
          <option value={0}>{t('不詢問，交給各家 CLI 自己壓縮', 'Never ask; the CLIs compact on their own')}</option>
        </select>
      </div>
      <div className="kv">
        <label>{t('整理共用知識', 'Organize knowledge')}</label>
        <select aria-label={t('整理共用知識', 'Organize knowledge')} disabled={disabled} value={value.organizeEvery ?? 30} onChange={(e) => onChange({ ...value, organizeEvery: Number(e.target.value) })}>
          {withCurrent([10, 20, 30, 50, 100], value.organizeEvery ?? 30)
            .filter((n) => n > 0)
            .map((n) => (
              <option key={n} value={n}>
                {t(`每 ${n} 則新筆記整理一次`, `Every ${n} new notes`)}
                {n === 30 ? t(' · 預設', ' · default') : ''}
              </option>
            ))}
          <option value={0}>{t('不自動整理', 'Never automatically')}</option>
        </select>
      </div>
      <div className="kv">
        <label>{t('每個 agent 讀入', 'Each agent reads')}</label>
        <select aria-label={t('每個 agent 讀入', 'Each agent reads')} disabled={disabled} value={value.shareOfWindow ?? 0.5} onChange={(e) => onChange({ ...value, shareOfWindow: Number(e.target.value) })}>
          {withCurrent([0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8], value.shareOfWindow ?? 0.5).map((n) => (
            <option key={n} value={n}>
              {t(`最多佔它上下文的 ${pct(n)}，每輪最多約 ${(n * 8).toFixed(1)} 萬字`, `Up to ${pct(n)} of its context, at most about ${Math.round(n * 80)},000 characters a turn`)}
              {n === 0.5 ? t(' · 預設', ' · default') : ''}
            </option>
          ))}
        </select>
      </div>
    </FoldSect>
  );
}

/**
 * How many rounds of sub-agent fact-finding the advisor goes through before it may read the code itself:
 * the default (3), a number of the user's own, or unlimited (sub-agents only).
 */
function FactRounds({ value, onChange, disabled }: { value: AdvisorConfig; onChange: (v: AdvisorConfig) => void; disabled?: boolean }) {
  const t = useT();
  const kind = value.factRounds === undefined ? 'default' : value.factRounds === 0 ? 'unlimited' : 'custom';
  return (
    <>
      <div className="kv">
        <label>{t('查證輪數', 'Fact-finding rounds')}</label>
        <div className="row gap">
          <select
            aria-label={t('查證輪數', 'Fact-finding rounds')}
            disabled={disabled}
            value={kind}
            onChange={(e) => onChange({ ...value, factRounds: e.target.value === 'default' ? undefined : e.target.value === 'unlimited' ? 0 : value.factRounds || 5 })}
          >
            <option value="default">{t('預設 3 輪', 'Default, 3 rounds')}</option>
            <option value="custom">{t('自訂輪數', 'Custom')}</option>
            <option value="unlimited">{t('無限', 'Unlimited')}</option>
          </select>
          {kind === 'custom' && (
            <input
              disabled={disabled}
              type="number"
              min={1}
              max={50}
              value={value.factRounds}
              onChange={(e) => onChange({ ...value, factRounds: Math.min(50, Math.max(1, Math.round(Number(e.target.value)) || 1)) })}
            />
          )}
        </div>
      </div>
      <div className="muted tiny">
        {kind === 'unlimited'
          ? t('顧問永遠不自己讀檔，資料一律由子 agent 查，回報不夠就一直派到查清楚為止。', 'The advisor never reads the code itself: sub-agents fetch every fact, sent again until the facts are solid.')
          : t(
              `顧問先派子 agent 查資料，回報不夠就再派，連續 ${value.factRounds || 3} 輪都查不到需要的資訊時，才自己讀那幾個檔案。`,
              `The advisor sends sub-agents to fetch facts and sends them again when a report falls short; only after ${value.factRounds || 3} rounds without the fact it needs does it read those files itself.`,
            )}
      </div>
    </>
  );
}

/** The advisor's model in short ("Opus", "Opus 5.5"), else who advises; empty while it is off. */
const advisorWho = (t: ReturnType<typeof useT>, value: AdvisorConfig, providers: ProviderInfo[]): string =>
  value.mode === 'claude'
    ? modelLabel(value.claudeModel || 'opus')
    : value.mode === 'cross'
      ? (value.model ? modelLabel(value.model) : value.provider ? providerName(providers, value.provider) : '') || t('未選擇', 'not set')
      : '';

/**
 * The advisor in the composer, so its state is seen without opening the settings window: 「顧問：關」 when off, else
 * 「顧問：」 and its model's short name. Its menu takes the focus on the mode in use; the options under a mode (model, how
 * often) are reached with Tab.
 */
export function AdvisorButton({ value, providers, onChange, onOpen, mains }: { value: AdvisorConfig; providers: ProviderInfo[]; onChange?: (v: AdvisorConfig) => void; onOpen: () => void; mains?: ClaudeMain[] }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);
  const shift = useFitsRight(open, menu, value.mode);
  // No room above (the new chat's composer near the top of its page): it opens downwards.
  const { down, room } = useOpensDown(open, menu, value.mode);
  useMenuKeys(open, menu, btn, () => setOpen(false), false, '[role="radio"]');
  // Off is 「關」 after the colon, a state, not the verb.
  const who = advisorWho(t, value, providers) || t('關', 'off');
  const label = `${t('顧問', 'Advisor')}${t('：', ': ')}${who}`;
  return (
    <span className="perm-wrap" ref={ref}>
      <button
        ref={btn}
        className={cx('wf-ctl adv-btn', value.mode !== 'off' && 'on')}
        title={`${t('顧問模式', 'Advisor')}：${advisorModeLabel(t, value.mode)}${value.mode === 'cross' && value.provider ? ` · ${providerName(providers, value.provider)}` : ''}`}
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={onChange ? open : undefined}
        onClick={() => (onChange ? setOpen(!open) : onOpen())}
      >
        <Ico i={Lightbulb} size={16} /> <span className="wf-text adv-who">{label}</span>
        {onChange && <Ico i={ChevronDown} size={14} className="wf-chev" />}
      </button>
      {open && onChange && (
        <div className={cx('perm-menu adv-menu', down && 'down')} role="dialog" aria-label={t('顧問模式', 'Advisor')} ref={menu} style={{ left: shift ? -shift : undefined, maxHeight: room }}>
          <div role="radiogroup" aria-label={t('顧問模式', 'Advisor')} className="adv-modes">
          {(['off', 'claude', 'cross'] as const).map((m) => (
            <button key={m} type="button" role="radio" tabIndex={m === value.mode ? 0 : -1} aria-checked={m === value.mode} className={cx('perm-item', m === value.mode && 'on')} onClick={() => onChange(withMode(value, m, providers))}>
              <Ico i={{ off: CircleOff, claude: Asterisk, cross: ArrowLeftRight }[m]} size={16} className="perm-item-icon" />
              <span>
                <span className="perm-item-title">{advisorModeLabel(t, m)}</span>
                <span className="perm-item-hint">{advisorModeHint(t, m)}</span>
              </span>
            </button>
          ))}
          </div>
          {value.mode !== 'off' && (
            <div className="adv-options">
              <AdvisorOptions value={value} onChange={onChange} providers={providers} mains={mains} />
            </div>
          )}
        </div>
      )}
    </span>
  );
}

/** Advisor mode: off, Claude Code's own advisor, or Aivenue's cross-vendor ask_advisor. */
function AdvisorSection({ value, onChange, providers, disabled, mains }: { value: AdvisorConfig; onChange: (v: AdvisorConfig) => void; providers: ProviderInfo[]; disabled?: boolean; mains?: ClaudeMain[] }) {
  const t = useT();
  const who = advisorWho(t, value, providers);
  // Nobody would advise: Claude Code ignores this advisor, or the other vendor cannot run.
  const p = providers.find((x) => x.spec.id === value.provider);
  const useless = value.mode === 'claude' ? badPairings(value.claudeModel || 'opus', mains ?? []).size > 0 : value.mode === 'cross' && providers.length > 0 && (!p?.installed || p.auth.state === 'logged_out');
  return (
    <FoldSect title={t('顧問模式', 'Advisor')} value={[advisorModeLabel(t, value.mode), who].filter(Boolean).join(t('，', ', '))} changed={value.mode !== 'off'} alert={useless}>
      <RadioList
        label={t('顧問模式', 'Advisor')}
        hints="chosen"
        disabled={disabled}
        value={value.mode}
        onChange={(m) => onChange(withMode(value, m, providers))}
        choices={(['off', 'claude', 'cross'] as const).map((m) => ({ value: m, label: advisorModeLabel(t, m), hint: <Hint text={advisorModeHint(t, m)} /> }))}
      />
      <AdvisorOptions value={value} onChange={onChange} providers={providers} disabled={disabled} mains={mains} />
    </FoldSect>
  );
}

/** Model / effort each provider uses when it runs as a sub-agent. */
function SubagentModels({ providers, models, onChange, disabled }: { providers: ProviderInfo[]; models: Record<string, { model?: string; effort?: string }>; onChange: (m: Record<string, { model?: string; effort?: string }>) => void; disabled?: boolean }) {
  const t = useT();
  if (!providers.length) return null;
  return (
    <div className="sub-models">
      <div className="muted small">{t('當子 agent 時使用的模型：不選就用供應商預設，指定後呼叫的 agent 也不能更改。', 'Model when used as a sub-agent: empty uses the provider default; once set, the calling agent cannot change it.')}</div>
      {providers.map((p) => {
        const v = models[p.spec.id] ?? {};
        const inherit = p.defaultModel || p.defaultEffort ? t(`供應商預設：${[p.defaultModel, p.defaultEffort].filter(Boolean).join('，')}`, `Provider default: ${[p.defaultModel, p.defaultEffort].filter(Boolean).join(', ')}`) : undefined;
        return (
          <div key={p.spec.id} className="kv">
            <label className="row gap-s">
              <Dot id={p.spec.id} />
              {p.spec.name}
            </label>
            <ModelPicker
              provider={p}
              model={v.model}
              effort={v.effort}
              disabled={disabled}
              inheritLabel={inherit}
              inheritEffort={p.defaultEffort}
              onChange={(next) => {
                const merged = { ...v, ...next };
                const rest = { ...models };
                if (merged.model || merged.effort) rest[p.spec.id] = merged;
                else delete rest[p.spec.id];
                onChange(rest);
              }}
            />
          </div>
        );
      })}
    </div>
  );
}

const memoryLabel = (t: ReturnType<typeof useT>, m: MemoryMode) => ({ full: t('完整', 'Full'), readonly: t('只讀', 'Read only'), off: t('完全不用', 'Off') })[m];

const sharingLabel = (t: ReturnType<typeof useT>, s: ContextSharing) => ({ summary: t('只交摘要', 'Summaries'), on_demand: t('摘要加查閱', 'Summaries and lookup'), full: t('完整交接', 'Full hand-offs') })[s];

export function RoleSettings({
  draft,
  from = draft,
  providers,
  onChange,
  onClose,
  readOnly,
  canPickFolder,
  onReuse,
  notice,
  lockFolder,
  lockSecurity,
  onApplyNow,
  onDryRun,
  runId,
  before,
  found,
  error,
  onErrorClose,
}: {
  draft: RoleDraft;
  /** What a change starts from, when that is not `draft`: a running workflow's folder and isolation are shown, others are chosen for the next message. */
  from?: RoleDraft;
  providers: ProviderInfo[];
  /** `own`: the user's own setup, left for another flow (see FlowControl). */
  onChange: (d: RoleDraft, own?: RoleDraft) => void;
  onClose: () => void;
  readOnly?: boolean;
  canPickFolder: boolean;
  onReuse?: () => void;
  /** When the changes take effect (shown inside a conversation). */
  notice?: string;
  /** Folder and isolation cannot change once a run started. */
  lockFolder?: boolean;
  /** A workflow is running: its security check stays as it started (set it before a workflow starts). */
  lockSecurity?: boolean;
  /** A running conversation: stop the agents whose role changed and start them again with the new settings. */
  onApplyNow?: () => void;
  /** Start a dry run with these settings. */
  onDryRun?: () => void;
  /** The conversation's latest workflow, whose settings these are (none: a new conversation's). */
  runId?: string;
  /** The user's own setup, while another flow is on: "Custom" brings it back. */
  before?: Setup;
  /** What the check before sending found, when the window is opened for that: it opens at the part the first error is about. */
  found?: PreflightItem[];
  /** Why a change was not taken over, or what is to be fixed here. */
  error?: string;
  onErrorClose?: () => void;
}) {
  const t = useT();
  const [presets, setPresets] = usePresets();
  const [presetName, setPresetName] = useState('');
  // Refused, for one, when the file they are kept in cannot be read right now.
  const [presetError, setPresetError] = useState<{ method: string; text: string }>();
  const changePresets = (method: 'presets.save' | 'presets.delete', params: object) =>
    hub.call<WorkflowPreset[]>(method, params).then(
      (list) => {
        setPresets(list);
        setPresetError(undefined);
        if (method === 'presets.save') setPresetName('');
      },
      (e: Error) => setPresetError({ method, text: e.message }),
    );
  const presetAlert = (method: string) => presetError?.method === method && <div className="err-text small" role="alert">{presetError.text}</div>;
  // A change away from the standard layout drops the mode mark, so the settings then show as custom.
  const set = (patch: Partial<RoleDraft>) => onChange(editFlow(from, patch));
  const { pick, dialog } = useFlowPick(from, before, providers, onChange);
  const mode = flowModeOf(draft);
  const sub = draft.subagents;
  const auto = isAuto(draft) && !readOnly;
  const prefs = draft.assignment?.auto ?? DEFAULT_AUTO;
  const setPrefs = (patch: Partial<AutoAssignPrefs>) => set({ assignment: { mode: 'auto', auto: { ...prefs, ...patch } } });
  const preview = useAssignPreview(readOnly ? null : draft, providers);
  // What the check before sending or 「立即預檢」 found, for the sections it is about.
  // Kept with the settings they were found for: once those were changed, nothing is known yet.
  const asDrawn = JSON.stringify(draft);
  const [checked, setChecked] = useState({ items: found, of: asDrawn });
  const checks = checked.of === asDrawn ? checked.items : undefined;
  useEffect(() => {
    const first = found?.find((c) => c.level === 'error');
    if (!first) return;
    const part = first.area === 'provider' || first.area === 'model' ? 'roles' : first.area !== 'path' ? 'check' : draft.extraDirs?.some((d) => first.message.includes(d)) ? 'extra' : 'folder';
    const el = document.querySelector(`.wf-modal [data-part="${part}"]`);
    el?.querySelector<HTMLElement>('input, select, button')?.focus({ preventScroll: true });
    el?.scrollIntoView({ block: 'start' });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // The default for sub-agents, to mark what differs from it.
  const usual = defaultDraft(providers).subagents;
  const subProviders = providers.filter((p) => (auto ? p.installed && p.auth.state === 'logged_in' : sub.allowed.includes(p.spec.id)));
  const flowTitle = useId();
  const folderTitle = useId();
  const memoryTitle = useId();
  const sharingTitle = useId();
  return (
    <Dialog
      className="wf-modal"
      size="md"
      onClose={onClose}
      returnFocus={() => [...document.querySelectorAll<HTMLElement>('.composer :is(.wf-summary, .wf-folder, .wf-btn)')].find((e) => e.getClientRects().length)}
      title={notice || readOnly ? t('這段對話的設定', 'Settings of this conversation') : t('工作流設定', 'Workflow settings')}
      foot={
        <>
          {error && <ErrorNote onClose={() => onErrorClose?.()}>{error}</ErrorNote>}
          {onApplyNow && (
            <button className="btn" onClick={onApplyNow} title={t('正在工作、且設定被你改過的角色會停下，用新設定在同一輪重新派發', 'Working agents whose role you changed stop and are re-dispatched in the same round with the new settings')}>
              {t('立即重新派發', 'Re-dispatch now')}
            </button>
          )}
          {(readOnly || notice) && onReuse && (
            <button className="btn" onClick={onReuse}>
              {t('用這組設定開新對話', 'New chat with these settings')}
            </button>
          )}
          <button className="btn primary" onClick={onClose}>
            {t('完成', 'Done')}
          </button>
        </>
      }
    >
        {notice && <Hint className="note small" text={notice} />}

        {!readOnly && (
          <Seg
            className="wrap assign-mode"
            label={t('指派方式', 'Assignment')}
            value={auto ? 'auto' : 'manual'}
            onChange={(m) => set({ assignment: { mode: m, auto: prefs } })}
            choices={[
              { value: 'auto', icon: Shuffle, label: t('自動指派', 'Auto assign') },
              { value: 'manual', label: t('自訂指派', 'Choose myself') },
            ]}
          />
        )}
        {readOnly && isAuto(draft) && (
          <div className="muted small">
            <Ico i={Shuffle} size={14} /> {t('這段對話使用自動指派，以下是實際分配到的供應商。', 'This conversation used auto assignment; these are the providers it picked.')}
          </div>
        )}

        {auto && (
          <section className="sect" data-part="roles">
            <h4 className="sect-title">{t('自動指派偏好', 'Auto assignment')}</h4>
            <RadioList
              label={t('自動指派偏好', 'Auto assignment')}
              hints="chosen"
              value={prefs.priority}
              onChange={(p) => setPrefs({ priority: p })}
              choices={[
                { value: 'quality', label: t('品質優先', 'Quality'), hint: t('每個角色都找能力最強的一家，即使同一家負責多個角色。', 'Strongest provider for each role, even if one does several.') },
                { value: 'balanced', label: t('平衡', 'Balanced'), hint: t('兼顧能力，並把角色分散給不同家，額度不會集中燒在同一家。', 'Strong providers, spread across vendors so no single quota burns out.') },
                { value: 'economy', label: t('省額度', 'Economy'), hint: t('偏好速度快、額度寬鬆的供應商。', 'Prefer fast providers with generous limits.') },
              ]}
            />
            <label className="check">
              <input type="checkbox" checked={prefs.crossReview} onChange={(e) => setPrefs({ crossReview: e.target.checked })} />
              {t('審查者一定和作者用不同供應商', 'Reviewer is always a different provider than the author')}
            </label>
            <label className="check">
              <input type="checkbox" checked={prefs.failover} onChange={(e) => setPrefs({ failover: e.target.checked })} />
              {t('執行失敗或額度用完時，自動換下一家', 'On failure or usage limit, switch to the next provider automatically')}
            </label>
            <div className="assign-preview">
              <h5 className="sub-title">{t('目前會這樣分配', 'Current picks')}</h5>
              {preview.error && <div className="err-text small">{preview.error}</div>}
              {preview.result?.notes.map((n, i) => (
                <div key={i} className="small">
                  {n}
                </div>
              ))}
              <Hint
                className="muted tiny"
                text={t('實際指派在送出時依當下的登入與額度狀態決定。能力分數可在供應商的「進階設定」調整，欄位是 profile。', "Final picks are made when you send, based on sign-in and quota at that moment. Tune scores in a provider's Advanced settings, in its profile field.")}
              />
            </div>
          </section>
        )}

        {!readOnly && (
          <section className="sect">
            <h4 className="sect-title" id={flowTitle}>
              {t('流程模式', 'Flow mode')}
            </h4>
            <RadioList
              className="flow-radio"
              labelledBy={flowTitle}
              hints="chosen"
              // On a preset none of the three: its chip below is marked, and "Custom" can be chosen to come back.
              value={draft.preset ? undefined : mode}
              onChange={pick}
              choices={[
                {
                  value: 'standard',
                  label: t('標準', 'Standard'),
                  hint: (
                    <Hint
                      text={t(
                        `不另開計畫階段，實作者先自己寫幾行計畫再動手；保留一位程式碼審查者，最多 ${STANDARD_ROUNDS} 輪，不做目標驗收、不開子 agent。換作者或審查者仍是標準模式；更改階段開關、審查輪數等流程設定後會變成「自訂」。`,
                        `No planning stage: the implementer writes a short plan itself first. One code reviewer, at most ${STANDARD_ROUNDS} rounds; no goal verification, no sub-agents. Changing who writes or reviews keeps it Standard; changing a stage switch, the review rounds or other flow settings makes it "Custom".`,
                      )}
                    />
                  ),
                },
                {
                  value: 'review',
                  label: t('獨立審查', 'Review only'),
                  hint: (
                    <Hint
                      text={t(
                        '只審查、不實作：由下面的審查者以唯讀方式審查你指定的提交或工作資料夾，交出審查報告，不執行計畫、實作、目標驗收與子 agent。之後的追問也一樣是審查。你貼上的實作者報告只當成要查證的材料，不會變成審查者的任務。只套用在這段對話，不會成為新對話的預設。',
                        'Review only, no implementation: the reviewer below, read-only, reviews the commit or working folder you name and hands in a review report; no planning, building, goal verification or sub-agents. Follow-up messages are reviews too. A report from the implementer that you paste is material to check, never a task for the reviewer. For this conversation only, not a default for new ones.',
                      )}
                    />
                  ),
                },
                {
                  value: 'custom',
                  label: t('自訂', 'Custom'),
                  hint: <Hint text={t('使用下面自己設定的角色配置。選「標準」會改掉計畫、審查、輪數、驗收與子 agent 的設定，再選回「自訂」就恢復原本的設定。', 'Uses the role layout set below. Choosing "Standard" replaces the plan, review, rounds, verification and sub-agent settings; choosing "Custom" again brings yours back.')} />,
                },
              ]}
            />
          </section>
        )}

        {dialog}
        {!readOnly && !!presets?.length && (
          <div className="presets">
            {presets.map((p) => (
              <span key={p.id} className="preset">
                <button className={cx('chip-btn', draft.preset === p.id && 'on')} aria-pressed={draft.preset === p.id} onClick={() => pick(p)}>
                  {p.name}
                </button>
                <button className="icon-btn tiny" title={t(`刪除組合「${p.name}」`, `Delete the preset "${p.name}"`)} onClick={() => changePresets('presets.delete', { id: p.id })} aria-label={t(`刪除組合「${p.name}」`, `Delete the preset "${p.name}"`)}>
                  <Ico i={X} size={13} />
                </button>
              </span>
            ))}
          </div>
        )}
        {presetAlert('presets.delete')}

        <SafetySection
          disabled={readOnly}
          permission={draft.permission ?? 'auto'}
          isolation={draft.isolation === 'worktree'}
          providers={providers}
          roleProviders={[draft.plan.author.provider, draft.plan.reviewer?.provider, draft.implement.author.provider, draft.implement.reviewer?.provider].filter((x): x is string => !!x)}
          isolationLocked={lockFolder}
          onChange={(v) => set({ ...(v.permission ? { permission: v.permission } : {}), ...(v.isolation !== undefined ? { isolation: v.isolation ? 'worktree' : 'none' } : {}) })}
        />

        <section className="sect" data-part="folder">
          <h4 className="sect-title" id={folderTitle}>
            {t('工作資料夾', 'Working folder')}
          </h4>
          <div className="row gap">
            <input disabled={readOnly || lockFolder} aria-labelledby={folderTitle} className="grow mono" value={draft.cwd} onChange={(e) => set({ cwd: e.target.value })} placeholder={folderExample(typeof navigator === 'undefined' ? '' : navigator.platform || navigator.userAgent)} />
            {canPickFolder && !readOnly && !lockFolder && (
              <button
                className="btn"
                onClick={async () => {
                  const p = await hub.call<string | null>('host.pickFolder');
                  if (p) set({ cwd: p });
                }}
              >
                {t('瀏覽…', 'Browse…')}
              </button>
            )}
          </div>
        </section>

        <ExtraDirs disabled={readOnly} dirs={draft.extraDirs ?? []} canPick={canPickFolder} onChange={(extraDirs) => set({ extraDirs })} checks={checks} />

        {mode === 'review' && <ReviewSection draft={draft} providers={providers} auto={auto} disabled={readOnly} onChange={set} />}
        {mode !== 'review' && (
          <>
            <StageSection
              disabled={readOnly}
              title={t('計畫', 'Plan')}
              hint={t('一家撰寫計畫，另一家審查，來回修改直到通過。簡單的任務可以關掉，直接實作', 'One agent drafts, another reviews, until approved. Turn it off for simple tasks to go straight to building')}
              authorLabel={t('撰寫', 'Author')}
              reviewerLabel={t('審查計畫', 'Review the plan')}
              stage={draft.plan}
              providers={providers}
              auto={auto}
              onChange={(plan) => set({ plan })}
            />
            <StageSection
              disabled={readOnly}
              title={t('實作', 'Build')}
              hint={t('依計畫實作，只要計畫、不要動手時可以關掉', 'Implement the plan; turn it off when you only want a plan')}
              authorLabel={t('實作', 'Implementer')}
              reviewerLabel={t('審查程式碼', 'Review the code')}
              stage={draft.implement}
              providers={providers}
              auto={auto}
              onChange={(implement) => set({ implement })}
            />
          </>
        )}
        <SecurityCheck draft={draft} disabled={readOnly} locked={lockSecurity} onChange={(securityReview) => set({ securityReview: securityReview || undefined })} />

        {mode !== 'review' && <GoalSection disabled={readOnly} value={draft.verify ?? { enabled: false, by: 'planner' }} providers={providers} auto={auto} implementer={draft.implement.author.provider} onChange={(verify) => set({ verify })} />}
        <LimitsSection disabled={readOnly} value={draft.limits ?? { enabled: false }} onChange={(limits) => set({ limits })} />

        <FoldSect title={t('專案記憶', 'Project memory')} titleId={memoryTitle} value={memoryLabel(t, draft.memory?.mode ?? 'full')} changed={(draft.memory?.mode ?? 'full') !== 'full'}>
          <Hint
            className="muted small"
            text={t(
              '過去工作流在這個專案留下的記憶，開始前就決定怎麼用。記憶在設定的記憶頁管理，執行中也能從對話「更多」選單的「專案記憶」切換。',
              "What earlier workflows left in this project's memory; decide before it starts. It is managed on the Memory page of Settings, and can be switched while running from Project memory in the chat's More menu.",
            )}
          />
          <RadioList
            labelledBy={memoryTitle}
            disabled={readOnly}
            value={draft.memory?.mode ?? 'full'}
            onChange={(m) => set({ memory: { mode: m } })}
            choices={[
              { value: 'full', label: memoryLabel(t, 'full'), hint: t('帶入記憶，並寫入新的候選。', 'Give it to agents and write new candidates.') },
              { value: 'readonly', label: memoryLabel(t, 'readonly'), hint: t('只帶入，不寫入任何東西。', 'Give it, write nothing.') },
              { value: 'off', label: memoryLabel(t, 'off'), hint: t('不帶入也不寫入，專案 Skill 照常載入。', 'Neither; project Skills still load.') },
            ]}
          />
        </FoldSect>

        {mode !== 'review' && (
          <FoldSect
            title={t('子 agent', 'Sub-agents')}
            value={sub.enabled ? t(`開啟，${subProviders.length} 家`, `On, ${subProviders.length} provider(s)`) : t('關閉', 'Off')}
            changed={!sub.enabled || sub.maxDepth !== usual.maxDepth || sub.maxConcurrent !== usual.maxConcurrent || Object.keys(sub.models ?? {}).length > 0 || (!auto && usual.allowed.some((id) => !sub.allowed.includes(id)))}
            control={<Switch label={t('子 agent', 'Sub-agents')} disabled={readOnly} checked={sub.enabled} onChange={(on) => set({ subagents: { ...sub, enabled: on } })} />}
          >
            <div className="muted small">{t('任何角色都能把子任務交給以下供應商', 'Any role may delegate sub-tasks to these providers')}</div>
            {sub.enabled && (
              <div className="sect-body">
                {auto ? (
                  <div className="muted small">{t('自動：所有可用的供應商都能使用。', 'Auto: every ready provider can be used.')}</div>
                ) : (
                  <div className="row gap wrap" role="group" aria-label={t('可以使用的供應商', 'Providers that may be used')}>
                    {providers.map((p) => (
                      <label key={p.spec.id} className={cx('chip-check', sub.allowed.includes(p.spec.id) && 'on')}>
                        <input
                          disabled={readOnly}
                          type="checkbox"
                          checked={sub.allowed.includes(p.spec.id)}
                          onChange={(e) => set({ subagents: { ...sub, allowed: e.target.checked ? [...sub.allowed, p.spec.id] : sub.allowed.filter((x) => x !== p.spec.id) } })}
                        />
                        <Dot id={p.spec.id} />
                        {p.spec.name}
                      </label>
                    ))}
                  </div>
                )}
                <SubagentModels
                  disabled={readOnly}
                  providers={subProviders}
                  models={sub.models ?? {}}
                  onChange={(models) => set({ subagents: { ...sub, models } })}
                />
                <div className="kv">
                  <label>{t('最多巢狀層數', 'Max depth')}</label>
                  <input disabled={readOnly} aria-label={t('最多巢狀層數', 'Max depth')} type="number" min={1} max={5} value={sub.maxDepth} onChange={(e) => set({ subagents: { ...sub, maxDepth: Math.max(1, Number(e.target.value) || 1) } })} />
                </div>
                <div className="kv">
                  <label>{t('同時執行上限', 'Max concurrent')}</label>
                  <input disabled={readOnly} aria-label={t('同時執行上限', 'Max concurrent')} type="number" min={1} max={10} value={sub.maxConcurrent} onChange={(e) => set({ subagents: { ...sub, maxConcurrent: Math.max(1, Number(e.target.value) || 1) } })} />
                </div>
              </div>
            )}
          </FoldSect>
        )}

        <FoldSect title={t('上下文分享', 'Context sharing')} titleId={sharingTitle} value={sharingLabel(t, draft.contextSharing ?? 'on_demand')} changed={(draft.contextSharing ?? 'on_demand') !== 'on_demand'}>
          <RadioList
            labelledBy={sharingTitle}
            hints="chosen"
            disabled={readOnly}
            value={draft.contextSharing ?? 'on_demand'}
            onChange={(m) => set({ contextSharing: m })}
            choices={[
              { value: 'summary' as ContextSharing, label: sharingLabel(t, 'summary'), hint: t('agent 之間只交接計畫、審查意見與摘要，最省上下文。', 'Agents only hand over the plan, reviews and summaries; uses the least context.') },
              {
                value: 'on_demand' as ContextSharing,
                label: sharingLabel(t, 'on_demand'),
                hint: <Hint text={t('每個 agent 會看到其他人做了什麼與共用筆記。需要時可用 read_context 讀任何人的完整紀錄，包括回覆、指令與輸出，也能用 post_note 留筆記給後面的人。', "Each agent sees who did what plus shared notes. It can read anyone's full transcript, replies, commands and output, with read_context when needed, and leave notes with post_note.")} />,
              },
              {
                value: 'full' as ContextSharing,
                label: sharingLabel(t, 'full'),
                hint: <Hint text={t('另外附上每個 agent 自己寫的完整交接，不只前一棒；細節較多，也會多用一些上下文。這是 agent 寫的交接，不是原始對話，任何人的完整對話仍用 read_context 查。', "Also includes every agent's whole hand-off, not only the previous one; more detail for a bit more context. It is written by the agent itself rather than its raw conversation; anyone's whole conversation is still one read_context away.")} />,
              },
            ]}
          />
        </FoldSect>

        <ContextSizeSection disabled={readOnly} providers={providers} value={draft.context ?? {}} onChange={(context) => set({ context })} summaryOnly={(draft.contextSharing ?? 'on_demand') === 'summary'} />

        <AdvisorSection disabled={readOnly} providers={providers} value={draft.advisor ?? { mode: 'off' }} onChange={(advisor) => set({ advisor })} mains={claudeMains(t, draft, providers, preview.result)} />

        {!readOnly && <PreflightSection draft={draft} onDryRun={onDryRun} items={checks} setItems={(items) => setChecked({ items, of: asDrawn })} runId={runId} />}

        {!readOnly && (
          <section className="sect">
            <h4 className="sect-title">{t('常用組合', 'Presets')}</h4>
            <div className="row gap stack-narrow">
              <input className="grow" aria-label={t('組合名稱', 'Preset name')} placeholder={t('存成常用組合，例如「Claude 寫、Codex 審」', 'Save as preset, e.g. "Claude writes, Codex reviews"')} value={presetName} onChange={(e) => setPresetName(e.target.value)} />
              <button
                className="btn"
                disabled={!presetName.trim()}
                onClick={() => changePresets('presets.save', { preset: { id: String(Date.now()), name: presetName.trim(), config: setupOf(draft) } })}
              >
                {t('存成組合', 'Save preset')}
              </button>
            </div>
            {presetAlert('presets.save')}
          </section>
        )}
    </Dialog>
  );
}

/** Folders besides the working folder that every agent may read and explore (like Claude Code's --add-dir). */
function ExtraDirs({ dirs, disabled, canPick, onChange, checks }: { dirs: string[]; disabled?: boolean; canPick: boolean; onChange: (dirs: string[]) => void; checks?: PreflightItem[] }) {
  const t = useT();
  const [text, setText] = useState('');
  const add = (p: string) => {
    const v = p.trim().replace(/^"(.*)"$/, '$1');
    if (v && !dirs.includes(v)) onChange([...dirs, v]);
    setText('');
  };
  return (
    <FoldSect
      part="extra"
      title={t('額外資料夾', 'Extra folders')}
      value={dirs.length ? t(`${dirs.length} 個`, `${dirs.length} folder(s)`) : t('沒有', 'None')}
      changed={dirs.length > 0}
      alert={checks?.some((c) => c.level === 'error' && dirs.some((d) => c.message.includes(d)))}
    >
      <Hint className="muted small" text={t('工作資料夾以外，所有 agent 都能讀取和探索的資料夾，例如函式庫原始碼、文件或另一個專案。agent 會把它們當參考資料，不會修改，除非你要求。', 'Folders besides the working folder that every agent may read and explore, e.g. a library\'s source, docs or another project. Agents treat them as reference and leave them unchanged unless you ask.')} />
      {dirs.length > 0 && (
        <ul className="extra-dirs">
          {dirs.map((d) => (
            <li key={d}>
              <span className="mono grow" title={d}>
                <Ico i={Folder} size={14} /> {d}
              </span>
              {!disabled && (
                <button className="icon-btn tiny" onClick={() => onChange(dirs.filter((x) => x !== d))} aria-label={t(`移除 ${d}`, `Remove ${d}`)} title={t('移除', 'Remove')}>
                  <Ico i={X} size={13} />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {!disabled && (
        <div className="row gap">
          <input className="grow mono" aria-label={t('額外資料夾路徑', 'Extra folder path')} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && add(text)} placeholder={t('貼上完整路徑後按 Enter', 'Paste a full path and press Enter')} />
          {text.trim() ? (
            <button className="btn" onClick={() => add(text)}>
              {t('加入', 'Add')}
            </button>
          ) : (
            canPick && (
              <button
                className="btn"
                onClick={async () => {
                  const p = await hub.call<string | null>('host.pickFolder');
                  if (p) add(p);
                }}
              >
                {t('瀏覽…', 'Browse…')}
              </button>
            )
          )}
        </div>
      )}
    </FoldSect>
  );
}
