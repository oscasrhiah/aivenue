import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { each, inTurn, isWithin, reach, renameOver } from './changes';
import { L } from './i18n';
import { STAGE } from './outputs';
import { copyAside, extraFiles, git, leftNote, named, readyToStore, removeWorktree, safeGit, stageAll, type Worktree } from './worktree';

const fsp = fs.promises;
const NONE = '000000';
const SUBMODULE = '160000';
/** From this size on a file is taken as a whole: compared and merged line by line, it would stand in memory several times. */
const BIG = 64 * 1024 * 1024;

/** A changed file of the copy: its modes in git before and now (NONE: not there), and the content it began with. */
interface Changed {
  path: string;
  was: string;
  is: string;
  blob: string;
}
/** What goes to a path of the project: the file made ready in the staging folder (its name there), or nothing. */
interface Step {
  path: string;
  ready?: string;
  /** What stood there when it was looked at. */
  mine?: fs.Stats;
}
/**
 * What is about to be done to the project. It stands in the staging folder before anything is touched: with it everything
 * can be put back, also by the next Aivenue when this one ends in the middle (leftStages).
 */
interface Plan {
  /** The isolated copy that is applied. */
  copy: string;
  /** `aside`: the name what stood there gets in the staging folder; `size`, `mtime`: of the new file; `locked`: what stood there was read-only (Windows). */
  steps: { path: string; ready?: string; aside?: string; size?: number; mtime?: number; locked?: boolean }[];
  /** The folders it has to make. */
  dirs: string[];
}

const lstat = (p: string) => fsp.lstat(p).catch(() => undefined);
const newName = () => randomBytes(8).toString('hex');
/** (Windows and macOS do not tell upper case from lower case.) */
const key = process.platform === 'linux' ? (p: string) => p : (p: string) => p.toLowerCase();
/** The folders above a path, the nearest first. */
const above = (p: string) => p.split('/').slice(0, -1).map((_, i, all) => all.slice(0, i + 1).join('/')).reverse();

/** Whether both files hold the same. */
async function alike(a: string, b: string): Promise<boolean> {
  if ((await fsp.stat(a)).size !== (await fsp.stat(b)).size) return false;
  const open: fs.promises.FileHandle[] = [];
  try {
    for (const f of [a, b]) open.push(await fsp.open(f));
    const part = [Buffer.alloc(1 << 20), Buffer.alloc(1 << 20)];
    for (;;) {
      const [m, n] = await Promise.all(open.map(async (h, i) => (await h.read(part[i], 0, part[i].length, null)).bytesRead));
      if (m !== n || !part[0].subarray(0, m).equals(part[1].subarray(0, n))) return false;
      if (!m) return true;
    }
  } finally {
    for (const h of open) await h.close();
  }
}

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

/** SQLite's files beside a database hold what is not in it yet: beside another database they overwrite it once it is opened. */
const databaseOf = (p: string) => /^(.+)-(?:wal|shm|journal)$/.exec(p)?.[1];

/**
 * Brings what the agents changed into the user's project, as uncommitted changes: every file as it is in the copy, byte
 * for byte, or none of them. A file the user changed too meanwhile is merged; where the same lines changed, nothing is
 * applied and the files are named. Git's index is left alone, and everything is made ready beside the project's files
 * first: one that cannot be replaced (another program has it open) has all the others put back.
 *
 * `first` is called right before the first file is touched, and says which files it keeps as they are now, for 還原: the
 * others are kept in `left`. `done` is called the moment the changes are there, before the copy
 * goes: what became of the copy is to be on record by then (`kept`: files of the agents that did not go over the user's
 * own). `left`: where files go that stay out of the project.
 */
export async function applyChanges(wt: Worktree, done?: (note: string, kept: string[]) => void | Promise<void>, left = `${wt.path}-files`, first?: () => Promise<Set<string> | undefined>): Promise<string> {
  const eol = await readyToStore(wt);
  const staged = await stageAll(wt, eol, left);
  const raw = await git(wt.path, [...eol, 'diff', '--cached', '--raw', '-z', '--no-abbrev', '--no-renames', '--no-ext-diff', wt.baseCommit]);
  const all = [...raw.matchAll(/:(\d+) (\d+) (\w+) \w+ \w\0([^\0]*)(?:\0|$)/g)].map(([, was, is, blob, p]): Changed => ({ path: p, was, is, blob }));
  // (Which commit a submodule is at is for the user's own submodule to follow, and its empty folder no loss.)
  const files = all.filter((c) => c.was !== SUBMODULE && c.is !== SUBMODULE);
  const { extra, caches } = await extraFiles(wt, staged.trees);
  // (One copy at a time in a project.)
  return inTurn(wt.repo, async () => {
    await leftStages(wt, left);
    const stage = path.join(wt.repo, `.aivenue-${randomBytes(6).toString('hex')}`);
    await fsp.mkdir(stage);
    try {
      // (Git, and whoever asks it for the project's files, does not see this folder.)
      await fsp.writeFile(path.join(stage, '.gitignore'), '*\n');
      await writePlan(stage, { copy: wt.path, steps: [], dirs: [] });
      const { steps, kept, beyond, links } = await prepare(wt, eol, files, stage);
      staged.links.push(...links);
      const brought = await prepareExtra(wt, extra, stage, steps, kept);
      steps.sort((a, b) => (a.path < b.path ? -1 : 1));
      kept.sort();
      // Everything that can fail comes before the project is touched. What stays out is kept beside…
      const gone = new Set(files.filter((c) => c.is === NONE).map((c) => c.path));
      const there = beyond.filter((p) => !gone.has(p));
      await copyAside(wt.path, [...kept, ...there, ...staged.submodules, ...staged.trees], left);
      // …and so is what stands outside the working folder: 還原 does not reach it, and git knows only what was committed.
      const top = path.relative(wt.path, wt.cwd).split(path.sep).filter(Boolean).join('/');
      const isOutside = (s: Step) => !!top && !s.path.startsWith(`${top}/`);
      const outside = steps.filter(isOutside);
      const was = path.join(left, 'project-before');
      await copyAside(wt.repo, outside.filter((s) => s.mine).map((s) => s.path), was);
      const tracked = new Set((await git(wt.repo, ['ls-files', '-z'])).split('\0'));
      // (Too big, or too many: 還原 could not bring these back.)
      const safe = first && (await first());
      const unkept = new Set(first ? steps.filter((s) => s.mine && !isOutside(s) && !safe?.has(s.path)).map((s) => s.path) : []);
      await copyAside(wt.repo, [...unkept], was);
      const lost = steps.filter((s) => !s.ready && !tracked.has(s.path) && !isOutside(s) && !unkept.has(s.path)).map((s) => s.path);
      // (What goes goes first: a file may take the place of a folder.)
      await swap(wt, stage, [...steps.filter((s) => !s.ready), ...steps.filter((s) => s.ready)], left);
      // The changes are in the user's project now; a copy that can't be removed yet must not make this look failed.
      const aside = [...kept, ...there, ...staged.submodules, ...staged.trees, ...staged.opened];
      const note = !steps.length && !aside.length && !beyond.length && !staged.links.length
        ? L('沒有需要套用的變更', 'Nothing to apply')
        : [
            steps.length ? L('已套用到你的專案（尚未 commit，可在 git 中檢視差異）', 'Applied to your project (uncommitted; review the diff in git)') : L('專案裡沒有檔案需要改', 'No file of your project had to be changed'),
            brought.length && L(`被 .gitignore 排除、git 看不到的 ${brought.length} 個檔案也帶過來了：${named(brought)}`, `${brought.length} file(s) that .gitignore leaves out, which git does not show, came along: ${named(brought)}`),
            lost.length && L(`你還沒加進 git 的檔案也刪除了：${named(lost)}。用「全部還原」拿得回來`, `Files of yours that are not in git were deleted too: ${named(lost)}. "Restore all" brings them back`),
            outside.length && L(`工作資料夾外面的 ${outside.length} 個檔案也改了，不在這份清單裡，「還原」不會動到：${named(outside.map((s) => s.path))}`, `${outside.length} file(s) outside the working folder changed too; they are not in this list, and restoring leaves them alone: ${named(outside.map((s) => s.path))}`),
            unkept.size && L(`有 ${unkept.size} 個檔案太大或太多，「還原」拿不回來：${named([...unkept])}`, `${unkept.size} file(s) are too big or too many for "Restore" to bring back: ${named([...unkept])}`),
            (unkept.size || outside.some((s) => s.mine)) && L(`它們原本的內容放在 ${was}，刪除這段對話時一起刪除`, `What they held before is in ${was} until this chat is deleted`),
            kept.length && L(`被 .gitignore 排除的這些檔案，你的專案在那裡已經有自己的，所以沒有蓋掉：${named(kept)}`, `Of the files .gitignore leaves out, your project has its own in the place of these, so they were not replaced: ${named(kept)}`),
            beyond.length && L(`這些檔案在你的專案裡位於連結後面，所以沒有動：${named(beyond)}`, `In your project these files lie behind a link to another folder, so they are as they were: ${named(beyond)}`),
            ...leftNote(staged, caches),
            aside.length && L(`agent 的那一份放在 ${left}，刪除這段對話時一起刪除`, `What the agents had there is in ${left} until this chat is deleted`),
          ]
            .filter(Boolean)
            .join(L('。', '. '));
      await done?.(note, [...kept, ...beyond]);
      return note;
    } finally {
      await dropStage(stage, wt.path);
    }
  });
}

/** applyChanges, and the copy goes. */
export async function applyWorktree(...a: Parameters<typeof applyChanges>): Promise<string> {
  const said = await applyChanges(...a);
  await removeWorktree(a[0]).catch(() => undefined);
  return said;
}

/**
 * Looks at every changed file, and makes ready in `stage` what is to stand in the project. Changes nothing there. What
 * stays out of it: `kept`, where the user has a file of their own; `beyond`, behind a link of the user's own (on Windows
 * git takes a junction for a folder, so the copy has those files), which nothing is written through; `links`, new links of
 * the agents' where the project has a folder (its node_modules, linked into the copy: `node_modules/` in .gitignore does
 * not leave a link out).
 */
async function prepare(wt: Worktree, eol: string[], files: Changed[], stage: string): Promise<{ steps: Step[]; kept: string[]; beyond: string[]; links: string[] }> {
  const steps: Step[] = [];
  const kept: string[] = [];
  const beyond: string[] = [];
  const links: string[] = [];
  const isLink = new Map<string, Promise<boolean>>();
  const behindLink = async (p: string) => {
    for (const d of above(p)) {
      // (A link the agents took away: a folder comes in its place.)
      if (goes.has(key(d))) continue;
      if (!isLink.has(d)) isLink.set(d, lstat(path.join(wt.repo, d)).then((st) => !!st?.isSymbolicLink()));
      if (await isLink.get(d)) return true;
    }
    return false;
  };
  const clash: string[] = [];
  // (Looked at before anything is read: one saved after that is seen as changed when its turn comes, see swap.)
  const stats = new Map<string, fs.Stats | undefined>();
  await each(files, async (c) => void stats.set(c.path, await lstat(path.join(wt.repo, c.path))));
  // The project's files as git would store them now: the same as at the start of the copy, the user has not touched them.
  // (Git reads these names line by line, and one in quotes as quoted.)
  const known = files.filter((c) => c.was !== NONE && !/^"|\n/.test(c.path) && stats.get(c.path)?.isFile()).map((c) => c.path);
  const ids = known.length ? (await git(wt.repo, [...eol, 'hash-object', '--stdin-paths'], { input: `${known.join('\n')}\n` })).split('\n') : [];
  const now = new Map(known.map((p, i) => [p, ids[i]]));
  // Not on the disk because the project is checked out in part: the user did not delete these.
  const apart = files.some((c) => c.was !== NONE && !stats.get(c.path)) ? new Set((await git(wt.repo, ['ls-files', '-t', '-z'])).split('\0').flatMap((l) => (l.startsWith('S ') ? [l.slice(2)] : []))) : new Set<string>();
  // New files of the agents whose names the project has among those .gitignore leaves out: the user's own, never in the copy (an .env).
  const taken = files.filter((c) => c.was === NONE && stats.get(c.path)?.isFile()).map((c) => c.path);
  const ignored = new Set(taken.length ? (await safeGit(wt.repo, ['check-ignore', '-z', '--stdin'], { input: taken.map((p) => `${p}\0`).join('') })).stdout.split('\0') : []);
  // (Renamed in upper or lower case only: what stands there under the new name is the old one, which goes.)
  const goes = new Set(files.filter((c) => c.is === NONE).map((c) => key(c.path)));
  await each(files, async (c) => {
    if (await behindLink(c.path)) return void beyond.push(c.path);
    const [to, from] = [path.join(wt.repo, c.path), path.join(wt.path, c.path)];
    const [mine, theirs] = [stats.get(c.path), c.is === NONE ? undefined : await lstat(from)];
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
      if (!mine.isFile() || mine.size > BIG) return false;
      const ours = await fsp.readFile(to);
      return asLike(await began(), ours).equals(ours);
    };
    // A program works on this database, or was ended while it did: the rest of what the user has in it is beside it.
    if (c.was !== NONE && mine?.isFile()) for (const side of ['-wal', '-journal']) if ((await lstat(to + side))?.size) return void clash.push(c.path);
    if (!theirs) {
      if (mine && !mine.isDirectory()) (await untouched()) ? steps.push({ path: c.path, mine }) : clash.push(c.path);
      return;
    }
    const place = async (over?: fs.Stats) => void steps.push({ path: c.path, mine: over, ready: await stageFile(from, stage, over, c) });
    if (c.was === NONE) {
      // (A folder the agents replaced by a file: its own files go first, see swap.)
      // (Where the agents took files of git's out of that folder, the link is to replace it: swap sees whether it can.)
      if (mine?.isDirectory() && theirs.isSymbolicLink() && ![...goes].some((g) => g.startsWith(`${key(c.path)}/`))) return void links.push(c.path);
      if (!mine || mine.isDirectory() || goes.has(key(c.path))) return place();
      const same = mine.isFile() && theirs.isFile() && (mine.size > BIG || theirs.size > BIG ? await alike(from, to) : asLike(await fsp.readFile(from), await fsp.readFile(to)).equals(await fsp.readFile(to)));
      if (!same) (ignored.has(c.path) ? kept : clash).push(c.path);
      return;
    }
    if (!mine) return apart.has(c.path) ? place() : void clash.push(c.path);
    if (await untouched()) return place(mine);
    if (!mine.isFile() || !theirs.isFile() || mine.size > BIG || theirs.size > BIG) return void clash.push(c.path);
    // Changed on both sides.
    const ours = await fsp.readFile(to);
    const [was, is] = [asLike(await began(), ours), asLike(await fsp.readFile(from), ours)];
    if (is.equals(ours)) return;
    const [a, b, d] = await Promise.all([ours, was, is].map(async (bytes) => {
      const f = newName();
      await fsp.writeFile(path.join(stage, f), bytes);
      return f;
    }));
    if ((await safeGit(stage, ['merge-file', '-q', a, b, d])).code !== 0) return void clash.push(c.path);
    if (process.platform !== 'win32') await fsp.chmod(path.join(stage, a), modeOf(mine, theirs, c));
    steps.push({ path: c.path, mine, ready: a });
  });
  if (clash.length)
    throw new Error(L(`這段時間你也改了同樣的地方，所以沒有套用，專案裡的檔案都沒有動：${named(clash.sort())}。可以按「保留為 git 分支」，再自己合併。`, `You changed the same places meanwhile, so nothing was applied and no file of your project was touched: ${named(clash.sort())}. You can press "Keep as a git branch" and merge it yourself.`));
  return { steps, kept, beyond: beyond.sort(), links: links.sort() };
}

/**
 * The same for files git does not list (extraFiles). They never go over a file of the user's: the copy began without it
 * (an .env, a database). Returns those that come along.
 */
async function prepareExtra(wt: Worktree, extra: string[], stage: string, steps: Step[], kept: string[]): Promise<string[]> {
  const brought: string[] = [];
  const has = async (dir: string, p: string) => !!(await lstat(path.join(dir, p)));
  for (const p of extra) {
    const [to, from] = [path.join(wt.repo, p), path.join(wt.path, p)];
    const mine = await lstat(to);
    let blocked = false;
    for (const d of above(p)) blocked ||= (await lstat(path.join(wt.repo, d)))?.isDirectory() === false;
    const db = databaseOf(p);
    const others = db && !steps.some((s) => s.path === db) && (await has(wt.repo, db)) && !((await has(wt.path, db)) && (await alike(path.join(wt.repo, db), path.join(wt.path, db))));
    if (!mine && !blocked && !others) {
      steps.push({ path: p, ready: await stageFile(from, stage) });
      brought.push(p);
    } else if (!mine?.isFile() || !(await alike(to, from))) kept.push(p);
  }
  return brought;
}

/** The permissions of the user's file, with what the agents changed about running it; a new file's own. */
const modeOf = (mine: fs.Stats | undefined, theirs: fs.Stats, c?: Changed) => (mine?.isFile() && (!c || c.was === c.is) ? mine.mode : theirs.mode) & 0o777;

/** The file of the copy, ready to be renamed into the project: its name in `stage`. */
async function stageFile(from: string, stage: string, mine?: fs.Stats, c?: Changed): Promise<string> {
  const name = newName();
  const to = path.join(stage, name);
  const st = await fsp.lstat(from);
  if (st.isSymbolicLink()) await fsp.symlink(await fsp.readlink(from), to);
  else {
    await fsp.copyFile(from, to, fs.constants.COPYFILE_FICLONE);
    if (process.platform !== 'win32') await fsp.chmod(to, modeOf(mine, st, c));
    // (New from now on for tools that go by the time, whatever they built meanwhile.)
    await fsp.utimes(to, new Date(), new Date());
  }
  return name;
}

// ---------- the project is changed ----------

const PLAN = 'plan.json';
async function writePlan(stage: string, plan: Plan): Promise<void> {
  const f = await fsp.open(path.join(stage, PLAN), 'w');
  try {
    await f.writeFile(JSON.stringify(plan));
    await f.sync();
  } finally {
    await f.close();
  }
}

/**
 * The staging folder goes. Its plan says first that nothing is to be put back any more, and goes last: what a program has
 * open there, or Aivenue's end leaves over, is found by it at a later start (leftStages), and git does not see it.
 */
async function dropStage(stage: string, copy: string): Promise<void> {
  const rm = (p: string) => fsp.rm(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).then(() => true, () => false);
  // (No room for that on the disk: without a plan nothing is put back either.)
  await writePlan(stage, { copy, steps: [], dirs: [] }).catch(() => rm(path.join(stage, PLAN)));
  let all = true;
  for (const f of await fsp.readdir(stage).catch(() => [])) if (f !== PLAN && f !== '.gitignore') all = (await rm(path.join(stage, f))) && all;
  if (all) await rm(stage);
}

/** Puts it all into the project, or puts back what it had done. What stands there is kept in `stage` until the end. */
async function swap(wt: Worktree, stage: string, steps: Step[], left: string): Promise<void> {
  const { repo } = wt;
  const plan: Plan = { copy: wt.path, steps: [], dirs: [] };
  const missing = new Set<string>();
  for (const { path: p, ready, mine } of steps) {
    const st = ready ? await fsp.lstat(path.join(stage, ready)) : undefined;
    plan.steps.push({ path: p, ready, ...(mine ? { aside: newName() } : {}), ...(st ? { size: st.size, mtime: st.mtimeMs } : {}), ...(process.platform === 'win32' && ready && mine?.isFile() && !(mine.mode & 0o200) ? { locked: true } : {}) });
    if (ready) for (const d of above(p)) if (!missing.has(d) && !(await lstat(path.join(repo, d)))?.isDirectory()) missing.add(d);
  }
  plan.dirs = [...missing].sort((a, b) => a.length - b.length);
  await writePlan(stage, plan);
  let at = '';
  try {
    for (const [i, s] of plan.steps.entries()) {
      const abs = path.join(repo, (at = s.path));
      await reach(repo, s.path, s.ready ? new Set() : undefined);
      const [now, was] = [await lstat(abs), steps[i].mine];
      if (now?.isDirectory()) throw new Error(L('那裡有一個資料夾，裡面還有別的檔案', 'there is a folder with other files in it'));
      if (!now !== !was || now?.mtimeMs !== was?.mtimeMs || now?.size !== was?.size) throw new Error(L('它剛剛又改過', 'it was changed just now'));
      if (s.locked) await fsp.chmod(abs, 0o666);
      if (now) {
        const aside = path.join(stage, s.aside!);
        // (A file that is replaced gets a second name: it is whole at every moment, the old one or the new one.)
        if (!s.ready || now.isSymbolicLink()) await renameOver(abs, aside);
        else await fsp.link(abs, aside).catch(() => fsp.copyFile(abs, aside));
      }
      if (s.ready) await renameOver(path.join(stage, s.ready), abs);
      // The folders it leaves empty go with it, as with git. (One a program works in stays.)
      else for (const d of above(s.path)) if (!(await fsp.rmdir(path.join(repo, d)).then(() => true, () => false))) break;
    }
  } catch (e) {
    const not = await putBack(repo, stage, plan, left);
    const held = ['EPERM', 'EACCES', 'EBUSY'].includes((e as NodeJS.ErrnoException).code ?? '');
    throw new Error(
      not.length
        ? L(`${at} 換不過去，所以沒有套用；但 ${named(not)} 這時又被別的程式開著或改過，換不回原樣，現在是 agent 的版本。你原本的內容放在 ${left}`, `${at} could not be put in place, so nothing was applied; but another program has opened or changed ${named(not)} meanwhile, so what is there now is the agents' version. What you had there is in ${left}`)
        : held
          ? L(`${at} 正被別的程式開著，或沒有權限改，所以沒有套用，專案裡的檔案都和原來一樣。關閉那個程式，再按一次「套用」。`, `Another program has ${at} open, or it may not be changed, so nothing was applied: every file of your project is as it was. Close that program, then press "Apply" again.`)
          : L(`${at} 換不過去，所以沒有套用，專案裡的檔案都和原來一樣：${(e as Error).message}`, `${at} could not be put in place, so nothing was applied: every file of your project is as it was. ${(e as Error).message}`),
    );
  }
}

/**
 * Puts the project back as the plan found it, as far as it was carried out. Returns the paths where that cannot be done
 * (written to since, or open in another program): there stands what the agents had, and what the user had is in `left`.
 */
async function putBack(repo: string, stage: string, plan: Plan, left: string): Promise<string[]> {
  const not: string[] = [];
  const back = async (s: Plan['steps'][number]) => {
    const abs = path.join(repo, s.path);
    const aside = path.join(stage, s.aside ?? '-');
    const [waits, had, now] = [s.ready && (await lstat(path.join(stage, s.ready))), await lstat(aside), await lstat(abs)];
    const lock = async () => void (s.locked && (await fsp.chmod(abs, 0o444).catch(() => undefined)));
    // Not come to, or put back already (Aivenue was ended then, too): what stands there is the user's.
    if (s.aside ? !had || (waits && now) : waits) return lock();
    try {
      if (now && (!s.ready || now.size !== s.size || now.mtimeMs !== s.mtime)) throw new Error('changed since');
      if (had) {
        await reach(repo, s.path, new Set());
        await renameOver(aside, abs);
        await lock();
      } else if (now) await fsp.unlink(abs);
    } catch {
      not.push(s.path);
      if (!had) return;
      await fsp.mkdir(path.dirname(path.join(left, s.path)), { recursive: true });
      await fsp.cp(aside, path.join(left, s.path), { force: true, verbatimSymlinks: true });
    }
  };
  // The other way round: what came goes, with the folders made for it (the empty ones), and what went comes back.
  for (const s of plan.steps.filter((x) => x.ready).reverse()) await back(s);
  // (Folders only: on Windows this would also remove a link of the user's own, whatever is behind it.)
  for (const d of [...plan.dirs].reverse()) if ((await lstat(path.join(repo, d)))?.isDirectory()) await fsp.rmdir(path.join(repo, d)).catch(() => undefined);
  for (const s of plan.steps.filter((x) => !x.ready).reverse()) await back(s);
  return not.sort();
}

/** Whether a copy is being applied in this project, or was as Aivenue ended. */
export const hasStages = async (repo: string): Promise<boolean> => (await fsp.readdir(repo).catch(() => [])).some((f) => STAGE.test(f));

/**
 * Aivenue was ended while this copy was being applied: the project gets back what it had. Undefined: nothing of the kind
 * was left there; else the paths where it could not (putBack). Without `left` the copy was applied to the end: only the
 * staging folder goes.
 */
export async function leftStages(wt: Pick<Worktree, 'repo' | 'path'>, left?: string): Promise<string[] | undefined> {
  let not: string[] | undefined;
  for (const f of await fsp.readdir(wt.repo).catch(() => [])) {
    if (!STAGE.test(f)) continue;
    const stage = path.join(wt.repo, f);
    const plan = await fsp.readFile(path.join(stage, PLAN), 'utf8').then((t) => JSON.parse(t) as Plan).catch(() => undefined);
    if (plan?.copy !== wt.path) continue;
    // (Written by Aivenue; but it names what is moved and removed in the project, so nothing else is acted on.)
    const names = plan.steps.flatMap((s) => [s.ready, s.aside]).filter((n) => n !== undefined);
    if (![...plan.steps.map((s) => s.path), ...plan.dirs].every(isWithin) || !names.every((n) => /^[0-9a-f]{16}$/.test(n))) continue;
    if (left && plan.steps.length) not = [...(not ?? []), ...(await putBack(wt.repo, stage, plan, left))];
    await dropStage(stage, wt.path);
  }
  return not;
}
