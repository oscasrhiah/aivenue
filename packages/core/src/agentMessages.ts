import type { AgentRunInfo, WorkflowRun } from './types';
import { agentLabel, agentResult, oneLine } from './context';

/**
 * What agents may know of and say to each other while they work: the list of agents (`list_agents`).
 * Text is English because it goes to the models.
 */

/** Ended agents the list names; earlier ones are only counted. */
const ENDED_SHOWN = 20;

const live = (a: AgentRunInfo) => a.status === 'running' || a.status === 'queued' || a.status === 'paused';

/** "40 s", "12 min", "2 h 5 min". */
const span = (ms: number) => {
  const min = Math.floor(ms / 60000);
  return min < 1 ? `${Math.max(0, Math.round(ms / 1000))} s` : min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
};

/** What a working agent is doing now, from what Aivenue sees of it (not its own word). */
function doingNow(run: WorkflowRun, a: AgentRunInfo, at: number): string {
  if (a.status === 'paused') return 'paused';
  if (a.status === 'queued' || !a.startedAt) return 'about to start';
  const step = a.role === 'executor' ? run.steps.find((s) => s.status === 'in_progress') : undefined;
  return [
    `working for ${span(at - a.startedAt)}`,
    step ? `on plan step ${step.id} of ${run.steps.length} (${oneLine(step.title, 80)})` : '',
    a.waiting ? oneLine(a.waiting, 160) : a.activity ? `now: ${oneLine(a.activity, 160)}` : a.lastEventAt ? `last action ${span(at - a.lastEventAt)} ago` : '',
  ]
    .filter(Boolean)
    .join('; ');
}

/** `list_agents`: every agent of the workflow, who it is, who started it and what it is doing now; working ones first. */
export function agentsList(run: WorkflowRun, selfId: string, at: number): string {
  const all = Object.values(run.agents).filter((a) => a.role !== 'test' && a.role !== 'compactor');
  const line = (a: AgentRunInfo) => {
    const what = a.parentId ? ` "${oneLine(a.title ?? a.task, 80)}", started by ${a.parentId === selfId ? 'you' : a.parentId}` : '';
    const state = a.id === selfId ? 'you' : live(a) ? doingNow(run, a, at) : `${a.status}${a.endedAt ? ` ${span(at - a.endedAt)} ago` : ''}: ${oneLine(agentResult(run, a), 160) || '(no result)'}`;
    return `- ${agentLabel(a)}${what}: ${state}`;
  };
  const working = all.filter(live).sort((a, b) => (a.startedAt ?? at) - (b.startedAt ?? at));
  const ended = all.filter((a) => !live(a)).sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
  return [
    `WORKING NOW:\n${working.map(line).join('\n')}`,
    ended.length ? `ENDED (newest first):\n${ended.slice(0, ENDED_SHOWN).map(line).join('\n')}${ended.length > ENDED_SHOWN ? `\n- (${ended.length - ENDED_SHOWN} earlier)` : ''}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}
