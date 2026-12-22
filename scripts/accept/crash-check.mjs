// Acceptance: what is left after Aivenue was ended in the middle of its work, and what the next start makes of it.
//   node crash-check.mjs <checkout (built: npm run build)> <out dir>
// Real processes, files and signals: the checkout's own hub with a data folder of its own under <out dir>, killed and
// started again several times. Its only agent is the stand-in beside this script (stand-in.cjs): no CLI, no model and no
// account is used, and the user's ~/.aivenue is never touched.
// Prints PASS / FAIL lines; exits 1 on a FAIL. Ends what it started itself. On v0.4.3 most of these fail.
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { alive, config, notes, prepareHome, report, sleep, startHub, until, win, workFolder } from './lib/hub.mjs';

const [repoArg, outArg] = process.argv.slice(2);
if (!repoArg || !outArg) {
  console.error('usage: node crash-check.mjs <built checkout> <out dir>');
  process.exit(2);
}
const REPO = path.resolve(repoArg);
const OUT = path.resolve(outArg);
const HOME = path.join(OUT, 'crash-home');
const LOG = path.join(OUT, 'crash-hub.log');
fs.mkdirSync(OUT, { recursive: true });
fs.rmSync(HOME, { recursive: true, force: true });
const r = report();
const { say } = r;
const HOUR = 3600_000;
const SECRET = `acceptance-${crypto.randomBytes(8).toString('hex')}`;

/** One part of the check: an error in it is a FAIL of its own, and the next part still runs. */
const part = async (what, fn) => {
  console.log(what);
  try {
    await fn();
  } catch (e) {
    say(false, what, e.message);
  }
};
const runFile = (id, name = 'run.json') => path.join(HOME, 'runs', id, name);
const standIns = new Set();
const turnsOf = (dir) => notes(dir).filter((n) => n.turn);
const seen = (dir) => (turnsOf(dir).forEach((n) => standIns.add(n.pid)), turnsOf(dir).length);
/** The files with keys, wherever this version puts them. */
const keyFiles = () => ['tmp-app', 'tmp'].flatMap((d) => (fs.existsSync(path.join(HOME, d)) ? fs.readdirSync(path.join(HOME, d)).filter((f) => f.startsWith('mcp-')).map((f) => path.join(HOME, d, f)) : []));
const endAgents = () => [...standIns].filter(alive).forEach((pid) => process.kill(pid, 'SIGKILL'));
const sum = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

let hub;
const start = async () => (hub = await startHub(REPO, HOME, LOG));
/** The hub dies without a chance to put anything in order, and the agents with it (as in a power loss). */
const crash = async () => {
  hub.child.removeAllListeners('exit');
  hub.child.kill('SIGKILL');
  await until(() => hub.child.exitCode !== null || hub.child.signalCode !== null, 5000, 50);
  endAgents();
  await sleep(300);
};
const get = (id) => hub.call('workflows.get', { id });
const LONG = [[['say', 'working'], ['hold', 1200]]];
const begin = async (name, turns, over) => {
  const dir = workFolder(path.join(OUT, `crash-work-${name}`), turns);
  const id = await hub.call('workflows.start', { config: config(dir, name, over) });
  return { dir, id };
};

prepareHome(HOME);
await start();
const info = await hub.call('host.info');
console.log(`Aivenue ${info.version}, build ${info.build}, hub ${hub.child.pid}`);
await hub.call('capabilities.saveServer', { server: { id: 'acceptance', enabled: true, transport: 'stdio', command: process.execPath, args: ['-e', '0'], env: { ACC_KEY: { secret: true } } }, secrets: { 'env:ACC_KEY': SECRET } });
const done = await begin('finished', [[['say', 'first'], ['say', 'second'], ['submit', 'It is done.']]]);
const lost = await begin('damaged', [[['say', 'first'], ['submit', 'It is done.']]]);
await until(async () => (await get(done.id)).status === 'completed' && (await get(lost.id)).status === 'completed', 60_000);
say((await get(done.id)).status === 'completed' && (await get(lost.id)).status === 'completed', 'two workflows of the stand-in completed');
// A limit of an hour: the time Aivenue is closed must not use it up.
const old = await begin('old', LONG, { limits: { enabled: true, maxMinutes: 60 } });

let left = [];
await part('1. The files with keys', async () => {
  await until(() => seen(old.dir) >= 1);
  left = keyFiles();
  say(left.length > 0 && left.some((f) => fs.readFileSync(f, 'utf8').includes(SECRET)), 'while the agent works, a file for its CLI holds the key (else this check shows nothing)', left.map((f) => path.relative(HOME, f)).join(', '));
  if (win) console.log('  SKIP  permissions (Linux and macOS only)');
  else for (const f of left.slice(0, 1)) {
    say((fs.statSync(f).mode & 0o777) === 0o600, 'only this user may read the file', (fs.statSync(f).mode & 0o777).toString(8));
    say((fs.statSync(path.dirname(f)).mode & 0o777) === 0o700, 'and open its folder', (fs.statSync(path.dirname(f)).mode & 0o777).toString(8));
  }
});
await part('2. Killed, and started again at once', async () => {
  await crash();
  say(left.every((f) => fs.existsSync(f)), 'the kill left the files with keys there (else this check shows nothing)');
  await start();
  await sleep(2000);
  say(left.every((f) => !fs.existsSync(f)), 'the next start removed them');
  say(await until(() => seen(old.dir) >= 2, 20_000), 'the workflow that was cut off goes on by itself');
  say((await get(old.id)).status === 'running', 'and is shown as running');
});
await part('3. Killed, and started again 70 hours later', async () => {
  const fresh = await begin('fresh', LONG);
  await until(() => seen(fresh.dir) >= 1);
  await crash();
  const before = seen(old.dir);
  const run = JSON.parse(fs.readFileSync(runFile(old.id), 'utf8'));
  for (const k of ['createdAt', 'updatedAt', 'lastProgressAt', 'interruptedAt', 'stoppedAt']) if (run[k]) run[k] -= 70 * HOUR;
  fs.writeFileSync(runFile(old.id), JSON.stringify(run));
  await start();
  say(await until(() => seen(fresh.dir) >= 2, 20_000), 'one cut off just now goes on by itself (so that starting by itself works at all)');
  await sleep(4000);
  say(seen(old.dir) === before && (await get(old.id)).status === 'interrupted', 'one cut off 70 hours ago waits for the user', (await get(old.id)).status);
  if ((await get(old.id)).status !== 'interrupted') return;
  await hub.call('workflows.resumeInterrupted', { id: old.id });
  await until(() => seen(old.dir) > before);
  // (The limits are looked at every few seconds.)
  await sleep(9000);
  const now = await get(old.id);
  say(now.status === 'running', 'continued by hand it works on: the 70 hours do not count against its limit of one', now.status);
  say((now.timing?.idleMs ?? 0) > 69 * HOUR, 'the time in between is kept as time it lay', `${((now.timing?.idleMs ?? 0) / HOUR).toFixed(1)} h`);
});
await part('4. Closed as usual while two agents work', async () => {
  if (win) return console.log('  SKIP  a signal cannot close it as usual on Windows');
  const working = [...standIns].filter(alive);
  say(working.length >= 2, 'two agents are at work (else this check shows nothing)', working.length);
  hub.child.removeAllListeners('exit');
  const at = Date.now();
  hub.child.kill('SIGTERM');
  say(await until(() => hub.child.exitCode !== null || hub.child.signalCode !== null, 15_000, 100), 'it ends', `${((Date.now() - at) / 1000).toFixed(1)} s`);
  say(working.every((pid) => !alive(pid)), 'and its agents with it', working.filter(alive).join(', '));
  say(keyFiles().length === 0, 'no file with keys is left', keyFiles().map((f) => path.basename(f)).join(', '));
  await start();
});
await part('5. Damaged files', async () => {
  await hub.call('workflows.cancel', { id: old.id }).catch(() => undefined);
  for (const w of (await hub.call('workflows.list')).filter((x) => x.status === 'running')) await hub.call('workflows.cancel', { id: w.id }).catch(() => undefined);
  await sleep(1500);
  await crash();
  const agent = Object.keys(JSON.parse(fs.readFileSync(runFile(done.id), 'utf8')).agents)[0];
  fs.truncateSync(runFile(done.id), 300);
  fs.appendFileSync(path.join(HOME, 'runs', done.id, 'events', `${agent}.jsonl`), '{"seq":99,"ts');
  const damaged = ['run.json', 'run.prev.json'].filter((f) => fs.existsSync(runFile(lost.id, f)));
  for (const f of damaged) fs.truncateSync(runFile(lost.id, f), 200);
  const sums = damaged.map((f) => sum(runFile(lost.id, f)));
  fs.truncateSync(path.join(HOME, 'providers.json'), 100);
  await start();
  const list = await hub.call('workflows.list');
  const copy = list.find((w) => w.id === done.id);
  say(!!copy && !copy.damaged && (await get(done.id)).status === 'completed', 'a chat whose record was cut short opens from its copy');
  say((await get(done.id).catch(() => ({})))?.log?.some((l) => /已改用備份|backup is used/.test(l.text)), 'and says so');
  say(fs.readdirSync(path.join(HOME, 'runs', done.id)).some((f) => f.startsWith('run.json.broken-')), 'the damaged file is kept');
  const events = await hub.call('agents.events', { workflowId: done.id, agentId: agent }).catch(() => []);
  say(events.filter((e) => e.kind === 'message').length >= 2 && events.some((e) => /有 1 行讀不出來|1 line\(s\)/.test(e.text ?? '')), 'its activity record shows all but the torn line, and says that one is missing', `${events.length} entries`);
  const gone = list.find((w) => w.id === lost.id);
  say(!!gone?.damaged, 'a chat with nothing readable left stays in the list as damaged');
  say(damaged.every((f, i) => fs.existsSync(runFile(lost.id, f)) && sum(runFile(lost.id, f)) === sums[i]), 'its files are not touched');
  await hub.call('workflows.delete', { id: lost.id }).catch(() => undefined);
  say(!!gone && !fs.existsSync(path.join(HOME, 'runs', lost.id)), 'and it can be deleted');
  const kept = (await hub.call('host.info')).brokenFiles ?? [];
  say(kept.some((f) => f.startsWith('providers.json.broken-')) && fs.statSync(path.join(HOME, kept[0])).size === 100, 'a settings file cut short is kept under another name, and the settings say so', kept.join(', '));
});
endAgents();
hub.child.removeAllListeners('exit');
hub.child.kill('SIGKILL');
await sleep(500);
process.exit(r.fails ? 1 : 0);
