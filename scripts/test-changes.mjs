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
  stdin: { contents: `export * from './packages/core/src/changes'; export { applyWorktree, leftStages } from './packages/core/src/applyCopy'; export { changedSubmodules, createWorktree, gitStamp, keepWorktree, noFilters } from './packages/core/src/worktree'; export { diffSnapshots, snapshot } from './packages/core/src/outputs'; export { diffRows } from './packages/ui/src/diffRows';`, resolveDir: process.cwd() },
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
  // (After a commit git tidies up in the background: a lock of its own would come and go while a test lists .git.)
  for (const [k, v] of Object.entries({ 'core.autocrlf': 'false', 'maintenance.auto': 'false', ...config })) git(cwd, 'config', k, v);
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

/** The files of a project (its .git left out), and what git says of them. */
const looks = (cwd) => [state(cwd), git(cwd, 'status', '--porcelain'), git(cwd, 'diff', '--cached', '--stat')];
const copyOf = async (p) => C.createWorktree(p.cwd, path.join(p.dir, 'home'), 'r1');
const filesIn = (cwd) => Object.fromEntries(Object.entries(state(cwd)).filter(([, text]) => text !== '(folder)'));

test('套用要全部成功才算數：有一個檔案換不了（正被別的程式開著），專案完全不變，自己還沒 commit 的改動和沒加進 git 的檔案都在，並說是哪一個；之後再按一次就成功，暫存區始終不動', async () => {
  const p = project({ 'app.js': 'one\n', 'report.csv': 'r1\n', 'src/z.js': 'z1\nz2\nz3\nz4\n', 'old.txt': 'gone soon\n' });
  const { cwd } = p;
  write(cwd, { 'src/z.js': 'mine\nz1\nz2\nz3\nz4\n', 'todo.md': 'my list\n', 'staged.txt': 'staged\n' });
  git(cwd, 'add', 'staged.txt');
  const wt = await copyOf(p);
  write(wt.path, { 'app.js': 'one\nagent\n', 'report.csv': 'r1\nagent\n', 'src/z.js': 'mine\nz1\nz2\nz3\nz4\nagent\n', 'todo.md': 'my list\nagent\n', 'new/deep/x.txt': 'x\n' });
  fs.rmSync(path.join(wt.path, 'old.txt'));
  /** Applying is refused while a program has this file open: the project is as it was. */
  const refused = async (cwd, wt, name) => {
    const before = looks(cwd);
    const real = fs.promises.rename;
    fs.promises.rename = (from, to) => (String(to).endsWith(name) && fs.readFileSync(from, 'utf8').includes('agent') ? Promise.reject(Object.assign(new Error('EBUSY'), { code: 'EBUSY' })) : real(from, to));
    try {
      await assert.rejects(C.applyWorktree(wt), new RegExp(`${name.replace('.', '\\.')} 正被別的程式開著.*都和原來一樣`));
    } finally {
      fs.promises.rename = real;
    }
    assert.deepEqual(looks(cwd), before);
  };
  await refused(cwd, wt, 'report.csv');
  // (An agent was stopped while its git was at work.)
  fs.writeFileSync(path.join(cwd, '.git', 'worktrees', 'r1', 'index.lock'), '');
  assert.match(await C.applyWorktree(wt), /已套用到你的專案/);
  assert.deepEqual(filesIn(cwd), { 'app.js': 'one\nagent\n', 'new/deep/x.txt': 'x\n', 'report.csv': 'r1\nagent\n', 'src/z.js': 'mine\nz1\nz2\nz3\nz4\nagent\n', 'staged.txt': 'staged\n', 'todo.md': 'my list\nagent\n' });
  assert.equal(git(cwd, 'diff', '--cached', '--name-only'), 'staged.txt\n');
  assert.equal(fs.existsSync(wt.path), false);
  fs.rmSync(p.dir, { recursive: true, force: true });
  // The working folder is one below the top: what the user has beside it is as safe.
  const q = project({ 'sub/report.csv': 'r1\n', 'beside.txt': 'b\n' });
  write(q.cwd, { 'beside.txt': 'mine\nb\n', 'todo.md': 'my list\n' });
  const below = await C.createWorktree(path.join(q.cwd, 'sub'), path.join(q.dir, 'home'), 'r1');
  write(below.path, { 'sub/report.csv': 'r1\nagent\n', 'beside.txt': 'mine\nb\nagent\n', 'todo.md': 'my list\nagent\n' });
  await refused(q.cwd, below, 'report.csv');
  assert.match(await C.applyWorktree(below), /已套用到你的專案/);
  assert.deepEqual(filesIn(q.cwd), { 'beside.txt': 'mine\nb\nagent\n', 'sub/report.csv': 'r1\nagent\n', 'todo.md': 'my list\nagent\n' });
  fs.rmSync(q.dir, { recursive: true, force: true });
});

test('副本等著的時候你也改了同一個檔案：不同地方就合在一起，暫存區不動；同一行就完全不套用，說出是哪些檔案', async () => {
  const lines = ['1', '2', '3', '4', '5', '6', '7', '8', ''];
  const p = project({ 'a.txt': lines.join('\n'), 'b.txt': lines.join('\n'), 'gone.txt': 'g\n' });
  const { cwd } = p;
  const wt = await copyOf(p);
  const change = (dir, f, at, text) => write(dir, { [f]: fs.readFileSync(path.join(dir, f), 'utf8').split('\n').map((l, i) => (i === at ? text : l)).join('\n') });
  change(wt.path, 'a.txt', 6, 'agent');
  change(wt.path, 'b.txt', 0, 'agent');
  fs.rmSync(path.join(wt.path, 'gone.txt'));
  change(cwd, 'a.txt', 1, 'mine');
  change(cwd, 'b.txt', 0, 'mine');
  write(cwd, { 'gone.txt': 'g\nmine\n' });
  const before = looks(cwd);
  await assert.rejects(C.applyWorktree(wt), /你也改了同樣的地方.*b\.txt、gone\.txt/);
  assert.deepEqual(looks(cwd), before);
  write(cwd, { 'b.txt': lines.join('\n'), 'gone.txt': 'g\n' });
  await C.applyWorktree(wt);
  assert.equal(fs.readFileSync(path.join(cwd, 'a.txt'), 'utf8'), '1\nmine\n3\n4\n5\n6\nagent\n8\n');
  assert.deepEqual([fs.readFileSync(path.join(cwd, 'b.txt'), 'utf8').split('\n')[0], fs.existsSync(path.join(cwd, 'gone.txt')), git(cwd, 'diff', '--cached', '--name-only')], ['agent', false, '']);
  fs.rmSync(p.dir, { recursive: true, force: true });
});

test('git 沒有收進去的成果不會跟著副本消失：被 .gitignore 排除的、agent 自己建立的 git 專案裡的，套用時一起帶過來，看差異也列出來；專案已有同名的不蓋掉，另外放著；保留成分支時也另外放著', async () => {
  for (const action of ['applyWorktree', 'keepWorktree']) {
    const p = project({ '.gitignore': '*.db\n.env\nresults/\ntarget/\n', 'train.py': 'one\n' });
    const { cwd } = p;
    write(cwd, { '.env': 'KEY=mine\n' });
    const wt = await copyOf(p);
    write(wt.path, { 'train.py': 'two\n', 'app.db': 'rows', 'results/model.bin': 'three hours', '.env': 'KEY=agent\n', 'target/CACHEDIR.TAG': 'Signature: 8a477f597d28d172789f06886806bc55\n', 'target/debug/x.o': 'x', 'web/package.json': '{}\n', 'web/src/index.js': 'x\n' });
    git(path.join(wt.path, 'web'), 'init', '-q');
    git(path.join(wt.path, 'web'), 'add', '-A');
    git(path.join(wt.path, 'web'), 'commit', '-q', '-m', 'by a generator');
    write(wt.path, { 'web/src/more.js': 'not committed\n' });
    assert.deepEqual((await C.copyChanges(wt, p.changes)).map((f) => f.path), ['app.db', 'results/model.bin', 'train.py', 'web/package.json', 'web/src/index.js', 'web/src/more.js']);
    assert.match((await C.copyFileChange(wt, p.changes, { path: 'app.db' })).note, /套用時會一起帶過去/);
    const left = path.join(p.dir, 'left');
    const note = await C[action](wt, undefined, left);
    const web = { 'web/package.json': '{}\n', 'web/src/index.js': 'x\n', 'web/src/more.js': 'not committed\n' };
    assert.equal(fs.existsSync(wt.path), false);
    if (action === 'applyWorktree') {
      assert.deepEqual(filesIn(cwd), { '.env': 'KEY=mine\n', '.gitignore': '*.db\n.env\nresults/\ntarget/\n', 'app.db': 'rows', 'results/model.bin': 'three hours', 'train.py': 'two\n', ...web });
      assert.match(note, /看不到的 2 個檔案也帶過來了：app\.db、results\/model\.bin。.*沒有蓋掉：\.env。/);
      assert.equal(fs.readFileSync(path.join(left, '.env'), 'utf8'), 'KEY=agent\n');
    } else {
      assert.deepEqual(git(cwd, 'ls-tree', '-r', '--name-only', 'aivenue/r1').trim().split('\n'), ['.gitignore', 'train.py', ...Object.keys(web)]);
      assert.match(note, /3 個檔案不在分支裡：\.env、app\.db、results\/model\.bin/);
      assert.equal(fs.readFileSync(path.join(left, 'results/model.bin'), 'utf8'), 'three hours');
    }
    assert.ok(note.includes(left) && fs.existsSync(path.join(left, 'web/.git')), note);
    fs.rmSync(p.dir, { recursive: true, force: true });
  }
});

test('agent 在副本裡建立的 git 專案：看差異、套用、保留都不執行它自己設定裡的程式；一個 commit 都沒有的也照樣帶過來；只抓下來、沒有改過的子模組不算有變更', async () => {
  for (const [at, committed, added] of [['web', true, true], ['web', true, false], ['web', false, false], ['.venv/src/pkg', true, true], ['.venv/src/pkg', true, false]]) {
    for (const action of at === 'web' ? ['applyWorktree', 'keepWorktree'] : ['applyWorktree']) {
      const p = project({ 'a.txt': 'one\n' });
      const wt = await copyOf(p);
      const web = path.join(wt.path, at);
      const ran = path.join(p.dir, 'ran').replace(/\\/g, '/');
      write(web, { 'a.js': 'one\n', '.gitattributes': '*.js filter=planted\n' });
      git(web, 'init', '-q');
      if (committed) {
        git(web, 'add', '-A');
        git(web, 'commit', '-q', '-m', 'x');
      }
      if (added) git(wt.path, 'add', '-A');
      git(web, 'config', 'filter.planted.clean', `sh -c 'echo ran >> "${ran}"; cat'`);
      write(web, { 'a.js': 'two\n' });
      // (Git finds it under this name too, where upper and lower case are the same.)
      if (process.platform !== 'linux' && action === 'applyWorktree') fs.renameSync(path.join(web, '.git'), path.join(web, '.GIT'));
      const listed = (await C.copyChanges(wt, p.changes)).map((f) => f.path);
      if (at === 'web') assert.deepEqual(listed.filter((f) => !/\/\.GIT\//.test(f)), ['web/.gitattributes', 'web/a.js']);
      for (const f of [at, `${at}/a.js`]) await C.copyFileChange(wt, p.changes, { path: f }).catch(() => undefined);
      const note = await C[action](wt, undefined, path.join(p.dir, 'left'));
      assert.ok(note.includes(`它自己的 .git 沒有：${at}`), note);
      assert.equal(action === 'applyWorktree' ? fs.readFileSync(path.join(p.cwd, at, 'a.js'), 'utf8') : git(p.cwd, 'show', `aivenue/r1:${at}/a.js`), 'two\n');
      assert.equal(fs.existsSync(ran), false, `${at}, ${action}, committed ${committed}, added ${added}`);
      fs.rmSync(p.dir, { recursive: true, force: true });
    }
  }
  // A submodule of the project's: whatever line ends the project itself is set to.
  for (const own of [true, false]) {
    const lib = project({ 'lib.c': 'int one;\n', '.gitattributes': '*.c filter=planted\n' });
    const top = project({ 'top.txt': '1\n' });
    if (!own) git(top.cwd, 'config', '--unset', 'core.autocrlf');
    git(top.cwd, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', lib.cwd, 'lib');
    git(top.cwd, 'commit', '-q', '-m', 'with lib');
    const wt = await copyOf(top);
    const sub = path.join(wt.path, 'lib');
    git(wt.path, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'update', '--init');
    assert.deepEqual(await C.copyChanges(wt, top.changes), []);
    const ran = path.join(top.dir, 'ran').replace(/\\/g, '/');
    git(sub, 'config', 'filter.planted.clean', `sh -c 'echo ran >> "${ran}"; cat'`);
    fs.appendFileSync(path.join(sub, 'lib.c'), 'agent\n');
    assert.deepEqual((await C.copyChanges(wt, top.changes)).map((f) => [f.status, f.path]), [['modified', 'lib']]);
    assert.match((await C.copyFileChange(wt, top.changes, { path: 'lib' })).note, /這是子模組/);
    assert.equal(fs.existsSync(ran), false);
    git(sub, 'config', '--unset', 'filter.planted.clean');
    // Moved to another commit: the branch says so.
    git(sub, 'commit', '-q', '-am', 'by the agent');
    const at = git(sub, 'rev-parse', 'HEAD').trim();
    assert.match(await C.keepWorktree(wt, undefined, path.join(top.dir, 'left')), /子模組裡的變更沒有帶過來：lib/);
    assert.match(git(top.cwd, 'ls-tree', 'aivenue/r1', 'lib'), new RegExp(`^160000 commit ${at}\\t`));
    for (const d of [lib.dir, top.dir]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('保留成分支：agent 在副本裡換了分支或停在某個 commit，成果照樣在說好的那個分支；原本的分支另有 commit 時兩個都留著並說明', async () => {
  for (const how of [['checkout', '-q', '-b', 'fix/login'], ['checkout', '-q', '--detach']]) {
    const p = project({ 'a.txt': 'one\n' });
    const wt = await copyOf(p);
    git(wt.path, ...how);
    write(wt.path, { 'a.txt': 'agent\n' });
    git(wt.path, 'commit', '-q', '-am', 'by the agent');
    write(wt.path, { 'more.txt': 'not committed\n' });
    assert.match(await C.keepWorktree(wt), /已保留在分支 aivenue\/r1，/);
    assert.deepEqual([git(p.cwd, 'show', 'aivenue/r1:a.txt'), git(p.cwd, 'show', 'aivenue/r1:more.txt')], ['agent\n', 'not committed\n']);
    fs.rmSync(p.dir, { recursive: true, force: true });
  }
  const p = project({ 'a.txt': 'one\n' });
  const wt = await copyOf(p);
  write(wt.path, { 'first.txt': '1\n' });
  git(wt.path, 'add', '-A');
  git(wt.path, 'commit', '-q', '-m', 'on our branch');
  git(wt.path, 'checkout', '-q', '-b', 'other', 'HEAD~1');
  write(wt.path, { 'second.txt': '2\n' });
  let branch;
  assert.match(await C.keepWorktree(wt, (_note, b) => (branch = b)), /aivenue\/r1-result.*先前的 commit 在 aivenue\/r1/);
  assert.deepEqual([branch, git(p.cwd, 'show', 'aivenue/r1:first.txt'), git(p.cwd, 'show', 'aivenue/r1-result:second.txt')], ['aivenue/r1-result', '1\n', '2\n']);
  fs.rmSync(p.dir, { recursive: true, force: true });
});

/** A link to a folder, as an agent makes one (on Windows a junction: that needs no rights, and git walks into it). */
const linkTo = (to, at) => fs.symlinkSync(to, at, process.platform === 'win32' ? 'junction' : 'dir');

test('副本裡通往別的資料夾的連結：套用、保留、移除副本都不會動到連結後面的東西，另一個專案的 .git、你自己的子模組都還在；agent 在副本裡另外開的 worktree 放到旁邊，並說明', async () => {
  const win = process.platform === 'win32';
  for (const action of ['applyWorktree', 'keepWorktree']) {
    const lib = project({ 'lib.js': 'shared\n' });
    const sub = project({ 'inner.js': 'inner\n' });
    const p = project({ 'a.txt': 'one\n', '.gitignore': 'cache/\n' });
    git(p.cwd, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', sub.cwd, 'vendor/inner');
    git(p.cwd, 'commit', '-q', '-m', 'with a submodule');
    write(p.cwd, { 'vendor/inner/inner.js': 'inner\nwork of my own\n', 'cache/big.bin': 'mine\n' });
    const wt = await copyOf(p);
    write(wt.path, { 'a.txt': 'agent\n' });
    linkTo(lib.cwd, path.join(wt.path, 'shared-lib'));
    linkTo(path.join(p.cwd, 'cache'), path.join(wt.path, 'cache'));
    fs.rmSync(path.join(wt.path, 'vendor'), { recursive: true, force: true });
    linkTo(path.join(p.cwd, 'vendor'), path.join(wt.path, 'vendor'));
    git(wt.path, 'worktree', 'add', '-q', '-b', 'side', path.join(wt.path, '.work', 'side'));
    write(wt.path, { '.work/side/a.txt': 'not committed there\n' });
    const before = [lib.cwd, path.join(p.cwd, 'vendor'), path.join(p.cwd, 'cache')].map(print);
    const listed = (await C.copyChanges(wt, p.changes)).map((f) => f.path);
    if (win) assert.deepEqual(listed, ['a.txt']);
    else assert.ok(!listed.some((f) => f === 'cache' || f === 'vendor'), String(listed));
    const left = path.join(p.dir, 'left');
    const note = await C[action](wt, undefined, left);
    assert.match(note, /worktree）沒有帶過來：\.work\/side/);
    if (win) assert.match(note, /通往別的資料夾的連結沒有帶過來：(?=.*cache)(?=.*shared-lib)(?=.*vendor)/);
    // (Elsewhere a link is a file of its own to git: a new one comes along, but not in the place of a folder of yours.)
    else assert.match(note, /通往別的資料夾的連結沒有帶過來：cache、vendor/);
    assert.deepEqual([lib.cwd, path.join(p.cwd, 'vendor'), path.join(p.cwd, 'cache')].map(print), before, action);
    assert.equal(git(lib.cwd, 'log', '--oneline').trim().split('\n').length, 1);
    assert.equal(fs.readFileSync(path.join(left, '.work/side/a.txt'), 'utf8'), 'not committed there\n');
    assert.deepEqual([fs.existsSync(wt.path), fs.existsSync(path.join(p.cwd, '.work'))], [false, false]);
    for (const d of [lib, sub, p]) fs.rmSync(d.dir, { recursive: true, force: true });
  }
});

test('agent 在副本裡把 node_modules 連回你的專案（Linux、macOS）：套用照樣成功，你的資料夾不動，說明寫出那個連結沒有帶過來；agent 用連結換掉你還有別的檔案的資料夾時不套用，什麼都不動', { skip: process.platform === 'win32' && 'git takes a junction for a folder' }, async () => {
  const p = project({ 'a.txt': 'one\n', 'docs/x.md': 'x\n', '.gitignore': 'node_modules/\n*.local\n' });
  write(p.cwd, { 'node_modules/dep/index.js': 'dep\n' });
  const wt = await copyOf(p);
  write(wt.path, { 'a.txt': 'agent\n' });
  linkTo(path.join(p.cwd, 'node_modules'), path.join(wt.path, 'node_modules'));
  const note = await C.applyWorktree(wt, undefined, path.join(p.dir, 'left'));
  assert.match(note, /已套用到你的專案.*通往別的資料夾的連結沒有帶過來：node_modules/);
  assert.equal(fs.readFileSync(path.join(p.cwd, 'a.txt'), 'utf8'), 'agent\n');
  assert.ok(fs.lstatSync(path.join(p.cwd, 'node_modules')).isDirectory());
  assert.equal(fs.readFileSync(path.join(p.cwd, 'node_modules/dep/index.js'), 'utf8'), 'dep\n');
  // A folder of git's replaced by a link, where the user keeps a file git does not see: never half of it.
  write(p.cwd, { 'docs/mine.local': 'mine\n' });
  const again = await C.createWorktree(p.cwd, path.join(p.dir, 'home'), 'r2');
  write(again.path, { 'a.txt': 'agent 2\n' });
  fs.rmSync(path.join(again.path, 'docs'), { recursive: true });
  linkTo(p.dir, path.join(again.path, 'docs'));
  await assert.rejects(C.applyWorktree(again), /沒有套用/);
  assert.deepEqual(['a.txt', 'docs/x.md', 'docs/mine.local'].map((f) => fs.readFileSync(path.join(p.cwd, f), 'utf8')), ['agent\n', 'x\n', 'mine\n']);
  fs.rmSync(p.dir, { recursive: true, force: true });
});

test('保留成分支：agent 在副本裡把 data 連回你的專案（Linux、macOS）：連結不進分支，合併之後你被忽略的 data 還在；agent 自己 commit 了那個連結也一樣', { skip: process.platform === 'win32' && 'git takes a junction for a folder' }, async () => {
  for (const committed of [false, true]) {
    const p = project({ 'a.txt': 'one\n', '.gitignore': 'data/\n' });
    write(p.cwd, { 'data/set.csv': 'mine\n' });
    const wt = await copyOf(p);
    write(wt.path, { 'a.txt': 'agent\n' });
    linkTo(path.join(p.cwd, 'data'), path.join(wt.path, 'data'));
    if (committed) {
      git(wt.path, 'add', '-A');
      git(wt.path, 'commit', '-q', '-m', 'by the agent');
    }
    assert.deepEqual((await C.copyChanges(wt, p.changes)).map((f) => f.path), ['a.txt']);
    assert.match(await C.keepWorktree(wt, undefined, path.join(p.dir, 'left')), /通往別的資料夾的連結沒有帶過來：data/);
    git(p.cwd, 'merge', '-q', 'aivenue/r1');
    assert.deepEqual(['a.txt', 'data/set.csv'].map((f) => fs.readFileSync(path.join(p.cwd, f), 'utf8')), ['agent\n', 'mine\n']);
    fs.rmSync(p.dir, { recursive: true, force: true });
  }
});

test('套用不會弄壞你的資料庫：你已經有同名的 SQLite 檔案時，agent 那一份連同旁邊的 -wal、-shm 都另外放著；你的資料庫還有沒寫進去的內容時不換掉它', async () => {
  const p = project({ 'app.js': 'one\n', 'tracked.db': 'T1\0', '.gitignore': '*.sqlite3*\n*-wal\n' });
  const { cwd } = p;
  write(cwd, { 'data/dev.sqlite3': 'my customers' });
  const wt = await copyOf(p);
  write(wt.path, { 'app.js': 'agent\n', 'data/dev.sqlite3': 'the agent\'s own', 'data/dev.sqlite3-wal': 'w', 'data/dev.sqlite3-shm': 's', 'data/new.sqlite3': 'n', 'data/new.sqlite3-wal': 'nw' });
  const left = path.join(p.dir, 'left');
  const note = await C.applyWorktree(wt, undefined, left);
  assert.match(note, /沒有蓋掉：data\/dev\.sqlite3、data\/dev\.sqlite3-shm、data\/dev\.sqlite3-wal/);
  assert.deepEqual(filesIn(cwd), { '.gitignore': '*.sqlite3*\n*-wal\n', 'app.js': 'agent\n', 'data/dev.sqlite3': 'my customers', 'data/new.sqlite3': 'n', 'data/new.sqlite3-wal': 'nw', 'tracked.db': 'T1\0' });
  assert.equal(fs.readFileSync(path.join(left, 'data/dev.sqlite3-wal'), 'utf8'), 'w');
  // One in git that a program of the user's works on.
  const again = await C.createWorktree(cwd, path.join(p.dir, 'home'), 'r2');
  write(again.path, { 'tracked.db': 'T2\0' });
  write(cwd, { 'tracked.db-wal': 'not in it yet' });
  await assert.rejects(C.applyWorktree(again), /沒有套用.*tracked\.db/);
  assert.equal(fs.readFileSync(path.join(cwd, 'tracked.db'), 'utf8'), 'T1\0');
  fs.rmSync(p.dir, { recursive: true, force: true });
});

test('套用到一半 Aivenue 被強制結束：之後把專案放回原來的樣子，再套用一次就成功；你在這之間改過的檔案不動，原本的內容另外放著', async () => {
  for (const touched of [false, true]) {
    const p = project({ 'a.txt': 'a\n', 'b.txt': 'b\n', 'old/c.txt': 'c\n' });
    const { cwd } = p;
    write(cwd, { 'a.txt': 'a\nmine\n', 'todo.md': 'my list\n' });
    const wt = await copyOf(p);
    write(wt.path, { 'a.txt': 'a\nmine\nagent\n', 'b.txt': 'b\nagent\n', 'new/deep/d.txt': 'd\n' });
    fs.rmSync(path.join(wt.path, 'old'), { recursive: true });
    fs.rmSync(path.join(wt.path, 'todo.md'));
    const before = looks(cwd);
    const left = path.join(p.dir, 'left');
    // The last file is never put in place: Aivenue has ended.
    const real = fs.promises.rename;
    let at;
    let gone;
    const reached = new Promise((res) => (at = res));
    fs.promises.rename = (from, to) => (String(to).endsWith('d.txt') ? (at(), new Promise((_, rej) => (gone = rej))) : real(from, to));
    let cut;
    try {
      cut = C.applyWorktree(wt, undefined, left).catch((e) => e);
      await reached;
    } finally {
      fs.promises.rename = real;
    }
    assert.notDeepEqual(looks(cwd), before);
    // (Its own folder is in nobody's list meanwhile.)
    assert.deepEqual([[...C.snapshot(cwd).files.keys()].filter((f) => f.startsWith('.aivenue')), git(cwd, 'status', '--porcelain').includes('.aivenue')], [[], false]);
    if (touched) fs.appendFileSync(path.join(cwd, 'b.txt'), 'written after that\n');
    else {
      // (Ended once more while it was putting these back: what is back already is not said to have been changed.)
      let came;
      const there = new Promise((res) => (came = res));
      fs.promises.rename = (from, to) => (String(to).endsWith('todo.md') ? (came(), new Promise(() => {})) : real(from, to));
      void C.leftStages(wt, left);
      await there;
      fs.promises.rename = real;
    }
    assert.deepEqual(await C.leftStages(wt, left), touched ? ['b.txt'] : []);
    if (touched) {
      assert.deepEqual([fs.readFileSync(path.join(cwd, 'b.txt'), 'utf8'), fs.readFileSync(path.join(left, 'b.txt'), 'utf8')], ['b\nagent\nwritten after that\n', 'b\n']);
      write(cwd, { 'b.txt': 'b\n' });
    }
    assert.deepEqual(looks(cwd), before);
    assert.equal(await C.leftStages(wt, left), undefined, 'nothing is left of it');
    // (Here the one that was cut off still stands in line for this project.)
    gone(new Error('gone'));
    await cut;
    assert.deepEqual(looks(cwd), before);
    assert.match(await C.applyWorktree(wt, undefined, left), /已套用到你的專案/);
    assert.deepEqual(filesIn(cwd), { 'a.txt': 'a\nmine\nagent\n', 'b.txt': 'b\nagent\n', 'new/deep/d.txt': 'd\n' });
    fs.rmSync(p.dir, { recursive: true, force: true });
  }
});

test('「還原」留不住的檔案（太大或太多）：套用前先把原本的內容另外放著，寫出位置，不會說「全部還原」拿得回來', async () => {
  const p = project({ 'a.txt': 'a\n' });
  write(p.cwd, { 'data.csv': 'hours of mine\n', 'days.csv': 'mine too\n', 'small.csv': 's\n' });
  const wt = await copyOf(p);
  for (const f of ['data.csv', 'small.csv']) fs.rmSync(path.join(wt.path, f));
  write(wt.path, { 'days.csv': 'the agent wrote this\n' });
  const left = path.join(p.dir, 'left');
  const note = await C.applyWorktree(wt, undefined, left, async () => new Set(['small.csv']));
  assert.match(note, /你還沒加進 git 的檔案也刪除了：small\.csv。用「全部還原」拿得回來/);
  assert.match(note, /有 2 個檔案太大或太多，「還原」拿不回來：data\.csv、days\.csv。它們原本的內容放在 [^。]*project-before/);
  assert.deepEqual(filesIn(path.join(left, 'project-before')), { 'data.csv': 'hours of mine\n', 'days.csv': 'mine too\n' });
  assert.deepEqual(filesIn(p.cwd), { 'a.txt': 'a\n', 'days.csv': 'the agent wrote this\n' });
  // Which those are: nothing over 200 MB is kept.
  fs.writeFileSync(path.join(p.cwd, 'huge.bin'), '');
  fs.truncateSync(path.join(p.cwd, 'huge.bin'), 201 * 1024 * 1024);
  assert.deepEqual((await C.aroundApply(path.join(p.dir, 'changes'), p.cwd, ['a.txt', 'huge.bin', 'not-there.txt'])).kept, ['a.txt', 'not-there.txt']);
  fs.rmSync(p.dir, { recursive: true, force: true });
});

test('「保留」做到一半停下（例如有檔案正被開著、紀錄存不進去）：成果還整份在副本裡，改按「套用」全部都會帶過來', async () => {
  const p = project({ 'a.txt': 'a\n', '.gitignore': 'build/\n' });
  const wt = await copyOf(p);
  write(wt.path, { 'a.txt': 'agent\n', 'build/model.bin': 'weights\n', 'build/report.csv': 'r\n' });
  const left = path.join(p.dir, 'left');
  await assert.rejects(C.keepWorktree(wt, () => { throw new Error('ENOSPC'); }, left), /ENOSPC/);
  assert.match(await C.applyWorktree(wt, undefined, left), /2 個檔案也帶過來了：build\/model\.bin、build\/report\.csv/);
  assert.deepEqual(filesIn(p.cwd), { '.gitignore': 'build/\n', 'a.txt': 'agent\n', 'build/model.bin': 'weights\n', 'build/report.csv': 'r\n' });
  fs.rmSync(p.dir, { recursive: true, force: true });
});

test('專案裡有你自己通往別的資料夾的連結：套用成不成、強制結束後放回原樣，連結都還在；連結後面的檔案不動，agent 的那一份另外放著並寫出位置', async () => {
  const start = async () => {
    const p = project({ 'a.txt': 'a\n' });
    const data = path.join(p.dir, 'elsewhere');
    write(data, { 'raw.csv': 'raw\n' });
    linkTo(data, path.join(p.cwd, 'data'));
    const isLink = () => !!fs.lstatSync(path.join(p.cwd, 'data'), { throwIfNoEntry: false })?.isSymbolicLink();
    return { ...p, data, isLink, wt: await copyOf(p), left: path.join(p.dir, 'left') };
  };
  // Another file cannot be put in place.
  const a = await start();
  write(a.wt.path, { 'a.txt': 'agent\n', 'data/out.csv': 'o\n' });
  const real = fs.promises.rename;
  fs.promises.rename = (from, to) => (/a\.txt$/.test(to) ? Promise.reject(Object.assign(new Error('EBUSY'), { code: 'EBUSY' })) : real(from, to));
  try {
    await assert.rejects(C.applyWorktree(a.wt, undefined, a.left), /a\.txt/);
  } finally {
    fs.promises.rename = real;
  }
  assert.equal(a.isLink(), true);
  // All in place but what stands behind the link.
  const note = await C.applyWorktree(a.wt, undefined, a.left);
  assert.match(note, /位於連結後面，所以沒有動：data\/out\.csv。agent 的那一份放在/);
  assert.deepEqual([fs.readFileSync(path.join(a.cwd, 'a.txt'), 'utf8'), a.isLink(), filesIn(a.data), filesIn(a.left)], ['agent\n', true, { 'raw.csv': 'raw\n' }, { 'data/out.csv': 'o\n' }]);
  // Put back at the next start, by a plan that names the link among the folders made.
  const b = await start();
  const stage = path.join(b.cwd, '.aivenue-0123456789ab');
  write(stage, { '0123456789abcdef': 'o\n', 'plan.json': JSON.stringify({ copy: b.wt.path, steps: [{ path: 'data/out.csv', ready: '0123456789abcdef', size: 2, mtime: 1 }], dirs: ['data'] }) });
  assert.deepEqual(await C.leftStages(b.wt, b.left), []);
  assert.deepEqual([b.isLink(), filesIn(b.data), fs.existsSync(stage)], [true, { 'raw.csv': 'raw\n' }, false]);
  for (const p of [a, b]) fs.rmSync(p.dir, { recursive: true, force: true });
});

test('Windows：專案裡有通往別的資料夾的連結，agent 改了連結後面的檔案：其他的照樣套用，那些另外放著並寫出來，連結後面的不動', { skip: process.platform !== 'win32' && 'git takes a junction for a folder only on Windows' }, async () => {
  const p = project({ 'app.py': 'one\n' });
  const data = path.join(p.dir, 'data');
  write(data, { 'clean.csv': 'mine\n', 'old.csv': 'o\n' });
  fs.symlinkSync(data, path.join(p.cwd, 'data'), 'junction');
  const wt = await copyOf(p);
  write(wt.path, { 'app.py': 'two\n', 'data/clean.csv': 'agent\n', 'data/new.csv': 'n\n' });
  fs.rmSync(path.join(wt.path, 'data/old.csv'));
  const left = path.join(p.dir, 'left');
  let kept;
  const note = await C.applyWorktree(wt, (_note, k) => void (kept = k), left);
  assert.match(note, /已套用到你的專案.*位於連結後面，所以沒有動：data\/clean\.csv、data\/new\.csv、data\/old\.csv。agent 的那一份放在/);
  assert.deepEqual([fs.readFileSync(path.join(p.cwd, 'app.py'), 'utf8'), filesIn(data), filesIn(left), kept], ['two\n', { 'clean.csv': 'mine\n', 'old.csv': 'o\n' }, { 'data/clean.csv': 'agent\n', 'data/new.csv': 'n\n' }, ['data/clean.csv', 'data/new.csv', 'data/old.csv']]);
  fs.rmSync(p.dir, { recursive: true, force: true });
});

test('agent 把專案裡的連結換成真的資料夾：連結拿掉，新的檔案照樣套用，連結原本通往的地方不動', { skip: process.platform === 'win32' && 'git takes a junction for a folder on Windows' }, async () => {
  const p = project({ 'a.txt': 'a\n' });
  const data = path.join(p.dir, 'data');
  write(data, { 'mine.csv': 'mine\n' });
  fs.symlinkSync(data, path.join(p.cwd, 'data'));
  git(p.cwd, 'add', '-A');
  git(p.cwd, 'commit', '-q', '-m', 'a link');
  const wt = await copyOf(p);
  fs.unlinkSync(path.join(wt.path, 'data'));
  write(wt.path, { 'data/x.csv': 'agent\n' });
  await C.applyWorktree(wt, undefined, path.join(p.dir, 'left'));
  assert.deepEqual([fs.lstatSync(path.join(p.cwd, 'data')).isDirectory(), fs.readFileSync(path.join(p.cwd, 'data/x.csv'), 'utf8'), filesIn(data)], [true, 'agent\n', { 'mine.csv': 'mine\n' }]);
  fs.rmSync(p.dir, { recursive: true, force: true });
});

test('從連結開啟的專案（連結下面的子資料夾也一樣）：agent 工作的資料夾一定在副本裡，不會是你的專案；路徑很深的檔案也複製得過去', async () => {
  // (Three folders down, with the link at the top: worked out from the two paths, the folder in the copy was the project itself.)
  const q = project({ 'a.txt': 'a\n', 'pkg/b.txt': 'b\n' });
  const app = path.join(q.dir, 'Documents', 'GitHub', 'app');
  fs.mkdirSync(path.dirname(app), { recursive: true });
  fs.renameSync(q.cwd, app);
  linkTo(app, path.join(q.dir, 'via'));
  const at = [];
  for (const [n, [folder, has]] of [[path.join(q.dir, 'via'), 'a.txt'], [path.join(q.dir, 'via', 'pkg'), 'b.txt'], [app, 'a.txt'], [path.join(app, 'pkg'), 'b.txt']].entries()) {
    const wt = await C.createWorktree(folder, path.join(q.dir, 'home'), `q${n}`);
    at.push([path.relative(wt.path, wt.cwd), fs.existsSync(path.join(wt.cwd, has))]);
  }
  assert.deepEqual(at, [['', true], ['pkg', true], ['', true], ['pkg', true]]);
  fs.rmSync(q.dir, { recursive: true, force: true });

  const deep = Array(process.platform === 'win32' ? Math.ceil((235 - os.tmpdir().length) / 21) : 3).fill('twenty-letters-here').join('/');
  const p = project({ 'a.txt': 'a\n', 'packages/app/b.txt': 'b\n' }, { 'core.longpaths': 'true' });
  write(p.cwd, { [`${deep}/c.txt`]: 'c\n' });
  git(p.cwd, 'config', '--unset', 'core.longpaths');
  const via = path.join(p.dir, 'via');
  fs.symlinkSync(p.cwd, via, 'junction');
  for (const [i, below] of ['', 'packages/app'].entries()) {
    const wt = await C.createWorktree(path.join(via, below), path.join(p.dir, 'home', 'a-longer-folder-for-the-data-of-this-program'), `r${i}`);
    assert.deepEqual([wt.cwd, fs.existsSync(wt.cwd)], [path.resolve(wt.path, below), true]);
    assert.equal(fs.readFileSync(path.join(wt.path, deep, 'c.txt'), 'utf8'), 'c\n');
    write(wt.cwd, { 'new.txt': 'n\n' });
    await C.applyWorktree(wt, undefined, path.join(p.dir, 'left'));
    assert.equal(fs.readFileSync(path.join(p.cwd, below, 'new.txt'), 'utf8'), 'n\n');
  }
  fs.rmSync(p.dir, { recursive: true, force: true });
});

test('子模組裡面的子模組，agent 改了還沒 commit：套用時說得出來，並另外放著', async () => {
  const [inner, lib, top] = [project({ 'x.c': 'x\n' }), project({ 'l.c': 'l\n' }), project({ 'a.txt': 'a\n' })];
  const add = (to, from, at) => (git(to.cwd, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', from.cwd, at), git(to.cwd, 'commit', '-q', '-m', 'with a submodule'));
  add(lib, inner, 'inner');
  add(top, lib, 'lib');
  const wt = await copyOf(top);
  git(wt.path, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'update', '--init', '--recursive');
  write(wt.path, { 'a.txt': 'agent\n' });
  const left = path.join(top.dir, 'left');
  assert.deepEqual(await C.changedSubmodules(wt, ['lib']), []);
  write(wt.path, { 'lib/inner/x.c': 'the agent changed this\n' });
  assert.match(await C.applyWorktree(wt, undefined, left), /子模組裡的變更沒有帶過來：lib/);
  assert.equal(fs.readFileSync(path.join(left, 'lib/inner/x.c'), 'utf8'), 'the agent changed this\n');
  for (const p of [inner, lib, top]) fs.rmSync(p.dir, { recursive: true, force: true });
});

test('套用完，換下來的檔案正被別的程式開著：成果照樣都在，留下的暫存資料夾 git 看不到，之後啟動時清掉，不會把專案換回去', async () => {
  const p = project({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
  const wt = await copyOf(p);
  write(wt.cwd, { 'a.txt': 'agent\n', 'b.txt': 'agent\n' });
  const nfs = createRequire(import.meta.url)('node:fs');
  const real = nfs.promises.rm;
  let held;
  nfs.promises.rm = async (f, ...o) => {
    if (/[\\/]\.aivenue-\w+[\\/][0-9a-f]{16}$/.test(f) && (held ??= f) === f) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    return real(f, ...o);
  };
  try {
    await C.applyWorktree(wt, undefined, path.join(p.dir, 'left'));
  } finally {
    nfs.promises.rm = real;
  }
  const stages = () => fs.readdirSync(p.cwd).filter((f) => f.startsWith('.aivenue'));
  assert.deepEqual([stages().length, fs.existsSync(held), git(p.cwd, 'status', '--porcelain').includes('.aivenue')], [1, true, false]);
  assert.equal(await C.leftStages(wt, path.join(p.dir, 'left')), undefined);
  const now = filesIn(p.cwd);
  assert.deepEqual([stages(), now['a.txt'], now['b.txt']], [[], 'agent\n', 'agent\n']);
  fs.rmSync(p.dir, { recursive: true, force: true });
});

test('放回原樣的紀錄只管專案裡面的檔案：寫著外面路徑的一概不動', async () => {
  const p = project({ 'a.txt': 'a\n' });
  const wt = await copyOf(p);
  const win = process.platform === 'win32';
  const outside = path.join(p.dir, 'outside.txt');
  fs.writeFileSync(outside, 'not in the project\n');
  const [ready, aside] = ['0'.repeat(16), '1'.repeat(16)];
  const { size, mtimeMs: mtime } = fs.statSync(outside);
  for (const [at, dirs, names] of [['../outside.txt', [], {}], [outside.replace(/\\/g, '/'), [], {}], ...(win ? [['..\\outside.txt', [], {}]] : []), ['a.txt', ['../outside.txt'], {}], ['new.txt', [], { ready: '../../outside.txt' }]]) {
    const stage = path.join(p.cwd, '.aivenue-0123456789ab');
    write(stage, { [aside]: 'planted\n', 'plan.json': JSON.stringify({ copy: wt.path, steps: [{ path: at, ready, aside, size, mtime, ...names }], dirs }) });
    assert.equal(await C.leftStages(wt, path.join(p.dir, 'left')), undefined, at);
    assert.deepEqual([fs.readFileSync(outside, 'utf8'), filesIn(p.cwd)['a.txt']], ['not in the project\n', 'a\n'], at);
    fs.rmSync(stage, { recursive: true });
  }
  assert.deepEqual(['a/b.txt', ' a', '..', 'a/../b', '/a', 'a//b', ''].map((f) => C.isWithin(f)), [true, true, false, false, false, false, false]);
  assert.deepEqual(['..\\a', 'C:a', 'a\\..\\..\\b'].map((f) => C.isWithin(f)), win ? [false, false, false] : [true, true, true]);
  fs.rmSync(p.dir, { recursive: true, force: true });
});

test('套用時才發現的狀況：你剛好存檔、換不回去、唯讀、.gitignore 裡的資料夾是連結、agent 把 .env 移出 .gitignore，都不會弄丟你的內容，也不會因為一個擋住就全部拒絕', async () => {
  const p = project({ 'a.txt': 'a\n', 'b.txt': 'b\n', 'locked.txt': 'l\n', '.gitignore': '.env\ndata/\n' });
  const { cwd } = p;
  write(cwd, { '.env': 'KEY=mine\n' });
  const elsewhere = path.join(p.dir, 'elsewhere');
  fs.mkdirSync(elsewhere);
  linkTo(elsewhere, path.join(cwd, 'data'));
  fs.chmodSync(path.join(cwd, 'locked.txt'), 0o444);
  const wt = await copyOf(p);
  write(wt.path, { 'a.txt': 'a\nagent\n', 'b.txt': 'b\nagent\n', '.gitignore': 'data/\n', '.env': 'KEY=agent\n', 'data/out.csv': 'o\n' });
  fs.chmodSync(path.join(wt.path, 'locked.txt'), 0o666);
  write(wt.path, { 'locked.txt': 'l\nagent\n' });
  const left = path.join(p.dir, 'left');
  const real = fs.promises.rename;
  const during = async (fn, how) => {
    fs.promises.rename = how;
    try {
      return await fn();
    } finally {
      fs.promises.rename = real;
    }
  };
  const apply = () => C.applyWorktree(wt, undefined, left);
  // Saved while the files before it are being replaced: that stays, and nothing else is changed.
  let once = false;
  await during(() => assert.rejects(apply(), /b\.txt 換不過去.*它剛剛又改過/), (from, to) => {
    if (!once && String(to).endsWith('a.txt')) write(cwd, { 'b.txt': 'b\njust saved\n' }), (once = true);
    return real(from, to);
  });
  assert.deepEqual(['a.txt', 'b.txt'].map((f) => fs.readFileSync(path.join(cwd, f), 'utf8')), ['a\n', 'b\njust saved\n']);
  write(cwd, { 'b.txt': 'b\n' });
  // One cannot be replaced, and by then another program has the one before it open: what was there is kept, and named.
  let refused = false;
  await during(() => assert.rejects(apply(), /a\.txt 這時又被別的程式開著或改過.*left/), (from, to) => {
    if (String(to).endsWith('b.txt')) refused = true;
    return refused && /[ab]\.txt$/.test(String(to)) ? Promise.reject(Object.assign(new Error('EBUSY'), { code: 'EBUSY' })) : real(from, to);
  });
  assert.deepEqual([fs.readFileSync(path.join(cwd, 'a.txt'), 'utf8'), fs.readFileSync(path.join(left, 'a.txt'), 'utf8')], ['a\nagent\n', 'a\n']);
  write(cwd, { 'a.txt': 'a\n' });
  assert.match(await apply(), /沒有蓋掉：.*\.env.*data\/out\.csv|沒有蓋掉：.*data\/out\.csv.*\.env/);
  assert.deepEqual(['a.txt', 'b.txt', 'locked.txt', '.env', '.gitignore'].map((f) => fs.readFileSync(path.join(cwd, f), 'utf8')), ['a\nagent\n', 'b\nagent\n', 'l\nagent\n', 'KEY=mine\n', 'data/\n']);
  assert.deepEqual([fs.readdirSync(elsewhere), fs.readFileSync(path.join(left, '.env'), 'utf8'), fs.readFileSync(path.join(left, 'data/out.csv'), 'utf8')], [[], 'KEY=agent\n', 'o\n']);
  fs.rmSync(p.dir, { recursive: true, force: true });
});

test('工作資料夾是專案裡的子資料夾：外面被改掉或刪掉的檔案，原本的內容另外留一份並寫出位置；你還沒加進 git 的檔案被刪掉時會說出來', async () => {
  const p = project({ 'app/main.ts': 'app\n', 'lib/index.ts': 'lib\n' });
  write(p.cwd, { 'lib/index.ts': 'lib\nmy uncommitted line\n', 'lib/notes.md': 'my notes\n', 'app/todo.md': 'my list\n' });
  const wt = await C.createWorktree(path.join(p.cwd, 'app'), path.join(p.dir, 'home'), 'r1');
  write(wt.path, { 'app/main.ts': 'agent\n', 'lib/index.ts': 'written anew\n' });
  for (const f of ['lib/notes.md', 'app/todo.md']) fs.rmSync(path.join(wt.path, f));
  const left = path.join(p.dir, 'left');
  const note = await C.applyWorktree(wt, undefined, left);
  assert.match(note, /你還沒加進 git 的檔案也刪除了：app\/todo\.md。.*工作資料夾外面的 2 個檔案也改了.*project-before/);
  assert.deepEqual(['lib/index.ts', 'lib/notes.md'].map((f) => fs.readFileSync(path.join(left, 'project-before', f), 'utf8')), ['lib\nmy uncommitted line\n', 'my notes\n']);
  fs.rmSync(p.dir, { recursive: true, force: true });
});

test('Git LFS 這類由 git 轉換的檔案，在隔離副本裡維持 git 存的樣子，原始內容不會被收進 git；名稱以空格開頭的檔案也帶得過去', async () => {
  const p = project({ 'a.txt': 'one\n', '.gitattributes': '*.bin filter=big\n' });
  const { cwd } = p;
  // The filter is set up where Aivenue's git does not look (the system's settings): on the disk is the real file, in git the pointer.
  old(cwd, { 'model.bin': 'the real thing, much longer than its pointer\n' });
  git(cwd, '-c', "filter.big.clean=sh -c 'cat > /dev/null; echo pointer'", 'add', '-A');
  git(cwd, 'commit', '-q', '-m', 'a model');
  write(cwd, { ' leading.txt': 'space\n' });
  const wt = await copyOf(p);
  assert.equal(fs.readFileSync(path.join(wt.path, ' leading.txt'), 'utf8'), 'space\n');
  write(wt.path, { 'a.txt': 'agent\n' });
  await C.keepWorktree(wt);
  assert.equal(git(cwd, 'show', 'aivenue/r1:model.bin'), 'pointer\n');
  assert.deepEqual(git(cwd, 'diff', '--name-only', 'HEAD', 'aivenue/r1').split('\n'), [' leading.txt', 'a.txt', '']);
  fs.rmSync(p.dir, { recursive: true, force: true });
});

test('隔離副本的 .git 連結被改到別的地方時，看差異、套用、保留都不在那裡執行 git；專案本身是 git worktree 時也一樣', async () => {
  for (const linked of [false, true]) {
    const p = project({ 'a.txt': 'one\n' });
    const cwd = linked ? path.join(p.dir, 'narrow') : p.cwd;
    if (linked) git(p.cwd, 'worktree', 'add', '-q', '-b', 'narrow', cwd);
    const wt = await copyOf({ ...p, cwd });
    write(wt.path, { 'a.txt': 'agent\n' });
    const planted = path.join(p.dir, 'planted');
    git(p.dir, 'init', '-q', planted);
    for (const to of [path.join(planted, '.git'), path.join(planted, '.git', 'worktrees', 'r1'), path.join(p.cwd, '.git')]) {
      // (Git hides it on Windows, where such a file cannot be written over.)
      fs.rmSync(path.join(wt.path, '.git'), { force: true });
      fs.writeFileSync(path.join(wt.path, '.git'), `gitdir: ${to.replace(/\\/g, '/')}\n`);
      for (const act of [() => C.copyChanges(wt, p.changes), () => C.applyWorktree(wt), () => C.keepWorktree(wt)]) await assert.rejects(act(), /\.git 連結被改動了/, to);
    }
    assert.equal(fs.readFileSync(path.join(cwd, 'a.txt'), 'utf8'), 'one\n');
    fs.rmSync(p.dir, { recursive: true, force: true });
  }
});

test('專案本身是 git worktree 或子模組時，隔離副本照樣看得到差異、套用得了、保留得了', async () => {
  const p = project({ 'a.txt': 'one\n' });
  const linked = path.join(p.dir, 'linked');
  git(p.cwd, 'worktree', 'add', '-q', '-b', 'side', linked);
  const parent = path.join(p.dir, 'parent');
  fs.mkdirSync(parent);
  git(parent, 'init', '-q');
  git(parent, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', p.cwd, 'lib');
  for (const cwd of [linked, path.join(parent, 'lib')]) {
    for (const action of ['applyWorktree', 'keepWorktree']) {
      const wt = await C.createWorktree(cwd, path.join(p.dir, 'home'), `r-${path.basename(cwd)}-${action}`);
      write(wt.path, { 'a.txt': 'agent\n' });
      assert.deepEqual((await C.copyChanges(wt, p.changes)).map((f) => f.path), ['a.txt']);
      await C[action](wt);
      assert.equal(action === 'applyWorktree' ? fs.readFileSync(path.join(cwd, 'a.txt'), 'utf8') : git(cwd, 'show', `${wt.branch}:a.txt`), 'agent\n');
      git(cwd, 'checkout', '-q', '--', 'a.txt');
    }
  }
  fs.rmSync(p.dir, { recursive: true, force: true });
});

test('隔離副本拿到的就是你硬碟上現在的檔案：換行和電腦設定不同的、用 git add -N 登記的、合併到一半有衝突的，都一樣；帶回來時換行照 agent 寫的', async () => {
  const p = project({ 'run.sh': 'one\ntwo\n', 'c.txt': 'c\n' });
  const { cwd } = p;
  git(cwd, 'config', 'core.autocrlf', 'true');
  write(cwd, { 'new.txt': 'my new file\n', 'c.txt': 'C\n' });
  git(cwd, 'add', '-N', 'new.txt');
  const wt = await copyOf(p);
  const { '.git': _link, ...copy } = state(wt.path);
  assert.deepEqual(copy, state(cwd));
  write(wt.path, { 'run.sh': 'one\nTWO\n', 'deploy.sh': 'x\ny\n' });
  await C.applyWorktree(wt);
  assert.deepEqual([state(cwd)['run.sh'], state(cwd)['deploy.sh'], state(cwd)['new.txt']], ['one\nTWO\n', 'x\ny\n', 'my new file\n']);
  fs.rmSync(p.dir, { recursive: true, force: true });
  // A merge with a conflict is open.
  const q = project({ 'b.txt': 'b\n', 'c.txt': 'c\n' });
  git(q.cwd, 'checkout', '-q', '-b', 'other');
  write(q.cwd, { 'b.txt': 'theirs\n' });
  git(q.cwd, 'commit', '-q', '-am', 'theirs');
  git(q.cwd, 'checkout', '-q', '-');
  write(q.cwd, { 'b.txt': 'mine\n' });
  git(q.cwd, 'commit', '-q', '-am', 'mine');
  assert.throws(() => git(q.cwd, 'merge', 'other'));
  write(q.cwd, { 'c.txt': 'C\n' });
  const { '.git': _l, ...there } = state((await copyOf(q)).path);
  assert.deepEqual(there, state(q.cwd));
  fs.rmSync(q.dir, { recursive: true, force: true });
});

test('檔名只改大小寫、檔案變成資料夾、資料夾變成檔案：套用後和副本一樣，還原後和原本一樣', async () => {
  const p = project({ 'Readme.md': 'r\n', config: 'mine\n', 'dir/x.txt': 'x\n', 'a.txt': 'a\n' });
  const { cwd, changes } = p;
  const start = state(cwd);
  const wt = await copyOf(p);
  git(wt.path, 'mv', '-f', 'Readme.md', 'README.md');
  fs.rmSync(path.join(wt.path, 'config'));
  fs.rmSync(path.join(wt.path, 'dir'), { recursive: true });
  write(wt.path, { 'config/default.json': '{}\n', dir: 'a file now\n' });
  const { '.git': _link, ...want } = state(wt.path);
  const files = (await C.copyChanges(wt, changes)).flatMap((f) => (f.from ? [f.from, f.path] : [f.path]));
  const { kept, after } = await C.aroundApply(changes, cwd, files);
  assert.deepEqual(kept, files);
  await C.applyWorktree(wt);
  await after([]);
  assert.deepEqual(state(cwd), want);
  await restoreAll(changes, cwd, []);
  const back = Object.fromEntries(Object.entries(state(cwd)).map(([f, text]) => [f.toLowerCase(), text]));
  assert.deepEqual(back, Object.fromEntries(Object.entries(start).map(([f, text]) => [f.toLowerCase(), text])));
  fs.rmSync(p.dir, { recursive: true, force: true });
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
  assert.deepEqual(await restoreAll(changes, cwd, w.rows, { anyway: ['b.txt'] }), { files: 1, undo: 2, cannot: [] });
  assert.equal(read('b.txt'), 'b\n');
  assert.deepEqual(w.rows.map((r) => r.restore), ['done', 'done', 'done']);
  // All that was brought back, one after the other, is undone together; what changed since is left alone, and what it
  // held before is still there to get.
  write(cwd, { 'a.txt': 'later\n' });
  const some = await C.undoRestore(changes, cwd, w.rows);
  assert.deepEqual([some.files, some.undo, some.cannot.map((x) => x.path), read('a.txt'), read('b.txt')], [1, 1, ['a.txt'], 'later\n', 'by hand\n']);
  await restoreAll(changes, cwd, w.rows, { row: row('b.txt'), anyway: ['b.txt'] });
  write(cwd, { 'b.txt': 'new idea\n' });
  const left = await C.undoRestore(changes, cwd, w.rows);
  assert.deepEqual([left.files, left.undo, left.cannot.map((x) => x.path), read('b.txt')], [0, 2, ['a.txt', 'b.txt'], 'new idea\n']);
  write(cwd, { 'a.txt': 'a\n', 'b.txt': 'b\n' });
  assert.equal((await C.undoRestore(changes, cwd, w.rows)).files, 2);
  assert.deepEqual([read('a.txt'), read('b.txt')], ['A\n', 'by hand\n']);
});

test('一個一個還原：每一個檔案當時的內容都留著，最後一次什麼都沒還原到也一樣；取消還原全部拿得回來', async () => {
  const { cwd, changes } = project({ 'a.txt': 'a\n', 'b.txt': 'b\n', 'c.txt': 'c\n' });
  const w = await workflow(cwd, changes, () => write(cwd, { 'a.txt': 'A\n', 'b.txt': 'B\n', 'c.txt': 'C\n' }));
  write(cwd, { 'a.txt': 'A\ntwo hours of my own\n' });
  const row = (f) => ({ path: f, status: 'modified' });
  await restoreAll(changes, cwd, w.rows, { row: row('a.txt'), anyway: ['a.txt'] });
  await restoreAll(changes, cwd, w.rows, { row: row('b.txt') });
  const real = fs.promises.rename;
  fs.promises.rename = (from, to) => (String(to).endsWith(`${path.sep}c.txt`) ? Promise.reject(Object.assign(new Error('EBUSY'), { code: 'EBUSY' })) : real(from, to));
  try {
    const r = await restoreAll(changes, cwd, w.rows, { row: row('c.txt') });
    assert.deepEqual([r.files, r.undo, r.cannot.map((x) => x.path)], [0, 2, ['c.txt']]);
    assert.match(r.cannot[0].why, /正被別的程式開著/);
  } finally {
    fs.promises.rename = real;
  }
  assert.deepEqual(await C.undoRestore(changes, cwd, w.rows), { files: 2, undo: 0, cannot: [] });
  assert.deepEqual(state(cwd), { 'a.txt': 'A\ntwo hours of my own\n', 'b.txt': 'B\n', 'c.txt': 'C\n' });
});

test('同一個檔案還原過、又改過，再還原一次之前先說出上次留下的內容會刪掉', async () => {
  const { cwd, changes } = project({ 'a.txt': 'a\n' });
  const w = await workflow(cwd, changes, () => write(cwd, { 'a.txt': 'A\n' }), { goesOn: true });
  write(cwd, { 'a.txt': 'A\ntwo hours of my own\n' });
  await restoreAll(changes, cwd, w.rows, { anyway: ['a.txt'] });
  // The workflow goes on and changes the file again.
  await C.recordStart(changes, cwd, { goesOn: true });
  write(cwd, { 'a.txt': 'second try\n' });
  const now = C.snapshot(cwd);
  await C.recordEnd(changes, cwd, w.base, now, C.diffSnapshots(cwd, w.base, now));
  assert.deepEqual(await C.planRestore(changes, cwd), { files: 1, later: [], cannot: [], goes: ['a.txt'] });
  // Not agreed to: nothing is done, and what was kept is still there.
  const bytes = () => fs.readdirSync(path.join(changes, 'bytes')).map((f) => fs.readFileSync(path.join(changes, 'bytes', f), 'utf8'));
  assert.deepEqual(await restoreAll(changes, cwd, w.rows), { files: 0, later: ['a.txt'], cannot: [] });
  assert.equal(fs.readFileSync(path.join(cwd, 'a.txt'), 'utf8'), 'second try\n');
  assert.ok(bytes().includes('A\ntwo hours of my own\n'));
  assert.equal((await restoreAll(changes, cwd, w.rows, { anyway: ['a.txt'] })).files, 1);
  assert.equal(fs.readFileSync(path.join(cwd, 'a.txt'), 'utf8'), 'a\n');
  assert.ok(bytes().includes('second try\n'));
});

test('資料夾的一列只還原它自己的檔案：裡面另外成一列的資料夾不動', async () => {
  const { cwd, changes } = project({ 'x.txt': 'x\n' });
  const many = (d, n) => Object.fromEntries([...Array(n)].map((_, i) => [`data/${d}/${i}.txt`, 'n']));
  const w = await workflow(cwd, changes, () => write(cwd, { ...many('images', 210), ...many('labels', 205), 'data/a.txt': 'a', 'data/b.txt': 'b' }));
  const rows = w.rows.map((r) => ({ ...r, path: r.path.replace(/\\/g, '/') }));
  assert.deepEqual(rows.map((r) => [r.path, r.count]), [['data/', 2], ['data/images/', 210], ['data/labels/', 205]]);
  assert.equal((await C.planRestore(changes, cwd, rows[0], rows)).files, 2);
  assert.equal((await restoreAll(changes, cwd, w.rows, { row: rows[0] })).files, 2);
  assert.deepEqual(w.rows.map((r) => r.restore), ['done', 'can', 'can']);
  assert.deepEqual([fs.existsSync(path.join(cwd, 'data/a.txt')), fs.readdirSync(path.join(cwd, 'data/images')).length], [false, 210]);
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
  assert.deepEqual(await restoreAll(changes, cwd, w.rows), { files: 1, undo: 3, cannot: [] });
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
