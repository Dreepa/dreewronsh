/**
 * Kampagne: Szenario-System in der Simulation (Ziele, Urteil, Einschnitte), die acht Kapitel, die Ereignisse,
 * Fortschritt und Wertung im Profil, der Aufbau im Netz und die Balance mit Testspielern (solo und Koop).
 */
import { afterAll, describe, expect, it } from 'vitest';
import { soloChapterSetup } from '../src/campaignFlow';
import { applyCommand, applyTurn } from '../src/game/commands';
import { chapterById, chapterHumans, CHAPTERS, chapterSetup } from '../src/game/campaign';
import {
  CAMPAIGN_ACHIEVEMENTS, campaignRunPending, chapterCleared, chapterDebt, chapterStars, endingOfRun, finishCampaignRun, veteranOf,
} from '../src/game/campaignLegacy';
import {
  carryFor, chapterUnlocked, debtBefore, debtTotal, nextChapter, pactFor, sanitizeCampaign, unlockedChapters,
} from '../src/game/campaignProgress';
import { CAMPAIGN_STORY, CAMPAIGN_STORY_IDS, DEBT_LIMIT, debtOf } from '../src/game/campaignStory';
import { sideHolds } from '../src/game/coop';
import { controlledCount, hqOf, sectorById } from '../src/game/core';
import { FACTION_IDS } from '../src/game/data';
import { ACHIEVEMENTS, loadProfile, newProfile, sanitizeProfile, saveProfile, type Profile, type StorageLike } from '../src/game/legacy';
import { COOP_ACHIEVEMENTS } from '../src/game/coopLegacy';
import { mapOf, MAP_IDS } from '../src/game/maps';
import { conditionById, mandateById } from '../src/game/modifiers';
import { chapterOf, goalTarget, goalViews, scenarioAi, scenarioReserves, scenarioTarget, sideGoalsDone } from '../src/game/scenario';
import { sanitizeVeteran, VETERAN_MAX_LEVEL, type ChapterDef } from '../src/game/scenarioKit';
import { createGame, opAvailable, outcomeOf, tickDay, winTargetOf } from '../src/game/sim';
import { STORY, STORY_BY_ID, storyCtx } from '../src/game/story';
import type { Command, FactionId, GameState } from '../src/game/types';
import { allKeys, setLang } from '../src/i18n';
import { hashState, type StartInfo, type StartPlayer } from '../src/net';
import { createNetGame, planGame } from '../src/netSession';
import { createSaves } from '../src/saves';
import { createStorage, type LocalStore } from '../src/storage';
import { campaignBotTurn, direct, playChapter, runFacts } from './campaignBot';

afterAll(() => setLang('en'));

const ENV: Record<string, string | undefined> =
  (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};

const chapter = (id: string): ChapterDef => chapterById(id)!;
const play = (id: string, seed = 7, humans = 1, carry = {}): GameState => createGame(seed, 'normal', chapterSetup(chapter(id), humans, carry));
const goal = (s: GameState, id: string) => s.scenario!.goals.find((g) => g.id === id)!;
const days = (s: GameState, n: number): void => {
  for (let i = 0; i < n && !s.result; i++) {
    // Offene Ereignisse halten eine Solopartie an: mit der Vorgabe beantworten.
    for (const h of s.humans) {
      const p = s.corps[h].pendingEvent;
      if (p) applyCommand(s, { type: 'event', corp: h, event: p.id, choice: STORY_BY_ID[p.id].choices.findIndex((c) => !c.can) });
    }
    tickDay(s);
  }
};
/** Gibt den Menschen einen Sektor (alle Anteile beim ersten Menschen). */
const give = (s: GameState, id: string, share = 80): void => {
  const sec = sectorById(s, id);
  for (const f of FACTION_IDS) sec.influence[f] = 0;
  sec.influence[s.humans[0]] = share;
};
const checkState = (s: GameState): void => {
  for (const sec of s.sectors) {
    let sum = 0;
    for (const f of FACTION_IDS) {
      expect(sec.influence[f]).toBeGreaterThanOrEqual(0);
      sum += sec.influence[f];
    }
    expect(sum, sec.id).toBeLessThanOrEqual(100.0001);
    expect(sec.stillness).toBeGreaterThanOrEqual(0);
    expect(sec.stillness).toBeLessThanOrEqual(100);
  }
  expect(JSON.parse(JSON.stringify(s))).toEqual(s);
  expect(hashState(JSON.parse(JSON.stringify(s)))).toBe(hashState(s));
};

class MemoryStore implements LocalStore, StorageLike {
  data = new Map<string, string>();
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
}

// ---------------------------------------------------------------------------------------------------------

describe('Szenario in der Simulation', () => {
  it('lässt freie Partien unberührt: kein Feld scenario, gleiche Partie wie ohne Kampagne', () => {
    const a = createGame(4711, 'normal', { humans: ['dyna'] });
    expect('scenario' in a).toBe(false);
    // Eine unbekannte Kapitelkennung ergibt dieselbe Partie – Bit für Bit, auch nach hundert Tagen.
    const b = createGame(4711, 'normal', { humans: ['dyna'], scenario: { id: 'gibt-es-nicht' } });
    expect(hashState(b)).toBe(hashState(a));
    for (let i = 0; i < 100; i++) {
      tickDay(a);
      tickDay(b);
      a.corps.dyna.pendingEvent = null;
      b.corps.dyna.pendingEvent = null;
    }
    expect(hashState(b)).toBe(hashState(a));
    expect(a.result?.scenario).toBeUndefined();
    // Die Stellschrauben der Kapitel sind ohne Szenario neutral.
    expect(scenarioAi(a)).toEqual({ activity: 1, strength: 1, coop: 1 });
    expect(opAvailable(a, 'dampen')).toBe(false);
    expect(goalViews(a)).toEqual([]);
  });

  it('wird nur aus einem passenden Aufbau ein Kapitel', () => {
    const ch = chapter('c2');
    // Falsche Karte, falscher Konzern, der Gegenspieler als Mensch: jeweils eine gewöhnliche Partie.
    expect(createGame(1, 'normal', { ...chapterSetup(ch, 1), map: 'tide' }).scenario).toBeUndefined();
    expect(createGame(1, 'normal', { ...chapterSetup(ch, 1), humans: ['helix'] }).scenario).toBeUndefined();
    expect(createGame(1, 'normal', chapterSetup(ch, 1)).scenario?.id).toBe('c2');
  });

  it('baut jedes Kapitel solo und im Koop zu einem gültigen, reinen JSON-Zustand auf', () => {
    expect(CHAPTERS.length).toBe(8);
    expect(new Set(CHAPTERS.map((c) => c.map))).toEqual(new Set(MAP_IDS));
    CHAPTERS.forEach((ch, i) => {
      expect(ch.index).toBe(i);
      expect(ch.corps).not.toContain(ch.foe);
      expect(new Set(ch.corps).size).toBe(3);
      for (const m of ch.mandates) expect(mandateById(m), m).toBeDefined();
      for (const c of ch.conditions) expect(conditionById(c), c).toBeDefined();
      expect(ch.goals.filter((g) => !g.side).length).toBeGreaterThanOrEqual(1);
      expect(ch.goals.filter((g) => g.side).length).toBe(2);
      expect(new Set(ch.goals.map((g) => g.id)).size).toBe(ch.goals.length);
      for (const humans of [1, 2, 3]) {
        const s = createGame(900 + i, 'normal', chapterSetup(ch, humans));
        expect(s.scenario?.id, `${ch.id}/${humans}`).toBe(ch.id);
        expect(s.map).toBe(ch.map);
        expect(s.humans).toEqual(chapterHumans(ch, humans));
        expect(s.coop).toBe(humans > 1);
        expect(s.mode).toBe(humans > 1 ? 'multi' : 'solo');
        expect(s.scenario!.goals.map((g) => g.id)).toEqual(ch.goals.map((g) => g.id));
        expect(s.corps[ch.foe].control).toBe('ai');
        checkState(s);
        // Kein Kapitel ist am ersten Tag entschieden.
        tickDay(s);
        expect(s.result, `${ch.id}/${humans}`).toBeNull();
      }
    });
  });

  it('ist deterministisch: gleicher Startwert und gleiche Kommandos ergeben dieselbe Partie', () => {
    for (const id of ['c2', 'c5', 'c7']) {
      const a = playChapter(chapter(id), 31337, 1, 'normal', { days: 60 });
      const b = playChapter(chapter(id), 31337, 1, 'normal', { days: 60 });
      expect(hashState(b.s), id).toBe(hashState(a.s));
      expect(playChapter(chapter(id), 31338, 1, 'normal', { days: 60 }).s.rng).not.toBe(a.s.rng);
    }
  });

  it('bleibt im Gleichschritt: Kommandostrom und Schnappschuss führen im Koop-Kapitel zum selben Zustand', { timeout: 60_000 }, () => {
    for (const [id, humans] of [['c4', 2], ['c6', 3], ['c8', 2]] as const) {
      const ch = chapter(id);
      const host = createGame(555, 'normal', chapterSetup(ch, humans));
      const guest = createGame(555, 'normal', chapterSetup(ch, humans));
      const bots = new Map(host.humans.map((h, i) => [h, { rng: 99 + i }]));
      let late: GameState | null = null;
      for (let d = 0; d < 150 && !host.result; d++) {
        // Der Host spielt; was er annimmt, geht als Zug an die anderen.
        const today: Command[] = [];
        const issue = direct(host, today);
        for (const h of host.humans) campaignBotTurn(host, h, bots.get(h)!, {}, issue);
        tickDay(host);
        const byCorp: Partial<Record<FactionId, Command[]>> = {};
        for (const cmd of today) (byCorp[cmd.corp] ??= []).push(cmd);
        applyTurn(guest, byCorp, true);
        if (late) applyTurn(late, byCorp, true);
        expect(hashState(guest), `${id} Tag ${host.day}`).toBe(hashState(host));
        // Tag 40: Ein Rückkehrer übernimmt den Zustand des Hosts als JSON und rechnet von dort weiter.
        if (host.day === 40) late = JSON.parse(JSON.stringify(host)) as GameState;
      }
      expect(late).not.toBeNull();
      expect(hashState(late)).toBe(hashState(host));
      expect(host.scenario!.goals).toEqual(guest.scenario!.goals);
    }
  });

  it('übersteht Speichern und Laden mitten im Kapitel', () => {
    const { s } = playChapter(chapter('c2'), 77, 1, 'normal', { days: 50 });
    const local = new MemoryStore();
    const saves = createSaves(createStorage(local, null));
    expect(saves.write('auto', { state: s, run: 'lauf-1', recorded: false })).toBe(true);
    const loaded = createSaves(createStorage(local, null)).load('auto');
    expect(loaded?.state.scenario).toEqual(s.scenario);
    expect(hashState(loaded!.state)).toBe(hashState(s));
    // Der geladene Stand spielt sich weiter wie der laufende.
    const t = loaded!.state;
    days(s, 20);
    days(t, 20);
    expect(hashState(t)).toBe(hashState(s));
    expect(chapterOf(t)?.id).toBe('c2');
  });
});

describe('Ziele', () => {
  it('skaliert Zielwerte mit der Zahl der Menschen', () => {
    const c1 = chapter('c1').goals[0];
    expect([1, 2, 3].map((h) => goalTarget(c1, h))).toEqual([c1.n, c1.coop![0], c1.coop![1]]);
    const data = chapter('c2').goals.find((g) => g.id === 'data')!;
    expect(goalTarget(data, 2) - goalTarget(data, 1)).toBe(data.per);
    // Das Bündnis zählt, was es gemeinsam hält.
    const s = play('c1', 5, 2);
    const [a, b] = s.humans;
    const free = s.sectors.find((x) => !x.hq && !sideHolds(s, x, a))!;
    const before = goal(s, 'expand').n;
    for (const f of FACTION_IDS) free.influence[f] = 0;
    free.influence[a] = 26;
    free.influence[b] = 26;
    days(s, 1);
    expect(goal(s, 'expand').n).toBe(before + 1);
    expect(winTargetOf(s, a)).toBe(goalTarget(c1, 2));
  });

  it('sectors: gewinnt, sobald die Fläche steht; Nebenziele zählen für die Wertung', () => {
    const s = play('c1');
    const need = goalTarget(chapter('c1').goals[0], 1);
    const mine = s.sectors.filter((x) => !x.hq || x.hq === 'dyna').slice(0, need);
    for (const sec of mine.slice(0, need - 1)) give(s, sec.id);
    days(s, 1);
    expect(goal(s, 'expand')).toMatchObject({ n: need - 1, done: false });
    expect(s.result).toBeNull();
    give(s, mine[need - 1].id);
    days(s, 1);
    expect(s.result).toMatchObject({ reason: 'dominion', winner: 'dyna', scenario: 'won' });
    expect(outcomeOf(s, 'dyna')).toBe('dominion');
    expect(chapterCleared(s)).toBe(true);
    expect(sideGoalsDone(s)).toEqual({ done: 2, total: 2 });
    expect(chapterStars(s)).toBe(3);
    // Auf „leicht“ gibt es höchstens zwei Sterne; ein verfehltes Nebenziel kostet einen.
    expect(chapterStars({ ...s, difficulty: 'leicht' })).toBe(2);
    const hot = JSON.parse(JSON.stringify(s)) as GameState;
    hot.scenario!.goals.find((g) => g.id === 'quiet')!.done = false;
    expect(chapterStars(hot)).toBe(2);
  });

  it('hold: zählt nur die Tage, an denen der Sektor gehalten wird, und bleibt dann erfüllt', () => {
    const s = play('c2');
    const bore = mapOf(s.map).borehole;
    days(s, 3);
    expect(goal(s, 'bore').n).toBe(0);
    give(s, bore);
    days(s, 5);
    expect(goal(s, 'bore').n).toBe(5);
    sectorById(s, bore).influence.dyna = 10;
    days(s, 4);
    expect(goal(s, 'bore').n).toBe(5);
    give(s, bore);
    goal(s, 'bore').n = goalTarget(chapter('c2').goals[0], 1) - 1;
    days(s, 1);
    expect(s.result?.scenario).toBe('won');
  });

  it('credits und heatMax, noRaid: Rücklage als Zustand, Razzia als endgültiger Makel', () => {
    const s = play('c3');
    const need = goalTarget(chapter('c3').goals[0], 1);
    for (const sec of s.sectors.filter((x) => !x.hq).slice(0, 5)) give(s, sec.id);
    s.corps.dyna.credits = need + 2000;
    s.corps.dyna.stats.raids = 1;
    s.corps.dyna.heat = 80;
    days(s, 1);
    expect(s.result?.scenario).toBe('won');
    expect(goal(s, 'noraid')).toMatchObject({ failed: true, done: false });
    expect(goal(s, 'cool').done).toBe(false);
    expect(chapterStars(s)).toBe(1);
  });

  it('absorb: nur die eigene Übernahme zählt, und kein KI-Konzern nimmt den Menschen das Ziel weg', () => {
    const win = play('c4');
    const foe = chapter('c4').foe;
    give(win, hqOf(win, foe).id, 70);
    days(win, 1);
    expect(win.corps[foe].alive).toBe(false);
    expect(win.result).toMatchObject({ scenario: 'won', winner: 'dyna' });

    // Solo: Ein dritter Konzern hält das Hauptquartier des Ziels weit über der Schwelle – und schluckt es nicht.
    const kept = play('c4');
    const hq = hqOf(kept, foe);
    expect(scenarioReserves(kept, foe)).toBe(true);
    expect(scenarioReserves(kept, 'helix')).toBe(false);
    for (let d = 0; d < 5; d++) {
      for (const f of FACTION_IDS) hq.influence[f] = 0;
      hq.influence.helix = 85;
      days(kept, 1);
      expect(kept.corps[foe].alive, `Tag ${kept.day}`).toBe(true);
      expect(kept.result).toBeNull();
    }
    expect(goal(kept, 'tender')).toMatchObject({ done: false, failed: false });
    checkState(kept);
    // Die Regel ist deterministisch und hängt nur am Spielstand.
    const twin = play('c4');
    for (let d = 0; d < 5; d++) {
      const h = hqOf(twin, foe);
      for (const f of FACTION_IDS) h.influence[f] = 0;
      h.influence.helix = 85;
      days(twin, 1);
    }
    expect(hashState(twin)).toBe(hashState(kept));
    // Das Kapitel bleibt lösbar: Der Mensch nimmt das Hauptquartier und schluckt das Ziel selbst.
    give(kept, hq.id, 70);
    days(kept, 1);
    expect(kept.corps[foe].fate).toMatchObject({ kind: 'takeover', by: 'dyna' });
    expect(kept.result?.scenario).toBe('won');

    // Die Menschen selbst und andere KI-Konzerne schützt die Regel nicht: Helix schluckt Meridian wie gewohnt.
    const other = play('c4');
    const mer = hqOf(other, 'meridian');
    for (const f of FACTION_IDS) mer.influence[f] = 0;
    mer.influence.helix = 70;
    days(other, 1);
    expect(other.corps.meridian.fate).toMatchObject({ kind: 'takeover', by: 'helix' });
    expect(other.result).toBeNull();
    // Kapitel ohne ein solches Ziel und freie Partien kennen die Regel nicht.
    const c3 = play('c3');
    expect(scenarioReserves(c3, chapter('c3').foe)).toBe(false);
    const c3hq = hqOf(c3, chapter('c3').foe);
    for (const f of FACTION_IDS) c3hq.influence[f] = 0;
    c3hq.influence.helix = 70;
    days(c3, 1);
    expect(c3.corps[chapter('c3').foe].alive).toBe(false);
    expect(scenarioReserves(createGame(1, 'normal', { humans: ['dyna'] }), 'ostrava')).toBe(false);

    // Koop: Das Kartell schluckt sein eigenes Mitglied nicht; jeder Mensch im Bündnis darf es, auch gemeinsam.
    const coop = play('c4', 9, 2);
    const [a, b] = coop.humans;
    const chq = hqOf(coop, foe);
    const cartelMate = FACTION_IDS.find((f) => f !== foe && !coop.humans.includes(f))!;
    for (const f of FACTION_IDS) chq.influence[f] = 0;
    chq.influence[cartelMate] = 90;
    days(coop, 1);
    expect(coop.corps[foe].alive).toBe(true);
    expect(coop.result).toBeNull();
    for (const f of FACTION_IDS) chq.influence[f] = 0;
    chq.influence[a] = 30;
    chq.influence[b] = 40;
    days(coop, 1);
    expect(coop.corps[foe].fate).toMatchObject({ kind: 'takeover', by: b });
    expect(coop.result).toMatchObject({ scenario: 'won', alliance: 'won' });

    // Schiede das Ziel doch auf anderem Weg aus, wäre das Kapitel verloren (Rückfallebene der Auswertung).
    const lose = play('c4');
    lose.corps[foe].alive = false;
    lose.corps[foe].fate = { kind: 'takeover', day: lose.day, by: 'helix' };
    days(lose, 1);
    expect(lose.result?.scenario).toBe('lost');
    expect(lose.scenario!.cause).toBe('goal.absorb');
  });

  it('survive und resMax: durchhalten, ohne die Schwelle zu reißen', () => {
    const ok = play('c5');
    const until = goalTarget(chapter('c5').goals[0], 1);
    ok.day = until - 2;
    ok.resonance = 30;
    days(ok, 3);
    expect(ok.result?.scenario).toBe('won');
    expect(ok.day).toBe(until);

    const loud = play('c5');
    loud.resonance = goalTarget(chapter('c5').goals[1], 1) + 1;
    days(loud, 1);
    expect(loud.result).toMatchObject({ scenario: 'lost', reason: 'deadline' });
    expect(loud.scenario!.cause).toBe('goal.resMax');
    expect(opAvailable(loud, 'dampen')).toBe(true);
  });

  it('band: zählt nur im Band und nur, solange der Sektor gehalten wird', () => {
    const s = play('c6');
    const bore = mapOf(s.map).borehole;
    s.resonance = 50;
    days(s, 2);
    expect(goal(s, 'sample').n).toBe(0);
    give(s, bore);
    s.resonance = 50;
    days(s, 1);
    expect(goal(s, 'sample').n).toBe(1);
    s.resonance = 20;
    days(s, 1);
    expect(goal(s, 'sample').n).toBe(1);
    s.resonance = 66;
    days(s, 1);
    expect(goal(s, 'sample').n).toBe(1);
  });

  it('quiet und foeMax: stille Sektoren öffnen, den Treuhänder kleinhalten', () => {
    const s = play('c7');
    expect(goal(s, 'reopen').n).toBeGreaterThanOrEqual(5);
    expect(s.resonance).toBeGreaterThan(30);
    for (const sec of s.sectors) sec.stillness = 0;
    const need = goalTarget(chapter('c7').goals[1], 1);
    for (const sec of s.sectors.filter((x) => !x.hq).slice(0, need)) give(s, sec.id);
    days(s, 1);
    expect(s.result?.scenario).toBe('won');
    expect(goal(s, 'custodian').done).toBe(controlledCount(s, 'meridian') <= 3);
  });

  it('verliert an der Frist, am Sektorziel der Rivalen, mit dem letzten Menschen', () => {
    const late = play('c1');
    late.day = chapter('c1').deadline;
    days(late, 1);
    expect(late.result).toMatchObject({ scenario: 'lost', reason: 'deadline', winner: expect.any(String) });
    expect(late.scenario!.cause).toBe('deadline');
    expect(outcomeOf(late, 'dyna')).toBe('deadline');
    expect(chapterCleared(late)).toBe(false);
    expect(chapterStars(late)).toBe(0);

    const rival = play('c2');
    const target = scenarioTarget(rival, 'meridian', 0, true);
    for (const sec of rival.sectors.filter((x) => x.hq !== 'dyna' && x.hq !== 'helix' && x.hq !== 'ostrava').slice(0, target)) {
      for (const f of FACTION_IDS) sec.influence[f] = 0;
      sec.influence.meridian = 80;
    }
    days(rival, 1);
    expect(rival.result).toMatchObject({ scenario: 'lost', reason: 'dominion', winner: 'meridian' });
    expect(rival.scenario!.cause).toBe('rival');
    // Kapitel 1 kennt kein Sektorziel der Rivalen.
    expect(scenarioTarget(play('c1'), 'meridian', 0, true)).toBeGreaterThan(18);

    const gone = play('c3');
    const home = hqOf(gone, 'dyna');
    for (const f of FACTION_IDS) home.influence[f] = 0;
    home.influence.ostrava = 75;
    days(gone, 1);
    expect(gone.result).toMatchObject({ scenario: 'lost', reason: 'eliminated' });
    expect(gone.scenario!.cause).toBe('eliminated');
  });

  it('im Koop gehört der Ausgang dem Bündnis, und ein Gefallener gewinnt mit', () => {
    const s = play('c2', 11, 2);
    const [a, b] = s.humans;
    give(s, mapOf(s.map).borehole);
    goal(s, 'bore').n = goalTarget(chapter('c2').goals[0], 2) - 1;
    s.corps[b].alive = false;
    s.corps[b].fate = { kind: 'takeover', day: 3, by: 'helix' };
    days(s, 1);
    expect(s.result).toMatchObject({ scenario: 'won', alliance: 'won', winner: a });
    expect(outcomeOf(s, b)).toBe('dominion');
  });

  it('Finale: die Konvergenz ist ein Ende, in den anderen Kapiteln eine Niederlage', () => {
    const fin = play('c8');
    fin.resonance = 100;
    days(fin, 1);
    expect(fin.result).toMatchObject({ reason: 'convergence', scenario: 'lost' });
    expect(chapterCleared(fin)).toBe(true);
    expect(endingOfRun(fin)).toBe('c');
    expect(chapterStars(fin)).toBe(1);
    const mid = play('c6');
    mid.resonance = 100;
    days(mid, 1);
    expect(chapterCleared(mid)).toBe(false);
    expect(endingOfRun(mid)).toBeNull();
  });
});

describe('Einschnitte und Ereignisse', () => {
  it('führt jedes Ereignis der Kampagne im Ereignissystem, nie im Zufallstopf', () => {
    expect(CAMPAIGN_STORY.length).toBe(12);
    for (const e of CAMPAIGN_STORY) {
      expect(STORY_BY_ID[e.id]).toBe(e);
      expect(STORY.includes(e)).toBe(false);
      expect(e.choices.length).toBeGreaterThanOrEqual(2);
      // Die erste Wahl ist immer möglich: Sie gilt im Mehrspieler, wenn die Frist verstreicht.
      expect(e.choices[0].can, e.id).toBeUndefined();
    }
    // Kein Ereignis der Kampagne taucht je in einer freien Partie auf.
    const s = createGame(99, 'normal', { humans: ['dyna'] });
    const ctx = storyCtx(s, 'dyna');
    for (const e of CAMPAIGN_STORY) expect(e.cond!(ctx)).toBe(false);
  });

  it('legt die Ereignisse zur rechten Zeit vor und zählt offene Posten', () => {
    const s = play('c1');
    days(s, 5);
    expect(s.corps.dyna.pendingEvent).toBeNull();
    tickDay(s);
    expect(s.corps.dyna.pendingEvent).toMatchObject({ id: 'cx_letter', deadline: null });
    expect(applyCommand(s, { type: 'event', corp: 'dyna', event: 'cx_letter', choice: 0 })).toBe(true);
    expect(s.scenario!.flags['ev.cx_letter']).toBe(1);
    expect(s.corps.dyna.seenEvents).toContain('borehole');
    s.day = 39;
    tickDay(s);
    expect(s.corps.dyna.pendingEvent?.id).toBe('cx_core');
    const before = s.resonance;
    expect(applyCommand(s, { type: 'event', corp: 'dyna', event: 'cx_core', choice: 2 })).toBe(true);
    expect(s.scenario!.flags.debt).toBe(1);
    expect(s.resonance).toBeGreaterThan(before);
    expect(chapterDebt(s)).toBe(1);
    // Wer am Ende zu laut ist, bekommt einen Posten dazu.
    s.resonance = chapter('c1').debtResonance;
    expect(chapterDebt(s)).toBe(2);
  });

  it('im Koop bekommt jeder Mensch das Ereignis, mit Frist, und teilt sich den Posten', () => {
    const s = play('c1', 3, 2);
    days(s, 6);
    for (const h of s.humans) expect(s.corps[h].pendingEvent).toMatchObject({ id: 'cx_letter', deadline: expect.any(Number) });
    // Ohne Antwort entscheidet der Vorstand nach der Frist selbst: mit der ersten Wahl.
    days(s, 8);
    for (const h of s.humans) expect(s.corps[h].pendingEvent).toBeNull();
    expect(s.scenario!.flags['ev.cx_letter']).toBe(2);
    s.day = 39;
    tickDay(s);
    applyCommand(s, { type: 'event', corp: s.humans[0], event: 'cx_core', choice: 2 });
    expect(s.scenario!.flags.debt).toBe(0.5);
  });

  it('kündigt Vorstöße an, und eine Absicherung fängt die Hälfte ab', () => {
    const open = play('c2', 21);
    const shut = play('c2', 21);
    for (const s of [open, shut]) {
      give(s, mapOf(s.map).borehole, 90);
      s.day = 33;
    }
    const sec = sectorById(shut, mapOf(shut.map).borehole);
    sec.shield = 30;
    sec.shieldBy = 'dyna';
    days(open, 1);
    expect(open.log.some((e) => e.key === 'campaign.log.c2.warn')).toBe(true);
    for (const s of [open, shut]) {
      s.day = 39;
      give(s, mapOf(s.map).borehole, 90);
      days(s, 1);
    }
    const lossOpen = 90 - sectorById(open, mapOf(open.map).borehole).influence.dyna;
    const lossShut = 90 - sec.influence.dyna;
    expect(lossOpen).toBeGreaterThan(20);
    expect(lossShut).toBeLessThan(lossOpen * 0.7);
  });

  it('der Pakt ist eine Entscheidung mit Folgen in den späteren Kapiteln', () => {
    const s = play('c5');
    s.day = 99;
    tickDay(s);
    expect(s.corps.dyna.pendingEvent?.id).toBe('cx_pact');
    expect(applyCommand(s, { type: 'event', corp: 'dyna', event: 'cx_pact', choice: 2 })).toBe(true);
    expect(s.scenario!.flags.pact).toBe(1);
    expect(s.scenario!.flags.debt).toBe(2);
    for (const f of FACTION_IDS) if (f !== 'dyna') expect(s.corps[f].truce.dyna).toBe(80);
    // Tiefenhorchen und Dämpferfelder stehen immer; mit Pakt kommen die Stimmgabeln und ein lauterer Anfang hinzu.
    const pact = play('c6', 7, 1, { pact: true });
    const free = play('c6', 7, 1, { pact: false });
    expect(pact.corps.dyna.directives).toEqual(expect.arrayContaining(['deeplisten', 'dampers', 'choir']));
    expect(free.corps.dyna.directives).not.toContain('choir');
    expect(free.corps.dyna.directives).toEqual(expect.arrayContaining(['deeplisten', 'dampers']));
    expect(pact.resonance).toBeGreaterThan(free.resonance);
    expect(pact.scenario!.pact).toBe(true);
    // Was bei Kapitelbeginn schon übertönt ist, meldet sich nicht noch einmal als Schwellenereignis.
    expect(play('c8').corps.dyna.seenEvents).toContain('res25');
    expect(play('c1').corps.dyna.seenEvents).not.toContain('res25');
  });

  it('Finale: die letzte offene Position entscheidet das Ende, und offene Posten verbauen die Verweigerung', () => {
    const run = (carryDebt: number, choice: number): GameState => {
      const s = play('c8', 5, 1, { debt: carryDebt });
      give(s, mapOf(s.map).borehole);
      goal(s, 'bore').n = goalTarget(chapter('c8').goals[0], 1) - 1;
      tickDay(s);
      expect(goal(s, 'bore').done).toBe(true);
      expect(s.result).toBeNull();
      give(s, mapOf(s.map).borehole);
      tickDay(s);
      expect(s.corps.dyna.pendingEvent?.id).toBe('cx_final');
      applyCommand(s, { type: 'event', corp: 'dyna', event: 'cx_final', choice });
      return s;
    };
    const a = run(DEBT_LIMIT, 1);
    expect(a.result?.scenario).toBe('won');
    expect(endingOfRun(a)).toBe('a');
    expect(endingOfRun(run(0, 0))).toBe('b');
    expect(endingOfRun(run(0, 2))).toBe('c');
    // Zu viele offene Posten: Die Verweigerung ist nicht mehr wählbar, die Partie wartet weiter auf eine Antwort.
    const stuck = run(DEBT_LIMIT + 1, 1);
    expect(debtOf(stuck)).toBeGreaterThan(DEBT_LIMIT);
    expect(stuck.result).toBeNull();
    expect(stuck.corps.dyna.pendingEvent?.id).toBe('cx_final');
  });

  it('Finale im Koop: Es gilt die weitestgehende Unterschrift am Tisch', () => {
    const s = play('c8', 5, 2);
    const [a, b] = s.humans;
    give(s, mapOf(s.map).borehole);
    goal(s, 'bore').n = goalTarget(chapter('c8').goals[0], 2) - 1;
    days(s, 1);
    give(s, mapOf(s.map).borehole);
    days(s, 1);
    expect(s.corps[a].pendingEvent?.id).toBe('cx_final');
    expect(s.corps[b].pendingEvent?.id).toBe('cx_final');
    applyCommand(s, { type: 'event', corp: a, event: 'cx_final', choice: 1 });
    // Solange einer noch nicht entschieden hat, ist das Kapitel offen.
    expect(s.result).toBeNull();
    applyCommand(s, { type: 'event', corp: b, event: 'cx_final', choice: 2 });
    expect(s.result?.scenario).toBe('won');
    expect(endingOfRun(s)).toBe('c');
  });
});

describe('Fortschritt, Wertung und Übernahmen', () => {
  const won = (id: string, seed = 7, mut: (s: GameState) => void = () => undefined, humans = 1, carry = {}): GameState => {
    const s = play(id, seed, humans, carry);
    mut(s);
    s.result = { reason: 'dominion', winner: s.humans[0], day: s.day, placements: [...FACTION_IDS], scenario: 'won' };
    if (s.coop) s.result.alliance = 'won';
    for (const g of s.scenario!.goals) {
      g.done = true;
      g.failed = false;
    }
    return s;
  };
  const at = new Date('2026-11-14T12:00:00.000Z');

  it('schaltet Kapitel der Reihe nach frei', () => {
    expect(unlockedChapters(undefined).map((c) => c.id)).toEqual(['c1']);
    expect(nextChapter(undefined).id).toBe('c1');
    let p = newProfile();
    const r = finishCampaignRun(p, won('c1'), 'dyna', at)!;
    p = r.profile;
    expect(r).toMatchObject({ chapter: 'c1', cleared: true, stars: 3, bestBefore: 0, first: true, next: 'c2', ending: null });
    expect(unlockedChapters(p.campaign).map((c) => c.id)).toEqual(['c1', 'c2']);
    expect(nextChapter(p.campaign).id).toBe('c2');
    expect(chapterUnlocked(p.campaign, chapter('c3'))).toBe(false);
    expect(p.achievements.camp_first).toBe(at.toISOString());
    expect(r.newAchievements).toEqual(['camp_first']);
    // Firmenwert: je Stern und für den Vermerk; die Solo-Laufbahn bleibt unberührt.
    expect(r.pointsEarned).toBe(3 * 6 + 5);
    expect(p.points).toBe(r.pointsEarned);
    expect(p).toMatchObject({ runs: 0, wins: 0, bestScore: 0, history: [] });
    expect(p.coopRuns).toBeUndefined();
  });

  it('wertet jede Partie genau einmal und merkt sich den besten Abschluss', () => {
    const s = won('c1', 7, (x) => {
      x.day = 150;
    });
    const first = finishCampaignRun(newProfile(), s, 'dyna', at)!;
    expect(campaignRunPending(first.profile, s, 'dyna')).toBe(false);
    expect(finishCampaignRun(first.profile, s, 'dyna', at)).toBeNull();
    // Ein schlechterer zweiter Abschluss senkt weder Sterne noch Bestzeit, bringt aber auch keinen Firmenwert.
    const worse = won('c1', 8, (x) => {
      x.day = 200;
      x.difficulty = 'leicht';
    });
    const second = finishCampaignRun(first.profile, worse, 'dyna', at)!;
    expect(second).toMatchObject({ stars: 2, bestBefore: 3, first: false, pointsEarned: 0 });
    expect(second.profile.campaign!.chapters.c1).toMatchObject({ stars: 3, day: 150, runs: 2, difficulty: 'normal' });
    // Ein verlorenes Kapitel hinterlässt nur den Merker.
    const lost = play('c2', 9);
    lost.day = 999;
    days(lost, 1);
    const third = finishCampaignRun(second.profile, lost, 'dyna', at)!;
    expect(third).toMatchObject({ cleared: false, stars: 0, pointsEarned: 0, next: null });
    expect(third.profile.campaign!.chapters.c2).toBeUndefined();
    expect(finishCampaignRun(third.profile, lost, 'dyna', at)).toBeNull();
    // Wer danach einen älteren Stand lädt und das Kapitel doch besteht, wird gewertet – auch wenn es am selben Tag endet.
    const late = won('c2', 9, (x) => {
      x.day = lost.result!.day;
    });
    expect(late.result!.day).toBe(lost.result!.day);
    const fourth = finishCampaignRun(third.profile, late, 'dyna', at)!;
    expect(fourth).toMatchObject({ cleared: true, first: true });
    expect(finishCampaignRun(fourth.profile, late, 'dyna', at)).toBeNull();
    // Freie Partien gehen dieses Modul nichts an.
    const free = createGame(1, 'normal', { humans: ['dyna'] });
    free.result = { reason: 'dominion', winner: 'dyna', day: 5, placements: [...FACTION_IDS] };
    expect(finishCampaignRun(newProfile(), free, 'dyna', at)).toBeNull();
  });

  it('trägt offene Posten, Pakt und Veteran ins nächste Kapitel', () => {
    let p = newProfile();
    p = finishCampaignRun(p, won('c1', 1, (s) => {
      s.scenario!.flags.debt = 1;
      s.corps.dyna.agents[0].level = 6;
      s.corps.dyna.agents[0].name = 'Mara Voss';
    }), 'dyna', at)!.profile;
    expect(p.campaign!.veteran).toMatchObject({ name: 'Mara Voss', level: VETERAN_MAX_LEVEL });
    expect(debtBefore(p.campaign, chapter('c2'))).toBe(1);
    const carry = carryFor(p.campaign, chapter('c2'), 'dyna');
    expect(carry).toMatchObject({ pact: false, debt: 1, veterans: { dyna: { name: 'Mara Voss' } } });
    // Kapitel 1 beginnt immer mit dem gewöhnlichen Stab.
    expect(carryFor(p.campaign, chapter('c1'), 'dyna').veterans).toBeUndefined();
    const s2 = createGame(5, 'normal', soloChapterSetup(p, chapter('c2'), 'normal', 'board'));
    expect(s2.scenario).toMatchObject({ id: 'c2', debt: 1, pact: false });
    const vet = s2.corps.dyna.agents.find((a) => a.name === 'Mara Voss')!;
    expect(vet.level).toBe(VETERAN_MAX_LEVEL);
    expect(s2.corps.dyna.agents.length).toBe(2);
    expect(new Set(s2.corps.dyna.agents.map((a) => a.id)).size).toBe(2);
    expect(s2.nextAgentId).toBeGreaterThan(Math.max(...s2.corps.dyna.agents.map((a) => a.id), ...s2.corps.dyna.recruits.map((a) => a.id)));
    checkState(s2);

    // Der Pakt wird in Kapitel 5 entschieden und gilt ab Kapitel 6; wer Kapitel 5 neu spielt, entscheidet neu.
    for (const id of ['c2', 'c3', 'c4']) p = finishCampaignRun(p, won(id), 'dyna', at)!.profile;
    p = finishCampaignRun(p, won('c5', 1, (s) => {
      s.scenario!.flags['ev.cx_pact'] = 1;
      s.scenario!.flags.pact = 1;
      s.scenario!.flags.debt = 2;
    }), 'dyna', at)!.profile;
    expect(p.campaign!.pact).toBe(true);
    expect(pactFor(p.campaign, chapter('c5'))).toBe(false);
    expect(pactFor(p.campaign, chapter('c6'))).toBe(true);
    expect(debtTotal(p.campaign)).toBe(3);
    expect(p.achievements.camp_turn).toBeDefined();
    const again = finishCampaignRun(p, won('c5', 2, (s) => {
      s.scenario!.flags['ev.cx_pact'] = 1;
    }), 'dyna', at)!.profile;
    expect(again.campaign!.pact).toBeUndefined();
    // Offene Posten folgen dem jüngsten Abschluss: Kapitel 5 ist jetzt sauber.
    expect(debtTotal(again.campaign)).toBe(1);
  });

  it('prüft, was als Veteran aus Profil oder Lobby kommt', () => {
    expect(sanitizeVeteran(null)).toBeNull();
    expect(sanitizeVeteran({ name: 'X', cls: 'hacker' })).toBeNull();
    expect(sanitizeVeteran({ name: '<b>', cls: 'ghost' })?.name).toBe('b');
    const v = sanitizeVeteran({ name: ' Zofia Rhee ', cls: 'wire', level: 99, stats: { stealth: 10, force: 10, net: 10, sway: 10 }, trait: 'gibt-es-nicht' })!;
    expect(v).toMatchObject({ name: 'Zofia Rhee', cls: 'wire', level: VETERAN_MAX_LEVEL });
    expect(v.trait).toBeUndefined();
    expect(v.stats.stealth + v.stats.force + v.stats.net + v.stats.sway).toBeLessThanOrEqual(20 + VETERAN_MAX_LEVEL * 2);
    expect(veteranOf(play('c1'), 'dyna')).toMatchObject({ level: 1 });
  });

  it('kennt drei Enden und vergibt die Vermerke der Kampagne', () => {
    let p = newProfile();
    for (const ch of CHAPTERS.slice(0, 7)) p = finishCampaignRun(p, won(ch.id), 'dyna', at)!.profile;
    expect(p.campaign!.endings).toEqual([]);
    const end = (final: number, mut: (s: GameState) => void = () => undefined): GameState => won('c8', 20 + final, (s) => {
      s.scenario!.flags.final = final;
      mut(s);
    }, 1, carryFor(p.campaign, chapter('c8'), 'dyna'));
    const b = finishCampaignRun(p, end(1), 'dyna', at)!;
    expect(b).toMatchObject({ ending: 'b', next: null });
    expect(b.newAchievements).toEqual(expect.arrayContaining(['camp_done', 'camp_end_b', 'camp_stars', 'camp_clean']));
    expect(b.pointsEarned).toBeGreaterThanOrEqual(40 + 20 + 10);
    const a = finishCampaignRun(b.profile, end(0, (s) => {
      s.difficulty = 'schwer';
    }), 'dyna', at)!;
    expect(a.ending).toBe('a');
    expect(a.newAchievements).toEqual(expect.arrayContaining(['camp_end_a', 'camp_hard']));
    const c = finishCampaignRun(a.profile, end(2), 'dyna', at)!;
    expect(c.profile.campaign!.endings).toEqual(['a', 'b', 'c']);
    expect(c.newAchievements).toEqual(['camp_end_c']);
    // Das erste Ende bringt den Zuschlag nur einmal.
    expect(c.pointsEarned).toBe(10);
    // Koop: Der Abschluss wird jedem Teilnehmer gutgeschrieben, auch dem, der das Kapitel selbst noch nicht hatte.
    const coop = won('c3', 3, () => undefined, 2);
    const guest = finishCampaignRun(newProfile(), coop, coop.humans[1], at)!;
    expect(guest.profile.campaign!.chapters.c3).toMatchObject({ coop: true, stars: 3 });
    expect(guest.newAchievements).toContain('camp_coop');
    expect(guest.profile.coopRuns).toBeUndefined();
    expect(chapterUnlocked(guest.profile.campaign, chapter('c4'))).toBe(true);
    expect(finishCampaignRun(newProfile(), coop, 'ostrava', at)).toBeNull();
  });

  it('führt eigene, eindeutige Kennungen für die Vermerke', () => {
    const ids = CAMPAIGN_ACHIEVEMENTS.map((x) => x.id);
    expect(ids.length).toBe(10);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) {
      expect(id).toMatch(/^camp_[a-z_]+$/);
      expect(ACHIEVEMENTS.some((x) => x.id === id)).toBe(false);
      expect(COOP_ACHIEVEMENTS.some((x) => x.id === id)).toBe(false);
    }
    for (const lang of ['en', 'de']) {
      setLang(lang);
      for (const x of CAMPAIGN_ACHIEVEMENTS) {
        expect(x.name).not.toContain('campaign.');
        expect(x.desc).not.toMatch(/campaign\.[a-z]|\{/);
      }
    }
    setLang('en');
  });

  it('übersteht das Profil: Speichern, Laden, kaputte Daten', () => {
    let p = newProfile();
    p = finishCampaignRun(p, won('c1', 1, (s) => {
      s.scenario!.flags.debt = 1;
    }), 'dyna', at)!.profile;
    const store = new MemoryStore();
    expect(saveProfile(p, store)).toBe(true);
    const back = loadProfile(store);
    expect(back).toEqual(p);
    expect(back.campaign!.chapters.c1).toMatchObject({ stars: 3, debt: 1, runs: 1 });
    // Ein Profil ohne Kampagne bleibt, wie es war.
    expect('campaign' in sanitizeProfile(JSON.parse(JSON.stringify(newProfile())))).toBe(false);
    // Unbrauchbares fällt weg, Brauchbares bleibt.
    const dirty = sanitizeCampaign({
      chapters: { c1: { stars: 99, day: -4, debt: 'viel', runs: 0 }, c9: { stars: 3 }, c2: 'kaputt' },
      pact: 'ja', veteran: { name: 'X', cls: 'ghost', level: 2, stats: {} }, endings: ['z', 'b', 'b'], last: 7,
    })!;
    expect(dirty.chapters).toEqual({ c1: { stars: 3, difficulty: 'normal', day: 0, debt: 0, runs: 1, date: '' } });
    expect(dirty.pact).toBeUndefined();
    expect(dirty.endings).toEqual(['b']);
    expect(dirty.veteran).toMatchObject({ name: 'X', level: 2 });
    expect(sanitizeCampaign('quatsch')).toBeUndefined();
    expect(sanitizeCampaign({})).toBeUndefined();
    const withJunk = sanitizeProfile({ ...(JSON.parse(JSON.stringify(p)) as Profile), campaign: 5 });
    expect(withJunk.campaign).toBeUndefined();
  });
});

describe('Koop-Kampagne: Aufbau aus den Startdaten der Lobby', () => {
  const player = (id: number, faction: string | null, setup: StartPlayer['setup'] = {}): StartPlayer => ({ id, name: `P${id + 1}`, faction, setup });
  const start = (players: StartPlayer[], setup: StartInfo['setup'], seed = 4242, localId = 0): StartInfo => ({ setup, seed, players, hostId: 0, localId, resumed: false });
  const vet = { name: 'Mara Voss', cls: 'suit', level: 9, stats: { stealth: 3, force: 2, net: 4, sway: 9 }, trait: '' };

  it('stellt das Kapitel des Hosts ein: Karte, Konzerne, Übernahmen', () => {
    const info = start(
      [player(0, 'dyna', { doctrine: 'board', veteran: vet }), player(1, 'helix', { veteran: { name: 'Bao Rhee', cls: 'ghost', level: 2, stats: {} } })],
      { difficulty: 'schwer', coop: true, campaign: 'c2', map: 'tide', shuffleHq: true, pact: true, debt: 2 },
    );
    const plan = planGame(info);
    // Helix ist in Kapitel 2 der Gegenspieler: Der zweite Spieler bekommt den ersten freien Konzern des Kapitels.
    expect(plan.players.map((p) => [p.id, p.corp])).toEqual([[0, 'dyna'], [1, 'ostrava']]);
    expect(plan).toMatchObject({ coop: true, map: 'world', shuffleHq: false, difficulty: 'schwer', humans: ['dyna', 'ostrava'], mandates: [], conditions: ['dataglut'] });
    expect(plan.scenario).toMatchObject({ id: 'c2', pact: true, debt: 2 });
    const s = createNetGame(plan);
    expect(s.scenario).toMatchObject({ id: 'c2', pact: true, debt: 2 });
    expect(s.coop).toBe(true);
    expect(s.corps.dyna.agents.find((a) => a.name === 'Mara Voss')?.level).toBe(VETERAN_MAX_LEVEL);
    expect(s.corps.ostrava.agents.some((a) => a.name === 'Bao Rhee')).toBe(true);
    // Jeder Rechner baut dieselbe Partie, in welcher Reihenfolge die Spieler auch ankommen.
    const other = createNetGame(planGame({ ...info, localId: 1, players: [...info.players].reverse() }));
    expect(hashState(other)).toBe(hashState(s));
    checkState(s);
  });

  it('zu dritt spielen alle drei Konzerne des Kapitels; zu viert oder ohne Kapitel ist es eine gewöhnliche Partie', () => {
    const three = planGame(start([player(0, 'meridian'), player(1, 'meridian'), player(2, null)], { campaign: 'c3', coop: true }));
    expect(three.humans).toEqual(chapterHumans(chapter('c3'), 3));
    expect(three.scenario?.id).toBe('c3');
    expect(three.mandates).toEqual(['scrutiny']);
    expect(createNetGame(three).scenario?.id).toBe('c3');
    const four = planGame(start([player(0, 'dyna'), player(1, 'helix'), player(2, 'ostrava'), player(3, 'meridian')], { campaign: 'c3', coop: true }));
    expect(four.scenario).toBeNull();
    expect(createNetGame(four).scenario).toBeUndefined();
    const none = planGame(start([player(0, 'dyna'), player(1, 'helix')], { campaign: 'c99', coop: true }));
    expect(none.scenario).toBeNull();
    expect(none.coop).toBe(true);
    // Kapitel 1: Der Veteran bleibt zu Hause.
    const first = planGame(start([player(0, 'dyna', { veteran: vet }), player(1, 'helix')], { campaign: 'c1' }));
    expect(first.scenario?.veterans).toEqual({});
  });
});

describe('Texte der Kampagne', () => {
  const required = (): string[] => {
    const keys: string[] = ['campaign.title', 'campaign.sub', 'campaign.menu', 'campaign.pitch'];
    for (const ch of CHAPTERS) {
      for (const k of ['title', 'teaser', 'focus', 'intro1', 'intro2', 'intro3', 'outro1', 'outro2']) keys.push(`campaign.ch.${ch.id}.${k}`);
      for (const g of ch.goals) keys.push(g.kind === 'resMax' || g.kind === 'quiet' ? `campaign.goal.${g.kind}.${g.side ? 'side' : 'main'}` : `campaign.goal.${g.kind}`);
    }
    for (const e of CAMPAIGN_STORY) {
      keys.push(`campaign.ev.${e.id}.title`, `campaign.ev.${e.id}.text`);
      e.choices.forEach((_c, i) => keys.push(`campaign.ev.${e.id}.c${i}.label`, `campaign.ev.${e.id}.c${i}.hint`, `campaign.ev.${e.id}.c${i}.result`));
    }
    for (const e of ['a', 'b', 'c']) keys.push(`campaign.end.${e}.title`, `campaign.end.${e}.text1`, `campaign.end.${e}.text2`, `campaign.end.${e}.text3`, `campaign.ui.ending.${e}`);
    for (const c of ['deadline', 'rival', 'eliminated', 'convergence', 'goal.absorb', 'goal.resMax', 'goal']) keys.push(`campaign.lost.${c}`);
    for (const a of CAMPAIGN_ACHIEVEMENTS) keys.push(`campaign.ach.${a.id}.name`, `campaign.ach.${a.id}.desc`);
    return keys;
  };

  it('hat jeden Text auf Englisch und Deutsch', () => {
    for (const lang of ['en', 'de']) {
      const dict = allKeys(lang);
      const missing = required().filter((k) => !dict[k]);
      expect(missing, lang).toEqual([]);
    }
    expect(CAMPAIGN_STORY_IDS.length).toBe(CAMPAIGN_STORY.length);
  });

  it('nennt im Englischen und Deutschen dieselben Schlüssel und Platzhalter', () => {
    const en = allKeys('en');
    const de = allKeys('de');
    const keys = (d: Record<string, string>): string[] => Object.keys(d).filter((k) => k.startsWith('campaign.')).sort();
    expect(keys(de)).toEqual(keys(en));
    const holes = (text: string): string => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');
    for (const k of keys(en)) expect(holes(de[k]), k).toBe(holes(en[k]));
  });

  it('zeigt Ereignisse und Protokoll eines gespielten Kapitels ohne rohe Schlüssel oder offene Platzhalter', () => {
    for (const lang of ['en', 'de']) {
      setLang(lang);
      for (const ch of CHAPTERS) {
        const s = createGame(42, 'normal', chapterSetup(ch, 1));
        const ctx = storyCtx(s, s.humans[0]);
        for (const e of CAMPAIGN_STORY) {
          const texts = [e.title(), e.text(ctx, null), ...e.choices.flatMap((c) => [c.label(), c.hint()])];
          for (const text of texts) expect(text, `${lang}/${e.id}`).not.toMatch(/campaign\.[a-z]|\{\w+\}/);
        }
      }
    }
    setLang('en');
  });
});

// ---------------------------------------------------------------------------------------------------------

describe('Balance der Kampagne', () => {
  const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;
  const SEEDS = Number(ENV.CAMPAIGN_SEEDS ?? 16);

  /**
   * Jedes Kapitel mit Testspielern auf „normal“, solo und zu zweit im Koop. Die Schranken sind bewusst weit:
   * Die Zahlen freier Partien können sich verschieben, und ein Kapitel soll dann nicht gleich als kaputt gelten.
   * Die genaue Tabelle (300 Startwerte je Feld) steht in docs/MULTIPLAYER.md, Abschnitt 2.10; CAMPAIGN_SEEDS=40 druckt sie
   * für solo und zu zweit mit weniger Startwerten neu.
   */
  it('jedes Kapitel ist solo und im Koop schaffbar, nicht geschenkt und im Zeitrahmen', { timeout: 600_000 }, () => {
    const rows: string[] = [];
    for (const ch of CHAPTERS) {
      for (const humans of [1, 2]) {
        const runs = [...Array(SEEDS).keys()].map((i) => runFacts(playChapter(ch, 1000 + i * 77, humans).s));
        const wins = runs.filter((r) => r.won);
        const rate = wins.length / runs.length;
        const day = median(wins.map((r) => r.day));
        rows.push(`${ch.id} ${humans === 1 ? 'solo' : 'koop'}  ${String(Math.round(rate * 100)).padStart(3)} %  Tag ${day}  (${runs.map((r) => r.cause).filter((c) => c !== 'won').sort().join(', ')})`);
        // Jede Partie findet ein Ende, spätestens kurz nach der Frist.
        for (const r of runs) expect(r.cause, `${ch.id}/${humans}`).not.toBe('open');
        expect(rate, `${ch.id}/${humans} Siegquote`).toBeGreaterThanOrEqual(0.25);
        // Zu zweit fällt die Bastion in Kapitel 4 schneller als allein; alles andere liegt deutlich darüber.
        expect(day, `${ch.id}/${humans} Länge`).toBeGreaterThanOrEqual(70);
        expect(day, `${ch.id}/${humans} Länge`).toBeLessThanOrEqual(400);
      }
    }
    if (ENV.CAMPAIGN_SEEDS) console.log(rows.join('\n'));
  });

  it('bleibt auf „leicht“ machbar und auf „schwer“ nicht aussichtslos', { timeout: 600_000 }, () => {
    for (const ch of CHAPTERS) {
      const easy = [...Array(10).keys()].filter((i) => runFacts(playChapter(ch, 3000 + i * 13, 1, 'leicht').s).won).length;
      expect(easy, `${ch.id} leicht`).toBeGreaterThanOrEqual(4);
    }
    let hard = 0;
    for (const ch of CHAPTERS) for (let i = 0; i < 10; i++) if (runFacts(playChapter(ch, 5000 + i * 13, 1, 'schwer').s).won) hard++;
    expect(hard).toBeGreaterThanOrEqual(8);
  });

  it('zu dritt im Koop findet jedes Kapitel ein Ende und bleibt gewinnbar', { timeout: 600_000 }, () => {
    for (const ch of CHAPTERS) {
      const runs = [...Array(10).keys()].map((i) => runFacts(playChapter(ch, 7000 + i * 31, 3).s));
      for (const r of runs) expect(r.cause, ch.id).not.toBe('open');
      expect(runs.filter((r) => r.won).length, `${ch.id} zu dritt`).toBeGreaterThanOrEqual(2);
    }
  });
});
