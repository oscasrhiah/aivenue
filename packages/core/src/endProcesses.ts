import { execFile, execFileSync } from 'node:child_process';

/*
 * Ending a program with everything it started. On Linux and macOS each is asked first (SIGTERM); what is still there 5
 * seconds later is made to end (SIGKILL). Windows has `taskkill /T` for it (proc.ts, resources.ts), which takes the whole
 * tree: where a registered background process may be in it, what is meant is found from the process list here (endTree).
 */

/** A running program as the system lists it. */
export interface ProcRow {
  pid: number;
  /** Its parent: 1, or the user's service manager, once the one that started it has ended. */
  ppid: number;
  /** Its process group, by the PID of the program that leads it. */
  pgid: number;
  startedAt: number;
  /** Windows: it takes what it started itself along as it ends (Node and Bun put that in a job of the system's). */
  node?: boolean;
}

/** How the system is asked and told (made up in tests). A negative PID is a whole group. */
export interface System {
  /** Undefined: the list cannot be read. */
  rows(): ProcRow[] | undefined;
  signal(pid: number, signal: 'SIGTERM' | 'SIGKILL'): void;
  alive(pid: number): boolean;
}

/**
 * The environment for a `ps` whose start times are read: it writes them in the system's language (「三 12月 23 …」), which
 * Date.parse does not know. Only the dates: with LC_ALL=C it would also write every "?" for a Chinese path.
 */
export function englishDates(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const { LC_ALL, ...rest } = env;
  return { ...rest, ...(LC_ALL ? { LC_CTYPE: LC_ALL } : {}), LC_TIME: 'C' };
}

/** `ps`'s columns pid, ppid, pgid, stat and lstart. One that has ended and only waits to be collected (Z) is left out. */
export function parseRows(out: string): ProcRow[] {
  const rows: ProcRow[] = [];
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+[^\sZ]\S*\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d{4})\s*$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), startedAt: Date.parse(m[4]) });
  }
  return rows;
}

const system: System = {
  rows() {
    try {
      const columns = ['pid', 'ppid', 'pgid', 'stat', 'lstart'].flatMap((c) => ['-o', `${c}=`]);
      return parseRows(execFileSync('ps', ['-e', ...columns], { encoding: 'utf8', timeout: 5000, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], env: englishDates() }));
    } catch {
      return undefined;
    }
  },
  signal(pid, signal) {
    try {
      process.kill(pid, signal);
    } catch {
      // gone, or another user's
    }
  },
  alive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'EPERM';
    }
  },
};

/**
 * What ends when the programs `roots` are stopped: they, all that descends from them, and the groups they or those lead
 * (a program whose parent has ended is still in its group). Left out: the `registered` background processes, with all
 * that descends from them; but one that is a root, or has one below it, spares nothing (an agent that registered its own
 * CLI). Undefined when Aivenue itself (`self`) would be among them: such a PID is never to be stopped.
 */
export function familyOf(rows: ProcRow[], roots: number[], registered: number[] = [], self = process.pid): ProcRow[] | undefined {
  const below = (from: number[], without?: Set<number>) => {
    const found = new Set(from);
    for (let n = 0; n !== found.size; ) {
      n = found.size;
      for (const r of rows) if (!without?.has(r.pid) && (found.has(r.ppid) || found.has(r.pgid))) found.add(r.pid);
    }
    return found;
  };
  const spared = new Set<number>();
  for (const pid of registered) {
    const own = below([pid]);
    if (!roots.some((r) => own.has(r))) for (const p of own) spared.add(p);
  }
  const family = below(roots, spared);
  return family.has(self) ? undefined : rows.filter((r) => family.has(r.pid));
}

/** Tell these to end: a group at once when all of it is meant (what it starts at that moment ends too), else one by one. */
function tell(sys: System, rows: ProcRow[], these: ProcRow[], signal: 'SIGTERM' | 'SIGKILL') {
  const meant = new Set(these.map((r) => r.pid));
  const groups = new Set(these.map((r) => r.pgid).filter((g) => g > 1 && rows.every((r) => r.pgid !== g || meant.has(r.pid))));
  for (const g of groups) sys.signal(-g, signal);
  for (const r of these) if (!groups.has(r.pgid)) sys.signal(r.pid, signal);
}

/** The stops in progress. */
const ending = new Set<Promise<boolean>>();
/** Resolves when every stop in progress is over: Aivenue waits for it before it closes. */
export const allEnded = (): Promise<unknown> => Promise.all([...ending]);

/**
 * End the program `pid` and what it started (familyOf), but not `registered` ones. The list is read again before each
 * signal: what was started meanwhile ends too, and a PID the system gave to another program meanwhile is left alone.
 * `ended`: the program itself is known to have ended, so only what it left in its group is meant. True when all of it is
 * gone, false when it could not be ended.
 */
export function endProcesses(pid: number, registered: () => number[] = () => [], o: { ended?: boolean; graceMs?: number; sys?: System } = {}): Promise<boolean> {
  const { ended, graceMs = 5000, sys = system } = o;
  const end = async () => {
    const told = new Map<number, ProcRow>();
    const late = Date.now() + graceMs;
    for (let killed = false; ; ) {
      // Without the list, only the program itself.
      const rows = sys.rows() ?? (sys.alive(pid) && !ended ? [{ pid, ppid: 0, pgid: 0, startedAt: 0 }] : []);
      const roots = rows.filter((r) => Math.abs(r.startedAt - (told.get(r.pid)?.startedAt ?? NaN)) < 3000).map((r) => r.pid);
      // The program itself; and the groups that it and those told to end led, once nobody has their PID.
      if (!told.size && !ended) roots.push(pid);
      roots.push(...[pid, ...told.keys()].filter((p) => !rows.some((r) => r.pid === p)));
      const left = familyOf(rows, roots, registered());
      if (left && !left.length) return true;
      if (!left || killed) return false;
      killed = Date.now() >= late;
      tell(sys, rows, killed ? left : left.filter((r) => !told.has(r.pid)), killed ? 'SIGKILL' : 'SIGTERM');
      for (const r of left) told.set(r.pid, r);
      const until = killed ? Date.now() + 1000 : late;
      do {
        await new Promise((r) => setTimeout(r, Math.min(50, graceMs)));
      } while (Date.now() < until && [...told.values()].some((r) => sys.alive(r.pid)));
    }
  };
  const done = end().finally(() => ending.delete(done));
  ending.add(done);
  return done;
}

/** Windows, as `System` above. */
interface Windows {
  rows(): Promise<ProcRow[] | undefined>;
  end(pid: number): void;
}

/** The process list being read: CLIs stopped at the same moment (a workflow, Aivenue closing) share it. */
let looking: Promise<ProcRow[] | undefined> | undefined;

const windows: Windows = {
  // One PowerShell call, about half a second. Without conhost, which holds the console of the programs on it (perhaps a
  // registered one among them) and ends with the last of them.
  rows() {
    if (looking) return looking;
    setImmediate(() => (looking = undefined));
    return (looking = new Promise((done) => {
      const query = `Get-CimInstance Win32_Process -Filter "Name<>'conhost.exe'" | ForEach-Object { if ($_.CreationDate) { "$($_.ProcessId) $($_.ParentProcessId) $($_.CreationDate.ToUniversalTime().ToString('o')) $($_.Name)" } }`;
      execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', query], { encoding: 'utf8', timeout: 15000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 }, (e, out) => {
        const rows = [...(out ?? '').matchAll(/^(\d+) (\d+) (\S+) (.*?)\r?$/gm)].map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), pgid: 0, startedAt: Date.parse(m[3]), node: /^(node|bun)\.exe$/i.test(m[4]) }));
        done(e || !rows.length ? undefined : rows);
      });
    }));
  },
  end: (pid) => system.signal(pid, 'SIGKILL'),
};

/**
 * Windows: end the program `pid` and what it started (familyOf), but not `registered` ones. A program names its parent
 * only by a PID, which may belong to a later program by now; that one is no parent: a child cannot be older. The list is
 * read again until it shows nothing new, for what was started meanwhile. `since`: when the program was started, if known
 * (it may end by itself before the list is there). False when the list cannot be read: then nothing was ended.
 * A registered one that a Node program started itself (a dev server that forks) would end with that: so that one is part
 * of the job and stays too, but not up to `pid` itself, where it may be the agent's CLI below its launcher.
 */
export function endTree(pid: number, registered: () => number[], since?: number, sys: Windows = windows): Promise<boolean> {
  const end = async () => {
    // What was ended, and when it had started: its children still name it. (Below as a negative PID: it may be in use again.)
    const ended = new Map<number, number>();
    const parts = new Set<number>();
    for (let look = 0; look < 5; look++) {
      const rows = await sys.rows();
      if (!rows) return !!look;
      const starts = new Map(rows.map((r) => [r.pid, r.startedAt]));
      if (!look && since !== undefined && !(Math.abs((starts.get(pid) ?? NaN) - since) < 3000)) ended.set(pid, since);
      const parent = (r: ProcRow) => ((starts.get(r.ppid) ?? Infinity) <= r.startedAt ? r.ppid : (ended.get(r.ppid) ?? Infinity) <= r.startedAt ? -r.ppid : 0);
      // (One ended a moment ago may still be listed.)
      const roots = ended.size ? [...ended].flatMap(([p, start]) => (starts.get(p) === start ? [p, -p] : [-p])) : [pid];
      const tree = new Map(rows.map((r) => [r.pid, { ...r, ppid: parent(r) }]));
      for (const p of registered()) {
        const above: number[] = [];
        let up = tree.get(tree.get(p)?.ppid ?? 0);
        for (; up?.node && !roots.includes(up.pid); up = tree.get(up.ppid)) above.push(up.pid);
        if (up && !roots.includes(up.pid)) for (const q of above) parts.add(q);
      }
      const family = familyOf([...tree.values()], roots, [...registered(), ...parts]) ?? [];
      const found = family.filter((r) => ended.get(r.pid) !== r.startedAt);
      if (!found.length) return true;
      // The program itself first: it would only go on with something else.
      for (const r of found.sort((x, y) => Number(y.pid === pid) - Number(x.pid === pid))) {
        sys.end(r.pid);
        ended.set(r.pid, r.startedAt);
      }
    }
    return true;
  };
  const done = end().finally(() => ending.delete(done));
  ending.add(done);
  return done;
}

/** Aivenue is closing and this is still there: no time is left to ask. */
export function endNow(pid: number, registered: number[], ended: boolean) {
  const rows = system.rows();
  // (Ended itself, and the PID in use: that is another program.)
  if (ended && (!rows || rows.some((r) => r.pid === pid))) return;
  if (rows) tell(system, rows, familyOf(rows, [pid], registered) ?? [], 'SIGKILL');
  else system.signal(pid, 'SIGKILL');
}
