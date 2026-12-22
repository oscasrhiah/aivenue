import { useEffect, useState, type ReactNode } from 'react';
import { CircleCheck, FileMinus, FilePen, FilePlus, Folder, Hourglass, LoaderCircle, X, type LucideIcon } from 'lucide-react';
import { Ico } from '../icons';
import type { AgentRunInfo, ProviderInfo, TrackedProcess, WorkflowRun } from '../../../core/src/types';
import { fileUrl, hub } from '../api';
import { useT } from '../i18n';
import { doingNow, isLive, procAlive, type WorkFile, type workItems } from '../timeline';
import { agentRole, agentStatus, cx, elapsed, firstLine, modelLabel, providerName, subTitle } from '../util';
import { STATUS_ICON } from './AgentMap';
import { AgentWindow, ProcessWindow } from './DetailWindows';
import { FileWindow, fileSize, isImage } from './Outputs';
import { Talk } from './Talk';

/** The first rows of a section, the rest behind a button. */
const SHOWN = 8;

function Section({ title, note, rows }: { title: string; note?: string; rows: ReactNode[] }) {
  const t = useT();
  const [all, setAll] = useState(false);
  if (!rows.length) return null;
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

/**
 * 工作面板: beside the chat (over it in a narrow window), what this conversation made and what runs behind it — files,
 * background processes, the agents at work, what they say to each other. A row opens its detail. `over`: it lies over
 * the chat, so it takes the focus and Esc closes it. The desktop app only: VS Code's side bar has no room for it.
 */
export function WorkPanel({ run, items, providers, onImage, onGo, onClose, over }: { run: WorkflowRun; items: ReturnType<typeof workItems>; providers: ProviderInfo[]; onImage: (src: string) => void; onGo: (a: AgentRunInfo) => void; onClose: () => void; over: boolean }) {
  const t = useT();
  useEffect(() => {
    if (!over) return;
    // Not while a window or a picture opened from here takes the Esc.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !document.querySelector('.modal-back, .lightbox')) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });
  const [open, setOpen] = useState<{ agent: string } | { proc: TrackedProcess } | { file: WorkFile }>();
  const { files, procs, waits, agents } = items;
  const messages = run.messages ?? [];

  const file = (f: WorkFile) => {
    const p = f.path.replace(/\\/g, '/').replace(/\/$/, '');
    const cut = p.lastIndexOf('/');
    const state = { added: t('新增', 'Added'), modified: t('修改', 'Modified'), deleted: t('刪除', 'Deleted'), edited: t('正在編輯', 'Being edited') }[f.status];
    const view = f.status === 'deleted' ? undefined : f.count ? () => void hub.call('files.open', { path: f.abs }).catch(() => undefined) : isImage(f.path) ? () => onImage(fileUrl(f.abs)) : () => setOpen({ file: f });
    return (
      <Row
        key={f.abs}
        icon={f.count ? Folder : f.status === 'deleted' ? FileMinus : f.status === 'added' ? FilePlus : FilePen}
        state={state}
        name={f.count ? `${p.slice(cut + 1)}/` : p.slice(cut + 1)}
        sub={[f.count ? t(`${f.count.toLocaleString()} 個檔案`, `${f.count.toLocaleString()} files`) : '', cut > 0 ? p.slice(0, cut) : ''].filter(Boolean).join(t('，', ', '))}
        side={f.status === 'added' || f.status === 'modified' ? (f.size === undefined ? undefined : fileSize(f.size)) : state}
        title={`${p}\n${state}`}
        muted={f.status === 'deleted'}
        onClick={view}
      />
    );
  };
  const agent = (a: AgentRunInfo) => (
    <Row
      key={a.id}
      icon={STATUS_ICON[a.status]}
      state={agentStatus(t, a.status).label}
      spin={a.status === 'running'}
      name={a.role === 'subagent' ? subTitle(a) : agentRole(t, a)}
      sub={isLive(a) ? doingNow(t, run, a) : firstLine(a.error ?? a.finalText, 100)}
      side={elapsed(a.startedAt, a.endedAt)}
      title={[`${providerName(providers, a.provider)}${a.model ? ` · ${modelLabel(a.model)}` : ''}`, a.brief ?? a.task].join('\n')}
      muted={!isLive(a)}
      onClick={() => setOpen({ agent: a.id })}
    />
  );
  const running = (n: number) => (n ? t(`${n} 個執行中`, `${n} running`) : undefined);

  return (
    <>
      <aside id="work-panel" className="work-panel" aria-label={t('工作面板', 'Work panel')}>
        <div className="wp-top">
          <h2 className="wp-title">{t('工作面板', 'Work panel')}</h2>
          <button type="button" className="icon-btn" autoFocus={over} onClick={onClose} aria-label={t('收起工作面板', 'Hide the work panel')} title={t('收起', 'Hide')}>
            <Ico i={X} size={16} />
          </button>
        </div>
        {!files.length && !procs.length && !waits.length && !agents.length && !messages.length && (
          <p className="muted small">{t('還沒有產出檔案，也沒有背景程序或正在工作的 agent。', 'No file made yet, and no background process or agent at work.')}</p>
        )}
        <Section title={t('檔案', 'Files')} note={files.length ? String(files.length) : undefined} rows={files.map(file)} />
        <Section
          title={t('背景程序', 'Background')}
          note={running(procs.filter(procAlive).length)}
          rows={[
            ...waits.map((w) => <Row key={w.id} icon={Hourglass} state={t('等待條件', 'Waiting for a condition')} name={w.check} sub={t('等待條件成立', 'waiting for this to hold')} side={elapsed(w.startedAt)} title={[w.check, w.lastOutput].filter(Boolean).join('\n')} />),
            ...procs.map((p) => {
              const alive = procAlive(p);
              return (
                <Row
                  key={`${p.workflowId}-${p.pid}`}
                  icon={alive ? LoaderCircle : CircleCheck}
                  state={alive ? t('執行中', 'Running') : t('已結束', 'Ended')}
                  spin={alive}
                  name={p.purpose}
                  sub={p.progress?.note}
                  side={[p.lastPercent === undefined ? '' : `${p.lastPercent}%`, elapsed(p.startedAt, p.endedAt)].filter(Boolean).join(' · ')}
                  title={`PID ${p.pid}\n${p.purpose}`}
                  muted={!alive}
                  onClick={() => setOpen({ proc: p })}
                />
              );
            }),
          ]}
        />
        <Section title="agent" note={running(agents.filter(isLive).length)} rows={agents.map(agent)} />
        {messages.length > 0 && (
          <section className="wp-section">
            <h3 className="wp-head">{t('agent 訊息', 'Agent messages')}</h3>
            <Talk run={run} messages={messages} />
          </section>
        )}
      </aside>
      {open && 'agent' in open && <AgentWindow run={run} agentId={open.agent} providers={providers} onClose={() => setOpen(undefined)} onGo={onGo} />}
      {open && 'proc' in open && <ProcessWindow run={run} pid={open.proc.pid} workflowId={open.proc.workflowId} providers={providers} onClose={() => setOpen(undefined)} />}
      {open && 'file' in open && <FileWindow path={open.file.path} abs={open.file.abs} onClose={() => setOpen(undefined)} />}
    </>
  );
}
