// Acceptance in a real VS Code (Windows, or Linux with X11), with the extension as it is published: the .vsix installs and
// runs; a second window in which Aivenue was never opened hears of what waits, and only the window used last shows the
// message; the side bar; every window closed, the shared hub ends.
//   node vscode-live-check.mjs <aivenue.vsix> <out dir> [<expected build commit>]
// VS Code gets a throwaway profile (user data, extensions) and Aivenue a data folder of its own, both under <out dir>; the
// only agent is the stand-in (stand-in.cjs): no CLI, no model. The user's own VS Code and ~/.aivenue are not touched and may
// stay open. Two windows come to the front for about a minute: do not use the keyboard meanwhile.
// CODE: the `code` command when it is not on PATH (Linux) or not in its usual folder (Windows).
// Prints PASS / FAIL lines, writes pictures; exits 1 on a FAIL. Ends what it started itself.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { alive, config, notes, prepareHome, report, sleep, until, win, workFolder } from './lib/hub.mjs';
import { prepareOutDir } from './out-dir.mjs';

const [vsix, outArg, commit] = process.argv.slice(2);
if (!vsix || !outArg) {
  console.error('usage: node vscode-live-check.mjs <aivenue.vsix> <out dir> [<expected build commit>]');
  process.exit(2);
}
const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = prepareOutDir(outArg, path.resolve(here, '..', '..'));
const PORT = Number(process.env.ACC_PORT || 9241);
const r = report();
const { say } = r;
const [ud, ext, HOME] = ['vscode-user', 'vscode-ext', 'aivenue-home'].map((d) => path.join(OUT, d));
for (const d of [path.join(ud, 'User'), ext]) fs.mkdirSync(d, { recursive: true });
// No telemetry prompt, welcome page, workspace-trust dialog or Copilot sign-in: each would take the keys meant for the palette.
fs.writeFileSync(path.join(ud, 'User', 'settings.json'), JSON.stringify({ 'security.workspace.trust.enabled': false, 'workbench.startupEditor': 'none', 'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'extensions.autoUpdate': false, 'chat.disableAIFeatures': true }));
prepareHome(HOME, { locale: 'zh-TW', checkUpdates: false });
const NAME = '驗收：推送前先問我';
const proj = {
  A: workFolder(path.join(OUT, 'projA'), [[['say', '準備推送'], ['write', 'made.txt', 'one\n'], ['tool', 'confirm_external_action', { kind: 'push', target: 'origin main', details: 'git push origin main (secret-word)' }], ['submit', '推送完成']]]),
  B: path.join(OUT, 'projB'),
};
fs.mkdirSync(proj.B);

const env = { ...process.env, AIVENUE_HOME: HOME, AIVENUE_HUB_GRACE_MS: '8000' };
delete env.ELECTRON_RUN_AS_NODE;
const CODE = process.env.CODE || (win ? path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Microsoft VS Code', 'bin', 'code.cmd') : 'code');
const own = ['--user-data-dir', ud, '--extensions-dir', ext];
/** The `code` command. (cmd /s /c "<line>" drops the outer quotes only: the paths in the line keep theirs.) */
const code = (args) => (win ? spawnSync('cmd.exe', ['/d', '/s', '/c', `""${CODE}" ${[...own, ...args].map((a) => `"${a}"`).join(' ')}"`], { env, encoding: 'utf8', windowsVerbatimArguments: true, windowsHide: true, timeout: 120_000 }) : spawnSync(CODE, [...own, ...args], { env, encoding: 'utf8', timeout: 120_000 }));
/** [pid, command] of every process whose command names all of these (Windows: in whatever case). */
function running(...parts) {
  const plain = (s) => (win ? s.toLowerCase() : s);
  const rows = win
    ? spawnSync('powershell.exe', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine } | ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }'], { encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 26 }).stdout
    : execFileSync('ps', ['-ww', '-eo', 'pid=,args='], { encoding: 'utf8' });
  return rows.split(/\r?\n/).map((l) => /^\s*(\d+) (.*)$/.exec(l)).filter((m) => m && parts.every((p) => plain(m[2]).includes(plain(p))) && Number(m[1]) !== process.pid).map((m) => [Number(m[1]), m[2]]);
}
const hubs = () => running('hub.cjs', ext).map(([pid]) => pid);

// ---------- VS Code's windows through their debugging port ----------
const targets = async () => (await fetch(`http://127.0.0.1:${PORT}/json/list`).catch(() => undefined))?.json() ?? [];
async function cdp(url) {
  const ws = new WebSocket(url);
  const pending = new Map();
  const contexts = [];
  let id = 0;
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.method === 'Runtime.executionContextCreated') contexts.push(d.params.context.id);
    pending.get(d.id)?.(d.result ?? {});
    pending.delete(d.id);
  };
  await new Promise((ok, no) => ((ws.onopen = ok), (ws.onerror = no)));
  const send = (method, params = {}) => new Promise((ok) => (pending.set(++id, ok), ws.send(JSON.stringify({ id, method, params }))));
  /** The value of an expression in the page (or one of its frames). */
  const read = async (expression, contextId) => (await send('Runtime.evaluate', { expression, contextId, awaitPromise: true, returnByValue: true })).result?.value;
  return { send, read, contexts, close: () => ws.close() };
}
const key = async (w, k, vk) => {
  for (const type of ['rawKeyDown', 'keyUp']) await w.send('Input.dispatchKeyEvent', { type, key: k, code: k, windowsVirtualKeyCode: vk });
};
/** A window of ours, by the folder it opened. */
const windowOf = async (dir) => {
  const t = await until(async () => (await targets()).find((x) => x.type === 'page' && x.url.includes('workbench') && x.title.includes(path.basename(dir))), 90_000, 1000);
  if (!t) throw new Error(`no VS Code window for ${path.basename(dir)}`);
  return cdp(t.webSocketDebuggerUrl);
};
/** The window to the front, as the user does it. */
async function front(w, dir) {
  await w.send('Page.bringToFront');
  if (!win) {
    const xprop = (...a) => spawnSync('xprop', a, { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C.UTF-8' } }).stdout ?? '';
    const x = (xprop('-root', '_NET_CLIENT_LIST').split('#')[1] ?? '').split(',').map((s) => s.trim()).find((id) => id && xprop('-id', id, '_NET_WM_NAME').includes(path.basename(dir)));
    if (x) spawnSync('python3', [path.join(here, 'lib', 'x11.py'), 'activate', x]);
  }
  return until(() => w.read('document.hasFocus()'), 5000);
}
/** A command from the window's palette. */
async function command(w, text) {
  await key(w, 'Escape', 27);
  await sleep(300);
  await key(w, 'F1', 112);
  await until(() => w.read(`!!document.querySelector('.quick-input-widget:not([style*="display: none"]) input')`), 5000);
  await sleep(500);
  await w.send('Input.insertText', { text });
  await sleep(1500);
  await key(w, 'Enter', 13);
}
/** Aivenue's page in one of the windows (its editor tab or its side bar), by the window's project. */
async function pageIn(dir) {
  for (const t of (await targets()).filter((x) => x.type === 'iframe' && x.url.startsWith('vscode-webview://'))) {
    const f = await cdp(t.webSocketDebuggerUrl).catch(() => undefined);
    if (!f) continue;
    await f.send('Runtime.enable');
    await sleep(500);
    for (const c of f.contexts) {
      if (!(await f.read('!!window.__AIVENUE__?.wsUrl', c))) continue;
      const read = (e) => f.read(e, c);
      await read(`(async () => {
        if (window.__acc) return;
        const ws = new WebSocket(window.__AIVENUE__.wsUrl), wait = new Map();
        await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
        let n = 0;
        ws.onmessage = (m) => { const d = JSON.parse(m.data); wait.get(d.id)?.(d); wait.delete(d.id); };
        window.__acc = (method, params) => new Promise((r) => { const id = 9000 + ++n; wait.set(id, r); ws.send(JSON.stringify({ id, method, params, op: 'acc-' + Date.now() + '-' + n })); });
      })()`);
      const call = async (method, params = {}) => {
        const d = await read(`window.__acc(${JSON.stringify(method)}, ${JSON.stringify(params)})`);
        if (d?.error) throw new Error(d.error);
        return d?.result;
      };
      const info = await call('host.info').catch(() => undefined);
      if (info && path.resolve(info.defaultCwd).toLowerCase() === path.resolve(dir).toLowerCase()) return { read, call, info };
    }
    f.close();
  }
  return undefined;
}
const statusBar = (w) => w.read(`[...document.querySelectorAll('.statusbar-item')].map((e) => e.textContent.trim()).find((t) => t.startsWith('Aivenue')) ?? ''`);
const messages = (w) => w.read(`[...document.querySelectorAll('.notification-toast .notification-list-item-message')].map((e) => e.textContent)`).then((v) => v ?? []);
const shot = async (w, name) => {
  const { data } = await w.send('Page.captureScreenshot', { format: 'png' });
  if (data) fs.writeFileSync(path.join(OUT, `${name}.png`), Buffer.from(data, 'base64'));
};

let A;
let B;
try {
  const version = code(['--version']);
  if (version.status !== 0) throw new Error(`"${CODE} --version" does not work: ${version.error?.message ?? version.stderr}. Set CODE to VS Code's command`);
  console.log(`VS Code ${version.stdout.split(/\r?\n/)[0]}`);
  const inst = code(['--install-extension', path.resolve(vsix), '--force']);
  say(inst.status === 0, 'the .vsix installs', inst.status ? (inst.stdout + inst.stderr).trim().slice(-300) : '');
  const args = [...own, `--remote-debugging-port=${PORT}`, '--new-window', '--disable-workspace-trust', proj.A];
  // (Windows: the program itself, for `code.cmd` would wait for it.)
  spawn(win ? path.join(path.dirname(CODE), '..', 'Code.exe') : CODE, args, { env, detached: true, stdio: 'ignore' }).unref();
  A = await windowOf(proj.A);
  code(['--new-window', '--disable-workspace-trust', proj.B]);
  B = await windowOf(proj.B);
  say(await until(async () => (await statusBar(A)) === 'Aivenue' && (await statusBar(B)) === 'Aivenue', 30_000), 'both windows have 「Aivenue」 in the status bar');

  await front(A, proj.A);
  await command(A, 'aivenue.openInEditor');
  const page = await until(() => pageIn(proj.A), 60_000, 1500);
  if (!page) throw new Error('Aivenue does not open in window A');
  say(!commit || String(page.info.build).startsWith(commit.slice(0, 7)), 'it is the expected build', `${page.info.version}, ${page.info.build}`);
  const served = hubs();
  say(served.length === 1, 'it started one background service', served.join(', '));
  await sleep(6000); // window B looks for a running hub every 5 seconds

  // Something waits while the user is in the other window, where Aivenue was never opened.
  if (!(await front(B, proj.B))) console.log('  (window B did not get the keyboard: something else on this desktop keeps it)');
  await sleep(1000);
  const id = await page.call('workflows.start', { config: config(proj.A, NAME) });
  const run = () => page.call('workflows.get', { id });
  if (!(await until(async () => (await run()).approvals?.length, 30_000))) throw new Error('the workflow asks for nothing');
  const told = await until(async () => (await messages(B)).find((m) => m.includes(NAME)), 8000);
  say(told === `等你核准 · ${NAME}`, 'the window used last shows the message', told ?? 'none');
  say(!/secret-word|git push/.test(told ?? ''), 'with nothing of the command in it');
  say(!(await messages(A)).some((m) => m.includes(NAME)), 'the other window does not');
  say(await until(async () => [await statusBar(A), await statusBar(B)].every((t) => t === 'Aivenue：1 段等你處理'), 8000), 'both status bars say how many wait', `${await statusBar(A)} | ${await statusBar(B)}`);
  await shot(B, 'message-in-B');

  // 「前往」 opens Aivenue there, in the side bar, at that conversation.
  await B.read(`[...document.querySelectorAll('.notification-toast .monaco-button')].find((b) => b.textContent.trim() === '前往')?.click()`);
  const side = await until(() => pageIn(proj.B), 60_000, 1500);
  if (!side) throw new Error('「前往」 does not open Aivenue in window B');
  say(await until(() => side.read(`location.hash === '#/run/${id}' && document.body.innerText.includes('origin main')`), 10_000), '「前往」 opens that conversation in this window, with its approval');
  const [wide, width] = (await side.read('[document.documentElement.scrollWidth, innerWidth]')) ?? [];
  say(wide <= width, 'the side bar does not scroll sideways', `${width} px`);
  say(hubs().join() === served.join(), 'both windows use the one background service');
  await shot(B, 'side-bar-in-B');
  await side.call('workflows.approve', { id, approvalId: (await run()).approvals[0].id, decision: 'allow' });
  say(await until(async () => (await run()).status === 'completed', 20_000), 'allowed there, the workflow completes');
  say(await until(async () => [await statusBar(A), await statusBar(B)].every((t) => t === 'Aivenue'), 8000), 'the status bars are plain again', `${await statusBar(A)} | ${await statusBar(B)}`);
  say(notes(proj.A).filter((n) => n.turn).length === 1, 'its agent ran once');
  await shot(B, 'done-in-B');

  for (const [w, dir] of [[A, proj.A], [B, proj.B]]) {
    await front(w, dir);
    await command(w, 'workbench.action.closeWindow');
  }
  const [hub] = served;
  say(!!hub && (await until(() => !alive(hub), 40_000, 1000)), 'with every window closed, the background service ends', hub);
  say(!fs.existsSync(path.join(HOME, 'vscode-hub.json')), 'and leaves no address behind');
  const keys = path.join(HOME, 'tmp-vscode');
  say(fs.existsSync(keys) && !fs.readdirSync(keys).length, 'nor a file with keys');
} catch (e) {
  say(false, 'the check ran to its end', e.message);
  if (A) await shot(A, 'A-at-the-end').catch(() => undefined);
  if (B) await shot(B, 'B-at-the-end').catch(() => undefined);
}
for (const [pid] of running(ud).concat(hubs().map((p) => [p]))) {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // gone
  }
}
process.exit(r.fails ? 1 : 0);
