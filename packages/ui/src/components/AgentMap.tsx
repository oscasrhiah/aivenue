import { useEffect, useMemo, useRef, useState } from 'react';
import { graphLookupsByTool, graphUsage } from '../../../core/src/graphUsage';
import { ArrowLeft, CircleCheck, CircleDashed, CircleStop, CircleX, CornerDownRight, Hourglass, LoaderCircle, Pause, RotateCw, Square, TimerReset, X, type LucideIcon } from 'lucide-react';
import { Ico } from '../icons';
import { Dialog } from './Kit';
import type { AgentRunInfo, ProviderInfo, WorkflowRun } from '../../../core/src/types';
import { hub, useAgentEvents } from '../api';
import { failureLabel } from './AgentTurn';
import { sayFailed } from './Ask';
import { useT } from '../i18n';
import { agentRole, agentStatus, cx, elapsed, firstLine, fmtTokens, modelLabel, providerColor, providerName, resetWord, roleLabel, roleTone, subTitle, workedFrom } from '../util';
import { Clamp } from './Clamp';
import { isLive, lastAction, quietText } from '../timeline';
import { SwitchProvider } from './RunTools';
import { ProcessWindow } from './DetailWindows';
import type { TrackedProcess } from '../../../core/src/types';
import { Markdown } from './Markdown';
import { tokenTips } from '../tokenCells';
import { Transcript, visible } from './Transcript';

type T = ReturnType<typeof useT>;

/** Re-render every second while something runs, so elapsed times tick. */
function useTick(on: boolean) {
  const [, set] = useState(0);
  useEffect(() => {
    if (!on) return;
    const id = setInterval(() => set((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [on]);
}

/** The error text a stopped agent gets (agentRunner): the status says it already. */
const ABORT_MARK = /^(已取消|已停止|Cancelled|Stopped)$/;

/** What the agent is for: a sub-agent's task, or its role in the workflow. */
function titleOf(t: T, a: AgentRunInfo): string {
  if (a.role === 'subagent') return subTitle(a) || t('子 agent', 'Sub-agent');
  if (a.role === 'advisor') return subTitle(a) ? `${agentRole(t, a)} · ${subTitle(a)}` : agentRole(t, a);
  return `${roleLabel(t, a.role)}${a.round ? ` ${t(`第 ${a.round} 輪`, `round ${a.round}`)}` : ''}`;
}

const tokensOf = (a: AgentRunInfo) => (a.tokens ? a.tokens.input + a.tokens.output : 0);

function byStart(a: AgentRunInfo, b: AgentRunInfo) {
  return (a.startedAt ?? Number.MAX_SAFE_INTEGER) - (b.startedAt ?? Number.MAX_SAFE_INTEGER);
}

/** "Agent map": every agent of the conversation as a tree (who started whom); click one for its details. */
export function AgentMap({ run, providers, onClose }: { run: WorkflowRun; providers: ProviderInfo[]; onClose: () => void }) {
  const t = useT();
  const [selected, setSelected] = useState<string | undefined>();
  const [proc, setProc] = useState<TrackedProcess>();
  // The clicked card and the back button leave the page as the view changes: the focus goes to the back button when
  // an agent opens, and back to that agent's card on the map.
  const backBtn = useRef<HTMLButtonElement>(null);
  const shown = useRef<string | undefined>(undefined);
  useEffect(() => {
    const was = shown.current;
    shown.current = selected;
    if (selected === was) return;
    if (selected) backBtn.current?.focus();
    else if (was) document.querySelector<HTMLElement>(`.am-modal .am-node[data-am-id="${CSS.escape(was)}"]`)?.focus();
  }, [selected]);
  // Closed agents leave the map (their records stay in the conversation).
  const agents = Object.values(run.agents).filter((a) => a.role !== 'test' && !a.closed);
  useTick(agents.some(isLive));

  const roots = agents.filter((a) => !a.parentId || !run.agents[a.parentId]).sort(byStart);
  const childrenOf = (id: string) => agents.filter((a) => a.parentId === id).sort(byStart);
  const subs = agents.filter((a) => a.role === 'subagent' || a.role === 'advisor').length;
  const working = agents.filter((a) => agentState(t, run, a).works).length;
  const current = selected ? run.agents[selected] : undefined;
  const sections = groupRoots(roots);
  // A conversation of several messages: number them in the section titles.
  const messages = [...new Set(sections.map((s) => s.workflowId))];
  const stageName = (s?: string) => (s === 'plan' ? t('計畫', 'Plan') : s === 'implement' ? t('實作與審查', 'Implement & review') : s === 'verify' ? t('目標驗收', 'Goal verification') : t('其他', 'Other'));

  // An agent with the agents it started hanging below it.
  const tree = (a: AgentRunInfo) => {
    const kids = childrenOf(a.id);
    return (
      <div className="am-tree" key={a.id}>
        <Node t={t} run={run} agent={a} providers={providers} onOpen={() => setSelected(a.id)} />
        {kids.length > 0 && <div className="am-sub">{kids.map(tree)}</div>}
      </div>
    );
  };

  return (
    <>
      <Dialog
        className="am-modal"
        size="xl"
        onClose={onClose}
        // Esc steps back from an agent to the map first, then closes the map.
        onEscape={() => (current ? setSelected(undefined) : onClose())}
        lead={
          current ? (
            <button ref={backBtn} type="button" className="icon-btn" onClick={() => setSelected(undefined)} aria-label={t('返回分工圖', 'Back to the agent map')} title={t('返回', 'Back')}>
              <Ico i={ArrowLeft} size={16} />
            </button>
          ) : undefined
        }
        title={current ? <span className="am-detail-title">{titleOf(t, current)}</span> : t('分工圖', 'Agent map')}
      >
        {current ? (
          <Detail t={t} run={run} agent={current} providers={providers} onOpen={setSelected} />
        ) : (
          <>
            <div className="muted small num">
              {t(`${agents.length} 個 agent`, `${agents.length} agents`)}
              {subs > 0 && t(`，其中 ${subs} 個由其他 agent 派出`, `, ${subs} of them started by another agent`)}
              {working > 0 && t(`，${working} 個執行中`, `, ${working} running`)}
              {' · '}
              {t('點一下 agent 看詳細內容', 'click an agent for details')}
            </div>
            {agents.length === 0 ? (
              <div className="muted">{t('還沒有 agent 開始工作。', 'No agent has started yet.')}</div>
            ) : (
              <div className="am-canvas">
                {sections.map((sec, i) => (
                  <section className="am-stage" key={i}>
                    <div className="am-stage-head">
                      <span>{messages.length > 1 ? t(`第 ${messages.indexOf(sec.workflowId) + 1} 則訊息 · `, `Message ${messages.indexOf(sec.workflowId) + 1} · `) : ''}{stageName(sec.stage)}</span>
                    </div>
                    {sec.rows.map((row, j) => (
                      <div className="am-round" key={j}>
                        <div className="am-round-label">{row.round ? t(`第 ${row.round} 輪`, `Round ${row.round}`) : ''}</div>
                        <div className="am-round-body">
                          {row.agents.map((a, k) => (
                            <div className="am-step" key={a.id}>
                              {k > 0 && <span className="am-arrow" aria-hidden="true" />}
                              {tree(a)}
                            </div>
                          ))}
                          <RoundProcesses t={t} run={run} agents={row.agents} onOpen={setProc} />
                        </div>
                      </div>
                    ))}
                  </section>
                ))}
              </div>
            )}
          </>
        )}
      </Dialog>
      {proc && <ProcessWindow run={run} pid={proc.pid} workflowId={proc.workflowId} providers={providers} onClose={() => setProc(undefined)} />}
    </>
  );
}

type Section = { stage?: string; workflowId: string; rows: { round?: number; agents: AgentRunInfo[] }[] };

/**
 * The main agents in start order, grouped into stages (plan, implement…) and rounds within a stage. A follow-up message
 * that starts the stage over (its round goes back to 1) opens a new section, so each request reads top to bottom.
 */
function groupRoots(roots: AgentRunInfo[]): Section[] {
  const out: Section[] = [];
  let last: { stage?: string; round: number; workflowId: string } | undefined;
  for (const a of roots) {
    const round = a.round ?? 0;
    let sec = out[out.length - 1];
    // Each message of a conversation (its own workflow) gets its own sections.
    if (!sec || !last || sec.stage !== a.stage || sec.workflowId !== a.workflowId || (a.stage && round < last.round)) {
      sec = { stage: a.stage, workflowId: a.workflowId, rows: [] };
      out.push(sec);
    }
    // Agents with no round (direct answers, retries outside the loop) each get a row of their own.
    let row = round ? sec.rows.find((r) => r.round === round) : undefined;
    if (!row) sec.rows.push((row = { round: round || undefined, agents: [] }));
    row.agents.push(a);
    last = { stage: a.stage, round, workflowId: a.workflowId };
  }
  return out;
}

const STATUS_ICON: Record<AgentRunInfo['status'], LucideIcon> = { queued: CircleDashed, running: LoaderCircle, paused: Pause, completed: CircleCheck, failed: CircleX, cancelled: CircleStop };

/**
 * An agent's state, the same in the map, the lists and the windows, and as its card says it: paused with its workflow,
 * whatever it waited for; else waiting for its account's quota to reset. `works`: it is at work now, so its icon turns and
 * it counts as running.
 */
export function agentState(t: T, run: WorkflowRun, a: AgentRunInfo) {
  const paused = run.status === 'paused';
  if (a.resetsAt && !paused) return { icon: TimerReset, label: resetWord(t, a.resetsAt), cls: 'muted', works: false };
  const s = paused && isLive(a) ? 'paused' : a.status;
  return { icon: STATUS_ICON[s], ...agentStatus(t, s), works: s === 'running' };
}

/** An agent's state as an icon and a word (not a coloured dot alone); also the detail windows' (DetailWindows.tsx). */
export function Status({ t, run, agent, small }: { t: T; run: WorkflowRun; agent: AgentRunInfo; small?: boolean }) {
  const st = agentState(t, run, agent);
  return (
    <span className={cx('state-word', st.cls, small && 'small')}>
      <Ico i={st.icon} size={small ? 14 : 16} className={st.works ? 'spin' : undefined} />
      {st.label}
    </span>
  );
}

/** What a helper came back with, in one line (or why it failed). A stopped agent's error is only the abort marker (已停止 / older 已取消), which the status already says. */
export const cameBack = (a: AgentRunInfo, max = 80) =>
  a.status === 'failed' || a.status === 'cancelled' ? (a.error && !(a.status === 'cancelled' && ABORT_MARK.test(a.error)) ? firstLine(a.error, max) : '') : firstLine(a.finalText, max);

function Node({ t, run, agent, providers, onOpen }: { t: T; run: WorkflowRun; agent: AgentRunInfo; providers: ProviderInfo[]; onOpen: () => void }) {
  const tokens = tokensOf(agent);
  const main = agent.role !== 'subagent' && agent.role !== 'advisor';
  const files = agent.stats.filesChanged.length;
  const outcome = main || isLive(agent) ? '' : cameBack(agent);
  const doing = isLive(agent) && lastAction(t, run, agent);
  return (
    <button className={cx('am-node', roleTone(agent.role), main && 'am-root', isLive(agent) && 'live')} data-am-id={agent.id} onClick={onOpen} title={agent.brief ?? agent.task}>
      <div className="am-node-title">
        {/* The round is on the row's label already. */}
        <span className="am-title-text">{main ? roleLabel(t, agent.role) : titleOf(t, agent)}</span>
      </div>
      <div className="am-node-meta">
        <span className="am-mark" style={{ background: providerColor(agent.provider) }} />
        {providerName(providers, agent.provider)}
        {' · '}
        {agent.model ? modelLabel(agent.model) : t('預設模型', 'default model')}
      </div>
      <div className="am-node-meta muted num" title={[tokens > 0 ? `${fmtTokens(tokens)} tokens` : '', agent.stats.tools > 0 ? t(`${agent.stats.tools} 個動作`, `${agent.stats.tools} actions`) : '', files > 0 ? t(`改了 ${files} 個檔案`, `${files} file(s) changed`) : ''].filter(Boolean).join(t('，', ', ')) || undefined}>
        <Status t={t} run={run} agent={agent} small />
        {agent.startedAt ? ` · ${elapsed(workedFrom(agent), agent.endedAt)}` : ''}
      </div>
      {!main && (
        <div className="am-node-tags">
          <span className="am-tag">{agent.readonly ? t('唯讀', 'read-only') : t('可寫入', 'can write')}</span>
          {agent.rerunOf && <span className="am-tag">{t('重跑', 're-run')}</span>}
          {agent.handoff && <span className="am-tag">{t('已交接', 'handed off')}</span>}
          {agent.failure && agent.status !== 'completed' && <span className="am-tag warn">{agent.failure.kind}</span>}
        </div>
      )}
      {doing && <div className="am-node-doing">{doing}</div>}
      {outcome && (
        <div className={cx('am-node-result', agent.status === 'failed' && 'err')}>
          <Ico i={agent.status === 'completed' ? CornerDownRight : CircleX} size={14} /> {outcome}
        </div>
      )}
    </button>
  );
}

function Detail({ t, run, agent, providers, onOpen }: { t: T; run: WorkflowRun; agent: AgentRunInfo; providers: ProviderInfo[]; onOpen: (id: string) => void }) {
  // In a conversation's map the agent may belong to an earlier message (its own workflow).
  const events = useAgentEvents(agent.workflowId ?? run.id, agent.id);
  const [raw, setRaw] = useState(false);
  const parent = agent.parentId ? run.agents[agent.parentId] : undefined;
  const kids = Object.values(run.agents)
    .filter((a) => a.parentId === agent.id)
    .sort(byStart);
  const tokens = agent.tokens;
  const tips = tokenTips(t, !!agent.observed?.splitUnknown);
  const steps = visible(events, raw);
  const usage = useMemo(() => graphUsage(events), [events]);
  const lookups = useMemo(() => graphLookupsByTool(events), [events]);
  const answer = agent.finalText?.trim();
  return (
    <>
      <div className="am-facts">
        <div>
          <Status t={t} run={run} agent={agent} />
          {' · '}
          <span className="am-mark" style={{ background: providerColor(agent.provider) }} />
          {providerName(providers, agent.provider)}
        </div>
        <div className="muted">
          {parent ? (
            <>
              {t('由 ', 'Spawned by ')}
              <button className="link" onClick={() => onOpen(parent.id)}>
                {providerName(providers, parent.provider)} · {titleOf(t, parent)}
              </button>
              {t(' 派出', '')}
            </>
          ) : (
            t('工作流的主要 agent', 'A main agent of the workflow')
          )}
        </div>
        {/* Round D: one fact per row instead of a line of seven 「·」 (every fact kept). */}
        <dl className="dw-stats am-stats">
          <div>
            <dt>{t('模型', 'Model')}</dt>
            <dd>
              <b>{agent.model ? modelLabel(agent.model) : t('預設模型', 'default model')}</b>
            </dd>
          </div>
          {agent.servedBy?.length ? (
            <div>
              <dt>{t('實際回答', 'Served by')}</dt>
              <dd>{agent.servedBy.join('、')}</dd>
            </div>
          ) : null}
          {agent.effort && (
            <div>
              <dt>{t('推理強度', 'Effort')}</dt>
              <dd>{agent.effort}</dd>
            </div>
          )}
          <div>
            <dt>{t('角色', 'Role')}</dt>
            <dd>
              {agentRole(t, agent)}
              {agent.readonly && t('，唯讀', ', read-only')}
            </dd>
          </div>
          <div>
            <dt>{t('耗時', 'Time')}</dt>
            <dd className="num">{agent.startedAt ? elapsed(workedFrom(agent), agent.endedAt) : '—'}</dd>
          </div>
          {/* One figure per cell (they used to share one, wrapping): the total, then its parts, cache reads apart. */}
          {tokens && (
            <>
              <div title={tips.total}>
                <dt>{t('token 合計', 'Tokens')}</dt>
                <dd className="num">{fmtTokens(tokens.input + tokens.output)}</dd>
              </div>
              <div title={tips.input}>
                <dt>{t('輸入', 'Input')}</dt>
                <dd className="num">{fmtTokens(tokens.input)}</dd>
              </div>
              <div>
                <dt>{t('輸出', 'Output')}</dt>
                <dd className="num">{fmtTokens(tokens.output)}</dd>
              </div>
              {tokens.cached ? (
                <div title={tips.cached}>
                  <dt>{t('快取讀取', 'Cache reads')}</dt>
                  <dd className="num">{fmtTokens(tokens.cached)}</dd>
                </div>
              ) : null}
            </>
          )}
          <div>
            <dt>{t('動作', 'Actions')}</dt>
            <dd className="num">{agent.stats.tools}</dd>
          </div>
          {agent.stats.commands > 0 && (
            <div>
              <dt>{t('指令', 'Commands')}</dt>
              <dd className="num">{agent.stats.commands}</dd>
            </div>
          )}
          {/* How much it used the project graph (graphUsage.ts counts like the user's graphify-usage script). */}
          <div title={[t('Graphify 與 CodeGraph 的查詢：指令與查圖工具', 'Graphify and CodeGraph lookups: commands and graph tools'), ...lookups.map(([n, k]) => `${n} × ${k}`)].join('\n')}>
            <dt>{t('查圖', 'Graph lookups')}</dt>
            <dd className="num">{usage.graph}</dd>
          </div>
          <div title={t('rg、grep、ls、cat 這類指令，以及搜尋與讀檔工具', 'rg, grep, ls, cat and similar commands, and search and read tools')}>
            <dt>{t('grep／讀檔', 'grep / reads')}</dt>
            <dd className="num">{usage.search}</dd>
          </div>
          <div title={t('第一次查圖之前做的 grep 與讀檔；沒有查圖時顯示 —', 'grep and reads before its first graph lookup; — when it never looked anything up in the graph')}>
            <dt>{t('查圖前 grep／讀檔', 'grep / reads before graph')}</dt>
            <dd className="num">{usage.graph ? usage.before : '—'}</dd>
          </div>
          {usage.build > 0 && (
            <div title={t('graphify update 與 codegraph init、index、sync 指令', 'graphify update and codegraph init, index and sync commands')}>
              <dt>{t('建圖', 'Graph builds')}</dt>
              <dd className="num">{usage.build}</dd>
            </div>
          )}
          {agent.stats.filesChanged.length > 0 && (
            <div>
              <dt>{t('檔案', 'Files')}</dt>
              <dd className="num">{agent.stats.filesChanged.length}</dd>
            </div>
          )}
          {agent.observed?.events ? (
            <div>
              <dt>{t('花費', 'Cost')}</dt>
              <dd className="num">{agent.observed.costUnknown || agent.observed.costUsd === undefined ? t('未知', 'unknown') : `${agent.observed.costUsd.toFixed(4)}`}</dd>
            </div>
          ) : null}
        </dl>
      </div>

      <AgentActions t={t} run={run} agent={agent} />

      {(agent.role === 'subagent' || agent.role === 'advisor') && agent.task && (
        <div className="am-section">
          <div className="am-label">
            {agent.role === 'advisor' ? t('問題', 'Question') : t('任務', 'Task')}
            {agent.role === 'subagent' && <span className="muted"> · {agent.readonly ? t('唯讀', 'read-only') : t('可寫入', 'can write')}</span>}
          </div>
          <Clamp height={110} more={t('展開任務全文', 'Show the full task')}>
            <div className="am-task">{agent.brief ?? agent.task}</div>
          </Clamp>
        </div>
      )}

      {agentState(t, run, agent).works && (
        <div className="am-section">
          <div className="am-label">{t('正在做', 'Doing now')}</div>
          <div className="working">
            <Ico i={LoaderCircle} size={14} className="spark spin" /> {[quietText(t, run, agent), agent.activity?.replace(/^\S+\s/, '')].filter(Boolean).join(' · ') || (agent.lastEventAt ? t('正在處理', 'working') : t('啟動中…', 'Starting…'))}
          </div>
        </div>
      )}

      {kids.length > 0 && (
        <div className="am-section">
          <div className="am-label">{t(`派出的 agent · ${kids.length}`, `Agents it started · ${kids.length}`)}</div>
          <div className="am-kid-list">
            {kids.map((k) => (
              <button key={k.id} className="am-kid" onClick={() => onOpen(k.id)}>
                <Status t={t} run={run} agent={k} small /> <b>{titleOf(t, k)}</b>
                <span className="muted" title={k.model ? modelLabel(k.model) : t('預設模型', 'default model')}>
                  {' '}
                  · {providerName(providers, k.provider)}
                  {!isLive(k) && firstLine(k.finalText, 60) ? ` — ${firstLine(k.finalText, 60)}` : ''}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      {!isLive(agent) && answer && (
        <div className="am-section">
          <div className="am-label">{t('結果', 'Result')}</div>
          <Clamp height={260} more={t('展開完整結果', 'Show the full result')}>
            <Markdown className="am-answer" text={answer.length > 20000 ? answer.slice(0, 20000) + '\n…' : answer} />
          </Clamp>
        </div>
      )}
      {agent.status === 'failed' && agent.error && (
        <div className="tx-err">
          <Ico i={CircleX} size={14} /> {agent.error}
        </div>
      )}

      {agent.stats.filesChanged.length > 0 && (
        <div className="am-section">
          <div className="am-label" title={t('只算 agent 用編輯工具改的檔案', "Only files the agent changed with its edit tool")}>
            {t('改過的檔案', 'Files changed')}
          </div>
          <div className="am-files mono small">
            {agent.stats.filesChanged.map((f) => (
              <div key={f}>{f}</div>
            ))}
          </div>
        </div>
      )}
      {(agent.stats.filesMaybeChanged?.length ?? 0) > 0 && (
        <div className="am-section">
          <div className="am-label">{t('可能改動的檔案：編輯失敗，請確認', 'Possibly changed: the edit failed, check them')}</div>
          <div className="am-files mono small">
            {agent.stats.filesMaybeChanged!.map((f) => (
              <div key={f}>{f}</div>
            ))}
          </div>
        </div>
      )}

      <div className="am-section">
        <div className="am-label row gap">
          <span className="grow">{t(`處理過程 · ${steps.length} 個步驟`, `What it did · ${steps.length} steps`)}</span>
          <label className="toggle">
            <input type="checkbox" checked={raw} onChange={(e) => setRaw(e.target.checked)} /> {t('原始紀錄', 'Raw log')}
          </label>
        </div>
        {events.length ? <Transcript events={events} raw={raw} /> : <div className="muted small">{t('載入中…', 'Loading…')}</div>}
      </div>
    </>
  );
}

/** Stop, re-run and close one agent; plus why it failed or what it waits for. */
function AgentActions({ t, run, agent }: { t: T; run: WorkflowRun; agent: AgentRunInfo }) {
  const live = run.status === 'running' || run.status === 'paused' || run.status === 'waiting_human';
  const act = (method: string) => hub.call(method, { workflowId: agent.workflowId ?? run.id, agentId: agent.id }).catch(sayFailed(t));
  const parentLive = !agent.parentId || isLive(run.agents[agent.parentId] ?? agent);
  const canRerun = live && ((agent.role === 'subagent' && parentLive) || (agent.role !== 'subagent' && agent.role !== 'advisor' && agent.status === 'running'));
  return (
    <div className="am-section">
      {agent.waiting && (
        <div className="small state-word warn">
          <Ico i={Hourglass} size={14} /> {agent.waiting}
        </div>
      )}
      {agent.failure && agent.status !== 'completed' && !agent.resetsAt && (
        <div className="small warn-text">
          {failureLabel(t, agent.failure.kind)}{t('：', ': ')}{agent.failure.action}
        </div>
      )}
      {agent.endedWithoutResult && <div className="small warn-text">{t('已結束，未交出結果', 'Ended without handing in a result')}</div>}
      {live && agent.role !== 'compactor' && (
        <div className="row gap">
          {isLive(agent) && (
            <button className="btn small ghost danger" onClick={() => act('agents.stop')}>
              <Ico i={Square} size={14} /> {t('停止', 'Stop')}
            </button>
          )}
          {canRerun && (
            <button className="btn small ghost" onClick={() => act('agents.rerun')}>
              <Ico i={RotateCw} size={14} /> {agent.role === 'subagent' ? t('重跑', 'Re-run') : t('重新派發', 'Re-dispatch')}
            </button>
          )}
          {live && agent.role === 'subagent' && parentLive && <SwitchProvider workflowId={agent.workflowId ?? run.id} agentId={agent.id} urgent={agent.failure?.kind === 'quota' || agent.failure?.kind === 'rate_limit'} />}
          {agent.role === 'subagent' && !isLive(agent) && (
            <button className="btn small ghost" onClick={() => act('agents.close')}>
              <Ico i={X} size={14} /> {t('關閉', 'Close')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** The background processes started in a round (by its agents or their helpers): kind, state, last progress. */
function RoundProcesses({ t, run, agents, onOpen }: { t: T; run: WorkflowRun; agents: AgentRunInfo[]; onOpen: (p: TrackedProcess) => void }) {
  const ids = new Set<string>();
  const add = (id: string) => {
    ids.add(id);
    for (const a of Object.values(run.agents)) if (a.parentId === id && !ids.has(a.id)) add(a.id);
  };
  agents.forEach((a) => add(a.id));
  const procs = (run.processes ?? []).filter((p) => ids.has(p.agentId));
  if (!procs.length) return null;
  return (
    <div className="am-procs">
      <div className="am-procs-label">{t('背景程序', 'Background')}</div>
      {procs.map((p) => {
        const kind = p.watchFile ? t('下載／寫檔', 'Download / write') : p.log ? t('有日誌', 'Logged') : t('程序', 'Process');
        const done = !p.alive;
        const incomplete = done && p.lastPercent !== undefined && p.lastPercent < 100;
        const state = !done ? t('執行中', 'running') : incomplete ? t('未完成', 'incomplete') : t('已結束', 'ended');
        return (
          <button key={`${p.workflowId ?? ''}${p.pid}`} className={cx('am-proc', !done && 'live', incomplete && 'warn')} onClick={() => onOpen(p)} title={t('點一下查看進度、速度與日誌', 'Click to see its progress, speed and log')}>
            <div className="am-proc-title">{p.purpose}</div>
            <div className="am-proc-meta">
              <span className="am-tag">{kind}</span>
              {p.detected && <span className="am-tag" title={t('agent 沒有登記它，是 Aivenue 從 agent 執行的指令偵測到的', 'The agent did not register it; Aivenue found it from the commands the agent ran')}>{t('自動偵測', 'detected')}</span>}
              <span className={cx('am-tag', incomplete && 'warn')}>{state}</span>
              {p.lastPercent !== undefined && <span className="am-tag num">{Math.round(p.lastPercent)}%</span>}
            </div>
            {p.lastPercent !== undefined && (
              <div className="dw-bar">
                <div className={cx('dw-fill', incomplete ? 'err' : p.lastPercent >= 100 ? 'ok' : undefined)} style={{ width: `${Math.min(100, p.lastPercent)}%` }} />
              </div>
            )}
            <div className="am-proc-pid muted num">PID {p.pid}{p.endedAt ? ` · ${elapsed(p.startedAt, p.endedAt)}` : ''}</div>
          </button>
        );
      })}
    </div>
  );
}
