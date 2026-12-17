/**
 * Speicherplätze für Solopartien.
 *
 *   auto    der laufende Stand: wird beim Spielen von selbst überschrieben (alle paar Tage, beim
 *           Wechsel ins Menü, beim Schließen) und ist das, was „Fortsetzen“ im Titelbild lädt
 *   quick   Schnellspeicher (F5/F9)
 *   a … h   acht Plätze, die der Spieler selbst belegt und benennt
 *
 * Jeder Platz ist ein eigener Eintrag in src/storage.ts (im Desktop-Programm eine eigene Datei, atomar
 * geschrieben). Ein Stand trägt SAVE_VERSION und vorn einen kleinen Kopf (Konzern, Tag, Schwierigkeit,
 * Karte), damit die Liste auch Stände beschreiben kann, die dieses Programm nicht mehr laden kann:
 * Die gelten als „inkompatibel“, Unlesbares als „beschädigt“ – beides lässt sich löschen, nichts davon
 * bringt das Spiel zum Absturz.
 *
 * Wertung: Jede Partie hat eine Kennung (run), die mit in jeden Stand wandert. Ist eine Partie einmal
 * ins Profil geschrieben, steht ihre Kennung im Verzeichnis `runs`; ein älterer Stand derselben Partie
 * lässt sich weiter laden und zu Ende spielen, wird aber kein zweites Mal gewertet.
 */
import { protagonist } from './game/core';
import { FACTION_IDS } from './game/data';
import { isMapId } from './game/maps';
import { SAVE_VERSION } from './game/sim';
import type { GameState } from './game/types';
import type { Storage, StorageKey } from './storage';
import { STORAGE_KEYS } from './storage';

export const MANUAL_SLOTS = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'] as const;
export const SLOT_IDS = ['auto', 'quick', ...MANUAL_SLOTS] as const;
export type SlotId = (typeof SLOT_IDS)[number];
export type SlotKind = 'auto' | 'quick' | 'manual';

export const isSlotId = (v: unknown): v is SlotId => SLOT_IDS.includes(v as SlotId);
export const slotKind = (id: SlotId): SlotKind => (id === 'auto' || id === 'quick' ? id : 'manual');

const KEY_OF: Record<SlotId, StorageKey> = {
  auto: STORAGE_KEYS.save,
  quick: STORAGE_KEYS.slotQuick,
  a: STORAGE_KEYS.slotA,
  b: STORAGE_KEYS.slotB,
  c: STORAGE_KEYS.slotC,
  d: STORAGE_KEYS.slotD,
  e: STORAGE_KEYS.slotE,
  f: STORAGE_KEYS.slotF,
  g: STORAGE_KEYS.slotG,
  h: STORAGE_KEYS.slotH,
};

/** Längste Bezeichnung eines Platzes. */
export const NAME_MAX = 40;
/** So viele gewertete Partien merkt sich das Verzeichnis; ältere fallen heraus. */
export const RUNS_MAX = 400;

/** Was die Liste über einen Stand zeigt, ohne ihn zu laden. Nur Kennungen, kein übersetzter Text. */
export interface SaveMeta {
  corp: string;
  day: number;
  difficulty: string;
  map: string;
  /** Schlüssel der Tagesdirektive, falls der Stand eine ist. */
  daily: string | null;
  /** Kennung des Kampagnenkapitels, falls der Stand eines ist. */
  chapter: string | null;
  /** Die Partie ist entschieden. */
  ended: boolean;
}

/**
 * Ein abgelegter Stand. recorded und run gehören bewusst nicht in den Spielstand (der ist im
 * Mehrspieler für alle gleich): Sie betreffen nur diesen Rechner.
 */
export interface SaveFile {
  v: number;
  /** Wurde diese Partie schon ins Profil geschrieben? */
  recorded: boolean;
  /** Kennung der Partie, über alle ihre Stände hinweg gleich. */
  run: string;
  /** Zeitpunkt des Speicherns (ms seit 1970); 0 = unbekannt (Stände aus der Zeit davor). */
  at: number;
  /** Vom Spieler vergebene Bezeichnung; leer bei auto und quick. */
  name: string;
  meta: SaveMeta;
  state: GameState;
}

export type SlotStatus = 'empty' | 'ok' | 'incompatible' | 'corrupt';

export interface SlotInfo {
  id: SlotId;
  kind: SlotKind;
  status: SlotStatus;
  name: string;
  at: number;
  /** Version des abgelegten Standes, soweit lesbar. */
  version: number | null;
  meta: SaveMeta | null;
  run: string | null;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Kürzt und säubert eine Bezeichnung: keine Steuerzeichen, keine Ränder, höchstens NAME_MAX Zeichen. */
export function cleanName(name: unknown): string {
  if (typeof name !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return [...name.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()].slice(0, NAME_MAX).join('').trim();
}

/** Eine neue Partiekennung. Zufall von außen, steht nie im Spielstand. */
export function newRunId(): string {
  const buf = new Uint32Array(2);
  globalThis.crypto.getRandomValues(buf);
  return `${Date.now().toString(36)}-${buf[0].toString(36)}${buf[1].toString(36)}`;
}

/** Kennung für Stände aus der Zeit vor den Partiekennungen: aus dem abgeleitet, was eine Partie ausmacht. */
function legacyRunId(s: GameState): string {
  return `old-${s.seed}-${s.difficulty}-${protagonist(s)}-${s.map}`;
}

export function metaOf(s: GameState): SaveMeta {
  return { corp: protagonist(s), day: s.day, difficulty: s.difficulty, map: s.map, daily: s.daily ?? null, chapter: s.scenario?.id ?? null, ended: s.result !== null && s.result !== undefined };
}

/** Der Kopf eines Standes, so weit er sich lesen lässt – auch bei fremder Version. */
function readMeta(file: Record<string, unknown>): SaveMeta | null {
  const head = isObject(file.meta) ? file.meta : null;
  const state = isObject(file.state) ? file.state : null;
  const humans = state && Array.isArray(state.humans) ? state.humans : [];
  const corp = head?.corp ?? humans[0];
  const day = head?.day ?? state?.day;
  const difficulty = head?.difficulty ?? state?.difficulty;
  if (typeof corp !== 'string' || !finite(day) || typeof difficulty !== 'string') return null;
  const map = head?.map ?? state?.map;
  const daily = head?.daily ?? state?.daily;
  const chapter = head?.chapter ?? (isObject(state?.scenario) ? state.scenario.id : null);
  return {
    corp,
    day: Math.max(0, Math.round(day)),
    difficulty,
    map: typeof map === 'string' ? map : '',
    daily: typeof daily === 'string' ? daily : null,
    chapter: typeof chapter === 'string' ? chapter : null,
    ended: head ? head.ended === true : isObject(state?.result),
  };
}

/**
 * Prüft, ob ein Spielstand dieser Version so aussieht, dass Simulation und Oberfläche damit arbeiten
 * können. Keine vollständige Prüfung jedes Feldes – aber alles, worauf sofort zugegriffen wird.
 */
export function isPlayableState(s: unknown): s is GameState {
  if (!isObject(s) || s.version !== SAVE_VERSION) return false;
  if (!finite(s.day) || !finite(s.rng) || !finite(s.resonance) || typeof s.difficulty !== 'string') return false;
  if (!isMapId(s.map) || !isObject(s.hq) || !Array.isArray(s.log)) return false;
  if (!Array.isArray(s.humans) || !s.humans.every((f) => FACTION_IDS.includes(f as never))) return false;
  if (!Array.isArray(s.sectors) || s.sectors.length === 0) return false;
  for (const sec of s.sectors) {
    if (!isObject(sec) || typeof sec.id !== 'string' || !finite(sec.x) || !finite(sec.y) || !isObject(sec.influence)) return false;
  }
  if (!isObject(s.corps)) return false;
  for (const f of FACTION_IDS) {
    const c = s.corps[f];
    if (!isObject(c) || !Array.isArray(c.agents) || !Array.isArray(c.recruits) || !finite(c.credits) || !isObject(c.stats)) return false;
    if (typeof s.hq[f] !== 'string') return false;
  }
  return true;
}

/** Liest den Inhalt eines Platzes. file ist nur gesetzt, wenn der Stand geladen werden kann. */
export function parseSlot(id: SlotId, raw: string | null): { info: SlotInfo; file: SaveFile | null } {
  const info: SlotInfo = { id, kind: slotKind(id), status: 'empty', name: '', at: 0, version: null, meta: null, run: null };
  if (raw === null || raw === '') return { info, file: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { info: { ...info, status: 'corrupt' }, file: null };
  }
  if (!isObject(parsed)) return { info: { ...info, status: 'corrupt' }, file: null };
  const state = parsed.state;
  const version = finite(parsed.v) ? parsed.v : isObject(state) && finite(state.version) ? state.version : null;
  info.version = version;
  info.name = cleanName(parsed.name);
  info.at = finite(parsed.at) && parsed.at > 0 ? parsed.at : 0;
  info.meta = readMeta(parsed);
  info.run = typeof parsed.run === 'string' && parsed.run.length > 0 && parsed.run.length <= 80 ? parsed.run : null;
  if (version === null) return { info: { ...info, status: 'corrupt' }, file: null };
  if (version !== SAVE_VERSION || (isObject(state) && state.version !== SAVE_VERSION)) return { info: { ...info, status: 'incompatible' }, file: null };
  if (!isPlayableState(state)) return { info: { ...info, status: 'corrupt' }, file: null };
  const run = info.run ?? legacyRunId(state);
  const meta = metaOf(state);
  return {
    info: { ...info, status: 'ok', meta, run },
    file: { v: SAVE_VERSION, recorded: parsed.recorded === true, run, at: info.at, name: info.name, meta, state },
  };
}

export type SavesStorage = Pick<Storage, 'get' | 'set' | 'remove' | 'getObject' | 'setJson'>;

export interface Saves {
  /** Alle Plätze in fester Reihenfolge: auto, quick, a … h. */
  list(): SlotInfo[];
  info(id: SlotId): SlotInfo;
  /** Lädt einen Stand als frisches Objekt; null, wenn der Platz leer, inkompatibel oder beschädigt ist. */
  load(id: SlotId): SaveFile | null;
  /** Legt einen Stand ab. Liefert false, wenn kein Speicher ihn angenommen hat. */
  write(id: SlotId, save: { state: GameState; run: string; recorded: boolean; name?: string; at?: number }): boolean;
  remove(id: SlotId): void;
  /** Wurde diese Partie schon ins Profil geschrieben? */
  wasRecorded(run: string): boolean;
  markRecorded(run: string): void;
}

export function createSaves(storage: SavesStorage): Saves {
  /** Gelesene Köpfe je Platz, solange der abgelegte Text derselbe ist. */
  const cache = new Map<SlotId, { raw: string | null; info: SlotInfo }>();

  const rawOf = (id: SlotId): string | null => {
    try {
      return storage.get(KEY_OF[id]);
    } catch {
      return null;
    }
  };

  const info = (id: SlotId): SlotInfo => {
    const raw = rawOf(id);
    const known = cache.get(id);
    if (known && known.raw === raw) return known.info;
    const parsed = parseSlot(id, raw).info;
    cache.set(id, { raw, info: parsed });
    return parsed;
  };

  const runs = (): string[] => {
    try {
      const ids = storage.getObject(STORAGE_KEYS.runs)?.ids;
      return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string') : [];
    } catch {
      return [];
    }
  };

  return {
    list: () => SLOT_IDS.map(info),
    info,
    load: (id) => parseSlot(id, rawOf(id)).file,
    write(id, save) {
      const file: SaveFile = {
        v: SAVE_VERSION,
        recorded: save.recorded,
        run: save.run,
        at: save.at ?? Date.now(),
        name: slotKind(id) === 'manual' ? cleanName(save.name) : '',
        // Der Kopf steht vor dem Spielstand, damit er auch dann lesbar bleibt, wenn der Stand es nicht mehr ist.
        meta: metaOf(save.state),
        state: save.state,
      };
      try {
        return storage.setJson(KEY_OF[id], file);
      } catch {
        return false;
      }
    },
    remove(id) {
      try {
        storage.remove(KEY_OF[id]);
      } catch {
        // Nichts zu löschen.
      }
      cache.delete(id);
    },
    wasRecorded: (run) => runs().includes(run),
    markRecorded(run) {
      const ids = runs().filter((x) => x !== run);
      ids.push(run);
      try {
        storage.setJson(STORAGE_KEYS.runs, { v: 1, ids: ids.slice(-RUNS_MAX) });
      } catch {
        // Ohne Speicher gilt der Merker im Stand selbst.
      }
    },
  };
}

// ------------------------------------------------------------------ Regeln

/** Warum gerade nicht gespeichert werden kann; null = es geht. */
export type SaveBlock = 'net' | 'nogame' | 'ended' | 'daily' | null;
/** Warum gerade nicht geladen werden kann; null = es geht. */
export type LoadBlock = 'net' | null;

export interface PlayContext {
  /** Läuft eine Netzpartie (oder steht der Rechner in einer Lobby)? */
  net: boolean;
  /** Gibt es eine begonnene Solopartie, die noch nicht entschieden ist? */
  running: boolean;
  /** Der Spielstand der Solopartie; null im Netz. */
  state: Pick<GameState, 'daily' | 'result'> | null;
}

/**
 * Speichern von Hand (Schnellspeicher und benannte Plätze). Der laufende Stand (auto) folgt eigenen
 * Regeln und ist hier nicht gemeint.
 *
 * Tagesdirektive: Für alle derselbe Auftrag, die beste Wertung des Tages zählt – deshalb gibt es dort
 * keine Stände von Hand, zu denen man zurückkehren könnte. Die Partie lässt sich unterbrechen und
 * fortsetzen (laufender Stand), aber nicht zurückdrehen.
 */
export function saveBlock(ctx: PlayContext): SaveBlock {
  if (ctx.net) return 'net';
  if (ctx.state?.result) return 'ended';
  if (!ctx.running || !ctx.state) return 'nogame';
  if (ctx.state.daily) return 'daily';
  return null;
}

/** Im Mehrspieler gibt es kein Laden: Der Stand gehört allen Rechnern gemeinsam (Gleichschritt). */
export function loadBlock(ctx: PlayContext): LoadBlock {
  return ctx.net ? 'net' : null;
}

/**
 * Darf dieser Platz in der jetzigen Lage geladen werden? Der laufende Stand einer Tagesdirektive lässt
 * sich nicht von Hand zurückholen, solange genau diese Partie gerade gespielt wird – sonst wäre er
 * doch ein Stand zum Zurückdrehen. „Fortsetzen“ im Titelbild bleibt davon unberührt.
 */
export function slotLoadBlock(slot: SlotInfo, ctx: PlayContext, currentRun: string | null): 'net' | 'unusable' | 'daily' | null {
  if (ctx.net) return 'net';
  if (slot.status !== 'ok') return 'unusable';
  if (slot.meta?.daily && ctx.running && ctx.state?.daily && slot.run !== null && slot.run === currentRun) return 'daily';
  return null;
}
