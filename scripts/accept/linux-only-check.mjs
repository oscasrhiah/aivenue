// Whether the tests that only Linux can run did run there. A skipped test counts as neither pass nor fail, so the totals
// alone would not show it.
//   node linux-only-check.mjs <npm-test.log (AIVENUE_TEST_VERBOSE=1), or the log of node --test>
// FAIL for every skipped test but those of Windows, and for each named one that is not there as passed; exits 1 then.
import * as fs from 'node:fs';

/** Reasons that are right on Linux. */
const FINE = [/^Windows only/, /^only Windows /, / only on Windows$/, /PowerShell/, /gno snapshot is not in this checkout/];
/** What the owner's computers without Linux could never run: each must be seen to have passed. */
const MUST = [
  ['who may read the files with keys', /^Linux：放金鑰的暫存資料夾與檔案/],
  ['a settings file keeps its permissions', /^Linux：你自己收緊過權限的設定檔/],
  ['stopping an agent ends all it started', /^停止 agent（Linux）/],
  ['stopping one background process', /^停止一個背景程序（Linux）/],
  ['closing Aivenue ends its CLIs', /^關閉 Aivenue（Linux）/],
];
/** Files in which every test runs on Linux, and what they need there. */
const WHOLE = [['test-page.mjs', 6, 'a Chromium browser: set AIVENUE_BROWSER to its path'], ['test-linux-install.mjs', 1, ''], ['test-linux-install-faults.mjs', 1, '']];

// Process by process ("=== scripts/test-page.mjs {…} (exit 0)" before each one's output): a failed one repeats its
// failures under a line of its own, and the runner repeats its whole output at the end.
const log = fs.readFileSync(process.argv[2], 'utf8').split(/^(?==== )/m).filter((p) => !p.startsWith('=== FAILED')).map((p) => p.split(/^✖ failing tests:$/m)[0]).join('');
const lines = [...log.matchAll(/^\s*([✔✖﹣]) (.+?) \([\d.]+ms\)(?: # (.*))?\s*$/gm)].map((m) => ({ mark: m[1], name: m[2], why: m[3] ?? '' }));
let fails = 0;
const say = (ok, what) => (ok || fails++, console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${what}`));
if (!lines.length) say(false, 'the log holds no test at all');
const skipped = lines.filter((l) => l.mark === '﹣');
for (const l of skipped.filter((x) => !FINE.some((f) => f.test(x.why)))) say(false, `skipped here: ${l.name} (${l.why || 'no reason given'})`);
console.log(`  ${skipped.length} skipped in all`);
for (const [what, name] of MUST) say(lines.some((l) => l.mark === '✔' && name.test(l.name)), `ran and passed: ${what}`);
for (const [file, least, needs] of WHOLE) {
  const parts = log.split(/^=== /m).filter((p) => p.replace(/\\/g, '/').startsWith(`scripts/${file} `));
  const passed = parts.reduce((n, p) => n + [...p.matchAll(/^✔ /gm)].length, 0);
  say(passed >= least, `${file}: ${passed} passed${passed >= least || !needs ? '' : `; it needs ${needs}`}`);
}
process.exit(fails ? 1 : 0);
