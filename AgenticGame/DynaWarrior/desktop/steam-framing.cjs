'use strict';
// Rahmung der Relay-Nachrichten für Steam-P2P (reine Logik, kein Steam, kein Electron).
//
// Das Relay-Protokoll besteht aus JSON-Textnachrichten bis LIMITS.frameChars Zeichen. Steam
// überträgt Pakete (Bytes). Diese Schicht
//   - zerlegt jede Nachricht in Pakete fester Höchstgröße und setzt sie wieder zusammen,
//   - nummeriert alle Pakete einer Verbindung fortlaufend und liefert sie beim Empfänger
//     streng in dieser Reihenfolge aus (doppelte werden verworfen, vertauschte kurz
//     zurückgehalten, eine Lücke, die sich nicht schließt, beendet die Verbindung),
//   - kennzeichnet jede Verbindung mit einer Zufallszahl, damit Nachzügler einer alten
//     Verbindung nicht in eine neue geraten.
// Der Lockstep verlässt sich darauf, dass jede Verbindung zuverlässig und geordnet ist;
// zuverlässig macht sie Steam (SendType.Reliable), die Ordnung wird hier zusätzlich geprüft.
//
// Paketaufbau (Big Endian):
//   0  u8   MAGIC
//   1  u8   VERSION
//   2  u8   kind (siehe KIND)
//   3  u8   reserviert (0)
//   4  u32  connId – Kennung der Verbindung, vom Client gewürfelt
//   8  u32  seq    – laufende Nummer je Richtung (DATA und CLOSE); bei OPEN/ACCEPT 0
//   12 ...  Nutzlast je nach kind:
//        OPEN   : u64 lobbyId
//        ACCEPT : –
//        DATA   : u16 fragIndex, u16 fragCount, Bytes (UTF-8-Ausschnitt der Nachricht)
//        CLOSE  : u16 code, UTF-8-Grund (höchstens 64 Bytes)
// Die Richtung steckt im kind: So können Host und Client Pakete auseinanderhalten, selbst
// wenn beide im selben Prozess dieselbe Steam-Kennung haben (Selbsttest per Loopback).

const MAGIC = 0xd7;
const VERSION = 1;
const HEADER_BYTES = 12;

const KIND = Object.freeze({
  OPEN: 1, // Client → Host
  ACCEPT: 2, // Host → Client
  DATA_TO_HOST: 3,
  DATA_TO_CLIENT: 4,
  CLOSE_TO_HOST: 5,
  CLOSE_TO_CLIENT: 6,
});

/**
 * Nutzlast je DATA-Paket. Steams altes P2P erlaubt zuverlässig bis 1 MiB je Paket, die
 * neueren Networking Messages 512 KiB. 60 kB bleibt weit darunter und hält einzelne Pakete
 * klein genug, dass ein großer Schnappschuss kleine Zugnachrichten nicht lange aufhält.
 */
const FRAGMENT_BYTES = 60000;
const MAX_PACKET_BYTES = HEADER_BYTES + 4 + FRAGMENT_BYTES;
/** Größte Nachricht: LIMITS.frameChars (262144) Zeichen zu höchstens drei UTF-8-Bytes. */
const MAX_MESSAGE_BYTES = 262144 * 3;
const MAX_FRAGMENTS = Math.ceil(MAX_MESSAGE_BYTES / FRAGMENT_BYTES);
/** So viele Pakete darf der Empfänger höchstens vorhalten, während er auf eine Lücke wartet. */
const REORDER_WINDOW = 64;
const MAX_REASON_BYTES = 64;
const MAX_SEQ = 0xffffffff;

function isUint32(v) {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= MAX_SEQ;
}

function header(kind, connId, seq, extraBytes) {
  const buf = Buffer.allocUnsafe(HEADER_BYTES + extraBytes);
  buf[0] = MAGIC;
  buf[1] = VERSION;
  buf[2] = kind;
  buf[3] = 0;
  buf.writeUInt32BE(connId, 4);
  buf.writeUInt32BE(seq, 8);
  return buf;
}

/** @param {number} connId @param {bigint} lobbyId */
function encodeOpen(connId, lobbyId) {
  const buf = header(KIND.OPEN, connId, 0, 8);
  buf.writeBigUInt64BE(BigInt.asUintN(64, lobbyId), HEADER_BYTES);
  return buf;
}

function encodeAccept(connId) {
  return header(KIND.ACCEPT, connId, 0, 0);
}

function encodeClose(kind, connId, seq, code, reason) {
  let text = Buffer.from(String(reason ?? ''), 'utf8');
  if (text.length > MAX_REASON_BYTES) text = text.subarray(0, MAX_REASON_BYTES);
  const buf = header(kind, connId, seq, 2 + text.length);
  buf.writeUInt16BE(code & 0xffff, HEADER_BYTES);
  text.copy(buf, HEADER_BYTES + 2);
  return buf;
}

function encodeData(kind, connId, seq, fragIndex, fragCount, bytes) {
  const buf = header(kind, connId, seq, 4 + bytes.length);
  buf.writeUInt16BE(fragIndex, HEADER_BYTES);
  buf.writeUInt16BE(fragCount, HEADER_BYTES + 2);
  bytes.copy(buf, HEADER_BYTES + 4);
  return buf;
}

/**
 * Liest ein Paket. Liefert `null` für alles, was kein gültiges Paket dieser Schicht ist –
 * fremde Daten dürfen nie eine Ausnahme auslösen.
 * @param {unknown} data
 */
function decodePacket(data) {
  if (!Buffer.isBuffer(data) && !(data instanceof Uint8Array)) return null;
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (buf.length < HEADER_BYTES || buf.length > MAX_PACKET_BYTES) return null;
  if (buf[0] !== MAGIC || buf[1] !== VERSION || buf[3] !== 0) return null;
  const kind = buf[2];
  const connId = buf.readUInt32BE(4);
  const seq = buf.readUInt32BE(8);
  const rest = buf.length - HEADER_BYTES;
  switch (kind) {
    case KIND.OPEN:
      if (rest !== 8 || seq !== 0) return null;
      return { kind, connId, seq, lobbyId: buf.readBigUInt64BE(HEADER_BYTES) };
    case KIND.ACCEPT:
      if (rest !== 0 || seq !== 0) return null;
      return { kind, connId, seq };
    case KIND.DATA_TO_HOST:
    case KIND.DATA_TO_CLIENT: {
      if (rest < 5) return null;
      const fragIndex = buf.readUInt16BE(HEADER_BYTES);
      const fragCount = buf.readUInt16BE(HEADER_BYTES + 2);
      if (fragCount < 1 || fragCount > MAX_FRAGMENTS || fragIndex >= fragCount) return null;
      // Kopie: Der Puffer gehört dem Aufrufer und kann wiederverwendet werden.
      return { kind, connId, seq, fragIndex, fragCount, bytes: Buffer.from(buf.subarray(HEADER_BYTES + 4)) };
    }
    case KIND.CLOSE_TO_HOST:
    case KIND.CLOSE_TO_CLIENT:
      if (rest < 2 || rest > 2 + MAX_REASON_BYTES) return null;
      return { kind, connId, seq, code: buf.readUInt16BE(HEADER_BYTES), reason: buf.toString('utf8', HEADER_BYTES + 2) };
    default:
      return null;
  }
}

/** Wahr für Pakete, die ein Client an den Host schickt. */
function isToHost(kind) {
  return kind === KIND.OPEN || kind === KIND.DATA_TO_HOST || kind === KIND.CLOSE_TO_HOST;
}

/**
 * Sendeseite einer Verbindung: zerlegt Texte in nummerierte DATA-Pakete.
 * `sendPacket(buffer)` liefert `false`, wenn Steam das Paket nicht annimmt.
 * @param {{ connId: number, toHost: boolean, sendPacket: (data: Buffer) => boolean }} options
 */
function createSender(options) {
  const { connId, sendPacket } = options;
  const dataKind = options.toHost ? KIND.DATA_TO_HOST : KIND.DATA_TO_CLIENT;
  const closeKind = options.toHost ? KIND.CLOSE_TO_HOST : KIND.CLOSE_TO_CLIENT;
  let seq = 0;
  let dead = false;

  function emit(buffer) {
    if (seq >= MAX_SEQ) dead = true;
    seq++;
    let ok = false;
    try {
      ok = sendPacket(buffer) === true;
    } catch {
      ok = false;
    }
    // Ein nicht gesendetes Paket reißt eine Lücke in die Nummerierung: Die Verbindung ist
    // damit unbrauchbar; der Aufrufer erfährt es über den Rückgabewert.
    if (!ok) dead = true;
    return ok;
  }

  return {
    get dead() {
      return dead;
    },
    /** Sendet eine Nachricht. `false`: nichts oder nur ein Teil ging hinaus, Verbindung schließen. */
    sendText(text) {
      if (dead || typeof text !== 'string') return false;
      const bytes = Buffer.from(text, 'utf8');
      if (bytes.length === 0 || bytes.length > MAX_MESSAGE_BYTES) return false;
      const fragCount = Math.ceil(bytes.length / FRAGMENT_BYTES);
      for (let i = 0; i < fragCount; i++) {
        const part = bytes.subarray(i * FRAGMENT_BYTES, Math.min(bytes.length, (i + 1) * FRAGMENT_BYTES));
        if (!emit(encodeData(dataKind, connId, seq, i, fragCount, part))) return false;
      }
      return true;
    },
    /** Letztes Paket der Verbindung; danach geht nichts mehr hinaus. */
    sendClose(code, reason) {
      if (dead) return false;
      const ok = emit(encodeClose(closeKind, connId, seq, code, reason));
      dead = true;
      return ok;
    },
  };
}

/**
 * Empfangsseite einer Verbindung: bringt Pakete in Reihenfolge und setzt Nachrichten
 * zusammen. Genau einer der Rückrufe `onClose`/`onError` beendet den Empfänger.
 * @param {{ onText: (text: string) => void, onClose: (code: number, reason: string) => void, onError: (detail: string) => void }} options
 */
function createReceiver(options) {
  const { onText, onClose, onError } = options;
  let expected = 0;
  let dead = false;
  /** @type {Map<number, any>} */
  const held = new Map();
  /** @type {Buffer[]} */
  let parts = [];
  let partCount = 0;
  let partBytes = 0;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const stats = { duplicates: 0, reordered: 0 };

  function fail(detail) {
    if (dead) return;
    dead = true;
    held.clear();
    parts = [];
    onError(detail);
  }

  function consume(packet) {
    if (packet.kind === KIND.CLOSE_TO_HOST || packet.kind === KIND.CLOSE_TO_CLIENT) {
      dead = true;
      held.clear();
      parts = [];
      onClose(packet.code, packet.reason);
      return;
    }
    if (packet.fragIndex !== parts.length) return fail('fragment-order');
    if (parts.length === 0) partCount = packet.fragCount;
    else if (packet.fragCount !== partCount) return fail('fragment-count');
    partBytes += packet.bytes.length;
    if (partBytes > MAX_MESSAGE_BYTES) return fail('message-too-large');
    // Nur das letzte Stück darf kürzer sein; sonst ließe sich mit Krümeln Arbeit erzwingen.
    if (packet.fragIndex < partCount - 1 && packet.bytes.length !== FRAGMENT_BYTES) return fail('fragment-size');
    parts.push(packet.bytes);
    if (parts.length < partCount) return undefined;
    const whole = parts.length === 1 ? parts[0] : Buffer.concat(parts, partBytes);
    parts = [];
    partBytes = 0;
    let text;
    try {
      text = decoder.decode(whole);
    } catch {
      return fail('bad-utf8');
    }
    onText(text);
    return undefined;
  }

  return {
    get dead() {
      return dead;
    },
    stats,
    /** Nimmt ein mit `decodePacket` gelesenes DATA- oder CLOSE-Paket entgegen. */
    push(packet) {
      if (dead) return;
      const seq = packet.seq;
      if (seq < expected) {
        stats.duplicates++;
        return;
      }
      if (seq > expected) {
        if (seq - expected > REORDER_WINDOW) {
          fail('sequence-gap');
          return;
        }
        if (held.has(seq)) stats.duplicates++;
        else {
          held.set(seq, packet);
          stats.reordered++;
        }
        return;
      }
      let next = packet;
      while (next && !dead) {
        expected++;
        consume(next);
        next = held.get(expected);
        if (next) held.delete(expected);
      }
    },
  };
}

module.exports = {
  MAGIC,
  VERSION,
  KIND,
  HEADER_BYTES,
  FRAGMENT_BYTES,
  MAX_PACKET_BYTES,
  MAX_MESSAGE_BYTES,
  MAX_FRAGMENTS,
  REORDER_WINDOW,
  isUint32,
  encodeOpen,
  encodeAccept,
  encodeClose,
  encodeData,
  decodePacket,
  isToHost,
  createSender,
  createReceiver,
};
