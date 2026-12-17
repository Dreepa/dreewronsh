/**
 * Baukasten für Szenarien (Kampagnenkapitel): die Formen, in denen ein Kapitel beschrieben wird, und die
 * kleinen Werkzeuge, mit denen es seine Startlage herrichtet und während der Partie eingreift.
 *
 * Dieses Modul kennt kein bestimmtes Kapitel. Die Kapitel stehen in campaign.ts, die Auswertung der Ziele
 * in scenario.ts, die schmalen Haken in sim.ts. Alles hier ist deterministisch: Zufall nur über rand(state).
 */
import { addInfluence, bus, clamp, hqOf, log, makeAgent, sectorById } from './core';
import { sideHolds } from './coop';
import { CLASS_IDS, FACTION_IDS, STATS } from './data';
import { mapOf } from './maps';
import { agentTraitById } from './modifiers';
import type { ClassId, Difficulty, DirectiveId, FactionId, GameState, LogKind, Sector, VeteranDef } from './types';

// ------------------------------------------------------------------------- Ziele

/**
 * Arten von Zielen.
 * sectors   – die Seite der Menschen hält mindestens n Sektoren (Zustand).
 * hold      – der Sektor wird n Tage gehalten (zählt hoch; bleibt erfüllt).
 * absorb    – die Menschen schlucken den Konzern corp (bleibt erfüllt). Kein KI-Konzern außerhalb des Bündnisses kann ihn
 *             schlucken (scenarioReserves); verfehlt wäre das Ziel nur, wenn er auf anderem Weg ausschiede.
 * survive   – Tag n erreichen.
 * credits   – die Menschen haben zusammen n Credits (Zustand).
 * data      – die Menschen haben zusammen n Daten (Zustand).
 * resMax    – Resonanz unter n. Als Hauptziel: nie erreichen (sonst verfehlt). Als Nebenziel: am Ende darunter.
 * band      – Resonanz n Tage lang zwischen lo und hi (zählt hoch; mit sector nur an Tagen, an denen er gehalten wird).
 * silent    – n Sektoren aus der Liste sectors sind ganz verstummt (Stille 100).
 * quiet     – höchstens n Sektoren der Karte sind still (Stille ab 50) (Zustand).
 * heatMax   – Aufmerksamkeit aller Menschen unter n (Zustand).
 * noLoss    – kein Agent verloren.
 * noRaid    – keine Razzia.
 * noAttune  – keine Einstimmung begonnen.
 * before    – vor Ablauf von Tag n fertig.
 * foeMax    – der Konzern corp hält höchstens n Sektoren (Zustand).
 * decision  – das Ereignis event ist entschieden (von jedem Menschen, der es bekommen hat).
 */
export type GoalKind =
  | 'sectors' | 'hold' | 'absorb' | 'survive' | 'credits' | 'data' | 'resMax' | 'band' | 'silent' | 'quiet'
  | 'heatMax' | 'noLoss' | 'noRaid' | 'noAttune' | 'before' | 'foeMax' | 'decision';

export interface GoalDef {
  /** Kennung innerhalb des Kapitels; Text: campaign.ch.<kapitel>.goal.<id>. */
  id: string;
  kind: GoalKind;
  /** Nebenziel: zählt für die Wertung, nicht für den Abschluss. */
  side?: boolean;
  /** Zielwert (Sektoren, Tage, Credits, Schwelle …). */
  n?: number;
  /** Zuschlag auf n je weiterem Menschen im Bündnis. */
  per?: number;
  /** Feste Zielwerte für zwei und drei Menschen (geht per vor). */
  coop?: [number, number];
  /** 'bore' (Bohrloch der Karte), 'foeHq' (Hauptquartier des Gegenspielers) oder eine Sektorkennung. */
  sector?: string;
  /** Liste für silent. */
  sectors?: string[];
  /** 'foe' (Gegenspieler des Kapitels) oder ein Konzern. */
  corp?: FactionId | 'foe';
  lo?: number;
  hi?: number;
  event?: string;
}

// -------------------------------------------------------------------- Einschnitte

/** Ein Eingriff des Kapitels in die laufende Partie: an einem Tag, in einem Takt oder sobald eine Bedingung gilt. */
export interface BeatDef {
  id: string;
  /** Genau an diesem Tag (einmal). */
  day?: number;
  /** Alle so viele Tage, erstmals an from (Vorgabe: every). */
  every?: number;
  from?: number;
  until?: number;
  /** Sobald die Bedingung gilt (einmal, außer mit every). */
  when?: (s: GameState, x: ScenarioCtx) => boolean;
  run: (s: GameState, x: ScenarioCtx) => void;
}

/** Was ein Kapitel über die Partie wissen muss, in der es läuft. */
export interface ScenarioCtx {
  chapter: ChapterDef;
  /** Der Gegenspieler des Kapitels. */
  foe: FactionId;
  /** Das Bohrloch der Karte. */
  bore: Sector;
  /** Zahl der Menschen bei Spielbeginn. */
  humans: number;
}

export interface ChapterRules {
  /** Die Operation „Dämpfung“ gibt es in diesem Kapitel auch im Solo. */
  dampen?: boolean;
  /** Faktoren auf Handlungsfreude und Wucht der KI in diesem Kapitel. */
  ai: { activity: number; strength: number };
  /** Zusätzliche Faktoren im Koop je Zahl der Menschen (multipliziert mit SCENARIO_COOP.ai aus scenario.ts). */
  coopAi?: Record<number, { activity: number; strength: number }>;
  /**
   * Sektoren, mit denen ein KI-Konzern (im Koop: das Kartell) das Kapitel für sich entscheidet, relativ zum
   * gewöhnlichen Ziel der Karte. null: Die KI kann nicht über Sektoren gewinnen.
   */
  rivalWin: number | null;
  /** Tag, ab dem sich die KI-Konzerne gegen die Menschen abstimmen. Ohne Angabe gilt die Schwierigkeit. */
  cartelDay?: number;
  /**
   * Zusätzlicher Faktor auf die KI je Schwierigkeitsgrad. Kapitel mit harter Startlage nehmen damit auf
   * „schwer“ etwas zurück, damit sie lösbar bleiben.
   */
  ease?: Partial<Record<Difficulty, number>>;
  /** Konvergenz beendet das Kapitel nicht als Niederlage, sondern als eigenes Ende (nur das Finale). */
  convergenceEnds?: boolean;
}

export interface ChapterDef {
  id: string;
  /** Platz in der Kampagne, ab 0. */
  index: number;
  map: string;
  /** Die Konzerne der Menschen: solo der erste, im Koop die ersten zwei oder drei. */
  corps: [FactionId, FactionId, FactionId];
  /** Der Gegenspieler; nie von einem Menschen geführt. */
  foe: FactionId;
  mandates: string[];
  conditions: string[];
  /** Nach diesem Tag ist das Kapitel verloren. */
  deadline: number;
  goals: GoalDef[];
  rules: ChapterRules;
  /** Richtet die Startlage her (nach dem gewöhnlichen Aufbau der Partie). */
  setup?: (s: GameState, x: ScenarioCtx) => void;
  beats: BeatDef[];
  /** Ab dieser Resonanz am Ende des Kapitels kommt ein offener Posten hinzu. */
  debtResonance: number;
  /** Kennung des Banners für Besprechung und Abschluss (render/art.ts). */
  art: string;
}

// ---------------------------------------------------------------------- Werkzeuge

/** Löst 'bore', 'foeHq' und Sektorkennungen auf. */
export function sectorRef(s: GameState, x: ScenarioCtx, id: string | undefined): Sector | null {
  if (!id) return null;
  if (id === 'bore') return x.bore;
  if (id === 'foeHq') return hqOf(s, x.foe);
  return s.sectors.find((sec) => sec.id === id) ?? null;
}

export const corpRef = (x: ScenarioCtx, c: FactionId | 'foe' | undefined): FactionId => (c === undefined || c === 'foe' ? x.foe : c);

/** Der Kontext einer Partie für ihr Kapitel. */
export function ctxOf(s: GameState, chapter: ChapterDef): ScenarioCtx {
  return { chapter, foe: chapter.foe, bore: sectorById(s, mapOf(s.map).borehole), humans: Math.max(1, s.humans.length) };
}

/** Hält die Seite der Menschen diesen Sektor? */
export const heldByUs = (s: GameState, sec: Sector): boolean => s.humans.length > 0 && sideHolds(s, sec, s.humans[0]);

/**
 * Setzt den Einfluss eines Konzerns in einem Sektor auf einen festen Wert und drängt die anderen anteilig
 * zurück. Nur für die Startlage: ohne Protokoll und ohne Signale.
 */
export function setShare(sec: Sector, f: FactionId, share: number): void {
  const inf = sec.influence;
  inf[f] = clamp(share, 0, 100);
  let others = 0;
  for (const g of FACTION_IDS) if (g !== f) others += inf[g];
  if (inf[f] + others > 100) {
    const k = others > 0 ? (100 - inf[f]) / others : 0;
    for (const g of FACTION_IDS) if (g !== f) inf[g] *= k;
  }
}

/** Lässt einen Sektor stiller werden und schreibt die Stille dem Urheber zu. */
export function addStill(sec: Sector, by: FactionId | null, amount: number): void {
  const before = sec.stillness;
  sec.stillness = clamp(before + amount, 0, 100);
  if (by) sec.stillBy[by] += sec.stillness - before;
}

/** Hebt oder senkt die Resonanz unmittelbar (nicht durch die Zahl der Menschen geteilt). */
export function shiftResonance(s: GameState, d: number): void {
  s.resonance = clamp(s.resonance + d, 0, 100);
}

/** Ein KI-Konzern drückt in einen Sektor: Zuwachs für ihn zulasten der anderen. Mit Signal an die Betroffenen. */
export function push(s: GameState, sec: Sector, by: FactionId, amount: number): void {
  if (!s.corps[by].alive || s.corps[by].control !== 'ai') return;
  addInfluence(s, sec, by, amount);
  for (const h of s.humans) if (s.corps[h].alive && sec.influence[h] >= 10) bus.emit({ type: 'rival', sectorId: sec.id, rival: by, corp: h });
}

/** Protokollzeile des Kapitels für alle Menschen. */
export function tell(s: GameState, key: string, params?: Record<string, string | number>, kind: LogKind = 'major'): void {
  log(s, null, key, params, kind);
}

/** Legt ein Ereignis des Kapitels vor: jedem lebenden Menschen, sobald er kein anderes offen hat. */
export function raise(s: GameState, event: string): void {
  const sc = s.scenario;
  if (!sc) return;
  for (const h of s.humans) {
    if (s.corps[h].alive && s.corps[h].control === 'human') sc.queue.push({ corp: h, event });
  }
}

/** Merker des Kapitels lesen und schreiben. */
export const flag = (s: GameState, name: string): number => s.scenario?.flags[name] ?? 0;
export function addFlag(s: GameState, name: string, d: number): void {
  const sc = s.scenario;
  if (sc) sc.flags[name] = (sc.flags[name] ?? 0) + d;
}
export function setFlag(s: GameState, name: string, v: number): void {
  const sc = s.scenario;
  if (sc) sc.flags[name] = v;
}

/** Erlässt eine Direktive ohne Kosten und ohne Sofortwirkung (wie startDirectives einer Doktrin). */
export function grant(s: GameState, f: FactionId, id: DirectiveId): void {
  const c = s.corps[f];
  if (!c.directives.includes(id)) c.directives.push(id);
}

// ----------------------------------------------------------------------- Veteran

/** Höchste Stufe, mit der ein Veteran ein Kapitel beginnt. */
export const VETERAN_MAX_LEVEL = 4;

/** Prüft, was als Veteran aus Profil oder Lobby kommt. Unbrauchbares ergibt null. */
export function sanitizeVeteran(raw: unknown): VeteranDef | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  if (typeof v.name !== 'string' || !CLASS_IDS.includes(v.cls as ClassId)) return null;
  const name = v.name.replace(/[<>&"'\u0000-\u001f]/g, '').trim().slice(0, 32);
  if (!name) return null;
  const level = typeof v.level === 'number' && Number.isFinite(v.level) ? clamp(Math.floor(v.level), 1, VETERAN_MAX_LEVEL) : 1;
  const st = (typeof v.stats === 'object' && v.stats !== null ? v.stats : {}) as Record<string, unknown>;
  const stats = { stealth: 1, force: 1, net: 1, sway: 1 };
  // Die Summe der Werte ist gedeckelt: Was vom Draht kommt, soll keinen Übermenschen ergeben.
  let sum = 0;
  for (const key of STATS) {
    const n = st[key];
    stats[key] = typeof n === 'number' && Number.isFinite(n) ? clamp(Math.floor(n), 1, 10) : 3;
    sum += stats[key];
  }
  const cap = 20 + level * 2;
  for (let guard = 0; sum > cap && guard < 40; guard++) {
    let top = STATS[0];
    for (const key of STATS) if (stats[key] > stats[top]) top = key;
    stats[top]--;
    sum--;
  }
  const out: VeteranDef = { name, cls: v.cls as ClassId, level, stats };
  if (typeof v.trait === 'string' && agentTraitById(v.trait)) out.trait = v.trait;
  return out;
}

/**
 * Setzt den Veteranen in den Anfangsstab: Er ersetzt den Anfänger seiner Klasse, sonst den ersten.
 * Kennung und Ort bleiben die des Ersetzten, damit sich an der Zählung der Partie nichts verschiebt.
 */
export function seatVeteran(s: GameState, f: FactionId, raw: unknown): void {
  const v = sanitizeVeteran(raw);
  const c = s.corps[f];
  if (!v || !c.agents.length) return;
  let slot = c.agents.findIndex((a) => a.cls === v.cls);
  if (slot < 0) slot = 0;
  const old = c.agents[slot];
  const a = makeAgent(s, f, v.cls, 1, old.location);
  // makeAgent hat eine neue Kennung vergeben; der Veteran übernimmt die des Ersetzten.
  s.nextAgentId--;
  a.id = old.id;
  a.name = v.name;
  a.level = v.level;
  a.stats = { ...v.stats };
  if (v.trait) a.trait = v.trait;
  else delete a.trait;
  c.agents[slot] = a;
}
