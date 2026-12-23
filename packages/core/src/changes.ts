import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ChangedFile, FileChange, OutputFile, RestorePlan, RestoreResult, RestoreRow } from './types';
import { L } from './i18n';
import { SKIP, type Snapshot } from './outputs';
import { decodeShellOutput } from './proc';
import { assertIntact, changedSubmodules, extraFiles, gitStamp, inside, noFilters, safeGit, without, type Worktree } from './worktree';

/*
 * What a workflow changed, line by line, and taking it back. The user's repository is only looked at: git works on a
 * copy of its index in the run's own folder, runs no filter program, and no object, reference or index of the user's is
 * written. Only 還原 and 取消還原 write files of the user's: those of the working folder the workflow changed.
 */

const fsp = fs.promises;

/** Above this a file's lines are not compared (git calls it binary): a big one would hold up the page, not help it. */
const MAX_TEXT = 5 * 1024 * 1024;
/** How much of one file's changes is shown. */
const MAX_LINES = 2000;
const MAX_LINE = 1000;

/** Git in a folder, its output as it is; an error says what git said. `env`: on top of what every call gets. */
async function run(cwd: string, args: string[], o: { env?: Record<string, string>; input?: string; encoding?: BufferEncoding; ok?: number[]; timeoutMs?: number } = {}): Promise<string> {
  // A blob a partial clone lacks is not fetched from the network just to look (git before 2.44 ignores this).
  const r = await safeGit(cwd, args, { input: o.input, encoding: o.encoding, timeoutMs: o.timeoutMs, env: { GIT_NO_LAZY_FETCH: '1', ...o.env } });
  if (r.error) throw new Error(r.error);
  if (!(o.ok ?? [0]).includes(r.code ?? -1)) throw new Error((r.stderr || r.stdout).trim().split('\n').slice(-3).join(' / ') || L('git 沒有完成', 'git did not finish'));
  return r.stdout;
}

const zlist = (s: string) => s.split('\0').filter(Boolean);

/** Several at once; when one fails, the others have ended too (none goes on in a folder already given up). */
const all = async <T extends readonly unknown[] | []>(jobs: T) => {
  await Promise.allSettled(jobs);
  return Promise.all(jobs);
};

/** What is done in one run's folder goes one after the other: two windows looking share its files. */
const turns = new Map<string, Promise<unknown>>();
export function inTurn<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const mine = (turns.get(dir) ?? Promise.resolve()).catch(() => undefined).then(fn);
  turns.set(dir, mine);
  void mine.catch(() => undefined).then(() => turns.get(dir) === mine && turns.delete(dir));
  return mine;
}

/**
 * A copy of the index a folder's git uses, to work on instead of it (`GIT_INDEX_FILE`). Its time stays the original's:
 * git compares the content of a file written in the same moment as the index, and would not if the copy looked newer.
 */
async function copyIndex(cwd: string, to: string): Promise<void> {
  const from = path.join((await run(cwd, ['rev-parse', '--absolute-git-dir'])).trim(), 'index');
  await fsp.mkdir(path.dirname(to), { recursive: true, mode: 0o700 });
  await fsp.rm(to, { force: true });
  try {
    const st = await fsp.stat(from);
    await fsp.copyFile(from, to);
    await fsp.utimes(to, st.atime, st.mtime);
  } catch (e) {
    // No index yet: a repository nothing was ever added to.
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
}

/** The files of a `git diff` with --raw -z, then --numstat -z: how each changed, and how many lines each way (none counted: 0). */
export function parseChanges(out: string): ChangedFile[] {
  const parts = out.split('\0');
  const files = new Map<string, ChangedFile>();
  const counts = new Map<ChangedFile, { add?: number; del?: number }>();
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].startsWith(':')) {
      const code = parts[i].slice(parts[i].lastIndexOf(' ') + 1)[0];
      const from = code === 'R' ? parts[++i] : undefined;
      const file = parts[++i];
      files.set(file, { path: file, ...(from ? { from } : {}), status: code === 'A' ? 'added' : code === 'D' ? 'deleted' : code === 'R' ? 'renamed' : 'modified' });
      continue;
    }
    const m = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(parts[i]);
    // A renamed file: its two names come after the numbers.
    const f = m && files.get(m[3] || parts[(i += 2)]);
    if (f) counts.set(f, m[1] === '-' ? {} : { add: Number(m[1]), del: Number(m[2]) });
  }
  return [...files.values()].map((f) => ({ ...f, ...(counts.get(f) ?? { add: 0, del: 0 }) })).sort((a, b) => a.path.localeCompare(b.path));
}

/** The lines of a `git diff` of one file (its bytes, one character each), or a sentence when it has none to show. */
export function fileChange(bytes: string): FileChange {
  // The file's own encoding is not always UTF-8 (a Big5 source): read as what the bytes are, like a shell's output.
  const out = decodeShellOutput(Buffer.from(bytes, 'latin1'));
  const at = out.search(/^@@ /m);
  if (at < 0) {
    if (/^Binary files /m.test(out)) return { note: L(`圖片、二進位檔，或大於 ${MAX_TEXT / 1048576} MB 的檔案，不顯示改了哪幾行。`, `A picture, a binary file or one over ${MAX_TEXT / 1048576} MB: its lines are not shown.`) };
    if (/^rename from /m.test(out)) return { note: L('只改了檔名，內容沒有變。', 'Only the name changed, not the content.') };
    if (/^(new|deleted) file mode /m.test(out)) return { note: L('這是空白的檔案。', 'An empty file.') };
    if (/^old mode /m.test(out)) return { note: L('只改了執行權限，內容沒有變。', 'Only the permission to run it changed, not the content.') };
    return { note: L('只有換行字元不同，每一行的內容都沒有變。', 'Only the line ends differ: no line changed.') };
  }
  const lines = out.slice(at).replace(/\n$/, '').split('\n');
  const long = lines.some((l) => l.length > MAX_LINE);
  const diff = lines.slice(0, MAX_LINES).map((l) => (l.length > MAX_LINE ? `${l.slice(0, MAX_LINE)}…` : l.replace(/\r$/, ''))).join('\n');
  const note = [
    lines.length > MAX_LINES && L(`改動很多，只顯示前 ${MAX_LINES.toLocaleString()} 行。`, `Many changes: only the first ${MAX_LINES.toLocaleString()} lines are shown.`),
    long && L(`很長的行只顯示前 ${MAX_LINE.toLocaleString()} 個字。`, `Of a very long line only the first ${MAX_LINE.toLocaleString()} characters are shown.`),
  ].filter(Boolean).join(L('', ' '));
  const count = (sign: string) => lines.reduce((n, l) => n + Number(l[0] === sign), 0);
  return { diff, add: count('+'), del: count('-'), ...(note ? { note } : {}) };
}

// ---------- an isolated copy: what 「套用」 would bring into the project ----------

/** Not the file really called `nul` that a shell on Windows leaves behind: git cannot read it there, and stops. */
const NO_NUL = process.platform === 'win32' ? [':(exclude,icase,glob)**/nul'] : [];

type Copy = Pick<Worktree, 'path' | 'baseCommit' | 'repo'>;

/** Where git keeps its index and new objects while it looks at the copy: in the run's folder (`dir`). */
const ownFiles = (dir: string) => ({ GIT_INDEX_FILE: path.join(dir, 'copy.index'), GIT_OBJECT_DIRECTORY: path.join(dir, 'copy-objects') });
/** That index stays in one piece: git would write the other part of a split one into the user's .git. (And of a project checked out in part all is looked at: an agent may have made a file outside that part.) */
const WHOLE = ['-c', 'core.splitIndex=false', '-c', 'core.sparseCheckout=false'];

/** `git diff` of the copy as it is now against its starting point. `plain`: noFilters' switches; `paths`: pathspecs. */
const diffCopy = (wt: Copy, dir: string, plain: string[], args: string[], paths: string[], encoding?: BufferEncoding) =>
  run(wt.path, [...plain, ...WHOLE, '-c', `core.bigFileThreshold=${MAX_TEXT}`, 'diff', '-M', '--no-color', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty', ...args, wt.baseCommit, '--', ...paths], { env: ownFiles(dir), encoding });

/** The files that differ in an isolated copy, and how many lines each way. `dir`: the run's folder for this. */
export function copyChanges(wt: Copy, dir: string): Promise<ChangedFile[]> {
  return inTurn(dir, async () => {
    if (!fs.existsSync(wt.path)) throw new Error(L('隔離副本的資料夾已經不在了：', "The isolated copy's folder is no longer there: ") + wt.path);
    assertIntact(wt);
    const own = ownFiles(dir);
    const [plain, objects] = await all([noFilters(wt.path), run(wt.path, ['rev-parse', '--git-path', 'objects']), copyIndex(wt.path, own.GIT_INDEX_FILE)]);
    await fsp.mkdir(path.join(own.GIT_OBJECT_DIRECTORY, 'info'), { recursive: true });
    await fsp.writeFile(path.join(own.GIT_OBJECT_DIRECTORY, 'info', 'alternates'), `${path.resolve(wt.path, objects.trim())}\n`);
    // Files the copy got since are new to its index: named there without their content (-N), nothing is stored to look.
    const { fetched, trees, links, not } = await inside(wt);
    const out = without([...trees, ...links]);
    await run(wt.path, [...plain, ...WHOLE, 'add', '-N', '--', '.', ...NO_NUL, ...not], { env: own });
    // Counted without the line ends; listed with them, or newer versions of git leave out a file that changed only those.
    const [list, lines, { extra }] = await all([diffCopy(wt, dir, plain, ['--raw', '-z'], [':/', ...out]), diffCopy(wt, dir, plain, ['--numstat', '-z', '--ignore-cr-at-eol'], [':/', ...out]), extraFiles(wt, trees, own)]);
    // A repository made in the copy is one entry for git, and an empty folder of a submodule one that is gone: what
    // comes along is its files, and the ones .gitignore leaves out, where the project has none of that name.
    const subs = await changedSubmodules(wt, fetched);
    const folders = new Set([...list.matchAll(/:(?:000000 160000|160000 \d+) \w+ \w+ \w\0([^\0]*)/g)].map((m) => m[1]));
    return [...parseChanges(list + lines).filter((f) => !folders.has(f.path)), ...subs.map((p): ChangedFile => ({ path: p, status: 'modified' })), ...extra.filter((p) => !fs.existsSync(path.join(wt.repo, p))).map((p): ChangedFile => ({ path: p, status: 'added' }))].sort((a, b) => a.path.localeCompare(b.path));
  });
}

/** The changed lines of one of these files (listed by copyChanges, which made the index this reads). */
export function copyFileChange(wt: Copy, dir: string, file: { path: string; from?: string }): Promise<FileChange> {
  return inTurn(dir, async () => {
    assertIntact(wt);
    if (!(await run(wt.path, ['ls-files', '-z', '--', `:(top,literal)${file.path}`], { env: ownFiles(dir) })) && fs.existsSync(path.join(wt.path, file.path)))
      return { note: L('被 .gitignore 排除，或在 agent 另外建立的 git 專案裡，所以沒有可以比較的內容。套用時會一起帶過去。', '.gitignore leaves it out, or it is in a git project an agent made, so there is nothing to compare it with. Applying brings it along.') };
    if (/^160000 /.test(await run(wt.path, ['ls-tree', wt.baseCommit, '--', `:(top,literal)${file.path}`])))
      return { note: L('這是子模組。它裡面的變更不會帶進專案，套用時另外放著，並寫出位置。', 'A submodule. What changed inside it does not come into the project: applying puts it aside and says where.') };
    return fileChange(await diffCopy(wt, dir, await noFilters(wt.path), ['-U3', '--ignore-cr-at-eol'], [...(file.from ? [file.from] : []), file.path].map((f) => `:(top,literal)${f}`), 'latin1'));
  });
}

// ---------- a workflow in the folder itself: its files before and after ----------

/*
 * At the start: a copy of the index, which names the content of every tracked file nobody had touched, and the bytes of
 * the files git sees as changed or untracked. At the end the files that changed since are kept as they were and as they
 * are, in plain files, and everything else of the start is dropped. (`git add` into an index and an object folder of
 * its own would not do for this: it takes 8 seconds for 5,000 untracked files where copying them takes one, changes
 * their line ends, runs the filter programs, which write into the user's .git (Git LFS), and stops at a locked file.)
 *
 *   start.index, start.json   the start (Start), until the workflow is over
 *   end.json                  the changed files (End)
 *   undo.json                 the last 還原 (Undo)
 *   bytes/<name>              the content of one file, before or after
 */

/** The most kept of the files not in git (and of the content before, and after): what does not fit is left out and said. */
const MAX_KEPT = 200 * 1024 * 1024;
const MAX_FILES = 20000;
/** A workflow's start waits for this at most. */
export const START_MS = 10000;

/**
 * What was at a path: a file (`copy`: the name its bytes are kept under; `mode` as it was, or only whether it could be
 * run), a link and where it pointed, or nothing (null).
 */
type State = { size: number; mtime?: number; mode?: number; exec?: boolean; copy?: string } | { link: string } | null;
/** Why the content of a file is not known. */
type Why = 'ignored' | 'big' | 'unreadable' | 'filter' | 'unsure';
interface Start {
  cwd: string;
  /** The git configuration then (gitStamp, hashed: it can hold addresses with a password). */
  stamp: string;
  kept: Record<string, State>;
  left: Record<string, Why>;
}
/**
 * A file that changed. `why`: what is missing of `from` or `to`. `inexact`: `from` is its text as git has it, not byte
 * for byte what was there. `same`: only written again, with the same content. `done`: brought back by 還原.
 */
export interface Change {
  path: string;
  status: OutputFile['status'];
  from?: State;
  to?: State;
  why?: Why;
  inexact?: boolean;
  same?: boolean;
  done?: boolean;
}
/** `dirs`: folders that were not there at the start; `lost`: empty ones that were, and are gone. */
interface End {
  cwd: string;
  changes: Change[];
  dirs: string[];
  lost: string[];
}
/** The last 還原: each file as it was before it, and as it left it; the folders it made (`dirs`) and removed (`lost`). In undo.json. */
interface Undo {
  cwd: string;
  files: { path: string; was: State; now: State }[];
  dirs: string[];
  lost: string[];
}

const whyText = (w: Why): string =>
  ({
    ignored: L('這個檔案沒有納入 git，例如被 .gitignore 排除，沒有留下開始時的內容', 'This file is not in git (.gitignore leaves it out, for example): its content at the start was not kept'),
    big: L('這個檔案太大，或沒有納入 git 的檔案太多，沒有留下它的內容', 'This file is too big, or there are too many files outside git: its content was not kept'),
    unreadable: L('當時讀不到這個檔案，沒有留下它的內容', 'This file could not be read then: its content was not kept'),
    filter: L('git 存這個檔案時會先轉換它，例如 Git LFS，沒有留下原本的內容', 'Git converts this file when storing it (Git LFS, for example): its original content was not kept'),
    unsure: L('無法確定這個檔案開始時的內容', 'Its content at the start is not known for certain'),
  })[w];
/** On Windows, of a file listed as deleted under its old name that is there with the same content. */
const ONLY_CASE = () => L('只改了檔名的大小寫，內容沒有變', 'Only upper and lower case of its name changed, not the content');
const noComparison = (w: Why): FileChange => ({ none: true, note: L(`${whyText(w)}，所以沒有比較。`, `${whyText(w)}, so there is no comparison.`) });

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
/** Paths are kept with forward slashes, as git writes them; the lists of files have the system's. */
const slashed = (p: string) => (path.sep === '\\' ? p.replace(/\\/g, '/') : p);
const bytesOf = (dir: string, s: { copy?: string }) => path.join(dir, 'bytes', s.copy!);
let serial = 0;
const newName = () => `${Date.now().toString(36)}-${(serial++).toString(36)}`;

async function readJson<T>(dir: string, name: string): Promise<T | undefined> {
  try {
    return JSON.parse(await fsp.readFile(path.join(dir, name), 'utf8')) as T;
  } catch {
    return undefined;
  }
}

async function writeJson(dir: string, name: string, value: Start | End | Undo): Promise<void> {
  await fsp.writeFile(path.join(dir, `${name}.tmp`), JSON.stringify(value));
  await fsp.rename(path.join(dir, `${name}.tmp`), path.join(dir, name));
}

/** Eight at a time: thousands of small files are then copied about as fast as the disk goes. */
export async function each<T>(list: T[], fn: (x: T) => Promise<void>): Promise<void> {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(8, list.length) }, async () => {
    while (i < list.length) await fn(list[i++]);
  }));
}

/** A path to compare: Windows does not tell upper case from lower case. */
const key = process.platform === 'win32' ? (p: string) => p.toLowerCase() : (p: string) => p;
/** Looks a path up as the file system would: on Windows in whatever case git or the disk has it. */
function lookup<T>(entries: Iterable<[string, T]>): (p: string) => T | undefined {
  const exact = new Map(entries);
  if (process.platform !== 'win32') return (p) => exact.get(p);
  const any = new Map([...exact].map(([k, v]) => [key(k), v]));
  return (p) => (exact.has(p) ? exact.get(p) : any.get(key(p)));
}

/** Copies the files at these paths, the small ones first, while they fit into `room`; the rest is in `left`. */
async function keepFiles(dir: string, cwd: string, paths: string[], room: { bytes: number; files: number }, late: () => boolean = () => false): Promise<{ kept: Record<string, State>; left: Record<string, Why> }> {
  // (No prototype: a file may well be called "constructor".)
  const kept: Record<string, State> = Object.create(null);
  const left: Record<string, Why> = Object.create(null);
  const files: { p: string; st: fs.Stats }[] = [];
  const check = () => {
    if (late()) throw new Error(L('資料夾太大，開始前來不及讀完', 'The folder is too big to be read before the start'));
  };
  // Below a folder that became a link nothing is in the working folder any more, whatever the link leads to.
  const seen = new Map<string, Promise<boolean>>([['', Promise.resolve(false)]]);
  const linked = (d: string): Promise<boolean> => {
    const known = seen.get(d) ?? linked(d.slice(0, Math.max(0, d.lastIndexOf('/')))).then(async (up) => up || !!(await fsp.lstat(path.join(cwd, d)).catch(() => undefined))?.isSymbolicLink());
    seen.set(d, known);
    return known;
  };
  await each(paths, async (p) => {
    check();
    const abs = path.join(cwd, p);
    try {
      if (await linked(p.slice(0, Math.max(0, p.lastIndexOf('/'))))) return void (kept[p] = null);
      const st = await fsp.lstat(abs);
      if (st.isSymbolicLink()) kept[p] = { link: await fsp.readlink(abs) };
      else if (st.isFile()) files.push({ p, st });
      else if (st.isDirectory()) kept[p] = null;
      else left[p] = 'unreadable';
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT' || (e as NodeJS.ErrnoException).code === 'ENOTDIR') kept[p] = null;
      else left[p] = 'unreadable';
    }
  });
  await fsp.mkdir(path.join(dir, 'bytes'), { recursive: true, mode: 0o700 });
  const fit = files.sort((a, b) => a.st.size - b.st.size).filter(({ p, st }) => {
    if (room.files < 1 || st.size > room.bytes) return void (left[p] = 'big');
    room.files--;
    room.bytes -= st.size;
    return true;
  });
  await each(fit, async ({ p, st }) => {
    check();
    const copy = newName();
    try {
      await fsp.copyFile(path.join(cwd, p), path.join(dir, 'bytes', copy), fs.constants.COPYFILE_FICLONE);
      kept[p] = { size: st.size, mtime: st.mtimeMs, mode: st.mode & 0o777, copy };
    } catch {
      left[p] = 'unreadable';
    }
  });
  return { kept, left };
}

/** Removes the contents nothing refers to any more. */
async function trim(dir: string): Promise<void> {
  const [start, end, undo] = await Promise.all([readJson<Start>(dir, 'start.json'), readJson<End>(dir, 'end.json'), readJson<Undo>(dir, 'undo.json')]);
  const used = new Set([...Object.values(start?.kept ?? {}), ...(end?.changes ?? []).flatMap((c) => [c.from, c.to]), ...(undo?.files ?? []).flatMap((f) => [f.was, f.now])].map((s) => (s && 'copy' in s ? s.copy : undefined)));
  await each(await fsp.readdir(path.join(dir, 'bytes')).catch(() => []), async (f) => {
    if (!used.has(f)) await fsp.rm(path.join(dir, 'bytes', f), { force: true });
  });
}

/**
 * Keeps what the folder holds before a workflow changes anything. Says `why` there will be no comparison, if there
 * will be none, and how many files were `left` out. `goesOn`: it was started before; then its first start stays the
 * one it is compared with.
 */
export function recordStart(dir: string, cwd: string, o: { goesOn?: boolean } = {}): Promise<{ why?: string; left?: number }> {
  return inTurn(dir, async () => {
    const none = (why: string, en: string) => ({ why: L(`${why}，沒有留下開始時的內容，所以沒有比較。`, `${en}: its content at the start was not kept, so there is no comparison.`) });
    const stamp = gitStamp(cwd);
    if (!stamp) return none('這個資料夾不是 git 專案', 'This folder is not a git project');
    let earlier: Change[] = [];
    if (o.goesOn) {
      const [was, end] = await Promise.all([readJson<Start>(dir, 'start.json'), readJson<End>(dir, 'end.json')]);
      if (was?.cwd === cwd) {
        // The files it had not changed when it stopped were not kept meanwhile (recordEnd): they are copied again, if
        // they are still the ones of the start.
        const again = Object.entries(was.kept).flatMap(([p, s]) => (s && 'size' in s && !s.copy ? [p] : []));
        const { kept } = await keepFiles(dir, cwd, again, { bytes: MAX_KEPT, files: MAX_FILES });
        for (const p of again) {
          const [then, now] = [was.kept[p] as { size: number; mtime?: number }, kept[p]];
          if (now && 'copy' in now && now.size === then.size && now.mtime === then.mtime) was.kept[p] = now;
          else {
            delete was.kept[p];
            was.left[p] = 'unsure';
          }
        }
        await writeJson(dir, 'start.json', was);
        // What it had changed when it stopped is no longer the last word. (What a 還原 since took away stays kept.)
        await fsp.rm(path.join(dir, 'end.json'), { force: true });
        await trim(dir);
        return {};
      }
      // In another folder than it began in (its isolated copy was applied): what is known of the files it changed stays.
      if (end?.cwd !== cwd) return none('這個工作流是先前開始的', 'This workflow had started earlier');
      earlier = end.changes;
    }
    try {
      const until = Date.now() + START_MS;
      const late = () => Date.now() > until;
      const index = path.join(dir, 'start.index');
      const [plain] = await all([noFilters(cwd), copyIndex(cwd, index)]);
      const env = { GIT_INDEX_FILE: index };
      const [changed, others] = await all([
        run(cwd, [...plain, 'diff-files', '--name-only', '-z', '--relative', '--ignore-submodules=all', '--', '.'], { env, timeoutMs: START_MS }),
        run(cwd, ['ls-files', '-o', '--exclude-standard', '-z'], { env, timeoutMs: START_MS }),
      ]);
      // As the list of files does: no dependency folders, no nested repository (its name ends in "/"), no Windows `nul`.
      const listed = (out: string) => [...new Set(zlist(out))].filter((p) => !p.endsWith('/') && !p.split('/').some((d) => SKIP.has(d)) && !(process.platform === 'win32' && /(^|\/)nul$/i.test(p)));
      const room = { bytes: MAX_KEPT, files: MAX_FILES };
      const a = await keepFiles(dir, cwd, listed(changed), room, late);
      const b = await keepFiles(dir, cwd, listed(others), room, late);
      const kept = { ...a.kept, ...b.kept };
      for (const c of earlier) if (c.from !== undefined && !c.inexact) kept[c.path] = c.from;
      const left = { ...a.left, ...b.left };
      await writeJson(dir, 'start.json', { cwd, stamp: sha(stamp), kept, left });
      await fsp.rm(path.join(dir, 'end.json'), { force: true });
      return { left: Object.keys(left).length };
    } catch (e) {
      await fsp.rm(path.join(dir, 'start.json'), { force: true });
      await trim(dir).catch(() => undefined);
      return none((e as Error).message, (e as Error).message);
    }
  });
}

/** Files git had as they were: the text of a blob with the line ends the file had, told by its size. */
function asWritten(blob: Buffer, size: number): { bytes: Buffer; exact: boolean } {
  if (blob.length === size) return { bytes: blob, exact: true };
  const crlf = Buffer.from(blob.toString('latin1').replace(/\r?\n/g, '\r\n'), 'latin1');
  return crlf.length === size ? { bytes: crlf, exact: true } : { bytes: blob, exact: false };
}

/**
 * What the files at these paths were at the start. Only this decides whether one is new: it was in no list then, neither
 * the folder's nor git's (one .gitignore left out then, and no longer does, was there all along).
 */
async function before(dir: string, cwd: string, start: Start, base: Snapshot, changed: Pick<Change, 'path' | 'status'>[]): Promise<Change[]> {
  const paths = changed.map((c) => c.path);
  const env = { GIT_INDEX_FILE: path.join(dir, 'start.index') };
  const kept = lookup(Object.entries(start.kept));
  const left = lookup(Object.entries(start.left));
  const listed = lookup(base.files);
  const only = paths.length <= 20 ? ['--', ...paths.map((p) => `:(literal${process.platform === 'win32' ? ',icase' : ''})${p}`)] : [];
  const asked = paths.some((p) => kept(p) === undefined && !left(p));
  const [stage, others] = asked ? await all([run(cwd, ['ls-files', '-s', '-v', '-z', ...only], { env }), run(cwd, ['ls-files', '-o', '--exclude-standard', '-z', ...only], { env })]) : ['', ''];
  const tracked = lookup(zlist(stage).flatMap((l): [string, { tag: string; mode: string; sha: string }][] => {
    const m = /^(\S) (\d+) ([0-9a-f]+) 0\t([\s\S]+)$/.exec(l);
    return m ? [[m[4], { tag: m[1], mode: m[2], sha: m[3] }]] : [];
  }));
  const free = lookup(zlist(others).map((p): [string, boolean] => [p, true]));
  const out: Change[] = [];
  let blobs: { c: Change; sha: string; mode: string; size: number }[] = [];
  for (const { path: p, status } of changed) {
    const c: Change = { path: p, status };
    out.push(c);
    const size = listed(p.split('/').join(path.sep))?.size;
    const t = tracked(p);
    const k = kept(p);
    if (k && 'size' in k && !k.copy) c.why = 'unsure';
    else if (k !== undefined) c.from = k;
    else if (left(p)) c.why = left(p);
    else if (t) {
      // One the user told git to take as unchanged (a lower-case letter) or as not there (S): git cannot say what it held.
      if (t.tag !== 'H' || !/^1[02]0/.test(t.mode) || (size === undefined && t.mode !== '120000')) c.why = 'unsure';
      // (The list has no links: one it has is written as a plain file here, as git does on Windows.)
      else blobs.push({ c, sha: t.sha, mode: size === undefined ? t.mode : t.mode.replace('120000', '100644'), size: size ?? 0 });
    } else if (size !== undefined) c.why = 'ignored';
    else if (base.truncated || base.unreadable) c.why = 'unsure';
    else if (free(p)) c.from = null;
    else c.why = 'ignored';
  }
  if (!blobs.length) return out;
  // A file git converts when storing it: its size proves nothing then, and getting it back would run the program.
  const attrs = zlist(await run(cwd, ['check-attr', '--cached', '-z', '--stdin', 'filter', 'ident', 'working-tree-encoding'], { env, input: blobs.map((b) => `${b.c.path}\0`).join('') }));
  const converted = new Set<string>();
  for (let i = 0; i + 2 < attrs.length; i += 3) if (attrs[i + 2] !== 'unspecified' && attrs[i + 2] !== 'unset') converted.add(attrs[i]);
  let room = MAX_KEPT;
  blobs = blobs.sort((a, b) => a.size - b.size).filter((b, i) => {
    if (converted.has(b.c.path)) b.c.why = 'filter';
    else if (i >= MAX_FILES || (room -= b.size) < 0) b.c.why = 'big';
    return !b.c.why;
  });
  await fsp.mkdir(path.join(dir, 'bytes'), { recursive: true, mode: 0o700 });
  while (blobs.length) {
    // About 32 MB at a time go through memory.
    let bytes = 0;
    const over = blobs.findIndex((b) => (bytes += b.size) > 32 * 1048576);
    const some = blobs.splice(0, over < 0 ? blobs.length : Math.max(1, over));
    const data = Buffer.from(await run(cwd, ['cat-file', '--batch'], { input: some.map((b) => `${b.sha}\n`).join(''), encoding: 'latin1' }), 'latin1');
    let at = 0;
    for (const b of some) {
      const head = data.indexOf(10, at);
      const n = /^[0-9a-f]+ blob (\d+)$/.exec(data.toString('latin1', at, head))?.[1];
      at = head + 1;
      if (n === undefined) {
        b.c.why = 'unsure';
        continue;
      }
      const blob = data.subarray(at, at + Number(n));
      at += Number(n) + 1;
      if (b.mode === '120000') {
        b.c.from = { link: blob.toString('utf8') };
        continue;
      }
      const { bytes: was, exact } = asWritten(blob, b.size);
      const copy = newName();
      await fsp.writeFile(path.join(dir, 'bytes', copy), was, { mode: 0o600 });
      b.c.from = { size: was.length, exec: b.mode === '100755', copy };
      if (!exact) b.c.inexact = true;
    }
  }
  return out;
}

const CONFIG_CHANGED = () => L('git 設定在工作流進行中被改動，為了安全沒有執行 git，所以沒有比較。', 'The git configuration changed during the workflow: Aivenue did not run git, for safety, so there is no comparison.');

/**
 * Keeps what changed in the folder since the start: those files as they were and as they are. `base`, `now`: its files
 * at the start and now; `rows`: the list shown (the files of a folder shown as one row are not kept as they are now).
 * `goesOn`: the workflow may go on from here, so its start stays; the content of files that are still as they were then
 * does not (there may be a lot outside git), only their size and time.
 */
export function recordEnd(dir: string, cwd: string, base: Snapshot, now: Snapshot, rows: OutputFile[], o: { goesOn?: boolean } = {}): Promise<string | undefined> {
  return inTurn(dir, async () => {
    const start = await readJson<Start>(dir, 'start.json');
    if (!start || start.cwd !== cwd) return L('開始時的內容已經不在了，所以沒有比較。', 'What was kept at the start is no longer there, so there is no comparison.');
    const forget = () => Promise.all(['start.json', 'start.index'].map((f) => fsp.rm(path.join(dir, f), { force: true })));
    if (sha(gitStamp(cwd)) !== start.stamp) {
      await Promise.all([forget(), fsp.rm(path.join(dir, 'end.json'), { force: true })]);
      await trim(dir);
      return CONFIG_CHANGED();
    }
    const gone = [...base.files.keys()].filter((f) => !now.files.has(f));
    // (On Windows a file whose name changed in upper or lower case only is not a new one: its old name stands for it.)
    const renamed = new Set(gone.map(key));
    const changed: Pick<Change, 'path' | 'status'>[] = [];
    for (const [f, at] of now.files) {
      const was = base.files.get(f);
      if (was ? was.size !== at.size || was.mtimeMs !== at.mtimeMs : !renamed.has(key(f))) changed.push({ path: slashed(f), status: was ? 'modified' : 'added' });
    }
    for (const f of gone) changed.push({ path: slashed(f), status: 'deleted' });
    const changes = await before(dir, cwd, start, base, changed);
    const grouped = rows.filter((r) => r.count);
    const rowsOf = grouped.map((r) => inRow(r, grouped));
    const single = changed.filter((c) => !rowsOf.some((has) => has(c)));
    const { kept, left } = await keepFiles(dir, cwd, single.map((c) => c.path), { bytes: MAX_KEPT, files: MAX_FILES });
    for (const c of changes) {
      const at = now.files.get(c.path.split('/').join(path.sep));
      c.to = c.path in kept ? kept[c.path] : at ? { size: at.size, mtime: at.mtimeMs } : left[c.path] ? undefined : null;
      if (left[c.path]) c.why ??= left[c.path];
    }
    await each(changes, async (c) => {
      if (c.from !== undefined && c.to !== undefined && (await same(dir, c.from, c.to))) c.same = true;
    });
    // The folders there were at the start: those of its files, and the empty ones.
    const folders = (s: Snapshot) => new Set([...[...s.files.keys()].flatMap((f) => above(slashed(f))), ...(s.empty ?? []).flatMap((d) => [...above(slashed(d)), slashed(d)])]);
    const [were, are] = [folders(base), folders(now)];
    // (A listing that is not whole does not tell which folders are new.)
    const whole = !base.truncated && !base.unreadable && !!base.empty;
    const dirs = whole ? [...are].filter((d) => !were.has(d)) : [];
    const lost = (base.empty ?? []).map(slashed).filter((d) => !are.has(d));
    await writeJson(dir, 'end.json', { cwd, changes, dirs, lost });
    markRows(rows, changes);
    if (!o.goesOn) await forget();
    else {
      const touched = lookup(changes.map((c): [string, boolean] => [c.path, true]));
      for (const [p, s] of Object.entries(start.kept)) if (s && 'copy' in s && !touched(p)) delete s.copy;
      await writeJson(dir, 'start.json', start);
    }
    await trim(dir);
    return undefined;
  });
}

/** The folders a path is in, the outermost first. */
const above = (p: string) => p.split('/').slice(0, -1).map((_, i, all) => all.slice(0, i + 1).join('/'));
/** Which changed files a row stands for: itself, or the files of a folder that changed the same way, without those of a folder in it that has a row of its own. */
const inRow = (r: RestoreRow, rows: RestoreRow[]) => {
  const own = r.count ? rows.filter((x) => x.count && x.status === r.status && x.path !== r.path && x.path.startsWith(r.path)) : [];
  return (c: Pick<Change, 'path' | 'status'>) => (r.count ? c.status === r.status && c.path.startsWith(r.path) && !own.some((x) => c.path.startsWith(x.path)) : key(c.path) === key(slashed(r.path)));
};
/** What was there is known byte for byte, and it is not there now as the workflow left it. */
const canReturn = (c: Change) => c.from !== undefined && !c.inexact && !c.same;

/** Says on each row of the list whether 還原 can bring it back, or did. */
function markRows(rows: OutputFile[], changes: Change[]): void {
  const of = new Map<string, Change[]>();
  for (const c of changes) of.set(key(c.path), [c]);
  for (const r of rows) {
    const mine = (r.count ? changes.filter(inRow(r, rows)) : (of.get(key(slashed(r.path))) ?? [])).filter(canReturn);
    if (mine.length) r.restore = mine.every((c) => c.done) ? 'done' : 'can';
    else delete r.restore;
  }
}

/** …and which ones 取消還原 puts back (`files`). */
function markUndo(rows: OutputFile[], files: Undo['files']): void {
  const kept = new Set(files.map((f) => key(f.path)));
  for (const r of rows) {
    if (!r.count && kept.has(key(slashed(r.path)))) r.undo = true;
    else delete r.undo;
  }
}

/** Whether two states hold the same: the same bytes, the same link, nothing on both sides. */
async function same(dir: string, a: State, b: State): Promise<boolean> {
  if (!a || !b) return a === b;
  if ('link' in a || 'link' in b) return 'link' in a && 'link' in b && a.link === b.link;
  return a.size === b.size && !!a.copy && !!b.copy && (await fsp.readFile(bytesOf(dir, a))).equals(await fsp.readFile(bytesOf(dir, b)));
}

/** The changed lines between a file's two states, or a sentence. */
async function compare(dir: string, c: Change): Promise<FileChange> {
  if (c.from === undefined || c.to === undefined) return noComparison(c.why ?? 'unreadable');
  const sides = [c.from, c.to];
  const [was, is] = sides.map((s) => (s && 'link' in s ? s.link : undefined));
  if (was !== undefined || is !== undefined)
    return { note: L(`${[was !== undefined && `開始時是指向 ${was} 的連結`, is !== undefined && `現在是指向 ${is} 的連結`].filter(Boolean).join('，')}。`, `${[was !== undefined && `At the start a link to ${was}`, is !== undefined && `now a link to ${is}`].filter(Boolean).join(', ')}.`) };
  if (sides.some((s) => s && !('copy' in s && s.copy))) return noComparison(c.why ?? 'big');
  if (await same(dir, c.from, c.to)) return { note: c.status === 'deleted' ? L(`${ONLY_CASE()}。`, `${ONLY_CASE()}.`) : L('內容和開始時相同，只有寫入時間變了。', 'Its content is the same as at the start: only the time it was written changed.') };
  const [a, b] = sides.map((s) => (s ? `bytes/${(s as { copy: string }).copy}` : '/dev/null'));
  return fileChange(await run(dir, ['-c', `core.bigFileThreshold=${MAX_TEXT}`, 'diff', '--no-index', '-U3', '--no-color', '--no-ext-diff', '--no-textconv', '--ignore-cr-at-eol', '--', a, b], { encoding: 'latin1', ok: [0, 1] }));
}

/** Whether a path still holds what was recorded: at a look the same size and time, else the same bytes. */
async function holds(dir: string, abs: string, s: State): Promise<boolean> {
  const st = await fsp.lstat(abs).catch(() => undefined);
  if (!st || st.isDirectory() || !s) return !s && (!st || st.isDirectory());
  if ('link' in s) return st.isSymbolicLink() && (await fsp.readlink(abs)) === s.link;
  if (!st.isFile() || st.size !== s.size) return false;
  return st.mtimeMs === s.mtime || (!!s.copy && (await fsp.readFile(abs)).equals(await fsp.readFile(bytesOf(dir, s))));
}

/**
 * One file's changes in a workflow that is over: from its start to its end (`later`: the file in `cwd` was changed again
 * since, other than by 還原). Undefined: it changed nothing there.
 */
export function savedChange(dir: string, cwd: string, p: string): Promise<FileChange | undefined> {
  return inTurn(dir, async () => {
    const end = await readJson<End>(dir, 'end.json');
    const c = end && lookup(end.changes.map((x): [string, Change] => [x.path, x]))(slashed(p));
    if (!c) return undefined;
    const now = end.cwd !== cwd ? undefined : c.done ? c.from : c.to;
    const later = now !== undefined && !(await holds(dir, path.join(cwd, c.path), now));
    return { ...(await compare(dir, c)), ...(later ? { later } : {}) };
  });
}

/** One file's changes in a workflow that still runs: from its start to now. */
export function liveChange(dir: string, cwd: string, base: Snapshot, p: string): Promise<FileChange> {
  return inTurn(dir, async () => {
    const start = await readJson<Start>(dir, 'start.json');
    if (!start) return noComparison('unsure');
    if (sha(gitStamp(cwd)) !== start.stamp) return { none: true, note: CONFIG_CHANGED() };
    const [c] = await before(dir, cwd, start, base, [{ path: slashed(p), status: 'modified' }]);
    const { kept } = await keepFiles(dir, cwd, [c.path], { bytes: MAX_KEPT, files: 1 });
    c.to = kept[c.path];
    try {
      return await compare(dir, c);
    } finally {
      // Made for this look only.
      const mine = [c.to, lookup(Object.entries(start.kept))(c.path) === undefined ? c.from : undefined];
      for (const s of mine) if (s && 'copy' in s && s.copy) await fsp.rm(bytesOf(dir, s), { force: true });
    }
  });
}

/** A workflow that can no longer go on (a later message followed it): the rest of its start is dropped. */
export function forgetStart(dir: string): Promise<void> {
  return inTurn(dir, async () => {
    if (!fs.existsSync(path.join(dir, 'start.json'))) return;
    await Promise.all(['start.json', 'start.index'].map((f) => fsp.rm(path.join(dir, f), { force: true })));
    await trim(dir);
  });
}

// ---------- 還原: back to how the files were when the workflow started ----------

const GONE = () => new Error(L('沒有留下可以還原的內容', 'Nothing was kept that could be brought back'));

/** Whether a path, with "/", stays inside the folder it is counted from. (On Windows "\\" separates folders too, and ":" ends a drive.) */
export const isWithin = (p: string) => !path.isAbsolute(p) && !(process.platform === 'win32' && p.includes(':')) && !p.split(process.platform === 'win32' ? /[\\/]/ : '/').some((x) => !x || x === '.' || x === '..');

/**
 * The folders above a path, from the working folder down, have to be real ones: a link could lead out of it. `made`:
 * the missing ones are made, and named there.
 */
export async function reach(cwd: string, p: string, made?: Set<string>): Promise<void> {
  if (!isWithin(p)) throw new Error(L('不在工作資料夾裡', 'It is not inside the working folder'));
  for (const d of above(p)) {
    const abs = path.join(cwd, d);
    const st = await fsp.lstat(abs).catch(() => undefined);
    if (st?.isSymbolicLink()) throw new Error(L(`${d} 現在是一個連結`, `${d} is a link now`));
    if (st?.isDirectory()) continue;
    if (!made) return;
    if (st) throw new Error(L(`${d} 現在是一個檔案`, `${d} is a file now`));
    await fsp.mkdir(abs).catch((e) => {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    });
    made.add(d);
  }
}

/** Renames over what is there. On Windows a scanner may hold a file just written for a moment. */
export async function renameOver(from: string, to: string): Promise<void> {
  for (let i = 1; ; i++) {
    try {
      return await fsp.rename(from, to);
    } catch (e) {
      if (process.platform !== 'win32' || i > 5 || !['EPERM', 'EACCES', 'EBUSY'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
      await new Promise((r) => setTimeout(r, 40 * i));
    }
  }
}

/** Puts one path into a state. A file is written beside it and renamed over it: whole or not at all, never through a link. */
async function put(dir: string, cwd: string, p: string, to: State, made: Set<string>): Promise<void> {
  const abs = path.join(cwd, p);
  await reach(cwd, p, to ? made : undefined);
  const st = await fsp.lstat(abs).catch(() => undefined);
  if (st?.isDirectory()) {
    if (to) throw new Error(L('那裡現在是一個資料夾', 'There is a folder there now'));
    return;
  }
  if (!to) return st && fsp.unlink(abs);
  const next = path.join(path.dirname(abs), `.aivenue-${newName()}`);
  try {
    if ('link' in to) await fsp.symlink(to.link, next);
    else {
      await fsp.writeFile(next, await fsp.readFile(bytesOf(dir, to)), { flag: 'wx' });
      if (process.platform !== 'win32') {
        // As it was; of a file git had, only whether it can be run is known: the rest stays as the file has it now.
        const mode = (st?.isFile() ? st : await fsp.stat(next)).mode;
        await fsp.chmod(next, (to.mode ?? (to.exec ? mode | ((mode & 0o444) >> 2) : mode & ~0o111)) & 0o777);
      }
    }
    await renameOver(next, abs);
  } catch (e) {
    await fsp.rm(next, { force: true }).catch(() => undefined);
    throw e;
  }
}

/**
 * Puts paths into these states: what is to go goes first (a file may stand where a folder was, or the other way round),
 * then the folders of `dirs` that are empty now; `lost` folders are made again. Returns the folders made and removed,
 * and the paths it could not do.
 */
async function bring(dir: string, cwd: string, items: { path: string; to: State }[], dirs: string[], lost: string[]): Promise<{ made: string[]; gone: string[]; failed: RestoreResult['cannot'] }> {
  const failed: RestoreResult['cannot'] = [];
  const made = new Set<string>();
  const why = (e: NodeJS.ErrnoException) => (['EPERM', 'EACCES', 'EBUSY'].includes(e.code ?? '') ? L('正被別的程式開著，或沒有權限改', 'another program has it open, or it may not be changed') : e.message);
  const one = (x: { path: string; to: State }) => put(dir, cwd, x.path, x.to, made).catch((e) => void failed.push({ path: x.path, why: why(e as NodeJS.ErrnoException) }));
  await each(items.filter((x) => !x.to), one);
  const gone: string[] = [];
  for (const d of [...dirs].sort((a, b) => b.length - a.length)) {
    // (Only an empty folder goes; Windows would take a link to one for it.)
    if ((await fsp.lstat(path.join(cwd, d)).catch(() => undefined))?.isDirectory()) await reach(cwd, d).then(() => fsp.rmdir(path.join(cwd, d))).then(() => gone.push(d), () => undefined);
  }
  await each(items.filter((x) => x.to), one);
  for (const d of lost) await reach(cwd, `${d}/x`, made).catch(() => undefined);
  return { made: [...made], gone, failed };
}

/** What 還原 would do for a row, or for the whole list. `back`: files somebody had already put back. */
async function look(dir: string, cwd: string, end: End, row?: RestoreRow, rows: RestoreRow[] = []): Promise<{ todo: Change[]; back: Change[]; later: string[]; cannot: RestoreResult['cannot'] }> {
  const todo: Change[] = [];
  const back: Change[] = [];
  const later: string[] = [];
  const cannot: RestoreResult['cannot'] = [];
  const has = row ? inRow(row, rows) : () => true;
  await each(end.changes.filter((c) => !c.done && !(c.same && c.status !== 'deleted') && has(c)), async (c) => {
    const no = (why: string) => void cannot.push({ path: c.path, why });
    if (c.same) return no(ONLY_CASE());
    if (c.from === undefined) return no(whyText(c.why ?? 'unsure'));
    if (c.inexact) return no(L('拿不回和開始時一模一樣的內容', 'It cannot be brought back exactly as it was'));
    try {
      await reach(cwd, c.path);
    } catch (e) {
      return no((e as Error).message);
    }
    const abs = path.join(cwd, c.path);
    if (await holds(dir, abs, c.from)) return void back.push(c);
    if (c.to === undefined || !(await holds(dir, abs, c.to))) later.push(c.path);
    todo.push(c);
  });
  const byPath = (a: string, b: string) => a.localeCompare(b);
  return { todo, back, later: later.sort(byPath), cannot: cannot.sort((a, b) => byPath(a.path, b.path)) };
}

/** The end recorded for this folder (an isolated copy's is not the project's). */
async function endOf(dir: string, cwd: string): Promise<End> {
  const end = await readJson<End>(dir, 'end.json');
  if (end?.cwd !== cwd) throw GONE();
  if (!fs.existsSync(cwd)) throw new Error(L('工作資料夾已經不在了', 'The working folder is no longer there'));
  return end;
}

/** `rows`: the list the row is from. */
export function planRestore(dir: string, cwd: string, row?: RestoreRow, rows?: RestoreRow[]): Promise<RestorePlan> {
  return inTurn(dir, async () => {
    const { todo, later, cannot } = await look(dir, cwd, await endOf(dir, cwd), row, rows);
    const goes = await dropped(dir, cwd, todo);
    return { files: todo.length, later, cannot, ...(goes.length ? { goes } : {}) };
  });
}

/** Of these files, those brought back before and changed again since: of one file only the last content taken away stays kept. */
async function dropped(dir: string, cwd: string, todo: Change[]): Promise<string[]> {
  const now = new Set(todo.map((c) => c.path));
  const goes: string[] = [];
  for (const f of (await readJson<Undo>(dir, 'undo.json'))?.files ?? []) if (now.has(f.path) && !(await holds(dir, path.join(cwd, f.path), f.was))) goes.push(f.path);
  return goes;
}

/**
 * Brings files back to how they were when the workflow started. Files changed again since then, or of which an earlier
 * one still keeps something that would go now (dropped), and not named in `anyway` stop it before it does anything. What is there now is kept first, all of it; then `ready` is called, and
 * only then a file is touched. `rows`: the list, marked with what was done.
 */
export function restore(dir: string, cwd: string, rows: OutputFile[], o: { row?: RestoreRow; anyway?: string[]; ready: (files: number) => void }): Promise<RestoreResult> {
  return inTurn(dir, async () => {
    const end = await endOf(dir, cwd);
    const { todo, back, later, cannot } = await look(dir, cwd, end, o.row, rows);
    const known = new Set(o.anyway);
    const asked = [...new Set([...later, ...(await dropped(dir, cwd, todo))])];
    if (asked.some((p) => !known.has(p))) return { files: 0, later: asked, cannot };
    const { kept, left } = await keepFiles(dir, cwd, todo.map((c) => c.path), { bytes: MAX_KEPT, files: MAX_FILES });
    const items = todo.filter((c) => {
      if (left[c.path]) cannot.push({ path: c.path, why: left[c.path] === 'big' ? L('太大或太多，沒辦法先留一份，所以沒有動', 'Too big or too many to keep a copy first, so it was left alone') : L('讀不到現在的內容，沒辦法先留一份，所以沒有動', 'What is there now could not be read to keep a copy first, so it was left alone') });
      return !left[c.path];
    });
    for (const c of back) c.done = true;
    if (!items.length) {
      await writeJson(dir, 'end.json', end);
      markRows(rows, end.changes);
      return { files: 0, cannot };
    }
    // (What an earlier one of this list took away stays kept with it: 「取消還原」 is for all of them.)
    const before = await readJson<Undo>(dir, 'undo.json');
    const earlier = before?.cwd === cwd ? before : undefined;
    const again = new Set(items.map((c) => c.path));
    const undo: Undo = { cwd, files: [...(earlier?.files.filter((f) => !again.has(f.path)) ?? []), ...items.map((c) => ({ path: c.path, was: kept[c.path], now: c.from! }))], dirs: earlier?.dirs ?? [], lost: earlier?.lost ?? [] };
    await writeJson(dir, 'undo.json', undo);
    o.ready(undo.files.length);
    // One row takes only the folders of its own files with it.
    const own = o.row && new Set(items.flatMap((c) => above(c.path)));
    const { made, gone, failed } = await bring(dir, cwd, items.map((c) => ({ path: c.path, to: c.from! })), own ? end.dirs.filter((d) => own.has(d)) : end.dirs, own ? [] : end.lost);
    const not = new Set(failed.map((f) => f.path));
    for (const c of items) if (!not.has(c.path)) c.done = true;
    // (One that could not be brought back keeps what an earlier one had taken from it.)
    const taken = [...undo.files.filter((f) => !not.has(f.path)), ...(earlier?.files.filter((f) => not.has(f.path)) ?? [])];
    await writeJson(dir, 'undo.json', { ...undo, files: taken, dirs: [...undo.dirs, ...made], lost: [...undo.lost, ...gone] });
    await writeJson(dir, 'end.json', end);
    markRows(rows, end.changes);
    markUndo(rows, taken);
    await trim(dir);
    return { files: items.length - failed.length, undo: taken.length, cannot: [...cannot, ...failed] };
  });
}

/**
 * Puts back what the last 還原 changed. A file changed again since is left alone and named; what it held before stays
 * kept, and 取消還原 stays there for it.
 */
export function undoRestore(dir: string, cwd: string, rows: OutputFile[]): Promise<RestoreResult> {
  return inTurn(dir, async () => {
    const [undo, end] = await Promise.all([readJson<Undo>(dir, 'undo.json'), endOf(dir, cwd)]);
    if (undo?.cwd !== cwd) throw GONE();
    const cannot: RestoreResult['cannot'] = [];
    const items: { path: string; to: State }[] = [];
    const back = new Set<string>();
    await each(undo.files, async (f) => {
      const abs = path.join(cwd, f.path);
      if (await holds(dir, abs, f.was)) back.add(f.path);
      else if (await holds(dir, abs, f.now)) items.push({ path: f.path, to: f.was });
      else cannot.push({ path: f.path, why: L('還原後又改過，所以沒有動', 'It was changed again since, so it was left alone') });
    });
    const { failed } = await bring(dir, cwd, items, undo.dirs, undo.lost);
    const not = new Set(failed.map((f) => f.path));
    for (const x of items) if (!not.has(x.path)) back.add(x.path);
    for (const c of end.changes) if (back.has(c.path)) c.done = false;
    await writeJson(dir, 'end.json', end);
    const files = undo.files.filter((f) => !back.has(f.path));
    if (files.length) await writeJson(dir, 'undo.json', { ...undo, files });
    else await fsp.rm(path.join(dir, 'undo.json'), { force: true });
    markRows(rows, end.changes);
    markUndo(rows, files);
    await trim(dir);
    return { files: items.length - failed.length, undo: files.length, cannot: [...cannot, ...failed].sort((a, b) => a.path.localeCompare(b.path)) };
  });
}

/**
 * Another message of this folder had files brought back: one of this message counts as brought back only while it holds
 * what this message began with. Says whether a mark on `rows` changed.
 */
export function recheck(dir: string, cwd: string, rows: OutputFile[]): Promise<boolean> {
  return inTurn(dir, async () => {
    const end = await readJson<End>(dir, 'end.json');
    if (end?.cwd !== cwd) return false;
    let other = false;
    await each(end.changes.filter((c) => c.done && c.from !== undefined), async (c) => {
      if (await holds(dir, path.join(cwd, c.path), c.from!)) return;
      delete c.done;
      other = true;
    });
    if (!other) return false;
    await writeJson(dir, 'end.json', end);
    markRows(rows, end.changes);
    return true;
  });
}

/**
 * An isolated copy is about to be applied: keeps the project's files it will change as they are before (`files`: their
 * paths in `cwd`); `kept` are those it could. `after` keeps them as they are after it: from then on that is what the
 * message changed, and 還原 brings the project back to how it was before the copy was applied.
 */
export async function aroundApply(dir: string, cwd: string, files: string[]): Promise<{ kept: string[]; after: (rows: OutputFile[]) => Promise<void> }> {
  const was = await inTurn(dir, () => keepFiles(dir, cwd, files, { bytes: MAX_KEPT, files: MAX_FILES }));
  const dirs = [...new Set(files.flatMap(above))].filter((d) => !fs.statSync(path.join(cwd, d), { throwIfNoEntry: false })?.isDirectory());
  const after = (rows: OutputFile[]) =>
    inTurn(dir, async () => {
      const is = await keepFiles(dir, cwd, files, { bytes: MAX_KEPT, files: MAX_FILES });
      const changes: Change[] = [];
      for (const p of files) {
        const c: Change = { path: p, from: was.kept[p], to: is.kept[p], why: was.left[p] ?? is.left[p], status: was.kept[p] === null ? 'added' : is.kept[p] === null ? 'deleted' : 'modified' };
        if (c.from === undefined || c.to === undefined || !(await same(dir, c.from, c.to))) changes.push(c);
      }
      await writeJson(dir, 'end.json', { cwd, changes, dirs, lost: [] });
      await Promise.all(['start.json', 'start.index', 'undo.json'].map((f) => fsp.rm(path.join(dir, f), { force: true })));
      markRows(rows, changes);
      await trim(dir);
    });
  return { kept: files.filter((p) => !was.left[p]), after };
}
