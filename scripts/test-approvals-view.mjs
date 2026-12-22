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

test('核准卡的「這則訊息都允許」寫出涵蓋什麼；舊紀錄沒有這項的，照舊寫工具名稱', () => {
  assert.match(html(run([], [card({ always: '推送' })])), /這則訊息都允許「推送」/);
  assert.match(html(run([], [card({})])), /這則訊息都允許「對外動作」/);
});

test('「設定未套用」和真正在驗收的角色比：沒有計畫階段時由實作者驗收，看實作者的設定，不看計畫者的', () => {
  const r = run([], undefined);
  Object.assign(r.agents.main, { role: 'verifier', stage: 'verify', provider: 'codex', snapshot: { at: 1, model: 'm1', permission: 'ask', skills: [], userMessages: 0 } });
  const role = (provider, model) => ({ author: { provider, model } });
  Object.assign(r.config, { plan: { enabled: false, ...role('claude', 'm2') }, implement: { enabled: true, ...role('codex', 'm1') }, verify: { enabled: true, by: 'planner' } });
  assert.doesNotMatch(html(r), /設定未套用/);
  r.config.implement.author.model = 'm3';
  assert.match(html(r), /設定未套用：這一回合開始後你改了模型，/);
  r.config.plan.enabled = true;
  assert.match(html(r), /設定未套用：這一回合開始後你改了模型、供應商，/);
});

test('等額度重置的 agent：卡片寫等到幾點，不寫失敗、已暫停或啟動中，也不寫「改用其他供應商」；子 agent 那一列不轉圈；進度寫等到幾點，不算卡在你這裡；工作流暫停時照樣寫已暫停', () => {
  const at = new Date();
  at.setHours(23, 20, 0, 0);
  const auto = { id: 'd', message: 'm', options: [], auto: { at: at.getTime(), optionId: 'retry' } };
  const failure = { kind: 'quota', message: 'limit', action: '額度用完：不重試，改用其他供應商' };
  const r = run([sub('a', { status: 'queued', resetsAt: at.getTime(), startedAt: undefined })], undefined);
  Object.assign(r, { pending: auto });
  Object.assign(r.agents.main, { status: 'failed', error: "You've hit your 5-hour limit", failure, resetsAt: at.getTime(), endedAt: 2 });
  const h = html(r);
  assert.match(h, /state-word muted[^>]*>[\s\S]*?lucide-timer-reset[\s\S]*?等額度重置 23:20/);
  assert.match(h, /You&#x27;ve hit your 5-hour limit/, 'why it waits');
  assert.doesNotMatch(h, /失敗|改用其他供應商|啟動中|排隊中/);
  assert.match(h, /batch-title">Task a<[\s\S]*?batch-why">等額度重置 23:20/);
  assert.doesNotMatch(h, /batch-icon[^"]*spin/);
  assert.deepEqual(mod.exports.blockers(r, [], zh).map((b) => b.text), ['等額度重置 23:20']);
  r.status = 'paused';
  r.pending = undefined;
  r.agents.main.status = 'paused';
  assert.match(html(r), /已暫停/);
  // The wait is over: as it was.
  Object.assign(r, { status: 'running' });
  Object.assign(r.agents.main, { status: 'failed', resetsAt: undefined });
  assert.match(html(r), /失敗[\s\S]*改用其他供應商/);
  // Before its turn it can be stopped, not re-dispatched (the hub refuses that).
  Object.assign(r.agents.main, { status: 'queued', resetsAt: at.getTime(), failure: undefined, error: undefined, endedAt: undefined });
  assert.match(html(r), /停止這個 agent/);
  assert.doesNotMatch(html(r), /重新派發/);
  // In the middle of it the time stands still, and is not part of how long it took.
  const hours = 3 * 3600000;
  Object.assign(r.agents.main, { status: 'paused', startedAt: Date.now() - hours - 65000, idle: { ms: 0, since: Date.now() - hours } });
  assert.match(html(r), />1 分 5 秒</);
  Object.assign(r.agents.main, { status: 'running', resetsAt: undefined, idle: { ms: hours } });
  assert.match(html(r), /重新派發/);
  Object.assign(r.agents.main, { status: 'completed', startedAt: 1, endedAt: 1 + hours + 65000 });
  assert.match(html(r), />1 分 5 秒</);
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
