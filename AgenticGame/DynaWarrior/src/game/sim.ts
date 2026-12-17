import { pick, rand, randInt } from '../engine/rng';
import {
  addInfluence, aisOf, bus, clamp, controlledCount, controller, corpMods, doctrineMods, feedResonance, has, hops, hqOf, humansOf, isHuman, log,
  makeAgent, maxAgents, protagonist, ref, sectorById, selfRefs, truceBroker, worldMods,
} from './core';
import {
  COOP_CARTEL_DAY_MULT, COOP_JOINT_BONUS, COOP_PING_DAYS, COOP_RULES, allied, cartelOf, cartelResolve, coopAi, coopDropsToday, coopNextDrop, coopPossible,
  coopTargetNow, foeShare, holderOf, inAlliance,
  jointPartners, reviveCost, roomFor, sameSide, sideHolds, sideSectors, sideShare, topFoe,
} from './coop';
import {
  CLASS_IDS, DIFFICULTY_BY_ID, DIRECTIVES, FACTION_IDS, FACTIONS, OP_IDS, OPS, STATS,
} from './data';
import { assignHq, coopLineupFactor, isMapId, DEFAULT_MAP, mapOf, seatOf, VERSUS_HQ_WEALTH, versusHqWealth } from './maps';
import type { DifficultyDef } from './data';
import { t } from '../i18n';
import { agentMods, chanceBonus, startClasses, travelDays, winTarget } from './modifiers';
import {
  initScenario, recordVerdict, scenarioAi, scenarioAllows, scenarioCartelDay, scenarioDay, scenarioReserves, scenarioResolve, scenarioTarget, scenarioVerdict,
} from './scenario';
import { STORY, STORY_BY_ID, storyCtx } from './story';
import type {
  Agent, Control, Corp, Difficulty, DirectiveId, EndReason, FactionId, GameSetup, GameState, OpId, Outcome, RivalPlan, Sector,
} from './types';

export const SAVE_VERSION = 6;

/** Im Modus multi entscheidet der Vorstand nach so vielen Tagen von selbst über ein offenes Ereignis. */
export const EVENT_DEADLINE_DAYS = 6;
/** Wer in einem fremden Hauptquartier diesen Anteil erreicht, schluckt den Konzern. */
export const ABSORB_SHARE = 60;
const DEBT_LIMIT = 20;
const AI_HQ_SECURITY = 8;
/**
 * Wohlstand der Hauptquartiere im Mehrspieler (im Solo gilt die Karte: 7, 9, 6, 9). Grundsatz: Alle
 * Hauptquartiere sind gleich viel wert. Im Versus weicht das Hauptquartier eines Menschen davon ab, um
 * seinen Platz auszugleichen: je Karte und Besetzung des Tisches (versus in maps.ts). Im Koop und für
 * KI-Konzerne gilt immer dieser Wert.
 */
export const MULTI_HQ_WEALTH = VERSUS_HQ_WEALTH;

const diffOf = (s: GameState): DifficultyDef => DIFFICULTY_BY_ID[s.difficulty] ?? DIFFICULTY_BY_ID.normal;
/** Koop: Handlungsfreude des Kartells – nach Zahl der Menschen (COOP_AI) und nach Besetzung des Bündnisses (coop in maps.ts; Kampagnenkapitel stellen das selbst ein). */
const coopActivity = (s: GameState): number => (s.coop ? coopAi(s).activity * (s.scenario ? 1 : coopLineupFactor(s, s.humans)) : 1);
/** Feinabgleich der Schwierigkeit je Karte (rivalEdge in maps.ts). Nur in Solopartien; am Tisch gilt die Stufe unverändert. */
const mapEdge = (s: GameState): number => (s.mode === 'solo' ? (mapOf(s.map).rivalEdge[s.difficulty] ?? 1) : 1);
/**
 * Faktor der Schwierigkeit auf Handlungsfreude oder Wucht der KI. Er gilt nur in der Solopartie.
 * - Koop: Dort stellt die Stufe die Gegenwehr des Kartells ein (bandShift in COOP_RULES). Faktoren auf die Züge
 *   kippen die Siegquote schon bei kleinen Schritten, ein verschobener Vorsprung wirkt gleichmäßig. Startkapital,
 *   Schonzeit und Kartelltag der Stufe gelten auch im Koop.
 * - Versus: Die KI-Konzerne spielen immer auf dem Niveau von „normal“, und alle beginnen mit dessen Startkapital
 *   (createGame). Der Platzausgleich (versus in maps.ts) ist darauf geeicht; stärkere oder schwächere KI trifft
 *   die Plätze ungleich (gemessen auf „schwer“: Weltkarte, Helix gegen Ostrava 57:11, ein Drittel der Partien an
 *   die KI). Die Stufe bestimmt im Versus nur noch, wann die KI-Konzerne Vorhaben ankündigen und wann sie sich
 *   gegen den Führenden zusammentun (Schonzeit und Kartelltag).
 */
const stage = (s: GameState, key: 'activity' | 'strength'): number => (s.mode === 'solo' ? diffOf(s)[key] * mapEdge(s) : 1);
/** Grundniveau der KI-Konzerne. Die Schwierigkeitsgrade skalieren relativ dazu. */
const RIVAL_BASE = 0.81;
/** Handlungsfreude der KI. Der Druck auf die Menschen am Tisch (HUMAN_START) geht im Mittel ein. */
function rivalActivity(s: GameState): number {
  // Kampagnenkapitel bringen ihre eigenen Zahlen mit (scenario.ts): Platz, Karte und die Stellschrauben des
  // freien Koop gehen dort nicht ein, damit ein Kapitel bleibt, wie es abgestimmt wurde.
  if (s.scenario) return diffOf(s).activity * RIVAL_BASE * worldMods(s).rivalActivityMult * scenarioAi(s).activity;
  let pressure = 0;
  let n = 0;
  for (const f of FACTION_IDS) {
    if (!isHuman(s, f)) continue;
    pressure += seatOf(s, f).pressure;
    n++;
  }
  return stage(s, 'activity') * RIVAL_BASE * worldMods(s).rivalActivityMult * (n ? pressure / n : 1) * coopActivity(s);
}
/** Wucht eines KI-Zugs. Trifft er einen Menschen, zählen dessen Doktrin und dessen Ausgangslage. */
function rivalStrength(s: GameState, victim: FactionId | null): number {
  if (s.scenario) {
    const own = diffOf(s).strength * RIVAL_BASE * scenarioAi(s).strength;
    return own * (victim && isHuman(s, victim) ? corpMods(s, victim).rivalStrengthMult : worldMods(s).rivalStrengthMult);
  }
  const base = stage(s, 'strength') * RIVAL_BASE * coopAi(s).strength;
  if (victim && isHuman(s, victim)) return base * corpMods(s, victim).rivalStrengthMult * seatOf(s, victim).pressure;
  return base * worldMods(s).rivalStrengthMult;
}
const cartelDay = (s: GameState): number => {
  if (s.scenario) return scenarioCartelDay(s, Math.round(diffOf(s).cartelDay * worldMods(s).cartelDayMult));
  return Math.round(diffOf(s).cartelDay * worldMods(s).cartelDayMult * (s.coop ? COOP_CARTEL_DAY_MULT : 1));
};

/** Sektoren, die ein Konzern für das Dominion braucht. */
export function winTargetOf(s: GameState, f: FactionId): number {
  const base = winTarget(s.corps[f].control === 'human' ? corpMods(s, f) : worldMods(s), mapOf(s.map).winSectors);
  // Kampagnenkapitel haben eigene Ziele; ein Sektorziel gibt es dort nur, wenn das Kapitel eines nennt.
  if (s.scenario) return scenarioTarget(s, f, winTarget(worldMods(s), mapOf(s.map).winSectors));
  if (s.coop) {
    // Koop: Jede Seite hat ein gemeinsames Ziel; die Marktbereinigung senkt beide nach eigenem Kalender (COOP_RULES).
    return coopTargetNow(s, f, winTarget(worldMods(s), mapOf(s.map).winSectors));
  }
  if (s.mode !== 'multi' || s.day < ENDGAME_DAY) return base;
  return Math.max(1, base - 1 - Math.floor((s.day - ENDGAME_DAY) / ENDGAME_STEP_DAYS));
}

/**
 * Marktbereinigung, nur im Mehrspieler: Ab diesem Tag sinkt das Sektorziel aller Konzerne um eins,
 * danach alle ENDGAME_STEP_DAYS Tage um ein weiteres. So findet jede Partie ein Ende, und wer vorn liegt,
 * muss nicht erst den letzten Gegner schlucken.
 */
export const ENDGAME_DAY = 420;
export const ENDGAME_STEP_DAYS = 60;
/**
 * Schonfrist im Mehrspieler: Vor diesem Tag sind die Hauptquartiere der Menschen für Angriffe anderer
 * Menschen gesperrt (opBlocked). Die Eröffnung gehört dem Aufbau; ein Überfall in den ersten Wochen ist unmöglich.
 */
export const HQ_CHARTER_DAYS = 60;

/** Mehrspieler: Tage, bis die Schonfrist der Hauptquartiere endet. 0, wenn sie nicht (mehr) gilt. */
export function charterDaysLeft(s: GameState): number {
  // Im Koop greifen Menschen einander nicht an: Dort gibt es nichts zu schonen.
  return s.mode === 'multi' && !s.coop ? Math.max(0, HQ_CHARTER_DAYS - s.day) : 0;
}

/** Schützt die Schonfrist diesen Sektor gerade vor Angriffen von f? (Das Hauptquartier eines anderen Menschen.) */
export function charterShields(s: GameState, f: FactionId, sec: Sector): boolean {
  return charterDaysLeft(s) > 0 && sec.hq !== null && sec.hq !== f && isHuman(s, sec.hq);
}

/**
 * Mehrspieler: wann das Sektorziel von f das nächste Mal sinkt und worauf. null, wenn es nicht (mehr) sinkt.
 * Nur Auskunft für die Oberfläche; gerechnet wird in winTargetOf.
 */
export function nextTargetDrop(s: GameState, f: FactionId): { days: number; day: number; target: number } | null {
  if (s.mode !== 'multi' || s.scenario) return null;
  if (s.coop) {
    // Koop: Beide Ziele sinken gemeinsam, nach eigenem Kalender (COOP_RULES).
    const target = winTargetOf(s, f);
    return target <= 1 ? null : { ...coopNextDrop(s), target: target - 1 };
  }
  const now = winTargetOf(s, f);
  if (now <= 1) return null;
  const day = s.day < ENDGAME_DAY ? ENDGAME_DAY : ENDGAME_DAY + (Math.floor((s.day - ENDGAME_DAY) / ENDGAME_STEP_DAYS) + 1) * ENDGAME_STEP_DAYS;
  return { days: day - s.day, day, target: now - 1 };
}

const zeroes = (): Record<FactionId, number> => ({ dyna: 0, helix: 0, ostrava: 0, meridian: 0 });

function newCorp(id: FactionId, control: Control, doctrine: string): Corp {
  return {
    id,
    control,
    alive: true,
    fate: null,
    doctrine,
    credits: 0,
    data: 0,
    heat: 0,
    agents: [],
    recruits: [],
    directives: [],
    pendingEvent: null,
    lastEventDay: 0,
    seenEvents: [],
    debtDays: 0,
    fed: 0,
    stats: { opsOk: 0, opsFail: 0, agentsLost: 0, opsStarted: {}, raids: 0, rivalsAbsorbed: 0 },
    truce: zeroes(),
    grudge: zeroes(),
    plan: null,
    planCooldown: 0,
    lastOffer: -999,
  };
}

/**
 * Erzeugt eine Partie. Ohne setup: Dyna wird von einem Menschen geführt, die anderen drei von der KI.
 * Der Startwert sollte vom Aufrufer kommen; die Vorgabe (Uhrzeit) ist der einzige Griff nach außen.
 */
export function createGame(seed: number = Date.now() & 0x7fffffff, difficulty?: Difficulty, setup: GameSetup = {}): GameState {
  const want = difficulty ?? setup.difficulty ?? 'normal';
  const diff: Difficulty = want in DIFFICULTY_BY_ID ? want : 'normal';
  let humans = FACTION_IDS.filter((f) => (setup.humans ?? ['dyna']).includes(f));
  if (!humans.length) humans = ['dyna'];
  const mode = setup.mode === 'solo' || setup.mode === 'multi' ? setup.mode : humans.length > 1 ? 'multi' : 'solo';
  if (mode === 'solo') humans = [humans[0]];

  const corps = {} as Record<FactionId, Corp>;
  for (const f of FACTION_IDS) {
    const human = humans.includes(f);
    corps[f] = newCorp(f, human ? 'human' : 'ai', human ? (setup.doctrines?.[f] ?? setup.doctrine ?? 'board') : 'board');
  }

  // Die Karte und wer auf welchem ihrer vier Plätze sitzt. Unbekannte Kennungen fallen auf die Weltkarte zurück.
  const map = mapOf(isMapId(setup.map) ? setup.map : DEFAULT_MAP);
  const shuffleHq = setup.shuffleHq === true;
  const hq = assignHq(map, seed | 0, shuffleHq);
  const hqAt = new Map<string, FactionId>(FACTION_IDS.map((f) => [hq[f], f]));

  const s: GameState = {
    version: SAVE_VERSION,
    seed: seed | 0,
    map: map.id,
    shuffleHq,
    hq,
    mode,
    coop: mode === 'multi' && setup.coop === true && coopPossible(humans.length),
    difficulty: diff,
    rng: seed | 0,
    day: 0,
    resonance: 0,
    sectors: map.sectors.map((d) => {
      return {
        id: d.id,
        name: d.name,
        x: d.x,
        y: d.y,
        links: [],
        wealth: d.wealth,
        security: d.security,
        influence: zeroes(),
        unrest: 0,
        stillness: 0,
        stillBy: zeroes(),
        shield: 0,
        shieldBy: null,
        bulwark: 0,
        bulwarkBy: null,
        hq: hqAt.get(d.id) ?? null,
        trait: d.trait ?? null,
      };
    }),
    corps,
    humans,
    nextAgentId: 1,
    mandates: [...(setup.mandates ?? [])],
    conditions: [...(setup.conditions ?? [])],
    daily: typeof setup.daily === 'string' ? setup.daily : null,
    log: [],
    result: null,
  };

  // Versus: mehrere Menschen, jeder für sich. Dort gleicht der Wohlstand der Hauptquartiere die Plätze aus (versus in maps.ts).
  const versus = s.mode === 'multi' && !s.coop;
  // Kasse und Ausgangslage der Menschen. Die Resonanz teilen sich alle: Jede Doktrin zählt mit ihrem Anteil.
  let resonance = worldMods(s).startResonance;
  for (const h of humans) {
    const c = corps[h];
    const m = corpMods(s, h);
    // Versus: gleiches Startkapital auf jeder Stufe (siehe stage), damit der Platzausgleich trägt.
    c.credits = Math.max(0, DIFFICULTY_BY_ID[versus ? 'normal' : diff].credits + m.startCredits);
    c.data = Math.max(0, 20 + m.startData);
    c.heat = clamp(5 + m.startHeat, 0, 100);
    c.directives = [...m.startDirectives];
    resonance += doctrineMods(s, h).startResonance / humans.length;
  }
  s.resonance = clamp(resonance, 0, 100);

  for (const [a, b] of map.links) {
    sectorById(s, a).links.push(b);
    sectorById(s, b).links.push(a);
  }
  // Hauptquartiere und ihr Umland.
  for (const sec of s.sectors) {
    if (!sec.hq) continue;
    const human = humans.includes(sec.hq);
    sec.influence[sec.hq] = human ? 70 : 75;
    // Ein KI-Konzern sitzt in einer Festung: Kein Hauptquartier ist leichter zu knacken als die anderen.
    if (!human) sec.security = Math.max(sec.security, AI_HQ_SECURITY);
    // Mehrspieler: Alle Hauptquartiere sind gleich schwer zu knacken und gleich viel wert – bis auf den Platzausgleich im Versus.
    if (mode === 'multi') {
      sec.wealth = versus && human ? versusHqWealth(s, humans, sec.hq) : MULTI_HQ_WEALTH;
      sec.security = AI_HQ_SECURITY;
    }
    // Menschen verteilen dasselbe Startkapital an Einfluss auf ihr Umland, egal wie viele Nachbarn sie haben.
    const open = sec.links.filter((n) => !sectorById(s, n).hq).length;
    for (const n of sec.links) {
      const nb = sectorById(s, n);
      if (!nb.hq) addInfluence(s, nb, sec.hq, human ? seatOf(s, sec.hq).hinterland / open : randInt(s, 18, 30));
    }
  }
  // Etwas Streubesitz der KI-Konzerne überall sonst.
  const ais = FACTION_IDS.filter((f) => !humans.includes(f));
  if (ais.length) {
    for (const sec of s.sectors) {
      if (sec.hq) continue;
      addInfluence(s, sec, pick(s, ais), randInt(s, 0, 12));
    }
  }
  for (const h of humans) {
    for (const cls of startClasses(corpMods(s, h)) ?? (['ghost', 'suit'] as const)) corps[h].agents.push(makeAgent(s, h, cls, 1, s.hq[h]));
  }
  for (const h of humans) refreshRecruits(s, h);
  // Die ersten Vorhaben der KI kommen gestaffelt, nicht alle am selben Tag.
  for (const r of ais) corps[r].planCooldown = randInt(s, 0, 25);
  s.log = [];
  for (const h of humans) log(s, h, 'game.log.boardOpen', selfRefs(s, h), 'info');
  // Kampagnenkapitel: eigene Startlage und Ziele (scenario.ts). Ohne setup.scenario bleibt alles wie es ist.
  if (setup.scenario) initScenario(s, setup.scenario);
  return s;
}

export function refreshRecruits(s: GameState, f: FactionId): void {
  const c = s.corps[f];
  const level = has(c, 'academy') ? 2 : 1;
  c.recruits = [0, 1, 2].map(() => makeAgent(s, f, pick(s, CLASS_IDS), level + (rand(s) < 0.25 ? 1 : 0), s.hq[f]));
  priceRecruits(s, f);
}

const basePrice = (s: GameState, f: FactionId, a: Agent, scale: number): number =>
  Math.round(((250 + a.level * 150) * scale * corpMods(s, f).recruitCostMult) / 10) * 10;

/** Je größer der Stab, desto teurer jeder weitere Kopf. */
function priceRecruits(s: GameState, f: FactionId): void {
  const c = s.corps[f];
  const scale = 1 + 0.3 * Math.max(0, c.agents.length - 2);
  for (const a of c.recruits) a.price = basePrice(s, f, a, scale);
}

export function recruitCost(s: GameState, f: FactionId, a: Agent): number {
  return a.price ?? basePrice(s, f, a, 1);
}

/** Tageseinkommen eines einzelnen Sektors für einen Konzern, vor globalen Aufschlägen. */
export function sectorIncome(s: GameState, f: FactionId, sec: Sector): number {
  let v = (sec.wealth * 12 * sec.influence[f]) / 100;
  if (v <= 0) return 0;
  // Koop: Ein gemeinsam gehaltener Sektor zahlt jedem auf der Seite den Kontrollbonus.
  if (controller(sec) === f || (s.coop && sideHolds(s, sec, f))) v *= 1.4;
  if (sec.trait === 'finance') v *= 1.3;
  v *= 1 - sec.unrest / 200;
  if (has(s.corps[f], 'silence')) v *= 1 + sec.stillness / 200;
  // Mehrspieler: Wo es still wird, wird nichts mehr verdient, außer von dem, der das Schweigen zu nutzen weiß.
  else if (s.mode === 'multi') v *= 1 - (sec.stillness / 100) * STILL_INCOME_LOSS;
  return v;
}

export function incomePerDay(s: GameState, f: FactionId): { gross: number; upkeep: number; net: number } {
  const c = s.corps[f];
  const m = corpMods(s, f);
  let gross = 0;
  for (const sec of s.sectors) gross += sectorIncome(s, f, sec);
  if (has(c, 'shellcos')) gross *= 1.2;
  gross *= m.incomeMult;
  if (c.heat >= 90) gross *= 0.6;
  // Verwaltung: Jeder gehaltene Sektor kostet, und ein großes Reich kostet überproportional.
  const n = controlledCount(s, f);
  let upkeep = 30 + n * UPKEEP_LIN + n * n * UPKEEP_SQ;
  for (const a of c.agents) upkeep += (10 + a.level * 4) * m.wageMult * agentMods(a.trait).salaryMult;
  upkeep = Math.round(upkeep * m.upkeepMult);
  const g = Math.round(gross);
  return { gross: g, upkeep, net: g - upkeep };
}

const UPKEEP_LIN = 8;
const UPKEEP_SQ = 2;
/** Preisaufschlag auf Operationen je gehaltenem Sektor über dem ersten. */
const OP_SIZE_COST = 0.14;

// ---------------------------------------------------------------- Operationen

/**
 * Tatsächlicher Preis einer Operation. Reiche und gut bewachte Sektoren sind
 * teurer, und ein großer Konzern zahlt überall Aufschlag.
 */
export function opCost(s: GameState, f: FactionId, op: OpId, sec: Sector): number {
  const def = OPS[op];
  if (!def.cost) return 0;
  const size = 1 + Math.max(0, controlledCount(s, f) - 1) * OP_SIZE_COST;
  // Spuren tilgt man bei der Aufsicht, nicht im Sektor: Der Preis folgt der Aufmerksamkeit.
  const local = op === 'purge' ? 1 + s.corps[f].heat / 150 : 0.55 + (sec.wealth + sec.security) / 16;
  return Math.round((def.cost * local * size * corpMods(s, f).opCostMult) / 5) * 5;
}

const AGGRESSIVE: Partial<Record<OpId, true>> = { infiltrate: true, subvert: true, sabotage: true };

// ------------------------------------------------- Unterton im Mehrspieler
//
// Die Resonanz gehört allen, also muss jeder sehen können, wer sie füttert, und etwas dagegen tun
// können. Die Regeln dieses Abschnitts gelten nur im Modus multi; die Buchführung (fed, stillBy)
// läuft in jeder Partie mit, wirkt im Solo aber auf nichts außer der Reihenfolge nach einer Konvergenz.

/** Ab diesem Beitrag zur Resonanz (in Punkten) gilt ein Konzern im Mehrspieler als Lauscher. */
export const LISTENER_FED = 6;
/** Fertigkeitspunkte Bonus auf Angriffe in Sektoren, die ein Lauscher hält (8 Punkte = 8 % Chance). */
export const LISTENER_EXPOSED = 4;
/** Anteil des Einkommens, den völlige Stille den kostet, der die Direktive silence nicht hat. */
export const STILL_INCOME_LOSS = 0.15;
/** Stille, die eine Dämpfung nimmt (plus 2 je Stufe des Agenten). */
export const DAMPEN_STILL = 30;
/** Resonanz, die je Punkt genommener Stille sofort weicht. Nicht durch die Zahl der Menschen geteilt. */
export const DAMPEN_RESONANCE = 0.06;
/** Einfluss, den eine volle Dämpfung die Urheber der Stille kostet (anteilig nach stillBy). */
export const DAMPEN_INFLUENCE = 8;

/** Gibt es diese Operation in dieser Partie überhaupt? Die Dämpfung nur im Mehrspieler. */
export const opAvailable = (s: GameState, op: OpId): boolean => op !== 'dampen' || s.mode === 'multi' || (s.scenario !== undefined && scenarioAllows(s, op));

/** Lauscher: Im Mehrspieler hat dieser Konzern die Resonanz spürbar gefüttert. Alle sehen es, alle dürfen zuschlagen. */
export function isListener(s: GameState, f: FactionId): boolean {
  const c = s.corps[f];
  return s.mode === 'multi' && c.alive && (c.fed ?? 0) >= LISTENER_FED;
}

/** Anteil eines Konzerns an allem, was die Resonanz bisher genährt hat (0..1). Wer gedämpft hat, steht bei 0. */
export function resonanceShare(s: GameState, f: FactionId): number {
  let sum = 0;
  for (const g of FACTION_IDS) sum += Math.max(0, s.corps[g].fed ?? 0);
  return sum > 0 ? Math.max(0, s.corps[f].fed ?? 0) / sum : 0;
}

/** Trifft ein Angriff von f in diesem Sektor einen Lauscher? */
function exposedListener(s: GameState, f: FactionId, sec: Sector): boolean {
  if (s.mode !== 'multi') return false;
  const o = controller(sec);
  return o !== null && !sameSide(s, o, f) && isListener(s, o);
}

/** Ältere Spielstände kennen fed und stillBy noch nicht. */
function upgrade(s: GameState): void {
  if (s.sectors[0].stillBy !== undefined && s.corps.dyna.fed !== undefined) return;
  for (const f of FACTION_IDS) s.corps[f].fed ??= 0;
  for (const sec of s.sectors) sec.stillBy ??= zeroes();
}

/**
 * Führt eine Handlung von f aus und schreibt ihm zu, was sich dabei an Resonanz und Stille bewegt hat.
 * So zählt auch mit, was Ereignisse und Direktiven über feedResonance tun.
 */
function attribute<T>(s: GameState, f: FactionId, act: () => T): T {
  upgrade(s);
  const c = s.corps[f];
  const resonance = s.resonance;
  const still = s.sectors.map((sec) => sec.stillness);
  const was = isListener(s, f);
  const out = act();
  c.fed += s.resonance - resonance;
  s.sectors.forEach((sec, i) => {
    const d = sec.stillness - still[i];
    if (d > 0) sec.stillBy[f] += d;
    else if (d < 0) {
      // Weniger Stille: Alle Anteile schrumpfen im selben Maß.
      let sum = 0;
      for (const g of FACTION_IDS) sum += sec.stillBy[g];
      const k = sum > sec.stillness ? sec.stillness / sum : 1;
      if (k < 1) for (const g of FACTION_IDS) sec.stillBy[g] *= k;
    }
  });
  if (!was && isListener(s, f)) {
    log(s, null, 'game.log.listener', { faction: ref.faction(f) }, 'weird');
    bus.emit({ type: 'alarm', corp: null });
  }
  return out;
}

export function opChance(s: GameState, f: FactionId, a: Agent, op: OpId, sec: Sector): number {
  const def = OPS[op];
  let skill = a.stats[def.stat] * 7 + a.level * 4 + sec.influence[f] / 5;
  if (has(s.corps[f], 'choir')) skill += 12;
  if (a.strain > 70) skill -= 10;
  if (op === 'infiltrate' && sec.trait === 'slum') skill += 10;
  if (op === 'attune' && sec.trait === 'source') skill += 30;
  if (AGGRESSIVE[op]) {
    // Fremder Werkschutz und fremde Absicherung erschweren jeden Angriff.
    if (sec.bulwark > 0 && sec.bulwarkBy !== null && !sameSide(s, sec.bulwarkBy, f)) skill -= 15;
    if (sec.shield > 0 && sec.shieldBy !== null && !sameSide(s, sec.shieldBy, f)) skill -= 15;
    // Gegen einen Lauscher schaut die Aufsicht weg, und seine eigenen Leute helfen mit.
    if (exposedListener(s, f, sec)) skill += LISTENER_EXPOSED;
  }
  const difficulty = sec.security * 6 + def.base;
  // Koop, Schulterschluss: Operiert ein Verbündeter zugleich im selben Sektor, steigt die Chance beider.
  const joint = s.coop && jointPartners(s, f, sec.id).length > 0 ? COOP_JOINT_BONUS : 0;
  return clamp(0.55 + (skill - difficulty) / 100 + chanceBonus(op, corpMods(s, f), agentMods(a.trait)) + joint, 0.05, 0.95);
}

function travelOf(s: GameState, f: FactionId, a: Agent, sec: Sector): number {
  return travelDays(hops(s, a.location, sec.id), corpMods(s, f), agentMods(a.trait));
}

export function opDuration(s: GameState, f: FactionId, a: Agent, op: OpId, sec: Sector): number {
  return OPS[op].days + travelOf(s, f, a, sec);
}

/** Liefert den Grund, warum die Operation nicht möglich ist, sonst null. */
export function opBlocked(s: GameState, f: FactionId, a: Agent, op: OpId, sec: Sector): string | null {
  const def = OPS[op];
  const c = s.corps[f];
  // Koop: Ein gefallener Konzern ist nicht am Ende der Partie – er wartet auf seine Rückkehr.
  if (s.coop && !s.result && !c.alive) return t('coop.blocked.fallen');
  if (s.result || !c.alive || c.control !== 'human') return t('game.blocked.over');
  if (def.requires && !has(c, def.requires)) return t('game.blocked.directive');
  if (a.status !== 'idle') return t('game.blocked.busy');
  if (c.credits < opCost(s, f, op, sec)) return t('game.blocked.credits');
  if (op === 'sabotage' && !topFoe(s, sec, f)) return t('game.blocked.noRival');
  // Koop: Befestigen geht auch für einen Verbündeten – es zählt, was die eigene Seite im Sektor hält.
  if (op === 'fortify' && (s.coop ? sideShare(s, sec, f) : sec.influence[f]) < 25) return t('game.blocked.fortify', { n: 25 });
  if (s.coop && (op === 'infiltrate' || op === 'subvert') && roomFor(s, sec, f) < 1) return t('coop.blocked.allyFull');
  if (op === 'purge' && c.heat < 1) return t('game.blocked.purge');
  if (op === 'attune' && sec.stillness >= 100) return t('game.blocked.silent');
  if (op === 'attune' && s.mode === 'multi' && sec.hq && sec.hq !== f) return t('game.blocked.hqAttune');
  if (AGGRESSIVE[op] && charterShields(s, f, sec)) return t('game.blocked.charter', { n: HQ_CHARTER_DAYS });
  if (op === 'dampen' && !opAvailable(s, op)) return t('game.blocked.multiOnly');
  if (op === 'dampen' && sec.stillness < 1) return t('game.blocked.loud');
  return null;
}

export function startOp(s: GameState, f: FactionId, agentId: number, op: OpId, sectorId: string): boolean {
  const c = s.corps[f];
  if (!c || !OP_IDS.includes(op)) return false;
  const a = c.agents.find((x) => x.id === agentId);
  const sec = s.sectors.find((x) => x.id === sectorId);
  if (!a || !sec) return false;
  if (opBlocked(s, f, a, op, sec)) return false;
  const travel = travelOf(s, f, a, sec);
  const total = OPS[op].days + travel;
  c.stats.opsStarted[op] = (c.stats.opsStarted[op] ?? 0) + 1;
  c.credits -= opCost(s, f, op, sec);
  a.status = 'op';
  a.op = { op, sector: sectorId, from: a.location, travel, daysLeft: total, total, chance: opChance(s, f, a, op, sec) };
  if (s.coop) {
    // Schulterschluss: Der Bonus steckt für den Neuen schon in der Chance; die laufenden Operationen der Partner ziehen nach.
    const partners = jointPartners(s, f, sectorId);
    if (partners.length) {
      a.op.joint = true;
      c.stats.joint = (c.stats.joint ?? 0) + 1;
      for (const p of partners) {
        const pc = s.corps[p.corp];
        const po = pc.agents.find((x) => x.id === p.agent)?.op;
        if (!po || po.joint) continue;
        po.joint = true;
        po.chance = Math.min(0.95, po.chance + COOP_JOINT_BONUS);
        pc.stats.joint = (pc.stats.joint ?? 0) + 1;
      }
    }
  }
  return true;
}

function resolveOp(s: GameState, f: FactionId, a: Agent): void {
  const c = s.corps[f];
  const op = a.op!;
  const def = OPS[op.op];
  const sec = sectorById(s, op.sector);
  a.location = sec.id;
  a.op = null;
  a.status = 'idle';

  const roll = rand(s);
  const ok = roll < op.chance;
  const crit = !ok && roll > Math.min(0.97, op.chance + 0.35);
  const m = corpMods(s, f);
  const am = agentMods(a.trait);
  const heatMul = (has(c, 'ghostnet') ? 0.7 : 1) * m.heatGainMult * am.heatGainMult * (AGGRESSIVE[op.op] && exposedListener(s, f, sec) ? 0.5 : 1);
  const strainMul = (1 + s.resonance / 100) * (has(c, 'choir') ? 1.5 : 1) * m.strainGainMult * am.strainGainMult;
  a.strain += def.strain * strainMul * (ok ? 1 : 1.3);
  c.heat = clamp(c.heat + def.heat * (ok ? 0.6 : 1.4) * heatMul, 0, 100);
  let popup = t(crit ? 'game.popup.exposed' : 'game.popup.failed');
  const where = ref.sector(sec);

  if (ok) {
    c.stats.opsOk++;
    switch (op.op) {
      case 'infiltrate': {
        const gain = Math.round((5 + Math.floor(a.level / 2) + randInt(s, 0, 3)) * m.influenceGainMult);
        popup = t('game.popup.influence', { n: gain });
        log(s, f, 'game.log.op.infiltrate', { agent: a.name, sector: where, n: gain }, 'good');
        addInfluence(s, sec, f, gain);
        break;
      }
      case 'subvert': {
        const chest = has(c, 'warchest');
        const gain = Math.round((9 + randInt(s, 0, 5) + (chest ? 3 : 0)) * m.influenceGainMult);
        const rival = topFoe(s, sec, f);
        if (rival) {
          addInfluence(s, sec, rival, chest ? -20 : -10);
          const rc = s.corps[rival];
          if (rc.alive && rc.control === 'ai') rc.grudge[f] = Math.min(30, rc.grudge[f] + 2);
        }
        popup = t('game.popup.influence', { n: gain });
        log(s, f, 'game.log.op.subvert', { agent: a.name, sector: where, n: gain }, 'good');
        addInfluence(s, sec, f, gain);
        break;
      }
      case 'sabotage': {
        const rival = topFoe(s, sec, f);
        const loss = 14 + randInt(s, 0, 8);
        sec.unrest = clamp(sec.unrest + 12 * m.unrestGainMult, 0, 100);
        if (rival) {
          popup = t('game.popup.rivalLoss', { faction: FACTIONS[rival].short, n: loss });
          log(s, f, 'game.log.op.sabotage', { agent: a.name, sector: where, faction: ref.faction(rival), n: loss }, 'good');
          addInfluence(s, sec, rival, -loss);
          if (isHuman(s, rival)) {
            // Ein Mensch wehrt sich selbst; er erfährt nur, wer es war.
            log(s, rival, 'game.log.op.sabotaged', { faction: ref.faction(f), sector: where, n: loss }, 'bad');
            bus.emit({ type: 'rival', sectorId: sec.id, rival: f, corp: rival });
          } else provoke(s, rival, sec, f);
        }
        break;
      }
      case 'fortify': {
        sec.shield = Math.round((has(c, 'bastion') ? 80 : 45) * m.shieldDaysMult);
        sec.shieldBy = f;
        popup = t('game.popup.fortified');
        log(s, f, 'game.log.op.fortify', { agent: a.name, sector: where, n: sec.shield }, 'good');
        addInfluence(s, sec, f, 3 * m.influenceGainMult);
        break;
      }
      case 'datamine': {
        const data = Math.round((10 + sec.wealth * 2 + randInt(s, 0, 8)) * (sec.trait === 'archive' ? 2 : 1) * m.dataGainMult);
        const cr = sec.wealth * 25;
        c.data += data;
        c.credits += cr;
        popup = t('game.popup.data', { n: data });
        log(s, f, 'game.log.op.datamine', { agent: a.name, sector: where, data, credits: cr }, 'good');
        break;
      }
      case 'purge': {
        const drop = 14 + randInt(s, 0, 6);
        c.heat = clamp(c.heat - drop, 0, 100);
        popup = t('game.popup.heat', { n: drop });
        log(s, f, 'game.log.op.purge', { agent: a.name, n: drop }, 'good');
        break;
      }
      case 'attune': {
        const source = sec.trait === 'source';
        const gain = Math.round((22 + randInt(s, 0, 8)) * m.influenceGainMult);
        sec.stillness = clamp(sec.stillness + (source ? 40 : 25), 0, 100);
        sec.unrest = clamp(sec.unrest - 20, 0, 100);
        feedResonance(s, f, source ? 8 : 5);
        popup = t('game.popup.attuned', { n: gain });
        log(s, f, 'game.log.op.attune', { agent: a.name, sector: where, n: gain }, 'weird');
        addInfluence(s, sec, f, gain);
        break;
      }
      case 'dampen': {
        const before = sec.stillness;
        const cut = Math.min(before, DAMPEN_STILL + a.level * 2);
        // Mit der Stille bricht auch der Halt derer, die sie gebracht haben.
        for (const g of FACTION_IDS) {
          const part = before > 0 ? sec.stillBy[g] / before : 0;
          if (part <= 0) continue;
          addInfluence(s, sec, g, -DAMPEN_INFLUENCE * part * (cut / DAMPEN_STILL));
          if (g !== f && isHuman(s, g)) log(s, g, 'game.log.op.dampened', { faction: ref.faction(f), sector: where, n: Math.round(cut) }, allied(s, f, g) ? 'info' : 'bad');
        }
        sec.stillness = before - cut;
        s.resonance = clamp(s.resonance - cut * DAMPEN_RESONANCE, 0, 100);
        popup = t('game.popup.dampened', { n: Math.round(cut) });
        log(s, f, 'game.log.op.dampen', { agent: a.name, sector: where, n: Math.round(cut) }, 'good');
        break;
      }
    }
  } else {
    c.stats.opsFail++;
    if (crit) {
      a.status = 'recovering';
      a.recover = 8;
      a.strain += 12 * m.strainGainMult * am.strainGainMult;
      c.heat = clamp(c.heat + def.heat * heatMul, 0, 100);
      log(s, f, 'game.log.op.exposed', { agent: a.name, op: ref.op(op.op), sector: where }, 'bad');
    } else {
      log(s, f, 'game.log.op.failed', { agent: a.name, op: ref.op(op.op), sector: where }, 'info');
    }
  }
  bus.emit({ type: 'op', corp: f, sectorId: sec.id, ok, text: popup });

  a.xp += (ok ? 10 : 4) * m.xpGainMult * am.xpGainMult;
  if (a.level < 6 && a.xp >= a.level * 20) {
    a.xp -= a.level * 20;
    a.level++;
    const st = pick(s, STATS);
    a.stats[st] = clamp(a.stats[st] + 1, 1, 10);
    log(s, f, 'game.log.levelUp', { agent: a.name, level: a.level, stat: ref.stat(st) }, 'info');
  }

  if (a.strain >= 100) {
    c.agents = c.agents.filter((x) => x !== a);
    c.stats.agentsLost++;
    if (s.resonance >= 20) log(s, f, 'game.log.lost.listening', { agent: a.name, sector: where }, 'weird');
    else log(s, f, 'game.log.lost.burnout', { agent: a.name }, 'bad');
  }
}

// ------------------------------------------------------- Rekruten, Direktiven

export function recruit(s: GameState, f: FactionId, index: number): boolean {
  const c = s.corps[f];
  if (!c || s.result || !c.alive || c.control !== 'human') return false;
  const a = c.recruits[index];
  if (!a || c.agents.length >= maxAgents(s, f) || c.credits < recruitCost(s, f, a)) return false;
  c.credits -= recruitCost(s, f, a);
  c.recruits.splice(index, 1);
  delete a.price;
  c.agents.push(a);
  priceRecruits(s, f);
  log(s, f, 'game.log.recruit', { agent: a.name, ...selfRefs(s, f) }, 'info');
  return true;
}

export function directiveBlocked(s: GameState, f: FactionId, id: DirectiveId): string | null {
  const c = s.corps[f];
  const d = DIRECTIVES.find((x) => x.id === id);
  if (!d || s.result || !c.alive || c.control !== 'human') return t('game.blocked.over');
  if (has(c, id)) return t('game.blocked.enacted');
  if (d.requires && !has(c, d.requires)) return t('game.blocked.requires', { name: DIRECTIVES.find((x) => x.id === d.requires)!.name });
  if (c.credits < d.credits) return t('game.blocked.credits');
  if (c.data < d.data) return t('game.blocked.data');
  return null;
}

export function buyDirective(s: GameState, f: FactionId, id: DirectiveId): boolean {
  const c = s.corps[f];
  if (!c || directiveBlocked(s, f, id)) return false;
  const d = DIRECTIVES.find((x) => x.id === id)!;
  c.credits -= d.credits;
  c.data -= d.data;
  c.directives.push(id);
  if (d.resonance) attribute(s, f, () => feedResonance(s, f, d.resonance!));
  log(s, f, 'game.log.directive', { name: ref.directive(id) }, d.resonance ? 'weird' : 'major');
  checkOutcome(s);
  return true;
}

// ------------------------------------------------------------------ Ereignisse

function maybeStory(s: GameState, f: FactionId): void {
  const c = s.corps[f];
  if (c.pendingEvent) return;
  const deadline = s.mode === 'multi' ? s.day + EVENT_DEADLINE_DAYS : null;
  // Resonanzschwellen haben Vorrang und kommen für jeden Konzern genau einmal.
  for (const e of STORY) {
    if (e.threshold !== undefined && s.resonance >= e.threshold && !c.seenEvents.includes(e.id)) {
      c.pendingEvent = { id: e.id, sectorId: null, deadline };
      bus.emit({ type: 'story', corp: f, weird: true });
      return;
    }
  }
  if (s.day - c.lastEventDay < 14 || rand(s) > 0.12) return;
  const ctx = storyCtx(s, f);
  const options: { id: string; sectorId: string | null }[] = [];
  for (const e of STORY) {
    if (e.threshold !== undefined) continue;
    if (e.once && c.seenEvents.includes(e.id)) continue;
    if (e.cond && !e.cond(ctx)) continue;
    let sectorId: string | null = null;
    if (e.sector) {
      const sec = e.sector(ctx);
      if (!sec) continue;
      sectorId = sec.id;
    }
    options.push({ id: e.id, sectorId });
  }
  if (!options.length) return;
  c.pendingEvent = { ...pick(s, options), deadline };
  bus.emit({ type: 'story', corp: f, weird: !!STORY_BY_ID[c.pendingEvent.id].weird });
}

export function resolveEvent(s: GameState, f: FactionId, choiceIndex: number): boolean {
  const c = s.corps[f];
  const p = c?.pendingEvent;
  if (!p || s.result) return false;
  const e = STORY_BY_ID[p.id];
  const ctx = storyCtx(s, f);
  const choice = e?.choices[choiceIndex];
  if (!choice || (choice.can && !choice.can(ctx))) return false;
  const sec = p.sectorId ? sectorById(s, p.sectorId) : null;
  c.pendingEvent = null;
  c.lastEventDay = s.day;
  if (!c.seenEvents.includes(e.id)) c.seenEvents.push(e.id);
  const line = attribute(s, f, () => choice.apply(ctx, sec));
  log(s, f, line.key, line.params, e.weird ? 'weird' : 'info');
  checkOutcome(s);
  return true;
}

/**
 * Die Wahl, die der Vorstand von selbst trifft, wenn die Frist verstreicht: die erste, die
 * immer möglich ist, sonst die erste, die gerade möglich ist. -1: keine.
 */
export function defaultChoice(s: GameState, f: FactionId): number {
  const p = s.corps[f].pendingEvent;
  const e = p ? STORY_BY_ID[p.id] : undefined;
  if (!e) return -1;
  const free = e.choices.findIndex((c) => !c.can);
  if (free >= 0) return free;
  const ctx = storyCtx(s, f);
  return e.choices.findIndex((c) => c.can!(ctx));
}

function autoResolve(s: GameState, f: FactionId): void {
  const c = s.corps[f];
  const i = defaultChoice(s, f);
  if (i >= 0 && resolveEvent(s, f, i)) return;
  // Nichts wählbar oder Ereignis unbekannt: zu den Akten.
  c.pendingEvent = null;
  c.lastEventDay = s.day;
}

// ------------------------------------------------------------------ KI-Konzerne

/** Temperament der KI: Grundaktivität pro Tag und Abstand zwischen ihren Vorhaben. */
const PERSONA: Record<FactionId, { base: number; planEvery: number }> = {
  // Dyna, von der KI geführt: der Platzhirsch. Fast so angriffslustig wie Ostrava, aber mit Preiskämpfen statt Anzeigen.
  dyna: { base: 0.25, planEvery: 48 },
  helix: { base: 0.2, planEvery: 60 },
  ostrava: { base: 0.27, planEvery: 45 },
  meridian: { base: 0.23, planEvery: 50 },
};

/**
 * Wessen Temperament ein KI-Konzern zeigt. Die vier Temperamente gehören der Solopartie. Im Mehrspieler
 * spielen alle KI-Konzerne den Platzhirsch: im Koop, damit kein Bündnis den bequemeren Gegner zieht, im
 * Versus, damit kein Mensch den bequemeren Nachbarn hat – das Temperament hinge sonst am Konzern statt am
 * Platz, und kein Platzausgleich (versus in maps.ts) könnte es mit „zufälligen Hauptquartieren“ auffangen.
 */
const personaOf = (s: GameState, r: FactionId): FactionId => (s.mode === 'multi' && !inAlliance(s, r) ? 'dyna' : r);

const RAMP_DAYS = 120;

interface RivalCtx {
  /** Wer die meisten Sektoren hält (mindestens zwei, ohne Gleichstand). */
  leader: FactionId | null;
  /** Lebende, von Menschen geführte Konzerne. */
  humans: FactionId[];
  /** Kontrollierte Sektoren je Konzern. */
  count: Record<FactionId, number>;
  /** Der Mensch, der vorne liegt: Ihn nimmt sich das Kartell vor. */
  top: FactionId | null;
  topN: number;
  /** 0 vor dem Kartell, danach wachsend. */
  late: number;
  /** 0..1, Anlaufphase: Anfangs sind die KI-Konzerne mit sich selbst beschäftigt. */
  ramp: number;
}

const totalInfluence = (s: GameState, f: FactionId): number => {
  let sum = 0;
  for (const sec of s.sectors) sum += sec.influence[f];
  return sum;
};

/** Der führende Mensch: die meisten Sektoren, bei Gleichstand der größere Gesamteinfluss. */
function topHuman(s: GameState, humans: FactionId[], count: Record<FactionId, number>): FactionId | null {
  let top: FactionId | null = null;
  let topInf = 0;
  for (const h of humans) {
    const inf = humans.length > 1 ? totalInfluence(s, h) : 0;
    if (top === null || count[h] > count[top] || (count[h] === count[top] && inf > topInf)) {
      top = h;
      topInf = inf;
    }
  }
  return top;
}

function rivalCtx(s: GameState, r?: FactionId): RivalCtx {
  let leader: FactionId | null = null;
  let bestN = 1;
  const count = zeroes();
  for (const f of FACTION_IDS) {
    const n = controlledCount(s, f);
    count[f] = n;
    if (n > bestN) {
      bestN = n;
      leader = f;
    } else if (n === bestN) leader = null;
  }
  // Koop: Für das Kartell zählt das ganze Bündnis als Gegner, auch treuhänderisch geführte Konzerne.
  // Ein Treuhänder selbst (r im Bündnis) hat keine Menschen zum Gegner.
  const humans = !s.coop ? humansOf(s) : r && inAlliance(s, r) ? [] : s.humans.filter((h) => s.corps[h].alive);
  const top = topHuman(s, humans, count);
  return {
    leader, humans, count, top, topN: top ? count[top] : 0,
    late: Math.max(0, s.day - cartelDay(s)) / 150, ramp: Math.min(1, s.day / RAMP_DAYS),
  };
}

/** Steht dieser Sektor unter dem Schutz eines Stillhaltens? Finger weg von allem, worin der Partner nennenswert steckt. */
function trucedHere(s: GameState, r: FactionId, sec: Sector): boolean {
  const truce = s.corps[r].truce;
  for (const h of FACTION_IDS) if (truce[h] > 0 && sec.influence[h] >= 20 && isHuman(s, h)) return true;
  return false;
}

/** Darf der KI-Konzern in diesem Sektor überhaupt handeln? */
function canTarget(s: GameState, r: FactionId, sec: Sector, respectTruce: boolean): boolean {
  const own = sec.influence[r];
  if (!(own > 0 || sec.links.some((n) => sectorById(s, n).influence[r] >= 30))) return false;
  // Ein fremdes Hauptquartier greift nur an, wer bereits vor dessen Tür steht.
  if (sec.hq && sec.hq !== r && !sec.links.some((n) => controller(sectorById(s, n)) === r)) return false;
  // Das Hauptquartier eines Menschen bleibt in der Anlaufphase verschont.
  if (sec.hq && sec.hq !== r && isHuman(s, sec.hq) && s.day < diffOf(s).grace + 30) return false;
  if (respectTruce && trucedHere(s, r, sec)) return false;
  return true;
}

/** Die stärkste andere Fraktion im Sektor, sofern sie nennenswert vertreten ist. */
function occupant(sec: Sector, r: FactionId): FactionId | null {
  let best: FactionId | null = null;
  for (const f of FACTION_IDS) {
    if (f === r || sec.influence[f] < 25) continue;
    if (!best || sec.influence[f] > sec.influence[best]) best = f;
  }
  return best;
}

function scoreTarget(s: GameState, r: FactionId, sec: Sector, ctx: RivalCtx): number {
  const own = sec.influence[r];
  const owner = s.coop ? holderOf(s, sec) : controller(sec);
  const humanOwner = owner !== null && owner !== r && ctx.humans.includes(owner) ? owner : null;
  let score = rand(s) * 5;
  if (own >= 88) score -= 10;
  switch (personaOf(s, r)) {
    case 'helix':
      // Ökonom: geht dem Geld nach, baut eigene Sektoren aus, meidet Streit.
      score += sec.wealth * 1.5;
      if (own >= 20 && own < 50) score += 5;
      else if (own >= 50 && own < 85) score += 3;
      if (sec.trait === 'finance') score += 2;
      if (owner && owner !== r) score -= 3;
      break;
    case 'ostrava': {
      // Schläger: sucht den schwächsten Sektor eines Menschen und den Weg zu dessen Hauptquartier.
      score += sec.wealth * 0.5;
      if (own >= 20 && own < 50) score += 3;
      if (humanOwner) score += (6 + (100 - sec.influence[humanOwner]) / 8) * ctx.ramp;
      else if (ctx.humans.some((h) => sec.influence[h] >= 25)) score += 3 * ctx.ramp;
      if (sec.hq && sec.hq !== r && ctx.humans.includes(sec.hq)) score += 3 * ctx.ramp;
      else if (ctx.humans.some((h) => sec.links.includes(s.hq[h]))) score += 4 * ctx.ramp;
      break;
    }
    case 'meridian':
      // Opportunist: geht auf den, der gerade vorne liegt.
      score += sec.wealth * 0.8;
      if (own >= 20 && own < 50) score += 4;
      if (ctx.leader && ctx.leader !== r) {
        const l = sec.influence[ctx.leader];
        if (owner === ctx.leader) score += 6 + (100 - l) / 10;
        else if (l >= 30) score += 3;
      }
      break;
    case 'dyna':
      // Platzhirsch: Dyna sitzt in der Mitte und nimmt jeden Menschen als Hauptkonkurrenten ernst.
      score += sec.wealth * 0.8;
      if (own >= 20 && own < 50) score += 4;
      if (humanOwner) score += (5 + (100 - sec.influence[humanOwner]) / 10) * ctx.ramp;
      else if (ctx.humans.some((h) => sec.influence[h] >= 25)) score += 2.5 * ctx.ramp;
      if (sec.hq && sec.hq !== r && ctx.humans.includes(sec.hq)) score += 2 * ctx.ramp;
      else if (ctx.humans.some((h) => sec.links.includes(s.hq[h]))) score += 3 * ctx.ramp;
      break;
  }
  // Groll, der Erfolg eines Menschen und das Kartell lenken alle auf ihn.
  const grudge = s.corps[r].grudge;
  for (const h of ctx.humans) if (sec.influence[h] >= 30) score += grudge[h] * 0.4;
  if (humanOwner) {
    score += Math.max(0, ctx.count[humanOwner] - 5) * 0.8;
    if (humanOwner === ctx.top) score += ctx.late * 3;
  } else if (owner && owner !== r) {
    // Auch ein übermächtiger KI-Konzern zieht die anderen auf sich, bis das Kartell steht.
    if (ctx.late > 0) score -= ctx.late * 2;
    else score += Math.max(0, ctx.count[owner] - 4) * 1.5;
  }
  if (s.coop) {
    // Die eigene Seite lässt man in Ruhe; das eigene Hauptquartier wird verteidigt, sobald der Gegner darin Fuß fasst.
    if (owner && owner !== r && allied(s, r, owner)) score -= 8;
    if (sec.hq === r && foeShare(s, sec, r) >= 20) score += 10;
  }
  return score;
}

/** Dämpfung fremder Züge durch Absicherung, Stille und Heimvorteil. */
function resistance(s: GameState, sec: Sector, r: FactionId, ctx: RivalCtx): number {
  let k = 1;
  if (sec.stillness >= 50) k *= 0.3;
  if (sec.shield > 0 && sec.shieldBy !== r) k *= 0.35;
  if (sec.hq && sec.hq !== r && isHuman(s, sec.hq)) k *= Math.min(1, 0.4 + ctx.late * 0.15);
  return k;
}

/** Der stärkste lebende Konkurrent außer r und skip. */
function otherRival(s: GameState, r: FactionId, skip: FactionId | null, ctx: RivalCtx): FactionId | null {
  let best: FactionId | null = null;
  for (const q of FACTION_IDS) {
    if (q === r || q === skip || !s.corps[q].alive || allied(s, r, q)) continue;
    if (!best || ctx.count[q] > ctx.count[best]) best = q;
  }
  return best;
}

function rivalTurn(s: GameState, r: FactionId): void {
  const st = s.corps[r];
  if (!st.alive || st.control !== 'ai') return;
  const ctx = rivalCtx(s, r);
  // Koop: Der Konzern eines ausgefallenen Spielers wird treuhänderisch geführt – ohne Vorhaben, mit ruhiger Hand.
  const trustee = inAlliance(s, r);
  const noTruces = worldMods(s).noTruces;
  let maxGrudge = 0;
  for (const h of FACTION_IDS) {
    st.grudge[h] = Math.max(0, st.grudge[h] - 0.12);
    if (noTruces) st.truce[h] = 0;
    if (st.truce[h] > 0) st.truce[h]--;
    if (st.grudge[h] > maxGrudge && ctx.humans.includes(h)) maxGrudge = st.grudge[h];
  }

  // Der Anbieter (Meridian, sonst Helix; nur in der Solopartie, siehe truceBroker) hält von sich aus still,
  // solange ein anderer Konzern die größere Gefahr ist als dieser Mensch.
  if (r === truceBroker(s) && !noTruces && s.day >= 40 && s.day - st.lastOffer >= 120) {
    for (const h of ctx.humans) {
      if (st.truce[h] > 0 || st.grudge[h] >= 6) continue;
      const q = otherRival(s, r, h, ctx);
      if (q && ctx.count[q] > ctx.count[h] && ctx.count[q] >= ctx.count[r] && rand(s) < 0.05) {
        st.truce[h] = 45;
        st.lastOffer = s.day;
        if (st.plan?.victim === h) st.plan = null;
        log(s, h, 'game.log.truce.offer', { faction: ref.faction(r), other: ref.faction(q), n: st.truce[h] }, 'info');
        return;
      }
    }
  }

  if (!trustee) planStep(s, r, ctx);

  // Tagesgeschäft: Je mehr die Welt einem Menschen gehört, desto entschlossener wehren sich die anderen.
  const pressure = ctx.topN * 0.012;
  // Große KI-Konzerne werden träge: Jeder Sektor über dem vierten bindet Kräfte.
  const sloth = Math.max(0, ctx.count[r] - 4) * 0.03;
  const p = (PERSONA[personaOf(s, r)].base + Math.min(0.15, s.day / 2500) + pressure + maxGrudge * 0.008 + ctx.late * 0.05 - sloth) * rivalActivity(s);
  // Koop: Das Kartell kann mehrmals am Tag ziehen (p über 1); ein Treuhänder zieht im gewöhnlichen Takt.
  let left = s.coop
    ? trustee ? p / (s.scenario ? scenarioAi(s).coop : coopActivity(s)) : p * (s.scenario ? scenarioResolve(s) : cartelResolve(s))
    : Math.min(1, p);
  do {
    if (rand(s) <= left) {
      let best: Sector | null = null;
      let bestScore = -Infinity;
      for (const sec of s.sectors) {
        if (!canTarget(s, r, sec, true)) continue;
        const score = scoreTarget(s, r, sec, ctx);
        if (score > bestScore) {
          bestScore = score;
          best = sec;
        }
      }
      if (!best) return;
      // Wer den Sektor hält, wird gezielt verdrängt, nicht nur anteilig. Im Koop nie die eigene Seite.
      let victim = occupant(best, r);
      if (victim && allied(s, r, victim)) {
        victim = topFoe(s, best, r);
        if (victim && best.influence[victim] < 25) victim = null;
      }
      const gain = (5 + rand(s) * 6 + s.day / 150 + ctx.late * 2.5) * rivalStrength(s, victim) * resistance(s, best, r, ctx);
      if (victim) addInfluence(s, best, victim, -gain * 0.15);
      addInfluence(s, best, r, gain);
      for (const h of ctx.humans) if (best.influence[h] >= 15) bus.emit({ type: 'rival', sectorId: best.id, rival: r, corp: h });
    }
    left -= 1;
  } while (left > 0);
}

// ---------------------------------------------------------- Vorhaben der KI

/** Sabotage bleibt nicht folgenlos: Groll, Ende des Stillhaltens, gestörte Vorhaben. */
function provoke(s: GameState, r: FactionId, sec: Sector, by: FactionId): void {
  const st = s.corps[r];
  if (!st.alive || st.control !== 'ai') return;
  st.grudge[by] = Math.min(30, st.grudge[by] + 6);
  if (st.truce[by] > 0) {
    st.truce[by] = 0;
    log(s, by, 'game.log.truce.void', { faction: ref.faction(r) }, 'bad');
  }
  if (st.plan) {
    if (st.plan.sectorId === sec.id || rand(s) < 0.5) {
      st.plan = null;
      st.planCooldown = Math.max(st.planCooldown, 12);
      log(s, by, 'game.log.plan.foiled', { faction: ref.faction(r) }, 'good');
    }
  } else if (st.grudge[by] >= 12) {
    // Vergeltung kommt bald.
    st.planCooldown = Math.min(st.planCooldown, 2);
  }
}

/** Ziel für einen Vorstoß: der schwächste gehaltene Sektor des Opfers, sonst dessen stärkster Brückenkopf. */
function offensiveTarget(s: GameState, r: FactionId, victim: FactionId): Sector | null {
  const human = isHuman(s, victim);
  let best: Sector | null = null;
  let bestScore = -Infinity;
  for (const sec of s.sectors) {
    const v = sec.influence[victim];
    if (v < 25 || !canTarget(s, r, sec, true)) continue;
    let score = controller(sec) === victim ? 20 + (100 - v) / 5 : v / 5;
    if (human && sec.links.includes(s.hq[victim])) score += 3;
    score += sec.wealth / 4 + rand(s) * 3;
    if (score > bestScore) {
      bestScore = score;
      best = sec;
    }
  }
  return best;
}

function tryOffensive(s: GameState, r: FactionId, victim: FactionId, revenge: boolean): boolean {
  const st = s.corps[r];
  if (!s.corps[victim].alive) return false;
  const human = isHuman(s, victim);
  if (human && st.truce[victim] > 0) return false;
  const sec = offensiveTarget(s, r, victim);
  if (!sec) return false;
  if (human) {
    const days = revenge ? 5 : randInt(s, 7, 10);
    st.plan = { kind: 'offensive', sectorId: sec.id, daysLeft: days, victim };
    log(s, victim, revenge ? 'game.log.plan.revenge' : 'game.log.plan.offensive', { faction: ref.faction(r), sector: ref.sector(sec), n: days }, 'bad');
    bus.emit({ type: 'rival', sectorId: sec.id, rival: r, corp: victim });
  } else {
    st.plan = { kind: 'offensive', sectorId: sec.id, daysLeft: randInt(s, 5, 8), victim };
    log(s, null, 'game.log.plan.rivalOffensive', { faction: ref.faction(r), sector: ref.sector(sec), victim: ref.faction(victim) }, 'info');
  }
  return true;
}

function trySmear(s: GameState, r: FactionId, victim: FactionId | null): boolean {
  const st = s.corps[r];
  if (!victim || !isHuman(s, victim) || st.truce[victim] > 0) return false;
  const days = randInt(s, 6, 9);
  const hq = hqOf(s, r);
  st.plan = { kind: 'smear', sectorId: hq.id, daysLeft: days, victim };
  log(s, victim, 'game.log.plan.smear', { faction: ref.faction(r), n: days }, 'bad');
  bus.emit({ type: 'rival', sectorId: hq.id, rival: r, corp: victim });
  return true;
}

function tryPricewar(s: GameState, r: FactionId, victim: FactionId | null): boolean {
  const st = s.corps[r];
  if (!victim || !isHuman(s, victim) || st.truce[victim] > 0) return false;
  let best: Sector | null = null;
  for (const sec of s.sectors) {
    if (controller(sec) !== victim || sec.id === s.hq[victim] || sec.unrest >= 40) continue;
    if (!(sec.influence[r] > 0 || sec.links.some((n) => sectorById(s, n).influence[r] >= 30))) continue;
    if (!best || sec.wealth > best.wealth) best = sec;
  }
  if (!best) return false;
  const days = randInt(s, 6, 9);
  st.plan = { kind: 'pricewar', sectorId: best.id, daysLeft: days, victim };
  log(s, victim, 'game.log.plan.pricewar', { faction: ref.faction(r), sector: ref.sector(best), n: days }, 'bad');
  bus.emit({ type: 'rival', sectorId: best.id, rival: r, corp: victim });
  return true;
}

/** Werkschutz wirkt sofort und ist kein schwebendes Vorhaben. */
function tryBulwark(s: GameState, r: FactionId, ctx: RivalCtx): boolean {
  let best: Sector | null = null;
  let bestScore = -Infinity;
  for (const sec of s.sectors) {
    if (controller(sec) !== r || sec.bulwark > 0) continue;
    let threat = 0;
    for (const h of ctx.humans) if (sec.influence[h] > threat) threat = sec.influence[h];
    const score = threat * 0.5 + sec.wealth + (sec.hq === r ? 2 : 0) + rand(s) * 3;
    if (score > bestScore) {
      bestScore = score;
      best = sec;
    }
  }
  if (!best) return false;
  best.bulwark = 40;
  best.bulwarkBy = r;
  addInfluence(s, best, r, 4);
  const params = { faction: ref.faction(r), sector: ref.sector(best), n: best.bulwark };
  for (const h of ctx.humans) {
    const near = best.influence[h] >= 10 || best.links.some((n) => controller(sectorById(s, n)) === h);
    log(s, h, 'game.log.bulwark', params, near ? 'bad' : 'info');
    if (near) bus.emit({ type: 'rival', sectorId: best.id, rival: r, corp: h });
  }
  return true;
}

/**
 * Der Mensch, gegen den sich die Vorhaben dieses KI-Konzerns gerade richten: einer, den er erreichen
 * kann, bevorzugt der größte und der, auf den er den meisten Groll hat. Das Kartell nimmt den Führenden.
 */
function focusHuman(s: GameState, r: FactionId, ctx: RivalCtx): FactionId | null {
  if (ctx.humans.length <= 1) return ctx.humans[0] ?? null;
  const st = s.corps[r];
  let best: FactionId | null = null;
  let bestScore = -Infinity;
  for (const h of ctx.humans) {
    const reach = s.sectors.some((sec) => sec.influence[h] >= 25 && canTarget(s, r, sec, false));
    let score = ctx.count[h] * 2 + st.grudge[h] * 0.5 + (reach ? 10 : 0) - (st.truce[h] > 0 ? 20 : 0);
    if (ctx.late > 0 && h === ctx.top) score += 6;
    if (score > bestScore) {
      bestScore = score;
      best = h;
    }
  }
  return best;
}

function choosePlan(s: GameState, r: FactionId, ctx: RivalCtx): boolean {
  const st = s.corps[r];
  // Vergeltung geht vor.
  let angry: FactionId | null = null;
  for (const h of ctx.humans) {
    if (st.truce[h] > 0 || st.grudge[h] < 12) continue;
    if (!angry || st.grudge[h] > st.grudge[angry]) angry = h;
  }
  if (angry && (tryOffensive(s, r, angry, true) || trySmear(s, r, angry))) {
    st.grudge[angry] -= 10;
    return true;
  }
  const roll = rand(s);
  const hostile = ctx.late > 0 || ctx.topN >= 7;
  const me = focusHuman(s, r, ctx);
  const q = otherRival(s, r, me, ctx);
  const push = (v: FactionId | null): boolean => v !== null && !allied(s, r, v) && tryOffensive(s, r, v, false);
  switch (personaOf(s, r)) {
    case 'helix':
      if (hostile && roll < 0.4) return push(me) || tryPricewar(s, r, me);
      if (roll < 0.45) return tryBulwark(s, r, ctx) || tryPricewar(s, r, me);
      if (roll < 0.8) return tryPricewar(s, r, me) || tryBulwark(s, r, ctx);
      return push(q) || tryBulwark(s, r, ctx);
    case 'ostrava':
      if (roll < (hostile ? 0.8 : 0.6)) return push(me) || trySmear(s, r, me);
      if (roll < 0.85) return push(q) || tryBulwark(s, r, ctx);
      return trySmear(s, r, me) || tryBulwark(s, r, ctx);
    case 'meridian': {
      // Wer vorne liegt, bekommt Meridian zu spüren. Ohne klaren Ersten trifft es mal den Menschen, mal die anderen.
      const target: FactionId | null = ctx.leader && ctx.leader !== r ? ctx.leader : hostile || roll < 0.5 ? me : (q ?? me);
      if (target !== null && ctx.humans.includes(target)) {
        if (roll < 0.3) return trySmear(s, r, target) || tryBulwark(s, r, ctx);
        return push(target) || trySmear(s, r, target) || tryBulwark(s, r, ctx);
      }
      return push(target) || tryBulwark(s, r, ctx);
    }
    case 'dyna':
      if (roll < (hostile ? 0.7 : 0.5)) return push(me) || tryPricewar(s, r, me);
      if (roll < 0.8) return tryPricewar(s, r, me) || tryBulwark(s, r, ctx);
      return push(q) || tryBulwark(s, r, ctx);
  }
}

function planStep(s: GameState, r: FactionId, ctx: RivalCtx): void {
  const st = s.corps[r];
  const diff = diffOf(s);
  if (st.plan) {
    if (--st.plan.daysLeft <= 0) {
      const plan = st.plan;
      st.plan = null;
      executePlan(s, r, plan, ctx);
    }
    return;
  }
  if (s.day < diff.grace) return;
  if (st.planCooldown > 0) {
    st.planCooldown--;
    return;
  }
  const ok = choosePlan(s, r, ctx);
  const every = PERSONA[personaOf(s, r)].planEvery / rivalActivity(s) - Math.min(15, ctx.topN * 2) - Math.min(12, ctx.late * 4);
  st.planCooldown = ok ? Math.round(every) + randInt(s, 0, 15) : 10;
}

function executePlan(s: GameState, r: FactionId, plan: RivalPlan, ctx: RivalCtx): void {
  const st = s.corps[r];
  const victim = plan.victim;
  if (!victim || !s.corps[victim].alive) return;
  const human = isHuman(s, victim);
  if (human && st.truce[victim] > 0) return;
  const sec = sectorById(s, plan.sectorId);
  const names = { faction: ref.faction(r), sector: ref.sector(sec) };
  switch (plan.kind) {
    case 'offensive': {
      if (!canTarget(s, r, sec, false) || sec.influence[victim] < 5) return;
      let power = (10 + rand(s) * 8 + s.day / 70 + ctx.late * 4) * rivalStrength(s, victim);
      if (human) {
        power *= resistance(s, sec, r, ctx);
        if (has(s.corps[victim], 'bastion')) power *= 0.5;
      } else if (sec.hq === victim) power *= 0.5;
      const before = sec.influence[victim];
      addInfluence(s, sec, victim, -power * 0.6);
      addInfluence(s, sec, r, power);
      if (human) {
        const lost = Math.max(0, Math.round(before - sec.influence[victim]));
        const held = sec.shield > 0;
        log(s, victim, held ? 'game.log.offensive.held' : 'game.log.offensive.hit', { ...names, n: lost }, held ? 'info' : 'bad');
        bus.emit({ type: 'rival', sectorId: sec.id, rival: r, corp: victim });
      }
      break;
    }
    case 'smear': {
      if (!human) return;
      const add = Math.round((8 + randInt(s, 0, 6)) * rivalStrength(s, victim));
      const vc = s.corps[victim];
      vc.heat = clamp(vc.heat + add, 0, 100);
      log(s, victim, 'game.log.smear', { faction: names.faction, n: add }, 'bad');
      bus.emit({ type: 'alarm', corp: victim });
      break;
    }
    case 'pricewar': {
      if (!human || controller(sec) !== victim) return;
      const shielded = sec.shield > 0;
      sec.unrest = clamp(sec.unrest + (shielded ? 12 : 32) * corpMods(s, victim).unrestGainMult, 0, 100);
      addInfluence(s, sec, r, (shielded ? 2 : 6) * rivalStrength(s, victim));
      log(s, victim, shielded ? 'game.log.pricewar.held' : 'game.log.pricewar.hit', names, shielded ? 'info' : 'bad');
      bus.emit({ type: 'rival', sectorId: sec.id, rival: r, corp: victim });
      break;
    }
  }
}

// ------------------------------------------------------- Ausscheiden und Ende

/** Nimmt einen Konzern aus dem Spiel. */
function eliminate(s: GameState, v: FactionId, kind: 'bankrupt' | 'takeover', by: FactionId | null): void {
  const c = s.corps[v];
  c.alive = false;
  c.fate = { kind, day: s.day, by };
  c.plan = null;
  c.pendingEvent = null;
  c.truce = zeroes();
  c.grudge = zeroes();
  if (c.ping) c.ping = null;
  for (const a of c.agents) {
    if (a.status === 'op') a.status = 'idle';
    a.op = null;
  }
  for (const f of FACTION_IDS) {
    s.corps[f].truce[v] = 0;
    s.corps[f].grudge[v] = 0;
  }
  // Koop: Die Verbündeten erfahren, dass und zu welchem Preis sie den Gefallenen zurückholen können.
  if (inAlliance(s, v)) {
    for (const h of humansOf(s)) log(s, h, 'coop.log.fallen', { faction: ref.faction(v), n: reviveCost(s, v) }, 'bad');
  }
}

/** Koop: Wer schluckt das Hauptquartier von v? Die Gegenseite zusammen muss ABSORB_SHARE halten; es gewinnt ihr stärkstes Mitglied dort. */
function coopEater(s: GameState, v: FactionId, hq: Sector): FactionId | undefined {
  let sum = 0;
  let best: FactionId | undefined;
  for (const q of FACTION_IDS) {
    if (sameSide(s, v, q) || !s.corps[q].alive) continue;
    sum += hq.influence[q];
    if (best === undefined || hq.influence[q] > hq.influence[best]) best = q;
  }
  return sum >= ABSORB_SHARE ? best : undefined;
}

function checkAbsorb(s: GameState): void {
  for (const v of FACTION_IDS) {
    if (!s.corps[v].alive) continue;
    const hq = hqOf(s, v);
    // Kampagnenkapitel: Wen die Menschen laut Ziel schlucken sollen, den schluckt kein KI-Konzern außerhalb des Bündnisses (scenario.ts).
    const reserved = s.scenario !== undefined && scenarioReserves(s, v);
    const eater = s.coop
      ? coopEater(s, v, hq)
      : FACTION_IDS.find((q) => q !== v && s.corps[q].alive && hq.influence[q] >= ABSORB_SHARE && (!reserved || isHuman(s, q)));
    if (!eater || (reserved && !isHuman(s, eater))) continue;
    const wasHuman = isHuman(s, v);
    eliminate(s, v, 'takeover', eater);
    // Fällt der letzte Mensch, ist die Partie vorbei: Der Stand bleibt für die Schlusswertung stehen.
    if (wasHuman && humansOf(s).length === 0) continue;
    const eaterHuman = isHuman(s, eater);
    if (wasHuman) log(s, v, 'game.log.takenOver', { faction: ref.faction(eater) }, 'bad');
    if (eaterHuman) {
      const bounty = 2000;
      s.corps[eater].stats.rivalsAbsorbed++;
      s.corps[eater].credits += bounty;
      log(s, eater, 'game.log.absorbed', { faction: ref.faction(v), n: bounty, ...selfRefs(s, eater) }, 'major');
    }
    for (const h of humansOf(s)) {
      if (h !== eater) log(s, h, 'game.log.swallowed', { eater: ref.faction(eater), faction: ref.faction(v) }, 'bad');
    }
    for (const sec of s.sectors) {
      const share = sec.influence[v];
      if (share <= 0) continue;
      sec.influence[v] = 0;
      addInfluence(s, sec, eater, share * (eaterHuman ? 0.5 : 0.35));
    }
  }
}

/** Reihenfolge am Ende: Sieger, dann Lebende nach Sektoren und Einfluss, dann Ausgeschiedene (zuletzt Gefallene zuerst). */
function placements(s: GameState, winner: FactionId | null, byGuilt = false): FactionId[] {
  const key = (f: FactionId): number[] => {
    const c = s.corps[f];
    if (f === winner) return [3, 0, 0, 0];
    // Konvergenz: Wer gedämpft hat, steht vorn, wer gefüttert hat, hinten (gezählt in ganzen Punkten).
    // Ein Lauscher landet noch hinter den Ausgeschiedenen: Er hat die Welt beendet, nicht gewonnen.
    const guilt = byGuilt ? Math.round(c.fed ?? 0) : 0;
    if (c.alive) return [byGuilt && guilt >= LISTENER_FED ? 0 : 2, -guilt, controlledCount(s, f), totalInfluence(s, f)];
    return [1, c.fate?.day ?? 0, 0, 0];
  };
  return [...FACTION_IDS].sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    for (let i = 0; i < 4; i++) if (ka[i] !== kb[i]) return kb[i] - ka[i];
    return FACTION_IDS.indexOf(a) - FACTION_IDS.indexOf(b);
  });
}

function finish(s: GameState, reason: EndReason, winner: FactionId | null, alliance: 'won' | 'lost' = 'lost'): void {
  s.result = { reason, winner, day: s.day, placements: placements(s, winner, reason === 'convergence') };
  if (s.coop) s.result.alliance = alliance;
  if (s.scenario) s.result.scenario = alliance;
  for (const f of FACTION_IDS) s.corps[f].pendingEvent = null;
}

/**
 * Prüft, ob die Partie zu Ende ist. early: nur Konvergenz und Dominion (vor den Übernahmen des Tages,
 * damit ein Sieg am selben Tag zählt).
 */
function checkOutcome(s: GameState, early = false): void {
  if (s.result) return;
  if (s.resonance >= 100) return finish(s, 'convergence', null);
  if (s.scenario) return scenarioOutcome(s, early);
  if (s.coop) return coopOutcome(s, early);
  let winner: FactionId | null = null;
  let most = 0;
  for (const f of FACTION_IDS) {
    if (!s.corps[f].alive) continue;
    const n = controlledCount(s, f);
    // Bei Gleichstand entscheidet der größere Gesamteinfluss, nicht die Reihenfolge der Konzerne.
    if (n >= winTargetOf(s, f) && (n > most || (n === most && winner !== null && totalInfluence(s, f) > totalInfluence(s, winner)))) {
      winner = f;
      most = n;
    }
  }
  if (winner) return finish(s, 'dominion', winner);
  if (early) return;
  const deadline = worldMods(s).deadlineDay;
  if (deadline !== null && s.day >= deadline) return finish(s, 'deadline', null);
  for (const h of humansOf(s)) {
    if (s.corps[h].debtDays < DEBT_LIMIT) continue;
    eliminate(s, h, 'bankrupt', null);
    const rest = humansOf(s);
    if (!rest.length) break;
    // Die Partie geht weiter: Der Konzern wird aufgelöst, sein Einfluss verfällt.
    for (const sec of s.sectors) sec.influence[h] = 0;
    for (const o of rest) log(s, o, 'game.log.liquidated', { faction: ref.faction(h) }, 'info');
  }
  // Kein Mensch mehr im Spiel: Die Partie endet, vorn liegt der stärkste verbliebene Konzern.
  if (!humansOf(s).length) return finish(s, 'eliminated', placements(s, null).find((f) => s.corps[f].alive) ?? null);
  const alive = FACTION_IDS.filter((f) => s.corps[f].alive);
  if (alive.length === 1) finish(s, 'laststanding', alive[0]);
}

/**
 * Kampagnenkapitel: Über Sieg und Niederlage entscheiden die Ziele des Kapitels (scenarioVerdict), nicht
 * das Sektorziel. Zahlungsunfähigkeit und der Fall des letzten Menschen gelten wie in freien Partien.
 */
function scenarioOutcome(s: GameState, early: boolean): void {
  const v = scenarioVerdict(s);
  if (v) return finishScenario(s, v.reason, v.won, v.cause);
  if (early) return;
  for (const h of humansOf(s)) {
    if (s.corps[h].debtDays < DEBT_LIMIT) continue;
    eliminate(s, h, 'bankrupt', null);
    if (!humansOf(s).length) break;
    for (const sec of s.sectors) sec.influence[h] = 0;
    for (const o of humansOf(s)) log(s, o, 'game.log.liquidated', { faction: ref.faction(h) }, 'info');
  }
  if (!humansOf(s).length) finishScenario(s, 'eliminated', false, 'eliminated');
}

/** Beendet ein Kapitel: winner ist der beste lebende Konzern der Seite, die es für sich entschieden hat. */
function finishScenario(s: GameState, reason: EndReason, won: boolean, cause: string): void {
  recordVerdict(s, cause);
  const winner = placements(s, null).find((f) => s.corps[f].alive && s.humans.includes(f) === won) ?? null;
  finish(s, reason, winner, won ? 'won' : 'lost');
}

/** Koop: Das Ende mit dem besten lebenden Konzern der Siegerseite als winner. */
function finishSide(s: GameState, reason: EndReason, allianceWon: boolean): void {
  const winner = placements(s, null).find((f) => s.corps[f].alive && inAlliance(s, f) === allianceWon) ?? null;
  finish(s, reason, winner, allianceWon ? 'won' : 'lost');
}

/**
 * Koop: Sieg und Niederlage gehören der Seite. Es gewinnt, wer zuerst sein gemeinsames Sektorziel hält
 * (winTargetOf) oder wessen Gegner alle gefallen sind; das Bündnis verliert außerdem, sobald kein Mensch
 * mehr einen Konzern führt. Fällt nur ein Verbündeter, geht die Partie weiter (er kann zurückgeholt werden).
 */
function coopOutcome(s: GameState, early: boolean): void {
  const allies = s.humans;
  const cartel = cartelOf(s);
  const ours = allies.some((f) => s.corps[f].alive) ? sideSectors(s, allies[0]) : 0;
  const theirs = cartel.some((f) => s.corps[f].alive) ? sideSectors(s, cartel[0]) : 0;
  const weWin = ours >= winTargetOf(s, allies[0]);
  const theyWin = cartel.length > 0 && theirs >= winTargetOf(s, cartel[0]);
  // Beide am selben Tag: Es zählt, wer mehr hält; bei Gleichstand das Bündnis.
  if (weWin && (!theyWin || ours >= theirs)) return finishSide(s, 'dominion', true);
  if (theyWin) return finishSide(s, 'dominion', false);
  if (early) return;
  const deadline = worldMods(s).deadlineDay;
  if (deadline !== null && s.day >= deadline) return finish(s, 'deadline', null);
  for (const h of humansOf(s)) {
    if (s.corps[h].debtDays < DEBT_LIMIT) continue;
    eliminate(s, h, 'bankrupt', null);
    for (const sec of s.sectors) sec.influence[h] = 0;
    for (const o of humansOf(s)) log(s, o, 'game.log.liquidated', { faction: ref.faction(h) }, 'info');
  }
  if (!humansOf(s).length) return finishSide(s, 'eliminated', false);
  if (!cartel.some((f) => s.corps[f].alive)) finishSide(s, 'laststanding', true);
}

/**
 * Wie die Partie für einen Konzern ausging, in den Begriffen der Solopartie. null, solange er im Spiel ist.
 * Gewinnt ein anderer das Dominion, zählt das für die Übrigen wie eine Übernahme.
 */
export function outcomeOf(s: GameState, f: FactionId = protagonist(s)): Outcome | null {
  const c = s.corps[f];
  if (!c) return null;
  // Koop: Das Bündnis gewinnt und verliert gemeinsam – ein Sieg zählt auch für den, der unterwegs gefallen ist.
  if (s.coop && s.result && s.result.reason !== 'convergence' && inAlliance(s, f)) {
    if (s.result.alliance === 'won') return 'dominion';
    return c.fate?.kind ?? (s.result.reason === 'deadline' ? 'deadline' : 'takeover');
  }
  if (c.fate) return c.fate.kind;
  const r = s.result;
  if (!r) return null;
  if (r.reason === 'convergence') return 'convergence';
  if (r.winner === f) return 'dominion';
  if (r.reason === 'deadline') return 'deadline';
  return 'takeover';
}

/**
 * Übergibt einen Konzern an die KI oder zurück an einen Menschen. An die KI: Seine Agenten
 * brechen ab und bleiben stehen, ein offenes Ereignis verfällt. Zurück geht es nur für Konzerne,
 * die bei Spielbeginn von einem Menschen geführt wurden.
 */
export function setControl(s: GameState, f: FactionId, control: Control): boolean {
  const c = s.corps[f];
  if (!c || s.result || c.control === control) return false;
  // Ein ausgeschiedener Konzern wechselt die Führung nur im Koop: Dort kann er zurückgeholt werden, und dann
  // muss feststehen, wer ihn führt – sonst stünde der Konzern eines getrennten Spielers nach der Rettung still.
  if (!c.alive && !inAlliance(s, f)) return false;
  if (control !== 'ai' && control !== 'human') return false;
  if (control === 'human' && !s.humans.includes(f)) return false;
  c.control = control;
  c.plan = null;
  c.planCooldown = 10;
  c.truce = zeroes();
  c.grudge = zeroes();
  if (control === 'ai') {
    c.pendingEvent = null;
    c.debtDays = 0;
    for (const a of c.agents) {
      if (a.status === 'op') a.status = 'idle';
      a.op = null;
    }
    for (const o of FACTION_IDS) {
      s.corps[o].truce[f] = 0;
      s.corps[o].grudge[f] = 0;
    }
  }
  for (const h of humansOf(s)) {
    if (h !== f) log(s, h, control === 'ai' ? 'game.log.control.ai' : 'game.log.control.human', { faction: ref.faction(f) }, 'info');
  }
  checkOutcome(s);
  return true;
}

// ------------------------------------------------------------------- Tagesschritt

/** Kasse, Schulden und unbezahlte Leute eines von einem Menschen geführten Konzerns. */
function economyStep(s: GameState, f: FactionId): void {
  const c = s.corps[f];
  c.credits += incomePerDay(s, f).net;
  if (has(c, 'deeplisten')) c.data += 2;
  c.debtDays = c.credits < 0 ? c.debtDays + 1 : 0;
  if (c.debtDays === 1) log(s, f, 'game.log.debt', { n: DEBT_LIMIT, ...selfRefs(s, f) }, 'bad');
  // Wer nicht zahlt, verliert Leute. Das senkt immerhin die Kosten.
  if ((c.debtDays === 8 || c.debtDays === 15) && c.agents.length > 1) {
    let gone = c.agents[0];
    for (const a of c.agents) if (a.level > gone.level) gone = a;
    c.agents = c.agents.filter((x) => x !== gone);
    c.stats.agentsLost++;
    log(s, f, 'game.log.lost.unpaid', { agent: gone.name }, 'bad');
  }
}

function agentStep(s: GameState, f: FactionId): void {
  const c = s.corps[f];
  const m = corpMods(s, f);
  for (const a of [...c.agents]) {
    if (a.status === 'op' && a.op) {
      if (--a.op.daysLeft <= 0) attribute(s, f, () => resolveOp(s, f, a));
    } else if (a.status === 'recovering') {
      if (--a.recover <= 0) a.status = 'idle';
    } else {
      a.strain = Math.max(0, a.strain - (has(c, 'blackclinic') ? 4 : 2) * m.strainRecoveryMult * agentMods(a.trait).strainRecoveryMult);
    }
  }
}

function oversightStep(s: GameState, f: FactionId): void {
  const c = s.corps[f];
  const m = corpMods(s, f);
  c.heat = Math.max(0, c.heat - (has(c, 'lobby') ? 0.5 : 0.25) * m.heatDecayMult);
  if (c.heat >= 70 && rand(s) < 0.08) {
    // Die Kammer bemisst Strafen an der Größe des Konzerns.
    const fine = Math.round((200 + randInt(s, 0, 300)) * (1 + controlledCount(s, f) * 0.15) * (has(c, 'lobby') ? 0.5 : 1) * m.fineMult);
    c.stats.raids++;
    c.credits -= fine;
    c.heat = Math.max(0, c.heat - 15);
    for (const a of c.agents) a.strain = Math.min(99, a.strain + 6);
    log(s, f, 'game.log.raid', { n: fine }, 'bad');
    bus.emit({ type: 'alarm', corp: f });
  }
}

/**
 * Der Unterton nährt sich aus verstummten Sektoren. Doktrinen und Dämpferfelder der Menschen
 * wirken mit ihrem Anteil am Tisch (siehe feedResonance).
 */
function resonanceStep(s: GameState, stillTotal: number, humans: FactionId[]): void {
  const w = worldMods(s);
  const share = 1 / Math.max(1, s.humans.length);
  let gain = 1;
  let drift = w.resonanceDriftAdd;
  let damp = 0;
  if (humans.length) {
    gain = 0;
    for (const h of humans) {
      const d = doctrineMods(s, h);
      gain += d.resonanceGainMult;
      drift += d.resonanceDriftAdd * share;
      if (has(s.corps[h], 'dampers')) {
        damp += 0.08 * share;
        s.corps[h].fed -= 0.08 * share;
      }
    }
    gain /= humans.length;
  }
  // Der tägliche Sog der Stille geht auf das Konto derer, die sie gebracht haben.
  const pull = 0.0006 * w.resonanceGainMult * gain;
  for (const sec of s.sectors) {
    if (sec.stillness <= 0) continue;
    for (const f of FACTION_IDS) if (sec.stillBy[f] > 0) s.corps[f].fed += sec.stillBy[f] * pull;
  }
  s.resonance = clamp(s.resonance + (stillTotal / 100) * 0.06 * w.resonanceGainMult * gain + drift - damp, 0, 100);
}

/** Wartet die Partie auf eine Entscheidung? Nur im Modus solo hält ein offenes Ereignis die Zeit an. */
export function isBlocked(s: GameState): boolean {
  return s.mode === 'solo' && FACTION_IDS.some((f) => isHuman(s, f) && s.corps[f].pendingEvent !== null);
}

export function tickDay(s: GameState): void {
  if (s.result || isBlocked(s)) return;
  upgrade(s);
  s.day++;

  // Im Modus multi wartet niemand: Verstrichene Fristen entscheidet der Vorstand selbst.
  if (s.mode === 'multi') {
    for (const f of FACTION_IDS) {
      const p = s.corps[f].pendingEvent;
      if (p && (!isHuman(s, f) || (p.deadline !== null && s.day > p.deadline))) autoResolve(s, f);
      if (s.result) return;
    }
  }

  let humans = humansOf(s);
  for (const h of humans) economyStep(s, h);
  if (s.day === cartelDay(s) && aisOf(s).length) {
    const top = rivalCtx(s).top;
    if (top) for (const h of humans) log(s, h, 'game.log.cartel', { corp: ref.faction(top) }, 'bad');
    bus.emit({ type: 'alarm', corp: null });
  }
  if (s.coop) {
    for (const f of s.humans) {
      const p = s.corps[f].ping;
      if (p && s.day - p.day >= COOP_PING_DAYS) s.corps[f].ping = null;
    }
  }
  if (coopDropsToday(s) && !s.scenario) {
    const k = cartelOf(s)[0];
    if (k) log(s, null, 'coop.log.endgame', { n: winTargetOf(s, k), goal: winTargetOf(s, s.humans[0]), days: COOP_RULES.endgameStep }, 'major');
    bus.emit({ type: 'alarm', corp: null });
  } else if (!s.coop && s.mode === 'multi' && s.day >= ENDGAME_DAY && (s.day - ENDGAME_DAY) % ENDGAME_STEP_DAYS === 0) {
    const lead = placements(s, null).find((f) => s.corps[f].alive);
    if (lead) log(s, null, 'game.log.endgame', { n: winTargetOf(s, lead), days: ENDGAME_STEP_DAYS }, 'major');
    bus.emit({ type: 'alarm', corp: null });
  }
  const deadline = worldMods(s).deadlineDay;
  if (deadline !== null) {
    const left = deadline - s.day;
    if (left === 60 || left === 30 || left === 10) for (const h of humans) log(s, h, 'legacy.ending.deadline.warn', { n: left }, 'bad');
  }

  for (const h of humans) agentStep(s, h);

  let stillTotal = 0;
  for (const sec of s.sectors) {
    sec.unrest = Math.max(0, sec.unrest - (sec.trait === 'slum' ? 0.25 : 0.5));
    if (sec.stillness >= 50) sec.unrest = 0;
    if (sec.shield > 0 && --sec.shield === 0) sec.shieldBy = null;
    if (sec.bulwark > 0 && --sec.bulwark === 0) sec.bulwarkBy = null;
    stillTotal += sec.stillness;
    // Wer einen Sektor hält, gräbt sich dort ein.
    const owner = s.coop ? holderOf(s, sec) : controller(sec);
    if (owner) addInfluence(s, sec, owner, 0.2);
  }

  // Aufsicht.
  for (const h of humans) oversightStep(s, h);

  resonanceStep(s, stillTotal, humans);

  for (const r of FACTION_IDS) rivalTurn(s, r);
  checkOutcome(s, true);
  if (s.result) return;
  checkAbsorb(s);

  // Kampagnenkapitel: Einschnitte, Ereignisse und Ziele des Tages.
  if (s.scenario) scenarioDay(s, EVENT_DEADLINE_DAYS);

  humans = humansOf(s);
  if (s.day % 10 === 0) {
    for (const h of humans) {
      const home = hqOf(s, h);
      // Koop: Es zählt, was die Gegenseite zusammen im Hauptquartier hält; genannt wird ihr stärkstes Mitglied.
      const foe = s.coop ? topFoe(s, home, h) : null;
      const threat = s.coop ? (foe && foeShare(s, home, h) >= 35 ? foe : undefined) : FACTION_IDS.find((r) => r !== h && home.influence[r] >= 35);
      if (threat) {
        log(s, h, 'game.log.hqThreat', { faction: ref.faction(threat), n: Math.round(s.coop ? foeShare(s, home, h) : home.influence[threat]), limit: ABSORB_SHARE }, 'bad');
        bus.emit({ type: 'alarm', corp: h });
      }
    }
  }

  for (const h of humans) {
    if (s.day % 20 === 0) refreshRecruits(s, h);
    else priceRecruits(s, h);
  }

  checkOutcome(s);
  if (!s.result) for (const h of humansOf(s)) maybeStory(s, h);
}
