import { execFileSync, spawn, type ChildProcess, type ExecFileSyncOptionsWithStringEncoding, type SpawnOptions } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { endNow, endProcesses, endTree } from './endProcesses';
import { L } from './i18n';

const isWin = process.platform === 'win32';

export interface ResolvedCommand {
  /** Executable to spawn directly (never through a shell). */
  file: string;
  /** Arguments that must precede the user's arguments (e.g. the script path for node shims). */
  prefixArgs: string[];
  /** Human readable location. */
  display: string;
}

/** PATH used for child processes: the current PATH plus well-known install dirs. */
export function childPath(): string {
  const parts = (process.env.PATH || process.env.Path || '').split(path.delimiter).filter(Boolean);
  const extra: string[] = [];
  if (isWin) {
    if (process.env.APPDATA) extra.push(path.join(process.env.APPDATA, 'npm'));
    extra.push('C:\\Program Files\\nodejs', 'C:\\Program Files\\Git\\cmd', 'C:\\Program Files\\GitHub CLI');
    if (process.env.LOCALAPPDATA) {
      extra.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'cmd'));
      // winget "portable" installs (e.g. Antigravity CLI) put their command aliases here.
      extra.push(path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'));
      extra.push(path.join(process.env.LOCALAPPDATA, 'agy', 'bin'));
    }
    // uv and the tools it installs (e.g. graphify).
    extra.push(path.join(os.homedir(), '.local', 'bin'));
    // Freshly installed tools are in the registry PATH but not in an already-running app's env.
    extra.push(...readWindowsRegistryPath());
  } else {
    extra.push('/usr/local/bin', '/opt/homebrew/bin', path.join(os.homedir(), '.local', 'bin'), path.join(os.homedir(), '.npm-global', 'bin'), path.join(os.homedir(), '.volta', 'bin'));
    // Apps started from the desktop don't get the PATH set in ~/.bashrc / ~/.zshrc (nvm, fnm, ~/.local/bin...).
    extra.push(...readLoginShellPath());
  }
  for (const e of extra) if (!parts.some((p) => p.toLowerCase() === e.toLowerCase())) parts.push(e);
  return parts.join(path.delimiter);
}

/** Read PATH again from the registry / login shell (after installing a tool while the app runs). */
export function refreshPathCache(): void {
  shellPathCache = undefined;
  registryPathCache = undefined;
}

let shellPathCache: string[] | undefined;
/** PATH as the user's login shell sets it (read once; empty when it can't be read within 3 s). */
function readLoginShellPath(): string[] {
  if (shellPathCache) return shellPathCache;
  shellPathCache = [];
  try {
    const shell = process.env.SHELL || '/bin/bash';
    // In a session of its own: an interactive shell takes the terminal Aivenue was started from, and a second one at that
    // moment stops all that runs in it. And it does not listen to SIGTERM.
    const own: ExecFileSyncOptionsWithStringEncoding & { detached: boolean } = { encoding: 'utf8', timeout: 3000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'], detached: true };
    const out = execFileSync(shell, ['-ilc', 'printf "__AIVENUE__%s__AIVENUE__" "$PATH"'], own);
    const m = /__AIVENUE__(.*)__AIVENUE__/.exec(out);
    if (m) shellPathCache = m[1].split(':').filter(Boolean);
  } catch {
    // no usable shell
  }
  return shellPathCache;
}

let registryPathCache: string[] | undefined;
function readWindowsRegistryPath(): string[] {
  if (registryPathCache) return registryPathCache;
  registryPathCache = [];
  for (const key of ['HKCU\\Environment', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment']) {
    try {
      const out = execFileSync('reg', ['query', key, '/v', 'Path'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      const m = out.match(/Path\s+REG_(?:EXPAND_)?SZ\s+(.*)/i);
      if (m) {
        const expanded = m[1].trim().replace(/%([^%]+)%/g, (_, v: string) => process.env[v] ?? `%${v}%`);
        registryPathCache.push(...expanded.split(';').filter(Boolean));
      }
    } catch {
      // key missing or reg.exe unavailable
    }
  }
  return registryPathCache;
}

export function childEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // Electron/VS Code may set this; it would make spawned `node` behave like Electron.
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_NO_ATTACH_CONSOLE;
  const p = childPath();
  if (isWin) {
    for (const k of Object.keys(env)) if (k.toLowerCase() === 'path') delete env[k];
    env.Path = p;
  } else {
    env.PATH = p;
  }
  return { ...env, ...extra };
}

let consoleCp: number | null | undefined;

/** The console code page Windows programs (PowerShell 5.1, cmd) print in when their output goes to a pipe; null elsewhere. */
export function consoleCodePage(): number | null {
  if (process.platform !== 'win32') return null;
  if (consoleCp === undefined) {
    try {
      // "Active code page: 950" in whatever language: the number is ASCII.
      const out = execFileSync('cmd', ['/d', '/c', 'chcp'], { encoding: 'latin1', windowsHide: true, timeout: 5000 });
      consoleCp = Number(/(\d+)\s*$/.exec(out.trim())?.[1]) || null;
    } catch {
      consoleCp = null;
    }
  }
  return consoleCp;
}

/** Code pages Node's TextDecoder reads, by number. */
const CODE_PAGE: Record<number, string> = { 950: 'big5', 936: 'gbk', 54936: 'gb18030', 932: 'shift_jis', 949: 'euc-kr', 866: 'ibm866', 874: 'windows-874', 1250: 'windows-1250', 1251: 'windows-1251', 1252: 'windows-1252', 1253: 'windows-1253', 1254: 'windows-1254', 1255: 'windows-1255', 1256: 'windows-1256', 1257: 'windows-1257', 1258: 'windows-1258', 65001: 'utf-8' };

/**
 * A shell's whole output, decoded by what the bytes are, not forced: valid UTF-8 (git, node and most tools) stays
 * UTF-8; anything else is read in the console code page `cp` (Windows PowerShell 5.1 and cmd write in it, e.g. 950),
 * and only when that is unknown or unreadable as UTF-8 with replacement characters, as before.
 */
export function decodeShellOutput(buf: Buffer, cp: number | null = consoleCodePage()): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    // not UTF-8
  }
  const label = cp ? CODE_PAGE[cp] : undefined;
  if (label && label !== 'utf-8') {
    try {
      return new TextDecoder(label).decode(buf);
    } catch {
      // this Node has no decoder for it
    }
  }
  return buf.toString('utf8');
}

/**
 * The environment of an agent CLI working in `cwd`: PWD and INIT_CWD say the same folder as the working directory
 * (inherited ones point wherever Aivenue was started from; OpenCode sessions were seen placed there), OLDPWD dropped.
 */
export function cliEnv(cwd: string, extra?: Record<string, string>, unset: string[] = []): NodeJS.ProcessEnv {
  const env = childEnv(extra);
  delete env.OLDPWD;
  // Names compared without case: on Windows ANTHROPIC_API_KEY and Anthropic_Api_Key are the same variable.
  for (const k of Object.keys(env)) if (unset.some((u) => u.toLowerCase() === k.toLowerCase())) delete env[k];
  return { ...env, PWD: cwd, INIT_CWD: cwd };
}

function findOnPath(name: string): string | undefined {
  if (path.isAbsolute(name)) return fs.existsSync(name) ? name : undefined;
  const dirs = childPath().split(path.delimiter);
  const exts = isWin ? ['.exe', '.cmd', '.bat', '.com', ''] : [''];
  const hasExt = isWin && /\.(exe|cmd|bat|com|js|cjs|mjs)$/i.test(name);
  for (const dir of dirs) {
    for (const ext of hasExt ? [''] : exts) {
      const candidate = path.join(dir, name + ext);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // not here
      }
    }
  }
  // winget "portable" packages that got no command alias in WinGet\Links (e.g. GitHub Copilot CLI): look in the package folders.
  if (isWin && process.env.LOCALAPPDATA && !path.extname(name)) {
    const pkgs = path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Packages');
    try {
      for (const d of fs.readdirSync(pkgs)) {
        const candidate = path.join(pkgs, d, `${name}.exe`);
        if (fs.existsSync(candidate)) return candidate;
      }
    } catch {
      // no winget packages
    }
  }
  return undefined;
}

let nodeCache: string | undefined;
export function findNode(): string | undefined {
  if (nodeCache) return nodeCache;
  nodeCache = findOnPath('node');
  return nodeCache;
}

/**
 * Resolve a command name to something we can spawn without a shell.
 * npm installs `.cmd` shims on Windows; spawning those needs cmd.exe, which mangles
 * quoting, so we read the shim and spawn its target (an .exe or `node script.js`) directly.
 */
export function resolveCommand(command: string): ResolvedCommand | undefined {
  const found = findOnPath(command);
  if (!found) return undefined;
  if (/\.(js|cjs|mjs)$/i.test(found)) {
    const node = findNode();
    return node ? { file: node, prefixArgs: [found], display: found } : undefined;
  }
  if (isWin && /\.(cmd|bat)$/i.test(found)) {
    try {
      const text = fs.readFileSync(found, 'utf8');
      // npm's say %dp0%; pnpm's, yarn's and older ones of npm look for a node.exe beside themselves by %~dp0. (Any other
      // %~dp0 may be in a wrapper of the user's own, which does more than start a program.)
      const names = /"%~dp0\\node\.exe"/i.test(text) ? /"%~dp0\\([^"]+)"/gi : /"%dp0%\\?([^"]+)"/gi;
      const targets = [...text.matchAll(names)].map((m) => m[1]).filter((t) => !/^node(\.exe)?$/i.test(t));
      const target = targets[targets.length - 1];
      if (target) {
        const abs = path.join(path.dirname(found), target);
        if (/\.exe$/i.test(abs) && fs.existsSync(abs)) return { file: abs, prefixArgs: [], display: found };
        // A .js file, or an extensionless script with a node shebang (e.g. npm's opencode bin).
        const nodeScript = /\.(js|cjs|mjs)$/i.test(abs) || (!path.extname(abs) && /^#!.*\bnode\b/.test(readHead(abs)));
        if (nodeScript && fs.existsSync(abs)) {
          const local = path.join(path.dirname(found), 'node.exe');
          const node = fs.existsSync(local) ? local : findNode();
          if (node) return { file: node, prefixArgs: [abs], display: found };
        }
      }
    } catch {
      // fall through
    }
    // Unknown shim layout: run through cmd.exe as a last resort.
    return { file: process.env.ComSpec || 'cmd.exe', prefixArgs: ['/d', '/s', '/c', found], display: found };
  }
  return { file: found, prefixArgs: [], display: found };
}

export function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

const placesOf = (spec: { commandPaths?: string[] }) => (spec.commandPaths ?? []).map((p) => (p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p));

/** The executable to use for a provider: the program the user chose, else the first existing `commandPaths` entry, else `command`. */
export function specCommand(spec: { command: string; commandPaths?: string[]; program?: string }): string {
  if (spec.program && isFile(spec.program)) return spec.program;
  return placesOf(spec).find((p) => fs.existsSync(p)) ?? spec.command;
}

/** Where specCommand and findOnPath look for a provider's CLI, for the page to show when it is in none of them. */
export function searchedPlaces(spec: { command: string; commandPaths?: string[] }): { places: string[]; path: string[] } {
  // A place of Windows in the list (OpenCode Desktop's .exe) says nothing on another system, nor one of Linux on Windows.
  const places = placesOf(spec).filter((p) => (isWin ? !p.startsWith('/') : !p.endsWith('.exe')));
  if (path.isAbsolute(spec.command)) return { places: [...places, spec.command], path: [] };
  if (isWin && process.env.LOCALAPPDATA && !path.extname(spec.command)) places.push(path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Packages', '*', `${spec.command}.exe`));
  return { places, path: [...new Set(childPath().split(path.delimiter))] };
}

/** Whether the CLI accepts a reasoning effort for this model (some models behind one CLI refuse the flag). */
export function takesEffort(spec: { noEffortModels?: string }, model?: string): boolean {
  if (!spec.noEffortModels || !model) return true;
  try {
    return !new RegExp(spec.noEffortModels, 'i').test(model);
  } catch {
    return true;
  }
}

function readHead(file: string): string {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(200);
      return buf.subarray(0, fs.readSync(fd, buf, 0, 200, 0)).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

/** Characters cmd.exe acts on even inside quotes, or that end a quoted argument. */
const CMD_UNSAFE = /[&|<>^%!"\r\n]/;
/** Whether a program can only be started through cmd.exe (a .cmd that is no known shim), which such arguments must not reach. */
export const needsCmd = (cmd?: ResolvedCommand): boolean => cmd?.prefixArgs[0] === '/d' && /cmd(\.exe)?$/i.test(cmd.file);
export const ONLY_THROUGH_CMD = (name: string) => L(`${name} 只能經由 cmd.exe 啟動，而它收到的參數裡有 cmd.exe 會誤讀的字元（例如引號或換行）。請在「供應商與帳號」按「指定程式…」，改選它真正執行的 .exe 或 .js`, `${name} can only be started through cmd.exe, and it is given arguments with characters cmd.exe would misread (such as quotes or line breaks). On the Providers page press "Choose the program…" and pick the .exe or .js that it runs`);

export function spawnResolved(cmd: ResolvedCommand, args: string[], opts: SpawnOptions): ChildProcess {
  // The cmd.exe fallback would run text after `&` or `|` in an argument (a model name, a file name...) as a command.
  if (needsCmd(cmd)) {
    if (args.some((a) => CMD_UNSAFE.test(a))) throw new Error(ONLY_THROUGH_CMD(path.basename(cmd.display)));
    // cmd.exe takes a pair of quotes off the whole line (/s): this one, not the one around a program in "my tools (x86)".
    const [d, s, c, ...line] = [...cmd.prefixArgs, ...args];
    return spawn(cmd.file, [d, s, c, `"${line.map(quoteWin).join(' ')}"`], { windowsHide: true, ...opts, windowsVerbatimArguments: true });
  }
  return spawn(cmd.file, [...cmd.prefixArgs, ...args], { windowsHide: true, ...opts });
}

/** The agents' CLIs started here, until they closed and a stop of theirs is over. */
const clis = new Map<ChildProcess, { registered: () => number[]; startedAt: number; stopping?: boolean }>();
const hasEnded = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;

/**
 * Start an agent's CLI. Stopping it (killTree) reaches all it started, except the background processes `registered` then.
 * On Linux and macOS it leads a process group of its own for that. A Ctrl+C in the terminal Aivenue was started from does
 * not reach it any more there: whichever way Aivenue ends, it takes them along.
 */
export function spawnCli(cmd: ResolvedCommand, args: string[], opts: SpawnOptions, registered: () => number[] = () => []): ChildProcess {
  const startedAt = Date.now();
  const child = spawnResolved(cmd, args, { ...opts, detached: !isWin });
  if (!isWin && !process.listeners('exit').includes(endClis)) process.on('exit', endClis);
  clis.set(child, { registered, startedAt });
  child.once('close', () => clis.get(child)?.stopping || clis.delete(child));
  return child;
}

function endClis() {
  for (const [child, cli] of clis) if (child.pid) endNow(child.pid, cli.registered(), hasEnded(child));
}

/** End a program started here with everything it started. */
export function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  const cli = clis.get(child);
  if (isWin) {
    if (hasEnded(child) || cli?.stopping) return;
    if (!cli?.registered().length) {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      return;
    }
    // The process list first (under a second): Node takes what it started itself along as it ends, and then nothing leads
    // to what those had started. The CLI ends in any case, after 5 seconds at most, or alone when there is no list.
    cli.stopping = true;
    const last = setTimeout(() => child.kill('SIGKILL'), 5000);
    void endTree(child.pid, cli.registered, cli.startedAt).then(() => {
      clearTimeout(last);
      child.kill('SIGKILL');
      clis.delete(child);
    });
    return;
  }
  // A CLI that has ended may have left others in its group; anything else that has ended left nothing to go by.
  if (cli?.stopping || (!cli && hasEnded(child))) return;
  if (cli) cli.stopping = true;
  void endProcesses(child.pid, cli?.registered, { ended: hasEnded(child) }).then(() => {
    if (cli) cli.stopping = false;
    if (hasEnded(child)) clis.delete(child);
  });
}

export interface CaptureResult {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

/** Run a command to completion and capture output (used for status checks, git), read as what it is (decodeShellOutput). `encoding`: 'latin1' keeps the bytes of stdout, and of `input`, as they are, one character each. */
export function capture(command: string, args: string[], opts: { cwd?: string; timeoutMs?: number; input?: string; env?: Record<string, string>; encoding?: BufferEncoding } = {}): Promise<CaptureResult> {
  return new Promise((resolve) => {
    const resolved = resolveCommand(command);
    if (!resolved) {
      resolve({ code: null, stdout: '', stderr: '', error: `command not found: ${command}` });
      return;
    }
    const child = spawnResolved(resolved, args, { cwd: opts.cwd, env: childEnv(opts.env), stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const timer = setTimeout(() => killTree(child), opts.timeoutMs ?? 20000);
    child.stdout?.on('data', (d: Buffer) => stdout.push(d));
    child.stderr?.on('data', (d: Buffer) => stderr.push(d));
    const end = (code: number | null, error?: string) => {
      clearTimeout(timer);
      const out = Buffer.concat(stdout);
      resolve({ code, stdout: opts.encoding ? out.toString(opts.encoding) : decodeShellOutput(out), stderr: decodeShellOutput(Buffer.concat(stderr)), ...(error === undefined ? {} : { error }) });
    };
    child.on('error', (e) => end(null, e.message));
    child.on('close', (code) => end(code));
    // A command that exits without reading its input (`git --version`) closes the pipe first; the write then fails
    // with EPIPE. Without a listener that error is uncaught and takes down the process (the app's main process).
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(opts.input ?? '', opts.encoding ?? 'utf8');
  });
}

function quoteWin(arg: string): string {
  // cmd.exe also ends a program's path at a comma, a semicolon or an equals sign. (A backslash before the closing quote would make it part of the argument.)
  return !arg || /[\s"&|<>^(),;=]/.test(arg) ? `"${arg.replace(/"/g, '""').replace(/\\+$/, '$&$&')}"` : arg;
}

function quotePosix(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * Open a visible terminal window running a command, so the user can finish an
 * interactive login (the CLI itself opens the browser and lets the user pick Google, email, ...).
 * `raw` is a full shell command line (used for install commands).
 */
export interface TerminalRequest {
  title: string;
  cwd?: string;
  command?: ResolvedCommand;
  args?: string[];
  /** A full shell command line (cmd.exe syntax on Windows, sh elsewhere). */
  raw?: string;
  env?: Record<string, string>;
}

/** The shell line a terminal should run: cmd.exe syntax on Windows, sh elsewhere (with the env exported). */
export function terminalLine(opts: TerminalRequest): string {
  if (isWin) {
    if (opts.raw !== undefined) return opts.raw;
    const { file, prefixArgs } = opts.command!;
    // (A .cmd that would be started through cmd.exe: the terminal is one.)
    return [...(needsCmd(opts.command) ? prefixArgs.slice(3) : [file, ...prefixArgs]), ...(opts.args ?? [])].map(quoteWin).join(' ');
  }
  // POSIX terminals may not pass the environment on (a terminal server), so it is exported in the line too.
  const exports = Object.entries(opts.env ?? {})
    .map(([k, v]) => `export ${k}=${quotePosix(v)}; `)
    .join('');
  return exports + (opts.raw ?? [opts.command!.file, ...opts.command!.prefixArgs, ...(opts.args ?? [])].map(quotePosix).join(' '));
}

export function openTerminal(opts: TerminalRequest): void {
  const cwd = opts.cwd || os.homedir();
  const env = childEnv(opts.env);
  const line = terminalLine(opts);
  if (isWin) {
    const title = opts.title.replace(/"/g, "'");
    spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/c', `start "${title}" cmd.exe /k "${line}"`], {
      cwd,
      env,
      detached: true,
      stdio: 'ignore',
      windowsVerbatimArguments: true,
    }).unref();
    return;
  }
  if (process.platform === 'darwin') {
    const script = `cd ${quotePosix(cwd)}; ${line}`.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    spawn('osascript', ['-e', `tell application "Terminal" to do script "${script}"`, '-e', 'tell application "Terminal" to activate'], { detached: true, stdio: 'ignore' }).unref();
    return;
  }
  for (const term of ['x-terminal-emulator', 'gnome-terminal', 'konsole', 'xterm']) {
    if (findOnPath(term)) {
      const args = term === 'gnome-terminal' ? ['--', 'bash', '-lc', `${line}; exec bash`] : ['-e', 'bash', '-lc', `${line}; exec bash`];
      spawn(term, args, { cwd, env, detached: true, stdio: 'ignore' }).unref();
      return;
    }
  }
  throw new Error('No terminal window could be opened (looked for x-terminal-emulator, gnome-terminal, konsole, xterm)');
}
