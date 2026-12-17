/**
 * Deterministischer Lockstep.
 *
 * Jeder Teilnehmer rechnet dieselbe Simulation; über das Netz gehen nur Kommandos. Die
 * Zeit ist in Züge geteilt. Für jeden Zug schickt jeder aktive Spieler genau eine
 * Zugnachricht ("Siegel") mit seinen Kommandos – auch eine leere. Ein Zug wird erst
 * ausgeführt, wenn die Siegel aller aktiven Spieler vorliegen; fehlt eines, wartet die
 * Sitzung ("Warten auf …"), statt auseinanderzulaufen.
 *
 * Begriffe:
 * - `turn`: Nummer des nächsten auszuführenden Zugs. Kommandos, die jetzt erteilt werden,
 *   landen im Zug `turn + inputDelay`.
 * - Host: maßgeblich für Pause/Tempo, für das Aus- und Wiedereintragen von Spielern und
 *   als Quelle für Snapshots. Welcher Spieler Host ist, sagt das Relay.
 * - Snapshot: vollständiger Zustand des Hosts samt aller noch nicht ausgeführten Siegel.
 *   Damit holt ein abgewichener oder zurückgekehrter Teilnehmer wieder auf.
 *
 * Determinismus: Nichts in dieser Datei, das den Zustand berührt, hängt von der Uhr oder
 * von Zufall ab. Die Uhr bestimmt nur, wann ein Zug ausgeführt wird, nie was er bewirkt.
 * Spieler werden immer in aufsteigender ID-Reihenfolge abgearbeitet.
 *
 * Die Korrektheit von Aus-/Eintragen und Snapshots stützt sich darauf, dass das Relay
 * alle Nachrichten in einer einzigen Reihenfolge verteilt (siehe transport.ts).
 */

import { hashString } from './hash';
import {
  LIMITS,
  MAX_PLAYERS,
  SPEED_MAX,
  SPEED_MIN,
  isJson,
  readCommands,
  readControl,
  type ControlCmd,
  type Json,
  type RosterOp,
  type ServerMessage,
  type SnapshotReason,
} from './protocol';
import { Signal, realScheduler, type Scheduler, type TimerHandle } from './scheduler';
import type { Transport, Unsubscribe } from './transport';

// ------------------------------------------------------------------ Schnittstelle

export interface TurnCommands<TCmd> {
  playerId: number;
  commands: TCmd[];
}

export interface TurnInfo {
  turn: number;
  /** Pausiert: Kommandos werden angewandt, die Simulation steht. */
  paused: boolean;
  speed: number;
  /** Zahl der bisher unpausiert ausgeführten Züge. */
  step: number;
  /** Wahr, wenn in diesem Zug ein Simulationsschritt (Spieltag) fällig ist. */
  tick: boolean;
}

export interface LockstepCallbacks<TState, TCmd> {
  /**
   * Führt einen Zug aus: erst die Kommandos in der gelieferten Reihenfolge anwenden, dann –
   * falls `info.tick` – die Simulation einen Schritt weiterdrehen. Wird auf jedem
   * Teilnehmer für jeden Zug genau einmal und mit denselben Argumenten aufgerufen.
   */
  applyTurn(state: TState, turn: number, commandsByPlayer: readonly TurnCommands<TCmd>[], info: TurnInfo): void;
  /** Hash des Zustands, z. B. `hashState(state)`. */
  hash(state: TState): string;
  serialize(state: TState): string;
  deserialize(text: string): TState;
  /**
   * Prüft ein Kommando vom Draht und liefert es typisiert oder `null` (wird verworfen).
   * Muss rein von den Argumenten abhängen, nicht vom Zustand. Ohne diese Funktion werden
   * Kommandos ungeprüft durchgereicht – dann muss `applyTurn` selbst prüfen.
   */
  parseCommand?(raw: Json, playerId: number): TCmd | null;
  /** Ein Spieler ist ab diesem Zug nicht mehr dabei (die KI soll übernehmen). Deterministisch. */
  onPlayerDropped?(state: TState, playerId: number, turn: number): void;
  /** Ein ausgetragener Spieler ist ab diesem Zug wieder dabei. Deterministisch. */
  onPlayerRejoined?(state: TState, playerId: number, turn: number): void;
  /** Nur beim Host: Darf dieser Spieler pausieren bzw. das Tempo ändern? Standard: ja. */
  approveControl?(ctl: ControlCmd, playerId: number): boolean;
}

export interface LockstepOptions<TState, TCmd> {
  transport: Transport;
  localId: number;
  /** IDs aller Spieler der Partie. */
  players: readonly number[];
  hostId: number;
  /** Anfangszustand; `null`, wenn er per Snapshot vom Host kommen soll (Wiedereinstieg). */
  state: TState | null;
  callbacks: LockstepCallbacks<TState, TCmd>;
  /** Züge zwischen Erteilen und Ausführen eines Kommandos (mindestens 1). */
  inputDelay?: number;
  /** Solldauer eines Zugs bei Tempo 1 in ms. */
  turnMs?: number;
  /** Solldauer eines Zugs während der Pause in ms. */
  pausedTurnMs?: number;
  /** Untergrenze der Zugdauer bei hohem Tempo. */
  minTurnMs?: number;
  /** Ein Simulationsschritt alle so vieler unpausierter Züge. */
  turnsPerTick?: number;
  /** Hashvergleich alle so vieler Züge. */
  hashInterval?: number;
  /** Zeit, nach der der Host einen getrennten Spieler austrägt. */
  dropTimeoutMs?: number;
  /** Wartezeit, bevor ein Stocken als Ereignis gemeldet wird. */
  stallNoticeMs?: number;
  /** Mindestabstand zwischen zwei Neusynchronisierungen wegen Abweichung. */
  minResyncIntervalMs?: number;
  /** Nach dieser Zeit ohne Fortschritt wird ein Snapshot erneut angefordert. */
  snapshotRetryMs?: number;
  /**
   * Stockt ein Teilnehmer (nicht der Host) so lange, gleicht er sich einmal per Snapshot
   * ab – Sicherheitsnetz für verpasste Siegel. 0 schaltet das ab.
   */
  stallResyncMs?: number;
  initialPaused?: boolean;
  initialSpeed?: number;
  /** Kein eigener Zeitgeber: Die Spielschicht ruft `advance()` selbst auf. */
  manual?: boolean;
  scheduler?: Scheduler;
}

export type SessionStatus = 'idle' | 'running' | 'resync' | 'offline' | 'ended';

export type LockstepEvent =
  | { type: 'turn'; turn: number; info: TurnInfo }
  /** `waitingFor` leer = es geht weiter. */
  | { type: 'stall'; waitingFor: number[]; sinceMs: number }
  /** Abweichung festgestellt. `turn` = erster Zug mit abweichendem Hash, `lastGoodTurn` = letzter übereinstimmender. */
  | { type: 'desync'; player: number; turn: number; lastGoodTurn: number; local: boolean }
  /** Der Zustand wurde durch einen Snapshot des Hosts ersetzt; `session.state` ist ein neues Objekt. */
  | { type: 'resync'; turn: number; previousTurn: number; reason: SnapshotReason }
  | { type: 'control'; paused: boolean; speed: number; turn: number; by: number }
  | { type: 'dropped'; player: number; turn: number }
  | { type: 'rejoined'; player: number; turn: number }
  | { type: 'peer'; player: number; connected: boolean; gone: boolean }
  | { type: 'host'; hostId: number; local: boolean }
  | { type: 'status'; status: SessionStatus }
  | { type: 'ended'; reason: string }
  | { type: 'error'; code: string; detail: string };

export interface LockstepStats {
  turnsExecuted: number;
  stalls: number;
  stalledMs: number;
  resyncs: number;
  desyncs: number;
  lastHash: string | null;
  lastHashTurn: number;
}

// --------------------------------------------------------------------- Intern

interface Seal {
  cmds: Json[];
  ctl?: ControlCmd[];
}

interface RosterChange {
  op: RosterOp;
  player: number;
  turn: number;
  seq: number;
}

interface SnapshotInput {
  turn: number;
  player: number;
  cmds: Json[];
  ctl?: ControlCmd[];
}

interface SnapshotEnvelope {
  v: 1;
  turn: number;
  state: string;
  hash: string;
  paused: boolean;
  speed: number;
  step: number;
  active: number[];
  roster: RosterChange[];
  rosterSeq: number;
  inputs: SnapshotInput[];
  /** Erster Zug, den der Empfänger wieder selbst siegeln muss. */
  nextSeal: number;
}

interface Transfer {
  id: number;
  chunks: string[];
  next: number;
}

const SNAPSHOT_BURST = 4;
const SNAPSHOT_BURST_MS = 40;
const MAX_TURNS_PER_PUMP = 12;
/** So weit voraus dürfen Siegel im Normalbetrieb liegen. */
const MAX_AHEAD = 512;
/** So viele Züge werden beim Warten auf einen Snapshot höchstens gepuffert. */
const MAX_BUFFERED_TURNS = 8192;
const HASH_HISTORY = 128;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIntIn(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

/** Prüft einen empfangenen Snapshot-Umschlag. Auch dem Host wird nicht blind getraut. */
function parseEnvelope(text: string): SnapshotEnvelope | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(raw) || raw.v !== 1) return null;
  if (!isIntIn(raw.turn, 0, LIMITS.maxTurn) || typeof raw.state !== 'string' || typeof raw.hash !== 'string') return null;
  if (typeof raw.paused !== 'boolean' || typeof raw.speed !== 'number' || !(raw.speed >= SPEED_MIN && raw.speed <= SPEED_MAX)) return null;
  if (!isIntIn(raw.step, 0, LIMITS.maxTurn) || !isIntIn(raw.rosterSeq, 0, 0x7fffffff) || !isIntIn(raw.nextSeal, 0, LIMITS.maxTurn)) return null;
  if (!Array.isArray(raw.active) || raw.active.length > MAX_PLAYERS) return null;
  const active: number[] = [];
  for (const p of raw.active as unknown[]) {
    if (!isIntIn(p, 0, MAX_PLAYERS - 1)) return null;
    active.push(p);
  }
  if (!Array.isArray(raw.roster) || raw.roster.length > 1024) return null;
  const roster: RosterChange[] = [];
  for (const c of raw.roster as unknown[]) {
    if (!isRecord(c) || (c.op !== 'drop' && c.op !== 'join')) return null;
    if (!isIntIn(c.player, 0, MAX_PLAYERS - 1) || !isIntIn(c.turn, 0, LIMITS.maxTurn) || !isIntIn(c.seq, 1, 0x7fffffff)) return null;
    roster.push({ op: c.op, player: c.player, turn: c.turn, seq: c.seq });
  }
  if (!Array.isArray(raw.inputs) || raw.inputs.length > MAX_AHEAD * MAX_PLAYERS) return null;
  const inputs: SnapshotInput[] = [];
  for (const e of raw.inputs as unknown[]) {
    if (!isRecord(e) || !isIntIn(e.turn, 0, LIMITS.maxTurn) || !isIntIn(e.player, 0, MAX_PLAYERS - 1)) return null;
    const cmds = readCommands(e.cmds);
    if (cmds === null) return null;
    const input: SnapshotInput = { turn: e.turn, player: e.player, cmds };
    if (e.ctl !== undefined) {
      if (!Array.isArray(e.ctl) || e.ctl.length > LIMITS.controlsPerTurn) return null;
      const ctl: ControlCmd[] = [];
      for (const c of e.ctl as unknown[]) {
        const parsed = readControl(c);
        if (!parsed) return null;
        ctl.push(parsed);
      }
      if (ctl.length > 0) input.ctl = ctl;
    }
    inputs.push(input);
  }
  return {
    v: 1, turn: raw.turn, state: raw.state, hash: raw.hash, paused: raw.paused, speed: raw.speed, step: raw.step,
    active, roster, rosterSeq: raw.rosterSeq, inputs, nextSeal: raw.nextSeal,
  };
}

// --------------------------------------------------------------------- Sitzung

export class LockstepSession<TState, TCmd = Json> {
  private readonly transport: Transport;
  private readonly scheduler: Scheduler;
  private readonly cb: LockstepCallbacks<TState, TCmd>;
  private readonly players: number[];
  private readonly inputDelay: number;
  private readonly turnMs: number;
  private readonly pausedTurnMs: number;
  private readonly minTurnMs: number;
  private readonly turnsPerTick: number;
  private readonly hashInterval: number;
  private readonly dropTimeoutMs: number;
  private readonly stallNoticeMs: number;
  private readonly minResyncIntervalMs: number;
  private readonly snapshotRetryMs: number;
  private readonly stallResyncMs: number;
  private readonly manual: boolean;
  private readonly events = new Signal<LockstepEvent>();
  private unsubs: Unsubscribe[] = [];

  readonly localId: number;
  private currentHost: number;
  private currentState: TState | null;
  private currentStatus: SessionStatus = 'idle';
  private currentTurn = 0;

  // Repliziert: auf allen Teilnehmern zu jedem Zug gleich.
  private isPaused: boolean;
  private currentSpeed: number;
  private step = 0;
  private active: Set<number>;
  /** Anstehende Aus-/Eintragungen, sortiert nach (Zug, laufende Nummer). */
  private roster: RosterChange[] = [];
  private rosterSeq = 0;
  /** Siegel je Zug und Spieler für noch nicht ausgeführte Züge. */
  private inputs = new Map<number, Map<number, Seal>>();

  // Lokal.
  private nextSeal = 0;
  private pendingLocal: Json[] = [];
  private pendingCtl: ControlCmd[] = [];
  private connected = new Map<number, boolean>();
  private dropTimers = new Map<number, TimerHandle>();
  private turnTimer: TimerHandle = null;
  private nextDue = 0;
  private pumping = false;
  private stallSince: number | null = null;
  private stallTimer: TimerHandle = null;
  private stallAnnounced: number[] | null = null;
  private stallWatchdog: TimerHandle = null;

  // Hashvergleich.
  private ownHashes = new Map<number, string>();
  private peerHashes = new Map<number, Map<number, string>>();
  private lastGoodTurn = -1;
  private agreed = new Map<number, number>();
  private flagged = new Set<number>();

  // Snapshots.
  private resyncReason: SnapshotReason = 'desync';
  private assembly: { id: number; total: number; parts: string[] } | null = null;
  private retryTimer: TimerHandle = null;
  private lastChunkAt = 0;
  private lastResyncAt = -Infinity;
  private transfers = new Map<number, Transfer>();
  private transferTimer: TimerHandle = null;
  private transferSeq = 0;

  private readonly counters: LockstepStats = {
    turnsExecuted: 0, stalls: 0, stalledMs: 0, resyncs: 0, desyncs: 0, lastHash: null, lastHashTurn: -1,
  };

  constructor(options: LockstepOptions<TState, TCmd>) {
    const players = [...new Set(options.players)].sort((a, b) => a - b);
    if (players.length === 0 || players.some((p) => !isIntIn(p, 0, MAX_PLAYERS - 1))) throw new RangeError('Ungültige Spielerliste');
    if (!players.includes(options.localId)) throw new RangeError('Der lokale Spieler steht nicht in der Spielerliste');
    if (!players.includes(options.hostId)) throw new RangeError('Der Host steht nicht in der Spielerliste');
    this.transport = options.transport;
    this.scheduler = options.scheduler ?? realScheduler;
    this.cb = options.callbacks;
    this.players = players;
    this.localId = options.localId;
    this.currentHost = options.hostId;
    this.currentState = options.state;
    this.inputDelay = Math.max(1, Math.floor(options.inputDelay ?? 1));
    this.turnMs = Math.max(1, options.turnMs ?? 2000);
    this.pausedTurnMs = Math.max(1, options.pausedTurnMs ?? Math.min(this.turnMs, 200));
    this.minTurnMs = Math.max(1, options.minTurnMs ?? 40);
    this.turnsPerTick = Math.max(1, Math.floor(options.turnsPerTick ?? 1));
    this.hashInterval = Math.max(1, Math.floor(options.hashInterval ?? 1));
    this.dropTimeoutMs = Math.max(0, options.dropTimeoutMs ?? 20000);
    this.stallNoticeMs = Math.max(0, options.stallNoticeMs ?? 400);
    this.minResyncIntervalMs = Math.max(0, options.minResyncIntervalMs ?? 3000);
    this.snapshotRetryMs = Math.max(100, options.snapshotRetryMs ?? 5000);
    this.stallResyncMs = Math.max(0, options.stallResyncMs ?? 8000);
    this.manual = options.manual === true;
    this.isPaused = options.initialPaused === true;
    this.currentSpeed = clampSpeed(options.initialSpeed ?? 1);
    this.active = new Set(players);
    for (const p of players) this.connected.set(p, true);
    // Schon jetzt zuhören: Siegel der anderen können vor `start()` eintreffen.
    this.unsubs.push(
      this.transport.onMessage((msg) => this.receive(msg)),
      this.transport.onClose(() => this.onTransportClosed()),
    );
  }

  // ------------------------------------------------------------------ Abfragen

  /** Aktueller Zustand. Nach einem `resync`-Ereignis ist das ein neues Objekt. */
  get state(): TState | null {
    return this.currentState;
  }

  /** Nummer des nächsten auszuführenden Zugs. */
  get turn(): number {
    return this.currentTurn;
  }

  get status(): SessionStatus {
    return this.currentStatus;
  }

  get paused(): boolean {
    return this.isPaused;
  }

  get speed(): number {
    return this.currentSpeed;
  }

  get hostId(): number {
    return this.currentHost;
  }

  get isHost(): boolean {
    return this.currentHost === this.localId;
  }

  /** Spieler, die im aktuellen Zug dabei sind, aufsteigend. */
  get activePlayers(): number[] {
    return this.players.filter((p) => this.active.has(p));
  }

  /** Spieler, auf deren Siegel der nächste Zug gerade wartet. */
  get waitingFor(): number[] {
    return this.currentStatus === 'running' ? this.missing() : [];
  }

  isConnected(playerId: number): boolean {
    return this.connected.get(playerId) === true;
  }

  stats(): LockstepStats {
    return { ...this.counters };
  }

  on(fn: (event: LockstepEvent) => void): Unsubscribe {
    return this.events.on(fn);
  }

  // ------------------------------------------------------------------ Steuerung

  /** Beginnt die Sitzung: sendet die ersten Siegel und startet (außer bei `manual`) den Takt. */
  start(): void {
    if (this.currentStatus !== 'idle') return;
    if (this.currentState === null) {
      if (this.isHost) {
        this.end('no-state');
        return;
      }
      this.beginResync('join');
      return;
    }
    this.setStatus('running');
    this.nextDue = this.scheduler.now() + this.turnDuration();
    this.sealDue();
    if (this.isHost) this.assumeHostDuties();
    this.pump();
  }

  /** Verlässt die Partie endgültig. Die anderen spielen weiter. */
  leave(): void {
    if (this.currentStatus === 'ended') return;
    this.transport.send({ t: 'leave' });
    this.end('left');
  }

  /** Beendet die Sitzung lokal und gibt alle Zeitgeber und Zuhörer frei. */
  dispose(): void {
    this.end('disposed');
    this.events.clear();
  }

  /**
   * Erteilt ein Kommando des lokalen Spielers. Liefert den Zug, in dem es frühestens
   * ausgeführt wird, oder `null`, wenn es nicht angenommen wurde (Sitzung beendet,
   * Spieler ausgetragen, kein reines JSON, zu groß).
   */
  issue(command: TCmd): number | null {
    if (this.currentStatus === 'ended' || this.currentStatus === 'idle') return null;
    let wire: unknown;
    try {
      // Über JSON normalisieren: Lokal wird exakt das ausgeführt, was die anderen empfangen.
      const text = JSON.stringify(command);
      if (text === undefined || text.length > LIMITS.turnChars / 2) return null;
      wire = JSON.parse(text);
    } catch {
      return null;
    }
    if (!isJson(wire)) return null;
    if (this.pendingLocal.length >= LIMITS.commandsPerTurn * 8) return null;
    if (!this.activeAt(this.localId, Number.MAX_SAFE_INTEGER)) return null;
    this.pendingLocal.push(wire);
    return this.nextSeal + Math.floor((this.pendingLocal.length - 1) / LIMITS.commandsPerTurn);
  }

  /** Bittet um Pause bzw. Fortsetzen. Wirkt auf allen Teilnehmern im selben Zug. */
  requestPause(on: boolean): void {
    this.requestControl({ k: 'pause', on });
  }

  /** Bittet um ein neues Tempo. Wirkt auf allen Teilnehmern im selben Zug. */
  requestSpeed(value: number): void {
    if (!Number.isFinite(value)) return;
    this.requestControl({ k: 'speed', value: clampSpeed(value) });
  }

  /** Wahr, wenn alle Siegel für den nächsten Zug vorliegen. */
  canAdvance(): boolean {
    return this.currentStatus === 'running' && this.missing().length === 0;
  }

  /** Führt genau einen Zug aus, wenn möglich. Für den Betrieb ohne eigenen Takt (`manual`). */
  advance(): boolean {
    if (!this.canAdvance()) return false;
    this.execute();
    return true;
  }

  /** Fordert von Hand einen Snapshot des Hosts an (z. B. als Knopf "Neu synchronisieren"). */
  requestResync(): void {
    if (this.currentStatus === 'running' && !this.isHost) this.beginResync('manual');
  }

  // ------------------------------------------------------------- Eingang vom Netz

  /**
   * Verarbeitet eine Nachricht vom Relay. Wird normalerweise vom Transport aufgerufen;
   * öffentlich, damit gepufferte Nachrichten nachgereicht werden können (siehe lobby.ts).
   */
  receive(msg: ServerMessage): void {
    if (this.currentStatus === 'ended') return;
    switch (msg.t) {
      case 'turn':
        this.onSeal(msg.from, msg.turn, msg.cmds, msg.ctl);
        break;
      case 'hash':
        this.onHash(msg.from, msg.turn, msg.hash);
        break;
      case 'roster':
        if (msg.from === this.currentHost && msg.from !== this.localId) {
          this.addRosterChange({ op: msg.op, player: msg.player, turn: msg.turn, seq: msg.seq });
          this.pump();
        }
        break;
      case 'snapReq':
        this.serveSnapshot(msg.from, msg.reason);
        break;
      case 'snap':
        this.onSnapshotChunk(msg.from, msg.id, msg.seq, msg.total, msg.data);
        break;
      case 'ctlReq':
        if (this.isHost && this.players.includes(msg.from)) this.approveAndQueue(msg.ctl, msg.from);
        break;
      case 'desync':
        if (msg.from === this.currentHost && msg.player !== this.localId) {
          this.events.emit({ type: 'desync', player: msg.player, turn: msg.turn, lastGoodTurn: msg.lastGood, local: false });
        }
        break;
      case 'peer':
        this.onPeer(msg.player, msg.connected, msg.gone);
        break;
      case 'host':
        this.onHostChanged(msg.hostId);
        break;
      case 'welcome':
        this.onWelcome(msg);
        break;
      case 'bye':
        this.end(msg.reason);
        break;
      case 'reopen':
        // Der Host hat die Partie beendet; die Verbindung gehört wieder der Lobby.
        this.end('reopened');
        break;
      case 'lobby':
        if (msg.state.phase === 'lobby') this.end('reopened');
        break;
      default:
        break;
    }
  }

  private onSeal(from: number, turn: number, cmds: Json[], ctl: ControlCmd[] | undefined): void {
    if (from === this.localId || !this.players.includes(from)) return;
    if (turn < this.currentTurn) return;
    const resyncing = this.currentStatus !== 'running';
    if (resyncing) {
      // Beim Warten auf einen Snapshot wird alles gepuffert und erst danach gesichtet.
      if (this.inputs.size >= MAX_BUFFERED_TURNS && !this.inputs.has(turn)) return;
    } else {
      if (turn > this.currentTurn + MAX_AHEAD) return;
      if (!this.activeAt(from, turn)) return;
    }
    let row = this.inputs.get(turn);
    if (!row) {
      row = new Map();
      this.inputs.set(turn, row);
    }
    // Das erste Siegel gilt; Wiederholungen ändern nichts.
    if (row.has(from)) return;
    const seal: Seal = { cmds };
    // Steuerbefehle zählen nur vom Host, und zwar vom Host zum Zeitpunkt des Empfangs.
    if (ctl && ctl.length > 0 && from === this.currentHost) seal.ctl = ctl;
    row.set(from, seal);
    this.pump();
  }

  private onPeer(player: number, connected: boolean, gone: boolean): void {
    if (!this.players.includes(player)) return;
    this.connected.set(player, connected);
    this.events.emit({ type: 'peer', player, connected, gone });
    if (!connected) this.cancelTransfer(player);
    if (!this.isHost || player === this.localId) return;
    if (connected) this.cancelDropTimer(player);
    else this.scheduleDrop(player, gone);
  }

  private onHostChanged(hostId: number): void {
    if (hostId === this.currentHost || !this.players.includes(hostId)) return;
    this.currentHost = hostId;
    this.flagged.clear();
    this.agreed.clear();
    this.events.emit({ type: 'host', hostId, local: this.isHost });
    if (this.isHost) {
      if (this.currentStatus === 'resync') {
        // Niemand mehr da, der einen Snapshot liefern könnte: Der eigene Stand gilt.
        if (this.currentState === null) {
          this.end('no-state');
          return;
        }
        this.clearRetry();
        this.assembly = null;
        this.resume();
      }
      this.assumeHostDuties();
    } else {
      for (const p of [...this.dropTimers.keys()]) this.cancelDropTimer(p);
      this.transfers.clear();
      if (this.currentStatus === 'resync') this.requestSnapshot();
    }
  }

  private onWelcome(msg: Extract<ServerMessage, { t: 'welcome' }>): void {
    if (msg.playerId !== this.localId) return;
    if (msg.phase !== 'game') {
      this.end('relay-reset');
      return;
    }
    for (const slot of msg.lobby.slots) if (slot && this.players.includes(slot.id)) this.connected.set(slot.id, slot.connected);
    this.connected.set(this.localId, true);
    if (this.players.includes(msg.hostId) && msg.hostId !== this.currentHost) {
      this.currentHost = msg.hostId;
      this.events.emit({ type: 'host', hostId: msg.hostId, local: this.isHost });
    }
    if (this.currentStatus === 'idle') return;
    if (this.isHost) {
      if (this.currentState === null) {
        this.end('no-state');
        return;
      }
      this.resume();
      this.assumeHostDuties();
    } else {
      this.beginResync('reconnect');
    }
  }

  /** Verbindung weg: Der Takt ruht, bis das Relay uns wieder begrüßt (`welcome`). */
  private onTransportClosed(): void {
    if (this.currentStatus === 'ended' || this.currentStatus === 'idle') return;
    this.stopTimers();
    this.transfers.clear();
    this.assembly = null;
    this.connected.set(this.localId, false);
    this.setStatus('offline');
  }

  // ------------------------------------------------------------------- Zugtakt

  private turnDuration(): number {
    if (this.isPaused) return this.pausedTurnMs;
    return Math.max(this.minTurnMs, this.turnMs / this.currentSpeed);
  }

  /** Ist ein Spieler im Zug `turn` aktiv? Berücksichtigt anstehende Aus-/Eintragungen. */
  private activeAt(player: number, turn: number): boolean {
    let on = this.active.has(player);
    for (const change of this.roster) {
      if (change.turn > turn) break;
      if (change.player === player) on = change.op === 'join';
    }
    return on;
  }

  private hasSeal(player: number, turn: number): boolean {
    return this.inputs.get(turn)?.has(player) === true;
  }

  private missing(): number[] {
    const turn = this.currentTurn;
    return this.players.filter((p) => this.activeAt(p, turn) && !this.hasSeal(p, turn));
  }

  /** Ein anderer hat diesen Zug schon ausgeführt – dann nicht auf die eigene Uhr warten. */
  private isBehind(): boolean {
    const row = this.inputs.get(this.currentTurn + this.inputDelay);
    if (!row) return false;
    for (const p of row.keys()) if (p !== this.localId) return true;
    return false;
  }

  private pump(): void {
    if (this.manual || this.pumping || this.currentStatus !== 'running') return;
    this.pumping = true;
    try {
      let budget = MAX_TURNS_PER_PUMP;
      while (this.currentStatus === 'running') {
        const now = this.scheduler.now();
        if (now < this.nextDue && !this.isBehind()) {
          this.armTurnTimer(this.nextDue - now);
          break;
        }
        const missing = this.missing();
        if (missing.length > 0) {
          this.noteStall(missing, now);
          break;
        }
        if (budget-- <= 0) {
          // Beim Aufholen zwischendurch Luft lassen, damit die Oberfläche nicht einfriert.
          this.armTurnTimer(0);
          break;
        }
        this.execute();
        this.nextDue = this.scheduler.now() + this.turnDuration();
      }
    } finally {
      this.pumping = false;
    }
  }

  private armTurnTimer(ms: number): void {
    if (this.turnTimer !== null) this.scheduler.clearTimeout(this.turnTimer);
    this.turnTimer = this.scheduler.setTimeout(() => {
      this.turnTimer = null;
      this.pump();
    }, ms);
  }

  private noteStall(missing: number[], now: number): void {
    if (this.stallSince === null) {
      this.stallSince = now;
      this.counters.stalls++;
      if (this.stallTimer === null) {
        this.stallTimer = this.scheduler.setTimeout(() => {
          this.stallTimer = null;
          this.announceStall();
        }, this.stallNoticeMs);
      }
      if (this.stallResyncMs > 0 && !this.isHost && this.stallWatchdog === null) {
        this.stallWatchdog = this.scheduler.setTimeout(() => {
          this.stallWatchdog = null;
          if (this.stallSince !== null && this.currentStatus === 'running' && !this.isHost) this.beginResync('gap');
        }, this.stallResyncMs);
      }
    } else if (this.stallAnnounced !== null && this.stallAnnounced.join() !== missing.join()) {
      this.announceStall();
    }
    this.checkGap(missing);
  }

  private announceStall(): void {
    if (this.stallSince === null || this.currentStatus !== 'running') return;
    const missing = this.missing();
    if (missing.length === 0) return;
    this.stallAnnounced = missing;
    this.events.emit({ type: 'stall', waitingFor: missing, sinceMs: this.scheduler.now() - this.stallSince });
  }

  private clearStall(): void {
    if (this.stallSince === null) return;
    const waited = this.scheduler.now() - this.stallSince;
    this.counters.stalledMs += waited;
    this.stallSince = null;
    this.clearStallTimers();
    if (this.stallAnnounced !== null) {
      this.stallAnnounced = null;
      this.events.emit({ type: 'stall', waitingFor: [], sinceMs: waited });
    }
  }

  private clearStallTimers(): void {
    if (this.stallTimer !== null) this.scheduler.clearTimeout(this.stallTimer);
    this.stallTimer = null;
    if (this.stallWatchdog !== null) this.scheduler.clearTimeout(this.stallWatchdog);
    this.stallWatchdog = null;
  }

  /**
   * Fehlt ein Siegel, obwohl vom selben Spieler schon ein späteres da ist, kommt das
   * fehlende nie mehr (verpasst, etwa vor dem Anlegen der Sitzung). Dann hilft nur ein Snapshot.
   */
  private checkGap(missing: number[]): void {
    if (this.isHost) return;
    for (const [turn, row] of this.inputs) {
      if (turn <= this.currentTurn) continue;
      for (const p of missing) {
        if (p !== this.localId && row.has(p)) {
          this.events.emit({ type: 'error', code: 'input-gap', detail: `Zug ${this.currentTurn}, Spieler ${p}` });
          this.beginResync('gap');
          return;
        }
      }
    }
  }

  private execute(): void {
    const state = this.currentState;
    if (state === null) return;
    const turn = this.currentTurn;
    this.clearStall();

    // 1. Aus- und Eintragungen, die mit diesem Zug wirksam werden.
    while (this.roster.length > 0 && this.roster[0].turn <= turn) {
      const change = this.roster.shift() as RosterChange;
      if (change.op === 'drop') {
        if (!this.active.delete(change.player)) continue;
        this.guard('onPlayerDropped', () => this.cb.onPlayerDropped?.(state, change.player, turn));
        this.events.emit({ type: 'dropped', player: change.player, turn });
      } else {
        if (this.active.has(change.player)) continue;
        this.active.add(change.player);
        this.guard('onPlayerRejoined', () => this.cb.onPlayerRejoined?.(state, change.player, turn));
        this.events.emit({ type: 'rejoined', player: change.player, turn });
      }
    }

    // 2. Siegel in fester Reihenfolge einsammeln.
    const row = this.inputs.get(turn);
    const order = this.players.filter((p) => this.active.has(p));
    const commands: TurnCommands<TCmd>[] = [];
    for (const p of order) {
      const seal = row?.get(p);
      // 3. Steuerbefehle des Hosts wirken vor den Kommandos dieses Zugs.
      if (seal?.ctl) for (const ctl of seal.ctl) this.applyControl(ctl, turn, p);
      commands.push({ playerId: p, commands: this.parseCommands(seal?.cmds ?? [], p) });
    }

    // 4. Simulation.
    const info: TurnInfo = {
      turn,
      paused: this.isPaused,
      speed: this.currentSpeed,
      step: this.step,
      tick: !this.isPaused && (this.step + 1) % this.turnsPerTick === 0,
    };
    this.guard('applyTurn', () => this.cb.applyTurn(state, turn, commands, info));
    if (!this.isPaused) this.step++;
    this.inputs.delete(turn);
    this.currentTurn = turn + 1;
    this.counters.turnsExecuted++;

    // 5. Hash melden und vergleichen (kann eine Neusynchronisierung auslösen).
    if ((turn + 1) % this.hashInterval === 0) this.reportHash(turn);

    // 6. Den nächsten eigenen Zug siegeln.
    if (this.currentStatus === 'running') this.sealDue();
    this.events.emit({ type: 'turn', turn, info });
  }

  private guard(where: string, fn: () => void): void {
    try {
      fn();
    } catch (err) {
      // Ein Fehler in der Spielschicht darf den Takt nicht anhalten; der Hashvergleich
      // zeigt, ob er Folgen hatte.
      this.events.emit({ type: 'error', code: 'callback-failed', detail: `${where}: ${err instanceof Error ? err.message : String(err)}` });
    }
  }

  private parseCommands(raw: Json[], player: number): TCmd[] {
    const parse = this.cb.parseCommand;
    if (!parse) return raw as unknown as TCmd[];
    const out: TCmd[] = [];
    for (const item of raw) {
      let cmd: TCmd | null = null;
      try {
        cmd = parse(item, player);
      } catch {
        cmd = null;
      }
      if (cmd !== null) out.push(cmd);
    }
    return out;
  }

  private applyControl(ctl: ControlCmd, turn: number, sender: number): void {
    if (ctl.k === 'pause') {
      if (this.isPaused === ctl.on) return;
      this.isPaused = ctl.on;
    } else {
      const value = clampSpeed(ctl.value);
      if (this.currentSpeed === value) return;
      this.currentSpeed = value;
    }
    this.events.emit({ type: 'control', paused: this.isPaused, speed: this.currentSpeed, turn, by: ctl.by ?? sender });
  }

  // -------------------------------------------------------------------- Siegeln

  /** Siegelt alle eigenen Züge bis `turn - 1 + inputDelay`. */
  private sealDue(): void {
    const limit = this.currentTurn - 1 + this.inputDelay;
    while (this.nextSeal <= limit) {
      this.seal(this.nextSeal);
      this.nextSeal++;
    }
  }

  private seal(turn: number): void {
    if (!this.activeAt(this.localId, turn)) return;
    const cmds: Json[] = [];
    let chars = 2;
    while (this.pendingLocal.length > 0 && cmds.length < LIMITS.commandsPerTurn) {
      const size = JSON.stringify(this.pendingLocal[0]).length + 1;
      if (cmds.length > 0 && chars + size > LIMITS.turnChars) break;
      chars += size;
      cmds.push(this.pendingLocal.shift() as Json);
    }
    const seal: Seal = { cmds };
    if (this.isHost && this.pendingCtl.length > 0) seal.ctl = this.pendingCtl.splice(0, LIMITS.controlsPerTurn);
    let row = this.inputs.get(turn);
    if (!row) {
      row = new Map();
      this.inputs.set(turn, row);
    }
    row.set(this.localId, seal);
    this.transport.send(seal.ctl ? { t: 'turn', turn, cmds, ctl: seal.ctl } : { t: 'turn', turn, cmds });
  }

  private requestControl(ctl: ControlCmd): void {
    if (this.currentStatus === 'ended' || this.currentStatus === 'idle') return;
    if (this.isHost) this.approveAndQueue(ctl, this.localId);
    else this.transport.send({ t: 'ctlReq', ctl });
  }

  private approveAndQueue(ctl: ControlCmd, from: number): void {
    let allowed = true;
    try {
      allowed = this.cb.approveControl?.(ctl, from) ?? true;
    } catch {
      allowed = false;
    }
    if (!allowed || this.pendingCtl.length >= LIMITS.controlsPerTurn * 4) return;
    this.pendingCtl.push(ctl.k === 'pause' ? { k: 'pause', on: ctl.on, by: from } : { k: 'speed', value: clampSpeed(ctl.value), by: from });
  }

  // ---------------------------------------------------------------------- Hashes

  private computeHash(): string {
    const state = this.currentState;
    const base = state === null ? '' : this.cb.hash(state);
    const control = `${this.currentTurn}|${this.isPaused ? 1 : 0}|${this.currentSpeed}|${this.step}|${this.activePlayers.join(',')}`;
    return hashString(`${base}|${control}`);
  }

  private reportHash(turn: number): void {
    let hash: string;
    try {
      hash = this.computeHash();
    } catch (err) {
      this.events.emit({ type: 'error', code: 'hash-failed', detail: err instanceof Error ? err.message : String(err) });
      return;
    }
    this.ownHashes.set(turn, hash);
    this.counters.lastHash = hash;
    this.counters.lastHashTurn = turn;
    this.transport.send({ t: 'hash', turn, hash });
    this.compareHashes(turn);
    if (this.ownHashes.size > HASH_HISTORY * 2) this.pruneHashes(turn - HASH_HISTORY);
  }

  private onHash(from: number, turn: number, hash: string): void {
    if (from === this.localId || !this.players.includes(from)) return;
    if (turn < this.currentTurn - HASH_HISTORY || turn > this.currentTurn + MAX_BUFFERED_TURNS) return;
    let row = this.peerHashes.get(turn);
    if (!row) {
      row = new Map();
      this.peerHashes.set(turn, row);
    }
    row.set(from, hash);
    if (this.currentStatus === 'running') this.compareHashes(turn);
  }

  private compareHashes(turn: number): void {
    const own = this.ownHashes.get(turn);
    const row = this.peerHashes.get(turn);
    if (own === undefined || !row) return;
    if (this.isHost) {
      // Der Host stellt nur fest und meldet; der Abgewichene fordert selbst den Snapshot an.
      for (const [player, hash] of row) {
        if (hash === own) {
          this.agreed.set(player, Math.max(this.agreed.get(player) ?? -1, turn));
          this.flagged.delete(player);
        } else if (!this.flagged.has(player)) {
          this.flagDesync(player, turn);
        }
      }
      return;
    }
    const hostHash = row.get(this.currentHost);
    if (hostHash === undefined) return;
    if (hostHash === own) {
      this.lastGoodTurn = Math.max(this.lastGoodTurn, turn);
      return;
    }
    this.counters.desyncs++;
    this.events.emit({ type: 'desync', player: this.localId, turn, lastGoodTurn: this.lastGoodTurn, local: true });
    this.beginResync('desync');
  }

  private flagDesync(player: number, turn: number): void {
    this.flagged.add(player);
    this.counters.desyncs++;
    const lastGood = this.agreed.get(player) ?? -1;
    this.events.emit({ type: 'desync', player, turn, lastGoodTurn: lastGood, local: false });
    this.transport.send({ t: 'desync', player, turn, lastGood });
  }

  private pruneHashes(before: number): void {
    for (const t of [...this.ownHashes.keys()]) if (t < before) this.ownHashes.delete(t);
    for (const t of [...this.peerHashes.keys()]) if (t < before) this.peerHashes.delete(t);
  }

  // -------------------------------------------------------- Aus- und Eintragen

  private addRosterChange(change: RosterChange): void {
    if (!this.players.includes(change.player)) return;
    if (this.roster.some((c) => c.seq === change.seq)) return;
    this.rosterSeq = Math.max(this.rosterSeq, change.seq);
    if (this.currentStatus === 'running' && change.turn < this.currentTurn) {
      // Darf nicht vorkommen: Der Zug ist hier schon gelaufen. Sicherheitshalber neu abgleichen.
      this.events.emit({ type: 'error', code: 'late-roster', detail: `${change.op} ${change.player} @${change.turn}` });
      if (!this.isHost) this.beginResync('gap');
      return;
    }
    let i = this.roster.length;
    while (i > 0 && (this.roster[i - 1].turn > change.turn || (this.roster[i - 1].turn === change.turn && this.roster[i - 1].seq > change.seq))) i--;
    this.roster.splice(i, 0, change);
    if (change.op === 'drop') {
      for (const [turn, row] of this.inputs) if (turn >= change.turn) row.delete(change.player);
    }
  }

  private lastKnownTurn(): number {
    let last = this.currentTurn;
    for (const t of this.inputs.keys()) if (t > last) last = t;
    for (const c of this.roster) if (c.turn > last) last = c.turn;
    return last;
  }

  /** Erster Zug ab jetzt, in dem der Spieler aktiv ist, aber noch kein Siegel von ihm vorliegt. */
  private firstUnsealed(player: number): number | null {
    const end = this.lastKnownTurn() + 1;
    for (let t = this.currentTurn; t <= end; t++) if (this.activeAt(player, t) && !this.hasSeal(player, t)) return t;
    return null;
  }

  private sendRosterChange(op: RosterOp, player: number, turn: number): void {
    const change: RosterChange = { op, player, turn, seq: this.rosterSeq + 1 };
    this.addRosterChange(change);
    this.transport.send({ t: 'roster', op, player, turn, seq: change.seq });
  }

  private scheduleDrop(player: number, gone: boolean): void {
    this.cancelDropTimer(player);
    if (gone || this.dropTimeoutMs === 0) {
      this.dropNow(player);
      return;
    }
    this.dropTimers.set(player, this.scheduler.setTimeout(() => {
      this.dropTimers.delete(player);
      this.dropNow(player);
    }, this.dropTimeoutMs));
  }

  private cancelDropTimer(player: number): void {
    const timer = this.dropTimers.get(player);
    if (timer === undefined) return;
    this.scheduler.clearTimeout(timer);
    this.dropTimers.delete(player);
  }

  /**
   * Trägt einen getrennten Spieler aus, wirksam mit dem ersten Zug, für den sein Siegel
   * fehlt. Weil das Relay nach der Trennung nichts mehr von ihm weiterreicht, haben alle
   * Teilnehmer dieselben Siegel von ihm – der Zug ist für alle derselbe.
   */
  private dropNow(player: number): void {
    if (!this.isHost || this.currentStatus !== 'running' || this.connected.get(player) === true) return;
    const turn = this.firstUnsealed(player);
    if (turn === null) return;
    this.sendRosterChange('drop', player, turn);
    this.pump();
  }

  private assumeHostDuties(): void {
    for (const p of this.players) {
      if (p !== this.localId && this.connected.get(p) === false && !this.dropTimers.has(p)) this.scheduleDrop(p, false);
    }
  }

  // ------------------------------------------------------------------ Snapshots

  private beginResync(reason: SnapshotReason): void {
    if (this.currentStatus === 'ended') return;
    if (this.isHost) {
      this.events.emit({ type: 'error', code: 'host-cannot-resync', detail: reason });
      return;
    }
    if (this.currentStatus === 'resync' && this.retryTimer !== null) return;
    this.stopTurnTimers();
    this.resyncReason = reason;
    this.assembly = null;
    this.setStatus('resync');
    const wait = reason === 'desync' ? this.lastResyncAt + this.minResyncIntervalMs - this.scheduler.now() : 0;
    if (wait > 0) {
      this.retryTimer = this.scheduler.setTimeout(() => {
        this.retryTimer = null;
        this.requestSnapshot();
      }, wait);
    } else {
      this.requestSnapshot();
    }
  }

  private requestSnapshot(): void {
    if (this.currentStatus !== 'resync') return;
    this.clearRetry();
    this.assembly = null;
    this.lastChunkAt = this.scheduler.now();
    this.transport.send({ t: 'snapReq', reason: this.resyncReason, turn: this.currentTurn });
    this.armRetry();
  }

  private armRetry(): void {
    this.retryTimer = this.scheduler.setTimeout(() => {
      this.retryTimer = null;
      if (this.currentStatus !== 'resync') return;
      if (this.scheduler.now() - this.lastChunkAt >= this.snapshotRetryMs) this.requestSnapshot();
      else this.armRetry();
    }, this.snapshotRetryMs);
  }

  private clearRetry(): void {
    if (this.retryTimer !== null) this.scheduler.clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  /** Host: Snapshot für einen Teilnehmer erzeugen und in Stücken senden. */
  private serveSnapshot(to: number, reason: SnapshotReason): void {
    const state = this.currentState;
    if (!this.isHost || state === null || this.currentStatus !== 'running') return;
    if (to === this.localId || !this.players.includes(to)) return;
    if (reason === 'desync' && !this.flagged.has(to)) this.flagDesync(to, Math.max(0, this.currentTurn - 1));
    this.cancelDropTimer(to);
    if ((reason === 'reconnect' || reason === 'join') && !this.activeAt(to, Number.MAX_SAFE_INTEGER)) {
      // Ausgetragen: wieder eintragen, frühestens mit dem nächsten Zug, den der Host
      // selbst noch nicht gesiegelt hat – den kann vorher niemand ausgeführt haben.
      let turn = this.nextSeal;
      for (const c of this.roster) if (c.player === to && c.turn > turn) turn = c.turn;
      this.sendRosterChange('join', to, turn);
    }
    let text: string;
    try {
      const inputs: SnapshotInput[] = [];
      for (const [turn, row] of this.inputs) {
        for (const [player, seal] of row) inputs.push(seal.ctl ? { turn, player, cmds: seal.cmds, ctl: seal.ctl } : { turn, player, cmds: seal.cmds });
      }
      const envelope: SnapshotEnvelope = {
        v: 1,
        turn: this.currentTurn,
        state: this.cb.serialize(state),
        hash: this.computeHash(),
        paused: this.isPaused,
        speed: this.currentSpeed,
        step: this.step,
        active: this.activePlayers,
        roster: this.roster.slice(),
        rosterSeq: this.rosterSeq,
        inputs,
        nextSeal: this.firstUnsealed(to) ?? this.nextSeal,
      };
      text = JSON.stringify(envelope);
    } catch (err) {
      this.events.emit({ type: 'error', code: 'snapshot-failed', detail: err instanceof Error ? err.message : String(err) });
      return;
    }
    const chunks: string[] = [];
    for (let i = 0; i < text.length; i += LIMITS.snapshotChunkChars) chunks.push(text.slice(i, i + LIMITS.snapshotChunkChars));
    if (chunks.length > LIMITS.snapshotChunks) {
      this.events.emit({ type: 'error', code: 'snapshot-too-large', detail: `${text.length} Zeichen` });
      return;
    }
    this.transferSeq = (this.transferSeq + 1) & 0x7fffffff;
    this.transfers.set(to, { id: this.transferSeq, chunks, next: 0 });
    this.agreed.delete(to);
    this.pumpTransfers();
    this.pump();
  }

  /** Sendet Snapshot-Stücke in kleinen Schüben, damit die Mengenbegrenzung des Relays nicht greift. */
  private pumpTransfers(): void {
    if (this.transferTimer !== null) return;
    let remaining = false;
    for (const [to, transfer] of this.transfers) {
      for (let i = 0; i < SNAPSHOT_BURST && transfer.next < transfer.chunks.length; i++) {
        this.transport.send({ t: 'snap', to, id: transfer.id, seq: transfer.next, total: transfer.chunks.length, data: transfer.chunks[transfer.next] });
        transfer.next++;
      }
      if (transfer.next >= transfer.chunks.length) this.transfers.delete(to);
      else remaining = true;
    }
    if (!remaining) return;
    this.transferTimer = this.scheduler.setTimeout(() => {
      this.transferTimer = null;
      this.pumpTransfers();
    }, SNAPSHOT_BURST_MS);
  }

  private cancelTransfer(player: number): void {
    this.transfers.delete(player);
  }

  private onSnapshotChunk(from: number, id: number, seq: number, total: number, data: string): void {
    if (this.currentStatus !== 'resync' || from !== this.currentHost) return;
    if (!this.assembly || this.assembly.id !== id) {
      if (seq !== 0) return;
      this.assembly = { id, total, parts: [] };
    }
    const assembly = this.assembly;
    if (assembly.total !== total || seq !== assembly.parts.length) {
      // Lücke oder Durcheinander: verwerfen und neu anfordern.
      this.requestSnapshot();
      return;
    }
    assembly.parts.push(data);
    this.lastChunkAt = this.scheduler.now();
    if (assembly.parts.length < total) return;
    this.assembly = null;
    const envelope = parseEnvelope(assembly.parts.join(''));
    if (!envelope) {
      this.events.emit({ type: 'error', code: 'snapshot-invalid', detail: `Übertragung ${id}` });
      this.requestSnapshot();
      return;
    }
    this.adopt(envelope);
  }

  private adopt(env: SnapshotEnvelope): void {
    let next: TState;
    try {
      next = this.cb.deserialize(env.state);
    } catch (err) {
      this.events.emit({ type: 'error', code: 'snapshot-invalid', detail: err instanceof Error ? err.message : String(err) });
      return; // Der Wiederholungszeitgeber fordert erneut an.
    }
    this.clearRetry();
    const previousTurn = this.currentTurn;
    const reason = this.resyncReason;
    // Nur wer die Verbindung nie verloren hat, weiß sicher, welche eigenen Siegel angekommen sind.
    const keepOwn = reason === 'desync' || reason === 'gap' || reason === 'manual';

    this.currentState = next;
    this.currentTurn = env.turn;
    this.isPaused = env.paused;
    this.currentSpeed = clampSpeed(env.speed);
    this.step = env.step;
    this.active = new Set(env.active.filter((p) => this.players.includes(p)));

    // Anstehende Aus-/Eintragungen: die des Snapshots plus alles, was seither direkt ankam.
    const live = this.roster;
    this.roster = [];
    for (const c of env.roster) this.insertRoster(c);
    for (const c of live) if (c.turn >= env.turn) this.insertRoster(c);
    this.rosterSeq = Math.max(this.rosterSeq, env.rosterSeq);

    // Siegel: alles vor dem Snapshot-Zug ist erledigt.
    const requeue: Json[] = [];
    for (const [turn, row] of [...this.inputs].sort((a, b) => a[0] - b[0])) {
      if (turn < env.turn) {
        this.inputs.delete(turn);
        continue;
      }
      if (keepOwn) continue;
      const own = row.get(this.localId);
      if (!own) continue;
      row.delete(this.localId);
      // Was der Host nie erhalten hat, wird erneut erteilt.
      if (turn >= env.nextSeal) requeue.push(...own.cmds);
    }
    for (const input of env.inputs) {
      if (input.turn < env.turn) continue;
      if (keepOwn && input.player === this.localId) continue;
      let row = this.inputs.get(input.turn);
      if (!row) {
        row = new Map();
        this.inputs.set(input.turn, row);
      }
      row.set(input.player, input.ctl ? { cmds: input.cmds, ctl: input.ctl } : { cmds: input.cmds });
    }
    // Gepufferte Siegel von Spielern, die im jeweiligen Zug gar nicht dabei sind, fallen weg.
    for (const [turn, row] of this.inputs) {
      for (const p of [...row.keys()]) if (!this.activeAt(p, turn)) row.delete(p);
      if (row.size === 0) this.inputs.delete(turn);
    }
    if (!keepOwn) {
      this.nextSeal = env.nextSeal;
      this.pendingLocal.unshift(...requeue);
    } else {
      this.nextSeal = Math.max(this.nextSeal, env.turn);
    }

    this.ownHashes.clear();
    this.pruneHashes(env.turn);
    this.lastGoodTurn = env.turn - 1;
    this.lastResyncAt = this.scheduler.now();
    this.counters.resyncs++;
    let hash = '';
    try {
      hash = this.computeHash();
    } catch {
      /* wird unten als Abweichung gemeldet */
    }
    if (hash !== env.hash) {
      // Der Zustand übersteht serialize/deserialize nicht unverändert – ein Fehler der Spielschicht.
      this.events.emit({ type: 'error', code: 'snapshot-hash', detail: `Zug ${env.turn}` });
    }
    this.events.emit({ type: 'resync', turn: env.turn, previousTurn, reason });
    this.resume();
  }

  private insertRoster(change: RosterChange): void {
    if (this.roster.some((c) => c.seq === change.seq)) return;
    let i = this.roster.length;
    while (i > 0 && (this.roster[i - 1].turn > change.turn || (this.roster[i - 1].turn === change.turn && this.roster[i - 1].seq > change.seq))) i--;
    this.roster.splice(i, 0, change);
    this.rosterSeq = Math.max(this.rosterSeq, change.seq);
  }

  // ----------------------------------------------------------------- Lebenslauf

  private resume(): void {
    this.setStatus('running');
    this.nextDue = this.scheduler.now();
    this.sealDue();
    this.pump();
  }

  private setStatus(status: SessionStatus): void {
    if (this.currentStatus === status) return;
    this.currentStatus = status;
    this.events.emit({ type: 'status', status });
  }

  private stopTurnTimers(): void {
    if (this.turnTimer !== null) this.scheduler.clearTimeout(this.turnTimer);
    this.turnTimer = null;
    this.clearStallTimers();
    if (this.stallSince !== null) {
      this.counters.stalledMs += this.scheduler.now() - this.stallSince;
      this.stallSince = null;
      if (this.stallAnnounced !== null) {
        this.stallAnnounced = null;
        this.events.emit({ type: 'stall', waitingFor: [], sinceMs: 0 });
      }
    }
  }

  private stopTimers(): void {
    this.stopTurnTimers();
    this.clearRetry();
    if (this.transferTimer !== null) this.scheduler.clearTimeout(this.transferTimer);
    this.transferTimer = null;
    for (const p of [...this.dropTimers.keys()]) this.cancelDropTimer(p);
  }

  private end(reason: string): void {
    if (this.currentStatus === 'ended') return;
    this.stopTimers();
    this.transfers.clear();
    for (const unsub of this.unsubs) unsub();
    this.unsubs = [];
    this.setStatus('ended');
    this.events.emit({ type: 'ended', reason });
  }
}

function clampSpeed(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(SPEED_MAX, Math.max(SPEED_MIN, value));
}
