/**
 * Oberfläche der Kampagne: Kapitelübersicht, Besprechung, Zielanzeige im Spiel, Kapitelende und Abspann.
 * Reine Darstellung – liest Spielstand und Profil, ändert nichts. Die Aktionen (camp-…) führt
 * campaignFlow.ts bzw. main.ts aus; hud.ts bindet die Bausteine an wenigen Stellen ein.
 */
import { CHAPTERS, chapterById } from '../game/campaign';
import {
  campaignAchievementById, chapterCleared, chapterDebt, chapterStars, endingOfRun, type CampaignFinish,
} from '../game/campaignLegacy';
import {
  chapterUnlocked, debtBefore, debtTotal, ENDING_IDS, pactFor, PACT_CHAPTER_INDEX, starsTotal, VETERAN_FROM_INDEX,
  type CampaignProgress, type EndingId,
} from '../game/campaignProgress';
import { DEBT_LIMIT } from '../game/campaignStory';
import { sideSectors } from '../game/coop';
import { controlledCount } from '../game/core';
import { CLASSES, DIFFICULTIES, DIFFICULTY_BY_ID, FACTIONS } from '../game/data';
import { isUnlocked, type Profile } from '../game/legacy';
import { mapOf } from '../game/maps';
import { describeMods, DOCTRINES, knownConditions, knownMandates } from '../game/modifiers';
import { chapterOf, goalTarget, goalViews, scenarioTarget, type GoalView } from '../game/scenario';
import { VETERAN_MAX_LEVEL, type ChapterDef, type GoalDef } from '../game/scenarioKit';
import { ABSORB_SHARE } from '../game/sim';
import type { Agent, Difficulty, FactionId, GameState } from '../game/types';
import { fmtNum, getLang, sectorName, t } from '../i18n';
import type { Params } from '../i18n';
import { banner, portrait } from '../render/art';
import { mapPreview } from './mapPreview';
import { netEndFoot, type NetHud } from './netHud';

/** Was die Oberfläche über die Kampagne festhält (nur Anzeige, nicht im Spielstand). */
export interface CampaignUi {
  /** In der Kapitelübersicht gewähltes Kapitel. */
  chapter: string;
  /** Ergebnis der eben gewerteten Kapitelpartie; null nach einem Neustart. */
  finish: CampaignFinish | null;
  /** Der Abspann, der gerade gezeigt wird. */
  credits: { ending: EndingId; unsigned: boolean; corp: FactionId } | null;
}

const attr = (text: string): string => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const fmt = fmtNum;
/** Offene Posten als Zahl mit höchstens einer Nachkommastelle (im Koop trägt jeder seinen Anteil). */
const fmtDebt = (n: number): string => (Math.round(n * 10) / 10).toLocaleString(getLang());

/** Die Prüferin: ein prozedurales Porträt wie das der Agenten, mit fester Kennung. */
const QUINT = { id: 90417, cls: 'suit' } as Agent;
const quintFace = (): string => `<img class="quint" src="${portrait(QUINT)}" alt="">`;

const chapterArt = (ch: ChapterDef): string => banner(`campaign-${ch.art}`, ch.index >= PACT_CHAPTER_INDEX);

export const stars = (n: number, total = 3): string =>
  `<span class="stars" title="${attr(t('campaign.ui.starsTip'))}">${[...Array(total).keys()].map((i) => `<i class="${i < n ? 'on' : ''}">★</i>`).join('')}</span>`;

// ---------------------------------------------------------------------- Texte

/** Platzhalter für die Texte eines Kapitels: Konzern, Gegenspieler, Schauplätze und die Zielwerte (g_<ziel>). */
export function chapterParams(ch: ChapterDef, humans: number, corp: FactionId): Params {
  const map = mapOf(ch.map);
  const p: Params = {
    corp: FACTIONS[corp].name,
    brand: FACTIONS[corp].brand,
    hq: sectorName({ id: map.seats[corp].sector }),
    foe: FACTIONS[ch.foe].name,
    foeHq: sectorName({ id: map.seats[ch.foe].sector }),
    bore: sectorName({ id: map.borehole }),
  };
  for (const g of ch.goals) {
    p[`g_${g.id}`] = fmt(goalTarget(g, humans));
    if (g.kind === 'band') {
      p.lo = g.lo ?? 0;
      p.hi = g.hi ?? 100;
    }
  }
  return p;
}

const sectorOfGoal = (ch: ChapterDef, def: GoalDef): string => {
  const map = mapOf(ch.map);
  const id = def.sector === 'bore' ? map.borehole : def.sector === 'foeHq' ? map.seats[ch.foe].sector : def.kind === 'absorb' ? map.seats[ch.foe].sector : (def.sector ?? '');
  return id ? sectorName({ id }) : '';
};

/** Der Satz, der ein Ziel beschreibt. */
export function goalLabel(ch: ChapterDef, def: GoalDef, target: number): string {
  const key = def.kind === 'resMax' || def.kind === 'quiet' ? `campaign.goal.${def.kind}.${def.side ? 'side' : 'main'}` : `campaign.goal.${def.kind}`;
  return t(key, {
    n: fmt(target),
    sector: sectorOfGoal(ch, def),
    foe: FACTIONS[def.corp && def.corp !== 'foe' ? def.corp : ch.foe].name,
    lo: def.lo ?? 0,
    hi: def.hi ?? 100,
    share: ABSORB_SHARE,
  });
}

/** Stand eines Ziels als kurzer Text („45 / 110 Tage“); leer, wo es nichts zu zählen gibt. */
function goalProgress(v: GoalView, short = false): string {
  const cur = fmt(v.state.n);
  const n = fmt(v.target);
  if (short && (v.def.kind === 'hold' || v.def.kind === 'band')) return t('campaign.goal.prog.count', { cur, n });
  switch (v.def.kind) {
    case 'sectors':
    case 'credits':
    case 'data':
    case 'silent':
      return t('campaign.goal.prog.count', { cur, n });
    case 'hold':
    case 'band':
      return t('campaign.goal.prog.days', { cur, n });
    case 'absorb':
      return v.state.done ? '' : t('campaign.goal.prog.share', { cur });
    case 'survive':
    case 'before':
      return t('campaign.goal.prog.day', { cur });
    case 'resMax':
    case 'heatMax':
    case 'quiet':
    case 'foeMax':
      return t('campaign.goal.prog.now', { cur });
    default:
      return '';
  }
}

const goalMark = (v: GoalView): { cls: string; sign: string; tip: string } =>
  v.state.failed
    ? { cls: 'failed', sign: '✕', tip: t('campaign.ui.goalFailed') }
    : v.state.done
      ? { cls: 'done', sign: '✓', tip: t('campaign.ui.goalDone') }
      : { cls: 'open', sign: '', tip: t('campaign.ui.goalOpen') };

/** Anteil des Fortschritts für den kleinen Balken (0..1); null, wo ein Balken nichts sagt. */
function goalRatio(v: GoalView): number | null {
  switch (v.def.kind) {
    case 'sectors':
    case 'credits':
    case 'data':
    case 'silent':
    case 'hold':
    case 'band':
    case 'survive':
      return v.target > 0 ? Math.max(0, Math.min(1, v.state.n / v.target)) : null;
    case 'absorb':
      return Math.max(0, Math.min(1, v.state.n / ABSORB_SHARE));
    default:
      return null;
  }
}

function goalRow(ch: ChapterDef, v: GoalView, bar: boolean): string {
  const m = goalMark(v);
  const prog = goalProgress(v);
  const ratio = bar ? goalRatio(v) : null;
  return `
    <div class="goal ${m.cls}${v.side ? ' side' : ''}" title="${attr(m.tip)}">
      <i class="box">${m.sign}</i>
      <span class="what">${goalLabel(ch, v.def, v.target)}</span>
      ${prog ? `<b>${prog}</b>` : ''}
      ${ratio !== null ? `<u><s style="width:${Math.round(ratio * 100)}%"></s></u>` : ''}
    </div>`;
}

/** Haupt- und Nebenziele mit Stand. */
function goalList(s: GameState, ch: ChapterDef, bar: boolean): string {
  const views = goalViews(s);
  const main = views.filter((v) => !v.side).map((v) => goalRow(ch, v, bar)).join('');
  const side = views.filter((v) => v.side).map((v) => goalRow(ch, v, bar)).join('');
  return `
    <div class="goals">
      <div class="kicker">${t('campaign.ui.main')}</div>${main}
      ${side ? `<div class="kicker">${t('campaign.ui.side')}</div>${side}` : ''}
    </div>`;
}

/** Ziele eines Kapitels ohne laufende Partie (Kapitelübersicht, Lobby). */
export function goalPreview(ch: ChapterDef, humans: number): string {
  const row = (g: GoalDef): string => `<div class="goal open${g.side ? ' side' : ''}"><i class="box"></i><span class="what">${goalLabel(ch, g, goalTarget(g, humans))}</span></div>`;
  const main = ch.goals.filter((g) => !g.side).map(row).join('');
  const side = ch.goals.filter((g) => g.side).map(row).join('');
  return `
    <div class="goals">
      <div class="kicker">${t('campaign.ui.main')}</div>${main}
      ${side ? `<div class="kicker">${t('campaign.ui.side')}</div>${side}` : ''}
    </div>`;
}

/** Zeilen zu den Sonderregeln des Kapitels. */
function ruleLines(ch: ChapterDef, s: GameState | null, humans: number): string[] {
  const out: string[] = [t('campaign.ui.deadline', { n: ch.deadline })];
  if (ch.rules.dampen) out.push(t('campaign.ui.rules.dampen'));
  if (ch.rules.rivalWin !== null && s) {
    const ai = (['dyna', 'helix', 'ostrava', 'meridian'] as FactionId[]).find((f) => !s.humans.includes(f));
    if (ai) out.push(t(s.coop ? 'campaign.ui.rules.rivalCoop' : 'campaign.ui.rules.rival', { n: scenarioTarget(s, ai, 0, true) }));
  }
  if (humans > 1) out.push(t('campaign.ui.rules.coop', { n: humans }));
  return out;
}

// ------------------------------------------------------------- Kapitelübersicht

function carryBlock(p: CampaignProgress | undefined, ch: ChapterDef): string {
  const lines: string[] = [];
  const debt = debtBefore(p, ch);
  if (ch.index > 0) lines.push(`<div class="carry-line${debt > DEBT_LIMIT ? ' weird' : ''}" title="${attr(t('campaign.ui.debtTip', { limit: DEBT_LIMIT }))}">${t('campaign.ui.debt', { n: fmtDebt(debt) })}</div>`);
  if (ch.index >= VETERAN_FROM_INDEX) {
    const v = p?.veteran;
    lines.push(
      v
        ? `<div class="carry-line" title="${attr(t('campaign.ui.veteranTip', { max: VETERAN_MAX_LEVEL }))}">${t('campaign.ui.veteran', { name: attr(v.name), cls: CLASSES[v.cls].name, level: v.level })}</div>`
        : `<div class="carry-line dim" title="${attr(t('campaign.ui.veteranTip', { max: VETERAN_MAX_LEVEL }))}">${t('campaign.ui.veteranNone')}</div>`,
    );
  }
  if (ch.index > PACT_CHAPTER_INDEX && p?.chapters[CHAPTERS[PACT_CHAPTER_INDEX].id]) {
    const pact = pactFor(p, ch);
    lines.push(`<div class="carry-line${pact ? ' weird' : ''}" title="${attr(t(pact ? 'campaign.ui.pactTip' : 'campaign.ui.noPactTip'))}">${t(pact ? 'campaign.ui.pact' : 'campaign.ui.noPact')}</div>`);
  }
  return lines.length ? `<h2><span>${t('campaign.ui.carry')}</span></h2><div class="carry">${lines.join('')}</div>` : '';
}

/** Kapitelübersicht: links die acht Kapitel, rechts das gewählte mit Zielen, Schwierigkeit und Übernahmen. */
export function campaignModal(profile: Profile, c: CampaignUi, setup: { difficulty: Difficulty; doctrine: string }, resume: { title: string; day: number } | null): string {
  const p = profile.campaign;
  const chosen = chapterById(c.chapter) ?? CHAPTERS[0];
  const list = CHAPTERS.map((ch) => {
    const open = chapterUnlocked(p, ch);
    const rec = p?.chapters[ch.id];
    return `
      <div class="pick chapter${ch.id === chosen.id ? ' sel' : ''}${open ? '' : ' locked'}${rec ? ' done' : ''}" data-act="camp-pick" data-arg="${ch.id}"${open ? '' : ' disabled'}
        title="${attr(open ? t(`campaign.ch.${ch.id}.focus`) : t('campaign.ui.lockedHint', { n: ch.index }))}">
        <em>${t('campaign.ui.kicker', { n: ch.index + 1, map: mapOf(ch.map).name })}</em>
        <b>${open ? t(`campaign.ch.${ch.id}.title`) : t('campaign.ui.locked')}</b>
        ${rec ? stars(rec.stars) : `<small>${t(open ? 'campaign.ui.open' : 'campaign.ui.locked')}</small>`}
      </div>`;
  }).join('');
  const rec = p?.chapters[chosen.id];
  const corp = chosen.corps[0];
  const params = chapterParams(chosen, 1, corp);
  const diffs = DIFFICULTIES.map(
    (d) => `
      <div class="pick mandate${d.id === setup.difficulty ? ' sel' : ''}" data-act="pick-diff" data-arg="${d.id}" title="${attr(d.desc)}">
        <b>${d.name}</b><small>${t('ui.newgame.credits', { n: fmt(d.credits) })}</small>
      </div>`,
  ).join('');
  const doctrines = DOCTRINES.filter((d) => isUnlocked(profile, d.id)).map((d) => {
    const tip = attr([d.desc, ...describeMods(d.mods).map((x) => `• ${x.text}`)].join('\n'));
    return `
      <div class="pick mandate${d.id === setup.doctrine ? ' sel' : ''}" data-act="pick-doctrine" data-arg="${d.id}" title="${tip}">
        <b>${d.name}</b><small>${d.tagline}</small>
      </div>`;
  }).join('');
  const endings = ENDING_IDS.map((e) => {
    const got = p?.endings.includes(e) === true;
    return `<span class="ending${got ? ' on' : ''}">${t(got ? `campaign.ui.ending.${e}` : 'campaign.ui.ending.unknown')}</span>`;
  }).join('');
  const done = CHAPTERS.filter((ch) => p?.chapters[ch.id]).length;
  return `
    <div class="dialog setup campaign">
      <h1>${t('campaign.title')} <small class="build">${t('campaign.sub')}</small></h1>
      <p class="keys">${t('campaign.pitch')}</p>
      <div class="camp-cols">
        <div>
          <h2><span>${t('campaign.ui.chapters')}</span><small>${t('campaign.ui.progress', { done, total: CHAPTERS.length, stars: starsTotal(p) })}</small></h2>
          <div class="picks chapters">${list}</div>
          <h2><span>${t('campaign.ui.endings', { n: p?.endings.length ?? 0, total: ENDING_IDS.length })}</span><small title="${attr(t('campaign.ui.debtTip', { limit: DEBT_LIMIT }))}">${t('campaign.ui.debt', { n: fmtDebt(debtTotal(p)) })}</small></h2>
          <div class="endings">${endings}</div>
        </div>
        <div class="camp-detail">
          <img class="camp-art" src="${chapterArt(chosen)}" alt="">
          <div class="kicker">${t('campaign.ui.kicker', { n: chosen.index + 1, map: mapOf(chosen.map).name })}${rec ? ` · ${t('campaign.ui.bestDay', { day: rec.day, difficulty: DIFFICULTY_BY_ID[rec.difficulty as Difficulty]?.name ?? rec.difficulty })}` : ''}</div>
          <h1 class="camp-title">${t(`campaign.ch.${chosen.id}.title`)} ${rec ? stars(rec.stars) : ''}</h1>
          <p class="teaser">${t(`campaign.ch.${chosen.id}.teaser`, params)}</p>
          <p class="hint"><b>${t(`campaign.ch.${chosen.id}.focus`)}</b> ${t('campaign.ui.board', { corp: `<b style="color:${FACTIONS[corp].color}">${FACTIONS[corp].name}</b>` })} ${t('campaign.ui.versus', { foe: `<b style="color:${FACTIONS[chosen.foe].color}">${FACTIONS[chosen.foe].name}</b>` })}</p>
          <div class="camp-two">
            <div>
              <h2><span>${t('campaign.ui.objectives')}</span><small>${t('campaign.ui.deadline', { n: chosen.deadline })}</small></h2>
              ${goalPreview(chosen, 1)}
              ${carryBlock(p, chosen)}
            </div>
            <div>
              <h2><span>${t('campaign.ui.difficulty')}</span></h2>
              <div class="picks c3 tight">${diffs}</div>
              <h2><span>${t('campaign.ui.doctrine')}</span></h2>
              <div class="picks c2 tight">${doctrines}</div>
              <div class="camp-map">${mapPreview(chosen.map)}<p><b>${mapOf(chosen.map).name}</b> ${mapOf(chosen.map).desc}</p></div>
            </div>
          </div>
        </div>
      </div>
      <div class="choices foot">
        <button data-act="camp-back">${t('campaign.ui.back')}</button>
        ${resume ? `<span class="lobby-status">${t('campaign.ui.resume', { title: resume.title, day: resume.day })}</span>` : ''}
        <span class="spacer"></span>
        <button class="pri" data-act="camp-start" data-arg="${chosen.id}">${t(rec ? 'campaign.ui.replay' : 'campaign.ui.start')}</button>
      </div>
    </div>`;
}

// ------------------------------------------------------------------ Besprechung

/** Besprechung eines Kapitels: der Vermerk der Prüferin, die Ziele, die Regeln und die Weltlagen. */
export function campaignBriefing(s: GameState, me: FactionId, netNote: string): string {
  const ch = chapterOf(s);
  if (!ch) return '';
  const params = chapterParams(ch, Math.max(1, s.humans.length), me);
  const paras = [1, 2, 3].map((i) => `<p>${t(`campaign.ch.${ch.id}.intro${i}`, params)}</p>`).join('');
  const pills = [
    ...knownConditions(s.conditions).map((c) => `<span class="pill ${c.tone}" title="${attr(c.desc)}">${c.name}</span>`),
    ...knownMandates(s.mandates).map((m) => `<span class="pill bad" title="${attr(m.desc)}">${m.name}</span>`),
  ].join('');
  const rules = ruleLines(ch, s, s.humans.length).map((r) => `<li>${r}</li>`).join('');
  return `
    <div class="dialog wide briefing camp-brief${ch.index >= PACT_CHAPTER_INDEX ? ' tone-weird' : ''}">
      <img class="art" src="${chapterArt(ch)}" alt="">
      <div class="kicker">${t('campaign.ui.briefing')} · ${t('campaign.ui.kicker', { n: ch.index + 1, map: mapOf(ch.map).name })}</div>
      <h1>${t(`campaign.ch.${ch.id}.title`)}</h1>
      <div class="memo">
        <div class="from">${quintFace()}<b>${t('campaign.speaker.name')}</b><small>${t('campaign.speaker.role')}</small></div>
        <div class="text">${paras}<p class="sign">${t('campaign.speaker.sign')}</p></div>
      </div>
      <div class="camp-two">
        <div>${goalPreview(ch, Math.max(1, s.humans.length))}</div>
        <div>
          <ul class="rules">${rules}</ul>
          ${pills ? `<div class="pills">${pills}</div>` : ''}
          <p class="keys">${t('campaign.ui.board', { corp: `<b style="color:${FACTIONS[me].color}">${FACTIONS[me].name}</b>` })} ${t('campaign.ui.versus', { foe: `<b style="color:${FACTIONS[ch.foe].color}">${FACTIONS[ch.foe].name}</b>` })}</p>
        </div>
      </div>
      ${netNote ? `<p class="keys">${netNote}</p>` : ''}
      <div class="choices"><button class="pri" data-act="close">${t('campaign.ui.begin')}</button></div>
    </div>`;
}

// ----------------------------------------------------------- Anzeige im Spiel

/** Auftrag im Lagebild (rechte Spalte): Ziele mit Stand, Frist und Sonderregeln. */
export function campaignMission(s: GameState): string {
  const ch = chapterOf(s);
  if (!ch) return '';
  const left = Math.max(0, ch.deadline - s.day);
  return `
    <div class="camp-mission">
      <p class="hint"><b>${t('campaign.ui.tracker', { n: ch.index + 1, title: t(`campaign.ch.${ch.id}.title`) })}</b></p>
      ${goalList(s, ch, true)}
      <p class="hint${left <= 30 ? ' bad' : ''}">${t('campaign.ui.deadline', { n: ch.deadline })} · ${t('campaign.ui.daysLeft', { n: left })}</p>
      ${ruleLines(ch, s, s.humans.length).slice(1).map((r) => `<p class="hint">${r}</p>`).join('')}
    </div>`;
}

/** Abschnitt der Spielhilfe: die Ziele des Kapitels in Kürze (Regeln und Frist im Einzelnen stehen im Lagebild). */
export function campaignHelp(s: GameState): string {
  const ch = chapterOf(s);
  if (!ch) return '';
  return `<div><h3>${t('campaign.ui.objectives')}</h3><div class="camp-mission">${goalList(s, ch, false)}<p class="hint">${t('campaign.ui.deadline', { n: ch.deadline })}</p></div></div>`;
}

/** Die kleine Zielanzeige über der Karte (Solo). Leer außerhalb eines Kapitels. */
export function goalTracker(s: GameState, hidden: boolean): string {
  const ch = chapterOf(s);
  if (!ch || hidden || s.result) return '';
  const left = Math.max(0, ch.deadline - s.day);
  const views = goalViews(s);
  const main = views.filter((v) => !v.side).map((v) => goalRow(ch, v, true)).join('');
  const side = views.filter((v) => v.side);
  // Auf niedrigen Fenstern stehen die Nebenziele nur als Kästchen da (der Text im Tooltip und im Lagebild).
  const mini = side.map((v) => {
    const m = goalMark(v);
    return `<i class="box ${m.cls}" title="${attr(`${goalLabel(ch, v.def, v.target)} · ${m.tip}`)}">${m.sign}</i>`;
  }).join('');
  return `
    <div class="goalbox" title="${attr(t('campaign.ui.trackerTip'))}">
      <div class="head"><b>${t('campaign.ui.tracker', { n: ch.index + 1, title: t(`campaign.ch.${ch.id}.title`) })}</b><span class="${left <= 30 ? 'bad' : ''}">${t('campaign.ui.daysLeft', { n: left })}</span></div>
      ${main}
      <div class="sides">${side.map((v) => goalRow(ch, v, false)).join('')}</div>
      <div class="sides-mini"><span>${t('campaign.ui.side')}</span>${mini}</div>
    </div>`;
}

/** Koop: die Ziele als Statuszeilen der Spielerleiste. */
export function campaignStrip(s: GameState): { text: string; tip: string; tone: '' | 'gold' | 'weird' }[] {
  const ch = chapterOf(s);
  if (!ch || s.result) return [];
  const left = Math.max(0, ch.deadline - s.day);
  const lines: { text: string; tip: string; tone: '' | 'gold' | 'weird' }[] = [
    {
      text: `<span class="sgoal head"><b>${t('campaign.ui.tracker', { n: ch.index + 1, title: t(`campaign.ch.${ch.id}.title`) })}</b> · ${t('campaign.ui.daysLeft', { n: left })}</span>`,
      tip: t('campaign.ui.trackerTip'),
      tone: left <= 30 ? 'gold' : '',
    },
  ];
  for (const v of goalViews(s)) {
    const m = goalMark(v);
    const prog = goalProgress(v, true);
    lines.push({
      text: `<span class="sgoal ${m.cls}${v.side ? ' side' : ''}"><i class="box">${m.sign}</i>${goalLabel(ch, v.def, v.target)}${prog ? ` <b>${prog}</b>` : ''}</span>`,
      tip: `${t(v.side ? 'campaign.ui.side' : 'campaign.ui.main')} · ${m.tip}`,
      tone: '',
    });
  }
  return lines;
}

/** Erklärung zur Sektoranzeige der Kopfleiste in einem Kapitel: die Hauptziele in einem Satz. */
export function campaignWorldTip(s: GameState): string {
  const ch = chapterOf(s);
  if (!ch) return '';
  return goalViews(s).filter((v) => !v.side).map((v) => goalLabel(ch, v.def, v.target)).join(' · ');
}

// -------------------------------------------------------------------- Kapitelende

/** Warum das Kapitel verloren ging, als Satz. */
function lostText(s: GameState, me: FactionId, ch: ChapterDef): string {
  const r = s.result!;
  const cause = r.reason === 'convergence' ? 'convergence' : (s.scenario?.cause ?? (r.reason === 'eliminated' ? 'eliminated' : 'deadline'));
  const params = { ...chapterParams(ch, s.humans.length, me), winner: r.winner ? FACTIONS[r.winner].name : '' };
  const exact = `campaign.lost.${cause}`;
  const key = cause.startsWith('goal.') && cause !== 'goal.absorb' && cause !== 'goal.resMax' ? 'campaign.lost.goal' : exact;
  return t(key, params);
}

/** Kapitelende: Text, Bilanz, Beurteilung mit Sternen und die Wege weiter. */
export function campaignEnd(s: GameState, me: FactionId, c: CampaignUi, net: NetHud | null): string {
  const ch = chapterOf(s);
  if (!ch || !s.result) return '';
  const fin = c.finish && c.finish.chapter === ch.id ? c.finish : null;
  const cleared = chapterCleared(s);
  const won = s.result.scenario === 'won';
  const ending = endingOfRun(s);
  const params = chapterParams(ch, s.humans.length, me);
  const corp = s.corps[me];
  let title = t(cleared ? 'campaign.ui.won' : 'campaign.ui.lost');
  let tone = cleared ? 'tone-good' : 'tone-bad';
  let text: string;
  if (won) {
    text = `<p>${t(`campaign.ch.${ch.id}.outro1`, params)}</p><p>${t(`campaign.ch.${ch.id}.outro2`, params)}</p>`;
    if (ch.index === PACT_CHAPTER_INDEX && (s.scenario?.flags.pact ?? 0) > 0) text += `<p class="weird">${t(`campaign.ch.${ch.id}.outroPact`, params)}</p>`;
  } else if (cleared) {
    // Das Finale endet in der Konvergenz: kein Verlust, sondern das dritte Ende.
    title = t('ui.outcome.convergence.title');
    tone = 'tone-weird';
    text = `<p>${t('campaign.lost.convergence', params)}</p>`;
  } else {
    if (s.result.reason === 'convergence') tone = 'tone-weird';
    text = `<p>${lostText(s, me, ch)}</p>`;
  }
  const n = cleared ? (fin?.stars ?? chapterStars(s)) : 0;
  const debt = fin?.debt ?? chapterDebt(s);
  const news = (fin?.newAchievements ?? [])
    .map((id) => campaignAchievementById(id))
    .filter((a) => a !== undefined)
    .map((a) => `<div class="tr new" title="${attr(a.desc)}"><span>${t('legacy.ui.recordNew', { name: a.name })}</span><b class="gold">${t('legacy.ui.recordReward', { n: a.points })}</b></div>`)
    .join('');
  const rating = `
    <div class="score camp-score">
      <div class="kicker">${t('campaign.ui.rating')}</div>
      <div class="big-stars">${stars(n)}${fin && cleared && fin.stars > fin.bestBefore ? `<em class="gold">${t('campaign.ui.ratingNew')}</em>` : fin && fin.bestBefore > 0 ? `<em>${t('campaign.ui.ratingBest', { n: fin.bestBefore })}</em>` : ''}</div>
      ${goalList(s, ch, false)}
      ${cleared ? `<div class="tr" title="${attr(t('campaign.ui.debtTip', { limit: DEBT_LIMIT }))}"><span>${t('campaign.ui.debtRun', { n: fmtDebt(debt) })}</span>${fin ? `<b>${t('campaign.ui.debtAll', { n: fmtDebt(fin.debtTotal) })}</b>` : ''}</div>` : ''}
      ${fin?.veteran && cleared && ch.index < CHAPTERS.length - 1 ? `<div class="tr"><span>${t('campaign.ui.veteranKept', { name: attr(fin.veteran.name) })}</span></div>` : ''}
      ${fin && fin.pointsEarned > 0 ? `<div class="tr gain"><span>${t('campaign.ui.points', { n: fmt(fin.pointsEarned) })}</span><b class="gold">${t('legacy.ui.pointsBalance', { n: fmt(fin.profile.points) })}</b></div>` : ''}
      ${news ? `<div class="news">${news}</div>` : ''}
    </div>`;
  const next = ch.index + 1 < CHAPTERS.length ? CHAPTERS[ch.index + 1] : null;
  let foot: string;
  if (net) {
    foot = `${ending ? `<div class="choices"><button class="pri" data-act="camp-credits">${t('campaign.ui.epilogue')}</button></div>` : ''}${netEndFoot(net, 'campaign.ui.coopCredit')}`;
  } else {
    const buttons: string[] = [];
    if (ending) buttons.push(`<button class="pri" data-act="camp-credits">${t('campaign.ui.epilogue')}</button>`);
    else if (cleared && next) buttons.push(`<button class="pri" data-act="camp-start" data-arg="${next.id}">${t('campaign.ui.next')}</button>`);
    buttons.push(`<button${cleared ? '' : ' class="pri"'} data-act="camp-start" data-arg="${ch.id}">${t(cleared ? 'campaign.ui.replay' : 'campaign.ui.retry')}</button>`);
    buttons.push(`<button data-act="camp-open">${t('campaign.ui.toChapters')}</button>`);
    buttons.push(`<button data-act="menu">${t('ui.top.menu')}</button>`);
    // Ohne frisches Ergebnis ist dieses Kapitel aus dieser Partie schon gutgeschrieben (älterer Stand, noch einmal beendet).
    foot = `${cleared && !fin ? `<p class="keys">${t('ui.saves.scoredOnce')}</p>` : ''}<div class="choices">${buttons.join('')}</div>`;
  }
  return `
    <div class="dialog end scored camp-end ${tone}">
      <img class="art" src="${chapterArt(ch)}" alt="">
      <div class="kicker">${t('campaign.ui.kicker', { n: ch.index + 1, map: mapOf(ch.map).name })} · ${t(`campaign.ch.${ch.id}.title`)}</div>
      <h1>${title}</h1>
      <div class="end-cols">
        <div>
          ${text}
          <div class="tally t3">
            <div><b>${s.day}</b><label>${t('ui.tally.days')}</label></div>
            <div><b>${s.coop ? sideSectors(s, me) : controlledCount(s, me)}</b><label>${t('ui.tally.sectors')}</label></div>
            <div><b>${Math.round(s.resonance)}</b><label>${t('ui.tally.resonance')}</label></div>
            <div><b>${corp.stats.opsOk}</b><label>${t('ui.tally.wins')}</label></div>
            <div><b>${corp.stats.opsFail}</b><label>${t('ui.tally.fails')}</label></div>
            <div><b>${corp.stats.agentsLost}</b><label>${t('ui.tally.losses')}</label></div>
          </div>
        </div>
        ${rating}
      </div>
      ${foot}
    </div>`;
}

// ------------------------------------------------------------------------ Abspann

/** Der Abspann zu einem Ende: der Vermerk in drei Absätzen, dann die Namen. */
export function creditsModal(profile: Profile, c: CampaignUi): string {
  const cr = c.credits;
  if (!cr) return '';
  const p = profile.campaign;
  const e = cr.ending;
  const params = { corp: FACTIONS[cr.corp].name };
  const tone = e === 'a' ? 'tone-good' : e === 'c' ? 'tone-weird' : '';
  const paras = [
    ...(e === 'c' && cr.unsigned ? [t('campaign.end.c.unsigned', params)] : [t(`campaign.end.${e}.text1`, params)]),
    t(`campaign.end.${e}.text2`, params),
    t(`campaign.end.${e}.text3`, params),
  ].map((x) => `<p>${x}</p>`).join('');
  const done = CHAPTERS.filter((ch) => p?.chapters[ch.id]).length;
  return `
    <div class="dialog end credits ${tone}">
      <img class="art" src="${banner(`campaign-end-${e}`, e === 'c')}" alt="">
      <div class="kicker">${t('campaign.credits.kicker', { ending: t(`campaign.ui.ending.${e}`) })}</div>
      <h1>${t(`campaign.end.${e}.title`)}</h1>
      <div class="opinion">${paras}</div>
      <div class="roll">
        <b>${t('campaign.title')}</b>
        <span>${t('campaign.credits.line1')}</span>
        <span>${t('campaign.credits.board', params)}</span>
        <span>${t('campaign.credits.line2')}</span>
        <span>${t('campaign.credits.tally', { chapters: done, stars: starsTotal(p), total: CHAPTERS.length * 3, debt: fmtDebt(debtTotal(p)) })}</span>
        <span class="dim">${t('campaign.credits.other')}</span>
        <span class="dim">${t('campaign.ui.unlockedFree')}</span>
        <span>${t('campaign.credits.thanks')}</span>
      </div>
      <div class="choices"><button class="pri" data-act="camp-credits-close">${t('campaign.ui.creditsDone')}</button></div>
    </div>`;
}
