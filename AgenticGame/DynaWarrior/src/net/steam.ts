/**
 * Steam aus Sicht des Spielfensters: Typen der Brücke `window.dwDesktop.steam`
 * (`desktop/preload.cjs` → `desktop/steam.cjs`) und die bequemen Einstiege für die
 * Oberfläche. Anleitung mit Beispielen: `docs/STEAM-INTEGRATION.md`.
 *
 * Grundregel: Nichts hier setzt voraus, dass Steam läuft. `getSteamBridge()` liefert `null`
 * im Browser; im Desktop-Programm ohne Steam antwortet jede Funktion mit
 * `{ ok: false, error: 'unavailable', reason, message }`. Die Oberfläche fragt einmal
 * `status()` und blendet die Steam-Knöpfe entsprechend ein oder aus – Hosten und Beitreten
 * per Adresse (`Multiplayer.host()`/`join()` in `src/multiplayer.ts`) funktionieren immer.
 *
 * SteamIDs und Lobby-Kennungen sind 64-Bit-Zahlen und reisen deshalb als Dezimaltext.
 */

import { Lobby, LobbyError } from './lobby';
import { PROTOCOL_VERSION } from './protocol';
import type { Unsubscribe } from './transport';
import { SteamTransport, type SteamTransportOptions } from './steamTransport';

// ------------------------------------------------------------------------ Typen

/** Warum Steam nicht zur Verfügung steht (`ok`: es steht zur Verfügung). */
export type SteamAvailability =
  | 'ok'
  /** Abgeschaltet per `--dw-no-steam` oder `DW_STEAM=0`. */
  | 'disabled'
  /** Die Bindung (steamworks.js) fehlt oder lässt sich nicht laden. */
  | 'module-missing'
  /** Der Steam-Client läuft nicht oder ist nicht installiert. */
  | 'steam-not-running'
  | 'version-mismatch'
  /** Das angemeldete Konto besitzt das Spiel nicht. */
  | 'not-owned'
  | 'init-failed'
  | 'not-initialised';

export interface SteamStatus {
  available: boolean;
  reason: SteamAvailability;
  /** Text der Bindung zum Grund (englisch, für Logs – nicht für Spieler gedacht). */
  message: string;
  appId: number;
  /** Wahr, solange der Platzhalter 480 (Spacewar) eingetragen ist. */
  devAppId: boolean;
  steamId: string | null;
  /** Anzeigename des angemeldeten Spielers; bietet sich als Vorgabe für den Spielernamen an. */
  name: string;
  /** Wahr, wenn das Overlay eingeschaltet wurde (nötig für den Einladungsdialog). */
  overlay: boolean;
  cloud: { account: boolean; app: boolean };
  lobbyId: string | null;
  role: 'host' | 'guest' | null;
}

export type SteamErrorCode =
  | 'unavailable'
  | 'bad-argument'
  | 'busy'
  /** Schon in einer anderen Lobby. */
  | 'in-lobby'
  /** Als Host kann man keiner anderen Lobby beitreten: erst das Hosten beenden. */
  | 'hosting'
  | 'no-lobby'
  /** Die Lobby gehört nicht zu DynaWarrior (kann mit der Test-App 480 vorkommen). */
  | 'not-dynawarrior'
  /** Der Host hat die Lobby verlassen; sein Relay gibt es nicht mehr. */
  | 'no-host'
  | 'cancelled'
  /** Die P2P-Verbindung zum Host kam nicht zustande. */
  | 'connect-failed'
  | 'cloud-disabled'
  | 'steam-failed';

export interface SteamFailure {
  ok: false;
  error: SteamErrorCode;
  message?: string;
  /** Nur bei `unavailable`: der Grund aus `SteamStatus.reason`. */
  reason?: SteamAvailability;
}

export type SteamResult<T = object> = ({ ok: true } & T) | SteamFailure;

/** `friends`: Freunde sehen "Spiel beitreten". `public`: zusätzlich in der Lobby-Liste. `private`: nur per Einladung. */
export type SteamLobbyType = 'friends' | 'public' | 'private';

/**
 * Was der Host über seine Lobby veröffentlicht. Die Werte stammen von einem fremden Rechner:
 * nur als Text anzeigen, nie als HTML einsetzen.
 */
export interface SteamLobbyMeta {
  isDynaWarrior: boolean;
  protocol: number | null;
  /** Build-Kennung des Hosts; nur gleiche Kennungen können zusammen spielen. */
  build: string | null;
  version: string;
  /** Belegte Plätze im Spiel (nicht: Mitglieder der Steam-Lobby). */
  players: number | null;
  maxPlayers: number | null;
  /** `game`: Die Partie läuft; neue Spieler werden abgewiesen, nur Rückkehrer kommen hinein. */
  phase: 'lobby' | 'game';
  /** Anzeigename des Hosts. */
  host: string;
}

export interface SteamLobbyMember {
  steamId: string;
  isOwner: boolean;
  isSelf: boolean;
}

export interface SteamLobbyInfo {
  lobbyId: string;
  role: 'host' | 'guest';
  /** Beim Gast `unknown`: Steam verrät die Art der Lobby nur dem, der sie angelegt hat. */
  type: SteamLobbyType | 'unknown';
  /** SteamID des Hosts (bleibt auch stehen, wenn er gegangen ist). */
  ownerId: string;
  /** Wahr, sobald der Host die Lobby verlassen hat: Sein Relay gibt es nicht mehr, die Lobby ist am Ende. */
  hostGone: boolean;
  selfId: string | null;
  memberLimit: number;
  members: SteamLobbyMember[];
  meta: SteamLobbyMeta;
}

export interface SteamLobbyListEntry {
  lobbyId: string;
  members: number;
  memberLimit: number;
  meta: SteamLobbyMeta;
}

export type SteamEvent =
  /** Nachricht des Relays auf der Verbindung `channel` (verarbeitet `SteamTransport`). */
  | { type: 'message'; channel: number; text: string }
  /** Die Verbindung `channel` wurde von der Gegenseite beendet (verarbeitet `SteamTransport`). */
  | { type: 'closed'; channel: number; code: number; reason: string }
  /**
   * Der Spieler hat eine Einladung angenommen oder in der Freundesliste "Spiel beitreten"
   * gewählt. Die Kennung holt `takePendingJoin()` ab – am einfachsten `watchSteamJoinRequests()`.
   */
  | { type: 'join-requested'; lobbyId: string }
  /** Mitglieder oder Daten der eigenen Lobby haben sich geändert; `null`: keine Lobby mehr. */
  | { type: 'lobby'; lobby: SteamLobbyInfo | null }
  /** Verbindung des Steam-Clients zu den Steam-Servern. */
  | { type: 'steam-connection'; connected: boolean };

export interface SteamBridge {
  status(): Promise<SteamStatus>;

  // -- Lobby
  /**
   * Legt eine Steam-Lobby an und macht diesen Rechner zum Host. `hostKey` weist danach den
   * eigenen Spieler beim Relay als Host aus. Läuft schon eine eigene Lobby, kommen deren Daten.
   */
  createLobby(options: { build: string; type?: SteamLobbyType; maxPlayers?: number }): Promise<SteamResult<{ lobbyId: string; hostKey: string; type: SteamLobbyType; maxPlayers: number; existing: boolean }>>;
  /** Betritt die Steam-Lobby eines anderen Spielers (noch ohne Verbindung zum Relay). */
  joinLobby(lobbyId: string): Promise<SteamResult<{ lobby: SteamLobbyInfo; existing: boolean }>>;
  /** Verlässt die Lobby. Als Host endet damit das Hosten insgesamt (auch per Adresse). */
  leave(): Promise<{ ok: true }>;
  /** Die eigene Lobby mit Mitgliedern und Daten; `lobby: null` ohne Lobby. */
  lobby(): Promise<SteamResult<{ lobby: SteamLobbyInfo | null }>>;
  /** Offene DynaWarrior-Lobbys, die Steam für diesen Spieler findet (Grundlage einer Spielliste). */
  listLobbies(): Promise<SteamResult<{ lobbies: SteamLobbyListEntry[] }>>;
  /** Öffnet Steams Einladungsdialog. `overlay: false`: Das Overlay ist aus, es erscheint nichts. */
  invite(): Promise<SteamResult<{ overlay: boolean }>>;
  /** Liefert einen offenen Beitrittswunsch genau einmal (auch den vom Programmstart). */
  takePendingJoin(): Promise<string | null>;

  // -- Verbindung zum Relay der Lobby (benutzt `SteamTransport`)
  connect(): Promise<SteamResult<{ channel: number; role: 'host' | 'guest' }>>;
  disconnect(channel: number): Promise<{ ok: true }>;
  send(channel: number, text: string): boolean;
  onEvent(listener: (event: SteamEvent) => void): Unsubscribe;

  // -- Kleinkram
  /** Setzt Rich-Presence-Schlüssel (`null` als Wert löscht einen, `null` als Argument alle). */
  setRichPresence(entries: Record<string, string | null> | null): Promise<SteamResult>;
  /** `unlocked: false`: Steam kennt die Errungenschaft nicht (im Partnerbereich anlegen). */
  unlockAchievement(apiName: string): Promise<SteamResult<{ unlocked: boolean; already: boolean }>>;
  hasAchievement(apiName: string): Promise<SteamResult<{ unlocked: boolean }>>;
  /** Ganzzahlige Statistik. `stored: false`: Steam kennt die Statistik nicht. */
  setStat(apiName: string, value: number): Promise<SteamResult<{ stored: boolean }>>;
  getStat(apiName: string): Promise<SteamResult<{ value: number | null }>>;
  readonly cloud: {
    list(): Promise<SteamResult<{ files: { name: string; size: number }[] }>>;
    /** `content: null`: Die Datei gibt es nicht. */
    read(name: string): Promise<SteamResult<{ content: string | null }>>;
    write(name: string, content: string): Promise<SteamResult>;
    remove(name: string): Promise<SteamResult>;
  };
}

// -------------------------------------------------------------------- Einstiege

/** Liefert die Steam-Brücke oder `null` (Browser, altes Desktop-Programm). */
export function getSteamBridge(): SteamBridge | null {
  const desktop = (globalThis as { dwDesktop?: unknown }).dwDesktop;
  if (typeof desktop !== 'object' || desktop === null) return null;
  const steam = (desktop as { steam?: unknown }).steam;
  if (typeof steam !== 'object' || steam === null) return null;
  if (typeof (steam as { status?: unknown }).status !== 'function') return null;
  return steam as SteamBridge;
}

const UNAVAILABLE: SteamStatus = {
  available: false, reason: 'module-missing', message: 'not a desktop build', appId: 0, devAppId: false,
  steamId: null, name: '', overlay: false, cloud: { account: false, app: false }, lobbyId: null, role: null,
};

/** Status von Steam; im Browser und bei jedem Fehler "nicht verfügbar". Wirft nie. */
export async function getSteamStatus(steam: SteamBridge | null = getSteamBridge()): Promise<SteamStatus> {
  if (!steam) return { ...UNAVAILABLE };
  try {
    return await steam.status();
  } catch {
    return { ...UNAVAILABLE, reason: 'init-failed', message: 'status call failed' };
  }
}

/**
 * Meldet jeden Beitrittswunsch genau einmal: Einladung angenommen, "Spiel beitreten" in der
 * Freundesliste – und auch den, mit dem Steam das Spiel gerade erst gestartet hat. Einmal
 * beim Programmstart aufrufen; `fn` bekommt die Lobby-Kennung für `joinSteamLobby()`.
 */
export function watchSteamJoinRequests(steam: SteamBridge, fn: (lobbyId: string) => void): Unsubscribe {
  let active = true;
  const take = (): void => {
    steam.takePendingJoin().then(
      (lobbyId) => {
        if (active && lobbyId) fn(lobbyId);
      },
      () => undefined,
    );
  };
  const unsubscribe = steam.onEvent((event) => {
    if (event.type === 'join-requested') take();
  });
  take();
  return () => {
    active = false;
    unsubscribe();
  };
}

function steamError(failure: SteamFailure): LobbyError {
  return new LobbyError('connection', `steam ${failure.error}${failure.message ? `: ${failure.message}` : ''}`);
}

export interface SteamHostOptions {
  steam: SteamBridge;
  name: string;
  build: string;
  /** Vorgabe `friends`. Die Art lässt sich nach dem Anlegen nicht mehr ändern. */
  type?: SteamLobbyType;
  /** 2 bis 4, Vorgabe 4. */
  maxPlayers?: number;
  /** Wiedereinstieg des Hosts in seine laufende Partie (Fenster neu geladen; das Relay lief weiter). */
  resume?: { playerId: number; token: string };
  transport?: SteamTransportOptions;
}

export interface SteamHostedLobby {
  lobby: Lobby;
  lobbyId: string;
  /** Weist diesen Rechner beim Relay als Host aus; nötig, um später erneut als Host einzutreten. */
  hostKey: string;
  type: SteamLobbyType;
  maxPlayers: number;
  /** Wahr, wenn die Steam-Lobby schon bestand (dann kamen deren Daten zurück, `type` und `maxPlayers` wirkten nicht). */
  existing: boolean;
}

/**
 * Hostet über Steam: legt die Steam-Lobby an und tritt der eigenen Lobby als Host bei.
 * Die zurückgegebene `Lobby` verhält sich genauso wie eine per Adresse betretene.
 * Zum Beenden: `lobby.leave()` und danach `steam.leave()`.
 *
 * Scheitert die Anmeldung beim Relay, wird nur aufgeräumt, was dieser Aufruf selbst angelegt
 * hat: Eine Steam-Lobby, die schon bestand (`existing`), bleibt mitsamt ihrem Relay und allen
 * Mitspielern bestehen – `steam.leave()` würde als Host das Hosten für alle beenden.
 */
export async function hostSteamLobby(options: SteamHostOptions): Promise<SteamHostedLobby> {
  const { steam } = options;
  const created = await steam.createLobby({ build: options.build, type: options.type, maxPlayers: options.maxPlayers });
  if (!created.ok) throw steamError(created);
  const lobby = new Lobby({
    transport: new SteamTransport(steam, options.transport),
    name: options.name,
    build: options.build,
    hostKey: created.hostKey,
    resume: options.resume,
  });
  try {
    await lobby.join();
  } catch (err) {
    lobby.dispose();
    lobby.transport.close('failed');
    if (!created.existing) await steam.leave().catch(() => undefined);
    throw err;
  }
  return { lobby, lobbyId: created.lobbyId, hostKey: created.hostKey, type: created.type, maxPlayers: created.maxPlayers, existing: created.existing };
}

export interface SteamJoinOptions {
  steam: SteamBridge;
  /** Aus `watchSteamJoinRequests()` oder `listLobbies()`. */
  lobbyId: string;
  name: string;
  build: string;
  /** Wiedereinstieg in eine laufende Partie (`lobby.resumeInfo` von vorher). */
  resume?: { playerId: number; token: string };
  transport?: SteamTransportOptions;
}

export interface SteamJoinedLobby {
  lobby: Lobby;
  info: SteamLobbyInfo;
}

/**
 * Tritt über Steam bei: betritt die Steam-Lobby, prüft Protokoll und Build schon anhand der
 * Lobby-Daten (so gibt es die Absage ohne Verbindungsaufbau) und meldet sich dann beim
 * Relay des Hosts an. Scheitert mit `LobbyError` wie `Lobby.join()`; die Steam-Lobby wird
 * dann wieder verlassen.
 */
export async function joinSteamLobby(options: SteamJoinOptions): Promise<SteamJoinedLobby> {
  const { steam } = options;
  const joined = await steam.joinLobby(options.lobbyId);
  if (!joined.ok) throw steamError(joined);
  const meta = joined.lobby.meta;
  let lobby: Lobby | null = null;
  try {
    if (meta.protocol !== null && meta.protocol !== PROTOCOL_VERSION) throw new LobbyError('protocol', `host speaks protocol ${meta.protocol}`);
    if (meta.build !== null && meta.build !== options.build) throw new LobbyError('build', `host runs build ${meta.build}`);
    lobby = new Lobby({
      transport: new SteamTransport(steam, options.transport),
      name: options.name,
      build: options.build,
      resume: options.resume,
    });
    await lobby.join();
    return { lobby, info: joined.lobby };
  } catch (err) {
    lobby?.dispose();
    await steam.leave().catch(() => undefined);
    throw err;
  }
}

// ---------------------------------------------------------------- Rich Presence

/**
 * Rich Presence "in der Lobby". `status` erscheint bei Freunden unter "Spielinfo ansehen";
 * `steam_display` wählt den Text in der Freundesliste und braucht die Übersetzungstabelle
 * aus `docs/STEAM-INTEGRATION.md` im Steamworks-Partnerbereich (mit der Test-App 480 wirkungslos).
 * Die Gruppenschlüssel lassen Steam die Mitspieler in der Freundesliste zusammenfassen.
 */
export function steamPresenceLobby(players: number, maxPlayers: number, lobbyId?: string | null): Record<string, string | null> {
  return {
    status: `In lobby ${players}/${maxPlayers}`,
    steam_display: '#DW_Lobby',
    players: String(players),
    max: String(maxPlayers),
    day: null,
    corp: null,
    steam_player_group: lobbyId ?? null,
    steam_player_group_size: lobbyId ? String(players) : null,
  };
}

/** Rich Presence "im Spiel", z. B. "Day 143 — Executive Board". `corp` ist der Name des eigenen Konzerns. */
export function steamPresenceGame(day: number, corp: string, group?: { lobbyId: string; players: number } | null): Record<string, string | null> {
  const safeDay = Math.max(0, Math.trunc(day));
  const name = corp.slice(0, 64);
  return {
    status: `Day ${safeDay} — ${name}`,
    steam_display: '#DW_Playing',
    day: String(safeDay),
    corp: name,
    players: null,
    max: null,
    steam_player_group: group ? group.lobbyId : null,
    steam_player_group_size: group ? String(group.players) : null,
  };
}

/**
 * Setzt (oder löscht mit `null`) die Rich Presence. Wirft nie und tut ohne Steam nichts –
 * die Spielschicht kann es bedenkenlos bei jedem Tageswechsel aufrufen (dann bitte nur,
 * wenn sich der Text geändert hat).
 */
export async function setSteamPresence(entries: Record<string, string | null> | null, steam: SteamBridge | null = getSteamBridge()): Promise<boolean> {
  if (!steam) return false;
  try {
    return (await steam.setRichPresence(entries)).ok;
  } catch {
    return false;
  }
}

/**
 * Schaltet eine Errungenschaft bei Steam frei. Der API-Name ist die Kennung aus
 * `src/game/legacy.ts` (z. B. `first_dominion`). Wirft nie; `false`, wenn Steam fehlt oder
 * die Errungenschaft dort (noch) nicht angelegt ist.
 */
export async function unlockSteamAchievement(id: string, steam: SteamBridge | null = getSteamBridge()): Promise<boolean> {
  if (!steam) return false;
  try {
    const result = await steam.unlockAchievement(id);
    return result.ok && result.unlocked;
  } catch {
    return false;
  }
}
