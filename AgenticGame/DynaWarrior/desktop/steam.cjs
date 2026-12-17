'use strict';
// Steam-Dienst des Desktop-Programms (Hauptprozess): Anmeldung bei Steam, Lobbys,
// Einladungen, die P2P-Strecke für das Relay, Rich Presence, Errungenschaften, Statistiken,
// Cloud. Bindung: steamworks.js (siehe docs/STEAM-INTEGRATION.md, was sie kann und was nicht).
//
// Grundregel: Das Spiel läuft auch ohne Steam. Scheitert die Anmeldung, bleibt der Dienst
// "nicht verfügbar" (mit Grund) und jede Funktion antwortet mit { ok: false, error: 'unavailable' }.
//
// Kein Electron in dieser Datei: Ereignisse gehen über `emit` hinaus, die Bindung kommt über
// `loadSteamworks` herein. So laufen dieselben Abläufe in Tests gegen ein nachgebautes Steam.

const framing = require('./steam-framing.cjs');
const { createSteamHostListener, createSteamClientLink } = require('./steam-link.cjs');

const ID_RE = /^[0-9]{1,20}$/;
const BUILD_RE = /^[A-Za-z0-9_.+-]{1,64}$/;
const API_NAME_RE = /^[A-Za-z0-9_.-]{1,128}$/;
const PRESENCE_KEY_RE = /^[A-Za-z0-9_:]{1,64}$/;
const CLOUD_NAME_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
const INVISIBLE_RE = /[\p{C}\u2028\u2029]/gu;

const LIMITS = Object.freeze({
  /** Wie LIMITS.frameChars im Protokoll: größte Nachricht des Fensters an das Relay. */
  messageChars: 262144,
  presenceKeys: 20,
  presenceValueChars: 256,
  cloudFileChars: 4 * 1024 * 1024,
  lobbyDataChars: 96,
  lobbyList: 50,
});

/** Steams Lobby-Arten (ELobbyType). "invisible" wird nicht angeboten. */
const LOBBY_TYPES = Object.freeze({ private: 0, friends: 1, public: 2 });
/** steamworks.js: networking.SendType.Reliable (zuverlässig, ohne Nagle-Verzögerung). */
const SEND_RELIABLE = 2;
/** steamworks.js: callback.SteamCallback.* */
const CALLBACK = Object.freeze({
  SteamServersConnected: 1,
  SteamServersDisconnected: 2,
  LobbyDataUpdate: 4,
  LobbyChatUpdate: 5,
  P2PSessionRequest: 6,
  P2PSessionConnectFail: 7,
  GameLobbyJoinRequested: 8,
});
/** ChatMemberStateChange.Entered */
const MEMBER_ENTERED = 0;

const HOST_LEFT_GRACE_MS = 1500;
const PUMP_INTERVAL_MS = 10;
const PUMP_BUDGET_MS = 6;
const PUMP_MAX_PACKETS = 512;

function errorText(err) {
  return err instanceof Error ? err.message : String(err);
}

function cleanText(raw, max) {
  if (typeof raw !== 'string') return '';
  const text = raw.replace(INVISIBLE_RE, ' ').replace(/\s+/g, ' ').trim();
  return Array.from(text).slice(0, max).join('');
}

function toCount(raw, max) {
  if (typeof raw !== 'string' || !/^[0-9]{1,6}$/.test(raw)) return null;
  const n = Number.parseInt(raw, 10);
  return n <= max ? n : null;
}

/**
 * Liest die Lobby-Daten, die ein Host veröffentlicht. Die Werte stammen von fremden
 * Rechnern: Sie werden gekürzt und von unsichtbaren Zeichen befreit, bleiben aber Text,
 * den die Oberfläche nie als HTML einsetzen darf.
 */
function parseLobbyData(data) {
  const d = data && typeof data === 'object' ? data : {};
  return {
    isDynaWarrior: d.dw === '1',
    protocol: toCount(d.protocol, 0xffff),
    build: typeof d.build === 'string' && BUILD_RE.test(d.build) ? d.build : null,
    version: cleanText(d.version, 32),
    players: toCount(d.players, 64),
    maxPlayers: toCount(d.max_players, 64),
    phase: d.phase === 'game' ? 'game' : 'lobby',
    host: cleanText(d.host, 32),
  };
}

/**
 * Sucht in einer Kommandozeile `+connect_lobby <id>`. So startet Steam das Spiel, wenn
 * jemand eine Einladung annimmt oder "Spiel beitreten" wählt, während es nicht läuft.
 */
function parseConnectLobby(argv) {
  if (!Array.isArray(argv)) return null;
  for (let i = 0; i < argv.length - 1; i++) {
    if (argv[i] === '+connect_lobby' && typeof argv[i + 1] === 'string' && ID_RE.test(argv[i + 1]) && argv[i + 1] !== '0') return argv[i + 1];
  }
  return null;
}

/** Ordnet eine Fehlermeldung der Bindung einem Grund zu, den die Oberfläche erklären kann. */
function classifyInitError(message) {
  const text = String(message).toLowerCase();
  if (text.includes('not running') || text.includes('nosteamclient') || text.includes('no steam client')) return 'steam-not-running';
  if (text.includes('version')) return 'version-mismatch';
  if (text.includes('app id') || text.includes('appid') || text.includes('subscri') || text.includes('license')) return 'not-owned';
  return 'init-failed';
}

/**
 * @param {{
 *   config: { appId: number, devAppId?: number },
 *   loadSteamworks: () => any,
 *   host: ReturnType<typeof import('./host-session.cjs').createHostSession>,
 *   protocolVersion: number,
 *   emit?: (event: object) => void,
 *   log?: (line: string) => void,
 *   version?: string,
 *   disabledReason?: string | null,
 *   connectTimeoutMs?: number,
 * }} deps
 */
function createSteamService(deps) {
  const { config, host } = deps;
  const emit = typeof deps.emit === 'function' ? deps.emit : () => {};
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const version = typeof deps.version === 'string' ? deps.version : '';

  /** Die Bindung (Rückgabe von steamworks.init) oder null. */
  let client = null;
  let availability = { available: false, reason: 'not-initialised', message: 'Steam has not been initialised yet.' };
  let selfId = null;
  let selfName = '';
  let overlayEnabled = false;
  /** @type {any[]} */
  let callbackHandles = [];

  /** @type {{ native: any, id: string, idBig: bigint, role: 'host' | 'guest', ownerId: string, type: string, maxPlayers: number, build: string | null } | null} */
  let lobby = null;
  /** Läuft gerade ein Anlegen/Beitreten/Verlassen? Steam-Aufrufe dieser Art nie verschränken. */
  let busy = false;
  let hostListener = null;
  let members = { ids: new Set(), at: 0 };
  /** Verbindung des eigenen Fensters zum Relay: lokal (Host) oder per P2P (Gast). */
  let channelSeq = 0;
  /** @type {{ channel: number, handlers: any } | null} */
  let localLink = null;
  /** @type {{ channel: number, link: any } | null} */
  let guestLink = null;
  let pumpTimer = null;
  let dataTimer = null;
  let pendingJoin = null;
  let presenceKeys = new Set();
  let lobbyListCache = { at: 0, value: null };

  const unavailable = () => ({ ok: false, error: 'unavailable', reason: availability.reason, message: availability.message });
  const failed = (error, message) => ({ ok: false, error, message });

  // ------------------------------------------------------------------ Anmeldung

  /**
   * Meldet das Spiel bei Steam an. Synchron und kurz (rund 0,1 s); wirft nie.
   * Muss vor `app.whenReady()` laufen, wenn das Overlay eingeschaltet werden soll.
   */
  function init() {
    if (client) return status();
    if (deps.disabledReason) {
      availability = { available: false, reason: 'disabled', message: deps.disabledReason };
      return status();
    }
    let steamworks;
    try {
      steamworks = deps.loadSteamworks();
    } catch (err) {
      availability = { available: false, reason: 'module-missing', message: `Steam module could not be loaded: ${errorText(err)}` };
      log(`unavailable (${availability.reason}): ${availability.message}`);
      return status();
    }
    try {
      client = steamworks.init(config.appId);
      selfId = String(client.localplayer.getSteamId().steamId64);
      selfName = cleanText(client.localplayer.getName(), 64);
    } catch (err) {
      client = null;
      selfId = null;
      const message = errorText(err);
      availability = { available: false, reason: classifyInitError(message), message };
      log(`unavailable (${availability.reason}): ${message}`);
      return status();
    }
    availability = { available: true, reason: 'ok', message: '' };
    registerCallbacks();
    host.onStop(onHostStopped);
    host.onChange(scheduleLobbyData);
    log(`ready: app ${config.appId}, signed in as "${selfName}"`);
    if (config.appId === config.devAppId) {
      log('WARNING: running with Valve\'s test app id 480 (Spacewar). Replace appId in desktop/steam-config.cjs before release.');
    }
    return status();
  }

  function setOverlayEnabled(on) {
    overlayEnabled = on === true;
  }

  function register(id, handler) {
    try {
      callbackHandles.push(
        client.callback.register(id, (value) => {
          try {
            handler(value ?? {});
          } catch (err) {
            log(`callback ${id} failed: ${errorText(err)}`);
          }
        }),
      );
    } catch (err) {
      log(`could not register callback ${id}: ${errorText(err)}`);
    }
  }

  function registerCallbacks() {
    register(CALLBACK.LobbyChatUpdate, (v) => {
      if (!lobby || String(v.lobby) !== lobby.id) return;
      const who = String(v.user_changed);
      refreshMembers();
      if (v.member_state_change !== MEMBER_ENTERED) {
        if (lobby.role === 'host' && hostListener) hostListener.peerGone(who, 'left-lobby');
        if (lobby.role === 'guest' && who === lobby.ownerId) hostLeft();
      }
      emit({ type: 'lobby', lobby: lobbyInfo() });
    });
    register(CALLBACK.LobbyDataUpdate, (v) => {
      if (lobby && lobby.role === 'guest' && String(v.lobby) === lobby.id) emit({ type: 'lobby', lobby: lobbyInfo() });
    });
    register(CALLBACK.P2PSessionRequest, (v) => {
      const remote = String(v.remote);
      // Nur wer in der eigenen Lobby ist, bekommt eine Sitzung – als Gast nur der Host.
      const allowed = lobby !== null && (lobby.role === 'host' ? isMember(remote) : remote === lobby.ownerId);
      if (allowed) client.networking.acceptP2PSession(BigInt(remote));
      else log('refused a P2P session request from outside the lobby');
    });
    register(CALLBACK.P2PSessionConnectFail, (v) => {
      const remote = String(v.remote);
      if (hostListener) hostListener.peerGone(remote, 'p2p-failed');
      if (guestLink && lobby && remote === lobby.ownerId) guestLink.link.peerFailed(`p2p-failed-${Number(v.error) || 0}`);
    });
    register(CALLBACK.GameLobbyJoinRequested, (v) => {
      const id = String(v.lobby_steam_id);
      if (ID_RE.test(id)) requestJoin(id);
    });
    register(CALLBACK.SteamServersConnected, () => emit({ type: 'steam-connection', connected: true }));
    register(CALLBACK.SteamServersDisconnected, () => emit({ type: 'steam-connection', connected: false }));
  }

  function status() {
    const base = {
      available: availability.available,
      reason: availability.reason,
      message: availability.message,
      appId: config.appId,
      /** Wahr, solange der Platzhalter 480 (Spacewar) eingetragen ist. */
      devAppId: config.appId === config.devAppId,
      steamId: selfId,
      name: selfName,
      overlay: overlayEnabled,
      cloud: { account: false, app: false },
      lobbyId: lobby ? lobby.id : null,
      role: lobby ? lobby.role : null,
    };
    if (client) {
      try {
        selfName = cleanText(client.localplayer.getName(), 64);
        base.name = selfName;
        base.cloud = { account: client.cloud.isEnabledForAccount() === true, app: client.cloud.isEnabledForApp() === true };
      } catch {
        /* Angaben bleiben auf dem letzten Stand */
      }
    }
    return base;
  }

  // ------------------------------------------------------------------- Pakete

  function sendPacket(peerId, data) {
    if (!client) return false;
    try {
      return client.networking.sendP2PPacket(BigInt(peerId), SEND_RELIABLE, data) === true;
    } catch (err) {
      log(`sendP2PPacket failed: ${errorText(err)}`);
      return false;
    }
  }

  /**
   * Holt wartende Pakete ab. steamworks.js meldet eingehende Pakete nicht per Rückruf, also
   * wird gefragt – aber nur, solange eine Lobby besteht, und je Durchgang höchstens ein paar
   * Millisekunden lang, damit der Hauptprozess nie hängt.
   */
  function pump() {
    if (!client) return;
    const started = Date.now();
    for (let i = 0; i < PUMP_MAX_PACKETS; i++) {
      let packet;
      try {
        const size = client.networking.isP2PPacketAvailable();
        if (!(size > 0)) return;
        packet = client.networking.readP2PPacket(size);
      } catch (err) {
        log(`reading a P2P packet failed: ${errorText(err)}`);
        return;
      }
      try {
        const peerId = String(packet.steamId.steamId64);
        const data = packet.data.length > packet.size ? packet.data.subarray(0, packet.size) : packet.data;
        // Zu große Pakete sind nie von uns: abgeholt (sonst verstopft die Warteschlange) und weg.
        if (data.length <= framing.MAX_PACKET_BYTES) {
          const taken = hostListener !== null && hostListener.handlePacket(peerId, data);
          if (!taken && guestLink) guestLink.link.handlePacket(peerId, data);
        }
      } catch (err) {
        log(`handling a P2P packet failed: ${errorText(err)}`);
      }
      if (Date.now() - started > PUMP_BUDGET_MS) return;
    }
  }

  function startPump() {
    if (pumpTimer) return;
    pumpTimer = setInterval(pump, PUMP_INTERVAL_MS);
    if (typeof pumpTimer.unref === 'function') pumpTimer.unref();
  }

  function stopPump() {
    clearInterval(pumpTimer);
    pumpTimer = null;
  }

  // -------------------------------------------------------------------- Lobby

  function refreshMembers() {
    if (!lobby) return;
    try {
      members = { ids: new Set(lobby.native.getMembers().map((m) => String(m.steamId64))), at: Date.now() };
      const owner = String(lobby.native.getOwner().steamId64);
      // Der Host ist gegangen; Steam hat die Lobby jemand anderem gegeben. Das Relay ist weg.
      if (lobby.role === 'guest' && owner !== lobby.ownerId) hostLeft();
    } catch (err) {
      log(`reading lobby members failed: ${errorText(err)}`);
    }
  }

  /**
   * Gast: Der Host hat die Steam-Lobby verlassen. Sein Relay verabschiedet sich in aller Regel
   * selbst ("bye", Grund host-left); diese Nachricht kann aber noch unterwegs sein. Deshalb
   * wird die Verbindung erst nach einer kurzen Frist von hier aus beendet.
   */
  function hostLeft() {
    if (!lobby || lobby.hostGone) return;
    lobby.hostGone = true;
    const current = lobby;
    const timer = setTimeout(() => {
      if (lobby === current && guestLink) guestLink.link.peerFailed('host-left');
    }, HOST_LEFT_GRACE_MS);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function isMember(peerId) {
    if (!lobby) return false;
    if (members.ids.has(peerId)) return true;
    // Ein Gast kann schneller anklopfen, als Steam seinen Beitritt meldet: einmal nachsehen.
    if (Date.now() - members.at > 250) refreshMembers();
    return members.ids.has(peerId);
  }

  function lobbyInfo() {
    if (!lobby) return null;
    let data = {};
    let memberLimit = lobby.maxPlayers;
    try {
      data = lobby.native.getFullData();
      const limit = lobby.native.getMemberLimit();
      if (limit !== null && limit !== undefined) memberLimit = Number(limit);
    } catch {
      /* Lobby gerade nicht lesbar */
    }
    refreshMembers();
    return {
      lobbyId: lobby.id,
      role: lobby.role,
      type: lobby.type,
      ownerId: lobby.ownerId,
      hostGone: lobby.hostGone,
      selfId,
      memberLimit,
      members: [...members.ids].map((id) => ({ steamId: id, isOwner: id === lobby.ownerId, isSelf: id === selfId })),
      meta: parseLobbyData(data),
    };
  }

  /**
   * Veröffentlicht den Stand der Lobby für Einladungen und eine spätere Serverliste.
   * Schlüssel nur in Kleinbuchstaben: Steam speichert sie so, andere Spieler lesen sie so.
   */
  function writeLobbyData() {
    if (!lobby || lobby.role !== 'host') return;
    const core = host.core;
    if (!core) return;
    const s = core.status();
    try {
      lobby.native.mergeFullData({
        dw: '1',
        protocol: String(deps.protocolVersion),
        build: lobby.build ?? s.build ?? '',
        version: version.slice(0, 32),
        players: String(s.players),
        max_players: String(s.maxPlayers),
        phase: s.phase === 'game' ? 'game' : 'lobby',
        host: selfName.slice(0, 32),
      });
    } catch (err) {
      log(`writing lobby data failed: ${errorText(err)}`);
    }
  }

  function scheduleLobbyData() {
    if (!lobby || lobby.role !== 'host' || dataTimer) return;
    dataTimer = setTimeout(() => {
      dataTimer = null;
      writeLobbyData();
    }, 150);
    if (typeof dataTimer.unref === 'function') dataTimer.unref();
  }

  function forgetLobby() {
    const current = lobby;
    lobby = null;
    members = { ids: new Set(), at: 0 };
    clearTimeout(dataTimer);
    dataTimer = null;
    stopPump();
    if (hostListener) hostListener.stop('host-left');
    hostListener = null;
    if (guestLink) {
      const entry = guestLink;
      guestLink = null;
      entry.link.close(1000, 'left');
      emit({ type: 'closed', channel: entry.channel, code: 1000, reason: 'left' });
    }
    if (current) {
      try {
        current.native.leave();
      } catch (err) {
        log(`leaving the lobby failed: ${errorText(err)}`);
      }
      emit({ type: 'lobby', lobby: null });
    }
  }

  /** Der Relay-Kern wurde beendet (Hosten gestoppt): Die Steam-Lobby endet mit ihm. */
  function onHostStopped() {
    if (lobby && lobby.role === 'host') forgetLobby();
    localLink = null;
  }

  /**
   * Legt eine Steam-Lobby an und hängt Steam als Zugang an das Relay dieses Rechners.
   * Läuft schon ein Relay (per Adresse gehostet), wird es mitbenutzt: Dann können Freunde
   * über Steam UND über die Adresse in dieselbe Lobby.
   * @param {{ type?: 'friends' | 'public' | 'private', maxPlayers?: number, build: string }} options
   */
  async function createLobby(options) {
    if (!client) return unavailable();
    const o = options && typeof options === 'object' ? options : {};
    const type = o.type === undefined ? 'friends' : o.type;
    if (typeof type !== 'string' || !Object.hasOwn(LOBBY_TYPES, type)) return failed('bad-argument', 'type must be "friends", "public" or "private".');
    if (o.maxPlayers !== undefined && !(Number.isInteger(o.maxPlayers) && o.maxPlayers >= 2 && o.maxPlayers <= 4)) {
      return failed('bad-argument', 'maxPlayers must be 2, 3 or 4.');
    }
    if (typeof o.build !== 'string' || !BUILD_RE.test(o.build)) return failed('bad-argument', 'build is missing or malformed.');
    if (busy) return failed('busy', 'Another lobby operation is still running.');
    if (lobby) {
      if (lobby.role === 'host') return { ok: true, lobbyId: lobby.id, hostKey: host.hostKey, type: lobby.type, maxPlayers: lobby.maxPlayers, existing: true };
      return failed('in-lobby', 'Leave the current lobby first.');
    }
    busy = true;
    const { core, hostKey, created } = host.ensureCore({ maxPlayers: o.maxPlayers, build: o.build });
    try {
      const native = await client.matchmaking.createLobby(LOBBY_TYPES[type], core.maxPlayers);
      if (host.core !== core) {
        // Das Hosten wurde beendet, während Steam die Lobby anlegte.
        native.leave();
        return failed('cancelled', 'Hosting was stopped.');
      }
      lobby = { native, id: String(native.id), idBig: native.id, role: 'host', ownerId: selfId, type, maxPlayers: core.maxPlayers, build: o.build, hostGone: false };
      hostListener = createSteamHostListener({
        lobbyId: native.id,
        send: sendPacket,
        isMember,
        onLink: (link) => core.connect(link),
        log,
      });
      refreshMembers();
      writeLobbyData();
      startPump();
      log(`steam lobby created (${type}, up to ${core.maxPlayers} players)`);
      emit({ type: 'lobby', lobby: lobbyInfo() });
      return { ok: true, lobbyId: lobby.id, hostKey, type, maxPlayers: core.maxPlayers, existing: false };
    } catch (err) {
      if (created && host.core === core) await host.stop('host-left');
      return failed('steam-failed', errorText(err));
    } finally {
      busy = false;
    }
  }

  /** Betritt die Lobby eines anderen Spielers. Die Verbindung zum Relay öffnet danach `connect()`. */
  async function joinLobby(lobbyId) {
    if (!client) return unavailable();
    if (typeof lobbyId !== 'string' || !ID_RE.test(lobbyId)) return failed('bad-argument', 'lobbyId must be a decimal string.');
    if (busy) return failed('busy', 'Another lobby operation is still running.');
    if (lobby) {
      if (lobby.id === lobbyId) return { ok: true, lobby: lobbyInfo(), existing: true };
      if (lobby.role === 'host') return failed('hosting', 'Stop hosting before joining another lobby.');
      forgetLobby();
    }
    busy = true;
    try {
      const native = await client.matchmaking.joinLobby(BigInt(lobbyId));
      const ownerId = String(native.getOwner().steamId64);
      const meta = parseLobbyData(native.getFullData());
      const problem = !meta.isDynaWarrior ? 'not-dynawarrior' : ownerId === selfId ? 'no-host' : null;
      if (problem) {
        native.leave();
        return failed(problem, problem === 'no-host' ? 'The host has left this lobby.' : 'This lobby does not belong to DynaWarrior.');
      }
      lobby = { native, id: String(native.id), idBig: native.id, role: 'guest', ownerId, type: 'unknown', maxPlayers: meta.maxPlayers ?? 4, build: meta.build, hostGone: false };
      refreshMembers();
      startPump();
      log('joined a steam lobby');
      const info = lobbyInfo();
      emit({ type: 'lobby', lobby: info });
      return { ok: true, lobby: info, existing: false };
    } catch (err) {
      return failed('steam-failed', errorText(err));
    } finally {
      busy = false;
    }
  }

  /**
   * Verlässt die Lobby. Als Host endet damit das Hosten insgesamt (auch der Zugang per
   * Adresse): Das Relay läuft im selben Prozess und gehört zur Lobby.
   */
  async function leave() {
    if (!client) return { ok: true };
    if (lobby && lobby.role === 'host') await host.stop('host-left');
    else forgetLobby();
    return { ok: true };
  }

  /** Offene DynaWarrior-Lobbys (öffentliche und die von Freunden), für eine spätere Spielliste. */
  async function listLobbies() {
    if (!client) return unavailable();
    if (lobbyListCache.value && Date.now() - lobbyListCache.at < 2000) return lobbyListCache.value;
    try {
      const found = await client.matchmaking.getLobbies();
      const lobbies = [];
      for (const item of found) {
        const meta = parseLobbyData(item.getFullData());
        if (!meta.isDynaWarrior) continue;
        lobbies.push({ lobbyId: String(item.id), members: Number(item.getMemberCount()), memberLimit: Number(item.getMemberLimit() ?? 0), meta });
        if (lobbies.length >= LIMITS.lobbyList) break;
      }
      lobbyListCache = { at: Date.now(), value: { ok: true, lobbies } };
      return lobbyListCache.value;
    } catch (err) {
      return failed('steam-failed', errorText(err));
    }
  }

  /** Öffnet Steams Einladungsdialog für die aktuelle Lobby (braucht das Overlay). */
  function invite() {
    if (!client) return unavailable();
    if (!lobby) return failed('no-lobby', 'There is no lobby to invite to.');
    try {
      client.overlay.activateInviteDialog(lobby.idBig);
      return { ok: true, overlay: overlayEnabled };
    } catch (err) {
      return failed('steam-failed', errorText(err));
    }
  }

  // ------------------------------------------------------- Beitrittswünsche

  function requestJoin(lobbyId) {
    pendingJoin = lobbyId;
    emit({ type: 'join-requested', lobbyId });
  }

  /** Kommandozeile eines Starts (oder einer zweiten Instanz) auf `+connect_lobby` prüfen. */
  function noteLaunchArgs(argv) {
    const id = parseConnectLobby(argv);
    if (id) requestJoin(id);
    return id;
  }

  /** Liefert den offenen Beitrittswunsch genau einmal. */
  function takePendingJoin() {
    const id = pendingJoin;
    pendingJoin = null;
    return id;
  }

  // ------------------------------------------- Verbindung des Fensters zum Relay

  function closeChannel() {
    if (localLink) {
      const entry = localLink;
      localLink = null;
      entry.handlers.closed(false);
    }
    if (guestLink) {
      const entry = guestLink;
      guestLink = null;
      entry.link.close(1000, 'closed');
    }
  }

  /**
   * Öffnet die Verbindung des Spielfensters zum Relay der aktuellen Lobby: beim Host direkt
   * im Prozess, beim Gast per Steam-P2P zum Besitzer der Lobby. Es gibt immer nur eine;
   * eine frühere wird geschlossen. Liefert die Kanalnummer für `send`/`disconnect`.
   */
  async function connect() {
    if (!client) return unavailable();
    closeChannel();
    if (!lobby) return failed('no-lobby', 'Create or join a lobby first.');
    const channel = ++channelSeq;
    if (lobby.role === 'host') {
      const core = host.core;
      if (!core) return failed('no-lobby', 'Hosting has stopped.');
      const entry = { channel, handlers: null };
      const handlers = core.connect({
        address: 'local',
        send: (text) => emit({ type: 'message', channel, text }),
        close: (code, reason) => {
          if (localLink !== entry) return;
          localLink = null;
          emit({ type: 'closed', channel, code, reason });
        },
      });
      if (!handlers) return failed('busy', 'The relay refused the connection.');
      entry.handlers = handlers;
      localLink = entry;
      return { ok: true, channel, role: 'host' };
    }
    if (lobby.hostGone) return failed('no-host', 'The host has left this lobby.');
    const entry = { channel, link: null };
    entry.link = createSteamClientLink({
      hostId: lobby.ownerId,
      lobbyId: lobby.idBig,
      send: sendPacket,
      connectTimeoutMs: deps.connectTimeoutMs,
      onMessage: (text) => emit({ type: 'message', channel, text }),
      onClose: (code, reason) => {
        if (guestLink === entry) guestLink = null;
        emit({ type: 'closed', channel, code, reason });
      },
    });
    guestLink = entry;
    try {
      await entry.link.open();
      return { ok: true, channel, role: 'guest' };
    } catch (err) {
      if (guestLink === entry) guestLink = null;
      return failed('connect-failed', errorText(err));
    }
  }

  function disconnect(channel) {
    if (localLink && localLink.channel === channel) closeChannel();
    else if (guestLink && guestLink.channel === channel) closeChannel();
    return { ok: true };
  }

  /** Nachricht des Fensters an das Relay. Ungültiges wird still verworfen. */
  function send(channel, text) {
    if (typeof text !== 'string' || text.length === 0 || text.length > LIMITS.messageChars) return false;
    if (localLink && localLink.channel === channel) {
      localLink.handlers.message(text);
      return true;
    }
    if (guestLink && guestLink.channel === channel) return guestLink.link.send(text);
    return false;
  }

  // ------------------------------------------------------------ Rich Presence

  /**
   * Setzt Rich-Presence-Schlüssel (Wert `null` löscht einen Schlüssel).
   * Übliche Schlüssel: `status`, `steam_display`, `steam_player_group`, `steam_player_group_size`.
   */
  function setRichPresence(entries) {
    if (!client) return unavailable();
    if (typeof entries !== 'object' || entries === null || Array.isArray(entries)) return failed('bad-argument', 'entries must be an object.');
    const keys = Object.keys(entries);
    if (keys.length > LIMITS.presenceKeys) return failed('bad-argument', 'Too many keys.');
    for (const key of keys) {
      const value = entries[key];
      if (!PRESENCE_KEY_RE.test(key) || !(value === null || (typeof value === 'string' && value.length <= LIMITS.presenceValueChars))) {
        return failed('bad-argument', `Invalid rich presence entry "${key.slice(0, 64)}".`);
      }
    }
    try {
      for (const key of keys) {
        const value = entries[key];
        if (value === null || value === '') {
          client.localplayer.setRichPresence(key, undefined);
          presenceKeys.delete(key);
        } else {
          client.localplayer.setRichPresence(key, cleanText(value, LIMITS.presenceValueChars));
          presenceKeys.add(key);
        }
      }
      return { ok: true };
    } catch (err) {
      return failed('steam-failed', errorText(err));
    }
  }

  function clearRichPresence() {
    if (!client) return unavailable();
    try {
      for (const key of presenceKeys) client.localplayer.setRichPresence(key, undefined);
      presenceKeys = new Set();
      return { ok: true };
    } catch (err) {
      return failed('steam-failed', errorText(err));
    }
  }

  // ------------------------------------------- Errungenschaften, Statistiken

  /** Schaltet eine Errungenschaft frei. `unlocked: false`: Steam kennt den Namen nicht. */
  function unlockAchievement(name) {
    if (!client) return unavailable();
    if (typeof name !== 'string' || !API_NAME_RE.test(name)) return failed('bad-argument', 'Invalid achievement name.');
    try {
      if (client.achievement.isActivated(name) === true) return { ok: true, unlocked: true, already: true };
      const unlocked = client.achievement.activate(name) === true;
      if (unlocked) client.stats.store();
      return { ok: true, unlocked, already: false };
    } catch (err) {
      return failed('steam-failed', errorText(err));
    }
  }

  function hasAchievement(name) {
    if (!client) return unavailable();
    if (typeof name !== 'string' || !API_NAME_RE.test(name)) return failed('bad-argument', 'Invalid achievement name.');
    try {
      return { ok: true, unlocked: client.achievement.isActivated(name) === true };
    } catch (err) {
      return failed('steam-failed', errorText(err));
    }
  }

  /** Speichert eine ganzzahlige Statistik. `stored: false`: Steam kennt den Namen nicht. */
  function setStat(name, value) {
    if (!client) return unavailable();
    if (typeof name !== 'string' || !API_NAME_RE.test(name)) return failed('bad-argument', 'Invalid stat name.');
    if (!Number.isInteger(value) || value < -0x80000000 || value > 0x7fffffff) return failed('bad-argument', 'value must be a 32-bit integer.');
    try {
      const stored = client.stats.setInt(name, value) === true && client.stats.store() === true;
      return { ok: true, stored };
    } catch (err) {
      return failed('steam-failed', errorText(err));
    }
  }

  function getStat(name) {
    if (!client) return unavailable();
    if (typeof name !== 'string' || !API_NAME_RE.test(name)) return failed('bad-argument', 'Invalid stat name.');
    try {
      const value = client.stats.getInt(name);
      return { ok: true, value: typeof value === 'number' ? value : null };
    } catch (err) {
      return failed('steam-failed', errorText(err));
    }
  }

  // -------------------------------------------------------------------- Cloud

  function cloudReady() {
    if (!client) return unavailable();
    try {
      if (client.cloud.isEnabledForAccount() !== true || client.cloud.isEnabledForApp() !== true) {
        return failed('cloud-disabled', 'Steam Cloud is switched off for this account or this game.');
      }
    } catch (err) {
      return failed('steam-failed', errorText(err));
    }
    return null;
  }

  function cloudList() {
    const problem = cloudReady();
    if (problem) return problem;
    try {
      return { ok: true, files: client.cloud.listFiles().map((f) => ({ name: String(f.name), size: Number(f.size) })) };
    } catch (err) {
      return failed('steam-failed', errorText(err));
    }
  }

  function cloudRead(name) {
    if (typeof name !== 'string' || !CLOUD_NAME_RE.test(name)) return failed('bad-argument', 'Invalid file name.');
    const problem = cloudReady();
    if (problem) return problem;
    try {
      if (client.cloud.fileExists(name) !== true) return { ok: true, content: null };
      return { ok: true, content: String(client.cloud.readFile(name)) };
    } catch (err) {
      return failed('steam-failed', errorText(err));
    }
  }

  function cloudWrite(name, content) {
    if (typeof name !== 'string' || !CLOUD_NAME_RE.test(name)) return failed('bad-argument', 'Invalid file name.');
    if (typeof content !== 'string' || content.length > LIMITS.cloudFileChars) return failed('bad-argument', 'content must be a string of at most 4 MiB.');
    const problem = cloudReady();
    if (problem) return problem;
    try {
      return client.cloud.writeFile(name, content) === true ? { ok: true } : failed('steam-failed', 'Steam refused to write the file (quota?).');
    } catch (err) {
      return failed('steam-failed', errorText(err));
    }
  }

  function cloudDelete(name) {
    if (typeof name !== 'string' || !CLOUD_NAME_RE.test(name)) return failed('bad-argument', 'Invalid file name.');
    const problem = cloudReady();
    if (problem) return problem;
    try {
      if (client.cloud.fileExists(name) === true) client.cloud.deleteFile(name);
      return { ok: true };
    } catch (err) {
      return failed('steam-failed', errorText(err));
    }
  }

  // ------------------------------------------------------------------- Ende

  /** Räumt auf (Fenster zu, Programmende): Verbindung, Lobby, Rich Presence, Rückrufe. */
  function dispose() {
    closeChannel();
    if (lobby) forgetLobby();
    if (client) clearRichPresence();
    for (const handle of callbackHandles) {
      try {
        handle.disconnect();
      } catch {
        /* schon weg */
      }
    }
    callbackHandles = [];
  }

  return {
    init,
    setOverlayEnabled,
    status,
    createLobby,
    joinLobby,
    leave,
    lobbyInfo: () => (client ? { ok: true, lobby: lobbyInfo() } : unavailable()),
    listLobbies,
    invite,
    noteLaunchArgs,
    takePendingJoin,
    connect,
    disconnect,
    send,
    closeChannel,
    setRichPresence,
    clearRichPresence,
    unlockAchievement,
    hasAchievement,
    setStat,
    getStat,
    cloudList,
    cloudRead,
    cloudWrite,
    cloudDelete,
    dispose,
    /** Nur für Tests und den Selbsttest: ein Durchgang der Paketabholung. */
    pump,
  };
}

module.exports = { createSteamService, parseConnectLobby, parseLobbyData, classifyInitError, LIMITS };
