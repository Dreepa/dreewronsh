'use strict';
// Electron main process for the DynaWarrior desktop build.
// CommonJS on purpose: package.json declares "type": "module".

const { app, BrowserWindow, Menu, ipcMain, session, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const IS_DEV = process.env.DW_DEV === '1';
const DEV_URL = process.env.DW_DEV_URL || 'http://localhost:5173';
const INDEX_FILE = path.join(__dirname, '..', 'dist', 'index.html');
const ICON_FILE = path.join(__dirname, 'icon.png');
const PRELOAD_FILE = path.join(__dirname, 'preload.cjs');

// A second instance on the same PC (e.g. to try multiplayer against yourself) needs its own
// profile, otherwise the single-instance lock sends it away:
//   DynaWarrior.exe --dw-profile=2      (or environment variable DW_PROFILE=2)
const PROFILE = String(app.commandLine.getSwitchValue('dw-profile') || process.env.DW_PROFILE || '').toLowerCase();
if (/^[a-z0-9]{1,16}$/.test(PROFILE)) {
  app.setPath('userData', `${app.getPath('userData')}-${PROFILE}`);
}

// Test switch, no effect unless passed: automated checks must never put a window in front of the
// person using this PC.
//   --dw-hidden            (or DW_HIDDEN=1)          the window is created but never shown
//   --dw-hidden=offscreen  (or DW_HIDDEN=offscreen)  shown without focus, far outside every screen
// In both cases: never fullscreen, never focused, not in the taskbar, no sound, no Steam overlay
// switches, and the window state file is left alone.
const HIDDEN_ARG = String(
  app.commandLine.getSwitchValue('dw-hidden') || (app.commandLine.hasSwitch('dw-hidden') ? '1' : '') || process.env.DW_HIDDEN || '',
).toLowerCase();
const HIDDEN = HIDDEN_ARG !== '' && HIDDEN_ARG !== '0';
const HIDDEN_OFFSCREEN = HIDDEN && HIDDEN_ARG === 'offscreen';
const OFFSCREEN_POS = -32000;

const DEFAULT_STATE = { width: 1600, height: 900, fullscreen: true, maximized: false };
const MIN_WIDTH = 1280;
const MIN_HEIGHT = 720;

/** @type {BrowserWindow | null} */
let mainWindow = null;

function stateFile() {
  return path.join(app.getPath('userData'), 'window-state.json');
}

function loadState() {
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    const state = { ...DEFAULT_STATE };
    if (Number.isFinite(raw.width)) state.width = Math.max(MIN_WIDTH, Math.round(raw.width));
    if (Number.isFinite(raw.height)) state.height = Math.max(MIN_HEIGHT, Math.round(raw.height));
    if (typeof raw.fullscreen === 'boolean') state.fullscreen = raw.fullscreen;
    if (typeof raw.maximized === 'boolean') state.maximized = raw.maximized;
    return state;
  } catch {
    // First launch or unreadable file: fall back to defaults (fullscreen).
    return { ...DEFAULT_STATE };
  }
}

function saveState(win, lastNormalSize) {
  // A hidden test run must not change how the game opens next time.
  if (HIDDEN) return;
  try {
    const state = {
      width: lastNormalSize.width,
      height: lastNormalSize.height,
      fullscreen: win.isFullScreen(),
      maximized: win.isMaximized(),
    };
    fs.mkdirSync(path.dirname(stateFile()), { recursive: true });
    fs.writeFileSync(stateFile(), JSON.stringify(state, null, 2));
  } catch (err) {
    console.error('[DynaWarrior] could not save window state:', err);
  }
}

// ------------------------------------------------------------------ settings and saves
// Chromium flushes localStorage lazily, so the game mirrors what it persists into JSON files
// under <userData>/store (desktop/store.cjs, atomic writes). They are read once, before the
// window opens; the preload script hands them to the page synchronously.
// The dev build keeps its own folder: saves made while developing never replace the player's.

const store = require('./store.cjs').createStore({
  dir: path.join(app.getPath('userData'), IS_DEV ? 'store-dev' : 'store'),
  log: (line) => console.error(`[DynaWarrior store] ${line}`),
});
store.load();

let storageFlushTimer = null;
/** Also nudge Chromium to write localStorage soon (it stays the fallback copy). */
function flushWebStorageSoon() {
  if (storageFlushTimer !== null) return;
  storageFlushTimer = setTimeout(() => {
    storageFlushTimer = null;
    try {
      session.defaultSession.flushStorageData();
    } catch {
      /* not ready or already shutting down */
    }
  }, 1000);
}

// ----------------------------------------------------------------- multiplayer host
// The relay core (desktop/relay.cjs) runs inside this process while the player hosts a game.
// desktop/host-session.cjs owns it. Players reach it by address (WebSocket listener, the
// classic dw:host:* calls) and/or through Steam (desktop/steam.cjs, dw:steam:* calls).

const relayModule = require('./relay.cjs');
const hostSession = require('./host-session.cjs').createHostSession({
  relay: relayModule,
  log: (line) => console.log(`[DynaWarrior relay] ${line}`),
});

function startHost(port) {
  return hostSession.startWebSocket(port);
}

async function stopHost() {
  await hostSession.stop('host-left');
  return { ok: true };
}

function hostStatus() {
  return hostSession.status();
}

// ---------------------------------------------------------------------------- steam
// Everything Steam lives in desktop/steam.cjs; the app id is in desktop/steam-config.cjs.
// The game must run without Steam: when init fails the service reports "unavailable".
//   --dw-no-steam    / DW_STEAM=0           no Steam at all
//   --dw-no-overlay  / DW_STEAM_OVERLAY=0   Steam, but without the overlay switches

const steamConfig = require('./steam-config.cjs');
const STEAM_OFF = app.commandLine.hasSwitch('dw-no-steam') || process.env.DW_STEAM === '0';
const steamLog = (line) => console.log(`[DynaWarrior steam] ${line}`);

const steam = require('./steam.cjs').createSteamService({
  config: steamConfig,
  loadSteamworks: () => require('steamworks.js'),
  host: hostSession,
  protocolVersion: relayModule.PROTOCOL_VERSION,
  version: app.getVersion(),
  disabledReason: STEAM_OFF ? 'Steam integration is switched off (--dw-no-steam or DW_STEAM=0).' : null,
  log: steamLog,
  emit: (event) => {
    const win = mainWindow;
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
    win.webContents.send('dw:steam:event', event);
  },
});

/** Runs before app.whenReady(): the overlay needs its Chromium switches set by then. */
function startSteam() {
  if (!STEAM_OFF && steamConfig.restartThroughSteam && steamConfig.appId !== steamConfig.devAppId && app.isPackaged) {
    try {
      // Started outside Steam: Steam relaunches the game properly, this process ends.
      if (require('steamworks.js').restartAppIfNecessary(steamConfig.appId)) app.exit(0);
    } catch (err) {
      steamLog(`restartAppIfNecessary failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const status = steam.init();
  const overlayOff = app.commandLine.hasSwitch('dw-no-overlay') || process.env.DW_STEAM_OVERLAY === '0';
  if (status.available && steamConfig.overlay && !overlayOff && !HIDDEN) {
    try {
      require('steamworks.js').electronEnableSteamOverlay();
      steam.setOverlayEnabled(true);
    } catch (err) {
      steamLog(`overlay could not be enabled: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  // Cold start through an invite: Steam passes "+connect_lobby <id>".
  steam.noteLaunchArgs(process.argv);
}

/** Only the game's own top-level page may talk to the host API. */
function isTrustedSender(event) {
  const win = mainWindow;
  if (!win || win.isDestroyed() || event.sender !== win.webContents) return false;
  const frame = event.senderFrame;
  return Boolean(frame) && frame === win.webContents.mainFrame && isAllowedUrl(frame.url);
}

function guarded(handler) {
  return (event, ...args) => {
    if (!isTrustedSender(event)) throw new Error('forbidden');
    return handler(...args);
  };
}

function registerHostIpc() {
  ipcMain.handle('dw:host:start', guarded((port) => {
    if (port !== undefined && port !== null && typeof port !== 'number') {
      return { ok: false, error: 'invalid-port', message: 'The port must be a number.' };
    }
    return startHost(port);
  }));
  ipcMain.handle('dw:host:stop', guarded(() => stopHost()));
  ipcMain.handle('dw:host:status', guarded(() => hostStatus()));
  ipcMain.handle('dw:host:addresses', guarded(() => relayModule.lanAddresses()));
}

/** Keys and sizes are validated inside desktop/store.cjs; an unknown key is refused. */
function registerStoreIpc() {
  // Synchronous on purpose: the page needs language and save before its first frame.
  ipcMain.on('dw:store:load', (event) => {
    event.returnValue = isTrustedSender(event) ? store.all() : {};
  });
  ipcMain.handle('dw:store:set', guarded((key, value) => {
    const ok = store.set(key, value === null || value === undefined ? null : value);
    if (ok) flushWebStorageSoon();
    return { ok };
  }));
}

/** Fullscreen and quitting for the settings dialog and the pause menu. */
function registerWindowIpc() {
  ipcMain.handle('dw:window:fullscreen:get', guarded(() => ({ fullscreen: Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFullScreen()) })));
  ipcMain.handle('dw:window:fullscreen:set', guarded((on) => {
    const win = mainWindow;
    if (!win || win.isDestroyed()) return { ok: false, fullscreen: false };
    // A hidden test run never goes fullscreen.
    if (HIDDEN) return { ok: false, fullscreen: false, reason: 'hidden' };
    win.setFullScreen(on === true);
    return { ok: true, fullscreen: on === true };
  }));
  ipcMain.handle('dw:app:quit', guarded(() => {
    const win = mainWindow;
    // The regular close path: window state, the page's last save, pending files.
    if (win && !win.isDestroyed()) setImmediate(() => win.close());
    else setImmediate(() => app.quit());
    return { ok: true };
  }));
}

/** All arguments are validated inside desktop/steam.cjs; nothing here is trusted. */
function registerSteamIpc() {
  const handle = (channel, handler) => ipcMain.handle(channel, guarded(handler));
  handle('dw:steam:status', () => steam.status());
  handle('dw:steam:createLobby', (options) => steam.createLobby(options));
  handle('dw:steam:joinLobby', (lobbyId) => steam.joinLobby(lobbyId));
  handle('dw:steam:leave', () => steam.leave());
  handle('dw:steam:lobby', () => steam.lobbyInfo());
  handle('dw:steam:listLobbies', () => steam.listLobbies());
  handle('dw:steam:invite', () => steam.invite());
  handle('dw:steam:takeJoin', () => steam.takePendingJoin());
  handle('dw:steam:connect', () => steam.connect());
  handle('dw:steam:disconnect', (channel) => (Number.isInteger(channel) ? steam.disconnect(channel) : { ok: true }));
  handle('dw:steam:presence', (entries) => (entries === null ? steam.clearRichPresence() : steam.setRichPresence(entries)));
  handle('dw:steam:achievement:unlock', (name) => steam.unlockAchievement(name));
  handle('dw:steam:achievement:has', (name) => steam.hasAchievement(name));
  handle('dw:steam:stat:set', (name, value) => steam.setStat(name, value));
  handle('dw:steam:stat:get', (name) => steam.getStat(name));
  handle('dw:steam:cloud:list', () => steam.cloudList());
  handle('dw:steam:cloud:read', (name) => steam.cloudRead(name));
  handle('dw:steam:cloud:write', (name, content) => steam.cloudWrite(name, content));
  handle('dw:steam:cloud:delete', (name) => steam.cloudDelete(name));
  // Messages to the relay are one-way and frequent: no reply, order as sent.
  ipcMain.on('dw:steam:send', (event, channel, text) => {
    if (!isTrustedSender(event) || !Number.isInteger(channel)) return;
    try {
      steam.send(channel, text);
    } catch (err) {
      steamLog(`send failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
}

function isAllowedUrl(url) {
  try {
    const target = new URL(url);
    if (IS_DEV) return target.origin === new URL(DEV_URL).origin;
    // Production: only files of the packaged app itself.
    return target.protocol === 'file:';
  } catch {
    return false;
  }
}

function openExternal(url) {
  try {
    const { protocol } = new URL(url);
    if (protocol === 'https:' || protocol === 'http:' || protocol === 'mailto:') {
      void shell.openExternal(url);
    }
  } catch {
    /* ignore malformed URLs */
  }
}

function createWindow() {
  const state = loadState();
  if (HIDDEN) {
    state.fullscreen = false;
    state.maximized = false;
  }
  const lastNormalSize = { width: state.width, height: state.height };

  const win = new BrowserWindow({
    width: state.width,
    height: state.height,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    useContentSize: true,
    center: !HIDDEN,
    ...(HIDDEN ? { x: OFFSCREEN_POS, y: OFFSCREEN_POS, focusable: false, skipTaskbar: true, paintWhenInitiallyHidden: true } : {}),
    show: false,
    title: 'DynaWarrior',
    backgroundColor: '#02040a',
    autoHideMenuBar: true,
    icon: fs.existsSync(ICON_FILE) ? ICON_FILE : undefined,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      preload: PRELOAD_FILE,
      devTools: IS_DEV,
      // Keep the game loop and audio running at full rate when unfocused.
      backgroundThrottling: false,
    },
  });
  mainWindow = win;
  win.removeMenu();

  win.once('ready-to-show', () => {
    if (HIDDEN) {
      // Never show(), never focus(). The off-screen variant exists for anything that needs a painted window.
      if (HIDDEN_OFFSCREEN) {
        win.showInactive();
        win.setPosition(OFFSCREEN_POS, OFFSCREEN_POS);
      }
      return;
    }
    if (state.fullscreen) win.setFullScreen(true);
    else if (state.maximized) win.maximize();
    win.show();
    win.focus();
  });

  // Keep the window title fixed, whatever the page's <title> says.
  win.on('page-title-updated', (event) => event.preventDefault());

  const rememberSize = () => {
    if (win.isDestroyed() || win.isFullScreen() || win.isMaximized() || win.isMinimized()) return;
    const [width, height] = win.getContentSize();
    lastNormalSize.width = width;
    lastNormalSize.height = height;
  };
  win.on('resize', rememberSize);
  // The settings dialog shows the fullscreen state, whoever changed it (F11, Alt+Enter, the dialog).
  const tellFullscreen = () => {
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send('dw:window:fullscreen', win.isFullScreen());
  };
  win.on('enter-full-screen', tellFullscreen);
  win.on('leave-full-screen', tellFullscreen);
  // Closing saves the window state and gives the page one chance to store the running game
  // (it otherwise saves every few days). The page answers at once; a hung page costs 400 ms.
  let pageAsked = false;
  win.on('close', (event) => {
    saveState(win, lastNormalSize);
    const contents = win.webContents;
    if (pageAsked || contents.isDestroyed() || contents.isCrashed()) return;
    pageAsked = true;
    event.preventDefault();
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      ipcMain.removeListener('dw:before-close:done', onDone);
      // Let the background writer finish what the page just handed over, then close for good.
      const close = () => {
        if (!win.isDestroyed()) win.close();
      };
      Promise.race([store.flush(), new Promise((resolve) => setTimeout(resolve, 1500))]).then(close, close);
    };
    const onDone = (ev) => {
      if (ev.sender === contents) finish();
    };
    ipcMain.on('dw:before-close:done', onDone);
    setTimeout(finish, 400);
    try {
      contents.send('dw:before-close');
    } catch {
      finish();
    }
  });
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
    // Hosting ends with the window: tell the guests and free the port.
    void stopHost();
    // A guest leaves the Steam lobby with the window.
    void steam.leave();
  });

  const wc = win.webContents;
  // A test run in the background stays silent as well.
  if (HIDDEN) wc.setAudioMuted(true);

  // F11 and Alt+Enter toggle fullscreen.
  wc.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.isAutoRepeat) return;
    const isF11 = input.key === 'F11' && !input.alt && !input.control && !input.meta;
    const isAltEnter = input.key === 'Enter' && input.alt && !input.control && !input.meta;
    if ((isF11 || isAltEnter) && !HIDDEN) {
      event.preventDefault();
      win.setFullScreen(!win.isFullScreen());
    } else if (IS_DEV && input.key === 'F12') {
      // Development only: the menu (and its shortcuts) is removed, so open DevTools by hand.
      event.preventDefault();
      wc.toggleDevTools();
    }
  });

  // A reloaded page has lost its relay connection: close it instead of waiting for the idle timeout.
  wc.on('did-start-navigation', (details) => {
    if (details && details.isMainFrame && !details.isSameDocument) steam.closeChannel();
  });

  // window.open / target=_blank: never open a new app window, hand off to the system browser.
  wc.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  });

  // Block navigation away from the game; external links go to the system browser.
  const guardNavigation = (event, url) => {
    if (isAllowedUrl(url)) return;
    event.preventDefault();
    openExternal(url);
  };
  wc.on('will-navigate', guardNavigation);
  wc.on('will-redirect', guardNavigation);

  // The game needs no camera, microphone, geolocation, notifications, ...
  wc.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));

  if (IS_DEV) {
    void win.loadURL(DEV_URL);
  } else {
    void win.loadFile(INDEX_FILE);
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  startSteam();

  app.on('second-instance', (_event, argv) => {
    // Steam starts the game again with "+connect_lobby <id>" when an invite is accepted.
    steam.noteLaunchArgs(argv);
    if (!mainWindow || HIDDEN) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  // No <webview> tags, ever.
  app.on('web-contents-created', (_event, contents) => {
    contents.on('will-attach-webview', (event) => event.preventDefault());
  });

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    registerStoreIpc();
    registerWindowIpc();
    registerHostIpc();
    registerSteamIpc();
    createWindow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => {
    store.flushSync();
    try {
      session.defaultSession.flushStorageData();
    } catch {
      /* nothing to flush */
    }
  });
  app.on('will-quit', () => {
    store.flushSync();
    void stopHost();
    steam.dispose();
  });
}
