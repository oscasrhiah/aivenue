// The page as a person uses it, with real keys and clicks in a headless browser: what only shows there (where Tab goes,
// what Esc closes, what stays folded). The hub is a stand-in inside the page: it answers from made-up data and keeps the
// settings it is told to save. Skipped where there is no Chromium-based browser.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { test } from './lib/test-shard.mjs';

const out = await build({ stdin: { contents: `export { Cdp, findBrowser, readPort } from './packages/core/src/screenshot';`, resolveDir: process.cwd() }, bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
const mod = { exports: {} };
new Function('require', 'module', 'exports', out.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
const { Cdp, findBrowser, readPort } = mod.exports;
const browser = findBrowser();
const onPage = { skip: !browser && 'no Chromium-based browser' };

/** The hub in the page (this function's text runs there). `window.saved`: every settings change asked for. */
function standInHub(data) {
  let socket;
  window.hub = data;
  window.saved = [];
  window.asked = {};
  window.push = (topic, d) => setTimeout(() => socket.onmessage({ data: JSON.stringify({ push: { topic, data: d } }) }));
  window.relist = () => window.push('workflows', lists());
  const lists = () => data.runs.map((r) => ({ id: r.id, threadId: r.id, title: r.config.title, status: r.status, waiting: r.waiting, createdAt: r.createdAt, updatedAt: r.updatedAt, cwd: r.config.cwd }));
  const methods = {
    'host.info': () => ({ host: data.vscode ? 'vscode' : 'desktop', defaultCwd: '/work/app' }),
    'settings.get': () => data.settings,
    'settings.set': ({ patch }) => {
      window.saved.push(patch);
      if (window.refuse) throw new Error(window.refuse);
      data.settings = { ...data.settings, ...patch, progressPanel: { ...data.settings.progressPanel, ...patch.progressPanel } };
      window.push('settings', data.settings);
      return data.settings;
    },
    'update.get': () => data.update,
    'providers.list': () => data.providers ?? [],
    'providers.models': () => [],
    // What the capabilities page reads besides.
    ...Object.fromEntries(['extensions.list', 'extensions.packSkills', 'capabilities.presets'].map((m) => [m, () => []])),
    'github.status': () => ({ git: { installed: false }, gh: { installed: false }, auth: { loggedIn: false }, gitCredential: false, checkedAt: 0 }),
    ...(data.caps && { 'capabilities.get': () => data.caps, 'capabilities.setInstructions': (p) => void (window.asked.setInstructions = p), 'capabilities.saveServer': (p) => void (window.asked.saveServer = p) }),
    'providers.setSharedOnly': ({ id, on }) => {
      data.providers = data.providers.map((p) => (p.spec.id === id ? { ...p, sharedOnly: on || undefined } : p));
      window.push('providers', data.providers);
    },
    'presets.list': () => [],
    'workflows.list': lists,
    'workflows.get': ({ id }) => data.runs.find((r) => r.id === id),
    'workflows.cost': ({ id }) => data.costs[id],
    'workflows.preflight': ({ config }) => config.extraDirs.map((d) => ({ level: 'error', area: 'path', message: `找不到額外資料夾：${d}` })),
    'workflows.rename': ({ id, title }) => {
      data.runs.find((r) => r.id === id).config.title = title;
      window.push('workflows', lists());
    },
    'workflows.delete': ({ id }) => {
      data.runs = data.runs.filter((r) => r.id !== id);
      window.push('workflows', lists());
    },
  };
  window.WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor() {
      socket = this;
      setTimeout(() => this.onopen());
    }
    send(text) {
      const { id, method, params } = JSON.parse(text);
      let answer;
      try {
        answer = { id, result: methods[method]?.(params) ?? null };
      } catch (e) {
        answer = { id, error: e.message };
      }
      setTimeout(() => this.onmessage({ data: JSON.stringify(answer) }));
    }
    close() {}
  };
}

let dir;
let started;
let child;
/** The browser and the built page, once for all tests here. */
const start = () =>
  (started ??= (async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-page-'));
    await build({ entryPoints: ['packages/ui/src/main.tsx'], bundle: true, format: 'iife', outfile: path.join(dir, 'page.js'), jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"', __AIVENUE_BUILD__: '"test"' }, loader: { '.svg': 'dataurl', '.png': 'dataurl' }, logLevel: 'silent' });
    const profile = path.join(dir, 'profile');
    child = spawn(browser, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-sync', '--edge-skip-compat-layer-relaunch', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore', windowsHide: true });
    let port;
    for (let i = 0; !port && i < 300; i++) {
      await new Promise((r) => setTimeout(r, 100));
      port = readPort(path.join(profile, 'DevToolsActivePort'));
    }
    assert.ok(port, 'the browser started');
    const ask = async (what) => (await fetch(`http://127.0.0.1:${port}/json/${what}`)).json();
    const cdp = await Cdp.connect((await ask('list')).find((t) => t.type === 'page').webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    return { cdp, whole: await Cdp.connect((await ask('version')).webSocketDebuggerUrl) };
  })());

test.after(async () => {
  if (!dir) return;
  const b = await started?.catch(() => undefined);
  if (b) {
    const gone = new Promise((r) => child.once('exit', r));
    await b.whole.send('Browser.close').catch(() => undefined);
    await Promise.race([gone, new Promise((r) => setTimeout(r, 5000).unref())]);
  }
  child?.kill();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
});

const KEYS = { Tab: 9, Enter: 13, Escape: 27, Space: 32, ArrowDown: 40, F2: 113 };
let pages = 0;
/** The page at `hash` in a window `width` wide, on a stand-in hub with `data`. */
async function open(data, { width = 1300, hash = '#/new' } = {}) {
  const { cdp } = await start();
  const file = path.join(dir, `page-${++pages}.html`);
  const json = JSON.stringify({ settings: { locale: 'zh-TW', theme: 'light', accent: '#3156c6' }, ...data }).replace(/</g, '\\u003c');
  fs.writeFileSync(file, `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="page.css"></head><body><div id="root"></div><script>${data.vscode ? "window.__AIVENUE__={host:'vscode'};window.posted=[];window.acquireVsCodeApi=()=>({postMessage:(m)=>window.posted.push(m)});" : ''}(${standInHub})(${json})</script><script src="page.js"></script></body></html>`);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
  await cdp.send('Page.navigate', { url: `${pathToFileURL(file)}${hash}` });
  const p = {
    /** What an expression is on the page. */
    async at(expression) {
      const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(`${expression}: ${r.exceptionDetails.exception?.description}`);
      return r.result.value;
    },
    /** Waits until an expression holds, and gives what it is. */
    async until(expression) {
      for (const end = Date.now() + 30_000; Date.now() < end; await new Promise((r) => setTimeout(r, 40))) {
        const v = await p.at(expression).catch(() => undefined);
        if (v) return v;
      }
      assert.fail(`not in time: ${expression}\n${await p.at('document.body.innerText.slice(0, 1500)')}`);
    },
    async press(...keys) {
      for (const k of keys) {
        const key = k.replace('Shift+', '');
        for (const type of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', { type, key: key === 'Space' ? ' ' : key, code: key, windowsVirtualKeyCode: KEYS[key], modifiers: k === key ? 0 : 8, ...(type === 'keyDown' ? { text: { Enter: '\r', Space: ' ' }[key] } : {}) });
      }
    },
    width: (width) => cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false }),
    type: (text) => cdp.send('Input.insertText', { text }),
    /** Text an input method still composes (type() then ends it). */
    compose: (text) => cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length }),
    async click(selector) {
      const [x, y] = await p.until(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); e?.scrollIntoView({ block: 'nearest' }); const r = e?.getBoundingClientRect(); return r?.width && [r.x + r.width / 2, r.y + r.height / 2]; })()`);
      for (const type of ['mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
    },
  };
  await p.until(`document.querySelectorAll('.side-row').length === ${data.runs.length} && ${hash.startsWith('#/run/')} === !!document.querySelector('.topbar')`);
  return p;
}

const DAY = 86400000;
const NOW = Date.now();
const role = { provider: 'codex' };
const stage = { enabled: true, author: role, reviewer: null, maxRounds: 3, humanGate: false };
/** A conversation as the hub keeps it: over, unless `o` says otherwise. */
const chat = (id, title, o = {}) => ({
  id,
  status: 'completed',
  createdAt: NOW - (o.daysAgo ?? 0) * DAY,
  updatedAt: NOW,
  endedAt: NOW,
  config: { title, goal: title, cwd: o.cwd ?? '/work/app', plan: { ...stage, enabled: false }, implement: stage, subagents: { enabled: false, allowed: [], maxDepth: 1, maxConcurrent: 2 } },
  agents: {},
  steps: [],
  log: [],
  stages: { plan: { status: 'skipped', rounds: [] }, implement: { status: 'approved', rounds: [] } },
  ...o.run,
});
const LIST = "[...document.querySelectorAll('.side-list .side-group, .side-list .side-item')].map((e) => e.textContent.trim() + (e.getAttribute('aria-current') ? '*' : '')).join('|')";

test('對話多於 8 段時清單上方有篩選欄：比對標題與資料夾，日期標題與開著的對話的標示都留著；Esc 先清空；找不到、或漏掉等你處理的對話時會說；提示寫出資料夾與日期', onPage, async () => {
  const eight = ['CSV 匯入', 'Home page', '登入流程', 'PDF 匯出', '時區', '佇列', 'Dark mode'].map((title, i) => chat(`c${i}`, title, { cwd: i < 2 ? '/home/ann/billing' : '/home/ann/shop' }));
  eight.push(chat('old', '舊的帳單', { cwd: '/home/ann/billing', daysAgo: 800 }));
  let p = await open({ runs: eight });
  assert.equal(await p.at("document.querySelector('.side-filter')"), null, 'eight: no field');
  p = await open({ runs: [...eight, chat('ninth', '第九段', { run: { waiting: 'approval' } })] }, { hash: '#/run/c1' });
  const old = new Date(NOW - 800 * DAY);
  assert.equal(await p.at("document.activeElement.closest('.side-filter')"), null, 'it does not take the focus');
  assert.deepEqual(await p.at("(({ type, ariaLabel, placeholder }) => [type, ariaLabel, placeholder])(document.querySelector('.side-filter input'))"), ['search', '篩選對話', '篩選標題或資料夾']);
  assert.equal(await p.at("document.querySelector('[href=\"#/run/old\"]').title"), `舊的帳單\n已完成\n/home/ann/billing\n${old.getFullYear()}/${old.getMonth() + 1}/${old.getDate()}`);
  await p.click('.side-filter input');
  await p.type('BILLING');
  const month = `${old.getFullYear()} 年 ${old.getMonth() + 1} 月`;
  assert.equal(await p.until(`${LIST}.includes('第九段') ? '' : ${LIST}`), `今天|CSV 匯入|Home page*|${month}|舊的帳單`);
  await p.type(' pdf');
  assert.equal(await p.until("/^沒有/.test(document.querySelector('.side-list [role=status]').textContent) && document.querySelector('.side-list [role=status]').textContent"), '沒有符合的對話，另有 1 段等你處理');
  await p.press('Escape');
  assert.equal(await p.until(`${LIST}.split('|').length`), 11, 'nine conversations under two headings');
  assert.equal(await p.at("document.activeElement.value + document.querySelector('.side-list [role=status]').textContent"), '', 'cleared, still in the field');
  // While an input method composes, the list waits for the word.
  await p.compose('ㄏㄨㄟˋ');
  await p.until("document.activeElement.value === 'ㄏㄨㄟˋ'");
  assert.equal(await p.at(`${LIST}.split('|').length`), 11);
  await p.type('匯出');
  assert.equal(await p.until(`${LIST}.split('|').length < 11 && ${LIST}`), '今天|PDF 匯出');
});

/** What the hub says when a conversation ends (or waits), then the list as it is now. */
const becomes = (p, id, status, o = {}) => p.at(`(() => { const r = window.hub.runs.find((x) => x.id === '${id}'); Object.assign(r, ${JSON.stringify({ status, waiting: null, ...o })}); if (${/^(completed|incomplete|failed)$/.test(status)}) window.push('notice', { id: '${id}', threadId: '${id}', title: '${id}', kind: '${status}', text: '' }); window.relist(); })()`);
const live = (id, run = {}) => chat(id, id, { run: { status: 'running', endedAt: undefined, stages: { plan: { status: 'skipped', rounds: [] }, implement: { status: 'running', rounds: [] } }, ...run } });
const DOTS = "[...document.querySelectorAll('.side-row')].filter((r) => r.querySelector('.side-dot')).map((r) => r.querySelector('.side-item').textContent).join('|')";

test('視窗標題寫出在等你的事；沒在看的對話結束時，清單上留一個點並讀得出「剛完成」，打開才消失；你停止的不標；視窗不在前面時，開著的那段也標', onPage, async () => {
  const p = await open({ runs: ['a', 'b', 'c', 'd', 'e'].map((id) => live(id)) }, { hash: '#/run/a' });
  assert.equal(await p.at('document.title'), 'Aivenue');
  await becomes(p, 'b', 'running', { waiting: 'approval' });
  await p.until("document.title === '等你核准 · b'");
  await becomes(p, 'c', 'waiting_human', { waiting: 'question' });
  await p.until("document.title === '2 段對話等你處理'");
  await becomes(p, 'b', 'completed');
  await p.until("document.title === '等你回答 · c'");
  await becomes(p, 'c', 'failed');
  await becomes(p, 'd', 'incomplete');
  await becomes(p, 'e', 'cancelled');
  assert.equal(await p.until(`document.title === 'Aivenue' && ${DOTS}`), 'b剛完成|c 失敗|d未完成');
  assert.match(await p.at("document.querySelector('[href=\"#/run/b\"]').title"), /^b\n剛完成\n/);
  await p.click('[href="#/run/b"]');
  await p.until(`${DOTS} === 'c 失敗|d未完成'`);
  assert.match(await p.at("document.querySelector('[href=\"#/run/b\"]').title"), /^b\n已完成\n/);
  // It goes on (another window sent a message) and ends again: marked again.
  await becomes(p, 'c', 'running');
  await p.until(`${DOTS} === 'd未完成'`);
  await becomes(p, 'c', 'completed');
  await p.until(`${DOTS} === 'c剛完成|d未完成'`);
  // The one in view, with the window in front: seen. With the window behind another one: marked until it is in front again.
  await p.click('[href="#/run/a"]');
  await p.until("document.querySelector('.title-text').textContent === 'a'");
  await becomes(p, 'a', 'completed');
  await p.until("/已完成/.test(document.querySelector('[href=\"#/run/a\"]').title)");
  assert.equal(await p.at(DOTS), 'c剛完成|d未完成');
  await becomes(p, 'a', 'running');
  await p.at("document.hasFocus = () => window.inFront; window.inFront = false; dispatchEvent(new Event('blur'))");
  await becomes(p, 'a', 'completed');
  await p.until(`${DOTS} === 'a剛完成|c剛完成|d未完成'`);
  await p.at("window.inFront = true; dispatchEvent(new Event('focus'))");
  await p.until(`${DOTS} === 'c剛完成|d未完成'`);
});

test('VS Code 的頁面：告訴擴充端現在是哪一段對話；在編輯器裡打字時，看得到的那段結束不標；側欄收起來時才標；按訊息的「前往」會開到那段', onPage, async () => {
  const p = await open({ vscode: true, runs: ['a', 'b'].map((id) => live(id)) }, { hash: '#/run/a' });
  const shown = "window.posted.filter((m) => m.type === 'aivenue.showing').at(-1)?.threadId";
  await p.until(`${shown} === 'a'`);
  const says = (m) => p.at(`window.postMessage(${JSON.stringify(m)}, '*')`);
  await says({ type: 'aivenue.front', on: true });
  await p.at("dispatchEvent(new Event('blur'))");
  await becomes(p, 'a', 'completed');
  await p.until("/已完成/.test(document.querySelector('[href=\"#/run/a\"]').title)");
  assert.equal(await p.at(DOTS), '');
  await becomes(p, 'a', 'running');
  await says({ type: 'aivenue.front', on: false });
  await becomes(p, 'a', 'completed');
  await p.until(`${DOTS} === 'a剛完成'`);
  await says({ type: 'aivenue.front', on: true });
  await p.until(`${DOTS} === ''`);
  await says({ type: 'aivenue.open', id: 'b' });
  await p.until(`document.querySelector('.title-text').textContent === 'b' && ${shown} === 'b'`);
  await says({ type: 'aivenue.open', id: '../x' });
  assert.equal(await p.at('new Promise((r) => setTimeout(() => r(location.hash), 200))'), '#/run/b');
});

test('agent 3 分鐘以上沒有回報：卡片在最後一個動作下面、工作面板和分工圖的那一列都寫出幾分鐘沒有動靜；在等的 agent 不寫', onPage, async () => {
  const min = (n) => NOW - n * 60_000 - 5_000;
  const agent = (id, o) => [id, { id, workflowId: 'a', provider: 'codex', depth: 0, status: 'running', task: id, startedAt: min(20), stats: { events: 1, tools: 1, commands: 1, filesChanged: [] }, ...o }];
  const agents = Object.fromEntries([
    agent('main', { role: 'executor', stage: 'implement', round: 1, lastEventAt: min(4), activity: '▶ npm test' }),
    agent('s1', { role: 'subagent', parentId: 'main', depth: 1, title: '盤點', lastEventAt: min(12) }),
    agent('s2', { role: 'subagent', parentId: 'main', depth: 1, title: '翻譯', lastEventAt: min(12), waiting: '等「盤點」回覆' }),
  ]);
  const p = await open({ runs: [live('a', { agents, stages: { plan: { status: 'skipped', rounds: [] }, implement: { status: 'running', rounds: [{ n: 1, authorAgentId: 'main' }] } } })] }, { hash: '#/run/a', width: 1440 });
  await p.until("!!document.querySelector('.work-panel')");
  assert.deepEqual(await p.at("[...document.querySelectorAll('.wp-row .wp-sub')].map((e) => e.textContent)"), ['4 分鐘沒有動靜 · npm test', '12 分鐘沒有動靜', '等「盤點」回覆']);
  // On the card itself, and in the rows of its sub-agents (open: a few of them).
  const line = (id) => `[...document.querySelectorAll('[data-agent-id="${id}"] > .turn-body > .working')].map((e) => e.textContent.trim()).join('|')`;
  assert.deepEqual([await p.at(line('main')), await p.at(line('s1')), await p.at(line('s2'))], ['啟動中…|4 分鐘沒有動靜', '啟動中…|12 分鐘沒有動靜', '等「盤點」回覆']);
  assert.deepEqual(await p.at("[...document.querySelectorAll('.batch-why')].map((e) => e.textContent)"), ['12 分鐘沒有動靜', '等「盤點」回覆']);
  await p.at("[...document.querySelectorAll('.topbar button')].find((b) => /分工圖/.test(b.textContent)).click()");
  assert.deepEqual(await p.until("document.querySelector('.am-node-doing') && [...document.querySelectorAll('.am-node-doing')].map((e) => e.textContent)"), ['4 分鐘沒有動靜 · npm test', '12 分鐘沒有動靜', '等「盤點」回覆']);
});

test('設定的「通知」與「檢查新版本」；有新版本時，對話清單的「設定」上面和設定裡的版本旁各有一行，連到發布頁，沒有就什麼都不寫', onPage, async () => {
  let p = await open({ runs: [], update: { version: '0.4.5', url: 'https://example.com/releases' } });
  const bottom = "[...document.querySelectorAll('.side-bottom a')].map((a) => a.textContent.trim() + ' ' + a.getAttribute('href'))";
  assert.deepEqual(await p.until(`${bottom}.length === 2 && ${bottom}`), ['有新版本 0.4.5 https://example.com/releases', '設定 #/settings/general']);
  assert.equal(await p.at("document.querySelector('.side-bottom a').target"), '_blank');
  await p.at("window.push('update', { version: '0.4.4', rebuilt: true, url: 'https://example.com/releases' })");
  await p.until(`/^有較新的 0\\.4\\.4 /.test(${bottom}[0])`);
  await p.click('.side-bottom a:last-child');
  await p.until("/有較新的|有新版本/.test(document.querySelector('.nav-build')?.textContent)");
  const pick = async (label, value) => {
    const box = `document.querySelector('select[aria-label="${label}"]')`;
    const was = await p.until(`${box} && [${box}.value, ...[...${box}.options].map((o) => o.textContent)]`);
    await p.at(`(() => { const s = ${box}; Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, '${value}'); s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    return was;
  };
  assert.deepEqual(await pick('通知', 'waiting'), ['all', '全部', '只有等你處理時', '關閉']);
  assert.deepEqual(await pick('檢查新版本', 'off'), ['on', '自動檢查', '不檢查']);
  await p.until('window.saved.length === 2');
  assert.deepEqual(await p.at('window.saved'), [{ notify: 'waiting' }, { checkUpdates: false }]);
  await p.at("window.push('update', null)");
  await p.until("!/新/.test(document.querySelector('.nav-build').textContent)");
  p = await open({ runs: [] });
  assert.deepEqual(await p.until(`${bottom}.length && ${bottom}`), ['設定 #/settings/general']);
});

test('進度面板記得上次的開合（桌面版和 VS Code 各自一份）：沒選過時寬視窗展開、窄視窗收合；工作流結束時自己收合不算選擇，看結束的工作流也不算；沒存成會恢復並說明', onPage, async () => {
  const live = (id) => chat(id, id, { run: { status: 'running', endedAt: undefined, stages: { plan: { status: 'skipped', rounds: [] }, implement: { status: 'running', rounds: [] } } } });
  const data = () => ({ runs: [live('a'), live('b'), chat('over', 'over', { run: { steps: [{ id: '1', title: 'x', status: 'in_progress' }] } })] });
  const open_ = "document.querySelector('.pp-head').getAttribute('aria-expanded')";
  const go = async (p, id) => {
    await p.at(`location.hash = '#/run/${id}'`);
    await p.until(`document.querySelector('.title-text')?.textContent === '${id}' && !!document.querySelector('.pp-head')`);
    return p.at(open_);
  };
  // Narrow, nothing chosen: folded, and that is not saved. Opened by the user: the next one is open too.
  let p = await open(data(), { width: 900, hash: '#/run/a' });
  assert.equal(await p.at(open_), 'false');
  await p.click('.pp-head');
  await p.until(`${open_} === 'true' && window.saved.length`);
  assert.deepEqual(await p.at('window.saved'), [{ progressPanel: { app: true } }]);
  assert.equal(await go(p, 'b'), 'true');
  // It ends: folded by itself. Looking at one that is over keeps nothing.
  await p.at("window.push('workflow', { ...window.hub.runs[1], status: 'incomplete', endedAt: Date.now() })");
  await p.until(`${open_} === 'false'`);
  assert.equal(await go(p, 'over'), 'false');
  await p.click('.pp-head');
  await p.until(`${open_} === 'true'`);
  await p.click('.pp-head');
  await p.until(`${open_} === 'false'`);
  assert.equal(await go(p, 'a'), 'true');
  assert.equal(await p.at('window.saved.length'), 1);
  // Wide, nothing chosen: open. A choice that could not be saved is undone, with the reason.
  p = await open(data(), { hash: '#/run/a' });
  assert.equal(await p.at(open_), 'true');
  await p.at("window.refuse = 'settings are being saved'");
  await p.click('.pp-head');
  assert.match(await p.until("document.querySelector('.dock .note.err')?.textContent"), /settings are being saved/);
  assert.equal(await p.at(open_), 'true');
  await p.at("window.refuse = ''");
  await p.click('.pp-head');
  await p.until(`${open_} === 'false'`);
  assert.equal(await go(p, 'b'), 'false');
  // VS Code keeps its own.
  p = await open({ ...data(), vscode: true, settings: { locale: 'zh-TW', theme: 'light', accent: '#3156c6', progressPanel: { app: false } } }, { hash: '#/run/a' });
  assert.equal(await p.at(open_), 'true');
  await p.click('.pp-head');
  await p.until('window.saved.length');
  assert.deepEqual(await p.at('window.saved'), [{ progressPanel: { vscode: false } }]);
});

const provider = (id, name, spec) => ({ spec: { id, name, ...spec }, installed: true, auth: { state: 'logged_in' } });
const PROVIDERS = [provider('claude', 'Claude Code'), provider('codex', 'Codex', { approvals: { type: 'fallback', zh: 'Codex 無法逐項詢問', en: '' } })];
/** The folded sections: name, value (as read out), and + when open. */
const ROWS = "[...document.querySelectorAll('.wf-modal .sect-toggle')].map((b) => (b.getAttribute('aria-expanded') === 'true' ? '+' : '') + b.querySelector('span').textContent + '：' + b.querySelector('.sect-value').textContent)";
const row = (name) => `[...document.querySelectorAll('.wf-modal .sect-fold')].find((s) => s.querySelector('.sect-toggle span').textContent === '${name}')`;

test('工作流設定有八段先收成一行，寫出目前的值，和預設不同的有標示；用鍵盤展開；子 agent 的開關收著也能用；打開過的下次還開著；其他段照舊攤開', onPage, async () => {
  const p = await open({ runs: [], providers: PROVIDERS });
  const window_ = async () => {
    await p.click('.composer .wf-folder');
    await p.until("!!document.querySelector('.wf-modal .sect-fold')");
  };
  await window_();
  const usual = ['權限與安全：全自動', '額外資料夾：沒有', '專案記憶：完整', '子 agent：開啟，2 家', '上下文分享：摘要加查閱', '共用上下文的容量與壓縮：256K，用到 80% 時壓縮', '顧問模式：關閉', '預檢與試跑：送出時自動檢查'];
  assert.deepEqual(await p.at(ROWS), usual);
  assert.equal(await p.at("document.querySelector('.sect-value.warn').textContent"), '全自動', 'the risk colour stays');
  assert.deepEqual(await p.at("[...document.querySelectorAll('.wf-modal .sect:not(.sect-fold)')].map((s) => s.querySelector('.sect-title, label').textContent.trim())"), ['自動指派偏好', '流程模式', '工作資料夾', '計畫', '實作', '安全檢查', '目標驗收', '執行限制', '常用組合']);
  // By keyboard: Enter opens it, a change inside shows on its row.
  await p.at(`${row('專案記憶')}.querySelector('.sect-toggle').focus()`);
  await p.press('Enter');
  await p.until(`!!${row('專案記憶')}.querySelector('#' + CSS.escape(${row('專案記憶')}.querySelector('.sect-toggle').getAttribute('aria-controls')) + ' [role=radiogroup]')`);
  await p.press('Tab', 'Tab', 'ArrowDown', 'Enter');
  await p.until(`${ROWS}[2] === '+專案記憶：只讀，和預設不同'`);
  // The switch beside a folded row.
  await p.at(`${row('子 agent')}.querySelector('[role=switch]').click()`);
  await p.until(`${ROWS}[3] === '子 agent：關閉，和預設不同'`);
  await p.press('Escape');
  await p.until("!document.querySelector('.wf-modal')");
  await window_();
  assert.deepEqual(await p.at(ROWS), usual.with(2, '+專案記憶：只讀，和預設不同').with(3, '子 agent：關閉，和預設不同'));
});

test('工作流設定收起來的段落：裡面有要你看的事就自己展開（這個權限做不到、顧問不會生效、預檢找不到額外資料夾），也收得回去；一行沒寫到的設定改過一樣有標示', onPage, async () => {
  const claude = { provider: 'claude', model: 'claude-opus-5-5' };
  const draft = { cwd: '/work/app', plan: { ...stage, author: claude }, implement: { ...stage, author: claude, reviewer: { provider: 'codex' } }, subagents: { enabled: true, allowed: ['claude', 'codex'], maxDepth: 1, maxConcurrent: 2 }, assignment: { mode: 'manual' }, permission: 'ask', isolation: 'worktree', extraDirs: ['/gone/lib'], context: { shareOfWindow: 0.6 }, advisor: { mode: 'claude', claudeModel: 'sonnet' } };
  const p = await open({ runs: [], providers: PROVIDERS, settings: { locale: 'zh-TW', theme: 'light', accent: '#3156c6', draft } });
  await p.click('.composer .wf-folder');
  await p.until("!!document.querySelector('.wf-modal .sect-fold')");
  const rows = ['+權限與安全：手動核准，隔離模式，和預設不同', '額外資料夾：1 個，和預設不同', '專案記憶：完整', '子 agent：開啟，2 家', '上下文分享：摘要加查閱', '共用上下文的容量與壓縮：256K，用到 80% 時壓縮，和預設不同', '+顧問模式：Claude 原生，Sonnet，和預設不同', '預檢與試跑：送出時自動檢查'];
  assert.deepEqual(await p.at(ROWS), rows);
  assert.match(await p.at(`${row('權限與安全')}.textContent`), /Codex 無法逐項詢問/);
  await p.at(`${row('權限與安全')}.querySelector('.sect-toggle').click()`);
  await p.until(`${ROWS}[0] === '權限與安全：手動核准，隔離模式，和預設不同'`);
  await p.at(`${row('預檢與試跑')}.querySelector('.sect-toggle').click()`);
  await p.until(`!!${row('預檢與試跑')}.querySelector('.btn')`);
  await p.at(`${row('預檢與試跑')}.querySelector('.btn').click()`);
  await p.until(`${ROWS}[7] === '+預檢與試跑：1 個錯誤' && ${ROWS}[1] === '+額外資料夾：1 個，和預設不同'`);
});

test('供應商頁：Claude Code 有「只用 Aivenue 分享的 MCP 與 Skill」開關，Codex 的寫出它真正關掉什麼，沒有這種參數的不顯示；用鍵盤開關，另一個視窗改了也跟著變', onPage, async () => {
  const run = { common: [], sharedOnly: { args: [['--x']] } };
  const providers = [provider('claude', 'Claude Code', { run, output: 'claude-stream' }), provider('codex', 'Codex', { run, output: 'codex-jsonl' }), provider('qwen', 'Qwen Code', { run: { common: [] }, output: 'claude-stream' })].map((p) => ({ ...p, authMode: 'subscription' }));
  const p = await open({ runs: [], providers }, { hash: '#/settings/providers' });
  await p.until("document.querySelectorAll('.prow-toggle').length === 3");
  await p.at("document.querySelectorAll('.prow-toggle').forEach((b) => b.click())");
  const rows = "[...document.querySelectorAll('.prow')].map((r) => r.querySelector('.sub-switch')?.firstChild.firstChild.textContent)";
  await p.until(`${rows}[0]`);
  assert.deepEqual(await p.at(rows), ['只用 Aivenue 分享的 MCP 與 Skill', '不載入你自己的 plugin 與 ChatGPT App', null]);
  const input = "document.querySelector('.prow [role=switch]')";
  assert.deepEqual(await p.at(`[${input}.checked, ${input}.ariaLabel]`), [false, 'Claude Code：只用 Aivenue 分享的 MCP 與 Skill']);
  await p.at(`${input}.focus()`);
  await p.press('Space');
  await p.until(`${input}.checked`);
  assert.deepEqual(await p.at('window.hub.providers.map((x) => !!x.sharedOnly)'), [true, false, false]);
  await p.at("window.push('providers', window.hub.providers.map((x) => ({ ...x, sharedOnly: undefined })))");
  await p.until(`!${input}.checked`);
});

test('能力頁：另一邊存了別的角色的指示時，正在寫的那段留著；共用伺服器的金鑰只在另一邊時說出來，編輯視窗也不寫「已加密保存」，沒有輸入就存檔也不會把那一列拿掉', async () => {
  const server = { id: 'docs', enabled: true, transport: 'http', url: 'https://example.com/mcp', headers: { Authorization: { secret: true }, 'X-Team': 'web' } };
  const caps = (instructions, missingKeys = {}) => ({ config: { mcpServers: [server], instructions, skills: {} }, skills: [], projectSkills: [], missingKeys });
  const p = await open({ runs: [], caps: caps({ planner: '先看測試' }, { docs: ['Authorization'] }) }, { hash: '#/settings/capabilities' });
  const box = "document.querySelector('.cap textarea')";
  const press = (within, text) => p.until(`(() => { const b = [...document.querySelectorAll(${JSON.stringify(within)})].find((e) => e.textContent.trim().startsWith(${JSON.stringify(text)})); b?.click(); return !!b; })()`);
  await p.until(`!!${box}`);
  await p.at(`${box}.focus()`);
  await p.type('註解用中文');
  // VS Code saved the reviewer's and changed the planner's: those are taken over, what is being written stays.
  await p.at(`window.push('capabilities', ${JSON.stringify(caps({ planner: '先看規格', code_reviewer: '要有測試' }, { docs: ['Authorization'] }))})`);
  await p.until("document.querySelectorAll('.tabs-mini .has').length === 3");
  assert.equal(await p.at(`${box}.value`), '註解用中文');
  await press('[role=radio]', '撰寫計畫');
  assert.equal(await p.until(`${box}.value`), '先看規格');
  await press('.cap button', '儲存');
  assert.deepEqual(await p.until('window.asked.setInstructions'), { instructions: { all: '註解用中文' } });

  assert.match(await p.until("document.querySelector('.crow .note.warn')?.innerText"), /^這一邊還沒有它的金鑰（Authorization）.*請按「編輯」再輸入一次/s);
  await press('.crow button', '編輯');
  assert.deepEqual(await p.until("[...document.querySelectorAll('.kvrow input.grow')].map((i) => i.placeholder)"), ['這一邊還沒有，請輸入', '值']);
  await press('dialog button, [role=dialog] button', '儲存');
  const saved = await p.until('window.asked.saveServer');
  assert.deepEqual([saved.server.headers, saved.secrets], [server.headers, {}]);
});

test('成本分解：角色表有「模型呼叫」，不完整的寫「至少」、沒回報的寫「未知」；另外兩列寫出工具說明和 CLI 自帶的內容，都標明是估算；以前的紀錄看起來和原本一樣；窄視窗的文字不會被切掉，表也不用左右捲', onPage, async () => {
  const seen = { uncachedInput: 100800, cachedInput: 519100, output: 12600, reasoning: 2700, events: 1, costUsd: 0 };
  const line = (role, calls) => ({ key: role, role, agents: 1, agentMs: 1000, observed: seen, promptTokens: 500, turns: 1, ...(calls ? { calls } : {}) });
  const blocks = [...Array(14)].map((_, i) => ({ key: `shared.x${i}`, chars: 400, tokens: 100, turns: 2 }));
  const cost = (rows, starts) => ({ wallMs: 1000, agentMs: 1000, waitingMs: 0, rows, models: [], total: seen, blocks, cut: [], turns: 3, ...(starts ? { starts } : {}) });
  const costs = {
    now: cost([{ ...line('planner', { n: 14, unknown: 0 }), key: 'answer@planner' }, line('subagent', { n: 12, unknown: 1 }), line('verifier', { n: 0, unknown: 1 })], { turns: 3, tools: { tokens: 1500, turns: 3 }, cli: { tokens: 6900, turns: 2 } }),
    silent: cost([line('executor', { n: 0, unknown: 1 })], { turns: 1, tools: { tokens: 1500, turns: 1 }, cli: { tokens: 0, turns: 0 } }),
    before: cost([line('executor')]),
  };
  const data = { runs: Object.keys(costs).map((id) => chat(id, id)), costs };
  let p = await open(data, { width: 1440, hash: '#/run/now' });
  const shown = async (id) => {
    await p.at(`location.hash = '#/run/${id}'`);
    await p.until(`document.querySelector('.title-text')?.textContent === '${id}'`);
    await p.at("document.querySelector('.topbar [aria-haspopup=menu]').click()");
    await p.until("[...document.querySelectorAll('[role=menuitem]')].some((b) => b.textContent.startsWith('成本分解') && (b.click(), true))");
    await p.until("!!document.querySelector('.cost-blocks li')");
    return p.at("({ head: [...document.querySelectorAll('.cost-table th')].map((x) => x.textContent).slice(0, 3), calls: [...document.querySelectorAll('[data-label=模型呼叫]')].map((x) => x.textContent), rows: [...document.querySelectorAll('.cost-blocks li')].map((x) => x.children[1].textContent + '：' + x.children[2].textContent), note: document.querySelector('.cost-blocks').previousSibling.textContent })");
  };
  const now = await shown('now');
  assert.deepEqual(now.head, ['角色', '次數', '模型呼叫']);
  assert.deepEqual(now.calls, ['14', '至少 12', '未知', '至少 26']);
  assert.deepEqual([now.rows.length, ...now.rows.slice(0, 3)], [14, 'CLI 自帶的內容：約 6.9k tokens，佔 70%，2 次，另 1 次未知', 'Aivenue 的工具說明：最多 1.5k tokens，佔 15%，3 次', 'shared.x0：100 tokens，佔 1%，2 次']);
  assert.match(now.note, /估算，不是計費/);
  await p.at("[...document.querySelectorAll('.cost-window .hint-more')].at(-1).click()");
  assert.match(await p.until("document.querySelector('.cost-window .hint-rest')?.textContent"), /每次呼叫模型都會再讀一次，大多來自快取，所以不是花費或額度的占比/);
  await p.width(290);
  assert.deepEqual(await p.at("[...document.querySelectorAll('.cost-blocks li > :last-child')].filter((x) => x.scrollWidth > x.clientWidth || x.getBoundingClientRect().right > innerWidth).map((x) => x.textContent)"), []);
  await p.width(1440);
  await p.press('Escape');
  const silent = await shown('silent');
  assert.deepEqual([silent.calls, silent.rows.at(-1)], [['未知', '未知'], 'CLI 自帶的內容：未知']);
  await p.press('Escape');
  const before = await shown('before');
  assert.deepEqual([before.head, before.calls, before.rows.length, before.rows[0]], [['角色', '次數', '耗時'], [], 12, 'shared.x0：100 tokens，佔 7%，2 次']);
  assert.equal(before.note, 'Aivenue 組裝的估算');
  // The one column more fits a narrow window too, in the longer language. (A font of the same widths on every system.)
  p = await open({ ...data, settings: { locale: 'en', theme: 'light', accent: '#3156c6' } }, { width: 1000, hash: '#/run/now' });
  await p.at("document.head.insertAdjacentHTML('beforeend', '<style>* { font-family: Arial, Liberation Sans, sans-serif !important }</style>')");
  await p.at("document.querySelector('.topbar [aria-haspopup=menu]').click()");
  await p.until("[...document.querySelectorAll('[role=menuitem]')].some((b) => b.textContent.startsWith('Cost breakdown') && (b.click(), true))");
  await p.until("!!document.querySelector('.cost-blocks li')");
  assert.deepEqual(await p.at("[document.querySelectorAll('.cost-table th')[2].textContent, document.querySelector('.cost-table-wrap').scrollWidth - document.querySelector('.cost-table-wrap').clientWidth]"), ['Model calls', 0]);
});

// No page shows this view at the moment, so it is drawn without a browser.
test('只能看的工作流設定也分層：同樣收成一行並寫出值，可以展開，裡面的控制項不能改', async () => {
  const b = await build({ stdin: { contents: `export { RoleSettings } from './packages/ui/src/components/RoleSettings';`, resolveDir: process.cwd(), loader: 'ts' }, bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent', jsx: 'automatic', external: ['react', 'react-dom', 'react/jsx-runtime', 'lucide-react'] });
  const require = createRequire(import.meta.url);
  const m = { exports: {} };
  const { window, WebSocket, document } = globalThis;
  Object.assign(globalThis, { window: { __AIVENUE__: { wsUrl: 'ws://127.0.0.1:1/ws' }, addEventListener: () => undefined }, WebSocket: class {}, document: { activeElement: null } });
  try {
    new Function('require', 'module', 'exports', b.outputFiles[0].text)(require, m, m.exports);
    const draft = { cwd: '/work/app', plan: stage, implement: stage, subagents: { enabled: false, allowed: [], maxDepth: 1, maxConcurrent: 2 }, permission: 'full', advisor: { mode: 'cross' } };
    const html = require('react-dom/server').renderToStaticMarkup(require('react').createElement(m.exports.RoleSettings, { draft, providers: PROVIDERS, readOnly: true, canPickFolder: false, onChange: () => undefined, onClose: () => undefined }));
    const rows = [...html.matchAll(/<button type="button" class="fold-btn sect-toggle" aria-expanded="(\w+)".*?<\/button>/g)].map((x) => `${x[1]} ${x[0].replace(/<svg.*?<\/svg>/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()}`);
    assert.deepEqual(rows, ['false 權限與安全 完整電腦存取 ，和預設不同', 'false 額外資料夾 沒有', 'false 專案記憶 完整', 'false 子 agent 關閉 ，和預設不同', 'false 上下文分享 摘要加查閱', 'false 共用上下文的容量與壓縮 256K，用到 80% 時壓縮', 'true 顧問模式 跨家顧問，未選擇 ，和預設不同']);
    assert.match(html, /sect-value err changed/, 'the risk colour of whole-computer access');
    assert.doesNotMatch(html.replace(/.*id="[^"]*" class="sect-in"/s, ''), /role="radio"(?![^>]*disabled)/, 'the opened one cannot be changed');
  } finally {
    Object.assign(globalThis, { window, WebSocket, document });
  }
});

test('窄視窗的對話清單蓋住頁面時，Tab 只在清單裡繞；Esc 一次關一層：篩選的字、選單、重新命名、刪除確認，最後才是清單；工作面板也一樣', onPage, async () => {
  const runs = Array.from({ length: 9 }, (_, i) => chat(`c${i}`, `對話 ${i}`));
  const p = await open({ runs }, { width: 900, hash: '#/run/c0' });
  const inside = (sel) => `!!document.activeElement.closest(${JSON.stringify(sel)})`;
  await p.click('.menu-btn');
  await p.until(inside('.sidebar.open'));
  // All the way round, both ways: every stop is in the list.
  await p.at("window.left = 0; addEventListener('focusin', (e) => e.target.closest('.sidebar') || window.left++)");
  await p.at("document.querySelector('.side-hide').focus()");
  await p.press('Shift+Tab');
  assert.equal(await p.at('document.activeElement.textContent.trim()'), '設定');
  await p.press('Tab');
  assert.equal(await p.at('document.activeElement.className'), 'icon-btn side-hide');
  await p.press(...Array(25).fill('Tab'));
  assert.equal(await p.at(`window.left + ' ' + ${inside('.sidebar')}`), '0 true');
  assert.deepEqual(await p.at("(({ role, ariaModal }) => [role, ariaModal])(document.querySelector('.sidebar'))"), ['dialog', 'true']);
  // A row's menu: Esc closes only it, Tab goes on from its button.
  await p.at("document.querySelector('[href=\"#/run/c3\"]').focus()");
  await p.press('Tab', 'Enter');
  await p.until(inside('[role=menu]'));
  await p.press('Escape');
  await p.until("!document.querySelector('[role=menu]')");
  assert.equal(await p.at(inside('.sidebar.open .side-more')), true);
  await p.press('Enter');
  await p.until(inside('[role=menu]'));
  await p.press('Tab');
  assert.equal(await p.until("!document.querySelector('[role=menu]') && document.activeElement.textContent"), await p.at("document.querySelector('[href=\"#/run/c4\"]').textContent"));
  // Renaming: Esc ends it, Enter saves; the list stays.
  await p.press('F2');
  await p.until(inside('.renaming'));
  await p.press('Escape');
  assert.equal(await p.until("!document.querySelector('.renaming') && document.activeElement.textContent"), '對話 4');
  await p.press('F2');
  await p.until(inside('.renaming'));
  await p.type('新名字');
  await p.press('Enter');
  assert.equal(await p.until("!document.querySelector('.renaming') && document.activeElement.textContent"), '新名字');
  // The delete question lies on top: it keeps Tab and Esc.
  await p.press('Tab', 'Enter');
  await p.until(inside('[role=menu]'));
  await p.press('ArrowDown', 'Enter');
  await p.until(inside('.modal.ask'));
  await p.press('Tab', 'Tab', 'Tab');
  assert.equal(await p.at(inside('.modal.ask')), true);
  await p.press('Escape');
  await p.until("!document.querySelector('.modal.ask')");
  assert.equal(await p.at("document.querySelectorAll('.sidebar.open .side-row').length"), 9);
  // Deleted for real: the list stays open, its filter too (eight are left), and Tab finds its way back in.
  await p.press('Enter');
  await p.until(inside('[role=menu]'));
  await p.press('ArrowDown', 'Enter');
  await p.until(inside('.modal.ask'));
  await p.press('Tab', 'Enter');
  await p.until("document.querySelectorAll('.sidebar.open .side-row').length === 8 && !!document.querySelector('.side-filter')");
  await p.press('Tab');
  assert.equal(await p.at(inside('.sidebar.open')), true);
  // The filter: Esc clears it, and with nothing in it closes the list (the focus goes back to ☰).
  await p.at("document.querySelector('.side-filter input').focus()");
  await p.type('對話 7');
  await p.until("document.querySelectorAll('.side-row').length === 1");
  await p.press('Escape');
  await p.until("!!document.querySelector('.sidebar.open') && document.querySelectorAll('.side-row').length === 8");
  await p.press('Escape');
  await p.until("!document.querySelector('.sidebar.open') && document.activeElement.classList.contains('menu-btn')");
  // The work panel, over the chat at the right: the same, and the chat list opened over it goes first.
  await p.click('[aria-label="工作面板"]');
  await p.until(inside('.work-panel'));
  await p.press('Tab', 'Tab', 'Shift+Tab');
  assert.equal(await p.at(inside('.work-panel')), true);
  await p.click('.menu-btn');
  await p.until(inside('.sidebar.open'));
  await p.press('Tab', 'Shift+Tab', 'Shift+Tab');
  assert.equal(await p.at(inside('.sidebar.open')), true);
  await p.press('Escape');
  await p.until("!document.querySelector('.sidebar.open')");
  assert.equal(await p.at("!!document.querySelector('.work-panel')"), true);
  await p.press('Escape');
  await p.until("!document.querySelector('.work-panel')");
});
