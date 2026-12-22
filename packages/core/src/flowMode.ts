import type { RoleConfig, WorkflowConfig, WorkflowPreset } from './types';

/**
 * Flow modes (docs/workflow-efficiency-plan.md B): a mode sets every field of the role layout it covers, so nothing of
 * the previous settings carries over. Only "standard" exists so far, and it is optional: it is not the default for new
 * conversations and never replaces settings the user saved.
 *
 * Standard: no planning stage (no planner, no plan review); the implementer writes a short plan itself; one code
 * reviewer for at most 2 rounds; no goal verification; no sub-agents.
 */
export type FlowMode = 'standard' | 'review';

export const STANDARD_ROUNDS = 2;

type Layout = Pick<WorkflowConfig, 'plan' | 'implement' | 'subagents' | 'verify' | 'flow' | 'review'>;

/**
 * The settings with the standard layout applied. The planning stage keeps its roles (only switched off), so turning it
 * back on restores them. The reviewer stays who it was; without one, `fallbackReviewer` (or else the plan reviewer, or
 * else the implementer) reviews.
 */
export function applyStandard<T extends Layout>(c: T, fallbackReviewer?: RoleConfig): T {
  const reviewer = c.implement.reviewer ?? fallbackReviewer ?? c.plan.reviewer ?? c.implement.author;
  const { review: _review, ...rest } = c;
  return {
    ...(rest as T),
    flow: 'standard',
    plan: { ...c.plan, enabled: false, humanGate: false },
    implement: { ...c.implement, enabled: true, reviewer: { ...reviewer }, maxRounds: STANDARD_ROUNDS, humanGate: false },
    verify: c.verify ? { ...c.verify, enabled: false } : undefined,
    subagents: { ...c.subagents, enabled: false },
  };
}

/** Whether the role layout is exactly the standard one (whoever plays the roles). */
export function matchesStandard(c: Layout): boolean {
  return !c.plan.enabled && c.implement.enabled && !!c.implement.reviewer && c.implement.maxRounds === STANDARD_ROUNDS && !c.implement.humanGate && !c.verify?.enabled && !c.subagents.enabled;
}

/**
 * Independent review: nobody implements; one reviewer reviews the change the user names (`review`) and reports. The
 * implementation stage's reviewer is that reviewer (else `fallbackReviewer`, the plan reviewer, or the implementer).
 * The other stages are left as they are: a review never runs them (the hub switches them off in the run's own
 * settings), so leaving the mode, or a new conversation, finds the layout the user had.
 */
export function applyReview<T extends Layout>(c: T, fallbackReviewer?: RoleConfig): T {
  const reviewer = c.implement.reviewer ?? fallbackReviewer ?? c.plan.reviewer ?? c.implement.author;
  return { ...c, flow: 'review', review: { ...(c.review ?? {}) }, implement: { ...c.implement, reviewer: { ...reviewer } } };
}

/**
 * The mode the settings are in: "review" whenever a review target is set (the workflow then only reviews, whatever
 * the other stages say); "standard" only when it was chosen and nothing was changed away from it.
 */
export function flowModeOf(c: Layout): FlowMode | 'custom' {
  if (c.review) return 'review';
  return c.flow === 'standard' && matchesStandard(c) ? 'standard' : 'custom';
}

/** After an edit: drops the mode mark when the layout no longer matches it (the settings then show as custom). */
export function keepFlowMark<T extends Layout>(c: T): T {
  if (c.review) return c.flow === 'review' ? c : { ...c, flow: 'review' };
  if (!c.flow || (c.flow === 'standard' && matchesStandard(c))) return c;
  const { flow: _flow, ...rest } = c;
  return rest as T;
}

/** A whole setup without its folder: what a preset holds, and the user's own one kept while another flow is on. */
export type Setup = Omit<WorkflowConfig, 'goal' | 'title' | 'cwd'>;

/** What the menu beside the message box and the settings window offer; "custom" is the user's own setup. */
export type FlowPick = FlowMode | 'custom' | Pick<WorkflowPreset, 'id' | 'config'>;

/** A flow: who works, in which stages and how often, and the mode or the preset it came from. */
const FLOW: (keyof WorkflowConfig)[] = ['plan', 'implement', 'subagents', 'verify', 'assignment', 'flow', 'review', 'preset'];

/** What belongs to one message, not to the settings it was sent with. */
const MESSAGE: (keyof WorkflowConfig)[] = ['goal', 'title', 'userText', 'userTextNote', 'attachments', 'threadId', 'continueFrom', 'replaces', 'preApproved', 'dryRun'];

const only = (c: object, keys: string[]) => Object.fromEntries(Object.entries(c).filter(([k]) => keys.includes(k)));
const without = (c: object, keys: string[]) => Object.fromEntries(Object.entries(c).filter(([k]) => !keys.includes(k)));

/** The settings a message was sent with, for another one. */
export const settingsOf = <T extends object>(c: T): T => without(c, MESSAGE) as T;

/** The same for any folder. */
export const setupOf = (c: Setup): Setup => without(c, [...MESSAGE, 'cwd']) as unknown as Setup;

/** A message with other settings, to send it again. */
export const withSettings = (message: WorkflowConfig, c: Setup): WorkflowConfig => ({ ...only(message, MESSAGE), ...settingsOf(c) }) as unknown as WorkflowConfig;

/** These settings with the flow of another setup. */
export const withFlowOf = <T extends object>(c: T, other: Setup): T => ({ ...without(c, FLOW), ...only(other, FLOW) }) as T;

/** An edit by hand. One that changes the flow itself: no longer the preset's, and the user's own unless it is still that of a mode. */
export function editFlow<T extends Layout & Pick<WorkflowConfig, 'preset'>>(c: T, patch: Partial<T>): T {
  const next = keepFlowMark({ ...c, ...patch });
  if (next.preset === undefined || !Object.keys(patch).some((k) => (FLOW as string[]).includes(k))) return next;
  return flowModeOf(next) === 'custom' ? (without(next, ['preset']) as T) : { ...next, preset: '' };
}

/** The entry in use: the preset picked (while it is in `presets`; not given: not known yet), else a mode, else "custom". */
export function flowInUse(c: Layout & Pick<WorkflowConfig, 'preset'>, presets?: Pick<WorkflowPreset, 'id'>[]): string {
  return c.preset && (!presets || presets.some((p) => p.id === c.preset)) ? c.preset : flowModeOf(c);
}

/** The user's own setup, when this pick leaves it for another flow: to be kept for coming back (left already: undefined). */
export const ownLeft = <T extends Layout & Pick<WorkflowConfig, 'preset'>>(c: T, pick: FlowPick, presets?: Pick<WorkflowPreset, 'id'>[]): T | undefined => (pick !== 'custom' && flowInUse(c, presets) === 'custom' ? (without(c, ['preset']) as T) : undefined);

/**
 * The settings after a pick. A mode changes the flow only; a preset brings all of its settings but the folder. "custom"
 * goes back to the setup the user had before (`before`): its flow, and all of it when a preset had replaced all of it;
 * what they changed by hand beside the flow since (the permission, the advisor) stays. Nothing remembered: only the
 * mark goes.
 */
export function pickFlow<T extends Layout & Pick<WorkflowConfig, 'cwd' | 'preset'>>(c: T, pick: FlowPick, o: { before?: Setup; reviewer?: RoleConfig } = {}): T {
  if (pick === 'standard' || pick === 'review') {
    const next = pick === 'standard' ? applyStandard(c, o.reviewer) : applyReview(c, o.reviewer);
    return next.preset ? { ...next, preset: '' } : next;
  }
  if (pick !== 'custom') return keepFlowMark({ ...settingsOf(pick.config), cwd: c.cwd, preset: pick.id } as unknown as T);
  if (!o.before) return without(c, ['flow', 'review', 'preset']) as T;
  return c.preset === undefined ? withFlowOf(c, o.before) : ({ ...o.before, cwd: c.cwd } as T);
}
