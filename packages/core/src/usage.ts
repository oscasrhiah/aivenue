import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ProviderSpec, ProviderUsage, TokenUsage, UsageTotals } from './types';
import { childEnv, resolveCommand, spawnResolved, specCommand } from './proc';
import { accountEnv } from './providers/registry';
import type { AntigravityQuota } from './antigravityQuota';
import { classifyFailure } from './failures';
import { L } from './i18n';
import { readClaudeQuota } from './claudeQuota';
import { readCopilotQuota } from './copilotQuota';
import { SharedJson } from './sharedFile';

interface Stored {
  /** providerId -> YYYY-MM-DD -> totals */
  days: Record<string, Record<string, UsageTotals>>;
  /** providerId -> YYYY-MM-DD -> model -> totals ("" = the CLI's own default model) */
  models: Record<string, Record<string, Record<string, UsageTotals>>>;
  /** The per-model numbers were rebuilt once from the saved conversations (they predate per-model counting). */
  modelsBackfilled?: boolean;
  limits: Record<string, { at: number; message: string }>;
}

const none = (): Stored => ({ days: {}, models: {}, limits: {} });

const empty = (): UsageTotals => ({ runs: 0, input: 0, output: 0, cached: 0, costUsd: 0, errors: 0 });

function add(a: UsageTotals, b: UsageTotals): UsageTotals {
  return { runs: a.runs + b.runs, input: a.input + b.input, output: a.output + b.output, cached: a.cached + b.cached, costUsd: a.costUsd + b.costUsd, errors: a.errors + b.errors };
}

/** Add what a hub counted to the saved counts, in place; of the limits hit, the latest stays. */
function count(to: Stored, more: Stored) {
  for (const [p, days] of Object.entries(more.days)) for (const [d, t] of Object.entries(days)) (to.days[p] ??= {})[d] = add(to.days[p][d] ?? empty(), t);
  for (const [p, days] of Object.entries(more.models))
    for (const [d, models] of Object.entries(days))
      for (const [m, t] of Object.entries(models)) {
        const at = ((to.models[p] ??= {})[d] ??= {});
        at[m] = add(at[m] ?? empty(), t);
      }
  for (const [p, l] of Object.entries(more.limits)) if (l.at >= (to.limits[p]?.at ?? 0)) to.limits[p] = l;
}

function day(ts = Date.now()): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

type QuotaWindow = NonNullable<ProviderUsage['official']>['windows'][number];

/** Names one quota window of an account, for the usage caps the user sets per window ("10080:" = the weekly one). */
export function quotaWindowKey(w: Pick<QuotaWindow, 'minutes' | 'label' | 'id'>): string {
  return `${w.minutes}:${w.id ?? w.label ?? ''}`;
}

/** "5 小時額度", "每週額度", "每月額度" or the window's own label (a model). */
export function quotaWindowName(w: Pick<QuotaWindow, 'minutes' | 'label'>): string {
  if (w.label) return w.label;
  const m = w.minutes;
  const zh = m >= 40000 ? '每月' : m >= 10080 ? '每週' : m >= 1440 ? `${Math.round(m / 1440)} 天` : `${Math.round(m / 60)} 小時`;
  const en = m >= 40000 ? 'monthly' : m >= 10080 ? 'weekly' : m >= 1440 ? `${Math.round(m / 1440)}-day` : `${Math.round(m / 60)}-hour`;
  return L(`${zh}額度`, `${en} limit`);
}

/** Messages CLIs print when a plan/rate limit is reached. */
export const LIMIT_PATTERN = /usage limit|rate[ _-]?limit|quota|429|resource[_ ]exhausted|too many requests|limit reached|exceeded your|額度|配額/i;

/** What is counted is saved a second later, together. */
const SAVE_MS = 1000;

/** Tracks token usage of every agent run (per provider, per day) plus limit hits and official quotas. */
export class UsageTracker {
  private file: SharedJson<Stored>;
  /** What this hub counted since it last saved. The other hub counts into the same file: this is added to it, never written over it. */
  private added = none();
  private timer?: NodeJS.Timeout;
  /** Until the next save: longer after one that was refused, so that waiting for a lock somebody keeps does not hold up everything else each second. */
  private wait = SAVE_MS;
  private official = new Map<string, { value: ProviderUsage['official']; readAt: number; error?: string }>();
  /** Reads Antigravity's quota from Google once the user connected an account. */
  antigravity?: AntigravityQuota;
  /** The GitHub sign-in token (gh), for Copilot's quota. */
  githubToken?: () => Promise<string | undefined>;

  constructor(dataDir: string, private onChange: () => void) {
    this.file = new SharedJson<Stored>(path.join(dataDir, 'usage.json'), (raw) => ({ ...raw, days: raw.days ?? {}, models: raw.models ?? {}, limits: raw.limits ?? {} }), 0);
    if (!this.file.get().modelsBackfilled) this.backfillModels(path.join(dataDir, 'runs'));
  }

  private bucket(provider: string): UsageTotals {
    const p = (this.added.days[provider] ??= {});
    return (p[day()] ??= empty());
  }

  private modelBucket(provider: string, model: string | undefined, date = day(), to = this.added): UsageTotals {
    const d = ((to.models[provider] ??= {})[date] ??= {});
    return (d[model ?? ''] ??= empty());
  }

  /**
   * Per-model numbers for the last two weeks, from the agents of saved conversations (each keeps its provider, model
   * and token totals). Runs once: from then on every turn is counted per model as it happens.
   */
  private backfillModels(runsDir: string) {
    const since = Date.now() - 14 * 86400000;
    const found = none();
    try {
      for (const id of fs.readdirSync(runsDir)) {
        try {
          const file = path.join(runsDir, id, 'run.json');
          if (fs.statSync(file).mtimeMs < since) continue;
          const run = JSON.parse(fs.readFileSync(file, 'utf8')) as { agents?: Record<string, { provider: string; model?: string; startedAt?: number; tokens?: { input: number; output: number; cached: number } }> };
          for (const a of Object.values(run.agents ?? {})) {
            if (!a.startedAt || a.startedAt < since) continue;
            const b = this.modelBucket(a.provider, a.model, day(a.startedAt), found);
            b.runs++;
            b.input += a.tokens?.input ?? 0;
            b.output += a.tokens?.output ?? 0;
            b.cached += a.tokens?.cached ?? 0;
          }
        } catch {
          // a damaged or partly written conversation
        }
      }
    } catch {
      // no conversations yet
    }
    try {
      this.file.change((latest) => {
        // (Unless the other hub, started at the same time, already did.)
        if (!latest.modelsBackfilled) count(latest, found);
        latest.modelsBackfilled = true;
      });
    } catch {
      // the next start does it
    }
  }

  private changed() {
    this.timer ??= setTimeout(() => {
      this.flush();
      this.onChange();
    }, this.wait);
  }

  /** Save what is counted and not saved yet (also when the hub closes). */
  flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!Object.keys(this.added.days).length) return;
    try {
      this.file.change((latest) => count(latest, this.added));
      this.added = none();
      this.wait = SAVE_MS;
    } catch {
      // The other hub was saving, or the folder cannot be written: kept, and added with what is counted next.
      this.wait = 60 * SAVE_MS;
    }
  }

  recordRun(provider: string, model?: string) {
    this.bucket(provider).runs++;
    this.modelBucket(provider, model).runs++;
    this.changed();
  }

  recordUsage(provider: string, u: TokenUsage, model?: string) {
    for (const b of [this.bucket(provider), this.modelBucket(provider, model)]) {
      b.input += u.input ?? 0;
      b.output += u.output ?? 0;
      b.cached += u.cached ?? 0;
      b.costUsd += u.costUsd ?? 0;
    }
    this.changed();
  }

  recordError(provider: string, message: string) {
    this.bucket(provider).errors++;
    // (Claude Code names the plan's window: "You've hit your 5-hour limit".)
    if (LIMIT_PATTERN.test(message) || classifyFailure(message) === 'quota') this.added.limits[provider] = { at: Date.now(), message: message.slice(0, 400) };
    this.changed();
  }

  /**
   * Usage per provider. `refresh` re-reads official quotas now instead of using the last reading (≤ 2 min old); `last`
   * takes the last one however old (or the one under way), so nobody is asked for it.
   */
  async summary(specs: ProviderSpec[], o: { refresh?: boolean; last?: boolean } = {}): Promise<ProviderUsage[]> {
    const official = await Promise.all(specs.map((spec) => (spec.quota ? this.readOfficial(spec, o.refresh, o.last) : Promise.resolve(undefined))));
    return this.build(specs, official);
  }

  /** Same as summary(), with the last official quota reading (no CLI call) — for decisions that must be instant. */
  cachedSummary(specs: ProviderSpec[]): ProviderUsage[] {
    return this.build(
      specs,
      specs.map((s) => this.official.get(s.id)?.value),
    );
  }

  private build(specs: ProviderSpec[], official: ProviderUsage['official'][]): ProviderUsage[] {
    const today = day();
    const days: string[] = [];
    for (let i = 13; i >= 0; i--) days.push(day(Date.now() - i * 86400000));
    // The saved counts, the other hub's among them, and what is not saved yet.
    const counted = [this.file.get(1000), this.added];
    return specs.map((spec, i) => {
      const of = (d: string) => counted.reduce((sum, c) => add(sum, c.days[spec.id]?.[d] ?? empty()), empty());
      const daily = days.map((d) => ({ date: d, ...of(d) }));
      const last7 = daily.slice(-7).reduce((acc, d) => add(acc, d), empty());
      const limit = counted.map((c) => c.limits[spec.id]).reduce((a, b) => (b && b.at >= (a?.at ?? 0) ? b : a));
      // Per model: today and the last 7 days.
      const perModel = new Map<string, { today: UsageTotals; last7: UsageTotals }>();
      for (const d of days.slice(-7))
        for (const [model, t] of counted.flatMap((c) => Object.entries(c.models[spec.id]?.[d] ?? {}))) {
          const e = perModel.get(model) ?? { today: empty(), last7: empty() };
          e.last7 = add(e.last7, t);
          if (d === today) e.today = add(e.today, t);
          perModel.set(model, e);
        }
      const tokens = (t: UsageTotals) => t.input + t.output;
      const models = [...perModel].map(([model, v]) => ({ model, ...v })).sort((a, b) => tokens(b.last7) - tokens(a.last7) || b.last7.runs - a.last7.runs);
      return {
        providerId: spec.id,
        today: of(today),
        last7,
        daily,
        models: models.length ? models : undefined,
        // A limit hit older than a week is no longer interesting.
        limitHit: limit && Date.now() - limit.at < 7 * 86400000 ? limit : undefined,
        official: official[i],
        officialError: this.official.get(spec.id)?.error,
        checkedAt: Date.now(),
      };
    });
  }

  /** Quotas being read now. Who does not insist on a new reading gets this one (a page opened while the hub's first one runs). */
  private reading = new Map<string, Promise<ProviderUsage['official']>>();

  private async readOfficial(spec: ProviderSpec, refresh?: boolean, last?: boolean): Promise<ProviderUsage['official']> {
    const cached = this.official.get(spec.id);
    if (!refresh && cached && (last || Date.now() - cached.readAt < 120000)) return cached.value;
    const running = this.reading.get(spec.id);
    if (!refresh && running) return running;
    const mine = this.askOfficial(spec).finally(() => this.reading.get(spec.id) === mine && this.reading.delete(spec.id));
    this.reading.set(spec.id, mine);
    return mine;
  }

  private async askOfficial(spec: ProviderSpec): Promise<ProviderUsage['official']> {
    let value: ProviderUsage['official'];
    let error: string | undefined;
    if (spec.quota?.reader === 'antigravity') {
      value = await (this.antigravity?.read() ?? Promise.resolve(undefined)).catch((e) => ((error = (e as Error).message), undefined));
    } else if (spec.quota?.reader === 'claude') {
      value = await readClaudeQuota(accountEnv(spec).CLAUDE_CONFIG_DIR).catch((e) => ((error = (e as Error).message), undefined));
    } else if (spec.quota?.reader === 'copilot') {
      // The gh sign-in belongs to the main account; extra Copilot accounts have no token Aivenue can read.
      if (spec.accountOf) error = L('額外加入的 Copilot 帳號查不到官方額度：額度是用設定的 GitHub 區塊登入的帳號查詢的，只對應主帳號', "Extra Copilot accounts can't show the plan quota: it is read with the GitHub account signed in under the GitHub section of Settings, which is the main account");
      else value = await readCopilotQuota(await this.githubToken?.()).catch((e) => ((error = (e as Error).message), undefined));
    } else if (spec.quota?.reader === 'codex-sessions') {
      // Ask Codex for the live numbers; its session logs only change when Codex runs.
      value = (await readCodexQuotaLive(spec).catch(() => undefined)) ?? safe(() => readCodexQuota(accountEnv(spec).CODEX_HOME));
    }
    // (One that failed says nothing new: what was read last still holds, a usage cap on it too, until its windows reset.)
    if (error) value ??= this.official.get(spec.id)?.value;
    this.official.set(spec.id, { value, readAt: Date.now(), error });
    return value;
  }
}

const safe = <T>(fn: () => T): T | undefined => {
  try {
    return fn();
  } catch {
    return undefined;
  }
};

/** Live rate limits from `codex app-server` (JSON-RPC over stdio: initialize → account/rateLimits/read). */
function readCodexQuotaLive(spec: ProviderSpec): Promise<ProviderUsage['official']> {
  const cmd = resolveCommand(specCommand(spec));
  if (!cmd) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    // An extra account reads its own quota (its own CODEX_HOME).
    const child = spawnResolved(cmd, ['app-server'], { env: childEnv(accountEnv(spec)), stdio: ['pipe', 'pipe', 'ignore'] });
    const done = (v: ProviderUsage['official']) => {
      clearTimeout(timer);
      child.kill();
      resolve(v);
    };
    const timer = setTimeout(() => done(undefined), 15000);
    // app-server may exit before reading (old CLI, not logged in): the write fails with EPIPE, handled by `exit`.
    child.stdin?.on('error', () => undefined);
    const send = (m: unknown) => child.stdin?.write(JSON.stringify(m) + '\n');
    let buf = '';
    child.on('error', () => done(undefined));
    child.on('exit', () => done(undefined));
    // Decoded as a stream: a character split between two chunks stays whole.
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (d: string) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        let m: any;
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        if (m.id === 1) {
          send({ method: 'initialized' });
          send({ id: 2, method: 'account/rateLimits/read' });
        } else if (m.id === 2) {
          const rl = m.result?.rateLimits;
          if (!rl) return done(undefined);
          const windows: NonNullable<ProviderUsage['official']>['windows'] = [];
          for (const w of [rl.primary, rl.secondary]) {
            if (w && typeof w.usedPercent === 'number') windows.push({ minutes: Number(w.windowDurationMins) || 0, usedPercent: w.usedPercent, resetsAt: w.resetsAt ? Number(w.resetsAt) * 1000 : undefined });
          }
          const credits = (m.result?.rateLimitResetCredits?.credits ?? []).filter((c: any) => c.status === 'available').length;
          done({ plan: rl.planType ?? undefined, windows, updatedAt: Date.now(), source: 'codex-live', limitReached: !!rl.rateLimitReachedType, resetCredits: credits || undefined });
        }
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'aivenue', title: 'Aivenue', version: '0.1.0' } } });
  });
}

/** Newest file under dir (walking only the newest subdirectory at each level, e.g. sessions/YYYY/MM/DD). */
function newestFile(dir: string, depth: number): string | undefined {
  if (!fs.existsSync(dir)) return undefined;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  if (depth === 0) {
    return entries
      .filter((e) => e.isFile() && e.name.endsWith('.jsonl'))
      .map((e) => path.join(dir, e.name))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
  }
  const subs = entries.filter((e) => e.isDirectory()).map((e) => e.name).sort().reverse();
  for (const s of subs) {
    const f = newestFile(path.join(dir, s), depth - 1);
    if (f) return f;
  }
  return undefined;
}

/** Codex writes the plan's rate-limit windows into its session logs (~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl). */
function readCodexQuota(accountHome?: string): ProviderUsage['official'] {
  const home = accountHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const file = newestFile(path.join(home, 'sessions'), 3);
  if (!file) return undefined;
  const stat = fs.statSync(file);
  const size = Math.min(stat.size, 512 * 1024);
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(size);
  fs.readSync(fd, buf, 0, size, stat.size - size);
  fs.closeSync(fd);
  const lines = buf.toString('utf8').split('\n').reverse();
  for (const line of lines) {
    if (!line.includes('"rate_limits"')) continue;
    try {
      const ev = JSON.parse(line);
      const rl = ev.payload?.rate_limits ?? ev.rate_limits ?? ev.payload?.info?.rate_limits;
      if (!rl) continue;
      const windows: NonNullable<ProviderUsage['official']>['windows'] = [];
      for (const w of [rl.primary, rl.secondary]) {
        if (!w || typeof w.used_percent !== 'number') continue;
        windows.push({ minutes: Number(w.window_minutes) || 0, usedPercent: w.used_percent, resetsAt: w.resets_at ? Number(w.resets_at) * 1000 : undefined });
      }
      return { plan: rl.plan_type ?? undefined, windows, updatedAt: stat.mtimeMs, source: 'codex-sessions' };
    } catch {
      // partial first line of the tail buffer
    }
  }
  return undefined;
}
