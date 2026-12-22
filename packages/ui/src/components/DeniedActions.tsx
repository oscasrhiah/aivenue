import { useId, useState } from 'react';
import { Ban } from 'lucide-react';
import { Ico } from '../icons';
import type { DeniedAction, ProviderInfo, WorkflowRun } from '../../../core/src/types';
import { hub } from '../api';
import { goOn, pageNow } from '../App';
import { useT } from '../i18n';
import { providerName } from '../util';
import { Fold } from './Kit';

const KIND: Record<string, [string, string]> = {
  push: ['推送', 'Push'],
  pull_request: ['開 PR', 'Open a pull request'],
  merge: ['合併', 'Merge'],
  comment: ['留言', 'Comment'],
  issue: ['Issue', 'Issue'],
  release: ['發布版本', 'Publish a release'],
  deploy: ['部署', 'Deploy'],
};

/** What a denied action would have done: a fold button (its state said, Tab and Enter), the text under it. */
function DeniedDetails({ details }: { details: string }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className="denied-details">
      <Fold open={open} onToggle={() => setOpen(!open)} controls={id}>
        {t('要執行的內容', 'What it would do')}
      </Fold>
      {open && <pre id={id}>{details}</pre>}
    </div>
  );
}

/**
 * External actions not done in this run: the user denied them, or did not answer in time (each says which). Once it has
 * finished, each can be allowed after all: a follow-up in the same folder does it (that one action goes through without
 * asking again) and whatever was skipped.
 */
export function DeniedActions({ run, providers }: { run: WorkflowRun; providers: ProviderInfo[] }) {
  const t = useT();
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const list = run.deniedActions ?? [];
  if (!list.length) return null;
  const ended = !['running', 'paused', 'waiting_human'].includes(run.status);
  // All of them denied: the title says it. Otherwise each one says why it was not done.
  const mixed = list.some((d) => d.missed);
  const why = (d: DeniedAction) =>
    d.missed === 'unanswered'
      ? t('工作流結束前沒有等到你的回覆', 'You had not answered before the workflow ended')
      : d.missed === 'late'
        ? t('你允許時 agent 已經沒有在等，之後也沒有再要求', 'No agent waited any more when you allowed it, and none asked again')
        : t('你拒絕了', 'You denied it');
  const go = (d: DeniedAction) => {
    const from = pageNow();
    setBusy(d.id);
    setError(undefined);
    hub
      .call<string>('workflows.continueDenied', { id: run.id, deniedId: d.id })
      .then((newId) => goOn(from, newId))
      .catch((e) => setError((e as Error).message))
      .finally(() => setBusy(undefined));
  };
  return (
    <div className="denied-card">
      <div className="denied-head">
        <span className="denied-title">
          <Ico i={Ban} /> {mixed ? t(`沒有執行的對外動作 · ${list.length}`, `External actions not done · ${list.length}`) : t(`被你拒絕的對外動作 · ${list.length}`, `External actions you denied · ${list.length}`)}
        </span>
        <span className="muted small">{t('agent 沒有執行這些動作，也沒有改用其他方式繞過。', 'The agents did not do these, nor work around them.')}</span>
      </div>
      {list.map((d) => {
        const agent = run.agents[d.agentId];
        const kind = KIND[d.kind] ?? (/push/i.test(d.kind) ? KIND.push : /tag|release/i.test(d.kind) ? KIND.release : /pull|\bpr\b/i.test(d.kind) ? KIND.pull_request : ['對外動作', 'External action']);
        return (
          <div key={d.id} className="denied-item">
            <div className="denied-main">
              <div>
                <b>{t(kind[0], kind[1])}</b>{t('：', ': ')}<span className="mono">{d.target}</span>
              </div>
              <div className="muted small">
                {agent ? providerName(providers, agent.provider) : ''}
                {d.note ? ` · ${t('你的說明', 'Your note')}：${d.note}` : ''}
              </div>
              {mixed && <div className="small">{why(d)}</div>}
              <DeniedDetails details={d.details} />
            </div>
            {d.continuedIn ? (
              <a className="btn small" href={`#/run/${d.continuedIn}`}>
                {t('已允許，查看', 'Allowed, view')}
              </a>
            ) : (
              <button
                className="btn primary small"
                disabled={!ended || !!busy}
                title={ended ? t('開一個接續的對話：執行這個動作和因此略過的步驟，這個動作不會再問你一次', 'Start a follow-up that does this action (without asking again) and the steps skipped because of it') : t('等這段對話結束後才能繼續', 'Available once this conversation has finished')}
                onClick={() => go(d)}
              >
                {busy === d.id ? t('開始中…', 'Starting…') : t('改成允許並繼續', 'Allow and continue')}
              </button>
            )}
          </div>
        );
      })}
      {error && <div className="note err">{error}</div>}
    </div>
  );
}
