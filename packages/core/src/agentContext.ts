import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ProviderSpec } from './types';
import { childEnv, resolveCommand, spawnResolved, specCommand } from './proc';
import { accountEnv } from './providers/registry';

/**
 * How full an agent's own conversation is, and compacting it from outside, for the CLIs that allow it.
 * Claude Code and OpenCode report the size in their output (see the parsers); Codex keeps it in its rollout file
 * and compacts through `codex app-server`.
 */

/** Rough token count: about 4 characters per token for Latin text, about 1 per character for CJK. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const cjk = (text.match(/[　-鿿가-힯＀-￯]/g) ?? []).length;
  return Math.ceil(cjk + (text.length - cjk) / 4);
}

const codexHome = (spec: ProviderSpec) => accountEnv(spec).CODEX_HOME ?? process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex');

/** The rollout file of a Codex thread: sessions/YYYY/MM/DD/rollout-…-<threadId>.jsonl, newest days first. */
function codexRollout(home: string, threadId: string): string | undefined {
  const root = path.join(home, 'sessions');
  const dirs = (p: string) => {
    try {
      return fs.readdirSync(p).filter((n) => /^\d+$/.test(n)).sort().reverse();
    } catch {
      return [];
    }
  };
  let checked = 0;
  for (const y of dirs(root))
    for (const m of dirs(path.join(root, y)))
      for (const d of dirs(path.join(root, y, m))) {
        if (++checked > 120) return undefined;
        const dir = path.join(root, y, m, d);
        const hit = fs.readdirSync(dir).find((f) => f.endsWith(`${threadId}.jsonl`));
        if (hit) return path.join(dir, hit);
      }
  return undefined;
}

/** Codex's latest context reading for a thread: tokens of the last model call, the model's window, and the model. */
export function codexContext(spec: ProviderSpec, threadId: string): { used?: number; window?: number; model?: string } | undefined {
  const file = codexRollout(codexHome(spec), threadId);
  if (!file) return undefined;
  // The reading is near the end; the file can be large, so read only its tail.
  const size = fs.statSync(file).size;
  const fd = fs.openSync(file, 'r');
  try {
    const len = Math.min(size, 512 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    // Each turn starts with its turn_context, which names the model it runs (its own default when none was given).
    let model: string | undefined;
    for (const line of [...lines].reverse()) {
      if (!line.includes('"turn_context"')) continue;
      try {
        model = JSON.parse(line).payload?.model;
        if (model) break;
      } catch {
        // a line cut by the tail read
      }
    }
    for (const line of lines.filter((l) => l.includes('"token_count"')).reverse()) {
      try {
        const info = JSON.parse(line).payload?.info;
        if (info) return { used: info.last_token_usage?.input_tokens, window: info.model_context_window, model };
      } catch {
        // a line cut by the tail read
      }
    }
    return model ? { model } : undefined;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * What each model call of a Codex turn read (new and cached input), in order, from its rollout file: its output gives only
 * the turn's total. `since`: when the turn started; without it the whole conversation. Every call raises the running
 * total; an entry that leaves it as it was only brings the rate limits, or a compaction.
 */
export async function codexCalls(spec: ProviderSpec, threadId: string, since?: number): Promise<number[]> {
  const file = codexRollout(codexHome(spec), threadId);
  if (!file) return [];
  const calls: number[] = [];
  let total: string | undefined;
  // Line by line: the file holds every tool's output, and the turn may be longer than any fixed part of its end.
  for await (const line of (await fs.promises.open(file)).readLines()) {
    if (!line.includes('"token_count"')) continue;
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    const info = e.payload?.type === 'token_count' ? e.payload.info : undefined;
    const sum = info?.total_token_usage && JSON.stringify(info.total_token_usage);
    if (!sum || sum === total) continue;
    total = sum;
    if (since === undefined || Date.parse(e.timestamp) >= since) calls.push(info.last_token_usage?.input_tokens);
  }
  return calls;
}

/**
 * The model an OpenCode session used ("provider/model"), from `opencode session export` (older CLIs: `opencode
 * export`): its JSON output has no model, so a session on OpenCode's own default would otherwise show none.
 */
export function opencodeModel(spec: ProviderSpec, sessionId: string, cwd: string, timeoutMs = 20000): Promise<string | undefined> {
  const cmd = resolveCommand(specCommand(spec));
  if (!cmd || !/^[\w-]+$/.test(sessionId)) return Promise.resolve(undefined);
  const run = (args: string[]) =>
    new Promise<string>((resolve) => {
      let out = '';
      const child = spawnResolved(cmd, args, { cwd, env: childEnv({ ...(spec.run.env ?? {}), ...accountEnv(spec) }), stdio: ['ignore', 'pipe', 'ignore'] });
      const timer = setTimeout(() => child.kill(), timeoutMs);
      // Decoded as a stream: a character split between two chunks stays whole.
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (d: string) => (out += d));
      child.on('error', () => (clearTimeout(timer), resolve('')));
      child.on('close', () => (clearTimeout(timer), resolve(out)));
    });
  const pick = (text: string): string | undefined => {
    const start = text.indexOf('{');
    if (start < 0) return undefined;
    let data: any;
    try {
      data = JSON.parse(text.slice(start));
    } catch {
      return undefined;
    }
    // New CLIs: info.model { id, providerID }; older ones: messages[].info { providerID, modelID }.
    const m = data?.info?.model;
    if (m?.id) return m.providerID ? `${m.providerID}/${m.id}` : m.id;
    for (const msg of [...(data?.messages ?? [])].reverse()) {
      const i = msg?.info ?? msg;
      if (i?.model?.id) return i.model.providerID ? `${i.model.providerID}/${i.model.id}` : i.model.id;
      if (i?.modelID) return i.providerID ? `${i.providerID}/${i.modelID}` : i.modelID;
    }
    return undefined;
  };
  return run(['session', 'export', sessionId]).then(async (out) => pick(out) ?? pick(await run(['export', sessionId])));
}

/** Compact a Codex thread with app-server's thread/compact/start; resolves when the compaction turn completes. */
export function compactCodexThread(spec: ProviderSpec, threadId: string, timeoutMs = 300000): Promise<void> {
  const cmd = resolveCommand(specCommand(spec));
  if (!cmd) return Promise.reject(new Error('codex not found'));
  return new Promise((resolve, reject) => {
    const child = spawnResolved(cmd, ['app-server'], { env: childEnv(accountEnv(spec)), stdio: ['pipe', 'pipe', 'ignore'] });
    let settled = false;
    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(() => done(new Error('Codex compaction timed out')), timeoutMs);
    // app-server may exit before reading (old CLI, not logged in): the write fails with EPIPE, handled by `exit`.
    child.stdin?.on('error', () => undefined);
    const send = (m: unknown) => child.stdin?.write(JSON.stringify(m) + '\n');
    let started = false;
    let buf = '';
    child.on('error', (e) => done(e));
    child.on('exit', () => done(started ? undefined : new Error('codex app-server exited')));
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
          send({ id: 2, method: 'thread/resume', params: { threadId } });
        } else if (m.id === 2) {
          if (m.error) return done(new Error(m.error.message ?? 'thread/resume failed'));
          send({ id: 3, method: 'thread/compact/start', params: { threadId } });
        } else if (m.id === 3) {
          if (m.error) return done(new Error(m.error.message ?? 'thread/compact/start failed'));
          started = true;
        } else if (started && (m.method === 'turn/completed' || m.method === 'thread/compacted')) {
          done();
        }
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'aivenue', title: 'Aivenue', version: '0.4.3' } } });
  });
}
