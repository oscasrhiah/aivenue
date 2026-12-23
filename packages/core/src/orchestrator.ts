import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  AdvisorConfig,
  AgentEvent,
  AgentMessage,
  AgentRole,
  ApprovalRequest,
  Attachment,
  AssignmentResult,
  DeniedAction,
  PermissionLevel,
  ProviderInfo,
  ProviderSpec,
  AgentRunInfo,
  IssueResponse,
  OpenDecision,
  ModelInfo,
  PlanDoc,
  PreflightItem,
  PushMessage,
  Review,
  ReviewIssue,
  RoleConfig,
  Round,
  RouteDecision,
  StageKey,
  StageRun,
  PhaseKey,
  Verification,
  VerifyConfig,
  GpuDetail,
  ProcessDetail,
  TrackedProcess,
  HumanDecision,
  ProviderUsage,
  QuotaReading,
  QuotaUse,
  TestResult,
  WorkflowConfig,
  WorkflowRun,
  WorkflowSummary,
  CostBreakdown,
  MemoryEvidence,
  MemoryLifecycle,
  MemoryMode,
  MemoryProjectInfo,
  MemoryView,
  RunMemoryView,
  ProjectMemory,
  ChangedFile,
  FileChange,
  OutputFile,
  RestorePlan,
  RestoreResult,
  RestoreRow,
  SharedNote,
  GraphifyStatus,
} from './types';
import { runAgent, type BridgeLaunch, type RunAgentResult } from './agentRunner';
import { capture, findNode } from './proc';
import { ciDiagnosisBlock, ciLogKey, diagnoseCi, wantsCiDiagnosis, type GhRun } from './ciDiagnose';
import { ciLogPage, searchCiLogs, storeCiLogs } from './ciLogs';
import { fetchPrReviews, prReviewsBlock, wantsReviewComments } from './prReviews';
import { replayGh } from './ghReplay';
import { writeHandoffSummary } from './handoffSummary';
import { notFoundBlock, notFoundInSource } from './sourceCheck';
import { applyMemoryOps, parseMemoryOps, renderMemory } from './memoryEntries';
import { memoryBatch } from './memoryBatch';
import { earlierUserWordsBlock, userWordsTopic } from './userWords';
import { applyCarried, carriedState, earlierPlanBlock, earlierPlanTopic } from './continuation';
import { batchCounts, runBatches } from './batches';
import type { ProviderRegistry } from './providers/registry';
import { RunStore } from './store';
import { emptyTmp, openTmp } from './tmpFiles';
import { differsFromCommit, normalizeReview, resolveReviewTarget, workspaceChanges, workspaceState, workspaceUnknown } from './reviewTarget';
import { extractJson, parsePlan, parseReview, parseRulings, parseSkillUse, parseVerification, parseWork, planFromText, GRAPH_TOOLS, TOOL_DEFS, toolsForRole, unclassifiedNotice, OPTIONAL_CORRECTION, type ToolDef } from './hubTools';
import { disputedIssues, limitHit, nextPhase, repeatedIssues, routeVerification } from './router';
import { buildHandoff, evidenceStamp, markStale, searchRecords, type RecordQuery } from './records';
import { gitBashPid, killPid, pidAlive, ResourceManager } from './resources';
import { allEnded } from './endProcesses';
import { inspectProcess, parseSize, stillRuns } from './procstat';
import { backgroundLaunch, commandOf, findProcesses, isInside, launchFolder, logOf, processCwd, processInfo, sameScript, scriptToken, startMark, type Launch } from './procdetect';
import { checkRecords, collectActivity, fileReadOf, ownWorkBlock, POLLING, toolCallPage } from './ledger';
import { buildTopics, topicDetail, topicList } from './topics';
import { classifyFailure, recoveryFor } from './failures';
import { exportBundle, distilProjectSkill, projectSkillsDir } from './bundle';
import { exportRunPdf } from './runReport';
import { skillsReminder } from './capabilities';
import { addCall, addObserved, addTurn, costBreakdown, promptTurn, roleParts, startedAt, trackWaiting, waitedMs } from './promptStats';
import { memoryContentDigest, MemoryStore, type MemoryCandidate, type MemoryPatch } from './memoryStore';
import { findProject, listProjects, normalizePath, relinkProject, resolveProject } from './memoryProject';
import { fingerprint, recordEvent, stateDetail, WHOLE_CHECKOUT } from './memoryVerify';
import { canLock, filesLock, holdOsLock, isOsLockHeld, LockBusyError, lockName, withOsLock } from './osLock';
import { fromNote, fromRuling, fromUserMessage, fromVerification, goalVersionOf, injectionFor, pickMemories } from './memoryWorkflow';
import { classifyTool } from './providers/parsers';
import { L } from './i18n';
import { LIMIT_PATTERN, quotaWindowKey, quotaWindowName, type UsageTracker } from './usage';
import { heldBy, lastReset, mark, readingOf, resetsAt, resetTime, timed, usedUp, whileWaiting, withWait } from './quotaWait';
import type { CapabilityStore, ResolvedMcpServer } from './capabilities';
import { attachmentsBlock, isImage, type AttachmentStore } from './attachments';
import { profileForInputs } from './readability';
import { autoAssign, DEFAULT_AUTO } from './assign';
import { diffSnapshots, snapshot, type Snapshot } from './outputs';
import { captureScreenshot, isLoopbackUrl, resolveTarget } from './screenshot';
import { CliPool } from './cliPool';
import { agentLabel, agentResult, allNotes, contextBlock, formatTranscript, oneLine, overview, sharingOf, HANDOFF_NOTE, TRANSCRIPT_PAGE, roleName, conversationLog, logPage } from './context';
import { agentsList, ANSWERS_PER_RUN, askable, describe, findAgent, mailBlock, MESSAGE_CHARS, MESSAGES_PER_AGENT, reachable, relation } from './agentMessages';
import { codexCalls, codexContext, compactCodexThread, estimateTokens, opencodeModel } from './agentContext';
import { applyChanges, hasStages, leftStages } from './applyCopy';
import { createWorktree, fromKept, gitStamp, isCopy, keepWorktree, keptApart, lineEnds, nextCopy, noFilters, removeFolder, removeLeftCopies, removeWorktree, safeGit } from './worktree';
import { deleteNulFile, isNulFile } from './nulFiles';
import * as P from './prompts';
import { advisorPairing } from './advisorPairing';
import { taskTitle } from './taskTitle';
import { aroundApply, copyChanges, copyFileChange, forgetStart, liveChange, planRestore, recheck, recordEnd, recordStart, restore, savedChange, START_MS, undoRestore } from './changes';
import type { Worktree } from './worktree';
import type { GraphifyService } from './graphify';
import { CODEGRAPH_TOOLS, type CodeGraphService, type CodeGraphStatus, type CodeGraphTool } from './codegraph';

/** Whether its isolated copy may have been left half made: the record knows none, and no agent has worked there. */
const copyUnfinished = (run: WorkflowRun) => run.config.isolation === 'worktree' && !run.worktree && !Object.keys(run.agents).length;

/** Whether its work went with an isolated copy the user discarded, and is to be done again (in a new copy, once there is one). */
const workLost = (run: WorkflowRun) => run.worktree?.state === 'discarded' || !!run.worktree?.redo;

const unended = (run: WorkflowRun) => (run.processes ?? []).filter(stillRuns).map((p) => p.pid);

export interface OrchestratorDeps {
  registry: ProviderRegistry;
  store: RunStore;
  usage: UsageTracker;
  capabilities: CapabilityStore;
  attachments: AttachmentStore;
  dataDir: string;
  /** Absolute path of the bundled MCP bridge script. */
  bridgePath: string;
  hubUrl: () => string;
  push: (m: PushMessage) => void;
  /** GitHub access agents are told about (gh signed in; GitHub MCP on). */
  github?: () => { gh: boolean; user?: string; mcp: boolean } | undefined;
  /** Through a router provider (OmniRoute): the models that actually answered between two times. */
  servedBy?: (provider: string, model: string | undefined, from: number, to: number) => Promise<string[] | undefined>;
  /** nvidia-smi's CSV output (tests pass their own). */
  /** The platform the agents' CLIs run on (default: this process's); tests set another one. */
  platform?: NodeJS.Platform;
  /** Path of the bundled security-audit SKILL.md, for a workflow's security check (undefined: not shipped). */
  securityAudit?: () => string | undefined;
  /** Path of the bundled gh-fix-ci SKILL.md, for a workflow asking about failing GitHub PR checks. */
  ghFixCi?: () => string | undefined;
  /** Path of the bundled gh-address-comments SKILL.md, for a workflow asking to address a PR's review comments. */
  ghAddressComments?: () => string | undefined;
  /** How Aivenue runs gh for a CI diagnosis (default: the gh on PATH with the user's sign-in); tests give a stand-in. */
  gh?: (cwd: string) => GhRun;
  gpuQuery?: () => string;
  /** nvidia-smi with any arguments (tests). */
  gpuSmi?: (args: string[]) => string;
  /** The Graphify graph of the working folder, kept up to date while Graphify is on (graphify.ts). */
  graphify?: Pick<GraphifyService, 'active' | 'ensure' | 'schedule' | 'lookup'>;
  /** The CodeGraph index of the working folder, kept up to date while CodeGraph is on (codegraph.ts). */
  codegraph?: Pick<CodeGraphService, 'active' | 'ensure' | 'schedule' | 'lookup' | 'indexed'>;
  /** How long a workflow's start waits for the graph update before agents begin anyway (default 120 s; tests set less). */
  graphifyWaitMs?: number;
}

class Cancelled extends Error {
  constructor() {
    super('cancelled');
  }
}

/** Ended short of the goal: a limit was hit or the user stopped retrying. Never reported as done. */
class Incomplete extends Error {}

/**
 * What an independent review's report lacks or contradicts (the contract its prompt states), for the reviewer
 * (`agent`) and the user (`user`): what was checked and not, why each issue blocks or not, and a verdict that agrees
 * with its own issues (an approval with a blocker or major issue in the change is a contradiction, not an approval).
 * `decide`: the decisions the user listed for the reviewer (the review task): each must be answered under its id (D1…),
 * whole. Without a list, decisions are optional, but one given must be whole too, its question included.
 */
export function reportProblems(r: Review, decide: string[] = []): { agent: string; user: string }[] {
  const out: { agent: string; user: string }[] = [];
  if (!r.report?.checked.length) out.push({ agent: 'Add `checked`: what you checked and how.', user: L('沒有列出查過的項目', 'what was checked is not listed') });
  if (!r.report?.notChecked.length) out.push({ agent: 'Add `not_checked`: what you did not check and why (if nothing, say so and why).', user: L('沒有列出沒查過的項目', 'what was not checked is not listed') });
  const noReason = r.issues.filter((i) => !i.blocking?.trim()).map((i) => i.id);
  if (noReason.length) out.push({ agent: `Give \`blocking\` for ${noReason.join(', ')}: why it blocks approval or why not, naming the criterion.`, user: L(`${noReason.join('、')} 沒有說明為何阻擋或不阻擋`, `${noReason.join(', ')} without a reason why it blocks or not`) });
  const against = r.issues.filter((i) => !i.preExisting && i.severity !== 'minor').map((i) => `${i.id} (${i.severity})`);
  if (r.verdict === 'approve' && against.length)
    out.push({
      agent: `Your verdict is "approve", but ${against.join(', ')} ${against.length > 1 ? 'are' : 'is a'} blocker/major issue${against.length > 1 ? 's' : ''} in the change. Either change the verdict to "revise", or, if an issue is outside the change, set pre_existing: true and say why in \`blocking\`, or, if it is less severe than you said, lower its severity and say why.`,
      user: L(`結論是建議通過，卻列了變更裡的嚴重或重要問題：${against.join('、')}`, `the verdict is approve, but it lists blocker or major issues in the change: ${against.join(', ')}`),
    });
  // Every decision the user listed is answered, under its id.
  const listed = decide.map((q, i) => ({ id: `D${i + 1}`, q }));
  const given = new Set((r.decisions ?? []).map((d) => d.id.toUpperCase()));
  const unanswered = listed.filter((l) => !given.has(l.id));
  if (unanswered.length)
    out.push({
      agent: `The user left ${unanswered.length > 1 ? 'these decisions' : 'this decision'} to you, and your report does not answer ${unanswered.length > 1 ? 'them' : 'it'}: ${unanswered.map((l) => `${l.id} "${l.q.slice(0, 120)}"`).join(', ')}. Add each to \`decisions\` under its id, with your choice, reasons and assumptions.`,
      user: L(`沒有回答你交給審查者的決定：${unanswered.map((l) => `${l.id}「${l.q.slice(0, 60)}」`).join('、')}`, `the decisions you left to the reviewer are not answered: ${unanswered.map((l) => `${l.id} "${l.q.slice(0, 60)}"`).join(', ')}`),
    });
  // A decision is made whole: what it answers, the choice, why, and on what it rests.
  for (const d of r.decisions ?? []) {
    const missing = [!d.question && 'question', !d.choice && 'choice', !d.reasons && 'reasons', !d.assumptions.length && 'assumptions'].filter(Boolean) as string[];
    if (missing.length)
      out.push({
        agent: `Decision ${d.id}${d.question ? ` ("${d.question.slice(0, 80)}")` : ''} lacks ${missing.map((m) => `\`${m}\``).join(', ')}: say what it answers, make the choice yourself, say why, and name the assumptions that would change it (if none would, say so and why).`,
        user: L(`決定 ${d.id} 缺少${missing.map((m) => ({ question: '問題', choice: '選擇', reasons: '理由', assumptions: '假設' })[m]).join('、')}`, `decision ${d.id} lacks its ${missing.join(', ')}`),
      });
  }
  return out;
}

/** A decision answering one the user listed (by its id) and leaving out the question: it is that listed question. */
export function fillListedQuestions(r: Review, decide: string[] = []): void {
  for (const d of r.decisions ?? []) {
    const n = /^D(\d+)$/i.exec(d.id)?.[1];
    if (!d.question && n && decide[Number(n) - 1]) d.question = decide[Number(n) - 1];
    if (/^d\d+$/.test(d.id)) d.id = d.id.toUpperCase();
  }
}

type Expect = 'submit_plan' | 'submit_review' | 'submit_work' | 'submit_verification' | 'submit_ruling';

interface Submission {
  plan?: { plan: PlanDoc; responses?: IssueResponse[]; openDecisions?: OpenDecision[] };
  review?: Review;
  work?: { summary: string; responses?: IssueResponse[]; openDecisions?: OpenDecision[] };
  verification?: Verification;
  rulings?: { issue_id: string; ruling: 'uphold' | 'dismiss'; reason: string }[];
}

/** How a stage is re-entered after a verification or a re-diagnosis: the first prompt of that pass. */
interface Entry {
  /** `alone` false: on top of the author's prompt, in a new conversation (prompts.ts). */
  prompt: (alone?: boolean) => string;
  /** Going on after Aivenue restarted (not a new cycle). */
  resumed?: boolean;
  /** After a restart: what had brought the work back to its author (Round.sentBack). None: the task itself is still to be done. */
  sentBack?: string;
  /** Its result waits for the user's yes (「審查通過後先問我」): that question comes first. */
  atGate?: boolean;
}
/** In a new conversation what brought the work back comes before the restart; `revise`: what one that goes on is told besides. */
const afterRestart = (o: { sentBack?: string; revise?: string; submitted?: string }): Entry => ({
  resumed: true,
  sentBack: o.sentBack,
  prompt: (alone = true) => (alone ? P.resumeAfterRestartPrompt(o) : [o.sentBack, P.resumeAfterRestartPrompt({ submitted: o.submitted })].filter(Boolean).join('\n\n')),
});
/** What an author is told when the user sent the work back without a word. */
const IMPROVE = 'Please improve it further.';

/** Where a resumed workflow starts: the stage, and what its first agent is told. 'done': every stage that is on is over. */
type ResumeFrom = { stage: StageKey | 'verify' | 'done'; entry?: Entry };

/** A process that runs what a background launch started counts as it only when it started at most this long before it. */
const LAUNCH_WINDOW_MS = 10 * 60000;

/** An agent with no sign of life this long: the user is told (attention.ts), and the agent that started it. */
const STALL_MS = 10 * 60000;
/** How often agents that wait for a quota reset look at the clock, and how long after the reset they go on (resets come late). */
const RESET_CHECK_MS = 30000;
const RESET_LATE_MS = 60000;
/** How old an account's quota reading may be to stand for the start of a workflow. */
const START_READING_MS = 5 * 60000;
/** How long the preflight waits for a provider's sign-in check that is still running. */
const AUTH_WAIT_MS = 30000;

interface Session {
  workflowId: string;
  agentId: string;
  /** Set for provider connectivity tests. */
  onTestCall?: () => void;
  /** Shared MCP servers the bridge must proxy (CLIs with a static MCP registration). */
  proxyServers?: ResolvedMcpServer[];
  /** "ask": the bridge exposes the approval tool for this agent. */
  permission?: PermissionLevel;
}

const roleLabel = (r: AgentRole): string =>
  ({
    planner: L('撰寫計畫', 'Planner'),
    plan_reviewer: L('審查計畫', 'Plan reviewer'),
    executor: L('實作', 'Implementer'),
    code_reviewer: L('審查程式碼', 'Code reviewer'),
    verifier: L('目標驗收', 'Goal verifier'),
    adjudicator: L('裁定', 'Adjudicator'),
    subagent: L('子 agent', 'Sub-agent'),
    advisor: L('顧問', 'Advisor'),
    compactor: L('上下文壓縮', 'Context compactor'),
    test: L('連線測試', 'Connectivity test'),
  })[r];

const ICON: Record<string, string> = { read: '📖', edit: '✏️', command: '▶', search: '🔎', web: '🌐', hub: '🔗', agent: '🤖', todo: '☑', other: '🔧' };

function activityOf(e: AgentEvent): string | undefined {
  if (e.kind === 'tool' && e.tool) return `${ICON[e.tool.category] ?? '🔧'} ${e.tool.title}`.slice(0, 140);
  if (e.kind === 'message' && e.text) return `💬 ${e.text.replace(/\s+/g, ' ').slice(0, 120)}`;
  if (e.kind === 'thinking') return L('🤔 思考中…', '🤔 Thinking…');
  if (e.kind === 'error' && e.text) return `⚠️ ${e.text.slice(0, 120)}`;
  return undefined;
}

const routeName = (to: RouteDecision['to']) => ({ done: L('完成', 'done'), implementer: L('交回實作者', 'back to the implementer'), planner: L('交回計畫者重新規劃', 'back to the planner'), adjudicate: L('交付裁定', 'to adjudication'), user: L('交給你', 'to you') })[to];

const outcomeLabel = (o: Verification['outcome']) => ({ met: L('目標達成', 'goal met'), not_met: L('目標未達成', 'goal not met'), invalid_evidence: L('證據無效', 'invalid evidence'), defect: L('有缺陷', 'defects') })[o];

/** Limits the user may leave empty: 0 means none; not set yet means the old default. */
const roundLimitOf = (n: number | undefined) => (n === 0 ? 0 : Math.max(1, n ?? 3));
const advisorCallsOf = (a: { maxCalls?: number }) => (a.maxCalls === 0 ? 0 : Math.max(1, a.maxCalls ?? 5));
const repeatLimitOf = (v: { repeatLimit?: number } | undefined) => (v?.repeatLimit === 0 ? 0 : Math.max(2, v?.repeatLimit ?? 3));

/** A workflow an agent may still work for. */
const LIVE: ReadonlySet<WorkflowRun['status']> = new Set(['running', 'paused', 'waiting_human']);
/** A folder's path to compare (Windows does not tell upper case from lower case). */
const folderKey = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
/** Two folders that share files: the same one, or one inside the other. */
const foldersMeet = (a: string, b: string) => isInside(a, b) || isInside(b, a);

/** What was written at a choice that takes a number: the page sends the number on the first line and the words below it. */
const besides = (text: string | undefined) => text?.split('\n').slice(1).join('\n').trim() || undefined;

/** A name inside a Chinese sentence: what begins or ends with a number or in Latin letters stands apart (「的 5 小時額度」, 「的每週額度」). */
const apart = (name: string) => name.replace(/^(?=[!-~])|(?<=[!-~])$/g, ' ');

const now = () => Date.now();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** What a promise gives, or `otherwise` when it has not come within `ms` (reading a file on a network drive can hang for good). */
const within = <T>(ms: number, p: Promise<T>, otherwise: () => T): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<T>((r) => (timer = setTimeout(() => r(otherwise()), ms)))]).finally(() => clearTimeout(timer));
};

/** A chained or substituted command. */
const CHAINED = /[;&|`$<>\n]/;

/**
 * What "always allow" covers: an external action's kind, a shell command's program (allowing `npm test` does not allow
 * `curl`), otherwise the tool itself.
 */
function alwaysKey(tool: string, input: unknown): string {
  const cmd = typeof (input as { command?: unknown })?.command === 'string' ? ((input as { command: string }).command as string) : undefined;
  if (cmd === undefined) return tool;
  // A chained or substituted command is only covered by the exact same line. (A kind may be words of the agent's own:
  // allowing "send email" does not allow "send money".)
  if (tool === 'external_action' || CHAINED.test(cmd)) return `${tool}\0${cmd.trim()}`;
  return `${tool}\0${cmd.trim().split(/\s+/)[0] ?? ''}`;
}

/** The same in words, for the button that offers it (`name`: the tool's, as on the card). */
function alwaysWords(tool: string, input: unknown, name: string): string {
  const what = alwaysKey(tool, input).split('\0')[1];
  if (!what) return name;
  if (tool === 'external_action') return what === 'other' ? L('其他對外動作', 'other external actions') : (externalLabel(input).kind ?? what);
  if (CHAINED.test(what)) return L('同一行指令', 'this exact command');
  return what.length > 30 ? `…${what.slice(-29)}` : what;
}

/**
 * What counts as asking for the same again: the tool and its input. A push, PR, merge, release or deployment is its kind
 * and target, since agents word the details anew; a comment or an issue is its text too (several on one PR are several).
 */
function sameAsk(tool: string, input: unknown): string {
  const x = (input ?? {}) as { command?: string; target?: string };
  return tool === 'external_action' && /^(push|pull_request|merge|release|deploy)$/.test(x.command ?? '') ? `${tool}\0${x.command}\0${x.target}` : `${tool}\0${JSON.stringify(input)}`;
}

/** An external action as confirm_external_action asks for it. */
const externalInput = (x: { kind: string; target: string; details: string }) => ({ command: x.kind, target: x.target, details: x.details });

/** What an agent reads when its request ends before the user decided. */
const NO_ANSWER =
  'No answer from the user yet. This is neither an approval nor a denial: do not do it now. Go on with what does not depend on it; if the user allows it later, one of your next tool results says so. If nothing else is left, ask for the same again to keep waiting, at most three times; then finish, and say in your report that it still waits for the user.';

/** One call of a tool: when it began, and `gone`, aborted when nobody waits for its result any more (the CLI gave up on it, or the turn or the workflow was stopped). */
interface ToolCall {
  since: number;
  gone: AbortSignal;
}

/** The end of a request for approval. */
interface Decision {
  allow: boolean;
  message?: string;
  /** Nobody waited for the answer any more: the user decided nothing. */
  gone?: boolean;
  /** An external action the user allowed earlier, as they read it then, when it is asked for in other words now. */
  allowed?: { target: string; details: string };
}

/** A call that waits for the user's answer to a request. */
interface WaitingCall {
  agentId: string;
  since: number;
  end: (d: Decision) => void;
  /** Nobody reads the answer any more. */
  leave: () => void;
}

/** What the user chose, or `auto`: Aivenue itself, because the time they chose to wait for has come. */
interface Chosen {
  optionId: string;
  text?: string;
  auto?: boolean;
}

/** An agent that waits for an account's quota to reset (its own account; another one's when a restart held it for a sub-agent). */
interface ResetWait {
  run: WorkflowRun;
  info: AgentRunInfo;
  account: string;
  /** Its question, shown while the user is asked nothing else. */
  card: HumanDecision;
  /** Whether there is nothing to wait for any more: the user raised the cap, or gave the role another account. */
  moot: () => boolean;
  end: (d: Chosen) => void;
}

/**
 * Extra folders as given by the user: absolute, existing folders, not the working folder itself,
 * without duplicates (max 20). Throws with a clear message for one that can't be used. `had`: those in use already, which
 * may be gone by now (the agents then do without).
 */
function checkExtraDirs(dirs: string[] | undefined, cwd: string, had: string[] = []): string[] {
  const out: string[] = [];
  const same = (a: string, b: string) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
  for (const raw of dirs ?? []) {
    const d = path.resolve(String(raw ?? '').trim());
    if (!String(raw ?? '').trim()) continue;
    if (!path.isAbsolute(String(raw).trim())) throw new Error(L(`額外資料夾要用完整路徑：${raw}`, `Extra folders need a full path: ${raw}`));
    if (!had.includes(d) && (!fs.existsSync(d) || !fs.statSync(d).isDirectory())) throw new Error(L(`找不到額外資料夾：${d}`, `Extra folder not found: ${d}`));
    if (same(d, path.resolve(cwd)) || out.some((x) => same(x, d))) continue;
    out.push(d);
  }
  if (out.length > 20) throw new Error(L('額外資料夾最多 20 個', 'At most 20 extra folders'));
  return out;
}

/** Agents don't always use the tool's kind names ("git push", "PR", "tag"): map them so cards and pre-approvals match. */
function normalizeKind(raw: string): string {
  const k = raw.trim().toLowerCase();
  if (/pull[\s_-]*request|\bpr\b/.test(k)) return 'pull_request';
  if (/merge/.test(k)) return 'merge';
  if (/release|\btag\b/.test(k)) return 'release';
  if (/push/.test(k)) return 'push';
  if (/comment|review/.test(k)) return 'comment';
  if (/issue/.test(k)) return 'issue';
  if (/deploy|workflow|dispatch/.test(k)) return 'deploy';
  return k ? k.slice(0, 30) : 'other';
}

/** Approval card text for confirm_external_action. */
function externalLabel(input: unknown): { name: string; title: string; kind?: string } {
  const i = (input ?? {}) as { command?: string; target?: string };
  const kinds: Record<string, [string, string]> = {
    push: ['推送', 'Push'],
    pull_request: ['開 PR', 'Open a pull request'],
    merge: ['合併', 'Merge'],
    comment: ['留言', 'Comment'],
    issue: ['Issue', 'Issue'],
    release: ['發布版本', 'Publish a release'],
    deploy: ['部署', 'Deploy'],
  };
  const k = kinds[i.command ?? ''];
  const name = L('對外動作', 'External action');
  const kind = k && L(k[0], k[1]);
  return { name, title: `${kind ?? name}：${i.target ?? ''}`, kind };
}

/** Model and effort names an agent may pick for a sub-agent: they end up on a command line. */
const SAFE_ARG = /^[A-Za-z0-9][\w.:/@+-]{0,99}$/;

/** Most sub-agents one conversation may start in total. */
const MAX_SUBAGENTS = 40;

/**
 * A continuation the CLI refused because the conversation itself does not exist (any more): e.g. Claude Code "No
 * conversation found with session ID", "session not found", "no rollout found for thread id", "unknown session id".
 * Only these hand the work to a new conversation. "Could not resume / load the session" alone is not enough: a cause
 * named with it (network, rate limit, quota, sign-in, model service, permissions, a file it could not read, its
 * configuration) goes to its own recovery first, and any other failure is reported and handled as usual.
 */
export function sessionGone(error: string | undefined): boolean {
  const t = (error ?? '').toLowerCase();
  if (!t.trim()) return false;
  // A named cause wins: those have their own recovery (wait and retry, switch provider, sign in, ask the user).
  if (['network', 'rate_limit', 'quota', 'auth', 'model_service'].includes(classifyFailure(t))) return false;
  if (/\b(eacces|eperm|enoent|eisdir|emfile|erofs|permission|access (is )?denied|read-only|no space|disk full|config(uration)?|settings|invalid (argument|option|flag|model|json))\b/.test(t)) return false;
  const what = '(conversation|session|thread|rollout)';
  // The session's id (or a short name) may sit between the noun and the verdict: "session 3f2a… not found".
  return (
    new RegExp(`\\bno ${what}s? (was |were )?found\\b`).test(t) ||
    new RegExp(`\\b${what}( id)?( ["'\`]?[\\w.:-]{1,80}["'\`]?)?:? (was |is |has )?(not found|does not exist|doesn't exist|no longer exists|been deleted|expired)\\b`).test(t) ||
    new RegExp(`\\b(could not|couldn't|cannot|can't|unable to|failed to) find (the |that |this |a )?${what}\\b`).test(t) ||
    new RegExp(`\\b(unknown|invalid|expired) ${what}( id)?\\b`).test(t)
  );
}
/** Why a turn brought nothing: its error, and that not one line of its output could be read (agentRunner.ts), if so. */
/** A turn that ended before its model had answered: what it was to say has not been read. */
const unread = (res: RunAgentResult) => !!res.error && !res.answered;
/** What the user wrote at the question about an agent without a result, in the prompt of the next one. */
const userNote = (said?: string) => (said ? `\n\nUSER NOTE: ${said}` : '');
const whyNothing = (res: RunAgentResult): string | undefined => [res.error, res.unreadable].filter(Boolean).join(L('。', '. ')) || undefined;

/** Characters of a sub-agent's result per wait_subagent page (the first page is what a call without a page returns). */
const SUBAGENT_RESULT_PAGE = 20000;

/**
 * Shared context capacity when the user picks none (tokens), and the share of an agent's usable window it may fill in a
 * prompt by default (the user can change it).
 */
const DEFAULT_CAPACITY = 256_000;
const SHARE_OF_WINDOW = 0.5;
/**
 * The most of the shared context a prompt carries at the default share, whatever the model holds (about 10K tokens of
 * English, 18K of Chinese): the goal, status and hand-offs first, the rest newest first; everything else the agent pulls
 * with read_context / search_records / the graph tools, as Claude Code and Codex agents do. The user's share scales it
 * (0.8 → 64,000). A share of a 1M window alone was 2M characters a turn.
 */
const SHARED_PROMPT_CHARS = 40_000;
/** New shared notes that make the librarian organize them into the knowledge document (the user can change it). */
const ORGANIZE_EVERY = 30;
/** Below this (tokens of material) a summary is not worth it. */
const MIN_COMPACT_TOKENS = 1000;
/** Characters of the user's earlier messages in each prompt (whole messages, newest kept first). */
const USER_WORDS_CHARS = 12000;
/** The shared memory's entries are shown within this many tokens (most important first). */
const MEMORY_TOKENS = 4000;

/** Automatic compactor: the first signed-in of these (mid-priced models, not the tiniest free ones). */
// OmniRoute (when on and connected) first: compaction needs no tools, so a free model does, and the result is checked anyway.
const AUTO_COMPACTORS: { provider: string; model?: string }[] = [{ provider: 'omniroute' }, { provider: 'claude', model: 'haiku' }, { provider: 'codex' }, { provider: 'antigravity' }, { provider: 'copilot' }, { provider: 'qwen' }, { provider: 'opencode' }];

/** The compactor model itself failed (out of quota, signed out…), so another CLI could do the job. */
class CompactorError extends Error {
  constructor(
    message: string,
    readonly who: { provider: string; model?: string },
  ) {
    super(message);
  }
}

/** 158000 → "158K". */
const fmtK = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}K` : String(n));

/** Rounds of sub-agent fact-finding an advisor goes through before it may read the code itself (the user can change it). */
const ADVISOR_FACT_ROUNDS = 3;

/** The advisor's round limit from its settings; 0 means it never reads the code itself. */
const factRoundsOf = (cfg?: { factRounds?: number }) => (cfg?.factRounds === 0 ? 0 : Math.min(50, Math.max(1, Math.round(cfg?.factRounds ?? ADVISOR_FACT_ROUNDS))));

export class Orchestrator {
  readonly runs = new Map<string, WorkflowRun>();
  private aborts = new Map<string, AbortController>();
  private agentAborts = new Map<string, AbortController>();
  private sessions = new Map<string, Session>();
  private submissions = new Map<string, Submission>();
  private agentDone = new Map<string, Promise<void>>();
  /** Shared context a conversation (run|session id) was already given, compactions in flight, and catalog limits. */
  private sharedSeen = new Map<string, number>();
  private compactingShared = new Map<string, Promise<void>>();
  private agentCompactions = new Map<string, Promise<void>>();
  private queuedAgentCompact = new Map<string, string>();
  private catalogWindows = new Map<string, number | undefined>();
  /** Shared size at the last automatic compaction that did not shrink it: no new try until it grows by a fifth. */
  private noGainAt = new Map<string, number>();
  /** Native-advisor pairings already reported as unusable (run|main|advisor). */
  private advisorWarned = new Set<string>();
  /** Fact-finding rounds per advisor, and which round each of its sub-agents belongs to. */
  private factRounds = new Map<string, { round: number; lastSpawnAt: number }>();
  private factRoundOf = new Map<string, number>();
  private decisionWaiters = new Map<string, (d: { optionId: string; text?: string }) => void>();
  private pushTimers = new Map<string, NodeJS.Timeout>();

  /** GPU locks and condition waits. */
  readonly resources: ResourceManager;
  /** Agents the user stopped (no automatic failover or retry for them). */
  private stoppedByUser = new Set<string>();
  /** What an agent waits for between its turns (Continue, the user's answer, a compaction): each is told when that agent is stopped. */
  private stopHooks = new Map<string, Set<() => void>>();
  /** Agents stopped to start again with changed settings. */
  private redispatch = new Set<string>();
  /** A sub-agent's full task and mode, to run it again. */
  private subSpecs = new Map<string, { task: string; mode: 'write' | 'readonly' }>();
  /** Notices for a parent (a sub-agent failed, stalled, was stopped or re-run), added to its next Aivenue tool result. */
  private inbox = new Map<string, string[]>();
  private stallNoted = new Set<string>();
  /** When each running workflow was last looked at (watch). */
  private watchedAt = new Map<string, number>();
  private watchdogs = new Map<string, NodeJS.Timeout>();
  private noProgressAskedAt = new Map<string, number>();
  /** Runs stopped by a limit: they end as "incomplete". */
  private incompleteWhy = new Map<string, string>();

  /** This hub's folder of temporary files (they may hold keys): emptied as it starts and as it closes. */
  private tmpDir: string;

  constructor(private d: OrchestratorDeps) {
    this.tmpDir = openTmp(d.dataDir, d.store.host);
    d.store.onUnsaved = (run, error) => this.noteUnsaved(run, error);
    for (const r of d.store.loadAll()) {
      this.runs.set(r.id, r);
      this.loadApprovals(r);
    }
    this.resources = new ResourceManager(d.dataDir, d.gpuQuery, d.gpuSmi);
    this.capTimer = setInterval(() => {
      void this.checkCaps().catch(() => undefined);
      this.checkLeftProcesses();
    }, 60000);
    this.capTimer.unref?.();
    this.resetTimer = setInterval(() => this.checkResets(), RESET_CHECK_MS);
    this.resetTimer.unref?.();
    this.checkLeftProcesses(true);
    // Stopped by the user as Aivenue closed: what the end of a workflow does for its processes was not done.
    for (const r of this.runs.values()) if (r.status === 'cancelled' && r.stopAsked) this.endRunResources(r);
    setImmediate(() => void this.checkTakenPids());
    // Ended in the middle of 套用: the project gets back what it had, before anybody works in it.
    for (const r of this.runs.values()) if (r.worktree?.state === 'active') void this.putBackCut(r).catch(() => undefined);
    // After those that go on by themselves have (hub.ts): the others stay cut off, and list what they had changed.
    setTimeout(() => {
      void this.endCutOff().catch(() => undefined);
      void this.sweep().catch(() => undefined);
    }, 6000).unref?.();
  }

  // ---------- public API ----------

  summaries(): WorkflowSummary[] {
    return [...[...this.runs.values()].map(RunStore.summary), ...this.d.store.damaged.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  /** Auto mode: pick providers per role from what is ready (by default, as the registry says right now). */
  autoAssignment(config: Pick<WorkflowConfig, 'assignment' | 'attachments'>, providers: ProviderInfo[] = this.d.registry.list()): AssignmentResult {
    return autoAssign({
      providers,
      usage: this.d.usage.cachedSummary(this.d.registry.specs()),
      prefs: config.assignment?.auto ?? DEFAULT_AUTO,
      needsVision: (config.attachments ?? []).some(isImage),
      needsAudio: (config.attachments ?? []).some((a) => a.kind === 'audio'),
      needsVideo: (config.attachments ?? []).some((a) => a.kind === 'video'),
    });
  }

  /** autoAssignment once the providers' sign-in checks have settled (the assignment preview asks this). */
  async settledAssignment(config: Pick<WorkflowConfig, 'assignment' | 'attachments'>): Promise<AssignmentResult> {
    return this.autoAssignment(config, await this.settledProviders());
  }

  /** A provider whose sign-in is not known yet: its check still runs (as right after Aivenue starts), or never ran. */
  private unsettled(p: ProviderInfo): boolean {
    return p.installed && (p.auth.state === 'checking' || (p.auth.state === 'unknown' && !p.auth.checkedAt));
  }

  /** The providers (only those in `only`, if given) with each unsettled sign-in waited for, at most AUTH_WAIT_MS. */
  private async settledProviders(only?: Set<string>): Promise<ProviderInfo[]> {
    return Promise.all(this.d.registry.list().map(async (p) => ((!only || only.has(p.spec.id)) && this.unsettled(p) ? { ...p, auth: await this.d.registry.settledAuth(p.spec.id, AUTH_WAIT_MS) } : p)));
  }

  private applyAssignment(config: WorkflowConfig, a: AssignmentResult): WorkflowConfig {
    const stage = (s: WorkflowConfig['plan'], who: { author?: string; reviewer?: string }) => ({
      ...s,
      author: { provider: who.author ?? s.author.provider },
      // "No review" chosen by the user stays off in auto mode too.
      reviewer: s.reviewer === null ? null : { provider: who.reviewer ?? s.reviewer.provider },
    });
    return {
      ...config,
      plan: stage(config.plan, a.plan),
      implement: stage(config.implement, a.implement),
      subagents: { ...config.subagents, allowed: a.subagents },
    };
  }

  /** Next provider to try for a role after `tried` failed (auto mode with failover). */
  private failoverTarget(run: WorkflowRun, kind: 'plan' | 'review' | 'code', tried: Set<string>): string | undefined {
    if (run.config.assignment?.mode !== 'auto' || !run.config.assignment.auto?.failover || !run.assignment) return undefined;
    const ready = new Set(this.d.registry.list().filter((p) => p.installed && p.auth.state === 'logged_in').map((p) => p.spec.id));
    return run.assignment.ranking[kind].find((id) => !tried.has(id) && ready.has(id));
  }

  start(config: WorkflowConfig): WorkflowRun {
    if (!config.goal?.trim()) throw new Error(L('請填寫任務內容', 'Please describe the task'));
    if (!config.cwd || !fs.existsSync(config.cwd) || !fs.statSync(config.cwd).isDirectory()) throw new Error(L(`工作資料夾不存在：${config.cwd}`, `Working folder does not exist: ${config.cwd}`));
    // In auto mode the roles are replaced below, so stale providers in the draft don't matter.
    if (config.assignment?.mode !== 'auto') {
      for (const role of [config.plan.enabled && config.plan.author, config.plan.enabled && config.plan.reviewer, config.implement.enabled && config.implement.author, config.implement.enabled && config.implement.reviewer]) {
        if (role && !this.d.registry.get(role.provider)) throw new Error(L(`未知的供應商：${role.provider}`, `Unknown provider: ${role.provider}`));
      }
    }
    // Independent review: only the reviewer runs (the implementation stage's reviewer); planning and goal verification
    // are off, and the target is checked here (a revision git could read as an option is refused).
    if (config.review) {
      // No sub-agents either: helpers work in write mode, and the review is read-only.
      config = { ...config, review: normalizeReview(config.review), flow: 'review', plan: { ...config.plan, enabled: false }, implement: { ...config.implement, enabled: true }, verify: config.verify ? { ...config.verify, enabled: false } : undefined, subagents: { ...config.subagents, enabled: false } };
    } else if (config.flow === 'review') {
      const { flow: _flow, ...rest } = config;
      config = rest as WorkflowConfig;
    }
    if (!config.plan.enabled && !config.implement.enabled) throw new Error(L('至少要啟用一個階段', 'Enable at least one stage'));
    // A pre-approval is never inherited by follow-ups or edits; only continueDenied() sets one.
    // (An extra folder this conversation had may be gone by now: the agents do without it, as in updateConfig.)
    const had = this.runs.get(config.continueFrom ?? config.replaces ?? '')?.config.extraDirs;
    config = { ...config, extraDirs: checkExtraDirs(config.extraDirs, config.cwd, had), preApproved: undefined };
    // Auto mode while some sign-in check still runs (right after Aivenue starts): the roles are picked when the run
    // begins (execute), once the checks have settled, instead of failing for "no provider is ready".
    const assignLater = config.assignment?.mode === 'auto' && this.d.registry.list().some((p) => this.unsettled(p));
    const assignment = config.assignment?.mode === 'auto' && !assignLater ? this.autoAssignment(config) : undefined;
    if (assignment) config = this.applyAssignment(config, assignment);
    // One workflow at a time per conversation: two windows sending a follow-up together (or one sent again) must not
    // start two on the same conversation and folder. The first is running by the time the second arrives.
    const from = config.continueFrom ? this.runs.get(config.continueFrom) : undefined;
    // A follow-up or an edit of a conversation deleted meanwhile (in another window): refused, not started as a new
    // conversation without what came before.
    if (config.continueFrom && !from) throw new Error(L('這段對話已經刪除，不能再接續；請開新對話', 'This chat was deleted and cannot be continued: start a new chat'));
    if (config.replaces && !this.runs.get(config.replaces)) throw new Error(L('這則訊息所在的對話已經刪除，不能再編輯', 'The chat of this message was deleted: it cannot be edited'));
    if (from) {
      const thread = from.config.threadId ?? from.id;
      const busy = [...this.runs.values()].find((r) => r.id !== config.replaces && (r.config.threadId ?? r.id) === thread && (r.status === 'running' || r.status === 'paused' || r.status === 'waiting_human'));
      if (busy) throw new Error(L('這段對話已經有一則訊息在處理中，請等它結束或先停止它', 'This chat already has a message being handled: wait for it or stop it first'));
    }
    const id = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14) + '-' + randomUUID().slice(0, 6);
    const attachments = this.d.attachments.adopt(id, config.attachments);
    // A follow-up stays in its conversation (one sidebar entry) and goes on from the message it continues.
    const prev = config.continueFrom ? this.runs.get(config.continueFrom) : undefined;
    // An edited message stays in the conversation of the one it replaces.
    const replaced = config.replaces ? this.runs.get(config.replaces) : undefined;
    const threadId = prev ? prev.config.threadId ?? prev.id : replaced ? replaced.config.threadId ?? replaced.id : config.threadId;
    const run: WorkflowRun = {
      id,
      host: this.d.store.host,
      assignment,
      config: { ...config, threadId, attachments, title: config.title?.trim() || config.goal.trim().split('\n')[0].slice(0, 60) },
      status: 'running',
      createdAt: now(),
      updatedAt: now(),
      stages: {
        plan: { key: 'plan', status: 'pending', rounds: [], roundLimit: roundLimitOf(config.plan.maxRounds) },
        implement: { key: 'implement', status: 'pending', rounds: [], roundLimit: roundLimitOf(config.implement.maxRounds) },
        ...(config.verify?.enabled ? { verify: { key: 'verify' as const, status: 'pending' as const, rounds: [], roundLimit: 999 } } : {}),
      },
      lastProgressAt: now(),
      steps: [],
      agents: {},
      log: [],
      projectMemory: { mode: config.memory?.mode ?? 'full', picks: [], given: {}, injectedTokens: 0, queued: 0 },
    };
    // The follow-up's notes, the user's earlier words and the rest go in now (and are saved with the run); which CLI
    // conversations go on depends on each role's provider, so with the roles picked later, that waits for them.
    if (prev) this.carryState(prev, run);
    // One that was interrupted does not go on any more: what it still asked the user goes to its list.
    if (prev && this.closeApprovals(prev)) this.touch(prev, prev.updatedAt);
    if (prev && !assignLater) this.carrySessions(prev, run);
    this.runs.set(id, run);
    this.aborts.set(id, new AbortController());
    this.log(run, L(`工作流開始：${run.config.title}`, `Workflow started: ${run.config.title}`));
    const execution = this.execute(run).finally(() => this.executions.delete(id));
    this.executions.set(id, execution);
    if (config.replaces) {
      const old = this.runs.get(config.replaces);
      if (old) {
        old.replacedBy = id;
        this.closeApprovals(old);
        this.touch(old);
      }
    }
    return run;
  }

  // ---------- resume after Aivenue restarted ----------

  /**
   * Where an interrupted workflow goes on: the stage that was running, without the round that was cut off. A round the
   * reviewer sent back keeps its review, so the author goes straight to fixing it; a submitted round without a review
   * is handed back to the author to confirm. Goal verification measures again. Undefined: it cannot go on (an independent
   * review whose report is in but was no result). `lost`: its work went with the isolated copy the user discarded.
   */
  private resumePoint(run: WorkflowRun, lost = false): ResumeFrom | undefined {
    // Independent review: a finished review is the result; one cut off starts again, still as the reviewer.
    if (run.config.review) {
      const st = run.stages.implement;
      if (st.rounds.at(-1)?.review) return st.status === 'approved' ? { stage: 'done' } : undefined;
      if (st.rounds.length) st.rounds.pop();
      return { stage: 'implement', entry: { resumed: true, prompt: () => P.resumeAfterRestartPrompt({}) } };
    }
    const order = (['plan', 'implement', 'verify'] as const).filter((k) => (k === 'verify' ? run.config.verify?.enabled : run.config[k].enabled));
    // Switched off since: it is over, as runStage and runVerify leave it.
    for (const k of ['plan', 'verify'] as const) {
      const st = run.stages[k];
      if (st && !order.includes(k) && (st.status === 'running' || st.status === 'pending')) st.status = k === 'plan' && run.plan ? 'approved' : 'skipped';
    }
    // (A verification that sent the work back is over: who has to go on may still wait for its account, not started yet.)
    const sentBack = (run.stages.verify?.rounds.at(-1)?.route?.to ?? 'done') !== 'done';
    const running = order.filter((k) => run.stages[k]?.status === 'running' && !(k === 'verify' && sentBack));
    // Several "running" (a re-plan after an earlier implementation): the one whose newest round started last.
    let stage = running.sort((a, b) => this.lastStart(run, b) - this.lastStart(run, a))[0] ?? order.find((k) => run.stages[k]?.status === 'pending');
    // It is done again, whatever was found about it.
    if (lost && stage !== 'plan' && run.stages.implement.rounds.length) {
      if (!run.stages.implement.rounds.at(-1)!.review) run.stages.implement.rounds.pop();
      return { stage: 'implement', entry: afterRestart({}) };
    }
    if (!stage) {
      // Sent back by the verification, and nobody took it up since: planning was switched off while the planner was at it.
      const last = Object.values(run.agents).filter((a) => a.stage && a.stage !== 'plan' && !a.parentId).at(-1);
      const again = last?.stage === 'verify' && order.includes('implement') ? this.backToWork(run) : undefined;
      if (again) return { stage: 'implement', entry: afterRestart({ sentBack: again.prompt(false), revise: again.prompt() }) };
      return { stage: order.includes('verify') ? 'verify' : 'done' };
    }
    if (stage === 'verify') {
      const st = run.stages.verify!;
      if (st.rounds.length && !st.rounds[st.rounds.length - 1].verification) st.rounds.pop();
      return { stage };
    }
    const st = run.stages[stage];
    const last = st.rounds[st.rounds.length - 1];
    // Not started yet: it starts as it normally would.
    if (!last) return { stage };
    const { humanGate, reviewer } = run.config[stage];
    if (humanGate && (last.review ? last.review.verdict === 'approve' : !reviewer && last.submission)) return { stage, entry: { ...afterRestart({}), atGate: true } };
    if (last.review?.verdict === 'approve') {
      // It was approved: go on with the next stage.
      st.status = 'approved';
      const next = order[order.indexOf(stage) + 1];
      if (!next) return { stage: 'done' };
      stage = next;
      // It had been implemented before: this plan is a revised one, to be done on top of the code that is there.
      const revised = next === 'implement' && run.stages.implement.rounds.some((r) => r.submission);
      return next === 'verify' ? { stage } : { stage, entry: afterRestart({ sentBack: revised ? P.implementRevisedPrompt(run.plan, false) : undefined }) };
    }
    const revise = (review: Review, alone?: boolean) => (stage === 'plan' ? P.planRevisePrompt(run.config, review, undefined, alone) : P.fixPrompt(review, undefined, alone));
    if (last.review) return { stage, entry: afterRestart({ sentBack: revise(last.review, false), revise: revise(last.review) }) };
    // Cut off before its review: the round starts again, and the author confirms what it had submitted.
    st.rounds.pop();
    // (A round saved before 0.4.4 does not say what had sent it back: the review before it does.)
    const before = st.rounds.at(-1)?.review;
    return { stage, entry: afterRestart({ sentBack: last.sentBack ?? (before?.verdict === 'revise' ? revise(before, false) : undefined), submitted: last.submission?.summary }) };
  }

  /**
   * The stage a stopped workflow stopped in: stopping marks the running stage and the ones still to come "cancelled",
   * so it is the one whose newest round started last. Only the newest message of a conversation goes on.
   */
  private stoppedStage(run: WorkflowRun): StageKey | 'verify' | undefined {
    if (run.status !== 'cancelled' || run.replacedBy) return undefined;
    const thread = run.config.threadId ?? run.id;
    if ([...this.runs.values()].some((r) => (r.config.threadId ?? r.id) === thread && r.createdAt > run.createdAt)) return undefined;
    const cut = (['plan', 'implement', 'verify'] as const).filter((k) => run.stages[k]?.status === 'cancelled');
    return [...cut].sort((a, b) => this.lastStart(run, b) - this.lastStart(run, a))[0];
  }

  /** When an agent of this stage last started. (A round names its agent only once that turn is over: not the one cut off.) */
  private lastStart(run: WorkflowRun, stage: PhaseKey): number {
    return Math.max(0, ...Object.values(run.agents).map((a) => (a.stage === stage ? (a.startedAt ?? 0) : 0)));
  }

  /**
   * Go on with a workflow from where it stopped: one Aivenue's restart interrupted, or one that was stopped (by the
   * user, or by an Aivenue before 0.2.4 closing, which saved its paused and running workflows as stopped).
   */
  resumeInterrupted(id: string): WorkflowRun {
    const run = this.runs.get(id);
    if (!run) throw new Error(L('找不到工作流', 'Workflow not found'));
    const stopped = this.stoppedStage(run);
    if ((run.status !== 'interrupted' && !stopped) || this.executions.has(id)) throw new Error(L('只有已中斷或已停止的工作流可以接續', 'Only an interrupted or stopped workflow can be resumed'));
    this.assertCopyFree(id);
    if (run.worktree?.state === 'active' && !isCopy(run.worktree.path)) {
      // Deleted in part, or without its link: what is done in it could never be applied or kept. What it holds stays where it is.
      const at = run.worktree.path;
      run.config.cwd = run.worktree.origCwd;
      run.worktree = { ...run.worktree, state: 'discarded' };
      this.log(run, L(`隔離副本已經不完整（例如刪除到一半），所以改在新的隔離副本裡重做${fs.existsSync(at) ? `。原本的資料夾留到你刪除這段對話為止：${at}` : ''}`, `The isolated copy is not whole any more (deleted halfway, for example), so the work is done again in a new one${fs.existsSync(at) ? `. The old folder stays until you delete this chat: ${at}` : ''}`), 'warn', true);
    }
    if (stopped) {
      // Back to how an interruption leaves it: the stage it stopped in was running, the later ones still to come.
      for (const k of ['plan', 'implement', 'verify'] as const) {
        const st = run.stages[k];
        if (st?.status === 'cancelled') st.status = k === stopped ? 'running' : 'pending';
      }
    }
    const wasStopped = !!stopped;
    // It waited for a quota reset: the rest of that comes first (heldUntilReset), and only then the round is taken up again.
    const held = this.heldFor(run);
    const from = held ? undefined : this.resumePoint(run, workLost(run));
    if (!from && !held) throw new Error(L('這個工作流沒有可以接續的階段，請送出新訊息接著做', 'There is no stage to resume; send a new message to go on'));
    // The time since is not time it worked, nor time without progress.
    const idle = Math.max(0, now() - ((stopped ? run.endedAt : run.interruptedAt) ?? now()));
    run.timing = { ...(run.timing ?? { waitingMs: 0 }), idleMs: (run.timing?.idleMs ?? 0) + idle };
    run.lastProgressAt = now();
    run.stoppedAt = undefined;
    run.stopAsked = undefined;
    // (An agent the user stopped: this says how to go on.)
    for (const a of Object.values(run.agents)) delete a.stoppedByUser;
    if (stopped) this.reopenApprovals(run);
    // What a sub-agent waited for counts until then only: the agent that started it goes on now. (Nor is a ruling waited for.)
    if (!held) for (const r of Object.values(run.resets ?? {})) delete r.agentId;
    if (!held && !Object.values(run.resets ?? {}).some((r) => r.at > now())) run.resets = undefined;
    run.status = 'running';
    run.endedAt = undefined;
    run.error = undefined;
    for (const q of Object.values(run.quota ?? {})) delete q.after;
    if (!held) run.resumes = (run.resumes ?? 0) + 1;
    const stage = from && from.stage !== 'done' && run.stages[from.stage];
    if (stage) stage.status = 'running';
    this.aborts.set(id, new AbortController());
    const name = !from ? '' : from.stage === 'plan' ? L('計畫階段', 'planning') : from.stage === 'implement' ? L('實作階段', 'implementation') : L('目標驗收', 'goal verification');
    this.log(
      run,
      held
        ? L(`Aivenue 重新啟動後，繼續等 ${this.providerName(held.account)} 的額度重置（${resetTime(held.at)}）`, `After Aivenue restarted: still waiting for ${this.providerName(held.account)}'s quota to reset (${resetTime(held.at)})`)
        : from!.stage === 'done'
        ? L('開啟的階段都已經做完，沒有要接續的', 'Every stage that is on is done: there is nothing left to resume')
        : wasStopped
        ? L(`從停止的地方接續：${name}`, `Resumed from where it was stopped: ${name}`)
        : L(`Aivenue 重新啟動後，從${name}接續（${run.interruptedFrom === 'paused' ? '原本已暫停' : '原本執行中'}）`, `Resumed after Aivenue restarted, from ${name} (it was ${run.interruptedFrom === 'paused' ? 'paused' : 'running'})`),
      'info',
      true,
    );
    // The review goes back to its author from here (resumePoint), without the ruling that was being made or waited for.
    const last = Object.values(run.agents).filter((a) => a.stage && !a.parentId).at(-1);
    if (last?.role === 'adjudicator' && !run.rulings?.some((x) => x.by === last.id)) this.log(run, L('審查者與作者的爭議還沒有裁定就停下了：不等裁定，維持審查者的意見，由作者繼續修改', "The dispute between the reviewer and the author was not ruled on before this stopped: no ruling is waited for, the reviewer's view stands and the author goes on fixing"), 'warn', true);
    run.interruptedFrom = undefined;
    run.fromCopy = undefined;
    this.touch(run);
    const execution = this.execute(run, from, held).finally(() => this.executions.delete(id));
    this.executions.set(id, execution);
    return run;
  }

  /**
   * At startup: workflows that were running (or waiting for an answer) when Aivenue closed go on by themselves; paused
   * ones wait for the user. Only recent interruptions (a day), the newest message of each conversation, at most three
   * resumes each, so a crash does not loop. One held up by a quota reset the user chose to wait for goes on waiting however
   * long ago that was: no agent of it starts before then. (Where only a sub-agent waits, the agent that started it would.)
   * One opened from the older copy of its record waits for the user: what it did after that is not known. So does one whose
   * agent the user had stopped without saying yet how to go on.
   */
  autoResume(): string[] {
    const latest = new Map<string, WorkflowRun>();
    for (const r of this.runs.values()) {
      const t = r.config.threadId ?? r.id;
      if (!latest.has(t) || latest.get(t)!.createdAt < r.createdAt) latest.set(t, r);
    }
    const resumed: string[] = [];
    for (const r of latest.values()) {
      if (r.status !== 'interrupted' || !r.interruptedFrom || r.interruptedFrom === 'paused' || r.fromCopy) continue;
      // (The main agent that ended last; one still at work was cut off with Aivenue.)
      const last = Object.values(r.agents).filter((a) => !a.parentId && a.role !== 'compactor').sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0)).at(-1);
      if (last?.stoppedByUser) continue;
      if (!this.heldFor(r) && (now() - (r.interruptedAt ?? 0) > 24 * 3600000 || (r.resumes ?? 0) >= 3)) continue;
      try {
        this.resumeInterrupted(r.id);
        resumed.push(r.id);
      } catch (e) {
        this.log(r, L(`自動接續失敗：${(e as Error).message}`, `Automatic resume failed: ${(e as Error).message}`), 'warn', true);
      }
    }
    return resumed;
  }

  // ---------- pause / resume ----------

  /**
   * Paused workflows: agents wait on `gate` before starting. `pending`: messages sent while paused; `note`: with what the
   * user typed when resuming, for the sub-agents the pause stopped (a main agent's words are kept with the run: tellNext).
   */
  private pauses = new Map<string, { gate: Promise<void>; release: () => void; note?: string; pending?: string }>();
  /** What the user said to a sub-agent, handed over when it continues. */
  private agentNotes = new Map<string, string>();
  /** Agents stopped by a pause (not a cancel), to be continued on resume. */
  private pausedAgents = new Set<string>();

  /** Stop the agents working right now and hold new ones until resume(). */
  pause(id: string): void {
    const run = this.runs.get(id);
    if (!run) throw new Error(L('找不到工作流', 'Workflow not found'));
    if (run.status !== 'running') throw new Error(L('只有執行中的工作流可以暫停', 'Only a running workflow can be paused'));
    // (The card of a wait for a quota reset: it comes back when the workflow goes on.)
    run.pending = undefined;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    this.pauses.set(id, { gate, release });
    for (const a of Object.values(run.agents)) {
      if (a.status !== 'running') continue;
      this.pausedAgents.add(a.id);
      this.agentAborts.get(a.id)?.abort();
    }
    run.status = 'paused';
    this.log(run, L('已暫停：正在工作的 agent 已停下，按「繼續」會從原本的進度接著做', 'Paused: working agents stopped; Resume continues where they left off'), 'info', true);
    this.touch(run);
  }

  /** Continue a paused workflow; `note` is passed to the agents that were stopped. */
  resume(id: string, note?: string): void {
    const run = this.runs.get(id);
    const p = this.pauses.get(id);
    if (!run || !p) throw new Error(L('這個工作流沒有暫停', 'This workflow is not paused'));
    this.pauses.delete(id);
    run.status = 'running';
    const said = note?.trim();
    this.log(run, said ? L(`繼續執行，並告訴 agent：${said}`, `Resumed, telling the agents: ${said}`) : L('繼續執行', 'Resumed'), 'info', true);
    this.touch(run);
    this.keepWords(run, said);
    this.tellNext(run, said);
    p.note = [p.pending, said].filter(Boolean).join('\n') || undefined;
    if (p.note) this.tellWaiting(run, p.note, true);
    p.release();
    this.showReset(run);
    this.checkResets();
  }

  /**
   * A message sent while the workflow runs: working agents stop and continue their own conversation with it right
   * away; it also becomes a shared note, so every agent that starts later sees it.
   */
  async interject(id: string, text: string, files: Attachment[] = []): Promise<void> {
    const run = this.runs.get(id);
    if (!run) throw new Error(L('找不到工作流', 'Workflow not found'));
    if (!text.trim() && !files.length) throw new Error(L('訊息是空的', 'The message is empty'));
    if (!['running', 'paused', 'waiting_human'].includes(run.status)) throw new Error(L('這段對話已經結束，請直接送出新訊息', 'This conversation has finished; send a new message instead'));
    // Files sent with the message join the run's attachments (converted like the first message's) and are named in it.
    let added: Attachment[] = [];
    if (files.length) {
      const adopted = this.d.attachments.adopt(run.id, files, run.config.attachments ?? []);
      added = (await this.d.attachments.prepare(adopted)).attachments;
      // Marked "earlier" so the first message does not show them; the mid-run message shows them itself.
      run.config.attachments = [...(run.config.attachments ?? []), ...added.map((a) => ({ ...a, earlier: true }))];
    }
    const listed = added.map((a) => `- ${a.name}: ${a.companion?.path ?? a.path}${a.companion ? ` (Aivenue's readable version of ${a.path})` : ''}`);
    const msg = [text.trim().slice(0, 8000), listed.length ? `The user attached these files; read them:\n${listed.join('\n')}` : ''].filter(Boolean).join('\n\n');
    const sentAt = now();
    (run.userMessages ??= []).push({ ts: sentAt, text: text.trim().slice(0, 8000), attachments: added.length ? added : undefined });
    this.memoryCapture(run, fromUserMessage(run.id, { ts: sentAt, text: text.trim() }));
    this.keepWords(run, msg, sentAt);
    this.tellNext(run, msg);
    const p = this.pauses.get(id);
    if (run.status === 'paused' && p) {
      // Paused: handed over together with whatever the user adds on resume.
      p.pending = [p.pending, msg].filter(Boolean).join('\n');
    } else if (run.status === 'running') {
      this.tellWaiting(run, msg);
      // Stop each working agent; invokePausable continues its own conversation with the message.
      for (const a of Object.values(run.agents)) {
        // (One that answers a question goes on: the agent that asked gets the message.)
        if (a.status !== 'running' || a.role === 'compactor' || a.answersAs) continue;
        if (a.parentId) this.tellNext(run, msg, a);
        this.pausedAgents.add(a.id);
        this.agentAborts.get(a.id)?.abort();
      }
    }
    this.touch(run);
  }

  /**
   * Words of the user for the next turn of the main agent, at work, waiting or still to come; or of a sub-agent (`to`). A
   * main agent's are kept with the run: that turn may be days from now, and Aivenue be started again before.
   */
  private tellNext(run: WorkflowRun, text: string | undefined, to?: AgentRunInfo) {
    if (!text) return;
    if (to?.parentId) this.agentNotes.set(to.id, [this.agentNotes.get(to.id), text].filter(Boolean).join('\n'));
    else run.untold = [run.untold, text].filter(Boolean).join('\n');
  }

  /** The user's words, kept for the agents that start later: a message (`at`: when it was sent), or what they gave with 「繼續」 or at a question. */
  private keepWords(run: WorkflowRun, text: string | undefined, at = now()) {
    if (text) (run.notes ??= []).push({ id: randomUUID().slice(0, 8), agentId: 'user', by: 'USER (sent while you were working — follow it)', text, ts: at });
  }

  private hearsUser = (info: AgentRunInfo) => !info.parentId && !info.answersAs && info.role !== 'compactor';

  /** Whether the user told this agent something it has not read yet. (While the workflow is paused, that comes with 「繼續」.) */
  private toldMore(run: WorkflowRun, info: AgentRunInfo): boolean {
    return this.agentNotes.has(info.id) || (!!run.untold && run.status !== 'paused' && this.hearsUser(info));
  }

  /** That, for the turn that begins now. */
  private takeSaid(run: WorkflowRun, info: AgentRunInfo): string | undefined {
    const said = [this.hearsUser(info) && run.untold, this.agentNotes.get(info.id)].filter(Boolean).join('\n');
    if (this.hearsUser(info)) run.untold = undefined;
    this.agentNotes.delete(info.id);
    return said || undefined;
  }

  /** The user's words for the sub-agents that wait for a quota reset (`jobs`: or for a job, between two turns): each reads them as it goes on. */
  private tellWaiting(run: WorkflowRun, text: string, jobs = false) {
    for (const a of Object.values(run.agents)) if (a.parentId && ((a.resetsAt && (a.status === 'paused' || a.status === 'queued')) || (jobs && this.jobWaits.has(a.id)))) this.tellNext(run, text, a);
  }

  /** Agents asked to answer words of the user that are no message of their own: given with Continue, or typed at a question. */
  private owesReply = new Set<string>();
  /** The user's words in the prompt that is being made for an agent, and those a CLI conversation was told: they do not come with its shared context, too. */
  private telling = new Map<string, string[]>();
  private toldIn = new Map<string, string[]>();

  /** The user's words as an agent reads them in its next turn. */
  private userSays(run: WorkflowRun, info: AgentRunInfo, text: string): string {
    this.telling.set(info.id, [...(this.telling.get(info.id) ?? []), text]);
    if (!run.userMessages?.some((m) => m.text && text.includes(m.text.slice(0, 200)))) this.owesReply.add(info.id);
    return `\n\n${P.userMessagePrompt(text, { planner: info.role === 'executor' && run.config.plan.enabled && !!run.plan })}`;
  }

  /** Wait while the workflow is paused (and `info` is not stopped); returns what the user said meanwhile, for a sub-agent. */
  private async waitIfPaused(run: WorkflowRun, info?: AgentRunInfo): Promise<string | undefined> {
    const p = this.pauses.get(run.id);
    if (!p) return undefined;
    await (info ? this.unlessStopped(info, p.gate) : p.gate);
    this.checkCancelled(run);
    return info?.parentId && !this.stoppedByUser.has(info.id) ? p.note : undefined;
  }

  /** Stop an agent for good. */
  private markStopped(id: string) {
    this.stoppedByUser.add(id);
    for (const told of [...(this.stopHooks.get(id) ?? [])]) told();
  }

  /** `told` runs once the agent is stopped; the result takes that back. */
  private onStop(id: string, told: () => void): () => void {
    const hooks = this.stopHooks.get(id) ?? new Set();
    this.stopHooks.set(id, hooks.add(told));
    return () => {
      hooks.delete(told);
      if (!hooks.size) this.stopHooks.delete(id);
    };
  }

  /** What `p` gives, or undefined as soon as the agent is stopped. */
  private async unlessStopped<T>(info: AgentRunInfo, p: Promise<T>): Promise<T | undefined> {
    let off: (() => void) | undefined;
    const stopped = new Promise<undefined>((r) => (this.stoppedByUser.has(info.id) ? r(undefined) : (off = this.onStop(info.id, () => r(undefined)))));
    try {
      return await Promise.race([p, stopped]);
    } finally {
      off?.();
    }
  }

  /** The result of a turn that did not start (or go on), because its agent was stopped. */
  private stoppedTurn(lastSeq = 0): RunAgentResult {
    return { lastSeq, exitCode: null, finalText: '', error: L('已停止', 'Stopped'), resumed: false };
  }

  /** Words its CLI had not read when the turn ended: told again, before what the user said since. */
  private tellAgain(run: WorkflowRun, info: AgentRunInfo, words: string) {
    const since = this.takeSaid(run, info);
    this.tellNext(run, words, info);
    this.tellNext(run, since, info);
  }

  /**
   * invoke(), surviving pauses: an agent stopped by a pause waits for resume and then continues its own
   * session (or starts the same turn again when the CLI cannot resume). What a turn was to say and its CLI had not read,
   * because it was cut off before the model answered, is said again.
   */
  private async invokePausable(run: WorkflowRun, info: AgentRunInfo, prompt: string, mode: 'write' | 'readonly', resume?: string, seqStart?: number, o: { fresh?: string; goesOn?: boolean } = {}): Promise<RunAgentResult> {
    await this.waitIfPaused(run, info);
    // Its account is at a usage cap the user set: the user decides first (it may move to another provider).
    if (await this.capGate(run, info)) resume = undefined;
    // Stopped while it waited there: it does not start.
    if (this.stoppedByUser.has(info.id)) return this.stoppedTurn(seqStart);
    // What the user told it while it waited there, or before it began.
    let first = this.takeSaid(run, info);
    // A prompt that only continues a conversation says too little once that one is gone (moved to another provider).
    const start = () => (resume ? prompt : (o.fresh ?? prompt)) + (first ? this.userSays(run, info, first) : '');
    let res = await this.invoke(run, info, start(), mode, resume, seqStart, o.goesOn);
    // (Failed before it read that: the next try gets it.)
    if (first && unread(res)) {
      this.tellAgain(run, info, first);
      first = undefined;
    }
    // Its CLI has read the prompt, in the conversation that goes on; and it still has to read that the plan was updated.
    let begun = false;
    let planNews = false;
    while (this.pausedAgents.delete(info.id) && !this.aborted(run)) {
      info.status = 'paused';
      this.touch(run);
      // Stopped at a usage cap: moved to another provider, it starts the turn over in a fresh conversation there.
      let moved = await this.capGate(run, info);
      // It only waited for a sub-agent that waits itself, for the user or a quota reset: it goes on with that one.
      await this.untilChildGoesOn(run, info);
      // It asked the user something: the user decides (as long as they need), then it goes on with the answer.
      const question = this.questions.get(info.id);
      this.questions.delete(info.id);
      const answer = question ? await this.askUserFor(run, info, question) : undefined;
      const paused = await this.waitIfPaused(run, info);
      // (That may have taken hours, and others use its account.)
      if (!this.stoppedByUser.has(info.id) && (await this.capGate(run, info))) moved = true;
      if (moved) resume = undefined;
      // Stopped while it waited for any of these: what it said in the turn that was cut off is not its result.
      if (this.stoppedByUser.has(info.id)) return { ...res, error: L('已停止', 'Stopped') };
      const said = this.takeSaid(run, info);
      const again = this.startsOver(run, info);
      if (again) resume = undefined;
      // (One that answers a question goes on with that: the agent that asked gets the user's message.)
      const note = info.answersAs ? undefined : [said, paused].filter(Boolean).join('\n') || undefined;
      // A conversation its CLI had not begun is begun anew. (`answered` is only said of a turn whose CLI was started.)
      if (res.answered === false && !res.resumed) info.sessionId = res.sessionId = undefined;
      const session = moved || again ? undefined : (res.sessionId ?? info.sessionId);
      begun = !!session && (begun || !unread(res));
      const spec = this.d.registry.get(info.provider);
      const canResume = !!(session && spec?.run.resume && spec.capabilities?.resume !== false);
      // It replied that the message changes the plan: the planner updates it, then this agent goes on with that.
      const amend = this.amendFor.get(info.id);
      this.amendFor.delete(info.id);
      const updated: boolean = amend ? await this.amendPlan(run, amend) : planNews;
      if (updated) this.tellNext(run, note);
      const extra = updated ? `\n\n${P.planUpdatedPrompt(run.plan)}` : note ? this.userSays(run, info, note) : '';
      const since = now();
      res = question && answer !== undefined
        ? canResume
          ? await this.invoke(run, info, P.userAnswerPrompt(question.question, answer) + extra, mode, session, res.lastSeq, true)
          : await this.invoke(run, info, `${start()}\n\n${P.userAnswerPrompt(question.question, answer)}${extra}`, mode, resume, res.lastSeq)
        : canResume
        ? await this.invoke(run, info, (updated ? '' : begun ? P.resumeAfterPause() : prompt) + extra, mode, session, res.lastSeq, begun || o.goesOn)
        : await this.invoke(run, info, start() + extra, mode, resume, res.lastSeq);
      if (note && !updated) this.autoReply(run, info, since);
      planNews = updated && unread(res);
      const words = [question && answer !== undefined && `Their answer to your question "${question.question}": ${answer}`, !updated && note].filter(Boolean).join('\n');
      if (words && unread(res)) this.tellAgain(run, info, words);
    }
    return res;
  }

  /**
   * Whether a role goes on in its CLI conversation from the round before. Off by default: each turn starts a new one
   * with the brief and the newest of the conversation log, so a loop of many rounds does not resend its whole history
   * with every model call. (A turn that was paused, asked the user or failed still goes on in its own conversation.)
   */
  private keepsSessions(run: WorkflowRun): boolean {
    return run.config.context?.keepSessions === true;
  }

  // ---------- project memory (docs/memory-phase1.md) ----------

  private memStores = new Map<string, MemoryStore>();
  /** One memory write at a time per workflow, in the order things happened. */
  private memChains = new Map<string, Promise<unknown>>();
  private memSeen = new Set<string>();
  /**
   * The lease a workflow holds while it may still queue candidates: other workflows leave its candidates alone (it may
   * yet take them back); a workflow whose lease nobody holds ended or crashed, and its candidates are applied.
   */
  private memLeases = new Map<string, { release: () => Promise<void> }>();
  /** Each agent's latest reads and commands, with the files' hashes as they were when Aivenue saw them. */
  private memEvidence = new Map<string, MemoryEvidence[]>();

  private memStore(projectId: string): MemoryStore {
    let s = this.memStores.get(projectId);
    if (!s) this.memStores.set(projectId, (s = new MemoryStore(this.d.dataDir, projectId)));
    return s;
  }

  private leaseName = (runId: string) => lockName(this.d.dataDir, `wf-${runId}`);

  /** Run a memory write after the ones before it; a failure is logged once and never stops the workflow. */
  private memoryQueue(run: WorkflowRun, fn: (store: MemoryStore) => Promise<unknown>) {
    const mem = run.projectMemory;
    if (!mem?.projectId || mem.mode !== 'full' || mem.error) return;
    const store = this.memStore(mem.projectId);
    const next = (this.memChains.get(run.id) ?? Promise.resolve())
      .then(() => (run.projectMemory?.mode === 'full' ? fn(store) : undefined))
      .catch((e) => this.log(run, L(`專案記憶寫入失敗：${(e as Error).message}`, `Writing the project memory failed: ${(e as Error).message}`), 'warn'));
    this.memChains.set(run.id, next);
  }

  private memoryCapture(run: WorkflowRun, list: MemoryCandidate[]) {
    if (!list.length) return;
    this.memoryQueue(run, async (store) => {
      for (const c of list) await store.enqueue(c);
      if (run.projectMemory) run.projectMemory.queued += list.length;
    });
  }

  /** An agent's fact or decision note becomes a candidate, with the reads and commands of its own it mentions as evidence. */
  private memoryNote(run: WorkflowRun, info: AgentRunInfo, note: SharedNote) {
    const cand = fromNote(run.id, { ...note, by: this.label(info) });
    if (!cand) return;
    const text = note.text.toLowerCase();
    const cited = (this.memEvidence.get(info.id) ?? []).filter((e) =>
      e.files?.length ? e.files.some((f) => text.includes(path.basename(f.path).toLowerCase())) : e.kind === 'command' && text.includes(e.summary.toLowerCase().slice(0, 40)),
    );
    if (cited.length) cand.evidence = cited.slice(-5);
    this.memoryCapture(run, [cand]);
  }

  /**
   * A finished read or command: kept as evidence (files hashed now, as Aivenue saw it), and checked against the
   * memories' check commands. Its time and reference are the event's own, so a retry is the same event.
   */
  private memoryToolEvent(run: WorkflowRun, info: AgentRunInfo, e: AgentEvent) {
    const t = e.tool!;
    const ref = `${run.id}:${info.id}:${t.id}`;
    if (this.memSeen.has(ref)) return;
    this.memSeen.add(ref);
    const mem = run.projectMemory;
    const command = (t.title || t.input || '').trim();
    if (!command || !mem?.checkoutId || !mem.checkoutRoot || mem.mode !== 'full') return;
    const { checkoutId, checkoutRoot } = mem;
    const read = t.category === 'read' ? command : fileReadOf(command);
    const rel = read ? path.relative(checkoutRoot, path.resolve(run.config.cwd, read)).replace(/\\/g, '/') : undefined;
    const files = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? fingerprint(checkoutRoot, [rel]) : undefined;
    const list = this.memEvidence.get(info.id) ?? [];
    list.push({ eventRef: ref, kind: files ? 'file_read' : 'command', checkoutId, files, summary: command.slice(0, 200) });
    this.memEvidence.set(info.id, list.slice(-30));
    if (t.category === 'command') this.memoryQueue(run, (store) => recordEvent(store, checkoutId, checkoutRoot, { kind: 'command', ref, command, status: t.status === 'ok' ? 'ok' : 'error', at: e.ts }));
  }

  /**
   * Find the project, apply what ended or crashed workflows left in the queue (never a running one's), and pick this
   * workflow's memories. Read-only only looks the project up: it creates nothing.
   */
  private async memoryStart(run: WorkflowRun, fresh: boolean) {
    const mem = (run.projectMemory ??= { mode: 'full', picks: [], given: {}, injectedTokens: 0, queued: 0 });
    if (mem.mode === 'off') return;
    try {
      const store = await this.memoryOpen(run, mem.mode);
      if (!store) return; // read only, and this folder has no memory yet
      if (fresh && !mem.picks.length) mem.picks = pickMemories(store.list(), run.config.goal);
      if (fresh) this.memoryCapture(run, fromUserMessage(run.id, { ts: run.createdAt, text: run.config.goal }));
      if (mem.picks.length) this.log(run, L(`專案記憶：這次選了 ${mem.picks.length} 條過去留下的記憶，依角色帶給各 agent`, `Project memory: ${mem.picks.length} memories from earlier workflows picked, given to each agent by role`), 'info');
    } catch (e) {
      mem.error = (e as Error).message;
      this.log(run, L(`專案記憶無法使用，這次不帶入也不寫入：${mem.error}`, `Project memory is unavailable; this workflow neither reads nor writes it: ${mem.error}`), 'warn', true);
    }
  }

  /**
   * Find the workflow's project. For "full" (writing): create it if needed, take the workflow's lease, and apply
   * what ended or crashed workflows left queued (never a running one's). For "readonly": only look it up.
   */
  private async memoryOpen(run: WorkflowRun, mode: MemoryMode): Promise<MemoryStore | undefined> {
    const mem = run.projectMemory!;
    const id = mode === 'full' ? await resolveProject(this.d.dataDir, run.config.cwd) : findProject(this.d.dataDir, run.config.cwd);
    if (!id) return undefined;
    Object.assign(mem, { projectId: id.projectId, checkoutId: id.checkoutId, checkoutRoot: id.checkoutRoot, error: undefined });
    const store = this.memStore(id.projectId);
    if (mode !== 'full') return store;
    // A checker may hold the name for a moment: try a few times.
    for (let i = 0; i < 20 && !this.memLeases.has(run.id); i++) {
      const lease = await holdOsLock(this.leaseName(run.id));
      if (lease) this.memLeases.set(run.id, lease);
      else await new Promise((r) => setTimeout(r, 50));
    }
    if (!this.memLeases.has(run.id)) throw new Error("could not take this workflow's memory lease");
    const ended = new Set<string>();
    for (const wf of store.queuedWorkflows()) if (wf !== run.id && !(await isOsLockHeld(this.leaseName(wf)))) ended.add(wf);
    if (ended.size) await store.processQueue({ workflows: (wf) => ended.has(wf) });
    return store;
  }

  /** What a goal verification rests on, hashed now (when it starts): the goal's data paths, or the whole checkout. */
  private verifyBasis(run: WorkflowRun): { path: string; hash: string }[] | undefined {
    const root = run.projectMemory?.checkoutRoot;
    if (!root) return undefined;
    const rel = (run.plan?.goal?.data ?? [])
      .map((p) => path.relative(root, path.resolve(run.config.cwd, p)).replace(/\\/g, '/'))
      .filter((p) => p && !p.startsWith('..') && !path.isAbsolute(p));
    return fingerprint(root, rel.length ? rel : [WHOLE_CHECKOUT]);
  }

  /** What this agent conversation gets from the memory (a resumed one: what changed; after its CLI compacted it: a short recap). */
  private memoryFor(run: WorkflowRun, info: AgentRunInfo, resume?: string, compacted = false): string {
    const mem = run.projectMemory;
    if (!mem?.projectId || mem.mode === 'off' || mem.error) return '';
    try {
      const before = resume ? Object.values(run.agents).find((a) => a.id !== info.id && a.sessionId === resume && mem.given[a.id]) : undefined;
      const previous = resume ? (mem.given[info.id] ?? (before ? mem.given[before.id] : undefined)) : undefined;
      const inj = injectionFor(this.memStore(mem.projectId), mem, info.role, previous, { compacted });
      mem.given[info.id] = inj.given;
      mem.injectedTokens += inj.tokens;
      mem.leftOut = inj.leftOut;
      if (inj.injected.length) this.memoryQueue(run, (store) => store.countInjected(inj.injected));
      return inj.text;
    } catch (e) {
      this.log(run, L(`專案記憶讀取失敗：${(e as Error).message}`, `Reading the project memory failed: ${(e as Error).message}`), 'warn');
      return '';
    }
  }

  /** Apply what this workflow queued (only its own), mark the practices its passed verification produced as verified here, and let go of its lease. */
  private async memoryEnd(run: WorkflowRun) {
    const mem = run.projectMemory;
    try {
      if (!mem?.projectId || mem.mode !== 'full' || mem.error) return;
      await (this.memChains.get(run.id) ?? Promise.resolve());
      this.memChains.delete(run.id);
      const store = this.memStore(mem.projectId);
      const r = await store.processQueue({ workflows: (wf) => wf === run.id });
      const vr = [...(run.stages.verify?.rounds ?? [])].reverse().find((x) => x.verification);
      const v = vr?.verification;
      const goal = run.plan?.goal;
      // Only with what it rested on, taken when it started: re-hashing now could vouch for another version.
      if (vr && v?.fingerprint?.length && goal && mem.checkoutId && mem.checkoutRoot) {
        const goalVersion = goalVersionOf(goal);
        for (const m of v.metrics)
          await recordEvent(store, mem.checkoutId, mem.checkoutRoot, { kind: 'verification', ref: `${run.id}:verify:${goalVersion}:${vr.n}:${m.id}`, workflowId: run.id, goalVersion, metricId: m.id, met: m.met && v.outcome === 'met', stale: !!v.stale, value: m.value, at: v.evidence?.at ?? run.endedAt ?? now(), files: v.fingerprint });
      }
      const all = store.list();
      const added = r.added.map((id) => all.find((m) => m.id === id)).filter(Boolean) as ProjectMemory[];
      const active = added.filter((m) => m.lifecycle === 'active').length;
      if (added.length || r.merged.length) this.log(run, L(`專案記憶：新增 ${active} 條、候選 ${added.length - active} 條（待你在記憶頁核准）、補充 ${r.merged.length} 條既有記憶的來源`, `Project memory: ${active} added, ${added.length - active} candidates (for you to approve), sources added to ${r.merged.length}`), 'info', true);
    } catch (e) {
      this.log(run, L(`專案記憶整理失敗（候選仍保留，下次再處理）：${(e as Error).message}`, `Saving the project memory failed (the candidates stay queued for next time): ${(e as Error).message}`), 'warn', true);
    } finally {
      for (const a of Object.values(run.agents)) this.memEvidence.delete(a.id);
      const lease = this.memLeases.get(run.id);
      this.memLeases.delete(run.id);
      await lease?.release().catch(() => undefined);
    }
  }

  /** Switch a workflow's memory mode. Leaving "full" takes back what it queued; what agents were already given stays given. */
  async setMemoryMode(id: string, mode: MemoryMode) {
    const run = this.runs.get(id);
    if (!run) throw new Error('workflow not found');
    const now = () => void (run.config.memory = { ...run.config.memory, mode });
    const mem = (run.projectMemory ??= { mode: 'full', picks: [], given: {}, injectedTokens: 0, queued: 0 });
    const was = mem.mode;
    if (mode === 'full' && was !== 'full') {
      // Writing starts only once the project exists and this workflow holds its lease (others then leave its
      // candidates alone); until then the mode stays as it was. A workflow that started without memory picks now.
      const store = await this.memoryOpen(run, 'full');
      if (store && !mem.picks.length && was === 'off') mem.picks = pickMemories(store.list(), run.config.goal);
      mem.mode = 'full';
      now();
      this.log(run, L('記憶模式改為「完整」：之後的對話會帶入記憶，並寫入新的候選', 'Memory mode set to full: later conversations get the memory and new candidates are written'), 'info', true);
      this.touch(run);
      return mem;
    }
    if (mode === 'readonly' && was === 'off' && !mem.projectId) {
      const store = await this.memoryOpen(run, 'readonly');
      if (store && !mem.picks.length) mem.picks = pickMemories(store.list(), run.config.goal);
    }
    mem.mode = mode;
    now();
    if (was === 'full' && mode !== 'full' && mem.projectId) {
      await (this.memChains.get(run.id) ?? Promise.resolve());
      const dropped = await this.memStore(mem.projectId).dropQueued(run.id);
      this.log(run, L(`記憶模式改為「${mode === 'off' ? '完全不用' : '只讀'}」：取回 ${dropped} 筆尚未寫入的候選。已經給 agent 的記憶無法收回，只影響之後的對話。`, `Memory mode set to ${mode === 'off' ? 'off' : 'read only'}: ${dropped} queued candidates taken back. What agents were already given stays given; this applies to later conversations.`), 'info', true);
    }
    this.touch(run);
    return mem;
  }

  // ---------- the memory page (docs/memory-phase1.md §9) ----------

  private memProject(projectId: string) {
    const p = listProjects(this.d.dataDir).find((x) => x.id === projectId);
    if (!p) throw new Error(L('找不到這個專案', 'Project not found'));
    return p;
  }

  memoryProjects(): MemoryProjectInfo[] {
    return listProjects(this.d.dataDir).map((p) => {
      const counts: Record<MemoryLifecycle, number> = { candidate: 0, active: 0, superseded: 0, archived: 0 };
      for (const m of this.memStore(p.id).list()) counts[m.lifecycle]++;
      return { id: p.id, label: p.label, kind: p.kind, key: p.key, counts };
    });
  }

  /** Every memory of a project, with its state in each checkout seen so far. */
  memoryList(projectId: string): MemoryView[] {
    const p = this.memProject(projectId);
    const store = this.memStore(projectId);
    const states = (p.checkouts ?? []).map((c) => ({ ...c, stored: store.checkoutStates(c.id) }));
    return store.list().map((m) => ({
      ...m,
      states: states.map((c) => {
        const d = stateDetail(m, c.id, c.root, c.stored[m.id]);
        return { checkoutId: c.id, root: c.root, state: d.state, why: d.why, lastVerifiedAt: c.stored[m.id]?.lastVerifiedAt };
      }),
    }));
  }

  /** The user's change (approve, edit, lock, archive…): refused when it changed since the page read it. */
  memoryUpdate(projectId: string, id: string, patch: MemoryPatch, version?: number) {
    this.memProject(projectId);
    return this.memStore(projectId).update(id, patch, { byUser: true, version });
  }

  /** Forget it for good. Its workflows' own records stay: they are named so the user can delete those too. */
  async memoryDelete(projectId: string, id: string): Promise<{ workflows: string[] }> {
    this.memProject(projectId);
    const store = this.memStore(projectId);
    const m = store.get(id);
    if (!m) throw new Error(L('找不到這條記憶', 'Memory not found'));
    const workflows = [...new Set(m.sources.map((s) => s.workflowId.replace(/^ui:/, '')))].filter((w) => this.runs.has(w));
    await store.delete(id);
    return { workflows };
  }

  memoryRelink(projectId: string, cwd: string) {
    return relinkProject(this.d.dataDir, projectId, cwd);
  }

  /**
   * The user's "remember this" on a message or a note: an instruction, in force at once. It is queued under a
   * workflow id of its own (no lease), so applying it never applies a running workflow's candidates.
   */
  /**
   * Each save is a request of its own: `request` (an id and time the page fixes when the user presses Save) names it,
   * so a retry of that save is the same request and a later save of edited text is a new one. Where it was saved
   * from (a message, a note) is kept as evidence, not as its source: deleting one remembered text must not stop
   * the user from deliberately remembering something from the same message again.
   */
  async memoryRemember(workflowId: string, text: string, from: { noteId?: string; ts?: number; request?: { id: string; at: number } } = {}) {
    const run = this.runs.get(workflowId);
    if (!run) throw new Error('workflow not found');
    const body = text.trim().slice(0, 1000);
    if (!body) throw new Error(L('沒有內容可以記住', 'Nothing to remember'));
    const id = await resolveProject(this.d.dataDir, run.config.cwd);
    const store = this.memStore(id.projectId);
    const request = from.request ?? { id: randomUUID(), at: now() };
    const source = { workflowId: `ui:${workflowId}`, eventRef: `remember:${request.id}`, ts: request.at, by: 'user' };
    const opId = `${source.workflowId}:remember:${request.id}`;
    const where = from.noteId ? `note:${from.noteId}` : `message:${from.ts ?? run.createdAt}`;
    await store.enqueue({ opId, kind: 'instruction', text: body, source, evidence: [{ eventRef: `${workflowId}:${where}`, kind: 'user_message', summary: `the user chose to remember this (from ${where})` }], lifecycle: 'active', approvedBy: 'user', explicit: true });
    const r = await store.processQueue({ workflows: (wf) => wf === source.workflowId });
    // A retry of a save that already went through finds nothing new to apply: it was added then.
    const outcome = r.byOp[opId] ?? (store.list().some((m) => m.sources.some((s) => s.eventRef === source.eventRef)) ? { status: 'added' as const, memoryId: store.list().find((m) => m.sources.some((s) => s.eventRef === source.eventRef))!.id } : { status: 'rejected' as const });
    if (outcome.status === 'conflict') throw new Error(L('這次儲存的請求和先前的不一致，請重新按一次「記住」', 'This save does not match the earlier one: press Remember again'));
    const said = {
      added: L('已記住：之後在這個專案的工作流會帶入這條指示', 'Remembered: later workflows in this project get this instruction'),
      merged: L('已記住：和既有的一條記憶相同，已併入它', 'Remembered: it matches an existing memory and was added to it'),
      held: L('還沒記住：相同內容的記憶被你鎖定了，解鎖後才會併入', 'Not yet: a memory with the same text is locked; it goes in once you unlock it'),
      rejected: L('沒有記住：被既有的刪除紀錄擋下', 'Not remembered: a deletion record blocked it'),
    }[outcome.status];
    this.log(run, said, outcome.status === 'added' || outcome.status === 'merged' ? 'info' : 'warn', true);
    return { ...outcome, message: said };
  }

  /** Where a workflow's tokens and time went (observation only, docs/workflow-efficiency-plan.md A2). */
  costOf(workflowId: string): CostBreakdown {
    const run = this.runs.get(workflowId);
    if (!run) throw new Error('workflow not found');
    return costBreakdown(run);
  }

  /** What a workflow picked and gave each agent. */
  memoryForRun(workflowId: string): RunMemoryView {
    const run = this.runs.get(workflowId);
    if (!run) throw new Error('workflow not found');
    const mem = run.projectMemory;
    const base: RunMemoryView = { mode: mem?.mode ?? 'full', projectId: mem?.projectId, error: mem?.error, picks: [], given: [], leftOut: [], injectedTokens: mem?.injectedTokens ?? 0, queued: mem?.queued ?? 0 };
    if (!mem?.projectId) return base;
    const store = this.memStore(mem.projectId);
    const states = mem.checkoutId ? store.checkoutStates(mem.checkoutId) : {};
    const textOf = (id: string) => store.get(id)?.text;
    base.picks = mem.picks.map((p) => {
      const m = store.get(p.memoryId);
      if (!m || m.lifecycle !== 'active') return { memoryId: p.memoryId, gone: true };
      const state = mem.checkoutId && mem.checkoutRoot ? stateDetail(m, mem.checkoutId, mem.checkoutRoot, states[m.id]).state : undefined;
      return { memoryId: m.id, kind: m.kind, text: m.text, state, updated: memoryContentDigest(m) !== p.contentDigest };
    });
    base.given = Object.entries(mem.given)
      .filter(([, g]) => g.length)
      .map(([agentId, g]) => ({ agentId, label: run.agents[agentId] ? this.label(run.agents[agentId]) : agentId, memoryIds: g.map((x) => x.memoryId) }));
    base.leftOut = (mem.leftOut ?? []).map((x) => ({ ...x, text: textOf(x.memoryId) }));
    return base;
  }

  /** Questions agents asked the user with ask_user, answered once their turn has stopped. */
  private questions = new Map<string, { question: string; options: string[] }>();
  /** One question at a time per workflow (sub-agents may ask while another waits). */
  private askLocks = new Map<string, Promise<unknown>>();
  /** Agents that go on only once the user has answered: a question of their own or about their account, or one of the sub-agent they wait for. */
  private asking = new Set<string>();

  /** Runs `fn` once no other question of this workflow is waiting for the user; not for an agent stopped by then. */
  private async oneAsk<T>(run: WorkflowRun, info: AgentRunInfo, fn: () => Promise<T>): Promise<T | undefined> {
    this.asking.add(info.id);
    const before = this.askLocks.get(run.id) ?? Promise.resolve();
    let done!: () => void;
    const mine = new Promise<void>((r) => (done = r));
    this.askLocks.set(run.id, before.then(() => mine));
    await this.unlessStopped(info, before.catch(() => undefined));
    try {
      return this.stoppedByUser.has(info.id) ? undefined : await fn();
    } finally {
      this.asking.delete(info.id);
      done();
    }
  }

  /** The user chose to end the workflow, also when a sub-agent asked: that one's own end would leave the others working. */
  private endRun(run: WorkflowRun): never {
    this.cancel(run.id);
    throw new Cancelled();
  }

  private capTimer?: NodeJS.Timeout;

  /** A quota window of the account at or past the cap the user set for it on the Usage page (none: go on). */
  private async capHit(providerId: string, refresh = false) {
    if (!Object.keys(this.d.registry.quotaCaps?.(providerId) ?? {}).length) return undefined;
    const spec = this.d.registry.get(providerId);
    if (!spec?.quota) return undefined;
    return this.capOver(providerId, (await this.d.usage.summary([spec], { refresh }).catch(() => this.d.usage.cachedSummary([spec])))[0]);
  }

  /**
   * The same from a reading: of the windows over their caps the one that resets last (or when is not known), since that one
   * is waited for; `also`: the names of the others. `until`: when all have reset, if that is known. `holds`: whether the caps,
   * as they are when it is asked, stop the account until then.
   */
  private capOver(providerId: string, u: ProviderUsage | undefined): { key: string; name: string; nameZh: string; used: number; cap: number; also: string[]; until?: number; holds: (at: number) => boolean } | undefined {
    const caps = () => this.d.registry.quotaCaps?.(providerId) ?? {};
    // A window past its reset time starts over (the reading is older than that).
    const windows = (u?.official?.windows ?? []).filter((w) => !w.resetsAt || w.resetsAt > now());
    const reset = (w: (typeof windows)[number]) => w.resetsAt ?? Number.MAX_SAFE_INTEGER;
    const over = () => windows.filter((w) => w.usedPercent >= (caps()[quotaWindowKey(w)] ?? Infinity)).sort((a, b) => reset(b) - reset(a));
    const [w, ...others] = over();
    if (!w) return undefined;
    const name = quotaWindowName(w);
    return {
      key: quotaWindowKey(w),
      name,
      nameZh: apart(name),
      used: w.usedPercent,
      cap: caps()[quotaWindowKey(w)],
      also: others.map(quotaWindowName),
      until: lastReset([w, ...others]),
      // (The same reset, read again, may be some seconds off.)
      holds: (at) => over().some((x) => reset(x) > at - RESET_LATE_MS),
    };
  }

  /** Why an account at a cap cannot be used, for an agent that wanted something from it. */
  private capText(provider: string, hit: { used: number; cap: number }): string {
    return `${this.providerName(provider)} is at the usage cap the user set (${Math.round(hit.used)}% used, cap ${hit.cap}%)`;
  }

  /** Working agents on an account past a usage cap (checked every minute) stop; capGate then asks the user. */
  private async checkCaps(): Promise<void> {
    const hits = new Map<string, boolean>();
    for (const run of this.runs.values()) {
      if (run.status !== 'running') continue;
      for (const a of Object.values(run.agents)) {
        if (a.status !== 'running' || a.role === 'compactor' || this.pausedAgents.has(a.id)) continue;
        if (!hits.has(a.provider)) hits.set(a.provider, !!(await this.capHit(a.provider)));
        if (!hits.get(a.provider)) continue;
        this.log(run, L(`${this.label(a)} 的帳號已達你設的用量上限，先停下`, `${this.label(a)}'s account reached the usage cap you set; stopping it`), 'warn', true);
        this.pausedAgents.add(a.id);
        this.agentAborts.get(a.id)?.abort();
      }
    }
  }

  /**
   * The agent's account is at a usage cap the user set: the workflow waits for the user before the agent goes on —
   * move it to another provider, raise the cap, wait for the reset, pause, or end the workflow. True when it moved to
   * another provider, or its role's settings were changed (its conversation stays behind; the turn starts over there).
   */
  private async capGate(run: WorkflowRun, info: AgentRunInfo): Promise<boolean> {
    if (info.role === 'compactor') return false;
    let moved = false;
    let refresh = false;
    // The user pressed "try now" on this agent's card: then it asks again, instead of waiting along with another agent.
    let asks = false;
    for (;;) {
      if (this.startsOver(run, info)) moved = true;
      const over = this.aborted(run) ? undefined : await this.capHit(info.provider, refresh);
      if (!over) return moved;
      // One that answers a question: nothing for the user to decide, the agent that asked goes on without the answer.
      if (info.answersAs) throw new Error(this.capText(info.provider, over));
      refresh = false;
      const got = await this.oneAsk(run, info, async () => {
        // Another agent's answer may have settled it meanwhile (a higher cap, another provider).
        const hit = await this.capHit(info.provider);
        if (!hit || this.aborted(run)) return undefined;
        const options = this.capOptions(info.provider, hit);
        // The user already chose to wait for this account: so does this agent, without another question.
        const chosen = run.resets?.[info.provider]?.at;
        if (chosen && chosen > now() && !asks) return { dec: { optionId: 'wait' }, hit, options, at: chosen };
        const name = this.providerName(info.provider);
        const who = `${name} · ${roleLabel(info.role)}`;
        const used = Math.round(hit.used);
        const when = hit.until ? L(`，${mark(hit.until)} 重置`, `; it resets at ${mark(hit.until)}`) : '';
        const also = hit.also.length ? L(`；${apart(hit.also.join('、')).trimStart()}也達到上限`, `; the ${hit.also.join(' and the ')} ${hit.also.length > 1 ? 'are at their caps' : 'is at its cap'}, too`) : '';
        this.log(run, L(`${name} 的${hit.nameZh}已用 ${used}%，達到你設的上限 ${hit.cap}%：${who} 先停下`, `${name}'s ${hit.name} is ${used}% used, at the cap of ${hit.cap}% you set: ${who} stops`), 'warn', true);
        const dec = await this.ask(
          run,
          info.stage ?? 'run',
          L(
            `${name} 的${hit.nameZh}已用 ${used}%，達到你設的上限 ${hit.cap}%${when}${also}。${who} 要怎麼繼續？`,
            `${name}'s ${hit.name} is ${used}% used, at the cap of ${hit.cap}% you set${when}${also}. How should ${who} go on?`,
          ),
          hit.until ? withWait(options, hit.until) : options,
          true,
          false,
          info,
        );
        return { dec, hit, options, at: hit.until };
      });
      if (this.stoppedByUser.has(info.id)) return moved;
      if (!got) continue;
      const { hit } = got;
      let dec: Chosen = got.dec;
      this.tellNext(run, dec.optionId === 'raise' ? besides(dec.text) : dec.text, info);
      if (dec.optionId === 'wait') {
        dec = await this.untilReset(run, info, got.at!, got.options, () => !hit.holds(got.at!) || this.roleElsewhere(run, info) !== undefined);
        asks = dec.optionId === 'retry' && !dec.auto;
      }
      if (dec.optionId === 'abort') this.endRun(run);
      const role = this.roleElsewhere(run, info);
      // (Its role is nobody's any more, as the settings are now: this one does not start.)
      if (role === null) this.markStopped(info.id);
      if (this.stoppedByUser.has(info.id)) return moved;
      if (role && dec.optionId === 'retry') {
        this.moveAgent(run, info, role.provider, role);
        moved = true;
        continue;
      }
      if (dec.optionId === 'raise') {
        this.raiseCap(run, info.provider, hit, dec.text);
        continue;
      }
      if (dec.optionId.startsWith('switch:')) {
        this.moveAgent(run, info, dec.optionId.slice(7));
        moved = true;
        continue;
      }
      // "Check again" (also after a pause, or once the reset has come): read the quota anew.
      refresh = true;
    }
  }

  /** What an agent of a role runs with: what the role leaves open is the provider's default. */
  private startWith(role: RoleConfig) {
    const def = this.d.registry.defaults(role.provider);
    return { provider: role.provider, model: role.model || def.model, modelDefault: !role.model || undefined, effort: role.effort || def.effort };
  }

  /** An agent goes on with other settings, in a new conversation. */
  private setUp(run: WorkflowRun, info: AgentRunInfo, role: RoleConfig) {
    Object.assign(info, this.startWith(role), { sessionId: undefined, context: undefined, asked: info.parentId ? undefined : this.askedOf(run, info) });
    this.requestedModel.set(info.id, info.model);
  }

  /** The settings, as they are now, of the role an agent works in. Undefined: it has none of its own, or the role was taken away. */
  private roleOf(run: WorkflowRun, info: AgentRunInfo): RoleConfig | undefined {
    const { plan, implement, verify, review } = run.config;
    if (info.role === 'planner') return plan.author;
    if (info.role === 'plan_reviewer') return plan.reviewer ?? undefined;
    if (info.role === 'executor') return implement.author;
    if (info.role === 'code_reviewer') return implement.reviewer ?? (review ? implement.author : undefined);
    if (info.role === 'verifier' && verify?.enabled) return verify.by === 'planner' ? (plan.enabled ? plan.author : implement.author) : verify.verifier;
    return undefined;
  }

  /**
   * Whom the settings give the role of a main agent to, and with which model. '' is nobody: switched off, or taken away.
   * 'auto' is whoever Aivenue picks: a verifier nobody named, the one that rules on a dispute.
   */
  private askedOf(run: WorkflowRun, info: AgentRunInfo): string {
    if (info.stage === 'plan' ? !run.config.plan.enabled : info.stage === 'verify' && !run.config.verify?.enabled) return '';
    const role = this.roleOf(run, info);
    if (!role) return info.role === 'verifier' || info.role === 'adjudicator' ? 'auto' : '';
    const { provider, model } = this.startWith(role);
    return [provider, model].filter(Boolean).join(' ');
  }

  /** An agent's result is in (its turn may still be ending). */
  private handedIn(agentId: string): boolean {
    const s = this.submissions.get(agentId);
    return !!s && [s.plan, s.review, s.work, s.verification, s.rulings].some((v) => v !== undefined);
  }

  /**
   * Whether an agent at work runs with other settings than its role has now. The permission counts for the turn it is in:
   * the next one takes it anyway.
   */
  private outOfDate(run: WorkflowRun, info: AgentRunInfo): boolean {
    const role = this.roleOf(run, info);
    if (!role || !['running', 'queued', 'paused'].includes(info.status) || this.handedIn(info.id)) return false;
    const wanted = this.startWith(role);
    // (Not one that went in for the planner, whom the settings still name.)
    const standsIn = info.role === 'verifier' && wanted.provider !== info.provider && this.askedOf(run, info) === info.asked;
    if (!standsIn && (wanted.provider !== info.provider || wanted.model !== this.requestedModel.get(info.id) || wanted.effort !== info.effort)) return true;
    return this.agentAborts.has(info.id) && !!info.snapshot && (info.snapshot.permission ?? 'auto') !== (run.config.permission ?? 'auto');
  }

  /** "Re-dispatch now" came while the agent was between two turns, paused, or not begun: it starts over with its role's settings. */
  private startsOver(run: WorkflowRun, info: AgentRunInfo): boolean {
    if (!this.redispatch.delete(info.id)) return false;
    this.setUp(run, info, this.roleOf(run, info) ?? info);
    return true;
  }

  /** What the user can do about an account at a cap. */
  private capOptions(provider: string, hit: { cap: number }): HumanDecision['options'] {
    const example = Math.min(100, Math.ceil(hit.cap / 10) * 10 + 10);
    return [
      ...this.switchOptions(provider).map((o) => ({ ...o, label: L(`換成 ${this.providerName(o.id.slice(7))} 繼續`, `Go on with ${this.providerName(o.id.slice(7))}`) })),
      { id: 'raise', label: L(`調整上限，目前 ${hit.cap}%`, `Change the cap, now ${hit.cap}%`), input: { min: 1, max: 100, value: example, suffix: '%' } },
      { id: 'retry', label: L('重新查詢額度後繼續', 'Check the quota again and go on') },
      { id: 'abort', label: L('結束工作流', 'End the workflow') },
    ];
  }

  /** The cap changed to the number the user gave. */
  private raiseCap(run: WorkflowRun, provider: string, hit: { key: string; name: string; nameZh: string }, text = '') {
    const n = Number(text.match(/\d+(?:\.\d+)?/)?.[0]);
    if (n > 0 && n <= 100) {
      this.d.registry.setQuotaCap(provider, hit.key, n);
      this.log(run, L(`${this.providerName(provider)} 的${hit.nameZh}上限改為 ${n}%`, `${this.providerName(provider)}'s ${hit.name} cap is now ${n}%`), 'info', true);
      // Others that wait for this account's reset may not have to any more.
      this.checkResets();
    } else this.log(run, L('沒有讀到 1 到 100 之間的數字，上限沒有改', 'No number from 1 to 100 was given; the cap is unchanged'), 'warn', true);
  }

  /** An agent stopped at a usage cap goes on with another provider (its default model, or what `role` says); its role keeps that provider. */
  private moveAgent(run: WorkflowRun, info: AgentRunInfo, provider: string, role?: RoleConfig) {
    this.moveRole(run, info, provider);
    this.setUp(run, info, { ...role, provider });
  }

  /** The role of this agent, whose account cannot go on, is another provider's from now on. */
  private moveRole(run: WorkflowRun, info: AgentRunInfo, provider: string) {
    const old = info.provider;
    for (const key of ['plan', 'implement'] as StageKey[]) {
      if (info.stage !== key) continue;
      const cfg = run.config[key];
      const stage = run.stages[key];
      if ((info.role === 'planner' || info.role === 'executor') && cfg.author.provider === old) {
        cfg.author = { provider };
        stage.authorSessionId = undefined;
      }
      if ((info.role === 'plan_reviewer' || info.role === 'code_reviewer') && (cfg.reviewer ?? (run.config.review && cfg.author))?.provider === old) {
        cfg.reviewer = { provider };
        stage.reviewerSessionId = undefined;
      }
    }
    if (info.role === 'verifier' && this.roleElsewhere(run, info) === undefined) this.verifyWith(run, { provider });
    this.log(run, L(`${roleLabel(info.role)}改由 ${this.providerName(provider)} 繼續（${this.providerName(old)} 已達用量上限）`, `${this.providerName(provider)} goes on as the ${roleLabel(info.role)} (${this.providerName(old)} is at its usage cap)`), 'info', true);
    this.touch(run);
  }

  /** The goal is verified by this one from now on, as the user chose. In the planner's place, too: the planner stays the planner. */
  private verifyWith(run: WorkflowRun, verifier: RoleConfig) {
    run.config.verify = { ...run.config.verify!, by: 'independent', verifier };
    run.stages.verify!.authorSessionId = undefined;
  }

  // ---------- waiting for a quota reset ----------

  private resetTimer?: NodeJS.Timeout;
  /** Agents that wait for a quota reset, by their id. */
  private waits = new Map<string, ResetWait>();
  /** The workflow that last went on with an account after its reset, and when. */
  private wentOnWith = new Map<string, { run: string; at: number }>();
  /** Agents whose turn ended because the sub-agent they wait for waits for the user or a quota reset: that sub-agent's id. */
  private heldForChild = new Map<string, string>();
  /** While they stand still for it, the account that is waited for: that sub-agent's, or the one it stands still for itself. */
  private waitedFor = new Map<string, string>();

  /**
   * Wait for an account's quota to reset at `at`, as the user chose: a card with the question's other options stays open,
   * and once the time has come checkResets picks "retry" by itself. Saved with the run (`resets`), for a restart.
   */
  private untilReset(run: WorkflowRun, info: AgentRunInfo, at: number, options: HumanDecision['options'], moot: () => boolean, account = info.provider): Promise<Chosen> {
    const wf = this.aborts.get(run.id);
    return new Promise((resolve, reject) => {
      if (!wf || wf.signal.aborted) return reject(new Cancelled());
      const name = this.providerName(account);
      const who = info.provider === account ? `${name} · ${roleLabel(info.role)}` : name;
      const card = timed({
        id: randomUUID().slice(0, 8),
        stage: info.stage ?? 'run',
        message: L(`${who} 在等額度重置，${mark(at)} 之後自己繼續。這段時間 Aivenue 要開著，電腦不能睡眠。`, `${who} waits for its quota to reset and goes on by itself after ${mark(at)}. Until then Aivenue must stay open and the computer must not sleep.`),
        options: this.withPause(whileWaiting(options)),
        allowText: false,
        auto: { at, optionId: 'retry' },
      });
      const over = () => {
        wf.signal.removeEventListener('abort', onAbort);
        this.waits.delete(info.id);
        this.standStill(info, undefined);
        const others = [...this.waits.values()].filter((w) => w.run === run && w.account === account);
        if (!others.length) delete run.resets?.[account];
        else if (run.resets?.[account]?.agentId === info.id) run.resets[account].agentId = others.find((w) => !w.info.parentId)?.info.id;
        if (run.resets && !Object.keys(run.resets).length) run.resets = undefined;
        if (run.pending === card) run.pending = undefined;
        // The time waited is not time without progress.
        run.lastProgressAt = now();
        this.showReset(run);
        this.touch(run);
      };
      const onAbort = () => (over(), reject(new Cancelled()));
      wf.signal.addEventListener('abort', onAbort, { once: true });
      this.waits.set(info.id, { run, info, account, card, moot, end: (d) => (over(), resolve(d)) });
      const saved = (run.resets ??= {})[account];
      run.resets[account] = { at, agentId: saved?.agentId ?? (info.parentId ? undefined : info.id) };
      this.standStill(info, at);
      this.showReset(run);
      this.touch(run);
      // Its time may have come already (Aivenue was closed meanwhile).
      this.checkResets();
    });
  }

  /** An agent waits for a quota reset from now on (`at`), or does not any more; what its turn stands still is not time it worked. */
  private standStill(info: AgentRunInfo, at: number | undefined) {
    info.resetsAt = at;
    const ms = (info.idle?.ms ?? 0) + (info.idle?.since ? now() - info.idle.since : 0);
    if (at && info.startedAt && !info.endedAt) info.idle = { ms, since: now() };
    else if (info.idle) info.idle = { ms };
  }

  /** The card of the wait that ends first, while the user is asked nothing else (it comes back after that) and the workflow is not paused. */
  private showReset(run: WorkflowRun) {
    if (run.pending || run.status !== 'running') return;
    const [next] = [...this.waits.values()].filter((w) => w.run === run).sort((a, b) => a.card.auto!.at - b.card.auto!.at);
    if (!next) return;
    // (The workflow still runs: other agents may be at work meanwhile.)
    run.pending = next.card;
    this.touch(run);
  }

  /**
   * Every half minute, by the clock (a computer that slept is noticed as it wakes): who waited for a quota reset goes on, a
   * minute after it. Of several workflows on one account one at a time, so that each reads what the one before it left.
   */
  private checkResets(at = now()) {
    for (const w of [...this.waits.values()]) {
      const moot = w.moot();
      if (w.run.status === 'paused' || (!moot && at < w.card.auto!.at + RESET_LATE_MS)) continue;
      const last = this.wentOnWith.get(w.account);
      if (last && last.run !== w.run.id && at - last.at < RESET_CHECK_MS / 2) continue;
      this.wentOnWith.set(w.account, { run: w.run.id, at });
      const name = this.providerName(w.account);
      this.log(w.run, moot ? L(`不用再等 ${name} 的額度重置，現在繼續`, `No need to wait for ${name}'s quota to reset any more: going on`) : L(`${name} 的額度重置時間到了，重新查詢額度後繼續`, `${name}'s quota should have reset by now: reading it again and going on`), 'info', true);
      w.end({ optionId: w.card.auto!.optionId, auto: true });
    }
  }

  /** Stop an agent also where it waits between its turns (for a quota reset, an answer, Continue): it does not go on. */
  private stopWaiting(info: AgentRunInfo) {
    this.markStopped(info.id);
    this.waits.get(info.id)?.end({ optionId: 'stop' });
  }

  /**
   * The settings now give the role of this main agent to another account than the one it waits for (null: to nobody, its
   * stage was switched off or there is no reviewer any more). Undefined: they do not. Nor do they while they say what they
   * said as it started: one that went in for the planner waits for its own account.
   */
  private roleElsewhere(run: WorkflowRun, info: AgentRunInfo): RoleConfig | null | undefined {
    if (info.parentId) return undefined;
    const asked = this.askedOf(run, info);
    if (!asked) return null;
    if (asked === info.asked) return undefined;
    const role = this.roleOf(run, info) ?? { provider: this.otherVendor(run, run.config.implement.author.provider) };
    return role.provider === info.provider ? undefined : role;
  }

  /**
   * An agent whose turn waitSubagent ended, because its sub-agent waits for the user, or its account has no quota until
   * later: it goes on once that sub-agent does (or is stopped), and earlier for a message.
   */
  private async untilChildGoesOn(run: WorkflowRun, info: AgentRunInfo) {
    const child = run.agents[this.heldForChild.get(info.id) ?? ''];
    this.heldForChild.delete(info.id);
    if (child && this.asking.has(child.id)) {
      this.asking.add(info.id);
      while (this.asking.has(child.id) && !this.aborted(run) && !this.stoppedByUser.has(info.id) && !this.redispatch.has(info.id) && !this.hasNews(info) && !this.toldMore(run, info)) await sleep(500);
      this.asking.delete(info.id);
    }
    if (!child?.resetsAt) return;
    const account = this.waitedFor.get(child.id) ?? child.provider;
    const saved = () => run.resets?.[account];
    this.waitedFor.set(info.id, account);
    if (saved() && !info.parentId) saved()!.agentId ??= info.id;
    this.standStill(info, child.resetsAt);
    this.touch(run);
    while (child.resetsAt && !this.aborted(run) && !this.stoppedByUser.has(info.id) && !this.redispatch.has(info.id) && !this.hasNews(info) && !this.toldMore(run, info)) await sleep(500);
    this.waitedFor.delete(info.id);
    this.standStill(info, undefined);
    if (saved()?.agentId === info.id) saved()!.agentId = undefined;
    this.touch(run);
  }

  /** The quota windows of the account that stopped this agent, read anew. None: it has none, or they cannot be read. */
  private async windowsNow(info: AgentRunInfo) {
    const spec = this.d.registry.get(info.provider);
    if (!spec?.quota || this.d.registry.authMode?.(info.provider) === 'api') return [];
    const [u] = await this.d.usage.summary([spec], { refresh: true }).catch(() => []);
    return u?.official?.windows ?? [];
  }

  /** The model this agent's role would start with now, once the settings gave it another one on the same account; else the one it ran. */
  private modelNow(run: WorkflowRun, info: AgentRunInfo): string | undefined {
    const role = this.roleOf(run, info);
    return role?.provider === info.provider && this.askedOf(run, info) !== info.asked ? this.startWith(role).model : info.model;
  }

  /**
   * What next after a role's turn without a result, with the caller's options. When its account is out of quota and the time
   * of the reset is known (once every window that stops this model has reset), one more: to wait for that. Then the quota is
   * read again before the next try, and when it is still not back the question comes again. `at`: the user chose to wait
   * before Aivenue restarted.
   */
  private async askNext(run: WorkflowRun, info: AgentRunInfo, stage: HumanDecision['stage'], message: string, options: HumanDecision['options'], at?: number): Promise<Chosen> {
    let windows = !at && info.failure?.kind === 'quota' ? await this.windowsNow(info) : [];
    // Another model of the same account now, which none of its windows holds up any more: a weekly limit of one model only.
    const free = () => {
      const model = this.modelNow(run, info);
      const spec = this.d.registry.get(info.provider);
      const read = windows.length || !spec ? windows : (this.d.usage.cachedSummary([spec])[0]?.official?.windows ?? []);
      return model !== info.model && read.length > 0 && !usedUp(read, model, now() - RESET_LATE_MS).length;
    };
    for (;;) {
      let dec!: Chosen;
      if (!at) {
        const back = lastReset(usedUp(windows, this.modelNow(run, info)));
        dec = await this.ask(run, stage, message, back ? withWait(options, back) : options);
        at = dec.optionId === 'wait' ? back : undefined;
        // (It may wait for days: said to whoever goes on then.)
        if (at) this.tellNext(run, dec.text);
      }
      if (at) {
        const moved = () => this.roleElsewhere(run, info) !== undefined;
        dec = await this.untilReset(run, info, at, options, () => moved() || free());
        at = undefined;
        if (dec.auto && !moved()) {
          windows = await this.windowsNow(info);
          if (lastReset(usedUp(windows, this.modelNow(run, info)))) continue;
        }
      }
      return dec;
    }
  }

  /** The account whose reset a main agent of an interrupted workflow waits for: nothing of the workflow starts before then. */
  private heldFor = (run: WorkflowRun) => (run.status === 'interrupted' ? heldBy(run) : undefined);

  /**
   * Resumed while a main agent waited for a quota reset: the rest of that comes first, with the card as before, as far as
   * the settings can do what it offers. Only then is the round that was cut off taken up: Aivenue may close again meanwhile.
   */
  private async heldUntilReset(run: WorkflowRun, { account, at, info }: { account: string; at: number; info: AgentRunInfo }, lost: boolean): Promise<ResumeFrom> {
    // (Not one held for its sub-agent's account.)
    const own = info.provider === account;
    const abort = { id: 'abort', label: L('停止工作流', 'Stop the workflow') };
    let dec: Chosen;
    if (info.failure?.kind === 'quota') {
      const who = `${roleLabel(info.role)}（${this.providerName(account)}）`;
      dec = await this.askNext(run, info, info.stage ?? 'run', L(`${who}沒有產出結果：${info.failure.message}`, `${roleLabel(info.role)} (${this.providerName(account)}) produced no result: ${info.failure.message}`), [{ id: 'retry', label: L('重試', 'Retry') }, ...(own ? this.switchOptions(account) : []), abort], at);
      this.tellNext(run, dec.text);
    } else {
      // It waits at a cap, which can only be named once the quota was read: that may come later, so it is looked at anew each time.
      const spec = this.d.registry.get(account);
      const reading = () => (spec ? this.d.usage.cachedSummary([spec])[0] : undefined);
      const hit = own ? this.capOver(account, reading()) : undefined;
      const free = () => now() < at && !!reading()?.official?.windows.length && !this.capOver(account, reading())?.holds(at);
      dec = await this.untilReset(run, info, at, hit ? this.capOptions(account, hit) : [...(own ? this.switchOptions(account) : []), abort], () => free() || (own && this.roleElsewhere(run, info) !== undefined), account);
      if (hit && dec.optionId === 'raise') this.raiseCap(run, account, hit, dec.text);
    }
    if (dec.optionId === 'abort') throw new Cancelled();
    if (dec.optionId.startsWith('switch:')) this.moveRole(run, info, dec.optionId.slice(7));
    const from = this.resumePoint(run, lost);
    if (!from) throw new Error(L('這個工作流沒有可以接續的階段，請送出新訊息接著做', 'There is no stage to resume; send a new message to go on'));
    const stage = from.stage !== 'done' && run.stages[from.stage];
    if (stage) stage.status = 'running';
    // The folder may have changed since.
    this.gitStamps.set(run.id, gitStamp(run.config.cwd));
    return from;
  }

  /** Show an agent's question as a decision (its options, plus a box for any other answer) and wait for the answer. Undefined: the agent was stopped. */
  private async askUserFor(run: WorkflowRun, info: AgentRunInfo, q: { question: string; options: string[] }): Promise<string | undefined> {
    return this.oneAsk(run, info, async () => {
      const who = `${this.providerName(info.provider)} · ${roleLabel(info.role)}`;
      this.log(run, L(`${who} 有問題要問你`, `${who} has a question for you`), 'warn', true);
      const options = q.options.map((label, i) => ({ id: `answer:${i}`, label }));
      // Always a way to answer otherwise: none of the listed answers fits, or there were none.
      const own = { id: 'answer', label: options.length ? L('其他（自己寫）', 'Other (write your own)') : L('寫下你的回答', 'Write your answer') };
      const dec = await this.ask(run, info.stage ?? 'run', L(`${who} 問你：${q.question}`, `${who} asks: ${q.question}`), [...options, own, { id: 'abort', label: L('停止工作流', 'Stop the workflow') }], true, true, info);
      if (this.stoppedByUser.has(info.id)) return undefined;
      if (dec.optionId === 'abort') this.endRun(run);
      const picked = options.find((o) => o.id === dec.optionId)?.label;
      // Said so the agent can tell a listed answer with a condition from an answer of the user's own.
      const answer = picked
        ? dec.text
          ? `${picked}\nThe user added: ${dec.text}`
          : picked
        : dec.text
          ? options.length
            ? `None of your options. The user wrote: ${dec.text}`
            : dec.text
          : L('（沒有填寫內容）', '(no text given)');
      // Kept as a decision, so later agents and rounds do not ask the same again.
      (run.notes ??= []).push({ id: randomUUID().slice(0, 8), agentId: info.id, kind: 'decision', text: `The user answered ${who}'s question "${q.question.slice(0, 600)}": ${answer.slice(0, 1200)}`, ts: now() });
      this.touch(run);
      return answer;
    });
  }

  /** Agents that replied that a message changes the plan: the message the planner must take in. */
  private amendFor = new Map<string, string>();

  /**
   * An agent that did not answer a mid-run message with reply_user (e.g. its CLI has no tools): its first words after
   * reading it count as the answer, so the user never gets none.
   */
  private autoReply(run: WorkflowRun, info: AgentRunInfo, since: number) {
    const open = [...(run.userMessages ?? [])].reverse().find((m) => m.ts <= since && m.deliveredTo?.includes(info.id) && !m.replies?.some((r) => r.agentId === info.id));
    if (!open) return;
    const first = this.events(run.id, info.id).find((e) => e.kind === 'message' && e.ts >= since && e.text?.trim());
    if (!first?.text) return;
    (open.replies ??= []).push({ agentId: info.id, who: `${this.providerName(info.provider)} · ${roleLabel(info.role)}`, text: first.text.trim().slice(0, 600), ts: first.ts, auto: true });
    this.touch(run);
  }

  /** The planner updates the plan for a message the user sent during implementation (no review round). */
  private async amendPlan(run: WorkflowRun, message: string): Promise<boolean> {
    const cfg = run.config.plan;
    const stage = run.stages.plan;
    this.log(run, L('你追加的訊息改變了需求：請計畫者更新計畫', 'Your message changes the task: the planner updates the plan'), 'info', true);
    const spec = this.d.registry.get(cfg.author.provider);
    const resume = this.keepsSessions(run) && stage.authorSessionId && spec?.run.resume && spec.capabilities?.resume !== false ? stage.authorSessionId : undefined;
    const prompt = resume ? P.amendPlanPrompt(message) : P.planDraftPrompt(run.config, '', undefined, { now: P.amendPlanPrompt(message, false), done: true, plan: run.plan });
    const n = stage.rounds.length + 1;
    const round: Round = { n, userFeedback: message };
    stage.rounds.push(round);
    const r = await this.runRole(run, { role: 'planner', roleCfg: cfg.author, stage: 'plan', round: n, prompt, mode: 'readonly', resume, expect: 'submit_plan', task: L('依你追加的訊息更新計畫', 'Update the plan for your message') });
    round.authorAgentId = r.info.id;
    if (r.info.sessionId) stage.authorSessionId = r.info.sessionId;
    const plan = r.sub?.plan?.plan;
    if (!plan) {
      this.log(run, L('計畫者沒有交出更新後的計畫，實作者照原計畫並依你的訊息繼續', 'The planner gave no updated plan; the implementer follows your message on the current plan'), 'warn', true);
      return false;
    }
    round.submission = { summary: plan.summary, plan, responses: r.sub?.plan?.responses, openDecisions: r.sub?.plan?.openDecisions };
    // Steps already done stay done.
    const before = run.steps;
    run.plan = plan;
    run.steps = plan.steps.map((st) => ({ ...st, status: before.find((o) => o.id === st.id && o.title === st.title)?.status ?? 'pending' }));
    round.handoff = buildHandoff(run, 'plan', round);
    const msg = [...(run.userMessages ?? [])].reverse().find((m) => m.text && message.includes(m.text.slice(0, 200)));
    if (msg) msg.planUpdated = true;
    this.log(run, L(`計畫已依你的訊息更新：${plan.steps.length} 個步驟`, `The plan was updated for your message: ${plan.steps.length} steps`), 'info', true);
    this.touch(run);
    return true;
  }

  /**
   * The user changed their mind about a denied external action: start a follow-up (same settings and folder) that
   * does it, plus whatever was skipped because of it, with that one action pre-approved.
   */
  continueDenied(id: string, deniedId: string): string {
    const run = this.runs.get(id);
    const denied = run?.deniedActions?.find((d) => d.id === deniedId);
    if (!run || !denied) throw new Error(L('找不到這個被拒絕的動作', 'Denied action not found'));
    if (['running', 'paused', 'waiting_human'].includes(run.status)) throw new Error(L('請等這段對話結束後再繼續', 'Wait until this conversation has finished'));
    if (denied.continuedIn) return denied.continuedIn;
    const kind = normalizeKind(denied.kind);
    const label = externalLabel({ command: kind, target: denied.target }).title;
    const prev = Object.values(run.agents)
      .filter((a) => (a.role === 'executor' || a.role === 'planner') && a.finalText)
      .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))[0]?.finalText;
    const goal = [
      denied.missed ? L(`先前沒有執行的對外動作，現在允許：${label}`, `I now allow the external action that was not done before: ${label}`) : L(`先前被我拒絕的對外動作，現在改成允許：${label}`, `I now allow the external action I denied before: ${label}`),
      L(`內容：${denied.details}`, `Details: ${denied.details}`),
      denied.missed
        ? L('請完成這個動作，以及先前因為它沒有執行而略過的後續步驟，然後回報結果。執行前一樣呼叫 confirm_external_action（這一次會直接通過）；其他對外動作仍要另外核准。', 'Do it, plus the steps that were skipped because it was not done, then report. Still call confirm_external_action first (this one goes through directly); any other external action needs its own approval.')
        : L('請完成這個動作，以及先前因為它被拒絕而略過的後續步驟，然後回報結果。執行前一樣呼叫 confirm_external_action（這一次會直接通過）；其他對外動作仍要另外核准。', 'Do it, plus the steps that were skipped because it was denied, then report. Still call confirm_external_action first (this one goes through directly); any other external action needs its own approval.'),
    ].join('\n');
    const next = this.start({
      ...run.config,
      cwd: run.worktree?.origCwd ?? run.config.cwd,
      title: L(`改成允許並繼續：${label}`, `Allowed and continued: ${label}`).slice(0, 60),
      goal: `${goal}\n\n(Context: this continues an earlier task in the same folder: "${run.config.goal.slice(0, 800)}". Its outcome: ${(prev ?? run.status).slice(0, 1500)})`,
      userText: goal,
      userTextNote: denied.missed ? 'written by Aivenue when the user allowed an action that had not been done' : 'written by Aivenue when the user allowed an action they had denied',
      replaces: undefined,
      continueFrom: run.id,
    });
    // Set after start() (which drops inherited ones), before any agent can ask.
    next.config.preApproved = [{ kind, target: denied.target, details: denied.details }];
    denied.continuedIn = next.id;
    this.touch(run);
    return next.id;
  }

  /**
   * A follow-up message goes on from the previous one: its shared notes and shared memory, and each role's agent
   * conversation when the same CLI fills it in the same folder (not across an isolated worktree).
   */
  /** What a follow-up inherits from the message it continues that does not depend on its roles' providers. */
  private carryState(prev: WorkflowRun, run: WorkflowRun) {
    // What the follow-up inherits (continuation.ts): the time and the file changes seen in prev's records come from here.
    const act = collectActivity(prev, (id) => this.events(prev.id, id));
    applyCarried(run, carriedState(prev, { now: now(), lastEditSeen: act.lastEdit, checksSeen: checkRecords(act, 10, { output: true }), agentLabel: (a) => `${roleLabel(a.role)} ${a.provider}` }));
  }

  /** Which of prev's CLI conversations go on in the follow-up: this depends on each role's provider. */
  private carrySessions(prev: WorkflowRun, run: WorkflowRun) {
    // Whether its CLI conversations go on: same folder, no isolated worktree, same provider per role.
    const sameFolder = !prev.worktree && run.config.isolation !== 'worktree' && path.resolve(prev.config.cwd) === path.resolve(run.config.cwd);
    if (!sameFolder) return;
    const carried: string[] = [];
    for (const key of ['plan', 'implement'] as StageKey[]) {
      const from = prev.stages[key];
      const to = run.stages[key];
      const was = prev.config[key];
      const now = run.config[key];
      if (from.authorSessionId && was.author.provider === now.author.provider) carried.push((to.authorSessionId = from.authorSessionId));
      else if (from.authorHandoff && was.author.provider === now.author.provider) to.authorHandoff = from.authorHandoff;
      if (from.reviewerSessionId && was.reviewer && now.reviewer && was.reviewer.provider === now.reviewer.provider) carried.push((to.reviewerSessionId = from.reviewerSessionId));
    }
    // They already have what the previous message gave them.
    for (const sid of carried) {
      const seen = this.sharedSeen.get(`${prev.id}|${sid}`);
      if (seen) this.sharedSeen.set(`${run.id}|${sid}`, seen);
    }
    if (carried.length) run.carriedSessions = carried;
    // And what they hold of the user's earlier words (given again if not all of them, or after a compaction).
    for (const sid of carried) if (prev.wordsSeen?.[sid]) (run.wordsSeen ??= {})[sid] = [...prev.wordsSeen[sid]];
  }

  /** Running workflows, so an edit can wait until the old one really stopped. */
  private executions = new Map<string, Promise<void>>();

  /**
   * Edit a sent message: stop that workflow if it still runs (and wait until its agents are gone),
   * then start the edited message as a new workflow with the same settings. The old one stays in history.
   */
  async editAndResend(id: string, goal: string, config?: WorkflowConfig): Promise<string> {
    const old = this.runs.get(id);
    if (!old) throw new Error(L('找不到工作流', 'Workflow not found'));
    if (!goal.trim()) throw new Error(L('請填寫任務內容', 'Please describe the task'));
    if (old.status === 'running' || old.status === 'paused' || old.status === 'waiting_human') {
      this.cancel(id);
      this.log(old, L('你編輯了這則訊息，已停止這次的工作流', 'You edited this message; this workflow was stopped'), 'warn', true);
      await Promise.race([this.executions.get(id), sleep(15000)]);
    }
    const base = config ?? old.config;
    // A follow-up keeps the context of the earlier task it continued.
    const context = /\n\n\(Context: this continues[\s\S]*$/.exec(old.config.goal)?.[0] ?? '';
    const next = this.start({
      ...base,
      cwd: old.worktree?.origCwd ?? base.cwd,
      title: goal.trim().split('\n')[0].slice(0, 60),
      goal: goal.trim() + context,
      // What the messages after it are told the user said is this text, not the one before the edit.
      ...(goal.trim() === base.userText?.trim() ? {} : { userText: goal.trim(), userTextNote: undefined }),
      replaces: id,
    });
    return next.id;
  }

  /**
   * Change settings of a conversation while it runs. Applies to agents started from now on;
   * running agents keep theirs. The working folder and isolation are fixed once a run started.
   * `restart` ("Re-dispatch now"): the agents at work with other settings than their role has now stop and start again
   * with them (same round, same task). Told by what each was started with: the window sent every change before.
   */
  updateConfig(id: string, patch: Partial<Pick<WorkflowConfig, 'plan' | 'implement' | 'subagents' | 'permission' | 'contextSharing' | 'context' | 'assignment' | 'advisor' | 'extraDirs' | 'verify' | 'limits'>> & { flow?: WorkflowConfig['flow'] | null; preset?: string | null }, restart = false): WorkflowRun {
    const run = this.runs.get(id);
    if (!run) throw new Error(L('找不到工作流', 'Workflow not found'));
    // First, so that one folder that is refused does not leave the rest half done.
    const extraDirs = patch.extraDirs && checkExtraDirs(patch.extraDirs, run.worktree?.origCwd ?? run.config.cwd, run.config.extraDirs);
    for (const key of ['plan', 'implement'] as StageKey[]) {
      const next = patch[key];
      if (!next) continue;
      const cur = run.config[key];
      const stage = run.stages[key];
      // A session belongs to one vendor: a new author / reviewer starts fresh.
      if (next.author && next.author.provider !== cur.author.provider) stage.authorSessionId = undefined;
      if (next.reviewer !== undefined && next.reviewer?.provider !== cur.reviewer?.provider) stage.reviewerSessionId = undefined;
      if (next.maxRounds !== undefined && next.maxRounds !== cur.maxRounds) stage.roundLimit = next.maxRounds === 0 ? 0 : Math.max(1, next.maxRounds, stage.rounds.length);
      // Mutated in place: a stage that is already running reads the same object every round.
      Object.assign(cur, next);
    }
    if (patch.subagents) Object.assign(run.config.subagents, patch.subagents);
    if (patch.permission) run.config.permission = patch.permission;
    if (patch.contextSharing) run.config.contextSharing = patch.contextSharing;
    if (patch.context) run.config.context = patch.context;
    if (patch.assignment) run.config.assignment = patch.assignment;
    // Where these roles came from (null: from no flow or preset any more).
    if (patch.flow !== undefined) run.config.flow = patch.flow ?? undefined;
    if (patch.preset !== undefined) run.config.preset = patch.preset ?? undefined;
    if (patch.advisor) run.config.advisor = patch.advisor;
    if (extraDirs) run.config.extraDirs = extraDirs;
    if (patch.verify) {
      run.config.verify = patch.verify;
      if (patch.verify.enabled) run.stages.verify ??= { key: 'verify', status: 'pending', rounds: [], roundLimit: 999 };
    }
    if (patch.limits) run.config.limits = patch.limits;
    // (checkResets: a role that waited for a quota reset and has another account now goes on there at once.)
    if (!restart) {
      this.log(run, L('你調整了這段對話的設定（套用到接下來開始的 agent）', 'You changed this conversation\'s settings (applies to agents started from now on)'));
      this.checkResets();
      return run;
    }
    const old = Object.values(run.agents).filter((a) => this.outOfDate(run, a));
    // (Pressed again while they are still ending: said once.)
    const again = old.filter((a) => !this.redispatch.has(a.id));
    for (const a of again) {
      this.redispatch.add(a.id);
      this.agentAborts.get(a.id)?.abort();
    }
    const [zh, en] = [again.map((a) => this.label(a)).join('、'), again.map((a) => this.label(a)).join(', ')];
    if (again.length && run.status === 'paused') this.log(run, L(`你按了「立即重新派發」：${zh} 會用新設定重來，按「繼續」後開始`, `Re-dispatch now: ${en} will start again with the new settings once you press Continue`), 'info', true);
    else if (again.length) this.log(run, L(`你按了「立即重新派發」：${zh} 會用新設定重來`, `Re-dispatch now: ${en} will start again with the new settings`), 'info', true);
    else if (!old.length) this.log(run, L('你按了「立即重新派發」：沒有 agent 需要重來，之後開始的都用現在的設定', 'Re-dispatch now: no agent had to start again; those that start from now on use the settings as they are'), 'info', true);
    this.touch(run);
    this.checkResets();
    return run;
  }

  cancel(id: string): void {
    const run = this.runs.get(id);
    if (!run) throw new Error(L('找不到工作流', 'Workflow not found'));
    // Its agents take a while to end: closed before they have, it must not go on by itself. (Not what stops here because
    // Aivenue closes, or at a limit, which says so at the next start again.)
    if (this.aborts.has(id) && !this.closing && !this.incompleteWhy.has(id)) {
      run.stopAsked = true;
      this.saveNow(run);
    }
    this.aborts.get(id)?.abort();
    for (const a of Object.values(run.agents)) if (a.status === 'running') this.agentAborts.get(a.id)?.abort();
    // A paused workflow's agents are waiting to resume: let them go so they see the cancel.
    const p = this.pauses.get(id);
    if (p) {
      this.pauses.delete(id);
      for (const a of Object.values(run.agents)) if (a.status === 'paused') a.status = 'cancelled';
      p.release();
    }
  }

  decide(id: string, decisionId: string, optionId: string, text?: string): void {
    const run = this.runs.get(id);
    if (!run?.pending || run.pending.id !== decisionId) throw new Error(L('這個決定已經失效', 'This decision is no longer pending'));
    const option = run.pending.options.find((o) => o.id === optionId);
    if (!option) throw new Error(L('無效的選項', 'Invalid option'));
    if (run.pending.question && optionId === 'answer' && !text?.trim()) throw new Error(L('請先寫下你的回答', 'Write your answer first'));
    // What was written with it, for the agents that start later. (An answer to an agent is kept as a decision; with the
    // others the workflow ends.)
    if ((!run.pending.question || optionId === 'pause') && !['abort', 'stop', 'incomplete'].includes(optionId)) this.keepWords(run, option.input ? besides(text) : text?.trim());
    const wait = [...this.waits.values()].find((w) => w.card === run.pending);
    if (wait && optionId === 'pause') return this.pause(id);
    if (wait) {
      this.log(run, `${L('你的決定', 'Your decision')}: ${wait.card.options.find((o) => o.id === optionId)!.label}${text?.trim() ? ` — ${text.trim()}` : ''}`, 'info', true);
      return wait.end({ optionId, text: text?.trim() || undefined });
    }
    this.decisionWaiters.get(id)?.({ optionId, text: text?.trim() || undefined });
  }

  /**
   * A record that could not be read is looked at once more, when its page is opened or before it is deleted: another
   * program may only have held it as Aivenue started. True: it can be read now, and this side's chat is back in the list.
   */
  reread(id: string): boolean {
    const was = this.d.store.damaged.get(id);
    if (!was) return false;
    const run = this.d.store.reread(id);
    if (run) {
      this.runs.set(id, run);
      this.loadApprovals(run);
      void this.endCutOff(run).catch(() => undefined);
      // (Its page may be open, saying that it cannot be read.)
      this.d.push({ topic: 'workflow', data: run });
    }
    if (this.d.store.damaged.get(id)?.title !== was.title) this.d.push({ topic: 'workflows', data: this.summaries() });
    return !!run || this.d.store.readable(id);
  }

  /**
   * Deletes a conversation: all these messages of it, or none. Their records are put away first, all at once or not at
   * all: when that is refused, nothing has been touched. From then on they are deleted, with their isolated copies; what
   * a program has open of those, or Aivenue's closing leaves over, goes at a later start (sweep).
   */
  async delete(ids: string | string[]): Promise<void> {
    const all = [ids].flat().filter((id) => this.runs.has(id) || this.d.store.damaged.has(id));
    if (!all.length) return;
    // (Each is looked at, so that the list is right for all of them.)
    if (all.filter((id) => !this.runs.has(id) && this.reread(id)).length) throw new Error(L('這段對話的紀錄現在讀得出來了，剛才可能有別的程式正在使用，所以沒有刪除。對話清單已經更新', "This chat's record can be read now (another program may have been using it), so it was not deleted. The list of chats is up to date again"));
    const runs = all.flatMap((id) => this.runs.get(id) ?? []);
    if (runs.some((r) => LIVE.has(r.status))) throw new Error(L('請先停止這個工作流', 'Stop this workflow first'));
    for (const id of all) this.assertCopyFree(id);
    // Out of the list from here on: nobody can go on with them, or apply a copy that is being removed. Their background
    // processes stay registered: a CLI that served them leaves those alone when it is closed.
    for (const r of runs) this.runs.delete(r.id);
    const processes = runs.flatMap(unended);
    this.keptRunning.push(...processes);
    try {
      // Stopped just now, they still finish up (what they changed is being kept), and save themselves.
      await Promise.allSettled(runs.map((r) => this.executions.get(r.id)));
      await this.d.store.putAway(all).catch((e: NodeJS.ErrnoException) => {
        const dir = e.path ?? this.d.store.dirOf(all[0]);
        throw new Error(L(`紀錄刪不掉，可能有檔案正被其他程式開著，所以什麼都沒有刪除。關閉那個程式，再刪除一次對話：${dir}`, `The records could not be deleted: another program may have a file of them open. So nothing was deleted; close that program, then delete the chat again: ${dir}`));
      });
    } catch (e) {
      this.keptRunning = this.keptRunning.filter((pid) => !processes.includes(pid));
      for (const r of runs) {
        this.runs.set(r.id, r);
        this.touch(r, r.updatedAt);
      }
      this.d.push({ topic: 'workflows', data: this.summaries() });
      throw e;
    }
    // Every window: the list, and a page open on one of them (it shows it was deleted).
    for (const id of all) this.d.push({ topic: 'deleted', data: { id } });
    this.d.push({ topic: 'workflows', data: this.summaries() });
    for (const id of all) this.d.store.clear(id, await this.removeCopies(id, runs.find((r) => r.id === id)).catch(() => false));
  }

  /** An isolated copy never applied, kept or discarded goes with its conversation: nothing else would lead to it any more. False: something of it is left. */
  private async removeCopies(id: string, run?: WorkflowRun): Promise<boolean> {
    // (One that its record should know and does not, as after the data folder was moved, is not known to be done with.)
    if (run && !run.worktree && !copyUnfinished(run)) return true;
    const wt = run?.worktree;
    if (run && wt?.state === 'active') {
      await this.closeClis(run);
      await this.putBackCut(run);
      await removeWorktree(wt);
    }
    return removeLeftCopies(this.d.dataDir, id, { cwd: wt?.origCwd ?? run?.config.cwd, known: wt?.path });
  }

  /** What is left of deleted conversations and of isolated copies dealt with: Aivenue was closed meanwhile, or a program had something of it open. */
  private async sweep(): Promise<void> {
    for (const { id, run } of this.d.store.putAwayBefore()) this.d.store.clear(id, await this.removeCopies(id, run).catch(() => false));
    for (const run of [...this.runs.values()]) {
      const wt = run.worktree;
      if (!wt || this.executions.has(run.id) || this.copyBusy.has(run.id)) continue;
      if (wt.state === 'active') await this.putBackCut(run);
      if (wt.state === 'applied') await leftStages(wt);
      // (`at`: the user dealt with it. Without, it was found not to be whole, and may hold work.)
      if (wt.at && fs.existsSync(wt.path)) await (wt.state === 'kept' ? removeFolder(wt) : removeWorktree(wt));
    }
  }

  /**
   * Rename the conversation `id` belongs to. A conversation is shown under the title of its first message (the earliest
   * workflow of the thread still kept), so that is the one renamed; any of its messages' ids will do. Whitespace is
   * collapsed; an empty title is refused.
   */
  rename(id: string, title: string): WorkflowSummary {
    const run = this.runs.get(id);
    if (!run) throw new Error(this.d.store.damaged.has(id) ? L('這段對話的紀錄讀不出來，不能重新命名', "This chat's record could not be read, so it cannot be renamed") : L('找不到這個對話', 'No such chat'));
    const name = String(title ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!name) throw new Error(L('名稱不能是空的', 'The name cannot be empty'));
    const thread = run.config.threadId ?? run.id;
    const first = [...this.runs.values()].filter((r) => (r.config.threadId ?? r.id) === thread).sort((a, b) => a.createdAt - b.createdAt)[0];
    first.config.title = name;
    this.d.store.save(first);
    this.d.push({ topic: 'workflow', data: first });
    this.d.push({ topic: 'workflows', data: this.summaries() });
    return RunStore.summary(first);
  }

  events(workflowId: string, agentId: string): AgentEvent[] {
    // Only this hub's workflows: the app does not read the VS Code extension's records, nor the other way round.
    if (!this.runs.has(workflowId)) throw new Error(L('找不到工作流', 'Workflow not found'));
    return this.d.store.getEvents(workflowId, agentId);
  }

  /** Stop one agent. A role then goes to the usual "what next" question (no automatic failover); a sub-agent's parent is told. */
  stopAgent(workflowId: string, agentId: string): void {
    const run = this.runs.get(workflowId);
    const a = run?.agents[agentId];
    if (!run || !a) throw new Error(L('找不到這個 agent', 'Agent not found'));
    if (!['running', 'queued', 'paused'].includes(a.status)) return;
    this.pausedAgents.delete(a.id);
    this.agentAborts.get(a.id)?.abort();
    // (Pressed again while it is still ending: said once.)
    if (this.stoppedByUser.has(a.id)) return;
    this.log(run, L(`你停止了 ${this.label(a)}`, `You stopped ${this.label(a)}`), 'warn', true);
    a.stoppedByUser = true;
    this.stopWaiting(a);
    this.touch(run);
  }

  /** Hide a finished or stopped agent from the agent map (its records stay). */
  closeAgent(workflowId: string, agentId: string): void {
    const run = this.runs.get(workflowId);
    const a = run?.agents[agentId];
    if (!run || !a) throw new Error(L('找不到這個 agent', 'Agent not found'));
    if (['running', 'queued', 'paused'].includes(a.status)) throw new Error(L('請先停止這個 agent', 'Stop this agent first'));
    a.closed = true;
    this.touch(run);
  }

  /**
   * Providers a sub-agent's task can move to: signed in, other than the one it used, with whether their quota looks
   * spent (a recent usage-limit error, or the official quota reports the limit reached). Usable ones first.
   */
  switchTargets(workflowId: string, agentId: string): { id: string; name: string; quota: 'ok' | 'limited'; note?: string; model?: string }[] {
    const run = this.runs.get(workflowId);
    const a = run?.agents[agentId];
    if (!run || !a) throw new Error(L('找不到這個 agent', 'Agent not found'));
    const usage = this.d.usage.cachedSummary(this.d.registry.specs());
    const RECENT = 5 * 3600000;
    return this.d.registry
      .list()
      .filter((p) => p.installed && p.auth.state === 'logged_in' && p.spec.id !== a.provider)
      .map((p) => {
        const u = usage.find((x) => x.providerId === p.spec.id);
        const recent = u?.limitHit && Date.now() - u.limitHit.at < RECENT ? u.limitHit : undefined;
        const limited = !!recent || !!u?.official?.limitReached;
        const pinned = run.config.subagents.models?.[p.spec.id];
        return {
          id: p.spec.id,
          name: p.spec.name,
          quota: limited ? ('limited' as const) : ('ok' as const),
          note: recent ? L(`${Math.round((Date.now() - recent.at) / 60000)} 分鐘前碰到用量上限`, `hit a usage limit ${Math.round((Date.now() - recent.at) / 60000)} min ago`) : u?.official?.limitReached ? L('官方額度已用完', 'official quota used up') : undefined,
          model: pinned?.model || this.d.registry.defaults(p.spec.id).model,
        };
      })
      .sort((x, y) => (x.quota === y.quota ? 0 : x.quota === 'ok' ? -1 : 1));
  }

  /**
   * Run a sub-agent's task again (same task; same provider, or `provider` to move it to another one, e.g. when its quota
   * ran out); its parent is told the new id. A running role restarts its turn.
   */
  rerunAgent(workflowId: string, agentId: string, provider?: string): string {
    const run = this.runs.get(workflowId);
    const a = run?.agents[agentId];
    if (!run || !a) throw new Error(L('找不到這個 agent', 'Agent not found'));
    if (!['running', 'paused', 'waiting_human'].includes(run.status)) throw new Error(L('這段對話已經結束，請直接送出新訊息', 'This conversation has finished; send a new message instead'));
    if (a.role !== 'subagent') {
      if (a.status !== 'running') throw new Error(L('只有執行中的角色可以重跑', 'Only a running role can be re-run'));
      this.redispatch.add(a.id);
      this.agentAborts.get(a.id)?.abort();
      this.log(run, L(`你重新派發了 ${this.label(a)}`, `You re-dispatched ${this.label(a)}`), 'info', true);
      return a.id;
    }
    const parent = a.parentId ? run.agents[a.parentId] : undefined;
    if (!parent || !['running', 'paused', 'queued'].includes(parent.status)) throw new Error(L('它的上層 agent 已經結束，無法交回結果', 'Its parent has finished, so a re-run has nobody to report to'));
    if (['running', 'queued', 'paused'].includes(a.status)) this.stopAgent(workflowId, agentId);
    const spec = this.subSpecs.get(a.id) ?? { task: a.brief ?? a.task, mode: a.readonly ? ('readonly' as const) : ('write' as const) };
    const moved = !!provider && provider !== a.provider;
    if (moved && !this.d.registry.list().some((p) => p.spec.id === provider && p.installed && p.auth.state === 'logged_in')) throw new Error(L(`${this.providerName(provider!)} 沒有安裝或尚未登入`, `${this.providerName(provider!)} is not installed or not signed in`));
    // On another provider: that provider's model for sub-agents (or its default), not the old one's.
    const pinned = moved ? run.config.subagents.models?.[provider!] : undefined;
    const target = moved
      ? { provider: provider!, model: pinned?.model || this.d.registry.defaults(provider!).model, effort: pinned?.effort || this.d.registry.defaults(provider!).effort }
      : { provider: a.provider, model: a.model, effort: a.effort };
    // What its parent told it since is part of its work.
    const told = (run.messages ?? []).filter((m) => m.from === parent.id && m.to === a.id && m.kind !== 'question');
    const asked = (id?: string) => run.messages!.find((m) => m.id === id)?.text;
    const task = [spec.task, ...told.map((m) => `ADDED LATER by the agent that gave you this task${m.replyTo ? `, when asked "${oneLine(asked(m.replyTo) ?? '', 300)}"` : ''}:\n${m.text}`)].join('\n\n');
    const child = this.launchChild(run, parent, { ...target, task, mode: spec.mode, rerunOf: a.id, title: a.title });
    if (moved) this.log(run, L(`你把子 agent「${a.title ?? a.task.slice(0, 40)}」改由 ${this.providerName(provider!)} 重跑`, `You moved sub-agent "${a.title ?? a.task.slice(0, 40)}" to ${this.providerName(provider!)}`), 'info', true);
    this.notifyParent(run, child, `the user re-ran sub-agent ${a.id}${moved ? ` on another provider (${provider})` : ''} as ${child.id}; collect it with wait_subagent {subagent_id: "${child.id}"} (ignore ${a.id}).`);
    return child.id;
  }

  /** Search a run's records (the user's search box). */
  search(id: string, q: RecordQuery) {
    const run = this.runs.get(id);
    if (!run) throw new Error(L('找不到工作流', 'Workflow not found'));
    return searchRecords(run, (aid) => this.events(run.id, aid), q);
  }

  gpus() {
    return this.resources.gpus();
  }

  /** A GPU detail window: memory, load, temperature, power and what runs on each card. */
  gpuDetail(): GpuDetail[] {
    return this.resources.gpuDetail();
  }

  /** A background process detail window: alive, runtime, memory, progress (file size, log or report) and its log. */
  inspectProcess(workflowId: string, pid: number): ProcessDetail {
    const { run, p } = this.trackedProcess(workflowId, pid);
    const d = inspectProcess(p, run.config.cwd);
    if (p.alive !== d.alive) {
      p.alive = d.alive;
      p.checkedAt = now();
      if (!d.alive) this.processEnded(run, p);
      // Looked at, not changed: an old conversation must not look like a recent one.
      this.touch(run, run.updatedAt);
    }
    return d;
  }

  private trackedProcess(workflowId: string, pid: number) {
    const run = this.runs.get(workflowId);
    const p = run?.processes?.find((x) => x.pid === pid);
    if (!run || !p) throw new Error(L('找不到這個程序', 'Process not found'));
    return { run, p };
  }

  /** The user stops a background process. One that has ended already is only recorded as such. */
  async stopProcess(workflowId: string, pid: number): Promise<ProcessDetail> {
    const { run, p } = this.trackedProcess(workflowId, pid);
    await this.endProcess(run, p, true);
    return inspectProcess(p, run.config.cwd);
  }

  /** Stops in progress: a second one (another window, the workflow ending meanwhile) is the same one. */
  private stops = new Map<TrackedProcess, Promise<void>>();

  /**
   * End a registered process and what it started (`byUser`, or because its workflow is over), and record it. The system
   * gives the PID of a program that ended to another one, so first it is made sure that this still is the registered one;
   * if not, nothing is stopped.
   */
  private endProcess(run: WorkflowRun, p: TrackedProcess, byUser = false): Promise<void> {
    let stop = this.stops.get(p);
    if (!stop) this.stops.set(p, (stop = this.endOne(run, p, byUser).finally(() => this.stops.delete(p))));
    return stop;
  }

  private async endOne(run: WorkflowRun, p: TrackedProcess, byUser: boolean) {
    const same = stillRuns(p) ? await this.isRegistered(p) : true;
    if (stillRuns(p)) {
      // Not known: the user can look first; at the end of a workflow it is stopped, as was agreed when it was registered.
      if (same === undefined && byUser) throw new Error(L(`讀不到 PID ${p.pid} 的啟動時間，無法確認它還是登記的那個程式，所以沒有停止。`, `The start time of PID ${p.pid} cannot be read, so it is not sure that it still is the program that was registered: nothing was stopped.`));
      if (same !== false) {
        // (Before it is gone: the agent that waits for it may see it end at once.)
        if (byUser) p.stoppedByUser = true;
        const gone = await killPid(p.pid, this.registeredPids);
        if (!gone) p.stoppedByUser = undefined;
        if (!gone) throw new Error(L(`停不掉 PID ${p.pid}（${p.purpose}），可能沒有權限。`, `PID ${p.pid} (${p.purpose}) could not be stopped; Aivenue may not have the permission.`));
        if (byUser) this.log(run, L(`你停止了 PID ${p.pid}（${p.purpose}）`, `You stopped PID ${p.pid} (${p.purpose})`), 'info', true);
        else this.log(run, L(`已停止背景程序 ${p.pid}（${p.purpose}）`, `Stopped background process ${p.pid} (${p.purpose})`));
      }
    }
    this.processEnded(run, p);
    this.touch(run);
    if (same === false && byUser) throw new Error(L(`登記的程序已經結束，PID ${p.pid} 現在是另一個程式，所以沒有停止。`, `The registered process has ended, and PID ${p.pid} is another program now: nothing was stopped.`));
  }

  /** Whether the program under this PID is the one that was registered. Undefined: it cannot be read. */
  private async isRegistered(p: TrackedProcess): Promise<boolean | undefined> {
    if (p.startMark) {
      const mark = await startMark(p.pid);
      return mark === undefined ? undefined : mark === p.startMark;
    }
    // Registered by an older version: not one that started after that (Linux gives whole seconds, off by one at times).
    const at = (await processInfo(p.pid))?.startedAt;
    return at === undefined ? undefined : at <= p.startedAt + 3000;
  }

  /** A process was registered: when it started is read beside it, so that the agent does not wait for that. */
  private async markStart(run: WorkflowRun, p: TrackedProcess) {
    p.startMark = await startMark(p.pid);
    if (p.startMark) this.touch(run, run.updatedAt);
  }

  /** The registered processes that still run, of every conversation: stopping an agent's CLI leaves them running. */
  private registeredPids = () => [...this.keptRunning.filter(pidAlive), ...[...this.runs.values()].flatMap(unended)];
  /** Those of conversations deleted since: a CLI that served one is closed only later. */
  private keptRunning: number[] = [];

  /** Every stop in progress is over, every isolated copy applied or kept to the end, and a workflow that had just ended has kept what it changed, in five seconds at most (Aivenue is closing). */
  async stopsDone(): Promise<void> {
    await Promise.allSettled([...this.stops.values(), ...this.copyWork]);
    // (First the CLIs: such a workflow waits for those of its sub-agents.)
    await allEnded();
    const ending = [...this.executions].filter(([id]) => !this.runs.get(id)?.stoppedAt).map(([, done]) => done);
    await within<unknown>(5000, Promise.allSettled(ending), () => undefined);
    await allEnded();
  }

  private gpuSeen?: { at: number; has: boolean };
  /** Whether this computer has an NVIDIA GPU (checked every 5 minutes): GPU tools are only offered when it does. */
  private hasGpu(): boolean {
    if (!this.gpuSeen || Date.now() - this.gpuSeen.at > 300000) this.gpuSeen = { at: Date.now(), has: this.resources.gpus().length > 0 };
    return this.gpuSeen.has;
  }

  /** The shared context as agents see it through read_context {} (for the user to look at). */
  sharedContext(id: string): string {
    const run = this.runs.get(id);
    if (!run) throw new Error(L('找不到工作流', 'Workflow not found'));
    return overview(run, (aid) => this.events(run.id, aid));
  }

  /**
   * The workflows of other conversations at work in the folder this one would change, compared as the file system does.
   * Only those that change files there: not one in an isolated copy, one that only reviews or plans, or a dry run.
   * `run`: the workflow itself, once it started; before that its conversation is known by the message it goes on from.
   */
  private othersInFolder(config: WorkflowConfig, run?: WorkflowRun): WorkflowRun[] {
    const changes = (c: WorkflowConfig) => !!c.cwd && c.implement.enabled && !c.review && c.isolation !== 'worktree' && c.permission !== 'plan';
    if (!changes(config)) return [];
    const thread = (r: WorkflowRun) => r.config.threadId ?? r.id;
    const from = run ?? this.runs.get(config.continueFrom ?? config.replaces ?? '');
    const folder = normalizePath(config.cwd);
    return [...this.runs.values()].filter((r) => ['running', 'paused', 'waiting_human'].includes(r.status) && !(from && thread(r) === thread(from)) && !r.config.dryRun && changes(r.config) && normalizePath(r.config.cwd) === folder);
  }

  /**
   * Checks before a run starts (and the whole of a dry run): folders, providers signed in, models and efforts that
   * exist, tools, GPUs and disk, and that Aivenue can save the run to recover it. `run`: the workflow they are for,
   * once it started.
   */
  async preflight(config: WorkflowConfig, run?: WorkflowRun): Promise<PreflightItem[]> {
    const out: PreflightItem[] = [];
    const add = (level: PreflightItem['level'], area: PreflightItem['area'], message: string) => out.push({ level, area, message });
    // Auto mode picks among the providers that are ready: right after Aivenue starts their sign-in checks still run,
    // so wait for them first (else it fails for "no provider is ready").
    let settled: ProviderInfo[] | undefined;
    if (config.assignment?.mode === 'auto' && !config.dryRun) {
      settled = await this.settledProviders();
      config = this.applyAssignment(config, this.autoAssignment(config, settled));
    }
    // folders
    const writable = (d: string) => {
      try {
        fs.accessSync(d, fs.constants.W_OK);
        return true;
      } catch {
        return false;
      }
    };
    if (!config.cwd || !fs.existsSync(config.cwd) || !fs.statSync(config.cwd).isDirectory()) add('error', 'path', L(`工作資料夾不存在：${config.cwd}`, `Working folder does not exist: ${config.cwd}`));
    else if (!writable(config.cwd)) add('error', 'path', L(`工作資料夾不能寫入：${config.cwd}`, `Working folder is not writable: ${config.cwd}`));
    else add('ok', 'path', L(`工作資料夾可讀寫：${config.cwd}`, `Working folder is readable and writable: ${config.cwd}`));
    for (const d of config.extraDirs ?? []) if (!fs.existsSync(d)) add('error', 'path', L(`找不到額外資料夾：${d}`, `Extra folder not found: ${d}`));
    for (const r of this.othersInFolder(config, run)) {
      // Named as in the chat list: after the first message of its conversation.
      const title = [...this.runs.values()].filter((x) => (x.config.threadId ?? x.id) === (r.config.threadId ?? r.id)).sort((a, b) => a.createdAt - b.createdAt)[0].config.title;
      const state = r.pending?.auto ? L('等額度重置', 'waiting for a quota reset') : r.status === 'running' ? L('執行中', 'running') : r.status === 'paused' ? L('已暫停', 'paused') : L('等你處理', 'waiting for you');
      out.push({ level: 'warn', area: 'path', ask: true, workflowId: r.id, message: L(`另一段對話「${title}」的工作流也在這個資料夾，${state}。兩邊會改到同一批檔案，各自的檔案清單也會列出對方的改動`, `The workflow of another chat, "${title}", is in this folder too (${state}). Both would change the same files, and each one's file list would show the other's changes`) });
    }
    // providers, models, efforts
    const roles: [string, RoleConfig | null | undefined][] = [];
    if (config.review) roles.push([L('獨立審查', 'Independent reviewer'), config.implement.reviewer ?? config.implement.author]);
    else if (config.plan.enabled) roles.push([L('撰寫計畫', 'Planner'), config.plan.author], [L('審查計畫', 'Plan reviewer'), config.plan.reviewer]);
    if (config.implement.enabled && !config.review) roles.push([L('實作', 'Implementer'), config.implement.author], [L('審查程式碼', 'Code reviewer'), config.implement.reviewer]);
    if (config.verify?.enabled && !config.review) roles.push([L('目標驗收', 'Goal verifier'), config.verify.by === 'planner' ? (config.plan.enabled ? config.plan.author : config.implement.author) : config.verify.verifier]);
    if (config.advisor?.mode === 'cross' && config.advisor.provider) roles.push([L('顧問', 'Advisor'), { provider: config.advisor.provider, model: config.advisor.model }]);
    // Right after Aivenue starts, every provider's sign-in check is still running: wait for it (or run one that never
    // ran) instead of reporting "checking" as signed out. Each provider once (auto mode has already waited for all).
    const providers = settled ?? (await this.settledProviders(new Set(roles.flatMap(([, r]) => (r ? [r.provider] : [])))));
    for (const [label, role] of roles) {
      if (!role) continue;
      const p = providers.find((x) => x.spec.id === role.provider);
      if (!p) {
        add('error', 'provider', L(`${label}：未知的供應商 ${role.provider}`, `${label}: unknown provider ${role.provider}`));
        continue;
      }
      const a = p.auth;
      if (!p.installed) add('error', 'provider', L(`${label}：${p.spec.name} 沒有安裝`, `${label}: ${p.spec.name} is not installed`));
      else if (a.state === 'logged_in') add('ok', 'provider', L(`${label}：${p.spec.name} 已就緒`, `${label}: ${p.spec.name} is ready`));
      else if (a.state === 'checking') add('warn', 'provider', L(`${label}：${p.spec.name} 的登入狀態還在檢查，無法確認是否已登入`, `${label}: ${p.spec.name}'s sign-in is still being checked, so it is not confirmed`));
      else if (a.state === 'unknown') add('warn', 'provider', L(`${label}：無法確認 ${p.spec.name} 的登入狀態${a.detail ? `（${a.detail}）` : ''}`, `${label}: could not confirm ${p.spec.name}'s sign-in${a.detail ? ` (${a.detail})` : ''}`));
      else add('error', 'provider', L(`${label}：${p.spec.name} 尚未登入`, `${label}: ${p.spec.name} is not signed in`));
      const model = role.model || this.d.registry.defaults(role.provider).model;
      const effort = role.effort || this.d.registry.defaults(role.provider).effort;
      if (!model || !p.installed) continue;
      const models = await this.d.registry.listModels(role.provider).catch(() => [] as ModelInfo[]);
      const m = models.find((x) => x.id === model || x.id.endsWith(`/${model}`));
      if (models.length && !m) add('warn', 'model', L(`${label}：${p.spec.name} 的模型清單裡沒有「${model}」`, `${label}: "${model}" is not in ${p.spec.name}'s model list`));
      else if (m?.tools === false) add('warn', 'model', L(`${label}：模型 ${model} 不支援工具呼叫，Aivenue 的工具都不能用，例如交結果、子 agent、等待條件，只能用文字格式交結果`, `${label}: model ${model} cannot call tools, so Aivenue's tools (submitting, sub-agents, waits…) do not work; it can only answer in text`));
      else if (m?.reasoning === false && effort) add('warn', 'model', L(`${label}：模型 ${model} 不會思考，推理強度「${effort}」不會有作用`, `${label}: model ${model} does not think, so effort "${effort}" has no effect`));
      else if (m && effort && m.efforts?.length && !m.efforts.includes(effort)) add('warn', 'model', L(`${label}：模型 ${model} 不支援推理強度「${effort}」，支援：${m.efforts.join('、')}`, `${label}: model ${model} does not take effort "${effort}" (it takes: ${m.efforts.join(', ')})`));
    }
    if (config.verify?.enabled && !config.plan.enabled) add('warn', 'model', L('目標驗收已開啟但沒有計畫階段：驗收者會自己從任務推導驗收指標', 'Goal verification is on without a planning stage: the verifier derives the metrics from the task'));
    if (config.securityReview && (!config.implement.enabled || !config.implement.reviewer))
      add('warn', 'model', L('安全檢查已開啟，但這次沒有程式碼審查者，所以不會執行：要啟用實作階段並設定程式碼審查者', 'The security check is on, but this workflow has no code reviewer, so it will not run: enable the implement stage with a code reviewer'));
    else if (config.securityReview && !this.d.securityAudit?.()) add('warn', 'model', L('安全檢查已開啟，但這個版本沒有附 security-audit skill，所以不會執行', 'The security check is on, but this build does not ship the security-audit skill, so it will not run'));
    // tools
    const git = await capture('git', ['--version'], { timeoutMs: 10000 }).catch(() => undefined);
    if (git?.code === 0) add('ok', 'tool', `git ${/(\d+\.\d+\.\d+)/.exec(git.stdout)?.[1] ?? ''}`.trim());
    else add('warn', 'tool', L('找不到 git：變更摘要會改用 agent 的檔案紀錄，證據不含 commit', 'git not found: change summaries use the agents\' file records and evidence has no commit'));
    // resources
    const gpus = this.resources.gpus();
    if (gpus.length) add('ok', 'resource', L(`GPU：${gpus.length} 張，${gpus.filter((g) => !g.lockedBy && g.memUsedMB <= 1024).length} 張空閒`, `GPU: ${gpus.length}, ${gpus.filter((g) => !g.lockedBy && g.memUsedMB <= 1024).length} free`));
    else add('ok', 'resource', L('沒有偵測到 NVIDIA GPU（不需要 GPU 的任務不受影響）', 'No NVIDIA GPU detected (tasks that need none are not affected)'));
    try {
      const st = fs.statfsSync(config.cwd);
      const freeGB = (st.bavail * st.bsize) / 1024 ** 3;
      add(freeGB < 2 ? 'warn' : 'ok', 'resource', L(`磁碟剩餘 ${freeGB.toFixed(1)} GB`, `${freeGB.toFixed(1)} GB free on disk`));
    } catch {
      // unknown
    }
    // recovery
    if (writable(this.d.dataDir)) add('ok', 'recovery', L('工作流狀態即時存檔：中斷後可在同一段對話接續，已核准的對外動作不會重做', 'The run is saved as it goes: after an interruption it continues in the same conversation, and approved external actions are not repeated'));
    else add('error', 'recovery', L(`Aivenue 資料夾不能寫入：${this.d.dataDir}`, `Aivenue's data folder is not writable: ${this.d.dataDir}`));
    if (config.limits?.enabled) {
      const l = config.limits;
      add('ok', 'recovery', L(`執行限制：${[l.maxMinutes && `${l.maxMinutes} 分鐘`, l.maxCostUsd && `$${l.maxCostUsd}`, l.maxCycles && `${l.maxCycles} 次循環`, l.noProgressMinutes && `${l.noProgressMinutes} 分鐘沒進展就詢問`].filter(Boolean).join('、') || '未設定數值'}`, `Limits: ${[l.maxMinutes && `${l.maxMinutes} min`, l.maxCostUsd && `$${l.maxCostUsd}`, l.maxCycles && `${l.maxCycles} cycles`, l.noProgressMinutes && `ask after ${l.noProgressMinutes} min without progress`].filter(Boolean).join(', ') || 'no values set'}`));
    }
    return out;
  }

  /** Dry run: the checks, a save-and-reload of the run, and the routes the controller would take. Runs no agent. */
  private dryRun(run: WorkflowRun) {
    run.dryRun = true;
    (run.preflight ??= []).push(this.saveNow(run) && this.d.store.readable(run.id) ? { level: 'ok', area: 'recovery', message: L('存檔後可重新載入（中斷可恢復）', 'Saved and reloaded (an interruption can be recovered)') } : { level: 'error', area: 'recovery', message: L('存檔後無法重新載入', 'The run could not be reloaded after saving') });
    const stages = run.config.review ? [L('只做獨立審查，不實作', 'independent review only, no implementation')] : [run.config.plan.enabled && L('撰寫計畫、審查計畫', 'plan, plan review'), run.config.implement.enabled && L('實作、審查程式碼', 'implement, code review'), run.config.verify?.enabled && L(`目標驗收，由${run.config.verify.by === 'planner' ? '計畫者' : '獨立驗收者'}進行`, `goal verification by the ${run.config.verify.by === 'planner' ? 'planner' : 'independent verifier'}`)].filter(Boolean);
    this.log(run, L(`試跑：流程依序是 ${stages.join('，再')}`, `Dry run, in order: ${stages.join('; then ')}`), 'info', true);
    if (run.config.verify?.enabled) {
      const m = [{ id: 'M1', value: '-', met: false, evidence: '-' }];
      const sims: [string, Verification][] = [
        ['met', { outcome: 'met', summary: '', metrics: [{ ...m[0], met: true }], issues: [] }],
        ['defect', { outcome: 'defect', summary: '', metrics: m, issues: [{ id: 'V1', severity: 'major', title: 'x' }] }],
        ['invalid_evidence', { outcome: 'invalid_evidence', summary: '', metrics: m, issues: [{ id: 'V1', severity: 'major', title: 'x' }] }],
        ['not_met', { outcome: 'not_met', summary: '', metrics: m, issues: [] }],
      ];
      for (const [name, v] of sims) this.log(run, L(`試跑：驗收結果「${outcomeLabel(v.outcome)}」時${routeName(routeVerification(v, []).to)}`, `Dry run: verification ${name} goes ${routeName(routeVerification(v, []).to)}`), 'info', true);
    }
    const errors = (run.preflight ?? []).filter((p) => p.level === 'error').length;
    run.status = errors ? 'failed' : 'completed';
    if (errors) run.error = L(`試跑發現 ${errors} 個問題`, `The dry run found ${errors} problem(s)`);
    this.log(run, errors ? L(`試跑結束：${errors} 個問題要先處理（沒有執行任何 agent）`, `Dry run finished: ${errors} problem(s) to fix first (no agent was run)`) : L('試跑結束：一切就緒（沒有執行任何 agent）', 'Dry run finished: everything is ready (no agent was run)'), errors ? 'warn' : 'info', true);
  }

  /** A traceable bundle of a run: settings, every agent's records, notes, reviews and verifications; secrets masked. */
  exportRun(id: string, mask = true): { path: string; bytes: number; masked: number } {
    const run = this.runs.get(id);
    if (!run) throw new Error(L('找不到工作流', 'Workflow not found'));
    return exportBundle(this.d.dataDir, run, (aid) => this.events(run.id, aid), mask);
  }

  /** The conversation as a PDF a person reads (keys and e-mail addresses masked), in the exports folder. */
  exportPdf(id: string): Promise<{ path: string; bytes: number; masked: number }> {
    const run = this.runs.get(id);
    if (!run) throw new Error(L('找不到工作流', 'Workflow not found'));
    return exportRunPdf(this.d.dataDir, run, (aid) => this.events(run.id, aid));
  }

  /** Write the run's verified rules (facts, decisions, rulings, how the goal was measured) into the project's Skill. */
  distilSkill(id: string): { path: string; added: number } {
    const run = this.runs.get(id);
    if (!run) throw new Error(L('找不到工作流', 'Workflow not found'));
    const cwd = run.worktree?.origCwd ?? run.config.cwd;
    // Aivenue writes this one itself: trusted, unless the folder already held content nobody approved.
    const dir = path.join(projectSkillsDir(cwd), 'project-rules');
    const before = this.d.capabilities.projectSkillState?.(dir);
    const out = distilProjectSkill(cwd, run);
    this.d.capabilities.trustProjectSkill?.(dir, before);
    return out;
  }

  // ---------- MCP bridge entry points ----------

  /** Shared servers a bridge should proxy for this session (empty when the CLI got them natively). */
  proxyServersFor(secret: string): ResolvedMcpServer[] {
    return this.sessions.get(secret)?.proxyServers ?? [];
  }

  toolsFor(secret: string): ToolDef[] {
    const s = this.sessions.get(secret);
    if (!s) return [];
    if (s.onTestCall) return toolsForRole('test', false);
    const run = this.runs.get(s.workflowId);
    const info = run?.agents[s.agentId];
    if (!run || !info) return [];
    // (An answer is advice to the one that asked: no note, which every later agent would read as a decision.)
    const tools = toolsForRole(info.role, this.canSpawn(run, info), sharingOf(run) !== 'summary', this.crossAdvisor(run), this.hasGpu(), askable(run, info).length > 0).filter((t) => !info.answersAs || t.name !== 'post_note');
    // The graph lookups: only while Graphify is on and the folder the agents work in has a graph.
    if (info.role !== 'compactor' && this.d.graphify?.active() && fs.existsSync(path.join(run.config.cwd, 'graphify-out', 'graph.json'))) tools.push(...GRAPH_TOOLS.map((n) => TOOL_DEFS[n]));
    // CodeGraph's: only while CodeGraph is on and the folder has its index.
    if (info.role !== 'compactor' && this.d.codegraph?.active() && this.d.codegraph.indexed(run.config.cwd)) tools.push(...CODEGRAPH_TOOLS.map((n) => TOOL_DEFS[n]));
    return s.permission === 'ask' ? [...tools, TOOL_DEFS.approval_prompt] : tools;
  }

  /** The requests on screen (run.approvals), by id: what each counts as, and the calls that wait for the answer (none: abandoned). */
  private asked = new Map<string, { same: string; always: string; calls: Set<WaitingCall> }>();
  private allowAlways = new Map<string, Set<string>>();
  /** Per workflow: what the user allowed when no agent waited any more; the next request for the same goes through. (External actions: config.preApproved.) */
  private allowedOnce = new Map<string, Set<string>>();
  /** That the user allowed something late, by agent and request: told with its next tool result, unless it was asked for again before. */
  private lateNews = new Map<string, Map<string, string>>();

  /** What a request for approval says on its card. */
  private cardOf(run: WorkflowRun, tool: string, input: unknown): Pick<ApprovalRequest, 'tool' | 'summary' | 'input' | 'always' | 'external'> {
    const ask = tool === 'ask_role' ? (input as { to: string; question: string }) : undefined;
    const c = tool === 'external_action' ? externalLabel(input) : ask ? { name: L('向其他角色提問', 'Ask another role'), title: `${ask.to}：${oneLine(ask.question, 300)}` } : classifyTool(tool, input, run.config.cwd);
    const x = input as { command: string; target: string; details: string };
    return { tool: c.name, summary: c.title, always: alwaysWords(tool, input, c.name), input: JSON.stringify(input ?? {}, null, 2).slice(0, 4000), external: tool === 'external_action' ? { kind: x.command, target: x.target, details: x.details } : undefined };
  }

  /**
   * Ask the user to approve one tool call ("ask" permission level, and every external action). Resolves when they decide,
   * or once nobody waits for the answer any more (`gone`): the card then stays, and allowing it lets the next request
   * for the same through.
   */
  private requestApproval(run: WorkflowRun, info: AgentRunInfo, tool: string, input: unknown, call: ToolCall): Promise<Decision> {
    const noAnswer: Decision = { allow: false, gone: true, message: NO_ANSWER };
    if (call.gone.aborted) return Promise.resolve(noAnswer);
    const key = alwaysKey(tool, input);
    const same = sameAsk(tool, input);
    const card = this.cardOf(run, tool, input);
    const like = (run.approvals ?? []).filter((a) => this.asked.get(a.id)?.same === same);
    // Cards of the same request nobody waits for: this request takes one over, or settles them when it goes through.
    const left = like.filter((a) => a.abandoned);
    const through = (d: Omit<Decision, 'allow'> = {}): Promise<Decision> => {
      for (const a of left) this.removeCard(run, a.id);
      for (const id of Object.keys(run.agents)) this.lateNews.get(id)?.delete(same);
      this.touch(run);
      return Promise.resolve({ allow: true, ...d });
    };
    if (card.external) {
      const x = card.external;
      const pre = run.config.preApproved ?? [];
      // What the user allowed when the agent that asked had stopped waiting, or with "allow and continue" after denying it,
      // goes through once without asking again: as they read it, whatever words it is asked for in now.
      const fits = pre.filter((p) => (p.late ? sameAsk(tool, externalInput(p)) === same : p.kind === x.kind));
      const p = fits.find((e) => e.target === x.target && e.details === x.details) ?? fits[0];
      if (p) {
        pre.splice(pre.indexOf(p), 1);
        const what = externalLabel(externalInput(p)).title;
        this.log(run, p.late ? L(`${what} 直接通過，因為你先前已允許`, `${what} went through: you had allowed it before`) : L(`依你的「改成允許並繼續」執行：${what}`, `Done as you allowed afterwards: ${what}`), 'info', true);
        return through({ message: p.late?.note, ...(p.target !== x.target || p.details !== x.details ? { allowed: { target: p.target, details: p.details } } : {}) });
      }
    }
    if (this.allowedOnce.get(run.id)?.delete(same)) {
      this.log(run, L(`${card.tool} ${card.summary} 直接通過，因為你先前已允許`, `${card.tool} ${card.summary} went through: you had allowed it before`));
      return through();
    }
    // Aivenue's own tools and anything the user already allowed for this run go through.
    if (/^mcp__aivenue__/.test(tool) || this.allowAlways.get(run.id)?.has(key)) return through();
    // Never a second card for the same: this agent's own open one is joined, one nobody waits for is taken over. Worded
    // anew, a new card replaces the one nobody waits for: a click never allows what the user has not read.
    const joined = like.find((a) => (a.abandoned || a.agentId === info.id) && a.external?.details === card.external?.details);
    for (const a of left) if (a !== joined) this.removeCard(run, a.id);
    const req: ApprovalRequest = joined ?? { id: randomUUID().slice(0, 8), agentId: info.id, provider: info.provider, ...card, ts: now() };
    if (joined) Object.assign(joined, { agentId: info.id, provider: info.provider, abandoned: undefined });
    else {
      run.approvals = [...(run.approvals ?? []), req];
      this.asked.set(req.id, { same, always: key, calls: new Set() });
    }
    this.touch(run);
    const { calls } = this.asked.get(req.id)!;
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const end = (d: Decision) => {
        clearTimeout(timer);
        call.gone.removeEventListener('abort', leave);
        calls.delete(waiting);
        resolve(d);
      };
      const leave = () => {
        end(noAnswer);
        if (calls.size) return;
        req.abandoned = true;
        this.touch(run);
      };
      const waiting: WaitingCall = { agentId: info.id, since: call.since, end, leave };
      calls.add(waiting);
      call.gone.addEventListener('abort', leave, { once: true });
      // The agent hears that there is no answer yet just before its CLI would give up on the call (some do so without a word).
      const limit = this.toolTimeout(info);
      if (limit) timer = setTimeout(leave, Math.max(1000, limit * 1000 - 2000 - (now() - call.since)));
      timer?.unref?.();
    });
  }

  private removeCard(run: WorkflowRun, id: string) {
    run.approvals = (run.approvals ?? []).filter((a) => a.id !== id);
    this.asked.delete(id);
  }

  /**
   * The user's decision on a card. When nobody waits for it any more, nothing was done and nothing is recorded as done:
   * allowed, the next request for the same goes through once, and an agent still at work is told; denied, the card closes.
   */
  approve(runId: string, approvalId: string, decision: 'allow' | 'always' | 'deny', message?: string): void {
    const run = this.runs.get(runId);
    const req = run?.approvals?.find((a) => a.id === approvalId);
    const open = this.asked.get(approvalId);
    if (!run || !req || !open) throw new Error(L('這個核准請求已經失效', 'This approval request is no longer pending'));
    const allow = decision !== 'deny';
    const note = message?.trim() || undefined;
    this.removeCard(run, req.id);
    if (decision === 'always') this.allowAlways.set(run.id, (this.allowAlways.get(run.id) ?? new Set()).add(open.always));
    // A permission that stands until it is used is said in the conversation.
    const late = allow && !!req.abandoned;
    const said = `${req.tool} ${req.summary}`;
    this.log(run, late ? L(`你允許了：${said}，下次要求時會直接通過`, `You allowed: ${said}; the next request for it goes through`) : allow ? L(`你允許了：${said}`, `You allowed: ${said}`) : L(`你拒絕了：${said}`, `You denied: ${said}`), allow ? 'info' : 'warn', late);
    for (const c of [...open.calls]) c.end({ allow, message: note });
    if (late) {
      const x = req.external;
      if (x) run.config.preApproved = [...(run.config.preApproved ?? []), { ...x, late: { agentId: req.agentId, ts: now(), note } }];
      else this.allowedOnce.set(run.id, (this.allowedOnce.get(run.id) ?? new Set()).add(open.same));
      if (['running', 'queued', 'paused'].includes(run.agents[req.agentId]?.status)) {
        const what = x ? `${x.kind} ${x.target}` : `${req.tool} ${oneLine(req.summary, 300)}`;
        const news = `The user has now allowed what you asked for earlier; that call had already ended, so nothing was done: ${what}. If it is still needed, make the same call again${x ? ' (confirm_external_action)' : ''}: it goes through without asking, once.${note ? ` The user added: ${note}` : ''}`;
        this.lateNews.set(req.agentId, (this.lateNews.get(req.agentId) ?? new Map()).set(open.same, news));
      }
    }
    this.touch(run);
  }

  /** An agent that goes on although a request of its own is open longer than its CLI lets a call run: the CLI gave up on that call without saying so. */
  private wentOn(info: AgentRunInfo) {
    for (const { calls } of this.asked.values()) for (const c of [...calls]) if (c.agentId === info.id && now() - c.since > (this.toolTimeout(info) ?? 60) * 1000) c.leave();
  }

  /** An external action asked for before Aivenue was restarted, or the workflow stopped: its card, which nobody waits for. */
  private reopenCard(run: WorkflowRun, a: { id: string; agentId: string; ts: number }, x: NonNullable<ApprovalRequest['external']>) {
    const input = externalInput(x);
    run.approvals = [...(run.approvals ?? []), { id: a.id, agentId: a.agentId, provider: run.agents[a.agentId]?.provider ?? '', ...this.cardOf(run, 'external_action', input), ts: a.ts, abandoned: true }];
    this.asked.set(a.id, { same: sameAsk('external_action', input), always: alwaysKey('external_action', input), calls: new Set() });
  }

  /**
   * A workflow read from disk: the agents that asked are gone. An external action stays on screen, for the user to decide
   * and the next request to take over; a command or a sub-agent is asked about again when it comes up.
   */
  private loadApprovals(run: WorkflowRun) {
    for (const a of run.approvals?.splice(0) ?? []) if (a.external) this.reopenCard(run, a, a.external);
    // (Cut off right at its end: over, but its list not written yet.)
    if (run.status !== 'interrupted') this.closeApprovals(run);
  }

  /**
   * The workflow is over: external actions the user never answered, or allowed when no agent asked again, were not done.
   * They go to the denied ones, with the reason, so each can still be allowed ("allow and continue"). False: there was nothing.
   */
  private closeApprovals(run: WorkflowRun): boolean {
    const cards = run.approvals ?? [];
    const late = (run.config.preApproved ?? []).filter((p) => p.late);
    this.allowedOnce.delete(run.id);
    if (!cards.length && !late.length) return false;
    const missed = (x: { kind: string; target: string; details: string }, o: Pick<DeniedAction, 'agentId' | 'ts' | 'missed' | 'note'>) =>
      (run.deniedActions ??= []).push({ id: randomUUID().slice(0, 8), kind: x.kind, target: x.target, details: x.details, ...o });
    for (const a of cards) {
      for (const c of [...(this.asked.get(a.id)?.calls ?? [])]) c.end({ allow: false, gone: true, message: NO_ANSWER });
      this.removeCard(run, a.id);
      if (a.external) missed(a.external, { agentId: a.agentId, ts: now(), missed: 'unanswered' });
    }
    for (const p of late) missed(p, { agentId: p.late!.agentId, ts: p.late!.ts, missed: 'late', ...(p.late!.note ? { note: p.late!.note } : {}) });
    if (late.length) run.config.preApproved = run.config.preApproved!.filter((p) => !p.late);
    return true;
  }

  /**
   * An external action was allowed and is recorded as done. The same one, denied or not answered before, leaves the list of
   * those that were not done: "allow and continue" there would do it a second time. In an earlier message of the
   * conversation its entry leads to this one instead. A release or a PR has only its repository as the target: described
   * in other words it may be another one, and what was not done stays listed.
   */
  private settleDenied(run: WorkflowRun, x: { kind: string; target: string; details: string }) {
    const same = sameAsk('external_action', externalInput(x));
    const inWords = x.kind === 'release' || x.kind === 'pull_request';
    const thread = (r: WorkflowRun) => r.config.threadId ?? r.id;
    for (const r of this.runs.values()) {
      if (thread(r) !== thread(run)) continue;
      const list = (r.deniedActions ?? []).filter((d) => !d.continuedIn && (!inWords || d.details === x.details) && sameAsk('external_action', externalInput({ ...d, kind: normalizeKind(d.kind) })) === same);
      if (!list.length) continue;
      if (r === run) r.deniedActions = r.deniedActions!.filter((d) => !list.includes(d));
      else for (const d of list) d.continuedIn = run.id;
      this.touch(r, r === run ? now() : r.updatedAt);
    }
  }

  /** A stopped workflow goes on: what closeApprovals listed is open again, the card or the user's late "allow". */
  private reopenApprovals(run: WorkflowRun) {
    const list = (run.deniedActions ?? []).filter((d) => d.missed && !d.continuedIn);
    if (!list.length) return;
    run.deniedActions = run.deniedActions!.filter((d) => !list.includes(d));
    for (const d of list) {
      const x = { kind: d.kind, target: d.target, details: d.details };
      if (d.missed === 'late') run.config.preApproved = [...(run.config.preApproved ?? []), { ...x, late: { agentId: d.agentId, ts: d.ts, note: d.note } }];
      else this.reopenCard(run, d, x);
    }
  }

  /** Seconds this agent's CLI lets a tool call run, when its definition says so. */
  private toolTimeout(info: Pick<AgentRunInfo, 'provider'>): number | undefined {
    const sec = Number(this.d.registry.get(info.provider)?.toolTimeoutSec);
    return sec > 0 ? sec : undefined;
  }

  /** Whether the CLI may have given up on this call without saying so (many do after 60 s). */
  private maybeUnread(info: AgentRunInfo, call: ToolCall): boolean {
    return now() - call.since > (this.toolTimeout(info) ?? 60) * 1000 - 2000;
  }

  /** How long a waiting tool holds one call of this agent: `margin` seconds less than its CLI allows (60 s when not known), at most 4 minutes. */
  private waitMs(info: Pick<AgentRunInfo, 'provider'>, margin = 10): number {
    return Math.max(1, Math.min(240, (this.toolTimeout(info) ?? 60) - margin)) * 1000;
  }

  /** `caller`: aborted when nobody waits for the result any more (its connection to the hub closed). */
  async callTool(secret: string, name: string, args: Record<string, unknown>, caller?: AbortSignal): Promise<string> {
    const s = this.sessions.get(secret);
    if (!s) throw new Error('Aivenue session expired');
    if (s.onTestCall) {
      s.onTestCall();
      return JSON.stringify(this.d.registry.list().map((p) => ({ id: p.spec.id, name: p.spec.name, installed: p.installed })));
    }
    const run = this.runs.get(s.workflowId);
    const info = run?.agents[s.agentId];
    if (!run || !info) throw new Error('Aivenue session not found');
    // A CLI kept running after its turn (or a leftover background process) can't act on a finished conversation.
    if (!['running', 'paused', 'waiting_human'].includes(run.status) || !['running', 'queued', 'paused'].includes(info.status)) throw new Error('This agent turn has ended; Aivenue tools are no longer available to it');
    if (!this.toolsFor(secret).some((t) => t.name === name)) throw new Error(`Tool ${name} is not available to the ${info.role} role`);
    this.wentOn(info);
    const call: ToolCall = { since: now(), gone: AbortSignal.any([caller, this.agentAborts.get(info.id)?.signal, this.aborts.get(run.id)?.signal].filter((x) => x !== undefined)) };
    // (An answer may take long, an approval above all: how silent the agent is counts from when it gets it.)
    let text = await this.runTool(run, info, name, args, call).finally(() => (info.lastEventAt = now()));
    // The CLI gave up on this call, or the turn that made it was stopped (a message from the user, a pause): nobody reads
    // its result, so what waits for the agent stays for the next one.
    if (call.gone.aborted) return text;
    // Nor does the agent read an approval (Claude Code itself does, as JSON), or perhaps the result of a call that took
    // long (e.g. when the user took longer to allow it): the next result carries it.
    if (name === 'approval_prompt' || this.maybeUnread(info, call)) return text;
    // Notices about its sub-agents ride along with the parent's next tool result.
    const notes = this.inbox.get(info.id);
    if (notes?.length) {
      this.inbox.delete(info.id);
      text += `\n\nAIVENUE NOTICE (about your sub-agents; decide: retry it, adjust its task, replace it with another provider, or do it yourself):\n${notes.map((n) => `- ${n}`).join('\n')}`;
    }
    // And Aivenue's own: its work after a compaction, waiting by hand, a background job it found, a job it waits for ended.
    const own = [...(this.notices.get(info.id) ?? []), ...(this.lateNews.get(info.id)?.values() ?? []), this.takeJobNotice(run, info)].filter(Boolean);
    this.notices.delete(info.id);
    this.lateNews.delete(info.id);
    if (own.length) text += `\n\nAIVENUE NOTICE:\n${own.join('\n\n')}`;
    const mail = this.takeMail(run, info);
    return mail ? `${text}\n\n${mail}` : text;
  }

  /** The Aivenue review issues each author round was asked to address ("<run>|<stage>|<round>"). */
  private askedIssues = new Map<string, string[]>();

  /**
   * Checks an author's responses against the round: an id that is not one of the Aivenue issues it was asked about
   * (a GitHub thread id, a made-up one) is kept as sent but marked unmatched — counted as neither fixed nor rebutted —
   * and a response whose source is also an open decision is marked as conflicting with it. Unclassified actions,
   * unmatched ids and conflicts are said in the run log; the returned text tells the author.
   */
  private checkResponses(run: WorkflowRun, info: AgentRunInfo, responses: IssueResponse[] | undefined, decisions: OpenDecision[] | undefined): string {
    if (!responses?.length) return '';
    const asked = this.askedIssues.get(`${run.id}|${info.stage}|${info.round}`) ?? [];
    // A PR thread's comment links stand for the thread: a decision citing them is about the same source.
    const links = new Map((run.prReviews?.threads ?? []).map((t) => [t.id, t.comments.map((c) => c.url).filter((u): u is string => !!u)]));
    const texts = (decisions ?? []).map((d) => ({ id: d.id, text: [d.question, ...d.sources, ...d.positions.flatMap((p) => [p.view, p.source ?? ''])].join('\n') }));
    for (const r of responses) {
      if (!asked.includes(r.issue_id)) r.unmatched = true;
      const refs = [r.issue_id, ...(links.get(r.issue_id) ?? [])].filter(Boolean);
      const hit = texts.find((d) => refs.some((x) => d.text.includes(x)));
      if (hit) r.conflict = hit.id;
    }
    const unclassified = responses.filter((r) => r.action === 'unclassified');
    const unmatched = responses.filter((r) => r.unmatched);
    const conflicts = responses.filter((r) => r.conflict);
    const who = this.label(info);
    if (unclassified.length) {
      const list = unclassified.map((r) => `${r.issue_id || '?'}${r.given ? ` ("${r.given}")` : ''}`).join(', ');
      this.log(run, L(`${who} 對 ${list} 的回應不是「已修正」或「反駁」，記為未分類`, `${who} answered ${list} with neither fixed nor rebutted: kept as unclassified`), 'warn', true);
    }
    if (unmatched.length) {
      const list = unmatched.map((r) => r.issue_id || '?').join(', ');
      this.log(run, L(`${who} 回應的 ${list} 不是這一輪的審查問題：照原樣保存，不算已修正或反駁`, `${who} responded to ${list}, which ${unmatched.length === 1 ? 'is' : 'are'} not review issues of this round: kept as sent, counted as neither fixed nor rebutted`), 'warn', true);
    }
    if (conflicts.length) {
      const list = conflicts.map((r) => `${r.issue_id} ↔ ${r.conflict}`).join(', ');
      this.log(run, L(`${who} 的回應與待決事項指向同一來源：${list}`, `${who}'s responses and open decisions point at the same source: ${list}`), 'warn', true);
    }
    const notes = [
      unclassifiedNotice(responses).trim(),
      unmatched.length
        ? `Note: ${unmatched.map((r) => r.issue_id || '(no issue_id)').join(', ')} ${unmatched.length === 1 ? 'is' : 'are'} not ${asked.length ? `among the review issues of this round (${asked.join(', ')})` : `${unmatched.length === 1 ? 'a review issue' : 'review issues'} (this round had none to respond to)`}: excluded from this round's issue responses — kept as you sent ${unmatched.length === 1 ? 'it' : 'them'}, counted as neither fixed nor rebutted.`
        : '',
      conflicts.length ? `Note: ${conflicts.map((r) => `the response to ${r.issue_id} (${r.action}) and open decision ${r.conflict}`).join('; ')} point at the same source.` : '',
    ].filter(Boolean);
    // Received as it is: the notes say what was recorded; correcting them is optional (a submission that cannot be
    // read, misses what is required or would misroute the work is refused by the tool instead).
    return notes.length ? ` ${notes.join(' ')} ${OPTIONAL_CORRECTION}` : '';
  }

  private async runTool(run: WorkflowRun, info: AgentRunInfo, name: string, args: Record<string, unknown>, call: ToolCall): Promise<string> {
    const sub = this.submissions.get(info.id) ?? {};
    this.submissions.set(info.id, sub);
    if (name.startsWith('submit_')) {
      this.requireChildrenSettled(run, info);
      this.requireBackgroundRegistered(run, info);
      run.lastProgressAt = now();
      this.keepFindings(run, info, args.findings);
      this.keepHandover(run, info, args.handoff);
    }
    switch (name) {
      case 'submit_plan': {
        const p = parsePlan(args);
        if (!p) throw new Error('Invalid plan: provide summary, markdown and steps[]');
        if (run.config.verify?.enabled && !p.plan.goal?.metrics.length) throw new Error('Goal verification is on: include goal {statement, metrics: [{id, name, target, how}]} with measurable acceptance metrics.');
        sub.plan = p;
        return `Plan received by Aivenue.${this.checkResponses(run, info, p.responses, p.openDecisions)} You can finish your turn now.`;
      }
      case 'submit_review': {
        const r = parseReview(args);
        if (!r) throw new Error('Invalid review: verdict must be "approve" or "revise"');
        if (run.config.review && info.role === 'code_reviewer') this.requireReport(run, info, r);
        sub.review = r;
        return 'Review received by Aivenue. You can finish your turn now.';
      }
      case 'submit_work': {
        const w = parseWork(args);
        if (!w) throw new Error('Invalid submission: provide summary');
        sub.work = w;
        return `Work received by Aivenue.${this.checkResponses(run, info, w.responses, w.openDecisions)} You can finish your turn now.`;
      }
      case 'submit_verification': {
        const v = parseVerification(args);
        if (!v) throw new Error('Invalid verification: outcome must be met, not_met, invalid_evidence or defect');
        if (!v.metrics.length) throw new Error('List every acceptance metric you measured (id, value, met, evidence).');
        sub.verification = v;
        return 'Verification received by Aivenue; it decides who works next. You can finish your turn now.';
      }
      case 'submit_ruling': {
        const r = parseRulings(args);
        if (!r?.length) throw new Error('Give one ruling per disputed issue: {issue_id, ruling: "uphold"|"dismiss", reason}');
        sub.rulings = r;
        return 'Ruling received by Aivenue. You can finish your turn now.';
      }
      case 'search_records': {
        const str = (k: string) => (typeof args[k] === 'string' && (args[k] as string).trim() ? (args[k] as string).trim().slice(0, 300) : undefined);
        const q: RecordQuery = { q: str('q'), role: str('role'), agentId: str('agent_id'), stage: str('stage'), round: Number(args.round) || undefined, file: str('file'), issueId: str('issue_id'), limit: Number(args.limit) || undefined };
        const hits: unknown[] = searchRecords(run, (id) => this.events(run.id, id), q);
        // And the CI logs kept for this workflow (marked as CI output), when searching by words.
        if (q.q && !q.role && !q.agentId && !q.stage && !q.round && !q.file && !q.issueId && run.ci) hits.push(...searchCiLogs(this.d.store.dirOf(run.id), run.ci, q.q));
        return hits.length ? JSON.stringify(hits) : 'No matching records.';
      }
      case 'report_skill_use': {
        const u = parseSkillUse(args);
        if (!u) throw new Error('name is required');
        const list = (info.skillUses ??= []);
        const same = list.findIndex((x) => x.name === u.name);
        if (same >= 0) list[same] = { ...list[same], ...Object.fromEntries(Object.entries(u).filter(([, v]) => v !== undefined)), ts: now() };
        else if (list.length < 50) list.push({ ...u, ts: now() });
        this.touch(run);
        return u.verified ? 'Recorded as applied and verified.' : 'Recorded as applied. Report again with verified=true once you checked it.';
      }
      case 'wait_for':
        return this.waitFor(run, info, args, call);
      case 'gpu_status':
        return JSON.stringify(this.resources.gpus());
      case 'gpu_acquire': {
        const count = Math.min(16, Math.max(1, Math.round(Number(args.count) || 1)));
        if (!this.resources.gpus().length) throw new Error('No NVIDIA GPU found (nvidia-smi is not available).');
        const got = this.resources.acquire({ workflowId: run.id, agentId: info.id }, count, { maxUsedMB: Number(args.max_used_mb) || undefined });
        if (!got) return JSON.stringify({ status: 'busy', hint: 'Not enough free GPUs right now. Use wait_for {check, gpus} to wait for them.', gpus: this.resources.gpus() });
        this.noteGpus(run, info, got);
        return JSON.stringify({ status: 'locked', gpus: got, hint: `Run your job with CUDA_VISIBLE_DEVICES=${got.join(',')}. Call gpu_release when it is done.` });
      }
      case 'gpu_release': {
        const freed = this.resources.release(run.id, info.id);
        run.gpuLocks = (run.gpuLocks ?? []).filter((l) => l.agentId !== info.id);
        this.touch(run);
        return freed.length ? `Released GPU ${freed.join(', ')}.` : 'You held no GPU.';
      }
      case 'track_process': {
        const said = Math.round(Number(args.pid));
        if (!said || said <= 0) throw new Error('pid must be a process id');
        const pid = await this.jobPid(run, said);
        if (!pid) throw new Error(`Process ${said} started before this conversation did, so none of its agents started it; nothing was registered. If ${said} is what $! gave in Git Bash, that job has ended (it is a number of Git Bash's own, not a Windows PID); otherwise find its PID with Get-Process. To wait for a program you did not start, use wait_for.`);
        const cleanup = ['aivenue', 'agent', 'keep'].includes(String(args.cleanup)) ? (String(args.cleanup) as 'aivenue') : 'agent';
        const list = (run.processes ??= []).filter((p) => p.pid !== pid);
        // Long runs start many: the oldest ended ones make room.
        for (let i = list.findIndex((p) => p.alive === false); list.length >= 300 && i >= 0; i = list.findIndex((p) => p.alive === false)) list.splice(i, 1);
        const str = (k: string) => (typeof args[k] === 'string' && (args[k] as string).trim() ? (args[k] as string).trim().slice(0, 500) : undefined);
        const expected = parseSize(args.expected_size);
        if (args.expected_size !== undefined && !expected) throw new Error('expected_size must look like "15.6GB", "800MB" or a number of bytes');
        const notify = args.notify_when_done === true || undefined;
        list.push({ pid, purpose: String(args.purpose ?? '').slice(0, 200), cleanup, agentId: info.id, startedAt: now(), alive: pidAlive(pid), checkedAt: now(), log: str('log'), watchFile: str('watch_file'), expectedBytes: expected, notify });
        run.processes = list;
        // (Aivenue had found it too, and asked for this.)
        this.notices.set(info.id, (this.notices.get(info.id) ?? []).filter((n) => !n.includes(`track_process {pid: ${pid},`)));
        void this.markStart(run, list[list.length - 1]);
        const launchNote = await this.matchLaunch(run, info, pid, str('launch'));
        this.touch(run);
        const how = expected && str('watch_file') ? ' Its progress is the size of the watched file.' : str('log') ? ' Its progress is read from its log.' : ' Add watch_file + expected_size or log so the user sees its progress, or report it with update_process.';
        const wake = notify ? ' When you have nothing else to do, end your turn without submitting: Aivenue continues this conversation when it ends.' : '';
        return (pidAlive(pid) ? `Tracking process ${pid}.` : `Process ${pid} is not running (registered anyway).`) + how + wake + launchNote;
      }
      case 'dismiss_launch': {
        const id = String(args.launch ?? '').trim();
        const reason = args.reason === 'foreground' || args.reason === 'ended' || args.reason === 'registered' ? args.reason : undefined;
        if (!reason)
          throw new Error(
            'reason must be "foreground" (Aivenue misread a command that ran in the foreground and finished), "ended" (it ran in the background and ended; its PID cannot be found) or "registered" (it runs as a process you registered with track_process, which Aivenue could not confirm is it; give pid)',
          );
        const note = String(args.note ?? '').trim().slice(0, 500);
        if (!note) throw new Error('note is required: say how you know (what the command did, how you can tell it finished or which process it is)');
        const pid = Math.round(Number(args.pid)) || undefined;
        if (reason === 'registered' && !(pid && (run.processes ?? []).some((p) => p.pid === pid && p.agentId === info.id)))
          throw new Error('With reason "registered", give pid: a process you registered with track_process (register it first).');
        const open = this.openLaunches(run, info);
        const hit = open.find((x) => x.l.id === id);
        if (!hit) throw new Error(`There is no open launch ${id || '(none given)'}; open: ${open.map((x) => x.l.id).join(', ') || 'none'}`);
        this.launches.set(hit.agentId, (this.launches.get(hit.agentId) ?? []).filter((x) => x !== hit.l));
        (run.unconfirmedLaunches ??= []).push({ agentId: info.id, command: hit.l.cmd.slice(0, 500), reason, note, ts: now(), ...(reason === 'registered' ? { pid } : {}) });
        const cmd = hit.l.cmd.length > 160 ? `${hit.l.cmd.slice(0, 159)}…` : hit.l.cmd;
        this.log(
          run,
          reason === 'foreground'
            ? L(`${this.label(info)} 表示 Aivenue 把這個指令誤判為背景工作，它其實在前景執行完畢（未經確認）：\`${cmd}\`。理由：${note}`, `${this.label(info)} says Aivenue misread this command as a background job; it ran in the foreground and finished (not confirmed): \`${cmd}\`. Reason: ${note}`)
            : reason === 'ended'
              ? L(`${this.label(info)} 表示這個背景工作已經結束、找不到它的 PID（未經確認）：\`${cmd}\`。說明：${note}`, `${this.label(info)} says this background job already ended and its PID cannot be found (not confirmed): \`${cmd}\`. Note: ${note}`)
              : L(`${this.label(info)} 表示這個背景工作就是它登記的 PID ${pid}，Aivenue 無法確認（未經確認）：\`${cmd}\`。說明：${note}`, `${this.label(info)} says this background job is PID ${pid}, which it registered; Aivenue could not confirm it (not confirmed): \`${cmd}\`. Note: ${note}`),
          'warn',
          true,
        );
        this.touch(run);
        return `Launch ${id} closed as unconfirmed (${reason}); the user sees your reason.`;
      }
      case 'ask_user': {
        const question = String(args.question ?? '').trim().slice(0, 3000);
        if (!question) throw new Error('question is required');
        const options = (Array.isArray(args.options) ? args.options : [])
          .map((x: unknown) => String(x ?? '').trim().slice(0, 200))
          .filter(Boolean)
          .slice(0, 6);
        this.questions.set(info.id, { question, options });
        // Its turn stops here; the answer starts the next one (no tool call has to stay open while the user decides).
        this.pausedAgents.add(info.id);
        setTimeout(() => this.agentAborts.get(info.id)?.abort(), 400);
        return 'Your question is shown to the user as a decision. Stop here and end your turn now; their answer comes in your next message.';
      }
      case 'reply_user': {
        const text = String(args.text ?? '').trim().slice(0, 1000);
        if (!text) throw new Error('text is required');
        const msgs = run.userMessages ?? [];
        // (What it said before it called this tool was only taken for its answer, see autoReply.)
        const open = (x: NonNullable<WorkflowRun['userMessages']>[number]) => !x.replies?.some((r) => r.agentId === info.id && !r.auto);
        // (Those words stand in the conversation already; so does the answer then. But told a message beside them, it answers that.)
        const told = [...(this.telling.get(info.id) ?? []), ...(this.toldIn.get(info.sessionId ?? '') ?? [])];
        const asked = msgs.some((x) => x.text && open(x) && told.some((t) => t.includes(x.text.slice(0, 200))));
        if (this.owesReply.delete(info.id) && !asked) {
          this.log(run, L(`${this.label(info)} 回覆你：${text}`, `${this.label(info)} answers you: ${text}`), 'info', true);
          this.touch(run);
          return 'Answer shown to the user. Now follow what they wrote and continue your task.';
        }
        // The newest message this agent got and has not answered yet.
        const m = [...msgs].reverse().find((x) => x.deliveredTo?.includes(info.id) && open(x)) ?? msgs[msgs.length - 1];
        if (!m) throw new Error('There is no message from the user to answer');
        const changesPlan = args.changes_plan === true;
        (m.replies ??= []).push({ agentId: info.id, who: `${this.providerName(info.provider)} · ${roleLabel(info.role)}`, text, ts: now(), changesPlan });
        this.touch(run);
        if (changesPlan && info.role === 'executor' && run.config.plan.enabled && run.plan) {
          // Stop this turn right after the answer; the planner updates the plan, then this agent goes on with it.
          this.amendFor.set(info.id, m.text);
          this.pausedAgents.add(info.id);
          setTimeout(() => this.agentAborts.get(info.id)?.abort(), 400);
          return 'Answer shown to the user. Aivenue now has the planner update the plan for this message: stop here and end your turn; you will get the updated plan to continue with.';
        }
        return 'Answer shown to the user. Now follow the message and continue your task.';
      }
      case 'update_process': {
        const pid = Math.round(Number(args.pid));
        const p = run.processes?.find((x) => x.pid === pid);
        if (!p) throw new Error(`Process ${pid} is not registered; call track_process first`);
        const percent = args.percent === undefined ? undefined : Math.min(100, Math.max(0, Number(args.percent)));
        p.progress = { percent: Number.isFinite(percent) ? percent : undefined, note: typeof args.note === 'string' ? args.note.slice(0, 300) : undefined, at: now() };
        this.touch(run);
        return 'ok';
      }
      case 'stop_subagent': {
        const id = String(args.subagent_id ?? '');
        const child = run.agents[id];
        if (!child || child.parentId !== info.id) throw new Error(`${id} is not one of your sub-agents`);
        if (typeof args.handoff === 'string' && args.handoff.trim()) {
          child.handoff = args.handoff.trim().slice(0, 300);
          this.touch(run);
          return `${id} keeps running after your turn, until the workflow ends at the latest; hand-off noted.`;
        }
        if (child.status === 'running' || child.status === 'queued' || child.status === 'paused') {
          this.agentAborts.get(id)?.abort();
          this.stopWaiting(child);
        }
        return `Stopped ${id}.`;
      }
      case 'report_progress': {
        const stepId = String(args.step_id ?? '').trim();
        const status = ['in_progress', 'done', 'blocked', 'skipped'].includes(String(args.status)) ? (String(args.status) as 'in_progress') : 'in_progress';
        const note = args.note ? String(args.note).slice(0, 500) : undefined;
        let step = run.steps.find((st) => st.id === stepId.slice(0, 40));
        if (!step) {
          if (run.steps.length >= 100) throw new Error('Too many steps; update existing step ids instead');
          step = { id: stepId.slice(0, 40) || String(run.steps.length + 1), title: note ?? `${L('步驟', 'Step')} ${stepId}`, status: 'pending' };
          run.steps.push(step);
        }
        step.status = status;
        if (note) step.note = note;
        this.touch(run);
        return 'ok';
      }
      case 'list_providers':
        return JSON.stringify(this.spawnable(run));
      case 'approval_prompt': {
        // Claude Code's --permission-prompt-tool contract.
        const d = await this.requestApproval(run, info, String(args.tool_name ?? 'tool'), args.input, call);
        return JSON.stringify(d.allow ? { behavior: 'allow', updatedInput: args.input ?? {} } : { behavior: 'deny', message: d.message ?? 'The user denied this action.' });
      }
      case 'read_context': {
        // A CI log Aivenue kept for this workflow, in pages (only this workflow's records).
        if (typeof args.ci_log === 'string' && args.ci_log.trim()) return ciLogPage(this.d.store.dirOf(run.id), run.ci, args.ci_log.trim(), Number(args.page) || 1);
        const topic = String(args.topic ?? '').trim();
        if (topic) {
          if (/^user$/i.test(topic)) return userWordsTopic(run, typeof args.from === 'string' ? args.from : undefined);
          if (/^previous$/i.test(topic)) return earlierPlanTopic(run);
          if (/^log$/i.test(topic)) return logPage(conversationLog(run, (aid) => this.events(run.id, aid)), Number(args.page) || 1);
          if (/^knowledge$/i.test(topic)) return run.knowledge ? `SHARED KNOWLEDGE (organized from ${run.knowledge.notes} notes; newer notes are in the shared context):\n${run.knowledge.doc}` : 'No organized knowledge yet: read the shared notes in the shared context, or read_context {topic: "facts"}.';
          const topics = buildTopics(run, (aid) => this.events(run.id, aid));
          return /^index$/i.test(topic) ? topicList(topics) : topicDetail(run, topics, topic);
        }
        const id = String(args.agent_id ?? '').trim();
        if (!id) return overview(run, (aid) => this.events(run.id, aid));
        if (id === 'notes') return allNotes(run);
        const target = run.agents[id] ?? Object.values(run.agents).find((a) => a.id.startsWith(id));
        if (!target) throw new Error(`Unknown agent_id ${id}. Call read_context {} to list agents.`);
        // One tool call exactly (the run a shortened entry points to), its output in pages.
        if (args.event !== undefined && args.event !== null && args.event !== '') {
          const seq = Number(args.event);
          if (!Number.isInteger(seq)) throw new Error('event must be the event number of a tool call (an integer)');
          return toolCallPage(this.events(run.id, target.id), agentLabel(target), seq, Number(args.page) || 1);
        }
        const part =args.part === 'messages' || args.part === 'tools' ? args.part : 'all';
        const page = Number(args.page) > 1 ? Math.floor(Number(args.page)) : 1;
        const handover = target.handover?.text && !target.handover.auto && page === 1 && part !== 'tools' ? `ITS HAND-OFF:\n${target.handover.text}\n\n` : '';
        return `${part === 'all' ? 'CONVERSATION' : part === 'messages' ? 'MESSAGES' : 'TOOL CALLS'} OF ${agentLabel(target)} [${target.status}]\n\n${handover}${formatTranscript(this.events(run.id, target.id), { budget: TRANSCRIPT_PAGE, prompts: args.include_prompts === true, part, page })}`;
      }
      case 'post_note': {
        const text = String(args.text ?? '').trim();
        if (!text) throw new Error('text is required');
        const kind = ['fact', 'inference', 'decision'].includes(String(args.kind)) ? (String(args.kind) as 'fact') : 'inference';
        const note: SharedNote = { id: randomUUID().slice(0, 8), agentId: info.id, text, kind, ts: now() };
        (run.notes ??= []).push(note);
        this.memoryNote(run, info, note);
        this.refreshShared(run);
        this.touch(run);
        return 'Note shared with all later agents.';
      }
      case 'ask_advisor':
        return this.askAdvisor(run, info, args, call);
      case 'confirm_external_action': {
        // Always asked, whatever the permission level: pushes, PRs and comments are visible to others and hard to take back.
        const kind = normalizeKind(String(args.kind ?? 'other'));
        const input = { command: kind, target: String(args.target ?? '').slice(0, 300), details: String(args.details ?? '').slice(0, 4000) };
        // A resumed or repeated turn must not push, publish or comment twice.
        const done = run.sideEffects?.find((e) => e.kind === kind && e.target === input.target && e.details === input.details);
        if (done) {
          const at = new Date(done.ts).toISOString();
          if (!done.unsure) return `already done earlier in this workflow (${at}): do not do it again.`;
          // (This answer is read: from here on it counts as done.)
          done.unsure = undefined;
          this.touch(run);
          return `The user allowed this at ${at}, but it is not known whether it was done: the CLI may have given up on that call before. Check first; do it only if it was not done, exactly as you described.`;
        }
        const d = await this.requestApproval(run, info, 'external_action', input, call);
        if (d.gone) return d.message!;
        // (As the user allowed it; once, also when two calls waited for the same answer. A denial is listed once as well.)
        const { target, details } = d.allowed ?? input;
        if (d.allow && !run.sideEffects?.some((e) => e.kind === kind && e.target === target && e.details === details)) {
          (run.sideEffects ??= []).push({ kind, target, details, agentId: info.id, ts: now(), ...(this.maybeUnread(info, call) ? { unsure: true } : {}) });
          this.touch(run);
        }
        if (d.allow) this.settleDenied(run, { kind, target, details });
        else if (!run.deniedActions?.some((e) => !e.missed && !e.continuedIn && e.kind === kind && e.target === target && e.details === details)) {
          (run.deniedActions ??= []).push({ id: randomUUID().slice(0, 8), agentId: info.id, kind: input.command, target: input.target, details: input.details, note: d.message, ts: now() });
          this.touch(run);
        }
        return d.allow
          ? `approved${d.message ? ` — the user added: ${d.message}` : ''}. ${d.allowed ? `The user allowed this: ${kind} ${target}: "${details}". Do exactly that; for anything else ask again.` : 'Go ahead with exactly what you described.'}`
          : `denied${d.message ? `: ${d.message}` : ''}. Do not do it (nor a variant of it); say in your report that it was skipped.`;
      }
      case 'capture_screenshot':
        return this.screenshot(run, info, args, call);
      case 'graph_query':
      case 'graph_path':
      case 'graph_explain': {
        const g = this.d.graphify;
        if (!g) throw new Error('Graphify is not available');
        const r = await g.lookup(run.config.cwd, name === 'graph_query' ? ['query', String(args.question ?? '')] : name === 'graph_path' ? ['path', String(args.from ?? ''), String(args.to ?? '')] : ['explain', String(args.node ?? '')]);
        return r;
      }
      case 'codegraph_explore':
      case 'codegraph_node':
      case 'codegraph_search':
      case 'codegraph_callers':
      case 'codegraph_callees':
      case 'codegraph_impact': {
        const cg = this.d.codegraph;
        if (!cg) throw new Error('CodeGraph is not available');
        return cg.lookup(run.config.cwd, name as CodeGraphTool, args);
      }
      case 'rename_chat': {
        // The same rename as the sidebar's (the conversation's first message carries the name), said in the timeline.
        const name = this.rename(run.id, String(args.title ?? '')).title;
        this.log(run, L(`${this.label(info)} 把對話改名為「${name}」`, `${this.label(info)} renamed the conversation to "${name}"`), 'info', true);
        this.touch(run);
        return JSON.stringify({ renamed: name, note: 'The user sees the new name in the sidebar and above the chat.' });
      }
      case 'list_agents':
        return agentsList(run, info.id, now());
      case 'spawn_subagent':
        return this.spawnSubagent(run, info, args, call);
      case 'wait_subagent':
        return this.waitSubagent(run, info, args, call);
      case 'send_message':
        return this.sendMessage(run, info, args, call);
    }
    throw new Error(`Unknown tool ${name}`);
  }

  // ---------- provider connectivity test ----------

  testProvider(providerId: string): string {
    const spec = this.d.registry.get(providerId);
    if (!spec) throw new Error(L(`未知的供應商：${providerId}`, `Unknown provider: ${providerId}`));
    const testId = 'test-' + randomUUID().slice(0, 8);
    const dir = path.join(this.tmpDir, testId);
    fs.mkdirSync(dir, { recursive: true });
    let mcpCalled = false;
    const secret = randomUUID();
    this.sessions.set(secret, { workflowId: testId, agentId: 'test', onTestCall: () => (mcpCalled = true) });
    const started = now();
    this.d.usage.recordRun(providerId, this.d.registry.defaults(providerId).model);
    void Promise.all([this.d.registry.runAuth(providerId), this.d.capabilities.serversFor(providerId)])
      .then(([auth, mcpServers]) => {
        // Shown above the test's output, before the CLI starts (the run's own events come after it).
        if (auth?.notices?.length) this.d.push({ topic: 'test', data: { testId, providerId, event: { seq: 0, ts: now(), kind: 'info', text: auth.notices.join('\n') } } });
        if (spec.mcpRegistration) this.sessions.get(secret)!.proxyServers = mcpServers;
        const def = this.d.registry.defaults(providerId);
        return runAgent({
          spec,
          mcpServers,
          model: def.model,
          effort: def.effort,
          prompt:
            'This is a connectivity test from Aivenue. If an MCP tool named `list_providers` (server "aivenue") is available, call it once. Then reply with exactly: AIVENUE_OK',
          cwd: dir,
          mode: 'readonly',
          bridge: this.bridgeLaunch(secret),
          tmpDir: this.tmpDir,
          signal: AbortSignal.timeout(240000),
          auth,
          onEvent: (event, isUpdate) => {
            this.trackUsage(providerId, event, isUpdate, this.d.registry.defaults(providerId).model);
            this.d.push({ topic: 'test', data: { testId, providerId, event, isUpdate } });
          },
        });
      })
      .then((res) => {
        const ok = /AIVENUE_OK/.test(res.finalText);
        const result: TestResult = {
          ok: !res.error && ok,
          finalText: res.finalText,
          error: whyNothing(res) ?? (ok ? undefined : L('回覆內容不符合預期', 'Unexpected reply')),
          mcpCalled,
          durationMs: now() - started,
        };
        this.d.push({ topic: 'test', data: { testId, providerId, result } });
      })
      .catch((e) => this.d.push({ topic: 'test', data: { testId, providerId, result: { ok: false, finalText: '', error: String(e?.message ?? e), mcpCalled, durationMs: now() - started } } }))
      .finally(() => {
        this.sessions.delete(secret);
        fs.rm(dir, { recursive: true, force: true }, () => undefined);
      });
    return testId;
  }

  // ---------- workflow execution ----------

  private baselines = new Map<string, Snapshot>();
  /** CLIs kept running between turns of a session, closed after 5 idle minutes. */
  /** CLIs kept between turns: never closed while their workflow runs; closed after the idle time once it ended. */
  private pool = new CliPool(5 * 60 * 1000, (id) => ['running', 'paused', 'waiting_human'].includes(this.runs.get(id)?.status ?? ''));

  /** Settings → General: minutes a kept CLI may stay idle after its workflow ended (0: until Aivenue closes). */
  setCliIdleMinutes(minutes: number) {
    this.pool.setIdleMs(Math.max(0, minutes) * 60000);
  }
  /** Model each agent was started with (agent.model later shows what the CLI reports it actually uses). */
  private requestedModel = new Map<string, string | undefined>();

  /**
   * App shutdown (an update, a reload of VS Code): workflows still running, paused or waiting for an answer are saved as
   * they are, with the time, so the next start can go on with them (running ones by themselves, paused ones when the user
   * continues); only then are their agents stopped, without that being saved as a cancel. One that cannot be saved keeps
   * neither the others from being saved nor any agent from being stopped.
   */
  suspendAll(): void {
    this.closing = true;
    const live = [...this.runs.values()].filter((r) => r.status === 'running' || r.status === 'paused' || r.status === 'waiting_human');
    for (const r of live) {
      r.stoppedAt = now();
      this.saveNow(r);
    }
    this.d.store.freeze([...this.runs.values()]);
    for (const r of live) this.cancel(r.id);
  }

  private closing = false;

  /** Close every CLI kept running for later turns, and delete the files with keys (app shutdown). */
  shutdown() {
    clearInterval(this.capTimer);
    clearInterval(this.resetTimer);
    this.pool.closeAll();
    emptyTmp(this.tmpDir);
  }

  private startList = (run: WorkflowRun) => path.join(this.d.store.dirOf(run.id), 'start-files.json');

  /**
   * The working folder's files as the run found them, kept in the run's folder until it is over: one that goes on after
   * a restart or a stop still lists what it had changed before.
   */
  private startFiles(run: WorkflowRun, goesOn: boolean): Snapshot {
    const file = this.startList(run);
    if (goesOn) {
      try {
        const kept = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (kept.cwd === run.config.cwd) return { ...kept, files: new Map(kept.files) };
      } catch {
        // Started by a version that kept none.
      }
    }
    const files = snapshot(run.config.cwd);
    // None kept, or another folder's (its isolated copy was applied): the files as they are, less what this run is known to have changed.
    if (goesOn) for (const o of run.outputs ?? []) if (!o.count) o.status === 'added' ? files.files.delete(o.path) : files.files.set(o.path, { size: o.size, mtimeMs: 0 });
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ ...files, cwd: run.config.cwd, files: [...files.files] }));
    } catch (e) {
      this.log(run, L(`開始前的檔案清單沒有存下來（${(e as Error).message}）：重新啟動後接續時，只會列出接續之後改動的檔案`, `The list of files at the start was not saved (${(e as Error).message}): after a restart only later changes are listed`), 'warn');
    }
    return files;
  }

  /** Recompute what changed in the working folder since the run started; returns its files as they are now. */
  private updateOutputs(run: WorkflowRun): Snapshot | undefined {
    const base = this.baselines.get(run.id);
    if (!base) return undefined;
    const now = snapshot(run.config.cwd);
    this.dropNulFiles(run, base, now);
    run.outputs = diffSnapshots(run.config.cwd, base, now);
    run.outputsTruncated = base.truncated || now.truncated;
    run.outputsPartial = !!(base.unreadable || now.unreadable || now.leadsOut) || undefined;
    this.touch(run);
    return now;
  }

  /** Folders whose start took too long to keep, why and when: workflows that start there in the next ten minutes do not wait for it again. */
  private tooBig = new Map<string, { why: string; at: number }>();

  /** Before any agent works in the folder: keep what it holds, to show line by line what changes (changes.ts). */
  private async recordStart(run: WorkflowRun, goesOn: boolean): Promise<void> {
    const began = goesOn && Object.keys(run.agents).length > 0;
    // One that began without it (in an earlier version): how its files were then is not known any more.
    if (began && (!run.changes || run.changes.why)) return;
    // A stopped message this one follows cannot go on any more: what was kept of its start for that is dropped.
    const thread = run.config.threadId ?? run.id;
    for (const r of this.runs.values()) if (r !== run && r.status === 'cancelled' && (r.config.threadId ?? r.id) === thread) void forgetStart(this.changesDir(r)).catch(() => undefined);
    // What one that Aivenue's closing cut off here had changed is what stands here now, before this one changes anything.
    for (const r of this.runs.values()) if (r !== run && this.isCutOff(r) && foldersMeet(r.config.cwd, run.config.cwd)) await within(START_MS, this.endCutOff(r).catch(() => undefined), () => undefined);
    const key = folderKey(run.config.cwd);
    const at = now();
    // (It never stops a workflow: without it there is only no comparison.)
    const slow = this.tooBig.get(key);
    const { why, left }: { why?: string; left?: number } = slow && at - slow.at < 600_000
      ? { why: slow.why }
      : await within(
          START_MS + 2000,
          recordStart(this.changesDir(run), run.config.cwd, { goesOn: began }).catch((e: Error) => ({ why: e.message })),
          () => ({ why: L('開始前來不及讀完這個資料夾，沒有留下開始時的內容，所以沒有比較。', 'The folder could not be read in time before the start: its content was not kept, so there is no comparison.') }),
        );
    if (why && now() - at >= START_MS) this.tooBig.set(key, { why, at });
    run.changes = why ? { why } : began && run.changes?.undo ? { undo: run.changes.undo } : {};
    if (left) this.log(run, L(`有 ${left.toLocaleString()} 個檔案太大、太多或讀不到，沒有留下開始時的內容：之後看不到它們改了哪幾行`, `${left.toLocaleString()} file(s) were too big, too many or not readable: their content at the start was not kept, so their changed lines cannot be shown`));
    this.touch(run);
  }

  /** It is over: keep the files that changed, as they were and as they are now. */
  private async recordEnd(run: WorkflowRun, now?: Snapshot): Promise<void> {
    const base = this.baselines.get(run.id);
    if (!base || !now || !run.changes || run.changes.why) return;
    const failed = (e: string) => L(`沒有留下改動的內容，所以沒有比較：${e}`, `What changed could not be kept, so there is no comparison: ${e}`);
    const why = await within(
      120_000,
      recordEnd(this.changesDir(run), run.config.cwd, base, now, run.outputs ?? [], { goesOn: run.status === 'cancelled' }).catch((e: Error) => failed(e.message)),
      () => failed(L('讀取太久', 'reading took too long')),
    );
    run.changes = why ? { why } : run.changes.undo ? { undo: run.changes.undo } : {};
  }

  /**
   * What still works on the files of a folder a workflow starts in: one that is over and compares them, 還原 or 套用. What the
   * new one changes is not theirs, and it finds the files as they leave them.
   */
  private othersFinish(run: WorkflowRun): Promise<unknown> | undefined {
    const ends: Promise<unknown>[] = [];
    for (const [id, done] of this.executions) {
      const r = id === run.id ? undefined : this.runs.get(id);
      if (r && !LIVE.has(r.status) && foldersMeet(r.config.cwd, run.config.cwd)) ends.push(done);
    }
    const files = this.changingIn(run.config.cwd);
    if (files.length) this.log(run, L('這個資料夾正在還原或套用檔案，完成後就開始', 'Files of this folder are being brought back or applied: this starts when that is done'), 'info', true);
    if (!ends.length && !files.length) return undefined;
    const stopped = new Promise((res) => this.aborts.get(run.id)?.signal.addEventListener('abort', res, { once: true }));
    return Promise.all([within<unknown>(15000, Promise.all(ends), () => undefined), Promise.race([Promise.all(files), stopped])]);
  }

  /**
   * Windows: the files called `nul` that the agents' commands left since the run started (nulFiles.ts) are deleted, not
   * listed, and named in the record once. One that was there before stays; so does every one when the folder was not
   * listed whole at the start, since it is not known then which was there.
   */
  private dropNulFiles(run: WorkflowRun, before: Snapshot, after: Snapshot) {
    if (before.truncated || before.unreadable) return;
    const gone = [...after.files.keys()].filter((f) => isNulFile(f, this.d.platform) && !before.files.has(f) && deleteNulFile(path.join(run.config.cwd, f)));
    if (!gone.length) return;
    for (const f of gone) after.files.delete(f);
    const text = L(`刪除了 agent 的指令誤留的檔案 ${gone.join('、')}，它會讓 git add 失敗`, `Deleted ${gone.join(', ')}, left by mistake by an agent's command: git add fails on it`);
    if (!run.log.some((l) => l.text === text)) this.log(run, text, 'info', true);
  }

  /** True when the path is a file some run produced (so the UI may preview / open it), or one in its folder that an agent still at work changed. */
  isOutputFile(abs: string): boolean {
    const p = path.resolve(abs);
    for (const r of this.runs.values()) {
      if (r.outputs?.some((o) => (o.status !== 'deleted' || o.restore === 'done') && (path.resolve(o.abs) === p || (!!o.count && isInside(path.resolve(o.abs), p))))) return true;
      if (isInside(path.resolve(r.config.cwd), p) && Object.values(r.agents).some((a) => a.stats.filesChanged.some((f) => path.resolve(r.config.cwd, f) === p))) return true;
      if (r.screenshots?.some((s) => path.resolve(s.path) === p)) return true;
    }
    return false;
  }

  /** True when the folder is one a workflow works in (its folder, or the isolated copy its agents work in). */
  isRunFolder(abs: string): boolean {
    const key = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
    const p = key(abs);
    for (const r of this.runs.values()) {
      if (key(r.config.cwd) === p) return true;
      if (r.worktree && (key(r.worktree.origCwd) === p || key(r.worktree.cwd) === p)) return true;
    }
    return false;
  }

  /** `capture_screenshot`: render a page headlessly into <cwd>/.aivenue/screenshots and show it in the conversation. */
  private async screenshot(run: WorkflowRun, info: AgentRunInfo, args: Record<string, unknown>, call: ToolCall): Promise<string> {
    const target = String(args.target ?? '').trim();
    if (!target) throw new Error('target is required');
    const cwd = run.config.cwd;
    // Whole-computer access: its agents may read every file, so any local file may be captured too (the setting as it
    // is now: the user may change it while the workflow runs).
    const anywhere = run.config.permission === 'full';
    // Other hosts than this machine: not from a read-only plan, and only with the user's OK in manual approval.
    if (!isLoopbackUrl(resolveTarget(target, cwd, run.config.extraDirs, anywhere))) {
      const level = run.config.permission ?? 'auto';
      if (level === 'plan') throw new Error('In plan (read-only) mode only local pages and files in the working folder can be captured.');
      if (level === 'ask') {
        const d = await this.requestApproval(run, info, 'capture_screenshot', { target }, call);
        if (!d.allow) throw new Error(d.message ?? 'The user denied this screenshot.');
      }
    }
    const aivenueDir = path.join(cwd, '.aivenue');
    if (fs.existsSync(aivenueDir) && fs.lstatSync(aivenueDir).isSymbolicLink()) throw new Error('.aivenue in the working folder is a link; refusing to write screenshots through it');
    const dir = path.join(cwd, '.aivenue', 'screenshots');
    fs.mkdirSync(dir, { recursive: true });
    // Keep screenshots out of the user's git history.
    const ignore = path.join(cwd, '.aivenue', '.gitignore');
    if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '*\n');
    const base = String(args.name ?? '').replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'screenshot';
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
    const shot = await captureScreenshot({
      target,
      extraRoots: run.config.extraDirs,
      anywhere,
      cwd,
      out: path.join(dir, `${base}-${stamp}.png`),
      width: Number(args.width) || undefined,
      height: Number(args.height) || undefined,
      fullPage: args.full_page === true || args.full_page === 'true',
      waitMs: args.wait_ms === undefined ? undefined : Number(args.wait_ms),
      signal: this.agentAborts.get(info.id)?.signal,
    });
    // The conversation keeps its own copy: the working folder may be a temporary worktree or get cleaned up.
    const keep = path.join(this.d.dataDir, 'runs', run.id, 'screenshots', path.basename(shot.path));
    fs.mkdirSync(path.dirname(keep), { recursive: true });
    fs.copyFileSync(shot.path, keep);
    (run.screenshots ??= []).push({ path: keep, url: shot.url, agentId: info.id, width: shot.width, height: shot.height, ts: now() });
    this.log(run, L(`${this.label(info)} 拍了一張截圖：${target}`, `${this.label(info)} took a screenshot: ${target}`));
    this.touch(run);
    return JSON.stringify({ saved: shot.path, url: shot.url, viewport: `${shot.width}x${shot.height}`, note: 'The user can see this screenshot. Open the PNG with your image/file reading tool if you need to inspect it yourself.' });
  }

  /** Text preview of a produced file (first 200 KB). */
  readOutput(abs: string): { text: string; truncated: boolean } {
    if (!this.isOutputFile(abs)) throw new Error('not an output of any run');
    if (!fs.existsSync(abs)) throw new Error(L('這個檔案現在不在：還沒寫好，或已經移走、刪除。', 'This file is not there now: not written yet, or moved or deleted.'));
    const buf = fs.readFileSync(abs);
    const head = buf.subarray(0, 200 * 1024);
    if (head.includes(0)) throw new Error(L('這是二進位檔，無法預覽', 'Binary file, no preview'));
    return { text: head.toString('utf8'), truncated: buf.length > head.length };
  }

  /**
   * Isolated copies being applied, kept or discarded right now. Removed in the middle of that (the conversation deleted,
   * another window), the files gone from the copy would be taken for the agents' deletions and applied to the project.
   */
  private copyBusy = new Set<string>();
  private assertCopyFree(id: string) {
    if (this.copyBusy.has(id)) throw new Error(L('隔離副本正在處理，請等它完成', 'The isolated copy is being handled: wait until that is done'));
  }

  /** CLIs kept running for this conversation still have its isolated copy open (Windows then refuses to delete it). */
  private async closeClis(run: WorkflowRun) {
    await this.pool.closeSessions(Object.values(run.agents).flatMap((a) => (a.sessionId ? [a.sessionId] : [])));
    await allEnded();
  }

  /** …and what is at work on them: closing waits for it, or the project would be changed in part. */
  private copyWork = new Set<Promise<unknown>>();

  /** Apply / keep / discard the result of an isolated (worktree) run. */
  worktreeAction(id: string, action: 'apply' | 'discard' | 'keep'): Promise<string> {
    const work = this.onCopy(id, action).finally(() => this.copyWork.delete(work));
    this.copyWork.add(work);
    return work;
  }

  private async onCopy(id: string, action: 'apply' | 'discard' | 'keep'): Promise<string> {
    const run = this.runs.get(id);
    const wt = run?.worktree;
    if (!run || !wt) throw new Error(L('這個工作流沒有使用隔離模式', 'This workflow does not use isolation'));
    if (run.status === 'running' || run.status === 'paused' || run.status === 'waiting_human') throw new Error(L('請等工作流結束或先停止它', 'Wait for the workflow to finish or stop it first'));
    if (wt.state !== 'active') throw new Error(L('這個隔離副本已經處理過了', 'This isolated copy was already handled'));
    const at = action === 'apply' ? this.worksIn(wt.origCwd) : undefined;
    if (at) throw new Error(L(`「${at.config.title}」正在這個資料夾工作，請等它結束再套用`, `"${at.config.title}" is working in this folder: wait until it has ended`));
    const w = { cwd: wt.cwd, path: wt.path, branch: wt.branch, baseCommit: wt.baseCommit, repo: wt.repo, filters: wt.filters };
    this.assertCopyFree(id);
    this.copyBusy.add(id);
    // On record at once, also while Aivenue is closing: a kept result asked about again could be discarded, and with it
    // the only branch that holds it.
    const done = (state: 'applied' | 'kept' | 'discarded') => (note: string, branch = wt.branch) => {
      run.worktree = { ...wt, branch, state, note, at: now(), ...(fs.existsSync(this.leftDir(run)) ? { filesLeft: true } : {}) };
      // Follow-ups and "open folder" now point back at the user's project.
      run.config.cwd = wt.origCwd;
      if (state === 'applied') {
        for (const o of run.outputs ?? []) o.abs = path.join(wt.origCwd, o.path);
        // (What went with the copy, a folder for builds, is no file any more that could be opened.)
        run.outputs = run.outputs?.filter((o) => o.status === 'deleted' || fs.existsSync(o.abs));
      }
      this.log(run, note, 'info', true);
      this.saveNow(run, true);
    };
    try {
      if (action === 'apply') {
        const said = await this.changing(wt.origCwd, async () => {
          await this.closeClis(run);
          await this.putBackHalf(run);
          return this.applyCopy(run, w, done('applied'));
        });
        await removeWorktree(w).catch(() => undefined);
        return said;
      }
      await this.closeClis(run);
      await this.putBackCut(run);
      if (action === 'keep') return await keepWorktree(w, done('kept'), this.leftDir(run));
      const note = L('已捨棄隔離副本', 'Isolated copy discarded');
      done('discarded')(note);
      if (!(await removeWorktree(w))) this.log(run, L(`副本裡有檔案正被其他程式開著，剩下的會在之後啟動 Aivenue 時刪除：${wt.path}`, `Another program has files of the copy open; what is left of it is deleted at a later start of Aivenue: ${wt.path}`), 'info', true);
      return note;
    } finally {
      this.copyBusy.delete(id);
    }
  }

  /** One file's changed lines since this message's workflow started; while it runs (or was cut off), up to now. */
  async fileChange(id: string, file: string): Promise<FileChange> {
    const run = this.runs.get(id);
    if (!run) throw new Error(L('找不到工作流', 'Workflow not found'));
    if (!run.changes || run.changes.why) return { none: true, note: run.changes?.why ?? L('這則訊息的工作流沒有留下開始時的內容，所以沒有比較。', "This message's workflow kept no content from its start, so there is no comparison.") };
    const cwd = run.config.cwd;
    // (One that was cut off is looked at as it is now until its end is recorded, see endCutOff.)
    const cut = this.isCutOff(run) && !run.outputs?.some((o) => o.restore);
    const base = this.baselines.get(id) ?? (cut ? this.startFiles(run, true) : undefined);
    const abs = path.resolve(cwd, file);
    if (!base) return (await savedChange(this.changesDir(run), cwd, file)) ?? { none: true, note: L('這個檔案在這則訊息裡沒有改動。', 'This message did not change this file.') };
    if (!isInside(cwd, abs) || !(this.isOutputFile(abs) || run.outputs?.some((o) => path.resolve(o.abs) === abs))) throw new Error('not an output of any run');
    return liveChange(this.changesDir(run), cwd, base, path.relative(cwd, abs));
  }

  /** Folders whose files are being brought back, or changed by a copy that is applied, right now. */
  private restoring = new Map<string, Promise<unknown>>();
  private changingIn = (cwd: string) => [...this.restoring].filter(([d]) => foldersMeet(d, cwd)).map(([, done]) => done);
  /** Does that after what changes files there now. Meanwhile no workflow starts in that folder (othersFinish), and nothing is brought back there. */
  private async changing<T>(cwd: string, fn: () => Promise<T>): Promise<T> {
    const key = folderKey(cwd);
    // (The other one of the app and VS Code may be at it, too.)
    const alone = () =>
      withOsLock(filesLock(this.d.dataDir, key), fn, { timeoutMs: 120_000, unref: true }).catch((e) => {
        throw e instanceof LockBusyError ? new Error(L('桌面版或 VS Code 的 Aivenue 正在改這個資料夾的檔案，請等它完成再按一次', 'Aivenue in the desktop app or in VS Code is changing files of this folder: wait until that is done and press again')) : e;
      });
    const work = Promise.all(this.changingIn(cwd)).then(canLock ? alone : fn);
    const over = work.then(() => undefined, () => undefined);
    this.restoring.set(key, over);
    try {
      return await work;
    } finally {
      if (this.restoring.get(key) === over) this.restoring.delete(key);
    }
  }

  /** A workflow at work in this folder; `first` is looked at before the others. */
  private worksIn(cwd: string, first?: WorkflowRun): WorkflowRun | undefined {
    return [...(first ? [first] : []), ...this.runs.values()].find((r) => (LIVE.has(r.status) || this.executions.has(r.id)) && [r.config.cwd, ...(r.config.extraDirs ?? [])].some((d) => foldersMeet(d, cwd)));
  }

  /** The run, when its files can be brought back now: they are in the folder (not in an isolated copy) and nobody works there. */
  private restorable(id: string): WorkflowRun {
    const run = this.runs.get(id);
    if (!run) throw new Error(L('找不到工作流', 'Workflow not found'));
    const cwd = run.config.cwd;
    const other = this.worksIn(cwd, run);
    if (other === run) throw new Error(L('這個工作流還沒結束，請等它結束再還原', 'This workflow has not ended yet: wait for it'));
    if (!run.changes || run.changes.why) throw new Error(L('沒有留下可以還原的內容', 'Nothing was kept that could be brought back'));
    if (run.worktree && run.worktree.state !== 'applied') throw new Error(L('這次的變更不在你的專案裡，沒有東西要還原', 'These changes are not in your project: there is nothing to bring back'));
    if (other) throw new Error(L(`「${other.config.title}」正在這個資料夾工作，請等它結束再還原`, `"${other.config.title}" is working in this folder: wait until it has ended`));
    if (this.changingIn(cwd).length) throw new Error(L('這個資料夾正在還原或套用檔案，請等它完成', 'Files of this folder are being brought back or applied: wait until that is done'));
    return run;
  }

  /** Aivenue closed before its end was recorded: it was at work, or being stopped. */
  private isCutOff = (run: WorkflowRun) => run.status === 'interrupted' || (run.status === 'cancelled' && !!run.stopAsked && !this.executions.has(run.id));

  /**
   * A workflow Aivenue's closing cut off lists only what earlier turns changed, and has no recorded end: its files as
   * they are now stand for it (whoever changed them last is not known). Without `only`: every such workflow that does
   * not go on.
   */
  private async endCutOff(only?: WorkflowRun): Promise<void> {
    for (const run of only ? [only] : [...this.runs.values()]) {
      const dir = this.changesDir(run);
      const at = run.interruptedAt ?? run.endedAt;
      // (Once for each time it was cut off, also when it had changed nothing: later on, others have worked there.)
      if (!this.isCutOff(run) || !run.changes || run.changes.why || run.changes.cutAt === at || run.outputs?.some((o) => o.restore) || !fs.existsSync(run.config.cwd)) continue;
      const base = this.startFiles(run, true);
      const files = snapshot(run.config.cwd);
      const outputs = diffSnapshots(run.config.cwd, base, files);
      const why = await recordEnd(dir, run.config.cwd, base, files, outputs, { goesOn: true }).catch((e) => (e as Error).message);
      // (It may have been resumed, or deleted, meanwhile.)
      if (!this.isCutOff(run) || this.runs.get(run.id) !== run) continue;
      run.outputs = outputs;
      run.changes = why ? { why } : { ...run.changes, cutAt: at };
      this.touch(run, run.updatedAt);
    }
  }

  /** What 「還原」 would do: for one row of the list of files, or for all of them. */
  async restorePlan(id: string, row?: RestoreRow): Promise<RestorePlan> {
    const run = this.restorable(id);
    const dir = this.changesDir(run);
    const cut = this.isCutOff(run);
    await this.endCutOff(run);
    const plan = await planRestore(dir, run.config.cwd, row, run.outputs);
    // A workflow of another conversation that changed files in this folder in the same span, itself or as its isolated
    // copy was applied: they cannot be told apart.
    const until = run.endedAt ?? run.updatedAt;
    const thread = (r: WorkflowRun) => r.config.threadId ?? r.id;
    const meanwhile = (r: WorkflowRun) => (r.worktree ? r.worktree.state === 'applied' && (r.worktree.at ?? 0) > run.createdAt && r.worktree.at! < until : r.createdAt < until && (r.endedAt ?? r.updatedAt) > run.createdAt);
    const other = run.worktree ? undefined : [...this.runs.values()].find((r) => thread(r) !== thread(run) && r.outputs?.length && meanwhile(r) && foldersMeet(r.config.cwd, run.config.cwd));
    return { ...plan, ...(cut ? { unsure: true } : {}), ...(other ? { other: other.config.title } : {}) };
  }

  /** Brings the files of a message back (one row, or all): to how they were when its workflow started. */
  async restoreFiles(id: string, row?: RestoreRow, anyway: string[] = []): Promise<RestoreResult> {
    const run = this.restorable(id);
    return this.bringBack(run, async () => {
      const r = await restore(this.changesDir(run), run.config.cwd, run.outputs ?? [], {
        row,
        anyway,
        // On disk before the first file is touched: 「取消還原」 is there even if Aivenue stops in the middle.
        ready: (files) => {
          run.changes = { undo: files };
          this.d.store.saveNow(run);
        },
      });
      if (r.undo !== undefined) run.changes = r.undo ? { undo: r.undo } : {};
      const [zh, en] = run.worktree ? ['套用到你的專案之前', 'before the copy was applied to your project'] : ['這則訊息的工作流開始時', "when this message's workflow started"];
      if (r.files) this.log(run, L(`你把 ${r.files.toLocaleString()} 個檔案還原成${zh}的樣子`, `You brought ${r.files.toLocaleString()} file(s) back to how they were ${en}`), 'info', true);
      return r;
    });
  }

  /** Puts back what the last 「還原」 of this message changed. */
  async undoRestore(id: string): Promise<RestoreResult> {
    const run = this.restorable(id);
    return this.bringBack(run, async () => {
      const r = await undoRestore(this.changesDir(run), run.config.cwd, run.outputs ?? []);
      run.changes = r.undo ? { undo: r.undo } : {};
      if (r.files) this.log(run, L(`你取消了還原，${r.files.toLocaleString()} 個檔案回到還原前的樣子`, `You undid that: ${r.files.toLocaleString()} file(s) are as they were before`), 'info', true);
      return r;
    });
  }

  /** Brings files back (`changing`), and looks at what other messages say of theirs. */
  private async bringBack<T>(run: WorkflowRun, fn: () => Promise<T>): Promise<T> {
    const key = folderKey(run.config.cwd);
    const work = async () => {
      const r = await fn();
      // Files other messages had brought back may hold something else now: their rows offer 還原 again.
      for (const o of this.runs.values()) if (o !== run && folderKey(o.config.cwd) === key && o.outputs?.some((f) => f.restore === 'done') && (await recheck(this.changesDir(o), o.config.cwd, o.outputs).catch(() => false))) this.touch(o, o.updatedAt);
      return r;
    };
    return this.changing(run.config.cwd, work).finally(() => this.touch(run));
  }

  /** The run's folder for what it changed (changes.ts). */
  private changesDir = (run: WorkflowRun) => path.join(this.d.store.dirOf(run.id), 'changes');
  /** …and for files of its isolated copy that neither the project nor git could take: deleted with the conversation. */
  private leftDir = (run: WorkflowRun) => path.join(this.d.store.dirOf(run.id), 'left-in-copy', path.basename(run.worktree!.path));

  /** putBackHalf, where there is something to put back: nobody starts to work in the project meanwhile. */
  private async putBackCut(run: WorkflowRun): Promise<void> {
    const wt = run.worktree!;
    if (await hasStages(wt.repo)) await this.changing(wt.origCwd, () => this.putBackHalf(run));
  }

  /** Aivenue was ended while the copy of this run was being applied: the project gets back what it had. */
  private async putBackHalf(run: WorkflowRun): Promise<void> {
    const not = await leftStages(run.worktree!, this.leftDir(run)).catch(() => undefined);
    if (!not) return;
    this.log(
      run,
      not.length
        ? L(`上次套用到一半 Aivenue 就結束了。專案裡的檔案已經放回原來的樣子，但這些之後又改過，所以沒有動：${not.slice(0, 5).join('、')}${not.length > 5 ? ` 等 ${not.length} 個` : ''}；它們原本的內容放在 ${this.leftDir(run)}`, `Aivenue was ended while this was being applied. The files of your project are as they were before, except these, which changed again since: ${not.slice(0, 5).join(', ')}${not.length > 5 ? ` and ${not.length - 5} more` : ''}. What they held before is in ${this.leftDir(run)}`)
        : L('上次套用到一半 Aivenue 就結束了，專案裡的檔案已經放回原來的樣子，可以再按一次「套用」', 'Aivenue was ended while this was being applied. The files of your project are as they were before: you can press "Apply" again'),
      'warn',
      true,
    );
  }

  /** The run whose isolated copy still waits for the user's choice. */
  private copyWaiting(id: string): WorkflowRun & { worktree: NonNullable<WorkflowRun['worktree']> } {
    const run = this.runs.get(id);
    if (!run?.worktree) throw new Error(L('這個工作流沒有使用隔離模式', 'This workflow does not use isolation'));
    if (run.worktree.state !== 'active') throw new Error(L('這個隔離副本已經處理過了', 'This isolated copy was already handled'));
    return run as WorkflowRun & { worktree: NonNullable<WorkflowRun['worktree']> };
  }

  /** What 「套用」 would bring into the project, file by file; and the changed lines of one of those files. */
  async copyChanges(id: string): Promise<ChangedFile[]> {
    const run = this.copyWaiting(id);
    return copyChanges(run.worktree, this.changesDir(run));
  }
  async copyFileChange(id: string, file: string, from?: string): Promise<FileChange> {
    const run = this.copyWaiting(id);
    return copyFileChange(run.worktree, this.changesDir(run), { path: file, from });
  }

  /**
   * Brings the copy's changes into the project, keeping the files it changes there as they were before and as they are
   * after: from then on these are what the message changed, and 還原 takes them out of the project again.
   */
  private async applyCopy(run: WorkflowRun, wt: Worktree, done: (note: string) => void): Promise<string> {
    const dir = this.changesDir(run);
    const cwd = run.worktree!.origCwd;
    // Their paths in the working folder (it may be one below the repository's own; those outside it are not its files).
    const below = path.relative(wt.path, wt.cwd).split(path.sep).filter(Boolean).map((d) => `${d}/`).join('');
    const files = await copyChanges(wt, dir).then((all) => all.flatMap((f) => (f.from ? [f.from, f.path] : [f.path])).filter((p) => p.startsWith(below)), () => undefined);
    let after: ((rows: OutputFile[]) => Promise<void>) | undefined;
    // (Not kept: it is applied all the same, only without 還原.)
    const before = async () => {
      const got = files && (await aroundApply(dir, cwd, [...new Set(files)].map((p) => p.slice(below.length))).catch(() => undefined));
      after = got?.after;
      return got && new Set(got.kept.map((p) => below + p));
    };
    return applyChanges(wt, async (note, kept) => {
      // (There stands the user's own file, which the agents did not change.)
      const own = new Set(kept);
      run.outputs = run.outputs?.filter((o) => !own.has(below + o.path.replace(/\\/g, '/')));
      for (const o of run.outputs ?? []) delete o.restore;
      // (Until the files are kept as they are now, there is nothing 還原 could go by.)
      if (after) run.changes = { why: L('套用時沒有留下可以還原的內容', 'Nothing that could be brought back was kept when it was applied') };
      done(note);
      if (!after || !(await after(run.outputs ?? []).then(() => true, () => false))) return;
      run.changes = {};
      this.touch(run);
      this.saveNow(run, true);
    }, this.leftDir(run), before);
  }

  /** `held`: resumed while it waited for a quota reset, so where it goes on (`from`) is found after that. */
  private async execute(run: WorkflowRun, from?: ResumeFrom, held?: ReturnType<Orchestrator['heldFor']>) {
    const others = this.othersFinish(run);
    if (others) await others;
    // Git config as it was before any agent ran; describeChanges only runs git while it is unchanged.
    this.gitStamps.set(run.id, gitStamp(run.config.cwd));
    // Resumed after its copy was discarded or kept: it goes on in a new one, not straight in the project.
    const left = run.worktree?.state === 'discarded' || run.worktree?.state === 'kept' ? run.worktree : undefined;
    const lost = workLost(run);
    if (run.config.isolation === 'worktree' && (!run.worktree || left) && from?.stage !== 'done') {
      try {
        const again = !!(from ?? held);
        // Closed while one was being made: it is made anew.
        if (left || (again && copyUnfinished(run))) await removeLeftCopies(this.d.dataDir, run.id, { cwd: run.config.cwd, known: left?.path, unused: true });
        const name = again ? await nextCopy(run.config.cwd, this.d.dataDir, run.id, left ? 2 : 1) : run.id;
        // (A kept result that was merged is in the project by now.)
        const wt = left?.state === 'kept' && (await keptApart(left)) ? await fromKept(left, name, this.leftDir(run)) : await createWorktree(run.config.cwd, this.d.dataDir, name);
        run.worktree = { path: wt.path, branch: wt.branch, baseCommit: wt.baseCommit, repo: wt.repo, filters: wt.filters, origCwd: run.config.cwd, cwd: wt.cwd, state: 'active', ...(lost && held ? { redo: true as const } : {}), ...(run.worktree?.filesLeft ? { filesLeft: true } : {}) };
        run.config.cwd = wt.cwd;
        // (A CLI finds its conversations by folder, and one of the discarded copy knows files that are gone.)
        if (left) for (const st of Object.values(run.stages)) if (st) st.authorSessionId = st.reviewerSessionId = undefined;
        this.gitStamps.set(run.id, gitStamp(wt.cwd));
        this.log(run, L(`隔離模式：agent 在隔離副本中工作，分支 ${wt.branch}，完成後由你決定是否套用`, `Isolation: agents work in an isolated copy on branch ${wt.branch}; you decide whether to apply it afterwards`), 'info', true);
      } catch (e) {
        // (One that was to go on is stopped where it was, and can be resumed again.)
        const state = from ?? held ? 'cancelled' : 'failed';
        run.status = state;
        run.error = (e as Error).message;
        run.endedAt = now();
        for (const st of Object.values(run.stages)) if (st?.status === 'running') st.status = state;
        this.aborts.delete(run.id);
        this.log(run, run.error, 'error', true);
        this.touch(run);
        this.saveNow(run);
        return;
      }
    }
    // (In a new copy: what is there now is the start its changes are compared with.)
    const goesOn = !!(from ?? held) && !left;
    if (lost) for (const st of run.steps) st.status = 'pending';
    this.baselines.set(run.id, this.startFiles(run, goesOn));
    // Beside the rest of the start; done before an agent can change anything.
    const recorded = run.config.dryRun && !(from ?? held) ? undefined : this.recordStart(run, goesOn);
    try {
      if (held) from = await this.heldUntilReset(run, held, lost);
      delete run.worktree?.redo;
      const entry = from?.entry;
      if (lost && entry) from = { ...from!, entry: { ...entry, prompt: (alone) => `${entry.prompt(alone)}\n\n${P.copyDiscarded()}` } };
      if (run.config.attachments?.length && !from) {
        const { attachments, warnings } = await this.d.attachments.prepare(run.config.attachments);
        run.config.attachments = attachments;
        const converted = attachments.filter((a) => a.companion).map((a) => a.name);
        if (converted.length) this.log(run, L(`已將 ${converted.join('、')} 轉成 agent 可讀的格式`, `Converted ${converted.join(', ')} into agent-readable form`), 'info', true);
        for (const w of warnings) this.log(run, w, 'warn', true);
        this.touch(run);
      }
      // Auto mode started while sign-in checks still ran (start() left the roles): pick them now that they settled.
      if (run.config.assignment?.mode === 'auto' && !run.assignment) {
        run.assignment = this.autoAssignment(run.config, await this.settledProviders());
        run.config = this.applyAssignment(run.config, run.assignment);
        // Also when resumed after a restart that came while waiting: no agent has run yet, so nothing was carried.
        const prev = run.config.continueFrom ? this.runs.get(run.config.continueFrom) : undefined;
        if (prev) this.carrySessions(prev, run);
        this.touch(run);
      }
      // Nothing is left to do: nothing is prepared for an agent either.
      const over = from?.stage === 'done';
      if (!over) run.preflight = await this.preflight(run.config, run);
      for (const p of over ? [] : run.preflight!.filter((x) => x.level !== 'ok')) this.log(run, `${L('預檢', 'Preflight')}：${p.message}`, p.level === 'error' ? 'error' : 'warn', true);
      if (run.config.dryRun && !from) {
        this.dryRun(run);
        return;
      }
      if (!over) await this.graphifyStart(run);
      await this.memoryStart(run, !from);
      if (recorded && !this.aborted(run)) await Promise.race([recorded, new Promise((r) => this.aborts.get(run.id)?.signal.addEventListener('abort', r, { once: true }))]);
      this.startWatchdog(run);
      await this.cycle(run, from);
      run.status = 'completed';
      // This round of agents ended: said as such, and apart from what still runs or was left blocked, so it is not
      // read as "the task is done".
      const procs = (run.processes ?? []).filter((p) => p.alive).length;
      // The batches as the screen shows them (batches.ts): blocked when the latest attempt of one failed.
      const blocked = batchCounts(runBatches(Object.values(run.agents), (a) => a.title ?? a.task ?? '')).blocked;
      // (Stopped below, see endAgents.)
      const cut = Object.values(run.agents).filter((a) => a.handoff && ['running', 'queued', 'paused'].includes(a.status)).length;
      const rest = [procs ? L(`背景程序 ${procs} 個仍在執行`, `${procs} background process(es) still running`) : '', cut ? L(`${cut} 個交接出去的子 agent 還沒做完，已停止`, `${cut} handed-off sub-agent(s) had not finished and were stopped`) : '', blocked ? L(`${blocked} 個子 agent 批次最後一次嘗試失敗`, `${blocked} sub-agent batch(es) failed on their last attempt`) : ''].filter(Boolean).join(L('；', '; '));
      this.log(run, `${run.config.verify?.enabled ? L('本輪工作流完成 ✅ 目標驗收通過', 'This round of the workflow is complete ✅ goal verified') : L('本輪工作流完成 ✅', 'This round of the workflow is complete ✅')}${rest ? L(`（${rest}）`, ` (${rest})`) : ''}`, 'info', true);
    } catch (e) {
      const why = e instanceof Incomplete ? e.message : this.incompleteWhy.get(run.id);
      const cancelled = !why && (e instanceof Cancelled || this.aborts.get(run.id)?.signal.aborted);
      run.status = why ? 'incomplete' : cancelled ? 'cancelled' : 'failed';
      if (why) run.incompleteReason = why;
      else if (!cancelled) run.error = (e as Error).message;
      this.log(
        run,
        why
          ? L(`工作流未完成：${why}。`, `Workflow incomplete: ${why}.`)
          : cancelled
            ? L('工作流已停止', 'Workflow stopped')
            : L(`工作流失敗：${(e as Error).message}`, `Workflow failed: ${(e as Error).message}`),
        cancelled || why ? 'warn' : 'error',
        true,
      );
      for (const st of Object.values(run.stages)) if (st && (st.status === 'running' || st.status === 'pending')) st.status = cancelled || why ? 'cancelled' : 'failed';
    } finally {
      // Saved together with its state: Aivenue may be closed before the rest here is done, and it would then never have
      // ended, or go on waiting for the user's answer.
      run.pending = undefined;
      run.endedAt = now();
      await this.endAgents(run);
      await this.memoryEnd(run);
      this.endRunResources(run);
      // The idle countdown of the CLIs it kept starts now.
      this.pool.ownerEnded(run.id);
      // (Stopped in its first moments, it is still being recorded.)
      await recorded;
      await this.recordEnd(run, this.updateOutputs(run));
      this.graphifyEnd(run);
      this.baselines.delete(run.id);
      this.closeApprovals(run);
      run.resets = undefined;
      run.pending = undefined;
      run.stopAsked = undefined;
      run.endedAt = now();
      this.aborts.delete(run.id);
      this.touch(run);
      // (Also while Aivenue closes, unless that stopped it: it goes on after the next start.)
      this.saveNow(run, this.closing && !run.stoppedAt);
      this.quotaAtEnd(run);
      // Only a stopped one can go on from here (the list is up to 5 MB in a folder of many files).
      if (run.status !== 'cancelled') fs.rm(this.startList(run), { force: true }, () => undefined);
      // Not a reason to keep the process alive (a hub that is stopping has nothing left to release).
      setTimeout(() => this.d.store.release(run.id), 60000).unref?.();
    }
  }

  /**
   * Before the first agent: the Graphify graph and the CodeGraph index of the folder the agents work in (the isolated
   * copy, in isolation) are brought up to date, side by side, so agents query the current code. Waited for at most
   * graphifyWaitMs; a longer build goes on in the background and the agents start anyway (it never holds up the work
   * for long, nor stops it when it fails).
   */
  private async graphifyStart(run: WorkflowRun) {
    const g = this.d.graphify?.active() ? this.d.graphify : undefined;
    const cg = this.d.codegraph?.active() ? this.d.codegraph : undefined;
    if (!g && !cg) return;
    const cwd = run.config.cwd;
    const jobs: { build: Promise<unknown>; done: (s: never) => void; late: string }[] = [];
    if (g) {
      this.log(run, L('更新專案圖譜…', 'Updating the project graph…'));
      jobs.push({ build: g.ensure(cwd, 'start'), done: (s: GraphifyStatus) => this.graphifyResult(run, s), late: L('專案圖譜還在更新，agent 先開始；更新完成後 agent 查到的就是新的圖', 'The project graph is still updating: agents start now and get the new graph once it is done') });
    }
    if (cg) {
      this.log(run, L('更新 CodeGraph 索引…', 'Updating the CodeGraph index…'));
      jobs.push({ build: cg.ensure(cwd, 'start'), done: (s: CodeGraphStatus) => this.codegraphResult(run, s), late: L('CodeGraph 索引還在建立，agent 先開始；建好後 agent 才拿得到 CodeGraph 工具', 'The CodeGraph index is still being built: agents start now; its tools come with the next agent turn once it is done') });
    }
    const settled = new Set<number>();
    jobs.forEach((j, i) => void j.build.then((s) => (settled.add(i), j.done(s as never))));
    let timer: NodeJS.Timeout | undefined;
    let stop: (() => void) | undefined;
    const signal = this.aborts.get(run.id)?.signal;
    await Promise.race([
      Promise.all(jobs.map((j) => j.build)).then(() => new Promise((r) => setImmediate(r))),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), this.d.graphifyWaitMs ?? 120000);
        stop = () => resolve(undefined);
        signal?.addEventListener('abort', stop, { once: true });
      }),
    ]);
    clearTimeout(timer);
    if (stop) signal?.removeEventListener('abort', stop);
    if (signal?.aborted) return;
    jobs.forEach((j, i) => !settled.has(i) && this.log(run, j.late));
  }

  private graphifyResult(run: WorkflowRun, s: GraphifyStatus) {
    if (s.state === 'idle' && s.nodes !== undefined) this.log(run, L(`專案圖譜已更新：${s.nodes} 個節點`, `Project graph updated: ${s.nodes} nodes`));
    else if (s.state === 'refused') this.log(run, L(`專案圖譜沒有更新：${s.lastError ?? ''}`, `The project graph was not updated: ${s.lastError ?? ''}`), 'warn');
    else if (s.state === 'failed') this.log(run, L(`專案圖譜更新失敗，agent 改用一般搜尋：${s.lastError ?? ''}`, `The project graph could not be updated; agents use plain search: ${s.lastError ?? ''}`), 'warn');
  }

  private codegraphResult(run: WorkflowRun, s: CodeGraphStatus) {
    if (s.state === 'idle' && s.indexed) this.log(run, L(`CodeGraph 索引已更新：${s.symbols ?? '?'} 個符號，${s.files ?? '?'} 個檔案`, `CodeGraph index updated: ${s.symbols ?? '?'} symbols in ${s.files ?? '?'} files`));
    else if (s.state === 'failed') this.log(run, L(`CodeGraph 索引更新失敗，agent 不使用 CodeGraph：${s.lastError ?? ''}`, `The CodeGraph index could not be updated; agents work without CodeGraph: ${s.lastError ?? ''}`), 'warn');
  }

  /** An agent changed files: the graph and the index are updated in the background a little later (turns close together make one update). */
  private graphifyAfterTurn(run: WorkflowRun, info: AgentRunInfo) {
    if (run.config.dryRun) return;
    if (!info.stats.filesChanged.length && !info.stats.filesMaybeChanged?.length) return;
    if (this.d.graphify?.active()) this.d.graphify.schedule(run.config.cwd, 'edit');
    if (this.d.codegraph?.active()) this.d.codegraph.schedule(run.config.cwd, 'edit');
  }

  /** The workflow ended after files changed: one last update of each, in the background. */
  private graphifyEnd(run: WorkflowRun) {
    if (run.config.dryRun || this.closing) return;
    const changed = !!run.outputs?.length || Object.values(run.agents).some((a) => a.workflowId === run.id && (a.stats.filesChanged.length || a.stats.filesMaybeChanged?.length));
    if (!changed) return;
    if (this.d.graphify?.active()) void this.d.graphify.ensure(run.config.cwd, 'end');
    if (this.d.codegraph?.active()) void this.d.codegraph.ensure(run.config.cwd, 'end');
  }
  /**
   * plan → implement (with code review) → goal verification, until the goal is met. The controller routes on the
   * structured results: defects and bad evidence go back to the implementer, a missed goal (or the same problem
   * surviving several fixes) back to the planner. Without goal verification it is plan → implement, as before.
   */
  private async cycle(run: WorkflowRun, from?: ResumeFrom) {
    if (from?.stage === 'done') return;
    if (run.config.review) return this.runReview(run, from);
    let planEntry: Entry | undefined = from?.stage === 'plan' ? from.entry : undefined;
    let implEntry: Entry | undefined = from?.stage === 'implement' ? from.entry : undefined;
    for (let first = true; ; first = false) {
      // A resumed run starts at the stage it stopped in.
      const skipPlan = first && !!from && from.stage !== 'plan';
      const skipImpl = first && from?.stage === 'verify';
      if (!skipPlan && (first || planEntry)) {
        await this.runStage(run, 'plan', planEntry);
        // After a re-plan the implementer gets the revised plan (also after resuming one, once it had implemented).
        if (planEntry) implEntry = this.backToWork(run);
        planEntry = undefined;
      }
      const impl = skipImpl ? {} : await this.runStage(run, 'implement', implEntry);
      implEntry = undefined;
      if (impl.replan) {
        this.nextCycle(run);
        planEntry = { prompt: (alone) => P.replanPrompt(run.config, impl.replan!.why, impl.replan!.detail, true, alone) };
        continue;
      }
      const checked = run.config.verify?.enabled && (await this.runVerify(run, run.config.verify));
      if (!checked) return;
      const { route, verification } = checked;
      const next = nextPhase(route, run.config.plan.enabled);
      if (next === 'done') return;
      this.nextCycle(run);
      if (next === 'plan') {
        planEntry = { prompt: (alone) => P.replanPrompt(run.config, route.reason, P.verificationText(verification), !!route.rediagnose, alone) };
      } else implEntry = this.backToWork(run);
    }
  }

  /**
   * What brings the implementer back to work it had done: the revised plan, or when none came (the planner failed, or
   * planning was switched off) what had asked for one, a review whose issue kept coming back or the goal verification.
   */
  private backToWork(run: WorkflowRun): Entry | undefined {
    const { plan, implement, verify } = run.stages;
    const main = Object.values(run.agents).filter((a) => a.stage && !a.parentId);
    const since = main.slice(main.map((a) => a.stage === 'plan').lastIndexOf(false) + 1);
    if (!implement.rounds.length) return undefined;
    if (plan.rounds.some((r) => r.submission?.plan && since.some((a) => a.id === r.authorAgentId))) return { prompt: (alone) => P.implementRevisedPrompt(run.plan, alone) };
    const last = implement.rounds.at(-1)!;
    if (last.route?.to === 'planner' && last.review) return { prompt: (alone) => P.fixPrompt(last.review, undefined, alone) };
    const { verification, route } = verify?.rounds.at(-1) ?? {};
    if (!verification || !route || route.to === 'done') return undefined;
    // No planning stage: the implementer also changes the approach.
    const r = route.to === 'planner' ? { ...route, reason: `${route.reason} (there is no planning stage: change the approach yourself)` } : route;
    return { prompt: (alone) => P.verifyFixPrompt(verification, r, undefined, alone) };
  }

  /** One more fix / re-plan cycle; stops the run as incomplete when a limit is reached. */
  private nextCycle(run: WorkflowRun) {
    run.cycles = (run.cycles ?? 0) + 1;
    const hit = limitHit(run.config.limits, { startedAt: startedAt(run) + waitedMs(run), now: now(), costUsd: this.runCost(run), cycles: run.cycles });
    if (hit) throw new Incomplete(hit);
    this.touch(run);
  }

  private runCost(run: WorkflowRun): number {
    return Object.values(run.agents).reduce((sum, a) => sum + (a.costUsd ?? 0), 0);
  }

  /** A code review's issues reopen the plan steps they belong to; an approval closes them again. */
  private markRework(run: WorkflowRun, review: Review) {
    const back = new Map<string, string[]>();
    if (review.verdict === 'revise') for (const i of review.issues) if (i.step) back.set(i.step, [...(back.get(i.step) ?? []), i.id]);
    for (const st of run.steps) {
      const ids = back.get(st.id);
      if (ids) {
        st.rework = ids;
        if (st.status === 'done') st.status = 'in_progress';
      } else if (st.rework) {
        st.rework = undefined;
        if (review.verdict === 'approve' || st.status === 'in_progress') st.status = 'done';
      }
    }
  }

  /**
   * Goal verification: the planner or an independent verifier measures every metric; the router decides what is next.
   * Undefined: it was switched off before there was a result.
   */
  private async runVerify(run: WorkflowRun, vcfg: VerifyConfig): Promise<{ route: RouteDecision; verification: Verification } | undefined> {
    const stage = (run.stages.verify ??= { key: 'verify', status: 'pending', rounds: [], roundLimit: 999 });
    stage.status = 'running';
    const n = stage.rounds.length + 1;
    const round: Round = { n };
    stage.rounds.push(round);
    const earlier = stage.rounds.slice(0, -1).flatMap((r) => (r.verification ? [r.verification] : []));
    let byPlanner = vcfg.by === 'planner';
    const planner = run.config.plan.enabled ? run.config.plan.author : run.config.implement.author;
    let who: RoleConfig = byPlanner ? planner : (vcfg.verifier ?? { provider: this.otherVendor(run, run.config.implement.author.provider) });
    this.log(run, L(`目標驗收 第 ${n} 次（${byPlanner ? '由計畫者' : '獨立驗收者'}：${this.providerName(who.provider)}）`, `Goal verification · check ${n} (${byPlanner ? 'by the planner' : 'independent verifier'}: ${this.providerName(who.provider)})`), 'info', true);
    this.touch(run);
    const work = [...run.stages.implement.rounds].reverse().find((r) => r.submission)?.submission?.summary ?? '';
    const tried = new Set<string>();
    // Another one checks instead: the verifier from now on, as for every other role. (Only this once where Aivenue itself
    // puts it in the planner's place.)
    const handTo = (provider: string, chosen = false) => {
      who = { provider };
      stage.authorSessionId = undefined;
      if (chosen || !byPlanner) this.verifyWith(run, who);
    };
    /** From the start, by the settings as they are now. */
    const anew = () => {
      stage.rounds.pop();
      stage.authorSessionId = undefined;
      if (run.config.verify?.enabled) return this.runVerify(run, run.config.verify);
      stage.status = 'skipped';
      this.log(run, L('目標驗收已關閉：不再驗收', 'Goal verification was switched off: no more checks'), 'info', true);
      this.touch(run);
      return undefined;
    };
    let verification: Verification | undefined;
    for (;;) {
      const spec = this.d.registry.get(who.provider);
      const canResume = !!(this.keepsSessions(run) && spec?.run.resume && spec.capabilities?.resume !== false);
      // The planner verifies in its own conversation (it knows why it set each metric); a verifier keeps its own.
      const own = byPlanner && who.provider === run.config.plan.author.provider && run.config.plan.enabled ? run.stages.plan.authorSessionId : stage.authorSessionId;
      const resume = canResume ? own : undefined;
      const evidence = evidenceStamp(run.config.cwd, run.plan?.goal?.data);
      const basis = this.verifyBasis(run);
      const r = await this.runRole(run, {
        role: 'verifier',
        roleCfg: who,
        stage: 'verify',
        round: n,
        prompt: P.verifyPrompt(run.config, run.plan, work, await this.describeChanges(run), earlier, byPlanner, this.subBlock(run, 0)),
        mode: 'readonly',
        resume,
        expect: 'submit_verification',
        task: byPlanner ? L('計畫者驗收目標', 'Planner verifies the goal') : L('獨立驗收目標', 'Verify the goal'),
      });
      round.reviewerAgentId = r.info.id;
      // (At its usage cap it may have gone on with another account.)
      if (r.info.sessionId) {
        if (byPlanner && r.info.provider === run.config.plan.author.provider && run.config.plan.enabled) run.stages.plan.authorSessionId = r.info.sessionId;
        else stage.authorSessionId = r.info.sessionId;
      }
      verification = r.sub?.verification;
      if (verification) {
        verification.evidence = evidence;
        if (basis) verification.fingerprint = basis;
        break;
      }
      // The settings give the check to another one now, or to nobody. (One the user stopped waits for their answer first.)
      const changed = () => this.askedOf(run, r.info) !== r.info.asked;
      if (this.redispatch.delete(r.info.id) || !run.config.verify?.enabled || (changed() && !this.stoppedByUser.has(r.info.id))) return anew();
      tried.add(r.info.provider);
      const fallback = this.stoppedByUser.has(r.info.id) ? undefined : this.failoverTarget(run, 'review', new Set([...tried, run.config.implement.author.provider])) ?? this.failoverTarget(run, 'review', tried);
      if (fallback) {
        this.log(run, L(`自動換手：驗收者 ${this.providerName(r.info.provider)} 失敗，改由 ${this.providerName(fallback)} 驗收`, `Auto failover: verifier ${this.providerName(r.info.provider)} failed; ${this.providerName(fallback)} verifies instead`), 'warn', true);
        handTo(fallback);
        continue;
      }
      // There is no "accept as met": an unverified goal is not a met goal.
      const dec = await this.askNext(run, r.info, 'verify', L(`驗收者（${this.providerName(r.info.provider)}）沒有交出驗收結果：${r.res.error ?? '未呼叫 submit_verification'}`, `The verifier (${this.providerName(r.info.provider)}) submitted no verification: ${r.res.error ?? 'submit_verification was not called'}`), [
        { id: 'retry', label: L('重新驗收', 'Verify again') },
        ...this.switchOptions(r.info.provider),
        { id: 'incomplete', label: L('停止並標為未完成', 'Stop, mark incomplete') },
      ]);
      if (dec.optionId === 'incomplete') throw new Incomplete(L('目標驗收沒有完成', 'goal verification did not finish'));
      this.tellNext(run, dec.text);
      if (dec.optionId.startsWith('switch:') && run.config.verify?.enabled) handTo(dec.optionId.slice(7), true);
      else if (changed()) return anew();
      else {
        // The same one, as the settings have it now (its effort, say).
        const role = this.roleOf(run, r.info);
        who = role?.provider === r.info.provider ? role : { provider: r.info.provider };
      }
      byPlanner = run.config.verify!.by === 'planner';
    }
    round.verification = verification;
    if (run.plan?.goal) this.memoryCapture(run, fromVerification(run.id, run.plan.goal, verification, verification.evidence?.at ?? now(), n, run.projectMemory?.checkoutId));
    // 0: never force a re-diagnosis (the user left the threshold empty).
    const route = routeVerification(verification, earlier, repeatLimitOf(vcfg));
    round.route = route;
    round.handoff = buildHandoff(run, 'verify', round);
    const met = verification.metrics.filter((m) => m.met).length;
    this.log(
      run,
      route.to === 'done'
        ? L(`目標驗收通過 ✅ ${met}/${verification.metrics.length} 項指標達成`, `Goal verified ✅ ${met}/${verification.metrics.length} metrics met`)
        : // 「未通過」 already says the goal was not met: the outcome is named only when it is something else.
          L(
            `目標驗收未通過：${met}/${verification.metrics.length} 項達成，${verification.outcome === 'not_met' ? '' : `${outcomeLabel(verification.outcome)}，`}${routeName(route.to)}`,
            `Goal not verified: ${met}/${verification.metrics.length} met, ${verification.outcome === 'not_met' ? '' : `${outcomeLabel(verification.outcome)}, `}${routeName(route.to)}`,
          ),
      route.to === 'done' ? 'info' : 'warn',
      true,
    );
    stage.status = route.to === 'done' ? 'approved' : 'running';
    this.touch(run);
    return { route, verification };
  }

  /** A logged-in provider other than `not` (another vendor checks the work), or `not` itself when there is none. */
  private otherVendor(run: WorkflowRun, not: string, also: (string | undefined)[] = []): string {
    const avoid = new Set([not, ...also].filter(Boolean) as string[]);
    const ready = this.d.registry.list().filter((p) => p.installed && p.auth.state === 'logged_in').map((p) => p.spec.id);
    const ranked = run.assignment?.ranking.review ?? [];
    return [...ranked, ...ready].find((id) => ready.includes(id) && !avoid.has(id)) ?? not;
  }

  /**
   * Issues the author rebutted and the reviewer raised again: an independent agent (another vendor when possible)
   * rules on each from the evidence. Returns the rulings (empty when it gave none).
   */
  private async adjudicate(run: WorkflowRun, key: StageKey, round: number, disputed: ReviewIssue[]) {
    const cfg = run.config[key];
    const stage = run.stages[key];
    let provider = this.otherVendor(run, cfg.author.provider, [cfg.reviewer?.provider]);
    const history = (i: ReviewIssue) =>
      stage.rounds
        .filter((r) => r.review)
        .map((r) => {
          const mine = r.review!.issues.find((x) => x.title.trim().toLowerCase() === i.title.trim().toLowerCase());
          const answer = stage.rounds.find((x) => x.n === r.n + 1)?.submission?.responses?.find((x) => mine && x.issue_id === mine.id);
          return mine ? `Round ${r.n} reviewer: ${mine.detail ?? mine.title}${mine.location ? ` (${mine.location})` : ''}${answer ? `\nAuthor (${answer.action}): ${answer.note ?? ''}` : ''}` : '';
        })
        .filter(Boolean)
        .join('\n');
    this.log(run, L(`審查者與作者對 ${disputed.map((i) => i.id).join('、')} 意見不合，交由 ${this.providerName(provider)} 依證據裁定`, `The reviewer and the author disagree on ${disputed.map((i) => i.id).join(', ')}; ${this.providerName(provider)} rules on the evidence`), 'warn', true);
    // An adjudicator that cannot run (out of quota, signed out…) hands over to another provider; when none is left,
    // the user decides. Carrying on without a ruling would only send the same dispute round again and again.
    const tried: string[] = [];
    let r: Awaited<ReturnType<Orchestrator['runRole']>>;
    let rulings: { issue_id: string; ruling: 'uphold' | 'dismiss'; reason: string }[] = [];
    for (;;) {
      r = await this.runRole(run, {
        role: 'adjudicator',
        roleCfg: { provider },
        stage: key,
        round,
        prompt: P.adjudicatePrompt(run.config, disputed.map((i) => ({ id: i.id, title: i.title, history: history(i) }))),
        mode: 'readonly',
        expect: 'submit_ruling',
        task: L('依證據裁定爭議', 'Rule on the disputes'),
      });
      rulings = (r.sub?.rulings ?? []).filter((x) => disputed.some((i) => i.id === x.issue_id));
      const failure = r.info.failure;
      if (rulings.length || r.sub || this.aborted(run) || this.stoppedByUser.has(r.info.id) || !failure || !recoveryFor(failure.kind, 99, L).failover) break;
      tried.push(provider);
      const next = this.otherVendor(run, cfg.author.provider, [cfg.reviewer?.provider, ...tried]);
      if (!tried.includes(next) && next !== cfg.author.provider) {
        this.log(run, L(`${this.providerName(provider)} 無法裁定（${failure.action}），改由 ${this.providerName(next)} 裁定`, `${this.providerName(provider)} could not rule (${failure.action}); ${this.providerName(next)} rules instead`), 'warn', true);
        provider = next;
        continue;
      }
      const dec = await this.askNext(
        run,
        r.info,
        key,
        L(
          `裁定者無法執行（${tried.map((p) => this.providerName(p)).join('、')}：${failure.message.slice(0, 200)}）。審查者與作者對 ${disputed.map((i) => i.id).join('、')} 的爭議要怎麼處理？`,
          `The adjudicator could not run (${tried.map((p) => this.providerName(p)).join(', ')}: ${failure.message.slice(0, 200)}). What to do about the dispute on ${disputed.map((i) => i.id).join(', ')}?`,
        ),
        [
          ...this.switchOptions('').filter((o) => !tried.includes(o.id.slice(7))),
          { id: 'retry', label: L('再試一次', 'Try again') },
          { id: 'keep', label: L('維持審查者的意見，作者繼續修改', "Keep the reviewer's view; the author keeps fixing") },
          { id: 'dismiss', label: L('駁回這些問題，作者的說法成立', "Dismiss them; the author's case stands") },
          { id: 'abort', label: L('停止工作流', 'Stop the workflow') },
        ],
      );
      if (dec.optionId === 'abort') throw new Cancelled();
      this.tellNext(run, dec.text);
      if (dec.optionId.startsWith('switch:')) {
        provider = dec.optionId.slice(7);
        continue;
      }
      // (Planning switched off meanwhile: there is nothing to rule on any more.)
      if (dec.optionId === 'retry' && (key !== 'plan' || cfg.enabled)) continue;
      if (dec.optionId === 'dismiss') rulings = disputed.map((i) => ({ issue_id: i.id, ruling: 'dismiss' as const, reason: L('你決定駁回', 'Dismissed by you') }));
      break;
    }
    if (!rulings.length) {
      this.log(run, r.info.failure ? L(`裁定者無法執行（${r.info.failure.action}），爭議的問題維持原狀`, `The adjudicator could not run (${r.info.failure.action}); the disputed issues stay`) : L('裁定者沒有交出裁定，爭議的問題維持原狀', 'The adjudicator gave no ruling; the disputed issues stay'), 'warn', true);
      return [];
    }
    for (const x of rulings) {
      const ruling = { issueId: x.issue_id, ruling: `${x.ruling}: ${x.reason}`.slice(0, 1000), by: r.info.id, ts: now() };
      (run.rulings ??= []).push(ruling);
      this.memoryCapture(run, [fromRuling(run.id, ruling)]);
      (run.notes ??= []).push({ id: randomUUID().slice(0, 8), agentId: r.info.id, kind: 'decision', text: `Ruling on ${x.issue_id}: ${x.ruling === 'uphold' ? 'UPHELD (must be fixed)' : 'DISMISSED (the author is right)'} — ${x.reason}`.slice(0, 2000), ts: now() });
    }
    this.log(run, L(`裁定：${rulings.map((x) => `${x.issue_id} ${x.ruling === 'uphold' ? '維持' : '駁回'}`).join('、')}`, `Ruling: ${rulings.map((x) => `${x.issue_id} ${x.ruling === 'uphold' ? 'upheld' : 'dismissed'}`).join(', ')}`), 'info', true);
    this.touch(run);
    return rulings;
  }

  /** Options to retry a failed role with another logged-in provider. */
  private switchOptions(current: string): { id: string; label: string }[] {
    return this.d.registry
      .list()
      .filter((p) => p.spec.id !== current && p.installed && p.auth.state === 'logged_in')
      .map((p) => ({ id: `switch:${p.spec.id}`, label: L(`改用 ${p.spec.name}`, `Use ${p.spec.name} instead`) }));
  }

  private async runStage(run: WorkflowRun, key: StageKey, entry?: Entry): Promise<{ replan?: { why: string; detail: string } }> {
    const cfg = run.config[key];
    const stage = run.stages[key];
    const isPlan = key === 'plan';
    const stageName = isPlan ? L('計畫階段', 'Planning') : L('實作階段', 'Implementation');
    if (!cfg.enabled) {
      stage.status = 'skipped';
      this.touch(run);
      return {};
    }
    stage.status = 'running';
    // Another pass (after a verification or a re-diagnosis) gets its own rounds.
    const firstN = stage.rounds.length + 1;
    if (entry && stage.roundLimit) stage.roundLimit = Math.max(stage.roundLimit, stage.rounds.length + Math.max(1, cfg.maxRounds));
    this.log(
      run,
      entry?.resumed ? L(`${stageName}接續`, `${stageName} resumed`) : entry ? L(`${stageName}重新開始（第 ${(run.cycles ?? 0) + 1} 輪循環）`, `${stageName} again (cycle ${(run.cycles ?? 0) + 1})`) : L(`${stageName}開始`, `${stageName} started`),
      'info',
      true,
    );
    this.touch(run);

    let pendingReview: Review | undefined;
    let userFeedback: string | undefined;
    let prevIssueKey: string | undefined;
    // Planning switched off while it runs (e.g. "standard" picked): it ends after the agent now at work.
    const off = () => isPlan && !cfg.enabled;
    /** Asks the user before the stage passes, where they want that; true: sent back with what they wrote. */
    const sentBackAtGate = async () => {
      if (!cfg.humanGate || off()) return false;
      const g = await this.gate(run, key, !stage.rounds.at(-1)?.review ? L(`${stageName}已完成（未設定審查者）。請確認結果。`, `${stageName} finished (no reviewer). Please check the result.`) : isPlan ? L('計畫審查通過，要開始實作嗎？', 'The plan was approved. Start implementing?') : L('程式碼審查通過，確認完成嗎？', 'The code review passed. Mark as done?'));
      if (!g.revise) return false;
      userFeedback = g.revise;
      pendingReview = undefined;
      if (stage.roundLimit) stage.roundLimit = Math.max(stage.roundLimit, stage.rounds.length + 1);
      return true;
    };
    if (entry?.atGate) {
      entry = undefined;
      if (!(await sentBackAtGate())) {
        stage.status = 'approved';
        this.touch(run);
        return {};
      }
    }

    for (;;) {
      this.checkCancelled(run);
      if (off()) break;
      // 0: no limit (the user left it empty).
      if (stage.roundLimit && stage.rounds.length >= stage.roundLimit) {
        const dec = await this.ask(run, key, L(`${stageName}已進行 ${stage.rounds.length} 輪，審查仍未通過。要怎麼處理？`, `${stageName} has gone ${stage.rounds.length} rounds without approval. What next?`), [
          { id: 'more', label: L('再進行 2 輪', 'Allow 2 more rounds') },
          { id: 'accept', label: L('視為通過，繼續', 'Accept and continue') },
          { id: 'abort', label: L('停止工作流', 'Stop the workflow') },
        ]);
        if (dec.optionId === 'abort') throw new Cancelled();
        if (dec.optionId === 'accept') {
          this.tellNext(run, dec.text);
          break;
        }
        stage.roundLimit += 2;
        if (dec.text) userFeedback = dec.text;
      } else if (!stage.roundLimit && stage.rounds.length && stage.rounds.length % 10 === 0) {
        // No limit: still check in every 10 rounds, so a loop that is going nowhere does not burn quota for hours.
        const tokens = Object.values(run.agents)
          .filter((a) => a.stage === key)
          .reduce((sum, a) => sum + (a.tokens ? a.tokens.input + a.tokens.output + a.tokens.cached : 0), 0);
        const used = tokens ? L(`，這個階段已用約 ${(tokens / 1e6).toFixed(1)}M tokens`, `, about ${(tokens / 1e6).toFixed(1)}M tokens so far in this stage`) : '';
        const dec = await this.ask(run, key, L(`${stageName}已進行 ${stage.rounds.length} 輪，審查仍未通過${used}。要繼續嗎？（可以在下面寫給作者與審查者的指示）`, `${stageName} has gone ${stage.rounds.length} rounds without approval${used}. Go on? (You can write instructions for the author and the reviewer below.)`), [
          { id: 'more', label: L('再進行 10 輪', 'Go 10 more rounds') },
          { id: 'accept', label: L('視為通過，繼續', 'Accept and continue') },
          { id: 'abort', label: L('停止工作流', 'Stop the workflow') },
        ]);
        if (dec.optionId === 'abort') throw new Cancelled();
        if (dec.optionId === 'accept') {
          this.tellNext(run, dec.text);
          break;
        }
        if (dec.text) userFeedback = dec.text;
      }
      if (off()) break;

      const n = stage.rounds.length + 1;
      const round: Round = { n, userFeedback };
      stage.rounds.push(round);
      this.log(run, L(`${stageName} 第 ${n} 輪`, `${stageName} · round ${n}`), 'info', true);
      this.touch(run);

      // ----- author -----
      const subText = this.subBlock(run, 0);
      const buildPrompt = (note: string) => {
        const authorSpec = this.d.registry.get(cfg.author.provider);
        const resume = !!(this.keepsSessions(run) && stage.authorSessionId && authorSpec?.run.resume && authorSpec.capabilities?.resume !== false);
        // What brings the work back to its author: a verification, a new plan or a restart, else the review or the user.
        const from = entry && n === firstN ? entry : undefined;
        // (Written at the question that comes every 10 rounds, which may come just then.)
        const said = from && userFeedback ? `USER FEEDBACK:\n${userFeedback}` : '';
        const back = from ? (alone?: boolean) => [from.prompt(alone), said].filter(Boolean).join('\n\n') : n === 1 && !pendingReview ? undefined : (alone?: boolean) => (isPlan ? P.planRevisePrompt(run.config, pendingReview, userFeedback, alone) : P.fixPrompt(pendingReview, userFeedback, alone));
        if (!back) return { resume, prompt: (isPlan ? P.planDraftPrompt(run.config, subText, userFeedback) : P.implementPrompt(run.config, run.plan, subText, userFeedback)) + note };
        round.sentBack = from?.resumed ? [from.sentBack, said].filter(Boolean).join('\n\n') || undefined : back(false);
        if (resume) return { resume, prompt: back() + note };
        // A new conversation reads that first, and after it the task it belongs to.
        const again = { now: back(false) + note, done: !from?.resumed || !!from.sentBack };
        return { resume, prompt: isPlan ? P.planDraftPrompt(run.config, subText, undefined, { ...again, plan: run.plan }) : P.implementPrompt(run.config, run.plan, subText, undefined, again) };
      };

      let authorResult: Submission | undefined;
      let said: string | undefined;
      const authorTried = new Set<string>();
      while (!off()) {
        const { resume, prompt } = buildPrompt(userNote(said));
        // What this round's author may respond to: the issues of the review that sent the work back, and those of a goal
        // verification when the stage restarted from one.
        const lastVerify = run.stages.verify?.rounds.at(-1)?.verification;
        this.askedIssues.set(`${run.id}|${key}|${n}`, [...(pendingReview?.issues ?? []).map((i) => i.id), ...(entry && n === firstN ? (lastVerify?.issues ?? []).map((i) => i.id) : [])]);
        const a = await this.runRole(run, {
          role: isPlan ? 'planner' : 'executor',
          roleCfg: cfg.author,
          stage: key,
          round: n,
          // A conversation compacted into a summary goes on in a fresh one that starts from it.
          prompt: prompt + (!resume && stage.authorHandoff ? P.handoffBlock(stage.authorHandoff) : ''),
          mode: isPlan ? 'readonly' : 'write',
          resume: resume ? stage.authorSessionId : undefined,
          expect: isPlan ? 'submit_plan' : 'submit_work',
          task: isPlan ? (n === 1 ? L('撰寫計畫草稿', 'Draft the plan') : L('依審查意見修改計畫', 'Revise the plan')) : n === 1 ? L('依計畫實作', 'Implement the plan') : L('依審查意見修正', 'Fix review issues'),
        });
        round.authorAgentId = a.info.id;
        // (Not read: whoever works next gets it, also after a restart.)
        if (unread(a.res)) {
          this.tellNext(run, said);
          said = undefined;
        }
        if (!resume) stage.authorHandoff = undefined;
        if (a.info.sessionId) stage.authorSessionId = a.info.sessionId;
        if (a.sub) {
          authorResult = a.sub;
          break;
        }
        if (off()) break;
        if (this.redispatch.delete(a.info.id)) {
          if (cfg.author.provider !== a.info.provider) stage.authorSessionId = undefined;
          this.log(run, L(`依新的設定重新派發${roleLabel(a.info.role)}（${this.providerName(cfg.author.provider)}）`, `Re-dispatching the ${roleLabel(a.info.role)} with the new settings (${this.providerName(cfg.author.provider)})`), 'info', true);
          continue;
        }
        authorTried.add(cfg.author.provider);
        const fallback = this.stoppedByUser.has(a.info.id) ? undefined : this.failoverTarget(run, isPlan ? 'plan' : 'code', authorTried);
        if (fallback) {
          this.log(run, L(`自動換手：${this.providerName(cfg.author.provider)} 失敗（${a.res.error ?? '沒有產出結果'}），改由 ${this.providerName(fallback)} 擔任${roleLabel(a.info.role)}`, `Auto failover: ${this.providerName(cfg.author.provider)} failed (${a.res.error ?? 'no result'}); ${this.providerName(fallback)} takes over as ${roleLabel(a.info.role)}`), 'warn', true);
          cfg.author = { provider: fallback };
          stage.authorSessionId = undefined;
          continue;
        }
        const dec = await this.askNext(run, a.info, key, L(`${roleLabel(a.info.role)}（${this.providerName(a.info.provider)}）沒有產出結果：${a.res.error ?? '未知原因'}`, `${roleLabel(a.info.role)} (${this.providerName(a.info.provider)}) produced no result: ${a.res.error ?? 'unknown reason'}`), [
          { id: 'retry', label: L('重試', 'Retry') },
          ...this.switchOptions(cfg.author.provider),
          { id: 'abort', label: L('停止工作流', 'Stop the workflow') },
        ]);
        if (dec.optionId === 'abort') throw new Cancelled();
        if (dec.optionId.startsWith('switch:')) {
          cfg.author = { provider: dec.optionId.slice(7) };
          stage.authorSessionId = undefined;
          this.log(run, L(`改由 ${this.providerName(cfg.author.provider)} 擔任${roleLabel(a.info.role)}`, `${this.providerName(cfg.author.provider)} takes over as ${roleLabel(a.info.role)}`), 'info', true);
        }
        said = dec.text;
        // (No planner reads it any more: whoever implements does.)
        if (off()) this.tellNext(run, said);
      }

      if (!authorResult) break;

      if (isPlan && authorResult.plan) {
        const { plan, responses, openDecisions } = authorResult.plan;
        round.submission = { summary: plan.summary, plan, responses, openDecisions };
        run.plan = plan;
        run.steps = plan.steps.map((st) => ({ ...st, status: 'pending' }));
      } else if (authorResult.work) {
        // With what Aivenue itself saw run by then: the summary is the author's own account, the checks are not.
        const checks = checkRecords(collectActivity(run, (id) => this.events(run.id, id)), 10, { output: 'short' });
        round.submission = { summary: authorResult.work.summary, responses: authorResult.work.responses, openDecisions: authorResult.work.openDecisions, checks };
        // Reviews and verifications of the code before this change no longer count.
        if (this.hasEvidence(run)) {
          const stale = markStale(run, evidenceStamp(run.config.cwd, run.plan?.goal?.data));
          if (stale) this.log(run, L(`程式碼、資料或環境已變更：${stale} 筆先前的審查／驗收結果標為需重驗`, `The code, data or environment changed: ${stale} earlier review / verification result(s) need checking again`));
        }
      }
      userFeedback = undefined;
      run.lastProgressAt = now();
      this.touch(run);

      // ----- reviewer -----
      if (!cfg.reviewer || off()) {
        round.handoff = buildHandoff(run, key, round);
        if (await sentBackAtGate()) continue;
        break;
      }

      const prior = pendingReview ? { review: pendingReview, responses: round.submission?.responses } : undefined;
      let review: Review | undefined;
      let accepted = false;
      const reviewerTried = new Set<string>();
      for (;;) {
        // (Taken away while it worked, or could not go on: this round goes without a review.)
        if (!cfg.reviewer || off()) break;
        const reviewerSpec = this.d.registry.get(cfg.reviewer.provider);
        const reviewerResume = !!(this.keepsSessions(run) && stage.reviewerSessionId && reviewerSpec?.run.resume && reviewerSpec.capabilities?.resume !== false);
        const changes = isPlan ? '' : await this.describeChanges(run);
        const evidence = isPlan ? undefined : evidenceStamp(run.config.cwd, run.plan?.goal?.data);
        const rprompt = isPlan
          ? P.planReviewPrompt(run.config, run.plan!, n, prior) + this.subBlock(run, 0)
          : P.codeReviewPrompt(run.config, run.plan, round.submission?.summary ?? '', changes, n, prior) + this.subBlock(run, 0);
        const r = await this.runRole(run, {
          role: isPlan ? 'plan_reviewer' : 'code_reviewer',
          roleCfg: cfg.reviewer,
          stage: key,
          round: n,
          prompt: rprompt + (!reviewerResume && stage.reviewerHandoff ? P.handoffBlock(stage.reviewerHandoff) : ''),
          mode: 'readonly',
          resume: reviewerResume ? stage.reviewerSessionId : undefined,
          expect: 'submit_review',
          task: isPlan ? L('審查計畫', 'Review the plan') : L('審查程式碼', 'Review the code'),
        });
        round.reviewerAgentId = r.info.id;
        if (!reviewerResume) stage.reviewerHandoff = undefined;
        if (r.info.sessionId) stage.reviewerSessionId = r.info.sessionId;
        review = r.sub?.review;
        if (review) {
          review.evidence = evidence;
          break;
        }
        if (off()) continue;
        if (this.redispatch.delete(r.info.id)) {
          if (cfg.reviewer?.provider !== r.info.provider) stage.reviewerSessionId = undefined;
          continue;
        }
        if (!cfg.reviewer) continue;
        reviewerTried.add(cfg.reviewer.provider);
        // Prefer a reviewer from another vendor than the author, if any is left.
        const fallback = this.stoppedByUser.has(r.info.id) ? undefined : (this.failoverTarget(run, 'review', new Set([...reviewerTried, cfg.author.provider])) ?? this.failoverTarget(run, 'review', reviewerTried));
        if (fallback) {
          this.log(run, L(`自動換手：審查者 ${this.providerName(cfg.reviewer.provider)} 失敗，改由 ${this.providerName(fallback)} 審查`, `Auto failover: reviewer ${this.providerName(cfg.reviewer.provider)} failed; ${this.providerName(fallback)} reviews instead`), 'warn', true);
          cfg.reviewer = { provider: fallback };
          stage.reviewerSessionId = undefined;
          continue;
        }
        const dec = await this.askNext(run, r.info, key, L(`審查者（${this.providerName(r.info.provider)}）沒有提交審查結果：${r.res.error ?? '未呼叫 submit_review'}`, `The reviewer (${this.providerName(r.info.provider)}) submitted no verdict: ${r.res.error ?? 'submit_review was not called'}`), [
          { id: 'retry', label: L('重新審查', 'Review again') },
          ...this.switchOptions(cfg.reviewer.provider),
          { id: 'accept', label: L('視為通過', 'Accept as approved') },
          { id: 'abort', label: L('停止工作流', 'Stop the workflow') },
        ]);
        if (dec.optionId === 'abort') throw new Cancelled();
        this.tellNext(run, dec.text);
        if (dec.optionId === 'accept') {
          accepted = true;
          break;
        }
        if (dec.optionId.startsWith('switch:')) {
          cfg.reviewer = { provider: dec.optionId.slice(7) };
          stage.reviewerSessionId = undefined;
        }
      }
      if (accepted) break;
      if (!review) {
        round.handoff = buildHandoff(run, key, round);
        if (await sentBackAtGate()) continue;
        break;
      }
      round.review = review;
      if (key === 'implement') this.markRework(run, review!);
      this.touch(run);
      if (off()) {
        round.handoff = buildHandoff(run, key, round);
        break;
      }

      // Rebutted and raised again: an independent ruling on the evidence, not another round of the same argument.
      if (review!.verdict === 'revise') {
        const disputed = disputedIssues(stage.rounds.filter((r) => r.review).map((r) => ({ issues: r.review!.issues, responses: r.submission?.responses })), 1);
        if (disputed.length) {
          const rulings = await this.adjudicate(run, key, n, disputed);
          const dismissed = new Set(rulings.filter((x) => x.ruling === 'dismiss').map((x) => x.issue_id));
          const upheld = rulings.filter((x) => x.ruling === 'uphold');
          if (dismissed.size) review!.issues = review!.issues.filter((i) => !dismissed.has(i.id));
          if (upheld.length && !off()) userFeedback = [userFeedback, `An independent adjudicator UPHELD these issues; fix them, do not rebut them again:\n${upheld.map((x) => `- ${x.issue_id}: ${x.reason}`).join('\n')}`].filter(Boolean).join('\n\n');
          if (!review!.issues.length) {
            review!.verdict = 'approve';
            review!.summary += L('（裁定者駁回了剩下的爭議問題）', ' (the adjudicator dismissed the remaining disputed issues)');
          }
        }
      }
      round.handoff = buildHandoff(run, key, round);
      // (Switched off while the dispute was ruled on.)
      if (off()) break;

      if (review!.verdict === 'approve') {
        this.log(run, L(`${stageName}審查通過 ✅`, `${stageName} approved ✅`), 'info', true);
        if (await sentBackAtGate()) continue;
        break;
      }

      this.log(run, L(`${stageName}審查要求修改：${review!.issues.length} 個問題`, `${stageName} review requested changes: ${review!.issues.length} issue(s)`), 'warn', true);
      // The same issue failing fix after fix: the plan, not the code, is probably wrong — the planner re-diagnoses.
      const limit = repeatLimitOf(run.config.verify);
      const stuck = !isPlan && run.config.plan.enabled ? repeatedIssues(stage.rounds.filter((r) => r.review).map((r) => r.review!.issues), limit) : [];
      if (stuck.length) {
        round.route = { to: 'planner', reason: `the same issue failed ${limit} code reviews in a row: re-diagnose`, issues: stuck.map((i) => i.id), rediagnose: true };
        round.handoff = buildHandoff(run, key, round);
        this.log(run, L(`同樣的問題（${stuck.map((i) => i.title).join('、').slice(0, 200)}）連續 ${limit} 輪修不好：交回計畫者重新診斷`, `The same issue (${stuck.map((i) => i.title).join(', ').slice(0, 200)}) failed ${limit} rounds in a row: back to the planner to re-diagnose`), 'warn', true);
        return { replan: { why: round.route.reason, detail: P.reviewText(review!) } };
      }
      const issueKey = review!.issues.map((i) => i.title.trim().toLowerCase()).sort().join('|');
      if (prevIssueKey && issueKey && issueKey === prevIssueKey && (isPlan || !run.config.plan.enabled)) {
        const dec = await this.ask(run, key, L('連續兩輪審查提出相同的問題，迴圈可能卡住了。要怎麼處理？', 'The reviewer raised the same issues two rounds in a row; the loop may be stuck. What next?'), [
          { id: 'more', label: L('繼續修改', 'Keep revising') },
          { id: 'accept', label: L('視為通過', 'Accept as approved') },
          { id: 'abort', label: L('停止工作流', 'Stop the workflow') },
        ]);
        if (dec.optionId === 'abort') throw new Cancelled();
        if (dec.optionId === 'accept') {
          this.tellNext(run, dec.text);
          break;
        }
        if (dec.text) userFeedback = dec.text;
      }
      prevIssueKey = issueKey;
      pendingReview = review;
    }
    // What the user wrote for a planner who does not go on: for the implementer. (Not a ruling, nor the words of Aivenue.)
    if (off() && run.notes?.some((x) => x.agentId === 'user' && x.text === userFeedback)) this.tellNext(run, userFeedback);
    if (off()) this.log(run, L('計畫階段已關閉：不再審查或修改計畫，接著實作', 'Planning was switched off: no more plan review or revision, on to the implementation'), 'info', true);
    stage.status = off() && !run.plan ? 'skipped' : 'approved';
    this.touch(run);
    return {};
  }

  /**
   * Independent review (flow mode "review"): one reviewer, read-only, reviews the change the user named; its report
   * (submit_review) is the result. Nobody implements, so there are no fix rounds: a follow-up message is the next review,
   * again as the reviewer. Aivenue resolves the target first (an unknown commit stops it before any agent runs) and
   * compares the working folder before and after each of the reviewer's turns.
   */
  private async runReview(run: WorkflowRun, from?: ResumeFrom) {
    const stage = run.stages.implement;
    const cfg = run.config.implement;
    run.stages.plan.status = 'skipped';
    stage.status = 'running';
    // A review cut off and resumed goes on with the commits it resolved when it started: a branch, a tag or HEAD that
    // moved meanwhile does not change what this review is about.
    const pinned = run.reviewTarget;
    const task = pinned ? { ...(run.config.review ?? {}), commit: pinned.commit, base: pinned.base } : (run.config.review ?? {});
    const t = await resolveReviewTarget(run.config.cwd, task, path.join(this.d.dataDir, 'review-scratch', run.id));
    const short = (s?: string) => (s ?? '').slice(0, 10);
    // A follow-up that names the commit the same way (e.g. "HEAD") while it now points elsewhere: said, never silent.
    const prev = run.config.continueFrom ? this.runs.get(run.config.continueFrom) : undefined;
    const earlier = prev?.config.review ? prev.reviewTarget?.commit : undefined;
    if (!pinned && earlier && t.commit && earlier !== t.commit) t.previous = earlier;
    run.reviewTarget = t;
    this.log(
      run,
      t.commit
        ? L(`獨立審查開始（不實作）：受審提交 ${short(t.commit)}${t.base ? `，比較起點 ${short(t.base)}` : ''}，${t.files.length} 個檔案`, `Independent review started (no implementation): commit ${short(t.commit)}${t.base ? `, base ${short(t.base)}` : ''}, ${t.files.length} file(s)`)
        : L(`獨立審查開始（不實作）：工作資料夾目前的內容${t.base ? `，比較起點 ${short(t.base)}` : ''}${t.files.length ? `，${t.files.length} 個變更的檔案` : ''}`, `Independent review started (no implementation): the working folder as it is${t.base ? `, base ${short(t.base)}` : ''}${t.files.length ? `, ${t.files.length} changed file(s)` : ''}`),
      'info',
      true,
    );
    if (pinned && pinned.commit && run.config.review?.commit && pinned.commit !== (run.config.review.commit ?? '')) this.log(run, L(`接續同一個審查：受審提交仍是開始時的 ${short(pinned.commit)}（「${run.config.review.commit}」現在可能已經指向別的提交）`, `Resuming the same review: the commit is still ${short(pinned.commit)}, as when it started ("${run.config.review.commit}" may point elsewhere now)`), 'info', true);
    if (t.previous) this.log(run, L(`受審提交「${run.config.review?.commit}」現在是 ${short(t.commit)}；這段對話上一則審查的是 ${short(t.previous)}`, `The commit "${run.config.review?.commit}" is ${short(t.commit)} now; the previous review in this chat reviewed ${short(t.previous)}`), 'warn', true);
    if (t.note) this.log(run, t.note, 'warn', true);
    const apart = differsFromCommit(t);
    if (apart)
      this.log(run, L(`工作資料夾和受審提交不同（${apart.zh}）：審查者用 git show／git diff 讀受審的程式碼，要執行時另外建立一份乾淨的 git worktree，不切換這個資料夾；在這個資料夾執行的結果不算受審提交的驗證`, `The working folder differs from the reviewed commit (${apart.en}): the reviewer reads it with git show / git diff and runs it in a clean separate worktree, without switching this folder; what runs in this folder is not evidence about the commit`), 'warn', true);
    this.touch(run);

    const n = stage.rounds.length + 1;
    const round: Round = { n };
    stage.rounds.push(round);
    let reviewer = cfg.reviewer ?? cfg.author;
    let entry = from?.stage === 'implement' && from.entry ? `\n\n${from.entry.prompt()}` : '';
    let said: string | undefined;
    let review: Review | undefined;
    const tried = new Set<string>();
    for (;;) {
      this.checkCancelled(run);
      reviewer = cfg.reviewer ?? cfg.author;
      const spec = this.d.registry.get(reviewer.provider);
      const resume = !!(this.keepsSessions(run) && stage.reviewerSessionId && spec?.run.resume && spec.capabilities?.resume !== false);
      // The whole prompt every time, also into a continued conversation: the role and the target never depend on what
      // the conversation remembers (a compaction, a restart, a pasted report written as an implementer).
      const prompt = P.independentReviewPrompt(run.config, t, this.subBlock(run, 0)) + entry + userNote(said) + (!resume && stage.reviewerHandoff ? P.handoffBlock(stage.reviewerHandoff) : '');
      entry = '';
      const before = await workspaceState(run.config.cwd);
      const r = await this.runRole(run, {
        role: 'code_reviewer',
        roleCfg: reviewer,
        stage: 'implement',
        round: n,
        prompt,
        mode: 'readonly',
        resume: resume ? stage.reviewerSessionId : undefined,
        expect: 'submit_review',
        task: L('獨立審查', 'Independent review'),
      });
      const after = await workspaceState(run.config.cwd);
      const changed = workspaceChanges(before, after);
      // A state not taken whole (too many files…): no change seen is not "nothing changed".
      const unchecked = workspaceUnknown(before, after);
      round.reviewerAgentId = r.info.id;
      if (unread(r.res)) {
        this.tellNext(run, said);
        said = undefined;
      }
      if (!resume) stage.reviewerHandoff = undefined;
      if (r.info.sessionId) stage.reviewerSessionId = r.info.sessionId;
      if (unchecked) this.log(run, L(`無法確認審查期間工作資料夾是否變動：${unchecked}`, `Could not tell whether the working folder changed during the review: ${unchecked}`), 'warn', true);
      if (changed.length) this.log(run, L(`審查期間工作資料夾有變動（可能是審查者，也可能是你或其他程式）：${changed.join('；')}`, `The working folder changed during the review (by the reviewer, or by you or another program): ${changed.join('; ')}`), 'warn', true);
      review = r.sub?.review;
      if (review) {
        review.evidence = evidenceStamp(run.config.cwd, run.plan?.goal?.data);
        if (changed.length) review.workspaceChanged = changed;
        if (unchecked) review.workspaceUnchecked = unchecked;
        break;
      }
      if (this.redispatch.delete(r.info.id)) {
        reviewer = cfg.reviewer ?? cfg.author;
        if (reviewer.provider !== r.info.provider) stage.reviewerSessionId = undefined;
        continue;
      }
      tried.add(reviewer.provider);
      const fallback = this.stoppedByUser.has(r.info.id) ? undefined : this.failoverTarget(run, 'review', tried);
      if (fallback) {
        this.log(run, L(`自動換手：審查者 ${this.providerName(reviewer.provider)} 失敗，改由 ${this.providerName(fallback)} 審查`, `Auto failover: reviewer ${this.providerName(reviewer.provider)} failed; ${this.providerName(fallback)} reviews instead`), 'warn', true);
        reviewer = cfg.reviewer = { provider: fallback };
        stage.reviewerSessionId = undefined;
        continue;
      }
      const dec = await this.askNext(run, r.info, 'implement', L(`審查者（${this.providerName(r.info.provider)}）沒有提交審查報告：${r.res.error ?? '未呼叫 submit_review'}`, `The reviewer (${this.providerName(r.info.provider)}) submitted no report: ${r.res.error ?? 'submit_review was not called'}`), [
        { id: 'retry', label: L('重新審查', 'Review again') },
        ...this.switchOptions(reviewer.provider),
        { id: 'abort', label: L('停止工作流', 'Stop the workflow') },
      ]);
      if (dec.optionId === 'abort') throw new Cancelled();
      if (dec.optionId.startsWith('switch:')) {
        reviewer = cfg.reviewer = { provider: dec.optionId.slice(7) };
        stage.reviewerSessionId = undefined;
      }
      said = dec.text;
    }
    round.review = review;
    round.handoff = buildHandoff(run, 'implement', round);
    // A report that stayed incomplete or contradicted itself: shown, but not a result (never an approval).
    if (review.incomplete?.length) {
      this.touch(run);
      throw new Incomplete(L(`審查報告不完整（${review.incomplete.join('；')}），不能當成審查結果`, `the review report is incomplete (${review.incomplete.join('; ')}), so it is not a review result`));
    }
    stage.status = 'approved';
    // Problems outside the reviewed change are listed apart: they do not count toward the verdict.
    const inChange = review.issues.filter((i) => !i.preExisting);
    const blocking = inChange.filter((i) => i.severity !== 'minor').length;
    const before = review.issues.length - inChange.length;
    const decided = review.decisions?.length
      ? L(`；你交給審查者的決定：${review.decisions.map((d) => `${d.id} ${d.choice.slice(0, 60)}`).join('；')}`, `; the decisions you left to the reviewer: ${review.decisions.map((d) => `${d.id} ${d.choice.slice(0, 60)}`).join('; ')}`)
      : '';
    const also = (before ? L(`；另有 ${before} 個既有問題（不在這次的變更裡）`, `; also ${before} pre-existing issue(s) outside the change`) : '') + decided;
    this.log(
      run,
      (review.verdict === 'approve'
        ? L(`獨立審查完成：建議通過${inChange.length ? `（${inChange.length} 個小問題）` : ''}`, `Independent review done: approve${inChange.length ? ` (${inChange.length} minor issue(s))` : ''}`)
        : L(`獨立審查完成：要求修改，${inChange.length} 個問題${blocking ? `（${blocking} 個阻擋或主要）` : ''}`, `Independent review done: changes requested, ${inChange.length} issue(s)${blocking ? ` (${blocking} blocker or major)` : ''}`)) + also,
      review.verdict === 'approve' ? 'info' : 'warn',
      true,
    );
    this.touch(run);
  }

  /** Independent review: a report must keep its contract (reportProblems). Refused twice; after that kept as incomplete, never as a result. */
  private reportRefused = new Map<string, number>();
  private requireReport(run: WorkflowRun, info: AgentRunInfo, r: Review) {
    const decide = run.config.review?.decide ?? [];
    fillListedQuestions(r, decide);
    const problems = reportProblems(r, decide);
    if (!problems.length) return;
    const tries = (this.reportRefused.get(info.id) ?? 0) + 1;
    if (tries > 2) {
      // Still not a valid report after two refusals: kept, so the user sees it, but marked incomplete. It is never an
      // approval (runReview ends the workflow as incomplete).
      r.incomplete = problems.map((p) => p.user);
      this.log(run, L(`審查報告退回兩次後仍不完整，不算審查結果：${r.incomplete.join('；')}`, `The review report is still incomplete after two refusals, so it is not a review result: ${r.incomplete.join('; ')}`), 'warn', true);
      return;
    }
    this.reportRefused.set(info.id, tries);
    throw new Error(`Your report is not accepted yet: ${problems.map((p) => p.agent).join(' ')} Then call submit_review again with the whole report. \`reproduced\` and \`trusted\` may be empty when there is nothing to list.`);
  }

  private hasEvidence(run: WorkflowRun): boolean {
    return [run.stages.implement, run.stages.verify].some((st) => st?.rounds.some((r) => r.review?.evidence || r.verification?.evidence));
  }

  private async gate(run: WorkflowRun, key: StageKey, message: string): Promise<{ revise?: string }> {
    const dec = await this.ask(run, key, message, [
      { id: 'continue', label: key === 'plan' ? L('開始實作', 'Start implementing') : L('完成', 'Done') },
      { id: 'revise', label: L('退回修改並寫下意見', 'Send back with feedback') },
      { id: 'abort', label: L('停止工作流', 'Stop the workflow') },
    ]);
    if (dec.optionId === 'abort') throw new Cancelled();
    if (dec.optionId === 'revise') return { revise: dec.text || IMPROVE };
    this.tellNext(run, dec.text);
    return {};
  }

  private async runRole(
    run: WorkflowRun,
    o: { role: AgentRole; roleCfg: RoleConfig; stage: PhaseKey; round: number; prompt: string; mode: 'write' | 'readonly'; resume?: string; expect: Expect; task: string },
  ): Promise<{ info: AgentRunInfo; res: RunAgentResult; sub?: Submission }> {
    const info = this.newAgent(run, { role: o.role, ...this.startWith(o.roleCfg), stage: o.stage, round: o.round, depth: 0, task: o.task });
    info.asked = this.askedOf(run, info);
    this.adoptWaitedJobs(run, info);
    // Every turn of this role ends the same way: if it handed in nothing with a submit tool while a job whose result it
    // needs runs, it is waiting, not done (its reply text is not its result). Continue it when the job ends, before its
    // reply is read as a result: in the same conversation, or a new one given the task when it cannot be continued.
    const handedIn = () => this.handedIn(info.id);
    const turn = async (prompt: string, resume?: string, seq?: number) => {
      const r = await this.invokePausable(run, info, prompt, o.mode, resume, seq);
      return !handedIn() && !r.error ? this.continueTurn(run, info, o.mode, r, handedIn, o.prompt) : r;
    };
    let res = await turn(o.prompt, o.resume);
    // A conversation carried over from the previous message that the CLI no longer has: start a fresh one.
    if (o.resume && run.carriedSessions?.includes(o.resume) && res.error && !res.finalText.trim() && !this.aborted(run) && !this.stoppedByUser.has(info.id)) {
      this.log(run, L(`${this.label(info)} 無法接續上一則訊息的對話，改開新的對話`, `${this.label(info)} could not continue the previous message's conversation; starting a fresh one`), 'warn', true);
      run.carriedSessions = run.carriedSessions.filter((s) => s !== o.resume);
      info.sessionId = undefined;
      res = await turn(o.prompt, undefined, res.lastSeq);
    }
    let sub = this.collect(info.id, o.expect, res, run);
    const spec = this.d.registry.get(info.provider);
    if (!sub && !res.error && res.sessionId && spec?.run.resume && spec.capabilities?.resume !== false && !this.aborted(run)) {
      this.log(run, L(`${this.label(info)} 沒有提交結果，要求補交`, `${this.label(info)} did not submit; asking again`), 'warn');
      res = await turn(P.nudgePrompt(o.expect), res.sessionId, res.lastSeq);
      sub = this.collect(info.id, o.expect, res, run);
    }
    // A failed turn: what kind of failure decides the recovery (wait and retry, hand over, or ask).
    for (let attempt = 1; !sub && res.error && !this.aborted(run) && !this.stoppedByUser.has(info.id) && !this.redispatch.has(info.id); attempt++) {
      const kind = classifyFailure(res.error);
      const rec = recoveryFor(kind, attempt, L);
      info.failure = { kind, message: res.error.slice(0, 500), action: rec.action };
      this.touch(run);
      if (!rec.retry) break;
      this.log(run, `${this.label(info)}：${rec.action}`, 'warn', true);
      info.waiting = rec.action;
      await this.sleepFor(run, info, rec.delayMs);
      info.waiting = undefined;
      if (this.aborted(run) || this.stoppedByUser.has(info.id)) break;
      const sid = res.sessionId ?? info.sessionId;
      res = sid && spec?.run.resume && spec.capabilities?.resume !== false ? await turn(P.resumeAfterError(), sid, res.lastSeq) : await turn(o.prompt, o.resume, res.lastSeq);
      sub = this.collect(info.id, o.expect, res, run);
    }
    if (sub) info.failure = undefined;
    // The CLI exited cleanly without the result its role must hand in: the process ended, the task did not.
    if (!sub && !this.aborted(run)) {
      if (!res.error) info.endedWithoutResult = true;
      res = { ...res, error: whyNothing(res) ?? L('程序已結束，但沒有交出結果（這不是成功）', 'The process ended without handing in a result (this is not a success)') };
    }
    info.status = this.aborted(run) || this.stoppedByUser.has(info.id) || this.redispatch.has(info.id) ? 'cancelled' : res.error && !sub ? 'failed' : 'completed';
    info.error = res.error;
    info.endedAt = now();
    info.activity = undefined;
    info.waiting = undefined;
    this.closeMail(run, info);
    this.endAgentResources(run, info);
    this.cancelChildren(run, info.id);
    this.updateOutputs(run);
    this.graphifyAfterTurn(run, info);
    this.refreshShared(run);
    this.maybeOrganize(run);
    this.checkContextAsk(run, info);
    // A compaction the user asked for while this agent was working runs now that its turn is over.
    const queued = info.sessionId ? this.queuedAgentCompact.get(info.sessionId) : undefined;
    if (queued) {
      this.queuedAgentCompact.delete(info.sessionId!);
      await this.startAgentCompaction(run, info);
    }
    this.checkCancelled(run);
    return { info, res, sub };
  }

  private collect(agentId: string, expect: Expect, res: RunAgentResult, run?: WorkflowRun): Submission | undefined {
    const sub = this.submissions.get(agentId) ?? {};
    const json = extractJson(res.finalText) as any;
    // Findings in a submission given as text (a CLI without Aivenue's tools).
    if (run?.agents[agentId] && json?.findings) this.keepFindings(run, run.agents[agentId], json.findings);
    if (run?.agents[agentId] && json?.handoff) this.keepHandover(run, run.agents[agentId], json.handoff);
    if (expect === 'submit_verification') {
      sub.verification ??= parseVerification(json);
      return sub.verification ? sub : undefined;
    }
    if (expect === 'submit_ruling') {
      sub.rulings ??= parseRulings(json);
      return sub.rulings?.length ? sub : undefined;
    }
    if (expect === 'submit_plan') {
      if (!sub.plan) {
        sub.plan = parsePlan(json);
        if (run?.agents[agentId]) this.checkResponses(run, run.agents[agentId], sub.plan?.responses, sub.plan?.openDecisions);
        if (!sub.plan && !res.error) {
          const plan = planFromText(res.finalText);
          if (plan) sub.plan = { plan };
        }
      }
      return sub.plan ? sub : undefined;
    }
    if (expect === 'submit_review') {
      sub.review ??= parseReview(json);
      return sub.review ? sub : undefined;
    }
    if (!sub.work) {
      sub.work = parseWork(json) ?? (res.error || !res.finalText.trim() ? undefined : { summary: res.finalText.trim() });
      if (run?.agents[agentId]) this.checkResponses(run, run.agents[agentId], sub.work?.responses, sub.work?.openDecisions);
    }
    return sub.work ? sub : undefined;
  }

  private newAgent(run: WorkflowRun, p: Pick<AgentRunInfo, 'role' | 'provider' | 'depth' | 'task'> & Partial<AgentRunInfo>): AgentRunInfo {
    const info: AgentRunInfo = { id: randomUUID().slice(0, 12), workflowId: run.id, status: 'queued', stats: { events: 0, tools: 0, commands: 0, filesChanged: [] }, ...p };
    this.requestedModel.set(info.id, info.model);
    run.agents[info.id] = info;
    this.touch(run);
    return info;
  }

  private bridgeLaunch(secret: string): BridgeLaunch {
    const env = { AIVENUE_URL: this.d.hubUrl(), AIVENUE_SESSION: secret };
    const node = findNode();
    if (node) return { command: node, args: [this.d.bridgePath], env };
    // No system Node: run the bridge with the Electron / VS Code binary in Node mode.
    return { command: process.execPath, args: [this.d.bridgePath], env: { ...env, ELECTRON_RUN_AS_NODE: '1' } };
  }

  /** `goesOn`: this turn only continues what the agent was doing (after a pause, a message, an answer). */
  private async invoke(run: WorkflowRun, info: AgentRunInfo, prompt: string, mode: 'write' | 'readonly', resume?: string, seqStart?: number, goesOn = false): Promise<RunAgentResult> {
    const spec = this.d.registry.get(info.provider);
    if (!spec) throw new Error(L(`未知的供應商：${info.provider}`, `Unknown provider: ${info.provider}`));
    // The compactor gets its prompt and nothing else; everyone else may first wait for a compaction.
    const plain = info.role === 'compactor';
    // One that answers a question has what it needs in its prompt: no shared context, skills, memory or extra servers.
    const lean = plain || !!info.answersAs;
    // One that goes on in the middle of its work gets only what is new, not the plan and the state it works from again
    // (unless its CLI compacted the conversation since: then what it did comes back with them).
    const newOnly = lean || (goesOn && !!resume && !this.recapDue.has(resume));
    // (Paused or stopped before this turn has a CLI: none starts before Continue, or at all.)
    if (!plain) await this.waitIfPaused(run, info);
    if (!lean && !this.stoppedByUser.has(info.id)) {
      await this.unlessStopped(info, this.maybeAutoCompact(run).then(() => (resume ? this.agentCompactions.get(resume) : undefined)));
      await this.waitIfPaused(run, info);
    }
    if (this.stoppedByUser.has(info.id)) return this.stoppedTurn(seqStart);
    const ac = new AbortController();
    this.agentAborts.set(info.id, ac);
    const wf = this.aborts.get(run.id);
    const onWfAbort = () => ac.abort();
    wf?.signal.addEventListener('abort', onWfAbort);
    // (Also when its role's settings were changed, to apply now, while this turn was being prepared.)
    if (wf?.signal.aborted || this.redispatch.has(info.id)) ac.abort();
    // Marked while it had no turn (it waited for a job): there is none to take up again after this one. Only a message that
    // came since this turn's prompt was written does that, at once.
    // (A main agent's are read below, with this prompt.)
    if (this.agentNotes.has(info.id)) {
      this.pausedAgents.add(info.id);
      ac.abort();
    } else this.pausedAgents.delete(info.id);
    info.status = 'running';
    info.startedAt ??= now();
    // A turn begins: how long the agent was held before (a pause, a question, a cap) is no silence of it.
    info.lastEventAt = now();
    info.stalledAt = undefined;
    info.readonly = mode === 'readonly';
    this.touch(run);
    const secret = randomUUID();
    this.sessions.set(secret, { workflowId: run.id, agentId: info.id, permission: run.config.permission });
    // The bridge session in use (a reused CLI keeps its own) and whether the CLI stays running afterwards.
    let liveSecret: string = secret;
    let keptAlive = false;
    this.d.usage.recordRun(info.provider, this.usageModel(info));
    this.quotaAtStart(run, info.provider);
    try {
      let auth;
      let mcpServers;
      try {
        // (/compact is a command of the CLI's own.)
        auth = await this.d.registry.runAuth(info.provider, prompt.startsWith('/'));
        // Before the CLI starts, once per conversation (e.g. Windows about to ask for administrator rights).
        for (const n of auth?.notices ?? []) if (!run.log.some((l) => l.text === n)) this.log(run, n, 'warn', true);
        mcpServers = lean ? [] : await this.d.capabilities.serversFor(info.provider);
        if (spec.mcpRegistration) this.sessions.get(secret)!.proxyServers = mcpServers;
      } catch (e) {
        const error = (e as Error).message;
        const seq = (seqStart ?? 0) + 1;
        this.onAgentEvent(run, info, { seq, ts: now(), kind: 'error', text: error }, false);
        return { lastSeq: seq, exitCode: null, finalText: '', error, resumed: false };
      }
      // What the user said while no agent was there to be told.
      const told = lean || info.parentId ? undefined : run.untold;
      if (told) {
        run.untold = undefined;
        prompt += this.userSays(run, info, told);
      }
      // What the user said to it that stands in this prompt, or in the conversation it goes on with (unless its CLI compacted that).
      const heard = [...(this.telling.get(info.id) ?? []).filter((x) => prompt.includes(x)), ...((resume && !this.recapDue.has(resume) && this.toldIn.get(resume)) || [])];
      const caps = this.d.capabilities;
      // Skills are announced once per conversation; a resumed session already has them.
      const skills = resume || lean ? '' : caps.skillsBlock(info.role, run.config.cwd);
      // A resumed conversation gets the names again: after a long run or a compaction the index is easy to lose.
      const skillsAgain = resume && !newOnly ? skillsReminder(caps.skillsBlock(info.role, run.config.cwd)) : '';
      // Shown on the agent's header: skills it follows the whole time (they never show up as a file it reads).
      const always = [...skills.matchAll(/ALWAYS ON — (\S+) \(Ponytail, ([^)]*)\)/g)].map((m) => `${m[1]} · ${m[2].split(' — ')[0]}`);
      if (always.length) info.alwaysOn = always;
      const attached = run.config.attachments ?? [];
      // Per provider: which version of each file to read, and an explicit note for what it cannot read.
      // What this model reads (images, video, audio, PDF): OpenCode, OmniRoute and Copilot reach models of every kind.
      const profile = attached.length ? await this.modelProfile(info.provider, spec, this.requestedModel.get(info.id) ?? info.model) : spec.profile;
      const files = resume ? '' : attachmentsBlock(attached, profile);
      // What the other agents did so far (empty in "summary" mode).
      // A resumed conversation already has what it was given before: only what is new, within this model's share.
      const seenKey = resume ? `${run.id}|${resume}` : undefined;
      const window = newOnly ? undefined : await this.windowFor(run, info, resume);
      const sharedAt = now();
      const share = run.config.context?.shareOfWindow ?? SHARE_OF_WINDOW;
      const usable = window ? this.usableWindow(info.provider, this.requestedModel.get(info.id) ?? info.model, window) : undefined;
      // Its CLI compacted this conversation since the last turn: what it read and ran comes back with the shared context.
      const recapIds = resume && this.recapDue.has(resume) ? this.conversationIds(run, resume) : undefined;
      const ev = (id: string) => this.events(run.id, id);
      const sharedParts = { kept: [] as { key: string; text: string }[], cut: [] as { key: string; chars: number }[] };
      // The user's words do not come once more with the shared context: neither those, nor what an earlier turn's had.
      const before = seenKey && !recapIds ? this.sharedSeen.get(seenKey) : undefined;
      const here = (text: string) => ['USER NOTE: ', 'USER FEEDBACK:\n'].some((x) => `${prompt}\n`.includes(`${x}${text}\n`)) || heard.some((h) => `\n${h}\n`.includes(`\n${text}\n`));
      const isNew = (x: { text: string; ts: number }) => !(before && x.ts <= before) && !here(x.text);
      // (What they wrote as they sent a round back is among the notes, too.)
      const once = (s: StageRun): StageRun => ({ ...s, rounds: s.rounds.map((x) => (x.userFeedback && (here(x.userFeedback) || run.notes?.some((n) => n.agentId === 'user' && n.text === x.userFeedback)) ? { ...x, userFeedback: undefined } : x)) });
      const others = { ...run, stages: { ...run.stages, plan: once(run.stages.plan), implement: once(run.stages.implement) }, notes: run.notes?.filter((n) => n.agentId !== 'user' || isNew(n)), userMessages: run.userMessages?.filter(isNew) };
      const shared = newOnly
        ? ''
        : contextBlock(others, info, ev, {
            measure: sharedParts,
            since: seenKey ? this.sharedSeen.get(seenKey) : undefined,
            maxChars: usable ? Math.floor(Math.min(usable * share * 4, (SHARED_PROMPT_CHARS * share) / SHARE_OF_WINDOW)) : undefined,
            recap: recapIds ? (budget) => [ownWorkBlock(run, ev, recapIds, this.findingsOf(run, recapIds), budget), P.checkpointRequest()].filter(Boolean).join('\n') : undefined,
          });
      if (recapIds) this.recapDue.delete(resume!);
      // Advisor mode: Claude's own advisor (a CLI flag) or Aivenue's cross-vendor ask_advisor tool.
      const adv = run.config.advisor;
      const nativeAdvisor = plain ? undefined : this.nativeAdvisorFor(run, info, spec.run.advisor ? adv : undefined);
      const advisorText =
        info.role === 'advisor' || resume
          ? ''
          : this.crossAdvisor(run)
            ? P.advisorHint(`${this.providerName(adv!.provider!)}${adv!.model ? ` (${adv!.model})` : ''}`, advisorCallsOf(adv!), this.canSpawn(run, info))
            : nativeAdvisor
              ? '\nADVISOR: Your built-in advisor tool is enabled. It runs a more expensive model, so use it only when you are genuinely stuck after investigating and trying yourself, or for a high-stakes decision the facts do not settle.'
              : '';
      // Extra folders are named every turn: they can be added while the conversation runs.
      // An independent reviewer also gets its scratch folder (repro scripts and outputs, outside the project).
      const extraDirs = [...(run.config.extraDirs ?? []), ...(info.role === 'code_reviewer' && run.config.review && run.reviewTarget ? [run.reviewTarget.scratch] : [])].filter((d) => fs.existsSync(d));
      const turnStart = now();
      const systemPrompt = caps.instructionsFor(info.answersAs ?? info.role);
      // What this turn runs with, to tell later which settings and messages reached it.
      info.snapshot = {
        at: turnStart,
        model: this.requestedModel.get(info.id) ?? info.model,
        effort: info.effort,
        permission: run.config.permission,
        instructions: systemPrompt || skills ? createHash('sha1').update(`${systemPrompt ?? ''}\0${skills}`).digest('hex').slice(0, 10) : info.snapshot?.instructions,
        skills: skills ? [...skills.matchAll(/^- ([\w.-]+): /gm)].map((m) => m[1]) : (info.snapshot?.skills ?? []),
        userMessages: run.userMessages?.length ?? 0,
      };
      if (!plain) for (const m of run.userMessages ?? []) if (!(m.deliveredTo ??= []).includes(info.id)) m.deliveredTo.push(info.id);
      const projectMemory = newOnly ? '' : this.memoryFor(run, info, resume, !!recapIds);
      // The workflow's security check: only its code reviewer, once per conversation (docs/next-task-security-audit-skill.md).
      const securitySkill = !plain && !resume && info.role === 'code_reviewer' && run.config.securityReview ? this.d.securityAudit?.() : undefined;
      // A request about failing GitHub PR checks: the agents doing the work get Aivenue's CI diagnosis (gathered once,
      // read only, with the user's gh sign-in) and the gh-fix-ci method, once per conversation. No other workflow loads it.
      const worker = !plain && !resume && (info.role === 'planner' || info.role === 'executor');
      const ciText = worker ? await this.ciDiagnosisFor(run) : '';
      // Same for a request to address a PR's review comments: the unresolved threads, read once, read only.
      const reviewText = worker ? await this.prReviewsFor(run) : '';
      // Where the message this one continues had got to (continuation.ts): a bounded summary when it did not finish,
      // only where to read it when it did; once per conversation, to the agents that plan and do the work.
      const previousText = worker ? earlierPlanBlock(run) : '';
      // The user's own words from the earlier messages of this conversation, verbatim (userWords.ts): every role, once per
      // conversation, so an early constraint does not hang on a summary.
      // A resumed conversation gets them again when it has not seen them all, or when it was compacted since (its CLI's
      // own compaction, or Aivenue's, forgets what it held): the words never hang on a CLI's memory of them.
      const earlier = plain ? undefined : earlierUserWordsBlock(run, this.userWordsBudget(run));
      const earlierIds = earlier ? [...earlier.shown, ...earlier.omitted.map((w) => w.id)] : [];
      const seenWords = resume ? (run.wordsSeen?.[resume] ?? []) : [];
      const earlierWords = earlier?.text && (!resume || earlierIds.some((id) => !seenWords.includes(id))) ? earlier.text : '';
      // Whole-computer access is said every turn: the user can turn it on or off while the conversation runs.
      const rules = plain ? '' : lean ? P.extraDirsBlock(extraDirs) + (earlierWords ? `\n\n${earlierWords}` : '') : P.extraDirsBlock(extraDirs) + (run.config.permission === 'full' && mode !== 'readonly' ? P.fullAccessRule(run.config.cwd) : '') + (resume ? '' : P.externalRule(this.d.github?.() ?? undefined)) + (resume || !['executor', 'subagent', 'verifier'].includes(info.role) ? '' : P.backgroundRule()) + (resume || !['executor', 'subagent', 'verifier', 'code_reviewer'].includes(info.role) ? '' : P.checksAloneRule()) +(resume || mode !== 'write' ? '' : P.windowsFilesRule(this.d.platform ?? process.platform)) + (resume ? '' : P.discardOutputRule(this.d.platform)) + (securitySkill ? P.securityReviewRule(securitySkill) : '') + (earlierWords ? `\n\n${earlierWords}` : '') + previousText + ciText + reviewText + (resume ? '' : P.askRule(askable(run, info).map((r) => r.role))) + P.doneEffectsBlock(run.sideEffects);
      // What this prompt is made of (observation only, docs/workflow-efficiency-plan.md A1).
      const turn = promptTurn(
        [
          { key: 'role', text: prompt, parts: plain ? undefined : roleParts(prompt, run.config.goal) },
          { key: 'rules', text: rules },
          { key: 'shared', text: shared, parts: sharedParts.kept, cut: sharedParts.cut },
          { key: 'projectMemory', text: projectMemory },
          { key: 'advisor', text: advisorText },
          { key: 'attachments', text: files },
          { key: 'skills', text: skills + skillsAgain },
          { key: 'systemPrompt', text: plain ? '' : (systemPrompt ?? '') },
        ],
        !!resume,
        turnStart,
        plain || spec.capabilities?.mcp === false ? '' : JSON.stringify(this.toolsFor(secret)),
      );
      // The latest 40 turns in detail; the whole run in totals.
      info.promptTurns = [...(info.promptTurns ?? []), turn].slice(-40);
      info.promptTotals = addTurn(info.promptTotals, turn);
      const onCall = (input?: number) => addCall(info.promptTotals!, turn, input);
      const res = await runAgent({
        spec,
        prompt: plain ? prompt : prompt + rules + shared + projectMemory + advisorText + files + skills + skillsAgain,
        extraDirs,
        advisorModel: nativeAdvisor,
        mcpServers: plain ? [] : mcpServers,
        systemPrompt,
        // Readable for CLIs that confine file access: the skills announced, and the security-audit skill (kept there too).
        skillsDir: (skills || securitySkill || ciText || reviewText) && !plain ? caps.skillsDir : undefined,
        permission: run.config.permission,
        onlyAnswers: !!info.answersAs,
        attachDir: attached.length ? this.d.attachments.runDir(run.id) : undefined,
        // Media the model takes natively ride along as files (images; video and audio too when it reads them).
        images: attached.filter((a) => (isImage(a) && profile?.vision !== false) || (a.kind === 'video' && profile?.video) || (a.kind === 'audio' && profile?.audio)).map((a) => a.path),
        cwd: run.config.cwd,
        mode,
        // What was asked for, not the resolved id the CLI reported (that would look like a settings change to the pool).
        model: this.requestedModel.has(info.id) ? this.requestedModel.get(info.id) : info.model,
        effort: info.effort,
        resumeSessionId: resume,
        // The compactor works from its prompt alone: no Aivenue tools, no built-in tools where the CLI can turn them off.
        bridge: plain ? undefined : this.bridgeLaunch(secret),
        noTools: plain,
        tmpDir: this.tmpDir,
        signal: ac.signal,
        seqStart,
        auth,
        toolEnv: caps.extraEnv?.(),
        registered: this.registeredPids,
        keepAlive: {
          pool: this.pool,
          secret,
          owner: run.id,
          // A running CLI keeps the bridge session it started with: point it at this agent.
          onReuse: (old) => {
            this.sessions.set(old, { ...this.sessions.get(secret)!, proxyServers: this.sessions.get(secret)?.proxyServers });
            this.sessions.delete(secret);
            liveSecret = old;
          },
          onClose: (s) => this.sessions.delete(s),
        },
        onEvent: (e, isUpdate) => this.onAgentEvent(run, info, e, isUpdate),
        onCall,
      });
      keptAlive = !!res.keptAlive;
      if (res.sessionId) info.sessionId = res.sessionId;
      // The conversation holds what this turn sent once the model answered, also when the turn was stopped (the user
      // stepping in) or failed later: its next turn gets only what is new, not the shared context again.
      const delivered = !res.error || !!res.answered;
      // (A prompt that was not read may be said again, with these words in it.)
      if (delivered) this.telling.delete(info.id);
      if (told && !delivered) run.untold = [told, run.untold].filter(Boolean).join('\n');
      if (res.sessionId && delivered && heard.length) this.toldIn.set(res.sessionId, heard);
      if (res.sessionId && !newOnly && delivered) this.sharedSeen.set(`${run.id}|${res.sessionId}`, sharedAt);
      // What this conversation now holds of the user's earlier words.
      const wordsSid = res.sessionId ?? resume;
      if (earlierWords && wordsSid && delivered) (run.wordsSeen ??= {})[wordsSid] = earlierIds;
      await this.readAgentContext(info, spec, res.sessionId, run.config.cwd);
      if (spec.output === 'codex-jsonl' && res.sessionId) for (const input of await codexCalls(spec, res.sessionId, resume ? turnStart : undefined).catch(() => [])) onCall(input);
      const served = await this.d.servedBy?.(spec.accountOf ?? spec.id, this.requestedModel.get(info.id) ?? info.model, turnStart, now()).catch(() => undefined);
      if (served) info.servedBy = [...new Set([...(info.servedBy ?? []), ...served])];
      info.resumed = info.resumed || res.resumed;
      info.exitCode = res.exitCode;
      info.finalText = res.finalText;
      if (res.error && !ac.signal.aborted) this.d.usage.recordError(info.provider, res.error);
      return res;
    } finally {
      // A CLI kept running needs its bridge session until the pool closes it.
      if (!keptAlive) this.sessions.delete(liveSecret);
      wf?.signal.removeEventListener('abort', onWfAbort);
      this.agentAborts.delete(info.id);
    }
  }

  /**
   * The account's quota as its first agent of this workflow starts, for what the workflow used of it: the last reading if it
   * is fresh, else a new one, which the agent does not wait for. Nothing for an account without a quota, or paid by a key.
   */
  private quotaAtStart(run: WorkflowRun, provider: string) {
    const spec = this.d.registry.get(provider);
    if (run.quota?.[provider] || !spec?.quota || this.d.registry.authMode?.(provider) === 'api') return;
    const use: QuotaUse = ((run.quota ??= {})[provider] = {});
    const last = readingOf(this.d.usage.cachedSummary([spec])[0]);
    if (last && now() - last.at <= START_READING_MS && !last.windows.some((w) => w.resetsAt && w.resetsAt <= now())) {
      use.before = last;
      return;
    }
    const read = async () => {
      if (run.endedAt) return;
      const r = await this.readQuota(spec);
      // (Over before it could be read, or read from an old log of Codex: that is not how it started.)
      use.before = r && (run.endedAt || now() - r.at > START_READING_MS) ? null : r;
      this.touch(run, run.endedAt && run.updatedAt);
    };
    // A sign-in that has lapsed is renewed as the CLI starts (Claude Code): read then, a minute later.
    void read().then(() => use.before || setTimeout(() => void read(), 60000).unref?.());
  }

  /** The same once the workflow is over: read anew, in the background. Not while Aivenue closes: it would only start CLIs. */
  private quotaAtEnd(run: WorkflowRun) {
    if (this.closing) return;
    for (const [provider, use] of Object.entries(run.quota ?? {})) {
      const spec = this.d.registry.get(provider);
      if (!spec) continue;
      void this.readQuota(spec).then((r) => {
        // (A log of Codex that has nothing newer does not say that nothing was used.)
        use.after = r && use.before && r.at <= use.before.at ? null : r;
        this.touch(run, run.updatedAt);
      });
    }
  }

  private async readQuota(spec: ProviderSpec): Promise<QuotaReading | null> {
    const [u] = await this.d.usage.summary([spec], { refresh: true }).catch(() => []);
    return readingOf(u);
  }

  /** The model an agent's usage is counted under: what was asked for, else the provider default (the same key every turn). */
  private usageModel(info: AgentRunInfo): string | undefined {
    return this.requestedModel.get(info.id) ?? this.d.registry.defaults(info.provider).model ?? info.model;
  }

  private trackUsage(provider: string, e: AgentEvent, isUpdate: boolean, model?: string) {
    if (isUpdate) return;
    if (e.usage) this.d.usage.recordUsage(provider, e.usage, model);
    if ((e.kind === 'error' || e.kind === 'stderr') && e.text && LIMIT_PATTERN.test(e.text)) this.d.usage.recordError(provider, e.text);
  }

  private onAgentEvent(run: WorkflowRun, info: AgentRunInfo, e: AgentEvent, isUpdate: boolean) {
    this.d.store.appendEvent(run.id, info.id, e, isUpdate);
    if (!isUpdate && (e.kind === 'message' || e.kind === 'thinking')) this.wentOn(info);
    info.lastEventAt = now();
    if (e.kind === 'tool' || e.files?.length) run.lastProgressAt = now();
    if (!isUpdate && e.usage?.costUsd) info.costUsd = (info.costUsd ?? 0) + e.usage.costUsd;
    this.trackUsage(info.provider, e, isUpdate, this.usageModel(info));
    // The model the CLI reports it is actually using (an alias like "opus" resolves to the full id).
    if (e.kind === 'session' && e.text?.trim() && !/\s/.test(e.text.trim())) info.model = e.text.trim();
    // How full its own conversation is (and the model's limit), as the CLI reports it. A sharp drop: the CLI compacted it.
    const usedBefore = info.context?.used;
    if (!isUpdate && e.context?.used && usedBefore && usedBefore > 20000 && e.context.used < usedBefore * 0.6 && info.role !== 'compactor') this.onSelfCompaction(run, info, usedBefore);
    if (!isUpdate && e.context && (e.context.used || e.context.window)) info.context = { ...info.context, ...(e.context.used ? { used: e.context.used } : {}), ...(e.context.window ? { window: e.context.window } : {}) };
    // The CLI's own limit beats the catalog in the model menus from now on.
    if (!isUpdate && e.context?.window) for (const m of new Set([this.requestedModel.get(info.id), info.model])) this.d.registry.noteContext(info.provider, m, e.context.window);
    if (!isUpdate && e.usage) {
      const t = (info.tokens ??= { input: 0, output: 0, cached: 0 });
      t.input += e.usage.input ?? 0;
      t.output += e.usage.output ?? 0;
      t.cached += e.usage.cached ?? 0;
      info.observed = addObserved(info.observed, e.usage);
    }
    if (!isUpdate) {
      info.stats.events++;
      if (e.kind === 'tool') info.stats.tools++;
      if (e.tool?.category === 'command') info.stats.commands++;
    }
    for (const f of e.files ?? []) {
      const abs = path.resolve(run.config.cwd, f);
      // Inside the working folder: relative; outside it: the full path, not a long ..\..\ chain.
      const fromCwd = path.relative(run.config.cwd, abs);
      const rel = fromCwd && !fromCwd.startsWith('..') && !path.isAbsolute(fromCwd) ? fromCwd : abs;
      // By what was observed: an edit that went through changed the file; one that failed (some CLIs still name its
      // files) only possibly did, until an edit of it goes through.
      const maybe = (info.stats.filesMaybeChanged ??= []);
      if (e.tool?.status === 'error') {
        if (!info.stats.filesChanged.includes(rel) && !maybe.includes(rel)) maybe.push(rel);
      } else {
        if (!info.stats.filesChanged.includes(rel)) info.stats.filesChanged.push(rel);
        if (maybe.includes(rel)) maybe.splice(maybe.indexOf(rel), 1);
      }
      // Changes outside the working folder and the extra folders are listed for the user (whole-computer access); a
      // failed edit there is listed too, since it may have written part of the file.
      const inside = [run.config.cwd, ...(run.config.extraDirs ?? [])].some((root) => {
        const r = path.relative(root, abs);
        return !r.startsWith('..') && !path.isAbsolute(r);
      });
      if (!inside && !(run.outsideChanges ??= []).includes(abs) && run.outsideChanges.length < 500) run.outsideChanges.push(abs);
    }
    if (e.kind === 'tool' && e.tool && e.tool.status !== 'running' && e.tool.category === 'edit') this.lastEditAt.set(run.id, e.ts);
    if (e.kind === 'tool' && e.tool && e.tool.status !== 'running' && (e.tool.category === 'command' || e.tool.category === 'read')) this.watchCommand(run, info, e);
    if (e.kind === 'tool' && e.tool && e.tool.status !== 'running' && (e.tool.category === 'command' || e.tool.category === 'read')) this.memoryToolEvent(run, info, e);
    // What it is doing right now: a tool call only while it runs (once it ends, nothing confirms what comes next, so
    // the line is cleared rather than left on a finished command).
    if (e.kind === 'tool' && e.tool && e.tool.status !== 'running') info.activity = undefined;
    else {
      const act = activityOf(e);
      if (act) info.activity = act;
    }
    this.d.push({ topic: 'agentEvent', data: { workflowId: run.id, agentId: info.id, event: e } });
    this.touch(run);
  }

  // ---------- sub-agents ----------

  private spawnable(run: WorkflowRun) {
    const providers = this.d.registry.list();
    return run.config.subagents.allowed
      .map((id) => providers.find((p) => p.spec.id === id))
      .filter((p): p is NonNullable<typeof p> => !!p && p.installed)
      .map((p) => {
        const pinned = run.config.subagents.models?.[p.spec.id];
        const def = this.d.registry.defaults(p.spec.id);
        return {
          id: p.spec.id,
          name: p.spec.name,
          logged_in: p.auth.state === 'logged_in',
          model: pinned?.model || def.model,
          effort: pinned?.effort || def.effort,
          // The user's pick is fixed; otherwise the caller may choose a model.
          model_fixed: !!pinned?.model,
        };
      });
  }

  private canSpawn(run: WorkflowRun, info: AgentRunInfo): boolean {
    const s = run.config.subagents;
    return s.enabled && !info.answersAs && info.depth < s.maxDepth && this.spawnable(run).length > 0;
  }

  private subBlock(run: WorkflowRun, depth: number): string {
    return P.subagentBlock(run.config.subagents, depth, this.spawnable(run));
  }

  private async spawnSubagent(run: WorkflowRun, parent: AgentRunInfo, args: Record<string, unknown>, call: ToolCall): Promise<string> {
    const provider = String(args.provider ?? '');
    const task = String(args.task ?? '').trim();
    const cfg = run.config.subagents;
    if (!task) throw new Error('task is required');
    const allowed = this.spawnable(run);
    const target = allowed.find((a) => a.id === provider);
    if (!target) throw new Error(`Provider "${provider}" is not allowed. Allowed: ${allowed.map((a) => a.id).join(', ') || '(none)'}`);
    const subs = Object.values(run.agents).filter((a) => a.role === 'subagent');
    const running = subs.filter((a) => a.status === 'running' || a.status === 'queued' || a.status === 'paused').length;
    if (running >= cfg.maxConcurrent) throw new Error(`At most ${cfg.maxConcurrent} sub-agents may run at once. Wait for one with wait_subagent first.`);
    if (subs.length >= MAX_SUBAGENTS) throw new Error(`This conversation already started ${MAX_SUBAGENTS} sub-agents, the limit. Finish the work yourself.`);
    // Model: the user's setting for this provider, else what the caller asked for, else the provider default.
    const asked = (k: 'model' | 'effort') => {
      const v = typeof args[k] === 'string' ? (args[k] as string).trim() : '';
      if (v && !SAFE_ARG.test(v)) throw new Error(`Invalid ${k} "${v.slice(0, 60)}". Use a name from list_providers.`);
      return v || undefined;
    };
    const pinned = cfg.models?.[provider];
    const model = pinned?.model || asked('model') || target.model;
    const effort = pinned?.effort || asked('effort') || target.effort;
    // A sub-agent never gets more than its parent: a read-only agent can only start read-only helpers.
    const mode = args.mode === 'readonly' || parent.readonly ? 'readonly' : 'write';
    // Another attempt at the same work: only by an explicit link to one of this parent's sub-agents that has ended
    // (two batches may share a title and still be different work).
    const retryOf = typeof args.retry_of === 'string' && args.retry_of.trim() ? args.retry_of.trim() : undefined;
    if (retryOf) {
      const prev = run.agents[retryOf];
      if (!prev || prev.role !== 'subagent' || prev.parentId !== parent.id) throw new Error(`retry_of "${retryOf.slice(0, 40)}" is not one of your sub-agents.`);
      if (['running', 'queued', 'paused'].includes(prev.status)) throw new Error(`Sub-agent ${retryOf} is still running: wait for it or stop it before starting its work again.`);
    }
    if ((run.config.permission ?? 'auto') === 'ask') {
      // The user approves each action, so starting another agent is theirs to decide too
      // (most CLIs can't ask per action and would fall back to their nearest setting).
      const spec = this.d.registry.get(provider);
      const d = await this.requestApproval(run, parent, 'spawn_subagent', {
        provider: target.name,
        mode,
        task: task.slice(0, 1500),
        ...(spec?.approvals?.type === 'fallback' ? { note: L(spec.approvals.zh, spec.approvals.en) } : {}),
      }, call);
      if (!d.allow) throw new Error(d.message ?? 'The user did not allow this sub-agent.');
    }
    const title = typeof args.title === 'string' && args.title.trim() ? args.title.replace(/\s+/g, ' ').trim().slice(0, 60) : undefined;
    const child = this.launchChild(run, parent, { provider, model, effort, task, mode, title, rerunOf: retryOf });
    const round = parent.role === 'advisor' ? this.nextFactRound(run, parent, child) : undefined;
    return JSON.stringify({ subagent_id: child.id, status: 'running', provider, model: model ?? 'default', effort: effort ?? 'default', ...(round ? { fact_finding_round: round } : {}) });
  }

  private launchChild(run: WorkflowRun, parent: AgentRunInfo, o: { provider: string; model?: string; effort?: string; task: string; mode: 'write' | 'readonly'; rerunOf?: string; title?: string }): AgentRunInfo {
    const child = this.newAgent(run, {
      role: 'subagent',
      provider: o.provider,
      model: o.model,
      modelDefault: !o.model || undefined,
      effort: o.effort,
      parentId: parent.id,
      depth: parent.depth + 1,
      stage: parent.stage,
      round: parent.round,
      task: o.task.slice(0, 400),
      title: o.title ?? taskTitle(o.task),
      brief: o.task.slice(0, 8000),
      readonly: o.mode === 'readonly',
      rerunOf: o.rerunOf,
    });
    this.subSpecs.set(child.id, { task: o.task, mode: o.mode });
    this.log(run, L(`${this.label(parent)} 派出子 agent：${this.providerName(o.provider)}`, `${this.label(parent)} spawned a sub-agent: ${this.providerName(o.provider)}`));
    // Started again for the same work (retry_of, or handed to another provider): it takes over that one's waits.
    if (o.rerunOf) this.adoptWaitedJobs(run, child, o.rerunOf);
    const prompt = P.subagentPrompt(run.config.cwd, o.task, roleLabel(parent.role), this.subBlock(run, child.depth));
    const done = this.invokePausable(run, child, prompt, o.mode)
      // A sub-agent that ends its turn while a job it waits for runs, or with mail that asks something of it, is continued before it counts as done.
      .then((res) => this.continueTurn(run, child, o.mode, res, () => false, prompt))
      .then((res) => {
        // A failed turn counts as failed when it left nothing, or when it was the one handing over the results of jobs it
        // waits for (they are still not delivered): its text is kept to read, but the parent must be able to retry it.
        const undelivered = !!res.error && this.waitedJobs(run, child).length > 0;
        child.status = this.aborted(run) || this.agentAborts.get(child.id)?.signal.aborted || this.stoppedByUser.has(child.id) ? 'cancelled' : (res.error || res.unreadable) && (!res.finalText || undelivered) ? 'failed' : 'completed';
        child.error = whyNothing(res);
        if (child.status === 'failed' && res.error) {
          const kind = classifyFailure(res.error);
          child.failure = { kind, message: child.error!.slice(0, 500), action: recoveryFor(kind, 1, L).action };
        } else if (child.status === 'failed') child.endedWithoutResult = true;
      })
      .catch((e) => {
        child.status = this.aborted(run) ? 'cancelled' : 'failed';
        child.error = String(e?.message ?? e);
      })
      .finally(() => {
        if (child.status === 'running') child.status = 'cancelled';
        child.endedAt = now();
        child.activity = undefined;
        this.closeMail(run, child);
        this.endAgentResources(run, child);
        this.cancelChildren(run, child.id);
        this.updateOutputs(run);
        this.graphifyAfterTurn(run, child);
        if (child.status === 'failed') this.notifyParent(run, child, `sub-agent ${child.id} (${child.provider}) FAILED${child.failure ? ` [${child.failure.kind}]` : ''}: ${(child.error ?? '').slice(0, 300)}`);
        else if (child.status === 'cancelled' && this.stoppedByUser.has(child.id) && !this.aborted(run)) this.notifyParent(run, child, `sub-agent ${child.id} (${child.provider}) was STOPPED before it finished; its work may be partial.`);
      });
    this.agentDone.set(child.id, done);
    return child;
  }

  /**
   * Tell a parent about one of its sub-agents (on its next Aivenue tool result). Kept in the run log, not as a line in
   * the conversation: the parent's batch overview already shows each sub-agent's state where it belongs.
   */
  private notifyParent(run: WorkflowRun, child: AgentRunInfo, text: string) {
    const parent = child.parentId ? run.agents[child.parentId] : undefined;
    if (!parent || !['running', 'paused', 'queued'].includes(parent.status)) return;
    this.inbox.set(parent.id, [...(this.inbox.get(parent.id) ?? []), text]);
    this.log(run, L(`已通知 ${this.label(parent)}：${text}`, `Told ${this.label(parent)}: ${text}`), 'warn');
  }

  /** A parent may only hand in its result once each of its sub-agents finished, was stopped or was handed off. */
  private requireChildrenSettled(run: WorkflowRun, info: AgentRunInfo) {
    const open = Object.values(run.agents).filter((a) => a.parentId === info.id && !a.handoff && !a.answersAs && (a.status === 'running' || a.status === 'queued' || a.status === 'paused'));
    if (!open.length) return;
    throw new Error(`Your sub-agents ${open.map((a) => `${a.id} (${a.provider})`).join(', ')} are still running. Before you submit: wait for them (wait_subagent), stop them (stop_subagent), or hand them off (stop_subagent {subagent_id, handoff: "who takes over its result"}).`);
  }

  /**
   * Background launches seen in an agent's commands whose process is not registered or found yet (agent id → launches).
   * `key` and `pid` are what Aivenue can confirm a process by: what the line runs, and the PID it printed.
   */
  private launches = new Map<string, { id: string; cmd: string; ts: number; key?: string; pid?: number; script?: string; cwd?: string; ready?: Promise<void> }[]>();
  private launchSeq = 0;

  /** The Windows PIDs of Git Bash's numbers (run|number), found while the job ran: it is still known by it afterwards. */
  private bashPids = new Map<string, number>();

  /**
   * The PID of a job of this agent, from the number it gives or its command printed: on Windows that may be one of Git
   * Bash's own (gitBashPid). Undefined: a program that started before the conversation did has it, so it is none of its jobs.
   */
  private async jobPid(run: WorkflowRun, said: number): Promise<number | undefined> {
    if (process.platform !== 'win32') return said;
    // One this conversation tracks already (an agent of an earlier round or message started it).
    const thread = [...this.runs.values()].filter((r) => (r.config.threadId ?? r.id) === (run.config.threadId ?? run.id));
    if (thread.some((r) => r.processes?.some((p) => p.pid === said && !p.endedAt))) return said;
    const since = Math.min(...thread.map((r) => r.createdAt));
    const older = async (pid: number) => ((await processInfo(pid))?.startedAt ?? since) < since;
    const pid = await gitBashPid(said);
    if (pid && !(await older(pid))) {
      this.bashPids.set(`${run.id}|${said}`, pid);
      return pid;
    }
    return this.bashPids.get(`${run.id}|${said}`) ?? (pidAlive(said) && (await older(said)) ? undefined : said);
  }

  /** The open launches of this agent's conversation (its earlier turns are other agent ids). */
  private openLaunches(run: WorkflowRun, info: AgentRunInfo) {
    const mine = info.sessionId ? this.conversationIds(run, info.sessionId) : new Set<string>();
    mine.add(info.id);
    return [...mine].flatMap((agentId) => (this.launches.get(agentId) ?? []).map((l) => ({ agentId, l })));
  }

  /**
   * A registered process closes an open launch only when Aivenue can tell it is that launch: the PID the launch printed,
   * or a running process whose command line has what the launch runs. Registering another process (an unrelated or an
   * ended PID) never closes one. Returns what to tell the agent about the launch it named.
   */
  private async matchLaunch(run: WorkflowRun, info: AgentRunInfo, pid: number, want?: string): Promise<string> {
    await Promise.all(this.openLaunches(run, info).map((x) => x.l.ready));
    const open = this.openLaunches(run, info);
    if (!open.length) return want ? ` There is no open launch ${want}.` : '';
    const alive = pidAlive(pid);
    const proc = alive ? await processInfo(pid) : undefined;
    // Started around the launch, not before it: an older process (or one reusing the PID of an older job) is not it.
    const recent = (l: { ts: number }) => proc?.startedAt !== undefined && proc.startedAt >= l.ts - LAUNCH_WINDOW_MS;
    const same = (l: { key?: string; pid?: number; script?: string; cwd?: string; ts: number }) =>
      // The PID the launch printed: ended (nothing left to check), or running since around the launch.
      (l.pid === pid && (!alive || proc?.startedAt === undefined || recent(l))) ||
      // A running process that runs what the launch started (its program, or the script its interpreter runs).
      (!!l.key && !!proc && recent(l) && sameScript({ command: proc.command, cwd: processCwd(pid) }, { key: l.key, script: l.script, cwd: l.cwd }));
    const named = want ? open.find((x) => x.l.id === want) : undefined;
    const hit = named ? (same(named.l) ? named : undefined) : open.find((x) => same(x.l));
    if (hit) this.launches.set(hit.agentId, (this.launches.get(hit.agentId) ?? []).filter((x) => x !== hit.l));
    if (!want || hit) return hit ? ` It is launch ${hit.l.id}.` : '';
    if (!named) return ` There is no open launch ${want}; open: ${open.map((x) => x.l.id).join(', ')}.`;
    const short = (s: string) => (s.length > 120 ? `${s.slice(0, 119)}…` : s);
    // It runs a script of that name, but Aivenue cannot tell it is the same file (another folder, or one it cannot see).
    const token = proc && named.l.key ? scriptToken(proc.command, named.l.key) : undefined;
    const why = !alive
      ? `process ${pid} is not running, so Aivenue cannot tell it is \`${short(named.l.cmd)}\``
      : !proc?.command
        ? `Aivenue cannot read what process ${pid} runs, so it cannot tell it is \`${short(named.l.cmd)}\``
        : !recent(named.l)
          ? `process ${pid} started before that launch (or its start time cannot be read), so it is not \`${short(named.l.cmd)}\``
          : token
            ? `process ${pid} runs \`${short(token)}\`, but Aivenue cannot tell it is the same file as the launch's (it may be one of the same name in another folder, or the folder the process runs in cannot be read here)`
            : `process ${pid} runs \`${short(proc.command)}\`, which does not run \`${short(named.l.cmd)}\``;
    const claim = token ? ` If it is that job, call dismiss_launch {launch: "${want}", reason: "registered", pid: ${pid}, note}: it stays your word, marked unconfirmed.` : '';
    return ` It does not close launch ${want}: ${why}.${claim} Register the PID of that job itself; if it ran in the foreground and finished, or it ended and its PID cannot be found, call dismiss_launch {launch: "${want}", reason: "foreground" | "ended", note}. Do not register an unrelated process for it.`;
  }
  /** Submissions refused for unregistered background jobs (agent id → times). */
  private registerRefused = new Map<string, number>();

  /**
   * Every job an agent started in the background must be registered with track_process before it submits, so the user
   * sees what it is, how far it is and who cleans it up. Refused at most twice; after that the submission goes through
   * and the log says what stayed unregistered (a job that ended before anyone found its PID).
   */
  private requireBackgroundRegistered(run: WorkflowRun, info: AgentRunInfo) {
    if (!['executor', 'subagent', 'verifier'].includes(info.role)) return;
    const mine = info.sessionId ? this.conversationIds(run, info.sessionId) : new Set<string>();
    mine.add(info.id);
    const found = (run.processes ?? []).filter((p) => p.detected && mine.has(p.agentId));
    const pending = this.openLaunches(run, info).map((x) => x.l);
    if (!found.length && !pending.length) return;
    const list = [...found.map((p) => `PID ${p.pid}: ${p.purpose}`), ...pending.map((l) => `${l.id}: started \`${l.cmd.length > 160 ? `${l.cmd.slice(0, 159)}…` : l.cmd}\` (Aivenue did not find its PID)`)];
    const tries = (this.registerRefused.get(info.id) ?? 0) + 1;
    if (tries > 2) {
      this.log(run, L(`${this.label(info)} 交結果時仍有 ${list.length} 個背景程序沒有登記：${list.join('；')}`, `${this.label(info)} submitted with ${list.length} background job(s) still unregistered: ${list.join('; ')}`), 'warn', true);
      for (const id of mine) this.launches.delete(id);
      return;
    }
    this.registerRefused.set(info.id, tries);
    throw new Error(
      [
        `Register your background jobs before you submit (required, so the user sees them): ${list.join('; ')}.`,
        'For each job, call track_process {pid, purpose, cleanup: "aivenue"|"agent"|"keep", log or watch_file + expected_size}; for a launch (L1, L2, …) also give launch: "L1". A job that already ended is registered too (it shows as ended). Find a PID you do not know with ps / pgrep -f / Get-Process.',
        pending.length
          ? 'A launch is closed only by its own process (the PID it printed, or a running process that runs it). If Aivenue misread a command that ran in the foreground and finished, or the job ended and its PID cannot be found, call dismiss_launch {launch, reason: "foreground" | "ended", note: how you know} instead. Never register an unrelated process to close a launch.'
          : '',
      ]
        .filter(Boolean)
        .join(' '),
    );
  }

  // ---------- messages between agents ----------

  /** Messages an agent has not read yet: handed over with its next tool result (callTool). */
  private mail = new Map<string, AgentMessage[]>();

  /** What waits for this agent, as it reads it; empties its mailbox. */
  private takeMail(run: WorkflowRun, info: AgentRunInfo): string {
    const mail = this.mail.get(info.id);
    if (!mail?.length) return '';
    this.mail.delete(info.id);
    for (const m of mail) m.readAt = now();
    this.touch(run);
    return mailBlock(run, info, mail);
  }

  /**
   * Whether the next tool result has something for this agent that ends its waiting: a message, a sub-agent that failed or
   * was stopped, a job that ended, something the user allowed late. (Not `notices`: waiting itself leaves hints there.)
   */
  private hasNews(info: AgentRunInfo): boolean {
    return !!(this.mail.get(info.id)?.length || this.inbox.get(info.id)?.length || this.jobNotices.get(info.id)?.size || this.lateNews.get(info.id)?.size);
  }

  /**
   * Wait for `done` or `ready`, at most `ms`. News for the waiting agent ends the wait early: an agent that waits
   * for a sub-agent still hears its question, or that another one failed, and two that wait for each other do not hang.
   * So does its CLI giving up.
   */
  private async waitOrMail(run: WorkflowRun, info: AgentRunInfo, ms: number, call: ToolCall, o: { done?: Promise<unknown>; ready?: () => boolean }) {
    const until = now() + ms;
    let over = false;
    const watch = async () => {
      while (!over && now() < until && !o.ready?.() && !this.hasNews(info) && !call.gone.aborted && !this.stoppedByUser.has(info.id)) {
        // (Not "no progress": the user is not asked about a wait, however long one call of it lasts.)
        run.lastProgressAt = now();
        // Nor is the agent silent while its call is open: the page, which counts the minutes itself, hears so now and then.
        if (now() - (info.lastEventAt ?? 0) > 60000) {
          info.lastEventAt = now();
          this.touch(run);
        }
        await sleep(Math.min(250, until - now()));
      }
    };
    await Promise.race([watch(), ...(o.done ? [o.done] : [])]);
    over = true;
  }

  /** Keep a message in the run's records and hand it to its receiver, unless that one starts with it (`inPrompt`). */
  private post(run: WorkflowRun, m: Omit<AgentMessage, 'id' | 'ts'>, inPrompt = false): AgentMessage {
    const msg: AgentMessage = { id: `m${(run.messages?.length ?? 0) + 1}`, ts: now(), ...m, ...(inPrompt ? { readAt: now() } : {}) };
    (run.messages ??= []).push(msg);
    if (!inPrompt && ['running', 'queued', 'paused'].includes(run.agents[m.to]?.status)) this.mail.set(m.to, [...(this.mail.get(m.to) ?? []), msg]);
    this.touch(run);
    return msg;
  }

  /**
   * `send_message`: one agent tells, asks or hands work to another it works with (agentMessages.ts relation). Only the
   * new text goes over, never the context again. A running agent is not interrupted for it.
   */
  private async sendMessage(run: WorkflowRun, info: AgentRunInfo, args: Record<string, unknown>, call: ToolCall): Promise<string> {
    const text = String(args.message ?? '').trim();
    if (!text) throw new Error('message is required');
    if (text.length > MESSAGE_CHARS) throw new Error(`The message has ${text.length} characters, the limit is ${MESSAGE_CHARS}: say the point, and name the file or record that has the rest.`);
    if ((run.messages ?? []).filter((m) => m.from === info.id).length >= MESSAGES_PER_AGENT) throw new Error(`You already sent ${MESSAGES_PER_AGENT} messages, the limit. Go on with what you know.`);
    const replyTo = String(args.reply_to ?? '').trim();
    const asked = replyTo ? run.messages?.find((m) => m.id === replyTo && m.to === info.id) : undefined;
    if (replyTo && !asked) throw new Error(`${replyTo.slice(0, 40)} is not a message sent to you.`);
    const to = String(args.to ?? '').trim() || asked?.from || '';
    const target = findAgent(run, info, to);
    // The planner or a reviewer, by role or by the id of its agent (which has ended): a turn in its place answers.
    const roles = askable(run, info);
    const role = roles.find((r) => r.role === to.toLowerCase().replace(/[\s-]+/g, '_') || r.role === (target?.answersAs ?? target?.role));
    // A thank-you or a note would only start another turn there: nobody is working in that role to read it.
    if (role && (args.kind === 'note' || (asked && args.kind !== 'question'))) throw new Error(`The ${roleName(role.role)} is not working now and reads nothing. To ask it something, send kind "question".`);
    if (role) return this.askRole(run, info, role, text, args.kind === 'task', call);
    const rel = target && relation(info, target);
    if (!target || !rel) {
      const may = [...reachable(run, info).map((a) => `- ${describe(info, a)}`), ...roles.map((r) => `- "${r.role}", with a question`)];
      throw new Error(`You cannot message "${to.slice(0, 40)}". ${may.length ? `You may message:\n${may.join('\n')}` : 'No agent you may message is working now.'}`);
    }
    if (!['running', 'queued', 'paused'].includes(target.status))
      throw new Error(
        rel === 'child'
          ? `Sub-agent ${target.id} has ended (${target.status}): wait_subagent has its report. For more work, start a new one with spawn_subagent and put what it needs in the task.`
          : `${describe(info, target)}, has ended (${target.status}) and reads nothing more. Go on without it, and put what matters in your report.`,
      );
    // An answer is no question, also when the agent calls it one: it would wait for an answer to its answer. A question
    // that follows up on an answer is one. Without reply_to, it answers the one question the other still has open here.
    const open = (run.messages ?? []).filter((m) => m.kind === 'question' && m.from === target.id && m.to === info.id && m.readAt && !run.messages!.some((x) => x.replyTo === m.id));
    const answers = asked ? (asked.kind === 'question' && asked.from === target.id ? asked : undefined) : !['question', 'task'].includes(String(args.kind)) && open.length === 1 ? open[0] : undefined;
    const kind = args.kind === 'task' || (args.kind === 'question' && !answers) ? args.kind : 'note';
    const msg = this.post(run, { from: info.id, to: target.id, kind, text, ...(answers ? { replyTo: answers.id } : {}) });
    // Work that moves between two sub-agents: the agent that divided it needs to know.
    if (kind === 'task' && rel === 'sibling') this.notifyParent(run, info, `sub-agent ${info.id} handed work to sub-agent ${target.id}: ${oneLine(text, 300)}`);
    return kind === 'question' ? this.waitAnswer(run, info, msg, call) : JSON.stringify({ message_id: msg.id, status: 'sent' });
  }

  /** Whether a provider's CLI can go on in an earlier conversation. */
  private resumes(provider: string): boolean {
    const spec = this.d.registry.get(provider);
    return !!spec?.run.resume && spec.capabilities?.resume !== false;
  }

  /**
   * A question to a role that is not working now (the planner, a reviewer): a short read-only turn of that role's model
   * answers from the plan, its latest review and the code. The next question of the same agent goes into that same short
   * conversation, alone. The role's own conversation is left as it is (long, and its cache has gone cold).
   */
  private async askRole(run: WorkflowRun, info: AgentRunInfo, who: ReturnType<typeof askable>[number], question: string, isTask: boolean, call: ToolCall): Promise<string> {
    const name = roleName(who.role);
    const provider = who.cfg.provider;
    const answered = () => Object.values(run.agents).filter((a) => a.answersAs);
    const mine = () => answered().filter((a) => a.answersAs === who.role && a.parentId === info.id);
    const refuse = () => {
      if (!['running', 'queued', 'paused'].includes(info.status) || !this.aborts.has(run.id) || this.aborted(run)) throw new Error('This agent turn has ended.');
      const busy = mine().find((a) => !a.endedAt);
      if (busy) throw new Error(`The ${name} is still answering your ${run.messages?.find((m) => m.to === busy.id)?.id}: wait for that first.`);
      if (answered().length >= ANSWERS_PER_RUN) throw new Error(`${ANSWERS_PER_RUN} questions to the planner and the reviewers were answered in this workflow, the limit. Decide yourself, and say in your summary what you assumed.`);
    };
    if (isTask) throw new Error(`The ${name} only answers questions. Hand work out with spawn_subagent, or do it yourself.`);
    refuse();
    const hit = await this.capHit(provider);
    if (hit) throw new Error(`The ${name} cannot answer now: ${this.capText(provider, hit)}. Decide yourself, and say in your summary what you assumed.`);
    if ((run.config.permission ?? 'auto') === 'ask') {
      const d = await this.requestApproval(run, info, 'ask_role', { to: `${roleLabel(who.role)} (${this.providerName(provider)})`, question }, call);
      if (!d.allow) throw new Error(d.message ?? 'The user did not allow this question.');
    }
    // Another call may have asked meanwhile, or the user stopped it.
    refuse();
    const def = this.d.registry.defaults(provider);
    // That conversation holds the plan as it was then: an updated plan starts a new one.
    const planned = Math.max(0, ...Object.values(run.agents).filter((a) => a.role === 'planner').map((a) => a.endedAt ?? 0));
    const last = mine().filter((a) => a.status === 'completed' && a.sessionId && a.provider === provider && (a.startedAt ?? 0) >= planned).pop();
    const resume = last && this.resumes(provider) ? last.sessionId : undefined;
    const child = this.newAgent(run, {
      // The advisor's rights: it reads and answers, it submits nothing.
      role: 'advisor',
      answersAs: who.role,
      provider,
      model: who.cfg.model || def.model,
      modelDefault: !who.cfg.model || undefined,
      effort: who.cfg.effort || def.effort,
      parentId: info.id,
      depth: info.depth + 1,
      stage: info.stage,
      round: info.round,
      task: question.slice(0, 400),
      brief: question,
    });
    const q = this.post(run, { from: info.id, to: child.id, kind: 'question', text: question }, true);
    this.log(run, L(`${this.label(info)} 問 ${this.label(child)}：${oneLine(question, 200)}`, `${this.label(info)} asked ${this.label(child)}: ${oneLine(question, 200)}`));
    const said = (after = 0) => (run.userMessages ?? []).filter((m) => m.ts > after).map((m) => oneLine(m.text, 1500));
    const stage = who.role === 'code_reviewer' ? run.stages.implement : run.stages.plan;
    const full = P.answerPrompt(run.config, {
      role: who.role,
      asker: info.role,
      question,
      plan: run.plan,
      review: who.role === 'planner' ? undefined : [...stage.rounds].reverse().find((r) => r.review)?.review,
      userSaid: said(),
      earlier: sharingOf(run) === 'summary' ? undefined : Object.values(run.agents).filter((a) => a.role === who.role && !a.parentId).pop()?.id,
    });
    const done = this.invokePausable(run, child, resume ? P.answerMorePrompt(info.role, question, said(last!.startedAt)) : full, 'readonly', resume)
      // The CLI no longer has that conversation: a new one.
      .then((res) => (resume && sessionGone(res.error) ? this.invokePausable(run, child, full, 'readonly', undefined, res.lastSeq) : res))
      .then((res) => {
        const text = res.finalText.trim();
        // Stopped with the agent that asked (it went on without the answer and handed in): nothing failed.
        const gone = this.aborted(run) || this.stoppedByUser.has(child.id) || !['running', 'queued', 'paused'].includes(info.status);
        child.status = !res.error && text ? 'completed' : gone ? 'cancelled' : 'failed';
        child.error = whyNothing(res);
        if (child.status === 'completed') this.post(run, { from: child.id, to: info.id, kind: 'note', replyTo: q.id, text: text.length > MESSAGE_CHARS ? `${text.slice(0, MESSAGE_CHARS)}… (cut; all of it: read_context {agent_id: "${child.id}"})` : text });
      })
      .catch((e) => {
        child.status = 'failed';
        child.error = String(e?.message ?? e);
      })
      .finally(() => {
        if (child.status === 'running') child.status = 'cancelled';
        child.endedAt = now();
        child.activity = undefined;
        this.closeMail(run, child);
        this.touch(run);
      });
    this.agentDone.set(child.id, done);
    return this.waitAnswer(run, info, q, call);
  }

  /**
   * Wait for the answer to a question, as long as the agent's CLI lets the call run (waitMs, from its start); the answer
   * itself comes as mail, with this result (callTool).
   */
  private async waitAnswer(run: WorkflowRun, info: AgentRunInfo, q: AgentMessage, call: ToolCall): Promise<string> {
    const target = run.agents[q.to];
    const answer = () => run.messages?.find((m) => m.replyTo === q.id);
    if (!answer() && !target.endedAt) {
      info.waiting = target.title ? L(`等「${target.title}」回覆`, `Waiting for "${target.title}" to answer`) : L(`等 ${this.label(target)} 回覆`, `Waiting for ${this.label(target)} to answer`);
      this.touch(run);
      try {
        await this.waitOrMail(run, info, Math.max(0, this.waitMs(info) - (now() - call.since)), call, { ready: () => !!answer() || !!target.endedAt });
      } finally {
        info.waiting = undefined;
        this.touch(run);
      }
    }
    const a = answer();
    if (a) return JSON.stringify({ message_id: q.id, status: 'answered', ...(a.readAt ? { answer: a.text } : {}) });
    if (target.endedAt) return JSON.stringify({ message_id: q.id, status: 'no_answer', hint: 'It ended without answering.' });
    const more = toolsForRole(info.role, false).some((t) => t.name === 'wait_for') ? `wait_for {"wait_id": "${q.id}"} waits longer; ` : '';
    return JSON.stringify({ message_id: q.id, status: 'waiting', hint: `No answer yet. ${more}it also comes with any later tool result, so go on with what does not depend on it.` });
  }

  /**
   * An agent ended: whoever still waits for its answer, or sent it something it never dealt with, is told. What it still
   * asked the user to allow is withdrawn; an external action stays until the workflow ends (another agent may ask for it).
   */
  private closeMail(run: WorkflowRun, info: AgentRunInfo) {
    for (const a of (run.approvals ?? []).filter((x) => x.agentId === info.id)) {
      for (const c of [...(this.asked.get(a.id)?.calls ?? [])]) c.end({ allow: false, message: 'This agent turn has ended.', gone: true });
      if (a.external) a.abandoned = true;
      else this.removeCard(run, a.id);
      this.touch(run);
    }
    const unread = this.mail.get(info.id) ?? [];
    this.mail.delete(info.id);
    for (const m of run.messages ?? []) {
      if (m.to !== info.id || !['running', 'queued', 'paused'].includes(run.agents[m.from]?.status)) continue;
      const open = m.kind === 'question' && !run.messages!.some((x) => x.replyTo === m.id);
      if (open || unread.includes(m)) this.notify(m.from, `${describe(run.agents[m.from], info)}: ended ${open ? `without answering your ${m.id}` : `without dealing with your ${m.id}`} ("${oneLine(m.text, 160)}")${info.error ? `: ${oneLine(info.error, 200)}` : ''}`);
    }
  }

  /**
   * Mail for an agent whose turn ended: one turn in its own conversation with only that. What it replies there answers a
   * question it did not answer with a message. When the turn fails, what it did not answer goes back into its mailbox.
   */
  private async readMail(run: WorkflowRun, info: AgentRunInfo, mode: 'write' | 'readonly', prev: RunAgentResult, task: string): Promise<RunAgentResult> {
    const mail = this.mail.get(info.id) ?? [];
    const open = () => mail.filter((m) => !run.messages!.some((x) => x.replyTo === m.id));
    const said = this.takeSaid(run, info);
    const since = now();
    const prompt = P.lateMailPrompt([this.takeMail(run, info), said && this.userSays(run, info, said).trim()].filter(Boolean).join('\n\n'), this.waitedJobs(run, info).map((p) => `PID ${p.pid} (${p.purpose})`));
    const res = await this.invokePausable(run, info, prompt, mode, prev.sessionId, prev.lastSeq, { goesOn: true, fresh: `${task}\n\nDONE SO FAR, as another agent reported it:\n${prev.finalText}\n\n${prompt}` });
    const text = res.finalText.trim();
    if (res.error) {
      // (Not read: it comes with its next turn.)
      if (said && !res.answered) this.tellAgain(run, info, said);
      for (const m of open()) m.readAt = undefined;
      this.mail.set(info.id, [...open(), ...(this.mail.get(info.id) ?? [])]);
    } else if (text) for (const q of open()) if (q.kind === 'question') this.post(run, { from: info.id, to: q.from, kind: 'note', replyTo: q.id, text: text.slice(0, MESSAGE_CHARS) });
    if (said) this.autoReply(run, info, since);
    return res;
  }

  private async waitSubagent(run: WorkflowRun, info: AgentRunInfo, args: Record<string, unknown>, call: ToolCall): Promise<string> {
    const id = String(args.subagent_id ?? '');
    const child = run.agents[id];
    // Also used to collect advice that took longer than ask_advisor waits.
    if (!child || (child.role !== 'subagent' && child.role !== 'advisor')) throw new Error(`Unknown subagent_id ${id}`);
    const timeout = Math.min(Math.max(Number(args.timeout_sec) * 1000 || this.waitMs(info), 1000), this.waitMs(info, 5));
    // (Paused: it asked the user something, or the user decides about its quota. It goes on after that.)
    const ended = () => !['running', 'queued', 'paused'].includes(child.status);
    if (!ended() || child.resetsAt) await this.waitOrMail(run, info, timeout, call, { done: this.agentDone.get(id) });
    // It waits for a quota reset, or for the user, who may be away all night: this agent's turn ends too, instead of asking again every few minutes until then.
    const held = child.resetsAt ? `It waits for a quota reset at ${new Date(child.resetsAt).toISOString()}.` : this.asking.has(id) ? 'It waits for the user.' : undefined;
    if (held && !this.hasNews(info) && !call.gone.aborted && this.resumes(info.provider)) {
      this.heldForChild.set(info.id, id);
      this.pausedAgents.add(info.id);
      const turn = this.agentAborts.get(info.id);
      setTimeout(() => turn?.abort(), 400);
      return JSON.stringify({ subagent_id: id, status: 'waiting', hint: `${held} Stop here and end your turn now: Aivenue continues you when it goes on.` });
    }
    const finished = ended() && !held;
    return JSON.stringify({
      subagent_id: id,
      provider: child.provider,
      status: child.status,
      ...(finished ? { ...this.subagentResult(run, child, Number(args.page) || 1), error: child.error } : { activity: child.activity, hint: held ? `${held} Call wait_subagent again later.` : 'Still running; call wait_subagent again.' }),
      ...(child.status === 'failed' ? { failure: child.failure?.kind, next: 'Decide: retry it (spawn_subagent again), adjust the task, or replace it with another provider (list_providers).' } : {}),
      files_changed: child.stats.filesChanged,
      // Every edit of these failed: they may or may not have changed.
      ...(child.stats.filesMaybeChanged?.length ? { files_possibly_changed: child.stats.filesMaybeChanged } : {}),
      ...(finished ? this.factRoundNote(run, child) : {}),
    });
  }

  /**
   * A finished sub-agent's result as its parent gets it: the sub-agent's own account (a page of it when long, with the
   * call for the next page), kept apart from the checks Aivenue saw this sub-agent run — so "it ended" is never read
   * as "its checks passed" (docs/next-task-skills-integration.md, multi-agent-patterns).
   */
  private subagentResult(run: WorkflowRun, child: AgentRunInfo, page: number) {
    const text = child.finalText ?? '';
    const pages = Math.max(1, Math.ceil(text.length / SUBAGENT_RESULT_PAGE));
    const p = Math.min(Math.max(1, Math.floor(page)), pages);
    const from = (p - 1) * SUBAGENT_RESULT_PAGE;
    const part = text.slice(from, from + SUBAGENT_RESULT_PAGE);
    // Its own tool records only; a file changed after a check (by anyone) still marks it to be re-verified.
    const seen = checkRecords(collectActivity(run, (aid) => this.events(run.id, aid), { onlyIds: new Set([child.id]) }));
    const checks = seen.map((c) => ({ command: c.command, outcome: c.outcome, ...(c.outdated ? { outdated: true } : c.maybeOutdated ? { maybe_outdated: true } : {}) }));
    const bad = seen.filter((c) => c.outcome === 'failed' || c.outcome === 'output_failure').length;
    const unread = seen.filter((c) => c.outcome === 'in_longer_command' || c.outcome === 'may_not_run').length;
    const stale = seen.filter((c) => c.outdated || c.maybeOutdated).length;
    const note = !checks.length
      ? 'Aivenue saw this sub-agent run no check (tests, build, type check, linter): "completed" only means it ended; nothing it says passed was seen to pass.'
      : [
          bad ? `${bad} of ${checks.length} check(s) Aivenue saw did not pass` : unread === checks.length ? 'every check seen ran within a longer command: its own result is in that output' : 'the checks Aivenue saw ended without a failure',
          unread && unread < checks.length ? `${unread} ran within a longer command (read the output)` : '',
          stale ? `${stale} ran before a later file change (re-verify)` : '',
        ]
          .filter(Boolean)
          .join('; ') + '.';
    return {
      result: part,
      result_is: "the sub-agent's own account (what it says it did); checks_seen is what Aivenue saw it run",
      ...(pages > 1 ? { result_truncated: { page: p, pages, shown: `${from + 1}-${from + part.length}`, total: text.length, ...(p < pages ? { next: `wait_subagent {subagent_id: "${child.id}", page: ${p + 1}}` } : {}) } } : {}),
      checks_seen: checks,
      checks_note: note,
    };
  }

  // ---------- context: size, compaction ----------

  /** Re-estimate the shared context (what read_context {} returns), the pie's numerator. */
  private refreshShared(run: WorkflowRun) {
    run.sharedTokens = sharingOf(run) === 'summary' ? 0 : estimateTokens(overview(run, (aid) => this.events(run.id, aid)));
  }

  /** Over the auto-compaction threshold: compact before the next agent reads the shared context. */
  private async maybeAutoCompact(run: WorkflowRun) {
    if (sharingOf(run) === 'summary') return;
    const cfg = run.config.context ?? {};
    this.refreshShared(run);
    const size = run.sharedTokens ?? 0;
    if (size < (cfg.capacity ?? DEFAULT_CAPACITY) * (cfg.compactAt ?? 0.8)) return;
    // The last try did not shrink it: wait until there is clearly more to condense.
    const noGain = this.noGainAt.get(run.id);
    if (noGain && size < noGain * 1.2) return;
    await this.compactShared(run, 'auto').catch((e) => {
      this.log(run, L(`共用上下文自動壓縮失敗：${(e as Error).message}`, `Automatic compaction of the shared context failed: ${(e as Error).message}`), 'warn', true);
      this.askOtherCompactor(run, e, 'shared');
    });
  }

  /** Who condenses: the user's pick, else a mid-priced model of a signed-in CLI. */
  private compactorFor(run: WorkflowRun): { provider: string; model?: string; effort?: string } | undefined {
    const ready = new Set(this.d.registry.list().filter((p) => p.installed && p.auth.state === 'logged_in').map((p) => p.spec.id));
    const pick = run.config.context?.compactor;
    if (pick?.provider && ready.has(pick.provider)) return pick;
    for (const c of AUTO_COMPACTORS) if (ready.has(c.provider)) return c;
    const any = [...ready][0];
    return any ? { provider: any } : undefined;
  }

  private compactorLabel(c: { provider: string; model?: string }) {
    return `${this.providerName(c.provider)}${c.model ? ` · ${c.model}` : ''}`;
  }

  /** Run the compactor (no tools, nothing but the prompt) and return its text. */
  private async runCompactor(run: WorkflowRun, who: { provider: string; model?: string; effort?: string }, prompt: string, task: string): Promise<string> {
    const def = this.d.registry.defaults(who.provider);
    const info = this.newAgent(run, { role: 'compactor', provider: who.provider, model: who.model || def.model, modelDefault: !who.model || undefined, effort: who.effort || def.effort, depth: 0, task });
    let res: RunAgentResult;
    try {
      res = await this.invoke(run, info, prompt, 'readonly');
    } catch (e) {
      // Never left showing as running.
      info.status = 'failed';
      info.error = (e as Error).message;
      info.endedAt = now();
      info.activity = undefined;
      this.touch(run);
      throw e;
    }
    // Any error fails it, text or not: a CLI out of quota answers with the error as its text ("You've hit your limit"),
    // which would otherwise become the summary and replace the conversation it was meant to condense.
    info.status = res.error || !res.finalText.trim() ? 'failed' : 'completed';
    info.error = whyNothing(res);
    info.endedAt = now();
    info.activity = undefined;
    this.touch(run);
    if (res.error || !res.finalText.trim()) throw new CompactorError(whyNothing(res) ?? L('壓縮者沒有回覆內容', 'The compactor returned nothing'), who);
    return res.finalText.trim();
  }

  /** Facts kept verbatim outside the shared memory (structured data): orientation for the compactor. */
  /** How many characters of the user's earlier messages go into each prompt. */
  private userWordsBudget(run: WorkflowRun): number {
    return run.config.context?.userWordsChars ?? USER_WORDS_CHARS;
  }

  /**
   * What every prompt carries word for word, for the compactor not to repeat: only what the prompts really contain —
   * the whole goal, and those of the user's earlier messages that fit (the others are not claimed as kept).
   */
  private keptVerbatim(run: WorkflowRun): string {
    const earlier = earlierUserWordsBlock(run, this.userWordsBudget(run));
    const parts = [`Goal (in every prompt, whole): ${run.config.goal}`];
    if (earlier.shown.length) parts.push(`The user's earlier messages in every prompt, whole: ${earlier.shown.join(', ')}`);
    if (earlier.omitted.length) parts.push(`NOT in the prompts (too long to fit): the user's earlier messages ${earlier.omitted.map((w) => w.id).join(', ')} — keep their constraints as entries`);
    if (run.plan) parts.push(`Plan: ${run.plan.summary}\n${run.plan.steps.map((s) => `${s.id}. ${s.title}`).join('\n')}`);
    for (const key of ['plan', 'implement'] as StageKey[]) {
      const last = [...run.stages[key].rounds].reverse().find((r) => r.review);
      if (last?.review?.verdict === 'revise') parts.push(`Open ${key} review issues:\n${last.review.issues.map((i) => `${i.id} ${i.title}`).join('\n')}`);
      for (const r of run.stages[key].rounds) if (r.userFeedback) parts.push(`User feedback: ${r.userFeedback}`);
    }
    return parts.join('\n\n');
  }

  /** What a summary must still mention: file paths and review issue ids found in the material. */
  private mustKeep(run: WorkflowRun, material: string): string[] {
    // Paths with a known file extension only ("require/module.exports" is not a file).
    const paths = material.match(/(?:[A-Za-z]:)?(?:[\w.-]+[\\/])*[\w-][\w.-]*\.(?:tsx?|jsx?|mjs|cjs|json|md|py|go|rs|java|kt|cs|cpp|h|css|scss|html|vue|svelte|ya?ml|toml|ini|sh|ps1|bat|sql|txt|csv|lock)\b/g) ?? [];
    const ids = Object.values(run.stages).flatMap((s) => s.rounds.flatMap((r) => r.review?.issues.map((i) => i.id) ?? []));
    const issueIds = ids.filter((id) => new RegExp(`\\b${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(material));
    return [...new Set([...paths, ...issueIds])].slice(0, 60);
  }

  /** Runs organizing a conversation's shared notes (one at a time). */
  private organizing = new Map<string, Promise<void>>();

  /** Enough new notes since the last time: organize them into the knowledge document, in the background. */
  private maybeOrganize(run: WorkflowRun) {
    const every = run.config.context?.organizeEvery ?? ORGANIZE_EVERY;
    if (!every || sharingOf(run) === 'summary' || this.organizing.has(run.id)) return;
    const fresh = (run.notes ?? []).filter((n) => n.ts > (run.knowledge?.upto ?? 0));
    if (fresh.length < every) return;
    this.organizeNow(run);
  }

  /** Organize the shared notes now (also from the user). */
  organizeNow(run: WorkflowRun): Promise<void> {
    const busy = this.organizing.get(run.id);
    if (busy) return busy;
    const p = this.organize(run)
      .catch((e) => {
        this.log(run, L(`整理共用知識失敗：${(e as Error).message}`, `Organizing the shared knowledge failed: ${(e as Error).message}`), 'warn', true);
        this.askOtherCompactor(run, e, 'organize');
      })
      .finally(() => {
        this.organizing.delete(run.id);
        this.touch(run);
      });
    this.organizing.set(run.id, p);
    return p;
  }

  /**
   * The librarian: the compactor model merges the new notes into the knowledge document by subject, each line with
   * its sources. Every new note must be cited; the ones it leaves out are kept word for word. The notes stay as they are.
   */
  private async organize(run: WorkflowRun) {
    const fresh = (run.notes ?? []).filter((n) => n.ts > (run.knowledge?.upto ?? 0));
    if (!fresh.length) return;
    const who = this.compactorFor(run);
    if (!who) throw new Error(L('沒有已登入的 CLI 可以整理', 'No signed-in CLI can organize it'));
    const label = this.compactorLabel(who);
    const list = fresh.map((n) => `[n:${n.id}] (${n.kind ?? 'inference'}, ${run.agents[n.agentId] ? agentLabel(run.agents[n.agentId]) : n.by ?? n.agentId}) ${n.text}`).join('\n\n');
    const doc = await this.runCompactor(run, who, P.librarianPrompt(run.config.goal, run.knowledge?.doc, list), L(`整理 ${fresh.length} 則共用筆記`, `Organize ${fresh.length} shared notes`));
    const missing = fresh.filter((n) => !doc.includes(`n:${n.id}`));
    const final = missing.length ? `${doc.trim()}\n\n## Not sorted yet\n${missing.map((n) => `- ${n.text.replace(/\n/g, ' ')} [n:${n.id}]`).join('\n')}` : doc.trim();
    run.knowledge = { doc: final, upto: Math.max(...fresh.map((n) => n.ts)), updatedAt: now(), by: label, notes: (run.knowledge?.notes ?? 0) + fresh.length };
    this.refreshShared(run);
    const sections = (final.match(/^## /gm) ?? []).length;
    this.log(
      run,
      L(
        `已整理共用知識：${fresh.length} 則新筆記整理成 ${sections} 個主題（${label}）${missing.length ? `，${missing.length} 則沒被整理進去的逐字保留` : ''}。原本的筆記不變，agent 可用 read_context {topic: "knowledge"} 讀取。`,
        `Shared knowledge organized: ${fresh.length} new notes into ${sections} subjects (${label})${missing.length ? `; ${missing.length} it left out were kept word for word` : ''}. The notes stay as they are; agents read it with read_context {topic: "knowledge"}.`,
      ),
      'info',
      true,
    );
  }

  /** Organize the shared notes now, from the user (resolves when done). */
  async organizeSharedNow(id: string): Promise<void> {
    const run = this.runs.get(id);
    if (!run) throw new Error(L('找不到工作流', 'Workflow not found'));
    if (!(run.notes ?? []).some((n) => n.ts > (run.knowledge?.upto ?? 0))) throw new Error(L('沒有新的共用筆記需要整理', 'There are no new shared notes to organize'));
    await this.organizeNow(run);
  }

  /** Compact the shared context now (one at a time per conversation). */
  compactSharedNow(id: string): void {
    const run = this.runs.get(id);
    if (!run) throw new Error(L('找不到工作流', 'Workflow not found'));
    if (sharingOf(run) === 'summary') throw new Error(L('這段對話的共用上下文是「只交摘要」，沒有需要壓縮的內容', 'This conversation shares summaries only; there is nothing to compact'));
    void this.compactShared(run, 'manual').catch((e) => {
      this.log(run, L(`壓縮共用上下文失敗：${(e as Error).message}`, `Compacting the shared context failed: ${(e as Error).message}`), 'warn', true);
      this.askOtherCompactor(run, e, 'shared');
    });
  }

  private compactShared(run: WorkflowRun, reason: 'auto' | 'manual'): Promise<void> {
    const busy = this.compactingShared.get(run.id);
    if (busy) return busy;
    const p = this.doCompactShared(run, reason).finally(() => {
      this.compactingShared.delete(run.id);
      if (run.compacting?.target === 'shared') run.compacting = undefined;
      this.touch(run);
    });
    this.compactingShared.set(run.id, p);
    return p;
  }

  /**
   * Shared memory as numbered entries (memoryEntries.ts): the compactor proposes operations on them from a batch of
   * new notes and agent results; Aivenue checks and applies what holds. The batch is what came after the last one plus
   * what it left pending; what this one does not process stays pending. Nothing changes — memory or progress — when
   * the reply cannot be used. A valid result is kept even when longer than before: correctness is not judged by size.
   */
  private async doCompactShared(run: WorkflowRun, reason: 'auto' | 'manual') {
    const upto = now();
    const m = run.memory;
    const prev = m?.upto ?? 0;
    // The batch, with each item's evidence judged by where it really comes from (memoryBatch.ts).
    const { batch, entries, legacy, fresh, lastEdit } = memoryBatch(run, (id) => this.events(run.id, id), upto);
    if (!batch.some((b) => b.ref !== 'legacy')) {
      if (reason === 'manual') throw new Error(L('上次壓縮後還沒有新的內容可以壓縮', 'Nothing new to compact since the last compaction'));
      return;
    }
    // Pending items alone do not start an automatic run (that would retry the same batch on every refresh).
    if (reason === 'auto' && !fresh) return;
    const material = batch.map((b) => `[${b.ref}] (${b.missing ? 'CANNOT BE READ: do not cite it' : b.strength === 'user' ? "the user's own words" : b.strength === 'strong' ? 'observed by Aivenue' : "an agent's account, not verified"}) ${b.text}`).join('\n');
    // A summary of very little is not shorter than the original.
    const size = estimateTokens(material);
    if (size < MIN_COMPACT_TOKENS) {
      if (reason === 'manual') throw new Error(L(`目前可以壓縮的內容只有約 ${fmtK(size)} token，壓縮也不會變小`, `Only about ${fmtK(size)} tokens could be compacted; a summary would not be smaller`));
      return;
    }
    const who = this.compactorFor(run);
    if (!who) throw new Error(L('沒有已登入的 CLI 可以壓縮', 'No signed-in CLI can compact'));
    const label = this.compactorLabel(who);
    this.refreshShared(run);
    const before = run.sharedTokens ?? 0;
    run.compacting = { target: 'shared', by: label, startedAt: now() };
    this.log(run, L(`${reason === 'auto' ? '共用上下文快滿了，' : ''}正在由 ${label} 壓縮共用上下文…`, `${reason === 'auto' ? 'The shared context is nearly full; ' : ''}${label} is compacting it…`), 'info', true);
    this.touch(run);
    const kept = this.keptVerbatim(run);
    const budget = run.config.context?.memoryTokens ?? MEMORY_TOKENS;
    const task = L('更新共用上下文', 'Update the shared context');
    const listing = entries
      .filter((e) => e.status === 'active')
      .map((e) => `- ${e.id} v${e.version} [${e.section}] ${e.text} (sources: ${e.sources.join(', ')})${e.conflicts?.length ? ` [${e.conflicts.length} conflict(s) recorded]` : ''}`)
      .join('\n');
    let reply = await this.runCompactor(run, who, P.compactEntriesPrompt(listing, material, kept, budget), task);
    let ops = parseMemoryOps(reply);
    if (!ops) {
      reply = await this.runCompactor(run, who, P.compactEntriesPrompt(listing, material, kept, budget, 'it was not a JSON object with "ops"'), task);
      ops = parseMemoryOps(reply);
    }
    // Unusable twice: nothing is applied, and the batch stays where it was for the next compaction.
    if (!ops) {
      // An automatic run waits until there is clearly more before trying again.
      this.noGainAt.set(run.id, before);
      this.log(run, L(`${label} 的回覆無法解析成條目操作：共用上下文與處理進度維持原狀，這批內容留到下一次`, `${label}'s reply could not be read as entry operations: the shared context and its progress stay as they were; this batch waits for the next compaction`), 'warn', true);
      return;
    }
    const cycle = (m?.cycle ?? 0) + 1;
    const nextId = m?.nextId ?? (legacy ? 1 : entries.length + 1);
    const applied = applyMemoryOps(entries, ops, batch, { cycle, nextId });
    // Explicit references in the new texts that the batch and the earlier entries do not hold.
    const newTexts = applied.accepted.map((x) => applied.entries.find((e) => e.id === x.id)?.text ?? '').join('\n');
    const notFound = notFoundInSource(newTexts, [material, kept, entries.map((e) => e.text).join('\n')]);
    const known = new Set(Object.values(run.stages).flatMap((s) => s.rounds.flatMap((r) => r.review?.issues.map((i) => i.id) ?? [])));
    const open = new Set((['plan', 'implement'] as const).flatMap((k) => [...(run.stages[k]?.rounds ?? [])].reverse().find((r) => r.review)?.review).filter((r) => r?.verdict === 'revise').flatMap((r) => r!.issues.map((i) => i.id)));
    const shown = renderMemory(applied.entries, budget, { tokens: estimateTokens, lastEdit, knownIssueIds: known, openIssueIds: open });
    const iso = (t: number) => `${new Date(t).toISOString().slice(0, 16)}Z`;
    const summary = [shown.text, notFound.length ? notFoundBlock(notFound, `this batch (notes and agent results ${prev ? `after ${iso(prev)}` : 'from the start'} up to ${iso(upto)}, and pending ones), the earlier entries and what is kept verbatim`) : ''].filter(Boolean).join('\n\n');
    run.memory = { summary, upto, updatedAt: now(), by: label, before, entries: applied.entries, cycle, nextId: applied.nextId, pending: applied.pending.filter((r) => r !== 'legacy').map((r) => batch.find((b) => b.ref === r)!).filter(Boolean), lastEdit };
    this.refreshShared(run);
    run.memory.after = run.sharedTokens;
    // Kept even when not smaller (a valid update may add); an automatic run then waits for clearly more.
    if ((run.sharedTokens ?? 0) >= before) this.noGainAt.set(run.id, run.sharedTokens ?? before);
    const count = (op: string) => applied.accepted.filter((x) => x.op.op === op).length;
    this.log(
      run,
      L(
        `已更新共用上下文（第 ${cycle} 次，${label}）：新增 ${count('add')}、更新 ${count('update')}、取代 ${count('supersede')}、撤銷 ${count('retract')}、合併 ${count('merge')}；衝突 ${applied.conflicted.length + count('conflict')}、拒絕 ${applied.rejected.length}；${applied.pending.length} 項留到下一次。約 ${fmtK(before)} 壓到 ${fmtK(run.sharedTokens ?? 0)}，原文仍可用 read_context 讀取。`,
        `Shared context updated (cycle ${cycle}, ${label}): ${count('add')} added, ${count('update')} updated, ${count('supersede')} replaced, ${count('retract')} retracted, ${count('merge')} merged; ${applied.conflicted.length + count('conflict')} conflict(s), ${applied.rejected.length} rejected; ${applied.pending.length} item(s) wait for the next one. About ${fmtK(before)}, now ${fmtK(run.sharedTokens ?? 0)}; the originals stay readable with read_context.`,
      ),
      'info',
      true,
    );
    if (applied.rejected.length) this.log(run, L(`共用上下文拒絕的操作：${applied.rejected.map((x) => `${x.op.op}${x.op.id ? ` ${x.op.id}` : ''}（${x.why}）`).join('；')}`, `Shared context operations rejected: ${applied.rejected.map((x) => `${x.op.op}${x.op.id ? ` ${x.op.id}` : ''} (${x.why})`).join('; ')}`), 'warn', true);
    const stated = notFound.filter((x) => x.as === 'stated');
    if (stated.length) this.log(run, L(`共用上下文的新內容提到來源中找不到的 ${stated.map((x) => x.ref).join(', ')}（已標示）`, `The shared context's new entries name ${stated.map((x) => x.ref).join(', ')}, not found in their source (marked)`), 'warn', true);
  }

  /** An agent's conversation passed the ask threshold (80% by default, again at 90%): let the user decide. */
  private checkContextAsk(run: WorkflowRun, info: AgentRunInfo) {
    const sid = info.sessionId;
    const c = info.context;
    if (!sid || !c?.used || !c.window || info.role === 'compactor') return;
    const askAt = run.config.context?.agentAskAt ?? 0.8;
    if (!askAt) return;
    // Up to where its CLI compacted before, when that is below the model's limit: it compacts there by itself.
    const window = this.usableWindow(info.provider, this.requestedModel.get(info.id) ?? info.model, c.window);
    const ratio = c.used / window;
    if (ratio < askAt || (run.contextMuted ?? []).includes(sid)) return;
    const level = ratio >= 0.9 && askAt < 0.9 ? 0.9 : askAt;
    if (((run.contextAsked ??= {})[sid] ?? 0) >= level) return;
    run.contextAsked[sid] = level;
    run.contextAsk = { agentId: info.id, used: c.used, window, level };
    this.log(run, L(`${this.label(info)} 的對話已用 ${Math.round(ratio * 100)}%（${fmtK(c.used)} / ${fmtK(window)}）`, `${this.label(info)}'s conversation is ${Math.round(ratio * 100)}% full (${fmtK(c.used)} / ${fmtK(window)})`), 'warn', true);
    this.touch(run);
  }

  /** The user's answer to the ask: compact now, later (asked again at 90%), or never for this conversation. */
  answerContextAsk(id: string, action: 'compact' | 'later' | 'mute'): void {
    const run = this.runs.get(id);
    if (!run?.contextAsk) return;
    const agentId = run.contextAsk.agentId;
    const sid = run.agents[agentId]?.sessionId;
    run.contextAsk = undefined;
    if (action === 'mute' && sid) (run.contextMuted ??= []).push(sid);
    if (action === 'compact') this.compactAgentNow(id, agentId);
    this.touch(run);
  }

  /**
   * The compactor model failed (out of quota, signed out…): ask the user whether another CLI should do it. Nothing was
   * replaced, so the conversation or shared context stays as it was until then.
   */
  private askOtherCompactor(run: WorkflowRun, e: unknown, job: 'agent' | 'shared' | 'organize', agentId?: string) {
    if (!(e instanceof CompactorError) || run.status === 'cancelled' || /^(已取消|已停止|Cancelled|Stopped)$/.test(e.message)) return;
    run.compactFailed = { job, agentId, provider: e.who.provider, by: this.compactorLabel(e.who), error: e.message, at: now() };
    this.touch(run);
  }

  /** The user's answer: hand the compaction to this CLI (also for later ones in this run), or leave it. */
  answerCompactFailed(id: string, pick?: { provider: string; model?: string; effort?: string }): void {
    const run = this.runs.get(id);
    const ask = run?.compactFailed;
    if (!run || !ask) return;
    run.compactFailed = undefined;
    this.touch(run);
    if (!pick?.provider) return;
    run.config.context = { ...run.config.context, compactor: pick };
    this.log(run, L(`改由 ${this.compactorLabel(pick)} 處理壓縮`, `Compaction now handled by ${this.compactorLabel(pick)}`), 'info', true);
    if (ask.job === 'agent' && ask.agentId) this.compactAgentNow(id, ask.agentId);
    else if (ask.job === 'organize') void this.organizeNow(run);
    else this.compactSharedNow(id);
  }

  /** Compact one agent's own conversation: right away, or before its next turn when it is working right now. */
  compactAgentNow(id: string, agentId: string): void {
    const run = this.runs.get(id);
    const info = run?.agents[agentId];
    if (!run || !info?.sessionId) throw new Error(L('這個 agent 沒有可以壓縮的對話', 'This agent has no conversation to compact'));
    const sid = info.sessionId;
    if (this.agentCompactions.has(sid)) return;
    if (Object.values(run.agents).some((a) => a.sessionId === sid && a.status === 'running')) {
      this.queuedAgentCompact.set(sid, agentId);
      this.log(run, L(`${this.label(info)} 正在工作，這一輪結束後再壓縮它的對話`, `${this.label(info)} is working; its conversation is compacted after this turn`), 'info', true);
      return;
    }
    this.startAgentCompaction(run, info);
  }

  private startAgentCompaction(run: WorkflowRun, info: AgentRunInfo): Promise<void> {
    const sid = info.sessionId!;
    const p = this.doCompactAgent(run, info)
      .catch((e) => {
        this.log(run, L(`壓縮 ${this.label(info)} 的對話失敗：${(e as Error).message}`, `Compacting ${this.label(info)}'s conversation failed: ${(e as Error).message}`), 'warn', true);
        this.askOtherCompactor(run, e, 'agent', info.id);
      })
      .finally(() => {
        this.agentCompactions.delete(sid);
        if (run.compacting?.target === info.id) run.compacting = undefined;
        this.touch(run);
      });
    this.agentCompactions.set(sid, p);
    return p;
  }

  private async doCompactAgent(run: WorkflowRun, info: AgentRunInfo) {
    const sid = info.sessionId!;
    const spec = this.d.registry.get(info.provider);
    if (!spec) throw new Error(L(`未知的供應商：${info.provider}`, `Unknown provider: ${info.provider}`));
    const before = info.context?.used;
    const native = spec.output === 'codex-jsonl' ? 'codex' : spec.output === 'claude-stream' || spec.output === 'agy-stream' ? 'slash' : undefined;
    const who = native ? undefined : this.compactorFor(run);
    run.compacting = { target: info.id, by: native ? this.providerName(info.provider) : who && this.compactorLabel(who), startedAt: now() };
    this.log(run, L(`正在壓縮 ${this.label(info)} 的對話…`, `Compacting ${this.label(info)}'s conversation…`), 'info', true);
    this.touch(run);
    // A kept-alive CLI on this conversation would race the compaction.
    await this.pool.closeSessions([sid]);
    let after: number | undefined;
    if (native === 'codex') {
      await compactCodexThread(spec, sid);
      // Right after compacting Codex reports 0; the real size comes with the next turn.
      const c = codexContext(spec, sid);
      after = c?.used || undefined;
      info.context = { ...info.context, window: c?.window ?? info.context?.window, used: after, compactedAt: now() };
      delete run.wordsSeen?.[sid];
    } else if (native === 'slash') {
      // The CLI's own /compact, sent into its conversation.
      const helper = this.newAgent(run, { role: 'compactor', provider: info.provider, model: this.requestedModel.get(info.id) ?? info.model, depth: 0, task: L(`壓縮 ${this.label(info)} 的對話`, `Compact ${this.label(info)}'s conversation`) });
      const res = await this.invoke(run, helper, '/compact', 'readonly', sid);
      helper.status = res.error ? 'failed' : 'completed';
      helper.error = res.error;
      helper.endedAt = now();
      helper.activity = undefined;
      await this.pool.closeSessions([sid]);
      if (res.error) throw new Error(res.error);
      info.context = { ...info.context, used: undefined, compactedAt: now() };
      this.recapDue.add(sid);
      delete run.wordsSeen?.[sid];
    } else {
      // Not compactable from outside: a hand-off summary, and the next turn starts a fresh conversation from it.
      if (!who) throw new Error(L('沒有已登入的 CLI 可以整理交接摘要', 'No signed-in CLI can write the hand-off summary'));
      const turns = Object.values(run.agents).filter((a) => a.sessionId === sid).sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
      const transcript = turns.map((a) => formatTranscript(this.events(run.id, a.id), { budget: 120000 })).join('\n\n---\n\n');
      // The model writes what only the conversation shows; Aivenue attaches its records and checks the references.
      const task = L(`整理 ${this.label(info)} 的交接摘要`, `Hand-off summary of ${this.label(info)}`);
      const iso = (t?: number) => (t ? `${new Date(t).toISOString().slice(0, 16)}Z` : '?');
      const written = await writeHandoffSummary({
        run,
        info,
        ids: new Set(turns.map((a) => a.id)),
        eventsOf: (id) => this.events(run.id, id),
        transcript,
        label: agentLabel(info),
        compact: (prompt) => this.runCompactor(run, who, prompt, task),
        required: this.mustKeep(run, transcript),
        range: `the transcript of ${turns.length} turn(s) of ${agentLabel(info)} (${iso(turns[0]?.startedAt)} to ${iso(turns.at(-1)?.endedAt ?? now())}), Aivenue's records attached above, the goal and the plan`,
      });
      // Not made within its ceiling: the conversation stays as it was (its session is kept), and the user is told.
      if (!written.ok) throw new Error(L(`交接摘要放不下必要內容，對話維持原狀：${written.reason}`, `The hand-off could not hold what must be kept, so the conversation stays as it was: ${written.reason}`));
      const summary = written.text;
      const stated = written.notFound.filter((x) => x.as === 'stated');
      if (stated.length)
        this.log(run, L(`${this.label(info)} 的交接摘要提到來源中找不到的 ${stated.map((x) => x.ref).join(', ')}（已在摘要後標示）`, `${this.label(info)}'s hand-off summary names ${stated.map((x) => x.ref).join(', ')}, not found in its source (marked after the summary)`), 'warn', true);
      // The slot this conversation fills (its stage's author or reviewer) starts fresh next turn, from the summary.
      const stage = info.stage ? run.stages[info.stage] : undefined;
      const reviewer = info.role === 'plan_reviewer' || info.role === 'code_reviewer';
      if (stage && reviewer) (stage.reviewerSessionId = undefined), (stage.reviewerHandoff = summary);
      else if (stage) (stage.authorSessionId = undefined), (stage.authorHandoff = summary);
      for (const a of turns) a.sessionId = undefined;
      // Every other agent gets it too, as a shared note (written by a model from the transcript: not checked).
      (run.notes ??= []).push({ id: randomUUID().slice(0, 8), agentId: info.id, text: `Hand-off summary of ${agentLabel(info)}, written when its conversation was compacted:\n${summary}`, kind: 'inference', ts: now() });
      this.refreshShared(run);
      after = estimateTokens(summary);
      info.context = { ...info.context, used: after, compactedAt: now() };
    }
    this.log(
      run,
      L(`已壓縮 ${this.label(info)} 的對話${before ? `：約 ${fmtK(before)}${after ? ` 壓到 ${fmtK(after)}` : '，壓縮後的大小下一輪更新'}` : ''}`, `Compacted ${this.label(info)}'s conversation${before ? `: about ${fmtK(before)}${after ? `, now ${fmtK(after)}` : '; the new size shows next turn'}` : ''}`),
      'info',
      true,
    );
  }

  /** The model each OpenCode session used, when none was given (it is not in OpenCode's output). */
  private sessionModels = new Map<string, string>();

  /** Tokens at which each model's CLI compacted its own conversation: what it can really hold (`provider model` → tokens). */
  private compactPoints = new Map<string, number>();
  private compactPointsLoaded = false;
  /** Conversations (session ids) compacted by their CLI: their next prompt gets their own earlier work back. */
  private recapDue = new Set<string>();
  /** Aivenue's notices for an agent, sent with its next Aivenue tool result. */
  private notices = new Map<string, string[]>();
  /** Commands already looked at (agent|tool id), how often each agent ran each one, and when it was last told to use wait_for. */
  private seenCommands = new Set<string>();
  private commandCounts = new Map<string, number>();
  private pollHinted = new Map<string, number>();
  /** Per run: who first ran each command or read each file, and when anything was last edited (for "already done"). */
  private doneBy = new Map<string, { agentId: string; ts: number }>();
  private lastEditAt = new Map<string, number>();

  /** The unresolved review comments per workflow, read once (when the first agent doing the work starts). */
  private reviewRuns = new Map<string, Promise<string>>();

  /**
   * The PR review comments block for a workflow whose request asks to address them (prReviews.ts): empty for every other
   * workflow. Read once with gh (read only) and kept on the run for its records.
   */
  private prReviewsFor(run: WorkflowRun): Promise<string> {
    const want = wantsReviewComments(run.config.goal ?? '');
    if (!want) return Promise.resolve('');
    let p = this.reviewRuns.get(run.id);
    if (!p) {
      const cwd = run.config.cwd;
      const gh: GhRun = this.ghFor(cwd);
      const exists = (rel: string) => fs.existsSync(path.join(cwd, rel));
      p = (run.prReviews ? Promise.resolve(run.prReviews) : this.checkoutHead(cwd).then((checkoutHead) => fetchPrReviews({ gh, pr: want.pr, exists, checkoutHead })))
        .then((d) => {
          run.prReviews = d;
          this.d.store.save(run);
          return prReviewsBlock(d, this.d.ghAddressComments?.());
        })
        .catch((e) => prReviewsBlock({ at: Date.now(), state: 'error', message: String((e as Error)?.message ?? e).slice(0, 300), threads: [], resolved: 0, changesRequested: [] }, this.d.ghAddressComments?.()));
      this.reviewRuns.set(run.id, p);
    }
    return p;
  }

  /** The commit the working folder is at, to tell the agent when it is not the PR's head (undefined outside git). */
  private checkoutHead(cwd: string): Promise<string | undefined> {
    return capture('git', ['rev-parse', 'HEAD'], { cwd, timeoutMs: 10000 })
      .then((r) => (r.code === 0 && /^[0-9a-f]{7,64}$/.test(r.stdout.trim()) ? r.stdout.trim() : undefined))
      .catch(() => undefined);
  }

  /**
   * The gh Aivenue reads CI and review data with: the injected one, else a historical snapshot when AIVENUE_GH_REPLAY
   * names one (ghReplay.ts: the data then says it is a replay, with its own times), else the real gh.
   */
  private ghFor(cwd: string): GhRun {
    const injected = this.d.gh?.(cwd);
    if (injected) return injected;
    const snapshot = process.env.AIVENUE_GH_REPLAY;
    if (snapshot) return replayGh(snapshot);
    return (args) => capture('gh', args, { cwd, timeoutMs: 60000 });
  }

  /** One CI diagnosis per workflow, shared by its agents (gathered when the first of them starts). */
  private ciRuns = new Map<string, Promise<string>>();

  /**
   * The CI diagnosis block for a workflow whose request asks about failing GitHub PR checks (ciDiagnose.ts): empty for
   * every other workflow. Gathered once with gh (read only) and kept on the run for its records.
   */
  private ciDiagnosisFor(run: WorkflowRun): Promise<string> {
    const want = wantsCiDiagnosis(run.config.goal ?? '');
    if (!want) return Promise.resolve('');
    let p = this.ciRuns.get(run.id);
    if (!p) {
      const gh: GhRun = this.ghFor(run.config.cwd);
      p = (run.ci ? Promise.resolve(run.ci) : this.checkoutHead(run.config.cwd).then((checkoutHead) => diagnoseCi({ gh, pr: want.pr, checkoutHead })))
        .then((d) => {
          // The whole logs it read: kept as files of this workflow's records (bounded), never in the run itself.
          if (d.logs) {
            try {
              storeCiLogs(this.d.store.dirOf(run.id), d);
            } catch (e) {
              for (const c of d.checks) if (!c.log && d.logs?.[ciLogKey(c)] !== undefined) c.log = { chars: 0, total: d.logs[ciLogKey(c)].length, obtainedAt: d.at, source: 'GitHub', error: `it could not be kept: ${(e as Error).message}` };
              delete d.logs;
            }
          }
          run.ci = d;
          this.d.store.save(run);
          return ciDiagnosisBlock(d, this.d.ghFixCi?.());
        })
        .catch((e) => ciDiagnosisBlock({ at: Date.now(), state: 'error', message: String((e as Error)?.message ?? e).slice(0, 300), checks: [] }, this.d.ghFixCi?.()));
      this.ciRuns.set(run.id, p);
    }
    return p;
  }
  private dupHinted = new Map<string, number>();

  private notify(agentId: string, text: string) {
    this.notices.set(agentId, [...(this.notices.get(agentId) ?? []), text]);
  }

  /**
   * The part of a model's window it can really use: up to where its CLI compacted before (in any run), when that is
   * below the model's stated limit. A 1M model whose CLI compacts at 170K holds 170K.
   */
  private usableWindow(provider: string, model: string | undefined, window: number): number {
    if (!this.compactPointsLoaded) {
      this.compactPointsLoaded = true;
      for (const r of this.runs.values()) for (const [k, v] of Object.entries(r.compactPoints ?? {})) this.compactPoints.set(k, Math.max(this.compactPoints.get(k) ?? 0, v));
    }
    const point = this.compactPoints.get(`${provider} ${model ?? ''}`);
    return point && point < window ? point : window;
  }

  /** Every turn of one conversation (the agents that ran on this session). */
  private conversationIds(run: WorkflowRun, sessionId: string): Set<string> {
    return new Set(Object.values(run.agents).filter((a) => a.sessionId === sessionId).map((a) => a.id));
  }

  /** What these agents reported as findings or notes. */
  private findingsOf(run: WorkflowRun, ids: Set<string>): string[] {
    return (run.notes ?? []).filter((n) => ids.has(n.agentId)).map((n) => n.text);
  }

  /** Findings in a submission become shared facts for every later agent (each once). */
  private keepFindings(run: WorkflowRun, info: AgentRunInfo, raw: unknown) {
    const list = (Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : []).map((x) => (typeof x === 'string' ? x : JSON.stringify(x)).trim()).filter(Boolean);
    if (!list.length) return;
    const have = new Set((run.notes ?? []).filter((n) => n.agentId === info.id).map((n) => n.text));
    for (const text of list) if (!have.has(text)) (run.notes ??= []).push({ id: randomUUID().slice(0, 8), agentId: info.id, text, kind: 'fact', ts: now() });
    this.refreshShared(run);
    this.touch(run);
  }

  /**
   * The hand-off an agent wrote with its submission: the next agent gets it instead of the agent's conversation, and
   * it is a shared note too (labelled with the agent and its role), so the librarian organizes it and search finds it.
   */
  private keepHandover(run: WorkflowRun, info: AgentRunInfo, raw: unknown) {
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (!text || info.handover?.text === text) return;
    info.handover = { text, ts: now() };
    const note = `HAND-OFF (${info.stage && info.role !== 'subagent' ? `${info.stage} stage, round ${info.round ?? 1}, ` : ''}${roleName(info.role)}): ${text}`;
    const notes = (run.notes ??= []);
    const old = notes.findIndex((n) => n.agentId === info.id && HANDOFF_NOTE.test(n.text));
    if (old >= 0) notes[old] = { ...notes[old], text: note, ts: now() };
    else notes.push({ id: randomUUID().slice(0, 8), agentId: info.id, text: note, kind: 'fact', ts: now() });
    this.refreshShared(run);
    this.touch(run);
  }

  /**
   * The agent's CLI compacted its conversation by itself: remember how much it really holds (for the shared share and
   * the compaction ask), and give it back what it had read and run, so it does not read and run it all again.
   */
  private onSelfCompaction(run: WorkflowRun, info: AgentRunInfo, from: number) {
    const key = `${info.provider} ${this.requestedModel.get(info.id) ?? info.model ?? ''}`;
    const point = Math.max(this.compactPoints.get(key) ?? 0, from);
    this.compactPoints.set(key, point);
    (run.compactPoints ??= {})[key] = point;
    info.selfCompactions = (info.selfCompactions ?? 0) + 1;
    const ids = info.sessionId ? this.conversationIds(run, info.sessionId) : new Set<string>();
    ids.add(info.id);
    if (info.sessionId) this.recapDue.add(info.sessionId);
    // A compacted conversation may have lost the user's earlier words: they are given again next turn.
    if (info.sessionId) delete run.wordsSeen?.[info.sessionId];
    const recap = ownWorkBlock(run, (id) => this.events(run.id, id), ids, this.findingsOf(run, ids), 40000);
    if (recap) this.notify(info.id, recap);
    this.notify(info.id, P.checkpointRequest());
    this.log(
      run,
      L(
        `${this.label(info)} 的 CLI 自己壓縮了對話（約 ${fmtK(from)} tokens）：之後以這個大小作為它實際能用的上限，並把它先前讀過的檔案和跑過的指令交還給它`,
        `${this.label(info)}'s CLI compacted its conversation by itself (about ${fmtK(from)} tokens): that is used as its real limit from now on, and it gets back the files it read and the commands it ran`,
      ),
      'info',
      true,
    );
  }

  /** A finished command: waiting by hand gets a pointer to wait_for, and a job it started in the background is tracked. */
  private watchCommand(run: WorkflowRun, info: AgentRunInfo, e: AgentEvent) {
    const t = e.tool!;
    const seen = `${info.id}|${t.id}`;
    if (this.seenCommands.has(seen)) return;
    this.seenCommands.add(seen);
    const cmd = (t.title || t.input || '').replace(/\s+/g, ' ').trim();
    if (!cmd) return;
    this.noteDuplicate(run, info, t.category === 'read' ? `read ${cmd}` : cmd, e.ts);
    if (t.category === 'read') return;
    // A job started in the background, also when the same line then waits a moment ("… & sleep 10; tail log").
    const launch = backgroundLaunch(cmd, t.output, t.input);
    if (launch) {
      // Where it ran: a relative script is only told apart from one of the same name elsewhere by its full path.
      launch.cwd = launchFolder(launch.command, t.input, run.config.cwd, process.platform, launch.script ?? launch.key);
      const entry = { id: `L${++this.launchSeq}`, cmd: launch.command, ts: e.ts, key: launch.key, pid: launch.pid, script: launch.script, cwd: launch.cwd, ready: undefined as Promise<void> | undefined };
      if (launch.pid) entry.ready = this.jobPid(run, launch.pid).then((pid) => void (launch.pid = entry.pid = pid));
      this.launches.set(info.id, [...(this.launches.get(info.id) ?? []), entry]);
      void Promise.resolve(entry.ready)
        .then(() => this.adoptProcess(run, info, launch))
        .then((pid) => pid && this.launches.set(info.id, (this.launches.get(info.id) ?? []).filter((x) => x !== entry)))
        .catch(() => undefined);
      return;
    }
    const countKey = `${info.id}|${cmd}`;
    const count = (this.commandCounts.get(countKey) ?? 0) + 1;
    this.commandCounts.set(countKey, count);
    // Sleep loops, or the same look at a log or a process again and again.
    if (POLLING.test(cmd) || (count >= 4 && /\b(tail|cat|head|ls|du|wc|nvidia-smi|ps)\b|\.(log|out)\b/.test(cmd))) {
      if (now() - (this.pollHinted.get(info.id) ?? 0) > 20 * 60000) {
        this.pollHinted.set(info.id, now());
        this.notify(info.id, P.pollingHint());
      }
    }
  }

  /** When each run last looked for GPU jobs nobody registered. */
  private gpuScanAt = new Map<string, number>();

  /**
   * Jobs on the GPUs that nobody registered or that Aivenue could not tell from the command (a script that backgrounds
   * itself, a launcher): every process on a card an agent of this run locked is that agent's; on Linux, one whose
   * working folder is inside the run's folder belongs to the agent working now. Checked about once a minute.
   */
  private async adoptGpuJobs(run: WorkflowRun) {
    if (now() - (this.gpuScanAt.get(run.id) ?? 0) < 60000) return;
    this.gpuScanAt.set(run.id, now());
    let gpus: GpuDetail[];
    try {
      gpus = this.resources.gpuDetail();
    } catch {
      return; // no nvidia-smi
    }
    const tracked = new Set([...this.runs.values()].flatMap((r) => (r.processes ?? []).map((p) => p.pid)));
    const working = Object.values(run.agents)
      .filter((a) => a.status === 'running' && a.role !== 'compactor' && a.role !== 'advisor')
      .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))[0];
    for (const g of gpus) {
      // Another conversation's card is not ours.
      if (g.lockedBy && g.lockedBy.workflowId !== run.id) continue;
      for (const app of g.apps) {
        if (tracked.has(app.pid) || app.pid === process.pid) continue;
        let agentId = g.lockedBy?.agentId;
        if (!agentId) {
          const cwd = processCwd(app.pid);
          if (cwd && working && [run.config.cwd, ...(run.config.extraDirs ?? [])].some((root) => isInside(root, cwd))) agentId = working.id;
        }
        if (!agentId || !run.agents[agentId]) continue;
        const cmd = (await commandOf(app.pid)) ?? app.name;
        const short = cmd.length > 140 ? `${cmd.slice(0, 139)}…` : cmd;
        (run.processes ??= []).push({ pid: app.pid, purpose: `GPU ${g.index}: ${short}`, cleanup: 'keep', agentId, startedAt: now(), alive: pidAlive(app.pid), checkedAt: now(), log: logOf(cmd), detected: true });
        void this.markStart(run, run.processes[run.processes.length - 1]);
        tracked.add(app.pid);
        this.log(run, L(`偵測到 GPU ${g.index} 上 ${this.label(run.agents[agentId])} 的程序（PID ${app.pid}），已自動加入追蹤`, `Found ${this.label(run.agents[agentId])}'s job on GPU ${g.index} (PID ${app.pid}); it is tracked now`), 'info', true);
        this.notify(agentId, `Aivenue found your job on GPU ${g.index} (PID ${app.pid}: ${short}). You must register it: call track_process {pid: ${app.pid}, purpose, cleanup, log} so the user sees what it is and how far it is (your submission is refused until you do).`);
        this.touch(run);
      }
    }
  }

  /**
   * The same command or file read another agent already did, with no file edited since: point it to the shared
   * context (at most every 10 minutes per agent), so it learns to look there first.
   */
  private noteDuplicate(run: WorkflowRun, info: AgentRunInfo, cmd: string, ts: number) {
    const file = cmd.startsWith('read ') ? cmd.slice(5) : fileReadOf(cmd);
    const key = `${run.id}|${file ? `read ${file.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()}` : cmd.replace(/^(cd\s+("[^"]*"|'[^']*'|\S+)\s*(&&|;)\s*)+/i, '').toLowerCase()}`;
    const first = this.doneBy.get(key);
    if (!first) {
      this.doneBy.set(key, { agentId: info.id, ts });
      return;
    }
    const other = run.agents[first.agentId];
    const same = !other || other.id === info.id || (!!info.sessionId && other.sessionId === info.sessionId);
    const edited = (this.lastEditAt.get(run.id) ?? 0) > first.ts;
    if (edited || same) {
      this.doneBy.set(key, { agentId: info.id, ts });
      return;
    }
    // Waiting on a job is not a repeat (its output changes); POLLING handles that.
    if (POLLING.test(cmd) || now() - (this.dupHinted.get(info.id) ?? 0) < 10 * 60000) return;
    this.dupHinted.set(info.id, now());
    const what = file ? `read ${file}` : `ran \`${cmd.length > 160 ? `${cmd.slice(0, 159)}…` : cmd}\``;
    this.notify(info.id, P.alreadyDoneHint(what, `${other.id.slice(0, 8)} (${other.role})`, new Date(first.ts).toISOString().slice(11, 16)));
  }

  /** A job the agent started in the background without track_process: find its process and track it like a registered one. Returns its PID. */
  private async adoptProcess(run: WorkflowRun, info: AgentRunInfo, l: Launch): Promise<number | undefined> {
    const tracked = () => new Set((run.processes ?? []).map((p) => p.pid));
    let pid = l.pid && pidAlive(l.pid) ? l.pid : undefined;
    // It may take a moment to show up (a new terminal window, a slow interpreter).
    for (const wait of [1500, 5000, 15000]) {
      if (pid || !l.key) break;
      await sleep(wait);
      // Only a process that runs what the line started (not one whose command line merely mentions it), started
      // around the launch.
      const since = Date.now() - LAUNCH_WINDOW_MS - wait;
      pid = (await findProcesses(l.key)).find((p) => !tracked().has(p.pid) && p.startedAt !== undefined && p.startedAt >= since && sameScript({ command: p.command, cwd: processCwd(p.pid) }, { key: l.key!, script: l.script, cwd: l.cwd }))?.pid;
    }
    if (!pid || !['running', 'paused', 'waiting_human'].includes(run.status)) return undefined;
    // Already registered by the agent itself in the meantime.
    if (tracked().has(pid)) return pid;
    const short = l.command.length > 140 ? `${l.command.slice(0, 139)}…` : l.command;
    (run.processes ??= []).push({ pid, purpose: short, cleanup: 'keep', agentId: info.id, startedAt: now(), alive: true, checkedAt: now(), log: l.log, detected: true });
    void this.markStart(run, run.processes[run.processes.length - 1]);
    this.log(run, L(`偵測到 ${this.label(info)} 在背景啟動的程序（PID ${pid}），已自動加入追蹤`, `Found a background process ${this.label(info)} started (PID ${pid}); it is tracked now`), 'info', true);
    this.notify(
      info.id,
      `Aivenue found the background process you started (PID ${pid}: ${short}). You must register it: call track_process {pid: ${pid}, purpose, cleanup, log or watch_file + expected_size} so the user sees what it is and how far it is (your submission is refused until you do), and wait for it with wait_for instead of sleep loops.`,
    );
    this.touch(run);
    return pid;
  }

  /** The model limit to size the shared context for: this agent's, or its conversation's earlier reading, or the catalog's. */
  private async windowFor(run: WorkflowRun, info: AgentRunInfo, resume?: string): Promise<number | undefined> {
    if (info.context?.window) return info.context.window;
    const earlier = resume ? Object.values(run.agents).filter((a) => a.sessionId === resume && a.context?.window).pop() : undefined;
    return earlier?.context?.window ?? (await this.catalogWindow(info.provider, this.requestedModel.get(info.id) ?? info.model));
  }

  /** The provider's profile narrowed to what this model reads (from the model list), for attachments. */
  private async modelProfile(provider: string, spec: ProviderSpec, model?: string): Promise<ProviderSpec['profile']> {
    const models = await this.d.registry.listModels(provider).catch(() => [] as ModelInfo[]);
    const id = model ?? this.d.registry.defaults(provider).model;
    return profileForInputs(spec.profile, models.find((m) => m.id === id)?.inputs);
  }

  /** A model's context size as the model menus show it (what a run measured, the CLI's list, or the catalog). */
  private async catalogWindow(provider: string, model?: string): Promise<number | undefined> {
    const key = `${provider} ${model ?? ''}`;
    if (this.catalogWindows.has(key)) return this.catalogWindows.get(key);
    const models = await this.d.registry.listModels(provider).catch(() => [] as ModelInfo[]);
    const id = model ?? this.d.registry.defaults(provider).model;
    const w = models.find((m) => m.id === id)?.context;
    this.catalogWindows.set(key, w);
    return w;
  }

  /** After a turn: Codex's reading from its rollout file, and a catalog limit when the CLI gave none. */
  private async readAgentContext(info: AgentRunInfo, spec: ProviderSpec, sessionId?: string, cwd = process.cwd()) {
    if (spec.output === 'codex-jsonl' && sessionId) {
      try {
        const { model, ...c } = codexContext(spec, sessionId) ?? {};
        if (c.used || c.window) info.context = { ...info.context, ...c };
        // The model Codex ran: its own default when none was given.
        if (model && !this.requestedModel.get(info.id)) info.model = model;
      } catch {
        // no reading this time
      }
    }
    // OpenCode's output names no model: when none was given, ask it which one the session used (once per session).
    if (spec.output === 'opencode-json' && sessionId && !this.requestedModel.get(info.id)) {
      const known = this.sessionModels.get(sessionId) ?? (await opencodeModel(spec, sessionId, cwd).catch(() => undefined));
      if (known) (this.sessionModels.set(sessionId, known), (info.model = known));
    }
    if (info.context?.used && !info.context.window) {
      const w = await this.catalogWindow(info.provider, this.requestedModel.get(info.id) ?? info.model);
      if (w) info.context = { ...info.context, window: w };
    }
  }

  // ---------- advisor ----------

  /**
   * Claude's own advisor model for this agent, or undefined. Claude Code ignores an advisor weaker than the agent's
   * model, and refuses to start for a model that can't advise or a main model that can't take one; in those cases the
   * agent runs without the flag and the conversation says why (once per pairing).
   */
  private nativeAdvisorFor(run: WorkflowRun, info: AgentRunInfo, adv?: AdvisorConfig): string | undefined {
    if (adv?.mode !== 'claude' || info.role === 'advisor') return undefined;
    const advisor = adv.claudeModel || 'opus';
    const main = info.model || this.d.registry.defaults(info.provider).model;
    const pairing = advisorPairing(main, advisor);
    if (pairing === 'ok' || pairing === 'unknown') return advisor;
    const key = `${run.id}|${main}|${advisor}`;
    if (!this.advisorWarned.has(key)) {
      this.advisorWarned.add(key);
      const msg = {
        weaker: L(`Claude 顧問 ${advisor} 比 ${this.label(info)} 的模型 ${main} 弱，Claude Code 不會使用它；用這個模型的 agent 這次沒有顧問。請在顧問設定改選更強的模型。`, `The Claude advisor ${advisor} is weaker than ${main} used by ${this.label(info)}, so Claude Code would not use it; agents on this model run without an advisor. Pick a stronger advisor model.`),
        'not-advisor': L(`${advisor} 不能當 Claude 顧問（例如 Haiku 4.5），這次不使用顧問。請在顧問設定改選其他模型。`, `${advisor} cannot act as a Claude advisor (e.g. Haiku 4.5); running without an advisor. Pick another advisor model.`),
        'main-unsupported': L(`${this.label(info)} 的模型 ${main} 不支援 Claude 顧問，這次不使用顧問。`, `${main} used by ${this.label(info)} does not support the Claude advisor; running without one.`),
      }[pairing];
      this.log(run, msg, 'warn', true);
    }
    return undefined;
  }

  /**
   * An advisor's sub-agents come in rounds: a spawn after one of its earlier sub-agents reported back starts a new round
   * (the advisor read the results and digs again); spawns in a row before that are one parallel round.
   */
  private nextFactRound(run: WorkflowRun, advisor: AgentRunInfo, child: AgentRunInfo): number {
    const st = this.factRounds.get(advisor.id) ?? { round: 0, lastSpawnAt: 0 };
    const reported = Object.values(run.agents).some((a) => a.parentId === advisor.id && a.id !== child.id && a.endedAt && a.endedAt > st.lastSpawnAt);
    if (!st.round || reported) st.round++;
    st.lastSpawnAt = now();
    this.factRounds.set(advisor.id, st);
    this.factRoundOf.set(child.id, st.round);
    return st.round;
  }

  /** Told to the advisor with each finished sub-agent report: which round it was, and whether it may look itself now. */
  private factRoundNote(run: WorkflowRun, child: AgentRunInfo): Record<string, unknown> {
    const round = this.factRoundOf.get(child.id);
    if (!round) return {};
    const limit = factRoundsOf(run.config.advisor);
    return {
      fact_finding_round: round,
      advisor_note: !limit
        ? `Round ${round}: if this report is incomplete, vague or doubtful, send a sub-agent again with a sharper task; you do not read the code yourself.`
        : round >= limit
          ? `This was fact-finding round ${round}. If the reports still do not give you the fact you need, you may now read those specific files yourself (read-only, only what is missing).`
          : `Round ${round} of ${limit}: if this report is incomplete, vague or doubtful, send a sub-agent again with a sharper task instead of reading the code yourself.`,
    };
  }

  /** Cross-vendor advisor mode is on and has someone to ask. */
  private crossAdvisor(run: WorkflowRun): boolean {
    const a = run.config.advisor;
    return a?.mode === 'cross' && !!a.provider && !!this.d.registry.get(a.provider);
  }

  /**
   * `ask_advisor`: a stronger (possibly other-vendor) model reads the whole situation and advises.
   * Runs as a read-only child agent; its advice also becomes a shared note.
   */
  private async askAdvisor(run: WorkflowRun, asker: AgentRunInfo, args: Record<string, unknown>, call: ToolCall): Promise<string> {
    const cfg = run.config.advisor!;
    const question = String(args.question ?? '').trim();
    if (!question) throw new Error('question is required');
    const context = String(args.context ?? '').trim().slice(0, 30000);
    const used = Object.values(run.agents).filter((a) => a.role === 'advisor' && !a.answersAs).length;
    const max = advisorCallsOf(cfg);
    if (max && used >= max) throw new Error(`The advisor was already consulted ${used} times in this conversation (limit ${max}). Continue on your own.`);
    const def = this.d.registry.defaults(cfg.provider!);
    const child = this.newAgent(run, {
      role: 'advisor',
      provider: cfg.provider!,
      model: cfg.model || def.model,
      modelDefault: !cfg.model || undefined,
      effort: cfg.effort || def.effort,
      parentId: asker.id,
      // Same level as the asker: the advisor works on its behalf, so it may send helpers just as the asker could.
      depth: asker.depth,
      stage: asker.stage,
      round: asker.round,
      task: question.slice(0, 400),
    });
    this.log(run, L(`${this.label(asker)} 請教顧問 ${this.providerName(cfg.provider!)}`, `${this.label(asker)} consulted the advisor ${this.providerName(cfg.provider!)}`));
    // Only the latest part of the asker's transcript: the question and context carry the rest, and the advisor is the priciest reader.
    const recent = formatTranscript(this.events(run.id, asker.id), { budget: context ? 12000 : 30000 });
    const prompt = P.advisorPrompt(run.config, agentLabel(asker), question, context, overview(run, (aid) => this.events(run.id, aid)), recent, this.subBlock(run, child.depth), factRoundsOf(cfg));
    const done = this.invokePausable(run, child, prompt, 'readonly')
      .then((res) => {
        child.status = this.aborted(run) ? 'cancelled' : (res.error || res.unreadable) && !res.finalText ? 'failed' : 'completed';
        child.error = whyNothing(res);
        const advice = res.finalText.trim();
        // Later agents see the advice too.
        if (advice) (run.notes ??= []).push({ id: randomUUID().slice(0, 8), agentId: child.id, text: `${L(`給 ${this.label(asker)} 的顧問建議：`, `Advisor to ${this.label(asker)}: `)}${advice.slice(0, 1500)}`, ts: now() });
      })
      .catch((e) => {
        child.status = 'failed';
        child.error = String(e?.message ?? e);
      })
      .finally(() => {
        if (child.status === 'running') child.status = 'cancelled';
        child.endedAt = now();
        child.activity = undefined;
        this.closeMail(run, child);
        this.touch(run);
      });
    this.agentDone.set(child.id, done);
    // Most advice arrives within a tool call's time limit; otherwise hand back an id to wait on.
    await this.waitOrMail(run, asker, this.waitMs(asker, 5), call, { done });
    if (['running', 'queued', 'paused'].includes(child.status) || child.resetsAt) {
      return JSON.stringify({ advisor_id: child.id, status: 'running', hint: `The advisor is still thinking. Call wait_subagent {"subagent_id": "${child.id}"} to get the advice.` });
    }
    if (child.status !== 'completed') throw new Error(`The advisor failed: ${child.error ?? child.status}`);
    return JSON.stringify({ advisor: `${this.providerName(child.provider)}${child.model ? ` (${child.model})` : ''}`, advice: (child.finalText ?? '').slice(0, 20000), calls_left: max ? max - used - 1 : 'unlimited' });
  }

  private cancelChildren(run: WorkflowRun, parentId: string) {
    for (const a of Object.values(run.agents)) {
      // A handed-off sub-agent keeps running; it ends with the workflow.
      if (a.parentId === parentId && !a.handoff && (['running', 'queued', 'paused'].includes(a.status) || a.resetsAt)) {
        this.log(run, L(`${this.label(a)} 的上層 agent 已結束，停止此子 agent`, `${this.label(a)}: its parent finished, stopping this sub-agent`), 'warn');
        this.agentAborts.get(a.id)?.abort();
        this.stopWaiting(a);
      }
    }
  }

  /**
   * The workflow is over: whoever still works or waits for it (a sub-agent that was handed off) is stopped, and has ended
   * before the files it changed are listed. But what organizes the notes of a completed one may finish: it changes no file,
   * and the next message reads its result.
   */
  private async endAgents(run: WorkflowRun) {
    const left = Object.values(run.agents).filter((a) => ['running', 'queued', 'paused'].includes(a.status) && (a.role !== 'compactor' || run.status !== 'completed'));
    for (const a of left) {
      this.agentAborts.get(a.id)?.abort();
      this.stopWaiting(a);
      a.status = 'cancelled';
      a.endedAt ??= now();
    }
    // (A CLI that does not end is given up on after seven seconds: agentRunner.ts.)
    await within<unknown>(10_000, Promise.all(left.map((a) => this.agentDone.get(a.id))), () => undefined);
  }

  // ---------- helpers ----------

  private gitStamps = new Map<string, string>();

  private async describeChanges(run: WorkflowRun): Promise<string> {
    const cwd = run.config.cwd;
    // An agent that rewrote the git config could make git run its programs here, outside the agent's sandbox.
    const stamp = gitStamp(cwd);
    const trusted = !!stamp && this.gitStamps.get(run.id) === stamp;
    if (stamp && !trusted) this.log(run, L('git 設定在工作中被改動，為了安全這次不執行 git 來整理變更', 'The git configuration changed during the run, so Aivenue skips git when summarizing changes'), 'warn');
    // Only looked at: no filter program runs (Git LFS would store the changed files in the user's .git), and none of a submodule's.
    const plain = trusted ? await Promise.all([noFilters(cwd), lineEnds(cwd)]).then((x) => x.flat(), () => undefined) : undefined;
    const st = plain ? await safeGit(cwd, [...plain, 'status', '--porcelain', '--ignore-submodules=dirty'], { timeoutMs: 15000 }) : { code: 1, stdout: '' };
    if (plain && st.code === 0) {
      const stat = await safeGit(cwd, [...plain, 'diff', '--stat', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty'], { timeoutMs: 15000 });
      return [`git status --porcelain:\n${st.stdout.trim() || '(clean)'}`, stat.stdout.trim() ? `git diff --stat:\n${stat.stdout.trim()}` : ''].filter(Boolean).join('\n\n');
    }
    const files = new Set<string>();
    const maybe = new Set<string>();
    for (const a of Object.values(run.agents)) if (a.stage === 'implement') a.stats.filesChanged.forEach((f) => files.add(f));
    for (const a of Object.values(run.agents)) if (a.stage === 'implement') (a.stats.filesMaybeChanged ?? []).forEach((f) => !files.has(f) && maybe.add(f));
    const list = [...[...files].map((f) => `- ${f}`), ...[...maybe].map((f) => `- ${f} (possibly changed: every edit of it failed; check it)`)];
    return list.length ? list.join('\n') + '\n(not a git repository; list collected from agent tool calls)' : '';
  }

  /**
   * Ask the user. Every question can also pause the workflow (like the pause button): nothing runs until the user
   * resumes; then a question about a turn without a result retries it (e.g. after a quota reset), any other is asked again.
   * `info`: the agent that waits for the answer; once it is stopped the question goes away, and the answer is "stop".
   */
  private async ask(run: WorkflowRun, stage: HumanDecision['stage'], message: string, options: HumanDecision['options'], allowText = true, question = false, info?: AgentRunInfo): Promise<{ optionId: string; text?: string }> {
    const all = this.withPause(options);
    const stopped = () => !!info && this.stoppedByUser.has(info.id);
    for (;;) {
      // (An agent stopped while the workflow is paused: what next is asked once it goes on.) One question at a time: a
      // sub-agent's may be open, and its agent would wait for ever if this one took its place.
      for (await this.waitIfPaused(run, info); run.pending && !run.pending.auto && !this.aborted(run) && !stopped(); await this.waitIfPaused(run, info)) await sleep(250);
      const dec = stopped() ? { optionId: 'stop' } : await this.askOnce(run, stage, message, all, allowText, question, info);
      if (dec.optionId !== 'pause') return dec;
      const retry = options.some((o) => o.id === 'retry');
      // These words wait with the run for the next main agent, as those 「繼續」 comes with do (resume). A sub-agent that is
      // tried again takes its own.
      const own = retry && info?.parentId;
      if (!own) this.tellNext(run, dec.text);
      this.pause(run.id);
      const note = await this.waitIfPaused(run, info);
      if (retry) return { optionId: 'retry', text: own ? [dec.text, note].filter(Boolean).join('\n') || undefined : undefined };
    }
  }

  private withPause(options: HumanDecision['options']): HumanDecision['options'] {
    const pause = { id: 'pause', label: L('暫停工作流', 'Pause the workflow') };
    const at = options.findIndex((o) => o.id === 'abort');
    return at < 0 ? [...options, pause] : [...options.slice(0, at), pause, ...options.slice(at)];
  }

  private askOnce(run: WorkflowRun, stage: HumanDecision['stage'], message: string, options: HumanDecision['options'], allowText = true, question = false, info?: AgentRunInfo): Promise<{ optionId: string; text?: string }> {
    const wf = this.aborts.get(run.id);
    return new Promise((resolve, reject) => {
      if (!wf || wf.signal.aborted) return reject(new Cancelled());
      const onAbort = () => {
        off?.();
        this.decisionWaiters.delete(run.id);
        reject(new Cancelled());
      };
      const off = info && this.onStop(info.id, () => {
        off!();
        wf.signal.removeEventListener('abort', onAbort);
        if (run.pending === card) {
          this.decisionWaiters.delete(run.id);
          run.pending = undefined;
          run.status = 'running';
          run.lastProgressAt = now();
          this.showReset(run);
          this.touch(run);
        }
        resolve({ optionId: 'stop' });
      });
      wf.signal.addEventListener('abort', onAbort, { once: true });
      const card = timed({ id: randomUUID().slice(0, 8), stage, message, options, allowText, ...(question ? { question: true } : {}) });
      run.pending = card;
      run.status = 'waiting_human';
      this.touch(run);
      this.decisionWaiters.set(run.id, (dec) => {
        off?.();
        wf.signal.removeEventListener('abort', onAbort);
        this.decisionWaiters.delete(run.id);
        const label = run.pending?.options.find((o) => o.id === dec.optionId)?.label ?? dec.optionId;
        // An agent's question answered: "Your answer", without the name of the "write your own" choice.
        const answered = !!run.pending?.question && (dec.optionId === 'answer' || dec.optionId.startsWith('answer:'));
        run.pending = undefined;
        run.status = 'running';
        // The time until the user answered is not time without progress.
        run.lastProgressAt = now();
        if (answered) this.log(run, `${L('你的回答', 'Your answer')}: ${[dec.optionId === 'answer' ? '' : label, dec.text ?? ''].filter(Boolean).join(' — ')}`, 'info', true);
        else this.log(run, `${L('你的決定', 'Your decision')}: ${label}${dec.text ? ` — ${dec.text}` : ''}`, 'info', true);
        this.showReset(run);
        this.touch(run);
        resolve(dec);
      });
    });
  }

  /** Sleep that ends early when the run or this agent is stopped. */
  private async sleepFor(run: WorkflowRun, info: AgentRunInfo, ms: number) {
    const until = now() + ms;
    while (now() < until && !this.aborted(run) && !this.stoppedByUser.has(info.id)) await sleep(Math.min(1000, until - now()));
  }

  private noteGpus(run: WorkflowRun, info: AgentRunInfo, gpus: number[]) {
    (run.gpuLocks ??= []).push({ gpus, agentId: info.id, since: now() });
    this.log(run, L(`${this.label(info)} 鎖定 GPU ${gpus.join(', ')}`, `${this.label(info)} locked GPU ${gpus.join(', ')}`), 'info', true);
    this.touch(run);
  }

  /** wait_for: check a condition every interval until it holds (then lock GPUs if asked), up to waitMs per call. */
  private async waitFor(run: WorkflowRun, info: AgentRunInfo, args: Record<string, unknown>, call: ToolCall): Promise<string> {
    const wid = typeof args.wait_id === 'string' ? args.wait_id.trim() : '';
    const asked = wid ? run.messages?.find((m) => m.id === wid && m.from === info.id) : undefined;
    if (asked && asked.kind !== 'question') return JSON.stringify({ message_id: asked.id, status: 'sent', hint: 'It was no question: no answer will come.' });
    if (asked) return this.waitAnswer(run, info, asked, call);
    let w = wid ? run.waits?.find((x) => x.id === wid) : undefined;
    if (wid && !w) throw new Error(`Unknown wait_id ${wid}`);
    if (!w) {
      const check = String(args.check ?? '').trim();
      if (!check) throw new Error('check is required');
      w = this.resources.newWait(info.id, { check: check.slice(0, 2000), contains: typeof args.contains === 'string' ? args.contains.slice(0, 300) : undefined, interval_sec: Number(args.interval_sec) || undefined, timeout_min: Number(args.timeout_min) || undefined, gpus: Number(args.gpus) || undefined, shell: typeof args.shell === 'string' ? args.shell : undefined });
      run.waits = [...(run.waits ?? []).filter((x) => x.state === 'waiting').slice(-49), w];
    }
    // After a restart another turn of the agent continues it.
    w.agentId = info.id;
    let gpus: number[] | undefined;
    let broken = false;
    const until = now() + this.waitMs(info);
    info.waiting = L(`等待條件：${w.check.slice(0, 80)}${w.gpus ? `（之後鎖定 ${w.gpus} 張 GPU）` : ''}`, `Waiting for: ${w.check.slice(0, 80)}${w.gpus ? ` (then lock ${w.gpus} GPU)` : ''}`);
    this.touch(run);
    try {
      while (w.state === 'waiting' && !call.gone.aborted && !this.stoppedByUser.has(info.id)) {
        if (now() > w.timeoutAt) {
          w.state = 'timeout';
          break;
        }
        if (now() >= (w.lastCheck ?? 0) + w.intervalSec * 1000) {
          const c = await this.resources.check(w, run.config.cwd, call.gone);
          // (Given up on: the next call for this wait checks anew.)
          if (!c) break;
          w.lastCheck = now();
          w.lastOutput = c.output.slice(-500);
          // The check itself is wrong: waiting longer would never help.
          if (c.broken) {
            w.state = 'cancelled';
            broken = true;
            break;
          }
          if (c.ok && !w.gpus) w.state = 'met';
          else if (c.ok) {
            const got = this.resources.acquire({ workflowId: run.id, agentId: info.id }, w.gpus!);
            if (got) {
              // Still true under the lock? Otherwise let the cards go and keep waiting.
              const again = await this.resources.check(w, run.config.cwd, call.gone);
              if (again?.ok) {
                gpus = got;
                w.state = 'met';
                this.noteGpus(run, info, got);
              } else this.resources.release(run.id, info.id, got);
            }
          }
          this.touch(run);
        }
        if (w.state !== 'waiting' || now() >= until || this.hasNews(info)) break;
        await this.waitOrMail(run, info, Math.max(500, Math.min(until, (w.lastCheck ?? now()) + w.intervalSec * 1000, w.timeoutAt) - now()), call, {});
      }
    } finally {
      info.waiting = undefined;
      this.touch(run);
    }
    const left = Math.max(0, Math.round((w.timeoutAt - now()) / 60000));
    if (broken)
      return JSON.stringify({
        wait_id: w.id,
        status: 'check_error',
        shell: w.shell,
        last_output: w.lastOutput,
        hint: `The check command itself failed in ${w.shell}, so it could never hold. Fix it (or pass shell: "bash", "powershell" or "cmd") and call wait_for again with a new check.`,
      });
    return JSON.stringify({
      wait_id: w.id,
      status: w.state,
      shell: w.shell,
      last_output: w.lastOutput,
      ...(gpus ? { gpus, hint: `Run your job with CUDA_VISIBLE_DEVICES=${gpus.join(',')}; call gpu_release when it is done.` } : {}),
      ...(w.state === 'waiting' ? { minutes_left: left, hint: 'Not yet. Call wait_for {wait_id} again to keep waiting.' } : {}),
      ...(w.state === 'timeout' ? { hint: 'Timed out: the condition never held. Report it; do not treat the job as finished.' } : {}),
    });
  }

  /** An agent's turn ended: its GPU locks and waits go, and a process it should have stopped is reported. */
  private endAgentResources(run: WorkflowRun, info: AgentRunInfo) {
    const freed = this.resources.release(run.id, info.id);
    if (freed.length) {
      run.gpuLocks = (run.gpuLocks ?? []).filter((l) => l.agentId !== info.id);
      this.log(run, L(`${this.label(info)} 結束，釋放 GPU ${freed.join(', ')}`, `${this.label(info)} ended; released GPU ${freed.join(', ')}`));
    }
    for (const p of run.processes ?? []) {
      if (p.agentId !== info.id || p.cleanup !== 'agent' || p.endedAt) continue;
      p.alive = stillRuns(p);
      p.checkedAt = now();
      if (p.alive) this.log(run, L(`${this.label(info)} 結束了，但它負責清理的程序 ${p.pid}（${p.purpose}）還在執行`, `${this.label(info)} ended but process ${p.pid} (${p.purpose}) it was to clean up is still running`), 'warn', true);
    }
  }

  /** Processes of workflows that are over (one kept running, one just stopped): recorded as ended once they are gone. */
  private checkLeftProcesses(atStart = false) {
    for (const run of this.runs.values()) if (!this.watchdogs.has(run.id)) this.recordGone(run, (run.processes ?? []).filter((p) => !pidAlive(p.pid)), atStart);
  }

  /**
   * After the computer was restarted, a PID in use says little: a registered process whose PID another program has by now
   * has ended. Looked up one after another beside the start, which waits for none of it (half a second each on Windows).
   */
  private async checkTakenPids() {
    for (const run of [...this.runs.values()])
      for (const p of run.processes ?? []) {
        if (this.closing) return;
        if (stillRuns(p) && (await this.isRegistered(p)) === false) this.recordGone(run, [p], true);
      }
  }

  private recordGone(run: WorkflowRun, processes: TrackedProcess[], atStart: boolean) {
    // One that goes on, or may where it was cut off: its agent still has to be told, so the end is recorded then (watch).
    const goesOn = ['interrupted', 'running', 'paused', 'waiting_human'].includes(run.status);
    const gone = processes.filter((p) => (goesOn ? p.alive !== false : !p.endedAt));
    if (!gone.length) return;
    for (const p of gone) {
      // (Known before, or gone while Aivenue was closed: when it was last looked at, not now.)
      if (!goesOn) p.endedAt = atStart || !p.alive ? (p.checkedAt ?? run.updatedAt) : now();
      p.alive = false;
    }
    // Nothing new in the conversation: an old one must not look like a recent one.
    this.touch(run, run.updatedAt);
  }

  /** The run ended: every lock goes, open waits are cancelled, processes Aivenue owns are stopped. */
  private endRunResources(run: WorkflowRun) {
    // Aivenue is closing: the workflow goes on after the next start, and finds its processes as they were.
    if (this.closing) return;
    const t = this.watchdogs.get(run.id);
    if (t) clearInterval(t);
    this.watchdogs.delete(run.id);
    this.watchedAt.delete(run.id);
    this.incompleteWhy.delete(run.id);
    this.resources.release(run.id);
    run.gpuLocks = [];
    for (const w of run.waits ?? []) if (w.state === 'waiting') w.state = 'cancelled';
    for (const p of run.processes ?? []) {
      if (p.endedAt) continue;
      const d = inspectProcess(p, run.config.cwd);
      if (d.percent !== undefined) p.lastPercent = Math.round(d.percent * 10) / 10;
      p.alive = d.alive;
      p.checkedAt = now();
      if (!d.alive) p.endedAt = now();
      else if (p.cleanup === 'aivenue') void this.endProcess(run, p).catch((e) => this.log(run, (e as Error).message, 'warn', true));
    }
  }

  /** A registered process ended (or was stopped): recorded, and told to the agent that waits for it. */
  private processEnded(run: WorkflowRun, p: TrackedProcess) {
    p.alive = false;
    p.checkedAt = now();
    p.endedAt ??= now();
    // A job its agent waits for, ended while that agent is still in its turn: queued for its next tool result, and
    // marked as told only once that result carries it. If the turn ends first, the wait between turns picks it up.
    const a = run.agents[p.agentId];
    if (p.notify && !p.announced && a && !this.jobWaits.has(a.id) && ['running', 'paused', 'queued'].includes(a.status)) {
      const q = this.jobNotices.get(a.id) ?? new Set<number>();
      q.add(p.pid);
      this.jobNotices.set(a.id, q);
    }
  }

  /** Every 15 s while a run is active: limits, stalled sub-agents, background processes. */
  private startWatchdog(run: WorkflowRun) {
    const t = setInterval(() => this.watch(run), 15000);
    t.unref?.();
    this.watchdogs.set(run.id, t);
  }

  private watch(run: WorkflowRun) {
    if (!['running', 'waiting_human', 'paused'].includes(run.status)) return;
    void this.adoptGpuJobs(run).catch(() => undefined);
    // The computer slept since the last look (there is one every 15 s): nobody worked, and nobody was silent.
    const gap = now() - (this.watchedAt.get(run.id) ?? now());
    this.watchedAt.set(run.id, now());
    let changed = gap > 60000;
    if (changed) {
      const t = (run.timing ??= { waitingMs: 0 });
      // (A wait for a quota reset does not count anyway.)
      if (t.idleSince === undefined) t.idleMs = (t.idleMs ?? 0) + gap;
      if (t.waitingSince !== undefined) t.waitingSince += gap;
      for (const a of Object.values(run.agents)) if (a.status === 'running') a.lastEventAt = now();
    }
    // Nor is waiting for the user's approval a standstill.
    const asks = (run.approvals ?? []).filter((x) => !x.abandoned);
    if (changed || asks.length) run.lastProgressAt = now();
    const lim = run.config.limits;
    // Time and cost: the run stops as incomplete (a cycle limit is checked between cycles).
    const hit = run.status !== 'paused' ? limitHit(lim ? { ...lim, maxCycles: undefined } : undefined, { startedAt: startedAt(run) + waitedMs(run), now: now(), costUsd: this.runCost(run), cycles: 0 }) : undefined;
    if (hit) {
      this.incompleteWhy.set(run.id, hit);
      this.cancel(run.id);
      return;
    }
    // (Not while every agent waits for a quota reset.)
    if (lim?.enabled && lim.noProgressMinutes && run.status === 'running' && (!run.pending || (run.pending.auto && !resetsAt(run)))) {
      const quiet = now() - Math.max(run.lastProgressAt ?? run.createdAt, this.noProgressAskedAt.get(run.id) ?? 0);
      if (quiet > lim.noProgressMinutes * 60000) {
        this.noProgressAskedAt.set(run.id, now());
        void this.ask(run, 'run', L(`已經 ${lim.noProgressMinutes} 分鐘沒有進展（沒有工具呼叫、檔案變更或提交）。要怎麼處理？`, `No progress for ${lim.noProgressMinutes} minutes (no tool call, file change or submission). What next?`), [
          { id: 'continue', label: L('繼續等', 'Keep going') },
          { id: 'stop', label: L('停止並標為未完成', 'Stop, mark incomplete') },
        ])
          .then((d) => {
            if (d.optionId !== 'stop') return this.tellNext(run, d.text);
            // (Stopped by the user, also when Aivenue closes before the agents have ended.)
            run.stopAsked = true;
            this.incompleteWhy.set(run.id, L(`${lim.noProgressMinutes} 分鐘沒有進展`, `no progress for ${lim.noProgressMinutes} min`));
            this.cancel(run.id);
          })
          .catch(() => undefined);
      }
    }
    for (const a of Object.values(run.agents)) {
      if (asks.some((x) => x.agentId === a.id)) a.lastEventAt = now();
      if (a.status !== 'running' || a.waiting || now() - (a.lastEventAt ?? a.startedAt ?? now()) < STALL_MS) continue;
      if (!a.stalledAt) {
        a.stalledAt = now();
        changed = true;
      }
      if (a.role !== 'subagent' || this.stallNoted.has(a.id)) continue;
      this.stallNoted.add(a.id);
      this.notifyParent(run, a, `sub-agent ${a.id} (${a.provider}) has shown no activity for ${Math.round(STALL_MS / 60000)} minutes; it may be stuck.`);
      changed = true;
    }
    for (const p of run.processes ?? []) {
      if (p.endedAt) continue;
      const d = inspectProcess(p, run.config.cwd);
      p.checkedAt = now();
      if (d.percent !== undefined && d.percent !== p.lastPercent) {
        p.lastPercent = Math.round(d.percent * 10) / 10;
        changed = true;
      }
      if (d.alive !== p.alive) {
        p.alive = d.alive;
        changed = true;
      }
      if (!d.alive) {
        this.processEnded(run, p);
        changed = true;
      }
    }
    if (changed) this.touch(run);
  }

  /** Agents whose turn ended while a job they wait for (notify_when_done) still runs: waiting for it between turns. */
  private jobWaits = new Set<string>();

  /**
   * A new agent of a role takes over the jobs an earlier agent of the same role and stage was waiting for and was cut
   * off before it was told they ended: Aivenue restarted (its agents were saved as cancelled), the workflow was stopped
   * and resumed, or that agent failed. Its sub-agents' waits come along. A job whose agent finished normally (it handed
   * in without waiting) stays where it is.
   * `rerunOf`: a sub-agent started again for the same work (retry_of, or handed to another provider) takes over the
   * waits of exactly that earlier sub-agent and of its own sub-agents, once they ended (any way they ended).
   */
  private adoptWaitedJobs(run: WorkflowRun, info: AgentRunInfo, rerunOf?: string) {
    const rootOf = (a: AgentRunInfo | undefined) => {
      for (let i = 0; a?.parentId && run.agents[a.parentId] && i < 20; i++) a = run.agents[a.parentId];
      return a;
    };
    const within = (a: AgentRunInfo | undefined, id: string) => {
      for (let i = 0; a && i < 20; i++, a = a.parentId ? run.agents[a.parentId] : undefined) if (a.id === id) return true;
      return false;
    };
    const active = (a: AgentRunInfo) => ['running', 'queued', 'paused'].includes(a.status);
    const jobs = (run.processes ?? []).filter((p) => {
      const owner = run.agents[p.agentId];
      if (!p.notify || p.announced || p.agentId === info.id || !owner) return false;
      if (rerunOf) return within(owner, rerunOf) && !active(owner) && !active(run.agents[rerunOf]);
      const root = rootOf(owner);
      return ['cancelled', 'failed'].includes(owner.status) && !!root && ['cancelled', 'failed'].includes(root.status) && root.role === info.role && root.stage === info.stage;
    });
    if (!jobs.length) return;
    const from = [...new Set(jobs.map((p) => this.label(run.agents[p.agentId])))].join('、');
    for (const p of jobs) p.agentId = info.id;
    const list = jobs.map((p) => `PID ${p.pid} (${p.purpose})${stillRuns(p) ? '' : ', already ended'}`).join('; ');
    this.log(run, L(`${this.label(info)} 接手 ${jobs.length} 個等待中的背景程序（原本由 ${from} 等待）：${jobs.map((p) => `PID ${p.pid}（${p.purpose}）`).join('、')}`, `${this.label(info)} took over ${jobs.length} background job(s) ${from} was waiting for: ${list}`), 'info', true);
    this.notify(info.id, `You took over the background job(s) an earlier turn on this task was waiting for: ${list}. If you need their result, end your turn without submitting once you have nothing else to do: Aivenue continues this conversation when they end, with their log tail.`);
    this.touch(run);
  }

  /** Ended jobs to tell an agent about on its next tool result (agent id → PIDs), not yet delivered. */
  private jobNotices = new Map<string, Set<number>>();

  /** The queued "your job ended" notice for this agent, marked as told now that a tool result carries it. */
  private takeJobNotice(run: WorkflowRun, info: AgentRunInfo): string {
    const pids = this.jobNotices.get(info.id);
    this.jobNotices.delete(info.id);
    const jobs = (run.processes ?? []).filter((p) => pids?.has(p.pid) && p.agentId === info.id && p.notify && !p.announced);
    if (!jobs.length) return '';
    for (const p of jobs) p.announced = true;
    this.touch(run);
    return P.jobsEndedNotice(jobs.map((p) => inspectProcess(p, run.config.cwd)));
  }

  /** Jobs this agent waits for that it has not been told about yet (running, or ended since). */
  private waitedJobs(run: WorkflowRun, info: AgentRunInfo): TrackedProcess[] {
    return (run.processes ?? []).filter((p) => p.agentId === info.id && p.notify && !p.announced);
  }

  /**
   * Between turns: waits until one of the jobs this agent waits for ends, and returns those that ended. They are not
   * marked as told here: only a turn that received them without failing does that. None when mail calls the agent
   * meanwhile; undefined when the workflow or the agent was stopped first.
   */
  private async awaitJobs(run: WorkflowRun, info: AgentRunInfo, called: () => boolean): Promise<{ jobs: TrackedProcess[]; details: ProcessDetail[] } | undefined> {
    const stopped = () => this.aborted(run) || this.stoppedByUser.has(info.id) || this.redispatch.has(info.id) || !!this.agentAborts.get(info.id)?.signal.aborted;
    this.jobWaits.add(info.id);
    try {
      for (;;) {
        const jobs = this.waitedJobs(run, info);
        if (!jobs.length || called() || stopped()) return stopped() ? undefined : { jobs: [], details: [] };
        const ended = jobs.filter((p) => !stillRuns(p));
        if (ended.length) {
          const details = ended.map((p) => {
            p.alive = false;
            p.endedAt ??= now();
            return inspectProcess(p, run.config.cwd);
          });
          info.waiting = undefined;
          this.log(run, L(`${this.label(info)} 等待的背景程序已結束（${ended.map((p) => `PID ${p.pid}`).join('、')}），接續它的對話`, `Background job(s) ${this.label(info)} was waiting for ended (${ended.map((p) => `PID ${p.pid}`).join(', ')}); continuing its conversation`), 'info', true);
          this.touch(run);
          return { jobs: ended, details };
        }
        const label = jobs.map((p) => `PID ${p.pid}（${p.purpose}）`).join('、');
        const waiting = L(`等待背景程序結束：${label}`, `Waiting for background job(s) to end: ${jobs.map((p) => `PID ${p.pid} (${p.purpose})`).join(', ')}`);
        if (info.waiting !== waiting) {
          info.waiting = waiting;
          this.touch(run);
        }
        for (const until = now() + 3000; now() < until && !called() && !stopped(); ) await sleep(250);
      }
    } finally {
      this.jobWaits.delete(info.id);
      if (info.waiting?.startsWith(L('等待背景程序結束', 'Waiting for background job'))) info.waiting = undefined;
    }
  }

  /**
   * A turn that ended without handing in a result while jobs it waits for still run (or ended without it being told):
   * wait for one to end, then continue the same conversation with what ended (log tail, runtime). When the
   * conversation cannot be continued (no session id, or a CLI without resume), a new one gets `task` (the role's own
   * prompt) and what ended, and takes over. Repeats while the agent ends its turn again waiting. Called only for a turn
   * that handed in nothing; `done` says whether a continued turn handed in what its role must (always false for a
   * sub-agent, whose reply is its result).
   * Mail that asks something of it (a question, work, an answer, anything from the agent that started it) reaches it
   * while it waits, and a sub-agent also after its last tool call: what that one replies is added to its report. So does
   * what the user says meanwhile.
   */
  private async continueTurn(run: WorkflowRun, info: AgentRunInfo, mode: 'write' | 'readonly', res: RunAgentResult, done: (r: RunAgentResult) => boolean, task: string): Promise<RunAgentResult> {
    const report: string[] = [];
    let failed = false;
    const called = () => !failed && this.resumes(info.provider) && !!res.sessionId && !this.stoppedByUser.has(info.id) && (this.toldMore(run, info) || !!this.mail.get(info.id)?.some((m) => m.kind !== 'note' || !!m.replyTo || m.from === info.parentId));
    while (!res.error && !this.aborted(run)) {
      const waits = this.waitedJobs(run, info).length > 0;
      if (called() && (waits || info.role === 'subagent')) {
        const more = await this.readMail(run, info, mode, res, task);
        if (more.error) {
          // What it did stands, and so do the jobs it waits for: its mail comes with its next turn, or the sender is told.
          this.log(run, `${this.label(info)}: ${more.error.slice(0, 300)}`, 'warn');
          failed = true;
          res = { ...res, lastSeq: more.lastSeq };
          continue;
        }
        if (!waits) report.push(res.finalText);
        res = more;
      } else if (waits) {
        const ended = await this.awaitJobs(run, info, called);
        // (Stopped: that it was waiting is not its result.)
        if (!ended) {
          if (this.stoppedByUser.has(info.id) || this.redispatch.has(info.id)) res = { ...res, error: L('已停止', 'Stopped') };
          break;
        }
        if (!ended.jobs.length) continue;
        res = await this.deliverJobs(run, info, mode, res, ended, task);
        // Told only once a turn received them without failing; after a failure they stay to be delivered again.
        if (res.error) break;
        for (const p of ended.jobs) p.announced = true;
        for (const p of ended.jobs) this.jobNotices.get(info.id)?.delete(p.pid);
        this.touch(run);
      } else break;
      if (done(res)) break;
    }
    if (!report.length && !failed) return res;
    info.finalText = [...report, res.finalText].filter((t) => t.trim()).join('\n\n');
    return { ...res, finalText: info.finalText };
  }

  /**
   * One turn that hands the ended jobs to the agent: in its own conversation when it can be continued, else in a new
   * one given the task. A service failure (network, rate limit, model service) is retried with the same message after
   * the usual wait; a continuation the CLI refuses because the conversation itself is gone (sessionGone) is taken over
   * by a new one. Any other failure goes back to the usual error handling, with the jobs still undelivered.
   */
  private async deliverJobs(run: WorkflowRun, info: AgentRunInfo, mode: 'write' | 'readonly', prev: RunAgentResult, ended: { details: ProcessDetail[]; jobs: TrackedProcess[] }, task: string): Promise<RunAgentResult> {
    const spec = this.d.registry.get(info.provider);
    const resumable = !!spec?.run.resume && spec.capabilities?.resume !== false;
    const pids = new Set(ended.jobs.map((p) => p.pid));
    const still = () => this.waitedJobs(run, info).filter((p) => !pids.has(p.pid)).map((p) => `PID ${p.pid} (${p.purpose})`);
    let sid = resumable ? prev.sessionId : undefined;
    let seq = prev.lastSeq;
    const takeover = (why: string, whyEn: string) => {
      this.log(run, L(`${this.label(info)} 的對話無法接續（${why}），改開新的對話，帶入任務與已結束的背景程序`, `${this.label(info)}'s conversation cannot be continued (${whyEn}); a new conversation takes over with the task and the ended job(s)`), 'warn', true);
      info.sessionId = undefined;
      sid = undefined;
    };
    if (!sid) takeover(resumable ? '沒有對話 ID' : '這個 CLI 不支援接續', resumable ? 'no session id' : 'this CLI cannot resume');
    for (let attempt = 1; ; attempt++) {
      const fresh = `${task}\n\n${P.jobsEndedTakeover(ended.details, still())}`;
      const r = await this.invokePausable(run, info, sid ? P.jobsEndedPrompt(ended.details, still()) : fresh, mode, sid, seq, { fresh });
      seq = r.lastSeq;
      if (!r.error || this.aborted(run) || this.stoppedByUser.has(info.id)) return r;
      const kind = classifyFailure(r.error);
      if (sid && sessionGone(r.error)) {
        takeover(L(`接續失敗：${r.error.slice(0, 120)}`, `continuing failed: ${r.error.slice(0, 120)}`), `continuing failed: ${r.error.slice(0, 120)}`);
        attempt = 0;
        continue;
      }
      const rec = recoveryFor(kind, attempt, L);
      if (!rec.retry) return r;
      this.log(run, `${this.label(info)}：${rec.action}${L('（重送背景程序的結果）', ' (sending the background job results again)')}`, 'warn', true);
      info.waiting = rec.action;
      await this.sleepFor(run, info, rec.delayMs);
      info.waiting = undefined;
      if (this.aborted(run) || this.stoppedByUser.has(info.id)) return r;
    }
  }

  private aborted(run: WorkflowRun) {
    return !!this.aborts.get(run.id)?.signal.aborted;
  }

  private checkCancelled(run: WorkflowRun) {
    if (this.aborted(run)) throw new Cancelled();
  }

  private providerName(id: string) {
    return this.d.registry.get(id)?.name ?? id;
  }

  private label(info: AgentRunInfo) {
    return `${roleLabel(info.answersAs ?? info.role)} (${this.providerName(info.provider)})`;
  }

  private log(run: WorkflowRun, text: string, level: 'info' | 'warn' | 'error' = 'info', chat = false) {
    run.log.push({ ts: now(), text, level, chat });
    if (run.log.length > 500) run.log.splice(0, run.log.length - 500);
    this.touch(run);
  }

  /** False when it could not be saved: the conversation says so, and it is tried again (RunStore.saveNow). */
  private saveNow(run: WorkflowRun, closing = false): boolean {
    try {
      this.d.store.saveNow(run, closing);
      return true;
    } catch {
      return false;
    }
  }

  /** The line in a conversation that cannot be saved: one for each, which then says that it is saved again. */
  private unsavedLines = new WeakMap<WorkflowRun, WorkflowRun['log'][number]>();
  private noteUnsaved(run: WorkflowRun, error?: Error) {
    let line = this.unsavedLines.get(run);
    if (!line) {
      if (!error) return;
      this.unsavedLines.set(run, (line = { ts: now(), text: '', level: 'warn', chat: true }));
      run.log.push(line);
    }
    line.level = error ? 'warn' : 'info';
    const why = (error as NodeJS.ErrnoException | undefined)?.code === 'ENOSPC' ? L('硬碟空間不足', 'no space left') : error?.message;
    line.text = error
      ? L(`這段對話存不到硬碟（${why}），每隔幾秒會再試一次。在存好之前關閉 Aivenue，會少掉最近的內容`, `This chat cannot be saved to the disk (${why}); it is tried again every few seconds. Closing Aivenue before it is saved loses the latest part`)
      : L('這段對話有一陣子存不到硬碟，現在已經存好', 'This chat could not be saved to the disk for a while; it is saved now');
    // (The disk's trouble, nothing new in the conversation: an old one must not look like a recent one.)
    this.touch(run, run.updatedAt);
  }

  private touch(run: WorkflowRun, at = now()) {
    // Deleted meanwhile: what was still going on for it (a stop, a process being looked up) must not write it back.
    if (!this.runs.has(run.id)) return;
    run.updatedAt = at;
    trackWaiting(run, at);
    this.d.store.save(run);
    if (this.pushTimers.has(run.id)) return;
    this.pushTimers.set(
      run.id,
      setTimeout(() => {
        this.pushTimers.delete(run.id);
        this.d.push({ topic: 'workflow', data: run });
        this.d.push({ topic: 'workflows', data: this.summaries() });
      }, 250),
    );
  }
}
