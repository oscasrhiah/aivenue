// A stand-in for an AI CLI in the acceptance checks: no model, no account, no network. It does what steps.json in its
// working folder says, one list of steps per turn (the last list again once there are no more), and writes what it did
// to stand-in.jsonl there. Its output is that of `codex exec --json`.
//   ["say", text]                 a message
//   ["tool", name, arguments]     calls an Aivenue tool as a CLI's bridge does; ["submit", summary] is submit_work
//   ["write", file, text]         writes a file in the working folder
//   ["hold", seconds]             goes on working (a sign of life every second)
//   ["quiet", seconds]            goes on without a sign of life
//   ["child", name]               starts a program of its own that runs for 20 minutes
//   ["fail", text]                ends with an error
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const dir = process.cwd();
const note = (o) => fs.appendFileSync(path.join(dir, 'stand-in.jsonl'), JSON.stringify({ at: Date.now(), pid: process.pid, ...o }) + '\n');
if (process.argv[2] === '--child') {
  setInterval(() => fs.writeFileSync(path.join(dir, `child-${process.argv[3]}.txt`), `${process.pid} ${Date.now()}`), 500);
  setTimeout(() => process.exit(0), 1200000);
} else void turn();

async function turn() {
  const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
  const mcp = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf('--mcp-config') + 1], 'utf8'));
  const { AIVENUE_URL, AIVENUE_SESSION } = mcp.mcpServers.aivenue.env;
  process.stdin.resume();
  const lists = JSON.parse(fs.readFileSync(path.join(dir, 'steps.json'), 'utf8'));
  const counter = path.join(dir, 'turns.txt');
  const n = fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) : 0;
  fs.writeFileSync(counter, String(n + 1));
  note({ turn: n + 1 });
  out({ type: 'thread.started', thread_id: `stand-in-${process.pid}` });
  let id = 0;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const say = (text) => out({ type: 'item.completed', item: { id: `i${++id}`, type: 'agent_message', text } });
  const tool = async (name, args) => {
    const item = { id: `i${++id}`, type: 'mcp_tool_call', server: 'aivenue', tool: name, arguments: args };
    out({ type: 'item.started', item });
    const res = await fetch(`${AIVENUE_URL}/bridge/call`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-aivenue-session': AIVENUE_SESSION }, body: JSON.stringify({ name, arguments: args }) });
    const r = await res.json().catch((e) => ({ error: String(e) }));
    note({ tool: name, result: r.text ?? r.error });
    out({ type: 'item.completed', item: { ...item, status: r.error ? 'failed' : 'completed', result: { content: [{ type: 'text', text: r.text ?? r.error }] } } });
  };
  for (const [what, a, b] of lists[Math.min(n, lists.length - 1)]) {
    if (what === 'say') say(a);
    else if (what === 'tool') await tool(a, b ?? {});
    else if (what === 'submit') await tool('submit_work', { summary: a });
    else if (what === 'write') fs.writeFileSync(path.join(dir, a), b);
    else if (what === 'hold') for (let i = 0; i < a; i++) (say(`still at work (${i + 1} of ${a} s)`), await sleep(1000));
    else if (what === 'quiet') await sleep(a * 1000);
    else if (what === 'child') spawn(process.execPath, [__filename, '--child', a], { cwd: dir, stdio: 'ignore' });
    else if (what === 'fail') {
      out({ type: 'turn.failed', error: { message: a } });
      process.exit(1);
    }
  }
  out({ type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 50 } });
  note({ ended: true });
  process.exit(0);
}
