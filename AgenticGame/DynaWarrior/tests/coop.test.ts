import { describe, expect, it } from 'vitest';
import { applyCommand, applyCommands, applyTurn, parseCommand } from '../src/game/commands';
import type { TurnCommands } from '../src/game/commands';
import {
  activePings, allianceOf, allied, alliesOf, cartelOf, cartelResolve, COOP_AI, COOP_JOINT_BONUS, COOP_PING_DAYS, COOP_REVIVE_COST,
  COOP_REVIVE_SHARE, COOP_REVIVE_STEP, COOP_RULES, coopPossible, foeShare, holderOf, inAlliance, jointPartners, reviveCost, sameSide, sideHolds,
  sideSectors, sideShare, topFoe,
} from '../src/game/coop';
import { coopRunPending, COOP_ACHIEVEMENTS, COOP_LIMITS, finishCoopRun, scoreCoopRun } from '../src/game/coopLegacy';
import { reviveBlocked, transferBlocked } from '../src/game/coopRules';
import { addInfluence, controller, hqOf, humansOf, sectorById } from '../src/game/core';
import { FACTION_IDS } from '../src/game/data';
import { newProfile, pointsFor } from '../src/game/legacy';
import { coopLineupFactor, mapOf, MAPS, seatKeyOf, tableKey } from '../src/game/maps';
import {
  ABSORB_SHARE, charterDaysLeft, createGame, nextTargetDrop, opBlocked, opChance, outcomeOf, sectorIncome, tickDay, winTargetOf,
} from '../src/game/sim';
import type { Command, Difficulty, FactionId, GameState, Sector } from '../src/game/types';
import { hasKey, LANGS, setLang, t } from '../src/i18n';
import { hashState } from '../src/net/hash';
import { LockstepSession, type LockstepEvent } from '../src/net/lockstep';
import { VirtualScheduler } from '../src/net/scheduler';
import { LoopbackHub } from '../src/net/transport';
import { coopBotTurn, playCoop } from './coopBot';

const ENV: Record<string, string | undefined> =
  (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};

const coopGame = (humans: FactionId[] = ['dyna', 'helix'], seed = 4711, difficulty: Difficulty = 'normal'): GameState =>
  createGame(seed, difficulty, { mode: 'multi', humans, coop: true });

/** Setzt die Anteile eines Sektors direkt (Summe höchstens 100). */
function setShares(sec: Sector, shares: Partial<Record<FactionId, number>>): void {
  for (const f of FACTION_IDS) sec.influence[f] = shares[f] ?? 0;
}

function checkInvariants(s: GameState): void {
  for (const sec of s.sectors) {
    let sum = 0;
    for (const f of FACTION_IDS) {
      if (!(sec.influence[f] >= 0)) expect(`${sec.id}/${f}: ${sec.influence[f]}`).toBe('');
      sum += sec.influence[f];
    }
    if (sum > 100.0001) expect(`${sec.id}: Summe ${sum}`).toBe('');
  }
  for (const f of FACTION_IDS) {
    const c = s.corps[f];
    if (!Number.isFinite(c.credits) || !Number.isFinite(c.data)) expect(`${f}: Kasse`).toBe('');
    if (!c.alive && c.pendingEvent) expect(`${f}: Ereignis nach dem Fall`).toBe('');
  }
  if (s.result) {
    expect(s.result.alliance === 'won' || s.result.alliance === 'lost').toBe(true);
    if (s.result.winner) expect(inAlliance(s, s.result.winner)).toBe(s.result.alliance === 'won');
  }
}

const combos = (n: number): FactionId[][] => {
  const out: FactionId[][] = [];
  const rec = (start: number, cur: FactionId[]): void => {
    if (cur.length === n) return void out.push([...cur]);
    for (let i = start; i < FACTION_IDS.length; i++) rec(i + 1, [...cur, FACTION_IDS[i]]);
  };
  rec(0, []);
  return out;
};
const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;

// --------------------------------------------------------------------- Aufbau

describe('Koop: Aufbau und Seiten', () => {
  it('gilt nur im Mehrspieler mit zwei oder drei Menschen; sonst bleibt alles beim Alten', () => {
    expect(coopPossible(1)).toBe(false);
    expect(coopPossible(2)).toBe(true);
    expect(coopPossible(3)).toBe(true);
    expect(coopPossible(4)).toBe(false);
    expect(createGame(1).coop).toBe(false);
    expect(createGame(1, 'normal', { coop: true }).coop).toBe(false);
    expect(createGame(1, 'normal', { mode: 'multi', humans: ['dyna', 'helix'] }).coop).toBe(false);
    expect(createGame(1, 'normal', { mode: 'multi', humans: ['dyna', 'helix'], coop: true }).coop).toBe(true);
    expect(createGame(1, 'normal', { mode: 'multi', humans: ['dyna', 'helix', 'ostrava'], coop: true }).coop).toBe(true);
    // Zu viert gäbe es keinen Gegner: Die Partie ist dann eine gewöhnliche.
    expect(createGame(1, 'normal', { mode: 'multi', humans: [...FACTION_IDS], coop: true }).coop).toBe(false);
    // Ein Mensch im Modus multi ist kein Bündnis.
    expect(createGame(1, 'normal', { mode: 'multi', humans: ['dyna'], coop: true }).coop).toBe(false);
  });

  it('ändert an Partien ohne Koop nichts: gleicher Verlauf mit und ohne das Feld', () => {
    for (const humans of [['dyna'], ['dyna', 'ostrava'], [...FACTION_IDS]] as FactionId[][]) {
      const a = createGame(99, 'normal', { mode: humans.length > 1 ? 'multi' : 'solo', humans });
      const b = createGame(99, 'normal', { mode: humans.length > 1 ? 'multi' : 'solo', humans, coop: humans.length === 4 });
      for (let d = 0; d < 150; d++) {
        tickDay(a);
        tickDay(b);
      }
      expect(a.coop).toBe(false);
      expect(hashState(b)).toBe(hashState(a));
    }
  });

  it('kennt Bündnis und Kartell', () => {
    const s = coopGame(['dyna', 'ostrava']);
    expect(allianceOf(s)).toEqual(['dyna', 'ostrava']);
    expect(cartelOf(s)).toEqual(['helix', 'meridian']);
    expect(allied(s, 'dyna', 'ostrava')).toBe(true);
    expect(allied(s, 'helix', 'meridian')).toBe(true);
    expect(allied(s, 'dyna', 'helix')).toBe(false);
    expect(allied(s, 'dyna', 'dyna')).toBe(false);
    expect(sameSide(s, 'dyna', 'dyna')).toBe(true);
    expect(alliesOf(s, 'dyna')).toEqual(['ostrava']);
    expect(inAlliance(s, 'ostrava')).toBe(true);
    expect(inAlliance(s, 'helix')).toBe(false);
    // Außerhalb des Koop gibt es keine Seiten.
    const v = createGame(1, 'normal', { mode: 'multi', humans: ['dyna', 'ostrava'] });
    expect(allianceOf(v)).toEqual([]);
    expect(cartelOf(v)).toEqual([]);
    expect(allied(v, 'dyna', 'ostrava')).toBe(false);
    expect(allied(v, 'helix', 'meridian')).toBe(false);
    expect(sameSide(v, 'dyna', 'dyna')).toBe(true);
  });

  it('hat gemeinsame Ziele für beide Seiten, die in der Marktbereinigung gemeinsam sinken, und keine Schonfrist', () => {
    const s = coopGame();
    const ours = winTargetOf(s, 'dyna');
    const theirs = winTargetOf(s, 'ostrava');
    expect(winTargetOf(s, 'helix')).toBe(ours);
    expect(winTargetOf(s, 'meridian')).toBe(theirs);
    // Das Bündnis braucht mehr als ein Einzelner im Versus, und mehr als das Kartell.
    const versus = createGame(4711, 'normal', { mode: 'multi', humans: ['dyna', 'helix'] });
    expect(ours).toBeGreaterThan(winTargetOf(versus, 'dyna'));
    expect(ours).toBeGreaterThan(theirs);
    expect(charterDaysLeft(s)).toBe(0);
    expect(nextTargetDrop(s, 'dyna')).toEqual({ days: COOP_RULES.endgameDay, day: COOP_RULES.endgameDay, target: ours - 1 });
    s.day = COOP_RULES.endgameDay;
    expect(winTargetOf(s, 'dyna')).toBe(ours - 1);
    expect(winTargetOf(s, 'ostrava')).toBe(theirs - 1);
    s.day = COOP_RULES.endgameDay + COOP_RULES.endgameStep * 2;
    expect(winTargetOf(s, 'dyna')).toBe(ours - 3);
    expect(nextTargetDrop(s, 'ostrava')).toEqual({ days: COOP_RULES.endgameStep, day: s.day + COOP_RULES.endgameStep, target: theirs - 4 });
  });

  it('legt die Ziele auf jeder Karte so, dass beide Seiten sie erreichen können, aber nie beide zugleich', () => {
    for (const map of MAPS) {
      for (const humans of [['dyna', 'helix'], ['dyna', 'helix', 'ostrava']] as FactionId[][]) {
        const s = createGame(7, 'normal', { mode: 'multi', humans, coop: true, map: map.id });
        const ours = winTargetOf(s, humans[0]);
        const theirs = winTargetOf(s, cartelOf(s)[0]);
        const name = `${map.id} ${humans.length}`;
        // Relativ zum Ziel der Karte: zu zweit +1, zu dritt +3; das Kartell eins weniger als ein Einzelner.
        expect(ours, name).toBe(map.winSectors + COOP_RULES.allianceTargetAdd[humans.length]);
        expect(theirs, name).toBe(map.winSectors + COOP_RULES.cartelTargetAdd);
        expect(ours, name).toBeGreaterThan(theirs);
        // Beide Ziele zusammen übersteigen die Karte: Es kann nur eine Seite ihr Ziel halten.
        expect(ours + theirs, name).toBeGreaterThan(map.sectors.length);
        // Erreichbar: Dem Gegner bleiben mindestens seine Hauptquartiere und je ein Sektor dazu.
        expect(map.sectors.length - ours, name).toBeGreaterThanOrEqual(2 * cartelOf(s).length);
        expect(map.sectors.length - theirs, name).toBeGreaterThanOrEqual(2 * humans.length);
        // Die Marktbereinigung beendet jede Partie: Irgendwann reichen beiden Seiten zusammen weniger Sektoren, als es gibt.
        s.day = COOP_RULES.endgameDay + COOP_RULES.endgameStep * 6;
        expect(winTargetOf(s, humans[0]) + winTargetOf(s, cartelOf(s)[0]), name).toBeLessThanOrEqual(map.sectors.length - 2);
      }
    }
  });

  it('Gegenwehr des Kartells: steigt mit dem Vorsprung des Bündnisses, bleibt begrenzt und folgt dem Schwierigkeitsgrad', () => {
    /** Gibt dem Bündnis n Sektoren und dem Kartell den Rest. */
    const withLead = (s: GameState, alliance: number): number => {
      const [a] = allianceOf(s);
      const [k] = cartelOf(s);
      s.sectors.forEach((sec, i) => setShares(sec, i < alliance ? { [a]: 80 } : { [k]: 80 }));
      return cartelResolve(s);
    };
    for (const humans of [['dyna', 'helix'], ['dyna', 'helix', 'ostrava']] as FactionId[][]) {
      const s = coopGame(humans);
      const n = s.sectors.length;
      const curve = Array.from({ length: n + 1 }, (_, i) => withLead(s, i));
      // Monoton: Jeder Sektor mehr für das Bündnis macht das Kartell entschlossener, nie nachgiebiger.
      for (let i = 1; i <= n; i++) expect(curve[i], `${humans.length}: ${i}`).toBeGreaterThanOrEqual(curve[i - 1]);
      // Begrenzt: keine Wand und kein Stillstand, auch nicht an den Rändern.
      expect(curve[n]).toBeLessThan(1 + COOP_RULES.bandUp);
      expect(curve[0]).toBeGreaterThan(1 - COOP_RULES.bandDown);
      expect(curve[0]).toBeGreaterThan(0);
      expect(curve[n]).toBeGreaterThan(1.3);
      expect(curve[0]).toBeLessThan(0.7);
      // Liegt das Bündnis so weit vorn wie vorgesehen (bandLead), zieht das Kartell im gewöhnlichen Takt.
      const neutral = COOP_RULES.bandLead[humans.length];
      const at = (lead: number): number => withLead(s, (n + lead) / 2);
      if (Number.isInteger((n + neutral) / 2)) expect(at(neutral)).toBeCloseTo(1, 9);
      expect(at(Math.floor(neutral) - (n + Math.floor(neutral)) % 2)).toBeLessThanOrEqual(1);
      expect(at(Math.ceil(neutral) + 2 - (n + Math.ceil(neutral)) % 2)).toBeGreaterThan(1);
      // Schwierigkeit: Bei gleicher Lage ist das Kartell auf „leicht“ nachgiebiger und auf „schwer“ entschlossener.
      const same = (difficulty: Difficulty): number => withLead(coopGame(humans, 4711, difficulty), Math.round((n + neutral) / 2));
      expect(same('leicht')).toBeLessThan(same('normal'));
      expect(same('schwer')).toBeGreaterThan(same('normal'));
    }
    // Außerhalb des Koop gibt es keine Gegenwehr.
    expect(cartelResolve(createGame(4711, 'normal', { mode: 'multi', humans: ['dyna', 'helix'] }))).toBe(1);
  });

  it('Kartellstärke je Besetzung: Die Tabelle der Karte kennt nur gültige Besetzungen und wandert mit dem Platz', () => {
    for (const map of MAPS) {
      const valid = [...combos(2), ...combos(3)].map((t) => t.join('+'));
      for (const [key, factor] of Object.entries(map.coop)) {
        expect(valid, `${map.id}: ${key}`).toContain(key);
        // Ein Ausgleich, kein zweiter Schwierigkeitsgrad.
        expect(factor, `${map.id}: ${key}`).toBeGreaterThanOrEqual(0.6);
        expect(factor, `${map.id}: ${key}`).toBeLessThanOrEqual(1.6);
      }
      for (let seed = 1; seed <= 8; seed++) {
        const humans: FactionId[] = ['helix', 'meridian'];
        const s = createGame(seed, 'normal', { mode: 'multi', humans, coop: true, map: map.id, shuffleHq: true });
        const key = humans.map((h) => seatKeyOf(s, h));
        expect(tableKey(s, humans).split('+').sort()).toEqual([...key].sort());
        expect(coopLineupFactor(s, humans)).toBe(mapOf(map.id).coop[tableKey(s, humans)] ?? 1);
      }
    }
  });
});

// --------------------------------------------------------------------- Einfluss

describe('Koop: Einfluss und Besitz', () => {
  it('lässt Verbündete einander nie verdrängen: Zuwachs geht nur zulasten der Gegenseite', () => {
    const s = coopGame(['dyna', 'helix']);
    const sec = s.sectors.find((x) => !x.hq)!;
    setShares(sec, { dyna: 40, helix: 30, ostrava: 20, meridian: 10 });
    addInfluence(s, sec, 'dyna', 15);
    expect(sec.influence.dyna).toBe(55);
    expect(sec.influence.helix).toBe(30);
    expect(sec.influence.ostrava).toBeCloseTo(10, 6);
    expect(sec.influence.meridian).toBeCloseTo(5, 6);
    // Mehr, als die Gegenseite hat, gibt es nicht zu holen: Der Verbündete behält seinen Anteil.
    addInfluence(s, sec, 'dyna', 50);
    expect(sec.influence.dyna).toBe(70);
    expect(sec.influence.helix).toBe(30);
    expect(sec.influence.ostrava + sec.influence.meridian).toBeCloseTo(0, 6);
    addInfluence(s, sec, 'helix', 25);
    expect(sec.influence.helix).toBe(30);
    expect(sec.influence.dyna).toBe(70);
    // Dasselbe gilt im Kartell.
    setShares(sec, { dyna: 30, helix: 10, ostrava: 40, meridian: 20 });
    addInfluence(s, sec, 'meridian', 30);
    expect(sec.influence.meridian).toBe(50);
    expect(sec.influence.ostrava).toBe(40);
    expect(sec.influence.dyna).toBeCloseTo(7.5, 6);
    expect(sec.influence.helix).toBeCloseTo(2.5, 6);
    // Verluste treffen nur den, den sie treffen sollen.
    addInfluence(s, sec, 'meridian', -20);
    expect(sec.influence.meridian).toBe(30);
    expect(sec.influence.ostrava).toBe(40);
    checkInvariants(s);
  });

  it('rechnet gemeinsam gehaltene Sektoren der Seite zu und zahlt allen den Kontrollbonus', () => {
    const s = coopGame(['dyna', 'helix']);
    const sec = s.sectors.find((x) => !x.hq)!;
    sec.unrest = 0;
    sec.stillness = 0;
    setShares(sec, { dyna: 30, helix: 25, ostrava: 20 });
    expect(controller(sec)).toBeNull();
    expect(sideShare(s, sec, 'dyna')).toBe(55);
    expect(sideHolds(s, sec, 'helix')).toBe(true);
    expect(sideHolds(s, sec, 'ostrava')).toBe(false);
    expect(holderOf(s, sec)).toBe('dyna');
    expect(foeShare(s, sec, 'dyna')).toBe(20);
    expect(topFoe(s, sec, 'helix')).toBe('ostrava');
    const joint = sectorIncome(s, 'helix', sec);
    setShares(sec, { dyna: 20, helix: 25, ostrava: 20 });
    expect(sideHolds(s, sec, 'helix')).toBe(false);
    expect(holderOf(s, sec)).toBeNull();
    expect(joint / sectorIncome(s, 'helix', sec)).toBeCloseTo(1.4, 6);
    // Gezählt wird für die Seite, nicht für den Einzelnen.
    const before = sideSectors(s, 'dyna');
    setShares(sec, { dyna: 30, helix: 25, ostrava: 20 });
    expect(sideSectors(s, 'dyna')).toBe(before + 1);
    expect(sideSectors(s, 'helix')).toBe(before + 1);
  });

  it('schluckt ein Hauptquartier nur die Gegenseite – zusammen, nicht der Verbündete', () => {
    const s = coopGame(['dyna', 'helix']);
    const home = hqOf(s, 'dyna');
    // Ein Verbündeter mit 60 % im eigenen Hauptquartier ist keine Übernahme.
    setShares(home, { dyna: 30, helix: 65 });
    tickDay(s);
    expect(s.corps.dyna.alive).toBe(true);
    // Das Kartell zusammen: 35 + 30 reicht.
    setShares(home, { dyna: 30, ostrava: 35, meridian: 32 });
    expect(foeShare(s, home, 'dyna')).toBeGreaterThanOrEqual(ABSORB_SHARE);
    tickDay(s);
    expect(s.corps.dyna.alive).toBe(false);
    expect(s.corps.dyna.fate).toMatchObject({ kind: 'takeover', by: 'ostrava' });
    // Die Partie geht weiter: Der Verbündete spielt, das Bündnis besteht.
    expect(s.result).toBeNull();
    expect(humansOf(s)).toEqual(['helix']);
    expect(s.log.some((e) => e.key === 'coop.log.fallen' && e.audience === 'helix')).toBe(true);
    checkInvariants(s);
  });
});

// ------------------------------------------------------------------ Operationen

describe('Koop: Operationen im Bündnis', () => {
  const ready = (s: GameState, f: FactionId, sec: Sector) => {
    const a = s.corps[f].agents[0];
    a.location = sec.id;
    a.status = 'idle';
    a.op = null;
    a.strain = 0;
    s.corps[f].credits = 5000;
    return a;
  };

  it('richtet Angriffe nur gegen das Kartell und erlaubt Hilfe in den Sektoren der Verbündeten', () => {
    const s = coopGame(['dyna', 'helix']);
    const sec = s.sectors.find((x) => !x.hq)!;
    const a = ready(s, 'dyna', sec);
    // Nur Verbündete im Sektor: nichts zu sabotieren, und wo das Bündnis alles hält, nichts zu holen.
    setShares(sec, { dyna: 10, helix: 90 });
    expect(opBlocked(s, 'dyna', a, 'sabotage', sec)).toBe(t('game.blocked.noRival'));
    expect(opBlocked(s, 'dyna', a, 'infiltrate', sec)).toBe(t('coop.blocked.allyFull'));
    expect(opBlocked(s, 'dyna', a, 'subvert', sec)).toBe(t('coop.blocked.allyFull'));
    // Befestigen geht für den Verbündeten, auch ohne eigenen Anteil.
    setShares(sec, { helix: 60, ostrava: 30 });
    expect(opBlocked(s, 'dyna', a, 'fortify', sec)).toBeNull();
    expect(opBlocked(s, 'dyna', a, 'sabotage', sec)).toBeNull();
    // Im Versus bleibt es bei der alten Regel.
    const v = createGame(4711, 'normal', { mode: 'multi', humans: ['dyna', 'helix'] });
    const vs = sectorById(v, sec.id);
    setShares(vs, { helix: 60, ostrava: 30 });
    const va = ready(v, 'dyna', vs);
    expect(opBlocked(v, 'dyna', va, 'fortify', vs)).toBe(t('game.blocked.fortify', { n: 25 }));

    // Sabotage trifft das Kartell, nie den Verbündeten – auch wenn der der Stärkste ist.
    expect(applyCommand(s, { type: 'op', corp: 'dyna', agent: a.id, op: 'sabotage', sector: sec.id })).toBe(true);
    a.op!.chance = 1;
    a.op!.daysLeft = 1;
    tickDay(s);
    expect(sec.influence.helix).toBeGreaterThanOrEqual(60);
    expect(sec.influence.ostrava).toBeLessThan(30);

    // Die Absicherung eines Verbündeten behindert nicht, die des Kartells schon.
    setShares(sec, { helix: 40, ostrava: 40 });
    const b = ready(s, 'dyna', sec);
    sec.shield = 0;
    sec.shieldBy = null;
    sec.bulwark = 0;
    sec.bulwarkBy = null;
    const plain = opChance(s, 'dyna', b, 'infiltrate', sec);
    sec.shield = 20;
    sec.shieldBy = 'helix';
    expect(opChance(s, 'dyna', b, 'infiltrate', sec)).toBe(plain);
    sec.shieldBy = 'ostrava';
    expect(opChance(s, 'dyna', b, 'infiltrate', sec)).toBeLessThan(plain);
  });

  it('belohnt den Schulterschluss: Wer zugleich im selben Sektor operiert, hebt die Chance beider', () => {
    const s = coopGame(['dyna', 'helix']);
    const sec = s.sectors.find((x) => !x.hq)!;
    setShares(sec, { ostrava: 40 });
    sec.security = 9;
    const a = ready(s, 'dyna', sec);
    const b = ready(s, 'helix', sec);
    const alone = opChance(s, 'helix', b, 'infiltrate', sec);
    expect(applyCommand(s, { type: 'op', corp: 'dyna', agent: a.id, op: 'infiltrate', sector: sec.id })).toBe(true);
    const first = a.op!.chance;
    expect(a.op!.joint).toBeUndefined();
    expect(jointPartners(s, 'helix', sec.id)).toEqual([{ corp: 'dyna', agent: a.id }]);
    expect(opChance(s, 'helix', b, 'infiltrate', sec)).toBeCloseTo(alone + COOP_JOINT_BONUS, 6);
    expect(applyCommand(s, { type: 'op', corp: 'helix', agent: b.id, op: 'infiltrate', sector: sec.id })).toBe(true);
    expect(b.op!.joint).toBe(true);
    expect(b.op!.chance).toBeCloseTo(alone + COOP_JOINT_BONUS, 6);
    // Die laufende Operation des Partners zieht nach – einmal.
    expect(a.op!.joint).toBe(true);
    expect(a.op!.chance).toBeCloseTo(first + COOP_JOINT_BONUS, 6);
    expect(s.corps.dyna.stats.joint).toBe(1);
    expect(s.corps.helix.stats.joint).toBe(1);
    // Die eigenen Leute zählen nicht als Partner.
    expect(jointPartners(s, 'dyna', sec.id).map((p) => p.corp)).toEqual(['helix']);
    // Im Versus gibt es den Bonus nicht.
    const v = createGame(4711, 'normal', { mode: 'multi', humans: ['dyna', 'helix'] });
    expect(jointPartners(v, 'helix', sec.id)).toEqual([]);
  });
});

// ------------------------------------------------------------------- Kommandos

describe('Koop: Kommandos', () => {
  it('überweist Credits und Daten an Verbündete und weist alles andere ab', () => {
    const s = coopGame(['dyna', 'helix']);
    s.corps.dyna.credits = 1000.7;
    s.corps.dyna.data = 50;
    const helix = { credits: s.corps.helix.credits, data: s.corps.helix.data };
    const snap = (): string => hashState(s);
    let before = snap();
    const bad = (cmd: unknown): void => {
      expect(applyCommand(s, cmd as Command), JSON.stringify(cmd)).toBe(false);
      expect(snap(), JSON.stringify(cmd)).toBe(before);
    };
    bad({ type: 'transfer', corp: 'dyna', to: 'ostrava', credits: 100, data: 0 }); // Kartell
    bad({ type: 'transfer', corp: 'dyna', to: 'dyna', credits: 100, data: 0 }); // an sich selbst
    bad({ type: 'transfer', corp: 'dyna', to: 'helix', credits: 0, data: 0 }); // nichts
    bad({ type: 'transfer', corp: 'dyna', to: 'helix', credits: -5, data: 0 });
    bad({ type: 'transfer', corp: 'dyna', to: 'helix', credits: 10.5, data: 0 });
    bad({ type: 'transfer', corp: 'dyna', to: 'helix', credits: 1001, data: 0 }); // mehr als da ist
    bad({ type: 'transfer', corp: 'dyna', to: 'helix', credits: 100, data: 51 });
    bad({ type: 'transfer', corp: 'dyna', to: 'helix', credits: '100', data: 0 });
    bad({ type: 'transfer', corp: 'dyna', to: 'helix', credits: 1e12, data: 0 });
    bad({ type: 'transfer', corp: 'dyna', to: 'nobody', credits: 100, data: 0 });
    bad({ type: 'transfer', corp: 'ostrava', to: 'meridian', credits: 1, data: 0 }); // KI überweist nicht
    bad({ type: 'transfer', corp: 'dyna', to: 'helix' });

    expect(applyCommand(s, { type: 'transfer', corp: 'dyna', to: 'helix', credits: 400, data: 20 })).toBe(true);
    expect(s.corps.dyna.credits).toBeCloseTo(600.7, 6);
    expect(s.corps.dyna.data).toBe(30);
    expect(s.corps.helix.credits).toBe(helix.credits + 400);
    expect(s.corps.helix.data).toBe(helix.data + 20);
    expect(s.corps.dyna.stats.given).toBe(400);
    expect(s.corps.dyna.stats.dataGiven).toBe(20);
    expect(s.log.some((e) => e.key === 'coop.log.received' && e.audience === 'helix')).toBe(true);
    expect(transferBlocked(s, 'dyna', 'helix')).toBeNull();
    expect(transferBlocked(s, 'dyna', 'ostrava')).toBe('coop.blocked.notAllied');

    // Wer im Minus steht, überweist nichts.
    s.corps.dyna.credits = -50;
    before = snap();
    bad({ type: 'transfer', corp: 'dyna', to: 'helix', credits: 1, data: 0 });
    // Im Versus gibt es keine Überweisung.
    const v = createGame(4711, 'normal', { mode: 'multi', humans: ['dyna', 'helix'] });
    expect(applyCommand(v, { type: 'transfer', corp: 'dyna', to: 'helix', credits: 100, data: 0 })).toBe(false);
    // Nach Spielende geht nichts mehr.
    s.corps.dyna.credits = 500;
    s.resonance = 100;
    tickDay(s);
    expect(s.result?.reason).toBe('convergence');
    expect(applyCommand(s, { type: 'transfer', corp: 'dyna', to: 'helix', credits: 100, data: 0 })).toBe(false);
  });

  it('prüft Koop-Kommandos vom Draht: nur der eigene Konzern, nur saubere Felder', () => {
    const give = { type: 'transfer', corp: 'dyna', to: 'helix', credits: 100, data: 5, extra: 'x' };
    expect(parseCommand(give, 'dyna')).toEqual({ type: 'transfer', corp: 'dyna', to: 'helix', credits: 100, data: 5 });
    expect(parseCommand(give, 'helix')).toBeNull(); // fremder Konzern
    expect(parseCommand({ ...give, credits: -1 }, 'dyna')).toBeNull();
    expect(parseCommand({ ...give, credits: 1.5 }, 'dyna')).toBeNull();
    expect(parseCommand({ ...give, data: null }, 'dyna')).toBeNull();
    expect(parseCommand({ ...give, to: 'dyna' }, 'dyna')).toBeNull();
    expect(parseCommand({ ...give, to: '__proto__' }, 'dyna')).toBeNull();
    expect(parseCommand({ type: 'ping', corp: 'helix', sector: 'nrs', kind: 'help', day: 99 }, 'helix')).toEqual({ type: 'ping', corp: 'helix', sector: 'nrs', kind: 'help' });
    expect(parseCommand({ type: 'ping', corp: 'helix', sector: 'nrs', kind: 'help' }, 'dyna')).toBeNull();
    expect(parseCommand({ type: 'ping', corp: 'helix', sector: 'nrs', kind: 'boom' }, 'helix')).toBeNull();
    expect(parseCommand({ type: 'ping', corp: 'helix', sector: 'x'.repeat(40), kind: 'help' }, 'helix')).toBeNull();
    expect(parseCommand({ type: 'ping', corp: 'helix', sector: 7, kind: 'help' }, 'helix')).toBeNull();
    expect(parseCommand({ type: 'revive', corp: 'helix', ally: 'dyna' }, 'helix')).toEqual({ type: 'revive', corp: 'helix', ally: 'dyna' });
    expect(parseCommand({ type: 'revive', corp: 'helix', ally: 'dyna' }, 'ostrava')).toBeNull();
    expect(parseCommand({ type: 'revive', corp: 'helix', ally: 'nobody' }, 'helix')).toBeNull();
  });

  it('setzt, ersetzt, löscht und verjährt Signale – nur im Bündnis, nur auf echte Sektoren', () => {
    const s = coopGame(['dyna', 'helix']);
    const id = s.sectors[3].id;
    const other = s.sectors[5].id;
    expect(applyCommand(s, { type: 'ping', corp: 'dyna', sector: 'nowhere', kind: 'help' })).toBe(false);
    expect(applyCommand(s, { type: 'ping', corp: 'ostrava', sector: id, kind: 'help' })).toBe(false);
    expect(applyCommand(s, { type: 'ping', corp: 'dyna', sector: id, kind: 'clear' })).toBe(false);
    expect(applyCommand(s, { type: 'ping', corp: 'dyna', sector: id, kind: 'help' })).toBe(true);
    // Dasselbe Signal am selben Tag noch einmal: nichts zu tun.
    expect(applyCommand(s, { type: 'ping', corp: 'dyna', sector: id, kind: 'help' })).toBe(false);
    expect(activePings(s)).toEqual([{ corp: 'dyna', sector: id, kind: 'help', left: COOP_PING_DAYS }]);
    expect(applyCommand(s, { type: 'ping', corp: 'dyna', sector: other, kind: 'target' })).toBe(true);
    expect(applyCommand(s, { type: 'ping', corp: 'helix', sector: id, kind: 'help' })).toBe(true);
    expect(activePings(s).map((p) => [p.corp, p.sector, p.kind])).toEqual([['dyna', other, 'target'], ['helix', id, 'help']]);
    expect(applyCommand(s, { type: 'ping', corp: 'helix', sector: id, kind: 'clear' })).toBe(true);
    expect(s.corps.helix.ping).toBeNull();
    for (let d = 0; d < COOP_PING_DAYS - 1; d++) tickDay(s);
    expect(activePings(s)).toHaveLength(1);
    tickDay(s);
    expect(activePings(s)).toEqual([]);
    expect(s.corps.dyna.ping).toBeNull();
    // Der Spielstand bleibt reines JSON.
    expect(hashState(JSON.parse(JSON.stringify(s)))).toBe(hashState(s));
    // Im Versus gibt es keine Signale.
    const v = createGame(4711, 'normal', { mode: 'multi', humans: ['dyna', 'helix'] });
    expect(applyCommand(v, { type: 'ping', corp: 'dyna', sector: id, kind: 'help' })).toBe(false);
  });

  it('holt einen gefallenen Verbündeten zurück – gegen einen Preis, der steigt', () => {
    const s = coopGame(['dyna', 'helix']);
    const home = hqOf(s, 'dyna');
    expect(reviveBlocked(s, 'helix', 'dyna')).toBe('coop.blocked.notFallen');
    expect(applyCommand(s, { type: 'revive', corp: 'helix', ally: 'dyna' })).toBe(false);
    setShares(home, { dyna: 20, ostrava: 50, meridian: 25 });
    tickDay(s);
    expect(s.corps.dyna.alive).toBe(false);
    const agents = s.corps.dyna.agents.length;

    // Der Gefallene handelt nicht mehr – außer Signal und Rückkehr.
    const a = s.corps.dyna.agents[0];
    expect(applyCommand(s, { type: 'op', corp: 'dyna', agent: a.id, op: 'infiltrate', sector: home.id })).toBe(false);
    expect(applyCommand(s, { type: 'transfer', corp: 'dyna', to: 'helix', credits: 1, data: 0 })).toBe(false);
    expect(applyCommand(s, { type: 'ping', corp: 'dyna', sector: home.id, kind: 'help' })).toBe(true);

    expect(reviveCost(s, 'dyna')).toBe(COOP_REVIVE_COST);
    s.corps.helix.credits = COOP_REVIVE_COST - 1;
    expect(reviveBlocked(s, 'helix', 'dyna')).toBe('game.blocked.credits');
    expect(applyCommand(s, { type: 'revive', corp: 'helix', ally: 'dyna' })).toBe(false);
    expect(applyCommand(s, { type: 'revive', corp: 'ostrava', ally: 'dyna' })).toBe(false); // Kartell
    expect(applyCommand(s, { type: 'revive', corp: 'helix', ally: 'ostrava' })).toBe(false); // kein Verbündeter
    // Überweisen an den Gefallenen geht: So spart er auf die eigene Rückkehr.
    s.corps.helix.credits = COOP_REVIVE_COST + 500;
    expect(applyCommand(s, { type: 'transfer', corp: 'helix', to: 'dyna', credits: 100, data: 0 })).toBe(true);
    s.corps.helix.credits = COOP_REVIVE_COST + 500;

    expect(applyCommand(s, { type: 'revive', corp: 'helix', ally: 'dyna' })).toBe(true);
    const d = s.corps.dyna;
    expect(d.alive).toBe(true);
    expect(d.fate).toBeNull();
    expect(d.revived).toBe(1);
    expect(s.corps.helix.credits).toBe(500);
    expect(s.corps.helix.stats.revives).toBe(1);
    expect(home.influence.dyna).toBe(COOP_REVIVE_SHARE);
    expect(foeShare(s, home, 'dyna')).toBeLessThanOrEqual(100 - COOP_REVIVE_SHARE + 1e-9);
    expect(home.shield).toBeGreaterThan(0);
    expect(home.shieldBy).toBe('dyna');
    expect(d.agents.length).toBe(Math.max(2, agents));
    expect(d.agents.every((x) => x.status === 'idle' && x.location === home.id && x.op === null)).toBe(true);
    expect(d.credits).toBeGreaterThan(0);
    expect(d.ping).toBeNull();
    expect(humansOf(s)).toEqual(['dyna', 'helix']);
    checkInvariants(s);
    // Der Zurückgekehrte spielt wieder mit und übersteht den nächsten Tag.
    tickDay(s);
    expect(d.alive).toBe(true);
    expect(applyCommand(s, { type: 'op', corp: 'dyna', agent: d.agents[0].id, op: 'infiltrate', sector: home.id })).toBe(true);

    // Zweiter Fall: teurer. Diesmal zahlt er selbst.
    setShares(home, { dyna: 20, ostrava: 50, meridian: 25 });
    home.shield = 0;
    home.shieldBy = null;
    tickDay(s);
    expect(d.alive).toBe(false);
    expect(reviveCost(s, 'dyna')).toBe(COOP_REVIVE_COST + COOP_REVIVE_STEP);
    d.credits = COOP_REVIVE_COST + COOP_REVIVE_STEP;
    expect(applyCommand(s, { type: 'revive', corp: 'dyna', ally: 'dyna' })).toBe(true);
    expect(d.alive).toBe(true);
    expect(d.revived).toBe(2);
    expect(s.corps.dyna.stats.revives ?? 0).toBe(0);
    expect(hashState(JSON.parse(JSON.stringify(s)))).toBe(hashState(s));
  });

  it('gefallen und getrennt: Die KI übernimmt auch den Gefallenen, führt ihn nach der Rettung treuhänderisch und gibt ihn zurück', () => {
    const s = coopGame(['dyna', 'helix'], 77);
    for (let d = 0; d < 30; d++) tickDay(s);
    const home = hqOf(s, 'helix');
    setShares(home, { helix: 20, ostrava: 50, meridian: 25 });
    tickDay(s);
    expect(s.corps.helix.alive).toBe(false);
    expect(s.result).toBeNull();

    // Der Spieler ist weg: Die Übergabe gilt auch für den gefallenen Konzern (sonst stünde er nach der Rettung führerlos da).
    expect(applyCommand(s, { type: 'control', corp: 'helix', control: 'ai' })).toBe(true);
    expect(s.corps.helix.control).toBe('ai');
    expect(s.result).toBeNull();
    expect(inAlliance(s, 'helix')).toBe(true);
    // Ein Treuhänder zahlt seine Rückkehr nicht selbst; der Verbündete kann ihn holen.
    s.corps.helix.credits = 99_999;
    expect(reviveBlocked(s, 'helix', 'helix')).not.toBeNull();
    expect(applyCommand(s, { type: 'revive', corp: 'helix', ally: 'helix' })).toBe(false);
    s.corps.dyna.credits = COOP_REVIVE_COST + 1000;
    expect(applyCommand(s, { type: 'revive', corp: 'dyna', ally: 'helix' })).toBe(true);
    const h = s.corps.helix;
    expect(h.alive).toBe(true);
    expect(h.control).toBe('ai');
    expect(humansOf(s)).toEqual(['dyna']);

    // Er steht nicht still: Die Treuhänder-KI zieht für ihn, ohne Vorhaben und ohne den Verbündeten zu verdrängen.
    const total = (): number => s.sectors.reduce((n, sec) => n + sec.influence.helix, 0);
    const before = total();
    const bot = { rng: 3 };
    for (let d = 0; d < 60 && !s.result; d++) {
      coopBotTurn(s, 'dyna', bot);
      tickDay(s);
      expect(h.plan).toBeNull();
      checkInvariants(s);
    }
    expect(s.result).toBeNull();
    expect(h.alive).toBe(true);
    expect(total()).toBeGreaterThan(before);
    // Agenten bleiben stehen, solange die KI führt.
    expect(h.agents.every((a) => a.status !== 'op')).toBe(true);

    // Der Spieler kommt wieder: Er bekommt seinen Konzern zurück und kann sofort handeln.
    expect(applyCommand(s, { type: 'control', corp: 'helix', control: 'human' })).toBe(true);
    expect(humansOf(s)).toEqual(['dyna', 'helix']);
    const a = h.agents.find((x) => x.status === 'idle')!;
    h.credits = Math.max(h.credits, 2000);
    const open = s.sectors.find((sec) => opBlocked(s, 'helix', a, 'infiltrate', sec) === null)!;
    expect(applyCommand(s, { type: 'op', corp: 'helix', agent: a.id, op: 'infiltrate', sector: open.id })).toBe(true);

    // Auch umgekehrt: fällt ein Treuhänder, bleibt er Treuhänder, und die Rückkehr des Spielers gilt schon vor der Rettung.
    expect(applyCommand(s, { type: 'control', corp: 'helix', control: 'ai' })).toBe(true);
    home.shield = 0;
    home.shieldBy = null;
    setShares(home, { helix: 20, ostrava: 50, meridian: 25 });
    tickDay(s);
    expect(h.alive).toBe(false);
    expect(h.control).toBe('ai');
    expect(applyCommand(s, { type: 'control', corp: 'helix', control: 'human' })).toBe(true);
    expect(h.control).toBe('human');
    expect(h.alive).toBe(false);
    h.credits = reviveCost(s, 'helix');
    expect(applyCommand(s, { type: 'revive', corp: 'helix', ally: 'helix' })).toBe(true);
    expect(humansOf(s)).toEqual(['dyna', 'helix']);
    expect(hashState(JSON.parse(JSON.stringify(s)))).toBe(hashState(s));

    // Im Versus bleibt es dabei: Wer ausgeschieden ist, wechselt die Führung nicht mehr.
    const v = createGame(77, 'normal', { mode: 'multi', humans: ['dyna', 'helix'] });
    v.day = 100;
    setShares(hqOf(v, 'helix'), { helix: 20, ostrava: 75 });
    tickDay(v);
    expect(v.corps.helix.alive).toBe(false);
    expect(applyCommand(v, { type: 'control', corp: 'helix', control: 'ai' })).toBe(false);
  });
});

// ------------------------------------------------------------ Sieg und Niederlage

describe('Koop: Sieg und Niederlage', () => {
  /** Gibt einer Seite genau n Sektoren (der Rest geht an die andere), ohne die Hauptquartiere anzutasten. */
  function carve(s: GameState, allianceSectors: number): void {
    const [a] = allianceOf(s);
    const [k] = cartelOf(s);
    let ours = s.sectors.filter((x) => x.hq && inAlliance(s, x.hq)).length;
    for (const sec of s.sectors) {
      if (sec.hq) {
        setShares(sec, { [sec.hq]: 90 });
        continue;
      }
      if (ours < allianceSectors) {
        setShares(sec, { [a]: 80 });
        ours++;
      } else setShares(sec, { [k]: 80 });
    }
  }

  it('gewinnt das Bündnis gemeinsam, sobald es sein Ziel hält', () => {
    const s = coopGame(['dyna', 'helix']);
    carve(s, winTargetOf(s, 'dyna') - 1);
    // Das Kartell hält den Rest, aber weniger als sein Ziel.
    expect(sideSectors(s, 'ostrava')).toBeLessThan(winTargetOf(s, 'ostrava'));
    tickDay(s);
    expect(s.result).toBeNull();
    const free = s.sectors.find((x) => !x.hq && controller(x) === 'ostrava')!;
    // Gemeinsam gehalten genügt: keiner der beiden hat allein die Hälfte.
    setShares(free, { dyna: 38, helix: 38, ostrava: 24 });
    expect(controller(free)).toBeNull();
    tickDay(s);
    expect(s.result).toMatchObject({ reason: 'dominion', alliance: 'won' });
    expect(inAlliance(s, s.result!.winner!)).toBe(true);
    expect(outcomeOf(s, 'dyna')).toBe('dominion');
    expect(outcomeOf(s, 'helix')).toBe('dominion');
    expect(outcomeOf(s, 'ostrava')).toBe('takeover');
    checkInvariants(s);
  });

  it('zählt den Sieg auch für den, der unterwegs gefallen ist', () => {
    const s = coopGame(['dyna', 'helix', 'ostrava']);
    setShares(hqOf(s, 'ostrava'), { ostrava: 20, meridian: 75 });
    tickDay(s);
    expect(s.corps.ostrava.alive).toBe(false);
    expect(s.result).toBeNull();
    carve(s, winTargetOf(s, 'dyna'));
    setShares(hqOf(s, 'ostrava'), { meridian: 90 });
    for (const sec of s.sectors) if (!sec.hq) setShares(sec, { dyna: 80 });
    tickDay(s);
    expect(s.result?.alliance).toBe('won');
    expect(outcomeOf(s, 'ostrava')).toBe('dominion');
  });

  it('verliert das Bündnis gemeinsam: Ziel des Kartells, Konvergenz, alle Hauptquartiere gefallen', () => {
    // Das Kartell erreicht sein Ziel.
    const a = coopGame(['dyna', 'helix']);
    carve(a, a.sectors.length - winTargetOf(a, 'ostrava'));
    tickDay(a);
    expect(a.result).toMatchObject({ reason: 'dominion', alliance: 'lost' });
    expect(inAlliance(a, a.result!.winner!)).toBe(false);
    expect(outcomeOf(a, 'dyna')).toBe('takeover');
    expect(outcomeOf(a, 'helix')).toBe('takeover');
    checkInvariants(a);

    // Konvergenz: niemand gewinnt.
    const b = coopGame(['dyna', 'helix']);
    b.resonance = 100;
    tickDay(b);
    expect(b.result).toMatchObject({ reason: 'convergence', winner: null, alliance: 'lost' });
    expect(outcomeOf(b, 'dyna')).toBe('convergence');

    // Ein Hauptquartier fällt: weiter. Das zweite fällt: vorbei.
    const c = coopGame(['dyna', 'helix']);
    setShares(hqOf(c, 'dyna'), { dyna: 10, ostrava: 80 });
    tickDay(c);
    expect(c.result).toBeNull();
    setShares(hqOf(c, 'helix'), { helix: 10, meridian: 80 });
    tickDay(c);
    expect(c.result).toMatchObject({ reason: 'eliminated', alliance: 'lost' });
    expect(outcomeOf(c, 'dyna')).toBe('takeover');
    checkInvariants(c);
  });

  it('gewinnt das Bündnis auch, wenn das ganze Kartell geschluckt ist, und in der Marktbereinigung, wer seinem Ziel näher ist', () => {
    const s = coopGame(['dyna', 'helix', 'ostrava']);
    // Das Kartell ist hier ein einziger Konzern.
    expect(cartelOf(s)).toEqual(['meridian']);
    setShares(hqOf(s, 'meridian'), { meridian: 30, dyna: 25, helix: 25, ostrava: 15 });
    tickDay(s);
    expect(s.corps.meridian.alive).toBe(false);
    expect(s.result?.alliance).toBe('won');
    expect(['dominion', 'laststanding']).toContain(s.result?.reason);

    // Marktbereinigung: Beide Ziele sinken; das Bündnis liegt knapp unter seinem Ziel und gewinnt am Stichtag.
    const m = coopGame(['dyna', 'helix']);
    carve(m, winTargetOf(m, 'dyna') - 1);
    m.day = COOP_RULES.endgameDay - 2;
    tickDay(m);
    expect(m.result).toBeNull();
    tickDay(m);
    expect(m.day).toBe(COOP_RULES.endgameDay);
    expect(m.result).toMatchObject({ reason: 'dominion', alliance: 'won' });
    expect(m.log.some((e) => e.key === 'coop.log.endgame')).toBe(true);
  });

  it('führt den Konzern eines ausgefallenen Spielers treuhänderisch: Er bleibt im Bündnis und schadet ihm nicht', () => {
    const s = coopGame(['dyna', 'helix'], 31);
    for (let d = 0; d < 20; d++) tickDay(s);
    expect(applyCommand(s, { type: 'control', corp: 'helix', control: 'ai' })).toBe(true);
    expect(inAlliance(s, 'helix')).toBe(true);
    const bot = { rng: 5 };
    for (let d = 0; d < 200 && !s.result; d++) {
      const before = s.sectors.map((sec) => sec.influence.dyna);
      const mine = s.corps.dyna.agents.map((a) => a.op?.sector);
      coopBotTurn(s, 'dyna', bot);
      // Was der Treuhänder an diesem Tag gewinnt, geht nie zulasten des Verbündeten: geprüft an Sektoren ohne Kartell.
      const quiet = s.sectors.map((sec) => foeShare(s, sec, 'dyna') === 0 && !mine.includes(sec.id));
      tickDay(s);
      s.sectors.forEach((sec, i) => {
        if (quiet[i] && foeShare(s, sec, 'dyna') === 0 && sec.influence.dyna < before[i] - 1e-9) expect(`${sec.id} Tag ${s.day}: ${before[i]} -> ${sec.influence.dyna}`).toBe('');
      });
      checkInvariants(s);
      // Kein Vorhaben eines Treuhänders, und keines des Kartells gegen sich selbst.
      expect(s.corps.helix.plan).toBeNull();
      for (const k of cartelOf(s)) {
        const v = s.corps[k].plan?.victim;
        if (v) expect(inAlliance(s, v), `Tag ${s.day}: ${k} gegen ${v}`).toBe(true);
      }
    }
    // Zurück an den Menschen: weiter im Bündnis.
    if (!s.result && s.corps.helix.alive) {
      expect(applyCommand(s, { type: 'control', corp: 'helix', control: 'human' })).toBe(true);
      expect(humansOf(s)).toContain('helix');
    }
  });
});

// ------------------------------------------------------------------- Determinismus

describe('Koop: Determinismus', () => {
  it('gleicher Startwert, gleiche Partie; der Mitschnitt der Kommandos führt zum selben Stand', { timeout: 120_000 }, () => {
    for (const humans of [['dyna', 'helix'], ['helix', 'ostrava', 'meridian']] as FactionId[][]) {
      const a = playCoop(808, humans, 260);
      const b = playCoop(808, humans, 260);
      expect(hashState(b.s)).toBe(hashState(a.s));
      checkInvariants(a.s);
      // Koop-Kommandos kamen vor.
      const kinds = new Set(a.tape.flat().map((c) => c.type));
      expect(kinds.has('op')).toBe(true);

      // Derselbe Kommandostrom über applyTurn, je Tag nach Konzern sortiert, mitten drin einmal durch JSON.
      let r = createGame(808, 'normal', { mode: 'multi', humans, coop: true });
      a.tape.forEach((day, i) => {
        const byCorp: TurnCommands = {};
        for (const cmd of day) ((byCorp[cmd.corp] ??= []) as Command[]).push(cmd);
        applyTurn(r, byCorp);
        if (i === 120) r = JSON.parse(JSON.stringify(r)) as GameState;
      });
      expect(hashState(r)).toBe(hashState(a.s));
    }
  });

  it('bleibt mit zufällig handelnden Verbündeten stabil, auch mit unsinnigen Koop-Kommandos', { timeout: 60_000 }, () => {
    for (let seed = 1; seed <= 12; seed++) {
      const humans = combos(seed % 2 ? 2 : 3)[seed % 4];
      const s = coopGame(humans, seed * 13);
      let rng = seed * 7919;
      const rnd = (): number => {
        rng = (Math.imul(rng, 1103515245) + 12345) | 0;
        return ((rng >>> 8) & 0xffff) / 0x10000;
      };
      const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];
      for (let d = 0; d < 320 && !s.result; d++) {
        for (const h of humans) {
          const c = s.corps[h];
          const cmds: Command[] = [
            { type: 'transfer', corp: h, to: pick(FACTION_IDS), credits: Math.floor(rnd() * 800), data: Math.floor(rnd() * 20) },
            { type: 'ping', corp: h, sector: pick(s.sectors).id, kind: pick(['help', 'target', 'clear'] as const) },
            { type: 'revive', corp: h, ally: pick(FACTION_IDS) },
          ];
          if (rnd() < 0.3) applyCommand(s, pick(cmds));
          for (const a of c.agents) {
            if (a.status === 'idle' && rnd() < 0.6) {
              applyCommand(s, { type: 'op', corp: h, agent: a.id, op: pick(['infiltrate', 'subvert', 'sabotage', 'fortify', 'datamine', 'purge', 'dampen'] as const), sector: pick(s.sectors).id });
            }
          }
          const p = c.pendingEvent;
          if (p) for (let i = 0; i < 4; i++) if (applyCommand(s, { type: 'event', corp: h, event: p.id, choice: i })) break;
        }
        tickDay(s);
        checkInvariants(s);
      }
      expect(hashState(JSON.parse(JSON.stringify(s)))).toBe(hashState(s));
    }
  });

  it('zwei Rechner im Gleichschritt spielen eine Koop-Partie mit Überweisung, Signal und Rettung ohne Abweichung', { timeout: 120_000 }, () => {
    const scheduler = new VirtualScheduler();
    const hub = new LoopbackHub({ scheduler, seed: 5, latencyMs: 30, jitterMs: 20, hostId: 0 });
    const humans: FactionId[] = ['dyna', 'helix'];
    const corpOf = (id: number): FactionId => humans[id];
    const seed = 20261114;
    const peers = [0, 1].map((id) => {
      const transport = hub.createTransport(id);
      void transport.connect();
      const history = new Map<number, string>();
      const events: LockstepEvent[] = [];
      const session = new LockstepSession<GameState, Command>({
        transport,
        localId: id,
        players: [0, 1],
        hostId: 0,
        state: createGame(seed, 'normal', { mode: 'multi', humans, coop: true }),
        scheduler,
        turnMs: 100,
        turnsPerTick: 2,
        minResyncIntervalMs: 0,
        callbacks: {
          parseCommand: (raw, playerId) => parseCommand(raw, corpOf(playerId)),
          applyTurn(state, turn, byPlayer, info) {
            const byCorp: TurnCommands = {};
            for (const p of byPlayer) if (p.commands.length) byCorp[corpOf(p.playerId)] = p.commands;
            applyCommands(state, byCorp);
            if (info.tick) tickDay(state);
            history.set(turn, hashState(state));
          },
          hash: (state) => hashState(state),
          serialize: (state) => JSON.stringify(state),
          deserialize: (text) => JSON.parse(text) as GameState,
          onPlayerDropped: (state, playerId) => void applyCommand(state, { type: 'control', corp: corpOf(playerId), control: 'ai' }),
          onPlayerRejoined: (state, playerId) => void applyCommand(state, { type: 'control', corp: corpOf(playerId), control: 'human' }),
        },
      });
      session.on((e) => events.push(e));
      return { id, session, history, events, bot: { rng: 77 + id }, day: -1 };
    });
    for (const p of peers) p.session.start();

    const seen = new Set<string>();
    let extra: ((p: (typeof peers)[number]) => void) | null = null;
    const run = (done: () => boolean, maxMs: number): boolean => {
      const end = scheduler.now() + maxMs;
      while (!done()) {
        if (scheduler.now() >= end) return false;
        for (const p of peers) {
          const s = p.session.state;
          if (p.session.status !== 'running' || !s || s.result || p.day === s.day) continue;
          p.day = s.day;
          // Jeder spielt aus seiner Sicht des Stands; was verspätet unzulässig wird, lehnt die Simulation ab.
          coopBotTurn(s, corpOf(p.id), p.bot, {}, (cmd) => {
            seen.add(cmd.type);
            return p.session.issue(cmd) !== null;
          });
          extra?.(p);
        }
        scheduler.advance(20);
      }
      return true;
    };
    const same = (): number => {
      let compared = 0;
      for (const [turn, h] of peers[0].history) {
        const other = peers[1].history.get(turn);
        if (other === undefined) continue;
        expect(other, `Zug ${turn}`).toBe(h);
        compared++;
      }
      return compared;
    };
    const state = (): GameState => peers[0].session.state!;

    expect(run(() => peers.every((p) => (p.session.state?.day ?? 0) >= 60), 600_000)).toBe(true);
    // Überweisung und Signal ausdrücklich, damit sie sicher über den Draht gegangen sind.
    extra = (p) => {
      if (p.id === 0) {
        p.session.issue({ type: 'transfer', corp: 'dyna', to: 'helix', credits: 50, data: 1 });
        p.session.issue({ type: 'ping', corp: 'dyna', sector: p.session.state!.sectors[2].id, kind: 'target' });
      } else {
        // Ein fremdes Kommando wird vom Empfänger verworfen (parseCommand), ohne dass jemand abweicht.
        p.session.issue({ type: 'transfer', corp: 'dyna', to: 'helix', credits: 5000, data: 0 });
      }
    };
    const given = state().corps.dyna.stats.given ?? 0;
    const day = state().day;
    expect(run(() => peers.every((p) => (p.session.state?.day ?? 0) >= day + 6), 600_000)).toBe(true);
    extra = null;
    expect(state().corps.dyna.stats.given ?? 0).toBeGreaterThanOrEqual(given + 50);
    expect((state().corps.dyna.stats.given ?? 0) - given).toBeLessThan(5000);
    expect(peers.every((p) => p.session.state!.corps.dyna.ping?.kind === 'target')).toBe(true);

    // Ein Hauptquartier fällt (auf beiden Rechnern derselbe Eingriff im selben Zug), der Partner holt ihn zurück.
    const at = Math.max(...peers.map((p) => p.session.turn)) + 4;
    expect(run(() => peers.every((p) => p.session.turn >= at), 60_000)).toBe(true);
    for (const p of peers) {
      const s = p.session.state!;
      expect(p.session.turn).toBe(at);
      setShares(hqOf(s, 'helix'), { helix: 10, ostrava: 45, meridian: 40 });
      s.corps.dyna.credits += 6000;
    }
    expect(run(() => peers.every((p) => p.session.state!.corps.helix.revived === 1), 600_000)).toBe(true);
    const from = state().day;
    expect(run(() => peers.every((p) => (p.session.state?.day ?? 0) >= from + 40 || p.session.state?.result != null), 600_000)).toBe(true);

    expect(same()).toBeGreaterThan(200);
    for (const p of peers) {
      expect(p.events.filter((e) => e.type === 'desync')).toEqual([]);
      expect(p.events.filter((e) => e.type === 'error')).toEqual([]);
    }
    expect(seen.has('op')).toBe(true);
    expect(seen.has('revive')).toBe(true);
    expect(hashState(peers[1].session.state)).toBe(hashState(peers[0].session.state));
  });
});

// ------------------------------------------------------------------------ Balance

describe('Koop: Balance mit Testspielern', () => {
  /**
   * Ziel je Karte, Bündnisgröße und Besetzung: normal 40–60 %, leicht 70–90 %, schwer 15–30 %, Besetzungen
   * höchstens grob 20 Punkte auseinander. Eingestellt und geprüft mit 300 Startwerten je Besetzung (Tabellen in
   * docs/MULTIPLAYER.md, Abschnitt 2.9); dieser Test rechnet eine kleine Stichprobe nach, die Schranken lassen
   * ihr Luft. COOP_SEEDS, COOP_DIFFS=leicht,normal,schwer und COOP_MAPS=world,medi,tide für einen Messlauf.
   */
  it('hält das Bündnis auf jeder Karte im Korridor: kein Spaziergang, keine Wand, und nicht nur über die Marktbereinigung', { timeout: 900_000 }, () => {
    const seeds = Number(ENV.COOP_SEEDS ?? 6);
    const diffs = (ENV.COOP_DIFFS ?? 'normal').split(',') as Difficulty[];
    const maps = (ENV.COOP_MAPS ?? MAPS.map((m) => m.id).join(',')).split(',');
    const lines: string[] = [];
    const rates: Record<string, number> = {};
    let regular = 0;
    let won = 0;
    for (const map of maps) {
      for (const n of [2, 3]) {
        for (const diff of diffs) {
          const games: GameState[] = [];
          const per: string[] = [];
          let late = 0;
          for (const humans of combos(n)) {
            let w = 0;
            for (let i = 0; i < seeds; i++) {
              const { s } = playCoop(1000 + i * 77 + n, humans, 1500, diff, { setup: { map } });
              checkInvariants(s);
              // Jede Partie findet ein Ende.
              expect(s.result, `${map} ${humans.join('+')}/${i}`).not.toBeNull();
              games.push(s);
              const dropped = s.day >= COOP_RULES.endgameDay;
              if (dropped) late++;
              if (s.result?.alliance === 'won') {
                w++;
                if (diff === 'normal') {
                  won++;
                  if (!dropped) regular++;
                }
              }
            }
            per.push(`${humans.map((h) => h[0]).join('')}:${w}/${seeds}`);
          }
          const wins = games.filter((g) => g.result?.alliance === 'won').length;
          const rate = wins / games.length;
          rates[`${map}/${n}/${diff}`] = rate;
          const med = median(games.map((g) => g.day));
          const hist: Record<string, number> = {};
          for (const g of games) {
            const k = `${g.result!.alliance}/${g.result!.reason}`;
            hist[k] = (hist[k] ?? 0) + 1;
          }
          lines.push(
            `${map.padEnd(6)}${n} Menschen ${diff.padEnd(6)} Siege ${String(Math.round(rate * 100)).padStart(3)} %, Median Tag ${med}, längste ${Math.max(...games.map((g) => g.day))}, ` +
              `nach Beginn der Marktbereinigung ${Math.round((late / games.length) * 100)} % | ${Object.entries(hist).map(([k, v]) => `${k} ${v}`).join(', ')} | ${per.join(' ')}`,
          );
          // Keine Partie läuft über die letzte Stufe der Marktbereinigung hinaus.
          expect(Math.max(...games.map((g) => g.day)), lines[lines.length - 1]).toBeLessThanOrEqual(COOP_RULES.endgameDay + 8 * COOP_RULES.endgameStep);
          if (diff === 'normal') {
            // Zielkorridor 40–60 %; die Schranken hier lassen der kleinen Stichprobe Luft.
            expect(rate, lines[lines.length - 1]).toBeGreaterThanOrEqual(0.25);
            expect(rate, lines[lines.length - 1]).toBeLessThanOrEqual(0.75);
            // Partielänge: grob 250 bis 500 Tage im Median (auf Mare Nostrum zu zweit gemessen knapp darunter).
            expect(med, lines[lines.length - 1]).toBeGreaterThanOrEqual(200);
            expect(med, lines[lines.length - 1]).toBeLessThanOrEqual(500);
          }
        }
        if (diffs.includes('leicht') && diffs.includes('normal')) expect(rates[`${map}/${n}/leicht`]).toBeGreaterThan(rates[`${map}/${n}/normal`]);
        if (diffs.includes('schwer') && diffs.includes('normal')) expect(rates[`${map}/${n}/schwer`]).toBeLessThan(rates[`${map}/${n}/normal`]);
      }
    }
    console.log(
      `Koop-Balance (Testspieler als Mannschaft, ${seeds} Startwerte je Besetzung)\n${lines.join('\n')}\n` +
        `Siege des Bündnisses auf „normal“ vor der Marktbereinigung: ${regular}/${won}`,
    );
    // Ein Bündnis gewinnt auch regulär: Vor dem Umbau der Ziele fiel fast jeder Sieg erst unter gesenktem Ziel (rund 9 von 10).
    if (diffs.includes('normal')) expect(regular / Math.max(1, won)).toBeGreaterThanOrEqual(0.3);
  });

  it('stuft die Schwierigkeit über die Gegenwehr ab: leicht über normal über schwer', { timeout: 900_000 }, () => {
    const wins: Record<string, number> = { leicht: 0, normal: 0, schwer: 0 };
    let n = 0;
    for (const humans of [['dyna', 'ostrava'], ['helix', 'meridian'], ['dyna', 'helix', 'meridian']] as FactionId[][]) {
      for (let i = 0; i < 8; i++) {
        for (const diff of ['leicht', 'normal', 'schwer'] as const) {
          if (playCoop(3000 + i * 53 + humans.length, humans, 1500, diff).s.result?.alliance === 'won') wins[diff]++;
        }
        n++;
      }
    }
    console.log(`Koop nach Schwierigkeit (${n} Partien je Stufe): leicht ${wins.leicht}, normal ${wins.normal}, schwer ${wins.schwer}`);
    expect(wins.leicht).toBeGreaterThan(wins.normal);
    expect(wins.normal).toBeGreaterThan(wins.schwer);
    // Keine Stufe ist geschenkt oder aussichtslos.
    expect(wins.leicht / n).toBeGreaterThanOrEqual(0.55);
    expect(wins.schwer / n).toBeLessThanOrEqual(0.45);
  });

  it('lässt eine Mannschaft nicht schlechter abschneiden als dieselben Spieler, wenn jeder für sich spielt', { timeout: 900_000 }, () => {
    // Weltkarte, alle Besetzungen. Gemessen mit 150 Startwerten je Besetzung: zu zweit 52 % gegen 49 %, zu dritt
    // 49 % gegen 28 % – je mehr Verbündete, desto mehr zählt das Zusammenspiel. (Auf Mare Nostrum und Tidewater
    // schneiden die Testspieler zu zweit ohne ihre Hilfsdienste besser ab: Sie helfen dort zu oft, wo es nichts
    // zu retten gibt. Das ist eine Schwäche der Testspieler, keine Zusage dieses Tests.)
    let team = 0;
    let solo = 0;
    let n = 0;
    for (const humans of [...combos(2), ...combos(3)]) {
      for (let i = 0; i < 4; i++) {
        if (playCoop(2000 + i * 31, humans, 1500, 'normal').s.result?.alliance === 'won') team++;
        if (playCoop(2000 + i * 31, humans, 1500, 'normal', { team: false }).s.result?.alliance === 'won') solo++;
        n++;
      }
    }
    console.log(`Koop: Mannschaft ${team}/${n} Siege, jeder für sich ${solo}/${n}`);
    expect(team).toBeGreaterThanOrEqual(solo);
  });

  it('kennt Faktoren, Ziele und Gegenwehr für jede mögliche Bündnisgröße', () => {
    expect(COOP_AI[2].activity).toBeGreaterThan(1);
    expect(COOP_AI[3].activity).toBeGreaterThan(COOP_AI[2].activity);
    for (const n of [2, 3]) {
      expect(coopPossible(n)).toBe(true);
      expect(COOP_RULES.allianceTargetAdd[n]).toBeGreaterThan(COOP_RULES.cartelTargetAdd);
      expect(COOP_RULES.bandLead[n]).toBeGreaterThan(0);
    }
    // Zu dritt hält das Bündnis mehr: höheres Ziel, und das Kartell lässt ihm mehr Vorsprung.
    expect(COOP_RULES.allianceTargetAdd[3]).toBeGreaterThan(COOP_RULES.allianceTargetAdd[2]);
    expect(COOP_RULES.bandLead[3]).toBeGreaterThan(COOP_RULES.bandLead[2]);
    expect(COOP_RULES.bandShift.leicht).toBeGreaterThan(0);
    expect(COOP_RULES.bandShift.normal).toBe(0);
    expect(COOP_RULES.bandShift.schwer).toBeLessThan(0);
  });
});

// ------------------------------------------------------------------------ Wertung

describe('Koop: Wertung und Vermerke', () => {
  const wonGame = (): GameState => {
    const s = coopGame(['dyna', 'helix'], 5, 'schwer');
    for (const sec of s.sectors) if (!sec.hq) setShares(sec, { dyna: 30, helix: 40 });
    s.corps.helix.stats.revives = 1;
    s.corps.helix.stats.joint = COOP_LIMITS.shoulder;
    s.corps.helix.stats.given = 1000;
    tickDay(s);
    expect(s.result?.alliance).toBe('won');
    return s;
  };

  it('wertet das gemeinsame Ergebnis und den eigenen Beitrag, je Spieler einmal', () => {
    const s = wonGame();
    const helix = scoreCoopRun(s, 'helix');
    const dyna = scoreCoopRun(s, 'dyna');
    expect(helix.score).toBeGreaterThan(dyna.score);
    expect(helix.breakdown.some((l) => l.label === 'coop.score.win')).toBe(true);
    expect(helix.breakdown.some((l) => l.label === 'coop.score.revives')).toBe(true);
    expect(dyna.breakdown.some((l) => l.label === 'coop.score.revives')).toBe(false);
    for (const l of helix.breakdown) expect(hasKey(l.label), l.label).toBe(true);

    const p0 = newProfile();
    expect(coopRunPending(p0, s, 'helix')).toBe(true);
    expect(coopRunPending(p0, s, 'ostrava')).toBe(false);
    const r = finishCoopRun(p0, s, 'helix', new Date('2026-11-14T10:00:00Z'))!;
    expect(r.profile.coopRuns).toBe(1);
    expect(r.profile.coopWins).toBe(1);
    // Die Solo-Laufbahn bleibt unberührt.
    expect(r.profile.runs).toBe(0);
    expect(r.profile.wins).toBe(0);
    expect(r.profile.bestScore).toBe(0);
    expect(r.newAchievements.sort()).toEqual(['coop_lifeline', 'coop_shoulder', 'coop_win', 'coop_win_schwer']);
    const bonus = COOP_ACHIEVEMENTS.reduce((a, b) => a + b.points, 0);
    expect(r.pointsEarned).toBe(pointsFor(r.score.score) + bonus);
    expect(r.profile.points).toBe(r.pointsEarned);
    expect(r.profile.history).toHaveLength(1);
    expect(r.profile.history[0]).toMatchObject({ coop: true, ending: 'dominion', difficulty: 'schwer' });
    // Dieselbe Partie noch einmal (Rückkehr in die Sitzung): nichts.
    expect(finishCoopRun(r.profile, s, 'helix')).toBeNull();
    // Das Profil übersteht Speichern und Laden.
    const back = JSON.parse(JSON.stringify(r.profile)) as unknown;
    expect(finishCoopRun(back as typeof r.profile, s, 'helix')).toBeNull();

    // Versus-Partien und laufende Partien werden hier nicht gewertet.
    const v = createGame(5, 'normal', { mode: 'multi', humans: ['dyna', 'helix'] });
    expect(finishCoopRun(p0, v, 'dyna')).toBeNull();
    expect(finishCoopRun(p0, coopGame(), 'dyna')).toBeNull();

    // Eine Niederlage bringt weniger, aber etwas.
    const lost = coopGame(['dyna', 'helix']);
    for (const sec of lost.sectors) if (!sec.hq) setShares(sec, { ostrava: 80 });
    tickDay(lost);
    expect(lost.result?.alliance).toBe('lost');
    const l = finishCoopRun(p0, lost, 'dyna')!;
    expect(l.profile.coopRuns).toBe(1);
    expect(l.profile.coopWins ?? 0).toBe(0);
    expect(l.newAchievements).toEqual([]);
    expect(l.score.score).toBeLessThan(dyna.score);
  });

  it('beschriftet Vermerke und alle Koop-Texte auf Englisch und Deutsch', () => {
    const ids = COOP_ACHIEVEMENTS.map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const lang of ['en', 'de']) {
      expect(LANGS.some((l) => l.code === lang)).toBe(true);
      setLang(lang);
      for (const a of COOP_ACHIEVEMENTS) {
        expect(a.id).toMatch(/^[a-z0-9_]+$/);
        expect(a.name, `${lang}: ${a.id}`).not.toMatch(/^coop\./);
        expect(a.desc, `${lang}: ${a.id}`).not.toMatch(/[{}]|^coop\./);
        // Solo-Wertung: nie.
        expect(a.check(coopGame(), { doctrine: 'board', mandates: [], conditions: [], difficulty: 'normal' } as never, newProfile())).toBe(false);
      }
    }
    setLang('en');
  });
});
