import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { test } from './lib/test-shard.mjs';
import { build } from 'esbuild';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

/*
 * Every VS Code window shares one hub (packages/vscode/src/daemon.ts): one record of the chats, live in every window,
 * and one runner per workflow. These tests run the real hub (its WebSocket, OS lock and operation log) with windows
 * played by sockets: a control channel (packages/vscode/src/sharedHub.ts, as the extension opens it) and a webview
 * connection each. Agents are stand-ins; no CLI or model runs.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** A provider list with one stand-in that is always ready. */
const FAKE_REGISTRY = `
import { childPath } from '../proc';
const spec = (id) => ({ id, name: id, command: id, run: { args: [] }, output: 'text' });
export const accountEnv = () => ({});
export const installLine = (name, cmd) => cmd;
export const posixInstallLine = (cmd) => cmd;
export class ProviderRegistry {
  constructor(dataDir, secrets) {
    this.secrets = secrets;
    this.ready = Promise.resolve(secrets.keys()).then(() => undefined);
  }
  get secureSecrets() { return true; }
  list() { return ['fake'].map((id) => ({ spec: spec(id), builtin: false, customized: false, installed: true, auth: { state: 'logged_in', checkedAt: 1 }, authMode: 'cli', hasApiKey: false, modelsVersion: 0 })); }
  specs() { return ['fake'].map(spec); }
  get(id) { return id === 'fake' ? spec(id) : undefined; }
  defaults() { return {}; }
  async checkAll() { globalThis.__searched = childPath(); }
  async checkAuth() { globalThis.__searched = childPath(); return { state: 'logged_in', checkedAt: 1 }; }
  async settledAuth() { return { state: 'logged_in', checkedAt: 1 }; }
  quotaCaps() { return {}; }
  setQuotaCap() {}
  async listModels() { return []; }
  noteContext() {}
  async runAuth() {}
  forgetModels() {}
  follow() { return false; }

  async setProgram(id, file) { (globalThis.__programs ??= []).push([id, file]); }
}`;
/** GitHub status without running git or gh. */
const FAKE_GITHUB = `
export class GithubService {
  constructor() {}
  async check() { return this.status(); }
  status() { return { git: { installed: false }, gh: { installed: false }, auth: { loggedIn: false }, gitCredential: false, checkedAt: 0 }; }
  promptInfo() { return undefined; }
  getToken() { return undefined; }
}`;
const fakes = {
  name: 'fakes',
  setup(b) {
    b.onLoad({ filter: /[\\/]core[\\/]src[\\/]agentRunner\.ts$/ }, () => ({ contents: 'export async function runAgent(o) { return globalThis.__fakeAgent(o); }', loader: 'js' }));
    b.onLoad({ filter: /[\\/]core[\\/]src[\\/]providers[\\/]registry\.ts$/ }, () => ({ contents: FAKE_REGISTRY, loader: 'js' }));
    b.onLoad({ filter: /[\\/]core[\\/]src[\\/]github\.ts$/ }, () => ({ contents: FAKE_GITHUB, loader: 'js' }));
  },
};
const common = { bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent', external: ['bufferutil', 'utf-8-validate'], plugins: [fakes] };

const bundled = await build({
  ...common,
  stdin: {
    contents: `export { startHub, HubBusyError, WindowRegistry } from './packages/core/src/index';
export { ensureHub, openChannel, readEndpoint, endpointFile } from './packages/vscode/src/sharedHub';
export { holdOsLock, lockName } from './packages/core/src/osLock';
export { OpLog } from './packages/core/src/opLog';
export { NOT_REPLAYED, RECORDED_WITH_RUN, SAME_TWICE } from './packages/core/src/replay';`,
    resolveDir: root,
  },
});
const mod = { exports: {} };
new Function('require', 'module', 'exports', '__dirname', bundled.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports, root);
const { startHub, HubBusyError, WindowRegistry, ensureHub, openChannel, readEndpoint, endpointFile, holdOsLock, lockName } = mod.exports;

const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `aivenue-share-${name}-`));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(40);
  }
}

/** A UI folder with an index.html (the hub serves it; these tests only use the socket). */
const uiDir = tmp('ui');
fs.writeFileSync(path.join(uiDir, 'index.html'), '<html><head></head><body></body></html>');

/** The shared VS Code hub, in this process (what daemon.ts starts in its own). */
async function sharedHub(dir, over = {}) {
  const windows = new WindowRegistry();
  const hub = await startHub({ uiDir, bridgePath: path.join(root, 'bridge.cjs'), dataDir: dir, version: 'test', secrets: windows.secretStore({}), hooks: windows.hooks(), windows, ...over });
  return { hub, windows, ep: { port: hub.port, token: hub.token, pid: process.pid, build: 'test', version: 'test', startedAt: Date.now() } };
}

/** A VS Code window's control channel: its project folder, and what the hub asked it to do. */
async function windowOf(ep, id, cwd) {
  // A window's project folder exists.
  fs.mkdirSync(cwd, { recursive: true });
  const asked = [];
  const ch = await openChannel(ep, id, {
    pickFolder: () => (asked.push('pickFolder'), path.join(cwd, 'picked')),
    pickFiles: () => (asked.push('pickFiles'), []),
    openPath: (p) => void asked.push(`openPath ${p}`),
    openExternal: (u) => void asked.push(`openExternal ${u}`),
    openTerminal: () => void asked.push('openTerminal'),
    'secrets.set': (k) => void asked.push(`secrets.set ${k}`),
    'secrets.delete': (k) => void asked.push(`secrets.delete ${k}`),
  });
  ch.state({ cwd });
  await sleep(30);
  return { ch, asked, cwd, id };
}

/** A window's webview: RPC calls (each with an operation id, as the UI sends them) and the pushes it receives. */
class View {
  constructor(ep, windowId) {
    this.ep = ep;
    this.windowId = windowId;
    this.seq = 0;
    this.pending = new Map();
    this.pushes = [];
    this.open();
  }
  open() {
    this.ws = new WebSocket(`ws://127.0.0.1:${this.ep.port}/ws?token=${this.ep.token}&window=${encodeURIComponent(this.windowId)}`);
    this.ready = new Promise((r, j) => {
      this.ws.onopen = r;
      this.ws.onerror = j;
    });
    this.ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.push) return void this.pushes.push(m.push);
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      m.error ? p.reject(new Error(m.error)) : p.resolve(m.result);
    };
  }
  /** `op`: the operation id (default: a new one per call, as the UI makes them). */
  async call(method, params = {}, op = `${this.windowId}-${++this.seq}`) {
    await this.ready;
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params, op }));
    });
  }
  /** Send without waiting for the answer (it may be lost: the socket closes right after). */
  async fire(method, params, op) {
    await this.ready;
    this.ws.send(JSON.stringify({ id: ++this.seq, method, params, op }));
  }
  last(topic) {
    return [...this.pushes].reverse().find((p) => p.topic === topic)?.data;
  }
  close() {
    this.ws.close();
  }
  async reconnect() {
    this.open();
    await this.ready;
  }
}

const cfg = (cwd, over = {}) => ({
  title: 'shared',
  goal: 'do it',
  cwd,
  plan: { enabled: false, author: { provider: 'fake' }, reviewer: null, maxRounds: 1, humanGate: false },
  implement: { enabled: true, author: { provider: 'fake' }, reviewer: null, maxRounds: 1, humanGate: false },
  subagents: { enabled: false, allowed: [], maxDepth: 1, maxConcurrent: 1 },
  permission: 'auto',
  memory: { mode: 'off' },
  ...over,
});

/**
 * Stand-in implementer: each turn is recorded; `hold` keeps a turn going until released (as a long job); then it hands
 * in its work through the hub's tool API.
 */
function agents(hub, o = {}) {
  const turns = [];
  let release;
  const released = new Promise((r) => (release = r));
  globalThis.__fakeAgent = async (opts) => {
    const n = turns.push({ prompt: opts.prompt }) ;
    const secret = opts.bridge?.env?.AIVENUE_SESSION;
    const done = { lastSeq: (opts.seqStart ?? 0) + 1, exitCode: 0, resumed: false, finalText: 'done' };
    if (o.turn) {
      const r = await o.turn(n, opts, secret);
      if (r) return r;
      return done;
    }
    if (o.hold) await Promise.race([released, new Promise((r) => opts.signal?.addEventListener('abort', r))]);
    if (opts.signal?.aborted) return { ...done, exitCode: 1, finalText: '', error: 'Cancelled' };
    await hub.orchestrator.callTool(secret, 'submit_work', { summary: `turn ${n}` });
    return done;
  };
  return { turns, release: () => release() };
}
const status = async (view, id) => (await view.call('workflows.get', { id }))?.status;

test('兩個 VS Code 視窗同時開著：同一份對話清單、即時同步；工作只由共用的 hub 執行一次', async () => {
  const dir = tmp('two');
  const { hub, ep } = await sharedHub(dir);
  try {
    const a = await windowOf(ep, 'win-a', path.join(dir, 'projA'));
    const b = await windowOf(ep, 'win-b', path.join(dir, 'projB'));
    const va = new View(ep, a.id);
    const vb = new View(ep, b.id);
    const fake = agents(hub, { hold: true });
    const id = await va.call('workflows.start', { config: cfg(a.cwd) });
    // B sees it at once, running.
    await until(() => vb.last('workflows')?.some((w) => w.id === id), 'B to see the new chat');
    assert.equal(await status(vb, id), 'running');
    assert.equal(hub.status().windows, 2);
    fake.release();
    await until(async () => (await status(va, id)) === 'completed', 'completion');
    await until(() => vb.last('workflows')?.find((w) => w.id === id)?.status === 'completed', 'B to see it completed');
    assert.equal(fake.turns.length, 1, 'one run of the agent');
    // Both list the same chats.
    assert.deepEqual((await va.call('workflows.list')).map((w) => w.id), (await vb.call('workflows.list')).map((w) => w.id));
  } finally {
    await hub.close();
  }
});

test('第二個視窗晚加入：看到進行中的工作，不把它標成中斷、不重跑；也不能再起第二個 VS Code hub', async () => {
  const dir = tmp('late');
  const { hub, ep } = await sharedHub(dir);
  try {
    const a = await windowOf(ep, 'win-a', path.join(dir, 'projA'));
    const va = new View(ep, a.id);
    const fake = agents(hub, { hold: true });
    const id = await va.call('workflows.start', { config: cfg(a.cwd) });
    await until(() => fake.turns.length === 1, 'the agent to start');
    // A second window joins while it runs.
    const b = await windowOf(ep, 'win-b', path.join(dir, 'projB'));
    const vb = new View(ep, b.id);
    assert.equal(await status(vb, id), 'running');
    assert.ok((await vb.call('workflows.list')).some((w) => w.id === id && w.status === 'running'));
    // What the old per-window hubs did: a second hub for the same data folder. Refused, so nothing is run twice.
    const windows = new WindowRegistry();
    await assert.rejects(startHub({ uiDir, bridgePath: 'x', dataDir: dir, secrets: windows.secretStore({}), hooks: windows.hooks(), windows }), (e) => e instanceof HubBusyError);
    await sleep(3500); // past the hub's auto-resume
    assert.equal(fake.turns.length, 1);
    fake.release();
    await until(async () => (await status(vb, id)) === 'completed', 'completion');
    assert.equal(fake.turns.length, 1, 'still one run');
  } finally {
    await hub.close();
  }
});

test('在另一個視窗回答 agent 的問題：交給執行者、兩邊同步；另一個視窗再回答被拒，重送同一個操作只算一次', async () => {
  const dir = tmp('answer');
  const { hub, ep } = await sharedHub(dir);
  try {
    const a = await windowOf(ep, 'win-a', path.join(dir, 'projA'));
    const b = await windowOf(ep, 'win-b', path.join(dir, 'projB'));
    const va = new View(ep, a.id);
    const vb = new View(ep, b.id);
    const fake = agents(hub, {
      turn: async (n, opts, secret) => {
        if (n === 1) {
          await hub.orchestrator.callTool(secret, 'ask_user', { question: 'Which one?', options: ['left', 'right'] });
          await new Promise((r) => opts.signal?.addEventListener('abort', r));
          return { lastSeq: 1, exitCode: 1, resumed: false, finalText: '', error: 'Cancelled' };
        }
        await hub.orchestrator.callTool(secret, 'submit_work', { summary: 'went right' });
      },
    });
    const id = await va.call('workflows.start', { config: cfg(a.cwd) });
    const pending = await until(async () => (await vb.call('workflows.get', { id }))?.pending, 'the question');
    // B answers; the same operation sent again (a reconnect) gets the same answer and is not run twice.
    const op = 'win-b-answer-1';
    await vb.call('workflows.decide', { id, decisionId: pending.id, optionId: 'answer:1' }, op);
    await vb.call('workflows.decide', { id, decisionId: pending.id, optionId: 'answer:1' }, op);
    // A answers the same question a moment later: already answered.
    await assert.rejects(va.call('workflows.decide', { id, decisionId: pending.id, optionId: 'answer:0' }), /已經失效|no longer pending/);
    await until(async () => (await status(va, id)) === 'completed', 'completion');
    const run = await va.call('workflows.get', { id });
    assert.equal(run.log.filter((l) => /你的回答|Your answer/.test(l.text)).length, 1);
    assert.match(run.log.find((l) => /你的回答|Your answer/.test(l.text)).text, /right/);
    assert.equal(fake.turns.length, 2, 'the question turn and the answered one');
    // A's view was told: the question is gone there too.
    await until(() => va.pushes.some((p) => p.topic === 'workflow' && p.data.id === id && !p.data.pending && p.data.status !== 'waiting_human'), 'A to see the answer');
  } finally {
    await hub.close();
  }
});

test('改名與刪除：在任一個視窗做，其他視窗立刻更新', async () => {
  const dir = tmp('rename');
  const { hub, ep } = await sharedHub(dir);
  try {
    const a = await windowOf(ep, 'win-a', path.join(dir, 'projA'));
    const b = await windowOf(ep, 'win-b', path.join(dir, 'projB'));
    const va = new View(ep, a.id);
    const vb = new View(ep, b.id);
    agents(hub);
    const id = await va.call('workflows.start', { config: cfg(a.cwd) });
    await until(async () => (await status(va, id)) === 'completed', 'completion');
    await va.call('workflows.rename', { id, title: 'Renamed in A' });
    await until(() => vb.last('workflows')?.find((w) => w.id === id)?.title === 'Renamed in A', 'B to see the new name');
    await vb.call('workflows.delete', { id });
    await until(() => va.last('workflows') && !va.last('workflows').some((w) => w.id === id), 'A to see it deleted');
    assert.equal(await va.call('workflows.get', { id }), null);
    // A's page open on it is told it was deleted (not only the list); a follow-up from A is refused, not started as a
    // new conversation without what came before.
    assert.ok(va.pushes.some((p) => p.topic === 'deleted' && p.data?.id === id), 'A told the workflow was deleted');
    await assert.rejects(va.call('workflows.start', { config: cfg(a.cwd, { continueFrom: id, goal: 'and one more thing' }) }), /已經刪除|was deleted/);
    assert.equal((await va.call('workflows.list')).length, 0);
  } finally {
    await hub.close();
  }
});

test('同時操作：兩個視窗同時對同一段對話送出追問，只會開始一則；同時停止也只停一次', async () => {
  const dir = tmp('race');
  const { hub, ep } = await sharedHub(dir);
  try {
    const a = await windowOf(ep, 'win-a', path.join(dir, 'projA'));
    const b = await windowOf(ep, 'win-b', path.join(dir, 'projB'));
    const va = new View(ep, a.id);
    const vb = new View(ep, b.id);
    const fake = agents(hub, { hold: true });
    fake.release();
    const first = await va.call('workflows.start', { config: cfg(a.cwd) });
    await until(async () => (await status(va, first)) === 'completed', 'the first message');
    // Both windows send a follow-up of the same message at the same moment.
    const held = agents(hub, { hold: true });
    const sent = await Promise.allSettled([
      va.call('workflows.start', { config: cfg(a.cwd, { continueFrom: first, title: 'from A' }) }),
      vb.call('workflows.start', { config: cfg(a.cwd, { continueFrom: first, title: 'from B' }) }),
    ]);
    const ok = sent.filter((s) => s.status === 'fulfilled');
    assert.equal(ok.length, 1, JSON.stringify(sent.map((s) => s.reason?.message ?? s.value)));
    assert.match(sent.find((s) => s.status === 'rejected').reason.message, /已經有一則訊息在處理中|already has a message being handled/);
    const second = ok[0].value;
    await until(() => held.turns.length === 1, 'the follow-up to start');
    // Both stop it at once: stopped once, nothing else runs.
    await Promise.all([va.call('workflows.cancel', { id: second }), vb.call('workflows.cancel', { id: second })]);
    await until(async () => ['cancelled', 'incomplete', 'failed', 'completed'].includes(await status(va, second)), 'the stop');
    await sleep(300);
    assert.equal(held.turns.length, 1);
    const thread = (await va.call('workflows.list')).filter((w) => (w.threadId ?? w.id) === first);
    assert.equal(thread.length, 2, 'the first message and one follow-up');
  } finally {
    await hub.close();
  }
});

test('關閉一個視窗：其他視窗的工作照常進行；那個視窗沒做完的對話框不會卡住 hub', async () => {
  const dir = tmp('close');
  const { hub, ep } = await sharedHub(dir);
  try {
    const a = await windowOf(ep, 'win-a', path.join(dir, 'projA'));
    const b = await windowOf(ep, 'win-b', path.join(dir, 'projB'));
    const va = new View(ep, a.id);
    const vb = new View(ep, b.id);
    const fake = agents(hub, { hold: true });
    const id = await vb.call('workflows.start', { config: cfg(b.cwd) });
    await until(() => fake.turns.length === 1, 'the agent to start');
    // A asked the hub for a folder dialog of its own and closes before answering it.
    let open;
    const opened = new Promise((r) => (open = r));
    const slow = await openChannel(ep, 'win-c', { pickFolder: () => (open(), new Promise(() => {})) });
    const vc = new View(ep, 'win-c');
    const dialog = vc.call('host.pickFolder');
    await opened;
    slow.close();
    await assert.rejects(dialog, /已經關閉|has closed/);
    // Window A closes (its view and its channel) while B's work runs.
    va.close();
    a.ch.close();
    await until(() => hub.status().windows === 1, 'one window left');
    assert.equal(await status(vb, id), 'running');
    fake.release();
    await until(async () => (await status(vb, id)) === 'completed', 'completion');
    assert.equal(fake.turns.length, 1);
  } finally {
    await hub.close();
  }
});

/** Asks the user once, then hands in its work. */
const askOnce = (hub) => async (n, opts, secret) => {
  if (n % 2) {
    await hub.orchestrator.callTool(secret, 'ask_user', { question: 'Which one?', options: ['left', 'right'] });
    await new Promise((r) => opts.signal?.addEventListener('abort', r));
    return { lastSeq: 1, exitCode: 1, resumed: false, finalText: '', error: 'Cancelled' };
  }
  await hub.orchestrator.callTool(secret, 'submit_work', { summary: 'done' });
};
const answer = (hub, id) => hub.orchestrator.decide(id, hub.orchestrator.runs.get(id).pending.id, 'answer:0');

test('等你處理或做完時，只有最後使用的 VS Code 視窗收到通知，不管工作流是哪個視窗開始的；每個視窗都知道有幾段在等；沒開過 Aivenue 的視窗也聽得到，但不會讓背景服務留著；設定只管通知', async () => {
  const dir = tmp('notify');
  const { hub, windows, ep } = await sharedHub(dir);
  const win = async (id, state, listens) => {
    const w = { said: [], labels: [] };
    w.ch = await openChannel(ep, id, { notify: (n, open) => void w.said.push([n.text, n.title, open]), waiting: (label) => void w.labels.push(label) }, 3000, listens);
    w.ch.state(state);
    return w;
  };
  try {
    // B was used last; Aivenue was never opened there. A connected after it.
    const b = await win('win-b', { focused: false, focusedAt: 200 }, true);
    const a = await win('win-a', { focused: false, focusedAt: 100 });
    assert.equal(hub.status().windows, 1, 'a window that only listens does not count');
    const cwd = path.join(dir, 'projA');
    fs.mkdirSync(cwd);
    const va = new View(ep, 'win-a');
    agents(hub, { turn: askOnce(hub) });
    const id = await va.call('workflows.start', { config: cfg(cwd) });
    await until(() => b.said.length, 'the message');
    assert.deepEqual([a.said, b.said], [[], [['等你回答', 'shared', '前往']]]);
    await until(() => a.labels.length > 1 && b.labels.length > 1, 'the count');
    assert.deepEqual([a.labels, b.labels], [['Aivenue', 'Aivenue：1 段等你處理'], ['Aivenue', 'Aivenue：1 段等你處理']]);
    // One that opens now is told at once.
    const c = await win('win-c', { focused: false, focusedAt: 1 }, true);
    await until(() => c.labels.length, 'the count in a new window');
    assert.deepEqual(c.labels, ['Aivenue：1 段等你處理']);
    // The one in front now, whenever the others were.
    a.ch.state({ focused: true, focusedAt: 150 });
    await sleep(50);
    answer(hub, id);
    await until(() => a.said.length, 'the message of its end');
    assert.deepEqual([a.said, b.said.length, c.said], [[['已完成', 'shared', '前往']], 1, []]);
    await until(() => c.labels.length > 1, 'nobody waits');
    assert.equal(c.labels.at(-1), 'Aivenue');
    // Only what waits: the end is not announced; the page still hears of it (it marks the conversation).
    const again = async (notify) => {
      await va.call('settings.set', { patch: { notify } });
      const next = await va.call('workflows.start', { config: cfg(cwd) });
      await until(() => hub.orchestrator.runs.get(next).pending, 'the question');
      await until(() => a.labels.at(-1) !== 'Aivenue', 'the count');
      answer(hub, next);
      await until(() => va.pushes.some((p) => p.topic === 'notice' && p.data.id === next && p.data.kind === 'completed'), 'the page to hear');
      await until(() => a.labels.at(-1) === 'Aivenue', 'nobody waits');
      return a.said.splice(0).map(([text]) => text);
    };
    a.said.length = 0;
    assert.deepEqual([await again('waiting'), await again('off'), await again('all')], [['等你回答'], [], ['等你回答', '已完成']]);
    // What a page without a window of its own asks (Aivenue in the browser) goes to a window that has Aivenue open.
    b.ch.state({ cwd: path.join(dir, 'projB'), focused: true, focusedAt: 900 });
    a.ch.state({ cwd, focused: false, focusedAt: 150 });
    await sleep(50);
    assert.equal((await new View(ep, '').call('host.info')).defaultCwd, cwd);
    // The last window that has Aivenue open closes: the hub may end, though others listen.
    const counts = [];
    windows.onCount((n) => counts.push(n));
    a.ch.close();
    await until(() => counts.length, 'the hub to notice');
    assert.deepEqual([counts, hub.status().windows], [[0], 0]);
  } finally {
    await hub.close();
  }
  // Started again on the same chats: one that was over before is no news, whatever is done with it.
  const next = await sharedHub(dir);
  try {
    const view = new View(next.ep, 'win-later');
    const [{ id }] = await view.call('workflows.list');
    await view.call('workflows.rename', { id, title: 'renamed' });
    await until(() => view.last('workflow')?.id === id, 'the change');
    await sleep(100);
    assert.equal(view.last('notice'), undefined);
  } finally {
    await next.hub.close();
  }
});

/** The extension itself (extension.ts) with a stand-in for VS Code's API, in one window. */
async function extensionWindow(dir) {
  const out = await build({ ...common, plugins: [{ name: 'vscode', setup(b) {
    b.onResolve({ filter: /^vscode$/ }, () => ({ path: 'vscode', namespace: 'stand-in' }));
    b.onLoad({ filter: /.*/, namespace: 'stand-in' }, () => ({ contents: 'module.exports = globalThis.__vscode;', loader: 'js' }));
  } }], entryPoints: [path.join(root, 'packages/vscode/src/extension.ts')] });
  const event = () => {
    const fns = new Set();
    return Object.assign((fn) => (fns.add(fn), { dispose: () => fns.delete(fn) }), { fire: (e) => [...fns].forEach((fn) => fn(e)) });
  };
  const uri = (s) => ({ fsPath: s, toString: () => s });
  const w = { messages: [], posted: [], status: {}, focusChanged: event(), timers: [] };
  const received = event();
  w.view = { visible: true, onDidChangeVisibility: event(), onDidDispose: event(), webview: { html: '', cspSource: 'x', asWebviewUri: (u) => u, onDidReceiveMessage: received, postMessage: async (m) => (w.posted.push(m), true) } };
  w.page = (m) => received.fire(m);
  let provider;
  globalThis.__vscode = {
    Uri: { parse: uri, file: uri, joinPath: (u, ...p) => uri(path.join(u.fsPath, ...p)) },
    StatusBarAlignment: { Left: 1 },
    workspace: { getConfiguration: () => ({ get: () => false }), onDidChangeWorkspaceFolders: event() },
    env: { asExternalUri: async (u) => u },
    commands: {
      registerCommand: () => ({ dispose() {} }),
      executeCommand: async (name) => {
        assert.equal(name, 'aivenue.chat.focus');
        if (!w.opened) await provider.resolveWebviewView((w.opened = w.view));
      },
    },
    window: {
      state: { focused: false },
      onDidChangeWindowState: w.focusChanged,
      onDidChangeActiveTextEditor: event(),
      registerWebviewViewProvider: (_id, p) => ((provider = p), { dispose() {} }),
      createStatusBarItem: () => Object.assign(w.status, { show() {}, dispose() {} }),
      showInformationMessage: (text, ...items) => new Promise((pick) => w.messages.push({ text, items, pick })),
      showErrorMessage: (text) => assert.fail(text),
    },
  };
  w.focus = (focused) => {
    globalThis.__vscode.window.state.focused = focused;
    w.focusChanged.fire({ focused });
  };
  fs.mkdirSync(path.join(dir, 'ext', 'dist', 'ui'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'ext', 'dist', 'ui', 'index.html'), '<html><head></head><body></body></html>');
  const m = { exports: {} };
  new Function('require', 'module', 'exports', '__dirname', out.outputFiles[0].text)(createRequire(import.meta.url), m, m.exports, root);
  w.ctx = { subscriptions: [], extensionUri: uri(path.join(dir, 'ext')), globalState: { get: (_k, d) => d } };
  m.exports.activate(w.ctx);
  w.close = async () => {
    await m.exports.deactivate();
    for (const s of w.ctx.subscriptions) s.dispose();
    delete globalThis.__vscode;
  };
  return w;
}

test('VS Code 擴充端：沒開過 Aivenue 的視窗也在狀態列寫出有幾段在等，並顯示一則訊息；按「前往」就開啟那段對話；正在看那段對話時不再說', async () => {
  const dir = tmp('extension');
  const { hub, ep } = await sharedHub(dir);
  fs.writeFileSync(endpointFile(dir), JSON.stringify({ ...ep, build: 'dev' }));
  const home = process.env.AIVENUE_HOME;
  process.env.AIVENUE_HOME = dir;
  const w = await extensionWindow(dir);
  try {
    assert.equal(w.status.text, '$(hubot) Aivenue');
    const cwd = path.join(dir, 'proj');
    fs.mkdirSync(cwd);
    agents(hub, { turn: askOnce(hub) });
    await sleep(200);
    const { id } = hub.orchestrator.start(cfg(cwd));
    await until(() => w.messages.length, 'the message');
    assert.deepEqual([w.messages[0].text, w.messages[0].items], ['等你回答 · shared', ['前往']]);
    await until(() => /1 段/.test(w.status.text), 'the status bar');
    assert.equal(w.status.text, '$(hubot) Aivenue：1 段等你處理');
    assert.equal(hub.status().windows, 0, 'it only listens');
    // 「前往」 opens Aivenue here, at that conversation.
    w.messages[0].pick('前往');
    await until(() => w.view.webview.html.includes('__AIVENUE__'), 'the view');
    assert.ok(w.view.webview.html.includes(`location.hash="#/run/${id}"`), w.view.webview.html);
    await until(() => hub.status().windows === 1, 'the window to be connected');
    assert.equal(w.status.text, '$(hubot) Aivenue：1 段等你處理', 'the count goes on over the new channel');
    // The page says what it shows, and is told whether the user has it in front of them.
    w.page({ type: 'aivenue.showing', threadId: id });
    assert.deepEqual(w.posted.at(-1), { type: 'aivenue.front', on: false });
    w.focus(true);
    assert.deepEqual(w.posted.at(-1), { type: 'aivenue.front', on: true });
    // It ends in front of the user: nothing to say.
    answer(hub, id);
    await until(() => w.status.text === '$(hubot) Aivenue', 'nobody waits');
    await sleep(300);
    assert.equal(w.messages.length, 1);
    // Another conversation, while that one is shown: said, and the page is taken there.
    const other = hub.orchestrator.start(cfg(cwd, { title: '另一段 [按我](command:x)' })).id;
    await until(() => w.messages.length === 2, 'the other message');
    assert.equal(w.messages[1].text, '等你回答 · 另一段 [按我] (command:x)', 'a name is no link');
    w.posted.length = 0;
    w.messages[1].pick('前往');
    await until(() => w.posted.some((m) => m.type === 'aivenue.open'), 'the page to be told');
    assert.deepEqual(w.posted.find((m) => m.type === 'aivenue.open'), { type: 'aivenue.open', id: other });
    // Shown, but the window is behind another one: said. Closed without a choice: nothing happens.
    w.page({ type: 'aivenue.showing', threadId: other });
    w.focus(false);
    answer(hub, other);
    await until(() => w.messages.length === 3, 'the message of its end');
    w.messages[2].pick(undefined);
    assert.match(w.messages[2].text, /^已完成 · 另一段/);
  } finally {
    await w.close();
    if (home === undefined) delete process.env.AIVENUE_HOME;
    else process.env.AIVENUE_HOME = home;
    await hub.close();
  }
});

test('新版本：頁面問得到，查到時自己更新；關掉就不顯示也不問；一般測試用的 hub 不會去問 GitHub', async () => {
  const dir = tmp('update');
  let asked = 0;
  globalThis.__AIVENUE_BUILD__ = '9432555-202611210950';
  let hub;
  try {
    ({ hub } = await sharedHub(dir, { version: '0.4.3', askRelease: async () => (asked++, { ok: true, json: async () => ({ tag_name: 'v0.4.4', assets: [] }) }) }));
  } finally {
    delete globalThis.__AIVENUE_BUILD__;
  }
  try {
    const page = new View({ port: hub.port, token: hub.token }, 'win-a');
    assert.equal(await page.call('update.get'), null);
    await page.call('settings.set', { patch: { checkUpdates: true } });
    const found = await until(() => page.last('update'), 'the newer version');
    assert.deepEqual(found, { version: '0.4.4', url: 'https://github.com/oscasrhiah/aivenue/releases/latest' });
    assert.deepEqual(await page.call('update.get'), found);
    await page.call('settings.set', { patch: { checkUpdates: false } });
    await until(() => page.last('update') === null, 'the line to go');
    assert.equal(await page.call('update.get'), null);
    await page.call('settings.set', { patch: { checkUpdates: true } });
    await until(() => page.last('update'), 'the line again');
    assert.equal(asked, 1);
  } finally {
    await hub.close();
  }
  assert.equal(typeof __AIVENUE_BUILD__, 'undefined', 'the other hubs here are of no release');
});

test('斷線重連：重新取得最新狀態與完整事件，不漏不重複；斷線前送出、重連後重送的操作只執行一次', async () => {
  const dir = tmp('reconnect');
  const { hub, ep } = await sharedHub(dir);
  try {
    const a = await windowOf(ep, 'win-a', path.join(dir, 'projA'));
    const va = new View(ep, a.id);
    let say;
    const said = new Promise((r) => (say = r));
    let agentId;
    const fake = agents(hub, {
      turn: async (n, opts, secret) => {
        agentId = opts.agentId;
        let seq = opts.seqStart ?? 0;
        const emit = (text) => opts.onEvent({ seq: ++seq, ts: Date.now(), kind: 'message', text }, false);
        emit('before 1');
        emit('before 2');
        await said;
        for (let i = 1; i <= 5; i++) emit(`while away ${i}`);
        await hub.orchestrator.callTool(secret, 'submit_work', { summary: 'done' });
        return { lastSeq: seq, exitCode: 0, resumed: false, finalText: 'done' };
      },
    });
    const id = await va.call('workflows.start', { config: cfg(a.cwd) });
    const run = await until(async () => {
      const r = await va.call('workflows.get', { id });
      return Object.keys(r?.agents ?? {}).length && r;
    }, 'the agent');
    const aid = Object.keys(run.agents)[0];
    await until(async () => (await va.call('agents.events', { workflowId: id, agentId: aid })).length >= 2, 'first events');
    // A message sent just as the connection drops: its answer is lost, then the UI sends it again.
    await va.fire('workflows.say', { id, text: 'also add tests' }, 'win-a-say-1');
    // The hub got it (another window sees it), and the connection drops before its answer arrives.
    const watcher = new View(ep, 'win-watch');
    await until(async () => ((await watcher.call('workflows.get', { id }))?.userMessages ?? []).length === 1, 'the message to arrive');
    va.close();
    // Meanwhile the agent goes on: these events reach A only through the reload after it reconnects.
    say();
    await until(async () => (await status(watcher, id)) === 'completed', 'completion while A is away');
    await va.reconnect();
    // The UI sends the unanswered call again, with the same operation id: answered, not run again.
    await va.call('workflows.say', { id, text: 'also add tests' }, 'win-a-say-1');
    // The latest state first, then what follows: every event once, in order.
    await until(async () => (await status(va, id)) === 'completed', 'completion');
    const events = await va.call('agents.events', { workflowId: id, agentId: aid });
    const texts = events.filter((e) => e.kind === 'message').map((e) => e.text);
    for (const t of ['before 1', 'before 2', 'while away 1', 'while away 5']) assert.ok(texts.includes(t), `${t}: ${JSON.stringify(texts)}`);
    const seqs = events.map((e) => e.seq);
    assert.equal(new Set(seqs).size, seqs.length, 'no event twice');
    const after = await va.call('workflows.get', { id });
    assert.equal((after.userMessages ?? []).filter((m) => m.text === 'also add tests').length, 1, 'the message once');
    assert.equal(fake.turns.length >= 1, true);
  } finally {
    await hub.close();
  }
});

test('工作目錄：新對話用發起視窗的專案；在別的視窗看不會改變；選資料夾等操作回到發起的視窗', async () => {
  const dir = tmp('cwd');
  const { hub, ep } = await sharedHub(dir);
  try {
    const a = await windowOf(ep, 'win-a', path.join(dir, 'projA'));
    const b = await windowOf(ep, 'win-b', path.join(dir, 'projB'));
    const va = new View(ep, a.id);
    const vb = new View(ep, b.id);
    agents(hub);
    assert.equal((await va.call('host.info')).defaultCwd, a.cwd);
    assert.equal((await vb.call('host.info')).defaultCwd, b.cwd);
    // The folder dialog opens in the window that asked.
    assert.equal(await vb.call('host.pickFolder'), path.join(b.cwd, 'picked'));
    assert.deepEqual([a.asked, b.asked], [[], ['pickFolder']]);
    fs.mkdirSync(a.cwd, { recursive: true });
    await va.call('host.openPath', { path: a.cwd });
    assert.deepEqual(a.asked, [`openPath ${a.cwd}`]);
    // A chat of A's project, watched and followed up from B: still A's folder.
    const id = await va.call('workflows.start', { config: cfg(a.cwd) });
    await until(async () => (await status(vb, id)) === 'completed', 'completion');
    b.ch.state({ cwd: path.join(dir, 'projB2') });
    await sleep(50);
    assert.equal((await vb.call('workflows.get', { id })).config.cwd, a.cwd);
    assert.equal((await vb.call('host.info')).defaultCwd, path.join(dir, 'projB2'));
  } finally {
    await hub.close();
  }
});

test('App 與 VS Code 分流：App 的 hub 列不出、也讀不到 VS Code 對話的紀錄、事件和附件', async () => {
  const dir = tmp('sides');
  const { hub, ep } = await sharedHub(dir);
  const app = await startHub({ uiDir, bridgePath: 'x', dataDir: dir, hooks: { host: 'desktop' } });
  try {
    const a = await windowOf(ep, 'win-a', path.join(dir, 'projA'));
    const va = new View(ep, a.id);
    agents(hub, { turn: async (n, opts, secret) => { opts.onEvent({ seq: (opts.seqStart ?? 0) + 1, ts: Date.now(), kind: 'message', text: 'working' }, false); await hub.orchestrator.callTool(secret, 'submit_work', { summary: 'done' }); return { lastSeq: (opts.seqStart ?? 0) + 1, exitCode: 0, resumed: false, finalText: 'done' }; } });
    const id = await va.call('workflows.start', { config: cfg(a.cwd) });
    await until(async () => (await status(va, id)) === 'completed', 'completion');
    const aid = Object.keys((await va.call('workflows.get', { id })).agents)[0];
    assert.ok((await va.call('agents.events', { workflowId: id, agentId: aid })).length > 0);
    // An attachment of the VS Code chat.
    const file = path.join(dir, 'runs', id, 'attachments', 'shot.png');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'png');
    const get = (port, token) => fetch(`http://127.0.0.1:${port}/file?token=${token}&path=${encodeURIComponent(file)}`).then((r) => r.status);
    assert.equal(await get(hub.port, hub.token), 200);
    // The app.
    const vapp = new View({ port: app.port, token: app.token }, 'app');
    assert.ok(!(await vapp.call('workflows.list')).some((w) => w.id === id));
    assert.equal(await vapp.call('workflows.get', { id }), null);
    await assert.rejects(vapp.call('agents.events', { workflowId: id, agentId: aid }), /找不到工作流|Workflow not found/);
    assert.equal(await get(app.port, app.token), 403);
  } finally {
    await app.close();
    await hub.close();
  }
});

test('App 與 VS Code 同時開著：在 App 改的能力，幾秒內出現在 VS Code 的畫面，不用重新啟動；讀不出來的設定檔列在 host.info，兩邊都看得到', async () => {
  const dir = tmp('follow');
  fs.writeFileSync(path.join(dir, 'capabilities.json'), '{"mcpServers":[{"id":"lost');
  // Nothing has asked for the presets yet when the settings page is the first one opened.
  fs.writeFileSync(path.join(dir, 'presets.json'), '[{"id":"p1","name":"mi');
  const { hub, ep } = await sharedHub(dir);
  const app = await startHub({ uiDir, bridgePath: 'x', dataDir: dir, hooks: { host: 'desktop' } });
  try {
    const a = await windowOf(ep, 'win-a', path.join(dir, 'projA'));
    const va = new View(ep, a.id);
    const vapp = new View({ port: app.port, token: app.token }, 'app');
    const [mine, theirs] = [await va.call('host.info'), await vapp.call('host.info')];
    assert.equal(mine.brokenFiles.length, 2, 'each kept once, though both hubs met it');
    assert.match(mine.brokenFiles[0], /^capabilities\.json\.broken-\d{8}-\d{6}-\d{3}$/);
    assert.match(mine.brokenFiles[1], /^presets\.json\.broken-/);
    assert.deepEqual(theirs.brokenFiles, mine.brokenFiles);
    // VS Code's page has its list; then the app gets another server and an extension's setting.
    assert.deepEqual((await va.call('capabilities.get')).config.mcpServers, []);
    va.pushes.length = 0;
    await vapp.call('capabilities.saveServer', { server: { id: 'from-app', enabled: true, transport: 'stdio', command: 'x', env: { TOKEN: { secret: true }, PLAIN: '1' } }, secrets: { 'env:TOKEN': 'sk-app' } });
    await vapp.call('extensions.setOptions', { id: 'ponytail', level: 'lite' });
    await until(() => va.last('capabilities')?.config.mcpServers.some((s) => s.id === 'from-app'), "VS Code's page to show the app's server", 8000);
    // Its key was given to the app only: each side says what it has.
    assert.deepEqual([(await vapp.call('capabilities.get')).missingKeys, va.last('capabilities').missingKeys], [{}, { 'from-app': ['TOKEN'] }]);
    await until(() => va.last('extensions')?.find((x) => x.id === 'ponytail')?.level === 'lite', "VS Code's page to show the extension's level", 8000);
    // The other way round; and one's own change is told once, not again as the other's.
    await va.call('capabilities.deleteServer', { id: 'from-app' });
    await until(() => vapp.last('capabilities')?.config.mcpServers.length === 0, "the app's page to follow", 8000);
    va.pushes.length = 0;
    await sleep(3500);
    assert.equal(va.pushes.filter((p) => p.topic === 'capabilities').length, 0);
  } finally {
    await app.close();
    await hub.close();
  }
});

test('App 與 VS Code 同時開著：在一邊改的外觀、語言和常駐 CLI 的閒置時間，幾秒內也在另一邊生效，不用重新啟動；自己改的只通知一次', async () => {
  const dir = tmp('follow-settings');
  const { hub, ep } = await sharedHub(dir);
  const app = await startHub({ uiDir, bridgePath: 'x', dataDir: dir, hooks: { host: 'desktop' } });
  // What each hub does besides telling its page.
  const did = { vscode: [], app: [] };
  for (const [name, { orchestrator: o }] of [['vscode', hub], ['app', app]]) {
    const idle = o.setCliIdleMinutes.bind(o);
    o.setCliIdleMinutes = (m) => (did[name].push(`idle ${m}`), idle(m));
    o.d.registry.checkAll = async () => void did[name].push('check');
  }
  try {
    const a = await windowOf(ep, 'win-a', path.join(dir, 'projA'));
    const va = new View(ep, a.id);
    const vapp = new View({ port: app.port, token: app.token }, 'app');
    assert.equal((await va.call('settings.get')).theme, 'system');
    await vapp.call('settings.set', { patch: { theme: 'dark', accent: '#123456' } });
    await until(() => va.last('settings')?.theme === 'dark', "VS Code's page to take the app's theme", 8000);
    assert.equal(va.last('settings').accent, '#123456');
    assert.deepEqual(did, { vscode: [], app: [] }, 'nothing else goes by a color');
    // The other way round: how long kept CLIs stay, and the language (the providers' texts come from the hub).
    await va.call('settings.set', { patch: { cliIdleMinutes: 30, locale: 'en' } });
    await until(() => vapp.last('settings')?.locale === 'en', "the app's page to take the language", 8000);
    assert.equal(vapp.last('settings').cliIdleMinutes, 30);
    assert.deepEqual(did, { vscode: ['idle 30', 'check'], app: ['idle 30', 'check'] });
    // One's own change is told once, not again as the other's.
    va.pushes.length = 0;
    await va.call('settings.set', { patch: { locale: 'zh-TW' } });
    await sleep(3500);
    assert.equal(va.pushes.filter((p) => p.topic === 'settings').length, 1);
    assert.deepEqual(did, { vscode: ['idle 30', 'check', 'check'], app: ['idle 30', 'check', 'check'] });
  } finally {
    await app.close();
    await hub.close();
  }
});

test('hub 關閉時，還沒存的用量一起寫進去（平常每秒存一次，VS Code 的背景服務關閉後立刻結束）', async () => {
  const dir = tmp('usage-close');
  const { hub, ep } = await sharedHub(dir);
  const a = await windowOf(ep, 'win-a', path.join(dir, 'projA'));
  const va = new View(ep, a.id);
  const fake = agents(hub, { hold: true });
  const id = await va.call('workflows.start', { config: cfg(a.cwd) });
  await until(() => fake.turns.length === 1, 'the agent to start');
  await hub.close();
  const { days } = JSON.parse(fs.readFileSync(path.join(dir, 'usage.json'), 'utf8'));
  assert.deepEqual(Object.values(days.fake ?? {}).map((d) => d.runs), [1], id);
});

test('hub 關閉時，等 agent 紀錄還在寫的那幾行寫完（VS Code 的背景服務關閉後立刻結束）；同一筆的新舊狀態照順序寫；硬碟卡住時最多等兩秒，這段時間裡也不會又自動接續上次中斷的工作', async () => {
  const nfs = createRequire(import.meta.url)('node:fs');
  const { appendFile } = nfs;
  const dir = tmp('events-close');
  const events = (id) => path.join(dir, 'runs', id, 'events');
  let [turns, opened] = [0, 0];
  const work = async (window, slow) => {
    opened = Date.now();
    const { hub, ep } = await sharedHub(dir);
    const a = await windowOf(ep, window, path.join(dir, 'projA'));
    const va = new View(ep, a.id);
    let say;
    const speaks = new Promise((r) => (say = r));
    globalThis.__fakeAgent = async (opts) => {
      turns++;
      say(opts.onEvent);
      await new Promise((r) => opts.signal.addEventListener('abort', r));
      // Its last words, while it is being stopped.
      opts.onEvent({ seq: 3, ts: 3, kind: 'message', text: 'stopping here' }, false);
      return { lastSeq: 3, exitCode: 1, resumed: false, finalText: '', error: 'Cancelled' };
    };
    const id = await va.call('workflows.start', { config: cfg(a.cwd) });
    const emit = await speaks;
    // A slow disk: the first line takes longest, so lines written side by side would come out in another order.
    nfs.appendFile = slow;
    const tool = { id: 't', name: 'shell', category: 'command', title: 'npm test' };
    emit({ seq: 1, ts: 1, kind: 'tool', tool: { ...tool, status: 'running' } }, false);
    emit({ seq: 1, ts: 1, kind: 'tool', tool: { ...tool, status: 'ok', output: '12 passing' } }, true);
    emit({ seq: 2, ts: 2, kind: 'message', text: 'all green' }, false);
    const t0 = Date.now();
    await hub.close();
    return { id, took: Date.now() - t0 };
  };
  try {
    const left = [400, 100, 100, 100];
    const { id } = await work('win-a', (file, text, done) => setTimeout(() => appendFile(file, text, done), left.shift() ?? 0));
    // Read as the next process finds it, right after the hub closed.
    const lines = fs.readdirSync(events(id)).flatMap((f) => fs.readFileSync(path.join(events(id), f), 'utf8').trim().split('\n').map((l) => JSON.parse(l)));
    assert.deepEqual(lines.map((e) => [e.seq, e.tool?.status ?? e.text]), [[1, 'running'], [1, 'ok'], [2, 'all green'], [3, 'stopping here']]);
    const stuck = await work('win-b', () => undefined);
    assert.ok(stuck.took >= 1500 && stuck.took < 4000, `${stuck.took} ms`);
    // The first hub's workflow was to go on by itself three seconds after the second one started, which is closed by then.
    await sleep(Math.max(0, opened + 4500 - Date.now()));
    assert.equal(turns, 2);
  } finally {
    nfs.appendFile = appendFile;
  }
});

// ---------- the connection an agent's tool call waits on (/bridge/call, packages/bridge) ----------

const PUSH = { kind: 'push', target: 'origin main', details: 'git push origin main' };
/** The MCP bridge in its own process, as a CLI starts it, with the MCP SDK's client in the CLI's place. */
async function bridgeOf(dir, env) {
  const file = path.join(dir, 'bridge-under-test.cjs');
  if (!fs.existsSync(file)) await build({ entryPoints: [path.join(root, 'packages/bridge/src/index.ts')], bundle: true, platform: 'node', format: 'cjs', outfile: file, logLevel: 'silent' });
  const cli = new Client({ name: 'a-cli', version: '1' });
  await cli.connect(new StdioClientTransport({ command: process.execPath, args: [file], env: { ...process.env, ...env } }));
  return cli;
}
/** A workflow whose one agent runs `turn`; resolves with it once it completed. */
async function runOne(hub, dir, turn) {
  const done = { lastSeq: 1, exitCode: 0, resumed: false, finalText: 'done' };
  let failed;
  agents(hub, { turn: async (_n, opts, secret) => {
    await turn(opts, [...hub.orchestrator.runs.values()].at(-1)).catch((e) => (failed = e));
    await hub.orchestrator.callTool(secret, 'submit_work', { summary: 'done' });
    return done;
  } });
  const cwd = path.join(dir, 'proj');
  fs.mkdirSync(cwd, { recursive: true });
  const run = hub.orchestrator.start(cfg(cwd));
  await until(() => run.status !== 'running', 'the workflow to end');
  if (failed) throw failed;
  assert.equal(run.status, 'completed', run.error);
  return run;
}

test('等你核准的工具呼叫：狀態與標頭馬上送出，之後定時送空白，連線不會因為等太久而斷；答案和錯誤照樣讀得到', async () => {
  const dir = tmp('beat');
  const { hub } = await sharedHub(dir, { callBeatMs: 40 });
  try {
    const got = {};
    await runOne(hub, dir, async (opts, run) => {
      const { AIVENUE_URL, AIVENUE_SESSION } = opts.bridge.env;
      const post = (body) => fetch(`${AIVENUE_URL}/bridge/call`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-aivenue-session': AIVENUE_SESSION }, body });
      setTimeout(() => hub.orchestrator.approve(run.id, run.approvals[0].id, 'allow'), 600);
      const res = await post(JSON.stringify({ name: 'confirm_external_action', arguments: PUSH }));
      got.early = [res.status, res.headers.get('content-type'), run.approvals.length];
      got.body = await res.text();
      got.unknown = await (await post(JSON.stringify({ name: 'no_such_tool' }))).json();
      got.broken = await (await post('{')).json();
      got.empty = await (await post('null')).json();
    });
    assert.deepEqual(got.early, [200, 'application/json', 1], 'the answer had begun while the user had not decided');
    assert.match(got.body, /^ {3,}\{/);
    assert.match(JSON.parse(got.body).text, /^approved/);
    assert.match(got.unknown.error, /no_such_tool is not available/);
    for (const k of ['broken', 'empty']) assert.ok(got[k].error, k);
  } finally {
    await hub.close();
  }
});

test('CLI 取消等核准的呼叫（自己的時限到了），或它的 bridge 結束：hub 馬上知道沒有人在等，之後按的「允許」不記成已完成，再要求時直接通過', { timeout: 60_000 }, async () => {
  const dir = tmp('cancel');
  const { hub } = await sharedHub(dir);
  try {
    const got = {};
    const run = await runOne(hub, dir, async (opts, run) => {
      const cli = await bridgeOf(dir, opts.bridge.env);
      const call = (args, options) => cli.callTool({ name: 'confirm_external_action', arguments: args }, undefined, options).then((r) => r.content[0].text, (e) => `failed: ${e.message}`);
      try {
        // As the MCP SDK does it when a CLI's time limit passes: it tells the server and goes on.
        got.timedOut = await call(PUSH, { timeout: 500 });
        await until(() => run.approvals[0]?.abandoned, 'the hub to notice', 5000);
        hub.orchestrator.approve(run.id, run.approvals[0].id, 'allow');
        got.recorded = run.sideEffects?.length ?? 0;
        got.again = await call({ ...PUSH, details: 'Push now' });
        // The CLI ends while another one waits.
        void call({ kind: 'comment', target: 'o/r#1', details: 'Hi' });
        await until(() => run.approvals.length, 'the second card');
        got.waited = !!run.approvals[0].abandoned;
      } finally {
        await cli.close();
      }
      await until(() => run.approvals[0]?.abandoned, 'the hub to notice that the bridge ended', 5000);
    });
    assert.match(got.timedOut, /^failed: .*timed out/i);
    assert.equal(got.recorded, 0);
    assert.match(got.again, /^approved/);
    assert.equal(got.waited, false);
    // Recorded once it could be done, as the user had read it.
    assert.deepEqual(run.sideEffects.map((e) => e.details), [PUSH.details]);
    assert.deepEqual(run.deniedActions.map((d) => [d.kind, d.missed]), [['comment', 'unanswered']]);
  } finally {
    await hub.close();
  }
});

test('經由 bridge 使用的共用 MCP 工具：一次最多跑 10 分鐘，不是 SDK 預設的 60 秒；CLI 取消這次呼叫時，那個 MCP 伺服器也會收到', { timeout: 60_000 }, async () => {
  const dir = tmp('proxy');
  // A shared MCP server (stdio): "slow" answers after a second, "stuck" never does. It notes what it is asked and told.
  const notes = path.join(dir, 'notes.txt');
  const serverFile = path.join(dir, 'server.cjs');
  fs.writeFileSync(serverFile, `const fs = require('fs');
const say = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
const note = (s) => fs.appendFileSync(${JSON.stringify(notes)}, s + '\\n');
require('readline').createInterface({ input: process.stdin }).on('line', (l) => {
  const { id, method, params } = JSON.parse(l);
  if (method === 'initialize') say({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 's', version: '1' } } });
  if (method === 'tools/list') say({ id, result: { tools: ['slow', 'stuck'].map((name) => ({ name, inputSchema: { type: 'object' } })) } });
  if (method === 'tools/call') note('asked ' + params.name + ' ' + id);
  if (method === 'tools/call' && params.name === 'slow') setTimeout(() => say({ id, result: { content: [{ type: 'text', text: 'done after a while' }] } }), 1000);
  if (method === 'notifications/cancelled') note('cancelled ' + params.requestId);
});`);
  // In the bridge a minute passes in 0.3 seconds, so ten take 3: a limit of 60 seconds would end "slow" first.
  const quick = path.join(dir, 'quick.cjs');
  fs.writeFileSync(quick, "const real = globalThis.setTimeout; globalThis.setTimeout = (f, ms, ...a) => real(f, ms >= 60000 ? ms / 200 : ms, ...a);");
  const { createServer } = await import('node:http');
  const server = { name: 'shared', transport: 'stdio', command: process.execPath, args: [serverFile], env: {}, secretEnv: [], headers: {}, secretHeaders: [] };
  const hub = createServer((req, res) => res.end(JSON.stringify(req.url === '/bridge/servers' ? { servers: [server] } : { tools: [] })));
  await new Promise((r) => hub.listen(0, '127.0.0.1', r));
  const cli = await bridgeOf(dir, { AIVENUE_URL: `http://127.0.0.1:${hub.address().port}`, AIVENUE_SESSION: 's', AIVENUE_PROXY: '1', NODE_OPTIONS: `--require ${JSON.stringify(quick.replace(/\\/g, '/'))}` });
  try {
    assert.deepEqual((await cli.listTools()).tools.map((x) => x.name), ['shared__slow', 'shared__stuck']);
    const slow = await cli.callTool({ name: 'shared__slow', arguments: {} }).then((r) => r.content[0].text, (e) => `failed: ${e.message}`);
    assert.equal(slow, 'done after a while');
    // As the MCP SDK does it when a CLI's own limit passes, or its user stops the turn.
    await assert.rejects(cli.callTool({ name: 'shared__stuck', arguments: {} }, undefined, { timeout: 400 }), /timed out/i);
    const said = await until(() => /cancelled \d+/.test(fs.readFileSync(notes, 'utf8')) && fs.readFileSync(notes, 'utf8'), 'the shared server to be told', 2000);
    assert.equal(/cancelled (\d+)/.exec(said)[1], /asked stuck (\d+)/.exec(said)[1]);
  } finally {
    await cli.close();
    hub.closeAllConnections();
    hub.close();
  }
});

test('操作只執行一次，hub 重新啟動之後也一樣（操作紀錄存在資料資料夾）', async () => {
  const dir = tmp('oplog');
  let { hub, ep } = await sharedHub(dir);
  agents(hub);
  const a = await windowOf(ep, 'win-a', path.join(dir, 'projA'));
  let va = new View(ep, a.id);
  const id = await va.call('workflows.start', { config: cfg(a.cwd) });
  await until(async () => (await status(va, id)) === 'completed', 'completion');
  const first = await va.call('workflows.rename', { id, title: 'first name' }, 'op-rename');
  await hub.close();
  ({ hub, ep } = await sharedHub(dir));
  try {
    await windowOf(ep, 'win-a', path.join(dir, 'projA'));
    va = new View(ep, 'win-a');
    // The same operation again (sent before the restart, answered never): its first answer, not a second rename.
    const again = await va.call('workflows.rename', { id, title: 'second name' }, 'op-rename');
    assert.deepEqual(again, first);
    assert.equal((await va.call('workflows.get', { id })).config.title, 'first name');
    // A new operation runs.
    await va.call('workflows.rename', { id, title: 'second name' });
    assert.equal((await va.call('workflows.get', { id })).config.title, 'second name');
  } finally {
    await hub.close();
  }
});

// ---------- the hub as its own process (dist/hub.cjs), as the extension starts it ----------

/** daemon.ts with stand-in agents: each turn is logged; a turn waits for a "release" file, then hands in its work. */
async function daemonScript(dir) {
  const out = await build({
    ...common,
    entryPoints: [path.join(root, 'packages/vscode/src/daemon.ts')],
    banner: {
      js: `globalThis.__fakeAgent = async (o) => {
  const fs = require('fs'), path = require('path');
  fs.appendFileSync(process.env.FAKE_LOG, 'turn\\n');
  fs.mkdirSync(o.tmpDir, { recursive: true });
  fs.writeFileSync(path.join(o.tmpDir, 'mcp-' + Date.now() + '.json'), 'sk-secret');
  const release = path.join(path.dirname(process.env.FAKE_LOG), 'release');
  while (!fs.existsSync(release) && !o.signal?.aborted) await new Promise((r) => setTimeout(r, 50));
  const done = { lastSeq: (o.seqStart ?? 0) + 1, exitCode: 0, resumed: false, finalText: 'done' };
  if (o.signal?.aborted) return { ...done, exitCode: 1, finalText: '', error: 'Cancelled' };
  await fetch(o.bridge.env.AIVENUE_URL + '/bridge/call', { method: 'POST', headers: { 'content-type': 'application/json', 'x-aivenue-session': o.bridge.env.AIVENUE_SESSION }, body: JSON.stringify({ name: 'submit_work', arguments: { summary: 'done' } }) });
  return done;
};`,
    },
  });
  const file = path.join(dir, 'hub-under-test.cjs');
  fs.writeFileSync(file, out.outputFiles[0].text);
  // daemon.ts serves the UI next to itself.
  fs.mkdirSync(path.join(dir, 'ui'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'ui', 'index.html'), '<html><head></head><body></body></html>');
  return file;
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test(
  '共用 hub 是獨立程序：兩個視窗同時啟動只會有一個 hub；hub 被強制結束後重新啟動，進行中的工作只恢復一次；視窗全關後 hub 自己結束',
  { timeout: 120_000 },
  async () => {
    const dir = tmp('daemon');
    const home = path.join(dir, 'home');
    const script = await daemonScript(dir);
    const fakeLog = path.join(dir, 'turns.log');
    fs.writeFileSync(fakeLog, '');
    const env = { ...process.env, AIVENUE_HOME: home, AIVENUE_HUB_GRACE_MS: '1500', FAKE_LOG: fakeLog };
    let spawned = 0;
    const start = () => {
      spawned++;
      const child = spawn(process.execPath, [script], { env, detached: true, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
      child.stdin.end(JSON.stringify({ version: 'test', secrets: {} }));
      child.unref();
    };
    const turns = () => fs.readFileSync(fakeLog, 'utf8').split('\n').filter(Boolean).length;
    // The files with keys that turns were given.
    const keys = () => fs.readdirSync(home, { recursive: true }).filter((f) => /mcp-\d+\.json$/.test(f)).length;
    const pids = [];
    try {
      // Two windows start at the same moment; each may start a hub. One serves both.
      const [cha, chb] = await Promise.all([
        ensureHub({ dataDir: home, windowId: 'win-a', handlers: {}, spawn: start, timeoutMs: 30_000 }),
        ensureHub({ dataDir: home, windowId: 'win-b', handlers: {}, spawn: start, timeoutMs: 30_000 }),
      ]);
      pids.push(cha.endpoint.pid);
      assert.equal(cha.endpoint.pid, chb.endpoint.pid, 'one hub for both windows');
      cha.state({ cwd: path.join(dir, 'proj') });
      const st = await cha.control('status');
      assert.equal(st.windows, 2);
      await sleep(1000);
      // Every hub process started either serves or has exited (it found the first one's lock).
      const log = fs.readFileSync(path.join(home, 'logs', 'vscode-hub.log'), 'utf8');
      assert.equal((log.match(/serving on port/g) ?? []).length, 1, log);
      assert.equal((log.match(/another hub serves/g) ?? []).length, spawned - 1, log);
      // A workflow, from window A.
      fs.mkdirSync(path.join(dir, 'proj'), { recursive: true });
      const va = new View(cha.endpoint, 'win-a');
      const id = await va.call('workflows.start', { config: cfg(path.join(dir, 'proj')) });
      await until(() => turns() === 1, 'the agent to start');
      // On disk as running (saves are batched for a moment), as a workflow cut off by a crash is.
      await until(() => { try { return JSON.parse(fs.readFileSync(path.join(home, 'runs', id, 'run.json'), 'utf8')).status === 'running'; } catch { return false; } }, 'the workflow saved as running');
      va.close();
      // The hub is killed (a crash): both windows lose it and connect again, starting a new one.
      process.kill(cha.endpoint.pid, 'SIGKILL');
      await until(() => !alive(cha.endpoint.pid), 'the hub to end');
      const [na, nb] = await Promise.all([
        ensureHub({ dataDir: home, windowId: 'win-a', handlers: {}, spawn: start, timeoutMs: 30_000 }),
        ensureHub({ dataDir: home, windowId: 'win-b', handlers: {}, spawn: start, timeoutMs: 30_000 }),
      ]);
      pids.push(na.endpoint.pid);
      assert.equal(na.endpoint.pid, nb.endpoint.pid);
      assert.notEqual(na.endpoint.pid, cha.endpoint.pid);
      // The interrupted workflow resumes once (one more turn), not once per window.
      await until(() => turns() === 2, 'the resumed turn', 20_000);
      await until(() => keys() === 1, "only the running turn's file with keys (the one the crash left is gone)");
      fs.writeFileSync(path.join(dir, 'release'), '');
      const vb = new View(na.endpoint, 'win-b');
      await until(async () => (await status(vb, id)) === 'completed', 'completion', 20_000);
      await sleep(4000); // past another auto-resume window
      assert.equal(turns(), 2, 'resumed once only');
      vb.close();
      // Both windows close: the hub stops by itself after the grace period, and removes its endpoint file. (Another window
      // that only listens, Aivenue never opened in it, does not keep it.)
      await openChannel(na.endpoint, 'win-listens', {}, 3000, true);
      na.close();
      nb.close();
      await until(() => !alive(na.endpoint.pid), 'the hub to stop after the last window', 15_000);
      assert.equal(fs.existsSync(endpointFile(home)), false);
      assert.equal(readEndpoint(home), undefined);
      assert.equal(keys(), 0, 'it ended right after closing, and left no keys on the disk');
    } finally {
      for (const pid of pids) if (alive(pid)) process.kill(pid);
    }
  },
);

test('另一段對話存不進硬碟時，這一段的操作照樣成功；存不進去的那一段，你的操作也算做完，由那段對話說一次存不進去，hub 照常執行；操作本身失敗時，說的是它自己的原因', async () => {
  const nfs = createRequire(import.meta.url)('node:fs');
  const { renameSync } = nfs;
  const dir = tmp('unsaved');
  const { hub, ep } = await sharedHub(dir);
  const a = await windowOf(ep, 'win-a', path.join(dir, 'projA'));
  const va = new View(ep, a.id);
  const fake = agents(hub, { hold: true });
  const { store } = hub.orchestrator.d;
  try {
    const [bad, good] = [await va.call('workflows.start', { config: cfg(a.cwd) }), await va.call('workflows.start', { config: cfg(a.cwd) })];
    await until(() => fake.turns.length === 2, 'both agents to work');
    const title = (id) => JSON.parse(fs.readFileSync(path.join(dir, 'runs', id, 'run.json'), 'utf8')).config.title;
    nfs.renameSync = (from, to) => {
      if (String(to).includes(bad)) throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
      return renameSync(from, to);
    };
    // The one that cannot be saved has a change waiting when something is done to the other.
    store.save(hub.orchestrator.runs.get(bad));
    assert.equal((await va.call('workflows.rename', { id: good, title: 'renamed' })).title, 'renamed');
    assert.equal(title(good), 'renamed');
    /** The run was fine until the operation that comes now. */
    const fine = () => {
      store.unsaved.clear();
      clearTimeout(store.saveTimers.get(bad));
      store.saveTimers.delete(bad);
    };
    fine();
    assert.equal((await va.call('workflows.rename', { id: bad, title: 'not saved' })).title, 'not saved');
    assert.equal((await va.call('workflows.get', { id: bad })).config.title, 'not saved');
    // One that fails after it changed something.
    fine();
    const { rename } = hub.orchestrator;
    hub.orchestrator.rename = (id) => {
      store.save(hub.orchestrator.runs.get(id));
      throw new Error('a reason of its own');
    };
    await assert.rejects(va.call('workflows.rename', { id: bad, title: 'x' }), /^Error: a reason of its own$/);
    hub.orchestrator.rename = rename;
    const said = (id) => hub.orchestrator.runs.get(id).log.filter((l) => /存不到硬碟|cannot be saved/.test(l.text)).length;
    assert.deepEqual([said(bad), said(good)], [1, 0]);
    nfs.renameSync = renameSync;
    fake.release();
    await until(() => ['completed', 'completed'].join() === [bad, good].map((id) => hub.orchestrator.runs.get(id).status).join(), 'both to end');
    await hub.close();
    assert.equal(title(bad), 'not saved', 'saved with what came meanwhile');
  } finally {
    nfs.renameSync = renameSync;
    await hub.close();
  }
});

test('硬碟滿了照樣送出的訊息，重送同一個操作不會開始第二次：同一個 hub 給原本的回覆；還沒存好 hub 就重新啟動，說的是不知道有沒有完成，不說已經做完', async () => {
  const nfs = createRequire(import.meta.url)('node:fs');
  const { renameSync } = nfs;
  const dir = tmp('unsaved-again');
  let { hub, ep } = await sharedHub(dir);
  try {
    const { cwd } = await windowOf(ep, 'win-a', path.join(dir, 'projA'));
    let view = new View(ep, 'win-a');
    let fake = agents(hub, { hold: true });
    const start = () => view.call('workflows.start', { config: cfg(cwd) }, 'start-once');
    // No room for a chat's record; the operation log, a small file, still gets in.
    nfs.renameSync = (from, to) => {
      if (String(to).startsWith(path.join(dir, 'runs'))) throw Object.assign(new Error('ENOSPC: no space left on device, rename'), { code: 'ENOSPC' });
      return renameSync(from, to);
    };
    const id = await start();
    await until(() => fake.turns.length, 'the agent to start');
    assert.equal(await start(), id);
    assert.deepEqual([[...hub.orchestrator.runs.keys()], fake.turns.length], [[id], 1]);
    await hub.close();
    nfs.renameSync = renameSync;
    ({ hub, ep } = await sharedHub(dir));
    fake = agents(hub, { hold: true });
    view = new View(ep, 'win-a');
    // The chat went with the first hub: called done, the page would open what is not there and drop what the user wrote.
    await assert.rejects(start(), /不知道有沒有完成|whether it finished is unknown/);
    assert.deepEqual([hub.orchestrator.runs.size, fake.turns.length], [0, 0]);
  } finally {
    nfs.renameSync = renameSync;
    await hub.close();
  }
});

test('回覆成功的那一刻，改變已經在磁碟上（不等 400 ms 後的存檔）：執行中追加的訊息、改名', async () => {
  const dir = tmp('answered-on-disk');
  const { hub, ep } = await sharedHub(dir);
  const fake = agents(hub, { hold: true });
  try {
    const a = await windowOf(ep, 'win-a', path.join(dir, 'projA'));
    const va = new View(ep, a.id);
    const id = await va.call('workflows.start', { config: cfg(a.cwd) });
    await until(() => fake.turns.length === 1, 'the agent to start');
    const disk = () => JSON.parse(fs.readFileSync(path.join(dir, 'runs', id, 'run.json'), 'utf8'));
    const { store } = hub.orchestrator.d;
    const run = hub.orchestrator.runs.get(id);
    // Nothing waiting to be saved: what is on disk when an answer arrives is all a crash right then would leave.
    store.saveNow(run);
    await va.call('workflows.say', { id, text: 'CRITICAL_USER_REQUEST' });
    assert.deepEqual((disk().userMessages ?? []).map((m) => m.text), ['CRITICAL_USER_REQUEST']);
    store.saveNow(run);
    await va.call('workflows.rename', { id, title: 'renamed before the answer' });
    assert.equal(disk().config.title, 'renamed before the answer');
  } finally {
    fake.release();
    await hub.close();
  }
});

test(
  'hub 回覆成功後立刻被強制結束：執行中追加的訊息和改名都已在磁碟上；重新啟動後重送同一個操作，不重複也不遺失',
  { timeout: 120_000 },
  async () => {
    const dir = tmp('crash-after-answer');
    const home = path.join(dir, 'home');
    const script = await daemonScript(dir);
    const fakeLog = path.join(dir, 'turns.log');
    fs.writeFileSync(fakeLog, '');
    const env = { ...process.env, AIVENUE_HOME: home, AIVENUE_HUB_GRACE_MS: '1500', FAKE_LOG: fakeLog };
    const start = () => {
      const child = spawn(process.execPath, [script], { env, detached: true, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
      child.stdin.end(JSON.stringify({ version: 'test', secrets: {} }));
      child.unref();
    };
    const turns = () => fs.readFileSync(fakeLog, 'utf8').split('\n').filter(Boolean).length;
    const onDisk = (id) => JSON.parse(fs.readFileSync(path.join(home, 'runs', id, 'run.json'), 'utf8'));
    const pids = [];
    try {
      const ch = await ensureHub({ dataDir: home, windowId: 'win-a', handlers: {}, spawn: start, timeoutMs: 30_000 });
      pids.push(ch.endpoint.pid);
      fs.mkdirSync(path.join(dir, 'proj'), { recursive: true });
      ch.state({ cwd: path.join(dir, 'proj') });
      const va = new View(ch.endpoint, 'win-a');
      const id = await va.call('workflows.start', { config: cfg(path.join(dir, 'proj')) });
      await until(() => turns() === 1, 'the agent to start');
      await until(() => { try { return onDisk(id).status === 'running'; } catch { return false; } }, 'the workflow saved as running');
      // Answered as done; then the hub dies at once (no shutdown, no pending save gets its turn).
      const said = await va.call('workflows.say', { id, text: 'CRITICAL_USER_REQUEST' }, 'crash-say');
      const renamed = await va.call('workflows.rename', { id, title: 'renamed before the crash' }, 'crash-rename');
      process.kill(ch.endpoint.pid, 'SIGKILL');
      await until(() => !alive(ch.endpoint.pid), 'the hub to end');
      va.close();
      ch.close();
      // What the window was told is on disk.
      const saved = onDisk(id);
      assert.deepEqual((saved.userMessages ?? []).map((m) => m.text), ['CRITICAL_USER_REQUEST']);
      assert.equal(saved.config.title, 'renamed before the crash');
      // A new hub; the window sends both operations again (it never knew they arrived): answered as before, not run twice.
      const nc = await ensureHub({ dataDir: home, windowId: 'win-a', handlers: {}, spawn: start, timeoutMs: 30_000 });
      pids.push(nc.endpoint.pid);
      const vb = new View(nc.endpoint, 'win-a');
      assert.deepEqual(await vb.call('workflows.say', { id, text: 'CRITICAL_USER_REQUEST' }, 'crash-say'), said);
      assert.deepEqual(await vb.call('workflows.rename', { id, title: 'renamed before the crash' }, 'crash-rename'), renamed);
      const now = await vb.call('workflows.get', { id });
      assert.deepEqual((now.userMessages ?? []).map((m) => m.text), ['CRITICAL_USER_REQUEST']);
      assert.equal(now.config.title, 'renamed before the crash');
      fs.writeFileSync(path.join(dir, 'release'), '');
      vb.close();
      nc.close();
    } finally {
      for (const pid of pids) if (alive(pid)) process.kill(pid);
    }
  },
);

test('工作流已存、操作紀錄還沒存時 hub 停止：重送同一個操作得到原本的回覆，不會再執行一次（訊息不會變兩份）', async () => {
  const dir = tmp('op-with-run');
  const nfs = createRequire(import.meta.url)('node:fs');
  const realRename = nfs.renameSync;
  let first = await sharedHub(dir);
  let fake = agents(first.hub, { hold: true });
  let second;
  try {
    const a = await windowOf(first.ep, 'win-a', path.join(dir, 'projA'));
    const va = new View(first.ep, a.id);
    const id = await va.call('workflows.start', { config: cfg(a.cwd) });
    await until(() => fake.turns.length === 1, 'the agent to start');
    // The hub stops right after the run is saved, before its operation log is: that file is never written.
    nfs.renameSync = function (from, to) {
      if (String(to).endsWith('hub-ops-vscode.json')) throw new Error('stopped before the operation log was saved');
      return realRename.apply(this, arguments);
    };
    const answer = await va.call('workflows.say', { id, text: 'CRITICAL_USER_REQUEST' }, 'say-once');
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'runs', id, 'run.json'), 'utf8'));
    assert.deepEqual(onDisk.userMessages.map((m) => m.text), ['CRITICAL_USER_REQUEST']);
    // Each operation that changed the run is recorded with the change it made (starting it, then the message).
    assert.deepEqual(onDisk.ops.map((o) => [o.op, o.done]), [['win-a-1', true], ['say-once', true]]);
    assert.equal(onDisk.ops[0].result, id, 'the start answered with the new run');
    nfs.renameSync = realRename;
    va.close();
    a.ch.close();
    fake.release();
    await first.hub.close();
    first = undefined;

    // A new hub on the same data: its operation log does not know the operation; the run does.
    second = await sharedHub(dir);
    fake = agents(second.hub, { hold: true });
    const b = await windowOf(second.ep, 'win-a', path.join(dir, 'projA'));
    const vb = new View(second.ep, b.id);
    second.hub.orchestrator.resumeInterrupted(id);
    await until(async () => (await vb.call('workflows.get', { id }))?.status === 'running', 'resumed');
    const again = await vb.call('workflows.say', { id, text: 'CRITICAL_USER_REQUEST' }, 'say-once');
    assert.deepEqual(again, answer, 'the first answer, not a second run');
    const after = await vb.call('workflows.get', { id });
    assert.deepEqual(after.userMessages.map((m) => m.text), ['CRITICAL_USER_REQUEST'], 'the message is there once');
    // A new operation still runs.
    await vb.call('workflows.say', { id, text: 'another' }, 'say-two');
    assert.equal((await vb.call('workflows.get', { id })).userMessages.length, 2);
    vb.close();
    b.ch.close();
  } finally {
    nfs.renameSync = realRename;
    fake.release();
    await first?.hub.close();
    await second?.hub.close();
  }
});

test('經 WebSocket 接續中斷的工作流：回覆的是工作流本身也不會存成自己的一部分；能回覆、能存檔；重啟後重送同一個操作不會再接續一次', async () => {
  const dir = tmp('resume-rpc');
  const nfs = createRequire(import.meta.url)('node:fs');
  const realRename = nfs.renameSync;
  const runFile = (id) => path.join(dir, 'runs', id, 'run.json');
  let h = await sharedHub(dir);
  let fake = agents(h.hub, { hold: true });
  try {
    let w = await windowOf(h.ep, 'win-a', path.join(dir, 'projA'));
    let v = new View(h.ep, w.id);
    const id = await v.call('workflows.start', { config: cfg(w.cwd) });
    await until(() => fake.turns.length === 1, 'the agent to start');
    h.hub.orchestrator.d.store.saveNow(h.hub.orchestrator.runs.get(id));
    v.close();
    w.ch.close();
    fake.release();
    await h.hub.close();

    // Reopened: resumed through the socket, as the page does. The hub stops before its operation log is saved.
    h = await sharedHub(dir);
    fake = agents(h.hub, { hold: true });
    w = await windowOf(h.ep, 'win-a', path.join(dir, 'projA'));
    v = new View(h.ep, w.id);
    nfs.renameSync = function (from, to) {
      if (String(to).endsWith('hub-ops-vscode.json')) throw new Error('stopped before the operation log was saved');
      return realRename.apply(this, arguments);
    };
    const resumed = await v.call('workflows.resumeInterrupted', { id }, 'resume-op');
    assert.equal(resumed.id, id, 'answered with the workflow');
    assert.equal(resumed.resumes, 1);
    const run = h.hub.orchestrator.runs.get(id);
    assert.ok(!(run.ops ?? []).some((o) => o.result === run), 'the run is not inside its own record');
    assert.doesNotThrow(() => JSON.stringify(run));
    h.hub.orchestrator.d.store.saveNow(run);
    const onDisk = JSON.parse(fs.readFileSync(runFile(id), 'utf8'));
    assert.deepEqual(onDisk.ops.find((o) => o.op === 'resume-op'), { op: 'resume-op', at: onDisk.ops.find((o) => o.op === 'resume-op').at, done: true, result: { $run: id } });
    await until(() => fake.turns.length === 1, 'the resumed agent');
    nfs.renameSync = realRename;
    v.close();
    w.ch.close();
    fake.release();
    await h.hub.close();

    // Reopened again (the workflow is interrupted again): the same operation resent is answered, not run again.
    h = await sharedHub(dir);
    fake = agents(h.hub, { hold: true });
    w = await windowOf(h.ep, 'win-a', path.join(dir, 'projA'));
    v = new View(h.ep, w.id);
    const again = await v.call('workflows.resumeInterrupted', { id }, 'resume-op');
    assert.equal(again.id, id);
    assert.equal(h.hub.orchestrator.runs.get(id).resumes, 1, 'not resumed a second time');
    assert.equal(h.hub.orchestrator.runs.get(id).status, 'interrupted');
    assert.equal(fake.turns.length, 0, 'no agent ran again');
    v.close();
    w.ch.close();
  } finally {
    nfs.renameSync = realRename;
    fake.release();
    await h?.hub.close();
  }
});

test('外部效果的操作（上傳附件）：執行前先在操作紀錄記下「已開始」；hub 在記下結果前停止，重啟後重送會回覆「結果未知」而不再執行，檔案只有一份', async () => {
  const dir = tmp('outside-effect');
  const nfs = createRequire(import.meta.url)('node:fs');
  const realRename = nfs.renameSync;
  const uploads = () => {
    const root = path.join(dir, 'uploads-vscode');
    return fs.existsSync(root) ? fs.readdirSync(root).length : 0;
  };
  let h = await sharedHub(dir);
  try {
    let w = await windowOf(h.ep, 'win-a', path.join(dir, 'projA'));
    let v = new View(h.ep, w.id);
    // Answered normally: the same operation sent again gets the same answer and uploads nothing more.
    const first = await v.call('attachments.upload', { name: 'a.txt', mime: 'text/plain', data: Buffer.from('one').toString('base64') }, 'up-ok');
    assert.deepEqual(await v.call('attachments.upload', { name: 'a.txt', mime: 'text/plain', data: Buffer.from('one').toString('base64') }, 'up-ok'), first);
    assert.equal(uploads(), 1);
    // The hub stops after the upload, before its result is written: only "started" is on disk.
    let writes = 0;
    nfs.renameSync = function (from, to) {
      if (String(to).endsWith('hub-ops-vscode.json') && ++writes > 1) throw new Error('stopped before the result was written');
      return realRename.apply(this, arguments);
    };
    await v.call('attachments.upload', { name: 'b.txt', mime: 'text/plain', data: Buffer.from('two').toString('base64') }, 'up-cut');
    nfs.renameSync = realRename;
    assert.equal(uploads(), 2);
    const ops = JSON.parse(fs.readFileSync(path.join(dir, 'hub-ops-vscode.json'), 'utf8'));
    assert.equal(ops['up-cut'].started, true, 'marked as started before it ran');
    v.close();
    w.ch.close();
    await h.hub.close();

    h = await sharedHub(dir);
    w = await windowOf(h.ep, 'win-a', path.join(dir, 'projA'));
    v = new View(h.ep, w.id);
    await assert.rejects(v.call('attachments.upload', { name: 'b.txt', mime: 'text/plain', data: Buffer.from('two').toString('base64') }, 'up-cut'), /不知道有沒有完成|whether it finished is unknown/);
    assert.equal(uploads(), 2, 'not uploaded a second time');
    // A new upload (a new operation) still runs.
    await v.call('attachments.upload', { name: 'c.txt', mime: 'text/plain', data: Buffer.from('three').toString('base64') }, 'up-new');
    assert.equal(uploads(), 3);
    v.close();
    w.ch.close();
  } finally {
    nfs.renameSync = realRename;
    await h?.hub.close();
  }
});

test('外部效果的操作：「已開始」寫不進操作紀錄時不執行（附件不會多一份），並回報原因；磁碟恢復後重送會正常執行一次', async () => {
  const dir = tmp('mark-fails');
  const nfs = createRequire(import.meta.url)('node:fs');
  const realRename = nfs.renameSync;
  const uploads = () => {
    const root = path.join(dir, 'uploads-vscode');
    return fs.existsSync(root) ? fs.readdirSync(root).length : 0;
  };
  const h = await sharedHub(dir);
  try {
    const w = await windowOf(h.ep, 'win-a', path.join(dir, 'projA'));
    const v = new View(h.ep, w.id);
    const args = { name: 'a.txt', mime: 'text/plain', data: Buffer.from('one').toString('base64') };
    // The very first write (the mark) fails.
    nfs.renameSync = function (from, to) {
      if (String(to).endsWith('hub-ops-vscode.json')) throw Object.assign(new Error('EIO: i/o error, rename'), { code: 'EIO' });
      return realRename.apply(this, arguments);
    };
    await assert.rejects(v.call('attachments.upload', args, 'up-unmarked'), /無法在操作紀錄記下這個操作（EIO[^）]*），為了避免重複執行，沒有執行它|could not be recorded in the operation log/);
    assert.equal(uploads(), 0, 'nothing uploaded');
    nfs.renameSync = realRename;
    // The disk works again: the same operation runs, once.
    await v.call('attachments.upload', args, 'up-unmarked');
    assert.equal(uploads(), 1);
    await v.call('attachments.upload', args, 'up-unmarked');
    assert.equal(uploads(), 1, 'and only once');
    v.close();
    w.ch.close();
  } finally {
    nfs.renameSync = realRename;
    await h.hub.close();
  }
});

test('指定 CLI 的程式：選檔視窗開在發出操作的那個視窗，關掉不選就什麼都不變；瀏覽器用填的路徑；兩者都沒有是改回自動尋找', async () => {
  const dir = tmp('program');
  const { hub, ep } = await sharedHub(dir);
  globalThis.__programs = [];
  try {
    const picks = [['C:\\tools\\codex.exe'], undefined];
    const other = await windowOf(ep, 'win-b', path.join(dir, 'projB'));
    const ch = await openChannel(ep, 'win-a', { pickFiles: () => picks.shift() });
    const v = new View(ep, 'win-a');
    await v.call('providers.setProgram', { id: 'codex', pick: true });
    await v.call('providers.setProgram', { id: 'codex', pick: true });
    await v.call('providers.setProgram', { id: 'codex', path: '/opt/codex' });
    await v.call('providers.setProgram', { id: 'codex' });
    assert.deepEqual(globalThis.__programs, [['codex', 'C:\\tools\\codex.exe'], ['codex', '/opt/codex'], ['codex', undefined]]);
    assert.equal(picks.length, 0, 'asked twice');
    assert.deepEqual(other.asked, [], 'not in the other window');
    v.close();
    ch.close();
    other.ch.close();
  } finally {
    await hub.close();
  }
});

test('重新檢查供應商時重讀 PATH：Aivenue 開著時加進 PATH 的資料夾，整頁或單獨一家重新檢查就找得到，不用重新啟動', async () => {
  // What Windows keeps in its registry, or the login shell on Linux, played by the program that is asked for it.
  const cp = createRequire(import.meta.url)('node:child_process');
  const real = cp.execFileSync;
  let folder = path.resolve('/tools/one');
  cp.execFileSync = function (file, args) {
    if (file === 'reg') return `\r\n    Path    REG_SZ    ${folder}\r\n`;
    if (args?.[0] === '-ilc') return `__AIVENUE__${folder}__AIVENUE__`;
    return real.apply(this, arguments);
  };
  const dir = tmp('path');
  const { hub, ep } = await sharedHub(dir);
  try {
    const w = await windowOf(ep, 'win-a', path.join(dir, 'projA'));
    const v = new View(ep, w.id);
    for (const [name, params] of [['one', {}], ['two', {}], ['three', { id: 'fake' }]]) {
      folder = path.resolve('/tools', name);
      await v.call('providers.refresh', params);
      assert.ok(globalThis.__searched.split(path.delimiter).includes(folder), `${folder}: ${globalThis.__searched}`);
    }
    v.close();
    w.ch.close();
  } finally {
    cp.execFileSync = real;
    await hub.close();
  }
});

test('每個會改東西的 hub 方法都依實際行為歸類：外部效果不重送、和工作流一起記、做兩次結果相同，三者擇一；新增帳號、從目錄新增、測試供應商在外部效果裡', async () => {
  const { NOT_REPLAYED, RECORDED_WITH_RUN, SAME_TWICE } = mod.exports;
  const src = fs.readFileSync(path.join(root, 'packages/core/src/hub.ts'), 'utf8');
  const methods = [...src.matchAll(/^ {4}'([a-zA-Z]+\.[a-zA-Z.]+)': /gm)].map((m) => m[1]);
  const readOnly = new Set([...src.match(/const READ_ONLY = new Set\(\[([\s\S]*?)\]\);/)[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));
  assert.ok(methods.length > 100, `found ${methods.length} methods`);
  const groups = [NOT_REPLAYED, RECORDED_WITH_RUN, SAME_TWICE];
  for (const m of methods) {
    if (readOnly.has(m)) {
      assert.ok(!groups.some((g) => g.has(m)), `${m} is read-only and in a group`);
      continue;
    }
    const n = groups.filter((g) => g.has(m)).length;
    assert.equal(n, 1, `${m}: in ${n} groups (each method that changes something must be in exactly one)`);
  }
  for (const g of groups) for (const m of g) assert.ok(methods.includes(m), `${m} is not a hub method`);
  for (const m of ['providers.addAccount', 'catalog.add', 'providers.test', 'skills.openFolder']) assert.ok(NOT_REPLAYED.has(m), m);
});

test('外部效果的操作還在執行時，之後再完成 2,000 多筆操作也不會把它的「已開始」擠掉；重啟後重送不再執行；超過 10 分鐘的「已開始」仍擋住重送', async () => {
  const { OpLog } = mod.exports;
  const dir = tmp('mark-kept');
  const file = path.join(dir, 'hub-ops.json');
  const log = new OpLog(file);
  let release;
  let effects = 0;
  const slow = log.once('install-1', () => (effects++, new Promise((r) => (release = r))), undefined, true);
  // Many other operations finish while it runs (more than the log keeps).
  for (let i = 0; i < 2100; i++) await log.once(`other-${i}`, () => i);
  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(onDisk['install-1']?.started, true, 'its mark is still on disk');
  assert.ok(Object.keys(onDisk).length <= 2001);
  // The hub restarts while it still runs: a resend of it is not run.
  await assert.rejects(new OpLog(file).once('install-1', () => effects++, undefined, true), /不知道有沒有完成|whether it finished is unknown/);
  assert.equal(effects, 1);
  release('done');
  assert.equal(await slow, 'done');
  // A mark from a hub that stopped long ago (older than the 10 minutes answers are kept): still not run again.
  const old = JSON.parse(fs.readFileSync(file, 'utf8'));
  old['install-2'] = { at: Date.now() - 2 * 60 * 60_000, started: true };
  fs.writeFileSync(file, JSON.stringify(old));
  await assert.rejects(new OpLog(file).once('install-2', () => effects++, undefined, true), /不知道有沒有完成|whether it finished is unknown/);
  assert.equal(effects, 1);
});

test('未確認完成的「已開始」沒有時間期限：執行超過一天、重啟後重送仍不再執行；和回覆分開保留，只有超過 1,000 筆時才先清最舊、不在執行中的', async () => {
  const { OpLog } = mod.exports;
  const dir = tmp('mark-no-expiry');
  const file = path.join(dir, 'hub-ops.json');
  const realNow = Date.now;
  let shift = 0;
  Date.now = () => realNow() + shift;
  try {
    // The reported case: it still runs when the clock passes a day; other operations finish meanwhile.
    const log = new OpLog(file);
    let effects = 0;
    let release;
    const slow = log.once('long-1', () => (effects++, new Promise((r) => (release = r))), undefined, true);
    shift = 25 * 60 * 60_000;
    for (let i = 0; i < 50; i++) await log.once(`later-${i}`, () => i);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))['long-1']?.started, true, 'its mark is still on disk after a day');
    // The hub restarts (its end never seen): a resend is not run, a day or a week later.
    await assert.rejects(new OpLog(file).once('long-1', () => effects++, undefined, true), /不知道有沒有完成|whether it finished is unknown/);
    shift = 8 * 24 * 60 * 60_000;
    const reloaded = new OpLog(file);
    for (let i = 0; i < 50; i++) await reloaded.once(`week-${i}`, () => i);
    await assert.rejects(reloaded.once('long-1', () => effects++, undefined, true), /不知道有沒有完成|whether it finished is unknown/);
    assert.equal(effects, 1);
    // Answers still go after 10 minutes; the mark does not.
    const kept = Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')));
    assert.ok(!kept.some((k) => k.startsWith('later-')), 'answers of a week ago are gone');
    assert.ok(kept.includes('long-1'));
    // It finishes in the first hub: its answer replaces its mark there.
    release('done');
    assert.equal(await slow, 'done');
    assert.equal(await log.once('long-1', () => effects++, undefined, true), 'done');
    assert.equal(effects, 1);

    // The one limit: more than 1,000 marks of operations no longer running. The oldest go first; a running one stays.
    shift = 0;
    const many = {};
    for (let i = 0; i < 1003; i++) many[`m-${i}`] = { at: Date.now() - (2000 - i) * 60_000, started: true };
    fs.writeFileSync(file, JSON.stringify(many));
    const capped = new OpLog(file);
    let releaseLive;
    const live = capped.once('live', () => new Promise((r) => (releaseLive = r)), undefined, true);
    await capped.once('plain', () => 'x');
    const marks = Object.entries(JSON.parse(fs.readFileSync(file, 'utf8'))).filter(([, d]) => d.started).map(([k]) => k);
    assert.ok(marks.includes('live'), 'the running one stays');
    assert.equal(marks.length, 1001, '1,000 not running, plus the running one');
    for (const k of ['m-0', 'm-1', 'm-2']) assert.ok(!marks.includes(k), `${k} (oldest) went`);
    for (const k of ['m-3', 'm-1002']) assert.ok(marks.includes(k), `${k} stays`);
    await assert.rejects(new OpLog(file).once('m-3', () => effects++, undefined, true), /不知道有沒有完成|whether it finished is unknown/);
    releaseLive('ok');
    await live;
  } finally {
    Date.now = realNow;
  }
});

test('標記超過上限時寫入失敗：新操作的「已開始」寫不進去被拒絕，被它擠掉的舊標記完整還原，同一個服務重送舊操作仍不執行；操作完成時寫不進去也一樣；寫入成功後才真的清掉', async () => {
  const { OpLog } = mod.exports;
  const nfs = createRequire(import.meta.url)('node:fs');
  const realRename = nfs.renameSync;
  const dir = tmp('mark-trim-failed');
  const file = path.join(dir, 'hub-ops.json');
  const many = {};
  for (let i = 0; i < 1001; i++) many[`m-${i}`] = { at: Date.now() - (2000 - i) * 60_000, started: true };
  fs.writeFileSync(file, JSON.stringify(many));
  const writes = (ok) => {
    nfs.renameSync = ok
      ? realRename
      : function (from, to) {
          if (String(to) === file) throw Object.assign(new Error('EIO: i/o error, rename'), { code: 'EIO' });
          return realRename.apply(this, arguments);
        };
  };
  const unknown = /不知道有沒有完成|whether it finished is unknown/;
  const onDisk = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  let effects = 0;
  const log = new OpLog(file);
  try {
    // The review of c280ecc: the new operation's mark cannot be written. It is refused, not run...
    writes(false);
    await assert.rejects(log.once('new-1', () => effects++, undefined, true), /無法在操作紀錄記下這個操作（EIO|could not be recorded in the operation log/);
    writes(true);
    assert.equal(effects, 0);
    // ...and the oldest mark it would have pushed out is kept, here as on disk: a resend to this same hub is not run.
    assert.equal(onDisk()['m-0']?.started, true);
    await assert.rejects(log.once('m-0', () => effects++, undefined, true), unknown);
    assert.equal(effects, 0, 'the old operation did not run again');
    // An answer whose write fails pushes out nothing either.
    writes(false);
    assert.equal(await log.once('plain-1', () => 'x'), 'x');
    writes(true);
    await assert.rejects(log.once('m-0', () => effects++, undefined, true), unknown);
    assert.equal(effects, 0);
    // Once the file is written without it, the oldest has gone (the limit). A resend of that one may then run again,
    // by design; the others are still refused.
    assert.equal(await log.once('plain-2', () => 'y'), 'y');
    assert.equal(onDisk()['m-0'], undefined);
    assert.equal(onDisk()['m-1']?.started, true);
    assert.equal(await log.once('m-0', () => (effects++, 'ran'), undefined, true), 'ran');
    await assert.rejects(log.once('m-1', () => effects++, undefined, true), unknown);
    assert.equal(effects, 1);
  } finally {
    nfs.renameSync = realRename;
  }
});

test('操作紀錄啟動時正被別的程式占用：不當成空的，也不蓋掉它；讀得到之前不執行有外部效果的操作，讀得到之後，以前開始過的仍不會再執行一次', async () => {
  const { OpLog } = mod.exports;
  const nfs = createRequire(import.meta.url)('node:fs');
  const { readFileSync } = nfs;
  const file = path.join(tmp('ops-held'), 'hub-ops.json');
  const saved = JSON.stringify({ 'install-1': { at: Date.now() - 60_000, started: true } });
  fs.writeFileSync(file, saved);
  let effects = 0;
  let log;
  nfs.readFileSync = (f, ...rest) => {
    if (String(f) === file) throw Object.assign(new Error('EBUSY: resource busy or locked, open'), { code: 'EBUSY' });
    return readFileSync(f, ...rest);
  };
  try {
    log = new OpLog(file);
    assert.equal(await log.once('plain-1', () => 'x'), 'x');
    await assert.rejects(log.once('install-2', () => effects++, undefined, true), /沒有執行.*hub-ops\.json（EBUSY）|was not run.*hub-ops\.json/);
  } finally {
    nfs.readFileSync = readFileSync;
  }
  assert.equal(fs.readFileSync(file, 'utf8'), saved, 'not written over');
  await assert.rejects(log.once('install-1', () => effects++, undefined, true), /不知道有沒有完成|whether it finished is unknown/);
  assert.equal(effects, 0);
  await log.once('install-2', () => effects++, undefined, true);
  assert.deepEqual([effects, Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))).sort()], [1, ['install-1', 'install-2', 'plain-1']]);
});

test('操作紀錄的備援：資料裡記著做完（有回覆、錯誤）就照答；記著開始卻沒做完的，拒絕再執行', async () => {
  const { OpLog } = mod.exports;
  const log = new OpLog();
  let ran = 0;
  const fn = () => (ran++, 'ran');
  assert.equal(await log.once('a', fn, () => ({ done: true, result: 'first answer' })), 'first answer');
  await assert.rejects(log.once('b', fn, () => ({ done: true, error: 'it failed' })), /it failed/);
  await assert.rejects(log.once('c', fn, () => ({ done: false })), /不會再執行一次|not run again/);
  assert.equal(ran, 0);
  assert.equal(await log.once('d', fn, () => undefined), 'ran');
  assert.equal(ran, 1);
});


test(
  '共用 hub 當掉後：新的 hub 啟動時舊的鎖還沒被系統放開，它會讓出；視窗會再啟動一次，最後仍然連上（完整測試中重現的競爭）',
  { timeout: 90_000 },
  async () => {
    const dir = tmp('respawn');
    const home = path.join(dir, 'home');
    fs.mkdirSync(home, { recursive: true });
    const script = await daemonScript(dir);
    const env = { ...process.env, AIVENUE_HOME: home, AIVENUE_HUB_GRACE_MS: '1500', FAKE_LOG: path.join(dir, 'turns.log') };
    // The crashed hub: its address file is still there (nothing answers), and its lock is not released yet.
    fs.writeFileSync(endpointFile(home), JSON.stringify({ pid: 999999, port: 1, token: 'x', build: 'dev', version: 'test', startedAt: Date.now() }));
    const held = await holdOsLock(lockName(home, 'hub-vscode'));
    assert.ok(held, 'the test holds the hub lock');
    let spawned = 0;
    const start = () => {
      spawned++;
      const child = spawn(process.execPath, [script], { env, detached: true, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
      child.stdin.end(JSON.stringify({ version: 'test', secrets: {} }));
      child.unref();
    };
    const log = () => {
      try {
        return fs.readFileSync(path.join(home, 'logs', 'vscode-hub.log'), 'utf8');
      } catch {
        return '';
      }
    };
    let ch;
    try {
      const connecting = ensureHub({ dataDir: home, windowId: 'win-a', handlers: {}, spawn: start, timeoutMs: 30_000 });
      // The hub started first finds the lock and steps aside; then the system releases the dead hub's lock.
      await until(() => /another hub serves/.test(log()), 'the first hub to step aside', 20_000);
      await held.release();
      ch = await connecting;
      assert.ok(spawned >= 2, `started again (${spawned})`);
      assert.equal((log().match(/serving on port/g) ?? []).length, 1, log());
      assert.equal((await ch.control('status')).windows, 1);
    } finally {
      ch?.close();
      const ep = readEndpoint(home);
      if (ep && alive(ep.pid)) process.kill(ep.pid);
    }
  },
);
