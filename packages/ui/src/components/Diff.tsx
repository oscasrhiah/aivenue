import { useEffect, useMemo, useState } from 'react';
import type { ChangedFile, FileChange, WorkflowRun } from '../../../core/src/types';
import { hub } from '../api';
import { diffRows } from '../diffRows';
import { useT, type T } from '../i18n';
import { cx } from '../util';
import { Dialog, Fold, ShowAll } from './Kit';

/** How a file changed, in a word. */
export const changeWord = (t: T, s: ChangedFile['status']) => ({ added: t('新增', 'Added'), modified: t('修改', 'Modified'), deleted: t('刪除', 'Deleted'), renamed: t('改名', 'Renamed') })[s];

/** Lines each way: +12 −3 (nothing for a picture, or where only the line ends changed). */
export function LineCount({ add, del }: { add?: number; del?: number }) {
  if (!add && !del) return null;
  return (
    <span className="diff-count num">
      {!!add && <span className="add">+{add.toLocaleString()}</span>} {!!del && <span className="del">−{del.toLocaleString()}</span>}
    </span>
  );
}

/**
 * The changed lines of a file: each with its number and a + or − (never told apart by colour alone), in a box of their
 * own that scrolls (also with the arrow keys), so a long line widens neither the page nor the window. `name`: the file.
 */
export function DiffLines({ change, name }: { change: FileChange; name: string }) {
  const t = useT();
  const rows = useMemo(() => (change.diff ? diffRows(change.diff) : []), [change.diff]);
  return (
    <>
      {change.note && <p className="diff-note muted small">{change.note}</p>}
      {rows.length > 0 && (
        <div className="diff" role="region" tabIndex={0} aria-label={t(`${name} 改動的行`, `Changed lines of ${name}`)}>
          <div className="diff-rows">
            {rows.map((r, i) =>
              r.kind === 'gap' || r.kind === 'noeol' ? (
                <div key={i} className="diff-row apart">
                  {r.kind === 'gap' ? '⋯' : t('檔案結尾沒有換行', 'No line end at the end of the file')}
                </div>
              ) : (
                <div key={i} className={cx('diff-row', r.kind)}>
                  <span className="diff-at">
                    <span className="diff-n">{r.n}</span>
                    <span className="diff-sign">{r.kind === 'add' ? '+' : r.kind === 'del' ? '−' : ' '}</span>
                  </span>
                  <span className="diff-text">{r.text}</span>
                </div>
              ),
            )}
          </div>
        </div>
      )}
    </>
  );
}

/** A file's changed lines, read when it is opened. */
function Loaded({ load, name }: { load: () => Promise<FileChange>; name: string }) {
  const t = useT();
  const [change, setChange] = useState<FileChange>();
  useEffect(() => {
    let live = true;
    load().then(
      (c) => live && setChange(c),
      (e: Error) => live && setChange({ note: e.message }),
    );
    return () => {
      live = false;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return change ? <DiffLines change={change} name={name} /> : <span className="muted small">{t('讀取中…', 'Reading…')}</span>;
}

/** With this many files or fewer their lines are open from the start. */
const OPEN_UP_TO = 3;

/** What an isolated copy would bring into the project: its files, each opening to its changed lines. */
export function CopyChanges({ run, onClose }: { run: WorkflowRun; onClose: () => void }) {
  const t = useT();
  const [files, setFiles] = useState<ChangedFile[]>();
  const [error, setError] = useState<string>();
  // Those turned from how they start (open when there are few files, else closed).
  const [turned, setTurned] = useState<Set<string>>(new Set());
  useEffect(() => {
    let live = true;
    hub.call<ChangedFile[]>('changes.copy', { id: run.id }).then(
      (list) => live && setFiles(list),
      (e: Error) => live && setError(e.message),
    );
    return () => {
      live = false;
    };
  }, [run.id]);
  const sum = (k: 'add' | 'del') => (files ?? []).reduce((n, f) => n + (f[k] ?? 0), 0);
  return (
    <Dialog title={t('隔離副本的變更', 'Changes in the isolated copy')} size="xl" onClose={onClose}>
      <p className="diff-note muted small">{t('和隔離副本建立時比較。按「套用到我的專案」會把這些改動放進你的專案。', 'Compared with the copy as it was made. "Apply to my project" brings these changes into your project.')}</p>
      {error && <div className="note err">{error}</div>}
      {!files && !error && <span className="muted small">{t('讀取中…', 'Reading…')}</span>}
      {files && !files.length && <p className="small">{t('沒有任何改動。', 'Nothing changed.')}</p>}
      {files && files.length > 0 && (
        <>
          <div className="diff-total small">
            {t(`${files.length.toLocaleString()} 個檔案`, `${files.length.toLocaleString()} file(s)`)} <LineCount add={sum('add')} del={sum('del')} />
          </div>
          <div className="diff-files">
            <ShowAll list={files} limit={100}>
              {(shown) =>
                shown.map((f) => {
                  const open = (files.length <= OPEN_UP_TO) !== turned.has(f.path);
                  return (
                    <div key={f.path} className="diff-file">
                      <Fold
                        open={open}
                        onToggle={() =>
                          setTurned((s) => {
                            const next = new Set(s);
                            if (!next.delete(f.path)) next.add(f.path);
                            return next;
                          })
                        }
                      >
                        <span className={cx('out-status', f.status)}>{changeWord(t, f.status)}</span>
                        <span className="diff-path mono">{f.path}</span>
                        <LineCount add={f.add} del={f.del} />
                      </Fold>
                      {f.from && <p className="diff-note muted small">{t(`原本叫 ${f.from}`, `It was called ${f.from}`)}</p>}
                      {open && <Loaded name={f.path} load={() => hub.call<FileChange>('changes.copyFile', { id: run.id, path: f.path, from: f.from })} />}
                    </div>
                  );
                })
              }
            </ShowAll>
          </div>
        </>
      )}
    </Dialog>
  );
}
