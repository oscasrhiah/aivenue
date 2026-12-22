import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { AgentRole, CostBreakdown, CostModelRow, CostRow, ObservedTotals, WorkflowRun } from '../../../core/src/types';
import { hub, useProviders } from '../api';
import { useT, type T } from '../i18n';
import { agentRole, fmtTokens, modelLabel, providerName, roleLabel } from '../util';
import { Dialog, Hint } from './Kit';
import { QuotaUsed } from './QuotaUsed';

const BLOCK_LABEL = (t: T, key: string) =>
  ({
    // A prompt not split into parts (Aivenue's own upkeep calls send their instructions whole).
    role: t('角色 prompt', 'Role prompt'),
    'role.goal': t('任務文字：你的訊息', 'Task text: your message'),
    'role.plan': t('計畫', 'Plan'),
    'role.goalSpec': t('驗收目標與指標', 'Goal and metrics'),
    'role.priorReview': t('前次審查與回覆', 'Earlier review and replies'),
    'role.workSummary': t('實作摘要', 'Work summary'),
    'role.changedFiles': t('變更清單', 'Changed files'),
    'role.earlierVerifications': t('先前的驗收', 'Earlier verifications'),
    'role.userFeedback': t('你的回饋', 'Your feedback'),
    'role.instructions': t('角色指示', 'Role instructions'),
    'role.other': t('角色 prompt 其他', 'Role prompt, other'),
    'shared.progress': t('共用：進度與步驟', 'Shared: progress and steps'),
    'shared.status': t('共用：目標、問題、等待', 'Shared: goal, issues, waits'),
    'shared.handoffs': t('共用：各階段交接', 'Shared: stage hand-offs'),
    'shared.handover': t('共用：前一個 agent 的交接', 'Shared: hand-off from the agent before'),
    'shared.recap': t('共用：壓縮後的回顧', 'Shared: recap after compaction'),
    'shared.log': t('共用：最近的對話紀錄', 'Shared: recent conversation log'),
    'shared.knowledgeDoc': t('共用：整理後的知識', 'Shared: organized knowledge'),
    'shared.index': t('共用：主題索引', 'Shared: topic index'),
    'shared.agents': t('共用：agent 清單', 'Shared: agent list'),
    'shared.sharedMemory': t('共用：濃縮的筆記與結果', 'Shared: condensed notes and results'),
    'shared.notes': t('共用：筆記', 'Shared: notes'),
    'shared.knowledgeBase': t('共用：專案結構', 'Shared: project structure'),
    'shared.activity': t('共用：其他 agent 的活動', "Shared: other agents' activity"),
    'shared.instructions': t('共用：使用說明', 'Shared: how to use it'),
    'shared.other': t('共用：標題與分隔', 'Shared: headings and separators'),
    shared: t('共用上下文', 'Shared context'),
    rules: t('規則：資料夾、權限、背景工作…', 'Rules: folders, access, background jobs…'),
    projectMemory: t('專案記憶', 'Project memory'),
    advisor: t('顧問提示', 'Advisor hint'),
    attachments: t('附件', 'Attachments'),
    skills: t('Skill', 'Skills'),
    systemPrompt: t('角色系統提示：設定的角色指示', 'System prompt: role instructions you set'),
    tools: t('Aivenue 的工具說明', "Aivenue's tool definitions"),
    cli: t('CLI 自帶的內容', 'What the CLI itself brings'),
  })[key] ?? key;

const ms = (n: number) => {
  const s = Math.round(n / 1000);
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
};

function Cost({ o }: { o: ObservedTotals }) {
  const t = useT();
  if (!o.events) return <span className="muted">—</span>;
  if (o.costUnknown || o.costUsd === undefined) return <span className="muted">{t('未知', 'unknown')}</span>;
  // A price of 0 is the provider's price, not "no quota used" (that is on the usage page).
  return <span>{o.costUsd === 0 ? t('$0，價格為 0', '$0, priced at 0') : `$${o.costUsd.toFixed(4)}`}</span>;
}

/** Model calls: what is not known is said, never counted as 0. */
function Calls({ c }: { c: NonNullable<CostRow['calls']> }) {
  const t = useT();
  if (!c.unknown) return <>{c.n || <span className="muted">—</span>}</>;
  return c.n ? <>{t(`至少 ${c.n}`, `at least ${c.n}`)}</> : <span className="muted">{t('未知', 'unknown')}</span>;
}

/** The token and cost cells of one row: the same columns in the role table and the model table. */
function TokenCells({ o }: { o: ObservedTotals }) {
  const t = useT();
  return (
    <>
      <td data-label={t('未快取輸入', 'Uncached in')}>{fmtTokens(o.uncachedInput)}</td>
      <td data-label={t('快取輸入', 'Cached in')}>{fmtTokens(o.cachedInput)}</td>
      <td data-label={t('拆分未知的輸入', 'Input, split unknown')} className={o.unsplit ? undefined : 'cost-empty'}>
        {o.unsplit ? (
          <>
            {fmtTokens(o.unsplit.input)}
            <span className="muted">{t('（', '(')}{fmtTokens(o.unsplit.cached)}{t('）', ')')}</span>
          </>
        ) : (
          <span className="muted">—</span>
        )}
      </td>
      <td data-label={t('輸出含推理', 'Output with reasoning')}>
        {fmtTokens(o.output)}
        {o.reasoning !== undefined && <span className="muted">{t('（', '(')}{fmtTokens(o.reasoning)}{t('）', ')')}</span>}
      </td>
      <td data-label={t('花費', 'Cost')}>
        <Cost o={o} />
      </td>
    </>
  );
}

/** One model row's first cell: provider / model, 「預設」 for the provider's default, a mark when a model changed mid-run. */
function ModelName({ m }: { m: CostModelRow }) {
  const t = useT();
  const providers = useProviders();
  // The names used everywhere else (the account's own name for an extra account); the ids in the tooltip.
  return (
    <>
      <span title={`${m.provider}${m.model ? ` / ${m.model}` : ''}`}>
        {providerName(providers, m.provider)}
        {m.model ? ` · ${modelLabel(m.model)}` : ''}
      </span>
      {m.modelDefault && <span className="muted">{t('，預設', ', default')}</span>}
      {m.changed && (
        <span className="badge muted" title={t('有 agent 在執行中換過模型：它的 token 全部算在最後的模型，無法依模型拆開', 'An agent changed model during its run: all its tokens count under its last model and cannot be split by model')}>
          {t('中途換過模型', 'Model changed mid-run')}
        </span>
      )}
    </>
  );
}

/** Where a workflow's tokens and time went (docs/workflow-efficiency-plan.md A2). */
export function CostWindow({ run, onClose }: { run: WorkflowRun; onClose: () => void }) {
  const t = useT();
  const providers = useProviders();
  const [data, setData] = useState<CostBreakdown>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    hub
      .call<CostBreakdown>('workflows.cost', { id: run.id })
      .then(setData)
      .catch((e) => setError((e as Error).message));
  }, [run.id, run.updatedAt]);
  const label = (key: string, role: string, stage?: string) =>
    key === 'librarian' ? t('整理共用筆記 · Aivenue 自動', 'Organizing notes · Aivenue') : key === 'compaction' ? t('壓縮對話 · Aivenue 自動', 'Compaction · Aivenue') : key.startsWith('answer@') ? agentRole(t, { role: 'advisor', answersAs: role as AgentRole }) : `${roleLabel(t, role as AgentRole)}${stage ? ` · ${stage}` : ''}`;
  // Runs from before model calls were counted look as they did: no such column, only Aivenue's own prompt below.
  const counted = !!data?.rows.some((r) => r.calls);
  const starts = data?.starts;
  const read = (data?.blocks.reduce((n, b) => n + b.tokens, 0) ?? 0) + (starts ? starts.tools.tokens + starts.cli.tokens : 0);
  const share = (tokens: number) => Math.round((tokens / Math.max(1, read)) * 100);
  const blocks = [...(data?.blocks.slice(0, 12) ?? []), ...(starts ? [{ key: 'tools', ...starts.tools }, { key: 'cli', ...starts.cli }] : [])].filter((b) => b.turns || b.key === 'cli').sort((a, b) => b.tokens - a.tokens);
  return createPortal(
    <Dialog title={t('成本分解', 'Cost breakdown')} onClose={onClose} size="xl" className="mem-window cost-window" back="detail-back">
        <div className="mem-body">
          {/* The window is one workflow's; the Settings usage page counts every workflow. */}
          <div className="muted tiny">{t('只計算這個工作流', 'This workflow only')}</div>
          <QuotaUsed run={run} providers={providers} />
          {error && <div className="err-text small">{error}</div>}
          {data && (
            <>
              <section className="mem-section">
                <dl className="dw-stats">
                  <div>
                    <dt>{t('工作流實際耗時', 'Wall-clock time')}</dt>
                    <dd className="num">{ms(data.wallMs)}</dd>
                  </div>
                  <div>
                    <dt>{t('各 agent 耗時總和', 'Sum of agent time')}</dt>
                    <dd className="num">{ms(data.agentMs)}</dd>
                  </div>
                  <div>
                    <dt>{t('等待你的時間', 'Waiting on you')}</dt>
                    <dd className="num">{ms(data.waitingMs)}</dd>
                  </div>
                </dl>
                <p className="muted tiny">{t('agent 平行工作時耗時會重疊，所以總和可能大於實際耗時。', 'Agents working in parallel overlap, so the sum can exceed the wall-clock time.')}</p>
              </section>
              <section className="mem-section">
                <h4 className="dw-heading">{t('依角色與階段', 'By role and stage')}</h4>
                <div className="cost-table-wrap">
                  <table className="cost-table cost-cards small">
                    <thead>
                      <tr>
                        <th>{t('角色', 'Role')}</th>
                        <th>{t('次數', 'Runs')}</th>
                        {counted && <th title={t('agent 自己的對話裡呼叫模型幾次，CLI 沒有回報的寫未知', "Times the model was called in the agents' own conversations; unknown when the CLI does not say")}>{t('模型呼叫', 'Model calls')}</th>}
                        <th>{t('耗時', 'Time')}</th>
                        <th>{t('未快取輸入', 'Uncached in')}</th>
                        <th>{t('快取輸入', 'Cached in')}</th>
                        <th title={t('這些供應商的數字看不出輸入是否已包含快取：只列它們回報的輸入（括號內是回報的快取），不放進前兩欄', 'For these providers it is not known whether input includes the cache: their reported input (reported cache in brackets), kept out of the two columns before')}>{t('拆分未知的輸入', 'Input, split unknown')}</th>
                        <th>{t('輸出含推理', 'Output with reasoning')}</th>
                        <th>{t('花費', 'Cost')}</th>
                        <th title={t('Aivenue 自己組出的 prompt 大小估算，不是供應商計費的輸入', "Aivenue's own estimate of the prompts it assembled, not what the provider billed")}>{t('組裝 prompt 估算', 'Assembled prompt (est.)')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {[...data.rows, { key: '__total', role: 'total', agents: data.rows.reduce((n, r) => n + r.agents, 0), agentMs: data.agentMs, observed: data.total, promptTokens: data.rows.reduce((n, r) => n + r.promptTokens, 0), turns: data.rows.reduce((n, r) => n + r.turns, 0), calls: data.rows.reduce((c, r) => ({ n: c.n + (r.calls?.n ?? 0), unknown: c.unknown + (r.calls?.unknown ?? 0) }), { n: 0, unknown: 0 }) }].map((r) => (
                        <tr key={r.key} className={r.key === '__total' ? 'cost-total' : undefined}>
                          <td>{r.key === '__total' ? t('合計', 'Total') : label(r.key, r.role, 'stage' in r ? (r.stage as string | undefined) : undefined)}</td>
                          <td data-label={t('次數', 'Runs')}>{r.agents}</td>
                          {counted && <td data-label={t('模型呼叫', 'Model calls')}><Calls c={r.calls ?? { n: 0, unknown: 0 }} /></td>}
                          <td data-label={t('耗時', 'Time')}>{ms(r.agentMs)}</td>
                          <TokenCells o={r.observed} />
                          <td data-label={t('組裝 prompt 估算', 'Assembled prompt (est.)')}>
                            {fmtTokens(r.promptTokens)}
                            <span className="muted"> / {r.turns}</span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <Hint
                  className="muted tiny"
                  text={t(
                    '拆分已知的供應商：未快取輸入、快取輸入與輸出加起來等於它回報的總量；推理是輸出的一部分，不另外相加。「拆分未知的輸入」來自看不出輸入是否已含快取的供應商（例如 Gemini、Antigravity），只列它們回報的數字，不能和前兩欄相加，括號內的快取也可能已包含在內。花費「未知」是供應商沒有回報價格，不是 0；價格為 0 也不代表沒有耗用額度，請看設定的用量頁。',
                    'Providers with a known split: uncached input, cached input and output add up to what they reported; reasoning is part of output, not added again. "Input, split unknown" comes from providers whose numbers do not say whether input includes the cache (e.g. Gemini, Antigravity): their reported numbers only, not to be added to the two columns before, and the cache in brackets may already be inside. "Unknown" cost means no price was reported, not zero; a price of 0 does not mean no quota was used; see the Usage page in Settings.',
                  )}
                />
              </section>
              {!!data.models.length && (
                <section className="mem-section">
                  <h4 className="dw-heading">{t('依模型', 'By model')}</h4>
                  <div className="cost-table-wrap">
                    <table className="cost-table cost-cards cost-models small">
                      <thead>
                        <tr>
                          <th>{t('模型', 'Model')}</th>
                          <th>{t('擔任的角色', 'Roles')}</th>
                          <th>{t('agent 數', 'Agents')}</th>
                          <th>{t('耗時', 'Time')}</th>
                          <th>{t('未快取輸入', 'Uncached in')}</th>
                          <th>{t('快取輸入', 'Cached in')}</th>
                          <th>{t('拆分未知的輸入', 'Input, split unknown')}</th>
                          <th>{t('輸出含推理', 'Output with reasoning')}</th>
                          <th>{t('花費', 'Cost')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.models.map((m) => (
                          <tr key={m.key}>
                            <td>
                              <ModelName m={m} />
                            </td>
                            <td className="cost-roles" data-label={t('擔任的角色', 'Roles')}>{m.roles.map((r) => `${label(r.key, r.role)} ×${r.count}`).join(t('、', ', '))}</td>
                            <td data-label={t('agent 數', 'Agents')}>{m.agents}</td>
                            <td data-label={t('耗時', 'Time')}>{ms(m.agentMs)}</td>
                            <TokenCells o={m.observed} />
                          </tr>
                        ))}
                        <tr className="cost-total">
                          <td>{t('合計', 'Total')}</td>
                          <td className="cost-empty" />
                          <td data-label={t('agent 數', 'Agents')}>{data.models.reduce((n, m) => n + m.agents, 0)}</td>
                          <td data-label={t('耗時', 'Time')}>{ms(data.agentMs)}</td>
                          <TokenCells o={data.total} />
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </section>
              )}
              {!!data.blocks.length && (
                <section className="mem-section">
                  <h4 className="dw-heading">{t('prompt 中佔最多的部分', 'What took the most of the prompts')}</h4>
                  <div className="muted tiny">{starts ? t('大小都是估算，不是計費的數字', 'Sizes are estimates, not billed numbers') : t('Aivenue 組裝的估算', 'Aivenue’s estimate of what it assembled')}</div>
                  <ul className="mem-list cost-blocks">
                    {blocks.map((b) => (
                      <li key={b.key}>
                        {/* The bars in a column of their own, so every label starts at the same place. */}
                        <span className="cost-track" aria-hidden="true">
                          {!!b.turns && <span className="cost-bar" style={{ width: `${Math.max(2, share(b.tokens))}%` }} />}
                        </span>
                        <span>{BLOCK_LABEL(t, b.key)}</span>
                        <span className="muted small num">
                          {!b.turns ? (
                            t('未知', 'unknown')
                          ) : (
                            <>
                              {/* A CLI may load tools only when it needs them, so not every definition was sent. */}
                              {b.key === 'tools' ? t('最多 ', 'at most ') : b.key === 'cli' ? t('約 ', 'about ') : ''}
                              {fmtTokens(b.tokens)} tokens{t('，', ', ')}{t(`佔 ${share(b.tokens)}%，${b.turns} 次`, `${share(b.tokens)}%, ${b.turns} turn(s)`)}
                              {b.key === 'cli' && starts!.turns > b.turns && t(`，另 ${starts!.turns - b.turns} 次未知`, `, ${starts!.turns - b.turns} more unknown`)}
                            </>
                          )}
                        </span>
                      </li>
                    ))}
                  </ul>
                  {!!data.cut.length && (
                    <p className="muted small">
                      {t('為了放進模型而截掉、沒有送出的部分：', 'Cut to fit the model, not sent: ')}
                      {data.cut.map((c) => `${BLOCK_LABEL(t, c.key)} ${c.chars.toLocaleString()} ${t('字元', 'chars')}`).join('；')}
                    </p>
                  )}
                  <Hint
                    className="muted tiny"
                    text={
                      starts
                        ? t(
                            `這是 agent 讀入的內容，各部分分開估算（全程 ${data.turns} 輪；每個 agent 只保留最近 40 輪的逐輪明細，但這裡的統計涵蓋全程）。工具說明和 CLI 自帶的內容每段新對話各算一次，之後每次呼叫模型都會再讀一次，大多來自快取，所以不是花費或額度的占比。CLI 自帶的內容是第一次呼叫的輸入扣掉 Aivenue 的 prompt 和工具說明，包含它的系統指示、工具、MCP、Skill 和 CLAUDE.md；有些 CLI 用到工具才載入，所以工具說明寫「最多」，CLI 自帶的內容可能更多。對話歷史和工具輸出不在這裡。`,
                            `What the agents read, estimated part by part (${data.turns} turns over the whole run; each agent keeps per-turn detail for its latest 40 turns only, but these totals cover the whole run). The tool definitions and what the CLI brings count once per new conversation; every later model call reads them again, most of it from the cache, so this is not a share of the cost or the quota. What the CLI brings is the input of the first call without Aivenue's prompt and tool definitions: its own system prompt and tools, and the MCP servers, skills and CLAUDE.md it loads. Some CLIs load tools only when they need them, so the definitions are "at most" and the CLI may bring more. Conversation history and tool output are not here.`,
                          )
                        : t(
                            `這是 Aivenue 每次實際送出的 prompt 各部分的大小（每部分各自估算 token，全程 ${data.turns} 輪；每個 agent 只保留最近 40 輪的逐輪明細，但這裡的統計涵蓋全程）。它不等於供應商實際計費的輸入：對話歷史、工具輸出、快取都不在這裡。`,
                            `The sizes of the parts of each prompt Aivenue actually sent (tokens estimated per part, ${data.turns} turns over the whole run; each agent keeps per-turn detail for its latest 40 turns only, but these totals cover the whole run). Not what the provider billed: conversation history, tool output and caching are not here.`,
                          )
                    }
                  />
                </section>
              )}
            </>
          )}
        </div>
    </Dialog>,
    document.body,
  );
}
