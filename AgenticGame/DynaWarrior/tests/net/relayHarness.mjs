// Startet das echte Relay (desktop/relay.cjs) für Tests. Bewusst JavaScript: Der Test
// selbst kommt so ohne Node-Typen aus, die sich mit den DOM-Typen des Spiels beißen würden.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const relayPath = fileURLToPath(new URL('../../desktop/relay.cjs', import.meta.url));
const relayModule = require(relayPath);

export const relayConstants = {
  PROTOCOL_VERSION: relayModule.PROTOCOL_VERSION,
  DEFAULT_PORT: relayModule.DEFAULT_PORT,
  MAX_PLAYERS: relayModule.MAX_PLAYERS,
  SPEED_MIN: relayModule.SPEED_MIN,
  SPEED_MAX: relayModule.SPEED_MAX,
  LIMITS: { ...relayModule.LIMITS },
};

export async function startRelay(options = {}) {
  const relay = relayModule.createRelay({ port: 0, host: '127.0.0.1', ...options });
  const { port } = await relay.start();
  return {
    port,
    url: `ws://127.0.0.1:${port}`,
    stop: (reason) => relay.stop(reason),
    status: () => relay.status(),
  };
}

export function lanAddresses() {
  return relayModule.lanAddresses();
}

/** Startet `node desktop/relay.cjs <args>` und liefert Ausgabe und Exit-Code, sobald der Prozess endet. */
export function runRelayCli(args, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [relayPath, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}
