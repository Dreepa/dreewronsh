/**
 * Spielzeug-Simulation und Testaufbau für den Lockstep: mehrere Sitzungen an einem
 * LoopbackHub mit virtueller Uhr.
 */
import { hashState } from '../../src/net/hash';
import { LockstepSession, type LockstepEvent, type LockstepOptions, type TurnInfo } from '../../src/net/lockstep';
import type { Json } from '../../src/net/protocol';
import { VirtualScheduler, seededRandom } from '../../src/net/scheduler';
import { LoopbackHub, type LoopbackHubOptions, type LoopbackTransport } from '../../src/net/transport';

export interface ToyState {
  rng: number;
  acc: number;
  days: number;
  turns: number;
  commands: Record<string, number>;
  /** Spieler, die gerade von der "KI" gesteuert werden. */
  ai: number[];
  /** Ballast, um große Snapshots zu erzwingen. */
  blob: string;
}

export type ToyCmd = { k: 'add'; n: number } | { k: 'mul'; n: number };

export function createToy(seed: number, blobSize: number = 0): ToyState {
  return { rng: seed | 0, acc: 1, days: 0, turns: 0, commands: {}, ai: [], blob: 'x'.repeat(blobSize) };
}

function toyRand(s: ToyState): number {
  s.rng = (s.rng + 0x6d2b79f5) | 0;
  let t = s.rng;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return (t ^ (t >>> 14)) >>> 0;
}

/** Reihenfolgeempfindlich: add und mul vertauschen nicht. */
export function applyToyCommand(s: ToyState, player: number, cmd: ToyCmd): void {
  if (cmd.k === 'add') s.acc = (s.acc + cmd.n * (player + 1)) | 0;
  else s.acc = Math.imul(s.acc, cmd.n | 1);
  s.commands[String(player)] = (s.commands[String(player)] ?? 0) + 1;
}

export function tickToy(s: ToyState): void {
  s.days++;
  s.acc = (s.acc ^ toyRand(s)) | 0;
  // Die "KI" handelt für ausgetragene Spieler – deterministisch aus dem Zustand heraus.
  for (const p of s.ai) s.acc = (s.acc + (p + 1) * 7) | 0;
}

export function parseToyCommand(raw: Json): ToyCmd | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  if ((raw.k !== 'add' && raw.k !== 'mul') || typeof raw.n !== 'number' || !Number.isInteger(raw.n)) return null;
  return { k: raw.k, n: raw.n };
}

export interface Peer {
  id: number;
  transport: LoopbackTransport;
  session: LockstepSession<ToyState, ToyCmd>;
  events: LockstepEvent[];
  /** Hash des Zustands nach jedem ausgeführten Zug. */
  history: Map<number, string>;
  infos: Map<number, TurnInfo>;
}

export interface ClusterOptions {
  players?: number;
  seed?: number;
  blobSize?: number;
  hub?: LoopbackHubOptions;
  session?: Partial<LockstepOptions<ToyState, ToyCmd>>;
}

export interface Cluster {
  scheduler: VirtualScheduler;
  hub: LoopbackHub;
  peers: Peer[];
  random: () => number;
  /** Lässt die Uhr laufen und erteilt dabei zufällige Kommandos, bis `done()` gilt. */
  run(done: () => boolean, maxMs?: number, issue?: boolean): boolean;
  /** Läuft, bis alle (laufenden) Sitzungen mindestens Zug `turn` erreicht haben. */
  runToTurn(turn: number, maxMs?: number, issue?: boolean): boolean;
  /** Legt eine Sitzung für einen Spieler an (auch nachträglich, z. B. ohne Anfangszustand). */
  addPeer(id: number, state: ToyState | null, transport?: LoopbackTransport): Peer;
  minTurn(): number;
}

export function createCluster(options: ClusterOptions = {}): Cluster {
  const count = options.players ?? 4;
  const seed = options.seed ?? 7;
  const scheduler = new VirtualScheduler();
  const hub = new LoopbackHub({ scheduler, seed, hostId: 0, ...options.hub });
  const ids = Array.from({ length: count }, (_, i) => i);
  const random = seededRandom(seed ^ 0x5bd1e995);
  const peers: Peer[] = [];

  const addPeer = (id: number, state: ToyState | null, existing?: LoopbackTransport): Peer => {
    const transport = existing ?? hub.createTransport(id);
    void transport.connect();
    const history = new Map<number, string>();
    const infos = new Map<number, TurnInfo>();
    const events: LockstepEvent[] = [];
    const session = new LockstepSession<ToyState, ToyCmd>({
      transport,
      localId: id,
      players: ids,
      hostId: hub.hostId < 0 ? 0 : hub.hostId,
      state,
      scheduler,
      turnMs: 100,
      dropTimeoutMs: 2000,
      minResyncIntervalMs: 0,
      ...options.session,
      callbacks: {
        applyTurn(s, turn, commandsByPlayer, info) {
          for (const entry of commandsByPlayer) for (const cmd of entry.commands) applyToyCommand(s, entry.playerId, cmd);
          if (info.tick) tickToy(s);
          s.turns = turn + 1;
          history.set(turn, hashState(s));
          infos.set(turn, info);
        },
        hash: (s) => hashState(s),
        serialize: (s) => JSON.stringify(s),
        deserialize: (text) => JSON.parse(text) as ToyState,
        parseCommand: (raw) => parseToyCommand(raw),
        onPlayerDropped(s, playerId) {
          if (!s.ai.includes(playerId)) s.ai.push(playerId);
          s.ai.sort((a, b) => a - b);
        },
        onPlayerRejoined(s, playerId) {
          s.ai = s.ai.filter((p) => p !== playerId);
        },
        ...options.session?.callbacks,
      },
    });
    session.on((event) => events.push(event));
    const peer: Peer = { id, transport, session, events, history, infos };
    const at = peers.findIndex((p) => p.id === id);
    if (at >= 0) peers[at] = peer;
    else peers.push(peer);
    return peer;
  };

  for (const id of ids) addPeer(id, createToy(seed, options.blobSize ?? 0));
  for (const peer of peers) peer.session.start();

  const issueRandom = (): void => {
    for (const peer of peers) {
      if (peer.session.status !== 'running' || random() > 0.3) continue;
      const n = 1 + Math.floor(random() * 9);
      peer.session.issue(random() < 0.5 ? { k: 'add', n } : { k: 'mul', n });
    }
  };

  const run = (done: () => boolean, maxMs: number = 600000, issue: boolean = true): boolean => {
    const end = scheduler.now() + maxMs;
    while (!done()) {
      if (scheduler.now() >= end) return false;
      if (issue) issueRandom();
      scheduler.advance(17);
    }
    return true;
  };

  const running = (): Peer[] => peers.filter((p) => p.session.status === 'running');
  const minTurn = (): number => Math.min(...running().map((p) => p.session.turn));

  return {
    scheduler,
    hub,
    peers,
    random,
    run,
    runToTurn: (turn, maxMs, issue) => run(() => running().length > 0 && minTurn() >= turn, maxMs, issue),
    addPeer,
    minTurn,
  };
}

/** Vergleicht die Hash-Verläufe der Teilnehmer für alle Züge im Bereich; liefert die Zahl verglichener Züge. */
export function compareHistories(peers: readonly Peer[], from: number, to: number): { compared: number; mismatches: number[] } {
  const mismatches: number[] = [];
  let compared = 0;
  for (let turn = from; turn < to; turn++) {
    const hashes = peers.map((p) => p.history.get(turn));
    if (hashes.some((h) => h === undefined)) continue;
    compared++;
    if (hashes.some((h) => h !== hashes[0])) mismatches.push(turn);
  }
  return { compared, mismatches };
}

export function eventsOf<K extends LockstepEvent['type']>(peer: Peer, type: K): Extract<LockstepEvent, { type: K }>[] {
  return peer.events.filter((e): e is Extract<LockstepEvent, { type: K }> => e.type === type);
}
