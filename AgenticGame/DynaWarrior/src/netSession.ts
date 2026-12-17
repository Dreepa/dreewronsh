/**
 * Die Netzsitzung: dieselbe Schnittstelle wie die SoloSession, aber im Gleichschritt mit den
 * anderen Rechnern einer Partie (src/net/lockstep.ts).
 *
 * - issue() reicht ein Kommando an die Netzschicht; es wirkt einen bis zwei Züge später auf
 *   allen Rechnern im selben Zug.
 * - Die Uhr gehört der Sitzung: Ein Zug dauert NET_TURN_MS, alle NET_TURNS_PER_DAY Züge
 *   vergeht ein Tag. Pause und Tempo sind Bitten, die der Host genehmigt.
 * - state ist nach einem Abgleich (resync) ein neues Objekt. Niemand hält Verweise darauf.
 *
 * Alles, was den Spielstand berührt, ist auf jedem Rechner gleich: Aufbau der Partie aus den
 * Startdaten (planGame/createNetGame), Zuordnung Platz → Konzern, Reihenfolge der Kommandos.
 */
import { applyCommand, applyCommands, parseCommand, type TurnCommands } from './game/commands';
import { chapterById, chapterHumans } from './game/campaign';
import { VETERAN_FROM_INDEX } from './game/campaignProgress';
import { coopPossible } from './game/coop';
import { sanitizeVeteran, type ChapterDef } from './game/scenarioKit';
import { DEFAULT_MAP, isMapId } from './game/maps';
import { DIFFICULTY_BY_ID, FACTION_IDS } from './game/data';
import { DEFAULT_DOCTRINE, doctrineById, rollConditions } from './game/modifiers';
import { createGame, SAVE_VERSION, tickDay } from './game/sim';
import type { Command, Difficulty, FactionId, GameState, ScenarioSetup, VeteranDef } from './game/types';
import {
  hashState, type ControlCmd, type Lobby, type LockstepEvent, type LockstepSession, type SessionStatus, type StartInfo, type Unsubscribe,
} from './net';
import type { Session } from './session';

/**
 * Von Hand hochzählen, sobald sich Regeln, Stammdaten oder die Konstanten unten ändern:
 * Nur Rechner mit derselben Kennung dürfen zusammen spielen.
 */
export const RULES_VERSION = 5;

/** Dauer eines Gleichschritt-Zugs bei einfachem Tempo. Für alle Rechner fest. */
export const NET_TURN_MS = 250;
/** Ein Spieltag alle so vieler Züge: 8 × 250 ms = 2 s, wie im Einzelspiel. */
export const NET_TURNS_PER_DAY = 8;
/** So lange wartet der Host auf einen getrennten Spieler, bevor die KI übernimmt. */
export const NET_DROP_TIMEOUT_MS = 20000;

const PACKAGE_VERSION = (Object.values(import.meta.glob('../package.json', { eager: true, import: 'version' }))[0] as string | undefined) ?? '0';

/** Kennung des Regelstands: Programmversion, Format des Spielstands, Regelversion. */
export const BUILD_ID = `${PACKAGE_VERSION}+s${SAVE_VERSION}.r${RULES_VERSION}`.replace(/[^A-Za-z0-9_.+-]/g, '_').slice(0, 64);

export interface NetPlayer {
  /** Platz in der Lobby (0..3). */
  id: number;
  name: string;
  corp: FactionId;
  doctrine: string;
}

/** Was aus den Startdaten der Lobby folgt. Auf jedem Rechner dasselbe. */
export interface NetGamePlan {
  seed: number;
  difficulty: Difficulty;
  players: NetPlayer[];
  /** Von Menschen geführte Konzerne in fester Reihenfolge. */
  humans: FactionId[];
  conditions: string[];
  /** Koop: Bündnis der Menschen gegen die KI (Einstellung des Hosts; nur mit 2–3 Menschen). */
  coop: boolean;
  /** Karte und „zufällige Hauptquartiere“ (Einstellungen des Hosts). Unbekannte Karten fallen auf die Weltkarte zurück. */
  map: string;
  shuffleHq: boolean;
  /** Auflagen der Partie; nur ein Kampagnenkapitel bringt welche mit. */
  mandates: string[];
  /** Kampagnenkapitel (Einstellung des Hosts; nur mit 2–3 Menschen): Kennung und Übernahmen. Sonst null. */
  scenario: ScenarioSetup | null;
}

const isCorp = (v: unknown): v is FactionId => typeof v === 'string' && FACTION_IDS.includes(v as FactionId);

/**
 * Liest die Startdaten der Lobby. Wer (entgegen der Lobby-Oberfläche) ohne gültigen oder mit
 * einem doppelten Konzern ankommt, erhält den ersten freien – auf jedem Rechner denselben.
 */
/**
 * Das Kampagnenkapitel, das der Host eingestellt hat – nur mit zwei oder drei Spielern. Sonst (und bei
 * unbekannter Kennung) null: Dann ist es eine gewöhnliche Partie.
 */
export function campaignChapter(setup: Record<string, unknown>, players: number): ChapterDef | null {
  const ch = chapterById(setup.campaign);
  return ch && players >= 2 && players <= 3 ? ch : null;
}

export function planGame(start: StartInfo): NetGamePlan {
  const order = [...start.players].sort((a, b) => a.id - b.id);
  const taken = new Set<FactionId>();
  const corps = new Map<number, FactionId>();
  // Kampagne: Das Kapitel legt fest, welche Konzerne die Menschen führen. Wer einen anderen gewählt hat,
  // bekommt (wie bei einem doppelt gewählten) den ersten freien – auf jedem Rechner denselben.
  const chapter = campaignChapter(start.setup, order.length);
  const seats = chapter ? chapterHumans(chapter, order.length) : FACTION_IDS;
  for (const p of order) {
    if (isCorp(p.faction) && seats.includes(p.faction) && !taken.has(p.faction)) {
      corps.set(p.id, p.faction);
      taken.add(p.faction);
    }
  }
  for (const p of order) {
    if (corps.has(p.id)) continue;
    const free = seats.find((f) => !taken.has(f));
    if (!free) continue;
    corps.set(p.id, free);
    taken.add(free);
  }
  const players: NetPlayer[] = [];
  for (const p of order) {
    const corp = corps.get(p.id);
    if (!corp) continue;
    players.push({ id: p.id, name: p.name, corp, doctrine: doctrineById(p.setup.doctrine)?.id ?? DEFAULT_DOCTRINE });
  }
  const wanted = start.setup.difficulty;
  const difficulty: Difficulty = typeof wanted === 'string' && Object.hasOwn(DIFFICULTY_BY_ID, wanted) ? (wanted as Difficulty) : 'normal';
  const seed = start.seed | 0;
  if (chapter) {
    // Offene Posten und Pakt kommen vom Host (seine Einstellungen), den Veteranen bringt jeder Spieler selbst mit.
    const veterans: Partial<Record<FactionId, VeteranDef>> = {};
    if (chapter.index >= VETERAN_FROM_INDEX) {
      for (const p of order) {
        const corp = corps.get(p.id);
        const vet = sanitizeVeteran(p.setup.veteran);
        if (corp && vet) veterans[corp] = vet;
      }
    }
    const debt = start.setup.debt;
    return {
      seed,
      difficulty,
      players,
      coop: true,
      map: chapter.map,
      shuffleHq: false,
      humans: FACTION_IDS.filter((f) => taken.has(f)),
      conditions: [...chapter.conditions],
      mandates: [...chapter.mandates],
      scenario: {
        id: chapter.id,
        pact: start.setup.pact === true,
        debt: typeof debt === 'number' && Number.isFinite(debt) ? Math.max(0, Math.min(99, debt)) : 0,
        veterans,
      },
    };
  }
  return {
    seed,
    difficulty,
    players,
    mandates: [],
    scenario: null,
    coop: start.setup.coop === true && coopPossible(taken.size),
    map: isMapId(start.setup.map) ? start.setup.map : DEFAULT_MAP,
    shuffleHq: start.setup.shuffleHq === true,
    humans: FACTION_IDS.filter((f) => taken.has(f)),
    // Die Weltlagen kommen wie im Einzelspiel aus einem eigenen Strom des Startwerts.
    conditions: rollConditions({ rng: (seed ^ 0x51ed270b) | 0 }),
  };
}

/** Der Anfangszustand der Partie. Gleicher Plan, gleicher Zustand – Bit für Bit. */
export function createNetGame(plan: NetGamePlan): GameState {
  const doctrines: Partial<Record<FactionId, string>> = {};
  for (const p of plan.players) doctrines[p.corp] = p.doctrine;
  return createGame(plan.seed, plan.difficulty, {
    mode: 'multi',
    humans: plan.humans,
    doctrines,
    mandates: plan.mandates,
    conditions: plan.conditions,
    coop: plan.coop,
    map: plan.map,
    shuffleHq: plan.shuffleHq,
    ...(plan.scenario ? { scenario: plan.scenario } : {}),
  });
}

function readState(text: string): GameState {
  const s = JSON.parse(text) as Partial<GameState> | null;
  if (!s || s.version !== SAVE_VERSION || !Array.isArray(s.sectors) || typeof s.corps !== 'object' || s.corps === null) {
    throw new Error('Kein gültiger Spielstand');
  }
  return s as GameState;
}

export class NetSession implements Session {
  readonly kind = 'net' as const;
  readonly ownsClock = false;
  readonly plan: NetGamePlan;
  readonly localId: number;
  readonly localCorp: FactionId;
  /** Wahr, wenn diese Sitzung in eine laufende Partie zurückkehrt (Zustand kommt vom Host). */
  readonly resumed: boolean;
  readonly lockstep: LockstepSession<GameState, Command>;

  private readonly corpByPlayer = new Map<number, FactionId>();
  /**
   * Solange der Zustand noch vom Host unterwegs ist (Wiedereinstieg), zeigt die Oberfläche den
   * Anfangszustand. Er entsteht im Konstruktor, nicht beim ersten Lesen: createGame sendet Signale,
   * deren Empfänger wieder den Zustand lesen.
   */
  private placeholder: GameState | null;
  private days = 0;
  private dirty = false;
  /** Zahl der unpausiert gerechneten Züge nach dem letzten Zug, und wann er lief. */
  private step = 0;
  private stepAt = 0;
  private frozenFraction = 0;
  /** Host: wann welcher Spieler zuletzt Pause oder Tempo ändern durfte. */
  private readonly lastControl = new Map<number, number>();

  constructor(lobby: Lobby, start: StartInfo) {
    this.plan = planGame(start);
    this.localId = start.localId;
    this.resumed = start.resumed;
    for (const p of this.plan.players) this.corpByPlayer.set(p.id, p.corp);
    this.localCorp = this.corpByPlayer.get(start.localId) ?? this.plan.humans[0] ?? 'dyna';
    const initial = createNetGame(this.plan);
    this.placeholder = start.resumed ? initial : null;

    const control = (s: GameState, playerId: number, to: 'ai' | 'human'): void => {
      const corp = this.corpByPlayer.get(playerId);
      if (corp) applyCommand(s, { type: 'control', corp, control: to });
      this.dirty = true;
    };

    this.lockstep = lobby.createSession<GameState, Command>({
      // Beim Wiedereinstieg kommt der Zustand als Schnappschuss vom Host.
      state: start.resumed ? null : initial,
      turnMs: NET_TURN_MS,
      turnsPerTick: NET_TURNS_PER_DAY,
      dropTimeoutMs: NET_DROP_TIMEOUT_MS,
      // Wie im Einzelspiel beginnt die Partie pausiert: Erst lesen alle die Lagebesprechung.
      initialPaused: true,
      callbacks: {
        // Nur der eigene Konzern, und nie eine Übergabe ('control') vom Draht.
        parseCommand: (raw, playerId) => {
          const corp = this.corpByPlayer.get(playerId);
          return corp ? parseCommand(raw, corp) : null;
        },
        applyTurn: (s, _turn, byPlayer, info) => {
          const byCorp: TurnCommands = {};
          for (const p of byPlayer) {
            const corp = this.corpByPlayer.get(p.playerId);
            if (corp && p.commands.length > 0) byCorp[corp] = p.commands;
          }
          if (applyCommands(s, byCorp) > 0) this.dirty = true;
          // info.tick ist in der Pause nie wahr.
          if (info.tick) {
            const before = s.day;
            tickDay(s);
            if (s.day !== before) this.days++;
            this.dirty = true;
          }
        },
        hash: hashState,
        serialize: (s) => JSON.stringify(s),
        deserialize: readState,
        onPlayerDropped: (s, playerId) => control(s, playerId, 'ai'),
        onPlayerRejoined: (s, playerId) => control(s, playerId, 'human'),
        approveControl: (ctl, playerId) => this.approve(ctl, playerId),
      },
    });

    this.lockstep.on((e) => {
      if (e.type === 'turn') {
        this.step = e.info.paused ? e.info.step : e.info.step + 1;
        this.stepAt = performance.now();
        return;
      }
      if (e.type === 'control' && e.paused) this.frozenFraction = this.liveFraction();
      // Alles andere (Stocken, Abgleich, Verbindungen, Pause, Tempo) ändert, was die Oberfläche zeigt.
      this.dirty = true;
    });
  }

  /** Beginnt den Takt. Erst aufrufen, wenn die Oberfläche diese Sitzung eingesetzt hat. */
  start(): void {
    this.lockstep.start();
  }

  // ------------------------------------------------------------------ Session

  get state(): GameState {
    const s = this.lockstep.state;
    if (s) {
      this.placeholder = null;
      return s;
    }
    // Ohne Zustand ist die Sitzung nur beim Wiedereinstieg; dann gibt es den Platzhalter.
    return this.placeholder as GameState;
  }

  /** Wahr, solange der echte Zustand noch nicht da ist (Wiedereinstieg). */
  get awaitingState(): boolean {
    return this.lockstep.state === null;
  }

  get speed(): number {
    return this.lockstep.speed;
  }

  get paused(): boolean {
    return this.lockstep.paused;
  }

  /** Pause darf jeder erbitten, das Tempo bestimmt der Host. */
  get canSetSpeed(): boolean {
    return this.lockstep.isHost;
  }

  setSpeed(speed: number): void {
    if (this.canSetSpeed) this.lockstep.requestSpeed(speed);
  }

  setPaused(paused: boolean): void {
    this.lockstep.requestPause(paused);
  }

  issue(cmd: Command): boolean {
    if (cmd.corp !== this.localCorp || cmd.type === 'control') return false;
    if (this.lockstep.status !== 'running') return false;
    const s = this.lockstep.state;
    if (!s || s.result) return false;
    const me = s.corps[this.localCorp];
    if (!me || me.control !== 'human') return false;
    // Koop: Auch ein Gefallener darf signalisieren und sich zurückmelden; alles andere braucht einen lebenden Konzern.
    if (!me.alive && !(s.coop && (cmd.type === 'ping' || cmd.type === 'revive'))) return false;
    return this.lockstep.issue(cmd) !== null;
  }

  /** Die Uhr läuft in der Netzschicht; hier wird nur abgeholt, wie viele Tage seither vergingen. */
  update(): number {
    const days = this.days;
    this.days = 0;
    return days;
  }

  /** Hat sich seit dem letzten Aufruf etwas geändert, das neu gezeichnet werden muss? */
  takeDirty(): boolean {
    const dirty = this.dirty;
    this.dirty = false;
    return dirty;
  }

  dayFraction(): number {
    return this.lockstep.paused || this.lockstep.status !== 'running' ? this.frozenFraction : (this.frozenFraction = this.liveFraction());
  }

  dispose(): void {
    this.lockstep.dispose();
  }

  // ------------------------------------------------------------- Netzauskünfte

  get status(): SessionStatus {
    return this.lockstep.status;
  }

  get isHost(): boolean {
    return this.lockstep.isHost;
  }

  get hostId(): number {
    return this.lockstep.hostId;
  }

  get turn(): number {
    return this.lockstep.turn;
  }

  /** Spieler, auf deren Zug die Partie gerade wartet. */
  get waitingFor(): number[] {
    return this.lockstep.waitingFor;
  }

  corpOf(playerId: number): FactionId | null {
    return this.corpByPlayer.get(playerId) ?? null;
  }

  player(playerId: number): NetPlayer | null {
    return this.plan.players.find((p) => p.id === playerId) ?? null;
  }

  /** Führt dieser Spieler seinen Konzern gerade selbst (nicht ausgetragen)? */
  isActive(playerId: number): boolean {
    return this.lockstep.activePlayers.includes(playerId);
  }

  isConnected(playerId: number): boolean {
    return this.lockstep.isConnected(playerId);
  }

  on(fn: (event: LockstepEvent) => void): Unsubscribe {
    return this.lockstep.on(fn);
  }

  /** Verlässt die Partie endgültig; die KI übernimmt den Konzern. */
  leave(): void {
    this.lockstep.leave();
  }

  /** Hash des aktuellen Spielstands, für Prüfungen. */
  hash(): string {
    return hashState(this.state);
  }

  // ------------------------------------------------------------------ Intern

  private liveFraction(): number {
    const turnMs = Math.max(40, NET_TURN_MS / Math.max(0.25, this.lockstep.speed));
    const within = Math.min(1, Math.max(0, (performance.now() - this.stepAt) / turnMs));
    return Math.min(1, ((this.step % NET_TURNS_PER_DAY) + within) / NET_TURNS_PER_DAY);
  }

  /** Nur beim Host: Der Host darf alles; die anderen dürfen pausieren und fortsetzen, aber nicht im Sekundentakt. */
  private approve(ctl: ControlCmd, playerId: number): boolean {
    if (playerId === this.lockstep.hostId) return true;
    if (ctl.k !== 'pause') return false;
    const now = performance.now();
    if (now - (this.lastControl.get(playerId) ?? -Infinity) < 1000) return false;
    this.lastControl.set(playerId, now);
    return true;
  }
}
