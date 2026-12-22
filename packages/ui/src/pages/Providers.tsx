import { useEffect, useId, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, ChevronRight, CircleCheck, CircleDashed, CircleHelp, CircleOff, CircleX, ExternalLink, GripVertical, LoaderCircle, LogOut, PlugZap, RefreshCw, RotateCcw, SlidersHorizontal, Trash2, TriangleAlert, type LucideIcon } from 'lucide-react';
import type { AgentEvent, ProviderInfo, ProviderSpec, TestResult } from '../../../core/src/types';
import { hub, mergeEvent, useHostInfo, useProviders } from '../api';
import { Transcript } from '../components/Transcript';
import { ModelPicker } from '../components/ModelPicker';
import { CatalogPicker } from '../components/CatalogPicker';
import { useT } from '../i18n';
import { cx, elapsed, providerColor } from '../util';
import { Ico } from '../icons';
import { useDragOrder, type DragProps } from '../components/DragOrder';
import { ask } from '../components/Ask';
import { MoreMenu, type MenuEntry } from '../components/RunTools';
import { Dialog, Fold, Hint, Seg, ShowAll, StateWord, Switch } from '../components/Kit';
import { providerState, type ProviderStateKey } from '../settingsView';

/** English copies of the built-in providers' notes (specs are user data and stay as written). */
const EN_NOTES: Record<string, { description?: string; login?: string; api?: string }> = {
  claude: { description: 'Anthropic Claude Code CLI (Claude Pro / Max)', login: 'Opens claude.ai in your browser to sign in', api: 'Anthropic API key; Base URL may point to any Anthropic-compatible endpoint' },
  codex: { description: 'OpenAI Codex CLI (ChatGPT Plus / Pro)', login: 'Opens ChatGPT sign-in in your browser (Google / Microsoft / Apple)', api: 'OpenAI API key' },
  antigravity: { description: 'Google Antigravity CLI (Google AI Pro / Ultra)', login: 'Sign in with your Google account in the terminal (a browser opens); type /quit when done' },
  opencode: { login: 'Sign in to your OpenCode account in the browser: paid plans such as Zen and Go are linked, and the model list updates by itself. Free models work without signing in' },
  qwen: { description: 'Alibaba Qwen Code CLI (QwenCloud Token Plan)', login: 'Type /auth in the terminal to choose a sign-in method (the free Qwen OAuth tier ended on 2026-04-15)', api: 'Any OpenAI-compatible API (DashScope, Kimi, DeepSeek, Grok, OpenRouter…): set key + Base URL and pick a model per role' },
};

function useAction() {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async (name: string, fn: () => Promise<unknown>) => {
    setBusy(name);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  return { busy, error, run, setError };
}

function TestPanel({ providerId, onClose }: { providerId: string; onClose: () => void }) {
  const t = useT();
  const [events, setEvents] = useState<AgentEvent[]>([]);
  const [result, setResult] = useState<TestResult>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    let id: string | undefined;
    const early: { testId: string; event?: AgentEvent; result?: TestResult }[] = [];
    const apply = (d: { event?: AgentEvent; result?: TestResult }) => {
      if (d.event) setEvents((cur) => mergeEvent(cur, d.event!));
      if (d.result) setResult(d.result);
    };
    const off = hub.on('test', (d: { testId: string; event?: AgentEvent; result?: TestResult }) => {
      if (!id) return void early.push(d);
      if (d.testId === id) apply(d);
    });
    hub
      .call<string>('providers.test', { id: providerId })
      .then((tid) => {
        id = tid;
        early.filter((d) => d.testId === tid).forEach(apply);
      })
      .catch((e) => setError(e.message));
    return off;
  }, [providerId]);
  return (
    <div className="test">
      <div className="row between gap">
        <span className="small">
          {!result && !error && (
            <StateWord icon={LoaderCircle} tone="run" spin>
              {t('測試中…第一次啟動可能需要 10–60 秒', 'Testing… the first start may take 10–60s')}
            </StateWord>
          )}
          {result && (
            <>
              <StateWord icon={result.ok ? CircleCheck : CircleX} tone={result.ok ? 'ok' : 'err'}>
                {result.ok ? t('連線成功', 'Connected') : (result.error ?? t('失敗', 'Failed'))}
              </StateWord>{' '}
              · {elapsed(0, result.durationMs)}
              {t('，', ', ')}
              {result.mcpCalled ? t('Aivenue 工具可用', 'Aivenue tools available') : t('未呼叫到 Aivenue 工具，無法當子 agent 協作', 'Aivenue tools not called, so it cannot coordinate as a sub-agent')}
            </>
          )}
          {error && <span className="err-text">{error}</span>}
        </span>
        <button className="icon-btn" onClick={onClose} aria-label={t('關閉測試結果', 'Close the test result')} title={t('關閉測試結果', 'Close the test result')}>
          <Ico i={CircleX} size={16} />
        </button>
      </div>
      <Transcript events={events} />
    </div>
  );
}

function SpecEditor({ initial, isNew, onClose, returnFocus }: { initial: ProviderSpec; isNew: boolean; onClose: () => void; returnFocus?: () => HTMLElement | null }) {
  const t = useT();
  const [text, setText] = useState(JSON.stringify(initial, null, 2));
  const [templates, setTemplates] = useState<{ id: string; label: string; spec: ProviderSpec }[]>([]);
  const { busy, error, run, setError } = useAction();
  useEffect(() => {
    if (isNew) hub.call('providers.templates').then((r) => setTemplates(r.templates)).catch(() => undefined);
  }, [isNew]);
  const save = () =>
    run('save', async () => {
      let spec: ProviderSpec;
      try {
        spec = JSON.parse(text);
      } catch (e) {
        throw new Error(`JSON: ${(e as Error).message}`);
      }
      await hub.call('providers.save', { spec });
      onClose();
    });
  return (
    <Dialog
      title={isNew ? t('新增供應商', 'Add provider') : t(`編輯 ${initial.name}`, `Edit ${initial.name}`)}
      onClose={onClose}
      size="lg"
      keepOpen
      returnFocus={returnFocus}
      foot={
        <>
          <button className="btn" onClick={onClose}>
            {t('取消', 'Cancel')}
          </button>
          <button className="btn primary" disabled={busy === 'save'} onClick={save}>
            {t('儲存', 'Save')}
          </button>
        </>
      }
    >
      {isNew && (
        <select
          aria-label={t('範本', 'Template')}
          defaultValue=""
          onChange={(e) => {
            const tpl = templates.find((x) => x.id === e.target.value);
            if (tpl) setText(JSON.stringify(tpl.spec, null, 2));
            setError(null);
          }}
        >
          <option value="" disabled>
            {t('從範本開始，選擇輸出格式相近的 CLI…', 'Start from a template, the closest output format…')}
          </option>
          {templates.map((tpl) => (
            <option key={tpl.id} value={tpl.id}>
              {tpl.label}
            </option>
          ))}
        </select>
      )}
      <div className="muted small">
        {t('參數以群組表示，群組中任何變數沒有值時整組省略。可用變數：', 'Args are groups; a group is dropped when any of its variables is empty. Variables: ')}
        <code>{'{model} {sessionId} {newSessionId} {mcpConfigFile} {mcpCommandToml} {mcpArgsToml} {mcpEnvToml} {cwd} {prompt}'}</code>
        {t('。output：', '. output: ')}
        <code>claude-stream · gemini-stream · codex-jsonl · text</code>
        {t('。API 模式加入 ', '. For API mode add ')}
        <code>{'"apiKey": {"env": "X_API_KEY", "baseUrlEnv": "X_BASE_URL"}'}</code>
      </div>
      <textarea className="code" aria-label={t('供應商設定 JSON', 'Provider settings JSON')} spellCheck={false} value={text} onChange={(e) => setText(e.target.value)} rows={22} />
      {error && <div className="note err">{error}</div>}
    </Dialog>
  );
}

/** "#rrggbb" for the colour input, also from the hsl() of an id without a fixed colour. */
function toHex(color: string): string {
  if (/^#[0-9a-f]{6}$/i.test(color)) return color;
  const m = color.match(/hsl\((\d+)\s+(\d+)%\s+(\d+)%\)/);
  if (!m) return '#888888';
  const [h, s, l] = [Number(m[1]), Number(m[2]) / 100, Number(m[3]) / 100];
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    const c = l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(c * 255).toString(16).padStart(2, '0');
  };
  return `#${f(0)}${f(8)}${f(4)}`;
}

const STATE_ICON: Record<ProviderStateKey, LucideIcon> = {
  ready: CircleCheck,
  api: CircleCheck,
  usable: CircleCheck,
  signedOut: CircleDashed,
  notInstalled: CircleOff,
  checking: LoaderCircle,
  unknown: CircleHelp,
  notReady: CircleDashed,
};

/**
 * Where a provider's CLI is, with its version; or that it was not found, where Aivenue looked, and the way to say where it
 * is: the shell's file dialog, or in a browser, which has none, a path. The hub runs the file once before it keeps it.
 */
function CliPlace({ p, canPick }: { p: ProviderInfo; canPick: boolean }) {
  const t = useT();
  const { busy, error, run } = useAction();
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState('');
  const listId = useId();
  const s = p.spec;
  const set = (params: { pick?: boolean; path?: string }) => ((pressed.current = true), run('program', async () => (await hub.call('providers.setProgram', { id: s.id, ...params }), setFile(''))));
  const choosing = !p.installed || p.programMissing;
  // The button pressed goes away once the program is the one in use (and is off while it is checked): the focus, left
  // nowhere, goes to the one there is now, else to the provider's row.
  const box = useRef<HTMLDivElement>(null);
  const pressed = useRef(false);
  useEffect(() => {
    if (!pressed.current || busy || document.activeElement !== document.body) return;
    (box.current?.querySelector<HTMLElement>('.row .btn:not(:disabled)') ?? box.current?.closest('.prow')?.querySelector<HTMLElement>('.prow-toggle'))?.focus();
  }, [busy, choosing, s.program]);
  return (
    <div className="cli-place" ref={box}>
      {p.installed ? (
        <div className="muted small mono">
          {p.resolvedPath}
          {p.cliVersion && (
            <span className="cli-version" title={t('這台電腦安裝的版本', 'The version installed on this computer')}>
              {' · '}
              {t('版本', 'version')} {p.cliVersion}
              {s.login?.minVersion ? ` · V${p.cliVersion.split('.')[0]}` : ''}
            </span>
          )}
        </div>
      ) : (
        <Fold open={open} controls={open ? listId : undefined} onToggle={() => setOpen(!open)}>
          {t(`找不到指令「${s.command}」`, `Command "${s.command}" not found`)}
        </Fold>
      )}
      {!p.installed && open && p.searched && (
        <div id={listId} className="cli-searched small">
          {p.searched.places.length > 0 && (
            <div>
              <div>{t('找過的安裝位置', 'Install locations checked')}</div>
              <ul className="mono">{p.searched.places.map((x) => <li key={x}>{x}</li>)}</ul>
            </div>
          )}
          {p.searched.path.length > 0 && (
            <div>
              <div>{t('找過的 PATH 資料夾', 'PATH folders checked')}</div>
              <ShowAll list={p.searched.path}>{(shown) => <ul className="mono">{shown.map((x) => <li key={x}>{x}</li>)}</ul>}</ShowAll>
            </div>
          )}
        </div>
      )}
      {(choosing || s.program) && (
        <div className="row gap wrap">
          {!choosing && <span className="muted small">{t('你指定的程式', 'The program you chose')}</span>}
          {choosing && !canPick && <input className="grow" aria-label={t('程式的完整路徑', 'Full path of the program')} placeholder={t('程式的完整路徑', 'Full path of the program')} value={file} onChange={(e) => setFile(e.target.value)} />}
          {choosing && (
            <button className="btn" disabled={!!busy || (!canPick && !file.trim())} onClick={() => set(canPick ? { pick: true } : { path: file })}>
              {busy ? t('檢查中…', 'Checking…') : canPick ? t('指定程式…', 'Choose the program…') : t('指定程式', 'Use this program')}
            </button>
          )}
          {s.program && (
            <button className="btn" disabled={!!busy} onClick={() => set({})}>
              {t('改回自動尋找', 'Find it automatically')}
            </button>
          )}
        </div>
      )}
      {choosing && <div className="muted tiny">{t('已經裝在別處時，指定它的執行檔；這個工具的其他帳號和透過它執行的供應商也會一起用。', "Installed somewhere else? Choose its program file; the tool's other accounts and the providers that run through it use it too.")}</div>}
      {error && <div className="note err">{error}</div>}
    </div>
  );
}

/**
 * One provider: a row with its name (a button that opens its settings), its state as an icon and a word, the one thing
 * to do next (sign in, install) and a ⋯ menu with the rest (re-check, sign out, test, advanced, docs, move up or down,
 * uninstall, reset, remove). Opened, it shows how it signs in, its key, default model, colour and accounts.
 */
function ProviderRow({ p, secure, canPick, drag, onMove, first, last }: { p: ProviderInfo; secure: boolean; canPick: boolean; drag?: DragProps; onMove: (dir: -1 | 1) => void; first: boolean; last: boolean }) {
  const t = useT();
  const { busy, error, run } = useAction();
  const [open, setOpen] = useState(false);
  const [testing, setTesting] = useState(false);
  const [editing, setEditing] = useState(false);
  const [key, setKey] = useState('');
  const [baseUrl, setBaseUrl] = useState(p.baseUrl ?? '');
  const bodyId = useId();
  const stateId = useId();
  useEffect(() => setBaseUrl(p.baseUrl ?? ''), [p.baseUrl]);
  const s = p.spec;
  const en = EN_NOTES[s.id];
  const call = (name: string, method: string, params: unknown) => run(name, () => hub.call(method, params));
  // Run by a built-in extension (OmniRoute): turned on, off and signed in from Capabilities → Built-in extensions.
  const managed = s.modelSource?.type === 'extension';
  const st = providerState({ installed: p.installed, managed, authState: p.auth.state, authMode: p.authMode, signedIn: p.auth.signedIn, canInstall: !!p.installCommand });
  const stateText = {
    ready: managed ? t('可以使用', 'Ready') : t('已登入', 'Signed in'),
    api: t('API 金鑰', 'API key'),
    usable: t('可使用／未登入', 'Usable / not signed in'),
    signedOut: t('未登入', 'Signed out'),
    notInstalled: t('未安裝', 'Not installed'),
    checking: t('檢查中…', 'Checking…'),
    unknown: t('狀態不明', 'Unknown'),
    notReady: t('未就緒', 'Not ready'),
  }[st.key];
  const loginLabel = p.loginLegacy && s.login?.older ? t(s.login.older.zh, s.login.older.en) : s.loginOptions ? t('登入帳號', 'Sign in to the account') : p.auth.state === 'logged_in' ? t('重新登入', 'Sign in again') : t('登入', 'Sign in');
  const login = () => call('login', 'providers.login', { id: s.id });
  const test = () => {
    setOpen(true);
    setTesting(true);
  };
  const removeAccount = async () => {
    if (!(await ask(t(`移除帳號「${s.accountName}」？`, `Remove the account "${s.accountName}"?`), { danger: true }))) return;
    const deleteData = await ask(t('也要刪除這個帳號在這台電腦上的登入資料嗎？保留的話，之後重新加入同名帳號不用再登入。', "Also delete this account's sign-in data on this computer? If kept, re-adding the account later needs no new sign-in."), { ok: t('刪除登入資料', 'Delete sign-in data'), cancel: t('保留', 'Keep'), danger: true });
    void call('delete', 'providers.removeAccount', { id: s.id, deleteData });
  };
  const account = !!(s.accountOf && s.accountHome);
  // An extra account is a copy of its tool's spec (core/providers/registry.ts), so it signs out the same way.
  const items: (MenuEntry | 'sep' | false)[] = [
    { label: busy === 'refresh' ? t('檢查中…', 'Checking…') : t('重新檢查', 'Re-check'), hint: t('登入狀態、模型清單與用量', 'Sign-in, model list and usage'), icon: RefreshCw, disabled: busy === 'refresh', onSelect: () => void call('refresh', 'providers.refresh', { id: s.id }) },
    !managed && p.installed && !!s.logout && { label: t('登出', 'Sign out'), icon: LogOut, disabled: busy === 'logout', onSelect: () => void call('logout', 'providers.logout', { id: s.id }) },
    p.installed && !testing && { label: t('測試連線', 'Test'), icon: PlugZap, onSelect: test },
    !account && { label: t('進階設定', 'Advanced'), hint: t('編輯供應商設定 JSON', 'Edit the provider settings JSON'), icon: SlidersHorizontal, onSelect: () => setEditing(true) },
    !account && !!s.docsUrl && { label: t('文件', 'Docs'), hint: t('在瀏覽器開啟', 'Opens in the browser'), icon: ExternalLink, onSelect: () => void hub.call('host.openExternal', { url: s.docsUrl }) },
    'sep',
    !first && { label: t('上移', 'Move up'), hint: t('選單與用量頁都照這個順序', 'Menus and the usage page follow this order'), icon: ArrowUp, onSelect: () => onMove(-1) },
    !last && { label: t('下移', 'Move down'), icon: ArrowDown, onSelect: () => onMove(1) },
    'sep',
    !account && p.installed && !!p.uninstallCommand && {
      label: t('解除安裝…', 'Uninstall…'),
      hint: p.uninstallCommand,
      icon: Trash2,
      onSelect: async () => {
        if (await ask(t(`解除安裝 ${s.name}？\n\n會在終端機執行：${p.uninstallCommand}\n登入資料與設定不會刪除，之後重新安裝即可再用。`, `Uninstall ${s.name}?\n\nThis runs in a terminal: ${p.uninstallCommand}\nSign-in data and settings are kept, so reinstalling brings it back.`), { danger: true })) void call('uninstall', 'providers.uninstall', { id: s.id });
      },
    },
    !account && p.customized && { label: t('還原預設', 'Reset'), icon: RotateCcw, onSelect: () => void call('reset', 'providers.reset', { id: s.id }) },
    !account && !managed && { label: t('移除…', 'Remove…'), icon: Trash2, danger: true, onSelect: async () => (await ask(t(`移除 ${s.name}？`, `Remove ${s.name}?`), { danger: true })) && void call('delete', 'providers.delete', { id: s.id }) },
    account && { label: t('移除這個帳號…', 'Remove this account…'), icon: Trash2, danger: true, onSelect: () => void removeAccount() },
  ];

  return (
    <div className={cx('prow', open && 'open', drag?.dragging && 'dragging', drag?.over)} {...drag?.row}>
      <div className="prow-head">
        {drag && (
          <span className="prow-grip" title={t('拖動調整順序，「更多」選單也能上移下移', 'Drag to reorder; the More menu moves it too')} aria-hidden="true" {...drag.grip}>
            <Ico i={GripVertical} size={14} />
          </span>
        )}
        <button type="button" className="prow-toggle" aria-expanded={open} aria-controls={open ? bodyId : undefined} aria-describedby={stateId} onClick={() => setOpen(!open)}>
          <Ico i={ChevronRight} size={14} className={cx('fold-chev', open && 'open')} />
          <span className="prow-main">
            <span className="prow-name">
              <span className="mark" style={{ background: providerColor(s.id) }} aria-hidden="true" />
              {s.name}
              {s.accountOf && <span className="tag">{t('其他帳號', 'Extra account')}</span>}
              {managed ? <span className="tag">{t('內建擴充', 'Built-in extension')}</span> : !p.builtin && !s.accountOf && <span className="tag">{t('自訂', 'Custom')}</span>}
              {p.customized && <span className="tag">{t('已修改', 'Modified')}</span>}
            </span>
            <span className="prow-desc">{t(s.description ?? '', en?.description ?? s.description ?? '')}</span>
            {(p.defaultModel || p.defaultEffort) && <span className="prow-desc mono">{[p.defaultModel, p.defaultEffort && `effort ${p.defaultEffort}`].filter(Boolean).join(' · ')}</span>}
          </span>
        </button>
        <span className="prow-side">
          <StateWord id={stateId} icon={STATE_ICON[st.key]} tone={st.tone} spin={st.key === 'checking'} className="prow-state">
            {stateText}
          </StateWord>
          {st.action === 'install' && (
            <button className="btn small" disabled={busy === 'install'} onClick={() => call('install', 'providers.install', { id: s.id })}>
              {t('安裝', 'Install')}
            </button>
          )}
          {st.action === 'login' && (
            <button className="btn small" disabled={!p.installed || busy === 'login'} onClick={login}>
              {loginLabel}
            </button>
          )}
          <MoreMenu label={t(`${s.name}：更多動作`, `${s.name}: more actions`)} items={items} />
        </span>
      </div>
      {(s.id === 'antigravity' || s.accountOf === 'antigravity') && <AgyWarning />}
      {p.programMissing && (
        <div className="warn-text small prow-warning">
          <Ico i={TriangleAlert} size={14} /> {p.installed ? t(`找不到你指定的程式 ${s.program}，改用自動找到的那一個`, `The program you chose, ${s.program}, was not found; the one found automatically is used`) : t(`找不到你指定的程式 ${s.program}`, `The program you chose, ${s.program}, was not found`)}
        </div>
      )}

      {open && (
        <div className="prow-body" id={bodyId}>
          <CliPlace p={p} canPick={canPick} />
          {/* The row already says 未登入: core's plain 尚未登入 is not said twice (an error it read is). */}
          {p.auth.detail && p.installed && !(p.auth.state === 'logged_out' && /^(尚未登入|Not signed in)$/.test(p.auth.detail.trim())) && <div className="muted small">{p.auth.detail}</div>}

          {!p.installed && p.installCommand && (
            <div className="prow-field">
              <span className="prow-label">{t('安裝指令', 'Install command')}</span>
              <code className="muted">{p.installCommand}</code>
            </div>
          )}

          {managed ? (
            <div className="row gap wrap">
              <span className="muted small">{t('由能力頁的「內建擴充」管理：在那裡開關、開啟管理頁與連接供應商。', 'Managed in Built-in extensions on the Capabilities page: turn it on or off, open its dashboard and connect providers there.')}</span>
              <a className="btn small ghost" href="#/settings/capabilities">
                {t('前往', 'Open')}
              </a>
            </div>
          ) : (
            <>
              <div className="prow-field">
                <span className="prow-label">{t('登入方式', 'Sign-in')}</span>
                <Seg
                  manual
                  label={t(`${s.name} 的登入方式`, `${s.name} sign-in`)}
                  value={p.authMode}
                  onChange={(mode) => call('mode', 'providers.setAuthMode', mode === 'api' ? { id: s.id, mode: 'api', baseUrl: p.baseUrl } : { id: s.id, mode: 'subscription' })}
                  choices={[
                    { value: 'subscription', label: t('訂閱帳號', 'Subscription') },
                    { value: 'api', label: 'API', disabled: !s.apiKey, title: s.apiKey ? undefined : t('這個 CLI 不支援 API 金鑰', 'This CLI takes no API key') },
                  ]}
                />
              </div>

              {p.authMode === 'subscription' ? (
                <>
                  {p.loginLegacy && s.login?.older ? (
                    <div className="muted small">{t(s.login.older.noteZh, s.login.older.noteEn)}</div>
                  ) : (
                    s.login?.note && <div className="muted small">{t(s.login.note, en?.login ?? s.login.note)}</div>
                  )}
                  {(st.action !== 'login' || s.loginOptions) && (
                    <div className="row gap wrap">
                      {st.action !== 'login' && (
                        <button className="btn" disabled={!p.installed} onClick={login}>
                          {loginLabel}
                        </button>
                      )}
                      {s.loginOptions && (
                        <select
                          className="btn"
                          disabled={!p.installed}
                          value=""
                          onChange={(e) => e.target.value && call('login', 'providers.login', { id: s.id, option: e.target.value })}
                          title={t('其他登入方式', 'Other ways to sign in')}
                          aria-label={t('其他登入方式', 'Other ways to sign in')}
                        >
                          <option value="">{t('其他登入方式…', 'Other ways to sign in…')}</option>
                          {s.loginOptions.filter((o) => !p.loginLegacy || o.olderArgs || o.id === 'other').map((o) => (
                            <option key={o.id} value={o.id}>
                              {t(o.zh, o.en)}
                            </option>
                          ))}
                        </select>
                      )}
                    </div>
                  )}
                </>
              ) : (
                <>
                  {s.apiKey?.note && <div className="muted small">{t(s.apiKey.note, en?.api ?? s.apiKey.note)}</div>}
                  {!secure && <div className="note warn">{t('瀏覽器模式下金鑰未加密保存，建議使用桌面版或 VS Code 擴充功能。', 'In browser mode keys are not encrypted; prefer the desktop app or the VS Code extension.')}</div>}
                  <div className="row gap">
                    <input type="password" className="grow" autoComplete="off" aria-label={t('API 金鑰', 'API key')} placeholder={p.hasApiKey ? t('已儲存，輸入新值以取代', 'Saved; type to replace') : s.apiKey?.env} value={key} onChange={(e) => setKey(e.target.value)} />
                    <button className="btn primary" disabled={!key.trim()} onClick={() => run('key', async () => (await hub.call('providers.setApiKey', { id: s.id, key }), setKey('')))}>
                      {t('儲存', 'Save')}
                    </button>
                    {p.hasApiKey && (
                      <button className="btn" onClick={() => call('key', 'providers.setApiKey', { id: s.id, key: '' })}>
                        {t('清除', 'Clear')}
                      </button>
                    )}
                  </div>
                  {s.apiKey?.baseUrlEnv && (
                    <div className="row gap">
                      <input className="grow" aria-label="Base URL" placeholder={t('Base URL，選填', 'Base URL, optional')} value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
                      <button className="btn" disabled={baseUrl === (p.baseUrl ?? '')} onClick={() => call('base', 'providers.setAuthMode', { id: s.id, mode: 'api', baseUrl })}>
                        {t('儲存', 'Save')}
                      </button>
                    </div>
                  )}
                </>
              )}
            </>
          )}

          <div className="prow-field sep">
            <span className="prow-label">{t('預設模型', 'Default model')}</span>
            <ModelPicker
              provider={p}
              model={p.defaultModel}
              effort={p.defaultEffort}
              disabled={!p.installed}
              inheritLabel={t('CLI 預設', 'CLI default')}
              onChange={(v) => call('defaults', 'providers.setDefaults', { id: s.id, model: v.model, effort: v.effort })}
            />
          </div>
          <div className="muted tiny">{t('沒有指定模型的角色會使用這組預設，包含自動指派與子 agent。', 'Used by roles that do not pick a model, including auto assignment and sub-agents.')}</div>

          {s.run?.sharedOnly && <SharedOnly p={p} onChange={(on) => call('sharedOnly', 'providers.setSharedOnly', { id: s.id, on })} />}

          <div className="prow-field">
            <span className="prow-label">{t('顏色', 'Colour')}</span>
            <span className="row gap wrap">
              <input
                type="color"
                className="color-pick"
                aria-label={t(`${s.name} 的顏色`, `${s.name} colour`)}
                value={toHex(providerColor(s.id))}
                title={t('執行頁面、分工圖與用量頁面都用這個顏色標示', 'Marks it on the run page, the agent map and the usage page')}
                onChange={(e) => void hub.call('providers.setColor', { id: s.id, color: e.target.value })}
              />
              {p.color && (
                <button className="btn ghost small" onClick={() => void hub.call('providers.setColor', { id: s.id })}>
                  {t('恢復預設', 'Reset')}
                </button>
              )}
              <span className="muted tiny">{t('執行時這個帳號的 agent 會用這個顏色標示。', 'Its agents are marked with this colour while they work.')}</span>
            </span>
          </div>

          {s.accounts && !s.accountOf && <AddAccount providerId={s.id} name={s.name} />}
          {s.accountHome && <div className="muted tiny mono">{t(`這個帳號的登入資料：${s.accountHome}`, `This account's sign-in data: ${s.accountHome}`)}</div>}

          {error && <div className="note err">{error}</div>}
          {testing && <TestPanel providerId={s.id} onClose={() => setTesting(false)} />}
        </div>
      )}
      {/* (The chosen program is a setting of its own, not part of the definition edited there.) */}
      {editing && <SpecEditor initial={{ ...s, program: undefined }} isNew={false} onClose={() => setEditing(false)} />}
      {!open && error && <div className="note err prow-error">{error}</div>}
    </div>
  );
}

/** Whether its agents leave out what its CLI would load on its own. Codex says what it does there: its MCP servers stay. */
function SharedOnly({ p, onChange }: { p: ProviderInfo; onChange: (on: boolean) => void }) {
  const t = useT();
  const codex = p.spec.output === 'codex-jsonl';
  const label = codex ? t('不載入你自己的 plugin 與 ChatGPT App', 'Leave out your own plugins and ChatGPT apps') : t('只用 Aivenue 分享的 MCP 與 Skill', 'Only the MCP servers and skills shared through Aivenue');
  return (
    <div className="sub-switch">
      <div>
        <div>{label}</div>
        <Hint
          className="muted tiny"
          text={
            codex
              ? t(
                  '開啟後，Aivenue 啟動的 agent 不載入它們（每次呼叫模型都會再讀一次）；任務需要它們時請保持關閉。你為 Codex 設定的 MCP 與 Skill 照舊，MCP 的工具需要時才載入。下一次啟動 agent 時生效。',
                  'When on, agents started by Aivenue do not load them (every model call reads them again); leave it off when tasks need them. The MCP servers and skills you set up for Codex stay; it loads MCP tools only when needed. Applies from the next agent start.',
                )
              : t(
                  '開啟後，Aivenue 啟動的 agent 不載入你自己的 MCP 與 Skill（每次呼叫模型都會再讀一次）；任務需要它們時請保持關閉。專案資料夾裡設定的和 plugin 帶來的也不載入。下一次啟動 agent 時生效。',
                  'When on, agents started by Aivenue do not load your own MCP servers and skills (every model call reads them again); leave it off when tasks need them. Those set up in the project folder or brought by a plugin are left out too. Applies from the next agent start.',
                )
          }
        />
      </div>
      <Switch label={t(`${p.spec.name}：${label}`, `${p.spec.name}: ${label}`)} checked={!!p.sharedOnly} onChange={onChange} />
    </div>
  );
}

/** Add another account of the same tool (its own sign-in; usable at the same time). */
function AddAccount({ providerId, name }: { providerId: string; name: string }) {
  const t = useT();
  const [value, setValue] = useState('');
  const { busy, error, run } = useAction();
  return (
    <div className="account-add sep">
      <div className="prow-label">{t(`再加一個 ${name} 帳號`, `Add another ${name} account`)}</div>
      <Hint
        className="muted tiny"
        text={t('每個帳號有自己的登入資料，會變成獨立的供應商，加入後在新的那一列按「登入」。帳號可以同時指派到不同角色或當子 agent，額度用完時自動指派也會換到另一個帳號。', 'Each account keeps its own sign-in and becomes a provider of its own; sign in on the new row after adding it. Several can work at the same time in different roles or as sub-agents; auto assignment also switches to another account when one runs out.')}
      />
      <div className="row gap">
        <input className="grow" aria-label={t('帳號名稱', 'Account name')} placeholder={t('帳號名稱，例如「公司」或「第二個」', 'Account name, e.g. "Work" or "Second"')} value={value} onChange={(e) => setValue(e.target.value)} />
        <button className="btn" disabled={!value.trim() || busy === 'add'} onClick={() => run('add', async () => (await hub.call('providers.addAccount', { id: providerId, name: value }), setValue('')))}>
          {t('新增帳號', 'Add account')}
        </button>
      </div>
      {error && <div className="note err">{error}</div>}
    </div>
  );
}

function AddProvider({ onClose, returnFocus }: { onClose: () => void; returnFocus: () => HTMLElement | null }) {
  const t = useT();
  const [mode, setMode] = useState<'catalog' | 'cli'>('catalog');
  // The editor replaces this window: on closing, the focus goes back to 新增 (what opened this one is gone by then).
  if (mode === 'cli') return <SpecEditor isNew initial={{ id: 'my-agent', name: 'My Agent', command: 'my-agent', run: { common: [], prompt: 'stdin' }, output: 'text' }} onClose={onClose} returnFocus={returnFocus} />;
  return (
    <Dialog title={t('新增供應商', 'Add a provider')} onClose={onClose} size="xl">
      <div className="row gap wrap">
        <span className="muted small">{t('訂閱方案、API 與本機模型，透過 OpenCode 執行。要接其他 coding agent CLI 請改用', 'Subscription plans, APIs and local models, run through OpenCode. For another coding-agent CLI use')}</span>
        <button className="link" onClick={() => setMode('cli')}>
          {t('自訂 CLI', 'Custom CLI')}
        </button>
      </div>
      <CatalogPicker onDone={onClose} />
    </Dialog>
  );
}

/**
 * What Google's Antigravity terms allow since their December 2026 revision, and what they still forbid: said wherever it
 * can be set up, as one line on the first layer with the full wording one click away.
 */
export function AgyWarning() {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <div className="warn-text small agy-warning">
      <Ico i={TriangleAlert} size={14} /> <span>{t('Google 已允許在其他工具裡執行原版 Antigravity CLI；它的登入仍不能拿去別的軟體用。', 'Google now allows running the unmodified Antigravity CLI in other tools; its sign-in still may not be used by other software.')}</span>{' '}
      <button type="button" className="hint-more" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? t('收起', 'Less') : t('說明', 'More')}
      </button>
      {open && (
        <div className="agy-full">
          {t(
            'Google 在 2026 年 12 月修改了 Antigravity 的條款：在第三方介面、當子 agent 或用無頭模式執行「未修改的」Antigravity CLI 是允許的，Aivenue 就是這樣使用它。仍然禁止的是把 Antigravity 的登入（OAuth 權杖）拿到其他軟體使用、修改或繞過它的執行環境、把它當成轉接模型的代理伺服器（例如在 OmniRoute 裡連接 Antigravity），以及共用帳號額度。違反條款時，Google 會停用你的 Antigravity 存取（可以申訴），不會影響整個 Google 帳號。以上依報導整理，實際條款以 Google 公布的為準。',
            "Google revised the Antigravity terms in December 2026: running the unmodified Antigravity CLI through a third-party interface, as a subagent or headless is allowed, which is how Aivenue uses it. Still forbidden: using Antigravity's sign-in (its OAuth tokens) in other software, modifying or bypassing its runtime, using it as a model proxy (connecting Antigravity in OmniRoute, for one) and sharing an account's entitlements. A violation suspends your Antigravity access (with an appeal), not your whole Google account. Summarized from news reports; Google's published terms are what count.",
          )}
        </div>
      )}
    </div>
  );
}

export function ProvidersPane() {
  const t = useT();
  const providers = useProviders();
  // Drag the providers into the order you want (by the grip), or move one up or down from its ⋯ menu: every menu that
  // lists them, and the usage page, follow it.
  const order = useDragOrder(providers, (p) => p.spec.id, (ids) => hub.call('providers.setOrder', { ids }));
  const host = useHostInfo();
  const [adding, setAdding] = useState(false);
  const addBtn = useRef<HTMLButtonElement>(null);
  const [checking, setChecking] = useState(false);
  const [builtins, setBuiltins] = useState<ProviderSpec[]>([]);
  useEffect(() => {
    hub.call('providers.templates').then((r) => setBuiltins(r.builtins)).catch(() => undefined);
  }, []);
  const missing = builtins.filter((b) => !providers.some((p) => p.spec.id === b.id));
  const move = (id: string, dir: -1 | 1) => {
    const ids = order.list.map((p) => p.spec.id);
    const at = ids.indexOf(id);
    const to = at + dir;
    if (at < 0 || to < 0 || to >= ids.length) return;
    [ids[at], ids[to]] = [ids[to], ids[at]];
    void hub.call('providers.setOrder', { ids });
  };
  return (
    <div className="pane">
      <div className="pane-head">
        <div>
          <h2>{t('供應商與帳號', 'Providers & accounts')}</h2>
          <Hint
            className="pane-desc"
            text={t(
              '「訂閱帳號」會開啟該 CLI 官方的登入流程，你在瀏覽器中自行選擇 Google、Email 等方式。「API」的金鑰由 Aivenue 加密保存，只在執行時交給該 CLI。',
              '"Subscription" runs the CLI\'s own sign-in so you pick Google, email, etc. in your browser. "API" keys are encrypted by Aivenue and only handed to the CLI when it runs.',
            )}
          />
        </div>
        <div className="row gap">
          <button className="btn ghost" disabled={checking} onClick={() => (setChecking(true), hub.call('providers.refresh', {}).finally(() => setChecking(false)))} title={t('重新檢查每一家的登入狀態、模型清單與用量', "Re-check every provider's sign-in, model list and usage")}>
            {checking ? t('檢查中…', 'Checking…') : t('重新檢查', 'Re-check all')}
          </button>
          <button ref={addBtn} className="btn primary" onClick={() => setAdding(true)}>
            {t('新增', 'Add')}
          </button>
        </div>
      </div>
      <div className="plist">
        {order.list.map((p, i) => (
          <ProviderRow key={p.spec.id} p={p} secure={host?.secureSecrets ?? true} canPick={host?.canPickFiles ?? true} drag={order.props(p.spec.id)} onMove={(dir) => move(p.spec.id, dir)} first={i === 0} last={i === order.list.length - 1} />
        ))}
      </div>
      {missing.length > 0 && (
        <div className="muted small row gap wrap">
          {t('已移除的內建供應商：', 'Removed built-ins: ')}
          {missing.map((b) => (
            <button key={b.id} className="link" onClick={() => hub.call('providers.reset', { id: b.id })}>
              {t(`恢復 ${b.name}`, `Restore ${b.name}`)}
            </button>
          ))}
        </div>
      )}
      {adding && <AddProvider onClose={() => setAdding(false)} returnFocus={() => addBtn.current} />}
    </div>
  );
}
