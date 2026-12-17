/**
 * Der eine Ort, an dem das Spiel etwas dauerhaft ablegt: Spielstand und Speicherplätze, Profil,
 * Einstellungen, Sprache, letzter Aufbau, Name und Adresse im Mehrspieler, Platzkarte für die Rückkehr.
 *
 * Im Browser (Entwicklung) ist das schlicht localStorage. Im Desktop-Programm schreibt Chromium
 * localStorage aber verzögert – wird das Programm kurz nach dem Schreiben hart beendet, ist der
 * Wert weg. Dort gehen deshalb alle Werte zusätzlich an den Hauptprozess, der sie als kleine
 * JSON-Dateien im Benutzerordner ablegt (desktop/store.cjs: erst in eine Hilfsdatei, dann
 * umbenennen) und sie beim nächsten Start bereithält, bevor das Fenster sie braucht
 * (window.dwDesktop.store.initial). Die Datei gilt vor localStorage.
 *
 * Kein anderes Modul greift selbst auf localStorage zu.
 */

/** Alle Schlüssel, die das Spiel ablegt. desktop/store.cjs führt dieselbe Liste und lehnt alles andere ab. */
export const STORAGE_KEYS = {
  /** Der Solo-Spielstand samt Merker „schon gewertet“. */
  save: 'dynawarrior.save',
  /** Zuletzt gewählter Aufbau: Konzern, Schwierigkeit, Doktrin, Auflagen. */
  setup: 'dynawarrior.setup',
  /** Das Profil über alle Partien (src/game/legacy.ts). */
  profile: 'dynawarrior.profile',
  lang: 'dynawarrior.lang',
  /** Mehrspieler: Name, letzte Adresse, Port, Wunschkonzern. */
  mp: 'dynawarrior.mp',
  /** Mehrspieler: der gehaltene Platz in einer laufenden Partie. */
  mpResume: 'dynawarrior.mp.resume',
  /** Einstellungen: Ton, Anzeige, Steuerung, Tastenbelegung (src/settings.ts). */
  settings: 'dynawarrior.settings',
  /** Kennungen der Partien, die schon ins Profil geschrieben wurden (src/saves.ts). */
  runs: 'dynawarrior.runs',
  /** Speicherplätze neben dem laufenden Stand: Schnellspeicher und acht benannte Plätze (src/saves.ts). */
  slotQuick: 'dynawarrior.slot.quick',
  slotA: 'dynawarrior.slot.a',
  slotB: 'dynawarrior.slot.b',
  slotC: 'dynawarrior.slot.c',
  slotD: 'dynawarrior.slot.d',
  slotE: 'dynawarrior.slot.e',
  slotF: 'dynawarrior.slot.f',
  slotG: 'dynawarrior.slot.g',
  slotH: 'dynawarrior.slot.h',
} as const;

export type StorageKey = (typeof STORAGE_KEYS)[keyof typeof STORAGE_KEYS];

/** Was von localStorage gebraucht wird. */
export interface LocalStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Die Brücke window.dwDesktop.store (desktop/preload.cjs). */
export interface DesktopStore {
  /** Stand der Dateien beim Laden der Seite. */
  readonly initial: Readonly<Record<string, string>>;
  /** Legt einen Wert ab; null löscht ihn. Kehrt sofort zurück, die Datei folgt im Hauptprozess. */
  set(key: string, value: string | null): unknown;
}

export interface Storage {
  get(key: StorageKey): string | null;
  /** Liefert false, wenn kein Speicher den Wert angenommen hat: Er gilt dann nur für diese Sitzung. */
  set(key: StorageKey, value: string): boolean;
  remove(key: StorageKey): void;
  /** Liest ein JSON-Objekt; null bei fehlendem, kaputtem oder andersartigem Inhalt. */
  getObject(key: StorageKey): Record<string, unknown> | null;
  /** Legt einen Wert als JSON ab; null löscht den Eintrag. */
  setJson(key: StorageKey, value: unknown): boolean;
}

export function createStorage(local: LocalStore | null, desktop: DesktopStore | null): Storage {
  /** Was in dieser Sitzung gelesen oder geschrieben wurde; null = bekanntermaßen leer. */
  const cache = new Map<string, string | null>();

  const fromLocal = (key: string): string | null => {
    try {
      return local?.getItem(key) ?? null;
    } catch {
      return null;
    }
  };

  const toDesktop = (key: string, value: string | null): boolean => {
    if (!desktop) return false;
    try {
      // Die Brücke antwortet später; ein abgelehnter Wert darf hier nichts aufhalten.
      const pending = desktop.set(key, value);
      if (pending instanceof Promise) pending.catch(() => undefined);
      return true;
    } catch {
      return false;
    }
  };

  const get = (key: StorageKey): string | null => {
    const known = cache.get(key);
    if (known !== undefined) return known;
    let value: string | null = null;
    const filed = desktop?.initial[key];
    if (typeof filed === 'string') value = filed;
    else {
      value = fromLocal(key);
      // Aus der Zeit vor den Dateien (oder aus dem Browser übernommen): einmal nachtragen.
      if (value !== null) toDesktop(key, value);
    }
    cache.set(key, value);
    return value;
  };

  const set = (key: StorageKey, value: string): boolean => {
    cache.set(key, value);
    let kept = false;
    try {
      if (local) {
        local.setItem(key, value);
        kept = true;
      }
    } catch {
      // Voll oder gesperrt: Dann bleibt die Datei (oder nur diese Sitzung).
    }
    return toDesktop(key, value) || kept;
  };

  const remove = (key: StorageKey): void => {
    cache.set(key, null);
    try {
      local?.removeItem(key);
    } catch {
      // Nichts zu löschen.
    }
    toDesktop(key, null);
  };

  return {
    get,
    set,
    remove,
    getObject(key) {
      try {
        const raw = JSON.parse(get(key) ?? 'null') as unknown;
        return typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
      } catch {
        return null;
      }
    },
    setJson(key, value) {
      if (value === null || value === undefined) {
        remove(key);
        return true;
      }
      try {
        return set(key, JSON.stringify(value));
      } catch {
        return false;
      }
    },
  };
}

function browserStore(): LocalStore | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function desktopStore(): DesktopStore | null {
  const desktop = (globalThis as { dwDesktop?: { store?: unknown } }).dwDesktop;
  const store = desktop?.store as Partial<DesktopStore> | undefined;
  if (!store || typeof store.set !== 'function' || typeof store.initial !== 'object' || store.initial === null) return null;
  return store as DesktopStore;
}

/** Der Speicher des Spiels. */
export const storage: Storage = createStorage(browserStore(), desktopStore());
