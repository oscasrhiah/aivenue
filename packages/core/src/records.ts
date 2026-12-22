import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AgentEvent, AgentRunInfo, EvidenceStamp, Handoff, PhaseKey, Round, WorkflowRun } from './types';
import { snapshot } from './outputs';
import { issueKey } from './router';

/** Files that do not change what a test or review measured (Aivenue's own folder, generated graphs). */
const NOT_CODE = /^(\.aivenue|graphify-out|\.codegraph)([\\/]|$)/;

/**
 * Which version of the work a result applies to: git commit (if any), a hash of every file's path, size and
 * modification time, the environment, and the data files the plan names.
 */
export function evidenceStamp(cwd: string, dataPaths: string[] = []): EvidenceStamp {
  return { at: Date.now(), commit: gitHead(cwd), treeHash: treeHash(cwd), env: environment(), data: dataPaths.length ? dataStamp(cwd, dataPaths) : undefined };
}

export function treeHash(cwd: string): string {
  return treeScan(cwd).hash;
}

/** The tree hash, and whether every file was looked at (a very large tree is cut off: its hash then vouches for nothing). */
export function treeScan(cwd: string, maxFiles?: number): { hash: string; complete: boolean } {
  const snap = snapshot(cwd, maxFiles);
  const h = createHash('sha1');
  for (const [p, st] of [...snap.files].sort(([a], [b]) => a.localeCompare(b))) if (!NOT_CODE.test(p)) h.update(`${p}\0${st.size}\0${Math.round(st.mtimeMs)}\n`);
  return { hash: h.digest('hex').slice(0, 16), complete: !snap.truncated && !snap.unreadable };
}

function gitHead(cwd: string): string | undefined {
  try {
    return execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 5000 }).trim() || undefined;
  } catch {
    return undefined;
  }
}

/** The parts of the environment that change results: OS, runtimes, and the active Python / conda environment. */
function environment(): Record<string, string> {
  const env: Record<string, string> = { os: `${process.platform}-${process.arch}`, node: process.versions.node };
  for (const k of ['CONDA_DEFAULT_ENV', 'VIRTUAL_ENV', 'CUDA_VISIBLE_DEVICES']) if (process.env[k]) env[k] = process.env[k]!;
  return env;
}

/** Size and modification time of every data file (folders walked, up to 20 000 files). */
function dataStamp(cwd: string, paths: string[]): string {
  const h = createHash('sha1');
  let left = 20000;
  const walk = (abs: string, shown: string) => {
    if (left-- <= 0) return;
    let st: fs.Stats;
    try {
      st = fs.statSync(abs);
    } catch {
      h.update(`${shown}\0missing\n`);
      return;
    }
    if (!st.isDirectory()) return void h.update(`${shown}\0${st.size}\0${Math.round(st.mtimeMs)}\n`);
    for (const e of fs.readdirSync(abs).sort()) walk(path.join(abs, e), `${shown}/${e}`);
  };
  for (const p of paths) walk(path.resolve(cwd, p), p);
  return h.digest('hex').slice(0, 16);
}

/**
 * Mark reviews and verifications measured on another version as stale (they need checking again): the code or its
 * dependency files changed (the tree), the data the goal names changed, or the environment (OS, runtime, Python / conda
 * environment, visible GPUs) is not the same. Returns how many were newly marked.
 */
export function markStale(run: WorkflowRun, now: Pick<EvidenceStamp, 'treeHash' | 'data' | 'env'>): number {
  let n = 0;
  const differs = (e: EvidenceStamp) => e.treeHash !== now.treeHash || (e.data ?? '') !== (now.data ?? '') || JSON.stringify(e.env) !== JSON.stringify(now.env);
  for (const stage of [run.stages.plan, run.stages.implement, run.stages.verify]) {
    for (const r of stage?.rounds ?? []) {
      for (const res of [r.review, r.verification] as ({ evidence?: EvidenceStamp; stale?: boolean } | undefined)[]) {
        if (res?.evidence && !res.stale && differs(res.evidence) && stage !== run.stages.plan) {
          res.stale = true;
          n++;
        }
      }
    }
  }
  return n;
}

// ---------- hand-off summaries ----------

/** A round's hand-off, built from its structured results (no model call): facts, decisions, open issues, links. */
export function buildHandoff(run: WorkflowRun, stage: PhaseKey, r: Round): Handoff {
  const facts: string[] = [];
  const decisions: string[] = [];
  const open: string[] = [];
  const links: Handoff['links'] = [];
  if (r.authorAgentId) links.push({ agentId: r.authorAgentId, label: 'author' });
  if (r.reviewerAgentId) links.push({ agentId: r.reviewerAgentId, label: stage === 'verify' ? 'verifier' : 'reviewer' });
  if (r.submission?.summary) facts.push(`submitted: ${r.submission.summary.slice(0, 300)}`);
  if (r.review) {
    (r.review.verdict === 'approve' ? decisions : facts).push(`review ${r.review.verdict}: ${r.review.summary.slice(0, 300)}`);
    for (const i of r.review.issues) {
      open.push(`${i.id} [${i.severity}] ${i.title}`);
      links.push({ issueId: i.id, agentId: r.reviewerAgentId, label: i.id });
    }
  }
  if (r.verification) {
    for (const m of r.verification.metrics) (m.met ? facts : open).push(`metric ${m.id}: ${m.value} (${m.met ? 'met' : 'not met'}) — ${m.evidence.slice(0, 200)}`);
    for (const i of r.verification.issues) {
      open.push(`${i.id} [${i.severity}] ${i.title}`);
      links.push({ issueId: i.id, agentId: r.reviewerAgentId, label: i.id });
    }
  }
  for (const d of r.submission?.openDecisions ?? []) (d.status === 'decided' ? decisions : open).push(`${d.id} [${d.status === 'decided' ? `decided by ${d.decidedBy}` : 'open decision, for the user'}] ${d.question.slice(0, 300)}`);
  if (r.route) decisions.push(`routed to ${r.route.to}: ${r.route.reason}`);
  const since = Math.min(...[r.authorAgentId, r.reviewerAgentId].map((id) => (id ? (run.agents[id]?.startedAt ?? Infinity) : Infinity)));
  for (const n of run.notes ?? []) if (n.kind === 'decision' && n.ts >= since) decisions.push(n.text.slice(0, 300));
  return { ts: Date.now(), stage, round: r.n, facts, decisions, open, links };
}

// ---------- search ----------

export interface RecordHit {
  agentId?: string;
  role?: string;
  stage?: string;
  round?: number;
  seq?: number;
  kind: string;
  text: string;
}

export interface RecordQuery {
  q?: string;
  role?: string;
  agentId?: string;
  stage?: string;
  round?: number;
  file?: string;
  issueId?: string;
  limit?: number;
}

/**
 * Search a run's records — every agent's messages, tool calls and output, shared notes, reviews and verifications —
 * by text and by role, agent, stage, round, file or issue id. Several words match in any order: records with all of
 * them first, else those with the most; notes and issues before raw output, newer before older.
 */
export function searchRecords(run: WorkflowRun, eventsOf: (agentId: string) => AgentEvent[], q: RecordQuery): RecordHit[] {
  const needle = q.q?.trim().toLowerCase();
  const words = [...new Set((needle ?? '').split(/\s+/).filter(Boolean))];
  const file = q.file?.replace(/\\/g, '/').toLowerCase();
  const issue = q.issueId?.toLowerCase();
  const found: { hit: RecordHit; words: number; boost: number; ts: number }[] = [];
  // How many of the words it has (0 = no match); the filters must all hold.
  const score = (text: string) => {
    const t = text.toLowerCase();
    if (file && !t.replace(/\\/g, '/').includes(file)) return 0;
    if (issue && !t.includes(issue)) return 0;
    if (!words.length) return 1;
    if (t.includes(needle!)) return words.length + 1;
    return words.filter((w) => t.includes(w)).length;
  };
  const add = (hit: Omit<RecordHit, 'text'>, text: string, boost: number, ts: number) => {
    const n = score(text);
    if (n) found.push({ hit: { ...hit, text: snippet(text, words.find((w) => text.toLowerCase().includes(w)) ?? needle) }, words: n, boost, ts });
  };
  // One that answered in a role's place counts as that role.
  const roleOf = (a: AgentRunInfo) => a.answersAs ?? a.role;
  const agentOk = (a: AgentRunInfo) => (!q.role || roleOf(a) === q.role) && (!q.agentId || a.id === q.agentId) && (!q.stage || a.stage === q.stage) && (!q.round || a.round === q.round);
  for (const a of Object.values(run.agents)) {
    if (!agentOk(a)) continue;
    for (const e of eventsOf(a.id)) {
      if (!['tool', 'message', 'error', 'info'].includes(e.kind)) continue;
      const text = e.kind === 'tool' ? `${e.tool?.name ?? ''} ${e.tool?.title ?? ''}\n${e.tool?.input ?? ''}\n${e.tool?.output ?? ''}` : (e.text ?? '');
      if (text) add({ agentId: a.id, role: roleOf(a), stage: a.stage, round: a.round, seq: e.seq, kind: e.kind === 'tool' ? `tool:${e.tool?.name ?? ''}` : e.kind }, text, e.kind === 'message' ? 1 : 0, e.ts);
    }
  }
  for (const n of run.notes ?? []) {
    const a = run.agents[n.agentId];
    if (a && !agentOk(a)) continue;
    add({ agentId: n.agentId, role: a?.role, stage: a?.stage, round: a?.round, kind: `note${n.kind ? `:${n.kind}` : ''}` }, n.text, 2, n.ts);
  }
  for (const m of run.messages ?? []) {
    const a = run.agents[m.from];
    if (a && agentOk(a)) add({ agentId: m.from, role: roleOf(a), stage: a.stage, round: a.round, kind: `message:${m.replyTo ? 'answer' : m.kind}` }, m.text, 2, m.ts);
  }
  for (const [key, st] of Object.entries(run.stages)) {
    if (!st || (q.stage && q.stage !== key)) continue;
    for (const r of st.rounds) {
      if (q.round && q.round !== r.n) continue;
      for (const i of [...(r.review?.issues ?? []), ...(r.verification?.issues ?? [])]) {
        const text = `${i.id} [${i.severity}] ${i.title}${i.location ? ` (${i.location})` : ''}${i.detail ? `\n${i.detail}` : ''}`;
        add({ agentId: r.reviewerAgentId, stage: key, round: r.n, kind: 'issue' }, text, 2, 0);
      }
    }
  }
  // All the words when some record has them all; otherwise the closest ones.
  const best = Math.max(0, ...found.map((f) => f.words));
  const keep = best >= words.length ? found.filter((f) => f.words >= words.length) : found;
  keep.sort((x, y) => y.words - x.words || y.boost - x.boost || y.ts - x.ts);
  return keep.slice(0, Math.max(1, Math.min(q.limit ?? 50, 200))).map((f) => f.hit);
}

function snippet(text: string, needle?: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (!needle) return flat.slice(0, 240);
  const i = flat.toLowerCase().indexOf(needle);
  const start = Math.max(0, i - 80);
  return (start ? '…' : '') + flat.slice(start, start + 240) + (flat.length > start + 240 ? '…' : '');
}

/** Every issue across the run's reviews and verifications, newest last, keyed by identity (for "same issue" checks). */
export function issueHistory(rounds: Round[]): Map<string, number> {
  const seen = new Map<string, number>();
  for (const r of rounds) for (const i of [...(r.review?.issues ?? []), ...(r.verification?.issues ?? [])]) seen.set(issueKey(i), (seen.get(issueKey(i)) ?? 0) + 1);
  return seen;
}
