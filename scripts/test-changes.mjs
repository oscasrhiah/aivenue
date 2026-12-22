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
  stdin: { contents: `export * from './packages/core/src/changes'; export { applyWorktree, createWorktree } from './packages/core/src/worktree'; export { diffRows } from './packages/ui/src/diffRows';`, resolveDir: process.cwd() },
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
/** A throwaway project in git with these files committed; \`config\`: its own git settings. */
function project(files, config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-changes-'));
  const cwd = path.join(dir, 'proj');
  fs.mkdirSync(cwd);
  git(cwd, 'init', '-q');
  for (const [k, v] of Object.entries({ 'core.autocrlf': 'false', ...config })) git(cwd, 'config', k, v);
  write(cwd, files);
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
