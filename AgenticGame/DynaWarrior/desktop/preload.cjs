'use strict';
// Preload script: the only bridge between the game page and the desktop process.
// Runs sandboxed with context isolation; the page gets plain functions, never ipcRenderer.
// Exposed as window.dwDesktop (typed in src/net/desktop.ts and src/net/steam.ts).
// Arguments are checked here for early, readable errors; the main process checks them again
// and is the one that counts.

const { contextBridge, ipcRenderer, webFrame } = require('electron');

function checkedPort(port) {
  if (port === undefined || port === null) return undefined;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new TypeError('port must be a whole number between 1024 and 65535');
  }
  return port;
}

function checkedString(value, what, maxLength) {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    throw new TypeError(`${what} must be a string of 1..${maxLength} characters`);
  }
  return value;
}

function checkedLobbyId(value) {
  if (typeof value !== 'string' || !/^[0-9]{1,20}$/.test(value)) throw new TypeError('lobbyId must be a decimal string');
  return value;
}

function checkedChannel(value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) throw new TypeError('channel must be a positive whole number');
  return value;
}

function checkedLobbyOptions(options) {
  if (typeof options !== 'object' || options === null) throw new TypeError('options must be an object');
  const out = { build: checkedString(options.build, 'build', 64) };
  if (options.type !== undefined) out.type = checkedString(options.type, 'type', 16);
  if (options.maxPlayers !== undefined) {
    if (!Number.isInteger(options.maxPlayers)) throw new TypeError('maxPlayers must be a whole number');
    out.maxPlayers = options.maxPlayers;
  }
  return out;
}

function checkedPresence(entries) {
  if (entries === null) return null;
  if (typeof entries !== 'object' || Array.isArray(entries)) throw new TypeError('entries must be an object or null');
  const out = {};
  for (const key of Object.keys(entries).slice(0, 32)) {
    const value = entries[key];
    if (value !== null && typeof value !== 'string') throw new TypeError('rich presence values must be strings or null');
    out[String(key)] = value;
  }
  return out;
}

// Settings and saves kept by the main process (desktop/store.cjs). Read once, synchronously:
// the page needs language and save before it draws anything. Typed in src/storage.ts.
const STORE_KEY_RE = /^dynawarrior(\.[a-z]{1,16}){1,3}$/;
const STORE_MAX_CHARS = 16 * 1024 * 1024;

function loadStore() {
  const out = {};
  try {
    const raw = ipcRenderer.sendSync('dw:store:load');
    if (typeof raw === 'object' && raw !== null) {
      for (const key of Object.keys(raw)) {
        if (STORE_KEY_RE.test(key) && typeof raw[key] === 'string') out[key] = raw[key];
      }
    }
  } catch (err) {
    console.error('[DynaWarrior] could not load stored settings:', err);
  }
  return out;
}

// The window is about to close: let the page store its latest state (src/main.ts listens for the
// DOM event), then tell the main process to go on. The store call is queued before the answer.
ipcRenderer.on('dw:before-close', () => {
  try {
    window.dispatchEvent(new Event('dw-before-close'));
  } finally {
    ipcRenderer.send('dw:before-close:done');
  }
});

// Steam events from the main process, fanned out to the page's listeners.
const steamListeners = new Set();
ipcRenderer.on('dw:steam:event', (_event, payload) => {
  if (typeof payload !== 'object' || payload === null) return;
  for (const listener of [...steamListeners]) {
    try {
      listener(payload);
    } catch (err) {
      console.error('[DynaWarrior] steam listener failed:', err);
    }
  }
});

// Fullscreen changes (F11, Alt+Enter, the settings dialog), fanned out to the page's listeners.
const fullscreenListeners = new Set();
ipcRenderer.on('dw:window:fullscreen', (_event, on) => {
  for (const listener of [...fullscreenListeners]) {
    try {
      listener(on === true);
    } catch (err) {
      console.error('[DynaWarrior] fullscreen listener failed:', err);
    }
  }
});

contextBridge.exposeInMainWorld('dwDesktop', {
  isDesktop: true,
  /** The game window: fullscreen, interface scale, quitting. Used by src/desktopWindow.ts. */
  win: {
    /** Resolves with { fullscreen }. */
    isFullscreen: () => ipcRenderer.invoke('dw:window:fullscreen:get'),
    /** Resolves with { ok, fullscreen }; refused (ok: false) in hidden test runs. */
    setFullscreen: async (on) => ipcRenderer.invoke('dw:window:fullscreen:set', on === true),
    /** Subscribes to fullscreen changes; returns the function that unsubscribes. */
    onFullscreen: (listener) => {
      if (typeof listener !== 'function') throw new TypeError('listener must be a function');
      fullscreenListeners.add(listener);
      return () => {
        fullscreenListeners.delete(listener);
      };
    },
    /** Page zoom (interface scale), 0.5..2. Returns the factor in effect. */
    setZoom: (factor) => {
      if (typeof factor !== 'number' || !Number.isFinite(factor)) throw new TypeError('factor must be a number');
      webFrame.setZoomFactor(Math.min(2, Math.max(0.5, factor)));
      return webFrame.getZoomFactor();
    },
    getZoom: () => webFrame.getZoomFactor(),
    /** Closes the window the regular way: the page gets its chance to store the running game. */
    quit: () => ipcRenderer.invoke('dw:app:quit'),
  },
  /** Durable copy of everything the game persists. The main process accepts only the keys it knows. */
  store: {
    /** Key -> value as stored when the page loaded. */
    initial: loadStore(),
    /** Stores a string; null removes the entry. Resolves with { ok }. */
    set: async (key, value) => {
      if (typeof key !== 'string' || !STORE_KEY_RE.test(key)) throw new TypeError('unknown storage key');
      if (value !== null && (typeof value !== 'string' || value.length > STORE_MAX_CHARS)) throw new TypeError('value must be a string or null');
      return ipcRenderer.invoke('dw:store:set', key, value);
    },
  },
  host: {
    /** Starts the multiplayer relay on this PC. Resolves with { ok, port, hostKey, addresses } or { ok: false, error, message }. */
    start: async (port) => ipcRenderer.invoke('dw:host:start', checkedPort(port)),
    /** Stops the relay; connected players are told that the host left. */
    stop: () => ipcRenderer.invoke('dw:host:stop'),
    /** { running, port, phase, players, connected, addresses } */
    status: () => ipcRenderer.invoke('dw:host:status'),
    /** IPv4 addresses of this PC in the local network, for telling friends where to connect. */
    addresses: () => ipcRenderer.invoke('dw:host:addresses'),
  },
  /** Steam. Every call works without Steam and then answers { ok: false, error: 'unavailable', ... }. See src/net/steam.ts. */
  steam: {
    status: () => ipcRenderer.invoke('dw:steam:status'),
    createLobby: async (options) => ipcRenderer.invoke('dw:steam:createLobby', checkedLobbyOptions(options)),
    joinLobby: async (lobbyId) => ipcRenderer.invoke('dw:steam:joinLobby', checkedLobbyId(lobbyId)),
    leave: () => ipcRenderer.invoke('dw:steam:leave'),
    lobby: () => ipcRenderer.invoke('dw:steam:lobby'),
    listLobbies: () => ipcRenderer.invoke('dw:steam:listLobbies'),
    invite: () => ipcRenderer.invoke('dw:steam:invite'),
    takePendingJoin: () => ipcRenderer.invoke('dw:steam:takeJoin'),
    connect: () => ipcRenderer.invoke('dw:steam:connect'),
    disconnect: async (channel) => ipcRenderer.invoke('dw:steam:disconnect', checkedChannel(channel)),
    /** One-way, ordered. Returns false when the arguments are unusable. */
    send: (channel, text) => {
      if (typeof channel !== 'number' || !Number.isInteger(channel) || typeof text !== 'string' || text.length === 0 || text.length > 262144) return false;
      ipcRenderer.send('dw:steam:send', channel, text);
      return true;
    },
    /** Subscribes to Steam events; returns the function that unsubscribes. */
    onEvent: (listener) => {
      if (typeof listener !== 'function') throw new TypeError('listener must be a function');
      steamListeners.add(listener);
      return () => {
        steamListeners.delete(listener);
      };
    },
    setRichPresence: async (entries) => ipcRenderer.invoke('dw:steam:presence', checkedPresence(entries)),
    unlockAchievement: async (name) => ipcRenderer.invoke('dw:steam:achievement:unlock', checkedString(name, 'name', 128)),
    hasAchievement: async (name) => ipcRenderer.invoke('dw:steam:achievement:has', checkedString(name, 'name', 128)),
    setStat: async (name, value) => ipcRenderer.invoke('dw:steam:stat:set', checkedString(name, 'name', 128), value),
    getStat: async (name) => ipcRenderer.invoke('dw:steam:stat:get', checkedString(name, 'name', 128)),
    cloud: {
      list: () => ipcRenderer.invoke('dw:steam:cloud:list'),
      read: async (name) => ipcRenderer.invoke('dw:steam:cloud:read', checkedString(name, 'name', 64)),
      write: async (name, content) => ipcRenderer.invoke('dw:steam:cloud:write', checkedString(name, 'name', 64), content),
      remove: async (name) => ipcRenderer.invoke('dw:steam:cloud:delete', checkedString(name, 'name', 64)),
    },
  },
});
