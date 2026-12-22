import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { test } from './lib/test-shard.mjs';
import { build } from 'esbuild';

// 模型清單不能因為 CLI 讀取失敗就變成空的：先重試，再用上一次成功的清單，最後用內建的免費模型。
const bundled = await build({
  stdin: { contents: `export { ProviderRegistry, tomlSetting } from './packages/core/src/providers/registry'; export { PROVIDER_TEMPLATES } from './packages/core/src/providers/builtin'; export { capture, cliEnv, needsCmd, resolveCommand, specCommand, terminalLine } from './packages/core/src/proc';`, resolveDir: process.cwd() },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
  logLevel: 'silent',
});
const mod = { exports: {} };
new Function('require', 'module', 'exports', bundled.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
const { ProviderRegistry, tomlSetting, PROVIDER_TEMPLATES, capture, cliEnv, needsCmd, resolveCommand, specCommand, terminalLine } = mod.exports;

const node = process.execPath;
const ok = (...ids) => ['-e', `console.log(${JSON.stringify(ids.join('\n'))})`];
const fail = ['-e', 'process.exit(1)'];

function registry() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-models-'));
  const secrets = { get: async () => undefined, set: async () => undefined, delete: async () => undefined, has: () => false, list: () => [], keys: async () => [] };
  const r = new ProviderRegistry(dir, secrets, () => undefined);
  return r;
}
const spec = (src) => ({ id: 'fake-oc', name: 'Fake', command: node, run: { common: [], prompt: 'stdin' }, output: 'text', modelSource: src, models: ['opencode/builtin-free'] });
const ids = (list) => list.map((m) => m.id);

test('工具換了安裝位置：先前存下的供應商（經 OpenCode 接的 API）也會到內建的新位置找，新舊都在時和內建的用同一個；自己選的位置仍排在前面，清空的不補', () => {
  const r = registry();
  const { commandPaths } = r.get('opencode');
  r.upsert({ ...spec(undefined), id: 'my-api', command: 'opencode', commandPaths: ['~/mine/opencode', commandPaths[1]] });
  assert.deepEqual(r.get('my-api').commandPaths, ['~/mine/opencode', commandPaths[1], ...commandPaths.filter((_, i) => i !== 1)]);
  // The list as 0.4.x saved it: the old place before the new one.
  r.upsert({ ...spec(undefined), id: 'older', command: 'opencode', commandPaths: commandPaths.filter((x) => x.includes('opencodedesktop')) });
  assert.deepEqual(r.get('older').commandPaths, commandPaths);
  // One of the built-in places, chosen by the user.
  const own = commandPaths.find((x) => x.includes('.opencode/bin'));
  r.upsert({ ...spec(undefined), id: 'chosen', command: 'opencode', commandPaths: [own] });
  assert.equal(r.get('chosen').commandPaths[0], own);
  r.upsert({ ...spec(undefined), id: 'from-path', command: 'opencode', commandPaths: [] });
  assert.deepEqual(r.get('from-path').commandPaths, []);
  r.upsert({ ...spec(undefined), id: 'other', commandPaths: ['~/other'] });
  assert.deepEqual(r.get('other').commandPaths, ['~/other']);
});

// 使用者指定的程式。替身是 .js 檔：Aivenue 會用 node 執行它，Windows 與 Linux 都一樣。
const standIns = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-program-'));
const program = (name, body) => {
  const file = path.join(standIns, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  return file;
};
const versioned = "console.log(process.argv[2] === '--version' ? '2.0.31 (Fake CLI)' : 'other');";
const saved = (r) => JSON.parse(fs.readFileSync(r.file.file, 'utf8'));

test('找不到 CLI：列出找過的位置，並能指定程式；存之前先執行一次讀版本，不像版本的說明原因、不存；存下的只有路徑，重新啟動後先用它', async () => {
  const r = registry();
  const usual = path.join(standIns, 'usual', 'cli.js');
  r.upsert({ ...spec(undefined), id: 'lost', command: 'aivenue-no-such-cli', commandPaths: [usual] });
  const info = (from = r) => from.list().find((p) => p.spec.id === 'lost');
  assert.equal(info().installed, false);
  assert.equal(info().searched.places[0], usual);
  assert.ok(info().searched.path.some((d) => (process.env.PATH ?? process.env.Path).split(path.delimiter).includes(d)), 'the folders on PATH');
  // Not kept, each with its reason: no such file, a folder, not a full path, a program that answers something else, and
  // one that crashes (Node then prints its own version, which is not the program's).
  const refused = [
    [path.join(standIns, 'nothing.js'), /找不到這個檔案/],
    [standIns, /找不到這個檔案/],
    ['cli.js', /完整路徑/],
    [program('hello.js', "console.log('hello');"), /沒有儲存：執行 hello\.js --version 沒有得到版本號.*它的回應：hello/],
    [program('crash.js', "throw new Error('boom');"), /沒有儲存：執行 crash\.js --version/],
  ];
  for (const [file, why] of refused) await assert.rejects(r.setProgram('lost', file), why, file);
  assert.equal(info().installed, false);
  assert.equal(saved(r).settings.lost?.program, undefined);
  // Kept: the path alone (here as Windows' "Copy as path" gives it, in quotes), not the definition of the provider.
  const mine = program('mine/cli.js', versioned);
  await r.setProgram('lost', ` "${mine}" `);
  assert.equal(saved(r).settings.lost.program, mine);
  assert.equal(JSON.stringify(saved(r).providers).includes('mine'), false);
  assert.deepEqual([info().installed, info().resolvedPath, info().cliVersion, info().searched, info().programMissing], [true, mine, '2.0.31', undefined, undefined]);
  // Also after a restart, and before the usual places.
  program('usual/cli.js', versioned);
  const later = new ProviderRegistry(path.dirname(r.file.file), r.secrets, () => undefined);
  assert.equal(info(later).resolvedPath, mine);
  // Gone (the tool moved again): the usual places, and the page can say so. Back to looking for it: nothing is kept.
  fs.rmSync(mine);
  assert.deepEqual([info(later).resolvedPath, info(later).programMissing, info(later).spec.program], [usual, true, mine]);
  fs.rmSync(usual);
  assert.deepEqual([info(later).installed, info(later).programMissing], [false, true]);
  await later.setProgram('lost');
  assert.equal('program' in saved(later).settings.lost, false);
  assert.equal(info(later).programMissing, undefined);
});

test('Windows：選到 npm 並排的三個同名檔案中不能直接執行的那兩個（沒有副檔名、.ps1），改用旁邊的 .cmd', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  const r = registry();
  r.upsert({ ...spec(undefined), id: 'lost', command: 'aivenue-no-such-cli' });
  program('npm/node_modules/tool/cli.js', versioned);
  const cmd = program('npm/tool.cmd', '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\tool\\cli.js" %*\r\n');
  for (const name of ['npm/tool', 'npm/tool.ps1']) {
    await r.setProgram('lost', program(name, '#!/bin/sh\n'));
    assert.equal(saved(r).settings.lost.program, cmd, name);
    await r.setProgram('lost');
  }
});

test('Windows：自己寫的 .cmd 放在名稱有空格、括號、逗號、分號或等號的資料夾也能指定，參數照樣完整；程式用系統的字碼頁回答時，原因讀得出來', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  const r = registry();
  r.upsert({ ...spec(undefined), id: 'lost', command: 'aivenue-no-such-cli' });
  const js = program('echo.js', "console.log(process.argv[2] === '--version' ? '2.0.31' : JSON.stringify(process.argv.slice(2)));");
  for (const dir of ['plain', 'my tools', 'tools (x86) & more', 'tools,misc', 'tools;misc', 'tools=misc']) {
    const cmd = program(`${dir}/wrap.cmd`, `@"${process.execPath}" "${js}" %*\r\n`);
    await r.setProgram('lost', cmd);
    assert.equal(r.list().find((p) => p.spec.id === 'lost').cliVersion, '2.0.31', dir);
    const args = ['-c', 'two words', 'C:\\a folder\\', '', '--set=a,b;c'];
    assert.deepEqual(JSON.parse((await capture(cmd, args)).stdout), args, dir);
    // Signing in runs it in a terminal, which is cmd.exe itself.
    const line = terminalLine({ title: 'x', command: resolveCommand(cmd), args: ['auth', 'two words'] });
    assert.deepEqual(JSON.parse(execFileSync('cmd.exe', ['/d', '/s', '/c', `"${line}"`], { encoding: 'utf8', windowsVerbatimArguments: true })), ['auth', 'two words'], dir);
  }
  // A shim that looks for node.exe beside itself (pnpm, yarn) is read like npm's: its script is started directly.
  const pnpm = program('p n p m/tool.cmd', '@SETLOCAL\r\n@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\..\\echo.js" %*\r\n) ELSE (\r\n  node  "%~dp0\\..\\echo.js" %*\r\n)\r\n');
  assert.deepEqual([needsCmd(resolveCommand(pnpm)), resolveCommand(pnpm).prefixArgs], [false, [js]]);
  // Codex is always given arguments with quotes, which must not go through cmd.exe: a wrapper of one's own is refused here, not in a workflow.
  const own = path.join(standIns, 'plain', 'wrap.cmd');
  await assert.rejects(r.setProgram('codex', own), /^Error: 沒有儲存：wrap\.cmd 只能經由 cmd\.exe 啟動.*改選它真正執行的 \.exe 或 \.js$/);
  await assert.rejects(capture(own, ['two\nlines']), /只能經由 cmd\.exe 啟動/);
  await r.setProgram('claude', own);
  await r.setProgram('codex', pnpm);
  assert.equal(saved(r).settings.codex.program, pnpm);
  // What it says in this computer's code page (here: cmd.exe's own words for a command it does not know).
  await r.setProgram('lost');
  const said = (await capture(program('my tools/wrong.cmd', '@aivenue-no-such-program\r\n'), ['--version'])).stderr;
  assert.ok(said.includes('aivenue-no-such-program') && !said.includes('\ufffd'), said);
});

test('指定的程式一個工具只要指一次：它的其他帳號、經由它執行的 API 供應商都用同一個；自己填了位置的照自己的；進階設定存檔時不會帶進定義', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-models-'));
  fs.writeFileSync(path.join(dir, 'providers.json'), JSON.stringify({ providers: [], hidden: [], settings: { codex: { authMode: 'subscription', color: '#112233' } }, accounts: [{ providerId: 'codex', slug: 'work', name: 'work' }] }));
  const r = new ProviderRegistry(dir, registry().secrets, () => undefined);
  // (No sign-in checks: they would run whatever real CLI this computer has.)
  const checked = [];
  r.checkAuth = async (id) => void checked.push(id);
  const { commandPaths } = r.get('opencode');
  r.upsert({ ...spec(undefined), id: 'api-x', command: 'opencode', commandPaths });
  r.upsert({ ...spec(undefined), id: 'mine', command: 'opencode', commandPaths: ['~/mine/opencode'] });
  const codex = program('codex.js', versioned);
  // On the extra account's row: the tool itself gets it, and so does every account.
  await r.setProgram('codex~work', codex);
  assert.deepEqual(['codex', 'codex~work'].map((id) => specCommand(r.get(id))), [codex, codex]);
  assert.deepEqual(saved(r).settings, { codex: { authMode: 'subscription', color: '#112233', program: codex } });
  assert.deepEqual(checked.splice(0).sort(), ['codex', 'codex~work'], 'both are checked again');
  const opencode = program('opencode.js', versioned);
  await r.setProgram('api-x', opencode);
  assert.deepEqual(['opencode', 'api-x', 'mine', 'claude'].map((id) => r.get(id).program), [opencode, opencode, undefined, undefined]);
  // The definition saved from the editor, as it is handed out: the choice stays a setting.
  r.upsert(r.get('opencode'));
  assert.equal(saved(r).providers.find((p) => p.id === 'opencode').program, undefined);
  assert.equal(r.get('opencode').program, opencode);
  await r.setProgram('codex');
  assert.deepEqual(['codex', 'codex~work'].map((id) => r.get(id).program), [undefined, undefined]);
});

test('CLI 讀不到時用重試參數讀', async () => {
  const r = registry();
  r.upsert(spec({ type: 'command', args: fail, retryArgs: ok('opencode/a-free', 'opencode-go/kimi-k3') }));
  assert.deepEqual(ids(await r.listModels('fake-oc')), ['opencode/a-free', 'opencode-go/kimi-k3']);
});

test('之後讀取失敗：保留上一次成功的清單，不會變空', async () => {
  const r = registry();
  r.upsert(spec({ type: 'command', args: ok('opencode/a-free', 'opencode/b-free') }));
  assert.equal((await r.listModels('fake-oc')).length, 2);
  r.upsert(spec({ type: 'command', args: fail, retryArgs: fail }));
  assert.deepEqual(ids(await r.listModels('fake-oc', true)), ['opencode/a-free', 'opencode/b-free']);
});

test('從來沒成功過：用內建的免費模型', async () => {
  const r = registry();
  r.upsert(spec({ type: 'command', args: fail }));
  assert.deepEqual(ids(await r.listModels('fake-oc')), ['opencode/builtin-free']);
});

test('登入付費方案後清單更新：免費與付費模型都在', async () => {
  const r = registry();
  r.upsert(spec({ type: 'command', args: ok('opencode/big-pickle') }));
  assert.deepEqual(ids(await r.listModels('fake-oc')), ['opencode/big-pickle']);
  // 登入後 CLI 多列出 Go 的模型；帳號變動時 Aivenue 會丟掉快取重新讀。
  r.upsert(spec({ type: 'command', args: ok('opencode/big-pickle', 'opencode-go/kimi-k3') }));
  r.forgetModels('fake-oc');
  assert.deepEqual(ids(await r.listModels('fake-oc')), ['opencode/big-pickle', 'opencode-go/kimi-k3']);
});

const statusSpec = (out) => ({ ...spec({ type: 'command', args: ok('opencode/big-pickle') }), status: { ready: true, accounts: { args: ['-e', `console.log(${JSON.stringify(out)})`], none: '^(No authenticated|0 credentials)', skip: String.raw`^(Credentials\b|\d+ credentials)` } } });

test('登入狀態：OpenCode 1.x 與 2.x 的帳號清單都認得', async () => {
  const r = registry();
  r.upsert(statusSpec('┌  Credentials ~/.local/share/opencode/auth.json\n│\n└  0 credentials'));
  assert.equal((await r.checkAuth('fake-oc')).signedIn, false);
  r.upsert(statusSpec('┌  Credentials ~/.local/share/opencode/auth.json\n│\n●  OpenCode Go api\n│\n└  1 credentials'));
  const a = await r.checkAuth('fake-oc');
  assert.equal(a.signedIn, true);
  assert.match(a.detail, /OpenCode Go api/);
  r.upsert(statusSpec('No authenticated integrations'));
  assert.equal((await r.checkAuth('fake-oc')).signedIn, false);
});

test('帳號變動（登入或登出）時模型清單版本加一，選單會重新讀取', async () => {
  const r = registry();
  r.upsert(statusSpec('0 credentials'));
  await r.checkAuth('fake-oc');
  const v0 = r.list().find((p) => p.spec.id === 'fake-oc').modelsVersion;
  r.upsert(statusSpec('●  OpenCode Go api\n1 credentials'));
  await r.checkAuth('fake-oc');
  assert.equal(r.list().find((p) => p.spec.id === 'fake-oc').modelsVersion, v0 + 1);
});

// V1 的網頁登入（opencode console login）只會出現在 console orgs，不在 auth list。
const v1Spec = (orgs, exit = 0) => ({
  ...statusSpec('0 credentials'),
  // node 的版本（v2x）比 99 舊，所以這裡被當成「舊版」CLI，走 V1 的登入與狀態。
  login: { args: ['x'], minVersion: '99.0.0', older: { args: ['console', 'login'], zh: '', en: '', noteZh: '', noteEn: '', accounts: { args: ['-e', `console.log(${JSON.stringify(orgs)}); process.exit(${exit})`], none: '^No accounts found' } } },
});

test('V1 用 console login 登入後，Aivenue 認得已登入', async () => {
  const r = registry();
  r.upsert(v1Spec('No accounts found'));
  assert.equal((await r.checkAuth('fake-oc')).signedIn, false);
  r.upsert(v1Spec('●  my-team (owner)'));
  const a = await r.checkAuth('fake-oc');
  assert.equal(a.signedIn, true);
  assert.match(a.detail, /Console: my-team/);
  assert.equal(r.list().find((p) => p.spec.id === 'fake-oc').loginLegacy, true);
  // 指令失敗（例如離線）不能當成已登入
  r.upsert(v1Spec('Error: network unreachable', 1));
  assert.equal((await r.checkAuth('fake-oc')).signedIn, false);
});

// 預檢用的登入狀態：剛啟動時檢查還在跑，要等它的結果，不能把「檢查中」當成沒登入。
test('settledAuth：等還在跑的登入檢查；沒檢查過就檢查一次；等太久仍回「檢查中」，不重複執行', async () => {
  const runs = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-auth-')), 'runs.txt');
  const slow = (ms) => ({ id: 'fake-oc', name: 'Fake', command: node, run: { common: [], prompt: 'stdin' }, output: 'text', status: { args: ['-e', `require('fs').appendFileSync(${JSON.stringify(runs)}, 'x'); setTimeout(() => console.log('Signed in'), ${ms})`] } });
  const count = () => (fs.existsSync(runs) ? fs.readFileSync(runs, 'utf8').length : 0);
  const r = registry();
  r.upsert(slow(600));
  // Never checked: one check runs and its result comes back.
  assert.equal(r.list().find((p) => p.spec.id === 'fake-oc').auth.state, 'unknown');
  assert.equal((await r.settledAuth('fake-oc', 10000)).state, 'logged_in');
  assert.equal(count(), 1);
  // A check still running (as right after Aivenue starts): waited for, not run again.
  const running = r.checkAuth('fake-oc');
  assert.equal(r.list().find((p) => p.spec.id === 'fake-oc').auth.state, 'checking');
  assert.equal((await r.settledAuth('fake-oc', 10000)).state, 'logged_in');
  await running;
  assert.equal(count(), 2);
  // Already checked: no new check.
  assert.equal((await r.settledAuth('fake-oc', 10000)).state, 'logged_in');
  assert.equal(count(), 2);
  // A check longer than the wait: still "checking" (the caller says so), and it goes on to its result.
  r.upsert(slow(3000));
  const long = r.checkAuth('fake-oc');
  const t0 = Date.now();
  assert.equal((await r.settledAuth('fake-oc', 300)).state, 'checking');
  assert.ok(Date.now() - t0 < 2500, `waited ${Date.now() - t0} ms`);
  assert.equal((await long).state, 'logged_in');
});

// Codex 的 Windows 沙箱是為這台電腦設定的（主帳號的 config.toml）。額外加入的帳號有自己的設定資料夾，
// 沒有這項設定時，沙箱裡的指令全部被擋（"blocked by policy"）：要沿用主帳號的。
test('TOML 設定：[表格] 底下、點號寫法、單引號、註解都讀得到；其他表格、陣列表格不算', () => {
  const text = ['model = "gpt-6-luna"', 'windows.other = "x"', '', '[windows]', 'sandbox = "elevated" # set up once', '', '[[profiles]]', 'sandbox = "nope"', '[mcp_servers.a]', 'sandbox = "nope"'].join('\n');
  assert.equal(tomlSetting(text, 'windows.sandbox'), 'elevated');
  assert.equal(tomlSetting(text, 'windows.other'), 'x');
  assert.equal(tomlSetting(text, 'model'), 'gpt-6-luna');
  assert.equal(tomlSetting(text, 'sandbox'), undefined);
  assert.equal(tomlSetting("windows . sandbox = 'unelevated'\r\n", 'windows.sandbox'), 'unelevated');
  assert.equal(tomlSetting('[ windows ]\r\nsandbox="mxc"\r\n', 'windows.sandbox'), 'mxc');
  assert.equal(tomlSetting('[windows]\n# sandbox = "elevated"\n', 'windows.sandbox'), undefined);
  assert.equal(tomlSetting('', 'windows.sandbox'), undefined);
  // An inline table on one line.
  assert.equal(tomlSetting('windows = { sandbox = "elevated", other = \'x\' } # inline\n', 'windows.sandbox'), 'elevated');
  assert.equal(tomlSetting("windows = { other = 'x, y', sandbox = 'unelevated' }\r\n", 'windows.sandbox'), 'unelevated');
  assert.equal(tomlSetting('[a]\nwindows = { sandbox = "x" }\n', 'a.windows.sandbox'), 'x');
  assert.equal(tomlSetting('[profiles]\nwindows = { sandbox = "nope" }\n', 'windows.sandbox'), undefined);
  assert.equal(tomlSetting('windows = { other = "x" }\n', 'windows.sandbox'), undefined);
});

test('額外的 Codex 帳號沿用主帳號的 Windows 沙箱設定；帳號自己有設定時用自己的；主帳號不多加參數', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-accounts-'));
  const main = path.join(dir, 'main-codex');
  fs.mkdirSync(main);
  fs.writeFileSync(path.join(dir, 'providers.json'), JSON.stringify({ providers: [], hidden: [], settings: {}, accounts: [{ providerId: 'codex', slug: 'work', name: 'work' }] }));
  const secrets = { get: async () => undefined, set: async () => undefined, delete: async () => undefined, has: () => false, list: () => [], keys: async () => [] };
  const before = process.env.CODEX_HOME;
  process.env.CODEX_HOME = main;
  try {
    const r = new ProviderRegistry(dir, secrets, () => undefined);
    const own = path.join(dir, 'accounts', 'codex', 'work');
    assert.equal(r.get('codex~work').accountHome, own);
    // The main account has no sandbox setting: nothing to take over.
    assert.deepEqual((await r.runAuth('codex~work')).args, []);
    fs.writeFileSync(path.join(main, 'config.toml'), 'model = "gpt-6-luna"\n\n[windows]\nsandbox = "elevated"\n');
    assert.deepEqual((await r.runAuth('codex~work')).args, [['-c', 'windows.sandbox="elevated"']]);
    assert.deepEqual((await r.runAuth('codex')).args, []);
    // The account's own choice stays.
    fs.mkdirSync(own, { recursive: true });
    fs.writeFileSync(path.join(own, 'config.toml'), '[windows]\nsandbox = "unelevated"\n');
    assert.deepEqual((await r.runAuth('codex~work')).args, []);
    fs.writeFileSync(path.join(own, 'config.toml'), 'windows = { sandbox = "unelevated" }\n');
    assert.deepEqual((await r.runAuth('codex~work')).args, []);
    // A value that is not a plain name is not put on the command line.
    fs.rmSync(path.join(own, 'config.toml'));
    fs.writeFileSync(path.join(main, 'config.toml'), '[windows]\nsandbox = "elevated\\" -c x=\\"y"\n');
    assert.deepEqual((await r.runAuth('codex~work')).args, []);
  } finally {
    if (before === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = before;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('額外的 Codex 帳號第一次用 elevated 沙箱前會先提醒（Windows 會跳管理員權限視窗）；設定好之後、或不是 elevated 時不提醒', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-accounts-'));
  const main = path.join(dir, 'main-codex');
  fs.mkdirSync(main);
  fs.writeFileSync(path.join(dir, 'providers.json'), JSON.stringify({ providers: [], hidden: [], settings: {}, accounts: [{ providerId: 'codex', slug: 'work', name: 'work' }] }));
  const secrets = { get: async () => undefined, set: async () => undefined, delete: async () => undefined, has: () => false, list: () => [], keys: async () => [] };
  const before = process.env.CODEX_HOME;
  process.env.CODEX_HOME = main;
  // Windows only (the setting is the Windows sandbox).
  const onWindows = process.platform === 'win32';
  try {
    const r = new ProviderRegistry(dir, secrets, () => undefined);
    const own = path.join(dir, 'accounts', 'codex', 'work');
    fs.mkdirSync(own, { recursive: true });
    const notices = async (id = 'codex~work') => (await r.runAuth(id)).notices ?? [];
    fs.writeFileSync(path.join(main, 'config.toml'), '[windows]\nsandbox = "elevated"\n');
    const told = await notices();
    assert.equal(told.length, onWindows ? 1 : 0, JSON.stringify(told));
    if (onWindows) assert.match(told[0], /^Codex（work）：.*(管理員權限|administrator rights)/);
    // The main account itself: nothing.
    assert.deepEqual(await notices('codex'), []);
    // Set up (Codex keeps it in the account's folder): no more notice.
    fs.mkdirSync(path.join(own, '.sandbox-secrets'));
    assert.deepEqual(await notices(), []);
    fs.rmSync(path.join(own, '.sandbox-secrets'), { recursive: true });
    // The account chose elevated itself: told as well; another sandbox: not.
    fs.writeFileSync(path.join(main, 'config.toml'), '');
    fs.writeFileSync(path.join(own, 'config.toml'), 'windows = { sandbox = "elevated" }\n');
    assert.equal((await notices()).length, onWindows ? 1 : 0);
    fs.writeFileSync(path.join(own, 'config.toml'), '[windows]\nsandbox = "unelevated"\n');
    fs.writeFileSync(path.join(main, 'config.toml'), '[windows]\nsandbox = "elevated"\n');
    assert.deepEqual(await notices(), []);
  } finally {
    if (before === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = before;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('自訂供應商不能用已停用的內建 id（例如 gemini）：存檔前就說明，不會存了卻找不到、讓背景服務當掉', async () => {
  const r = registry();
  const gemini = PROVIDER_TEMPLATES.find((t) => t.id === 'gemini-like').spec;
  assert.throws(() => r.upsert({ ...gemini, id: 'gemini', name: 'Gemini CLI', command: 'gemini' }), /已停用的內建供應商.*my-gemini/);
  // Another id is saved and found.
  r.upsert({ ...gemini, id: 'my-gemini', name: 'Gemini CLI', command: 'gemini' });
  assert.ok(r.get('my-gemini'));
  // The check a save starts in the background fails as a rejection the caller can catch, not a throw that ends it.
  await assert.rejects(r.checkAuth('gemini'));
});

test('Gemini 範本在沒信任過的資料夾也能無頭執行（用環境變數，舊版或分支不認得也不會失敗）', () => {
  const gemini = PROVIDER_TEMPLATES.find((t) => t.id === 'gemini-like').spec;
  assert.equal(gemini.run.env?.GEMINI_CLI_TRUST_WORKSPACE, 'true');
  assert.ok(!JSON.stringify(gemini.run.common).includes('--skip-trust'));
});

test('只用 Aivenue 分享的 MCP 與 Skill：預設關閉，每個帳號各自開關；開啟後才帶參數，/compact 那一輪保留 CLI 自己的指令；以前存下的修改過的定義也有，沒有這種參數的供應商不受影響', async () => {
  const r = registry();
  const args = async (id, command) => (await r.runAuth(id, command)).args.flat();
  const on = (id) => r.list().find((p) => p.spec.id === id).sharedOnly;
  assert.deepEqual([await args('claude'), on('claude')], [[], undefined]);
  r.setSharedOnly('claude', true);
  assert.deepEqual([await args('claude'), on('claude')], [['?--strict-mcp-config', '?--disable-slash-commands'], true]);
  assert.deepEqual(await args('claude', true), ['?--strict-mcp-config'], '/compact is one of the commands the other flag turns off');
  // Codex: as settings, which a version that does not know them passes over (--disable would keep it from starting).
  r.setSharedOnly('codex', true);
  assert.deepEqual(await args('codex'), ['-c', 'features.plugins=false', '-c', 'features.apps=false']);
  // API mode, and another setting of the same provider: the switch stays.
  r.secrets = { ...r.secrets, get: async () => 'sk-entered' };
  await r.file.change((s) => void (s.settings.claude.authMode = 'api'));
  r.setDefaults('claude', 'opus');
  assert.deepEqual(await args('claude'), ['?--strict-mcp-config', '?--disable-slash-commands']);
  r.setSharedOnly('claude', false);
  assert.deepEqual([await args('claude'), on('claude')], [[], undefined]);
  // A definition saved before the switch existed gets it, a custom one that runs the same tool too; one that says it itself keeps its own.
  const { sharedOnly, ...run } = r.get('claude').run;
  r.upsert({ ...r.get('claude'), run });
  assert.deepEqual(r.get('claude').run.sharedOnly, sharedOnly);
  r.upsert({ ...spec(undefined), id: 'my-codex', command: 'codex' });
  assert.deepEqual(r.get('my-codex').run.sharedOnly, r.get('codex').run.sharedOnly);
  r.upsert({ ...r.get('claude'), run: { ...run, sharedOnly: { args: [['--own']] } } });
  r.setSharedOnly('claude', true);
  assert.deepEqual(await args('claude'), ['--own']);
  // No such args: no switch on the page, and nothing is passed.
  assert.equal(r.get('opencode').run.sharedOnly, undefined);
  r.setSharedOnly('opencode', true);
  assert.deepEqual(await args('opencode'), []);
  // Each account by itself (node stands in for the tool).
  r.upsert({ ...spec(undefined), id: 'tool', accounts: { env: 'TOOL_HOME', home: '~/.tool-of-the-test' }, run: { common: [], prompt: 'stdin', sharedOnly: { args: [['--only-shared']] } } });
  const work = r.addAccount('tool', 'work');
  r.setSharedOnly(work, true);
  assert.deepEqual([await args('tool'), await args(work)], [[], ['--only-shared']]);
});

test('訂閱方式：Aivenue 環境裡的 ANTHROPIC_API_KEY 不會傳給 Claude Code（否則改用金鑰計費，用量上限也不會觸發）；API 方式照常帶金鑰', async () => {
  const before = { key: process.env.ANTHROPIC_API_KEY, url: process.env.ANTHROPIC_BASE_URL };
  process.env.ANTHROPIC_API_KEY = 'sk-ant-from-the-shell';
  process.env.ANTHROPIC_BASE_URL = 'https://example.invalid';
  try {
    const r = registry();
    const sub = await r.runAuth('claude');
    assert.deepEqual(sub.unset.sort(), ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL']);
    assert.match(sub.notices.join('\n'), /已忽略環境變數 ANTHROPIC_API_KEY/);
    const env = cliEnv(process.cwd(), sub.env, sub.unset);
    assert.ok(!Object.keys(env).some((k) => /^anthropic_(api_key|base_url)$/i.test(k)), 'the CLI does not see the key');
    // API mode with a key entered in Aivenue: that key goes in, nothing is taken out.
    const keyed = registry();
    keyed.checkAuth = async () => undefined; // (it would run the claude this computer may have)
    keyed.secrets = { ...keyed.secrets, get: async () => 'sk-ant-entered-in-aivenue' };
    keyed.setAuthMode('claude', 'api');
    const api = await keyed.runAuth('claude');
    assert.equal(api.env.ANTHROPIC_API_KEY, 'sk-ant-entered-in-aivenue');
    assert.ok(!api.unset?.length);
  } finally {
    for (const [k, v] of [['ANTHROPIC_API_KEY', before.key], ['ANTHROPIC_BASE_URL', before.url]]) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
});
