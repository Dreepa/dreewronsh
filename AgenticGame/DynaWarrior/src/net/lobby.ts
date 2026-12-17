/**
 * Lobby aus Sicht eines Clients: beitreten, Plätze, Bereitschaft, Einstellungen, Chat,
 * Start. Reines Modell ohne DOM – die Oberfläche abonniert Ereignisse und ruft Methoden.
 *
 * Maßgeblich ist immer der Zustand, den das Relay verteilt. Methoden wie `setReady`
 * schicken nur eine Bitte; die Änderung erscheint erst mit dem nächsten `change`.
 */

import { LockstepSession, type LockstepOptions } from './lockstep';
import {
  LIMITS,
  PROTOCOL_VERSION,
  sanitizeName,
  sanitizeText,
  type ByeReason,
  type JsonObject,
  type LobbySlot,
  type LobbyState,
  type RejectReason,
  type ServerMessage,
  type StartPlayer,
} from './protocol';
import { Signal, realScheduler, type Scheduler, type TimerHandle } from './scheduler';
import type { Transport, Unsubscribe } from './transport';

export type LobbyStatus = 'idle' | 'connecting' | 'lobby' | 'game' | 'closed';

export interface ChatEntry {
  from: number;
  name: string;
  text: string;
  /** Empfangszeit (nur für die Anzeige). */
  at: number;
}

export interface LobbyView {
  status: LobbyStatus;
  localId: number;
  hostId: number;
  isHost: boolean;
  maxPlayers: number;
  slots: (LobbySlot | null)[];
  /** Spieleinstellungen des Hosts (undurchsichtig). */
  setup: JsonObject;
  /** Alle anwesenden Mitspieler außer dem Host sind bereit. */
  allReady: boolean;
  /** Der lokale Spieler ist Host und darf starten. */
  canStart: boolean;
}

export interface StartInfo {
  setup: JsonObject;
  seed: number;
  players: StartPlayer[];
  hostId: number;
  localId: number;
  /** Wahr beim Wiedereinstieg in eine laufende Partie: Der Zustand kommt per Snapshot. */
  resumed: boolean;
}

export type LobbyFailure = RejectReason | 'timeout' | 'connection';

export class LobbyError extends Error {
  constructor(readonly reason: LobbyFailure, detail?: string) {
    super(detail ? `${reason}: ${detail}` : reason);
    this.name = 'LobbyError';
  }
}

export type LobbyEvent =
  | { type: 'change'; view: LobbyView }
  | { type: 'chat'; entry: ChatEntry }
  | { type: 'start'; start: StartInfo }
  /** Der Host hat die Partie beendet: wieder in der Lobby, mit denselben Plätzen. Die Sitzung der Partie ist damit vorbei. */
  | { type: 'reopen' }
  /** Das Relay hat eine Bitte abgelehnt (z. B. `not-ready`, `faction-taken`, `not-host`). */
  | { type: 'error'; code: string; detail: string }
  /** Verbindung beendet. `reason`: Grund des Relays oder `connection-lost`. */
  | { type: 'closed'; reason: ByeReason | 'connection-lost' | 'left' };

export interface LobbyOptions {
  transport: Transport;
  name: string;
  /** Kennung des Spielstands der Regeln; nur gleiche Kennungen dürfen zusammen spielen. */
  build: string;
  /** Vom Desktop-Host erzeugter Schlüssel, der den lokalen Spieler als Host ausweist. */
  hostKey?: string;
  /** Wiedereinstieg in einen Platz einer laufenden Partie. */
  resume?: { playerId: number; token: string };
  helloTimeoutMs?: number;
  scheduler?: Scheduler;
}

const CHAT_LOG_LIMIT = 200;
const EARLY_BUFFER_LIMIT = 8192;

type SessionInit<TState, TCmd> = Omit<LockstepOptions<TState, TCmd>, 'transport' | 'localId' | 'players' | 'hostId'>;

export class Lobby {
  readonly transport: Transport;
  private readonly scheduler: Scheduler;
  private readonly build: string;
  private readonly hostKey: string | undefined;
  private readonly helloTimeoutMs: number;
  private readonly events = new Signal<LobbyEvent>();
  private name: string;
  private resume: { playerId: number; token: string } | undefined;
  private status: LobbyStatus = 'idle';
  private localId = -1;
  private state: LobbyState | null = null;
  private chatLog: ChatEntry[] = [];
  private start_: StartInfo | null = null;
  private pending: { resolve: (view: LobbyView) => void; reject: (err: LobbyError) => void; timer: TimerHandle } | null = null;
  /** Nachrichten der Partie, die vor dem Anlegen der Sitzung eintreffen. */
  private early: ServerMessage[] | null = null;
  private unsubs: Unsubscribe[] = [];

  constructor(options: LobbyOptions) {
    this.transport = options.transport;
    this.scheduler = options.scheduler ?? realScheduler;
    this.name = sanitizeName(options.name) ?? 'Player';
    this.build = options.build;
    this.hostKey = options.hostKey;
    this.resume = options.resume;
    this.helloTimeoutMs = options.helloTimeoutMs ?? 8000;
    this.unsubs.push(
      this.transport.onMessage((msg) => this.receive(msg)),
      this.transport.onClose(() => this.onClosed('connection-lost')),
    );
  }

  // ------------------------------------------------------------------ Abfragen

  get view(): LobbyView {
    const state = this.state;
    const slots = state ? state.slots.map((s) => (s ? { ...s } : null)) : [];
    const hostId = state?.hostId ?? -1;
    const isHost = this.localId >= 0 && hostId === this.localId;
    const others = slots.filter((s): s is LobbySlot => s !== null && s.id !== hostId && s.connected);
    const allReady = others.every((s) => s.ready);
    return {
      status: this.status,
      localId: this.localId,
      hostId,
      isHost,
      maxPlayers: state?.maxPlayers ?? 0,
      slots,
      setup: state?.setup ?? {},
      allReady,
      canStart: isHost && this.status === 'lobby' && allReady,
    };
  }

  get chat(): readonly ChatEntry[] {
    return this.chatLog;
  }

  /** Daten des Spielstarts, sobald die Partie läuft. */
  get startInfo(): StartInfo | null {
    return this.start_;
  }

  /** Zum Aufbewahren (z. B. sessionStorage), um nach einem Neustart wieder einzusteigen. */
  get resumeInfo(): { playerId: number; token: string } | null {
    return this.resume ? { ...this.resume } : null;
  }

  get localSlot(): LobbySlot | null {
    return this.state?.slots[this.localId] ?? null;
  }

  on(fn: (event: LobbyEvent) => void): Unsubscribe {
    return this.events.on(fn);
  }

  // ---------------------------------------------------------------- Verbindung

  /**
   * Verbindet und meldet sich an. Löst mit der ersten Lobby-Ansicht auf oder scheitert
   * mit einem `LobbyError` (`reason`: Ablehnungsgrund des Relays, `timeout`, `connection`).
   */
  join(): Promise<LobbyView> {
    if (this.status === 'connecting') return Promise.reject(new LobbyError('connection', 'Anmeldung läuft bereits'));
    if (this.status === 'lobby' || this.status === 'game') return Promise.resolve(this.view);
    this.status = 'connecting';
    this.emitChange();
    return new Promise<LobbyView>((resolve, reject) => {
      const timer = this.scheduler.setTimeout(() => {
        this.failJoin(new LobbyError('timeout'));
        this.transport.close('timeout');
      }, this.helloTimeoutMs);
      this.pending = { resolve, reject, timer };
      this.transport.connect().then(
        () => {
          if (!this.pending) return;
          const sent = this.transport.send({
            t: 'hello',
            protocol: PROTOCOL_VERSION,
            build: this.build,
            name: this.name,
            ...(this.hostKey ? { hostKey: this.hostKey } : {}),
            ...(this.resume ? { resume: this.resume } : {}),
          });
          if (!sent) this.failJoin(new LobbyError('connection'));
        },
        (err: unknown) => this.failJoin(new LobbyError('connection', err instanceof Error ? err.message : String(err))),
      );
    });
  }

  /** Nach einem Verbindungsabbruch während der Partie: neu verbinden und den Platz wieder einnehmen. */
  reconnect(): Promise<LobbyView> {
    if (!this.resume) return Promise.reject(new LobbyError('bad-token', 'Kein Platz zum Wiedereinstieg bekannt'));
    if (this.status === 'lobby' || this.status === 'game') return Promise.resolve(this.view);
    return this.join();
  }

  /** Verlässt Lobby oder Partie und schließt die Verbindung. */
  leave(): void {
    if (this.status === 'closed' || this.status === 'idle') return;
    this.transport.send({ t: 'leave' });
    this.resume = undefined;
    this.onClosed('left');
    this.transport.close('left');
  }

  /** Gibt Zuhörer frei. Die Verbindung bleibt, wie sie ist. */
  dispose(): void {
    for (const unsub of this.unsubs) unsub();
    this.unsubs = [];
    this.clearPending();
    this.events.clear();
  }

  // ------------------------------------------------------------------- Bitten

  setReady(ready: boolean): boolean {
    return this.inLobby() && this.transport.send({ t: 'lobbyPlayer', ready });
  }

  setFaction(faction: string | null): boolean {
    return this.inLobby() && this.transport.send({ t: 'lobbyPlayer', faction });
  }

  /** Eigene Einstellungen (z. B. Doktrin); für das Netz undurchsichtig. */
  setPlayerSetup(setup: JsonObject): boolean {
    return this.inLobby() && this.transport.send({ t: 'lobbyPlayer', setup });
  }

  setName(name: string): boolean {
    const clean = sanitizeName(name);
    if (clean === null || !this.inLobby()) return false;
    this.name = clean;
    return this.transport.send({ t: 'lobbyPlayer', name: clean });
  }

  /** Nur Host: Spieleinstellungen (Schwierigkeit usw.); für das Netz undurchsichtig. */
  setSetup(setup: JsonObject): boolean {
    return this.inLobby() && this.view.isHost && this.transport.send({ t: 'lobbySetup', setup });
  }

  /** Nur Host: einen Spieler entfernen (auch während der Partie). */
  kick(playerId: number): boolean {
    return this.view.isHost && playerId !== this.localId && this.transport.send({ t: 'kick', player: playerId });
  }

  /**
   * Nur Host, nur während der Partie: zurück in die Lobby. Alle verbundenen Spieler behalten
   * ihre Plätze; es gilt erst, wenn das Relay es mit `reopen` für alle bestätigt.
   */
  reopen(): boolean {
    return this.status === 'game' && this.view.isHost && this.transport.send({ t: 'reopen' });
  }

  sendChat(text: string): boolean {
    const clean = sanitizeText(text, LIMITS.chatLength);
    if (clean === null || (this.status !== 'lobby' && this.status !== 'game')) return false;
    return this.transport.send({ t: 'chat', text: clean });
  }

  /**
   * Nur Host: startet die Partie mit den aktuellen Einstellungen. Ohne Angabe wird ein
   * zufälliger Seed gewürfelt; er geht an alle und ist damit für alle gleich.
   */
  start(seed: number = randomSeed()): boolean {
    const view = this.view;
    if (!view.canStart) return false;
    return this.transport.send({ t: 'start', setup: view.setup, seed: Math.abs(Math.trunc(seed)) % (LIMITS.maxSeed + 1) });
  }

  /**
   * Legt die Lockstep-Sitzung für die gestartete Partie an und reicht ihr alle Nachrichten
   * nach, die seit dem Start schon eingetroffen sind. Danach `session.start()` aufrufen.
   */
  createSession<TState, TCmd>(init: SessionInit<TState, TCmd>): LockstepSession<TState, TCmd> {
    const start = this.start_;
    if (!start) throw new Error('Die Partie hat noch nicht begonnen');
    const session = new LockstepSession<TState, TCmd>({
      ...init,
      transport: this.transport,
      localId: start.localId,
      players: start.players.map((p) => p.id),
      hostId: this.state && this.state.hostId >= 0 ? this.state.hostId : start.hostId,
    });
    const early = this.early ?? [];
    this.early = null;
    for (const msg of early) session.receive(msg);
    return session;
  }

  // ------------------------------------------------------------------- Eingang

  private inLobby(): boolean {
    return this.status === 'lobby';
  }

  private receive(msg: ServerMessage): void {
    switch (msg.t) {
      case 'welcome': {
        this.localId = msg.playerId;
        this.resume = { playerId: msg.playerId, token: msg.token };
        this.state = msg.lobby;
        this.status = msg.phase === 'game' ? 'game' : 'lobby';
        if (msg.phase === 'lobby') {
          this.start_ = null;
          this.early = null;
        }
        const pending = this.pending;
        this.clearPending();
        this.emitChange();
        pending?.resolve(this.view);
        break;
      }
      case 'reject':
        this.failJoin(new LobbyError(msg.reason, msg.detail));
        this.transport.close('rejected');
        break;
      case 'lobby': {
        // Eine Partie, die laut Relay wieder Lobby ist, endet auch ohne `reopen` (z. B. verpasst).
        const back = this.status === 'game' && msg.state.phase === 'lobby';
        this.state = msg.state;
        if (back) this.backToLobby();
        else {
          if (this.status === 'lobby' || this.status === 'game') this.status = msg.state.phase === 'game' ? 'game' : 'lobby';
          this.emitChange();
        }
        break;
      }
      case 'reopen':
        if (this.status !== 'game') break;
        if (this.state) {
          // Die genaue Lobby folgt gleich; bis dahin gilt: niemand ist bereit.
          this.state = { ...this.state, phase: 'lobby', slots: this.state.slots.map((s) => (s && s.connected ? { ...s, ready: false } : null)) };
        }
        this.backToLobby();
        break;
      case 'host':
        if (this.state) {
          this.state = { ...this.state, hostId: msg.hostId };
          this.emitChange();
        }
        this.buffer(msg);
        break;
      case 'chat': {
        const entry: ChatEntry = { from: msg.from, name: this.state?.slots[msg.from]?.name ?? `#${msg.from + 1}`, text: msg.text, at: Date.now() };
        this.chatLog.push(entry);
        if (this.chatLog.length > CHAT_LOG_LIMIT) this.chatLog.splice(0, this.chatLog.length - CHAT_LOG_LIMIT);
        this.events.emit({ type: 'chat', entry });
        break;
      }
      case 'start': {
        if (this.localId < 0) break;
        // Beim Wiedereinstieg mit noch lebender Sitzung ist der Start schon bekannt.
        if (this.start_) break;
        const resumed = this.status === 'game';
        this.status = 'game';
        this.start_ = { setup: msg.setup, seed: msg.seed, players: msg.players, hostId: msg.hostId, localId: this.localId, resumed };
        this.early = [];
        if (this.state) this.state = { ...this.state, phase: 'game' };
        this.emitChange();
        this.events.emit({ type: 'start', start: this.start_ });
        break;
      }
      case 'error':
        this.events.emit({ type: 'error', code: msg.code, detail: msg.detail ?? '' });
        break;
      case 'bye':
        if (msg.reason === 'kicked' || msg.reason === 'host-left' || msg.reason === 'shutdown') this.resume = undefined;
        this.failJoin(new LobbyError('connection', msg.reason));
        this.onClosed(msg.reason);
        break;
      default:
        this.buffer(msg);
        break;
    }
  }

  private backToLobby(): void {
    this.status = 'lobby';
    this.start_ = null;
    this.early = null;
    this.emitChange();
    this.events.emit({ type: 'reopen' });
  }

  private buffer(msg: ServerMessage): void {
    if (this.early && this.early.length < EARLY_BUFFER_LIMIT) this.early.push(msg);
  }

  private onClosed(reason: ByeReason | 'connection-lost' | 'left'): void {
    this.failJoin(new LobbyError('connection', reason));
    if (this.status === 'closed' || this.status === 'idle') return;
    this.status = 'closed';
    this.emitChange();
    this.events.emit({ type: 'closed', reason });
  }

  private failJoin(err: LobbyError): void {
    const pending = this.pending;
    if (!pending) return;
    this.clearPending();
    if (this.status === 'connecting') {
      this.status = 'closed';
      this.emitChange();
    }
    pending.reject(err);
  }

  private clearPending(): void {
    if (this.pending) this.scheduler.clearTimeout(this.pending.timer);
    this.pending = null;
  }

  private emitChange(): void {
    this.events.emit({ type: 'change', view: this.view });
  }
}

function randomSeed(): number {
  const c = (globalThis as { crypto?: { getRandomValues?: (a: Uint32Array) => Uint32Array } }).crypto;
  if (c?.getRandomValues) return c.getRandomValues(new Uint32Array(1))[0] & LIMITS.maxSeed;
  return Math.floor(Math.random() * (LIMITS.maxSeed + 1));
}
