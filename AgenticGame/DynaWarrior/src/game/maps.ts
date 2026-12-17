import { t } from '../i18n';
import { BOREHOLE, FACTION_IDS, HOLES, HUMAN_START, LAND, LINKS, proj, SECTOR_DEFS, WIN_SECTORS, WORLD_H, WORLD_W } from './data';
import type { Difficulty, FactionId, GameState, TraitId } from './types';

/**
 * Kartenregister. Eine Karte ist reine Stammdaten: Sektoren, Verbindungen, Landflächen, die vier
 * Hauptquartier-Plätze und das Siegziel. Der Spielstand nennt nur ihre Kennung (GameState.map);
 * alles Weitere (Simulation, Ereignisse, Darstellung) liest von dort über mapOf().
 *
 * Regeln für neue Karten:
 * - Sektorkennungen sind über alle Karten hinweg eindeutig (Namen stehen in game.sector.<id>).
 * - Genau ein Sektor mit der Eigenschaft source ist das Bohrloch (borehole).
 * - Vier Plätze (seats), keiner davon das Bohrloch, keine zwei benachbart.
 * - Wer Stammdaten einer Karte ändert, zählt RULES_VERSION (netSession.ts) hoch.
 * - Balance einer Karte, in dieser Reihenfolge (jede Stufe baut auf der vorigen auf):
 *   1. seats.pressure je Platz, bis die Solopartie auf „normal“ von jedem Platz bei rund 60 % liegt,
 *      dann rivalEdge für „leicht“ und „schwer“ (tests/sim.test.ts, „Solo als jeder der vier Konzerne“ und „Karte …“).
 *   2. versus: Wohlstand der Hauptquartiere je Besetzung (MEASURE=2,3,4 MEASURE_MAP=<Karte> MEASURE_SEEDS=1000
 *      npx vitest run tests/sim.test.ts -t Messung). Leer heißt: überall 8.
 *   3. coop: Faktor des Kartells je Besetzung (COOP_MAPS=<Karte> COOP_SEEDS=100 COOP_DIFFS=leicht,normal,schwer
 *      npx vitest run tests/coop.test.ts -t Korridor). Leer heißt: überall 1.
 *   Wer Stufe 1 ändert, misst 2 und 3 nach; die Messwerte stehen in docs/MULTIPLAYER.md, Abschnitt 2.11.
 */

export type Poly = [number, number][];
export type LabelSide = 't' | 'b' | 'l' | 'r';

export interface MapSector {
  id: string;
  /** Nur Rückfall. Angezeigt wird sectorName() aus game.sector.<id>. */
  name: string;
  x: number;
  y: number;
  wealth: number;
  security: number;
  trait?: TraitId;
  /** Bevorzugte Seite der Beschriftung: unten ist Standard. */
  label?: LabelSide;
}

/**
 * Ein Hauptquartier-Platz. hinterland und pressure gleichen die Lage aus, wenn ein Mensch dort sitzt
 * (siehe HUMAN_START in data.ts): Sie stellen die Solopartie ein und gelten in jedem Modus.
 */
export interface SeatDef {
  sector: string;
  hinterland: number;
  pressure: number;
}

/**
 * Platzausgleich im Versus: Wohlstand des Hauptquartiers je Platz, für jede Besetzung des Tisches eigens.
 * Schlüssel ist die Besetzung (die von Menschen besetzten Plätze in fester Reihenfolge, mit „+“ verbunden,
 * siehe tableKey), darunter der Platz. Was fehlt, gilt als VERSUS_HQ_WEALTH.
 *
 * Warum je Besetzung und nicht ein Wert je Platz: Wie gut ein Platz ist, hängt davon ab, wer daneben sitzt.
 * Ein Mensch als Nachbar streitet um dieselben Sektoren, ein KI-Konzern weicht – auf der Weltkarte schlägt
 * Ostrava so Dyna und Meridian Ostrava, während entfernte Plätze einander nichts tun. Die Werte hängen am
 * Platz, nicht am Konzern: Mit „zufälligen Hauptquartieren“ wandern sie mit. Ganze Zahlen, mit Absicht grob;
 * gemessen mit Testspielern (tests/sim.test.ts, „Platzausgleich“), ein Punkt verschiebt rund fünf Prozentpunkte.
 */
export type VersusTable = Record<string, Partial<Record<FactionId, number>>>;

/** Wohlstand eines Hauptquartiers im Mehrspieler, wenn der Platzausgleich nichts anderes sagt. */
export const VERSUS_HQ_WEALTH = 8;

export interface MapDef {
  id: string;
  /** Übersetzt bei jedem Lesen (game.map.<id>.name / .desc). */
  readonly name: string;
  readonly desc: string;
  /** Größe der Kartenfläche in Welteinheiten. */
  w: number;
  h: number;
  /** Der bewohnte Ausschnitt [x0, y0, x1, y1], auf den die Kamera eingepasst wird. */
  view: [number, number, number, number];
  sectors: MapSector[];
  links: [string, string][];
  land: Poly[];
  /** Binnenmeere und Hafenbecken, die aus dem Land ausgeschnitten werden. */
  holes: Poly[];
  /** Die vier Plätze. Der Schlüssel ist der Konzern, der dort ohne „zufällige Hauptquartiere“ sitzt. */
  seats: Record<FactionId, SeatDef>;
  /** Platzausgleich im Versus (siehe VersusTable). */
  versus: VersusTable;
  /**
   * Koop: Faktor auf die Handlungsfreude des Kartells je Besetzung des Bündnisses (Schlüssel wie im Versus:
   * die Plätze der Menschen, siehe tableKey). Gleicht aus, dass ein Kartell in der Kartenmitte oder mit
   * benachbarten Hauptquartieren stärker ist als eines am Rand. Was fehlt, gilt als 1.
   */
  coop: Record<string, number>;
  /** Der Sektor, an dem der Unterton zuerst gemessen wurde. */
  borehole: string;
  /** Sektoren für das Dominion, vor Auflagen und Weltlagen (siehe winTarget in modifiers.ts). */
  winSectors: number;
  /**
   * Feinabgleich der Schwierigkeitsgrade je Karte: Faktor auf Handlungsfreude und Wucht der KI in Solopartien.
   * Derselbe Aufschlag trägt nicht auf jeder Karte gleich weit; ohne den Abgleich lägen „leicht“ und „schwer“
   * je Karte verschieden weit von „normal“ entfernt (Messung: tests/sim.test.ts).
   */
  rivalEdge: Record<Difficulty, number>;
  /** Hilfslinien unter dem Land: senkrechte bei xs, waagrechte bei ys. */
  grid: { xs: number[]; ys: number[] };
  /**
   * Ausschnittkarte: Das Land läuft zum Kartenrand hin aus, und Binnengewässer glühen am Ufer wie die Küste.
   * Die Weltkarte endet ringsum im Ozean und braucht beides nicht.
   */
  fade: boolean;
}

export const DEFAULT_MAP = 'world';

function mapDef(base: Omit<MapDef, 'name' | 'desc'>): MapDef {
  return Object.defineProperties(base as MapDef, {
    name: { enumerable: true, get: () => t(`game.map.${base.id}.name`) },
    desc: { enumerable: true, get: () => t(`game.map.${base.id}.desc`) },
  });
}

const range = (from: number, to: number, step: number): number[] => {
  const out: number[] = [];
  for (let v = from; v <= to; v += step) out.push(v);
  return out;
};

// ----------------------------------------------------------------------- Welt

const worldSeat = (f: FactionId): SeatDef => ({
  sector: SECTOR_DEFS.find((d) => d.hq === f)!.id,
  hinterland: HUMAN_START[f].hinterland,
  pressure: HUMAN_START[f].pressure,
});

const WORLD: MapDef = mapDef({
  id: 'world',
  w: WORLD_W,
  h: WORLD_H,
  // Bewohnter Ausschnitt statt ganzer Welt: Der leere Pazifik bleibt am Rand.
  view: [...proj(-134, 80), ...proj(180, -47)],
  sectors: SECTOR_DEFS.map((d) => {
    const [x, y] = proj(d.lon, d.lat);
    const sec: MapSector = { id: d.id, name: d.name, x, y, wealth: d.wealth, security: d.security };
    if (d.trait) sec.trait = d.trait;
    if (d.label) sec.label = d.label;
    return sec;
  }),
  links: LINKS,
  land: LAND,
  holes: HOLES,
  seats: { dyna: worldSeat('dyna'), helix: worldSeat('helix'), ostrava: worldSeat('ostrava'), meridian: worldSeat('meridian') },
  versus: {
    'dyna+helix': { dyna: 9, helix: 8 },
    'dyna+ostrava': { dyna: 9, ostrava: 7 },
    'helix+ostrava': { helix: 4, ostrava: 10 },
    'dyna+meridian': { dyna: 9, meridian: 7 },
    'helix+meridian': { helix: 8, meridian: 9 },
    'ostrava+meridian': { ostrava: 10, meridian: 5 },
    'dyna+helix+ostrava': { dyna: 10, helix: 7, ostrava: 7 },
    'dyna+helix+meridian': { dyna: 9, helix: 9, meridian: 7 },
    'dyna+ostrava+meridian': { dyna: 10, ostrava: 7, meridian: 5 },
    'helix+ostrava+meridian': { helix: 9, ostrava: 8, meridian: 8 },
    'dyna+helix+ostrava+meridian': { dyna: 10, helix: 7, ostrava: 7, meridian: 5 },
  },
  coop: {
    'dyna+helix': 1.15,
    'dyna+ostrava': 0.92,
    'helix+ostrava': 0.79,
    'dyna+meridian': 0.95,
    'helix+meridian': 0.89,
    'ostrava+meridian': 0.83,
    'dyna+helix+ostrava': 1.01,
    'dyna+helix+meridian': 0.91,
    'dyna+ostrava+meridian': 0.98,
    'helix+ostrava+meridian': 0.89,
  },
  borehole: BOREHOLE,
  winSectors: WIN_SECTORS,
  rivalEdge: { leicht: 1.03, normal: 1, schwer: 0.96 },
  grid: { xs: range(-180, 200, 20).map((lon) => proj(lon, 0)[0]), ys: range(-60, 80, 20).map((lat) => proj(0, lat)[1]) },
  fade: false,
});

// --------------------------------------------------------------- Mare Nostrum
//
// Das Mittelmeer als Ring: dreizehn Küstensektoren rund um das Becken, die vier Plätze im Westen, Norden,
// Osten und Süden. Quer über das Meer führen nur drei Wege (Sardinien, der Stiefel, Kreta); wer auf die
// andere Seite will, fährt sonst außen herum. Das Bohrfeld liegt mitten im Ring am Ätna.

const MEDI_W = 2000;
const MEDI_H = 1470;
/** Längen-/Breitengrad auf die Karte des Mittelmeers (Breite gestreckt wie bei der Weltkarte). */
const medi = (lon: number, lat: number): [number, number] => [Math.round((lon + 12) * 37), Math.round((50.8 - lat) * 55.5)];
const mediPolys = (polys: Poly[]): Poly[] => polys.map((p) => p.map(([lon, lat]) => medi(lon, lat)));

type MediRow = [id: string, name: string, lon: number, lat: number, wealth: number, security: number, trait?: TraitId | null, label?: LabelSide];
const MEDI_SECTORS: MediRow[] = [
  ['tng', 'Pillars Gate', -5.5, 35.6, 6, 5, null, 'l'],
  ['bcn', 'Catalan Shelf', 2.0, 41.5, 8, 7, null, 'l'],
  ['mrs', 'Rhône Delta Stack', 5.2, 43.9, 6, 5, 'archive', 't'],
  ['mil', 'Lombard Grid', 9.6, 45.6, 7, 5, null, 't'],
  ['spl', 'Dinaric Bastion', 16.8, 43.9, 8, 7, null, 't'],
  ['ath', 'Piraeus Lattice', 23.2, 38.4, 5, 4, 'slum', 'l'],
  ['mma', 'Marmara Span', 29.5, 40.4, 7, 5, null, 'r'],
  ['lev', 'Levant Spire', 35.6, 32.6, 8, 7, null, 'r'],
  ['alx', 'Pharos Array', 30.0, 30.6, 6, 5, 'slum', 'b'],
  ['ben', 'Cyrenaica Works', 21.0, 32.0, 5, 4, 'slum', 'b'],
  ['tri', 'Tripolis Biosphere', 13.2, 32.3, 8, 7, null, 'l'],
  ['tun', 'Carthage Library', 9.6, 36.2, 7, 6, 'archive', 'l'],
  ['alg', 'Casbah Stack', 2.8, 36.3, 6, 5, 'slum', 'b'],
  ['rom', 'Tiber Archive', 12.6, 41.9, 6, 6, 'archive', 'r'],
  ['sar', 'Tyrrhenian Freeport', 9.0, 40.0, 6, 4, 'finance', 'l'],
  ['sic', 'Etna Borefield', 14.4, 37.5, 2, 2, 'source', 'r'],
  ['cre', 'Minos Freeport', 24.9, 35.2, 6, 4, 'finance', 'b'],
  ['cyp', 'Kypros Vault', 33.2, 35.0, 5, 5, 'archive', 't'],
  ['sir', 'Sirte Solar Field', 17.8, 29.7, 6, 5, null, 'b'],
];

/** Küstenlinien als [Länge, Breite], grob wie die der Weltkarte. Die Ränder liegen außerhalb der Kartenfläche. */
const MEDI_LAND: Poly[] = mediPolys([
  // Europa, Kleinasien, Levante und Nordafrika: eine Landmasse rund um das Becken, offen nur bei Gibraltar.
  [
    [1.7, 53], [1.6, 50.9], [1.4, 50.1], [0.1, 49.5], [-1.2, 49.35], [-1.9, 49.7], [-1.6, 48.65], [-3, 48.8], [-4.7, 48.4], [-4.3, 47.8],
    [-2.8, 47.5], [-2.1, 47.1], [-1.2, 46.1], [-1.1, 44.6], [-1.6, 43.4], [-3.8, 43.45], [-5.8, 43.6], [-8, 43.7], [-9.2, 43.1],
    [-8.8, 42.1], [-8.7, 41.1], [-9.4, 38.8], [-8.9, 37], [-7.4, 37.2], [-6.4, 36.7], [-5.6, 36], [-5.3, 36.15], [-4.4, 36.7],
    [-2.2, 36.75], [-0.7, 37.6], [0.2, 38.75], [-0.3, 39.5], [0.9, 41], [2.2, 41.35], [3.2, 42.3], [3, 43.2], [4, 43.5], [5.4, 43.25],
    [6.6, 43.2], [7.4, 43.75], [8.9, 44.4], [10.2, 43.9], [10.5, 42.9], [11.8, 42.1], [12.3, 41.7], [13, 41.25], [14.2, 40.8],
    [15, 40.2], [15.7, 40], [16.1, 39], [15.65, 38], [16.1, 37.95], [16.6, 38.6], [17.15, 39], [16.6, 39.7], [17, 40.45],
    [18, 39.95], [18.4, 39.8], [18.5, 40.15], [17.95, 40.65], [16.9, 41.1], [16, 41.45], [16.2, 41.9], [15.2, 41.9], [14.2, 42.5],
    [13.6, 43.5], [12.6, 44], [12.3, 44.5], [12.4, 45.3], [13.6, 45.7], [13.6, 45.1], [13.9, 44.8], [14.4, 45.3], [14.9, 44.9],
    [15.2, 44.1], [16.4, 43.5], [17.6, 42.9], [18.1, 42.65], [19.2, 41.9], [19.5, 41.3], [19.4, 40.4], [20, 39.7], [20.7, 38.95],
    [21.1, 38.3], [21.4, 37.8], [21.6, 36.8], [22.4, 36.5], [23.1, 36.5], [22.8, 37.4], [23.5, 37.9], [24, 37.7], [24, 38.2],
    [23, 39], [22.9, 39.4], [22.6, 40.4], [23.8, 40], [24.3, 40.6], [24.4, 40.9], [25.9, 40.85], [26.1, 40.6], [26.2, 40.05],
    [26.2, 39.5], [26.9, 39], [26.4, 38.3], [27.1, 38.4], [27.3, 37], [28.2, 36.6], [29.1, 36.6], [29.6, 36.1], [30.6, 36.8],
    [32, 36.5], [32.8, 36], [34.6, 36.8], [36.2, 36.6], [35.8, 36], [35.8, 35.5], [35.6, 34], [35, 32.8], [34.5, 31.5],
    [33.8, 31.1], [32.3, 31.25], [31, 31.6], [29.9, 31.2], [28.9, 30.85], [27.2, 31.35], [25.2, 31.55], [23.9, 32.05],
    [23.1, 32.6], [21.6, 32.9], [20.1, 32.1], [20, 30.9], [19.2, 30.3], [17.6, 30.95], [16.6, 31.2], [15.2, 32.35], [13.2, 32.9],
    [11.6, 33.1], [10.1, 33.9], [10.8, 34.75], [11.1, 35.5], [10.6, 35.8], [10.6, 36.4], [11.1, 37.05], [10.3, 36.85],
    [9.9, 37.3], [8.6, 36.95], [7.8, 36.9], [6.6, 37.05], [5.1, 36.75], [3.1, 36.8], [1, 36.5], [-0.6, 35.75], [-2, 35.1],
    [-2.9, 35.3], [-4, 35.2], [-5.3, 35.9], [-5.9, 35.8], [-6.3, 34.9], [-6.8, 34.05], [-7.6, 33.6], [-9.3, 32.6], [-9.8, 31.5],
    [-9.7, 30.4], [-10.1, 29.4], [-11.5, 28.3], [-13, 27.9], [-14.5, 26.5], [-14.5, 22], [45, 22], [45, 53],
  ],
  // Südengland
  [[-5.7, 50.05], [-3.5, 50.2], [-2, 50.6], [0, 50.75], [1, 50.9], [1.4, 51.2], [1.4, 53], [-5.5, 53], [-5.2, 51]],
  // Balearen, Korsika, Sardinien
  [[2.35, 39.6], [3.1, 39.95], [3.45, 39.7], [3.1, 39.3], [2.7, 39.4]],
  [[1.2, 39.05], [1.6, 39.1], [1.5, 38.85], [1.25, 38.85]],
  [[9.35, 43], [9.55, 42.1], [9.2, 41.4], [8.8, 41.55], [8.6, 42.35], [9, 42.7]],
  [[9.2, 41.25], [9.8, 40.5], [9.6, 39.2], [8.9, 38.9], [8.4, 39.1], [8.45, 40.3], [8.15, 40.9], [8.8, 41]],
  // Sizilien, Malta
  [[12.45, 38], [13.35, 38.2], [15.55, 38.25], [15.1, 37.45], [15.3, 37.05], [15.1, 36.65], [14.3, 36.95], [13.5, 37.3], [12.45, 37.75]],
  [[14.3, 36], [14.6, 35.95], [14.5, 35.8]],
  // Kreta, Rhodos, Lesbos, Naxos, Zypern
  [[23.55, 35.6], [24.1, 35.6], [25.1, 35.35], [26.3, 35.3], [26.2, 35], [25, 34.92], [24, 35.15], [23.5, 35.25]],
  [[27.8, 36.25], [28.25, 36.45], [28.1, 35.9], [27.75, 35.95]],
  [[25.9, 39.2], [26.6, 39.35], [26.5, 39], [26, 39]],
  [[25.4, 37.2], [25.6, 37.1], [25.5, 36.95], [25.35, 37]],
  [[32.3, 35.05], [33, 35.35], [34.6, 35.7], [34, 34.95], [33, 34.6], [32.4, 34.7]],
]);

const MEDI_HOLES: Poly[] = mediPolys([
  // Schwarzes Meer
  [
    [28.1, 41.6], [27.6, 42.6], [28, 43.3], [28.7, 44.2], [29.7, 45.2], [30.7, 46.5], [32, 46.5], [33.6, 46.1], [32.6, 45.35],
    [33.5, 44.6], [34.2, 44.4], [35.4, 45], [36.5, 45.2], [37.3, 45.3], [37.8, 44.7], [39.7, 43.6], [41.6, 42.2], [41.6, 41.6],
    [40, 41], [38.4, 40.95], [36.3, 41.3], [35, 42], [33.8, 42], [31.4, 41.2], [29.1, 41.25],
  ],
  // Marmarameer
  [[27.2, 40.95], [28.9, 41], [29.6, 40.75], [28.9, 40.4], [27.5, 40.4], [26.9, 40.55]],
  // Rotes Meer mit dem Golf von Sues und dem Golf von Akaba
  [
    [32.4, 30], [32.7, 29.2], [33.3, 28.2], [33.9, 27.3], [34.6, 25.5], [35.6, 22], [39.5, 22], [37.2, 25], [35.6, 27.4],
    [35, 28.1], [34.95, 29.5], [34.6, 28.2], [34.25, 27.75], [33.6, 28.3], [33.1, 29], [32.7, 29.9],
  ],
]);

const MEDI: MapDef = mapDef({
  id: 'medi',
  w: MEDI_W,
  h: MEDI_H,
  view: [130, 200, 1880, 1370],
  sectors: MEDI_SECTORS.map(([id, name, lon, lat, wealth, security, trait, label]) => {
    const [x, y] = medi(lon, lat);
    const sec: MapSector = { id, name, x, y, wealth, security };
    if (trait) sec.trait = trait;
    if (label) sec.label = label;
    return sec;
  }),
  links: [
    // Der Ring, im Uhrzeigersinn. Die vier Plätze liegen in den vier Himmelsrichtungen, je zwei Sektoren dazwischen.
    ['bcn', 'mrs'], ['mrs', 'mil'], ['mil', 'spl'], ['spl', 'ath'], ['ath', 'mma'], ['mma', 'lev'], ['lev', 'alx'],
    ['alx', 'ben'], ['ben', 'tri'], ['tri', 'tun'], ['tun', 'alg'], ['alg', 'bcn'],
    // Hinterland: Jeder Platz hat einen dritten Nachbarn abseits des Rings.
    ['tng', 'bcn'], ['tng', 'alg'], ['rom', 'spl'], ['rom', 'mil'], ['cyp', 'lev'], ['cyp', 'mma'], ['sir', 'tri'], ['sir', 'ben'],
    // Die wenigen Wege quer über das Meer treffen sich am Bohrfeld unter dem Ätna.
    ['sar', 'mrs'], ['sar', 'sic'], ['cre', 'alx'], ['cre', 'sic'], ['sic', 'ath'], ['sic', 'tun'],
  ],
  land: MEDI_LAND,
  holes: MEDI_HOLES,
  seats: {
    dyna: { sector: 'bcn', hinterland: 50, pressure: 1.22 },
    helix: { sector: 'tri', hinterland: 50, pressure: 1.1 },
    ostrava: { sector: 'spl', hinterland: 50, pressure: 1.27 },
    meridian: { sector: 'lev', hinterland: 50, pressure: 1.17 },
  },
  versus: {
    'dyna+helix': { dyna: 9, helix: 7 },
    'dyna+ostrava': { dyna: 9, ostrava: 8 },
    'helix+ostrava': { helix: 6, ostrava: 10 },
    'dyna+meridian': { dyna: 10, meridian: 5 },
    'helix+meridian': { helix: 9, meridian: 8 },
    'ostrava+meridian': { ostrava: 10, meridian: 6 },
    'dyna+helix+ostrava': { dyna: 8, helix: 7, ostrava: 9 },
    'dyna+helix+meridian': { dyna: 7, helix: 9, meridian: 9 },
    'dyna+ostrava+meridian': { dyna: 8, ostrava: 9, meridian: 6 },
    'helix+ostrava+meridian': { helix: 8, ostrava: 10, meridian: 7 },
    'dyna+helix+ostrava+meridian': { dyna: 7, helix: 9, ostrava: 9, meridian: 8 },
  },
  coop: {
    'dyna+helix': 0.99,
    'dyna+ostrava': 0.81,
    'helix+ostrava': 0.84,
    'dyna+meridian': 0.86,
    'helix+meridian': 0.99,
    'ostrava+meridian': 0.95,
    'dyna+helix+ostrava': 0.9,
    'dyna+helix+meridian': 1,
    'dyna+ostrava+meridian': 0.9,
    'helix+ostrava+meridian': 0.98,
  },
  borehole: 'sic',
  winSectors: 11,
  rivalEdge: { leicht: 1, normal: 1, schwer: 1.06 },
  grid: { xs: range(-10, 45, 5).map((lon) => medi(lon, 0)[0]), ys: range(25, 50, 5).map((lat) => medi(0, lat)[1]) },
  fade: true,
});

// ------------------------------------------------------------------ Tidewater
//
// Eine ertrunkene Megastadt: vier Stadtteile auf vier Ufern, dicht verbaut, und zwischen ihnen nur
// Wasser. Hinüber führen drei Brücken am Rand, die Insel in der Mitte und die Bohrinsel in der Bucht.
// Der Graph ist beinahe symmetrisch (jeder Platz hat drei Nachbarn im eigenen Viertel); eng wird es
// an den Übergängen.

const TIDE_W = 1900;
const TIDE_H = 1300;

/** Ein Achteck als Inselchen oder Plattform. */
const blob = (cx: number, cy: number, r: number): Poly =>
  [0, 1, 2, 3, 4, 5, 6, 7].map((i) => {
    const a = (i / 8) * Math.PI * 2 + 0.3;
    const k = i % 2 ? 0.82 : 1;
    return [Math.round(cx + Math.cos(a) * r * k), Math.round(cy + Math.sin(a) * r * k * 0.85)] as [number, number];
  });

const TIDE: MapDef = mapDef({
  id: 'tide',
  w: TIDE_W,
  h: TIDE_H,
  view: [190, 60, 1760, 1420],
  sectors: [
    // Nordwest: Glaswall
    { id: 'gla', name: 'Glasswall Heights', x: 365, y: 390, wealth: 8, security: 7, label: 'l' },
    { id: 'nrg', name: 'Northgate', x: 765, y: 170, wealth: 5, security: 5, label: 't' },
    { id: 'fer', name: 'Ferrymead', x: 530, y: 478, wealth: 5, security: 4, trait: 'slum', label: 'b' },
    { id: 'cha', name: 'Chandlery Row', x: 715, y: 375, wealth: 7, security: 5, trait: 'archive', label: 'r' },
    // Nordost: Gießerei
    { id: 'fou', name: 'Foundry Bank', x: 1560, y: 250, wealth: 8, security: 7, label: 'r' },
    { id: 'rai', name: 'Railhead', x: 1235, y: 175, wealth: 6, security: 5, label: 't' },
    { id: 'sla', name: 'Slagmarsh', x: 1610, y: 555, wealth: 4, security: 3, trait: 'slum', label: 'r' },
    { id: 'kil', name: 'Kiln Row', x: 1270, y: 490, wealth: 8, security: 5, label: 'r' },
    // Südost: Laternenkai
    { id: 'lan', name: 'Lantern Quay', x: 1560, y: 1100, wealth: 8, security: 7, label: 'r' },
    { id: 'ori', name: 'Orchid Market', x: 1600, y: 890, wealth: 7, security: 4, label: 'r' },
    { id: 'jet', name: 'Jetty Nine', x: 1240, y: 1135, wealth: 4, security: 3, trait: 'slum', label: 'b' },
    { id: 'sal', name: 'Saltworks', x: 1280, y: 905, wealth: 7, security: 5, trait: 'archive', label: 'r' },
    // Südwest: die Barriereinsel
    { id: 'grn', name: 'Greenhouse Reach', x: 370, y: 1065, wealth: 8, security: 7, label: 'l' },
    { id: 'dun', name: 'Dune Barrier', x: 335, y: 765, wealth: 6, security: 4, label: 'l' },
    { id: 'brk', name: 'Breakwater', x: 650, y: 1105, wealth: 4, security: 3, trait: 'slum', label: 'b' },
    { id: 'mar', name: 'Marrow Street', x: 630, y: 790, wealth: 8, security: 5, label: 'l' },
    // Die Insel in der Mitte und die Bohrinsel in der Bucht
    { id: 'exc', name: 'Exchange Island', x: 955, y: 560, wealth: 8, security: 7, trait: 'finance', label: 't' },
    { id: 'vau', name: 'Vault Stacks', x: 945, y: 770, wealth: 8, security: 7, trait: 'finance', label: 'r' },
    { id: 'rig', name: 'Tidewell Rig', x: 950, y: 1085, wealth: 2, security: 2, trait: 'source', label: 'b' },
  ],
  links: [
    ['gla', 'nrg'], ['gla', 'fer'], ['gla', 'cha'], ['nrg', 'cha'], ['fer', 'cha'],
    ['fou', 'rai'], ['fou', 'sla'], ['fou', 'kil'], ['rai', 'kil'], ['sla', 'kil'],
    ['lan', 'ori'], ['lan', 'jet'], ['lan', 'sal'], ['ori', 'sal'], ['jet', 'sal'],
    ['grn', 'dun'], ['grn', 'brk'], ['grn', 'mar'], ['dun', 'mar'], ['brk', 'mar'],
    // Brücken am Rand.
    ['nrg', 'rai'], ['sla', 'ori'], ['dun', 'fer'],
    // Über die Insel.
    ['cha', 'exc'], ['kil', 'exc'], ['mar', 'vau'], ['sal', 'vau'], ['exc', 'vau'],
    // Über die Bohrinsel: der einzige Weg quer über die Bucht.
    ['rig', 'vau'], ['rig', 'brk'], ['rig', 'jet'],
  ],
  land: [
    // Nordwestufer
    [
      [190, -80], [975, -80], [965, 60], [935, 180], [915, 300], [880, 400], [840, 470], [790, 520], [700, 540], [600, 525],
      [500, 545], [400, 560], [300, 545], [235, 560], [190, 520], [205, 420], [170, 330], [200, 230], [175, 130], [220, 40],
    ],
    // Nordostufer
    [
      [1090, -80], [1980, -80], [1980, 700], [1800, 720], [1650, 700], [1500, 725], [1350, 700], [1220, 690], [1150, 650],
      [1130, 580], [1120, 480], [1085, 400], [1040, 300], [1060, 180], [1080, 60],
    ],
    // Die Insel in der Mitte
    [[965, 445], [1020, 500], [1045, 600], [1040, 700], [1010, 800], [960, 875], [905, 860], [870, 780], [860, 680], [870, 570], [905, 490]],
    // Barriereinsel im Südwesten
    [
      [250, 665], [330, 650], [450, 665], [560, 645], [680, 650], [770, 640], [790, 720], [780, 820], [800, 900], [780, 980],
      [740, 1060], [750, 1150], [700, 1220], [600, 1250], [480, 1230], [380, 1255], [280, 1210], [215, 1120], [190, 1000],
      [215, 880], [185, 770],
    ],
    // Südostufer
    [
      [1180, 800], [1300, 790], [1450, 815], [1600, 800], [1780, 825], [1980, 810], [1980, 1380], [1180, 1380], [1150, 1250],
      [1170, 1150], [1120, 1060], [1090, 970], [1100, 880],
    ],
    // Bohrinsel und ein paar Sandbänke
    blob(950, 1085, 34),
    blob(120, 610, 30),
    blob(95, 900, 22),
    blob(840, 1215, 24),
    blob(1040, 1230, 18),
  ],
  holes: [],
  seats: {
    dyna: { sector: 'gla', hinterland: 60, pressure: 1.1 },
    helix: { sector: 'grn', hinterland: 60, pressure: 1.07 },
    ostrava: { sector: 'fou', hinterland: 60, pressure: 1.1 },
    meridian: { sector: 'lan', hinterland: 65, pressure: 1.08 },
  },
  versus: {
    'dyna+helix': { dyna: 9, helix: 7 },
    'dyna+ostrava': { dyna: 9, ostrava: 8 },
    'dyna+meridian': { dyna: 9, meridian: 8 },
    'ostrava+meridian': { ostrava: 9, meridian: 7 },
    'dyna+helix+ostrava': { dyna: 9, helix: 8, ostrava: 7 },
    'dyna+helix+meridian': { dyna: 8, helix: 9, meridian: 8 },
    'dyna+ostrava+meridian': { dyna: 7, ostrava: 10, meridian: 8 },
    'helix+ostrava+meridian': { helix: 7, ostrava: 8, meridian: 9 },
    'dyna+helix+ostrava+meridian': { dyna: 8, helix: 7, ostrava: 8, meridian: 8 },
  },
  coop: {
    'dyna+helix': 0.84,
    'dyna+ostrava': 0.81,
    'helix+ostrava': 0.78,
    'dyna+meridian': 0.8,
    'helix+meridian': 0.8,
    'ostrava+meridian': 0.84,
    'dyna+helix+ostrava': 0.85,
    'dyna+helix+meridian': 0.89,
    'dyna+ostrava+meridian': 0.85,
    'helix+ostrava+meridian': 0.89,
  },
  borehole: 'rig',
  winSectors: 12,
  rivalEdge: { leicht: 1.05, normal: 1, schwer: 0.96 },
  grid: { xs: range(100, 1800, 100), ys: range(100, 1200, 100) },
  fade: true,
});

// ------------------------------------------------------------------- Register

export const MAPS: MapDef[] = [WORLD, MEDI, TIDE];
export const MAP_IDS: string[] = MAPS.map((m) => m.id);
const MAP_BY_ID = new Map(MAPS.map((m) => [m.id, m]));

export const isMapId = (id: unknown): id is string => typeof id === 'string' && MAP_BY_ID.has(id);

/** Die Karte zu einer Kennung. Unbekanntes fällt auf die Weltkarte zurück. */
export function mapOf(id: string | null | undefined): MapDef {
  return (id && MAP_BY_ID.get(id)) || WORLD;
}

/** Die Karte, auf der eine Partie läuft. */
export const mapOfState = (s: Pick<GameState, 'map'>): MapDef => mapOf(s.map);

/** Der Schlüssel des Platzes, auf dem ein Konzern in dieser Partie sitzt: der Konzern, dem der Platz angestammt gehört. */
export function seatKeyOf(s: Pick<GameState, 'map' | 'hq'>, f: FactionId): FactionId {
  const seats = mapOf(s.map).seats;
  const home = s.hq[f];
  for (const k of FACTION_IDS) if (seats[k].sector === home) return k;
  return f;
}

/** Der Platz, auf dem ein Konzern in dieser Partie sitzt (mit „zufälligen Hauptquartieren“ nicht sein angestammter). */
export const seatOf = (s: Pick<GameState, 'map' | 'hq'>, f: FactionId): SeatDef => mapOf(s.map).seats[seatKeyOf(s, f)];

/** Schlüssel einer Tischbesetzung für den Platzausgleich: die von den genannten Konzernen besetzten Plätze, z. B. „dyna+ostrava“. */
export function tableKey(s: Pick<GameState, 'map' | 'hq'>, humans: readonly FactionId[]): string {
  const taken = humans.map((h) => seatKeyOf(s, h));
  return FACTION_IDS.filter((k) => taken.includes(k)).join('+');
}

/** Koop: Faktor auf die Handlungsfreude des Kartells für das Bündnis der genannten Konzerne (coop in MapDef). */
export function coopLineupFactor(s: Pick<GameState, 'map' | 'hq'>, humans: readonly FactionId[]): number {
  return mapOf(s.map).coop[tableKey(s, humans)] ?? 1;
}

/** Versus: Wohlstand des Hauptquartiers von f, wenn die genannten Konzerne von Menschen geführt werden (siehe VersusTable). */
export function versusHqWealth(s: Pick<GameState, 'map' | 'hq'>, humans: readonly FactionId[], f: FactionId): number {
  return mapOf(s.map).versus[tableKey(s, humans)]?.[seatKeyOf(s, f)] ?? VERSUS_HQ_WEALTH;
}

/**
 * Verteilung der Konzerne auf die Plätze: ohne shuffle der angestammte Platz, mit shuffle eine
 * Permutation aus einem eigenen Strom des Startwerts (verbraucht nichts aus dem Zufall der Partie).
 */
export function assignHq(map: MapDef, seed: number, shuffle: boolean): Record<FactionId, string> {
  const order = [...FACTION_IDS];
  if (shuffle) {
    let h = (seed ^ 0x3c6ef372) | 0;
    const next = (): number => {
      h = (h + 0x6d2b79f5) | 0;
      let v = h;
      v = Math.imul(v ^ (v >>> 15), v | 1);
      v ^= v + Math.imul(v ^ (v >>> 7), v | 61);
      return ((v ^ (v >>> 14)) >>> 0) / 4294967296;
    };
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(next() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
  }
  const out = {} as Record<FactionId, string>;
  FACTION_IDS.forEach((seat, i) => {
    out[order[i]] = map.seats[seat].sector;
  });
  return out;
}

/**
 * Texte, die einen Schauplatz der Weltkarte beim Namen nennen, und die es deshalb in Varianten gibt
 * (<Schlüssel>.<Variante>, siehe setTextVariants in i18n): bore je Karte (Kennung der Karte), hq einmal
 * ohne Ortsnamen (Variante any) für alle Partien, in denen Meridian nicht im Kantō-Gitter sitzt.
 * tests/maps.test.ts prüft, dass es jede Variante auf Englisch und Deutsch gibt.
 */
export const PLACE_TEXTS = {
  bore: [
    'story.borehole.title', 'story.borehole.text', 'story.borehole.c0.result', 'story.res50.c1.label', 'story.res50.c1.result',
    'game.directive.deeplisten.desc', 'mods.doctrine.survey.desc', 'mods.condition.quietyear.desc',
  ],
  hq: ['story.truce.title', 'story.meridian_custody.text'],
} as const;

/** Die Varianten, die für eine Partie gelten (Reihenfolge = Vorrang). Weltkarte mit angestammten Plätzen: keine. */
export function textVariants(mapId: string | null | undefined, shuffleHq: boolean): string[] {
  const map = mapOf(mapId);
  if (map.id !== DEFAULT_MAP) return [map.id, 'any'];
  return shuffleHq ? ['any'] : [];
}

/** Karte der Tagesdirektive: hängt nur vom Startwert des Tages ab. */
export function mapForSeed(seed: number): string {
  let v = (seed ^ 0x7f4a7c15) | 0;
  v = Math.imul(v ^ (v >>> 16), 0x85ebca6b);
  v = Math.imul(v ^ (v >>> 13), 0xc2b2ae35);
  v ^= v >>> 16;
  return MAP_IDS[(v >>> 0) % MAP_IDS.length];
}
