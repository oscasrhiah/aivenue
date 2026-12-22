// What the page says about records that could not be read: the note in an agent's activity log (components/Transcript.tsx)
// and a message whose whole record is damaged (components/Damaged.tsx).
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { test } from './lib/test-shard.mjs';

const require = createRequire(import.meta.url);
const out = await build({
  stdin: { contents: `export { Transcript, visible } from './packages/ui/src/components/Transcript'; export { DamagedRecord } from './packages/ui/src/components/Damaged';`, resolveDir: process.cwd(), loader: 'ts' },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
  logLevel: 'silent',
  jsx: 'automatic',
  external: ['react', 'react-dom', 'react/jsx-runtime', 'lucide-react'],
  loader: { '.svg': 'text', '.png': 'text' },
});
globalThis.window = { __AIVENUE__: { wsUrl: 'ws://127.0.0.1:1/ws' }, addEventListener: () => undefined };
globalThis.WebSocket = class {};
const mod = { exports: {} };
new Function('require', 'module', 'exports', out.outputFiles[0].text)(require, mod, mod.exports);
const { Transcript, visible, DamagedRecord } = mod.exports;
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const html = (type, props, ...children) => renderToStaticMarkup(React.createElement(type, props, ...children));

test('活動紀錄：「有幾行讀不出來」不用切到原始紀錄就看得到，停在紀錄斷掉的地方；一般的技術訊息照舊只在原始紀錄', () => {
  const events = [
    { seq: 0, ts: 21, kind: 'info', text: '這份紀錄有 2 行讀不出來，已略過' },
    { seq: 1, ts: 10, kind: 'message', text: 'first' },
    { seq: 2, ts: 20, kind: 'info', text: '$ claude --model x' },
    { seq: 5, ts: 50, kind: 'message', text: 'later' },
  ];
  const plain = html(Transcript, { events });
  assert.match(plain, /first[\s\S]*有 2 行讀不出來[\s\S]*later/);
  assert.doesNotMatch(plain, /claude --model/);
  assert.match(html(Transcript, { events, raw: true }), /claude --model/);
  // A record of which nothing else is left still has something to show.
  assert.equal(visible([events[0]], false).length, 1);
});

test('紀錄損壞的訊息：寫出是哪一則、檔案在哪個資料夾，有按鈕可以開啟', () => {
  const h = html(DamagedRecord, { w: { id: 'a', damaged: 'C:\\data\\runs\\a', createdAt: 1 } }, '這段對話的紀錄讀不出來。');
  assert.match(h, /這段對話的紀錄讀不出來。檔案沒有更動[\s\S]*C:\\data\\runs\\a[\s\S]*<button[^>]*>[\s\S]*開啟資料夾/);
});
