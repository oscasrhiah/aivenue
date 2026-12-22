import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { build } from 'esbuild';
import { test } from './lib/test-shard.mjs';

// What a workflow changed, line by line (packages/core/src/changes.ts), with the real git on throwaway repositories.
const bundled = await build({
  stdin: { contents: `export * from './packages/core/src/changes'; export { applyWorktree, createWorktree, gitStamp, keepWorktree, noFilters } from './packages/core/src/worktree'; export { diffSnapshots, snapshot } from './packages/core/src/outputs'; export { diffRows } from './packages/ui/src/diffRows';`, resolveDir: process.cwd() },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
  logLevel: 'silent',
});
const mod = { exports: {} };
new Function('require', 'module', 'exports', bundled.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
const C = mod.exports;

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const write = (dir, files) => {
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), text);
  }
};
/**
 * Files written long ago, as a user's are: git then trusts its index about them. (Those written in the same moment as
 * the index it reads again, which would hide what happens to an untouched file.)
 */
const old = (dir, files) => {
  write(dir, files);
  for (const f of Object.keys(files)) fs.utimesSync(path.join(dir, f), 1600000000, 1600000000);
};
/** A throwaway project in git with these files committed; \`config\`: its own git settings. */
function project(files, config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-changes-'));
  const cwd = path.join(dir, 'proj');
  fs.mkdirSync(cwd);
  git(cwd, 'init', '-q');
  for (const [k, v] of Object.entries({ 'core.autocrlf': 'false', ...config })) git(cwd, 'config', k, v);
  old(cwd, files);
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', 'first');
  return { cwd, dir, changes: path.join(dir, 'run', 'changes') };
}
/** Every file below a folder and its bytes, as one number: the user's .git is the same afterwards, byte for byte. */
const print = (dir) => {
  const h = createHash('sha256');
  for (const f of fs.readdirSync(dir, { recursive: true }).map(String).sort()) if (fs.statSync(path.join(dir, f)).isFile()) h.update(`${f}\0`).update(fs.readFileSync(path.join(dir, f)));
  return h.digest('hex');
};
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mNk+M9Qz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC', 'base64');
/** A git filter program (as Git LFS is one) that leaves a mark each time git runs it. */
function filter(dir) {
  const mark = path.join(dir, 'filter-ran');
  const script = path.join(dir, 'filter.cjs');
  fs.writeFileSync(script, `require('fs').appendFileSync(${JSON.stringify(mark)}, 'x'); process.stdin.pipe(process.stdout);`);
  const line = `"${process.execPath.replace(/\\/g, '/')}" "${script.replace(/\\/g, '/')}"`;
  return { config: { 'filter.mark.clean': line, 'filter.mark.smudge': line, 'filter.mark.required': 'true' }, runs: () => (fs.existsSync(mark) ? fs.readFileSync(mark, 'utf8').length : 0) };
}

/** A workflow in `cwd`: its start is kept, `work` changes files, its end is kept. Then: what one file's window shows. */
async function workflow(cwd, changes, work, { goesOn } = {}) {
  const base = C.snapshot(cwd);
  const start = await C.recordStart(changes, cwd);
  await work(base);
  const now = C.snapshot(cwd);
  const rows = C.diffSnapshots(cwd, base, now);
  const why = start.why ?? (await C.recordEnd(changes, cwd, base, now, rows, { goesOn }));
  return { base, start, why, rows, change: (f) => C.savedChange(changes, cwd, f), lines: async (f) => C.diffRows((await C.savedChange(changes, cwd, f)).diff ?? '').filter((r) => r.kind === 'add' || r.kind === 'del').map((r) => (r.kind === 'add' ? '+' : '-') + r.text) };
}

test('隔離副本的差異：列出新增、修改、刪除、改名與各幾行，點開看得到改了哪幾行；圖片只列名稱；看的時候不執行 git 的篩選程式，也不動使用者的 .git，之後照樣套用得了', async () => {
  const { cwd, dir, changes } = project({
    'src/table.js': 'one\ntwo\nthree\nfour\nfive\nsix\n',
    'old.txt': 'gone\n',
    'list.js': 'a\nb\nc\nd\ne\nf\ng\nh\n',
    'crlf.txt': 'a\r\nb\r\n',
    'chart.png': PNG,
    'big.mark': 'v1\n',
    '.gitattributes': '*.mark filter=mark\n',
  }, { 'core.splitIndex': 'true', 'splitIndex.maxPercentChange': '0' });
  const f = filter(dir);
  for (const [k, v] of Object.entries(f.config)) git(cwd, 'config', k, v);
  const wt = await C.createWorktree(cwd, path.join(dir, 'home'), 'r1');
  write(wt.path, { 'src/table.js': 'one\ntwo\n3\nfour\nfive\nsix\nseven\n', 'app/[id] 頁面.tsx': 'export {};\n', 'chart.png': Buffer.concat([PNG, PNG]), 'crlf.txt': 'a\nb\n', 'big.mark': 'v2\n', '說明.txt': '' });
  fs.rmSync(path.join(wt.path, 'old.txt'));
  fs.renameSync(path.join(wt.path, 'list.js'), path.join(wt.path, 'grid.js'));
  fs.appendFileSync(path.join(wt.path, 'grid.js'), 'i\n');
  // What an agent committed itself in the copy counts too: compared with the start, not with its last commit.
  git(wt.path, 'add', 'src');
  git(wt.path, 'commit', '-q', '-m', 'by the agent');
  const before = [print(path.join(cwd, '.git')), f.runs()];
  const [list] = await Promise.all([C.copyChanges(wt, changes), C.copyChanges(wt, changes)]);
  assert.deepEqual(list.map((x) => [x.status, x.path, x.from, x.add, x.del]), [
    ['added', 'app/[id] 頁面.tsx', undefined, 1, 0],
    ['modified', 'big.mark', undefined, 1, 1],
    ['modified', 'chart.png', undefined, undefined, undefined],
    ['modified', 'crlf.txt', undefined, 0, 0],
    ['renamed', 'grid.js', 'list.js', 1, 0],
    ['deleted', 'old.txt', undefined, 0, 1],
    ['modified', 'src/table.js', undefined, 2, 1],
    ['added', '說明.txt', undefined, 0, 0],
  ].sort((a, b) => a[1].localeCompare(b[1])));
  const change = async (p, from) => C.copyFileChange(wt, changes, { path: p, from });
  assert.deepEqual(C.diffRows((await change('src/table.js')).diff).map((r) => `${r.n} ${r.kind} ${r.text}`), ['1 same one', '2 same two', '3 del three', '3 add 3', '4 same four', '5 same five', '6 same six', '7 add seven']);
  assert.deepEqual(C.diffRows((await change('grid.js', 'list.js')).diff).filter((r) => r.kind !== 'same').map((r) => [r.kind, r.text]), [['gap', ''], ['add', 'i']]);
  assert.match((await change('app/[id] 頁面.tsx')).diff, /^@@[^\n]*\n\+export \{\};$/);
  assert.match((await change('old.txt')).diff, /\n-gone$/);
  assert.match((await change('chart.png')).note, /圖片、二進位檔/);
  assert.match((await change('crlf.txt')).note, /只有換行字元不同/);
  assert.match((await change('說明.txt')).note, /空白的檔案/);
  assert.deepEqual([print(path.join(cwd, '.git')), f.runs()], before);
  await C.applyWorktree(wt);
  assert.equal(fs.readFileSync(path.join(cwd, 'grid.js'), 'utf8'), 'a\nb\nc\nd\ne\nf\ng\nh\ni\n');
  assert.ok(!fs.existsSync(path.join(cwd, 'old.txt')));
});

test('隔離副本改了不是 UTF-8 的檔案（例如 Big5），也套用得回專案，一個位元組都不差', async () => {
  // 「中文」 and 「說明」 in Big5; the bytes are no UTF-8.
  const big5 = (...lines) => Buffer.concat(lines.flatMap((l) => [Buffer.from(l), Buffer.from('\n')]));
  const [zh, info] = [[0xa4, 0xa4, 0xa4, 0xe5], [0xbb, 0xa1, 0xa9, 0xfa]];
  const { cwd, dir } = project({ 'old.txt': big5(zh, info), 'a.txt': 'one\n' });
  const wt = await C.createWorktree(cwd, path.join(dir, 'home'), 'r1');
  const now = big5(zh, [0x54, 0x57, 0x4f], info);
  fs.writeFileSync(path.join(wt.cwd, 'old.txt'), now);
  fs.writeFileSync(path.join(wt.cwd, 'new.txt'), big5(info));
  await C.applyWorktree(wt);
  assert.ok(fs.readFileSync(path.join(cwd, 'old.txt')).equals(now));
  assert.ok(fs.readFileSync(path.join(cwd, 'new.txt')).equals(big5(info)));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Windows：換行由電腦的 git 設定決定時（Git for Windows 安裝時的預設），隔離副本改過的檔案套用回來仍是 CRLF', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  const { cwd, dir } = project({ 'a.txt': 'one\r\ntwo\r\nthree\r\n' }, { 'core.autocrlf': 'true' });
  git(cwd, 'config', '--unset', 'core.autocrlf');
  const system = path.join(dir, 'system-gitconfig');
  fs.writeFileSync(system, '[core]\n\tautocrlf = true\n');
  const was = process.env.GIT_CONFIG_SYSTEM;
  process.env.GIT_CONFIG_SYSTEM = system;
  try {
    const wt = await C.createWorktree(cwd, path.join(dir, 'home'), 'r1');
    assert.equal(fs.readFileSync(path.join(wt.cwd, 'a.txt'), 'utf8'), 'one\r\ntwo\r\nthree\r\n', 'the copy is what the user has');
    fs.writeFileSync(path.join(wt.cwd, 'a.txt'), 'one\r\nTWO\r\nthree\r\n');
    await C.applyWorktree(wt);
    assert.equal(fs.readFileSync(path.join(cwd, 'a.txt'), 'utf8'), 'one\r\nTWO\r\nthree\r\n');
  } finally {
    if (was === undefined) delete process.env.GIT_CONFIG_SYSTEM;
    else process.env.GIT_CONFIG_SYSTEM = was;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('隔離副本：工作流中才加進 git 設定的篩選程式不會被執行，也不套用、不保留，並說明；原本就有的（例如 Git LFS）照常', async () => {
  for (const action of ['applyWorktree', 'keepWorktree']) {
    const { cwd, dir } = project({ 'a.txt': 'one\n' });
    const wt = await C.createWorktree(cwd, path.join(dir, 'home'), 'r1');
    const planted = filter(dir);
    for (const [k, v] of Object.entries(planted.config)) git(wt.path, 'config', k, v);
    write(wt.cwd, { 'a.txt': 'TWO\n', '.gitattributes': '*.txt filter=mark\n' });
    await assert.rejects(C[action](wt), /篩選程式|filter program/, action);
    assert.equal(planted.runs(), 0, action);
    assert.equal(fs.readFileSync(path.join(cwd, 'a.txt'), 'utf8'), 'one\n');
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // One of the user's own, there before: a push by the agent in between (it writes the branch down) changes nothing.
  const own = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-filter-'));
  const theirs = filter(own);
  const { cwd, dir } = project({ 'a.txt': 'one\n', '.gitattributes': '*.txt filter=mark\n' }, theirs.config);
  const wt = await C.createWorktree(cwd, path.join(dir, 'home'), 'r1');
  git(wt.path, 'config', 'branch.feature.remote', 'origin');
  write(wt.cwd, { 'a.txt': 'TWO\n' });
  await C.applyWorktree(wt);
  assert.equal(fs.readFileSync(path.join(cwd, 'a.txt'), 'utf8'), 'TWO\n');
  assert.ok(theirs.runs() > 0);
  for (const d of [dir, own]) fs.rmSync(d, { recursive: true, force: true });
});

test('agent 推送或設定名字時 git 自己記下的，不算改了 git 設定；其他任何一行都算，藏在同一段裡也一樣', () => {
  const { cwd, dir } = project({ 'a.txt': 'one\n' });
  const config = path.join(cwd, '.git', 'config');
  const before = fs.readFileSync(config, 'utf8');
  const stamp = C.gitStamp(cwd);
  const with_ = (text) => (fs.writeFileSync(config, before + text), C.gitStamp(cwd));
  const branch = '[branch "feature/x"]\n\tremote = origin\n\tmerge = refs/heads/feature/x\n';
  assert.equal(with_(branch), stamp, 'git push -u');
  assert.equal(with_(`${branch}[user]\n\tname = agent\n\temail = agent@localhost\n[branch "y"]\n\tremote = origin\n`), stamp, 'git config user.name');
  for (const text of ['[core]\n\tfsmonitor = evil\n', `${branch}\t[core]\n\tfsmonitor = evil\n`, `${branch}\t[core] fsmonitor = evil\n`, '[branch "x"]\n\tremote = a\\\n[core]\n\tfsmonitor = evil\n', '[branchless]\n\tx = y\n', '[user] name = x\n[filter "x"]\n\tclean = evil\n'])
    assert.notEqual(with_(text), stamp, text);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('設定成每個 commit 都要簽章的專案，隔離模式照樣能用：Aivenue 自己的 commit 不簽', async () => {
  const { cwd, dir } = project({ 'a.txt': 'one\n' }, { 'gpg.program': 'aivenue-no-such-gpg' });
  git(cwd, 'config', 'commit.gpgsign', 'true');
  const wt = await C.createWorktree(cwd, path.join(dir, 'home'), 'r1');
  write(wt.cwd, { 'a.txt': 'TWO\n' });
  await C.keepWorktree(wt);
  assert.equal(git(cwd, 'show', 'aivenue/r1:a.txt'), 'TWO\n');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('差異太長時只給前 2,000 行，很長的行只給前 1,000 個字，並說明；Windows 上 Big5 的檔案讀得懂', async () => {
  const { cwd, dir, changes } = project({ 'long.txt': '', 'min.js': 'x\n', 'big5.txt': 'a\n' });
  const wt = await C.createWorktree(cwd, path.join(dir, 'home'), 'r1');
  write(wt.path, { 'long.txt': Array.from({ length: 5000 }, (_, i) => `line ${i}\n`).join(''), 'min.js': `${'y'.repeat(300000)}\n`, 'big5.txt': Buffer.from([0xa4, 0xa4, 0xa4, 0xe5, 0x0a]) });
  await C.copyChanges(wt, changes);
  const long = await C.copyFileChange(wt, changes, { path: 'long.txt' });
  assert.equal(long.diff.split('\n').length, 2000);
  assert.match(long.note, /只顯示前 2,000 行/);
  const min = await C.copyFileChange(wt, changes, { path: 'min.js' });
  assert.ok(min.diff.length < 1100, `${min.diff.length} characters`);
  assert.match(min.note, /前 1,000 個字/);
  if (process.platform === 'win32' && /950/.test(execFileSync('cmd', ['/d', '/c', 'chcp'], { encoding: 'latin1' }))) assert.match((await C.copyFileChange(wt, changes, { path: 'big5.txt' })).diff, /\+中文/);
});

test('和工作流開始時比：你自己先前沒 commit 的改動不會混進來；新增、刪除、沒進版控的檔案都看得到；連同 git 的篩選程式在內，使用者的 .git 一個位元組都沒變', async () => {
  const { cwd, dir, changes } = project({ 'a.txt': 'one\ntwo\nthree\n', 'gone.txt': 'g\n', 'same.txt': 's\n', 'untouched.txt': 'u\n', 'big.mark': 'v1\n', '.gitattributes': '*.mark filter=mark\n', '子目錄/深 [1].md': '# 標題\n' });
  const f = filter(dir);
  for (const [k, v] of Object.entries(f.config)) git(cwd, 'config', k, v);
  // The user's own: a stash, a staged file, changed lines, files not in git, one just written that a filter handles.
  write(cwd, { 'a.txt': 'stashed\n' });
  git(cwd, 'stash');
  write(cwd, { 'staged.txt': 'staged\n' });
  git(cwd, 'add', 'staged.txt');
  write(cwd, { 'a.txt': 'one\ntwo\nthree\nmine\n', 'notes.txt': 'x\r\ny\n', 'draft.txt': 'd\n', 'big.mark': 'v2\n', 'idle.txt': 'not changed\n' });
  git(cwd, 'add', 'big.mark');
  write(cwd, { 'big.mark': 'v3\n' });
  const before = [print(path.join(cwd, '.git')), f.runs()];
  const w = await workflow(cwd, changes, () => {
    write(cwd, { 'a.txt': 'one\nTWO\nthree\nmine\nagent\n', 'new.txt': 'n\n', 'notes.txt': 'x\r\ny\nz\n', 'same.txt': 's\n', 'big.mark': 'v4\n', '子目錄/深 [1].md': '# 標題\n\n內容\n', 'staged.txt': 'staged\nmore\n' });
    fs.rmSync(path.join(cwd, 'gone.txt'));
    fs.rmSync(path.join(cwd, 'draft.txt'));
    fs.utimesSync(path.join(cwd, 'same.txt'), 1, 1);
  });
  assert.equal(w.why, undefined);
  assert.deepEqual([print(path.join(cwd, '.git')), f.runs()], before);
  assert.deepEqual(await w.lines('a.txt'), ['-two', '+TWO', '+agent']);
  assert.deepEqual(await w.lines('notes.txt'), ['+z']);
  assert.deepEqual(await w.lines('staged.txt'), ['+more']);
  assert.deepEqual(await w.lines('new.txt'), ['+n']);
  assert.deepEqual(await w.lines('gone.txt'), ['-g']);
  assert.deepEqual(await w.lines('draft.txt'), ['-d']);
  assert.deepEqual(await w.lines('子目錄/深 [1].md'), ['+', '+內容']);
  assert.deepEqual(await w.lines('big.mark'), ['-v3', '+v4']);
  assert.match((await w.change('same.txt')).note, /內容和開始時相同/);
  assert.equal(await w.change('untouched.txt'), undefined);
  // Only the changed files are kept once it is over, each before and after.
  assert.deepEqual(fs.readdirSync(changes).sort(), ['bytes', 'end.json']);
  assert.equal(fs.readdirSync(path.join(changes, 'bytes')).length, 8 * 2 - 1);
  // Changed again since: the window shows how the workflow left it, and says so.
  assert.equal((await w.change('a.txt')).later, undefined);
  fs.appendFileSync(path.join(cwd, 'a.txt'), 'after\n');
  assert.equal((await w.change('a.txt')).later, true);
  assert.deepEqual(await w.lines('a.txt'), ['-two', '+TWO', '+agent']);
});

test('換行字元：git 存 LF、資料夾裡是 CRLF 的檔案（Windows 的預設，git 設定不在專案裡）只列真的改到的行；整份只換了換行字元會說明；有沒有 BOM 都一樣', async () => {
  for (const autocrlf of ['true', 'false']) {
    const { cwd, changes } = project({ 'x.txt': 'x\n' });
    git(cwd, 'config', '--unset', 'core.autocrlf');
    old(cwd, { 'a.txt': 'one\r\ntwo\r\nthree\r\n', 'touched.txt': 'a\r\nb\r\n', 'flipped.txt': 'a\r\nb\r\n', 'bom.txt': '\ufeffone\r\ntwo\r\n', 'plain.txt': 'one\ntwo\n' });
    git(cwd, '-c', `core.autocrlf=${autocrlf}`, 'add', '-A');
    git(cwd, '-c', `core.autocrlf=${autocrlf}`, 'commit', '-q', '-m', 'second');
    const w = await workflow(cwd, changes, () => {
      write(cwd, { 'a.txt': 'one\r\nTWO\r\nthree\r\n', 'touched.txt': 'a\r\nb\r\n', 'flipped.txt': 'a\nb\n', 'bom.txt': '\ufeffone\r\n2\r\n', 'plain.txt': '\ufeffone\ntwo\n' });
      fs.utimesSync(path.join(cwd, 'touched.txt'), 1, 1);
    });
    assert.deepEqual(await w.lines('a.txt'), ['-two', '+TWO'], `core.autocrlf=${autocrlf}`);
    assert.match((await w.change('touched.txt')).note, /內容和開始時相同/);
    assert.match((await w.change('flipped.txt')).note, /只有換行字元不同/);
    assert.deepEqual(await w.lines('bom.txt'), ['-two', '+2']);
    assert.deepEqual(await w.lines('plain.txt'), ['-one', '+\ufeffone']);
  }
});

test('沒有比較的檔案都說得出原因：被 .gitignore 排除的（工作流中才拿掉排除的也算，不會當成新增）、太大的、當時讀不到的、git 會先轉換的、使用者叫 git 不要看的', async () => {
  const { cwd, dir, changes } = project({ 'a.txt': 'a\n', 'local.cfg': 'x\n', 'model.mark': 'v1\n', '.gitattributes': '*.mark filter=mark\n', '.gitignore': '.env\nlogs/\n' }, {});
  const f = filter(dir);
  for (const [k, v] of Object.entries(f.config)) git(cwd, 'config', k, v);
  git(cwd, 'update-index', '--assume-unchanged', 'local.cfg');
  write(cwd, { '.env': 'KEY=mine\n', 'local.cfg': 'y\n', 'small.txt': 's\n', 'locked.txt': 'l\n', 'data.bin': '' });
  fs.truncateSync(path.join(cwd, 'data.bin'), 201 * 1024 * 1024);
  const real = fs.promises.copyFile;
  fs.promises.copyFile = (from, ...rest) => (String(from).endsWith('locked.txt') ? Promise.reject(Object.assign(new Error('EBUSY'), { code: 'EBUSY' })) : real(from, ...rest));
  let w;
  try {
    w = await workflow(cwd, changes, () => {
      write(cwd, { '.gitignore': 'logs/\n', '.env': 'KEY=changed\n', 'local.cfg': 'z\n', 'small.txt': 'S\n', 'locked.txt': 'L\n', 'logs/run.log': 'log\n', 'model.mark': 'v2\n' });
      fs.truncateSync(path.join(cwd, 'data.bin'), 10);
    });
  } finally {
    fs.promises.copyFile = real;
  }
  assert.equal(w.start.left, 2);
  assert.deepEqual(await w.lines('small.txt'), ['-s', '+S']);
  for (const [file, why] of [['.env', /沒有納入 git/], ['logs/run.log', /沒有納入 git/], ['data.bin', /太大/], ['locked.txt', /讀不到/], ['model.mark', /先轉換它/], ['local.cfg', /無法確定/]]) {
    const c = await w.change(file);
    assert.ok(c.none && why.test(c.note), `${file}: ${JSON.stringify(c)}`);
  }
});

test('不是 git 專案、git 設定在工作流中被改動、開始時的內容不在了：說明原因，不比較；git 設定之後才改的，之前的差異照樣看得到', async () => {
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-changes-'));
  fs.writeFileSync(path.join(plain, 'a.txt'), 'a');
  assert.match((await C.recordStart(path.join(plain, 'changes'), plain)).why, /不是 git 專案/);
  const { cwd, changes } = project({ 'a.txt': 'a\n' });
  const changed = await workflow(cwd, changes, () => {
    write(cwd, { 'a.txt': 'b\n' });
    git(cwd, 'config', 'core.fsmonitor', 'touch pwned');
  });
  assert.match(changed.why, /git 設定在工作流進行中被改動/);
  assert.deepEqual(fs.readdirSync(path.join(changes, 'bytes')), []);
  const fine = await workflow(cwd, changes, () => write(cwd, { 'a.txt': 'c\n' }));
  git(cwd, 'config', 'branch.main.remote', 'origin');
  assert.deepEqual(await fine.lines('a.txt'), ['-b', '+c']);
  // A filter program that could not be turned off (its name has a "="): git does not look.
  git(cwd, 'config', 'filter.a=b.clean', 'touch pwned');
  assert.match((await C.recordStart(path.join(plain, 'changes'), cwd)).why, /名稱特殊的篩選程式/);
  // Not even the project has to be there still.
  fs.rmSync(cwd, { recursive: true, force: true });
  assert.deepEqual(await fine.lines('a.txt'), ['-b', '+c']);
});

test('讀不出 git 設定時，不知道要關掉哪些篩選程式，就不當成一個都沒有', async () => {
  const { cwd } = project({ 'a.txt': 'a\n' }, { 'filter.mark.clean': 'cat' });
  // (The user's own settings may name others, Git LFS for one.)
  const mark = async () => (await C.noFilters(cwd)).filter((x) => x.startsWith('filter.mark.'));
  assert.deepEqual(await mark(), ['filter.mark.clean=', 'filter.mark.smudge=', 'filter.mark.process=', 'filter.mark.required=false']);
  git(cwd, 'config', '--remove-section', 'filter.mark');
  assert.deepEqual(await mark(), []);
  fs.appendFileSync(path.join(cwd, '.git/config'), '[filter "x\n');
  await assert.rejects(C.noFilters(cwd), /config/);
});

test('停止的工作流：沒改到的檔案不留內容（沒進版控的可能很多），接續時再留一次；停止期間你改過的就說無法確定，不會拿錯的內容來比', async () => {
  const { cwd, changes } = project({ 'a.txt': 'a\n' });
  write(cwd, { 'one.txt': '1\n', 'two.txt': '2\n', 'three.txt': '3\n' });
  const w = await workflow(cwd, changes, () => write(cwd, { 'a.txt': 'A\n', 'one.txt': 'I\n' }), { goesOn: true });
  assert.equal(fs.readdirSync(path.join(changes, 'bytes')).length, 4, 'a.txt and one.txt, before and after');
  write(cwd, { 'three.txt': 'by hand\n' });
  assert.deepEqual(await C.recordStart(changes, cwd, { goesOn: true }), {});
  write(cwd, { 'one.txt': 'II\n', 'two.txt': 'II\n', 'three.txt': 'III\n' });
  const now = C.snapshot(cwd);
  const rows = C.diffSnapshots(cwd, w.base, now);
  assert.equal(await C.recordEnd(changes, cwd, w.base, now, rows), undefined);
  assert.deepEqual([await w.lines('a.txt'), await w.lines('one.txt'), await w.lines('two.txt')], [['-a', '+A'], ['-1', '+II'], ['-2', '+II']]);
  assert.match((await w.change('three.txt')).note, /無法確定這個檔案開始時的內容/);
  assert.deepEqual(rows.map((r) => [r.path, r.restore]), [['a.txt', 'can'], ['one.txt', 'can'], ['three.txt', undefined], ['two.txt', 'can']]);
});

test('工作資料夾是專案裡的子資料夾、或另一份 git worktree 時也一樣；只看工作資料夾裡的檔案', async () => {
  const { cwd, dir, changes } = project({ 'pkg/a.txt': 'a\n', 'pkg/b.txt': 'b\n', 'other/b.txt': 'b\n' });
  const linked = path.join(dir, 'linked');
  git(cwd, 'worktree', 'add', '-q', '-b', 'side', linked);
  for (const root of [cwd, linked]) {
    const pkg = path.join(root, 'pkg');
    write(root, { 'pkg/b.txt': 'mine\n', 'pkg/mine.txt': 'm\n', 'other/mine.txt': 'm\n' });
    const before = print(path.join(cwd, '.git'));
    const w = await workflow(pkg, changes, () => write(pkg, { 'a.txt': 'A\n', 'b.txt': 'B\n', 'mine.txt': 'M\n', 'new.txt': 'n\n' }));
    assert.deepEqual([w.why, await w.lines('a.txt'), await w.lines('b.txt'), await w.lines('mine.txt'), await w.lines('new.txt')], [undefined, ['-a', '+A'], ['-mine', '+B'], ['-m', '+M'], ['+n']]);
    assert.equal(print(path.join(cwd, '.git')), before);
  }
});

test('和 git 的索引同一個時刻、大小也一樣的改動不會漏掉：開始時的內容是你改過的，不是 git 記的', async () => {
  const { cwd, changes } = project({ 'race.txt': 'one\n' }, { 'core.trustctime': 'false' });
  // The index says it holds "one", written when the index itself was: git has to look at the content.
  fs.utimesSync(path.join(cwd, '.git', 'index'), 1600000000, 1600000000);
  old(cwd, { 'race.txt': 'two\n' });
  const w = await workflow(cwd, changes, () => write(cwd, { 'race.txt': 'six\n' }));
  assert.deepEqual(await w.lines('race.txt'), ['-two', '+six']);
});

test('還沒有任何 commit 的專案、檔案大小寫和 git 記的不同（Windows）、檔案變成連結：都比得出來', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-changes-'));
  const cwd = path.join(dir, 'proj');
  fs.mkdirSync(cwd);
  git(cwd, 'init', '-q');
  write(cwd, { 'a.txt': 'a\n', constructor: 'x\n' });
  const w = await workflow(cwd, path.join(dir, 'changes'), () => write(cwd, { 'a.txt': 'b\n', 'c.txt': 'c\n', constructor: 'y\n', toString: 'z\n' }));
  assert.deepEqual([await w.lines('a.txt'), await w.lines('c.txt'), await w.lines('constructor'), await w.lines('toString')], [['-a', '+b'], ['+c'], ['-x', '+y'], ['+z']]);
  if (process.platform !== 'win32') {
    const two = await workflow(cwd, path.join(dir, 'two'), () => {
      fs.rmSync(path.join(cwd, 'a.txt'));
      fs.symlinkSync('/etc/hostname', path.join(cwd, 'a.txt'));
    });
    assert.match((await two.change('a.txt')).note, /現在是指向 \/etc\/hostname 的連結/);
    return;
  }
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', 'first');
  fs.renameSync(path.join(cwd, 'a.txt'), path.join(cwd, 'A.txt'));
  const cased = await workflow(cwd, path.join(dir, 'cased'), () => write(cwd, { 'A.txt': 'z\n' }));
  assert.deepEqual(await cased.lines('A.txt'), ['-b', '+z']);
});

// ---------- 還原 ----------

/** Every file of a folder but git's, byte for byte, and its folders. */
const state = (cwd) => Object.fromEntries(fs.readdirSync(cwd, { recursive: true }).map(String).filter((f) => !/^\.git([\\/]|$)/.test(f)).sort().map((f) => {
  const st = fs.lstatSync(path.join(cwd, f));
  return [f.replace(/\\/g, '/'), st.isDirectory() ? '(folder)' : st.isSymbolicLink() ? `(link) ${fs.readlinkSync(path.join(cwd, f))}` : fs.readFileSync(path.join(cwd, f), 'latin1')];
}));
const restoreAll = (changes, cwd, rows, o = {}) => C.restore(changes, cwd, rows, { ready: () => {}, ...o });

test('全部還原：每個檔案回到工作流開始時的樣子，一個位元組都不差（換行字元、你自己沒 commit 的行、沒進版控的檔案都在），新的檔案和資料夾移除；取消還原後又回到還原前', async () => {
  const { cwd, changes } = project({ 'x.txt': 'x\n' });
  git(cwd, 'config', '--unset', 'core.autocrlf');
  // As on Windows by default: in git with LF, in the folder with CRLF, and nothing in the project's own settings says so.
  old(cwd, { 'crlf.txt': 'one\r\ntwo\r\n', 'gone/deep/crlf.txt': 'a\r\nb\r\n', 'logo.png': PNG, 'run.sh': '#!/bin/sh\n', '名稱 [1].md': '# 一\n' });
  if (process.platform !== 'win32') fs.chmodSync(path.join(cwd, 'run.sh'), 0o755);
  git(cwd, '-c', 'core.autocrlf=true', 'add', '-A');
  git(cwd, '-c', 'core.autocrlf=true', 'commit', '-q', '-m', 'second');
  write(cwd, { 'x.txt': 'x\nmine\n', 'mixed.txt': 'a\r\nb\nc', 'draft.bin': Buffer.from([0, 1, 255, 13, 10]) });
  for (const d of ['empty', 'mine/still empty']) fs.mkdirSync(path.join(cwd, d), { recursive: true });
  const start = state(cwd);
  const w = await workflow(cwd, changes, () => {
    write(cwd, { 'x.txt': 'x\nmine\nagent\n', 'crlf.txt': 'one\nTWO\n', 'mixed.txt': 'a\nb\nc\n', 'draft.bin': 'text', 'logo.png': 'not a picture', '名稱 [1].md': '# 二\n', 'new/sub/a.js': '1', 'new/b.js': '2', 'empty/c.js': '3' });
    for (const f of ['gone/deep/crlf.txt', 'run.sh']) fs.rmSync(path.join(cwd, f));
    for (const d of ['gone/deep', 'gone', 'mine/still empty', 'mine']) fs.rmdirSync(path.join(cwd, d));
    fs.mkdirSync(path.join(cwd, 'made/for nothing'), { recursive: true });
  });
  const after = state(cwd);
  assert.ok(w.rows.every((r) => r.restore === 'can'), JSON.stringify(w.rows));
  assert.deepEqual(await C.planRestore(changes, cwd), { files: 11, later: [], cannot: [] });
  const r = await restoreAll(changes, cwd, w.rows);
  assert.deepEqual(r, { files: 11, undo: 11, cannot: [] });
  assert.deepEqual(state(cwd), start);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(cwd, 'run.sh')).mode & 0o111, 0o111);
  assert.ok(w.rows.every((x) => x.restore === 'done'));
  // What the workflow did stays on record.
  assert.deepEqual(await w.lines('x.txt'), ['+agent']);
  assert.deepEqual(await C.planRestore(changes, cwd), { files: 0, later: [], cannot: [] });
  assert.deepEqual(await C.undoRestore(changes, cwd, w.rows), { files: 11, undo: 0, cannot: [] });
  assert.deepEqual(state(cwd), after);
  assert.ok(w.rows.every((x) => x.restore === 'can'));
  await assert.rejects(C.undoRestore(changes, cwd, w.rows), /沒有留下可以還原的內容/);
});

test('還原一個檔案：之後又改過的先問，沒問過就什麼都不動；同意後才蓋掉，現在的內容先留一份，取消還原拿得回來；還原後你又改了，取消還原不會蓋掉它', async () => {
  const { cwd, changes } = project({ 'a.txt': 'a\n', 'b.txt': 'b\n', 'c.txt': 'c\n' });
  const w = await workflow(cwd, changes, () => write(cwd, { 'a.txt': 'A\n', 'b.txt': 'B\n', 'c.txt': 'C\n' }));
  const read = (f) => fs.readFileSync(path.join(cwd, f), 'utf8');
  const row = (f) => ({ path: f, status: 'modified' });
  // One: only that file.
  assert.deepEqual(await restoreAll(changes, cwd, w.rows, { row: row('a.txt') }), { files: 1, undo: 1, cannot: [] });
  assert.deepEqual([read('a.txt'), read('b.txt')], ['a\n', 'B\n']);
  assert.deepEqual(w.rows.map((r) => r.restore), ['done', 'can', 'can']);
  // Changed since by the user; and one the user had put back by hand.
  write(cwd, { 'b.txt': 'by hand\n', 'c.txt': 'c\n' });
  assert.deepEqual(await C.planRestore(changes, cwd), { files: 1, later: ['b.txt'], cannot: [] });
  let ready = 0;
  assert.deepEqual(await restoreAll(changes, cwd, w.rows, { ready: () => ready++ }), { files: 0, later: ['b.txt'], cannot: [] });
  assert.deepEqual([read('b.txt'), ready], ['by hand\n', 0]);
  assert.deepEqual(await restoreAll(changes, cwd, w.rows, { anyway: ['b.txt'] }), { files: 1, undo: 1, cannot: [] });
  assert.equal(read('b.txt'), 'b\n');
  assert.deepEqual(w.rows.map((r) => r.restore), ['done', 'done', 'done']);
  // One step: the last one is undone, not the one before it.
  write(cwd, { 'a.txt': 'later\n' });
  await C.undoRestore(changes, cwd, w.rows);
  assert.deepEqual([read('a.txt'), read('b.txt')], ['later\n', 'by hand\n']);
  // Restored again, then changed: undoing leaves it alone, and what it held before is still there to get.
  await restoreAll(changes, cwd, w.rows, { row: row('b.txt'), anyway: ['b.txt'] });
  write(cwd, { 'b.txt': 'new idea\n' });
  const left = await C.undoRestore(changes, cwd, w.rows);
  assert.deepEqual([left.files, left.undo, left.cannot.map((x) => x.path), read('b.txt')], [0, 1, ['b.txt'], 'new idea\n']);
  write(cwd, { 'b.txt': 'b\n' });
  assert.equal((await C.undoRestore(changes, cwd, w.rows)).files, 1);
  assert.equal(read('b.txt'), 'by hand\n');
});

test('你自己放回去的檔案也標已還原，但取消還原放回來的不是它：清單的每一列分得出來', async () => {
  const { cwd, changes } = project({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
  const w = await workflow(cwd, changes, () => write(cwd, { 'a.txt': 'A\n', 'b.txt': 'B\n' }));
  const marks = () => w.rows.map((r) => [r.path, r.restore, !!r.undo].join(' '));
  write(cwd, { 'a.txt': 'a\n' });
  assert.equal((await restoreAll(changes, cwd, w.rows, { row: { path: 'a.txt', status: 'modified' } })).files, 0);
  assert.deepEqual(marks(), ['a.txt done false', 'b.txt can false']);
  assert.equal((await restoreAll(changes, cwd, w.rows, { row: { path: 'b.txt', status: 'modified' } })).undo, 1);
  assert.deepEqual(marks(), ['a.txt done false', 'b.txt done true']);
  await C.undoRestore(changes, cwd, w.rows);
  assert.deepEqual(marks(), ['a.txt done false', 'b.txt can false']);
});

test('git 記成連結、資料夾裡是一般檔案的（Windows 的預設）：照一般檔案比較和還原，不會變成連結', async () => {
  const { cwd, changes } = project({ 'real.txt': 'real\n' }, { 'core.symlinks': 'false' });
  const target = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd, input: 'real.txt', encoding: 'utf8' }).trim();
  git(cwd, 'update-index', '--add', '--cacheinfo', `120000,${target},link.txt`);
  git(cwd, 'checkout', '--', 'link.txt');
  fs.utimesSync(path.join(cwd, 'link.txt'), 1600000000, 1600000000);
  // (git looks at it and finds it as it was: its content comes from git then, not from a copy made at the start.)
  git(cwd, 'status');
  assert.deepEqual([fs.lstatSync(path.join(cwd, 'link.txt')).isFile(), fs.readFileSync(path.join(cwd, 'link.txt'), 'utf8')], [true, 'real.txt']);
  const w = await workflow(cwd, changes, () => write(cwd, { 'link.txt': 'changed\n' }));
  assert.deepEqual(await w.lines('link.txt'), ['-real.txt', '+changed']);
  assert.deepEqual((await restoreAll(changes, cwd, w.rows)).cannot, []);
  assert.deepEqual([fs.lstatSync(path.join(cwd, 'link.txt')).isFile(), fs.readFileSync(path.join(cwd, 'link.txt'), 'utf8')], [true, 'real.txt']);
});

test('只改了檔名大小寫的檔案（Windows）：新舊兩列都是同一個檔案，看得到改了哪幾行，也還原得了', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  const { cwd, changes } = project({ 'src/Button.tsx': 'one\ntwo\n' });
  const w = await workflow(cwd, changes, () => {
    fs.renameSync(path.join(cwd, 'src/Button.tsx'), path.join(cwd, 'src/button.tsx'));
    write(cwd, { 'src/button.tsx': 'one\nTWO\n' });
  });
  assert.deepEqual(w.rows.map((r) => [r.path, r.status, r.restore]), [['src\\button.tsx', 'added', 'can'], ['src\\Button.tsx', 'deleted', 'can']]);
  for (const f of ['src/button.tsx', 'src\\Button.tsx']) assert.deepEqual(await w.lines(f), ['-two', '+TWO']);
  assert.deepEqual(await C.planRestore(changes, cwd, w.rows[0]), { files: 1, later: [], cannot: [] });
  assert.deepEqual((await restoreAll(changes, cwd, w.rows)).cannot, []);
  assert.deepEqual([fs.readdirSync(path.join(cwd, 'src')), fs.readFileSync(path.join(cwd, 'src/Button.tsx'), 'utf8'), w.rows.map((r) => r.restore)], [['Button.tsx'], 'one\ntwo\n', ['done', 'done']]);
  // Nothing but the case: it is said, and the file stays as it is.
  const only = await workflow(cwd, changes, () => fs.renameSync(path.join(cwd, 'src/Button.tsx'), path.join(cwd, 'src/button.tsx')));
  assert.deepEqual([only.rows.map((r) => r.restore), (await only.change('src/button.tsx')).note], [[undefined, undefined], '只改了檔名的大小寫，內容沒有變。']);
  assert.deepEqual(await C.planRestore(changes, cwd), { files: 0, later: [], cannot: [{ path: 'src/Button.tsx', why: '只改了檔名的大小寫，內容沒有變' }] });
});

test('還原不會碰到工作資料夾外面：上層資料夾變成連結、檔案變成連結或硬連結時，外面的檔案不變；檔案和資料夾互換也換得回來', async () => {
  const { cwd, dir, changes } = project({ 'data/x.txt': 'x\n', 'swap': 'file\n', 'tree/y.txt': 'y\n', 'hard.txt': 'h\n', 'soft.txt': 's\n' });
  const outside = path.join(dir, 'outside');
  write(outside, { 'x.txt': 'outside\n', 'hard.txt': 'outside\n' });
  const start = state(cwd);
  const w = await workflow(cwd, changes, () => {
    fs.rmSync(path.join(cwd, 'data'), { recursive: true });
    fs.symlinkSync(outside, path.join(cwd, 'data'), 'junction');
    fs.rmSync(path.join(cwd, 'swap'));
    write(cwd, { 'swap/inner.txt': 'i\n' });
    fs.rmSync(path.join(cwd, 'tree'), { recursive: true });
    write(cwd, { tree: 'now a file\n' });
    fs.rmSync(path.join(cwd, 'hard.txt'));
    fs.linkSync(path.join(outside, 'hard.txt'), path.join(cwd, 'hard.txt'));
    if (process.platform !== 'win32') {
      fs.rmSync(path.join(cwd, 'soft.txt'));
      fs.symlinkSync(path.join(outside, 'x.txt'), path.join(cwd, 'soft.txt'));
    }
  });
  const plan = await C.planRestore(changes, cwd);
  assert.deepEqual(plan.cannot.map((x) => x.path), ['data/x.txt']);
  assert.match(plan.cannot[0].why, /data 現在是一個連結/);
  const r = await restoreAll(changes, cwd, w.rows);
  assert.deepEqual([r.files, r.cannot.map((x) => x.path)], [process.platform === 'win32' ? 5 : 6, ['data/x.txt']]);
  assert.deepEqual(state(outside), { 'x.txt': 'outside\n', 'hard.txt': 'outside\n' });
  const now = state(cwd);
  assert.deepEqual([now.swap, now['tree/y.txt'], now['hard.txt'], now['soft.txt']], ['file\n', 'y\n', 'h\n', 's\n']);
  await C.undoRestore(changes, cwd, w.rows);
  assert.deepEqual(state(outside), { 'x.txt': 'outside\n', 'hard.txt': 'outside\n' });
  assert.deepEqual([state(cwd)['swap/inner.txt'], state(cwd).tree], ['i\n', 'now a file\n']);
  // The link gone, the rest can be brought back too.
  fs.rmSync(path.join(cwd, 'data'), { recursive: true });
  await restoreAll(changes, cwd, w.rows);
  assert.deepEqual(state(cwd), start);
});

test('拿不回一模一樣內容的檔案不動，並說明原因：git 忽略的（中途才不忽略的也不會被當成新檔刪掉）、開始時換行字元混用而 git 只存了一種的', async () => {
  const { cwd, changes } = project({ '.gitignore': '.env\n', 'a.txt': 'a\n' });
  old(cwd, { 'mixed.txt': 'a\r\nb\nc\n' });
  git(cwd, '-c', 'core.autocrlf=true', '-c', 'core.safecrlf=false', 'add', '-A');
  git(cwd, 'commit', '-q', '-m', 'second');
  write(cwd, { '.env': 'KEY=mine\n' });
  const w = await workflow(cwd, changes, () => write(cwd, { '.gitignore': '', '.env': 'KEY=agent\n', 'mixed.txt': 'a\nB\nc\n', 'a.txt': 'A\n' }));
  assert.deepEqual(w.rows.filter((r) => r.restore !== 'can').map((r) => r.path), ['.env', 'mixed.txt']);
  assert.deepEqual(await w.lines('mixed.txt'), ['-b', '+B']);
  const r = await restoreAll(changes, cwd, w.rows);
  assert.deepEqual([r.files, r.cannot.map((x) => x.path)], [2, ['.env', 'mixed.txt']]);
  assert.deepEqual([fs.readFileSync(path.join(cwd, '.env'), 'utf8'), fs.readFileSync(path.join(cwd, 'mixed.txt'), 'utf8')], ['KEY=agent\n', 'a\nB\nc\n']);
  assert.match(r.cannot[1].why, /一模一樣/);
});

test('動到第一個檔案之前，現在的內容和取消還原的紀錄都已經存好；有一個檔案寫不進去時它維持原樣，其他的照樣還原', async () => {
  const { cwd, changes } = project({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
  const w = await workflow(cwd, changes, () => write(cwd, { 'a.txt': 'A\n', 'b.txt': 'B\n', 'n.txt': 'n\n' }));
  const real = fs.promises.rename;
  fs.promises.rename = (from, to) => (String(to).endsWith(`${path.sep}b.txt`) ? Promise.reject(Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' })) : real(from, to));
  let r;
  try {
    r = await restoreAll(changes, cwd, w.rows, {
      ready: (n) => {
        const undo = JSON.parse(fs.readFileSync(path.join(changes, 'undo.json'), 'utf8'));
        assert.deepEqual([n, undo.files.map((f) => f.path).sort()], [3, ['a.txt', 'b.txt', 'n.txt']]);
        for (const f of undo.files) assert.equal(fs.readFileSync(path.join(changes, 'bytes', f.was.copy), 'utf8'), { 'a.txt': 'A\n', 'b.txt': 'B\n', 'n.txt': 'n\n' }[f.path]);
        assert.deepEqual([fs.readFileSync(path.join(cwd, 'a.txt'), 'utf8'), fs.existsSync(path.join(cwd, 'n.txt'))], ['A\n', true]);
      },
    });
  } finally {
    fs.promises.rename = real;
  }
  assert.deepEqual([r.files, r.undo, r.cannot], [2, 2, [{ path: 'b.txt', why: 'ENOSPC: no space left' }]]);
  assert.deepEqual(state(cwd), { 'a.txt': 'a\n', 'b.txt': 'B\n' });
  assert.deepEqual(w.rows.map((x) => [x.path, x.restore]), [['n.txt', 'done'], ['a.txt', 'done'], ['b.txt', 'can']]);
  // Aivenue stopped in the middle: done again, only what is left is done.
  assert.deepEqual(await restoreAll(changes, cwd, w.rows), { files: 1, undo: 1, cannot: [] });
  assert.deepEqual(state(cwd), { 'a.txt': 'a\n', 'b.txt': 'b\n' });
});

test('整個資料夾一列的檔案：這一列還原時只動它代表的那些檔案，刪掉的全部回來', async () => {
  const { cwd, changes } = project(Object.fromEntries([...Array(230)].map((_, i) => [`data/${i}.txt`, `${i}\n`])));
  const w = await workflow(cwd, changes, () => {
    for (let i = 0; i < 210; i++) fs.rmSync(path.join(cwd, 'data', `${i}.txt`));
    write(cwd, { 'data/229.txt': 'changed\n', ...Object.fromEntries([...Array(205)].map((_, i) => [`data/new${i}.txt`, 'n']))});
  });
  assert.deepEqual(w.rows.map((r) => [r.path.replace(/\\/g, '/'), r.status, r.count, r.restore]), [['data/', 'added', 205, 'can'], ['data/229.txt', 'modified', undefined, 'can'], ['data/', 'deleted', 210, 'can']]);
  const row = w.rows.find((r) => r.status === 'deleted');
  assert.deepEqual(await C.planRestore(changes, cwd, row), { files: 210, later: [], cannot: [] });
  await restoreAll(changes, cwd, w.rows, { row });
  assert.deepEqual([fs.readdirSync(path.join(cwd, 'data')).length, fs.readFileSync(path.join(cwd, 'data/7.txt'), 'utf8'), fs.readFileSync(path.join(cwd, 'data/229.txt'), 'utf8')], [230 + 205, '7\n', 'changed\n']);
  assert.deepEqual(w.rows.map((r) => r.restore), ['can', 'can', 'done']);
  // New ones changed since: found by size and time, no copy of each was kept.
  write(cwd, { 'data/new3.txt': 'mine\n' });
  assert.deepEqual((await C.planRestore(changes, cwd, w.rows[0])).later, ['data/new3.txt']);
  await restoreAll(changes, cwd, w.rows, { anyway: ['data/new3.txt'] });
  assert.equal(fs.readdirSync(path.join(cwd, 'data')).length, 230);
  await C.undoRestore(changes, cwd, w.rows);
  assert.equal(fs.readFileSync(path.join(cwd, 'data/new3.txt'), 'utf8'), 'mine\n');
});
