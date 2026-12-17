'use strict';
// Verbindungen des Relays über Steam-P2P (reine Logik: Pakete gehen über eine übergebene
// Sendefunktion hinaus und kommen über handlePacket() herein; Steam selbst steckt in
// desktop/steam.cjs, Tests benutzen ein nachgebautes Paketnetz).
//
//   Host:   createSteamHostListener  – nimmt Verbindungen von Lobby-Mitgliedern an und
//                                       übergibt sie als "Link" an den Relay-Kern.
//   Gast:   createSteamClientLink    – eine Verbindung zum Besitzer der Lobby.
//
// Ablauf: Der Gast schickt OPEN (Verbindungskennung + Lobby), der Host antwortet ACCEPT.
// Danach laufen in beide Richtungen nummerierte DATA-Pakete, am Ende ein CLOSE.
// Teilnehmer werden als Dezimalzeichenkette ihrer SteamID64 geführt.

const crypto = require('node:crypto');
const framing = require('./steam-framing.cjs');

const { KIND } = framing;
const ID_RE = /^[0-9]{1,20}$/;

/** Schließcodes dieser Schicht (angelehnt an die des WebSocket-Wegs). */
const CLOSE = Object.freeze({
  normal: 1000,
  goingAway: 1001,
  abnormal: 1006,
  timeout: 4000,
  protocol: 4001,
  unknownConnection: 4010,
  wrongLobby: 4011,
});

function noop() {}

/**
 * Hostseite. `send(peerId, buffer)` schickt ein Paket zuverlässig an einen Teilnehmer.
 * `isMember(peerId)` entscheidet, wer überhaupt gehört wird (nur Mitglieder der Lobby).
 * `onLink(link)` übergibt eine neue Verbindung an den Relay-Kern und liefert dessen
 * Rückrufe `{ message, violation, closed }` oder `null`, wenn der Kern ablehnt.
 * @param {{
 *   lobbyId: bigint,
 *   send: (peerId: string, data: Buffer) => boolean,
 *   isMember: (peerId: string) => boolean,
 *   onLink: (link: { address: string, remoteId: string, send(text: string): void, close(code: number, reason: string): void }) => ({ message(text: string): void, violation(detail: string): void, closed(failed?: boolean): void } | null),
 *   log?: (line: string) => void,
 *   now?: () => number,
 * }} options
 */
function createSteamHostListener(options) {
  const { lobbyId, send, isMember, onLink } = options;
  const log = typeof options.log === 'function' ? options.log : noop;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  /** @type {Map<string, { connId: number, sender: any, receiver: any, handlers: any, closed: boolean }>} */
  const peers = new Map();
  /** Wann einem Teilnehmer zuletzt "unbekannte Verbindung" gemeldet wurde (Schutz vor Echo-Stürmen). */
  const lastRefusal = new Map();
  let stopped = false;

  function refuse(peerId, connId, code, reason) {
    const t = now();
    if (t - (lastRefusal.get(peerId) ?? -Infinity) < 1000) return;
    lastRefusal.set(peerId, t);
    if (lastRefusal.size > 64) lastRefusal.delete(lastRefusal.keys().next().value);
    try {
      send(peerId, framing.encodeClose(KIND.CLOSE_TO_CLIENT, connId, 0, code, reason));
    } catch {
      /* nicht zustellbar */
    }
  }

  /** Beendet eine Verbindung von dieser Seite aus und meldet es dem Kern. */
  function drop(peerId, entry, failed, code, reason) {
    if (entry.closed) return;
    entry.closed = true;
    if (peers.get(peerId) === entry) peers.delete(peerId);
    if (code !== null) entry.sender.sendClose(code, reason);
    try {
      entry.handlers.closed(failed);
    } catch (err) {
      log(`steam link: close handler failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function open(peerId, connId) {
    const existing = peers.get(peerId);
    if (existing) {
      if (existing.connId === connId) {
        // Wiederholtes OPEN derselben Verbindung: nur die Zusage wiederholen.
        send(peerId, framing.encodeAccept(connId));
        return;
      }
      // Neue Verbindung desselben Teilnehmers: Die alte ist tot (Neustart, Wiederverbinden).
      drop(peerId, existing, false, null, 'replaced');
    }
    const entry = { connId, sender: null, receiver: null, handlers: null, closed: false };
    entry.sender = framing.createSender({ connId, toHost: false, sendPacket: (data) => send(peerId, data) });
    entry.receiver = framing.createReceiver({
      onText: (text) => entry.handlers.message(text),
      onClose: () => drop(peerId, entry, false, null, 'closed'),
      onError: (detail) => {
        log(`steam link: framing error (${detail}) from ${peerId}`);
        drop(peerId, entry, true, CLOSE.protocol, 'framing');
      },
    });
    const link = {
      address: `steam:${peerId}`,
      remoteId: peerId,
      send(text) {
        if (entry.closed) return;
        if (!entry.sender.sendText(text)) {
          // Steam nimmt nichts mehr an: Die Verbindung ist verloren. Erst nach dem laufenden
          // Aufruf melden, damit der Kern nicht mitten in einer Rundsendung umgebaut wird.
          setImmediate(() => drop(peerId, entry, true, null, 'send-failed'));
        }
      },
      close(code, reason) {
        if (entry.closed) return;
        entry.closed = true;
        if (peers.get(peerId) === entry) peers.delete(peerId);
        entry.sender.sendClose(code, reason);
      },
    };
    // Erst die Zusage, dann der Kern: So ist ACCEPT das erste Paket, das der Gast sieht.
    if (!send(peerId, framing.encodeAccept(connId))) {
      log(`steam link: could not answer ${peerId}`);
      return;
    }
    const handlers = onLink(link);
    if (!handlers) return;
    entry.handlers = handlers;
    if (!entry.closed) peers.set(peerId, entry);
  }

  return {
    /**
     * Verarbeitet ein eingegangenes Paket. Liefert `true`, wenn es an den Host gerichtet war
     * (auch wenn es verworfen wurde), sonst `false`.
     */
    handlePacket(peerId, data) {
      const packet = framing.decodePacket(data);
      if (!packet || !framing.isToHost(packet.kind)) return false;
      if (stopped || typeof peerId !== 'string' || !ID_RE.test(peerId)) return true;
      if (!isMember(peerId)) return true;
      if (packet.kind === KIND.OPEN) {
        if (packet.lobbyId !== BigInt.asUintN(64, lobbyId)) refuse(peerId, packet.connId, CLOSE.wrongLobby, 'wrong-lobby');
        else open(peerId, packet.connId);
        return true;
      }
      const entry = peers.get(peerId);
      if (!entry || entry.connId !== packet.connId) {
        // Der Gast glaubt an eine Verbindung, die es hier nicht (mehr) gibt.
        refuse(peerId, packet.connId, CLOSE.unknownConnection, 'unknown-connection');
        return true;
      }
      entry.receiver.push(packet);
      return true;
    },
    /** Ein Teilnehmer ist nicht mehr erreichbar (Lobby verlassen, P2P-Sitzung gescheitert). */
    peerGone(peerId, reason = 'gone') {
      const entry = peers.get(peerId);
      if (entry) drop(peerId, entry, false, CLOSE.goingAway, reason);
    },
    /** Beendet alle Verbindungen, die der Kern nicht schon selbst geschlossen hat. */
    stop(reason = 'host-left') {
      if (stopped) return;
      stopped = true;
      for (const [peerId, entry] of [...peers]) drop(peerId, entry, false, CLOSE.goingAway, reason);
      peers.clear();
    },
    /** Kennungen der gerade verbundenen Teilnehmer. */
    peers() {
      return [...peers.keys()];
    },
  };
}

/**
 * Gastseite: eine Verbindung zum Host (Besitzer der Lobby).
 * @param {{
 *   hostId: string,
 *   lobbyId: bigint,
 *   send: (peerId: string, data: Buffer) => boolean,
 *   onMessage: (text: string) => void,
 *   onClose: (code: number, reason: string) => void,
 *   connectTimeoutMs?: number,
 *   retryMs?: number,
 *   connId?: number,
 * }} options
 */
function createSteamClientLink(options) {
  const { hostId, lobbyId, send, onMessage, onClose } = options;
  const connectTimeoutMs = options.connectTimeoutMs ?? 15000;
  const retryMs = options.retryMs ?? 2000;
  const connId = framing.isUint32(options.connId) ? options.connId : crypto.randomInt(1, 0xffffffff);
  /** @type {'idle' | 'connecting' | 'open' | 'closed'} */
  let state = 'idle';
  let pending = null;
  let retryTimer = null;
  let timeoutTimer = null;

  const sender = framing.createSender({ connId, toHost: true, sendPacket: (data) => send(hostId, data) });
  const receiver = framing.createReceiver({
    onText: (text) => {
      if (state === 'open') onMessage(text);
    },
    onClose: (code, reason) => finish(code, reason, false),
    onError: (detail) => {
      sender.sendClose(CLOSE.protocol, 'framing');
      finish(CLOSE.protocol, `framing: ${detail}`, false);
    },
  });

  function clearTimers() {
    clearInterval(retryTimer);
    clearTimeout(timeoutTimer);
    retryTimer = null;
    timeoutTimer = null;
  }

  /** Beendet die Verbindung genau einmal. `local`: von dieser Seite gewollt (kein onClose). */
  function finish(code, reason, local) {
    if (state === 'closed') return;
    const wasOpen = state === 'open';
    state = 'closed';
    clearTimers();
    const waiting = pending;
    pending = null;
    if (waiting) waiting.reject(new Error(reason || 'closed'));
    else if (wasOpen && !local) onClose(code, reason);
  }

  function accepted() {
    if (state !== 'connecting') return;
    state = 'open';
    clearTimers();
    const waiting = pending;
    pending = null;
    if (waiting) waiting.resolve();
  }

  return {
    connId,
    get state() {
      return state;
    },
    /** Baut die Verbindung auf. Scheitert mit einem Error, dessen Text den Grund nennt. */
    open() {
      if (state !== 'idle') return Promise.reject(new Error('already-used'));
      state = 'connecting';
      return new Promise((resolve, reject) => {
        pending = { resolve, reject };
        const knock = () => {
          try {
            return send(hostId, framing.encodeOpen(connId, lobbyId)) === true;
          } catch {
            return false;
          }
        };
        // Der Aufbau einer P2P-Sitzung kann dauern (NAT, Steam-Relay). OPEN ist zuverlässig;
        // die Wiederholung hilft nur, wenn Steam den ersten Versuch gar nicht angenommen hat.
        // Die Uhren laufen vor dem ersten Anklopfen: Die Antwort kann sofort kommen.
        retryTimer = setInterval(knock, retryMs);
        timeoutTimer = setTimeout(() => finish(CLOSE.timeout, 'connect-timeout', false), connectTimeoutMs);
        knock();
      });
    },
    send(text) {
      if (state !== 'open') return false;
      if (sender.sendText(text)) return true;
      setImmediate(() => finish(CLOSE.abnormal, 'send-failed', false));
      return false;
    },
    /** Schließt von dieser Seite; `onClose` wird dabei nicht aufgerufen. */
    close(code = CLOSE.normal, reason = 'closed') {
      if (state === 'closed') return;
      if (state === 'open' || state === 'connecting') sender.sendClose(code, reason);
      finish(code, reason, true);
    },
    /** Die P2P-Sitzung zum Host ist gescheitert oder der Host hat die Lobby verlassen. */
    peerFailed(reason = 'p2p-failed') {
      // Falls die Strecke doch noch trägt, erfährt der Host es sofort statt erst nach seiner Wartezeit.
      if (state === 'open') sender.sendClose(CLOSE.abnormal, reason);
      finish(CLOSE.abnormal, reason, false);
    },
    /** Verarbeitet ein eingegangenes Paket; `true`, wenn es dieser Verbindung galt. */
    handlePacket(peerId, data) {
      const packet = framing.decodePacket(data);
      if (!packet || framing.isToHost(packet.kind)) return false;
      if (peerId !== hostId || packet.connId !== connId || state === 'closed' || state === 'idle') return true;
      if (packet.kind === KIND.ACCEPT) {
        accepted();
        return true;
      }
      // Absage außer der Reihe (der Host kennt die Verbindung nicht oder nicht mehr): Sie trägt
      // keine gültige laufende Nummer und darf deshalb nicht durch den Empfänger laufen.
      if (packet.kind === KIND.CLOSE_TO_CLIENT && (packet.code === CLOSE.unknownConnection || packet.code === CLOSE.wrongLobby)) {
        finish(packet.code, packet.reason, false);
        return true;
      }
      // Daten mit der eigenen (gewürfelten) Kennung belegen, dass der Host OPEN gesehen hat.
      if (state === 'connecting') accepted();
      receiver.push(packet);
      return true;
    },
  };
}

module.exports = { CLOSE, createSteamHostListener, createSteamClientLink };
