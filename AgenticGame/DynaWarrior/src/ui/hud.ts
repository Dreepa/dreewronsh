import { controlledCount, controller, has, logText, logVisible, maxAgents, sectorById, selfNames, worldMods } from '../game/core';
import {
  CLASSES, DIFFICULTIES, DIFFICULTY_BY_ID, DIRECTIVES, FACTION_IDS, FACTIONS, OP_IDS, OPS, STAT_LABEL, STAT_NAME, STATS,
  TRAITS,
} from '../game/data';
import {
  achievementById, ACHIEVEMENTS, achievementText, dailyKey, dailyMap, isUnlocked, mandateBonus, RANKS, scoreRun, setupOf,
} from '../game/legacy';
import { DEFAULT_MAP, isMapId, mapOf, MAPS, textVariants } from '../game/maps';
import { mapPreview } from './mapPreview';
import type { FinishResult, Profile, ScoreResult } from '../game/legacy';
import {
  agentTraitById, describeAgentMods, describeMods, doctrineById, DOCTRINES, knownConditions, knownMandates,
  mandateById, MANDATES, scoreBonusText,
} from '../game/modifiers';
import type { EffectLine } from '../game/modifiers';
import {
  ABSORB_SHARE, charterDaysLeft, charterShields, DAMPEN_INFLUENCE, DAMPEN_RESONANCE, DAMPEN_STILL, defaultChoice, directiveBlocked,
  ENDGAME_DAY, ENDGAME_STEP_DAYS, HQ_CHARTER_DAYS, incomePerDay, isListener, LISTENER_EXPOSED, LISTENER_FED, nextTargetDrop, opAvailable,
  opBlocked, opChance, opCost, opDuration, outcomeOf, recruitCost, resonanceShare, sectorIncome, winTargetOf,
} from '../game/sim';
import { STORY_BY_ID, storyCtx } from '../game/story';
import type { Agent, Difficulty, FactionId, GameState, OpId, Outcome, Sector } from '../game/types';
import {
  colon, fmtDate, fmtNum, getLang, getTextVariants, hasKey, LANGS, listJoin, sectorName, sentenceGap, setTextVariants, t, tn,
} from '../i18n';
import { escapeHtml } from '../net/protocol';
import { banner, portrait } from '../render/art';
import { chatBox, inviteModal, lobbyModal, mpModal, netBar, netEndedModal, netEndFoot, netMenuModal, playersStrip } from './netHud';
import type { InviteView, MpView, NetHud, StripInfo } from './netHud';
import { alliesOf, COOP_JOINT_BONUS, holderOf, sameSide, sideSectors } from '../game/coop';
import { COOP_ACHIEVEMENTS, coopAchievementById, scoreCoopRun } from '../game/coopLegacy';
import {
  coopBriefing, coopCardInfo, coopContributions, coopEnding, coopFallenHint, coopHelp, coopJointOwner, coopMission, coopSectorBlock, coopStrip,
  coopTipLines, plain, transferModal,
} from './coopHud';
import type { NameOf, TransferDraft } from './coopHud';
import { gameWindow } from '../desktopWindow';
import { keyOf, keysLine } from './keyLabels';
import {
  campaignBriefing, campaignEnd, campaignHelp, campaignMission, campaignModal, campaignStrip, campaignWorldTip, creditsModal, goalTracker,
} from './campaignHud';
import type { CampaignUi } from './campaignHud';
import { chapterOf } from '../game/scenario';
import { CHAPTERS } from '../game/campaign';
import { ENDING_IDS, starsTotal } from '../game/campaignProgress';
import { CAMPAIGN_ACHIEVEMENTS } from '../game/campaignLegacy';

/** Auswahl im Dialog „Neues Spiel“. */
export interface NewGameChoice {
  corp: FactionId;
  difficulty: Difficulty;
  doctrine: string;
  mandates: string[];
  /** Kennung der Karte (maps.ts). */
  map: string;
  /** Zufällige Hauptquartiere. */
  shuffleHq: boolean;
}

export interface UiState {
  /** Der Konzern, den dieser Rechner führt. Alles in der Oberfläche liest aus seiner Sicht. */
  localCorp: FactionId;
  selectedAgent: number | null;
  selectedSector: string | null;
  speed: number;
  paused: boolean;
  /** Gehört die Uhr diesem Rechner? Im Netz sind Pause und Tempo Bitten an die Sitzung. */
  ownsClock: boolean;
  modal: 'intro' | 'newgame' | 'briefing' | 'directives' | 'help' | 'profile' | 'mp' | 'lobby' | 'netmenu' | 'transfer' | 'campaign' | 'credits' | null;
  /** Kampagne: gewähltes Kapitel, Ergebnis der eben gewerteten Kapitelpartie, Abspann. */
  campaign: CampaignUi;
  /** Koop: Entwurf im Überweisen-Dialog (modal 'transfer'). */
  transfer: TransferDraft | null;
  muted: boolean;
  hasSave: boolean;
  /** Zuletzt gewählter Aufbau, im Auswahldialog hervorgehoben. */
  setup: NewGameChoice;
  /** Das Profil über alle Partien: Firmenwert, Vermerke, Freischaltungen. */
  profile: Profile;
  /** Ergebnis der eben ins Profil geschriebenen Partie; null nach einem Neustart. */
  finish: FinishResult | null;
  /** Mehrspielerdialog und Lobby; null, solange keiner von beiden offen ist. */
  mp: MpView | null;
  /** Anzeigen einer laufenden Netzpartie; null im Einzelspiel. */
  net: NetHud | null;
  /** Eine Einladung über Steam, die erst nach Rückfrage gilt. */
  invite: InviteView | null;
}

const fmt = fmtNum;
const days = (n: number): string => t('ui.days', { n });
/** Für title-Attribute: Anführungszeichen dürfen das Attribut nicht beenden. */
const attr = (text: string): string => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

const svg = (body: string): string =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;

const ICON = {
  credits: svg('<path d="M12 2l9 5v10l-9 5-9-5V7z"/><path d="M15 9.5h-4a2 2 0 000 4h2a2 2 0 010 4H9M12 7.5v9"/>'),
  data: svg('<ellipse cx="12" cy="6" rx="8" ry="3"/><path d="M4 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6"/>'),
  heat: svg('<path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>'),
  res: svg('<circle cx="12" cy="12" r="2"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="10"/>'),
  globe: svg('<circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2c3 3.5 3 16.5 0 20M12 2c-3 3.5-3 16.5 0 20"/>'),
  lock: svg('<rect x="5" y="11" width="14" height="9"/><path d="M8 11V8a4 4 0 018 0v3"/>'),
};

const OP_ICON: Record<OpId, string> = {
  infiltrate: svg('<path d="M4 20c0-4 3.5-7 8-7s8 3 8 7"/><circle cx="12" cy="7" r="4"/><path d="M8 7h8"/>'),
  subvert: svg('<circle cx="12" cy="12" r="9"/><path d="M15 9h-4.5a2 2 0 000 4h3a2 2 0 010 4H9M12 6v12"/>'),
  sabotage: svg('<path d="M13 2L4 14h7l-1 8 9-12h-7z"/>'),
  fortify: svg('<path d="M12 2l8 3v7c0 5-3.5 8.5-8 10-4.5-1.5-8-5-8-10V5z"/><path d="M9 12l2 2 4-4"/>'),
  datamine: ICON.data,
  purge: svg('<path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14M10 10v7M14 10v7"/>'),
  attune: ICON.res,
  dampen: svg('<path d="M2 12h3l2-7 3 14 3-10 2 5 2-2h5"/><path d="M4 21h16"/>'),
};

const OUTCOME_TONE: Record<Outcome, string> = {
  dominion: 'tone-good',
  convergence: 'tone-weird',
  bankrupt: 'tone-bad',
  takeover: 'tone-bad',
  deadline: 'tone-bad',
};

/** Marke am Konzern: „du“, „KI“ – und im Netz der Name des Mitspielers (kommt vom Draht: nur als Text). */
function whoLabel(ui: UiState, f: FactionId, who: string): string {
  const player = who === 'human' ? ui.net?.players.find((p) => p.corp === f) : undefined;
  return player ? escapeHtml(player.name) : t(`ui.overview.${who}`);
}

const chanceClass = (c: number): string => (c >= 65 ? 'hi' : c >= 40 ? 'mid' : 'lo');

/** Erklärung zur Lauscher-Marke: ab wann sie gilt und was sie kostet. */
const listenerTip = (): string => t('ui.overview.listenerTip', { fed: LISTENER_FED, bonus: LISTENER_EXPOSED });
/** Die Regeln der Marktbereinigung im Mehrspieler, für Tooltips und Hilfetext. */
const endgameParams = (): { day: number; step: number; charter: number } => ({ day: ENDGAME_DAY, step: ENDGAME_STEP_DAYS, charter: HQ_CHARTER_DAYS });

/** Wirkungszeilen als Liste. */
const fxList = (lines: readonly EffectLine[]): string =>
  lines.length ? `<ul class="fx">${lines.map((l) => `<li class="${l.tone}">${l.text}</li>`).join('')}</ul>` : '';
/** Beschreibung plus Wirkungszeilen für ein title-Attribut. */
const fxTip = (desc: string, lines: readonly EffectLine[]): string =>
  attr([desc, ...lines.map((l) => `• ${l.text}`)].filter(Boolean).join('\n'));

/** Gestapelter Einflussbalken mit Marke bei 50 %. */
function influenceBar(sec: Sector): string {
  const parts = FACTION_IDS.filter((f) => sec.influence[f] >= 0.5)
    .map((f) => `<i style="width:${sec.influence[f]}%;background:${FACTIONS[f].color}"></i>`)
    .join('');
  return `<div class="stack">${parts}<u></u></div>`;
}

/** Inhalt des Tooltips über einem Sektor auf der Karte, aus Sicht des lokalen Konzerns. */
export function sectorTip(s: GameState, corp: FactionId, sec: Sector): string {
  const owner = controller(sec);
  const rows = FACTION_IDS.filter((f) => sec.influence[f] >= 0.5)
    .map((f) => `<div class="tr"><span style="color:${FACTIONS[f].color}">${FACTIONS[f].short}</span><b>${Math.round(sec.influence[f])} %</b></div>`)
    .join('');
  const guarded = sec.bulwark > 0 && sec.bulwarkBy !== null && !sameSide(s, sec.bulwarkBy, corp);
  return `
    <div class="tt">${sectorName(sec)}</div>
    <div class="ts" style="color:${owner ? FACTIONS[owner].color : (coopJointOwner(s, sec)?.color ?? '#8fa3b8')}">${owner ? FACTIONS[owner].name : (coopJointOwner(s, sec)?.text ?? t('ui.sector.contested'))}${sec.hq ? ` · ${t('ui.sector.hq')}` : ''}</div>
    ${influenceBar(sec)}${rows}${coopTipLines(s, corp, sec)}
    <div class="tf">${t('ui.tip.facts', { wealth: sec.wealth, security: sec.security })}${sec.trait ? ` · ${TRAITS[sec.trait].name}` : ''}</div>
    ${guarded ? `<div class="tf guard">${t('ui.sector.guarded')} · ${days(sec.bulwark)}</div>` : ''}
    ${owner && isListener(s, owner) ? `<div class="tf weird">${t(owner === corp ? 'ui.sector.listenerOwn' : 'ui.sector.listener', { bonus: LISTENER_EXPOSED })}</div>` : ''}
    ${charterShields(s, corp, sec) ? `<div class="tf guard">${t('ui.sector.charter', { n: charterDaysLeft(s) })}</div>` : ''}
    <div class="tf">${t('ui.tip.yield', { n: fmt(sectorIncome(s, corp, sec)) })}</div>`;
}

export class Hud {
  private els: Record<string, HTMLElement> = {};
  private cache = new Map<string, string>();
  private lang = getLang();
  private style: HTMLStyleElement;
  private portraits = new Set<number>();
  private root: HTMLElement;

  constructor(root: HTMLElement, onAction: (act: string, arg: string) => void, onInput: (field: string, value: string) => void = () => {}) {
    this.root = root;
    for (const id of ['top', 'left', 'right', 'log', 'modal', 'hint']) {
      this.els[id] = root.querySelector<HTMLElement>('#' + id)!;
    }
    // Anzeigen der Netzpartie: über der Karte, unter Einblendungen und Dialogen.
    const before = root.querySelector('#toasts') ?? this.els.modal;
    for (const id of ['netstrip', 'netbar', 'chat', 'eventcard', 'goalbox']) {
      const el = document.createElement('div');
      el.id = id;
      root.insertBefore(el, before);
      this.els[id] = el;
    }
    this.style = document.createElement('style');
    document.head.appendChild(this.style);
    // pointerdown statt click: Die Panels werden laufend neu aufgebaut, ein
    // click ginge verloren, wenn das Element zwischen Drücken und Loslassen wechselt.
    root.addEventListener('pointerdown', (e) => {
      const el = (e.target as HTMLElement).closest<HTMLElement>('[data-act]');
      if (!el || el.hasAttribute('disabled')) return;
      e.preventDefault();
      onAction(el.dataset.act!, el.dataset.arg ?? '');
    });
    // Eingabefelder (Name, Adresse, Chat): Der Text geht bei jedem Tastendruck an die Steuerung,
    // damit ein Neuaufbau des Dialogs nichts verliert. Enter und Esc lösen Aktionen aus.
    root.addEventListener('input', (e) => {
      const el = e.target;
      if (el instanceof HTMLInputElement && el.dataset.field) onInput(el.dataset.field, el.value);
    });
    root.addEventListener('keydown', (e) => {
      const el = e.target;
      if (!(el instanceof HTMLInputElement) || !el.dataset.field || e.isComposing) return;
      const act = e.key === 'Enter' ? el.dataset.enter : e.key === 'Escape' ? el.dataset.esc : undefined;
      if (!act) return;
      e.preventDefault();
      e.stopPropagation();
      onAction(act, e.key === 'Enter' ? el.value : '');
    });
  }

  /** Porträts werden als CSS-Regel hinterlegt, damit das HTML klein bleibt. */
  private face(a: Agent): string {
    if (!this.portraits.has(a.id)) {
      this.portraits.add(a.id);
      this.style.sheet?.insertRule(`.pt-${a.id}{background-image:url(${portrait(a)})}`);
    }
    return `<i class="pt pt-${a.id}" style="--c:${CLASSES[a.cls].color}"></i>`;
  }

  /** Eine neue Partie vergibt die Kennungen der Agenten neu: Die alten Porträts gelten nicht mehr. */
  resetPortraits(): void {
    this.portraits.clear();
    const sheet = this.style.sheet;
    while (sheet && sheet.cssRules.length) sheet.deleteRule(0);
    this.cache.clear();
  }

  private set(id: string, html: string): void {
    if (this.cache.get(id) === html) return;
    this.cache.set(id, html);
    const el = this.els[id];
    // Ein Dialog, der nur seinen Inhalt ändert (Auswahl im Aufbau), soll nicht zurückspringen.
    const scroller = id === 'modal' ? el.querySelector<HTMLElement>('.dialog') : null;
    const keep = scroller ? { cls: scroller.className, top: scroller.scrollTop } : null;
    // Wer gerade tippt, tippt nach dem Neuaufbau an derselben Stelle weiter.
    const active = document.activeElement;
    const typing = active instanceof HTMLInputElement && active.dataset.field && el.contains(active)
      ? { field: active.dataset.field, start: active.selectionStart, end: active.selectionEnd }
      : null;
    const hadAuto = el.querySelector('[data-autofocus]') !== null;
    el.innerHTML = html;
    if (keep) {
      const next = el.querySelector<HTMLElement>('.dialog');
      if (next && next.className === keep.cls) {
        next.classList.add('still');
        next.scrollTop = keep.top;
      }
    }
    if (id !== 'top' && id !== 'left' && id !== 'right' && id !== 'log') el.classList.toggle('open', html !== '');
    if (id === 'log') el.scrollTop = el.scrollHeight;
    for (const box of el.querySelectorAll<HTMLElement>('[data-bottom]')) box.scrollTop = box.scrollHeight;
    const input = typing
      ? el.querySelector<HTMLInputElement>(`input[data-field="${typing.field}"]:not([disabled])`)
      : hadAuto ? null : el.querySelector<HTMLInputElement>('input[data-autofocus]');
    if (input) {
      input.focus();
      const end = input.value.length;
      try {
        input.setSelectionRange(Math.min(typing?.start ?? end, end), Math.min(typing?.end ?? end, end));
      } catch {
        // Nicht jedes Feld kennt eine Auswahl.
      }
    }
  }

  render(s: GameState, ui: UiState): void {
    // Texte mit Ortsbezug folgen der Karte, um die es gerade geht: im Aufbau der gewählten, in der Lobby der
    // des Hosts, sonst der Partie. Wechselt sie, wird wie bei einem Sprachwechsel alles neu aufgebaut.
    const lobby = ui.modal === 'lobby' ? ui.mp?.lobby : null;
    const place =
      ui.modal === 'newgame' ? textVariants(ui.setup.map, ui.setup.shuffleHq)
      : lobby ? textVariants(lobby.map, lobby.shuffleHq)
      : textVariants(s.map, s.shuffleHq);
    if (place.join('|') !== getTextVariants().join('|')) {
      setTextVariants(place);
      this.cache.clear();
    }
    // Sprachwechsel: alles neu aufbauen, auch wenn ein Abschnitt zufällig gleich bliebe.
    if (this.lang !== getLang()) {
      this.lang = getLang();
      this.cache.clear();
    }
    this.set('top', this.top(s, ui));
    this.set('left', this.left(s, ui));
    this.set('right', this.right(s, ui));
    this.set('log', this.log(s, ui));
    this.set('hint', this.hint(s, ui));
    const bar = netBar(ui.net, ui.paused, s.result !== null);
    const card = this.eventCard(s, ui);
    this.root.classList.toggle('net', ui.net !== null);
    this.root.classList.toggle('has-netbar', bar !== '');
    this.root.classList.toggle('has-event', card !== '');
    this.set('netbar', bar);
    this.set('netstrip', playersStrip(ui.net, this.stripInfo(s, ui), ui.modal === 'intro' || ui.modal === 'mp' || ui.modal === 'lobby'));
    this.set('chat', chatBox(ui.net, performance.now(), ui.modal !== null || s.result !== null || ui.net?.ended != null));
    this.set('eventcard', card);
    // Kampagne: Zielanzeige über der Karte (im Netz stehen die Ziele in der Spielerleiste).
    this.set('goalbox', goalTracker(s, ui.modal !== null || ui.net !== null));
    this.set('modal', this.modal(s, ui));
  }

  private top(s: GameState, ui: UiState): string {
    const me = ui.localCorp;
    const c = s.corps[me];
    const inc = incomePerDay(s, me);
    const goal = winTargetOf(s, me);
    const knowsResonance = has(c, 'deeplisten') || s.resonance >= 20;
    // Im Netz bittet jeder um Pause; das Tempo bestimmt der Host.
    const fixed = ui.net !== null && !ui.net.canSetSpeed;
    const speedBtn = (arg: string, label: string, active: boolean, title: string) =>
      `<button class="sq${active ? ' on' : ''}" data-act="speed" data-arg="${arg}" title="${attr(fixed && arg !== '0' ? t('ui.net.speedHost') : title)}"${fixed && arg !== '0' ? ' disabled' : ''}>${label}</button>`;
    // Weltlage: ein Segment je Sektor, unsere zuerst.
    // Koop: erst das Bündnis, dann Umkämpftes, dann das Kartell; gezählt wird, was die Seite gemeinsam hält.
    const mates = alliesOf(s, me);
    const order: (FactionId | null)[] = [me, ...mates, null, ...FACTION_IDS.filter((f) => f !== me && !mates.includes(f))];
    const owners = s.sectors.map((sec) => (s.coop ? holderOf(s, sec) : controller(sec))).sort((a, b) => order.indexOf(a) - order.indexOf(b));
    const held = s.coop ? sideSectors(s, me) : controlledCount(s, me);
    const segs = owners
      .map((o, i) => `<i class="${i === goal - 1 ? 'goal' : ''}" style="background:${o ? FACTIONS[o].color : '#263545'}"></i>`)
      .join('');
    const diff = DIFFICULTY_BY_ID[s.difficulty];
    // Im Mehrspieler sinkt das Ziel mit der Zeit: Der Zähler steht neben dem Stand, die Regel im Tooltip.
    const drop = nextTargetDrop(s, me);
    const worldTip = s.scenario
      ? campaignWorldTip(s)
      : s.coop
      ? plain(coopMission(s, me))
      : `${t('ui.top.worldTip', { goal })}${drop ? `${sentenceGap()}${t('ui.top.worldDropTip', { next: drop.target, n: drop.days, ...endgameParams() })}` : ''}`;
    return `
      <div class="brand">DYNA<span>WARRIOR</span></div>
      <div class="chip"${diff ? ` title="${attr(t('ui.top.difficultyTip', { name: diff.name }))}"` : ''}><label>${fmtDate(s.day)}</label><b>${t('ui.top.day', { n: s.day })}</b></div>
      <div class="chip ic money" title="${attr(t('ui.top.creditsTip', { gross: fmt(inc.gross), upkeep: fmt(inc.upkeep) }))}">${ICON.credits}
        <div><label>${t('ui.top.credits')}</label><b class="${c.credits < 0 ? 'bad' : ''}">${fmt(c.credits)}</b>
        <small class="${inc.net < 0 ? 'bad' : 'good'}">${inc.net >= 0 ? '+' : ''}${fmt(inc.net)}</small></div></div>
      <div class="chip ic" title="${attr(t('ui.top.dataTip'))}">${ICON.data}<div><label>${t('ui.top.data')}</label><b>${fmt(c.data)}</b></div></div>
      <div class="chip ic wide${c.heat >= 70 ? ' alert' : ''}" title="${attr(t('ui.top.heatTip', { n: Math.round(c.heat) }))}">${ICON.heat}
        <div><label>${t('ui.top.heat')}</label><div class="meter heat"><i style="width:${c.heat}%"></i><u style="left:70%"></u></div></div></div>
      <div class="chip ic wide res${knowsResonance ? '' : ' off'}" title="${attr(knowsResonance ? t('ui.top.resTip', { n: Math.round(s.resonance) }) : t('ui.top.unknown'))}">${ICON.res}
        <div><label>${knowsResonance ? t('ui.top.res') : '— — —'}</label><div class="meter res"><i style="width:${knowsResonance ? s.resonance : 0}%"></i></div></div></div>
      <div class="chip ic world" title="${attr(worldTip)}">${ICON.globe}
        <div><label>${t('ui.top.world', { n: held, goal })}${drop ? ` · <em class="drop">${t('ui.top.worldDrop', { n: drop.days })}</em>` : ''}</label><div class="segs">${segs}</div></div></div>
      <div class="spacer"></div>
      <div class="btns">
        ${speedBtn('0', ui.paused ? '▶' : '❚❚', ui.paused, t(ui.net ? 'ui.net.pauseTip' : 'ui.top.pause', { key: keyOf('pause') }))}
        ${speedBtn('1', '1×', !ui.paused && ui.speed === 1, t('ui.top.speed1', { key: keyOf('speed1') }))}
        ${speedBtn('2', '2×', !ui.paused && ui.speed === 2, t('ui.top.speed2', { key: keyOf('speed2') }))}
        ${speedBtn('4', '4×', !ui.paused && ui.speed === 4, t('ui.top.speed4', { key: keyOf('speed3') }))}
        <button class="pri" data-act="directives" title="${attr(t('ui.top.directivesTip', { key: keyOf('directives') }))}">${t('ui.top.directives')}</button>
        <button class="sq" data-act="help" title="${attr(t('ui.top.help', { key: keyOf('help') }))}">?</button>
        <button class="sq" data-act="mute" title="${attr(t('ui.top.sound', { key: keyOf('mute') }))}">${ui.muted ? '🔇' : '🔊'}</button>
        <button data-act="menu">${t('ui.top.menu')}</button>
      </div>`;
  }

  private statRow(a: Agent): string {
    return `<div class="stats">${STATS.map(
      (st) => `<span title="${attr(STAT_NAME[st])}"><em>${STAT_LABEL[st]}</em><b>${a.stats[st]}</b><i style="width:${a.stats[st] * 10}%"></i></span>`,
    ).join('')}</div>`;
  }

  /** Klasse und Aktenvermerk in einer Zeile; der Vermerk erklärt sich im Tooltip. */
  private classRow(a: Agent): string {
    const tr = agentTraitById(a.trait);
    const note = tr
      ? `<span class="note ${tr.kind}" title="${fxTip(`${t('mods.ui.trait')} · ${t(`mods.ui.traitKind.${tr.kind}`)}\n${tr.desc}`, describeAgentMods(tr.mods))}">${tr.name}</span>`
      : '';
    return `<div class="cls"><span style="color:${CLASSES[a.cls].color}">${CLASSES[a.cls].name}</span>${note}</div>`;
  }

  private agentCard(s: GameState, a: Agent, selected: boolean): string {
    let status: string;
    let progress = '';
    if (a.status === 'op' && a.op) {
      const moving = a.op.total - a.op.daysLeft < a.op.travel;
      status = t(moving ? 'ui.agents.enRoute' : 'ui.agents.onOp', {
        op: OPS[a.op.op].name,
        sector: sectorName(sectorById(s, a.op.sector)),
      });
      progress = `<div class="meter prog"><i style="width:${(1 - a.op.daysLeft / a.op.total) * 100}%"></i></div><span class="days">${days(a.op.daysLeft)}</span>`;
    } else if (a.status === 'recovering') {
      status = tn('ui.agents.wounded', a.recover);
    } else {
      status = t('ui.agents.ready', { sector: sectorName(sectorById(s, a.location)) });
    }
    const strained = a.strain >= 70;
    return `
      <div class="card agent ${a.status}${selected ? ' sel' : ''}${strained ? ' strained' : ''}" data-act="agent" data-arg="${a.id}">
        ${this.face(a)}
        <div class="body">
          <div class="row"><b>${a.name}</b>${a.op?.joint ? `<span class="note edged joint" title="${attr(t('coop.agent.jointTip', { bonus: Math.round(COOP_JOINT_BONUS * 100) }))}">${t('coop.agent.joint')}</span>` : ''}<span class="lvl" title="${attr(t('ui.agents.level', { n: a.level }))}">${'◆'.repeat(a.level)}</span></div>
          ${this.classRow(a)}
          ${this.statRow(a)}
        </div>
        <div class="foot">
          <div class="meter strain" title="${attr(t('ui.agents.strainTip', { n: Math.round(a.strain) }))}"><i style="width:${Math.min(100, a.strain)}%"></i></div>
          <div class="status"><span title="${attr(status)}">${status}</span>${progress}</div>
        </div>
      </div>`;
  }

  /** Angekündigtes Vorhaben eines KI-Konzerns. */
  private planLine(s: GameState, f: FactionId, me: FactionId): string {
    const plan = s.corps[f].plan;
    if (!plan || !hasKey(`ui.plan.${plan.kind}`)) return '';
    const sec = s.sectors.find((x) => x.id === plan.sectorId);
    if (!sec) return '';
    const text = t(`ui.plan.${plan.kind}`, { sector: sectorName(sec), days: days(plan.daysLeft) });
    return `<div class="plan${plan.victim === me ? ' vs' : ''}" title="${attr(text)}">${text}</div>`;
  }

  private left(s: GameState, ui: UiState): string {
    const me = ui.localCorp;
    const c = s.corps[me];
    const limit = maxAgents(s, me);
    const full = c.agents.length >= limit;
    const recruits = c.recruits
      .map((a) => {
        const cost = recruitCost(s, me, a);
        const off = full || c.credits < cost || !c.alive;
        return `
        <div class="card agent recruit">
          ${this.face(a)}
          <div class="body">
            <div class="row"><b>${a.name}</b><span class="lvl">${'◆'.repeat(a.level)}</span></div>
            ${this.classRow(a)}
            ${this.statRow(a)}
          </div>
          <div class="foot"><button data-act="recruit" data-arg="${a.id}" ${off ? 'disabled' : ''}>${full ? t('ui.recruit.full') : t('ui.recruit.hire', { cost: fmt(cost) })}</button></div>
        </div>`;
      })
      .join('');
    return `
      <h2><span>${t('ui.agents.title')}</span><small>${c.agents.length}/${limit}</small></h2>
      ${c.agents.map((a) => this.agentCard(s, a, ui.selectedAgent === a.id)).join('') || `<p class="hint">${t('ui.agents.none')}</p>`}
      <h2><span>${t('ui.recruit.title')}</span><small>${t('ui.recruit.refresh', { n: 20 - (s.day % 20) })}</small></h2>
      ${recruits || `<p class="hint">${t('ui.recruit.none')}</p>`}`;
  }

  /** Was die Spielerleiste einer Netzpartie aus dem Spielstand braucht: Lauscher, Sektorziel, Schonfrist. */
  private stripInfo(s: GameState, ui: UiState): StripInfo {
    const me = ui.localCorp;
    const lines: StripInfo['lines'] = [];
    // Koop: Stand beider Seiten statt des eigenen Ziels, dazu je Verbündetem Kasse, Hitze und Agenten.
    const coop = coopStrip(s, me);
    lines.push(...(s.scenario ? campaignStrip(s) : coop.lines));
    if (s.mode === 'multi' && !s.coop && !s.result) {
      const goal = winTargetOf(s, me);
      const drop = nextTargetDrop(s, me);
      lines.push({
        text: drop ? t('ui.net.strip.targetDrop', { goal, next: drop.target, n: drop.days }) : t('ui.net.strip.target', { goal }),
        tip: `${t('ui.top.worldTip', { goal })}${drop ? `${sentenceGap()}${t('ui.top.worldDropTip', { next: drop.target, n: drop.days, ...endgameParams() })}` : ''}`,
        tone: drop && drop.days <= 30 ? 'gold' : '',
      });
      const charter = charterDaysLeft(s);
      if (charter > 0) lines.push({ text: t('ui.net.strip.charter', { n: charter }), tip: t('ui.net.strip.charterTip', { n: charter, ...endgameParams() }), tone: 'gold' });
    }
    return { listeners: FACTION_IDS.filter((f) => isListener(s, f)), listenerTip: listenerTip(), lines, extra: coop.extra };
  }

  /** Doktrin, Auflagen und Weltlagen der laufenden Partie als kleine Marken mit Tooltip. */
  private charter(s: GameState, me: FactionId): string {
    const doc = doctrineById(s.corps[me].doctrine);
    const pills: string[] = [];
    if (doc) pills.push(`<span class="pill doc" title="${fxTip(`${t('mods.ui.doctrine')}\n${doc.tagline}`, describeMods(doc.mods))}">${doc.name}</span>`);
    for (const m of knownMandates(s.mandates)) {
      pills.push(`<span class="pill bad" title="${fxTip(`${t('mods.ui.mandates')} · ${t('mods.ui.scoreBonus', { v: scoreBonusText(m.scoreBonus) })}\n${m.desc}`, describeMods(m.mods))}">${m.name}</span>`);
    }
    for (const c of knownConditions(s.conditions)) {
      pills.push(`<span class="pill ${c.tone}" title="${fxTip(`${t('mods.ui.conditions')} · ${t(`mods.ui.tone.${c.tone}`)}\n${c.desc}`, describeMods(c.mods))}">${c.name}</span>`);
    }
    const deadline = worldMods(s).deadlineDay;
    const left = deadline === null ? '' : `<p class="hint bad">${t('legacy.ending.deadline.warn', { n: Math.max(0, deadline - s.day) })}</p>`;
    return pills.length ? `<h2><span>${t('ui.overview.charter')}</span></h2><div class="pills">${pills.join('')}</div>${left}` : left;
  }

  private right(s: GameState, ui: UiState): string {
    const me = ui.localCorp;
    const c = s.corps[me];
    if (!ui.selectedSector) {
      const diff = DIFFICULTY_BY_ID[s.difficulty];
      const goal = winTargetOf(s, me);
      const multi = s.mode === 'multi';
      const drop = nextTargetDrop(s, me);
      const charter = charterDaysLeft(s);
      const rows = [me, ...FACTION_IDS.filter((f) => f !== me)].map((f) => {
        const corp = s.corps[f];
        const dead = !corp.alive;
        const truce = f !== me && corp.alive && corp.control === 'ai' && corp.truce[me] > 0;
        const plan = dead || f === me || corp.control !== 'ai' ? '' : this.planLine(s, f, me);
        const n = controlledCount(s, f);
        const total = s.sectors.reduce((sum, sec) => sum + sec.influence[f], 0) / s.sectors.length;
        const who = f === me ? 'you' : corp.control === 'human' ? 'human' : 'ai';
        const gone = corp.fate?.kind === 'bankrupt' ? t('ui.overview.liquidated') : t('ui.overview.absorbed');
        // Mehrspieler: Die Resonanz gehört allen, also sieht jeder, wer sie nährt – und wer als Lauscher gilt.
        const listener = isListener(s, f);
        const share = Math.round(resonanceShare(s, f) * 100);
        const fed = (Math.round(Math.max(0, corp.fed ?? 0) * 10) / 10).toLocaleString(getLang());
        const under = multi && !dead
          ? `<div class="under${listener ? ' on' : ''}" title="${attr(t('ui.overview.undertoneTip', { name: FACTIONS[f].name, n: fed, pct: share, fed: LISTENER_FED }))}">
              <span>${t('ui.overview.undertone')}</span><i><u style="width:${share}%"></u></i><b>${share} %</b></div>`
          : '';
        return `
          <div class="card faction${dead ? ' dead' : ''}" style="--c:${FACTIONS[f].color}">
            <div class="row"><b style="color:${FACTIONS[f].color}">${FACTIONS[f].name}</b>
              <span class="tag">${listener ? `<em class="who listener" title="${attr(listenerTip())}">${t('ui.overview.listener')}</em>` : ''}<em class="who ${who}">${whoLabel(ui, f, who)}</em>${dead ? gone : tn('ui.overview.sectors', n)}</span></div>
            <div class="meter" title="${attr(t('ui.overview.shareTip'))}"><i style="width:${total}%;background:${FACTIONS[f].color}"></i></div>${under}
            <div class="motto">${t('ui.overview.motto', { text: FACTIONS[f].motto })}${truce ? ` · ${t('ui.overview.truce', { n: corp.truce[me] })}` : ''}</div>${coopCardInfo(s, me, f)}${plan}
          </div>`;
      }).join('');
      return `
        <h2><span>${t('ui.overview.title')}</span></h2>${rows}
        ${this.charter(s, me)}
        <h2><span>${t('ui.overview.mission')}</span>${diff ? `<small title="${attr(diff.desc)}">${t('ui.overview.difficulty', { name: diff.name })}</small>` : ''}</h2>
        ${s.scenario ? campaignMission(s) : s.coop ? coopMission(s, me) : `<p class="hint">${t('ui.overview.goal1', { goal, total: s.sectors.length })}</p>
        ${drop ? `<p class="hint">${t(s.day < ENDGAME_DAY ? 'ui.overview.goalDropFirst' : 'ui.overview.goalDrop', { next: drop.target, n: drop.days, ...endgameParams() })}</p>` : ''}
        <p class="hint">${t('ui.overview.goal2', { limit: ABSORB_SHARE })}</p>
        ${charter > 0 ? `<p class="hint gold">${t('ui.overview.charterLeft', { n: charter })}</p>` : ''}`}`;
    }
    const sec = sectorById(s, ui.selectedSector);
    const owner = controller(sec);
    const rows = FACTION_IDS.filter((f) => sec.influence[f] >= 0.5)
      .map((f) => `<div class="tr"><span style="color:${FACTIONS[f].color}">${FACTIONS[f].name}</span><b>${Math.round(sec.influence[f])} %</b></div>`)
      .join('');
    const agent = c.agents.find((a) => a.id === ui.selectedAgent);
    const blockedByCharter = t('game.blocked.charter', { n: HQ_CHARTER_DAYS });
    let ops: string;
    if (!agent) {
      ops = `<h2><span>${t('ui.ops.title')}</span></h2><p class="hint big">${t('ui.ops.pickAgent')}</p>`;
    } else {
      const offered = OP_IDS.filter((id) => opAvailable(s, id) && (!OPS[id].requires || has(c, OPS[id].requires!)));
      // Bis zu sechs Operationen haben Platz für zwei Zeilen Beschreibung; darüber wird es einzeilig.
      ops =
        `<h2><span>${t('ui.ops.title')}</span><small>${agent.name}</small></h2><div class="ops${offered.length <= 6 ? ' roomy' : ''}">` +
        offered
          .map((id) => {
            const def = OPS[id];
            const why = opBlocked(s, me, agent, id, sec);
            const chance = Math.round(opChance(s, me, agent, id, sec) * 100);
            const dur = opDuration(s, me, agent, id, sec);
            const cost = opCost(s, me, id, sec);
            const meta = cost ? tn('ui.ops.metaCost', dur, { cost: fmt(cost) }) : tn('ui.ops.meta', dur);
            const stat = `${STAT_NAME[def.stat]} ${agent.stats[def.stat]}`;
            // Die ganze Erklärung steht im Tooltip; die Schaltfläche selbst bleibt zweizeilig.
            const tip = [def.desc];
            if (id === 'dampen') tip.push(t('ui.ops.dampenTip', { still: DAMPEN_STILL, res: (DAMPEN_STILL * DAMPEN_RESONANCE).toLocaleString(getLang(), { maximumFractionDigits: 1 }), influence: DAMPEN_INFLUENCE }));
            if (id === 'attune' && s.mode === 'multi') tip.push(t('ui.ops.attuneTip', { fed: LISTENER_FED, bonus: LISTENER_EXPOSED }));
            tip.push(`${stat} · ${meta}`);
            if (why) tip.push(why === blockedByCharter ? t('ui.ops.charterTip', { n: charterDaysLeft(s), charter: HQ_CHARTER_DAYS }) : why);
            return `
            <button class="op${id === 'attune' ? ' omen' : ''}" data-act="op" data-arg="${id}" title="${attr(tip.join('\n'))}" ${why ? 'disabled' : ''}>
              <span class="ico">${OP_ICON[id]}</span>
              <span class="mid"><span class="n"><span>${def.name}</span><small>${meta}</small></span>
                <span class="d">${why ? `<em>${why}</em>` : `<b>${STAT_LABEL[def.stat]} ${agent.stats[def.stat]}</b> ${def.desc}`}</span></span>
              <span class="pc ${chanceClass(chance)}">${chance}<small>%</small></span>
            </button>`;
          })
          .join('') +
        '</div>';
    }
    const fact = (key: string, cls = ''): string => {
      const text = t(key);
      return `<label${cls ? ` class="${cls}"` : ''} title="${attr(text)}">${text}</label>`;
    };
    // Eine fremde Absicherung wirkt wie Bewachung: Sie erschwert unsere Angriffe.
    // Im Koop zählt die Seite: Die Absicherung eines Verbündeten schützt auch uns.
    const foreign = (by: FactionId | null): boolean => by !== null && !sameSide(s, by, me);
    const guard = Math.max(sec.bulwark > 0 && (s.coop ? foreign(sec.bulwarkBy) : sec.bulwarkBy !== me) ? sec.bulwark : 0, sec.shield > 0 && foreign(sec.shieldBy) ? sec.shield : 0);
    const shield = sec.shield > 0 && !foreign(sec.shieldBy) ? sec.shield : 0;
    const jointOwner = owner ? null : coopJointOwner(s, sec);
    return `
      <h2 class="sec"><span>${sectorName(sec)}</span><button class="x" data-act="deselect" title="${attr(t('ui.sector.close'))}">×</button></h2>
      <div class="owner" style="--c:${owner ? FACTIONS[owner].color : (jointOwner?.color ?? '#6c8298')}">
        ${owner ? FACTIONS[owner].name : (jointOwner?.text ?? t('ui.sector.contested'))}${sec.hq ? `<span>${t('ui.sector.hq')}</span>` : ''}${owner && isListener(s, owner) ? `<span class="lst" title="${attr(listenerTip())}">${t('ui.overview.listener')}</span>` : ''}</div>
      ${owner && isListener(s, owner) ? `<p class="hint weird">${t(owner === me ? 'ui.sector.listenerOwn' : 'ui.sector.listener', { bonus: LISTENER_EXPOSED })}</p>` : ''}
      ${charterShields(s, me, sec) ? `<p class="hint gold">${t('ui.sector.charter', { n: charterDaysLeft(s) })}</p>` : sec.hq === me && charterDaysLeft(s) > 0 ? `<p class="hint gold">${t('ui.sector.charterOwn', { n: charterDaysLeft(s) })}</p>` : ''}
      ${sec.trait ? `<div class="trait"><b>${TRAITS[sec.trait].name}</b> ${TRAITS[sec.trait].desc}</div>` : ''}
      ${influenceBar(sec)}${rows || `<p class="hint">${t('ui.sector.noInfluence')}</p>`}
      <div class="facts">
        <div>${fact('ui.sector.wealth')}<b>${sec.wealth}</b></div>
        <div>${fact('ui.sector.security')}<b>${sec.security}</b></div>
        <div>${fact('ui.sector.unrest')}<b class="${sec.unrest >= 40 ? 'bad' : ''}">${Math.round(sec.unrest)}</b></div>
        <div>${fact('ui.sector.yield')}<b>${fmt(sectorIncome(s, me, sec))}</b></div>
        ${shield > 0 ? `<div>${fact('ui.sector.shield')}<b>${days(shield)}</b></div>` : ''}
        ${guard > 0 ? `<div class="guard">${fact('ui.sector.guarded')}<b>${days(guard)}</b></div>` : ''}
        ${sec.stillness > 0 ? `<div>${fact('ui.sector.stillness', 'weird')}<b class="weird">${Math.round(sec.stillness)}</b></div>` : ''}
      </div>
      ${coopSectorBlock(s, me, sec, this.nameOf(ui))}
      ${ops}`;
  }

  /** Koop: der Name des Spielers hinter einem Konzern (maskiert), sonst das Kürzel des Konzerns. */
  private nameOf(ui: UiState): NameOf {
    return (f) => {
      const player = ui.net?.players.find((p) => p.corp === f);
      return player ? escapeHtml(player.name) : FACTIONS[f].short;
    };
  }

  private log(s: GameState, ui: UiState): string {
    return s.log
      .filter((e) => logVisible(e, ui.localCorp))
      .slice(-40)
      .map((e) => `<div class="${e.kind}"><time>${fmtDate(e.day, true)}</time>${logText(e)}</div>`)
      .join('');
  }

  /** Führt neue Spieler durch die ersten Züge. */
  private hint(s: GameState, ui: UiState): string {
    const c = s.corps[ui.localCorp];
    if (ui.modal || s.result) return '';
    // Ausgeschieden, während die anderen weiterspielen.
    if (!c.alive) return coopFallenHint(s, ui.localCorp) ?? t('ui.hint.spectating');
    if (c.pendingEvent || c.stats.opsOk + c.stats.opsFail >= 3) return '';
    const busy = c.agents.every((a) => a.status !== 'idle');
    if (busy) {
      if (!ui.ownsClock) return '';
      return ui.paused
        ? t('ui.hint.space', { key: keyOf('pause') })
        : t('ui.hint.busy', { fast: keyOf('speed2'), faster: keyOf('speed3') });
    }
    const agent = c.agents.find((a) => a.id === ui.selectedAgent);
    if (!agent || agent.status !== 'idle') return t('ui.hint.pickAgent');
    if (!ui.selectedSector) return t('ui.hint.pickSector');
    return t('ui.hint.startOp');
  }

  // ---------------------------------------------------------------- Dialoge

  private introModal(s: GameState, ui: UiState): string {
    // Was „Fortsetzen“ lädt: Konzern, Tag und Kapitel oder Karte des laufenden Standes.
    const chapter = chapterOf(s);
    const resume = `${FACTIONS[ui.localCorp].short} · ${t('ui.top.day', { n: s.day })} · ${chapter ? t(`campaign.ch.${chapter.id}.title`) : s.daily ? t('legacy.ui.daily') : mapOf(s.map).name}`;
    const langs = LANGS.length > 1
      ? `<div class="langs" title="${attr(t('ui.intro.language'))}">${LANGS.map(
          (l) => `<button class="${l.code === getLang() ? 'on' : ''}" data-act="lang" data-arg="${l.code}" lang="${l.code}">${l.name}</button>`,
        ).join('')}</div>`
      : '';
    return `
      <div class="title">
        <div class="logo" data-text="DYNAWARRIOR">DYNA<span>WARRIOR</span></div>
        <p class="sub">${t('ui.intro.sub')}</p>
        <p class="lead">${t('ui.intro.lead')}</p>
        <p class="lead dim">${t('ui.intro.dim')}</p>
        <div class="choices main">
          ${ui.hasSave ? `<button class="pri" data-act="continue">${t('ui.intro.continue')}<small>${resume}</small></button>` : ''}
          <button class="${ui.hasSave ? '' : 'pri'}" data-act="camp-open">${t('campaign.menu')}</button>
          <button data-act="new">${t('ui.intro.free')}</button>
          <button data-act="mp">${t('ui.intro.multiplayer')}</button>
        </div>
        <div class="choices sub">
          <button data-act="saves">${t('ui.pause.load')}</button>
          <button data-act="profile">${t('legacy.ui.archive')}</button>
          <button data-act="help">${t('ui.intro.how')}</button>
          <button data-act="settings">${t('ui.set.title')}</button>
          ${gameWindow.desktop ? `<button data-act="quit">${t('ui.intro.quit')}</button>` : ''}
        </div>
        ${langs}
      </div>`;
  }

  /** Karte einer Doktrin oder Auflage im Aufbau: wählbar, gewählt oder noch zu erwerben. */
  private unlockFoot(profile: Profile, id: string, cost: number): string {
    if (isUnlocked(profile, id)) return '';
    return profile.points >= cost
      ? `<button class="buy" data-act="unlock" data-arg="${id}">${t('legacy.ui.unlock', { cost })}</button>`
      : `<small class="lock">${ICON.lock}${t('legacy.ui.locked', { cost })}</small>`;
  }

  private newGameModal(ui: UiState): string {
    const p = ui.profile;
    const pick = ui.setup;
    const chosen = mapOf(pick.map);
    // Die Sätze zur Ausgangslage (FACTIONS.style) beschreiben die angestammten Plätze der Weltkarte.
    const seatLine = (f: FactionId): string =>
      pick.shuffleHq
        ? t('ui.newgame.seatRandom')
        : chosen.id === DEFAULT_MAP
          ? FACTIONS[f].style
          : t('ui.newgame.seatAt', { hq: sectorName({ id: chosen.seats[f].sector }) });
    const corps = FACTION_IDS.map(
      (f) => `
        <div class="pick corp${f === pick.corp ? ' sel' : ''}" data-act="pick-corp" data-arg="${f}" style="--c:${FACTIONS[f].color}">
          <b style="color:${FACTIONS[f].color}">${FACTIONS[f].name}</b>
          <em>${t('ui.overview.motto', { text: FACTIONS[f].motto })}</em>
          <span>${seatLine(f)}</span>
        </div>`,
    ).join('');
    const maps =
      MAPS.map(
        (m) => `
        <div class="pick map${m.id === chosen.id ? ' sel' : ''}" data-act="pick-map" data-arg="${m.id}" title="${attr(m.desc)}">
          ${mapPreview(m.id, pick.shuffleHq)}
          <div><b>${m.name}</b><span>${m.desc}</span><small>${t('ui.newgame.mapFacts', { n: m.sectors.length, goal: m.winSectors })}</small></div>
        </div>`,
      ).join('') +
      `
        <div class="pick map toggle${pick.shuffleHq ? ' sel' : ''}" data-act="pick-shuffle" title="${attr(t('ui.newgame.shuffleDesc'))}">
          <div><b>${t('ui.newgame.shuffle')}</b><span>${t('ui.newgame.shuffleDesc')}</span></div>
        </div>`;
    const diffs = DIFFICULTIES.map(
      (d) => `
        <div class="pick diff${d.id === pick.difficulty ? ' sel' : ''}" data-act="pick-diff" data-arg="${d.id}" title="${attr(d.desc)}">
          <b>${d.name}</b>
          <span>${d.desc}</span>
          <small>${t('ui.newgame.credits', { n: fmt(d.credits) })}</small>
        </div>`,
    ).join('');
    const doctrines = DOCTRINES.map((d) => {
      const open = isUnlocked(p, d.id);
      return `
        <div class="pick doctrine${d.id === pick.doctrine ? ' sel' : ''}${open ? '' : ' locked'}" data-act="pick-doctrine" data-arg="${d.id}"${open ? '' : ' disabled'} title="${attr(d.desc)}">
          <b>${d.name}</b>
          <em>${d.tagline}</em>
          ${fxList(describeMods(d.mods)) || `<span>${t('mods.ui.noEffects')}</span>`}
          ${this.unlockFoot(p, d.id, d.unlockCost)}
        </div>`;
    }).join('');
    const mandates = MANDATES.map((m) => {
      const open = isUnlocked(p, m.id);
      const on = pick.mandates.includes(m.id);
      return `
        <div class="pick mandate${on ? ' sel' : ''}${open ? '' : ' locked'}" data-act="pick-mandate" data-arg="${m.id}"${open ? '' : ' disabled'} title="${fxTip(m.desc, describeMods(m.mods))}">
          <b>${m.name}</b><small>${t('mods.ui.scoreBonus', { v: scoreBonusText(m.scoreBonus) })}</small>
          ${this.unlockFoot(p, m.id, m.unlockCost)}
        </div>`;
    }).join('');
    const bonus = mandateBonus(pick.mandates);
    const today = p.dailies[dailyKey()];
    const dailyTip = `${t('legacy.ui.dailyDesc')}\n${t('ui.newgame.dailyMap', { map: mapOf(dailyMap()).name })}\n${today ? t('legacy.ui.dailyBest', { n: fmt(today.score) }) : t('legacy.ui.dailyNone')}`;
    return `
      <div class="dialog setup">
        <h1>${t('ui.newgame.title')}</h1>
        <h2><span>${t('ui.newgame.map')}</span><small>${t('ui.newgame.mapHint')}</small></h2>
        <div class="picks maps">${maps}</div>
        <div class="setup-cols">
          <div>
            <h2><span>${t('ui.newgame.corp')}</span><small>${t('ui.newgame.corpHint')}</small></h2>
            <div class="picks c2">${corps}</div>
            <h2><span>${t('ui.newgame.difficulty')}</span><small>${t('ui.newgame.pick')}</small></h2>
            <div class="picks c3">${diffs}</div>
            <h2><span>${t('mods.ui.mandates')}</span><small title="${attr(t('mods.ui.mandatesHint'))}">${bonus > 0 ? t('ui.newgame.multiplier', { v: (1 + bonus).toLocaleString(getLang(), { minimumFractionDigits: 2, maximumFractionDigits: 2 }) }) : t('mods.ui.mandatesHint')}</small></h2>
            <div class="picks c3 tight">${mandates}</div>
          </div>
          <div>
            <h2><span>${t('mods.ui.doctrine')}</span><small>${t('mods.ui.doctrinePick')}</small></h2>
            <div class="picks c3">${doctrines}</div>
          </div>
        </div>
        <div class="choices foot">
          <button data-act="back">${t('ui.newgame.back')}</button>
          <span class="purse" title="${attr(t('legacy.ui.pointsDesc'))}">${t('legacy.ui.pointsBalance', { n: fmt(p.points) })}</span>
          <span class="spacer"></span>
          <button data-act="daily" title="${attr(dailyTip)}">${t('legacy.ui.daily')}</button>
          <button class="pri" data-act="start">${t('ui.newgame.start')}</button>
        </div>
      </div>`;
  }

  /** Eröffnung: womit diese Partie gespielt wird, einschließlich der ausgewürfelten Weltlagen. */
  private briefingModal(s: GameState, ui: UiState): string {
    const me = ui.localCorp;
    const diff = DIFFICULTY_BY_ID[s.difficulty];
    const doc = doctrineById(s.corps[me].doctrine);
    const block = (kicker: string, name: string, desc: string, lines: readonly EffectLine[], cls = ''): string => `
      <div class="card brief ${cls}">
        <div class="kicker">${kicker}</div>
        <b>${name}</b>
        <p>${desc}</p>
        ${fxList(lines)}
      </div>`;
    const mandates = knownMandates(s.mandates)
      .map((m) => block(`${t('mods.ui.mandates')} · ${t('mods.ui.scoreBonus', { v: scoreBonusText(m.scoreBonus) })}`, m.name, m.desc, describeMods(m.mods), 'bad'))
      .join('');
    const conditions = knownConditions(s.conditions)
      .map((c) => block(`${t('mods.ui.conditions')} · ${t(`mods.ui.tone.${c.tone}`)}`, c.name, c.desc, describeMods(c.mods), c.tone))
      .join('');
    return `
      <div class="dialog wide briefing">
        <div class="kicker">${s.daily ? `${t('legacy.ui.daily')} · ${s.daily}` : t('ui.briefing.kicker')}</div>
        <h1 style="color:${FACTIONS[me].color}">${FACTIONS[me].name}</h1>
        <p class="keys">${t('ui.briefing.map', { map: mapOf(s.map).name })} · ${t('ui.briefing.lead', { hq: sectorName({ id: s.hq[me] }), difficulty: diff?.name ?? s.difficulty, goal: winTargetOf(s, me) })}</p>
        <div class="grid">
          ${doc ? block(t('mods.ui.doctrine'), doc.name, doc.desc, describeMods(doc.mods), 'doc') : ''}
          ${conditions}
          ${mandates}
        </div>
        ${s.coop ? coopBriefing(s, me, this.nameOf(ui)) : s.mode === 'multi' ? `<p class="keys">${t('ui.briefing.multi', endgameParams())}</p>` : ''}
        <p class="keys">${t('mods.ui.conditionsHint')}${ui.net ? `${sentenceGap()}${t('ui.net.briefing', { key: keyOf('pause') })}` : ''}</p>
        <div class="choices"><button class="pri" data-act="close">${t('ui.briefing.begin')}</button></div>
      </div>`;
  }

  private helpModal(s: GameState, ui: UiState): string {
    const goal = winTargetOf(s, ui.localCorp);
    // Im Mehrspieler kommen die Regeln dazu, die nur dort gelten: sinkendes Ziel, Schonfrist, Lauscher, Dämpfung.
    const keys = ['goal', 'agents', 'decay', 'heat', 'rivals', 'directives', ...(s.coop ? ['undertone'] : s.mode === 'multi' ? ['multi', 'undertone'] : [])];
    const params = { goal, total: s.sectors.length, limit: ABSORB_SHARE, fed: LISTENER_FED, bonus: LISTENER_EXPOSED, ...endgameParams() };
    // Kampagne: An die Stelle des Sektorziels treten die Ziele des Kapitels; vom Koop bleiben die Werkzeuge des Bündnisses.
    const own = s.scenario ? campaignHelp(s) : '';
    const allies = !s.coop ? '' : s.scenario ? `${coopHelp(s, ui.localCorp).split('</div>')[1] ?? ''}</div>` : coopHelp(s, ui.localCorp);
    const sections = own + keys.filter((k) => !(s.scenario && (k === 'goal' || k === 'multi'))).map((k) => `<div><h3>${t(`ui.help.${k}.h`)}</h3><p>${t(`ui.help.${k}.p`, params)}</p></div>`).join('') + allies;
    return `
      <div class="dialog wide">
        <h1>${t('ui.help.title')} <button class="x" data-act="close">×</button></h1>
        <div class="help">${sections}</div>
        <p class="keys">${keysLine()}</p>
      </div>`;
  }

  /** Firmenarchiv: Firmenwert, Vermerke, Freischaltungen, frühere Partien. */
  private profileModal(ui: UiState): string {
    const p = ui.profile;
    // Solo- und Koop-Vermerke stehen im selben Archiv.
    const all = [...ACHIEVEMENTS, ...COOP_ACHIEVEMENTS, ...CAMPAIGN_ACHIEVEMENTS];
    const earned = all.filter((a) => Object.hasOwn(p.achievements, a.id)).length;
    const today = p.dailies[dailyKey()];
    const record = all.map((a) => {
      const text = achievementText(a, p);
      const when = text.earned ? new Date(p.achievements[a.id]).toLocaleDateString(getLang()) : '';
      return `
        <div class="card ach${text.earned ? ' earned' : ''}${a.hidden && !text.earned ? ' hidden' : ''}" title="${attr(when)}">
          <div class="row"><b>${text.name}</b><span class="tag${text.earned ? ' on' : ''}">${t('legacy.ui.recordReward', { n: a.points })}</span></div>
          <p>${text.desc}</p>
        </div>`;
    }).join('');
    const shopCard = (id: string, kicker: string, name: string, tip: string, cost: number): string => {
      const open = isUnlocked(p, id);
      return `
        <div class="card shop${open ? ' earned' : ''}" title="${tip}">
          <div class="row"><b>${name}</b><span class="tag${open ? ' on' : ''}">${open ? t('ui.profile.owned') : kicker}</span></div>
          ${this.unlockFoot(p, id, cost)}
        </div>`;
    };
    const shop =
      DOCTRINES.filter((d) => d.unlockCost > 0).map((d) => shopCard(d.id, t('mods.ui.doctrine'), d.name, fxTip(d.desc, describeMods(d.mods)), d.unlockCost)).join('') +
      MANDATES.filter((m) => m.unlockCost > 0).map((m) => shopCard(m.id, t('mods.ui.mandates'), m.name, fxTip(m.desc, describeMods(m.mods)), m.unlockCost)).join('');
    const history = [...p.history].reverse().map((r) => {
      const line = t('legacy.ui.historyLine', {
        doctrine: doctrineById(r.doctrine)?.name ?? r.doctrine,
        ending: t(`legacy.ending.${r.ending}.name`),
        day: r.day,
        score: fmt(r.score),
      });
      // Karte und Modus der Partie; Stände aus der Zeit vor den Karten nennen keine.
      const map = isMapId(r.map) ? ` · ${mapOf(r.map).name}` : '';
      return `<div class="tr run ${r.ending === 'dominion' ? 'won' : ''}"><span><time>${new Date(r.date).toLocaleDateString(getLang())}</time>${line}${map}${r.daily ? ` · ${t('legacy.ui.daily')}` : ''}${r.coop ? ` · ${t('coop.history.tag')}` : ''}</span><b>${RANKS[r.rank]?.name ?? ''}</b></div>`;
    }).join('');
    // Die Kampagne zählt nicht zu den Partien oben; ihr Stand steht in einer eigenen Zeile.
    const done = CHAPTERS.filter((c) => p.campaign?.chapters[c.id]).length;
    const camp = p.campaign && (done > 0 || p.campaign.endings.length > 0)
      ? `<p class="keys camp-line"><b>${t('campaign.menu')}</b> · ${t('campaign.ui.progress', { done, total: CHAPTERS.length, stars: starsTotal(p.campaign) })}${p.campaign.endings.length ? ` · ${t('campaign.ui.endings', { n: p.campaign.endings.length, total: ENDING_IDS.length })}` : ''}</p>`
      : '';
    return `
      <div class="dialog wide profile">
        <h1>${t('legacy.ui.archive')} <button class="x" data-act="close">×</button></h1>
        <div class="tally">
          <div title="${attr(t('legacy.ui.pointsDesc'))}"><b class="gold">${fmt(p.points)}</b><label>${t('legacy.ui.points')}</label></div>
          <div><b>${fmt(p.bestScore)}</b><label>${t('ui.profile.best')}</label></div>
          <div><b>${p.runs}</b><label>${t('ui.profile.runs')}</label></div>
          <div><b>${p.wins}</b><label>${t('ui.profile.wins')}</label></div>
          <div><b>${earned}/${all.length}</b><label>${t('legacy.ui.record')}</label></div>
          <div title="${attr(t('legacy.ui.dailyDesc'))}"><b>${today ? fmt(today.score) : '—'}</b><label>${t('ui.profile.daily')}</label></div>
        </div>
        ${camp}
        <h2><span>${t('legacy.ui.history')}</span></h2>
        ${history ? `<div class="runs">${history}</div>` : `<p class="hint">${t('legacy.ui.historyEmpty')}</p>`}
        <h2><span>${t('ui.profile.unlocks')}</span><small>${t('legacy.ui.pointsBalance', { n: fmt(p.points) })}</small></h2>
        <div class="grid g4">${shop}</div>
        <h2><span>${t('legacy.ui.record')}</span><small>${t('legacy.ui.recordCount', { n: earned, total: all.length })}</small></h2>
        <div class="grid g3">${record}</div>
      </div>`;
  }

  /** Schlusswertung einer Solopartie: Zeilen, Summe, Einstufung, Firmenwert, neue Vermerke. */
  private scoreBlock(score: ScoreResult, finish: FinishResult | null): string {
    const lines = score.breakdown
      .map((l) => {
        const value = l.kind === 'mult'
          ? `×${l.value.toLocaleString(getLang(), { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
          : `+${fmt(l.value)}`;
        return `<div class="tr${l.kind === 'mult' ? ' mult' : ''}"><span>${t(l.label)}</span><b>${value}</b></div>`;
      })
      .join('');
    const rank = RANKS[score.rank];
    const news = finish
      ? finish.newAchievements
          .map((id) => achievementById(id) ?? coopAchievementById(id))
          .filter((a) => a !== undefined)
          .map((a) => `<div class="tr new" title="${attr(a.desc)}"><span>${t('legacy.ui.recordNew', { name: a.name })}</span><b class="gold">${t('legacy.ui.recordReward', { n: a.points })}</b></div>`)
          .join('')
      : '';
    const names = finish ? finish.newlyAffordable.map((id) => doctrineById(id)?.name ?? mandateById(id)?.name).filter(Boolean) : [];
    const afford = names.length ? `<div class="tr afford"><span>${t('legacy.ui.affordable', { name: listJoin(names as string[]) })}</span></div>` : '';
    return `
      <div class="score">
        <div class="kicker">${t('legacy.ui.score')}</div>
        ${lines}
        <div class="tr total"><span>${t('legacy.ui.rank')}${colon()}<b>${rank.name}</b></span><b>${fmt(score.score)}</b></div>
        <p class="rank">${rank.desc}</p>
        ${finish ? `<div class="tr gain"><span>${t('legacy.ui.pointsEarned', { n: fmt(finish.pointsEarned) })}</span><b class="gold">${t('legacy.ui.pointsBalance', { n: fmt(finish.profile.points) })}</b></div>` : ''}
        ${news || afford ? `<div class="news">${news}${afford}</div>` : ''}
      </div>`;
  }

  private endModal(s: GameState, ui: UiState): string {
    const me = ui.localCorp;
    const c = s.corps[me];
    const r = s.result!;
    const o: Outcome = outcomeOf(s, me) ?? 'takeover';
    const goal = winTargetOf(s, me);
    const names = { ...selfNames(s, me), goal, winner: r.winner ? FACTIONS[r.winner].name : '' };
    // Welche Erzählung passt: Sieg als Letzter, Niederlage gegen das Dominion eines anderen, Frist.
    let title = t(`ui.outcome.${o}.title`);
    let text = t(`ui.outcome.${o}.text`, names);
    if (o === 'dominion' && r.reason === 'laststanding') text = t('ui.outcome.laststanding.text', names);
    else if (o === 'takeover' && !c.fate && r.reason === 'dominion') {
      title = t('ui.outcome.outpaced.title');
      text = t('ui.outcome.outpaced.text', names);
    } else if (o === 'deadline') {
      title = t('legacy.ending.deadline.title');
      text = t('legacy.ending.deadline.text', names);
    }
    const extra = o === 'dominion' && s.resonance >= 50 ? `<p>${t('ui.outcome.dominion.quiet')}</p>` : '';
    const solo = s.mode === 'solo';
    let side = '';
    let tone = OUTCOME_TONE[o];
    // Koop: Der Beitrag je Spieler steht links unter der Bilanz, die eigene Wertung rechts.
    let below = '';
    if (s.coop) {
      // Koop: ein gemeinsames Ergebnis, der Beitrag jedes Spielers und die eigene Wertung fürs Firmenarchiv.
      const end = coopEnding(s, me);
      title = end.title;
      text = end.text;
      tone = end.tone;
      below = coopContributions(s, me, this.nameOf(ui));
      side = s.humans.includes(me) ? this.scoreBlock(ui.finish?.score ?? scoreCoopRun(s, me), ui.finish) : '';
    } else if (solo) {
      // Ohne frisches Ergebnis steht die Partie schon im Archiv (Neustart, oder ein älterer Stand wurde zu Ende gespielt).
      side = `<div>${this.scoreBlock(ui.finish?.score ?? scoreRun(s, setupOf(s)), ui.finish)}${ui.finish ? '' : `<p class="keys">${t('ui.saves.scoredOnce')}</p>`}</div>`;
    } else {
      const rows = r.placements
        .map((f, i) => {
          const corp = s.corps[f];
          const who = f === me ? 'you' : s.humans.includes(f) ? 'human' : 'ai';
          const state = corp.alive ? tn('ui.overview.sectors', controlledCount(s, f)) : corp.fate?.kind === 'bankrupt' ? t('ui.overview.liquidated') : t('ui.overview.absorbed');
          return `<div class="tr place"><span>${i + 1}. <b style="color:${FACTIONS[f].color}">${FACTIONS[f].name}</b> <em class="who ${who}">${whoLabel(ui, f, who)}</em></span><b>${state}</b></div>`;
        })
        .join('');
      side = `
        <div class="score">
          <div class="kicker">${t('ui.outcome.placements')}</div>
          <div class="tr total"><span>${r.winner ? t('ui.outcome.winner', { name: FACTIONS[r.winner].name }) : t('ui.outcome.noWinner')}</span></div>
          ${rows}
        </div>`;
    }
    // Eine Netzpartie führt zurück in die Lobby oder hinaus, nie still in ein Einzelspiel.
    const foot = ui.net
      ? netEndFoot(ui.net, s.coop ? 'coop.end.note' : undefined)
      : `${solo ? '' : `<p class="keys">${t('ui.net.end.note')}</p>`}
        <div class="choices">
          <button class="pri" data-act="new">${t('ui.intro.new')}</button>
          <button data-act="profile">${t('legacy.ui.archive')}</button>
          <button data-act="menu">${t('ui.top.menu')}</button>
        </div>`;
    return `
      <div class="dialog end scored ${tone}${s.coop ? ' coop' : ''}">
        <img class="art" src="${banner(o, o === 'convergence')}" alt="">
        <h1>${title}</h1>
        <div class="end-cols">
          <div>
            <p>${text}</p>${extra}
            <div class="tally t3">
              <div><b>${s.day}</b><label>${t('ui.tally.days')}</label></div>
              <div><b>${s.coop ? sideSectors(s, me) : controlledCount(s, me)}</b><label>${t('ui.tally.sectors')}</label></div>
              <div><b>${Math.round(s.resonance)}</b><label>${t('ui.tally.resonance')}</label></div>
              <div><b>${c.stats.opsOk}</b><label>${t('ui.tally.wins')}</label></div>
              <div><b>${c.stats.opsFail}</b><label>${t('ui.tally.fails')}</label></div>
              <div><b>${c.stats.agentsLost}</b><label>${t('ui.tally.losses')}</label></div>
            </div>
            ${below}
          </div>
          ${side}
        </div>
        ${foot}
      </div>`;
  }

  private eventModal(s: GameState, ui: UiState): string {
    const me = ui.localCorp;
    const p = s.corps[me].pendingEvent!;
    const e = STORY_BY_ID[p.id];
    if (!e) return '';
    const ctx = storyCtx(s, me);
    const sec = p.sectorId ? sectorById(s, p.sectorId) : null;
    // Im Mehrspieler wartet niemand: Nach der Frist gilt die markierte Wahl.
    const auto = p.deadline === null ? -1 : defaultChoice(s, me);
    const deadline = p.deadline === null ? '' : `<p class="keys bad">${tn('ui.event.deadline', Math.max(0, p.deadline - s.day + 1))}</p>`;
    return `
      <div class="dialog event ${e.weird ? 'tone-weird' : ''}">
        <img class="art" src="${banner(e.id, !!e.weird)}" alt="">
        <div class="kicker">${e.weird ? t('ui.event.anomaly') : t('ui.event.memo')}${sec ? ` · ${sectorName(sec)}` : ''}</div>
        <h1>${e.title()}</h1>
        <p>${e.text(ctx, sec)}</p>${deadline}
        <div class="choices col">
          ${e.choices
            .map(
              (c, i) => `<button data-act="choice" data-arg="${i}" ${c.can && !c.can(ctx) ? 'disabled' : ''}>
                <b>${c.label()}</b>${i === auto ? `<em class="auto">${t('ui.event.default')}</em>` : ''}<small>${c.hint()}</small></button>`,
            )
            .join('')}
        </div>
      </div>`;
  }

  /**
   * Netzpartie: Ein Ereignis hält niemanden auf. Es steht als Karte neben der Karte, mit Frist und
   * markierter Vorgabe; Karte und Seitenleisten bleiben bedienbar.
   */
  private eventCard(s: GameState, ui: UiState): string {
    if (!ui.net || s.result || ui.net.ended) return '';
    const me = ui.localCorp;
    const p = s.corps[me].pendingEvent;
    const e = p ? STORY_BY_ID[p.id] : undefined;
    if (!p || !e) return '';
    const sec = p.sectorId ? sectorById(s, p.sectorId) : null;
    const left = p.deadline === null ? null : Math.max(0, p.deadline - s.day + 1);
    const kicker = `${e.weird ? t('ui.event.anomaly') : t('ui.event.memo')}${sec ? ` · ${sectorName(sec)}` : ''}`;
    const tone = e.weird ? ' tone-weird' : '';
    if (ui.net.eventCollapsed) {
      return `
        <div class="evcard mini${tone}" data-act="net-event-toggle" title="${attr(t('ui.net.event.expand'))}">
          <div class="kicker">${kicker}</div>
          <b>${e.title()}</b>
          ${left === null ? '' : `<span class="count">${days(left)}</span>`}
        </div>`;
    }
    const ctx = storyCtx(s, me);
    const auto = p.deadline === null ? -1 : defaultChoice(s, me);
    return `
      <div class="evcard${tone}">
        <img class="art" src="${banner(e.id, !!e.weird)}" alt="">
        <button class="x" data-act="net-event-toggle" title="${attr(t('ui.net.event.collapse'))}">–</button>
        <div class="kicker">${kicker}</div>
        <h1>${e.title()}</h1>
        <p>${e.text(ctx, sec)}</p>
        ${left === null ? '' : `<p class="keys bad">${tn('ui.event.deadline', left)}</p>`}
        <div class="choices col">
          ${e.choices
            .map(
              (c, i) => `<button data-act="choice" data-arg="${i}" ${c.can && !c.can(ctx) ? 'disabled' : ''}>
                <b>${c.label()}</b>${i === auto ? `<em class="auto">${t('ui.event.default')}</em>` : ''}<small>${c.hint()}</small></button>`,
            )
            .join('')}
        </div>
      </div>`;
  }

  private directivesModal(s: GameState, ui: UiState): string {
    const me = ui.localCorp;
    const c = s.corps[me];
    const cards = DIRECTIVES.map((d) => {
      const owned = has(c, d.id);
      const why = directiveBlocked(s, me, d.id);
      return `
        <div class="card directive${owned ? ' owned' : ''}${d.resonance ? ' omen' : ''}">
          <div class="row"><b>${d.name}</b>${owned ? `<span class="tag on">${t('ui.dir.active')}</span>` : `<span class="tag">${t('ui.dir.cost', { credits: fmt(d.credits), data: fmt(d.data) })}</span>`}</div>
          <p>${d.desc}</p>
          ${owned ? '' : `<button data-act="buy" data-arg="${d.id}" ${why ? 'disabled' : ''}>${why ?? t('ui.dir.enact')}</button>`}
        </div>`;
    }).join('');
    return `
      <div class="dialog wide">
        <h1>${t('ui.dir.title')} <button class="x" data-act="close">×</button></h1>
        <p class="keys">${t('ui.dir.available', { credits: fmt(c.credits), data: fmt(c.data) })}</p>
        <div class="grid">${cards}</div>
      </div>`;
  }

  private modal(s: GameState, ui: UiState): string {
    // Eine Einladung über Steam fragt nach, egal was gerade offen ist.
    if (ui.invite) return inviteModal(ui.invite);
    if (ui.modal === 'mp') return ui.mp ? mpModal(ui.mp) : '';
    if (ui.modal === 'lobby') return ui.mp ? lobbyModal(ui.mp) : '';
    if (ui.modal === 'intro') return this.introModal(s, ui);
    if (ui.modal === 'campaign') {
      const running = ui.hasSave ? chapterOf(s) : undefined;
      return campaignModal(ui.profile, ui.campaign, ui.setup, running ? { title: t(`campaign.ch.${running.id}.title`), day: s.day } : null);
    }
    if (ui.modal === 'credits') return creditsModal(ui.profile, ui.campaign);
    if (ui.modal === 'newgame') return this.newGameModal(ui);
    // Die Sitzung ist für diesen Rechner vorbei (Host weg, hinausgeworfen): Das geht allem vor.
    if (ui.net?.ended) return netEndedModal(ui.net);
    if (ui.modal === 'netmenu' && ui.net) return netMenuModal(ui.net, ui.muted);
    if (ui.modal === 'help') return this.helpModal(s, ui);
    if (ui.modal === 'profile') return this.profileModal(ui);
    if (s.result) return s.scenario ? campaignEnd(s, ui.localCorp, ui.campaign, ui.net) : this.endModal(s, ui);
    if (ui.modal === 'briefing') {
      return s.scenario ? campaignBriefing(s, ui.localCorp, ui.net ? t('ui.net.briefing', { key: keyOf('pause') }) : '') : this.briefingModal(s, ui);
    }
    // Im Netz steht das Ereignis als Karte neben der Karte (eventCard) und hält nichts auf.
    if (s.corps[ui.localCorp].pendingEvent && !ui.net) return this.eventModal(s, ui);
    if (ui.modal === 'transfer' && ui.transfer && s.coop) return transferModal(s, ui.localCorp, ui.transfer, this.nameOf(ui));
    if (ui.modal === 'directives') return this.directivesModal(s, ui);
    return '';
  }
}
