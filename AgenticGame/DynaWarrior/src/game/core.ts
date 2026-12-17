import { Emitter } from '../engine/events';
import { pick, rand } from '../engine/rng';
import { hasKey, sectorName, t } from '../i18n';
import type { Params } from '../i18n';
import { CLASSES, DIRECTIVES, FACTION_IDS, FACTIONS, FIRST_NAMES, LAST_NAMES, OPS, STAT_NAME, STATS } from './data';
import { allied } from './coop';
import { agentLimit, agentMods, bakeStats, modsFor, rollAgentTrait } from './modifiers';
import type { Mods } from './modifiers';
import type {
  Agent, ClassId, Corp, DirectiveId, FactionId, GameState, LogEntry, LogKind, OpId, Sector, Stat,
} from './types';

/**
 * Flüchtige Signale für Darstellung und Ton. Nicht Teil des Spielstands.
 * corp nennt den Konzern, den das Signal betrifft; die Oberfläche zeigt nur, was den eigenen angeht.
 */
export type SimEvent =
  | { type: 'op'; corp: FactionId; sectorId: string; ok: boolean; text: string }
  | { type: 'flip'; sectorId: string; to: FactionId | null; from: FactionId | null }
  /** rival drängt in einem Sektor, in dem corp steht. */
  | { type: 'rival'; sectorId: string; rival: FactionId; corp: FactionId }
  | { type: 'log'; entry: LogEntry }
  /** corp null: betrifft alle. */
  | { type: 'alarm'; corp: FactionId | null }
  | { type: 'story'; corp: FactionId; weird: boolean }
  /** Koop: corp hat ein Signal an die Verbündeten gesetzt. */
  | { type: 'ping'; corp: FactionId; sectorId: string; kind: 'help' | 'target' };

export const bus = new Emitter<SimEvent>();

export const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

export const has = (c: Corp, d: DirectiveId): boolean => c.directives.includes(d);

/** Lebt der Konzern und wird er von einem Menschen geführt? */
export const isHuman = (s: GameState, f: FactionId): boolean => s.corps[f].alive && s.corps[f].control === 'human';

/** Alle lebenden, von Menschen geführten Konzerne in fester Reihenfolge. */
export function humansOf(s: GameState): FactionId[] {
  return FACTION_IDS.filter((f) => isHuman(s, f));
}

/** Alle lebenden KI-Konzerne in fester Reihenfolge. */
export function aisOf(s: GameState): FactionId[] {
  return FACTION_IDS.filter((f) => s.corps[f].alive && s.corps[f].control === 'ai');
}

/** Der Konzern, um den es in einer Solopartie geht: der erste, der bei Spielbeginn von einem Menschen geführt wurde. */
export const protagonist = (s: GameState): FactionId => s.humans[0] ?? 'dyna';

/**
 * Der KI-Konzern, der Stillhalteabkommen anbietet: Meridian – und Helix, wenn ein Mensch Meridian führt.
 * So bekommt jeder Konzern solche Angebote, auch der, der sonst der Anbieter wäre. null: Es gibt keinen.
 *
 * Nur in der Solopartie. Am Tisch käme ein Anbieter dem zugute, der zufällig neben ihm sitzt – ein Vorteil,
 * der am Konzern hängt statt am Platz und den kein Platzausgleich auffangen könnte (im Versus gemessen: bis zu
 * acht Prozentpunkte). Das Stillhalten aus dem Ereignis „Koalition“ bleibt: Es trifft einen ausgelosten Konzern.
 */
export function truceBroker(s: GameState): FactionId | null {
  if (s.mode !== 'solo') return null;
  for (const f of ['meridian', 'helix'] as const) if (!s.humans.includes(f)) return f;
  return null;
}

// ------------------------------------------------------------------------- Mods

/** Mods eines Konzerns: seine Doktrin plus Auflagen und Weltlagen der Partie. */
export const corpMods = (s: GameState, f: FactionId): Readonly<Mods> => modsFor(s.corps[f].doctrine, s.mandates, s.conditions);
/** Mods, die für alle gelten: Auflagen und Weltlagen, ohne Doktrin. Maßgeblich für die KI. */
export const worldMods = (s: GameState): Readonly<Mods> => modsFor('', s.mandates, s.conditions);
/** Nur die Doktrin eines Konzerns. */
export const doctrineMods = (s: GameState, f: FactionId): Readonly<Mods> => modsFor(s.corps[f].doctrine, null, null);

/**
 * Ein Konzern füttert (d > 0) oder dämpft (d < 0) den Unterton. Die Resonanz gehört allen:
 * Jeder Mensch am Tisch bewegt sie mit seinem Anteil 1/n, damit eine Partie zu viert nicht
 * viermal so schnell kippt wie eine allein. Zuwachs skaliert mit den Mods des Konzerns.
 */
export function feedResonance(s: GameState, f: FactionId, d: number): void {
  const share = 1 / Math.max(1, s.humans.length);
  s.resonance = clamp(s.resonance + (d > 0 ? d * corpMods(s, f).resonanceGainMult : d) * share, 0, 100);
}

// -------------------------------------------------------------------- Protokoll

/**
 * Verweise für Protokoll-Platzhalter. Sie werden erst beim Anzeigen in der Sprache
 * des Betrachters aufgelöst (logText), damit der Spielstand sprachunabhängig bleibt.
 */
export const ref = {
  faction: (f: FactionId): string => `@f:${f}`,
  brand: (f: FactionId): string => `@b:${f}`,
  sector: (sec: { id: string } | string): string => `@s:${typeof sec === 'string' ? sec : sec.id}`,
  op: (op: OpId): string => `@o:${op}`,
  stat: (st: Stat): string => `@t:${st}`,
  directive: (d: DirectiveId): string => `@d:${d}`,
};

function resolveRef(v: string | number): string | number {
  if (typeof v !== 'string' || v.charCodeAt(0) !== 64 || v.charAt(2) !== ':') return v;
  const id = v.slice(3);
  switch (v.charAt(1)) {
    case 'f':
      return FACTIONS[id as FactionId]?.name ?? id;
    case 'b':
      return FACTIONS[id as FactionId]?.brand ?? id;
    case 's':
      return sectorName({ id });
    case 'o':
      return OPS[id as OpId]?.name ?? id;
    case 't':
      return STAT_NAME[id as Stat] ?? id;
    case 'd':
      return DIRECTIVES.find((d) => d.id === id)?.name ?? id;
    default:
      return v;
  }
}

/** Text mit aufgelösten Verweisen in der aktuellen Sprache. */
export function tRef(key: string, params?: Record<string, string | number>): string {
  if (!params) return t(key);
  const out: Params = {};
  for (const k of Object.keys(params)) out[k] = resolveRef(params[k]);
  return t(key, out);
}

/** Der anzuzeigende Text einer Protokollzeile. */
export function logText(e: LogEntry): string {
  return hasKey(e.key) ? tRef(e.key, e.params) : e.key;
}

/** Sieht dieser Konzern die Zeile? */
export const logVisible = (e: LogEntry, f: FactionId): boolean => e.audience === null || e.audience === f;

/** Platzhalter {corp}, {brand} und {hq} für Texte, die „unser Konzern“ meinen. */
export const selfRefs = (s: GameState, f: FactionId): Record<string, string> => ({
  corp: ref.faction(f),
  brand: ref.brand(f),
  hq: ref.sector(s.hq[f]),
});

/** Dieselben Platzhalter, bereits übersetzt, für Texte außerhalb des Protokolls. */
export const selfNames = (s: GameState, f: FactionId): Params => ({
  corp: FACTIONS[f].name,
  brand: FACTIONS[f].brand,
  hq: sectorName({ id: s.hq[f] }),
});

const LOG_PER_HUMAN = 80;

/** Schreibt ins Protokoll. audience: der Konzern, den es angeht, oder null für alle. */
export function log(
  s: GameState, audience: FactionId | null, key: string, params?: Record<string, string | number>, kind: LogKind = 'info',
): void {
  const entry: LogEntry = params ? { day: s.day, kind, audience, key, params } : { day: s.day, kind, audience, key };
  s.log.push(entry);
  const max = LOG_PER_HUMAN * Math.max(1, s.humans.length);
  if (s.log.length > max) s.log.splice(0, s.log.length - max);
  bus.emit({ type: 'log', entry });
}

// ---------------------------------------------------------------------- Sektoren

export function sectorById(s: GameState, id: string): Sector {
  const sec = s.sectors.find((x) => x.id === id);
  if (!sec) throw new Error(`Unbekannter Sektor: ${id}`);
  return sec;
}

/** Das Hauptquartier eines Konzerns. */
export const hqOf = (s: GameState, f: FactionId): Sector => sectorById(s, s.hq[f]);

/** Wer mindestens die Hälfte hält, kontrolliert den Sektor. */
export function controller(sec: Sector): FactionId | null {
  for (const f of FACTION_IDS) if (sec.influence[f] >= 50) return f;
  return null;
}

export function controlledCount(s: GameState, f: FactionId): number {
  let n = 0;
  for (const sec of s.sectors) if (sec.influence[f] >= 50) n++;
  return n;
}

/** Die stärkste andere Fraktion im Sektor, aus Sicht von corp. */
export function topRival(sec: Sector, corp: FactionId): FactionId | null {
  let best: FactionId | null = null;
  for (const r of FACTION_IDS) {
    if (r === corp) continue;
    if (sec.influence[r] > 0 && (best === null || sec.influence[r] > sec.influence[best])) best = r;
  }
  return best;
}

/**
 * Ändert den Einfluss einer Fraktion. Übersteigt die Summe 100, werden die
 * anderen Fraktionen anteilig verdrängt.
 */
export function addInfluence(s: GameState, sec: Sector, f: FactionId, amount: number): void {
  const before = controller(sec);
  const inf = sec.influence;
  if (s.coop) {
    // Koop: Niemand verdrängt die eigene Seite. Zuwachs geht nur zulasten der Gegenseite und endet
    // dort, wo die eigene Seite den Rest des Sektors schon hält.
    let mates = 0;
    let foes = 0;
    for (const g of FACTION_IDS) {
      if (g === f) continue;
      if (allied(s, f, g)) mates += inf[g];
      else foes += inf[g];
    }
    inf[f] = clamp(inf[f] + amount, 0, Math.max(inf[f], 100 - mates));
    if (inf[f] + mates + foes > 100) {
      const k = foes > 0 ? Math.max(0, 100 - inf[f] - mates) / foes : 0;
      for (const g of FACTION_IDS) if (g !== f && !allied(s, f, g)) inf[g] *= k;
    }
  } else {
    inf[f] = clamp(inf[f] + amount, 0, 100);
    let others = 0;
    for (const g of FACTION_IDS) if (g !== f) others += inf[g];
    if (inf[f] + others > 100) {
      const k = others > 0 ? (100 - inf[f]) / others : 0;
      for (const g of FACTION_IDS) if (g !== f) inf[g] *= k;
    }
  }
  const after = controller(sec);
  if (after === before) return;
  bus.emit({ type: 'flip', sectorId: sec.id, to: after, from: before });
  // Jeder Mensch erfährt es aus seiner Sicht.
  for (const h of FACTION_IDS) {
    if (!isHuman(s, h)) continue;
    if (after === h) log(s, h, 'game.log.flip.gained', { sector: ref.sector(sec), ...selfRefs(s, h) }, 'major');
    else if (before === h) log(s, h, 'game.log.flip.lost', { sector: ref.sector(sec) }, 'bad');
    else if (after && allied(s, h, after)) log(s, h, 'coop.log.flipAlly', { faction: ref.faction(after), sector: ref.sector(sec) }, 'good');
    else if (after) log(s, h, 'game.log.flip.rival', { faction: ref.faction(after), sector: ref.sector(sec) }, 'info');
  }
}

// ----------------------------------------------------------------------- Agenten

export function maxAgents(s: GameState, f: FactionId): number {
  return agentLimit(has(s.corps[f], 'academy') ? 6 : 4, corpMods(s, f));
}

export function makeAgent(s: GameState, f: FactionId, cls: ClassId, level: number, location: string): Agent {
  const stats = { ...CLASSES[cls].stats };
  for (const st of STATS) stats[st] = clamp(stats[st] + Math.floor(rand(s) * 3) - 1, 1, 10);
  for (let i = 1; i < level; i++) {
    const st = pick(s, STATS);
    stats[st] = clamp(stats[st] + 1, 1, 10);
  }
  const trait = rollAgentTrait(s, cls);
  return {
    trait,
    id: s.nextAgentId++,
    name: `${pick(s, FIRST_NAMES)} ${pick(s, LAST_NAMES)}`,
    cls,
    level,
    xp: 0,
    stats: bakeStats(stats, corpMods(s, f), agentMods(trait)),
    strain: 0,
    location,
    status: 'idle',
    op: null,
    recover: 0,
  };
}

/** Kürzester Weg zwischen zwei Sektoren, einschließlich Start und Ziel. */
export function route(s: GameState, from: string, to: string): string[] {
  if (from === to) return [from];
  const prev = new Map<string, string>([[from, from]]);
  let frontier = [from];
  while (frontier.length) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const n of sectorById(s, id).links) {
        if (prev.has(n)) continue;
        prev.set(n, id);
        if (n === to) {
          const path = [to];
          while (path[0] !== from) path.unshift(prev.get(path[0])!);
          return path;
        }
        next.push(n);
      }
    }
    frontier = next;
  }
  return [from, to];
}

export function hops(s: GameState, from: string, to: string): number {
  return route(s, from, to).length - 1;
}
