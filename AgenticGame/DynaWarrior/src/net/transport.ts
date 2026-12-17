/**
 * Transportschicht: eine Verbindung zu einem Relay, das Nachrichten an die Mitspieler
 * verteilt. Zwei Umsetzungen:
 *
 * - `WebSocketTransport`: WebSocket zu `desktop/relay.cjs` (beim Host oder eigenständig).
 * - `LoopbackHub` / `LoopbackTransport`: Relay im Arbeitsspeicher mit einstellbarer
 *   Laufzeit und Schwankung. Tests nutzen es, und das Einzelspiel kann darüber denselben
 *   Lockstep-Pfad fahren wie der Mehrspielermodus.
 *
 * Zusage, auf die sich der Lockstep verlässt: Das Relay verarbeitet Nachrichten in einer
 * einzigen Reihenfolge, und jeder Empfänger sieht diese Reihenfolge (pro Verbindung
 * zuverlässig und geordnet). Eine spätere Steam-Anbindung muss dieselbe Zusage geben.
 */

import {
  LIMITS,
  MAX_PLAYERS,
  decodeClientMessage,
  decodeServerMessage,
  encodeMessage,
  type ByeReason,
  type ClientMessage,
  type LobbyState,
  type ServerMessage,
} from './protocol';
import { realScheduler, seededRandom, type Scheduler, type TimerHandle } from './scheduler';

export type TransportState = 'idle' | 'connecting' | 'open' | 'closed';
export type Unsubscribe = () => void;

export interface CloseInfo {
  code: number;
  reason: string;
  /** Wahr, wenn diese Seite geschlossen hat. */
  local: boolean;
}

export interface LatencyStats {
  /** Letzte gemessene Laufzeit hin und zurück zum Relay. */
  rttMs: number | null;
  /** Geglätteter Mittelwert. */
  avgRttMs: number | null;
  /** Geglättete Schwankung. */
  jitterMs: number | null;
  samples: number;
  /** Zuletzt gemeldete Laufzeiten aller Plätze (Index = Spieler-ID). */
  peerRttMs: (number | null)[];
  sent: number;
  received: number;
  /** Eingehende Nachrichten, die die Prüfung nicht bestanden haben. */
  rejected: number;
}

export interface Transport {
  readonly state: TransportState;
  /** Baut die Verbindung auf. Nach einem Abbruch erneut aufrufbar. */
  connect(): Promise<void>;
  close(reason?: string): void;
  /** Sendet eine Nachricht. Liefert `false`, wenn die Verbindung nicht offen ist. */
  send(msg: ClientMessage): boolean;
  onMessage(fn: (msg: ServerMessage) => void): Unsubscribe;
  onClose(fn: (info: CloseInfo) => void): Unsubscribe;
  stats(): LatencyStats;
}

export interface HeartbeatOptions {
  scheduler?: Scheduler;
  /** Abstand der Pings in ms; 0 schaltet sie ab. */
  pingIntervalMs?: number;
  /** Ohne Antwort in dieser Zeit gilt die Verbindung als tot; 0 schaltet die Prüfung ab. */
  pingTimeoutMs?: number;
}

const CLOSE_NORMAL = 1000;
const CLOSE_TIMEOUT = 4000;
const CLOSE_PROTOCOL = 4001;
const MAX_REJECTED = 32;

/** Gemeinsame Logik: Zuhörer, Prüfung eingehender Nachrichten, Ping und Statistik. */
abstract class BaseTransport implements Transport {
  protected readonly scheduler: Scheduler;
  private readonly pingIntervalMs: number;
  private readonly pingTimeoutMs: number;
  private messageListeners: ((msg: ServerMessage) => void)[] = [];
  private closeListeners: ((info: CloseInfo) => void)[] = [];
  private currentState: TransportState = 'idle';
  private pingTimer: TimerHandle = null;
  private pingSeq = 0;
  private pingSentAt = new Map<number, number>();
  private lastPongAt = 0;
  private readonly latency: LatencyStats = {
    rttMs: null, avgRttMs: null, jitterMs: null, samples: 0, peerRttMs: [], sent: 0, received: 0, rejected: 0,
  };

  constructor(options: HeartbeatOptions, defaults: { pingIntervalMs: number; pingTimeoutMs: number }) {
    this.scheduler = options.scheduler ?? realScheduler;
    this.pingIntervalMs = options.pingIntervalMs ?? defaults.pingIntervalMs;
    this.pingTimeoutMs = options.pingTimeoutMs ?? defaults.pingTimeoutMs;
  }

  get state(): TransportState {
    return this.currentState;
  }

  protected abstract openRaw(): Promise<void>;
  protected abstract sendRaw(text: string): boolean;
  protected abstract closeRaw(code: number, reason: string): void;

  async connect(): Promise<void> {
    if (this.currentState === 'open') return;
    if (this.currentState === 'connecting') throw new Error('Verbindungsaufbau läuft bereits');
    this.currentState = 'connecting';
    try {
      await this.openRaw();
    } catch (err) {
      if (this.currentState === 'connecting') this.currentState = 'closed';
      throw err;
    }
    if (this.currentState !== 'connecting') throw new Error('Verbindung wurde während des Aufbaus geschlossen');
    this.markOpen();
  }

  protected markOpen(): void {
    this.currentState = 'open';
    this.lastPongAt = this.scheduler.now();
    this.pingSentAt.clear();
    if (this.pingTimer !== null) this.scheduler.clearTimeout(this.pingTimer);
    this.pingTimer = null;
    this.armPing();
  }

  close(reason: string = 'closed'): void {
    if (this.currentState === 'closed' || this.currentState === 'idle') return;
    this.closeRaw(CLOSE_NORMAL, reason);
    this.finish({ code: CLOSE_NORMAL, reason, local: true });
  }

  send(msg: ClientMessage): boolean {
    if (this.currentState !== 'open') return false;
    let text: string;
    try {
      text = encodeMessage(msg);
    } catch {
      return false;
    }
    if (!this.sendRaw(text)) return false;
    this.latency.sent++;
    return true;
  }

  onMessage(fn: (msg: ServerMessage) => void): Unsubscribe {
    this.messageListeners.push(fn);
    return () => {
      this.messageListeners = this.messageListeners.filter((l) => l !== fn);
    };
  }

  onClose(fn: (info: CloseInfo) => void): Unsubscribe {
    this.closeListeners.push(fn);
    return () => {
      this.closeListeners = this.closeListeners.filter((l) => l !== fn);
    };
  }

  stats(): LatencyStats {
    return { ...this.latency, peerRttMs: this.latency.peerRttMs.slice() };
  }

  /** Von der Umsetzung aufgerufen: rohe eingehende Nachricht. */
  protected handleRaw(raw: unknown): void {
    if (this.currentState !== 'open') return;
    const decoded = decodeServerMessage(raw);
    if (!decoded.ok) {
      if (++this.latency.rejected > MAX_REJECTED) this.abort(CLOSE_PROTOCOL, 'protocol');
      return;
    }
    this.latency.received++;
    const msg = decoded.msg;
    if (msg.t === 'pong') {
      this.handlePong(msg.n, msg.rtts);
      return;
    }
    for (const l of this.messageListeners.slice()) l(msg);
  }

  /** Von der Umsetzung aufgerufen: Die Gegenseite oder das Netz hat geschlossen. */
  protected handleClosed(code: number, reason: string): void {
    this.finish({ code, reason, local: false });
  }

  protected abort(code: number, reason: string): void {
    if (this.currentState === 'closed' || this.currentState === 'idle') return;
    this.closeRaw(code, reason);
    this.finish({ code, reason, local: true });
  }

  private finish(info: CloseInfo): void {
    if (this.currentState === 'closed' || this.currentState === 'idle') return;
    const wasOpen = this.currentState === 'open';
    this.currentState = 'closed';
    if (this.pingTimer !== null) this.scheduler.clearTimeout(this.pingTimer);
    this.pingTimer = null;
    if (!wasOpen) return;
    for (const l of this.closeListeners.slice()) l(info);
  }

  private armPing(): void {
    if (this.pingIntervalMs <= 0) return;
    this.pingTimer = this.scheduler.setTimeout(() => {
      this.pingTimer = null;
      if (this.currentState !== 'open') return;
      const now = this.scheduler.now();
      if (this.pingTimeoutMs > 0 && now - this.lastPongAt > this.pingTimeoutMs) {
        this.abort(CLOSE_TIMEOUT, 'timeout');
        return;
      }
      const n = this.pingSeq = (this.pingSeq + 1) & 0x7fffffff;
      this.pingSentAt.set(n, now);
      if (this.pingSentAt.size > 16) {
        const oldest = this.pingSentAt.keys().next().value;
        if (oldest !== undefined) this.pingSentAt.delete(oldest);
      }
      const rtt = this.latency.avgRttMs;
      this.send(rtt === null ? { t: 'ping', n } : { t: 'ping', n, rtt: Math.min(600000, Math.round(rtt)) });
      this.armPing();
    }, this.pingIntervalMs);
  }

  private handlePong(n: number, rtts: (number | null)[]): void {
    const now = this.scheduler.now();
    this.lastPongAt = now;
    this.latency.peerRttMs = rtts.slice(0, MAX_PLAYERS);
    const sentAt = this.pingSentAt.get(n);
    if (sentAt === undefined) return;
    this.pingSentAt.delete(n);
    const rtt = Math.max(0, now - sentAt);
    const s = this.latency;
    if (s.avgRttMs === null) {
      s.avgRttMs = rtt;
      s.jitterMs = 0;
    } else {
      s.jitterMs = (s.jitterMs ?? 0) * 0.75 + Math.abs(rtt - s.avgRttMs) * 0.25;
      s.avgRttMs = s.avgRttMs * 0.8 + rtt * 0.2;
    }
    s.rttMs = rtt;
    s.samples++;
  }
}

// --------------------------------------------------------------------- WebSocket

/** Ausschnitt der WebSocket-Schnittstelle, den der Transport braucht. */
interface SocketLike {
  readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface WebSocketTransportOptions extends HeartbeatOptions {
  connectTimeoutMs?: number;
  /** Eigene WebSocket-Klasse (Tests, Node ohne globales WebSocket). */
  webSocketCtor?: new (url: string) => unknown;
}

export class WebSocketTransport extends BaseTransport {
  private socket: SocketLike | null = null;
  private readonly connectTimeoutMs: number;
  private readonly ctor: (new (url: string) => unknown) | undefined;

  constructor(readonly url: string, options: WebSocketTransportOptions = {}) {
    super(options, { pingIntervalMs: 2000, pingTimeoutMs: 12000 });
    this.connectTimeoutMs = options.connectTimeoutMs ?? 8000;
    this.ctor = options.webSocketCtor;
  }

  protected openRaw(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const Ctor = this.ctor ?? (globalThis as { WebSocket?: new (url: string) => unknown }).WebSocket;
      if (!Ctor) {
        reject(new Error('WebSocket steht in dieser Umgebung nicht zur Verfügung'));
        return;
      }
      let socket: SocketLike;
      try {
        socket = new Ctor(this.url) as SocketLike;
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      this.socket = socket;
      let settled = false;
      const timer = this.scheduler.setTimeout(() => fail(new Error('Zeitüberschreitung beim Verbindungsaufbau')), this.connectTimeoutMs);
      const fail = (err: Error): void => {
        if (settled) return;
        settled = true;
        this.scheduler.clearTimeout(timer);
        this.detach(socket);
        try {
          socket.close();
        } catch {
          /* schon zu */
        }
        reject(err);
      };
      socket.onopen = () => {
        if (settled) return;
        settled = true;
        this.scheduler.clearTimeout(timer);
        resolve();
      };
      socket.onmessage = (event) => {
        if (this.socket === socket) this.handleRaw(event.data);
      };
      socket.onerror = () => fail(new Error(`Keine Verbindung zu ${this.url}`));
      socket.onclose = (event) => {
        if (!settled) {
          fail(new Error(`Keine Verbindung zu ${this.url}`));
          return;
        }
        if (this.socket !== socket) return;
        this.detach(socket);
        this.handleClosed(event.code ?? 1006, event.reason ?? '');
      };
    });
  }

  protected sendRaw(text: string): boolean {
    const socket = this.socket;
    if (!socket || socket.readyState !== 1) return false;
    try {
      socket.send(text);
      return true;
    } catch {
      return false;
    }
  }

  protected closeRaw(code: number, reason: string): void {
    const socket = this.socket;
    if (!socket) return;
    this.detach(socket);
    try {
      socket.close(code, reason.slice(0, 100));
    } catch {
      /* schon zu */
    }
  }

  private detach(socket: SocketLike): void {
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    socket.onerror = null;
    if (this.socket === socket) this.socket = null;
  }
}

// ---------------------------------------------------------------------- Loopback

export interface LoopbackLinkOptions {
  /** Laufzeit einer Strecke (Client ↔ Hub) in ms. */
  latencyMs?: number;
  /** Zufälliger Aufschlag je Nachricht, 0..jitterMs. */
  jitterMs?: number;
}

export interface LoopbackHubOptions extends LoopbackLinkOptions {
  scheduler?: Scheduler;
  /** Startwert für die Schwankung; gleiche Werte ergeben gleiche Abläufe. */
  seed?: number;
  /** Host der Runde (Standard: niedrigste verbundene ID). */
  hostId?: number;
}

/** Warteschlange, die Einträge frühestens nach ihrer Laufzeit und immer in Reihenfolge ausliefert. */
class DelayQueue {
  private items: { due: number; run: () => void }[] = [];
  private lastDue = 0;
  private timer: TimerHandle = null;

  constructor(private readonly scheduler: Scheduler) {}

  push(delayMs: number, run: () => void): void {
    const due = Math.max(this.lastDue, this.scheduler.now() + Math.max(0, delayMs));
    this.lastDue = due;
    this.items.push({ due, run });
    if (this.timer === null) this.arm();
  }

  clear(): void {
    this.items = [];
    if (this.timer !== null) this.scheduler.clearTimeout(this.timer);
    this.timer = null;
  }

  private arm(): void {
    const head = this.items[0];
    if (!head) return;
    this.timer = this.scheduler.setTimeout(() => {
      this.timer = null;
      const now = this.scheduler.now();
      while (this.items.length > 0 && this.items[0].due <= now) {
        const item = this.items.shift();
        item?.run();
      }
      if (this.timer === null) this.arm();
    }, Math.max(0, head.due - this.scheduler.now()));
  }
}

interface HubPeer {
  id: number;
  transport: LoopbackTransport;
  connected: boolean;
  everConnected: boolean;
  latencyMs: number;
  jitterMs: number;
  up: DelayQueue;
  down: DelayQueue;
  /** Zurückgehaltene ausgehende Nachrichten, solange der Peer "hängt". */
  held: string[] | null;
  rtt: number | null;
}

/**
 * Relay im Arbeitsspeicher. Verhält sich während einer Partie wie `desktop/relay.cjs`:
 * setzt `from`, verteilt Züge und Hashes an die anderen, leitet Snapshot- und
 * Steueranfragen an den Host, meldet Verbindungswechsel und bestimmt bei Bedarf einen
 * neuen Host. Eine Lobby kennt es nicht – Sitzungen werden direkt mit der Spielerliste
 * angelegt.
 */
export class LoopbackHub {
  readonly scheduler: Scheduler;
  private readonly peers = new Map<number, HubPeer>();
  private readonly random: () => number;
  private readonly defaultLatencyMs: number;
  private readonly defaultJitterMs: number;
  private host: number;
  private turnSeen = -1;
  private readonly lastTurn = new Map<number, number>();

  constructor(options: LoopbackHubOptions = {}) {
    this.scheduler = options.scheduler ?? realScheduler;
    this.random = seededRandom(options.seed ?? 1);
    this.defaultLatencyMs = options.latencyMs ?? 0;
    this.defaultJitterMs = options.jitterMs ?? 0;
    this.host = options.hostId ?? -1;
  }

  get hostId(): number {
    return this.host;
  }

  /** Höchste Zugnummer, die durch den Hub gelaufen ist. */
  get highestTurn(): number {
    return this.turnSeen;
  }

  createTransport(playerId: number, link: LoopbackLinkOptions = {}, heartbeat: HeartbeatOptions = {}): LoopbackTransport {
    if (!Number.isInteger(playerId) || playerId < 0 || playerId >= MAX_PLAYERS) throw new RangeError(`Ungültige Spieler-ID ${playerId}`);
    if (this.peers.has(playerId)) throw new Error(`Spieler ${playerId} hat bereits einen Transport`);
    const transport = new LoopbackTransport(this, playerId, { scheduler: this.scheduler, ...heartbeat });
    this.peers.set(playerId, {
      id: playerId,
      transport,
      connected: false,
      everConnected: false,
      latencyMs: link.latencyMs ?? this.defaultLatencyMs,
      jitterMs: link.jitterMs ?? this.defaultJitterMs,
      up: new DelayQueue(this.scheduler),
      down: new DelayQueue(this.scheduler),
      held: null,
      rtt: null,
    });
    return transport;
  }

  /** Ändert Laufzeit und Schwankung einer Strecke im laufenden Betrieb. */
  setLink(playerId: number, link: LoopbackLinkOptions): void {
    const peer = this.peers.get(playerId);
    if (!peer) return;
    if (link.latencyMs !== undefined) peer.latencyMs = link.latencyMs;
    if (link.jitterMs !== undefined) peer.jitterMs = link.jitterMs;
  }

  /**
   * Hält die ausgehenden Nachrichten eines Peers zurück (`true`) oder gibt sie in
   * ursprünglicher Reihenfolge frei (`false`). Simuliert einen hängenden Mitspieler.
   */
  hold(playerId: number, on: boolean): void {
    const peer = this.peers.get(playerId);
    if (!peer) return;
    if (on) {
      peer.held ??= [];
      return;
    }
    const held = peer.held;
    peer.held = null;
    if (held && peer.connected) for (const text of held) this.enqueueUp(peer, text);
  }

  /** Trennt einen Peer gewaltsam. Unterwegs befindliche Nachrichten von ihm und an ihn gehen verloren. */
  disconnect(playerId: number, options: { gone?: boolean; reason?: ByeReason } = {}): void {
    const peer = this.peers.get(playerId);
    if (!peer || !peer.connected) return;
    this.detach(peer, options.gone === true);
    peer.transport.hubClosed(4002, options.reason ?? 'timeout');
  }

  // -- Aufrufe aus LoopbackTransport

  /** @internal */
  attach(playerId: number): void {
    const peer = this.peers.get(playerId);
    if (!peer || peer.connected) return;
    const reconnect = peer.everConnected;
    peer.connected = true;
    peer.everConnected = true;
    if (this.host < 0 || !this.peers.get(this.host)?.connected) this.pickHost();
    if (!reconnect) return;
    this.deliver(peer, { t: 'welcome', playerId, hostId: this.host, token: 'loopback-token', phase: 'game', turn: this.turnSeen, lobby: this.lobbyState() });
    this.broadcast({ t: 'peer', player: playerId, connected: true, gone: false }, playerId);
  }

  /** @internal */
  closedByPeer(playerId: number): void {
    const peer = this.peers.get(playerId);
    if (peer && peer.connected) this.detach(peer, false);
  }

  /** @internal */
  fromPeer(playerId: number, text: string): boolean {
    const peer = this.peers.get(playerId);
    if (!peer || !peer.connected) return false;
    if (peer.held) peer.held.push(text);
    else this.enqueueUp(peer, text);
    return true;
  }

  // -- Innenleben

  private delay(peer: HubPeer): number {
    return peer.latencyMs + (peer.jitterMs > 0 ? this.random() * peer.jitterMs : 0);
  }

  private enqueueUp(peer: HubPeer, text: string): void {
    peer.up.push(this.delay(peer), () => this.route(peer, text));
  }

  private deliver(peer: HubPeer, msg: ServerMessage): void {
    if (!peer.connected) return;
    // Wie auf dem Draht: als Text übertragen, der Empfänger prüft selbst.
    const text = JSON.stringify(msg);
    peer.down.push(this.delay(peer), () => peer.transport.hubMessage(text));
  }

  private broadcast(msg: ServerMessage, except: number): void {
    for (const peer of this.sortedPeers()) if (peer.id !== except) this.deliver(peer, msg);
  }

  private sortedPeers(): HubPeer[] {
    return [...this.peers.values()].sort((a, b) => a.id - b.id);
  }

  private detach(peer: HubPeer, gone: boolean): void {
    peer.connected = false;
    peer.held = null;
    peer.up.clear();
    peer.down.clear();
    this.broadcast({ t: 'peer', player: peer.id, connected: false, gone }, peer.id);
    if (peer.id === this.host) this.pickHost();
  }

  /** Neuer Host: der verbundene Peer mit dem jüngsten Zug, bei Gleichstand die kleinste ID. */
  private pickHost(): void {
    let best: HubPeer | null = null;
    for (const peer of this.sortedPeers()) {
      if (!peer.connected) continue;
      if (!best || (this.lastTurn.get(peer.id) ?? -1) > (this.lastTurn.get(best.id) ?? -1)) best = peer;
    }
    if (!best || best.id === this.host) return;
    this.host = best.id;
    this.broadcast({ t: 'host', hostId: this.host }, -1);
  }

  private lobbyState(): LobbyState {
    const slots: LobbyState['slots'] = [];
    for (let id = 0; id < MAX_PLAYERS; id++) {
      const peer = this.peers.get(id);
      slots.push(peer ? { id, name: `Player ${id + 1}`, faction: null, ready: true, connected: peer.connected, setup: {}, rtt: peer.rtt } : null);
    }
    return { phase: 'game', hostId: this.host, maxPlayers: MAX_PLAYERS, slots, setup: {} };
  }

  private route(peer: HubPeer, text: string): void {
    if (!peer.connected || text.length > LIMITS.frameChars) return;
    const decoded = decodeClientMessage(text);
    if (!decoded.ok) return;
    const msg = decoded.msg;
    const from = peer.id;
    const isHost = from === this.host;
    switch (msg.t) {
      case 'ping': {
        if (msg.rtt !== undefined) peer.rtt = msg.rtt;
        const rtts: (number | null)[] = [];
        for (let id = 0; id < MAX_PLAYERS; id++) rtts.push(this.peers.get(id)?.rtt ?? null);
        this.deliver(peer, { t: 'pong', n: msg.n, rtts });
        return;
      }
      case 'chat':
        this.broadcast({ ...msg, from }, -1);
        return;
      case 'turn': {
        this.turnSeen = Math.max(this.turnSeen, msg.turn);
        this.lastTurn.set(from, Math.max(this.lastTurn.get(from) ?? -1, msg.turn));
        // Steuerbefehle gelten nur vom Host.
        const out = isHost || msg.ctl === undefined ? msg : { t: msg.t, turn: msg.turn, cmds: msg.cmds };
        this.broadcast({ ...out, from }, from);
        return;
      }
      case 'hash':
        this.broadcast({ ...msg, from }, from);
        return;
      case 'desync':
      case 'roster':
        if (isHost) this.broadcast({ ...msg, from }, from);
        return;
      case 'snapReq':
      case 'ctlReq': {
        const host = this.peers.get(this.host);
        if (host && !isHost) this.deliver(host, { ...msg, from });
        return;
      }
      case 'snap': {
        const target = this.peers.get(msg.to);
        if (isHost && target && target.id !== from) this.deliver(target, { ...msg, from });
        return;
      }
      case 'leave':
        this.detach(peer, true);
        peer.transport.hubClosed(1000, 'left');
        return;
      case 'kick': {
        const target = this.peers.get(msg.player);
        if (!isHost || !target || !target.connected || target.id === from) return;
        this.detach(target, true);
        target.transport.hubClosed(4003, 'kicked');
        return;
      }
      default:
        // hello, lobbyPlayer, lobbySetup, start: Der Hub kennt keine Lobby.
        return;
    }
  }
}

export class LoopbackTransport extends BaseTransport {
  constructor(private readonly hub: LoopbackHub, readonly playerId: number, options: HeartbeatOptions = {}) {
    super(options, { pingIntervalMs: 2000, pingTimeoutMs: 0 });
  }

  /**
   * Anders als ein echter Transport ist die Verbindung schon offen, wenn `connect()`
   * zurückkehrt – das Promise ist nur der Schnittstelle wegen da.
   */
  override connect(): Promise<void> {
    if (this.state !== 'open') {
      this.hub.attach(this.playerId);
      this.markOpen();
    }
    return Promise.resolve();
  }

  protected openRaw(): Promise<void> {
    return Promise.resolve();
  }

  protected sendRaw(text: string): boolean {
    return this.hub.fromPeer(this.playerId, text);
  }

  protected closeRaw(): void {
    this.hub.closedByPeer(this.playerId);
  }

  /** @internal */
  hubMessage(text: string): void {
    this.handleRaw(text);
  }

  /** @internal */
  hubClosed(code: number, reason: string): void {
    this.handleClosed(code, reason);
  }
}
