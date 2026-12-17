import { describe, expect, it } from 'vitest';
import { applyTurn } from '../src/game/commands';
import { hops, hqOf, logText, sectorById } from '../src/game/core';
import { FACTION_IDS, HQ_OF, WIN_SECTORS } from '../src/game/data';
import { dailyMap, dailyRun, dailySetup } from '../src/game/legacy';
import {
  assignHq, DEFAULT_MAP, isMapId, mapForSeed, mapOf, MAP_IDS, MAPS, PLACE_TEXTS, seatKeyOf, seatOf, tableKey, textVariants, VERSUS_HQ_WEALTH,
  versusHqWealth,
} from '../src/game/maps';
import type { MapDef } from '../src/game/maps';
import { createGame, SAVE_VERSION, tickDay, winTargetOf } from '../src/game/sim';
import { STORY_BY_ID, storyCtx } from '../src/game/story';
import type { FactionId, GameState } from '../src/game/types';
import { DIRECTIVES } from '../src/game/data';
import { allKeys, sectorName, setTextVariants, t } from '../src/i18n';
import { hashState, type StartInfo, type StartPlayer } from '../src/net';
import { createNetGame, planGame } from '../src/netSession';

function inPolygon(x: number, y: number, poly: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

const neighbours = (map: MapDef, id: string): string[] =>
  map.links.filter(([a, b]) => a === id || b === id).map(([a, b]) => (a === id ? b : a));

/** Entfernung in Verbindungen von einem Sektor zu allen anderen. */
function distances(map: MapDef, from: string): Map<string, number> {
  const dist = new Map<string, number>([[from, 0]]);
  let frontier = [from];
  while (frontier.length) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const n of neighbours(map, id)) {
        if (dist.has(n)) continue;
        dist.set(n, dist.get(id)! + 1);
        next.push(n);
      }
    }
    frontier = next;
  }
  return dist;
}

describe('Kartenregister', () => {
  it('kennt die Weltkarte als Vorgabe und mindestens zwei weitere Karten', () => {
    expect(MAP_IDS[0]).toBe(DEFAULT_MAP);
    expect(MAPS.length).toBeGreaterThanOrEqual(3);
    expect(new Set(MAP_IDS).size).toBe(MAP_IDS.length);
    expect(mapOf('world').id).toBe('world');
    // Unbekanntes fällt auf die Weltkarte zurück, auch Namen aus Object.prototype.
    for (const bad of ['nope', '', 'constructor', '__proto__', null, undefined]) expect(mapOf(bad as string).id).toBe('world');
    expect(isMapId('constructor')).toBe(false);
    expect(isMapId(3)).toBe(false);
  });

  it('vergibt Sektorkennungen über alle Karten hinweg nur einmal', () => {
    const seen = new Map<string, string>();
    for (const m of MAPS) {
      for (const sec of m.sectors) {
        expect(seen.get(sec.id), `${sec.id} in ${m.id} und ${seen.get(sec.id)}`).toBeUndefined();
        seen.set(sec.id, m.id);
      }
    }
  });

  it('hat für jede Karte und jeden Sektor einen Namen auf Englisch und Deutsch', () => {
    for (const lang of ['en', 'de']) {
      const keys = allKeys(lang);
      for (const m of MAPS) {
        expect(keys[`game.map.${m.id}.name`], `${lang} ${m.id}`).toBeTruthy();
        expect(keys[`game.map.${m.id}.desc`], `${lang} ${m.id}`).toBeTruthy();
        for (const sec of m.sectors) expect(keys[`game.sector.${sec.id}`], `${lang} ${sec.id}`).toBeTruthy();
        // Texte mit Ortsbezug gibt es für jede Karte außer der Weltkarte in einer eigenen Fassung.
        if (m.id !== DEFAULT_MAP) for (const key of PLACE_TEXTS.bore) expect(keys[`${key}.${m.id}`], `${lang} ${key}.${m.id}`).toBeTruthy();
      }
      for (const key of [...PLACE_TEXTS.bore, ...PLACE_TEXTS.hq]) expect(keys[key], `${lang} ${key}`).toBeTruthy();
      for (const key of PLACE_TEXTS.hq) expect(keys[`${key}.any`], `${lang} ${key}.any`).toBeTruthy();
    }
    expect(mapOf('medi').name).toBeTruthy();
    expect(mapOf('medi').desc).not.toBe('game.map.medi.desc');
  });
});

describe.each(MAPS.map((m) => [m.id, m] as const))('Karte %s: Stammdaten', (_id, map) => {
  const ids = map.sectors.map((s) => s.id);

  it('ist ein zusammenhängender Graph ohne doppelte oder lose Verbindungen', () => {
    const seen = new Set<string>();
    for (const [a, b] of map.links) {
      expect(ids, `${a}-${b}`).toContain(a);
      expect(ids, `${a}-${b}`).toContain(b);
      expect(a).not.toBe(b);
      const key = [a, b].sort().join('-');
      expect(seen.has(key), key).toBe(false);
      seen.add(key);
    }
    const dist = distances(map, ids[0]);
    expect(dist.size).toBe(ids.length);
    // Kein Sektor ist eine Sackgasse, und niemand reist länger als sechs Tage.
    for (const id of ids) expect(neighbours(map, id).length, id).toBeGreaterThanOrEqual(2);
    for (const id of ids) expect(Math.max(...distances(map, id).values()), id).toBeLessThanOrEqual(6);
  });

  it('hat vier gültige Hauptquartier-Plätze, ein Bohrloch und ein erreichbares Siegziel', () => {
    const seats = FACTION_IDS.map((f) => map.seats[f].sector);
    expect(new Set(seats).size).toBe(4);
    for (const seat of seats) {
      expect(ids).toContain(seat);
      expect(seat).not.toBe(map.borehole);
      // Kein Platz grenzt an einen anderen, und jeder hat mindestens zwei freie Nachbarn für sein Umland.
      const nb = neighbours(map, seat);
      for (const other of seats) expect(nb, `${seat}-${other}`).not.toContain(other);
      expect(nb.length, seat).toBeGreaterThanOrEqual(2);
    }
    const sources = map.sectors.filter((s) => s.trait === 'source');
    expect(sources.map((s) => s.id)).toEqual([map.borehole]);
    expect(map.winSectors).toBeGreaterThan(ids.length / 2);
    expect(map.winSectors).toBeLessThanOrEqual(ids.length - 4);
    for (const f of FACTION_IDS) {
      expect(map.seats[f].hinterland).toBeGreaterThan(0);
      expect(map.seats[f].pressure).toBeGreaterThan(0.5);
    }
    // Schwierigkeitsabgleich der Karte: „normal“ bleibt der Maßstab, die anderen Stufen weichen nur wenig ab.
    expect(map.rivalEdge.normal).toBe(1);
    for (const k of ['leicht', 'schwer'] as const) {
      expect(map.rivalEdge[k]).toBeGreaterThan(0.85);
      expect(map.rivalEdge[k]).toBeLessThan(1.15);
    }
  });

  it('Platzausgleich im Versus: für jede Besetzung mit 2 bis 4 Menschen, nur gültige Plätze, ganze Zahlen im Rahmen', () => {
    const tables: string[] = [];
    for (let mask = 1; mask < 16; mask++) {
      const t = FACTION_IDS.filter((_, i) => mask & (1 << i));
      if (t.length >= 2) tables.push(t.join('+'));
    }
    for (const key of Object.keys(map.versus)) {
      expect(tables, key).toContain(key);
      const seats = key.split('+');
      let sum = 0;
      for (const [seat, wealth] of Object.entries(map.versus[key])) {
        expect(seats, `${key}: ${seat}`).toContain(seat);
        expect(Number.isInteger(wealth), `${key}: ${seat}`).toBe(true);
        // Wohlstand ist eine Skala von 1 bis 10; der Ausgleich bleibt in ihrer oberen Hälfte.
        expect(wealth, `${key}: ${seat}`).toBeGreaterThanOrEqual(4);
        expect(wealth, `${key}: ${seat}`).toBeLessThanOrEqual(10);
        sum += wealth! - VERSUS_HQ_WEALTH;
      }
      // Der Ausgleich verschiebt zwischen den Plätzen, er macht den Tisch nicht reicher oder ärmer.
      expect(Math.abs(sum), key).toBeLessThanOrEqual(seats.length);
    }
    // Der Schlüssel folgt dem Platz, nicht dem Konzern: Mit zufälligen Hauptquartieren wandert der Ausgleich mit.
    for (let seed = 1; seed <= 12; seed++) {
      const humans: FactionId[] = ['dyna', 'meridian'];
      const s = createGame(seed, 'normal', { map: map.id, humans, shuffleHq: true });
      const key = tableKey(s, humans);
      expect(key.split('+').sort()).toEqual(humans.map((h) => seatKeyOf(s, h)).sort());
      for (const h of humans) {
        expect(map.seats[seatKeyOf(s, h)].sector).toBe(s.hq[h]);
        expect(hqOf(s, h).wealth).toBe(map.versus[key]?.[seatKeyOf(s, h)] ?? VERSUS_HQ_WEALTH);
        expect(versusHqWealth(s, humans, h)).toBe(hqOf(s, h).wealth);
      }
      // KI-Konzerne und der Koop bleiben beim einheitlichen Wert.
      for (const f of FACTION_IDS) if (!humans.includes(f)) expect(hqOf(s, f).wealth).toBe(VERSUS_HQ_WEALTH);
      const coop = createGame(seed, 'normal', { map: map.id, humans, shuffleHq: true, coop: true });
      for (const f of FACTION_IDS) expect(hqOf(coop, f).wealth).toBe(VERSUS_HQ_WEALTH);
    }
  });

  it('verteilt die Plätze nicht grob ungleich: Abstände und Umland', () => {
    const seats = FACTION_IDS.map((f) => map.seats[f].sector);
    // Der nächste Rivale sitzt für niemanden näher als zwei und für niemanden weiter als vier Verbindungen entfernt.
    for (const seat of seats) {
      const d = distances(map, seat);
      const nearest = Math.min(...seats.filter((o) => o !== seat).map((o) => d.get(o)!));
      expect(nearest, seat).toBeGreaterThanOrEqual(2);
      expect(nearest, seat).toBeLessThanOrEqual(4);
    }
    if (map.id === DEFAULT_MAP) return;
    // Neue Karten: Jeder Platz hat gleich viele Nachbarn, und ihr Wohlstand und ihre Bewachung liegen eng beieinander.
    const ring = seats.map((seat) => neighbours(map, seat).map((id) => map.sectors.find((s) => s.id === id)!));
    expect(new Set(ring.map((r) => r.length)).size).toBe(1);
    const wealth = ring.map((r) => r.reduce((n, s) => n + s.wealth, 0));
    const security = ring.map((r) => r.reduce((n, s) => n + s.security, 0));
    expect(Math.max(...wealth) - Math.min(...wealth)).toBeLessThanOrEqual(2);
    expect(Math.max(...security) - Math.min(...security)).toBeLessThanOrEqual(2);
  });

  it('legt jeden Sektor auf Land, in die Kartenfläche und in den Ausschnitt der Kamera', () => {
    const [x0, y0, x1, y1] = map.view;
    expect(x1 - x0).toBeGreaterThan(600);
    expect(y1 - y0).toBeGreaterThan(400);
    for (const sec of map.sectors) {
      expect(sec.x > 0 && sec.x < map.w && sec.y > 0 && sec.y < map.h, sec.id).toBe(true);
      expect(sec.x > x0 + 40 && sec.x < x1 - 40 && sec.y > y0 + 40 && sec.y < y1 - 40, `${sec.id} im Ausschnitt`).toBe(true);
      const land = map.land.some((p) => inPolygon(sec.x, sec.y, p)) && !map.holes.some((p) => inPolygon(sec.x, sec.y, p));
      // Die Küstenlinie der Weltkarte ist gröber als ihre Küstenstädte genau (Golf-Vertikale steht im Golf); das bleibt so.
      if (map.id !== DEFAULT_MAP) expect(land, `${sec.id} liegt im Wasser`).toBe(true);
      expect(sec.wealth >= 1 && sec.wealth <= 10 && sec.security >= 1 && sec.security <= 10, sec.id).toBe(true);
    }
    // Knoten überdecken einander nicht (Radius bis 21 Einheiten, dazu der Ring).
    for (const a of map.sectors) {
      for (const b of map.sectors) {
        if (a.id < b.id) expect(Math.hypot(a.x - b.x, a.y - b.y), `${a.id}-${b.id}`).toBeGreaterThan(90);
      }
    }
  });

  it('erzeugt eine gültige Partie und spielt sie ohne Eingaben stabil weiter', () => {
    const s = createGame(77, 'normal', { map: map.id });
    expect(s.version).toBe(SAVE_VERSION);
    expect(s.map).toBe(map.id);
    expect(s.shuffleHq).toBe(false);
    expect(s.sectors.map((x) => x.id)).toEqual(ids);
    for (const f of FACTION_IDS) {
      expect(s.hq[f]).toBe(map.seats[f].sector);
      expect(hqOf(s, f).hq).toBe(f);
      expect(seatOf(s, f)).toBe(map.seats[f]);
      expect(winTargetOf(s, f)).toBe(map.winSectors);
    }
    expect(s.sectors.filter((x) => x.hq).length).toBe(4);
    // Verbindungen gelten in beide Richtungen und entsprechen der Karte.
    for (const sec of s.sectors) {
      expect([...sec.links].sort(), sec.id).toEqual(neighbours(map, sec.id).sort());
      for (const n of sec.links) expect(sectorById(s, n).links).toContain(sec.id);
    }
    expect(hops(s, s.hq.dyna, s.hq.meridian)).toBeGreaterThanOrEqual(2);
    expect(JSON.parse(JSON.stringify(s))).toEqual(s);
    for (let d = 0; d < 120 && !s.result; d++) tickDay(s);
    expect(s.day).toBeGreaterThan(0);
    // Das Protokoll nennt Sektoren dieser Karte beim Namen, nicht bei der Kennung.
    for (const e of s.log) expect(logText(e)).not.toMatch(/@[a-z]:/);
  });
});

describe('Karte im Spielstand', () => {
  it('lässt die Zwei-Argument-Form unverändert auf der Weltkarte', () => {
    const a = createGame(12345, 'normal');
    expect(a.map).toBe('world');
    expect(a.shuffleHq).toBe(false);
    expect(a.hq).toEqual(HQ_OF);
    expect(winTargetOf(a, 'dyna')).toBe(WIN_SECTORS);
    expect(JSON.stringify(createGame(12345, 'normal', { map: 'world', shuffleHq: false }))).toBe(JSON.stringify(a));
    // Unbekannte Karten fallen auf die Weltkarte zurück.
    expect(JSON.stringify(createGame(12345, 'normal', { map: 'atlantis' }))).toBe(JSON.stringify(a));
    expect(JSON.stringify(createGame(12345, 'normal', { map: 'constructor' }))).toBe(JSON.stringify(a));
    // Fester Bezugspunkt: Startlage der Weltkarte (Einfluss im Umland, erste Agenten). Ändert er sich, hat sich das Spiel für alle geändert.
    expect(a.sectors.map((x) => x.id).join(' ')).toBe('nrs lon mos ist cai lag jnb dub mum sha tok sgp syd nyc lax mex sao nor');
    expect(a.sectors.find((x) => x.id === 'nrs')!.influence.dyna).toBe(70);
    expect(a.corps.dyna.agents.every((ag) => ag.location === 'nrs')).toBe(true);
  });

  it('erfasst Karte, Plätze und die Option im Hash', () => {
    const world = createGame(5, 'normal');
    const medi = createGame(5, 'normal', { map: 'medi' });
    const tide = createGame(5, 'normal', { map: 'tide' });
    expect(new Set([hashState(world), hashState(medi), hashState(tide)]).size).toBe(3);
    for (const field of ['map', 'shuffleHq', 'hq'] as const) {
      const copy = JSON.parse(JSON.stringify(world)) as GameState;
      if (field === 'map') copy.map = 'medi';
      else if (field === 'shuffleHq') copy.shuffleHq = true;
      else copy.hq = { ...copy.hq, dyna: copy.hq.helix, helix: copy.hq.dyna };
      expect(hashState(copy), field).not.toBe(hashState(world));
    }
  });

  it('zufällige Hauptquartiere: eine Permutation der vier Plätze, allein aus dem Startwert', () => {
    for (const map of MAPS) {
      const seats = FACTION_IDS.map((f) => map.seats[f].sector).sort();
      expect(assignHq(map, 1, false)).toEqual(Object.fromEntries(FACTION_IDS.map((f) => [f, map.seats[f].sector])));
      const seen = new Set<string>();
      const dynaAt = new Set<string>();
      for (let seed = 1; seed <= 200; seed++) {
        const hq = assignHq(map, seed, true);
        expect(Object.values(hq).sort()).toEqual(seats);
        expect(assignHq(map, seed, true)).toEqual(hq);
        seen.add(FACTION_IDS.map((f) => hq[f]).join(','));
        dynaAt.add(hq.dyna);
      }
      // Alle 24 Verteilungen kommen vor, und jeder Konzern landet auf jedem Platz.
      expect(seen.size).toBe(24);
      expect(dynaAt.size).toBe(4);
    }
  });

  it('zufällige Hauptquartiere: Der Spielstand hält fest, wer wo sitzt, und die Regeln folgen dem Platz', () => {
    for (const map of MAPS) {
      // Ein Startwert, bei dem wirklich getauscht wird.
      let seed = 1;
      while (FACTION_IDS.every((f) => assignHq(map, seed, true)[f] === map.seats[f].sector)) seed++;
      const s = createGame(seed, 'normal', { map: map.id, shuffleHq: true, humans: ['helix'] });
      expect(s.shuffleHq).toBe(true);
      expect(s.hq).toEqual(assignHq(map, seed, true));
      for (const f of FACTION_IDS) {
        const home = hqOf(s, f);
        expect(home.id).toBe(s.hq[f]);
        expect(home.hq).toBe(f);
        expect(home.influence[f]).toBe(f === 'helix' ? 70 : 75);
        // Ausgleich der Lage gehört zum Platz, nicht zum Konzern.
        expect(seatOf(s, f).sector).toBe(home.id);
      }
      expect(s.corps.helix.agents.every((a) => a.location === s.hq.helix)).toBe(true);
      expect(s.corps.helix.recruits.every((a) => a.location === s.hq.helix)).toBe(true);
      // Die Option verbraucht nichts aus dem Zufall der Partie: gleicher Strom wie ohne sie.
      expect(s.rng).toBe(createGame(seed, 'normal', { map: map.id, humans: ['helix'] }).rng);
      expect(JSON.stringify(createGame(seed, 'normal', { map: map.id, shuffleHq: true, humans: ['helix'] }))).toBe(JSON.stringify(s));
      const t = JSON.parse(JSON.stringify(s)) as GameState;
      for (let d = 0; d < 60; d++) {
        applyTurn(s);
        applyTurn(t);
      }
      expect(hashState(t)).toBe(hashState(s));
    }
  });

  it('Mehrspieler: Karte und Option kommen aus den Einstellungen der Lobby, auf jedem Rechner gleich', () => {
    const player = (id: number, faction: string): StartPlayer => ({ id, name: `P${id + 1}`, faction, setup: {} });
    const start = (setup: StartInfo['setup'], localId = 0): StartInfo => ({
      setup, seed: 4242, players: [player(0, 'ostrava'), player(1, 'dyna')], hostId: 0, localId, resumed: false,
    });
    expect(planGame(start({})).map).toBe('world');
    expect(planGame(start({})).shuffleHq).toBe(false);
    expect(planGame(start({ map: 'bogus', shuffleHq: 'yes' })).map).toBe('world');
    expect(planGame(start({ map: 'bogus', shuffleHq: 'yes' })).shuffleHq).toBe(false);
    for (const map of MAP_IDS) {
      const a = createNetGame(planGame(start({ map, shuffleHq: true })));
      const b = createNetGame(planGame(start({ map, shuffleHq: true }, 1)));
      expect(a.map).toBe(map);
      expect(a.shuffleHq).toBe(true);
      expect(a.mode).toBe('multi');
      expect(hashState(b)).toBe(hashState(a));
      expect(hashState(createNetGame(planGame(start({ map })))) === hashState(a)).toBe(JSON.stringify(a.hq) === JSON.stringify(assignHq(mapOf(map), 4242, false)));
    }
  });
});

describe('Ereignisse und Tagesdirektive auf jeder Karte', () => {
  it('nennt das Bohrfeld der Karte, nicht das der Weltkarte', () => {
    const worldBore = sectorName({ id: mapOf('world').borehole });
    try {
      for (const map of MAPS) {
        const s = createGame(9, 'normal', { map: map.id });
        // Was die Oberfläche vor jedem Zeichnen setzt (Hud.render).
        setTextVariants(textVariants(s.map, s.shuffleHq));
        const c = storyCtx(s, 'dyna');
        const bore = sectorName({ id: map.borehole });
        const texts = [
          STORY_BY_ID.listen_reply.text(c, null), STORY_BY_ID.res50.text(c, null), STORY_BY_ID.borehole.title(),
          STORY_BY_ID.res50.choices[1].label(), DIRECTIVES.find((d) => d.id === 'deeplisten')!.desc,
          t('mods.doctrine.survey.desc'), t('mods.condition.quietyear.desc'),
        ];
        for (const text of texts) expect(text, `${map.id}: ${text}`).toContain(bore);
        // Im Protokoll (und damit im Spielstand) steht der Schlüssel ohne Variante: in jeder Sprache und auf jedem Rechner derselbe.
        s.corps.dyna.credits = 5000;
        const line = STORY_BY_ID.borehole.choices[0].apply(c, null);
        expect(line.key).toBe('story.borehole.c0.result');
        expect(logText({ day: 1, kind: 'info', audience: 'dyna', key: line.key, params: line.params })).toContain(bore);
        if (map.id !== DEFAULT_MAP) {
          for (const text of [...texts, STORY_BY_ID.borehole.text(c, null), t('story.res50.c1.result')]) expect(text).not.toContain(worldBore);
          expect(STORY_BY_ID.borehole.text(c, null)).not.toMatch(/ice/);
          // Meridian sitzt hier nicht im Kantō-Gitter.
          expect(STORY_BY_ID.truce.title()).not.toContain('Kantō');
          expect(t('story.meridian_custody.text')).not.toContain('Kantō');
        }
      }
      // Weltkarte: unverändert; mit ausgelosten Plätzen ohne den Namen von Meridians angestammtem Sitz.
      setTextVariants(textVariants('world', false));
      expect(STORY_BY_ID.truce.title()).toContain('Kantō');
      expect(STORY_BY_ID.borehole.title()).toContain(worldBore);
      setTextVariants(textVariants('world', true));
      expect(STORY_BY_ID.truce.title()).not.toContain('Kantō');
      expect(STORY_BY_ID.borehole.title()).toContain(worldBore);
    } finally {
      setTextVariants([]);
    }
    expect(textVariants('medi', false)).toEqual(['medi', 'any']);
    expect(textVariants('nope', false)).toEqual([]);
  });

  it('findet für jedes Ereignis mit Sektorwahl auf jeder Karte Sektoren (Eigenschaften sind überall vertreten)', () => {
    for (const map of MAPS) {
      for (const trait of ['finance', 'archive', 'slum', 'source'] as const) {
        expect(map.sectors.filter((s) => s.trait === trait && !FACTION_IDS.some((f) => map.seats[f].sector === s.id)).length, `${map.id} ${trait}`).toBeGreaterThanOrEqual(1);
      }
    }
  });

  it('wählt die Karte der Tagesdirektive aus dem Tages-Startwert', () => {
    const seen = new Set<string>();
    for (let d = 0; d < 90; d++) {
      const date = new Date(Date.UTC(2026, 0, 1 + d));
      const run = dailyRun(date);
      expect(isMapId(run.map)).toBe(true);
      expect(run.map).toBe(dailyMap(date));
      expect(run.map).toBe(mapForSeed(run.seed));
      // Der übrige Aufbau hängt nicht von der Karte ab.
      expect(run.setup).toEqual(dailySetup(date));
      seen.add(run.map);
      const s = createGame(run.seed, run.setup.difficulty, { ...run.setup, daily: run.key, map: run.map });
      expect(s.map).toBe(run.map);
    }
    expect([...seen].sort()).toEqual([...MAP_IDS].sort());
  });

  it('gibt jedem Konzern auf jeder Karte ein Zuhause, auch dem Protagonisten einer Solopartie', () => {
    for (const map of MAPS) {
      for (const corp of FACTION_IDS as FactionId[]) {
        const s = createGame(3, 'normal', { map: map.id, humans: [corp] });
        expect(hqOf(s, corp).id).toBe(map.seats[corp].sector);
        expect(s.log[0].params?.hq).toBe(`@s:${map.seats[corp].sector}`);
      }
    }
  });
});
