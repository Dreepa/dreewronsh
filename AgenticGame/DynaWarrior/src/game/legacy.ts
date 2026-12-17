/**
 * Konzerngedächtnis über Partien hinweg: Schlusswertung, Vermerke (Errungenschaften),
 * Profil mit Firmenwert (Freischaltwährung) und die Tagesdirektive des Vorstands.
 *
 * Alles hier ist rein: Funktionen lesen Spielstand und Profil und liefern neue Werte,
 * sie verändern nichts. Einzige Ausnahme sind loadProfile/saveProfile, die einen
 * Storage ansprechen. Texte stehen im Namensraum "legacy" (locales/<lang>/legacy.json).
 *
 * Verdrahtung: siehe docs/INTEGRATION-DEPTH.md.
 */
import { rand } from '../engine/rng';
import { getLang, t } from '../i18n';
import { storage, STORAGE_KEYS } from '../storage';
import type { Params } from '../i18n';
import { controlledCount, controller, protagonist } from './core';
import { FACTION_IDS, RIVAL_IDS } from './data';
import { isMapId, mapForSeed, mapOf } from './maps';
import {
  conditionsCompatible, DEFAULT_DOCTRINE, doctrineById, DOCTRINES, knownConditions, knownMandates, mandateById, MANDATES,
  rollConditions, runMods, winTarget,
} from './modifiers';
import type { ConditionDef, ConditionId, DoctrineId, MandateId } from './modifiers';
import { outcomeOf } from './sim';
import { sanitizeCampaign, type CampaignProgress } from './campaignProgress';
import type { Corp, Difficulty, DirectiveId, FactionId, GameState, OpId } from './types';

// --------------------------------------------------------------------- Laufdaten

/** Womit eine Partie gespielt wird. Gehört in den Spielstand (siehe setupOf). */
export interface RunSetup {
  doctrine: DoctrineId;
  mandates: MandateId[];
  conditions: ConditionId[];
  difficulty: Difficulty;
}

const DIFFICULTY_IDS: Difficulty[] = ['leicht', 'normal', 'schwer'];
const isDifficulty = (v: unknown): v is Difficulty => DIFFICULTY_IDS.includes(v as Difficulty);

/**
 * Alles in diesem Modul wertet eine Partie aus der Sicht eines Konzerns: des Protagonisten,
 * also des (ersten) Konzerns, der bei Spielbeginn von einem Menschen geführt wurde. In einer
 * Solopartie ist das der Spieler. Mehrspielerpartien werden vorerst nicht gewertet, lassen
 * sich aber gefahrlos auswerten.
 */
const me = (s: GameState): Corp => s.corps[protagonist(s)];
/** Die anderen drei Konzerne. */
const rivalsOf = (s: GameState): FactionId[] => {
  const self = protagonist(s);
  return FACTION_IDS.filter((f) => f !== self);
};

/** Liest den Aufbau einer Partie aus dem Spielstand. Unbekannte Kennungen werden neutral ersetzt. */
export function setupOf(state: GameState): RunSetup {
  return {
    doctrine: doctrineById(me(state).doctrine)?.id ?? DEFAULT_DOCTRINE,
    mandates: knownMandates(state.mandates).map((m) => m.id),
    conditions: knownConditions(state.conditions).map((c) => c.id),
    difficulty: isDifficulty(state.difficulty) ? state.difficulty : 'normal',
  };
}

/**
 * Zähler, die die Simulation je Konzern in stats führt. Solange einer fehlt,
 * bleiben die davon abhängigen Vermerke unerreichbar; geraten wird nicht.
 */
export interface RunCounters {
  /** Gestartete Operationen je Art (in startOp hochzählen). */
  opsStarted?: Partial<Record<OpId, number>>;
  /** Razzien der Aufsichtskammer. */
  raids?: number;
  /** Rivalen, die wir selbst geschluckt haben (nicht die, die einander schlucken). */
  rivalsAbsorbed?: number;
}

const counters = (s: GameState): RunCounters => me(s).stats as RunCounters;
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Wie eine Partie ausging. deadline: Frist der Auflage verstrichen. open: abgebrochen oder noch im Gang. */
export type Ending = 'dominion' | 'convergence' | 'bankrupt' | 'takeover' | 'deadline' | 'open';
export const ENDINGS: Ending[] = ['dominion', 'convergence', 'bankrupt', 'takeover', 'deadline', 'open'];

export function endingOf(state: GameState): Ending {
  // Als Text gelesen, damit ein künftiger Ausgang hier nichts zerbricht.
  const o = outcomeOf(state) as string | null;
  return o === 'dominion' || o === 'convergence' || o === 'bankrupt' || o === 'takeover' || o === 'deadline' ? o : 'open';
}

const sectorsHeld = (s: GameState): number => controlledCount(s, protagonist(s));
const silentSectors = (s: GameState, min: number): number => s.sectors.filter((sec) => sec.stillness >= min).length;

/**
 * Von uns geschluckte Rivalen. Genau mit dem Zähler stats.rivalsAbsorbed; ohne ihn als Näherung
 * jeder ausgeschiedene Rivale, dessen Hauptquartier wir kontrollieren.
 */
export function absorbedRivals(s: GameState): number {
  const exact = counters(s).rivalsAbsorbed;
  if (isNum(exact)) return Math.max(0, Math.min(RIVAL_IDS.length, Math.floor(exact)));
  let n = 0;
  for (const r of rivalsOf(s)) {
    if (s.corps[r]?.alive !== false) continue;
    const hq = s.sectors.find((sec) => sec.hq === r);
    if (hq && controller(hq) === protagonist(s)) n++;
  }
  return n;
}

// ----------------------------------------------------------------------- Wertung

export const SCORE = {
  /** Grundwert für das Dominion. */
  dominion: 1000,
  /** Grundwert für die Konvergenz: ein Ende, kein Sieg. */
  convergence: 500,
  /** Tempo: Punkte je Tag unter dem Richtwert, gedeckelt. */
  speedPar: 600,
  speedPerDay: 2,
  speedMax: 800,
  /** Je kontrolliertem Sektor, bei jedem Ausgang. */
  sector: 40,
  /** Je selbst geschlucktem Rivalen, bei jedem Ausgang. */
  absorbed: 250,
  /** Personal: voller Wert ohne Verluste, Abzug je verlorenem Agenten. Nur beim Dominion. */
  personnel: 200,
  personnelLoss: 70,
  /** Konvergenz: je verstummtem Sektor (Stille ab 50), gedeckelt. */
  silentSector: 40,
  silentMax: 12,
  /** Niederlage: ein Punkt je so vielen Tagen im Amt, gedeckelt. */
  survivalDays: 3,
  survivalMax: 200,
} as const;

export const DIFFICULTY_SCORE: Record<Difficulty, number> = { leicht: 0.75, normal: 1, schwer: 1.4 };

/** Firmenwert je Wertungspunkt: ein Punkt Firmenwert je so vielen Punkten. */
export const SCORE_PER_POINT = 50;

export interface RankDef {
  index: number;
  /** Ab dieser Wertung gilt die Einstufung. */
  min: number;
  readonly name: string;
  readonly desc: string;
}

const rank = (index: number, min: number): RankDef => {
  const def = { index, min } as RankDef;
  Object.defineProperty(def, 'name', { enumerable: true, get: () => t(`legacy.rank.${index}.name`) });
  Object.defineProperty(def, 'desc', { enumerable: true, get: () => t(`legacy.rank.${index}.desc`) });
  return def;
};

/** Sechs Einstufungen, aufsteigend. */
export const RANKS: RankDef[] = [rank(0, 0), rank(1, 500), rank(2, 1200), rank(3, 2000), rank(4, 3000), rank(5, 4500)];

export function rankFor(score: number): number {
  let r = 0;
  for (const def of RANKS) if (score >= def.min) r = def.index;
  return r;
}

export interface ScoreLine {
  /** i18n-Schlüssel der Zeile, z. B. "legacy.score.speed". */
  label: string;
  value: number;
  /** points: wird addiert. mult: Faktor auf die Summe. */
  kind: 'points' | 'mult';
}

export interface ScoreResult {
  score: number;
  breakdown: ScoreLine[];
  /** Index in RANKS, 0..5. */
  rank: number;
  /** Summe der Punktzeilen vor den Faktoren. */
  base: number;
  /** Produkt aller Faktoren. */
  multiplier: number;
}

/** Aufschlag aller geltenden Auflagen zusammen, 0.3 = +30 %. */
export function mandateBonus(mandates: unknown): number {
  let sum = 0;
  for (const m of knownMandates(mandates)) sum += m.scoreBonus;
  return Math.round(sum * 100) / 100;
}

/**
 * Schlusswertung einer Partie. Funktioniert auch mitten im Spiel (zählt dann wie ein
 * Abbruch) und liefert so einen Zwischenstand.
 */
export function scoreRun(state: GameState, setup: RunSetup): ScoreResult {
  const ending = endingOf(state);
  const breakdown: ScoreLine[] = [];
  const points = (label: string, value: number): void => {
    breakdown.push({ label: `legacy.score.${label}`, value: Math.max(0, Math.round(value)), kind: 'points' });
  };

  if (ending === 'dominion') {
    points('dominion', SCORE.dominion);
    points('speed', Math.min(SCORE.speedMax, (SCORE.speedPar - state.day) * SCORE.speedPerDay));
    points('personnel', SCORE.personnel - SCORE.personnelLoss * me(state).stats.agentsLost);
  } else if (ending === 'convergence') {
    points('convergence', SCORE.convergence);
    points('silent', Math.min(SCORE.silentMax, silentSectors(state, 50)) * SCORE.silentSector);
  } else {
    points('survival', Math.min(SCORE.survivalMax, Math.floor(state.day / SCORE.survivalDays)));
  }
  points('sectors', sectorsHeld(state) * SCORE.sector);
  points('absorbed', absorbedRivals(state) * SCORE.absorbed);

  let base = 0;
  for (const line of breakdown) base += line.value;

  const diff = DIFFICULTY_SCORE[setup.difficulty] ?? 1;
  const bonus = mandateBonus(setup.mandates);
  breakdown.push({ label: 'legacy.score.difficulty', value: diff, kind: 'mult' });
  if (bonus > 0) breakdown.push({ label: 'legacy.score.mandates', value: 1 + bonus, kind: 'mult' });

  const multiplier = diff * (1 + bonus);
  const score = Math.round(base * multiplier);
  return { score, breakdown, rank: rankFor(score), base, multiplier };
}

/** Firmenwert, den eine Wertung einbringt (ohne Vermerke). */
export function pointsFor(score: number): number {
  return Math.max(0, Math.round(score / SCORE_PER_POINT));
}

// ------------------------------------------------------------------------ Profil

export const PROFILE_VERSION = 1;
export const PROFILE_KEY = STORAGE_KEYS.profile;
export const HISTORY_MAX = 30;
const DAILY_MAX = 90;

export interface RunRecord {
  /** ISO-Zeitpunkt des Abschlusses. */
  date: string;
  doctrine: string;
  mandates: string[];
  conditions: string[];
  difficulty: string;
  ending: Ending;
  day: number;
  sectors: number;
  score: number;
  rank: number;
  /** Eingebrachter Firmenwert, einschließlich neuer Vermerke. */
  points: number;
  /** Schlüssel der Tagesdirektive (JJJJ-MM-TT), falls es eine war. */
  daily?: string;
  /** Eine Koop-Partie (Mehrspieler im Bündnis); gewertet in coopLegacy.ts. */
  coop?: true;
  /** Kennung der Karte; fehlt bei Partien aus der Zeit vor den Karten (Weltkarte). */
  map?: string;
}

export interface DailyResult {
  score: number;
  won: boolean;
}

export interface Profile {
  version: 1;
  /** Verfügbarer Firmenwert. */
  points: number;
  /** Insgesamt je eingebrachter Firmenwert. */
  pointsEarned: number;
  /** Erworbene Doktrinen und Auflagen. Kostenloses gilt immer als erworben und steht nicht hier. */
  unlocked: string[];
  /** Vermerk-Kennung → ISO-Zeitpunkt. */
  achievements: Record<string, string>;
  runs: number;
  wins: number;
  doctrineRuns: Record<string, number>;
  doctrineWins: Record<string, number>;
  difficultyWins: Record<string, number>;
  /** Ausgang → Anzahl. */
  endings: Record<string, number>;
  bestScore: number;
  /** Abgeschlossene Tagesdirektiven: verschiedene Tage, und wie viele davon gewonnen. */
  dailyDays: number;
  dailyWins: number;
  /** Bestes Ergebnis je Tag, die letzten 90 Tage. */
  dailies: Record<string, DailyResult>;
  /** Die letzten 30 Partien, älteste zuerst. */
  history: RunRecord[];
  /** Koop-Partien und -Siege (fehlen, solange keine gewertet wurde). */
  coopRuns?: number;
  coopWins?: number;
  /** Kennung der zuletzt gewerteten Koop-Partie, damit eine Rückkehr in dieselbe Partie nicht doppelt zählt. */
  lastCoop?: string;
  /** Kampagnenstand (fehlt, solange kein Kapitel gewertet wurde); siehe campaignProgress.ts. */
  campaign?: CampaignProgress;
}

export function newProfile(): Profile {
  return {
    version: PROFILE_VERSION,
    points: 0,
    pointsEarned: 0,
    unlocked: [],
    achievements: {},
    runs: 0,
    wins: 0,
    doctrineRuns: {},
    doctrineWins: {},
    difficultyWins: {},
    endings: {},
    bestScore: 0,
    dailyDays: 0,
    dailyWins: 0,
    dailies: {},
    history: [],
  };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const count = (v: unknown): number => (isNum(v) && v > 0 ? Math.floor(v) : 0);
const strings = (v: unknown): string[] => (Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === 'string'))] : []);

function countRecord(v: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!isObj(v)) return out;
  for (const [k, n] of Object.entries(v)) if (count(n) > 0) out[k] = count(n);
  return out;
}

function recordOf(v: unknown): RunRecord | null {
  if (!isObj(v) || typeof v.date !== 'string' || !isNum(v.score)) return null;
  const rec: RunRecord = {
    date: v.date,
    doctrine: typeof v.doctrine === 'string' ? v.doctrine : DEFAULT_DOCTRINE,
    mandates: strings(v.mandates),
    conditions: strings(v.conditions),
    difficulty: typeof v.difficulty === 'string' ? v.difficulty : 'normal',
    ending: ENDINGS.includes(v.ending as Ending) ? (v.ending as Ending) : 'open',
    day: count(v.day),
    sectors: count(v.sectors),
    score: count(v.score),
    rank: Math.min(RANKS.length - 1, count(v.rank)),
    points: count(v.points),
  };
  if (typeof v.daily === 'string') rec.daily = v.daily;
  if (v.coop === true) rec.coop = true;
  if (typeof v.map === 'string' && v.map.length <= 24) rec.map = v.map;
  return rec;
}

/**
 * Macht aus beliebigen Daten ein gültiges Profil. Unbrauchbares wird verworfen,
 * Brauchbares behalten; im Zweifel kommt ein leeres Profil heraus, nie eine Ausnahme.
 */
export function sanitizeProfile(raw: unknown): Profile {
  const p = newProfile();
  if (!isObj(raw)) return p;
  p.points = count(raw.points);
  p.pointsEarned = Math.max(count(raw.pointsEarned), p.points);
  p.unlocked = strings(raw.unlocked);
  if (isObj(raw.achievements)) {
    for (const [k, v] of Object.entries(raw.achievements)) if (typeof v === 'string') p.achievements[k] = v;
  }
  p.runs = count(raw.runs);
  p.wins = count(raw.wins);
  p.doctrineRuns = countRecord(raw.doctrineRuns);
  p.doctrineWins = countRecord(raw.doctrineWins);
  p.difficultyWins = countRecord(raw.difficultyWins);
  p.endings = countRecord(raw.endings);
  p.bestScore = count(raw.bestScore);
  p.dailyDays = count(raw.dailyDays);
  p.dailyWins = count(raw.dailyWins);
  if (isObj(raw.dailies)) {
    for (const [k, v] of Object.entries(raw.dailies)) {
      if (isObj(v) && isNum(v.score)) p.dailies[k] = { score: count(v.score), won: v.won === true };
    }
  }
  if (Array.isArray(raw.history)) {
    p.history = raw.history.map(recordOf).filter((r): r is RunRecord => r !== null).slice(-HISTORY_MAX);
  }
  if (count(raw.coopRuns) > 0) p.coopRuns = count(raw.coopRuns);
  if (count(raw.coopWins) > 0) p.coopWins = Math.min(count(raw.coopWins), p.coopRuns ?? 0);
  if (typeof raw.lastCoop === 'string' && raw.lastCoop.length <= 40) p.lastCoop = raw.lastCoop;
  const campaign = sanitizeCampaign(raw.campaign);
  if (campaign) p.campaign = campaign;
  return p;
}

/** Was loadProfile/saveProfile von einem Speicher brauchen. localStorage erfüllt das. */
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Der Speicher des Spiels (src/storage.ts); setItem wirft, wenn nichts den Wert annimmt. */
function defaultStorage(): StorageLike | null {
  return {
    getItem: () => storage.get(STORAGE_KEYS.profile),
    setItem: (_key, value) => {
      if (!storage.set(STORAGE_KEYS.profile, value)) throw new Error('no storage');
    },
  };
}

/** Lädt das Profil. Fehlender Speicher, fehlender Eintrag oder kaputte Daten ergeben ein leeres Profil. */
export function loadProfile(storage: StorageLike | null = defaultStorage()): Profile {
  try {
    const raw = storage?.getItem(PROFILE_KEY);
    return raw ? sanitizeProfile(JSON.parse(raw)) : newProfile();
  } catch {
    return newProfile();
  }
}

/** Speichert das Profil. Liefert false, wenn es keinen Speicher gibt oder er ablehnt. */
export function saveProfile(profile: Profile, storage: StorageLike | null = defaultStorage()): boolean {
  if (!storage) return false;
  try {
    storage.setItem(PROFILE_KEY, JSON.stringify(profile));
    return true;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ Freischalten

export interface Unlockable {
  id: string;
  kind: 'doctrine' | 'mandate';
  /** Preis in Firmenwert, 0 = von Anfang an verfügbar. */
  cost: number;
}

/** Alles, was sich erwerben lässt, in Anzeigereihenfolge. Kennungen sind über beide Arten hinweg eindeutig. */
export const UNLOCKABLES: Unlockable[] = [
  ...DOCTRINES.map((d): Unlockable => ({ id: d.id, kind: 'doctrine', cost: d.unlockCost })),
  ...MANDATES.map((m): Unlockable => ({ id: m.id, kind: 'mandate', cost: m.unlockCost })),
];

const unlockable = (id: unknown): Unlockable | undefined => UNLOCKABLES.find((u) => u.id === id);

/** Preis einer Doktrin oder Auflage, null bei unbekannter Kennung. */
export function unlockCost(id: string): number | null {
  return unlockable(id)?.cost ?? null;
}

export function isUnlocked(profile: Profile, id: string): boolean {
  const u = unlockable(id);
  if (!u) return false;
  return u.cost <= 0 || profile.unlocked.includes(id);
}

/**
 * Erwirbt eine Doktrin oder Auflage. Liefert das neue Profil, oder null, wenn nichts
 * geschieht: unbekannt, bereits erworben oder nicht genug Firmenwert.
 */
export function unlock(profile: Profile, id: string): Profile | null {
  const u = unlockable(id);
  if (!u || isUnlocked(profile, id) || profile.points < u.cost) return null;
  return { ...profile, points: profile.points - u.cost, unlocked: [...profile.unlocked, id] };
}

/** Noch nicht Erworbenes, das sich das Profil gerade leisten kann. */
export function affordable(profile: Profile): string[] {
  return UNLOCKABLES.filter((u) => !isUnlocked(profile, u.id) && u.cost <= profile.points).map((u) => u.id);
}

/**
 * Bereinigt einen Aufbau: unbekannte Kennungen fallen weg, unverträgliche Weltlagen
 * ebenfalls, und mit Profil auch alles, was noch nicht erworben ist.
 */
export function sanitizeSetup(setup: Partial<RunSetup> | null | undefined, profile?: Profile): RunSetup {
  const allowed = (id: string): boolean => !profile || isUnlocked(profile, id);
  const doc = doctrineById(setup?.doctrine);
  const conditions: ConditionDef[] = [];
  for (const c of knownConditions(setup?.conditions)) {
    if (conditions.every((x) => conditionsCompatible(x, c))) conditions.push(c);
  }
  return {
    doctrine: doc && allowed(doc.id) ? doc.id : DEFAULT_DOCTRINE,
    mandates: knownMandates(setup?.mandates).filter((m) => allowed(m.id)).map((m) => m.id),
    conditions: conditions.map((c) => c.id),
    difficulty: isDifficulty(setup?.difficulty) ? setup.difficulty : 'normal',
  };
}

// ---------------------------------------------------------------------- Vermerke

export interface AchievementDef {
  /** Stabile Kennung; taugt unverändert als API-Name für Steam-Errungenschaften. */
  id: string;
  /** Name und Beschreibung bleiben verborgen, bis der Vermerk erreicht ist. */
  hidden?: boolean;
  /** Firmenwert, den der Vermerk einmalig einbringt. */
  points: number;
  /** Zähler aus RunCounters, ohne die der Vermerk unerreichbar ist. */
  needs?: (keyof RunCounters)[];
  /**
   * Prüft am Ende einer Partie. Das Profil enthält diese Partie bereits (Zähler und
   * letzter Eintrag in history), aber noch nicht die Vermerke, die sie einbringt.
   */
  check(state: GameState, setup: RunSetup, profile: Profile): boolean;
  readonly name: string;
  readonly desc: string;
}

/** Schwellen der Vermerke. Die Beschreibungen beziehen ihre Zahlen von hier. */
export const LIMITS = {
  speedA: 300,
  speedB: 220,
  attrition: 3,
  cleanHeat: 10,
  sanctionHeat: 90,
  brinkResonance: 85,
  silentSectors: 6,
  earlyConvergence: 250,
  leanAgents: 3,
  careerLevel: 6,
  deferredStrain: 90,
  hoard: 15000,
  broke: 100,
  overdelivery: 2,
  throughput: 250,
  precisionOps: 60,
  precisionRate: 0.85,
  failingOps: 20,
  mandatesB: 3,
  mandatesC: 5,
  mandatesD: 8,
  hardMandates: 3,
  dailies: 5,
  runsA: 10,
  runsB: 25,
  shortTenure: 150,
  scoreA: 3000,
  scoreB: 5000,
} as const;

const UNDERTONE_DIRECTIVES: DirectiveId[] = ['deeplisten', 'dampers', 'choir', 'silence'];

const won = (s: GameState): boolean => endingOf(s) === 'dominion';
const over = (s: GameState): boolean => endingOf(s) !== 'open';
const opsDone = (s: GameState): number => me(s).stats.opsOk + me(s).stats.opsFail;
const mandateCount = (setup: RunSetup): number => knownMandates(setup.mandates).length;
const doctrineOf = (setup: RunSetup): DoctrineId => doctrineById(setup.doctrine)?.id ?? DEFAULT_DOCTRINE;
const tally = (rec: Record<string, number>, key: string): number => (Object.hasOwn(rec, key) ? rec[key] : 0);
const difficultyName = (d: Difficulty): string => t(`game.difficulty.${d}.name`);
/** Gestartete Operationen einer Art, oder null, solange die Simulation den Zähler nicht führt. */
const started = (s: GameState, op: OpId): number | null => {
  const c = counters(s).opsStarted;
  return isObj(c) ? count(c[op]) : null;
};

interface AchievementInit {
  id: string;
  points: number;
  hidden?: boolean;
  needs?: (keyof RunCounters)[];
  /** Platzhalter für die Beschreibung, bei jedem Zugriff frisch (Sprache kann wechseln). */
  params?: () => Params;
  check: AchievementDef['check'];
}

function achievement(init: AchievementInit): AchievementDef {
  const { params, ...rest } = init;
  const def = rest as AchievementDef;
  Object.defineProperty(def, 'name', { enumerable: true, get: () => t(`legacy.ach.${init.id}.name`) });
  Object.defineProperty(def, 'desc', { enumerable: true, get: () => t(`legacy.ach.${init.id}.desc`, params?.()) });
  return def;
}

const doctrineWin = (id: DoctrineId, points: number): AchievementDef =>
  achievement({
    id: `win_${id}`,
    points,
    params: () => ({ name: doctrineById(id)?.name ?? id }),
    check: (s, setup) => won(s) && doctrineOf(setup) === id,
  });

export const ACHIEVEMENTS: AchievementDef[] = [
  // Ausgänge.
  achievement({ id: 'first_dominion', points: 15, check: (s) => won(s) }),
  achievement({ id: 'first_convergence', points: 10, check: (s) => endingOf(s) === 'convergence' }),
  achievement({ id: 'end_bankrupt', points: 5, check: (s) => endingOf(s) === 'bankrupt' }),
  achievement({ id: 'end_takeover', points: 5, check: (s) => endingOf(s) === 'takeover' }),
  achievement({
    id: 'end_all',
    points: 10,
    check: (_s, _setup, p) => (['dominion', 'convergence', 'bankrupt', 'takeover'] as const).every((e) => tally(p.endings, e) > 0),
  }),

  // Doktrinen.
  doctrineWin('board', 5),
  doctrineWin('ledger', 10),
  doctrineWin('ghost', 10),
  doctrineWin('survey', 10),
  doctrineWin('ironhand', 10),
  doctrineWin('syndicate', 10),
  achievement({
    id: 'win_all_doctrines',
    points: 20,
    check: (_s, _setup, p) => DOCTRINES.every((d) => tally(p.doctrineWins, d.id) > 0),
  }),

  // Schwierigkeit. Ein Sieg auf der höchsten Stufe erfüllt auch die mittlere.
  achievement({
    id: 'win_normal',
    points: 5,
    params: () => ({ name: difficultyName('normal') }),
    check: (s, setup) => won(s) && (setup.difficulty === 'normal' || setup.difficulty === 'schwer'),
  }),
  achievement({
    id: 'win_schwer',
    points: 15,
    params: () => ({ name: difficultyName('schwer') }),
    check: (s, setup) => won(s) && setup.difficulty === 'schwer',
  }),

  // Tempo.
  achievement({ id: 'speed_300', points: 10, params: () => ({ n: LIMITS.speedA }), check: (s) => won(s) && s.day <= LIMITS.speedA }),
  achievement({ id: 'speed_220', points: 15, params: () => ({ n: LIMITS.speedB }), check: (s) => won(s) && s.day <= LIMITS.speedB }),

  // Personal.
  achievement({ id: 'no_losses', points: 5, check: (s) => won(s) && me(s).stats.agentsLost === 0 }),
  achievement({
    id: 'attrition',
    points: 5,
    hidden: true,
    params: () => ({ n: LIMITS.attrition }),
    check: (s) => won(s) && me(s).stats.agentsLost >= LIMITS.attrition,
  }),
  achievement({ id: 'nobody_left', points: 5, hidden: true, check: (s) => over(s) && me(s).agents.length === 0 }),
  achievement({
    id: 'lean',
    points: 10,
    params: () => ({ n: LIMITS.leanAgents }),
    check: (s) => won(s) && me(s).agents.length <= LIMITS.leanAgents && me(s).stats.agentsLost === 0,
  }),
  achievement({
    id: 'career',
    points: 5,
    params: () => ({ n: LIMITS.careerLevel }),
    check: (s) => over(s) && me(s).agents.some((a) => a.level >= LIMITS.careerLevel),
  }),
  achievement({
    id: 'deferred',
    points: 5,
    hidden: true,
    params: () => ({ n: LIMITS.deferredStrain }),
    check: (s) => won(s) && me(s).agents.some((a) => a.strain >= LIMITS.deferredStrain),
  }),

  // Rivalen.
  achievement({ id: 'all_rivals_alive', points: 10, check: (s) => won(s) && rivalsOf(s).every((r) => s.corps[r].alive) }),
  achievement({ id: 'monopoly', points: 15, check: (s) => won(s) && rivalsOf(s).every((r) => !s.corps[r].alive) }),
  achievement({
    id: 'absorb_three',
    points: 15,
    needs: ['rivalsAbsorbed'],
    check: (s) => over(s) && isNum(counters(s).rivalsAbsorbed) && absorbedRivals(s) >= RIVAL_IDS.length,
  }),

  // Aufsicht.
  achievement({
    id: 'clean_books',
    points: 10,
    params: () => ({ n: LIMITS.cleanHeat }),
    check: (s) => won(s) && me(s).heat <= LIMITS.cleanHeat,
  }),
  achievement({
    id: 'sanctioned',
    points: 10,
    params: () => ({ n: LIMITS.sanctionHeat }),
    check: (s) => won(s) && me(s).heat >= LIMITS.sanctionHeat,
  }),
  achievement({ id: 'no_raids', points: 5, needs: ['raids'], check: (s) => won(s) && counters(s).raids === 0 }),
  achievement({ id: 'no_purge', points: 10, needs: ['opsStarted'], check: (s) => won(s) && started(s, 'purge') === 0 }),

  // Unterton.
  achievement({
    id: 'not_listening',
    points: 5,
    params: () => ({ name: t('game.directive.deeplisten.name') }),
    check: (s) => won(s) && !me(s).directives.includes('deeplisten') && silentSectors(s, 1) === 0,
  }),
  achievement({
    id: 'brink',
    points: 15,
    params: () => ({ n: LIMITS.brinkResonance }),
    check: (s) => won(s) && s.resonance >= LIMITS.brinkResonance,
  }),
  achievement({
    id: 'quiet_office',
    points: 5,
    hidden: true,
    check: (s) => over(s) && (s.sectors.find((sec) => sec.hq === protagonist(s))?.stillness ?? 0) >= 50,
  }),
  achievement({ id: 'orchestration', points: 5, check: (s) => over(s) && UNDERTONE_DIRECTIVES.every((d) => me(s).directives.includes(d)) }),
  achievement({
    id: 'silent_sectors',
    points: 10,
    hidden: true,
    params: () => ({ n: LIMITS.silentSectors }),
    check: (s) => over(s) && silentSectors(s, 100) >= LIMITS.silentSectors,
  }),
  achievement({
    id: 'early_convergence',
    points: 10,
    hidden: true,
    params: () => ({ n: LIMITS.earlyConvergence }),
    check: (s) => endingOf(s) === 'convergence' && s.day <= LIMITS.earlyConvergence,
  }),
  achievement({
    id: 'quiet_majority',
    points: 10,
    hidden: true,
    check: (s) => {
      if (!won(s)) return false;
      const ours = s.sectors.filter((sec) => controller(sec) === protagonist(s));
      return ours.length > 0 && ours.filter((sec) => sec.stillness >= 50).length * 2 >= ours.length;
    },
  }),

  // Stil.
  achievement({
    id: 'no_directives',
    points: 15,
    check: (s, setup) => {
      const given = runMods(setup.doctrine, setup.mandates, setup.conditions).startDirectives;
      return won(s) && me(s).directives.every((d) => given.includes(d));
    },
  }),
  achievement({ id: 'no_sabotage', points: 10, needs: ['opsStarted'], check: (s) => won(s) && started(s, 'sabotage') === 0 }),
  achievement({ id: 'hoard', points: 10, params: () => ({ n: LIMITS.hoard.toLocaleString(getLang()) }), check: (s) => won(s) && me(s).credits >= LIMITS.hoard }),
  achievement({
    id: 'broke_win',
    points: 5,
    hidden: true,
    params: () => ({ n: LIMITS.broke }),
    check: (s) => won(s) && me(s).credits < LIMITS.broke,
  }),
  achievement({
    id: 'overdelivery',
    points: 10,
    params: () => ({ n: LIMITS.overdelivery }),
    check: (s, setup) =>
      won(s) && sectorsHeld(s) >= winTarget(runMods(setup.doctrine, setup.mandates, setup.conditions), mapOf(s.map).winSectors) + LIMITS.overdelivery,
  }),
  achievement({
    id: 'throughput',
    points: 5,
    params: () => ({ n: LIMITS.throughput }),
    check: (s) => over(s) && me(s).stats.opsOk >= LIMITS.throughput,
  }),
  achievement({
    id: 'precision',
    points: 10,
    params: () => ({ n: LIMITS.precisionOps, pct: Math.round(LIMITS.precisionRate * 100) }),
    check: (s) => won(s) && opsDone(s) >= LIMITS.precisionOps && me(s).stats.opsOk / opsDone(s) >= LIMITS.precisionRate,
  }),
  achievement({
    id: 'failing_upward',
    points: 10,
    hidden: true,
    check: (s) => won(s) && opsDone(s) >= LIMITS.failingOps && me(s).stats.opsFail >= me(s).stats.opsOk,
  }),

  // Auflagen.
  achievement({ id: 'mandate_1', points: 5, check: (s, setup) => won(s) && mandateCount(setup) >= 1 }),
  achievement({
    id: 'mandate_3',
    points: 10,
    params: () => ({ n: LIMITS.mandatesB }),
    check: (s, setup) => won(s) && mandateCount(setup) >= LIMITS.mandatesB,
  }),
  achievement({
    id: 'mandate_5',
    points: 15,
    params: () => ({ n: LIMITS.mandatesC }),
    check: (s, setup) => won(s) && mandateCount(setup) >= LIMITS.mandatesC,
  }),
  achievement({
    id: 'mandate_8',
    points: 25,
    params: () => ({ n: LIMITS.mandatesD }),
    check: (s, setup) => won(s) && mandateCount(setup) >= LIMITS.mandatesD,
  }),
  achievement({
    id: 'hard_mandates',
    points: 20,
    params: () => ({ name: difficultyName('schwer'), n: LIMITS.hardMandates }),
    check: (s, setup) => won(s) && setup.difficulty === 'schwer' && mandateCount(setup) >= LIMITS.hardMandates,
  }),
  achievement({
    id: 'deadline_met',
    points: 10,
    params: () => ({ name: mandateById('deadline')?.name ?? 'deadline' }),
    check: (s, setup) => won(s) && knownMandates(setup.mandates).some((m) => m.id === 'deadline'),
  }),

  // Tagesdirektive.
  achievement({ id: 'daily_done', points: 5, check: (_s, _setup, p) => p.dailyDays >= 1 }),
  achievement({ id: 'daily_win', points: 10, check: (_s, _setup, p) => p.dailyWins >= 1 }),
  achievement({ id: 'daily_5', points: 10, params: () => ({ n: LIMITS.dailies }), check: (_s, _setup, p) => p.dailyDays >= LIMITS.dailies }),

  // Laufbahn.
  achievement({ id: 'runs_10', points: 5, params: () => ({ n: LIMITS.runsA }), check: (_s, _setup, p) => p.runs >= LIMITS.runsA }),
  achievement({ id: 'runs_25', points: 10, params: () => ({ n: LIMITS.runsB }), check: (_s, _setup, p) => p.runs >= LIMITS.runsB }),
  achievement({
    id: 'short_tenure',
    points: 5,
    hidden: true,
    params: () => ({ n: LIMITS.shortTenure }),
    check: (s) => (endingOf(s) === 'bankrupt' || endingOf(s) === 'takeover') && s.day <= LIMITS.shortTenure,
  }),
  achievement({
    id: 'score_3000',
    points: 10,
    params: () => ({ n: LIMITS.scoreA.toLocaleString(getLang()) }),
    check: (s, setup) => over(s) && scoreRun(s, setup).score >= LIMITS.scoreA,
  }),
  achievement({
    id: 'score_5000',
    points: 20,
    params: () => ({ n: LIMITS.scoreB.toLocaleString(getLang()) }),
    check: (s, setup) => over(s) && scoreRun(s, setup).score >= LIMITS.scoreB,
  }),
];

export const achievementById = (id: unknown): AchievementDef | undefined => ACHIEVEMENTS.find((a) => a.id === id);

/** Sichtbarer Name eines Vermerks: verborgene bleiben geschwärzt, bis sie erreicht sind. */
export function achievementText(def: AchievementDef, profile: Profile): { name: string; desc: string; earned: boolean } {
  const earned = Object.hasOwn(profile.achievements, def.id);
  if (def.hidden && !earned) return { name: t('legacy.ach.hidden.name'), desc: t('legacy.ach.hidden.desc'), earned };
  return { name: def.name, desc: def.desc, earned };
}

// ------------------------------------------------------------------ Partie-Ende

export interface FinishResult {
  /** Das fortgeschriebene Profil. Das übergebene bleibt unverändert. */
  profile: Profile;
  score: ScoreResult;
  /** Firmenwert aus Wertung und neuen Vermerken zusammen. */
  pointsEarned: number;
  /** Kennungen der neu erreichten Vermerke. */
  newAchievements: string[];
  /** Doktrinen und Auflagen, die erst durch diese Partie bezahlbar wurden. */
  newlyAffordable: string[];
}

function cloneProfile(p: Profile): Profile {
  return sanitizeProfile(JSON.parse(JSON.stringify(p)));
}

function bump(rec: Record<string, number>, key: string): void {
  rec[key] = tally(rec, key) + 1;
}

/**
 * Schreibt eine beendete Partie ins Profil: Wertung, Zähler, Verlauf, Vermerke, Firmenwert.
 * Rein: liefert ein neues Profil. Je Partie genau einmal aufrufen, sonst zählt sie doppelt.
 * dailyKey angeben (dailyKey(date)), wenn die Partie eine Tagesdirektive war.
 */
export function finishRun(profile: Profile, state: GameState, setup: RunSetup, now: Date = new Date(), dailyKey?: string): FinishResult {
  const p = cloneProfile(profile);
  const clean = sanitizeSetup(setup);
  const score = scoreRun(state, clean);
  const ending = endingOf(state);
  const stamp = Number.isNaN(now.getTime()) ? new Date(0).toISOString() : now.toISOString();

  p.runs++;
  bump(p.endings, ending);
  bump(p.doctrineRuns, clean.doctrine);
  if (ending === 'dominion') {
    p.wins++;
    bump(p.doctrineWins, clean.doctrine);
    bump(p.difficultyWins, clean.difficulty);
  }
  p.bestScore = Math.max(p.bestScore, score.score);

  if (dailyKey) {
    const before = Object.hasOwn(p.dailies, dailyKey) ? p.dailies[dailyKey] : null;
    const wonNow = ending === 'dominion';
    if (!before) p.dailyDays++;
    if (wonNow && !before?.won) p.dailyWins++;
    p.dailies[dailyKey] = { score: Math.max(before?.score ?? 0, score.score), won: wonNow || before?.won === true };
    const keys = Object.keys(p.dailies).sort();
    for (const k of keys.slice(0, Math.max(0, keys.length - DAILY_MAX))) delete p.dailies[k];
  }

  const record: RunRecord = {
    date: stamp,
    doctrine: clean.doctrine,
    mandates: clean.mandates,
    conditions: clean.conditions,
    difficulty: clean.difficulty,
    ending,
    day: state.day,
    sectors: sectorsHeld(state),
    score: score.score,
    rank: score.rank,
    points: 0,
    map: state.map,
  };
  if (dailyKey) record.daily = dailyKey;
  p.history = [...p.history, record].slice(-HISTORY_MAX);

  let pointsEarned = pointsFor(score.score);
  const newAchievements: string[] = [];
  for (const a of ACHIEVEMENTS) {
    if (Object.hasOwn(p.achievements, a.id)) continue;
    let ok = false;
    try {
      ok = a.check(state, clean, p);
    } catch {
      // Ein unlesbarer Spielstand darf das Speichern der Partie nicht verhindern.
      ok = false;
    }
    if (!ok) continue;
    newAchievements.push(a.id);
    pointsEarned += a.points;
  }
  for (const id of newAchievements) p.achievements[id] = stamp;

  record.points = pointsEarned;
  p.points += pointsEarned;
  p.pointsEarned += pointsEarned;

  const before = affordable(profile);
  const newlyAffordable = affordable(p).filter((id) => !before.includes(id));
  return { profile: p, score, pointsEarned, newAchievements, newlyAffordable };
}

// ---------------------------------------------------------------- Tagesdirektive

/** Schlüssel eines Kalendertags in UTC, JJJJ-MM-TT. Für alle Spieler derselbe Tag. */
export function dailyKey(date: Date = new Date()): string {
  return (Number.isNaN(date.getTime()) ? new Date(0) : date).toISOString().slice(0, 10);
}

/** Startwert der Tagesdirektive: FNV-1a über den Tagesschlüssel, immer positiv. */
export function dailySeed(date: Date = new Date()): number {
  const text = `dynawarrior-daily:${dailyKey(date)}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h & 0x7fffffff) || 1;
}

/**
 * Aufbau der Tagesdirektive: eine Doktrin aus allen (auch nicht erworbenen), ein bis zwei
 * Auflagen, zwei Weltlagen, Schwierigkeit „normal“. Hängt nur vom Datum ab.
 */
export function dailySetup(date: Date = new Date()): RunSetup {
  // Eigener Zufallsstrom, damit der Aufbau nicht vom Verbrauch im Spiel abhängt.
  const h = { rng: dailySeed(date) ^ 0x2545f491 };
  const doctrine = DOCTRINES[Math.floor(rand(h) * DOCTRINES.length)].id;
  const pool = [...MANDATES];
  const mandates: MandateId[] = [];
  const n = rand(h) < 0.35 ? 2 : 1;
  for (let i = 0; i < n && pool.length; i++) mandates.push(pool.splice(Math.floor(rand(h) * pool.length), 1)[0].id);
  return { doctrine, mandates, conditions: rollConditions(h, 2), difficulty: 'normal' };
}

/** Karte der Tagesdirektive: aus dem Startwert des Tages, für alle dieselbe. */
export function dailyMap(date: Date = new Date()): string {
  const id = mapForSeed(dailySeed(date));
  return isMapId(id) ? id : mapOf(null).id;
}

/** Alles für den Knopf „Tagesdirektive“: Schlüssel, Startwert, Aufbau und Karte. */
export function dailyRun(date: Date = new Date()): { key: string; seed: number; setup: RunSetup; map: string } {
  return { key: dailyKey(date), seed: dailySeed(date), setup: dailySetup(date), map: dailyMap(date) };
}
