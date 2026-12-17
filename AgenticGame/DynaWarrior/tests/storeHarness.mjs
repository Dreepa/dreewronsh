// Lädt den Dateispeicher des Desktop-Programms (desktop/store.cjs) für Tests und stellt ein
// Wegwerfverzeichnis bereit. Bewusst JavaScript: Der Test selbst kommt so ohne Node-Typen aus.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const storeModule = require(fileURLToPath(new URL('../desktop/store.cjs', import.meta.url)));

export const STORE_KEYS = Object.keys(storeModule.KEYS);

export function fileOf(key) {
  return storeModule.KEYS[key]?.file ?? null;
}

/** Ein leeres Verzeichnis mit Zugriff auf seine Dateien. */
export function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-store-'));
  return {
    dir,
    list: () => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []),
    read: (name) => fs.readFileSync(path.join(dir, name), 'utf8'),
    write: (name, text) => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, name), text);
    },
    remove: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

/** Der Speicher, wie ihn der Hauptprozess anlegt. `failRename`: So viele Umbenennungen scheitern erst mit EPERM. */
export function openStore(dir, options = {}) {
  const logs = [];
  let failures = options.failRename ?? 0;
  const patched = failures > 0
    ? {
        ...fs,
        promises: {
          ...fs.promises,
          rename: async (from, to) => {
            if (failures-- > 0) throw Object.assign(new Error('busy'), { code: 'EPERM' });
            return fs.promises.rename(from, to);
          },
        },
      }
    : fs;
  const store = storeModule.createStore({ dir, fs: patched, log: (line) => logs.push(line) });
  return { store, logs };
}
