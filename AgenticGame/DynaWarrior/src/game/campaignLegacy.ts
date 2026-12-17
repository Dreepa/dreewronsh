/**
 * Wertung der Kampagne: schreibt ein beendetes Kapitel ins Profil (Sterne, offene Posten, Veteran, Pakt,
 * Ende), vergibt Firmenwert und die Vermerke der Kampagne. Wie coopLegacy.ts wertet dieses Modul aus der
 * Sicht eines bestimmten Konzerns: In einer Koop-Partie führt jeder Rechner sein eigenes Profil, und der
 * Abschluss wird jedem Teilnehmer gutgeschrieben.
 *
 * Kampagnenpartien zählen nicht zur Solo-Laufbahn (runs, wins, bestScore) und nicht zu den Koop-Zählern.
 */
import { t } from '../i18n';
import type { Params } from '../i18n';
import { CHAPTERS } from './campaign';
import {
  debtBefore, newCampaign, starsTotal, type CampaignProgress, type ChapterRecord, type EndingId,
} from './campaignProgress';
import { DEBT_LIMIT } from './campaignStory';
import { affordable, sanitizeProfile, type AchievementDef, type Profile } from './legacy';
import { chapterOf, sideGoalsDone } from './scenario';
import { VETERAN_MAX_LEVEL, type ChapterDef } from './scenarioKit';
import type { FactionId, GameState, VeteranDef } from './types';

export const CAMPAIGN_SCORE = {
  /** Firmenwert je neu erreichtem Stern. */
  star: 6,
  /** Firmenwert für das erste erreichte Ende. */
  ending: 40,
} as const;

/** Ist die Partie ein Kampagnenkapitel? */
export const isCampaign = (s: Pick<GameState, 'scenario'>): boolean => chapterOf(s) !== undefined;

/** Ist das Kapitel bestanden? Im Finale zählt auch die Konvergenz: Sie ist ein Ende, keine Niederlage. */
export function chapterCleared(s: GameState): boolean {
  const ch = chapterOf(s);
  if (!ch || !s.result) return false;
  return s.result.scenario === 'won' || (ch.rules.convergenceEnds === true && s.result.reason === 'convergence');
}

/** Welches Ende diese Partie bedeutet; null, wenn es nicht das Finale ist oder es nicht bestanden wurde. */
export function endingOfRun(s: GameState): EndingId | null {
  const ch = chapterOf(s);
  if (!ch || ch.index !== CHAPTERS.length - 1 || !chapterCleared(s)) return null;
  if (s.result?.reason === 'convergence') return 'c';
  const final = s.scenario?.flags.final ?? 1;
  return final <= 0 ? 'a' : final >= 2 ? 'c' : 'b';
}

/** Offene Posten, die diese Partie hinterlässt: Entscheidungen und, wenn es am Ende zu laut war, ein Posten dazu. */
export function chapterDebt(s: GameState): number {
  const ch = chapterOf(s);
  if (!ch || !s.scenario) return 0;
  const loud = s.resonance >= ch.debtResonance ? 1 : 0;
  return Math.round(((s.scenario.flags.debt ?? 0) + loud) * 100) / 100;
}

/** Sterne: einer für den Abschluss, je einer für die beiden Nebenziele. Auf „leicht“ höchstens zwei. */
export function chapterStars(s: GameState): number {
  if (!chapterCleared(s)) return 0;
  const side = sideGoalsDone(s);
  const stars = 1 + Math.min(2, s.result?.scenario === 'won' ? side.done : 0);
  return s.difficulty === 'leicht' ? Math.min(2, stars) : stars;
}

/** Der Agent, der aus dieser Partie mitkommt: der ranghöchste lebende des Konzerns. */
export function veteranOf(s: GameState, corp: FactionId): VeteranDef | null {
  const c = s.corps[corp];
  if (!c || !c.agents.length) return null;
  const a = c.agents.reduce((best, x) => (x.level > best.level || (x.level === best.level && x.xp > best.xp) ? x : best));
  const out: VeteranDef = { name: a.name, cls: a.cls, level: Math.min(VETERAN_MAX_LEVEL, a.level), stats: { ...a.stats } };
  if (a.trait) out.trait = a.trait;
  return out;
}

// ---------------------------------------------------------------------- Vermerke

/** Ein Vermerk der Kampagne. check der Solo-Wertung ist immer falsch; geprüft wird über camp() in finishCampaignRun. */
export interface CampaignAchievementDef extends AchievementDef {
  /** progress enthält diese Partie bereits. */
  camp(state: GameState, corp: FactionId, progress: CampaignProgress, ending: EndingId | null): boolean;
}

function campaignAchievement(id: string, points: number, camp: CampaignAchievementDef['camp'], hidden = false, params?: () => Params): CampaignAchievementDef {
  const def = { id, points, check: () => false, camp } as unknown as CampaignAchievementDef;
  if (hidden) def.hidden = true;
  Object.defineProperty(def, 'name', { enumerable: true, get: () => t(`campaign.ach.${id}.name`) });
  Object.defineProperty(def, 'desc', { enumerable: true, get: () => t(`campaign.ach.${id}.desc`, params?.()) });
  return def;
}

const clearedId = (s: GameState): string | null => (chapterCleared(s) ? (chapterOf(s)?.id ?? null) : null);

/** Stabile Kennungen; sie taugen unverändert als API-Namen für Steam-Errungenschaften. */
export const CAMPAIGN_ACHIEVEMENTS: CampaignAchievementDef[] = [
  campaignAchievement('camp_first', 5, (s) => clearedId(s) === 'c1'),
  campaignAchievement('camp_turn', 10, (s) => clearedId(s) === 'c5'),
  campaignAchievement('camp_done', 20, (_s, _c, _p, ending) => ending !== null),
  campaignAchievement('camp_end_a', 30, (_s, _c, _p, ending) => ending === 'a', false, () => ({ limit: DEBT_LIMIT })),
  campaignAchievement('camp_end_b', 10, (_s, _c, _p, ending) => ending === 'b'),
  campaignAchievement('camp_end_c', 10, (_s, _c, _p, ending) => ending === 'c', true),
  campaignAchievement('camp_stars', 30, (_s, _c, p) => starsTotal(p) >= CHAPTERS.length * 3, false, () => ({ n: CHAPTERS.length * 3 })),
  campaignAchievement('camp_coop', 10, (s) => clearedId(s) !== null && s.coop === true),
  campaignAchievement('camp_hard', 25, (s, _c, _p, ending) => ending !== null && s.difficulty === 'schwer'),
  campaignAchievement('camp_clean', 20, (s, _c, _p, ending) => ending !== null && (s.scenario?.debt ?? 0) + chapterDebt(s) <= 0),
];

export const campaignAchievementById = (id: unknown): CampaignAchievementDef | undefined => CAMPAIGN_ACHIEVEMENTS.find((a) => a.id === id);

// ------------------------------------------------------------------ Partie-Ende

export interface CampaignFinish {
  /** Das fortgeschriebene Profil. Das übergebene bleibt unverändert. */
  profile: Profile;
  chapter: string;
  cleared: boolean;
  /** Sterne dieser Partie und der bisher beste Stand davor. */
  stars: number;
  bestBefore: number;
  /** Erster Abschluss dieses Kapitels. */
  first: boolean;
  /** Offene Posten aus dieser Partie und über die Kampagne danach. */
  debt: number;
  debtTotal: number;
  /** Das Ende, falls dies das Finale war. */
  ending: EndingId | null;
  /** Kennung des nächsten Kapitels, falls dieser Abschluss es freigeschaltet hat oder es schon offen war. */
  next: string | null;
  veteran: VeteranDef | null;
  pointsEarned: number;
  newAchievements: string[];
  newlyAffordable: string[];
}

/**
 * Kennung einer Kapitelpartie für den Merker „schon gewertet“. Der Ausgang gehört dazu: Wer ein verlorenes
 * Kapitel aus einem älteren Stand doch noch besteht, wird gewertet – auch wenn es am selben Tag endet.
 */
const runId = (s: GameState, corp: FactionId): string => `${s.scenario?.id ?? ''}:${s.seed}:${s.result?.day ?? 0}:${corp}:${chapterCleared(s) ? 'w' : 'l'}`;

/** Lässt sich diese Partie für corp werten? Beendet, Kampagnenkapitel, corp ein Mensch der Partie, nicht schon gewertet. */
export function campaignRunPending(profile: Profile, s: GameState, corp: FactionId): boolean {
  return isCampaign(s) && s.result !== null && s.humans.includes(corp) && profile.campaign?.last !== runId(s, corp);
}

/**
 * Schreibt ein beendetes Kapitel ins Profil. Rein: liefert ein neues Profil. null, wenn es nichts zu werten
 * gibt (siehe campaignRunPending). Ein verlorenes Kapitel hinterlässt nur den Merker „schon gewertet“.
 */
export function finishCampaignRun(profile: Profile, s: GameState, corp: FactionId, now: Date = new Date()): CampaignFinish | null {
  if (!campaignRunPending(profile, s, corp)) return null;
  const ch = chapterOf(s) as ChapterDef;
  const p = sanitizeProfile(JSON.parse(JSON.stringify(profile)));
  const camp: CampaignProgress = p.campaign ?? newCampaign();
  p.campaign = camp;
  camp.last = runId(s, corp);
  const stamp = Number.isNaN(now.getTime()) ? new Date(0).toISOString() : now.toISOString();
  const cleared = chapterCleared(s);
  const before = camp.chapters[ch.id];
  const bestBefore = before?.stars ?? 0;
  const stars = chapterStars(s);
  const debt = chapterDebt(s);
  const ending = endingOfRun(s);
  const out: CampaignFinish = {
    profile: p, chapter: ch.id, cleared, stars, bestBefore, first: cleared && !before, debt, debtTotal: 0, ending,
    next: null, veteran: null, pointsEarned: 0, newAchievements: [], newlyAffordable: [],
  };
  if (!cleared) {
    out.debtTotal = debtBefore(camp, ch);
    return out;
  }

  const better = stars > bestBefore || (stars === bestBefore && s.day < (before?.day ?? Infinity));
  const rec: ChapterRecord = {
    stars: Math.max(stars, bestBefore),
    difficulty: better || !before ? s.difficulty : before.difficulty,
    day: before ? Math.min(before.day, s.day) : s.day,
    // Die offenen Posten folgen dem jüngsten Abschluss: So lässt sich ein Kapitel „sauber“ nachspielen.
    debt,
    runs: (before?.runs ?? 0) + 1,
    date: stamp,
  };
  if (s.coop || before?.coop) rec.coop = true;
  camp.chapters[ch.id] = rec;
  // Der Pakt wird im Kapitel des Angebots entschieden; wer es neu spielt, entscheidet neu.
  if ((s.scenario?.flags['ev.cx_pact'] ?? 0) > 0) {
    if ((s.scenario?.flags.pact ?? 0) > 0) camp.pact = true;
    else delete camp.pact;
  }
  const vet = veteranOf(s, corp);
  if (vet) {
    camp.veteran = vet;
    out.veteran = vet;
  }
  if (ending && !camp.endings.includes(ending)) camp.endings = [...camp.endings, ending].sort();
  out.debtTotal = Math.round(CHAPTERS.reduce((sum, c) => sum + (camp.chapters[c.id]?.debt ?? 0), 0) * 100) / 100;
  out.next = CHAPTERS[ch.index + 1]?.id ?? null;

  let points = Math.max(0, stars - bestBefore) * CAMPAIGN_SCORE.star;
  if (ending && (profile.campaign?.endings.length ?? 0) === 0) points += CAMPAIGN_SCORE.ending;
  for (const a of CAMPAIGN_ACHIEVEMENTS) {
    if (Object.hasOwn(p.achievements, a.id)) continue;
    let ok = false;
    try {
      ok = a.camp(s, corp, camp, ending);
    } catch {
      ok = false;
    }
    if (!ok) continue;
    out.newAchievements.push(a.id);
    points += a.points;
  }
  for (const id of out.newAchievements) p.achievements[id] = stamp;
  p.points += points;
  p.pointsEarned += points;
  out.pointsEarned = points;
  const had = affordable(profile);
  out.newlyAffordable = affordable(p).filter((id) => !had.includes(id));
  return out;
}
