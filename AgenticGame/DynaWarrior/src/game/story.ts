import { pick, rand } from '../engine/rng';
import {
  addInfluence, clamp, controlledCount, controller, feedResonance, has, makeAgent, maxAgents, ref, sectorById, selfNames, selfRefs,
  truceBroker, worldMods,
} from './core';
import { allied } from './coop';
import { CAMPAIGN_STORY } from './campaignStory';
import { CLASS_IDS, FACTION_IDS, FACTIONS } from './data';
import { mapOf } from './maps';
import { sectorName, t } from '../i18n';
import type { Params } from '../i18n';
import type { Agent, Corp, FactionId, GameState, Sector } from './types';

/** Ein Ereignis betrifft immer genau einen Konzern: Bedingungen und Wirkungen lesen und schreiben me. */
export interface StoryCtx {
  s: GameState;
  corp: FactionId;
  me: Corp;
}

/** Protokollzeile als Schlüssel und Platzhalter (siehe LogEntry). */
export interface StoryLine {
  key: string;
  params?: Record<string, string | number>;
}

export interface StoryChoice {
  label: () => string;
  hint: () => string;
  can?: (c: StoryCtx) => boolean;
  /** Wendet die Wirkung an und liefert die Zeile für das Protokoll. */
  apply: (c: StoryCtx, sec: Sector | null) => StoryLine;
}

export interface StoryEvent {
  id: string;
  title: () => string;
  weird?: boolean;
  once?: boolean;
  /** Löst aus, sobald die Resonanz diesen Wert erreicht (nicht im Zufallspool). */
  threshold?: number;
  cond?: (c: StoryCtx) => boolean;
  /** Wählt einen betroffenen Sektor. Ohne Treffer findet das Ereignis nicht statt. */
  sector?: (c: StoryCtx) => Sector | null;
  text: (c: StoryCtx, sec: Sector | null) => string;
  choices: StoryChoice[];
}

export const storyCtx = (s: GameState, corp: FactionId): StoryCtx => ({ s, corp, me: s.corps[corp] });

/** Ereignistext in der aktuellen Sprache. {corp}, {brand} und {hq} meinen den betroffenen Konzern. */
const tx = (c: StoryCtx, key: string, params?: Params): string => t(key, { ...selfNames(c.s, c.corp), ...params });
/** Protokollzeile mit denselben Platzhaltern, als Verweise. */
const line = (c: StoryCtx, key: string, params?: Record<string, string | number>): StoryLine => ({
  key,
  params: { ...selfRefs(c.s, c.corp), ...params },
});

const heat = (c: StoryCtx, d: number) => {
  c.me.heat = clamp(c.me.heat + d, 0, 100);
};
/** Die Resonanz gehört allen: Wer sie füttert, schiebt jeden näher an die Konvergenz. */
const resonance = (c: StoryCtx, d: number) => feedResonance(c.s, c.corp, d);
const strainAll = (c: StoryCtx, d: number) => {
  for (const a of c.me.agents) a.strain = clamp(a.strain + d, 0, 99);
};
const pickSector = (c: StoryCtx, f: (sec: Sector) => boolean): Sector | null => {
  const list = c.s.sectors.filter(f);
  return list.length ? pick(c.s, list) : null;
};
const canPay = (n: number) => (c: StoryCtx) => c.me.credits >= n;
const data = (c: StoryCtx, d: number) => {
  c.me.data = Math.max(0, c.me.data + d);
};
/** Der am stärksten zerfallene Agent. Ohne Zufall, damit Text und Wirkung denselben treffen. */
const worn = (c: StoryCtx): Agent | null =>
  c.me.agents.length ? c.me.agents.reduce((a, b) => (b.strain > a.strain ? b : a)) : null;
/** Der ranghöchste Agent. */
const senior = (c: StoryCtx): Agent | null =>
  c.me.agents.length ? c.me.agents.reduce((a, b) => (b.level > a.level ? b : a)) : null;
/** Der lauteste Nachbar eines stillen Sektors. */
const louder = (s: GameState, sec: Sector): Sector =>
  sec.links.map((id) => sectorById(s, id)).reduce((a, b) => (b.stillness < a.stillness ? b : a));
/** Die anderen drei Konzerne. */
const others = (c: StoryCtx): FactionId[] => FACTION_IDS.filter((f) => f !== c.corp);
/** Ein bestimmter anderer Konzern, der noch im Spiel ist. Ereignisse über ihn treffen ihn nie selbst. */
const rivalAlive = (c: StoryCtx, f: FactionId): boolean => c.corp !== f && c.s.corps[f].alive && !allied(c.s, c.corp, f);
/** Lebende KI-Konzerne: nur mit ihnen lässt sich ein Stillhalten vereinbaren. */
const aiRivals = (c: StoryCtx): FactionId[] => others(c).filter((f) => c.s.corps[f].alive && c.s.corps[f].control === 'ai' && !allied(c.s, c.corp, f));

/** Ereignis ohne Titel, Beschriftung und Hinweis: die kommen über die Kennung aus story.json. */
type ChoiceDef = Omit<StoryChoice, 'label' | 'hint'>;
type EventDef = Omit<StoryEvent, 'title' | 'choices'> & { choices: ChoiceDef[] };

/**
 * Stillhalteabkommen gegen Gebühr. Es kommt vom Anbieter der Partie (truceBroker): von Meridian, und von
 * Helix, wenn ein Mensch Meridian führt – nie für den Anbieter selbst, nur, solange die KI ihn führt, und
 * nur in der Solopartie.
 */
const truceEvent = (id: string, broker: FactionId): EventDef => ({
  id,
  cond: (c) =>
    !worldMods(c.s).noTruces && truceBroker(c.s) === broker && aiRivals(c).includes(broker) && c.s.corps[broker].truce[c.corp] === 0 && c.s.day >= 30,
  text: (c) => tx(c, `story.${id}.text`, { faction: FACTIONS[broker].name }),
  choices: [
    {
      can: canPay(300),
      apply: (c) => {
        c.me.credits -= 300;
        c.s.corps[broker].truce[c.corp] = 60;
        return line(c, `story.${id}.c0.result`);
      },
    },
    {
      apply: (c) => line(c, `story.${id}.c1.result`),
    },
  ],
});

const DEFS: EventDef[] = [
  {
    id: 'borehole',
    weird: true,
    once: true,
    cond: (c) => c.s.day >= 12 && !has(c.me, 'deeplisten'),
    text: (c) => tx(c, 'story.borehole.text'),
    choices: [
      {
        can: canPay(200),
        apply: (c) => {
          c.me.credits -= 200;
          c.me.data += 40;
          resonance(c, 2);
          return line(c, 'story.borehole.c0.result');
        },
      },
      {
        apply: (c) => line(c, 'story.borehole.c1.result'),
      },
    ],
  },
  {
    id: 'witness',
    cond: (c) => c.me.heat >= 15,
    text: (c) => tx(c, 'story.witness.text'),
    choices: [
      {
        can: canPay(300),
        apply: (c) => {
          c.me.credits -= 300;
          heat(c, -8);
          return line(c, 'story.witness.c0.result');
        },
      },
      {
        can: canPay(150),
        apply: (c) => {
          c.me.credits -= 150;
          c.me.data += 25;
          return line(c, 'story.witness.c1.result');
        },
      },
      {
        apply: (c) => {
          heat(c, 10);
          strainAll(c, 6);
          return line(c, 'story.witness.c2.result');
        },
      },
    ],
  },
  {
    id: 'strike',
    sector: (c) => pickSector(c, (x) => x.influence[c.corp] >= 30 && x.stillness < 50),
    text: (c, sec) => tx(c, 'story.strike.text', { sector: sectorName(sec!) }),
    choices: [
      {
        can: canPay(250),
        apply: (c, sec) => {
          c.me.credits -= 250;
          sec!.unrest = clamp(sec!.unrest - 25, 0, 100);
          addInfluence(c.s, sec!, c.corp, 5);
          return line(c, 'story.strike.c0.result', { sector: ref.sector(sec!) });
        },
      },
      {
        apply: (c, sec) => {
          heat(c, 7);
          sec!.unrest = clamp(sec!.unrest + 30, 0, 100);
          return line(c, 'story.strike.c1.result', { sector: ref.sector(sec!) });
        },
      },
    ],
  },
  {
    id: 'defector',
    cond: (c) => c.me.agents.length < maxAgents(c.s, c.corp) && c.s.day >= 25,
    text: (c) => tx(c, 'story.defector.text'),
    choices: [
      {
        can: (c) => c.me.credits >= 350 && c.me.agents.length < maxAgents(c.s, c.corp),
        apply: (c) => {
          c.me.credits -= 350;
          const a = makeAgent(c.s, c.corp, pick(c.s, CLASS_IDS), 3, c.s.hq[c.corp]);
          c.me.agents.push(a);
          if (rand(c.s) < 0.25) {
            heat(c, 12);
            return line(c, 'story.defector.c0.resultMole', { agent: a.name });
          }
          return line(c, 'story.defector.c0.result', { agent: a.name });
        },
      },
      {
        apply: (c) => {
          c.me.data += 20;
          heat(c, 3);
          return line(c, 'story.defector.c1.result');
        },
      },
    ],
  },
  {
    id: 'audit',
    cond: (c) => c.me.heat >= 40,
    text: (c) => tx(c, 'story.audit.text'),
    choices: [
      {
        can: canPay(450),
        apply: (c) => {
          c.me.credits -= 450;
          heat(c, -22);
          return line(c, 'story.audit.c0.result');
        },
      },
      {
        apply: (c) => {
          c.me.credits -= 150;
          c.me.data = Math.max(0, c.me.data - 10);
          heat(c, -8);
          return line(c, 'story.audit.c1.result');
        },
      },
      {
        apply: (c) => {
          if (rand(c.s) < 0.55) return line(c, 'story.audit.c2.result');
          heat(c, 15);
          return line(c, 'story.audit.c2.result2');
        },
      },
    ],
  },
  truceEvent('truce', 'meridian'),
  truceEvent('truce_helix', 'helix'),
  {
    id: 'blackout',
    sector: (c) => pickSector(c, (x) => x.influence[c.corp] < 50 && x.hq === null),
    text: (c, sec) => tx(c, 'story.blackout.text', { sector: sectorName(sec!) }),
    choices: [
      {
        apply: (c) => {
          c.me.data += 35;
          heat(c, 6);
          return line(c, 'story.blackout.c0.result');
        },
      },
      {
        can: canPay(200),
        apply: (c, sec) => {
          c.me.credits -= 200;
          addInfluence(c.s, sec!, c.corp, 10);
          return line(c, 'story.blackout.c1.result', { sector: ref.sector(sec!) });
        },
      },
    ],
  },
  {
    id: 'dream',
    weird: true,
    cond: (c) => c.s.resonance >= 8 && c.me.agents.length >= 2,
    text: (c) => tx(c, 'story.dream.text'),
    choices: [
      {
        can: canPay(120),
        apply: (c) => {
          c.me.credits -= 120;
          strainAll(c, -12);
          return line(c, 'story.dream.c0.result');
        },
      },
      {
        apply: (c) => {
          c.me.data += 30;
          resonance(c, 3);
          return line(c, 'story.dream.c1.result');
        },
      },
    ],
  },
  {
    id: 'quiet',
    weird: true,
    sector: (c) => pickSector(c, (x) => x.stillness >= 25),
    text: (c, sec) => tx(c, 'story.quiet.text', { sector: sectorName(sec!) }),
    choices: [
      {
        apply: (c) => {
          c.me.credits += 500;
          resonance(c, 4);
          return line(c, 'story.quiet.c0.result');
        },
      },
      {
        can: canPay(250),
        apply: (c, sec) => {
          c.me.credits -= 250;
          sec!.stillness = clamp(sec!.stillness - 20, 0, 100);
          resonance(c, -3);
          return line(c, 'story.quiet.c1.result', { sector: ref.sector(sec!) });
        },
      },
    ],
  },
  // ------------------------------------------------------------------ Rivalen
  {
    id: 'helix_lapse',
    cond: (c) => rivalAlive(c, 'helix'),
    sector: (c) => pickSector(c, (x) => x.influence.helix >= 15 && x.hq !== 'helix'),
    text: (c, sec) => tx(c, 'story.helix_lapse.text', { faction: FACTIONS.helix.name, sector: sectorName(sec!) }),
    choices: [
      {
        can: canPay(300),
        apply: (c, sec) => {
          c.me.credits -= 300;
          addInfluence(c.s, sec!, 'helix', -6);
          addInfluence(c.s, sec!, c.corp, 10);
          return line(c, 'story.helix_lapse.c0.result', { sector: ref.sector(sec!) });
        },
      },
      {
        apply: (c) => {
          c.me.data += 30;
          heat(c, 4);
          return line(c, 'story.helix_lapse.c1.result');
        },
      },
      {
        apply: (c, sec) => {
          sec!.unrest = clamp(sec!.unrest + 15, 0, 100);
          return line(c, 'story.helix_lapse.c2.result', { sector: ref.sector(sec!) });
        },
      },
    ],
  },
  {
    id: 'ostrava_convoy',
    cond: (c) => rivalAlive(c, 'ostrava') && c.s.day >= 15,
    sector: (c) => pickSector(c, (x) => controller(x) === c.corp && x.hq === null),
    text: (c, sec) => tx(c, 'story.ostrava_convoy.text', { faction: FACTIONS.ostrava.name, sector: sectorName(sec!) }),
    choices: [
      {
        apply: (c, sec) => {
          c.me.credits += 350;
          addInfluence(c.s, sec!, 'ostrava', 6);
          return line(c, 'story.ostrava_convoy.c0.result', { sector: ref.sector(sec!) });
        },
      },
      {
        apply: (c) => {
          c.me.data += 30;
          heat(c, 8);
          return line(c, 'story.ostrava_convoy.c1.result');
        },
      },
      {
        can: canPay(200),
        apply: (c, sec) => {
          c.me.credits -= 200;
          sec!.shield = Math.max(sec!.shield, 20);
          sec!.shieldBy = c.corp;
          return line(c, 'story.ostrava_convoy.c2.result', { sector: ref.sector(sec!) });
        },
      },
    ],
  },
  {
    id: 'meridian_custody',
    once: true,
    cond: (c) => rivalAlive(c, 'meridian') && c.s.day >= 20,
    text: (c) => tx(c, 'story.meridian_custody.text', { faction: FACTIONS.meridian.name }),
    choices: [
      {
        can: canPay(250),
        apply: (c) => {
          c.me.credits -= 250;
          c.me.data += 40;
          return line(c, 'story.meridian_custody.c0.result');
        },
      },
      {
        apply: (c) => {
          c.me.credits += 300;
          heat(c, 5);
          return line(c, 'story.meridian_custody.c1.result');
        },
      },
      {
        apply: (c) => line(c, 'story.meridian_custody.c2.result'),
      },
    ],
  },
  {
    id: 'liquidation',
    once: true,
    cond: (c) => others(c).some((r) => !c.s.corps[r].alive),
    text: (c) => {
      const r = others(c).find((x) => !c.s.corps[x].alive)!;
      return tx(c, 'story.liquidation.text', { faction: FACTIONS[r].name });
    },
    choices: [
      {
        can: canPay(400),
        apply: (c) => {
          c.me.credits -= 400;
          c.me.data += 50;
          return line(c, 'story.liquidation.c0.result');
        },
      },
      {
        apply: (c) => {
          c.me.credits += 450;
          heat(c, 7);
          return line(c, 'story.liquidation.c1.result');
        },
      },
      {
        can: canPay(100),
        apply: (c) => {
          c.me.credits -= 100;
          strainAll(c, -6);
          return line(c, 'story.liquidation.c2.result');
        },
      },
    ],
  },
  {
    id: 'coalition',
    once: true,
    cond: (c) => controlledCount(c.s, c.corp) >= 7 && others(c).filter((r) => c.s.corps[r].alive).length >= 2,
    text: (c) => tx(c, 'story.coalition.text', { n: controlledCount(c.s, c.corp) }),
    choices: [
      {
        can: (c) => c.me.credits >= 450 && !worldMods(c.s).noTruces && aiRivals(c).length > 0,
        apply: (c) => {
          c.me.credits -= 450;
          const r = pick(c.s, aiRivals(c));
          c.s.corps[r].truce[c.corp] = Math.max(c.s.corps[r].truce[c.corp], 45);
          return line(c, 'story.coalition.c0.result', { faction: ref.faction(r) });
        },
      },
      {
        can: (c) => c.me.data >= 15,
        apply: (c) => {
          data(c, -15);
          heat(c, -9);
          return line(c, 'story.coalition.c1.result');
        },
      },
      {
        apply: (c) => {
          strainAll(c, 5);
          return line(c, 'story.coalition.c2.result');
        },
      },
    ],
  },

  // ------------------------------------------------------------ Sektormerkmale
  {
    id: 'flashcrash',
    sector: (c) => pickSector(c, (x) => x.trait === 'finance' && x.influence[c.corp] >= 15),
    text: (c, sec) => tx(c, 'story.flashcrash.text', { sector: sectorName(sec!) }),
    choices: [
      {
        can: canPay(300),
        apply: (c) => {
          c.me.credits -= 300;
          if (rand(c.s) < 0.6) {
            c.me.credits += 750;
            return line(c, 'story.flashcrash.c0.result');
          }
          return line(c, 'story.flashcrash.c0.result2');
        },
      },
      {
        can: canPay(200),
        apply: (c, sec) => {
          c.me.credits -= 200;
          addInfluence(c.s, sec!, c.corp, 8);
          return line(c, 'story.flashcrash.c1.result', { sector: ref.sector(sec!) });
        },
      },
      {
        apply: (c) => line(c, 'story.flashcrash.c2.result'),
      },
    ],
  },
  {
    id: 'coldstore',
    sector: (c) => pickSector(c, (x) => x.trait === 'archive' && x.hq === null),
    text: (c, sec) => tx(c, 'story.coldstore.text', { sector: sectorName(sec!) }),
    choices: [
      {
        apply: (c) => {
          c.me.data += 40;
          heat(c, 6);
          return line(c, 'story.coldstore.c0.result');
        },
      },
      {
        can: canPay(250),
        apply: (c, sec) => {
          c.me.credits -= 250;
          addInfluence(c.s, sec!, c.corp, 10);
          return line(c, 'story.coldstore.c1.result', { sector: ref.sector(sec!) });
        },
      },
    ],
  },
  {
    id: 'undercity_water',
    sector: (c) => pickSector(c, (x) => x.trait === 'slum' && x.influence[c.corp] >= 10),
    text: (c, sec) => tx(c, 'story.undercity_water.text', { sector: sectorName(sec!) }),
    choices: [
      {
        can: canPay(200),
        apply: (c, sec) => {
          c.me.credits -= 200;
          sec!.unrest = clamp(sec!.unrest - 20, 0, 100);
          addInfluence(c.s, sec!, c.corp, 6);
          return line(c, 'story.undercity_water.c0.result', { sector: ref.sector(sec!) });
        },
      },
      {
        apply: (c, sec) => {
          c.me.credits += 300;
          sec!.unrest = clamp(sec!.unrest + 20, 0, 100);
          return line(c, 'story.undercity_water.c1.result', { sector: ref.sector(sec!) });
        },
      },
      {
        apply: (c) => {
          c.me.data += 15;
          return line(c, 'story.undercity_water.c2.result');
        },
      },
    ],
  },
  {
    id: 'source_leave',
    weird: true,
    cond: (c) => c.s.day >= 20 && c.s.resonance >= 5,
    sector: (c) => pickSector(c, (x) => x.trait === 'source' && x.stillness < 90),
    text: (c, sec) => tx(c, 'story.source_leave.text', { sector: sectorName(sec!) }),
    choices: [
      {
        apply: (c, sec) => {
          c.me.credits += 300;
          sec!.stillness = clamp(sec!.stillness + 10, 0, 100);
          resonance(c, 2);
          return line(c, 'story.source_leave.c0.result', { sector: ref.sector(sec!) });
        },
      },
      {
        can: canPay(150),
        apply: (c, sec) => {
          c.me.credits -= 150;
          sec!.stillness = clamp(sec!.stillness - 15, 0, 100);
          resonance(c, -2);
          return line(c, 'story.source_leave.c1.result');
        },
      },
    ],
  },

  // ------------------------------------------------------------------ Agenten
  {
    id: 'burnout',
    cond: (c) => c.me.agents.some((a) => a.strain >= 60),
    text: (c) => {
      const a = worn(c)!;
      return tx(c, 'story.burnout.text', { agent: a.name });
    },
    choices: [
      {
        can: canPay(200),
        apply: (c) => {
          const a = worn(c);
          c.me.credits -= 200;
          if (!a) return line(c, 'story.burnout.c0.resultNone');
          a.strain = clamp(a.strain - 15, 0, 99);
          return line(c, 'story.burnout.c0.result', { agent: a.name });
        },
      },
      {
        apply: (c) => {
          const a = worn(c);
          c.me.data += 20;
          if (!a) return line(c, 'story.burnout.c1.resultNone');
          a.strain = clamp(a.strain + 8, 0, 99);
          return line(c, 'story.burnout.c1.result', { agent: a.name });
        },
      },
      {
        apply: (c) => line(c, 'story.burnout.c2.result'),
      },
    ],
  },
  {
    id: 'headhunt',
    cond: (c) => c.s.day >= 30 && c.me.agents.some((a) => a.level >= 3),
    text: (c) => {
      const a = senior(c)!;
      return tx(c, 'story.headhunt.text', { agent: a.name });
    },
    choices: [
      {
        can: canPay(350),
        apply: (c) => {
          const a = senior(c);
          c.me.credits -= 350;
          if (!a) return line(c, 'story.headhunt.c0.resultNone');
          a.strain = clamp(a.strain - 12, 0, 99);
          return line(c, 'story.headhunt.c0.result', { agent: a.name });
        },
      },
      {
        apply: (c) => {
          const a = senior(c);
          c.me.data += 35;
          heat(c, 3);
          if (!a) return line(c, 'story.headhunt.c1.resultNone');
          a.strain = clamp(a.strain + 12, 0, 99);
          return line(c, 'story.headhunt.c1.result', { agent: a.name });
        },
      },
      {
        apply: (c) => {
          strainAll(c, 5);
          return line(c, 'story.headhunt.c2.result');
        },
      },
    ],
  },
  {
    id: 'convalescent',
    cond: (c) => c.me.agents.some((a) => a.status === 'recovering'),
    text: (c) => {
      const a = c.me.agents.find((x) => x.status === 'recovering')!;
      return tx(c, 'story.convalescent.text', { agent: a.name });
    },
    choices: [
      {
        apply: (c) => {
          const a = c.me.agents.find((x) => x.status === 'recovering');
          c.me.data += 25;
          if (a) a.strain = clamp(a.strain + 6, 0, 99);
          return line(c, 'story.convalescent.c0.result');
        },
      },
      {
        can: canPay(150),
        apply: (c) => {
          const a = c.me.agents.find((x) => x.status === 'recovering');
          c.me.credits -= 150;
          if (a) a.strain = clamp(a.strain - 12, 0, 99);
          return line(c, 'story.convalescent.c1.result');
        },
      },
    ],
  },
  {
    id: 'handwriting',
    weird: true,
    cond: (c) => c.s.resonance >= 15 && c.me.agents.length >= 3,
    text: (c) => tx(c, 'story.handwriting.text'),
    choices: [
      {
        apply: (c) => {
          strainAll(c, -8);
          resonance(c, 3);
          return line(c, 'story.handwriting.c0.result');
        },
      },
      {
        can: canPay(150),
        apply: (c) => {
          c.me.credits -= 150;
          c.me.data += 20;
          strainAll(c, 5);
          return line(c, 'story.handwriting.c1.result');
        },
      },
      {
        apply: (c) => line(c, 'story.handwriting.c2.result'),
      },
    ],
  },

  // ----------------------------------------------------------------- Aufsicht
  {
    id: 'journalist',
    cond: (c) => c.me.heat >= 25,
    text: (c) => tx(c, 'story.journalist.text'),
    choices: [
      {
        can: (c) => c.me.data >= 20,
        apply: (c) => {
          data(c, -20);
          heat(c, -10);
          return line(c, 'story.journalist.c0.result');
        },
      },
      {
        can: canPay(400),
        apply: (c) => {
          c.me.credits -= 400;
          heat(c, -14);
          return line(c, 'story.journalist.c1.result');
        },
      },
      {
        apply: (c) => {
          if (rand(c.s) < 0.5) return line(c, 'story.journalist.c2.result');
          heat(c, 9);
          return line(c, 'story.journalist.c2.result2');
        },
      },
    ],
  },
  {
    id: 'reception',
    cond: (c) => c.me.heat < 25 && c.s.day >= 20,
    text: (c) => tx(c, 'story.reception.text'),
    choices: [
      {
        apply: (c) => {
          c.me.data += 30;
          heat(c, 5);
          return line(c, 'story.reception.c0.result');
        },
      },
      {
        can: canPay(250),
        apply: (c) => {
          c.me.credits -= 250;
          heat(c, -7);
          return line(c, 'story.reception.c1.result');
        },
      },
      {
        apply: (c) => line(c, 'story.reception.c2.result'),
      },
    ],
  },
  {
    id: 'raid',
    cond: (c) => c.me.heat >= 60,
    text: (c) => tx(c, 'story.raid.text'),
    choices: [
      {
        apply: (c) => {
          data(c, -30);
          heat(c, -12);
          return line(c, 'story.raid.c0.result');
        },
      },
      {
        can: canPay(500),
        apply: (c) => {
          c.me.credits -= 500;
          heat(c, -18);
          return line(c, 'story.raid.c1.result');
        },
      },
      {
        apply: (c) => {
          heat(c, -10);
          strainAll(c, 8);
          return line(c, 'story.raid.c2.result');
        },
      },
    ],
  },

  // --------------------------------------------------------------- Wirtschaft
  {
    id: 'surplus',
    cond: (c) => c.me.credits >= 3000,
    text: (c) => tx(c, 'story.surplus.text'),
    choices: [
      {
        can: canPay(600),
        apply: (c) => {
          c.me.credits -= 600;
          heat(c, -12);
          return line(c, 'story.surplus.c0.result');
        },
      },
      {
        can: canPay(500),
        apply: (c) => {
          c.me.credits -= 500;
          c.me.data += 45;
          return line(c, 'story.surplus.c1.result');
        },
      },
      {
        apply: (c) => {
          heat(c, 4);
          return line(c, 'story.surplus.c2.result');
        },
      },
    ],
  },
  {
    id: 'creditline',
    cond: (c) => c.me.credits < 300,
    text: (c) => tx(c, 'story.creditline.text'),
    choices: [
      {
        apply: (c) => {
          c.me.credits += 600;
          heat(c, 8);
          return line(c, 'story.creditline.c0.result');
        },
      },
      {
        can: (c) => c.me.data >= 30,
        apply: (c) => {
          data(c, -30);
          c.me.credits += 500;
          return line(c, 'story.creditline.c1.result');
        },
      },
      {
        apply: (c) => {
          c.me.credits += 250;
          strainAll(c, 8);
          return line(c, 'story.creditline.c2.result');
        },
      },
    ],
  },

  // -------------------------------------------------------------- Direktiven
  {
    id: 'ghostnet_nodes',
    weird: true,
    cond: (c) => has(c.me, 'ghostnet') && c.s.resonance >= 10,
    text: (c) => tx(c, 'story.ghostnet_nodes.text'),
    choices: [
      {
        apply: (c) => {
          heat(c, -8);
          resonance(c, 3);
          return line(c, 'story.ghostnet_nodes.c0.result');
        },
      },
      {
        can: canPay(200),
        apply: (c) => {
          c.me.credits -= 200;
          resonance(c, -2);
          return line(c, 'story.ghostnet_nodes.c1.result');
        },
      },
    ],
  },
  {
    id: 'academy_class',
    cond: (c) => has(c.me, 'academy') && c.me.agents.length >= 2,
    text: (c) => tx(c, 'story.academy_class.text'),
    choices: [
      {
        apply: (c) => {
          c.me.data += 25;
          strainAll(c, 6);
          return line(c, 'story.academy_class.c0.result');
        },
      },
      {
        can: canPay(250),
        apply: (c) => {
          c.me.credits -= 250;
          strainAll(c, -10);
          return line(c, 'story.academy_class.c1.result');
        },
      },
    ],
  },
  {
    id: 'clinic_beds',
    cond: (c) => has(c.me, 'blackclinic'),
    text: (c) => tx(c, 'story.clinic_beds.text'),
    choices: [
      {
        apply: (c) => {
          c.me.credits += 400;
          heat(c, 6);
          return line(c, 'story.clinic_beds.c0.result');
        },
      },
      {
        apply: (c) => {
          c.me.data += 35;
          heat(c, 9);
          return line(c, 'story.clinic_beds.c1.result');
        },
      },
      {
        can: canPay(200),
        apply: (c) => {
          c.me.credits -= 200;
          strainAll(c, -12);
          return line(c, 'story.clinic_beds.c2.result');
        },
      },
    ],
  },
  {
    id: 'listen_reply',
    weird: true,
    once: true,
    cond: (c) => has(c.me, 'deeplisten') && c.s.resonance >= 12,
    text: (c) => tx(c, 'story.listen_reply.text', { sector: sectorName(sectorById(c.s, mapOf(c.s.map).borehole)) }),
    choices: [
      {
        apply: (c) => {
          c.me.credits += 500;
          resonance(c, 4);
          return line(c, 'story.listen_reply.c0.result');
        },
      },
      {
        apply: (c) => {
          c.me.data += 35;
          resonance(c, 2);
          return line(c, 'story.listen_reply.c1.result');
        },
      },
      {
        can: canPay(200),
        apply: (c) => {
          c.me.credits -= 200;
          resonance(c, -3);
          return line(c, 'story.listen_reply.c2.result');
        },
      },
    ],
  },
  {
    id: 'choir_pitch',
    weird: true,
    cond: (c) => has(c.me, 'choir') && c.me.agents.length >= 2,
    text: (c) => {
      const a = worn(c)!;
      return tx(c, 'story.choir_pitch.text', { agent: a.name });
    },
    choices: [
      {
        apply: (c) => {
          strainAll(c, -10);
          resonance(c, 4);
          return line(c, 'story.choir_pitch.c0.result');
        },
      },
      {
        can: canPay(300),
        apply: (c) => {
          c.me.credits -= 300;
          resonance(c, -3);
          strainAll(c, 6);
          return line(c, 'story.choir_pitch.c1.result');
        },
      },
    ],
  },
  {
    id: 'silent_shift',
    weird: true,
    cond: (c) => has(c.me, 'silence'),
    sector: (c) => pickSector(c, (x) => x.stillness >= 50),
    text: (c, sec) => tx(c, 'story.silent_shift.text', { sector: sectorName(sec!) }),
    choices: [
      {
        apply: (c, sec) => {
          c.me.credits += 700;
          sec!.stillness = clamp(sec!.stillness + 10, 0, 100);
          resonance(c, 5);
          return line(c, 'story.silent_shift.c0.result', { sector: ref.sector(sec!) });
        },
      },
      {
        can: canPay(300),
        apply: (c, sec) => {
          c.me.credits -= 300;
          sec!.stillness = clamp(sec!.stillness - 20, 0, 100);
          resonance(c, -4);
          return line(c, 'story.silent_shift.c1.result', { sector: ref.sector(sec!) });
        },
      },
    ],
  },
  {
    id: 'damper_drift',
    weird: true,
    cond: (c) => has(c.me, 'dampers') && c.s.resonance >= 20,
    text: (c) => tx(c, 'story.damper_drift.text'),
    choices: [
      {
        can: canPay(350),
        apply: (c) => {
          c.me.credits -= 350;
          resonance(c, -5);
          return line(c, 'story.damper_drift.c0.result');
        },
      },
      {
        apply: (c) => {
          c.me.data += 30;
          resonance(c, 2);
          return line(c, 'story.damper_drift.c1.result');
        },
      },
      {
        apply: (c) => {
          resonance(c, 3);
          return line(c, 'story.damper_drift.c2.result');
        },
      },
    ],
  },

  // ---------------------------------------------------------- Mittleres und spätes Spiel
  {
    id: 'council_seat',
    once: true,
    cond: (c) => controlledCount(c.s, c.corp) >= 5,
    text: (c) => tx(c, 'story.council_seat.text', { n: controlledCount(c.s, c.corp) }),
    choices: [
      {
        apply: (c) => {
          c.me.credits += 450;
          heat(c, 8);
          return line(c, 'story.council_seat.c0.result');
        },
      },
      {
        can: canPay(300),
        apply: (c) => {
          c.me.credits -= 300;
          heat(c, -8);
          return line(c, 'story.council_seat.c1.result');
        },
      },
      {
        apply: (c) => line(c, 'story.council_seat.c2.result'),
      },
    ],
  },
  {
    id: 'assembly',
    once: true,
    cond: (c) => c.s.day >= 120,
    text: (c) => tx(c, 'story.assembly.text'),
    choices: [
      {
        can: canPay(500),
        apply: (c) => {
          c.me.credits -= 500;
          heat(c, -10);
          return line(c, 'story.assembly.c0.result');
        },
      },
      {
        apply: (c) => {
          c.me.credits += 350;
          heat(c, 6);
          return line(c, 'story.assembly.c1.result');
        },
      },
      {
        apply: (c) => {
          c.me.data += 20;
          strainAll(c, 5);
          return line(c, 'story.assembly.c2.result');
        },
      },
    ],
  },
  {
    id: 'late_census',
    cond: (c) => c.s.day >= 80 && controlledCount(c.s, c.corp) >= 4,
    sector: (c) => pickSector(c, (x) => controller(x) === c.corp && x.unrest >= 20),
    text: (c, sec) => tx(c, 'story.late_census.text', { sector: sectorName(sec!) }),
    choices: [
      {
        can: canPay(250),
        apply: (c, sec) => {
          c.me.credits -= 250;
          sec!.unrest = clamp(sec!.unrest - 25, 0, 100);
          addInfluence(c.s, sec!, c.corp, 6);
          return line(c, 'story.late_census.c0.result', { sector: ref.sector(sec!) });
        },
      },
      {
        apply: (c, sec) => {
          c.me.credits += 300;
          heat(c, 8);
          sec!.unrest = clamp(sec!.unrest + 30, 0, 100);
          return line(c, 'story.late_census.c1.result', { sector: ref.sector(sec!) });
        },
      },
      {
        apply: (c) => {
          c.me.data += 15;
          return line(c, 'story.late_census.c2.result');
        },
      },
    ],
  },

  // ----------------------------------------------------------------- Unterton
  {
    id: 'rounding',
    weird: true,
    cond: (c) => c.s.resonance >= 3 && c.s.resonance < 35,
    text: (c) => tx(c, 'story.rounding.text'),
    choices: [
      {
        can: canPay(100),
        apply: (c) => {
          c.me.credits -= 100;
          c.me.data += 20;
          return line(c, 'story.rounding.c0.result');
        },
      },
      {
        apply: (c) => {
          resonance(c, 2);
          return line(c, 'story.rounding.c1.result');
        },
      },
    ],
  },
  {
    id: 'clocks',
    weird: true,
    once: true,
    cond: (c) => c.s.resonance >= 18 && c.s.resonance < 55,
    text: (c) => tx(c, 'story.clocks.text'),
    choices: [
      {
        apply: (c) => {
          c.me.credits += 350;
          resonance(c, 3);
          return line(c, 'story.clocks.c0.result');
        },
      },
      {
        can: canPay(150),
        apply: (c) => {
          c.me.credits -= 150;
          resonance(c, -2);
          return line(c, 'story.clocks.c1.result');
        },
      },
    ],
  },
  {
    id: 'payroll',
    weird: true,
    once: true,
    cond: (c) => c.s.resonance >= 30,
    text: (c) => tx(c, 'story.payroll.text'),
    choices: [
      {
        apply: (c) => {
          c.me.credits += 300;
          resonance(c, 3);
          return line(c, 'story.payroll.c0.result');
        },
      },
      {
        apply: (c) => {
          c.me.data += 30;
          resonance(c, 2);
          strainAll(c, 5);
          return line(c, 'story.payroll.c1.result');
        },
      },
      {
        can: canPay(250),
        apply: (c) => {
          c.me.credits -= 250;
          resonance(c, -4);
          return line(c, 'story.payroll.c2.result');
        },
      },
    ],
  },
  {
    id: 'minutes',
    weird: true,
    once: true,
    cond: (c) => c.s.resonance >= 42,
    text: (c) => tx(c, 'story.minutes.text'),
    choices: [
      {
        apply: (c) => {
          c.me.credits += 600;
          resonance(c, 5);
          return line(c, 'story.minutes.c0.result');
        },
      },
      {
        can: canPay(250),
        apply: (c) => {
          c.me.credits -= 250;
          resonance(c, -4);
          strainAll(c, 5);
          return line(c, 'story.minutes.c1.result');
        },
      },
    ],
  },
  {
    id: 'unordered',
    weird: true,
    cond: (c) => c.s.resonance >= 58,
    sector: (c) => pickSector(c, (x) => x.hq === null && x.influence[c.corp] >= 10 && x.influence[c.corp] < 50),
    text: (c, sec) => tx(c, 'story.unordered.text', { sector: sectorName(sec!) }),
    choices: [
      {
        apply: (c, sec) => {
          addInfluence(c.s, sec!, c.corp, 12);
          sec!.stillness = clamp(sec!.stillness + 15, 0, 100);
          resonance(c, 5);
          return line(c, 'story.unordered.c0.result', { sector: ref.sector(sec!) });
        },
      },
      {
        can: canPay(400),
        apply: (c) => {
          c.me.credits -= 400;
          resonance(c, -5);
          heat(c, 4);
          return line(c, 'story.unordered.c1.result');
        },
      },
    ],
  },
  {
    id: 'memo',
    weird: true,
    once: true,
    cond: (c) => c.s.resonance >= 68,
    text: (c) => tx(c, 'story.memo.text'),
    choices: [
      {
        apply: (c) => {
          c.me.credits += 800;
          resonance(c, 6);
          return line(c, 'story.memo.c0.result');
        },
      },
      {
        can: canPay(500),
        apply: (c) => {
          c.me.credits -= 500;
          resonance(c, -6);
          strainAll(c, 8);
          return line(c, 'story.memo.c1.result');
        },
      },
    ],
  },
  {
    id: 'commuters',
    weird: true,
    sector: (c) =>
      pickSector(c, (x) => x.stillness >= 40 && x.links.some((id) => sectorById(c.s, id).stillness < x.stillness - 15)),
    text: (c, sec) => tx(c, 'story.commuters.text', { sector: sectorName(sec!), neighbour: sectorName(louder(c.s, sec!)) }),
    choices: [
      {
        apply: (c, sec) => {
          const n = louder(c.s, sec!);
          addInfluence(c.s, n, c.corp, 8);
          n.stillness = clamp(n.stillness + 12, 0, 100);
          resonance(c, 3);
          return line(c, 'story.commuters.c0.result', { sector: ref.sector(n) });
        },
      },
      {
        can: canPay(300),
        apply: (c, sec) => {
          c.me.credits -= 300;
          sec!.stillness = clamp(sec!.stillness - 15, 0, 100);
          sec!.unrest = clamp(sec!.unrest + 10, 0, 100);
          return line(c, 'story.commuters.c1.result', { sector: ref.sector(sec!) });
        },
      },
    ],
  },
  {
    id: 'registry',
    weird: true,
    sector: (c) => pickSector(c, (x) => x.stillness >= 60),
    text: (c, sec) => tx(c, 'story.registry.text', { sector: sectorName(sec!) }),
    choices: [
      {
        apply: (c) => {
          c.me.credits += 600;
          resonance(c, 4);
          return line(c, 'story.registry.c0.result');
        },
      },
      {
        can: canPay(350),
        apply: (c, sec) => {
          c.me.credits -= 350;
          sec!.stillness = clamp(sec!.stillness - 25, 0, 100);
          resonance(c, -4);
          return line(c, 'story.registry.c1.result', { sector: ref.sector(sec!) });
        },
      },
      {
        apply: (c) => {
          c.me.data += 25;
          resonance(c, 2);
          return line(c, 'story.registry.c2.result');
        },
      },
    ],
  },
  {
    id: 'res25',
    weird: true,
    threshold: 25,
    text: (c) => tx(c, 'story.res25.text'),
    choices: [
      {
        apply: (c) => line(c, 'story.res25.c0.result'),
      },
      {
        can: canPay(400),
        apply: (c) => {
          c.me.credits -= 400;
          resonance(c, -6);
          return line(c, 'story.res25.c1.result');
        },
      },
    ],
  },
  {
    id: 'res40',
    weird: true,
    threshold: 40,
    text: (c) => tx(c, 'story.res40.text'),
    choices: [
      {
        apply: (c) => {
          c.me.credits += 450;
          resonance(c, 4);
          return line(c, 'story.res40.c0.result');
        },
      },
      {
        can: canPay(500),
        apply: (c) => {
          c.me.credits -= 500;
          resonance(c, -8);
          return line(c, 'story.res40.c1.result');
        },
      },
    ],
  },
  {
    id: 'res50',
    weird: true,
    threshold: 50,
    text: (c) => tx(c, 'story.res50.text', { sector: sectorName(sectorById(c.s, mapOf(c.s.map).borehole)) }),
    choices: [
      {
        apply: (c) => {
          c.me.credits += 800;
          resonance(c, 5);
          return line(c, 'story.res50.c0.result');
        },
      },
      {
        can: canPay(600),
        apply: (c) => {
          c.me.credits -= 600;
          resonance(c, -10);
          return line(c, 'story.res50.c1.result');
        },
      },
    ],
  },
  {
    id: 'res75',
    weird: true,
    threshold: 75,
    text: (c) => tx(c, 'story.res75.text'),
    choices: [
      {
        apply: (c) => {
          resonance(c, 8);
          return line(c, 'story.res75.c0.result');
        },
      },
      {
        can: canPay(900),
        apply: (c) => {
          c.me.credits -= 900;
          resonance(c, -15);
          strainAll(c, 10);
          return line(c, 'story.res75.c1.result');
        },
      },
    ],
  },
  {
    id: 'res90',
    weird: true,
    threshold: 90,
    text: (c) => tx(c, 'story.res90.text'),
    choices: [
      {
        apply: (c) => {
          c.me.credits += 900;
          resonance(c, 6);
          return line(c, 'story.res90.c0.result');
        },
      },
      {
        can: canPay(900),
        apply: (c) => {
          c.me.credits -= 900;
          resonance(c, -15);
          strainAll(c, 12);
          heat(c, 5);
          return line(c, 'story.res90.c1.result');
        },
      },
    ],
  },
];

/** Schlüssel: story.<id>.title, story.<id>.c<N>.label, story.<id>.c<N>.hint. */
export const STORY: StoryEvent[] = DEFS.map((e) => ({
  ...e,
  title: () => t(`story.${e.id}.title`),
  choices: e.choices.map((c, i) => ({
    ...c,
    label: () => t(`story.${e.id}.c${i}.label`),
    hint: () => t(`story.${e.id}.c${i}.hint`),
  })),
}));

/** Alle Ereignisse nach Kennung, einschließlich derer der Kampagne (die nie im Zufallstopf STORY liegen). */
export const STORY_BY_ID: Record<string, StoryEvent> = Object.fromEntries([...STORY, ...CAMPAIGN_STORY].map((e) => [e.id, e]));
