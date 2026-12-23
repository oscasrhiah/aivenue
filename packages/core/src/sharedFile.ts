import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { englishDates } from './endProcesses';
import { L } from './i18n';

/**
 * Write a file whole or not at all: to a temporary one beside it, onto the disk, then renamed over it. Cut off at any
 * point (a crash, the power), the file is the old one or the new one. `mode`: its permissions, else those it has now.
 */
export function writeAtomic(file: string, text: string, mode?: number) {
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    const fd = fs.openSync(tmp, 'w', mode ?? fs.statSync(file, { throwIfNoEntry: false })?.mode);
    try {
      fs.writeFileSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    renameOver(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/** Rename over a file. Windows refuses it while another program (the other hub, a backup) has that file open: tried again for a second. */
export function renameOver(from: string, to: string) {
  for (const until = Date.now() + 1_000; ; pause(20)) {
    try {
      return fs.renameSync(from, to);
    } catch (e) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes((e as NodeJS.ErrnoException).code ?? '') || Date.now() > until) throw e;
    }
  }
}

/** Move a damaged file out of the way, under a name that says when, so nothing is written over it. Returns that name. */
export function setAside(file: string): string {
  const now = new Date();
  // The local time, as in "20261222-231500-123".
  const time = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().replace(/[-:]/g, '').replace(/[T.]/g, '-').slice(0, 19);
  const kept = `${file}.broken-${time}`;
  fs.renameSync(file, kept);
  return kept;
}

/** The files of a folder that setAside kept: the settings page names them until they are removed. */
export function brokenFiles(dir: string): string[] {
  try {
    return fs.readdirSync(dir).filter((f) => f.includes('.json.broken-')).sort();
  } catch {
    return [];
  }
}

/** How long a change waits for another hub's change to finish; then it is refused, never forced. */
const LOCK_WAIT_MS = 3_000;
/** An empty lock (its owner stopped between making it and writing its name) older than this is left over. */
const EMPTY_LOCK_MS = 10_000;
/** A lock of another computer name (this one was renamed, a container started anew) older than this is left over: its process cannot be asked about. */
const OTHER_HOST_MS = 60_000;
/** How long releasing the lock tries again after a failed read. */
const RELEASE_WAIT_MS = 1_000;
/** A change takes milliseconds: a lock is waited on this long before its owner's start time is asked for (a process query, half a second on Windows). */
const BRIEF_MS = 200;

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** When this process started (with the PID, it names the lock's owner: a PID can be reused, a start time not). */
const STARTED = Math.round(Date.now() - process.uptime() * 1000);

interface Owner {
  pid: number;
  started: number;
  host: string;
  token: string;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/** When a running process started (undefined when it cannot be read). Synchronous: only asked about an old lock's owner. */
function startedAt(pid: number, timeout: number): number | undefined {
  if (timeout <= 0) return undefined;
  try {
    const out =
      process.platform === 'win32'
        ? execFileSync('powershell', ['-NoProfile', '-Command', `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${Math.round(pid)}"; if ($p) { $p.CreationDate.ToUniversalTime().ToString('o') }`], { encoding: 'utf8', timeout, windowsHide: true })
        : execFileSync('ps', ['-o', 'lstart=', '-p', String(Math.round(pid))], { encoding: 'utf8', timeout, env: englishDates() });
    return Date.parse(out.trim()) || undefined;
  } catch {
    return undefined;
  }
}

/** What a file holds that is not the JSON it should be (cut short, or something else written into it). */
const BROKEN = Symbol('broken');

export const isObject = (v: unknown): boolean => !!v && typeof v === 'object' && !Array.isArray(v);

/** What a JSON file holds: undefined when there is none yet, BROKEN when it is not `ok`. Throws when it cannot be read. */
function readJson<T>(file: string, ok: (v: unknown) => boolean): T | undefined | typeof BROKEN {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
  try {
    // (An editor may have put a byte order mark in front.)
    const v: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (ok(v)) return v as T;
  } catch {
    // cut short
  }
  return BROKEN;
}

/**
 * The content of a JSON file that is written whole and without a lock (the presets, the API keys); undefined when there
 * is none yet. A damaged one is set aside first, so that what is saved next is not written over it. One that cannot be
 * read is not an empty one: it throws, and whoever was about to save leaves the file as it is.
 */
export function readWhole<T>(file: string, ok: (v: unknown) => boolean): T | undefined {
  // (Looked at again for a moment: another program may just hold it, or an older version be half way through writing it.)
  for (let left = 5; ; left--) {
    try {
      const v = readJson<T>(file, ok);
      if (v !== BROKEN) return v;
      if (!left) return void setAside(file);
    } catch (e) {
      const why = (e as NodeJS.ErrnoException).code ?? (e as Error).message;
      if (!left) throw new Error(L(`現在讀不到 ${path.basename(file)}（${why}），可能有別的程式正在使用。為了不蓋掉裡面的內容，沒有儲存，請稍後再試`, `${path.basename(file)} cannot be read right now (${why}); another program may be using it. Nothing was saved, so that what it holds is not lost: try again later`));
    }
    pause(40);
  }
}

/**
 * One JSON file that two hubs keep: the app's and the VS Code one run at the same time on one data folder, each with its
 * own copy in memory. A change is made to the file as it is now, read and written while holding `<file>.lock` (written to
 * a temporary file and renamed over it), so one hub never writes back an older copy over what the other just saved
 * (e.g. each side's sidebarHidden, an account added there). Reading picks up the other hub's changes too.
 *
 * The lock names its owner (PID, when that process started, host, a token of its own). It is taken over only when the
 * owner is provably gone: its process ended, or the PID now belongs to a process started at another time. A live owner,
 * however long it takes, is waited for and then the change is refused with an error: a change is never forced. (An owner
 * of another computer name cannot be checked: its lock is left over after a minute, since a change takes milliseconds.)
 * Each holder removes the lock only while it is still its own.
 *
 * No file is a first run. One that cannot be parsed (the power went while it was written) is not: it is set aside under
 * another name, never written over, and what this hub still knows, else the defaults, goes on.
 */
export class SharedJson<T extends object> {
  private value!: T;
  private stamp = '';
  /** When the file's stamp was last looked at (see get). */
  private lookedAt = 0;
  /** A change is being made: `value` is the newest content, under the lock. */
  private changing = false;
  /** The content as of the last news(). */
  private told: T;

  /** `shape`: what is stored as the whole value (over the defaults, an older form brought up to date), a new object each time. */
  constructor(
    private file: string,
    private shape: (stored: Partial<T>) => T,
    private indent = 2,
  ) {
    this.told = this.value = this.load();
  }

  /** The content as it is now, for reading only. `everyMs`: the file is looked at no more often than that. (The clock may be set back meanwhile.) */
  get(everyMs = 0): T {
    if (this.changing || Math.abs(Date.now() - this.lookedAt) < everyMs) return this.value;
    this.lookedAt = Date.now();
    if (this.fileStamp() !== this.stamp) this.value = this.load();
    return this.value;
  }

  /** When another hub changed the content since the last call: what it was then. */
  news(): T | undefined {
    const before = this.told;
    this.told = this.get();
    return this.told === before ? undefined : before;
  }

  /**
   * Make one change to the newest content (`apply` changes it in place; get() answers with it meanwhile) and save it. A
   * file that stays damaged is set aside first. Throws, with nothing changed, when `apply` does, or when the file is
   * locked or cannot be read or written. (One change at a time: `apply` must not make another.)
   */
  change(apply: (latest: T) => void): T {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    this.locked(() => {
      const before = this.value;
      const known = before === this.told && this.fileStamp() === this.stamp;
      let kept: string | undefined;
      try {
        let stored = this.read();
        // (A version before this one writes without the lock and may be half way: looked at again for a moment.)
        for (let i = 0; stored === BROKEN && i < 5; i++) {
          pause(40);
          stored = this.read();
        }
        if (stored === BROKEN) kept = setAside(this.file);
        this.value = stored !== BROKEN ? this.shape(stored ?? {}) : before ? structuredClone(before) : this.shape({});
        this.changing = true;
        apply(this.value);
        writeAtomic(this.file, JSON.stringify(this.value, null, this.indent));
      } catch (e) {
        this.value = before;
        if (kept) {
          try {
            fs.renameSync(kept, this.file);
          } catch {
            // it stays under the other name
          }
        }
        throw e;
      } finally {
        this.changing = false;
      }
      this.stamp = this.fileStamp();
      if (known) this.told = this.value;
    });
    return this.value;
  }

  private load(): T {
    const stamp = this.fileStamp();
    let stored: Partial<T> | undefined | typeof BROKEN;
    try {
      stored = this.read();
    } catch {
      // Not readable right now (held by another program, no permission): what is known stays; the next look tries again.
      return this.value ?? this.shape({});
    }
    this.stamp = stamp;
    if (stored !== BROKEN) return this.shape(stored ?? {});
    try {
      return this.change(() => undefined);
    } catch {
      // Locked, or the folder cannot be written: set aside with the next change.
      return this.value ?? this.shape({});
    }
  }

  private read() {
    return readJson<Partial<T>>(this.file, isObject);
  }

  private fileStamp(): string {
    try {
      const st = fs.statSync(this.file);
      return `${st.mtimeMs}:${st.size}:${st.ino}`;
    } catch {
      return '';
    }
  }

  /** Runs `fn` holding `<file>.lock` (see the class comment). */
  private locked(fn: () => void) {
    const lock = `${this.file}.lock`;
    const mine = JSON.stringify({ pid: process.pid, started: STARTED, host: os.hostname(), token: randomUUID() } satisfies Owner);
    // The whole wait, the check of the owner's process included, ends at `until`.
    const until = Date.now() + LOCK_WAIT_MS;
    const askAfter = Date.now() + BRIEF_MS;
    const name = path.basename(this.file);
    const timedOut = () => new Error(L(`另一個 Aivenue 正在儲存 ${name}，這次的修改沒有存進去，請稍後再試。如果沒有別的 Aivenue 在執行，請刪除 ${lock}`, `${name} is being saved by another Aivenue: this change was not saved, try again later. If no other Aivenue is running, remove ${lock}`));
    // A lock judged held by a live owner is not checked again (that check runs a process query).
    const living = new Set<string>();
    let refused = 0;
    for (;;) {
      try {
        const fd = fs.openSync(lock, 'wx');
        try {
          fs.writeSync(fd, mine);
        } catch (e) {
          // (A full disk: an empty lock left there would hold up the next changes.)
          fs.closeSync(fd);
          fs.rmSync(lock, { force: true });
          throw e;
        }
        fs.closeSync(fd);
        break;
      } catch (e) {
        const { code } = e as NodeJS.ErrnoException;
        // (Windows says this also while the last lock is just being removed.)
        if (code === 'EPERM' && refused++ < 10) {
          pause(20);
          continue;
        }
        if (code !== 'EEXIST') throw e;
        refused = 0;
        const seen = readLock(lock);
        if ('error' in seen) {
          // Could not be read. On Windows a lock being removed reads as EPERM for a moment: tried again until the
          // deadline; still unreadable then, the change is refused with why. Never taken over.
          if (Date.now() > until) throw new Error(L(`鎖檔 ${lock} 讀不出來（${seen.error}），${name} 沒有儲存。如果沒有別的 Aivenue 在執行，請刪除這個檔案`, `The lock ${lock} cannot be read (${seen.error}): ${name} was not saved. If no other Aivenue is running, remove that file`));
          pause(20);
          continue;
        }
        const ask = Date.now() >= askAfter;
        // Not there: released meanwhile (try again).
        if (seen.text !== undefined && !living.has(seen.text) && ownerGone(seen.text, seen.age, ask ? until - Date.now() : 0)) {
          // Removed only if it is still the lock that was judged (another waiter may have taken it over meanwhile).
          const now = readLock(lock);
          if (!('error' in now) && now.text === seen.text) fs.rmSync(lock, { force: true });
        } else if (seen.text !== undefined && ask) living.add(seen.text);
        if (Date.now() > until) throw timedOut();
        pause(seen.text !== undefined ? 20 : 5);
      }
    }
    try {
      fn();
    } finally {
      this.release(lock, mine);
    }
  }

  /**
   * Removes the lock when it is known to be this one. A read that fails for a moment (EPERM on Windows) is tried again
   * for a second; one that keeps failing, or a removal that fails, leaves it: this process's next change finds a lock
   * that names it and takes it back (see ownerGone), so the settings are never stuck behind it.
   */
  private release(lock: string, mine: string) {
    const until = Date.now() + RELEASE_WAIT_MS;
    for (;;) {
      const held = readLock(lock);
      if ('error' in held) {
        if (Date.now() > until) return;
        pause(20);
        continue;
      }
      if (held.text !== mine) return;
      try {
        fs.rmSync(lock, { force: true });
      } catch {
        // left: taken back by this process's next change
      }
      return;
    }
  }
}

/**
 * The lock as it is: `text` undefined when it is not there (released), `error` when it is there but cannot be read
 * (no permission, held open, or being removed on Windows). Such a lock is neither waited on past the deadline nor
 * taken over.
 */
function readLock(lock: string): { text?: string; age: number } | { error: string } {
  try {
    const age = Date.now() - fs.statSync(lock).mtimeMs;
    return { text: fs.readFileSync(lock, 'utf8'), age };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { age: 0 };
    return { error: code ?? (e as Error).message };
  }
}

/** Whether a lock's owner is provably gone. Anything that cannot be checked counts as alive. */
function ownerGone(text: string, age: number, timeLeft: number): boolean {
  let owner: Owner | undefined;
  try {
    owner = JSON.parse(text) as Owner;
  } catch {
    // empty or cut short: its owner stopped right after making it, unless it is still writing
    return age > EMPTY_LOCK_MS;
  }
  if (!owner || typeof owner.pid !== 'number') return false;
  // (Only once it was waited for, `timeLeft`: the clock of another computer on a shared folder may differ.)
  if (owner.host !== os.hostname()) return timeLeft > 0 && age > OTHER_HOST_MS;
  if (!alive(owner.pid)) return true;
  // This process: never holding it now (a change runs to its end without anything else in between), so it is a lock
  // left by an earlier change whose release failed; or, with another start time, an earlier process with this PID.
  if (owner.pid === process.pid) return true;
  // The PID runs: the owner itself, or another process that got the same PID after the owner ended.
  const started = startedAt(owner.pid, Math.min(2_000, timeLeft));
  return started !== undefined && Math.abs(started - owner.started) > 5_000;
}
