/**
 * Übersetzungen. Jede Sprache ist ein Ordner unter locales/ mit einer JSON-Datei
 * je Namensraum (meta, ui, game, story, mods, legacy). Schlüssel sind flach: "top.credits".
 * Englisch ist Standard und Rückfall für fehlende Schlüssel.
 *
 * Neue Sprache: Ordner locales/en kopieren, umbenennen (z. B. "fr"), Werte
 * übersetzen. Platzhalter wie {name} und HTML-Tags wie <b> unverändert lassen.
 */

import { storage, STORAGE_KEYS } from '../storage';

type Dict = Record<string, string>;
export type Params = Record<string, string | number>;

const files = import.meta.glob('./locales/*/*.json', { eager: true, import: 'default' }) as Record<string, Dict>;

const dicts: Record<string, Dict> = {};
for (const [path, dict] of Object.entries(files)) {
  const m = /locales\/([^/]+)\/([^/]+)\.json$/.exec(path);
  if (!m) continue;
  const [, lang, ns] = m;
  const target = (dicts[lang] ??= {});
  for (const [k, v] of Object.entries(dict)) target[`${ns}.${k}`] = v;
}

export const DEFAULT_LANG = 'en';

/** Verfügbare Sprachen, Englisch zuerst. */
export const LANGS: { code: string; name: string }[] = Object.keys(dicts)
  .sort((a, b) => (a === DEFAULT_LANG ? -1 : b === DEFAULT_LANG ? 1 : a.localeCompare(b)))
  .map((code) => ({ code, name: dicts[code]['meta.name'] ?? code }));

let lang = DEFAULT_LANG;
let plural = new Intl.PluralRules(lang);
{
  const s = storage.get(STORAGE_KEYS.lang);
  if (s && dicts[s]) applyLang(s);
}

function applyLang(code: string): void {
  lang = code;
  plural = new Intl.PluralRules(code);
  if (typeof document !== 'undefined') document.documentElement.lang = code;
}

export function getLang(): string {
  return lang;
}

export function setLang(code: string): void {
  if (!dicts[code]) return;
  applyLang(code);
  // Ohne Speicher gilt die Wahl nur für diese Sitzung.
  storage.set(STORAGE_KEYS.lang, code);
}

export function hasKey(key: string): boolean {
  return dicts[lang]?.[key] !== undefined || dicts[DEFAULT_LANG]?.[key] !== undefined;
}

/**
 * Varianten für Texte mit Ortsbezug. Manche Texte nennen einen Schauplatz der Weltkarte beim Namen
 * („Bohrfeld Nord“, „Kantō“). Für andere Karten gibt es sie ein zweites Mal unter <Schlüssel>.<Variante>
 * (story.borehole.text.medi); t() nimmt die erste Variante, die es gibt, sonst den Schlüssel selbst.
 * Fehlt die Variante in der aktuellen Sprache, gilt die englische: lieber Englisch als der falsche Ort.
 *
 * Das ist reine Anzeige. Im Spielstand steht immer der Schlüssel ohne Variante; welche gilt, setzt die
 * Oberfläche je nach Karte der Partie (textVariants in maps.ts, gesetzt in Hud.render).
 */
let variants: readonly string[] = [];

export function setTextVariants(list: readonly string[]): void {
  variants = list;
}

export function getTextVariants(): readonly string[] {
  return variants;
}

function lookup(key: string): string | undefined {
  for (const v of variants) {
    const k = `${key}.${v}`;
    const hit = dicts[lang]?.[k] ?? dicts[DEFAULT_LANG]?.[k];
    if (hit !== undefined) return hit;
  }
  return dicts[lang]?.[key] ?? dicts[DEFAULT_LANG]?.[key];
}

export function t(key: string, params?: Params): string {
  const raw = (variants.length ? lookup(key) : (dicts[lang]?.[key] ?? dicts[DEFAULT_LANG]?.[key])) ?? key;
  if (!params) return glue(raw);
  return glue(raw.replace(/\{(\w+)\}/g, (m, name: string) => (name in params ? String(params[name]) : m)));
}

/**
 * Hält zusammen, was am Zeilenende nicht getrennt werden darf: „50 %“, im Französischen auch „mot :“,
 * „mot ?“ und « mot ». Aus dem gewöhnlichen wird ein geschütztes Leerzeichen; Übersetzer müssen es nicht tippen.
 */
function glue(text: string): string {
  return text.replace(/(\S) (?=[%:;?!»](?:[\s<.,)]|$))/g, '$1\u00a0').replace(/« (?=\S)/g, '«\u00a0');
}

const CJK = /^(ja|zh|ko)/;

/** Trenner zwischen einer Bezeichnung und ihrem Wert („Rating: X“, « Notation : X », 「格付け：X」). */
export function colon(): string {
  return CJK.test(lang) ? '：' : lang.startsWith('fr') ? '\u00a0: ' : ': ';
}

/** Zählt Namen auf: mit Komma, in CJK mit dem dort üblichen Aufzählungszeichen. */
export function listJoin(items: readonly string[]): string {
  return items.join(CJK.test(lang) ? '、' : ', ');
}

/** Abstand zwischen zwei aneinandergehängten Sätzen; CJK setzt nach dem Satzzeichen keinen. */
export function sentenceGap(): string {
  return CJK.test(lang) ? '' : ' ';
}

/** Mehrzahlformen: sucht key_one, key_few … und fällt auf key_other zurück. {n} ist immer gesetzt. */
export function tn(key: string, n: number, params?: Params): string {
  const form = `${key}_${plural.select(n)}`;
  return t(hasKey(form) ? form : `${key}_other`, { n, ...params });
}

export function fmtNum(n: number): string {
  return Math.round(n).toLocaleString(lang);
}

const EPOCH = Date.UTC(2091, 2, 1);

/** Spieldatum; short lässt das Jahr weg. */
export function fmtDate(day: number, short = false): string {
  return new Intl.DateTimeFormat(lang, {
    day: '2-digit',
    month: '2-digit',
    year: short ? undefined : 'numeric',
    timeZone: 'UTC',
  }).format(new Date(EPOCH + day * 86400000));
}

/** Anzeigename eines Sektors. Der Spielstand speichert nur die Kennung. */
export function sectorName(sec: { id: string; name?: string }): string {
  const key = `game.sector.${sec.id}`;
  return hasKey(key) ? t(key) : (sec.name ?? sec.id);
}

/** Alle Schlüssel einer Sprache, für Vollständigkeitsprüfungen. */
export function allKeys(code: string): Record<string, string> {
  return dicts[code] ?? {};
}
