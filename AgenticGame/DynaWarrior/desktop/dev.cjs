'use strict';
// Dev runner: starts the Vite dev server on port 5173 and opens it in Electron (DW_DEV=1).
// Used by `npm run desktop:dev`. Not part of the packaged app.
//
// `npm run desktop:dev2` (flag --second) opens a second window with its own profile that
// uses the dev server of the first one, e.g. to try multiplayer host + guest on one PC.

const { spawn } = require('node:child_process');
const path = require('node:path');

const PORT = 5173;
const SECOND = process.argv.includes('--second');

(async () => {
  let server = null;
  if (!SECOND) {
    const { createServer } = await import('vite');
    server = await createServer({
      root: path.join(__dirname, '..'),
      server: { port: PORT, strictPort: true, host: 'localhost' },
    });
    await server.listen();
    server.printUrls();
  }

  // In plain Node, require('electron') resolves to the path of the Electron binary.
  const electronBinary = require('electron');
  const args = process.argv.slice(2).filter((arg) => arg !== '--second');
  const env = { ...process.env, DW_DEV: '1', DW_DEV_URL: `http://localhost:${PORT}` };
  if (SECOND) env.DW_PROFILE = 'dev2';
  const child = spawn(electronBinary, [path.join(__dirname, '..'), ...args], { stdio: 'inherit', env });

  const shutdown = async (code) => {
    if (server) await server.close().catch(() => {});
    process.exit(code ?? 0);
  };
  child.on('exit', (code) => void shutdown(code));
  process.on('SIGINT', () => child.kill());
  process.on('SIGTERM', () => child.kill());
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
