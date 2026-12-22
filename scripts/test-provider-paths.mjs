import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { test } from './lib/test-shard.mjs';
import { build } from 'esbuild';

// Where Aivenue looks for a provider's CLI before PATH (ProviderSpec.commandPaths): the real built-in specs and the real
// lookup (proc.ts specCommand), with the home folder pointed at a temporary one.
const bundled = await build({
  stdin: { contents: `export { BUILTIN_PROVIDERS } from './packages/core/src/providers/builtin'; export { searchedPlaces, specCommand } from './packages/core/src/proc';`, resolveDir: process.cwd() },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
  logLevel: 'silent',
});
const mod = { exports: {} };
new Function('require', 'module', 'exports', bundled.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
const { BUILTIN_PROVIDERS, searchedPlaces, specCommand } = mod.exports;

/** Runs `fn` with os.homedir() at a fresh temporary folder (USERPROFILE on Windows, HOME elsewhere). */
function withHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-home-'));
  const saved = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };
  process.env.USERPROFILE = home;
  process.env.HOME = home;
  try {
    return fn(home);
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    fs.rmSync(home, { recursive: true, force: true });
  }
}
const place = (home, rel) => {
  const file = path.join(home, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  return file;
};

const opencode = BUILTIN_PROVIDERS.find((p) => p.id === 'opencode');

test('OpenCode：找得到 OpenCode Desktop 現在的安裝位置（ai.opencode.desktop）', () => {
  withHome((home) => {
    const cli = place(home, 'AppData/Local/Programs/ai.opencode.desktop/resources/opencode-cli.exe');
    assert.equal(specCommand(opencode), cli);
  });
});

test('OpenCode：舊版 Desktop 的位置（@opencodedesktop）和官方安裝程式的位置照樣找得到；幾個 Desktop 位置都在時用新的', () => {
  withHome((home) => {
    const old = place(home, 'AppData/Local/Programs/@opencodedesktop/resources/opencode-cli.exe');
    assert.equal(specCommand(opencode), old);
    const cur = place(home, 'AppData/Local/Programs/ai.opencode.desktop/resources/opencode-cli.exe');
    assert.equal(specCommand(opencode), cur);
    // 2.6 moved it to the top of the install folder.
    const moved = place(home, 'AppData/Local/Programs/ai.opencode.desktop/opencode-cli.exe');
    assert.equal(specCommand(opencode), moved);
  });
  withHome((home) => {
    const official = place(home, '.opencode/bin/opencode');
    assert.equal(specCommand(opencode), official);
  });
  // Nothing installed in those folders: OpenCode Desktop's on Linux (from its .deb) where there is one, else the command on PATH.
  const deb = '/opt/OpenCode/resources/opencode-cli';
  withHome(() => assert.equal(specCommand(opencode), fs.existsSync(deb) ? deb : 'opencode'));
});

test('OpenCode：使用者指定的程式排在所有位置前面；它不在了，或變成資料夾，就照原本的順序找', () => {
  withHome((home) => {
    const usual = place(home, 'AppData/Local/Programs/ai.opencode.desktop/opencode-cli.exe');
    const mine = place(home, 'tools/opencode');
    assert.equal(specCommand({ ...opencode, program: mine }), mine);
    fs.rmSync(mine);
    assert.equal(specCommand({ ...opencode, program: mine }), usual);
    fs.mkdirSync(mine);
    assert.equal(specCommand({ ...opencode, program: mine }), usual);
  });
});

test('找過的位置：家目錄寫成完整路徑；別的系統的位置不列；命令寫成完整路徑時不提 PATH', () => {
  withHome((home) => {
    const { places, path: folders } = searchedPlaces(opencode);
    assert.ok(places.includes(path.join(home, '.opencode/bin/opencode')), places.join('\n'));
    assert.equal(places.some((p) => p.endsWith('.exe')), process.platform === 'win32');
    assert.equal(places.includes('/opt/OpenCode/resources/opencode-cli'), process.platform !== 'win32');
    assert.ok(!places.some((p) => p.startsWith('~')));
    assert.equal(new Set(folders).size, folders.length);
    const full = path.join(home, 'tool');
    assert.deepEqual(searchedPlaces({ command: full }), { places: [full], path: [] });
  });
});
