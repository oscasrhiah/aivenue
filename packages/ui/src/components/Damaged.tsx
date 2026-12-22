import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Folder, RefreshCw } from 'lucide-react';
import type { WorkflowRun, WorkflowSummary } from '../../../core/src/types';
import { hub } from '../api';
import { useT } from '../i18n';
import { Ico } from '../icons';
import { clock } from '../util';

/**
 * A record that cannot be read: which one (`children`), and the folder its files are in. Aivenue leaves them as they are.
 * 「再讀一次」 asks for it anew; once it can be read, the hub sends it, and this note goes.
 */
export function DamagedRecord({ w, children }: { w: WorkflowSummary; children: ReactNode }) {
  const t = useT();
  const [failed, setFailed] = useState<number>();
  const asked = useRef(false);
  const again = async () => {
    asked.current = true;
    if (await hub.call<WorkflowRun | null>('workflows.get', { id: w.id }).catch(() => null)) return;
    asked.current = false;
    setFailed(Date.now());
  };
  // The button that was pressed goes with the note: the focus goes to the title of the chat shown instead.
  useEffect(
    () => () => {
      if (asked.current && document.activeElement === document.body) document.querySelector<HTMLElement>('.title-text')?.focus();
    },
    [],
  );
  return (
    <div className="note warn" role="status">
      {children}
      {t('檔案沒有更動，還在這個資料夾：', ' Its files are unchanged, in this folder:')}
      <code className="damaged-path">{w.damaged}</code>
      <button type="button" className="btn small" onClick={() => void hub.call('host.openPath', { path: w.damaged }).catch(() => undefined)}>
        <Ico i={Folder} size={14} /> {t('開啟資料夾', 'Open folder')}
      </button>{' '}
      <button type="button" className="btn small" onClick={() => void again()}>
        <Ico i={RefreshCw} size={14} /> {t('再讀一次', 'Read again')}
      </button>
      {failed && <div>{t(`${clock(failed)} 再讀過，還是讀不出來。`, `Read again at ${clock(failed)}: still not readable.`)}</div>}
    </div>
  );
}
