// An approval a sub-agent waits for (components/AgentTurn.tsx): its buttons show under its row in the card of the agent
// that started it, also while the row is folded, and only once.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { test } from './lib/test-shard.mjs';

const require = createRequire(import.meta.url);
const out = await build({
  stdin: { contents: `export { AgentTurn } from './packages/ui/src/components/AgentTurn';`, resolveDir: process.cwd(), loader: 'ts' },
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

const agent = (o) => ({ status: 'running', provider: 'opencode', stats: { events: 0, tools: 0, commands: 0, filesChanged: [] }, startedAt: 1, depth: 0, task: '', ...o });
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
