/**
 * Koop in der Oberfläche: Verbündeten-Leiste, Signale, Überweisen-Dialog, Lagebesprechung und
 * Schlussbilanz des Bündnisses. Reine Darstellung aus dem Spielstand; Klicks gehen als Aktionen
 * ('coop-…') an main.ts. Texte stehen im Namensraum "coop" (locales/<lang>/coop.json).
 */
import {
  activePings, alliesOf, allianceOf, cartelOf, COOP_JOINT_BONUS, COOP_PING_DAYS, COOP_REVIVE_SHARE, COOP_RULES, coopNextDrop, foeShare,
  holderOf, inAlliance, jointPartners, reviveCost, sideSectors,
} from '../game/coop';
import { reviveBlocked } from '../game/coopRules';
import { controlledCount, hqOf } from '../game/core';
import { FACTIONS, OPS } from '../game/data';
import { ABSORB_SHARE, winTargetOf } from '../game/sim';
import type { FactionId, GameState, Sector } from '../game/types';
import { fmtNum, sentenceGap, t, tn } from '../i18n';

const fmt = fmtNum;
const attr = (text: string): string => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
/** Regeltexte enthalten Hervorhebungen; in einem title-Attribut steht nur der Text. */
export const plain = (html: string): string => html.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();

/** Entwurf im Überweisen-Dialog. Gehört der Oberfläche, nicht dem Spielstand. */
export interface TransferDraft {
  to: FactionId;
  credits: number;
  data: number;
}

/** Zeigt den Namen des Spielers, der einen Konzern führt (bereits maskiert), sonst den Konzernnamen. */
export type NameOf = (f: FactionId) => string;

/** Platzhalter für alle Regeltexte des Koop-Modus. */
export function coopParams(s: GameState, me: FactionId): Record<string, string | number> {
  const k = cartelOf(s)[0];
  const drop = coopNextDrop(s);
  return {
    goal: winTargetOf(s, me),
    cartelGoal: k ? winTargetOf(s, k) : 0,
    ours: sideSectors(s, me),
    theirs: k ? sideSectors(s, k) : 0,
    total: s.sectors.length,
    day: COOP_RULES.endgameDay,
    step: COOP_RULES.endgameStep,
    n: drop.days,
    limit: ABSORB_SHARE,
    bonus: Math.round(COOP_JOINT_BONUS * 100),
    revive: fmt(reviveCost(s, me)),
    share: COOP_REVIVE_SHARE,
    pingDays: COOP_PING_DAYS,
  };
}

// ------------------------------------------------------------------ Spielerleiste

const agentsOut = (s: GameState, f: FactionId): { out: number; all: number } => {
  const agents = s.corps[f].agents;
  return { out: agents.filter((a) => a.status === 'op').length, all: agents.length };
};

/** Zweite Zeile je Spieler in der Spielerleiste: Kasse, Hitze, Agenten im Einsatz, Überweisen, Rettung. */
function allyRow(s: GameState, me: FactionId, f: FactionId): string {
  const c = s.corps[f];
  if (!c.alive) {
    const cost = reviveCost(s, f);
    const why = reviveBlocked(s, me, f);
    const label = f === me ? t('coop.strip.reviveSelf', { cost: fmt(cost) }) : t('coop.strip.revive', { cost: fmt(cost) });
    const tip = `${t('coop.strip.reviveTip', { cost: fmt(cost), share: COOP_REVIVE_SHARE })}${why ? `\n${t(why)}` : ''}`;
    const give = f !== me && s.corps[me].alive ? `<button class="mini" data-act="coop-give" data-arg="${f}" title="${attr(t('coop.strip.giveTip'))}">${t('coop.strip.give')}</button>` : '';
    return `<div class="prow ally fallen"><span class="st bad">${t('coop.strip.fallen')}</span><span class="spacer"></span>${give}<button class="mini gold" data-act="coop-revive" data-arg="${f}" title="${attr(tip)}"${why ? ' disabled' : ''}>${label}</button></div>`;
  }
  if (f === me) return '';
  const a = agentsOut(s, f);
  const hot = c.heat >= 70;
  const give = s.corps[me].alive
    ? `<button class="mini" data-act="coop-give" data-arg="${f}" title="${attr(t('coop.strip.giveTip'))}">${t('coop.strip.give')}</button>`
    : '';
  return `<div class="prow ally">
      <span class="cr${c.credits < 0 ? ' bad' : ''}" title="${attr(t('coop.strip.creditsTip', { data: fmt(c.data) }))}">${fmt(c.credits)} Cr</span>
      <span class="ht${hot ? ' bad' : ''}" title="${attr(t('coop.strip.heatTip'))}">${t('coop.strip.heat', { n: Math.round(c.heat) })}</span>
      <span class="ag" title="${attr(t('coop.strip.agentsTip'))}">${t('coop.strip.agents', { out: a.out, all: a.all })}</span>
      <span class="spacer"></span>${give}</div>`;
}

/** Was die Spielerleiste im Koop zusätzlich zeigt: eine Zeile je Verbündetem und den Stand beider Seiten. */
export function coopStrip(s: GameState, me: FactionId): { extra: Partial<Record<FactionId, string>>; lines: { text: string; tip: string; tone: '' | 'gold' | 'weird' }[] } {
  const extra: Partial<Record<FactionId, string>> = {};
  const lines: { text: string; tip: string; tone: '' | 'gold' | 'weird' }[] = [];
  if (!s.coop) return { extra, lines };
  for (const f of allianceOf(s)) extra[f] = allyRow(s, me, f);
  if (s.result) return { extra, lines };
  const p = coopParams(s, me);
  const soon = s.day >= COOP_RULES.endgameDay - 30;
  lines.push({
    text: t('coop.strip.score', p),
    tip: `${t('coop.strip.scoreTip', p)}${sentenceGap()}${plain(t('coop.rules.goal', p))}`,
    tone: '',
  });
  lines.push({
    text: t(s.day < COOP_RULES.endgameDay ? 'coop.strip.dropFirst' : 'coop.strip.drop', p),
    tip: plain(t(s.day < COOP_RULES.endgameDay ? 'coop.rules.dropFirst' : 'coop.rules.drop', p)),
    tone: soon ? 'gold' : '',
  });
  return { extra, lines };
}

// ----------------------------------------------------------------------- Lagebild

/** Zeile in der Konzernkarte des Lagebilds: Seite und, für Verbündete, Kasse, Hitze und Agenten. */
export function coopCardInfo(s: GameState, me: FactionId, f: FactionId): string {
  if (!s.coop) return '';
  if (!inAlliance(s, f)) return `<div class="side foe">${t('coop.side.cartel')}</div>`;
  const c = s.corps[f];
  if (f === me || !c.alive) return `<div class="side">${t('coop.side.alliance')}</div>`;
  const a = agentsOut(s, f);
  return `<div class="side">${t('coop.side.alliance')} · ${fmt(c.credits)} Cr · ${t('coop.strip.heat', { n: Math.round(c.heat) })} · ${t('coop.strip.agents', { out: a.out, all: a.all })}</div>`;
}

/** Auftrag im Lagebild: gemeinsames Ziel, Kartellziel, Marktbereinigung, Hauptquartiere. */
export function coopMission(s: GameState, me: FactionId): string {
  const p = coopParams(s, me);
  return `
    <p class="hint">${t('coop.rules.goal', p)}</p>
    <p class="hint">${t(s.day < COOP_RULES.endgameDay ? 'coop.rules.dropFirst' : 'coop.rules.drop', p)}</p>
    <p class="hint">${t('coop.rules.hq', p)}</p>`;
}

// ------------------------------------------------------------------------- Sektor

/** Wem der Sektor im Koop zugerechnet wird, wenn ihn niemand allein hält: „Bündnis (gemeinsam)“ oder „Kartell (gemeinsam)“. */
export function coopJointOwner(s: GameState, sec: Sector): { text: string; color: string } | null {
  if (!s.coop) return null;
  const h = holderOf(s, sec);
  if (!h || sec.influence[h] >= 50) return null;
  return { text: t(inAlliance(s, h) ? 'coop.sector.jointAlliance' : 'coop.sector.jointCartel'), color: FACTIONS[h].color };
}

/** Abschnitt im Sektorfenster: Signale, Agenten der Verbündeten vor Ort, Schulterschluss. */
export function coopSectorBlock(s: GameState, me: FactionId, sec: Sector, nameOf: NameOf): string {
  if (!s.coop || !inAlliance(s, me)) return '';
  const rows: string[] = [];
  for (const p of activePings(s)) {
    if (p.sector !== sec.id) continue;
    rows.push(`<div class="tr ping ${p.kind}"><span><i style="background:${FACTIONS[p.corp].color}"></i>${t(`coop.ping.${p.kind}By`, { name: nameOf(p.corp) })}</span><b>${t('ui.days', { n: p.left })}</b></div>`);
  }
  for (const f of alliesOf(s, me)) {
    const c = s.corps[f];
    if (!c.alive) continue;
    for (const a of c.agents) {
      if (a.status === 'op' && a.op && a.op.sector === sec.id) {
        const moving = a.op.total - a.op.daysLeft < a.op.travel;
        rows.push(`<div class="tr mate"><span><i style="background:${FACTIONS[f].color}"></i>${nameOf(f)} · ${t(moving ? 'coop.sector.enRoute' : 'coop.sector.onOp', { agent: a.name, op: OPS[a.op.op].name })}</span><b>${t('ui.days', { n: a.op.daysLeft })}</b></div>`);
      } else if (a.status !== 'op' && a.location === sec.id) {
        rows.push(`<div class="tr mate idle"><span><i style="background:${FACTIONS[f].color}"></i>${nameOf(f)} · ${t('coop.sector.idle', { agent: a.name })}</span></div>`);
      }
    }
  }
  const joint = jointPartners(s, me, sec.id).length > 0 ? `<p class="hint good">${t('coop.sector.joint', { bonus: Math.round(COOP_JOINT_BONUS * 100) })}</p>` : '';
  const mine = s.corps[me].ping;
  const here = mine && mine.sector === sec.id && s.day - mine.day < COOP_PING_DAYS ? mine.kind : null;
  const btn = (kind: 'help' | 'target'): string =>
    `<button class="mini${here === kind ? ' on' : ''}" data-act="coop-ping" data-arg="${here === kind ? 'clear' : kind}" title="${attr(t(`coop.ping.${kind}Tip`, { n: COOP_PING_DAYS }))}">${t(`coop.ping.${kind}`)}</button>`;
  return `
    <h2><span>${t('coop.sector.title')}</span><small class="pings">${btn('help')}${btn('target')}</small></h2>
    ${rows.join('') || `<p class="hint">${t('coop.sector.none')}</p>`}${joint}`;
}

/** Tooltip-Zeilen über einem Sektor auf der Karte: Signale und Verbündete vor Ort. */
export function coopTipLines(s: GameState, me: FactionId, sec: Sector): string {
  if (!s.coop || !inAlliance(s, me)) return '';
  let out = '';
  for (const p of activePings(s)) {
    if (p.sector === sec.id) out += `<div class="tf gold">${t(`coop.ping.${p.kind}By`, { name: FACTIONS[p.corp].short })}</div>`;
  }
  const n = jointPartners(s, me, sec.id).length;
  if (n > 0) out += `<div class="tf good">${t('coop.sector.joint', { bonus: Math.round(COOP_JOINT_BONUS * 100) })}</div>`;
  return out;
}

// ------------------------------------------------------------------ Überweisen

const CREDIT_STEPS = [100, 500, 1000];
const DATA_STEPS = [10, 50];

/** Höchstbetrag, den me gerade überweisen kann. */
export const transferMax = (s: GameState, me: FactionId): { credits: number; data: number } => ({
  credits: Math.max(0, Math.floor(s.corps[me].credits)),
  data: Math.max(0, Math.floor(s.corps[me].data)),
});

/** Hält einen Entwurf im Rahmen dessen, was da ist. */
export function clampDraft(s: GameState, me: FactionId, d: TransferDraft): TransferDraft {
  const max = transferMax(s, me);
  return { to: d.to, credits: Math.max(0, Math.min(max.credits, Math.round(d.credits))), data: Math.max(0, Math.min(max.data, Math.round(d.data))) };
}

export function transferModal(s: GameState, me: FactionId, draft: TransferDraft, nameOf: NameOf): string {
  const c = s.corps[me];
  const d = clampDraft(s, me, draft);
  const max = transferMax(s, me);
  const allies = alliesOf(s, me);
  const picks = allies
    .map((f) => {
      const o = s.corps[f];
      const state = o.alive ? `${fmt(o.credits)} Cr · ${t('coop.give.data', { n: fmt(o.data) })}` : t('coop.strip.fallen');
      return `
        <div class="pick mandate${f === d.to ? ' sel' : ''}" data-act="coop-give-to" data-arg="${f}" style="--c:${FACTIONS[f].color}">
          <b style="color:${FACTIONS[f].color}">${nameOf(f)}</b><small>${FACTIONS[f].name}</small><small>${state}</small>
        </div>`;
    })
    .join('');
  const stepper = (kind: 'credits' | 'data', value: number, steps: number[], cap: number, unit: string): string => `
    <div class="give-row">
      <label>${t(`coop.give.${kind}Label`)}</label>
      ${steps.slice().reverse().map((n) => `<button class="mini" data-act="coop-amt" data-arg="${kind}:-${n}"${value <= 0 ? ' disabled' : ''}>−${fmt(n)}</button>`).join('')}
      <b class="amt">${fmt(value)} ${unit}</b>
      ${steps.map((n) => `<button class="mini" data-act="coop-amt" data-arg="${kind}:${n}"${value >= cap ? ' disabled' : ''}>+${fmt(n)}</button>`).join('')}
      <button class="mini" data-act="coop-amt" data-arg="${kind}:all"${cap <= 0 ? ' disabled' : ''}>${t('coop.give.all')}</button>
      <button class="mini" data-act="coop-amt" data-arg="${kind}:0"${value <= 0 ? ' disabled' : ''}>0</button>
    </div>`;
  const nothing = d.credits + d.data <= 0;
  return `
    <div class="dialog mp give">
      <h1>${t('coop.give.title')} <button class="x" data-act="close">×</button></h1>
      <p class="keys">${t('coop.give.lead')}</p>
      <div class="picks c${Math.max(2, allies.length)} tight">${picks}</div>
      <p class="keys">${t('coop.give.have', { credits: fmt(c.credits), data: fmt(c.data) })}</p>
      ${stepper('credits', d.credits, CREDIT_STEPS, max.credits, 'Cr')}
      ${stepper('data', d.data, DATA_STEPS, max.data, '')}
      <div class="choices">
        <button data-act="close">${t('ui.mp.cancel')}</button>
        <button class="pri" data-act="coop-send"${nothing || !c.alive ? ' disabled' : ''}>${t('coop.give.send', { name: nameOf(d.to) })}</button>
      </div>
    </div>`;
}

// ----------------------------------------------------- Lagebesprechung, Hilfe, Ende

/** Absatz der Lagebesprechung: wer zusammen gegen wen spielt und was das Bündnis kann. */
export function coopBriefing(s: GameState, me: FactionId, nameOf: NameOf): string {
  const p = coopParams(s, me);
  const allies = alliesOf(s, me).map((f) => `<b style="color:${FACTIONS[f].color}">${nameOf(f)}</b> (${FACTIONS[f].name})`).join(', ');
  const cartel = cartelOf(s).map((f) => `<b style="color:${FACTIONS[f].color}">${FACTIONS[f].name}</b>`).join(', ');
  return `
    <div class="card brief coop">
      <div class="kicker">${t('coop.briefing.kicker')}</div>
      <p>${t('coop.briefing.sides', { allies, cartel })}</p>
      <p>${t('coop.rules.goal', p)} ${t('coop.rules.dropFirst', p)}</p>
      <p>${t('coop.briefing.tools', p)}</p>
    </div>`;
}

/** Abschnitt der Spielhilfe. */
export function coopHelp(s: GameState, me: FactionId): string {
  const p = coopParams(s, me);
  return `<div><h3>${t('coop.help.h')}</h3><p>${t('coop.help.p', p)}</p></div><div><h3>${t('coop.help.toolsH')}</h3><p>${t('coop.help.toolsP', p)}</p></div>`;
}

/** Überschrift und Text der Schlussbilanz. */
export function coopEnding(s: GameState, me: FactionId): { title: string; text: string; tone: 'tone-good' | 'tone-bad' | 'tone-weird' } {
  const r = s.result!;
  const p = { ...coopParams(s, me), winner: r.winner ? FACTIONS[r.winner].name : '', corp: FACTIONS[me].name };
  if (r.reason === 'convergence') return { title: t('ui.outcome.convergence.title'), text: t('coop.outcome.convergence', p), tone: 'tone-weird' };
  if (r.alliance === 'won') {
    return { title: t('coop.outcome.won.title'), text: t(r.reason === 'laststanding' ? 'coop.outcome.won.last' : 'coop.outcome.won.text', p), tone: 'tone-good' };
  }
  const key = r.reason === 'eliminated' ? 'coop.outcome.lost.eliminated' : r.reason === 'deadline' ? 'coop.outcome.lost.deadline' : 'coop.outcome.lost.text';
  return { title: t('coop.outcome.lost.title'), text: t(key, p), tone: 'tone-bad' };
}

/** Schlussbilanz: gemeinsames Ergebnis und Beitrag je Spieler. */
export function coopContributions(s: GameState, me: FactionId, nameOf: NameOf): string {
  const r = s.result!;
  const k = cartelOf(s)[0];
  const head = `
    <div class="tr total"><span>${t(r.alliance === 'won' ? 'coop.end.won' : r.reason === 'convergence' ? 'ui.outcome.noWinner' : 'coop.end.lost')}</span>
      <b>${t('coop.end.tally', { ours: sideSectors(s, me), theirs: k ? sideSectors(s, k) : 0 })}</b></div>`;
  const rows = allianceOf(s)
    .map((f) => {
      const c = s.corps[f];
      const st = c.stats;
      const state = c.alive ? tn('ui.overview.sectors', controlledCount(s, f)) : t('coop.strip.fallen');
      const bits = [
        t('coop.end.ops', { n: st.opsOk }),
        (st.joint ?? 0) > 0 ? t('coop.end.joint', { n: st.joint ?? 0 }) : '',
        (st.given ?? 0) > 0 ? t('coop.end.given', { n: fmt(st.given ?? 0) }) : '',
        (st.dataGiven ?? 0) > 0 ? t('coop.end.dataGiven', { n: fmt(st.dataGiven ?? 0) }) : '',
        (st.revives ?? 0) > 0 ? t('coop.end.revives', { n: st.revives ?? 0 }) : '',
        (c.revived ?? 0) > 0 ? t('coop.end.revived', { n: c.revived ?? 0 }) : '',
      ].filter(Boolean);
      return `
        <div class="tr place contrib"><span><b style="color:${FACTIONS[f].color}">${nameOf(f)}</b> <em class="who ${f === me ? 'you' : 'human'}">${FACTIONS[f].short}</em></span><b>${state}</b></div>
        <div class="tr sub"><span>${bits.join(' · ')}</span></div>`;
    })
    .join('');
  const foes = cartelOf(s)
    .map((f) => {
      const c = s.corps[f];
      const state = c.alive ? tn('ui.overview.sectors', controlledCount(s, f)) : t('ui.overview.absorbed');
      return `<div class="tr place"><span><b style="color:${FACTIONS[f].color}">${FACTIONS[f].name}</b> <em class="who ai">${t('coop.side.cartel')}</em></span><b>${state}</b></div>`;
    })
    .join('');
  return `
    <div class="score coop">
      <div class="kicker">${t('coop.end.kicker')}</div>
      ${head}${rows}${foes}
    </div>`;
}

/** Hinweis unten in der Mitte, wenn der eigene Konzern gefallen ist, die Partie aber weitergeht. */
export function coopFallenHint(s: GameState, me: FactionId): string | null {
  if (!s.coop || s.corps[me].alive || !inAlliance(s, me)) return null;
  return t('coop.hint.fallen', { cost: fmt(reviveCost(s, me)) });
}

/** Wie bedrängt ein Hauptquartier ist (Anteil der Gegenseite), für Warnungen an Verbündete. */
export const hqPressure = (s: GameState, f: FactionId): number => (s.corps[f].alive ? foeShare(s, hqOf(s, f), f) : 0);
