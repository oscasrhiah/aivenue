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

/**
 * The hub in the page (this function's text runs there). `window.saved`: every settings change asked for;
 * `window.calls`: every call; `window.refused`: the reason, for a method it refuses; `window.hold`: methods it only
 * gets to once `window.go()` is called.
 */
function standInHub(data) {
  let socket;
  window.hub = data;
  window.saved = [];
  window.calls = [];
  window.refused = {};
  window.hold = [];
  const held = [];
  window.go = () => held.splice(0).forEach((f) => f());

  window.push = (topic, d) => setTimeout(() => socket.onmessage({ data: JSON.stringify({ push: { topic, data: d } }) }));
  window.relist = () => window.push('workflows', lists());
  const lists = () => data.runs.map((r) => ({ id: r.id, threadId: r.config.threadId ?? r.id, title: r.config.title, status: r.status, waiting: r.waiting, resumesAt: r.resumesAt, createdAt: r.createdAt, updatedAt: r.updatedAt, cwd: r.config.cwd, ...r.summary }));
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
    'usage.get': ({ refresh }) => (refresh ? data.usageNow : data.usage),
    'providers.list': () => data.providers ?? [],
    'providers.models': () => [],
    // What the capabilities page reads besides.
    ...Object.fromEntries(['extensions.list', 'extensions.packSkills', 'capabilities.presets'].map((m) => [m, () => []])),
    'github.status': () => ({ git: { installed: false }, gh: { installed: false }, auth: { loggedIn: false }, gitCredential: false, checkedAt: 0 }),
    ...(data.caps && { 'capabilities.get': () => data.caps }),
    'providers.setSharedOnly': ({ id, on }) => {
      data.providers = data.providers.map((p) => (p.spec.id === id ? { ...p, sharedOnly: on || undefined } : p));
      window.push('providers', data.providers);
    },
    'presets.list': () => data.presets ?? [],
    'presets.save': ({ preset }) => {
      if (window.refuse) throw new Error(window.refuse);
      return (data.presets = [...(data.presets ?? []), preset]);
    },
    'presets.delete': ({ id }) => {
      if (window.refuse) throw new Error(window.refuse);
      return (data.presets = data.presets.filter((x) => x.id !== id));
    },
    'workflows.list': lists,
    // (One whose record cannot be read is only in the list.)
    'workflows.get': ({ id }) => data.runs.find((r) => r.id === id && !r.summary?.damaged),
    'workflows.cost': ({ id }) => data.costs[id],
    'workflows.preflight': ({ config }) => data.checks ?? (config.extraDirs ?? []).map((d) => ({ level: 'error', area: 'path', message: `找不到額外資料夾：${d}` })),
    'workflows.rename': ({ id, title }) => {
      data.runs.find((r) => r.id === id).config.title = title;
      window.push('workflows', lists());
    },
    'workflows.delete': ({ ids }) => {
      data.runs = data.runs.filter((r) => !ids.includes(r.id));
      for (const id of ids) window.push('deleted', { id });
      window.push('workflows', lists());
    },
    'attachments.upload': ({ name }) => ({ name, path: `/up/${name}`, size: 1 }),
    'processes.inspect': () => data.process,
    // The files as they are now (`files`: what is in each, by its full path), and what a message changed in one.
    'files.read': ({ path }) => {
      if (!(path in data.files)) throw new Error('這個檔案現在不在');
      return { text: data.files[path], truncated: false };
    },
    'changes.file': () => ({ diff: '@@ -1 +1 @@\n-before\n+agent\n', add: 1, del: 1 }),
    // A message starts the workflow the test has ready (`next`).
    'workflows.start': ({ config }) => {
      data.runs.push({ ...data.next, config });
      window.push('workflows', lists());
      return data.next.id;
    },
    'workflows.edit': ({ id, goal, config }) => {
      data.runs.find((r) => r.id === id).replacedBy = data.next.id;
      return methods['workflows.start']({ config: { ...config, goal, title: goal, replaces: id } });
    },
    // As the hub does it: a stage's fields are put into the ones it has, and the page hears of it a moment later.
    'workflows.updateConfig': ({ id, patch }) => {
      const { config } = data.runs.find((r) => r.id === id);
      for (const [k, v] of Object.entries(patch)) config[k] = ['plan', 'implement', 'subagents'].includes(k) ? { ...config[k], ...v } : (v ?? undefined);
      setTimeout(() => window.show(id), 250);
      return true;
    },
    'workflows.setMemoryMode': ({ id, mode }) => {
      data.runs.find((r) => r.id === id).config.memory = { mode };
      setTimeout(() => window.show(id), 250);
    },
  };
  /** The workflow as it is now, pushed to the page (`change`: what became of it meanwhile). */
  window.show = (id, change) => window.push('workflow', Object.assign(data.runs.find((r) => r.id === id), change));
  window.WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor() {
      socket = this;
      setTimeout(() => this.onopen());
    }
    send(text) {
      const { id, method, params } = JSON.parse(text);
      window.calls.push({ method, params });
      const run = () => {
        let answer;
        try {
          if (window.refused[method]) throw new Error(window.refused[method]);
          answer = { id, result: methods[method]?.(params) ?? null };
        } catch (e) {
          answer = { id, error: e.message };
        }
        setTimeout(() => this.onmessage({ data: JSON.stringify(answer) }));
      };
      if (window.hold.includes(method)) held.push(run);
      else run();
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
/** The page at `hash` in a window `width` wide, on a stand-in hub with `data`. `rows`: the conversations in the list. */
async function open(data, { width = 1300, hash = '#/new', rows = data.runs.length } = {}) {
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
        const key = k.replace(/^(Shift|Ctrl)\+/, '');
        for (const type of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', { type, key: key === 'Space' ? ' ' : key, code: key, windowsVirtualKeyCode: KEYS[key], modifiers: k === key ? 0 : k.startsWith('Ctrl') ? 2 : 8, ...(type === 'keyDown' ? { text: { Enter: '\r', Space: ' ' }[key] } : {}) });
      }
    },
    width: (width, height = 900) => cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }),
    type: (text) => cdp.send('Input.insertText', { text }),
    /** Text an input method still composes (type() then ends it). */
    compose: (text) => cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length }),
    /** `nth`: which click of a double click this is. */
    async click(selector, nth = 1) {
      // (Where it stands still: the list of chats slides in, for one.)
      const [x, y] = await p.until(`(async () => {
        const e = document.querySelector(${JSON.stringify(selector)});
        e?.scrollIntoView({ block: 'nearest' });
        const at = () => { const r = e?.getBoundingClientRect(); return r?.width && [r.x + r.width / 2, r.y + r.height / 2]; };
        const was = at();
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const is = at();
        return !!was && String(was) === String(is) && is;
      })()`);
      for (const type of ['mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: nth });
    },
  };
  await p.until(`document.querySelectorAll('.side-row').length === ${rows} && ${hash.startsWith('#/run/')} === !!document.querySelector('.topbar')`);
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

test('在等額度重置、排隊、等你回答或暫停的子 agent：分工圖、它的詳細內容、按鈕上的數字、工作面板、批次那一列和它的卡片說的一樣，不算執行中，也不轉圈', onPage, async () => {
  const at = new Date(NOW + 5 * DAY).setHours(9, 0, 0, 0);
  const agent = (id, o) => [id, { id, workflowId: 'a', provider: 'codex', depth: 0, status: 'running', task: id, startedAt: NOW - 60_000, lastEventAt: NOW, stats: { events: 1, tools: 1, commands: 1, filesChanged: [] }, ...o }];
  const run = (status, sub, o) => live('a', { status, stages: { plan: { status: 'skipped', rounds: [] }, implement: { status: 'running', rounds: [{ n: 1, authorAgentId: 'main' }] } }, agents: Object.fromEntries([agent('main', { role: 'executor', stage: 'implement', round: 1, status: status === 'paused' ? 'paused' : 'running' }), agent('sub', { role: 'subagent', parentId: 'main', depth: 1, title: '盤點', activity: '▶ npm test', ...sub })]), ...o });
  const question = { pending: { id: 'q', stage: 'implement', question: true, message: '？', allowText: true, options: [{ id: 'answer', label: '其他' }] } };
  const word = `等額度重置 ${new Date(at).getFullYear() === new Date().getFullYear() ? '' : `${new Date(at).getFullYear()}/`}${new Date(at).getMonth() + 1}/${new Date(at).getDate()} 09:00`;
  const text = (sel) => `(document.querySelector('${sel}')?.textContent ?? '').trim()`;
  const turns = (sel) => `!!document.querySelector('${sel} .spin')`;
  const panel = "[...document.querySelectorAll('.wp-row')].find((e) => e.textContent.includes('盤點'))";
  for (const [why, r, state, row = state] of [
    ['執行中', run('running', {}), '執行中', 'npm test'],
    ['等額度重置', run('running', { status: 'queued', resetsAt: at }), word],
    ['排隊', run('running', { status: 'queued' }), '排隊中'],
    ['等你回答', run('waiting_human', { status: 'paused' }, question), '已暫停', '等你回答'],
    ['暫停', run('paused', { status: 'paused' }), '已暫停'],
    ['暫停時在等額度重置', run('paused', { status: 'queued', resetsAt: at }), '已暫停'],
  ]) {
    const works = state === '執行中';
    const p = await open({ runs: [r] }, { hash: '#/run/a', width: 1440 });
    await p.until(`!!document.querySelector('.batch-row') && !!${panel}`);
    assert.equal(await p.at(turns('.batch-row')), works, `${why}: the row turns`);
    assert.equal(await p.at(text('.batch-head')), '子 agent 批次 · 進行中 1', why);
    assert.equal(await p.at(text('.batch-why')), row, why);
    assert.deepEqual(await p.at(`((e) => [e.querySelector('svg').getAttribute('aria-label'), !!e.querySelector('.spin')])(${panel})`), [state, works], `${why}: in the work panel`);
    assert.deepEqual(await p.at(`[${text('.am-open')}, !!document.querySelector('.am-open .am-dot'), document.querySelector('.am-open').title.split('\\n')[1]]`), [works ? '分工圖· 1' : '分工圖', works, `這則訊息派出的 agent：${works ? 1 : 0} 個執行中，共 1 個`], `${why}: the map's button`);
    await p.click('.am-open');
    await p.until("!!document.querySelector('[data-am-id=sub]')");
    const working = r.status === 'paused' ? 0 : works ? 2 : 1;
    assert.equal(await p.at("/，(\\d+) 個執行中/.exec(document.querySelector('.am-modal .dialog-body').textContent)?.[1] ?? '0'"), String(working), `${why}: the map's first line`);
    assert.deepEqual([await p.at(text('[data-am-id=sub] .state-word')), await p.at(turns('[data-am-id=sub]'))], [state, works], `${why}: on the map`);
    await p.click('[data-am-id=sub]');
    await p.until("!!document.querySelector('.am-facts')");
    assert.deepEqual([await p.at(text('.am-facts .state-word')), await p.at(turns('.am-modal')), await p.at("document.querySelector('.am-modal').textContent.includes('正在做')")], [state, works, works], `${why}: opened on the map`);
    await p.press('Escape', 'Escape');
    await p.at(`${panel}.click()`);
    await p.until("!!document.querySelector('.detail-window')");
    assert.deepEqual([await p.at(text('.detail-window .state-word')), await p.at("/現在/.test(document.querySelector('.detail-window').textContent)")], [state, works], `${why}: its window`);
  }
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

test('等額度重置的對話：標題列和清單的那一列寫等到幾點，不是警告色，☰ 不算它；標題照樣看得到；輸入框可以送訊息、可以暫停；卡片用鍵盤就能按「現在就試一次」', onPage, async () => {
  const at = new Date(NOW + 5 * DAY).setHours(9, 0, 0, 0);
  const word = `等額度重置 ${new Date(at).getFullYear() === new Date().getFullYear() ? '' : `${new Date(at).getFullYear()}/`}${new Date(at).getMonth() + 1}/${new Date(at).getDate()} 09:00`;
  const agent = { id: 'a', role: 'executor', provider: 'codex', depth: 0, status: 'failed', task: '', startedAt: NOW - 9000, endedAt: NOW - 1000, stats: { events: 0, tools: 0, commands: 0, filesChanged: [] }, resetsAt: at };
  const waits = chat('w', '把匯出改成 CSV', {
    run: {
      status: 'running', endedAt: undefined, createdAt: NOW - 3600000, resumesAt: at, agents: { a: agent }, timing: { waitingMs: 0, idleMs: 0, idleSince: NOW - 3600000 + 125000 },
      stages: { plan: { status: 'skipped', rounds: [] }, implement: { status: 'running', rounds: [{ n: 1, authorAgentId: 'a' }] } },
      pending: { id: 'd1', stage: 'implement', message: 'Codex · 實作 在等額度重置', allowText: false, auto: { at, optionId: 'retry' }, options: [{ id: 'retry', label: '現在就試一次' }, { id: 'abort', label: '停止工作流' }] },
    },
  });
  const data = () => ({ runs: structuredClone([waits, chat('x', '等你核准的那段', { run: { status: 'running', endedAt: undefined, waiting: 'approval' } })]) });
  let p = await open(data(), { hash: '#/run/w' });
  await p.until("!!document.querySelector('.decision.auto')");
  const color = (sel) => p.at(`getComputedStyle(document.querySelector('${sel}')).color`);
  assert.equal((await p.at("document.querySelector('.topbar .status').textContent")).trim(), word);
  assert.equal((await p.at("document.querySelector('[href=\"#/run/w\"] .side-state').textContent")).trim(), word);
  assert.match(await p.at("document.querySelector('[href=\"#/run/w\"]').title"), new RegExp(`^把匯出改成 CSV\n${word}\n`));
  assert.equal(await color('.topbar .status'), await color('[href="#/run/x"] + .side-more .more-btn'), 'grey, like the other quiet words');
  assert.notEqual(await color('[href="#/run/w"] .side-state'), await color('[href="#/run/x"] .side-state'));
  assert.ok(await p.at("(([t]) => t.scrollWidth <= t.clientWidth)(document.querySelectorAll('[href=\"#/run/w\"] .side-item-title'))"), 'its title keeps its room');
  // An hour ago it started, two minutes in it began to wait: the time stands still.
  assert.equal(await p.at("document.querySelector('.run-time').textContent"), '2 分 5 秒');
  // A message goes through; without one the button pauses.
  assert.equal(await p.at("document.querySelector('.composer .send').getAttribute('aria-label')"), '暫停');
  await p.click('.composer textarea');
  await p.type('也要更新 README');
  await p.press('Enter');
  const asked = (method) => p.until(`window.calls.find((c) => c.method === '${method}')?.params`);
  assert.deepEqual(await asked('workflows.say'), { id: 'w', text: '也要更新 README', attachments: [] });
  await p.at("document.querySelector('.decision.auto button').focus()");
  await p.press('Enter');
  assert.deepEqual(await asked('workflows.decide'), { id: 'w', decisionId: 'd1', optionId: 'retry', text: '' });
  // A side bar 290 px wide: nothing lies over anything else, and ☰ counts only the one that waits for the user.
  p = await open(data(), { width: 290, hash: '#/run/w' });
  await p.until("!!document.querySelector('.decision.auto')");
  assert.equal(await p.at("document.querySelector('.menu-badge').textContent"), '1');
  const [status, actions] = await p.at("['.topbar .status', '.topbar-actions'].map((s) => { const r = document.querySelector(s).getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom]; })");
  assert.ok(status[2] <= actions[0] || status[1] >= actions[3] || status[3] <= actions[1], JSON.stringify({ status, actions }));
  assert.ok(await p.at('document.documentElement.scrollWidth <= 290'));
});

test('中斷的對話寫出它在等誰的額度重置，接續後會怎樣：整個工作流在等的，還沒到就繼續等；只有子 agent 在等的，派它的 agent 會馬上開始；裁定者在等的，不等裁定', onPage, async () => {
  const at = new Date(NOW + 5 * DAY).setHours(9, 0, 0, 0);
  const main = { id: 'a', workflowId: 'i', role: 'executor', provider: 'codex', stage: 'implement', round: 1, depth: 0, status: 'cancelled', task: '', startedAt: NOW, endedAt: NOW, stats: { events: 0, tools: 0, commands: 0, filesChanged: [] } };
  const p = await open(
    {
      providers: [...PROVIDERS, provider('qwen', 'Qwen Code')],
      runs: [chat('i', '把匯出改成 CSV', { run: { status: 'interrupted', interruptedFrom: 'running', agents: { a: main, r: { ...main, id: 'r', role: 'adjudicator', provider: 'qwen' } }, stages: LIVE.stages, resets: { qwen: { at, agentId: 'r' }, codex: { at, agentId: 'a' }, claude: { at } } } })],
    },
    { hash: '#/run/i' },
  );
  const said = await p.until("[...document.querySelectorAll('.note.warn')].map((n) => n.textContent).find((x) => x.includes('已中斷'))");
  assert.match(said, /中斷時在等 Codex 的額度重置（[\d/]+ 09:00），接續後還沒到就繼續等。/);
  assert.match(said, /中斷時有子 agent 在等 Claude Code 的額度重置（[\d/]+ 09:00）；接續後，派它的 agent 會馬上開始。/);
  assert.match(said, /中斷時裁定者在等 Qwen Code 的額度重置（[\d/]+ 09:00）；接續後不等裁定，由作者繼續修改。/);
});

test('設定的用量頁剛讀到的額度，回到新對話就是同一個數字：輸入框下的額度提醒和供應商清單都是', onPage, async () => {
  const draft = { cwd: '/work/app', plan: { ...stage, enabled: false }, implement: stage, subagents: { enabled: false, allowed: [], maxDepth: 1, maxConcurrent: 2 }, assignment: { mode: 'manual' } };
  const none = { runs: 0, input: 0, output: 0, cached: 0, costUsd: 0, errors: 0 };
  const read = (used, checkedAt) => [{ providerId: 'codex', today: none, last7: none, daily: [], checkedAt, official: { updatedAt: checkedAt, windows: [{ minutes: 300, usedPercent: used, resetsAt: NOW + DAY }] } }];
  const p = await open({ runs: [], providers: PROVIDERS, settings: { locale: 'zh-TW', theme: 'light', accent: '#3156c6', draft }, usage: read(97, NOW), usageNow: read(4, NOW + 1) });
  const line = "document.querySelector('.quota-line')?.textContent.trim()";
  assert.match(await p.until(line), /剩 3%/);
  await p.at("location.hash = '#/settings/usage'");
  await p.until("document.querySelector('.ucard')?.textContent.includes('96%')");
  await p.at("location.hash = '#/new'");
  await p.until("!!document.querySelector('.home-prov-btn')");
  assert.equal(await p.at(`!!${line}`), false);
  await p.click('.home-prov-btn');
  assert.match(await p.until("[...document.querySelectorAll('.home-prov-list li')].map((l) => l.textContent).join()"), /Codex 已登入，5 小時剩 96%/);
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
  await p.until(`${open_} === 'false' && !document.querySelector('.dock .note.err')`);
  assert.equal(await go(p, 'b'), 'false');
  // VS Code keeps its own.
  p = await open({ ...data(), vscode: true, settings: { locale: 'zh-TW', theme: 'light', accent: '#3156c6', progressPanel: { app: false } } }, { hash: '#/run/a' });
  assert.equal(await p.at(open_), 'true');
  await p.click('.pp-head');
  await p.until('window.saved.length');
  assert.deepEqual(await p.at('window.saved'), [{ progressPanel: { vscode: false } }]);
});

/** What makes a conversation of chat() one whose workflow still works. */
const LIVE = { status: 'running', endedAt: undefined, stages: { plan: { status: 'skipped', rounds: [] }, implement: { status: 'running', rounds: [] } } };
/** What was asked of the hub with one method, `what` taken from each call's params (`c`). */
const asked = (method, what) => `JSON.stringify(window.calls.filter((c) => c.method === '${method}').map(({ params: c }) => ${what}))`;
const BOX = "document.querySelector('.composer textarea')";
const SEND = "document.querySelector('.composer .send').getAttribute('aria-label')";
const NOTE = "document.querySelector('.dock .note.err')?.textContent";
const NOTE_HOME = "document.querySelector('.home .note.err')?.textContent";

test('連按兩次 Enter，執行中的工作流只收到一次：還在送的時候輸入框照常能用，改寫過的和後來附的檔案照樣送得出去，離開再回來也不會重送；沒送成時文字留著，可以再送', onPage, async () => {
  const p = await open({ runs: [chat('a', 'a', { run: LIVE }), chat('b', 'b')] }, { hash: '#/run/a' });
  const said = asked('workflows.say', "[c.text, ...c.attachments.map((a) => a.name)].join(' + ')");
  await p.at("window.hold = ['workflows.say']");
  await p.click('.composer textarea');
  await p.type('先看 README');
  await p.press('Enter', 'Enter');
  assert.equal(await p.at(said), '["先看 README"]');
  // Attached since: it goes, without the text that is on its way. Written on: the whole of it goes, without that file.
  await p.at("(() => { const files = new DataTransfer(); files.items.add(new File(['x'], 'b.txt')); const i = document.querySelector('.composer input[type=file]'); i.files = files.files; i.dispatchEvent(new Event('change', { bubbles: true })); })()");
  await p.until("document.querySelector('.composer .att-size')?.textContent === '1 KB'");
  await p.press('Enter', 'Enter');
  await p.type('，再看 docs');
  await p.press('Enter', 'Enter');
  assert.equal(await p.at(said), '["先看 README"," + b.txt","先看 README，再看 docs"]');
  // Another page looked at meanwhile: what is on its way still shows, and is still not sent again.
  await p.at("location.hash = '#/run/b'");
  await p.until("document.querySelector('.title-text')?.textContent === 'b'");
  await p.at("location.hash = '#/run/a'");
  assert.equal(await p.until(`document.querySelector('.title-text')?.textContent === 'a' && ${BOX}.value`), '先看 README，再看 docs');
  await p.at(`${BOX}.focus()`);
  await p.press('Enter');
  assert.equal(await p.at(`JSON.parse(${said}).length`), 3);
  await p.at('window.go()');
  await p.until(`${BOX}.value === '' && !document.querySelector('.composer .att')`);
  // Refused: the text stays, with the reason, and can be sent again.
  await p.at("window.hold = []; window.refused['workflows.say'] = 'too late'");
  await p.type('還有一件事');
  await p.press('Enter');
  assert.equal(await p.until(NOTE), 'too late');
  await p.at("window.refused = {}");
  await p.press('Enter');
  await p.until(`${BOX}.value === ''`);
  assert.deepEqual(JSON.parse(await p.at(said)).slice(3), ['還有一件事', '還有一件事']);
});

test('暫停後帶著一句話繼續也只送一次；同一顆按鈕按下去就換成別的動作，連按兩下的第二下不會按到新的那個', onPage, async () => {
  const p = await open({ runs: [chat('a', 'a', { run: { ...LIVE, status: 'paused' } })] }, { hash: '#/run/a' });
  const notes = asked('workflows.resume', 'c.note');
  await p.at("window.hold = ['workflows.resume']");
  await p.click('.composer textarea');
  await p.type('改用表格');
  await p.press('Enter', 'Enter');
  await p.click('.send');
  assert.equal(await p.at(notes), '["改用表格"]');
  await p.at('window.go()');
  await p.until(`${BOX}.value === ''`);
  // It goes on, and the page has not heard of it yet: pressed again, no second call (which the hub would refuse).
  await p.click('.send');
  assert.equal(await p.at(`${notes} + (${NOTE} ?? '')`), '["改用表格"]');
  await p.at("window.show('a', { status: 'running' })");
  await p.until(`${SEND} === '暫停'`);
  await p.click('.send', 2);
  await p.click('.composer textarea');
  await p.type('快一點');
  await p.click('.send');
  await p.until(`${SEND} === '暫停'`);
  await p.click('.send', 2);
  // By keyboard on the button: the cursor goes back into the box, and a second Enter there has nothing to send.
  await p.click('.composer textarea');
  await p.type('再快一點');
  await p.at("document.querySelector('.send').focus()");
  await p.press('Enter');
  await p.until(`${BOX}.value === ''`);
  await p.press('Enter');
  assert.equal(await p.at(`document.activeElement === ${BOX}`), true);
  assert.equal(await p.at(asked('workflows.say', 'c.text')), '["快一點","再快一點"]');
  assert.equal(await p.at(asked('workflows.pause', 'c.id')), '[]');
  await p.click('.send');
  assert.equal(await p.until(asked('workflows.pause', 'c.id')), '["a"]', 'pressed once, it pauses');
});

const provider = (id, name, spec) => ({ spec: { id, name, ...spec }, installed: true, auth: { state: 'logged_in' } });
const PROVIDERS = [provider('claude', 'Claude Code'), provider('codex', 'Codex', { approvals: { type: 'fallback', zh: 'Codex 無法逐項詢問', en: '' } })];
/** The folded sections: name, value (as read out), and + when open. */
const ROWS = "[...document.querySelectorAll('.wf-modal .sect-toggle')].map((b) => (b.getAttribute('aria-expanded') === 'true' ? '+' : '') + b.querySelector('span').textContent + '：' + b.querySelector('.sect-value').textContent)";
const row = (name) => `[...document.querySelectorAll('.wf-modal .sect-fold')].find((s) => s.querySelector('.sect-toggle span').textContent === '${name}')`;

test('計畫寫到一半選了不寫計畫的流程：還在寫的那一列留在進度面板，寫完後是完成；沒有開始過的審查計畫不列；沒有跑過的計畫也不列', onPage, async () => {
  const planner = { id: 'p1', workflowId: 'a', role: 'planner', provider: 'codex', stage: 'plan', round: 1, depth: 0, status: 'running', task: '', startedAt: NOW, stats: { events: 0, tools: 0, commands: 0, filesChanged: [] } };
  const run = chat('a', 'a', { run: { ...LIVE, agents: { p1: planner }, stages: { plan: { status: 'running', rounds: [{ n: 1, authorAgentId: 'p1' }] }, implement: { status: 'pending', rounds: [] } } } });
  Object.assign(run.config, { plan: { ...stage, enabled: false, reviewer: { provider: 'claude' } }, implement: { ...stage, reviewer: { provider: 'claude' } }, flow: 'standard' });
  const p = await open({ runs: [run], providers: PROVIDERS }, { hash: '#/run/a' });
  const rows = "[...document.querySelectorAll('.pp-item')].map((e) => e.classList[1] + ' ' + e.querySelector('.pp-label').textContent).join()";
  assert.equal(await p.until(rows), 'active 撰寫計畫,pending 實作,pending 審查程式碼');
  await p.at("window.show('a', { agents: { p1: { ...window.hub.runs[0].agents.p1, status: 'completed' } }, stages: { plan: { status: 'approved', rounds: [{ n: 1, authorAgentId: 'p1', submission: { summary: 'x' } }] }, implement: { status: 'running', rounds: [] } } })");
  await p.until(`${rows} === 'done 撰寫計畫,pending 實作,pending 審查程式碼'`);
  // Its review was at work when the flow was changed: that row stays too.
  await p.at("window.show('a', { agents: { r1: { ...window.hub.runs[0].agents.p1, id: 'r1', role: 'plan_reviewer', status: 'running' } }, stages: { plan: { status: 'running', rounds: [{ n: 1, authorAgentId: 'p1', submission: { summary: 'x' } }] }, implement: { status: 'pending', rounds: [] } } })");
  await p.until(`${rows} === 'done 撰寫計畫,active 審查計畫,pending 實作,pending 審查程式碼'`);
  await p.at("window.show('a', { agents: {}, stages: { plan: { status: 'pending', rounds: [] }, implement: { status: 'running', rounds: [] } } })");
  await p.until(`${rows} === 'pending 實作,pending 審查程式碼'`);
});

test('目標驗收途中選「標準」：驗收者工作時那一列留在進度面板，通過後是完成；沒通過又不再驗收的是略過；沒有開始過的不列', onPage, async () => {
  const agent = (id, role, o) => ({ id, workflowId: 'a', role, provider: 'codex', stage: 'implement', round: 1, depth: 0, status: 'completed', task: '', startedAt: NOW, stats: { events: 0, tools: 0, commands: 0, filesChanged: [] }, ...o });
  const agents = { e1: agent('e1', 'executor'), v1: agent('v1', 'verifier', { stage: 'verify', status: 'running' }) };
  const verify = (status, o) => ({ key: 'verify', roundLimit: 999, status, rounds: [{ n: 1, reviewerAgentId: 'v1', ...o }] });
  const run = chat('a', 'a', { run: { ...LIVE, agents, stages: { plan: { status: 'skipped', rounds: [] }, implement: { status: 'approved', rounds: [{ n: 1, authorAgentId: 'e1', submission: { summary: 'x' } }] }, verify: verify('running') } } });
  Object.assign(run.config, { flow: 'standard', verify: { enabled: false, by: 'independent', verifier: role } });
  const p = await open({ runs: [run], providers: PROVIDERS }, { hash: '#/run/a' });
  const panel = "[...document.querySelectorAll('.pp-item')].map((e) => e.classList[1] + ' ' + e.innerText.replace(/\\s+/g, ' ').trim()).join() + '｜' + (/\\d+\\/\\d+.*/.exec(document.querySelector('.pp-head').textContent)?.[0] ?? '')";
  assert.equal(await p.until(panel), 'done 實作 Codex,active 目標驗收 獨立驗收｜1/2');
  const metrics = (met) => ({ verification: { outcome: met ? 'met' : 'not_met', summary: 'x', metrics: [{ id: 'M1', value: '1', met, evidence: 'x' }], issues: [] } });
  await p.at(`window.show('a', { agents: { ...window.hub.runs[0].agents, v1: { ...window.hub.runs[0].agents.v1, status: 'completed' } }, stages: { ...window.hub.runs[0].stages, verify: ${JSON.stringify(verify('approved', metrics(true)))} } })`);
  await p.until(`/^done 實作 Codex,done 目標驗收 獨立驗收.*｜2\\/2/.test(${panel})`);
  await p.at(`window.show('a', { stages: { ...window.hub.runs[0].stages, verify: ${JSON.stringify(verify('running', metrics(false)))} } })`);
  await p.until(`/^done 實作 Codex,skipped 目標驗收 獨立驗收.*｜1\\/2 · 略過 1/.test(${panel})`);
  await p.at("window.show('a', { stages: { ...window.hub.runs[0].stages, verify: { key: 'verify', roundLimit: 999, status: 'pending', rounds: [] } } })");
  await p.until(`${panel} === 'done 實作 Codex｜1/1'`);
});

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

test('「預檢與試跑」那一列只說現在的設定：改了設定就回到「送出時自動檢查」，檢查途中改的也不算；沒有改的，結果留著', onPage, async () => {
  const draft = { cwd: '/work/app', plan: stage, implement: stage, subagents: { enabled: false, allowed: [], maxDepth: 1, maxConcurrent: 2 }, assignment: { mode: 'manual' } };
  const p = await open({ runs: [], providers: PROVIDERS, settings: { locale: 'zh-TW', theme: 'light', accent: '#3156c6', draft } });
  await p.click('.composer .wf-folder');
  await p.until(`!!${row('預檢與試跑')}`);
  await p.at(`${row('預檢與試跑')}.querySelector('.sect-toggle').click()`);
  const value = `${row('預檢與試跑')}.querySelector('.sect-value').textContent`;
  const check = () => p.at(`[...${row('預檢與試跑')}.querySelectorAll('.btn')].find((b) => b.textContent === '立即預檢').click()`);
  const level = (name) => p.at(`[...document.querySelectorAll('.wf-modal .perm-radio [role=radio]')].find((b) => b.textContent.trim() === '${name}').click()`);
  await p.at(`${row('權限與安全')}.querySelector('.sect-toggle').click()`);
  await check();
  await p.until(`${value} === '沒有問題'`);
  await level('自動編輯');
  await p.until(`${value} === '送出時自動檢查'`);
  await p.at("window.hold = ['workflows.preflight']");
  await check();
  await p.until(`${value} === '檢查中…'`);
  await level('手動核准');
  await p.at('window.go(); window.hold = []');
  await p.until(`${value} === '送出時自動檢查'`);
  await check();
  await p.until(`${value} === '沒有問題'`);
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

test('供應商頁：用鍵盤指定程式後，焦點留在這一家裡（「改回自動尋找」），改回自動尋找後也是；沒有成功時留在原本的按鈕', onPage, async () => {
  const lost = { ...provider('codex', 'Codex', { command: 'codex' }), installed: false, auth: { state: 'unknown' }, authMode: 'subscription' };
  const p = await open({ runs: [], providers: [lost] }, { hash: '#/settings/providers' });
  const now = (change) => p.at(`window.push('providers', window.hub.providers = [{ ...window.hub.providers[0], ...${change}, spec: { ...window.hub.providers[0].spec, ...${change}.spec } }])`);
  await p.click('.prow-toggle');
  const button = (name) => `[...document.querySelectorAll('.prow-body .btn')].find((b) => b.textContent.trim() === '${name}')`;
  await p.until(`!!${button('指定程式…')}`);
  await p.at(`${button('指定程式…')}.focus(); window.refused['providers.setProgram'] = '這個檔案不能執行'`);
  await p.press('Enter');
  await p.until("/不能執行/.test(document.querySelector('.prow-body .note.err')?.textContent)");
  assert.equal(await p.at(`document.activeElement === ${button('指定程式…')}`), true);
  await p.at('window.refused = {}');
  await p.press('Enter');
  await now("{ installed: true, resolvedPath: '/opt/codex', spec: { program: '/opt/codex' } }");
  await p.until(`document.activeElement === (${button('改回自動尋找')} ?? 0)`);
  await p.press('Enter');
  await now("{ installed: true, resolvedPath: '/usr/bin/codex', spec: { program: undefined } }");
  await p.until("document.activeElement === document.querySelector('.prow-toggle')");
});

test('英文介面：側欄的收合沒有存成時，那句說明也是英文；停止 agent 失敗時說出原因（VS Code 不顯示瀏覽器自己的對話框）', async () => {
  const agent = { id: 'a1', role: 'executor', provider: 'codex', status: 'running', depth: 0, stage: 'implement', round: 1, task: '', startedAt: NOW - 60000, stats: { events: 0, tools: 0, commands: 0, filesChanged: [] } };
  const run = chat('r1', 'My chat', { run: { status: 'running', endedAt: undefined, agents: { a1: agent }, stages: { plan: { status: 'skipped', rounds: [] }, implement: { status: 'running', rounds: [{ n: 1, authorAgentId: 'a1' }] } } } });
  const p = await open({ runs: [run], settings: { locale: 'en', theme: 'light', accent: '#3156c6' } }, { hash: '#/run/r1' });
  await p.at("window.refuse = 'disk full'");
  await p.click('.side-top .icon-btn, .side-hide');
  assert.equal(await p.until("document.querySelector('.side-note')?.textContent"), 'The sidebar change was not saved and was undone: disk full');
  await p.at("window.refused['agents.stop'] = 'not now'");
  await p.click('[aria-label="Stop this agent"]');
  assert.match(await p.until("document.querySelector('[role=alertdialog]')?.innerText"), /^not now\s+OK$/);
});

test('能力頁：另一邊存了別的角色的指示時，正在寫的那段留著；共用伺服器的金鑰只在另一邊時說出來，編輯視窗也不寫「已加密保存」，沒有輸入就存檔也不會把那一列拿掉', async () => {
  const server = { id: 'docs', enabled: true, transport: 'http', url: 'https://example.com/mcp', headers: { Authorization: { secret: true }, 'X-Team': 'web' } };
  const caps = (instructions, missingKeys = {}) => ({ config: { mcpServers: [server], instructions, skills: {} }, skills: [], projectSkills: [], missingKeys });
  const p = await open({ runs: [], caps: caps({ planner: '先看測試' }, { docs: ['Authorization'] }) }, { hash: '#/settings/capabilities' });
  const box = "document.querySelector('.cap textarea')";
  const asked = (what) => `window.calls.find((c) => c.method === 'capabilities.${what}')?.params`;
  const press = (within, text) => p.until(`(() => { const b = [...document.querySelectorAll(${JSON.stringify(within)})].find((e) => e.textContent.trim().startsWith(${JSON.stringify(text)})); b?.click(); return !!b; })()`);
  await p.until(`document.querySelectorAll('.tabs-mini .has').length === 1 && !!${box}`);
  await p.at(`${box}.focus()`);
  await p.type('註解用中文');
  // VS Code saved the reviewer's and changed the planner's: those are taken over, what is being written stays.
  await p.at(`window.push('capabilities', ${JSON.stringify(caps({ planner: '先看規格', code_reviewer: '要有測試' }, { docs: ['Authorization'] }))})`);
  await p.until("document.querySelectorAll('.tabs-mini .has').length === 3");
  assert.equal(await p.at(`${box}.value`), '註解用中文');
  await press('[role=radio]', '撰寫計畫');
  assert.equal(await p.until(`${box}.value`), '先看規格');
  await press('.cap button', '儲存');
  assert.deepEqual(await p.until(asked('setInstructions')), { instructions: { all: '註解用中文' } });

  assert.match(await p.until("document.querySelector('.crow .note.warn')?.innerText"), /^這一邊還沒有它的金鑰（Authorization）.*請按「編輯」再輸入一次/s);
  await press('.crow button', '編輯');
  assert.deepEqual(await p.until("[...document.querySelectorAll('.kvrow input.grow')].map((i) => i.placeholder)"), ['這一邊還沒有，請輸入', '值']);
  await press('dialog button, [role=dialog] button', '儲存');
  const saved = await p.until(asked('saveServer'));
  assert.deepEqual([saved.server.headers, saved.secrets], [server.headers, {}]);
});

test('成本分解：角色表有「模型呼叫」，不完整的寫「至少」、沒回報的寫「未知」；另外兩列寫出工具說明和 CLI 自帶的內容，都標明是估算；以前的紀錄看起來和原本一樣；窄視窗的文字不會被切掉，表也不用左右捲', onPage, async () => {
  const seen = { uncachedInput: 100800, cachedInput: 519100, output: 12600, reasoning: 2700, events: 1, costUsd: 0 };
  const line = (role, calls) => ({ key: role, role, agents: 1, agentMs: 1000, observed: seen, promptTokens: 500, turns: 1, ...(calls ? { calls } : {}) });
  const blocks = [...Array(14)].map((_, i) => ({ key: i ? `shared.x${i}` : 'shared.separators', chars: 400, tokens: 100, turns: 2 }));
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
  assert.deepEqual([now.rows.length, ...now.rows.slice(0, 3)], [14, 'CLI 自帶的內容：約 6.9k tokens，佔 70%，2 次，另 1 次未知', 'Aivenue 的工具說明：最多 1.5k tokens，佔 15%，3 次', '共用：分隔：100 tokens，佔 1%，2 次']);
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
  assert.deepEqual([before.head, before.calls, before.rows.length, before.rows[0]], [['角色', '次數', '耗時'], [], 12, '共用：分隔：100 tokens，佔 7%，2 次']);
  assert.equal(before.note, 'Aivenue 組裝的估算');
  // The one column more fits a narrow window too, in the longer language. (A font of the same widths on every system.)
  p = await open({ ...data, settings: { locale: 'en', theme: 'light', accent: '#3156c6' } }, { width: 1000, hash: '#/run/now' });
  await p.at("document.head.insertAdjacentHTML('beforeend', '<style>* { font-family: Arial, Liberation Sans, sans-serif !important }</style>')");
  await p.at("document.querySelector('.topbar [aria-haspopup=menu]').click()");
  await p.until("[...document.querySelectorAll('[role=menuitem]')].some((b) => b.textContent.startsWith('Cost breakdown') && (b.click(), true))");
  await p.until("!!document.querySelector('.cost-blocks li')");
  assert.deepEqual(await p.at("[document.querySelectorAll('.cost-table th')[2].textContent, document.querySelector('.cost-table-wrap').scrollWidth - document.querySelector('.cost-table-wrap').clientWidth]"), ['Model calls', 0]);
});

test('核准沒有生效時，原因留在卡片那裡，卡片收掉後也看得到是哪一個，自己關掉才消失；一張卡片只回覆一次，連按兩下不會變成錯誤', onPage, async () => {
  const agent = { id: 'x1', role: 'executor', provider: 'codex', stage: 'implement', round: 1, depth: 0, status: 'running', task: '', startedAt: NOW, stats: { events: 0, tools: 0, commands: 0, filesChanged: [] } };
  const card = (id, summary) => ({ id, agentId: 'x1', provider: 'codex', tool: '對外動作', always: '推送', summary, ts: NOW });
  const live = (id, ...approvals) => chat(id, id, { run: { ...LIVE, agents: { x1: agent }, approvals } });
  const p = await open({ runs: [live('a', card('k1', '推送：origin main'), card('k2', '留言：#12'))] }, { hash: '#/run/a' });
  const decided = asked('workflows.approve', "c.approvalId + ' ' + c.decision");
  const button = (n, i) => `.approval:nth-child(${n}) .row .btn:nth-child(${i})`;
  await p.until("document.querySelectorAll('.approval').length === 2");
  // Accepted; the card goes a moment later. Pressed twice, it is still one decision.
  await p.click(button(2, 1));
  await p.click(button(2, 1), 2);
  await new Promise((r) => setTimeout(r, 100));
  await p.click(button(2, 3));
  assert.equal(await p.at(decided), '["k2 allow"]');
  assert.equal(await p.at("document.querySelector('.approvals .note.err')"), null);
  // Answered in another window: the reason stands at the card, and stays once the card is gone.
  await p.at("window.refused['workflows.approve'] = '這個核准請求已經失效'");
  await p.at(`document.querySelector('${button(1, 2)}').focus()`);
  await p.press('Enter');
  assert.match(await p.until("document.querySelector('.approval:nth-child(1) .note.err')?.textContent"), /沒有生效：這個核准請求已經失效/);
  assert.deepEqual(await p.at(`((b) => [b.ariaDisabled, document.activeElement === b])(document.querySelector('${button(1, 2)}'))`), [null, true], 'it can be tried again, and has the focus');
  await p.at("window.show('a', { approvals: [] })");
  assert.match(await p.until("!document.querySelector('.approval') && document.querySelector('.approvals .note.err')?.textContent"), /推送：origin main[\s\S]*這個核准請求已經失效/);
  await p.click('.approvals .note.err button');
  await p.until("!document.querySelector('.approvals')");
});

test('決定卡連按兩下只送出一次，不會變成「這個決定已經失效」；沒有生效時寫出原因，可以再按，用鍵盤按的焦點還在那顆按鈕上；問題卡也一樣', onPage, async () => {
  const options = [{ id: 'more', label: '再審一輪' }, { id: 'switch:claude', label: '改用 Claude Code' }, { id: 'raise', label: '調整上限', input: { min: 1, max: 100, value: 95 } }, { id: 'abort', label: '停止工作流' }];
  const waits = (id, pending) => chat(id, id, { run: { ...LIVE, status: 'waiting_human', pending: { id: 'd1', stage: 'implement', message: '怎麼辦？', allowText: true, ...pending } } });
  const p = await open({ runs: [waits('a', { options }), waits('q', { question: true, options: [{ id: 'answer:0', label: '要' }, { id: 'abort', label: '停止工作流' }] })], providers: PROVIDERS }, { hash: '#/run/a' });
  const decided = asked('workflows.decide', 'c.optionId');
  const off = "[...document.querySelectorAll('.decision .btn')].map((b) => (b.disabled || b.ariaDisabled ? 1 : 0)).join('')";
  const press = (label) => `[...document.querySelectorAll('.decision .btn')].find((b) => b.textContent.startsWith('${label}')).click()`;
  await p.until("!!document.querySelector('.decision')");
  /** Pressed by keyboard and refused: where the focus is meanwhile, and then. */
  const refused = async (button) => {
    await p.at(`window.refused['workflows.decide'] = '連線中斷'; window.hold = ['workflows.decide']; ${button}.focus()`);
    await p.press('Enter');
    const on = `document.activeElement === ${button}`;
    const meanwhile = [await p.until(`${off}.includes('1') && ${off}`), await p.at(on)];
    await p.at('window.hold = []; window.go()');
    assert.equal(await p.until("document.querySelector('.decision .note.err')?.textContent"), '連線中斷');
    return [...meanwhile, await p.at(off), await p.at(on)];
  };
  assert.deepEqual(await refused("document.querySelector('.decision .btn')"), ['1111', true, '0000', true], 'it can be tried again');
  await p.at("location.hash = '#/run/q'");
  await p.until("((r) => r && (r.checked || void r.click()))(document.querySelector('.decision input[type=radio]'))");
  for (const n of [0, 1]) assert.deepEqual(await refused(`document.querySelectorAll('.decision .btn')[${n}]`), ['11', true, '00', true], 'a question');
  await p.at("location.hash = '#/run/a'; window.calls = []; window.refused = {}");
  await p.until(`${off} === '0000'`);
  await p.click('.decision .btn');
  await p.click('.decision .btn', 2);
  for (const label of ['改用', '停止工作流']) await p.at(press(label));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(await p.at(decided), '["more"]');
  assert.equal(await p.at(off), '1111');
  assert.equal(await p.at("document.querySelector('.decision .note.err')"), null);
});

test('工作面板的開合沒存成時的紅字：下一次存成了就消失，也可以自己關掉；別的事出的錯不會跟著消失', onPage, async () => {
  const p = await open({ runs: [chat('a', 'a', { run: LIVE })] }, { hash: '#/run/a' });
  const button = '.topbar [aria-label="工作面板"]';
  const shown = "!!document.querySelector('.work-panel')";
  await p.at("window.refuse = 'settings.json is locked'");
  await p.click(button);
  assert.equal(await p.until(NOTE), '工作面板的開合沒有存下來：settings.json is locked');
  assert.equal(await p.at(shown), false);
  await p.at("window.refuse = ''");
  await p.click(button);
  await p.until(`${shown} && !${NOTE}`);
  await p.at("window.refuse = 'settings.json is locked'");
  await p.click(button);
  await p.until(NOTE);
  await p.click('.dock .note.err button');
  await p.until(`!${NOTE}`);
  // Something else went wrong: a choice that is saved says nothing about that.
  await p.at("window.refuse = ''; window.refused['workflows.pause'] = 'cannot pause now'");
  await p.click('.send');
  assert.equal(await p.until(NOTE), 'cannot pause now');
  await p.click(button);
  await p.until(`!${shown}`);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(await p.at(NOTE), 'cannot pause now');
});

test('送出後先去別的頁面，開始後留在那裡，不會被帶到新的對話；設定頁的「返回對話」則到剛送出的那一則；還沒開始就回來的，照樣接著顯示；編輯後重新送出也一樣', onPage, async () => {
  const over = chat('b', 'b', { run: { config: { ...chat('b', 'b').config, threadId: 'b' } } });
  const p = await open({ runs: [over, chat('c', 'c')], providers: PROVIDERS, next: chat('n1', 'n1', { run: LIVE }) }, { hash: '#/new' });
  const started = async (id) => {
    await p.at('window.go()');
    await p.until(`window.hub.runs.some((r) => r.id === '${id}')`);
    await new Promise((r) => setTimeout(r, 200));
    return p.at('location.hash');
  };
  const send = async (text, id, thread) => {
    await p.at(`window.hub.next = { ...window.hub.next, id: '${id}' }; window.hold = ['workflows.start', 'workflows.edit']`);
    await p.click('.composer textarea');
    await p.type(text);
    await p.press('Enter');
    await p.until(`window.calls.filter((c) => c.method === 'workflows.start' && c.params.config.userText === '${text}').length === 1`);
  };
  const go = async (hash, shown) => {
    await p.at(`location.hash = '${hash}'`);
    await p.until(shown);
  };
  const title = (s) => `document.querySelector('.title-text')?.textContent === '${s}'`;
  const back = "document.querySelector('.settings-back')?.getAttribute('href')";
  await send('新的任務', 'n1');
  await go('#/run/c', title('c'));
  assert.equal(await started('n1'), '#/run/c');
  await go('#/new', `!!${BOX}`);
  assert.equal(await p.at(`${BOX}.value`), '', 'sent');
  // A follow-up; its answer comes while the settings are open: the way back is not the page from before it.
  await go('#/run/b', title('b'));
  await send('接著做', 'n2');
  await go('#/settings/general', back);
  assert.equal(await p.at(back), '#/run/b');
  assert.equal(await started('n2'), '#/settings/general');
  assert.equal(await p.until(`${back} !== '#/run/b' && ${back}`), '#/run/n2');
  // Away and back again before it started: it goes on as if one had stayed.
  await go('#/run/b', title('b'));
  await send('再接著做', 'n3');
  await go('#/run/c', title('c'));
  await go('#/run/b', title('b'));
  assert.equal(await started('n3'), '#/run/n3');
  // The app's first page has no address of its own; the new chat one comes back to has.
  await p.at("history.replaceState(null, '', location.pathname); dispatchEvent(new HashChangeEvent('hashchange'))");
  await p.until(`!!${BOX} && !document.querySelector('.topbar')`);
  await send('第一則', 'n5');
  await go('#/settings/general', back);
  await go('#/new', `!!${BOX}`);
  assert.equal(await started('n5'), '#/run/n5');
  // Edited and sent again: stopping the one at work can take a while.
  await go('#/run/c', title('c'));
  await p.at("window.hub.next = { ...window.hub.next, id: 'n4' }");
  await p.at("[...document.querySelectorAll('.user-actions button')].find((b) => b.textContent.trim() === '重新送出').click()");
  await go('#/run/b', title('b'));
  assert.equal(await started('n4'), '#/run/b');
});

test('改到一半的已送出訊息，看完別的頁面回來還在；取消或送出後才清掉，送不出去時留著；還在重新送出時回來，不能再送一次；別的視窗已經重新送出的，不能再送', onPage, async () => {
  const p = await open({ runs: [chat('a', '第一版'), chat('b', 'b')], providers: PROVIDERS, next: chat('a2', '第二版') }, { hash: '#/run/a' });
  const edit = "document.querySelector('.user-edit-box textarea')";
  const start = async () => {
    await p.at("[...document.querySelectorAll('.user-actions button')].find((b) => b.textContent.trim() === '編輯').click()");
    await p.until(`${edit} && document.activeElement === ${edit}`);
    await p.at(`${edit}.setSelectionRange(99, 99)`);
  };
  const away = async () => {
    await p.at("location.hash = '#/run/b'");
    await p.until("document.querySelector('.title-text')?.textContent === 'b'");
    await p.at("location.hash = '#/run/a'");
    await p.until("document.querySelector('.title-text')?.textContent === '第一版'");
  };
  const buttons = "[...document.querySelectorAll('.user-edit-box button')].map((b) => b.textContent + (b.disabled ? '-' : ''))";
  await p.at("[...document.querySelectorAll('.user-actions button')].find((b) => b.textContent.trim() === '編輯').click()");
  await p.until(`${edit} && document.activeElement === ${edit}`);
  assert.equal(await p.at(`${edit}.selectionStart`), 3, 'the cursor stands at the end');
  await p.type('，加上表格');
  await away();
  assert.equal(await p.at(`${edit}?.value`), '第一版，加上表格');
  assert.equal(await p.at(`document.activeElement === ${edit}`), false, 'coming back does not take the focus');
  await p.at("document.querySelector('.user-edit-box .btn').click()");
  await away();
  assert.equal(await p.at(edit), null, 'cancelled');
  // Refused: kept, with the reason; then on its way while another page is looked at.
  await start();
  // (As it was: nothing to send again.)
  await p.press('Ctrl+Enter');
  await p.type('，加上圖');
  await p.at("window.refused['workflows.edit'] = 'no such folder'");
  await p.click('.user-edit-box .btn.primary');
  assert.equal(await p.until("document.querySelector('.user-edit-box .note.err')?.textContent"), 'no such folder');
  await p.at("window.refused = {}; window.hold = ['workflows.edit']");
  await p.at(`${edit}.focus()`);
  await p.press('Ctrl+Enter', 'Ctrl+Enter');
  await away();
  assert.deepEqual(await p.at(buttons), ['取消-', '處理中…-']);
  await p.at('window.go()');
  await p.until("location.hash === '#/run/a2' && document.querySelector('.title-text')?.textContent === '第一版，加上圖'");
  assert.equal(await p.at(asked('workflows.edit', 'c.goal')), '["第一版，加上圖","第一版，加上圖"]');
  await p.at("location.hash = '#/run/a'");
  await p.until("document.querySelector('.title-text')?.textContent === '第一版'");
  assert.equal(await p.at(edit), null, 'sent');
  // Sent again in another window while it is written here.
  await p.at("location.hash = '#/run/b'");
  await p.until("document.querySelector('.title-text')?.textContent === 'b'");
  await start();
  await p.type('！');
  assert.deepEqual(await p.at(buttons), ['取消', '重新送出']);
  await p.at("window.show('b', { replacedBy: 'x' })");
  await p.until(`${buttons}[1] === '重新送出-'`);
  await p.press('Ctrl+Enter');
  assert.equal(await p.at(`JSON.parse(${asked('workflows.edit', 'c.id')}).includes('b')`), false);
  assert.equal(await p.at(`${edit}.value`), 'b！');
});

test('同一段對話裡較早的訊息，隔離副本還沒處理的也有看差異、套用、保留、捨棄，處理完寫出結果；開著較早的訊息時寫出後面還有幾則，並可以前往', onPage, async () => {
  const of = (id, daysAgo, run) => chat(id, id, { daysAgo, run: { ...run, config: { ...chat(id, id).config, threadId: 'a1' } } });
  const copy = { state: 'active', branch: 'aivenue/a1', path: '/copy', cwd: '/copy', origCwd: '/work/app', repo: '/work/app', baseCommit: 'c' };
  const p = await open({ runs: [of('a1', 3, { worktree: copy }), of('old', 2, { replacedBy: 'a2', summary: { replacedBy: 'a2' } }), of('a2', 1), of('a3', 0)], providers: PROVIDERS }, { hash: '#/run/a3', rows: 1 });
  const buttons = "[...document.querySelectorAll('.earlier-msg .decision .btn')].map((b) => b.textContent).join('|')";
  assert.equal(await p.until(buttons), '套用到我的專案|看差異|保留為 git 分支|捨棄');
  assert.equal(await p.at("document.querySelectorAll('.decision').length"), 1, 'the other messages have no copy');
  await p.click('.earlier-msg .decision .btn');
  assert.equal(await p.until(asked('workflows.worktree', 'c').replace(/^/, "window.calls.some((c) => c.method === 'workflows.worktree') && ")), '[{"id":"a1","action":"apply"}]');
  await p.at(`window.show('a1', { worktree: ${JSON.stringify({ ...copy, state: 'applied', note: '變更已套用到你的專案' })} })`);
  await p.until("!document.querySelector('.decision') && document.querySelector('.earlier-msg .note')?.textContent.includes('變更已套用到你的專案')");
  const later = "document.querySelector('.newer-msgs')?.textContent";
  assert.equal(await p.at(`!!${later}`), false, 'the newest message');
  await p.at("location.hash = '#/run/a1'");
  assert.equal(await p.until(later), '這段對話後面還有 2 則訊息。 前往最新的訊息');
  await p.click('.newer-msgs a');
  await p.until("location.hash === '#/run/a3' && !!document.querySelector('.earlier-msg')");
  assert.equal(await p.at(`!!${later}`), false);
});

const held = { damaged: '/data/runs/a', held: true, title: '現在讀不出來 12/23 05:00' };
test('紀錄讀不出來的對話，頁面上可以再讀一次：還是讀不出來就說一聲；讀得出來就直接顯示，不必先去別的頁面，焦點到標題', onPage, async () => {
  const p = await open({ runs: [chat('a', 'a', { run: { summary: held } })], providers: PROVIDERS });
  await p.at("location.hash = '#/run/a'");
  const button = "[...document.querySelectorAll('.chat-deleted .btn')].find((b) => b.textContent.trim() === '再讀一次')";
  await p.until(`!!${button}`);
  await p.at(`${button}.focus()`);
  await p.press('Enter');
  assert.match(await p.until("/還是讀不出來/.exec(document.querySelector('.chat-deleted').textContent) && document.querySelector('.chat-deleted').textContent"), /\d\d:\d\d:\d\d 再讀過，還是讀不出來/);
  assert.equal(await p.at("document.activeElement.textContent.trim()"), '再讀一次');
  // The program lets go; the hub sends what it could read.
  await p.at("delete window.hub.runs[0].summary");
  await p.press('Enter');
  await p.at("window.show('a'); window.relist()");
  await p.until("document.querySelector('.title-text')?.textContent === 'a' && document.activeElement.className === 'title-text'");
  await p.until("!/讀不出來/.test(document.getElementById('root').textContent)");
});

test('對話的第一則訊息讀不出來時，在對話裡再讀一次：讀得出來就排在最前面，不必離開再回來', onPage, async () => {
  const second = chat('b', 'b');
  second.config.threadId = 'a';
  const p = await open({ runs: [chat('a', 'a', { daysAgo: 1, run: { summary: held } }), second], providers: PROVIDERS }, { hash: '#/run/b', rows: 1 });
  const button = "[...document.querySelectorAll('.damaged-path ~ .btn')].find((b) => b.textContent.trim() === '再讀一次')";
  const messages = "[...document.querySelectorAll('.user-msg')].map((e) => e.textContent).join()";
  await p.until(`!!${button}`);
  assert.equal(await p.at(messages), 'b');
  await p.at(`delete window.hub.runs[0].summary; ${button}.focus()`);
  await p.press('Enter');
  await p.at("window.show('a'); window.relist()");
  await p.until(`${messages} === 'a,b' && !document.querySelector('.damaged-path')`);
});

test('對話載入時寫「載入中…」，找不到的寫明並可以開新對話，都不是新對話的首頁：那裡打的字不會變成新的任務', onPage, async () => {
  const p = await open({ runs: [chat('a', 'a')], providers: PROVIDERS });
  const main = "document.querySelector('.main').innerText.trim()";
  await p.at("window.hold = ['workflows.get']; location.hash = '#/run/a'");
  assert.equal(await p.until(`!document.querySelector('.home') && ${main}`), '載入中…');
  assert.equal(await p.at(BOX), null);
  await p.at('window.go()');
  await p.until("document.querySelector('.title-text')?.textContent === 'a'");
  // An old link, or a conversation deleted while this window was closed.
  await p.at("window.hold = []; location.hash = '#/run/gone'");
  assert.match(await p.until(`document.querySelector('.chat-deleted') && ${main}`), /^找不到這段對話，可能已經刪除，或這是舊的連結。\s+開新對話$/);
  assert.equal(await p.at(BOX), null);
  await p.click('.chat-deleted .btn');
  await p.until(`location.hash === '#/new' && !!${BOX}`);
});

/**
 * Under the message box: which of the two names are cut, the width of the workflow's button (50 px: only its icon and the
 * chevron are left) and the room nothing uses. Each text's own width against its box, in fractions of a pixel: scrollWidth
 * is rounded, and misses what is enough for an ellipsis.
 */
const NAMES = "(() => { const cut = (s) => { const e = document.querySelector('.wf-row ' + s); const r = document.createRange(); r.selectNodeContents(e); return r.getBoundingClientRect().width > e.getBoundingClientRect().width + 0.01; }; const box = (s) => document.querySelector(s).getBoundingClientRect(); return { names: ['.wf-folder .wf-text', '.adv-who'].filter(cut).join(), flow: box('.wf-row .wf-btn').width, free: box('.wf-row').right - box('.wf-row .wf-btn').right }; })()";

test('輸入框的控制項在 440 到 600 px 之間不會互相疊住，頁面也不會橫向捲動：放不下時流程先縮，資料夾和顧問的名字接著縮，權限一直完整', onPage, async () => {
  // In the row, each control ends before the next one begins, and the last before the page's edge.
  const over = "(() => { const r = [...document.querySelectorAll('.composer-bar > .clip, .wf-row .wf-ctl, .composer-bar > :not(.clip, .wf-bar, input), .composer .wf-sum > button')].map((e) => [e.className, e.getBoundingClientRect()]).filter(([, b]) => b.width).sort((a, b) => a[1].left - b[1].left); const out = r.flatMap(([c, b], i) => (b.right > (r[i + 1]?.[1].left ?? innerWidth) + 0.5 ? [c + ' ' + Math.round(b.right - (r[i + 1]?.[1].left ?? innerWidth))] : [])); const perm = document.querySelector('.wf-row .perm-btn'); if (perm.scrollWidth > perm.clientWidth) out.push('permission cut'); if (document.documentElement.scrollWidth > innerWidth) out.push('page scrolls'); return out.join(); })()";
  const names = [provider('claude', 'Claude Code'), provider('codex~work', 'Codex（工作帳號）')];
  const roles = { plan: { ...stage, author: { provider: 'claude' }, reviewer: { provider: 'codex~work' } }, implement: { ...stage, reviewer: { provider: 'claude' } }, assignment: { mode: 'manual' }, isolation: 'worktree' };
  const bad = [];
  for (const [locale, permission, advisor, vscode] of [['zh-TW', 'full', { mode: 'cross', provider: 'codex~work' }, true], ['en', 'plan', { mode: 'cross', provider: 'codex~work' }, true], ['en', 'full', { mode: 'claude', claudeModel: 'claude-opus-5-5' }, false]]) {
    const run = chat('a', 'a', { cwd: '/work/agenthub-narrow' });
    Object.assign(run.config, { ...roles, permission, advisor });
    const p = await open({ vscode, runs: [run], providers: names, settings: { locale, theme: 'light', accent: '#3156c6' } }, { width: 600, hash: '#/run/a' });
    await p.at("document.head.insertAdjacentHTML('beforeend', '<style>* { font-family: Arial, Liberation Sans, sans-serif !important }</style>')");
    await p.until("!!document.querySelector('.wf-row .adv-btn')");
    for (let width = 440; width <= 620; width += 10) {
      await p.width(width);
      const o = await p.at(over);
      if (o) bad.push(`${locale} ${permission} ${width}: ${o}`);
      const { names: cut, flow } = await p.at(NAMES);
      if (cut && flow > 50.5) bad.push(`${locale} ${permission} ${width}: ${cut} cut, the workflow has ${Math.round(flow)}`);
    }
  }
  assert.deepEqual(bad, []);
});

test('輸入框下的資料夾和顧問的名字，流程還有字可以縮時一個字都不少（少零點幾 px 就會變成「顧問：…」）；流程用不到的位置留給它們，中文和英文、桌面版和 VS Code 都一樣', onPage, async () => {
  const names = [provider('claude', 'Claude Code'), provider('codex~work', 'Codex（工作帳號）')];
  const four = { plan: { ...stage, author: { provider: 'claude' }, reviewer: { provider: 'codex~work' } }, implement: { ...stage, reviewer: { provider: 'claude' } } };
  const long = { cwd: '/work/aivenue-improve-0.4.4-page-and-restore', advisor: { mode: 'cross', provider: 'codex~work', model: 'deepseek-v4.1-flash-experimental' } };
  const bad = [];
  let short = 0;
  for (const [locale, vscode] of [['zh-TW', false], ['zh-TW', true], ['en', false], ['en', true]]) {
    const runs = [['usual', four], ['long', { ...four, ...long }], ['one', long]].map(([id, config]) => {
      const run = chat(id, id, { cwd: '/work/agenthub-narrow' });
      Object.assign(run.config, { assignment: { mode: 'manual' } }, config);
      return run;
    });
    const p = await open({ vscode, runs, providers: names, settings: { locale, theme: 'light', accent: '#3156c6' } }, { hash: '#/run/usual' });
    await p.at("document.head.insertAdjacentHTML('beforeend', '<style>* { font-family: Arial, Liberation Sans, sans-serif !important }</style>')");
    assert.equal(await p.at("document.querySelector('.wf-row .adv-who').textContent"), locale === 'en' ? 'Advisor: off' : '顧問：關');
    for (const { id } of runs) {
      await p.at(`location.hash = '#/run/${id}'`);
      await p.until(`document.querySelector('.title-text')?.textContent === '${id}'`);
      for (const width of [1440, 1000, 700, 640, 600, 560, 520, 480]) {
        await p.width(width);
        const o = await p.at(NAMES);
        if (o.free < 1) short++;
        if (o.names && (o.flow > 50.5 || o.free > 1)) bad.push(`${locale} ${vscode ? 'vscode' : 'desktop'} ${id} ${width}: ${o.names}, the workflow has ${Math.round(o.flow)}, free ${Math.round(o.free)}`);
      }
    }
  }
  assert.deepEqual(bad, []);
  assert.ok(short > 20, `the workflow was short of room in ${short} looks`);
});

test('又窄又矮的側欄裡，權限、顧問、流程的選單都不會超出視窗上緣：放不下就在選單裡捲動，第一項看得到也按得到', onPage, async () => {
  const config = { plan: stage, implement: stage, subagents: { enabled: false, allowed: [], maxDepth: 1, maxConcurrent: 2 } };
  const draft = { ...config, cwd: '/work/app', assignment: { mode: 'manual' }, advisor: { mode: 'cross', provider: 'claude' }, preset: 'c' };
  const p = await open({ vscode: true, runs: [], providers: PROVIDERS, presets: ['a', 'b', 'c'].map((id) => ({ id, name: `Preset ${id}`, config })), settings: { locale: 'en', theme: 'light', accent: '#3156c6', draft } }, { width: 290 });
  await p.width(290, 480);
  for (const button of ['.perm-btn', '.adv-btn', '.wf-btn']) {
    await p.click('.wf-summary');
    await p.click(`.wf-pop ${button}`);
    await p.until("document.querySelectorAll('.wf-pop .perm-menu .perm-item').length > 2");
    if (button === '.wf-btn') await p.until("/Preset c/.test(document.querySelector('.flow-menu').textContent)");
    // The entry the focus is on, whole (its top, when it is higher than the menu).
    assert.equal(await p.until("(() => { const e = document.activeElement.closest('.perm-item'); if (!e) return; const m = e.closest('.flow-list, .perm-menu').getBoundingClientRect(), r = e.getBoundingClientRect(); return `${r.top >= m.top - 1} ${r.bottom <= m.bottom + 1 || r.height > m.height - 10}`; })()"), 'true true', button);
    // As the wheel or the arrow keys would: the first and the last entry brought into view.
    const seen = "(at) => { const all = [...document.querySelectorAll('.wf-pop .perm-menu .perm-item')]; const e = all.at(at); e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return [Math.round(r.top) >= 0, Math.round(r.bottom) <= innerHeight, e.contains(document.elementFromPoint(r.x + r.width / 2, r.y + 12))].join(); }";
    assert.deepEqual([await p.at(`(${seen})(-1)`), await p.at(`(${seen})(0)`)], ['true,true,true', 'true,true,true'], button);
    await p.press('Escape', 'Escape');
    await p.until("!document.querySelector('.wf-pop')");
  }
});

test('290 px 的側欄裡，核准卡和「改用…」的按鈕不會超出卡片，標題列的狀態不會跑到按鈕底下，中文和英文都一樣', onPage, async () => {
  const agent = { id: 'x1', role: 'executor', provider: 'codex', stage: 'implement', round: 1, depth: 0, status: 'running', task: '', startedAt: NOW, stats: { events: 0, tools: 0, commands: 0, filesChanged: [] } };
  const names = [provider('claude', 'Claude Code'), provider('codex', 'Codex'), provider('codex~work', 'Codex（工作帳號）', { accountOf: 'codex', accountName: '工作帳號' }), provider('opencode', 'OpenCode via OpenRouter')];
  const card = (id, always) => ({ id, agentId: 'x1', provider: 'codex', tool: 'Bash', always, summary: 'npm run build', ts: NOW });
  const options = [...names.map((n) => ({ id: `switch:${n.spec.id}`, label: 'x' })), { id: 'raise', label: 'Raise the cap, now 85%', input: { min: 1, max: 100, value: 95, suffix: '%' } }, { id: 'retry', label: 'Wait until the limit resets, then go on by itself' }, { id: 'abort', label: 'End the workflow' }];
  const runs = [
    chat('a', 'Provider list as a table', { run: { ...LIVE, agents: { x1: agent }, approvals: [card('k1', 'npm run'), card('k2', 'C:\\Program Files\\Some Vendor\\tool.exe')] } }),
    chat('q', 'Provider list as a table', { run: { ...LIVE, status: 'waiting_human', agents: { x1: agent }, pending: { id: 'd1', stage: 'implement', message: 'Codex used 88% of its weekly quota.', options, allowText: true } } }),
    chat('i', 'Provider list as a table', { run: { status: 'interrupted', interruptedFrom: 'running', stages: LIVE.stages } }),
  ];
  // What ends beyond the card it is in, and a state that lies on the header's buttons.
  const out = "(() => { const box = (e) => e.getBoundingClientRect(); const all = [...document.querySelectorAll('.approval, .decision')].flatMap((c) => [...c.querySelectorAll('button')].filter((b) => box(b).right > box(c).right - 8).map((b) => b.textContent)); const s = box(document.querySelector('.topbar .status')); for (const b of document.querySelectorAll('.topbar-actions button')) { const r = box(b); if (r.width && s.right > r.left && s.left < r.right && s.bottom > r.top && s.top < r.bottom) all.push('state under a button'); } if (s.right > innerWidth || document.documentElement.scrollWidth > innerWidth) all.push('page'); return all; })()";
  for (const locale of ['zh-TW', 'en']) {
    const p = await open({ vscode: true, runs, providers: names, settings: { locale, theme: 'light', accent: '#3156c6' } }, { width: 290, hash: '#/run/a' });
    await p.at("document.head.insertAdjacentHTML('beforeend', '<style>* { font-family: Arial, Liberation Sans, sans-serif !important }</style>')");
    await p.until("document.querySelectorAll('.approval').length === 2");
    assert.deepEqual(await p.at(out), [], `${locale}: approval`);
    await p.at("location.hash = '#/run/q'");
    await p.until("document.querySelectorAll('.decision button').length > 4");
    assert.deepEqual(await p.at(out), [], `${locale}: decision`);
    await p.at("location.hash = '#/run/i'");
    await p.until("!!document.querySelector('.chat .note.warn .btn')");
    assert.deepEqual(await p.at(out), [], `${locale}: interrupted`);
  }
});

test('同一個資料夾有好幾段對話在工作時，290 px 的矮側欄裡，送出前的詢問不會把輸入框擠出視窗：問題自己捲動，按鈕和輸入框都看得到；離開再回來時「還沒有送出」的說明也一樣', onPage, async () => {
  const checks = [1, 2, 3].map((n) => ({ level: 'warn', area: 'path', ask: true, workflowId: 'a', message: `另一段對話「把供應商清單改成表格並補上測試 ${n}」也正在這個資料夾裡工作，兩邊可能會改到同一個檔案` }));
  const p = await open({ vscode: true, runs: [chat('a', 'a')], providers: PROVIDERS, checks }, { width: 290 });
  await p.width(290, 640);
  for (const hash of ['#/new', '#/run/a']) {
    await p.at(`location.hash = '${hash}'`);
    await p.until(`${hash === '#/new'} === !!document.querySelector('.home') && !!${BOX}`);
    await p.at(`${BOX}.focus()`);
    await p.type('改成表格');
    await p.press('Enter');
    await p.until("document.querySelectorAll('.note .pf-item').length === 3");
    const seen = "[...document.querySelectorAll('.note[role=alert] .row .btn, .composer textarea, .composer .send')].map((e) => { const r = e.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight && e.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); }).join()";
    assert.equal(await p.at(seen), 'true,true,true,true', hash);
    // Left with the question open: what is said on coming back lists the same problems.
    await p.at("location.hash = '#/settings/general'");
    await p.until("!document.querySelector('.composer')");
    await p.at(`location.hash = '${hash}'`);
    await p.until("document.querySelectorAll('.note.closable .pf-item').length === 3");
    assert.equal(await p.at(seen), 'true,true', `${hash}: left and back`);
    await p.at("document.querySelector('.note.closable > .icon-btn').click()");
  }
});

test('又窄又矮的側欄裡，停下的對話有一則還沒送出的訊息：寫出原因的說明自己捲動，送出按鈕還在視窗裡，中文和英文都一樣', onPage, async () => {
  const checks = [1, 2].map((n) => ({ level: 'warn', area: 'path', ask: true, workflowId: 'a', message: `Another chat, "turn the list of providers into a table ${n}", is working in this folder too: both may change the same file` }));
  const stopped = Object.assign(working(), { status: 'cancelled', endedAt: NOW, stages: { plan: { status: 'approved', rounds: [] }, implement: { status: 'cancelled', rounds: [] } } });
  for (const locale of ['zh-TW', 'en']) {
    const p = await open({ vscode: true, runs: [structuredClone(stopped)], providers: PROVIDERS, checks, settings: { locale, theme: 'light', accent: '#3156c6' } }, { width: 290, hash: '#/run/a' });
    await p.width(290, 420);
    await p.until(`!!${BOX}`);
    await p.at(`${BOX}.focus()`);
    await p.type('go on');
    await p.press('Enter');
    await p.until("document.querySelectorAll('.note .pf-item').length === 2");
    await p.at("location.hash = '#/settings/general'");
    await p.until("!document.querySelector('.composer')");
    await p.at("location.hash = '#/run/a'");
    await p.until("document.querySelectorAll('.note.closable .pf-item').length === 2");
    const [bottom, high] = await p.at("[document.querySelector('.composer .send').getBoundingClientRect().bottom, innerHeight]");
    assert.ok(bottom <= high, `${locale}: ${bottom} of ${high}`);
  }
});

const file = (path, status, o) => ({ path, abs: `/work/app/${path}`, status, size: 9, mtime: 5, restore: 'can', ...o });
/** The files a message changed go back to how they were before it (or, with `restore` 'can', to how it left them). */
const goBack = (p, restore, files) => p.at(`(() => { const r = window.hub.runs[0]; window.hub.files = ${JSON.stringify(files)}; window.show(r.id, { outputs: r.outputs.map((o) => ({ ...o, restore: '${restore}' })), changes: { undo: r.outputs.length } }); })()`);

test('檔案還原後，開著的視窗的「內容」、展開的「預覽」和圖片都換成還原後的樣子，取消還原也一樣；還原掉的新檔案不會留下收不起來的預覽', onPage, async () => {
  const agent = { '/work/app/notes.txt': 'by the agent', '/work/app/new.txt': 'by the agent' };
  const before = { '/work/app/notes.txt': 'as before' };
  const p = await open({ runs: [chat('a', 'a', { run: { changes: {}, outputs: [file('new.txt', 'added'), file('notes.txt', 'modified'), file('pic.png', 'modified')] } })], files: agent }, { hash: '#/run/a' });
  // (The picture's address: a port nobody answers at.)
  await p.at("window.__AIVENUE__ = { wsUrl: 'ws://127.0.0.1:1/ws' }");
  await p.click('.outputs-head');
  const previews = "[...document.querySelectorAll('.outputs .out-preview')].map((e) => e.textContent).join('|')";
  const picture = "document.querySelector('.out-thumb').src";
  const press = (row, label) => p.at(`[...document.querySelectorAll('.out-row')].find((e) => e.textContent.includes('${row}')).querySelectorAll('button').forEach((b) => b.textContent === '${label}' && b.click())`);
  await press('new.txt', '預覽');
  await press('notes.txt', '預覽');
  await p.until(`${previews} === 'by the agent|by the agent'`);
  const shown = await p.at(picture);
  await goBack(p, 'done', before);
  await p.until("document.querySelectorAll('.out-path.gone').length === 1");
  await p.until(`${previews} === ''`);
  assert.notEqual(await p.at(picture), shown, 'the picture is loaded anew');
  await press('notes.txt', '預覽');
  await p.until(`${previews} === 'as before'`);
  await goBack(p, 'can', agent);
  await p.until(`${previews} === '' && ${picture} === ${JSON.stringify(shown)}`);

  // A file that is gone has no content to show, only its changes; none of the program's own words for it.
  await goBack(p, 'done', before);
  await press('new.txt', '看差異');
  await p.until("!!document.querySelector('.dialog .diff-note')");
  assert.deepEqual(await p.at("[document.querySelectorAll('.dialog [role=radio]').length, document.querySelectorAll('.dialog .out-preview').length, /not an output|讀取中/.test(document.querySelector('.dialog').textContent)]"), [0, 0, false]);
  await p.press('Escape');
  await goBack(p, 'can', agent);
  await p.until(`${previews} === '' && ${picture} === ${JSON.stringify(shown)}`);

  // The window of one file: its content follows, while it stays open.
  await press('notes.txt', '看差異');
  await p.until("[...document.querySelectorAll('.dialog [role=radio]')].some((b) => b.textContent === '內容' && (b.click(), true))");
  const content = "document.querySelector('.dialog .out-preview')?.textContent";
  await p.until(`${content} === 'by the agent'`);
  await goBack(p, 'done', before);
  await p.until(`${content} === 'as before'`);
  await goBack(p, 'can', agent);
  await p.until(`${content} === 'by the agent'`);
});

test('檔案視窗的「取消還原」只在放回來的就是這個檔案時才有：你自己放回去的也標已還原，按了會變成取消別的檔案，所以不給', onPage, async () => {
  const p = await open({ runs: [chat('a', 'a', { run: { changes: { undo: 1 }, outputs: [file('README.md', 'modified', { restore: 'done' }), file('table.js', 'modified', { restore: 'done', undo: true })] } })], files: {} }, { hash: '#/run/a' });
  await p.click('.outputs-head');
  const said = async (row) => {
    await p.at(`[...document.querySelectorAll('.out-row')].find((e) => e.textContent.includes('${row}')).querySelectorAll('button').forEach((b) => b.textContent === '看差異' && b.click())`);
    const text = await p.until("document.querySelector('.dialog .diff') && document.querySelector('.dialog .restore-note').textContent.trim()");
    await p.press('Escape');
    await p.until("!document.querySelector('.dialog')");
    return text;
  };
  assert.equal(await said('README.md'), '這個檔案已還原，下面是當時的改動。');
  assert.equal(await said('table.js'), '這個檔案已還原，下面是當時的改動。 取消還原');
});

test('290 px 的側欄裡，檔案清單和檔案視窗的標題都寫出整個路徑，看得出「還原」的是哪一個檔案', onPage, async () => {
  const name = 'packages/ui/src/components/RoleSettings.tsx';
  const p = await open({ vscode: true, runs: [chat('a', 'a', { run: { changes: {}, outputs: [file(name, 'modified')] } })], files: {} }, { width: 290, hash: '#/run/a' });
  await p.click('.outputs-head');
  assert.deepEqual(await p.until("((e) => e && [e.textContent, e.scrollWidth <= e.clientWidth, document.documentElement.scrollWidth <= innerWidth])(document.querySelector('.out-path'))"), [name, true, true]);
  await p.at("[...document.querySelectorAll('.out-row button')].find((b) => b.textContent === '看差異').click()");
  await p.until("[...document.querySelectorAll('.dialog-foot button')].some((b) => b.textContent === '還原')");
  // Every line of it ends inside the title, and the title before the close button. (A font for Chinese has letters taller
  // than the line: what they stand out by is not cut off text.)
  assert.deepEqual(await p.at("(() => { const h = document.querySelector('.dialog-title'); const box = h.getBoundingClientRect(); const text = document.createRange(); text.selectNodeContents(h); return [h.textContent, [...text.getClientRects()].every((r) => r.right <= box.right + 0.5 && r.bottom <= box.bottom + 0.5 + Math.max(0, (r.height - parseFloat(getComputedStyle(h).lineHeight)) / 2)), box.right <= document.querySelector('.dialog-head .icon-btn').getBoundingClientRect().left]; })()"), [name, true, true]);
});

test('290 px 的側欄裡，對話紀錄的一行、隔離副本處理後的說明有很長、沒有空格的名稱（另一段對話的標題、路徑），對話也不會左右捲動', onPage, async () => {
  const log = ['info', 'warn', 'error'].map((level) => ({ ts: NOW, level, chat: true, text: `Preflight: the workflow of another chat, "packages_core_src_orchestrator_ts_resumeInterrupted_fails", is running in this folder` }));
  const worktree = { state: 'kept', origCwd: '/work/app', cwd: '/c', path: '/c', branch: 'aivenue/a', baseCommit: 'x', repo: '/work/app', note: '這些放在 C:\\Users\\someone\\.aivenue\\runs\\20261223064512-0a1b2c\\left-in-copy\\20261223064512-0a1b2c，刪除這段對話時一起刪除' };
  const p = await open({ vscode: true, runs: [chat('a', 'a', { run: { log, worktree } })] }, { width: 290, hash: '#/run/a' });
  await p.until("document.querySelectorAll('.divider.event').length === 3 && [...document.querySelectorAll('.chat .note')].some((e) => /left-in-copy/.test(e.textContent))");
  assert.deepEqual(await p.at("((e) => [e.scrollWidth - e.clientWidth, document.documentElement.scrollWidth])(document.querySelector('.thread'))"), [0, 290]);
});

test('背景程序的視窗在 290 px 的側欄裡，很長的日誌路徑也不會超出視窗', onPage, async () => {
  const proc = { pid: 4321, purpose: '下載資料', cleanup: 'keep', agentId: 'x', startedAt: NOW, alive: true };
  const log = 'C:\\Users\\someone\\AppData\\Local\\Temp\\downloads_of_today\\test_data_part_1.log';
  const p = await open({ vscode: true, runs: [chat('a', 'a', { run: { ...LIVE, processes: [proc], steps: [{ id: '1', title: 'x', status: 'in_progress' }] } })], process: { ...proc, runtimeSec: 5, log, logTail: ['10%'] } }, { width: 290, hash: '#/run/a' });
  await p.click('.pp-head');
  await p.at("[...document.querySelectorAll('.pp-chip')].find((b) => b.textContent.includes('4321')).click()");
  const [text, path_, inside] = await p.until("(() => { const h = document.querySelector('.detail-window .dw-heading .mono'); if (!h) return; const box = document.querySelector('.detail-window .dialog-body'); const range = document.createRange(); range.selectNodeContents(h); return [h.textContent, Math.round(Math.max(...[...range.getClientRects()].map((r) => r.right))), Math.round(box.getBoundingClientRect().right - parseFloat(getComputedStyle(box).paddingRight))]; })()");
  assert.equal(text, log);
  assert.ok(path_ <= inside, `the path ends at ${path_}, the window's text at ${inside}`);
});

/** Deletes the conversation of a row through its ⋯ menu, by keyboard, up to the question (then `yes`). */
const askDelete = async (p, id) => {
  await p.at(`document.querySelector('[href="#/run/${id}"]').focus()`);
  await p.press('Tab', 'Enter');
  await p.until("!!document.activeElement.closest('[role=menu]')");
  await p.press('ArrowDown', 'Enter');
  await p.until("!!document.querySelector('.modal.ask')");
};
const QUESTION = "[...document.querySelectorAll('.modal.ask p')].map((e) => e.textContent)";
const FOCUS = "document.activeElement.getAttribute('href') ?? document.activeElement.tagName";

test('刪除對話的詢問說出還在執行的背景程序：整段對話加起來有幾個、刪除後會繼續、之後怎麼停，從清單和從對話的選單都一樣；沒有就不提', onPage, async () => {
  const later = chat('a2', 'a', { run: { summary: { processes: 1 } } });
  later.config.threadId = 'a1';
  const p = await open({ runs: [chat('a1', 'a', { daysAgo: 1, run: { summary: { processes: 1, copyLeft: true, filesLeft: true } } }), later, chat('b', 'b')] }, { hash: '#/run/a2', rows: 2 });
  const two = ['刪除這段對話的 2 則訊息？', '紀錄一起刪除，無法復原。不會動到專案檔案。它的隔離副本還沒有處理，裡面的變更和分支也會刪除。隔離副本套用或保留時另外放著的檔案也會刪除，要留著請先複製出來。還有 2 個背景程序在執行，刪除後會繼續，之後只能從系統的工作管理員停止。'];
  await askDelete(p, 'a2');
  assert.deepEqual(await p.at(QUESTION), two);
  await p.press('Escape');
  await p.click('.topbar .more-btn');
  await p.until("!!document.activeElement.closest('[role=menu]')");
  await p.at("[...document.querySelectorAll('.topbar [role=menuitem]')].at(-1).click()");
  await p.until("!!document.querySelector('.modal.ask')");
  assert.deepEqual(await p.at(QUESTION), two);
  await p.press('Escape');
  await askDelete(p, 'b');
  assert.deepEqual(await p.at(QUESTION), ['刪除這段對話？', '紀錄一起刪除，無法復原。不會動到專案檔案。']);
});

test('從清單刪除對話後，焦點到下一列；最後一列刪掉就到前一列，都沒有了就到「新對話」；刪掉開著的那一段，游標在新對話的輸入框；刪除途中自己去了別處，不會被拉回來', onPage, async () => {
  const p = await open({ runs: ['a', 'b', 'c', 'd', 'e'].map((id) => chat(id, id)), providers: PROVIDERS }, { hash: '#/run/e' });
  const remove = async (id, rows, meanwhile) => {
    await askDelete(p, id);
    if (meanwhile) await p.at("window.hold = ['workflows.delete']");
    await p.press('Tab', 'Enter');
    if (meanwhile) await p.at(`${meanwhile}; window.go(); window.hold = []`);
    await p.until(`document.querySelectorAll('.side-row').length === ${rows}`);
    return p.until(`document.activeElement !== document.body && (${FOCUS})`);
  };
  assert.equal(await remove('b', 4), '#/run/c');
  assert.equal(await remove('e', 3), 'TEXTAREA', 'the open one: a new chat, ready to write in');
  assert.equal(await p.at('location.hash'), '#/new');
  assert.equal(await remove('d', 2), '#/run/c');
  // Writing somewhere else by then: the focus stays there.
  assert.equal(await remove('c', 1, `${BOX}.focus()`), 'TEXTAREA');
  assert.equal(await remove('a', 0), '#/new');
});

test('已經在新對話時再按「新對話」，游標回到輸入框，打好的字留著；用觸控按的不叫出螢幕鍵盤', onPage, async () => {
  const p = await open({ runs: [chat('a', 'a')], providers: PROVIDERS });
  await p.click('.composer textarea');
  await p.type('把清單');
  await p.click('.composer .perm-btn');
  await p.press('Escape');
  await p.click('.side-link');
  await p.until(`document.activeElement === ${BOX}`);
  await p.type('改成表格');
  assert.equal(await p.until(`${BOX}.value !== '把清單' && ${BOX}.value`), '把清單改成表格');
  await p.at("document.activeElement.blur(); dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'touch' })); document.querySelector('.side-link').click()");
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(await p.at(`document.activeElement === ${BOX}`), false);
  // In a narrow window: the link in the bar at the top, and the one in the list that lies over the page.
  await p.width(700);
  await p.click('.compact-bar [href="#/new"]');
  await p.until(`document.activeElement === ${BOX}`);
  await p.click('.menu-btn');
  await p.until("!!document.activeElement.closest('.sidebar.open')");
  await p.click('.side-link');
  await p.until(`!document.querySelector('.sidebar.open') && document.activeElement === ${BOX}`);
});

test('刪除開著的對話途中去看另一段對話，刪完後留在那裡', onPage, async () => {
  const p = await open({ runs: ['a', 'b'].map((id) => chat(id, id)) }, { hash: '#/run/a' });
  await askDelete(p, 'a');
  await p.at("window.hold = ['workflows.delete']");
  await p.press('Tab', 'Enter');
  await p.at("location.hash = '#/run/b'");
  await p.until("document.querySelector('.title-text')?.textContent === 'b'");
  await p.at('window.go()');
  await p.until("document.querySelectorAll('.side-row').length === 1");
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(await p.at('location.hash'), '#/run/b');
});

test('沒有刪成的說明只有一顆「知道了」：游標在它上面，Esc 和點旁邊都能關；要你決定的照樣有「取消」', onPage, async () => {
  const p = await open({ runs: [chat('a', 'a')] });
  await p.at("window.refused['workflows.delete'] = 'a program is using it'");
  const buttons = "[...document.querySelectorAll('.modal.ask button')].map((b) => b.textContent + (b === document.activeElement ? '*' : ''))";
  const failed = async () => {
    await askDelete(p, 'a');
    assert.deepEqual(await p.at(buttons), ['取消*', '刪除對話']);
    await p.press('Tab', 'Enter');
    await p.until(`${QUESTION}[0] === '對話沒有刪除'`);
    assert.deepEqual(await p.at(buttons), ['知道了*']);
    // (Drawn after an answer, not after a key: its keys work a moment after it shows.)
    await p.at('new Promise((r) => setTimeout(r, 50))');
  };
  await failed();
  await p.press('Escape');
  await p.until("!document.querySelector('.modal.ask')");
  await failed();
  // Beside the box, on the dimmed page.
  await p.at("document.querySelector('.ask-back').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))");
  await p.until("!document.querySelector('.modal.ask')");
  await failed();
  await p.press('Enter');
  await p.until("!document.querySelector('.modal.ask')");
});

/** A choice in one of the composer's menus. */
const choose = async (p, button, label) => {
  await p.click(`.composer ${button}`);
  await p.until("!!document.querySelector('.composer [role=menu]')");
  await p.at(`[...document.querySelectorAll('.composer [role=menu] .perm-item')].find((b) => b.textContent.startsWith('${label}')).click()`);
};
/** A conversation at work with every role set, the implementer on Codex. */
const working = (o) => {
  const run = chat('a', 'a', { run: LIVE });
  Object.assign(run.config, { plan: { ...stage, reviewer: { provider: 'claude' } }, implement: { ...stage, reviewer: { provider: 'claude' } }, assignment: { mode: 'manual' }, permission: 'auto', ...o });
  return run;
};
const patches = asked('workflows.updateConfig', 'c.patch');

test('「用這組設定開新對話」打開的新對話就是這組設定，存檔慢也一樣；存檔途中去看別的對話就留在那裡；沒存成時留在原處並寫出原因', onPage, async () => {
  const draft = { cwd: '/work/old', plan: { ...stage, enabled: false }, implement: stage, subagents: { enabled: false, allowed: [], maxDepth: 1, maxConcurrent: 2 }, assignment: { mode: 'manual' }, permission: 'auto' };
  const mine = chat('a', 'a', { cwd: '/work/mine' });
  Object.assign(mine.config, { permission: 'ask', implement: { ...stage, author: { provider: 'claude' } }, assignment: { mode: 'manual' } });
  const p = await open({ runs: [mine, chat('b', 'b')], providers: PROVIDERS, settings: { locale: 'zh-TW', theme: 'light', accent: '#3156c6', draft } }, { hash: '#/run/a' });
  const shown = "['.wf-folder', '.perm-label', '.wf-btn'].map((s) => document.querySelector('.composer ' + s).innerText.trim()).join('|')";
  const go = async (id) => {
    await p.at(`location.hash = '#/run/${id}'`);
    await p.until(`document.querySelector('.title-text')?.textContent === '${id}'`);
  };
  const reuse = async () => {
    await p.click('.composer .wf-folder');
    await p.until("!!document.querySelector('.wf-modal')");
    await p.at("[...document.querySelectorAll('.wf-modal button')].find((b) => b.textContent === '用這組設定開新對話').click()");
  };
  await p.at("window.hold = ['settings.set']");
  await reuse();
  await new Promise((r) => setTimeout(r, 150));
  await p.at('window.hold = []; window.go()');
  await p.until(`location.hash === '#/new' && !!${BOX} && !document.querySelector('.topbar')`);
  assert.equal(await p.until(`(${shown}).includes('Co') && ${shown}`), 'mine|手動核准|直接實作 · Claude Code');
  await go('a');
  await p.at("window.hold = ['settings.set']");
  await reuse();
  await p.until("window.calls.filter((c) => c.method === 'settings.set').length === 2");
  await go('b');
  await p.at('window.hold = []; window.go()');
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(await p.at('location.hash'), '#/run/b');
  await go('a');
  await p.at("window.refuse = '磁碟滿了'");
  await reuse();
  assert.equal(await p.until(NOTE), '磁碟滿了');
  assert.equal(await p.at('location.hash'), '#/run/a');
});

test('執行中改設定只送出這次改的那一項：自動換手把實作者換到別的帳號後，改權限或輪數不會把它換回來，設定視窗也照工作流現在的樣子顯示；連著改的，畫面不會跳回前一個', onPage, async () => {
  const p = await open({ runs: [working()], providers: PROVIDERS }, { hash: '#/run/a' });
  await choose(p, '.perm-btn', '手動核准');
  await p.until(`${patches} === '[{"permission":"ask"}]'`);
  // Automatic failover: the hub moves the implementer.
  await p.at("window.hub.runs[0].config.implement.author = { provider: 'claude' }; window.show('a')");
  await p.click('.composer .wf-folder');
  const author = "[...document.querySelectorAll('.wf-modal .sect')].find((s) => s.querySelector('h4')?.textContent === '實作').querySelector('select')";
  assert.equal(await p.until(`${author}?.value === 'claude' && ${author}.value`), 'claude');
  // The rounds, typed in quickly: each key is a change; an older one that is confirmed late does not come back.
  const rounds = "[...document.querySelectorAll('.wf-modal .sect')].find((s) => s.querySelector('h4')?.textContent === '實作').querySelector('input[type=number]')";
  await p.at(`${rounds}.focus(); ${rounds}.select(); window.values = []; new MutationObserver(() => window.values.push(${rounds}.value)).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true })`);
  await p.type('1');
  await p.type('2');
  assert.equal(await p.at(`${rounds}.value`), '12');
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(await p.at(`${rounds}.value`), '12');
  assert.deepEqual(await p.at("window.values.slice(window.values.indexOf('12')).filter((v) => v !== '12')"), []);
  await p.press('Escape');
  await choose(p, '.perm-btn', '自動編輯');
  assert.deepEqual(JSON.parse(await p.at(patches)), [{ permission: 'ask' }, { implement: { maxRounds: 1 } }, { implement: { maxRounds: 12 } }, { permission: 'edit' }]);
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(await p.at('(({ implement: i, permission }) => [i.author.provider, i.maxRounds, permission])(window.hub.runs[0].config)'), ['claude', 12, 'edit']);
  // Changed in another window: shown here too, also after a change of one's own.
  await p.at("window.hub.runs[0].config.permission = 'plan'; window.show('a')");
  await p.until("document.querySelector('.composer .perm-label').textContent === '唯讀規劃'");
});

test('停止的工作流先在輸入框下改了權限再接續：先把改過的設定交給它，再接續，畫面上寫的就是它執行的；沒有交成就不接續，並說出原因；中斷的也一樣', onPage, async () => {
  const over = (id, status, o) => Object.assign(working(), { id, status, endedAt: NOW, stages: { plan: { status: 'approved', rounds: [] }, implement: { status: 'cancelled', rounds: [] } }, ...o });
  const p = await open({ runs: [over('a', 'cancelled'), over('b', 'interrupted', { interruptedFrom: 'running' })], providers: PROVIDERS }, { hash: '#/run/a' });
  const calls = "window.calls.filter((c) => /updateConfig|resumeInterrupted/.test(c.method)).map((c) => c.method.slice(10) + ' ' + c.params.id + ' ' + JSON.stringify(c.params.patch ?? ''))";
  const press = (label) => p.at(`[...document.querySelectorAll('.chat .note .btn')].find((b) => b.textContent.trim() === '${label}').click()`);
  await choose(p, '.perm-btn', '手動核准');
  await p.until("document.querySelector('.composer .perm-label').textContent === '手動核准'");
  await p.at("window.refused['workflows.updateConfig'] = '現在存不進去'");
  await press('接續原工作流');
  assert.equal(await p.until(NOTE), '現在存不進去');
  assert.deepEqual(await p.at(calls), ['updateConfig a {"permission":"ask"}']);
  await p.at("window.refused = {}; window.calls = []");
  await press('接續原工作流');
  await p.until(`${calls}.length === 2`);
  assert.deepEqual(await p.at(calls), ['updateConfig a {"permission":"ask"}', 'resumeInterrupted a ""']);
  await p.at("window.show('a', { status: 'running' })");
  await p.until(`${SEND} === '暫停'`);
  assert.equal(await p.at("window.hub.runs[0].config.permission + document.querySelector('.composer .perm-label').textContent"), 'ask手動核准');
  // Moved on by the workflow itself: what was handed over is not laid over it again once it is over.
  await p.at("window.hub.runs[0].config.permission = 'edit'; window.show('a', { status: 'completed' })");
  await p.until("document.querySelector('.composer .perm-label').textContent === '自動編輯'");
  // Nothing changed: only taken up again.
  await p.at("window.calls = []; location.hash = '#/run/b'");
  await p.until("[...document.querySelectorAll('.chat .note .btn')].some((b) => b.textContent.trim() === '接續')");
  await press('接續');
  await p.until(`${calls}.length`);
  assert.deepEqual(await p.at(calls), ['resumeInterrupted b ""']);
});

test('連按兩下「接續」只接續一次，不會多出「只有已中斷或已停止的工作流可以接續」；沒有接續成時可以再按', onPage, async () => {
  const over = (id, status, o) => Object.assign(working(), { id, status, endedAt: NOW, stages: { plan: { status: 'approved', rounds: [] }, implement: { status: 'cancelled', rounds: [] } }, ...o });
  const p = await open({ runs: [over('a', 'cancelled'), over('b', 'interrupted', { interruptedFrom: 'running' })], providers: PROVIDERS }, { hash: '#/run/a' });
  const resumed = asked('workflows.resumeInterrupted', 'c.id');
  for (const [id, label] of [['a', '接續原工作流'], ['b', '接續']]) {
    await p.at(`location.hash = '#/run/${id}'; window.calls = []; window.refused = { 'workflows.resumeInterrupted': '連線中斷' }`);
    const button = `[...document.querySelectorAll('.chat .note .btn')].find((b) => b.textContent.trim() === '${label}')`;
    await p.until(`!!${button}`);
    await p.at(`${button}.focus()`);
    await p.press('Enter');
    assert.equal(await p.until(NOTE), '連線中斷');
    await p.at('window.refused = {}');
    await p.press('Enter', 'Enter');
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(await p.at(resumed), `["${id}","${id}"]`, 'the one that was refused, and one more');
    assert.equal(await p.at(`${NOTE} ?? null`), null);
  }
});

test('工作流停止後才選的隔離模式、資料夾、安全檢查，接續的工作流不會照著做：按之前就寫出來；執行中畫面寫的是它自己的，中途改別的設定、離開再回來都不會弄丟選好的；執行中重新送出會帶著，結束後選好的還在', onPage, async () => {
  const run = Object.assign(working(), { status: 'cancelled', endedAt: NOW, stages: { plan: { status: 'approved', rounds: [] }, implement: { status: 'cancelled', rounds: [] } } });
  const p = await open({ runs: [run], providers: PROVIDERS, next: chat('b', 'b', { run: LIVE }) }, { hash: '#/run/a' });
  const shows = "[document.querySelector('.composer .perm-btn').title, document.querySelector('.composer .perm-btn').classList.contains('warn'), document.querySelector('.composer .wf-folder').title].join('|')";
  await choose(p, '.perm-btn', '隔離模式');
  await p.press('Escape');
  await p.click('.composer .wf-folder');
  await p.at("(() => { const e = document.querySelector('.wf-modal [data-part=folder] input'); e.focus(); e.select(); })()");
  await p.type('/work/other');
  const check = "[...document.querySelectorAll('.wf-modal label.check')].find((e) => e.textContent.trim() === '安全檢查')";
  await p.at(`${check}.click()`);
  await p.press('Escape');
  assert.equal(await p.until(`${shows}.includes('other') && ${shows}`), '權限：全自動 · 隔離模式|false|資料夾：/work/other');
  const waits = '改用隔離模式、工作資料夾改成 other、開啟安全檢查';
  assert.ok((await p.at("document.querySelector('.chat .note').textContent")).includes(waits), 'said before it is pressed');
  await p.at("[...document.querySelectorAll('.chat .note .btn')].find((b) => b.textContent.trim() === '接續原工作流').click()");
  await p.until("window.calls.some((c) => c.method === 'workflows.resumeInterrupted')");
  await p.at("window.show('a', { status: 'running' })");
  await p.until(`${SEND} === '暫停'`);
  // What it has: not isolated, in its folder, without the check. Changing something else, or leaving, loses nothing.
  assert.equal(await p.at(shows), '權限：全自動|true|資料夾：/work/app');
  assert.ok((await p.at("document.querySelector('.dock').textContent")).includes(waits));
  await choose(p, '.perm-btn', '自動編輯');
  await p.at("location.hash = '#/new'");
  await p.until("!!document.querySelector('.home')");
  await p.at("location.hash = '#/run/a'");
  await p.until(`!!document.querySelector('.topbar') && ${shows} === '權限：自動編輯|false|資料夾：/work/app'`);
  await p.click('.composer .wf-folder');
  assert.equal(await p.until(`${check} && [document.querySelector('.wf-modal [data-part=folder] input').value, ${check}.querySelector('input').checked, ${check}.parentElement.querySelector('.note').textContent.slice(0, 17)].join('|')`), '/work/app|false|這次工作流開始時沒有開啟安全檢查，');
  await p.press('Escape');
  // Over: the next message has all of it.
  await p.at("window.show('a', { status: 'completed' })");
  assert.equal(await p.until(`${SEND} !== '暫停' && ${shows}`), '權限：自動編輯 · 隔離模式|false|資料夾：/work/other');
  // Sent again while it runs: with what was chosen.
  await p.at("window.show('a', { status: 'running' })");
  await p.until(`${SEND} === '暫停'`);
  await p.at("[...document.querySelectorAll('.user-actions button')].at(-1).click()");
  await p.until("!!document.querySelector('[role=dialog] .btn, [role=alertdialog] .btn')");
  await p.at("[...document.querySelectorAll('[role=dialog] .btn, [role=alertdialog] .btn')].find((b) => b.textContent.trim() !== '取消').click()");
  assert.deepEqual(await p.until("window.calls.filter((c) => c.method === 'workflows.edit').map((c) => [c.params.config.isolation, c.params.config.securityReview, c.params.config.permission])[0]"), ['worktree', true, 'edit']);
});

test('執行中選了帶隔離模式的常用組合：權限那裡照工作流真正的樣子寫，輸入框下寫明隔離模式從下一則訊息起；結束後就是隔離模式；中途換回原本的設定就不寫，結束後也不隔離', onPage, async () => {
  const presets = [{ id: 'p1', name: '在副本裡做', config: { plan: { ...stage, enabled: false }, implement: stage, subagents: { enabled: false, allowed: [], maxDepth: 1, maxConcurrent: 2 }, assignment: { mode: 'manual' }, permission: 'auto', isolation: 'worktree' } }];
  const p = await open({ runs: [working()], providers: PROVIDERS, presets }, { hash: '#/run/a' });
  const says = "document.querySelector('.composer .perm-btn').title + '｜' + (document.querySelector('.next-line')?.textContent ?? '')";
  const now = async (status) => {
    await p.at(`window.show('a', { status: '${status}' })`);
    await p.until(`(${SEND} === '暫停') === ${status === 'running'}`);
    return p.at(says);
  };
  await choose(p, '.wf-btn', '在副本裡做');
  const waits = '權限：全自動｜從下一則訊息起生效：改用隔離模式。目前的工作流不受影響';
  assert.equal(await p.until(`document.querySelector('.next-line') && ${says}`), waits);
  assert.equal(await now('completed'), '權限：全自動 · 隔離模式｜');
  assert.equal(await now('running'), waits);
  await choose(p, '.wf-btn', '原本的設定');
  await p.until("!document.querySelector('.next-line')");
  assert.equal(await now('completed'), '權限：全自動｜');
});

test('專案記憶在停下後或執行中改了，都交給工作流照著用：接續前先交，交不成就不接續並說出原因；常用組合帶來的也一樣，沒有改到就不交', onPage, async () => {
  const run = Object.assign(working(), { status: 'cancelled', endedAt: NOW, stages: { plan: { status: 'approved', rounds: [] }, implement: { status: 'cancelled', rounds: [] } } });
  const presets = [{ id: 'p1', name: '有記憶的', config: { ...working().config, permission: 'auto', memory: { mode: 'full' } } }];
  const p = await open({ runs: [run], providers: PROVIDERS, presets }, { hash: '#/run/a' });
  const calls = "window.calls.filter((c) => /setMemoryMode|resumeInterrupted/.test(c.method)).map((c) => [c.method.slice(10), c.params.id, c.params.mode].filter(Boolean).join(' ')).join()";
  const memory = async (label) => {
    const row = "[...document.querySelectorAll('.wf-modal .sect-fold')].find((e) => /專案記憶/.test(e.querySelector('.sect-toggle').textContent))";
    await p.click('.composer .wf-folder');
    await p.until(`!!${row}`);
    await p.at(`${row}.querySelector('.radio-item') ? undefined : ${row}.querySelector('.sect-toggle').click()`);
    await p.until(`[...${row}.querySelectorAll('[role=radio]')].some((b) => b.textContent.startsWith('${label}') && (b.click(), true))`);
    await p.until(`${row}.querySelector('.sect-value').textContent.startsWith('${label}')`);
    await p.press('Escape');
  };
  const goOn = () => p.at("[...document.querySelectorAll('.chat .note .btn')].find((b) => b.textContent.trim() === '接續原工作流').click()");
  await memory('完全不用');
  assert.equal(await p.at(calls), '', 'it does not work now');
  await p.at("window.refused['workflows.setMemoryMode'] = '記憶現在用不了'");
  await goOn();
  assert.equal(await p.until(NOTE), '記憶現在用不了');
  assert.equal(await p.at(calls), 'setMemoryMode a off');
  await p.at("window.refused = {}; window.calls = []");
  await goOn();
  await p.until(`${calls} === 'setMemoryMode a off,resumeInterrupted a'`);
  await p.at("window.show('a', { status: 'running' }); window.calls = []");
  await p.until(`${SEND} === '暫停'`);
  await choose(p, '.perm-btn', '手動核准');
  await p.until(`${patches} !== '[]'`);
  assert.equal(await p.at(calls), '', 'another change');
  await memory('只讀');
  await p.until(`${calls} === 'setMemoryMode a readonly'`);
  await choose(p, '.wf-btn', '有記憶的');
  await p.until(`${calls} === 'setMemoryMode a readonly,setMemoryMode a full'`);
  // Set back after it was stopped: what the window shows is what the workflow has, so there is nothing left to hand over.
  await p.until("window.hub.runs[0].config.memory.mode === 'full'");
  await p.at("window.show('a', { status: 'cancelled' }); window.calls = []");
  await memory('只讀');
  // (Pressed twice within a second counts once.)
  await new Promise((r) => setTimeout(r, 1000));
  await goOn();
  await p.until(`${calls} === 'setMemoryMode a readonly,resumeInterrupted a'`);
});

test('執行中的改動被拒絕時，設定視窗恢復成工作流真正的設定，並在視窗裡寫出原因；下一次改成功或關掉視窗，原因就消失', onPage, async () => {
  const p = await open({ runs: [working()], providers: PROVIDERS }, { hash: '#/run/a' });
  await p.click('.composer .wf-folder');
  await p.until(`!!${row('額外資料夾')}`);
  await p.at(`${row('額外資料夾')}.querySelector('.sect-toggle').click()`);
  await p.until("!!document.querySelector('[aria-label=\"額外資料夾路徑\"]')");
  const add = async (dir) => {
    await p.click('[aria-label="額外資料夾路徑"]');
    await p.type(dir);
    await p.press('Enter');
  };
  const dirs = "JSON.stringify([...document.querySelectorAll('.extra-dirs li')].map((l) => l.textContent.trim()))";
  await p.at("window.hold = ['workflows.updateConfig']; window.refused['workflows.updateConfig'] = '找不到額外資料夾：/gone'");
  await add('/gone');
  assert.equal(await p.until(`${dirs} !== '[]' && ${dirs}`), '["/gone"]', 'on its way: as chosen');
  await p.at('window.go()');
  assert.equal(await p.until("document.querySelector('.wf-modal .note.err')?.textContent"), '找不到額外資料夾：/gone');
  assert.equal(await p.at(dirs), '[]');
  // In view, wherever the window is scrolled, and not behind it as well.
  assert.equal(await p.at("(() => { const r = document.querySelector('.wf-modal .note.err').getBoundingClientRect(); const e = document.elementFromPoint(r.x + 9, r.y + 9); return !!e.closest('.note.err'); })()"), true);
  assert.equal(await p.at(NOTE), undefined);
  await p.at("window.hold = []; window.refused = {}");
  await add('/lib');
  await p.until(`${dirs} === '["/lib"]' && !document.querySelector('.wf-modal .note.err')`);
  await p.at("window.refused['workflows.updateConfig'] = 'again'");
  await add('/gone');
  await p.until("!!document.querySelector('.wf-modal .note.err')");
  await p.press('Escape');
  await p.until("!document.querySelector('.wf-modal')");
  assert.equal(await p.at(NOTE), undefined);
  // Without the window (the menus beside the message box), above the box.
  await choose(p, '.perm-btn', '手動核准');
  assert.equal(await p.until(NOTE), 'again');
  assert.equal(await p.at("document.querySelector('.composer .perm-label').textContent"), '全自動');
});

test('執行中選「標準」，工作流連同標記一起收到，重新載入後選單還是「標準」；換回原本的設定，標記也拿掉；選下一則才生效的獨立審查，執行中的工作流什麼都不會收到', onPage, async () => {
  const data = { runs: [working()], providers: PROVIDERS };
  const p = await open(data, { hash: '#/run/a' });
  const inUse = async (q = p) => {
    await q.click('.composer .wf-btn');
    const on = await q.until("document.querySelector('.composer .flow-menu [aria-checked=true] .perm-item-title')?.textContent");
    await q.press('Escape');
    return on;
  };
  await choose(p, '.wf-btn', '標準');
  await p.until(`${patches} !== '[]'`);
  assert.deepEqual(JSON.parse(await p.at(patches)), [{ implement: { maxRounds: 2 }, plan: { enabled: false }, flow: 'standard' }]);
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(await inUse(), '標準');
  const again = await open({ ...data, runs: [await p.at('window.hub.runs[0]')] }, { hash: '#/run/a' });
  assert.equal(await inUse(again), '標準');
  await choose(again, '.wf-btn', '獨立審查');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(await inUse(again), '獨立審查');
  assert.equal(await again.at(patches), '[]');
  await choose(again, '.wf-btn', '自訂');
  assert.equal(await again.until(`${patches} !== '[]' && ${patches}`), '[{"flow":null}]');
});

test('送出前的預檢有錯誤時，「先不送，我去處理」開啟工作流設定並停在有問題的地方：供應商與模型到角色，路徑到資料夾或額外資料夾，其他到自己展開的預檢；原因寫在視窗裡，文字留著；只是提醒的「先不送」不開視窗，游標回到輸入框', onPage, async () => {
  const draft = { cwd: '/work/app', plan: stage, implement: stage, subagents: { enabled: true, allowed: ['codex'], maxDepth: 1, maxConcurrent: 2 }, assignment: { mode: 'manual' }, extraDirs: ['/lib'] };
  const data = { runs: [], providers: PROVIDERS, settings: { locale: 'zh-TW', theme: 'light', accent: '#3156c6', draft } };
  let p = await open(data);
  await p.until(`!!${BOX}`);
  await p.at(`${BOX}.focus()`);
  await p.type('改成表格');
  const found = async (checks, button, press = () => p.click('.note .row .btn')) => {
    // (By keyboard: a page just opened still moves the button about while its lists arrive.)
    await p.at(`window.hub.checks = ${JSON.stringify(checks)}; ${BOX}.focus()`);
    await p.press('Enter');
    assert.equal(await p.until("document.querySelector('.note .row .btn')?.textContent"), button);
    await press();
  };
  // The heading of the section the focus is in, whether that is in view, and what the window says.
  const at = "(() => { const h = document.activeElement.closest('.wf-modal .sect')?.querySelector('h4'); const v = document.querySelector('.wf-modal .dialog-body')?.getBoundingClientRect(); const r = h?.getBoundingClientRect(); return h && [(h.querySelector('span') ?? h).textContent, r.top >= v.top && r.bottom <= v.bottom, document.querySelector('.wf-modal .note.err').textContent]; })()";
  const section = "document.activeElement.closest('.sect').querySelector('.sect-in').textContent";
  const error = (area, message) => ({ level: 'error', area, message });
  const close = async () => {
    await p.press('Escape');
    await p.until("!document.querySelector('.wf-modal')");
    assert.equal(await p.at(`${BOX}.value`), '改成表格');
    assert.equal(await p.at("!!document.querySelector('.note.err')"), false);
    assert.match(await p.at("document.activeElement.closest('.composer') ? document.activeElement.className : ''"), /wf-(folder|summary)/, 'the note it came from is gone: the focus goes to the settings beside the box');
  };
  await found([{ level: 'ok', area: 'path', message: 'ok' }, error('provider', '實作：Codex 尚未登入')], '先不送，我去處理');
  assert.deepEqual(await p.until(at), ['計畫', true, '實作：Codex 尚未登入']);
  await close();
  await found([error('path', '工作資料夾不存在：/work/app')], '先不送，我去處理');
  assert.deepEqual(await p.until(at), ['工作資料夾', true, '工作資料夾不存在：/work/app']);
  assert.equal(await p.at('document.activeElement.value'), '/work/app');
  // Changed there: the reason goes.
  await p.type('2');
  await p.until("!document.querySelector('.wf-modal .note.err')");
  await close();
  await found([error('path', '找不到額外資料夾：/lib')], '先不送，我去處理');
  assert.deepEqual(await p.until(at), ['額外資料夾', true, '找不到額外資料夾：/lib']);
  assert.match(await p.at(section), /\/lib/);
  await close();
  await found([error('recovery', 'Aivenue 資料夾不能寫入：/data')], '先不送，我去處理');
  assert.deepEqual(await p.until(at), ['預檢與試跑', true, 'Aivenue 資料夾不能寫入：/data']);
  assert.match(await p.at(section), /Aivenue 資料夾不能寫入：\/data/);
  await close();
  for (const press of [undefined, async () => (await p.at("document.querySelector('.note .row .btn').focus()"), await p.press('Enter'))]) {
    await found([{ level: 'warn', area: 'path', ask: true, message: '另一段對話也在這個資料夾' }], '先不送', press);
    await p.until("!document.querySelector('.note .btn')");
    assert.equal(await p.at(`!!document.querySelector('.wf-modal') + ${BOX}.value`), 'false改成表格');
    assert.equal(await p.at(`document.activeElement === ${BOX}`), true, press ? 'by keyboard' : 'by mouse');
  }
  // The same in a side bar, where the controls beside the box are one.
  p = await open({ ...data, vscode: true }, { width: 290 });
  await p.until(`!!${BOX}`);
  await p.at(`${BOX}.focus()`);
  await p.type('改成表格');
  await found([error('path', '工作資料夾不存在：/work/app')], '先不送，我去處理');
  assert.deepEqual(await p.until(at), ['工作資料夾', true, '工作資料夾不存在：/work/app']);
  await close();
});

test('送出前的提醒還開著時改了文字、檔案或設定，就當作「先不送」：可以再送一次，送出的是畫面上的樣子；沒有改就「仍然送出」；檢查途中改過設定也不會照舊的開始，並說明沒有送出', onPage, async () => {
  const draft = { cwd: '/work/app', plan: { ...stage, enabled: false }, implement: stage, subagents: { enabled: false, allowed: [], maxDepth: 1, maxConcurrent: 2 }, assignment: { mode: 'manual' } };
  const checks = [{ level: 'warn', area: 'path', ask: true, message: '另一段對話也在這個資料夾' }];
  const SENT = "(({ params: { config: c } }) => [c.userText, c.permission ?? 'auto', c.isolation ?? 'none', c.attachments.map((a) => a.name).join()])(window.calls.filter((c) => c.method === 'workflows.start').at(-1))";
  const manual = (p) => choose(p, '.perm-btn', '手動核准');
  const isolated = async (p) => {
    await p.click('.perm-btn');
    await p.click('.perm-iso');
    await p.press('Escape');
  };
  const words = async (p) => {
    await p.at(`${BOX}.focus(); ${BOX}.setSelectionRange(99, 99)`);
    await p.type('，不要動 README');
  };
  const file = (p) => p.at(`(() => { const d = new DataTransfer(); d.items.add(new File(['x'], 'a.txt')); ${BOX}.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true })); })()`);
  const folder = (p) => p.click('.home-recent-btn');
  const asks = "!!document.querySelector('.note.warn .btn.danger')";
  for (const [hash, change, sent] of [
    ['#/new', undefined, ['改成表格', 'auto', 'none', '']],
    ['#/new', words, ['改成表格，不要動 README', 'auto', 'none', '']],
    ['#/new', file, ['改成表格', 'auto', 'none', 'a.txt']],
    ['#/new', manual, ['改成表格', 'ask', 'none', '']],
    ['#/new', folder, ['改成表格', 'auto', 'none', '']],
    ['#/run/a', isolated, ['改成表格', 'auto', 'worktree', '']],
  ]) {
    const p = await open({ runs: [chat('a', 'a'), chat('b', 'b', { cwd: '/work/other' })], providers: PROVIDERS, settings: { locale: 'zh-TW', theme: 'light', accent: '#3156c6', draft }, checks, next: chat('n', 'n') }, { hash });
    await p.until(`!!${BOX}`);
    await p.at(`${BOX}.focus()`);
    await p.type('改成表格');
    await p.press('Enter');
    await p.until(asks);
    if (change) {
      await change(p);
      await p.until(`!(${asks}) && !document.querySelector('.composer .send').disabled`);
      assert.equal(await p.at("window.calls.some((c) => c.method === 'workflows.start')"), false);
      await p.at(`${BOX}.focus()`);
      await p.press('Enter');
      await p.until(asks);
    }
    await p.click('.note.warn .btn.danger');
    await p.until("location.hash === '#/run/n'");
    assert.deepEqual(await p.at(SENT), sent);
    if (change === folder) assert.equal(await p.at("window.calls.find((c) => c.method === 'workflows.start').params.config.cwd"), '/work/other');
  }
  // Changed while it is still being checked: nothing starts with what was set before, whether there is something to ask or not.
  for (const found of [checks, []]) {
    const p = await open({ runs: [], providers: PROVIDERS, settings: { locale: 'zh-TW', theme: 'light', accent: '#3156c6', draft }, checks: found, next: chat('n', 'n') });
    await p.until(`!!${BOX}`);
    await p.at(`window.hold = ['workflows.preflight']; ${BOX}.focus()`);
    await p.type('改成表格');
    await p.press('Enter');
    await manual(p);
    await p.at('window.hold = []; window.go()');
    assert.match(await p.until(NOTE_HOME), /^這則訊息還沒有送出：預檢完成前，內容或設定改過了/);
    assert.equal(await p.at(`window.calls.some((c) => c.method === 'workflows.start') + ${BOX}.value`), 'false改成表格');
    await p.at(`${BOX}.focus()`);
    await p.press('Enter');
    if (found.length) await p.click('.note.warn .btn.danger');
    await p.until("location.hash === '#/run/n'");
    assert.deepEqual(await p.at(SENT), ['改成表格', 'ask', 'none', '']);
  }
});

test('送出後在預檢途中離開，預檢發現問題就不送：回來時寫明沒有送出和發現了什麼，文字還在；再送一次或關掉就消失', onPage, async () => {
  const checks = [{ level: 'warn', area: 'path', ask: true, message: '另一段對話也在這個資料夾' }];
  const p = await open({ runs: [chat('a', 'a'), chat('b', 'b')], providers: PROVIDERS, checks, next: chat('n', 'n') }, { hash: '#/run/a' });
  const go = async (id) => {
    await p.at(`location.hash = '#/run/${id}'`);
    await p.until(`document.querySelector('.title-text')?.textContent === '${id}'`);
  };
  await p.at(`window.hold = ['workflows.preflight']; ${BOX}.focus()`);
  await p.type('接著做');
  await p.press('Enter');
  await p.until("window.calls.some((c) => c.method === 'workflows.preflight')");
  await go('b');
  await p.at('window.hold = []; window.go()');
  await go('a');
  assert.match(await p.until(NOTE), /^這則訊息還沒有送出：預檢發現以下問題，而你離開了這個頁面。.*另一段對話也在這個資料夾/);
  assert.equal(await p.at(`window.calls.some((c) => c.method === 'workflows.start') + ${BOX}.value`), 'false接著做');
  await go('b');
  assert.equal(await p.at(`!!${NOTE}`), false, 'another conversation');
  await go('a');
  await p.at(`${BOX}.focus()`);
  await p.press('Enter');
  await p.until("!!document.querySelector('.note.warn .btn.danger')");
  assert.equal(await p.at(`!!${NOTE}`), false, 'sent again: the question itself');
  // Left with the question open: the same; and it can be closed.
  await go('b');
  await go('a');
  await p.until(NOTE);
  await p.click('.dock .note.err .icon-btn');
  await p.until(`!${NOTE}`);
});

test('角色用的帳號已經移除時，工作流設定照實寫出來，不會顯示成清單的第一家；改選第一家也選得了', onPage, async () => {
  const draft = { cwd: '/work/app', plan: { ...stage, enabled: false }, implement: { ...stage, author: { provider: 'codex~work' } }, subagents: { enabled: false, allowed: [], maxDepth: 1, maxConcurrent: 2 }, assignment: { mode: 'manual' } };
  const p = await open({ runs: [], providers: PROVIDERS, settings: { locale: 'zh-TW', theme: 'light', accent: '#3156c6', draft } });
  await p.click('.composer .wf-folder');
  const chosen = "(() => { const s = document.querySelector('.wf-modal .role-pick select'); return s && [s.value, s.selectedOptions[0].textContent, s.options.length]; })()";
  assert.deepEqual(await p.until(chosen), ['codex~work', 'codex~work · 已移除', 3]);
  await p.at("(() => { const s = document.querySelector('.wf-modal .role-pick select'); s.value = 'claude'; s.dispatchEvent(new Event('change', { bubbles: true })); })()");
  assert.deepEqual(await p.until(`(${chosen})[2] === 2 && ${chosen}`), ['claude', 'Claude Code', 2]);
});

test('還沒選顧問時，選單寫「未選擇」，不會顯示成清單的第一家；第一家也選得了', onPage, async () => {
  const draft = { cwd: '/work/app', plan: { ...stage, enabled: false }, implement: stage, subagents: { enabled: false, allowed: [], maxDepth: 1, maxConcurrent: 2 }, assignment: { mode: 'manual' }, advisor: { mode: 'cross' } };
  const p = await open({ runs: [], providers: PROVIDERS, settings: { locale: 'zh-TW', theme: 'light', accent: '#3156c6', draft } });
  await p.click('.composer .adv-btn');
  const chosen = "(() => { const s = document.querySelector('.adv-menu .role-pick select'); return s && [s.value, s.selectedOptions[0].textContent, s.options.length]; })()";
  assert.deepEqual(await p.until(chosen), ['', '未選擇', 3]);
  await p.at("(() => { const s = document.querySelector('.adv-menu .role-pick select'); s.value = 'claude'; s.dispatchEvent(new Event('change', { bubbles: true })); })()");
  assert.deepEqual(await p.until(`(${chosen})[2] === 2 && ${chosen}`), ['claude', 'Claude Code', 2]);
});

test('存成或刪除常用組合時檔案讀不到：視窗裡寫出原因，打好的名稱和原本的組合都還在；再按一次成功，那行字就不見', onPage, async () => {
  const p = await open({ runs: [], providers: PROVIDERS });
  await p.click('.composer .wf-folder');
  await p.click('.wf-modal input[aria-label="組合名稱"]');
  await p.type('Claude 寫');
  const said = "document.querySelector('.wf-modal [role=alert]')?.textContent";
  const names = "[...document.querySelectorAll('.wf-modal .preset .chip-btn')].map((b) => b.textContent.trim()).join()";
  const typed = "document.querySelector('.wf-modal input[aria-label=\"組合名稱\"]').value";
  const press = (label) => p.at(`[...document.querySelectorAll('.wf-modal button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent).trim() === '${label}').click()`);
  await p.at("window.refuse = '現在讀不到 presets.json'");
  await press('存成組合');
  assert.equal(await p.until(said), '現在讀不到 presets.json');
  assert.deepEqual([await p.at(typed), await p.at(names)], ['Claude 寫', '']);
  await p.at("window.refuse = ''");
  await press('存成組合');
  await p.until(`${names} === 'Claude 寫' && !(${said}) && ${typed} === ''`);
  await p.at("window.refuse = '還是讀不到'");
  await press('刪除組合「Claude 寫」');
  assert.equal(await p.until(said), '還是讀不到');
  assert.equal(await p.at(names), 'Claude 寫');
  await p.at("window.refuse = ''");
  await press('刪除組合「Claude 寫」');
  await p.until(`${names} === '' && !(${said})`);
});

test('工作流設定視窗標出用著的常用組合，這時「自訂」可以選，選了就換回原本的設定', onPage, async () => {
  const own = { cwd: '/work/app', plan: stage, implement: { ...stage, author: { provider: 'claude' } }, subagents: { enabled: false, allowed: [], maxDepth: 1, maxConcurrent: 2 }, assignment: { mode: 'manual' }, permission: 'auto' };
  const { cwd: _cwd, ...config } = { ...own, plan: { ...stage, enabled: false }, implement: stage };
  const p = await open({ runs: [], providers: PROVIDERS, presets: [{ id: '17', name: '快速修改', config }], settings: { locale: 'zh-TW', theme: 'light', accent: '#3156c6', draft: own } });
  await p.click('.composer .wf-folder');
  const now = "[...document.querySelectorAll('.wf-modal .flow-radio [aria-checked=true], .wf-modal .preset [aria-pressed=true]')].map((b) => b.textContent.trim()).join()";
  await p.until(`document.querySelector('.wf-modal .preset .chip-btn') && ${now} === '自訂'`);
  await p.at("document.querySelector('.wf-modal .preset .chip-btn').click()");
  await p.until(`${now} === '快速修改'`);
  await p.at("[...document.querySelectorAll('.wf-modal .flow-radio [role=radio]')].find((b) => b.textContent.trim() === '自訂').click()");
  await p.until(`${now} === '自訂'`);
  assert.deepEqual(await p.at('(({ plan, implement }) => [plan.enabled, implement.author.provider])(window.hub.settings.draft)'), [true, 'claude']);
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

test('從工作面板開的視窗關掉時，那一列已經不在（檔案還原了、agent 停下了），焦點到接替它位置的那一列；都沒有了就到面板的按鈕，面板也收起來了就到開啟它的按鈕', onPage, async () => {
  const agent = { id: 'main', workflowId: 'a', role: 'executor', provider: 'codex', stage: 'implement', round: 1, depth: 0, status: 'running', task: '', startedAt: NOW, stats: { events: 0, tools: 0, commands: 0, filesChanged: [] } };
  const run = (o) => chat('a', 'a', { run: { changes: {}, outputs: ['a.js', 'b.js', 'c.js'].map((x) => file(x, 'modified')), ...o } });
  const at = "(document.activeElement.querySelector('.wp-name')?.textContent ?? document.activeElement.getAttribute('aria-label') ?? document.activeElement.tagName)";
  const rows = "[...document.querySelectorAll('.wp-row .wp-name')].map((e) => e.textContent).join()";
  /** Opens the row's window by keyboard. */
  const opened = async (p, name) => {
    await p.until(`${rows}.split(',').includes('${name}')`);
    await p.at(`[...document.querySelectorAll('.wp-row')].find((e) => e.querySelector('.wp-name').textContent === '${name}').focus()`);
    await p.press('Enter');
    await p.until("!!document.activeElement.closest('.dialog')");
  };
  /** These files are restored, the others are as the message left them. */
  const taken = (p, ...names) => p.at(`window.show('a', { outputs: window.hub.runs[0].outputs.map((o) => ({ ...o, restore: ${JSON.stringify(names)}.includes(o.path) ? 'done' : 'can' })) })`);
  const closed = async (p) => {
    await p.press('Escape');
    await p.until("!document.querySelector('.dialog')");
    return p.at(at);
  };
  let p = await open({ runs: [run()], files: {} }, { hash: '#/run/a', width: 1440 });
  await opened(p, 'b.js');
  await taken(p, 'b.js');
  await p.until(`${rows} === 'a.js,c.js'`);
  assert.equal(await closed(p), 'c.js', 'the next one');
  await opened(p, 'c.js');
  await taken(p, 'b.js', 'c.js');
  await p.until(`${rows} === 'a.js'`);
  assert.equal(await closed(p), 'a.js', 'the one before the last');
  await opened(p, 'a.js');
  await taken(p, 'a.js', 'b.js', 'c.js');
  // (Nothing left to show, and the user never chose to have the panel open: it goes by itself.)
  await p.until("!document.querySelector('.work-panel')");
  assert.equal(await closed(p), '工作面板');
  // Undone while the window was open: back to its own row.
  await taken(p);
  await opened(p, 'b.js');
  await taken(p, 'b.js');
  await p.until(`${rows} === 'a.js,c.js'`);
  await taken(p);
  await p.until(`${rows} === 'a.js,b.js,c.js'`);
  assert.equal(await closed(p), 'b.js');
  // Over the chat in a narrow window it stays open: the focus stays in it.
  await p.width(900);
  await p.click('[aria-label="工作面板"]');
  await opened(p, 'a.js');
  await taken(p, 'a.js', 'b.js', 'c.js');
  await p.until(`${rows} === ''`);
  assert.equal(await closed(p), '收起工作面板');

  // An agent's window, and the agent stops meanwhile.
  p = await open({ runs: [run({ ...LIVE, agents: { main: agent } })], files: {}, providers: PROVIDERS }, { hash: '#/run/a', width: 1440 });
  await opened(p, '實作');
  await p.at(`window.show('a', { agents: { main: ${JSON.stringify({ ...agent, status: 'cancelled', endedAt: NOW })} } })`);
  await p.until(`${rows} === 'a.js,b.js,c.js'`);
  assert.equal(await closed(p), 'c.js');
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
