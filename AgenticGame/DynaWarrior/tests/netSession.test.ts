import { describe, expect, it } from 'vitest';
import { rollConditions } from '../src/game/modifiers';
import { hashState, isBuildId, type StartInfo, type StartPlayer } from '../src/net';
import { BUILD_ID, createNetGame, planGame } from '../src/netSession';

const player = (id: number, faction: string | null, doctrine?: string): StartPlayer => ({
  id, name: `P${id + 1}`, faction, setup: doctrine === undefined ? {} : { doctrine },
});
const start = (players: StartPlayer[], setup: StartInfo['setup'] = {}, seed = 4242, localId = 0): StartInfo => ({
  setup, seed, players, hostId: 0, localId, resumed: false,
});

describe('Netzpartie: Aufbau aus den Startdaten der Lobby', () => {
  it('hat eine gültige Build-Kennung', () => {
    expect(isBuildId(BUILD_ID)).toBe(true);
    expect(BUILD_ID).toMatch(/^\d+\.\d+\.\d+\+s\d+\.r\d+$/);
  });

  it('ordnet Plätze, Doktrinen und Schwierigkeit zu', () => {
    const plan = planGame(start([player(0, 'meridian', 'ghost'), player(2, 'helix', 'nonsense')], { difficulty: 'schwer' }));
    expect(plan.players.map((p) => [p.id, p.corp, p.doctrine])).toEqual([[0, 'meridian', 'ghost'], [2, 'helix', 'board']]);
    // Feste Konzernreihenfolge, unabhängig von den Plätzen.
    expect(plan.humans).toEqual(['helix', 'meridian']);
    expect(plan.difficulty).toBe('schwer');
    expect(planGame(start([player(0, 'dyna')], { difficulty: 'constructor' })).difficulty).toBe('normal');
    expect(planGame(start([player(0, 'dyna')], {})).difficulty).toBe('normal');
  });

  it('würfelt die Weltlagen wie das Einzelspiel aus dem Startwert', () => {
    const plan = planGame(start([player(0, 'dyna'), player(1, 'helix')], {}, 777));
    expect(plan.conditions).toEqual(rollConditions({ rng: (777 ^ 0x51ed270b) | 0 }));
    expect(plan.conditions).toHaveLength(2);
  });

  it('gibt Spielern ohne oder mit doppeltem Konzern den ersten freien – auf jedem Rechner denselben', () => {
    const players = [player(3, 'helix'), player(1, null), player(0, 'helix'), player(2, 'bogus')];
    const a = planGame(start(players));
    const b = planGame(start([...players].reverse(), {}, 4242, 3));
    expect(a.players.map((p) => [p.id, p.corp])).toEqual([[0, 'helix'], [1, 'dyna'], [2, 'ostrava'], [3, 'meridian']]);
    expect(b.players).toEqual(a.players);
    expect(a.humans).toEqual(['dyna', 'helix', 'ostrava', 'meridian']);
  });

  it('erzeugt auf jedem Rechner denselben Anfangszustand, leere Plätze führt die KI', () => {
    const info = start([player(0, 'ostrava', 'ironhand'), player(1, 'dyna')], { difficulty: 'leicht' }, 99);
    const a = createNetGame(planGame(info));
    const b = createNetGame(planGame({ ...info, localId: 1, players: [...info.players].reverse() }));
    expect(hashState(a)).toBe(hashState(b));
    expect(hashState(JSON.parse(JSON.stringify(a)))).toBe(hashState(a));
    expect(a.mode).toBe('multi');
    expect(a.seed).toBe(99);
    expect(a.difficulty).toBe('leicht');
    expect(a.humans).toEqual(['dyna', 'ostrava']);
    expect(a.corps.ostrava.doctrine).toBe('ironhand');
    expect(a.corps.dyna.control).toBe('human');
    expect(a.corps.helix.control).toBe('ai');
    expect(a.corps.meridian.control).toBe('ai');
    expect(a.mandates).toEqual([]);
    // Ein anderer Startwert ergibt eine andere Welt.
    expect(hashState(createNetGame(planGame({ ...info, seed: 100 })))).not.toBe(hashState(a));
  });
});
