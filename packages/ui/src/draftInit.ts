import { settingsOf, withFlowOf, type Setup } from '../../core/src/flowMode';
import type { WorkflowConfig } from '../../core/src/types';

/**
 * Where a new conversation's settings come from when the page opens: the saved draft, or the default only when the
 * saved settings were read successfully and hold no draft. A failed read (e.g. the connection dropped while loading)
 * is not "nothing saved": it reports the failure and waits for a retry (the user's, or a reconnect), so the default
 * never replaces a saved draft that the next edit would then overwrite.
 *
 * Kept free of React so the order of events can be tested (scripts/test-workflow.mjs).
 */
export interface DraftInit<D> {
  /** The providers and host are known: read the saved settings. */
  start(): Promise<void>;
  /** Read again (the retry button, or the connection came back). Does nothing once a draft was set. */
  retry(): Promise<void>;
  /** The saved settings arrived another way (pushed, or loaded by another part of the page). */
  saved(draft: D | undefined): void;
  readonly done: boolean;
}

export function draftInit<D>(o: {
  read: () => Promise<unknown>;
  makeDefault: () => D;
  set: (draft: D, from: 'saved' | 'default') => void;
  /** The read failed: `why` to show; null when a new attempt starts (clear the message). */
  fail: (why: string | null) => void;
}): DraftInit<D> {
  let done = false;
  let ready = false;
  let attempt = 0;
  const adopt = (d: D, from: 'saved' | 'default') => {
    if (done) return;
    done = true;
    o.fail(null);
    o.set(d, from);
  };
  const read = async () => {
    if (done || !ready) return;
    const mine = ++attempt;
    o.fail(null);
    try {
      const s = await o.read();
      // Only the newest attempt decides, success or failure: an older read answering late (e.g. from before a
      // reconnect) must not set the default while the newer one may still bring the saved draft.
      if (mine !== attempt) return;
      if (!s || typeof s !== 'object') throw new Error('the settings could not be read');
      const d = (s as { draft?: D }).draft;
      adopt(d ?? o.makeDefault(), d ? 'saved' : 'default');
    } catch (e) {
      if (!done && mine === attempt) o.fail(e instanceof Error ? e.message : String(e));
    }
  };
  return {
    start() {
      ready = true;
      return read();
    },
    retry: read,
    saved(d) {
      if (d) adopt(d, 'saved');
    },
    get done() {
      return done;
    },
  };
}

/**
 * The settings kept as the default for new conversations: what is chosen for one conversation only stays out.
 * Whole-computer access goes back to Full auto; the security check (securityReview) and independent review (review,
 * flow "review") are dropped: a new conversation never starts as a review of another one's target, and the flow they
 * start with so far (`saved`) stays. Nor does it go on from the message whose settings were taken over.
 */
export function forNewConversations<D extends { permission?: string; securityReview?: boolean; review?: unknown; flow?: string }>(d: D, saved?: Setup): D {
  const { securityReview: _once, review: _review, ...rest } = settingsOf(d.review && saved ? withFlowOf(d, saved) : d);
  const kept = (rest.flow === 'review' ? { ...rest, flow: undefined } : rest) as D;
  return (kept.permission === 'full' ? { ...kept, permission: 'auto' } : kept) as D;
}

/**
 * What forNewConversations leaves out, kept with a new chat's text until it is sent, so coming back to the page does not
 * turn a review into a build. Not whole-computer access: that is switched on again by hand, after its question.
 */
export function onceOnly(d: Pick<WorkflowConfig, 'review' | 'flow' | 'implement' | 'securityReview'>): Partial<WorkflowConfig> | undefined {
  return d.review || d.securityReview ? { ...(d.review ? { review: d.review, flow: d.flow, implement: d.implement } : {}), ...(d.securityReview ? { securityReview: true } : {}) } : undefined;
}

type Settings = Omit<WorkflowConfig, 'goal' | 'title'>;

/**
 * What a running workflow takes over from changed settings (`d`), from its next agent on; the rest waits for the next
 * message. A setting that is not there is sent as what that means: left out, the workflow would keep its own (a preset's
 * advisor, after going back to a setup without one). Between a review and a build the roles wait too: a build gets no
 * reviewer it did not have, and a review, which only reads, no sub-agents. With the roles goes the mark of the flow they
 * came from (null: none).
 */
export function runPatch(d: Settings, running: WorkflowConfig) {
  return {
    ...(!d.review === !running.review ? { implement: d.implement, assignment: d.assignment ?? (running.assignment && { ...running.assignment, mode: 'manual' as const }) } : {}),
    ...(!d.review && !running.review ? { plan: d.plan, subagents: d.subagents, verify: d.verify ?? (running.verify ? { ...running.verify, enabled: false } : { enabled: false, by: 'planner' as const }), flow: d.flow ?? null, preset: d.preset ?? null } : {}),
    permission: d.permission ?? 'auto',
    advisor: d.advisor ?? { mode: 'off' as const },
    limits: d.limits ?? { enabled: false },
    contextSharing: d.contextSharing ?? 'on_demand',
    context: d.context ?? {},
    extraDirs: d.extraDirs ?? [],
  };
}

const differs = (a: unknown, b: unknown) => JSON.stringify(a) !== JSON.stringify(b);

/**
 * Of what a running workflow takes over from changed settings (`d`), only what this change changed (`before`: as the page
 * showed them). The workflow's own change too, automatic failover moves a role to another account: a change of the
 * permission must not put it back. Of a stage and the sub-agents only the fields, which the hub puts into those it has.
 */
export function runChange(before: Settings, d: Settings, running: WorkflowConfig): Record<string, unknown> {
  const was: Record<string, unknown> = { ...runPatch(running, running), ...runPatch(before, running) };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(runPatch(d, running))) {
    if (!differs(v, was[k])) continue;
    const old = was[k] as Record<string, unknown> | undefined;
    out[k] = old && ['plan', 'implement', 'subagents'].includes(k) ? Object.fromEntries(Object.entries(v as object).filter(([f, x]) => differs(x, old[f]))) : v;
  }
  return out;
}

/** What a running workflow takes over at once: its roles and the like (runPatch), and the mode of the project memory (setMemoryMode). */
const takesOver = (d: Settings, config: WorkflowConfig) => [...Object.keys(runPatch(d, config)), 'memory'];

/**
 * The settings chosen for a conversation's next message (`d`), kept with its text to be laid over its workflow's own
 * (`config`) when the page is opened again: those that differ from them, so that the rest stays that workflow's. One that
 * was taken away is kept as taken away; what a running workflow takes over at once is not kept, it has it; nor is
 * whole-computer access (see onceOnly).
 */
export function forNextMessage(d: Settings, config: WorkflowConfig, running: boolean): Partial<WorkflowConfig> {
  const taken = running ? takesOver(d, config) : [];
  const keys = (Object.keys({ ...settingsOf(config), ...settingsOf(d) }) as (keyof Settings)[]).filter((k) => !taken.includes(k) && !(k === 'permission' && d.permission === 'full') && differs(d[k], config[k]));
  return Object.fromEntries(keys.map((k) => [k, d[k]]));
}

/** A workflow's settings with those kept laid over them. While it runs, what it takes over at once is read from it. */
export function withKept(config: WorkflowConfig, kept: Partial<WorkflowConfig>, running: boolean): WorkflowConfig {
  const taken = running ? takesOver({ ...config, ...kept }, config) : [];
  return { ...config, ...Object.fromEntries(Object.entries(kept).filter(([k]) => !taken.includes(k))) };
}
