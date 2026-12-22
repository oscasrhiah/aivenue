import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { test } from './lib/test-shard.mjs';

// The conversation exported as a page a person reads, then printed to a PDF by a headless browser.
const b = await build({ stdin: { contents: `export { runReportHtml, exportRunPdf } from './packages/core/src/runReport'; export { findBrowser } from './packages/core/src/screenshot';`, resolveDir: process.cwd() }, bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
const mod = { exports: {} };
new Function('require', 'module', 'exports', b.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
const { runReportHtml, exportRunPdf, findBrowser } = mod.exports;

const run = {
  id: 'r1',
  status: 'completed',
  createdAt: Date.now() - 60000,
  endedAt: Date.now(),
  config: { title: '加標籤 <b>', goal: '幫筆記加上標籤', cwd: 'C:\proj' },
  agents: {
    a1: { id: 'a1', role: 'executor', provider: 'opencode', model: 'opencode/big-pickle', status: 'completed', depth: 0, task: '', startedAt: Date.now() - 50000, endedAt: Date.now() - 1000, idle: { ms: 40000 }, finalText: '完成了，金鑰 sk-abcdefghijklmnopqrstuv 不要外流' },
  },
};
const events = { a1: [
  { seq: 1, ts: 1, kind: 'thinking', text: 'SECRET THOUGHT' },
  { seq: 2, ts: 2, kind: 'message', text: '我先讀 store.js' },
  { seq: 3, ts: 3, kind: 'tool', tool: { id: 't', name: 'read', category: 'read', title: 'Read src/store.js', output: 'x'.repeat(5000), status: 'ok' } },
  // A key with no fixed prefix, only its field name gives it away (JSON quotes, which HTML would turn into &quot;).
  { seq: 5, ts: 5, kind: 'tool', tool: { id: 'c', name: 'read', category: 'read', title: 'Read config.json', output: '{"password": "hunter2secretvalue", "api_key": "zz9988776655qq", "name": "notes"}', status: 'ok' } },
  { seq: 4, ts: 4, kind: 'error', text: 'boom' },
] };

test('匯出頁：你的訊息、agent 的角色與模型、說的話、工具（輸出截短）、錯誤、結果；不含思考；HTML 會跳脫', () => {
  const { html: h, masked } = runReportHtml(run, (id) => events[id] ?? []);
  assert.match(h, /幫筆記加上標籤/);
  assert.match(h, /實作|Implementer/);
  assert.match(h, /opencode\/big-pickle/);
  assert.match(h, / · completed · 9s</, 'without the time it waited for a quota reset');
  assert.match(h, /我先讀 store\.js/);
  assert.match(h, /Read src\/store\.js/);
  assert.match(h, /boom/);
  assert.ok(!h.includes('SECRET THOUGHT'));
  assert.ok(!h.includes('x'.repeat(2000)));
  assert.ok(h.includes('加標籤 &lt;b&gt;'));
  // Masked before escaping: the field-name rules still match; the rest of the line stays readable.
  assert.ok(!h.includes('hunter2secretvalue') && !h.includes('zz9988776655qq'), h);
  assert.ok(!h.includes('sk-abcdefghijklmnopqrstuv'));
  assert.match(h, /notes/);
  assert.ok(masked >= 3);
});

test('匯出頁：agent 收到的訊息全文放在它讀到的地方（金鑰遮罩），沒讀到的會註明；代為回答的回合列出完整問題', () => {
  const long = `${'背景說明。'.repeat(200)}真正的問題在這裡`;
  const { html: h } = runReportHtml(
    {
      ...run,
      agents: {
        a1: run.agents.a1,
        s1: { id: 's1', role: 'subagent', provider: 'codex', status: 'completed', depth: 1, task: '寫 API', startedAt: 2, endedAt: 9, finalText: '好了' },
        q1: { id: 'q1', role: 'advisor', answersAs: 'planner', provider: 'codex', status: 'completed', depth: 1, task: long.slice(0, 400), brief: long, startedAt: 3, endedAt: 9, finalText: '3001' },
      },
      messages: [
        { id: 'm1', from: 'a1', to: 's1', kind: 'task', text: `${'x'.repeat(700)} 只改 API，不要動 UI，金鑰 sk-abcdefghijklmnopqrstuv`, ts: 2, readAt: 3 },
        { id: 'm2', from: 'a1', to: 's1', kind: 'note', text: '太晚了', ts: 9 },
        { id: 'm3', from: 'a1', to: 'q1', kind: 'question', text: long, ts: 3, readAt: 3 },
      ],
    },
    (id) => (id === 's1' ? [{ seq: 1, ts: 2, kind: 'message', text: '先看路由' }, { seq: 2, ts: 4, kind: 'message', text: '改完了' }] : []),
  );
  assert.ok(!h.includes('sk-abcdefghijklmnopqrstuv'));
  const at = ['先看路由', '只改 API，不要動 UI', '改完了', '太晚了'].map((s) => h.indexOf(s));
  assert.ok(at[0] > 0 && at.every((x, i) => !i || x > at[i - 1]), at.join());
  assert.equal(h.match(/沒有讀到|never read/g).length, 1);
  assert.equal(h.split('真正的問題在這裡').length, 2);
});

test('匯出成 PDF：用無頭瀏覽器印出，金鑰遮罩，暫存的 HTML 會刪掉', { skip: !findBrowser() && 'no Chromium-based browser' }, async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-pdf-'));
  const r = await exportRunPdf(data, run, (id) => events[id] ?? []);
  assert.ok(r.path.endsWith('.pdf'));
  assert.equal(fs.readFileSync(r.path).subarray(0, 5).toString(), '%PDF-');
  assert.ok(r.bytes > 1000);
  assert.ok(r.masked >= 3);
  // The PDF's own text: no secret, the readable parts still there.
  const pdf = await createRequire(import.meta.url)('pdf-parse/lib/pdf-parse.js')(fs.readFileSync(r.path));
  const words = pdf.text.replace(/\s+/g, '');
  assert.ok(!words.includes('hunter2secretvalue') && !words.includes('zz9988776655qq') && !words.includes('abcdefghijklmnopqrstuv'), pdf.text);
  assert.ok(words.includes('[masked]') || words.includes('[apikey]'), pdf.text);
  assert.ok(words.includes('我先讀store.js'), pdf.text);
  assert.deepEqual(fs.readdirSync(path.join(data, 'exports')).filter((f) => f.endsWith('.html')), []);
});
