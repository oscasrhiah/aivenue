import * as fs from 'node:fs';
import * as path from 'node:path';
import { L } from './i18n';
import { trackWaiting } from './promptStats';
import { resetsAt } from './quotaWait';
import { readWhole, renameOver, setAside, writeAtomic } from './sharedFile';
import type { AgentEvent, RunHost, WorkflowPreset, WorkflowRun, WorkflowSummary } from './types';
import { requestContext } from './windows';
import { hasCopy } from './worktree';

/** A workflow run (an answer that is one is kept as a reference, see endOp). */
const isRun = (v: unknown): v is WorkflowRun => !!v && typeof v === 'object' && typeof (v as WorkflowRun).id === 'string' && !!(v as WorkflowRun).config && !!(v as WorkflowRun).stages;

/** A kept answer that stands for a workflow: `{ $run: id }`. */
export const runRef = (v: unknown): string | undefined => (v && typeof v === 'object' && typeof (v as { $run?: unknown }).$run === 'string' ? (v as { $run: string }).$run : undefined);

/** How long a run remembers the client operations that changed it (as the operation log), how many, how large an answer. */
const OP_KEEP_MS = 10 * 60_000;
const OP_MAX_PER_RUN = 20;
const OP_RESULT_MAX = 16 * 1024;

/** Run and agent ids are used as folder and file names. */
const SAFE_ID = /^[A-Za-z0-9][\w-]{0,79}$/;

/** A record's folder on its way out (putAway): no valid id, so it is never opened as a workflow. */
const GONE = '.deleted-';

const isInside = (parent: string, child: string) => {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
};

/** The workflow a run.json holds; undefined when the text is damaged (cut short, or no workflow). */
function parseRun(text: string): WorkflowRun | undefined {
  try {
    const v: unknown = JSON.parse(text);
    return isRun(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

const readText = (file: string) => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
};

/**
 * What renews the copy of a run besides its stages (write): what the user decided and said, what was done outside this
 * computer, and where the result is (and whether it can be taken back). Older than any of these, the copy would work against the user's last word, do a
 * thing twice, or lose a result that was kept.
 */
const KEPT = (run: WorkflowRun) => [run.config, run.projectMemory?.mode, run.worktree?.state, run.changes?.why, run.sideEffects?.length, run.deniedActions, run.userMessages?.length];

/** A date and time as the page writes them: "2026/12/22 23:15". */
const when = (ts: number) => {
  const d = new Date(ts);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${two(d.getHours())}:${two(d.getMinutes())}`;
};

/** When a workflow was started, from its id ("20261222231500-…", UTC). */
const startOf = (id: string) => {
  const m = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)-/.exec(id);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : undefined;
};

/**
 * Persists workflow runs (run.json) and per-agent event logs (events/<agentId>.jsonl). Beside run.json, run.prev.json is
 * the run as it was at its last change of stage, at its end, or when something changed that must not be lost (KEPT): put
 * onto the disk there and then, for when a crash or a power loss leaves run.json damaged.
 */
export class RunStore {
  /** Workflows whose record cannot be read, nor the copy beside it: listed as damaged. There is no run of them to save, so nothing is ever written over their files. */
  readonly damaged = new Map<string, WorkflowSummary>();
  private runsDir: string;
  private presetsFile: string;
  private events = new Map<string, AgentEvent[]>();
  private saveTimers = new Map<string, NodeJS.Timeout>();
  /** Set at app shutdown: what is on disk then stays, later saves (the stopping of its agents) are dropped. */
  private frozen = false;

  /**
   * `host`: whose conversations these are. The desktop app (and its browser preview) and the VS Code extension each
   * run their own hub on the same data folder; each lists, resumes and writes only its own workflows, so neither shows
   * the other's chats nor marks the other's running ones as interrupted. A workflow saved before this was recorded
   * belongs to the app.
   * `retryMs`: how long after a save that failed it is tried again.
   */
  constructor(dataDir: string, readonly host: RunHost = 'app', private retryMs = 5_000) {
    this.runsDir = path.join(dataDir, 'runs');
    this.presetsFile = path.join(dataDir, 'presets.json');
    fs.mkdirSync(this.runsDir, { recursive: true });
  }

  /** The folder of a workflow's records (deleted with it): for files kept beside run.json, such as CI logs. */
  dirOf(id: string): string {
    return this.runDir(id);
  }

  private runDir(id: string) {
    if (!SAFE_ID.test(id)) throw new Error(`invalid id ${id}`);
    return path.join(this.runsDir, id);
  }

  /** A run as saved in its folder: damaged when neither run.json nor the copy beside it holds one, held when run.json cannot be read now, undefined when the folder has none. */
  private load(id: string): WorkflowRun | 'damaged' | 'held' | undefined {
    const file = path.join(this.runDir(id), 'run.json');
    let text: string | undefined;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (e) {
      // (Held by another program, say: it may be whole, so it is not replaced by the older copy.)
      if (!['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) return 'held';
    }
    const run = text === undefined ? undefined : parseRun(text);
    if (run) return run;
    const copy = parseRun(readText(path.join(this.runDir(id), 'run.prev.json')));
    if (!copy) return text === undefined ? undefined : 'damaged';
    // The other hub's: left as it is, for that hub.
    if ((copy.host ?? 'app') !== this.host) return copy;
    if (text !== undefined) {
      try {
        setAside(file);
      } catch {
        return 'damaged';
      }
    }
    const until = when(copy.updatedAt);
    // Not over yet: what happened after the copy was made is not known, so it goes on only when the user says so.
    if (!copy.endedAt) copy.fromCopy = true;
    const [zh, en] = copy.fromCopy ? ['。備份是上次換階段或改設定時留下的，之後做了什麼不知道，所以不會自己接續：看過之後按「接續」', '. The backup is from the last change of stage or settings and does not know what was done after it, so the workflow does not go on by itself: look it over, then press Resume'] : ['', ''];
    (copy.log ??= []).push({ ts: Date.now(), level: 'warn', chat: true, text: L(`這段對話的紀錄檔讀不出來，已改用備份，內容到 ${until} 為止；讀不出來的檔案改名留在紀錄資料夾${zh}`, `This chat's record could not be read; its backup is used instead, which goes up to ${until}. The unreadable file was renamed and kept in the records folder${en}`) });
    this.saveLoaded(copy);
    return copy;
  }

  /** Save a run as it was brought up to date when loaded. One that cannot be saved now (a full disk) is listed all the same. */
  private saveLoaded(run: WorkflowRun) {
    try {
      this.saveNow(run);
    } catch {
      // tried again (saveNow)
    }
  }

  /** Whether a run just saved can be read back (the dry run's check). Reads that one file and changes nothing. */
  readable(id: string): boolean {
    return parseRun(readText(path.join(this.runDir(id), 'run.json')))?.id === id;
  }

  /**
   * A damaged run in the list: its date is all that is known. Cut short, the file may still say whose it is; when nothing
   * does (all zeros, as a power loss can leave it), both hubs list it, so that it is missing in neither.
   */
  private listDamaged(id: string, held: boolean) {
    const dir = this.runDir(id);
    const host = /"host":"(app|vscode)"/.exec(readText(path.join(dir, 'run.json')) + readText(path.join(dir, 'run.prev.json')))?.[1];
    if (host && host !== this.host) return;
    const at = startOf(id) ?? fs.statSync(dir).mtimeMs;
    this.damaged.set(id, { id, threadId: id, title: `${held ? L('現在讀不出來', 'Cannot be read now') : L('紀錄損壞', 'Damaged record')} ${when(at)}`, status: 'interrupted', createdAt: at, updatedAt: at, cwd: '', damaged: dir, ...(held ? { held } : {}), ...(hasCopy(path.dirname(this.runsDir), id) ? { copyLeft: true } : {}) });
  }

  /** A run listed as damaged is looked at once more: undefined when it still is, or is the other hub's, or gone. */
  reread(id: string): WorkflowRun | undefined {
    return this.damaged.delete(id) ? this.loadAll([id])[0] : undefined;
  }

  loadAll(ids = fs.readdirSync(this.runsDir)): WorkflowRun[] {
    const out: WorkflowRun[] = [];
    for (const id of ids) if (id.startsWith(GONE)) this.bringBack(id.slice(GONE.length));
    for (const id of ids) {
      try {
        if (!SAFE_ID.test(id)) continue;
        const run = this.load(id);
        if (run === 'damaged' || run === 'held') this.listDamaged(id, run === 'held');
        if (!run || run === 'damaged' || run === 'held') continue;
        // Another host's workflow (the VS Code extension's, or the app's): not this hub's to list, resume or write.
        if ((run.host ?? 'app') !== this.host) continue;
        // The folder name is the id: an id inside the file must not point anywhere else.
        run.id = id;
        if (run.worktree && !isInside(path.join(path.dirname(this.runsDir), 'worktrees'), run.worktree.path)) run.worktree = undefined;
        // An applied isolated copy is gone: its files are in the project (older versions left the copy's paths).
        if (run.worktree?.state === 'applied') for (const o of run.outputs ?? []) o.abs = path.join(run.config.cwd, o.path);
        for (const o of run.ops ?? []) if (Date.now() - o.at < OP_KEEP_MS) this.opIndex.set(o.op, o);
        if (run.status === 'running' || run.status === 'paused' || run.status === 'waiting_human') {
          // Kept so it can be resumed where it stopped (by itself, or when the user continues a paused one).
          run.interruptedFrom = run.stopAsked ? undefined : run.status;
          // When Aivenue closed; after a crash, its last save is the nearest there is.
          // (The later one: 0.4.3, used again meanwhile, leaves an older stoppedAt as it is.)
          run.interruptedAt = Math.max(run.stoppedAt ?? 0, run.updatedAt);
          run.stoppedAt = undefined;
          run.status = run.stopAsked ? 'cancelled' : 'interrupted';
          run.pending = undefined;
          // What it waited for from the user until then counts as waiting; the time it was closed does not.
          trackWaiting({ ...run, approvals: undefined }, run.interruptedAt);
          for (const a of Object.values(run.agents)) {
            if (a.status === 'running' || a.status === 'paused' || a.status === 'queued') Object.assign(a, { status: 'cancelled', waiting: undefined, activity: undefined, endedAt: a.endedAt ?? run.interruptedAt });
            // (That the workflow waits for a quota reset is kept in run.resets.)
            a.resetsAt = undefined;
            if (a.idle?.since) a.idle = { ms: a.idle.ms + Math.max(0, run.interruptedAt - a.idle.since) };
          }
          // Stopped by the user just before: as the workflow's own end would have left it.
          if (run.stopAsked) {
            run.endedAt = run.interruptedAt;
            run.resets = undefined;
            for (const st of Object.values(run.stages)) if (st && (st.status === 'running' || st.status === 'pending')) st.status = 'cancelled';
            (run.log ??= []).push({ ts: run.endedAt, level: 'warn', chat: true, text: L('工作流已停止', 'Workflow stopped') });
          }
          this.saveLoaded(run);
        }
        // Cut off by 0.4.3, which went on counting the wait.
        else if (run.status === 'interrupted' && run.timing?.waitingSince !== undefined) trackWaiting({ ...run, approvals: undefined }, run.interruptedAt ?? run.updatedAt);
        out.push(run);
      } catch {
        // its folder went meanwhile
      }
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }

  save(run: WorkflowRun): void {
    this.markOp(run);
    if (this.frozen || this.saveTimers.has(run.id)) return;
    this.waiting.set(run.id, run);
    this.saveLater(run, 400);
  }

  private saveLater(run: WorkflowRun, ms: number): NodeJS.Timeout {
    const timer = setTimeout(() => {
      try {
        this.saveNow(run);
      } catch {
        // told and tried again (saveNow)
      }
    }, ms);
    this.saveTimers.set(run.id, timer);
    return timer;
  }

  /** Told when a run cannot be saved, once, and without `error` when it is saved again. */
  onUnsaved?: (run: WorkflowRun, error?: Error) => void;
  private unsaved = new Map<string, WorkflowRun>();

  // ---------- client operations, kept with the runs they changed ----------
  /*
   * A client operation (`op`, see opLog.ts) that changes a run is recorded in that run's own run.json, with its answer
   * once it is done, in the same write as the change. The hub's operation log is a second file written after it: if
   * the hub stops between the two, a resend of the operation finds it here and gets its answer instead of running again
   * (a message added twice, a run started twice).
   */
  private activeOps = new Map<string, Set<WorkflowRun>>();
  private opIndex = new Map<string, NonNullable<WorkflowRun['ops']>[number]>();

  /** An operation starts: the runs saved while it runs (within its request) are the ones it changed. */
  beginOp(op: string): void {
    this.activeOps.set(op, new Set());
  }

  /**
   * It ended: its answer (or error) goes into each run it changed, saved with the change. Answers too large to keep are
   * left out (a resend is then refused as already done, not run again).
   */
  endOp(op: string, result: { value?: unknown; error?: string }): void {
    const runs = this.activeOps.get(op);
    this.activeOps.delete(op);
    if (!runs?.size) return;
    // Kept as a copy, never the live object: an answer that is a workflow (workflows.resumeInterrupted answers with the
    // run itself) would otherwise be stored inside its own record, a cycle no write or reply can serialize. A workflow is
    // kept as a reference to it, answered on replay with the workflow as it is then.
    const v = result.value;
    let json: string | undefined;
    if (result.error === undefined) {
      try {
        json = JSON.stringify(isRun(v) ? { $run: v.id } : (v ?? null));
      } catch {
        json = undefined; // not serializable: done, its answer not kept
      }
    }
    const kept = json !== undefined && json.length <= OP_RESULT_MAX;
    for (const run of runs) {
      const entry = run.ops?.find((o) => o.op === op);
      if (!entry) continue;
      entry.done = true;
      if (result.error !== undefined) entry.error = result.error.slice(0, 500);
      else if (kept) entry.result = JSON.parse(json!);
      this.opIndex.set(op, entry);
      this.save(run);
    }
  }

  /** What a run records of an operation (done or cut off), for a resend the operation log does not know. */
  appliedOp(op: string): NonNullable<WorkflowRun['ops']>[number] | undefined {
    const o = this.opIndex.get(op);
    return o && Date.now() - o.at < OP_KEEP_MS ? o : undefined;
  }

  /** Whether what this operation changed is not on disk yet (its save failed). */
  unsavedOp(op: string): boolean {
    return [...this.unsaved.values()].some((run) => run.ops?.some((o) => o.op === op));
  }

  private markOp(run: WorkflowRun) {
    const op = requestContext.getStore()?.op;
    const runs = op ? this.activeOps.get(op) : undefined;
    if (!op || !runs || runs.has(run)) return;
    runs.add(run);
    const now = Date.now();
    const list = (run.ops ?? []).filter((o) => now - o.at < OP_KEEP_MS && o.op !== op).slice(-(OP_MAX_PER_RUN - 1));
    const entry = { op, at: now };
    run.ops = [...list, entry];
    this.opIndex.set(op, entry);
  }

  /** Runs changed but not written yet (their save is still waiting). */
  private waiting = new Map<string, WorkflowRun>();

  /**
   * Write now every run whose save is waiting. Before an operation is answered (and kept as done): what the user was
   * told happened must be on disk, so a hub that stops right after loses nothing a repeat of the operation would not
   * bring back. A save that fails is no failure of the operation: what it did stands, and the conversation says that it is
   * not saved. (One known not to be saved is not waiting here: it has its own next try.)
   */
  flush(): void {
    for (const run of [...this.waiting.values()]) {
      try {
        this.saveNow(run);
      } catch {
        // told and tried again (saveNow)
      }
    }
  }

  /**
   * Throws when it cannot be written (a full disk, say): it is told then (onUnsaved), and tried again until it is.
   * `closing`: also after freeze(), for what git has already done for this run, or one that had ended before it.
   */
  saveNow(run: WorkflowRun, closing = false): void {
    this.markOp(run);
    if (this.frozen && !closing) return;
    clearTimeout(this.saveTimers.get(run.id));
    this.saveTimers.delete(run.id);
    this.waiting.delete(run.id);
    try {
      this.write(run);
    } catch (e) {
      this.saveLater(run, this.retryMs).unref();
      if (!this.unsaved.has(run.id)) {
        this.unsaved.set(run.id, run);
        this.onUnsaved?.(run, e as Error);
      }
      throw e;
    }
    if (this.unsaved.delete(run.id)) this.onUnsaved?.(run);
  }

  private write(run: WorkflowRun): void {
    fs.mkdirSync(this.runDir(run.id), { recursive: true });
    const file = path.join(this.runDir(run.id), 'run.json');
    const text = JSON.stringify(run);
    const stage = JSON.stringify([run.status, run.endedAt, ...Object.values(run.stages ?? {}).map((st) => [st?.status, st?.rounds?.length]), KEPT(run)]);
    if (this.lastStage.get(run.id) === stage) {
      fs.writeFileSync(file + '.tmp', text);
      renameOver(file + '.tmp', file);
      return;
    }
    // Another stage, round or state, the end, or what must not be lost: onto the disk now, with a copy that the saves until the next one leave alone.
    try {
      writeAtomic(path.join(this.runDir(run.id), 'run.prev.json'), text);
    } catch {
      // only a spare: the record itself is what must be saved
    }
    writeAtomic(file, text);
    this.lastStage.set(run.id, stage);
  }

  /** Each run's stages, rounds, state and KEPT as last put onto the disk with its copy. */
  private lastStage = new Map<string, string>();

  /** App shutdown: write what is waiting to be saved, then keep the files as they are. */
  freeze(runs: WorkflowRun[]): void {
    for (const r of runs) {
      try {
        if (this.saveTimers.has(r.id)) this.saveNow(r);
      } catch {
        // what is on disk stays as it is, and so do the others
      }
    }
    this.frozen = true;
  }

  appendEvent(runId: string, agentId: string, e: AgentEvent, isUpdate: boolean): void {
    const key = `${runId}/${agentId}`;
    const dir = path.join(this.runDir(runId), 'events');
    const file = path.join(dir, `${agentId}.jsonl`);
    let list = this.events.get(key);
    let start = '';
    if (!list) {
      // Goes on after what is saved; a line a crash cut short is ended first, so the new one is not glued to it.
      list = this.getEvents(runId, agentId);
      this.events.set(key, list);
      if (list.length && !readText(file).endsWith('\n')) start = '\n';
    }
    if (isUpdate) {
      const i = list.findIndex((x) => x.seq === e.seq);
      if (i >= 0) list[i] = { ...e };
    } else list.push({ ...e });
    fs.mkdirSync(dir, { recursive: true });
    const line = start + JSON.stringify(e) + '\n';
    const written = (this.writing.get(key) ?? Promise.resolve()).then(() => new Promise<void>((done) => fs.appendFile(file, line, () => done())));
    this.writing.set(key, written);
    void written.then(() => this.writing.get(key) === written && this.writing.delete(key));
  }

  /** The record lines still being written, by agent: one after another (a step and its end are two lines of one number, and the later one counts). */
  private writing = new Map<string, Promise<void>>();

  /** Aivenue is closing: the lines being written are on disk. Two seconds at most, for a disk that does not answer. */
  async eventsWritten(): Promise<void> {
    const until = Date.now() + 2000;
    while (this.writing.size && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  }

  getEvents(runId: string, agentId: string): AgentEvent[] {
    if (!SAFE_ID.test(runId) || !SAFE_ID.test(agentId)) return [];
    const key = `${runId}/${agentId}`;
    const mem = this.events.get(key);
    if (mem) return mem;
    const bySeq = new Map<number, AgentEvent>();
    let lost = 0;
    let at: number | undefined;
    for (const line of readText(path.join(this.runDir(runId), 'events', `${agentId}.jsonl`)).split('\n')) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as AgentEvent;
        bySeq.set(e.seq, e);
        if (!lost) at = e.ts + 1;
      } catch {
        lost++;
      }
    }
    // Said in the record itself, right after the last line before the first one lost. (An agent's own events start at 1.)
    if (lost) bySeq.set(0, { seq: 0, ts: at ?? [...bySeq.values()][0]?.ts ?? Date.now(), kind: 'info', text: L(`這份紀錄有 ${lost} 行讀不出來，已略過`, `${lost} line(s) of this record could not be read and were left out`) });
    return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  }

  /** Free in-memory event lists of a finished run (they stay on disk). */
  release(runId: string): void {
    for (const k of [...this.events.keys()]) if (k.startsWith(runId + '/')) this.events.delete(k);
  }

  /**
   * Puts the records of these runs away: all of them, or none (it throws then). Their folders are renamed, which Windows
   * refuses while another program has a file in one of them open (tried for a second). From then on they are deleted:
   * what Aivenue does not come to remove (clear) goes at a later start (putAwayBefore).
   */
  async putAway(ids: string[]): Promise<void> {
    for (const until = Date.now() + 1000; ; await new Promise((r) => setTimeout(r, 100))) {
      try {
        this.renameAll(ids);
        break;
      } catch (e) {
        if (Date.now() > until) throw e;
      }
    }
    for (const id of ids) {
      this.release(id);
      // A save still waiting would write the run back after it was deleted.
      clearTimeout(this.saveTimers.get(id));
      this.saveTimers.delete(id);
      this.waiting.delete(id);
      this.unsaved.delete(id);
      this.lastStage.delete(id);
      this.damaged.delete(id);
    }
  }

  /** Removes the records of a run put away. Not `whole`: something else of it is still there, and the empty folder stays to say so at a later start. */
  clear(id: string, whole = true): void {
    const dir = path.join(this.runsDir, GONE + id);
    try {
      for (const f of whole ? [''] : fs.readdirSync(dir)) fs.rmSync(path.join(dir, f), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      // a program has one of them open: at a later start
    }
  }

  /** Runs put away of which something is left, with the record as long as it is there. */
  putAwayBefore(): { id: string; run?: WorkflowRun }[] {
    return fs.readdirSync(this.runsDir).flatMap((f) => {
      const id = f.slice(GONE.length);
      if (!f.startsWith(GONE) || fs.existsSync(path.join(this.runsDir, id))) return [];
      try {
        return [{ id, run: JSON.parse(fs.readFileSync(path.join(this.runsDir, f, 'run.json'), 'utf8')) }];
      } catch {
        return [{ id }];
      }
    });
  }

  /** A deletion was refused, but this folder could not get its name back then: the run went on in a new one, where what it held belongs. */
  private bringBack(id: string): void {
    const [from, to] = [path.join(this.runsDir, GONE + id), path.join(this.runsDir, id)];
    if (!fs.existsSync(to)) return;
    try {
      for (const f of fs.readdirSync(from)) if (!fs.existsSync(path.join(to, f))) fs.renameSync(path.join(from, f), path.join(to, f));
      fs.rmSync(from, { recursive: true, force: true });
    } catch {
      // at the next start
    }
  }

  /** Renames these runs' folders, or none of them. (A run may have none: it was never saved.) */
  private renameAll(ids: string[]) {
    const moved: string[] = [];
    try {
      for (const id of ids) {
        if (!fs.existsSync(this.runDir(id))) continue;
        fs.renameSync(this.runDir(id), path.join(this.runsDir, GONE + id));
        moved.push(id);
      }
    } catch (e) {
      // (A backup or a virus scanner may be reading them just now: waited for.)
      for (const id of moved) renameOver(path.join(this.runsDir, GONE + id), this.runDir(id));
      throw e;
    }
  }

  static summary(run: WorkflowRun): WorkflowSummary {
    const waiting = run.pending && !run.pending.auto ? (run.pending.question ? 'question' : 'decision') : run.status === 'waiting_human' ? 'decision' : run.status === 'running' && run.approvals?.length ? 'approval' : undefined;
    const resumesAt = waiting ? undefined : resetsAt(run);
    const processes = run.processes?.filter((p) => p.alive !== false && !p.endedAt).length;
    return { id: run.id, threadId: run.config.threadId ?? run.id, replacedBy: run.replacedBy, title: run.config.title, status: run.status, createdAt: run.createdAt, updatedAt: run.updatedAt, cwd: run.worktree?.origCwd ?? run.config.cwd, ...(waiting ? { waiting } : {}), ...(resumesAt ? { resumesAt } : {}), ...(run.worktree?.state === 'active' ? { copyLeft: true } : {}), ...(run.worktree?.filesLeft ? { filesLeft: true } : {}), ...(processes ? { processes } : {}) };
  }

  /** Throws when they cannot be read now (readWhole). */
  loadPresets(): WorkflowPreset[] {
    return readWhole<WorkflowPreset[]>(this.presetsFile, Array.isArray) ?? [];
  }

  savePresets(presets: WorkflowPreset[]): void {
    writeAtomic(this.presetsFile, JSON.stringify(presets, null, 2));
  }
}
