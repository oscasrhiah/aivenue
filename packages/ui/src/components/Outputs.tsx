import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { Ico } from '../icons';
import type { OutputFile, WorkflowRun } from '../../../core/src/types';
import { fileUrl, hub } from '../api';
import { useT } from '../i18n';
import { cx } from '../util';
import { Window } from './DetailWindows';
import { Markdown } from './Markdown';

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

/** One file in a window of its own (the work panel's rows): its content, to open it, to find it in its folder. */
export function FileWindow({ path, abs, onClose }: { path: string; abs: string; onClose: () => void }) {
  const t = useT();
  const [data, setData] = useState<FileText>();
  useEffect(() => void readFile(abs).then(setData), [abs]);
  return (
    <Window
      title={path.replace(/\\/g, '/')}
      onClose={onClose}
      foot={
        <>
          <button type="button" className="btn" onClick={() => void hub.call('files.open', { path: abs, reveal: true }).catch((e) => setData({ error: (e as Error).message }))}>
            {t('所在資料夾', 'Folder')}
          </button>
          <button type="button" className="btn" onClick={() => void hub.call('files.open', { path: abs }).catch((e) => setData({ error: (e as Error).message }))}>
            {t('開啟', 'Open')}
          </button>
        </>
      }
    >
      {data ? <Content path={path} data={data} /> : <span className="muted small">{t('讀取中…', 'Reading…')}</span>}
    </Window>
  );
}

function Row({ f, onImage }: { f: OutputFile; onImage: (src: string) => void }) {
  const t = useT();
  const [preview, setPreview] = useState<FileText | null>(null);
  const isImg = !f.count && isImage(f.path);
  const gone = f.status === 'deleted';
  const toggle = async () => {
    setPreview(preview ? null : await readFile(f.abs));
  };
  const label = f.status === 'added' ? t('新增', 'Added') : f.status === 'modified' ? t('修改', 'Modified') : t('刪除', 'Deleted');
  return (
    <div className="out-row">
      <div className="out-head">
        <span className={cx('out-status', f.status)}>{label}</span>
        {isImg && !gone ? (
          <button type="button" className="out-thumb-btn" onClick={() => onImage(fileUrl(f.abs, f.mtime))} aria-label={t(`放大 ${f.path}`, `Enlarge ${f.path}`)}>
            <img className="out-thumb" src={fileUrl(f.abs, f.mtime)} alt="" />
          </button>
        ) : null}
        <span className={cx('out-path', gone && 'gone')}>
          {f.path.replace(/\\/g, '/')}
          {f.count ? <span className="muted"> {t(` · ${f.count.toLocaleString()} 個檔案`, ` · ${f.count.toLocaleString()} files`)}</span> : null}
        </span>
        <span className="muted tiny">{fileSize(f.size)}</span>
        {!gone && (
          <span className="out-actions">
            {!isImg && !f.count && (
              <button className="link" onClick={toggle} aria-expanded={!!preview}>
                {preview ? t('收起', 'Hide') : t('預覽', 'Preview')}
              </button>
            )}
            <button className="link" onClick={() => hub.call('files.open', { path: f.abs })}>
              {t('開啟', 'Open')}
            </button>
            <button className="link" onClick={() => hub.call('files.open', { path: f.abs, reveal: true })}>
              {t('所在資料夾', 'Folder')}
            </button>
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
  const list = run.outputs ?? [];
  if (!list.length) return null;
  const shown = all ? list : list.slice(0, 12);
  const n = (status: OutputFile['status']) => list.filter((f) => f.status === status).reduce((sum, f) => sum + (f.count ?? 1), 0);
  const counts = { added: n('added'), modified: n('modified'), deleted: n('deleted') };
  return (
    <div className={cx('outputs', open && 'open')}>
      <button type="button" className="outputs-head" aria-expanded={open} onClick={() => setOpen(!open)} title={t('這次產生或修改的檔案', 'Files created or changed in this run')}>
        <Ico i={open ? ChevronDown : ChevronRight} size={14} className="chev" />
        <span className="outputs-title">{t('檔案', 'Files')}</span>{' '}
        <span className="outputs-counts">
          {[counts.added && t(`新增 ${counts.added}`, `${counts.added} added`), counts.modified && t(`修改 ${counts.modified}`, `${counts.modified} modified`), counts.deleted && t(`刪除 ${counts.deleted}`, `${counts.deleted} deleted`)].filter(Boolean).join(' · ')}
        </span>
      </button>
      {open && (
        <div className="outputs-list">
          <div className="outputs-caption muted small">{t('這次產生或修改的檔案', 'Files created or changed in this run')}</div>
          {shown.map((f) => (
            <Row key={f.path} f={f} onImage={onImage} />
          ))}
          {list.length > shown.length && (
            <button className="link" onClick={() => setAll(true)}>
              {t(`顯示全部 ${list.length} 個`, `Show all ${list.length}`)}
            </button>
          )}
        </div>
      )}
      {run.outputsTruncated && <div className="muted tiny">{t('資料夾檔案太多，只比對了前 5 萬個檔案。', 'Folder too large; only the first 50,000 files were compared.')}</div>}
    </div>
  );
}
