/**
 * Drahtprotokoll des Mehrspielermodus: JSON-Textrahmen, versioniert.
 *
 * Grundsätze:
 * - Dem Draht wird nie getraut. Jede eingehende Nachricht läuft durch
 *   `decodeClientMessage` (Sicht des Relays) bzw. `decodeServerMessage` (Sicht eines
 *   Clients). Heraus kommt ein neu aufgebautes Objekt, das nur bekannte Felder enthält.
 * - Spielinhalte (Setup, Kommandos) sind für das Protokoll undurchsichtiges JSON. Geprüft
 *   werden nur Form, Tiefe und Größe; die Bedeutung prüft die Spielschicht.
 * - `desktop/relay.cjs` spiegelt die Konstanten dieses Moduls (ein Test vergleicht sie).
 */

export const PROTOCOL_VERSION = 2;
export const DEFAULT_PORT = 47800;
export const MAX_PLAYERS = 4;
export const SPEED_MIN = 0.25;
export const SPEED_MAX = 16;

export const LIMITS = {
  /** Größter Rahmen überhaupt (Zeichen; das Relay prüft zusätzlich Bytes). */
  frameChars: 262144,
  /** Größter Rahmen für alles außer Snapshot-Stücken. */
  smallFrameChars: 65536,
  nameLength: 24,
  buildLength: 64,
  chatLength: 400,
  factionLength: 32,
  detailLength: 200,
  /** Größe eines Setup-Blobs als JSON-Text. */
  setupChars: 16384,
  commandsPerTurn: 64,
  /** Größe aller Kommandos eines Zugs als JSON-Text. */
  turnChars: 32768,
  controlsPerTurn: 8,
  hashLength: 64,
  tokenLength: 64,
  /** Zeichen je Snapshot-Stück. */
  snapshotChunkChars: 32768,
  /** Höchstzahl der Stücke eines Snapshots (ergibt rund 64 Mio. Zeichen). */
  snapshotChunks: 2048,
  jsonDepth: 24,
  jsonNodes: 20000,
  maxTurn: 0x7fffffff,
  maxSeed: 0x7fffffff,
} as const;

// ------------------------------------------------------------------------- JSON

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Prüft, ob ein Wert reines JSON ist und Tiefe/Umfang im Rahmen bleiben.
 * Schlüssel, die Prototypen verbiegen könnten, werden abgelehnt.
 */
export function isJson(value: unknown, maxDepth: number = LIMITS.jsonDepth, maxNodes: number = LIMITS.jsonNodes): value is Json {
  const budget = { nodes: maxNodes };
  return walkJson(value, maxDepth, budget);
}

function walkJson(value: unknown, depth: number, budget: { nodes: number }): boolean {
  if (--budget.nodes < 0) return false;
  if (value === null) return true;
  switch (typeof value) {
    case 'boolean':
    case 'string':
      return true;
    case 'number':
      return Number.isFinite(value);
    case 'object':
      break;
    default:
      return false;
  }
  if (depth <= 0) return false;
  if (Array.isArray(value)) {
    for (const item of value) if (!walkJson(item, depth - 1, budget)) return false;
    return true;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const key of Object.keys(value as object)) {
    if (FORBIDDEN_KEYS.has(key)) return false;
    if (!walkJson((value as Record<string, unknown>)[key], depth - 1, budget)) return false;
  }
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isInt(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function isPlayerId(value: unknown): value is number {
  return isInt(value, 0, MAX_PLAYERS - 1);
}

function isTurn(value: unknown): value is number {
  return isInt(value, 0, LIMITS.maxTurn);
}

function isJsonObject(value: unknown, maxChars: number): value is JsonObject {
  if (!isRecord(value) || !isJson(value)) return false;
  return JSON.stringify(value).length <= maxChars;
}

// ------------------------------------------------------------------ Zeichenketten

const BUILD_RE = /^[A-Za-z0-9_.+-]{1,64}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{8,64}$/;
const FACTION_RE = /^[A-Za-z0-9_-]{1,32}$/;
const HASH_RE = /^[0-9a-f]{8,64}$/;
const CODE_RE = /^[a-z0-9-]{1,40}$/;

/** Steuerzeichen, Formatzeichen (z. B. Richtungsumkehr), Surrogatreste, private Bereiche. */
const INVISIBLE_RE = /[\p{C}\u2028\u2029]/gu;
/** Zeichen, die in nachlässig gebautem HTML Schaden anrichten könnten. */
const MARKUP_RE = /[<>&"'`]/g;

function clip(text: string, maxLength: number): string {
  const points = Array.from(text);
  return points.length <= maxLength ? text : points.slice(0, maxLength).join('');
}

/**
 * Bereinigt einen Spielernamen: keine unsichtbaren Zeichen, kein Markup, begrenzte Länge.
 * Liefert `null`, wenn nichts Brauchbares übrig bleibt.
 */
export function sanitizeName(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > LIMITS.nameLength * 8) return null;
  const cleaned = raw.normalize('NFC').replace(INVISIBLE_RE, ' ').replace(MARKUP_RE, '').replace(/\s+/g, ' ').trim();
  const clipped = clip(cleaned, LIMITS.nameLength).trim();
  return clipped.length > 0 ? clipped : null;
}

/**
 * Bereinigt freien Text (Chat). Markup bleibt als Text erhalten – die Oberfläche MUSS
 * solche Texte über `textContent` oder `escapeHtml` ausgeben.
 */
export function sanitizeText(raw: unknown, maxLength: number = LIMITS.chatLength): string | null {
  if (typeof raw !== 'string' || raw.length > maxLength * 8) return null;
  const cleaned = raw.normalize('NFC').replace(INVISIBLE_RE, ' ').replace(/\s+/g, ' ').trim();
  const clipped = clip(cleaned, maxLength).trim();
  return clipped.length > 0 ? clipped : null;
}

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"'`]/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

export function isBuildId(value: unknown): value is string {
  return typeof value === 'string' && BUILD_RE.test(value);
}

function isToken(value: unknown): value is string {
  return typeof value === 'string' && TOKEN_RE.test(value);
}

function optionalDetail(value: unknown): string | undefined {
  return sanitizeText(value, LIMITS.detailLength) ?? undefined;
}

// ---------------------------------------------------------------------- Bausteine

/** Lockstep-Steuerbefehl. Gilt nur, wenn er im Zug des Hosts steht. */
export type ControlCmd = { k: 'pause'; on: boolean; by?: number } | { k: 'speed'; value: number; by?: number };

export interface LobbySlot {
  id: number;
  name: string;
  /** Vom Spiel vergebene Kennung der gewählten Fraktion, je Lobby höchstens einmal. */
  faction: string | null;
  ready: boolean;
  connected: boolean;
  /** Undurchsichtige Einstellungen dieses Spielers (z. B. Doktrin). */
  setup: JsonObject;
  /** Zuletzt gemeldete Laufzeit zum Relay in ms. */
  rtt: number | null;
}

export type LobbyPhase = 'lobby' | 'game';

export interface LobbyState {
  phase: LobbyPhase;
  /** -1, solange kein Host anwesend ist. */
  hostId: number;
  maxPlayers: number;
  slots: (LobbySlot | null)[];
  /** Undurchsichtige Spieleinstellungen, die nur der Host ändert. */
  setup: JsonObject;
}

export interface StartPlayer {
  id: number;
  name: string;
  faction: string | null;
  setup: JsonObject;
}

export type RejectReason =
  | 'protocol'
  | 'build'
  | 'full'
  | 'in-progress'
  | 'bad-hello'
  | 'bad-token'
  | 'expired'
  | 'no-host'
  | 'origin';

export type ByeReason = 'host-left' | 'shutdown' | 'kicked' | 'timeout' | 'rate' | 'protocol' | 'replaced';

export type SnapshotReason = 'desync' | 'reconnect' | 'join' | 'gap' | 'manual';
export type RosterOp = 'drop' | 'join';

const REJECT_REASONS: readonly RejectReason[] = [
  'protocol', 'build', 'full', 'in-progress', 'bad-hello', 'bad-token', 'expired', 'no-host', 'origin',
];
const BYE_REASONS: readonly ByeReason[] = ['host-left', 'shutdown', 'kicked', 'timeout', 'rate', 'protocol', 'replaced'];
const SNAPSHOT_REASONS: readonly SnapshotReason[] = ['desync', 'reconnect', 'join', 'gap', 'manual'];

// ------------------------------------------------------------- Client → Relay

export interface HelloMsg {
  t: 'hello';
  protocol: number;
  build: string;
  name: string;
  /** Weist den Absender als Host aus (vom Desktop-Host beim Start erzeugt). */
  hostKey?: string;
  /** Wiedereinstieg in einen laufenden Platz. */
  resume?: { playerId: number; token: string };
}
export interface LobbyPlayerMsg {
  t: 'lobbyPlayer';
  name?: string;
  faction?: string | null;
  ready?: boolean;
  setup?: JsonObject;
}
export interface LobbySetupMsg { t: 'lobbySetup'; setup: JsonObject }
export interface ChatMsg { t: 'chat'; text: string }
export interface StartMsg { t: 'start'; setup: JsonObject; seed: number }
export interface TurnMsg { t: 'turn'; turn: number; cmds: Json[]; ctl?: ControlCmd[] }
export interface HashMsg { t: 'hash'; turn: number; hash: string }
export interface DesyncMsg { t: 'desync'; player: number; turn: number; lastGood: number }
export interface SnapReqMsg { t: 'snapReq'; reason: SnapshotReason; turn: number }
export interface SnapMsg { t: 'snap'; to: number; id: number; seq: number; total: number; data: string }
export interface CtlReqMsg { t: 'ctlReq'; ctl: ControlCmd }
export interface RosterMsg { t: 'roster'; op: RosterOp; player: number; turn: number; seq: number }
export interface PingMsg { t: 'ping'; n: number; rtt?: number }
export interface LeaveMsg { t: 'leave' }
export interface KickMsg { t: 'kick'; player: number }
/** Nur Host, nur während der Partie: zurück in die Lobby, alle verbundenen Spieler behalten ihre Plätze. */
export interface ReopenMsg { t: 'reopen' }

export type ClientMessage =
  | HelloMsg
  | LobbyPlayerMsg
  | LobbySetupMsg
  | ChatMsg
  | StartMsg
  | TurnMsg
  | HashMsg
  | DesyncMsg
  | SnapReqMsg
  | SnapMsg
  | CtlReqMsg
  | RosterMsg
  | PingMsg
  | LeaveMsg
  | KickMsg
  | ReopenMsg;

// ------------------------------------------------------------- Relay → Client

/** Vom Relay weitergereichte Nachricht; `from` setzt das Relay, nie der Absender. */
export type Relayed<T> = T & { from: number };

export interface WelcomeMsg {
  t: 'welcome';
  playerId: number;
  hostId: number;
  /** Geheimnis für den Wiedereinstieg in diesen Platz. */
  token: string;
  phase: LobbyPhase;
  /** Höchste Zugnummer, die das Relay gesehen hat (-1 vor Spielbeginn). */
  turn: number;
  lobby: LobbyState;
}
export interface RejectMsg { t: 'reject'; reason: RejectReason; detail?: string }
export interface LobbyMsg { t: 'lobby'; state: LobbyState }
/** Verbindungswechsel eines Spielers während der Partie. `gone` = kommt nicht wieder. */
export interface PeerMsg { t: 'peer'; player: number; connected: boolean; gone: boolean }
/** Hostwechsel. */
export interface HostMsg { t: 'host'; hostId: number }
/** Das Relay beendet die Verbindung. */
export interface ByeMsg { t: 'bye'; reason: ByeReason; detail?: string }
/** Abgelehnte Anfrage, die Verbindung bleibt bestehen. */
export interface ErrorMsg { t: 'error'; code: string; detail?: string }
export interface PongMsg { t: 'pong'; n: number; rtts: (number | null)[] }
export interface StartedMsg {
  t: 'start';
  from: number;
  hostId: number;
  setup: JsonObject;
  seed: number;
  players: StartPlayer[];
}

export type ServerMessage =
  | WelcomeMsg
  | RejectMsg
  | LobbyMsg
  | PeerMsg
  | HostMsg
  | ByeMsg
  | ErrorMsg
  | PongMsg
  | StartedMsg
  | Relayed<ChatMsg>
  | Relayed<TurnMsg>
  | Relayed<HashMsg>
  | Relayed<DesyncMsg>
  | Relayed<SnapReqMsg>
  | Relayed<SnapMsg>
  | Relayed<CtlReqMsg>
  | Relayed<RosterMsg>
  /** Der Host hat die Partie beendet: Das Relay ist wieder in der Lobby, die Plätze bleiben. */
  | Relayed<ReopenMsg>;

export type Decoded<T> = { ok: true; msg: T } | { ok: false; error: string };

// ------------------------------------------------------------------- Leser

type Fields = Record<string, unknown>;

export function readControl(value: unknown): ControlCmd | null {
  if (!isRecord(value)) return null;
  const by = isPlayerId(value.by) ? { by: value.by } : {};
  if (value.k === 'pause' && typeof value.on === 'boolean') return { k: 'pause', on: value.on, ...by };
  if (
    value.k === 'speed' &&
    typeof value.value === 'number' &&
    Number.isFinite(value.value) &&
    value.value >= SPEED_MIN &&
    value.value <= SPEED_MAX
  ) {
    return { k: 'speed', value: value.value, ...by };
  }
  return null;
}

function readControls(value: unknown): ControlCmd[] | null {
  if (!Array.isArray(value) || value.length > LIMITS.controlsPerTurn) return null;
  const out: ControlCmd[] = [];
  for (const item of value) {
    const ctl = readControl(item);
    if (!ctl) return null;
    out.push(ctl);
  }
  return out;
}

/** Liest eine Kommandoliste: begrenzte Anzahl, begrenzte Größe, reines JSON. */
export function readCommands(value: unknown): Json[] | null {
  if (!Array.isArray(value) || value.length > LIMITS.commandsPerTurn) return null;
  if (!isJson(value)) return null;
  if (value.length > 0 && JSON.stringify(value).length > LIMITS.turnChars) return null;
  return value;
}

function readSlot(value: unknown): LobbySlot | null {
  if (!isRecord(value)) return null;
  const name = sanitizeName(value.name);
  if (!isPlayerId(value.id) || name === null) return null;
  if (value.faction !== null && !(typeof value.faction === 'string' && FACTION_RE.test(value.faction))) return null;
  if (typeof value.ready !== 'boolean' || typeof value.connected !== 'boolean') return null;
  if (!isJsonObject(value.setup, LIMITS.setupChars)) return null;
  const rtt = isInt(value.rtt, 0, 600000) ? value.rtt : null;
  return { id: value.id, name, faction: value.faction, ready: value.ready, connected: value.connected, setup: value.setup, rtt };
}

function readLobbyState(value: unknown): LobbyState | null {
  if (!isRecord(value)) return null;
  if (value.phase !== 'lobby' && value.phase !== 'game') return null;
  if (!isInt(value.hostId, -1, MAX_PLAYERS - 1) || !isInt(value.maxPlayers, 1, MAX_PLAYERS)) return null;
  if (!Array.isArray(value.slots) || value.slots.length !== value.maxPlayers) return null;
  if (!isJsonObject(value.setup, LIMITS.setupChars)) return null;
  const slots: (LobbySlot | null)[] = [];
  for (let i = 0; i < value.slots.length; i++) {
    const raw: unknown = value.slots[i];
    if (raw === null) {
      slots.push(null);
      continue;
    }
    const slot = readSlot(raw);
    if (!slot || slot.id !== i) return null;
    slots.push(slot);
  }
  return { phase: value.phase, hostId: value.hostId, maxPlayers: value.maxPlayers, slots, setup: value.setup };
}

function readHello(o: Fields): HelloMsg | null {
  const name = sanitizeName(o.name) ?? 'Player';
  if (!isInt(o.protocol, 0, 0xffff) || !isBuildId(o.build)) return null;
  const msg: HelloMsg = { t: 'hello', protocol: o.protocol, build: o.build, name };
  if (o.hostKey !== undefined) {
    if (!isToken(o.hostKey)) return null;
    msg.hostKey = o.hostKey;
  }
  if (o.resume !== undefined) {
    if (!isRecord(o.resume) || !isPlayerId(o.resume.playerId) || !isToken(o.resume.token)) return null;
    msg.resume = { playerId: o.resume.playerId, token: o.resume.token };
  }
  return msg;
}

function readLobbyPlayer(o: Fields): LobbyPlayerMsg | null {
  const msg: LobbyPlayerMsg = { t: 'lobbyPlayer' };
  if (o.name !== undefined) {
    const name = sanitizeName(o.name);
    if (name === null) return null;
    msg.name = name;
  }
  if (o.faction !== undefined) {
    if (o.faction !== null && !(typeof o.faction === 'string' && FACTION_RE.test(o.faction))) return null;
    msg.faction = o.faction;
  }
  if (o.ready !== undefined) {
    if (typeof o.ready !== 'boolean') return null;
    msg.ready = o.ready;
  }
  if (o.setup !== undefined) {
    if (!isJsonObject(o.setup, LIMITS.setupChars)) return null;
    msg.setup = o.setup;
  }
  return msg;
}

function readLobbySetup(o: Fields): LobbySetupMsg | null {
  return isJsonObject(o.setup, LIMITS.setupChars) ? { t: 'lobbySetup', setup: o.setup } : null;
}

function readChat(o: Fields): ChatMsg | null {
  const text = sanitizeText(o.text);
  return text === null ? null : { t: 'chat', text };
}

function readStart(o: Fields): StartMsg | null {
  if (!isJsonObject(o.setup, LIMITS.setupChars) || !isInt(o.seed, 0, LIMITS.maxSeed)) return null;
  return { t: 'start', setup: o.setup, seed: o.seed };
}

function readTurn(o: Fields): TurnMsg | null {
  const cmds = readCommands(o.cmds);
  if (!isTurn(o.turn) || cmds === null) return null;
  const msg: TurnMsg = { t: 'turn', turn: o.turn, cmds };
  if (o.ctl !== undefined) {
    const ctl = readControls(o.ctl);
    if (ctl === null) return null;
    if (ctl.length > 0) msg.ctl = ctl;
  }
  return msg;
}

function readHash(o: Fields): HashMsg | null {
  if (!isTurn(o.turn) || typeof o.hash !== 'string' || !HASH_RE.test(o.hash)) return null;
  return { t: 'hash', turn: o.turn, hash: o.hash };
}

function readDesync(o: Fields): DesyncMsg | null {
  if (!isPlayerId(o.player) || !isTurn(o.turn) || !isInt(o.lastGood, -1, LIMITS.maxTurn)) return null;
  return { t: 'desync', player: o.player, turn: o.turn, lastGood: o.lastGood };
}

function readSnapReq(o: Fields): SnapReqMsg | null {
  const reason = SNAPSHOT_REASONS.find((r) => r === o.reason);
  if (!reason || !isTurn(o.turn)) return null;
  return { t: 'snapReq', reason, turn: o.turn };
}

function readSnap(o: Fields): SnapMsg | null {
  if (!isPlayerId(o.to) || !isInt(o.id, 0, 0x7fffffff)) return null;
  if (!isInt(o.total, 1, LIMITS.snapshotChunks) || !isInt(o.seq, 0, o.total - 1)) return null;
  if (typeof o.data !== 'string' || o.data.length === 0 || o.data.length > LIMITS.snapshotChunkChars) return null;
  return { t: 'snap', to: o.to, id: o.id, seq: o.seq, total: o.total, data: o.data };
}

function readCtlReq(o: Fields): CtlReqMsg | null {
  const ctl = readControl(o.ctl);
  return ctl ? { t: 'ctlReq', ctl } : null;
}

function readRoster(o: Fields): RosterMsg | null {
  if (o.op !== 'drop' && o.op !== 'join') return null;
  if (!isPlayerId(o.player) || !isTurn(o.turn) || !isInt(o.seq, 1, 0x7fffffff)) return null;
  return { t: 'roster', op: o.op, player: o.player, turn: o.turn, seq: o.seq };
}

function readPing(o: Fields): PingMsg | null {
  if (!isInt(o.n, 0, 0x7fffffff)) return null;
  const msg: PingMsg = { t: 'ping', n: o.n };
  if (isInt(o.rtt, 0, 600000)) msg.rtt = o.rtt;
  return msg;
}

function readKick(o: Fields): KickMsg | null {
  return isPlayerId(o.player) ? { t: 'kick', player: o.player } : null;
}

function readWelcome(o: Fields): WelcomeMsg | null {
  const lobby = readLobbyState(o.lobby);
  if (!isPlayerId(o.playerId) || !isInt(o.hostId, -1, MAX_PLAYERS - 1) || !isToken(o.token) || !lobby) return null;
  if ((o.phase !== 'lobby' && o.phase !== 'game') || !isInt(o.turn, -1, LIMITS.maxTurn)) return null;
  return { t: 'welcome', playerId: o.playerId, hostId: o.hostId, token: o.token, phase: o.phase, turn: o.turn, lobby };
}

function readReject(o: Fields): RejectMsg | null {
  const reason = REJECT_REASONS.find((r) => r === o.reason);
  if (!reason) return null;
  const detail = optionalDetail(o.detail);
  return detail === undefined ? { t: 'reject', reason } : { t: 'reject', reason, detail };
}

function readBye(o: Fields): ByeMsg | null {
  const reason = BYE_REASONS.find((r) => r === o.reason);
  if (!reason) return null;
  const detail = optionalDetail(o.detail);
  return detail === undefined ? { t: 'bye', reason } : { t: 'bye', reason, detail };
}

function readError(o: Fields): ErrorMsg | null {
  if (typeof o.code !== 'string' || !CODE_RE.test(o.code)) return null;
  const detail = optionalDetail(o.detail);
  return detail === undefined ? { t: 'error', code: o.code } : { t: 'error', code: o.code, detail };
}

function readPong(o: Fields): PongMsg | null {
  if (!isInt(o.n, 0, 0x7fffffff) || !Array.isArray(o.rtts) || o.rtts.length > MAX_PLAYERS) return null;
  const rtts: (number | null)[] = [];
  for (const v of o.rtts as unknown[]) rtts.push(isInt(v, 0, 600000) ? v : null);
  return { t: 'pong', n: o.n, rtts };
}

function readStarted(o: Fields): StartedMsg | null {
  const base = readStart(o);
  if (!base || !isPlayerId(o.from) || !isPlayerId(o.hostId)) return null;
  if (!Array.isArray(o.players) || o.players.length < 1 || o.players.length > MAX_PLAYERS) return null;
  const players: StartPlayer[] = [];
  const seen = new Set<number>();
  for (const raw of o.players as unknown[]) {
    if (!isRecord(raw)) return null;
    const name = sanitizeName(raw.name);
    if (!isPlayerId(raw.id) || seen.has(raw.id) || name === null) return null;
    if (raw.faction !== null && !(typeof raw.faction === 'string' && FACTION_RE.test(raw.faction))) return null;
    if (!isJsonObject(raw.setup, LIMITS.setupChars)) return null;
    seen.add(raw.id);
    players.push({ id: raw.id, name, faction: raw.faction, setup: raw.setup });
  }
  players.sort((a, b) => a.id - b.id);
  return { t: 'start', from: o.from, hostId: o.hostId, setup: base.setup, seed: base.seed, players };
}

function relayed<T>(o: Fields, body: T | null): Relayed<T> | null {
  if (body === null || !isPlayerId(o.from)) return null;
  return { ...body, from: o.from };
}

function parseFrame(raw: unknown): Decoded<Fields> {
  if (typeof raw !== 'string') return { ok: false, error: 'not-text' };
  if (raw.length > LIMITS.frameChars) return { ok: false, error: 'too-large' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'bad-json' };
  }
  if (!isRecord(parsed) || typeof parsed.t !== 'string') return { ok: false, error: 'bad-envelope' };
  if (parsed.t !== 'snap' && raw.length > LIMITS.smallFrameChars) return { ok: false, error: 'too-large' };
  return { ok: true, msg: parsed };
}

function result<T>(msg: T | null, type: string): Decoded<T> {
  return msg === null ? { ok: false, error: `bad-${type}` } : { ok: true, msg };
}

/** Prüft eine Nachricht, wie sie ein Relay von einem Client erhält. */
export function decodeClientMessage(raw: unknown): Decoded<ClientMessage> {
  const frame = parseFrame(raw);
  if (!frame.ok) return frame;
  const o = frame.msg;
  const type = o.t as string;
  switch (type) {
    case 'hello': return result<ClientMessage>(readHello(o), type);
    case 'lobbyPlayer': return result<ClientMessage>(readLobbyPlayer(o), type);
    case 'lobbySetup': return result<ClientMessage>(readLobbySetup(o), type);
    case 'chat': return result<ClientMessage>(readChat(o), type);
    case 'start': return result<ClientMessage>(readStart(o), type);
    case 'turn': return result<ClientMessage>(readTurn(o), type);
    case 'hash': return result<ClientMessage>(readHash(o), type);
    case 'desync': return result<ClientMessage>(readDesync(o), type);
    case 'snapReq': return result<ClientMessage>(readSnapReq(o), type);
    case 'snap': return result<ClientMessage>(readSnap(o), type);
    case 'ctlReq': return result<ClientMessage>(readCtlReq(o), type);
    case 'roster': return result<ClientMessage>(readRoster(o), type);
    case 'ping': return result<ClientMessage>(readPing(o), type);
    case 'leave': return { ok: true, msg: { t: 'leave' } };
    case 'kick': return result<ClientMessage>(readKick(o), type);
    case 'reopen': return { ok: true, msg: { t: 'reopen' } };
    default: return { ok: false, error: 'unknown-type' };
  }
}

/** Prüft eine Nachricht, wie sie ein Client vom Relay erhält. */
export function decodeServerMessage(raw: unknown): Decoded<ServerMessage> {
  const frame = parseFrame(raw);
  if (!frame.ok) return frame;
  const o = frame.msg;
  const type = o.t as string;
  switch (type) {
    case 'welcome': return result<ServerMessage>(readWelcome(o), type);
    case 'reject': return result<ServerMessage>(readReject(o), type);
    case 'lobby': {
      const state = readLobbyState(o.state);
      return result<ServerMessage>(state ? { t: 'lobby', state } : null, type);
    }
    case 'peer':
      if (!isPlayerId(o.player) || typeof o.connected !== 'boolean') return { ok: false, error: 'bad-peer' };
      return { ok: true, msg: { t: 'peer', player: o.player, connected: o.connected, gone: o.gone === true } };
    case 'host':
      if (!isInt(o.hostId, -1, MAX_PLAYERS - 1)) return { ok: false, error: 'bad-host' };
      return { ok: true, msg: { t: 'host', hostId: o.hostId } };
    case 'bye': return result<ServerMessage>(readBye(o), type);
    case 'error': return result<ServerMessage>(readError(o), type);
    case 'pong': return result<ServerMessage>(readPong(o), type);
    case 'start': return result<ServerMessage>(readStarted(o), type);
    case 'chat': return result<ServerMessage>(relayed(o, readChat(o)), type);
    case 'turn': return result<ServerMessage>(relayed(o, readTurn(o)), type);
    case 'hash': return result<ServerMessage>(relayed(o, readHash(o)), type);
    case 'desync': return result<ServerMessage>(relayed(o, readDesync(o)), type);
    case 'snapReq': return result<ServerMessage>(relayed(o, readSnapReq(o)), type);
    case 'snap': return result<ServerMessage>(relayed(o, readSnap(o)), type);
    case 'ctlReq': return result<ServerMessage>(relayed(o, readCtlReq(o)), type);
    case 'roster': return result<ServerMessage>(relayed(o, readRoster(o)), type);
    case 'reopen': return result<ServerMessage>(relayed(o, { t: 'reopen' } as ReopenMsg), type);
    default: return { ok: false, error: 'unknown-type' };
  }
}

/** Serialisiert eine Nachricht. Wirft, wenn sie die Rahmengröße sprengt. */
export function encodeMessage(msg: ClientMessage | ServerMessage): string {
  const text = JSON.stringify(msg);
  const limit = msg.t === 'snap' ? LIMITS.frameChars : LIMITS.smallFrameChars;
  if (text.length > limit) throw new RangeError(`Nachricht "${msg.t}" ist zu groß (${text.length} Zeichen)`);
  return text;
}

// --------------------------------------------------------------------- Adressen

/**
 * Macht aus einer Nutzereingabe ("192.168.1.5", "192.168.1.5:47800", "mein-pc",
 * "[fe80::1]:47800", "ws://…") eine Relay-URL. Liefert `null` bei unbrauchbarer Eingabe.
 */
export function parseRelayAddress(input: string, defaultPort: number = DEFAULT_PORT): string | null {
  const text = input.trim();
  if (text.length === 0 || text.length > 255 || /\s/.test(text)) return null;
  const candidate = /^wss?:\/\//i.test(text) ? text : `ws://${bracketIpv6(text)}`;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') return null;
  if (url.hostname.length === 0 || url.username !== '' || url.password !== '') return null;
  if (url.pathname !== '/' && url.pathname !== '') return null;
  if (url.search !== '' || url.hash !== '') return null;
  const port = url.port === '' ? defaultPort : Number(url.port);
  if (!isInt(port, 1, 65535)) return null;
  return `${url.protocol}//${url.hostname}:${port}`;
}

function bracketIpv6(text: string): string {
  // Nackte IPv6-Adresse ohne Port: mehrere Doppelpunkte, keine Klammern.
  if (!text.includes('[') && (text.match(/:/g)?.length ?? 0) >= 2) return `[${text}]`;
  return text;
}
