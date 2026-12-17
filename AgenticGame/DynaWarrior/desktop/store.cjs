'use strict';
// Durable settings and saves for the desktop build.
//
// Chromium writes localStorage lazily: a value set a few seconds before the process is killed
// can be gone at the next start. The game therefore mirrors everything it persists (save and save
// slots, profile, settings, language, last setup, multiplayer name/address, seat ticket) into JSON files
// under <userData>/store. Each write goes to a temporary file first and is renamed over the
// old one, so a file is always either the previous or the new version - never half of one.
//
// The renderer talks to this through desktop/preload.cjs (window.dwDesktop.store) and
// src/storage.ts. No Electron in here, so tests can load the module directly.

const nodeFs = require('node:fs');
const path = require('node:path');

const FORMAT = 1;
const SMALL = 256 * 1024;
const SAVE_MAX = 16 * 1024 * 1024;

/** Everything the game may persist: key -> file and size limit (characters). Mirrors STORAGE_KEYS in src/storage.ts. */
const KEYS = Object.freeze({
  'dynawarrior.save': { file: 'save.json', max: SAVE_MAX },
  'dynawarrior.setup': { file: 'setup.json', max: SMALL },
  'dynawarrior.profile': { file: 'profile.json', max: 4 * 1024 * 1024 },
  'dynawarrior.lang': { file: 'language.json', max: 64 },
  'dynawarrior.mp': { file: 'multiplayer.json', max: SMALL },
  'dynawarrior.mp.resume': { file: 'multiplayer-seat.json', max: SMALL },
  'dynawarrior.settings': { file: 'settings.json', max: SMALL },
  'dynawarrior.runs': { file: 'runs.json', max: SMALL },
  'dynawarrior.slot.quick': { file: 'slot-quick.json', max: SAVE_MAX },
  'dynawarrior.slot.a': { file: 'slot-a.json', max: SAVE_MAX },
  'dynawarrior.slot.b': { file: 'slot-b.json', max: SAVE_MAX },
  'dynawarrior.slot.c': { file: 'slot-c.json', max: SAVE_MAX },
  'dynawarrior.slot.d': { file: 'slot-d.json', max: SAVE_MAX },
  'dynawarrior.slot.e': { file: 'slot-e.json', max: SAVE_MAX },
  'dynawarrior.slot.f': { file: 'slot-f.json', max: SAVE_MAX },
  'dynawarrior.slot.g': { file: 'slot-g.json', max: SAVE_MAX },
  'dynawarrior.slot.h': { file: 'slot-h.json', max: SAVE_MAX },
});

function isKey(key) {
  return typeof key === 'string' && Object.hasOwn(KEYS, key);
}

/**
 * @param {{ dir: string, fs?: typeof import('node:fs'), log?: (line: string) => void }} options
 */
function createStore(options) {
  const fs = options.fs ?? nodeFs;
  const dir = options.dir;
  const log = typeof options.log === 'function' ? options.log : () => {};
  /** @type {Map<string, string>} */
  const cache = new Map();
  /** Keys whose file is behind the cache. */
  const dirty = new Set();
  /** @type {Promise<void> | null} */
  let pumping = null;
  /** The key the background writer is working on right now. */
  let inflight = null;
  let serial = 0;

  const fileOf = (key) => path.join(dir, KEYS[key].file);

  function readFile(key) {
    let text;
    try {
      text = fs.readFileSync(fileOf(key), 'utf8');
    } catch {
      return null; // not there yet
    }
    try {
      const raw = JSON.parse(text);
      if (typeof raw !== 'object' || raw === null || raw.key !== key || typeof raw.value !== 'string') throw new Error('unexpected content');
      if (raw.value.length > KEYS[key].max) throw new Error('too large');
      return raw.value;
    } catch (err) {
      log(`ignoring unreadable ${KEYS[key].file}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  /**
   * Removes helper files a previous run left behind (process ended between writing and renaming).
   * They are never read; the real file next to them is always complete.
   */
  function sweep() {
    const known = new Set(Object.values(KEYS).map((k) => k.file));
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      return; // no folder yet
    }
    for (const name of names) {
      const m = /^(.+\.json)\.\d+\.\d+\.tmp$/.exec(name);
      if (!m || !known.has(m[1])) continue;
      try {
        fs.rmSync(path.join(dir, name), { force: true });
      } catch {
        /* still held by a scanner: next start */
      }
    }
  }

  /** Reads every file once. Call before the first window opens. */
  function load() {
    cache.clear();
    sweep();
    for (const key of Object.keys(KEYS)) {
      const value = readFile(key);
      if (value !== null) cache.set(key, value);
    }
    return all();
  }

  /** Everything known right now, as a plain object. */
  function all() {
    return Object.fromEntries(cache);
  }

  const envelope = (key, value) => JSON.stringify({ v: FORMAT, key, value });

  async function writeNow(key) {
    const file = fileOf(key);
    const value = cache.get(key);
    if (value === undefined) {
      await fs.promises.rm(file, { force: true });
      return;
    }
    const tmp = `${file}.${process.pid}.${++serial}.tmp`;
    await fs.promises.mkdir(dir, { recursive: true });
    const handle = await fs.promises.open(tmp, 'w');
    try {
      await handle.writeFile(envelope(key, value), 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await renameOver(tmp, file);
    } catch (err) {
      await fs.promises.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }

  /** Windows refuses the rename for a moment while a scanner holds the old file: try a few times. */
  async function renameOver(tmp, file) {
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.promises.rename(tmp, file);
        return;
      } catch (err) {
        const busy = err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES');
        if (!busy || attempt >= 5) throw err;
        await new Promise((resolve) => setTimeout(resolve, 40 * (attempt + 1)));
      }
    }
  }

  function pump() {
    pumping ??= (async () => {
      while (dirty.size > 0) {
        const key = dirty.values().next().value;
        // Cleared before writing: a value set meanwhile marks the key dirty again.
        dirty.delete(key);
        inflight = key;
        try {
          await writeNow(key);
        } catch (err) {
          log(`could not write ${KEYS[key].file}: ${err instanceof Error ? err.message : String(err)}`);
        }
        inflight = null;
      }
    })().finally(() => {
      pumping = null;
    });
    return pumping;
  }

  /**
   * Stores a value (null removes it). Returns false for an unknown key or an unusable value;
   * nothing is written then. The file follows in the background; flush() waits for it.
   */
  function set(key, value) {
    if (!isKey(key)) return false;
    if (value === null || value === undefined) {
      if (!cache.has(key)) return true;
      cache.delete(key);
    } else {
      if (typeof value !== 'string' || value.length > KEYS[key].max) return false;
      if (cache.get(key) === value) return true;
      cache.set(key, value);
    }
    dirty.add(key);
    void pump();
    return true;
  }

  /** Resolves once every value set so far is on disk. */
  async function flush() {
    while (pumping || dirty.size > 0) await pump();
  }

  /** For the last moment before the process ends: writes what is still pending, synchronously. */
  function flushSync() {
    const pending = new Set(dirty);
    dirty.clear();
    if (inflight !== null) {
      // The background write may land after ours with an older value: have it written once more.
      pending.add(inflight);
      dirty.add(inflight);
    }
    for (const key of pending) {
      const file = fileOf(key);
      try {
        const value = cache.get(key);
        if (value === undefined) {
          fs.rmSync(file, { force: true });
          continue;
        }
        const tmp = `${file}.${process.pid}.${++serial}.tmp`;
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(tmp, envelope(key, value), 'utf8');
        fs.renameSync(tmp, file);
      } catch (err) {
        log(`could not write ${KEYS[key].file}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  return { load, all, set, flush, flushSync, dir };
}

module.exports = { createStore, KEYS, isKey };
