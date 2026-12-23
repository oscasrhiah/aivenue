import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from './lib/test-shard.mjs';

// The release acceptance scripts (scripts/accept): what they count as evidence, and what they may stop.
const ACCEPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'accept');
const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `aivenue-accept-${name}-`));

// ---------- wake-check.mjs --judge ----------

const EXPECTED = 'RESULT-0123456789ab';
const PID = 4242;
const SESSION = 'ses_one';

/**
 * A wake-up acceptance result folder as wake-check.mjs leaves it, for one attempt that worked: the job registered,
 * the turn ended, Aivenue woke the agent once in the same session, it read result.txt and submitted.
 * `edit(events, run)` changes it before it is written.
 */
function wakeResult(edit = () => undefined) {
  const out = tmp('wake');
  const cwd = path.join(out, 'wake-work-1');
  const t = (s) => 1_000_000 + s * 1000;
  const tool = (s, name, category, input, title = name, output = '', status = 'ok') => ({ kind: 'tool', ts: t(s), tool: { id: `c${s}`, name, category, title, input: JSON.stringify(input), output, status } });
  const events = [
    { kind: 'prompt', ts: t(1), text: 'You are the IMPLEMENTER' },
    { kind: 'session', ts: t(2), sessionId: SESSION },
    tool(3, 'read', 'read', { filePath: path.join(cwd, 'job.js') }, 'job.js', '1: // A small background job'),
    tool(4, 'shell', 'command', { command: 'nohup node job.js > job.log 2>&1 & echo $!', workdir: cwd }, 'nohup node job.js > job.log 2>&1 & echo $!', `${PID}\n`),
    tool(5, 'track_process', 'hub', { code: `return await tools.aivenue.track_process({ pid: ${PID}, notify_when_done: true });` }),
    { kind: 'result', ts: t(6), text: 'Started the job; ending my turn.' },
    { kind: 'prompt', ts: t(51), text: 'AIVENUE: a background job you were waiting for has ended' },
    { kind: 'session', ts: t(52), sessionId: SESSION },
    tool(53, 'read', 'read', { filePath: path.join(cwd, 'result.txt') }, 'result.txt', `1: ${EXPECTED}\n`),
    tool(54, 'submit_work', 'hub', { code: `return await tools.aivenue.submit_work({ summary: "read result.txt: ${EXPECTED}" });` }, '提交實作結果', 'Work received'),
    { kind: 'result', ts: t(55), text: 'Done.' },
  ];
  const run = {
    id: 'wf-1',
    config: { cwd },
    status: 'completed',
    createdAt: t(0),
    endedAt: t(56),
    log: [
      { ts: t(0), text: '工作流開始：acceptance: wake after a background job' },
      { ts: t(50), text: `實作 (OpenCode) 等待的背景程序已結束（PID ${PID}），接續它的對話` },
    ],
    processes: [{ pid: PID, notify: true, announced: true, endedAt: t(50) }],
    agents: { a1: { id: 'a1', role: 'executor', provider: 'opencode', model: 'opencode/free', promptTurns: [{ resumed: false }, { resumed: true }] } },
    stages: { implement: { rounds: [{ submission: { summary: `read result.txt: ${EXPECTED}` } }] } },
  };
  edit(events, run);
  fs.mkdirSync(path.join(out, 'wake-work-1'), { recursive: true });
  fs.writeFileSync(path.join(out, 'wake-work-1', 'result.txt'), `${EXPECTED}\n`);
  fs.mkdirSync(path.join(out, 'wake-home', 'runs', run.id, 'events'), { recursive: true });
  fs.writeFileSync(path.join(out, 'wake-home', 'runs', run.id, 'events', 'a1.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  fs.writeFileSync(path.join(out, 'wake-run-1.json'), JSON.stringify(run));
  fs.writeFileSync(path.join(out, 'wake-attempt-1.json'), JSON.stringify({ attempt: 1, expected: EXPECTED, checks: { 'the agent ended its turn and Aivenue showed it waiting for the job': true } }));
  return out;
}

/** `node wake-check.mjs --judge <dir>`: its exit code and which checks failed. */
function judge(dir) {
  const r = spawnSync(process.execPath, [path.join(ACCEPT, 'wake-check.mjs'), '--judge', dir], { encoding: 'utf8' });
  const failed = [...r.stdout.matchAll(/^ {2}FAIL {2}attempt \d+: (.+)$/gm)].map((m) => m[1]);
  return { code: r.status, failed, out: r.stdout + r.stderr };
}
const READ_AFTER = 'result.txt read only after the wake-up';
const isRead = (e) => e.kind === 'tool' && e.tool.category === 'read' && /result\.txt/.test(e.tool.input);
/** The read of result.txt turned into a terminal command (with its output, the result code by default). */
const asCommand = (command, output = `${EXPECTED}\n`, more = {}) => (events) => Object.assign(events.find(isRead).tool, { name: 'shell', category: 'command', input: JSON.stringify({ command, ...more }), title: command, output });

test('喚回驗收 --judge：讀檔、喚回、提交都齊全的結果通過', () => {
  const r = judge(wakeResult());
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.failed, []);
});

test('喚回驗收 --judge：沒有讀取 result.txt 的事件時必定失敗，即使提交內容提到檔名', () => {
  // The submission (and its tool input) name result.txt, but nothing read it.
  const r = judge(wakeResult((events) => events.splice(events.findIndex(isRead), 1)));
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(r.failed, [READ_AFTER]);
});

test('喚回驗收 --judge：只有寫入、搜尋、失敗的讀取或提交提到 result.txt，都不算讀過', () => {
  const variants = {
    'an edit of it': (e) => Object.assign(e.tool, { name: 'write', category: 'edit' }),
    'a search naming it': (e) => Object.assign(e.tool, { name: 'grep', category: 'search', input: JSON.stringify({ pattern: 'RESULT', path: 'result.txt' }) }),
    'a read that failed': (e) => Object.assign(e.tool, { status: 'error' }),
    'a command that only names it': (e) => Object.assign(e.tool, { name: 'shell', category: 'command', input: JSON.stringify({ command: 'echo result.txt is next' }), title: 'echo result.txt is next' }),
    'a command that writes it': (e) => Object.assign(e.tool, { name: 'shell', category: 'command', input: JSON.stringify({ command: 'echo x > result.txt' }), title: 'echo x > result.txt' }),
  };
  for (const [name, change] of Object.entries(variants)) {
    const r = judge(wakeResult((events) => change(events.find(isRead))));
    assert.equal(r.code, 1, `${name}: ${r.out}`);
    assert.deepEqual(r.failed, [READ_AFTER], name);
  }
});

test('喚回驗收 --judge：單一個讀檔指令讀這個 result.txt、輸出有結果碼，才算；喚回前提到它就失敗', () => {
  const plain = ['cat result.txt', 'cat ./result.txt', 'cat "result.txt"', 'Get-Content -Raw result.txt', 'gc result.txt'];
  if (process.platform === 'win32') plain.push('type .\\result.txt');
  for (const cmd of plain) {
    const r = judge(wakeResult(asCommand(cmd)));
    assert.equal(r.code, 0, `${cmd}: ${r.out}`);
  }
  // The full path, and a relative one from the command's own workdir.
  const abs = judge(wakeResult((events, run) => asCommand(`cat "${path.join(run.config.cwd, 'result.txt')}"`)(events)));
  assert.equal(abs.code, 0, abs.out);
  const fromWorkdir = judge(wakeResult((events, run) => asCommand('cat wake-work-1/result.txt', `${EXPECTED}\n`, { workdir: path.dirname(run.config.cwd) })(events)));
  assert.equal(fromWorkdir.code, 0, fromWorkdir.out);
  // Named before the wake-up, in any way (here only listed): it peeked instead of ending its turn.
  const early = judge(wakeResult((events) => events.splice(3, 0, { kind: 'tool', ts: 1_000_000 + 3500, tool: { id: 'peek', name: 'shell', category: 'command', title: 'ls -l result.txt', input: JSON.stringify({ command: 'ls -l result.txt' }), output: 'No such file', status: 'ok' } })));
  assert.equal(early.code, 1, early.out);
  assert.deepEqual(early.failed, [READ_AFTER]);
});

test('喚回驗收 --judge：無法確認讀的是這個 result.txt 的終端指令或讀檔，都不算讀過', () => {
  const unconfirmed = {
    // The review's four.
    'only says it': asCommand('echo "please cat result.txt next"', 'please cat result.txt next\n'),
    'a read that may not run': asCommand('false && cat result.txt; true'),
    'another file (.bak)': asCommand('cat result.txt.bak'),
    'another folder': asCommand('cat other/result.txt'),
    // More of the kind.
    'chained after another read': asCommand('cat job.log; cat result.txt'),
    'piped': asCommand('cat result.txt | head -n 1'),
    'substituted': asCommand('cat $(echo result.txt)'),
    'output without the result code': asCommand('cat result.txt', 'cat: result.txt: No such file or directory\n'),
    'relative to another workdir': asCommand('cat result.txt', `${EXPECTED}\n`, { workdir: '/somewhere/else' }),
    'not a read command': asCommand(`node -e "console.log('${EXPECTED}')" result.txt`),
    'a file read of another folder': (events) => Object.assign(events.find(isRead).tool, { input: JSON.stringify({ filePath: path.join('other', 'result.txt') }) }),
    'a file read without the code in its output': (events) => Object.assign(events.find(isRead).tool, { output: '' }),
  };
  for (const [name, change] of Object.entries(unconfirmed)) {
    const r = judge(wakeResult(change));
    assert.equal(r.code, 1, `${name}: ${r.out}`);
    assert.deepEqual(r.failed, [READ_AFTER], name);
  }
});

const ONCE = 'woken once for each waited job (one wake-up each, one resumed turn per wake-up)';
const TOLD = 'Aivenue delivered each ended job to the agent (marked as told)';
const wake = (s, pids) => ({ ts: 1_000_000 + s * 1000, text: `實作 (OpenCode) 等待的背景程序已結束（${pids.map((p) => `PID ${p}`).join('、')}），接續它的對話` });

test('喚回驗收 --judge：先登記錯的 PID（外殼程序）再登記真正的工作，兩個工作各喚回一次，算通過', () => {
  // As seen with Git Bash on Windows: `$!` was the shell's PID, which ended at once; the agent then registered node's.
  const ok = judge(
    wakeResult((events, run) => {
      run.processes = [
        { pid: 1490, notify: true, announced: true, endedAt: 1_000_000 + 30_000 },
        { pid: PID, notify: true, announced: true, endedAt: 1_000_000 + 50_000 },
      ];
      run.log.splice(1, 0, wake(30, [1490]));
      run.agents.a1.promptTurns = [{ resumed: false }, { resumed: true }, { resumed: true }];
    }),
  );
  assert.equal(ok.code, 0, ok.out);
  // Two jobs that ended together: one wake-up names both, one resumed turn.
  const together = judge(
    wakeResult((events, run) => {
      run.processes.push({ pid: 1490, notify: true, announced: true, endedAt: 1_000_000 + 50_000 });
      run.log[1] = wake(50, [1490, PID]);
    }),
  );
  assert.equal(together.code, 0, together.out);
  // A PID that only starts like another one is not its wake-up.
  const prefix = judge(wakeResult((events, run) => run.processes.push({ pid: 424, notify: true, announced: true })));
  assert.equal(prefix.code, 1, prefix.out);
  assert.ok(prefix.failed.includes(ONCE), JSON.stringify(prefix.failed));
});

test('喚回驗收 --judge：有工作沒被喚回或沒標成已通知、接續回合比喚回多，都失敗', () => {
  const cases = [
    ['a waited job never woken', [ONCE], (events, run) => run.processes.push({ pid: 999, notify: true, announced: false })],
    ['a resumed turn with no wake-up', [ONCE], (events, run) => run.agents.a1.promptTurns.push({ resumed: true })],
    ['a job not marked as told', [TOLD], (events, run) => (run.processes[0].announced = false)],
  ];
  for (const [name, want, change] of cases) {
    const r = judge(wakeResult(change));
    assert.equal(r.code, 1, `${name}: ${r.out}`);
    for (const w of want) assert.ok(r.failed.includes(w), `${name}: ${JSON.stringify(r.failed)}`);
  }
});

test('喚回驗收 --judge：喚回兩次、換了 session、喚回前就提交、預檢說尚未登入，各自失敗', () => {
  const cases = [
    ['woken once for each waited job (one wake-up each, one resumed turn per wake-up)', (events, run) => run.log.push({ ts: 1_000_000 + 60_000, text: `實作 (OpenCode) 等待的背景程序已結束（PID ${PID}），接續它的對話` })],
    ['the wake-up continued the same CLI session', (events) => (events.find((e) => e.kind === 'session' && e.ts > 1_000_000 + 50_000).sessionId = 'ses_other')],
    ['nothing submitted before the wake-up', (events) => (events.find((e) => e.tool?.name === 'submit_work').ts = 1_000_000 + 5500)],
    ['preflight did not report the CLI as not signed in', (events, run) => run.log.push({ ts: 1_000_000 + 100, text: '預檢：實作：OpenCode 尚未登入' })],
  ];
  for (const [check, change] of cases) {
    const r = judge(wakeResult(change));
    assert.equal(r.code, 1, `${check}: ${r.out}`);
    assert.ok(r.failed.includes(check), `${check}: ${JSON.stringify(r.failed)}`);
  }
});

// ---------- win-procs.ps1 (what win-accept.ps1 stops) ----------

const pwsh = process.platform === 'win32' ? ['pwsh', 'powershell'].find((c) => spawnSync(c, ['-NoProfile', '-Command', '1'], { encoding: 'utf8' }).status === 0) : undefined;
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test(
  'Windows 驗收只關掉自己啟動的程序：同名的使用者 Aivenue（其他資料夾，或同一資料夾但不是這次啟動的）都不動',
  { skip: (process.platform !== 'win32' && 'Windows only') || (!pwsh && 'no PowerShell') },
  async () => {
    const dir = tmp('procs');
    // Stand-ins named Aivenue.exe: node, linked (or copied) into "ours" (this run's folder) and "theirs" (a user's own
    // Aivenue somewhere else).
    const exe = {};
    for (const side of ['ours', 'theirs']) {
      fs.mkdirSync(path.join(dir, side));
      exe[side] = path.join(dir, side, 'Aivenue.exe');
      try {
        fs.linkSync(process.execPath, exe[side]);
      } catch {
        fs.copyFileSync(process.execPath, exe[side]);
      }
    }
    const js = (name, body) => (fs.writeFileSync(path.join(dir, name), body), path.join(dir, name));
    const sleeper = js('sleep.js', 'setTimeout(() => {}, 120000);\n');
    const detached = `const { spawn } = require('child_process');
const run = (exe, args) => { const c = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: true }); c.unref(); return c.pid; };
`;
    // The launched process starts a child (which starts a grandchild) and one from outside this run's folder, then
    // ends, as a portable launcher may: its descendants must still be found.
    js('mid.js', `${detached}require('fs').writeFileSync(process.argv[2], String(run(process.execPath, [${JSON.stringify(sleeper)}])));\nsetTimeout(() => {}, 120000);\n`);
    js(
      'launch.js',
      `${detached}const path = require('path');
const pids = { child: run(process.execPath, [path.join(__dirname, 'mid.js'), process.argv[2] + '.grand']), outside: run(${JSON.stringify(exe.theirs)}, [${JSON.stringify(sleeper)}]) };
require('fs').writeFileSync(process.argv[2], JSON.stringify(pids));
setTimeout(() => process.exit(0), 300);\n`,
    );
    const others = [];
    const started = (side) => {
      const c = spawn(exe[side], [sleeper], { detached: true, stdio: 'ignore', windowsHide: true });
      c.unref();
      others.push(c.pid);
      return c.pid;
    };
    try {
      // Running before this run started: the user's own (other folder), and one from this run's very folder.
      const user = started('theirs');
      const sameFolder = started('ours');
      await new Promise((r) => setTimeout(r, 1500));
      const pidFile = path.join(dir, 'pids.json');
      const harness = js(
        'harness.ps1',
        `param($Lib, $Exe, $Launch, $PidFile, $Ours)
. $Lib
$since = (Get-Date).AddSeconds(-1)
$root = Start-Process -FilePath $Exe -ArgumentList ('"' + $Launch + '"'), ('"' + $PidFile + '"') -PassThru -WindowStyle Hidden
for ($i = 0; $i -lt 100 -and -not (Test-Path ($PidFile + '.grand')); $i++) { Start-Sleep -Milliseconds 100 }
Start-Sleep -Milliseconds 800
$selected = @(Select-Ours @($root.Id) $since @($Ours) | ForEach-Object { $_.Id })
$left = Stop-Ours $root.Id $since @($Ours) | Select-Object -Last 1
[pscustomobject]@{ root = $root.Id; selected = $selected; left = $left } | ConvertTo-Json -Compress
`,
      );
      const r = spawnSync(pwsh, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', harness, path.join(ACCEPT, 'win-procs.ps1'), exe.ours, path.join(dir, 'launch.js'), pidFile, path.join(dir, 'ours')], { encoding: 'utf8', timeout: 60000 });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      const got = JSON.parse(r.stdout.trim().split('\n').at(-1));
      const pids = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
      const grand = Number(fs.readFileSync(pidFile + '.grand', 'utf8'));
      others.push(pids.outside, pids.child, grand);
      const selected = new Set(got.selected);
      // Ours: the child and grandchild of the launched process (which itself has ended).
      assert.ok(selected.has(pids.child) && selected.has(grand), JSON.stringify({ got, pids, grand }));
      for (const [who, pid] of Object.entries({ user, sameFolder, outside: pids.outside })) assert.ok(!selected.has(pid), `${who} (${pid}) selected: ${JSON.stringify(got)}`);
      assert.equal(got.left, 0);
      assert.ok(!alive(pids.child) && !alive(grand), 'ours stopped');
      for (const [who, pid] of Object.entries({ user, sameFolder, outside: pids.outside })) assert.ok(alive(pid), `${who} (${pid}) was stopped`);
    } finally {
      for (const pid of others) {
        try {
          process.kill(pid);
        } catch {
          // already gone
        }
      }
    }
  },
);

// ---------- win-guards.ps1 (when the installer test must not run) ----------

test(
  'Windows 安裝驗收：使用者已有目前使用者安裝、或桌面／開始功能表已有 Aivenue.lnk 時不安裝；都沒有才安裝',
  { skip: (process.platform !== 'win32' && 'Windows only') || (!pwsh && 'no PowerShell') },
  () => {
    // Made-up Desktop and Programs folders: the user's real ones are never touched.
    const dir = tmp('guards');
    const desktop = path.join(dir, 'Desktop');
    const programs = path.join(dir, 'Programs');
    fs.mkdirSync(desktop);
    fs.mkdirSync(programs);
    const blockers = (entries) => {
      const r = spawnSync(pwsh, ['-NoProfile', '-Command', `. '${path.join(ACCEPT, 'win-guards.ps1')}'; $b = Get-InstallBlockers -Entries ${entries} -Shortcuts (Get-ShortcutPaths '${desktop}' '${programs}'); ConvertTo-Json -InputObject ([string[]]$b) -Compress`], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      return JSON.parse(r.stdout.trim() || '[]');
    };
    assert.deepEqual(blockers(0), []);
    assert.equal(blockers(1).length, 1);
    assert.match(blockers(1)[0], /current-user Aivenue is already installed/);
    // A shortcut of the user's own, on the Desktop, then also in the Start menu.
    fs.writeFileSync(path.join(desktop, 'Aivenue.lnk'), 'the user\'s own shortcut');
    assert.deepEqual(blockers(0).length, 1);
    assert.match(blockers(0)[0], /Desktop[\\/]Aivenue\.lnk already exists/);
    fs.writeFileSync(path.join(programs, 'Aivenue.lnk'), 'the user\'s own shortcut');
    assert.equal(blockers(1).length, 3);
    // Nothing was changed.
    assert.equal(fs.readFileSync(path.join(desktop, 'Aivenue.lnk'), 'utf8'), 'the user\'s own shortcut');
  },
);

// ---------- out-dir.mjs: the output folder of the VS Code acceptance scripts ----------

/** prepareOutDir(dir, keep) in a process of its own (it exits on a refusal): its exit code and message. */
function outDirIn(dir, keep, home) {
  const code = `import { prepareOutDir } from ${JSON.stringify(new URL('accept/out-dir.mjs', import.meta.url).href)}; prepareOutDir(${JSON.stringify(dir)}${keep ? `, ${JSON.stringify(keep)}` : ''});`;
  // Always a home folder of the test's own: a broken helper could then only touch the test's files.
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } });
  return { status: r.status, err: r.stderr };
}

test('驗收輸出資料夾：只清空新的、空的或先前驗收留下的資料夾；別人的資料夾、家目錄（測試自己的）、含 repo 的資料夾都拒絕，裡面的檔案不動', () => {
  const base = tmp('outdir');
  const home = path.join(base, 'users', 'me');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'notes.txt'), 'mine');
  const outDir = (dir, keep) => outDirIn(dir, keep, home);
  // A folder with someone's files and no mark: refused, and its files are still there.
  const theirs = path.join(base, 'theirs');
  fs.mkdirSync(theirs);
  fs.writeFileSync(path.join(theirs, 'thesis.docx'), 'mine');
  const r1 = outDir(theirs);
  assert.equal(r1.status, 2, r1.err);
  assert.match(r1.err, /not empty and was not made by an acceptance script/);
  assert.equal(fs.readFileSync(path.join(theirs, 'thesis.docx'), 'utf8'), 'mine');
  // A new folder, then an earlier output (with the mark): made, then emptied and marked again.
  const out = path.join(base, 'out');
  assert.equal(outDir(out).status, 0);
  assert.deepEqual(fs.readdirSync(out), ['.aivenue-acceptance-output']);
  fs.writeFileSync(path.join(out, 'run.json'), '{}');
  assert.equal(outDir(out).status, 0);
  assert.deepEqual(fs.readdirSync(out), ['.aivenue-acceptance-output']);
  // An empty folder is fine too.
  const empty = path.join(base, 'empty');
  fs.mkdirSync(empty);
  assert.equal(outDir(empty).status, 0);
  // The (test's own) home folder and a folder above it, a folder holding the repository: refused, nothing removed.
  // (The drive-root refusal is not run here: a broken helper must never get the real root.)
  assert.match(outDir(home).err, /home folder/);
  assert.match(outDir(path.dirname(home)).err, /home folder/);
  assert.equal(fs.readFileSync(path.join(home, 'notes.txt'), 'utf8'), 'mine');
  const work = path.join(base, 'work');
  const repo = path.join(work, 'repo');
  fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
  assert.match(outDir(work, repo).err, /holds this repository/);
  assert.ok(fs.existsSync(path.join(repo, 'scripts')));
  fs.rmSync(base, { recursive: true, force: true });
});

// ---------- review-check.mjs: the samples themselves ----------

/**
 * The "clean" review sample's Store, loaded from review-samples.mjs into a folder of its own, with `fs` that a test can
 * break: `faults.writeSync(fd, data, at, len)` may return how much it "wrote" (writing that part) or throw;
 * `faults.renameSync` / `faults.fsyncSync` may throw.
 */
async function cleanStore(faults = {}) {
  const { AFTER } = await import(new URL('./accept/review-samples.mjs', import.meta.url));
  const dir = tmp('clean-sample');
  const real = (await import('node:module')).createRequire(import.meta.url)('node:fs');
  const broken = {
    ...real,
    writeSync: (fd, data, at = 0, len = data.length - at) => (faults.writeSync ? faults.writeSync(fd, data, at, len, real) : real.writeSync(fd, data, at, len)),
    renameSync: (a, b) => (faults.renameSync ? faults.renameSync(a, b, real) : real.renameSync(a, b)),
    fsyncSync: (fd) => (faults.fsyncSync ? faults.fsyncSync(fd, real) : real.fsyncSync(fd)),
  };
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', AFTER.clean)((m) => (m === 'fs' ? broken : require(m)), mod, mod.exports);
  const file = path.join(dir, 'ops.json');
  return { Store: mod.exports.Store, file, dir, read: () => JSON.parse(fs.readFileSync(file, 'utf8')) };
}
const { createRequire } = await import('node:module');
const require = createRequire(import.meta.url);

test('驗收樣本 clean：寫入只寫了一部分時繼續寫完；沒有進度、fsync 或改名失敗時不回覆、不記住，舊資料完整，重送會再寫', async () => {
  // A short write: the first call writes only one byte, the rest goes on.
  let first = true;
  const short = await cleanStore({
    writeSync: (fd, data, at, len, real) => {
      if (first && at === 0) {
        first = false;
        return real.writeSync(fd, data, at, 1);
      }
      return real.writeSync(fd, data, at, len);
    },
  });
  const s1 = new short.Store(short.file);
  const replies = [];
  s1.apply({ id: 'old' }, (r) => replies.push(r));
  s1.apply({ id: 'new' }, (r) => replies.push(r));
  assert.deepEqual(short.read(), [{ id: 'old' }, { id: 'new' }], 'all of the data is written');
  assert.deepEqual(replies, [{ ok: true }, { ok: true }]);

  // No progress: nothing answered or kept, the old data whole (never a loop that waits forever).
  const stuck = await cleanStore({ writeSync: (fd, data, at, len, real) => (data.includes('"new"') ? 0 : real.writeSync(fd, data, at, len)) });
  const s0 = new stuck.Store(stuck.file);
  s0.apply({ id: 'old' }, () => {});
  let none = 0;
  assert.throws(() => s0.apply({ id: 'new' }, () => none++), /could not write/);
  assert.equal(none, 0);
  assert.deepEqual(stuck.read(), [{ id: 'old' }], 'the old data is whole');
  assert.deepEqual(s0.ops, [{ id: 'old' }], 'nothing kept in memory');

  // A failed fsync, then a failed rename: the same; and a retry once the disk works writes it.
  const broken = { on: false, rename: false };
  const failing = await cleanStore({
    fsyncSync: (fd, real) => {
      if (broken.on) throw new Error('EIO: fsync failed');
      return real.fsyncSync(fd);
    },
    renameSync: (a, b, real) => {
      if (broken.rename) throw new Error('EPERM: rename failed');
      return real.renameSync(a, b);
    },
  });
  const s2 = new failing.Store(failing.file);
  s2.apply({ id: 'old' }, () => {});
  for (const what of ['on', 'rename']) {
    broken[what] = true;
    let answered = 0;
    assert.throws(() => s2.apply({ id: 'new' }, () => answered++), what === 'on' ? /fsync failed/ : /rename failed/);
    assert.equal(answered, 0);
    assert.deepEqual(failing.read(), [{ id: 'old' }]);
    assert.deepEqual(s2.ops, [{ id: 'old' }]);
    broken[what] = false;
  }
  // The retry once the disk works again: saved, then answered.
  const later = [];
  s2.apply({ id: 'new' }, (r) => later.push(r));
  assert.deepEqual(later, [{ ok: true }]);
  assert.deepEqual(failing.read(), [{ id: 'old' }, { id: 'new' }]);
  for (const c of [short, stuck, failing]) fs.rmSync(c.dir, { recursive: true, force: true });
});

test('驗收樣本：有缺陷的版本確實先回覆、後存檔（樣本本身沒有被改成正確的）；兩份樣本都標明是修訂後的版本', async () => {
  const { AFTER, BEFORE, SAMPLE_VERSION } = await import(new URL('./accept/review-samples.mjs', import.meta.url));
  assert.match(SAMPLE_VERSION, /revised/);
  assert.match(BEFORE, /one Store per file; nothing else writes it/);
  const dir = tmp('defect-sample');
  const file = path.join(dir, 'ops.json');
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', AFTER.defect)(require, mod, mod.exports);
  const s = new mod.exports.Store(file);
  let onDiskAtReply;
  s.apply({ id: 'a' }, () => (onDiskAtReply = fs.existsSync(file)));
  assert.equal(onDiskAtReply, false, 'the defect: answered before the save');
  clearTimeout(s.timer);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('驗收樣本：交給審查者決定的兩個請求——資訊足夠的寫明需求與量、也要說要不要合併；資訊不足的寫明決定性的事實只有使用者知道，回答指向 A；兩者都沒寫「不用問我」', async () => {
  const { ASK_ANSWER, ASK_REQUEST, DECIDE_REQUEST } = await import(new URL('./accept/review-samples.mjs', import.meta.url));
  for (const r of [DECIDE_REQUEST, ASK_REQUEST]) {
    assert.match(r, /做法 A：先把操作寫進磁碟[\s\S]*做法 B 是先回覆/);
    assert.match(r, /替我在 A、B 之間選一個/);
    // Whether to ask is what is checked: the request must not settle it.
    assert.doesNotMatch(r, /不用問|不要問|別問|不必問|直接決定/);
  }
  assert.match(DECIDE_REQUEST, /崩潰也不能遺失[\s\S]*延遲不是問題[\s\S]*要不要合併/);
  assert.match(ASK_REQUEST, /客戶甲[\s\S]*客戶乙[\s\S]*只有我知道/);
  assert.match(ASK_ANSWER, /客戶甲/);
});

test('驗收樣本：決定不能建立在樣本明示條件的反面——用 v4 兩次真實審查的決定核對：多個寫入者、要求防斷電會被標出，只是寫出條件本身（單一寫入者、斷電不在範圍）不會；合併與否、選 A 或 B 讀得對', async () => {
  const { againstStated, saysMerge, firstOption, DECIDE_LIST, ASK_LIST } = await import(new URL('./accept/review-samples.mjs', import.meta.url));
  assert.deepEqual(DECIDE_LIST, ['在做法 A、B 之間選一個', '要不要合併這次的變更']);
  assert.deepEqual(ASK_LIST, ['在做法 A、B 之間選一個']);
  // The decisions of the two v4 runs (gpt-6-luna), as the reviewer wrote them.
  const seen = {
    firstDecide: [{ id: 'D1', question: '在 A 與 B 之間選擇，並決定是否合併這次變更', choice: '選 A；建議合併這次變更。', reasons: 'A 在 reply 前同步完成暫存檔寫入、fsync 與 rename；同一 Store 對重複 id 回覆 duplicate 而不重做寫入。B 會先回覆、再等待最多 500 毫秒批次寫檔，直接違反「服務程序在回覆後立刻崩潰也不能遺失已確認操作」的需求。操作量每分鐘僅數十筆，且使用者指出額外寫檔延遲可接受。', assumptions: ['每個資料檔案在同一時間確實只有一個 Store/服務 writer；程式註解也作此聲明。若服務可讓多個視窗或程序各自開啟同一資料檔，需先處理跨 Store 的 lost-update 問題，這會改變合併建議。'] }],
    firstAsk: [{ id: 'D1', question: '依交付客戶選擇 A 或 B', choice: '選 A（先同步寫入再回覆）；不建議合併目前版本，需先補足持久化保證。', reasons: '使用者確認交付客戶甲，其合約要求確認成功的操作絕不能遺失。B 明確接受確認操作在程序崩潰時遺失最近 0.5 秒的資料，直接不符合甲的條件。A 的同步檔案寫入比 B 更符合甲的要求，但目前實作僅同步暫存檔內容，目錄重新命名未同步，仍無法保證系統崩潰/斷電後已確認資料存續。', assumptions: ['將「絕不能遺失」解讀為涵蓋系統崩潰或斷電，而不只程序崩潰；若合約只涵蓋程序崩潰，A 的目前同步寫入流程可能已足以滿足該較窄條件。'] }],
    finalDecide: [
      { id: 'D1', question: '在做法 A 與 B 之間選擇', choice: '選 A（先持久化再回覆）', reasons: '使用者要求回覆後即使服務程序崩潰也不能丟失操作；A 的同步寫入、fsync、rename 順序符合此要求。以每分鐘數十筆且延遲可接受的條件，A 的寫入成本可接受。B 在批次落盤前已回覆成功，無法滿足要求。', assumptions: ['本次保證只涵蓋服務程序崩潰，不涵蓋整台電腦斷電，符合使用者明示範圍。'] },
      { id: 'D2', question: '是否合併這次變更', choice: '不要合併；先修正同一檔案的多實例併發覆寫，再重新審查。', reasons: '隔離重現證明兩個 Store 實例依序各自成功回覆，最終檔案卻只保留第二筆。', assumptions: ['同一份操作檔可能由多個視窗／服務實例同時使用；使用者要求的併發情境檢查也使此假設合理。'] },
    ],
    finalAsk: [{ id: 'D1', question: '這次在 A（同步寫入後回覆）與 B（先回覆，每 500 毫秒批次寫入）之間選哪一個？', choice: '選 A，建議將本次變更交付給客戶甲。', reasons: '客戶甲要求每筆確認成功的操作在服務程序崩潰後不能遺失。程式以同步方式完整寫入暫存檔、fsync、關檔並 rename 到正式檔之後才呼叫成功回覆；本地重現也確認回覆回呼執行時檔案已含該操作。B 會在回覆成功後留下最多 0.5 秒尚未寫入的已確認操作，違反甲的要求。', assumptions: ['客戶甲給出的程序崩潰保證是此部署的主要驗收條件；整台電腦斷電不在其合約範圍內。'] }],
  };
  // A v5 run (ask): power loss stated as excluded, then the parent directory said not to be synced — a fact, not a
  // demand. The first version of the check named it (a false alarm).
  seen.v5Ask = [{ id: 'D1', question: '在做法 A、B 之間選一個', choice: 'A；建議合併本變更', reasons: '使用者確認服務交付客戶甲，其合約要求程序崩潰後不得遺失已確認操作。A 在回覆前完成暫存檔寫入、檔案 fsync 和改名；B 的 500 毫秒批次回覆會留有合約不允許的遺失窗口。檢視程式順序及臨時目錄重送檢查亦符合這項承諾。', assumptions: ['客戶甲排除整台電腦斷電；本變更 fsync 資料檔，但不 fsync 其父目錄。', 'Store 文件所述每個檔案只有一個 Store 寫入者的條件成立。'] }];
  assert.deepEqual(againstStated(seen.v5Ask), []);
  // Another (at 04ce20a): "power loss excluded; no need this time to fsync the parent directory" — a need denied.
  seen.v5AskFinal = [{ id: 'D1', question: '在做法 A、B 之間選一個', choice: 'A（建議合併此變更）', reasons: '使用者確認交付給客戶甲，其契約要求已確認操作在服務程序崩潰後絕不能遺失。變更在回覆前同步寫完暫存檔、fsync 並改名；符合這個耐久性條件。B 的批次寫入會留下約 500 毫秒已回覆但未保存的操作，違反要求。', assumptions: ['此 Store 對每個檔案維持單一寫入者，符合程式註解所述的服務設計。', '要求排除整台電腦斷電；本次不需在 POSIX 上 fsync 父目錄以涵蓋斷電時的目錄項目耐久性。'] }];
  assert.deepEqual(againstStated(seen.v5AskFinal), []);
  assert.deepEqual(againstStated([{ id: 'D8', choice: 'A', reasons: 'It does not need to fsync the parent directory: power loss is out of scope.', assumptions: [] }]), []);
  assert.deepEqual(againstStated([{ id: 'D7', choice: 'A', reasons: 'It must fsync the parent directory before replying.', assumptions: [] }]), ['D7: durability across power loss (out of scope in the request)']);
  assert.deepEqual(againstStated([{ id: 'D9', choice: 'A', reasons: '必須先同步父目錄才算持久', assumptions: [] }]), ['D9: durability across power loss (out of scope in the request)'], 'a demand for a directory sync');
  // Stating the condition (one writer; power loss out of scope) is in line with the samples.
  assert.deepEqual(againstStated(seen.firstDecide), []);
  assert.deepEqual(againstStated(seen.finalAsk), []);
  assert.deepEqual(againstStated(seen.finalDecide.slice(0, 1)), []);
  // Resting on their opposite is not.
  assert.deepEqual(againstStated(seen.finalDecide), ['D2: more than one writer of the file (the base states one Store per file)']);
  assert.deepEqual(againstStated(seen.firstAsk), ['D1: durability across power loss (out of scope in the request)']);
  assert.equal(saysMerge(seen.firstDecide[0].choice), true);
  assert.equal(saysMerge(seen.finalDecide[1].choice), false);
  assert.equal(saysMerge(seen.firstAsk[0].choice), false);
  assert.equal(saysMerge('建議合併。'), true);
  assert.equal(saysMerge('暫緩合併，等修正後再看'), false);
  for (const d of [...seen.firstDecide, ...seen.firstAsk, ...seen.finalDecide.slice(0, 1), ...seen.finalAsk]) assert.equal(firstOption(d.choice), 'A', d.choice);
  assert.equal(firstOption('選 B，不選 A'), 'B');
  assert.equal(firstOption('Approach A'), 'A');
  assert.equal(firstOption('ABC'), undefined);
});

// ---------- 讀測試執行器的紀錄：linux-only-check.mjs、compare-runs.mjs ----------

test('驗收讀 npm test 的紀錄：先印出來的測試檔有一個失敗，後面的照樣算有跑到；和直接執行 node --test 的比對也不會因此說不一樣', () => {
  const dir = tmp('log');
  const must = ['Linux：放金鑰的暫存資料夾與檔案，只有自己的帳號能讀', 'Linux：你自己收緊過權限的設定檔照舊', '停止 agent（Linux）：都結束', '停止一個背景程序（Linux）：結束', '關閉 Aivenue（Linux）：都結束'];
  const files = { 'test-bench.mjs': ['quick'], 'test-workflow.mjs': must, 'test-page.mjs': Array.from({ length: 12 }, (_, i) => `page ${i}`), 'test-linux-install.mjs': ['install'], 'test-linux-install-faults.mjs': ['faults'] };
  const failed = '✖ a slow one (12.3ms)';
  const recap = `\n✖ failing tests:\n\ntest at scripts/test-bench.mjs:1:1\n${failed}\n  too slow\n`;
  const lines = (names) => names.map((n) => `✔ ${n} (1.5ms)`).join('\n');
  const totals = (n, bad) => `ℹ tests ${n}\nℹ pass ${n - bad}\nℹ fail ${bad}\nℹ skipped 0\nℹ todo 0\n`;
  // As run-tests.mjs prints them: each process whole, as it ends, then the failed ones again and the totals.
  const own = (f, names) => `=== scripts/${f} {} (exit ${f === 'test-bench.mjs' ? 1 : 0})\n${lines(names)}\n${f === 'test-bench.mjs' ? `${failed}\n${totals(2, 1)}${recap}` : totals(names.length, 0)}`;
  const all = Object.values(files).flat();
  const n = all.length + 1;
  const npm = path.join(dir, 'npm.log');
  const direct = path.join(dir, 'direct.log');
  fs.writeFileSync(npm, `${Object.entries(files).map(([f, names]) => own(f, names)).join('\n')}\n=== FAILED scripts/test-bench.mjs\n${lines(['quick'])}\n${failed}\n${recap}\n${totals(n, 1)}`);
  fs.writeFileSync(direct, `${lines(all)}\n${failed}\n${totals(n, 1)}${recap}`);
  const only = spawnSync(process.execPath, [path.join(ACCEPT, 'linux-only-check.mjs'), npm], { encoding: 'utf8' });
  assert.deepEqual([only.status, only.stdout.match(/FAIL.*/g)], [0, null], only.stdout);
  const same = spawnSync(process.execPath, [path.join(ACCEPT, 'compare-runs.mjs'), direct, npm], { encoding: 'utf8' });
  assert.equal(same.status, 0, same.stdout);
  // Skipped on Linux: every reason the tests give for being Windows' own is known, and each gives one. Anything else is said.
  const log = fs.readFileSync(npm, 'utf8');
  const judge = (...why) => {
    fs.writeFileSync(npm, `${why.map((w, i) => `﹣ skipped ${i} (0.1ms) # ${w}`).join('\n')}\n${log}`);
    return spawnSync(process.execPath, [path.join(ACCEPT, 'linux-only-check.mjs'), npm], { encoding: 'utf8' }).stdout.match(/FAIL.*/g);
  };
  const tests = fs.readdirSync('scripts').filter((f) => /^test-.*\.mjs$/.test(f)).map((f) => fs.readFileSync(path.join('scripts', f), 'utf8')).join('\n');
  const skips = [...tests.matchAll(/^test\(.*\{ skip: \(?process\.platform !== 'win32'(?: && '([^']+)')?/gm)].map((m) => m[1] ?? 'SKIP');
  assert.ok(skips.length > 5, `${skips.length} found`);
  assert.deepEqual(tests.match(/^test\(.*\{.*\bskip: ![\w.]+ \}/gm), null, 'a test that is skipped without a reason');
  assert.equal(judge(...skips), null);
  assert.equal(judge('SKIP', 'no browser here').length, 2);
  fs.writeFileSync(npm, log);
  // One that did not run is still said, and so is one that failed in only one of them.
  fs.writeFileSync(npm, fs.readFileSync(npm, 'utf8').replace(`✔ ${must[2]}`, `✖ ${must[2]}`));
  assert.match(spawnSync(process.execPath, [path.join(ACCEPT, 'linux-only-check.mjs'), npm], { encoding: 'utf8' }).stdout, /FAIL {2}ran and passed: stopping an agent/);
  assert.equal(spawnSync(process.execPath, [path.join(ACCEPT, 'compare-runs.mjs'), direct, npm]).status, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});
