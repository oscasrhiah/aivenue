import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from './lib/test-shard.mjs';
import { build } from 'esbuild';

/*
 * The UI's data hooks (packages/ui/src/api.ts) as a page uses them, without a browser: React is a stand-in that keeps
 * each useState value in a list and runs the effects when asked; the hub is a stand-in WebSocket that answers calls
 * and sends pushes. What a page shows comes from these values.
 */

const REACT = `
export const useState = (init) => {
  const i = globalThis.hookIndex++;
  if (!(i in globalThis.hookStates)) globalThis.hookStates[i] = typeof init === 'function' ? init() : init;
  return [globalThis.hookStates[i], (v) => { globalThis.hookStates[i] = typeof v === 'function' ? v(globalThis.hookStates[i]) : v; }];
};
export const useEffect = (f) => { globalThis.hookEffects.push(f); };
export const useMemo = (f) => f();
export const useRef = (v) => ({ current: v });
export const useSyncExternalStore = (subscribe, now) => { globalThis.hookEffects.push(() => subscribe(() => {})); return now(); };
`;

const bundled = await build({
  entryPoints: ['packages/ui/src/api.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
  logLevel: 'silent',
  plugins: [
    {
      name: 'hooks',
      setup(b) {
        b.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'stand-in' }));
        b.onLoad({ filter: /.*/, namespace: 'stand-in' }, () => ({ contents: REACT }));
        b.onLoad({ filter: /[\\/]ui[\\/]src[\\/]util\.ts$/ }, () => ({ contents: 'export const setPickedColors = () => {};' }));
      },
    },
  ],
});

/**
 * A hub that answers workflows.get with `runs[id]` and lets the test push. `vscode`: the page is in a VS Code webview
 * (acquireVsCodeApi; what it posts to the extension is kept, and the extension's messages are sent with `message`).
 */
function standInHub(runs, o = {}) {
  const sockets = [];
  const posted = [];
  const onMessage = [];
  globalThis.window = { __AIVENUE__: { wsUrl: 'ws://127.0.0.1:1/ws?token=t' }, addEventListener: (type, fn) => type === 'message' && onMessage.push(fn) };
  if (o.vscode) globalThis.acquireVsCodeApi = () => ({ postMessage: (m) => posted.push(m) });
  else delete globalThis.acquireVsCodeApi;
  globalThis.WebSocket = class {
    static OPEN = 1;
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      sockets.push(this);
      queueMicrotask(() => this.onopen?.());
    }
    send(text) {
      const m = JSON.parse(text);
      (this.sent ??= []).push(m);
      // Calls the stand-in hub leaves unanswered (the connection drops before the answer).
      if (o.silent?.has(m.method)) return;
      const result = m.method === 'workflows.get' ? (runs[m.params?.id] ?? null) : m.method === 'workflows.list' ? Object.values(runs).map((r) => ({ id: r.id, title: r.config.title })) : null;
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id: m.id, result }) }));
    }
    close() {
      this.readyState = 3;
      queueMicrotask(() => this.onclose?.());
    }
  };
  globalThis.hookIndex = 0;
  globalThis.hookStates = [];
  globalThis.hookEffects = [];
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', bundled.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  return {
    api: mod.exports,
    sockets,
    posted,
    push: (topic, data) => sockets.at(-1).onmessage({ data: JSON.stringify({ push: { topic, data } }) }),
    fromExtension: (data) => onMessage.forEach((fn) => fn({ data })),
  };
}
const tick = () => new Promise((r) => setTimeout(r, 10));

test('另一個視窗刪除對話：已開著這段對話的頁面清掉它並得知已刪除，不只是側欄清單', async () => {
  const run = { id: 'r1', config: { title: 'deleted conversation' } };
  const { api, push } = standInHub({ r1: run });
  // The page: its workflow (hook state 0) and whether it was deleted (hook state 1); the sidebar list (state 2).
  globalThis.hookIndex = 0;
  api.useWorkflow('r1');
  api.useDeleted('r1');
  api.useWorkflows();
  for (const f of globalThis.hookEffects.splice(0)) f();
  await tick();
  assert.equal(globalThis.hookStates[0]?.id, 'r1');
  assert.equal(globalThis.hookStates[1], false);
  // Another window deletes another chat: nothing changes here.
  push('deleted', { id: 'other' });
  await tick();
  assert.equal(globalThis.hookStates[0]?.id, 'r1');
  assert.equal(globalThis.hookStates[1], false);
  // Then this one (the hub tells every window, then sends the new list).
  push('deleted', { id: 'r1' });
  push('workflows', []);
  await tick();
  assert.equal(globalThis.hookStates[0], null, 'the open page no longer holds the deleted workflow');
  assert.equal(globalThis.hookStates[1], true, 'the page knows it was deleted');
  assert.deepEqual(globalThis.hookStates[2], []);
});

test('開啟對話時分得出還在載入和找不到：載入中是 undefined，沒有這段對話是 null；連線斷掉再連上時重新讀，讀到了就有', async () => {
  const runs = {};
  const { api, sockets } = standInHub(runs);
  api.useWorkflow('r9');
  for (const f of globalThis.hookEffects.splice(0)) f();
  assert.equal(globalThis.hookStates[0], undefined);
  await tick();
  assert.equal(globalThis.hookStates[0], null);
  runs.r9 = { id: 'r9', config: { title: 'back' } };
  sockets.at(-1).onopen();
  await tick();
  assert.equal(globalThis.hookStates[0]?.id, 'r9');
});

test('對話第一則的紀錄讀不出來：清單的標題用讀得到的那一則；整段都讀不出來才寫紀錄損壞', () => {
  const { api } = standInHub({});
  const w = (id, over) => ({ id, threadId: 'a', title: id, status: 'completed', createdAt: 1, updatedAt: 1, cwd: '', ...over });
  const lost = w('a', { title: '紀錄損壞 2026/3/4', status: 'interrupted', damaged: 'C:\\runs\\a' });
  const [both] = api.groupThreads([lost, w('b', { title: 'my chat', createdAt: 2 })]);
  assert.deepEqual([both.title, both.id, both.damaged, both.ids], ['my chat', 'b', undefined, ['a', 'b']]);
  const [alone] = api.groupThreads([lost]);
  assert.deepEqual([alone.title, alone.damaged], [lost.title, lost.damaged]);
});

test('刪除對話前要說的隔離副本：對話裡任何一則還沒處理都算，不只最新的那一則', () => {
  const { api } = standInHub({});
  const w = (id, threadId, createdAt, o = {}) => ({ id, threadId, title: id, status: 'completed', createdAt, updatedAt: createdAt, cwd: 'C:/p', ...o });
  const threads = api.groupThreads([w('a1', 'a1', 1, { copyLeft: true }), w('a2', 'a1', 2), w('b1', 'b1', 3), w('c1', 'c1', 4, { copyLeft: true, replacedBy: 'c2' }), w('c2', 'c1', 5)]);
  assert.deepEqual(threads.map((x) => [x.ids.join(), x.copyLeft]), [['c1,c2', true], ['b1', false], ['a1,a2', true]]);
});

test('刪除對話前要說的背景程序：對話裡每一則還在執行的都加進來，包括編輯後被取代的那一則', () => {
  const { api } = standInHub({});
  const w = (id, threadId, createdAt, o = {}) => ({ id, threadId, title: id, status: 'completed', createdAt, updatedAt: createdAt, cwd: 'C:/p', ...o });
  const threads = api.groupThreads([w('a1', 'a1', 1, { processes: 2 }), w('a2', 'a1', 2), w('b1', 'b1', 3), w('c1', 'c1', 4, { processes: 1, replacedBy: 'c2' }), w('c2', 'c1', 5, { processes: 1 })]);
  assert.deepEqual(threads.map((x) => [x.ids.join(), x.processes]), [['c1,c2', 2], ['b1', 0], ['a1,a2', 2]]);
});

test('用量與額度整個頁面只要一次：開哪一段對話都不會再向背景服務要（也就不會再問供應商），之後照推送更新；自動指派的預覽只在額度變了才重算', async () => {
  const { api, sockets, push } = standInHub({});
  await tick();
  const page = () => {
    globalThis.hookIndex = 0;
    const seen = { usage: api.useUsage(), quotas: api.useQuotas() };
    for (const f of globalThis.hookEffects.splice(0)) f();
    return seen;
  };
  assert.deepEqual(page().usage, []);
  await tick();
  page();
  page();
  await tick();
  assert.equal(sockets[0].sent.filter((m) => m.method === 'usage.get').length, 1);
  const read = (input, used) => [{ providerId: 'codex', today: { input }, official: { windows: [{ minutes: 300, usedPercent: used }] } }];
  push('usage', read(1, 97.2));
  const before = page();
  assert.equal(before.usage[0].official.windows[0].usedPercent, 97.2);
  push('usage', read(2, 97.3));
  assert.equal(page().usage[0].today.input, 2);
  assert.equal(page().quotas, before.quotas, 'more tokens counted: the same quota');
  push('usage', read(3, 98));
  assert.notEqual(page().quotas, before.quotas);
  // The hub came back (another start): asked for again, once.
  sockets[0].onopen();
  await tick();
  assert.equal(sockets[0].sent.filter((m) => m.method === 'usage.get').length, 2);
});

/** The store of what is written and not sent (packages/ui/src/unsent.ts), with the preview pictures' addresses counted. */
async function loadUnsent() {
  const out = await build({ entryPoints: ['packages/ui/src/unsent.ts'], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
  const mod = { exports: {} };
  const urls = { made: [], gone: [] };
  const URL = { createObjectURL: (f) => (urls.made.push(`blob:${f.name}`), `blob:${f.name}`), revokeObjectURL: (u) => urls.gone.push(u) };
  new Function('require', 'module', 'exports', 'URL', out.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports, URL);
  return { U: mod.exports, urls };
}
const anImage = (name) => new File(['x'], name, { type: 'image/png' });

test('還沒送出的內容依對話分開記住：離開頁面時還在上傳的檔案照樣傳完，回來時已經就緒，預覽圖還在；送出只清掉送出的，途中新寫的留著', async () => {
  const { U, urls } = await loadUnsent();
  const discarded = [];
  const uploads = [];
  const upload = (file, name) => new Promise((ok, no) => uploads.push({ name, ok: () => ok({ name, path: `/up/${name}`, size: 1, mime: file.type }), no }));
  U.keepUnsent('t1', () => ({ text: '第二則訊息' }));
  U.keepUnsent(U.NEW_CHAT, () => ({ text: '新的任務' }));
  U.attach('t1', [anImage('a.png'), new File(['y'], 'big.txt', { type: 'text/plain' })], upload, (a) => discarded.push(a.name));
  assert.deepEqual(U.unsentOf('t1').files.map((f) => [f.name, f.status, f.preview]), [['a.png', 'uploading', 'blob:a.png'], ['big.txt', 'uploading', undefined]]);
  // No page shows it now; both uploads end, one of them refused.
  uploads[0].ok();
  uploads[1].no(new Error('檔案超過 25 MB 上限'));
  await tick();
  const back = U.unsentOf('t1');
  assert.equal(back.text, '第二則訊息');
  assert.deepEqual(back.files.map((f) => [f.name, f.status, f.preview, f.att?.path, f.error]), [['a.png', 'ready', 'blob:a.png', '/up/a.png', undefined], ['big.txt', 'error', undefined, undefined, '檔案超過 25 MB 上限']]);
  assert.deepEqual(urls.gone, [], 'the picture still shows');
  assert.equal(U.unsentOf('new').text, '新的任務');
  assert.deepEqual(U.unsentOf('t2'), { text: '', files: [] });
  // Sent, while something more was written: only that stays.
  U.keepUnsent('t1', () => ({ text: '第二則訊息 還有這個' }));
  U.attach('t1', [anImage('later.png')], upload, () => undefined);
  U.sent('t1', back.text, back.files);
  assert.equal(U.unsentOf('t1').text, '還有這個');
  assert.deepEqual(U.unsentOf('t1').files.map((f) => f.name), ['later.png']);
  assert.deepEqual(urls.gone, ['blob:a.png'], 'its preview is let go, the other one not');
  // Written anew instead: all of it stays.
  U.sent('t1', '第二則訊息', U.unsentOf('t1').files);
  assert.equal(U.unsentOf('t1').text, '還有這個');
  U.sent('t1', '還有這個', U.unsentOf('t1').files);
  assert.deepEqual([U.unsentOf('t1').text, U.unsentOf('t1').files], ['', []]);
  // To a workflow at work: the longer text on its way too, before the first is confirmed. Nothing of it is left behind.
  const answers = [];
  const send = () => new Promise((ok) => answers.push(ok));
  U.keepUnsent('t3', () => ({ text: '改成表格' }));
  const first = U.handOver('t3', send);
  U.keepUnsent('t3', () => ({ text: '改成表格，加測試' }));
  const second = U.handOver('t3', send);
  answers[0](true);
  await first;
  answers[1](true);
  await second;
  assert.equal(U.unsentOf('t3').text, '');
  assert.deepEqual(discarded, [], 'what was sent is not thrown away');
});

test('刪除對話時，它還沒送出的內容一起清掉：上傳好的檔案丟棄、預覽圖釋放；刪除後才傳完的不會再出現，也丟棄；其他對話不受影響', async () => {
  const { U, urls } = await loadUnsent();
  const discarded = [];
  const uploads = [];
  const upload = (_file, name) => new Promise((ok) => uploads.push(() => ok({ name, path: `/up/${name}` })));
  const discard = (a) => discarded.push(a.name);
  U.keepUnsent('t1', () => ({ text: 'sk-secret' }));
  U.keepUnsent('t2', () => ({ text: 'kept' }));
  U.keepAnswer('t1', 'q1', { text: 'half an answer' });
  U.attach('t1', [anImage('a.png'), anImage('b.png')], upload, discard);
  uploads[0]();
  await tick();
  U.dropUnsent('t1', discard);
  assert.deepEqual(U.unsentOf('t1'), { text: '', files: [] });
  assert.deepEqual(discarded, ['a.png']);
  assert.deepEqual(urls.gone, urls.made);
  uploads[1]();
  await tick();
  assert.deepEqual(U.unsentOf('t1'), { text: '', files: [] });
  assert.deepEqual(discarded, ['a.png', 'b.png']);
  assert.equal(U.unsentOf('t2').text, 'kept');
  // The same for a file the user took out of the box before its upload ended.
  U.attach('t2', [anImage('c.png')], upload, discard);
  U.takeOut('t2', U.unsentOf('t2').files);
  uploads[2]();
  await tick();
  assert.deepEqual([U.unsentOf('t2').files, discarded.at(-1), urls.gone.at(-1)], [[], 'c.png', 'blob:c.png']);
});

test('寫到一半的回答依問題記住：選的答案、文字與數字都在；換一題不會帶過去；送出後清掉，但不清掉下一題的', async () => {
  const { U } = await loadUnsent();
  const answer = (id) => (U.unsentOf('t1').answer?.id === id ? U.unsentOf('t1').answer : undefined);
  U.keepUnsent('t1', () => ({ text: 'the message box is apart' }));
  U.keepAnswer('t1', 'q1', { picked: 'answer:0' });
  U.keepAnswer('t1', 'q1', { text: '不要碰快取' });
  assert.deepEqual(answer('q1'), { id: 'q1', picked: 'answer:0', text: '不要碰快取' });
  U.keepAnswer('t1', 'd2', { picked: 'raise', num: '90' });
  assert.equal(answer('q1'), undefined);
  assert.deepEqual(answer('d2'), { id: 'd2', picked: 'raise', num: '90' });
  // The first one's sending is confirmed only now.
  U.answered('t1', 'q1');
  assert.ok(answer('d2'));
  U.answered('t1', 'd2');
  assert.equal(U.unsentOf('t1').answer, undefined);
  assert.equal(U.unsentOf('t1').text, 'the message box is apart');
});

test('側欄收合存在設定裡（不是頁面自己的 localStorage）：App 與 VS Code 各自一份，改一邊不動另一邊；重新開啟後讀回', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const out = await build({ entryPoints: ['packages/core/src/settings.ts'], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', out.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  const { SettingsStore } = mod.exports;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-settings-'));
  const s = new SettingsStore(dir);
  s.set({ sidebarHidden: { app: true } });
  s.set({ sidebarHidden: { vscode: false } });
  assert.deepEqual(s.get().sidebarHidden, { app: true, vscode: false });
  // A new start (the app's page then comes from a hub on another port): read back from the data folder.
  assert.deepEqual(new SettingsStore(dir).get().sidebarHidden, { app: true, vscode: false });
  assert.throws(() => s.set({ sidebarHidden: { app: 'yes' } }), /sidebarHidden/);
  assert.throws(() => s.set({ sidebarHidden: { other: true } }), /sidebarHidden/);
  s.set({ progressPanel: { app: false } });
  s.set({ progressPanel: { vscode: true }, sidebarHidden: { app: false } });
  assert.deepEqual([s.get().progressPanel, s.get().sidebarHidden], [{ app: false, vscode: true }, { app: false, vscode: false }]);
  assert.throws(() => s.set({ progressPanel: { app: 1 } }), /progressPanel/);
  assert.throws(() => s.set({ notify: 'loud' }), /notify/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('預設強調色改成藍色：舊版存下的陶土（當時的預設）只轉換一次並記下；之後自己選回陶土會保留；其他顏色不動；第一次啟動不寫檔；設定被鎖住時啟動不失敗，下一次儲存才寫入', { exclusive: true }, async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { spawn } = await import('node:child_process');
  const out = await build({ entryPoints: ['packages/core/src/settings.ts'], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', out.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  const { SettingsStore } = mod.exports;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-settings-accent-'));
  const file = path.join(dir, 'settings.json');
  const disk = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  // A first run: the new default, and starting alone writes nothing.
  assert.equal(new SettingsStore(dir).get().accent, '#3156c6');
  assert.equal(fs.existsSync(file), false);
  // A file an earlier version saved: every save wrote the defaults too, so it holds clay whether it was picked or not.
  fs.writeFileSync(file, JSON.stringify({ locale: 'zh-TW', theme: 'dark', accent: '#c96442', cliIdleMinutes: 15 }));
  const app = new SettingsStore(dir);
  assert.equal(app.get().accent, '#3156c6');
  assert.deepEqual(disk(), { locale: 'zh-TW', theme: 'dark', accent: '#3156c6', cliIdleMinutes: 15, appearanceVersion: 2 }, 'written back once, with the mark; the rest as it was');
  // Clay picked again afterwards is the user's own choice: kept, now and at every later start.
  app.set({ accent: '#c96442' });
  assert.equal(disk().accent, '#c96442');
  assert.equal(new SettingsStore(dir).get().accent, '#c96442');
  assert.equal(app.get().accent, '#c96442');
  // Another colour saved before the mark was picked by the user: kept; only the mark is added.
  fs.writeFileSync(file, JSON.stringify({ locale: 'en', theme: 'system', accent: '#2F855A' }));
  assert.equal(new SettingsStore(dir).get().accent, '#2F855A');
  assert.deepEqual(disk(), { locale: 'en', theme: 'system', accent: '#2F855A', appearanceVersion: 2 });
  // Another Aivenue keeps the lock while this one starts: starting does not fail, the accent is blue in memory, and the
  // file is written (with the mark) by the next change saved once the lock is free.
  fs.writeFileSync(file, JSON.stringify({ locale: 'zh-TW', theme: 'system', accent: '#C96442' }));
  const lock = path.join(dir, 'settings.json.lock');
  const holder = spawn(process.execPath, ['-e', `
    const fs = require('fs'), os = require('os');
    fs.writeFileSync(${JSON.stringify(lock)}, JSON.stringify({ pid: process.pid, started: Math.round(Date.now() - process.uptime() * 1000), host: os.hostname(), token: 'holder' }), { flag: 'wx' });
    process.stdout.write('held');
    setTimeout(() => {}, 60000);`], { stdio: ['ignore', 'pipe', 'ignore'] });
  let blocked;
  try {
    await new Promise((r) => holder.stdout.once('data', r));
    blocked = new SettingsStore(dir);
    assert.equal(blocked.get().accent, '#3156c6');
    assert.equal(disk().accent, '#C96442', 'nothing written while the lock is held');
  } finally {
    holder.kill();
    await new Promise((r) => holder.once('exit', r));
  }
  blocked.set({ theme: 'dark' });
  assert.deepEqual(disk(), { locale: 'zh-TW', theme: 'dark', accent: '#3156c6', appearanceVersion: 2 });
  assert.equal(fs.existsSync(lock), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('App 與 VS Code 兩個 hub 各有一個設定存放，寫同一個 settings.json：一邊存的不會被另一邊較舊的副本蓋掉；讀得到對方的修改；殘留的鎖會被接手', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const out = await build({ entryPoints: ['packages/core/src/settings.ts'], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', out.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  const { SettingsStore } = mod.exports;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-settings-two-'));
  // Both hubs start from the same file, each with its own copy.
  const app = new SettingsStore(dir);
  const vscode = new SettingsStore(dir);
  app.set({ sidebarHidden: { app: true } });
  vscode.set({ sidebarHidden: { vscode: true } });
  const disk = () => JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  assert.deepEqual(disk().sidebarHidden, { app: true, vscode: true }, "the app's side was not overwritten");
  app.set({ theme: 'dark' });
  assert.deepEqual(disk().sidebarHidden, { app: true, vscode: true });
  assert.equal(vscode.get().theme, 'dark', "the other hub's change is read");
  assert.deepEqual(new SettingsStore(dir).get().sidebarHidden, { app: true, vscode: true });
  // A lock left by a hub that stopped while saving.
  const lock = path.join(dir, 'settings.json.lock');
  fs.writeFileSync(lock, '');
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);
  vscode.set({ sidebarHidden: { vscode: false } });
  assert.deepEqual(disk().sidebarHidden, { app: true, vscode: false });
  assert.equal(fs.existsSync(lock), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

/** The stores the app's hub and the VS Code one each keep on the same data folder, with a stand-in tool (no CLI runs). */
const sharedStores = (() => {
  let made;
  return () =>
    (made ??= build({
      stdin: {
        contents: `export { SettingsStore } from './packages/core/src/settings';
export { ProviderRegistry } from './packages/core/src/providers/registry';
export { CapabilityStore } from './packages/core/src/capabilities';
export { ExtensionService } from './packages/core/src/extensions';
export { UsageTracker } from './packages/core/src/usage';`,
        resolveDir: process.cwd(),
      },
      bundle: true,
      platform: 'node',
      format: 'cjs',
      write: false,
      logLevel: 'silent',
    }).then((out) => {
      const mod = { exports: {} };
      new Function('require', 'module', 'exports', out.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
      const secrets = () => ({ secure: true, get: async () => undefined, set: async () => undefined, delete: async () => undefined, keys: async () => [] });
      return { ...mod.exports, secrets, code: out.outputFiles[0].text };
    }));
})();
/** A tool of the test's own, which several accounts can use: node stands in for it. */
const TOOL = { id: 'tool', name: 'Tool', command: process.execPath, run: { common: [], prompt: 'stdin' }, output: 'text', accounts: { env: 'TOOL_HOME', home: '~/.tool-of-the-test' } };

test('App 與 VS Code 同時改供應商（providers.json）：帳號、用量上限、顏色都在，不會被另一邊較舊的副本蓋掉；同名的帳號是兩個帳號；對方的修改不用重新啟動就看得到', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { ProviderRegistry, secrets } = await sharedStores();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-two-providers-'));
  const hub = () => new ProviderRegistry(dir, secrets(), () => undefined);
  fs.writeFileSync(path.join(dir, 'providers.json'), JSON.stringify({ fromANewerVersion: ['kept'] }));
  hub().upsert(TOOL);
  // Both start from the same file, each with its own copy.
  const app = hub();
  const vscode = hub();
  assert.deepEqual([app.get('tool')?.name, vscode.get('tool')?.name], ['Tool', 'Tool']);
  app.setQuotaCap('tool', '10080:', 80);
  app.addAccount('tool', 'work');
  vscode.setColor('tool', '#112233');
  const seen = (r) => {
    const p = r.list().find((x) => x.spec.id === 'tool');
    return { caps: p.quotaCaps, color: p.color, accounts: r.specs().filter((s) => s.accountOf).map((s) => s.id).sort() };
  };
  assert.deepEqual(seen(hub()), { caps: { '10080:': 80 }, color: '#112233', accounts: ['tool~work'] }, 'all three are on disk');
  // The other way round, and a removal: only that account goes.
  vscode.setDefaults('tool', 'a-model');
  app.setOrder(['tool', 'claude']);
  vscode.addAccount('tool', 'home');
  app.removeAccount('tool~work', false);
  assert.deepEqual(seen(hub()), { caps: { '10080:': 80 }, color: '#112233', accounts: ['tool~home'] });
  assert.equal(hub().defaults('tool').model, 'a-model');
  assert.equal(hub().list()[0].spec.id, 'tool');
  // The same name on both sides: two accounts, not one taken for the other.
  assert.notEqual(app.addAccount('tool', 'team'), vscode.addAccount('tool', 'team'));
  assert.equal(hub().specs().filter((s) => s.accountName === 'team').length, 2);
  // Read without a restart and without a change of its own: at most a second later.
  app.setQuotaCap('tool', '300:', 50);
  await new Promise((r) => setTimeout(r, 1100));
  assert.deepEqual(vscode.quotaCaps('tool'), { '10080:': 80, '300:': 50 });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'providers.json'), 'utf8')).fromANewerVersion, ['kept']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('電腦的時鐘被往回調：這一邊照樣馬上看到另一邊改的用量上限和顏色，不必等時鐘追上', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { ProviderRegistry, SettingsStore, secrets } = await sharedStores();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-clock-back-'));
  const { now } = Date;
  try {
    // Eight hours ahead while this side looks at the files, then corrected.
    Date.now = () => now() + 8 * 3600000;
    const here = new ProviderRegistry(dir, secrets(), () => undefined);
    here.upsert(TOOL);
    const settings = new SettingsStore(dir);
    assert.deepEqual([here.quotaCaps('tool'), here.follow(), settings.follow()], [{}, false, undefined]);
    Date.now = now;
    new ProviderRegistry(dir, secrets(), () => undefined).setQuotaCap('tool', '10080:', 80);
    new SettingsStore(dir).set({ accent: '#112233' });
    assert.deepEqual([here.quotaCaps('tool'), here.follow(), settings.get().accent], [{ '10080:': 80 }, true, '#112233']);
  } finally {
    Date.now = now;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI 回報的模型上下文大小：App 與 VS Code 各記的都在；啟動時檔案正被別的程式占用，也不會把以前記的蓋掉', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const nfs = createRequire(import.meta.url)('node:fs');
  const { ProviderRegistry, secrets } = await sharedStores();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-measured-'));
  const file = path.join(dir, 'model-context.json');
  const hub = () => new ProviderRegistry(dir, secrets(), () => undefined);
  hub().upsert(TOOL);
  const app = hub();
  const { readFileSync } = nfs;
  let vscode;
  app.noteContext('tool', 'a', 100);
  nfs.readFileSync = (f, ...rest) => {
    if (String(f) === file) throw Object.assign(new Error('EBUSY: resource busy or locked, open'), { code: 'EBUSY' });
    return readFileSync(f, ...rest);
  };
  try {
    vscode = hub();
    vscode.noteContext('tool', 'b', 200);
  } finally {
    nfs.readFileSync = readFileSync;
  }
  vscode.noteContext('tool', 'c', 300);
  app.noteContext('tool', 'd', 400);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { 'tool a': 100, 'tool b': 200, 'tool c': 300, 'tool d': 400 });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('另一邊改了供應商：這一邊只通知畫面一次，新加的帳號也在這一邊檢查登入；自己的改動不算；OmniRoute 兩邊各跑一份時，各用各的位址', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { ProviderRegistry, secrets } = await sharedStores();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-follow-'));
  const hub = () => new ProviderRegistry(dir, secrets(), () => undefined);
  hub().upsert(TOOL);
  const app = hub();
  const vscode = hub();
  assert.deepEqual([app.follow(), vscode.follow()], [false, false]);
  const id = app.addAccount('tool', 'work');
  assert.equal(app.follow(), false, 'its own change');
  assert.equal(vscode.follow(), true);
  assert.deepEqual([...vscode.auth.keys()], [id], 'its sign-in is looked at here too, and no other CLI is asked again');
  assert.equal(vscode.follow(), false, 'told once');
  // A change of its own right after the other's: the other's is still told.
  app.setColor('tool', '#112233');
  vscode.setQuotaCap('tool', '300:', 50);
  assert.equal(vscode.follow(), true);
  app.removeAccount(id, false);
  assert.equal(vscode.follow(), true);
  assert.deepEqual([vscode.get(id), vscode.auth.get(id)], [undefined, undefined]);
  // Each hub starts an OmniRoute of its own, on another port and with another key: described by itself, not by the other.
  const omni = (port) => ({ ...TOOL, id: 'omniroute', name: 'OmniRoute', accounts: undefined, modelSource: { type: 'extension' }, docsUrl: `http://127.0.0.1:${port}` });
  app.upsert(omni(1));
  vscode.upsert(omni(2));
  app.follow();
  assert.deepEqual([app.get('omniroute').docsUrl, vscode.get('omniroute').docsUrl], ['http://127.0.0.1:1', 'http://127.0.0.1:2']);
  // Turned off on one side: gone on both.
  vscode.remove('omniroute');
  app.follow();
  assert.deepEqual([app.get('omniroute'), vscode.get('omniroute')], [undefined, undefined]);
  await new Promise((r) => setTimeout(r, 300));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('App 與 VS Code 同時改能力（capabilities.json）：各加一個 MCP、各改一個角色的指示、各切一個擴充的選項，全部都在；對方的修改不用重新啟動就看得到', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { CapabilityStore, ExtensionService, secrets } = await sharedStores();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-two-caps-'));
  const registry = { get: () => undefined, forgetModels() {}, checkAuth: async () => undefined };
  const hub = () => {
    const caps = new CapabilityStore(dir, secrets());
    return { caps, ext: new ExtensionService({ dataDir: dir, bundledDir: path.join(dir, 'bundled'), capabilities: caps, registry, secrets: secrets(), onChange: () => undefined }) };
  };
  const app = hub();
  const vscode = hub();
  const server = (id) => ({ id, enabled: true, transport: 'stdio', command: 'x' });
  await app.caps.saveServer(server('from-app'));
  await vscode.caps.saveServer(server('from-vscode'));
  // The page sends every role's instructions, as it last saw them: only the role that was edited changes.
  app.caps.setInstructions({ executor: 'written in the app' });
  vscode.caps.setInstructions({ planner: 'written in VS Code' });
  app.ext.setOptions({ id: 'ponytail', level: 'lite' });
  vscode.ext.setOptions({ id: 'agent-skills', skill: 'tdd', on: true });
  app.ext.setOptions({ id: 'agent-skills', skill: 'debugging', on: false });
  vscode.caps.setSkill('mine', { enabled: false });
  const now = hub().caps.get();
  assert.deepEqual(now.mcpServers.map((s) => s.id), ['from-app', 'from-vscode']);
  assert.deepEqual(now.instructions, { executor: 'written in the app', planner: 'written in VS Code' });
  assert.equal(now.extensions.ponytail.level, 'lite');
  assert.deepEqual(now.extensions['agent-skills'].skills, { tdd: true, debugging: false });
  assert.deepEqual(Object.keys(now.skills), ['mine']);
  // An instruction taken away again on one side, a server on the other.
  vscode.caps.setInstructions({ executor: 'written in the app', planner: '' });
  await app.caps.deleteServer('from-vscode');
  await new Promise((r) => setTimeout(r, 1100));
  for (const h of [app, vscode, hub()]) {
    assert.deepEqual(h.caps.get().instructions, { executor: 'written in the app' });
    assert.deepEqual(h.caps.get().mcpServers.map((s) => s.id), ['from-app']);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('App 與 VS Code 同時計用量（usage.json）：兩邊的次數與 token 相加，不少也不重複；用量上限的紀錄留最新的一筆', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { UsageTracker } = await sharedStores();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-two-usage-'));
  // A conversation from before per-model counting: its numbers go in once, however many hubs start on it.
  fs.mkdirSync(path.join(dir, 'runs', 'old'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'runs', 'old', 'run.json'), JSON.stringify({ agents: { a: { provider: 'tool', model: 'old', startedAt: Date.now() - 1000, tokens: { input: 7, output: 3, cached: 0 } } } }));
  const hub = () => new UsageTracker(dir, () => undefined);
  const specs = [{ id: 'tool', name: 'Tool' }];
  const of = (u) => {
    const s = u.cachedSummary(specs)[0];
    return { runs: s.today.runs, input: s.today.input, errors: s.today.errors, models: Object.fromEntries((s.models ?? []).map((m) => [m.model, m.last7.runs])), limit: s.limitHit?.message };
  };
  const app = hub();
  const vscode = hub();
  const saved = () => new Promise((r) => setTimeout(r, 1300));
  for (let i = 0; i < 4; i++) app.recordRun('tool', 'm1');
  app.recordUsage('tool', { input: 100, output: 1 }, 'm1');
  // (Claude Code names the plan's window; an error of the work itself is no limit.)
  app.recordError('plan', "You've hit your 5-hour limit · resets 3pm");
  app.recordError('other', 'You have reached your context limit');
  assert.deepEqual((await app.summary(['plan', 'other'].map((id) => ({ id })))).map((s) => !!s.limitHit), [true, false]);
  app.recordError('tool', 'usage limit reached (first)');
  vscode.recordRun('tool', 'm2');
  vscode.recordUsage('tool', { input: 20 }, 'm2');
  // What a hub counted shows on its own page before it is saved.
  assert.equal(of(vscode).runs, 1);
  await saved();
  assert.deepEqual(of(hub()), { runs: 5, input: 120, errors: 1, models: { old: 1, m1: 4, m2: 1 }, limit: 'usage limit reached (first)' });
  // Again, from what each remembers now: nothing twice; the later limit replaces the earlier one.
  vscode.recordRun('tool', 'm2');
  app.recordRun('tool', 'm1');
  await new Promise((r) => setTimeout(r, 20));
  vscode.recordError('tool', 'usage limit reached (second)');
  await saved();
  for (const h of [hub(), app, vscode]) assert.deepEqual(of(h), { runs: 7, input: 120, errors: 2, models: { old: 1, m1: 5, m2: 2 }, limit: 'usage limit reached (second)' });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('兩個程序同時連續改供應商、能力與用量：每一筆都在，沒有一筆被對方蓋掉，也沒有留下鎖或暫存檔', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { spawn } = await import('node:child_process');
  const { ProviderRegistry, CapabilityStore, UsageTracker, secrets, code } = await sharedStores();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-two-processes-'));
  const data = path.join(dir, 'data');
  new ProviderRegistry(data, secrets(), () => undefined).upsert(TOOL);
  fs.writeFileSync(path.join(dir, 'stores.cjs'), code);
  const hub = `const fs = require('fs'); const S = require(${JSON.stringify(path.join(dir, 'stores.cjs'))});
    const none = async () => undefined, secrets = { get: none, set: none, delete: none, keys: async () => [] }, me = process.argv[1];
    const r = new S.ProviderRegistry(${JSON.stringify(data)}, secrets, () => {}), c = new S.CapabilityStore(${JSON.stringify(data)}, secrets), u = new S.UsageTracker(${JSON.stringify(data)}, () => {});
    process.stdout.write('ready');
    process.stdin.once('data', () => {
      for (let i = 0; i < 25; i++) {
        r.setQuotaCap('tool', me + i + ':', 50);
        c.setSkill(me + i, { enabled: false });
        u.recordRun('tool', me);
      }
      setTimeout(() => process.exit(0), 1500);
    });`;
  const two = ['app', 'vscode'].map((name) => spawn(process.execPath, ['-e', hub, name], { stdio: ['pipe', 'pipe', 'inherit'] }));
  await Promise.all(two.map((p) => new Promise((r) => p.stdout.once('data', r))));
  const ended = two.map((p) => new Promise((r) => p.once('exit', r)));
  for (const p of two) p.stdin.write('go');
  assert.deepEqual(await Promise.all(ended), [0, 0]);
  const all = ['app', 'vscode'].flatMap((name) => Array.from({ length: 25 }, (_, i) => name + i)).sort();
  assert.deepEqual(Object.keys(new ProviderRegistry(data, secrets(), () => undefined).quotaCaps('tool')).map((k) => k.slice(0, -1)).sort(), all);
  assert.deepEqual(Object.keys(new CapabilityStore(data, secrets()).get().skills).sort(), all);
  const counted = new UsageTracker(data, () => undefined).cachedSummary([{ id: 'tool', name: 'Tool' }])[0];
  assert.deepEqual([counted.today.runs, ...counted.models.map((m) => m.last7.runs)], [50, 25, 25]);
  assert.deepEqual(fs.readdirSync(data).filter((f) => /\.(lock|tmp)$|broken/.test(f)), []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('設定檔只剩一半（例如寫到一半斷電）：不當成第一次使用，原檔改名留下、內容不變，用預設值繼續；沒有檔案才是第一次使用', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { SettingsStore, ProviderRegistry, CapabilityStore, UsageTracker, secrets } = await sharedStores();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-broken-'));
  const open = () => [new SettingsStore(dir), new ProviderRegistry(dir, secrets(), () => undefined), new CapabilityStore(dir, secrets()), new UsageTracker(dir, () => undefined)];
  const kept = () => fs.readdirSync(dir).filter((f) => f.includes('.broken-')).sort();
  let [settings, registry, caps, usage] = open();
  assert.deepEqual(kept(), [], 'nothing there yet: a first run, nothing to say');
  settings.set({ accent: '#123456' });
  registry.upsert(TOOL);
  caps.setInstructions({ all: 'be brief' });
  usage.recordRun('tool');
  await new Promise((r) => setTimeout(r, 1300));
  const half = {};
  for (const f of ['settings.json', 'providers.json', 'capabilities.json', 'usage.json']) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    half[f] = text.slice(0, Math.floor(text.length / 2));
    fs.writeFileSync(path.join(dir, f), half[f]);
  }
  // Aivenue starts again, the app and VS Code on the same files.
  [settings, registry, caps, usage] = open();
  open();
  assert.equal(settings.get().accent, '#3156c6');
  assert.equal(registry.get('tool'), undefined);
  assert.ok(registry.get('claude'), 'the built-in providers are there');
  settings.set({ theme: 'dark' });
  registry.setColor('claude', '#112233');
  await caps.saveServer({ id: 's', enabled: true, transport: 'stdio', command: 'x' });
  usage.recordRun('other');
  await new Promise((r) => setTimeout(r, 1300));
  // Each kept once, as it was; the files in use are whole again.
  assert.deepEqual(kept().map((f) => f.split('.broken-')[0]), ['capabilities.json', 'providers.json', 'settings.json', 'usage.json']);
  for (const f of kept()) assert.equal(fs.readFileSync(path.join(dir, f), 'utf8'), half[f.split('.broken-')[0]], f);
  for (const f of Object.keys(half)) JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  // A file saved by an editor with a byte order mark is whole.
  fs.writeFileSync(path.join(dir, 'settings.json'), '\uFEFF' + JSON.stringify({ accent: '#abcdef', appearanceVersion: 2 }));
  assert.equal(new SettingsStore(dir).get().accent, '#abcdef');
  assert.equal(kept().length, 4);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('執行中設定檔壞掉：用這一邊記得的內容補回來，壞檔留著；連補都寫不進去時（硬碟滿了）什麼都不變，報錯，之後照樣補得回來', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const nfs = createRequire(import.meta.url)('node:fs');
  const { ProviderRegistry, secrets } = await sharedStores();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-broken-later-'));
  const file = path.join(dir, 'providers.json');
  const app = new ProviderRegistry(dir, secrets(), () => undefined);
  app.upsert(TOOL);
  app.setQuotaCap('tool', '300:', 50);
  const half = fs.readFileSync(file, 'utf8').slice(0, 120);
  fs.writeFileSync(file, half);
  const { renameSync } = nfs;
  nfs.renameSync = (from, to) => {
    if (String(from).endsWith('.tmp')) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    return renameSync(from, to);
  };
  try {
    assert.throws(() => app.setColor('tool', '#112233'), /ENOSPC/);
  } finally {
    nfs.renameSync = renameSync;
  }
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith('providers')), ['providers.json']);
  assert.equal(fs.readFileSync(file, 'utf8'), half);
  await new Promise((r) => setTimeout(r, 1100));
  assert.deepEqual(app.quotaCaps('tool'), { '300:': 50 }, 'still known here');
  app.setColor('tool', '#112233');
  const again = new ProviderRegistry(dir, secrets(), () => undefined);
  assert.deepEqual([again.get('tool')?.name, again.quotaCaps('tool'), again.list().find((p) => p.spec.id === 'tool').color], ['Tool', { '300:': 50 }, '#112233']);
  const kept = fs.readdirSync(dir).filter((f) => f.includes('.broken-'));
  assert.deepEqual(kept.map((f) => fs.readFileSync(path.join(dir, f), 'utf8')), [half]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('存檔的那一刻有別的程式正在讀設定檔（Windows 不讓人換掉它，EPERM）：等一下就存得進去；一直換不掉時，大約一秒後帶著原因拒絕，什麼都沒改，也不留暫存檔', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const nfs = createRequire(import.meta.url)('node:fs');
  const { ProviderRegistry, secrets } = await sharedStores();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-being-read-'));
  const file = path.join(dir, 'providers.json');
  const app = new ProviderRegistry(dir, secrets(), () => undefined);
  app.upsert(TOOL);
  const { renameSync } = nfs;
  let busy = 2;
  nfs.renameSync = (from, to) => {
    if (String(to) === file && busy-- > 0) throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
    return renameSync(from, to);
  };
  try {
    app.setQuotaCap('tool', '300:', 50);
    assert.deepEqual(new ProviderRegistry(dir, secrets(), () => undefined).quotaCaps('tool'), { '300:': 50 }, 'on disk');
    busy = Infinity;
    const before = fs.readFileSync(file, 'utf8');
    const t0 = Date.now();
    assert.throws(() => app.setQuotaCap('tool', '300:', 90), /EPERM/);
    assert.ok(Date.now() - t0 >= 900, `${Date.now() - t0} ms`);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    assert.deepEqual([app.quotaCaps('tool'), fs.readdirSync(dir).filter((f) => f.startsWith('providers'))], [{ '300:': 50 }, ['providers.json']]);
  } finally {
    nfs.renameSync = renameSync;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('設定檔正由 0.4.3 寫到一半（它直接寫在原檔上）：等它寫完再改，不當成壞檔搬走，它寫的內容還在', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const nfs = createRequire(import.meta.url)('node:fs');
  const { CapabilityStore, secrets } = await sharedStores();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-half-way-'));
  const file = path.join(dir, 'capabilities.json');
  const caps = new CapabilityStore(dir, secrets());
  caps.setInstructions({ executor: 'mine' });
  const whole = JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), instructions: { executor: 'from 0.4.3' } });
  fs.writeFileSync(file, whole);
  const { readFileSync } = nfs;
  let half = 2;
  nfs.readFileSync = (f, ...rest) => (String(f) === file && half-- > 0 ? whole.slice(0, 40) : readFileSync(f, ...rest));
  try {
    caps.setInstructions({ planner: 'short' });
  } finally {
    nfs.readFileSync = readFileSync;
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).instructions, { executor: 'from 0.4.3', planner: 'short' });
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes('broken')), []);
  fs.rmSync(dir, { recursive: true, force: true });
});

/** The presets (RunStore) and the API keys (FileSecretStore, here without encryption) on a data folder of its own. */
async function presetsAndKeys() {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const out = await build({ stdin: { contents: "export { RunStore } from './packages/core/src/store'; export { FileSecretStore } from './packages/core/src/secrets';", resolveDir: process.cwd() }, bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', out.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-presets-'));
  const at = (f) => path.join(dir, f);
  const { RunStore, FileSecretStore } = mod.exports;
  return { fs, dir, at, open: () => ({ store: new RunStore(dir), keys: new FileSecretStore(dir) }), kept: () => fs.readdirSync(dir).filter((f) => f.includes('.json.broken-')).sort() };
}
const PRESET = { id: 'p1', name: 'mine', config: {} };

test('常用組合或金鑰檔讀不出來（寫到一半斷電）：不當成空的，原檔先改名留下再繼續，設定頁說得出是哪一個；沒有檔案才是第一次使用', async () => {
  const { fs, dir, at, open, kept } = await presetsAndKeys();
  let { store, keys } = open();
  assert.deepEqual([store.loadPresets(), await keys.keys(), kept()], [[], [], []], 'nothing there yet: a first run, nothing to say');
  store.savePresets([PRESET]);
  await keys.set('apikey:claude', 'sk-1');
  const half = {};
  for (const f of ['presets.json', 'secrets.json']) {
    const text = fs.readFileSync(at(f), 'utf8');
    half[f] = text.slice(0, Math.floor(text.length / 2));
    fs.writeFileSync(at(f), half[f]);
  }
  ({ store, keys } = open());
  assert.deepEqual([store.loadPresets(), await keys.get('apikey:claude')], [[], undefined]);
  assert.deepEqual(kept().map((f) => f.split('.broken-')[0]), ['presets.json', 'secrets.json']);
  for (const f of kept()) assert.equal(fs.readFileSync(at(f), 'utf8'), half[f.split('.broken-')[0]], f);
  store.savePresets([...store.loadPresets(), { ...PRESET, id: 'p2' }]);
  await keys.set('apikey:codex', 'sk-2');
  ({ store, keys } = open());
  assert.deepEqual([store.loadPresets().map((p) => p.id), await keys.get('apikey:codex'), kept().length], [['p2'], 'sk-2', 2]);
  // Whole JSON, but not what it should be; and one that an editor saved with a byte order mark.
  fs.writeFileSync(at('presets.json'), '{"id":"p1"}');
  fs.writeFileSync(at('secrets.json'), '["sk"]');
  assert.deepEqual([store.loadPresets(), await keys.keys(), kept().length], [[], [], 4]);
  fs.writeFileSync(at('presets.json'), '\uFEFF' + JSON.stringify([PRESET]));
  assert.deepEqual([store.loadPresets().map((p) => p.id), kept().length], [['p1'], 4]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('常用組合或金鑰檔暫時讀不到（被別的程式占用）：存檔時報錯並說明，不會把它當成空的蓋掉；放開之後照樣讀得到、存得進去', async () => {
  const nfs = createRequire(import.meta.url)('node:fs');
  const { fs, dir, at, open, kept } = await presetsAndKeys();
  const { store, keys } = open();
  store.savePresets([PRESET]);
  await keys.set('apikey:claude', 'sk-1');
  const before = ['presets.json', 'secrets.json'].map((f) => fs.readFileSync(at(f), 'utf8'));
  const { readFileSync } = nfs;
  // `busy`: how many more times they cannot be read.
  let busy = Infinity;
  nfs.readFileSync = (file, ...rest) => {
    if (/(presets|secrets)\.json$/.test(String(file)) && busy-- > 0) throw Object.assign(new Error(`EBUSY: resource busy or locked, open '${file}'`), { code: 'EBUSY' });
    return readFileSync(file, ...rest);
  };
  try {
    // The hub reads them, changes them and saves them.
    assert.throws(() => store.savePresets(store.loadPresets().concat({ ...PRESET, id: 'p2' })), /presets\.json.*EBUSY/);
    await assert.rejects(keys.set('apikey:codex', 'sk-2'), /secrets\.json.*EBUSY/);
    await assert.rejects(keys.delete('apikey:claude'), /secrets\.json.*EBUSY/);
    // Only looked at: as if there were none, as before.
    assert.deepEqual([await keys.get('apikey:claude'), await keys.keys()], [undefined, []]);
    // Held for a moment only (a virus scanner): nothing to notice.
    busy = 2;
    await keys.set('apikey:codex', 'sk-2');
  } finally {
    nfs.readFileSync = readFileSync;
  }
  assert.deepEqual([fs.readFileSync(at('presets.json'), 'utf8'), kept()], [before[0], []]);
  assert.deepEqual([store.loadPresets().map((p) => p.id), (await keys.keys()).sort(), await keys.get('apikey:claude')], [['p1'], ['apikey:claude', 'apikey:codex'], 'sk-1']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('用量檔被另一個程序一直鎖著：這一邊不會每秒都卡住等鎖；數字留在記憶體，鎖放開後一起存進去', { exclusive: true }, async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { spawn } = await import('node:child_process');
  const { UsageTracker } = await sharedStores();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-usage-lock-'));
  const usage = new UsageTracker(dir, () => undefined);
  const lock = path.join(dir, 'usage.json.lock');
  const holder = spawn(process.execPath, ['-e', `
    const fs = require('fs'), os = require('os');
    fs.writeFileSync(${JSON.stringify(lock)}, JSON.stringify({ pid: process.pid, started: Math.round(Date.now() - process.uptime() * 1000), host: os.hostname(), token: 'holder' }), { flag: 'wx' });
    process.stdout.write('held');
    setTimeout(() => {}, 60000);`], { stdio: ['ignore', 'pipe', 'ignore'] });
  // How long this process was stuck: a timer every 50 ms notices.
  let stuck = 0;
  let last = Date.now();
  const beat = setInterval(() => {
    stuck += Math.max(0, Date.now() - last - 200);
    last = Date.now();
    usage.recordRun('tool');
  }, 50);
  try {
    await new Promise((r) => holder.stdout.once('data', r));
    await new Promise((r) => setTimeout(r, 9000));
    assert.ok(stuck > 1000 && stuck < 4500, `waited for the lock once, not every second (${stuck} ms)`);
  } finally {
    clearInterval(beat);
    holder.kill();
    await new Promise((r) => holder.once('exit', r));
  }
  const shown = usage.cachedSummary([{ id: 'tool' }])[0].today.runs;
  usage.flush();
  assert.equal(new UsageTracker(dir, () => undefined).cachedSummary([{ id: 'tool' }])[0].today.runs, shown);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Linux：你自己收緊過權限的設定檔（chmod 600），存檔後仍是那個權限', { skip: process.platform === 'win32' && 'Windows has no such permissions' }, async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { ProviderRegistry, secrets } = await sharedStores();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-mode-'));
  const file = path.join(dir, 'providers.json');
  const registry = new ProviderRegistry(dir, secrets(), () => undefined);
  registry.upsert(TOOL);
  fs.chmodSync(file, 0o600);
  registry.setQuotaCap('tool', '300:', 50);
  assert.equal((fs.statSync(file).mode & 0o777).toString(8), '600');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('VS Code 背景服務換了連接埠：頁面不重新載入，直接連到新位址；等待中的呼叫重送過去；舊的重連計時不會多開一條連線', async () => {
  const { api, sockets, posted, fromExtension } = standInHub({ r1: { id: 'r1', config: { title: 'kept' } } }, { vscode: true });
  await tick();
  assert.equal(sockets.length, 1);
  // The hub dies: the socket closes and a retry is scheduled; a call made now waits.
  sockets[0].readyState = 3;
  sockets[0].onclose();
  const waiting = api.hub.call('workflows.get', { id: 'r1' });
  // The extension says where the hub is now; the page connects there and answers.
  const moved = 'ws://127.0.0.1:2/ws?token=new&window=w';
  fromExtension({ type: 'aivenue.hub', wsUrl: moved });
  assert.equal((await waiting)?.config?.title, 'kept', 'the waiting call answered by the hub at the new address');
  assert.equal(sockets.at(-1).url, moved);
  assert.deepEqual(posted, [{ type: 'aivenue.hub.moved', wsUrl: moved }]);
  // The retry scheduled before the move does not open another connection.
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(sockets.length, 2);
  // An address on another host is not taken.
  fromExtension({ type: 'aivenue.hub', wsUrl: 'ws://evil.example:9/ws?token=x' });
  await tick();
  assert.equal(sockets.length, 2);
  assert.equal(posted.length, 1);
});

test('設定鎖：另一個程序還活著時，不管拿著鎖多久都不搶，這邊的修改逾時報錯、不會蓋掉對方；對方結束或 PID 被別的程序重用時才接手；只刪自己的鎖', { exclusive: true }, async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { spawn } = await import('node:child_process');
  const out = await build({ entryPoints: ['packages/core/src/settings.ts'], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', out.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  const { SettingsStore } = mod.exports;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-settings-lock-'));
  const lock = path.join(dir, 'settings.json.lock');
  const disk = () => JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  const store = new SettingsStore(dir);
  store.set({ sidebarHidden: { app: true } });
  // Another process holds the lock (as a hub that stalls between reading and writing), with its own name in it.
  const holder = spawn(process.execPath, ['-e', `
    const fs = require('fs'), os = require('os');
    fs.writeFileSync(${JSON.stringify(lock)}, JSON.stringify({ pid: process.pid, started: Math.round(Date.now() - process.uptime() * 1000), host: os.hostname(), token: 'holder' }), { flag: 'wx' });
    process.stdout.write('held');
    setTimeout(() => {}, 60000);`], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await new Promise((r) => holder.stdout.once('data', r));
    // Older than any time limit: still not taken while its owner lives.
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);
    const t0 = Date.now();
    assert.throws(() => store.set({ sidebarHidden: { vscode: true } }), /另一個 Aivenue 正在儲存|being saved by another Aivenue/);
    assert.ok(Date.now() - t0 >= 2900, 'it waited first');
    assert.match(fs.readFileSync(lock, 'utf8'), /"token":"holder"/, "the holder's lock is untouched");
    assert.deepEqual(disk().sidebarHidden, { app: true }, 'nothing written over');
    // The holder ends without releasing: its lock is taken over.
    holder.kill();
    await new Promise((r) => holder.once('exit', r));
    store.set({ sidebarHidden: { vscode: true } });
    assert.deepEqual(disk().sidebarHidden, { app: true, vscode: true });
    assert.equal(fs.existsSync(lock), false, 'released after the change');
  } finally {
    try {
      holder.kill();
    } catch {}
  }
  // A lock whose PID now belongs to another process (started at another time): its owner is gone.
  const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  try {
    fs.writeFileSync(lock, JSON.stringify({ pid: other.pid, started: 1, host: os.hostname(), token: 'long gone' }));
    store.set({ theme: 'dark' });
    assert.equal(disk().theme, 'dark');
    assert.equal(fs.existsSync(lock), false);
  } finally {
    other.kill();
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('連線中斷後：已送出的外部效果操作（上傳、安裝、登入…）不自動重送，改回報「無法確定有沒有完成」；一般操作照樣重送；斷線時才發出、還沒送出去的照常送', async () => {
  const { api, sockets } = standInHub({ r1: { id: 'r1', config: { title: 'kept' } } }, { silent: new Set(['attachments.upload', 'workflows.say', 'providers.install']) });
  await tick();
  const upload = api.hub.call('attachments.upload', { name: 'a.txt', data: 'eA==' });
  const say = api.hub.call('workflows.say', { id: 'r1', text: 'hi' });
  await tick();
  assert.deepEqual(sockets[0].sent.map((m) => m.method), ['attachments.upload', 'workflows.say']);
  // The connection drops before either is answered; an install is asked for while it is down (never sent).
  sockets[0].readyState = 3;
  sockets[0].onclose();
  const install = api.hub.call('providers.install', { id: 'x' });
  const outcome = upload.then(() => 'answered', (e) => e.message);
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(sockets.length, 2, 'reconnected');
  assert.match(await outcome, /無法確定這個操作有沒有完成；為了不重複執行，沒有自動重送/);
  const resent = sockets[1].sent.map((m) => m.method);
  assert.ok(!resent.includes('attachments.upload'), 'the upload is not sent again');
  assert.ok(resent.includes('workflows.say'), 'an ordinary call is sent again (the hub runs it once)');
  assert.ok(resent.includes('providers.install'), 'one that never went out is sent now');
  // The hub answers them now (so nothing is left waiting).
  for (const m of sockets[1].sent) sockets[1].onmessage({ data: JSON.stringify({ id: m.id, result: null }) });
  assert.equal(await say, null);
  assert.equal(await install, null);
});

test('設定鎖讀不到時（例如 EACCES）：在時限內回報錯誤、不接手、不忙等卡住；鎖在等待中被釋放時照常儲存；活的擁有者也在時限內拒絕', { exclusive: true }, async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { spawn, spawnSync } = await import('node:child_process');
  const out = await build({ entryPoints: ['packages/core/src/settings.ts'], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-settings-lock2-'));
  const bundle = path.join(dir, 'settings.cjs');
  fs.writeFileSync(bundle, out.outputFiles[0].text);
  const lock = path.join(dir, 'settings.json.lock');
  const disk = () => (fs.existsSync(path.join(dir, 'settings.json')) ? JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')) : {});
  // In a process of its own (a hub), with reading the lock failing: it must answer, and soon.
  fs.writeFileSync(lock, JSON.stringify({ pid: 1, started: 1, host: os.hostname(), token: 'unreadable' }));
  const child = spawnSync(
    process.execPath,
    [
      '-e',
      `const fs = require('fs');
       const real = fs.readFileSync;
       fs.readFileSync = function (p, ...rest) {
         if (String(p).endsWith('settings.json.lock')) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
         return real.call(this, p, ...rest);
       };
       const { SettingsStore } = require(${JSON.stringify(bundle)});
       const t0 = Date.now();
       try { new SettingsStore(${JSON.stringify(dir)}).set({ theme: 'dark' }); console.log(JSON.stringify({ saved: true })); }
       catch (e) { console.log(JSON.stringify({ error: e.message, ms: Date.now() - t0 })); }`,
    ],
    { encoding: 'utf8', timeout: 6500 },
  );
  assert.equal(child.error, undefined, 'it answered in time (no busy loop)');
  const said = JSON.parse(child.stdout.trim());
  assert.match(said.error ?? '', /鎖檔 .* 讀不出來（EACCES），settings\.json 沒有儲存|lock .* cannot be read \(EACCES\): settings\.json was not saved/);
  assert.ok(said.ms < 5000, `answered by the deadline (${said.ms} ms)`);
  assert.match(fs.readFileSync(lock, 'utf8'), /"token":"unreadable"/, 'not taken over');
  assert.equal(disk().theme, undefined);
  fs.rmSync(lock);

  const mod = { exports: {} };
  new Function('require', 'module', 'exports', out.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  const store = new mod.exports.SettingsStore(dir);
  // Windows: a lock being removed reads as EPERM for a moment, then it is gone. That is waited out, not an error.
  const nfs = createRequire(import.meta.url)('node:fs');
  const realRead = nfs.readFileSync;
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, started: 1, host: os.hostname(), token: 'being removed' }));
  let reads = 0;
  let removed = false;
  nfs.readFileSync = function (p, ...rest) {
    if (!removed && String(p).endsWith('settings.json.lock')) {
      if (++reads === 3) {
        fs.rmSync(lock);
        removed = true;
      }
      throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    }
    return realRead.call(this, p, ...rest);
  };
  try {
    store.set({ accent: '#123456' });
  } finally {
    nfs.readFileSync = realRead;
  }
  assert.equal(disk().accent, '#123456');
  assert.equal(fs.existsSync(lock), false);
  // A live holder that releases after a second: the change waits for it and goes through.
  const holder = (ms) =>
    spawn(process.execPath, ['-e', `
      const fs = require('fs'), os = require('os');
      fs.writeFileSync(${JSON.stringify(lock)}, JSON.stringify({ pid: process.pid, started: Math.round(Date.now() - process.uptime() * 1000), host: os.hostname(), token: 'holder' }), { flag: 'wx' });
      process.stdout.write('held');
      setTimeout(() => { fs.rmSync(${JSON.stringify(lock)}); process.exit(0); }, ${ms});`], { stdio: ['ignore', 'pipe', 'ignore'] });
  const brief = holder(1000);
  await new Promise((r) => brief.stdout.once('data', r));
  store.set({ theme: 'dark' });
  assert.equal(disk().theme, 'dark');
  assert.equal(fs.existsSync(lock), false);
  // A live holder that keeps it: refused within the limit, its process check included.
  const long = holder(30000);
  try {
    await new Promise((r) => long.stdout.once('data', r));
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);
    const t0 = Date.now();
    assert.throws(() => store.set({ theme: 'light' }), /另一個 Aivenue 正在儲存|being saved by another Aivenue/);
    const ms = Date.now() - t0;
    assert.ok(ms >= 2900 && ms < 5000, `refused after the 3 s wait (${ms} ms)`);
    assert.equal(disk().theme, 'dark');
  } finally {
    long.kill();
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('設定鎖：儲存後釋放時讀鎖檔短暫失敗（EPERM）會再試並釋放；一直失敗而留下的鎖，同一個服務下一次儲存會收回，不會逾時', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const out = await build({ entryPoints: ['packages/core/src/settings.ts'], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', out.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-settings-release-'));
  const lock = path.join(dir, 'settings.json.lock');
  const disk = () => JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  const store = new mod.exports.SettingsStore(dir);
  const nfs = createRequire(import.meta.url)('node:fs');
  const realRead = nfs.readFileSync;
  const failLockReads = (until) => {
    nfs.readFileSync = function (p, ...rest) {
      if (String(p).endsWith('settings.json.lock') && until()) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      return realRead.call(this, p, ...rest);
    };
  };
  try {
    // Once (the read when releasing): tried again, released.
    let failed = 0;
    failLockReads(() => failed++ < 1);
    store.set({ theme: 'dark' });
    assert.equal(failed, 2, 'read again after the failure');
    assert.equal(disk().theme, 'dark');
    assert.equal(fs.existsSync(lock), false, 'released');
    // For longer than releasing waits: the lock is left behind...
    const until = Date.now() + 1500;
    failLockReads(() => Date.now() < until);
    store.set({ theme: 'light' });
    assert.equal(disk().theme, 'light', 'the change itself was saved');
    assert.equal(fs.existsSync(lock), true, 'left behind');
    nfs.readFileSync = realRead;
    // ...and this process's next change takes it back at once.
    const t0 = Date.now();
    store.set({ accent: '#abcdef' });
    assert.ok(Date.now() - t0 < 1000, 'not waiting for its own leftover lock');
    assert.equal(disk().accent, '#abcdef');
    assert.equal(fs.existsSync(lock), false);
  } finally {
    nfs.readFileSync = realRead;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('設定鎖：當掉時留下、名字是另一台電腦的鎖（電腦改了名）：超過一分鐘就接手，剛建立的照樣等，再拒絕並說出是哪個檔案；鎖的內容寫不進去時（硬碟滿了）不留下空的鎖', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const nfs = createRequire(import.meta.url)('node:fs');
  const { SettingsStore } = await sharedStores();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-settings-renamed-'));
  const lock = path.join(dir, 'settings.json.lock');
  const store = new SettingsStore(dir);
  const left = (seconds) => {
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, started: 1, host: `not-${os.hostname()}`, token: 'left' }));
    const at = new Date(Date.now() - seconds * 1000);
    fs.utimesSync(lock, at, at);
  };
  const { writeSync } = nfs;
  try {
    left(5);
    assert.throws(() => store.set({ theme: 'dark' }), (e) => /另一個 Aivenue 正在儲存|being saved by another Aivenue/.test(e.message) && e.message.includes(lock));
    assert.match(fs.readFileSync(lock, 'utf8'), /"token":"left"/);
    left(120);
    store.set({ theme: 'dark' });
    assert.deepEqual([new SettingsStore(dir).get().theme, fs.existsSync(lock)], ['dark', false]);
    nfs.writeSync = () => {
      throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    };
    assert.throws(() => store.set({ theme: 'light' }), /ENOSPC/);
    assert.equal(fs.existsSync(lock), false);
    nfs.writeSync = writeSync;
    store.set({ theme: 'light' });
    assert.equal(new SettingsStore(dir).get().theme, 'light');
  } finally {
    nfs.writeSync = writeSync;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('設定鎖：另一邊正在收掉鎖檔的那一刻，Windows 不讓人建立新的（EPERM）：等一下就存得進去；一直不能建立時，不到一秒就帶著原因拒絕，什麼都沒改', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const out = await build({ entryPoints: ['packages/core/src/settings.ts'], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', out.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-settings-making-'));
  const disk = () => JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  const store = new mod.exports.SettingsStore(dir);
  const nfs = createRequire(import.meta.url)('node:fs');
  const { openSync } = nfs;
  let refuse;
  nfs.openSync = (p, ...rest) => {
    if (String(p).endsWith('settings.json.lock') && refuse()) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    return openSync(p, ...rest);
  };
  try {
    let refused = 0;
    refuse = () => refused++ < 2;
    store.set({ theme: 'dark' });
    assert.deepEqual([refused, disk().theme], [3, 'dark']);
    refuse = () => true;
    const t0 = Date.now();
    assert.throws(() => store.set({ theme: 'light' }), /EPERM/);
    assert.ok(Date.now() - t0 < 1000, `${Date.now() - t0} ms`);
    assert.deepEqual([store.get().theme, disk().theme], ['dark', 'dark']);
  } finally {
    nfs.openSync = openSync;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * The copy buttons' clipboard (packages/ui/src/clipboard.ts) and the extension's side of it (packages/vscode/src/copy.ts),
 * bundled with stand-ins: the page's VS Code API (`globalThis.__vscodeApi`) and VS Code's clipboard (`__clipWrite`).
 */
async function loadCopy(entry) {
  const out = await build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    logLevel: 'silent',
    plugins: [
      {
        name: 'stand-ins',
        setup(b) {
          b.onResolve({ filter: /^(\.\/api|vscode)$/ }, (a) => ({ path: a.path, namespace: 'copy-stand-in' }));
          b.onLoad({ filter: /.*/, namespace: 'copy-stand-in' }, (a) => ({
            contents: a.path === 'vscode' ? 'export const env = { clipboard: { writeText: (t) => globalThis.__clipWrite(t) } };' : 'export const vscodeApi = globalThis.__vscodeApi;',
          }));
        },
      },
    ],
  });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', out.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  return mod.exports;
}

const COPIED_TEXT = '## 結論\n\n| 項目 | 結果 |\n|---|---|\n| 崩潰後 | 不遺失 |\n\n- 第一點\n  - 巢狀\n\n```js\nconst a = 1;\n  b();\n```\n';

test('複製（VS Code）：頁面請擴充端寫入剪貼簿，收到成功才算複製；擴充端回報失敗或 5 秒沒回應，都帶著原因失敗；別的回覆不算', async () => {
  const { mock } = await import('node:test');
  const posted = [];
  const onMessage = [];
  globalThis.window = { addEventListener: (type, fn) => type === 'message' && onMessage.push(fn) };
  globalThis.__vscodeApi = { postMessage: (m) => posted.push(m) };
  const fromExtension = (data) => onMessage.forEach((fn) => fn({ data }));
  try {
    const C = await loadCopy('packages/ui/src/clipboard.ts');
    const first = C.copyText(COPIED_TEXT);
    assert.deepEqual(posted[0], { type: 'aivenue.copy', id: 1, text: COPIED_TEXT }, 'the text as given (Markdown, line breaks)');
    let done = false;
    first.then(() => (done = true));
    fromExtension({ type: 'aivenue.copied', id: 99, ok: true });
    fromExtension({ type: 'aivenue.hub', wsUrl: 'ws://x' });
    await tick();
    assert.equal(done, false, 'not copied until the extension answers this request');
    fromExtension({ type: 'aivenue.copied', id: 1, ok: true });
    await first;
    const failed = C.copyText('x');
    fromExtension({ type: 'aivenue.copied', id: 2, ok: false, error: 'the clipboard is busy' });
    await assert.rejects(failed, /the clipboard is busy/);
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const silent = C.copyText('y');
      mock.timers.tick(5000);
      await assert.rejects(silent, /VS Code did not answer/);
    } finally {
      mock.timers.reset();
    }
  } finally {
    delete globalThis.__vscodeApi;
  }
});

test('複製（VS Code 擴充端）：用 vscode.env.clipboard.writeText 寫入原文，寫好才回覆成功；寫入失敗、不是文字、太長都回覆失敗與原因；其他訊息不理', async () => {
  const X = await loadCopy('packages/vscode/src/copy.ts');
  const clip = [];
  globalThis.__clipWrite = async (t) => {
    if (t === 'FAIL') throw new Error('access denied');
    clip.push(t);
  };
  let handler;
  const sent = [];
  let disposed = false;
  const webview = { onDidReceiveMessage: (fn) => ((handler = fn), { dispose: () => (disposed = true) }), postMessage: async (m) => (sent.push(m), true) };
  const sub = X.listenCopy(webview);
  await handler({ type: 'aivenue.copy', id: 7, text: COPIED_TEXT });
  assert.deepEqual(clip, [COPIED_TEXT]);
  assert.deepEqual(sent, [{ type: 'aivenue.copied', id: 7, ok: true }]);
  await handler({ type: 'aivenue.copy', id: 8, text: 'FAIL' });
  await handler({ type: 'aivenue.copy', id: 9, text: 42 });
  await handler({ type: 'aivenue.copy', id: 10, text: 'x'.repeat(X.COPY_MAX + 1) });
  assert.deepEqual(sent.slice(1), [
    { type: 'aivenue.copied', id: 8, ok: false, error: 'access denied' },
    { type: 'aivenue.copied', id: 9, ok: false, error: 'nothing to copy' },
    { type: 'aivenue.copied', id: 10, ok: false, error: `too long to copy (${X.COPY_MAX + 1} characters)` },
  ]);
  await handler({ type: 'aivenue.hub.moved', wsUrl: 'ws://x' });
  assert.equal(sent.length, 4, 'other messages: no answer');
  assert.deepEqual(clip, [COPIED_TEXT], 'nothing else written');
  sub.dispose();
  assert.equal(disposed, true);
});

test('複製（桌面版與瀏覽器）：用瀏覽器剪貼簿寫入原文；不允許時改用複製指令；兩者都失敗才報錯並帶原因', async () => {
  delete globalThis.__vscodeApi;
  const realNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const wrote = [];
  let allowed = true;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, writable: true, value: { clipboard: { writeText: async (t) => (allowed ? wrote.push(t) : Promise.reject(new Error('Document is not focused'))) } } });
  let commandWorks = false;
  const commanded = [];
  globalThis.document = {
    activeElement: null,
    body: { appendChild: () => undefined },
    createElement: () => ({ value: '', style: {}, setAttribute: () => undefined, select() {}, remove() {} }),
    execCommand: (c) => (commanded.push(c), commandWorks),
  };
  try {
    const B = await loadCopy('packages/ui/src/clipboard.ts');
    await B.copyText(COPIED_TEXT);
    assert.deepEqual(wrote, [COPIED_TEXT]);
    assert.deepEqual(commanded, [], 'the clipboard worked: no copy command');
    allowed = false;
    await assert.rejects(B.copyText('y'), /Document is not focused/);
    commandWorks = true;
    await B.copyText('z');
    assert.deepEqual(commanded, ['copy', 'copy']);
  } finally {
    if (realNavigator) Object.defineProperty(globalThis, 'navigator', realNavigator);
    delete globalThis.document;
  }
});

test('設定頁與對話框的呈現規則（settingsView）：說明切成第一句與其餘、長清單先顯示前幾個、供應商狀態一個詞與下一步、能力頁總覽先列開啟的、選單不留多餘分隔線、資料夾範例照平台寫', async () => {
  const out = await build({ entryPoints: ['packages/ui/src/settingsView.ts'], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', out.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  const { splitHint, visibleItems, providerState, capabilityCounts, overviewParts, folderExample, menuEntries } = mod.exports;

  // A hint: its first sentence shown, the rest behind 說明; nothing dropped, brackets and quotes not split.
  assert.deepEqual(splitHint('第一句。第二句。'), ['第一句。', '第二句。']);
  assert.deepEqual(splitHint('只有一句。'), ['只有一句。', '']);
  assert.deepEqual(splitHint('括號裡（不是。結尾）還在同一句。下一句'), ['括號裡（不是。結尾）還在同一句。', '下一句']);
  assert.deepEqual(splitHint('引號「不切。這裡」也一樣。後面'), ['引號「不切。這裡」也一樣。', '後面']);
  assert.deepEqual(splitHint('One sentence. Another one.'), ['One sentence.', 'Another one.']);
  assert.deepEqual(splitHint('e.g. this stays whole'), ['e.g. this stays whole', '']);
  for (const s of ['甲。乙；丙。丁', 'A. B c. D']) assert.equal(splitHint(s).join(' ').replace(/\s+/g, ''), s.replace(/\s+/g, ''), 'the two parts hold the whole text');

  // A long list: the first rows and how many are left; one more than the limit is shown whole (no "show 1 more").
  assert.deepEqual(visibleItems([1, 2, 3, 4, 5, 6, 7, 8], 5, false), { shown: [1, 2, 3, 4, 5], hidden: 3 });
  assert.deepEqual(visibleItems([1, 2, 3, 4, 5, 6], 5, false), { shown: [1, 2, 3, 4, 5, 6], hidden: 0 });
  assert.deepEqual(visibleItems([1, 2, 3, 4, 5, 6, 7, 8], 5, true), { shown: [1, 2, 3, 4, 5, 6, 7, 8], hidden: 0 });

  // A provider: one word, its tone (an unused provider is not a problem: muted, not red) and the next step.
  const base = { installed: true, managed: false, authState: 'logged_in', authMode: 'subscription', canInstall: true };
  assert.deepEqual(providerState(base), { key: 'ready', tone: 'ok', action: null });
  assert.deepEqual(providerState({ ...base, authMode: 'api' }), { key: 'api', tone: 'ok', action: null });
  assert.deepEqual(providerState({ ...base, signedIn: false }), { key: 'usable', tone: 'ok', action: null });
  assert.deepEqual(providerState({ ...base, authState: 'logged_out' }), { key: 'signedOut', tone: 'muted', action: 'login' });
  assert.deepEqual(providerState({ ...base, authState: 'logged_out', authMode: 'api' }), { key: 'signedOut', tone: 'muted', action: null });
  assert.deepEqual(providerState({ ...base, authState: 'checking' }), { key: 'checking', tone: 'run', action: null });
  assert.deepEqual(providerState({ ...base, authState: 'unknown' }), { key: 'unknown', tone: 'muted', action: null });
  assert.deepEqual(providerState({ ...base, installed: false }), { key: 'notInstalled', tone: 'muted', action: 'install' });
  assert.deepEqual(providerState({ ...base, installed: false, canInstall: false }), { key: 'notInstalled', tone: 'muted', action: null });
  assert.deepEqual(providerState({ ...base, managed: true }), { key: 'ready', tone: 'ok', action: null });
  assert.deepEqual(providerState({ ...base, managed: true, authState: 'logged_out' }), { key: 'notReady', tone: 'muted', action: null });
  assert.deepEqual(providerState({ ...base, managed: true, installed: false }), { key: 'notInstalled', tone: 'muted', action: null });

  // Capabilities: what is on; a skill counts once it is on and approved; GitHub's state in one word.
  assert.deepEqual(
    capabilityCounts({
      extensions: [{ enabled: true }, { enabled: false }],
      packSkills: [{ enabled: true }, { enabled: true }],
      skills: [{ enabled: true, approved: true }, { enabled: true, approved: false }, { enabled: false, approved: true }],
      projectSkills: [{ approved: true }, { approved: false }],
      mcp: [{ enabled: true }, { enabled: false }],
      github: { installed: true, signedIn: false },
    }),
    { extensions: 1, builtinSkills: 2, skills: 2, mcp: 1, github: 'signedOut' },
  );
  assert.equal(capabilityCounts({ extensions: [], packSkills: [], skills: [], projectSkills: [], mcp: [], github: { installed: false, signedIn: false } }).github, 'notInstalled');
  // The overview: what is on first in the page's order, the kinds with nothing on after it (no line of zeros).
  assert.deepEqual(overviewParts({ extensions: 0, builtinSkills: 2, skills: 0, mcp: 1 }), { on: [{ kind: 'builtinSkills', n: 2 }, { kind: 'mcp', n: 1 }], off: ['extensions', 'skills'] });
  assert.deepEqual(overviewParts({ extensions: 0, builtinSkills: 0, skills: 0, mcp: 0 }), { on: [], off: ['extensions', 'builtinSkills', 'skills', 'mcp'] });

  // The folder example: single backslashes on Windows (the JSX attribute string used to show them doubled).
  assert.equal(folderExample('Win32'), String.raw`D:\code\my-app`);
  assert.equal(folderExample('Win32').includes(String.raw`\\`), false);
  assert.equal(folderExample('MacIntel'), '/Users/me/code/my-app');
  assert.equal(folderExample('darwin'), '/Users/me/code/my-app', 'darwin holds "win" but is a Mac');

  // A ⋯ menu: no separator first, last or doubled, whichever entries are left out.
  assert.deepEqual(menuEntries(['sep', 'a', false, 'sep', 'sep', 'b', 'sep', undefined, 'sep']), ['a', 'sep', 'b']);
  assert.deepEqual(menuEntries(['a', 'sep', false]), ['a']);
  assert.deepEqual(menuEntries([false, 'sep']), []);
  assert.equal(folderExample('win32'), String.raw`D:\code\my-app`);
  assert.equal(folderExample('Mozilla/5.0 (Windows NT 10.0; Win64; x64)'), String.raw`D:\code\my-app`);
  assert.equal(folderExample('Linux x86_64'), '/home/me/code/my-app');
});

test('對話框的 Tab：只在 Tab 真的會停的地方之間移動，兩端繞回，焦點不會離開對話框；焦點在對話框本身或方向鍵選到的選項（tabIndex -1）時，從它所在的位置算下一個', async () => {
  const out = await build({ entryPoints: ['packages/ui/src/settingsView.ts'], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', out.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  const { tabStep } = mod.exports;
  // On a stop: the next or the previous, wrapping at both ends.
  assert.equal(tabStep(3, 0, 0, false, true), 1);
  assert.equal(tabStep(3, 2, 0, false, true), 0);
  assert.equal(tabStep(3, 0, 0, true, true), 2);
  assert.equal(tabStep(3, 1, 0, true, true), 0);
  // Inside but not on a stop (the dialog itself before every stop; an option the arrow keys moved to between stops;
  // a skipped control after the last stop): Tab goes to the first stop after it, Shift+Tab to the last one before it.
  assert.equal(tabStep(3, -1, 0, false, true), 0);
  assert.equal(tabStep(3, -1, 0, true, true), 2);
  assert.equal(tabStep(3, -1, 2, false, true), 2);
  assert.equal(tabStep(3, -1, 2, true, true), 1);
  assert.equal(tabStep(3, -1, 3, false, true), 0, 'a tabIndex -1 control after the last stop: Tab wraps to the first, not out of the dialog');
  assert.equal(tabStep(3, -1, 3, true, true), 2);
  // Outside the dialog: back to its first (Tab) or last (Shift+Tab) stop.
  assert.equal(tabStep(3, -1, 0, false, false), 0);
  assert.equal(tabStep(3, -1, 0, true, false), 2);
  // One stop: it stays there. None: nowhere (the dialog keeps the focus itself).
  assert.equal(tabStep(1, 0, 0, false, true), 0);
  assert.equal(tabStep(1, 0, 0, true, true), 0);
  assert.equal(tabStep(0, -1, 0, false, true), -1);
});
