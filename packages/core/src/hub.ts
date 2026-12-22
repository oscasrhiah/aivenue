import { randomBytes, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { AttachmentStore } from './attachments';
import type { ExtensionId, PackSkillId, PonytailLevel } from './types';
import type { MemoryPatch } from './memoryStore';
import type { AppSettings, Attachment, CapabilitiesConfig, HostInfo, InstructionRole, McpServerConfig, Notice, ProviderSpec, PushMessage, RestoreRow, RpcRequest, RpcResponse, WorkflowConfig, WorkflowPreset } from './types';
import { closeQuestion, mayNotify, noticer } from './attention';
import { CapabilityStore } from './capabilities';
import { GithubService } from './github';
import { AntigravityQuota } from './antigravityQuota';
import { probeMcpServer } from './mcpProbe';
import { MCP_PRESETS } from './mcpPresets';
import { ExtensionService } from './extensions';
import { GraphifyService } from './graphify';
import { CodeGraphService } from './codegraph';
import { loadCatalog } from './catalog';
import { setLocale } from './i18n';
import { SettingsStore } from './settings';
import { brokenFiles } from './sharedFile';
import { UsageTracker } from './usage';
import { Orchestrator } from './orchestrator';
import { BUILTIN_PROVIDERS, PROVIDER_TEMPLATES } from './providers/builtin';
import { ProviderRegistry } from './providers/registry';
import { RunStore, runRef } from './store';
import { NOT_REPLAYED } from './replay';
import { FileSecretStore, type SecretStore } from './secrets';
import { UpdateCheck } from './updates';
import { holdOsLock, lockName } from './osLock';
import { OpLog } from './opLog';
import { refreshPathCache } from './proc';
import { requestContext, type WindowRegistry } from './windows';
import { L } from './i18n';

/** Set by scripts/build.mjs (esbuild define). */
declare const __AIVENUE_BUILD__: string | undefined;
declare const __AIVENUE_VERSION__: string | undefined;

export interface HostHooks {
  host: HostInfo['host'];
  defaultCwd?: () => string | undefined;
  pickFolder?: () => Promise<string | undefined>;
  pickFiles?: () => Promise<string[] | undefined>;
  openPath?: (p: string) => Promise<void> | void;
  /** Run an install / sign-in line in the host's own terminal (VS Code); without it a terminal window opens. */
  openTerminal?: (req: { title: string; cwd: string; line: string; env: Record<string, string> }) => void;
  openExternal?: (url: string) => Promise<void> | void;
  /** The page's theme as shown (light or dark, after "system" is resolved): the desktop app matches its window icon. */
  setAppearance?: (a: { dark: boolean }) => void;
  /** Something happened to a workflow (as far as the user's setting lets it out): shown outside the page, unless they are looking at it. */
  notify?: (n: Notice) => void;
  /** How many conversations wait for the user, whenever that changes. */
  setWaiting?: (count: number) => void;
}

export interface HubOptions {
  /** Directory with the built UI (index.html + assets). */
  uiDir: string;
  /** Path of the bundled MCP bridge script. */
  bridgePath: string;
  /** Folder with the bundled extension skills (default: "bundled" next to the bridge script). */
  bundledDir?: string;
  dataDir?: string;
  port?: number;
  hooks: HostHooks;
  version?: string;
  /** OS-backed secret storage for API keys; defaults to a plain file store. */
  secrets?: SecretStore;
  /**
   * One hub per data folder and side (the app; the VS Code extension): it alone runs, resumes and writes that side's
   * workflows. Default true: a second hub for the same side refuses to start (HubBusyError).
   */
  exclusive?: boolean;
  /** The VS Code windows this hub serves (the shared VS Code hub): their control channels, and hooks that run in them. */
  windows?: WindowRegistry;
  /** How often the connection of a running tool call gets a space, so it is not given up on (default 1 minute; tests set less). */
  callBeatMs?: number;
  /** Stands in for asking GitHub about the latest release (tests). */
  askRelease?: () => Promise<Pick<Response, 'ok' | 'json'>>;
}

/** Another hub already serves this data folder and side. */
export class HubBusyError extends Error {
  constructor(readonly side: string) {
    super(L(`另一個 Aivenue（${side === 'vscode' ? 'VS Code' : 'App'}）已經在使用這份資料`, `Another Aivenue (${side === 'vscode' ? 'VS Code' : 'app'}) already serves this data folder`));
  }
}

export interface Hub {
  url: string;
  /** URL that opens the UI with the access token. */
  uiUrl: string;
  token: string;
  port: number;
  orchestrator: Orchestrator;
  /** Windows connected (the shared VS Code hub) and workflows still going. */
  status(): { windows: number; active: number };
  /** What to ask before the app's window closes (attention.ts); undefined when no workflow is at work. */
  closeQuestion(): ReturnType<typeof closeQuestion>;
  close(): Promise<void>;
}

const GITHUB_MCP_ID = 'github';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
};

const isDir = (p: unknown) => {
  try {
    return typeof p === 'string' && path.isAbsolute(p) && fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** Files the OS would execute when "opened". */
const RUNNABLE = /\.(exe|com|bat|cmd|ps1|psm1|vbs|vbe|js|jse|wsf|wsh|hta|msi|msp|scr|lnk|url|reg|jar|cpl|pif|application|appref-ms|sh|command|app)$/i;

/** Calls that change nothing: a repeat simply runs again. Every other call runs once per client operation id. */
const READ_ONLY = new Set([
  'host.info', 'settings.get', 'usage.get', 'quota.antigravity.status', 'files.read', 'changes.copy', 'changes.copyFile', 'changes.file', 'capabilities.get', 'capabilities.presets',
  'extensions.list', 'extensions.packSkills', 'github.status', 'skills.read', 'providers.list', 'providers.templates', 'providers.models',
  'catalog.list', 'presets.list', 'assign.preview', 'workflows.list', 'workflows.get', 'agents.events', 'workflows.search',
  'workflows.preflight', 'workflows.memory', 'workflows.cost', 'workflows.sharedContext', 'memory.projects', 'memory.list',
  'resources.gpus', 'resources.gpuDetail', 'processes.inspect', 'graphify.status', 'graphify.graph', 'codegraph.status', 'codegraph.graph',
  'update.get',
]);

/** Constant-time token check. */
const tokenOk = (given: string | null, token: string) => {
  const a = Buffer.from(given ?? '');
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
};

export function defaultDataDir(): string {
  if (process.env.AIVENUE_HOME) return process.env.AIVENUE_HOME;
  const dir = path.join(os.homedir(), '.aivenue');
  // The app used to be called AgentHub: carry its data folder over once.
  const legacy = path.join(os.homedir(), '.agenthub');
  if (!fs.existsSync(dir) && fs.existsSync(legacy)) {
    try {
      fs.renameSync(legacy, dir);
    } catch {
      fs.cpSync(legacy, dir, { recursive: true });
    }
  }
  return dir;
}

export async function startHub(opts: HubOptions): Promise<Hub> {
  const dataDir = opts.dataDir ?? defaultDataDir();
  fs.mkdirSync(dataDir, { recursive: true });
  // Whose chats these are: the VS Code extension's, or the app's (with its browser preview).
  const side = opts.hooks.host === 'vscode' ? 'vscode' : 'app';
  // One runner per side: two hubs on the same workflows would each resume and run them.
  let lease: { release: () => Promise<void> } | undefined;
  if (opts.exclusive !== false) {
    try {
      lease = await holdOsLock(lockName(dataDir, `hub-${side}`));
    } catch {
      // a platform without these locks (not one Aivenue ships for): one hub per side is not enforced there
      lease = { release: async () => undefined };
    }
    if (!lease) throw new HubBusyError(side);
  }
  const token = randomBytes(24).toString('hex');
  const clients = new Set<WebSocket>();
  const push = (m: PushMessage) => {
    const msg = JSON.stringify({ push: m });
    for (const c of clients) if (c.readyState === c.OPEN) c.send(msg);
  };

  const settings = new SettingsStore(dataDir);
  setLocale(settings.get().locale);
  const secrets = opts.secrets ?? new FileSecretStore(dataDir);
  const registry = new ProviderRegistry(dataDir, secrets, () => push({ topic: 'providers', data: registry.list() }));
  registry.terminalHook = opts.hooks.openTerminal;
  await registry.ready;
  const pushUsage = (refresh?: boolean) =>
    usage
      .summary(registry.specs(), { refresh })
      .then((data) => push({ topic: 'usage', data }))
      .catch(() => undefined);
  const usage = new UsageTracker(dataDir, () => void pushUsage());
  usage.antigravity = new AntigravityQuota(secrets, () => void pushUsage(true));
  // Official quotas change even when nothing runs here (other devices, the CLI itself): re-read every 5 minutes.
  const usageTimer = setInterval(() => void pushUsage(true), 5 * 60 * 1000);
  usageTimer.unref();
  // A first reading, so auto assignment knows current quotas right away.
  void pushUsage(true);
  registry.catalogLoader = () => loadCatalog(dataDir);
  const capabilities = new CapabilityStore(dataDir, secrets);
  const capsState = async () => ({ config: capabilities.get(), skills: capabilities.listSkills(), projectSkills: capabilities.listProjectSkills(), missingKeys: await capabilities.missingKeys() });
  const capsChanged = async () => {
    const data = await capsState();
    push({ topic: 'capabilities', data });
    return data;
  };
  // GitHub: the CLI's browser sign-in serves git push, `gh` and the GitHub MCP server alike.
  const github = new GithubService(registry, (data) => push({ topic: 'github', data }));
  usage.githubToken = () => github.getToken();
  capabilities.ghToken = () => github.getToken();
  void github.check().catch(() => undefined);
  const githubMcpOn = () => capabilities.get().mcpServers.some((s) => s.id === GITHUB_MCP_ID && s.enabled);
  // The VS Code extension's chats are its own; the app (and its browser preview) keeps its own.
  const store = new RunStore(dataDir, side);
  try {
    // Read once at the start, like the other files: the settings page then names a damaged one from the beginning.
    store.loadPresets();
  } catch {
    // cannot be read right now: read when it is asked for
  }
  const attachments = new AttachmentStore(dataDir, side);
  // Built-in extensions (Ponytail, Agent Skills, Graphify, OmniRoute): off until the user turns them on.
  const extensions = new ExtensionService({ dataDir, bundledDir: opts.bundledDir ?? path.join(path.dirname(opts.bridgePath), 'bundled'), capabilities, registry, secrets, onChange: (data) => push({ topic: 'extensions', data }), onPackChange: (data) => push({ topic: 'packSkills', data }), openExternal: (url) => opts.hooks.openExternal?.(url) });
  void extensions.init().catch(() => undefined);
  // The Graphify graph of the folders workflows work in, built by Aivenue while Graphify is on and installed.
  const graphify = new GraphifyService({ active: () => extensions.graphifyReady(), onChange: (data) => push({ topic: 'graphify', data }), log: (line) => console.warn(line) });
  // The CodeGraph index of those folders, while CodeGraph is on and installed (its own copy in Aivenue's tools folder).
  const codegraph = new CodeGraphService({ active: () => extensions.codegraphReady(), command: () => extensions.codegraphCommand(), onChange: (data) => push({ topic: 'codegraph', data }), log: (line) => console.warn(line) });
  let baseUrl = '';
  const orchestrator = new Orchestrator({
    registry,
    store,
    usage,
    capabilities,
    attachments,
    dataDir,
    bridgePath: opts.bridgePath,
    hubUrl: () => baseUrl,
    push: (m) => {
      push(m);
      outside(m);
    },
    github: () => github.promptInfo(githubMcpOn()),
    securityAudit: () => extensions.securityAuditSkill(),
    ghFixCi: () => extensions.ghFixCiSkill(),
    ghAddressComments: () => extensions.ghAddressCommentsSkill(),
    graphify,
    codegraph,
    servedBy: (provider, model, from, to) => (provider === 'omniroute' ? extensions.servedBy(model ?? registry.defaults(provider).model, from, to) : Promise.resolve(undefined)),
  });
  attachments.owns = (runId) => orchestrator.runs.has(runId);
  // What happens while nobody looks is told outside the page too. (A shell that cannot, e.g. a window just closed, stops no workflow.)
  const newsOf = noticer(orchestrator.runs);
  let waiting = 0;
  const outside = (m: PushMessage) => {
    try {
      if (m.topic === 'workflow')
        for (const n of newsOf(m.data)) {
          push({ topic: 'notice', data: n });
          if (mayNotify(settings.get().notify, n.kind)) opts.hooks.notify?.(n);
        }
      if (m.topic !== 'workflows') return;
      const count = new Set(m.data.filter((w) => w.waiting && !w.resumesAt).map((w) => w.threadId)).size;
      if (count !== waiting) opts.hooks.setWaiting?.((waiting = count));
    } catch (e) {
      console.warn(`[notify] ${(e as Error).message}`);
    }
  };
  // Settings → General: how long kept CLIs stay idle after their workflow ended.
  orchestrator.setCliIdleMinutes(settings.get().cliIdleMinutes ?? 5);
  // Workflows an update or a restart cut off go on by themselves (Settings → General can turn it off).
  const resumeTimer = settings.get().autoResume === false ? undefined : setTimeout(() => orchestrator.autoResume(), 3000);
  void registry.checkAll();
  /** The settings changed, on this side or the other: the page, and what else goes by them. */
  const settingsChanged = (before: AppSettings) => {
    const v = settings.get();
    setLocale(v.locale);
    if (v.cliIdleMinutes !== before.cliIdleMinutes) orchestrator.setCliIdleMinutes(v.cliIdleMinutes ?? 5);
    push({ topic: 'settings', data: v });
    if (v.locale !== before.locale) void registry.checkAll();
    if (v.checkUpdates !== before.checkUpdates) void updates.look();
    return v;
  };
  // The app and VS Code run side by side on these files: what the other one changed shows here within seconds.
  const followTimer = setInterval(async () => {
    try {
      const was = settings.follow();
      if (was) settingsChanged(was);
      if (registry.follow()) push({ topic: 'providers', data: registry.list() });
      const could = capabilities.follow();
      if (could) {
        extensions.follow(could.extensions);
        await capsChanged();
      }
    } catch (e) {
      // (A file edited by hand into something no version writes: not a reason to end the hub.)
      console.warn(`[follow] ${(e as Error).message}`);
    }
  }, 3000);
  followTimer.unref();

  const version = opts.version ?? (typeof __AIVENUE_VERSION__ === 'string' ? __AIVENUE_VERSION__ : '0.1.0');
  const build = typeof __AIVENUE_BUILD__ === 'string' ? __AIVENUE_BUILD__ : 'dev';
  const updates = new UpdateCheck({ dataDir, host: opts.hooks.host, version, build, on: () => settings.get().checkUpdates !== false, tell: (data) => push({ topic: 'update', data }), ask: opts.askRelease });

  const graphFolder = (cwd: unknown): string => {
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || !orchestrator.isRunFolder(cwd)) throw new Error(L('這不是任何對話的工作資料夾', 'Not the working folder of any chat'));
    return cwd;
  };

  const methods: Record<string, (p: any) => unknown> = {
    'host.info': (): HostInfo => ({
      host: opts.hooks.host,
      defaultCwd: opts.hooks.defaultCwd?.(),
      dataDir,
      version,
      build,
      canPickFolder: !!opts.hooks.pickFolder,
      canPickFiles: !!opts.hooks.pickFiles,
      secureSecrets: registry.secureSecrets,
      brokenFiles: brokenFiles(dataDir),
    }),
    'host.pickFolder': () => opts.hooks.pickFolder?.(),
    // Folders only: on the desktop, opening a file path would run it if it is a program or script.
    'host.openPath': (p: { path: string }) => {
      if (!isDir(p.path)) throw new Error('only folders can be opened');
      return opts.hooks.openPath?.(p.path);
    },
    'host.openExternal': (p: { url: string }) => {
      if (!/^https?:\/\//.test(p.url)) throw new Error('only http(s) links can be opened');
      return opts.hooks.openExternal?.(p.url);
    },
    'host.appearance': (p: { dark?: boolean }) => {
      opts.hooks.setAppearance?.({ dark: p?.dark === true });
    },
    'settings.get': () => settings.get(),
    'settings.set': (p: { patch: Partial<AppSettings> }) => {
      const was = settings.get();
      settings.set(p.patch);
      return settingsChanged(was);
    },
    'update.get': () => updates.newer(),
    'usage.get': (p?: { refresh?: boolean; last?: boolean }) => usage.summary(registry.specs(), { refresh: p?.refresh, last: p?.last }),
    // Antigravity's quota needs a Google sign-in of its own (the CLI's stays in the OS keyring).
    'quota.antigravity.status': () => usage.antigravity!.status(),
    'quota.antigravity.connect': () => usage.antigravity!.connect(opts.hooks.openExternal),
    'quota.antigravity.disconnect': async () => {
      await usage.antigravity!.disconnect();
      void pushUsage(true);
    },
    'attachments.upload': (p: { name: string; mime: string; data: string }) => attachments.saveUpload(p.name, p.mime, p.data),
    'attachments.pick': async () => {
      const files = await opts.hooks.pickFiles?.();
      return files?.length ? attachments.importFiles(files) : [];
    },
    'attachments.discard': (p: { attachment: Attachment }) => attachments.discard(p.attachment),
    'files.read': (p: { path: string }) => orchestrator.readOutput(p.path),
    // One file's changed lines since a message's workflow started.
    'changes.file': (p: { id: string; path: string }) => orchestrator.fileChange(p.id, p.path),
    // What 「還原」 would do for a row of a message's files (or all of them), 「還原」 itself, and 「取消還原」.
    'changes.plan': (p: { id: string; row?: RestoreRow }) => orchestrator.restorePlan(p.id, p.row),
    'workflows.restore': (p: { id: string; row?: RestoreRow; anyway?: string[] }) => orchestrator.restoreFiles(p.id, p.row, p.anyway),
    'workflows.undoRestore': (p: { id: string }) => orchestrator.undoRestore(p.id),
    // What an isolated copy would bring into the project, and one of its files' changed lines.
    'changes.copy': (p: { id: string }) => orchestrator.copyChanges(p.id),
    'changes.copyFile': (p: { id: string; path: string; from?: string }) => orchestrator.copyFileChange(p.id, p.path, p.from),
    'files.open': (p: { path: string; reveal?: boolean }) => {
      if (!orchestrator.isOutputFile(p.path)) throw new Error('not an output of any run');
      // Programs and scripts an agent wrote are shown in their folder, never run by a click.
      const runnable = opts.hooks.host === 'desktop' && RUNNABLE.test(p.path);
      return opts.hooks.openPath?.(p.reveal || runnable ? path.dirname(p.path) : p.path);
    },
    'capabilities.get': () => capsState(),
    'capabilities.saveServer': async (p: { server: McpServerConfig; secrets?: Record<string, string> }) => {
      await capabilities.saveServer(p.server, p.secrets);
      return capsChanged();
    },
    'capabilities.deleteServer': async (p: { id: string }) => {
      await capabilities.deleteServer(p.id);
      return capsChanged();
    },
    'capabilities.testServer': async (p: { id: string }) => probeMcpServer(await capabilities.resolveServer(p.id)),
    'extensions.list': () => extensions.list(),
    'extensions.setEnabled': (p: { id: ExtensionId; enabled: boolean }) => extensions.setEnabled(p.id, !!p.enabled),
    'extensions.setOptions': (p: { id: ExtensionId; level?: PonytailLevel; skill?: string; on?: boolean }) => extensions.setOptions(p),
    'extensions.packSkills': () => extensions.packSkills(),
    'extensions.setPackSkill': (p: { id: PackSkillId; on: boolean }) => extensions.setPackSkill(p.id, !!p.on),
    'extensions.retry': (p: { id: ExtensionId }) => extensions.retry(p.id),
    'extensions.uninstall': (p: { id: ExtensionId }) => extensions.uninstall(p.id),
    'extensions.refresh': () => extensions.refreshOmni(true),
    'extensions.omniPassword': () => extensions.omniPassword(),
    'extensions.omniCandidates': (p: { model: string }) => extensions.omniCandidates(p.model),
    'extensions.omniPin': (p: { model: string }) => extensions.omniPin(p.model),
    'extensions.omniConnect': (p: { provider: string; apiKey: string }) => extensions.omniConnect(p),
    'extensions.omniOpenRouter': () => extensions.omniOpenRouter(),
    'extensions.omniDisconnect': (p: { id: string }) => extensions.omniDisconnect(p.id),
    // A check can outlast the UI's 2-minute call limit (a free model may queue): it runs on and the status shows it.
    'extensions.omniCheckModels': (p: { id: string; confirmed?: string[]; models?: string[] }) => (void extensions.omniCheckModels(p.id, { confirmed: Array.isArray(p.confirmed) ? p.confirmed : [], models: Array.isArray(p.models) ? p.models : undefined }), extensions.list()),
    'extensions.omniOnlyChecked': (p: { on: boolean }) => extensions.omniOnlyChecked(p.on),
    'extensions.omniTest': (p: { id: string; paid?: boolean; confirmed?: string | null }) => (void extensions.omniTest(p.id, { paid: !!p.paid, confirmed: p.confirmed ?? null }), extensions.list()),
    'extensions.omniVouch': (p: { id: string; on: boolean }) => extensions.omniVouch(p.id, !!p.on),
    'extensions.omniSetTestModel': (p: { id: string; model?: string | null }) => extensions.omniSetTestModel(p.id, p.model ?? null),
    'capabilities.presets': () => MCP_PRESETS.map(({ id, name, zh, en, docsUrl }) => ({ id, name, zh, en, docsUrl })),
    'capabilities.addPreset': async (p: { id: string; headed?: boolean }) => {
      const preset = MCP_PRESETS.find((x) => x.id === p.id);
      if (!preset) throw new Error(`unknown preset ${p.id}`);
      await capabilities.saveServer(preset.build({ headed: !!p.headed }));
      return capsChanged();
    },
    'github.status': (p?: { refresh?: boolean }) => (p?.refresh ? github.check() : github.status()),
    'github.install': () => github.install(),
    'github.login': () => github.login(),
    'github.logout': () => github.logout(),
    // GitHub's official MCP server, authorized with the GitHub CLI's sign-in (read when an agent starts).
    'github.enableMcp': async (p: { write?: boolean }) => {
      if (!github.status().auth.loggedIn) throw new Error('Sign in to GitHub first');
      await capabilities.saveServer({
        id: GITHUB_MCP_ID,
        name: 'GitHub',
        enabled: true,
        transport: 'http',
        url: 'https://api.githubcopilot.com/mcp/',
        headers: { Authorization: { ghToken: true, prefix: 'Bearer ' }, ...(p?.write ? {} : { 'X-MCP-Readonly': 'true' }) },
        description: p?.write ? 'GitHub (read and write; agents ask you before external actions)' : 'GitHub (read-only)',
      });
      return capsChanged();
    },
    'capabilities.setInstructions': (p: { instructions: CapabilitiesConfig['instructions'] }) => {
      capabilities.setInstructions(p.instructions);
      return capsChanged();
    },
    'skills.read': (p: { name: string }) => capabilities.readSkill(p.name),
    'skills.save': (p: { name: string; content: string }) => {
      capabilities.saveSkill(p.name, p.content);
      return capsChanged();
    },
    'skills.delete': (p: { name: string }) => {
      capabilities.deleteSkill(p.name);
      return capsChanged();
    },
    'skills.set': (p: { name: string; enabled?: boolean; roles?: InstructionRole[] }) => {
      capabilities.setSkill(p.name, { enabled: p.enabled, roles: p.roles });
      return capsChanged();
    },
    // Turning a skill on approves the content the user looked at (its hash); findings need acceptFindings.
    'skills.approve': (p: { name: string; hash: string; acceptFindings?: boolean }) => {
      capabilities.approveSkill(p.name, p.hash, p.acceptFindings === true);
      return capsChanged();
    },
    'skills.approveProject': (p: { dir: string; hash: string; acceptFindings?: boolean }) => {
      capabilities.approveProjectSkill(p.dir, p.hash, p.acceptFindings === true);
      return capsChanged();
    },
    'skills.disableProject': (p: { dir: string }) => {
      capabilities.disableProjectSkill(p.dir);
      return capsChanged();
    },
    'skills.import': async () => {
      const folder = await opts.hooks.pickFolder?.();
      if (!folder) return null;
      const name = capabilities.importSkill(folder);
      await capsChanged();
      return name;
    },
    'skills.openFolder': (p: { name?: string }) => {
      if (p.name && !/^[\w.-]+$/.test(p.name)) throw new Error('invalid skill name');
      // A skill waiting for approval is in the review area, not the library.
      return opts.hooks.openPath?.(p.name ? (capabilities.folderOf(p.name) ?? path.join(capabilities.skillsDir, p.name)) : capabilities.skillsDir);
    },
    'providers.list': () => registry.list(),
    'providers.templates': () => ({ templates: PROVIDER_TEMPLATES, builtins: BUILTIN_PROVIDERS }),
    // Re-check = everything: where the CLIs are (a folder put on PATH meanwhile counts), sign-in, the model lists (read again
    // from the CLIs) and, for the whole page, usage and live quotas.
    'providers.refresh': async (p: { id?: string }) => {
      refreshPathCache();
      if (p?.id) {
        registry.forgetModels(p.id);
        await registry.checkAuth(p.id);
      } else {
        for (const s of registry.specs()) registry.forgetModels(s.id);
        await Promise.all([registry.checkAll(), usage.summary(registry.specs(), { refresh: true }).catch(() => undefined)]);
      }
      return registry.list();
    },
    'providers.login': (p: { id: string; option?: string }) => registry.login(p.id, p.option),
    'providers.logout': (p: { id: string }) => registry.logout(p.id),
    'providers.install': (p: { id: string }) => registry.install(p.id),
    'providers.uninstall': (p: { id: string }) => registry.uninstall(p.id),
    'providers.save': (p: { spec: ProviderSpec }) => {
      registry.upsert(p.spec);
      // A background check: its failure is the provider's state, never an unhandled rejection that ends the hub.
      void registry.checkAuth(p.spec.id).catch(() => undefined);
      return registry.list();
    },
    'providers.delete': (p: { id: string }) => registry.remove(p.id),
    'providers.setOrder': (p: { ids: string[] }) => registry.setOrder(p.ids),
    'providers.setColor': (p: { id: string; color?: string }) => registry.setColor(p.id, p.color),
    'providers.setSharedOnly': (p: { id: string; on: boolean }) => registry.setSharedOnly(p.id, p.on),
    'providers.setQuotaCap': (p: { id: string; window: string; percent?: number }) => registry.setQuotaCap(p.id, p.window, p.percent),
    // Where a CLI is: picked in the shell's file dialog (closed without a file: nothing changes) or typed; neither: looked for again.
    'providers.setProgram': async (p: { id: string; pick?: boolean; path?: string }) => {
      const file = p.pick ? (await opts.hooks.pickFiles?.())?.[0] : p.path;
      if (!p.pick || file) await registry.setProgram(p.id, file);
    },
    'providers.addAccount': (p: { id: string; name: string }) => registry.addAccount(p.id, p.name),
    'providers.removeAccount': (p: { id: string; deleteData?: boolean }) => registry.removeAccount(p.id, !!p.deleteData),
    'providers.reset': (p: { id: string }) => {
      registry.reset(p.id);
      void registry.checkAuth(p.id).catch(() => undefined);
    },
    'providers.test': (p: { id: string }) => orchestrator.testProvider(p.id),
    'providers.setAuthMode': (p: { id: string; mode: 'subscription' | 'api'; baseUrl?: string }) => registry.setAuthMode(p.id, p.mode, p.baseUrl),
    'providers.setApiKey': (p: { id: string; key?: string }) => registry.setApiKey(p.id, p.key),
    // A failed read must not empty the menus (the registry falls back; this only guards an unexpected error).
    'providers.models': (p: { id: string; refresh?: boolean }) =>
      registry.listModels(p.id, p.refresh).catch((e) => {
        console.warn(`[models] ${p.id}: ${(e as Error).message}`);
        return (registry.get(p.id)?.models ?? []).map((id) => ({ id }));
      }),
    'catalog.list': (p: { refresh?: boolean }) => loadCatalog(dataDir, p?.refresh),
    'catalog.add': async (p: { providerId?: string; key?: string; model?: string; extraEnv?: Record<string, string>; custom?: { name: string; baseURL: string; model: string } }) => {
      const cp = p.providerId ? (await loadCatalog(dataDir)).find((x) => x.id === p.providerId) : undefined;
      return registry.addFromCatalog(cp, p);
    },
    'providers.setDefaults': (p: { id: string; model?: string; effort?: string }) => registry.setDefaults(p.id, p.model, p.effort),
    'presets.list': () => store.loadPresets(),
    'presets.save': (p: { preset: WorkflowPreset }) => {
      const list = store.loadPresets().filter((x) => x.id !== p.preset.id);
      list.push(p.preset);
      store.savePresets(list);
      return list;
    },
    'presets.delete': (p: { id: string }) => {
      const list = store.loadPresets().filter((x) => x.id !== p.id);
      store.savePresets(list);
      return list;
    },
    'assign.preview': (p: { config: Pick<WorkflowConfig, 'assignment' | 'attachments'> }) => orchestrator.settledAssignment(p.config),
    'workflows.list': () => orchestrator.summaries(),
    'workflows.get': (p: { id: string }) => {
      // (Its first message's record, or its own, may have been unreadable only as Aivenue started.)
      orchestrator.reread(orchestrator.runs.get(p.id)?.config.threadId ?? p.id);
      return orchestrator.runs.get(p.id) ?? null;
    },
    'workflows.start': (p: { config: WorkflowConfig }) => orchestrator.start(p.config).id,
    'workflows.cancel': (p: { id: string }) => orchestrator.cancel(p.id),
    'workflows.pause': (p: { id: string }) => orchestrator.pause(p.id),
    'workflows.resume': (p: { id: string; note?: string }) => orchestrator.resume(p.id, p.note),
    'workflows.resumeInterrupted': (p: { id: string }) => orchestrator.resumeInterrupted(p.id),
    'workflows.say': (p: { id: string; text: string; attachments?: Attachment[] }) => orchestrator.interject(p.id, p.text ?? '', p.attachments ?? []),
    'workflows.continueDenied': (p: { id: string; deniedId: string }) => orchestrator.continueDenied(p.id, p.deniedId),
    'workflows.edit': (p: { id: string; goal: string; config?: WorkflowConfig }) => orchestrator.editAndResend(p.id, p.goal, p.config),
    'workflows.updateConfig': (p: { id: string; patch: Parameters<Orchestrator['updateConfig']>[1]; restart?: boolean }) => {
      orchestrator.updateConfig(p.id, p.patch, !!p.restart);
      return true;
    },
    'workflows.compactShared': (p: { id: string }) => (orchestrator.compactSharedNow(p.id), true),
    'workflows.organizeShared': async (p: { id: string }) => (await orchestrator.organizeSharedNow(p.id), true),
    'workflows.compactAgent': (p: { id: string; agentId: string }) => (orchestrator.compactAgentNow(p.id, p.agentId), true),
    'workflows.contextAsk': (p: { id: string; action: 'compact' | 'later' | 'mute' }) => (orchestrator.answerContextAsk(p.id, p.action), true),
    'workflows.compactFailed': (p: { id: string; pick?: { provider: string; model?: string; effort?: string } }) => (orchestrator.answerCompactFailed(p.id, p.pick), true),
    'workflows.decide': (p: { id: string; decisionId: string; optionId: string; text?: string }) => orchestrator.decide(p.id, p.decisionId, p.optionId, p.text),
    'workflows.approve': (p: { id: string; approvalId: string; decision: 'allow' | 'always' | 'deny'; message?: string }) => orchestrator.approve(p.id, p.approvalId, p.decision, p.message),
    'workflows.worktree': (p: { id: string; action: 'apply' | 'discard' | 'keep' }) => orchestrator.worktreeAction(p.id, p.action),
    'workflows.delete': (p: { id?: string; ids?: string[] }) => orchestrator.delete(p.ids ?? p.id!),
    'workflows.rename': (p: { id: string; title: string }) => orchestrator.rename(p.id, p.title),
    'agents.events': (p: { workflowId: string; agentId: string }) => orchestrator.events(p.workflowId, p.agentId),
    'agents.stop': (p: { workflowId: string; agentId: string }) => (orchestrator.stopAgent(p.workflowId, p.agentId), true),
    'agents.close': (p: { workflowId: string; agentId: string }) => (orchestrator.closeAgent(p.workflowId, p.agentId), true),
    'agents.rerun': (p: { workflowId: string; agentId: string; provider?: string }) => orchestrator.rerunAgent(p.workflowId, p.agentId, p.provider),
    'agents.switchTargets': (p: { workflowId: string; agentId: string }) => orchestrator.switchTargets(p.workflowId, p.agentId),
    'workflows.search': (p: { id: string; query: Parameters<Orchestrator['search']>[1] }) => orchestrator.search(p.id, p.query ?? {}),
    'workflows.preflight': (p: { config: WorkflowConfig }) => orchestrator.preflight(p.config),
    'workflows.export': (p: { id: string; mask?: boolean }) => orchestrator.exportRun(p.id, p.mask !== false),
    'workflows.exportPdf': (p: { id: string }) => orchestrator.exportPdf(p.id),
    'workflows.distilSkill': (p: { id: string }) => orchestrator.distilSkill(p.id),
    'workflows.setMemoryMode': (p: { id: string; mode: 'full' | 'readonly' | 'off' }) => orchestrator.setMemoryMode(p.id, p.mode),
    'workflows.memory': (p: { id: string }) => orchestrator.memoryForRun(p.id),
    'workflows.cost': (p: { id: string }) => orchestrator.costOf(p.id),
    'workflows.remember': (p: { id: string; text: string; noteId?: string; ts?: number; request?: { id: string; at: number } }) => orchestrator.memoryRemember(p.id, p.text, { noteId: p.noteId, ts: p.ts, request: p.request }),
    'memory.projects': () => orchestrator.memoryProjects(),
    'memory.list': (p: { projectId: string }) => orchestrator.memoryList(p.projectId),
    'memory.update': (p: { projectId: string; id: string; patch: MemoryPatch; version?: number }) => orchestrator.memoryUpdate(p.projectId, p.id, p.patch, p.version),
    'memory.delete': (p: { projectId: string; id: string }) => orchestrator.memoryDelete(p.projectId, p.id),
    'memory.relink': (p: { projectId: string; cwd: string }) => orchestrator.memoryRelink(p.projectId, p.cwd),
    'resources.gpus': () => orchestrator.gpus(),
    'resources.gpuDetail': () => orchestrator.gpuDetail(),
    'processes.inspect': (p: { workflowId: string; pid: number }) => orchestrator.inspectProcess(p.workflowId, p.pid),
    'processes.stop': (p: { workflowId: string; pid: number }) => orchestrator.stopProcess(p.workflowId, p.pid),
    'workflows.sharedContext': (p: { id: string }) => orchestrator.sharedContext(p.id),
    // A workflow's folder only (as files.read takes only a run's outputs): no other folder is read or built.
    'graphify.status': (p: { cwd: string }) => graphify.status(graphFolder(p?.cwd)),
    'graphify.graph': (p: { cwd: string }) => graphify.graph(graphFolder(p?.cwd)),
    // Started, not awaited: the status pushes say how it goes (a big project takes minutes).
    // CodeGraph's index of the same folders: its state, its graph for the window (read-only), and a rebuild.
    'codegraph.status': (p: { cwd: string }) => codegraph.status(graphFolder(p?.cwd)),
    'codegraph.graph': (p: { cwd: string }) => codegraph.graph(graphFolder(p?.cwd)),
    'codegraph.rebuild': (p: { cwd: string }) => {
      const cwd = graphFolder(p?.cwd);
      if (!codegraph.active()) throw new Error(L('CodeGraph 沒有開啟或還沒安裝好', 'CodeGraph is off or not installed yet'));
      void codegraph.ensure(cwd, 'rebuild');
      return codegraph.status(cwd);
    },
    'graphify.rebuild': (p: { cwd: string }) => {
      const cwd = graphFolder(p?.cwd);
      if (!graphify.active()) throw new Error(L('Graphify 沒有開啟或還沒安裝好', 'Graphify is off or not installed yet'));
      void graphify.ensure(cwd, 'rebuild');
      return graphify.status(cwd);
    },
  };

  const readBody = (req: http.IncomingMessage) =>
    new Promise<string>((resolve, reject) => {
      let body = '';
      // Decoded as a stream: a character split between two chunks (e.g. a hand-off in Chinese from the bridge) stays whole.
      req.setEncoding('utf8');
      req.on('data', (c: string) => {
        body += c;
        if (body.length > 5_000_000) reject(new Error('body too large'));
      });
      req.on('end', () => resolve(body));
      req.on('error', reject);
    });

  const json = (res: http.ServerResponse, code: number, data: unknown) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(data));
  };

  /**
   * One tool call of an agent. It may wait for the user much longer than the bridge's fetch waits for an answer to begin
   * (5 minutes), so the headers go out at once and a space every minute; the JSON after them reads the same. When the
   * connection closes before the answer, nobody waits for it any more: the tool is told.
   */
  const bridgeCall = async (secret: string, body: any, res: http.ServerResponse) => {
    const caller = new AbortController();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.flushHeaders();
    const beat = setInterval(() => res.write(' '), opts.callBeatMs ?? 60_000);
    res.on('close', () => {
      clearInterval(beat);
      if (!res.writableFinished) caller.abort();
    });
    let answer: { text: string } | { error: string };
    try {
      answer = { text: await orchestrator.callTool(secret, String(body.name), body.arguments ?? {}, caller.signal) };
    } catch (e) {
      answer = { error: (e as Error).message };
    }
    clearInterval(beat);
    res.end(JSON.stringify(answer));
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    // MCP bridge API (authenticated by the per-agent session secret)
    if (url.pathname.startsWith('/bridge/')) {
      const secret = String(req.headers['x-aivenue-session'] ?? '');
      try {
        if (url.pathname === '/bridge/tools' && req.method === 'GET') return json(res, 200, { tools: orchestrator.toolsFor(secret) });
        if (url.pathname === '/bridge/servers' && req.method === 'GET') return json(res, 200, { servers: orchestrator.proxyServersFor(secret) });
        if (url.pathname === '/bridge/call' && req.method === 'POST') return bridgeCall(secret, JSON.parse(await readBody(req)), res);
        return json(res, 404, { error: 'not found' });
      } catch (e) {
        return json(res, 200, { error: (e as Error).message });
      }
    }
    // Attachment files (thumbnails / downloads). Same token as the UI socket.
    if (url.pathname === '/file') {
      const p = url.searchParams.get('path') ?? '';
      if (!tokenOk(url.searchParams.get('token'), token) || !(attachments.servable(p) || orchestrator.isOutputFile(p))) {
        res.writeHead(403);
        return res.end();
      }
      return fs.readFile(p, (err, data) => {
        if (err) {
          res.writeHead(404);
          return res.end();
        }
        const ext = path.extname(p).toLowerCase();
        const type = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp' }[ext];
        // Only images render inline; everything else downloads (never served as active content).
        res.writeHead(200, { 'content-type': type ?? 'application/octet-stream', 'content-disposition': type ? 'inline' : `attachment; filename="${encodeURIComponent(path.basename(p))}"`, 'x-content-type-options': 'nosniff', 'cache-control': attachments.servable(p) ? 'private, max-age=3600' : 'no-store' });
        res.end(data);
      });
    }
    // Static UI. Only the shell knows the token, which the page needs to open the socket.
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/' || !path.extname(rel)) rel = '/index.html';
    const root = path.resolve(opts.uiDir);
    const file = path.resolve(root, '.' + path.posix.normalize(rel));
    if (!file.startsWith(root + path.sep)) {
      res.writeHead(403);
      return res.end();
    }
    fs.readFile(file, (err, data) => {
      if (err) {
        res.writeHead(404);
        return res.end('not found');
      }
      res.writeHead(200, {
        'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
        'cache-control': 'no-cache',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        // Even if agent text ever got rendered as HTML, it could not run scripts or send data elsewhere.
        'content-security-policy': [
          `default-src 'self'`,
          `script-src 'self'`,
          `style-src 'self' 'unsafe-inline'`,
          `img-src 'self' data: blob:`,
          `connect-src 'self' ws://127.0.0.1:${port} http://127.0.0.1:${port}`,
          `object-src 'none'`,
          `base-uri 'none'`,
          `form-action 'none'`,
          `frame-ancestors 'none'`,
        ].join('; '),
      });
      res.end(data);
    });
  });

  const wss = new WebSocketServer({ noServer: true });
  const ops = new OpLog(path.join(dataDir, `hub-ops-${side}.json`), (op) => store.unsavedOp(op));
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/ws' || !tokenOk(url.searchParams.get('token'), token)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    const win = url.searchParams.get('window') ?? undefined;
    // A VS Code window's control channel: the hub's way to ask that window to do things (not a UI client).
    if (url.searchParams.get('role') === 'window') {
      if (!opts.windows || !win) {
        socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => opts.windows!.attach(win, ws, url.searchParams.has('listens')));
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req, win));
  });

  wss.on('connection', (ws: WebSocket, _req: http.IncomingMessage, win?: string) => {
    clients.add(ws);
    ws.on('close', () => clients.delete(ws));
    ws.on('message', async (raw) => {
      let req: RpcRequest;
      try {
        req = JSON.parse(raw.toString());
      } catch {
        return;
      }
      const reply = (r: RpcResponse) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(r));
      const fn = methods[req.method];
      if (!fn) return reply({ id: req.id, error: `unknown method: ${req.method}` });
      try {
        // Runs as the window whose webview called (its folder dialog, its project); a change runs once per `op`. A change
        // is on disk before it is answered or kept as done: a hub that stops right after loses nothing it confirmed. (One
        // that cannot be saved took effect all the same, and is answered so; its conversation says that it is not saved.)
        // The operation's id and answer are written into the runs it changed, with the change (store.ts): a hub that
        // stops before its operation log is saved still answers a resend from them instead of running it again.
        const change = !READ_ONLY.has(req.method);
        const op = req.op && change ? req.op : undefined;
        const run = async () => {
          if (op) store.beginOp(op);
          try {
            const r = await requestContext.run({ window: win, op }, () => fn(req.params ?? {}));
            if (op) store.endOp(op, { value: r });
            return r;
          } catch (e) {
            if (op) store.endOp(op, { error: (e as Error).message });
            throw e;
          } finally {
            if (change) store.flush();
          }
        };
        // A kept answer that stands for a workflow is answered with that workflow as it is now.
        const recorded = () => {
          const r = store.appliedOp(op!);
          const id = r && runRef(r.result);
          return id ? { ...r, result: orchestrator.runs.get(id) ?? null } : r;
        };
        // An effect outside Aivenue's records (replay.ts): marked as started on disk before it runs, never run twice.
        const result = await (op ? ops.once(op, run, recorded, NOT_REPLAYED.has(req.method)) : run());
        reply({ id: req.id, result: result ?? null });
      } catch (e) {
        reply({ id: req.id, error: (e as Error).message });
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  baseUrl = `http://127.0.0.1:${port}`;

  return {
    url: baseUrl,
    uiUrl: `${baseUrl}/?token=${token}`,
    token,
    port,
    orchestrator,
    status: () => ({
      windows: opts.windows?.count ?? 0,
      active: [...orchestrator.runs.values()].filter((r) => r.status === 'running' || r.status === 'paused' || r.status === 'waiting_human').length,
    }),
    closeQuestion: () => closeQuestion(orchestrator.runs.values(), settings.get().autoResume !== false),
    close: () =>
      new Promise((resolve) => {
        clearTimeout(resumeTimer);
        // Stop agent processes so no CLI keeps running after the app exits; the workflows stay resumable.
        try {
          orchestrator.suspendAll();
        } finally {
          // Also when saving failed (a full disk): the files with keys go.
          orchestrator.shutdown();
        }
        usage.flush();
        clearInterval(usageTimer);
        clearInterval(followTimer);
        updates.close();
        extensions.shutdown();
        graphify.shutdown();
        codegraph.shutdown();
        for (const c of clients) c.close();
        // Every connection ends with the hub, VS Code windows' control channels too: else the server waits on them.
        for (const c of wss.clients) c.terminate();
        wss.close();
        // The agents' CLIs (and what they started) are really gone, and their last words written, before another Aivenue may
        // take over, or this one exits.
        server.close(() => void orchestrator.stopsDone().then(() => store.eventsWritten()).then(() => lease?.release()).then(() => resolve()));
        server.closeAllConnections();
      }),
  };
}
