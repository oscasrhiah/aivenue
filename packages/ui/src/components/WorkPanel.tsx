import { useRef, useState, type ReactNode, type RefObject } from 'react';
import { CircleCheck, CircleX, FileMinus, FilePen, FilePlus, Folder, Hourglass, LoaderCircle, X, type LucideIcon } from 'lucide-react';
import { Ico } from '../icons';
import type { AgentRunInfo, ProviderInfo, TrackedProcess, WorkflowRun } from '../../../core/src/types';
import { fileUrl, hub } from '../api';
import { useT } from '../i18n';
import { doingNow, isLive, procAlive, type WorkFile, type workItems } from '../timeline';
import { agentRole, cx, elapsed, folderName, modelLabel, providerName, subTitle, turnEnd, workedFrom } from '../util';
import { agentState, cameBack } from './AgentMap';
import { AgentWindow, ProcessWindow } from './DetailWindows';
import { useOverlayKeys } from './Kit';
import { FileWindow, fileSize, isImage } from './Outputs';
import { Talk } from './Talk';

/** The first rows of a section, the rest behind a button. */
const SHOWN = 8;

function Section({ title, note, rows, foot }: { title: string; note?: string; rows: ReactNode[]; foot?: string }) {
  const t = useT();
  const [all, setAll] = useState(false);
  if (!rows.length && !foot) return null;
  return (
    <section className="wp-section">
      <h3 className="wp-head">
        {title}
        {note && <span className="muted"> · {note}</span>}
      </h3>
      {all ? rows : rows.slice(0, SHOWN)}
      {rows.length > SHOWN && (
        <button type="button" className="link small" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? t('收起', 'Show less') : t(`顯示全部 ${rows.length} 個`, `Show all ${rows.length}`)}
        </button>
      )}
      {foot && <p className="muted small">{foot}</p>}
    </section>
  );
}

function Row({ icon, state, spin, name, sub, side, title, muted, onClick }: { icon: LucideIcon; state: string; spin?: boolean; name: string; sub?: string; side?: string; title?: string; muted?: boolean; onClick?: () => void }) {
  const body = (
    <>
      <Ico i={icon} size={14} label={state} className={spin ? 'spin' : undefined} />
      <span className="wp-main">
        <span className="wp-name">{name}</span>
        {sub && <span className="wp-sub">{sub}</span>}
      </span>
      {side && <span className="wp-side num">{side}</span>}
    </>
  );
  return onClick ? (
    <button type="button" className={cx('wp-row', muted && 'muted')} title={title} onClick={onClick}>
      {body}
    </button>
  ) : (
    <div className={cx('wp-row', muted && 'muted')} title={title}>
      {body}
    </div>
  );
}

/** What a row of the panel opens. */
export type WorkDetail = { agent: string } | { proc: TrackedProcess } | { file: WorkFile };

/**
 * The window a row opened, kept by the page (it stays when the panel goes). `runs`: the conversation's messages, oldest
 * first. Its row may be gone when it closes (the file taken back, the agent ended): then the focus goes to the row in its
 * place, else to the one before; with none left to the panel's button, or to `opener`, which opens the panel.
 */
export function WorkDetailWindow({ detail, runs, providers, opener, onGo, onClose }: { detail: WorkDetail; runs: WorkflowRun[]; providers: ProviderInfo[]; opener: RefObject<HTMLElement | null>; onGo: (a: AgentRunInfo) => void; onClose: () => void }) {
  const run = runs[runs.length - 1];
  const rows = () => [...document.querySelectorAll<HTMLElement>('#work-panel button.wp-row')];
  const [at] = useState(() => rows().indexOf(document.activeElement as HTMLElement));
  const returnFocus = () => rows()[Math.min(at, rows().length - 1)] ?? document.querySelector<HTMLElement>('#work-panel button') ?? opener.current;
  if ('agent' in detail) return <AgentWindow run={run} agentId={detail.agent} providers={providers} onClose={onClose} onGo={onGo} returnFocus={returnFocus} />;
  if ('file' in detail) return <FileWindow run={runs.find((r) => r.id === detail.file.run) ?? run} path={detail.file.path} abs={detail.file.abs} onClose={onClose} returnFocus={returnFocus} />;
  return <ProcessWindow run={runs.find((r) => r.id === detail.proc.workflowId) ?? run} pid={detail.proc.pid} providers={providers} onClose={onClose} />;
}

/**
 * 工作面板: beside the chat (over it in a narrow window), what this conversation made and what runs behind it — files,
 * background processes, the agents at work, what they say to each other. A row opens its detail. `over`: it lies over
 * the chat, so it takes the focus, keeps Tab inside, and Esc closes it. The desktop app only: VS Code's side bar has no
 * room for it.
 */
export function WorkPanel({ run, items, providers, onImage, onOpen, onClose, over }: { run: WorkflowRun; items: ReturnType<typeof workItems>; providers: ProviderInfo[]; onImage: (src: string) => void; onOpen: (d: WorkDetail) => void; onClose: () => void; over: boolean }) {
  const t = useT();
  const box = useRef<HTMLElement>(null);
  useOverlayKeys(box, over, onClose, '.modal-back, .lightbox, .sidebar.open');
  const { files, procs, waits, agents, outside, cut } = items;
  const messages = run.messages ?? [];

  const file = (f: WorkFile) => {
    const p = f.path.replace(/\\/g, '/').replace(/\/$/, '');
    const slash = p.lastIndexOf('/');
    // One in another working folder than the last message's: that folder's name goes before its path.
    const where = [f.folder && folderName(f.folder), slash > 0 && p.slice(0, slash)].filter(Boolean).join('/');
    const state = { added: t('新增', 'Added'), modified: t('修改', 'Modified'), deleted: t('刪除', 'Deleted'), edited: t('正在編輯', 'Being edited') }[f.status];
    // (Of a deleted file there is still what the message removed, if that is kept.)
    const view = f.status === 'deleted' && !(f.compared && !f.count) ? undefined : f.count ? () => void hub.call('files.open', { path: f.abs }).catch(() => undefined) : isImage(f.path) && f.status !== 'deleted' ? () => onImage(fileUrl(f.abs, f.mtime)) : () => onOpen({ file: f });
    return (
      <Row
        key={f.count ? `${f.status} ${f.abs}` : f.abs}
        icon={f.count ? Folder : f.status === 'deleted' ? FileMinus : f.status === 'added' ? FilePlus : FilePen}
        state={state}
        name={f.count ? `${p.slice(slash + 1)}/` : p.slice(slash + 1)}
        sub={[f.count ? t(`${f.count.toLocaleString()} 個檔案`, `${f.count.toLocaleString()} files`) : '', where].filter(Boolean).join(t('，', ', '))}
        side={f.status === 'added' || f.status === 'modified' ? (f.size === undefined ? undefined : fileSize(f.size)) : state}
        title={`${f.abs}\n${state}`}
        muted={f.status === 'deleted'}
        onClick={view}
      />
    );
  };
  const agent = (a: AgentRunInfo) => {
    const st = agentState(t, run, a);
    return (
      <Row
        key={a.id}
        icon={st.icon}
        state={st.label}
        spin={st.works}
        name={a.role === 'subagent' ? subTitle(a) : agentRole(t, a)}
        sub={isLive(a) ? doingNow(t, run, a) : cameBack(a, 100)}
        side={elapsed(workedFrom(a), turnEnd(run, a))}
        title={[`${providerName(providers, a.provider)}${a.model ? ` · ${modelLabel(a.model)}` : ''}`, a.brief ?? a.task].join('\n')}
        muted={!isLive(a)}
        onClick={() => onOpen({ agent: a.id })}
      />
    );
  };
  const running = (n: number) => (n ? t(`${n} 個執行中`, `${n} running`) : undefined);

  return (
      <aside ref={box} id="work-panel" className="work-panel" aria-label={t('工作面板', 'Work panel')} {...(over ? { role: 'dialog', 'aria-modal': true } : {})}>
        <div className="wp-top">
          <h2 className="wp-title">{t('工作面板', 'Work panel')}</h2>
          <button type="button" className="icon-btn" autoFocus={over} onClick={onClose} aria-label={t('收起工作面板', 'Hide the work panel')} title={t('收起', 'Hide')}>
            <Ico i={X} size={16} />
          </button>
        </div>
        {!files.length && !outside && !cut && !procs.length && !waits.length && !agents.length && !messages.length && (
          <p className="muted small">{t('工作資料夾裡還沒有產出檔案，也沒有背景程序或正在工作的 agent。', 'No file made in the working folder yet, and no background process or agent at work.')}</p>
        )}
        <Section
          title={t('檔案', 'Files')}
          note={files.length ? String(files.length) : undefined}
          rows={files.map(file)}
          foot={[cut && t('資料夾檔案太多，只比對了前 5 萬個檔案。', 'Folder too large; only the first 50,000 files were compared.'), outside && t(`工作資料夾外另改了 ${outside} 個檔案，沒有列在這裡。`, `${outside} file(s) changed outside the working folder are not listed here.`)].filter(Boolean).join(t('', ' '))}
        />
        <Section
          title={t('背景程序', 'Background')}
          note={running(procs.filter(procAlive).length)}
          rows={[
            ...waits.map((w) => <Row key={w.id} icon={Hourglass} state={t('等待條件', 'Waiting for a condition')} name={w.check} sub={t('等待條件成立', 'waiting for this to hold')} side={elapsed(w.startedAt)} title={[w.check, w.lastOutput].filter(Boolean).join('\n')} />),
            ...procs.map((p) => {
              const alive = procAlive(p);
              const broke = !alive && p.lastPercent !== undefined && p.lastPercent < 100;
              return (
                <Row
                  key={`${p.workflowId}-${p.pid}`}
                  icon={alive ? LoaderCircle : broke ? CircleX : CircleCheck}
                  state={alive ? t('執行中', 'Running') : broke ? t('未完成', 'Incomplete') : t('已結束', 'Ended')}
                  spin={alive}
                  name={p.purpose}
                  sub={[broke && t('未完成', 'Incomplete'), p.progress?.note].filter(Boolean).join(' · ')}
                  side={[p.lastPercent === undefined ? '' : `${p.lastPercent}%`, elapsed(p.startedAt, p.endedAt ?? (alive ? undefined : p.checkedAt))].filter(Boolean).join(' · ')}
                  title={`PID ${p.pid}\n${p.purpose}`}
                  muted={!alive}
                  onClick={() => onOpen({ proc: p })}
                />
              );
            }),
          ]}
        />
        <Section title="agent" note={running(agents.filter((a) => agentState(t, run, a).works).length)} rows={agents.map(agent)} />
        {messages.length > 0 && (
          <section className="wp-section">
            <h3 className="wp-head">{t('agent 訊息', 'Agent messages')}</h3>
            <Talk run={run} messages={messages} />
          </section>
        )}
      </aside>
  );
}
