import * as path from 'node:path';
import type { AgentEvent, OutputFormat, ToolCategory } from '../types';
import { L } from '../i18n';

export type EventDraft = Omit<AgentEvent, 'seq' | 'ts'>;

export interface ParserSink {
  /** Emit a new event; returns its sequence number. */
  emit(e: EventDraft): number;
  /** Update a previously emitted tool event (e.g. when the tool finishes). */
  updateTool(seq: number, patch: Partial<NonNullable<AgentEvent['tool']>>, files?: string[]): void;
  /** One model call, where the output shows each: what it read, new and cached (undefined: not said, or not clearly). */
  call?(input?: number): void;
}

export interface StreamParser {
  line(raw: string): void;
  end(): void;
  finalText(): string;
  sessionId?: string;
  /** Error reported by the CLI itself (auth failure, quota, ...). */
  error?: string;
}

export function trunc(s: string | undefined, n: number): string | undefined {
  if (s === undefined) return undefined;
  return s.length > n ? s.slice(0, n) + `\n… (+${s.length - n})` : s;
}

function str(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}

const READ = new Set(['read', 'read_file', 'readfile', 'view', 'read_many_files', 'notebookread', 'cat', 'view_file', 'view_file_outline', 'view_code_item']);
const EDIT = new Set(['edit', 'write', 'multiedit', 'write_file', 'replace', 'edit_file', 'notebookedit', 'apply_patch', 'str_replace_editor', 'create_file', 'create', 'smart_edit', 'write_to_file', 'replace_file_content', 'multi_replace_file_content']);
const COMMAND = new Set(['bash', 'powershell', 'run_shell_command', 'shell', 'exec_command', 'local_shell', 'run_command', 'terminal', 'command_status', 'send_command_input']);
const SEARCH = new Set(['grep', 'rg', 'glob', 'ls', 'list_directory', 'search_file_content', 'find', 'codebase_search', 'list_files', 'grep_search', 'file_search', 'list_dir', 'find_by_name']);
const WEB = new Set(['webfetch', 'websearch', 'web_fetch', 'google_web_search', 'web_search', 'search_web', 'read_url_content']);
const AGENT = new Set(['task', 'agent']);
const TODO = new Set(['todowrite', 'todo_write', 'write_todos', 'update_plan', 'todo_list']);

/** Every Aivenue tool's title in the activity list (hubTools.ts TOOL_DEFS; a test keeps the two lists the same). */
export const HUB_TITLES: Record<string, [string, string]> = {
  submit_plan: ['提交計畫', 'Submit plan'],
  submit_review: ['提交審查結果', 'Submit review'],
  submit_work: ['提交實作結果', 'Submit work'],
  submit_verification: ['提交驗收結果', 'Submit verification'],
  submit_ruling: ['提交裁決', 'Submit ruling'],
  report_progress: ['回報進度', 'Report progress'],
  spawn_subagent: ['派出子 agent', 'Spawn sub-agent'],
  wait_subagent: ['等待子 agent', 'Wait for sub-agent'],
  stop_subagent: ['停止子 agent', 'Stop sub-agent'],
  list_agents: ['查看其他 agent 在做什麼', 'See what the agents are doing'],
  send_message: ['傳訊息給其他 agent', 'Message another agent'],
  list_providers: ['查詢可用供應商', 'List providers'],
  capture_screenshot: ['拍截圖', 'Take screenshot'],
  read_context: ['查閱其他 agent 的紀錄', 'Read shared context'],
  search_records: ['搜尋紀錄', 'Search records'],
  post_note: ['留下共用筆記', 'Post a shared note'],
  ask_advisor: ['請教顧問', 'Ask the advisor'],
  ask_user: ['問你', 'Ask you'],
  reply_user: ['回覆你', 'Reply to you'],
  rename_chat: ['改對話名稱', 'Rename the conversation'],
  graph_query: ['查圖譜', 'Query the graph'],
  graph_path: ['查圖譜路徑', 'Graph path'],
  graph_explain: ['查圖譜節點', 'Explain a graph node'],
  codegraph_explore: ['CodeGraph 探索', 'CodeGraph explore'],
  codegraph_node: ['CodeGraph 看符號', 'CodeGraph node'],
  codegraph_search: ['CodeGraph 找符號', 'CodeGraph search'],
  codegraph_callers: ['CodeGraph 誰呼叫', 'CodeGraph callers'],
  codegraph_callees: ['CodeGraph 呼叫了誰', 'CodeGraph callees'],
  codegraph_impact: ['CodeGraph 影響範圍', 'CodeGraph impact'],
  report_skill_use: ['回報使用的 Skill', 'Report a skill used'],
  track_process: ['追蹤背景程序', 'Track a background process'],
  update_process: ['更新背景程序', 'Update a background process'],
  dismiss_launch: ['申報背景工作誤判或已結束', 'Close an unconfirmed launch'],
  wait_for: ['等待條件', 'Wait for a condition'],
  gpu_status: ['查詢 GPU', 'GPU status'],
  gpu_acquire: ['鎖定 GPU', 'Lock GPUs'],
  gpu_release: ['釋放 GPU', 'Release GPUs'],
  confirm_external_action: ['請你核准對外動作', 'Ask to approve an external action'],
  approval_prompt: ['請你核准', 'Ask for approval'],
};
/** Other CLIs prefix MCP tools differently ("aivenue_rename_chat", "mcp_aivenue_ask_user"): every Aivenue tool. */
const HUB_SUFFIX = new RegExp(`(?:^|[_:./-])(${Object.keys(HUB_TITLES).join('|')})$`);
/** Names general enough that a CLI may have a tool of its own by them: Aivenue's only with the "aivenue" prefix. */
const GENERIC = new Set(['ask_user', 'reply_user', 'wait_for', 'list_agents', 'send_message']);

export function classifyTool(rawName: string, input: unknown, cwd: string): { category: ToolCategory; title: string; name: string } {
  let name = rawName;
  let hub = false;
  // A tool another MCP server named ("mcp__github__search_records"): never Aivenue's, whatever its name.
  let foreign = false;
  const mcp = /^mcp__([^_]+(?:_[^_]+)*?)__(.+)$/.exec(rawName);
  if (mcp) {
    hub = mcp[1] === 'aivenue';
    foreign = !hub;
    name = mcp[2];
  } else {
    // Other CLIs prefix MCP tools differently (e.g. "aivenue_submit_plan", "mcp_aivenue_submit_plan").
    const h = HUB_SUFFIX.exec(rawName);
    if (h && /aivenue/i.test(rawName)) {
      hub = true;
      name = h[1];
    }
  }
  const lower = name.toLowerCase();
  const inp = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const pick = (...keys: string[]) => {
    for (const k of keys) if (typeof inp[k] === 'string' && inp[k]) return inp[k] as string;
    return undefined;
  };
  const rel = (p?: string) => {
    if (!p) return p;
    const r = path.relative(cwd, p);
    return r && !r.startsWith('..') && !path.isAbsolute(r) ? r : p;
  };
  if (hub || (!foreign && HUB_TITLES[lower] && !GENERIC.has(lower))) {
    const t = HUB_TITLES[lower];
    let title = t ? L(t[0], t[1]) : name;
    // What the call is about, when its arguments say: in OpenCode's code mode they are inside the agent's code, and the
    // title is then the tool's name alone (not "Take screenshot: " or "Report progress: ? to ").
    const about = (s: string | undefined, max = 80) => {
      if (s?.trim()) title += `: ${s.trim().slice(0, max)}`;
    };
    const step = pick('step_id');
    const status = pick('status');
    if (lower === 'spawn_subagent') about([pick('provider') ?? '', (pick('task') ?? '').slice(0, 80)].filter(Boolean).join(' — '), Infinity);
    if (lower === 'report_progress') about(step || status ? L(`${step ?? '?'} 改成 ${status ?? ''}`, `${step ?? '?'} to ${status ?? ''}`) : undefined);
    if (lower === 'submit_review') about(pick('verdict'));
    if (lower === 'capture_screenshot') about(pick('target'), Infinity);
    if (lower === 'read_context') title += pick('agent_id') ? `: ${pick('agent_id')}` : L('：總覽', ': overview');
    if (lower === 'post_note') about(pick('text'));
    if (lower === 'send_message') about(pick('message'));
    if (lower === 'ask_advisor') about(pick('question'));
    if (lower === 'confirm_external_action') about(pick('kind') || pick('target') ? L(`${pick('kind') ?? ''}，對象 ${(pick('target') ?? '').slice(0, 80)}`, `${pick('kind') ?? ''} on ${(pick('target') ?? '').slice(0, 80)}`) : undefined, Infinity);
    if (lower === 'rename_chat') about(pick('title'));
    if (lower === 'ask_user') about(pick('question'));
    if (lower === 'reply_user') about(pick('text'));
    if (lower === 'search_records') about(pick('q'));
    if (lower === 'report_skill_use') about(pick('name'));
    if (lower === 'track_process' || lower === 'update_process') about([inp.pid === undefined ? '' : String(inp.pid), pick('purpose') ?? ''].filter(Boolean).join(' — '));
    if (lower === 'dismiss_launch') about([pick('launch') ?? '', pick('reason') ?? ''].filter(Boolean).join(' — '));
    if (lower === 'stop_subagent') about(pick('subagent_id'));
    if (lower === 'graph_query') about(pick('question'), 200);
    if (lower === 'graph_path') about(pick('from') || pick('to') ? `${pick('from') ?? '?'} — ${pick('to') ?? '?'}` : undefined, 200);
    if (lower === 'graph_explain') about(pick('node'), 200);
    if (lower === 'codegraph_explore' || lower === 'codegraph_search') about(pick('query'), 200);
    if (lower === 'codegraph_node') about(pick('name'), 200);
    if (lower === 'codegraph_callers' || lower === 'codegraph_callees' || lower === 'codegraph_impact') about(pick('symbol'), 200);
    return { category: 'hub', title, name };
  }
  if (READ.has(lower)) return { category: 'read', title: rel(pick('file_path', 'path', 'absolute_path', 'filePath', 'AbsolutePath', 'TargetFile')) ?? name, name };
  if (EDIT.has(lower)) return { category: 'edit', title: rel(pick('file_path', 'path', 'absolute_path', 'filePath', 'TargetFile', 'AbsolutePath')) ?? name, name };
  if (COMMAND.has(lower)) return { category: 'command', title: pick('command', 'cmd', 'CommandLine') ?? name, name };
  if (SEARCH.has(lower)) return { category: 'search', title: `${name} ${pick('pattern', 'query', 'Query', 'Pattern', 'path', 'dir_path', 'DirectoryPath', 'SearchPath') ?? ''}`.trim(), name };
  if (WEB.has(lower)) return { category: 'web', title: pick('url', 'Url', 'query', 'prompt') ?? name, name };
  if (AGENT.has(lower)) return { category: 'agent', title: pick('description', 'prompt') ?? name, name };
  if (TODO.has(lower)) return { category: 'todo', title: L('更新待辦清單', 'Update todo list'), name };
  if (lower === 'execute' && typeof inp.code === 'string') return { category: 'other', title: codeTitle(inp.code), name };
  return { category: 'other', title: mcp ? `${mcp[1]} · ${name}` : name, name };
}

/**
 * What an OpenCode code-mode call does, for the activity list (its tool is always "execute"): the tool searches it
 * runs (`search({ query: … })`), or else its first line of code.
 */
export function codeTitle(code: string): string {
  const queries = [...code.matchAll(/\bsearch\s*\(\s*\{[^}]*?\bquery\s*:\s*(["'`])((?:(?!\1)[^\\]|\\.)*)\1/g)].map((m) => m[2]);
  if (queries.length && !/\btools\.[\w-]+\.[\w-]+\s*\(/.test(code)) return L(`搜尋工具：${queries.join('、')}`, `Search tools: ${queries.join(', ')}`).slice(0, 120);
  const line = code
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith('//'));
  return line ? (line.length > 80 ? `${line.slice(0, 79)}…` : line) : 'execute';
}

function filesOf(category: ToolCategory, input: unknown): string[] | undefined {
  if (category !== 'edit' || !input || typeof input !== 'object') return undefined;
  const i = input as Record<string, unknown>;
  const p = i.file_path ?? i.path ?? i.absolute_path ?? i.filePath ?? i.TargetFile;
  return typeof p === 'string' ? [p] : undefined;
}

function contentText(c: unknown): string {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((x) => (x && typeof x === 'object' && 'text' in x ? String((x as { text: unknown }).text) : str(x))).join('\n');
  return str(c);
}

function parseJson(raw: string): Record<string, any> | undefined {
  const t = raw.trim();
  if (!t.startsWith('{')) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}

// ---------- Claude Code / Qwen Code (stream-json) ----------

/** The numeric fields of a provider's usage object, as reported (A2: kept next to the converted numbers). */
function numbers(o: unknown, prefix = ''): Record<string, number> {
  const out: Record<string, number> = {};
  if (!o || typeof o !== 'object') return out;
  for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
    if (typeof v === 'number' && Number.isFinite(v)) out[prefix + k] = v;
    else if (v && typeof v === 'object' && !Array.isArray(v) && !prefix) Object.assign(out, numbers(v, `${k}.`));
  }
  return out;
}

class ClaudeStreamParser implements StreamParser {
  sessionId?: string;
  error?: string;
  private tools = new Map<string, { seq: number; category: ToolCategory; input: unknown }>();
  private lastText = '';
  private result?: string;

  constructor(private sink: ParserSink, private cwd: string) {}

  /** Claude's built-in advisor calls still waiting for their result. */
  private advisorPending = new Set<string>();
  /** Tokens of the latest model call (the conversation size now). */
  private contextUsed = 0;
  /** The model calls so far, by message: a message comes in several events (one per block), each with its call's usage. */
  private calls = new Set<string>();
  /** Claude Code itself: its input_tokens leave out what came from the cache. (Of others that print this format it is not known.) */
  private claude = false;

  /** Mark one advisor call (or all pending ones) as answered. */
  private finishAdvisor(id?: string) {
    for (const pending of id ? [id] : [...this.advisorPending]) {
      const t = this.tools.get(pending);
      if (t && this.advisorPending.delete(pending)) this.sink.updateTool(t.seq, { status: 'ok', output: L('顧問已回覆（內容由 Claude 加密，只有 agent 看得到）', 'The advisor replied (Claude encrypts the advice; only the agent can read it)') });
    }
  }

  line(raw: string): void {
    const ev = parseJson(raw);
    if (!ev) {
      if (raw.trim()) this.sink.emit({ kind: 'stderr', text: raw });
      return;
    }
    switch (ev.type) {
      case 'system':
        if (ev.subtype === 'init' || ev.subtype === 'session_start') {
          this.sessionId = ev.session_id ?? this.sessionId;
          this.claude = !!ev.claude_code_version;
          this.sink.emit({ kind: 'session', sessionId: this.sessionId, text: ev.model });
        }
        break;
      case 'assistant': {
        // Each model call's own usage is how full the conversation is now (sub-agents of the CLI excluded).
        const mu = ev.message?.usage;
        if (mu && !ev.parent_tool_use_id) {
          this.contextUsed = (mu.input_tokens ?? 0) + (mu.cache_creation_input_tokens ?? 0) + (mu.cache_read_input_tokens ?? 0);
          // (One without any input is a message the CLI wrote itself, such as "You've hit your limit".)
          if (this.contextUsed && ev.message.id && !this.calls.has(ev.message.id)) {
            this.calls.add(ev.message.id);
            this.sink.call?.(this.claude || !mu.cache_read_input_tokens ? this.contextUsed : undefined);
          }
        }
        for (const block of ev.message?.content ?? []) {
          // The CLI doesn't always print the advisor's (encrypted) result: once the agent moves on, the consultation is over.
          if (block.type !== 'advisor_tool_result' && !(block.type === 'server_tool_use' && block.name === 'advisor')) this.finishAdvisor();
          if (block.type === 'text' && block.text?.trim()) {
            this.lastText = block.text;
            this.sink.emit({ kind: 'message', text: block.text });
          } else if (block.type === 'thinking' && block.thinking?.trim()) {
            this.sink.emit({ kind: 'thinking', text: block.thinking });
          } else if (block.type === 'tool_use') {
            const c = classifyTool(block.name, block.input, this.cwd);
            const seq = this.sink.emit({
              kind: 'tool',
              tool: { id: block.id, name: c.name, category: c.category, title: c.title, input: trunc(str(block.input), 4000), status: 'running' },
            });
            this.tools.set(block.id, { seq, category: c.category, input: block.input });
          } else if (block.type === 'server_tool_use' && block.name === 'advisor') {
            // Claude Code's built-in advisor (--advisor): a stronger model reviews the conversation server-side.
            const seq = this.sink.emit({
              kind: 'tool',
              tool: { id: block.id, name: 'Advisor', category: 'agent', title: L('請教顧問（Claude 原生）', 'Consulting the advisor (Claude native)'), status: 'running' },
            });
            this.tools.set(block.id, { seq, category: 'agent', input: {} });
            this.advisorPending.add(block.id);
          } else if (block.type === 'advisor_tool_result') {
            this.finishAdvisor(block.tool_use_id);
          }
        }
        break;
      }
      case 'user': {
        const content = ev.message?.content;
        if (!Array.isArray(content)) break;
        for (const block of content) {
          if (block.type !== 'tool_result') continue;
          const t = this.tools.get(block.tool_use_id);
          if (!t) continue;
          this.sink.updateTool(t.seq, { status: block.is_error ? 'error' : 'ok', output: trunc(contentText(block.content), 4000) }, block.is_error ? undefined : filesOf(t.category, t.input));
        }
        break;
      }
      case 'result': {
        this.finishAdvisor();
        this.sessionId = ev.session_id ?? this.sessionId;
        this.result = typeof ev.result === 'string' ? ev.result : undefined;
        const isError = ev.is_error || (typeof ev.subtype === 'string' && ev.subtype.startsWith('error'));
        if (isError) this.error = this.result || ev.subtype || 'error';
        const u = ev.usage ?? {};
        // The advisor's own model calls are listed as separate iterations, not in the totals.
        const advisorCalls = (Array.isArray(u.iterations) ? u.iterations : []).filter((i: { type?: string }) => i?.type === 'advisor_message');
        const sum = (k: string) => advisorCalls.reduce((n: number, i: Record<string, number>) => n + (Number(i[k]) || 0), 0);
        const usage = {
          input: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + sum('input_tokens') + sum('cache_creation_input_tokens'),
          output: (u.output_tokens ?? 0) + sum('output_tokens'),
          cached: (u.cache_read_input_tokens ?? 0) + sum('cache_read_input_tokens'),
          costUsd: typeof ev.total_cost_usd === 'number' ? ev.total_cost_usd : undefined,
        };
        const cacheWrite = (u.cache_creation_input_tokens ?? 0) + sum('cache_creation_input_tokens');
        const raw = { ...numbers(u), ...(typeof ev.total_cost_usd === 'number' ? { total_cost_usd: ev.total_cost_usd } : {}) };
        Object.assign(usage, { raw, observed: { uncachedInput: usage.input, cachedInput: usage.cached, output: usage.output, cacheWrite, splitKnown: true } });
        // The main model's context limit (the largest one listed; the advisor's own entry may be there too).
        const windows = Object.values((ev.modelUsage ?? {}) as Record<string, { contextWindow?: number }>).map((m) => m?.contextWindow ?? 0);
        const window = Math.max(0, ...windows) || undefined;
        this.sink.emit({ kind: isError ? 'error' : 'result', text: this.result ?? ev.subtype ?? '', usage, context: this.contextUsed || window ? { used: this.contextUsed, window } : undefined });
        break;
      }
    }
  }

  end(): void {}

  finalText(): string {
    return this.result ?? this.lastText;
  }
}

// ---------- OpenAI Codex (exec --json) ----------

class CodexParser implements StreamParser {
  sessionId?: string;
  error?: string;
  private items = new Map<string, number>();
  private lastText = '';
  private todoSeq?: number;

  constructor(private sink: ParserSink, private cwd: string) {}

  private toolFor(item: any): { name: string; category: ToolCategory; title: string; input?: string } | undefined {
    switch (item.type) {
      case 'command_execution':
        return { name: 'shell', category: 'command', title: unwrapShell(item.command), input: item.command };
      case 'mcp_tool_call': {
        const c = classifyTool(`mcp__${item.server}__${item.tool}`, item.arguments, this.cwd);
        return { name: c.name, category: c.category, title: c.title, input: trunc(str(item.arguments), 4000) };
      }
      case 'web_search':
        return { name: 'web_search', category: 'web', title: item.query ?? 'web search' };
      case 'file_change': {
        const files = (item.changes ?? []).map((c: any) => `${c.kind ?? ''} ${path.relative(this.cwd, c.path) || c.path}`.trim());
        return { name: 'apply_patch', category: 'edit', title: files.join(', ') || L('修改檔案', 'Edit files') };
      }
    }
    return undefined;
  }

  line(raw: string): void {
    const ev = parseJson(raw);
    if (!ev) {
      if (raw.trim()) this.sink.emit({ kind: 'stderr', text: raw });
      return;
    }
    switch (ev.type) {
      case 'thread.started':
        this.sessionId = ev.thread_id;
        this.sink.emit({ kind: 'session', sessionId: ev.thread_id });
        break;
      case 'item.started':
      case 'item.updated':
      case 'item.completed': {
        const item = ev.item ?? {};
        const done = ev.type === 'item.completed';
        if (item.type === 'agent_message') {
          if (done && item.text?.trim()) {
            this.lastText = item.text;
            this.sink.emit({ kind: 'message', text: item.text });
          }
          break;
        }
        if (item.type === 'reasoning') {
          if (done && item.text?.trim()) this.sink.emit({ kind: 'thinking', text: item.text });
          break;
        }
        if (item.type === 'todo_list') {
          const text = (item.items ?? []).map((t: any) => `${t.completed ? '☑' : '☐'} ${t.text}`).join('\n');
          if (this.todoSeq === undefined) {
            this.todoSeq = this.sink.emit({ kind: 'tool', tool: { id: item.id, name: 'todo_list', category: 'todo', title: L('待辦清單', 'Todo list'), output: text, status: 'running' } });
          } else {
            this.sink.updateTool(this.todoSeq, { output: text, status: done ? 'ok' : 'running' });
          }
          break;
        }
        if (item.type === 'error') {
          this.sink.emit({ kind: 'error', text: item.message });
          break;
        }
        const t = this.toolFor(item);
        if (!t) break;
        let seq = this.items.get(item.id);
        if (seq === undefined) {
          seq = this.sink.emit({ kind: 'tool', tool: { id: item.id, ...t, status: 'running' } });
          this.items.set(item.id, seq);
        }
        if (done) {
          const failed = item.status === 'failed' || (typeof item.exit_code === 'number' && item.exit_code !== 0) || !!item.error;
          let output: string | undefined;
          if (item.type === 'command_execution') output = item.aggregated_output;
          else if (item.type === 'mcp_tool_call') output = item.error ? str(item.error) : contentText(item.result?.content);
          const files = item.type === 'file_change' ? (item.changes ?? []).map((c: any) => c.path) : undefined;
          this.sink.updateTool(seq, { status: failed ? 'error' : 'ok', output: trunc(output, 4000), title: t.title }, files);
        }
        break;
      }
      case 'turn.failed':
        this.error = ev.error?.message ?? 'turn failed';
        this.sink.emit({ kind: 'error', text: this.error });
        break;
      case 'error':
        if (/reconnect/i.test(ev.message ?? '')) this.sink.emit({ kind: 'info', text: ev.message });
        else {
          this.error = ev.message;
          this.sink.emit({ kind: 'error', text: ev.message });
        }
        break;
      case 'turn.completed': {
        const u = ev.usage;
        // Codex reports cached tokens as part of input_tokens.
        if (u) {
          const input = (u.input_tokens ?? 0) - (u.cached_input_tokens ?? 0);
          const reasoning = typeof u.reasoning_output_tokens === 'number' ? u.reasoning_output_tokens : undefined;
          this.sink.emit({
            kind: 'info',
            usage: {
              input,
              output: u.output_tokens ?? 0,
              cached: u.cached_input_tokens ?? 0,
              raw: numbers(u),
              observed: { uncachedInput: input, cachedInput: u.cached_input_tokens ?? 0, output: u.output_tokens ?? 0, reasoning, splitKnown: true },
            },
          });
        }
        break;
      }
    }
  }

  end(): void {
    if (this.lastText) this.sink.emit({ kind: 'result', text: this.lastText });
  }

  finalText(): string {
    return this.lastText;
  }
}

/** Codex wraps commands as `"powershell.exe" -Command '...'`; show the inner command. */
function unwrapShell(command: string | undefined): string {
  if (!command) return 'shell';
  const m = /-Command\s+(['"])([\s\S]*)\1\s*$/.exec(command) ?? /-lc\s+(['"])([\s\S]*)\1\s*$/.exec(command);
  return m ? m[2] : command;
}

// ---------- Gemini CLI (stream-json) ----------

class GeminiParser implements StreamParser {
  sessionId?: string;
  error?: string;
  private tools = new Map<string, { seq: number; category: ToolCategory; input: unknown }>();
  private buffer = '';
  private lastText = '';

  constructor(private sink: ParserSink, private cwd: string) {}

  private flush() {
    if (this.buffer.trim()) {
      this.lastText = this.buffer;
      this.sink.emit({ kind: 'message', text: this.buffer });
    }
    this.buffer = '';
  }

  line(raw: string): void {
    const ev = parseJson(raw);
    if (!ev) {
      if (raw.trim()) this.sink.emit({ kind: 'stderr', text: raw });
      return;
    }
    switch (ev.type) {
      case 'init':
        this.sessionId = ev.session_id;
        this.sink.emit({ kind: 'session', sessionId: ev.session_id, text: ev.model });
        break;
      case 'message':
        if (ev.role !== 'assistant') break;
        if (ev.delta) this.buffer += ev.content ?? '';
        else {
          this.flush();
          this.buffer = ev.content ?? '';
          this.flush();
        }
        break;
      case 'tool_use': {
        this.flush();
        const c = classifyTool(ev.tool_name, ev.parameters, this.cwd);
        const seq = this.sink.emit({
          kind: 'tool',
          tool: { id: ev.tool_id, name: c.name, category: c.category, title: c.title, input: trunc(str(ev.parameters), 4000), status: 'running' },
        });
        this.tools.set(ev.tool_id, { seq, category: c.category, input: ev.parameters });
        break;
      }
      case 'tool_result': {
        const t = this.tools.get(ev.tool_id);
        if (!t) break;
        const ok = ev.status !== 'error';
        this.sink.updateTool(t.seq, { status: ok ? 'ok' : 'error', output: trunc(ok ? str(ev.output) : str(ev.error?.message ?? ev.output), 4000) }, ok ? filesOf(t.category, t.input) : undefined);
        break;
      }
      case 'error':
        this.sink.emit({ kind: ev.severity === 'warning' ? 'info' : 'error', text: ev.message });
        break;
      case 'result': {
        this.flush();
        const st = ev.stats ?? {};
        const usage = { input: st.input_tokens ?? st.input ?? 0, output: st.output_tokens ?? st.output ?? 0, cached: st.cached ?? st.cached_tokens ?? 0 };
        // Whether input_tokens already includes the cached part is not known: the provider's own numbers only.
        Object.assign(usage, { raw: numbers(st), observed: { reportedInput: usage.input, reportedCached: usage.cached, output: usage.output, splitKnown: false } });
        if (ev.status === 'error') {
          this.error = ev.error?.message ?? 'error';
          this.sink.emit({ kind: 'error', text: this.error, usage });
        } else {
          this.sink.emit({ kind: 'result', text: this.lastText, usage });
        }
        break;
      }
    }
  }

  end(): void {
    this.flush();
  }

  finalText(): string {
    return this.lastText;
  }
}

// ---------- Antigravity CLI (agy --output-format stream-json) ----------

/** Antigravity / OpenCode route MCP calls through one generic tool; recover "mcp__<server>__<tool>" from its parameters. */
function agyToolName(name: string, params: unknown): string {
  if (!(/mcp/i.test(name) || name === 'execute') || !params || typeof params !== 'object') return name;
  // OpenCode v2 calls MCP tools from generated code: `await tools.<server>.<tool>(...)`.
  const code = (params as Record<string, unknown>).code;
  if (typeof code === 'string') {
    const m = /tools\.([\w-]+)\.([\w-]+)\s*\(/.exec(code);
    return m && m[1] !== 'opencode' ? `mcp__${m[1]}__${m[2]}` : name;
  }
  const p = Object.fromEntries(Object.entries(params as Record<string, unknown>).map(([k, v]) => [k.toLowerCase().replace(/_/g, ''), v]));
  const server = p.servername ?? p.server ?? p.mcpserver;
  const tool = p.toolname ?? p.tool ?? p.name;
  return typeof server === 'string' && typeof tool === 'string' ? `mcp__${server}__${tool}` : name;
}

class AgyParser implements StreamParser {
  sessionId?: string;
  error?: string;
  private texts = new Map<number, { kind: 'message' | 'thinking'; text: string }>();
  private tools = new Map<number, { seq: number; category: ToolCategory; input: unknown }>();
  private lastText = '';
  private result?: string;

  constructor(private sink: ParserSink, private cwd: string) {}

  private flush(idx: number) {
    const t = this.texts.get(idx);
    if (!t) return;
    this.texts.delete(idx);
    if (!t.text.trim()) return;
    if (t.kind === 'message') this.lastText = t.text;
    this.sink.emit({ kind: t.kind, text: t.text });
  }

  line(raw: string): void {
    const ev = parseJson(raw);
    if (!ev) {
      if (raw.trim()) this.sink.emit({ kind: 'stderr', text: raw });
      return;
    }
    const kind: string = ev.event ?? ev.type;
    // The payload sits under a key named after the event (fall back to the top level).
    const body = (ev[kind] && typeof ev[kind] === 'object' ? ev[kind] : ev) as Record<string, any>;
    const conv = body.conversation_id ?? ev.conversation_id;
    if (conv) this.sessionId = conv;
    switch (kind) {
      case 'init':
        this.sink.emit({ kind: 'session', sessionId: conv, text: body.model ?? body.init?.model });
        break;
      case 'step_update': {
        const idx = Number(body.step_index ?? -1);
        const type = String(body.step_type ?? '').toLowerCase();
        const done = String(body.state ?? '').toUpperCase() === 'DONE';
        if (type === 'tool' || body.tool_name || body.tool_info) {
          const info = body.tool_info ?? {};
          let t = this.tools.get(idx);
          if (!t) {
            const c = classifyTool(agyToolName(body.tool_name ?? info.name ?? 'tool', info.parameters), info.parameters, this.cwd);
            const seq = this.sink.emit({ kind: 'tool', tool: { id: String(idx), name: c.name, category: c.category, title: c.title, input: trunc(str(info.parameters), 4000), status: 'running' } });
            t = { seq, category: c.category, input: info.parameters };
            this.tools.set(idx, t);
          } else if (info.parameters && !t.input) {
            const c = classifyTool(agyToolName(body.tool_name ?? info.name ?? 'tool', info.parameters), info.parameters, this.cwd);
            t.input = info.parameters;
            this.sink.updateTool(t.seq, { title: c.title, input: trunc(str(info.parameters), 4000) });
          }
          if (done) {
            const failed = !!info.error;
            this.sink.updateTool(t.seq, { status: failed ? 'error' : 'ok', output: trunc(failed ? str(info.error?.message ?? info.error) : str(info.output), 4000) }, failed ? undefined : filesOf(t.category, t.input));
          }
        } else if (typeof body.text_delta === 'string' || type.includes('response') || type.includes('think')) {
          const k = type.includes('think') ? 'thinking' : 'message';
          const cur = this.texts.get(idx) ?? { kind: k, text: '' };
          cur.text += body.text_delta ?? '';
          this.texts.set(idx, cur);
          if (done) this.flush(idx);
        }
        if (body.subagent_info && done) this.sink.emit({ kind: 'info', text: `subagent: ${trunc(str(body.subagent_info), 300)}` });
        break;
      }
      case 'result': {
        for (const idx of [...this.texts.keys()]) this.flush(idx);
        this.result = typeof body.response === 'string' ? body.response : undefined;
        const status = String(body.status ?? 'SUCCESS').toUpperCase();
        const u = body.usage ?? {};
        const usage = { input: u.input_tokens ?? 0, output: (u.output_tokens ?? 0) + (u.thinking_tokens ?? 0), cached: u.cache_read_tokens ?? 0 };
        Object.assign(usage, { raw: numbers(u), observed: { reportedInput: usage.input, reportedCached: usage.cached, output: usage.output, reasoning: typeof u.thinking_tokens === 'number' ? u.thinking_tokens : undefined, splitKnown: false } });
        if (status !== 'SUCCESS') {
          this.error = body.error || status;
          this.sink.emit({ kind: 'error', text: this.error, usage });
        } else this.sink.emit({ kind: 'result', text: this.result ?? this.lastText, usage });
        break;
      }
    }
  }

  end(): void {
    for (const idx of [...this.texts.keys()]) this.flush(idx);
  }

  finalText(): string {
    return this.result ?? this.lastText;
  }
}

// ---------- OpenCode (opencode run --format json) ----------

class OpenCodeParser implements StreamParser {
  sessionId?: string;
  error?: string;
  private tools = new Map<string, { seq: number; category: ToolCategory; input: unknown }>();
  private texts = new Set<string>();
  private lastText = '';

  constructor(private sink: ParserSink, private cwd: string) {}

  line(raw: string): void {
    const ev = parseJson(raw);
    if (!ev) {
      if (raw.trim()) this.sink.emit({ kind: 'stderr', text: raw });
      return;
    }
    const part = (ev.part ?? {}) as Record<string, any>;
    const sid = ev.sessionID ?? part.sessionID;
    if (sid && !this.sessionId) {
      this.sessionId = sid;
      this.sink.emit({ kind: 'session', sessionId: sid });
    }
    switch (ev.type) {
      case 'text': {
        // A text part may be re-sent while streaming; emit each part once with its final text.
        if (part.text?.trim() && part.time?.end !== undefined && !this.texts.has(part.id)) {
          this.texts.add(part.id);
          this.lastText = part.text;
          this.sink.emit({ kind: 'message', text: part.text });
        }
        break;
      }
      case 'reasoning':
        if (part.text?.trim()) this.sink.emit({ kind: 'thinking', text: part.text });
        break;
      case 'tool_use': {
        const st = part.state ?? {};
        const key = String(part.callID ?? part.id ?? part.partID);
        let t = this.tools.get(key);
        if (!t) {
          const c = classifyTool(agyToolName(String(part.tool ?? 'tool'), st.input), st.input, this.cwd);
          const seq = this.sink.emit({ kind: 'tool', tool: { id: key, name: c.name, category: c.category, title: c.title, input: trunc(str(st.input), 4000), status: 'running' } });
          t = { seq, category: c.category, input: st.input };
          this.tools.set(key, t);
        }
        if (st.status === 'completed' || st.status === 'error') {
          // A shell command that exited non-zero still comes as "completed": its exit code is in the metadata
          // (`metadata.exit`, or `metadata.metadata.exit` in OpenCode 2). Like the other CLIs, that is a failed call.
          const exit = typeof st.metadata?.exit === 'number' ? st.metadata.exit : typeof st.metadata?.metadata?.exit === 'number' ? st.metadata.metadata.exit : undefined;
          const exited = exit !== undefined && exit !== 0;
          const failed = st.status === 'error' || exited;
          const out = str(st.status === 'error' ? st.error ?? st.output : st.output);
          // The exit code said in the output too (OpenCode puts it beside the output, not in it).
          const output = exited && !out.includes(`Exited with code ${exit}`) ? `${out}${out && !out.endsWith('\n') ? '\n' : ''}Exited with code ${exit}` : out;
          this.sink.updateTool(t.seq, { status: failed ? 'error' : 'ok', output: trunc(output, 4000) }, failed ? undefined : filesOf(t.category, t.input));
        }
        break;
      }
      case 'step_finish': {
        const tk = part.tokens ?? {};
        // A step is one model call: its whole input is how full the conversation is now.
        const used = (tk.input ?? 0) + (tk.cache?.read ?? 0) + (tk.cache?.write ?? 0);
        const write = tk.cache?.write ?? 0;
        this.sink.call?.(used || undefined);
        this.sink.emit({
          kind: 'info',
          usage: {
            input: tk.input ?? 0,
            output: (tk.output ?? 0) + (tk.reasoning ?? 0),
            cached: tk.cache?.read ?? 0,
            costUsd: typeof part.cost === 'number' ? part.cost : undefined,
            raw: { ...numbers(tk), ...(typeof part.cost === 'number' ? { cost: part.cost } : {}) },
            observed: { uncachedInput: (tk.input ?? 0) + write, cachedInput: tk.cache?.read ?? 0, output: (tk.output ?? 0) + (tk.reasoning ?? 0), reasoning: typeof tk.reasoning === 'number' ? tk.reasoning : undefined, cacheWrite: write, splitKnown: true },
          },
          context: used ? { used } : undefined,
        });
        break;
      }
      case 'error': {
        const e = ev.error ?? part.error ?? {};
        this.error = e.data?.message ?? e.message ?? str(e);
        this.sink.emit({ kind: 'error', text: this.error });
        break;
      }
    }
  }

  end(): void {
    if (this.lastText) this.sink.emit({ kind: 'result', text: this.lastText });
  }

  finalText(): string {
    return this.lastText;
  }
}

// ---------- GitHub Copilot CLI (--output-format json) ----------

class CopilotParser implements StreamParser {
  sessionId?: string;
  error?: string;
  private tools = new Map<string, { seq: number; category: ToolCategory; input: unknown }>();
  private lastText = '';

  constructor(private sink: ParserSink, private cwd: string) {}

  line(raw: string): void {
    const ev = parseJson(raw);
    if (!ev) {
      if (raw.trim()) this.sink.emit({ kind: 'stderr', text: raw });
      return;
    }
    const d = ev.data ?? {};
    switch (ev.type) {
      case 'session.tools_updated':
        if (d.model) this.sink.emit({ kind: 'session', text: d.model });
        break;
      case 'assistant.reasoning':
        if (typeof d.content === 'string' && d.content.trim()) this.sink.emit({ kind: 'thinking', text: d.content });
        break;
      case 'assistant.message':
        if (typeof d.content === 'string' && d.content.trim()) {
          this.lastText = d.content;
          this.sink.emit({ kind: 'message', text: d.content });
        }
        break;
      case 'tool.execution_start': {
        // MCP tools arrive as "<server>-<tool>"; normalize so hub tools are recognized.
        const rawName = d.mcpServerName && d.mcpToolName ? `mcp__${d.mcpServerName}__${d.mcpToolName}` : String(d.toolName ?? 'tool');
        const c = classifyTool(rawName, d.arguments, this.cwd);
        const seq = this.sink.emit({ kind: 'tool', tool: { id: d.toolCallId, name: c.name, category: c.category, title: c.title, input: trunc(str(d.arguments), 4000), status: 'running' } });
        this.tools.set(d.toolCallId, { seq, category: c.category, input: d.arguments });
        break;
      }
      case 'tool.execution_complete': {
        const t = this.tools.get(d.toolCallId);
        if (!t) break;
        const ok = d.success !== false;
        const output = ok ? (d.result?.content ?? contentText(d.result?.contents)) : (d.error?.message ?? str(d.error));
        this.sink.updateTool(t.seq, { status: ok ? 'ok' : 'error', output: trunc(str(output), 4000) }, ok ? filesOf(t.category, t.input) : undefined);
        break;
      }
      case 'result':
        this.sessionId = ev.sessionId ?? this.sessionId;
        if (ev.exitCode && !this.error) this.error = L(`Copilot 結束代碼 ${ev.exitCode}`, `Copilot exited with code ${ev.exitCode}`);
        this.sink.emit({ kind: this.error ? 'error' : 'result', text: this.error ?? this.lastText });
        break;
      default:
        if (typeof ev.type === 'string' && ev.type.endsWith('.error')) {
          this.error = d.message ?? str(d);
          this.sink.emit({ kind: 'error', text: this.error });
        }
    }
  }

  end(): void {}

  finalText(): string {
    return this.lastText;
  }
}

// ---------- Plain text ----------

class TextParser implements StreamParser {
  private all: string[] = [];
  constructor(private sink: ParserSink) {}
  line(raw: string): void {
    this.all.push(raw);
    if (raw.trim()) this.sink.emit({ kind: 'message', text: raw });
  }
  end(): void {
    this.sink.emit({ kind: 'result', text: this.finalText() });
  }
  finalText(): string {
    return this.all.join('\n').trim();
  }
}

export function createParser(format: OutputFormat, sink: ParserSink, cwd: string): StreamParser {
  switch (format) {
    case 'claude-stream':
      return new ClaudeStreamParser(sink, cwd);
    case 'codex-jsonl':
      return new CodexParser(sink, cwd);
    case 'gemini-stream':
      return new GeminiParser(sink, cwd);
    case 'agy-stream':
      return new AgyParser(sink, cwd);
    case 'opencode-json':
      return new OpenCodeParser(sink, cwd);
    case 'copilot-json':
      return new CopilotParser(sink, cwd);
    default:
      return new TextParser(sink);
  }
}
