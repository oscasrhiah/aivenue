import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, GripVertical } from 'lucide-react';
import type { ProviderUsage } from '../../../core/src/types';
import { hub, readUsage, useHostInfo, useProviders, useUsage } from '../api';
import { ACCENTS, saveSettings, useAppSettings, useT } from '../i18n';
import { cx, fmtTokens, modelLabel, providerColor, providerName } from '../util';
import { Ico } from '../icons';
import { ProvidersPane } from './Providers';
import { useDragOrder, type DragProps } from '../components/DragOrder';
import { CapabilitiesPane } from './Capabilities';
import { MemoryPane } from './Memory';
import { Hint, Seg } from '../components/Kit';
import { UpdateLink } from '../components/UpdateLink';

type Tab = 'general' | 'providers' | 'capabilities' | 'usage' | 'memory';

/** One setting: its name and a line on what it does on the left, its control on the right (stacked in a narrow column). */
function GeneralPane() {
  const t = useT();
  const s = useAppSettings();
  const host = useHostInfo();
  return (
    <div className="pane">
      <div className="pane-head">
        <h2>{t('一般', 'General')}</h2>
      </div>
      {!!host?.brokenFiles?.length && (
        <div className="note warn broken-files" role="status">
          {host.brokenFiles.map((kept) => (
            <div key={kept}>{t(`${kept.split('.broken-')[0]} 讀不出來，已改名保留為 ${kept}。`, `${kept.split('.broken-')[0]} could not be read and was kept as ${kept}.`)}</div>
          ))}
          {t('如果少了設定，原本的內容還在保留的檔案裡，就放在下方的資料位置；不需要時刪掉檔案，這裡就不再提醒。', 'If settings are missing, what they were is still in the kept file, in the data folder shown below. Delete it when you no longer need it, and this note goes too.')}
        </div>
      )}
      <div className="settings-group">
        <section className="setting">
          <div>
            <div className="setting-title">{t('外觀', 'Appearance')}</div>
            <div className="setting-desc">
              {t('跟隨系統，或固定淺色／深色。', 'Follow the system, or force light / dark.')}
              {host?.host === 'vscode' && ` ${t('在 VS Code 中會沿用編輯器的佈景主題色彩。', 'Inside VS Code the editor theme colors are used.')}`}
            </div>
          </div>
          <Seg
            label={t('外觀', 'Appearance')}
            value={s.theme}
            onChange={(v) => saveSettings({ theme: v })}
            choices={[
              { value: 'system', label: t('系統', 'System') },
              { value: 'light', label: t('淺色', 'Light') },
              { value: 'dark', label: t('深色', 'Dark') },
            ]}
          />
        </section>
        <section className="setting">
          <div>
            <div className="setting-title">{t('強調色', 'Accent color')}</div>
            <div className="setting-desc">{t('按鈕焦點、連結與進度指示的顏色', 'Used for focus, links and progress indicators')}</div>
          </div>
          <div className="swatches" role="group" aria-label={t('強調色', 'Accent color')}>
            {ACCENTS.map((a) => (
              <button key={a.id} type="button" className={cx('swatch', s.accent === a.id && 'on')} style={{ background: a.id }} title={t(a.zh, a.en)} aria-label={t(a.zh, a.en)} aria-pressed={s.accent === a.id} onClick={() => saveSettings({ accent: a.id })} />
            ))}
            <label className="swatch custom" title={t('自訂', 'Custom')}>
              <input type="color" aria-label={t('自訂強調色', 'Custom accent color')} value={s.accent} onChange={(e) => saveSettings({ accent: e.target.value })} />
            </label>
          </div>
        </section>
        <section className="setting">
          <div>
            <div className="setting-title">{t('語言', 'Language')}</div>
            <Hint className="setting-desc" text={t('介面與 Aivenue 訊息的語言。agent 會用你任務描述的語言回覆。', 'Language of the interface and Aivenue messages. Agents reply in the language of your task.')} />
          </div>
          <select aria-label={t('語言', 'Language')} value={s.locale} onChange={(e) => saveSettings({ locale: e.target.value as 'zh-TW' | 'en' })}>
            <option value="zh-TW">繁體中文</option>
            <option value="en">English</option>
          </select>
        </section>
        <section className="setting">
          <div>
            <div className="setting-title">{t('閒置後關閉', 'Close when idle')}</div>
            <Hint
              className="setting-desc"
              text={t(
                '常駐的 CLI 在工作流結束、閒置超過這段時間後關閉，執行中一律不關。Claude Code、Antigravity 等會在對話中保持執行，下一輪不用重新讀取全部內容；工作流還沒結束時（例如等額度重置）一律不關。選「不自動關閉」時，關閉 Aivenue 才會關。',
                'Kept CLIs close once idle this long after the workflow ends, never while it runs. Claude Code, Antigravity and similar CLIs stay running in a conversation so the next turn need not read everything again; while the workflow has not ended (e.g. waiting for a quota reset) they are never closed. With Never, they close when Aivenue closes.',
              )}
            />
          </div>
          <select aria-label={t('閒置後關閉', 'Close when idle')} value={String(s.cliIdleMinutes ?? 5)} onChange={(e) => saveSettings({ cliIdleMinutes: Number(e.target.value) })}>
            {[1, 5, 15, 30, 60, 180].map((m) => (
              <option key={m} value={m}>
                {m < 60 ? t(`${m} 分鐘`, `${m} min`) : t(`${m / 60} 小時`, `${m / 60} h`)}
              </option>
            ))}
            <option value="0">{t('不自動關閉', 'Never')}</option>
          </select>
        </section>
        <section className="setting">
          <div>
            <div className="setting-title">{t('重啟後接續', 'Resume after restart')}</div>
            <Hint
              className="setting-desc"
              text={t(
                'Aivenue 更新或重新啟動時還在執行的工作流，啟動後自動從中斷的階段與輪次接著做。只接續一天內中斷的，在等額度重置的則不限；每段對話只接續最新的一則；暫停中的不會自動接續，按「繼續」才接著做；你停止了 agent、還沒說接下來怎麼做的，按「接續」才接著做。選「手動接續」時，自己按「接續」。',
                'Workflows still running when Aivenue was updated or restarted go on by themselves from the stage and round they stopped in. Only those interrupted within a day, or at any time when they wait for a quota reset, and only the newest message of each conversation; paused ones wait until you press Continue, and those whose agent you stopped without saying what next until you press Resume. With Manual, press Resume yourself.',
              )}
            />
          </div>
          <select aria-label={t('重啟後接續', 'Resume after restart')} value={s.autoResume === false ? 'off' : 'on'} onChange={(e) => saveSettings({ autoResume: e.target.value === 'on' })}>
            <option value="on">{t('自動接續', 'Resume automatically')}</option>
            <option value="off">{t('手動接續', 'Manual')}</option>
          </select>
        </section>
        <section className="setting">
          <div>
            <div className="setting-title">{t('通知', 'Notifications')}</div>
            <Hint
              className="setting-desc"
              text={t(
                '你沒有在看 Aivenue 時通知你：桌面版用系統通知和工作列閃爍，VS Code 用右下角的訊息。內容只有對話名稱和狀態：等你回答、核准或決定，agent 10 分鐘沒有動靜，以及工作流已完成、未完成或失敗。選「只有等你處理時」，工作流結束就不通知。',
                'Tells you when you are not looking at Aivenue: the app with a system notification and a flashing taskbar button, VS Code with a message in its lower right corner. It holds only the name of the chat and its state: it waits for your answer, approval or decision, an agent has shown no activity for 10 minutes, or the workflow completed, ended incomplete or failed. With Only when needed, the end of a workflow is not announced.',
              )}
            />
          </div>
          <select aria-label={t('通知', 'Notifications')} value={s.notify ?? 'all'} onChange={(e) => saveSettings({ notify: e.target.value as 'all' | 'waiting' | 'off' })}>
            <option value="all">{t('全部', 'All')}</option>
            <option value="waiting">{t('只有等你處理時', 'Only when needed')}</option>
            <option value="off">{t('關閉', 'Off')}</option>
          </select>
        </section>
        <section className="setting">
          <div>
            <div className="setting-title">{t('檢查新版本', 'Check for updates')}</div>
            <Hint
              className="setting-desc"
              text={t(
                '每天最多向 GitHub 查詢一次，有新版本時在對話清單下方寫一行。只讀取發布頁上的版本和檔案時間，不送出其他資料，也不會自動下載或更新。',
                'Asks GitHub at most once a day and shows a line under the chat list when a newer version is out. It only reads the version and file times of the release page, sends nothing else, and never downloads or updates by itself.',
              )}
            />
          </div>
          <select aria-label={t('檢查新版本', 'Check for updates')} value={s.checkUpdates === false ? 'off' : 'on'} onChange={(e) => saveSettings({ checkUpdates: e.target.value === 'on' })}>
            <option value="on">{t('自動檢查', 'Automatic')}</option>
            <option value="off">{t('不檢查', 'Never')}</option>
          </select>
        </section>
        {/* A path, not a control: under its name, left-aligned over the whole width. */}
        <section className="setting">
          <div className="grow min0">
            <div className="setting-title">{t('資料位置', 'Data folder')}</div>
            <div className="setting-desc">{t('設定、對話紀錄與用量統計存放處', 'Where settings, chat logs and usage stats are stored')}</div>
            <code className="setting-code">{host?.dataDir}</code>
          </div>
        </section>
      </div>
    </div>
  );
}

/** A quota window shown the way the vendors' own apps do: the share that is LEFT, with the used share as detail. */
function Meter({ used, label, sub, detail, cap, children }: { used: number; label: string; sub?: string; detail?: string; cap?: number; children?: React.ReactNode }) {
  const t = useT();
  const left = Math.max(0, Math.min(100, 100 - used));
  const level = left <= 10 ? 'err' : left <= 30 ? 'warn' : '';
  return (
    <div className="meter">
      <div className="row between gap meter-head">
        <span>{label}</span>
        <span className={cx('nowrap num', level === 'err' ? 'err-text' : level === 'warn' ? 'warn-text' : 'muted')}>{t(`剩餘 ${left.toFixed(0)}%`, `${left.toFixed(0)}% left`)}</span>
      </div>
      <div className="meter-track">
        <div className={cx('meter-fill', level)} style={{ width: `${left}%` }} />
        {cap !== undefined && <div className="meter-cap" style={{ left: `${Math.max(0, 100 - cap)}%` }} title={`${cap}%`} />}
      </div>
      <div className="muted tiny num">
        {t(`已用 ${Math.max(0, Math.min(100, used)).toFixed(0)}%`, `${Math.max(0, Math.min(100, used)).toFixed(0)}% used`)}
        {sub ? ` · ${sub}` : ''}
      </div>
      {detail && <div className="muted tiny">{detail}</div>}
      {children}
    </div>
  );
}

/** The most of one quota window workflows may use: past it, they stop and ask (empty = no cap). */
function CapInput({ providerId, window, cap, used }: { providerId: string; window: string; cap?: number; used: number }) {
  const t = useT();
  const [value, setValue] = useState(cap === undefined ? '' : String(cap));
  const [error, setError] = useState<string>();
  useEffect(() => setValue(cap === undefined ? '' : String(cap)), [cap]);
  const save = (text: string) => {
    const n = text.trim() === '' ? undefined : Number(text);
    if (n === cap) return setError(undefined);
    if (n !== undefined && !(n > 0 && n <= 100)) return setError(t('請輸入 1 到 100', 'Enter 1 to 100'));
    hub
      .call('providers.setQuotaCap', { id: providerId, window, percent: n })
      .then(() => setError(undefined))
      .catch((e) => setError((e as Error).message));
  };
  return (
    <div className="cap-row tiny">
      <span className="muted">{t('上限：用到', 'Cap: stop at')}</span>
      <input
        type="number"
        className="cap-input"
        min={1}
        max={100}
        placeholder={t('不限', 'none')}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onBlur={() => save(value)}
        onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
        aria-label={t('用量上限百分比', 'Usage cap in percent')}
      />
      <span className="muted">{t('% 時暫停工作並問你', '% used, then pause and ask')}</span>
      {cap !== undefined && used >= cap && <span className="err-text">{t('已達上限', 'At the cap')}</span>}
      {cap !== undefined && (
        <button className="link tiny" onClick={() => (setValue(''), save(''))}>
          {t('取消上限', 'Remove the cap')}
        </button>
      )}
      {error && <span className="err-text">{error}</span>}
    </div>
  );
}

/** Antigravity's quota needs a Google sign-in of its own; this connects or disconnects it. */
function AntigravityConnect({ connected, error }: { connected: boolean; error?: string }) {
  const t = useT();
  const [waiting, setWaiting] = useState(false);
  const [authUrl, setAuthUrl] = useState<string>();
  const [fail, setFail] = useState<string>();
  const connect = () => {
    setFail(undefined);
    hub
      .call<{ authUrl: string; opened: boolean }>('quota.antigravity.connect')
      .then((r) => {
        // Browsers may block the pop-up; the link below always works.
        if (!r.opened) window.open(r.authUrl, '_blank', 'noopener');
        setAuthUrl(r.authUrl);
        setWaiting(true);
      })
      .catch((e) => setFail((e as Error).message));
  };
  if (connected)
    return (
      <button className="link tiny" onClick={() => hub.call('quota.antigravity.disconnect')}>
        {t('中斷 Google 連線', 'Disconnect Google')}
      </button>
    );
  return (
    <div className="stack">
      <Hint
        className="muted tiny"
        text={t('Antigravity 的額度要向 Google 查詢。連接一次 Google 帳號後，這裡會顯示每個模型的剩餘額度與重置時間；登入在 Google 官方頁面進行，Aivenue 不經手密碼。', "Antigravity's quota comes from Google. Connect your Google account once to see each model's remaining share and reset time here; you sign in on Google's own page and Aivenue never sees your password.")}
      />
      {(error || fail) && <div className="note warn small">{fail ?? error}</div>}
      <div className="row gap wrap">
        <button className="btn small" onClick={connect}>
          {t('連接 Google 帳號', 'Connect Google account')}
        </button>
        {waiting && <span className="muted tiny">{t('請在瀏覽器完成登入，完成後這裡會自動更新。', 'Finish signing in in the browser; this updates by itself.')}</span>}
        {authUrl && (
          <a className="link tiny" href={authUrl} target="_blank" rel="noopener noreferrer">
            {t('沒有跳出登入頁？點這裡開啟 Google 登入頁', 'No sign-in page? Open Google sign-in')}
          </a>
        )}
      </div>
    </div>
  );
}

/** One provider's usage: a section (no card) with its quota windows, a few numbers in rows, the last 14 days, by model. */
function UsageCard({ u, name, drag, caps }: { u: ProviderUsage; name: string; drag?: DragProps; caps?: Record<string, number> }) {
  const t = useT();
  const max = Math.max(1, ...u.daily.map((d) => d.input + d.output + d.cached));
  const windowLabel = (m: number) => (m >= 43200 ? t('每月', 'Monthly') : m >= 10080 ? t('每週', 'Weekly') : m >= 1440 ? t(`${Math.round(m / 1440)} 天`, `${Math.round(m / 1440)}-day`) : t(`${Math.round(m / 60)} 小時`, `${Math.round(m / 60)}-hour`));
  const resets = (ts?: number) => (ts ? t(`重置於 ${new Date(ts).toLocaleString()}`, `Resets ${new Date(ts).toLocaleString()}`) : undefined);
  return (
    <section className={cx('ucard', drag?.dragging && 'dragging', drag?.over)} {...drag?.row}>
      <div className="ucard-head">
        {drag && (
          <span className="prow-grip" title={t('拖動調整順序，供應商頁的「更多」選單也能上移下移', 'Drag to reorder; the More menu on the Providers page moves it too')} aria-hidden="true" {...drag.grip}>
            <Ico i={GripVertical} size={14} />
          </span>
        )}
        <span className="mark lg" style={{ background: providerColor(u.providerId) }} />
        <h3 className="grow">{name}</h3>
        {u.official?.plan && <span className="tag">{u.official.plan}</span>}
      </div>

      {u.official ? (
        <div className="stack">
          {u.officialError && <div className="note warn small">{t(`這次沒有讀到額度，下面是上一次讀到的。原因：${u.officialError}`, `The quota could not be read this time; below is the last reading. Reason: ${u.officialError}`)}</div>}
          {u.official.windows.map((w) => {
            // (quotaWindowKey in core/src/usage.ts)
            const key = `${w.minutes}:${w.id ?? w.label ?? ''}`;
            return (
              <Meter key={key} used={w.usedPercent} label={w.label ?? t(`${windowLabel(w.minutes)}額度`, `${windowLabel(w.minutes)} limit`)} sub={resets(w.resetsAt)} detail={w.detail} cap={caps?.[key]}>
                <CapInput providerId={u.providerId} window={key} cap={caps?.[key]} used={w.usedPercent} />
              </Meter>
            );
          })}
          {u.official.limitReached && <div className="note warn small">{t('目前已達用量上限，要等上面的重置時間。', 'The plan limit is reached right now; wait for the reset time above.')}</div>}
          {!!u.official.resetCredits && <div className="muted tiny">{t(`帳號還有 ${u.official.resetCredits} 次免費「額度重置」可用，在 Codex 裡使用。`, `The account has ${u.official.resetCredits} free limit reset(s) left; use them in Codex.`)}</div>}
          <div className="muted tiny">
            {u.official.source === 'antigravity-live'
              ? t(`來源：Google 即時查詢${u.official.account ? ` · ${u.official.account}` : ''}，${new Date(u.official.updatedAt).toLocaleTimeString()}`, `Source: live from Google${u.official.account ? ` · ${u.official.account}` : ''}, ${new Date(u.official.updatedAt).toLocaleTimeString()}`)
              : u.official.source === 'claude-live'
              ? t(`來源：Claude 即時查詢，與 Claude Code 的 /usage 相同，${new Date(u.official.updatedAt).toLocaleTimeString()}`, `Source: live from Claude, same as /usage in Claude Code, ${new Date(u.official.updatedAt).toLocaleTimeString()}`)
              : u.official.source === 'copilot-live'
              ? t(`來源：GitHub 即時查詢${u.official.account ? ` · ${u.official.account}` : ''}，${new Date(u.official.updatedAt).toLocaleTimeString()}`, `Source: live from GitHub${u.official.account ? ` · ${u.official.account}` : ''}, ${new Date(u.official.updatedAt).toLocaleTimeString()}`)
              : u.official.source === 'codex-live'
              ? t(`來源：Codex 即時查詢，${new Date(u.official.updatedAt).toLocaleTimeString()}`, `Source: live from Codex, ${new Date(u.official.updatedAt).toLocaleTimeString()}`)
              : t(`來源：Codex 本機紀錄，最後一次執行時的狀態，${new Date(u.official.updatedAt).toLocaleString()}`, `Source: Codex local log, as of its last run, ${new Date(u.official.updatedAt).toLocaleString()}`)}
          </div>
          {/* (Not read: the sign-in may have ended, so connecting again is offered, as without any reading.) */}
          {u.providerId === 'antigravity' && <AntigravityConnect connected={!u.officialError} />}
        </div>
      ) : u.providerId === 'antigravity' ? (
        <AntigravityConnect connected={false} error={u.officialError} />
      ) : u.officialError ? (
        <div className="note warn small">{u.officialError}</div>
      ) : (
        <div className="muted tiny">{t('此 CLI 沒有在本機提供官方剩餘額度，以下為 Aivenue 統計的用量。', 'This CLI does not expose its plan quota locally; below is usage tracked by Aivenue.')}</div>
      )}

      {u.limitHit && (
        <div className="note warn small">
          {t('最近一次達到用量上限：', 'Last limit hit: ')}
          {new Date(u.limitHit.at).toLocaleString()} — {u.limitHit.message}
        </div>
      )}

      <dl className="ustats">
        <div>
          <dt>{t('今日執行', 'Runs today')}</dt>
          <dd className="num">{u.today.runs}</dd>
        </div>
        <div>
          <dt>{t('今日 tokens', 'Tokens today')}</dt>
          <dd className="num">{fmtTokens(u.today.input + u.today.output)}</dd>
        </div>
        <div>
          <dt>{t('7 天 tokens', '7-day tokens')}</dt>
          <dd className="num">{fmtTokens(u.last7.input + u.last7.output)}</dd>
        </div>
        <div>
          <dt>{t('7 天估計費用', '7-day est. cost')}</dt>
          <dd className="num">{u.last7.costUsd > 0 ? `$${u.last7.costUsd.toFixed(2)}` : '—'}</dd>
        </div>
      </dl>

      <div className="spark-bars" title={t('近 14 天 tokens', 'Tokens, last 14 days')}>
        {u.daily.map((d) => {
          const total = d.input + d.output + d.cached;
          return <div key={d.date} className="bar" style={{ height: `${Math.max(2, (total / max) * 100)}%` }} title={`${d.date}: ${fmtTokens(total)} tokens · ${d.runs} runs`} />;
        })}
      </div>

      {!!u.models?.length && (
        <div className="umodels-wrap">
          <table className="umodels">
            <thead>
              <tr>
                <th>{t('依模型，近 7 天', 'By model, 7 days')}</th>
                <th>{t('今日', 'Today')}</th>
                <th>{t('7 天', '7 days')}</th>
                <th>{t('執行', 'Runs')}</th>
              </tr>
            </thead>
            <tbody>
              {u.models.map((m) => {
                const week = m.last7.input + m.last7.output;
                const all = u.last7.input + u.last7.output;
                return (
                  <tr key={m.model}>
                    <td title={m.model || undefined}>
                      <div className="umodel-name">{m.model ? modelLabel(m.model) : t('CLI 預設模型', 'CLI default model')}</div>
                      <div className="umodel-bar">
                        <span style={{ width: `${all ? Math.min(100, Math.max(2, (week / all) * 100)) : 0}%` }} />
                      </div>
                    </td>
                    <td>{fmtTokens(m.today.input + m.today.output)}</td>
                    <td>{fmtTokens(week)}</td>
                    <td>{m.last7.runs}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function UsagePane() {
  const t = useT();
  const usage = useUsage();
  const providers = useProviders();
  const [loading, setLoading] = useState(false);
  // Opening the page (and every minute while it stays open) re-reads everything, including live quotas.
  const refresh = (all = false) => {
    setLoading(true);
    // The button re-checks everything (sign-in and model lists too); the timer only the usage.
    Promise.all([readUsage(), all ? hub.call('providers.refresh', {}) : undefined])
      .catch(() => undefined)
      .finally(() => setLoading(false));
  };
  useEffect(() => {
    refresh();
    const timer = setInterval(() => refresh(), 60000);
    return () => clearInterval(timer);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const checkedAt = usage[0]?.checkedAt;
  // The cards follow the providers' order, and dragging them changes it (in Settings → Providers too).
  const ids = providers.map((p) => p.spec.id);
  const rank = (id: string) => (ids.includes(id) ? ids.indexOf(id) : ids.length);
  const sorted = [...usage].sort((a, b) => rank(a.providerId) - rank(b.providerId));
  const order = useDragOrder(sorted, (u) => u.providerId, (next) => {
    // The cards take the places the same providers had; the others (no card) stay where they are.
    const slots = ids.filter((id) => next.includes(id));
    let k = 0;
    const full = ids.map((id) => (slots.includes(id) ? next.filter((x) => ids.includes(x))[k++] : id));
    return hub.call('providers.setOrder', { ids: [...full, ...next.filter((x) => !ids.includes(x))] });
  }, 'x');
  return (
    <div className="pane">
      <div className="pane-head">
        <div>
          <h2>{t('用量', 'Usage')}</h2>
          <Hint
            className="pane-desc"
            text={t(
              '額度和官方 App 一樣顯示「剩餘」百分比，開啟這頁時會立即更新，之後每分鐘自動更新。Claude Code 用它自己的登入查詢 5 小時與每週額度；Codex 直接向 Codex 即時查詢；Antigravity 連接 Google 帳號後向 Google 查詢各組模型的額度；GitHub Copilot 用已登入的 GitHub 帳號查詢每月進階請求；其他家沒有公開的查詢方式，顯示的是 Aivenue 統計的每次執行 tokens 與費用。',
              "Quotas show the share LEFT, like the vendors' own apps, refreshed when you open this page and every minute after. Claude Code's 5-hour and weekly limits are read with its own sign-in; Codex is read live from Codex; Antigravity per model group from Google once you connect a Google account; GitHub Copilot's monthly premium requests with your GitHub sign-in; other vendors have no public lookup, so their numbers are the tokens and cost Aivenue tracked per run.",
            )}
          />
        </div>
        <div className="row gap">
          {checkedAt && <span className="muted tiny num">{t(`更新於 ${new Date(checkedAt).toLocaleTimeString()}`, `Updated ${new Date(checkedAt).toLocaleTimeString()}`)}</span>}
          <button className="btn" disabled={loading} onClick={() => refresh(true)}>
            {loading ? t('更新中…', 'Refreshing…') : t('重新整理', 'Refresh')}
          </button>
        </div>
      </div>
      <div className="ugrid">
        {order.list.map((u) => (
          <UsageCard key={u.providerId} u={u} name={providerName(providers, u.providerId)} drag={order.props(u.providerId)} caps={providers.find((p) => p.spec.id === u.providerId)?.quotaCaps} />
        ))}
      </div>
    </div>
  );
}

/** Version and build of the window and of its background service; a mismatch means a reload is due. */
function BuildInfo({ className }: { className?: string }) {
  const t = useT();
  const host = useHostInfo();
  const ui = typeof __AIVENUE_BUILD__ === 'string' ? __AIVENUE_BUILD__ : 'dev';
  if (!host) return null;
  const same = !host.build || host.build === ui;
  return (
    <div className={cx('build-info', className)} title={t(`畫面：${ui}\n背景程式：${host.build ?? '?'}`, `Window: ${ui}\nBackground service: ${host.build ?? '?'}`)}>
      <span>Aivenue {host.version}</span> <span>{t('建置', 'Build')} {host.build ?? ui}</span> <UpdateLink />
      {!same && (
        <div className="warn-text">
          {t('畫面和背景程式不是同一個建置：請重新載入視窗。VS Code 用 Developer: Reload Window。', 'The window and the background service are different builds: reload the window. In VS Code: Developer: Reload Window.')}
        </div>
      )}
    </div>
  );
}

export function Settings({ tab, backHref = '#/new' }: { tab: Tab; backHref?: string }) {
  const t = useT();
  const tabs: { id: Tab; label: string }[] = [
    { id: 'general', label: t('一般', 'General') },
    { id: 'providers', label: t('供應商與帳號', 'Providers') },
    { id: 'capabilities', label: t('能力', 'Capabilities') },
    { id: 'usage', label: t('用量', 'Usage') },
    { id: 'memory', label: t('記憶', 'Memory') },
  ];
  // Narrow, the pages are one row of tabs that may scroll sideways: the open one is scrolled into view, and an edge
  // fades where more tabs are hidden.
  const row = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState({ left: false, right: false });
  useEffect(() => {
    const el = row.current;
    if (!el) return;
    const active = el.querySelector<HTMLElement>('a.active');
    if (active && el.scrollWidth > el.clientWidth) el.scrollLeft = Math.max(0, active.offsetLeft - (el.clientWidth - active.offsetWidth) / 2);
    const check = () => setMore({ left: el.scrollLeft > 1, right: el.scrollLeft + el.clientWidth < el.scrollWidth - 1 });
    check();
    el.addEventListener('scroll', check, { passive: true });
    window.addEventListener('resize', check);
    return () => {
      el.removeEventListener('scroll', check);
      window.removeEventListener('resize', check);
    };
  }, [tab]);
  return (
    <div className="settings">
      <nav className="settings-nav" aria-label={t('設定', 'Settings')}>
        <a className="settings-back" href={backHref} title={t('返回對話', 'Back to chat')} aria-label={t('返回對話', 'Back to chat')}>
          <Ico i={ArrowLeft} size={16} />
          <span className="settings-back-text">{t('返回對話', 'Back to chat')}</span>
        </a>
        <div className="settings-title">{t('設定', 'Settings')}</div>
        <div className={cx('settings-tabs', more.left && 'more-left', more.right && 'more-right')} ref={row}>
          {tabs.map((x) => (
            <a key={x.id} href={`#/settings/${x.id}`} className={cx(tab === x.id && 'active')} aria-current={tab === x.id ? 'page' : undefined}>
              {x.label}
            </a>
          ))}
        </div>
        <BuildInfo className="nav-build" />
      </nav>
      <div className="settings-body">
        {tab === 'general' && <GeneralPane />}
        {tab === 'providers' && <ProvidersPane />}
        {tab === 'capabilities' && <CapabilitiesPane />}
        {tab === 'usage' && <UsagePane />}
        {tab === 'memory' && <MemoryPane />}
        {/* Narrow, the build is a quiet line at the end of the page instead of a line under the tabs on every page. */}
        <BuildInfo className="body-build" />
      </div>
    </div>
  );
}
