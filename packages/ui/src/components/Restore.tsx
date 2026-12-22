import { useEffect, useRef, useState } from 'react';
import type { OutputFile, RestorePlan, RestoreResult, WorkflowRun } from '../../../core/src/types';
import { hub } from '../api';
import { useT, type T } from '../i18n';
import { ask } from './Ask';

/** The changes of a message are in the folder and nobody works for it any more: they can be taken back. */
export const canRestore = (run: WorkflowRun) => !!run.changes && !run.changes.why && !['running', 'paused', 'waiting_human'].includes(run.status) && (!run.worktree || run.worktree.state === 'applied');

/** A few names, and how many more there are. */
const some = (t: T, list: string[], n = 5) => list.slice(0, n).join(t('、', ', ')) + (list.length > n ? t(` 等 ${list.length} 個`, ` and ${list.length - n} more`) : '');

/**
 * 「還原」 and 「取消還原」 for the files of a message. `takeBack`: one row of its list, or all of them; it asks first
 * about all of them, and about a file changed again since. `said`: what came of it, when something did not go as asked;
 * `done` counts the times files went back.
 */
export function useRestore(run: WorkflowRun) {
  const t = useT();
  // Not shown on the buttons: one that goes, or is disabled, while its question is open could not get the focus back.
  const busy = useRef(false);
  const [said, setSaid] = useState<string>();
  const [done, setDone] = useState(0);
  // An isolated copy's changes came into the folder when it was applied, not while its workflow ran.
  const [zh, en] = run.worktree ? ['套用到你的專案之前', 'before the copy was applied to your project'] : ['這則訊息的工作流開始時', "when this message's workflow started"];
  const doing = async (fn: () => Promise<RestoreResult | undefined>) => {
    if (busy.current) return undefined;
    busy.current = true;
    setSaid(undefined);
    try {
      const r = await fn();
      if (r?.cannot.length) setSaid(`${t('沒有動到：', 'Left alone: ')}${some(t, r.cannot.map((x) => t(`${x.path}（${x.why}）`, `${x.path} (${x.why})`)), 3)}`);
      return r;
    } catch (e) {
      setSaid((e as Error).message);
      return undefined;
    } finally {
      busy.current = false;
    }
  };
  const takeBack = (f?: OutputFile) =>
    doing(async () => {
      const row = f && { path: f.path, status: f.status, count: f.count };
      const plan = await hub.call<RestorePlan>('changes.plan', { id: run.id, row });
      if (!plan.files) {
        if (!plan.cannot.length) setSaid(t(`已經是${zh}的樣子了。`, `Already as it was ${en}.`));
        // (Rows whose files somebody had put back by hand are marked.)
        return plan.cannot.length ? { files: 0, cannot: plan.cannot } : hub.call<RestoreResult>('workflows.restore', { id: run.id, row });
      }
      const many = !f || !!f.count;
      if (many || plan.later.length || plan.unsure || plan.other || plan.goes) {
        const name = f?.path.replace(/\\/g, '/');
        const detail = [
          many ? t('新增的檔案會移除，改過和刪除的會回來。', 'New files are removed; changed and deleted ones come back.') + (run.worktree ? '' : t('工作流進行中你自己改的也算在內。', ' What you changed yourself while the workflow ran is among them.')) : '',
          plan.later.length ? (many ? t(`其中 ${plan.later.length} 個之後又改過，也會蓋掉：${some(t, plan.later, 10)}。`, `${plan.later.length} of them changed again since and are overwritten too: ${some(t, plan.later, 10)}.`) : t('這個檔案之後又改過，也會蓋掉。', 'The file changed again since; that is overwritten too.')) : '',
          plan.unsure ? t('這個工作流是中斷的，不確定這些檔案之後有沒有再改過。', 'This workflow was cut off, so it is not known whether the files changed again since.') : '',
          plan.other ? t(`同一段時間「${plan.other}」也在這個資料夾工作，它改的內容分不開，會一起還原。`, `"${plan.other}" worked in this folder in the same span; what it changed cannot be told apart and goes back too.`) : '',
          plan.goes ? t(`上次還原 ${some(t, plan.goes)} 時留下的內容會刪掉，之後拿不回來。`, `What was kept when ${some(t, plan.goes)} went back the last time is deleted: you cannot get it back.`) : '',
          plan.cannot.length ? t(`${plan.cannot.length} 個拿不回原樣，不會動：${some(t, plan.cannot.map((x) => x.path))}。`, `${plan.cannot.length} cannot be brought back exactly and are left alone: ${some(t, plan.cannot.map((x) => x.path))}.`) : '',
          t('現在的內容會先留一份，之後可以「取消還原」。', 'What is there now is kept first: you can undo this.'),
        ].filter(Boolean);
        const yes = await ask(many ? t(`把 ${plan.files.toLocaleString()} 個檔案還原成${zh}的樣子？`, `Bring ${plan.files.toLocaleString()} file(s) back to how they were ${en}?`) : t(`把「${name}」還原成${zh}的樣子？`, `Bring "${name}" back to how it was ${en}?`), { detail: detail.join('\n'), ok: t('還原', 'Restore'), danger: true });
        if (!yes) return undefined;
      }
      const r = await hub.call<RestoreResult>('workflows.restore', { id: run.id, row, anyway: [...plan.later, ...(plan.goes ?? [])] });
      // Changed while the question was open: nothing was done.
      if (r.later) throw new Error(t(`沒有還原：${some(t, r.later)} 剛剛又改過，請再按一次。`, `Nothing was brought back: ${some(t, r.later)} changed just now. Try again.`));
      if (r.files) setDone((n) => n + 1);
      return r;
    });
  const undo = () => doing(() => hub.call<RestoreResult>('workflows.undoRestore', { id: run.id }));
  return { said, done, takeBack, undo };
}

/**
 * After 「還原」: how many files went back in all (or `what`) and 「取消還原」 for them; and what was left alone.
 * The button takes the focus when what was pressed is gone; `after`: called once it is gone itself.
 */
export function RestoreNote({ run, r, what, after }: { run: WorkflowRun; r: ReturnType<typeof useRestore>; what?: string; after?: () => void }) {
  const t = useT();
  const button = useRef<HTMLButtonElement>(null);
  const seen = useRef(0);
  const undo = canRestore(run) ? run.changes?.undo : undefined;
  useEffect(() => {
    // (Each time the run comes anew: the row that was pressed goes only then.)
    if (!undo || r.done === seen.current || document.activeElement !== document.body) return;
    seen.current = r.done;
    button.current?.focus();
  }, [run.changes, r.done]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!undo && !r.said) return null;
  return (
    <div className="restore-note small" role="status">
      {undo ? (
        <span>
          {what ?? t(`已還原 ${undo.toLocaleString()} 個檔案。`, `${undo.toLocaleString()} file(s) restored.`)}{' '}
          <button ref={button} type="button" className="link" onClick={() => void r.undo().then((x) => x?.files && after?.())}>
            {t('取消還原', 'Undo')}
          </button>
        </span>
      ) : null}
      {r.said && <span>{r.said}</span>}
    </div>
  );
}
