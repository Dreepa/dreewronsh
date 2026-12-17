/**
 * Brücke zwischen den Netztests und der echten Spielsimulation.
 *
 * Die Spielschicht wird gerade auf mehrere menschliche Konzerne und einen einzigen
 * Kommando-Eingang (`applyCommand` in src/game/commands.ts) umgebaut. Damit dieser Test
 * davon nicht abhängt, greift er lose zu: Was es gibt, wird benutzt; was fehlt, entfällt.
 * Sobald `applyCommand` existiert, erteilen die Teilnehmer echte Kommandos.
 */
import * as sim from '../../src/game/sim';
import type { Json } from '../../src/net/protocol';

type Loose = Record<string, unknown>;

const simApi = sim as unknown as Loose;
// Gibt es die Datei (noch) nicht, ist das Ergebnis leer – kein Fehler.
const commandModules = import.meta.glob('../../src/game/commands.ts');

const CORPS = ['dyna', 'helix', 'ostrava', 'meridian'];
const OPS = ['infiltrate', 'subvert', 'sabotage', 'fortify', 'datamine'];

function isRecord(value: unknown): value is Loose {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface GameAdapter {
  /** Wahr, sobald die Spielschicht `applyCommand` anbietet. */
  hasCommandApi: boolean;
  /** Kommandos, die `applyCommand` mit einer Ausnahme quittiert hat (sollte 0 bleiben). */
  thrown: number;
  /** Kommandos, die an `applyCommand` weitergereicht wurden, und wie viele davon es annahm. */
  routed: number;
  accepted: number;
  /** Übergibt den Konzern eines Spielers an die KI bzw. zurück (nur aus den Sitzungs-Callbacks). */
  setControl(state: unknown, playerId: number, control: 'ai' | 'human'): void;
  createState(seed: number, players: number): unknown;
  tick(state: unknown): void;
  /** Wendet ein Kommando an. Fremde Konzerne darf ein Spieler nicht steuern. */
  applyCommand(state: unknown, playerId: number, cmd: Json): void;
  /** Schlägt Kommandos vor, die der Spieler in der aktuellen Lage erteilen könnte. */
  proposeCommands(state: unknown, playerId: number, random: () => number): Json[];
  day(state: unknown): number;
}

function corpOf(state: unknown, playerId: number): string | null {
  if (!isRecord(state)) return null;
  const humans = state.humans;
  if (Array.isArray(humans) && typeof humans[playerId] === 'string') return humans[playerId] as string;
  return null;
}

export async function loadGameAdapter(): Promise<GameAdapter> {
  let applyFn: ((state: unknown, cmd: unknown) => unknown) | null = null;
  for (const load of Object.values(commandModules)) {
    const mod = (await load()) as Loose;
    if (typeof mod.applyCommand === 'function') applyFn = mod.applyCommand as (state: unknown, cmd: unknown) => unknown;
  }
  if (!applyFn && typeof simApi.applyCommand === 'function') applyFn = simApi.applyCommand as (state: unknown, cmd: unknown) => unknown;
  const createGame = simApi.createGame as (...args: unknown[]) => unknown;
  const tickDay = simApi.tickDay as (state: unknown) => void;

  const adapter: GameAdapter = {
    hasCommandApi: applyFn !== null,
    thrown: 0,
    routed: 0,
    accepted: 0,
    setControl(state, playerId, control) {
      const corp = corpOf(state, playerId);
      if (!applyFn || corp === null) return;
      try {
        applyFn(state, { type: 'control', corp, control });
      } catch {
        adapter.thrown++;
      }
    },
    createState: (seed, players) => createGame(seed, 'normal', { humans: CORPS.slice(0, players) }),
    tick: (state) => tickDay(state),
    applyCommand(state, playerId, cmd) {
      if (!applyFn || !isRecord(cmd)) return;
      // Regel der Integration: Ein Spieler handelt nur für seinen eigenen Konzern.
      if (cmd.corp !== corpOf(state, playerId)) return;
      // ... und die Übergabe an die KI kommt nie vom Draht, nur aus onPlayerDropped/onPlayerRejoined.
      if (cmd.type === 'control') return;
      adapter.routed++;
      try {
        if (applyFn(state, cmd) === true) adapter.accepted++;
      } catch {
        adapter.thrown++;
      }
    },
    proposeCommands(state, playerId, random) {
      if (!applyFn || !isRecord(state) || !isRecord(state.corps)) return [];
      const corp = corpOf(state, playerId);
      const own = corp === null ? null : state.corps[corp];
      if (corp === null || !isRecord(own)) return [];
      const out: Json[] = [];
      const pending = own.pendingEvent;
      if (isRecord(pending) && typeof pending.id === 'string') {
        out.push({ type: 'event', corp, event: pending.id, choice: Math.floor(random() * 3) });
      }
      const agents = Array.isArray(own.agents) ? (own.agents as unknown[]).filter(isRecord) : [];
      const idle = agents.filter((a) => a.status === 'idle' && typeof a.id === 'number');
      const sectors = Array.isArray(state.sectors) ? (state.sectors as unknown[]).filter(isRecord) : [];
      if (idle.length > 0 && sectors.length > 0 && random() < 0.35) {
        const agent = idle[Math.floor(random() * idle.length)];
        const sector = sectors[Math.floor(random() * sectors.length)];
        if (typeof sector.id === 'string') {
          out.push({ type: 'op', corp, agent: agent.id as number, op: OPS[Math.floor(random() * OPS.length)], sector: sector.id });
        }
      }
      const recruits = Array.isArray(own.recruits) ? (own.recruits as unknown[]).filter(isRecord) : [];
      if (recruits.length > 0 && typeof recruits[0].id === 'number' && random() < 0.03) {
        out.push({ type: 'recruit', corp, agent: recruits[0].id });
      }
      return out;
    },
    day: (state) => (isRecord(state) && typeof state.day === 'number' ? state.day : -1),
  };
  return adapter;
}
