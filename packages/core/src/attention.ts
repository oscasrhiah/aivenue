import { L } from './i18n';
import { heldBy } from './quotaWait';
import type { AppSettings, Notice, WorkflowRun } from './types';

/*
 * What Aivenue says outside its page: a system notification of the app, a message in VS Code, a mark in the chat list,
 * the question before the app closes. One rule for both shells and the page; they only decide how to show it, and
 * whether the user sees it anyway.
 */

type Kind = Notice['kind'];

/**
 * What there is to tell about a workflow as it is now, each thing under an id of its own: the question or decision and
 * the approvals that wait for the user, the agents that went silent, its end. Not in it: what waits for nobody (an
 * approval the agent gave up on; a decision Aivenue takes itself, after a quota reset), a workflow the user stopped, a
 * dry run.
 */
export function newsIn(run: WorkflowRun): Map<string, Kind> {
  const out = new Map<string, Kind>();
  if (run.config.dryRun) return out;
  if (run.status === 'completed' || run.status === 'incomplete' || run.status === 'failed') return out.set('end', run.status);
  if (run.pending && !run.pending.auto) out.set(run.pending.id, run.pending.question ? 'question' : 'decision');
  for (const a of run.approvals ?? []) if (!a.abandoned) out.set(a.id, 'approval');
  // (Read for every saved run as the hub starts: an odd old one must not keep it from starting.)
  for (const a of Object.values(run.agents ?? {})) if (a.stalledAt && a.status === 'running') out.set(`${a.id} ${a.stalledAt}`, 'stalled');
  return out;
}

/** What happened between two states of a workflow (newsIn): each kind once, however many of it came at one moment. */
export const happened = (before: Map<string, Kind> | undefined, now: Map<string, Kind>): Kind[] => [...new Set([...now].filter(([id]) => !before?.has(id)).map(([, kind]) => kind))];

/** In the words of the page (util.ts waitWord, wfStatus); silent: after STALL_MS (orchestrator.ts). */
const wordsFor = (kind: Kind): string =>
  ({
    question: L('等你回答', 'Waiting for your answer'),
    approval: L('等你核准', 'Waiting for your approval'),
    decision: L('等你決定', 'Waiting for your decision'),
    stalled: L('10 分鐘沒有動靜', 'No activity for 10 minutes'),
    completed: L('已完成', 'Completed'),
    incomplete: L('未完成', 'Incomplete'),
    failed: L('失敗', 'Failed'),
  })[kind];

/**
 * Follows workflows as they change: given one, what happened to it since it was last given. A run object changes in
 * place, so what it was is kept here. The ones there at the start are taken as they are: a restart tells nothing again.
 */
export function noticer(runs: Map<string, WorkflowRun>): (run: WorkflowRun) => Notice[] {
  const seen = new Map([...runs.values()].map((r) => [r.id, newsIn(r)]));
  return (run) => {
    const now = newsIn(run);
    const kinds = happened(seen.get(run.id), now);
    seen.set(run.id, now);
    if (!kinds.length) return [];
    // A conversation has the title of its first message, as in the chat list.
    const threadId = run.config.threadId ?? run.id;
    const first = [...runs.values()].filter((r) => (r.config.threadId ?? r.id) === threadId).sort((a, b) => a.createdAt - b.createdAt)[0] ?? run;
    return kinds.map((kind) => ({ id: run.id, threadId, title: first.config.title, kind, text: wordsFor(kind) }));
  };
}

/** Whether the setting (Settings → 一般 → 通知) lets a notice leave the page. Silent agents count as something for the user to look at. */
export const mayNotify = (setting: AppSettings['notify'], kind: Kind): boolean => setting !== 'off' && !(setting === 'waiting' && ['completed', 'incomplete', 'failed'].includes(kind));

/** Working while nobody has to do anything: running, or waiting for a quota reset by itself. Not one that waits for the user's approval. */
const atWork = (run: WorkflowRun) => !!run.pending?.auto || (run.status === 'running' && !run.approvals?.some((a) => !a.abandoned));

/** What the app asks before its window closes: how many workflows are at work, and what becomes of them. Undefined: none is. */
export function closeQuestion(runs: Iterable<WorkflowRun>, autoResume: boolean): { message: string; detail: string; buttons: [close: string, cancel: string] } | undefined {
  const busy = [...runs].filter(atWork);
  const n = busy.length;
  if (!n) return undefined;
  return {
    message: L(`還有 ${n} 個工作流在執行`, n === 1 ? '1 workflow is still running' : `${n} workflows are still running`),
    detail: autoResume
      ? L('關閉後會停下來。一天內再開啟 Aivenue 時會自己接續；沒有接續的，在對話裡按「接續」。', 'Closing stops the work. Opened again within a day, Aivenue resumes it by itself; if it does not, press Resume in the chat.') +
        (busy.some(heldBy) ? L('等額度重置的不限一天：再開啟時接著等，時間到了就自己繼續。', ' What waits for a quota reset goes on at any time: it waits on, and continues by itself once the quota has reset.') : '')
      : L('關閉後會停下來。下次開啟 Aivenue 時，在對話裡按「接續」才會繼續。', 'Closing stops the work. To go on after opening Aivenue again, press Resume in the chat.'),
    buttons: [L('關閉', 'Close'), L('取消', 'Cancel')],
  };
}
