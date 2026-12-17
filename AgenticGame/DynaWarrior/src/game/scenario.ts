/**
 * Szenarien in der Simulation: Ziele, Fortschritt, Sieg und Niederlage eines Kampagnenkapitels liegen im
 * deterministischen Spielstand (GameState.scenario). Dieses Modul wertet sie aus; was ein Kapitel verlangt,
 * steht als Stammdaten in campaign.ts.
 *
 * sim.ts ruft hier an wenigen Stellen an, jeweils nur, wenn state.scenario gesetzt ist:
 * - initScenario      nach dem gewöhnlichen Aufbau einer Partie (createGame)
 * - scenarioDay       einmal je Tag: Ereignisse zustellen, Einschnitte auslösen, Ziele fortschreiben
 * - scenarioVerdict   entscheidet, ob das Kapitel gewonnen oder verloren ist
 * - scenarioTarget, scenarioAi, scenarioCartelDay, scenarioAllows, scenarioReserves: Stellschrauben des Kapitels
 *
 * Freie Partien haben kein Feld scenario und laufen exakt wie zuvor.
 */
import { chapterById } from './campaign';
import { cartelOf, sideSectors, sideShare } from './coop';
import { bus, controlledCount, hqOf, worldMods } from './core';
import { FACTION_IDS } from './data';
import { mapOf } from './maps';
import { winTarget } from './modifiers';
import { STORY, STORY_BY_ID } from './story';
import { corpRef, ctxOf, heldByUs, seatVeteran, sectorRef, type ChapterDef, type GoalDef, type ScenarioCtx } from './scenarioKit';
import type { EndReason, FactionId, GameState, GoalState, OpId, ScenarioSetup } from './types';

const NEUTRAL = { activity: 1, strength: 1, coop: 1 };

/**
 * Die Zahlen des Koop in der Kampagne. Sie stehen hier und nicht in coop.ts, damit die Kapitel bleiben, wie sie
 * abgestimmt wurden, wenn am freien Koop gedreht wird: Stärke des Kartells je Zahl der Menschen (Faktor auf
 * Handlungsfreude und Wucht; die Kapitel legen coopAi obendrauf), früherer Kartelltag, Aufschlag auf das
 * Sektorziel des Kartells und die Gegenwehr –
 * je Sektor Vorsprung des Bündnisses über lead zieht das Kartell öfter, im Rückstand seltener.
 */
export const SCENARIO_COOP = {
  ai: { 2: { activity: 1.3, strength: 1.2 }, 3: { activity: 2.0, strength: 1.4 } } as Record<number, { activity: number; strength: number }>,
  cartelDayMult: 0.5,
  cartelTargetAdd: 1,
  band: 0.5,
  lead: 3,
  min: 0.35,
  max: 3.5,
};

/** Das Kapitel einer Partie; undefined in freien Partien (und bei unbekannter Kennung). */
export function chapterOf(s: Pick<GameState, 'scenario'>): ChapterDef | undefined {
  return s.scenario ? chapterById(s.scenario.id) : undefined;
}

/** Zielwert eines Ziels bei dieser Zahl von Menschen. */
export function goalTarget(def: GoalDef, humans: number): number {
  if (def.kind === 'silent') return def.n ?? def.sectors?.length ?? 1;
  if (def.kind === 'noLoss' || def.kind === 'noRaid' || def.kind === 'noAttune') return 0;
  if (def.kind === 'decision' || def.kind === 'absorb') return 1;
  if (def.coop && humans >= 2) return def.coop[Math.min(humans, 3) - 2];
  return (def.n ?? 0) + (def.per ?? 0) * Math.max(0, humans - 1);
}

/**
 * Macht aus einer frisch aufgebauten Partie ein Kapitel: Szenario-Zustand anlegen, Veteranen einsetzen,
 * Startlage herrichten. Passt der Aufbau nicht zum Kapitel (Karte, Konzerne), bleibt es eine freie Partie.
 */
export function initScenario(s: GameState, setup: ScenarioSetup): void {
  const ch = chapterById(setup?.id);
  if (!ch || s.map !== ch.map || !s.humans.length || s.humans.includes(ch.foe)) return;
  if (s.humans.some((h) => !ch.corps.includes(h))) return;
  const debt = typeof setup.debt === 'number' && Number.isFinite(setup.debt) ? Math.max(0, Math.min(99, setup.debt)) : 0;
  s.scenario = {
    id: ch.id,
    goals: ch.goals.map((g) => ({ id: g.id, done: false, failed: false, n: 0 })),
    flags: { foe: FACTION_IDS.indexOf(ch.foe) },
    beats: {},
    queue: [],
    pact: setup.pact === true,
    debt,
    cause: null,
  };
  const x = ctxOf(s, ch);
  for (const h of s.humans) {
    const v = setup.veterans?.[h];
    if (v) seatVeteran(s, h, v);
  }
  ch.setup?.(s, x);
  // Was die Welt bei Kapitelbeginn schon übertönt, wird nicht noch einmal als Ereignis gemeldet.
  for (const e of STORY) {
    if (e.threshold === undefined || s.resonance < e.threshold) continue;
    for (const h of s.humans) if (!s.corps[h].seenEvents.includes(e.id)) s.corps[h].seenEvents.push(e.id);
  }
  evalGoals(s, ch, x, false);
}

// ------------------------------------------------------------------------- Ziele

const livingHumans = (s: GameState): FactionId[] => s.humans.filter((h) => s.corps[h].alive);

function evalGoal(s: GameState, x: ScenarioCtx, def: GoalDef, g: GoalState, daily: boolean): void {
  const target = goalTarget(def, x.humans);
  const humans = livingHumans(s);
  const lead = s.humans[0];
  switch (def.kind) {
    case 'sectors':
      g.n = humans.length ? sideSectors(s, lead) : 0;
      g.done = g.n >= target;
      break;
    case 'hold': {
      const sec = sectorRef(s, x, def.sector);
      if (daily && sec && heldByUs(s, sec) && g.n < target) g.n++;
      if (g.n >= target) g.done = true;
      break;
    }
    case 'absorb': {
      const f = corpRef(x, def.corp);
      const c = s.corps[f];
      g.n = c.alive ? Math.round(sideShare(s, hqOf(s, f), lead)) : 100;
      if (!c.alive && !g.done) {
        if (c.fate?.kind === 'takeover' && c.fate.by !== null && s.humans.includes(c.fate.by)) g.done = true;
        else g.failed = true;
      }
      break;
    }
    case 'survive':
      g.n = s.day;
      g.done = s.day >= target;
      break;
    case 'credits':
      g.n = humans.reduce((sum, h) => sum + Math.max(0, Math.floor(s.corps[h].credits)), 0);
      g.done = g.n >= target;
      break;
    case 'data':
      g.n = humans.reduce((sum, h) => sum + Math.max(0, Math.floor(s.corps[h].data)), 0);
      g.done = g.n >= target;
      break;
    case 'resMax':
      g.n = Math.round(s.resonance);
      if (def.side) g.done = s.resonance < target;
      else {
        if (s.resonance >= target) g.failed = true;
        g.done = !g.failed;
      }
      break;
    case 'band': {
      const sec = sectorRef(s, x, def.sector);
      const inBand = s.resonance >= (def.lo ?? 0) && s.resonance <= (def.hi ?? 100);
      if (daily && inBand && (!sec || heldByUs(s, sec)) && g.n < target) g.n++;
      if (g.n >= target) g.done = true;
      break;
    }
    case 'silent': {
      let n = 0;
      for (const id of def.sectors ?? []) if ((sectorRef(s, x, id)?.stillness ?? 0) >= 100) n++;
      g.n = n;
      g.done = n >= target;
      break;
    }
    case 'quiet': {
      let n = 0;
      for (const sec of s.sectors) if (sec.stillness >= 50) n++;
      g.n = n;
      g.done = n <= target;
      break;
    }
    case 'heatMax':
      g.n = Math.round(humans.reduce((max, h) => Math.max(max, s.corps[h].heat), 0));
      g.done = g.n < target;
      break;
    case 'noLoss':
      g.n = s.humans.reduce((sum, h) => sum + s.corps[h].stats.agentsLost, 0);
      if (g.n > 0) g.failed = true;
      g.done = !g.failed;
      break;
    case 'noRaid':
      g.n = s.humans.reduce((sum, h) => sum + s.corps[h].stats.raids, 0);
      if (g.n > 0) g.failed = true;
      g.done = !g.failed;
      break;
    case 'noAttune':
      g.n = s.humans.reduce((sum, h) => sum + (s.corps[h].stats.opsStarted.attune ?? 0), 0);
      if (g.n > 0) g.failed = true;
      g.done = !g.failed;
      break;
    case 'before':
      g.n = s.day;
      if (s.day > target) g.failed = true;
      g.done = !g.failed;
      break;
    case 'foeMax': {
      const f = corpRef(x, def.corp);
      g.n = s.corps[f].alive ? controlledCount(s, f) : 0;
      g.done = g.n <= target;
      break;
    }
    case 'decision': {
      const id = def.event ?? '';
      g.n = s.scenario?.flags[`ev.${id}`] ?? 0;
      const open = s.humans.some((h) => s.corps[h].pendingEvent?.id === id) || (s.scenario?.queue.some((q) => q.event === id) ?? false);
      g.done = g.n >= 1 && !open;
      break;
    }
  }
}

function evalGoals(s: GameState, ch: ChapterDef, x: ScenarioCtx, daily: boolean): void {
  const sc = s.scenario!;
  ch.goals.forEach((def, i) => {
    const g = sc.goals[i];
    if (g) evalGoal(s, x, def, g, daily);
  });
}

// --------------------------------------------------------------------- Tagesschritt

/** Stellt wartende Ereignisse zu: jedem, der gerade keines offen hat. */
function deliver(s: GameState, deadlineDays: number): void {
  const sc = s.scenario!;
  if (!sc.queue.length) return;
  const rest: typeof sc.queue = [];
  for (const q of sc.queue) {
    const c = s.corps[q.corp];
    if (!c.alive || c.control !== 'human' || !STORY_BY_ID[q.event]) continue;
    if (c.pendingEvent) {
      rest.push(q);
      continue;
    }
    c.pendingEvent = { id: q.event, sectorId: null, deadline: s.mode === 'multi' ? s.day + deadlineDays : null };
    bus.emit({ type: 'story', corp: q.corp, weird: !!STORY_BY_ID[q.event].weird });
  }
  sc.queue = rest;
}

/**
 * Der Tagesschritt des Kapitels, nach den Zügen der KI und den Übernahmen des Tages:
 * Einschnitte auslösen, Ereignisse zustellen, Ziele fortschreiben.
 */
export function scenarioDay(s: GameState, deadlineDays: number): void {
  const sc = s.scenario;
  const ch = chapterOf(s);
  if (!sc || !ch || s.result) return;
  const x = ctxOf(s, ch);
  for (const b of ch.beats) {
    const last = sc.beats[b.id];
    let due = false;
    if (b.day !== undefined) due = last === undefined && s.day === b.day;
    else if (b.every !== undefined) {
      const from = b.from ?? b.every;
      due = s.day >= from && (s.day - from) % b.every === 0 && (b.until === undefined || s.day <= b.until) && (!b.when || b.when(s, x));
    } else if (b.when) due = last === undefined && b.when(s, x);
    if (!due) continue;
    sc.beats[b.id] = s.day;
    b.run(s, x);
  }
  deliver(s, deadlineDays);
  evalGoals(s, ch, x, true);
}

// ------------------------------------------------------------------------- Urteil

export interface Verdict {
  won: boolean;
  reason: EndReason;
  /** Schlüsselteil für den Text der Niederlage (campaign.lost.<cause>), bei einem Sieg leer. */
  cause: string;
}

/**
 * Ist das Kapitel entschieden? Gewonnen: alle Hauptziele zugleich erfüllt. Verloren: ein Hauptziel endgültig
 * verfehlt, die Frist verstrichen oder ein KI-Konzern (im Koop: das Kartell) hält sein Sektorziel.
 * Konvergenz, Zahlungsunfähigkeit und der Fall des letzten Menschen behandelt sim.ts wie in freien Partien.
 */
export function scenarioVerdict(s: GameState): Verdict | null {
  const sc = s.scenario;
  const ch = chapterOf(s);
  if (!sc || !ch) return null;
  const x = ctxOf(s, ch);
  evalGoals(s, ch, x, false);
  let all = true;
  for (let i = 0; i < ch.goals.length; i++) {
    const def = ch.goals[i];
    const g = sc.goals[i];
    if (def.side || !g) continue;
    if (g.failed) return { won: false, reason: 'deadline', cause: `goal.${def.kind}` };
    if (!g.done) all = false;
  }
  if (all) return { won: true, reason: 'dominion', cause: '' };
  if (s.day > ch.deadline) return { won: false, reason: 'deadline', cause: 'deadline' };
  if (ch.rules.rivalWin !== null) {
    if (s.coop) {
      const k = cartelOf(s).find((f) => s.corps[f].alive);
      if (k && sideSectors(s, k) >= scenarioTarget(s, k, 0, true)) return { won: false, reason: 'dominion', cause: 'rival' };
    } else {
      for (const f of FACTION_IDS) {
        if (s.humans.includes(f) || !s.corps[f].alive) continue;
        if (controlledCount(s, f) >= scenarioTarget(s, f, 0, true)) return { won: false, reason: 'dominion', cause: 'rival' };
      }
    }
  }
  return null;
}

/** Hält das Urteil im Szenario fest (Grund der Niederlage für die Oberfläche). */
export function recordVerdict(s: GameState, cause: string): void {
  if (s.scenario) s.scenario.cause = cause || null;
}

// --------------------------------------------------------------- Stellschrauben

/** Das gewöhnliche Sektorziel der Karte mit den Auflagen und Weltlagen der Partie (wie winTargetOf für die KI). */
const worldTarget = (s: GameState): number => winTarget(worldMods(s), mapOf(s.map).winSectors);

/**
 * Sektorziel eines Konzerns im Kapitel. Menschen: das Sektorziel des Kapitels, falls es eines hat – sonst
 * gibt es keines (Zahl aller Sektoren). KI: das gewöhnliche Ziel der Karte plus rules.rivalWin; im Koop
 * mit dem Aufschlag des Kartells. internal: für das Urteil (nie „kein Ziel“).
 */
export function scenarioTarget(s: GameState, f: FactionId, base: number, internal = false): number {
  const ch = chapterOf(s);
  if (!ch) return base;
  if (s.humans.includes(f)) {
    const def = ch.goals.find((g) => g.kind === 'sectors' && !g.side);
    return def ? goalTarget(def, Math.max(1, s.humans.length)) : s.sectors.length;
  }
  if (ch.rules.rivalWin === null) return s.sectors.length + (internal ? 1 : 0);
  const world = base > 0 ? base : worldTarget(s);
  // Im Koop braucht das Kartell mehr als ein einzelner Rivale (eigene Zahl, siehe SCENARIO_COOP).
  const side = s.coop ? world + SCENARIO_COOP.cartelTargetAdd : world;
  return Math.max(2, Math.min(s.sectors.length, side + ch.rules.rivalWin));
}

/**
 * Faktoren des Kapitels auf Handlungsfreude und Wucht der KI (auf das Grundniveau der Schwierigkeit).
 * coop ist der Anteil daran, der nur dem Kartell im Koop gilt; ein treuhänderisch geführter Konzern zieht ohne ihn.
 */
export function scenarioAi(s: GameState): { activity: number; strength: number; coop: number } {
  const ch = chapterOf(s);
  if (!ch) return NEUTRAL;
  const base = (s.coop ? SCENARIO_COOP.ai[s.humans.length] : undefined) ?? NEUTRAL;
  const extra = (s.coop ? ch.rules.coopAi?.[s.humans.length] : undefined) ?? NEUTRAL;
  const ease = ch.rules.ease?.[s.difficulty] ?? 1;
  const coop = base.activity * extra.activity;
  return { activity: ch.rules.ai.activity * coop * ease, strength: ch.rules.ai.strength * base.strength * extra.strength * ease, coop };
}

/** Koop im Kapitel: Gegenwehr des Kartells nach Lage (Faktor auf seine Züge pro Tag), siehe SCENARIO_COOP. */
export function scenarioResolve(s: GameState): number {
  const cartel = cartelOf(s);
  if (!s.coop || !cartel.length) return 1;
  const lead = sideSectors(s, s.humans[0]) - sideSectors(s, cartel[0]) - SCENARIO_COOP.lead;
  return Math.max(SCENARIO_COOP.min, Math.min(SCENARIO_COOP.max, 1 + SCENARIO_COOP.band * lead));
}

/** Kartelltag des Kapitels; ohne eigene Angabe der der Schwierigkeit (day), im Koop früher. */
export function scenarioCartelDay(s: GameState, day: number): number {
  return chapterOf(s)?.rules.cartelDay ?? Math.round(day * (s.coop ? SCENARIO_COOP.cartelDayMult : 1));
}

/** Gibt das Kapitel eine Operation frei, die es sonst nur im Mehrspieler gibt? */
export function scenarioAllows(s: GameState, op: OpId): boolean {
  return op === 'dampen' && chapterOf(s)?.rules.dampen === true;
}

/**
 * Kapitelregel für Ziele vom Typ „Konzern schlucken“: Das Hauptquartier des Zielkonzerns kann nur ein Konzern der
 * Menschen übernehmen. Ein KI-Konzern außerhalb des Bündnisses darf dort Einfluss nehmen, so viel er will – er
 * schluckt das Ziel nicht, auch nicht über ABSORB_SHARE. Sonst wäre das Kapitel verloren, ohne dass der Spieler
 * etwas dagegen tun kann (solo; im Koop steht die übrige KI ohnehin auf der Seite des Ziels).
 */
export function scenarioReserves(s: GameState, victim: FactionId): boolean {
  const ch = chapterOf(s);
  if (!ch || s.humans.includes(victim)) return false;
  return ch.goals.some((g) => g.kind === 'absorb' && (g.corp === undefined || g.corp === 'foe' ? ch.foe : g.corp) === victim);
}

// ------------------------------------------------------------------- Für die Anzeige

export interface GoalView {
  def: GoalDef;
  state: GoalState;
  target: number;
  side: boolean;
}

/** Ziele eines Kapitels mit Stand und Zielwert, Hauptziele zuerst. Leer in freien Partien. */
export function goalViews(s: GameState): GoalView[] {
  const sc = s.scenario;
  const ch = chapterOf(s);
  if (!sc || !ch) return [];
  const humans = Math.max(1, s.humans.length);
  const out: GoalView[] = [];
  ch.goals.forEach((def, i) => {
    const state = sc.goals[i];
    if (state) out.push({ def, state, target: goalTarget(def, humans), side: def.side === true });
  });
  return out.sort((a, b) => Number(a.side) - Number(b.side));
}

/** Zahl der erfüllten Nebenziele (für die Wertung). */
export function sideGoalsDone(s: GameState): { done: number; total: number } {
  const views = goalViews(s).filter((v) => v.side);
  return { done: views.filter((v) => v.state.done && !v.state.failed).length, total: views.length };
}
