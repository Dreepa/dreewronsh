import { afterEach, describe, expect, it } from 'vitest';
import { rand } from '../src/engine/rng';
import { controlledCount } from '../src/game/core';
import { FACTION_IDS, HQ, RIVAL_IDS, WIN_SECTORS } from '../src/game/data';
import {
  absorbedRivals, achievementById, achievementText, ACHIEVEMENTS, affordable, dailyKey, dailyMap, dailyRun, dailySeed, dailySetup,
  DIFFICULTY_SCORE, endingOf, ENDINGS, finishRun, isUnlocked, LIMITS, loadProfile, mandateBonus, newProfile, pointsFor,
  PROFILE_KEY, rankFor, RANKS, sanitizeProfile, sanitizeSetup, saveProfile, SCORE, scoreRun, setupOf, unlock, unlockCost,
  UNLOCKABLES,
} from '../src/game/legacy';
import type { Profile, RunCounters, RunSetup, StorageLike } from '../src/game/legacy';
import { conditionById, conditionsCompatible, doctrineById, DOCTRINES, mandateById, MANDATES } from '../src/game/modifiers';
import type { DoctrineId, MandateId } from '../src/game/modifiers';
import { createGame, resolveEvent, tickDay } from '../src/game/sim';
import { STORY_BY_ID } from '../src/game/story';
import type { Difficulty, EndReason, FactionId, GameState } from '../src/game/types';
import { allKeys, setLang } from '../src/i18n';

const LANGS = ['en', 'de'] as const;
const placeholders = (text: string): string[] => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
const nsKeys = (lang: string, ns: string): string[] => Object.keys(allKeys(lang)).filter((k) => k.startsWith(`${ns}.`)).sort();

const BOARD: RunSetup = { doctrine: 'board', mandates: [], conditions: [], difficulty: 'normal' };
const setup = (over: Partial<RunSetup> = {}): RunSetup => ({ ...BOARD, ...over });

interface EndOpts {
  outcome: string | null;
  day?: number;
  /** Zahl der Sektoren, die wir kontrollieren (das Hauptquartier zuerst). */
  sectors?: number;
  lost?: number;
  /** Zahl der Sektoren mit voller Stille. */
  silent?: number;
  difficulty?: Difficulty;
  seed?: number;
  /** Ausgeschiedene Rivalen. */
  dead?: number;
  counters?: RunCounters;
}

/**
 * Setzt den Ausgang einer Solopartie so, wie die Simulation ihn hinterlässt: das Ergebnis der Partie
 * und, wo der Spieler ausgeschieden ist, dessen Schicksal.
 */
function setOutcome(s: GameState, outcome: string | null): void {
  const me = s.corps.dyna;
  const others = FACTION_IDS.filter((f) => f !== 'dyna');
  const end = (reason: EndReason, winner: FactionId | null): void => {
    s.result = { reason, winner, day: s.day, placements: winner ? [winner, ...FACTION_IDS.filter((f) => f !== winner)] : [...FACTION_IDS] };
  };
  s.result = null;
  me.fate = null;
  me.alive = true;
  switch (outcome) {
    case 'dominion':
      return end('dominion', 'dyna');
    case 'convergence':
      return end('convergence', null);
    case 'deadline':
      return end('deadline', null);
    case 'bankrupt':
    case 'takeover':
      me.alive = false;
      me.fate = { kind: outcome, day: s.day, by: outcome === 'takeover' ? others[0] : null };
      return end('eliminated', others[0]);
    default:
      // Unbekannter oder kein Ausgang: Die Partie gilt als offen.
  }
}

/** Ein erfundener Endstand auf Grundlage eines echten Spielstands. */
function endState(o: EndOpts): GameState {
  const s = createGame(o.seed ?? 1, o.difficulty ?? 'normal');
  const n = o.sectors ?? 1;
  s.sectors.forEach((sec, i) => {
    sec.influence = { dyna: i < n ? 60 : 0, helix: 0, ostrava: 0, meridian: 0 };
    sec.stillness = i < (o.silent ?? 0) ? 100 : 0;
  });
  RIVAL_IDS.forEach((r, i) => {
    s.corps[r].alive = i >= (o.dead ?? 0);
  });
  s.day = o.day ?? 400;
  s.corps.dyna.stats.agentsLost = o.lost ?? 0;
  s.corps.dyna.stats.opsOk = 120;
  s.corps.dyna.stats.opsFail = 30;
  setOutcome(s, o.outcome);
  if (o.outcome === 'convergence') s.resonance = 100;
  // Ohne Angabe gilt der Endstand als nicht mitgezählt (wie ein Spielstand, der die Zähler nicht führt):
  // So bleibt geprüft, dass ohne Zähler nichts geraten wird. createGame selbst legt sie mit null an.
  const stats = s.corps.dyna.stats as Partial<typeof s.corps.dyna.stats>;
  delete stats.opsStarted;
  delete stats.raids;
  delete stats.rivalsAbsorbed;
  if (o.counters) Object.assign(s.corps.dyna.stats, o.counters);
  return s;
}

const win = (o: Partial<EndOpts> = {}): GameState => endState({ outcome: 'dominion', sectors: WIN_SECTORS, ...o });

/**
 * Lässt einen erfundenen Endstand wie eine gewöhnlich gespielte Partie aussehen: voller Stab,
 * einige Direktiven, mittlere Aufmerksamkeit. Ohne das erfüllt ein frischer Spielstand nebenbei
 * Vermerke (kleiner Stab, keine Direktiven, saubere Bücher), die im Alltag selten sind.
 */
function lived(s: GameState, listening = false): GameState {
  s.corps.dyna.heat = 45;
  s.corps.dyna.credits = 2500;
  s.corps.dyna.directives = ['shellcos', 'blackclinic', 'academy', 'ghostnet'];
  if (listening) {
    s.corps.dyna.directives.push('deeplisten');
    s.resonance = Math.max(s.resonance, 20);
    s.sectors[3].stillness = 25;
  }
  while (s.corps.dyna.agents.length < 6) s.corps.dyna.agents.push({ ...s.corps.dyna.agents[0], id: s.nextAgentId++, stats: { ...s.corps.dyna.agents[0].stats } });
  s.corps.dyna.agents.forEach((a, i) => {
    a.level = 3 + (i % 2);
    a.strain = 30;
  });
  return s;
}

/** Spielt eine echte Partie ohne Zutun des Spielers, bis sie endet oder die Tage aus sind. */
function idleGame(seed: number, days: number): GameState {
  const s = createGame(seed);
  for (let d = 0; d < days && !s.result; d++) {
    const p = s.corps.dyna.pendingEvent;
    if (p) {
      const e = STORY_BY_ID[p.id];
      for (let i = 0; i < e.choices.length && s.corps.dyna.pendingEvent; i++) resolveEvent(s, 'dyna', i);
    }
    tickDay(s);
  }
  return s;
}

class MemoryStorage implements StorageLike {
  data = new Map<string, string>();
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
}

afterEach(() => setLang('en'));

describe('Wertung', () => {
  it('rechnet nachvollziehbar: Punktzeilen mal Faktoren', () => {
    const cases: [GameState, RunSetup][] = [
      [win({ day: 350 }), BOARD],
      [win({ day: 900, lost: 5, difficulty: 'schwer' }), setup({ difficulty: 'schwer', mandates: ['austerity', 'cartel'] })],
      [endState({ outcome: 'convergence', sectors: 6, silent: 5 }), setup({ difficulty: 'leicht' })],
      [endState({ outcome: 'takeover', sectors: 2, day: 500 }), BOARD],
      [endState({ outcome: 'bankrupt', sectors: 0, day: 80 }), BOARD],
      [endState({ outcome: 'deadline', sectors: 9, day: 420 }), setup({ mandates: ['deadline'] })],
      [createGame(4), BOARD],
    ];
    for (const [s, st] of cases) {
      const r = scoreRun(s, st);
      let base = 0;
      let mult = 1;
      for (const line of r.breakdown) {
        expect(Number.isFinite(line.value)).toBe(true);
        expect(line.value).toBeGreaterThanOrEqual(0);
        if (line.kind === 'points') base += line.value;
        else mult *= line.value;
        for (const lang of LANGS) expect(allKeys(lang)[line.label], `${lang}: ${line.label}`).toBeTruthy();
      }
      expect(r.base).toBe(base);
      expect(r.multiplier).toBeCloseTo(mult, 9);
      expect(r.score).toBe(Math.round(base * mult));
      expect(r.rank).toBe(rankFor(r.score));
      expect(Number.isInteger(r.score)).toBe(true);
    }
  });

  it('belohnt Tempo, Sektoren, geschluckte Rivalen und geschontes Personal', () => {
    const score = (o: Partial<EndOpts>, st: RunSetup = BOARD): number => scoreRun(win(o), st).score;
    expect(score({ day: 300 })).toBeGreaterThan(score({ day: 400 }));
    expect(score({ day: 400 })).toBeGreaterThan(score({ day: 500 }));
    // Jenseits des Richtwerts gibt es nichts mehr, aber auch keinen Abzug.
    expect(score({ day: 700 })).toBe(score({ day: 1100 }));
    expect(score({ day: 10 })).toBe(score({ day: 100 }));
    expect(score({ sectors: 13 })).toBeGreaterThan(score({ sectors: 11 }));
    expect(score({ lost: 0 })).toBeGreaterThan(score({ lost: 1 }));
    expect(score({ lost: 1 })).toBeGreaterThan(score({ lost: 2 }));
    expect(score({ lost: 9 })).toBe(score({ lost: 3 }));
    expect(score({ counters: { rivalsAbsorbed: 2 } })).toBeGreaterThan(score({ counters: { rivalsAbsorbed: 1 } }));
    expect(score({ counters: { rivalsAbsorbed: 1 } })).toBeGreaterThan(score({ counters: { rivalsAbsorbed: 0 } }));
    let last = -1;
    for (let day = 900; day >= 100; day -= 50) {
      const v = score({ day });
      expect(v).toBeGreaterThanOrEqual(last);
      last = v;
    }
  });

  it('vervielfacht mit Schwierigkeit und Auflagen', () => {
    const s = win({ day: 380 });
    const easy = scoreRun(s, setup({ difficulty: 'leicht' })).score;
    const normal = scoreRun(s, BOARD).score;
    const hard = scoreRun(s, setup({ difficulty: 'schwer' })).score;
    expect(easy).toBeLessThan(normal);
    expect(normal).toBeLessThan(hard);
    expect(DIFFICULTY_SCORE.normal).toBe(1);
    let last = normal;
    const stack: MandateId[] = [];
    for (const m of MANDATES) {
      stack.push(m.id);
      const v = scoreRun(s, setup({ mandates: [...stack] })).score;
      expect(v, m.id).toBeGreaterThan(last);
      last = v;
    }
    expect(mandateBonus(['austerity', 'austerity', 'nope'])).toBeCloseTo(mandateById('austerity')!.scoreBonus, 9);
    expect(scoreRun(s, setup({ mandates: ['austerity', 'austerity'] })).score).toBe(scoreRun(s, setup({ mandates: ['austerity'] })).score);
    expect(scoreRun(s, setup({ mandates: ['nope' as MandateId] })).score).toBe(normal);
    expect(scoreRun(s, setup({ difficulty: 'unbekannt' as Difficulty })).score).toBe(normal);
    const all = scoreRun(s, setup({ mandates: MANDATES.map((m) => m.id) }));
    expect(all.multiplier).toBeGreaterThan(2);
    expect(all.multiplier).toBeLessThan(4);
  });

  it('ordnet bei gleichem Brett Dominion vor Konvergenz vor Niederlage', () => {
    for (const sectors of [0, 3, 8, 11, 18]) {
      for (const silent of [0, 6, 18]) {
        for (const day of [50, 400, 2000]) {
          for (const lost of [0, 6]) {
            const o = { sectors, silent, day, lost };
            const dominion = scoreRun(endState({ ...o, outcome: 'dominion' }), BOARD).score;
            const convergence = scoreRun(endState({ ...o, outcome: 'convergence' }), BOARD).score;
            const label = JSON.stringify(o);
            expect(dominion, label).toBeGreaterThan(convergence);
            for (const outcome of ['takeover', 'bankrupt', 'deadline', null]) {
              expect(convergence, label).toBeGreaterThan(scoreRun(endState({ ...o, outcome }), BOARD).score);
            }
          }
        }
      }
    }
  });

  it('wertet die Konvergenz als eigenes Ende, nicht als Niederlage', () => {
    const conv = scoreRun(endState({ outcome: 'convergence', sectors: 6, silent: 5, day: 380, lost: 4 }), BOARD);
    const labels = conv.breakdown.map((l) => l.label);
    expect(labels).toContain('legacy.score.convergence');
    expect(labels).toContain('legacy.score.silent');
    expect(labels).not.toContain('legacy.score.speed');
    expect(labels).not.toContain('legacy.score.personnel');
    expect(labels).not.toContain('legacy.score.survival');
    // Stille zählt, verlorene Agenten nicht.
    const quieter = scoreRun(endState({ outcome: 'convergence', sectors: 6, silent: 8, day: 380, lost: 0 }), BOARD);
    expect(quieter.score).toBeGreaterThan(conv.score);
    expect(scoreRun(endState({ outcome: 'convergence', sectors: 6, silent: 5, day: 900, lost: 0 }), BOARD).score).toBe(conv.score);
    const loss = scoreRun(endState({ outcome: 'takeover', sectors: 6, day: 380 }), BOARD);
    expect(loss.breakdown.map((l) => l.label)).toContain('legacy.score.survival');
    expect(conv.score).toBeGreaterThan(loss.score);
    expect(endingOf(endState({ outcome: 'convergence' }))).toBe('convergence');
    expect(endingOf(endState({ outcome: 'deadline' }))).toBe('deadline');
    expect(endingOf(endState({ outcome: 'etwas neues' }))).toBe('open');
    expect(endingOf(createGame(1))).toBe('open');
  });

  it('zählt geschluckte Rivalen genau mit Zähler, sonst über deren Hauptquartier', () => {
    // Ohne Zähler: ausgeschieden und wir halten das Hauptquartier (helix sitzt in Sektor 13, ostrava in 2).
    expect(absorbedRivals(win({ dead: 2, sectors: 11 }))).toBe(1);
    expect(absorbedRivals(win({ dead: 3, sectors: 18 }))).toBe(3);
    expect(absorbedRivals(win({ dead: 0, sectors: 18 }))).toBe(0);
    expect(absorbedRivals(win({ dead: 3, sectors: 18, counters: { rivalsAbsorbed: 1 } }))).toBe(1);
    expect(absorbedRivals(win({ counters: { rivalsAbsorbed: 99 } }))).toBe(RIVAL_IDS.length);
  });

  it('hat sechs aufsteigende Einstufungen mit Texten in beiden Sprachen', () => {
    expect(RANKS).toHaveLength(6);
    expect(RANKS[0].min).toBe(0);
    for (let i = 1; i < RANKS.length; i++) expect(RANKS[i].min).toBeGreaterThan(RANKS[i - 1].min);
    RANKS.forEach((r, i) => {
      expect(r.index).toBe(i);
      expect(rankFor(r.min)).toBe(i);
      if (i > 0) expect(rankFor(r.min - 1)).toBe(i - 1);
      for (const lang of LANGS) {
        setLang(lang);
        expect(r.name).toBe(allKeys(lang)[`legacy.rank.${i}.name`]);
        expect(r.desc).toBe(allKeys(lang)[`legacy.rank.${i}.desc`]);
        expect(r.name.length).toBeGreaterThan(3);
      }
    });
    expect(rankFor(-5)).toBe(0);
    expect(rankFor(1e9)).toBe(5);
    // Ein gewöhnlicher Sieg auf „normal“ liegt in der oberen Mitte, nicht ganz oben.
    const usual = scoreRun(win({ day: 380 }), BOARD);
    expect(usual.rank).toBeGreaterThanOrEqual(2);
    expect(usual.rank).toBeLessThanOrEqual(3);
    expect(scoreRun(endState({ outcome: 'takeover', sectors: 2, day: 500 }), BOARD).rank).toBe(0);
  });
});

describe('Vermerke', () => {
  it('sind zahlreich, eindeutig und in beiden Sprachen vollständig beschriftet', () => {
    expect(ACHIEVEMENTS.length).toBeGreaterThanOrEqual(30);
    const ids = ACHIEVEMENTS.map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ACHIEVEMENTS.filter((a) => a.hidden).length).toBeGreaterThanOrEqual(5);
    for (const a of ACHIEVEMENTS) {
      expect(a.id).toMatch(/^[a-z0-9_]+$/);
      expect(a.points).toBeGreaterThan(0);
      expect(achievementById(a.id)).toBe(a);
      for (const lang of LANGS) {
        setLang(lang);
        const dict = allKeys(lang);
        expect(a.name, `${lang}: ${a.id}`).toBe(dict[`legacy.ach.${a.id}.name`]);
        expect(dict[`legacy.ach.${a.id}.desc`], `${lang}: ${a.id}`).toBeTruthy();
        // Alle Platzhalter der Beschreibung sind gefüllt.
        expect(a.desc, `${lang}: ${a.id}`).not.toMatch(/[{}]/);
        expect(a.desc, `${lang}: ${a.id}`).not.toMatch(/\b(mods|game|legacy)\.\w+\./);
        // Zahlen kommen nur über Platzhalter aus LIMITS in den Text.
        expect(dict[`legacy.ach.${a.id}.desc`], `${lang}: ${a.id}`).not.toMatch(/\d/);
      }
    }
    // Jeder Vermerk-Schlüssel gehört zu einem Vermerk.
    const known = new Set(['hidden', ...ids]);
    for (const key of nsKeys('en', 'legacy')) {
      const m = /^legacy\.ach\.(\w+)\./.exec(key);
      if (m) expect(known.has(m[1]), key).toBe(true);
    }
  });

  it('decken Ausgänge, Doktrinen, Schwierigkeit, Tempo, Auflagen und den Unterton ab', () => {
    const ids = new Set(ACHIEVEMENTS.map((a) => a.id));
    for (const d of DOCTRINES) expect(ids.has(`win_${d.id}`), d.id).toBe(true);
    for (const id of [
      'first_dominion', 'first_convergence', 'end_bankrupt', 'end_takeover', 'win_normal', 'win_schwer', 'speed_300',
      'no_sabotage', 'not_listening', 'brink', 'mandate_3', 'mandate_8', 'daily_done',
    ]) expect(ids.has(id), id).toBe(true);
  });

  it('werfen weder auf einem frischen noch auf einem beendeten Spielstand', () => {
    const profiles = [newProfile(), finishRun(newProfile(), win(), BOARD).profile];
    const finished = [idleGame(11, 1500), idleGame(12, 1500), idleGame(13, 400)];
    const states: GameState[] = [
      createGame(1),
      createGame(2, 'schwer'),
      ...finished,
      win(),
      win({ counters: { opsStarted: {}, raids: 0, rivalsAbsorbed: 3 } }),
      endState({ outcome: 'convergence', silent: 9 }),
      endState({ outcome: 'bankrupt', sectors: 0 }),
      endState({ outcome: 'takeover' }),
      endState({ outcome: 'deadline' }),
    ];
    const empty = win();
    empty.corps.dyna.agents = [];
    empty.corps.dyna.directives = [];
    empty.corps.dyna.stats.opsOk = 0;
    empty.corps.dyna.stats.opsFail = 0;
    states.push(empty);
    const setups: RunSetup[] = [
      BOARD,
      setup({ doctrine: 'survey', mandates: MANDATES.map((m) => m.id), conditions: ['boom', 'audible'], difficulty: 'schwer' }),
      { doctrine: 'nope', mandates: ['x'], conditions: [7], difficulty: 'y' } as unknown as RunSetup,
    ];
    for (const s of states) {
      for (const st of setups) {
        for (const p of profiles) {
          for (const a of ACHIEVEMENTS) expect(typeof a.check(s, st, p), a.id).toBe('boolean');
          expect(() => scoreRun(s, st)).not.toThrow();
          expect(() => finishRun(p, s, st, new Date(Date.UTC(2026, 0, 1)))).not.toThrow();
        }
      }
    }
    // Ein frischer Spielstand erfüllt nichts, was ein Ende voraussetzt.
    const fresh = finishRun(newProfile(), createGame(1), BOARD);
    expect(fresh.newAchievements).toEqual([]);
    // Die echte Partie ohne Zutun ist tatsächlich zu Ende gegangen oder noch offen, aber auswertbar.
    for (const s of finished) expect(ENDINGS).toContain(endingOf(s));
  });

  it('erkennen die Lage richtig', () => {
    const got = (s: GameState, st: RunSetup = BOARD, p: Profile = newProfile()): string[] => finishRun(p, s, st).newAchievements;
    const plain = got(win({ day: 380 }));
    expect(plain).toEqual(expect.arrayContaining(['first_dominion', 'win_board', 'win_normal', 'no_losses', 'not_listening', 'all_rivals_alive']));
    for (const id of ['win_schwer', 'speed_300', 'first_convergence', 'mandate_1', 'monopoly', 'win_ledger', 'attrition', 'daily_done']) {
      expect(plain, id).not.toContain(id);
    }
    expect(got(win({ day: 290 }))).toContain('speed_300');
    expect(got(win({ day: 290 }))).not.toContain('speed_220');
    expect(got(win({ day: LIMITS.speedB }))).toContain('speed_220');
    expect(got(win({ difficulty: 'schwer' }), setup({ difficulty: 'schwer' }))).toEqual(expect.arrayContaining(['win_normal', 'win_schwer']));
    expect(got(win(), setup({ difficulty: 'leicht' }))).not.toContain('win_normal');
    expect(got(win({ lost: 3 }))).toContain('attrition');
    expect(got(win({ dead: 3 }))).toContain('monopoly');
    expect(got(win(), setup({ doctrine: 'ledger' }))).toContain('win_ledger');
    expect(got(win(), setup({ doctrine: 'ledger' }))).not.toContain('win_board');
    expect(got(win(), setup({ mandates: ['austerity', 'scrutiny', 'skeleton'] }))).toEqual(expect.arrayContaining(['mandate_1', 'mandate_3']));
    expect(got(win(), setup({ mandates: ['austerity', 'scrutiny', 'skeleton'] }))).not.toContain('mandate_5');
    expect(got(win(), setup({ mandates: MANDATES.map((m) => m.id) }))).toEqual(expect.arrayContaining(['mandate_5', 'mandate_8', 'deadline_met']));
    expect(got(win(), setup({ mandates: MANDATES.slice(0, 7).map((m) => m.id) }))).not.toContain('mandate_8');
    expect(got(win({ difficulty: 'schwer' }), setup({ difficulty: 'schwer', mandates: ['austerity', 'cartel', 'deadline'] }))).toContain('hard_mandates');
    expect(got(win({ sectors: WIN_SECTORS + 2 }))).toContain('overdelivery');
    expect(got(win({ sectors: WIN_SECTORS + 2 }), setup({ mandates: ['overreach'] }))).not.toContain('overdelivery');
    expect(got(endState({ outcome: 'convergence', silent: 6, day: 200 }))).toEqual(
      expect.arrayContaining(['first_convergence', 'silent_sectors', 'early_convergence', 'quiet_office']),
    );
    expect(got(endState({ outcome: 'bankrupt', day: 100 }))).toEqual(expect.arrayContaining(['end_bankrupt', 'short_tenure']));
    expect(got(endState({ outcome: 'takeover', day: 600 }))).toEqual(['end_takeover']);
    expect(got(win({ silent: 6 }))).toContain('quiet_majority');
    expect(got(win({ silent: 6 }))).not.toContain('not_listening');

    const heat = win();
    heat.corps.dyna.heat = 4;
    expect(got(heat)).toContain('clean_books');
    heat.corps.dyna.heat = 95;
    expect(got(heat)).toContain('sanctioned');
    const brink = win();
    brink.resonance = 90;
    expect(got(brink)).toContain('brink');
    const rich = win();
    rich.corps.dyna.credits = LIMITS.hoard;
    expect(got(rich)).toContain('hoard');
    rich.corps.dyna.credits = 5;
    expect(got(rich)).toContain('broke_win');
    const senior = win();
    senior.corps.dyna.agents[0].level = 6;
    senior.corps.dyna.agents[1].strain = 95;
    expect(got(senior)).toEqual(expect.arrayContaining(['career', 'deferred', 'lean']));
    const nobody = endState({ outcome: 'bankrupt' });
    nobody.corps.dyna.agents = [];
    expect(got(nobody)).toContain('nobody_left');

    // Direktiven: Nur die geschenkten zählen nicht als erlassen.
    const organic = win();
    expect(got(organic)).toContain('no_directives');
    organic.corps.dyna.directives = ['deeplisten'];
    expect(got(organic)).not.toContain('no_directives');
    expect(got(organic, setup({ doctrine: 'survey' }))).toContain('no_directives');
    organic.corps.dyna.directives = ['deeplisten', 'dampers', 'choir', 'silence'];
    expect(got(organic)).toContain('orchestration');

    // Operationen.
    const ops = win();
    ops.corps.dyna.stats.opsOk = LIMITS.throughput;
    ops.corps.dyna.stats.opsFail = 10;
    expect(got(ops)).toEqual(expect.arrayContaining(['throughput', 'precision']));
    ops.corps.dyna.stats.opsOk = 30;
    ops.corps.dyna.stats.opsFail = 30;
    expect(got(ops)).toContain('failing_upward');
    expect(got(ops)).not.toContain('precision');

    // Wertung.
    expect(got(win({ day: 250, difficulty: 'schwer' }), setup({ difficulty: 'schwer' }))).toContain('score_3000');
    expect(got(win({ day: 250 }), setup({ mandates: MANDATES.map((m) => m.id) }))).toContain('score_5000');
    expect(plain).not.toContain('score_3000');
  });

  it('bleiben ohne die nötigen Zähler unerreichbar und greifen mit ihnen', () => {
    const needy = ACHIEVEMENTS.filter((a) => a.needs?.length);
    expect(needy.map((a) => a.id).sort()).toEqual(['absorb_three', 'no_purge', 'no_raids', 'no_sabotage']);
    const without = win({ dead: 3, sectors: 18 });
    for (const a of needy) expect(a.check(without, BOARD, newProfile()), a.id).toBe(false);
    const clean = win({ counters: { opsStarted: { infiltrate: 40 }, raids: 0, rivalsAbsorbed: 3 } });
    for (const a of needy) expect(a.check(clean, BOARD, newProfile()), a.id).toBe(true);
    const dirty = win({ counters: { opsStarted: { sabotage: 2, purge: 1 }, raids: 3, rivalsAbsorbed: 2 } });
    for (const a of needy) expect(a.check(dirty, BOARD, newProfile()), a.id).toBe(false);
  });

  it('schwärzen verborgene Einträge, bis sie erreicht sind', () => {
    const hidden = ACHIEVEMENTS.find((a) => a.hidden)!;
    const open = ACHIEVEMENTS.find((a) => !a.hidden)!;
    const p = newProfile();
    for (const lang of LANGS) {
      setLang(lang);
      expect(achievementText(hidden, p)).toEqual({
        name: allKeys(lang)['legacy.ach.hidden.name'], desc: allKeys(lang)['legacy.ach.hidden.desc'], earned: false,
      });
      expect(achievementText(open, p)).toEqual({ name: open.name, desc: open.desc, earned: false });
    }
    const earned = { ...p, achievements: { [hidden.id]: '2026-01-01T00:00:00.000Z' } };
    expect(achievementText(hidden, earned)).toEqual({ name: hidden.name, desc: hidden.desc, earned: true });
  });
});

describe('Profil', () => {
  it('übersteht Speichern und Laden unverändert', () => {
    const store = new MemoryStorage();
    expect(loadProfile(store)).toEqual(newProfile());
    let p = newProfile();
    p = finishRun(p, win({ day: 300 }), setup({ mandates: ['austerity'], conditions: ['boom', 'porous'] }), new Date(Date.UTC(2026, 10, 14, 9)), '2026-11-14').profile;
    p = finishRun(p, endState({ outcome: 'convergence', silent: 4 }), BOARD, new Date(Date.UTC(2026, 10, 15))).profile;
    p = unlock(p, 'attrition')!;
    expect(saveProfile(p, store)).toBe(true);
    expect(store.data.has(PROFILE_KEY)).toBe(true);
    const back = loadProfile(store);
    expect(back).toEqual(p);
    expect(JSON.parse(JSON.stringify(back))).toEqual(p);
    expect(back.history).toHaveLength(2);
    expect(back.history[0].daily).toBe('2026-11-14');
    expect(back.history[0].date).toBe('2026-11-14T09:00:00.000Z');
    expect(back.dailies['2026-11-14']).toEqual({ score: back.history[0].score, won: true });
  });

  it('verkraftet kaputte und alte Daten', () => {
    const store = new MemoryStorage();
    const garbage = [
      'kein json', '', 'null', '[]', '42', '"text"', '{}', '{"version":99}', '{"points":"viel","unlocked":"alles"}',
      '{"points":-5,"runs":1.7,"bestScore":null,"achievements":[1,2],"history":{"a":1},"dailies":[]}',
      '{"history":[null,7,{"date":5},{"date":"x"},{"date":"2026-01-01","score":100,"ending":"sieg","rank":77}]}',
      '{"__proto__":{"points":999},"unlocked":["ledger",3,"ledger",null]}',
    ];
    for (const text of garbage) {
      store.data.set(PROFILE_KEY, text);
      const p = loadProfile(store);
      expect(p.version, text).toBe(1);
      expect(p.points, text).toBe(0);
      expect(Array.isArray(p.history), text).toBe(true);
      expect(Array.isArray(p.unlocked), text).toBe(true);
      // Ein repariertes Profil ist ein Fixpunkt und bleibt benutzbar.
      expect(sanitizeProfile(JSON.parse(JSON.stringify(p))), text).toEqual(p);
      expect(() => finishRun(p, win(), BOARD), text).not.toThrow();
    }
    expect(loadProfile(store).unlocked).toEqual(['ledger']);
    store.data.set(PROFILE_KEY, garbage[10]);
    const kept = loadProfile(store).history;
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ score: 100, ending: 'open', rank: 5, doctrine: 'board', mandates: [] });
    expect(sanitizeProfile({ runs: 1.7, points: 12.9, pointsEarned: 3 })).toMatchObject({ runs: 1, points: 12, pointsEarned: 12 });
    // Unbekannte Freischaltungen (entfernte Inhalte) bleiben stehen, schaden aber nicht.
    const old = sanitizeProfile({ unlocked: ['abgeschafft'], doctrineWins: { abgeschafft: 2 } });
    expect(isUnlocked(old, 'abgeschafft')).toBe(false);
    expect(sanitizeSetup({ doctrine: 'abgeschafft' as DoctrineId }, old).doctrine).toBe('board');
    const long = sanitizeProfile({ history: Array.from({ length: 80 }, (_, i) => ({ date: `d${i}`, score: i })) });
    expect(long.history).toHaveLength(30);
    expect(long.history[29].score).toBe(79);
  });

  it('kommt ohne Speicher und mit störrischem Speicher zurecht', () => {
    expect(loadProfile(null)).toEqual(newProfile());
    expect(saveProfile(newProfile(), null)).toBe(false);
    const broken: StorageLike = {
      getItem: () => {
        throw new Error('gesperrt');
      },
      setItem: () => {
        throw new Error('voll');
      },
    };
    expect(loadProfile(broken)).toEqual(newProfile());
    expect(saveProfile(newProfile(), broken)).toBe(false);
    // Der Standardspeicher darf in Node fehlen, ohne dass etwas wirft.
    expect(() => loadProfile()).not.toThrow();
    expect(loadProfile().version).toBe(1);
  });
});

describe('Partie-Ende', () => {
  it('ist rein und schreibt Zähler, Verlauf, Vermerke und Firmenwert fort', () => {
    const start = newProfile();
    const frozen = JSON.stringify(start);
    const s = win({ day: 380 });
    const stateBefore = JSON.stringify(s);
    const now = new Date(Date.UTC(2026, 10, 14, 12, 30));
    const r = finishRun(start, s, BOARD, now);
    expect(JSON.stringify(start)).toBe(frozen);
    expect(JSON.stringify(s)).toBe(stateBefore);
    expect(r.profile).not.toBe(start);

    const p = r.profile;
    expect(p.runs).toBe(1);
    expect(p.wins).toBe(1);
    expect(p.endings).toEqual({ dominion: 1 });
    expect(p.doctrineRuns).toEqual({ board: 1 });
    expect(p.doctrineWins).toEqual({ board: 1 });
    expect(p.difficultyWins).toEqual({ normal: 1 });
    expect(p.bestScore).toBe(r.score.score);
    expect(r.score).toEqual(scoreRun(s, BOARD));
    expect(p.history).toHaveLength(1);
    expect(p.history[0]).toMatchObject({
      date: now.toISOString(), doctrine: 'board', difficulty: 'normal', ending: 'dominion', day: 380,
      sectors: controlledCount(s, 'dyna'), score: r.score.score, rank: r.score.rank, points: r.pointsEarned,
    });
    const bonus = r.newAchievements.reduce((sum, id) => sum + achievementById(id)!.points, 0);
    expect(r.newAchievements.length).toBeGreaterThan(0);
    expect(r.pointsEarned).toBe(pointsFor(r.score.score) + bonus);
    expect(p.points).toBe(r.pointsEarned);
    expect(p.pointsEarned).toBe(r.pointsEarned);
    for (const id of r.newAchievements) expect(p.achievements[id]).toBe(now.toISOString());
    expect(Object.keys(p.achievements).sort()).toEqual([...r.newAchievements].sort());
    expect(r.newlyAffordable).toEqual(affordable(p));

    // Dieselbe Leistung noch einmal: Wertung ja, Vermerke nein.
    const again = finishRun(p, s, BOARD, new Date(Date.UTC(2026, 10, 15)));
    expect(again.newAchievements).toEqual([]);
    expect(again.pointsEarned).toBe(pointsFor(again.score.score));
    expect(again.profile.runs).toBe(2);
    expect(again.profile.achievements).toEqual(p.achievements);
    expect(again.profile.points).toBe(p.points + again.pointsEarned);
    expect(again.newlyAffordable.every((id) => !affordable(p).includes(id))).toBe(true);
  });

  it('zählt Ausgänge und Doktrinen getrennt und hält höchstens 30 Partien', () => {
    let p = newProfile();
    p = finishRun(p, endState({ outcome: 'takeover' }), BOARD).profile;
    p = finishRun(p, endState({ outcome: 'bankrupt' }), setup({ doctrine: 'ghost' })).profile;
    p = finishRun(p, endState({ outcome: 'convergence' }), setup({ doctrine: 'survey' })).profile;
    expect(p.achievements.end_all).toBeUndefined();
    const last = finishRun(p, win({ difficulty: 'schwer' }), setup({ doctrine: 'ghost', difficulty: 'schwer' }));
    p = last.profile;
    expect(last.newAchievements).toContain('end_all');
    expect(p.endings).toEqual({ takeover: 1, bankrupt: 1, convergence: 1, dominion: 1 });
    expect(p.doctrineRuns).toEqual({ board: 1, ghost: 2, survey: 1 });
    expect(p.doctrineWins).toEqual({ ghost: 1 });
    expect(p.difficultyWins).toEqual({ schwer: 1 });
    expect(p.wins).toBe(1);
    expect(p.runs).toBe(4);
    for (const d of DOCTRINES) p = finishRun(p, win(), setup({ doctrine: d.id })).profile;
    expect(p.achievements.win_all_doctrines).toBeDefined();
    for (let i = 0; i < 40; i++) p = finishRun(p, endState({ outcome: 'takeover', day: 300 + i }), BOARD).profile;
    expect(p.history).toHaveLength(30);
    expect(p.history[29].day).toBe(339);
    expect(p.runs).toBe(50);
    expect(p.achievements.runs_10).toBeDefined();
    expect(p.achievements.runs_25).toBeDefined();
    // Unbekannte Angaben landen als Standard im Verlauf, nicht als Müll in den Zählern.
    const odd = finishRun(newProfile(), win(), { doctrine: 'constructor', mandates: ['x'], conditions: ['y'], difficulty: 'z' } as unknown as RunSetup).profile;
    expect(odd.doctrineRuns).toEqual({ board: 1 });
    expect(odd.difficultyWins).toEqual({ normal: 1 });
    expect(odd.history[0]).toMatchObject({ doctrine: 'board', mandates: [], conditions: [], difficulty: 'normal' });
  });

  it('führt Tagesdirektiven je Kalendertag', () => {
    let p = newProfile();
    const first = finishRun(p, endState({ outcome: 'takeover', sectors: 3 }), BOARD, new Date(), '2026-11-14');
    p = first.profile;
    expect(first.newAchievements).toContain('daily_done');
    expect(first.newAchievements).not.toContain('daily_win');
    expect(p.dailyDays).toBe(1);
    expect(p.dailyWins).toBe(0);
    const second = finishRun(p, win(), BOARD, new Date(), '2026-11-14');
    p = second.profile;
    expect(second.newAchievements).toContain('daily_win');
    expect(p.dailyDays).toBe(1);
    expect(p.dailyWins).toBe(1);
    expect(p.dailies['2026-11-14']).toEqual({ score: second.score.score, won: true });
    // Ein schwächerer dritter Versuch verschlechtert den Tag nicht.
    p = finishRun(p, endState({ outcome: 'bankrupt' }), BOARD, new Date(), '2026-11-14').profile;
    expect(p.dailies['2026-11-14']).toEqual({ score: second.score.score, won: true });
    expect(p.dailyWins).toBe(1);
    for (let d = 15; d <= 18; d++) p = finishRun(p, endState({ outcome: 'takeover' }), BOARD, new Date(), `2026-11-${d}`).profile;
    expect(p.dailyDays).toBe(5);
    expect(p.achievements.daily_5).toBeDefined();
    for (let d = 0; d < 120; d++) p = finishRun(p, endState({ outcome: 'takeover' }), BOARD, new Date(), dailyKey(new Date(Date.UTC(2027, 0, 1 + d)))).profile;
    expect(Object.keys(p.dailies)).toHaveLength(90);
    expect(p.dailies['2026-11-14']).toBeUndefined();
    expect(p.dailyDays).toBe(125);
    // Eine gewöhnliche Partie berührt die Tageszähler nicht.
    expect(finishRun(newProfile(), win(), BOARD).profile.dailyDays).toBe(0);
  });
});

describe('Freischalten', () => {
  it('gibt den Konsens und zwei bis drei Auflagen von Anfang an frei', () => {
    const p = newProfile();
    expect(isUnlocked(p, 'board')).toBe(true);
    expect(DOCTRINES.filter((d) => isUnlocked(p, d.id)).map((d) => d.id)).toEqual(['board']);
    const free = MANDATES.filter((m) => isUnlocked(p, m.id));
    expect(free.length).toBeGreaterThanOrEqual(2);
    expect(free.length).toBeLessThanOrEqual(3);
    expect(isUnlocked(p, 'nope')).toBe(false);
    expect(isUnlocked(p, 'constructor')).toBe(false);
    expect(unlockCost('board')).toBe(0);
    expect(unlockCost('nope')).toBeNull();
    expect(UNLOCKABLES).toHaveLength(DOCTRINES.length + MANDATES.length);
    expect(new Set(UNLOCKABLES.map((u) => u.id)).size).toBe(UNLOCKABLES.length);
    expect(affordable(p)).toEqual([]);
  });

  it('erwirbt nur, was bezahlbar, bekannt und noch nicht erworben ist', () => {
    const cost = unlockCost('ledger')!;
    expect(cost).toBeGreaterThan(0);
    const poor = { ...newProfile(), points: cost - 1 };
    expect(unlock(poor, 'ledger')).toBeNull();
    const rich = { ...newProfile(), points: cost + 7 };
    const frozen = JSON.stringify(rich);
    const next = unlock(rich, 'ledger')!;
    expect(JSON.stringify(rich)).toBe(frozen);
    expect(next.points).toBe(7);
    expect(next.unlocked).toEqual(['ledger']);
    expect(isUnlocked(next, 'ledger')).toBe(true);
    expect(isUnlocked(rich, 'ledger')).toBe(false);
    expect(unlock(next, 'ledger')).toBeNull();
    expect(unlock(rich, 'board')).toBeNull();
    expect(unlock(rich, 'nope')).toBeNull();
    expect(unlock({ ...rich, points: 9999 }, 'austerity')).toBeNull();
    expect(affordable(rich)).toContain('ledger');
    expect(affordable(next)).not.toContain('ledger');
  });

  it('bereinigt einen Aufbau gegen Bekanntes, Verträgliches und Erworbenes', () => {
    const p = { ...newProfile(), unlocked: ['ghost', 'cartel'] };
    const messy = {
      doctrine: 'ghost', mandates: ['cartel', 'deadline', 'austerity', 'cartel', 'x'], conditions: ['boom', 'slump', 'porous', 'y'], difficulty: 'schwer',
    } as unknown as RunSetup;
    expect(sanitizeSetup(messy, p)).toEqual({ doctrine: 'ghost', mandates: ['cartel', 'austerity'], conditions: ['boom', 'porous'], difficulty: 'schwer' });
    expect(sanitizeSetup(messy, newProfile())).toEqual({ doctrine: 'board', mandates: ['austerity'], conditions: ['boom', 'porous'], difficulty: 'schwer' });
    expect(sanitizeSetup(messy).mandates).toEqual(['cartel', 'deadline', 'austerity']);
    expect(sanitizeSetup(null)).toEqual(BOARD);
    expect(sanitizeSetup({})).toEqual(BOARD);
    // Ein Spielstand ohne die neuen Felder ist eine gewöhnliche Partie.
    expect(setupOf(createGame(1, 'schwer'))).toEqual(setup({ difficulty: 'schwer' }));
    const s = Object.assign(createGame(1), { mandates: ['scrutiny', 'nope'], conditions: ['curfew'] });
    s.corps.dyna.doctrine = 'ironhand';
    expect(setupOf(s)).toEqual({ doctrine: 'ironhand', mandates: ['scrutiny'], conditions: ['curfew'], difficulty: 'normal' });
  });
});

describe('Tempo der Freischaltungen', () => {
  const TOTAL = UNLOCKABLES.reduce((sum, u) => sum + u.cost, 0);

  /** Kauft, was geht: Doktrinen zuerst, dann das Billigste. */
  function shop(p: Profile): Profile {
    for (;;) {
      const options = affordable(p)
        .map((id) => UNLOCKABLES.find((u) => u.id === id)!)
        .sort((a, b) => (a.kind === b.kind ? a.cost - b.cost : a.kind === 'doctrine' ? -1 : 1));
      if (!options.length) return p;
      p = unlock(p, options[0].id)!;
    }
  }

  interface Player {
    winRate: number;
    /** Siegtage von … bis. */
    days: [number, number];
    /** Ab so vielen Siegen nimmt der Spieler Auflagen dazu (je weitere so viele eine mehr). */
    mandateEvery: number;
    hard: number;
  }

  /** Spielt eine Laufbahn, bis alles erworben ist. Liefert die Zahl der Partien und wann die erste Doktrin kam. */
  function career(seed: number, player: Player): { runs: number; firstDoctrine: number } {
    const h = { rng: seed };
    let p = newProfile();
    let firstDoctrine = 0;
    for (let run = 1; run <= 200; run++) {
      // Der Spieler probiert aus, was er zuletzt erworben und noch nicht gewonnen hat.
      const fresh = DOCTRINES.filter((d) => isUnlocked(p, d.id) && !p.doctrineWins[d.id]);
      const doctrine = (fresh.length ? fresh[fresh.length - 1] : DOCTRINES.filter((d) => isUnlocked(p, d.id))[Math.floor(rand(h) * DOCTRINES.filter((d) => isUnlocked(p, d.id)).length)]).id;
      const owned = MANDATES.filter((m) => isUnlocked(p, m.id));
      const mandates = owned.slice(0, Math.min(owned.length, Math.floor(p.wins / player.mandateEvery))).map((m) => m.id);
      const difficulty: Difficulty = rand(h) < player.hard && p.wins >= 3 ? 'schwer' : 'normal';
      const st = setup({ doctrine, mandates, difficulty });
      // Auflagen und Härte kosten Siege.
      const chance = player.winRate - mandates.length * 0.04 - (difficulty === 'schwer' ? 0.2 : 0);
      const roll = rand(h);
      let s: GameState;
      // Die halbe Zeit hört der Spieler dem Unterton zu; mit der Tiefenerkundung immer.
      const listening = doctrine === 'survey' || rand(h) < 0.5;
      if (roll < chance) {
        const day = Math.round(player.days[0] + rand(h) * (player.days[1] - player.days[0]));
        const absorbed = rand(h) < 0.3 ? 1 : 0;
        s = lived(
          win({ day, lost: rand(h) < 0.3 ? 1 : 0, difficulty, dead: Math.max(absorbed, rand(h) < 0.3 ? 1 : 0), counters: { rivalsAbsorbed: absorbed } }),
          listening,
        );
        // Hin und wieder bringt es ein Agent bis ganz nach oben.
        if (rand(h) < 0.3) s.corps.dyna.agents[0].level = 6;
      } else if (roll < chance + 0.1) {
        s = lived(
          endState({ outcome: 'convergence', day: 300 + Math.round(rand(h) * 150), sectors: 4 + Math.floor(rand(h) * 4), silent: 3 + Math.floor(rand(h) * 3), difficulty }),
          true,
        );
      } else {
        s = lived(
          endState({ outcome: rand(h) < 0.5 ? 'takeover' : 'bankrupt', day: 280 + Math.round(rand(h) * 400), sectors: 1 + Math.floor(rand(h) * 5), lost: 2, difficulty }),
          listening,
        );
      }
      p = shop(finishRun(p, s, st, new Date(Date.UTC(2026, 0, run))).profile);
      if (!firstDoctrine && p.unlocked.some((id) => doctrineById(id))) firstDoctrine = run;
      if (UNLOCKABLES.every((u) => isUnlocked(p, u.id))) return { runs: run, firstDoctrine };
    }
    return { runs: 999, firstDoctrine };
  }

  const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  const play = (player: Player): { med: number; lo: number; hi: number; first: number } => {
    const all = Array.from({ length: 200 }, (_, i) => career(1000 + i * 37, player));
    const runs = all.map((c) => c.runs).sort((a, b) => a - b);
    return { med: median(runs), lo: runs[20], hi: runs[179], first: median(all.map((c) => c.firstDoctrine)) };
  };

  it('lässt den ersten Sieg auf „normal“ eine Doktrin bezahlen, auch den knappsten', () => {
    const cheapest = Math.min(...DOCTRINES.filter((d) => d.unlockCost > 0).map((d) => d.unlockCost));
    // Der denkbar schlechteste Sieg: spät, mit Verlusten, ohne alles.
    const worst = lived(win({ day: 1100, lost: 2, dead: 1 }), true);
    const r = finishRun(newProfile(), worst, BOARD);
    expect(r.newAchievements.sort()).toEqual(['first_dominion', 'win_board', 'win_normal']);
    expect(r.pointsEarned).toBeGreaterThanOrEqual(cheapest);
    expect(r.newlyAffordable.some((id) => doctrineById(id))).toBe(true);
    // Ein gewöhnlicher erster Sieg reicht für eine Doktrin, aber längst nicht für alle.
    const usual = finishRun(newProfile(), lived(win({ day: 400 })), BOARD);
    expect(usual.pointsEarned).toBeGreaterThanOrEqual(cheapest);
    expect(usual.pointsEarned).toBeLessThan(TOTAL / 5);
    // Niederlagen bringen etwas, aber eine einzelne bezahlt nichts.
    const loss = finishRun(newProfile(), lived(endState({ outcome: 'takeover', sectors: 3, day: 500 })), BOARD);
    expect(loss.pointsEarned).toBeGreaterThan(0);
    expect(loss.newlyAffordable).toEqual([]);
  });

  it('braucht für alles etwa 12 bis 20 Partien', () => {
    const average = play({ winRate: 0.55, days: [320, 480], mandateEvery: 3, hard: 0 });
    const strong = play({ winRate: 0.85, days: [260, 380], mandateEvery: 2, hard: 0.3 });
    const weak = play({ winRate: 0.3, days: [380, 560], mandateEvery: 5, hard: 0 });
    console.log(
      `Freischaltungen gesamt ${TOTAL} Firmenwert, Vermerke gesamt ${ACHIEVEMENTS.reduce((s, a) => s + a.points, 0)}.\n` +
        `  durchschnittlich: Median ${average.med} Partien (10.–90. Perzentil ${average.lo}–${average.hi}), erste Doktrin nach ${average.first}\n` +
        `  stark:            Median ${strong.med} Partien (${strong.lo}–${strong.hi}), erste Doktrin nach ${strong.first}\n` +
        `  schwach:          Median ${weak.med} Partien (${weak.lo}–${weak.hi}), erste Doktrin nach ${weak.first}`,
    );
    expect(average.med).toBeGreaterThanOrEqual(12);
    expect(average.med).toBeLessThanOrEqual(20);
    expect(average.first).toBeLessThanOrEqual(4);
    // Wer fast immer gewinnt, ist schneller durch, aber nicht nach einem Abend.
    expect(strong.med).toBeGreaterThanOrEqual(7);
    expect(strong.med).toBeLessThan(average.med);
    // Wer selten gewinnt, kommt trotzdem an.
    expect(weak.med).toBeGreaterThan(average.med);
    expect(weak.hi).toBeLessThanOrEqual(45);
  });
});

describe('Tagesdirektive', () => {
  it('hängt nur vom Kalendertag in UTC ab', () => {
    const morning = new Date(Date.UTC(2026, 10, 14, 0, 0, 1));
    const night = new Date(Date.UTC(2026, 10, 14, 23, 59, 59));
    const next = new Date(Date.UTC(2026, 10, 15, 0, 0, 0));
    expect(dailyKey(morning)).toBe('2026-11-14');
    expect(dailyKey(night)).toBe('2026-11-14');
    expect(dailyKey(next)).toBe('2026-11-15');
    expect(dailySeed(morning)).toBe(dailySeed(night));
    expect(dailySeed(next)).not.toBe(dailySeed(morning));
    expect(dailySetup(morning)).toEqual(dailySetup(night));
    expect(dailyRun(morning)).toEqual({ key: '2026-11-14', seed: dailySeed(morning), setup: dailySetup(morning), map: dailyMap(morning) });
    expect(dailyMap(night)).toBe(dailyMap(morning));
    expect(() => dailyRun(new Date(Number.NaN))).not.toThrow();
    expect(dailyKey(new Date(Number.NaN))).toBe('1970-01-01');
    expect(typeof dailySeed()).toBe('number');
  });

  it('liefert gültige, abwechslungsreiche Aufbauten und brauchbare Startwerte', () => {
    const seeds = new Set<number>();
    const doctrines = new Set<string>();
    const mandates = new Set<string>();
    const conditions = new Set<string>();
    let two = 0;
    for (let d = 0; d < 365; d++) {
      const date = new Date(Date.UTC(2026, 0, 1 + d));
      const seed = dailySeed(date);
      expect(Number.isInteger(seed)).toBe(true);
      expect(seed).toBeGreaterThan(0);
      expect(seed).toBeLessThanOrEqual(0x7fffffff);
      seeds.add(seed);
      const st = dailySetup(date);
      expect(sanitizeSetup(st)).toEqual(st);
      expect(st.difficulty).toBe('normal');
      expect(st.mandates.length).toBeGreaterThanOrEqual(1);
      expect(st.mandates.length).toBeLessThanOrEqual(2);
      expect(new Set(st.mandates).size).toBe(st.mandates.length);
      expect(st.conditions).toHaveLength(2);
      expect(conditionsCompatible(conditionById(st.conditions[0])!, conditionById(st.conditions[1])!)).toBe(true);
      if (st.mandates.length === 2) two++;
      doctrines.add(st.doctrine);
      for (const m of st.mandates) mandates.add(m);
      for (const c of st.conditions) conditions.add(c);
      // Der Startwert taugt für createGame.
      if (d < 5) expect(createGame(seed).sectors.length).toBeGreaterThan(0);
    }
    expect(seeds.size).toBe(365);
    expect(doctrines.size).toBe(DOCTRINES.length);
    expect(mandates.size).toBe(MANDATES.length);
    expect(conditions.size).toBeGreaterThanOrEqual(18);
    expect(two).toBeGreaterThan(60);
    expect(two).toBeLessThan(220);
  });
});

describe('Texte', () => {
  it('hat in Englisch und Deutsch dieselben Schlüssel und Platzhalter', () => {
    const en = nsKeys('en', 'legacy');
    expect(en.length).toBeGreaterThan(120);
    expect(nsKeys('de', 'legacy')).toEqual(en);
    for (const key of en) {
      expect(placeholders(allKeys('de')[key]), key).toEqual(placeholders(allKeys('en')[key]));
      expect(allKeys('de')[key].trim().length, key).toBeGreaterThan(0);
      expect(allKeys('en')[key].trim().length, key).toBeGreaterThan(0);
    }
  });

  it('hat Namen für jeden Ausgang und die Texte der verstrichenen Frist', () => {
    for (const lang of LANGS) {
      const dict = allKeys(lang);
      for (const e of ENDINGS) expect(dict[`legacy.ending.${e}.name`], `${lang}: ${e}`).toBeTruthy();
      for (const key of ['ending.deadline.title', 'ending.deadline.text', 'ui.points', 'ui.daily', 'ui.record', 'ui.unlock']) {
        expect(dict[`legacy.${key}`], `${lang}: ${key}`).toBeTruthy();
      }
    }
    expect(SCORE.dominion).toBeGreaterThan(SCORE.convergence);
    expect(HQ).toBe(createGame(1).sectors[0].id);
  });
});

describe('Wertung je Konzern', () => {
  it('führt die drei Zähler in jedem neuen Spielstand, für jeden Konzern', () => {
    const s = createGame(1);
    for (const f of FACTION_IDS) {
      expect(s.corps[f].stats).toEqual({ opsOk: 0, opsFail: 0, agentsLost: 0, opsStarted: {}, raids: 0, rivalsAbsorbed: 0 });
    }
    // Eine Razzia wird mitgezählt.
    s.corps.dyna.heat = 100;
    for (let d = 0; d < 200 && s.corps.dyna.stats.raids === 0 && !s.result; d++) {
      s.corps.dyna.heat = 100;
      s.corps.dyna.credits = 5000;
      if (s.corps.dyna.pendingEvent) resolveEvent(s, 'dyna', STORY_BY_ID[s.corps.dyna.pendingEvent.id].choices.findIndex((c) => !c.can));
      tickDay(s);
    }
    expect(s.corps.dyna.stats.raids).toBeGreaterThan(0);
  });

  it('wertet aus der Sicht des gespielten Konzerns', () => {
    const s = createGame(3, 'normal', { humans: ['meridian'], doctrine: 'ghost', mandates: ['austerity'], conditions: ['boom'] });
    expect(setupOf(s)).toEqual({ doctrine: 'ghost', mandates: ['austerity'], conditions: ['boom'], difficulty: 'normal' });
    expect(endingOf(s)).toBe('open');
    s.sectors.forEach((sec, i) => {
      sec.influence = { dyna: 0, helix: 0, ostrava: 0, meridian: i < WIN_SECTORS ? 60 : 0 };
    });
    s.day = 300;
    tickDay(s);
    expect(s.result).toMatchObject({ reason: 'dominion', winner: 'meridian' });
    expect(endingOf(s)).toBe('dominion');
    const score = scoreRun(s, setupOf(s));
    expect(score.breakdown.find((l) => l.label === 'legacy.score.sectors')?.value).toBe(WIN_SECTORS * SCORE.sector);
    const r = finishRun(newProfile(), s, setupOf(s), new Date(Date.UTC(2026, 0, 1)));
    expect(r.newAchievements).toEqual(expect.arrayContaining(['first_dominion', 'win_ghost', 'mandate_1', 'no_sabotage', 'no_raids']));
    expect(r.profile.history[0]).toMatchObject({ doctrine: 'ghost', ending: 'dominion', sectors: WIN_SECTORS });

    // Erreicht ein KI-Konzern das Dominion, zählt das für den Spieler wie eine Übernahme.
    const lost = createGame(3, 'normal', { humans: ['meridian'] });
    lost.sectors.forEach((sec, i) => {
      if (sec.hq === 'meridian') return;
      sec.influence = { dyna: 0, helix: i < 14 ? 60 : 0, ostrava: 0, meridian: 0 };
    });
    tickDay(lost);
    expect(lost.result).toMatchObject({ reason: 'dominion', winner: 'helix' });
    expect(lost.corps.meridian.fate).toBeNull();
    expect(endingOf(lost)).toBe('takeover');
    expect(finishRun(newProfile(), lost, setupOf(lost)).newAchievements).toContain('end_takeover');
  });

  it('wertet auch Mehrspielerpartien aus, ohne zu werfen', () => {
    const s = createGame(5, 'normal', { mode: 'multi', humans: ['helix', 'ostrava'], doctrines: { ostrava: 'ironhand' } });
    for (let d = 0; d < 120 && !s.result; d++) tickDay(s);
    // Maßgeblich ist der erste Mensch am Tisch.
    expect(setupOf(s).doctrine).toBe('board');
    expect(() => scoreRun(s, setupOf(s))).not.toThrow();
    for (const a of ACHIEVEMENTS) expect(typeof a.check(s, setupOf(s), newProfile()), a.id).toBe('boolean');
    s.resonance = 100;
    tickDay(s);
    expect(endingOf(s)).toBe('convergence');
    expect(() => finishRun(newProfile(), s, setupOf(s))).not.toThrow();
  });
});
