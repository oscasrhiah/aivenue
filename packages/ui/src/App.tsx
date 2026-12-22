import { useEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import { CircleArrowUp, CircleX, Hand, LoaderCircle, Menu, MessageCircleQuestionMark, PanelLeftClose, Pause, Pencil, Plus, Search, Settings as SettingsIcon, Signpost, TimerReset, Trash2, TriangleAlert, type LucideIcon } from 'lucide-react';
import { useConnection, useHostInfo, useSettings, useThreads, type ThreadSummary } from './api';
import logoLight from './assets/logo.svg';
import logoDark from './assets/logo-dark.svg';
import { AskHost } from './components/Ask';
import { useOverlayKeys } from './components/Kit';
import { RenameInput } from './components/Rename';
import { deleteConversation, MoreMenu } from './components/RunTools';
import { UpdateLink } from './components/UpdateLink';
import { saveSettings, useDarkTheme, useT } from './i18n';
import { Chat, tapped } from './pages/Chat';
import { Settings } from './pages/Settings';
import { setShown, useJustEnded } from './seen';
import { attention, attentionLabel, cx, matchesFilter, relativeDay, resetWord, summaryWait, waitWord, wfStatus, type WaitKind } from './util';
import { Ico } from './icons';

/** The app's logo: blue on a light page, the orange one on a dark page (the window icon matches, see i18n.tsx). */
function Logo() {
  return <img className="logo" src={useDarkTheme() ? logoDark : logoLight} alt="" />;
}

type SettingsTab = 'general' | 'providers' | 'capabilities' | 'usage' | 'memory';
type Route = { page: 'new' } | { page: 'run'; id: string } | { page: 'settings'; tab: SettingsTab };

function parseHash(): Route {
  const h = location.hash.replace(/^#\/?/, '');
  if (h.startsWith('run/')) return { page: 'run', id: h.slice(4) };
  if (h.startsWith('settings')) {
    const tab = h.split('/')[1] as SettingsTab;
    return { page: 'settings', tab: ['providers', 'capabilities', 'usage', 'memory'].includes(tab) ? tab : 'general' };
  }
  if (h === 'providers') return { page: 'settings', tab: 'providers' };
  return { page: 'new' };
}

export function navigate(path: string) {
  location.hash = '#/' + path;
}

/** The address of the page shown (the app's first page, the new chat's, has none of its own). */
export const pageNow = () => location.hash || '#/new';

/** Where 「返回對話」 in Settings leads: set by the app while it is shown. */
let wayBack: ((from: string, to: string) => void) | undefined;

/**
 * On to the workflow `id` that was started from the page `from` (pageNow() as it was sent; the answer can take a while).
 * A page the user opened meanwhile stays; then only the way back to `from` leads to that workflow.
 */
export function goOn(from: string, id: string) {
  if (pageNow() === from) navigate(`run/${id}`);
  else wayBack?.(from, `#/run/${id}`);
}

/**
 * Wide layouts show the chat list beside the chat; narrower ones keep it in a drawer. The same query as styles.css
 * (max-width: 1100px), negated: a width between 1100 and 1101 (a scaled display) is not "neither".
 */
const NARROW = '(max-width: 1100px)';
const wide = () => !window.matchMedia(NARROW).matches;
const onWidth = (fn: () => void) => {
  const mq = window.matchMedia(NARROW);
  mq.addEventListener('change', fn);
  return () => mq.removeEventListener('change', fn);
};
export const useWide = (): boolean => useSyncExternalStore(onWidth, wide);

/**
 * Narrow layouts (e.g. the VS Code side bar): history and settings move behind this bar. ☰ carries how many
 * conversations wait for you or failed lately (a number, in its name too); + is an action, never drawn as pressed; ⚙
 * shows where you are only inside Settings. In VS Code the logo and name are left out: the view's own title names
 * Aivenue. In Settings (which has no chat list) ☰ goes back to the last conversation with the list open.
 */
function CompactBar({ route, open, onMenu, menuRef, threads }: { route: Route; open: boolean; onMenu: () => void; menuRef: RefObject<HTMLButtonElement | null>; threads: ThreadSummary[] }) {
  const t = useT();
  const need = attention(threads);
  const count = need.waiting + need.failed;
  const label = attentionLabel(t, need);
  return (
    <div className="compact-bar">
      <button ref={menuRef} className="icon-btn menu-btn" title={label} aria-label={label} aria-expanded={open} aria-controls={route.page === 'settings' ? undefined : 'side-drawer'} onClick={onMenu}>
        <Ico i={Menu} size={16} />
        {count > 0 && (
          <span className={cx('menu-badge', need.waiting ? 'warn' : 'err')} aria-hidden="true">
            {count}
          </span>
        )}
      </button>
      <Logo />
      <span className="wordmark">Aivenue</span>
      <span className="grow" />
      <a className="icon-btn" href="#/new" title={t('新對話', 'New chat')} aria-label={t('新對話', 'New chat')}>
        <Ico i={Plus} size={16} />
      </a>
      <a className={cx('icon-btn', route.page === 'settings' && 'active')} href="#/settings/general" title={t('設定', 'Settings')} aria-label={t('設定', 'Settings')} aria-current={route.page === 'settings' ? 'page' : undefined}>
        <Ico i={SettingsIcon} size={16} />
      </a>
    </div>
  );
}

/**
 * The hub connection: nothing while it is open; otherwise, after a moment (a start or a quick reconnect shows nothing),
 * a thin strip under the top bar on every page. The element is always there, with the state as its class ("conn open"
 * while connected), so its words are read out when they appear.
 */
function Connection() {
  const t = useT();
  const conn = useConnection();
  const [late, setLate] = useState(false);
  // Timed from when it stopped being open: the tries in between (connecting, closed, connecting…) do not restart it,
  // so the strip neither waits for ever nor flickers while it keeps trying.
  const open = conn === 'open';
  useEffect(() => {
    setLate(false);
    if (open) return;
    const timer = setTimeout(() => setLate(true), 1500);
    return () => clearTimeout(timer);
  }, [open]);
  const shown = late && conn !== 'open';
  return (
    <div className={cx('conn', conn, shown && 'shown')} role="status">
      {shown && (
        <>
          <Ico i={LoaderCircle} size={14} className="spin" /> {t('重新連線中…', 'Reconnecting…')}
        </>
      )}
    </div>
  );
}

/** The window's title: what waits for the user, so that the taskbar says it too (the app's window follows its page's title). */
function PageTitle({ threads }: { threads: ThreadSummary[] }) {
  const t = useT();
  const waits = threads.filter((w) => summaryWait(w) && !w.resumesAt);
  const title = waits.length > 1 ? t(`${waits.length} 段對話等你處理`, `${waits.length} chats wait for you`) : waits.length ? `${waitWord(t, summaryWait(waits[0])!)} · ${waits[0].title}` : 'Aivenue';
  useEffect(() => {
    document.title = title;
  }, [title]);
  return null;
}

const WAIT_ICON: Record<WaitKind, LucideIcon> = { question: MessageCircleQuestionMark, approval: Hand, decision: Signpost };

/**
 * A conversation's state in its row, each its own shape: waiting for you (an answer, an approval, a decision: the same
 * word as its header), waiting for a quota reset (until when) and failed with a word, running and paused by icon.
 */
function RowState({ w }: { w: ThreadSummary }) {
  const t = useT();
  const st = wfStatus(t, w.status);
  const wait = summaryWait(w);
  if (wait)
    return (
      <span className="side-state warn">
        <Ico i={WAIT_ICON[wait]} size={14} /> {waitWord(t, wait)}
      </span>
    );
  if (w.resumesAt)
    return (
      <span className="side-state reset">
        <Ico i={TimerReset} size={14} /> {resetWord(t, w.resumesAt)}
      </span>
    );
  if (w.status === 'failed')
    return (
      <span className="side-state err">
        <Ico i={CircleX} size={14} /> {st.label}
      </span>
    );
  const icon = w.status === 'running' ? LoaderCircle : w.status === 'paused' ? Pause : w.status === 'incomplete' ? TriangleAlert : undefined;
  if (!icon) return null;
  return (
    <span className={cx('side-state', st.cls)} title={st.label}>
      <Ico i={icon} size={14} className={w.status === 'running' ? 'spin' : undefined} />
      <span className="sr-only">{st.label}</span>
    </span>
  );
}

/**
 * One conversation in the chat list: its link (title and state), and one ⋯ menu (rename; delete while it does not run).
 * The ⋯ shows on the open row, on pointing and on keyboard focus, and always on touch screens; a right-click on the row
 * opens the same menu and F2 renames.
 */
function SideRow({ w, active, onRename }: { w: ThreadSummary; active: boolean; onRename: () => void }) {
  const t = useT();
  const st = wfStatus(t, w.status);
  const wait = summaryWait(w);
  // It ended while the user was elsewhere: a dot until it is opened. (Failed or incomplete, its state says so beside it.)
  const unseen = useJustEnded(w);
  const justDone = unseen && w.status === 'completed' && t('剛完成', 'Just finished');
  const day = new Date(w.createdAt);
  const about = [w.title, wait ? waitWord(t, wait) : w.resumesAt ? resetWord(t, w.resumesAt) : justDone || st.label, w.messages > 1 && t(`${w.messages} 則訊息`, `${w.messages} messages`), w.cwd, `${day.getFullYear()}/${day.getMonth() + 1}/${day.getDate()}`].filter(Boolean).join('\n');
  const [menu, setMenu] = useState(0);
  const live = w.status === 'running' || w.status === 'paused' || w.status === 'waiting_human';
  const row = useRef<HTMLDivElement>(null);
  const remove = async () => {
    // Where the focus goes once this row is gone: to the next one, else the one before, else 「新對話」.
    const side = row.current!.closest('.sidebar')!;
    const links = [...side.querySelectorAll<HTMLElement>('a.side-item')];
    const at = links.findIndex((a) => row.current!.contains(a));
    const then = [...links.slice(at + 1), ...links.slice(0, at).reverse(), side.querySelector<HTMLElement>('a.side-link')];
    if (!(await deleteConversation(t, w.ids, w.copyLeft, w.processes))) return;
    // (The open one: on to a new chat, whose message box takes the focus. Not when another page was opened meanwhile.)
    if (w.ids.some((id) => location.hash === `#/run/${id}`)) return navigate('new');
    const now = document.activeElement;
    if (!now || now === document.body || row.current?.contains(now)) then.find((a) => a?.isConnected)?.focus();
  };
  return (
    <div
      ref={row}
      className="side-row"
      onContextMenu={(e) => {
        e.preventDefault();
        setMenu((n) => n + 1);
      }}
      onKeyDown={(e) => {
        if (e.key === 'F2') {
          e.preventDefault();
          onRename();
        }
      }}
    >
      <a href={`#/run/${w.id}`} className={cx('side-item', active && 'active')} aria-current={active ? 'page' : undefined} title={about}>
        <span className="side-item-title">{w.title}</span>
        {unseen && <span className="side-dot">{justDone && <span className="sr-only">{justDone}</span>}</span>}
        <RowState w={w} />
      </a>
      <MoreMenu
        className="side-more"
        label={t(`「${w.title}」的更多動作`, `More for "${w.title}"`)}
        openSignal={menu}
        items={[{ label: t('重新命名', 'Rename'), icon: Pencil, onSelect: onRename }, !live && 'sep', !live && { label: t('刪除對話…', 'Delete chat…'), icon: Trash2, danger: true, onSelect: () => void remove() }]}
      />
    </div>
  );
}

/** The chat list gets a filter once it holds more conversations than this. */
const FILTER_OVER = 8;

function Sidebar({ route, open, drawer, onHide, workflows }: { route: Route; open: boolean; drawer: boolean; onHide: () => void; workflows: ThreadSummary[] }) {
  const t = useT();
  // The conversation being renamed (its newest message's id, as listed). Done, the focus goes back to its row (when it
  // was left nowhere: the field is gone).
  const [renaming, setRenaming] = useState<string | null>(null);
  const renamed = useRef<string | null>(null);
  const ref = useRef<HTMLElement>(null);
  useOverlayKeys(ref, drawer && open, onHide);
  // Once there, the filter stays: deleting conversations must not take the field away while it is in use.
  const [filter, setFilter] = useState('');
  const filterable = useRef(false);
  filterable.current ||= workflows.length > FILTER_OVER;
  const shown = workflows.filter((w) => w.id === renaming || matchesFilter(w, filter));
  // What waits for you is never left out without a word.
  const waiting = workflows.filter((w) => summaryWait(w) && !shown.includes(w)).length;
  useEffect(() => {
    if (renaming) {
      renamed.current = renaming;
      return;
    }
    const id = renamed.current;
    renamed.current = null;
    if (!id || (document.activeElement && document.activeElement !== document.body)) return;
    // (Its new name may not fit the filter: then to the filter.)
    const find = (s: string) => ref.current?.querySelector<HTMLElement>(s);
    (find(`.side-item[href="#/run/${id}"]`) ?? find('.side-filter input'))?.focus();
  }, [renaming]);
  // Opened as a drawer: the focus goes into it, to the open conversation (else its first link).
  useEffect(() => {
    if (!drawer || !open) return;
    const el = ref.current;
    (el?.querySelector<HTMLElement>('.side-item.active') ?? el?.querySelector<HTMLElement>('a[href], button'))?.focus();
  }, [drawer, open]);
  let lastGroup = '';
  return (
    <aside id="side-drawer" ref={ref} className={cx('sidebar', open && 'open')} aria-label={t('對話紀錄', 'Chat history')} inert={drawer && !open ? true : undefined} {...(drawer && open ? { role: 'dialog', 'aria-modal': true } : {})}>
      <div className="side-top">
        <Logo />
        <span className="wordmark">Aivenue</span>
        <span className="grow" />
        <button className="icon-btn side-hide" title={t('收合側欄', 'Hide the sidebar')} aria-label={t('收合側欄', 'Hide the sidebar')} onClick={onHide}>
          <Ico i={PanelLeftClose} size={16} />
        </button>
      </div>
      <a className={cx('side-link', route.page === 'new' && 'active')} href="#/new" aria-current={route.page === 'new' ? 'page' : undefined}>
        <Ico i={Plus} className="side-icon" /> {t('新對話', 'New chat')}
      </a>
      {filterable.current && (
        <label className="gv-search side-filter">
          <Ico i={Search} size={14} />
          {/* Not while an IME composes: half a Chinese character fits nothing. */}
          <input
            type="search"
            aria-label={t('篩選對話', 'Filter chats')}
            placeholder={t('篩選標題或資料夾', 'Filter by title or folder')}
            onChange={(e) => !(e.nativeEvent as InputEvent).isComposing && setFilter(e.target.value)}
            onCompositionEnd={(e) => setFilter(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Escape' || !e.currentTarget.value) return;
              e.preventDefault();
              if (e.nativeEvent.isComposing) return;
              e.currentTarget.value = '';
              setFilter('');
            }}
          />
        </label>
      )}
      <div className="side-list">
        {filterable.current && (
          <div className="side-none" role="status">
            {[!shown.length && filter.trim() && t('沒有符合的對話', 'No matching chat'), waiting > 0 && t(`另有 ${waiting} 段等你處理`, `${waiting} more waiting for you`)].filter(Boolean).join(t('，', ', '))}
          </div>
        )}
        {shown.map((w) => {
          const group = relativeDay(t, w.createdAt);
          const header = group !== lastGroup ? ((lastGroup = group), <div className="side-group">{group}</div>) : null;
          const active = route.page === 'run' && w.ids.includes(route.id);
          return (
            <div key={w.id}>
              {header}
              {renaming === w.id ? (
                <div className={cx('side-item', 'renaming', active && 'active')}>
                  <RenameInput id={w.id} title={w.title} onDone={() => setRenaming(null)} />
                </div>
              ) : (
                <SideRow w={w} active={active} onRename={() => setRenaming(w.id)} />
              )}
            </div>
          );
        })}
      </div>
      <div className="side-bottom">
        <UpdateLink className="side-link" icon={CircleArrowUp} />
        <a className={cx('side-link', route.page === 'settings' && 'active')} href="#/settings/general">
          <Ico i={SettingsIcon} className="side-icon" /> {t('設定', 'Settings')}
        </a>
      </div>
    </aside>
  );
}

const HIDE_KEY = 'aivenue.sidebarHidden';
/**
 * Whether the user put the chat list away, as this page's storage last saw it: only the first guess, for the first
 * frame. The choice is kept in the settings (sidebarHidden, for the app and VS Code apart), which win once loaded.
 */
function readHidden(): boolean {
  try {
    return localStorage.getItem(HIDE_KEY) === '1';
  } catch {
    return false;
  }
}
function writeHidden(v: boolean) {
  try {
    if (v) localStorage.setItem(HIDE_KEY, '1');
    else localStorage.removeItem(HIDE_KEY);
  } catch {
    // not kept: it is only a convenience
  }
}

export function App() {
  const t = useT();
  const [route, setRoute] = useState<Route>(parseHash);
  const [menu, setMenu] = useState(false);
  // ☰ pressed in Settings: back to the last conversation, with the chat list open once there.
  const openAfterNav = useRef(false);
  const threads = useThreads();
  const isWide = useWide();
  // A narrow window: the chat list is a drawer (☰ opens it, Esc or the scrim closes it; closed, it is out of reach).
  const drawer = !isWide;
  const menuBtn = useRef<HTMLButtonElement>(null);
  // Wide layouts: the user can put the chat list away; ☰ brings it back. Kept in the settings, for the app and VS Code
  // apart: the app's page is served from a new port each start (another origin, its storage empty).
  const settings = useSettings();
  const host = useHostInfo();
  const side = host ? (host.host === 'vscode' ? 'vscode' : 'app') : undefined;
  const saved = side ? settings.sidebarHidden?.[side] : undefined;
  const [sideHidden, setSideHidden] = useState(readHidden);
  useEffect(() => {
    if (saved !== undefined) setSideHidden(saved);
  }, [saved]);
  // A change that could not be saved (e.g. another Aivenue was saving the settings) is undone and said, so the screen
  // never shows what is not on disk.
  const [sideNote, setSideNote] = useState<string>();
  const hideSide = (v: boolean) => {
    const before = sideHidden;
    setSideHidden(v);
    writeHidden(v);
    if (side)
      saveSettings({ sidebarHidden: { [side]: v } }).catch((e: Error) => {
        setSideHidden(before);
        writeHidden(before);
        setSideNote(t(`側欄的收合沒有存下來，已恢復原狀：${e.message}`, `The sidebar change was not saved and was undone: ${e.message}`));
        setTimeout(() => setSideNote(undefined), 6000);
      });
  };
  // Which conversation is in view, by its thread (each of its messages is a page of its own).
  const inView = route.page === 'run' ? (threads.find((w) => w.ids.includes(route.id))?.threadId ?? route.id) : undefined;
  useEffect(() => setShown(inView), [inView]);
  // Where "back to the conversation" in Settings goes: the last chat page shown.
  const [lastChat, setLastChat] = useState('#/new');
  useEffect(() => {
    if (route.page === 'run') setLastChat(`#/run/${route.id}`);
    if (route.page === 'new') setLastChat('#/new');
  }, [route]);
  useEffect(() => {
    wayBack = (from, to) => setLastChat((now) => (now === from ? to : now));
    return () => {
      wayBack = undefined;
    };
  }, []);
  useEffect(() => {
    const on = () => {
      setRoute(parseHash());
      setMenu(openAfterNav.current && !wide());
      openAfterNav.current = false;
    };
    // VS Code webviews swallow clicks on "#..." links (they only scroll), so in-app links navigate here.
    const onClick = (e: MouseEvent) => {
      const a = (e.target as Element | null)?.closest?.('a[href^="#/"]');
      if (!a) return;
      e.preventDefault();
      const to = a.getAttribute('href')!;
      // 「新對話」 on the new chat's own page: nothing opens anew, so the cursor goes into the box from here (as there, not
      // after a tap) and the drawer closes.
      if (to === '#/new' && pageNow() === to) {
        if (!tapped) document.querySelector<HTMLElement>('.composer textarea')?.focus();
        setMenu(false);
      }
      location.hash = to;
    };
    window.addEventListener('hashchange', on);
    document.addEventListener('click', onClick, true);
    return () => {
      window.removeEventListener('hashchange', on);
      document.removeEventListener('click', onClick, true);
    };
  }, []);
  // The drawer closed: the focus goes back to ☰ when it was in the drawer (or nowhere).
  const wasOpen = useRef(false);
  useEffect(() => {
    const open = drawer && menu;
    if (!open && wasOpen.current) {
      const a = document.activeElement;
      if (!a || a === document.body || document.getElementById('side-drawer')?.contains(a)) menuBtn.current?.focus();
    }
    wasOpen.current = open;
  }, [drawer, menu]);
  return (
    <>
      <PageTitle threads={threads} />
      <div className={cx('app', route.page === 'settings' && 'in-settings', sideHidden && 'side-hidden')}>
        {/* Settings has its own column (with a way back), so the chat list steps aside. */}
        {route.page !== 'settings' && <Sidebar route={route} open={menu} drawer={drawer} workflows={threads} onHide={() => (wide() ? hideSide(true) : setMenu(false))} />}
        {menu && route.page !== 'settings' && <div className="side-scrim" onClick={() => setMenu(false)} />}
        <main className="main">
          {/* Narrow: ☰ opens the drawer. Wide with the list put away: ☰ brings it back. */}
          {sideNote && (
            <div className="side-note" role="status">
              {sideNote}
            </div>
          )}
          <CompactBar
            route={route}
            threads={threads}
            open={route.page === 'settings' ? false : drawer ? menu : !sideHidden}
            menuRef={menuBtn}
            onMenu={() => {
              if (route.page === 'settings') {
                if (wide()) {
                  if (sideHidden) hideSide(false);
                } else openAfterNav.current = true;
                location.hash = lastChat;
                return;
              }
              if (wide() && sideHidden) hideSide(false);
              else setMenu(!menu);
            }}
          />
          <Connection />
          {route.page === 'new' && <Chat key="new" />}
          {route.page === 'run' && <Chat key={route.id} id={route.id} />}
          {route.page === 'settings' && <Settings tab={route.tab} backHref={lastChat} />}
        </main>
      </div>
      <AskHost />
    </>
  );
}
