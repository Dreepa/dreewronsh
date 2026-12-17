/**
 * Steam-Anbindung ohne echtes Steam:
 * (a) Rahmung: Zerlegen, Zusammensetzen, Reihenfolge, Unsinn.
 * (b) Verbindungsschicht: Aufbau, Absagen, Ersatz, Abbruch.
 * (c) Der Steam-Dienst des Hauptprozesses gegen ein nachgebautes Steam: dieselben Abläufe
 *     wie beim echten Relay-Test (Lobby, Start, 100 Züge, Abbruch und Rückkehr, Ende) – über
 *     `SteamTransport`, gemischt mit einem Mitspieler per WebSocket am selben Relay.
 * Was nur mit echtem Steam und zwei Konten prüfbar ist, steht in docs/STEAM-INTEGRATION.md.
 */
import { describe, expect, it } from 'vitest';
import { hashState } from '../../src/net/hash';
import { Lobby, LobbyError, type LobbyEvent } from '../../src/net/lobby';
import type { LockstepEvent, LockstepSession } from '../../src/net/lockstep';
import { PROTOCOL_VERSION } from '../../src/net/protocol';
import {
  getSteamStatus, hostSteamLobby, joinSteamLobby, steamPresenceGame, steamPresenceLobby, unlockSteamAchievement, watchSteamJoinRequests,
} from '../../src/net/steam';
import { SteamTransport } from '../../src/net/steamTransport';
import { WebSocketTransport } from '../../src/net/transport';
import { createFakeSteam, createLinkBench, createSteamNode, framing, steamHelpers, type SteamNode } from './steamHarness.mjs';
import { applyToyCommand, createToy, parseToyCommand, tickToy, type ToyCmd, type ToyState } from './toy';

const BUILD = 'steam-test-1.0';
const FAST = { pingIntervalMs: 150 };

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

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function failure(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (err) {
    return err instanceof LobbyError ? `${err.reason}|${err.message}` : `unexpected: ${String(err)}`;
  }
  return 'joined';
}

// --------------------------------------------------------------------- (a) Rahmung

describe('Steam-Rahmung: Zerlegen, Zusammensetzen, Reihenfolge', () => {
  it('überträgt kleine und große Nachrichten unverändert und hält die Paketgrenze ein', () => {
    const texts = ['{"t":"ping","n":1}', 'ä€😀'.repeat(5000), 'x'.repeat(200000), '€'.repeat(262144), 'y'];
    const { packets, results, dead } = framing.packetsFor(texts);
    expect(results).toEqual([true, true, true, true, true]);
    expect(dead).toBe(false);
    expect(Math.max(...packets.map((p) => p.length))).toBeLessThanOrEqual(framing.MAX_PACKET_BYTES);
    // Die größte Nachricht des Protokolls (262144 Zeichen zu drei Bytes) braucht 14 Pakete.
    expect(packets.length).toBe(1 + 1 + 4 + 14 + 1);
    const out = framing.receive(packets);
    expect(out.errors).toEqual([]);
    expect(out.texts.length).toBe(texts.length);
    for (let i = 0; i < texts.length; i++) expect(out.texts[i] === texts[i], `Nachricht ${i}`).toBe(true);
    // Laufende Nummern lückenlos ab 0.
    expect(packets.map((p) => framing.decodePacket(p)?.seq)).toEqual(packets.map((_, i) => i));
  });

  it('lehnt zu große und leere Nachrichten schon beim Senden ab', () => {
    const { packets, results } = framing.packetsFor(['€'.repeat(262145), '', 'ok']);
    expect(results).toEqual([false, false, true]);
    expect(packets.length).toBe(1);
  });

  it('liefert vertauschte Pakete in der ursprünglichen Reihenfolge aus und verwirft doppelte', () => {
    const texts = Array.from({ length: 400 }, (_, i) => `{"t":"turn","turn":${i},"cmds":[]}`);
    texts[100] = 'z'.repeat(150000);
    const { packets } = framing.packetsFor(texts);
    // Blöcke von 32 Paketen umdrehen: Jedes Paket kommt bis zu 31 Stellen zu früh oder zu spät.
    const shuffled: Uint8Array[] = [];
    for (let i = 0; i < packets.length; i += 32) shuffled.push(...packets.slice(i, i + 32).reverse());
    const out = framing.receive(shuffled);
    expect(out.errors).toEqual([]);
    expect(out.texts).toEqual(texts);
    expect(out.stats.reordered).toBeGreaterThan(300);

    const doubled = framing.receive(packets.flatMap((p) => [p, p]));
    expect(doubled.texts).toEqual(texts);
    expect(doubled.stats.duplicates).toBe(packets.length);
  });

  it('wartet bei einer Lücke und gibt die Verbindung auf, wenn sie sich nicht schließt', () => {
    const texts = Array.from({ length: 100 }, (_, i) => `m${i}`);
    const { packets } = framing.packetsFor(texts);
    // Paket 3 fehlt: Alles davor kommt an, nichts danach wird vorgezogen.
    const waiting = framing.receive(packets.filter((_, i) => i !== 3).slice(0, 40));
    expect(waiting.texts).toEqual(['m0', 'm1', 'm2']);
    expect(waiting.errors).toEqual([]);
    expect(waiting.dead).toBe(false);
    // Kommt es doch noch, geht es lückenlos weiter.
    const healed = framing.receive([...packets.filter((_, i) => i !== 3).slice(0, 40), packets[3]]);
    expect(healed.texts).toEqual(texts.slice(0, 41));
    // Bleibt die Lücke, ist nach REORDER_WINDOW Paketen Schluss – ohne je falsch zu liefern.
    const lost = framing.receive(packets.filter((_, i) => i !== 3));
    expect(lost.texts).toEqual(['m0', 'm1', 'm2']);
    expect(lost.errors).toEqual(['sequence-gap']);
    expect(lost.dead).toBe(true);
    expect(framing.REORDER_WINDOW).toBeGreaterThanOrEqual(32);
  });

  it('stellt das Schließen hinter alle vorher gesendeten Nachrichten', () => {
    const { packets, results } = framing.packetsFor(['a', 'b'], { close: { code: 4003, reason: 'kicked' } });
    expect(results).toEqual([true, true, true]);
    const out = framing.receive([packets[2], packets[1], packets[0], packets[0]]);
    expect(out.texts).toEqual(['a', 'b']);
    expect(out.closes).toEqual([{ code: 4003, reason: 'kicked' }]);
    expect(out.dead).toBe(true);
  });

  it('meldet, wenn Steam ein Paket nicht annimmt, und sendet danach nichts mehr', () => {
    const { packets, results, dead } = framing.packetsFor(['x'.repeat(framing.FRAGMENT_BYTES * 3), 'danach'], { accept: (index) => index !== 1 });
    expect(results).toEqual([false, false]);
    expect(dead).toBe(true);
    expect(packets.length).toBe(1);
  });

  it('übersteht Unsinn: fremde, verstümmelte und widersprüchliche Pakete', () => {
    const good = framing.packetsFor(['hallo']).packets[0];
    expect(framing.decodePacket(good)).toMatchObject({ kind: framing.KIND.DATA_TO_HOST, connId: 7, seq: 0, fragIndex: 0, fragCount: 1 });
    const mutate = (change: (bytes: Uint8Array) => void): Uint8Array => {
      const copy = good.slice();
      change(copy);
      return copy;
    };
    expect(framing.decodePacket(new Uint8Array(0))).toBeNull();
    expect(framing.decodePacket(new Uint8Array(11))).toBeNull();
    expect(framing.decodePacket(new TextEncoder().encode('{"t":"hello","protocol":1}'))).toBeNull();
    expect(framing.decodePacket(mutate((b) => void (b[0] ^= 0xff)))).toBeNull(); // falsche Kennung
    expect(framing.decodePacket(mutate((b) => void (b[1] = 99)))).toBeNull(); // falsche Version
    expect(framing.decodePacket(mutate((b) => void (b[2] = 77)))).toBeNull(); // unbekannte Art
    expect(framing.decodePacket(good.slice(0, framing.HEADER_BYTES + 4))).toBeNull(); // Daten ohne Inhalt
    expect(framing.decodePacket(new Uint8Array(framing.MAX_PACKET_BYTES + 1))).toBeNull();
    expect(framing.decodePacket(framing.encodeData(true, 1, 0, 0, 1, new Uint8Array([1])))).not.toBeNull();
    expect(framing.decodePacket(mutate((b) => void (b[framing.HEADER_BYTES + 3] = 0)))).toBeNull(); // 0 Stücke
    expect(framing.decodePacket(mutate((b) => void (b[framing.HEADER_BYTES + 1] = 5)))).toBeNull(); // Stück 5 von 1
    expect(framing.decodePacket(framing.encodeOpen(5, '109775240000000001'))).toMatchObject({ kind: framing.KIND.OPEN, lobbyId: 109775240000000001n });
    expect(framing.decodePacket(framing.encodeAccept(5))).toMatchObject({ kind: framing.KIND.ACCEPT, connId: 5 });

    const bytes = (n: number, fill: number = 65): Uint8Array => new Uint8Array(n).fill(fill);
    // Zweites Stück ohne erstes.
    expect(framing.receive([framing.encodeData(true, 1, 0, 1, 2, bytes(10))]).errors).toEqual(['fragment-order']);
    // Stückzahl ändert sich mitten in der Nachricht.
    expect(framing.receive([
      framing.encodeData(true, 1, 0, 0, 3, bytes(framing.FRAGMENT_BYTES)),
      framing.encodeData(true, 1, 1, 1, 2, bytes(10)),
    ]).errors).toEqual(['fragment-count']);
    // Krümel statt voller Stücke.
    expect(framing.receive([framing.encodeData(true, 1, 0, 0, 2, bytes(10))]).errors).toEqual(['fragment-size']);
    // Kein gültiges UTF-8.
    const broken = framing.receive([framing.encodeData(true, 1, 0, 0, 1, new Uint8Array([0xff, 0xfe, 0xfd]))]);
    expect(broken.errors).toEqual(['bad-utf8']);
    expect(broken.texts).toEqual([]);
  });
});

// ---------------------------------------------------------- (b) Verbindungsschicht

describe('Steam-Verbindungsschicht: Host-Zugang und Gast-Verbindung', () => {
  it('baut auf, überträgt in beide Richtungen und schließt geordnet', async () => {
    const bench = createLinkBench();
    const a = bench.addClient('100');
    const b = bench.addClient('200');
    expect(await a.open()).toBe('open');
    expect(await b.open()).toBe('open');
    expect(bench.hostLinks.map((l) => l.address)).toEqual(['steam:100', 'steam:200']);
    const big = '€'.repeat(120000);
    expect(a.send('{"t":"hello"}')).toBe(true);
    expect(a.send(big)).toBe(true);
    expect(b.send('von b')).toBe(true);
    expect(bench.hostReceived).toEqual([{ from: '100', text: '{"t":"hello"}' }, { from: '100', text: big }, { from: '200', text: 'von b' }]);
    bench.hostSend(0, 'an a');
    bench.hostSend(1, big);
    expect(a.received).toEqual(['an a']);
    expect(b.received).toEqual([big]);

    // Der Host schließt (z. B. Rauswurf): Der Gast erfährt Code und Grund, nach allen Nachrichten.
    bench.hostSend(1, 'letzte');
    bench.hostClose(1, 4003, 'kicked');
    expect(b.received).toEqual([big, 'letzte']);
    expect(b.closed).toEqual([{ code: 4003, reason: 'kicked' }]);
    expect(b.state()).toBe('closed');
    expect(b.send('zu spät')).toBe(false);
    expect(bench.peers()).toEqual(['100']);

    // Der Gast schließt: Der Host meldet es dem Relay, der Gast selbst bekommt kein onClose.
    a.close(1000, 'left');
    expect(bench.hostClosed).toEqual([{ from: '100', failed: false }]);
    expect(a.closed).toEqual([]);
    expect(bench.peers()).toEqual([]);
  });

  it('hört nur auf Mitglieder der Lobby und nur auf die richtige Lobby', async () => {
    const bench = createLinkBench({ members: ['100'] });
    const stranger = bench.addClient('999', { connectTimeoutMs: 120 });
    expect(await stranger.open()).toBe('failed: connect-timeout');
    // Er hat mehrfach angeklopft, der Host hat nie geantwortet.
    expect(stranger.sentPackets.length).toBeGreaterThan(1);
    expect(bench.toClientLog).toEqual([]);
    expect(bench.hostLinks).toEqual([]);

    const wrongLobby = bench.addClient('100', { lobbyId: '5' });
    expect(await wrongLobby.open()).toBe('failed: wrong-lobby');
    expect(bench.hostLinks).toEqual([]);

    // Unsinn von einem Mitglied: kein Absturz, keine Verbindung.
    expect(bench.injectToHost('100', new Uint8Array([1, 2, 3]))).toBe(false);
    expect(bench.injectToHost('nicht-numerisch', framing.encodeOpen(1, bench.lobbyId))).toBe(true);
    expect(bench.hostLinks).toEqual([]);

    // Wer später Mitglied wird, kommt hinein.
    bench.members.add('999');
    const later = bench.addClient('999');
    expect(await later.open()).toBe('open');
  });

  it('ersetzt eine alte Verbindung desselben Spielers und sagt Nachzüglern ab', async () => {
    const bench = createLinkBench();
    const first = bench.addClient('100');
    expect(await first.open()).toBe('open');
    first.send('eins');
    // Neustart des Spiels beim Gast: neue Verbindung mit neuer Kennung.
    const second = bench.addClient('100');
    expect(second.connId).not.toBe(first.connId);
    expect(await second.open()).toBe('open');
    expect(bench.hostClosed).toEqual([{ from: '100', failed: false }]);
    expect(bench.peers()).toEqual(['100']);
    second.send('zwei');
    expect(bench.hostReceived.map((m) => m.text)).toEqual(['eins', 'zwei']);

    // Ein Paket der alten Verbindung: Der Host kennt sie nicht mehr und sagt das (höchstens einmal je Sekunde).
    const stale = framing.encodeData(true, first.connId, 1, 0, 1, new TextEncoder().encode('alt'));
    bench.injectToHost('100', stale);
    bench.injectToHost('100', stale);
    const refusals = bench.toClientLog.filter((e) => e.packet?.kind === framing.KIND.CLOSE_TO_CLIENT && e.packet.connId === first.connId);
    expect(refusals.length).toBe(1);
    expect(refusals[0].packet).toMatchObject({ code: 4010, reason: 'unknown-connection' });
    expect(bench.hostReceived.map((m) => m.text)).toEqual(['eins', 'zwei']);
    // Wiederholtes OPEN derselben Verbindung ändert nichts.
    bench.injectToHost('100', framing.encodeOpen(second.connId, bench.lobbyId));
    expect(bench.hostLinks.length).toBe(2);
    expect(bench.hostClosed.length).toBe(1);
  });

  it('erfährt als Gast, wenn der Host die Verbindung nicht (mehr) kennt', async () => {
    const bench = createLinkBench();
    const client = bench.addClient('100');
    expect(await client.open()).toBe('open');
    // Der Host hat neu gestartet: neuer Zugang, alte Verbindung unbekannt.
    const fresh = createLinkBench();
    const refusals: Uint8Array[] = [];
    fresh.injectToHost('100', client.sentPackets[0]); // OPEN beim neuen Host anlegen …
    fresh.hostClose(0, 1001, 'host-left'); // … und dort schließen.
    fresh.injectToHost('100', framing.encodeData(true, client.connId, 0, 0, 1, new Uint8Array([65])));
    for (const entry of fresh.toClientLog) if (entry.packet?.code === 4010) refusals.push(framing.packetsFor([], { connId: client.connId }).packets[0] ?? new Uint8Array());
    expect(fresh.toClientLog.some((e) => e.packet?.code === 4010)).toBe(true);
    expect(refusals.length).toBe(1);
  });

  it('nimmt Pakete nur vom Host und nur für die eigene Verbindung an', async () => {
    const bench = createLinkBench();
    const client = bench.addClient('100', { blackhole: true, connectTimeoutMs: 150 });
    const opening = client.open();
    // Ein Dritter gibt sich als Host aus bzw. rät die Verbindungskennung falsch.
    expect(client.inject('555', framing.encodeAccept(client.connId))).toBe(true);
    expect(client.state()).toBe('connecting');
    client.inject('1', framing.encodeAccept((client.connId + 1) >>> 0));
    expect(client.state()).toBe('connecting');
    client.inject('1', new Uint8Array([9, 9, 9]));
    expect(await opening).toBe('failed: connect-timeout');
    expect(client.closed).toEqual([]);
  });

  it('beendet Verbindungen, wenn ein Spieler die Lobby verlässt, die Sitzung scheitert oder der Host aufhört', async () => {
    const bench = createLinkBench({ members: ['100', '200', '300'] });
    const a = bench.addClient('100');
    const b = bench.addClient('200');
    const c = bench.addClient('300');
    for (const client of [a, b, c]) expect(await client.open()).toBe('open');
    bench.peerGone('100', 'left-lobby');
    expect(a.closed).toEqual([{ code: 1001, reason: 'left-lobby' }]);
    expect(bench.hostClosed).toEqual([{ from: '100', failed: false }]);
    bench.peerGone('100');
    expect(bench.hostClosed.length).toBe(1);
    bench.stop('host-left');
    expect(b.closed).toEqual([{ code: 1001, reason: 'host-left' }]);
    expect(c.closed).toEqual([{ code: 1001, reason: 'host-left' }]);
    expect(bench.peers()).toEqual([]);
    // Nach dem Ende nimmt der Zugang nichts mehr an.
    const late = bench.addClient('100', { connectTimeoutMs: 80 });
    expect(await late.open()).toBe('failed: connect-timeout');
  });

  it('reicht eine Absage des Relay-Kerns ("besetzt") an den Gast weiter', async () => {
    const bench = createLinkBench({ refuseLinks: true });
    const client = bench.addClient('100');
    expect(await client.open()).toBe('open');
    expect(client.closed).toEqual([{ code: 1013, reason: 'busy' }]);
    expect(bench.peers()).toEqual([]);
  });
});

// ------------------------------------------------------------- (c) Steam-Dienst

describe('Steam-Dienst: ohne Steam läuft alles weiter', () => {
  it('meldet "nicht verfügbar" mit Grund und lehnt jede Funktion sauber ab', async () => {
    const steam = createFakeSteam();
    const account = steam.addUser('Niemand');
    const cases: [SteamNode, string][] = [
      [createSteamNode(account, { loadSteamworks: () => { throw new Error('Cannot find module steamworks.js'); } }), 'module-missing'],
      [createSteamNode(account, { loadSteamworks: () => ({ init: () => { throw new Error('Steam is probably not running.'); } }) }), 'steam-not-running'],
      [createSteamNode(account, { loadSteamworks: () => ({ init: () => { throw new Error('something odd'); } }) }), 'init-failed'],
      [createSteamNode(account, { disabledReason: 'switched off' }), 'disabled'],
      [createSteamNode(account, { init: false }), 'not-initialised'],
    ];
    for (const [node, reason] of cases) {
      const status = await getSteamStatus(node.bridge);
      expect(status).toMatchObject({ available: false, reason, steamId: null, lobbyId: null });
      const refused = { ok: false, error: 'unavailable', reason };
      expect(await node.bridge.createLobby({ build: BUILD })).toMatchObject(refused);
      expect(await node.bridge.joinLobby('109775240000000001')).toMatchObject(refused);
      expect(await node.bridge.connect()).toMatchObject(refused);
      expect(await node.bridge.listLobbies()).toMatchObject(refused);
      expect(await node.bridge.invite()).toMatchObject(refused);
      expect(await node.bridge.setRichPresence({ status: 'x' })).toMatchObject(refused);
      expect(await node.bridge.unlockAchievement('first_dominion')).toMatchObject(refused);
      expect(await node.bridge.setStat('wins', 1)).toMatchObject(refused);
      expect(await node.bridge.cloud.list()).toMatchObject(refused);
      expect(await node.bridge.leave()).toEqual({ ok: true });
      expect(await unlockSteamAchievement('first_dominion', node.bridge)).toBe(false);
      // Die bequemen Einstiege scheitern mit einem LobbyError, nicht mit einem Absturz.
      expect(await failure(() => hostSteamLobby({ steam: node.bridge, name: 'A', build: BUILD }))).toContain('connection|');
      expect(await failure(() => joinSteamLobby({ steam: node.bridge, lobbyId: '5', name: 'A', build: BUILD }))).toContain('steam unavailable');
      // Hosten per Adresse bleibt unberührt.
      expect(node.relayStatus().running).toBe(false);
      await node.dispose();
    }
    expect(account.user.initCalls).toBe(0);
    expect((await getSteamStatus(null)).available).toBe(false);
    expect(steamHelpers.classifyInitError('NoSteamClient')).toBe('steam-not-running');
  });

  it('erkennt den Beitrittswunsch in der Kommandozeile', () => {
    const parse = steamHelpers.parseConnectLobby;
    expect(parse(['DynaWarrior.exe', '+connect_lobby', '109775240000000001'])).toBe('109775240000000001');
    expect(parse(['DynaWarrior.exe', '--dw-profile=2', '+connect_lobby', '42', '--other'])).toBe('42');
    for (const bad of [['x.exe'], ['x.exe', '+connect_lobby'], ['x.exe', '+connect_lobby', 'abc'], ['x.exe', '+connect_lobby', '0'], ['x.exe', '+connect_lobby', '-5'], ['x.exe', '+connect_lobby', '1'.repeat(21)], 'kein Feld', null]) {
      expect(parse(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it('entschärft Lobby-Daten fremder Rechner', () => {
    const meta = steamHelpers.parseLobbyData({
      dw: '1', protocol: '1', build: 'ok-1.0', version: '0.1.0', players: '2', max_players: '4', phase: 'game',
      host: `  Eve\u202e\u0000<img src=x onerror=alert(1)>${'x'.repeat(200)}  `,
    });
    expect(meta).toMatchObject({ isDynaWarrior: true, protocol: 1, build: 'ok-1.0', players: 2, maxPlayers: 4, phase: 'game' });
    expect(Array.from(meta.host).length).toBe(32);
    expect(meta.host).not.toMatch(/[\u202e\u0000]/);
    expect(steamHelpers.parseLobbyData({ dw: 'yes', protocol: '-1', build: '<b>', players: '1e9', max_players: 'viele', phase: 'kaputt', host: 7 })).toEqual({
      isDynaWarrior: false, protocol: null, build: null, version: '', players: null, maxPlayers: null, phase: 'lobby', host: '',
    });
    expect(steamHelpers.parseLobbyData(null).isDynaWarrior).toBe(false);
  });
});

interface Player {
  lobby: Lobby;
  events: LobbyEvent[];
}

function track(lobby: Lobby): Player {
  const events: LobbyEvent[] = [];
  lobby.on((e) => events.push(e));
  return { lobby, events };
}

describe('Steam-Dienst mit nachgebautem Steam', () => {
  it('Lobby, Ablehnungen, Start, 100 Züge im Gleichlauf, Abbruch und Rückkehr, Ende – Steam und Adresse gemischt', async () => {
    const steam = createFakeSteam({ latencyMs: 2 });
    const accounts = ['Ada', 'Ben', 'Cleo', 'Eve', 'Mallory'].map((name) => steam.addUser(name));
    const [adaNode, benNode, cleoNode, eveNode, malloryNode] = accounts.map((account) => createSteamNode(account));
    const nodes = [adaNode, benNode, cleoNode, eveNode, malloryNode];
    const sessions: LockstepSession<ToyState, ToyCmd>[] = [];
    const players: Player[] = [];
    let pump: ReturnType<typeof setInterval> | null = null;
    try {
      expect(await getSteamStatus(adaNode.bridge)).toMatchObject({ available: true, reason: 'ok', name: 'Ada', steamId: accounts[0].steamId, devAppId: true });
      expect(adaNode.logs.some((line) => line.includes('WARNING') && line.includes('480'))).toBe(true);

      // --- Hosten über Steam
      expect(await adaNode.bridge.connect()).toMatchObject({ ok: false, error: 'no-lobby' });
      const firstHosted = await hostSteamLobby({ steam: adaNode.bridge, name: 'Ada', build: BUILD, type: 'friends', transport: FAST });
      const lobbyId = firstHosted.lobbyId;
      expect(firstHosted).toMatchObject({ type: 'friends', maxPlayers: 4, existing: false });
      expect(firstHosted.hostKey).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
      expect(firstHosted.hostKey).toBe(adaNode.host.hostKey);
      // Das Fenster des Hosts wird neu geladen: Seine Verbindung ist weg, Steam-Lobby und Relay laufen weiter.
      firstHosted.lobby.dispose();
      firstHosted.lobby.transport.close('reload');
      await waitFor(() => adaNode.relayStatus().players === 0, 'Host getrennt');
      // Ein neuer Einstieg, der am Relay scheitert, beendet das Hosten nicht ...
      expect(await failure(() => hostSteamLobby({ steam: adaNode.bridge, name: 'Ada', build: 'other-build', transport: FAST }))).toContain('build|');
      expect(adaNode.relayStatus()).toMatchObject({ running: true, phase: 'lobby' });
      expect(await adaNode.bridge.status()).toMatchObject({ lobbyId, role: 'host' });
      // ... und der nächste führt mit demselben Schlüssel zurück in dieselbe Lobby, wieder als Host.
      const hosted = await hostSteamLobby({ steam: adaNode.bridge, name: 'Ada', build: BUILD, type: 'public', transport: FAST });
      expect(hosted).toMatchObject({ lobbyId, hostKey: firstHosted.hostKey, type: 'friends', maxPlayers: 4, existing: true });
      const ada = track(hosted.lobby);
      players.push(ada);
      expect(ada.lobby.view).toMatchObject({ status: 'lobby', localId: 0, hostId: 0, isHost: true, maxPlayers: 4 });
      expect((ada.lobby.transport as SteamTransport).role).toBe('host');
      expect(adaNode.relayStatus()).toMatchObject({ running: true, port: null, phase: 'lobby', players: 1 });
      // Ein zweites Anlegen liefert dieselbe Lobby, kein zweites Relay.
      expect(await adaNode.bridge.createLobby({ build: BUILD })).toMatchObject({ ok: true, lobbyId, existing: true });
      expect(await adaNode.bridge.joinLobby('5')).toMatchObject({ ok: false, error: 'hosting' });
      await waitFor(() => steam.lobbyData(lobbyId).players === '1', 'Lobby-Daten');
      expect(steam.lobbyData(lobbyId)).toEqual({
        dw: '1', protocol: String(PROTOCOL_VERSION), build: BUILD, version: '0.0.0-test', players: '1', max_players: '4', phase: 'lobby', host: 'Ada',
      });

      // --- Beitreten über Steam
      const benJoined = await joinSteamLobby({ steam: benNode.bridge, lobbyId, name: 'Ben', build: BUILD, transport: FAST });
      const ben = track(benJoined.lobby);
      players.push(ben);
      expect(benJoined.info).toMatchObject({ lobbyId, role: 'guest', ownerId: accounts[0].steamId, meta: { isDynaWarrior: true, build: BUILD, host: 'Ada', phase: 'lobby' } });
      expect((ben.lobby.transport as SteamTransport).role).toBe('guest');
      expect(ben.lobby.view).toMatchObject({ status: 'lobby', localId: 1, hostId: 0, isHost: false });

      // Falscher Build: Absage schon anhand der Lobby-Daten, die Steam-Lobby wird wieder verlassen.
      expect(await failure(() => joinSteamLobby({ steam: eveNode.bridge, lobbyId, name: 'Eve', build: 'other-build' }))).toContain('build|');
      await waitFor(() => !steam.lobbyMembers(lobbyId).includes(accounts[3].steamId), 'Eve wieder draußen');
      // Dieselbe Prüfung im Relay selbst (falls jemand die Vorprüfung umgeht).
      expect((await eveNode.bridge.joinLobby(lobbyId)).ok).toBe(true);
      const sneaky = new Lobby({ transport: new SteamTransport(eveNode.bridge, FAST), name: 'Eve', build: 'other-build' });
      expect(await failure(() => sneaky.join())).toContain('build|');
      sneaky.dispose();
      await eveNode.bridge.leave();
      expect(await failure(() => joinSteamLobby({ steam: eveNode.bridge, lobbyId: '123456', name: 'Eve', build: BUILD }))).toContain('steam steam-failed');

      const cleoJoined = await joinSteamLobby({ steam: cleoNode.bridge, lobbyId, name: 'Cleo', build: BUILD, transport: FAST });
      const cleo = track(cleoJoined.lobby);
      players.push(cleo);

      // --- Derselbe Kern zusätzlich per Adresse: Dan kommt über WebSocket in dieselbe Lobby.
      const ws = await adaNode.startWebSocket();
      expect(ws.ok).toBe(true);
      const wsPort = ws.port ?? 0;
      expect(adaNode.relayStatus()).toMatchObject({ running: true, port: wsPort, players: 3 });
      const dan = track(new Lobby({ transport: new WebSocketTransport(`ws://127.0.0.1:${wsPort}`, FAST), name: 'Dan', build: BUILD }));
      await dan.lobby.join();
      players.push(dan);
      expect(players.map((p) => p.lobby.view.localId)).toEqual([0, 1, 2, 3]);
      await waitFor(() => players.every((p) => p.lobby.view.slots.filter((s) => s !== null).length === 4), 'vier Plätze bei allen');
      await waitFor(() => steam.lobbyData(lobbyId).players === '4', 'Spielerzahl in den Lobby-Daten');

      // Voll: Eve kommt in die Steam-Lobby (dort sind erst drei), das Relay weist sie ab.
      expect(await failure(() => joinSteamLobby({ steam: eveNode.bridge, lobbyId, name: 'Eve', build: BUILD, transport: FAST }))).toContain('full|');
      const members = await adaNode.bridge.lobby();
      expect(members.ok && members.lobby?.members.map((m) => m.steamId).sort()).toEqual(accounts.slice(0, 3).map((a) => a.steamId).sort());
      expect(members.ok && members.lobby?.members.find((m) => m.isOwner)).toMatchObject({ steamId: accounts[0].steamId, isSelf: true });

      // --- Wer nicht in der Lobby ist, wird nicht einmal gehört.
      malloryNode.service.send(1, 'x');
      for (let i = 0; i < 5; i++) accounts[4].sendRaw(accounts[0].steamId, framing.encodeOpen(1000 + i, lobbyId));
      accounts[4].sendRaw(accounts[0].steamId, new Uint8Array(70000));
      accounts[1].sendRaw(accounts[0].steamId, new TextEncoder().encode('{"t":"kick","player":0}'));
      await sleep(120);
      expect(accounts[4].user.packetsReceived).toBe(0); // keine Antwort an die Fremde
      expect(adaNode.relayStatus()).toMatchObject({ players: 4, connected: 4 });
      expect(adaNode.logs.some((line) => line.includes('refused a P2P session request'))).toBe(true);

      // --- Einstellungen, Bereitschaft, Chat
      ada.lobby.setFaction('dyna');
      ben.lobby.setFaction('helix');
      cleo.lobby.setFaction('ostrava');
      dan.lobby.setFaction('meridian');
      ada.lobby.setSetup({ difficulty: 'schwer' });
      await waitFor(() => dan.lobby.view.setup.difficulty === 'schwer', 'Setup verteilt');
      for (const p of [ben, cleo, dan]) p.lobby.setReady(true);
      await waitFor(() => ada.lobby.view.canStart, 'alle bereit');
      cleo.lobby.sendChat('hallo über Steam');
      await waitFor(() => players.every((p) => p.lobby.chat.length === 1), 'Chat');
      expect(dan.lobby.chat[0]).toMatchObject({ from: 2, name: 'Cleo', text: 'hallo über Steam' });

      // --- Start
      expect(ada.lobby.start(4242)).toBe(true);
      await waitFor(() => players.every((p) => p.lobby.startInfo !== null), 'Start bei allen');
      for (const p of players) expect(p.lobby.startInfo?.players.map((s) => s.name)).toEqual(['Ada', 'Ben', 'Cleo', 'Dan']);
      await waitFor(() => steam.lobbyData(lobbyId).phase === 'game', 'Phase in den Lobby-Daten');
      expect(await failure(() => joinSteamLobby({ steam: eveNode.bridge, lobbyId, name: 'Eve', build: BUILD, transport: FAST }))).toContain('in-progress|');

      // --- 100 Züge
      const histories: Map<number, string>[] = [];
      const sessionEvents: LockstepEvent[][] = [];
      const makeSession = (p: Player, state: ToyState | null): LockstepSession<ToyState, ToyCmd> => {
        const history = new Map<number, string>();
        const events: LockstepEvent[] = [];
        const session = p.lobby.createSession<ToyState, ToyCmd>({
          state,
          turnMs: 20,
          dropTimeoutMs: 400,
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
            onPlayerDropped: (s, id) => void s.ai.push(id),
            onPlayerRejoined: (s, id) => void (s.ai = s.ai.filter((x) => x !== id)),
          },
        });
        session.on((e) => events.push(e));
        const id = p.lobby.view.localId;
        histories[id] = history;
        sessionEvents[id] = events;
        sessions[id] = session;
        return session;
      };
      // Ballast mit Umlauten: Der Schnappschuss für Rückkehrer wird so groß, dass seine Stücke
      // (32768 Zeichen, hier rund 65 kB) über Steam in mehrere Pakete zerlegt werden müssen.
      const initial = (): ToyState => ({ ...createToy(4242), blob: 'ä'.repeat(90000) });
      for (const p of players) makeSession(p, initial()).start();
      pump = setInterval(() => {
        sessions.forEach((s, i) => {
          if (s.status === 'running') s.issue({ k: i % 2 === 0 ? 'add' : 'mul', n: 1 + ((s.turn + i) % 7) });
        });
      }, 9);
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
      await waitFor(() => sessions.every((s) => s.turn >= 100), '100 Züge', 30000);
      expect(same(0, 100, [0, 1, 2, 3])).toBe(100);
      expect(sessions[1].state?.commands).toMatchObject({ '0': expect.any(Number), '3': expect.any(Number) });
      await waitFor(() => (ben.lobby.transport.stats().rttMs ?? -1) >= 0 && (ada.lobby.transport.stats().rttMs ?? -1) >= 0, 'Laufzeitmessung');
      expect(ben.lobby.transport.stats().peerRttMs.length).toBe(4);
      expect(ben.lobby.transport.stats().rejected).toBe(0);

      // --- Pause von einem Steam-Gast, überall im selben Zug
      sessions[2].requestPause(true);
      await waitFor(() => sessions.every((s) => s.paused), 'Pause');
      const pauseTurns = sessionEvents.map((list) => list.find((e) => e.type === 'control')).map((e) => (e && e.type === 'control' ? e.turn : -1));
      expect(new Set(pauseTurns).size).toBe(1);
      sessions[0].requestPause(false);
      await waitFor(() => sessions.every((s) => !s.paused), 'weiter');

      // --- Abbruch: Bens P2P-Sitzung scheitert, er wird ausgetragen und kehrt zurück
      accounts[1].failSession(accounts[0].steamId);
      await waitFor(() => ben.events.some((e) => e.type === 'closed' && e.reason === 'connection-lost'), 'Ben verliert die Verbindung');
      await waitFor(() => [0, 2, 3].every((i) => sessionEvents[i].some((e) => e.type === 'dropped' && e.player === 1)), 'Ben ausgetragen');
      expect(sessions[1].status).toBe('offline');
      const dropped = sessionEvents[0].find((e) => e.type === 'dropped');
      const dropTurn = dropped && dropped.type === 'dropped' ? dropped.turn : 0;
      await waitFor(() => [0, 2, 3].every((i) => sessions[i].turn >= dropTurn + 30), 'weiter zu dritt');
      expect(sessions[0].state?.ai).toEqual([1]);

      const packetsBefore = steam.stats.packets;
      steam.stats.largestPacket = 0;
      await ben.lobby.reconnect();
      expect(ben.lobby.view).toMatchObject({ status: 'game', localId: 1 });
      await waitFor(() => sessionEvents.every((list) => list.some((e) => e.type === 'rejoined' && e.player === 1)), 'Ben zurück');
      const joinEvent = sessionEvents[1].find((e) => e.type === 'rejoined');
      const joinTurn = joinEvent && joinEvent.type === 'rejoined' ? joinEvent.turn : 0;
      await waitFor(() => sessions.every((s) => s.turn >= joinTurn + 40), 'wieder zu viert', 20000);
      expect(same(joinTurn, joinTurn + 40, [0, 1, 2, 3])).toBe(40);
      expect(same(0, joinTurn + 40, [0, 2, 3])).toBe(joinTurn + 40);
      expect(sessions[2].state?.ai).toEqual([]);
      expect(sessions[1].state?.blob.length).toBe(90000);
      // Der Schnappschuss ging in Stücken über Steam, kein Paket über der Grenze.
      expect(steam.stats.packets - packetsBefore).toBeGreaterThan(10);
      expect(steam.stats.largestPacket).toBeGreaterThan(framing.FRAGMENT_BYTES);
      expect(steam.stats.largestPacket).toBeLessThanOrEqual(framing.MAX_PACKET_BYTES);
      for (const list of sessionEvents) {
        expect(list.filter((e) => e.type === 'desync')).toEqual([]);
        expect(list.filter((e) => e.type === 'error')).toEqual([]);
      }

      // --- Neustart eines Gastes: frische Lobby mit gemerktem Platz, Zustand per Schnappschuss
      const resume = cleo.lobby.resumeInfo;
      expect(resume).not.toBeNull();
      sessions[2].dispose();
      cleo.lobby.transport.close('restart');
      cleo.lobby.dispose();
      const cleoAgain = await joinSteamLobby({ steam: cleoNode.bridge, lobbyId, name: 'Cleo', build: BUILD, resume: resume ?? undefined, transport: FAST });
      const cleo2 = track(cleoAgain.lobby);
      players[2] = cleo2;
      await waitFor(() => cleo2.lobby.startInfo !== null, 'Startdaten beim Wiedereinstieg');
      expect(cleo2.lobby.startInfo).toMatchObject({ resumed: true, seed: 4242, localId: 2 });
      makeSession(cleo2, null).start();
      await waitFor(() => sessionEvents[2].some((e) => e.type === 'resync'), 'Schnappschuss nach Neustart');
      const base = Math.max(...sessions.map((s) => s.turn)) + 3;
      await waitFor(() => sessions.every((s) => s.turn >= base + 30), 'weiter nach Neustart', 20000);
      expect(same(base, base + 30, [0, 1, 2, 3])).toBe(30);

      // --- Ein Gast verlässt die Steam-Lobby: Der Host trennt ihn sofort.
      await cleoNode.bridge.leave();
      await waitFor(() => sessionEvents[0].some((e) => e.type === 'peer' && e.player === 2 && !e.connected), 'Cleo getrennt');
      expect(cleo2.events.some((e) => e.type === 'closed')).toBe(true);
      expect(steam.lobbyMembers(lobbyId)).not.toContain(accounts[2].steamId);

      // --- Zurück in die Lobby: Steam-Gast und Gast per Adresse behalten ihre Plätze, Cleos Platz wird frei.
      clearInterval(pump);
      pump = null;
      expect(ben.lobby.reopen()).toBe(false);
      expect(ada.lobby.reopen()).toBe(true);
      await waitFor(() => [ada, ben, dan].every((p) => p.events.some((e) => e.type === 'reopen')), 'alle zurück in der Lobby');
      await waitFor(() => [ada, ben, dan].every((p) => p.lobby.view.slots[2] === null), 'Cleos Platz frei');
      for (const p of [ada, ben, dan]) {
        expect(p.lobby.view).toMatchObject({ status: 'lobby', hostId: 0 });
        expect(p.lobby.view.slots.map((s) => (s ? `${s.name}:${String(s.faction)}:${String(s.ready)}` : null))).toEqual([
          'Ada:dyna:false', 'Ben:helix:false', null, 'Dan:meridian:false',
        ]);
      }
      expect([0, 1, 3].every((i) => sessions[i].status === 'ended')).toBe(true);
      expect(adaNode.relayStatus()).toMatchObject({ running: true, phase: 'lobby', players: 3, connected: 3 });
      await waitFor(() => steam.lobbyData(lobbyId).phase === 'lobby' && steam.lobbyData(lobbyId).players === '3', 'Lobby-Daten wieder offen');
      // Eine zweite Partie beginnt aus derselben Lobby.
      for (const p of [ben, dan]) p.lobby.setReady(true);
      await waitFor(() => ada.lobby.view.canStart && [ben, dan].every((p) => p.lobby.localSlot?.ready === true), 'wieder bereit');
      expect(ada.lobby.start(99)).toBe(true);
      await waitFor(() => [ada, ben, dan].every((p) => p.lobby.startInfo?.seed === 99), 'zweiter Start');
      await waitFor(() => steam.lobbyData(lobbyId).phase === 'game', 'Lobby-Daten: Partie läuft');

      // --- Der Host beendet das Spiel: Steam-Gäste und der Gast per Adresse erfahren es.
      ada.lobby.leave();
      await adaNode.bridge.leave();
      await waitFor(() => [ben, dan].every((p) => p.lobby.view.status === 'closed'), 'alle getrennt');
      for (const p of [ben, dan]) expect(p.events.some((e) => e.type === 'closed' && e.reason === 'host-left')).toBe(true);
      expect(sessions[1].status).toBe('ended');
      expect(adaNode.relayStatus()).toMatchObject({ running: false, port: null });
      // Beenden und sofort wieder per Adresse hosten: Der Port ist frei, sobald stop() auflöst – auch für den,
      // der nicht selbst gewartet hat.
      const first = await adaNode.host.startWebSocket(0, { host: '127.0.0.1', allowEphemeral: true });
      expect(first.ok).toBe(true);
      const again = track(new Lobby({ transport: new WebSocketTransport(`ws://127.0.0.1:${first.port ?? 0}`, FAST), name: 'Ada', build: BUILD, hostKey: first.hostKey }));
      await again.lobby.join();
      void adaNode.host.stop('host-left');
      void adaNode.host.stop('host-left');
      const second = await adaNode.host.startWebSocket(first.port ?? 0, { host: '127.0.0.1' });
      expect(second).toMatchObject({ ok: true, port: first.port });
      expect(second.hostKey).not.toBe(first.hostKey);
      await adaNode.host.stop('host-left');
      expect(adaNode.relayStatus()).toMatchObject({ running: false, port: null });
      expect(await adaNode.bridge.status()).toMatchObject({ lobbyId: null, role: null });
      expect(adaNode.events.some((e) => e.type === 'lobby' && e.lobby === null)).toBe(true);
      // Die Steam-Lobby gehört jetzt dem verbliebenen Mitglied; ein neuer Beitritt findet keinen Host mehr.
      await benNode.bridge.leave();
      expect(steam.lobbyMembers(lobbyId)).toEqual([]);
    } finally {
      if (pump) clearInterval(pump);
      for (const s of sessions) s?.dispose();
      for (const p of players) p.lobby.transport.close('cleanup');
      for (const node of nodes) await node.dispose();
    }
  }, 120000);

  it('meldet Beitrittswünsche genau einmal – vom Programmstart und aus der Freundesliste', async () => {
    const steam = createFakeSteam();
    const hostAccount = steam.addUser('Host');
    const guestAccount = steam.addUser('Gast');
    const hostNode = createSteamNode(hostAccount);
    const guestNode = createSteamNode(guestAccount);
    try {
      const hosted = await hostSteamLobby({ steam: hostNode.bridge, name: 'Host', build: BUILD, type: 'private', maxPlayers: 2, transport: FAST });
      expect(hosted).toMatchObject({ type: 'private', maxPlayers: 2 });
      // Kaltstart: Steam hat das Spiel mit "+connect_lobby <id>" gestartet, lange bevor das Fenster zuhört.
      expect(guestNode.service.noteLaunchArgs(['DynaWarrior.exe', '+connect_lobby', hosted.lobbyId])).toBe(hosted.lobbyId);
      const seen: string[] = [];
      const stop = watchSteamJoinRequests(guestNode.bridge, (id) => seen.push(id));
      await waitFor(() => seen.length === 1, 'Beitrittswunsch vom Start');
      expect(await guestNode.bridge.takePendingJoin()).toBeNull();
      // Im laufenden Spiel: Einladung angenommen.
      guestAccount.requestJoin(hosted.lobbyId);
      await waitFor(() => seen.length === 2, 'Beitrittswunsch im laufenden Spiel');
      await sleep(30);
      expect(seen).toEqual([hosted.lobbyId, hosted.lobbyId]);
      expect(guestNode.events.filter((e) => e.type === 'join-requested').length).toBe(2);
      stop();
      guestAccount.requestJoin(hosted.lobbyId);
      await sleep(30);
      expect(seen.length).toBe(2);
      expect(await guestNode.bridge.takePendingJoin()).toBe(hosted.lobbyId);

      // Der Wunsch führt in die Lobby; der Einladungsdialog des Hosts ist ein reiner Steam-Aufruf.
      const joined = await joinSteamLobby({ steam: guestNode.bridge, lobbyId: seen[0], name: 'Gast', build: BUILD, transport: FAST });
      expect(joined.lobby.view).toMatchObject({ status: 'lobby', localId: 1, maxPlayers: 2 });
      expect(await hostNode.bridge.invite()).toEqual({ ok: true, overlay: false });
      expect(hostAccount.user.invites).toBe(1);
      expect(await guestNode.bridge.invite()).toMatchObject({ ok: true });
      await waitFor(() => hostNode.events.some((e) => e.type === 'lobby' && e.lobby?.members.length === 2), 'Mitgliederereignis beim Host');

      // Verlässt der Host, erfährt es der Gast über sein Relay (bye) und über die Lobby.
      hosted.lobby.leave();
      await hostNode.bridge.leave();
      await waitFor(() => joined.lobby.view.status === 'closed', 'Gast getrennt');
      // Die Lobby gehört jetzt dem Gast selbst: Ein Relay gibt es nicht mehr.
      expect(await guestNode.bridge.connect()).toMatchObject({ ok: false });
      await guestNode.bridge.leave();
      expect(await guestNode.bridge.lobby()).toEqual({ ok: true, lobby: null });
    } finally {
      await hostNode.dispose();
      await guestNode.dispose();
    }
  }, 30000);

  it('listet nur DynaWarrior-Lobbys und füllt Rich Presence, Errungenschaften, Statistiken, Cloud', async () => {
    const steam = createFakeSteam({ achievements: ['first_dominion'], stats: ['wins'] });
    const hostAccount = steam.addUser('Host');
    const otherAccount = steam.addUser('Fremd');
    const hostNode = createSteamNode(hostAccount);
    const otherNode = createSteamNode(otherAccount);
    try {
      // Mit der Test-App 480 stehen fremde Lobbys in derselben Liste.
      await otherAccount.createForeignLobby({ name: 'Spacewar Deathmatch' });
      await otherAccount.createForeignLobby({ dw: '0', build: BUILD });
      const hosted = await hostSteamLobby({ steam: hostNode.bridge, name: 'Host', build: BUILD, type: 'public', maxPlayers: 3, transport: FAST });
      await waitFor(() => steam.lobbyData(hosted.lobbyId).players === '1', 'Lobby-Daten');
      const list = await otherNode.bridge.listLobbies();
      expect(list).toEqual({
        ok: true,
        lobbies: [{
          lobbyId: hosted.lobbyId, members: 1, memberLimit: 3,
          meta: { isDynaWarrior: true, protocol: PROTOCOL_VERSION, build: BUILD, version: '0.0.0-test', players: 1, maxPlayers: 3, phase: 'lobby', host: 'Host' },
        }],
      });
      expect(await otherNode.bridge.joinLobby((await otherAccount.createForeignLobby({})))).toMatchObject({ ok: false, error: 'not-dynawarrior' });

      // Rich Presence
      const bridge = hostNode.bridge;
      expect(await bridge.setRichPresence(steamPresenceLobby(2, 4, hosted.lobbyId))).toEqual({ ok: true });
      expect(hostAccount.user.presence).toEqual({
        status: 'In lobby 2/4', steam_display: '#DW_Lobby', players: '2', max: '4', steam_player_group: hosted.lobbyId, steam_player_group_size: '2',
      });
      expect(await bridge.setRichPresence(steamPresenceGame(143, 'Executive Board'))).toEqual({ ok: true });
      expect(hostAccount.user.presence).toEqual({ status: 'Day 143 — Executive Board', steam_display: '#DW_Playing', day: '143', corp: 'Executive Board' });
      for (const bad of [[], 'text', { 'bad key': 'x' }, { status: 5 }, { status: 'x'.repeat(257) }, Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`k${i}`, 'v']))]) {
        expect(hostNode.service.setRichPresence(bad), JSON.stringify(bad).slice(0, 40)).toMatchObject({ ok: false, error: 'bad-argument' });
      }
      expect(await bridge.setRichPresence(null)).toEqual({ ok: true });
      expect(hostAccount.user.presence).toEqual({});

      // Errungenschaften und Statistiken
      expect(await bridge.unlockAchievement('first_dominion')).toEqual({ ok: true, unlocked: true, already: false });
      expect(await bridge.unlockAchievement('first_dominion')).toEqual({ ok: true, unlocked: true, already: true });
      expect(await bridge.hasAchievement('first_dominion')).toEqual({ ok: true, unlocked: true });
      // In Steamworks (noch) nicht angelegt: kein Fehler, aber auch nichts freigeschaltet.
      expect(await bridge.unlockAchievement('speed_220')).toEqual({ ok: true, unlocked: false, already: false });
      expect(await unlockSteamAchievement('speed_220', bridge)).toBe(false);
      for (const bad of ['', 'mit leerzeichen', 'x'.repeat(129), 5, null, { toString: () => 'first_dominion' }]) {
        expect(hostNode.service.unlockAchievement(bad)).toMatchObject({ ok: false, error: 'bad-argument' });
      }
      expect(await bridge.setStat('wins', 3)).toEqual({ ok: true, stored: true });
      expect(await bridge.getStat('wins')).toEqual({ ok: true, value: 3 });
      expect(await bridge.setStat('unbekannt', 1)).toEqual({ ok: true, stored: false });
      expect(await bridge.getStat('unbekannt')).toEqual({ ok: true, value: null });
      for (const bad of [1.5, Number.NaN, 2 ** 31, '3']) expect(hostNode.service.setStat('wins', bad)).toMatchObject({ ok: false, error: 'bad-argument' });

      // Cloud
      expect(await bridge.cloud.read('save-1.json')).toEqual({ ok: true, content: null });
      expect(await bridge.cloud.write('save-1.json', '{"day":143}')).toEqual({ ok: true });
      expect(await bridge.cloud.read('save-1.json')).toEqual({ ok: true, content: '{"day":143}' });
      expect(await bridge.cloud.list()).toEqual({ ok: true, files: [{ name: 'save-1.json', size: 11 }] });
      expect(await bridge.cloud.remove('save-1.json')).toEqual({ ok: true });
      expect(await bridge.cloud.list()).toEqual({ ok: true, files: [] });
      for (const bad of ['../save.json', 'C:\\x', 'a/b', '', 'Save.JSON', '.hidden', 'x'.repeat(65)]) {
        expect(hostNode.service.cloudWrite(bad, '{}'), bad).toMatchObject({ ok: false, error: 'bad-argument' });
      }
      expect(hostNode.service.cloudWrite('ok.json', 5)).toMatchObject({ ok: false, error: 'bad-argument' });
      hostAccount.user.cloudEnabled = false;
      expect(await bridge.cloud.write('save-1.json', '{}')).toMatchObject({ ok: false, error: 'cloud-disabled' });
      expect((await bridge.status()).cloud).toEqual({ account: false, app: false });

      // Ungültige Argumente an den Lobby-Funktionen
      for (const bad of [null, {}, { build: 'mit leerzeichen' }, { build: BUILD, type: 'invisible' }, { build: BUILD, type: 'constructor' }, { build: BUILD, maxPlayers: 9 }, { build: BUILD, maxPlayers: 1 }]) {
        expect(await otherNode.service.createLobby(bad), JSON.stringify(bad)).toMatchObject({ ok: false, error: 'bad-argument' });
      }
      for (const bad of [5, '', 'abc', '12 34', null, 109775240000000001n]) {
        expect(await otherNode.service.joinLobby(bad)).toMatchObject({ ok: false, error: 'bad-argument' });
      }
      // Nachrichten an einen Kanal, den es nicht gibt, oder mit falschem Inhalt: still verworfen.
      expect(hostNode.service.send(999, '{"t":"leave"}')).toBe(false);
      expect(hostNode.service.send(1, 5)).toBe(false);
      expect(hostNode.service.send(1, 'x'.repeat(262145))).toBe(false);
      expect(hosted.lobby.view.status).toBe('lobby');
    } finally {
      await hostNode.dispose();
      await otherNode.dispose();
    }
  }, 30000);
});
