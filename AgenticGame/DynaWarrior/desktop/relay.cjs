'use strict';
// Relay and lobby server for DynaWarrior multiplayer.
//
// One player hosts it from inside the game (Electron main process, see main.cjs); it can
// also run standalone:  node desktop/relay.cjs --port 47800
//
// What it does: assigns up to four slots, checks protocol version and build id, keeps the
// lobby state, and forwards game messages between the players. It never interprets game
// payloads (setup blobs, commands, snapshots): they are parsed as JSON only to check the
// envelope and to stamp the sender, then forwarded. Nothing received is ever evaluated.
//
// Ordering guarantee the lockstep code relies on: messages are processed one at a time
// and forwarded to every recipient in that same order.
//
// Structure: the lobby/turn logic (createRelayCore) knows nothing about sockets. It talks to
// "links" - anything with send(text) / close(code, reason) / address. Listeners feed it:
//   - createWebSocketListener: the ws server (LAN / port forwarding / VPN),
//   - desktop/steam-link.cjs: Steam peer-to-peer sessions,
//   - a local in-process link for the hosting player (desktop/steam.cjs).
// All links of one core share the single processing order above. createRelay() is the
// classic combination "core + one WebSocket listener".
//
// Constants mirror src/net/protocol.ts (tests/net.test.ts compares them).

const crypto = require('node:crypto');
const os = require('node:os');
const { WebSocketServer } = require('ws');

const PROTOCOL_VERSION = 2;
const DEFAULT_PORT = 47800;
const MAX_PLAYERS = 4;
const SPEED_MIN = 0.25;
const SPEED_MAX = 16;

const LIMITS = Object.freeze({
  frameChars: 262144,
  smallFrameChars: 65536,
  nameLength: 24,
  chatLength: 400,
  setupChars: 16384,
  commandsPerTurn: 64,
  turnChars: 32768,
  controlsPerTurn: 8,
  snapshotChunkChars: 32768,
  snapshotChunks: 2048,
  jsonDepth: 24,
  jsonNodes: 20000,
  maxTurn: 0x7fffffff,
  maxSeed: 0x7fffffff,
});

/** Largest frame in bytes: a snapshot chunk may be up to three UTF-8 bytes per character. */
const MAX_FRAME_BYTES = LIMITS.frameChars * 3;
const HELLO_MAX_BYTES = 4096;
const MAX_PENDING = 8;

const DEFAULTS = Object.freeze({
  port: DEFAULT_PORT,
  host: '0.0.0.0',
  maxPlayers: MAX_PLAYERS,
  /** Build id every client must present; null = whatever the first accepted client has. */
  build: null,
  /** Secret that identifies the host player; null = the first player to join hosts. */
  hostKey: null,
  helloTimeoutMs: 5000,
  /** A connection that stays silent this long is closed (clients ping every 2 s). */
  idleTimeoutMs: 15000,
  /** How long a disconnected player's slot stays reserved during a game. */
  rejoinGraceMs: 10 * 60 * 1000,
  /** Token bucket per connection. */
  messagesPerSecond: 300,
  messageBurst: 600,
  bytesPerSecond: 6 * 1024 * 1024,
  byteBurst: 12 * 1024 * 1024,
  log: null,
});

// ------------------------------------------------------------------ validation

const BUILD_RE = /^[A-Za-z0-9_.+-]{1,64}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{8,64}$/;
const FACTION_RE = /^[A-Za-z0-9_-]{1,32}$/;
const HASH_RE = /^[0-9a-f]{8,64}$/;
const INVISIBLE_RE = /[\p{C}\u2028\u2029]/gu;
const MARKUP_RE = /[<>&"'`]/g;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SNAPSHOT_REASONS = new Set(['desync', 'reconnect', 'join', 'gap', 'manual']);

function isRecord(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isInt(v, min, max) {
  return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
}

function walkJson(v, depth, budget) {
  if (--budget.nodes < 0) return false;
  if (v === null) return true;
  const type = typeof v;
  if (type === 'boolean' || type === 'string') return true;
  if (type === 'number') return Number.isFinite(v);
  if (type !== 'object' || depth <= 0) return false;
  if (Array.isArray(v)) {
    for (const item of v) if (!walkJson(item, depth - 1, budget)) return false;
    return true;
  }
  for (const key of Object.keys(v)) {
    if (FORBIDDEN_KEYS.has(key)) return false;
    if (!walkJson(v[key], depth - 1, budget)) return false;
  }
  return true;
}

function isJson(v) {
  return walkJson(v, LIMITS.jsonDepth, { nodes: LIMITS.jsonNodes });
}

function isSetup(v) {
  return isRecord(v) && isJson(v) && JSON.stringify(v).length <= LIMITS.setupChars;
}

function clip(text, max) {
  const points = Array.from(text);
  return points.length <= max ? text : points.slice(0, max).join('');
}

function sanitizeName(raw) {
  if (typeof raw !== 'string' || raw.length > LIMITS.nameLength * 8) return null;
  const cleaned = raw.normalize('NFC').replace(INVISIBLE_RE, ' ').replace(MARKUP_RE, '').replace(/\s+/g, ' ').trim();
  const clipped = clip(cleaned, LIMITS.nameLength).trim();
  return clipped.length > 0 ? clipped : null;
}

function sanitizeText(raw, max) {
  if (typeof raw !== 'string' || raw.length > max * 8) return null;
  const cleaned = raw.normalize('NFC').replace(INVISIBLE_RE, ' ').replace(/\s+/g, ' ').trim();
  const clipped = clip(cleaned, max).trim();
  return clipped.length > 0 ? clipped : null;
}

function readControl(v) {
  if (!isRecord(v)) return null;
  const out = isInt(v.by, 0, MAX_PLAYERS - 1) ? { by: v.by } : {};
  if (v.k === 'pause' && typeof v.on === 'boolean') return { k: 'pause', on: v.on, ...out };
  if (v.k === 'speed' && typeof v.value === 'number' && Number.isFinite(v.value) && v.value >= SPEED_MIN && v.value <= SPEED_MAX) {
    return { k: 'speed', value: v.value, ...out };
  }
  return null;
}

function tokensEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function newToken() {
  return crypto.randomBytes(24).toString('base64url');
}

/** IPv4 addresses of this machine that other machines on the LAN can reach. */
function lanAddresses() {
  const out = [];
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const info of interfaces[name] ?? []) {
      const isV4 = info.family === 'IPv4' || info.family === 4;
      if (!isV4 || info.internal || info.address.startsWith('169.254.')) continue;
      out.push({ name, address: info.address });
    }
  }
  return out;
}

/** Browsers send an Origin header. Allow the game itself (file://, localhost dev server), nothing else. */
function originAllowed(origin) {
  if (origin === undefined || origin === 'null' || origin === 'file://') return true;
  try {
    const url = new URL(origin);
    if (url.protocol === 'file:') return true;
    return url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  } catch {
    return false;
  }
}

class TokenBucket {
  constructor(ratePerSecond, burst) {
    this.rate = ratePerSecond;
    this.burst = burst;
    this.tokens = burst;
    this.last = Date.now();
  }

  take(amount) {
    const now = Date.now();
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.last) / 1000) * this.rate);
    this.last = now;
    if (this.tokens < amount) return false;
    this.tokens -= amount;
    return true;
  }
}

// ------------------------------------------------------------------------ relay

/**
 * A link is one connection to a player, whatever carries it.
 * @typedef {{ address: string, send(text: string): void, close(code: number, reason: string, graceMs?: number): void }} RelayLink
 * What the core hands back for a link: the listener calls these.
 * @typedef {{ message(text: string): void, violation(detail: string): void, closed(failed?: boolean): void }} RelayLinkHandlers
 */

/**
 * Creates the transport-neutral relay: lobby, slots, forwarding. Listeners hand it links
 * through `connect(link)`. Nothing is accepted until `open()` is called.
 * Extra option `onChange`: called (synchronously, keep it cheap) whenever lobby state changes.
 * @param {Partial<typeof DEFAULTS> & { onChange?: (() => void) | null }} [userOptions]
 */
function createRelayCore(userOptions = {}) {
  const options = { ...DEFAULTS, ...userOptions };
  const maxPlayers = isInt(options.maxPlayers, 1, MAX_PLAYERS) ? options.maxPlayers : MAX_PLAYERS;
  const log = typeof options.log === 'function' ? options.log : () => {};
  const onChange = typeof options.onChange === 'function' ? options.onChange : null;

  let opened = false;
  let heartbeat = null;
  let build = typeof options.build === 'string' && BUILD_RE.test(options.build) ? options.build : null;
  const pinnedBuild = build !== null;
  const hostKey = typeof options.hostKey === 'string' && TOKEN_RE.test(options.hostKey) ? options.hostKey : null;

  /** Lobby and game bookkeeping. Slots are indexed by player id. */
  let phase = 'lobby';
  let hostId = -1;
  let setup = {};
  let startFrame = null;
  let turnSeen = -1;
  /** @type {(null | { id: number, name: string, faction: string | null, ready: boolean, setup: object, token: string, conn: any, rtt: number | null, lastTurn: number, leftAt: number, gone: boolean })[]} */
  let slots = new Array(maxPlayers).fill(null);
  const conns = new Set();

  function resetLobby() {
    phase = 'lobby';
    hostId = -1;
    setup = {};
    startFrame = null;
    turnSeen = -1;
    slots = new Array(maxPlayers).fill(null);
    if (!pinnedBuild) build = null;
    changed();
  }

  function changed() {
    if (!onChange) return;
    try {
      onChange();
    } catch (err) {
      log(`onChange failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function lobbyState() {
    return {
      phase,
      hostId,
      maxPlayers,
      slots: slots.map((s) =>
        s === null
          ? null
          : { id: s.id, name: s.name, faction: s.faction, ready: s.ready, connected: s.conn !== null, setup: s.setup, rtt: s.rtt },
      ),
      setup,
    };
  }

  function sendTo(conn, msg) {
    if (!conn || conn.closed) return;
    try {
      conn.link.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
    } catch {
      /* the close handler cleans up */
    }
  }

  function broadcast(msg, exceptId = -1) {
    const frame = typeof msg === 'string' ? msg : JSON.stringify(msg);
    for (const slot of slots) if (slot && slot.conn && slot.id !== exceptId) sendTo(slot.conn, frame);
  }

  function broadcastLobby() {
    broadcast({ t: 'lobby', state: lobbyState() });
    changed();
  }

  function sendError(conn, code, detail) {
    sendTo(conn, detail ? { t: 'error', code, detail } : { t: 'error', code });
  }

  /** Ends a connection with a reason the client can show. */
  function bye(conn, reason, code = 4000) {
    if (conn.closed) return;
    sendTo(conn, { t: 'bye', reason });
    closeConn(conn, code, reason);
  }

  function closeConn(conn, code, reason) {
    if (conn.closed) return;
    conn.closed = true;
    clearTimeout(conn.helloTimer);
    conns.delete(conn);
    try {
      conn.link.close(code, reason, 2000);
    } catch {
      /* already gone */
    }
    detach(conn, reason === 'kicked' || reason === 'left');
  }

  /** New host: the connected player with the most recent turn; ties go to the lowest id. */
  function pickHost() {
    let best = null;
    for (const slot of slots) {
      if (!slot || !slot.conn) continue;
      if (best === null || slot.lastTurn > best.lastTurn) best = slot;
    }
    const next = best ? best.id : -1;
    if (next === hostId) return false;
    hostId = next;
    return true;
  }

  /** Removes a connection from its slot and tells the others. */
  function detach(conn, gone) {
    const slot = conn.slot;
    conn.slot = null;
    if (!slot || slot.conn !== conn) return;
    slot.conn = null;
    slot.leftAt = Date.now();
    log(`player ${slot.id} (${slot.name}) ${gone ? 'left' : 'disconnected'}`);
    if (phase === 'lobby') {
      slots[slot.id] = null;
      if (slot.id === hostId) {
        // With a host key only its owner may host; otherwise the next player takes over.
        if (hostKey !== null) hostId = -1;
        else pickHost();
      }
      if (slots.every((s) => s === null)) resetLobby();
      broadcastLobby();
      return;
    }
    slot.gone = slot.gone || gone;
    broadcast({ t: 'peer', player: slot.id, connected: false, gone: slot.gone });
    if (slot.id === hostId && pickHost() && hostId >= 0) broadcast({ t: 'host', hostId });
    broadcastLobby();
    if (slots.every((s) => s === null || s.conn === null) && slots.every((s) => s === null || s.gone)) {
      log('all players left, back to an empty lobby');
      resetLobby();
    }
  }

  function reject(conn, reason, detail) {
    sendTo(conn, detail ? { t: 'reject', reason, detail } : { t: 'reject', reason });
    closeConn(conn, 4004, reason);
  }

  function handleHello(conn, msg) {
    const name = sanitizeName(msg.name) ?? 'Player';
    if (!isInt(msg.protocol, 0, 0xffff) || typeof msg.build !== 'string' || !BUILD_RE.test(msg.build)) {
      reject(conn, 'bad-hello');
      return;
    }
    if (msg.hostKey !== undefined && (typeof msg.hostKey !== 'string' || !TOKEN_RE.test(msg.hostKey))) {
      reject(conn, 'bad-hello');
      return;
    }
    if (msg.protocol !== PROTOCOL_VERSION) {
      reject(conn, 'protocol', `relay speaks protocol ${PROTOCOL_VERSION}`);
      return;
    }
    if (build !== null && msg.build !== build) {
      reject(conn, 'build', `relay expects build ${build}`);
      return;
    }
    const wantsHost = hostKey !== null && msg.hostKey !== undefined && tokensEqual(msg.hostKey, hostKey);

    let slot = null;
    const resume = msg.resume;
    if (phase === 'game') {
      if (!isRecord(resume) || !isInt(resume.playerId, 0, maxPlayers - 1) || typeof resume.token !== 'string') {
        reject(conn, 'in-progress');
        return;
      }
      const candidate = slots[resume.playerId];
      if (!candidate || candidate.gone || !tokensEqual(resume.token, candidate.token)) {
        reject(conn, 'bad-token');
        return;
      }
      if (candidate.conn === null && options.rejoinGraceMs > 0 && Date.now() - candidate.leftAt > options.rejoinGraceMs) {
        reject(conn, 'expired');
        return;
      }
      // A stale connection for the same slot (half-open TCP) makes way for the new one.
      if (candidate.conn) bye(candidate.conn, 'replaced', 4005);
      slot = candidate;
    } else {
      if (hostKey !== null && !wantsHost && hostId < 0) {
        reject(conn, 'no-host');
        return;
      }
      const free = slots.findIndex((s) => s === null);
      if (free < 0) {
        reject(conn, 'full');
        return;
      }
      slot = { id: free, name, faction: null, ready: false, setup: {}, token: newToken(), conn: null, rtt: null, lastTurn: -1, leftAt: 0, gone: false };
      slots[free] = slot;
      if (build === null) build = msg.build;
      if (wantsHost || (hostKey === null && hostId < 0)) hostId = free;
    }

    clearTimeout(conn.helloTimer);
    slot.conn = conn;
    conn.slot = slot;
    log(`player ${slot.id} (${slot.name}) ${phase === 'game' ? 'rejoined' : 'joined'}`);

    let hostChanged = false;
    if (phase === 'game' && (hostId < 0 || !slots[hostId] || !slots[hostId].conn)) hostChanged = pickHost();
    sendTo(conn, { t: 'welcome', playerId: slot.id, hostId, token: slot.token, phase, turn: turnSeen, lobby: lobbyState() });
    if (phase === 'game') {
      if (startFrame !== null) sendTo(conn, startFrame);
      broadcast({ t: 'peer', player: slot.id, connected: true, gone: false }, slot.id);
      if (hostChanged) broadcast({ t: 'host', hostId }, slot.id);
    }
    broadcastLobby();
  }

  function handleLobbyPlayer(conn, slot, msg) {
    if (phase !== 'lobby') return sendError(conn, 'not-in-lobby');
    if (msg.name !== undefined) {
      const name = sanitizeName(msg.name);
      if (name === null) return sendError(conn, 'bad-message', 'name');
      slot.name = name;
    }
    if (msg.faction !== undefined) {
      if (msg.faction !== null && !(typeof msg.faction === 'string' && FACTION_RE.test(msg.faction))) return sendError(conn, 'bad-message', 'faction');
      if (msg.faction !== null && slots.some((s) => s && s !== slot && s.faction === msg.faction)) return sendError(conn, 'faction-taken');
      slot.faction = msg.faction;
    }
    if (msg.setup !== undefined) {
      if (!isSetup(msg.setup)) return sendError(conn, 'bad-message', 'setup');
      slot.setup = msg.setup;
    }
    if (msg.ready !== undefined) {
      if (typeof msg.ready !== 'boolean') return sendError(conn, 'bad-message', 'ready');
      slot.ready = msg.ready;
    }
    broadcastLobby();
    return undefined;
  }

  function handleStart(conn, slot, msg) {
    if (phase !== 'lobby') return sendError(conn, 'not-in-lobby');
    if (slot.id !== hostId) return sendError(conn, 'not-host');
    if (!isSetup(msg.setup) || !isInt(msg.seed, 0, LIMITS.maxSeed)) return sendError(conn, 'bad-message', 'start');
    const present = slots.filter((s) => s !== null);
    // Every player needs a faction: the game assigns corporations from it, a seat without one has none.
    if (present.some((s) => s.faction === null)) return sendError(conn, 'no-faction');
    if (present.some((s) => s.id !== hostId && !s.ready)) return sendError(conn, 'not-ready');
    phase = 'game';
    setup = msg.setup;
    turnSeen = -1;
    startFrame = JSON.stringify({
      t: 'start',
      from: slot.id,
      hostId,
      setup,
      seed: msg.seed,
      players: present.map((s) => ({ id: s.id, name: s.name, faction: s.faction, setup: s.setup })),
    });
    log(`game started with ${present.length} player(s)`);
    broadcast(startFrame);
    broadcastLobby();
    return undefined;
  }

  /**
   * Host only, during a game: back to the lobby. Everyone who is connected keeps slot, name,
   * faction, setup and token; seats of players who are gone or disconnected are freed. Nobody
   * is ready any more. Clients learn it from the `reopen` frame, then get the lobby state.
   */
  function handleReopen(conn, slot) {
    if (phase !== 'game') return sendError(conn, 'not-in-game');
    if (slot.id !== hostId) return sendError(conn, 'not-host');
    phase = 'lobby';
    startFrame = null;
    turnSeen = -1;
    for (const s of slots) {
      if (!s) continue;
      if (!s.conn) {
        slots[s.id] = null;
        continue;
      }
      s.ready = false;
      s.gone = false;
      s.lastTurn = -1;
    }
    log(`back to the lobby with ${slots.filter((s) => s !== null).length} player(s)`);
    broadcast({ t: 'reopen', from: slot.id });
    broadcastLobby();
    return undefined;
  }

  /** Forwards a game message after checking its envelope. Payloads stay opaque. */
  function relayGame(conn, slot, msg, rawLength) {
    if (phase !== 'game') return sendError(conn, 'not-in-game');
    const from = slot.id;
    const isHost = from === hostId;
    switch (msg.t) {
      case 'turn': {
        if (!isInt(msg.turn, 0, LIMITS.maxTurn) || !Array.isArray(msg.cmds) || msg.cmds.length > LIMITS.commandsPerTurn) return 'bad-turn';
        if (rawLength > LIMITS.turnChars + 4096 || !isJson(msg.cmds)) return 'bad-turn';
        const out = { t: 'turn', from, turn: msg.turn, cmds: msg.cmds };
        // Control commands (pause, speed) only count from the host.
        if (isHost && Array.isArray(msg.ctl) && msg.ctl.length > 0) {
          if (msg.ctl.length > LIMITS.controlsPerTurn) return 'bad-turn';
          const ctl = [];
          for (const item of msg.ctl) {
            const parsed = readControl(item);
            if (!parsed) return 'bad-turn';
            ctl.push(parsed);
          }
          out.ctl = ctl;
        }
        if (msg.turn > turnSeen) turnSeen = msg.turn;
        if (msg.turn > slot.lastTurn) slot.lastTurn = msg.turn;
        broadcast(out, from);
        return undefined;
      }
      case 'hash':
        if (!isInt(msg.turn, 0, LIMITS.maxTurn) || typeof msg.hash !== 'string' || !HASH_RE.test(msg.hash)) return 'bad-hash';
        broadcast({ t: 'hash', from, turn: msg.turn, hash: msg.hash }, from);
        return undefined;
      case 'desync':
        if (!isHost) return sendError(conn, 'not-host');
        if (!isInt(msg.player, 0, MAX_PLAYERS - 1) || !isInt(msg.turn, 0, LIMITS.maxTurn) || !isInt(msg.lastGood, -1, LIMITS.maxTurn)) return 'bad-desync';
        broadcast({ t: 'desync', from, player: msg.player, turn: msg.turn, lastGood: msg.lastGood }, from);
        return undefined;
      case 'roster':
        if (!isHost) return sendError(conn, 'not-host');
        if ((msg.op !== 'drop' && msg.op !== 'join') || !isInt(msg.player, 0, MAX_PLAYERS - 1)) return 'bad-roster';
        if (!isInt(msg.turn, 0, LIMITS.maxTurn) || !isInt(msg.seq, 1, 0x7fffffff)) return 'bad-roster';
        broadcast({ t: 'roster', from, op: msg.op, player: msg.player, turn: msg.turn, seq: msg.seq }, from);
        return undefined;
      case 'snapReq': {
        if (!SNAPSHOT_REASONS.has(msg.reason) || !isInt(msg.turn, 0, LIMITS.maxTurn)) return 'bad-snapReq';
        const host = hostId >= 0 ? slots[hostId] : null;
        if (host && host.conn && !isHost) sendTo(host.conn, { t: 'snapReq', from, reason: msg.reason, turn: msg.turn });
        return undefined;
      }
      case 'ctlReq': {
        const ctl = readControl(msg.ctl);
        if (!ctl) return 'bad-ctlReq';
        const host = hostId >= 0 ? slots[hostId] : null;
        if (host && host.conn && !isHost) sendTo(host.conn, { t: 'ctlReq', from, ctl });
        return undefined;
      }
      case 'snap': {
        if (!isHost) return sendError(conn, 'not-host');
        if (!isInt(msg.to, 0, MAX_PLAYERS - 1) || !isInt(msg.id, 0, 0x7fffffff)) return 'bad-snap';
        if (!isInt(msg.total, 1, LIMITS.snapshotChunks) || !isInt(msg.seq, 0, msg.total - 1)) return 'bad-snap';
        if (typeof msg.data !== 'string' || msg.data.length === 0 || msg.data.length > LIMITS.snapshotChunkChars) return 'bad-snap';
        const target = slots[msg.to];
        if (target && target.conn && target.id !== from) {
          sendTo(target.conn, { t: 'snap', from, to: msg.to, id: msg.id, seq: msg.seq, total: msg.total, data: msg.data });
        }
        return undefined;
      }
      default:
        return 'unknown-type';
    }
  }

  function handleMessage(conn, raw) {
    if (conn.closed) return;
    conn.lastSeen = Date.now();
    if (!conn.messages.take(1) || !conn.bytes.take(raw.length)) {
      log(`rate limit exceeded by ${conn.slot ? `player ${conn.slot.id}` : conn.address}`);
      bye(conn, 'rate', 4008);
      return;
    }
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      msg = null;
    }
    if (!isRecord(msg) || typeof msg.t !== 'string' || (msg.t !== 'snap' && raw.length > LIMITS.smallFrameChars)) {
      protocolError(conn, 'bad-frame');
      return;
    }

    const slot = conn.slot;
    if (!slot) {
      if (msg.t !== 'hello' || raw.length > HELLO_MAX_BYTES) reject(conn, 'bad-hello');
      else handleHello(conn, msg);
      return;
    }

    let problem;
    switch (msg.t) {
      case 'ping': {
        if (!isInt(msg.n, 0, 0x7fffffff)) {
          problem = 'bad-ping';
          break;
        }
        if (isInt(msg.rtt, 0, 600000)) slot.rtt = msg.rtt;
        sendTo(conn, { t: 'pong', n: msg.n, rtts: slots.map((s) => (s ? s.rtt : null)) });
        break;
      }
      case 'chat': {
        const text = sanitizeText(msg.text, LIMITS.chatLength);
        if (text === null) problem = 'bad-chat';
        else broadcast({ t: 'chat', from: slot.id, text });
        break;
      }
      case 'lobbyPlayer':
        handleLobbyPlayer(conn, slot, msg);
        break;
      case 'lobbySetup':
        if (phase !== 'lobby') sendError(conn, 'not-in-lobby');
        else if (slot.id !== hostId) sendError(conn, 'not-host');
        else if (!isSetup(msg.setup)) sendError(conn, 'bad-message', 'setup');
        else {
          setup = msg.setup;
          // New settings: everyone confirms again.
          for (const s of slots) if (s && s.id !== hostId) s.ready = false;
          broadcastLobby();
        }
        break;
      case 'start':
        handleStart(conn, slot, msg);
        break;
      case 'kick': {
        const target = isInt(msg.player, 0, maxPlayers - 1) ? slots[msg.player] : null;
        if (slot.id !== hostId) sendError(conn, 'not-host');
        else if (!target || target === slot) sendError(conn, 'bad-message', 'kick');
        else if (target.conn) bye(target.conn, 'kicked', 4003);
        else if (phase === 'game' && !target.gone) {
          // Already disconnected: just make sure the slot cannot be resumed.
          target.gone = true;
          broadcast({ t: 'peer', player: target.id, connected: false, gone: true });
        }
        break;
      }
      case 'reopen':
        handleReopen(conn, slot);
        break;
      case 'leave':
        closeConn(conn, 1000, 'left');
        break;
      case 'hello':
        problem = 'duplicate-hello';
        break;
      default:
        problem = relayGame(conn, slot, msg, raw.length);
        break;
    }
    if (typeof problem === 'string') protocolError(conn, problem);
  }

  /** A stream with a broken message cannot be trusted any further: close it. */
  function protocolError(conn, detail) {
    log(`protocol error (${detail}) from ${conn.slot ? `player ${conn.slot.id}` : conn.address}`);
    bye(conn, 'protocol', 4001);
  }

  function pendingCount() {
    let pending = 0;
    for (const c of conns) if (c.slot === null) pending++;
    return pending;
  }

  /**
   * Takes over a new link. Returns the handlers the listener must call, or null when the
   * link was refused (it has been closed already).
   * @param {RelayLink} link
   * @returns {RelayLinkHandlers | null}
   */
  function connect(link) {
    if (!opened || pendingCount() >= MAX_PENDING) {
      try {
        link.close(1013, 'busy', 0);
      } catch {
        /* gone */
      }
      return null;
    }
    const conn = {
      link,
      address: typeof link.address === 'string' ? link.address : '?',
      slot: null,
      closed: false,
      lastSeen: Date.now(),
      messages: new TokenBucket(options.messagesPerSecond, options.messageBurst),
      bytes: new TokenBucket(options.bytesPerSecond, options.byteBurst),
      helloTimer: null,
    };
    conns.add(conn);
    conn.helloTimer = setTimeout(() => {
      if (!conn.slot) closeConn(conn, 4000, 'timeout');
    }, options.helloTimeoutMs);
    return {
      message(text) {
        try {
          handleMessage(conn, text);
        } catch (err) {
          // A bug here must never take down the host's game: drop this one connection.
          log(`internal error: ${err instanceof Error ? err.stack : String(err)}`);
          closeConn(conn, 1011, 'error');
        }
      },
      violation(detail) {
        if (!conn.closed) protocolError(conn, detail);
      },
      closed(failed) {
        if (failed) closeConn(conn, 1011, 'error');
        else closeConn(conn, 1000, 'closed');
      },
    };
  }

  function checkHeartbeats() {
    const now = Date.now();
    for (const conn of [...conns]) {
      if (conn.slot && now - conn.lastSeen > options.idleTimeoutMs) {
        log(`player ${conn.slot.id} timed out`);
        bye(conn, 'timeout', 4000);
      }
    }
    // A game nobody can return to any more makes room for a new lobby.
    if (phase === 'game' && options.rejoinGraceMs > 0 && slots.every((s) => s === null || s.conn === null)) {
      if (slots.every((s) => s === null || s.gone || now - s.leftAt > options.rejoinGraceMs)) {
        log('game abandoned, back to an empty lobby');
        resetLobby();
      }
    }
  }

  /** Starts accepting links (and the idle check). */
  function open() {
    if (opened) return;
    opened = true;
    heartbeat = setInterval(checkHeartbeats, 1000);
    if (typeof heartbeat.unref === 'function') heartbeat.unref();
  }

  /** Tells everyone the host is gone, closes all links and forgets the lobby. */
  function shutdown(reason = 'host-left') {
    if (!opened) return;
    opened = false;
    clearInterval(heartbeat);
    heartbeat = null;
    for (const conn of [...conns]) {
      if (conn.closed) continue;
      sendTo(conn, { t: 'bye', reason });
      conn.closed = true;
      clearTimeout(conn.helloTimer);
      conn.slot = null;
      try {
        conn.link.close(1001, reason, 1000);
      } catch {
        /* gone */
      }
    }
    conns.clear();
    resetLobby();
  }

  function status() {
    const present = slots.filter((s) => s !== null);
    return {
      running: opened,
      phase: opened ? phase : null,
      players: present.length,
      connected: present.filter((s) => s.conn !== null).length,
      maxPlayers,
      hostId,
      turn: turnSeen,
      build,
    };
  }

  return { connect, open, shutdown, status, pendingCount, hostKey, maxPlayers, log };
}

// ------------------------------------------------------------ WebSocket listener

/**
 * Serves a relay core over WebSockets. Several listeners may feed the same core.
 * @param {ReturnType<typeof createRelayCore>} core
 * @param {{ port?: number, host?: string }} [listenOptions]
 */
function createWebSocketListener(core, listenOptions = {}) {
  const port = listenOptions.port ?? DEFAULTS.port;
  const host = listenOptions.host ?? DEFAULTS.host;
  const log = core.log;
  /** @type {import('ws').WebSocketServer | null} */
  let server = null;
  let listeningPort = null;
  const sockets = new Set();

  function onConnection(ws, request) {
    if (!originAllowed(request.headers.origin)) {
      try {
        ws.send(JSON.stringify({ t: 'reject', reason: 'origin' }));
        ws.close(4004, 'origin');
      } catch {
        /* gone */
      }
      return;
    }
    if (core.pendingCount() >= MAX_PENDING) {
      ws.close(1013, 'busy');
      return;
    }
    const link = {
      address: request.socket.remoteAddress ?? '?',
      send(text) {
        ws.send(text);
      },
      close(code, reason, graceMs = 2000) {
        try {
          ws.close(code, reason);
        } catch {
          /* already gone */
        }
        // Do not wait for a peer that never answers the close handshake.
        const kill = setTimeout(() => {
          try {
            ws.terminate();
          } catch {
            /* already gone */
          }
        }, graceMs);
        if (typeof kill.unref === 'function') kill.unref();
      },
    };
    const handlers = core.connect(link);
    if (!handlers) return;
    sockets.add(ws);
    ws.on('message', (data, isBinary) => {
      if (isBinary) handlers.violation('binary');
      else handlers.message(data.toString('utf8'));
    });
    ws.on('close', () => {
      sockets.delete(ws);
      handlers.closed(false);
    });
    ws.on('error', () => handlers.closed(true));
  }

  /**
   * Starts listening. Resolves with the actual port (useful with port 0).
   * Rejects with an Error whose `code` is 'EADDRINUSE' when the port is taken.
   * @returns {Promise<{ port: number }>}
   */
  function start() {
    if (server) return Promise.resolve({ port: listeningPort });
    return new Promise((resolve, reject_) => {
      const wss = new WebSocketServer({
        port,
        host,
        maxPayload: MAX_FRAME_BYTES,
        perMessageDeflate: false,
        clientTracking: false,
      });
      let settled = false;
      wss.once('listening', () => {
        settled = true;
        server = wss;
        const address = wss.address();
        listeningPort = typeof address === 'object' && address ? address.port : port;
        log(`relay listening on ${host}:${listeningPort}`);
        resolve({ port: listeningPort });
      });
      wss.on('error', (err) => {
        if (settled) {
          log(`server error: ${err.message}`);
          return;
        }
        settled = true;
        try {
          wss.close();
        } catch {
          /* never opened */
        }
        if (err && err.code === 'EADDRINUSE') {
          const friendly = new Error(`Port ${port} is already in use. Close the other program or choose another port.`);
          friendly.code = 'EADDRINUSE';
          reject_(friendly);
        } else {
          reject_(err);
        }
      });
      wss.on('connection', onConnection);
    });
  }

  /**
   * Stops listening. Sockets the core has not closed already (core.shutdown() does that,
   * with a goodbye) are closed here.
   */
  function stop(reason = 'host-left') {
    const wss = server;
    if (!wss) return Promise.resolve();
    server = null;
    listeningPort = null;
    for (const ws of sockets) {
      try {
        ws.close(1001, reason);
      } catch {
        /* gone */
      }
      const kill = setTimeout(() => {
        try {
          ws.terminate();
        } catch {
          /* gone */
        }
      }, 1000);
      if (typeof kill.unref === 'function') kill.unref();
    }
    sockets.clear();
    return new Promise((resolve) => {
      wss.close(() => resolve());
    });
  }

  return {
    start,
    stop,
    get running() {
      return server !== null;
    },
    get port() {
      return listeningPort;
    },
  };
}

// ---------------------------------------------------------- classic combination

/**
 * Creates a relay served over WebSockets. Nothing listens until `start()` is called.
 * @param {Partial<typeof DEFAULTS>} [userOptions]
 */
function createRelay(userOptions = {}) {
  const options = { ...DEFAULTS, ...userOptions };
  const core = createRelayCore(options);
  const listener = createWebSocketListener(core, { port: options.port, host: options.host });

  async function start() {
    const result = await listener.start();
    core.open();
    return result;
  }

  /** Tells everyone the host is gone, closes all connections and stops listening. */
  async function stop(reason = 'host-left') {
    if (!listener.running) return;
    core.shutdown(reason);
    await listener.stop(reason);
    core.log('relay stopped');
  }

  function status() {
    const s = core.status();
    const running = listener.running;
    return {
      running,
      port: listener.port,
      phase: running ? s.phase : null,
      players: s.players,
      connected: s.connected,
      hostId: s.hostId,
      turn: s.turn,
      build: s.build,
    };
  }

  return { start, stop, status, hostKey: core.hostKey, core };
}

module.exports = {
  createRelay,
  createRelayCore,
  createWebSocketListener,
  lanAddresses,
  newToken,
  PROTOCOL_VERSION,
  DEFAULT_PORT,
  MAX_PLAYERS,
  SPEED_MIN,
  SPEED_MAX,
  LIMITS,
  MAX_FRAME_BYTES,
  BUILD_RE,
};

// ------------------------------------------------------------------- standalone

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    const key = eq > 0 ? arg.slice(2, eq) : arg.slice(2);
    const next = argv[i + 1];
    if (eq > 0) out[key] = arg.slice(eq + 1);
    else if (next !== undefined && !next.startsWith('--')) out[key] = argv[++i];
    else out[key] = true;
  }
  return out;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      [
        'DynaWarrior relay',
        '  --port <n>         port to listen on (default 47800)',
        '  --host <address>   interface to bind (default 0.0.0.0 = all)',
        '  --build <id>       only accept this game build (default: build of the first player)',
        '  --host-key <key>   only the player presenting this key hosts (default: first player)',
        '  --max-players <n>  1..4 (default 4)',
        '  --quiet            no log output',
      ].join('\n'),
    );
    return;
  }
  const port = args.port === undefined ? DEFAULT_PORT : Number(args.port);
  if (!isInt(port, 0, 65535)) {
    console.error(`Invalid port: ${args.port}`);
    process.exitCode = 2;
    return;
  }
  const relay = createRelay({
    port,
    host: typeof args.host === 'string' ? args.host : DEFAULTS.host,
    build: typeof args.build === 'string' ? args.build : null,
    hostKey: typeof args['host-key'] === 'string' ? args['host-key'] : null,
    maxPlayers: args['max-players'] === undefined ? MAX_PLAYERS : Number(args['max-players']),
    log: args.quiet ? null : (line) => console.log(`[relay] ${line}`),
  });
  relay.start().then(
    ({ port: actual }) => {
      const addresses = lanAddresses().map((a) => `${a.address}:${actual}`);
      console.log(`[relay] ready. Players on this network connect to: ${addresses.length > 0 ? addresses.join(', ') : `127.0.0.1:${actual}`}`);
    },
    (err) => {
      console.error(`[relay] could not start: ${err.message}`);
      process.exitCode = 1;
    },
  );
  const shutdown = () => {
    void relay.stop('shutdown').then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (require.main === module) main();
