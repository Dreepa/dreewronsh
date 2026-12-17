/**
 * Mehrspieler in der Oberfläche: Verbindungsdialog, Lobby, Anzeigen während der Partie.
 * Reine Darstellung: Die Daten liefert src/multiplayer.ts als fertige Ansichten (MpView, NetHud),
 * Klicks gehen als Aktionen ('mp-…', 'net-…', 'chat-…') an main.ts zurück.
 */
import { DIFFICULTIES, FACTION_IDS, FACTIONS } from '../game/data';
import { describeMods, doctrineById, DOCTRINES } from '../game/modifiers';
import type { Difficulty, FactionId } from '../game/types';
import { DEFAULT_MAP, mapOf, MAPS } from '../game/maps';
import { fmtNum, getLang, LANGS, listJoin, sectorName, sentenceGap, t, type Params } from '../i18n';
import { mapPreview } from './mapPreview';
import { escapeHtml } from '../net/protocol';
import { keyOf } from './keyLabels';
import { lobbyChapter, lobbyChapterFoe } from './campaignLobby';

/** Ein Text, der erst beim Anzeigen übersetzt wird (die Sprache kann zwischendurch wechseln). */
export interface Msg {
  key: string;
  params?: Params;
}

export interface ChatLine {
  /** Leer bei Systemzeilen. */
  name: string;
  color: string;
  /** Chattext eines Spielers (roh, wird beim Anzeigen maskiert) oder null, wenn msg gilt. */
  text: string | null;
  msg: Msg | null;
  at: number;
}

export interface MpPlayer {
  id: number;
  name: string;
  corp: FactionId | null;
  ready: boolean;
  host: boolean;
  you: boolean;
  connected: boolean;
  doctrine: string;
  rtt: number | null;
}

export interface LobbyView {
  players: MpPlayer[];
  isHost: boolean;
  hostPresent: boolean;
  difficulty: Difficulty;
  /** Karte und „zufällige Hauptquartiere“, wie der Host sie eingestellt hat. */
  map: string;
  shuffleHq: boolean;
  /** Modus, wie der Host ihn eingestellt hat: Koop (Bündnis gegen die KI) statt Versus. */
  coop: boolean;
  /** Koop ist gewählt, aber mit dieser Spielerzahl nicht möglich (kein KI-Konzern übrig). */
  coopFull: boolean;
  /** Kampagne: Kennung des eingestellten Kapitels, sonst null. */
  campaign: string | null;
  /** Kampagne: die Kapitel, die der Host anbieten darf (sein Fortschritt). Bei Gästen nur das eingestellte. */
  chapters: string[];
  /** Kampagne: die Konzerne, die bei dieser Spielerzahl von Menschen geführt werden. */
  seats: FactionId[] | null;
  /** Entwurf des Hosts; leer = zufällig. */
  seed: string;
  /** Doktrinen, die dieser Rechner erworben hat. */
  unlocked: string[];
  /** Nur beim Host aus dem Desktop-Programm, sobald per Adresse erreichbar: wo die anderen beitreten. */
  hosted: { port: number; addresses: string[] } | null;
  /** Wohin dieser Rechner verbunden ist (leer bei Steam). */
  address: string;
  /** Dieser Rechner ist über Steam in der Lobby. */
  viaSteam: boolean;
  /** Art der Steam-Lobby, soweit bekannt (nur der Host kennt sie). */
  steamType: 'friends' | 'public' | 'private' | null;
  /** „Freunde einladen“ anbieten. */
  canInvite: boolean;
  /** Der Steam-Host kann dieselbe Lobby zusätzlich per Adresse öffnen. */
  canOpenAddress: boolean;
  /** Hinweis zum Einladen (z. B. wenn das Steam-Overlay aus ist). */
  steamNote: Msg | null;
  copied: string | null;
  chat: ChatLine[];
  chatDraft: string;
  canStart: boolean;
  /** Was noch fehlt, bevor es losgehen kann. */
  status: Msg;
  notice: Msg | null;
}

export interface MpView {
  screen: 'menu' | 'busy' | 'lobby';
  name: string;
  address: string;
  port: string;
  defaultPort: number;
  /** Kennung des Regelstands dieses Programms; nur gleiche Kennungen spielen zusammen. */
  build: string;
  canHost: boolean;
  /**
   * Steam im Desktop-Programm; null im Browser. reason nennt, warum es fehlt (SteamAvailability).
   * dev: Es läuft mit der Test-App-ID, Steam zeigt das Spiel unter fremdem Namen.
   */
  steam: { available: boolean; reason: string; isPublic: boolean; dev: boolean } | null;
  busy: Msg | null;
  error: Msg | null;
  /** Ein Platz in einer laufenden Partie, in die man zurückkehren kann. address null: über Steam. */
  resume: { address: string | null } | null;
  lobby: LobbyView | null;
}

/** Eine Einladung über Steam, die Rückfrage braucht. from: was der Spieler dafür aufgibt. */
export interface InviteView {
  from: 'solo' | 'lobby' | 'hostingLobby' | 'game' | 'hosting';
}

export interface NetHudPlayer {
  id: number;
  name: string;
  corp: FactionId;
  host: boolean;
  you: boolean;
  connected: boolean;
  /** Führt seinen Konzern selbst (sonst hat die KI übernommen). */
  active: boolean;
  /** Hat die Partie endgültig verlassen. */
  gone: boolean;
  rtt: number | null;
}

/** Was die Oberfläche während einer Netzpartie zusätzlich zeigt. */
export interface NetHud {
  players: NetHudPlayer[];
  isHost: boolean;
  canSetSpeed: boolean;
  /** Läuft der Takt? Sonst: Abgleich, Verbindung weg oder beendet. */
  status: 'running' | 'resync' | 'offline' | 'ended' | 'idle';
  /** Auf wen die Partie wartet; dropIn: Sekunden, bis die KI übernimmt (nur wenn bekannt). */
  waiting: { names: string[]; dropIn: number | null } | null;
  pausedBy: string | null;
  reconnect: { attempt: number; max: number; failed: boolean } | null;
  /** Die Sitzung ist für diesen Rechner vorbei (Host weg, hinausgeworfen …). */
  ended: Msg | null;
  chat: ChatLine[];
  chatOpen: boolean;
  chatDraft: string;
  eventCollapsed: boolean;
  kickConfirm: number | null;
  leaveConfirm: boolean;
  /** Dieser Rechner betreibt das Relay: Verlässt er die Partie, endet sie für alle. */
  ownsRelay: boolean;
  /** Nach Spielende: Der Host ist nicht mehr in dieser Partie. */
  hostGone: boolean;
  /** Dieser Rechner ist Host und kann alle zurück in die Lobby holen. */
  canReopen: boolean;
}

/** Was die Spielerleiste über der Karte neben den Spielern zeigt; kommt aus dem Spielstand (hud.ts). */
export interface StripInfo {
  /** Konzerne, die als Lauscher gelten. */
  listeners: FactionId[];
  /** Erklärung zur Lauscher-Marke (fertig übersetzt). */
  listenerTip: string;
  /** Kurze Statuszeilen unter den Spielern: Sektorziel, Schonfrist. Fertig übersetzte eigene Texte. */
  lines: { text: string; tip: string; tone: '' | 'gold' | 'weird' }[];
  /** Koop: fertige zweite Zeile je Konzern (Kasse, Hitze, Agenten, Überweisen, Rettung); kommt aus coopHud.ts. */
  extra?: Partial<Record<FactionId, string>>;
}

const attr = (text: string): string => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const say = (m: Msg): string => t(m.key, m.params);
const LOCK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="9"/><path d="M8 11V8a4 4 0 018 0v3"/></svg>';

const field = (name: string, value: string, extra = ''): string =>
  `<input type="text" data-field="${name}" value="${attr(value)}" spellcheck="false" autocomplete="off" ${extra}>`;

function chatLines(lines: readonly ChatLine[]): string {
  return lines
    .map((l) =>
      l.text === null
        ? `<div class="sys">${l.msg ? escapeHtml(say(l.msg)) : ''}</div>`
        : `<div><b style="color:${l.color}">${escapeHtml(l.name)}</b> ${escapeHtml(l.text)}</div>`,
    )
    .join('');
}

const ping = (rtt: number | null): string => (rtt === null ? '' : `<small class="ping">${t('ui.net.ping', { n: rtt })}</small>`);

// ------------------------------------------------------------------ Verbindungsdialog

function errorBox(error: Msg | null): string {
  return error ? `<p class="mp-error">${escapeHtml(say(error))}</p>` : '';
}

const STEAM_REASONS = ['disabled', 'steam-not-running', 'not-owned', 'module-missing'];
const hasReason = (reason: string): boolean => STEAM_REASONS.includes(reason);

/** Rückfrage zu einer Einladung über Steam, die den Spieler aus etwas Laufendem holen würde. */
export function inviteModal(v: InviteView): string {
  return `
    <div class="dialog mp">
      <div class="kicker">Steam</div>
      <h1>${t('ui.invite.title')}</h1>
      <p>${t(`ui.invite.${v.from}`)}</p>
      <div class="choices">
        <button class="pri" data-act="mp-invite-yes">${t('ui.invite.join')}</button>
        <button data-act="mp-invite-no">${t('ui.invite.decline')}</button>
      </div>
    </div>`;
}

export function mpModal(v: MpView): string {
  if (v.screen === 'busy') {
    return `
      <div class="dialog mp">
        <h1>${t('ui.mp.title')}</h1>
        <p class="mp-busy"><i class="spin"></i>${v.busy ? escapeHtml(say(v.busy)) : ''}</p>
        <div class="choices"><button data-act="mp-cancel">${t('ui.mp.cancel')}</button></div>
      </div>`;
  }
  const port = { port: v.defaultPort };
  const resume = v.resume
    ? `<div class="mp-resume"><span>${escapeHtml(v.resume.address === null ? t('ui.mp.resume.steam') : t('ui.mp.resume.text', { address: v.resume.address }))}</span>
        <button class="pri" data-act="mp-rejoin">${t('ui.mp.resume.button')}</button>
        <button data-act="mp-forget">${t('ui.mp.resume.discard')}</button></div>`
    : '';
  const steam = v.steam?.available === true;
  // Ohne Steam im Desktop-Programm: kurz sagen, warum, und dass es per Adresse trotzdem geht.
  const steamOff = v.steam && !v.steam.available
    ? `<p class="keys">${t('ui.mp.steam.off', { reason: t(hasReason(v.steam.reason) ? `ui.mp.steam.reason.${v.steam.reason}` : 'ui.mp.steam.reason.other') })}</p>`
    : '';
  const portRow = `<label class="fieldrow"><span>${t('ui.mp.host.port')}</span>${field('mp-port', v.port, `maxlength="5" inputmode="numeric" data-enter="mp-host"${v.canHost ? '' : ' disabled'}`)}</label>`;
  const hostBox = steam
    ? `
          <p>${t('ui.mp.steam.text')}</p>
          <div class="toggle">
            <button class="mini${v.steam?.isPublic ? '' : ' on'}" data-act="mp-steam-type" data-arg="friends">${t('ui.mp.steam.friends')}</button>
            <button class="mini${v.steam?.isPublic ? ' on' : ''}" data-act="mp-steam-type" data-arg="public">${t('ui.mp.steam.public')}</button>
          </div>
          <button class="pri" data-act="mp-host-steam">${t('ui.mp.steam.host')}</button>
          ${v.steam?.dev ? `<p class="keys">${t('ui.mp.steam.dev')}</p>` : ''}
          <h3>${t('ui.mp.host.lan')}</h3>
          ${portRow}
          <button class="alt" data-act="mp-host">${t('ui.mp.host.lanButton')}</button>
          <p class="keys">${t('ui.mp.internet', port)}</p>`
    : `
          <p>${t(v.canHost ? 'ui.mp.host.text' : 'ui.mp.host.browser')}</p>
          ${portRow}
          <button class="pri" data-act="mp-host"${v.canHost ? '' : ' disabled'}>${t('ui.mp.host.button')}</button>
          ${steamOff}
          <p class="keys">${v.canHost ? `${t('ui.mp.host.firewall')} ` : ''}${t('ui.mp.internet', port)}</p>`;
  return `
    <div class="dialog wide mp">
      <h1>${t('ui.mp.title')} <button class="x" data-act="mp-close">×</button></h1>
      <p class="keys">${t('ui.mp.lead')} <span class="build" title="${attr(t('ui.mp.buildTip'))}">${escapeHtml(t('ui.mp.build', { build: v.build }))}</span></p>
      <label class="fieldrow"><span>${t('ui.mp.name')}</span>${field('mp-name', v.name, 'maxlength="24"')}</label>
      ${errorBox(v.error)}${resume}
      <div class="grid mp-cols">
        <div class="card mp-box">
          <h2><span>${t('ui.mp.host.title')}</span></h2>${hostBox}
        </div>
        <div class="card mp-box">
          <h2><span>${t('ui.mp.join.title')}</span></h2>
          <p>${t('ui.mp.join.text')}</p>
          <label class="fieldrow"><span>${t('ui.mp.join.address')}</span>${field('mp-address', v.address, `maxlength="255" data-enter="mp-join" placeholder="${attr(t('ui.mp.join.placeholder'))}"`)}</label>
          <button class="pri" data-act="mp-join">${t('ui.mp.join.button')}</button>
          <p class="keys">${t('ui.mp.join.hint', port)}${steam ? `${sentenceGap()}${t('ui.mp.steam.joinHint')}` : ''}</p>
        </div>
      </div>
    </div>`;
}

// ------------------------------------------------------------------------- Lobby

function seat(l: LobbyView, corp: FactionId): string {
  const f = FACTIONS[corp];
  const p = l.players.find((x) => x.corp === corp) ?? null;
  const you = l.players.find((x) => x.you) ?? null;
  let body: string;
  if (p) {
    const doc = doctrineById(p.doctrine);
    const state = p.host
      ? `<em class="who host">${t('ui.lobby.host')}</em>`
      : `<em class="who ${p.ready ? 'ready' : 'wait'}">${t(p.ready ? 'ui.lobby.ready' : 'ui.lobby.notReady')}</em>`;
    const kick = l.isHost && !p.you
      ? `<button class="mini" data-act="mp-kick" data-arg="${p.id}" title="${attr(t('ui.lobby.kickTip', { name: p.name }))}">${t('ui.lobby.kick')}</button>`
      : '';
    body = `
      <div class="occ">
        <span class="pname" title="${attr(p.name)}">${escapeHtml(p.name)}</span>
        ${p.you ? `<em class="who you">${t('ui.lobby.you')}</em>` : ''}${state}${ping(p.rtt)}
      </div>
      <div class="occ sub"><span class="pname">${doc ? doc.name : ''}</span>${kick}</div>`;
  } else {
    body = `
      <div class="occ"><span class="free">${t('ui.lobby.free')}</span></div>
      <div class="occ sub"><span class="pname">${t('ui.lobby.freeHint')}</span></div>`;
  }
  const mine = p?.you === true;
  const taken = p !== null && !mine;
  // Kampagne: Was das Kapitel nicht den Menschen gibt, führt die KI.
  const barred = l.seats !== null && !l.seats.includes(corp);
  if (barred && !p) {
    body = `
      <div class="occ"><span class="free">${t(lobbyChapterFoe(l) === corp ? 'campaign.lobby.foe' : 'coop.side.cartel')}</span></div>
      <div class="occ sub"><span class="pname">${t('ui.net.status.ai')}</span></div>`;
  }
  // Wer bereit gemeldet hat, wechselt nicht mehr still den Konzern: erst „nicht bereit“.
  const locked = taken || barred || (you !== null && you.ready && !you.host);
  return `
    <div class="pick corp seat${mine ? ' sel' : ''}${taken ? ' taken' : ''}${p ? '' : ' open'}" data-act="mp-seat" data-arg="${corp}"${locked && !mine ? ' disabled' : ''} style="--c:${f.color}">
      <b style="color:${f.color}">${f.name}</b>
      <em>${l.shuffleHq ? t('ui.newgame.seatRandom') : l.map === DEFAULT_MAP ? f.style : t('ui.newgame.seatAt', { hq: sectorName({ id: mapOf(l.map).seats[corp].sector }) })}</em>
      ${body}
    </div>`;
}

export function lobbyModal(v: MpView): string {
  const l = v.lobby;
  if (!l) return mpModal(v);
  const me = l.players.find((p) => p.you) ?? null;
  const unseated = l.players.filter((p) => p.corp === null);
  const invite = l.canInvite ? `<button class="mini wide" data-act="mp-friends">${t('ui.lobby.invite')}</button>` : '';
  const addresses = l.hosted
    ? `<div><span>${t(l.hosted.addresses.length ? (l.viaSteam ? 'ui.lobby.addressAlso' : 'ui.lobby.address') : 'ui.lobby.addressLocal', { port: l.hosted.port })}</span>
        ${l.hosted.addresses
          .map((a) => `<span class="addr"><code>${escapeHtml(a)}</code><button class="mini" data-act="mp-copy" data-arg="${attr(a)}">${t(l.copied === a ? 'ui.lobby.copied' : 'ui.lobby.copy')}</button></span>`)
          .join('')}${l.viaSteam ? '' : invite}</div>
        <p class="keys">${t('ui.mp.internet', { port: l.hosted.port })}</p>`
    : '';
  const steamLine = l.viaSteam
    ? `<div><span>${t(l.steamType || l.hosted || l.canOpenAddress ? 'ui.lobby.steam' : 'ui.lobby.viaSteam')}${l.steamType === 'public' ? ` · ${t('ui.lobby.steamPublic')}` : l.steamType === 'friends' ? ` · ${t('ui.lobby.steamFriends')}` : ''}</span>
        ${invite}${l.canOpenAddress ? `<button class="mini wide" data-act="mp-open-address">${t('ui.lobby.openAddress')}</button>` : ''}</div>`
    : '';
  const note = l.steamNote ? `<p class="keys">${escapeHtml(say(l.steamNote))}</p>` : '';
  const where = l.viaSteam || l.hosted
    ? `<div class="mp-where">${steamLine}${addresses}${note}</div>`
    : `<div class="mp-where"><div><span>${escapeHtml(t('ui.lobby.connected', { address: l.address }))}</span>${invite}</div>${note}</div>`;
  // Modus: Versus, Koop oder ein Kapitel der Kampagne. Der Host stellt ein, alle sehen es.
  const mode = l.campaign ? 'campaign' : l.coop ? 'coop' : 'versus';
  const modes =
    (['versus', 'coop'] as const)
      .map(
        (m) => `
      <div class="pick mandate${m === mode ? ' sel' : ''}${l.isHost ? '' : ' fixed'}" data-act="mp-mode" data-arg="${m}"${l.isHost ? '' : ' disabled'} title="${attr(t(m === 'coop' ? 'coop.lobby.coopTip' : 'coop.lobby.versusDesc'))}">
        <b>${t(`coop.lobby.${m}`)}</b><small>${t(`coop.lobby.${m}Desc`)}</small>
      </div>`,
      )
      .join('') +
    `
      <div class="pick mandate${mode === 'campaign' ? ' sel' : ''}${l.isHost ? '' : ' fixed'}" data-act="mp-mode" data-arg="campaign"${l.isHost ? '' : ' disabled'} title="${attr(t('campaign.lobby.modeTip'))}">
        <b>${t('campaign.lobby.mode')}</b><small>${t('campaign.lobby.modeDesc')}</small>
      </div>`;
  // Im Versus stellt die Stufe weder Kassen noch die Stärke der KI ein (docs/MULTIPLAYER.md 2.11), nur Schonzeit
  // und Kartelltag: Dort steht ein eigener Hinweis statt Startkapital und Beschreibung der Solopartie.
  const versus = mode === 'versus';
  const diffs = DIFFICULTIES.map(
    (d) => `
      <div class="pick mandate${d.id === l.difficulty ? ' sel' : ''}${l.isHost ? '' : ' fixed'}" data-act="mp-diff" data-arg="${d.id}"${l.isHost ? '' : ' disabled'} title="${attr(versus ? t('ui.lobby.versusDiff') : d.desc)}">
        <b>${d.name}</b><small>${versus ? t(`ui.lobby.versusPace.${d.id}`) : t('ui.newgame.credits', { n: fmtNum(d.credits) })}</small>
      </div>`,
  ).join('');
  const chosen = mapOf(l.map);
  const hostOnly = l.isHost ? '' : ' disabled';
  const maps = MAPS.map(
    (m) => `
      <div class="pick mandate${m.id === chosen.id ? ' sel' : ''}${l.isHost ? '' : ' fixed'}" data-act="mp-map" data-arg="${m.id}"${hostOnly} title="${attr(m.desc)}">
        <b>${m.name}</b><small>${t('ui.newgame.mapFacts', { n: m.sectors.length, goal: m.winSectors })}</small>
      </div>`,
  ).join('');
  const mapBox = `
      <div class="lobby-map">
        ${mapPreview(chosen.id, l.shuffleHq)}
        <div>
          <p>${chosen.desc}</p>
          <div class="pick mandate toggle${l.shuffleHq ? ' sel' : ''}${l.isHost ? '' : ' fixed'}" data-act="mp-shuffle"${hostOnly} title="${attr(t('ui.newgame.shuffleDesc'))}">
            <b>${t('ui.newgame.shuffle')}</b><small>${t(l.shuffleHq ? 'ui.lobby.shuffleOn' : 'ui.lobby.shuffleOff')}</small>
          </div>
        </div>
      </div>`;
  const ready = me !== null && me.ready && !me.host;
  const doctrines = DOCTRINES.map((d) => {
    const open = l.unlocked.includes(d.id);
    const tip = attr([d.desc, ...describeMods(d.mods).map((x) => `• ${x.text}`)].join('\n'));
    return `
      <div class="pick mandate${me?.doctrine === d.id ? ' sel' : ''}${open ? '' : ' locked'}" data-act="mp-doctrine" data-arg="${d.id}"${open && !ready ? '' : ' disabled'} title="${tip}">
        <b>${d.name}</b>${open ? `<small>${d.tagline}</small>` : `<small class="lock">${LOCK}${t('legacy.ui.locked', { cost: d.unlockCost })}</small>`}
      </div>`;
  }).join('');
  const seed = l.isHost
    ? `<label class="fieldrow" title="${attr(t('ui.lobby.seedHint'))}"><span>${t('ui.lobby.seed')}</span>${field('mp-seed', l.seed, `maxlength="10" inputmode="numeric" placeholder="${attr(t('ui.lobby.seedPlaceholder'))}"`)}</label>`
    : '';
  const action = l.isHost
    ? `<button class="pri" data-act="mp-start"${l.canStart ? '' : ' disabled'}>${t('ui.lobby.start')}</button>`
    : `<button class="${ready ? 'on' : 'pri'}" data-act="mp-ready"${me?.corp ? '' : ' disabled'}>${t(ready ? 'ui.lobby.unreadyButton' : 'ui.lobby.readyButton')}</button>`;
  return `
    <div class="dialog setup lobby">
      <h1>${t('ui.lobby.title')} <small class="build" title="${attr(t('ui.mp.buildTip'))}">${escapeHtml(t('ui.mp.build', { build: v.build }))}</small></h1>
      ${where}
      ${l.hostPresent ? '' : `<p class="mp-error">${t('ui.lobby.noHost')}</p>`}
      <div class="setup-cols">
        <div>
          <h2><span>${t('ui.lobby.seats')}</span><small>${t('ui.lobby.seatsHint')}</small></h2>
          <div class="picks c2">${FACTION_IDS.map((f) => seat(l, f)).join('')}</div>
          ${unseated.length ? `<p class="hint">${escapeHtml(t('ui.lobby.unseated', { names: listJoin(unseated.map((p) => p.name)) }))}</p>` : ''}
          <h2><span>${t('ui.lobby.doctrine')}</span><small>${t('ui.lobby.doctrineHint')}</small></h2>
          <div class="picks c3 tight">${doctrines}</div>
        </div>
        <div class="lobby-side">
          <h2><span>${t('coop.lobby.mode')}</span><small>${t('ui.lobby.settingsHost')}</small></h2>
          <div class="picks c3 tight modes">${modes}</div>
          ${l.coopFull ? `<p class="hint bad">${t('coop.lobby.needAi')}</p>` : ''}
          <h2><span>${t('ui.newgame.difficulty')}</span><small>${t('ui.lobby.settingsHost')}</small></h2>
          <div class="picks c3 tight">${diffs}</div>
          ${versus ? `<p class="hint diff-note">${t('ui.lobby.versusDiff')}</p>` : ''}
          ${l.campaign ? lobbyChapter(l) : `<h2><span>${t('ui.newgame.map')}</span><small>${t('ui.lobby.settingsHost')}</small></h2>
          <div class="picks c3 tight">${maps}</div>
          ${mapBox}`}
          ${seed}
          <h2><span>${t('ui.lobby.chat')}</span></h2>
          <div class="chatlog" data-bottom>${chatLines(l.chat) || `<div class="sys">${t('ui.lobby.chatEmpty')}</div>`}</div>
          ${field('mp-chat', l.chatDraft, `maxlength="400" data-enter="mp-chat" placeholder="${attr(t('ui.lobby.chatPlaceholder'))}"`)}
        </div>
      </div>
      <div class="choices foot">
        <button data-act="mp-leave">${t('ui.lobby.leave')}</button>
        <span class="lobby-status${l.notice ? ' bad' : ''}">${escapeHtml(say(l.notice ?? l.status))}</span>
        <span class="spacer"></span>
        ${action}
      </div>
    </div>`;
}

// --------------------------------------------------------------- Während der Partie

/** Schmale Statuszeile unter der Kopfleiste: Verbindung weg, Abgleich, Warten, Pause. */
export function netBar(net: NetHud | null, paused: boolean, over: boolean): string {
  if (!net || net.ended) return '';
  if (net.reconnect) {
    const r = net.reconnect;
    return r.failed
      ? `<div class="netbar bad"><span>${t('ui.net.offlineFailed')}</span><button class="mini" data-act="net-retry">${t('ui.net.retry')}</button><button class="mini" data-act="net-giveup">${t('ui.net.giveUp')}</button></div>`
      : `<div class="netbar bad"><i class="spin"></i><span>${t('ui.net.offline', { n: r.attempt, max: r.max })}</span><button class="mini" data-act="net-giveup">${t('ui.net.giveUp')}</button></div>`;
  }
  if (net.status === 'resync' || net.status === 'idle') return `<div class="netbar warn"><i class="spin"></i><span>${t('ui.net.syncing')}</span></div>`;
  if (over) return '';
  if (net.waiting) {
    const names = listJoin(net.waiting.names);
    const text = net.waiting.dropIn === null ? t('ui.net.waiting', { names }) : t('ui.net.waitingDrop', { names, n: net.waiting.dropIn });
    return `<div class="netbar warn"><i class="spin"></i><span>${escapeHtml(text)}</span></div>`;
  }
  if (paused) {
    const text = net.pausedBy ? t('ui.net.pausedBy', { name: net.pausedBy }) : t('ui.net.paused');
    return `<div class="netbar"><b>❚❚</b><span>${escapeHtml(text)} · ${t('ui.net.pausedHint', { key: keyOf('pause') })}</span></div>`;
  }
  return '';
}

/** Chat unten links: wenige, verblassende Zeilen; das Eingabefeld erst nach Enter. */
export function chatBox(net: NetHud | null, now: number, hidden: boolean): string {
  if (!net || hidden) return '';
  const lines = net.chatOpen ? net.chat.slice(-10) : net.chat.filter((l) => now - l.at < CHAT_FADE_MS).slice(-5);
  const input = net.chatOpen
    ? field('chat', net.chatDraft, `maxlength="400" data-enter="chat-send" data-esc="chat-close" data-autofocus placeholder="${attr(t('ui.net.chat.placeholder'))}"`)
    : `<button class="chathint" data-act="chat-open">${t('ui.net.chat.hint')}</button>`;
  return `<div class="chatlog${net.chatOpen ? ' open' : ''}" data-bottom>${chatLines(lines)}</div>${input}`;
}

/** So lange bleibt eine Chatzeile sichtbar, wenn das Eingabefeld zu ist. */
export const CHAT_FADE_MS = 14000;

/**
 * Spielerleiste über der Karte, immer sichtbar: wer welchen Konzern führt, Verbindung, Lauscher,
 * dazu die Statuszeilen der Partie (Sektorziel, Schonfrist). Der Host entfernt hier auch Spieler.
 */
export function playersStrip(net: NetHud | null, info: StripInfo, hidden: boolean): string {
  if (!net || net.ended || hidden) return '';
  const rows = net.players
    .map((p) => {
      const color = FACTIONS[p.corp].color;
      let state: string;
      if (p.gone) state = `<span class="st off">${t('ui.net.status.left')}</span>`;
      else if (!p.active) state = `<span class="st off">${t('ui.net.status.ai')}</span>`;
      else if (!p.connected) state = `<span class="st bad">${t('ui.net.status.reconnecting')}</span>`;
      else state = ping(p.rtt);
      const listener = info.listeners.includes(p.corp) ? `<em class="who listener" title="${attr(info.listenerTip)}">${t('ui.overview.listener')}</em>` : '';
      const badges = `${p.host ? `<em class="who host">${t('ui.lobby.host')}</em>` : ''}${p.you ? `<em class="who you">${t('ui.lobby.you')}</em>` : ''}${listener}`;
      let kick = '';
      if (net.isHost && !p.you && !p.gone) {
        kick = net.kickConfirm === p.id
          ? `<span class="ask">${escapeHtml(t('ui.net.kickAsk', { name: p.name }))} <button class="mini" data-act="net-kick-yes" data-arg="${p.id}">${t('ui.net.yes')}</button><button class="mini" data-act="net-kick-no">${t('ui.net.no')}</button></span>`
          : `<button class="mini" data-act="net-kick" data-arg="${p.id}" title="${attr(t('ui.lobby.kickTip', { name: p.name }))}">×</button>`;
      }
      return `
        <div class="prow${p.active && p.connected ? '' : ' dim'}">
          <i style="background:${color}"></i>
          <span class="pname" title="${attr(`${p.name} · ${FACTIONS[p.corp].name}`)}">${escapeHtml(p.name)}</span>${badges}
          <span class="spacer"></span>${state}${kick}
        </div>${info.extra?.[p.corp] ?? ''}`;
    })
    .join('');
  const lines = info.lines.map((l) => `<div class="sline${l.tone ? ` ${l.tone}` : ''}" title="${attr(l.tip)}">${l.text}</div>`).join('');
  return `<div class="netstrip" title="${attr(t('ui.net.players'))}">${rows}${lines}</div>`;
}

export function netMenuModal(net: NetHud, muted: boolean): string {
  if (net.leaveConfirm) {
    return `
      <div class="dialog mp">
        <h1>${t('ui.net.leave.title')}</h1>
        <p>${t(net.ownsRelay ? 'ui.net.leave.host' : 'ui.net.leave.guest')}</p>
        <div class="choices">
          <button class="pri" data-act="net-leave-no">${t('ui.net.leave.stay')}</button>
          <button class="danger" data-act="net-leave-yes">${t('ui.net.leave.confirm')}</button>
        </div>
      </div>`;
  }
  const langs = LANGS.length > 1
    ? `<div class="langs" title="${attr(t('ui.intro.language'))}">${LANGS.map(
        (l) => `<button class="${l.code === getLang() ? 'on' : ''}" data-act="lang" data-arg="${l.code}" lang="${l.code}">${l.name}</button>`,
      ).join('')}</div>`
    : '';
  return `
    <div class="dialog mp netmenu">
      <h1>${t('ui.net.menu.title')} <button class="x" data-act="close">×</button></h1>
      <p class="keys">${t('ui.net.menu.note')}</p>
      <div class="choices col">
        <button class="pri" data-act="close">${t('ui.net.menu.resume')}</button>
        <button data-act="help">${t('ui.intro.how')}</button>
        <button data-act="mute">${t('ui.top.sound', { key: keyOf('mute') })} · ${muted ? '🔇' : '🔊'}</button>
        <button data-act="settings">${t('ui.set.title')}</button>
        <button class="danger" data-act="net-leave">${t('ui.net.menu.leave')}</button>
      </div>
      <p class="keys">${t('ui.saves.block.net')}</p>
      ${langs}
    </div>`;
}

/** Die Sitzung ist für diesen Rechner vorbei, ohne dass die Partie regulär endete. */
export function netEndedModal(net: NetHud): string {
  return `
    <div class="dialog mp tone-bad">
      <h1>${t('ui.net.ended.title')}</h1>
      <p>${net.ended ? escapeHtml(say(net.ended)) : ''}</p>
      <div class="choices"><button class="pri" data-act="net-exit">${t('ui.net.ended.back')}</button></div>
    </div>`;
}

/** Fuß der Schlussbilanz einer Netzpartie: Hinweis und Wege zurück. */
export function netEndFoot(net: NetHud, note = 'ui.net.end.note'): string {
  return `
    <p class="keys">${t(note)}${sentenceGap()}${t(net.canReopen ? 'ui.net.end.hostNote' : net.hostGone ? 'ui.net.end.hostGone' : 'ui.net.end.guestNote')}</p>
    <div class="choices">
      ${net.canReopen ? `<button class="pri" data-act="net-lobby">${t('ui.net.end.lobby')}</button>` : ''}
      <button${net.canReopen ? '' : ' class="pri"'} data-act="net-exit">${t('ui.net.end.leave')}</button>
    </div>`;
}
