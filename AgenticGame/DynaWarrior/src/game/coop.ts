/**
 * Koop: Die von Menschen geführten Konzerne bilden ein Bündnis gegen das Kartell der KI-Konzerne.
 *
 * Dieses Modul enthält nur die kleinen, reinen Auskünfte (wer steht auf welcher Seite, wem gehört ein
 * Sektor, welches Ziel gilt) und die Stellschrauben des Modus. Es kennt weder core.ts noch sim.ts und
 * kann deshalb von überall benutzt werden – auch von einer Kampagne. Die Regeln selbst (Überweisung,
 * Signal, Rettung) stehen in coopRules.ts, Sieg und Niederlage in sim.ts (checkOutcome).
 *
 * Die Regeln in Kürze:
 * - Zwei Seiten: Bündnis (state.humans) und Kartell (alle anderen). Wer bei Spielbeginn dazugehörte,
 *   bleibt dabei – auch wenn die KI den Konzern eines ausgefallenen Spielers treuhänderisch führt.
 * - Niemand verdrängt die eigene Seite: Zuwachs geht nur zulasten der Gegenseite und endet dort,
 *   wo die eigene Seite den Rest des Sektors schon hält (core.addInfluence).
 * - Ein Sektor gehört einer Seite, sobald sie zusammen mindestens die Hälfte hält (sideHolds).
 * - Ein Hauptquartier fällt, wenn die Gegenseite dort zusammen ABSORB_SHARE erreicht.
 * - Die Seite gewinnt, die zuerst ihr Sektorziel hält (coopTarget) oder deren Gegner alle gefallen sind.
 */
import { FACTION_IDS } from './data';
import type { FactionId, GameState, Sector } from './types';

/** Bonus auf die Erfolgschance, wenn ein Verbündeter zugleich im selben Sektor operiert (Schulterschluss). */
export const COOP_JOINT_BONUS = 0.08;
/** So viele Tage bleibt ein Signal an die Verbündeten stehen. */
export const COOP_PING_DAYS = 8;
/** Preis, einen gefallenen Verbündeten zurückzuholen, und Aufschlag je früherer Rettung desselben Konzerns. */
export const COOP_REVIVE_COST = 2500;
export const COOP_REVIVE_STEP = 1500;
/** Womit ein Zurückgeholter neu beginnt. */
export const COOP_REVIVE_SHARE = 50;
export const COOP_REVIVE_CREDITS = 800;
export const COOP_REVIVE_SHIELD = 30;
/** Obergrenze einer einzelnen Überweisung (Schutz vor unsinnigen Zahlen vom Draht). */
export const COOP_TRANSFER_MAX = 1_000_000;

/**
 * Sektorziele und Marktbereinigung im Koop. Die Ziele stehen relativ zum gewöhnlichen Ziel (winTarget), je
 * Zahl der Menschen im Bündnis: Zu dritt hält das Bündnis von Beginn an mehr und braucht entsprechend mehr.
 * Die Ziele liegen so, dass beide Seiten sie aus eigener Kraft erreichen können – ein Bündnis, das seinen
 * Vorsprung gegen die Gegenwehr des Kartells ausbaut, gewinnt regulär, lange vor der Marktbereinigung.
 * (Zuvor lagen sie bei +3 und +1: Das Bündnis hätte dem Kartell fast alles abnehmen müssen, die Gegenwehr
 * ließ das nie zu, und so entschied fast jede Partie erst die Marktbereinigung.)
 * Ab endgameDay sinken beide Ziele, alle endgameStep Tage um eins: Es gewinnt, wer seinem Ziel näher
 * ist, und jede Partie findet ein Ende. Das ist die Rückfallebene für Partien, die sich festgefahren haben.
 */
export const COOP_RULES = {
  allianceTargetAdd: { 2: 1, 3: 3 } as Record<number, number>,
  cartelTargetAdd: -1,
  endgameDay: 360,
  endgameStep: 45,
  /**
   * Gegenwehr: Je weiter das Bündnis nach Sektoren vorn liegt, desto entschlossener zieht das Kartell
   * (Faktor auf seine Züge pro Tag); liegt es zurück, lässt das Kartell nach. bandLead ist der Vorsprung,
   * bei dem das Kartell im gewöhnlichen Takt zieht (je Zahl der Menschen), bandGain die Steigung dort je Sektor.
   *
   * Die Steigung ist steil, die Wirkung begrenzt: Schon ein Sektor Abweichung bewegt das Kartell deutlich,
   * aber nie über 1 + bandUp und nie unter 1 − bandDown (weiche Sättigung, siehe cartelResolve). So fängt die
   * Gegenwehr ab, was Besetzung, Karte und Spielstärke an Unterschied mitbringen, ohne eine Wand zu sein:
   * Wer besser spielt, als das Kartell nachlegen kann, bricht durch.
   */
  bandGain: 1.5,
  bandLead: { 2: 3, 3: 4.5 } as Record<number, number>,
  bandUp: 0.8,
  bandDown: 0.8,
  /**
   * Schwierigkeitsgrad im Koop: verschiebt bandLead. Auf „leicht“ lässt das Kartell dem Bündnis mehr Vorsprung,
   * bevor es anzieht, auf „schwer“ weniger. Das ersetzt im Koop die Faktoren der Schwierigkeit auf Handlungsfreude
   * und Wucht (stage in sim.ts) und wirkt gleichmäßiger: Ein Sektor Vorsprung ist ein Sektor, auf jeder Karte und
   * in jeder Besetzung, während zehn Prozent mehr Züge das Bündnis je nach Karte 13 bis 23 Punkte kosten.
   */
  bandShift: { leicht: 0.6, normal: 0, schwer: -0.5 } as Record<string, number>,
};

/**
 * Stärke des Kartells je Zahl der Menschen im Bündnis: Faktor auf Handlungsfreude (Züge pro Tag) und
 * Wucht der KI. Mit drei Menschen steht ein einziger KI-Konzern gegen alle. Dazu kommt je Karte und
 * Besetzung ein Faktor (coop in maps.ts). Messung: tests/coop.test.ts.
 */
export const COOP_AI: Record<number, { activity: number; strength: number }> = {
  2: { activity: 1.7, strength: 1.2 },
  3: { activity: 3.0, strength: 1.4 },
};
/** Das Kartell stimmt sich im Koop früher ab: Faktor auf den Kartelltag der Schwierigkeit. */
export const COOP_CARTEL_DAY_MULT = 0.5;

/** Kann aus diesem Aufbau eine Koop-Partie werden? Mindestens zwei Menschen und mindestens ein KI-Konzern. */
export const coopPossible = (humans: number): boolean => humans >= 2 && humans < FACTION_IDS.length;

/** Die Mitglieder des Bündnisses in fester Reihenfolge, auch gefallene. Leer, wenn nicht im Koop. */
export const allianceOf = (s: GameState): FactionId[] => (s.coop ? s.humans : []);

/** Die Konzerne des Kartells in fester Reihenfolge, auch gefallene. Leer, wenn nicht im Koop. */
export const cartelOf = (s: GameState): FactionId[] => (s.coop ? FACTION_IDS.filter((f) => !s.humans.includes(f)) : []);

/** Gehört f zum Bündnis? */
export const inAlliance = (s: GameState, f: FactionId): boolean => s.coop === true && s.humans.includes(f);

/** Stehen a und b im Koop auf derselben Seite, ohne derselbe Konzern zu sein? Außerhalb des Koop nie. */
export const allied = (s: GameState, a: FactionId, b: FactionId): boolean =>
  s.coop === true && a !== b && s.humans.includes(a) === s.humans.includes(b);

/** Derselbe Konzern oder dieselbe Seite. */
export const sameSide = (s: GameState, a: FactionId, b: FactionId): boolean => a === b || allied(s, a, b);

/** Alle Konzerne auf der Seite von f, f zuerst ausgenommen: nur die anderen. Außerhalb des Koop leer. */
export const alliesOf = (s: GameState, f: FactionId): FactionId[] => (s.coop ? FACTION_IDS.filter((g) => allied(s, f, g)) : []);

/** Alle Konzerne der Gegenseite von f. Außerhalb des Koop: alle anderen. */
export const foesOf = (s: GameState, f: FactionId): FactionId[] => FACTION_IDS.filter((g) => !sameSide(s, f, g));

/** Anteil, den die Seite von f in einem Sektor zusammen hält. Außerhalb des Koop: der eigene. */
export function sideShare(s: GameState, sec: Sector, f: FactionId): number {
  let sum = 0;
  for (const g of FACTION_IDS) if (sameSide(s, f, g)) sum += sec.influence[g];
  return sum;
}

/** Hält die Seite von f den Sektor (zusammen mindestens die Hälfte)? */
export const sideHolds = (s: GameState, sec: Sector, f: FactionId): boolean => sideShare(s, sec, f) >= 50;

/** Sektoren, die die Seite von f hält. Außerhalb des Koop: die eigenen. */
export function sideSectors(s: GameState, f: FactionId): number {
  let n = 0;
  for (const sec of s.sectors) if (sideHolds(s, sec, f)) n++;
  return n;
}

/**
 * Wem ein Sektor zugerechnet wird: wer allein die Hälfte hält, sonst – nur im Koop – das stärkste
 * Mitglied der Seite, die ihn gemeinsam hält. null: umkämpft.
 */
export function holderOf(s: GameState, sec: Sector): FactionId | null {
  for (const f of FACTION_IDS) if (sec.influence[f] >= 50) return f;
  if (!s.coop) return null;
  let best: FactionId | null = null;
  for (const f of FACTION_IDS) {
    if (sec.influence[f] <= 0 || !sideHolds(s, sec, f)) continue;
    if (best === null || sec.influence[f] > sec.influence[best]) best = f;
  }
  return best;
}

/** Sektorziel der Seite von f im Koop, ausgehend vom gewöhnlichen Ziel base. Ohne Marktbereinigung. */
export const coopTarget = (s: GameState, f: FactionId, base: number): number =>
  Math.max(2, Math.min(s.sectors.length, base + (inAlliance(s, f) ? (COOP_RULES.allianceTargetAdd[s.humans.length] ?? 1) : COOP_RULES.cartelTargetAdd)));

/** Sektorziel der Seite von f im Koop am aktuellen Tag: In der Marktbereinigung sinken beide Ziele im Gleichschritt. */
export function coopTargetNow(s: GameState, f: FactionId, base: number): number {
  const side = coopTarget(s, f, base);
  if (s.day < COOP_RULES.endgameDay) return side;
  return Math.max(1, side - 1 - Math.floor((s.day - COOP_RULES.endgameDay) / COOP_RULES.endgameStep));
}

/** Koop: wann die Ziele das nächste Mal sinken. Nur Auskunft; gerechnet wird in coopTargetNow. */
export function coopNextDrop(s: GameState): { days: number; day: number } {
  const { endgameDay, endgameStep } = COOP_RULES;
  const day = s.day < endgameDay ? endgameDay : endgameDay + (Math.floor((s.day - endgameDay) / endgameStep) + 1) * endgameStep;
  return { days: day - s.day, day };
}

/** Ist heute ein Tag, an dem die Ziele sinken? */
export const coopDropsToday = (s: GameState): boolean =>
  s.coop === true && s.day >= COOP_RULES.endgameDay && (s.day - COOP_RULES.endgameDay) % COOP_RULES.endgameStep === 0;

/** Faktoren des Kartells für diese Partie. */
export const coopAi = (s: GameState): { activity: number; strength: number } =>
  (s.coop ? COOP_AI[s.humans.length] : undefined) ?? { activity: 1, strength: 1 };

/** Preis, diesen gefallenen Verbündeten zurückzuholen. */
export const reviveCost = (s: GameState, ally: FactionId): number => COOP_REVIVE_COST + COOP_REVIVE_STEP * (s.corps[ally].revived ?? 0);

/** Verbündete Agenten (nicht die eigenen), die gerade eine Operation in diesem Sektor laufen haben. */
export function jointPartners(s: GameState, f: FactionId, sectorId: string): { corp: FactionId; agent: number }[] {
  const out: { corp: FactionId; agent: number }[] = [];
  if (!s.coop) return out;
  for (const g of FACTION_IDS) {
    if (!allied(s, f, g) || !s.corps[g].alive) continue;
    for (const a of s.corps[g].agents) if (a.status === 'op' && a.op && a.op.sector === sectorId) out.push({ corp: g, agent: a.id });
  }
  return out;
}

/** Die noch gültigen Signale des Bündnisses. */
export function activePings(s: GameState): { corp: FactionId; sector: string; kind: 'help' | 'target'; left: number }[] {
  const out: { corp: FactionId; sector: string; kind: 'help' | 'target'; left: number }[] = [];
  for (const f of allianceOf(s)) {
    const p = s.corps[f].ping;
    if (p && s.day - p.day < COOP_PING_DAYS) out.push({ corp: f, sector: p.sector, kind: p.kind, left: COOP_PING_DAYS - (s.day - p.day) });
  }
  return out;
}

/** Der stärkste Konzern der Gegenseite im Sektor, aus Sicht von f. Außerhalb des Koop: der stärkste andere. */
export function topFoe(s: GameState, sec: Sector, f: FactionId): FactionId | null {
  let best: FactionId | null = null;
  for (const g of FACTION_IDS) {
    if (sameSide(s, f, g)) continue;
    if (sec.influence[g] > 0 && (best === null || sec.influence[g] > sec.influence[best])) best = g;
  }
  return best;
}

/** Wie viel Einfluss f in diesem Sektor noch gewinnen kann, ohne die eigene Seite zu verdrängen. */
export function roomFor(s: GameState, sec: Sector, f: FactionId): number {
  return Math.max(0, 100 - sideShare(s, sec, f));
}

/** Anteil, den die Gegenseite von f in einem Sektor zusammen hält. */
export function foeShare(s: GameState, sec: Sector, f: FactionId): number {
  let sum = 0;
  for (const g of FACTION_IDS) if (!sameSide(s, f, g)) sum += sec.influence[g];
  return sum;
}

/** Koop: Gegenwehr des Kartells (Faktor auf seine Züge pro Tag), siehe bandGain in COOP_RULES. */
export function cartelResolve(s: GameState): number {
  if (!s.coop) return 1;
  const cartel = cartelOf(s);
  if (!cartel.length) return 1;
  const neutral = (COOP_RULES.bandLead[s.humans.length] ?? 3) + (COOP_RULES.bandShift[s.difficulty] ?? 0);
  const lead = sideSectors(s, s.humans[0]) - sideSectors(s, cartel[0]) - neutral;
  // Weiche Sättigung ohne Winkelfunktionen (auf jedem Rechner dasselbe Ergebnis): u / (1 + |u|) läuft gegen ±1.
  const amp = lead >= 0 ? COOP_RULES.bandUp : COOP_RULES.bandDown;
  if (amp <= 0) return 1;
  const u = (COOP_RULES.bandGain * lead) / amp;
  return 1 + (amp * u) / (1 + Math.abs(u));
}
