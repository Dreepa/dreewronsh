/**
 * Dauerhafte Ablage: das Speichermodul des Spielfensters (src/storage.ts) und der Dateispeicher
 * des Desktop-Programms (desktop/store.cjs), einzeln und zusammen – einschließlich des Falls,
 * um den es geht: Das Programm wird kurz nach dem Schreiben hart beendet.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createStorage, STORAGE_KEYS, type DesktopStore, type LocalStore } from '../src/storage';
import { fileOf, openStore, STORE_KEYS, tempDir, type TempDir } from './storeHarness.mjs';

class MemoryStore implements LocalStore {
  data = new Map<string, string>();
  broken = false;
  getItem(key: string): string | null {
    if (this.broken) throw new Error('gesperrt');
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    if (this.broken) throw new Error('voll');
    this.data.set(key, value);
  }
  removeItem(key: string): void {
    if (this.broken) throw new Error('gesperrt');
    this.data.delete(key);
  }
}

/** Die Brücke, wie das Fenster sie sieht: Stand beim Laden und ein set, das später ankommt. */
function fakeDesktop(initial: Record<string, string> = {}): DesktopStore & { calls: [string, string | null][] } {
  const calls: [string, string | null][] = [];
  return { initial, calls, set: (key, value) => (calls.push([key, value]), Promise.resolve({ ok: true })) };
}

const dirs: TempDir[] = [];
function newDir(): TempDir {
  const d = tempDir();
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) d.remove();
});

describe('Speichermodul des Fensters', () => {
  it('liest und schreibt im Browser schlicht localStorage', () => {
    const local = new MemoryStore();
    local.data.set(STORAGE_KEYS.lang, 'de');
    const storage = createStorage(local, null);
    expect(storage.get(STORAGE_KEYS.lang)).toBe('de');
    expect(storage.get(STORAGE_KEYS.save)).toBeNull();
    expect(storage.set(STORAGE_KEYS.lang, 'en')).toBe(true);
    expect(local.data.get(STORAGE_KEYS.lang)).toBe('en');
    expect(storage.setJson(STORAGE_KEYS.mp, { name: 'Ada', port: '47800' })).toBe(true);
    expect(storage.getObject(STORAGE_KEYS.mp)).toEqual({ name: 'Ada', port: '47800' });
    storage.remove(STORAGE_KEYS.mp);
    expect(local.data.has(STORAGE_KEYS.mp)).toBe(false);
    expect(storage.getObject(STORAGE_KEYS.mp)).toBeNull();
    expect(storage.setJson(STORAGE_KEYS.mpResume, null)).toBe(true);
  });

  it('kommt ohne jeden Speicher aus und wirft nie', () => {
    const none = createStorage(null, null);
    expect(none.get(STORAGE_KEYS.save)).toBeNull();
    expect(none.set(STORAGE_KEYS.lang, 'de')).toBe(false);
    // Für diese Sitzung gilt der Wert trotzdem.
    expect(none.get(STORAGE_KEYS.lang)).toBe('de');
    const local = new MemoryStore();
    local.broken = true;
    const broken = createStorage(local, null);
    expect(broken.get(STORAGE_KEYS.lang)).toBeNull();
    expect(broken.set(STORAGE_KEYS.lang, 'de')).toBe(false);
    expect(() => broken.remove(STORAGE_KEYS.lang)).not.toThrow();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(broken.setJson(STORAGE_KEYS.setup, cyclic)).toBe(false);
  });

  it('liest nur JSON-Objekte als Objekt', () => {
    const local = new MemoryStore();
    const storage = createStorage(local, null);
    for (const text of ['', 'nonsense', '[1,2]', '"text"', '42', 'null']) {
      local.data.set(STORAGE_KEYS.setup, text);
      expect(createStorage(local, null).getObject(STORAGE_KEYS.setup), text).toBeNull();
    }
    expect(storage.getObject(STORAGE_KEYS.setup)).toBeNull();
  });

  it('nimmt im Desktop-Programm die Datei vor localStorage und schreibt in beide', () => {
    const local = new MemoryStore();
    local.data.set(STORAGE_KEYS.lang, 'en'); // veraltet: Chromium hat den letzten Wechsel nie geschrieben
    local.data.set(STORAGE_KEYS.mp, '{"name":"Alt"}'); // aus der Zeit vor den Dateien
    const desktop = fakeDesktop({ [STORAGE_KEYS.lang]: 'de' });
    const storage = createStorage(local, desktop);
    expect(storage.get(STORAGE_KEYS.lang)).toBe('de');
    expect(desktop.calls).toEqual([]);
    // Was nur in localStorage liegt, wird einmal in die Datei nachgetragen.
    expect(storage.getObject(STORAGE_KEYS.mp)).toEqual({ name: 'Alt' });
    expect(storage.getObject(STORAGE_KEYS.mp)).toEqual({ name: 'Alt' });
    expect(desktop.calls).toEqual([[STORAGE_KEYS.mp, '{"name":"Alt"}']]);
    storage.set(STORAGE_KEYS.save, '{"v":4}');
    storage.remove(STORAGE_KEYS.mp);
    expect(desktop.calls.slice(1)).toEqual([[STORAGE_KEYS.save, '{"v":4}'], [STORAGE_KEYS.mp, null]]);
    expect(local.data.get(STORAGE_KEYS.save)).toBe('{"v":4}');
    expect(storage.get(STORAGE_KEYS.mp)).toBeNull();
  });

  it('behält den Wert, wenn localStorage voll ist oder die Brücke ablehnt', async () => {
    const local = new MemoryStore();
    local.broken = true;
    const desktop = fakeDesktop();
    expect(createStorage(local, desktop).set(STORAGE_KEYS.save, 'x')).toBe(true);
    expect(desktop.calls).toEqual([[STORAGE_KEYS.save, 'x']]);
    const rejecting: DesktopStore = { initial: {}, set: () => Promise.reject(new Error('unknown storage key')) };
    const storage = createStorage(new MemoryStore(), rejecting);
    expect(storage.set(STORAGE_KEYS.save, 'y')).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 5)); // keine unbehandelte Ablehnung
    const throwing: DesktopStore = { initial: {}, set: () => { throw new TypeError('bad'); } };
    expect(createStorage(null, throwing).set(STORAGE_KEYS.save, 'z')).toBe(false);
  });
});

describe('Dateispeicher des Desktop-Programms', () => {
  it('führt dieselben Schlüssel wie das Fenster', () => {
    expect([...STORE_KEYS].sort()).toEqual(Object.values(STORAGE_KEYS).sort());
    expect(new Set(STORE_KEYS.map(fileOf)).size).toBe(STORE_KEYS.length);
  });

  it('schreibt jede Änderung als eigene Datei und liest sie nach einem Neustart', async () => {
    const tmp = newDir();
    const { store } = openStore(tmp.dir);
    expect(store.load()).toEqual({});
    const save = JSON.stringify({ v: 4, recorded: false, state: { day: 7, text: 'Anführung " und \\ und ü' } });
    expect(store.set(STORAGE_KEYS.save, save)).toBe(true);
    expect(store.set(STORAGE_KEYS.lang, 'de')).toBe(true);
    expect(store.all()).toEqual({ [STORAGE_KEYS.save]: save, [STORAGE_KEYS.lang]: 'de' });
    await store.flush();
    expect(tmp.list()).toEqual(['language.json', 'save.json']);
    expect(JSON.parse(tmp.read('language.json'))).toEqual({ v: 1, key: STORAGE_KEYS.lang, value: 'de' });

    const again = openStore(tmp.dir).store;
    expect(again.load()).toEqual({ [STORAGE_KEYS.save]: save, [STORAGE_KEYS.lang]: 'de' });
    expect(again.set(STORAGE_KEYS.lang, null)).toBe(true);
    await again.flush();
    expect(tmp.list()).toEqual(['save.json']);
    expect(openStore(tmp.dir).store.load()).toEqual({ [STORAGE_KEYS.save]: save });
  });

  it('lehnt fremde Schlüssel und unbrauchbare Werte ab, ohne etwas zu schreiben', async () => {
    const tmp = newDir();
    const { store } = openStore(tmp.dir);
    store.load();
    for (const key of ['other', '../../evil', '__proto__', 'constructor', '', 7, null, undefined, {}]) expect(store.set(key, 'x'), String(key)).toBe(false);
    for (const value of [7, {}, [], true, 'x'.repeat(65)]) expect(store.set(STORAGE_KEYS.lang, value), String(value)).toBe(false);
    await store.flush();
    expect(tmp.list()).toEqual([]);
    expect(store.all()).toEqual({});
  });

  it('übersteht ein hartes Ende mitten im Schreiben: alte oder neue Fassung, nie eine halbe', async () => {
    const tmp = newDir();
    const first = openStore(tmp.dir).store;
    first.load();
    first.set(STORAGE_KEYS.save, 'alt');
    await first.flush();
    // Der Prozess stirbt, während die Hilfsdatei erst halb geschrieben ist: Die Hauptdatei ist unberührt.
    tmp.write('save.json.4711.1.tmp', '{"v":1,"key":"dynawarrior.save","val');
    expect(openStore(tmp.dir).store.load()).toEqual({ [STORAGE_KEYS.save]: 'alt' });
    // Viele Änderungen kurz hintereinander: Geschrieben wird am Ende die letzte, Hilfsdateien bleiben keine zurück.
    const store = openStore(tmp.dir).store;
    store.load();
    for (let i = 0; i < 50; i++) store.set(STORAGE_KEYS.save, `stand-${i}`);
    await store.flush();
    expect(openStore(tmp.dir).store.load()[STORAGE_KEYS.save]).toBe('stand-49');
    expect(tmp.list().filter((name) => name.startsWith('save.json.') && !name.includes('4711'))).toEqual([]);
    // Ein Wert, der beim Beenden noch aussteht, geht synchron hinaus.
    store.set(STORAGE_KEYS.lang, 'de');
    store.flushSync();
    expect(openStore(tmp.dir).store.load()[STORAGE_KEYS.lang]).toBe('de');
    await store.flush();
  });

  it('ignoriert kaputte und fremde Dateien und versucht ein gesperrtes Umbenennen erneut', async () => {
    const tmp = newDir();
    tmp.write('language.json', '{"v":1,"key":"dynawarrior.lang","value":"de"');
    tmp.write('multiplayer.json', JSON.stringify({ v: 1, key: 'dynawarrior.save', value: 'falscher Schlüssel' }));
    tmp.write('setup.json', JSON.stringify({ v: 1, key: STORAGE_KEYS.setup, value: 42 }));
    tmp.write('profile.json', JSON.stringify({ v: 1, key: STORAGE_KEYS.profile, value: '{"points":3}' }));
    const { store, logs } = openStore(tmp.dir);
    expect(store.load()).toEqual({ [STORAGE_KEYS.profile]: '{"points":3}' });
    expect(logs.length).toBe(3);

    const busy = openStore(tmp.dir, { failRename: 2 });
    busy.store.load();
    busy.store.set(STORAGE_KEYS.lang, 'en');
    await busy.store.flush();
    expect(busy.logs.filter((line) => line.includes('could not write'))).toEqual([]);
    expect(openStore(tmp.dir).store.load()[STORAGE_KEYS.lang]).toBe('en');
  });

  it('trägt Sprache und Spielstand durch Fenster, Brücke und Datei bis zum nächsten Start', async () => {
    const tmp = newDir();
    const main = openStore(tmp.dir).store;
    // Erster Start: nichts da. Die Brücke reicht set an den Hauptprozess weiter.
    const bridge = (store: typeof main): DesktopStore => ({ initial: store.load(), set: (key, value) => store.set(key, value) });
    const first = createStorage(new MemoryStore(), bridge(main));
    expect(first.get(STORAGE_KEYS.lang)).toBeNull();
    first.set(STORAGE_KEYS.lang, 'de');
    first.setJson(STORAGE_KEYS.save, { v: 4, recorded: false, state: { day: 12 } });
    await main.flush();
    // Hartes Ende: localStorage des Fensters ist verloren, nur die Dateien bleiben.
    const second = createStorage(new MemoryStore(), bridge(openStore(tmp.dir).store));
    expect(second.get(STORAGE_KEYS.lang)).toBe('de');
    expect(second.getObject(STORAGE_KEYS.save)).toEqual({ v: 4, recorded: false, state: { day: 12 } });
  });
});
