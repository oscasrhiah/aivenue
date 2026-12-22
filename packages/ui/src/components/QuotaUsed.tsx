import type { ProviderInfo, WorkflowRun } from '../../../core/src/types';
import { useT } from '../i18n';
import { quotaUsed } from '../quota';
import { Hint } from './Kit';

/** What a workflow that is over used of its accounts' quotas: a quiet line per account, the rest behind 「說明」. */
export function QuotaUsed({ run, providers }: { run: WorkflowRun; providers: ProviderInfo[] }) {
  const t = useT();
  const rows = quotaUsed(t, providers, run);
  if (!rows.length) return null;
  return (
    <div className="quota-used muted small">
      {rows.map((r) => (
        <Hint key={r.id} text={t(`${r.line}。${r.more}`, `${r.line}. ${r.more}`)} />
      ))}
    </div>
  );
}
