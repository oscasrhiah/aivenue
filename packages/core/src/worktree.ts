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

/** Every filter program the configuration names, as one number. */
async function filtersOf(cwd: string): Promise<string> {
  const r = await safeGit(cwd, ['config', '-z', '--get-regexp', '^filter\\.']);
  if (r.code !== 0 && r.code !== 1) throw new Error(r.error ?? (r.stderr.trim() || L('git 沒有完成', 'git did not finish')));
  return createHash('sha256').update(r.stdout).digest('hex');
}

/**
 * How this computer wants line ends, as switches: Git for Windows says so in the system's own settings, which safeGit
 * leaves out. Without them an isolated copy has other line ends than the project, and brings them back with it.
 */
export async function lineEnds(cwd: string): Promise<string[]> {
  const r = await capture('git', ['config', '--get-regexp', '^core\\.(autocrlf|eol)$'], { cwd, env: { GIT_TERMINAL_PROMPT: '0' } });
  // (The last one of a name counts.)
  const found = new Map(r.stdout.split('\n').flatMap((l): [string, string][] => (/^core\.(autocrlf|eol) \w+$/.test(l.trim()) ? [l.trim().split(' ') as [string, string]] : [])));
  return [...found].flatMap(([k, v]) => ['-c', `${k}=${v}`]);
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
  return r.stdout.trim();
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
export const copyPath = (dataDir: string, runId: string) => path.join(dataDir, 'worktrees', runId);
const branchOf = (runId: string) => `aivenue/${runId}`;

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
    const behind = (await git(repo, [...eol, 'diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', base])).split('\0').filter(Boolean);
    for (const rel of new Set([...untracked, ...differ, ...behind])) {
      if (isNulFile(rel)) continue;
      const src = path.join(repo, rel);
      const dest = path.join(wtPath, rel);
      const st = fs.lstatSync(src, { throwIfNoEntry: false });
      if (!st) fs.rmSync(dest, { force: true });
      if (!st || st.isDirectory()) continue;
      try {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(src, dest);
      } catch {
        // unreadable file; skip
      }
    }
    // Commit the starting point so the final diff contains only the agents' changes.
    await git(wtPath, [...eol, 'add', '-A']);
    await commit(wtPath, 'Aivenue: starting point');
    const baseCommit = await git(wtPath, ['rev-parse', 'HEAD']);
    const rel = path.relative(repo, path.resolve(cwd));
    return { cwd: path.join(wtPath, rel), path: wtPath, branch, baseCommit, repo, filters: await filtersOf(wtPath) };
  } catch (e) {
    if (!taken) await removeWorktree({ repo, path: wtPath, branch }).catch(() => undefined);
    throw e;
  }
}

/** A free name for one more copy of a workflow (the first has its id): a branch of an earlier one may hold a result that was kept. */
export async function nextCopy(cwd: string, dataDir: string, runId: string): Promise<string> {
  for (let n = 2; ; n++) {
    const name = `${runId}-${n}`;
    if (!fs.existsSync(copyPath(dataDir, name)) && !(await git(cwd, ['branch', '--list', branchOf(name)]).catch(() => ''))) return name;
  }
}

/** A copy that goes on from the result kept on a branch, under a name of its own: discarding it leaves that branch alone. */
export async function fromKept(wt: Worktree, name: string): Promise<Worktree> {
  const wtPath = path.join(path.dirname(wt.path), name);
  const branch = branchOf(name);
  await git(wt.repo, [...(await lineEnds(wt.repo)), 'worktree', 'add', '-b', branch, wtPath, wt.branch]);
  return { ...wt, path: wtPath, branch, cwd: path.join(wtPath, path.relative(wt.path, wt.cwd)), filters: await filtersOf(wtPath) };
}

/**
 * The worktree's `.git` link must still point into the user's repository; an agent could otherwise
 * redirect it to a planted git folder whose config runs programs when Aivenue calls git there.
 */
export function assertIntact(wt: Pick<Worktree, 'path' | 'repo'>): void {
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
}

/**
 * Git may store the copy's files now: the filter programs it runs for that are the user's own. One an agent added or
 * changed would run outside that agent's sandbox. Returns the switches for the line ends.
 */
export async function readyToStore(wt: Pick<Worktree, 'path' | 'repo' | 'filters'>): Promise<string[]> {
  assertIntact(wt);
  if (wt.filters !== undefined && (await filtersOf(wt.path)) !== wt.filters)
    throw new Error(L('git 設定裡的篩選程式在工作流進行中被改動，套用或保留會執行它，為了安全沒有繼續。請檢查專案的 .git/config，再到這個資料夾自己取用變更：', "A filter program in the git configuration was changed during the workflow. Applying or keeping would run it, so Aivenue stopped, for safety. Check the project's .git/config, then take the changes from this folder yourself: ") + wt.path);
  await deleteNulFiles(wt.path);
  return lineEnds(wt.repo);
}

/**
 * Files in the copy that git does not list: left out by .gitignore, or in a repository an agent made there. The copy
 * began without any, so a workflow made them, and its list of files names them. Paths from the copy's top, with "/".
 * (`env`: the index to go by. As in that list, no dependency folders; nothing inside the project's submodules; and no
 * folder that says of itself that it is a cache, with a CACHEDIR.TAG: Cargo's target, pytest's, mypy's.)
 */
export async function extraFiles(wt: Pick<Worktree, 'path' | 'baseCommit'>, env?: Record<string, string>): Promise<string[]> {
  const [listed, began] = await Promise.all([git(wt.path, ['ls-files', '-z'], { env }), git(wt.path, ['ls-tree', '-r', '-z', wt.baseCommit])]);
  const same = process.platform === 'win32' ? (p: string) => p.toLowerCase() : (p: string) => p;
  const known = new Set(listed.split('\0').map(same));
  const submodules = began.split('\0').filter((l) => l.startsWith('160000 ')).map((l) => `${l.slice(l.indexOf('\t') + 1)}/`);
  const files = [...snapshot(wt.path, Infinity).files.keys()].map((p) => (path.sep === '\\' ? p.replace(/\\/g, '/') : p));
  const caches = files.filter((p) => p.endsWith('/CACHEDIR.TAG')).map((p) => p.slice(0, -'CACHEDIR.TAG'.length));
  return files
    .filter((p) => !caches.some((d) => p.startsWith(d)))
    .filter((p) => !known.has(same(p)) && !/(^|\/)\.git$/.test(p) && !isNulFile(p) && !submodules.some((s) => p.startsWith(s)))
    .sort();
}

/**
 * The copy as git is to store it: everything in its index. A repository an agent made in it would be one empty entry
 * there: its own .git goes to `left`, and its files are files of the copy like any other. Returns those folders.
 */
export async function stageAll(wt: Worktree, eol: string[], left: string): Promise<string[]> {
  const { made, fetched } = await ownRepos(wt);
  await moveAway(wt, made.map((p) => `${p}/.git`), left);
  // (One the agent also committed is a link in the index: its files take that place.)
  const links = new Set((await git(wt.path, ['ls-files', '-s', '-z'])).split('\0').filter((l) => l.startsWith('160000 ')).map((l) => l.slice(l.indexOf('\t') + 1)));
  const linked = made.filter((p) => links.has(p));
  if (linked.length) await git(wt.path, ['rm', '-r', '-q', '-f', '--cached', '--', ...linked.map((p) => `:(top,literal)${p}`)]);
  await git(wt.path, [...eol, 'add', '-A', '--', ':/', ...without(fetched)]);
  // (Of a submodule of the project's, which commit it is at now, asked without looking at its files.)
  for (const p of fetched) {
    const at = await git(path.join(wt.path, p), ['rev-parse', '--verify', 'HEAD']).catch(() => '');
    if (at) await git(wt.path, ['update-index', '--cacheinfo', `160000,${at},${p}`]);
  }
  return made;
}

/** Pathspecs that keep git out of these folders. */
export const without = (repos: string[]) => repos.map((p) => `:(top,exclude,literal)${p}`);

/**
 * Folders of the copy that are repositories of their own: `made` by an agent, or the project's submodules it `fetched`.
 * Git run on the copy would enter them and run what their own configuration names, which an agent can write; and it
 * stops at one that has no commit yet.
 */
export async function ownRepos(wt: Pick<Worktree, 'path' | 'baseCommit'>): Promise<{ made: string[]; fetched: string[] }> {
  const began = new Set((await git(wt.path, ['ls-tree', '-r', '-z', wt.baseCommit])).split('\0').filter((l) => l.startsWith('160000 ')).map((l) => l.slice(l.indexOf('\t') + 1)));
  const all: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await fs.promises.readdir(path.join(wt.path, dir), { withFileTypes: true }).catch(() => []);
    if (dir && entries.some((e) => e.name === '.git')) all.push(dir);
    // (What is inside a submodule is its own affair.)
    if (began.has(dir)) return;
    for (const e of entries) if (e.isDirectory() && !SKIP.has(e.name)) await walk(dir ? `${dir}/${e.name}` : e.name);
  };
  await walk('');
  return { made: all.filter((p) => !began.has(p)), fetched: all.filter((p) => began.has(p)) };
}

/** The project's submodules that an agent fetched in the copy and changed there: git takes no more of them than which commit they are at. */
export async function changedSubmodules(wt: Pick<Worktree, 'path' | 'baseCommit'>): Promise<string[]> {
  const began = (await git(wt.path, ['ls-tree', '-r', '-z', wt.baseCommit])).split('\0').flatMap((l) => /^160000 commit (\w+)\t([\s\S]+)$/.exec(l) ?? []).filter((x, i) => i % 3);
  const out: string[] = [];
  for (let i = 0; i < began.length; i += 2) {
    const dir = path.join(wt.path, began[i + 1]);
    if (!fs.existsSync(path.join(dir, '.git'))) continue;
    // (Asked there, with its own line ends and filters: with the project's, one only fetched can look changed.)
    const same = (await git(dir, ['rev-parse', '--verify', 'HEAD']).catch(() => '')) === began[i];
    if (!same || (await git(dir, [...(await lineEnds(dir)), ...(await noFilters(dir)), 'status', '--porcelain', '--ignore-submodules=dirty']))) out.push(began[i + 1]);
  }
  return out;
}

/** Files (or folders) of the copy that stay out of the project and out of git go to `to`: the copy is about to be removed. */
export async function moveAway(wt: Pick<Worktree, 'path'>, files: string[], to: string): Promise<void> {
  for (const p of files) {
    const [from, dest] = [path.join(wt.path, p), path.join(to, p)];
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    await fs.promises.rm(dest, { recursive: true, force: true });
    await fs.promises.rename(from, dest).catch(() => fs.promises.cp(from, dest, { recursive: true, verbatimSymlinks: true }));
  }
}

/** What is said of submodules changed in the copy, and of repositories an agent made there. */
export const leftNote = (submodules: string[], opened: string[]) => [
  submodules.length && L(`子模組裡的變更沒有帶過來：${named(submodules)}`, `Changes inside submodules were not brought over: ${named(submodules)}`),
  opened.length && L(`agent 另外建立的 git 專案，檔案都帶過來了，它自己的 .git 沒有：${named(opened)}`, `Of a git project an agent made, the files came along, but not its own .git: ${named(opened)}`),
];

/** A few of these names, and how many there are. */
export const named = (files: string[]) => (files.length > 5 ? L(`${files.slice(0, 5).join('、')} 等 ${files.length} 個`, `${files.slice(0, 5).join(', ')} and ${files.length - 5} more`) : files.join(L('、', ', ')));

/** Keep the result on its branch (committed) and remove the worktree folder. `done` and `left`: as for applyWorktree; `branch`: the one that holds it. */
export async function keepWorktree(wt: Worktree, done?: (note: string, branch: string) => void, left = `${wt.path}-files`): Promise<string> {
  const opened = await stageAll(wt, await readyToStore(wt), left);
  await commit(wt.path, 'Aivenue: result');
  // An agent may have switched to a branch of its own in the copy, or to none: the result is on ours all the same, or
  // beside it when ours has commits that the result does not include.
  const ahead = (await safeGit(wt.path, ['merge-base', '--is-ancestor', `refs/heads/${wt.branch}`, 'HEAD'])).code === 1;
  const branch = ahead ? `${wt.branch}-result` : wt.branch;
  await git(wt.path, ['update-ref', `refs/heads/${branch}`, 'HEAD']);
  const [extra, submodules] = [await extraFiles(wt), await changedSubmodules(wt)];
  await moveAway(wt, [...extra, ...submodules], left);
  // The result is on its branch now; a folder that can't be removed yet must not make this look failed.
  const note = [
    L(`已保留在分支 ${branch}，可以用 git merge 或 cherry-pick 取用`, `Kept on branch ${branch}; merge or cherry-pick it with git`),
    ahead && L(`agent 另外換過分支，先前的 commit 在 ${wt.branch}`, `an agent had switched branches; its earlier commits are on ${wt.branch}`),
    extra.length && L(`被 .gitignore 排除的 ${extra.length} 個檔案不在分支裡：${named(extra)}`, `${extra.length} file(s) that .gitignore leaves out are not on the branch: ${named(extra)}`),
    ...leftNote(submodules, opened),
    (extra.length || submodules.length || opened.length) && L(`這些放在 ${left}，刪除這段對話時一起刪除`, `These are in ${left} until this chat is deleted`),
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
 * Remove the worktree folder and its entry in the user's repository. Its link to the repository goes first: a copy
 * deleted only in part (a file held open, Aivenue closed meanwhile) is then never applied or kept (assertIntact), with
 * all that is missing in it taken for the agents' deletions.
 */
async function removeFolder(wt: Pick<Worktree, 'repo' | 'path'>): Promise<void> {
  // Only ever delete Aivenue's own worktree folders (dataDir/worktrees/<runId>).
  if (path.basename(path.dirname(path.resolve(wt.path))) !== 'worktrees') throw new Error(`not an isolated copy of Aivenue's: ${wt.path}`);
  await deleteNulFiles(wt.path);
  try {
    if (fs.lstatSync(wt.path).isDirectory()) fs.unlinkSync(path.join(wt.path, '.git'));
  } catch {
    // gone already, or not the link file it should be
  }
  try {
    await fs.promises.rm(wt.path, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  } finally {
    // Its entry alone; where that is refused (the folder is still there in part), the entries of all missing folders.
    // (Forced twice: git locks a copy while it makes it, and leaves it so when it was ended in the middle.)
    await git(wt.repo, ['worktree', 'remove', '--force', '--force', wt.path], LOCAL).catch(() => git(wt.repo, ['worktree', 'prune'], LOCAL)).catch(() => undefined);
  }
}

/** Remove the worktree folder and its branch. */
export async function removeWorktree(wt: Pick<Worktree, 'repo' | 'path' | 'branch'>): Promise<void> {
  try {
    await removeFolder(wt);
  } finally {
    await git(wt.repo, ['branch', '-D', wt.branch], LOCAL).catch(() => undefined);
  }
}

/**
 * Remove the copy stored under a workflow's id, with its branch, when the workflow's record does not know it: closed
 * while it was being made (`cwd`: the project), or the record is damaged. Then the copy's own link says whose it is;
 * an agent could have changed that, so all git does there is to forget this one copy and its branch.
 */
export async function removeLeftCopy(dataDir: string, runId: string, cwd?: string): Promise<void> {
  const wtPath = copyPath(dataDir, runId);
  const repo = cwd ? await git(cwd, ['rev-parse', '--show-toplevel']).catch(() => undefined) : linkedRepo(wtPath);
  if (repo || fs.existsSync(wtPath)) await removeWorktree({ repo: repo ?? path.dirname(wtPath), path: wtPath, branch: branchOf(runId) });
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
