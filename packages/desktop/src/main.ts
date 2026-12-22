import { app, BrowserWindow, dialog, Menu, nativeTheme, Notification, safeStorage, shell } from 'electron';
import * as path from 'node:path';
import { defaultDataDir, FileSecretStore, HubBusyError, startHub, type Hub, type Notice } from '@aivenue/core';

let hub: Hub | undefined;
let win: BrowserWindow | undefined;

/**
 * The window and taskbar icon follows the theme the page shows: the blue logo on a light page, the orange one on a dark
 * page (the files the UI build ships). Before the page says, the system's light or dark setting decides.
 */
const iconFor = (dark: boolean) => path.join(__dirname, 'ui', dark ? 'icon-dark.png' : 'icon.png');
let iconDark: boolean | undefined;

// Windows shows an app's notifications, and groups its taskbar button, under this id: the installer's shortcut has it
// (package.json, build.appId).
if (process.platform === 'win32') app.setAppUserModelId('dev.aivenue.desktop');

/** The window to the front; `run`: with this workflow's conversation in it. */
function bringForward(run?: string) {
  // (Closed already, while the hub waits for the agents' CLIs to end: no window to show.)
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.focus();
  if (run) void win.webContents.executeJavaScript(`location.hash = ${JSON.stringify(`#/run/${run}`)}`).catch(() => undefined);
}

/** The notifications on screen or in the system's list, one per conversation. Kept here: one nobody holds loses its click. */
const notifications = new Map<string, Notification>();
function clearNotifications() {
  for (const n of notifications.values()) n.close();
  notifications.clear();
}

/** Something happened to a conversation: said only while the window is not in front (the page shows it otherwise). */
function notify(n: Notice) {
  if (!win || win.isDestroyed() || win.isFocused()) return;
  win.flashFrame(true);
  // Where the system shows none (the portable version on Windows, some Linux desktops), the taskbar and the title say it.
  if (!Notification.isSupported()) return;
  notifications.get(n.threadId)?.close();
  const note = new Notification({ title: n.title, body: n.text });
  note.on('click', () => bringForward(n.id));
  notifications.set(n.threadId, note);
  note.show();
}

/** The app is on its way out: the user said so, or the system or a signal ends it. Nothing is asked any more. */
let leaving = false;
app.on('before-quit', () => (leaving = true));

/** Closing the window stops the workflows at work: asked once. */
function askToClose(w: BrowserWindow) {
  let asking = false;
  // Windows ends the session: never held up, and nothing else is said before the app is gone. The hub saves the workflows
  // and deletes the files with keys at once.
  w.on('session-end', () => {
    leaving = true;
    void hub?.close().catch(() => undefined);
    hub = undefined;
  });
  w.on('close', (e) => {
    const q = leaving ? undefined : hub?.closeQuestion();
    if (!q) return;
    e.preventDefault();
    if (asking) return;
    asking = true;
    void dialog
      .showMessageBox(w, { type: 'question', title: 'Aivenue', message: q.message, detail: q.detail, buttons: q.buttons, defaultId: 1, cancelId: 1, noLink: true })
      // (A question that cannot be shown does not keep the window open.)
      .then(({ response }) => response === 0, () => true)
      .then((close) => {
        asking = false;
        if (!close) return;
        leaving = true;
        w.close();
      });
  });
}

/** Opened again while this one still closes (its window is gone, the hub waits for the agents' CLIs to end): started anew after that. */
let again = false;

// Files that external processes (agent CLIs) must execute cannot live inside app.asar.
const unpacked = (p: string) => p.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => (win?.isDestroyed() ? (again = true) : bringForward()));

  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    try {
      // API keys are encrypted with the OS user's credentials (DPAPI on Windows, Keychain on macOS).
      const secrets = safeStorage.isEncryptionAvailable()
        ? new FileSecretStore(defaultDataDir(), {
            encrypt: (s) => safeStorage.encryptString(s).toString('base64'),
            decrypt: (c) => safeStorage.decryptString(Buffer.from(c, 'base64')),
          })
        : undefined;
      hub = await startHub({
        secrets,
        uiDir: path.join(__dirname, 'ui'),
        bridgePath: unpacked(path.join(__dirname, 'bridge.cjs')),
        version: app.getVersion(),
        hooks: {
          host: 'desktop',
          pickFolder: async () => {
            const r = win ? await dialog.showOpenDialog(win, { properties: ['openDirectory'] }) : await dialog.showOpenDialog({ properties: ['openDirectory'] });
            return r.canceled ? undefined : r.filePaths[0];
          },
          pickFiles: async () => {
            const opts = { properties: ['openFile', 'multiSelections'] as ('openFile' | 'multiSelections')[] };
            const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
            return r.canceled ? undefined : r.filePaths;
          },
          openPath: async (p) => {
            await shell.openPath(p);
          },
          openExternal: (url) => shell.openExternal(url),
          setAppearance: ({ dark }) => {
            if (dark === iconDark) return;
            iconDark = dark;
            win?.setIcon(iconFor(dark));
          },
          notify,
        },
      });
    } catch (e) {
      // Another Aivenue app (another install, or a portable copy) already runs these chats: say so, without a stack.
      if (e instanceof HubBusyError) dialog.showErrorBox('Aivenue 無法啟動', `${e.message}。請先關閉另一個 Aivenue，再開啟這一個。`);
      else dialog.showErrorBox('Aivenue 無法啟動', String((e as Error)?.stack ?? e));
      app.quit();
      return;
    }

    // Linux: the window's X11 class (WM_CLASS) is the app's name, which is the package name "@aivenue/desktop"
    // (productName is only electron-builder's), so the desktop never tied the window to the menu entry
    // (StartupWMClass=Aivenue). The class is taken when the window is created: the app is named "Aivenue" for that
    // moment only (creating the window is synchronous: nothing else runs in between) and gets its own name back right
    // after. Everything else that goes by the app's name (the OS keyring entry the API keys are encrypted with, the
    // data folder) sees the name it always had.
    const appName = app.getName();
    const renameForWindow = process.platform === 'linux' && appName !== 'Aivenue';
    if (renameForWindow) {
      app.setPath('userData', app.getPath('userData'));
      app.setName('Aivenue');
      // (The same for notifications: libnotify is given the app's name once, when they are first asked about.)
      Notification.isSupported();
    }
    try {
      win = new BrowserWindow({
        width: 1440,
        height: 920,
        minWidth: 960,
        minHeight: 600,
        title: 'Aivenue',
        icon: iconFor(iconDark ?? nativeTheme.shouldUseDarkColors),
        backgroundColor: '#0f1117',
        autoHideMenuBar: true,
        webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
      });
    } finally {
      if (renameForWindow) app.setName(appName);
    }
    // Back in front: the taskbar button is still, and what the notifications said is on the page.
    win.on('focus', () => {
      win?.flashFrame(false);
      clearNotifications();
    });
    win.on('closed', clearNotifications);
    askToClose(win);
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//.test(url)) void shell.openExternal(url);
      return { action: 'deny' };
    });
    win.webContents.on('will-navigate', (e, url) => {
      if (!url.startsWith(hub!.url)) e.preventDefault();
    });
    win.webContents.on('before-input-event', (_e, input) => {
      if (input.type === 'keyDown' && input.key === 'F12') win?.webContents.toggleDevTools();
    });
    await win.loadURL(hub.uiUrl);
  });

  app.on('window-all-closed', () => app.quit());
  // Whichever way the app ends, the hub closes first. (Ctrl+C in its terminal, a kill or a logout close the windows without
  // window-all-closed.) Asked to end again meanwhile, it goes at once.
  app.on('will-quit', (e) => {
    if (!hub) return;
    e.preventDefault();
    const closing = hub.close();
    hub = undefined;
    // (A moment later: Electron takes no quit() before this event is over, and the hub may close at once.)
    void closing
      .catch(() => undefined)
      .then(() =>
        setImmediate(() => {
          // (The portable version unpacks its program for each start: its own file is what is started again.)
          const portable = process.env.PORTABLE_EXECUTABLE_FILE;
          if (again) app.relaunch(portable ? { execPath: portable } : undefined);
          app.quit();
        }),
      );
  });
}
