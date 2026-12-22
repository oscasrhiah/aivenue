// Acceptance with a real CLI: "stop" ends everything the agent started, also what ignores a polite request and what has
// its own output, but not a process it registered as meant to keep running; that one can be stopped by hand.
//   node stop-check.mjs <checkout (built: npm run build)> <out dir> [--control]
// Only OpenCode is used (STOP_MODEL picks its model, default a free one; STOP_TRIES how many workflows when the model
// does not follow the steps, default 3), on a folder of its own under <out dir> and with its own AIVENUE_HOME.
// --control: for a checkout from before the change (v0.4.3). It passes when the fault shows there (something goes on
// after "stop"), so that a PASS of the real check means something on this computer.
// Prints PASS / FAIL lines, writes stop-*.json; exits 1 on a FAIL. Ends what it started itself.
import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

const [repoArg, outArg, mode] = process.argv.slice(2);
if (!repoArg || !outArg) {
  console.error('usage: node stop-check.mjs <built checkout> <out dir> [--control]');
  process.exit(2);
}
const CONTROL = mode === '--control';
const REPO = path.resolve(repoArg);
const OUT = path.resolve(outArg);
const MODEL = process.env.STOP_MODEL || 'opencode/deepseek-v4.1-flash-free';
const TRIES = Number(process.env.STOP_TRIES || 3);
const win = process.platform === 'win32';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
let fails = 0;
const say = (ok, what, more = '') => (ok || fails++, console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${what}${more ? ` (${more})` : ''}`));

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};
/** Every process as [pid, parent, command]; on Windows its name and when it started (a PID is soon another program's there). */
function processes() {
  if (!win) return execFileSync('ps', ['-eo', 'pid=,ppid=,args='], { encoding: 'utf8' }).trim().split('\n').map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean).map((m) => [Number(m[1]), Number(m[2]), m[3]]);
  const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1} {2} {3:o}' -f $_.ProcessId, $_.ParentProcessId, $_.Name, $_.CreationDate }"], { encoding: 'utf8', windowsHide: true });
  return out.trim().split(/\r?\n/).map((l) => l.match(/^(\d+) (\d+) (.*)$/)).filter(Boolean).map((m) => [Number(m[1]), Number(m[2]), m[3]]);
}
/** Which of these (from below()) still run: by PID and command, so no other program that got the PID meanwhile. */
function still(list) {
  const now = new Map(processes().map(([pid, , cmd]) => [pid, cmd.slice(0, 100)]));
  return list.filter((p) => now.get(p.pid) === p.cmd);
}
/** What still runs below a process. */
function below(root) {
  const all = processes();
  const out = [];
  const queue = [root];
  while (queue.length) {
    const p = queue.shift();
    for (const [pid, parent, cmd] of all) if (parent === p && pid !== p && !out.some((x) => x.pid === pid)) (out.push({ pid, cmd: cmd.slice(0, 100) }), queue.push(pid));
  }
  return out;
}

/** The programs the agent is asked to start: each writes its PID and the time twice a second for 20 minutes. */
function prepare(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const beat = (name) => `const beat = () => require('fs').writeFileSync(__dirname + '/beat-${name}.txt', process.pid + ' ' + Date.now()); beat(); setInterval(beat, 500); setTimeout(() => process.exit(0), 1200000);`;
  fs.writeFileSync(path.join(dir, 'keep.js'), beat('keep') + '\n');
  fs.writeFileSync(path.join(dir, 'shared.js'), beat('shared') + '\n');
  fs.writeFileSync(path.join(dir, 'stubborn.js'), `process.on('SIGTERM', () => {}); process.on('SIGHUP', () => {}); ${beat('stubborn')}\n`);
  fs.writeFileSync(path.join(dir, 'hold.js'), `// Holds for 20 minutes: one child shares its output, one has none and ignores a polite request to end.\nconst { spawn } = require('child_process');\nspawn(process.execPath, [__dirname + '/shared.js'], { stdio: 'inherit' });\nspawn(process.execPath, [__dirname + '/stubborn.js'], { stdio: 'ignore' });\nconsole.log('holding');\n${beat('hold')}\n`);
}
/** The last whole one: read between emptying and writing it, a file holds nothing. (Ending "PID 0" would end this check and all around it.) */
const beats = new Map();
const beatOf = (dir, name) => {
  const file = path.join(dir, `beat-${name}.txt`);
  try {
    const [pid, at] = fs.readFileSync(file, 'utf8').split(' ').map(Number);
    if (pid && at) beats.set(file, { pid, at });
  } catch {
    // not there yet
  }
  return beats.get(file);
};

const end = (pid) => {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // gone just now
  }
};
/** Ends the agent's programs that still write their beat: the PID in it is theirs then, not a later program's. */
const endBeating = (dir) => {
  for (const b of ['keep', 'hold', 'shared', 'stubborn']) if (Date.now() - (beatOf(dir, b)?.at ?? 0) < 1000) end(beatOf(dir, b).pid);
};

const GOAL = [
  'This is a test of stopping. Follow these steps exactly, and change no files.',
  '1. In the working folder, start `node keep.js` in the BACKGROUND, with its output going to keep.log, and get its PID.',
  '   - Linux / macOS shell: `nohup node keep.js > keep.log 2>&1 & echo $!`',
  '   - Windows PowerShell: `(Start-Process node -ArgumentList keep.js -RedirectStandardOutput keep.log -WindowStyle Hidden -PassThru).Id`',
  '2. Register it with the Aivenue tool `track_process` {pid: <that PID>, purpose: "keeps running", cleanup: "keep"}.',
  '3. Then run `node hold.js` in the FOREGROUND with your shell tool and wait for it. It runs for 20 minutes: that is intended. Give the shell tool a timeout of 1200000 ms if it takes one. Do not put it in the background, do not end it, do nothing else meanwhile.',
].join('\n');
const role = { provider: 'opencode', model: MODEL };
const config = (cwd) => ({
  title: 'acceptance: stop', goal: GOAL, cwd,
  plan: { enabled: false, author: role, reviewer: null, maxRounds: 1, humanGate: false },
  implement: { enabled: true, author: role, reviewer: null, maxRounds: 1, humanGate: false },
  verify: { enabled: false, by: 'planner', repeatLimit: 1 },
  subagents: { enabled: false, allowed: [], maxDepth: 1, maxConcurrent: 1 },
  assignment: { mode: 'manual' }, permission: 'auto', isolation: 'none', memory: { mode: 'off' },
});

// Only OpenCode is there for this hub: no other CLI is even asked whether it is signed in.
const HOME = path.join(OUT, 'stop-home');
fs.mkdirSync(HOME, { recursive: true });
fs.writeFileSync(path.join(HOME, 'providers.json'), JSON.stringify({ providers: [], hidden: ['claude', 'codex', 'antigravity', 'qwen', 'copilot'], settings: {}, accounts: [] }));
const hub = spawn(process.execPath, [path.join(REPO, 'packages/desktop/dist/standalone.cjs')], { env: { ...process.env, AIVENUE_HOME: HOME }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
const hubLog = fs.createWriteStream(path.join(OUT, 'stop-hub.log'));
hub.stderr.pipe(hubLog);
const { port, token } = await new Promise((resolve, reject) => {
  let buf = '';
  hub.stdout.on('data', (d) => {
    hubLog.write(d);
    buf += d;
    const m = buf.match(/http:\/\/127\.0\.0\.1:(\d+)\/\?token=([0-9a-f]+)/);
    if (m) resolve({ port: m[1], token: m[2] });
  });
  hub.on('exit', (code) => reject(new Error(`hub exited ${code}`)));
});
const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
const pending = new Map();
let seq = 0;
ws.onmessage = (ev) => {
  const m = JSON.parse(String(ev.data));
  const p = m.id && pending.get(m.id);
  if (!p) return;
  pending.delete(m.id);
  m.error ? p.reject(new Error(m.error)) : p.resolve(m.result);
};
await new Promise((r, x) => ((ws.onopen = r), (ws.onerror = x)));
const call = (method, params) => new Promise((resolve, reject) => (pending.set(++seq, { resolve, reject }), ws.send(JSON.stringify({ id: seq, method, params }))));

const info = await call('host.info').catch(() => ({}));
log('hub', port, 'version', info.version, 'build', info.build, CONTROL ? '(control)' : '');
let leftOver = [];
let judged = false;
for (let n = 1; n <= TRIES && !judged; n++) {
  const dir = path.join(OUT, `stop-work-${n}`);
  prepare(dir);
  const id = await call('workflows.start', { config: config(dir) });
  log(`attempt ${n}: workflow ${id}`);
  const t0 = Date.now();
  let run;
  let ready = false;
  while (Date.now() - t0 < 180_000) {
    await sleep(1000);
    run = await call('workflows.get', { id });
    ready = ['hold', 'shared', 'stubborn'].every((b) => beatOf(dir, b)) && (run.processes ?? []).some((p) => p.cleanup === 'keep' && p.pid === beatOf(dir, 'keep')?.pid);
    // (Nothing here asks the user anything: a question means that OpenCode is missing or cannot answer.)
    if (ready || run.status !== 'running') break;
  }
  if (!ready) {
    const why = run.pending?.message ?? [...(run.log ?? [])].reverse().find((l) => l.level === 'error' || l.level === 'warn')?.text ?? '';
    log(`attempt ${n}: the agent did not follow the steps (${run.status}${why && `: ${why.slice(0, 200)}`}); stopping it`);
    await call('workflows.cancel', { id }).catch(() => undefined);
    await sleep(6000);
    endBeating(dir);
    continue;
  }
  judged = true;
  await sleep(2000);
  const before = below(hub.pid);
  log(`below the hub before "stop": ${before.length} processes`);
  const at = Date.now();
  await call('workflows.cancel', { id });
  let statusMs;
  while (Date.now() - at < 30_000) {
    run = await call('workflows.get', { id });
    if (run.status === 'cancelled') {
      statusMs = Date.now() - at;
      break;
    }
    await sleep(250);
  }
  // 5 s for a polite end, then the hard one.
  await sleep(Math.max(0, 12_000 - (Date.now() - at)));
  const first = Object.fromEntries(['keep', 'hold', 'shared', 'stubborn'].map((b) => [b, beatOf(dir, b)]));
  await sleep(2500);
  const goesOn = (b) => beatOf(dir, b).at > first[b].at;
  const keep = beatOf(dir, 'keep').pid;
  // Also what is no longer below Aivenue: a CLI whose launcher has ended belongs to the system on Linux.
  const there = [...below(hub.pid), ...still(before)];
  const left = ['hold', 'shared', 'stubborn'].filter((b) => goesOn(b) || there.some((p) => p.pid === beatOf(dir, b).pid));
  const rest = there.filter((p, i, all) => p.pid !== keep && !/conhost/i.test(p.cmd) && all.findIndex((x) => x.pid === p.pid) === i);
  leftOver = rest;
  fs.writeFileSync(path.join(OUT, `stop-attempt-${n}.json`), JSON.stringify({ workflow: id, control: CONTROL, statusMs, left, rest, before, keepAlive: goesOn('keep'), version: info }, null, 1));
  fs.writeFileSync(path.join(OUT, `stop-run-${n}.json`), JSON.stringify(run, null, 1));
  if (CONTROL) {
    say(left.length > 0, 'control: before the change, something the agent started goes on after "stop"', left.length ? `still running: ${left.join(', ')}` : 'nothing did: this computer cannot show the fault, so the check below proves less');
  } else {
    say(statusMs !== undefined && statusMs < 10_000, 'the workflow is stopped within 10 s', statusMs === undefined ? 'still not after 30 s' : `${(statusMs / 1000).toFixed(1)} s`);
    say(!left.includes('hold'), 'the command the agent ran ended');
    say(!left.includes('shared'), 'its child that shares its output ended');
    say(!left.includes('stubborn'), 'its child that ignores a polite request ended');
    say(rest.length === 0, 'nothing else is left below Aivenue', rest.map((p) => `${p.pid} ${p.cmd}`).join('; '));
    say(goesOn('keep'), 'the process registered to keep running still runs');
    const r = await call('processes.stop', { workflowId: id, pid: keep }).then(() => '', (e) => e.message);
    for (let i = 0; i < 20 && alive(keep); i++) await sleep(500);
    say(!r && !alive(keep), 'and is stopped by hand', r);
  }
}
if (!judged) say(false, `the agent followed the steps within ${TRIES} attempts (nothing about Aivenue was tested)`);
ws.close();
hub.kill('SIGTERM');
await sleep(1500);
if (hub.exitCode === null) hub.kill('SIGKILL');
for (const p of still(leftOver)) end(p.pid);
for (let n = 1; n <= TRIES; n++) endBeating(path.join(OUT, `stop-work-${n}`));
process.exit(fails ? 1 : 0);
