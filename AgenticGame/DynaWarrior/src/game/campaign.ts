/**
 * Die Kampagne „Fortführungsprognose“ (Going Concern): acht Kapitel als Stammdaten. Jedes Kapitel ist ein
 * Szenario – feste Karte, Konzerne der Menschen, Gegenspieler, Startlage, Ziele, Einschnitte.
 *
 * Hier stehen nur Daten und kleine Funktionen, die eine Partie herrichten oder in sie eingreifen.
 * Ausgewertet wird in scenario.ts; Texte liegen unter campaign.* (Schlüssel folgen aus den Kennungen).
 *
 * Zahlen: Alles, was ein Kapitel schwerer oder leichter macht, steht hier (ai, coopAi, Ziele, Startlage).
 * Die Balance freier Partien bleibt unberührt. Messung: tests/campaign.test.ts („Balance“).
 */
import { controller, hqOf, sectorById } from './core';
import { FACTION_IDS } from './data';
import {
  addStill, flag, grant, heldByUs, push, raise, setFlag, setShare, shiftResonance, tell,
  type ChapterDef,
} from './scenarioKit';
import type { FactionId, GameSetup, GameState, ScenarioSetup, Sector } from './types';

const ref = (sec: Sector): string => `@s:${sec.id}`;
const fref = (f: FactionId): string => `@f:${f}`;
/** Anteil, den die Menschen zusammen in einem Sektor halten. */
const sideAt = (s: GameState, sec: Sector): number => s.humans.reduce((sum, h) => sum + sec.influence[h], 0);
const ais = (s: GameState): FactionId[] => FACTION_IDS.filter((f) => !s.humans.includes(f) && s.corps[f].alive);
/** Stand des ersten Ziels (bei den Halte-Kapiteln der Tageszähler). */
const firstGoal = (s: GameState): number => s.scenario?.goals[0]?.n ?? 0;

/** Die eigens erzählte Meldung vom Bohrloch ersetzt das Zufallsereignis gleichen Inhalts. */
function skipBoreholeEvent(s: GameState): void {
  for (const h of s.humans) if (!s.corps[h].seenEvents.includes('borehole')) s.corps[h].seenEvents.push('borehole');
}

/** Gibt einem KI-Konzern einen Sektor (für die Startlage). */
function plant(s: GameState, id: string, f: FactionId, share: number, still = 0): void {
  const sec = sectorById(s, id);
  setShare(sec, f, share);
  if (still > 0) addStill(sec, f, still);
}

/**
 * Was die Entscheidung aus Kapitel 5 in den späteren Kapiteln bedeutet. Tiefenhorchen und Dämpferfelder stehen
 * in jedem Fall. Mit Pakt kommen die Stimmgabel-Implantate hinzu (bessere Erfolgschancen, schnellerer Zerfall),
 * und die Welt beginnt lauter: Der Pakt ist bequem – er kostet offene Posten, also das Ende.
 */
function pactKit(s: GameState): void {
  const pact = s.scenario?.pact === true;
  for (const h of s.humans) {
    grant(s, h, 'deeplisten');
    grant(s, h, 'dampers');
    if (pact) grant(s, h, 'choir');
  }
  if (pact) shiftResonance(s, 6);
}

/** Ein Sektor „schließt“: Der Unterton nimmt sich den lautesten Sektor, den ein KI-Konzern hält. */
function closeOne(s: GameState, amount: number, only?: FactionId): Sector | null {
  let best: Sector | null = null;
  for (const sec of s.sectors) {
    const o = controller(sec);
    if (!o || s.humans.includes(o) || (only && o !== only) || sec.stillness >= 50 || sec.trait === 'source') continue;
    if (!best || sec.stillness < best.stillness || (sec.stillness === best.stillness && sec.influence[o] > best.influence[controller(best)!])) best = sec;
  }
  if (best) addStill(best, controller(best), amount);
  return best;
}

/** Schließt je Mensch im Bündnis einen Sektor; liefert den zuletzt geschlossenen. */
function closeSome(s: GameState, count: number, amount: number, only?: FactionId): Sector | null {
  let last: Sector | null = null;
  for (let i = 0; i < count; i++) last = closeOne(s, amount, only) ?? last;
  return last;
}

/** Der KI-Konzern, der im Sektor am stärksten ist (für Vorstöße auf das Bohrloch). */
function strongestAi(s: GameState, sec: Sector, prefer: FactionId): FactionId | null {
  let best: FactionId | null = null;
  for (const f of ais(s)) {
    if (best === null || sec.influence[f] > sec.influence[best] || (sec.influence[f] === sec.influence[best] && f === prefer)) best = f;
  }
  return best;
}

/** Vorstoß eines KI-Konzerns auf einen Sektor. Eine Absicherung der Menschen fängt die Hälfte ab. */
function surge(s: GameState, sec: Sector, by: FactionId, amount: number): void {
  const shielded = sec.shield > 0 && sec.shieldBy !== null && s.humans.includes(sec.shieldBy);
  push(s, sec, by, shielded ? amount / 2 : amount);
}

/** Kapitel 4: Nachschub für die Bastion je Zahl der Menschen (zwei Vorstände kaufen mehr als doppelt so schnell). */
const RALLY_COOP = [1, 2.6, 2.4];

/** Tage zwischen Ankündigung und Vorstoß in den Kapiteln, die das Bohrloch halten lassen. */
const SURGE_WARN = 6;

export const CHAPTERS: ChapterDef[] = [
  // 1 – Eröffnungsbilanz. Einführung: wachsen, ohne aufzufallen.
  {
    id: 'c1',
    index: 0,
    map: 'world',
    corps: ['dyna', 'helix', 'ostrava'],
    foe: 'meridian',
    mandates: [],
    conditions: ['recess'],
    deadline: 240,
    goals: [
      { id: 'expand', kind: 'sectors', n: 8, coop: [12, 13] },
      { id: 'quiet', kind: 'heatMax', n: 35, side: true },
      { id: 'pace', kind: 'before', n: 180, side: true },
    ],
    // Einstieg: solo darf es leicht sein (um 85 %), aber nicht geschenkt; im Koop nimmt das Kartell etwas zurück.
    rules: { ai: { activity: 1.03, strength: 1 }, coopAi: { 2: { activity: 0.93, strength: 1 }, 3: { activity: 0.9, strength: 1 } }, rivalWin: null },
    setup: (s) => skipBoreholeEvent(s),
    beats: [
      { id: 'letter', day: 6, run: (s) => raise(s, 'cx_letter') },
      { id: 'core', day: 40, run: (s) => raise(s, 'cx_core') },
    ],
    debtResonance: 20,
    art: 'c1',
  },
  // 2 – Wesentliche Feststellung. Einführung: einen Sektor nehmen und halten.
  {
    id: 'c2',
    index: 1,
    map: 'world',
    corps: ['dyna', 'ostrava', 'meridian'],
    foe: 'helix',
    mandates: [],
    conditions: ['dataglut'],
    deadline: 280,
    goals: [
      { id: 'bore', kind: 'hold', sector: 'bore', n: 110, coop: [125, 140] },
      { id: 'data', kind: 'data', n: 160, per: 100, side: true },
      { id: 'staff', kind: 'noLoss', side: true },
    ],
    rules: { ai: { activity: 1, strength: 1 }, coopAi: { 2: { activity: 2.15, strength: 1.3 }, 3: { activity: 2.3, strength: 1.3 } }, ease: { schwer: 0.92 }, rivalWin: 0 },
    setup: (s, x) => {
      skipBoreholeEvent(s);
      setShare(x.bore, x.foe, 80);
      x.bore.bulwark = 60;
      x.bore.bulwarkBy = x.foe;
    },
    beats: [
      {
        // Angekündigter Vorstoß: Wer rechtzeitig absichert, fängt die Hälfte ab.
        id: 'warn', every: 20, from: 40 - SURGE_WARN,
        run: (s, x) => tell(s, 'campaign.log.c2.warn', { faction: fref(x.foe), sector: ref(x.bore), n: SURGE_WARN }, 'bad'),
      },
      {
        id: 'surge', every: 20, from: 40,
        run: (s, x) => {
          surge(s, x.bore, x.foe, 42 + 24 * (x.humans - 1));
          tell(s, 'campaign.log.c2.surge', { faction: fref(x.foe), sector: ref(x.bore) }, 'bad');
        },
      },
      { id: 'sample', when: (s, x) => heldByUs(s, x.bore), run: (s) => raise(s, 'cx_sample') },
      { id: 'visit', when: (s) => firstGoal(s) >= 40, run: (s) => raise(s, 'cx_visit') },
    ],
    debtResonance: 25,
    art: 'c2',
  },
  // 3 – Stille Reserven. Wirtschaft und Aufsicht: Rücklagen bilden, während die Kammer prüft.
  {
    id: 'c3',
    index: 2,
    map: 'medi',
    corps: ['dyna', 'helix', 'meridian'],
    foe: 'ostrava',
    mandates: ['scrutiny'],
    conditions: ['slump'],
    deadline: 300,
    goals: [
      { id: 'reserve', kind: 'credits', n: 4500, coop: [11500, 13000] },
      { id: 'footprint', kind: 'sectors', n: 5, coop: [7, 8] },
      { id: 'noraid', kind: 'noRaid', side: true },
      { id: 'cool', kind: 'heatMax', n: 30, side: true },
    ],
    rules: { ai: { activity: 1.15, strength: 1.1 }, coopAi: { 2: { activity: 1.3, strength: 1.1 }, 3: { activity: 1.2, strength: 1.05 } }, rivalWin: 0 },
    setup: (s) => {
      for (const h of s.humans) s.corps[h].credits = Math.round(s.corps[h].credits * 0.6);
    },
    beats: [
      { id: 'levy', day: 45, run: (s) => raise(s, 'cx_levy') },
      { id: 'ledger', day: 120, run: (s) => raise(s, 'cx_ledger') },
      {
        id: 'hush', every: 45, from: 45,
        run: (s, x) => {
          const sec = closeOne(s, 30, x.foe);
          if (sec && flag(s, 'hushed') === 0) {
            tell(s, 'campaign.log.c3.hush', { faction: fref(x.foe), sector: ref(sec) }, 'weird');
            setFlag(s, 'hushed', 1);
          }
        },
      },
    ],
    debtResonance: 30,
    art: 'c3',
  },
  // 4 – Übernahmeangebot. Angriff: den Gegenspieler in seinem Hauptquartier schlucken.
  {
    id: 'c4',
    index: 3,
    map: 'medi',
    corps: ['dyna', 'helix', 'meridian'],
    foe: 'ostrava',
    mandates: [],
    conditions: ['consolidation'],
    deadline: 350,
    goals: [
      { id: 'tender', kind: 'absorb', corp: 'foe' },
      { id: 'pace', kind: 'before', n: 260, side: true },
      { id: 'discreet', kind: 'heatMax', n: 55, side: true },
    ],
    rules: { ai: { activity: 1.15, strength: 1.1 }, coopAi: { 2: { activity: 1.3, strength: 1.1 }, 3: { activity: 1.15, strength: 1.05 } }, ease: { schwer: 0.9 }, rivalWin: 1 },
    setup: (s, x) => {
      // Ostrava hat den Norden des Rings schon: reich, still und im Takt.
      plant(s, 'mil', x.foe, 82, 60);
      plant(s, 'rom', x.foe, 82, 60);
      plant(s, 'ath', x.foe, 74);
      setShare(hqOf(s, x.foe), x.foe, 92);
      hqOf(s, x.foe).security = 9;
      s.corps[x.foe].fed = 8;
      shiftResonance(s, 12);
    },
    beats: [
      {
        id: 'tender',
        when: (s, x) => hqOf(s, x.foe).links.some((n) => heldByUs(s, sectorById(s, n))),
        run: (s) => raise(s, 'cx_tender'),
      },
      {
        id: 'hush', every: 50, from: 50,
        run: (s, x) => {
          closeOne(s, 40, x.foe);
        },
      },
      {
        // Solange Ostrava die Zugänge hält, kommt Nachschub; fallen sie, steht die Bastion allein.
        id: 'rally', every: 3, from: 30,
        when: (s, x) => sideAt(s, hqOf(s, x.foe)) >= 10,
        run: (s, x) => {
          const hq = hqOf(s, x.foe);
          const open = hq.links.filter((n) => controller(sectorById(s, n)) !== x.foe).length;
          push(s, hq, x.foe, (open >= 2 ? 4 : open === 1 ? 6 : 9) * RALLY_COOP[Math.min(x.humans, 3) - 1]);
        },
      },
    ],
    debtResonance: 35,
    art: 'c4',
  },
  // 5 – Stichtag. Wendepunkt: überleben, während die Welt abgeschlossen wird; die Dämpfung kommt ins Spiel.
  {
    id: 'c5',
    index: 4,
    map: 'tide',
    corps: ['dyna', 'helix', 'ostrava'],
    foe: 'meridian',
    mandates: [],
    conditions: ['audible'],
    deadline: 220,
    goals: [
      { id: 'hold', kind: 'survive', n: 200 },
      { id: 'threshold', kind: 'resMax', n: 70 },
      { id: 'ground', kind: 'sectors', n: 4, coop: [9, 12], side: true },
      { id: 'clean', kind: 'noAttune', side: true },
    ],
    rules: {
      dampen: true, ai: { activity: 1.3, strength: 1.2 },
      coopAi: { 2: { activity: 1.6, strength: 1.25 }, 3: { activity: 1.6, strength: 1.3 } }, ease: { schwer: 0.9 }, rivalWin: 0, cartelDay: 1,
    },
    setup: (s) => {
      shiftResonance(s, 20);
      // Jeder KI-Konzern hat sein reichstes Umland schon abgeschlossen.
      for (const f of ais(s)) {
        let best: Sector | null = null;
        for (const id of hqOf(s, f).links) {
          const sec = sectorById(s, id);
          if (!sec.hq && (!best || sec.wealth > best.wealth)) best = sec;
        }
        if (best) {
          setShare(best, f, 68);
          addStill(best, f, 70);
        }
        s.corps[f].fed = 6;
      }
    },
    beats: [
      { id: 'kit', day: 10, run: (s) => raise(s, 'cx_kit') },
      { id: 'pact', day: 100, run: (s) => raise(s, 'cx_pact') },
      {
        id: 'close', every: 22, from: 22,
        run: (s, x) => {
          const sec = closeSome(s, x.humans, 45);
          shiftResonance(s, 2 + x.humans);
          if (sec) tell(s, 'campaign.log.c5.close', { sector: ref(sec) }, 'weird');
        },
      },
    ],
    debtResonance: 60,
    art: 'c5',
  },
  // 6 – Stichprobe. Gratwanderung: die Resonanz am Bohrturm im Band halten.
  {
    id: 'c6',
    index: 5,
    map: 'tide',
    corps: ['dyna', 'helix', 'ostrava'],
    foe: 'meridian',
    mandates: [],
    conditions: ['encryption'],
    deadline: 290,
    goals: [
      { id: 'sample', kind: 'band', lo: 40, hi: 60, n: 110, sector: 'bore' },
      { id: 'pace', kind: 'before', n: 220, side: true },
      { id: 'margin', kind: 'quiet', n: 3, side: true },
    ],
    rules: {
      dampen: true, ai: { activity: 0.95, strength: 1 },
      coopAi: { 2: { activity: 1.9, strength: 1.3 }, 3: { activity: 1.9, strength: 1.35 } }, rivalWin: 0, cartelDay: 160,
    },
    setup: (s, x) => {
      shiftResonance(s, 22);
      pactKit(s);
      setShare(x.bore, x.foe, 40);
      plant(s, 'exc', x.foe, 60, 60);
    },
    beats: [
      {
        id: 'swell', every: 24, from: 24,
        run: (s, x) => {
          shiftResonance(s, Math.min(6, 4 + x.humans));
          tell(s, 'campaign.log.c6.swell', undefined, 'weird');
        },
      },
      {
        id: 'warn', every: 28, from: 42 - SURGE_WARN,
        run: (s, x) => tell(s, 'campaign.log.c2.warn', { faction: fref(x.foe), sector: ref(x.bore), n: SURGE_WARN }, 'bad'),
      },
      {
        id: 'surge', every: 28, from: 42,
        run: (s, x) => {
          surge(s, x.bore, x.foe, 26 + 10 * (x.humans - 1));
          tell(s, 'campaign.log.c2.surge', { faction: fref(x.foe), sector: ref(x.bore) }, 'bad');
        },
      },
      { id: 'reading', when: (s) => firstGoal(s) >= 45, run: (s) => raise(s, 'cx_reading') },
    ],
    debtResonance: 70,
    art: 'c6',
  },
  // 7 – Entkonsolidierung. Befreien: abgeschlossene Sektoren wieder öffnen, ehe der Treuhänder nachbucht.
  {
    id: 'c7',
    index: 6,
    map: 'world',
    corps: ['dyna', 'helix', 'ostrava'],
    foe: 'meridian',
    mandates: [],
    conditions: ['porous'],
    deadline: 340,
    goals: [
      { id: 'reopen', kind: 'quiet', n: 1 },
      { id: 'ground', kind: 'sectors', n: 8, coop: [10, 11] },
      { id: 'custodian', kind: 'foeMax', corp: 'foe', n: 3, side: true },
      { id: 'level', kind: 'resMax', n: 50, side: true },
    ],
    rules: {
      dampen: true, ai: { activity: 1.1, strength: 1.05 },
      coopAi: { 2: { activity: 1.6, strength: 1.2 }, 3: { activity: 1.1, strength: 1.1 } }, ease: { schwer: 0.84 }, rivalWin: 1,
    },
    setup: (s, x) => {
      shiftResonance(s, 32);
      pactKit(s);
      // Meridian verwahrt halb Asien, und was es verwahrt, ist abgeschlossen.
      plant(s, 'sha', x.foe, 80, 100);
      plant(s, 'sgp', x.foe, 75, 100);
      plant(s, 'syd', x.foe, 70, 100);
      plant(s, 'mum', x.foe, 66, 85);
      plant(s, 'dub', x.foe, 58, 70);
      s.corps[x.foe].fed = 20;
    },
    beats: [
      {
        id: 'proxy', day: 15,
        run: (s, x) => {
          if (ais(s).some((f) => f !== x.foe)) raise(s, 'cx_proxy');
        },
      },
      {
        id: 'reclose', every: 32, from: 32,
        run: (s, x) => {
          const sec = closeSome(s, Math.min(2, x.humans), 60, x.foe);
          if (sec) tell(s, 'campaign.log.c7.reclose', { faction: fref(x.foe), sector: ref(sec) }, 'weird');
        },
      },
    ],
    debtResonance: 60,
    art: 'c7',
  },
  // 8 – Schlussbilanz. Finale: das Bohrloch halten, bis die letzte Position zur Unterschrift vorliegt.
  {
    id: 'c8',
    index: 7,
    map: 'world',
    corps: ['dyna', 'helix', 'ostrava'],
    foe: 'meridian',
    mandates: [],
    conditions: ['audible'],
    deadline: 300,
    goals: [
      { id: 'bore', kind: 'hold', sector: 'bore', n: 140 },
      { id: 'sign', kind: 'decision', event: 'cx_final' },
      { id: 'level', kind: 'resMax', n: 70, side: true },
      { id: 'pace', kind: 'before', n: 230, side: true },
    ],
    rules: {
      dampen: true, ai: { activity: 1, strength: 1 },
      coopAi: { 2: { activity: 2.05, strength: 1.42 }, 3: { activity: 1.9, strength: 1.35 } },
      ease: { schwer: 0.9 }, rivalWin: null, cartelDay: 120, convergenceEnds: true,
    },
    setup: (s, x) => {
      shiftResonance(s, 30);
      pactKit(s);
      addStill(x.bore, null, 60);
      for (const f of ais(s)) {
        setShare(x.bore, f, f === x.foe ? 45 : 20);
        const sec = closeOne(s, 80, f);
        if (sec) setShare(sec, f, Math.max(sec.influence[f], 65));
        s.corps[f].fed = 10;
      }
    },
    beats: [
      // Der Unterton steigt jetzt von selbst.
      { id: 'drift', every: 1, from: 1, run: (s) => shiftResonance(s, 0.05) },
      {
        id: 'warn', every: 20, from: 40 - SURGE_WARN,
        run: (s, x) => tell(s, 'campaign.log.c8.warn', { sector: ref(x.bore), n: SURGE_WARN }, 'bad'),
      },
      {
        id: 'surge', every: 20, from: 40,
        run: (s, x) => {
          const by = strongestAi(s, x.bore, x.foe);
          if (!by) return;
          surge(s, x.bore, by, 33 + 16 * (x.humans - 1));
          tell(s, 'campaign.log.c2.surge', { faction: fref(by), sector: ref(x.bore) }, 'bad');
        },
      },
      { id: 'final', when: (s) => s.scenario?.goals[0]?.done === true, run: (s) => raise(s, 'cx_final') },
    ],
    debtResonance: 101,
    art: 'c8',
  },
];

export const CHAPTER_IDS: string[] = CHAPTERS.map((c) => c.id);
const BY_ID = new Map(CHAPTERS.map((c) => [c.id, c]));

export const chapterById = (id: unknown): ChapterDef | undefined => (typeof id === 'string' ? BY_ID.get(id) : undefined);
export const isChapterId = (id: unknown): id is string => typeof id === 'string' && BY_ID.has(id);

/** Die Konzerne, die in diesem Kapitel von Menschen geführt werden, je nach Zahl der Menschen (1–3). */
export function chapterHumans(ch: ChapterDef, count: number): FactionId[] {
  const n = Math.max(1, Math.min(3, Math.floor(count) || 1));
  const picked = ch.corps.slice(0, n);
  return FACTION_IDS.filter((f) => picked.includes(f));
}

/** Was aus früheren Kapiteln in den Aufbau eines Kapitels eingeht. */
export type ChapterCarry = Omit<ScenarioSetup, 'id'>;

/**
 * Der Aufbau einer Kapitelpartie für createGame: Karte, Konzerne, Auflagen, Weltlagen und Szenario.
 * humans: 1 = solo, 2–3 = Koop (Bündnis). Schwierigkeit und Doktrinen ergänzt der Aufrufer.
 */
export function chapterSetup(ch: ChapterDef, humans: number, carry: ChapterCarry = {}): GameSetup {
  const list = chapterHumans(ch, humans);
  const scenario: ScenarioSetup = { id: ch.id, pact: carry.pact === true, debt: Math.max(0, Number(carry.debt) || 0) };
  if (carry.veterans) scenario.veterans = carry.veterans;
  return {
    mode: list.length > 1 ? 'multi' : 'solo',
    humans: list,
    coop: list.length > 1,
    map: ch.map,
    shuffleHq: false,
    mandates: [...ch.mandates],
    conditions: [...ch.conditions],
    scenario,
  };
}
