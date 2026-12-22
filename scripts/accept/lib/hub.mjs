// For the acceptance checks: Aivenue's own hub from a built checkout, with its own data folder, and workflows whose only
// agent is the stand-in CLI beside this folder (stand-in.cjs). The user's ~/.aivenue is never used.
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const win = process.platform === 'win32';
const STAND_IN = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'stand-in.cjs');

/** Prints PASS / FAIL lines and counts the failures. */
export function report() {
  const r = { fails: 0, say: (ok, what, more = '') => (ok || r.fails++, console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${what}${more !== '' && more !== undefined ? ` (${more})` : ''}`), !!ok) };
  return r;
}

/** Waits until `fn` answers something true (its answer), at most `ms`; undefined after that. */
export async function until(fn, ms = 20_000, every = 250) {
  for (const end = Date.now() + ms; ; await sleep(every)) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return undefined;
  }
}

export const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};

/** A data folder whose only provider for the checks is the stand-in CLI. */
export function prepareHome(home, settings = {}) {
  fs.mkdirSync(home, { recursive: true });
  const spec = { id: 'standin', name: 'Stand-in', command: process.execPath, status: { ready: true }, run: { common: [[STAND_IN], ['--mcp-config', '{mcpConfigFile}']], prompt: 'stdin' }, output: 'codex-jsonl' };
  fs.writeFileSync(path.join(home, 'providers.json'), JSON.stringify({ providers: [spec], hidden: ['claude', 'codex', 'antigravity', 'opencode', 'qwen', 'copilot'], settings: {}, accounts: [] }));
  if (Object.keys(settings).length) fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify(settings));
}

/** Start the hub of a built checkout; `env` over the usual one. */
export function startHub(repo, home, logFile, env = {}) {
  const child = spawn(process.execPath, [path.join(repo, 'packages/desktop/dist/standalone.cjs')], { env: { ...process.env, AIVENUE_HOME: home, ...env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const log = fs.createWriteStream(logFile, { flags: 'a' });
  child.stderr.on('data', (d) => log.write(d));
  return new Promise((resolve, reject) => {
    let buf = '';
    child.stdout.on('data', (d) => {
      log.write(d);
      buf += d;
      const m = buf.match(/http:\/\/127\.0\.0\.1:(\d+)\/\?token=([0-9a-f]+)/);
      if (m) connect(m[1], m[2]).then((c) => resolve({ child, port: m[1], token: m[2], ...c }), reject);
    });
    child.on('exit', (code, signal) => reject(new Error(`the hub ended (${code ?? signal}); see ${logFile}`)));
  });
}

/** The page's connection to a hub: call(method, params), and what it was told meanwhile. */
export async function connect(port, token) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
  const pending = new Map();
  let seq = 0;
  ws.onmessage = (ev) => {
    const m = JSON.parse(String(ev.data));
    const p = m.id && pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.error) p.reject(new Error(m.error));
    else p.resolve(m.result);
  };
  ws.onclose = () => {
    for (const p of pending.values()) p.reject(new Error('the connection to the hub ended'));
    pending.clear();
  };
  await new Promise((r, x) => ((ws.onopen = r), (ws.onerror = () => x(new Error('no connection to the hub')))));
  return { call: (method, params) => new Promise((resolve, reject) => (pending.set(++seq, { resolve, reject }), ws.send(JSON.stringify({ id: seq, method, params })))), hangUp: () => ws.close() };
}

/** A working folder for the stand-in: `turns`, a list of steps for each of its turns. */
export function workFolder(dir, turns) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'steps.json'), JSON.stringify(turns));
  return dir;
}

/** What the stand-in noted in its folder. */
export const notes = (dir) => {
  try {
    return fs.readFileSync(path.join(dir, 'stand-in.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};

/** A workflow of the stand-in alone. */
export const config = (cwd, title, over = {}) => {
  const role = { provider: 'standin' };
  const off = { enabled: false, author: role, reviewer: null, maxRounds: 1, humanGate: false };
  return {
    title, goal: `${title}: the stand-in does what steps.json says.`, cwd, plan: off, implement: { ...off, enabled: true },
    verify: { enabled: false, by: 'planner', repeatLimit: 1 }, subagents: { enabled: false, allowed: [], maxDepth: 1, maxConcurrent: 1 },
    assignment: { mode: 'manual' }, permission: 'auto', isolation: 'none', memory: { mode: 'off' }, ...over,
  };
};
