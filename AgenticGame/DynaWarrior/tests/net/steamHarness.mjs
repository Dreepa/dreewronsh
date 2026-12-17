// Testaufbau für die Steam-Anbindung: lädt die echten Module aus desktop/ (Rahmung,
// Verbindungsschicht, Steam-Dienst, Hosting-Sitzung, Relay-Kern) und stellt ihnen ein
// nachgebautes Steam zur Seite – mehrere "Konten" in einem Prozess, mit Lobbys, P2P-Paketen
// (zuverlässig, geordnet, mit Sitzungsanfrage) und Rückrufen, so wie steamworks.js sie anbietet.
// Bewusst JavaScript, aus demselben Grund wie relayHarness.mjs.
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const load = (name) => require(fileURLToPath(new URL(`../../desktop/${name}`, import.meta.url)));

const framingModule = load('steam-framing.cjs');
const linkModule = load('steam-link.cjs');
const steamModule = load('steam.cjs');
const hostSessionModule = load('host-session.cjs');
const relayModule = load('relay.cjs');

export const framing = {
  FRAGMENT_BYTES: framingModule.FRAGMENT_BYTES,
  MAX_PACKET_BYTES: framingModule.MAX_PACKET_BYTES,
  MAX_MESSAGE_BYTES: framingModule.MAX_MESSAGE_BYTES,
  REORDER_WINDOW: framingModule.REORDER_WINDOW,
  HEADER_BYTES: framingModule.HEADER_BYTES,
  KIND: { ...framingModule.KIND },
  decodePacket: (data) => framingModule.decodePacket(Buffer.from(data)),
  encodeOpen: (connId, lobbyId) => framingModule.encodeOpen(connId, BigInt(lobbyId)),
  encodeAccept: (connId) => framingModule.encodeAccept(connId),
  encodeData: (toHost, connId, seq, fragIndex, fragCount, bytes) =>
    framingModule.encodeData(toHost ? framingModule.KIND.DATA_TO_HOST : framingModule.KIND.DATA_TO_CLIENT, connId, seq, fragIndex, fragCount, Buffer.from(bytes)),
  /** Zerlegt Texte in Pakete; `accept` kann das Senden einzelner Pakete scheitern lassen. */
  packetsFor(texts, options = {}) {
    const packets = [];
    const sender = framingModule.createSender({
      connId: options.connId ?? 7,
      toHost: options.toHost ?? true,
      sendPacket: (data) => {
        if (options.accept && !options.accept(packets.length)) return false;
        packets.push(Buffer.from(data));
        return true;
      },
    });
    const results = texts.map((text) => sender.sendText(text));
    if (options.close) results.push(sender.sendClose(options.close.code, options.close.reason));
    return { packets, results, dead: sender.dead };
  },
  /** Schickt Pakete in der gegebenen Reihenfolge durch einen Empfänger. */
  receive(packets) {
    const texts = [];
    const closes = [];
    const errors = [];
    const receiver = framingModule.createReceiver({
      onText: (text) => texts.push(text),
      onClose: (code, reason) => closes.push({ code, reason }),
      onError: (detail) => errors.push(detail),
    });
    for (const raw of packets) {
      const packet = framingModule.decodePacket(Buffer.from(raw));
      if (packet) receiver.push(packet);
      else errors.push('undecodable');
    }
    return { texts, closes, errors, dead: receiver.dead, stats: { ...receiver.stats } };
  },
};

export const steamHelpers = {
  parseConnectLobby: steamModule.parseConnectLobby,
  parseLobbyData: steamModule.parseLobbyData,
  classifyInitError: steamModule.classifyInitError,
};

// ----------------------------------------------------------------- nachgebautes Steam

const CB = { LobbyDataUpdate: 4, LobbyChatUpdate: 5, P2PSessionRequest: 6, P2PSessionConnectFail: 7, GameLobbyJoinRequested: 8 };

/**
 * Ein Steam für Tests. `latencyMs`: Laufzeit jedes P2P-Pakets. Pakete eines Absenders an
 * einen Empfänger kommen zuverlässig und in Sendereihenfolge an – wie bei SendType.Reliable.
 */
export function createFakeSteam(options = {}) {
  const latencyMs = options.latencyMs ?? 0;
  const users = new Map();
  const lobbies = new Map();
  let nextLobby = 109775240000000001n;
  let nextUser = 76561190000000001n;
  const stats = { packets: 0, bytes: 0, largestPacket: 0, sessionRequests: 0 };

  function fire(user, id, value) {
    setTimeout(() => {
      for (const handler of [...(user.handlers.get(id) ?? [])]) handler(value);
    }, 0);
  }

  function lobbyView(record, user) {
    return {
      id: record.id,
      join: async () => lobbyView(record, user),
      leave() {
        if (!record.members.includes(user.id)) return;
        record.members = record.members.filter((m) => m !== user.id);
        if (record.members.length === 0) lobbies.delete(record.id);
        else if (record.owner === user.id) record.owner = record.members[0];
        for (const m of record.members) fire(users.get(m), CB.LobbyChatUpdate, { lobby: record.id, user_changed: user.id, making_change: user.id, member_state_change: 1 });
      },
      openInviteDialog() {
        user.invites++;
      },
      getMemberCount: () => BigInt(record.members.length),
      getMemberLimit: () => BigInt(record.limit),
      getMembers: () => record.members.map((steamId64) => ({ steamId64, steamId32: '', accountId: 0 })),
      getOwner: () => ({ steamId64: record.owner, steamId32: '', accountId: 0 }),
      setJoinable: () => true,
      getData: (key) => record.data[key] ?? null,
      setData(key, value) {
        record.data[String(key).toLowerCase()] = String(value);
        for (const m of record.members) fire(users.get(m), CB.LobbyDataUpdate, { lobby: record.id, member: record.id, success: true });
        return true;
      },
      deleteData(key) {
        delete record.data[key];
        return true;
      },
      getFullData: () => ({ ...record.data }),
      mergeFullData(data) {
        // Wie Steam: Schlüssel werden klein geschrieben gespeichert.
        for (const [key, value] of Object.entries(data)) record.data[key.toLowerCase()] = String(value);
        for (const m of record.members) fire(users.get(m), CB.LobbyDataUpdate, { lobby: record.id, member: record.id, success: true });
        return true;
      },
    };
  }

  function deliver(from, to, data) {
    to.packetsReceived++;
    const arrive = () => {
      if (to.accepted.has(from.id)) to.inbox.push({ from: from.id, data });
      else {
        // Noch keine Sitzung: Steam hält das Paket zurück und fragt den Empfänger.
        const held = to.held.get(from.id) ?? [];
        held.push(data);
        to.held.set(from.id, held);
        stats.sessionRequests++;
        fire(to, CB.P2PSessionRequest, { remote: from.id });
      }
    };
    if (latencyMs <= 0) {
      arrive();
      return;
    }
    // Eine Warteschlange je Empfänger mit einer einzigen Uhr: So bleibt die Reihenfolge sicher.
    to.transit.push({ due: Date.now() + latencyMs, arrive });
    if (to.transitTimer === null) armTransit(to);
  }

  function armTransit(to) {
    const head = to.transit[0];
    if (!head) return;
    to.transitTimer = setTimeout(() => {
      to.transitTimer = null;
      const now = Date.now();
      while (to.transit.length > 0 && to.transit[0].due <= now) to.transit.shift().arrive();
      armTransit(to);
    }, Math.max(0, head.due - Date.now()));
  }

  function addUser(name) {
    const user = {
      id: nextUser++,
      name,
      handlers: new Map(),
      inbox: [],
      held: new Map(),
      accepted: new Set(),
      packetsReceived: 0,
      transit: [],
      transitTimer: null,
      invites: 0,
      presence: {},
      achievements: new Set(),
      knownAchievements: new Set(options.achievements ?? []),
      stats: {},
      cloudFiles: new Map(),
      cloudEnabled: true,
      /** Bei `true` nimmt Steam keine Pakete dieses Kontos mehr an (Verbindung zu Steam weg). */
      offline: false,
      initCalls: 0,
    };
    users.set(user.id, user);
    const client = {
      localplayer: {
        getSteamId: () => ({ steamId64: user.id, steamId32: '', accountId: 0 }),
        getName: () => user.name,
        setRichPresence(key, value) {
          if (value === undefined || value === null) delete user.presence[key];
          else user.presence[key] = value;
        },
      },
      utils: { getAppId: () => 480 },
      apps: { isSubscribed: () => true },
      callback: {
        register(id, handler) {
          const list = user.handlers.get(id) ?? [];
          list.push(handler);
          user.handlers.set(id, list);
          return { disconnect: () => user.handlers.set(id, (user.handlers.get(id) ?? []).filter((h) => h !== handler)) };
        },
      },
      matchmaking: {
        async createLobby(type, limit) {
          const record = { id: nextLobby++, type, limit, owner: user.id, members: [user.id], data: {} };
          lobbies.set(record.id, record);
          return lobbyView(record, user);
        },
        async joinLobby(id) {
          const record = lobbies.get(id);
          if (!record) throw new Error('Lobby does not exist');
          if (!record.members.includes(user.id)) {
            if (record.members.length >= record.limit) throw new Error('Lobby is full');
            record.members.push(user.id);
            for (const m of record.members) fire(users.get(m), CB.LobbyChatUpdate, { lobby: record.id, user_changed: user.id, making_change: user.id, member_state_change: 0 });
          }
          return lobbyView(record, user);
        },
        async getLobbies() {
          return [...lobbies.values()].filter((r) => r.type === 2).map((r) => lobbyView(r, user));
        },
      },
      networking: {
        sendP2PPacket(steamId64, _sendType, data) {
          const to = users.get(steamId64);
          if (!to || user.offline || data.length > 1024 * 1024) return false;
          stats.packets++;
          stats.bytes += data.length;
          stats.largestPacket = Math.max(stats.largestPacket, data.length);
          // Wer sendet, nimmt Antworten des Empfängers an (so verhält sich Steam).
          client.networking.acceptP2PSession(steamId64);
          deliver(user, to, Buffer.from(data));
          return true;
        },
        isP2PPacketAvailable: () => (user.inbox.length > 0 ? user.inbox[0].data.length : 0),
        readP2PPacket(size) {
          const packet = user.inbox.shift();
          if (!packet) throw new Error('no packet');
          return { data: packet.data.subarray(0, size), size: Math.min(size, packet.data.length), steamId: { steamId64: packet.from, steamId32: '', accountId: 0 } };
        },
        acceptP2PSession(steamId64) {
          user.accepted.add(steamId64);
          const held = user.held.get(steamId64);
          if (held) {
            user.held.delete(steamId64);
            for (const data of held) user.inbox.push({ from: steamId64, data });
          }
        },
      },
      overlay: {
        activateInviteDialog() {
          user.invites++;
        },
      },
      achievement: {
        activate(name) {
          if (!user.knownAchievements.has(name)) return false;
          user.achievements.add(name);
          return true;
        },
        isActivated: (name) => user.achievements.has(name),
        clear: (name) => user.achievements.delete(name),
      },
      stats: {
        getInt: (name) => (name in user.stats ? user.stats[name] : null),
        setInt(name, value) {
          if (!(options.stats ?? []).includes(name)) return false;
          user.stats[name] = value;
          return true;
        },
        store: () => true,
      },
      cloud: {
        isEnabledForAccount: () => user.cloudEnabled,
        isEnabledForApp: () => user.cloudEnabled,
        readFile: (name) => user.cloudFiles.get(name) ?? '',
        writeFile(name, content) {
          user.cloudFiles.set(name, content);
          return true;
        },
        deleteFile: (name) => user.cloudFiles.delete(name),
        fileExists: (name) => user.cloudFiles.has(name),
        listFiles: () => [...user.cloudFiles].map(([fileName, content]) => ({ name: fileName, size: BigInt(content.length) })),
      },
    };
    return {
      user,
      steamId: String(user.id),
      /** Das, was `require('steamworks.js')` liefern würde. */
      steamworks: {
        init() {
          user.initCalls++;
          return client;
        },
      },
      /** Steam meldet: Einladung angenommen bzw. "Spiel beitreten" gewählt. */
      requestJoin: (lobbyId) => fire(user, CB.GameLobbyJoinRequested, { lobby_steam_id: BigInt(lobbyId), friend_steam_id: 0n }),
      /** Steam meldet: Die P2P-Sitzung zu `otherId` ist gescheitert. */
      failSession: (otherId) => fire(user, CB.P2PSessionConnectFail, { remote: BigInt(otherId), error: 4 }),
      /** Schickt ein rohes Paket (für Angriffe und Unsinn). */
      sendRaw: (toId, data) => client.networking.sendP2PPacket(BigInt(toId), 2, Buffer.from(data)),
      /** Eine fremde Lobby, wie sie mit der Test-App 480 in der Liste auftaucht. */
      async createForeignLobby(data = {}) {
        const view = await client.matchmaking.createLobby(2, 8);
        view.mergeFullData(data);
        return String(view.id);
      },
    };
  }

  return { addUser, stats, lobbyData: (lobbyId) => ({ ...(lobbies.get(BigInt(lobbyId))?.data ?? {}) }), lobbyMembers: (lobbyId) => (lobbies.get(BigInt(lobbyId))?.members ?? []).map(String) };
}

/**
 * Ein Spielrechner: Hosting-Sitzung + Steam-Dienst wie im Hauptprozess, dazu eine Brücke,
 * die sich für das Fenster so anfühlt wie `window.dwDesktop.steam` (Werte werden kopiert
 * wie beim IPC, Ereignisse kommen später und in Reihenfolge).
 */
export function createSteamNode(account, options = {}) {
  const logs = [];
  const events = [];
  const listeners = new Set();
  const host = hostSessionModule.createHostSession({ relay: relayModule, log: (line) => logs.push(`relay: ${line}`) });
  let queue = Promise.resolve();
  const service = steamModule.createSteamService({
    config: { appId: 480, devAppId: 480 },
    loadSteamworks: options.loadSteamworks ?? (() => account.steamworks),
    host,
    protocolVersion: relayModule.PROTOCOL_VERSION,
    version: '0.0.0-test',
    disabledReason: options.disabledReason ?? null,
    connectTimeoutMs: options.connectTimeoutMs ?? 3000,
    log: (line) => logs.push(line),
    emit: (event) => {
      const copy = structuredClone(event);
      events.push(copy);
      queue = queue.then(() => {
        for (const listener of [...listeners]) listener(copy);
      });
    },
  });
  if (options.init !== false) service.init();
  const call = (fn) => async (...args) => structuredClone(await fn(...structuredClone(args)));
  const bridge = {
    status: call(() => service.status()),
    createLobby: call((o) => service.createLobby(o)),
    joinLobby: call((id) => service.joinLobby(id)),
    leave: call(() => service.leave()),
    lobby: call(() => service.lobbyInfo()),
    listLobbies: call(() => service.listLobbies()),
    invite: call(() => service.invite()),
    takePendingJoin: call(() => service.takePendingJoin()),
    connect: call(() => service.connect()),
    disconnect: call((channel) => service.disconnect(channel)),
    send: (channel, text) => {
      // Wie ipcRenderer.send: einseitig, später, in Reihenfolge.
      queue = queue.then(() => void service.send(channel, text));
      return true;
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setRichPresence: call((entries) => (entries === null ? service.clearRichPresence() : service.setRichPresence(entries))),
    unlockAchievement: call((name) => service.unlockAchievement(name)),
    hasAchievement: call((name) => service.hasAchievement(name)),
    setStat: call((name, value) => service.setStat(name, value)),
    getStat: call((name) => service.getStat(name)),
    cloud: {
      list: call(() => service.cloudList()),
      read: call((name) => service.cloudRead(name)),
      write: call((name, content) => service.cloudWrite(name, content)),
      remove: call((name) => service.cloudDelete(name)),
    },
  };
  return {
    bridge,
    service,
    host,
    events,
    logs,
    /** Öffnet zusätzlich den WebSocket-Zugang desselben Relays (gemischter Betrieb). */
    startWebSocket: () => host.startWebSocket(0, { host: '127.0.0.1', allowEphemeral: true }),
    relayStatus: () => host.status(),
    async dispose() {
      await host.stop('host-left');
      service.dispose();
    },
  };
}

/**
 * Nur die Verbindungsschicht, ohne Dienst: ein Host-Zugang und beliebig viele Clients über
 * eine Paketstrecke im Speicher. Für Tests, die an einzelnen Paketen drehen wollen.
 */
export function createLinkBench(options = {}) {
  const lobbyId = 4711n;
  const members = new Set(options.members ?? ['100', '200']);
  const clients = new Map();
  const hostLinks = [];
  const hostReceived = [];
  const hostClosed = [];
  const toClientLog = [];
  let now = 0;
  const listener = linkModule.createSteamHostListener({
    lobbyId,
    isMember: (id) => members.has(id),
    now: () => now,
    send: (peerId, data) => {
      toClientLog.push({ peerId, packet: framingModule.decodePacket(data) });
      const client = clients.get(peerId);
      if (client) client.link.handlePacket('1', Buffer.from(data));
      return true;
    },
    onLink: (link) => {
      if (options.refuseLinks) {
        link.close(1013, 'busy');
        return null;
      }
      const entry = { link, remoteId: link.remoteId, address: link.address };
      hostLinks.push(entry);
      return {
        message: (text) => hostReceived.push({ from: link.remoteId, text }),
        violation: () => undefined,
        closed: (failed) => hostClosed.push({ from: link.remoteId, failed: failed === true }),
      };
    },
  });
  function addClient(peerId, clientOptions = {}) {
    const received = [];
    const closed = [];
    const sentPackets = [];
    const link = linkModule.createSteamClientLink({
      hostId: '1',
      lobbyId: clientOptions.lobbyId === undefined ? lobbyId : BigInt(clientOptions.lobbyId),
      connectTimeoutMs: clientOptions.connectTimeoutMs ?? 300,
      retryMs: clientOptions.retryMs ?? 50,
      send: (_hostId, data) => {
        sentPackets.push(Buffer.from(data));
        if (clientOptions.blackhole) return true;
        listener.handlePacket(peerId, Buffer.from(data));
        return true;
      },
      onMessage: (text) => received.push(text),
      onClose: (code, reason) => closed.push({ code, reason }),
    });
    const client = { link, received, closed, sentPackets, peerId };
    clients.set(peerId, client);
    return {
      received,
      closed,
      sentPackets,
      open: () => link.open().then(() => 'open', (err) => `failed: ${err.message}`),
      send: (text) => link.send(text),
      close: (code, reason) => link.close(code, reason),
      state: () => link.state,
      /** Speist ein Paket ein, als käme es vom Absender `fromId`. */
      inject: (fromId, data) => link.handlePacket(fromId, Buffer.from(data)),
      connId: link.connId,
    };
  }
  return {
    lobbyId: String(lobbyId),
    members,
    addClient,
    hostLinks,
    hostReceived,
    hostClosed,
    toClientLog,
    hostSend: (index, text) => hostLinks[index].link.send(text),
    hostClose: (index, code, reason) => hostLinks[index].link.close(code, reason),
    /** Speist ein Paket beim Host ein, als käme es von `fromId`. */
    injectToHost: (fromId, data) => listener.handlePacket(fromId, Buffer.from(data)),
    peerGone: (peerId, reason) => listener.peerGone(peerId, reason),
    peers: () => listener.peers(),
    stop: (reason) => listener.stop(reason),
    advance: (ms) => {
      now += ms;
    },
  };
}
