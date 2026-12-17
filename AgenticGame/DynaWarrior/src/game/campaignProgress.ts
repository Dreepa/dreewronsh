/**
 * Der Kampagnenstand im Profil: welche Kapitel abgeschlossen sind und wie, was in spätere Kapitel
 * mitkommt (offene Posten, Pakt, Veteran) und welche Enden erreicht wurden.
 *
 * Reine Daten und ihre Prüfung. Dieses Modul kennt legacy.ts nicht (das Profil bindet es ein);
 * Wertung und Vermerke stehen in campaignLegacy.ts.
 */
import { CHAPTERS, type ChapterCarry } from './campaign';
import { sanitizeVeteran } from './scenarioKit';
import type { ChapterDef } from './scenarioKit';
import type { FactionId, VeteranDef } from './types';

export type EndingId = 'a' | 'b' | 'c';
export const ENDING_IDS: EndingId[] = ['a', 'b', 'c'];

/** Bester Abschluss eines Kapitels. debt gehört zum jüngsten Abschluss: Wer ein Kapitel neu spielt, kann Posten tilgen. */
export interface ChapterRecord {
  /** 1–3. */
  stars: number;
  /** Schwierigkeit des besten Abschlusses. */
  difficulty: string;
  /** Tag des schnellsten Abschlusses. */
  day: number;
  /** Offene Posten aus dem jüngsten Abschluss dieses Kapitels. */
  debt: number;
  /** Abschlüsse insgesamt. */
  runs: number;
  /** Mindestens einmal im Koop abgeschlossen. */
  coop?: true;
  /** ISO-Zeitpunkt des jüngsten Abschlusses. */
  date: string;
}

export interface CampaignProgress {
  chapters: Record<string, ChapterRecord>;
  /** Die Entscheidung aus Kapitel 5 (jüngster Abschluss). */
  pact?: boolean;
  /** Der Agent, der ins nächste Kapitel mitkommt. */
  veteran?: VeteranDef;
  /** Erreichte Enden. */
  endings: EndingId[];
  /** Kennung der zuletzt gewerteten Kapitelpartie (gegen doppelte Wertung). */
  last?: string;
}

export const newCampaign = (): CampaignProgress => ({ chapters: {}, endings: [] });

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown, lo: number, hi: number, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : fallback;

/** Macht aus beliebigen Daten einen gültigen Kampagnenstand; undefined, wenn nichts Brauchbares darin steht. */
export function sanitizeCampaign(raw: unknown): CampaignProgress | undefined {
  if (!isObj(raw)) return undefined;
  const out = newCampaign();
  if (isObj(raw.chapters)) {
    for (const ch of CHAPTERS) {
      const r = raw.chapters[ch.id];
      if (!isObj(r)) continue;
      const rec: ChapterRecord = {
        stars: Math.floor(num(r.stars, 1, 3, 1)),
        difficulty: typeof r.difficulty === 'string' ? r.difficulty.slice(0, 16) : 'normal',
        day: Math.floor(num(r.day, 0, 99999, 0)),
        debt: Math.round(num(r.debt, 0, 99, 0) * 100) / 100,
        runs: Math.floor(num(r.runs, 1, 99999, 1)),
        date: typeof r.date === 'string' ? r.date.slice(0, 40) : '',
      };
      if (r.coop === true) rec.coop = true;
      out.chapters[ch.id] = rec;
    }
  }
  if (raw.pact === true) out.pact = true;
  const vet = sanitizeVeteran(raw.veteran);
  if (vet) out.veteran = vet;
  if (Array.isArray(raw.endings)) out.endings = ENDING_IDS.filter((e) => (raw.endings as unknown[]).includes(e));
  if (typeof raw.last === 'string' && raw.last.length <= 60) out.last = raw.last;
  if (!Object.keys(out.chapters).length && !out.endings.length && !out.veteran && !out.last) return undefined;
  return out;
}

/** Ist das Kapitel freigeschaltet? Das erste immer, jedes weitere nach dem Abschluss des vorigen. */
export function chapterUnlocked(p: CampaignProgress | undefined, ch: ChapterDef): boolean {
  if (ch.index === 0) return true;
  const prev = CHAPTERS[ch.index - 1];
  return !!prev && !!p?.chapters[prev.id];
}

/** Die Kapitel, die dieser Stand anbieten darf, in Reihenfolge. */
export const unlockedChapters = (p: CampaignProgress | undefined): ChapterDef[] => CHAPTERS.filter((ch) => chapterUnlocked(p, ch));

/** Das nächste noch nicht abgeschlossene Kapitel (das letzte, wenn alle abgeschlossen sind). */
export function nextChapter(p: CampaignProgress | undefined): ChapterDef {
  return CHAPTERS.find((ch) => !p?.chapters[ch.id]) ?? CHAPTERS[CHAPTERS.length - 1];
}

/** Offene Posten aus allen Kapiteln vor diesem. */
export function debtBefore(p: CampaignProgress | undefined, ch: ChapterDef): number {
  let sum = 0;
  for (const c of CHAPTERS) if (c.index < ch.index) sum += p?.chapters[c.id]?.debt ?? 0;
  return Math.round(sum * 100) / 100;
}

/** Offene Posten über die ganze Kampagne. */
export const debtTotal = (p: CampaignProgress | undefined): number =>
  Math.round(CHAPTERS.reduce((sum, c) => sum + (p?.chapters[c.id]?.debt ?? 0), 0) * 100) / 100;

/** Platz des Kapitels, in dem der Pakt angeboten wird. */
export const PACT_CHAPTER_INDEX = 4;
/** Gilt der Pakt für dieses Kapitel? Er wird in Kapitel 5 geschlossen und wirkt danach. */
export const pactFor = (p: CampaignProgress | undefined, ch: ChapterDef): boolean => p?.pact === true && ch.index >= PACT_CHAPTER_INDEX + 1;
/** Ab diesem Kapitel begleitet der Veteran den Vorstand. */
export const VETERAN_FROM_INDEX = 1;

/**
 * Was aus dem Stand in den Aufbau eines Kapitels eingeht. corp: der Konzern, den dieser Spieler führt
 * (ihm gehört der Veteran). Im Koop liefert der Host Pakt und offene Posten, jeder Spieler seinen Veteranen.
 */
export function carryFor(p: CampaignProgress | undefined, ch: ChapterDef, corp: FactionId): ChapterCarry {
  const carry: ChapterCarry = { pact: pactFor(p, ch), debt: debtBefore(p, ch) };
  if (p?.veteran && ch.index >= VETERAN_FROM_INDEX) carry.veterans = { [corp]: p.veteran };
  return carry;
}

/** Sterne über alle Kapitel. */
export const starsTotal = (p: CampaignProgress | undefined): number => CHAPTERS.reduce((sum, c) => sum + (p?.chapters[c.id]?.stars ?? 0), 0);

