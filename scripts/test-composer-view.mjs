// The message box and what stands around it (packages/ui/src/pages/Chat.tsx), drawn without a browser: what was written
// and not sent (unsent.ts) shows again when its page is drawn anew.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { test } from './lib/test-shard.mjs';

const require = createRequire(import.meta.url);
const out = await build({
  stdin: {
    contents: `export { Composer, Decision, Question } from './packages/ui/src/pages/Chat';
      export * as U from './packages/ui/src/unsent';`,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
  logLevel: 'silent',
  jsx: 'automatic',
  external: ['react', 'react-dom', 'react/jsx-runtime', 'lucide-react'],
  loader: { '.svg': 'text', '.png': 'text' },
});
// The page's connection, used only when something is pressed.
globalThis.window = { __AIVENUE__: { wsUrl: 'ws://127.0.0.1:1/ws' }, addEventListener: () => undefined };
globalThis.WebSocket = class {};
const mod = { exports: {} };
new Function('require', 'module', 'exports', out.outputFiles[0].text)(require, mod, mod.exports);
const { Composer, Decision, Question, U } = mod.exports;
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const draw = (component, props) => renderToStaticMarkup(React.createElement(component, props));

const stage = { enabled: true, author: { provider: 'claude' }, reviewer: { provider: 'codex' }, maxRounds: 3, humanGate: false };
const setup = { cwd: 'C:/p', plan: stage, implement: stage, subagents: { enabled: false, allowed: [], maxDepth: 1, maxConcurrent: 1 } };
const run = (id, threadId) => ({ id, config: { ...setup, threadId } });

test('回到對話時，輸入框的文字與附件照原樣畫出來：依對話，同一段對話的每一則訊息都是同一份；別段對話和新對話是各自的；檢查途中回來，送出鈕是關的', () => {
  const box = (draftKey, busy = false) => draw(Composer, { draftKey, draft: setup, providers: [], disabled: false, placeholder: '', onSend: async () => true, onOpenRoles: () => undefined, busy, canPickFiles: false, roleProviders: [] });
  assert.doesNotMatch(box('t1'), /第二則訊息|shot\.png/);
  U.keepUnsent('t1', () => ({ text: '第二則訊息', files: [{ key: 'a', name: 'shot.png', size: 2048, status: 'ready', preview: 'blob:x' }] }));
  assert.match(box('t1'), /<img src="blob:x"[\s\S]*shot\.png[\s\S]*第二則訊息<\/textarea>/);
  assert.doesNotMatch(box('t1'), /class="send" disabled/);
  assert.match(box('t1', true), /class="send" disabled/);
  assert.doesNotMatch(box('t2') + box(U.NEW_CHAT), /第二則訊息|shot\.png/);
});

test('回到問題或決定時，選的答案、寫的文字與輸入到一半的數字都在；只有自己寫的那一題，不用先選', () => {
  const answers = [{ id: 'answer:0', label: '要' }, { id: 'answer:1', label: '不要' }, { id: 'answer', label: '其他' }, { id: 'abort', label: '停止工作流' }];
  const ask = (id, r = run('r2', 'r1'), options = answers) => draw(Question, { run: r, d: { id, stage: 'implement', message: '？', options, allowText: true, question: true } });
  const chosen = (html) => [...html.matchAll(/<input type="radio"[^>]*>/g)].map((m) => (/checked/.test(m[0]) ? 1 : 0)).join('');
  assert.equal(chosen(ask('q1')), '000');
  U.keepAnswer('r1', 'q1', { picked: 'answer:1', text: '先不要' });
  assert.equal(chosen(ask('q1')), '010');
  assert.match(ask('q1'), /先不要<\/textarea>/);
  assert.equal(chosen(ask('q2')) + chosen(ask('q1', run('r3'))), '000000', 'another question, another conversation');
  assert.match(ask('q3', run('r2', 'r1'), [answers[2], answers[3]]), /placeholder="寫下你的回答，必填"/);

  const cap = { id: 'raise', label: '調整上限', input: { min: 1, max: 100, value: 95, suffix: '%' } };
  const decide = (id) => draw(Decision, { run: run('r2', 'r1'), d: { id, stage: 'run', message: '？', options: [cap, answers[3]], allowText: true } });
  assert.doesNotMatch(decide('d1'), /choice-num/);
  U.keepAnswer('r1', 'd1', { picked: 'raise', num: '90', text: '這週先這樣' });
  assert.match(decide('d1'), /這週先這樣<\/textarea>[\s\S]*class="choice-num"[^>]*value="90"/);
  assert.doesNotMatch(decide('d1'), /autofocus/i, 'coming back does not take the focus');
});
