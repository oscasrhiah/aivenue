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
      export { flowEntries } from './packages/ui/src/components/FlowMenu';
      export { WorktreeCard } from './packages/ui/src/components/Safety';
      export { applyReview, applyStandard, pickFlow } from './packages/core/src/flowMode';
      export { blockers } from './packages/ui/src/components/Progress';
      export { msgTime } from './packages/ui/src/util';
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
const { applyReview, applyStandard, blockers, Composer, Decision, flowEntries, msgTime, pickFlow, Question, U, WorktreeCard } = mod.exports;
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

test('等額度重置的卡片：灰色、寫何時自己繼續，沒有一定要按的按鈕，也沒有意見欄；其他選項都在，工作流的狀態照執行中，輸入框可以送訊息', () => {
  const options = [{ id: 'retry', label: '現在就試一次' }, { id: 'switch:codex', label: '改用 Codex' }, { id: 'raise', label: '調整上限', input: { min: 1, max: 100 } }, { id: 'abort', label: '停止工作流' }];
  const card = (over) => draw(Decision, { run: run('r2', 'r1'), d: { id: 'a1', stage: 'run', message: 'Claude Code · 實作 在等額度重置，23:20 之後自己繼續。', options, allowText: false, ...over } });
  const waits = card({ auto: { at: 1, optionId: 'retry' } });
  assert.match(waits, /class="decision auto"[\s\S]*lucide-timer-reset[\s\S]*23:20 之後自己繼續/);
  assert.match(waits, /現在就試一次[\s\S]*改用 codex[\s\S]*調整上限[\s\S]*停止工作流/);
  assert.doesNotMatch(waits, /primary|textarea/);
  assert.match(card({}), /class="decision"[\s\S]*class="btn primary"[^>]*>現在就試一次/, 'an ordinary question');
});

test('額度重置的時間由畫面自己寫：問題、「等到…」的按鈕、等待的卡片和進度，都照你的時區；放到隔天再看就加上日期', () => {
  const now = Date.now();
  // Last night's reset, looked at the next morning; and one in a hub whose clock is another zone's (its own text says 15:20).
  const at = new Date(now - 86400000).setHours(23, 20, 0, 0);
  const word = msgTime(at);
  assert.match(word, /\d+\/\d+ 23:20$/, 'with its date');
  const options = [{ id: 'retry', label: '重新查詢額度後繼續' }, { id: 'wait', label: '等到 15:20 重置後繼續', timed: `等到 {${at}} 重置後繼續` }];
  const d = { id: 'q', stage: 'run', message: 'Claude Code 的 5 小時額度已用 85%，15:20 重置。', timed: `Claude Code 的 5 小時額度已用 85%，{${at}} 重置。`, options, allowText: true };
  const asks = draw(Decision, { run: run('r2', 'r1'), d });
  assert.ok(asks.includes(`已用 85%，${word} 重置。`) && asks.includes(`等到 ${word} 重置後繼續`), asks);
  assert.doesNotMatch(asks, /15:20|\{\d/);
  const waits = draw(Decision, { run: run('r2', 'r1'), d: { ...d, message: '15:20 之後自己繼續。', timed: `{${at}} 之後自己繼續。`, auto: { at, optionId: 'retry' }, allowText: false } });
  assert.ok(waits.includes(`${word} 之後自己繼續。`), waits);
  assert.ok(blockers({ status: 'waiting_human', agents: {}, pending: d }, [], (zh) => zh)[0].text.includes(`${word} 重置。`));
  // From a hub before this, and with the words of a CLI that look alike.
  assert.match(draw(Decision, { run: run('r2', 'r1'), d: { ...d, timed: undefined, message: 'error {429}, 15:20 重置' } }), /error \{429\}, 15:20 重置/);
});

test('套用過的隔離副本，檔案全部還原後寫「已套用，之後清單裡的檔案都還原了」；有一個還沒還原、拿不回原樣，或取消還原後，照原本的說明', () => {
  const note = '已套用到你的專案（尚未 commit，可在 git 中檢視差異）';
  const card = (outputs, state = 'applied') => draw(WorktreeCard, { run: { ...run('r1'), status: 'completed', worktree: { state, note }, outputs } });
  const row = (restore) => ({ path: 'a.js', abs: 'C:/p/a.js', status: 'modified', size: 1, restore });
  const back = card([row('done'), row('done')]);
  assert.match(back, /已套用，之後清單裡的檔案都還原了/);
  assert.doesNotMatch(back, /尚未 commit/);
  for (const outputs of [[row('done'), row('can')], [row('done'), row(undefined)], [], undefined]) assert.match(card(outputs), /尚未 commit/, JSON.stringify(outputs));
  assert.match(card([row('done')], 'kept'), /尚未 commit/, 'only what was applied');
});

test('流程選單：標出目前用的；換過流程後第一項才叫「原本的設定」，寫的是換回去誰在裡面工作；會改到權限或隔離模式的寫出來；用著的組合刪掉了，「原本的設定」還在；執行中說明獨立審查從下一則訊息起', () => {
  const providers = [{ spec: { id: 'claude', name: 'Claude Code' } }, { spec: { id: 'codex', name: 'Codex' } }];
  const own = { ...setup, permission: 'auto', verify: { enabled: true, by: 'planner' } };
  const solo = { id: 'p1', name: '自己來', config: { ...own, plan: { ...stage, enabled: false }, implement: { ...stage, author: { provider: 'codex' }, reviewer: null }, verify: undefined, permission: 'ask' } };
  const list = (draft, before, running) => flowEntries((z) => z, draft, before, [solo], providers, running).map((e) => `${e.on ? '*' : ''}${e.label}｜${e.hint}`);
  const mine = '4 個角色。計畫：Claude Code，審查 Codex；實作：Claude Code，審查 Codex；目標驗收：Claude Code';
  const first = list(own);
  assert.equal(first[0], `*自訂｜${mine}`);
  assert.match(first[1], /^標準｜2 個角色。沒有計畫階段[\s\S]*最多 2 輪；不做目標驗收、不開子 agent$/);
  assert.match(first[2], /^獨立審查｜1 個角色。只審查、不實作/);
  assert.equal(first[3], '自己來｜1 個角色。實作：Codex；權限改成「手動核准」');
  // An older setup still remembered says nothing while the user's own one is in use.
  assert.equal(list(own, solo.config)[0], `*自訂｜${mine}`);
  assert.deepEqual(list(applyStandard(own), own).slice(0, 2).map((x) => x.split('｜')[0]), ['原本的設定', '*標準']);
  assert.equal(list(applyStandard(own), own)[0], `原本的設定｜${mine}`);
  // In that flow, but nothing is remembered (settings of an earlier version): "Custom", of what it would be.
  assert.equal(list(applyStandard(own))[0], '自訂｜2 個角色。實作：Claude Code，審查 Codex');
  // While it builds, a review waits for the next message; while it reviews, it is what is going on.
  assert.match(list(own, own, 'build')[2], /^獨立審查｜1 個角色。下一則訊息起只審查/);
  assert.match(list(applyReview(own), own, 'review')[2], /^\*獨立審查｜1 個角色。只審查、不實作/);
  // On a preset: it is the one in use, and going back changes the permission too.
  const picked = list(pickFlow(own, solo), own);
  assert.deepEqual([picked[0], picked[3]], [`原本的設定｜${mine}；權限改成「全自動」`, '*自己來｜1 個角色。實作：Codex']);
  assert.match(list({ ...own, assignment: { mode: 'auto' } })[0], /4 個角色，自動指派。目標驗收$/);
  // Deleted while it is in use: the way back is still there, and nothing is marked as the user's own.
  const gone = flowEntries((z) => z, pickFlow(own, solo), own, [], providers);
  assert.deepEqual([gone[0].label, gone.some((e) => e.on)], ['原本的設定', false]);
  // The isolation too, both ways; not while it runs, where it stays as it started.
  const apart = { ...own, isolation: 'worktree' };
  assert.equal(list(apart)[3], '自己來｜1 個角色。實作：Codex；權限改成「手動核准」；不用隔離模式');
  assert.equal(list(pickFlow(apart, solo), apart)[0], `原本的設定｜${mine}；權限改成「全自動」；改用隔離模式`);
  assert.doesNotMatch(list(apart, undefined, 'build')[3], /隔離/);
});

test('輸入框的流程按鈕開啟選單，按鈕上的字照舊：標準時不寫「標準模式」，提示裡才有；沒有可以換的地方時照舊開設定視窗', () => {
  const button = (flow) => /<button[^>]*wf-btn[\s\S]*?<\/button>/.exec(draw(Composer, { draftKey: 'x', draft: applyStandard(setup), providers: [], disabled: false, placeholder: '', onSend: async () => true, onOpenRoles: () => undefined, busy: false, canPickFiles: false, roleProviders: [], flow }))[0];
  const menu = button({ onChange: () => undefined });
  assert.match(menu, /aria-haspopup="menu" aria-expanded="false"/);
  assert.match(menu, /title="[^"]*標準模式/);
  assert.doesNotMatch(menu.replace(/<button[^>]*>/, ''), /標準/);
  assert.match(button(undefined), /aria-haspopup="dialog"/);
});
