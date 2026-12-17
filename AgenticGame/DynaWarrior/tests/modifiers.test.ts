import { afterEach, describe, expect, it } from 'vitest';
import { rand } from '../src/engine/rng';
import { CLASS_IDS, OP_IDS, STATS, WIN_SECTORS } from '../src/game/data';
import {
  AGENT_MOD_KEYS, AGENT_TRAITS, agentLimit, agentMods, agentTraitById, bakeStats, baseAgentMods, baseMods, chanceBonus, combineMods,
  conditionById, CONDITIONS, conditionsCompatible, describeAgentMods, describeMods, doctrineById, DOCTRINES, mandateById, MANDATES,
  MOD_KEYS, modsOf, rollAgentTrait, rollConditions, runMods, scoreBonusText, startClasses, toneOf, travelDays, winTarget,
} from '../src/game/modifiers';
import type { AgentMods, EffectLine, Mods } from '../src/game/modifiers';
import { createGame } from '../src/game/sim';
import type { ClassId } from '../src/game/types';
import { allKeys, setLang } from '../src/i18n';

const LANGS = ['en', 'de'] as const;
const placeholders = (text: string): string[] => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
const nsKeys = (lang: string, ns: string): string[] => Object.keys(allKeys(lang)).filter((k) => k.startsWith(`${ns}.`)).sort();

/** Eine fertige Zeile darf weder einen offenen Platzhalter noch einen rohen Schlüssel enthalten. */
function expectClean(lines: EffectLine[], context: string): void {
  for (const line of lines) {
    expect(line.text, context).not.toMatch(/[{}]/);
    expect(line.text, context).not.toMatch(/\b(mods|game|legacy)\.\w+\./);
    expect(line.text.length, context).toBeGreaterThan(3);
  }
}

afterEach(() => setLang('en'));

describe('Mods: Grundwerte und Zusammenführen', () => {
  it('ist ohne Teile neutral', () => {
    expect(combineMods()).toEqual(baseMods());
    expect(combineMods({}, undefined, null)).toEqual(baseMods());
    expect(describeMods(baseMods())).toEqual([]);
    expect(describeAgentMods(baseAgentMods())).toEqual([]);
  });

  it('multipliziert Faktoren und addiert Zuschläge', () => {
    const m = combineMods(
      { incomeMult: 1.2, upkeepMult: 0.5, maxAgentsAdd: 1, startCredits: 300, travelDaysAdd: -1 },
      { incomeMult: 1.25, maxAgentsAdd: 2, startCredits: -500, travelDaysAdd: -1, chanceAll: 0.05 },
      { incomeMult: 0.5, chanceAll: 0.05 },
    );
    expect(m.incomeMult).toBeCloseTo(0.75, 9);
    expect(m.upkeepMult).toBe(0.5);
    expect(m.maxAgentsAdd).toBe(3);
    expect(m.startCredits).toBe(-200);
    expect(m.travelDaysAdd).toBe(-2);
    expect(m.chanceAll).toBeCloseTo(0.1, 9);
    // Unberührte Felder bleiben neutral.
    expect(m.heatGainMult).toBe(1);
    expect(m.startHeat).toBe(0);
  });

  it('behandelt jede numerische Stellschraube nach ihrer Art', () => {
    const base = baseMods();
    for (const k of MOD_KEYS) {
      const neutral = base[k];
      expect([0, 1], k).toContain(neutral);
      const m = combineMods({ [k]: 2 } as Partial<Mods>, { [k]: 3 } as Partial<Mods>);
      expect(m[k], k).toBe(neutral === 1 ? 6 : 5);
    }
  });

  it('summiert Chancen je Operation, vereinigt Listen, nimmt die früheste Frist', () => {
    const a: Partial<Mods> = { opChance: { sabotage: 0.1, attune: 0.05 }, startDirectives: ['shellcos', 'lobby'], deadlineDay: 500 };
    const b: Partial<Mods> = { opChance: { sabotage: -0.04, purge: 0.02 }, startDirectives: ['lobby', 'deeplisten'], deadlineDay: 420, noTruces: true };
    const c: Partial<Mods> = { deadlineDay: null, noTruces: false, startAgentClasses: ['wire'] };
    const m = combineMods(a, b, c);
    expect(m.opChance.sabotage).toBeCloseTo(0.06, 9);
    expect(m.opChance.attune).toBeCloseTo(0.05, 9);
    expect(m.opChance.purge).toBeCloseTo(0.02, 9);
    expect(m.opChance.infiltrate).toBeUndefined();
    expect(m.startDirectives).toEqual(['shellcos', 'lobby', 'deeplisten']);
    expect(m.deadlineDay).toBe(420);
    expect(m.noTruces).toBe(true);
    expect(m.startAgentClasses).toEqual(['wire']);
    expect(combineMods(c, { startAgentClasses: ['razor', 'razor'] }).startAgentClasses).toEqual(['razor', 'razor']);
    expect(combineMods(a).deadlineDay).toBe(500);
    expect(combineMods({ noTruces: false }).noTruces).toBe(false);
  });

  it('verändert seine Eingaben nicht und übergeht Unsinn', () => {
    const part: Partial<Mods> = { incomeMult: 1.1, opChance: { sabotage: 0.1 }, startDirectives: ['shellcos'], startAgentClasses: ['ghost'] };
    const copy = JSON.parse(JSON.stringify(part));
    const m = combineMods(part, part);
    m.startDirectives.push('lobby');
    m.startAgentClasses!.push('suit');
    m.opChance.sabotage = 9;
    expect(part).toEqual(copy);
    const junk = { incomeMult: Number.NaN, upkeepMult: 'viel', startCredits: Infinity, opChance: { sabotage: 'x' } } as unknown as Partial<Mods>;
    expect(combineMods(junk)).toEqual(baseMods());
  });
});

describe('Mods: Inhalte', () => {
  it('hat die verlangten Mengen und festen Kennungen', () => {
    expect(DOCTRINES.map((d) => d.id)).toEqual(['board', 'ledger', 'ghost', 'survey', 'ironhand', 'syndicate']);
    const mandateIds = MANDATES.map((m) => m.id);
    for (const id of ['austerity', 'scrutiny', 'skeleton', 'cartel', 'thinwalls', 'deadline', 'noquarter']) expect(mandateIds).toContain(id);
    expect(MANDATES.length).toBeGreaterThanOrEqual(8);
    expect(CONDITIONS.length).toBeGreaterThanOrEqual(14);
    expect(AGENT_TRAITS.length).toBeGreaterThanOrEqual(14);
    expect(AGENT_TRAITS.filter((x) => x.kind !== 'plain').length).toBeGreaterThanOrEqual(4);
    expect(AGENT_TRAITS.filter((x) => x.kind === 'undertone').length).toBeGreaterThanOrEqual(3);
    for (const list of [DOCTRINES, MANDATES, CONDITIONS, AGENT_TRAITS]) {
      const ids = list.map((x) => x.id as string);
      expect(new Set(ids).size).toBe(ids.length);
    }
    // Doktrinen und Auflagen teilen sich den Kennungsraum der Freischaltungen.
    const shared = [...DOCTRINES.map((d) => d.id as string), ...MANDATES.map((m) => m.id as string)];
    expect(new Set(shared).size).toBe(shared.length);
  });

  it('gibt jeder Doktrin außer dem Konsens eine echte Stärke und eine echte Schwäche', () => {
    const board = doctrineById('board')!;
    expect(board.unlockCost).toBe(0);
    expect(runMods('board')).toEqual(baseMods());
    for (const d of DOCTRINES) {
      if (d.id === 'board') continue;
      expect(d.unlockCost, d.id).toBeGreaterThan(0);
      const lines = describeMods(d.mods);
      expect(lines.filter((l) => l.tone === 'good').length, d.id).toBeGreaterThanOrEqual(2);
      expect(lines.filter((l) => l.tone === 'bad').length, d.id).toBeGreaterThanOrEqual(2);
    }
    // Die Identitäten, wie sie versprochen sind.
    expect(runMods('ledger').incomeMult).toBeGreaterThan(1);
    expect(runMods('ledger').heatGainMult).toBeGreaterThan(1);
    expect(runMods('ghost').heatGainMult).toBeLessThan(1);
    expect(runMods('ghost').incomeMult).toBeLessThan(1);
    expect(runMods('survey').startDirectives).toContain('deeplisten');
    expect(runMods('survey').resonanceDriftAdd).toBeGreaterThan(0);
    expect(runMods('ironhand').opChance.sabotage).toBeGreaterThan(0);
    expect(runMods('ironhand').unrestGainMult).toBeGreaterThan(1);
    expect(runMods('syndicate').maxAgentsAdd).toBeGreaterThan(0);
    expect(runMods('syndicate').agentStatAdd).toBeLessThan(0);
    expect(runMods('syndicate').incomeMult).toBeLessThan(1);
  });

  it('macht jede Auflage zu einer reinen Erschwernis mit Wertungsaufschlag', () => {
    for (const m of MANDATES) {
      const lines = describeMods(m.mods);
      expect(lines.length, m.id).toBeGreaterThan(0);
      expect(toneOf(lines), m.id).toBe('bad');
      expect(m.scoreBonus, m.id).toBeGreaterThanOrEqual(0.05);
      expect(m.scoreBonus, m.id).toBeLessThanOrEqual(0.5);
      expect(m.unlockCost, m.id).toBeGreaterThanOrEqual(0);
    }
    // Zwei bis drei Auflagen sind von Anfang an da.
    const free = MANDATES.filter((m) => m.unlockCost === 0).length;
    expect(free).toBeGreaterThanOrEqual(2);
    expect(free).toBeLessThanOrEqual(3);
    expect(runMods('board', ['deadline']).deadlineDay).toBeGreaterThan(0);
    expect(runMods('board', ['noquarter']).noTruces).toBe(true);
    expect(runMods('board', ['skeleton']).maxAgentsAdd).toBeLessThan(0);
  });

  it('kennzeichnet den Ton jeder Weltlage so, wie ihre Zahlen wirken', () => {
    const tones = { good: 0, bad: 0, mixed: 0 };
    for (const c of CONDITIONS) {
      const lines = describeMods(c.mods);
      expect(lines.length, c.id).toBeGreaterThan(0);
      expect(toneOf(lines), c.id).toBe(c.tone);
      expect(c.tags.length, c.id).toBeGreaterThan(0);
      tones[c.tone]++;
    }
    expect(tones.good).toBeGreaterThanOrEqual(3);
    expect(tones.bad).toBeGreaterThanOrEqual(3);
    expect(tones.mixed).toBeGreaterThanOrEqual(3);
  });

  it('kennzeichnet die Art jedes Aktenvermerks so, wie seine Zahlen wirken', () => {
    for (const tr of AGENT_TRAITS) {
      const lines = describeAgentMods(tr.mods);
      expect(lines.length, tr.id).toBeGreaterThan(0);
      expect(toneOf(lines), tr.id).toBe(tr.kind === 'plain' ? 'good' : 'mixed');
      for (const cls of CLASS_IDS) expect(tr.weights[cls], tr.id).toBeGreaterThanOrEqual(0);
      expect(CLASS_IDS.some((cls) => tr.weights[cls] > 0), tr.id).toBe(true);
    }
    // Vom Unterton gezeichnet heißt: hat mit Einstimmung oder Zerfall zu tun.
    const listener = agentMods('listener');
    expect(listener.opChance.attune).toBeGreaterThan(0);
    expect(listener.strainGainMult).toBeGreaterThan(1);
  });
});

describe('Mods: unbekannte Kennungen', () => {
  const junk = ['constructor', '__proto__', 'toString', '', 'nope', 42, null, undefined, {}, []];

  it('übergeht sie in runMods und zählt Doppelte einmal', () => {
    for (const id of junk) {
      expect(runMods(id, [id], [id]), String(id)).toEqual(baseMods());
      expect(doctrineById(id)).toBeUndefined();
      expect(mandateById(id)).toBeUndefined();
      expect(conditionById(id)).toBeUndefined();
      expect(agentTraitById(id)).toBeUndefined();
      expect(agentMods(id)).toEqual(baseAgentMods());
    }
    expect(runMods(undefined, undefined, undefined)).toEqual(baseMods());
    expect(runMods('board', 'austerity', { 0: 'boom' })).toEqual(baseMods());
    expect(runMods('ledger', ['austerity', 'weg', 'austerity'], ['boom', 7, 'boom'])).toEqual(runMods('ledger', ['austerity'], ['boom']));
    expect(runMods('nope', ['austerity'])).toEqual(runMods('board', ['austerity']));
  });

  it('setzt runMods aus Schwierigkeit, Doktrin, Weltlagen und Auflagen zusammen', () => {
    const diff: Partial<Mods> = { startCredits: 700, rivalActivityMult: 0.9 };
    const got = runMods('ghost', ['austerity', 'cartel'], ['boom', 'porous'], diff);
    const want = combineMods(
      diff, doctrineById('ghost')!.mods, conditionById('boom')!.mods, conditionById('porous')!.mods,
      mandateById('austerity')!.mods, mandateById('cartel')!.mods,
    );
    expect(got).toEqual(want);
    expect(got.startCredits).toBe(700 + doctrineById('ghost')!.mods.startCredits! + mandateById('austerity')!.mods.startCredits!);
    expect(got.startCredits).toBeLessThan(700);
    expect(got.incomeMult).toBeCloseTo(doctrineById('ghost')!.mods.incomeMult! * conditionById('boom')!.mods.incomeMult!, 9);
    expect(got.rivalActivityMult).toBeCloseTo(0.9 * conditionById('porous')!.mods.rivalActivityMult! * mandateById('cartel')!.mods.rivalActivityMult!, 9);
  });

  it('liefert für Spielstände ohne die neuen Felder neutrale Mods', () => {
    const s = createGame(3);
    expect(modsOf(s)).toEqual(baseMods());
    const run = { doctrine: 'ledger', mandates: ['scrutiny'], conditions: ['recess', 'nope'] };
    expect(modsOf(run)).toEqual(runMods('ledger', ['scrutiny'], ['recess']));
    // Zwischengespeichert: dieselben Kennungen, dasselbe Objekt.
    expect(modsOf({ ...run })).toBe(modsOf(run));
    expect(modsOf({ doctrine: 7, mandates: 'x', conditions: null })).toEqual(baseMods());
  });
});

describe('Mods: Auswürfeln', () => {
  it('zieht Weltlagen deterministisch, ohne Doppelte und ohne Unverträgliches', () => {
    const seen = new Set<string>();
    for (let seed = 1; seed <= 400; seed++) {
      const a = { rng: seed * 7919 };
      const b = { rng: seed * 7919 };
      const first = rollConditions(a);
      expect(rollConditions(b)).toEqual(first);
      expect(a.rng).toBe(b.rng);
      expect(first).toHaveLength(2);
      const defs = first.map((id) => conditionById(id)!);
      expect(conditionsCompatible(defs[0], defs[1]), first.join('+')).toBe(true);
      for (const id of first) seen.add(id);
    }
    // Jede Weltlage kommt vor.
    expect(seen.size).toBe(CONDITIONS.length);
  });

  it('verbraucht je Weltlage genau eine Zufallszahl und achtet auf die Anzahl', () => {
    const h = { rng: 99 };
    const ref = { rng: 99 };
    rollConditions(h, 3);
    rand(ref);
    rand(ref);
    rand(ref);
    expect(h.rng).toBe(ref.rng);
    expect(rollConditions({ rng: 5 }, 0)).toEqual([]);
    expect(rollConditions({ rng: 5 }, 1)).toHaveLength(1);
    // Mehr als es verträgliche Gruppen gibt, geht nicht: Dann ist jede Gruppe einmal vertreten.
    const groups = new Set(CONDITIONS.flatMap((c) => c.tags)).size;
    const all = rollConditions({ rng: 5 }, 99);
    expect(all).toHaveLength(groups);
    expect(new Set(all).size).toBe(all.length);
  });

  it('würfelt Aktenvermerke deterministisch und nach Klasse gewichtet', () => {
    const N = 4000;
    const hist: Record<ClassId, Record<string, number>> = { ghost: {}, razor: {}, wire: {}, suit: {} };
    for (const cls of CLASS_IDS) {
      const a = { rng: 1234 };
      const b = { rng: 1234 };
      for (let i = 0; i < N; i++) {
        const id = rollAgentTrait(a, cls);
        expect(rollAgentTrait(b, cls)).toBe(id);
        expect(agentTraitById(id)).toBeDefined();
        hist[cls][id] = (hist[cls][id] ?? 0) + 1;
      }
      expect(a.rng).toBe(b.rng);
    }
    // Genau eine Zufallszahl je Wurf.
    const h = { rng: 8 };
    const ref = { rng: 8 };
    rollAgentTrait(h, 'ghost');
    rand(ref);
    expect(h.rng).toBe(ref.rng);
    for (const tr of AGENT_TRAITS) {
      for (const cls of CLASS_IDS) {
        const total = AGENT_TRAITS.reduce((sum, x) => sum + x.weights[cls], 0);
        const share = (hist[cls][tr.id] ?? 0) / N;
        const expected = tr.weights[cls] / total;
        if (expected === 0) expect(share, `${tr.id}/${cls}`).toBe(0);
        else expect(Math.abs(share - expected), `${tr.id}/${cls}`).toBeLessThan(0.03);
      }
    }
    expect(hist.ghost.locksmith).toBeGreaterThan(hist.razor.locksmith * 2);
    expect(hist.razor.loud).toBeGreaterThan(hist.suit.loud * 2);
  });
});

describe('Mods: Helfer für die Simulation', () => {
  it('rechnet Reisetage nie unter null und lässt Ortsfeste in Ruhe', () => {
    const slow = combineMods({ travelDaysAdd: 1 });
    const fast = combineMods({ travelDaysAdd: -1 });
    const courier = agentMods('courier');
    expect(travelDays(0, slow)).toBe(0);
    expect(travelDays(2, baseMods())).toBe(2);
    expect(travelDays(2, slow)).toBe(3);
    expect(travelDays(1, fast)).toBe(0);
    expect(travelDays(1, fast, courier)).toBe(0);
    expect(travelDays(4, fast, courier)).toBe(2);
    expect(travelDays(3, slow, courier)).toBe(3);
    for (let hops = 0; hops < 8; hops++) expect(travelDays(hops, combineMods({ travelDaysAdd: -9 }), courier)).toBe(0);
  });

  it('summiert Chancen, Siegziel, Agentenplätze und Werte', () => {
    const m = combineMods({ chanceAll: 0.02, opChance: { sabotage: 0.1 }, winSectorsAdd: 2, maxAgentsAdd: -1, agentStatAdd: -1 });
    expect(chanceBonus('sabotage', m, agentMods('loud'))).toBeCloseTo(0.22, 9);
    expect(chanceBonus('sabotage', m)).toBeCloseTo(0.12, 9);
    expect(chanceBonus('purge', m, agentMods('loud'))).toBeCloseTo(0.02, 9);
    expect(chanceBonus('attune', baseMods(), agentMods('tonedeaf'))).toBeLessThan(0);
    expect(winTarget(baseMods())).toBe(WIN_SECTORS);
    expect(winTarget(m)).toBe(WIN_SECTORS + 2);
    expect(agentLimit(4, m)).toBe(3);
    expect(agentLimit(6, runMods('syndicate'))).toBe(8);
    expect(agentLimit(4, combineMods({ maxAgentsAdd: -9 }))).toBe(2);
    expect(agentLimit(4, runMods('ghost', ['skeleton']))).toBe(2);
    expect(agentLimit(6, runMods('ghost', ['skeleton']))).toBe(3);
    const stats = { stealth: 1, force: 10, net: 5, sway: 6 };
    expect(bakeStats(stats, m, agentMods('loud'))).toEqual({ stealth: 1, force: 10, net: 4, sway: 5 });
    expect(bakeStats(stats, baseMods(), agentMods('tenured'))).toEqual({ stealth: 2, force: 10, net: 5, sway: 7 });
    expect(stats).toEqual({ stealth: 1, force: 10, net: 5, sway: 6 });
    expect(startClasses(baseMods())).toBeUndefined();
    expect(startClasses(runMods('syndicate'))).toEqual(['ghost', 'suit', 'razor']);
    expect(startClasses(combineMods({ startAgentClasses: ['nope' as ClassId] }))).toBeUndefined();
  });

  it('liefert Agenten-Mods als eigene Kopie', () => {
    const a = agentMods('listener');
    a.opChance.attune = 9;
    a.stat.net = 9;
    expect(agentMods('listener').opChance.attune).toBeCloseTo(0.15, 9);
    expect(agentMods('listener').stat.net).toBe(1);
    expect(agentMods(undefined)).toEqual(baseAgentMods());
  });
});

describe('Mods: Texte', () => {
  it('hat für jeden Eintrag alle Schlüssel in beiden Sprachen', () => {
    const need: string[] = [];
    for (const d of DOCTRINES) need.push(`mods.doctrine.${d.id}.name`, `mods.doctrine.${d.id}.tagline`, `mods.doctrine.${d.id}.desc`);
    for (const m of MANDATES) need.push(`mods.mandate.${m.id}.name`, `mods.mandate.${m.id}.desc`);
    for (const c of CONDITIONS) need.push(`mods.condition.${c.id}.name`, `mods.condition.${c.id}.desc`);
    for (const tr of AGENT_TRAITS) need.push(`mods.trait.${tr.id}.name`, `mods.trait.${tr.id}.desc`);
    for (const k of [...MOD_KEYS, ...AGENT_MOD_KEYS]) {
      if (k === 'travelDaysAdd') need.push('mods.fx.travelDaysAdd_one', 'mods.fx.travelDaysAdd_other');
      else need.push(`mods.fx.${k}`);
    }
    need.push('mods.fx.opChance', 'mods.fx.stat', 'mods.fx.startDirective', 'mods.fx.startAgents', 'mods.fx.deadline', 'mods.fx.noTruces', 'mods.fmt.pct');
    for (const tone of ['good', 'bad', 'mixed']) need.push(`mods.ui.tone.${tone}`);
    for (const kind of ['plain', 'edged', 'undertone']) need.push(`mods.ui.traitKind.${kind}`);
    for (const lang of LANGS) {
      const dict = allKeys(lang);
      for (const key of need) expect((dict[key] ?? '').trim().length, `${lang}: ${key}`).toBeGreaterThan(0);
    }
  });

  it('hat in Englisch und Deutsch dieselben Schlüssel und Platzhalter', () => {
    const en = nsKeys('en', 'mods');
    expect(en.length).toBeGreaterThan(150);
    expect(nsKeys('de', 'mods')).toEqual(en);
    for (const key of en) expect(placeholders(allKeys('de')[key]), key).toEqual(placeholders(allKeys('en')[key]));
  });

  it('liefert Namen und Beschreibungen über Getter in der gewählten Sprache', () => {
    for (const lang of LANGS) {
      setLang(lang);
      const dict = allKeys(lang);
      for (const d of DOCTRINES) {
        expect(d.name).toBe(dict[`mods.doctrine.${d.id}.name`]);
        expect(d.tagline).toBe(dict[`mods.doctrine.${d.id}.tagline`]);
        expect(d.desc).toBe(dict[`mods.doctrine.${d.id}.desc`]);
      }
      for (const m of MANDATES) expect(m.name).toBe(dict[`mods.mandate.${m.id}.name`]);
      for (const c of CONDITIONS) expect(c.desc).toBe(dict[`mods.condition.${c.id}.desc`]);
      for (const tr of AGENT_TRAITS) expect(tr.name).toBe(dict[`mods.trait.${tr.id}.name`]);
    }
    setLang('de');
    const de = doctrineById('ledger')!.name;
    setLang('en');
    expect(doctrineById('ledger')!.name).not.toBe(de);
  });

  it('hält Zahlen aus der Prosa heraus, damit nur describeMods Werte nennt', () => {
    for (const lang of LANGS) {
      for (const [key, text] of Object.entries(allKeys(lang))) {
        if (/^mods\.(doctrine|mandate|condition|trait)\./.test(key)) expect(text, `${lang}: ${key}`).not.toMatch(/\d/);
      }
    }
  });
});

describe('Mods: describeMods', () => {
  it('deckt jede numerische Stellschraube in beide Richtungen ab', () => {
    for (const lang of LANGS) {
      setLang(lang);
      const base = baseMods();
      for (const k of MOD_KEYS) {
        const isMult = base[k] === 1;
        const up = describeMods({ [k]: isMult ? 1.5 : k === 'chanceAll' || k === 'resonanceDriftAdd' ? 0.2 : 2 } as Partial<Mods>);
        const down = describeMods({ [k]: isMult ? 0.5 : k === 'chanceAll' || k === 'resonanceDriftAdd' ? -0.2 : -2 } as Partial<Mods>);
        const one = describeMods({ [k]: isMult ? 1.01 : k === 'chanceAll' || k === 'resonanceDriftAdd' ? 0.01 : 1 } as Partial<Mods>);
        expect(up, `${lang}: ${k}`).toHaveLength(1);
        expect(down, `${lang}: ${k}`).toHaveLength(1);
        expect(one, `${lang}: ${k}`).toHaveLength(1);
        expectClean([...up, ...down, ...one], `${lang}: ${k}`);
        expect(up[0].tone, k).not.toBe('neutral');
        expect(down[0].tone, k).not.toBe(up[0].tone);
        expect(up[0].text, k).toContain('+');
        expect(down[0].text, k).toContain('−');
        expect(up[0].text, k).not.toBe(down[0].text);
        // Neutral bleibt unerwähnt.
        expect(describeMods({ [k]: base[k] } as Partial<Mods>), k).toEqual([]);
      }
    }
  });

  it('deckt Chancen, Startdirektiven, Anfangsstab, Frist und Stillhalteverbot ab', () => {
    for (const lang of LANGS) {
      setLang(lang);
      for (const op of OP_IDS) {
        const up = describeMods({ opChance: { [op]: 0.08 } });
        const down = describeMods({ opChance: { [op]: -0.08 } });
        expect(up, op).toHaveLength(1);
        expect(up[0].tone).toBe('good');
        expect(up[0].text).toContain('+8');
        expect(down[0].tone).toBe('bad');
        expect(down[0].text).toContain('−8');
        expectClean([...up, ...down], `${lang}: ${op}`);
        expect(up[0].text).toContain(allKeys(lang)[`game.op.${op}.name`]);
      }
      const dirs = describeMods({ startDirectives: ['shellcos', 'deeplisten'] });
      expect(dirs).toHaveLength(2);
      expect(dirs[0].text).toContain(allKeys(lang)['game.directive.shellcos.name']);
      const staff = describeMods({ startAgentClasses: ['ghost', 'wire'] });
      expect(staff).toHaveLength(1);
      expect(staff[0].tone).toBe('neutral');
      expect(staff[0].text).toContain(allKeys(lang)['game.class.wire']);
      const deadline = describeMods({ deadlineDay: 420 });
      expect(deadline).toHaveLength(1);
      expect(deadline[0].text).toContain('420');
      expect(deadline[0].tone).toBe('bad');
      expect(describeMods({ noTruces: true })).toHaveLength(1);
      expect(describeMods({ noTruces: false, deadlineDay: null, startDirectives: [], opChance: {} })).toEqual([]);
      expectClean([...dirs, ...staff, ...deadline, ...describeMods({ noTruces: true })], lang);
    }
  });

  it('nennt echte Werte: Prozent, Punkte, Tage und Drift', () => {
    // Zahl und Prozentzeichen hält t() mit einem geschützten Leerzeichen zusammen.
    expect(describeMods({ incomeMult: 1.15 })[0].text).toBe('Sector income +15\u00a0%');
    expect(describeMods({ incomeMult: 0.82 })[0].text).toBe('Sector income −18\u00a0%');
    expect(describeMods({ wageMult: 0.6 })[0]).toEqual({ text: 'Agent salaries −40\u00a0%', tone: 'good' });
    expect(describeMods({ travelDaysAdd: -1 })[0].text).toBe('Travel time −1 day per journey');
    expect(describeMods({ travelDaysAdd: 2 })[0].text).toBe('Travel time +2 days per journey');
    expect(describeMods({ resonanceDriftAdd: 0.02 })[0].text).toContain('+2 ');
    expect(describeMods({ resonanceDriftAdd: 0.025 })[0].text).toContain('+2.5 ');
    expect(describeMods({ startCredits: -500 })[0].text).toBe('Starting capital −500 Cr');
    expect(describeMods({ opChance: { sabotage: 0.12 } })[0].text).toBe('Sabotage: success chance +12\u00a0%');
    expect(scoreBonusText(0.15)).toBe('+15\u00a0%');
    setLang('de');
    expect(describeMods({ incomeMult: 1.15 })[0].text).toBe('Sektoreinkommen +15\u00a0%');
    expect(describeMods({ travelDaysAdd: 1 })[0].text).toBe('Reisezeit +1 Tag je Reise');
    expect(describeMods({ resonanceDriftAdd: 0.025 })[0].text).toContain('+2,5 ');
  });

  it('beschreibt jeden Inhalt und den ganzen Lauf vollständig', () => {
    for (const lang of LANGS) {
      setLang(lang);
      for (const d of DOCTRINES) expectClean(describeMods(d.mods), `${lang}: ${d.id}`);
      for (const m of MANDATES) expectClean(describeMods(m.mods), `${lang}: ${m.id}`);
      for (const c of CONDITIONS) expectClean(describeMods(c.mods), `${lang}: ${c.id}`);
      for (const tr of AGENT_TRAITS) expectClean(describeAgentMods(tr.mods), `${lang}: ${tr.id}`);
      const everything = runMods('survey', MANDATES.map((m) => m.id), ['audible', 'slump']);
      const lines = describeMods(everything);
      expect(lines.length).toBeGreaterThan(15);
      expectClean(lines, `${lang}: alles`);
    }
  });

  it('deckt jede Stellschraube der Agenten ab', () => {
    for (const lang of LANGS) {
      setLang(lang);
      const base = baseAgentMods();
      for (const k of AGENT_MOD_KEYS) {
        const isMult = base[k] === 1;
        const up = describeAgentMods({ [k]: isMult ? 1.3 : 1 } as Partial<AgentMods>);
        const down = describeAgentMods({ [k]: isMult ? 0.7 : -1 } as Partial<AgentMods>);
        expect(up, k).toHaveLength(1);
        expect(down, k).toHaveLength(1);
        expect(down[0].tone, k).not.toBe(up[0].tone);
        expectClean([...up, ...down], `${lang}: ${k}`);
      }
      for (const st of STATS) {
        const line = describeAgentMods({ stat: { [st]: 1 } });
        expect(line, st).toHaveLength(1);
        expect(line[0].tone).toBe('good');
        expect(line[0].text).toContain(allKeys(lang)[`game.stat.${st}.name`]);
        expect(describeAgentMods({ stat: { [st]: -1 } })[0].tone).toBe('bad');
      }
      for (const op of OP_IDS) expect(describeAgentMods({ opChance: { [op]: 0.1 } }), op).toHaveLength(1);
    }
  });

  it('fasst den Ton einer Zeilenliste zusammen', () => {
    const line = (tone: EffectLine['tone']): EffectLine => ({ text: 'x', tone });
    expect(toneOf([line('good'), line('neutral')])).toBe('good');
    expect(toneOf([line('bad')])).toBe('bad');
    expect(toneOf([line('good'), line('bad')])).toBe('mixed');
    expect(toneOf([line('neutral')])).toBe('mixed');
    expect(toneOf([])).toBe('mixed');
  });
});
