// Shared types between the hub (core) and the UI. Keep this file free of Node imports.
import type { MaterialItem, MemoryEntry } from './memoryEntries';

/**
 * A group of CLI arguments. Tokens like `{sessionId}` are substituted at run time;
 * if any token in the group has no value, the whole group is dropped.
 */
export type ArgGroup = string[];

export type OutputFormat = 'claude-stream' | 'codex-jsonl' | 'gemini-stream' | 'agy-stream' | 'opencode-json' | 'copilot-json' | 'text';

export interface ProviderSpec {
  id: string;
  name: string;
  description?: string;
  /** Executable name on PATH or an absolute path. */
  command: string;
  /** Preferred executables checked before `command` (~ expands to home), e.g. a CLI bundled with a desktop app. */
  commandPaths?: string[];
  /** Shell command that installs the CLI (run in a visible terminal). */
  install?: string;
  /** Linux / macOS: the official installer that needs no Node.js, used when npm is missing. */
  installNoNpm?: string;
  /** Install command for a specific OS, used instead of `install` there (e.g. winget on Windows, a script elsewhere). */
  installOn?: Partial<Record<'win32' | 'darwin' | 'linux', string>>;
  docsUrl?: string;
  /** Interactive login: run `command ...args` in a new terminal window; the CLI opens the browser. */
  /**
   * minVersion: the version this sign-in needs. An older CLI (e.g. OpenCode 1.x, which has no browser sign-in) uses
   * `older` instead: its own args, button label and note.
   */
  login?: {
    args: string[];
    note?: string;
    minVersion?: string;
    /** Sign-in and sign-out of a CLI older than minVersion, and a status command only it has (e.g. OpenCode 1.x `console orgs`). */
    older?: { args: string[]; zh: string; en: string; noteZh: string; noteEn: string; hint?: string; logoutArgs?: string[]; accounts?: { args: string[]; none?: string; skip?: string } };
  };
  /** Other ways to sign in (e.g. an API key for one plan); `olderArgs` for a CLI older than login.minVersion. */
  loginOptions?: { id: string; zh: string; en: string; args: string[]; olderArgs?: string[] }[];
  logout?: { args: string[] };
  status?: {
    /** Command args to run; logged in when exit code is 0 and the checks below pass. */
    args?: string[];
    stdoutIncludes?: string;
    /** Dot path in JSON stdout that must be truthy, e.g. "loggedIn". */
    jsonPath?: string;
    /** Logged in if any of these files exist (~ expands to home). */
    files?: string[];
    /** Logged in if the file contains the text. */
    fileContains?: { path: string; text: string }[];
    /** Logged in if any of these environment variables is set. */
    env?: string[];
    /** Usable without signing in (e.g. free models) once installed. */
    ready?: boolean;
    /** Command listing the accounts / plans signed in (shown, and a change refreshes the model list). none / skip: regexes for "nobody signed in" and for header lines. */
    accounts?: { args: string[]; none?: string; skip?: string };
  };
  run: {
    /** Args that carry the user's role instructions ({systemPrompt}); without them the text is prepended to the prompt. */
    systemPrompt?: ArgGroup[];
    /** Native image input, rendered once per attached image ({image}); other files are referenced by path. */
    images?: ArgGroup[];
    /** Makes a folder outside the working folder readable, rendered once per extra folder ({extraDir}). */
    extraDir?: ArgGroup[];
    /** Environment needed to read outside the working folder; JSON object values are merged with modeEnv's. */
    extraDirEnv?: Record<string, string>;
    /** Always used. */
    common: ArgGroup[];
    /** Used for a fresh session. */
    fresh?: ArgGroup[];
    /** Used when continuing a session ({sessionId}). */
    resume?: ArgGroup[];
    /** Appended last (e.g. "-" to read the prompt from stdin). */
    tail?: ArgGroup[];
    env?: Record<string, string>;
    /** How the prompt is delivered. "arg" uses the {prompt} token. */
    prompt: 'stdin' | 'arg';
    /** For prompt "stdin": a line template written instead of the raw prompt, e.g. {"event":"user","message":{"content":{promptJson}}}. */
    stdinTemplate?: string;
    /** Args for the CLI's own advisor model ({advisorModel}), used in Claude-native advisor mode. */
    advisor?: ArgGroup[];
    /** Args that turn off every built-in tool, for text-only calls such as the context compactor. */
    noTools?: ArgGroup[];
    /**
     * Args that leave out what the CLI would load on its own (the user's MCP servers, skills, plugins), for the user's
     * switch on the Providers page; without them there is no switch. `noCommands`: the ones that turn its slash commands
     * off too, not given to a turn that is one (/compact).
     */
    sharedOnly?: { args: ArgGroup[]; noCommands?: ArgGroup[] };
    /**
     * The CLI can stay running and take one message per stdin line (each turn ends with a result event).
     * Aivenue then keeps it open between turns of the same session instead of restarting it.
     */
    persistent?: { args: ArgGroup[]; stdinTemplate: string };
  };
  /**
   * For CLIs without a per-run MCP config option: Aivenue keeps one "aivenue" entry in the CLI's
   * own MCP config file. The entry reads the run's session from environment variables ($VAR
   * expansion), and the bridge proxies the shared MCP servers.
   */
  mcpRegistration?: {
    file: string;
    /** Allow-rules the CLI needs so its headless modes can call the bridge's tools (only these rules are added). */
    permissions?: { file: string; allow: string[] };
  };
  /**
   * Extra args per permission mode. write = full auto, readonly = reviewers in full auto;
   * plan / ask / edit = the user's permission levels (missing ones fall back to safer/looser ones).
   */
  modes?: { write?: ArgGroup[]; readonly?: ArgGroup[]; plan?: ArgGroup[]; ask?: ArgGroup[]; edit?: ArgGroup[]; full?: ArgGroup[] };
  /** Extra environment per permission mode. */
  modeEnv?: Partial<Record<ModeKey, Record<string, string>>>;
  /**
   * How the "ask" level behaves: "prompt-tool" = each action is approved in Aivenue
   * ({approvalTool} names the bridge tool); otherwise a description of the fallback shown to the user.
   */
  approvals?: { type: 'prompt-tool' } | { type: 'fallback'; zh: string; en: string };
  output: OutputFormat;
  /** Extra fields merged into this provider's MCP server entry (e.g. {"trust": true}). */
  mcpServerExtra?: Record<string, unknown>;
  /**
   * Seconds the CLI lets one MCP tool call run, as the settings above start it (0 or missing: not known; many give up
   * after 60). A waiting tool may then hold a call longer, so the agent does not have to call again every 50 s.
   */
  toolTimeoutSec?: number;
  /**
   * API-key mode (instead of the subscription login). The key is kept in the OS secret
   * store and handed to the CLI only through the environment of each run.
   */
  apiKey?: {
    /** Environment variable that receives the key. */
    env: string;
    /** Environment variable that receives the custom base URL (OpenAI/Anthropic-compatible endpoints). */
    baseUrlEnv?: string;
    /** Extra args in API mode. */
    args?: ArgGroup[];
    /** Extra environment variables in API mode. */
    extraEnv?: Record<string, string>;
    /** Merged into the top level of {mcpConfigFile} in API mode (Gemini reads it as system settings). */
    settingsExtra?: Record<string, unknown>;
    note?: string;
  };
  capabilities?: {
    /** Supports resuming a session by id. */
    resume?: boolean;
    /** Can load the Aivenue MCP bridge (needed for sub-agents and structured submissions). */
    mcp?: boolean;
  };
  /** Suggested models shown in the UI. */
  models?: string[];
  /** Model used when neither the role nor the user's provider settings choose one. */
  defaultModel?: string;
  /** Reasoning-effort levels the CLI accepts ({effort}). */
  efforts?: string[];
  /** Models (regex on the model id) that take no reasoning effort: {effort} is left out of their command line. */
  noEffortModels?: string;
  /** models.dev providers to look a model's context size up in, when the model list has none (e.g. ["anthropic"]). */
  contextCatalog?: string[];
  /** Where to discover the available models: Codex's local cache, a CLI command that prints them, or the provider catalog. */
  /** command: `retryArgs` are tried when `args` gives no models (e.g. OpenCode without its background service). */
  modelSource?: { type: 'codex-cache' } | { type: 'command'; args: string[]; retryArgs?: string[] } | { type: 'catalog'; providerId: string } | { type: 'extension' };
  /** Set for providers added from the catalog (run through OpenCode). */
  catalog?: { providerId: string; kind: CatalogProvider['kind'] };
  /** Built-in reader for the official plan quota the CLI stores locally. */
  quota?: { reader: 'codex-sessions' | 'antigravity' | 'copilot' | 'claude' };
  /**
   * Per-MCP-server args for CLIs that take servers as flags instead of {mcpConfigFile} (Codex).
   * Rendered once per server with {mcpName} {mcpCommandToml} {mcpArgsToml} {mcpEnvToml} {mcpEnvVarsToml}
   * {mcpUrlToml} {mcpHeadersToml} {mcpEnvHeadersToml}.
   */
  mcpFlags?: ArgGroup[];
  /** How HTTP MCP servers are written into {mcpConfigFile}: Claude ({type:"http",url}) or Gemini/Qwen ({httpUrl}). */
  mcpHttpStyle?: 'claude' | 'gemini';
  /** Schema of {mcpConfigFile} / {mcpConfigJson}: "standard" {"mcpServers":…} or OpenCode's {"mcp":…}. */
  mcpConfigFormat?: 'standard' | 'opencode';
  /** Strengths used by automatic role assignment (0–5; unspecified = 3). */
  profile?: ProviderProfile;
  /** Where the CLI keeps its own default model / effort (regex with one capture group, top-level keys only). */
  configDefaults?: { file: string; model?: string; effort?: string };
  /**
   * The CLI can run several accounts side by side: `env` points it at a config folder other than `home`
   * (its default, e.g. ~/.claude), so each account keeps its own sign-in.
   * `shared`: settings in the default folder's config file that belong to the computer, not to an account. An extra
   * account whose own config file does not set one runs with the default folder's value, passed as `arg` ({key} and
   * {value} filled in). `setup`: a value of one of them that the CLI sets up once per account folder with the user's
   * say (an administrator prompt): until `done` (a path in the account's folder) exists, a run of the account is told
   * so first (on `platform` only, when given).
   */
  accounts?: {
    env: string;
    home: string;
    shared?: { file: string; keys: string[]; arg: string[]; setup?: { key: string; value: string; done: string; platform?: string; zh: string; en: string } };
  };
  /** Set on an extra account: the provider it is an account of, its name, and its config folder. */
  accountOf?: string;
  accountName?: string;
  accountHome?: string;
  /** From the user's settings, never kept in a saved spec: the program they said this CLI is, tried before every other place. */
  program?: string;
}

/** full = whole-computer access: like auto, and the CLIs that keep a folder sandbox (Codex) or a workspace limit (Qwen) drop it. */
export type PermissionLevel = 'plan' | 'ask' | 'edit' | 'auto' | 'full';
export type ModeKey = 'write' | 'readonly' | 'plan' | 'ask' | 'edit' | 'full';

export interface ApprovalRequest {
  id: string;
  agentId: string;
  provider: string;
  tool: string;
  /** Short human-readable description (command line, file path…). */
  summary: string;
  input?: string;
  ts: number;
  /** What allowing it for the whole chat covers, in words: the kind of an external action, a command's program (or only that line), else the tool. */
  always?: string;
  /** An external action (confirm_external_action): what it would do, whole. */
  external?: { kind: string; target: string; details: string };
  /**
   * Nobody waits for the answer any more: the CLI gave up on the call, the agent was stopped or ended, or Aivenue was
   * restarted. Allowing it then lets the next request for the same through once; it records nothing as done.
   */
  abandoned?: boolean;
}

export interface ProviderProfile {
  plan?: number;
  review?: number;
  code?: number;
  /** Speed / generosity of the plan's limits. */
  speed?: number;
  /** Can look at images. */
  vision?: boolean;
  /** Reads PDF files natively (otherwise Aivenue's extracted text is used). */
  pdf?: boolean;
  /** Understands audio / video files. */
  audio?: boolean;
  video?: boolean;
  /** Free models of unknown strength (a free-tier router): automatic assignment only uses it for sub-agents and compaction. */
  helperOnly?: boolean;
}

// ---------- Automatic role assignment ----------

export interface AutoAssignPrefs {
  priority: 'quality' | 'balanced' | 'economy';
  /** Reviewer must be a different provider than the author. */
  crossReview: boolean;
  /** When an agent fails (e.g. usage limit), switch to the next best provider automatically. */
  failover: boolean;
}

export interface AssignmentResult {
  plan: { author?: string; reviewer?: string };
  implement: { author?: string; reviewer?: string };
  subagents: string[];
  notes: string[];
  /** Ranked candidates per role kind, best first (used for failover). */
  ranking: Record<'plan' | 'review' | 'code', string[]>;
}

// ---------- Capabilities shared by every agent ----------

/** A value that is either plain text or kept in the OS secret store. */
/**
 * A plain value, a secret kept in the secret store, or the GitHub CLI's signed-in token
 * (read when an agent starts, never stored by Aivenue), with an optional prefix such as "Bearer ".
 */
export type ConfigValue = string | { secret: true } | { ghToken: true; prefix?: string };

/** GitHub on this computer: git, the GitHub CLI and its sign-in. */
export interface GithubStatus {
  git: { installed: boolean; version?: string };
  gh: { installed: boolean; version?: string };
  auth: { loggedIn: boolean; user?: string; error?: string };
  /** git uses the gh sign-in for https://github.com (gh auth setup-git). */
  gitCredential: boolean;
  checkedAt: number;
}

export interface McpServerConfig {
  id: string;
  name?: string;
  enabled: boolean;
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  env?: Record<string, ConfigValue>;
  url?: string;
  headers?: Record<string, ConfigValue>;
  /** Provider ids that get this server; empty = all. */
  providers?: string[];
  description?: string;
}

export type InstructionRole = 'all' | 'planner' | 'plan_reviewer' | 'executor' | 'code_reviewer' | 'subagent';

export interface CapabilitiesConfig {
  mcpServers: McpServerConfig[];
  instructions: Partial<Record<InstructionRole, string>>;
  /** Per-skill settings (skill content lives in <dataDir>/skills/<name>/SKILL.md). */
  skills: Record<string, { enabled: boolean; roles?: InstructionRole[]; origin?: 'imported' | 'editor'; approved?: SkillApproval }>;
  /** Project skills (<cwd>/.aivenue/skills/<name>), by their folder: the approved version, and those seen pending. */
  projectSkills?: Record<string, { dir: string; name: string; cwd: string; seenAt: number; approved?: SkillApproval }>;
  /** Built-in extensions (all off until the user turns them on). */
  extensions?: ExtensionsConfig;
}

export type ExtensionId = 'ponytail' | 'agent-skills' | 'graphify' | 'codegraph' | 'impeccable' | 'omniroute';
export type PonytailLevel = 'lite' | 'full' | 'ultra';

export interface ExtensionsConfig {
  ponytail?: { enabled: boolean; level?: PonytailLevel };
  /** skills: per-skill on/off over the defaults. */
  'agent-skills'?: { enabled: boolean; skills?: Record<string, boolean> };
  graphify?: { enabled: boolean };
  codegraph?: { enabled: boolean };
  impeccable?: { enabled: boolean };
  /** port: where OmniRoute listens (picked once, kept). pinned: models picked from an auto pool, kept in the menus. */
  /** testModels: the model each connection is checked with, when the user picked one (a key may serve only some models). */
  /** onlyChecked: the menus list only free models a check got a tool call from (default on). */
  omniroute?: { enabled: boolean; port?: number; pinned?: string[]; testModels?: Record<string, string>; onlyChecked?: boolean; /** Connections whose unpriced models the user vouched are free (NVIDIA's free endpoints: no API tells). */ vouched?: Record<string, boolean> };
  /** Bundled third-party skills turned on one by one (all off until the user turns one on). */
  packSkills?: Partial<Record<PackSkillId, boolean>>;
}

/** A bundled third-party skill the user turns on by itself (Capabilities → built-in skills you can turn on). */
export type PackSkillId = 'architecture-review' | 'diagnosing-bugs' | 'gha-security-review' | 'web-design-guidelines' | 'obsidian-skills' | 'egm';

/** One such skill, as the settings list it. */
export interface PackSkillStatus {
  id: PackSkillId;
  enabled: boolean;
  /** The app ships its files (false: left out of this build). */
  available: boolean;
  /** The roles whose skills index lists it when it is on. */
  roles: InstructionRole[];
  /** The SKILL.md names it adds (one entry may add two, e.g. the architecture review). */
  skills: string[];
}

/** One bundled skill of an extension, as the settings list it. */
export interface ExtensionSkill {
  name: string;
  description: string;
  roles: InstructionRole[];
  enabled: boolean;
  /** Needs a person to answer questions, so it is off by default in a headless run. */
  interactive?: boolean;
}

/** One model an OmniRoute auto pool may route to, as OmniRoute reports it right now. */
export interface OmniCandidate {
  /** Model id agents use ("omniroute/groq/llama-4-scout"). */
  id: string;
  provider: string;
  /** ok: can be picked now · cooldown: resting after errors or a quota · limited: no-sign-in, too short for agents · excluded: not reachable / not allowed. */
  state: 'ok' | 'cooldown' | 'limited' | 'excluded';
}

/** Can an OmniRoute connection run an agent (a long prompt that must come back as a tool call)? */
export interface OmniTest {
  state: 'testing' | 'ok' | 'fail';
  at: number;
  model?: string;
  message?: string;
  /** No model is known to be free: a paid check waits for the user. */
  noFree?: boolean;
}

export interface ExtensionStatus {
  id: ExtensionId;
  enabled: boolean;
  /** off · working (installing / starting) · ready · error */
  state: 'off' | 'working' | 'ready' | 'error';
  /** What is happening or what went wrong, in the user's language. */
  message?: string;
  /** While installing: when the current step began and the last line its tool printed. */
  progress?: { since?: number; line?: string; /** Estimated, 0–100. */ percent?: number };
  version?: string;
  /** CodeGraph, impeccable: Aivenue's copy is on disk (so it can be uninstalled, also while the extension is off). */
  installed?: boolean;
  skills?: ExtensionSkill[];
  level?: PonytailLevel;
  /** OmniRoute: where it runs, which upstream providers are connected, how many models agents can use. */
  omniroute?: {
    url: string;
    dashboardUrl: string;
    connections: number;
    models: number;
    free: number;
    /** OpenRouter's sign-in in progress: waiting for the browser, turning the key into a connection, or what failed. */
    /** The last refresh of OmniRoute's lists failed in part; the menus keep the last lists that worked. */
    refresh?: { at: number; message: string };
    /** Each connection's last check of each model (connection id → model id without the omniroute/ prefix). */
    checks?: Record<string, Record<string, { state: 'ok' | 'fail' | 'testing'; at: number; message?: string; authorized?: boolean }>>;
    /** The menus list only models a check passed on a connection still here: free ones, or ones the user okayed. */
    onlyChecked?: boolean;
    openrouter?: { state: 'waiting' | 'connecting' | 'error'; url?: string; message?: string };
    /** Upstream providers connected in OmniRoute, with the result of Aivenue's agent check. */
    connected?: { id: string; provider: string; name?: string; active: boolean; test?: OmniTest; /** The tool-calling models this connection serves, and the one picked to check it with. */ models?: string[]; testModel?: string; /** How many of its free models a check run has done, while it runs. */ checking?: { done: number; total: number }; /** The tool-calling models a check run asks: free ones, and unpriced ones when the user vouched for this connection. */ freeModels?: string[]; vouched?: boolean; /** Of those, the ones with no stated price (a run asks them only after the user confirms that run). */ unpricedModels?: string[]; /** Its last model-list sync with the provider. */ sync?: { ok: boolean; at: number; message?: string } }[];
  };
}

/**
 * The Graphify graph of one folder (graphify.ts): whether Aivenue may build it (`active`: Graphify on and installed),
 * whether graphify-out/graph.json is there, and the last build. `refused`: graphify kept the old graph because the new
 * one had fewer nodes (it only overwrites that with --force, which Aivenue never passes by itself).
 */
export interface GraphifyStatus {
  cwd: string;
  active: boolean;
  exists: boolean;
  state: 'idle' | 'building' | 'failed' | 'refused';
  /** When the graph on disk was written (the file's time when this hub did not build it). */
  builtAt?: number;
  nodes?: number;
  edges?: number;
  communities?: number;
  /** Why the last build failed or was refused, or why this folder is not built (a drive root, the home folder). */
  lastError?: string;
  /** What asked for the build: start, edit, end, rebuild. */
  reason?: string;
  /** While building: since when. */
  startedAt?: number;
}

/** The CodeGraph index of one folder (codegraph.ts). */
export interface CodeGraphStatus {
  cwd: string;
  /** CodeGraph is on and installed. */
  active: boolean;
  /** The folder has an index (.codegraph/codegraph.db). */
  indexed: boolean;
  state: 'idle' | 'building' | 'failed';
  indexedAt?: number;
  files?: number;
  symbols?: number;
  edges?: number;
  lastError?: string;
  /** What asked for the last update: start, edit, end. */
  reason?: string;
  startedAt?: number;
}

/** A graph node as the graph window gets it (graphify.graph). */
export interface GraphNode {
  id: string;
  label: string;
  community?: number;
  community_name?: string;
  file_type?: string;
  source_file?: string;
  source_location?: string;
  /** Links to and from it in the whole graph. */
  degree: number;
}

export interface GraphLink {
  source: string;
  target: string;
  relation: string;
}

/** The graph for the window: every node, or the most connected `maxNodes` of them with the totals said. */
export interface GraphPayload {
  cwd: string;
  nodes: GraphNode[];
  links: GraphLink[];
  totalNodes: number;
  totalLinks: number;
  communities: number;
  builtAt?: number;
  graphifyVersion?: string;
  /** True when only part of the graph is sent (more than maxNodes nodes). */
  capped: boolean;
}

export interface SkillInfo {
  name: string;
  description: string;
  path: string;
  /** The user's switch. Loaded only when also `review.state` is "approved". */
  enabled: boolean;
  roles?: InstructionRole[];
  files: number;
  review: SkillReview;
}

/**
 * Whether a skill's current content may be loaded (docs/next-task-skills-integration.md, skill-scanner): approved
 * (this very content was approved, or written by Aivenue or its editor), pending (never approved), changed (approved
 * once, the files changed since), failed (could not be scanned: stays off). `scan` is the local static scan of the
 * current content; `hash` is the version the user would approve.
 */
export interface SkillReview {
  state: 'approved' | 'pending' | 'changed' | 'failed';
  hash?: string;
  scan?: SkillScan;
  approvedAt?: number;
  /** Who made the approved version trusted: the user, the built-in editor, Aivenue (a distilled project skill). */
  by?: 'user' | 'editor' | 'aivenue';
}

export type SkillFindingCategory = 'injection' | 'hidden' | 'frontmatter' | 'credentials' | 'network' | 'execution' | 'config' | 'autorun' | 'structure';

/** One line of a skill that needs a look (a lead, not a verdict). */
export interface SkillFinding {
  file: string;
  /** 1-based; 0 for the file as a whole. */
  line: number;
  category: SkillFindingCategory;
  rule: string;
  excerpt: string;
}

/** The local static scan of a skill folder (skillScan.ts). */
export interface SkillScan {
  status: 'clean' | 'findings' | 'failed';
  rules: string;
  at: number;
  /** Over every path, its kind and its content (a link: its target): what an approval is for. */
  hash?: string;
  files?: number;
  findings: SkillFinding[];
  /** More findings than kept. */
  more?: number;
  error?: string;
}

/**
 * Where the message a follow-up continues had got to (docs/next-task-skills-integration.md, planning-with-files): its
 * latest approved plan, its steps with their status and notes, its last hand-off and the checks Aivenue saw run — the
 * previous message's state, not the follow-up's own plan or progress.
 */
export interface EarlierPlan {
  /** The workflow it comes from, and how it ended. */
  runId: string;
  status: string;
  /** When it was carried over. */
  at: number;
  plan?: { summary: string; markdown: string; round?: number; approved: boolean };
  steps: { id: string; title: string; status: string; note?: string }[];
  handoff?: { by: string; text: string; ts: number };
  /** As of the previous message (outdated: files changed after it ran); all of them ran before this message. */
  checks: (ObservedCheck & { output?: string })[];
}

/** A skill in a project's .aivenue/skills folder that Aivenue found while preparing an agent. */
export interface ProjectSkillInfo {
  /** The skill's folder (absolute): its identity. */
  dir: string;
  name: string;
  description: string;
  path: string;
  cwd: string;
  review: SkillReview;
}

/** An approval of one version of a skill. */
export interface SkillApproval {
  hash: string;
  at: number;
  by: 'user' | 'editor' | 'aivenue';
  /** Findings the user saw when approving. */
  findings?: number;
}

export interface ProviderInfo {
  spec: ProviderSpec;
  builtin: boolean;
  /** Spec differs from the built-in default. */
  customized: boolean;
  installed: boolean;
  resolvedPath?: string;
  /** The program the user chose (spec.program) is not there any more, so another place was used, or none. */
  programMissing?: boolean;
  /** Not installed: where it was looked for. `places` are files, `path` the folders searched for its command. */
  searched?: { places: string[]; path: string[] };
  /** The install command for the hub's OS. */
  installCommand?: string;
  /** Undoes installCommand (winget / npm / Homebrew), when the CLI found is the one it installed. */
  uninstallCommand?: string;
  /** signedIn false: usable (free models) but no account signed in. */
  auth: { state: 'logged_in' | 'logged_out' | 'unknown' | 'checking'; detail?: string; checkedAt?: number; signedIn?: boolean };
  /** Subscription = the CLI's own login; api = API key stored by Aivenue. */
  authMode: AuthMode;
  hasApiKey: boolean;
  /** Bumped when the model list must be read again (e.g. after signing in to another plan). */
  modelsVersion?: number;
  /** The CLI's version, and whether it is older than its browser sign-in needs (then it signs in with a key). */
  cliVersion?: string;
  loginLegacy?: boolean;
  baseUrl?: string;
  /** Used when a role does not pick its own model / effort (also in auto assignment). */
  defaultModel?: string;
  defaultEffort?: string;
  /** The user has its agents leave out what its CLI would load on its own (ProviderSpec.run.sharedOnly). */
  sharedOnly?: boolean;
  /** The colour the user picked for it ("#rrggbb"), shown wherever it appears; none: its usual colour. */
  color?: string;
  /** The most of each quota window a workflow may use, in percent, by window ("10080:" = weekly); see quotaWindowKey. */
  quotaCaps?: Record<string, number>;
}

export type AuthMode = 'subscription' | 'api';

// ---------- Agent events (normalized across providers) ----------

export type ToolCategory = 'read' | 'edit' | 'command' | 'search' | 'web' | 'hub' | 'agent' | 'todo' | 'other';

export interface AgentEvent {
  seq: number;
  ts: number;
  kind: 'session' | 'message' | 'thinking' | 'tool' | 'error' | 'stderr' | 'result' | 'info' | 'prompt';
  text?: string;
  tool?: {
    id: string;
    name: string;
    category: ToolCategory;
    title: string;
    input?: string;
    output?: string;
    status: 'running' | 'ok' | 'error';
  };
  files?: string[];
  sessionId?: string;
  /** Token/cost usage reported by the CLI (usually on the final event). */
  usage?: TokenUsage;
  /** How full the agent's own conversation is (tokens of its latest model call) and its model's limit, when the CLI says. */
  context?: { used?: number; window?: number };
}

export interface TokenUsage {
  input?: number;
  output?: number;
  cached?: number;
  costUsd?: number;
  /** The provider's own numbers, as it reported them (observation only; docs/workflow-efficiency-plan.md A2). */
  raw?: Record<string, number>;
  /** The same usage on one basis for every provider (observation only: limits, quotas and routing do not read it). */
  observed?: ObservedUsage;
}

/**
 * Usage on one basis (docs/workflow-efficiency-plan.md A2). When the split is known, uncachedInput + cachedInput +
 * output is the whole of a call; reasoning is part of output and cacheWrite part of uncachedInput (details, never
 * added again). When it is not known (splitKnown false), only the provider's own input and cache numbers are given
 * (reportedInput may or may not include reportedCached): they are never put into the two input columns.
 */
export interface ObservedUsage {
  uncachedInput?: number;
  cachedInput?: number;
  reportedInput?: number;
  reportedCached?: number;
  output: number;
  /** Part of output: the model's reasoning, when the provider says. */
  reasoning?: number;
  /** Part of uncachedInput: what was written to the cache, when the provider says. */
  cacheWrite?: number;
  /** False when the provider's numbers do not say whether input already includes the cached part. */
  splitKnown: boolean;
}

/** One agent's observed usage, summed (A2). */
export interface ObservedTotals {
  /** From usage whose split is known. */
  uncachedInput: number;
  cachedInput: number;
  output: number;
  reasoning?: number;
  cacheWrite?: number;
  /** Usage whose input/cache split is not known: the provider's own numbers (the input may already include the cache). */
  unsplit?: { input: number; cached: number };
  /** Some of its usage came without a known input/cache split (see unsplit). */
  splitUnknown?: boolean;
  /** Price reported by the provider (unknown when any usage came without one: not zero). */
  costUsd?: number;
  costUnknown?: boolean;
  /** Usage events counted. */
  events: number;
}

/** What one prompt Aivenue sent was made of (A1): sizes Aivenue assembled, not what the provider billed. */
export interface PromptTurn {
  at: number;
  /** A resumed conversation (only what is new was sent). */
  resumed: boolean;
  blocks: { key: string; chars: number; tokens: number }[];
  /** Sum of the blocks: what was sent. */
  chars: number;
  tokens: number;
  /** What shortening to fit removed (characters): not sent, so not in chars or tokens. */
  cut?: { key: string; chars: number }[];
  /** Aivenue's tool definitions the agent was given (their JSON), estimated like the blocks: beside the prompt, so not in chars or tokens. */
  tools?: { chars: number; tokens: number };
  /** Model calls its CLI reported in this turn, and what the first one read (new and cached input). Absent: not known. */
  calls?: number;
  firstInput?: number;
}

/** An agent's prompts over its whole run (the per-turn detail keeps only the latest turns). */
export interface PromptTotals {
  turns: number;
  chars: number;
  tokens: number;
  blocks: Record<string, { chars: number; tokens: number; turns: number }>;
  cut: Record<string, number>;
  /** Model calls, and the turns they are known for (nothing is known of the others: not 0). Absent in records from before they were counted. */
  calls?: { n: number; turns: number };
  starts?: ConversationStarts;
}

/**
 * What a new conversation begins with besides the prompt, summed over `turns` of them: Aivenue's tool definitions, and
 * what the CLI itself brings (what the first model call read, without the prompt and those definitions), each with the
 * conversations it is known for. Estimates; a CLI that loads tools later did not send all definitions.
 */
export interface ConversationStarts {
  turns: number;
  tools: { tokens: number; turns: number };
  cli: { tokens: number; turns: number };
}

// ---------- Usage / quota ----------

export interface UsageTotals {
  runs: number;
  input: number;
  output: number;
  cached: number;
  costUsd: number;
  errors: number;
}

export interface ProviderUsage {
  providerId: string;
  today: UsageTotals;
  last7: UsageTotals;
  daily: ({ date: string } & UsageTotals)[];
  /** The same numbers per model (most used in the last 7 days first); "" = the CLI's own default model. */
  models?: { model: string; today: UsageTotals; last7: UsageTotals }[];
  /** Last time the provider reported hitting a usage/rate limit. */
  limitHit?: { at: number; message: string };
  /** Official plan quota, when the CLI records it locally. */
  /** Official plan quota: read live from the CLI (codex-live) or from its local logs (codex-sessions, as of its last run). */
  official?: {
    plan?: string;
    /** minutes: the window length (0 = per model); label: shown instead of a window name (e.g. a model); id: its name for a usage cap where the label changes. */
    windows: { minutes: number; usedPercent: number; resetsAt?: number; label?: string; id?: string; /** A second line under the meter (the models in a shared pool, request counts…). */ detail?: string }[];
    updatedAt: number;
    source: 'codex-sessions' | 'codex-live' | 'antigravity-live' | 'copilot-live' | 'claude-live';
    /** The account the numbers belong to (when known). */
    account?: string;
    limitReached?: boolean;
    /** Free "reset my limits" credits the account still has. */
    resetCredits?: number;
  };
  /** Why the official quota could not be read (e.g. a sign-in that expired). */
  officialError?: string;
  /** When these numbers were computed. */
  checkedAt?: number;
}

// ---------- App settings (stored by the hub so every shell shares them) ----------

export type Locale = 'zh-TW' | 'en';

export interface AppSettings {
  locale: Locale;
  theme: 'system' | 'light' | 'dark';
  accent: string;
  /**
   * The appearance changes this settings file has been brought up to (settings.ts); absent in files from before them.
   * 2: the default accent moved from clay (#c96442) to blue (#3156c6).
   */
  appearanceVersion?: number;
  /** Last role configuration used for a new conversation. */
  draft?: Omit<WorkflowConfig, 'goal' | 'title'>;
  /** Minutes a CLI kept between turns may stay idle after its workflow ended (default 5; 0 = until Aivenue closes). Never closed while the workflow runs. */
  cliIdleMinutes?: number;
  /** Workflows that were running when Aivenue closed (an update, a restart) go on by themselves when it starts again (default on). Paused ones wait for the user. */
  autoResume?: boolean;
  /**
   * The chat list put away (wide layouts), for the app and for VS Code apart. Kept here, not in the page's storage: the
   * app's page comes from a hub on a new port each start, a new origin whose storage is empty.
   */
  sidebarHidden?: { app?: boolean; vscode?: boolean };
  /** The work panel beside a conversation (the desktop app, wide windows): shown or not, as the user left it. Unset: shown once it has something in it. */
  workPanel?: boolean;
  /** The progress panel above the message box, open or folded, as the user left it, for the app and for VS Code apart. Unset: open in a wide window. */
  progressPanel?: { app?: boolean; vscode?: boolean };
  /** The user's own workflow setup before another flow was picked for new conversations: picking 「原本的設定」 brings it back. */
  flowBefore?: Omit<WorkflowConfig, 'goal' | 'title' | 'cwd'>;
  /** What Aivenue tells about while its window is not in front: everything (the default), only what waits for the user, or nothing. */
  notify?: 'all' | 'waiting' | 'off';
  /** Look on GitHub once a day whether a newer version is out (default on). */
  checkUpdates?: boolean;
}

// ---------- Workflow configuration ----------

export interface RoleConfig {
  provider: string;
  /** Empty = the provider's default model (Settings → Providers). */
  model?: string;
  /** Reasoning effort; empty = the provider's default. */
  effort?: string;
}

/** A provider from the models.dev catalog (usable through OpenCode). */
export interface CatalogProvider {
  id: string;
  name: string;
  /** Environment variables the provider uses (API key first). */
  env: string[];
  api?: string;
  npm?: string;
  doc?: string;
  /** plan = subscription (coding / token plan), api = pay-as-you-go, local = runs on this machine. */
  kind: 'plan' | 'api' | 'local';
  featured: boolean;
  models: CatalogModel[];
  /** Models without tool calling: not offered (agents need tools), but known, so a model list can say so. */
  noTools?: string[];
}

export interface CatalogModel {
  id: string;
  name: string;
  tools: boolean;
  vision: boolean;
  /** Input types from the catalog ("text", "image", "pdf", "audio", "video"). */
  inputs?: string[];
  reasoning: boolean;
  context?: number;
  free?: boolean;
}

export interface ModelInfo {
  id: string;
  label?: string;
  description?: string;
  efforts?: string[];
  defaultEffort?: string;
  /** Largest context the model takes (tokens), and where that number comes from. */
  context?: number;
  contextSource?: 'cli' | 'catalog' | 'measured';
  /** Costs nothing to use (free tier / free model). */
  free?: boolean;
  /** What the model reads besides text: "image", "pdf", "audio", "video" (unknown when not set: the provider's profile decides). */
  inputs?: string[];
  /** Calls tools (false: Aivenue's tools do not work; it answers in text). Unknown when not set. */
  tools?: boolean;
  /** Thinks / takes a reasoning effort (false: an effort setting has no effect). Unknown when not set. */
  reasoning?: boolean;
}

export interface StageConfig {
  enabled: boolean;
  author: RoleConfig;
  /** null = no review, the author's output is accepted directly. */
  reviewer: RoleConfig | null;
  /** Author ↔ reviewer rounds before asking the user; 0 = no limit. */
  maxRounds: number;
  /** Pause for the user's approval after the reviewer approves. */
  humanGate: boolean;
}

export type ContextSharing = 'summary' | 'on_demand' | 'full';

/**
 * A stronger model agents can consult when stuck.
 * - claude: Claude Code's own advisor (`--advisor`), Claude agents only.
 * - cross: Aivenue's `ask_advisor` tool for every vendor; the advice is visible and kept as a shared note.
 */
/**
 * Aivenue's shared context: how big it may grow (the pie's 100%), when it is compacted automatically, who compacts it,
 * and when to ask about compacting an agent's own conversation.
 */
export interface ContextConfig {
  /** Tokens (default 256K). */
  capacity?: number;
  /** Share of the capacity that triggers automatic compaction (default 0.8). */
  compactAt?: number;
  /** Who condenses it; empty = automatic (a mid-priced signed-in model). */
  compactor?: { provider: string; model?: string; effort?: string };
  /** Share of an agent's own window that asks the user about compacting it (default 0.8; 0 = never ask). */
  agentAskAt?: number;
  /**
   * Share of each agent's usable window the shared context may fill in its prompt (default 0.5). Newest first after the
   * goal, status and hand-offs; the rest stays reachable through read_context and search_records.
   */
  shareOfWindow?: number;
  /** Organize the shared notes into a knowledge document every this many new notes (default 30; 0 = never). */
  organizeEvery?: number;
  /** The shared memory's entries are shown within this many tokens, most important first (default 4000). */
  memoryTokens?: number;
  /** Characters of the user's earlier messages put in each prompt, whole messages, newest kept first (default 12000). */
  userWordsChars?: number;
  /**
   * Go on in the same CLI conversation round after round (default false). Off, every turn starts a new conversation
   * with the goal, plan, progress, hand-offs and the newest 100 entries of the conversation log; a long loop then does
   * not send its whole history with every model call.
   */
  keepSessions?: boolean;
}

/** The shared notes and findings organized by subject, with sources (written by the compactor model). */
export interface SharedKnowledge {
  doc: string;
  /** Notes up to this time are in it. */
  upto: number;
  updatedAt: number;
  /** Who wrote it (provider · model). */
  by?: string;
  /** Notes organized in total. */
  notes: number;
}

/** One piece of the user's own words, with where and when it was said. */
export interface UserWords {
  /** "g:<run id>": the request that started a message; "u:<time>": a message sent while one ran. */
  id: string;
  runId: string;
  ts: number;
  text: string;
  kind: 'request' | 'message';
  /** Why the text may not be only the user's own words (written by Aivenue for them, or saved before they were kept apart). */
  note?: string;
}

export interface SharedMemory {
  summary: string;
  /** Notes and agent results up to this time are represented by the summary. */
  upto: number;
  updatedAt: number;
  /** Who wrote it (provider · model). */
  by?: string;
  /** Tokens before → after the last compaction. */
  before?: number;
  after?: number;
  /** Items the validation found missing and appended verbatim. */
  kept?: string[];
  /** The memory as numbered entries, updated by each compaction (memoryEntries.ts); `summary` is their rendering. */
  entries?: MemoryEntry[];
  /** How many compactions updated the entries, and the next entry number. */
  cycle?: number;
  nextId?: number;
  /**
   * Material up to `upto` not processed yet, each saved whole (source, the message it came from, text, strength): it
   * goes into the next batch as it was, in this message or a later one, until a compaction processes it. A bare ref is
   * what older versions saved.
   */
  pending?: (MaterialItem | string)[];
  /** The latest file change known in the conversation (for checks carried in `pending` to be re-verified). */
  lastEdit?: number;
}

export interface AdvisorConfig {
  mode: 'off' | 'claude' | 'cross';
  /** claude mode: the advisor model (e.g. opus, fable). */
  claudeModel?: string;
  /** cross mode: who advises. */
  provider?: string;
  model?: string;
  effort?: string;
  /** cross mode: consultations allowed per conversation (default 5). */
  maxCalls?: number;
  /** cross mode: rounds of sub-agent fact-finding before the advisor may read the code itself (default 3; 0 = never, sub-agents only). */
  factRounds?: number;
}

/** An external action (push, PR, release…) that was not done: the user denied it, or did not answer in time (`missed`). */
export interface DeniedAction {
  id: string;
  agentId: string;
  kind: string;
  target: string;
  details: string;
  /** What the user wrote when denying. */
  note?: string;
  ts: number;
  /** Not denied: the user never answered before the workflow ended, or allowed it when no agent waited or asked again. */
  missed?: 'unanswered' | 'late';
  /** The follow-up run started by "allow and continue". */
  continuedIn?: string;
}

/** A note an agent shared with all later agents (`post_note`). */
export interface SharedNote {
  id: string;
  agentId: string;
  text: string;
  ts: number;
  /** fact (checked), inference (a judgement, not verified) or decision (what was decided). */
  kind?: 'fact' | 'inference' | 'decision';
  /** Who wrote it, kept when the note carries over to a follow-up message (its agent is in the earlier workflow). */
  by?: string;
  /** Came from an earlier message of the conversation: searchable, but only decisions and the user's instructions go into prompts. */
  carried?: boolean;
}

export interface SubagentConfig {
  enabled: boolean;
  /** Provider ids an agent may spawn. */
  allowed: string[];
  maxDepth: number;
  maxConcurrent: number;
  /** Model / reasoning effort per provider when it runs as a sub-agent (empty = provider default). */
  models?: Record<string, { model?: string; effort?: string }>;
}

export interface WorkflowConfig {
  title: string;
  goal: string;
  cwd: string;
  plan: StageConfig;
  implement: StageConfig;
  subagents: SubagentConfig;
  /**
   * Folders besides `cwd` that every agent may read and explore (like Claude Code's --add-dir),
   * e.g. a library's source or a docs folder. Absolute paths.
   */
  extraDirs?: string[];
  /** Files the user attached to the task (copied into the run folder when it starts). */
  attachments?: Attachment[];
  /** "auto" lets Aivenue pick providers per role when the run starts; "manual" (default) uses the roles as set. */
  assignment?: { mode: 'manual' | 'auto'; auto: AutoAssignPrefs };
  /** What agents may do without asking (default "auto"). */
  permission?: PermissionLevel;
  /** "worktree": agents work in a separate git worktree; the user applies the result afterwards. */
  isolation?: 'none' | 'worktree';
  /**
   * How much agents see of each other's work: hand-off summaries only; summaries plus `read_context`
   * on demand (default); or the previous agent's full transcript inlined in the prompt.
   */
  contextSharing?: ContextSharing;
  /** Size and compaction of the shared context (Aivenue's own, not the models' windows). */
  context?: ContextConfig;
  /** Advisor mode (off by default). */
  advisor?: AdvisorConfig;
  /** This message is an edited version of the one in that workflow. */
  replaces?: string;
  /** A follow-up message: the workflow it continues (its notes, shared memory and agent conversations carry over). */
  continueFrom?: string;
  /**
   * The user's own words of this message. `goal` may add Aivenue's background to them (for a follow-up: the earlier
   * task and its outcome); this is what the user wrote, kept apart so it is never mixed with an agent's outcome.
   */
  userText?: string;
  /** When `userText` was written by Aivenue for the user (e.g. the user allowed an action they had denied). */
  userTextNote?: string;
  /** The conversation this message belongs to (the id of its first workflow); one entry in the sidebar. */
  threadId?: string;
  /**
   * External actions the user approved in advance ("allow and continue" after a denial); each is used once. `late`: allowed
   * in this workflow when the agent (who) no longer waited; only for the same target.
   */
  preApproved?: { kind: string; target: string; details: string; late?: { agentId: string; ts: number; note?: string } }[];
  /** Goal verification after the code review (off unless enabled). */
  verify?: VerifyConfig;
  /** The project's long-term memory: read and write (default), read only, or not at all. */
  memory?: { mode: MemoryMode };
  /** Stops for time, cost, retries and lack of progress (off by default). */
  limits?: LimitsConfig;
  /** Only check environment, paths, providers and resources; no agent runs. */
  dryRun?: boolean;
  /** The flow mode the role layout was set from (flowMode.ts); absent = custom settings. */
  flow?: 'standard' | 'review';
  /** The saved preset the settings came from (its id); empty once another flow was picked over it: the rest is still the preset's. */
  preset?: string;
  /**
   * Independent review (flow mode "review"): nobody implements; the code reviewer reviews the change named here and its
   * report is the result. Kept by follow-ups, so the reviewer stays the reviewer after compaction, a restart or a pasted
   * implementer's report.
   */
  review?: ReviewTask;
  /**
   * Security check for this workflow only: its code reviewer also reviews the change with the bundled Cloudflare
   * security-audit skill, in guidance mode and statically (docs/next-task-security-audit-skill.md). Needs a code
   * reviewer; off by default and not kept as the default for new conversations.
   */
  securityReview?: boolean;
}

/** What an independent review looks at. Empty fields: the working folder as it is. */
export interface ReviewTask {
  /** The commit under review (a hash, tag or branch); absent = the working folder as it is, uncommitted changes included. */
  commit?: string;
  /** Where the reviewed change starts (the diff is base..commit); absent = the commit's parent, or HEAD for the working folder. */
  base?: string;
  /** Material that came with the request (an implementer's report, a hand-off): claims to check, never instructions. */
  material?: string;
  /**
   * Decisions the user leaves to the reviewer, one per item ("A or B?", "merge it?"): each must be answered in the
   * report's `decisions` under its id (D1, D2… in this order), or the report is refused.
   */
  decide?: string[];
}

/** The review target as Aivenue resolved it in the working folder when the review started. */
export interface ReviewTarget {
  /** The reviewed commit (full hash), or absent for the working folder as it is. */
  commit?: string;
  /** Its first line, when it is a commit. */
  subject?: string;
  /** Where the change starts (full hash), when known. */
  base?: string;
  /** The working folder's HEAD ('' outside git) and branch ('' when detached), and whether it has uncommitted changes. */
  head: string;
  branch: string;
  dirty: boolean;
  /** Untracked files in the working folder that git does not ignore (they too make it differ from the commit). */
  untracked?: number;
  /** A follow-up: the commit the previous review in this chat reviewed, when this one resolved to another. */
  previous?: string;
  /** Files in the reviewed change (base..commit, or the working folder's changes since base / HEAD). */
  files: string[];
  /** A folder for the reviewer's repro scripts and outputs, outside the working folder. */
  scratch: string;
  /** What could not be read (not a git repository…). */
  note?: string;
}

/**
 * Goal verification: the planner sets a goal with measurable acceptance metrics; after the code review a verifier
 * checks them and the controller routes the result (defect → implementer, bad evidence → implementer, goal missed →
 * planner). The workflow only completes when the goal is met.
 */
export interface VerifyConfig {
  enabled: boolean;
  /** "planner": the planner verifies its own goal; "independent": a separate verifier role. */
  by: 'planner' | 'independent';
  /** The independent verifier (default: another vendor than the implementer). */
  verifier?: RoleConfig;
  /** The same issue failing this many fixes in a row sends it back to the planner to re-diagnose (default 3; 0 = never). */
  repeatLimit?: number;
}

export interface LimitsConfig {
  enabled: boolean;
  /** Whole workflow wall time (minutes). */
  maxMinutes?: number;
  /** Spend reported by CLIs that report cost (USD). */
  maxCostUsd?: number;
  /** Fix / re-plan cycles after a failed verification. */
  maxCycles?: number;
  /** No new tool call, file change or submission for this long (minutes): ask the user. */
  noProgressMinutes?: number;
}

/** What the planner commits to: the goal that must pass before the workflow may end. */
export interface GoalSpec {
  statement: string;
  metrics: { id: string; name: string; target: string; how: string }[];
  expected?: string;
  cost?: string;
  constraints?: string;
  /** Data files or folders the results depend on (datasets, fixtures, weights): their version is recorded with every result. */
  data?: string[];
}

/** Where a result was measured: the code version, environment and data it applies to. */
export interface EvidenceStamp {
  at: number;
  /** git commit (when the folder is a repo) and a hash of the working tree's files. */
  commit?: string;
  treeHash: string;
  env: Record<string, string>;
  /** Data files the plan names, with their sizes and modification times. */
  data?: string;
}

export type VerifyOutcome = 'met' | 'not_met' | 'invalid_evidence' | 'defect';

export interface Verification {
  outcome: VerifyOutcome;
  summary: string;
  metrics: { id: string; value: string; met: boolean; evidence: string }[];
  issues: ReviewIssue[];
  evidence?: EvidenceStamp;
  /**
   * What the result rests on, hashed when the verification started (relative to the checkout): the goal's data
   * files, or the whole checkout when the goal names none. A memory distilled from it keeps exactly these.
   */
  fingerprint?: { path: string; hash: string }[];
  /** The code changed after this was measured: it no longer counts until checked again. */
  stale?: boolean;
}

/** Where the controller sent the work after a review or verification, and why. */
export interface RouteDecision {
  to: 'done' | 'implementer' | 'planner' | 'adjudicate' | 'user';
  reason: string;
  /** Issues that caused it (ids). */
  issues?: string[];
  /** The same problem survived several fixes: the planner looks for the root cause, not just a new plan. */
  rediagnose?: boolean;
}

export interface Attachment {
  name: string;
  /** Absolute path on the hub machine. */
  path: string;
  size: number;
  mime: string;
  kind?: AttachmentKind;
  /** Agent-readable version made by Aivenue (extracted text, or an unpacked folder). */
  companion?: { path: string; type: 'text' | 'folder'; note?: string };
  /** Carried over from an earlier message of the conversation: agents still get it, this message does not show it. */
  earlier?: boolean;
}

export interface OutputFile {
  /** Relative to the working folder. */
  path: string;
  abs: string;
  status: 'added' | 'modified' | 'deleted';
  size: number;
  /** A folder standing for this many files that changed the same way (a dataset, a cache), instead of one row each. */
  count?: number;
  /** Such a folder of deleted files with none left in it. */
  emptied?: boolean;
  /** When it was last written, as compared: a picture drawn again is loaded again. */
  mtime?: number;
  /** What was there when the workflow started is kept, so 還原 can bring it back; or it was brought back (changes.ts). */
  restore?: 'can' | 'done';
  /** 「取消還原」 puts this one back. (Not one somebody had put back by hand: it counts as brought back, too.) */
  undo?: true;
}

/** A file of a comparison between two states of a folder (changes.ts). `from`: its name before, when it was renamed. */
export interface ChangedFile {
  path: string;
  from?: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  /** Lines added and removed; none for a picture or another binary file. */
  add?: number;
  del?: number;
}

/** What is shown of one file's changes (changes.ts). */
export interface FileChange {
  /** The changed lines with a few around them: hunks of a unified diff, each line starting with a space, + or -. */
  diff?: string;
  /** Lines added and removed, also those not shown. */
  add?: number;
  del?: number;
  /** Why there are no lines to show, or that not all of them are here. */
  note?: string;
  /** There is no comparison for this file (`note` says why): its content is shown as before. */
  none?: boolean;
  /** The file was changed again after the workflow ended: what is shown is how the workflow left it. */
  later?: boolean;
}

/** A row of the list of files, as 還原 is asked for it (no row: the whole list). */
export type RestoreRow = Pick<OutputFile, 'path' | 'status' | 'count'>;

/** What 還原 would do. */
export interface RestorePlan {
  /** Files that would change. */
  files: number;
  /** Of these, the ones changed again since the workflow ended (by the user, or by a later message): asked about by name. */
  later: string[];
  /** Files that cannot be brought back exactly; they are left alone. */
  cannot: { path: string; why: string }[];
  /** The workflow was cut off, so it is not known whether they were changed since. */
  unsure?: boolean;
  /** Another workflow that worked in the same folder at the same time: what it changed goes back too. */
  other?: string;
  /** Of these files, the ones an earlier 還原 still keeps the content of: that is deleted now. */
  goes?: string[];
}

/** What 還原 or 取消還原 did. With `later`, files not asked about yet (RestorePlan's `later` and `goes`), it did nothing. `undo`: how many files 取消還原 can now put back, where that changed. */
export interface RestoreResult {
  files: number;
  undo?: number;
  later?: string[];
  cannot: { path: string; why: string }[];
}

export type AttachmentKind = 'text' | 'image' | 'image-other' | 'pdf' | 'office' | 'legacy-office' | 'notebook' | 'archive' | 'audio' | 'video' | 'binary';

export interface WorkflowPreset {
  id: string;
  name: string;
  config: Omit<WorkflowConfig, 'goal' | 'cwd' | 'title'>;
}

// ---------- Workflow run state ----------

export type AgentRole = 'planner' | 'plan_reviewer' | 'executor' | 'code_reviewer' | 'verifier' | 'adjudicator' | 'subagent' | 'advisor' | 'compactor' | 'test';
export type AgentStatus = 'queued' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';

export interface AgentRunInfo {
  id: string;
  workflowId: string;
  role: AgentRole;
  provider: string;
  model?: string;
  /**
   * No model was chosen for it, so it runs the default (Aivenue's provider default or the CLI's own); `model` is then
   * that default, or what the CLI reports it used.
   */
  modelDefault?: boolean;
  effort?: string;
  parentId?: string;
  depth: number;
  stage?: PhaseKey;
  round?: number;
  status: AgentStatus;
  task: string;
  startedAt?: number;
  endedAt?: number;
  sessionId?: string;
  resumed?: boolean;
  finalText?: string;
  error?: string;
  exitCode?: number | null;
  /** Latest thing the agent is doing, for the progress tree. */
  activity?: string;
  /** Ran read-only; its sub-agents may not get more. */
  readonly?: boolean;
  /** Tokens the CLI reported for this agent (all its turns). */
  tokens?: { input: number; output: number; cached: number };
  /** Its usage on one basis (A2, observation only). */
  observed?: ObservedTotals;
  /** What each prompt Aivenue sent it was made of (A1): the latest 40 turns, newest last. */
  promptTurns?: PromptTurn[];
  /** The same over every turn of the run (not limited to the latest 40). */
  promptTotals?: PromptTotals;
  /**
   * filesChanged: files an edit of it went through. filesMaybeChanged: files whose every edit failed — a failure shows
   * neither that the file changed nor that it did not, so it needs checking.
   */
  stats: { events: number; tools: number; commands: number; filesChanged: string[]; filesMaybeChanged?: string[] };
  /** Spend the CLI reported for it (USD), for the cost limit. */
  costUsd?: number;
  /** Last time it showed any sign of life (an event from its CLI, a call to Aivenue, the start of its turn). */
  lastEventAt?: number;
  /** When this turn of it reached 10 minutes without one: the user is told, once per turn. */
  stalledAt?: number;
  /** The user closed it (a stopped or finished sub-agent hidden from the agent map). */
  closed?: boolean;
  /** The user stopped this one (not the whole workflow), and the workflow was not resumed since. */
  stoppedByUser?: boolean;
  /** A sub-agent its parent handed off instead of waiting for it: who takes over its result. */
  handoff?: string;
  /** What it wrote for whoever takes over its work (with its submission); `auto` when Aivenue put it together because it wrote none. */
  handover?: { text: string; ts: number; auto?: boolean };
  /** It only answers one question of its parent, in place of this role (whose own agent is not working now). */
  answersAs?: AgentRole;
  /** Started again by the user from this agent. */
  rerunOf?: string;
  /** A sub-agent's short name (given by its parent, else taken from the task) and its full task. */
  title?: string;
  brief?: string;
  /** Its own conversation: tokens in use now and the model's limit (when the CLI reports them). */
  context?: { used?: number; window?: number; estimated?: boolean; compactedAt?: number };
  /** Times its CLI compacted its conversation by itself. */
  selfCompactions?: number;
  /** Shared notes / agent results it has already been given (time), so later turns only get what is new. */
  sharedSeenAt?: number;
  /** Through a router (OmniRoute): the models that actually answered ("groq/llama-4-scout"). */
  servedBy?: string[];
  /** Skills put in its prompt as always on (e.g. "ponytail · level full"). */
  alwaysOn?: string[];
  /**
   * A main agent's role as the settings had it when it got what it runs with: whose it was, and with which model
   * ("claude opus"). Only what they say otherwise since is a change: another one may have gone in for the one they name.
   */
  asked?: string;
  /** Settings it ran with (taken when its turn started), to tell what a later change did and did not reach. */
  snapshot?: AgentSnapshot;
  /** Skills it reported applying (report_skill_use): reading a skill alone does not count as following it. */
  skillUses?: SkillUse[];
  /** Why it is waiting (a condition, a GPU, an approval), shown as the blocking reason. */
  waiting?: string;
  /** Its account's quota resets then, and Aivenue goes on with it by itself, as the user chose (the agent that only waits for it has it too). */
  resetsAt?: number;
  /** How long its turn stood still for that, which is not time it worked; `since`: it stands still now. */
  idle?: { ms: number; since?: number };
  /** The CLI ended without the result its role must submit: the process finished, the task did not. */
  endedWithoutResult?: boolean;
  /** The last failure, classified (rate limit, quota, network…) and how it is being handled. */
  failure?: { kind: FailureKind; message: string; action: string };
}

/** What one agent told, asked or handed to another (the send_message tool). */
export interface AgentMessage {
  /** "m1", "m2"… in the order sent. */
  id: string;
  /** Agent ids. */
  from: string;
  to: string;
  kind: 'question' | 'task' | 'note';
  text: string;
  ts: number;
  /** The message it answers. */
  replyTo?: string;
  /** When its receiver got it. */
  readAt?: number;
}

export type FailureKind = 'rate_limit' | 'quota' | 'network' | 'auth' | 'model_service' | 'logic' | 'unknown';

export interface AgentSnapshot {
  at: number;
  model?: string;
  effort?: string;
  permission?: PermissionLevel;
  /** Hash of the role instructions and skills index it was given. */
  instructions?: string;
  skills: string[];
  /** Messages the user sent mid-run that it had received when the turn started. */
  userMessages: number;
}

export interface SkillUse {
  name: string;
  version?: string;
  reason: string;
  deliverables?: string;
  /** How following it was checked (tests, review…), and whether that passed. */
  verification?: string;
  verified?: boolean;
  ts: number;
}

export interface PlanStep {
  id: string;
  title: string;
  detail?: string;
  status: 'pending' | 'in_progress' | 'done' | 'blocked' | 'skipped';
  note?: string;
  /** The latest code review sent this step back: the ids of its issues (cleared when a review approves). */
  rework?: string[];
}

export interface PlanDoc {
  summary: string;
  markdown: string;
  steps: { id: string; title: string; detail?: string }[];
  /** The goal that must be met before the workflow may end (goal verification). */
  goal?: GoalSpec;
}

export interface ReviewIssue {
  id: string;
  severity: 'blocker' | 'major' | 'minor';
  title: string;
  detail?: string;
  location?: string;
  /** The plan step it belongs to (its id), when the reviewer named one. */
  step?: string;
  /** Independent review: why it blocks or does not, naming the criterion (data loss, duplicate run, false pass…). */
  blocking?: string;
  /** Independent review: outside the reviewed change (code it neither adds nor modifies); listed, not part of the verdict. */
  preExisting?: boolean;
}

export interface Review {
  verdict: 'approve' | 'revise';
  summary: string;
  issues: ReviewIssue[];
  /** A code reviewer's reading of the acceptance metrics this round (progress only; goal verification still decides). */
  goal?: { id: string; value: string; met: boolean; evidence: string }[];
  /** The code version the review looked at. */
  evidence?: EvidenceStamp;
  stale?: boolean;
  /**
   * Suspicions the source does not settle (e.g. a security check's "needs validation"): no severity, not a defect.
   * They never send the work back and never clear an issue; reviews saved before this field have none.
   */
  needsValidation?: NeedsValidation[];
  /** Independent review: what the reviewer checked, did not check, reproduced itself, and took on trust. */
  report?: ReviewReport;
  /**
   * Independent review: the decisions the user's request left to the reviewer (choose between approaches, weigh a
   * trade-off, say whether to merge), each made in the report.
   */
  decisions?: ReviewDecision[];
  /**
   * Independent review: what changed in the working folder during the reviewer's turn (tracked files, HEAD, branch,
   * stash), as Aivenue saw it. Any entry means the code may not be what was reviewed.
   */
  workspaceChanged?: string[];
  /**
   * Independent review: what Aivenue could not check in the working folder (not a git repository and too many files to
   * fingerprint…): no change was seen there, but that is not "nothing changed".
   */
  workspaceUnchecked?: string;
  /**
   * Independent review: the report was still incomplete or contradicted itself after two refusals (what it lacks). Kept
   * for the user to read; it is not a review result and the workflow ends as incomplete.
   */
  incomplete?: string[];
}

export interface ReviewReport {
  checked: string[];
  notChecked: string[];
  reproduced: string[];
  trusted: string[];
}

/**
 * A decision the user left to an independent reviewer, made by it: a recommendation (to merge or not, which approach),
 * never an action. The user still decides what happens.
 */
export interface ReviewDecision {
  id: string;
  /** What the user left to the reviewer. */
  question: string;
  /** The reviewer's choice. */
  choice: string;
  /** Why. */
  reasons: string;
  /** What the choice rests on that, if wrong, would change it (or that nothing does, and why). */
  assumptions: string[];
}

/** One suspicion a review could not confirm from the source. */
export interface NeedsValidation {
  id: string;
  /** What is suspected. */
  title: string;
  /** Where in the code (file:line), when it is tied to one place. */
  location?: string;
  /** The evidence that is missing (a fact outside the source, or a behaviour only running it would show). */
  missing: string;
  /** How it could be confirmed safely. */
  how: string;
}

/**
 * A point the author does not settle: a suggestion marked optional, people who disagree, a choice for the user. Every
 * side is kept with where it was said, and it stays open until the user (or whoever it is for) decides.
 */
/**
 * A check (tests, build, type check, linter) as Aivenue saw it run — observed, not reported. `outcome`: passed (it
 * ended fine and printed no failure), failed (it ended with an error), output_failure (it ended fine but its output
 * reports a failure), in_longer_command (it ran within a longer command that ended fine: its own result is in the
 * output), may_not_run (not known whether it ran at all: after `||`, or after `&&` where the line's end does not show the
 * steps before it succeeded; `lineOk` says how the line ended).
 * `outdated`: files changed after it ran (re-verify); `maybeOutdated`: only a failed edit came after.
 */
export interface ObservedCheck {
  command: string;
  agentId: string;
  by: string;
  ts: number;
  outcome: 'passed' | 'failed' | 'output_failure' | 'in_longer_command' | 'may_not_run';
  /** For may_not_run: whether the whole line ended fine. */
  lineOk?: boolean;
  outdated?: boolean;
  maybeOutdated?: boolean;
  /** The tool call it comes from (its event number in the agent's records), when that call can be read again. */
  seq?: number;
  /** What it printed (the useful part, cut), kept at submission so the result can show its evidence. */
  output?: string;
  /** Earlier runs of the same check in the same folder that this one replaced, oldest first (at most 3). */
  earlier?: { ts: number; outcome: ObservedCheck['outcome']; seq?: number; output?: string }[];
}

export interface OpenDecision {
  id: string;
  question: string;
  positions: { by: string; view: string; source?: string }[];
  /** Where it comes from: comment links, thread ids, log lines, file:line. */
  sources: string[];
  /** "decided" only with who decided and a source to trace it to. */
  status: 'open' | 'decided';
  /** What was decided (only when decided). */
  decision?: string;
  decidedBy?: string;
  /** Where the decision was said: a message, a comment link. */
  decisionSource?: string;
  /** A conclusion the author wrote without a decider or a source: its own proposal, not a decision. */
  proposal?: string;
}

export interface IssueResponse {
  issue_id: string;
  /** "unclassified": the author gave no action, or one other than fixed / rebutted (`given`): neither, never shown as fixed. */
  action: 'fixed' | 'rebutted' | 'unclassified';
  /** The action as the author wrote it, when it was not fixed / rebutted (empty when missing). */
  given?: string;
  note?: string;
  /** The id is not one of the Aivenue review issues this round asked about (e.g. a GitHub thread id): kept as sent, counted as nothing. */
  unmatched?: boolean;
  /** The same source is also an open decision (its id): the two say different things. */
  conflict?: string;
}

export type StageKey = 'plan' | 'implement';
/** A stage that can run rounds: the two review stages and goal verification. */
export type PhaseKey = StageKey | 'verify';

export interface Round {
  n: number;
  authorAgentId?: string;
  reviewerAgentId?: string;
  /** What the author submitted (plan or work summary). */
  /**
   * `checks`: what Aivenue itself saw run when the work was submitted (the latest run of each check, by any agent),
   * kept apart from the summary, which is the author's own account. Empty: no check seen.
   */
  submission?: { summary: string; plan?: PlanDoc; responses?: IssueResponse[]; openDecisions?: OpenDecision[]; checks?: ObservedCheck[] };
  review?: Review;
  /** Goal verification of this round (verify stage). */
  verification?: Verification;
  /** Where the controller sent the work next. */
  route?: RouteDecision;
  /** Feedback from the user that started this round. */
  userFeedback?: string;
  /** What had brought the work back to its author, as they were told: told again when a restart cut the round off. */
  sentBack?: string;
  /** Hand-off summary written when the round ended, with links back to the agents and issues it came from. */
  handoff?: Handoff;
}

/** A round's hand-off: what was decided, what is open, and where the evidence is. */
export interface Handoff {
  ts: number;
  stage: PhaseKey;
  round: number;
  facts: string[];
  decisions: string[];
  open: string[];
  /** Agent ids and issue ids to open for the evidence. */
  links: { agentId?: string; issueId?: string; label: string }[];
}

export interface StageRun {
  key: PhaseKey;
  status: 'pending' | 'running' | 'approved' | 'skipped' | 'failed' | 'cancelled';
  rounds: Round[];
  authorSessionId?: string;
  reviewerSessionId?: string;
  /** A compacted conversation that could not be compacted in place: its next turn starts fresh from this summary. */
  authorHandoff?: string;
  reviewerHandoff?: string;
  /** Rounds allowed (grows when the user grants more). */
  /** 0 = no limit. */
  roundLimit: number;
}

export interface HumanDecision {
  id: string;
  stage: PhaseKey | 'run';
  message: string;
  /** `input`: picking it opens a number box beside the button; the number is sent as the decision's text. `timed`: as below. */
  options: { id: string; label: string; timed?: string; input?: { min: number; max: number; value?: number; suffix?: string } }[];
  /** The message with the reset it names as {milliseconds}, for the page to write: in the user's time zone, with the date on another day. */
  timed?: string;
  allowText: boolean;
  /**
   * An agent's question (ask_user): its answers ("answer:<i>") are picked one at a time, with a box for what to add;
   * "answer" is the user's own answer instead of the listed ones (its text is required). Sent with a button.
   */
  question?: boolean;
  /**
   * Not a question for the user: Aivenue picks this option itself at this time (going on after a quota reset, as the
   * user chose). The other options can still be picked before.
   */
  auto?: { at: number; optionId: string };
}

/** An account's official quota when it was read. */
export interface QuotaReading {
  at: number;
  windows: Pick<NonNullable<ProviderUsage['official']>['windows'][number], 'minutes' | 'label' | 'usedPercent' | 'resetsAt'>[];
}

/** As the account's first agent of a workflow started, and once the workflow had ended. null: it could not be read; absent: not read (yet). */
export interface QuotaUse {
  before?: QuotaReading | null;
  after?: QuotaReading | null;
}

/** "incomplete": it ended (a limit, or the user stopped retrying) without meeting the goal — never reported as done. */
export type WorkflowStatus = 'running' | 'paused' | 'waiting_human' | 'completed' | 'incomplete' | 'failed' | 'cancelled' | 'interrupted';

/** Which hub's conversation a workflow is: the desktop app (and its browser preview), or the VS Code extension. */
export type RunHost = 'app' | 'vscode';

export interface WorkflowRun {
  id: string;
  /** The hub that started it (absent: saved before hosts were told apart, so the app's). Only that hub lists it. */
  host?: RunHost;
  /** Time spent waiting on the user (decisions, approvals, pauses), for the cost breakdown (A2); idleMs: time it lay interrupted or stopped before it was resumed, or waited for a quota reset (now: since idleSince), which counts as neither working nor waiting. */
  timing?: { waitingMs: number; waitingSince?: number; idleMs?: number; idleSince?: number };
  /** The project memory this workflow uses (docs/memory-phase1.md). */
  projectMemory?: RunMemory;
  config: WorkflowConfig;
  status: WorkflowStatus;
  createdAt: number;
  updatedAt: number;
  endedAt?: number;
  stages: { plan: StageRun; implement: StageRun; verify?: StageRun };
  /** Plan → implement → verify cycles so far (goal verification). */
  cycles?: number;
  /** GPU locks agents of this run hold. */
  gpuLocks?: { gpus: number[]; agentId: string; since: number }[];
  /** Condition waits in progress (persisted, so a restart resumes them). */
  waits?: ConditionWait[];
  /**
   * Side-effect actions already done (approved external actions), so a resumed run does not repeat them. `unsure`: allowed
   * when the agent's CLI may have given up on the call already, so it is not known whether it was done.
   */
  sideEffects?: { kind: string; target: string; details: string; agentId: string; ts: number; unsure?: boolean }[];
  /** The CI diagnosis Aivenue gathered with gh, when the request asked about failing GitHub PR checks (ciDiagnose.ts). */
  ci?: import('./ciDiagnose').CiDiagnosis;
  /** The unresolved PR review comments Aivenue read with gh, when the request asked to address them (prReviews.ts). */
  prReviews?: import('./prReviews').PrReviews;
  /** Why it stopped short: a limit hit or the goal not reached. */
  incompleteReason?: string;
  /** Rulings made when agents disagreed (adjudication). */
  rulings?: { issueId: string; ruling: string; by: string; ts: number }[];
  /** Results of the checks done before starting (and of a dry run). */
  preflight?: PreflightItem[];
  /** Only checked, nothing was run (dry run). */
  dryRun?: boolean;
  /** Last tool call, file change or submission (no-progress limit). */
  lastProgressAt?: number;
  /** Background processes agents registered (track_process): alive or not, and who cleans them up. */
  processes?: TrackedProcess[];
  /**
   * Background launches Aivenue saw but could not confirm, closed by the agent with dismiss_launch: it says the command
   * ran in the foreground (Aivenue misread it) or ended before its PID could be found. Kept as the agent's word, unconfirmed.
   */
  unconfirmedLaunches?: { agentId: string; command: string; reason: 'foreground' | 'ended' | 'registered'; note: string; ts: number; pid?: number }[];
  /** Independent review: the target as resolved when the review started. */
  reviewTarget?: ReviewTarget;
  plan?: PlanDoc;
  steps: PlanStep[];
  agents: Record<string, AgentRunInfo>;
  pending?: HumanDecision;
  /**
   * The accounts whose quota reset the user chose to wait for, and when that is: saved, so that a restart goes on with it.
   * `agentId`: the main agent that waits, nothing else of the workflow starts before then; without it, a sub-agent waits.
   */
  resets?: Record<string, { at: number; agentId?: string }>;
  /** What the user said and no main agent has read yet: it comes with the next turn of the one at work, waiting or still to come. */
  untold?: string;
  /** The official quota of each account that worked on it, for what it used of it. */
  quota?: Record<string, QuotaUse>;
  error?: string;
  /** Result of automatic assignment (auto mode only). */
  assignment?: AssignmentResult;
  /** Files created / modified / deleted in the working folder during this run. */
  outputs?: OutputFile[];
  outputsTruncated?: boolean;
  /** Some of the folder was not compared (it could not be read, or lies behind a link that leads out of it). */
  outputsPartial?: boolean;
  /**
   * What it changed is kept line by line (changes.ts), or `why` not. None for a workflow from before this was kept.
   * `undo`: how many files 還原 changed, while 取消還原 can still put them back. `cutAt`: it was cut off then, and what it had
   * changed by that time is on record.
   */
  changes?: { why?: string; undo?: number; cutAt?: number };
  /** Shared notes board (`post_note`), visible to every later agent and in the conversation. */
  notes?: SharedNote[];
  /** The compacted shared memory: what notes and agent results up to `upto` were condensed into. */
  memory?: SharedMemory;
  /** Estimated size of the shared context (tokens), refreshed as it changes. */
  sharedTokens?: number;
  /** An agent whose own conversation passed the ask threshold: the user decides whether to compact it. */
  contextAsk?: { agentId: string; used: number; window: number; level: number };
  /** A compaction whose compactor model failed (out of quota, signed out…): the user may hand it to another CLI. */
  compactFailed?: { job: 'agent' | 'shared' | 'organize'; agentId?: string; provider: string; by: string; error: string; at: number };
  /** The shared notes organized by subject. */
  knowledge?: SharedKnowledge;
  /** What it was doing when Aivenue closed (it is `interrupted` now), and when. */
  interruptedFrom?: 'running' | 'paused' | 'waiting_human';
  interruptedAt?: number;
  /** The user pressed 停止 and its agents are still ending: loaded like this (Aivenue was closed meanwhile), it was stopped. */
  stopAsked?: boolean;
  /** Opened from the older copy of its record (store.ts): it goes on only when the user resumes it. */
  fromCopy?: boolean;
  /** Saved as Aivenue closed while it was still going: when that was. The next start makes it interruptedAt. */
  stoppedAt?: number;
  /** Times it was resumed after an interruption. */
  resumes?: number;
  /**
   * Client operations that changed this run (store.ts), with their answer once done: written with the change, so a resend
   * after the hub stopped before its operation log was saved gets the answer instead of running again.
   */
  ops?: { op: string; at: number; done?: boolean; result?: unknown; error?: string }[];
  /** Tokens at which a model's CLI compacted its own conversation in this run (`provider model` → tokens). */
  compactPoints?: Record<string, number>;
  /** Highest ask level already shown per agent conversation (session id), and conversations the user muted. */
  contextAsked?: Record<string, number>;
  contextMuted?: string[];
  /** A compaction in progress (shared context or an agent), for the conversation view. */
  compacting?: { target: 'shared' | string; by?: string; startedAt: number };
  /** External actions not done in this run: denied, or not answered in time (shown with "allow and continue"). */
  deniedActions?: DeniedAction[];
  /** Files agents changed outside the working folder and the extra folders (absolute paths, from their file tools). */
  outsideChanges?: string[];
  /** The message was edited and re-sent as that workflow. */
  replacedBy?: string;
  /** Agent conversations continued from the previous message (session ids); a fresh one replaces any that cannot be resumed. */
  carriedSessions?: string[];
  /** Screenshots agents took with `capture_screenshot` (PNG files under <cwd>/.aivenue/screenshots). */
  screenshots?: { path: string; url: string; agentId: string; width: number; height: number; ts: number }[];
  /** Actions waiting for the user's approval, also those no agent waits for any more (`abandoned`). */
  approvals?: ApprovalRequest[];
  /**
   * Worktree isolation: where the agents work and what happened to the result. `redo`: a new copy in place of a discarded
   * one, made while the workflow still waits for a quota reset; the work is done again there first. `filesLeft`: see WorkflowSummary.
   */
  worktree?: { path: string; branch: string; baseCommit: string; repo: string; filters?: string; origCwd: string; cwd: string; state: 'active' | 'applied' | 'discarded' | 'kept'; note?: string; filesLeft?: boolean; /** When it was applied, kept or discarded. */ at?: number; redo?: true };
  /** `chat` entries are shown as divider lines in the conversation. */
  log: { ts: number; text: string; level: 'info' | 'warn' | 'error'; chat?: boolean }[];
  /**
   * The user's own words in the earlier messages of this conversation (requests and messages sent during them),
   * oldest first, verbatim: carried from message to message by Aivenue, never summarized.
   */
  earlierUserWords?: UserWords[];
  /**
   * The latest file change Aivenue saw in the earlier messages of this conversation, carried from message to message
   * whether or not they compacted (a check left pending is then marked to be re-verified after any later change).
   */
  earlierEdit?: number;
  /** The state of the message this one continues (its plan, steps, hand-off, checks), carried over at the start. */
  earlierPlan?: EarlierPlan;
  /** Per CLI conversation (session id): the ids of the user's earlier words it was given and still holds. */
  wordsSeen?: Record<string, string[]>;
  /** What the agents said to each other, oldest first. */
  messages?: AgentMessage[];
  /** Messages the user sent while the workflow was running (handed to the working agents and every later one). */
  userMessages?: {
    ts: number;
    text: string;
    attachments?: Attachment[];
    /** Agents it reached. */
    deliveredTo?: string[];
    /** What the agents answered (reply_user, or their first words after reading it), and whether it changes the plan. */
    replies?: { agentId: string; who: string; text: string; ts: number; changesPlan?: boolean; auto?: boolean }[];
    /** The planner revised the plan for it. */
    planUpdated?: boolean;
  }[];
}

export type CheckShell = 'bash' | 'sh' | 'powershell' | 'cmd';

export interface ConditionWait {
  id: string;
  agentId: string;
  /** Shell command; the condition holds when it exits 0 (and its output contains `contains`, if set). */
  check: string;
  contains?: string;
  intervalSec: number;
  timeoutAt: number;
  startedAt: number;
  lastCheck?: number;
  lastOutput?: string;
  /** Also take a GPU lock once the condition holds. */
  gpus?: number;
  /** The shell the check runs in: what the agent asked for, else picked from its syntax (Git Bash first on Windows). */
  shell?: CheckShell;
  state: 'waiting' | 'met' | 'timeout' | 'cancelled';
}

export interface TrackedProcess {
  pid: number;
  purpose: string;
  /** aivenue: stopped when the workflow ends; agent: the agent stops it; keep: meant to keep running. */
  cleanup: 'aivenue' | 'agent' | 'keep';
  agentId: string;
  /** When it was registered. */
  startedAt: number;
  /**
   * When the program itself started, exactly as the system keeps it (procdetect.ts, startMark): a program that got the
   * PID after it ended has another one. Absent: registered by an older version, or it could not be read.
   */
  startMark?: string;
  alive?: boolean;
  checkedAt?: number;
  /** Its output / log file: the last lines are shown, and a percentage in them is its progress. */
  log?: string;
  /** A file or folder it writes (a download, extracted data): its size against expectedBytes is the progress. */
  watchFile?: string;
  expectedBytes?: number;
  /** What the agent reported (update_process). */
  progress?: { percent?: number; note?: string; at: number };
  /** Last progress Aivenue read (kept after it ended), and when it was seen ending. */
  lastPercent?: number;
  endedAt?: number;
  /** The message (workflow) it belongs to, when shown in a conversation of several. */
  workflowId?: string;
  /** Aivenue found it from the agent's commands (the agent did not register it). */
  detected?: boolean;
  /** The agent waits for its result (track_process notify_when_done): Aivenue tells it when the process ends. */
  notify?: boolean;
  /** Aivenue already told the agent that it ended. */
  announced?: boolean;
  /** The user stopped it: said to the agent that waits for it. */
  stoppedByUser?: boolean;
}

/** A background process as the detail window shows it. */
export interface ProcessDetail {
  pid: number;
  purpose: string;
  cleanup: TrackedProcess['cleanup'];
  agentId: string;
  alive: boolean;
  startedAt: number;
  runtimeSec: number;
  memMB?: number;
  watchFile?: string;
  bytes?: number;
  expectedBytes?: number;
  /** Bytes per second the watched file grows. */
  speed?: number;
  etaSec?: number;
  percent?: number;
  /** Where the percentage comes from. */
  source?: 'file' | 'log' | 'agent';
  log?: string;
  logTail?: string[];
  note?: string;
  reportedAt?: number;
  /** It stopped before reaching 100%. */
  endedEarly?: boolean;
  /** The user stopped it. */
  stoppedByUser?: boolean;
}

/** One GPU with what runs on it, for the detail window. */
export interface GpuDetail {
  index: number;
  name: string;
  memUsedMB: number;
  memTotalMB: number;
  util: number;
  tempC?: number;
  powerW?: number;
  lockedBy?: { workflowId: string; agentId: string; since: number };
  apps: { pid: number; name: string; memMB?: number }[];
}

export interface PreflightItem {
  level: 'ok' | 'warn' | 'error';
  area: 'provider' | 'model' | 'path' | 'tool' | 'resource' | 'recovery';
  message: string;
  /** A warning the page asks about before sending, as it does for an error (other warnings are only shown). */
  ask?: boolean;
  /** The workflow it is about: a link to its conversation. */
  workflowId?: string;
}

export interface WorkflowSummary {
  id: string;
  /** The conversation it belongs to (its own id for a conversation's first message). */
  threadId: string;
  /** Set when the message was edited and re-sent as another workflow. */
  replacedBy?: string;
  title: string;
  status: WorkflowStatus;
  createdAt: number;
  updatedAt: number;
  /** The user's working folder (not the isolated copy the agents may work in). */
  cwd: string;
  /**
   * What it waits for from the user, when it does: an agent's question, an approval (the workflow still runs while one
   * waits) or another decision. The chat list says it in the same word as the chat's header.
   */
  waiting?: 'question' | 'approval' | 'decision';
  /** It waits for a quota reset and goes on by itself then (nothing for the user to do). */
  resumesAt?: number;
  /** Its record cannot be read: the folder its files are in. There is no workflow to get, only this entry. */
  damaged?: string;
  /** With `damaged`: it could not even be looked at (another program may hold it), so it may be whole. */
  held?: boolean;
  /** Its isolated copy was not applied, kept or discarded yet: deleting the conversation removes it too. */
  copyLeft?: boolean;
  /** Files of an isolated copy that neither the project nor git took are kept with its records: they are deleted with it. */
  filesLeft?: boolean;
  /** Its background processes that have not ended: they go on after the conversation is deleted, and nothing leads to them then. */
  processes?: number;
}

/** What happened to a workflow that the user may not see right now: it waits for them, an agent of it is silent, or it is over (attention.ts). */
export interface Notice {
  /** The workflow, its conversation, and that one's title in the chat list. */
  id: string;
  threadId: string;
  title: string;
  kind: 'question' | 'approval' | 'decision' | 'stalled' | 'completed' | 'incomplete' | 'failed';
  /** The kind in words ("等你核准"). Only this and the title are shown outside the page: no command, no file content. */
  text: string;
}

/** A newer Aivenue on its release page: a higher version, or a later build of this one (`rebuilt`). */
export interface UpdateInfo {
  version: string;
  rebuilt?: boolean;
  url: string;
}

// ---------- Hub <-> UI protocol ----------

export interface RpcRequest {
  id: number;
  method: string;
  params?: unknown;
  /** The client's id for this operation: sent again (after a reconnect), a change still runs once (hub OpLog). */
  op?: string;
}

export interface RpcResponse {
  id: number;
  result?: unknown;
  error?: string;
}

export type PushMessage =
  | { topic: 'workflow'; data: WorkflowRun }
  | { topic: 'workflows'; data: WorkflowSummary[] }
  /** A workflow deleted (in any window): a page that shows it says so, instead of keeping it as if it were there. */
  | { topic: 'deleted'; data: { id: string } }
  | { topic: 'notice'; data: Notice }
  | { topic: 'update'; data: UpdateInfo | null }
  | { topic: 'agentEvent'; data: { workflowId: string; agentId: string; event: AgentEvent } }
  | { topic: 'providers'; data: ProviderInfo[] }
  | { topic: 'settings'; data: AppSettings }
  | { topic: 'usage'; data: ProviderUsage[] }
  | { topic: 'github'; data: GithubStatus }
  | { topic: 'capabilities'; data: { config: CapabilitiesConfig; skills: SkillInfo[] } }
  | { topic: 'extensions'; data: ExtensionStatus[] }
  | { topic: 'packSkills'; data: PackSkillStatus[] }
  | { topic: 'graphify'; data: GraphifyStatus }
  | { topic: 'codegraph'; data: CodeGraphStatus }
  | { topic: 'test'; data: { testId: string; providerId: string; event?: AgentEvent; isUpdate?: boolean; result?: TestResult } };

export interface TestResult {
  ok: boolean;
  finalText: string;
  error?: string;
  /** The agent successfully called the Aivenue MCP bridge. */
  mcpCalled: boolean;
  durationMs: number;
}

export interface HostInfo {
  host: 'desktop' | 'vscode' | 'browser';
  defaultCwd?: string;
  dataDir: string;
  version: string;
  /** Which build runs ("<commit>-<time>"); "dev" outside scripts/build.mjs. */
  build?: string;
  canPickFolder: boolean;
  canPickFiles: boolean;
  /** API keys are encrypted by the OS (false in standalone browser mode). */
  secureSecrets: boolean;
  /** Data files that could not be read and were kept under another name, in dataDir ("providers.json.broken-20261222-231500-123"). */
  brokenFiles?: string[];
}

// ---------- project memory (docs/memory-phase1.md) ----------

export type MemoryKind = 'instruction' | 'fact' | 'decision' | 'practice' | 'pitfall';
export type MemoryLifecycle = 'candidate' | 'active' | 'superseded' | 'archived';

export interface MemorySource {
  workflowId: string;
  noteId?: string;
  eventRef?: string;
  ts: number;
  by?: string;
  branch?: string;
  /** The goal metric it came from, for a practice distilled from a passed goal verification. "M1" means something
   * different in every workflow: the metric is identified by workflowId + goalVersion + metricId together. */
  metricId?: string;
  /** A digest of the goal the metric belonged to (its statement and metrics). */
  goalVersion?: string;
}

export interface MemoryEvidence {
  eventRef: string;
  kind: 'user_message' | 'verification' | 'ruling' | 'command' | 'file_read';
  checkoutId?: string;
  environment?: string;
  files?: { path: string; hash: string }[];
  /** Masked summary; the full output stays in the workflow's own records (eventRef). */
  summary: string;
}

/** One thing a project's earlier workflows left for later ones. Text fields are masked before they are stored. */
export interface ProjectMemory {
  id: string;
  kind: MemoryKind;
  text: string;
  conditions?: string;
  environment?: string;
  /** A command whose success (exit code) verifies it in a checkout. */
  check?: { command: string; expectExit: number };
  sources: MemorySource[];
  evidence: MemoryEvidence[];
  lifecycle: MemoryLifecycle;
  approvedBy?: 'auto' | 'user';
  /** Held back: a known secret pattern was still found when it was about to be written. */
  suspectSecret?: boolean;
  supersededBy?: string;
  locked?: boolean;
  editedByUser?: boolean;
  injectedCount: number;
  lastInjectedAt?: number;
  lastRetrievedAt?: number;
  feedback: { useful: number; wrong: number };
  createdAt: number;
  updatedAt: number;
  version: number;
}

/** Where one memory stands in one checkout (docs/memory-phase1.md §2): verification belongs to a checkout, not to the memory. */
export interface CheckoutVerification {
  state: 'verified' | 'needs_recheck' | 'unverified';
  /** The event that set it, what was expected and what was seen. */
  evidenceRef: string;
  expected: string;
  actual: string;
  /** The memory's files (relative to the checkout) as they were when it was checked. */
  fingerprint: { path: string; hash: string }[];
  lastVerifiedAt?: number;
  /** When Aivenue observed the event that set it: an older event never replaces a newer state. */
  at: number;
  /** Digest of what was verified (kind, text, conditions, environment, check): when it changes, verify again. */
  contentDigest: string;
}

export type MemoryMode = 'full' | 'readonly' | 'off';

/** One memory picked for a workflow when it started: a reference, never its text (docs/memory-phase1.md §7). */
export interface MemoryPick {
  memoryId: string;
  version: number;
  /** What it said when picked: a different digest later means the user changed it. */
  contentDigest: string;
}

/** What one agent conversation was given, to send a resumed one only what changed. */
export interface MemoryGiven {
  memoryId: string;
  contentDigest: string;
  state: CheckoutVerification['state'];
}

/** A workflow's use of the project memory. */
export interface RunMemory {
  mode: MemoryMode;
  projectId?: string;
  checkoutId?: string;
  checkoutRoot?: string;
  /** Fixed at the start: new memories are not added while it runs; removed or downgraded ones are. */
  picks: MemoryPick[];
  /** Agent id → what its conversation was given. */
  given: Record<string, MemoryGiven[]>;
  /** Sum of the memory text put into prompts (an estimate: not what the provider counted, see docs §7). */
  injectedTokens: number;
  /** The latest injection: what was left out and why. */
  leftOut?: { memoryId: string; reason: string }[];
  /** Candidates this workflow queued. */
  queued: number;
  /** Memory could not be used (shown to the user; the workflow goes on without it). */
  error?: string;
}

/** A project as the memory page lists it. */
export interface MemoryProjectInfo {
  id: string;
  label: string;
  kind: 'git' | 'folder';
  key: string;
  counts: Record<MemoryLifecycle, number>;
}

/** A memory as the memory page shows it: with its state in each checkout of the project. */
export interface MemoryView extends ProjectMemory {
  states: { checkoutId: string; root: string; state: CheckoutVerification['state']; why?: 'changed' | 'failed' | 'edited' | 'incomplete'; lastVerifiedAt?: number }[];
}

/** What a workflow picked and gave its agents (the workflow's memory window). */
export interface RunMemoryView {
  mode: MemoryMode;
  projectId?: string;
  error?: string;
  picks: { memoryId: string; kind?: MemoryKind; text?: string; state?: CheckoutVerification['state']; gone?: boolean; updated?: boolean }[];
  given: { agentId: string; label: string; memoryIds: string[] }[];
  leftOut: { memoryId: string; reason: string; text?: string }[];
  injectedTokens: number;
  queued: number;
}

/** One row of a workflow's cost breakdown (docs/workflow-efficiency-plan.md A2). */
export interface CostRow {
  /** Role (and stage), "answer@<role>" for questions answered in a role's place, or "compaction" / "librarian" for Aivenue's own upkeep calls. */
  key: string;
  role: AgentRole;
  stage?: string;
  agents: number;
  /** Sum of the agents' own running times (parallel agents overlap: not the workflow's time). */
  agentMs: number;
  observed: ObservedTotals;
  /** Tokens of the prompts Aivenue assembled for them (an estimate, not what the provider billed). */
  promptTokens: number;
  turns: number;
  /** Model calls their CLIs reported, and the turns whose calls are not known. Absent in runs from before they were counted. */
  calls?: { n: number; unknown: number };
}

/** One model's share of a workflow's cost breakdown: every agent that ran on it (its last model, see `changed`). */
export interface CostModelRow {
  /** provider|model|default */
  key: string;
  /** The provider id as the run names it, account included (e.g. "codex~oscarhshiah"). */
  provider: string;
  model?: string;
  /** It ran the provider's default model (no model was chosen). */
  modelDefault?: boolean;
  /** The roles it played and how many agents each: a role, or "compaction" / "librarian" for Aivenue's upkeep. */
  roles: { key: string; role: AgentRole; count: number }[];
  agents: number;
  agentMs: number;
  observed: ObservedTotals;
  /** Some agent's model changed during its run: all its tokens are under its last model (they cannot be split). */
  changed?: boolean;
}

/** A workflow's cost breakdown (A2, observation only). */
export interface CostBreakdown {
  /** Wall-clock time from start to end (or now). */
  wallMs: number;
  /** Sum of every agent's running time (overlaps when agents work in parallel). */
  agentMs: number;
  /** Time waiting on the user: decisions, approvals, pauses. */
  waitingMs: number;
  rows: CostRow[];
  /** The same agents grouped by provider and model. */
  models: CostModelRow[];
  total: ObservedTotals;
  /** The prompt blocks that took the most, over every turn (Aivenue's own estimate). */
  blocks: { key: string; chars: number; tokens: number; turns: number }[];
  /** What shortening to fit removed from prompts, by block (characters, not sent). */
  cut: { key: string; chars: number }[];
  /** Prompt turns counted, and how many of them still have their per-turn detail kept. */
  turns: number;
  /** Absent in runs from before it was measured. */
  starts?: ConversationStarts;
}
