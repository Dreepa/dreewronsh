import { t } from '../i18n';
import type { ClassId, Difficulty, DirectiveId, FactionId, OpId, RivalId, Stat, TraitId } from './types';

/**
 * Hängt Texteigenschaften an, die bei jedem Lesen übersetzt werden. Ein
 * Sprachwechsel wirkt damit sofort, ohne dass Aufrufer etwas ändern müssen.
 * Wer ein solches Objekt kopiert ({ ...def }), friert den Text ein.
 */
function withText<T extends object, K extends string>(base: T, keys: Record<K, string>): T & Record<K, string> {
  for (const prop of Object.keys(keys) as K[]) {
    Object.defineProperty(base, prop, { enumerable: true, get: () => t(keys[prop]) });
  }
  return base as T & Record<K, string>;
}
/** name und desc aus game.<prefix>.name und game.<prefix>.desc. */
const described = <T extends object>(prefix: string, base: T): T & { name: string; desc: string } =>
  withText(base, { name: `game.${prefix}.name`, desc: `game.${prefix}.desc` });

export const WORLD_W = 2000;
export const WORLD_H = 1180;
/** Hauptquartier von Dyna. Für alle Konzerne: HQ_OF. */
export const HQ = 'nrs';
/** Der Ort, an dem der Unterton zuerst gemessen wurde. */
export const BOREHOLE = 'nor';
export const WIN_SECTORS = 11;

/** Längen-/Breitengrad auf Weltkoordinaten. */
export const proj = (lon: number, lat: number): [number, number] => [(lon + 170) * 5.5 + 30, (80 - lat) * 8.5 + 20];

export const FACTION_IDS: FactionId[] = ['dyna', 'helix', 'ostrava', 'meridian'];
export const RIVAL_IDS: RivalId[] = ['helix', 'ostrava', 'meridian'];

const faction = (id: FactionId, color: string) =>
  withText({ color }, {
    name: `game.faction.${id}.name`, short: `game.faction.${id}.short`, brand: `game.faction.${id}.brand`,
    motto: `game.faction.${id}.motto`, style: `game.faction.${id}.style`,
  });

/** brand: Markenname im Fließtext („Dyna-Techniker“). style: Ein Satz zur Ausgangslage, für die Konzernwahl. */
export const FACTIONS: Record<FactionId, { name: string; short: string; brand: string; color: string; motto: string; style: string }> = {
  dyna: faction('dyna', '#19e3ff'),
  helix: faction('helix', '#8dff4f'),
  ostrava: faction('ostrava', '#ff8a2a'),
  meridian: faction('meridian', '#ff3d81'),
};

export interface DifficultyDef {
  id: Difficulty;
  name: string;
  desc: string;
  /** Startkapital. */
  credits: number;
  /** Faktor auf die Handlungsfreude der Rivalen. */
  activity: number;
  /** Faktor auf die Wucht ihrer Züge. */
  strength: number;
  /** Vor diesem Tag kündigen Rivalen keine Vorhaben an. */
  grace: number;
  /** Ab diesem Tag stimmen sich die Rivalen gegen uns ab. */
  cartelDay: number;
}

const difficulty = (id: Difficulty, rest: Omit<DifficultyDef, 'id' | 'name' | 'desc'>): DifficultyDef =>
  described(`difficulty.${id}`, { id, ...rest });

export const DIFFICULTIES: DifficultyDef[] = [
  difficulty('leicht', { credits: 2200, activity: 0.9, strength: 0.9, grace: 60, cartelDay: 620 }),
  difficulty('normal', { credits: 1500, activity: 1, strength: 1, grace: 30, cartelDay: 480 }),
  difficulty('schwer', { credits: 1100, activity: 1.12, strength: 1.12, grace: 15, cartelDay: 380 }),
];
export const DIFFICULTY_BY_ID: Record<Difficulty, DifficultyDef> = {
  leicht: DIFFICULTIES[0],
  normal: DIFFICULTIES[1],
  schwer: DIFFICULTIES[2],
};

/**
 * Ausgangslage je Konzern, wenn ein Mensch ihn führt. Dyna in der Kartenmitte ist der Maßstab;
 * die anderen sitzen geschützter und zahlen dafür: weniger Einfluss im Umland (hinterland, Summe
 * über alle Nachbarn des Hauptquartiers) und KI-Konzerne, die gegen sie entschlossener vorgehen
 * (pressure, Faktor auf Handlungsfreude und Wucht).
 */
export const HUMAN_START: Record<FactionId, { hinterland: number; pressure: number }> = {
  dyna: { hinterland: 60, pressure: 1 },
  helix: { hinterland: 50, pressure: 1.1 },
  ostrava: { hinterland: 60, pressure: 1.12 },
  meridian: { hinterland: 50, pressure: 1.16 },
};

export const RESONANCE_COLOR = '#b9a6ff';

export const TRAITS: Record<TraitId, { name: string; desc: string }> = {
  finance: described('trait.finance', {}),
  archive: described('trait.archive', {}),
  slum: described('trait.slum', {}),
  source: described('trait.source', {}),
};

export interface SectorDef {
  id: string;
  /** Nur Rückfall. Angezeigt wird sectorName() aus game.sector.<id>. */
  name: string;
  lon: number;
  lat: number;
  wealth: number;
  security: number;
  hq?: FactionId;
  trait?: TraitId;
  /** Seite der Beschriftung: unten ist Standard. */
  label?: 't' | 'l' | 'r';
}

export const SECTOR_DEFS: SectorDef[] = [
  { id: 'nrs', name: 'New Rhine Sprawl', lon: 11, lat: 47.5, wealth: 7, security: 6, hq: 'dyna', label: 'l' },
  { id: 'lon', name: 'Thames Arcology', lon: -5, lat: 57, wealth: 8, security: 6, trait: 'finance', label: 't' },
  { id: 'mos', name: 'Moskva Ring', lon: 40, lat: 57, wealth: 6, security: 8, hq: 'ostrava', label: 't' },
  { id: 'ist', name: 'Bosphorus Lock', lon: 33, lat: 40, wealth: 5, security: 4, label: 'r' },
  { id: 'cai', name: 'Nile Delta Complex', lon: 31, lat: 28, wealth: 4, security: 3, trait: 'slum', label: 'l' },
  { id: 'lag', name: 'Lagos Deep City', lon: 3.4, lat: 6.5, wealth: 5, security: 3, trait: 'slum' },
  { id: 'jnb', name: 'Rand Shaft City', lon: 28, lat: -26, wealth: 4, security: 4 },
  { id: 'dub', name: 'Gulf Vertical', lon: 55, lat: 25, wealth: 9, security: 7, trait: 'finance', label: 'r' },
  { id: 'mum', name: 'Mumbai Stack', lon: 73, lat: 19, wealth: 6, security: 4, trait: 'slum' },
  { id: 'sha', name: 'Pearl River Continuum', lon: 114, lat: 22.5, wealth: 8, security: 6, trait: 'archive' },
  { id: 'tok', name: 'Kantō Grid', lon: 139.7, lat: 35.7, wealth: 9, security: 8, hq: 'meridian', label: 'r' },
  { id: 'sgp', name: 'Malacca Node', lon: 104, lat: 1.3, wealth: 7, security: 5, trait: 'archive' },
  { id: 'syd', name: 'Southern Cross Enclave', lon: 151, lat: -34, wealth: 5, security: 5 },
  { id: 'nyc', name: 'Atlantic Corridor', lon: -74, lat: 40.7, wealth: 9, security: 8, hq: 'helix' },
  { id: 'lax', name: 'Pacific Rim', lon: -118, lat: 34, wealth: 7, security: 5, trait: 'archive' },
  { id: 'mex', name: 'Tenochtitlan Basin', lon: -99, lat: 19.4, wealth: 4, security: 3, trait: 'slum' },
  { id: 'sao', name: 'Paulista Swarm', lon: -46.6, lat: -23.5, wealth: 5, security: 4 },
  { id: 'nor', name: 'Borefield North', lon: -42, lat: 72, wealth: 2, security: 2, trait: 'source', label: 't' },
];

export const LINKS: [string, string][] = [
  ['nrs', 'lon'], ['nrs', 'ist'], ['nrs', 'cai'], ['lon', 'nyc'], ['lon', 'nor'], ['nor', 'nyc'],
  ['mos', 'ist'], ['mos', 'sha'], ['mos', 'dub'], ['ist', 'cai'], ['ist', 'dub'],
  ['cai', 'lag'], ['cai', 'dub'], ['cai', 'jnb'], ['lag', 'jnb'], ['lag', 'sao'], ['jnb', 'syd'],
  ['dub', 'mum'], ['mum', 'sha'], ['mum', 'sgp'], ['sha', 'tok'], ['sha', 'sgp'], ['tok', 'syd'], ['sgp', 'syd'],
  ['nyc', 'lax'], ['nyc', 'mex'], ['nyc', 'sao'], ['lax', 'mex'], ['mex', 'sao'],
];

type LL = [number, number][];

/** Küstenlinien als [Länge, Breite]. Bewusst grob: Die Karte ist ein Punktraster. */
const LAND_LL: LL[] = [
  // Nordamerika
  [[-168, 66], [-156, 71], [-130, 70], [-110, 68], [-95, 68], [-82, 70], [-78, 63], [-64, 60], [-56, 52], [-66, 45], [-70, 42], [-75, 38], [-81, 31], [-80, 26], [-83, 29], [-90, 30], [-97, 27], [-97, 21], [-90, 21], [-87, 16], [-83, 10], [-78, 8], [-82, 8], [-87, 13], [-95, 16], [-105, 20], [-110, 24], [-114, 30], [-118, 34], [-124, 40], [-124, 48], [-130, 55], [-140, 60], [-152, 59], [-160, 56], [-165, 61]],
  // Kanadische Arktis, Baffin
  [[-120, 72], [-105, 73], [-95, 75], [-80, 74], [-75, 79], [-90, 80], [-110, 78], [-122, 75]],
  [[-80, 73], [-68, 70], [-62, 66.5], [-65, 62], [-72, 64], [-78, 69]],
  // Grönland, Island
  [[-45, 60], [-53, 66], [-56, 72], [-68, 77], [-50, 80], [-25, 80], [-20, 74], [-25, 69], [-38, 65]],
  [[-24, 65.5], [-22, 64], [-14.5, 64.5], [-14.5, 66], [-21, 66.3]],
  // Kuba
  [[-84.5, 22], [-80, 23], [-74.5, 20.2], [-77.5, 19.9]],
  // Südamerika
  [[-78, 8], [-72, 12], [-62, 10], [-52, 5], [-50, 0], [-37, -5], [-35, -9], [-39, -15], [-41, -22], [-48, -26], [-53, -33], [-57, -38], [-65, -41], [-66, -47], [-69, -52], [-72, -53], [-75, -47], [-73, -38], [-71, -28], [-70, -18], [-76, -13], [-81, -5], [-80, 0], [-78, 3]],
  // Eurasien
  [[-9, 37], [-9, 43], [-2, 43.5], [-1, 46], [-4.5, 48.5], [2, 51], [5, 53.5], [8.5, 54], [8.2, 56.5], [7, 58], [5, 59], [5, 62], [12, 66], [18, 69.5], [26, 71], [40, 67], [44, 66.5], [55, 68.5], [68, 68.5], [73, 72], [88, 75.5], [105, 77.5], [113, 74], [130, 71.5], [142, 72.5], [160, 70], [170, 69.5], [180, 68.5], [190, 66], [178, 62.5], [170, 60], [163, 58], [162, 55], [156, 51], [156, 57], [155, 59], [143, 59], [135, 54.5], [141, 52], [140, 48], [135, 43.5], [130, 42.5], [129, 37], [126.5, 34.5], [126, 37], [124.5, 40], [121.5, 39], [118, 39], [122, 37], [119.5, 35], [122, 31], [121, 28], [118.5, 24.5], [114, 22.3], [110, 21], [108, 21.5], [106, 19], [108.5, 15], [109.3, 12], [106.7, 9.5], [105, 9], [104.8, 10.5], [102.5, 12], [100.5, 13.5], [99.5, 10], [101, 6.5], [103.5, 4], [104, 1.5], [103.4, 1.4], [101, 3], [100.3, 6], [98.3, 8.5], [98.5, 12], [97.5, 16.5], [94.3, 16], [94, 19], [92, 21.5], [90, 22], [87, 21.5], [86, 20], [82, 16.5], [80.2, 13.5], [80, 10.5], [77.5, 8], [76, 10.5], [74, 15], [73, 19], [72.7, 21], [70, 21], [69, 22.5], [67, 24.5], [62, 25.2], [57, 25.6], [56.5, 27], [51.5, 27.8], [50, 30], [48, 30], [50.5, 26], [51.5, 24.5], [54, 24], [56.3, 26], [59.5, 22.5], [57.5, 19], [55, 17], [52, 16], [45, 12.7], [43.5, 12.7], [42.5, 16.5], [39, 21.5], [35, 28], [34.5, 29.5], [34.5, 31.5], [35.8, 34.5], [36, 36.7], [32, 36.3], [30, 36.3], [27.5, 37], [26, 40], [23, 40], [23.5, 38], [22.5, 36.5], [21, 38], [19.5, 40.5], [19, 42], [14.5, 45], [12.5, 44], [16, 41.5], [18.5, 40], [16.5, 38.5], [15.7, 38], [16, 39.5], [12.5, 41.5], [10.5, 43], [8.5, 44.3], [6, 43], [3.5, 43.2], [3, 41.7], [0, 39.5], [-0.5, 38], [-2, 36.8], [-5.5, 36]],
  // Britische Inseln
  [[-5.5, 50], [1.3, 51.2], [1.7, 52.7], [-0.2, 54], [-1.7, 55.8], [-2, 57.6], [-5, 58.6], [-6, 56.5], [-3.2, 54], [-4.5, 53.2], [-5, 51.7]],
  [[-10, 52], [-6, 52], [-5.6, 54.5], [-8, 55.3], [-10, 54]],
  // Japan, Taiwan, Philippinen, Sri Lanka
  [[130, 31.5], [131.5, 34], [135, 34], [137, 34.7], [140, 35.2], [141, 38], [141.7, 40.5], [141.4, 43], [145.5, 43.5], [142, 45.5], [140, 43], [139.8, 40], [137, 37], [133, 35.5]],
  [[120, 22.5], [121.8, 25], [121, 22]],
  [[120.5, 18.5], [122.2, 18.3], [121.7, 14.2], [124, 12.5], [126.3, 8.5], [125.5, 6], [122, 7], [123, 10], [120.5, 14]],
  [[80, 9.5], [81.8, 7.5], [80.5, 6], [79.8, 7.5]],
  // Afrika, Madagaskar
  [[-6, 35.8], [-2, 35], [10, 37], [11, 33.5], [15, 32.3], [20, 31], [25, 31.7], [32, 31.2], [32.5, 30], [35.5, 24], [37.3, 21], [39.5, 15.5], [43, 12], [44, 10.5], [51, 11.8], [47.5, 4.5], [41.5, -2], [39, -6.5], [40.5, -11], [40.5, -15.5], [35, -20.5], [35.5, -24], [32.8, -26], [30.5, -31], [25.5, -34], [19.5, -34.7], [18, -32], [15, -26.5], [12, -18], [13.8, -11], [12, -5.5], [9, -1], [9.7, 4], [5, 4.5], [4, 6.3], [-2, 5], [-7.5, 4.5], [-11.5, 7], [-15, 11], [-17.5, 14.7], [-16.2, 20], [-13, 27.5], [-10, 29.5], [-9.5, 32.5]],
  [[44, -25], [47, -25], [50.4, -15.5], [49, -12], [44, -17]],
  // Indonesien, Neuguinea
  [[95.5, 5.5], [98, 4], [103.5, -1], [106, -5.8], [104.5, -5.8], [100, -1.5], [96, 3.5]],
  [[105.5, -6.5], [108.5, -6.7], [114.3, -7.5], [114.3, -8.5], [106.5, -7.5]],
  [[109, 1.5], [111.5, 2.5], [115, 5], [117, 7], [119, 5], [117.8, 1], [116.3, -3.8], [113, -3.3], [110.2, -2.8]],
  [[119.5, -5], [120.5, 0.8], [124.5, 1.2], [121.5, -1], [122.5, -4.5]],
  [[131, -1], [135, -3.3], [138, -1.7], [141, -2.6], [145.5, -5], [147.5, -7], [150.5, -10.3], [146, -8.5], [143, -9], [140, -8], [138, -7], [134, -4]],
  // Australien, Neuseeland
  [[114, -22], [113.5, -26], [115, -34], [118, -35], [124, -33], [129, -31.7], [134, -32.5], [138, -35], [140.5, -38], [146.5, -39], [150, -37], [153, -31], [153.2, -26], [149, -21], [146, -19], [145.3, -15], [142.5, -11], [141.5, -15], [139.5, -17.5], [135.5, -15], [136.5, -12], [131, -12], [129, -15], [125.5, -14], [122, -17.5], [121, -19.5]],
  [[172.7, -34.5], [176, -37.5], [178.3, -37.7], [175.3, -41.5], [173.8, -39.3]],
  [[172.7, -40.6], [174, -41.8], [171, -45.5], [167, -46.3], [168, -44]],
];

/** Binnenmeere, die aus den Landmassen ausgeschnitten werden. */
const HOLES_LL: LL[] = [
  [[-94, 59], [-93, 62], [-87, 64.5], [-80, 63.5], [-78, 58], [-80, 52], [-82, 53], [-85, 55.5], [-92, 57]],
  [[28, 42], [31, 46], [37, 46.5], [41.5, 42], [36, 41.3], [31.5, 41.3]],
  [[47, 43], [50, 46.8], [53, 45], [53, 40], [54, 37.5], [50.5, 37], [49, 40.5]],
  [[10.5, 54.5], [19, 54.8], [21, 57], [24, 57.5], [23, 59.5], [29, 60], [25, 60.5], [21.5, 60.5], [22, 63.5], [25, 65.5], [21.5, 65.5], [18, 62.5], [17, 60], [18, 58.5], [16, 56.5], [12.5, 56]],
];

/** Hauptquartier je Konzern. */
export const HQ_OF = Object.fromEntries(
  SECTOR_DEFS.filter((d) => d.hq).map((d) => [d.hq, d.id]),
) as Record<FactionId, string>;

const toWorld = (polys: LL[]): [number, number][][] => polys.map((p) => p.map(([lon, lat]) => proj(lon, lat)));
export const LAND = toWorld(LAND_LL);
export const HOLES = toWorld(HOLES_LL);

const statText = (kind: 'label' | 'name'): Record<Stat, string> =>
  withText({}, {
    stealth: `game.stat.stealth.${kind}`, force: `game.stat.force.${kind}`, net: `game.stat.net.${kind}`, sway: `game.stat.sway.${kind}`,
  });
export const STAT_LABEL: Record<Stat, string> = statText('label');
export const STAT_NAME: Record<Stat, string> = statText('name');
export const STATS: Stat[] = ['stealth', 'force', 'net', 'sway'];

const cls = (id: ClassId, color: string, stats: Record<Stat, number>) => withText({ color, stats }, { name: `game.class.${id}` });

export const CLASSES: Record<ClassId, { name: string; color: string; stats: Record<Stat, number> }> = {
  ghost: cls('ghost', '#6fd3ff', { stealth: 6, force: 3, net: 4, sway: 3 }),
  razor: cls('razor', '#ff5a5a', { stealth: 3, force: 7, net: 2, sway: 3 }),
  wire: cls('wire', '#8dff4f', { stealth: 4, force: 2, net: 7, sway: 2 }),
  suit: cls('suit', '#ffc24a', { stealth: 3, force: 2, net: 3, sway: 7 }),
};
export const CLASS_IDS: ClassId[] = ['ghost', 'razor', 'wire', 'suit'];

export interface OpDef {
  id: OpId;
  name: string;
  desc: string;
  stat: Stat;
  /** Grundschwierigkeit. */
  base: number;
  days: number;
  cost: number;
  heat: number;
  strain: number;
  requires?: DirectiveId;
}

const op = (id: OpId, rest: Omit<OpDef, 'id' | 'name' | 'desc'>): OpDef => described(`op.${id}`, { id, ...rest });

export const OPS: Record<OpId, OpDef> = {
  infiltrate: op('infiltrate', { stat: 'stealth', base: 10, days: 4, cost: 60, heat: 3, strain: 8 }),
  subvert: op('subvert', { stat: 'sway', base: 12, days: 5, cost: 240, heat: 2, strain: 6 }),
  sabotage: op('sabotage', { stat: 'force', base: 18, days: 4, cost: 140, heat: 9, strain: 12 }),
  fortify: op('fortify', { stat: 'force', base: 6, days: 3, cost: 260, heat: 2, strain: 6 }),
  datamine: op('datamine', { stat: 'net', base: 14, days: 3, cost: 40, heat: 5, strain: 8 }),
  purge: op('purge', { stat: 'stealth', base: 8, days: 3, cost: 160, heat: 0, strain: 5 }),
  attune: op('attune', { stat: 'net', base: 4, days: 6, cost: 0, heat: 1, strain: 22, requires: 'deeplisten' }),
  // Nur im Mehrspieler (opAvailable in sim.ts): nimmt einem Sektor Stille und der Welt etwas Resonanz.
  dampen: op('dampen', { stat: 'net', base: 8, days: 4, cost: 120, heat: 0, strain: 10 }),
};
export const OP_IDS: OpId[] = ['infiltrate', 'subvert', 'sabotage', 'fortify', 'datamine', 'purge', 'attune', 'dampen'];

export interface DirectiveDef {
  id: DirectiveId;
  name: string;
  desc: string;
  credits: number;
  data: number;
  requires?: DirectiveId;
  /** Sofortige Resonanz beim Erlass. */
  resonance?: number;
}

const directive = (id: DirectiveId, rest: Omit<DirectiveDef, 'id' | 'name' | 'desc'>): DirectiveDef =>
  described(`directive.${id}`, { id, ...rest });

export const DIRECTIVES: DirectiveDef[] = [
  directive('shellcos', { credits: 900, data: 20 }),
  directive('ghostnet', { credits: 500, data: 40 }),
  directive('blackclinic', { credits: 450, data: 15 }),
  directive('academy', { credits: 1200, data: 30 }),
  directive('lobby', { credits: 2200, data: 70 }),
  directive('bastion', { credits: 2800, data: 90 }),
  directive('warchest', { credits: 3600, data: 120, requires: 'shellcos' }),
  directive('deeplisten', { credits: 400, data: 60, resonance: 5 }),
  directive('dampers', { credits: 700, data: 50, requires: 'deeplisten' }),
  directive('choir', { credits: 900, data: 90, requires: 'deeplisten', resonance: 10 }),
  directive('silence', { credits: 1200, data: 140, requires: 'choir', resonance: 15 }),
];

export const FIRST_NAMES = [
  'Mara', 'Jonas', 'Yuki', 'Imre', 'Sade', 'Lior', 'Katja', 'Bao', 'Nilufar', 'Anselm',
  'Ines', 'Tariq', 'Vesna', 'Odile', 'Ruben', 'Hana', 'Cyprian', 'Zofia', 'Emeka', 'Livia',
];
export const LAST_NAMES = [
  'Voss', 'Okafor', 'Tanaka', 'Brandt', 'Calder', 'Ilves', 'Moreau', 'Kessler', 'Nakamura', 'Adeyemi',
  'Sørensen', 'Vargas', 'Lindqvist', 'Halloran', 'Demir', 'Petrov', 'Quandt', 'Asante', 'Kowal', 'Rhee',
];
