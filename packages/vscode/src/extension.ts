import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { defaultDataDir, type Notice } from '@aivenue/core';
import { listenCopy } from './copy';
import { ensureHub, newWindowId, openChannel, readEndpoint, type Channel, type Endpoint } from './sharedHub';

/**
 * Every VS Code window shares one hub process (dist/hub.cjs): one record of the extension's chats, live in every
 * window, and one runner per workflow. This window keeps a control channel to it; the hub asks it, through that
 * channel, to open its dialogs, terminals and links, and to write VS Code's secret storage.
 */

/** Set by scripts/build.mjs (esbuild define). */
declare const __AIVENUE_BUILD__: string | undefined;
const BUILD = typeof __AIVENUE_BUILD__ === 'string' ? __AIVENUE_BUILD__ : 'dev';

const windowId = newWindowId();
let channel: Promise<Channel> | undefined;
/** The channel in use (one closed on purpose, when this window closes or the hub is replaced, is not reconnected). */
let current: Channel | undefined;
/** Until Aivenue is opened in this window: a channel that only listens to a hub another window started (see listen). */
let listening: Promise<Channel | undefined> | undefined;
let closing = false;
let panel: vscode.WebviewPanel | undefined;
/** The view in the side bar, once it was opened. */
let chat: vscode.WebviewView | undefined;
/** This window's webviews: shown again when the hub is replaced (its port and token change). */
const views = new Set<vscode.Webview>();
/** The conversation each of them shows, as its page says. */
const showing = new Map<vscode.Webview, string | undefined>();
/** The conversation a page that is just being opened starts with. */
let startWith: string | undefined;
let status: vscode.StatusBarItem | undefined;
const INDEX = 'aivenue.secretKeys';

/** When this window was last in front: the hub speaks to the one used last. */
let focusedAt = vscode.window.state.focused ? Date.now() : 0;
const state = () => ({ cwd: windowCwd(), focused: vscode.window.state.focused, focusedAt });
const say = (label = 'Aivenue') => void (status && (status.text = `$(hubot) ${label}`));

/** This window's pages the user has in front of them. */
const inFront = () => (vscode.window.state.focused ? [chat, panel].flatMap((v) => (v?.visible ? [v.webview] : [])) : []);
/** Each page is told whether it is one of them: it cannot tell by itself (typing in the editor beside it, it has no focus). */
const tellPages = () => {
  const front = inFront();
  for (const v of views) void v.postMessage({ type: 'aivenue.front', on: front.includes(v) });
};
/** What a page says of itself: the conversation it shows. */
const listenPage = (webview: vscode.Webview) =>
  webview.onDidReceiveMessage((m: { type?: string; threadId?: string }) => {
    if (m?.type !== 'aivenue.showing') return;
    showing.set(webview, m.threadId);
    tellPages();
  });

/** This window's project: where a chat started here works. */
function windowCwd(): string | undefined {
  const ed = vscode.window.activeTextEditor;
  return (ed ? vscode.workspace.getWorkspaceFolder(ed.document.uri)?.uri.fsPath : undefined) ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

/** What the hub asks this window to do. */
function handlers(ctx: vscode.ExtensionContext) {
  const index = () => ctx.globalState.get<string[]>(INDEX, []);
  return {
    pickFolder: async () => {
      const r = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: false, defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri });
      return r?.[0]?.fsPath;
    },
    pickFiles: async () => {
      const r = await vscode.window.showOpenDialog({ canSelectFiles: true, canSelectFolders: false, canSelectMany: true, defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri });
      return r?.map((u) => u.fsPath);
    },
    openPath: async (p: string) => {
      const uri = vscode.Uri.file(p);
      try {
        if (fs.statSync(p).isDirectory()) await vscode.commands.executeCommand('revealFileInOS', uri);
        else await vscode.window.showTextDocument(uri, { preview: true });
      } catch {
        void vscode.window.showWarningMessage(`找不到 ${p}`);
      }
    },
    openExternal: async (url: string) => {
      await vscode.env.openExternal(vscode.Uri.parse(url));
    },
    // Install / sign-in run in VS Code's own terminal: no separate window, and it works over Remote SSH / WSL.
    openTerminal: ({ title, cwd, line, env }: { title: string; cwd: string; line: string; env: Record<string, string> }) => {
      const win = process.platform === 'win32';
      const shell = win ? process.env.ComSpec || 'cmd.exe' : fs.existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
      const term = vscode.window.createTerminal({
        name: `Aivenue · ${title}`,
        cwd,
        env,
        shellPath: shell,
        // cmd.exe: /s /k "line" runs the line as written and keeps the terminal open afterwards.
        shellArgs: win ? `/d /s /k "${line}"` : ['-lc', `${line}; exec ${shell} -l`],
      });
      term.show();
    },
    // Something happened in a conversation: said here, unless the user is looking at it.
    notify: (n: Notice, open: string) => {
      if (inFront().some((v) => showing.get(v) === n.threadId)) return;
      // (VS Code makes a link of "[…](…)" in a message: not of a chat's name, which an agent may have given.)
      void vscode.window.showInformationMessage(`${n.text} · ${n.title.replaceAll('](', '] (')}`, open).then((picked) => void (picked && openChat(n.id)));
    },
    waiting: say,
    // VS Code's secret storage (shared by every window); the hub keeps its own copy of what it holds.
    'secrets.set': async (k: string, v: string) => {
      await ctx.secrets.store(`aivenue:${k}`, v);
      await ctx.globalState.update(INDEX, [...new Set([...index(), k])]);
    },
    'secrets.delete': async (k: string) => {
      await ctx.secrets.delete(`aivenue:${k}`);
      await ctx.globalState.update(INDEX, index().filter((x) => x !== k));
    },
  };
}

/** Start the shared hub: VS Code's own runtime as Node (or the remote server's Node), given the secrets on stdin. */
async function startHubProcess(ctx: vscode.ExtensionContext) {
  const secrets: Record<string, string> = {};
  for (const k of ctx.globalState.get<string[]>(INDEX, [])) {
    const v = await ctx.secrets.get(`aivenue:${k}`);
    if (v !== undefined) secrets[k] = v;
  }
  const child = spawn(process.execPath, [path.join(ctx.extensionPath, 'dist', 'hub.cjs')], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore'],
    windowsHide: true,
  });
  child.stdin?.end(JSON.stringify({ version: String(ctx.extension.packageJSON.version ?? '0.1.0'), secrets }));
  child.unref();
}

function connect(ctx: vscode.ExtensionContext): Promise<Channel> {
  channel ??= (async () => {
    // (A channel of this window that only listens is replaced by this one: never the other way round.)
    await listening;
    const dataDir = defaultDataDir();
    let ch = await ensureHub({ dataDir, windowId, handlers: handlers(ctx), spawn: () => startHubProcess(ctx) });
    // A hub of another build: replaced when nothing runs on it; otherwise it serves on until its work is done.
    if (ch.endpoint.build !== BUILD) {
      const st = await ch.control<{ active: number }>('status').catch(() => ({ active: 1 }));
      if (!st.active) {
        await ch.control('shutdown').catch(() => undefined);
        ch.close();
        const old = ch.endpoint.pid;
        for (let i = 0; i < 50 && isAlive(old); i++) await new Promise((r) => setTimeout(r, 100));
        ch = await ensureHub({ dataDir, windowId, handlers: handlers(ctx), spawn: () => startHubProcess(ctx) });
      } else void vscode.window.showInformationMessage(`Aivenue：背景服務是另一個版本（${ch.endpoint.build}），目前有工作在執行；全部結束、重新載入視窗後會換成這一版。`);
    }
    ch.state(state());
    current = ch;
    const mine = ch;
    // The hub stopped (crashed, or replaced): connect again and show this window's webviews on the new one.
    ch.onClose(() => {
      if (closing || current !== mine) return;
      current = undefined;
      channel = undefined;
      say();
      setTimeout(() => {
        void connect(ctx)
          .then((next) => {
            for (const v of views) void moveTo(v, ctx, next.endpoint);
          })
          .catch(() => undefined);
      }, 500);
    });
    return ch;
  })();
  channel.catch(() => (channel = undefined));
  return channel;
}

/**
 * In a window where Aivenue was not opened: once a hub runs that another window started, hear from it too (how many
 * conversations wait, and the messages when this window is the one used last). It starts no hub and keeps none running.
 */
function listen(ctx: vscode.ExtensionContext) {
  const ep = channel || listening || closing ? undefined : readEndpoint(defaultDataDir());
  if (ep?.build !== BUILD) return;
  listening = openChannel(ep, windowId, handlers(ctx), 3000, true).catch(() => undefined);
  void listening.then((ch) => {
    if (!ch) return void (listening = undefined);
    ch.state(state());
    ch.onClose(() => {
      listening = undefined;
      // (Closed because Aivenue is opened here now: the channel in use says how many wait.)
      if (!channel) say();
    });
  });
}

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function render(webview: vscode.Webview, ctx: vscode.ExtensionContext, ep: Endpoint) {
  webview.html = await webviewHtml(webview, ctx, ep);
}

/** Where a webview reaches the hub: its http base and its socket (with this window's id). */
async function hubAddress(ep: Endpoint): Promise<{ httpBase: string; wsUrl: string }> {
  // Remote workspaces: the webview runs locally, so the hub port must be forwarded.
  const external = await vscode.env.asExternalUri(vscode.Uri.parse(`http://127.0.0.1:${ep.port}`));
  const httpBase = external.toString(true).replace(/\/$/, '');
  // `window`: the hub runs this webview's calls as this window (its dialogs, its project).
  const wsUrl = httpBase.replace(/^http/, 'ws') + `/ws?token=${ep.token}&window=${encodeURIComponent(windowId)}`;
  return { httpBase, wsUrl };
}

/**
 * The hub came back (on another port): the page is told where and connects there itself, so it is not rebuilt. What
 * the user was writing, the chat shown and the calls still waiting (sent again with their operation ids) stay. A page
 * that does not answer within a few seconds (it was not ready) is loaded anew, as before.
 */
async function moveTo(webview: vscode.Webview, ctx: vscode.ExtensionContext, ep: Endpoint) {
  const { wsUrl } = await hubAddress(ep);
  const answered = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => (sub.dispose(), resolve(false)), 3000);
    const sub = webview.onDidReceiveMessage((m: { type?: string; wsUrl?: string }) => {
      if (m?.type !== 'aivenue.hub.moved' || m.wsUrl !== wsUrl) return;
      clearTimeout(timer);
      sub.dispose();
      resolve(true);
    });
    void webview.postMessage({ type: 'aivenue.hub', wsUrl }).then((sent) => {
      if (!sent) (clearTimeout(timer), sub.dispose(), resolve(false));
    });
  });
  if (!answered && views.has(webview)) await render(webview, ctx, ep);
}

async function webviewHtml(webview: vscode.Webview, ctx: vscode.ExtensionContext, ep: Endpoint): Promise<string> {
  const uiDir = vscode.Uri.joinPath(ctx.extensionUri, 'dist', 'ui');
  let html = fs.readFileSync(path.join(uiDir.fsPath, 'index.html'), 'utf8');
  const nonce = randomBytes(16).toString('base64');
  const { httpBase, wsUrl } = await hubAddress(ep);
  // Any port of the hub's host: a hub started again (another port) is reached without rebuilding the page.
  const hubHttp = `${new URL(httpBase).protocol}//${new URL(httpBase).hostname}:*`;
  const hubWs = hubHttp.replace(/^http/, 'ws');
  const assetBase = webview.asWebviewUri(uiDir).toString();
  html = html.replace(/(src|href)="\.?\/(assets\/[^"]+)"/g, (_m, attr: string, rel: string) => `${attr}="${assetBase}/${rel}"`);
  html = html.replace(/<script /g, `<script nonce="${nonce}" `);
  const csp = [
    `default-src 'none'`,
    `img-src ${webview.cspSource} data: blob: ${hubHttp}`,
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `font-src ${webview.cspSource}`,
    `script-src 'nonce-${nonce}'`,
    `connect-src ${hubWs} ${hubHttp}`,
  ].join('; ');
  const hash = startWith ? `location.hash=${JSON.stringify(`#/run/${startWith}`)};` : '';
  startWith = undefined;
  const boot = `<meta http-equiv="Content-Security-Policy" content="${csp}"><script nonce="${nonce}">window.__AIVENUE__=${JSON.stringify({ wsUrl, host: 'vscode' })};${hash}</script>`;
  return html.replace('<head>', `<head>${boot}`);
}

async function show(webview: vscode.Webview, ctx: vscode.ExtensionContext): Promise<boolean> {
  try {
    const ch = await connect(ctx);
    views.add(webview);
    await render(webview, ctx, ch.endpoint);
    return true;
  } catch (e) {
    void vscode.window.showErrorMessage(`Aivenue 無法啟動：${(e as Error).message}`);
    return false;
  }
}

const webviewOptions = (ctx: vscode.ExtensionContext): vscode.WebviewOptions => ({
  enableScripts: true,
  localResourceRoots: [vscode.Uri.joinPath(ctx.extensionUri, 'dist', 'ui')],
});

/** The chat in the Secondary Side Bar (right), next to the editor — like Copilot Chat. */
class ChatViewProvider implements vscode.WebviewViewProvider {
  constructor(private ctx: vscode.ExtensionContext) {}

  async resolveWebviewView(view: vscode.WebviewView) {
    chat = view;
    view.webview.options = webviewOptions(this.ctx);
    view.webview.html = '<body style="font-family:sans-serif;opacity:.6;padding:12px">Aivenue 啟動中…</body>';
    const copy = listenCopy(view.webview);
    const page = listenPage(view.webview);
    view.onDidChangeVisibility(tellPages);
    view.onDidDispose(() => {
      if (chat === view) chat = undefined;
      forget(view.webview, copy, page);
    });
    await show(view.webview, this.ctx);
  }
}

/** A webview is gone. */
function forget(webview: vscode.Webview, ...listeners: vscode.Disposable[]) {
  views.delete(webview);
  showing.delete(webview);
  for (const l of listeners) l.dispose();
}

/** The same chat as an editor tab, for a wide layout. */
async function openPanel(ctx: vscode.ExtensionContext) {
  if (panel) {
    panel.reveal();
    return;
  }
  panel = vscode.window.createWebviewPanel('aivenue', 'Aivenue', vscode.ViewColumn.Active, { ...webviewOptions(ctx), retainContextWhenHidden: true });
  panel.iconPath = vscode.Uri.joinPath(ctx.extensionUri, 'dist', 'ui', 'icon.svg');
  const webview = panel.webview;
  const copy = listenCopy(webview);
  const page = listenPage(webview);
  panel.onDidChangeViewState(tellPages, null, ctx.subscriptions);
  panel.onDidDispose(() => ((panel = undefined), forget(webview, copy, page)), null, ctx.subscriptions);
  if (!(await show(webview, ctx))) panel?.dispose();
}

const focusChat = () => vscode.commands.executeCommand('aivenue.chat.focus');

/** Show a conversation: in the editor tab when Aivenue is there and not in the side bar, else in the side bar (opened for it when it was not). */
async function openChat(id: string) {
  const tab = chat?.visible ? undefined : panel;
  if (!tab && !chat) startWith = id;
  await (tab ? tab.reveal() : focusChat());
  void (tab ?? chat)?.webview.postMessage({ type: 'aivenue.open', id });
}

export function activate(ctx: vscode.ExtensionContext) {
  const tell = () => void (channel ?? listening)?.then((ch) => ch?.state(state())).catch(() => undefined);
  let front = vscode.window.state.focused;
  const timer = setInterval(() => listen(ctx), 5000);
  ctx.subscriptions.push(
    { dispose: () => clearInterval(timer) },
    vscode.window.registerWebviewViewProvider('aivenue.chat', new ChatViewProvider(ctx), { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand('aivenue.open', focusChat),
    vscode.commands.registerCommand('aivenue.openInEditor', () => openPanel(ctx)),
    vscode.commands.registerCommand('aivenue.openInBrowser', async () => {
      const ch = await connect(ctx);
      const external = await vscode.env.asExternalUri(vscode.Uri.parse(`http://127.0.0.1:${ch.endpoint.port}/?token=${ch.endpoint.token}`));
      await vscode.env.openExternal(external);
    }),
    // The hub follows this window's project and focus (a new chat started here works in this window's folder).
    vscode.window.onDidChangeActiveTextEditor(tell),
    vscode.workspace.onDidChangeWorkspaceFolders(tell),
    vscode.window.onDidChangeWindowState((s) => {
      // (Also when it leaves the front: until now it was the one in use.)
      if (s.focused || front) focusedAt = Date.now();
      front = s.focused;
      tell();
      tellPages();
    }),
  );
  status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  say();
  status.tooltip = '開啟 Aivenue 多 agent 工作流';
  status.command = 'aivenue.open';
  status.show();
  ctx.subscriptions.push(status);
  listen(ctx);
  if (vscode.workspace.getConfiguration('aivenue').get<boolean>('openOnStartup')) void focusChat();
}

/** This window closes: only its channel goes; the hub serves the other windows (and stops when none is left). */
export async function deactivate() {
  closing = true;
  for (const c of [channel, listening]) (await c?.catch(() => undefined))?.close();
}
