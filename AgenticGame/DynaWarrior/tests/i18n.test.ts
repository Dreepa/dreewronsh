import { afterAll, describe, expect, it } from 'vitest';
import { rand } from '../src/engine/rng';
import { applyCommand } from '../src/game/commands';
import { bus, logText } from '../src/game/core';
import {
  CLASSES, CLASS_IDS, DIFFICULTIES, DIRECTIVES, FACTION_IDS, FACTIONS, OP_IDS, OPS, STAT_LABEL, STAT_NAME, STATS, TRAITS,
} from '../src/game/data';
import { createGame, directiveBlocked, opBlocked, tickDay } from '../src/game/sim';
import { STORY, STORY_BY_ID, storyCtx } from '../src/game/story';
import type { FactionId, GameState } from '../src/game/types';
import { allKeys, DEFAULT_LANG, LANGS, sectorName, setLang } from '../src/i18n';

const PLURAL = /_(zero|one|two|few|many|other)$/;
/** Ein Schlüssel, der unübersetzt durchgereicht wurde: "game.log.raid". */
const RAW_KEY = /\b(?:game|story|ui|meta|mods|legacy)\.[A-Za-z_]\w*/;
const RAW_PLACEHOLDER = /\{\w+\}/;

const placeholders = (text: string): string => [...new Set(text.match(/\{\w+\}/g) ?? [])].sort().join(' ');
const namespaces = (dict: Record<string, string>): string[] => [...new Set(Object.keys(dict).map((k) => k.split('.')[0]))].sort();
/** Mehrzahlformen unterscheiden sich je Sprache; verglichen wird der Schlüssel ohne Endung. */
const baseKeys = (dict: Record<string, string>, ns: string): string[] =>
  [...new Set(Object.keys(dict).filter((k) => k.startsWith(ns + '.')).map((k) => k.replace(PLURAL, '_*')))].sort();

const en = allKeys(DEFAULT_LANG);

afterAll(() => setLang(DEFAULT_LANG));

describe('Übersetzungen', () => {
  it('kennt mindestens Englisch und Deutsch', () => {
    expect(LANGS[0].code).toBe(DEFAULT_LANG);
    expect(LANGS.map((l) => l.code)).toContain('de');
  });

  it('führt alle Namensräume: Oberfläche, Spiel, Ereignisse, Modifikatoren, Archiv', () => {
    expect(namespaces(en)).toEqual(['campaign', 'coop', 'game', 'legacy', 'meta', 'mods', 'story', 'ui']);
    for (const ns of ['ui', 'game', 'story', 'mods', 'legacy', 'coop', 'campaign']) expect(baseKeys(en, ns).length, ns).toBeGreaterThan(20);
  });

  it('kennt jeden Schlüssel, den der Quelltext wörtlich nennt', () => {
    // Fängt Tippfehler und Schlüssel, die beim Umbauen nur auf einer Seite verschwunden sind.
    const sources = import.meta.glob('../src/**/*.ts', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
    const literal = /['"`]((?:ui|game|story|mods|legacy|coop|campaign)\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)['"`]/g;
    const known = (key: string): boolean => en[key] !== undefined || en[`${key}_other`] !== undefined;
    /** Ein Präfix, an das der Quelltext noch etwas anhängt (z. B. 'ui.lobby.wait' + '.go'), ist kein Schlüssel. */
    const prefix = (key: string): boolean => Object.keys(en).some((k) => k.startsWith(`${key}.`));
    const missing: string[] = [];
    let seen = 0;
    for (const [file, text] of Object.entries(sources)) {
      for (const m of text.matchAll(literal)) {
        seen++;
        if (!known(m[1]) && !prefix(m[1])) missing.push(`${file}: ${m[1]}`);
      }
    }
    expect(seen).toBeGreaterThan(300);
    expect(missing).toEqual([]);
  });

  it('enthält keinen Schlüssel der Oberfläche, den niemand mehr benutzt', () => {
    const sources = Object.values(import.meta.glob('../src/**/*.ts', { query: '?raw', import: 'default', eager: true }) as Record<string, string>).join('\n');
    const unused = Object.keys(en)
      .filter((k) => k.startsWith('ui.'))
      .filter((k) => {
        const base = k.replace(PLURAL, '');
        if (sources.includes(`'${base}'`) || sources.includes(`\`${base}\``)) return false;
        // Zusammengesetzte Schlüssel: `ui.outcome.${o}.title`, `ui.help.${k}.h`, `ui.lobby.error.${code}` …
        const parts = base.split('.');
        for (let i = parts.length - 1; i >= 2; i--) {
          const head = parts.slice(0, i).join('.');
          if (sources.includes(`${head}.\${`) || sources.includes(`'${head}.'`)) return false;
        }
        return true;
      });
    expect(unused).toEqual([]);
  });

  for (const { code } of LANGS) {
    const dict = allKeys(code);

    it(`${code}: dieselben Namensräume und Schlüssel wie Englisch`, () => {
      expect(namespaces(dict)).toEqual(namespaces(en));
      for (const ns of namespaces(en)) expect(baseKeys(dict, ns), `${code}/${ns}.json`).toEqual(baseKeys(en, ns));
    });

    it(`${code}: dieselben Platzhalter wie Englisch`, () => {
      for (const [key, value] of Object.entries(dict)) {
        // Eine Mehrzahlform, die Englisch nicht hat, wird an _other gemessen.
        const ref = en[key] ?? en[key.replace(PLURAL, '_other')];
        if (ref === undefined) continue;
        expect(placeholders(value), `${code}: ${key}`).toBe(placeholders(ref));
      }
    });

    it(`${code}: kein leerer Wert, jede Mehrzahl hat _other`, () => {
      for (const [key, value] of Object.entries(dict)) {
        expect(typeof value === 'string' && value.trim() !== '', `${code}: ${key} ist leer`).toBe(true);
        if (PLURAL.test(key)) expect(dict[key.replace(PLURAL, '_other')], `${code}: ${key} ohne _other`).toBeDefined();
      }
    });
  }
});

/** Spielt mit einfachen, festen Regeln als der gewählte Konzern, damit möglichst viele Meldungen entstehen. */
function play(seed: number, days: number, texts: string[], corp: FactionId = 'dyna'): GameState {
  const s = createGame(seed, 'normal', { humans: [corp] });
  const c = s.corps[corp];
  const bot = { rng: seed ^ 0x5bd1e995 };
  for (let d = 0; d < days && !s.result; d++) {
    const p = c.pendingEvent;
    if (p) {
      const e = STORY_BY_ID[p.id];
      const sec = p.sectorId ? s.sectors.find((x) => x.id === p.sectorId)! : null;
      texts.push(e.title(), e.text(storyCtx(s, corp), sec));
      for (const ch of e.choices) texts.push(ch.label(), ch.hint());
      const start = Math.floor(rand(bot) * e.choices.length);
      for (let i = 0; i < e.choices.length; i++) {
        if (applyCommand(s, { type: 'event', corp, event: p.id, choice: (start + i) % e.choices.length })) break;
      }
    }
    for (const a of c.agents) {
      if (a.status !== 'idle') continue;
      const op = OP_IDS[Math.floor(rand(bot) * OP_IDS.length)];
      const sec = s.sectors[Math.floor(rand(bot) * s.sectors.length)];
      const why = opBlocked(s, corp, a, op, sec);
      if (why) texts.push(why);
      else applyCommand(s, { type: 'op', corp, agent: a.id, op, sector: sec.id });
    }
    for (const dir of DIRECTIVES) {
      const why = directiveBlocked(s, corp, dir.id);
      if (why) texts.push(why);
      else if (rand(bot) < 0.3) applyCommand(s, { type: 'directive', corp, id: dir.id });
    }
    if (rand(bot) < 0.05 && c.recruits[0]) applyCommand(s, { type: 'recruit', corp, agent: c.recruits[0].id });
    tickDay(s);
  }
  return s;
}

describe('Spiel in jeder Sprache', () => {
  for (const { code } of LANGS) {
    it(`${code}: 300 Tage ohne rohe Schlüssel oder offene Platzhalter`, () => {
      setLang(code);
      const texts: string[] = [];
      const off = bus.on((e) => {
        if (e.type === 'log') texts.push(logText(e.entry));
        if (e.type === 'op') texts.push(e.text);
      });
      try {
        // Jeder Konzern kommt einmal an die Reihe: {corp}, {brand} und {hq} müssen für alle vier aufgehen.
        const runs: [number, FactionId][] = [[11, 'dyna'], [2091, 'helix'], [77777, 'ostrava'], [4004, 'meridian']];
        for (const [seed, corp] of runs) {
          const s = play(seed, 300, texts, corp);
          for (const entry of s.log) texts.push(logText(entry));
          for (const sec of s.sectors) texts.push(sectorName(sec));
          // Jeder Ereignistext und jedes Ergebnis, auch die, die in dieser Partie nicht vorkamen.
          const ctx = storyCtx(s, corp);
          for (const e of STORY) {
            const sec = e.sector ? s.sectors[3] : null;
            if (e.cond && !e.cond(ctx)) continue;
            try {
              texts.push(e.text(ctx, sec));
            } catch {
              // Der Text braucht eine Lage, die es hier gerade nicht gibt (z. B. einen verwundeten Agenten).
            }
          }
        }
      } finally {
        off();
      }
      for (const f of FACTION_IDS) texts.push(FACTIONS[f].name, FACTIONS[f].short, FACTIONS[f].brand, FACTIONS[f].motto, FACTIONS[f].style);
      for (const d of DIFFICULTIES) texts.push(d.name, d.desc);
      for (const id of OP_IDS) texts.push(OPS[id].name, OPS[id].desc);
      for (const d of DIRECTIVES) texts.push(d.name, d.desc);
      for (const tr of Object.values(TRAITS)) texts.push(tr.name, tr.desc);
      for (const c of CLASS_IDS) texts.push(CLASSES[c].name);
      for (const st of STATS) texts.push(STAT_NAME[st], STAT_LABEL[st]);

      expect(texts.length).toBeGreaterThan(200);
      for (const text of texts) {
        expect(text, text).not.toMatch(RAW_KEY);
        expect(text, text).not.toMatch(RAW_PLACEHOLDER);
      }
    });
  }

  it('übersetzt Stammdaten beim Lesen, nicht beim Laden', () => {
    setLang('en');
    const op = OPS.fortify;
    const enName = op.name;
    expect(FACTIONS.ostrava.name).toBe('Ostrava Heavy Works');
    expect(STAT_LABEL.stealth).toBe('STL');
    setLang('de');
    expect(op.name).not.toBe(enName);
    expect(FACTIONS.ostrava.name).toBe('Ostrava Schwerwerk');
    expect(STAT_LABEL.stealth).toBe('TRN');
    expect(DIFFICULTIES[0].name).toBe('Aufsichtsrat');
    setLang('en');
    expect(op.name).toBe(enName);
  });

  it('rechnet in jeder Sprache gleich und speichert keinen übersetzten Text', () => {
    // Der ganze Spielstand, einschließlich Protokoll: Zwei Rechner mit verschiedenen Sprachen bleiben im Gleichschritt.
    setLang('en');
    const a = play(4242, 300, []);
    const enLog = a.log.map(logText);
    setLang('de');
    const b = play(4242, 300, []);
    const deLog = b.log.map(logText);
    setLang('en');
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
    expect(a.log.length).toBeGreaterThan(20);
    // Dieselben Zeilen, aber in der Sprache des Betrachters.
    expect(deLog).not.toEqual(enLog);
    expect(b.log.map(logText)).toEqual(enLog);
  });

  it('spricht vom eigenen Konzern nur über Platzhalter', () => {
    // Außerhalb der Stammdaten von Dyna darf kein Text Dyna oder dessen Hauptquartier beim Namen nennen:
    // Jeder der vier Konzerne kann der eigene sein.
    const SELF = /Dyna|Consolidated|Konsolidat|Rhine|Rhein/;
    for (const { code } of LANGS) {
      for (const [key, value] of Object.entries(allKeys(code))) {
        if (key.startsWith('game.faction.dyna.') || key === 'game.sector.nrs') continue;
        expect(SELF.test(value), `${code}: ${key}`).toBe(false);
      }
    }
    setLang('en');
    const s = createGame(9, 'normal', { humans: ['meridian'] });
    const ctx = storyCtx(s, 'meridian');
    expect(STORY_BY_ID.coalition.text(ctx, null)).toContain('Meridian Trust controls');
    expect(logText(s.log[0])).toBe('Board meeting opened. Meridian Trust expects results.');
    setLang('de');
    expect(logText(s.log[0])).toBe('Vorstandssitzung eröffnet. Meridian Trust erwartet Ergebnisse.');
    setLang('en');
  });
});
