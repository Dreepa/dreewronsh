/**
 * Einstellungen (src/settings.ts), Tastenbelegung, Speicherplätze (src/saves.ts) und die kleinen
 * Rechenstücke der Steuerung (Mausrad, Randscrollen, Bildratengrenze).
 */
import { describe, expect, it } from 'vitest';
import { wheelFactor } from '../src/engine/input';
import { frameDue } from '../src/engine/loop';
import { edgeDirection } from '../src/engine/mapKeys';
import { Camera } from '../src/engine/camera';
import { chapterById, chapterSetup } from '../src/game/campaign';
import { createGame, SAVE_VERSION, tickDay } from '../src/game/sim';
import {
  cleanName, createSaves, isPlayableState, loadBlock, MANUAL_SLOTS, NAME_MAX, newRunId, parseSlot, RUNS_MAX, saveBlock, SLOT_IDS, slotLoadBlock,
  type PlayContext,
} from '../src/saves';
import {
  ACTIONS, actionOf, bindKey, DEFAULT_KEYS, defaultKeys, defaultSettings, effectiveUiScale, isBindable, mergeForStorage, migrateSettings,
  sanitizeSettings, SETTINGS_VERSION, SettingsStore, volumeGain,
} from '../src/settings';
import { createStorage, STORAGE_KEYS, type LocalStore } from '../src/storage';

class MemoryStore implements LocalStore {
  data = new Map<string, string>();
  broken = false;
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    if (this.broken) throw new Error('voll');
    this.data.set(key, value);
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
}

const stored = (local: MemoryStore): Record<string, any> => JSON.parse(local.data.get(STORAGE_KEYS.settings) ?? 'null');

describe('Einstellungen', () => {
  it('beginnt ohne Speicher und ohne Datei mit den Vorgaben', () => {
    expect(new SettingsStore(null).value).toEqual(defaultSettings());
    expect(new SettingsStore(createStorage(new MemoryStore(), null)).value).toEqual(defaultSettings());
    const d = defaultSettings();
    expect(d.v).toBe(SETTINGS_VERSION);
    expect(d.controls.invertDrag).toBe(false);
    expect(d.controls.invertZoom).toBe(false);
    expect(d.audio.muted).toBe(false);
    expect(d.controls.keys).toEqual(defaultKeys());
  });

  it('legt jede Änderung sofort ab und liest sie beim nächsten Start wieder', () => {
    const local = new MemoryStore();
    const first = new SettingsStore(createStorage(local, null));
    const seen: number[] = [];
    first.subscribe((s, before) => seen.push(s.audio.music, before.audio.music));
    first.update((d) => {
      d.audio.music = 0.25;
      d.controls.invertDrag = true;
      d.controls.invertZoom = true;
      d.display.effects = 'low';
      d.game.autosaveDays = 10;
    });
    expect(seen).toEqual([0.25, 0.7]);
    expect(stored(local).v).toBe(SETTINGS_VERSION);
    expect(stored(local).audio.music).toBe(0.25);
    const second = new SettingsStore(createStorage(local, null));
    expect(second.value.audio.music).toBe(0.25);
    expect(second.value.controls.invertDrag).toBe(true);
    expect(second.value.controls.invertZoom).toBe(true);
    expect(second.value.display.effects).toBe('low');
    expect(second.value.game.autosaveDays).toBe(10);
    // Was nicht angefasst wurde, bleibt Vorgabe.
    expect(second.value.audio.master).toBe(defaultSettings().audio.master);
  });

  it('meldet und schreibt nichts, wenn sich nichts ändert', () => {
    const local = new MemoryStore();
    const store = new SettingsStore(createStorage(local, null));
    let calls = 0;
    store.subscribe(() => calls++);
    store.update(() => undefined);
    store.update((d) => {
      d.audio.master = defaultSettings().audio.master;
    });
    expect(calls).toBe(0);
    expect(local.data.has(STORAGE_KEYS.settings)).toBe(false);
  });

  it('gilt für die Sitzung weiter, wenn der Speicher nichts annimmt', () => {
    const local = new MemoryStore();
    local.broken = true;
    const store = new SettingsStore(createStorage(local, null));
    expect(() => store.update((d) => void (d.audio.muted = true))).not.toThrow();
    expect(store.value.audio.muted).toBe(true);
  });

  it('macht aus kaputtem oder fremdem Inhalt gültige Einstellungen', () => {
    const d = defaultSettings();
    for (const junk of [null, undefined, 42, 'text', [], [1, 2], { audio: 7, display: null, controls: 'x', game: [] }]) {
      expect(sanitizeSettings(junk)).toEqual(d);
    }
    const s = sanitizeSettings({
      v: 1,
      audio: { master: 7, music: -3, sfx: Number.NaN, muted: 'ja', muteInBackground: true },
      display: { uiScale: 9, effects: 'ultra', reduceMotion: 1, fpsLimit: 45 },
      controls: { invertDrag: true, zoomSpeed: 0.01, panSpeed: '2', keys: { pause: ['KeyP', 7], speed1: 'x', nonsense: ['KeyQ', null] } },
      game: { autosaveDays: 3, tipDelay: 500, hints: false },
    });
    expect(s.audio).toEqual({ master: 1, music: 0, sfx: d.audio.sfx, muted: false, muteInBackground: true });
    expect(s.display).toEqual({ uiScale: 1.4, effects: 'high', reduceMotion: false, fpsLimit: 0 });
    expect(s.controls.invertDrag).toBe(true);
    expect(s.controls.zoomSpeed).toBe(0.5);
    expect(s.controls.panSpeed).toBe(1);
    expect(s.controls.keys.pause).toEqual(['KeyP', null]);
    // Eine unbrauchbare Belegung fällt auf die Vorgabe der Aktion zurück, Unbekanntes wird nicht zur Aktion.
    expect(s.controls.keys.speed1).toEqual(DEFAULT_KEYS.speed1);
    expect(Object.keys(s.controls.keys).sort()).toEqual([...ACTIONS].sort());
    expect(s.game).toEqual({ ...d.game, tipDelay: 500, hints: false });
  });

  it('rastet Regler auf ihr Raster', () => {
    const s = sanitizeSettings({ audio: { master: 0.333333 }, display: { uiScale: 1.23 }, controls: { zoomSpeed: 1.26 } });
    expect(s.audio.master).toBe(0.33);
    expect(s.display.uiScale).toBe(1.25);
    expect(s.controls.zoomSpeed).toBe(1.3);
  });

  it('übernimmt eine kaputte Datei, ohne zu werfen', () => {
    const local = new MemoryStore();
    for (const text of ['', '{', 'null', '[1]', '"x"', '{"audio":{"master":"laut"}}']) {
      local.data.set(STORAGE_KEYS.settings, text);
      expect(new SettingsStore(createStorage(local, null)).value).toEqual(defaultSettings());
    }
  });

  it('behält Felder, die erst eine neuere Version kennt, und senkt deren Versionsnummer nicht', () => {
    const local = new MemoryStore();
    local.data.set(
      STORAGE_KEYS.settings,
      JSON.stringify({
        v: SETTINGS_VERSION + 3,
        audio: { master: 0.5, voice: 0.9 },
        controls: { keys: { pause: ['KeyP', null], photoMode: ['KeyO', null] } },
        hdr: { on: true },
      }),
    );
    const store = new SettingsStore(createStorage(local, null));
    expect(store.value.audio.master).toBe(0.5);
    expect(store.value.v).toBe(SETTINGS_VERSION);
    store.update((d) => void (d.audio.music = 0.1));
    const raw = stored(local);
    expect(raw.v).toBe(SETTINGS_VERSION + 3);
    expect(raw.hdr).toEqual({ on: true });
    expect(raw.audio.voice).toBe(0.9);
    expect(raw.audio.music).toBe(0.1);
    expect(raw.controls.keys.photoMode).toEqual(['KeyO', null]);
    expect(raw.controls.keys.pause).toEqual(['KeyP', null]);
  });

  it('hebt ältere Stände Schritt für Schritt auf die aktuelle Version', () => {
    // Ohne Versionsnummer: gilt als aktuell.
    expect(migrateSettings({ audio: { master: 0.4 } })).toEqual({ audio: { master: 0.4 } });
    // Mit Schritten: jeder genau einmal, in Reihenfolge; fehlt einer, wird nur die Nummer gehoben.
    const steps = {
      0: (raw: Record<string, unknown>) => ({ ...raw, audio: { master: raw.volume }, volume: undefined }),
      2: (raw: Record<string, unknown>) => ({ ...raw, trail: `${String(raw.trail ?? '')}c` }),
    };
    const out = migrateSettings({ v: 0, volume: 0.3 }, steps, 3);
    expect(out.v).toBe(3);
    expect(out.audio).toEqual({ master: 0.3 });
    expect(out.trail).toBe('c');
    // Schon aktuell oder neuer: unverändert, dasselbe Objekt.
    const same = { v: 3, x: 1 };
    expect(migrateSettings(same, steps, 3)).toBe(same);
    const newer = { v: 9, x: 1 };
    expect(migrateSettings(newer, steps, 3)).toBe(newer);
    // Das Ergebnis einer Migration läuft durch dieselbe Prüfung wie alles andere.
    expect(sanitizeSettings(migrateSettings({ v: 0, volume: 0.3 }, steps, SETTINGS_VERSION)).audio.master).toBe(0.3);
  });

  it('setzt einen Abschnitt zurück, ohne die anderen anzufassen', () => {
    const store = new SettingsStore(createStorage(new MemoryStore(), null));
    store.update((d) => {
      d.audio.master = 0.2;
      d.controls.invertDrag = true;
      d.controls.keys = bindKey(d.controls.keys, 'pause', 0, 'KeyP').keys;
    });
    store.resetSection('controls');
    expect(store.value.controls).toEqual(defaultSettings().controls);
    expect(store.value.audio.master).toBe(0.2);
    store.update((d) => void (d.controls.invertZoom = true));
    store.update((d) => void (d.controls.keys = bindKey(d.controls.keys, 'pause', 0, 'KeyP').keys));
    store.resetKeys();
    expect(store.value.controls.keys).toEqual(defaultKeys());
    expect(store.value.controls.invertZoom).toBe(true);
  });

  it('schreibt beim Zusammenführen nur gültige Werte über den alten Stand', () => {
    const merged = mergeForStorage(defaultSettings(), { v: 1, audio: { master: 'kaputt', extra: 1 }, other: 5 });
    expect((merged.audio as Record<string, unknown>).master).toBe(defaultSettings().audio.master);
    expect((merged.audio as Record<string, unknown>).extra).toBe(1);
    expect(merged.other).toBe(5);
    expect(sanitizeSettings(merged)).toEqual(defaultSettings());
  });

  it('rechnet Reglerstellungen in Verstärkung und Oberflächengröße in das, was passt', () => {
    expect(volumeGain(0)).toBe(0);
    expect(volumeGain(1)).toBe(1);
    expect(volumeGain(0.5)).toBeCloseTo(0.25);
    expect(volumeGain(Number.NaN)).toBe(0);
    expect(volumeGain(7)).toBe(1);
    // Verkleinern geht immer; vergrößern nur, solange 1280×720 Punkte übrig bleiben.
    expect(effectiveUiScale(0.8, 1280, 720)).toBe(0.8);
    expect(effectiveUiScale(1.4, 1280, 720)).toBe(1);
    expect(effectiveUiScale(1.4, 1600, 900)).toBe(1.25);
    expect(effectiveUiScale(1.2, 1600, 900)).toBe(1.2);
    expect(effectiveUiScale(1.4, 1920, 1080)).toBe(1.4);
    expect(effectiveUiScale(1.4, 2560, 1080)).toBe(1.4);
    expect(effectiveUiScale(1.3, 1500, 2000)).toBe(1.15);
    expect(effectiveUiScale(Number.NaN, 1920, 1080)).toBe(1);
  });
});

describe('Tastenbelegung', () => {
  it('hat in der Vorgabe keine Taste doppelt und nichts Unbelegbares', () => {
    const codes = ACTIONS.flatMap((a) => DEFAULT_KEYS[a].filter((c): c is string => c !== null));
    expect(new Set(codes).size).toBe(codes.length);
    for (const code of codes) expect(isBindable(code), code).toBe(true);
    // Die geforderten Tasten: Pause, Tempo, Schnellspeichern, Schnellladen, Menü – und Scrollen mit WASD und Pfeilen.
    const keys = defaultKeys();
    expect(actionOf(keys, 'Space')).toBe('pause');
    expect(actionOf(keys, 'Digit2')).toBe('speed2');
    expect(actionOf(keys, 'F5')).toBe('quicksave');
    expect(actionOf(keys, 'F9')).toBe('quickload');
    expect(actionOf(keys, 'F10')).toBe('menu');
    expect(actionOf(keys, 'KeyW')).toBe('panUp');
    expect(actionOf(keys, 'ArrowLeft')).toBe('panLeft');
    expect(actionOf(keys, 'KeyQ')).toBeNull();
  });

  it('lässt feste Tasten nicht belegen', () => {
    for (const code of ['Escape', 'Enter', 'Tab', 'F11', 'F12', 'ShiftLeft', 'ControlRight', 'MetaLeft', '', 'x y', '<b>', 42, null]) {
      expect(isBindable(code), String(code)).toBe(false);
    }
    const keys = defaultKeys();
    const res = bindKey(keys, 'pause', 0, 'Escape');
    expect(res.ok).toBe(false);
    expect(res.keys).toBe(keys);
  });

  it('belegt um, nimmt die Taste der bisherigen Aktion weg und meldet sie', () => {
    const keys = defaultKeys();
    const moved = bindKey(keys, 'quicksave', 0, 'F6');
    expect(moved).toMatchObject({ ok: true, taken: null });
    expect(actionOf(moved.keys, 'F6')).toBe('quicksave');
    expect(actionOf(moved.keys, 'F5')).toBeNull();
    // Die Vorlage bleibt unverändert.
    expect(keys.quicksave).toEqual(['F5', null]);
    // F9 gehört dem Schnellladen: Wer es dem Schnellspeichern gibt, nimmt es dort weg.
    const stolen = bindKey(moved.keys, 'quicksave', 1, 'F9');
    expect(stolen.taken).toBe('quickload');
    expect(stolen.keys.quicksave).toEqual(['F6', 'F9']);
    expect(stolen.keys.quickload).toEqual([null, null]);
    // Dieselbe Taste auf den zweiten Platz derselben Aktion: Sie wandert, niemand verliert etwas.
    const shifted = bindKey(keys, 'pause', 1, 'Space');
    expect(shifted.taken).toBeNull();
    expect(shifted.keys.pause).toEqual([null, 'Space']);
    // Leeren.
    expect(bindKey(keys, 'pause', 0, null).keys.pause).toEqual([null, null]);
  });

  it('löst Doppelbelegungen aus einer gespeicherten Datei auf', () => {
    const s = sanitizeSettings({ controls: { keys: { pause: ['KeyX', 'KeyX'], speed1: ['KeyX', 'Digit1'], menu: ['Escape', 'F10'] } } });
    expect(s.controls.keys.pause).toEqual(['KeyX', null]);
    expect(s.controls.keys.speed1).toEqual([null, 'Digit1']);
    expect(s.controls.keys.menu).toEqual([null, 'F10']);
    // Eine Vorgabe, die mit einer gespeicherten Belegung zusammenstößt, weicht der früheren Aktion.
    const clash = sanitizeSettings({ controls: { keys: { pause: ['F5', null] } } });
    expect(clash.controls.keys.pause).toEqual(['F5', null]);
    expect(clash.controls.keys.quicksave).toEqual([null, null]);
  });
});

describe('Steuerung der Karte', () => {
  it('zoomt mit dem Rad nach vorn hinein und invertiert auf Wunsch', () => {
    const normal = { invertZoom: false, zoomSpeed: 1 };
    const inverted = { invertZoom: true, zoomSpeed: 1 };
    expect(wheelFactor(-100, normal)).toBeGreaterThan(1);
    expect(wheelFactor(100, normal)).toBeLessThan(1);
    expect(wheelFactor(-100, inverted)).toBeCloseTo(wheelFactor(100, normal));
    expect(wheelFactor(-100, normal) * wheelFactor(100, normal)).toBeCloseTo(1);
    // Schneller eingestellt heißt mehr Zoom je Raster; ein Ruck am Rad bleibt begrenzt.
    expect(wheelFactor(-100, { invertZoom: false, zoomSpeed: 2 })).toBeCloseTo(wheelFactor(-100, normal) ** 2);
    expect(wheelFactor(-100000, normal)).toBeCloseTo(wheelFactor(-300, normal));
    expect(wheelFactor(0, normal)).toBe(1);
  });

  it('verschiebt die Kamera beim Ziehen gegen die Zugrichtung, invertiert mit ihr', () => {
    const cam = new Camera();
    cam.zoom = 2;
    cam.panScreen(40, -20);
    expect([cam.x, cam.y]).toEqual([-20, 10]);
    cam.panScreen(-40, 20);
    expect([cam.x, cam.y]).toEqual([0, 0]);
  });

  it('erkennt den Fensterrand für das Randscrollen', () => {
    expect(edgeDirection(800, 450, 1600, 900)).toEqual({ x: 0, y: 0 });
    expect(edgeDirection(0, 450, 1600, 900)).toEqual({ x: -1, y: 0 });
    expect(edgeDirection(1599, 2, 1600, 900)).toEqual({ x: 1, y: -1 });
    expect(edgeDirection(800, 899, 1600, 900)).toEqual({ x: 0, y: 1 });
    expect(edgeDirection(7, 7, 1600, 900)).toEqual({ x: 0, y: 0 });
  });

  it('begrenzt die Bildrate, ohne bei gleicher Bildschirmrate Bilder auszulassen', () => {
    expect(frameDue(1, 0)).toBe(true);
    expect(frameDue(16.7, 60)).toBe(true);
    expect(frameDue(16.7, 30)).toBe(false);
    expect(frameDue(33.3, 30)).toBe(true);
    expect(frameDue(6.9, 60)).toBe(false);
  });
});

// ------------------------------------------------------------------ Speicherplätze

function game(days = 3, setup: Parameters<typeof createGame>[2] = {}) {
  const s = createGame(4711, 'normal', setup);
  for (let i = 0; i < days; i++) tickDay(s);
  return s;
}

function freshSaves() {
  const local = new MemoryStore();
  const storage = createStorage(local, null);
  return { local, storage, saves: createSaves(storage) };
}

describe('Speicherplätze', () => {
  it('führt den laufenden Stand, den Schnellspeicher und acht benannte Plätze', () => {
    const { saves } = freshSaves();
    expect(SLOT_IDS).toEqual(['auto', 'quick', ...MANUAL_SLOTS]);
    expect(MANUAL_SLOTS).toHaveLength(8);
    const list = saves.list();
    expect(list.map((s) => s.id)).toEqual([...SLOT_IDS]);
    expect(list.every((s) => s.status === 'empty')).toBe(true);
    expect(list.map((s) => s.kind)).toEqual(['auto', 'quick', ...MANUAL_SLOTS.map(() => 'manual')]);
    expect(saves.load('quick')).toBeNull();
  });

  it('nennt im Kopf das Kampagnenkapitel, auch bei Ständen ohne Kopf', () => {
    const { saves, local } = freshSaves();
    const s = createGame(5, 'normal', chapterSetup(chapterById('c3')!, 1));
    saves.write('quick', { state: s, run: newRunId(), recorded: false });
    expect(saves.info('quick').meta).toMatchObject({ chapter: 'c3', map: 'medi', corp: 'dyna' });
    // Ein Stand fremder Version ohne Kopf: Das Kapitel steht noch im Spielstand.
    const raw = JSON.parse(local.getItem(STORAGE_KEYS.slotQuick)!);
    delete raw.meta;
    raw.v = SAVE_VERSION + 1;
    local.setItem(STORAGE_KEYS.slotA, JSON.stringify(raw));
    expect(saves.info('a')).toMatchObject({ status: 'incompatible', meta: { chapter: 'c3' } });
  });

  it('speichert, beschreibt und lädt einen Stand als eigenes Objekt', () => {
    const { saves, local } = freshSaves();
    const s = game(4, { humans: ['helix'], map: 'world' });
    const run = newRunId();
    expect(saves.write('b', { state: s, run, recorded: false, name: '  Vor dem   Sturm\n ', at: 1_700_000_000_000 })).toBe(true);
    const info = saves.info('b');
    expect(info).toMatchObject({
      id: 'b', kind: 'manual', status: 'ok', name: 'Vor dem Sturm', at: 1_700_000_000_000, version: SAVE_VERSION, run,
      meta: { corp: 'helix', day: s.day, difficulty: 'normal', map: s.map, daily: null, chapter: null, ended: false },
    });
    const file = saves.load('b')!;
    expect(file.state).toEqual(s);
    expect(file.state).not.toBe(s);
    expect(file.run).toBe(run);
    expect(file.recorded).toBe(false);
    // Jeder Ladevorgang liefert ein frisches Objekt: Weiterspielen verändert den abgelegten Stand nicht.
    tickDay(file.state);
    expect(saves.load('b')!.state.day).toBe(s.day);
    // Der Kopf steht vor dem Spielstand.
    const text = local.data.get(STORAGE_KEYS.slotB)!;
    expect(text.indexOf('"meta"')).toBeLessThan(text.indexOf('"state"'));
    // Andere Plätze bleiben leer.
    expect(saves.info('a').status).toBe('empty');
    expect(saves.info('quick').status).toBe('empty');
  });

  it('gibt nur benannten Plätzen einen Namen und stempelt die Zeit selbst', () => {
    const { saves } = freshSaves();
    const s = game(1);
    const before = Date.now();
    saves.write('quick', { state: s, run: 'r1', recorded: false, name: 'egal' });
    saves.write('auto', { state: s, run: 'r1', recorded: false, name: 'egal' });
    expect(saves.info('quick').name).toBe('');
    expect(saves.info('auto').name).toBe('');
    expect(saves.info('quick').at).toBeGreaterThanOrEqual(before);
    expect(cleanName('x'.repeat(200))).toHaveLength(NAME_MAX);
    expect(cleanName(' a\u0000b\tc ')).toBe('a b c');
    expect(cleanName(42)).toBe('');
  });

  it('löscht einen Platz und meldet ihn danach als leer', () => {
    const { saves, local } = freshSaves();
    saves.write('c', { state: game(1), run: 'r', recorded: false, name: 'x' });
    expect(saves.info('c').status).toBe('ok');
    saves.remove('c');
    expect(saves.info('c').status).toBe('empty');
    expect(local.data.has(STORAGE_KEYS.slotC)).toBe(false);
    expect(saves.load('c')).toBeNull();
    expect(() => saves.remove('c')).not.toThrow();
  });

  it('zeigt Stände anderer Versionen als inkompatibel, mit dem, was der Kopf hergibt', () => {
    const { saves, local } = freshSaves();
    const s = game(6, { humans: ['ostrava'] });
    saves.write('a', { state: s, run: 'alt', recorded: false, name: 'Alt' });
    const file = JSON.parse(local.data.get(STORAGE_KEYS.slotA)!);
    // Eine ältere Version, deren Spielstand ganz anders aussieht.
    local.data.set(STORAGE_KEYS.slotA, JSON.stringify({ ...file, v: SAVE_VERSION - 1, state: { version: SAVE_VERSION - 1, sektoren: 'anders' } }));
    const fresh = createSaves(createStorage(local, null));
    expect(fresh.info('a')).toMatchObject({ status: 'incompatible', version: SAVE_VERSION - 1, name: 'Alt', meta: { corp: 'ostrava', day: s.day } });
    expect(fresh.load('a')).toBeNull();
    // Eine neuere Version ebenso.
    local.data.set(STORAGE_KEYS.slotB, JSON.stringify({ ...file, v: SAVE_VERSION + 1, state: { ...file.state, version: SAVE_VERSION + 1 } }));
    expect(createSaves(createStorage(local, null)).info('b').status).toBe('incompatible');
    // Der Stand vor diesem Umbau: ohne Kopf, ohne Kennung, ohne Zeit – aber in der aktuellen Version ladbar.
    local.data.set(STORAGE_KEYS.save, JSON.stringify({ v: SAVE_VERSION, recorded: true, state: s }));
    const old = createSaves(createStorage(local, null));
    expect(old.info('auto')).toMatchObject({ status: 'ok', at: 0, meta: { corp: 'ostrava', day: s.day } });
    const loaded = old.load('auto')!;
    expect(loaded.recorded).toBe(true);
    expect(loaded.run).toMatch(/^old-/);
    expect(old.load('auto')!.run).toBe(loaded.run);
    // Ganz alt: nur die Version im Spielstand, kein Kopf – inkompatibel, Angaben aus dem Stand, soweit lesbar.
    local.data.set(STORAGE_KEYS.slotC, JSON.stringify({ recorded: false, state: { version: 2, day: 12, difficulty: 'schwer', humans: ['dyna'] } }));
    expect(createSaves(createStorage(local, null)).info('c')).toMatchObject({ status: 'incompatible', version: 2, meta: { corp: 'dyna', day: 12, difficulty: 'schwer' } });
  });

  it('übersteht kaputte Daten in jedem Platz', () => {
    const { local } = freshSaves();
    const s = game(2);
    const good = { v: SAVE_VERSION, recorded: false, run: 'r', at: 5, name: '', state: s };
    const broken: unknown[] = [
      '{', 'null', '42', '"text"', '[]', '{}', '{"v":"fünf"}',
      { ...good, state: null },
      { ...good, state: { ...s, sectors: [] } },
      { ...good, state: { ...s, sectors: 'keine' } },
      { ...good, state: { ...s, sectors: [{ id: 'x' }] } },
      { ...good, state: { ...s, corps: { dyna: s.corps.dyna } } },
      { ...good, state: { ...s, corps: null } },
      { ...good, state: { ...s, map: 'atlantis' } },
      { ...good, state: { ...s, day: 'heute' } },
      { ...good, state: { ...s, humans: ['niemand'] } },
      { ...good, state: { ...s, hq: {} } },
    ];
    for (const item of broken) {
      const text = typeof item === 'string' ? item : JSON.stringify(item);
      local.data.set(STORAGE_KEYS.slotD, text);
      const saves = createSaves(createStorage(local, null));
      const info = saves.info('d');
      expect(info.status, text.slice(0, 60)).toBe('corrupt');
      expect(saves.load('d'), text.slice(0, 60)).toBeNull();
      expect(() => saves.list()).not.toThrow();
    }
    // Gegenprobe: Der unveränderte Stand ist in Ordnung.
    local.data.set(STORAGE_KEYS.slotD, JSON.stringify(good));
    expect(createSaves(createStorage(local, null)).info('d').status).toBe('ok');
    expect(isPlayableState(s)).toBe(true);
    expect(isPlayableState(JSON.parse(JSON.stringify(s)))).toBe(true);
  });

  it('nimmt Köpfe mit unbrauchbaren Angaben nicht für bare Münze', () => {
    const parsed = parseSlot('a', JSON.stringify({ v: SAVE_VERSION + 4, name: 7, at: 'gestern', run: 9, meta: { corp: 3, day: 'x' }, state: {} }));
    expect(parsed.info).toMatchObject({ status: 'incompatible', name: '', at: 0, meta: null, run: null });
    expect(parsed.file).toBeNull();
    expect(parseSlot('a', null).info.status).toBe('empty');
    expect(parseSlot('a', '').info.status).toBe('empty');
  });

  it('merkt sich gewertete Partien über alle ihre Stände hinweg', () => {
    const { saves, local } = freshSaves();
    expect(saves.wasRecorded('lauf-1')).toBe(false);
    saves.markRecorded('lauf-1');
    saves.markRecorded('lauf-2');
    saves.markRecorded('lauf-1');
    expect(saves.wasRecorded('lauf-1')).toBe(true);
    expect(saves.wasRecorded('lauf-3')).toBe(false);
    expect(JSON.parse(local.data.get(STORAGE_KEYS.runs)!).ids).toEqual(['lauf-2', 'lauf-1']);
    // Übersteht einen Neustart und kaputte Einträge; das Verzeichnis wächst nicht ohne Ende.
    expect(createSaves(createStorage(local, null)).wasRecorded('lauf-2')).toBe(true);
    for (let i = 0; i < RUNS_MAX + 20; i++) saves.markRecorded(`n${i}`);
    expect(JSON.parse(local.data.get(STORAGE_KEYS.runs)!).ids).toHaveLength(RUNS_MAX);
    expect(saves.wasRecorded('lauf-1')).toBe(false);
    local.data.set(STORAGE_KEYS.runs, '{"ids":"kaputt"}');
    const again = createSaves(createStorage(local, null));
    expect(again.wasRecorded('n5')).toBe(false);
    expect(() => again.markRecorded('x')).not.toThrow();
    expect(again.wasRecorded('x')).toBe(true);
  });

  it('meldet, wenn der Speicher einen Stand nicht annimmt', () => {
    const local = new MemoryStore();
    local.broken = true;
    const saves = createSaves(createStorage(local, null));
    expect(saves.write('quick', { state: game(1), run: 'r', recorded: false })).toBe(false);
  });
});

describe('Regeln für Speichern und Laden', () => {
  const solo = (over: Partial<PlayContext> = {}): PlayContext => ({ net: false, running: true, state: { daily: null, result: null }, ...over });

  it('speichert nur laufende Solopartien von Hand – und keine Tagesdirektive', () => {
    expect(saveBlock(solo())).toBeNull();
    expect(saveBlock(solo({ net: true, state: null }))).toBe('net');
    expect(saveBlock(solo({ running: false }))).toBe('nogame');
    expect(saveBlock(solo({ state: { daily: null, result: { winner: null } as never } }))).toBe('ended');
    expect(saveBlock(solo({ state: { daily: '2091-03-01', result: null } }))).toBe('daily');
  });

  it('lädt im Mehrspieler nie, sonst immer – außer zurück in die laufende Tagesdirektive', () => {
    expect(loadBlock(solo())).toBeNull();
    expect(loadBlock(solo({ running: false }))).toBeNull();
    expect(loadBlock(solo({ net: true, state: null }))).toBe('net');

    const { saves } = freshSaves();
    const daily = game(2, { daily: '2091-03-01' });
    saves.write('auto', { state: daily, run: 'tag', recorded: false });
    saves.write('quick', { state: game(2), run: 'frei', recorded: false });
    const auto = saves.info('auto');
    const quick = saves.info('quick');
    const inDaily = solo({ state: { daily: '2091-03-01', result: null } });
    // Mitten in der Tagesdirektive: Ihr eigener laufender Stand ist kein Rückweg.
    expect(slotLoadBlock(auto, inDaily, 'tag')).toBe('daily');
    // Ein anderer Stand lässt sich laden (die Tagesdirektive ist damit aufgegeben).
    expect(slotLoadBlock(quick, inDaily, 'tag')).toBeNull();
    // Aus einer anderen Partie oder vom Titelbild aus lässt sich die Tagesdirektive fortsetzen.
    expect(slotLoadBlock(auto, solo(), 'frei')).toBeNull();
    expect(slotLoadBlock(auto, solo({ running: false }), null)).toBeNull();
    expect(slotLoadBlock(auto, solo({ net: true, state: null }), null)).toBe('net');
    expect(slotLoadBlock(saves.info('a'), solo(), 'frei')).toBe('unusable');
  });
});
