import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ChangedFile, FileChange } from './types';
import { L } from './i18n';
import { decodeShellOutput } from './proc';
import { assertIntact, noFilters, safeGit, type Worktree } from './worktree';

/*
 * What a workflow changed, line by line. Everything here only looks at the user's repository: git works on a copy of
 * its index in the run's own folder, runs no filter program, and no object, reference or index of the user's is written.
 */

const fsp = fs.promises;

/** Above this a file's lines are not compared (git calls it binary): a big one would hold up the page, not help it. */
const MAX_TEXT = 5 * 1024 * 1024;
/** How much of one file's changes is shown. */
const MAX_LINES = 2000;
const MAX_LINE = 1000;

/** Git in a folder, its output as it is; an error says what git said. \`env\`: on top of what every call gets. */
async function run(cwd: string, args: string[], o: { env?: Record<string, string>; input?: string; encoding?: BufferEncoding; ok?: number[] } = {}): Promise<string> {
  // A blob a partial clone lacks is not fetched from the network just to look (git before 2.44 ignores this).
  const r = await safeGit(cwd, args, { input: o.input, encoding: o.encoding, env: { GIT_NO_LAZY_FETCH: '1', ...o.env } });
  if (r.error) throw new Error(r.error);
  if (!(o.ok ?? [0]).includes(r.code ?? -1)) throw new Error((r.stderr || r.stdout).trim().split('\n').slice(-3).join(' / ') || L('git 沒有完成', 'git did not finish'));
  return r.stdout;
}

const zlist = (s: string) => s.split('\0').filter(Boolean);

/** What is done in one run's folder goes one after the other: two windows looking share its files. */
const turns = new Map<string, Promise<unknown>>();
function inTurn<T>(dir: string, fn: () => Promise<T>): Promise<T> {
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
  return { diff, ...(note ? { note } : {}) };
}

// ---------- an isolated copy: what 「套用」 would bring into the project ----------

/** Not the file really called `nul` that a shell on Windows leaves behind: git cannot read it there, and stops. */
const NO_NUL = process.platform === 'win32' ? [':(exclude,icase,glob)**/nul'] : [];

type Copy = Pick<Worktree, 'path' | 'baseCommit' | 'repo'>;

/** Where git keeps its index and new objects while it looks at the copy: in the run's folder (`dir`). */
const ownFiles = (dir: string) => ({ GIT_INDEX_FILE: path.join(dir, 'copy.index'), GIT_OBJECT_DIRECTORY: path.join(dir, 'copy-objects') });

/** `git diff` of the copy as it is now against its starting point. `plain`: noFilters' switches. */
const diffCopy = (wt: Copy, dir: string, plain: string[], args: string[], files: string[] = [], encoding?: BufferEncoding) =>
  run(wt.path, [...plain, '-c', `core.bigFileThreshold=${MAX_TEXT}`, 'diff', '-M', '--no-color', '--no-ext-diff', '--no-textconv', ...args, wt.baseCommit, '--', ...files.map((f) => `:(top,literal)${f}`)], { env: ownFiles(dir), encoding });

/** The files that differ in an isolated copy, and how many lines each way. `dir`: the run's folder for this. */
export function copyChanges(wt: Copy, dir: string): Promise<ChangedFile[]> {
  return inTurn(dir, async () => {
    if (!fs.existsSync(wt.path)) throw new Error(L('隔離副本的資料夾已經不在了：', "The isolated copy's folder is no longer there: ") + wt.path);
    assertIntact(wt);
    const own = ownFiles(dir);
    const [plain, objects] = await Promise.all([noFilters(wt.path), run(wt.path, ['rev-parse', '--git-path', 'objects']), copyIndex(wt.path, own.GIT_INDEX_FILE)]);
    await fsp.mkdir(path.join(own.GIT_OBJECT_DIRECTORY, 'info'), { recursive: true });
    await fsp.writeFile(path.join(own.GIT_OBJECT_DIRECTORY, 'info', 'alternates'), `${path.resolve(wt.path, objects.trim())}\n`);
    // Files the copy got since are new to its index: named there without their content (-N), nothing is stored to look.
    await run(wt.path, [...plain, 'add', '-N', '--', '.', ...NO_NUL], { env: own });
    // Counted without the line ends; listed with them, or newer versions of git leave out a file that changed only those.
    const [list, lines] = await Promise.all([diffCopy(wt, dir, plain, ['--raw', '-z']), diffCopy(wt, dir, plain, ['--numstat', '-z', '--ignore-cr-at-eol'])]);
    return parseChanges(list + lines);
  });
}

/** The changed lines of one of these files (listed by copyChanges, which made the index this reads). */
export function copyFileChange(wt: Copy, dir: string, file: { path: string; from?: string }): Promise<FileChange> {
  return inTurn(dir, async () => {
    assertIntact(wt);
    return fileChange(await diffCopy(wt, dir, await noFilters(wt.path), ['-U3', '--ignore-cr-at-eol'], [...(file.from ? [file.from] : []), file.path], 'latin1'));
  });
}
