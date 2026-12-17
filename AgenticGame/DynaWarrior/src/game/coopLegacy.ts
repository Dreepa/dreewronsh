/**
 * Wertung und Vermerke für Koop-Partien. Anders als legacy.ts wertet dieses Modul aus der Sicht eines
 * bestimmten Bündnismitglieds (corp): In einer Netzpartie führt jeder Rechner sein eigenes Profil.
 *
 * Das gemeinsame Ergebnis macht den Grundwert, der eigene Beitrag (gehaltene Sektoren, Beistand,
 * Schulterschluss, Rettungen) kommt hinzu. Koop-Partien zählen eigene Zähler (coopRuns, coopWins) und
 * bringen Firmenwert; die Solo-Laufbahn (runs, wins, bestScore, Solo-Vermerke) bleibt unberührt.
 */
import { t } from '../i18n';
import type { Params } from '../i18n';
import { COOP_JOINT_BONUS, inAlliance, sideSectors } from './coop';
import { controlledCount } from './core';
import {
  affordable, DIFFICULTY_SCORE, endingOf, HISTORY_MAX, pointsFor, rankFor, sanitizeProfile,
  type AchievementDef, type Ending, type FinishResult, type Profile, type RunRecord, type ScoreLine, type ScoreResult,
} from './legacy';
import { DEFAULT_DOCTRINE, doctrineById } from './modifiers';
import { outcomeOf } from './sim';
import type { Difficulty, FactionId, GameState } from './types';

export const COOP_SCORE = {
  /** Grundwert für den gemeinsamen Sieg. */
  win: 800,
  /** Konvergenz: ein Ende für alle, kein Sieg. */
  convergence: 300,
  /** Tempo: Punkte je Tag unter dem Richtwert, gedeckelt. Nur beim Sieg. */
  speedPar: 450,
  speedPerDay: 2,
  speedMax: 400,
  /** Niederlage: ein Punkt je so vielen Tagen, gedeckelt. */
  survivalDays: 3,
  survivalMax: 200,
  /** Je Sektor, den das Bündnis am Ende hält. */
  allianceSector: 30,
  /** Eigener Beitrag: je selbst kontrolliertem Sektor. */
  ownSector: 20,
  /** Beistand: ein Punkt je so vielen überwiesenen Credits, gedeckelt. */
  givenPer: 25,
  givenMax: 200,
  /** Je Operation im Schulterschluss, gedeckelt. */
  joint: 6,
  jointMax: 180,
  /** Je zurückgeholtem Verbündeten. */
  revive: 150,
} as const;

/** Schwellen der Koop-Vermerke. Die Beschreibungen beziehen ihre Zahlen von hier. */
export const COOP_LIMITS = {
  shoulder: 15,
  patron: 3000,
} as const;

const coopWon = (s: GameState): boolean => s.coop === true && s.result?.alliance === 'won';

/** Schlusswertung einer Koop-Partie für ein Bündnismitglied. Funktioniert auch mitten im Spiel (Zwischenstand). */
export function scoreCoopRun(s: GameState, corp: FactionId): ScoreResult {
  const breakdown: ScoreLine[] = [];
  const points = (label: string, value: number): void => {
    breakdown.push({ label: `coop.score.${label}`, value: Math.max(0, Math.round(value)), kind: 'points' });
  };
  const stats = s.corps[corp].stats;
  if (coopWon(s)) {
    points('win', COOP_SCORE.win);
    points('speed', Math.min(COOP_SCORE.speedMax, (COOP_SCORE.speedPar - s.day) * COOP_SCORE.speedPerDay));
  } else if (s.result?.reason === 'convergence') {
    points('convergence', COOP_SCORE.convergence);
  } else {
    points('survival', Math.min(COOP_SCORE.survivalMax, Math.floor(s.day / COOP_SCORE.survivalDays)));
  }
  points('alliance', sideSectors(s, corp) * COOP_SCORE.allianceSector);
  points('own', (s.corps[corp].alive ? controlledCount(s, corp) : 0) * COOP_SCORE.ownSector);
  points('given', Math.min(COOP_SCORE.givenMax, (stats.given ?? 0) / COOP_SCORE.givenPer));
  points('joint', Math.min(COOP_SCORE.jointMax, (stats.joint ?? 0) * COOP_SCORE.joint));
  points('revives', (stats.revives ?? 0) * COOP_SCORE.revive);

  let base = 0;
  for (const line of breakdown) base += line.value;
  const diff = DIFFICULTY_SCORE[s.difficulty as Difficulty] ?? 1;
  breakdown.push({ label: 'legacy.score.difficulty', value: diff, kind: 'mult' });
  const score = Math.round(base * diff);
  return { score, breakdown: breakdown.filter((l) => l.kind === 'mult' || l.value > 0), rank: rankFor(score), base, multiplier: diff };
}

// ---------------------------------------------------------------------- Vermerke

/** Ein Koop-Vermerk. check der Solo-Wertung ist immer falsch; geprüft wird über coop() in finishCoopRun. */
export interface CoopAchievementDef extends AchievementDef {
  coop(state: GameState, corp: FactionId, profile: Profile): boolean;
}

function coopAchievement(id: string, points: number, coop: CoopAchievementDef['coop'], params?: () => Params): CoopAchievementDef {
  const def = { id, points, check: () => false, coop } as unknown as CoopAchievementDef;
  Object.defineProperty(def, 'name', { enumerable: true, get: () => t(`coop.ach.${id}.name`) });
  Object.defineProperty(def, 'desc', { enumerable: true, get: () => t(`coop.ach.${id}.desc`, params?.()) });
  return def;
}

/** Stabile Kennungen; sie taugen unverändert als API-Namen für Steam-Errungenschaften. */
export const COOP_ACHIEVEMENTS: CoopAchievementDef[] = [
  coopAchievement('coop_win', 15, (s) => coopWon(s)),
  coopAchievement('coop_win_schwer', 25, (s) => coopWon(s) && s.difficulty === 'schwer'),
  coopAchievement('coop_lifeline', 15, (s, corp) => coopWon(s) && (s.corps[corp].stats.revives ?? 0) >= 1),
  coopAchievement(
    'coop_shoulder', 10, (s, corp) => s.result !== null && (s.corps[corp].stats.joint ?? 0) >= COOP_LIMITS.shoulder,
    () => ({ n: COOP_LIMITS.shoulder, bonus: Math.round(COOP_JOINT_BONUS * 100) }),
  ),
];

export const coopAchievementById = (id: unknown): CoopAchievementDef | undefined => COOP_ACHIEVEMENTS.find((a) => a.id === id);

// ------------------------------------------------------------------ Partie-Ende

/** Kennung einer Partie für den Merker „schon gewertet“. */
const runId = (s: GameState, corp: FactionId): string => `${s.seed}:${s.result?.day ?? 0}:${corp}`;

/** Lässt sich diese Partie für corp werten? Beendet, Koop, corp im Bündnis, und nicht schon gewertet. */
export function coopRunPending(profile: Profile, s: GameState, corp: FactionId): boolean {
  return s.coop === true && s.result !== null && inAlliance(s, corp) && profile.lastCoop !== runId(s, corp);
}

/**
 * Schreibt eine beendete Koop-Partie ins Profil: Wertung, Zähler, Verlauf, Vermerke, Firmenwert.
 * Rein: liefert ein neues Profil. null, wenn es nichts zu werten gibt (siehe coopRunPending).
 */
export function finishCoopRun(profile: Profile, s: GameState, corp: FactionId, now: Date = new Date()): FinishResult | null {
  if (!coopRunPending(profile, s, corp)) return null;
  const p = sanitizeProfile(JSON.parse(JSON.stringify(profile)));
  const score = scoreCoopRun(s, corp);
  const stamp = Number.isNaN(now.getTime()) ? new Date(0).toISOString() : now.toISOString();
  const o = outcomeOf(s, corp);
  const ending: Ending = o ?? endingOf(s);

  p.coopRuns = (p.coopRuns ?? 0) + 1;
  if (coopWon(s)) p.coopWins = (p.coopWins ?? 0) + 1;
  p.lastCoop = runId(s, corp);

  const record: RunRecord = {
    date: stamp,
    doctrine: doctrineById(s.corps[corp].doctrine)?.id ?? DEFAULT_DOCTRINE,
    mandates: [],
    conditions: [...s.conditions],
    difficulty: s.difficulty,
    ending,
    day: s.day,
    sectors: sideSectors(s, corp),
    score: score.score,
    rank: score.rank,
    points: 0,
    coop: true,
    map: s.map,
  };
  p.history = [...p.history, record].slice(-HISTORY_MAX);

  let pointsEarned = pointsFor(score.score);
  const newAchievements: string[] = [];
  for (const a of COOP_ACHIEVEMENTS) {
    if (Object.hasOwn(p.achievements, a.id)) continue;
    let ok = false;
    try {
      ok = a.coop(s, corp, p);
    } catch {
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
