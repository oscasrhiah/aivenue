// Acceptance on X11, in the packaged app: it says outside its window that something waits for the user or is done, and it
// asks before it closes while a workflow is at work, but not when the system ends it.
//   node attention-check.mjs <unpacked app folder> <out dir>
// In a terminal of the desktop session, with Aivenue closed. The app gets a data folder of its own under <out dir>; its
// only agent is the stand-in (stand-in.cjs): no CLI, no model. Windows are moved and keys are pressed for about a
// minute: do not touch the keyboard meanwhile. Pictures and what was seen are in <out dir>.
// Prints PASS / FAIL lines; exits 1 on a FAIL. Ends what it started itself.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { alive, config, connect, notes, prepareHome, report, sleep, until, workFolder } from './lib/hub.mjs';

const [appArg, outArg] = process.argv.slice(2);
if (!appArg || !outArg) {
  console.error('usage: node attention-check.mjs <unpacked app folder> <out dir>');
  process.exit(2);
}
if (process.platform !== 'linux' || process.env.XDG_SESSION_TYPE !== 'x11') {
  console.log(`  FAIL  this check needs Linux with an X11 session (here: ${process.platform}, ${process.env.XDG_SESSION_TYPE ?? 'no session'})`);
  process.exit(1);
}
const APP = path.resolve(appArg);
const OUT = path.resolve(outArg);
const HOME = path.join(OUT, 'attention-home');
const PORT = Number(process.env.ACC_PORT || 9233);
const X11 = path.join(path.dirname(fileURLToPath(import.meta.url)), 'lib', 'x11.py');
fs.mkdirSync(OUT, { recursive: true });
fs.rmSync(HOME, { recursive: true, force: true });
const r = report();
const { say } = r;
const x11 = (...a) => execFileSync('python3', [X11, ...a], { encoding: 'utf8', timeout: 20_000 }).trim();
const xprop = (...a) => spawnSync('xprop', a, { encoding: 'utf8', timeout: 10_000, env: { ...process.env, LC_ALL: 'C.UTF-8' } }).stdout ?? '';
const shot = (name) => spawnSync('gnome-screenshot', ['-f', path.join(OUT, `${name}.png`)], { timeout: 15_000 });

// Every notification sent on this session's bus while the check runs: app, title, text.
const bus = spawn('dbus-monitor', ['--session', "interface='org.freedesktop.Notifications',member='Notify'"], { stdio: ['ignore', 'pipe', 'ignore'] });
let heard = '';
bus.stdout.setEncoding('utf8');
bus.stdout.on('data', (d) => (heard += d));
bus.on('error', () => undefined);
const notices = () =>
  heard.split(/^(?=\S)/m).filter((m) => /member=Notify/.test(m)).map((m) => {
    const s = [...m.matchAll(/^ {3}string "([\s\S]*?)"$/gm)].map((x) => x[1]);
    return { app: s[0], title: s[2], text: s[3], whole: m };
  });

/** The windows of a process, as the window manager lists them. */
const windowsOf = (pid) =>
  (xprop('-root', '_NET_CLIENT_LIST').split('#')[1] ?? '').split(',').map((w) => w.trim()).filter(Boolean).filter((w) => Number(xprop('-id', w, '_NET_WM_PID').split('=')[1]) === pid);
const titleOf = (w) => /= "([\s\S]*)"\s*$/.exec(xprop('-id', w, '_NET_WM_NAME'))?.[1] ?? '';
const wantsAttention = (w) => (Number(x11('hints', w)) & 256) !== 0 || /DEMANDS_ATTENTION/.test(xprop('-id', w, '_NET_WM_STATE'));

let app;
/** Starts the packaged app and connects to its hub as its page does. */
async function open() {
  const env = { ...process.env, AIVENUE_HOME: HOME };
  delete env.ELECTRON_RUN_AS_NODE;
  const log = fs.openSync(path.join(OUT, 'attention-app.log'), 'a');
  spawn(path.join(APP, 'aivenue.sh'), [`--remote-debugging-port=${PORT}`], { env, detached: true, stdio: ['ignore', log, log] }).unref();
  const page = await until(async () => (await (await fetch(`http://127.0.0.1:${PORT}/json/list`).catch(() => undefined))?.json())?.find((t) => t.type === 'page' && /token=/.test(t.url)), 60_000, 500);
  if (!page) throw new Error('the app shows no page (attention-app.log)');
  const at = new URL(page.url);
  const c = await connect(at.port, at.searchParams.get('token'));
  // The main process: the one of this folder without --type=. (Not with pgrep -f: that reads the folder's name as a pattern.)
  const pid = await until(() => Number(spawnSync('ps', ['-ww', '-eo', 'pid=,args='], { encoding: 'utf8' }).stdout.split('\n').map((l) => l.trim()).find((l) => `${l} `.replace(/^\d+ +/, '').startsWith(`${APP}/aivenue `) && !l.includes(' --type='))?.split(' ')[0]));
  const win = await until(() => windowsOf(pid)[0], 20_000);
  if (!win) throw new Error('the app has no window');
  app = { ...c, pid, win };
}
const ended = (ms = 15_000) => until(() => !alive(app.pid), ms);
const run = (id) => app.call('workflows.get', { id });
const begin = async (title, steps) => {
  const dir = workFolder(path.join(OUT, `attention-work-${fs.readdirSync(OUT).length}`), [steps]);
  return { dir, id: await app.call('workflows.start', { config: config(dir, title) }) };
};
const part = async (what, fn) => {
  console.log(what);
  try {
    await fn();
  } catch (e) {
    say(false, what, e.message);
  }
};

prepareHome(HOME, { locale: 'zh-TW', checkUpdates: false });
let working;
try {
  await open();
  await part('1. Something waits for the user while the window is not in front', async () => {
    say(titleOf(app.win) === 'Aivenue', 'the window is called Aivenue', titleOf(app.win));
    x11('iconify', app.win);
    await sleep(1500);
    const NAME = '驗收：推送前先問我';
    const w = await begin(NAME, [['say', '準備推送'], ['tool', 'confirm_external_action', { kind: 'push', target: 'origin main', details: 'git push origin main (secret-word)' }], ['submit', '推送完成']]);
    await until(async () => (await run(w.id)).approvals?.length);
    say(await until(() => titleOf(app.win) === `等你核准 · ${NAME}`, 5000), 'its title says what waits', titleOf(app.win));
    const told = await until(() => notices().find((n) => n.title === NAME), 5000);
    say(told?.text === '等你核准', 'a notification with the chat and the state', told ? `${told.app}: ${told.title} / ${told.text}` : `none; ${notices().length} seen in all`);
    say(!!told && !/secret-word|git push/.test(told.whole), 'and nothing of the command in it');
    say(wantsAttention(app.win), 'the window asks for attention in the dock');
    shot('attention-waiting');
    x11('activate', app.win);
    say(await until(() => !wantsAttention(app.win), 5000), 'no longer once it is in front');
    x11('iconify', app.win);
    await sleep(1500);
    await app.call('workflows.approve', { id: w.id, approvalId: (await run(w.id)).approvals[0].id, decision: 'allow' });
    await until(async () => (await run(w.id)).status === 'completed');
    say(await until(() => notices().some((n) => n.title === NAME && n.text === '已完成'), 5000), 'and one when it is done');
    say(await until(() => titleOf(app.win) === 'Aivenue', 5000), 'the title is plain again', titleOf(app.win));
  });
  await part('2. 通知 set to what waits only', async () => {
    await app.call('settings.set', { patch: { notify: 'waiting' } });
    const w = await begin('驗收：做完不通知', [['say', '做一下'], ['submit', '完成']]);
    await until(async () => (await run(w.id)).status === 'completed');
    await sleep(3000);
    say((await run(w.id)).status === 'completed' && !notices().some((n) => n.title === '驗收：做完不通知'), 'a workflow that is done is not told');
    await app.call('settings.set', { patch: { notify: 'all' } });
  });
  await part('3. Closing while a workflow is at work', async () => {
    working = await begin('驗收：還在執行', [['say', '開始'], ['hold', 900]]);
    await until(() => notes(working.dir).some((n) => n.turn));
    x11('activate', app.win);
    await sleep(1000);
    const before = windowsOf(app.pid).length;
    x11('close', app.win);
    const asked = await until(() => windowsOf(app.pid).length > before, 6000);
    shot('attention-closing');
    say(asked, 'it asks first');
    x11('key', 'Escape');
    await sleep(2000);
    say(alive(app.pid) && windowsOf(app.pid).length === before && (await run(working.id)).status === 'running', 'Esc keeps the app and the workflow going');
    // The focus is on 「取消」. Which key leads from there to 「關閉」 is the desktop's affair; space presses a button and does
    // nothing on the question's text, so a wrong step costs one more try.
    for (const step of ['Left', 'shift+Tab', 'Right', 'Tab']) {
      if (!alive(app.pid)) break;
      if (windowsOf(app.pid).length === before) {
        x11('activate', app.win);
        x11('close', app.win);
        await until(() => windowsOf(app.pid).length > before, 6000);
        await sleep(500);
      }
      x11('key', step, 'space');
      await ended(8000);
    }
    say(!alive(app.pid), '「關閉」 closes it');
    const pid = notes(working.dir).find((n) => n.turn)?.pid;
    say(!!pid && !alive(pid), 'and ends the agent');
    const keys = path.join(HOME, 'tmp-app');
    say(fs.existsSync(keys) && !fs.readdirSync(keys).some((f) => f.startsWith('mcp-')), 'no file with keys is left');
  });
  await part('4. Opened again', async () => {
    if (alive(app.pid)) throw new Error('it was not closed before');
    await open();
    say(await until(() => notes(working.dir).filter((n) => n.turn).length >= 2, 20_000), 'the workflow goes on by itself');
    await app.call('workflows.cancel', { id: working.id });
    await until(async () => (await run(working.id)).status === 'cancelled');
    await sleep(1000);
    x11('close', app.win);
    say(await ended(10_000), 'with nothing at work it closes without a question');
  });
  // Ctrl+C in its terminal, a kill, a logout: Electron closes the window itself, and nobody is there to answer a question.
  await part('5. Ended by a signal while a workflow is at work', async () => {
    if (alive(app.pid)) throw new Error('it was not closed before');
    await open();
    const w = await begin('驗收：被要求結束', [['say', '開始'], ['hold', 900]]);
    const { pid } = await until(() => notes(w.dir).find((n) => n.turn));
    const keys = path.join(HOME, 'tmp-app');
    say(fs.readdirSync(keys).some((f) => f.startsWith('mcp-')), 'while the agent works its file with keys is there (else this shows nothing)');
    const at = Date.now();
    process.kill(app.pid, 'SIGTERM');
    say(await ended(15_000), 'the app ends without a question', `${((Date.now() - at) / 1000).toFixed(1)} s`);
    say(!alive(pid), 'its agent ended');
    say(!fs.readdirSync(keys).length, 'no file with keys is left');
    const saved = JSON.parse(fs.readFileSync(path.join(HOME, 'runs', w.id, 'run.json'), 'utf8'));
    say(saved.status === 'running' && saved.stoppedAt >= at, 'the workflow is saved as one that goes on, with the time it was stopped', saved.status);
  });
} catch (e) {
  say(false, 'the app started', e.message);
}
fs.writeFileSync(path.join(OUT, 'notifications.txt'), heard);
bus.kill();
if (app && alive(app.pid)) {
  process.kill(app.pid, 'SIGTERM');
  if (!(await ended(10_000))) process.kill(app.pid, 'SIGKILL');
}
for (const d of fs.readdirSync(OUT).filter((f) => f.startsWith('attention-work-'))) for (const n of notes(path.join(OUT, d))) if (n.turn && alive(n.pid)) process.kill(n.pid, 'SIGKILL');
process.exit(r.fails ? 1 : 0);
