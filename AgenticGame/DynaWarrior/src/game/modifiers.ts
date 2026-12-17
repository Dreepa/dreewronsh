/**
 * Lauf-Modifikatoren: Doktrinen, Auflagen, Weltlagen und Aktenvermerke der Agenten.
 *
 * Dieses Modul kennt die Simulation nicht. Es liefert nur Zahlen (Mods, AgentMods),
 * die sim.ts an den passenden Stellen einrechnet, sowie Texte dazu. Alles ist rein
 * und deterministisch; Zufall kommt ausschließlich aus dem übergebenen RngHolder.
 *
 * Texte stehen im Namensraum "mods" (locales/<lang>/mods.json). Die Beschreibungen
 * dort sind reine Prosa ohne Zahlen: Die Wirkungszeilen erzeugt describeMods() aus
 * den Werten selbst, damit Text und Mechanik nie auseinanderlaufen.
 *
 * Verdrahtung: siehe docs/INTEGRATION-DEPTH.md.
 */
import { rand } from '../engine/rng';
import type { RngHolder } from '../engine/rng';
import { getLang, hasKey, listJoin, t, tn } from '../i18n';
import { CLASS_IDS, OP_IDS, STATS, WIN_SECTORS } from './data';
import type { ClassId, DirectiveId, OpId, Stat } from './types';

// ------------------------------------------------------------------- Lauf-Mods

/**
 * Alle Stellschrauben eines Laufs. Faktoren (…Mult) sind neutral bei 1,
 * Zuschläge neutral bei 0.
 */
export interface Mods {
  /** Bruttoeinkommen aller Sektoren. */
  incomeMult: number;
  /** Gesamte laufende Kosten (Verwaltung und Sold). */
  upkeepMult: number;
  /** Sold aller Agenten (nur der Soldanteil der laufenden Kosten). */
  wageMult: number;
  /** Preis jeder Operation. */
  opCostMult: number;
  /** Handgeld für Rekruten. */
  recruitCostMult: number;
  /** Aufmerksamkeit, die unsere Operationen erzeugen. */
  heatGainMult: number;
  /** Tägliches Abklingen der Aufmerksamkeit. */
  heatDecayMult: number;
  /** Zerfall, den Operationen bei Agenten anrichten. */
  strainGainMult: number;
  /** Tägliche Erholung untätiger Agenten. */
  strainRecoveryMult: number;
  /** Jeder Zuwachs an Resonanz (Einstimmung, Direktiven, Ereignisse, stille Sektoren). */
  resonanceGainMult: number;
  /** Datenertrag aus Datenraub. */
  dataGainMult: number;
  /** Erfahrung aus Operationen. */
  xpGainMult: number;
  /** Einflussgewinn aus unseren eigenen Operationen. */
  influenceGainMult: number;
  /** Handlungsfreude der Rivalen (multipliziert DifficultyDef.activity). */
  rivalActivityMult: number;
  /** Wucht der Rivalenzüge (multipliziert DifficultyDef.strength). */
  rivalStrengthMult: number;
  /** Höhe der Beschlagnahmen bei Razzien. */
  fineMult: number;
  /** Unruhe, die in Sektoren entsteht (Sabotage, Preiskämpfe). */
  unrestGainMult: number;
  /** Dauer einer Absicherung. */
  shieldDaysMult: number;
  /** Tag, ab dem sich die Rivalen gegen uns abstimmen (multipliziert DifficultyDef.cartelDay). */
  cartelDayMult: number;

  /** Zusätzliche Agentenplätze. */
  maxAgentsAdd: number;
  /** Zusätzliche Reisetage je Reise. Die Reisezeit sinkt nie unter 0, siehe travelDays(). */
  travelDaysAdd: number;
  /** Zuschlag auf die Erfolgschance jeder Operation, als Anteil (0.05 = 5 Punkte). */
  chanceAll: number;
  /** Zuschlag auf jeden Wert neu erzeugter Agenten, siehe bakeStats(). */
  agentStatAdd: number;
  /** Zusätzliche Sektoren, die für das Dominion nötig sind, siehe winTarget(). */
  winSectorsAdd: number;
  /** Resonanz, die jeden Tag von selbst hinzukommt. */
  resonanceDriftAdd: number;
  startCredits: number;
  startData: number;
  startResonance: number;
  startHeat: number;

  /** Zuschlag auf die Erfolgschance je Operation, als Anteil (0.08 = 8 Punkte). */
  opChance: Partial<Record<OpId, number>>;
  /** Direktiven, die bei Spielbeginn bereits erlassen sind (kostenlos, ohne Sofortwirkung). */
  startDirectives: DirectiveId[];
  /** Ersetzt den Anfangsstab. Ohne Angabe gilt der Standard der Simulation. */
  startAgentClasses?: ClassId[];
  /** Ist das Dominion an diesem Tag nicht erreicht, ist der Lauf verloren. */
  deadlineDay: number | null;
  /** Rivalen bieten kein Stillhalten an. */
  noTruces: boolean;
}

type NumKeyOf<T> = { [K in keyof T]-?: T[K] extends number ? K : never }[keyof T];
/** Alle rein numerischen Felder von Mods. */
export type ModKey = NumKeyOf<Mods>;

interface Knob {
  /** mult: neutral bei 1, wird multipliziert. add: neutral bei 0, wird addiert. */
  kind: 'mult' | 'add';
  /** Ist ein höherer Wert gut für den Spieler? */
  good: boolean;
  /** Darstellung: Prozent, ganze Zahl, Prozentpunkte aus einem Anteil, Wert je 100 Tage, Tage. */
  fmt: 'pct' | 'int' | 'points' | 'per100' | 'days';
}

const mult = (good: boolean): Knob => ({ kind: 'mult', good, fmt: 'pct' });
const add = (good: boolean, fmt: Knob['fmt'] = 'int'): Knob => ({ kind: 'add', good, fmt });

/** Der Typ erzwingt, dass jedes numerische Feld von Mods hier beschrieben ist. */
const KNOBS: Record<ModKey, Knob> = {
  incomeMult: mult(true),
  upkeepMult: mult(false),
  wageMult: mult(false),
  opCostMult: mult(false),
  recruitCostMult: mult(false),
  heatGainMult: mult(false),
  heatDecayMult: mult(true),
  strainGainMult: mult(false),
  strainRecoveryMult: mult(true),
  resonanceGainMult: mult(false),
  dataGainMult: mult(true),
  xpGainMult: mult(true),
  influenceGainMult: mult(true),
  rivalActivityMult: mult(false),
  rivalStrengthMult: mult(false),
  fineMult: mult(false),
  unrestGainMult: mult(false),
  shieldDaysMult: mult(true),
  cartelDayMult: mult(true),
  maxAgentsAdd: add(true),
  travelDaysAdd: add(false, 'days'),
  chanceAll: add(true, 'points'),
  agentStatAdd: add(true),
  winSectorsAdd: add(false),
  resonanceDriftAdd: add(false, 'per100'),
  startCredits: add(true),
  startData: add(true),
  startResonance: add(false),
  startHeat: add(false),
};

/** Alle numerischen Stellschrauben in fester Reihenfolge (für Anzeige und Tests). */
export const MOD_KEYS = Object.keys(KNOBS) as ModKey[];

export function baseMods(): Mods {
  return {
    incomeMult: 1,
    upkeepMult: 1,
    wageMult: 1,
    opCostMult: 1,
    recruitCostMult: 1,
    heatGainMult: 1,
    heatDecayMult: 1,
    strainGainMult: 1,
    strainRecoveryMult: 1,
    resonanceGainMult: 1,
    dataGainMult: 1,
    xpGainMult: 1,
    influenceGainMult: 1,
    rivalActivityMult: 1,
    rivalStrengthMult: 1,
    fineMult: 1,
    unrestGainMult: 1,
    shieldDaysMult: 1,
    cartelDayMult: 1,
    maxAgentsAdd: 0,
    travelDaysAdd: 0,
    chanceAll: 0,
    agentStatAdd: 0,
    winSectorsAdd: 0,
    resonanceDriftAdd: 0,
    startCredits: 0,
    startData: 0,
    startResonance: 0,
    startHeat: 0,
    opChance: {},
    startDirectives: [],
    deadlineDay: null,
    noTruces: false,
  };
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
/** Entfernt Gleitkomma-Rauschen aus verketteten Faktoren. */
const tidy = (v: number): number => Math.round(v * 1e9) / 1e9;

/**
 * Führt Teil-Mods zusammen: Faktoren werden multipliziert, Zuschläge addiert,
 * Listen vereinigt, die früheste Frist gewinnt, noTruces gilt, sobald es einer setzt.
 * Bei startAgentClasses gewinnt der letzte Teil, der sie angibt.
 */
export function combineMods(...parts: (Partial<Mods> | null | undefined)[]): Mods {
  const out = baseMods();
  for (const p of parts) {
    if (!p) continue;
    for (const k of MOD_KEYS) {
      const v = p[k];
      if (!isNum(v)) continue;
      out[k] = tidy(KNOBS[k].kind === 'mult' ? out[k] * v : out[k] + v);
    }
    if (p.opChance) {
      for (const op of OP_IDS) {
        const v = p.opChance[op];
        if (isNum(v)) out.opChance[op] = tidy((out.opChance[op] ?? 0) + v);
      }
    }
    if (p.startDirectives) {
      for (const d of p.startDirectives) if (!out.startDirectives.includes(d)) out.startDirectives.push(d);
    }
    if (p.startAgentClasses) out.startAgentClasses = [...p.startAgentClasses];
    if (isNum(p.deadlineDay)) out.deadlineDay = out.deadlineDay === null ? p.deadlineDay : Math.min(out.deadlineDay, p.deadlineDay);
    if (p.noTruces) out.noTruces = true;
  }
  return out;
}

// ---------------------------------------------------------------- Agenten-Mods

/** Wirkung eines Aktenvermerks auf einen einzelnen Agenten. */
export interface AgentMods {
  strainGainMult: number;
  strainRecoveryMult: number;
  /** Sold dieses Agenten in den laufenden Kosten. */
  salaryMult: number;
  xpGainMult: number;
  /** Aufmerksamkeit, die Operationen dieses Agenten erzeugen. */
  heatGainMult: number;
  travelDaysAdd: number;
  /** Zuschlag auf die Erfolgschance je Operation, als Anteil. */
  opChance: Partial<Record<OpId, number>>;
  /** Zuschlag auf Werte, wird bei der Erzeugung eingerechnet, siehe bakeStats(). */
  stat: Partial<Record<Stat, number>>;
}

export type AgentModKey = NumKeyOf<AgentMods>;

const AGENT_KNOBS: Record<AgentModKey, Knob> = {
  strainGainMult: mult(false),
  strainRecoveryMult: mult(true),
  salaryMult: mult(false),
  xpGainMult: mult(true),
  heatGainMult: mult(false),
  travelDaysAdd: add(false, 'days'),
};

export const AGENT_MOD_KEYS = Object.keys(AGENT_KNOBS) as AgentModKey[];

export function baseAgentMods(): AgentMods {
  return {
    strainGainMult: 1,
    strainRecoveryMult: 1,
    salaryMult: 1,
    xpGainMult: 1,
    heatGainMult: 1,
    travelDaysAdd: 0,
    opChance: {},
    stat: {},
  };
}

// ------------------------------------------------------------------------ Texte

/** Hängt Text-Getter an, die bei jedem Zugriff die aktuelle Sprache liefern (wie in data.ts). */
function withText<T extends object, K extends string>(base: T, prefix: string, props: readonly K[]): T & Readonly<Record<K, string>> {
  for (const p of props) Object.defineProperty(base, p, { enumerable: true, get: () => t(`${prefix}.${p}`) });
  return base as T & Readonly<Record<K, string>>;
}

// -------------------------------------------------------------------- Doktrinen

export type DoctrineId = 'board' | 'ledger' | 'ghost' | 'survey' | 'ironhand' | 'syndicate';

export interface DoctrineDef {
  id: DoctrineId;
  mods: Partial<Mods>;
  /** Preis in Firmenwert (legacy.ts). 0 = von Anfang an verfügbar. */
  unlockCost: number;
  readonly name: string;
  readonly tagline: string;
  readonly desc: string;
}

const doctrine = (id: DoctrineId, unlockCost: number, mods: Partial<Mods>): DoctrineDef =>
  withText({ id, mods, unlockCost }, `mods.doctrine.${id}`, ['name', 'tagline', 'desc'] as const);

export const DEFAULT_DOCTRINE: DoctrineId = 'board';

export const DOCTRINES: DoctrineDef[] = [
  // Ausgewogen, der Maßstab für alle anderen.
  doctrine('board', 0, {}),
  // Geldmaschine: die Briefkastenkaskade steht von Anfang an, dafür dauerhaft im Blick der Aufsicht.
  doctrine('ledger', 50, {
    startDirectives: ['shellcos'],
    incomeMult: 1.05,
    opChance: { subvert: 0.06 },
    heatGainMult: 1.4,
    heatDecayMult: 0.65,
    fineMult: 1.75,
    startHeat: 15,
  }),
  // Leise Spezialisten: kaum Aufmerksamkeit, aber kleiner Stab, schwache Kasse und wenig Schlagkraft.
  doctrine('ghost', 50, {
    heatGainMult: 0.6,
    heatDecayMult: 1.25,
    opChance: { infiltrate: 0.08, purge: 0.08, datamine: 0.05, sabotage: -0.1, fortify: -0.05 },
    incomeMult: 0.85,
    maxAgentsAdd: -1,
    startCredits: -300,
    startAgentClasses: ['ghost', 'wire'],
  }),
  // Hört von Tag 0 an zu: früher Zugang zum dunklen Pfad, dafür steigt die Resonanz von selbst.
  doctrine('survey', 90, {
    startDirectives: ['deeplisten'],
    startResonance: 12,
    resonanceGainMult: 1.25,
    resonanceDriftAdd: 0.02,
    opChance: { attune: 0.1 },
    dataGainMult: 1.2,
    strainGainMult: 1.15,
    startCredits: -200,
    startAgentClasses: ['wire', 'suit'],
  }),
  // Sabotage, Absicherung, Härte: hält und bricht gut, erzeugt Unruhe und Aufsehen.
  doctrine('ironhand', 70, {
    opChance: { sabotage: 0.12, fortify: 0.1, subvert: -0.08 },
    shieldDaysMult: 1.4,
    rivalStrengthMult: 0.95,
    unrestGainMult: 1.5,
    heatGainMult: 1.25,
    startHeat: 10,
    startAgentClasses: ['razor', 'suit'],
  }),
  // Masse statt Klasse: mehr und billigere, aber schwächere Agenten; jeder Sektor wirft weniger ab.
  doctrine('syndicate', 70, {
    maxAgentsAdd: 2,
    recruitCostMult: 0.6,
    wageMult: 0.6,
    agentStatAdd: -1,
    incomeMult: 0.9,
    startAgentClasses: ['ghost', 'suit', 'razor'],
  }),
];

// --------------------------------------------------------------------- Auflagen

export type MandateId =
  | 'austerity'
  | 'scrutiny'
  | 'skeleton'
  | 'attrition'
  | 'blackout'
  | 'tollgates'
  | 'cartel'
  | 'thinwalls'
  | 'deadline'
  | 'noquarter'
  | 'overreach';

export interface MandateDef {
  id: MandateId;
  mods: Partial<Mods>;
  /** Aufschlag auf die Schlusswertung, 0.15 = +15 %. Mehrere Auflagen addieren sich. */
  scoreBonus: number;
  unlockCost: number;
  readonly name: string;
  readonly desc: string;
}

const mandate = (id: MandateId, scoreBonus: number, unlockCost: number, mods: Partial<Mods>): MandateDef =>
  withText({ id, mods, scoreBonus, unlockCost }, `mods.mandate.${id}`, ['name', 'desc'] as const);

export const MANDATES: MandateDef[] = [
  mandate('austerity', 0.15, 0, { startCredits: -400, upkeepMult: 1.1 }),
  mandate('scrutiny', 0.15, 0, { startHeat: 20, heatGainMult: 1.35, heatDecayMult: 0.7, fineMult: 1.5 }),
  mandate('skeleton', 0.15, 0, { maxAgentsAdd: -2, recruitCostMult: 1.4 }),
  mandate('attrition', 0.15, 20, { strainGainMult: 1.3, strainRecoveryMult: 0.75 }),
  mandate('blackout', 0.1, 20, { dataGainMult: 0.6, startData: -20, opChance: { datamine: -0.08 } }),
  mandate('tollgates', 0.1, 20, { travelDaysAdd: 1, opCostMult: 1.2 }),
  mandate('cartel', 0.2, 25, { cartelDayMult: 0.6, rivalActivityMult: 1.05 }),
  mandate('thinwalls', 0.15, 25, { startResonance: 15, resonanceGainMult: 1.5, resonanceDriftAdd: 0.05 }),
  mandate('deadline', 0.2, 30, { deadlineDay: 360 }),
  mandate('noquarter', 0.2, 30, { noTruces: true, rivalStrengthMult: 1.1 }),
  mandate('overreach', 0.25, 40, { winSectorsAdd: 2 }),
];

// -------------------------------------------------------------------- Weltlagen

export type ConditionId =
  | 'crackdown'
  | 'recess'
  | 'boom'
  | 'slump'
  | 'cheapmoney'
  | 'dataglut'
  | 'encryption'
  | 'quietyear'
  | 'audible'
  | 'mercmarket'
  | 'layoffs'
  | 'talent'
  | 'porous'
  | 'quarantine'
  | 'rivalfeud'
  | 'consolidation'
  | 'strikes'
  | 'curfew'
  | 'burnout'
  | 'stimulants';

export type Tone = 'good' | 'bad' | 'mixed';

export interface ConditionDef {
  id: ConditionId;
  mods: Partial<Mods>;
  tone: Tone;
  /** Zwei Weltlagen mit einem gemeinsamen Schlagwort schließen einander aus. */
  tags: string[];
  readonly name: string;
  readonly desc: string;
}

const condition = (id: ConditionId, tone: Tone, tag: string, mods: Partial<Mods>): ConditionDef =>
  withText({ id, mods, tone, tags: [tag] }, `mods.condition.${id}`, ['name', 'desc'] as const);

export const CONDITIONS: ConditionDef[] = [
  condition('crackdown', 'bad', 'oversight', { heatGainMult: 1.3, heatDecayMult: 0.8, fineMult: 1.5 }),
  condition('recess', 'good', 'oversight', { heatGainMult: 0.85, heatDecayMult: 1.6 }),
  condition('boom', 'good', 'economy', { incomeMult: 1.08 }),
  condition('slump', 'bad', 'economy', { incomeMult: 0.93 }),
  condition('cheapmoney', 'good', 'economy', { startCredits: 400, opCostMult: 0.9 }),
  condition('dataglut', 'good', 'data', { dataGainMult: 1.5, startData: 20 }),
  condition('encryption', 'bad', 'data', { dataGainMult: 0.65, opChance: { datamine: -0.08 } }),
  condition('quietyear', 'mixed', 'undertone', { resonanceGainMult: 0.7, opChance: { attune: -0.08 } }),
  condition('audible', 'mixed', 'undertone', { startResonance: 8, resonanceGainMult: 1.25, opChance: { attune: 0.1 } }),
  condition('mercmarket', 'bad', 'labour', { recruitCostMult: 1.5, upkeepMult: 1.1 }),
  condition('layoffs', 'mixed', 'labour', { recruitCostMult: 0.65, strainGainMult: 1.1 }),
  condition('talent', 'good', 'training', { xpGainMult: 1.3 }),
  condition('porous', 'mixed', 'travel', { travelDaysAdd: -1, rivalActivityMult: 1.05 }),
  condition('quarantine', 'mixed', 'travel', { travelDaysAdd: 1, rivalActivityMult: 0.95 }),
  condition('rivalfeud', 'good', 'rivals', { rivalActivityMult: 0.93, cartelDayMult: 1.15 }),
  condition('consolidation', 'bad', 'rivals', { rivalStrengthMult: 1.08, cartelDayMult: 0.85 }),
  condition('strikes', 'mixed', 'streets', { unrestGainMult: 1.5, opChance: { infiltrate: 0.06 } }),
  condition('curfew', 'mixed', 'streets', { unrestGainMult: 0.7, opChance: { fortify: 0.08, infiltrate: -0.06, sabotage: -0.06 } }),
  condition('burnout', 'bad', 'health', { strainGainMult: 1.1, strainRecoveryMult: 0.75 }),
  condition('stimulants', 'mixed', 'health', { strainRecoveryMult: 1.3, strainGainMult: 1.2 }),
];

// --------------------------------------------------------------- Aktenvermerke

export type AgentTraitId =
  | 'tenured'
  | 'underpaid'
  | 'courier'
  | 'clean'
  | 'loud'
  | 'stoic'
  | 'sleeper'
  | 'climber'
  | 'listener'
  | 'tonedeaf'
  | 'notary'
  | 'locksmith'
  | 'archivist'
  | 'foreman'
  | 'expense'
  | 'sleepless'
  | 'hollow'
  | 'nervous'
  | 'indebted';

/** plain: schlichter Vorteil. edged: zweischneidig. undertone: vom Unterton gezeichnet. */
export type TraitKind = 'plain' | 'edged' | 'undertone';

export interface AgentTraitDef {
  id: AgentTraitId;
  kind: TraitKind;
  mods: Partial<AgentMods>;
  /** Relatives Gewicht beim Auswürfeln je Klasse. 0 = kommt bei dieser Klasse nicht vor. */
  weights: Record<ClassId, number>;
  readonly name: string;
  readonly desc: string;
}

/** Gewichte in der Reihenfolge Schatten, Vollstrecker, Netzläufer, Vermittler. */
const trait = (id: AgentTraitId, kind: TraitKind, w: [number, number, number, number], mods: Partial<AgentMods>): AgentTraitDef =>
  withText({ id, kind, mods, weights: { ghost: w[0], razor: w[1], wire: w[2], suit: w[3] } }, `mods.trait.${id}`, ['name', 'desc'] as const);

export const AGENT_TRAITS: AgentTraitDef[] = [
  trait('tenured', 'edged', [1, 1, 1, 2], { stat: { stealth: 1, sway: 1 }, salaryMult: 1.4 }),
  trait('underpaid', 'plain', [2, 2, 2, 2], { salaryMult: 0.6, xpGainMult: 1.15 }),
  trait('courier', 'plain', [3, 2, 2, 2], { travelDaysAdd: -1 }),
  trait('clean', 'plain', [3, 1, 2, 2], { heatGainMult: 0.7 }),
  trait('loud', 'edged', [1, 4, 1, 1], { opChance: { sabotage: 0.1 }, stat: { force: 1 }, heatGainMult: 1.35 }),
  trait('stoic', 'plain', [2, 3, 2, 2], { strainGainMult: 0.8 }),
  trait('sleeper', 'plain', [2, 2, 2, 2], { strainRecoveryMult: 1.5 }),
  trait('climber', 'edged', [2, 2, 2, 3], { xpGainMult: 1.4, strainRecoveryMult: 0.8 }),
  trait('listener', 'undertone', [1, 1, 3, 1], { opChance: { attune: 0.15 }, stat: { net: 1 }, strainGainMult: 1.25 }),
  trait('tonedeaf', 'undertone', [1, 2, 1, 1], { opChance: { attune: -0.2 }, strainGainMult: 0.85 }),
  trait('notary', 'plain', [2, 0, 1, 4], { opChance: { subvert: 0.08, purge: 0.08 } }),
  trait('locksmith', 'plain', [4, 1, 2, 1], { opChance: { infiltrate: 0.1 } }),
  trait('archivist', 'plain', [1, 0, 4, 1], { opChance: { datamine: 0.1 } }),
  trait('foreman', 'plain', [1, 4, 1, 1], { opChance: { fortify: 0.12 } }),
  trait('expense', 'edged', [1, 1, 1, 4], { stat: { sway: 1 }, salaryMult: 1.3 }),
  trait('sleepless', 'undertone', [1, 1, 2, 1], { travelDaysAdd: -1, strainRecoveryMult: 0.6 }),
  trait('hollow', 'undertone', [1, 1, 1, 1], { strainGainMult: 0.65, xpGainMult: 0.6 }),
  trait('nervous', 'edged', [3, 1, 2, 1], { stat: { stealth: 1 }, strainGainMult: 1.2 }),
  trait('indebted', 'edged', [2, 2, 2, 2], { salaryMult: 0.5, strainRecoveryMult: 0.85 }),
];

// ------------------------------------------------------------------ Nachschlagen

// Maps statt Objekten: Kennungen aus alten oder beschädigten Spielständen ("constructor") treffen nie etwas.
const DOCTRINE_MAP = new Map<string, DoctrineDef>(DOCTRINES.map((d) => [d.id, d]));
const MANDATE_MAP = new Map<string, MandateDef>(MANDATES.map((d) => [d.id, d]));
const CONDITION_MAP = new Map<string, ConditionDef>(CONDITIONS.map((d) => [d.id, d]));
const TRAIT_MAP = new Map<string, AgentTraitDef>(AGENT_TRAITS.map((d) => [d.id, d]));

const lookup = <T>(map: Map<string, T>, id: unknown): T | undefined => (typeof id === 'string' ? map.get(id) : undefined);

export const doctrineById = (id: unknown): DoctrineDef | undefined => lookup(DOCTRINE_MAP, id);
export const mandateById = (id: unknown): MandateDef | undefined => lookup(MANDATE_MAP, id);
export const conditionById = (id: unknown): ConditionDef | undefined => lookup(CONDITION_MAP, id);
export const agentTraitById = (id: unknown): AgentTraitDef | undefined => lookup(TRAIT_MAP, id);

/** Bekannte Einträge einer Kennungsliste, ohne Doppelte, in Listenreihenfolge. */
function known<T>(map: Map<string, T>, ids: unknown): T[] {
  if (!Array.isArray(ids)) return [];
  const out: T[] = [];
  for (const id of ids) {
    const def = lookup(map, id);
    if (def && !out.includes(def)) out.push(def);
  }
  return out;
}

export const knownMandates = (ids: unknown): MandateDef[] => known(MANDATE_MAP, ids);
export const knownConditions = (ids: unknown): ConditionDef[] => known(CONDITION_MAP, ids);

// ---------------------------------------------------------------------- Auswürfeln

export function conditionsCompatible(a: ConditionDef, b: ConditionDef): boolean {
  return a.id !== b.id && !a.tags.some((tag) => b.tags.includes(tag));
}

/**
 * Zieht Weltlagen für einen Lauf: ohne Doppelte, nie zwei mit gemeinsamem Schlagwort
 * (also nie Aufschwung und Korrektur zugleich). Verbraucht je Weltlage genau eine Zufallszahl.
 */
export function rollConditions(h: RngHolder, count = 2): ConditionId[] {
  let pool = [...CONDITIONS];
  const out: ConditionId[] = [];
  while (out.length < count && pool.length) {
    const c = pool[Math.floor(rand(h) * pool.length)];
    out.push(c.id);
    pool = pool.filter((x) => conditionsCompatible(x, c));
  }
  return out;
}

/** Würfelt den Aktenvermerk eines neuen Agenten, gewichtet nach Klasse. Verbraucht genau eine Zufallszahl. */
export function rollAgentTrait(h: RngHolder, cls: ClassId): AgentTraitId {
  const weight = (d: AgentTraitDef): number => d.weights[cls] ?? 1;
  let total = 0;
  for (const d of AGENT_TRAITS) total += weight(d);
  let r = rand(h) * total;
  for (const d of AGENT_TRAITS) {
    r -= weight(d);
    if (r < 0) return d.id;
  }
  return AGENT_TRAITS[AGENT_TRAITS.length - 1].id;
}

// ------------------------------------------------------------------- Auswertung

/**
 * Die Mods eines Laufs. Reihenfolge: Schwierigkeit, Doktrin, Weltlagen, Auflagen.
 * Unbekannte Kennungen (alte Spielstände, entfernte Inhalte) werden übergangen,
 * doppelt genannte zählen einmal.
 */
export function runMods(
  doctrineId: unknown,
  mandateIds: unknown = [],
  conditionIds: unknown = [],
  difficultyMods?: Partial<Mods>,
): Mods {
  return combineMods(
    difficultyMods,
    doctrineById(doctrineId)?.mods,
    ...knownConditions(conditionIds).map((c) => c.mods),
    ...knownMandates(mandateIds).map((m) => m.mods),
  );
}

/**
 * Die Felder, aus denen sich Mods ergeben. Im Spielstand liegen mandates und conditions
 * auf der Partie (für alle gleich) und doctrine auf jedem Konzern; siehe corpMods() und
 * worldMods() in core.ts.
 */
export interface RunFields {
  doctrine?: string;
  mandates?: string[];
  conditions?: string[];
}

const cache = new Map<string, Readonly<Mods>>();

/**
 * Mods zu Doktrin, Auflagen und Weltlagen, zwischengespeichert nach Kennungen. Für die heißen
 * Pfade der Simulation gedacht. Das Ergebnis darf nicht verändert werden. Unbekannte oder
 * fehlende Kennungen sind neutral.
 */
export function modsFor(doctrine: unknown, mandates: unknown, conditions: unknown): Readonly<Mods> {
  const list = (v: unknown): string => (Array.isArray(v) ? v.join(',') : '');
  const key = `${typeof doctrine === 'string' ? doctrine : ''}|${list(mandates)}|${list(conditions)}`;
  let m = cache.get(key);
  if (!m) {
    m = runMods(doctrine, mandates, conditions);
    if (cache.size > 256) cache.clear();
    cache.set(key, m);
  }
  return m;
}

/**
 * Mods eines Objekts mit den Feldern aus RunFields. Ein Spielstand trägt keine Doktrin
 * (die liegt je Konzern): modsOf(state) liefert darum die Mods, die für alle gelten.
 */
export function modsOf(run: object): Readonly<Mods> {
  const r = run as RunFields;
  return modsFor(r.doctrine, r.mandates, r.conditions);
}

/** Die Wirkung eines Aktenvermerks. Ohne oder mit unbekannter Kennung: neutral. */
export function agentMods(traitId: unknown): AgentMods {
  const out = baseAgentMods();
  const def = agentTraitById(traitId);
  if (!def) return out;
  for (const k of AGENT_MOD_KEYS) {
    const v = def.mods[k];
    if (isNum(v)) out[k] = v;
  }
  out.opChance = { ...def.mods.opChance };
  out.stat = { ...def.mods.stat };
  return out;
}

// ------------------------------------------------------- Helfer für die Simulation

/** Summe aller Chancen-Zuschläge für eine Operation, als Anteil. Vor dem clamp in opChance() addieren. */
export function chanceBonus(op: OpId, m: Readonly<Mods>, am?: AgentMods): number {
  return m.chanceAll + (m.opChance[op] ?? 0) + (am?.opChance[op] ?? 0);
}

/** Reisetage für eine Strecke. Wer am Ort bleibt, reist nicht; sonst nie weniger als 0 Tage. */
export function travelDays(hops: number, m: Readonly<Mods>, am?: AgentMods): number {
  if (hops <= 0) return 0;
  return Math.max(0, Math.round(hops + m.travelDaysAdd + (am?.travelDaysAdd ?? 0)));
}

/** Zahl der Sektoren, die für das Dominion nötig sind. */
export function winTarget(m: Readonly<Mods>, base: number = WIN_SECTORS): number {
  return Math.max(1, base + Math.round(m.winSectorsAdd));
}

/**
 * Agentenplätze nach Mods; base ist der Wert der Simulation (4, mit Kaderschmiede 6).
 * Nie weniger als zwei: So groß ist der kleinste Anfangsstab, auch wenn sich Abzüge stapeln.
 */
export function agentLimit(base: number, m: Readonly<Mods>): number {
  return Math.max(2, base + Math.round(m.maxAgentsAdd));
}

/** Rechnet Doktrin und Aktenvermerk einmalig in die Werte eines neu erzeugten Agenten ein. */
export function bakeStats(stats: Record<Stat, number>, m: Readonly<Mods>, am?: AgentMods): Record<Stat, number> {
  const out = { ...stats };
  for (const st of STATS) out[st] = Math.max(1, Math.min(10, out[st] + Math.round(m.agentStatAdd) + (am?.stat[st] ?? 0)));
  return out;
}

// ----------------------------------------------------------------------- Anzeige

export type EffectTone = 'good' | 'bad' | 'neutral';

export interface EffectLine {
  text: string;
  tone: EffectTone;
}

function signed(n: number, digits = 0): string {
  const abs = Math.abs(n).toLocaleString(getLang(), { maximumFractionDigits: digits });
  return `${n < 0 ? '−' : '+'}${abs}`;
}

const pct = (n: number): string => t('mods.fmt.pct', { v: signed(n) });

/** Anzeigename aus dem Namensraum "game"; fehlt der Schlüssel, bleibt die Kennung stehen. */
const gameName = (key: string, id: string): string => (hasKey(key) ? t(key) : id);
const opName = (op: OpId): string => gameName(`game.op.${op}.name`, op);
const statName = (st: Stat): string => gameName(`game.stat.${st}.name`, st);
const className = (cls: ClassId): string => gameName(`game.class.${cls}`, cls);
const directiveName = (id: DirectiveId): string => gameName(`game.directive.${id}.name`, id);

/** Eine Wirkungszeile für eine numerische Stellschraube, oder null, wenn der Wert neutral ist. */
function knobLine(key: string, knob: Knob, value: number): EffectLine | null {
  // delta > 0 heißt: Der Wert liegt über dem neutralen.
  let delta: number;
  let text: string;
  switch (knob.fmt) {
    case 'pct':
      delta = Math.round((value - 1) * 100);
      text = t(`mods.fx.${key}`, { v: pct(delta) });
      break;
    case 'points':
      delta = Math.round(value * 100);
      text = t(`mods.fx.${key}`, { v: pct(delta) });
      break;
    case 'per100':
      delta = Math.round(value * 1000) / 10;
      text = t(`mods.fx.${key}`, { v: signed(delta, 1) });
      break;
    case 'days':
      delta = Math.round(value);
      text = tn(`mods.fx.${key}`, Math.abs(delta), { v: signed(delta) });
      break;
    case 'int':
      delta = Math.round(value);
      text = t(`mods.fx.${key}`, { v: signed(delta) });
      break;
  }
  if (delta === 0) return null;
  return { text, tone: delta > 0 === knob.good ? 'good' : 'bad' };
}

function chanceLines(chances: Partial<Record<OpId, number>> | undefined): EffectLine[] {
  const out: EffectLine[] = [];
  if (!chances) return out;
  for (const op of OP_IDS) {
    const v = chances[op];
    if (!isNum(v)) continue;
    const points = Math.round(v * 100);
    if (points === 0) continue;
    out.push({ text: t('mods.fx.opChance', { op: opName(op), v: pct(points) }), tone: points > 0 ? 'good' : 'bad' });
  }
  return out;
}

/**
 * Lesbare Wirkungszeilen für beliebige (Teil-)Mods, erzeugt aus den Zahlen selbst.
 * Für die Karte einer Doktrin: describeMods(def.mods). Für den ganzen Lauf: describeMods(runMods(…)).
 */
export function describeMods(m: Partial<Mods>): EffectLine[] {
  const out: EffectLine[] = [];
  for (const d of m.startDirectives ?? []) out.push({ text: t('mods.fx.startDirective', { name: directiveName(d) }), tone: 'good' });
  if (m.startAgentClasses) {
    out.push({ text: t('mods.fx.startAgents', { list: listJoin(m.startAgentClasses.map(className)) }), tone: 'neutral' });
  }
  for (const k of MOD_KEYS) {
    const v = m[k];
    if (!isNum(v)) continue;
    const line = knobLine(k, KNOBS[k], v);
    if (line) out.push(line);
  }
  out.push(...chanceLines(m.opChance));
  if (isNum(m.deadlineDay)) out.push({ text: t('mods.fx.deadline', { n: m.deadlineDay }), tone: 'bad' });
  if (m.noTruces) out.push({ text: t('mods.fx.noTruces'), tone: 'bad' });
  return out;
}

/** Wirkungszeilen eines Aktenvermerks: describeAgentMods(agentTraitById(a.trait)?.mods ?? {}). */
export function describeAgentMods(am: Partial<AgentMods>): EffectLine[] {
  const out: EffectLine[] = [];
  for (const st of STATS) {
    const v = am.stat?.[st];
    if (!isNum(v) || Math.round(v) === 0) continue;
    out.push({ text: t('mods.fx.stat', { stat: statName(st), v: signed(Math.round(v)) }), tone: v > 0 ? 'good' : 'bad' });
  }
  out.push(...chanceLines(am.opChance));
  for (const k of AGENT_MOD_KEYS) {
    const v = am[k];
    if (!isNum(v)) continue;
    const line = knobLine(k, AGENT_KNOBS[k], v);
    if (line) out.push(line);
  }
  return out;
}

/** Gesamtton einer Zeilenliste: nur gut, nur schlecht, sonst gemischt. Für Rahmenfarben in der Oberfläche. */
export function toneOf(lines: readonly EffectLine[]): Tone {
  const good = lines.some((l) => l.tone === 'good');
  const bad = lines.some((l) => l.tone === 'bad');
  return good && !bad ? 'good' : bad && !good ? 'bad' : 'mixed';
}

/** „+15 %“: der Wertungsaufschlag einer Auflage, fertig formatiert. */
export function scoreBonusText(bonus: number): string {
  return pct(Math.round(bonus * 100));
}

/** Gültige Klassenliste für den Anfangsstab, oder undefined, wenn die Simulation ihren Standard nehmen soll. */
export function startClasses(m: Readonly<Mods>): ClassId[] | undefined {
  const list = m.startAgentClasses?.filter((c) => CLASS_IDS.includes(c));
  return list && list.length ? list : undefined;
}
