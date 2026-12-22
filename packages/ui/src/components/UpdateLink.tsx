import type { LucideIcon } from 'lucide-react';
import { useUpdate } from '../api';
import { useT } from '../i18n';
import { Ico } from '../icons';

/** A newer Aivenue is out: one quiet line that opens the release page in the browser. Nothing while there is none. */
export function UpdateLink({ className, icon }: { className?: string; icon?: LucideIcon }) {
  const t = useT();
  const u = useUpdate();
  if (!u) return null;
  return (
    <a className={className} href={u.url} target="_blank" rel="noopener noreferrer" title={t('在瀏覽器開啟下載頁', 'Open the download page in the browser')}>
      {icon && <Ico i={icon} className="side-icon" />} {u.rebuilt ? t(`有較新的 ${u.version}`, `Newer ${u.version} available`) : t(`有新版本 ${u.version}`, `New version ${u.version}`)}
    </a>
  );
}
