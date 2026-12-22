import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { each, inTurn, reach, renameOver } from './changes';
import { L } from './i18n';
import { changedSubmodules, extraFiles, git, leftNote, moveAway, named, readyToStore, removeWorktree, safeGit, stageAll, type Worktree } from './worktree';

const fsp = fs.promises;
/** Whether both files hold the same. */
const alike = async (a: string, b: string) => (await fsp.stat(a)).size === (await fsp.stat(b)).size && (await fsp.readFile(a)).equals(await fsp.readFile(b));
const NONE = '000000';
const SUBMODULE = '160000';

/** A changed file of the copy: its modes in git before and now (NONE: not there), and the content it began with. */
interface Changed {
  path: string;
  was: string;
  is: string;
  blob: string;
}
/** What goes to a path of the project: the file made ready in the staging folder, or nothing. */
interface Step {
  path: string;
  ready?: string;
}

const lstat = (p: string) => fsp.lstat(p).catch(() => undefined);
/** (Windows and macOS do not tell upper case from lower case.) */
const key = process.platform === 'linux' ? (p: string) => p : (p: string) => p.toLowerCase();

/** The one way this text ends its lines, if it has only one. */
const lineEnd = (b: Buffer): '\n' | '\r\n' | undefined => {
  const s = b.toString('latin1');
  if (s.includes('\0')) return undefined;
  const lf = s.split('\n').length - 1;
  const crlf = s.split('\r\n').length - 1;
  return !lf ? undefined : crlf === lf ? '\r\n' : crlf ? undefined : '\n';
};
/** A text with the line ends of another, to compare and merge the two; the same when either has no one way of its own. */
const asLike = (b: Buffer, like: Buffer): Buffer => {
  const [from, to] = [lineEnd(b), lineEnd(like)];
  return from && to && from !== to ? Buffer.from(b.toString('latin1').replaceAll(from, to), 'latin1') : b;
};

/**
 * Brings what the agents changed into the user's project, as uncommitted changes: every file as it is in the copy, byte
 * for byte, or none of them. A file the user changed too meanwhile is merged; where the same lines changed, nothing is
 * applied and the files are named. Git's index is left alone, and everything is made ready beside the project's files
 * first: one that cannot be replaced (another program has it open) has all the others put back.
 *
 * `done` is called the moment the changes are there, before the copy goes: what became of the copy is to be on record by
 * then. `left`: where files go that stay out of the project.
 */
export async function applyWorktree(wt: Worktree, done?: (note: string) => void | Promise<void>, left = `${wt.path}-files`): Promise<string> {
  const eol = await readyToStore(wt);
  const opened = await stageAll(wt, eol, left);
  const raw = await git(wt.path, [...eol, 'diff', '--cached', '--raw', '-z', '--no-abbrev', '--no-renames', '--no-ext-diff', wt.baseCommit]);
  const all = [...raw.matchAll(/:(\d+) (\d+) (\w+) \w+ \w\0([^\0]*)(?:\0|$)/g)].map(([, was, is, blob, p]): Changed => ({ path: p, was, is, blob }));
  // (Which commit a submodule is at is for the user's own submodule to follow, and its empty folder no loss.)
  const files = all.filter((c) => c.was !== SUBMODULE && c.is !== SUBMODULE);
  const [submodules, extra] = [await changedSubmodules(wt), await extraFiles(wt)];
  const kept: string[] = [];
  // (One copy at a time in a project.)
  const steps = await inTurn(wt.repo, async () => {
    const stage = path.join(wt.repo, `.aivenue-${randomBytes(6).toString('hex')}`);
    await fsp.mkdir(stage);
    try {
      const steps = await prepare(wt, eol, files, stage);
      // What .gitignore leaves out never goes over a file of the user's: the copy began without it (an .env, a database).
      for (const p of extra) {
        const mine = await lstat(path.join(wt.repo, p));
        if (!mine) steps.push({ path: p, ready: await stageFile(path.join(wt.path, p), stage) });
        else if (!mine.isFile() || !(await alike(path.join(wt.repo, p), path.join(wt.path, p)))) kept.push(p);
      }
      await swap(wt.repo, steps, stage);
      return steps;
    } finally {
      await fsp.rm(stage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
    }
  });
  await moveAway(wt, [...kept, ...submodules], left);
  const brought = extra.filter((p) => !kept.includes(p));
  const top = path.relative(wt.path, wt.cwd).split(path.sep).filter(Boolean).join('/');
  const outside = top ? steps.map((s) => s.path).filter((p) => !p.startsWith(`${top}/`)) : [];
  // The changes are in the user's project now; a copy that can't be removed yet must not make this look failed.
  const note = !steps.length && !kept.length && !submodules.length && !opened.length
    ? L('沒有需要套用的變更', 'Nothing to apply')
    : [
        L('已套用到你的專案（尚未 commit，可在 git 中檢視差異）', 'Applied to your project (uncommitted; review the diff in git)'),
        brought.length && L(`被 .gitignore 排除、git 看不到的 ${brought.length} 個檔案也帶過來了：${named(brought)}`, `${brought.length} file(s) that .gitignore leaves out, which git does not show, came along: ${named(brought)}`),
        outside.length && L(`工作資料夾外面的 ${outside.length} 個檔案也改了，不在這份清單裡，要拿掉時請用 git：${named(outside)}`, `${outside.length} file(s) outside the working folder changed too; they are not in this list, so take them back with git: ${named(outside)}`),
        kept.length && L(`你的專案已經有同名的檔案，被 .gitignore 排除，所以沒有蓋掉：${named(kept)}`, `Your project has files of these names that .gitignore leaves out, so they were not replaced: ${named(kept)}`),
        ...leftNote(submodules, opened),
        (kept.length || submodules.length || opened.length) && L(`agent 的那一份放在 ${left}，刪除這段對話時一起刪除`, `What the agents had there is in ${left} until this chat is deleted`),
      ]
        .filter(Boolean)
        .join(L('。', '. '));
  await done?.(note);
  await removeWorktree(wt).catch(() => undefined);
  return note;
}

/** Looks at every changed file, and makes ready in `stage` what is to stand in the project. Changes nothing there. */
async function prepare(wt: Worktree, eol: string[], files: Changed[], stage: string): Promise<Step[]> {
  const steps: Step[] = [];
  const clash: string[] = [];
  // The project's files as git would store them now: the same as at the start of the copy, the user has not touched them.
  // (Git reads these names line by line, and one in quotes as quoted.)
  const known = (await Promise.all(files.map(async (c) => (c.was !== NONE && !/^"|\n/.test(c.path) && (await lstat(path.join(wt.repo, c.path)))?.isFile() ? c.path : '')))).filter(Boolean);
  const ids = known.length ? (await git(wt.repo, [...eol, 'hash-object', '--stdin-paths'], { input: `${known.join('\n')}\n` })).split('\n') : [];
  const now = new Map(known.map((p, i) => [p, ids[i]]));
  // (Renamed in upper or lower case only: what stands there under the new name is the old one, which goes.)
  const goes = new Set(files.filter((c) => c.is === NONE).map((c) => key(c.path)));
  await each(files, async (c) => {
    const [to, from] = [path.join(wt.repo, c.path), path.join(wt.path, c.path)];
    const [mine, theirs] = [await lstat(to), c.is === NONE ? undefined : await lstat(from)];
    let old: Buffer | undefined;
    const began = async () => {
      if (old) return old;
      const r = await safeGit(wt.path, [...eol, 'cat-file', '--filters', `${wt.baseCommit}:${c.path}`], { encoding: 'latin1' });
      if (r.error || r.code !== 0) throw new Error(r.error ?? `git cat-file: ${r.stderr.trim()}`);
      return (old = Buffer.from(r.stdout, 'latin1'));
    };
    // (A file stored with this computer's line ends has another number than git would give it now: then by its text.)
    const untouched = async () => {
      if (!mine || now.get(c.path) === c.blob) return !!mine;
      if (mine.isSymbolicLink()) return (await fsp.readlink(to)) === (await began()).toString();
      if (!mine.isFile()) return false;
      const ours = await fsp.readFile(to);
      return asLike(await began(), ours).equals(ours);
    };
    if (!theirs) {
      if (mine && !mine.isDirectory()) (await untouched()) ? steps.push({ path: c.path }) : clash.push(c.path);
      return;
    }
    const place = async () => void steps.push({ path: c.path, ready: await stageFile(from, stage, mine, c) });
    if (c.was === NONE) {
      // (A folder the agents replaced by a file: its own files go first, see swap.)
      if (!mine || mine.isDirectory() || goes.has(key(c.path))) return place();
      if (!mine.isFile() || !theirs.isFile() || !asLike(await fsp.readFile(from), await fsp.readFile(to)).equals(await fsp.readFile(to))) clash.push(c.path);
      return;
    }
    if (!mine) return void clash.push(c.path);
    if (await untouched()) return place();
    if (!mine.isFile() || !theirs.isFile()) return void clash.push(c.path);
    // Changed on both sides.
    const ours = await fsp.readFile(to);
    const [was, is] = [asLike(await began(), ours), asLike(await fsp.readFile(from), ours)];
    if (is.equals(ours)) return;
    const [a, b, d] = await Promise.all([ours, was, is].map(async (bytes) => {
      const f = path.join(stage, randomBytes(8).toString('hex'));
      await fsp.writeFile(f, bytes);
      return f;
    }));
    const merged = (await safeGit(stage, ['merge-file', '-q', a, b, d])).code === 0 ? a : undefined;
    if (!merged) return void clash.push(c.path);
    if (process.platform !== 'win32') await fsp.chmod(merged, modeOf(mine, theirs, c));
    steps.push({ path: c.path, ready: merged });
  });
  if (clash.length)
    throw new Error(L(`這段時間你也改了同樣的地方，所以沒有套用，專案裡的檔案都沒有動：${named(clash.sort())}。可以按「保留為 git 分支」，再自己合併。`, `You changed the same places meanwhile, so nothing was applied and no file of your project was touched: ${named(clash.sort())}. You can press "Keep as a git branch" and merge it yourself.`));
  return steps;
}

/** The permissions of the user's file, with what the agents changed about running it; a new file's own. */
const modeOf = (mine: fs.Stats | undefined, theirs: fs.Stats, c?: Changed) => (mine?.isFile() && (!c || c.was === c.is) ? mine.mode : theirs.mode) & 0o777;

/** The file of the copy, ready to be renamed into the project. */
async function stageFile(from: string, stage: string, mine?: fs.Stats, c?: Changed): Promise<string> {
  const to = path.join(stage, randomBytes(8).toString('hex'));
  const st = await fsp.lstat(from);
  if (st.isSymbolicLink()) await fsp.symlink(await fsp.readlink(from), to);
  else {
    await fsp.copyFile(from, to, fs.constants.COPYFILE_FICLONE);
    if (process.platform !== 'win32') await fsp.chmod(to, modeOf(mine, st, c));
    // (New from now on for tools that go by the time, whatever they built meanwhile.)
    await fsp.utimes(to, new Date(), new Date());
  }
  return to;
}

/** Puts it all into the project, or puts back what it had done. What stands there is kept in `stage` until the end. */
async function swap(repo: string, steps: Step[], stage: string): Promise<void> {
  const undo: (() => Promise<unknown>)[] = [];
  let at = '';
  /** Another name for the file, so that its own can be taken: it is whole at every moment, the old one or the new one. */
  const keep = async (abs: string) => {
    const aside = path.join(stage, randomBytes(8).toString('hex'));
    if ((await fsp.lstat(abs)).isSymbolicLink()) await fsp.symlink(await fsp.readlink(abs), aside);
    else await fsp.link(abs, aside).catch(() => fsp.copyFile(abs, aside));
    undo.push(() => renameOver(aside, abs));
  };
  try {
    for (const { path: p } of steps.filter((s) => !s.ready)) {
      const abs = path.join(repo, (at = p));
      await reach(repo, p);
      await keep(abs);
      await fsp.unlink(abs);
      // The folders it leaves empty go with it, as with git.
      for (let d = path.dirname(abs); d !== repo && !(await fsp.readdir(d)).length; d = path.dirname(d)) {
        const dir = d;
        await fsp.rmdir(dir);
        undo.push(() => fsp.mkdir(dir));
      }
    }
    for (const { path: p, ready } of steps.filter((s) => s.ready)) {
      const abs = path.join(repo, (at = p));
      const made = new Set<string>();
      undo.push(async () => {
        for (const d of [...made].reverse()) await fsp.rmdir(path.join(repo, d));
      });
      await reach(repo, p, made);
      if (await lstat(abs)) await keep(abs);
      else undo.push(() => fsp.unlink(abs));
      await renameOver(ready!, abs);
    }
  } catch (e) {
    for (const back of undo.reverse()) await back().catch(() => undefined);
    const held = ['EPERM', 'EACCES', 'EBUSY'].includes((e as NodeJS.ErrnoException).code ?? '');
    throw new Error(
      held
        ? L(`${at} 正被別的程式開著，或沒有權限改，所以沒有套用，專案裡的檔案都和原來一樣。關閉那個程式，再按一次「套用」。`, `Another program has ${at} open, or it may not be changed, so nothing was applied: every file of your project is as it was. Close that program, then press "Apply" again.`)
        : L(`${at} 換不過去，所以沒有套用，專案裡的檔案都和原來一樣：${(e as Error).message}`, `${at} could not be put in place, so nothing was applied: every file of your project is as it was. ${(e as Error).message}`),
    );
  }
}
