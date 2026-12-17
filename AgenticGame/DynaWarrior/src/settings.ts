/**
 * Einstellungen des Spiels: Ton, Anzeige, Steuerung samt Tastenbelegung, Spielablauf.
 *
 * Abgelegt wird ein einziges JSON-Objekt unter dem Schlüssel `settings` (src/storage.ts), mit
 * Versionsnummer. Beim Lesen gilt: Was fehlt oder unbrauchbar ist, fällt auf die Vorgabe zurück; was
 * dieses Programm nicht kennt (Felder einer neueren Version), bleibt beim Schreiben erhalten. Eine
 * kaputte Datei kostet deshalb höchstens die betroffene Einstellung, nie den Start.
 *
 * Die Sprache steht nicht hier: Sie hat ihren eigenen Schlüssel (src/i18n), weil sie schon vor dem
 * ersten Bild gebraucht wird. Vollbild merkt sich das Desktop-Programm mit der Fenstergröße.
 */
import type { Storage } from './storage';
import { STORAGE_KEYS } from './storage';

export const SETTINGS_VERSION = 1;

// ------------------------------------------------------------------ Tastenbelegung

/** Alles, was eine frei belegbare Taste auslösen kann. Die Reihenfolge ist die der Liste im Dialog. */
export const ACTIONS = [
  'pause', 'speed1', 'speed2', 'speed3',
  'quicksave', 'quickload', 'menu',
  'directives', 'help', 'mute',
  'panUp', 'panDown', 'panLeft', 'panRight',
  'zoomIn', 'zoomOut', 'centerMap',
] as const;
export type ActionId = (typeof ACTIONS)[number];

/** Zwei Tasten je Aktion (KeyboardEvent.code, also unabhängig von der Tastaturbelegung); null = frei. */
export type KeyPair = [string | null, string | null];
export type KeyMap = Record<ActionId, KeyPair>;

export const DEFAULT_KEYS: Readonly<Record<ActionId, Readonly<KeyPair>>> = {
  pause: ['Space', null],
  speed1: ['Digit1', 'Numpad1'],
  speed2: ['Digit2', 'Numpad2'],
  speed3: ['Digit3', 'Numpad3'],
  quicksave: ['F5', null],
  quickload: ['F9', null],
  menu: ['F10', null],
  directives: ['KeyE', null],
  help: ['KeyH', 'F1'],
  mute: ['KeyM', null],
  panUp: ['KeyW', 'ArrowUp'],
  panDown: ['KeyS', 'ArrowDown'],
  panLeft: ['KeyA', 'ArrowLeft'],
  panRight: ['KeyD', 'ArrowRight'],
  zoomIn: ['NumpadAdd', 'PageUp'],
  zoomOut: ['NumpadSubtract', 'PageDown'],
  centerMap: ['Home', 'KeyC'],
};

/**
 * Tasten mit fester Bedeutung, die sich nicht belegen lassen: Esc (zurück, Auswahl aufheben, Menü),
 * Enter (Chat, Bestätigen), Tab, F11/F12 (Vollbild und Entwicklerkonsole des Desktop-Programms) und
 * die Umschalttasten selbst.
 */
const RESERVED = new Set([
  'Escape', 'Enter', 'NumpadEnter', 'Tab', 'F11', 'F12', 'CapsLock', 'NumLock', 'ScrollLock', 'ContextMenu', 'PrintScreen',
  'ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight',
]);

/** Darf diese Taste belegt werden? */
export function isBindable(code: unknown): code is string {
  return typeof code === 'string' && /^[A-Za-z][A-Za-z0-9]{0,23}$/.test(code) && !RESERVED.has(code);
}

export function defaultKeys(): KeyMap {
  const out = {} as KeyMap;
  for (const a of ACTIONS) out[a] = [DEFAULT_KEYS[a][0], DEFAULT_KEYS[a][1]];
  return out;
}

/** Die Aktion hinter einer Taste, oder null. */
export function actionOf(keys: KeyMap, code: string): ActionId | null {
  for (const a of ACTIONS) if (keys[a][0] === code || keys[a][1] === code) return a;
  return null;
}

/**
 * Belegt einen der beiden Plätze einer Aktion (code null = Platz leeren). Eine Taste gehört immer nur
 * einer Aktion: War sie schon vergeben, verliert die andere Aktion sie – `taken` nennt sie, damit die
 * Oberfläche es sagen kann. Unbelegbare Tasten ändern nichts (`ok: false`).
 */
export function bindKey(keys: KeyMap, action: ActionId, slot: 0 | 1, code: string | null): { keys: KeyMap; ok: boolean; taken: ActionId | null } {
  if (code !== null && !isBindable(code)) return { keys, ok: false, taken: null };
  const next = {} as KeyMap;
  for (const a of ACTIONS) next[a] = [keys[a][0], keys[a][1]];
  let taken: ActionId | null = null;
  if (code !== null) {
    for (const a of ACTIONS) {
      for (const i of [0, 1] as const) {
        if (next[a][i] !== code || (a === action && i === slot)) continue;
        next[a][i] = null;
        if (a !== action) taken = a;
      }
    }
  }
  next[action][slot] = code;
  return { keys: next, ok: true, taken };
}

function sanitizeKeys(raw: unknown): KeyMap {
  const out = defaultKeys();
  if (!isObject(raw)) return out;
  // Erst übernehmen, was gespeichert ist …
  for (const a of ACTIONS) {
    const pair = raw[a];
    if (!Array.isArray(pair)) continue;
    out[a] = [0, 1].map((i) => (isBindable(pair[i]) ? pair[i] : null)) as KeyPair;
  }
  // … dann Doppelbelegungen auflösen: Die erste Aktion der Liste behält die Taste.
  const seen = new Set<string>();
  for (const a of ACTIONS) {
    for (const i of [0, 1] as const) {
      const code = out[a][i];
      if (code === null) continue;
      if (seen.has(code)) out[a][i] = null;
      else seen.add(code);
    }
  }
  return out;
}

// ------------------------------------------------------------------ Einstellungen

export const EFFECT_LEVELS = ['off', 'low', 'high'] as const;
export type EffectLevel = (typeof EFFECT_LEVELS)[number];
/** Bilder je Sekunde; 0 = so schnell, wie der Bildschirm es vorgibt. */
export const FPS_LIMITS = [0, 60, 30] as const;
/** Abstand der automatischen Sicherung in Spieltagen; 0 = nur beim Verlassen. */
export const AUTOSAVE_DAYS = [1, 5, 10, 30, 0] as const;
/** Verzögerung des Karten-Tooltips in Millisekunden. */
export const TIP_DELAYS = [0, 250, 500, 1000] as const;
export const UI_SCALE = { min: 0.8, max: 1.4, step: 0.05 } as const;
export const SPEED_RANGE = { min: 0.5, max: 2, step: 0.1 } as const;

export interface AudioSettings {
  /** Lautstärken 0..1, wie am Regler eingestellt. */
  master: number;
  music: number;
  sfx: number;
  muted: boolean;
  /** Stumm, solange das Fenster nicht im Vordergrund ist. */
  muteInBackground: boolean;
}

export interface DisplaySettings {
  /** Größe der Oberfläche (nur im Desktop-Programm wirksam). */
  uiScale: number;
  /** Nachbearbeitung der Karte: Bloom und Zeilenraster. */
  effects: EffectLevel;
  /** Kein Bildwackeln, keine Bildstörungen, keine blinkenden Flächen. */
  reduceMotion: boolean;
  fpsLimit: number;
}

export interface ControlSettings {
  /** Ziehen bewegt die Kamera statt der Karte. */
  invertDrag: boolean;
  /** Rad nach vorn verkleinert statt zu vergrößern. */
  invertZoom: boolean;
  zoomSpeed: number;
  /** Tempo beim Verschieben mit Tasten und am Bildschirmrand. */
  panSpeed: number;
  edgeScroll: boolean;
  keyScroll: boolean;
  keys: KeyMap;
}

export interface GameSettings {
  /** Hält die Uhr an, wenn ein Ereignis eintrifft (nur im Einzelspiel). */
  autoPauseEvents: boolean;
  /** Hält die Uhr an, wenn das Fenster den Fokus verliert (nur im Einzelspiel). */
  pauseOnBlur: boolean;
  autosaveDays: number;
  tipDelay: number;
  /** Hinweise für die ersten Züge. */
  hints: boolean;
}

export interface Settings {
  v: number;
  audio: AudioSettings;
  display: DisplaySettings;
  controls: ControlSettings;
  game: GameSettings;
}

export const SECTIONS = ['audio', 'display', 'controls', 'game'] as const;
export type SectionId = (typeof SECTIONS)[number];

export function defaultSettings(): Settings {
  return {
    v: SETTINGS_VERSION,
    audio: { master: 0.8, music: 0.7, sfx: 0.9, muted: false, muteInBackground: false },
    display: { uiScale: 1, effects: 'high', reduceMotion: false, fpsLimit: 0 },
    controls: { invertDrag: false, invertZoom: false, zoomSpeed: 1, panSpeed: 1, edgeScroll: false, keyScroll: true, keys: defaultKeys() },
    game: { autoPauseEvents: false, pauseOnBlur: false, autosaveDays: 5, tipDelay: 0, hints: true },
  };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Zahl im Bereich, auf das Raster gerundet; sonst die Vorgabe. */
function num(v: unknown, fallback: number, min: number, max: number, step = 0): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  const c = Math.min(max, Math.max(min, v));
  return step > 0 ? Math.round(Math.round(c / step) * step * 1000) / 1000 : c;
}
const bool = (v: unknown, fallback: boolean): boolean => (typeof v === 'boolean' ? v : fallback);
const oneOf = <T>(v: unknown, allowed: readonly T[], fallback: T): T => (allowed.includes(v as T) ? (v as T) : fallback);

/** Ein Schritt hebt einen Stand von seiner Version auf die nächste. */
export type Migration = (raw: Record<string, unknown>) => Record<string, unknown>;

/**
 * Schritte von Version n auf n+1. Noch leer: Version 1 ist die erste, die ausgeliefert wird. Ändert
 * sich später die Form (ein Feld zieht um, eine Einheit wechselt), kommt hier der Schritt dazu und
 * SETTINGS_VERSION steigt.
 */
const MIGRATIONS: Readonly<Record<number, Migration>> = {};

/**
 * Bringt einen älteren Stand Version für Version auf `target`. Ein Stand ohne brauchbare Versionsnummer
 * gilt als aktuell (seine Felder werden ohnehin einzeln geprüft). Stände neuerer Versionen bleiben, wie
 * sie sind: Bekannte Felder gelten, der Rest bleibt unangetastet liegen.
 */
export function migrateSettings(
  raw: Record<string, unknown>,
  steps: Readonly<Record<number, Migration>> = MIGRATIONS,
  target: number = SETTINGS_VERSION,
): Record<string, unknown> {
  let cur = raw;
  let v = typeof cur.v === 'number' && Number.isInteger(cur.v) && cur.v >= 0 ? cur.v : target;
  while (v < target) {
    const step = steps[v];
    cur = step ? step(cur) : { ...cur };
    v++;
    cur.v = v;
  }
  return cur;
}

/** Macht aus beliebigem Inhalt gültige Einstellungen. Wirft nie. */
export function sanitizeSettings(input: unknown): Settings {
  const d = defaultSettings();
  if (!isObject(input)) return d;
  const raw = migrateSettings(input);
  const a = isObject(raw.audio) ? raw.audio : {};
  const dp = isObject(raw.display) ? raw.display : {};
  const c = isObject(raw.controls) ? raw.controls : {};
  const g = isObject(raw.game) ? raw.game : {};
  return {
    v: SETTINGS_VERSION,
    audio: {
      master: num(a.master, d.audio.master, 0, 1, 0.01),
      music: num(a.music, d.audio.music, 0, 1, 0.01),
      sfx: num(a.sfx, d.audio.sfx, 0, 1, 0.01),
      muted: bool(a.muted, d.audio.muted),
      muteInBackground: bool(a.muteInBackground, d.audio.muteInBackground),
    },
    display: {
      uiScale: num(dp.uiScale, d.display.uiScale, UI_SCALE.min, UI_SCALE.max, UI_SCALE.step),
      effects: oneOf(dp.effects, EFFECT_LEVELS, d.display.effects),
      reduceMotion: bool(dp.reduceMotion, d.display.reduceMotion),
      fpsLimit: oneOf(dp.fpsLimit, FPS_LIMITS as readonly number[], d.display.fpsLimit),
    },
    controls: {
      invertDrag: bool(c.invertDrag, d.controls.invertDrag),
      invertZoom: bool(c.invertZoom, d.controls.invertZoom),
      zoomSpeed: num(c.zoomSpeed, d.controls.zoomSpeed, SPEED_RANGE.min, SPEED_RANGE.max, SPEED_RANGE.step),
      panSpeed: num(c.panSpeed, d.controls.panSpeed, SPEED_RANGE.min, SPEED_RANGE.max, SPEED_RANGE.step),
      edgeScroll: bool(c.edgeScroll, d.controls.edgeScroll),
      keyScroll: bool(c.keyScroll, d.controls.keyScroll),
      keys: c.keys === undefined ? d.controls.keys : sanitizeKeys(c.keys),
    },
    game: {
      autoPauseEvents: bool(g.autoPauseEvents, d.game.autoPauseEvents),
      pauseOnBlur: bool(g.pauseOnBlur, d.game.pauseOnBlur),
      autosaveDays: oneOf(g.autosaveDays, AUTOSAVE_DAYS as readonly number[], d.game.autosaveDays),
      tipDelay: oneOf(g.tipDelay, TIP_DELAYS as readonly number[], d.game.tipDelay),
      hints: bool(g.hints, d.game.hints),
    },
  };
}

/**
 * Was abgelegt wird: die gültigen Einstellungen, darunter alles, was im gelesenen Stand zusätzlich
 * stand (Felder, die erst eine neuere Version kennt). Die Versionsnummer sinkt dabei nie.
 */
export function mergeForStorage(clean: Settings, raw: Record<string, unknown> | null): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(raw ?? {}) };
  for (const section of SECTIONS) {
    const before = raw?.[section];
    out[section] = { ...(isObject(before) ? before : {}), ...clean[section] };
  }
  const keysBefore = isObject(raw?.controls) ? (raw.controls as Record<string, unknown>).keys : null;
  (out.controls as Record<string, unknown>).keys = { ...(isObject(keysBefore) ? keysBefore : {}), ...clean.controls.keys };
  const rawV = typeof raw?.v === 'number' && Number.isInteger(raw.v) ? raw.v : 0;
  out.v = Math.max(SETTINGS_VERSION, rawV);
  return out;
}

export type SettingsStorage = Pick<Storage, 'getObject' | 'setJson'>;
export type SettingsListener = (settings: Settings, previous: Settings) => void;

/** Hält die Einstellungen, legt jede Änderung sofort ab und sagt allen Bescheid, die sie anwenden. */
export class SettingsStore {
  private current: Settings;
  /** Der gelesene Stand, in die aktuelle Form gebracht – Quelle der unbekannten Felder. */
  private raw: Record<string, unknown> | null;
  private listeners = new Set<SettingsListener>();

  constructor(private storage: SettingsStorage | null) {
    let raw: Record<string, unknown> | null = null;
    try {
      raw = storage?.getObject(STORAGE_KEYS.settings) ?? null;
    } catch {
      raw = null;
    }
    this.raw = raw ? migrateSettings(raw) : null;
    this.current = sanitizeSettings(raw);
  }

  /** Die geltenden Einstellungen. Nicht verändern – dafür ist update() da. */
  get value(): Settings {
    return this.current;
  }

  /** Ändert Einstellungen über eine Kopie; das Ergebnis wird geprüft, abgelegt und gemeldet. */
  update(change: (draft: Settings) => void): void {
    const draft = structuredClone(this.current);
    change(draft);
    this.commit(sanitizeSettings(draft));
  }

  /** Setzt einen Abschnitt auf die Vorgaben zurück. */
  resetSection(section: SectionId): void {
    this.update((draft) => {
      (draft as unknown as Record<SectionId, unknown>)[section] = defaultSettings()[section];
    });
  }

  /** Nur die Tastenbelegung auf die Vorgaben. */
  resetKeys(): void {
    this.update((draft) => {
      draft.controls.keys = defaultKeys();
    });
  }

  /** Meldet jede Änderung; liefert die Funktion, die wieder abmeldet. */
  subscribe(listener: SettingsListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private commit(next: Settings): void {
    const previous = this.current;
    if (JSON.stringify(previous) === JSON.stringify(next)) return;
    this.current = next;
    try {
      // Speicher voll oder gesperrt: Die Einstellung gilt dann nur für diese Sitzung.
      this.storage?.setJson(STORAGE_KEYS.settings, mergeForStorage(next, this.raw));
    } catch {
      // Wie oben.
    }
    for (const listener of [...this.listeners]) listener(next, previous);
  }
}

/** Reglerstellung 0..1 → Verstärkung: quadratisch, damit die untere Hälfte des Reglers nicht schon alles ist. */
export function volumeGain(slider: number): number {
  const v = Math.min(1, Math.max(0, Number.isFinite(slider) ? slider : 0));
  return v * v;
}

/**
 * Die Oberflächengröße, die wirklich gilt: Vergrößert wird nur so weit, dass dem Spiel noch die
 * Mindestfläche von 1280×720 Punkten bleibt (darunter passt die Oberfläche nicht mehr). width und
 * height sind die Maße des Fensters in unvergrößerten Punkten.
 */
export function effectiveUiScale(wanted: number, width: number, height: number): number {
  const w = num(wanted, 1, UI_SCALE.min, UI_SCALE.max);
  if (w <= 1) return w;
  const fit = Math.min(width / 1280, height / 720);
  if (!Number.isFinite(fit)) return 1;
  // Auf das Raster des Reglers abrunden, damit die Anzeige zum Regler passt.
  const cap = Math.max(1, Math.floor(fit / UI_SCALE.step + 1e-6) * UI_SCALE.step);
  return Math.round(Math.min(w, cap) * 1000) / 1000;
}
