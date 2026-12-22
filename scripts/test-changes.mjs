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
  stdin: { contents: `export * from './packages/core/src/changes'; export { applyWorktree, createWorktree } from './packages/core/src/worktree'; export { diffSnapshots, snapshot } from './packages/core/src/outputs'; export { diffRows } from './packages/ui/src/diffRows';`, resolveDir: process.cwd() },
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
  });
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
  // Not even the project has to be there still.
  fs.rmSync(cwd, { recursive: true, force: true });
  assert.deepEqual(await fine.lines('a.txt'), ['-b', '+c']);
});

test('工作資料夾是專案裡的子資料夾、或另一份 git worktree 時也一樣；只看工作資料夾裡的檔案', async () => {
  const { cwd, dir, changes } = project({ 'pkg/a.txt': 'a\n', 'other/b.txt': 'b\n' });
  const linked = path.join(dir, 'linked');
  git(cwd, 'worktree', 'add', '-q', '-b', 'side', linked);
  for (const root of [cwd, linked]) {
    const pkg = path.join(root, 'pkg');
    write(root, { 'pkg/mine.txt': 'm\n', 'other/mine.txt': 'm\n' });
    const before = print(path.join(cwd, '.git'));
    const w = await workflow(pkg, changes, () => write(pkg, { 'a.txt': 'A\n', 'mine.txt': 'M\n', 'new.txt': 'n\n' }));
    assert.deepEqual([w.why, await w.lines('a.txt'), await w.lines('mine.txt'), await w.lines('new.txt')], [undefined, ['-a', '+A'], ['-m', '+M'], ['+n']]);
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
