/**
 * Mehrspieler-Steuerung: alles zwischen Oberfläche und Netzschicht, was nicht Simulation ist.
 * Hosten (über Steam oder per Adresse), Beitreten, Lobby, Start der Partie, Chat,
 * Verbindungsabbruch und Rückkehr, Ende, Einladungen über Steam.
 *
 * Die Oberfläche bekommt fertige Ansichten (view() für Dialog und Lobby, hud() für die laufende
 * Partie, invitation() für eine offene Einladung) und schickt Aktionen ('mp-…', 'net-…',
 * 'chat-…') an action(). main.ts setzt über die Hooks die Netzsitzung ein bzw. kehrt zum
 * Einzelspiel zurück.
 *
 * Steam ist nie Voraussetzung: Fehlt es, bleiben Hosten und Beitreten per Adresse.
 */
import { chapterById, chapterHumans, isChapterId } from './game/campaign';
import { chapterUnlocked, debtBefore, nextChapter, pactFor, unlockedChapters } from './game/campaignProgress';
import { coopPossible } from './game/coop';
import { DIFFICULTY_BY_ID, FACTION_IDS, FACTIONS } from './game/data';
import { DEFAULT_MAP, isMapId } from './game/maps';
import { isUnlocked, type Profile } from './game/legacy';
import { DEFAULT_DOCTRINE, doctrineById, DOCTRINES } from './game/modifiers';
import type { Difficulty, FactionId } from './game/types';
import { hasKey, t } from './i18n';
import {
  DEFAULT_PORT, getDesktopBridge, getSteamBridge, getSteamStatus, hostSteamLobby, joinSteamLobby, LIMITS, Lobby, LobbyError,
  parseRelayAddress, sanitizeName, setSteamPresence, steamPresenceGame, steamPresenceLobby, watchSteamJoinRequests, WebSocketTransport,
  type ByeReason, type LobbyEvent, type LobbySlot, type LockstepEvent, type StartInfo, type SteamBridge, type SteamLobbyType,
  type SteamStatus, type Unsubscribe,
} from './net';
import { BUILD_ID, NET_DROP_TIMEOUT_MS, NetSession } from './netSession';
import { storage, STORAGE_KEYS } from './storage';
import {
  CHAT_FADE_MS, type ChatLine, type InviteView, type LobbyView, type MpPlayer, type MpView, type Msg, type NetHud,
} from './ui/netHud';

/** Älter als das hält kein Relay einen Platz frei. */
const RESUME_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const RECONNECT_ATTEMPTS = 20;
const RECONNECT_DELAY_MS = 3000;
const CHAT_LIMIT = 120;
const MAX_SEATS = 4;
/** Die Anzeige bei Steam ("Tag 143") wird höchstens so oft erneuert. */
const PRESENCE_EVERY_MS = 15000;

export type MpModal = 'intro' | 'mp' | 'lobby';

export interface MpHooks {
  profile(): Profile;
  toast(text: string, kind: string): void;
  /** Etwas an den Ansichten hat sich geändert: neu zeichnen. */
  changed(): void;
  /** Welcher Dialog offen sein soll. */
  modal(modal: MpModal): void;
  /** Eine Netzpartie beginnt oder geht nach einer Rückkehr weiter. */
  openNet(net: NetSession): void;
  /** Die Netzpartie ist für diesen Rechner vorbei: zurück zum Einzelspiel, danach dieser Dialog. */
  closeNet(next: MpModal): void;
  /** Steht der Spieler am Titelbild (oder im Mehrspielerdialog), sodass eine Einladung sofort gelten kann? */
  idle(): boolean;
  /** Eine laufende Solopartie sichern, bevor eine Einladung angenommen wird. */
  leaveSolo(): void;
}

interface Prefs {
  name: string;
  address: string;
  port: string;
  corp: FactionId;
  doctrine: string;
  difficulty: Difficulty;
  /** Zuletzt als Host gewählte Karte und „zufällige Hauptquartiere“. */
  map: string;
  shuffleHq: boolean;
  /** Steam-Lobby öffentlich statt nur für Freunde. */
  steamPublic: boolean;
  /** Zuletzt als Host gewählter Modus: Koop statt Versus. */
  coop: boolean;
}

/** Der Weg zum Relay: eine Adresse oder eine Steam-Lobby. */
type Route = { kind: 'ws'; url: string } | { kind: 'steam'; lobbyId: string };

interface ResumeInfo {
  route: Route;
  address: string;
  hostKey?: string;
  owned: boolean;
  port: number;
  playerId: number;
  token: string;
  at: number;
}

interface Conn {
  lobby: Lobby;
  route: Route;
  /** So zeigt die Oberfläche das Ziel: „192.168.0.20:47800“; leer bei Steam. */
  address: string;
  hostKey?: string;
  /** Dieser Rechner betreibt das Relay (Desktop-Programm), über Steam und/oder per Adresse. */
  owned: boolean;
  port: number;
  /** Adressen zum Weitersagen, sobald das eigene Relay per Adresse erreichbar ist. */
  hosted: string[] | null;
  /** Die Steam-Lobby, zu der dieses Relay gehört (auch wenn dieser Rechner per Adresse verbunden ist). */
  steamLobby: string | null;
  steamType: SteamLobbyType | null;
  off: Unsubscribe;
}

type NewConn = Omit<Conn, 'off'>;

const isCorp = (v: unknown): v is FactionId => typeof v === 'string' && FACTION_IDS.includes(v as FactionId);
const isDifficulty = (v: unknown): v is Difficulty => typeof v === 'string' && Object.hasOwn(DIFFICULTY_BY_ID, v);
/** „ws://192.168.0.20:47800“ → „192.168.0.20:47800“. */
const shown = (url: string): string => url.replace(/^wss?:\/\//i, '');

function readRoute(raw: unknown, legacyUrl: unknown): Route | null {
  if (typeof raw === 'object' && raw !== null) {
    const r = raw as Record<string, unknown>;
    if (r.kind === 'ws' && typeof r.url === 'string') return { kind: 'ws', url: r.url };
    if (r.kind === 'steam' && typeof r.lobbyId === 'string' && /^\d{1,24}$/.test(r.lobbyId)) return { kind: 'steam', lobbyId: r.lobbyId };
  }
  return typeof legacyUrl === 'string' ? { kind: 'ws', url: legacyUrl } : null;
}

function readResume(raw: unknown): ResumeInfo | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const route = readRoute(r.route, r.url);
  if (!route || typeof r.token !== 'string' || typeof r.playerId !== 'number') return null;
  if (typeof r.at !== 'number' || Date.now() - r.at > RESUME_MAX_AGE_MS) return null;
  return {
    route,
    address: typeof r.address === 'string' ? r.address : route.kind === 'ws' ? shown(route.url) : '',
    hostKey: typeof r.hostKey === 'string' ? r.hostKey : undefined,
    owned: r.owned === true,
    port: typeof r.port === 'number' ? r.port : DEFAULT_PORT,
    playerId: r.playerId,
    token: r.token,
    at: r.at,
  };
}

/** Kopiert Text in die Zwischenablage. Erst der alte Weg (braucht keine Erlaubnis), dann der neue. */
function copyText(text: string): boolean {
  let ok = false;
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.cssText = 'position:fixed;left:-999px;top:0;opacity:0;user-select:text';
    document.body.appendChild(area);
    area.select();
    ok = document.execCommand('copy');
    area.remove();
  } catch {
    ok = false;
  }
  if (!ok) {
    try {
      void navigator.clipboard?.writeText(text).catch(() => undefined);
      ok = !!navigator.clipboard;
    } catch {
      ok = false;
    }
  }
  return ok;
}

export class Multiplayer {
  private screen: 'menu' | 'busy' | 'lobby' = 'menu';
  private prefs: Prefs;
  private error: Msg | null = null;
  private busy: Msg | null = null;
  /** Zählt mit jedem neuen Verbindungsversuch hoch; ältere Versuche erkennen daran, dass sie überholt sind. */
  private op = 0;
  private conn: Conn | null = null;
  private net: NetSession | null = null;
  /** Der Platz in einer laufenden Partie, in die dieser Rechner zurückkehren kann. */
  private resume: ResumeInfo | null;

  // Steam
  private readonly steam: SteamBridge | null = getSteamBridge();
  private steamStatus: SteamStatus | null = null;
  /** Lobby-Kennung einer Einladung, die noch auf Bestätigung wartet. */
  private invite: string | null = null;
  /** Läuft noch ein Abmelden (Relay beenden, Steam-Lobby verlassen)? Neue Verbindungen warten darauf. */
  private away: Promise<void> = Promise.resolve();
  private presenceKey = 'null';
  private presenceAt = -Infinity;

  // Lobby
  private seed = '';
  private lobbyChat = '';
  private notice: Msg | null = null;
  private noticeTimer: ReturnType<typeof setTimeout> | null = null;
  private steamNote: Msg | null = null;
  private copied: string | null = null;
  private copiedTimer: ReturnType<typeof setTimeout> | null = null;
  private roster = new Map<number, string>();

  // Partie
  private chat: ChatLine[] = [];
  private chatOpen = false;
  private chatDraft = '';
  private stalled: number[] = [];
  private offlineSince = new Map<number, number>();
  private gone = new Set<number>();
  private pausedBy: string | null = null;
  private wasPaused = true;
  private wasSpeed = 1;
  private reconnect: { attempt: number; max: number; failed: boolean } | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private ended: Msg | null = null;
  private hostGone = false;
  private leaving = false;
  private eventSeen: string | null = null;
  private eventCollapsed = false;
  private kickConfirm: number | null = null;
  private leaveConfirm = false;
  private lastPulse = 0;

  constructor(private readonly hooks: MpHooks) {
    const raw = storage.getObject(STORAGE_KEYS.mp) ?? {};
    const doctrine = doctrineById(raw.doctrine)?.id ?? DEFAULT_DOCTRINE;
    this.prefs = {
      name: sanitizeName(raw.name) ?? '',
      address: typeof raw.address === 'string' ? raw.address.slice(0, 255) : '',
      port: typeof raw.port === 'string' && /^\d{1,5}$/.test(raw.port) ? raw.port : String(DEFAULT_PORT),
      corp: isCorp(raw.corp) ? raw.corp : 'dyna',
      doctrine,
      difficulty: isDifficulty(raw.difficulty) ? raw.difficulty : 'normal',
      map: isMapId(raw.map) ? raw.map : DEFAULT_MAP,
      shuffleHq: raw.shuffleHq === true,
      steamPublic: raw.steamPublic === true,
      coop: raw.coop === true,
    };
    this.resume = readResume(storage.getObject(STORAGE_KEYS.mpResume));
    void this.initSteam();
  }

  /**
   * Fragt Steam einmal nach seinem Stand und hört ab dann auf Beitrittswünsche: angenommene
   * Einladung, „Spiel beitreten“ in der Freundesliste – auch den Wunsch, mit dem Steam das
   * Spiel gerade erst gestartet hat.
   */
  private async initSteam(): Promise<void> {
    const steam = this.steam;
    if (!steam) return;
    const status = await getSteamStatus(steam);
    this.steamStatus = status;
    if (status.available) {
      // Der Steam-Name ist die Vorgabe, solange der Spieler keinen eigenen eingetragen hat.
      if (this.prefs.name === '') this.prefs.name = sanitizeName(status.name) ?? '';
      watchSteamJoinRequests(steam, (lobbyId) => this.onJoinRequest(lobbyId));
    }
    this.hooks.changed();
  }

  private get steamReady(): boolean {
    return this.steam !== null && this.steamStatus?.available === true;
  }

  // ------------------------------------------------------------------- Ansichten

  /** Läuft gerade eine Netzpartie (auch eine, die für diesen Rechner schon beendet ist)? */
  get inGame(): boolean {
    return this.net !== null;
  }

  get session(): NetSession | null {
    return this.net;
  }

  /** Name des Spielers, der in der laufenden Netzpartie diesen Konzern führt (roh, vom Draht). */
  playerName(corp: FactionId): string | null {
    return this.net?.plan.players.find((p) => p.corp === corp)?.name ?? null;
  }

  view(): MpView {
    const resume = this.loadResume();
    const status = this.steamStatus;
    return {
      screen: this.screen,
      name: this.prefs.name,
      address: this.prefs.address,
      port: this.prefs.port,
      defaultPort: DEFAULT_PORT,
      build: BUILD_ID,
      canHost: getDesktopBridge() !== null,
      steam: this.steam && status
        ? { available: status.available, reason: status.reason, isPublic: this.prefs.steamPublic, dev: status.available && status.devAppId }
        : null,
      busy: this.busy,
      error: this.error,
      resume: resume && this.screen === 'menu' ? { address: resume.route.kind === 'ws' ? resume.address : null } : null,
      lobby: this.screen === 'lobby' ? this.lobbyView() : null,
    };
  }

  /** Eine Einladung über Steam, die erst nach Rückfrage gilt (der Spieler ist gerade beschäftigt). */
  invitation(): InviteView | null {
    if (this.invite === null) return null;
    if (this.net && !this.ended) return { from: this.conn?.owned ? 'hosting' : 'game' };
    return { from: this.conn ? (this.conn.owned ? 'hostingLobby' : 'lobby') : 'solo' };
  }

  private lobbyView(): LobbyView | null {
    const conn = this.conn;
    if (!conn) return null;
    const v = conn.lobby.view;
    const players: MpPlayer[] = v.slots
      .filter((s): s is LobbySlot => s !== null)
      .map((s) => ({
        id: s.id,
        name: s.name,
        corp: isCorp(s.faction) ? s.faction : null,
        ready: s.ready,
        host: s.id === v.hostId,
        you: s.id === v.localId,
        connected: s.connected,
        doctrine: doctrineById(s.setup.doctrine)?.id ?? DEFAULT_DOCTRINE,
        rtt: s.rtt,
      }));
    const me = players.find((p) => p.you) ?? null;
    let status: Msg;
    let canStart = false;
    // Koop braucht einen Gegner: Zu viert bleibt kein KI-Konzern übrig.
    const coop = v.setup.coop === true;
    const coopFull = coop && !coopPossible(Math.max(2, players.length));
    // Kampagne: Das Kapitel legt fest, welche Konzerne die Menschen führen (zu zweit die ersten zwei, zu dritt alle drei).
    const chapter = chapterById(v.setup.campaign) ?? null;
    const seats = chapter ? chapterHumans(chapter, Math.max(2, Math.min(3, players.length))) : null;
    const misplaced = (p: MpPlayer): boolean => p.corp === null || (seats !== null && !seats.includes(p.corp));
    if (v.isHost) {
      if (players.length < 2) status = { key: chapter ? 'campaign.lobby.needTwo' : 'ui.lobby.wait.players' };
      else if (chapter && players.length > 3) status = { key: 'campaign.lobby.tooMany' };
      else if (coopFull) status = { key: 'coop.lobby.needAi' };
      else if (players.some(misplaced)) status = { key: 'ui.lobby.wait.seats' };
      else if (!v.allReady) status = { key: 'ui.lobby.wait.ready' };
      else {
        status = { key: 'ui.lobby.wait.go' };
        canStart = v.canStart;
      }
    } else if (!me || misplaced(me)) status = { key: 'ui.lobby.wait.pick' };
    else if (!me.ready) status = { key: 'ui.lobby.wait.report' };
    else status = { key: 'ui.lobby.wait.host' };
    const profile = this.hooks.profile();
    const viaSteam = conn.route.kind === 'steam';
    return {
      players,
      isHost: v.isHost,
      hostPresent: v.hostId >= 0,
      difficulty: isDifficulty(v.setup.difficulty) ? v.setup.difficulty : 'normal',
      map: isMapId(v.setup.map) ? v.setup.map : DEFAULT_MAP,
      shuffleHq: v.setup.shuffleHq === true,
      coop,
      coopFull,
      campaign: chapter?.id ?? null,
      chapters: v.isHost ? unlockedChapters(profile.campaign).map((c) => c.id) : chapter ? [chapter.id] : [],
      seats,
      seed: this.seed,
      unlocked: DOCTRINES.filter((d) => isUnlocked(profile, d.id)).map((d) => d.id),
      hosted: conn.hosted ? { port: conn.port, addresses: conn.hosted } : null,
      address: conn.address,
      viaSteam,
      steamType: conn.steamLobby ? conn.steamType : null,
      // Einladen kann jedes Mitglied einer Steam-Lobby; der Host per Adresse öffnet sie dafür bei Bedarf.
      canInvite: this.steamReady && (conn.steamLobby !== null || conn.owned),
      canOpenAddress: conn.owned && viaSteam && conn.hosted === null && getDesktopBridge() !== null,
      steamNote: this.steamNote,
      copied: this.copied,
      chat: this.chat.slice(-60),
      chatDraft: this.lobbyChat,
      canStart,
      status,
      notice: this.notice,
    };
  }

  hud(): NetHud | null {
    const net = this.net;
    if (!net) return null;
    const now = performance.now();
    const stats = this.conn?.lobby.transport.stats();
    const offline = net.status === 'offline' || net.status === 'ended';
    const players = net.plan.players.map((p) => {
      const you = p.id === net.localId;
      const rtt = you ? stats?.avgRttMs ?? null : stats?.peerRttMs[p.id] ?? null;
      return {
        id: p.id,
        name: p.name,
        corp: p.corp,
        host: p.id === net.hostId,
        you,
        connected: you ? !offline : net.isConnected(p.id),
        active: net.awaitingState ? true : net.isActive(p.id),
        gone: this.gone.has(p.id),
        rtt: rtt === null ? null : Math.round(rtt),
      };
    });
    let waiting: NetHud['waiting'] = null;
    const late = this.stalled.filter((id) => id !== net.localId);
    if (net.status === 'running' && late.length > 0) {
      let dropIn: number | null = null;
      for (const id of late) {
        const since = this.offlineSince.get(id);
        if (since === undefined) continue;
        const left = Math.max(0, Math.ceil((NET_DROP_TIMEOUT_MS - (now - since)) / 1000));
        dropIn = dropIn === null ? left : Math.min(dropIn, left);
      }
      waiting = { names: late.map((id) => net.player(id)?.name ?? `#${id + 1}`), dropIn };
    }
    // Ein neues Ereignis klappt die Karte wieder auf.
    const pending = net.state.corps[net.localCorp]?.pendingEvent?.id ?? null;
    if (pending !== this.eventSeen) {
      this.eventSeen = pending;
      this.eventCollapsed = false;
    }
    return {
      players,
      isHost: net.isHost,
      canSetSpeed: net.canSetSpeed,
      status: net.status,
      waiting,
      pausedBy: this.pausedBy,
      reconnect: this.reconnect,
      ended: this.ended,
      chat: this.chat,
      chatOpen: this.chatOpen,
      chatDraft: this.chatDraft,
      eventCollapsed: this.eventCollapsed,
      kickConfirm: this.kickConfirm,
      leaveConfirm: this.leaveConfirm,
      ownsRelay: this.conn?.owned === true,
      hostGone: this.hostGone,
      canReopen: this.canReopen(),
    };
  }

  /**
   * Einmal je Bild: Liefert true, wenn eine Anzeige allein durch die Zeit veraltet
   * (Countdown beim Warten, verblassende Chatzeilen).
   */
  pulse(now: number): boolean {
    if (!this.net) return false;
    const second = Math.floor(now / 1000);
    if (second === this.lastPulse) return false;
    this.lastPulse = second;
    if (this.stalled.length > 0 && this.offlineSince.size > 0) return true;
    return !this.chatOpen && this.chat.some((l) => now - l.at < CHAT_FADE_MS + 1500);
  }

  // ------------------------------------------------------------- Anzeige bei Steam

  /** Setzt die Anzeige bei Steam; force: sofort, sonst höchstens alle PRESENCE_EVERY_MS. */
  private presence(entries: Record<string, string | null> | null, force: boolean): void {
    if (!this.steamReady) return;
    const key = JSON.stringify(entries);
    if (key === this.presenceKey) return;
    const now = performance.now();
    if (!force && now - this.presenceAt < PRESENCE_EVERY_MS) return;
    this.presenceKey = key;
    this.presenceAt = now;
    void setSteamPresence(entries, this.steam);
  }

  /** Freunde sehen „Tag 143 — Vorstand“. Von main.ts bei jedem Tageswechsel gerufen, solo wie im Netz. */
  gamePresence(day: number, difficulty: string): void {
    const lobbyId = this.net ? this.conn?.steamLobby ?? null : null;
    this.presence(steamPresenceGame(day, difficulty, lobbyId && this.net ? { lobbyId, players: this.net.plan.players.length } : null), day === 0);
  }

  /** Zurück am Titelbild: keine Anzeige mehr. */
  clearPresence(): void {
    this.presence(null, true);
  }

  private lobbyPresence(conn: Conn): void {
    const players = conn.lobby.view.slots.filter((s) => s !== null).length;
    this.presence(steamPresenceLobby(players, conn.lobby.view.maxPlayers || MAX_SEATS, conn.steamLobby), true);
  }

  // -------------------------------------------------------------------- Eingaben

  /** Text aus einem Eingabefeld. */
  input(field: string, value: string): void {
    switch (field) {
      case 'mp-name':
        this.prefs.name = value.slice(0, 64);
        break;
      case 'mp-address':
        this.prefs.address = value.slice(0, 255);
        break;
      case 'mp-port':
        this.prefs.port = value.replace(/\D/g, '').slice(0, 5);
        break;
      case 'mp-seed':
        this.seed = value.replace(/\D/g, '').slice(0, 10);
        break;
      case 'mp-chat':
        this.lobbyChat = value.slice(0, LIMITS.chatLength);
        break;
      case 'chat':
        this.chatDraft = value.slice(0, LIMITS.chatLength);
        break;
    }
  }

  /** Öffnet den Mehrspielerdialog vom Titelbild aus. */
  open(): void {
    this.screen = this.conn && !this.net ? 'lobby' : 'menu';
    this.error = null;
    this.hooks.modal(this.screen === 'lobby' ? 'lobby' : 'mp');
  }

  /** Verarbeitet eine Aktion der Oberfläche. Liefert false, wenn sie nicht hierher gehört. */
  action(act: string, arg: string): boolean {
    switch (act) {
      case 'mp-close':
        this.op++;
        this.hooks.modal('intro');
        return true;
      case 'mp-host':
        void this.host();
        return true;
      case 'mp-host-steam':
        void this.hostSteam();
        return true;
      case 'mp-steam-type':
        this.prefs.steamPublic = arg === 'public';
        this.savePrefs();
        return true;
      case 'mp-join':
        void this.join();
        return true;
      case 'mp-rejoin':
        void this.rejoin(false);
        return true;
      case 'mp-forget':
        this.saveResume(null);
        return true;
      case 'mp-cancel':
        this.cancel();
        return true;
      case 'mp-invite-yes':
        this.acceptInvite();
        return true;
      case 'mp-invite-no':
        this.invite = null;
        return true;
      case 'mp-seat':
        this.pickSeat(arg);
        return true;
      case 'mp-doctrine':
        this.pickDoctrine(arg);
        return true;
      case 'mp-diff':
        if (isDifficulty(arg) && this.patchSetup({ difficulty: arg })) {
          this.prefs.difficulty = arg;
          this.savePrefs();
        }
        return true;
      case 'mp-mode': {
        if (arg === 'campaign') {
          // Kampagne: das zuletzt eingestellte Kapitel, sonst das nächste offene des Hosts.
          const now = this.conn?.lobby.view.setup.campaign;
          this.setChapter(isChapterId(now) ? now : nextChapter(this.hooks.profile().campaign).id);
          return true;
        }
        const on = arg === 'coop';
        if ((arg === 'coop' || arg === 'versus') && this.patchSetup({ coop: on, campaign: '' })) {
          this.prefs.coop = on;
          this.savePrefs();
        }
        return true;
      }
      case 'mp-chapter':
        this.setChapter(arg);
        return true;
      case 'mp-map':
        // In der Kampagne gibt das Kapitel Karte und Hauptquartiere vor.
        if (isChapterId(this.conn?.lobby.view.setup.campaign)) return true;
        if (isMapId(arg) && this.patchSetup({ map: arg })) {
          this.prefs.map = arg;
          this.savePrefs();
        }
        return true;
      case 'mp-shuffle': {
        if (isChapterId(this.conn?.lobby.view.setup.campaign)) return true;
        const on = this.conn?.lobby.view.setup.shuffleHq !== true;
        if (this.patchSetup({ shuffleHq: on })) {
          this.prefs.shuffleHq = on;
          this.savePrefs();
        }
        return true;
      }
      case 'mp-ready': {
        const slot = this.conn?.lobby.localSlot;
        if (slot && slot.faction !== null) this.conn?.lobby.setReady(!slot.ready);
        return true;
      }
      case 'mp-start':
        this.startGame();
        return true;
      case 'mp-kick':
        this.conn?.lobby.kick(Number(arg));
        return true;
      case 'mp-friends':
        void this.inviteFriends();
        return true;
      case 'mp-open-address':
        void this.openAddress();
        return true;
      case 'mp-copy':
        if (copyText(arg)) {
          this.copied = arg;
          if (this.copiedTimer !== null) clearTimeout(this.copiedTimer);
          this.copiedTimer = setTimeout(() => {
            this.copied = null;
            this.hooks.changed();
          }, 2500);
        }
        return true;
      case 'mp-chat':
        if (this.conn?.lobby.sendChat(arg)) this.lobbyChat = '';
        return true;
      case 'mp-leave':
        this.leaveLobby();
        return true;
      case 'chat-open':
        if (this.net && !this.ended) this.chatOpen = true;
        return true;
      case 'chat-send':
        if (arg.trim() !== '') this.conn?.lobby.sendChat(arg);
        this.chatDraft = '';
        this.chatOpen = false;
        return true;
      case 'chat-close':
        this.chatOpen = false;
        return true;
      case 'net-event-toggle':
        this.eventCollapsed = !this.eventCollapsed;
        return true;
      case 'net-leave':
        this.leaveConfirm = true;
        return true;
      case 'net-leave-no':
        this.leaveConfirm = false;
        return true;
      case 'net-leave-yes':
      case 'net-exit':
      case 'net-giveup':
        this.leaveGame('intro');
        return true;
      case 'net-lobby':
        this.backToLobby();
        return true;
      case 'net-retry':
        if (this.reconnect) {
          this.reconnect = { attempt: 0, max: RECONNECT_ATTEMPTS, failed: false };
          this.tryReconnect();
        }
        return true;
      case 'net-kick':
        this.kickConfirm = Number(arg);
        return true;
      case 'net-kick-no':
        this.kickConfirm = null;
        return true;
      case 'net-kick-yes':
        this.conn?.lobby.kick(Number(arg));
        this.kickConfirm = null;
        return true;
      default:
        return false;
    }
  }

  // ------------------------------------------------------------ Hosten und Beitreten

  private savePrefs(): void {
    storage.setJson(STORAGE_KEYS.mp, this.prefs);
  }

  private loadResume(): ResumeInfo | null {
    if (this.resume && Date.now() - this.resume.at > RESUME_MAX_AGE_MS) this.resume = null;
    return this.resume;
  }

  private saveResume(info: ResumeInfo | null): void {
    this.resume = info;
    storage.setJson(STORAGE_KEYS.mpResume, info);
  }

  /** Prüft den Namen und merkt ihn sich. */
  private checkName(): string | null {
    const name = sanitizeName(this.prefs.name);
    if (name === null) {
      this.error = { key: 'ui.mp.error.name' };
      return null;
    }
    this.prefs.name = name;
    this.savePrefs();
    return name;
  }

  /** Der Name für Wege ohne Dialog (Einladung, Rückkehr): der eingetragene, sonst der von Steam. */
  private anyName(): string {
    return sanitizeName(this.prefs.name) ?? sanitizeName(this.steamStatus?.name) ?? sanitizeName(t('ui.mp.defaultName')) ?? 'Player';
  }

  private begin(busy: Msg): number {
    this.error = null;
    this.busy = busy;
    this.screen = 'busy';
    this.hooks.modal('mp');
    this.hooks.changed();
    return ++this.op;
  }

  private fail(error: Msg): void {
    this.busy = null;
    this.error = error;
    this.screen = 'menu';
    this.hooks.modal('mp');
    this.hooks.changed();
  }

  private cancel(): void {
    this.op++;
    this.busy = null;
    this.screen = 'menu';
    // Ein eben gestartetes eigenes Relay soll nicht ohne Lobby weiterlaufen, eine eben betretene Steam-Lobby nicht offen bleiben.
    if (!this.conn) this.settle(true, true);
    this.clearPresence();
  }

  /** Beendet alles, was dieser Rechner hostet oder bei Steam betreten hat. Wirft nie. */
  private async stopHosting(): Promise<void> {
    try {
      await this.steam?.leave();
    } catch {
      // Ohne Steam gibt es nichts zu verlassen.
    }
    try {
      await getDesktopBridge()?.host.stop();
    } catch {
      // Kein Relay, nichts zu beenden.
    }
  }

  /** Der Fehlercode aus „steam <code>: …“ bzw. „Steam: <code> (…)“, sonst null. */
  private steamCode(err: unknown): string | null {
    const text = err instanceof Error ? err.message : '';
    const m = /steam:?\s+([a-z-]+)/i.exec(text);
    return m ? m[1].toLowerCase() : null;
  }

  private failure(err: unknown, address: string): Msg {
    const reason = err instanceof LobbyError ? err.reason : 'connection';
    switch (reason) {
      case 'build':
      case 'protocol':
        return { key: 'ui.mp.error.build', params: { build: BUILD_ID } };
      case 'full':
      case 'in-progress':
      case 'no-host':
      case 'bad-token':
      case 'expired':
        return { key: `ui.mp.error.${reason}` };
      case 'bad-hello':
      case 'origin':
        return { key: 'ui.mp.error.refused' };
      default:
        break;
    }
    const code = this.steamCode(err);
    if (code !== null) {
      if (code === 'connect-failed') return { key: 'ui.mp.error.steam.connect-failed' };
      if (code === 'no-host' || code === 'no-lobby') return { key: 'ui.mp.error.steam.gone' };
      if (code === 'not-dynawarrior') return { key: 'ui.mp.error.steam.foreign' };
      if (code === 'unavailable') return { key: 'ui.mp.error.steam.unavailable' };
      return { key: 'ui.mp.error.steam.other', params: { code } };
    }
    return reason === 'timeout' ? { key: 'ui.mp.error.timeout', params: { address } } : { key: 'ui.mp.error.connection', params: { address } };
  }

  /** Verbindet per Adresse und meldet sich beim Relay an. Über Steam führen hostSteamLobby/joinSteamLobby. */
  private async connect(url: string, o: { name: string; hostKey?: string; resume?: { playerId: number; token: string } }): Promise<Lobby> {
    const lobby = new Lobby({ transport: new WebSocketTransport(url), name: o.name, build: BUILD_ID, hostKey: o.hostKey, resume: o.resume });
    try {
      await lobby.join();
    } catch (err) {
      lobby.dispose();
      throw err;
    }
    return lobby;
  }

  /** Hostet per Adresse (LAN, VPN, Portweiterleitung): startet das Relay mit WebSocket-Zugang. */
  private async host(): Promise<void> {
    const bridge = getDesktopBridge();
    const name = bridge ? this.checkName() : null;
    if (!bridge || name === null) return;
    const port = this.prefs.port.trim() === '' ? DEFAULT_PORT : Number(this.prefs.port);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      this.error = { key: 'ui.mp.error.port' };
      return;
    }
    // Das alte Relay wird unten abgewartet, bevor das neue startet (stop löst erst auf, wenn der Port frei ist).
    this.dropConn(true);
    const op = this.begin({ key: 'ui.mp.busy.hosting' });
    const address = `127.0.0.1:${port}`;
    try {
      // Immer ein frisches Relay: Eines aus einer früheren Lobby dieses Fensters wird beendet.
      await this.away;
      await this.stopHosting();
      const started = await bridge.host.start(port);
      if (op !== this.op) {
        if (started.ok && !this.conn) this.settle(true, false);
        return;
      }
      if (!started.ok) {
        this.fail(started.error === 'port-in-use' ? { key: 'ui.mp.error.portInUse', params: { port } } : { key: 'ui.mp.error.hostFailed', params: { detail: started.message } });
        return;
      }
      const route: Route = { kind: 'ws', url: `ws://127.0.0.1:${started.port}` };
      const lobby = await this.connect(route.url, { name, hostKey: started.hostKey });
      if (op !== this.op) {
        lobby.leave();
        lobby.dispose();
        if (!this.conn) this.settle(true, false);
        return;
      }
      this.attach({
        lobby, route, address, hostKey: started.hostKey, owned: true, port: started.port,
        hosted: this.addresses(started.addresses, started.port), steamLobby: null, steamType: null,
      });
    } catch (err) {
      if (op !== this.op) return;
      this.settle(true, false);
      this.fail(err instanceof LobbyError ? this.failure(err, address) : { key: 'ui.mp.error.hostFailed', params: { detail: err instanceof Error ? err.message : String(err) } });
    }
  }

  private addresses(list: { address: string }[], port: number): string[] {
    return list.map((a) => (port === DEFAULT_PORT ? a.address : `${a.address}:${port}`));
  }

  /** Hostet über Steam: Freunde treten über Einladung oder die Freundesliste bei, ohne Adresse und Port. */
  private async hostSteam(): Promise<void> {
    const steam = this.steam;
    if (!steam || !this.steamReady) return;
    const name = this.checkName();
    if (name === null) return;
    this.dropConn(true);
    const op = this.begin({ key: 'ui.mp.busy.hosting' });
    try {
      await this.away;
      await this.stopHosting();
      const hosted = await hostSteamLobby({ steam, name, build: BUILD_ID, type: this.prefs.steamPublic ? 'public' : 'friends', maxPlayers: MAX_SEATS });
      if (op !== this.op) {
        hosted.lobby.leave();
        hosted.lobby.dispose();
        if (!this.conn) this.settle(true, false);
        return;
      }
      this.attach({
        lobby: hosted.lobby, route: { kind: 'steam', lobbyId: hosted.lobbyId }, address: '', hostKey: hosted.hostKey,
        owned: true, port: DEFAULT_PORT, hosted: null, steamLobby: hosted.lobbyId, steamType: hosted.type,
      });
    } catch (err) {
      if (op !== this.op) return;
      this.settle(true, false);
      this.fail(this.failure(err, 'Steam'));
    }
  }

  /** Der Steam-Host macht dieselbe Lobby zusätzlich per Adresse erreichbar (LAN, Mitspieler ohne Steam). */
  private async openAddress(): Promise<void> {
    const conn = this.conn;
    const bridge = getDesktopBridge();
    if (!conn || !bridge || !conn.owned || conn.hosted) return;
    const port = /^\d{4,5}$/.test(this.prefs.port) ? Number(this.prefs.port) : DEFAULT_PORT;
    try {
      const started = await bridge.host.start(port);
      if (conn !== this.conn) return;
      if (!started.ok) {
        this.setNotice(started.error === 'port-in-use' ? { key: 'ui.mp.error.portInUse', params: { port } } : { key: 'ui.mp.error.hostFailed', params: { detail: started.message } });
      } else {
        conn.port = started.port;
        conn.hosted = this.addresses(started.addresses, started.port);
      }
    } catch (err) {
      this.setNotice({ key: 'ui.mp.error.hostFailed', params: { detail: err instanceof Error ? err.message : String(err) } });
    }
    this.hooks.changed();
  }

  /** Öffnet Steams Einladungsdialog. Wer per Adresse hostet, bekommt dafür erst eine Steam-Lobby an sein Relay. */
  private async inviteFriends(): Promise<void> {
    const conn = this.conn;
    const steam = this.steam;
    if (!conn || !steam || !this.steamReady) return;
    try {
      if (conn.steamLobby === null) {
        if (!conn.owned) return;
        const created = await steam.createLobby({ build: BUILD_ID, type: this.prefs.steamPublic ? 'public' : 'friends', maxPlayers: MAX_SEATS });
        if (conn !== this.conn) return;
        if (!created.ok) {
          this.setNotice({ key: 'ui.mp.error.steam.other', params: { code: created.error } });
          this.hooks.changed();
          return;
        }
        conn.steamLobby = created.lobbyId;
        conn.steamType = created.type;
        this.lobbyPresence(conn);
      }
      const result = await steam.invite();
      if (conn !== this.conn) return;
      if (!result.ok) this.setNotice({ key: 'ui.mp.error.steam.other', params: { code: result.error } });
      // Ohne Overlay erscheint kein Dialog: sagen, wie es trotzdem geht.
      else this.steamNote = result.overlay ? null : { key: 'ui.lobby.inviteHint' };
    } catch {
      this.setNotice({ key: 'ui.mp.error.steam.other', params: { code: 'failed' } });
    }
    this.hooks.changed();
  }

  /** Zerlegt die Eingabe „adresse[:port][#hostschlüssel]“. */
  private target(input: string): { route: { kind: 'ws'; url: string }; address: string; hostKey?: string } | null {
    const [raw, key] = input.trim().split('#');
    const url = parseRelayAddress(raw ?? '');
    if (url === null) return null;
    return { route: { kind: 'ws', url }, address: shown(url), hostKey: key && /^[A-Za-z0-9_-]{8,64}$/.test(key) ? key : undefined };
  }

  private async join(): Promise<void> {
    const name = this.checkName();
    if (name === null) return;
    const target = this.target(this.prefs.address);
    if (!target) {
      this.error = { key: 'ui.mp.error.address' };
      return;
    }
    this.savePrefs();
    this.dropConn(true);
    const op = this.begin({ key: 'ui.mp.busy.joining', params: { address: target.address } });
    try {
      await this.away;
      const lobby = await this.connect(target.route.url, { name, hostKey: target.hostKey });
      if (op !== this.op) {
        lobby.leave();
        lobby.dispose();
        return;
      }
      this.attach({ lobby, ...target, owned: false, port: DEFAULT_PORT, hosted: null, steamLobby: null, steamType: null });
    } catch (err) {
      if (op === this.op) this.fail(this.failure(err, target.address));
    }
  }

  // ------------------------------------------------------------ Einladungen über Steam

  /** Steam meldet: Einladung angenommen oder „Spiel beitreten“ gewählt. */
  private onJoinRequest(lobbyId: string): void {
    if (this.conn?.steamLobby === lobbyId && !this.ended) return;
    // Am Titelbild gilt die Einladung sofort; wer gerade spielt oder in einer Lobby sitzt, wird gefragt.
    if (!this.conn && !this.net && this.hooks.idle()) void this.joinSteam(lobbyId);
    else this.invite = lobbyId;
    this.hooks.changed();
  }

  private acceptInvite(): void {
    const lobbyId = this.invite;
    this.invite = null;
    if (lobbyId === null) return;
    if (this.net) this.leaveGame('mp');
    else if (this.conn) this.dropConn(true);
    else this.hooks.leaveSolo();
    void this.joinSteam(lobbyId);
  }

  /** Tritt der Steam-Lobby eines Freundes bei und landet in derselben Lobby wie beim Beitritt per Adresse. */
  private async joinSteam(lobbyId: string): Promise<void> {
    const steam = this.steam;
    if (!steam) return;
    const name = this.anyName();
    this.prefs.name = name;
    this.dropConn(true);
    const op = this.begin({ key: 'ui.mp.busy.steamJoining' });
    try {
      // Erst wenn das Verlassen von eben durch ist: Steam lässt nur eine Lobby zur selben Zeit zu.
      await this.away;
      const joined = await joinSteamLobby({ steam, lobbyId, name, build: BUILD_ID });
      if (op !== this.op) {
        joined.lobby.leave();
        joined.lobby.dispose();
        if (!this.conn) this.settle(false, true);
        return;
      }
      this.savePrefs();
      this.attach({
        lobby: joined.lobby, route: { kind: 'steam', lobbyId }, address: '', owned: false, port: DEFAULT_PORT, hosted: null,
        steamLobby: lobbyId, steamType: null,
      });
    } catch (err) {
      if (op === this.op) this.fail(this.failure(err, 'Steam'));
    }
  }

  /** Zurück in eine laufende Partie, deren Platz noch gehalten wird (Programm neu gestartet, Seite neu geladen). */
  private async rejoin(auto: boolean): Promise<void> {
    const info = this.loadResume();
    if (!info) return;
    const steamRoute = info.route.kind === 'steam' ? info.route : null;
    const op = auto ? ++this.op : this.begin(steamRoute ? { key: 'ui.mp.busy.steamJoining' } : { key: 'ui.mp.busy.rejoining', params: { address: info.address } });
    const resume = { playerId: info.playerId, token: info.token };
    try {
      await this.away;
      let lobby: Lobby;
      if (info.route.kind === 'ws') {
        lobby = await this.connect(info.route.url, { name: this.anyName(), hostKey: info.hostKey, resume });
      } else {
        const steam = this.steam;
        if (!steam) throw new LobbyError('connection', 'steam unavailable');
        // Die eigene Steam-Lobby, deren Relay in diesem Programm noch läuft (Fenster neu geladen): als Host zurück.
        const mine = info.owned && (await getSteamStatus(steam)).lobbyId === info.route.lobbyId;
        lobby = mine
          ? (await hostSteamLobby({ steam, name: this.anyName(), build: BUILD_ID, resume })).lobby
          : (await joinSteamLobby({ steam, lobbyId: info.route.lobbyId, name: this.anyName(), build: BUILD_ID, resume })).lobby;
      }
      if (op !== this.op) {
        // Nur die Verbindung schließen: Der Platz bleibt für einen späteren Versuch reserviert.
        lobby.dispose();
        lobby.transport.close('cancelled');
        return;
      }
      const conn: NewConn = {
        lobby, route: info.route, address: info.address, hostKey: info.hostKey, owned: info.owned, port: info.port, hosted: null,
        steamLobby: steamRoute?.lobbyId ?? null, steamType: null,
      };
      if (lobby.view.status !== 'game') {
        // Das Relay hat inzwischen eine neue Lobby: Dort sind wir jetzt ein gewöhnlicher Teilnehmer.
        this.saveResume(null);
        if (this.net) this.quitNet('lobby');
        this.attach(conn);
        return;
      }
      this.adopt(conn);
      const start = lobby.startInfo;
      if (start) this.beginGame(start);
    } catch (err) {
      if (op !== this.op) return;
      const reason = err instanceof LobbyError ? err.reason : 'connection';
      const code = this.steamCode(err);
      const fatal = reason === 'bad-token' || reason === 'expired' || reason === 'in-progress' || reason === 'build' || reason === 'protocol' || reason === 'full'
        || code === 'no-host' || code === 'no-lobby' || code === 'not-dynawarrior';
      // Ein eigenes Relay, das nicht mehr antwortet, ist mit dem Programm beendet worden.
      if (fatal || info.owned) this.saveResume(null);
      if (auto) {
        if (fatal) this.endGame({ key: 'ui.net.ended.seat' });
        else this.retryLater(() => void this.rejoin(true));
        return;
      }
      this.fail(this.failure(err, info.address));
    }
  }

  /** Übernimmt eine Verbindung als die aktuelle und hört auf ihre Ereignisse. */
  private adopt(conn: NewConn): Conn {
    const old = this.conn;
    if (old) {
      this.conn = null;
      old.off();
      if (old.lobby !== conn.lobby) old.lobby.dispose();
    }
    const full: Conn = { ...conn, off: () => undefined };
    full.off = conn.lobby.on((e) => this.onLobby(full, e));
    this.conn = full;
    return full;
  }

  /** Eine frisch betretene Lobby anzeigen und die eigenen Vorgaben melden. */
  private attach(conn: NewConn): void {
    const full = this.adopt(conn);
    this.busy = null;
    this.error = null;
    this.notice = null;
    this.steamNote = null;
    this.chat = [];
    this.lobbyChat = '';
    this.roster = new Map();
    this.screen = 'lobby';
    this.hooks.modal('lobby');
    this.claimDefaults(full);
    this.noteRoster(full);
    this.lobbyPresence(full);
    this.hooks.changed();
  }

  /** Meldet Doktrin und Wunschkonzern; der Host setzt außerdem die Einstellungen. */
  private claimDefaults(conn: Conn): void {
    const lobby = conn.lobby;
    const view = lobby.view;
    if (view.status !== 'lobby') return;
    const profile = this.hooks.profile();
    const doctrine = isUnlocked(profile, this.prefs.doctrine) ? this.prefs.doctrine : DEFAULT_DOCTRINE;
    lobby.setPlayerSetup(this.playerSetup(doctrine));
    const taken = new Set(view.slots.filter((s) => s !== null && s.id !== view.localId).map((s) => s?.faction));
    const corp = taken.has(this.prefs.corp) ? FACTION_IDS.find((f) => !taken.has(f)) : this.prefs.corp;
    if (corp) lobby.setFaction(corp);
    if (view.isHost && !isDifficulty(view.setup.difficulty)) {
      lobby.setSetup({ ...view.setup, difficulty: this.prefs.difficulty, map: this.prefs.map, shuffleHq: this.prefs.shuffleHq, coop: this.prefs.coop });
    }
  }

  /**
   * Ändert einzelne Einstellungen der Partie (nur der Host). Das Protokoll ersetzt die Einstellungen immer
   * als Ganzes, also geht der bisherige Stand mit: Wer hier nur sein Feld schickte, löschte die anderen.
   */
  private patchSetup(patch: Record<string, string | boolean | number>): boolean {
    const lobby = this.conn?.lobby;
    return !!lobby && lobby.setSetup({ ...lobby.view.setup, ...patch });
  }

  /** Was jeder Spieler der Lobby über sich meldet: seine Doktrin und, für die Kampagne, seinen Veteranen. */
  private playerSetup(doctrine: string): Record<string, string | { name: string; cls: string; level: number; stats: Record<string, number>; trait: string }> {
    const vet = this.hooks.profile().campaign?.veteran;
    return vet ? { doctrine, veteran: { name: vet.name, cls: vet.cls, level: vet.level, stats: { ...vet.stats }, trait: vet.trait ?? '' } } : { doctrine };
  }

  /**
   * Kampagne (nur der Host): stellt ein Kapitel ein. Der Host darf anbieten, was er selbst freigeschaltet hat;
   * offene Posten und der Pakt aus Kapitel 5 kommen aus seinem Profil und stehen in den Einstellungen der Lobby,
   * damit jeder Rechner dieselbe Partie aufbaut.
   */
  private setChapter(id: string): boolean {
    const ch = chapterById(id);
    const progress = this.hooks.profile().campaign;
    if (!ch || !chapterUnlocked(progress, ch)) return false;
    return this.patchSetup({ coop: true, campaign: ch.id, map: ch.map, shuffleHq: false, pact: pactFor(progress, ch), debt: debtBefore(progress, ch) });
  }

  /**
   * Kampagne, zurück in der Lobby: Der Host stellt das nächste Kapitel ein, wenn das gespielte jetzt abgeschlossen
   * ist, und frischt in jedem Fall die Übernahmen auf; jeder Spieler meldet seinen (vielleicht neuen) Veteranen.
   */
  private refreshCampaign(conn: Conn): void {
    const view = conn.lobby.view;
    const profile = this.hooks.profile();
    const slot = conn.lobby.localSlot;
    if (slot) conn.lobby.setPlayerSetup(this.playerSetup(doctrineById(slot.setup.doctrine)?.id ?? DEFAULT_DOCTRINE));
    const ch = chapterById(view.setup.campaign);
    if (!ch || !view.isHost) return;
    const done = !!profile.campaign?.chapters[ch.id];
    const next = done ? nextChapter(profile.campaign) : ch;
    this.setChapter(next.index > ch.index ? next.id : ch.id);
  }

  /**
   * Löst die aktuelle Verbindung. leave: den Platz aufgeben. away: auch alles Drumherum beenden –
   * das eigene Relay (damit endet die Lobby für alle) bzw. die Mitgliedschaft in der Steam-Lobby.
   */
  private dropConn(leave: boolean, away = leave): void {
    const conn = this.conn;
    if (!conn) return;
    this.conn = null;
    conn.off();
    if (leave) conn.lobby.leave();
    conn.lobby.dispose();
    if (!away) return;
    this.settle(conn.owned, conn.route.kind === 'steam');
    this.clearPresence();
  }

  /** Beendet im Hintergrund das eigene Relay bzw. die Mitgliedschaft in der Steam-Lobby; `away` wartet darauf. */
  private settle(owned: boolean, steamGuest: boolean): void {
    // stopHosting verlässt auch eine fremde Steam-Lobby; für den Gast per Adresse gibt es nichts zu tun.
    if (owned || steamGuest) this.away = this.away.then(() => (owned ? this.stopHosting() : this.steam?.leave().then(() => undefined, () => undefined)));
  }

  // ------------------------------------------------------------------------ Lobby

  private pickSeat(arg: string): void {
    const lobby = this.conn?.lobby;
    const slot = lobby?.localSlot;
    if (!lobby || !slot || !isCorp(arg) || slot.faction === arg) return;
    // Kampagne: nur die Konzerne, die das Kapitel den Menschen gibt.
    const chapter = chapterById(lobby.view.setup.campaign);
    if (chapter && !chapter.corps.includes(arg)) return;
    if (slot.ready && lobby.view.hostId !== slot.id) return;
    if (lobby.setFaction(arg)) {
      this.prefs.corp = arg;
      this.savePrefs();
    }
  }

  private pickDoctrine(arg: string): void {
    const lobby = this.conn?.lobby;
    const doctrine = doctrineById(arg);
    if (!lobby || !doctrine || !isUnlocked(this.hooks.profile(), doctrine.id)) return;
    if (lobby.setPlayerSetup(this.playerSetup(doctrine.id))) {
      this.prefs.doctrine = doctrine.id;
      this.savePrefs();
    }
  }

  private startGame(): void {
    const lobby = this.conn?.lobby;
    if (!lobby || !this.lobbyView()?.canStart) return;
    const seed = this.seed === '' ? undefined : Math.min(LIMITS.maxSeed, Number(this.seed));
    lobby.start(seed !== undefined && Number.isFinite(seed) ? seed : undefined);
  }

  private leaveLobby(): void {
    this.op++;
    this.dropConn(true);
    this.screen = 'menu';
    this.error = null;
    this.hooks.modal('mp');
  }

  private setNotice(notice: Msg | null): void {
    this.notice = notice;
    if (this.noticeTimer !== null) clearTimeout(this.noticeTimer);
    this.noticeTimer = notice
      ? setTimeout(() => {
          this.notice = null;
          this.hooks.changed();
        }, 4500)
      : null;
  }

  private line(msg: Msg): void {
    this.push({ name: '', color: '', text: null, msg, at: performance.now() });
  }

  private push(line: ChatLine): void {
    this.chat.push(line);
    if (this.chat.length > CHAT_LIMIT) this.chat.splice(0, this.chat.length - CHAT_LIMIT);
  }

  /** Wer kam, wer ging: als Zeile im Lobby-Chat. */
  private noteRoster(conn: Conn): void {
    const view = conn.lobby.view;
    const now = new Map<number, string>();
    for (const s of view.slots) if (s) now.set(s.id, s.name);
    if (this.roster.size > 0) {
      for (const [id, name] of now) if (!this.roster.has(id)) this.line({ key: 'ui.lobby.joined', params: { name } });
      for (const [id, name] of this.roster) if (!now.has(id)) this.line({ key: 'ui.lobby.left', params: { name } });
    }
    this.roster = now;
  }

  private colorOf(playerId: number): string {
    const corp = this.net ? this.net.corpOf(playerId) : this.conn?.lobby.view.slots[playerId]?.faction;
    return isCorp(corp) ? FACTIONS[corp].color : '#c8d6e5';
  }

  private onLobby(conn: Conn, e: LobbyEvent): void {
    if (conn !== this.conn) return;
    switch (e.type) {
      case 'change':
        if (!this.net && e.view.status === 'lobby') {
          this.noteRoster(conn);
          this.lobbyPresence(conn);
        }
        break;
      case 'chat':
        this.push({ name: e.entry.name, color: this.colorOf(e.entry.from), text: e.entry.text, msg: null, at: performance.now() });
        break;
      case 'start':
        this.beginGame(e.start);
        return;
      case 'reopen':
        // Der Host hat alle aus der beendeten Partie zurück in die Lobby geholt.
        if (this.net) this.returnToLobby(conn, true);
        return;
      case 'error':
        if (!this.net) this.setNotice(hasKey(`ui.lobby.error.${e.code}`) ? { key: `ui.lobby.error.${e.code}` } : { key: 'ui.lobby.error.other', params: { code: e.code } });
        break;
      case 'closed':
        if (this.net) this.onGameClosed(e.reason);
        else this.onLobbyClosed(e.reason);
        break;
    }
    this.hooks.changed();
  }

  private onLobbyClosed(reason: ByeReason | 'connection-lost' | 'left'): void {
    if (reason === 'left' || this.screen !== 'lobby') return;
    this.dropConn(true);
    this.fail({ key: reason === 'kicked' ? 'ui.mp.error.kicked' : reason === 'host-left' || reason === 'shutdown' ? 'ui.mp.error.hostLeft' : 'ui.mp.error.lost' });
  }

  // ----------------------------------------------------------------------- Partie

  private resetGameUi(): void {
    this.chatOpen = false;
    this.chatDraft = '';
    this.stalled = [];
    this.offlineSince.clear();
    this.gone.clear();
    this.pausedBy = null;
    this.wasPaused = true;
    this.wasSpeed = 1;
    this.stopReconnect();
    this.ended = null;
    this.hostGone = false;
    this.leaving = false;
    this.eventSeen = null;
    this.eventCollapsed = false;
    this.kickConfirm = null;
    this.leaveConfirm = false;
  }

  private beginGame(start: StartInfo): void {
    const conn = this.conn;
    if (!conn) return;
    let net: NetSession;
    try {
      net = new NetSession(conn.lobby, start);
    } catch (err) {
      this.dropConn(true);
      this.fail({ key: 'ui.mp.error.hostFailed', params: { detail: err instanceof Error ? err.message : String(err) } });
      return;
    }
    const returning = this.net !== null;
    this.net = net;
    this.resetGameUi();
    if (!returning) this.chat = [];
    this.busy = null;
    this.error = null;
    this.screen = 'menu';
    const resume = conn.lobby.resumeInfo;
    if (resume) this.saveResume({ route: conn.route, address: conn.address, hostKey: conn.hostKey, owned: conn.owned, port: conn.port, ...resume, at: Date.now() });
    this.presence(steamPresenceGame(0, DIFFICULTY_BY_ID[net.plan.difficulty].name, conn.steamLobby ? { lobbyId: conn.steamLobby, players: net.plan.players.length } : null), true);
    net.on((e) => this.onSession(net, e));
    // Erst einsetzen, dann den Takt starten: Signale der Simulation brauchen die neue Sitzung.
    this.hooks.openNet(net);
    net.start();
    this.hooks.changed();
  }

  private nameOf(playerId: number): string {
    return this.net?.player(playerId)?.name ?? `#${playerId + 1}`;
  }

  private corpName(playerId: number): string {
    const corp = this.net?.corpOf(playerId);
    return corp ? FACTIONS[corp].name : '';
  }

  private onSession(net: NetSession, e: LockstepEvent): void {
    if (net !== this.net) return;
    const over = net.state.result !== null;
    switch (e.type) {
      case 'turn':
        return;
      case 'stall':
        this.stalled = e.waitingFor;
        break;
      case 'peer':
        if (e.connected) this.offlineSince.delete(e.player);
        else if (!this.offlineSince.has(e.player)) this.offlineSince.set(e.player, performance.now());
        if (e.gone) this.gone.add(e.player);
        if (e.player === net.hostId && e.gone && over) this.hostGone = true;
        break;
      case 'dropped': {
        const params = { name: this.nameOf(e.player), corp: this.corpName(e.player) };
        const key = over ? 'ui.net.toast.gone' : this.gone.has(e.player) ? 'ui.net.toast.left' : 'ui.net.toast.dropped';
        this.hooks.toast(t(key, params), 'bad');
        this.line({ key, params });
        this.offlineSince.delete(e.player);
        break;
      }
      case 'rejoined': {
        const params = { name: this.nameOf(e.player), corp: this.corpName(e.player) };
        this.gone.delete(e.player);
        this.hooks.toast(t('ui.net.toast.rejoined', params), 'major');
        this.line({ key: 'ui.net.toast.rejoined', params });
        break;
      }
      case 'desync':
        if (e.local) this.hooks.toast(t('ui.net.toast.desync'), 'weird');
        else if (net.isHost) this.hooks.toast(t('ui.net.toast.desyncPeer', { name: this.nameOf(e.player) }), 'weird');
        break;
      case 'resync':
        // Pause und Tempo kommen mit dem Schnappschuss; wer pausiert hat, weiß er nicht.
        if (net.paused !== this.wasPaused) this.pausedBy = null;
        this.wasPaused = net.paused;
        this.wasSpeed = net.speed;
        if (e.reason === 'desync' || e.reason === 'gap') this.hooks.toast(t('ui.net.toast.resynced'), 'major');
        else if (e.reason === 'reconnect') this.hooks.toast(t('ui.net.toast.reconnected'), 'major');
        break;
      case 'control': {
        const name = this.nameOf(e.by);
        if (e.paused !== this.wasPaused) {
          this.line({ key: e.paused ? 'ui.net.sys.paused' : 'ui.net.sys.resumed', params: { name } });
          this.pausedBy = e.paused ? name : null;
        }
        if (e.speed !== this.wasSpeed) this.line({ key: 'ui.net.sys.speed', params: { name, speed: e.speed } });
        this.wasPaused = e.paused;
        this.wasSpeed = e.speed;
        break;
      }
      case 'host':
        this.hooks.toast(t('ui.net.toast.host', { name: this.nameOf(e.hostId) }), 'major');
        break;
      case 'ended':
        this.onSessionEnded(e.reason);
        break;
      case 'error':
        if (import.meta.env.DEV) console.warn('[net]', e.code, e.detail);
        break;
      case 'status':
        break;
    }
    this.hooks.changed();
  }

  /** Die Verbindung zur Lobby ist während der Partie zu. */
  private onGameClosed(reason: ByeReason | 'connection-lost' | 'left'): void {
    if (this.leaving || reason === 'left') return;
    switch (reason) {
      case 'connection-lost':
        this.startReconnect();
        break;
      case 'kicked':
        this.saveResume(null);
        this.endGame({ key: 'ui.net.ended.kicked' });
        break;
      case 'host-left':
      case 'shutdown':
        this.saveResume(null);
        this.endGame({ key: 'ui.net.ended.host-left' });
        break;
      case 'replaced':
        this.endGame({ key: 'ui.net.ended.replaced' });
        break;
      default:
        // Das Relay hat die Verbindung beendet (z. B. zu lange still): mit dem gehaltenen Platz neu einsteigen.
        if (!this.reconnect) this.reconnect = { attempt: 1, max: RECONNECT_ATTEMPTS, failed: false };
        this.retryLater(() => void this.rejoin(true));
        break;
    }
  }

  private onSessionEnded(reason: string): void {
    if (this.leaving || reason === 'left' || reason === 'disposed') return;
    // Zurück in die Lobby: Das meldet die Lobby selbst (onLobby), die Sitzung endet nur mit.
    if (reason === 'reopened') return;
    if (reason === 'relay-reset') {
      // Das Relay ist zurück in der Lobby (alle anderen sind schon dort), während wir getrennt waren.
      const conn = this.conn;
      if (conn) this.returnToLobby(conn, false);
      else this.leaveGame('mp');
      return;
    }
    if (reason === 'no-state') this.endGame({ key: 'ui.net.ended.other', params: { reason } });
    // Alle anderen Gründe kommen auch als Ende der Lobby-Verbindung an (onGameClosed).
  }

  /** Die Partie ist für diesen Rechner vorbei. Nach regulärem Spielende bleibt die Schlussbilanz stehen. */
  private endGame(msg: Msg): void {
    this.stopReconnect();
    this.chatOpen = false;
    if (this.net?.state.result) {
      this.hostGone = true;
      return;
    }
    this.ended = msg;
  }

  private stopReconnect(): void {
    this.reconnect = null;
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private retryLater(fn: () => void): void {
    const r = this.reconnect;
    if (!r) return;
    if (r.attempt >= r.max) {
      r.failed = true;
      this.hooks.changed();
      return;
    }
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.reconnect !== r) return;
      r.attempt++;
      this.hooks.changed();
      fn();
    }, RECONNECT_DELAY_MS);
  }

  private startReconnect(): void {
    if (this.reconnect) return;
    this.reconnect = { attempt: 0, max: RECONNECT_ATTEMPTS, failed: false };
    this.tryReconnect();
  }

  /** Verbindung weg, Sitzung lebt: neu verbinden; den Zustand holt sich die Sitzung danach selbst. */
  private tryReconnect(): void {
    const conn = this.conn;
    const r = this.reconnect;
    if (!conn || !this.net || !r) return;
    if (this.net.status === 'ended') {
      // Die alte Sitzung ist nicht mehr zu retten: mit dem gehaltenen Platz frisch einsteigen.
      r.attempt = Math.max(1, r.attempt);
      void this.rejoin(true);
      return;
    }
    if (r.attempt === 0) r.attempt = 1;
    this.hooks.changed();
    conn.lobby.reconnect().then(
      () => {
        if (this.reconnect !== r) return;
        this.stopReconnect();
        this.hooks.changed();
      },
      (err: unknown) => {
        if (this.reconnect !== r || conn !== this.conn) return;
        const reason = err instanceof LobbyError ? err.reason : 'connection';
        const code = this.steamCode(err);
        if (reason === 'bad-token' || reason === 'expired' || reason === 'in-progress' || reason === 'build' || reason === 'protocol' || code === 'no-host' || code === 'no-lobby') {
          this.saveResume(null);
          this.endGame({ key: code ? 'ui.net.ended.host-left' : 'ui.net.ended.seat' });
          this.hooks.changed();
          return;
        }
        this.retryLater(() => this.tryReconnect());
      },
    );
  }

  /** Löst die Netzsitzung auf und kehrt zum Einzelspiel-Hintergrund zurück. */
  private quitNet(next: MpModal): void {
    this.stopReconnect();
    this.net = null;
    this.resetGameUi();
    this.chat = [];
    this.hooks.closeNet(next);
  }

  /** Verlässt die Partie endgültig. Betreibt dieser Rechner das Relay, endet sie für alle. */
  private leaveGame(next: MpModal): void {
    this.op++;
    this.leaving = true;
    this.net?.leave();
    this.saveResume(null);
    this.dropConn(true);
    this.clearPresence();
    this.screen = 'menu';
    this.error = null;
    this.busy = null;
    this.quitNet(next);
  }

  /** Darf dieser Rechner alle zurück in die Lobby holen? Nur der Host, nur mit stehender Verbindung. */
  private canReopen(): boolean {
    const view = this.conn?.lobby.view;
    return this.net !== null && view !== undefined && view.status === 'game' && view.isHost;
  }

  /**
   * Nach der Schlussbilanz zurück in die Lobby, mit denselben Leuten auf denselben Plätzen. Der Host
   * bittet das Relay darum (`reopen`); es bestätigt allen zugleich, und jeder – auch wer noch auf
   * der Schlussbilanz steht – landet über returnToLobby in der Lobby. Niemand wird getrennt.
   */
  private backToLobby(): void {
    if (this.canReopen()) this.conn?.lobby.reopen();
  }

  /** Die Partie ist vorbei, die Verbindung steht: dieselbe Lobby wieder anzeigen. */
  private returnToLobby(conn: Conn, together: boolean): void {
    this.saveResume(null);
    this.quitNet('lobby');
    if (conn.lobby.view.status !== 'lobby') {
      this.dropConn(true);
      this.fail({ key: 'ui.mp.error.lost' });
      return;
    }
    this.attach(conn);
    this.refreshCampaign(conn);
    if (together) this.line({ key: 'ui.lobby.reopened' });
    this.hooks.changed();
  }
}
