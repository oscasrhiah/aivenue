import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { Ico } from '../icons';
import type { FileChange, OutputFile, WorkflowRun } from '../../../core/src/types';
import { fileUrl, hub } from '../api';
import { useT } from '../i18n';
import { cx, msgTime } from '../util';
import { DiffLines, LineCount } from './Diff';
import { Dialog, Seg } from './Kit';
import { Markdown } from './Markdown';
import { canRestore, RestoreNote, useRestore } from './Restore';

/** A picture the page shows itself (an SVG is shown as its text: it can hold scripts). */
export const isImage = (path: string) => /\.(png|jpe?g|gif|webp|bmp)$/i.test(path);
export const fileSize = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);

type FileText = { text?: string; truncated?: boolean; error?: string };
const readFile = (abs: string): Promise<FileText> => hub.call<FileText>('files.read', { path: abs }).catch((e) => ({ error: (e as Error).message }));

/** A file's content: Markdown rendered, anything else as its text. */
function Content({ path, data }: { path: string; data: FileText }) {
  const t = useT();
  return (
    <div className="out-preview">
      {data.error ? <span className="muted small">{data.error}</span> : /\.(md|markdown)$/i.test(path) ? <Markdown text={data.text ?? ''} /> : <pre>{data.text}</pre>}
      {data.truncated && <div className="muted tiny">{t('只顯示前 200 KB', 'First 200 KB only')}</div>}
    </div>
  );
}

/**
 * One file in a window of its own: which lines the message's workflow changed (first, when that is known), its content,
 * to take the change back, to open it, to find it in its folder.
 */
export function FileWindow({ run, path, abs, onClose, returnFocus }: { run: WorkflowRun; path: string; abs: string; onClose: () => void; returnFocus?: () => HTMLElement | null }) {
  const t = useT();
  const [change, setChange] = useState<FileChange>();
  const [data, setData] = useState<FileText>();
  const [view, setView] = useState<'change' | 'content'>('change');
  const name = path.replace(/\\/g, '/');
  const row = run.outputs?.find((o) => !o.count && o.path.replace(/\\/g, '/') === name);
  // Read again once it was taken back, or that undone.
  useEffect(() => {
    let live = true;
    hub.call<FileChange>('changes.file', { id: run.id, path }).then(
      (c) => live && setChange(c),
      (e: Error) => live && setChange({ none: true, note: e.message }),
    );
    void readFile(abs).then((d) => live && setData(d));
    return () => {
      live = false;
    };
  }, [run.id, path, abs, row?.restore]);
  const compared = !!change && !change.none;
  // (Deleted, or a new one that was taken back: there is no content to show or to open.)
  const gone = !!row && isGone(row);
  const changes = gone || view === 'change';
  const r = useRestore(run);
  const [error, setError] = useState<string>();
  const restored = t('這個檔案已還原，下面是當時的改動。', 'This file was restored; below is what had been changed.');
  const open = (reveal: boolean) => void hub.call('files.open', { path: abs, reveal }).then(() => setError(undefined), (e: Error) => setError(e.message));
  return (
    <Dialog
      title={name}
      className="file-window"
      size="xl"
      back="detail-back"
      onClose={onClose}
      returnFocus={returnFocus}
      foot={
        <>
          {row?.restore === 'can' && canRestore(run) && (
            <button type="button" className="btn danger" onClick={() => void r.takeBack(row)}>
              {t('還原', 'Restore')}
            </button>
          )}
          {!gone && (
            <>
              <button type="button" className="btn" onClick={() => open(true)}>
                {t('所在資料夾', 'Folder')}
              </button>
              <button type="button" className="btn" onClick={() => open(false)}>
                {t('開啟', 'Open')}
              </button>
            </>
          )}
        </>
      }
    >
      {/* 「取消還原」 is for all that went back together: offered here when that was this one file. */}
      {row?.restore === 'done' && row.undo && run.changes?.undo === 1 ? (
        <RestoreNote run={run} r={r} what={restored} />
      ) : (
        (row?.restore === 'done' || r.said) && (
          <div className="restore-note small" role="status">
            {row?.restore === 'done' && <span>{restored}</span>}
            {r.said && <span>{r.said}</span>}
          </div>
        )
      )}
      {error && <div className="note err">{error}</div>}
      {compared && (
        <div className="diff-head">
          {!gone && (
            <Seg
              label={t('顯示', 'Show')}
              value={view}
              onChange={setView}
              choices={[
                { value: 'change', label: t('變更', 'Changes') },
                { value: 'content', label: t('內容', 'Content') },
              ]}
            />
          )}
          {changes && <LineCount add={change.add} del={change.del} />}
        </div>
      )}
      {!change ? (
        <span className="muted small">{t('讀取中…', 'Reading…')}</span>
      ) : compared && changes ? (
        <>
          <p className="diff-note muted small">
            {run.worktree?.state === 'applied' ? t('和套用到你的專案之前比較。', 'Compared with your project before the copy was applied.') : t(`和這則訊息的工作流開始時比較，也就是 ${msgTime(run.createdAt)}。`, `Compared with when this message's workflow started, ${msgTime(run.createdAt)}.`)}
            {['running', 'paused', 'waiting_human'].includes(run.status) && t('工作流還在進行，這是到目前為止的改動。', ' The workflow is still running: these are the changes so far.')}
            {change.later && t('之後這個檔案又改過，這裡是當時的改動。', ' The file was changed again since: these are the changes of then.')}
          </p>
          <DiffLines change={change} name={name} />
        </>
      ) : (
        <>
          {change.none && <p className="diff-note muted small">{change.note}</p>}
          {!gone && (data ? <Content path={path} data={data} /> : <span className="muted small">{t('讀取中…', 'Reading…')}</span>)}
        </>
      )}
    </Dialog>
  );
}

/** The file is not there now: deleted, or a new one that was taken back with 還原. */
const isGone = (f: OutputFile) => f.status === (f.restore === 'done' ? 'added' : 'deleted');

/** `onDiff`: opens which lines changed (none when that is not known, or for a picture or a whole folder); `onRestore`: takes the change back. */
function Row({ f, onImage, onDiff, onRestore }: { f: OutputFile; onImage: (src: string) => void; onDiff?: () => void; onRestore?: () => void }) {
  const t = useT();
  const [preview, setPreview] = useState<FileText | null>(null);
  const isImg = !f.count && isImage(f.path);
  const gone = isGone(f);
  // Once it was taken back, or that undone, what was read before is not what is there: neither its text nor the picture.
  const back = f.restore === 'done';
  useEffect(() => setPreview(null), [back]);
  const src = isImg ? fileUrl(f.abs, back ? undefined : f.mtime) : '';
  const toggle = async () => {
    setPreview(preview ? null : await readFile(f.abs));
  };
  const label = f.status === 'added' ? t('新增', 'Added') : f.status === 'modified' ? t('修改', 'Modified') : t('刪除', 'Deleted');
  return (
    <div className="out-row">
      <div className="out-head">
        <span className={cx('out-status', f.status)}>{label}</span>
        {isImg && !gone ? (
          <button type="button" className="out-thumb-btn" onClick={() => onImage(src)} aria-label={t(`放大 ${f.path}`, `Enlarge ${f.path}`)}>
            <img className="out-thumb" src={src} alt="" />
          </button>
        ) : null}
        <span className={cx('out-path', gone && 'gone')}>
          {f.path.replace(/\\/g, '/')}
          {f.count ? <span className="muted"> {t(` · ${f.count.toLocaleString()} 個檔案`, ` · ${f.count.toLocaleString()} files`)}</span> : null}
        </span>
        <span className="muted tiny">{fileSize(f.size)}</span>
        {f.restore === 'done' && <span className="tiny">{t('已還原', 'Restored')}</span>}
        {(!gone || onDiff || onRestore) && (
          <span className="out-actions">
            {onDiff && (
              <button className="link" onClick={onDiff}>
                {t('看差異', 'View changes')}
              </button>
            )}
            {!gone && !isImg && !f.count && (
              <button className="link" onClick={toggle} aria-expanded={!!preview}>
                {preview ? t('收起', 'Hide') : t('預覽', 'Preview')}
              </button>
            )}
            {!gone && (
              <>
                <button className="link" onClick={() => hub.call('files.open', { path: f.abs })}>
                  {t('開啟', 'Open')}
                </button>
                <button className="link" onClick={() => hub.call('files.open', { path: f.abs, reveal: true })}>
                  {t('所在資料夾', 'Folder')}
                </button>
              </>
            )}
            {onRestore && (
              <button className="link" onClick={onRestore}>
                {t('還原', 'Restore')}
              </button>
            )}
          </span>
        )}
      </div>
      {preview && <Content path={f.path} data={preview} />}
    </div>
  );
}

/**
 * Files the agents created / changed / deleted in the working folder during this run: one quiet row under the result
 * ("檔案 · 修改 2"), a button that opens the list in place (Tab, Enter, Space).
 */
export function Outputs({ run, onImage }: { run: WorkflowRun; onImage: (src: string) => void }) {
  const t = useT();
  const [all, setAll] = useState(false);
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<OutputFile>();
  const head = useRef<HTMLButtonElement>(null);
  const compared = !!run.changes && !run.changes.why;
  const r = useRestore(run);
  const list = run.outputs ?? [];
  if (!list.length) return null;
  const shown = all ? list : list.slice(0, 12);
  const n = (status: OutputFile['status']) => list.filter((f) => f.status === status).reduce((sum, f) => sum + (f.count ?? 1), 0);
  const counts = { added: n('added'), modified: n('modified'), deleted: n('deleted') };
  // One cut off by Aivenue's closing has no marks yet: they come when 「全部還原」 is asked for.
  const back = canRestore(run) && (run.status === 'interrupted' || list.some((f) => f.restore === 'can'));
  return (
    <div className={cx('outputs', open && 'open')}>
      <button ref={head} type="button" className="outputs-head" aria-expanded={open} onClick={() => setOpen(!open)} title={t('這次產生或修改的檔案', 'Files created or changed in this run')}>
        <Ico i={open ? ChevronDown : ChevronRight} size={14} className="chev" />
        <span className="outputs-title">{t('檔案', 'Files')}</span>{' '}
        <span className="outputs-counts">
          {[counts.added && t(`新增 ${counts.added}`, `${counts.added} added`), counts.modified && t(`修改 ${counts.modified}`, `${counts.modified} modified`), counts.deleted && t(`刪除 ${counts.deleted}`, `${counts.deleted} deleted`)].filter(Boolean).join(' · ')}
        </span>
      </button>
      {open && (
        <div className="outputs-list">
          <div className="outputs-caption muted small">
            <span>{t('這次產生或修改的檔案', 'Files created or changed in this run')}</span>
            {back && (
              <button type="button" className="link" onClick={() => void r.takeBack()}>
                {t('全部還原', 'Restore all')}
              </button>
            )}
            {run.changes?.why && <div>{run.changes.why}</div>}
          </div>
          {shown.map((f) => (
            <Row key={`${f.status} ${f.path}`} f={f} onImage={onImage} onDiff={compared && !f.count && !isImage(f.path) ? () => setFile(f) : undefined} onRestore={back && f.restore === 'can' ? () => void r.takeBack(f) : undefined} />
          ))}
          {list.length > shown.length && (
            <button className="link" onClick={() => setAll(true)}>
              {t(`顯示全部 ${list.length} 個`, `Show all ${list.length}`)}
            </button>
          )}
        </div>
      )}
      <RestoreNote run={run} r={r} after={() => head.current?.focus()} />
      {file && <FileWindow run={run} path={file.path} abs={file.abs} onClose={() => setFile(undefined)} />}
      {run.outputsTruncated && <div className="muted tiny">{t('資料夾檔案太多，只比對了前 5 萬個檔案。', 'Folder too large; only the first 50,000 files were compared.')}</div>}
    </div>
  );
}
