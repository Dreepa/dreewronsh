'use strict';
// Die Hosting-Sitzung des Desktop-Programms: EIN Relay-Kern (desktop/relay.cjs), an den
// mehrere Zugänge angeschlossen sein können – der WebSocket-Server (Beitritt per Adresse)
// und/oder Steam (desktop/steam.cjs). Beide Wege führen in dieselbe Lobby; der Kern
// verteilt alle Nachrichten in einer einzigen Reihenfolge.
// Kein Electron hier, damit Tests das Modul direkt laden können.

/**
 * @param {{ relay: typeof import('./relay.cjs'), log?: (line: string) => void }} deps
 */
function createHostSession(deps) {
  const relay = deps.relay;
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  /** @type {{ core: any, hostKey: string, ws: any, port: number | null } | null} */
  let session = null;
  /** @type {Promise<object> | null} */
  let wsStarting = null;
  /** Läuft noch ein Beenden (der alte Zugang gibt seinen Port erst frei, wenn er ganz zu ist)? */
  let stopping = null;
  const stopListeners = new Set();
  const changeListeners = new Set();

  function notify(listeners) {
    for (const fn of [...listeners]) {
      try {
        fn();
      } catch (err) {
        log(`host session listener failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /**
   * Liefert den laufenden Kern oder legt einen an. `maxPlayers` und `build` wirken nur beim
   * Anlegen. `created` sagt dem Aufrufer, ob er bei einem Fehlschlag wieder aufräumen muss.
   */
  function ensureCore(options = {}) {
    if (session) return { core: session.core, hostKey: session.hostKey, created: false };
    const hostKey = relay.newToken();
    const core = relay.createRelayCore({
      hostKey,
      maxPlayers: options.maxPlayers,
      build: typeof options.build === 'string' ? options.build : null,
      log,
      onChange: () => notify(changeListeners),
    });
    core.open();
    session = { core, hostKey, ws: null, port: null };
    return { core, hostKey, created: true };
  }

  async function startWebSocketNow(port, listen = {}) {
    // Ein Zugang, der gerade schließt, hält seinen Port noch: erst abwarten, dann neu öffnen.
    while (stopping) await stopping;
    if (session && session.ws) {
      return { ok: true, port: session.port, hostKey: session.hostKey, addresses: relay.lanAddresses() };
    }
    const chosen = port === undefined || port === null ? relay.DEFAULT_PORT : port;
    const ephemeral = listen.allowEphemeral === true && chosen === 0;
    if (!ephemeral && (!Number.isInteger(chosen) || chosen < 1024 || chosen > 65535)) {
      return { ok: false, error: 'invalid-port', message: 'The port must be a whole number between 1024 and 65535.' };
    }
    const { core, hostKey, created } = ensureCore();
    const mine = session;
    const listener = relay.createWebSocketListener(core, { port: chosen, host: listen.host });
    try {
      const { port: actual } = await listener.start();
      if (session !== mine) {
        // Während des Starts wurde das Hosten beendet.
        await listener.stop().catch(() => {});
        return { ok: false, error: 'failed', message: 'Hosting was stopped.' };
      }
      mine.ws = listener;
      mine.port = actual;
      return { ok: true, port: actual, hostKey, addresses: relay.lanAddresses() };
    } catch (err) {
      // Nur aufräumen, was dieser Aufruf selbst angelegt hat: Eine laufende Steam-Lobby bleibt.
      if (created && session === mine) await stop('host-left');
      const inUse = err && err.code === 'EADDRINUSE';
      return { ok: false, error: inUse ? 'port-in-use' : 'failed', message: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Öffnet den WebSocket-Zugang. Zwei überlappende Aufrufe ergeben nie zwei Server.
   * `listen` ist für Tests: `{ host, allowEphemeral }` (Port 0 = freier Port).
   */
  function startWebSocket(port, listen) {
    wsStarting ??= startWebSocketNow(port, listen).finally(() => {
      wsStarting = null;
    });
    return wsStarting;
  }

  /**
   * Beendet das Hosten vollständig: alle Zugänge, alle Verbindungen, die Lobby. Löst erst auf,
   * wenn auch der WebSocket-Zugang geschlossen und sein Port wieder frei ist – auch für einen
   * zweiten Aufrufer, der während des Beendens dazukommt.
   */
  function stop(reason = 'host-left') {
    const current = session;
    session = null;
    if (!current) return stopping ?? Promise.resolve();
    // Erst der Kern (verabschiedet alle über die noch offenen Zugänge), dann die Zugänge.
    current.core.shutdown(reason);
    notify(stopListeners);
    const earlier = stopping;
    const done = (async () => {
      if (earlier) await earlier;
      if (current.ws) await current.ws.stop(reason).catch(() => {});
      log('hosting stopped');
    })().finally(() => {
      if (stopping === done) stopping = null;
    });
    stopping = done;
    return done;
  }

  function status() {
    const addresses = relay.lanAddresses();
    if (!session) return { running: false, port: null, phase: null, players: 0, connected: 0, addresses };
    const s = session.core.status();
    return { running: s.running, port: session.port, phase: s.phase, players: s.players, connected: s.connected, addresses };
  }

  return {
    ensureCore,
    startWebSocket,
    stop,
    status,
    /** Der laufende Kern oder `null`. */
    get core() {
      return session ? session.core : null;
    },
    get hostKey() {
      return session ? session.hostKey : null;
    },
    /** Aufgerufen, nachdem der Kern beendet wurde (Zugänge schließen sich daraufhin selbst). */
    onStop(fn) {
      stopListeners.add(fn);
      return () => stopListeners.delete(fn);
    },
    /** Aufgerufen bei jeder Änderung der Lobby (Spielerzahl, Phase). */
    onChange(fn) {
      changeListeners.add(fn);
      return () => changeListeners.delete(fn);
    },
  };
}

module.exports = { createHostSession };
