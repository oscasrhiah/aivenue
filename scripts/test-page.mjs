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
  window.push = (topic, d) => setTimeout(() => socket.onmessage({ data: JSON.stringify({ push: { topic, data: d } }) }));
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
    'providers.list': () => data.providers ?? [],
    'providers.models': () => [],
    'presets.list': () => [],
    'workflows.list': lists,
    'workflows.get': ({ id }) => data.runs.find((r) => r.id === id),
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

const KEYS = { Tab: 9, Enter: 13, Escape: 27, ArrowDown: 40, F2: 113 };
let pages = 0;
/** The page at `hash` in a window `width` wide, on a stand-in hub with `data`. */
async function open(data, { width = 1300, hash = '#/new' } = {}) {
  const { cdp } = await start();
  const file = path.join(dir, `page-${++pages}.html`);
  const json = JSON.stringify({ settings: { locale: 'zh-TW', theme: 'light', accent: '#3156c6' }, ...data }).replace(/</g, '\\u003c');
  fs.writeFileSync(file, `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="page.css"></head><body><div id="root"></div><script>${data.vscode ? "window.__AIVENUE__={host:'vscode'};" : ''}(${standInHub})(${json})</script><script src="page.js"></script></body></html>`);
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
        for (const type of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: KEYS[key], modifiers: k === key ? 0 : 8, ...(type === 'keyDown' && key === 'Enter' ? { text: '\r' } : {}) });
      }
    },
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
