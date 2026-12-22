// An approval a sub-agent waits for (components/AgentTurn.tsx): its buttons show under its row in the card of the agent
// that started it, also while the row is folded, and only once. And one its agent no longer waits for (Safety.tsx), and
// the external actions that were not done (DeniedActions.tsx): what the user reads about them.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { test } from './lib/test-shard.mjs';

const require = createRequire(import.meta.url);
const out = await build({
  stdin: { contents: `export { AgentTurn } from './packages/ui/src/components/AgentTurn'; export { DeniedActions } from './packages/ui/src/components/DeniedActions'; export { blockers } from './packages/ui/src/components/Progress'; export { doingNow } from './packages/ui/src/timeline';`, resolveDir: process.cwd(), loader: 'ts' },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
  logLevel: 'silent',
  jsx: 'automatic',
  external: ['react', 'react-dom', 'react/jsx-runtime', 'lucide-react'],
  loader: { '.svg': 'text', '.png': 'text' },
});
// The page's connection, which these cards only call when a button is pressed.
globalThis.window = { __AIVENUE__: { wsUrl: 'ws://127.0.0.1:1/ws' }, addEventListener: () => undefined };
globalThis.WebSocket = class {};
const mod = { exports: {} };
new Function('require', 'module', 'exports', out.outputFiles[0].text)(require, mod, mod.exports);
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

const agent = (o) => ({ status: 'running', provider: 'opencode', stats: { events: 0, tools: 0, commands: 0, filesChanged: [] }, startedAt: 1, lastEventAt: Date.now(), depth: 0, task: '', ...o });
const run = (subs, approvals) => ({
  id: 'r',
  status: 'running',
  config: { goal: 'g', plan: {}, implement: {}, permission: 'ask' },
  stages: { implement: { status: 'running', rounds: [{ n: 1, authorAgentId: 'main' }] } },
  agents: Object.fromEntries([agent({ id: 'main', role: 'executor', stage: 'implement', round: 1 }), ...subs].map((a) => [a.id, a])),
  steps: [],
  log: [],
  approvals,
});
const html = (r) => renderToStaticMarkup(React.createElement(mod.exports.AgentTurn, { run: r, agent: r.agents.main, providers: [] }));
const sub = (id, o) => agent({ id, role: 'subagent', parentId: 'main', depth: 1, title: `Task ${id}`, task: `Task ${id}`, ...o });

test('子 agent 等你核准：它那一列沒有展開也看得到要做什麼和按鈕，那一列寫「等你核准」；展開時只出現一次；它派出的子 agent 也一樣', () => {
  // More than three at work: every row starts folded.
  const many = ['a', 'b', 'c', 'd'].map((id) => sub(id));
  let h = html(run([...many, agent({ id: 'deep', role: 'subagent', parentId: 'c', depth: 2, title: 'Deep', task: 'Deep' })], [
    { id: 'x', agentId: 'b', provider: 'opencode', tool: 'Bash', summary: 'npm install left-pad', ts: 1 },
    { id: 'y', agentId: 'deep', provider: 'opencode', tool: 'Bash', summary: 'git push', ts: 1 },
  ]));
  assert.match(h, /Task b<[\s\S]*?等你核准[\s\S]*?npm install left-pad[\s\S]*?允許[\s\S]*?拒絕[\s\S]*?Task c<[\s\S]*?git push[\s\S]*?Task d</);
  h = html(run([sub('a')], [{ id: 'x', agentId: 'a', provider: 'opencode', tool: 'Bash', summary: 'npm install left-pad', ts: 1 }]));
  assert.equal(h.split('npm install left-pad').length, 2);
});

const card = (o) => ({ id: 'x', agentId: 'main', provider: 'opencode', tool: '對外動作', summary: '推送：origin main', ts: 1, ...o });
const zh = (z) => z;

test('agent 已經沒有在等的核准卡：寫明允許之後會怎樣，agent 照實寫執行中，不寫等你核准或卡在這裡；agent 結束後卡片不留在它那裡（移到對話最後）', () => {
  const waiting = run([], [card()]);
  assert.match(html(waiting), /等你核准/);
  assert.doesNotMatch(html(waiting), /沒有在等/);
  assert.equal(mod.exports.blockers(waiting, [], zh).length, 1);
  assert.equal(mod.exports.doingNow(zh, waiting, waiting.agents.main), '等你核准');

  const left = run([], [card({ abandoned: true })]);
  const h = html(left);
  assert.match(h, /推送：origin main[\s\S]*agent 已經沒有在等這個回覆。允許之後，下次要求同一個動作時會直接通過。[\s\S]*允許[\s\S]*拒絕/);
  assert.match(h, /執行中/);
  assert.doesNotMatch(h, /等你核准/);
  assert.deepEqual(mod.exports.blockers(left, [], zh), []);
  assert.equal(mod.exports.doingNow(zh, left, left.agents.main), '正在處理');

  left.agents.main.status = 'completed';
  assert.doesNotMatch(html(left), /推送：origin main/);
  const inBatch = run([sub('a'), sub('b', { status: 'completed' })], [card({ agentId: 'b', abandoned: true })]);
  assert.doesNotMatch(html(inBatch), /推送：origin main/);
});

test('核准卡的「這次對話都允許」寫出涵蓋什麼；舊紀錄沒有這項的，照舊寫工具名稱', () => {
  assert.match(html(run([], [card({ always: '推送' })])), /這次對話都允許「推送」/);
  assert.match(html(run([], [card({})])), /這次對話都允許「對外動作」/);
});

test('沒有執行的對外動作：只有你拒絕的，標題照舊；有沒等到你回覆、或你太晚才允許的，換標題並逐項寫明原因，都能「改成允許並繼續」', () => {
  const list = (status, ...deniedActions) => renderToStaticMarkup(React.createElement(mod.exports.DeniedActions, { run: { ...run([]), status, deniedActions }, providers: [] }));
  const item = (id, o) => ({ id, agentId: 'main', kind: 'push', target: `t-${id}`, details: 'd', ts: 1, ...o });
  const denied = list('completed', item('a', { note: 'not now' }));
  assert.match(denied, /被你拒絕的對外動作 · 1[\s\S]*你的說明：not now/);
  const h = list('completed', item('a'), item('b', { missed: 'unanswered' }), item('c', { missed: 'late' }));
  assert.match(h, /沒有執行的對外動作 · 3/);
  assert.doesNotMatch(h, /被你拒絕的對外動作/);
  assert.match(h, /t-a[\s\S]*你拒絕了[\s\S]*t-b[\s\S]*工作流結束前沒有等到你的回覆[\s\S]*t-c[\s\S]*你允許時 agent 已經沒有在等，之後也沒有再要求/);
  assert.equal(h.split('改成允許並繼續').length, 4);
});
