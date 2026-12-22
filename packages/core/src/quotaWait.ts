import { L } from './i18n';
import type { AgentRunInfo, HumanDecision, ProviderUsage, QuotaReading, WorkflowRun } from './types';

/**
 * Going on by itself after a quota reset: which reset counts, and the options of the questions that offer it. Also an
 * account's reading as a workflow keeps it. The waiting itself is the orchestrator's (untilReset, checkResets).
 */

type QuotaWindow = NonNullable<ProviderUsage['official']>['windows'][number];
type Options = HumanDecision['options'];

/** A reset's time as the page writes times: "23:20", "12/28 09:00" on another day. */
export function resetTime(at: number, now = Date.now()): string {
  const d = new Date(at);
  const n = new Date(now);
  const two = (x: number) => String(x).padStart(2, '0');
  const day = d.toDateString() === n.toDateString() ? '' : `${d.getFullYear() === n.getFullYear() ? '' : `${d.getFullYear()}/`}${d.getMonth() + 1}/${d.getDate()} `;
  return `${day}${two(d.getHours())}:${two(d.getMinutes())}`;
}

/**
 * A reset in the texts of a question: written here for the record, and by the page for the user, who may be in another time
 * zone or read it the next day (msgTime). `{milliseconds}` stands for it until then.
 */
export const mark = (at: number) => `{${at}}`;
export const withTimes = (text: string, time: (at: number) => string = resetTime) => text.replace(/\{(\d{13})\}/g, (_, at) => time(Number(at)));

/** A question whose texts were given with marks: they are written out, and kept as they were (`timed`) where there is a time in them. */
export function timed(d: HumanDecision): HumanDecision {
  const kept = (text: string) => (withTimes(text) === text ? {} : { timed: text });
  return { ...d, message: withTimes(d.message), ...kept(d.message), options: d.options.map((o) => ({ ...o, label: withTimes(o.label), ...kept(o.label) })) };
}

/** When the quota resets that a workflow waits for, after which it goes on by itself. Undefined: it does not wait for one, or some agent works meanwhile. */
export const resetsAt = (run: Pick<WorkflowRun, 'status' | 'pending' | 'agents'>): number | undefined => (run.status === 'running' && run.pending?.auto && !Object.values(run.agents).some((a) => a.status === 'running') ? run.pending.auto.at : undefined);

/**
 * The account whose reset holds up a whole workflow, as it is saved with it: a main agent waits for that, and nothing else
 * of the workflow starts before then. Undefined where only a sub-agent waits: the agent that started it works. Nor is a
 * ruling on a dispute waited for once Aivenue was started again: the work goes on from the review.
 */
export function heldBy(run: Pick<WorkflowRun, 'resets' | 'agents'>): { account: string; at: number; info: AgentRunInfo } | undefined {
  for (const [account, { at, agentId }] of Object.entries(run.resets ?? {})) {
    const info = run.agents[agentId ?? ''];
    if (info && info.role !== 'adjudicator') return { account, at, info };
  }
  return undefined;
}

/** When an agent's turn began, for how long it worked by `at`: later by the time it stood still for that. */
export const workedFrom = (a: Pick<AgentRunInfo, 'startedAt' | 'idle'>, at = Date.now()): number | undefined => a.startedAt && a.startedAt + (a.idle?.ms ?? 0) + (a.idle?.since ? Math.max(0, at - a.idle.since) : 0);

/** When all of these windows have reset. Not known when one of them has no time (nor when there are none). */
export const lastReset = (windows: Pick<QuotaWindow, 'resetsAt'>[]): number | undefined => (windows.length && windows.every((w) => w.resetsAt) ? Math.max(...windows.map((w) => w.resetsAt!)) : undefined);

/** Model families as a window's name has them: Claude's weekly one for Opus, Antigravity's pools. */
const FAMILY = /\b(?:opus|sonnet|haiku|fable|pro|flash|claude|gpt)\b/gi;

/** The windows that stop an agent on this model: used up, not reset since they were read, and not only other models'. */
export function usedUp(windows: QuotaWindow[], model?: string, now = Date.now()): QuotaWindow[] {
  return windows.filter((w) => {
    if (Math.round(w.usedPercent) < 100 || (w.resetsAt && w.resetsAt <= now)) return false;
    const families = w.label?.match(FAMILY);
    return !families || !model || families.some((f) => model.toLowerCase().includes(f.toLowerCase()));
  });
}

/** One more option: to wait for the reset. After trying again and the other accounts, so never the first one, which is drawn as the default. */
export function withWait(options: Options, at: number): Options {
  const i = options.map((o) => o.id === 'retry' || o.id.startsWith('switch:')).lastIndexOf(true) + 1;
  return [...options.slice(0, i), { id: 'wait', label: L(`等到 ${mark(at)} 重置後繼續`, `Go on after the reset at ${mark(at)}`) }, ...options.slice(i)];
}

/** The options once that was chosen: trying now, then the question's others as they were. */
export const whileWaiting = (options: Options): Options => [{ id: 'retry', label: L('現在就試一次', 'Try now') }, ...options.filter((o) => o.id !== 'retry')];

/** An account's official reading as a workflow keeps it. null: there is none. */
export const readingOf = (u: ProviderUsage | undefined): QuotaReading | null =>
  u?.official?.windows.length ? { at: u.official.updatedAt, windows: u.official.windows.map(({ minutes, label, usedPercent, resetsAt }) => ({ minutes, label, usedPercent, resetsAt })) } : null;
