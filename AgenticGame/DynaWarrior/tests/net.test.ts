import { describe, expect, it } from 'vitest';
import { canonicalJson, diffStates, hashState, hashString } from '../src/net/hash';
import { Lobby, LobbyError, type LobbyEvent, type LobbyOptions } from '../src/net/lobby';
import { LockstepSession, type LockstepEvent } from '../src/net/lockstep';
import {
  DEFAULT_PORT, LIMITS, MAX_PLAYERS, PROTOCOL_VERSION, SPEED_MAX, SPEED_MIN,
  decodeClientMessage, decodeServerMessage, encodeMessage, escapeHtml, isJson, parseRelayAddress, sanitizeName, sanitizeText,
  type Json, type LobbyState,
} from '../src/net/protocol';
import { VirtualScheduler, seededRandom } from '../src/net/scheduler';
import { LoopbackHub, WebSocketTransport } from '../src/net/transport';
import { loadGameAdapter } from './net/gameAdapter';
import { lanAddresses, relayConstants, runRelayCli, startRelay } from './net/relayHarness.mjs';
import {
  applyToyCommand, compareHistories, createCluster, createToy, eventsOf, parseToyCommand, tickToy, type ToyCmd, type ToyState,
} from './net/toy';

const frame = (value: unknown): string => JSON.stringify(value);

// ------------------------------------------------------------------- (a) Protokoll

describe('Protokoll: Prüfung eingehender Nachrichten', () => {
  const lobby: LobbyState = {
    phase: 'lobby',
    hostId: 0,
    maxPlayers: 4,
    slots: [{ id: 0, name: 'Ada', faction: 'dyna', ready: true, connected: true, setup: {}, rtt: 12 }, null, null, null],
    setup: { difficulty: 'normal' },
  };

  it('nimmt wohlgeformte Nachrichten an und baut sie neu auf', () => {
    const hello = decodeClientMessage(frame({ t: 'hello', protocol: PROTOCOL_VERSION, build: '0.1.0+3', name: '  Ada\u202e  Lovelace ', extra: 1 }));
    expect(hello).toEqual({ ok: true, msg: { t: 'hello', protocol: PROTOCOL_VERSION, build: '0.1.0+3', name: 'Ada Lovelace' } });

    const turn = decodeClientMessage(frame({ t: 'turn', turn: 5, cmds: [{ k: 'op', id: 3 }], ctl: [{ k: 'pause', on: true }], junk: 'x' }));
    expect(turn).toEqual({ ok: true, msg: { t: 'turn', turn: 5, cmds: [{ k: 'op', id: 3 }], ctl: [{ k: 'pause', on: true }] } });

    expect(decodeClientMessage(frame({ t: 'reopen', junk: 1 }))).toEqual({ ok: true, msg: { t: 'reopen' } });
    expect(decodeServerMessage(frame({ t: 'reopen', from: 0, junk: 1 }))).toEqual({ ok: true, msg: { t: 'reopen', from: 0 } });
    expect(decodeServerMessage(frame({ t: 'reopen' })).ok).toBe(false);
    expect(decodeServerMessage(frame({ t: 'reopen', from: 9 })).ok).toBe(false);

    const relayed = decodeServerMessage(frame({ t: 'turn', from: 2, turn: 5, cmds: [] }));
    expect(relayed).toEqual({ ok: true, msg: { t: 'turn', from: 2, turn: 5, cmds: [] } });

    const welcome = decodeServerMessage(frame({ t: 'welcome', playerId: 0, hostId: 0, token: 'abcdefgh1234', phase: 'lobby', turn: -1, lobby }));
    expect(welcome.ok).toBe(true);

    const start = decodeServerMessage(frame({
      t: 'start', from: 0, hostId: 0, setup: { seed: 1 }, seed: 99,
      players: [{ id: 1, name: 'B', faction: null, setup: {} }, { id: 0, name: 'A', faction: 'dyna', setup: { doctrine: 'x' } }],
    }));
    expect(start.ok && start.msg.t === 'start' && start.msg.players.map((p) => p.id)).toEqual([0, 1]);
  });

  it('weist Unsinn zurück', () => {
    const bad: unknown[] = [
      undefined, null, 42, {}, new Uint8Array(4),
      '', 'not json', '[]', '"text"', 'null', '{}', '{"t":5}', '{"t":"nope"}',
      frame({ t: 'hello', protocol: '1', build: 'x', name: 'a' }),
      frame({ t: 'hello', protocol: 1, build: 'has space', name: 'a' }),
      frame({ t: 'hello', protocol: 1, build: 'x', name: 'a', hostKey: 'short' }),
      frame({ t: 'hello', protocol: 1, build: 'x', name: 'a', resume: { playerId: 9, token: 'abcdefgh' } }),
      frame({ t: 'turn', turn: -1, cmds: [] }),
      frame({ t: 'turn', turn: 1.5, cmds: [] }),
      frame({ t: 'turn', turn: 1 }),
      frame({ t: 'turn', turn: 1, cmds: 'x' }),
      frame({ t: 'turn', turn: 1, cmds: [], ctl: [{ k: 'speed', value: 1000 }] }),
      frame({ t: 'turn', turn: 1, cmds: [], ctl: [{ k: 'boom' }] }),
      frame({ t: 'hash', turn: 1, hash: 'NOT-HEX!' }),
      frame({ t: 'hash', turn: 1, hash: 'ab' }),
      frame({ t: 'chat', text: '   \u0000 ' }),
      frame({ t: 'chat' }),
      frame({ t: 'start', setup: {}, seed: -1 }),
      frame({ t: 'start', setup: [], seed: 1 }),
      frame({ t: 'snap', to: 1, id: 1, seq: 3, total: 3, data: 'x' }),
      frame({ t: 'snap', to: 1, id: 1, seq: 0, total: 1, data: '' }),
      frame({ t: 'snapReq', reason: 'because', turn: 1 }),
      frame({ t: 'ctlReq', ctl: { k: 'speed', value: Number.NaN } }),
      frame({ t: 'roster', op: 'ban', player: 1, turn: 1, seq: 1 }),
      frame({ t: 'roster', op: 'drop', player: 7, turn: 1, seq: 1 }),
      frame({ t: 'kick', player: 'all' }),
      frame({ t: 'ping', n: -4 }),
      frame({ t: 'lobbyPlayer', faction: 'bad faction!' }),
      frame({ t: 'lobbyPlayer', ready: 'yes' }),
      frame({ t: 'lobbySetup', setup: 'x' }),
    ];
    for (const raw of bad) expect(decodeClientMessage(raw).ok, String(raw)).toBe(false);

    const badServer: unknown[] = [
      frame({ t: 'turn', turn: 1, cmds: [] }), // ohne Absender
      frame({ t: 'turn', from: 4, turn: 1, cmds: [] }),
      frame({ t: 'welcome', playerId: 0, hostId: 0, token: 'abcdefgh1234', phase: 'party', turn: 0, lobby }),
      frame({ t: 'welcome', playerId: 0, hostId: 0, token: 'abcdefgh1234', phase: 'lobby', turn: 0, lobby: { ...lobby, slots: [null] } }),
      frame({ t: 'lobby', state: { ...lobby, slots: [{ ...lobby.slots[0], id: 2 }, null, null, null] } }),
      frame({ t: 'reject', reason: 'whatever' }),
      frame({ t: 'bye', reason: 42 }),
      frame({ t: 'peer', player: 1 }),
      frame({ t: 'host', hostId: 12 }),
      frame({ t: 'start', from: 0, hostId: 0, setup: {}, seed: 1, players: [] }),
      frame({ t: 'start', from: 0, hostId: 0, setup: {}, seed: 1, players: [{ id: 0, name: 'A', faction: null, setup: {} }, { id: 0, name: 'B', faction: null, setup: {} }] }),
      frame({ t: 'hello', protocol: 1, build: 'x', name: 'a' }), // falsche Richtung
    ];
    for (const raw of badServer) expect(decodeServerMessage(raw).ok, String(raw)).toBe(false);
  });

  it('begrenzt Größe, Anzahl und Tiefe', () => {
    const huge = frame({ t: 'chat', text: 'a'.repeat(LIMITS.frameChars) });
    expect(decodeClientMessage(huge)).toEqual({ ok: false, error: 'too-large' });
    // Über der Grenze für gewöhnliche Rahmen, aber unter der für Snapshot-Stücke.
    const big = frame({ t: 'turn', turn: 1, cmds: ['a'.repeat(LIMITS.smallFrameChars)] });
    expect(decodeClientMessage(big)).toEqual({ ok: false, error: 'too-large' });

    const many = frame({ t: 'turn', turn: 1, cmds: Array.from({ length: LIMITS.commandsPerTurn + 1 }, () => 0) });
    expect(decodeClientMessage(many).ok).toBe(false);
    const fat = frame({ t: 'turn', turn: 1, cmds: ['a'.repeat(LIMITS.turnChars)] });
    expect(decodeClientMessage(fat).ok).toBe(false);

    let deep: unknown = 1;
    for (let i = 0; i < LIMITS.jsonDepth + 2; i++) deep = [deep];
    expect(decodeClientMessage(frame({ t: 'turn', turn: 1, cmds: [deep] })).ok).toBe(false);
    expect(isJson(deep)).toBe(false);

    const fatSetup = frame({ t: 'lobbySetup', setup: { blob: 'a'.repeat(LIMITS.setupChars) } });
    expect(decodeClientMessage(fatSetup).ok).toBe(false);

    const chunk = 'a'.repeat(LIMITS.snapshotChunkChars);
    expect(decodeClientMessage(frame({ t: 'snap', to: 1, id: 1, seq: 0, total: 2, data: chunk })).ok).toBe(true);
    expect(decodeClientMessage(frame({ t: 'snap', to: 1, id: 1, seq: 0, total: 2, data: `${chunk}a` })).ok).toBe(false);
    expect(decodeClientMessage(frame({ t: 'snap', to: 1, id: 1, seq: 0, total: LIMITS.snapshotChunks + 1, data: 'a' })).ok).toBe(false);

    expect(() => encodeMessage({ t: 'chat', text: 'a'.repeat(LIMITS.smallFrameChars) })).toThrow(RangeError);
  });

  it('lässt keine Prototyp-Schlüssel durch', () => {
    const evil = '{"t":"turn","turn":1,"cmds":[{"__proto__":{"admin":true}}]}';
    expect(decodeClientMessage(evil).ok).toBe(false);
    expect(decodeClientMessage('{"t":"lobbySetup","setup":{"constructor":{"prototype":{}}}}').ok).toBe(false);
    expect(({} as Record<string, unknown>).admin).toBeUndefined();
  });

  it('bereinigt Namen und Texte', () => {
    expect(sanitizeName('  <b>Eve</b>\u0007 "x" ')).toBe('bEve/b x');
    expect(sanitizeName('a'.repeat(100))).toBe('a'.repeat(LIMITS.nameLength));
    expect(sanitizeName('\u200b\u200b')).toBeNull();
    expect(sanitizeName(7)).toBeNull();
    expect(sanitizeName('Zoë 😀')).toBe('Zoë 😀');
    expect(sanitizeText('  hallo\n\twelt  ')).toBe('hallo welt');
    expect(sanitizeText('x'.repeat(5000))).toBeNull();
    expect(escapeHtml('<img src=x onerror="a()">')).not.toMatch(/[<>"]/);
    const hello = decodeClientMessage(frame({ t: 'hello', protocol: 1, build: 'b', name: '\u0000' }));
    expect(hello.ok && hello.msg.t === 'hello' && hello.msg.name).toBe('Player');
  });

  it('versteht Adresseingaben', () => {
    expect(parseRelayAddress('192.168.1.5')).toBe(`ws://192.168.1.5:${DEFAULT_PORT}`);
    expect(parseRelayAddress(' 10.0.0.2:5000 ')).toBe('ws://10.0.0.2:5000');
    expect(parseRelayAddress('mein-pc')).toBe(`ws://mein-pc:${DEFAULT_PORT}`);
    expect(parseRelayAddress('::1')).toBe(`ws://[::1]:${DEFAULT_PORT}`);
    expect(parseRelayAddress('[fe80::1]:47801')).toBe('ws://[fe80::1]:47801');
    expect(parseRelayAddress('wss://relay.example.org')).toBe(`wss://relay.example.org:${DEFAULT_PORT}`);
    for (const bad of ['', 'http://x', 'a b', 'ws://user:pw@host', 'host/path', 'host:99999', 'host:0']) {
      expect(parseRelayAddress(bad), bad).toBeNull();
    }
  });

  it('hält die Grenzwerte konsistent', () => {
    expect(MAX_PLAYERS).toBe(4);
    expect(SPEED_MIN).toBeLessThan(1);
    expect(SPEED_MAX).toBeGreaterThan(1);
    expect(LIMITS.smallFrameChars).toBeGreaterThan(LIMITS.turnChars);
    // Schlimmster Fall: jedes Zeichen eines Stücks wird als \uXXXX maskiert.
    expect(LIMITS.frameChars).toBeGreaterThanOrEqual(LIMITS.snapshotChunkChars * 6 + 1024);
  });
});

// ------------------------------------------------------------------------ (b) Hash

describe('Hash: kanonisch und stabil', () => {
  it('hängt nicht von der Reihenfolge der Schlüssel ab', () => {
    const a = { x: 1, y: { p: [1, 2, { q: 'z' }], r: null }, z: 'text' };
    const b = { z: 'text', y: { r: null, p: [1, 2, { q: 'z' }] }, x: 1 };
    expect(hashState(a)).toBe(hashState(b));
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(hashState(a)).toMatch(/^[0-9a-f]{16}$/);
  });

  it('unterscheidet, was sich unterscheidet', () => {
    const base = { a: [1, 2, 3], b: { c: 0.1 }, d: 'x', e: true, f: null };
    const variants: unknown[] = [
      { ...base, a: [1, 3, 2] },
      { ...base, a: [1, 2] },
      { ...base, b: { c: 0.1000000001 } },
      { ...base, d: 'y' },
      { ...base, e: false },
      { ...base, f: 0 },
      { ...base, g: null },
      { a: [1, 2, 3], b: { c: 0.1 }, d: 'x', e: true },
      { ...base, a: ['1', 2, 3] },
      { ...base, a: [[1, 2, 3]] },
      { ...base, b: [] },
    ];
    const seen = new Set([hashState(base)]);
    for (const v of variants) {
      const h = hashState(v);
      expect(seen.has(h), canonicalJson(v)).toBe(false);
      seen.add(h);
    }
    expect(hashState('ab')).not.toBe(hashState(['a', 'b']));
    expect(hashState({ ab: 1 })).not.toBe(hashState({ a: { b: 1 } }));
    expect(hashState(1)).not.toBe(hashState('1'));
    expect(hashState(2 ** 31)).not.toBe(hashState(-(2 ** 31)));
    expect(hashString('abc')).not.toBe(hashString('abd'));
  });

  it('folgt den Regeln von JSON (Snapshot-Rundreise ändert den Hash nicht)', () => {
    const state = {
      n: -0, inf: Number.POSITIVE_INFINITY, nan: Number.NaN, undef: undefined, fn: () => 1,
      list: [undefined, 1.5, 2 ** 40, -7, 1e-9], nested: { keep: 'ja', drop: undefined }, when: new Date(0),
    };
    const round = JSON.parse(JSON.stringify(state)) as unknown;
    expect(hashState(state)).toBe(hashState(round));
    expect(hashState({ a: undefined })).toBe(hashState({}));
    expect(hashState({ a: 0 })).toBe(hashState({ a: -0 }));
  });

  it('kann Schlüssel der obersten Ebene auslassen', () => {
    const a = { day: 3, log: ['Hallo'], inner: { log: 1 } };
    const b = { day: 3, log: ['Hello'], inner: { log: 1 } };
    expect(hashState(a)).not.toBe(hashState(b));
    expect(hashState(a, { skipKeys: ['log'] })).toBe(hashState(b, { skipKeys: ['log'] }));
    // Nur die oberste Ebene: ein gleichnamiger Schlüssel weiter unten zählt weiterhin.
    expect(hashState(a, { skipKeys: ['log'] })).not.toBe(hashState({ ...a, inner: { log: 2 } }, { skipKeys: ['log'] }));
  });

  it('meldet Zyklen und nennt Unterschiede', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => hashState(cyclic)).toThrow(RangeError);
    expect(diffStates({ a: 1, b: [1, 2], c: { d: 'x' } }, { a: 1, b: [1, 3], c: { d: 'y' }, e: 1 })).toEqual([
      '$.b[1]: 2 != 3',
      '$.c.d: "x" != "y"',
      '$.e: undefined != 1',
    ]);
    expect(diffStates({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] })).toEqual([]);
  });

  it('ist über große Zustände schnell genug', () => {
    const big = { rows: Array.from({ length: 5000 }, (_, i) => ({ id: i, name: `row-${i}`, v: i * 0.37, tags: ['a', 'b'] })) };
    const started = performance.now();
    const h1 = hashState(big);
    const elapsed = performance.now() - started;
    expect(h1).toBe(hashState(JSON.parse(JSON.stringify(big))));
    expect(elapsed).toBeLessThan(500);
  });
});

// ------------------------------------------------------------- (c) Lockstep im Takt

describe('Lockstep: vier Teilnehmer bleiben gleich', () => {
  it('500 Züge mit Laufzeit, Schwankung und zufälligen Kommandos enden mit gleichen Hashes', () => {
    const c = createCluster({ hub: { latencyMs: 35, jitterMs: 40 } });
    expect(c.runToTurn(500)).toBe(true);
    const { compared, mismatches } = compareHistories(c.peers, 0, 500);
    expect(compared).toBe(500);
    expect(mismatches).toEqual([]);
    const issued = Object.values((c.peers[0].session.state as ToyState).commands).reduce((a, b) => a + b, 0);
    expect(issued).toBeGreaterThan(200);
    for (const p of c.peers) {
      expect(eventsOf(p, 'desync')).toEqual([]);
      expect(eventsOf(p, 'resync')).toEqual([]);
      expect(eventsOf(p, 'error')).toEqual([]);
      expect(p.session.stats().turnsExecuted).toBeGreaterThanOrEqual(500);
    }
    // Der Takt hält ungefähr die Solldauer: 500 Züge à 100 ms.
    expect(c.scheduler.now()).toBeGreaterThan(500 * 100 * 0.9);
    expect(c.scheduler.now()).toBeLessThan(500 * 100 * 1.6);
  });

  it('führt jeden Zug auf jedem Teilnehmer genau einmal und in aufsteigender Spielerfolge aus', () => {
    const orders = new Set<string>();
    const applied = new Map<number, number[]>();
    let current = -1;
    const c = createCluster({
      hub: { latencyMs: 20, jitterMs: 20 },
      session: {
        callbacks: {
          applyTurn: (_s, turn, list) => {
            orders.add(list.map((e) => e.playerId).join(','));
            const turns = applied.get(current) ?? [];
            turns.push(turn);
            applied.set(current, turns);
          },
          hash: () => '00000000',
          serialize: () => '{}',
          deserialize: () => createToy(1),
        },
      },
    });
    // Merken, welche Sitzung gerade rechnet: Jede meldet ihren Zug direkt nach applyTurn.
    for (const p of c.peers) {
      p.session.on((e) => {
        if (e.type !== 'turn') return;
        const turns = applied.get(-1) ?? [];
        applied.set(-1, []);
        applied.set(p.id, [...(applied.get(p.id) ?? []), ...turns]);
      });
    }
    expect(c.runToTurn(120)).toBe(true);
    expect([...orders]).toEqual(['0,1,2,3']);
    for (const p of c.peers) {
      expect((applied.get(p.id) ?? []).slice(0, 120)).toEqual(Array.from({ length: 120 }, (_, i) => i));
    }
  });

  it('stockt, statt auseinanderzulaufen, wenn ein Teilnehmer hängt', () => {
    const c = createCluster({ hub: { latencyMs: 30, jitterMs: 20 } });
    expect(c.runToTurn(60)).toBe(true);
    c.hub.hold(2, true);
    const before = c.minTurn();
    c.run(() => false, 3000);
    // Niemand kommt weiter als bis zu den Zügen, für die das Siegel von Spieler 2 noch da war.
    for (const p of c.peers) expect(p.session.turn).toBeLessThanOrEqual(before + 3);
    for (const p of c.peers.filter((x) => x.id !== 2)) {
      const stalls = eventsOf(p, 'stall').filter((e) => e.waitingFor.length > 0);
      expect(stalls.length).toBeGreaterThan(0);
      expect(stalls[0].waitingFor).toEqual([2]);
      expect(p.session.waitingFor).toEqual([2]);
    }
    c.hub.hold(2, false);
    expect(c.runToTurn(200)).toBe(true);
    const { compared, mismatches } = compareHistories(c.peers, 0, 200);
    expect(compared).toBe(200);
    expect(mismatches).toEqual([]);
    for (const p of c.peers) {
      expect(eventsOf(p, 'desync')).toEqual([]);
      expect(eventsOf(p, 'resync')).toEqual([]);
      // Das Ende des Stockens wird gemeldet.
      if (p.id !== 2) expect(eventsOf(p, 'stall').some((e) => e.waitingFor.length === 0)).toBe(true);
    }
  });

  it('verträgt eine hohe Laufzeit eines einzelnen Teilnehmers', () => {
    const c = createCluster({ hub: { latencyMs: 10 } });
    c.hub.setLink(3, { latencyMs: 400, jitterMs: 150 });
    expect(c.runToTurn(150)).toBe(true);
    expect(compareHistories(c.peers, 0, 150)).toEqual({ compared: 150, mismatches: [] });
    for (const p of c.peers) expect(eventsOf(p, 'resync')).toEqual([]);
  });

  it('funktioniert mit größerer Eingabeverzögerung und im Handbetrieb', () => {
    const c = createCluster({ hub: { latencyMs: 60, jitterMs: 30 }, session: { inputDelay: 3 } });
    expect(c.runToTurn(100)).toBe(true);
    expect(compareHistories(c.peers, 0, 100)).toEqual({ compared: 100, mismatches: [] });

    const scheduler = new VirtualScheduler();
    const hub = new LoopbackHub({ scheduler });
    const transport = hub.createTransport(0);
    void transport.connect();
    const state = createToy(3);
    const solo = new LockstepSession<ToyState, { k: 'add'; n: number }>({
      transport, localId: 0, players: [0], hostId: 0, state, scheduler, manual: true,
      callbacks: {
        applyTurn: (s, _t, list) => {
          for (const e of list) for (const cmd of e.commands) s.acc += cmd.n;
        },
        hash: (s) => hashState(s),
        serialize: (s) => JSON.stringify(s),
        deserialize: (t) => JSON.parse(t) as ToyState,
      },
    });
    solo.start();
    expect(solo.issue({ k: 'add', n: 5 })).toBe(1);
    expect(solo.canAdvance()).toBe(true);
    expect(solo.advance()).toBe(true); // Zug 0, Kommando liegt in Zug 1
    expect(state.acc).toBe(1);
    expect(solo.advance()).toBe(true);
    expect(state.acc).toBe(6);
    expect(solo.turn).toBe(2);
  });

  it('läuft im Einzelspiel über denselben Pfad', () => {
    const c = createCluster({ players: 1 });
    expect(c.runToTurn(50)).toBe(true);
    const s = c.peers[0].session.state as ToyState;
    expect(s.days).toBe(50);
    expect(c.peers[0].session.isHost).toBe(true);
    expect(eventsOf(c.peers[0], 'stall')).toEqual([]);
  });

  it('verwirft ungültige Kommandos auf allen Teilnehmern gleich', () => {
    const c = createCluster({ players: 2, hub: { latencyMs: 10 } });
    expect(c.runToTurn(5, undefined, false)).toBe(true);
    const session = c.peers[1].session as unknown as LockstepSession<ToyState, unknown>;
    expect(session.issue({ k: 'explode', n: 1 })).not.toBeNull();
    expect(session.issue({ k: 'add', n: 4 })).not.toBeNull();
    expect(session.issue(undefined)).toBeNull();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(session.issue(cyclic)).toBeNull();
    expect(c.runToTurn(12, undefined, false)).toBe(true);
    for (const p of c.peers) expect((p.session.state as ToyState).commands).toEqual({ '1': 1 });
    expect(compareHistories(c.peers, 0, 12).mismatches).toEqual([]);
  });
});

// -------------------------------------------------------- (d) Abweichung und Reparatur

describe('Lockstep: Abweichungen', () => {
  it('erkennt eine eingeschleuste Abweichung, nennt den Zug und repariert per Snapshot', () => {
    const c = createCluster({ hub: { latencyMs: 25, jitterMs: 20 } });
    expect(c.runToTurn(40)).toBe(true);
    const victim = c.peers[2];
    const brokenAt = victim.session.turn;
    (victim.session.state as ToyState).acc += 1;
    const oldState = victim.session.state;

    expect(c.run(() => eventsOf(victim, 'resync').length > 0, 20000)).toBe(true);
    const local = eventsOf(victim, 'desync');
    expect(local.length).toBe(1);
    expect(local[0]).toMatchObject({ player: 2, local: true, turn: brokenAt, lastGoodTurn: brokenAt - 1 });
    const resync = eventsOf(victim, 'resync')[0];
    expect(resync.reason).toBe('desync');
    expect(victim.session.state).not.toBe(oldState);

    // Der Host und die Unbeteiligten erfahren, wer abgewichen ist.
    for (const p of c.peers.filter((x) => x.id !== 2)) {
      const notices = eventsOf(p, 'desync');
      expect(notices.length).toBe(1);
      expect(notices[0]).toMatchObject({ player: 2, local: false, turn: brokenAt });
      expect(eventsOf(p, 'resync')).toEqual([]);
    }

    const after = Math.max(...c.peers.map((p) => p.session.turn)) + 2;
    expect(c.runToTurn(after + 100)).toBe(true);
    expect(compareHistories(c.peers, after, after + 100)).toEqual({ compared: 100, mismatches: [] });
    // Nach der Reparatur stimmen auch die Züge ab dem Snapshot überein.
    expect(compareHistories(c.peers, resync.turn, after).mismatches).toEqual([]);
    for (const p of c.peers) {
      expect(eventsOf(p, 'desync').length).toBe(1);
      expect(eventsOf(p, 'error')).toEqual([]);
    }
    expect(victim.session.stats().resyncs).toBe(1);
  });

  it('überträgt große Zustände in Stücken', () => {
    const c = createCluster({ players: 3, blobSize: LIMITS.snapshotChunkChars * 5 + 123, hub: { latencyMs: 20 } });
    expect(c.runToTurn(20)).toBe(true);
    const victim = c.peers[1];
    (victim.session.state as ToyState).days += 3;
    expect(c.run(() => eventsOf(victim, 'resync').length > 0, 20000)).toBe(true);
    expect((victim.session.state as ToyState).blob.length).toBe(LIMITS.snapshotChunkChars * 5 + 123);
    const after = Math.max(...c.peers.map((p) => p.session.turn)) + 2;
    expect(c.runToTurn(after + 50)).toBe(true);
    expect(compareHistories(c.peers, after, after + 50)).toEqual({ compared: 50, mismatches: [] });
    expect(eventsOf(victim, 'error')).toEqual([]);
  });

  it('repariert auch bei seltenerem Hashvergleich und grenzt den Zug ein', () => {
    const c = createCluster({ players: 3, hub: { latencyMs: 20, jitterMs: 10 }, session: { hashInterval: 8 } });
    expect(c.runToTurn(41)).toBe(true);
    const victim = c.peers[1];
    const brokenAt = victim.session.turn;
    (victim.session.state as ToyState).acc ^= 0x55;
    expect(c.run(() => eventsOf(victim, 'resync').length > 0, 20000)).toBe(true);
    const report = eventsOf(victim, 'desync')[0];
    // Gemeldet wird der erste geprüfte Zug mit Abweichung; die Ursache liegt im Fenster davor.
    expect(report.turn).toBeGreaterThanOrEqual(brokenAt);
    expect(report.turn - report.lastGoodTurn).toBe(8);
    expect(report.lastGoodTurn).toBeLessThan(brokenAt);
    const after = Math.max(...c.peers.map((p) => p.session.turn)) + 2;
    expect(c.runToTurn(after + 40)).toBe(true);
    expect(compareHistories(c.peers, after, after + 40).mismatches).toEqual([]);
  });

  it('holt eine Sitzung nach, die die ersten Siegel verpasst hat', () => {
    const c = createCluster({ players: 3, hub: { latencyMs: 15 } });
    // Spieler 2 "lädt noch": seine Sitzung wird verworfen und verspätet neu angelegt.
    c.peers[2].session.dispose();
    c.run(() => false, 400);
    const late = c.addPeer(2, createToy(7), c.peers[2].transport);
    late.session.start();
    expect(c.run(() => eventsOf(late, 'resync').length > 0, 20000)).toBe(true);
    expect(eventsOf(late, 'resync')[0].reason).toBe('gap');
    const after = Math.max(...c.peers.map((p) => p.session.turn)) + 2;
    expect(c.runToTurn(after + 40)).toBe(true);
    expect(compareHistories(c.peers, after, after + 40)).toEqual({ compared: 40, mismatches: [] });
  });
});

// ------------------------------------------------- (e) Trennung, Austragen, Rückkehr

describe('Lockstep: Verbindungsabbrüche', () => {
  it('trägt einen getrennten Spieler nach der Frist aus; die anderen bleiben gleich; Rückkehr per Snapshot', async () => {
    const c = createCluster({ hub: { latencyMs: 25, jitterMs: 15 } });
    expect(c.runToTurn(30)).toBe(true);
    const gone = c.peers[3];
    const rest = c.peers.filter((p) => p.id !== 3);

    c.hub.disconnect(3);
    expect(gone.session.status).toBe('offline');
    // Zunächst warten die anderen auf ihn.
    c.run(() => false, 1000);
    for (const p of rest) expect(p.session.waitingFor).toEqual([3]);
    expect(rest.every((p) => eventsOf(p, 'dropped').length === 0)).toBe(true);

    expect(c.run(() => rest.every((p) => eventsOf(p, 'dropped').length > 0), 10000)).toBe(true);
    const dropTurns = rest.map((p) => eventsOf(p, 'dropped')[0]);
    expect(new Set(dropTurns.map((e) => e.turn)).size).toBe(1);
    expect(dropTurns.every((e) => e.player === 3)).toBe(true);
    const dropTurn = dropTurns[0].turn;

    expect(c.run(() => rest.every((p) => p.session.turn >= dropTurn + 100), 60000)).toBe(true);
    expect(compareHistories(rest, 0, dropTurn + 100)).toEqual({ compared: dropTurn + 100, mismatches: [] });
    for (const p of rest) {
      expect((p.session.state as ToyState).ai).toEqual([3]);
      expect(p.session.activePlayers).toEqual([0, 1, 2]);
      expect(p.session.isConnected(3)).toBe(false);
    }

    // Rückkehr: gleiche Sitzung, neue Verbindung.
    await gone.transport.connect();
    expect(c.run(() => c.peers.every((p) => eventsOf(p, 'rejoined').length > 0), 20000)).toBe(true);
    const joins = c.peers.map((p) => eventsOf(p, 'rejoined')[0]);
    expect(new Set(joins.map((e) => e.turn)).size).toBe(1);
    expect(eventsOf(gone, 'resync')[0].reason).toBe('reconnect');
    const joinTurn = joins[0].turn;
    expect(c.runToTurn(joinTurn + 100)).toBe(true);
    expect(compareHistories(c.peers, joinTurn, joinTurn + 100)).toEqual({ compared: 100, mismatches: [] });
    for (const p of c.peers) {
      expect((p.session.state as ToyState).ai).toEqual([]);
      expect(p.session.activePlayers).toEqual([0, 1, 2, 3]);
      expect(eventsOf(p, 'desync')).toEqual([]);
      expect(eventsOf(p, 'error')).toEqual([]);
    }
    // Der Zurückgekehrte kann wieder handeln.
    c.run(() => false, 1000, false);
    const before = (c.peers[0].session.state as ToyState).commands['3'] ?? 0;
    expect(gone.session.issue({ k: 'add', n: 2 })).not.toBeNull();
    c.run(() => false, 1000, false);
    expect((c.peers[0].session.state as ToyState).commands['3']).toBe(before + 1);
  });

  it('setzt nach kurzer Unterbrechung ohne Austragen fort', async () => {
    const c = createCluster({ hub: { latencyMs: 20, jitterMs: 10 }, session: { dropTimeoutMs: 5000 } });
    expect(c.runToTurn(25)).toBe(true);
    const flaky = c.peers[1];
    flaky.session.issue({ k: 'add', n: 3 });
    c.hub.disconnect(1);
    c.run(() => false, 800);
    await flaky.transport.connect();
    expect(c.run(() => eventsOf(flaky, 'resync').length > 0, 20000)).toBe(true);
    const from = Math.max(...c.peers.map((p) => p.session.turn)) + 2;
    expect(c.runToTurn(from + 80)).toBe(true);
    expect(compareHistories(c.peers, from, from + 80)).toEqual({ compared: 80, mismatches: [] });
    for (const p of c.peers) {
      expect(eventsOf(p, 'dropped')).toEqual([]);
      expect(eventsOf(p, 'rejoined')).toEqual([]);
      expect(eventsOf(p, 'desync')).toEqual([]);
      expect((p.session.state as ToyState).ai).toEqual([]);
    }
  });

  it('trägt sofort aus, wenn ein Spieler die Partie verlässt', () => {
    const c = createCluster({ hub: { latencyMs: 20 } });
    expect(c.runToTurn(20)).toBe(true);
    c.peers[1].session.leave();
    const rest = c.peers.filter((p) => p.id !== 1);
    expect(c.run(() => rest.every((p) => eventsOf(p, 'dropped').length > 0), 1500)).toBe(true);
    const turn = eventsOf(rest[0], 'dropped')[0].turn;
    expect(c.run(() => rest.every((p) => p.session.turn >= turn + 50), 60000)).toBe(true);
    expect(compareHistories(rest, 0, turn + 50).mismatches).toEqual([]);
    expect(c.peers[1].session.status).toBe('ended');
  });

  it('lässt einen Neustart ohne Zustand per Snapshot wieder einsteigen', async () => {
    const c = createCluster({ players: 3, hub: { latencyMs: 20 } });
    expect(c.runToTurn(20)).toBe(true);
    const old = c.peers[2];
    c.hub.disconnect(2);
    old.session.dispose();
    const rest = c.peers.filter((p) => p.id !== 2);
    expect(c.run(() => rest.every((p) => eventsOf(p, 'dropped').length > 0), 10000)).toBe(true);
    c.run(() => false, 2000);
    // "Programm neu gestartet": neue Sitzung ohne Zustand am selben Platz.
    await old.transport.connect();
    const fresh = c.addPeer(2, null, old.transport);
    fresh.session.start();
    expect(fresh.session.state).toBeNull();
    expect(c.run(() => c.peers.every((p) => eventsOf(p, 'rejoined').length > 0), 20000)).toBe(true);
    const joinTurn = eventsOf(fresh, 'rejoined')[0].turn;
    expect(c.runToTurn(joinTurn + 60)).toBe(true);
    expect(compareHistories(c.peers, joinTurn, joinTurn + 60)).toEqual({ compared: 60, mismatches: [] });
    expect((fresh.session.state as ToyState).ai).toEqual([]);
  });

  it('verteilt einen vorhandenen Zustand des Hosts an Gäste ohne Zustand (geladener Spielstand)', () => {
    // Der Host hat einen "geladenen" Zustand, die Gäste haben keinen.
    const scheduler = new VirtualScheduler();
    const hub = new LoopbackHub({ scheduler, latencyMs: 20, hostId: 0 });
    const loaded = createToy(99);
    loaded.acc = 123456;
    loaded.days = 77;
    const histories: Map<number, string>[] = [new Map(), new Map(), new Map()];
    const sessions = [0, 1, 2].map((id) => {
      const transport = hub.createTransport(id);
      void transport.connect();
      return new LockstepSession<ToyState, ToyCmd>({
        transport, localId: id, players: [0, 1, 2], hostId: 0, state: id === 0 ? loaded : null, scheduler, turnMs: 100,
        callbacks: {
          applyTurn(s, turn, list, info) {
            for (const entry of list) for (const cmd of entry.commands) applyToyCommand(s, entry.playerId, cmd);
            if (info.tick) tickToy(s);
            histories[id].set(turn, hashState(s));
          },
          hash: (s) => hashState(s),
          serialize: (s) => JSON.stringify(s),
          deserialize: (text) => JSON.parse(text) as ToyState,
          parseCommand: (raw) => parseToyCommand(raw),
        },
      });
    });
    for (const s of sessions) s.start();
    sessions[1].issue({ k: 'add', n: 5 });
    expect(scheduler.runUntil(() => sessions.every((s) => s.turn >= 30), 60000)).toBe(true);
    for (let t = 0; t < 30; t++) expect(new Set(histories.map((h) => h.get(t))).size, `Zug ${t}`).toBe(1);
    expect(sessions[2].state?.days).toBe(77 + sessions[2].turn);
    expect(sessions[0].state?.commands).toEqual({ '1': 1 });
  });

  it('übergibt die Hostrolle, wenn der Host ausfällt', () => {
    const c = createCluster({ hub: { latencyMs: 20, jitterMs: 10 } });
    expect(c.runToTurn(30)).toBe(true);
    c.hub.disconnect(0);
    const rest = c.peers.filter((p) => p.id !== 0);
    expect(c.run(() => rest.every((p) => eventsOf(p, 'dropped').length > 0), 10000)).toBe(true);
    const newHost = c.hub.hostId;
    expect(newHost).not.toBe(0);
    for (const p of rest) {
      expect(p.session.hostId).toBe(newHost);
      expect(eventsOf(p, 'host').at(-1)).toMatchObject({ hostId: newHost, local: p.id === newHost });
    }
    const turn = eventsOf(rest[0], 'dropped')[0].turn;
    expect(rest.every((p) => eventsOf(p, 'dropped')[0].turn === turn)).toBe(true);
    expect(c.run(() => rest.every((p) => p.session.turn >= turn + 60), 60000)).toBe(true);
    expect(compareHistories(rest, 0, turn + 60).mismatches).toEqual([]);

    // Der neue Host kann pausieren und Abweichungen reparieren.
    rest[2].session.requestPause(true);
    expect(c.run(() => rest.every((p) => p.session.paused), 5000)).toBe(true);
    const victim = rest.find((p) => p.id !== newHost) as (typeof rest)[number];
    (victim.session.state as ToyState).acc += 9;
    expect(c.run(() => eventsOf(victim, 'resync').length > 0, 20000)).toBe(true);
    const from = Math.max(...rest.map((p) => p.session.turn)) + 2;
    expect(c.run(() => rest.every((p) => p.session.turn >= from + 30), 60000)).toBe(true);
    expect(compareHistories(rest, from, from + 30).mismatches).toEqual([]);
  });
});

// ---------------------------------------------------------------- (f) Pause und Tempo

describe('Lockstep: Pause und Tempo', () => {
  it('wechseln auf allen Teilnehmern im selben Zug', () => {
    const c = createCluster({ hub: { latencyMs: 10, jitterMs: 10 }, session: { pausedTurnMs: 50 } });
    expect(c.runToTurn(20)).toBe(true);

    // Ein Nicht-Host bittet um Pause.
    c.peers[2].session.requestPause(true);
    expect(c.run(() => c.peers.every((p) => p.session.paused), 5000)).toBe(true);
    const pauses = c.peers.map((p) => eventsOf(p, 'control')[0]);
    expect(new Set(pauses.map((e) => e.turn)).size).toBe(1);
    expect(pauses.every((e) => e.paused && e.by === 2)).toBe(true);
    const pauseTurn = pauses[0].turn;

    // In der Pause laufen Züge weiter (Kommandos wirken), die Simulation steht.
    const daysAtPause = c.peers.map((p) => (p.session.state as ToyState).days);
    const commandsBefore = { ...(c.peers[0].session.state as ToyState).commands };
    expect(c.runToTurn(pauseTurn + 40)).toBe(true);
    c.run(() => false, 500, false);
    const settled = c.minTurn();
    for (const p of c.peers) {
      for (let t = pauseTurn; t < settled; t++) expect(p.infos.get(t)).toMatchObject({ paused: true, tick: false });
      expect(p.infos.get(pauseTurn - 1)).toMatchObject({ paused: false, tick: true });
    }
    expect(new Set(daysAtPause).size).toBeLessThanOrEqual(2);
    expect(new Set(c.peers.map((p) => p.history.get(settled - 1))).size).toBe(1);
    const daysNow = (c.peers[0].session.state as ToyState).days;
    expect(daysNow).toBe(pauseTurn);
    const commandsNow = (c.peers[0].session.state as ToyState).commands;
    expect(Object.values(commandsNow).reduce((a, b) => a + b, 0)).toBeGreaterThan(Object.values(commandsBefore).reduce((a, b) => a + b, 0));

    // Fortsetzen durch den Host, dann Tempo 4 durch einen anderen.
    c.peers[0].session.requestPause(false);
    expect(c.run(() => c.peers.every((p) => !p.session.paused), 5000)).toBe(true);
    c.peers[3].session.requestSpeed(4);
    expect(c.run(() => c.peers.every((p) => p.session.speed === 4), 5000)).toBe(true);
    const controls = c.peers.map((p) => eventsOf(p, 'control'));
    for (const list of controls) expect(list.length).toBe(3);
    for (let i = 0; i < 3; i++) expect(new Set(controls.map((list) => list[i].turn)).size).toBe(1);
    expect(controls[1][2]).toMatchObject({ speed: 4, paused: false, by: 3 });

    // Bei Tempo 4 vergehen die Züge schneller.
    const t0 = c.scheduler.now();
    const start = c.minTurn();
    expect(c.runToTurn(start + 100)).toBe(true);
    const perTurn = (c.scheduler.now() - t0) / 100;
    expect(perTurn).toBeLessThan(80);
    const end = c.minTurn();
    expect(compareHistories(c.peers, 0, end)).toEqual({ compared: end, mismatches: [] });
    for (const p of c.peers) expect(eventsOf(p, 'desync')).toEqual([]);
  });

  it('lässt den Host Anfragen ablehnen und zählt Simulationsschritte nur alle n Züge', () => {
    const c = createCluster({
      players: 2,
      hub: { latencyMs: 10 },
      session: { turnsPerTick: 4, turnMs: 25 },
    });
    expect(c.runToTurn(40)).toBe(true);
    const days = (c.peers[0].session.state as ToyState).days;
    expect(days).toBe(Math.floor(c.peers[0].session.turn / 4));
    expect(compareHistories(c.peers, 0, 40).mismatches).toEqual([]);

    const strict = createCluster({
      players: 2,
      hub: { latencyMs: 10 },
      session: {
        callbacks: {
          applyTurn: () => undefined,
          hash: () => '00000000',
          serialize: () => '{}',
          deserialize: () => createToy(1),
          approveControl: (ctl, playerId) => playerId === 0 && ctl.k === 'pause',
        },
      },
    });
    expect(strict.runToTurn(5)).toBe(true);
    strict.peers[1].session.requestPause(true);
    strict.peers[0].session.requestSpeed(2);
    strict.run(() => false, 1500);
    expect(strict.peers.every((p) => !p.session.paused && p.session.speed === 1)).toBe(true);
    strict.peers[0].session.requestPause(true);
    expect(strict.run(() => strict.peers.every((p) => p.session.paused), 3000)).toBe(true);
  });

  it('ignoriert Steuerbefehle, die nicht vom Host stammen', () => {
    const c = createCluster({ players: 3, hub: { latencyMs: 10 } });
    expect(c.runToTurn(10)).toBe(true);
    // Ein manipulierter Client hängt seinem Zug einen Steuerbefehl an: Der Hub (wie das
    // Relay) entfernt ihn, und selbst wenn nicht, zählt beim Empfänger nur der Host.
    const turn = c.peers[1].session.turn + 50;
    c.peers[1].transport.send({ t: 'turn', turn, cmds: [], ctl: [{ k: 'pause', on: true }] });
    c.peers[2].session.receive({ t: 'turn', from: 1, turn: turn + 1, cmds: [], ctl: [{ k: 'speed', value: 8 }] });
    c.peers[2].session.receive({ t: 'roster', from: 1, op: 'drop', player: 0, turn: turn + 1, seq: 99 });
    c.run(() => false, 1000);
    expect(c.peers.every((p) => !p.session.paused && p.session.speed === 1)).toBe(true);
    expect(c.peers[2].session.activePlayers).toEqual([0, 1, 2]);
  });
});

// -------------------------------------------------------- Durcheinander als Regression

describe('Lockstep: Durcheinander', () => {
  /** Trennungen, Hänger, Abweichungen, Pause/Tempo und Hostausfälle in zufälliger Folge. */
  function chaos(seed: number, hostLoss: boolean): string | null {
    const c = createCluster({
      seed,
      hub: { latencyMs: 5 + (seed % 5) * 15, jitterMs: (seed % 4) * 20 },
      session: { inputDelay: 1 + (seed % 3), dropTimeoutMs: 1500, stallResyncMs: 4000 },
    });
    const r = c.random;
    const offline = new Map<number, number>();
    const held = new Map<number, number>();
    for (let step = 0; step < 250; step++) {
      c.run(() => false, 150 + Math.floor(r() * 200));
      const now = c.scheduler.now();
      for (const [id, until] of [...offline]) {
        if (now < until) continue;
        offline.delete(id);
        void c.peers[id].transport.connect();
      }
      for (const [id, until] of [...held]) {
        if (now < until) continue;
        held.delete(id);
        c.hub.hold(id, false);
      }
      const roll = r();
      const id = Math.floor(r() * 4);
      const session = c.peers[id].session;
      if (roll < 0.06 && offline.size < 2 && !offline.has(id) && (hostLoss || id !== c.hub.hostId)) {
        c.hub.disconnect(id);
        held.delete(id);
        offline.set(id, now + 200 + Math.floor(r() * 6000));
      } else if (roll < 0.12 && !held.has(id) && !offline.has(id)) {
        c.hub.hold(id, true);
        held.set(id, now + 100 + Math.floor(r() * 2500));
      } else if (roll < 0.17) {
        if (session.status === 'running' && session.state && !session.isHost) session.state.acc += 1;
      } else if (roll < 0.22) {
        session.requestPause(r() < 0.5);
      } else if (roll < 0.27) {
        session.requestSpeed([0.5, 1, 2, 4][Math.floor(r() * 4)]);
      }
    }
    // Ruhe einkehren lassen: alle zurück, nichts mehr gehalten, Pause aus.
    for (const id of offline.keys()) void c.peers[id].transport.connect();
    for (const id of held.keys()) c.hub.hold(id, false);
    c.peers[c.hub.hostId].session.requestPause(false);
    c.run(() => false, 12000);
    const statuses = c.peers.map((p) => p.session.status).join(',');
    if (statuses !== 'running,running,running,running') return `seed ${seed}: Status ${statuses}`;
    const from = Math.max(...c.peers.map((p) => p.session.turn)) + 2;
    if (!c.runToTurn(from + 60, 120000)) return `seed ${seed}: hängt bei ${c.peers.map((p) => p.session.turn).join('/')}`;
    const result = compareHistories(c.peers, from, from + 60);
    if (result.compared !== 60 || result.mismatches.length > 0) return `seed ${seed}: ${JSON.stringify(result)}`;
    if (c.peers.some((p) => p.session.activePlayers.join('') !== '0123')) return `seed ${seed}: nicht alle wieder eingetragen`;
    const errors = c.peers.flatMap((p) => eventsOf(p, 'error').map((e) => `${p.id}:${e.code}`));
    if (errors.length > 0) return `seed ${seed}: ${errors.slice(0, 5).join(' ')}`;
    return null;
  }

  it('bleibt bei beliebigen Störungen ohne Hostausfall gleich', () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= 16; seed++) {
      const failure = chaos(seed, false);
      if (failure) failures.push(failure);
    }
    expect(failures).toEqual([]);
  });

  it('bleibt auch gleich, wenn zwischendurch der Host ausfällt', () => {
    const failures: string[] = [];
    for (let seed = 101; seed <= 116; seed++) {
      const failure = chaos(seed, true);
      if (failure) failures.push(failure);
    }
    expect(failures).toEqual([]);
  });
});

// ------------------------------------------------------------ (g) Echtes Relay

const BUILD = 'test-1.0';

function waitFor(condition: () => boolean, what: string, timeoutMs: number = 8000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const check = (): void => {
      if (condition()) resolve();
      else if (Date.now() - started > timeoutMs) reject(new Error(`Zeitüberschreitung: ${what}`));
      else setTimeout(check, 5);
    };
    check();
  });
}

interface Client {
  lobby: Lobby;
  events: LobbyEvent[];
}

function makeClient(url: string, name: string, extra: Partial<LobbyOptions> = {}): Client {
  const lobby = new Lobby({ transport: new WebSocketTransport(url, { pingIntervalMs: 150 }), name, build: BUILD, ...extra });
  const events: LobbyEvent[] = [];
  lobby.on((e) => events.push(e));
  return { lobby, events };
}

async function joinClient(url: string, name: string, extra: Partial<LobbyOptions> = {}): Promise<Client> {
  const client = makeClient(url, name, extra);
  await client.lobby.join();
  return client;
}

async function joinFailure(url: string, name: string, extra: Partial<LobbyOptions> = {}): Promise<string> {
  try {
    await joinClient(url, name, extra);
  } catch (err) {
    return err instanceof LobbyError ? err.reason : `unexpected: ${String(err)}`;
  }
  return 'joined';
}

interface RawSocket {
  ws: WebSocket;
  messages: Record<string, unknown>[];
  closed: Promise<number>;
  send(value: unknown): void;
}

/** Nackter WebSocket ohne Protokollschicht, um dem Relay Unsinn zu schicken. */
function rawSocket(url: string, headers?: Record<string, string>): Promise<RawSocket> {
  return new Promise((resolve, reject) => {
    const Ctor = WebSocket as unknown as new (url: string, options?: unknown) => WebSocket;
    const ws = headers ? new Ctor(url, { headers }) : new Ctor(url);
    const messages: Record<string, unknown>[] = [];
    const closed = new Promise<number>((done) => ws.addEventListener('close', (e) => done(e.code)));
    ws.addEventListener('message', (e) => {
      if (typeof e.data === 'string') messages.push(JSON.parse(e.data) as Record<string, unknown>);
    });
    ws.addEventListener('open', () => resolve({ ws, messages, closed, send: (value) => ws.send(typeof value === 'string' ? value : JSON.stringify(value)) }));
    ws.addEventListener('error', () => reject(new Error('raw socket failed')));
  });
}

const hello = (name: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ t: 'hello', protocol: PROTOCOL_VERSION, build: BUILD, name, ...extra });

describe('Echtes Relay (desktop/relay.cjs)', () => {
  it('spiegelt die Konstanten des Protokolls', () => {
    expect(relayConstants.PROTOCOL_VERSION).toBe(PROTOCOL_VERSION);
    expect(relayConstants.DEFAULT_PORT).toBe(DEFAULT_PORT);
    expect(relayConstants.MAX_PLAYERS).toBe(MAX_PLAYERS);
    expect(relayConstants.SPEED_MIN).toBe(SPEED_MIN);
    expect(relayConstants.SPEED_MAX).toBe(SPEED_MAX);
    const mine = LIMITS as Record<string, number>;
    for (const [key, value] of Object.entries(relayConstants.LIMITS)) expect(mine[key], key).toBe(value);
    for (const a of lanAddresses()) expect(a.address).toMatch(/^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/);
  });

  it('wehrt Unsinn, Überlast und Stille ab', async () => {
    const relay = await startRelay({ helloTimeoutMs: 200, idleTimeoutMs: 400, messagesPerSecond: 50, messageBurst: 100 });
    try {
      // Kein hello: Verbindung wird geschlossen.
      const mute = await rawSocket(relay.url);
      expect(await mute.closed).toBe(4000);

      // Erste Nachricht ist kein hello.
      const rude = await rawSocket(relay.url);
      rude.send({ t: 'turn', turn: 0, cmds: [] });
      await rude.closed;
      expect(rude.messages[0]).toMatchObject({ t: 'reject', reason: 'bad-hello' });

      // Kaputtes JSON nach dem Beitritt.
      const a = await rawSocket(relay.url);
      a.send(hello('A'));
      await waitFor(() => a.messages.some((m) => m.t === 'welcome'), 'welcome');
      const welcome = a.messages.find((m) => m.t === 'welcome') as Record<string, unknown>;
      expect(welcome).toMatchObject({ playerId: 0, hostId: 0, phase: 'lobby', turn: -1 });
      expect(String(welcome.token).length).toBeGreaterThanOrEqual(16);
      a.send('{"t":"chat","text":');
      await a.closed;
      expect(a.messages.at(-1)).toMatchObject({ t: 'bye', reason: 'protocol' });

      // Binärdaten.
      const b = await rawSocket(relay.url);
      b.send(hello('B'));
      await waitFor(() => b.messages.some((m) => m.t === 'welcome'), 'welcome');
      b.ws.send(new Uint8Array([1, 2, 3]));
      await b.closed;
      expect(b.messages.at(-1)).toMatchObject({ t: 'bye', reason: 'protocol' });

      // Zu großer Rahmen.
      const c = await rawSocket(relay.url);
      c.send(hello('C'));
      await waitFor(() => c.messages.some((m) => m.t === 'welcome'), 'welcome');
      c.send({ t: 'chat', text: 'x'.repeat(LIMITS.smallFrameChars + 10) });
      await c.closed;
      expect(c.messages.at(-1)).toMatchObject({ t: 'bye', reason: 'protocol' });

      // Nachrichtenflut.
      const d = await rawSocket(relay.url);
      d.send(hello('D'));
      await waitFor(() => d.messages.some((m) => m.t === 'welcome'), 'welcome');
      for (let i = 0; i < 400; i++) d.send({ t: 'ping', n: i });
      await d.closed;
      expect(d.messages.at(-1)).toMatchObject({ t: 'bye', reason: 'rate' });
      expect(d.messages.filter((m) => m.t === 'pong').length).toBeLessThanOrEqual(110);

      // Stille nach dem Beitritt: Zeitüberschreitung.
      const e = await rawSocket(relay.url);
      e.send(hello('E'));
      await waitFor(() => e.messages.some((m) => m.t === 'welcome'), 'welcome');
      await e.closed;
      expect(e.messages.at(-1)).toMatchObject({ t: 'bye', reason: 'timeout' });

      // Spielnachrichten in der Lobby und Host-Befehle von Nicht-Hosts werden abgelehnt,
      // ohne dass die Verbindung leidet; Namen werden bereinigt.
      const h = await joinClient(relay.url, 'Host');
      const g = await rawSocket(relay.url);
      g.send(hello('<i>Gast</i> "1"'));
      await waitFor(() => g.messages.some((m) => m.t === 'welcome'), 'welcome');
      await waitFor(() => h.lobby.view.slots[1] !== null, 'Gast in der Lobby');
      expect(h.lobby.view.slots[1]?.name).toBe('iGast/i 1');
      g.send({ t: 'turn', turn: 0, cmds: [] });
      g.send({ t: 'kick', player: 0 });
      g.send({ t: 'lobbySetup', setup: { evil: true } });
      g.send({ t: 'lobbyPlayer', setup: { blob: 'x'.repeat(LIMITS.setupChars) } });
      g.send({ t: 'ping', n: 1 });
      await waitFor(() => g.messages.some((m) => m.t === 'pong'), 'pong');
      const codes = g.messages.filter((m) => m.t === 'error').map((m) => m.code);
      expect(codes).toEqual(['not-in-game', 'not-host', 'not-host', 'bad-message']);
      expect(h.lobby.view.setup).toEqual({});
      expect(h.lobby.view.status).toBe('lobby');

      // Der Host wirft den Gast hinaus.
      expect(h.lobby.kick(1)).toBe(true);
      await g.closed;
      expect(g.messages.at(-1)).toMatchObject({ t: 'bye', reason: 'kicked' });
      await waitFor(() => h.lobby.view.slots[1] === null, 'Platz wieder frei');
      h.lobby.leave();
      await waitFor(() => relay.status().players === 0, 'Lobby leer');
    } finally {
      await relay.stop();
    }
  }, 30000);

  it('vergibt die Hostrolle nur an den Besitzer des Schlüssels', async () => {
    const key = 'host-key-0123456789';
    const relay = await startRelay({ hostKey: key });
    try {
      expect(await joinFailure(relay.url, 'Zu früh')).toBe('no-host');
      expect(await joinFailure(relay.url, 'Falscher Schlüssel', { hostKey: 'wrong-key-000000' })).toBe('no-host');
      const host = await joinClient(relay.url, 'Wirt', { hostKey: key });
      const guest = await joinClient(relay.url, 'Gast');
      expect(host.lobby.view.isHost).toBe(true);
      await waitFor(() => guest.lobby.view.hostId === 0 && guest.lobby.view.slots[1] !== null, 'Gast sieht den Host');
      expect(guest.lobby.view.isHost).toBe(false);
      // Verlässt der Host die Lobby, erbt der Gast die Rolle nicht.
      host.lobby.leave();
      await waitFor(() => guest.lobby.view.hostId === -1, 'kein Host mehr');
      expect(guest.lobby.view.canStart).toBe(false);
      const again = await joinClient(relay.url, 'Wirt', { hostKey: key });
      await waitFor(() => guest.lobby.view.hostId === again.lobby.view.localId, 'Host wieder da');
      guest.lobby.leave();
      again.lobby.leave();
    } finally {
      await relay.stop();
    }
  }, 20000);

  it('meldet einen belegten Port verständlich (eigenständiger Start)', async () => {
    const relay = await startRelay();
    try {
      const clash = await runRelayCli(['--port', String(relay.port), '--host', '127.0.0.1']);
      expect(clash.code).toBe(1);
      expect(clash.output).toContain(`Port ${relay.port} is already in use`);
      const usage = await runRelayCli(['--help']);
      expect(usage.code).toBe(0);
      expect(usage.output).toContain('--port');
      const bad = await runRelayCli(['--port', 'abc']);
      expect(bad.code).toBe(2);
    } finally {
      await relay.stop();
    }
  }, 30000);

  it('Lobby, Ablehnungen, Start, 100 Züge im Gleichlauf, Abbruch und Rückkehr, Ende', async () => {
    const relay = await startRelay({ rejoinGraceMs: 60000 });
    const sessions: LockstepSession<ToyState, ToyCmd>[] = [];
    const clients: Client[] = [];
    try {
      // --- Beitritt und Ablehnungen
      const host = await joinClient(relay.url, 'Ada');
      clients.push(host);
      expect(host.lobby.view).toMatchObject({ status: 'lobby', localId: 0, hostId: 0, isHost: true, maxPlayers: 4 });
      expect(await joinFailure(relay.url, 'Falsch', { build: 'other-build' })).toBe('build');

      const stranger = await rawSocket(relay.url);
      stranger.send({ ...hello('Alt'), protocol: PROTOCOL_VERSION + 1 });
      await stranger.closed;
      expect(stranger.messages[0]).toMatchObject({ t: 'reject', reason: 'protocol' });

      const web = await rawSocket(relay.url, { Origin: 'https://evil.example' });
      await web.closed;
      expect(web.messages[0]).toMatchObject({ t: 'reject', reason: 'origin' });

      for (const name of ['Ben', 'Cleo', 'Dan']) clients.push(await joinClient(relay.url, name));
      const [, ben, cleo, dan] = clients;
      expect(clients.map((c) => c.lobby.view.localId)).toEqual([0, 1, 2, 3]);
      expect(await joinFailure(relay.url, 'Eve')).toBe('full');
      await waitFor(() => host.lobby.view.slots.filter((s) => s !== null).length === 4, 'vier Plätze');
      expect(relay.status()).toMatchObject({ running: true, phase: 'lobby', players: 4, connected: 4, build: BUILD });

      // --- Einstellungen: Fraktionen, Setup, Bereitschaft, Chat
      host.lobby.setFaction('dyna');
      await waitFor(() => ben.lobby.view.slots[0]?.faction === 'dyna', 'Fraktion des Hosts');
      ben.lobby.setFaction('dyna');
      await waitFor(() => ben.events.some((e) => e.type === 'error' && e.code === 'faction-taken'), 'Fraktion vergeben');
      ben.lobby.setFaction('helix');
      ben.lobby.setPlayerSetup({ doctrine: 'ghosts' });
      for (const c of [ben, cleo, dan]) c.lobby.setReady(true);
      await waitFor(() => host.lobby.view.canStart, 'alle bereit');
      // Ohne Konzern kein Start: Das Relay prüft es selbst, was immer die Oberfläche zulässt.
      host.lobby.start(1);
      await waitFor(() => host.events.some((e) => e.type === 'error' && e.code === 'no-faction'), 'Start ohne Konzern abgelehnt');
      expect(relay.status().phase).toBe('lobby');
      cleo.lobby.setFaction('ostrava');
      dan.lobby.setFaction('meridian');
      await waitFor(() => host.lobby.view.slots.every((s) => s !== null && s.faction !== null), 'alle mit Konzern');
      // Neue Einstellungen des Hosts: alle müssen erneut bestätigen.
      expect(ben.lobby.setSetup({ difficulty: 'leicht' })).toBe(false);
      host.lobby.setSetup({ difficulty: 'schwer', mandates: ['a', 'b'] });
      await waitFor(() => dan.lobby.view.setup.difficulty === 'schwer' && !host.lobby.view.allReady, 'Setup verteilt');
      expect(host.lobby.start()).toBe(false);
      host.lobby.transport.send({ t: 'start', setup: {}, seed: 1 });
      await waitFor(() => host.events.some((e) => e.type === 'error' && e.code === 'not-ready'), 'Start abgelehnt');
      ben.lobby.transport.send({ t: 'start', setup: {}, seed: 1 });
      await waitFor(() => ben.events.some((e) => e.type === 'error' && e.code === 'not-host'), 'nur der Host startet');
      for (const c of [ben, cleo, dan]) c.lobby.setReady(true);
      await waitFor(() => host.lobby.view.canStart, 'wieder alle bereit');
      cleo.lobby.sendChat('  hallo <b>zusammen</b>  ');
      await waitFor(() => clients.every((c) => c.lobby.chat.length === 1), 'Chat');
      expect(dan.lobby.chat[0]).toMatchObject({ from: 2, name: 'Cleo', text: 'hallo <b>zusammen</b>' });

      // --- Start
      expect(host.lobby.start(4242)).toBe(true);
      await waitFor(() => clients.every((c) => c.lobby.startInfo !== null), 'Start bei allen');
      for (const c of clients) {
        expect(c.lobby.startInfo).toMatchObject({ seed: 4242, hostId: 0, resumed: false, setup: { difficulty: 'schwer', mandates: ['a', 'b'] } });
        expect(c.lobby.startInfo?.players.map((p) => p.name)).toEqual(['Ada', 'Ben', 'Cleo', 'Dan']);
        expect(c.lobby.startInfo?.players[1]).toMatchObject({ faction: 'helix', setup: { doctrine: 'ghosts' } });
      }
      expect(await joinFailure(relay.url, 'Spät')).toBe('in-progress');

      // --- 100 Züge
      const histories: Map<number, string>[] = [];
      const sessionEvents: LockstepEvent[][] = [];
      const makeSession = (c: Client, state: ToyState | null): LockstepSession<ToyState, ToyCmd> => {
        const history = new Map<number, string>();
        const events: LockstepEvent[] = [];
        const session = c.lobby.createSession<ToyState, ToyCmd>({
          state,
          turnMs: 12,
          dropTimeoutMs: 250,
          callbacks: {
            applyTurn(s, turn, list, info) {
              for (const entry of list) for (const cmd of entry.commands) applyToyCommand(s, entry.playerId, cmd);
              if (info.tick) tickToy(s);
              history.set(turn, hashState(s));
            },
            hash: (s) => hashState(s),
            serialize: (s) => JSON.stringify(s),
            deserialize: (text) => JSON.parse(text) as ToyState,
            parseCommand: (raw) => parseToyCommand(raw),
            onPlayerDropped: (s, p) => void s.ai.push(p),
            onPlayerRejoined: (s, p) => void (s.ai = s.ai.filter((x) => x !== p)),
          },
        });
        session.on((e) => events.push(e));
        const id = c.lobby.view.localId;
        histories[id] = history;
        sessionEvents[id] = events;
        sessions[id] = session;
        return session;
      };
      for (const c of clients) makeSession(c, createToy(4242)).start();
      const pump = setInterval(() => {
        sessions.forEach((s, i) => {
          if (s.status === 'running') s.issue({ k: i % 2 === 0 ? 'add' : 'mul', n: 1 + ((s.turn + i) % 7) });
        });
      }, 7);
      try {
        await waitFor(() => sessions.every((s) => s.turn >= 100), '100 Züge', 20000);
        const same = (from: number, to: number, ids: number[]): number => {
          let compared = 0;
          for (let t = from; t < to; t++) {
            const hashes = ids.map((i) => histories[i].get(t));
            if (hashes.some((h) => h === undefined)) continue;
            expect(new Set(hashes).size, `Zug ${t}`).toBe(1);
            compared++;
          }
          return compared;
        };
        expect(same(0, 100, [0, 1, 2, 3])).toBe(100);
        expect(sessions[0].state?.commands).toMatchObject({ '0': expect.any(Number), '3': expect.any(Number) });
        expect(relay.status()).toMatchObject({ phase: 'game', players: 4 });
        expect(relay.status().turn).toBeGreaterThanOrEqual(100);
        await waitFor(() => (host.lobby.transport.stats().rttMs ?? -1) >= 0, 'Laufzeitmessung');
        expect(host.lobby.transport.stats().peerRttMs.length).toBe(4);

        // --- Pause von einem Mitspieler, überall im selben Zug
        sessions[2].requestPause(true);
        await waitFor(() => sessions.every((s) => s.paused), 'Pause');
        const pauseTurns = sessionEvents.map((list) => list.find((e) => e.type === 'control')).map((e) => (e && e.type === 'control' ? e.turn : -1));
        expect(new Set(pauseTurns).size).toBe(1);
        sessions[0].requestPause(false);
        await waitFor(() => sessions.every((s) => !s.paused), 'weiter');

        // --- Abbruch: Dan verliert die Verbindung, wird ausgetragen, kehrt zurück
        dan.lobby.transport.close('test');
        await waitFor(() => [0, 1, 2].every((i) => sessionEvents[i].some((e) => e.type === 'dropped' && e.player === 3)), 'Dan ausgetragen');
        expect(sessions[3].status).toBe('offline');
        expect(dan.lobby.view.status).toBe('closed');
        const dropped = sessionEvents[0].find((e) => e.type === 'dropped');
        const dropTurn = dropped && dropped.type === 'dropped' ? dropped.turn : 0;
        await waitFor(() => [0, 1, 2].every((i) => sessions[i].turn >= dropTurn + 30), 'weiter zu dritt');
        expect(sessions[0].state?.ai).toEqual([3]);

        await dan.lobby.reconnect();
        expect(dan.lobby.view).toMatchObject({ status: 'game', localId: 3 });
        await waitFor(() => sessionEvents.every((list) => list.some((e) => e.type === 'rejoined' && e.player === 3)), 'Dan zurück');
        const joinEvent = sessionEvents[3].find((e) => e.type === 'rejoined');
        const joinTurn = joinEvent && joinEvent.type === 'rejoined' ? joinEvent.turn : 0;
        await waitFor(() => sessions.every((s) => s.turn >= joinTurn + 40), 'wieder zu viert');
        expect(same(joinTurn, joinTurn + 40, [0, 1, 2, 3])).toBe(40);
        expect(same(0, joinTurn + 40, [0, 1, 2])).toBe(joinTurn + 40);
        expect(sessions[1].state?.ai).toEqual([]);
        for (const list of sessionEvents) {
          expect(list.filter((e) => e.type === 'desync')).toEqual([]);
          expect(list.filter((e) => e.type === 'error')).toEqual([]);
        }

        // --- Neustart eines Clients: frische Lobby mit gemerktem Platz, Zustand per Snapshot
        const resume = cleo.lobby.resumeInfo;
        expect(resume).not.toBeNull();
        sessions[2].dispose();
        cleo.lobby.transport.close('restart');
        cleo.lobby.dispose();
        const cleo2 = await joinClient(relay.url, 'Cleo', { resume: resume ?? undefined });
        clients[2] = cleo2;
        await waitFor(() => cleo2.lobby.startInfo !== null, 'Startdaten beim Wiedereinstieg');
        expect(cleo2.lobby.startInfo).toMatchObject({ resumed: true, seed: 4242, localId: 2 });
        const reborn = makeSession(cleo2, null);
        reborn.start();
        await waitFor(() => sessionEvents[2].some((e) => e.type === 'resync'), 'Snapshot nach Neustart');
        const base = Math.max(...sessions.map((s) => s.turn)) + 3;
        await waitFor(() => sessions.every((s) => s.turn >= base + 30), 'weiter nach Neustart');
        expect(same(base, base + 30, [0, 1, 2, 3])).toBe(30);
      } finally {
        clearInterval(pump);
      }

      // --- Zurück in die Lobby: nur der Host, alle Verbundenen behalten ihre Plätze
      {
        const [ada, ben2, cleo3, dan2] = clients;
        ben2.lobby.transport.send({ t: 'reopen' });
        await waitFor(() => ben2.events.some((e) => e.type === 'error' && e.code === 'not-host'), 'nur der Host öffnet die Lobby wieder');
        expect(ben2.lobby.reopen()).toBe(false);
        // Dan ist gerade getrennt: Sein Platz wird frei.
        dan2.lobby.transport.close('test');
        await waitFor(() => ada.lobby.view.slots[3]?.connected === false, 'Dan getrennt');
        const tokens = [ada, ben2, cleo3].map((c) => c.lobby.resumeInfo?.token);
        expect(ada.lobby.reopen()).toBe(true);
        await waitFor(() => [ada, ben2, cleo3].every((c) => c.events.some((e) => e.type === 'reopen')), 'alle zurück in der Lobby');
        await waitFor(() => ada.lobby.view.slots[3] === null, 'Dans Platz frei');
        for (const c of [ada, ben2, cleo3]) {
          expect(c.lobby.view).toMatchObject({ status: 'lobby', hostId: 0, canStart: false });
          expect(c.lobby.startInfo).toBeNull();
          expect(c.lobby.view.slots.map((s) => (s ? `${s.name}:${String(s.faction)}:${String(s.ready)}` : null))).toEqual([
            'Ada:dyna:false', 'Ben:helix:false', 'Cleo:ostrava:false', null,
          ]);
        }
        expect([ada, ben2, cleo3].map((c) => c.lobby.resumeInfo?.token)).toEqual(tokens);
        expect(ben2.lobby.view.slots[1]?.setup).toEqual({ doctrine: 'ghosts' });
        expect([0, 1, 2].every((i) => sessions[i].status === 'ended')).toBe(true);
        expect([0, 1, 2].every((i) => sessionEvents[i].some((e) => e.type === 'ended' && e.reason === 'reopened'))).toBe(true);
        expect(relay.status()).toMatchObject({ running: true, phase: 'lobby', players: 3, connected: 3, turn: -1 });
        // In der Lobby gibt es nichts wieder zu öffnen.
        ada.lobby.transport.send({ t: 'reopen' });
        await waitFor(() => ada.events.some((e) => e.type === 'error' && e.code === 'not-in-game'), 'reopen nur während der Partie');
        // Dan kommt mit seiner alten Platzkarte: Er landet als gewöhnlicher Teilnehmer in der Lobby, seine alte Sitzung endet.
        await dan2.lobby.reconnect();
        expect(dan2.lobby.view).toMatchObject({ status: 'lobby', localId: 3 });
        expect(sessions[3].status).toBe('ended');
        // Zweite Partie mit denselben Leuten.
        dan2.lobby.setFaction('meridian');
        for (const c of [ben2, cleo3, dan2]) c.lobby.setReady(true);
        await waitFor(() => ada.lobby.view.canStart && ada.lobby.view.slots[3]?.faction === 'meridian' && ada.lobby.view.slots[3]?.ready === true, 'wieder alle bereit');
        expect(ada.lobby.start(77)).toBe(true);
        await waitFor(() => clients.every((c) => c.lobby.startInfo !== null), 'zweiter Start bei allen');
        for (const c of clients) expect(c.lobby.startInfo).toMatchObject({ seed: 77, resumed: false, hostId: 0 });
        expect(clients[0].lobby.startInfo?.players.map((p) => `${p.name}:${String(p.faction)}`)).toEqual(['Ada:dyna', 'Ben:helix', 'Cleo:ostrava', 'Dan:meridian']);
        expect(relay.status()).toMatchObject({ phase: 'game', players: 4 });
      }

      // --- Der Host beendet das Spiel
      await relay.stop();
      await waitFor(() => clients.every((c) => c.lobby.view.status === 'closed'), 'alle getrennt');
      for (const c of clients) expect(c.events.some((e) => e.type === 'closed' && e.reason === 'host-left')).toBe(true);
      expect(sessions.every((s) => s.status === 'ended')).toBe(true);
      expect(relay.status().running).toBe(false);
    } finally {
      for (const s of sessions) s?.dispose();
      for (const c of clients) c.lobby.transport.close('cleanup');
      await relay.stop();
    }
  }, 60000);
});

// ---------------------------------------------------- (h) Echte Spielsimulation

describe('Lockstep mit der echten Spielsimulation', () => {
  it('drei Teilnehmer rechnen 200 Züge mit tickDay und bleiben gleich', async () => {
    const game = await loadGameAdapter();
    const scheduler = new VirtualScheduler();
    const hub = new LoopbackHub({ scheduler, seed: 11, latencyMs: 30, jitterMs: 25, hostId: 0 });
    const ids = [0, 1, 2];
    const random = seededRandom(2024);
    const seed = 20261114;

    const peers = ids.map((id) => {
      const transport = hub.createTransport(id);
      void transport.connect();
      const history = new Map<number, string>();
      const events: LockstepEvent[] = [];
      const session = new LockstepSession<unknown, Json>({
        transport,
        localId: id,
        players: ids,
        hostId: 0,
        state: game.createState(seed, ids.length),
        scheduler,
        turnMs: 100,
        minResyncIntervalMs: 0,
        callbacks: {
          // So sieht die Einbindung im Spiel aus: erst Kommandos, dann ein Tag.
          applyTurn(state, turn, commandsByPlayer, info) {
            for (const entry of commandsByPlayer) for (const cmd of entry.commands) game.applyCommand(state, entry.playerId, cmd);
            if (info.tick) game.tick(state);
            history.set(turn, hashState(state));
          },
          hash: (state) => hashState(state),
          serialize: (state) => JSON.stringify(state),
          deserialize: (text) => JSON.parse(text) as unknown,
          // Fällt ein Spieler aus, übernimmt die KI seinen Konzern – auf allen im selben Zug.
          onPlayerDropped: (state, playerId) => game.setControl(state, playerId, 'ai'),
          onPlayerRejoined: (state, playerId) => game.setControl(state, playerId, 'human'),
        },
      });
      session.on((e) => events.push(e));
      return { id, transport, session, history, events, issuedAt: -1 };
    });
    for (const p of peers) p.session.start();

    const run = (done: () => boolean, maxMs: number): boolean => {
      const end = scheduler.now() + maxMs;
      while (!done()) {
        if (scheduler.now() >= end) return false;
        for (const p of peers) {
          // Höchstens einmal je Zug Kommandos aus der eigenen Sicht des Zustands erteilen.
          if (p.session.status !== 'running' || p.issuedAt === p.session.turn) continue;
          p.issuedAt = p.session.turn;
          for (const cmd of game.proposeCommands(p.session.state, p.id, random)) p.session.issue(cmd);
        }
        scheduler.advance(20);
      }
      return true;
    };
    const same = (from: number, to: number): number => {
      let compared = 0;
      for (let t = from; t < to; t++) {
        const hashes = peers.map((p) => p.history.get(t));
        if (hashes.some((h) => h === undefined)) continue;
        expect(new Set(hashes).size, `Zug ${t}`).toBe(1);
        compared++;
      }
      return compared;
    };

    expect(run(() => peers.every((p) => p.session.turn >= 200), 600000)).toBe(true);
    expect(same(0, 200)).toBe(200);
    for (const p of peers) {
      expect(p.events.filter((e) => e.type === 'desync')).toEqual([]);
      expect(p.events.filter((e) => e.type === 'error')).toEqual([]);
    }
    expect(game.day(peers[0].session.state)).toBeGreaterThan(0);

    // Der Spielstand übersteht einen Snapshot (JSON hin und zurück) mit gleichem Hash.
    peers[1].session.requestResync();
    expect(run(() => peers[1].events.some((e) => e.type === 'resync'), 20000)).toBe(true);
    const from = Math.max(...peers.map((p) => p.session.turn)) + 2;
    expect(run(() => peers.every((p) => p.session.turn >= from + 50), 600000)).toBe(true);
    expect(same(from, from + 50)).toBe(50);
    expect(peers[1].events.filter((e) => e.type === 'error')).toEqual([]);

    // Ein Spieler fällt aus: Die KI übernimmt, die anderen rechnen gleich weiter. Dann kehrt er zurück.
    hub.disconnect(2);
    const rest = peers.filter((p) => p.id !== 2);
    expect(run(() => rest.every((p) => p.events.some((e) => e.type === 'dropped')), 60000)).toBe(true);
    const dropEvent = rest[0].events.find((e) => e.type === 'dropped');
    const dropTurn = dropEvent && dropEvent.type === 'dropped' ? dropEvent.turn : 0;
    expect(run(() => rest.every((p) => p.session.turn >= dropTurn + 40), 600000)).toBe(true);
    for (let t = dropTurn; t < dropTurn + 40; t++) expect(rest[0].history.get(t), `Zug ${t}`).toBe(rest[1].history.get(t));
    await peers[2].transport.connect();
    expect(run(() => peers.every((p) => p.events.some((e) => e.type === 'rejoined')), 60000)).toBe(true);
    const back = Math.max(...peers.map((p) => p.session.turn)) + 2;
    expect(run(() => peers.every((p) => p.session.turn >= back + 40), 600000)).toBe(true);
    expect(same(back, back + 40)).toBe(40);
    for (const p of peers) {
      expect(p.events.filter((e) => e.type === 'desync')).toEqual([]);
      expect(p.events.filter((e) => e.type === 'error')).toEqual([]);
    }

    // Mit Kommando-Eingang der Spielschicht: Es wurden echte Kommandos gespielt, keines warf.
    if (game.hasCommandApi) {
      expect(game.thrown).toBe(0);
      expect(game.routed).toBeGreaterThan(0);
    }
  }, 120000);
});
