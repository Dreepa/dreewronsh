/**
 * `SteamTransport`: die Verbindung zum Relay einer Steam-Lobby.
 *
 * Erfüllt dieselbe Schnittstelle und dieselbe Zusage wie `WebSocketTransport` (zuverlässig,
 * geordnet, alles läuft über das eine Relay beim Host) – `Lobby` und `LockstepSession`
 * arbeiten damit unverändert. Der Unterschied liegt nur im Weg:
 *
 * - Beim Host geht es im Desktop-Programm direkt in den Relay-Kern (kein Netz, kein Port).
 * - Beim Gast gehen die Nachrichten über Steam-P2P an den Besitzer der Lobby; Steam kümmert
 *   sich um NAT und weicht bei Bedarf auf seine eigenen Relay-Server aus. Niemand muss einen
 *   Port weiterleiten.
 *
 * Voraussetzung: Der Spieler ist bereits in einer Steam-Lobby (`steam.createLobby()` oder
 * `steam.joinLobby()`), siehe `hostSteamLobby()` / `joinSteamLobby()` in `steam.ts`.
 *
 * Die Klasse wiederholt bewusst die Ping- und Prüflogik aus `transport.ts`, statt dort
 * etwas zu ändern; das Verhalten (Ping alle 2 s, Abbruch nach 12 s ohne Antwort, Prüfung
 * jeder eingehenden Nachricht) ist dasselbe.
 */

import { MAX_PLAYERS, decodeServerMessage, encodeMessage, type ClientMessage, type ServerMessage } from './protocol';
import { realScheduler, type Scheduler, type TimerHandle } from './scheduler';
import type { CloseInfo, HeartbeatOptions, LatencyStats, Transport, TransportState, Unsubscribe } from './transport';
import type { SteamBridge, SteamEvent } from './steam';

/** Der Teil der Steam-Brücke, den der Transport braucht (Tests reichen einen Nachbau herein). */
export type SteamChannelBridge = Pick<SteamBridge, 'connect' | 'disconnect' | 'send' | 'onEvent'>;

export interface SteamTransportOptions extends HeartbeatOptions {
  /** Obergrenze für den Verbindungsaufbau aus Sicht des Fensters (der Hauptprozess gibt früher auf). */
  connectTimeoutMs?: number;
}

const CLOSE_NORMAL = 1000;
const CLOSE_TIMEOUT = 4000;
const CLOSE_PROTOCOL = 4001;
const MAX_REJECTED = 32;

export class SteamTransport implements Transport {
  private readonly scheduler: Scheduler;
  private readonly pingIntervalMs: number;
  private readonly pingTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private messageListeners: ((msg: ServerMessage) => void)[] = [];
  private closeListeners: ((info: CloseInfo) => void)[] = [];
  private currentState: TransportState = 'idle';
  /** Kanalnummer der laufenden Verbindung im Desktop-Programm; 0 = keine. */
  private channel = 0;
  /** Zählt Verbindungsversuche, damit ein überholter Versuch nichts mehr anrichtet. */
  private attempt = 0;
  private unsubscribe: Unsubscribe | null = null;
  private pingTimer: TimerHandle = null;
  private pingSeq = 0;
  private pingSentAt = new Map<number, number>();
  private lastPongAt = 0;
  private readonly latency: LatencyStats = {
    rttMs: null, avgRttMs: null, jitterMs: null, samples: 0, peerRttMs: [], sent: 0, received: 0, rejected: 0,
  };

  constructor(private readonly steam: SteamChannelBridge, options: SteamTransportOptions = {}) {
    this.scheduler = options.scheduler ?? realScheduler;
    this.pingIntervalMs = options.pingIntervalMs ?? 2000;
    this.pingTimeoutMs = options.pingTimeoutMs ?? 12000;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 20000;
  }

  get state(): TransportState {
    return this.currentState;
  }

  /** Rolle der Verbindung, sobald sie steht: `host` = lokal im Prozess, `guest` = Steam-P2P. */
  role: 'host' | 'guest' | null = null;

  async connect(): Promise<void> {
    if (this.currentState === 'open') return;
    if (this.currentState === 'connecting') throw new Error('Verbindungsaufbau läuft bereits');
    this.currentState = 'connecting';
    const attempt = ++this.attempt;
    this.listen();
    let result: Awaited<ReturnType<SteamChannelBridge['connect']>>;
    try {
      result = await this.withTimeout(this.steam.connect());
    } catch (err) {
      if (this.attempt === attempt && this.currentState === 'connecting') {
        this.currentState = 'closed';
        this.stopListening();
      }
      throw err instanceof Error ? err : new Error(String(err));
    }
    if (this.attempt !== attempt || this.currentState !== 'connecting') {
      // Inzwischen geschlossen: die eben geöffnete Verbindung gleich wieder abbauen.
      if (result.ok) void this.steam.disconnect(result.channel).catch(() => undefined);
      throw new Error('Verbindung wurde während des Aufbaus geschlossen');
    }
    if (!result.ok) {
      this.currentState = 'closed';
      this.stopListening();
      throw new Error(`Steam: ${result.error}${result.message ? ` (${result.message})` : ''}`);
    }
    this.channel = result.channel;
    this.role = result.role;
    this.currentState = 'open';
    this.lastPongAt = this.scheduler.now();
    this.pingSentAt.clear();
    this.clearPing();
    this.armPing();
  }

  close(reason: string = 'closed'): void {
    if (this.currentState === 'closed' || this.currentState === 'idle') return;
    this.closeRaw();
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
    let sent = false;
    try {
      sent = this.steam.send(this.channel, text);
    } catch {
      sent = false;
    }
    if (!sent) return false;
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

  // ------------------------------------------------------------------ Innenleben

  private listen(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.steam.onEvent((event) => this.handleEvent(event));
  }

  private stopListening(): void {
    const unsubscribe = this.unsubscribe;
    this.unsubscribe = null;
    if (unsubscribe) unsubscribe();
  }

  private handleEvent(event: SteamEvent): void {
    if (this.currentState !== 'open') return;
    if (event.type === 'message') {
      if (event.channel === this.channel) this.handleRaw(event.text);
    } else if (event.type === 'closed') {
      if (event.channel !== this.channel) return;
      // Die Gegenseite (oder das Desktop-Programm) hat geschlossen: Dort ist nichts mehr abzubauen.
      this.channel = 0;
      this.finish({ code: event.code, reason: event.reason, local: false });
    }
  }

  private handleRaw(raw: unknown): void {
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

  private closeRaw(): void {
    const channel = this.channel;
    this.channel = 0;
    // Einen laufenden Verbindungsversuch entwerten.
    this.attempt++;
    if (channel > 0) void this.steam.disconnect(channel).catch(() => undefined);
  }

  private abort(code: number, reason: string): void {
    if (this.currentState === 'closed' || this.currentState === 'idle') return;
    this.closeRaw();
    this.finish({ code, reason, local: true });
  }

  private finish(info: CloseInfo): void {
    if (this.currentState === 'closed' || this.currentState === 'idle') return;
    const wasOpen = this.currentState === 'open';
    this.currentState = 'closed';
    this.role = null;
    this.clearPing();
    this.stopListening();
    if (!wasOpen) return;
    for (const l of this.closeListeners.slice()) l(info);
  }

  private withTimeout<T>(promise: Promise<T>): Promise<T> {
    if (this.connectTimeoutMs <= 0) return promise;
    return new Promise<T>((resolve, reject) => {
      const timer = this.scheduler.setTimeout(() => reject(new Error('Zeitüberschreitung beim Verbindungsaufbau über Steam')), this.connectTimeoutMs);
      promise.then(
        (value) => {
          this.scheduler.clearTimeout(timer);
          resolve(value);
        },
        (err: unknown) => {
          this.scheduler.clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        },
      );
    });
  }

  private clearPing(): void {
    if (this.pingTimer !== null) this.scheduler.clearTimeout(this.pingTimer);
    this.pingTimer = null;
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
