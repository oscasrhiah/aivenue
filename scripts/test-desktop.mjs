// The desktop app's own shell (packages/desktop/src/main.ts) with stand-ins for Electron and the hub: what it does with the
// window, the taskbar and the system's notifications. The page and the hub have their own tests.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { test } from './lib/test-shard.mjs';

const bundled = await build({
  entryPoints: ['packages/desktop/src/main.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
  logLevel: 'silent',
  plugins: [
    {
      name: 'stand-ins',
      setup(b) {
        b.onResolve({ filter: /^(electron|@aivenue\/core)$/ }, (a) => ({ path: a.path, namespace: 'stand-in' }));
        b.onLoad({ filter: /.*/, namespace: 'stand-in' }, (a) => ({ contents: `module.exports = globalThis.__desktop[${JSON.stringify(a.path)}];`, loader: 'js' }));
      },
    },
  ],
});

/** The app, started. `did`: what it asked of the system, in order; `question`: what the hub answers when the window is to close. */
async function start(o = {}) {
  const d = { did: [], notes: [], asked: [], question: undefined };
  const app = Object.assign(new EventEmitter(), {
    setAppUserModelId: (id) => d.did.push(`id ${id}`),
    requestSingleInstanceLock: () => true,
    whenReady: async () => undefined,
    getVersion: () => '0.4.3',
    getName: () => 'Aivenue',
    // As Electron does it: the windows close (without window-all-closed), then will-quit may still hold it up. While that
    // goes on, and until what it set off at once is over, another quit() does nothing.
    quit: () => {
      if (d.quitting) return;
      d.quitting = true;
      setImmediate(() => (d.quitting = false));
      app.emit('before-quit');
      if (d.win && !d.win.gone && !d.win.close(true)) return;
      let kept = false;
      app.emit('will-quit', { preventDefault: () => (kept = true) });
      if (!kept) d.did.push('quit');
    },
    // (It starts once this one has ended.)
    relaunch: (o) => d.did.push(['start again', o?.execPath].filter(Boolean).join(': ')),
  });
  class BrowserWindow extends EventEmitter {
    focused = true;
    constructor() {
      super();
      d.win = this;
      this.webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler() {}, executeJavaScript: async (js) => void d.did.push(js) });
    }
    async loadURL() {}
    alive() {
      if (this.gone) throw new Error('Object has been destroyed');
    }
    isDestroyed = () => !!this.gone;
    isFocused = () => (this.alive(), this.focused);
    isMinimized = () => (this.alive(), !!this.minimized);
    restore() {
      this.minimized = false;
    }
    focus() {
      this.alive();
      this.focused = true;
      d.did.push('focus');
      this.emit('focus');
    }
    flashFrame(on) {
      this.alive();
      d.did.push(`flash ${on}`);
    }
    close(quitting) {
      let kept = false;
      this.emit('close', { preventDefault: () => (kept = true) });
      if (kept) return false;
      this.gone = true;
      this.emit('closed');
      if (!quitting) app.emit('window-all-closed');
      return true;
    }
  }
  class Notification extends EventEmitter {
    static isSupported = () => o.notifications !== false;
    constructor(n) {
      super();
      this.n = n;
    }
    show() {
      d.notes.push(this);
    }
    close() {
      d.notes = d.notes.filter((x) => x !== this);
    }
  }
  globalThis.__desktop = {
    electron: {
      app,
      BrowserWindow,
      Notification,
      dialog: { showMessageBox: (_w, q) => new Promise((resolve, reject) => d.asked.push({ q, press: (response) => resolve({ response }), fail: reject })), showErrorBox: (_t, m) => assert.fail(m) },
      Menu: { setApplicationMenu() {} },
      nativeTheme: { shouldUseDarkColors: false },
      safeStorage: { isEncryptionAvailable: () => false },
      shell: {},
    },
    '@aivenue/core': {
      startHub: async ({ hooks }) => ((d.hooks = hooks), { url: 'http://x', uiUrl: 'http://x/', closeQuestion: () => d.question, close: async () => (d.did.push('hub closed'), d.closing) }),
    },
  };
  new Function('require', 'module', 'exports', '__dirname', bundled.outputFiles[0].text)(createRequire(import.meta.url), { exports: {} }, {}, 'dist');
  await tick();
  assert.ok(d.win, 'the window is there');
  d.app = app;
  return d;
}
const tick = () => new Promise((r) => setTimeout(r, 10));
const notice = (id, title, text) => ({ id, threadId: `t-${title}`, title, kind: 'approval', text });

test('桌面版：視窗不在最前面時，工作列閃爍並顯示系統通知，內容只有對話名稱和狀態；按了就把視窗帶到前面、開啟那段對話；視窗在最前面時都沒有', async () => {
  const d = await start();
  const { appId } = JSON.parse(fs.readFileSync('packages/desktop/package.json', 'utf8')).build;
  assert.deepEqual(d.did, process.platform === 'win32' ? [`id ${appId}`] : [], 'Windows knows it by the id of its installer');
  d.hooks.notify(notice('r1', '登入流程', '等你核准'));
  assert.deepEqual([d.did.includes('flash true'), d.notes.length], [false, 0], 'the user sees it');
  d.did.length = 0;
  Object.assign(d.win, { focused: false, minimized: true });
  d.hooks.notify(notice('r1', '登入流程', '等你核准'));
  d.hooks.notify(notice('r2', '匯出', '已完成'));
  // The same conversation again: its newest state only.
  d.hooks.notify(notice('r3', '登入流程', '失敗'));
  assert.deepEqual(d.notes.map((x) => x.n), [{ title: '匯出', body: '已完成' }, { title: '登入流程', body: '失敗' }]);
  assert.deepEqual(d.did, ['flash true', 'flash true', 'flash true']);
  d.did.length = 0;
  d.notes[1].emit('click');
  assert.deepEqual([d.win.minimized, d.did], [false, ['focus', 'flash false', 'location.hash = "#/run/r3"']]);
  // Back in front: what they said is on the page.
  assert.equal(d.notes.length, 0);
});

test('桌面版：系統不能顯示通知時照樣閃爍；視窗關閉後才發生的事不出錯，留著的通知也收掉', async () => {
  let d = await start({ notifications: false });
  d.win.focused = false;
  d.did.length = 0;
  d.hooks.notify(notice('r1', '登入流程', '等你核准'));
  assert.deepEqual([d.did, d.notes], [['flash true'], []]);
  d = await start();
  d.win.focused = false;
  d.hooks.notify(notice('r1', '登入流程', '等你核准'));
  const [left] = d.notes;
  d.win.close();
  assert.equal(d.notes.length, 0);
  // Agents are still being stopped: a workflow may end now, and the old notification be clicked.
  d.hooks.notify(notice('r2', '匯出', '已完成'));
  left.emit('click');
  d.app.emit('second-instance');
  assert.equal(d.notes.length, 0);
});

test('桌面版：有工作流在執行時，關閉視窗先問一次；取消就留著，按關閉才停；沒有在執行的不問；關機、登出、被要求結束，或問不出來時都不擋', async () => {
  const question = { message: '還有 2 個工作流在執行', detail: '…', buttons: ['關閉', '取消'] };
  let d = await start();
  d.win.close();
  await tick();
  assert.deepEqual([d.asked.length, d.did.slice(-2)], [0, ['hub closed', 'quit']]);

  d = await start();
  d.question = question;
  d.win.close();
  // Pressed again while it is open.
  d.win.close();
  assert.equal(d.asked.length, 1);
  const { message, buttons, cancelId, defaultId } = d.asked[0].q;
  assert.deepEqual([message, buttons, buttons[cancelId], buttons[defaultId]], [question.message, question.buttons, '取消', '取消']);
  d.asked[0].press(cancelId);
  await tick();
  assert.deepEqual([d.win.gone, d.did.includes('hub closed')], [undefined, false]);
  d.win.close();
  d.asked[1].press(0);
  await tick();
  assert.deepEqual([d.win.gone, d.asked.length, d.did.slice(-2)], [true, 2, ['hub closed', 'quit']]);

  // The system logs out or shuts down, a signal or the app itself quits: never held up. Nor by a question that cannot be shown.
  for (const [who, what] of [['win', 'session-end'], ['app', 'before-quit']]) {
    d = await start();
    d.question = question;
    d[who].emit(what);
    if (who === 'win') assert.equal(d.did.at(-1), 'hub closed', 'Windows gives no other chance to save');
    d.win.close();
    assert.deepEqual([d.win.gone, d.asked.length, d.did.filter((x) => x === 'hub closed').length], [true, 0, 1], what);
  }
  // Ctrl+C, a kill or a logout: Electron closes the window itself, without window-all-closed. The hub closes first all the
  // same (its agents end, the files with keys go); asked once more meanwhile, the app goes at once.
  d = await start();
  d.question = question;
  let over;
  d.closing = new Promise((r) => (over = r));
  d.app.quit();
  await tick();
  assert.deepEqual([d.win.gone, d.asked.length, d.did.slice(-1)], [true, 0, ['hub closed']]);
  over();
  await tick();
  assert.deepEqual(d.did.slice(-2), ['hub closed', 'quit']);
  d = await start();
  d.closing = new Promise(() => undefined);
  d.app.quit();
  await tick();
  d.app.quit();
  assert.deepEqual(d.did.slice(-2), ['hub closed', 'quit']);
  d = await start();
  d.question = question;
  d.win.close();
  d.asked[0].fail(new Error('no dialog'));
  await tick();
  assert.equal(d.win.gone, true);
});

test('桌面版：剛關閉、還在等 agent 的 CLI 結束時又開一次：收尾完就重新開啟，按幾次都只開一個；免安裝版開的是它自己的檔案；視窗還在時只是帶到前面', async () => {
  const own = process.env.PORTABLE_EXECUTABLE_FILE;
  try {
    for (const portable of [undefined, 'D:\\tools\\Aivenue-portable.exe']) {
      if (portable) process.env.PORTABLE_EXECUTABLE_FILE = portable;
      else delete process.env.PORTABLE_EXECUTABLE_FILE;
      const d = await start();
      d.did.length = 0;
      d.app.emit('second-instance');
      assert.deepEqual(d.did, ['focus', 'flash false']);
      let over;
      d.closing = new Promise((r) => (over = r));
      d.win.close();
      await tick();
      // The icon clicked twice: each new process finds this one still there, tells it, and ends.
      d.app.emit('second-instance');
      d.app.emit('second-instance');
      await tick();
      assert.deepEqual(d.did.slice(2), ['hub closed'], 'not before this one is done');
      over();
      await tick();
      assert.deepEqual(d.did.slice(2), ['hub closed', portable ? `start again: ${portable}` : 'start again', 'quit']);
    }
  } finally {
    if (own === undefined) delete process.env.PORTABLE_EXECUTABLE_FILE;
    else process.env.PORTABLE_EXECUTABLE_FILE = own;
  }
});
