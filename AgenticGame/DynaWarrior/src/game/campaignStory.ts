/**
 * Die Ereignisse der Kampagne. Sie benutzen das Ereignissystem aus story.ts (offenes Ereignis je Konzern,
 * Antwort als Kommando, im Mehrspieler mit Frist), kommen aber nie aus dem Zufallstopf: Ein Kapitel legt
 * sie über seine Einschnitte vor (raise in scenarioKit.ts).
 *
 * Texte: campaign.ev.<id>.title/.text, campaign.ev.<id>.c<N>.label/.hint/.result.
 * „Offene Posten“ (flags.debt) zählen, wie oft der Vorstand dem Unterton nachgegeben hat; daran hängt das Ende.
 */
import { sectorName, t } from '../i18n';
import type { Params } from '../i18n';
import { addInfluence, clamp, feedResonance, hqOf, selfNames, selfRefs, sectorById } from './core';
import { FACTION_IDS } from './data';
import { mapOf } from './maps';
import { addFlag, flag, grant, setFlag } from './scenarioKit';
import type { StoryChoice, StoryCtx, StoryEvent, StoryLine } from './story';
import type { Agent, FactionId, GameState } from './types';

/** Mit höchstens so vielen offenen Posten lässt sich im Finale die Unterschrift verweigern. */
export const DEBT_LIMIT = 3;

/** Offene Posten der Partie: mitgebrachte und in diesem Kapitel hinzugekommene. */
export const debtOf = (s: GameState): number => (s.scenario ? s.scenario.debt + (s.scenario.flags.debt ?? 0) : 0);

/** Der Gegenspieler des Kapitels steht als Merker im Szenario (Platz in FACTION_IDS), damit dieses Modul campaign.ts nicht kennen muss. */
const foeOf = (s: GameState): FactionId => FACTION_IDS[flag(s, 'foe')] ?? 'meridian';

const bore = (c: StoryCtx) => sectorById(c.s, mapOf(c.s.map).borehole);
const tx = (c: StoryCtx, key: string, params?: Params): string =>
  t(key, { ...selfNames(c.s, c.corp), bore: sectorName(bore(c)), foe: t(`game.faction.${foeOf(c.s)}.name`), ...params });
const line = (c: StoryCtx, key: string, params?: Record<string, string | number>): StoryLine => ({
  key,
  params: { ...selfRefs(c.s, c.corp), bore: `@s:${bore(c).id}`, foe: `@f:${foeOf(c.s)}`, ...params },
});

const canPay = (n: number) => (c: StoryCtx) => c.me.credits >= n;
const heat = (c: StoryCtx, d: number): void => {
  c.me.heat = clamp(c.me.heat + d, 0, 100);
};
const strainAll = (c: StoryCtx, d: number): void => {
  for (const a of c.me.agents) a.strain = clamp(a.strain + d, 0, 99);
};
const senior = (c: StoryCtx): Agent | null => (c.me.agents.length ? c.me.agents.reduce((a, b) => (b.level > a.level ? b : a)) : null);
/** Ein offener Posten: Jeder Mensch am Tisch trägt seinen Anteil, damit ein Bündnis nicht mehrfach zählt. */
const owe = (c: StoryCtx, n: number): void => addFlag(c.s, 'debt', n / Math.max(1, c.s.humans.length));
/** KI-Konzerne halten gegen diesen Konzern still. */
const truce = (c: StoryCtx, days: number, who: (f: FactionId) => boolean = () => true): void => {
  for (const f of FACTION_IDS) {
    const r = c.s.corps[f];
    if (f === c.corp || !r.alive || r.control !== 'ai' || !who(f)) continue;
    r.truce[c.corp] = Math.max(r.truce[c.corp], days);
    if (r.plan?.victim === c.corp) r.plan = null;
  }
};

type ChoiceDef = Omit<StoryChoice, 'label' | 'hint'>;
interface EventDef {
  id: string;
  weird?: boolean;
  choices: ChoiceDef[];
}

const DEFS: EventDef[] = [
  // Kapitel 1: Die Prüferin kündigt sich an.
  {
    id: 'cx_letter',
    choices: [
      {
        apply: (c) => {
          c.me.data += 15;
          heat(c, -5);
          return line(c, 'campaign.ev.cx_letter.c0.result');
        },
      },
      {
        can: canPay(250),
        apply: (c) => {
          c.me.credits -= 250;
          heat(c, -12);
          return line(c, 'campaign.ev.cx_letter.c1.result');
        },
      },
      {
        apply: (c) => {
          heat(c, 4);
          return line(c, 'campaign.ev.cx_letter.c2.result');
        },
      },
    ],
  },
  // Kapitel 1: Der Bohrkern.
  {
    id: 'cx_core',
    weird: true,
    choices: [
      {
        apply: (c) => line(c, 'campaign.ev.cx_core.c0.result'),
      },
      {
        can: canPay(200),
        apply: (c) => {
          c.me.credits -= 200;
          c.me.data += 40;
          return line(c, 'campaign.ev.cx_core.c1.result');
        },
      },
      {
        apply: (c) => {
          c.me.credits += 400;
          owe(c, 1);
          feedResonance(c.s, c.corp, 4);
          return line(c, 'campaign.ev.cx_core.c2.result');
        },
      },
    ],
  },
  // Kapitel 2: Die erste eigene Messung.
  {
    id: 'cx_sample',
    weird: true,
    choices: [
      {
        apply: (c) => {
          c.me.data += 30;
          return line(c, 'campaign.ev.cx_sample.c0.result');
        },
      },
      {
        can: canPay(300),
        apply: (c) => {
          c.me.credits -= 300;
          const sec = bore(c);
          sec.shield = Math.max(sec.shield, 30);
          sec.shieldBy = c.corp;
          return line(c, 'campaign.ev.cx_sample.c1.result');
        },
      },
      {
        apply: (c) => {
          grant(c.s, c.corp, 'deeplisten');
          c.me.data += 60;
          owe(c, 1);
          feedResonance(c.s, c.corp, 5);
          return line(c, 'campaign.ev.cx_sample.c2.result');
        },
      },
    ],
  },
  // Kapitel 2: Die Prüferin will in den Schacht.
  {
    id: 'cx_visit',
    choices: [
      {
        apply: (c) => {
          const a = senior(c);
          if (a) a.strain = clamp(a.strain + 15, 0, 99);
          c.me.data += 40;
          return line(c, 'campaign.ev.cx_visit.c0.result', { agent: a?.name ?? '—' });
        },
      },
      {
        apply: (c) => {
          heat(c, 5);
          return line(c, 'campaign.ev.cx_visit.c1.result');
        },
      },
    ],
  },
  // Kapitel 3: Sonderumlage der Aufsichtskammer.
  {
    id: 'cx_levy',
    choices: [
      {
        apply: (c) => {
          heat(c, 9);
          return line(c, 'campaign.ev.cx_levy.c0.result');
        },
      },
      {
        can: canPay(600),
        apply: (c) => {
          c.me.credits -= 600;
          heat(c, -16);
          return line(c, 'campaign.ev.cx_levy.c1.result');
        },
      },
      {
        apply: (c) => {
          strainAll(c, 10);
          heat(c, -8);
          return line(c, 'campaign.ev.cx_levy.c2.result');
        },
      },
    ],
  },
  // Kapitel 3: Bücher, die von selbst aufgehen.
  {
    id: 'cx_ledger',
    weird: true,
    choices: [
      {
        apply: (c) => {
          heat(c, 6);
          return line(c, 'campaign.ev.cx_ledger.c0.result');
        },
      },
      {
        can: canPay(300),
        apply: (c) => {
          c.me.credits -= 300;
          heat(c, -8);
          return line(c, 'campaign.ev.cx_ledger.c1.result');
        },
      },
      {
        apply: (c) => {
          c.me.credits += 900;
          owe(c, 1);
          feedResonance(c.s, c.corp, 5);
          return line(c, 'campaign.ev.cx_ledger.c2.result');
        },
      },
    ],
  },
  // Kapitel 4: Das Angebot an die Anteilseigner des Gegenspielers.
  {
    id: 'cx_tender',
    weird: true,
    choices: [
      {
        apply: (c) => line(c, 'campaign.ev.cx_tender.c0.result'),
      },
      {
        can: canPay(700),
        apply: (c) => {
          c.me.credits -= 700;
          const f = foeOf(c.s);
          const hq = hqOf(c.s, f);
          addInfluence(c.s, hq, f, -12);
          addInfluence(c.s, hq, c.corp, 6);
          return line(c, 'campaign.ev.cx_tender.c1.result');
        },
      },
      {
        apply: (c) => {
          const f = foeOf(c.s);
          const hq = hqOf(c.s, f);
          addInfluence(c.s, hq, f, -18);
          addInfluence(c.s, hq, c.corp, 6);
          owe(c, 1);
          feedResonance(c.s, c.corp, 6);
          return line(c, 'campaign.ev.cx_tender.c2.result');
        },
      },
    ],
  },
  // Kapitel 5: Das Messbesteck der Prüferin wird zur Waffe.
  {
    id: 'cx_kit',
    choices: [
      {
        apply: (c) => {
          for (const a of c.me.agents) a.stats.net = clamp(a.stats.net + 1, 1, 10);
          return line(c, 'campaign.ev.cx_kit.c0.result');
        },
      },
      {
        apply: (c) => {
          c.me.credits += 600;
          return line(c, 'campaign.ev.cx_kit.c1.result');
        },
      },
    ],
  },
  // Kapitel 5: Der Pakt. Die dauerhafte Entscheidung der Kampagne.
  {
    id: 'cx_pact',
    weird: true,
    choices: [
      {
        apply: (c) => {
          setFlag(c.s, 'refused', 1);
          return line(c, 'campaign.ev.cx_pact.c0.result');
        },
      },
      {
        can: canPay(500),
        apply: (c) => {
          c.me.credits -= 500;
          truce(c, 25);
          return line(c, 'campaign.ev.cx_pact.c1.result');
        },
      },
      {
        apply: (c) => {
          setFlag(c.s, 'pact', 1);
          c.me.credits += 1500;
          truce(c, 80);
          owe(c, 2);
          feedResonance(c.s, c.corp, 8);
          return line(c, 'campaign.ev.cx_pact.c2.result');
        },
      },
    ],
  },
  // Kapitel 6: Die Stichprobe ist lesbar.
  {
    id: 'cx_reading',
    weird: true,
    choices: [
      {
        apply: (c) => {
          c.me.data += 30;
          return line(c, 'campaign.ev.cx_reading.c0.result');
        },
      },
      {
        apply: (c) => {
          c.me.data += 120;
          strainAll(c, 8);
          owe(c, 1);
          feedResonance(c.s, c.corp, 4);
          return line(c, 'campaign.ev.cx_reading.c1.result');
        },
      },
    ],
  },
  // Kapitel 7: Die übrigen Vorstände bieten Stillhalten an.
  {
    id: 'cx_proxy',
    choices: [
      {
        apply: (c) => line(c, 'campaign.ev.cx_proxy.c0.result'),
      },
      {
        can: canPay(500),
        apply: (c) => {
          c.me.credits -= 500;
          const f = foeOf(c.s);
          truce(c, 90, (r) => r !== f);
          return line(c, 'campaign.ev.cx_proxy.c1.result');
        },
      },
    ],
  },
  // Kapitel 8: Die letzte offene Position. Es zählt die weitestgehende Unterschrift am Tisch.
  {
    id: 'cx_final',
    weird: true,
    choices: [
      {
        apply: (c) => {
          setFlag(c.s, 'final', Math.max(flag(c.s, 'final'), 1));
          return line(c, 'campaign.ev.cx_final.c0.result');
        },
      },
      {
        can: (c) => debtOf(c.s) <= DEBT_LIMIT + 1e-9,
        apply: (c) => {
          setFlag(c.s, 'final', Math.max(flag(c.s, 'final'), 0));
          return line(c, 'campaign.ev.cx_final.c1.result');
        },
      },
      {
        apply: (c) => {
          setFlag(c.s, 'final', 2);
          return line(c, 'campaign.ev.cx_final.c2.result');
        },
      },
    ],
  },
];

/** Die Ereignisse der Kampagne in der Form des Ereignissystems. Jede Antwort zählt den Merker ev.<id> hoch. */
export const CAMPAIGN_STORY: StoryEvent[] = DEFS.map((e) => ({
  id: e.id,
  weird: e.weird,
  once: true,
  // Nie aus dem Zufallstopf: Nur das Kapitel legt diese Ereignisse vor.
  cond: () => false,
  title: () => t(`campaign.ev.${e.id}.title`),
  text: (c) => tx(c, `campaign.ev.${e.id}.text`, { debt: Math.round(debtOf(c.s)), limit: DEBT_LIMIT }),
  choices: e.choices.map((ch, i) => ({
    can: ch.can,
    apply: (c, sec) => {
      const out = ch.apply(c, sec);
      addFlag(c.s, `ev.${e.id}`, 1);
      return out;
    },
    label: () => t(`campaign.ev.${e.id}.c${i}.label`),
    hint: () => t(`campaign.ev.${e.id}.c${i}.hint`, { limit: DEBT_LIMIT }),
  })),
}));

export const CAMPAIGN_STORY_IDS: string[] = DEFS.map((e) => e.id);
