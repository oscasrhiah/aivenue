import type { ReactNode } from 'react';
import { Folder } from 'lucide-react';
import type { WorkflowSummary } from '../../../core/src/types';
import { hub } from '../api';
import { useT } from '../i18n';
import { Ico } from '../icons';

/** A record that cannot be read: which one (`children`), and the folder its files are in. Aivenue leaves them as they are. */
export function DamagedRecord({ w, children }: { w: WorkflowSummary; children: ReactNode }) {
  const t = useT();
  return (
    <div className="note warn" role="status">
      {children}
      {t('檔案沒有更動，還在這個資料夾：', ' Its files are unchanged, in this folder:')}
      <code className="damaged-path">{w.damaged}</code>
      <button type="button" className="btn small" onClick={() => void hub.call('host.openPath', { path: w.damaged }).catch(() => undefined)}>
        <Ico i={Folder} size={14} /> {t('開啟資料夾', 'Open folder')}
      </button>
    </div>
  );
}
