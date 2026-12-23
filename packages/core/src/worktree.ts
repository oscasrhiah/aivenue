import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { capture, type CaptureResult } from './proc';
import { deleteNulFiles, isNulFile } from './nulFiles';
import { SKIP, snapshot } from './outputs';
import { L } from './i18n';

/** A folder that never exists, so git finds no hooks. */
const NO_HOOKS = path.join(os.tmpdir(), `aivenue-no-hooks-${randomBytes(8).toString('hex')}`);

/**
 * Git run by Aivenue itself (outside any agent sandbox). Agents may be able to write `.git/config`;
 * these overrides keep git from running programs named there (fsmonitor, hooks, external diff, textconv).
 * Filter drivers can't be switched off this way, so callers also check gitStamp() is unchanged.
 */
export function safeGit(cwd: string, args: string[], opts: { timeoutMs?: number; input?: string; env?: Record<string, string>; encoding?: BufferEncoding } = {}): Promise<CaptureResult> {
  const harden = ['-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${NO_HOOKS}`, '-c', 'diff.external=', '-c', 'core.pager=cat', '--no-pager'];
  // (An isolated copy stands deeper than its project: a path that is fine there may be too long for git here.)
  if (process.platform === 'win32') harden.unshift('-c', 'core.longpaths=true');
  return capture('git', [...harden, ...args], { cwd, timeoutMs: opts.timeoutMs ?? 120000, input: opts.input, encoding: opts.encoding, env: { GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', ...opts.env } });
}

/**
 * The switches that turn off every filter program the configuration names (Git LFS and others), for looking only: git
 * then takes a file as it is, runs nothing, and writes nothing beside the repository's own files. Git runs them in more
 * places than `git add` (comparing a file changed in the same moment as the index, too), so they go on each such call.
 */
export async function noFilters(cwd: string): Promise<string[]> {
  const r = await safeGit(cwd, ['config', '--name-only', '-z', '--get-regexp', '^filter\\.']);
  // (1: there are none.) Not read, they could not be turned off either.
  if (r.code !== 0 && r.code !== 1) throw new Error(r.error ?? (r.stderr.trim() || L('git 沒有完成', 'git did not finish')));
  const names = new Set(r.stdout.split('\0').filter(Boolean).map((k) => k.slice(0, k.lastIndexOf('.'))));
  // Git reads `-c name=value` up to the first "=": such a name could not be turned off.
  if ([...names].some((n) => n.includes('='))) throw new Error(L('git 設定裡有名稱特殊的篩選程式，為了安全不執行 git', 'The git configuration names a filter program that cannot be turned off, so Aivenue does not run git'));
  return [...names].flatMap((n) => ['clean=', 'smudge=', 'process=', 'required=false'].flatMap((v) => ['-c', `${n}.${v}`]));
}

/** Every filter program the configuration names in these folders, as one number. (A copy and its project share most of it; each may have a part of its own.) */
async function filtersOf(...folders: string[]): Promise<string> {
  const all = createHash('sha256');
  for (const cwd of folders) {
    const r = await safeGit(cwd, ['config', '-z', '--get-regexp', '^filter\\.']);
    if (r.code !== 0 && r.code !== 1) throw new Error(r.error ?? (r.stderr.trim() || L('git 沒有完成', 'git did not finish')));
    all.update(r.stdout).update('\0\0');
  }
  return all.digest('hex');
}

/**
 * How this computer wants line ends, as switches: Git for Windows says so in the system's own settings, which safeGit
 * leaves out. Without them an isolated copy has other line ends than the project, and brings them back with it.
 */
export async function lineEnds(cwd: string): Promise<string[]> {
  const r = await capture('git', ['config', '--get-regexp', '^core\\.(autocrlf|eol)$'], { cwd, env: { GIT_TERMINAL_PROMPT: '0' } });
  // (The last one of a name counts.)
  const found = new Map(r.stdout.split('\n').flatMap((l): [string, string][] => (/^core\.(autocrlf|eol) \w+$/.test(l.trim()) ? [l.trim().split(' ') as [string, string]] : [])));
  // (In a project checked out in part, git would refuse to store a file an agent made outside that part.)
  return [...[...found].flatMap(([k, v]) => ['-c', `${k}=${v}`]), '-c', 'core.sparseCheckout=false'];
}

/** Sections in which git itself writes down where a branch is pushed, and who commits; it runs nothing for them. */
const NAMES = /^\[(?:branch|user)(?: "[^"\\\n]*")?\]\r?\n(?:(?![ \t]*\[)[^\n]*[^\\\n]\r?\n|[ \t]*\r?\n)*/gm;

/**
 * Fingerprint of the git configuration that applies in `cwd` ('' when it is not in a repository):
 * the `.git` link file if any, plus the repository and worktree config files. What an agent's `git push -u` or
 * `git config user.name` adds is not in it.
 */
export function gitStamp(cwd: string): string {
  const read = (p: string) => {
    try {
      return fs.readFileSync(p, 'utf8');
    } catch {
      return '';
    }
  };
  const config = (p: string) => read(p).replace(NAMES, '');
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    const dotGit = path.join(dir, '.git');
    let st: fs.Stats | undefined;
    try {
      st = fs.lstatSync(dotGit);
    } catch {
      // keep looking upwards
    }
    if (st?.isDirectory()) return ['dir', dotGit, config(path.join(dotGit, 'config')), config(path.join(dotGit, 'config.worktree'))].join('\0');
    if (st?.isFile()) {
      const link = read(dotGit);
      const gitdir = path.resolve(dir, /gitdir:\s*(.+)/.exec(link)?.[1]?.trim() ?? '');
      const common = path.resolve(gitdir, read(path.join(gitdir, 'commondir')).trim() || '.');
      return ['file', link, config(path.join(common, 'config')), config(path.join(gitdir, 'config.worktree'))].join('\0');
    }
    if (st) return 'other';
    if (path.dirname(dir) === dir) return '';
  }
}

export async function git(cwd: string, args: string[], o: { input?: string; encoding?: BufferEncoding; env?: Record<string, string> } = {}) {
  const r = await safeGit(cwd, args, o);
  if (r.error) throw new Error(r.error);
  if (r.code !== 0) throw new Error(`git ${args.find((a, i) => a !== '-c' && args[i - 1] !== '-c')}: ${(r.stderr || r.stdout).trim().split('\n').slice(-3).join(' / ')}`);
  // (A list may begin with a name that begins with a space.)
  return r.stdout.trimEnd();
}

export interface Worktree {
  /** Folder the agents work in (same relative position as the original cwd). */
  cwd: string;
  path: string;
  branch: string;
  baseCommit: string;
  repo: string;
  /** The filter programs git was set up with when the copy was made (filtersOf); none: made by an earlier version. */
  filters?: string;
}

/** Where a workflow's isolated copy is, and its branch. */
const copyPath = (dataDir: string, runId: string) => path.join(dataDir, 'worktrees', runId);
const branchOf = (runId: string) => `aivenue/${runId}`;
/** The copies of a workflow that are on the disk: the first is called by its id, later ones <id>-2, <id>-3 (nextCopy). */
function copiesOf(dataDir: string, runId: string): string[] {
  const dir = path.join(dataDir, 'worktrees');
  const names = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  return names.filter((n) => n === runId || (n.startsWith(`${runId}-`) && /^\d+$/.test(n.slice(runId.length + 1)))).map((n) => path.join(dir, n));
}
/** Whether a copy is still one: taking it away begins with its link to the repository (removeFolder). */
export const isCopy = (wtPath: string) => fs.existsSync(path.join(wtPath, '.git'));
/** Whether a workflow has a copy on the disk that nobody applied, kept or discarded. */
export const hasCopy = (dataDir: string, runId: string) => copiesOf(dataDir, runId).some(isCopy);

/** A commit of Aivenue's own: as itself, without the project's hooks and without a signature. */
const commit = (cwd: string, message: string) => git(cwd, ['-c', 'user.name=Aivenue', '-c', 'user.email=aivenue@localhost', '-c', 'commit.gpgSign=false', 'commit', '--no-verify', '--allow-empty', '-q', '-m', message]);

/**
 * Create an isolated git worktree for a run. It starts from the current working state:
 * uncommitted changes (via `git stash create`, which leaves the user's files untouched)
 * and untracked, non-ignored files are copied in. When it fails, nothing of it is left behind.
 */
export async function createWorktree(cwd: string, dataDir: string, runId: string): Promise<Worktree> {
  let repo: string;
  try {
    repo = await git(cwd, ['rev-parse', '--show-toplevel']);
  } catch {
    throw new Error(L('工作資料夾不是 git 專案，無法使用隔離模式（可在角色設定關閉「隔離」）', 'The working folder is not a git repository, so isolation is unavailable (turn it off in the role settings)'));
  }
  repo = path.resolve(repo);
  const head = await git(repo, ['rev-parse', 'HEAD']).catch(() => {
    throw new Error(L('這個 git 專案還沒有任何 commit，請先 commit 一次再使用隔離模式', 'This repository has no commits yet; commit once before using isolation'));
  });
  const stash = await git(repo, ['stash', 'create']).catch(() => '');
  const base = stash || head;
  const wtPath = copyPath(dataDir, runId);
  const branch = branchOf(runId);
  // A folder or branch already there under this name holds an earlier result: not this call's to clean up.
  const taken = fs.existsSync(wtPath) || !!(await git(repo, ['branch', '--list', branch]));
  try {
    const eol = await lineEnds(repo);
    await git(repo, [...eol, 'worktree', 'add', '-b', branch, wtPath, base]);
    // Untracked (but not ignored) files are part of the user's working state too; and tracked ones git wrote with other
    // line ends than they have on the disk, where an editor or an agent did not use this computer's: another size.
    const untracked = (await git(repo, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean);
    const size = async (f: string) => fs.promises.lstat(f).then((st) => (st.isFile() ? st.size : undefined), () => undefined);
    const tracked = (await git(wtPath, ['ls-files', '-z'])).split('\0').filter(Boolean);
    const differ: string[] = [];
    for (let i = 0; i < tracked.length; i += 64)
      await Promise.all(tracked.slice(i, i + 64).map(async (rel) => {
        const [mine, theirs] = await Promise.all([size(path.join(repo, rel)), size(path.join(wtPath, rel))]);
        if (mine !== undefined && theirs !== undefined && mine !== theirs) differ.push(rel);
      }));
    // …and what git could not put into that commit: a file only announced (`git add -N`), a merge with conflicts.
    // (Submodules are not looked into: that would run what their own configuration names.)
    const behind = (await git(repo, [...eol, 'diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--ignore-submodules=all', base])).split('\0').filter(Boolean);
    // (One that git converts, as Git LFS does, stays as git wrote it: taken from the disk, it would be stored unconverted.)
    const attrs = (await git(repo, ['check-attr', '-z', '--stdin', 'filter'], { input: [...differ, ...behind].map((f) => `${f}\0`).join('') })).split('\0');
    const converted = new Set(attrs.filter((_, i) => i % 3 === 0 && attrs[i + 2] && !['unspecified', 'unset'].includes(attrs[i + 2])));
    const todo = [...new Set([...untracked, ...[...differ, ...behind].filter((f) => !converted.has(f))])].filter((f) => !isNulFile(f));
    // (Several at once, and never the whole of them in one go: there may be thousands, and the rest of Aivenue goes on.)
    for (let i = 0; i < todo.length; i += 64)
      await Promise.all(todo.slice(i, i + 64).map(async (rel) => {
        const [src, dest] = [path.join(repo, rel), path.join(wtPath, rel)];
        const st = await fs.promises.lstat(src).catch(() => undefined);
        if (!st) await fs.promises.rm(dest, { force: true });
        if (!st || st.isDirectory()) return;
        // (One that cannot be read is left out.)
        await fs.promises.mkdir(path.dirname(dest), { recursive: true }).then(() => fs.promises.copyFile(src, dest)).catch(() => undefined);
      }));
    // Commit the starting point so the final diff contains only the agents' changes.
    await git(wtPath, [...eol, 'add', '-A']);
    await commit(wtPath, 'Aivenue: starting point');
    const baseCommit = await git(wtPath, ['rev-parse', 'HEAD']);
    // (Asked of git: the folder may be opened through a link, and `repo` is the real one.)
    const rel = await git(cwd, ['rev-parse', '--show-prefix']);
    return { cwd: path.resolve(wtPath, rel), path: wtPath, branch, baseCommit, repo, filters: await filtersOf(wtPath, repo) };
  } catch (e) {
    if (!taken) await removeWorktree({ repo, path: wtPath, branch }).catch(() => undefined);
    throw e;
  }
}

/** A free name for one more copy of a workflow (the first, `n` = 1, has its id): a branch of an earlier one may hold a result that was kept. */
export async function nextCopy(cwd: string, dataDir: string, runId: string, n = 2): Promise<string> {
  for (; ; n++) {
    const name = n === 1 ? runId : `${runId}-${n}`;
    if (!fs.existsSync(copyPath(dataDir, name)) && !(await git(cwd, ['branch', '--list', branchOf(name)]).catch(() => ''))) return name;
  }
}

/** Whether a kept result is still on its branch only: not when the branch was merged into the project, or is gone. */
export const keptApart = async (wt: Pick<Worktree, 'repo' | 'branch'>) => (await safeGit(wt.repo, ['merge-base', '--is-ancestor', `refs/heads/${wt.branch}`, 'HEAD'])).code === 1;

/**
 * A copy that goes on from the result kept on a branch, under a name of its own: discarding it leaves that branch alone.
 * `left`: what that branch could not take (keepWorktree) comes along, as an agent left it.
 */
export async function fromKept(wt: Worktree, name: string, left: string): Promise<Worktree> {
  const wtPath = path.join(path.dirname(wt.path), name);
  const branch = branchOf(name);
  await git(wt.repo, [...(await lineEnds(wt.repo)), 'worktree', 'add', '-b', branch, wtPath, wt.branch]);
  // (Not repositories, nor their parts: a submodule and a checkout of its own are not simply files.)
  if (fs.existsSync(left)) await fs.promises.cp(left, wtPath, { recursive: true, force: false, verbatimSymlinks: true, filter: (from) => path.basename(from).toLowerCase() !== '.git' && !fs.existsSync(path.join(from, '.git')) }).catch(() => undefined);
  return { ...wt, path: wtPath, branch, cwd: path.join(wtPath, path.relative(wt.path, wt.cwd)), filters: await filtersOf(wtPath, wt.repo) };
}

/**
 * The worktree's `.git` link must still point into the user's repository; an agent could otherwise
 * redirect it to a planted git folder whose config runs programs when Aivenue calls git there. Returns where it points.
 */
export function assertIntact(wt: Pick<Worktree, 'path' | 'repo'>): string {
  let link = '';
  try {
    if (fs.lstatSync(path.join(wt.path, '.git')).isFile()) link = fs.readFileSync(path.join(wt.path, '.git'), 'utf8');
  } catch {
    // missing
  }
  if (!link) throw new Error(L('隔離副本已經不完整（例如刪除到一半），不能套用或保留。請檢查資料夾內容，或把它捨棄：', 'The isolated copy is not whole any more (deleted halfway, for example), so it cannot be applied or kept. Inspect the folder, or discard it: ') + wt.path);
  const gitdir = /gitdir:\s*(.+)/.exec(link)?.[1]?.trim();
  // (The project may itself be a linked worktree or a submodule: its .git is a link file too.)
  const rel = gitdir ? path.relative(path.join(linkedRepo(wt.repo) ?? path.join(wt.repo, '.git'), 'worktrees'), path.resolve(wt.path, gitdir)) : '';
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(L('隔離副本的 .git 連結被改動了，為了安全不在裡面執行 git。請檢查資料夾內容後手動處理：', 'The isolated copy\'s .git link was changed, so Aivenue will not run git in it. Inspect the folder and handle it manually: ') + wt.path);
  }
  return path.resolve(wt.path, gitdir!);
}

/**
 * Git may store the copy's files now: the filter programs it runs for that are the user's own. One an agent added or
 * changed would run outside that agent's sandbox. Returns the switches for the line ends.
 */
export async function readyToStore(wt: Pick<Worktree, 'path' | 'repo' | 'filters'>): Promise<string[]> {
  const gitdir = assertIntact(wt);
  if (wt.filters !== undefined && (await filtersOf(wt.path, wt.repo)) !== wt.filters)
    throw new Error(L('git 設定裡的篩選程式在工作流進行中被改動，套用或保留會執行它，為了安全沒有繼續。請檢查專案的 .git/config，再到這個資料夾自己取用變更：', "A filter program in the git configuration was changed during the workflow. Applying or keeping would run it, so Aivenue stopped, for safety. Check the project's .git/config, then take the changes from this folder yourself: ") + wt.path);
  // (Left by a git that was ended in the middle, as when its agent is stopped: nobody works in the copy any more.)
  await fs.promises.rm(path.join(gitdir, 'index.lock'), { force: true });
  await deleteNulFiles(wt.path);
  return lineEnds(wt.repo);
}

/** What in a copy is more than files of its own (inside). Paths from its top, with "/". */
export interface Inside {
  /** Repositories an agent made there. */
  made: string[];
  /** The project's submodules, as far as they were fetched. */
  fetched: string[];
  /** Further checkouts of the project itself (`git worktree add`). */
  trees: string[];
  /**
   * Links to other folders that stay out. On Windows git would walk into them (junctions): what is behind is not the
   * copy's. Elsewhere git stores a link as a file: only a new one where the project has a folder git does not hold (its
   * data/, linked into the copy: `data/` in .gitignore does not leave a link out). On a branch it would have `git merge`
   * delete that folder, for git takes what is ignored for expendable.
   */
  links: string[];
  /** Of all these, what the index has as one entry for the folder. */
  entries: Set<string>;
  /** Pathspecs for `git add` that keep it out of all these. (Not of one .gitignore leaves out: git stays out of it, and stops when it is named.) */
  not: string[];
}

/** Whether the way to a path of the copy leads through a link: what is there belongs to another folder, and is left alone. */
const behindLink = (top: string, p: string) => p.split('/').some((_, i, parts) => fs.lstatSync(path.join(top, ...parts.slice(0, i + 1)), { throwIfNoEntry: false })?.isSymbolicLink());

/** The paths a list of git's (ls-files -s, ls-tree) has as folders with a repository of their own. */
const folderEntries = (list: string) => list.split('\0').flatMap((l) => (l.startsWith('160000 ') ? [l.slice(l.indexOf('\t') + 1)] : []));

/**
 * The folders of the copy that git must not simply take in. It would enter a repository and run what its own
 * configuration names, which an agent can write; it stops at one that has no commit yet; and on Windows it walks through
 * a junction into the folder that leads to.
 */
export async function inside(wt: Pick<Worktree, 'path' | 'repo' | 'baseCommit'>): Promise<Inside> {
  const [base, index, others] = await Promise.all([
    git(wt.path, ['ls-tree', '-r', '-z', wt.baseCommit]),
    git(wt.path, ['ls-files', '-s', '-z']),
    git(wt.path, ['ls-files', '--others', '--exclude-standard', '-z']),
  ]);
  const began = new Set(folderEntries(base));
  const entries = new Set(folderEntries(index));
  const tracked = new Set(process.platform === 'win32' ? index.split('\0').map((l) => l.slice(l.indexOf('\t') + 1)) : []);
  // Repositories git itself would enter, wherever they are (it lists one as a folder); and those it ignores, whose files come along.
  const all = new Set([...entries, ...others.split('\0').filter((p) => p.endsWith('/')).map((p) => p.slice(0, -1))]);
  const links: string[] = [];
  const staysOut = (p: string) =>
    process.platform === 'win32'
      ? !tracked.has(p) && fs.statSync(path.join(wt.path, p), { throwIfNoEntry: false })?.isDirectory()
      : fs.lstatSync(path.join(wt.repo, p), { throwIfNoEntry: false })?.isDirectory() && !base.split('\0').some((l) => !l.startsWith('160000 ') && `${l.slice(l.indexOf('\t') + 1)}/`.startsWith(`${p}/`));
  const walk = async (dir: string): Promise<void> => {
    for (const e of await fs.promises.readdir(path.join(wt.path, dir), { withFileTypes: true }).catch(() => [])) {
      const p = dir ? `${dir}/${e.name}` : e.name;
      if (e.name.toLowerCase() === '.git') dir && all.add(dir);
      else if (e.isSymbolicLink()) staysOut(p) && links.push(p);
      // (What is inside a submodule is its own affair.)
      else if (e.isDirectory() && !SKIP.has(e.name) && !began.has(p)) await walk(p);
    }
  };
  await walk('');
  const there = [...all].filter((p) => !behindLink(wt.path, p) && fs.existsSync(path.join(wt.path, p, '.git'))).sort();
  const common = linkedRepo(wt.repo) ?? path.join(wt.repo, '.git');
  const isTree = (p: string) => path.relative(linkedRepo(path.join(wt.path, p)) ?? '', common) === '';
  const own = there.filter((p) => !began.has(p));
  // (One inside another goes with it, and git stops when it is named beside it.)
  const named = [...there, ...links].filter((p, _, all) => !all.some((q) => p.startsWith(`${q}/`)));
  const r = named.length ? await safeGit(wt.path, ['check-ignore', '-z', '--stdin'], { input: named.map((p) => `${p}\0`).join('') }) : undefined;
  const ignored = new Set(r?.stdout.split('\0'));
  return { made: own.filter((p) => !isTree(p)), trees: own.filter(isTree), fetched: there.filter((p) => began.has(p)), links, entries, not: without(named.filter((p) => !ignored.has(p))) };
}

/** Pathspecs that keep git out of these folders. */
export const without = (folders: string[]) => folders.map((p) => `:(top,exclude,literal)${p}`);

/**
 * Files in the copy that git does not list: left out by .gitignore, or in a repository an agent made there. The copy
 * began without any, so a workflow made them, and its list of files names them. Paths from the copy's top, with "/".
 * (`env`: the index to go by; `not`: folders that are not looked into. As in that list, no dependency folders.) And the
 * `caches` that are not among them: folders that say so of themselves with a CACHEDIR.TAG, Cargo's target, pytest's, mypy's.
 */
export async function extraFiles(wt: Pick<Worktree, 'path' | 'baseCommit'>, not: string[], env?: Record<string, string>): Promise<{ extra: string[]; caches: string[] }> {
  const [listed, began] = await Promise.all([git(wt.path, ['ls-files', '-z'], { env }).then((l) => l.split('\0')), git(wt.path, ['ls-tree', '-r', '-z', wt.baseCommit])]);
  const same = process.platform === 'win32' ? (p: string) => p.toLowerCase() : (p: string) => p;
  const known = new Set(listed.map(same));
  const files = [...snapshot(wt.path, Infinity).files.keys()].map((p) => (path.sep === '\\' ? p.replace(/\\/g, '/') : p));
  const tagged = files.filter((p) => p.endsWith('/CACHEDIR.TAG')).map((p) => p.slice(0, -'CACHEDIR.TAG'.length));
  const caches = tagged.filter((d) => !tagged.some((x) => x !== d && d.startsWith(x)) && !listed.some((p) => p.startsWith(d)));
  const out = [...caches, ...[...not, ...folderEntries(began)].map((d) => `${d}/`)];
  return {
    extra: files.filter((p) => !out.some((d) => p.startsWith(d)) && !known.has(same(p)) && !/(^|\/)\.git$/.test(p) && !isNulFile(p)).sort(),
    caches: caches.map((d) => d.slice(0, -1)),
  };
}

/** The copy as git has it now (stageAll), and what of it git could not take. */
export interface Staged {
  /** Repositories an agent made: their files are files of the copy like any other, their own .git is in `left`. */
  opened: string[];
  /** Folders that are not brought over: links, further checkouts of the project, submodules changed in the copy. */
  links: string[];
  trees: string[];
  submodules: string[];
}

/**
 * The copy as git is to store it: everything in its index. A repository an agent made in it would be one empty entry
 * there, so its own .git goes to `left`.
 */
export async function stageAll(wt: Worktree, eol: string[], left: string): Promise<Staged> {
  const top = (p: string) => `:(top,literal)${p}`;
  // (An earlier try that did not get to its end put some there already.)
  const opened = new Set(fs.existsSync(left) ? fs.readdirSync(left, { recursive: true }).map((f) => String(f).replace(/\\/g, '/')).filter((f) => /\/\.git$/i.test(f)).map((f) => f.slice(0, -5)) : []);
  let now = await inside(wt);
  // (Again: one may have been inside another.)
  for (; now.made.length; now = await inside(wt)) {
    await moveAway(wt, now.made.map((p) => `${p}/.git`), left);
    const held = now.made.find((p) => fs.existsSync(path.join(wt.path, p, '.git')));
    if (held) throw new Error(L(`agent 另外建立的 git 專案正被別的程式開著，所以沒有繼續。關閉那個程式再按一次：${path.join(wt.path, held)}`, `Another program has a git project open that an agent made, so nothing was done. Close that program, then press again: ${path.join(wt.path, held)}`));
    // (One the agent also committed is one entry in the index: its files take that place.)
    const entries = now.made.filter((p) => now.entries.has(p));
    if (entries.length) await git(wt.path, ['rm', '-r', '-q', '-f', '--cached', '--', ...entries.map(top)]);
    for (const p of now.made) opened.add(p);
  }
  const { fetched, trees, links, not } = now;
  await git(wt.path, [...eol, 'add', '-A', '--', ':/', ...not]);
  // (An agent may have staged what is in one of these: there the index is as the copy began.)
  if (trees.length + links.length) await git(wt.path, ['reset', '-q', wt.baseCommit, '--', ...[...trees, ...links].map(top)]);
  // (Of a submodule of the project's, which commit it is at now, asked without looking at its files.)
  for (const p of fetched) {
    const at = await git(path.join(wt.path, p), ['rev-parse', '--verify', 'HEAD']).catch(() => '');
    if (at) await git(wt.path, ['update-index', '--cacheinfo', `160000,${at},${p}`]);
  }
  return { opened: [...opened].sort(), links, trees, submodules: await changedSubmodules(wt, fetched) };
}

/** Of the project's submodules `fetched` in the copy those an agent changed there: git takes no more of them than which commit they are at. */
export async function changedSubmodules(wt: Pick<Worktree, 'path' | 'baseCommit'>, fetched: string[]): Promise<string[]> {
  const began = new Map((await git(wt.path, ['ls-tree', '-r', '-z', wt.baseCommit])).split('\0').flatMap((l): [string, string][] => {
    const [, at, p] = /^160000 commit (\w+)\t([\s\S]+)$/.exec(l) ?? [];
    return at ? [[p, at]] : [];
  }));
  const out: string[] = [];
  for (const p of fetched) {
    const dir = path.join(wt.path, p);
    // (Asked there, with its own line ends and filters: with the project's, one only fetched can look changed.)
    const same = (await git(dir, ['rev-parse', '--verify', 'HEAD']).catch(() => '')) === began.get(p);
    if (!same || (await isTouched(dir))) out.push(p);
  }
  return out;
}

/** Whether something in this submodule is not as it was committed, also in the ones inside it. (Each is asked by itself: so no program that one of them names is run.) */
async function isTouched(dir: string): Promise<boolean> {
  if (await git(dir, [...(await lineEnds(dir)), ...(await noFilters(dir)), 'status', '--porcelain', '--ignore-submodules=dirty'])) return true;
  const inner = (await git(dir, ['ls-files', '-s', '-z'])).split('\0').flatMap((l) => (l.startsWith('160000 ') ? [path.join(dir, l.slice(l.indexOf('\t') + 1))] : []));
  for (const d of inner) if (fs.existsSync(path.join(d, '.git')) && (await isTouched(d))) return true;
  return false;
}

/** Copies files (or folders) from `from` to `to`. */
export async function copyAside(from: string, files: string[], to: string): Promise<void> {
  for (const p of files) {
    try {
      await fs.promises.rm(path.join(to, p), { recursive: true, force: true });
      await fs.promises.cp(path.join(from, p), path.join(to, p), { recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE });
    } catch (e) {
      const at = path.join(from, p);
      const held = ['EPERM', 'EACCES', 'EBUSY'].includes((e as NodeJS.ErrnoException).code ?? '');
      throw new Error(held ? L(`這個檔案要另外留一份，但正被別的程式開著，所以沒有繼續。關閉那個程式再按一次：${at}`, `This is to be kept beside, but another program has it open, so nothing was done. Close that program, then press again: ${at}`) : (e as Error).message);
    }
  }
}

/** Files (or folders) of the copy that stay out of the project and out of git go to `to`: the copy is about to be removed. */
export async function moveAway(wt: Pick<Worktree, 'path'>, files: string[], to: string): Promise<void> {
  for (const p of files) {
    const [from, dest] = [path.join(wt.path, p), path.join(to, p)];
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    await fs.promises.rm(dest, { recursive: true, force: true });
    await fs.promises.rename(from, dest).catch(async () => {
      await copyAside(wt.path, [p], to);
      await fs.promises.rm(from, { recursive: true, force: true }).catch(() => undefined);
    });
  }
}

/** What is said of what git did not take, or not as it was. */
export const leftNote = ({ submodules, trees, links, opened }: Staged, caches: string[]) => [
  submodules.length && L(`子模組裡的變更沒有帶過來：${named(submodules)}`, `Changes inside submodules were not brought over: ${named(submodules)}`),
  trees.length && L(`agent 另外開的工作資料夾（git worktree）沒有帶過來：${named(trees)}`, `Further checkouts (git worktree) an agent made were not brought over: ${named(trees)}`),
  links.length && L(`通往別的資料夾的連結沒有帶過來：${named(links)}`, `Links to other folders were not brought over: ${named(links)}`),
  opened.length && L(`agent 另外建立的 git 專案，檔案都帶過來了，它自己的 .git 沒有：${named(opened)}`, `Of a git project an agent made, the files came along, but not its own .git: ${named(opened)}`),
  caches.length && L(`快取和建置用的資料夾跟著副本刪除：${named(caches)}`, `Folders for caches and builds go with the copy: ${named(caches)}`),
];

/** A few of these names, and how many there are. */
export const named = (files: string[]) => (files.length > 5 ? L(`${files.slice(0, 5).join('、')} 等 ${files.length} 個`, `${files.slice(0, 5).join(', ')} and ${files.length - 5} more`) : files.join(L('、', ', ')));

/** Keep the result on its branch (committed) and remove the worktree folder. `done` and `left`: as for applyWorktree; `branch`: the one that holds it. */
export async function keepWorktree(wt: Worktree, done?: (note: string, branch: string) => void, left = `${wt.path}-files`): Promise<string> {
  const staged = await stageAll(wt, await readyToStore(wt), left);
  await commit(wt.path, 'Aivenue: result');
  // An agent may have switched to a branch of its own in the copy, or to none: the result is on ours all the same, or
  // beside it when ours has commits of the agents that the result does not include.
  const ours = `refs/heads/${wt.branch}`;
  const ahead = (await safeGit(wt.path, ['merge-base', '--is-ancestor', ours, 'HEAD'])).code === 1 && (await git(wt.path, ['rev-parse', ours])) !== wt.baseCommit;
  const branch = ahead ? `${wt.branch}-result` : wt.branch;
  await git(wt.path, ['update-ref', `refs/heads/${branch}`, 'HEAD']);
  const { extra, caches } = await extraFiles(wt, staged.trees);
  const aside = [...extra, ...staged.submodules, ...staged.trees];
  // (Copied: until it is on record that the result was kept, the copy holds all of it.)
  await copyAside(wt.path, aside, left);
  // The result is on its branch now; a folder that can't be removed yet must not make this look failed.
  const note = [
    L(`已保留在分支 ${branch}，可以用 git merge 或 cherry-pick 取用`, `Kept on branch ${branch}; merge or cherry-pick it with git`),
    ahead && L(`agent 另外換過分支，先前的 commit 在 ${wt.branch}`, `an agent had switched branches; its earlier commits are on ${wt.branch}`),
    extra.length && L(`被 .gitignore 排除的 ${extra.length} 個檔案不在分支裡：${named(extra)}`, `${extra.length} file(s) that .gitignore leaves out are not on the branch: ${named(extra)}`),
    ...leftNote(staged, caches),
    (aside.length || staged.opened.length) && L(`這些放在 ${left}，刪除這段對話時一起刪除`, `These are in ${left} until this chat is deleted`),
  ]
    .filter(Boolean)
    .join(L('。', '. '));
  done?.(note, branch);
  await removeFolder(wt).catch(() => undefined);
  return note;
}

/** For taking a copy out of a repository: nothing is fetched for that, so no program the configuration names for it runs. */
const LOCAL = { env: { GIT_ALLOW_PROTOCOL: 'none', GIT_NO_LAZY_FETCH: '1' } };

/**
 * Takes a copy away that was dealt with: git's entry for it, its `branch`, and the folder. Its link to the repository
 * goes first: what is left when a program has files open, or Aivenue is closed meanwhile, is then no copy any more. It
 * is never applied or kept (assertIntact), with all that is missing in it taken for the agents' deletions, and goes at a
 * later start. False: there is such a rest.
 */
async function takeAway(wt: Pick<Worktree, 'repo' | 'path'>, branch?: string): Promise<boolean> {
  // Only ever delete Aivenue's own worktree folders (dataDir/worktrees/<runId>).
  if (path.basename(path.dirname(path.resolve(wt.path))) !== 'worktrees') throw new Error(`not an isolated copy of Aivenue's: ${wt.path}`);
  try {
    if (fs.lstatSync(wt.path).isDirectory()) fs.unlinkSync(path.join(wt.path, '.git'));
  } catch {
    // gone already, or not the link file it should be
  }
  await forget(wt);
  if (branch) await git(wt.repo, ['branch', '-D', branch], LOCAL).catch(() => undefined);
  await deleteNulFiles(wt.path);
  // (Tried again as a whole: `maxRetries` waits at every level, minutes for one file held deep down.)
  for (let i = 0; i < 4 && fs.existsSync(wt.path); i++) {
    if (i) await new Promise((r) => setTimeout(r, 200 * i));
    await fs.promises.rm(wt.path, { recursive: true, force: true }).catch(() => undefined);
  }
  return !fs.existsSync(wt.path);
}

/**
 * Git's entry for this one copy goes, as `git worktree remove` does it. (That refuses while a rest of the folder is
 * there; and `git worktree prune` takes the entry of every folder missing just now, one of the user's on a drive that
 * is not plugged in too.)
 */
async function forget(wt: Pick<Worktree, 'repo' | 'path'>): Promise<void> {
  const entries = path.join(linkedRepo(wt.repo) ?? [path.join(wt.repo, '.git'), wt.repo].find((d) => fs.existsSync(path.join(d, 'worktrees'))) ?? wt.repo, 'worktrees');
  const name = path.basename(wt.path);
  for (const e of await fs.promises.readdir(entries).catch(() => [])) {
    const at = await fs.promises.readFile(path.join(entries, e, 'gitdir'), 'utf8').catch(() => '');
    if (at.trim().replace(/\\/g, '/').endsWith(`/worktrees/${name}/.git`)) await fs.promises.rm(path.join(entries, e), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => undefined);
  }
}

/** Takes a copy away (takeAway): its folder alone, its result being on its branch; or for good. */
export const removeFolder = (wt: Pick<Worktree, 'repo' | 'path'>) => takeAway(wt);
export const removeWorktree = (wt: Pick<Worktree, 'repo' | 'path' | 'branch'>) => takeAway(wt, wt.branch);

/**
 * Takes the copies away that are stored under a workflow's id and that its record does not know: closed while one was
 * being made (`cwd`: the project), or the record is damaged or deleted. One that still is a copy goes with its branch;
 * of one dealt with before only the folder is left, and a branch that was kept stays (as that of `known`, the one on
 * record). `unused`: only those nobody worked in. The copy's own link says whose it is where `cwd` does not; an agent
 * could have changed that, so all git does there is to forget this one copy and its branch. False: a program has
 * something in them open.
 */
export async function removeLeftCopies(dataDir: string, runId: string, o: { cwd?: string; known?: string; unused?: boolean } = {}): Promise<boolean> {
  const project = o.cwd && (await git(o.cwd, ['rev-parse', '--show-toplevel']).catch(() => undefined));
  let gone = true;
  for (const wtPath of copiesOf(dataDir, runId)) {
    const wt = { repo: project || linkedRepo(wtPath) || path.dirname(wtPath), path: wtPath, branch: branchOf(path.basename(wtPath)) };
    const unused = isCopy(wtPath) && wtPath !== o.known;
    if ((unused || !o.unused) && !(await (unused ? removeWorktree(wt) : removeFolder(wt)))) gone = false;
  }
  return gone;
}

/** The git folder that a `.git` link file leads to: of a copy or another linked worktree the repository's, of a submodule its own. Undefined: there is no such file. */
function linkedRepo(dir: string): string | undefined {
  const read = (f: string) => {
    try {
      return fs.readFileSync(f, 'utf8').trim();
    } catch {
      return '';
    }
  };
  const link = /gitdir:\s*(.+)/.exec(read(path.join(dir, '.git')))?.[1].trim();
  const gitdir = link && path.resolve(dir, link);
  return gitdir && fs.existsSync(gitdir) ? path.resolve(gitdir, read(path.join(gitdir, 'commondir')) || '.') : undefined;
}
