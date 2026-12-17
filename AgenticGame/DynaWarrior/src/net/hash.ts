/**
 * Schneller, stabiler Hash über JSON-artige Zustände.
 *
 * Der Hash hängt nur vom Inhalt ab, nicht von der Reihenfolge, in der Schlüssel in
 * Objekte eingefügt wurden. Er folgt den Regeln von JSON: `undefined`-Felder und
 * Funktionen zählen nicht, `NaN`/`Infinity` zählen wie `null`, `-0` wie `0`. Damit gilt
 * `hashState(x) === hashState(JSON.parse(JSON.stringify(x)))` – ein Zustand, der per
 * Snapshot übertragen wurde, hat denselben Hash wie das Original.
 *
 * Kein kryptografischer Hash: Er erkennt Abweichungen, schützt aber nicht vor Absicht.
 */

const TAG_NULL = 1;
const TAG_TRUE = 2;
const TAG_FALSE = 3;
const TAG_INT = 4;
const TAG_FLOAT = 5;
const TAG_STRING = 6;
const TAG_ARRAY = 7;
const TAG_OBJECT = 8;

const MAX_DEPTH = 256;

const floatView = new DataView(new ArrayBuffer(8));

class Hasher {
  private h1 = 0xdeadbeef | 0;
  private h2 = 0x41c6ce57 | 0;

  word(v: number): void {
    let a = Math.imul(this.h1 ^ v, 0x85ebca6b);
    a = (a << 13) | (a >>> 19);
    let b = Math.imul(this.h2 ^ v, 0xc2b2ae35);
    b = (b << 17) | (b >>> 15);
    this.h1 = (Math.imul(a, 5) + 0xe6546b64 + b) | 0;
    this.h2 = (Math.imul(b, 5) + 0x561ccd1b + this.h1) | 0;
  }

  text(s: string): void {
    this.word(s.length);
    for (let i = 0; i < s.length; i++) this.word(s.charCodeAt(i));
  }

  digest(): string {
    let a = this.h1;
    let b = this.h2;
    a = Math.imul(a ^ (a >>> 16), 0x85ebca6b) ^ Math.imul(b ^ (b >>> 13), 0xc2b2ae35);
    b = Math.imul(b ^ (b >>> 16), 0x85ebca6b) ^ Math.imul(a ^ (a >>> 13), 0xc2b2ae35);
    a ^= a >>> 16;
    b ^= b >>> 15;
    return hex32(a) + hex32(b);
  }
}

function hex32(v: number): string {
  return (v >>> 0).toString(16).padStart(8, '0');
}

/** Zählt ein Wert in JSON? (`undefined`, Funktionen und Symbole fallen in Objekten weg.) */
function isAbsent(value: unknown): boolean {
  return value === undefined || typeof value === 'function' || typeof value === 'symbol';
}

function unwrap(value: unknown): unknown {
  if (typeof value === 'object' && value !== null && typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    return (value as { toJSON: () => unknown }).toJSON();
  }
  return value;
}

function feed(h: Hasher, input: unknown, depth: number, skip: ReadonlySet<string> | null): void {
  const value = unwrap(input);
  if (value === null || isAbsent(value)) {
    h.word(TAG_NULL);
    return;
  }
  switch (typeof value) {
    case 'boolean':
      h.word(value ? TAG_TRUE : TAG_FALSE);
      return;
    case 'number':
      if (!Number.isFinite(value)) {
        h.word(TAG_NULL);
      } else if (Number.isInteger(value) && value >= -0x80000000 && value <= 0x7fffffff) {
        h.word(TAG_INT);
        h.word(value | 0);
      } else {
        floatView.setFloat64(0, value, true);
        h.word(TAG_FLOAT);
        h.word(floatView.getInt32(0, true));
        h.word(floatView.getInt32(4, true));
      }
      return;
    case 'string':
      h.word(TAG_STRING);
      h.text(value);
      return;
    case 'bigint':
      throw new TypeError('hashState: BigInt ist kein JSON');
    default:
      break;
  }
  if (depth >= MAX_DEPTH) throw new RangeError('hashState: Zustand ist zu tief verschachtelt oder zyklisch');
  if (Array.isArray(value)) {
    h.word(TAG_ARRAY);
    h.word(value.length);
    for (let i = 0; i < value.length; i++) feed(h, value[i], depth + 1, null);
    return;
  }
  const obj = value as Record<string, unknown>;
  const keys: string[] = [];
  for (const key of Object.keys(obj)) {
    if (isAbsent(obj[key])) continue;
    if (skip !== null && skip.has(key)) continue;
    keys.push(key);
  }
  keys.sort();
  h.word(TAG_OBJECT);
  h.word(keys.length);
  for (const key of keys) {
    h.text(key);
    feed(h, obj[key], depth + 1, null);
  }
}

export interface HashOptions {
  /**
   * Schlüssel der obersten Ebene, die nicht in den Hash eingehen (z. B. ein Protokoll mit
   * übersetzten Texten, das sich je nach Sprache des Spielers unterscheidet).
   */
  skipKeys?: readonly string[];
}

/** Hash eines JSON-artigen Werts als 16 Hexziffern. */
export function hashState(value: unknown, options: HashOptions = {}): string {
  const h = new Hasher();
  const skip = options.skipKeys && options.skipKeys.length > 0 ? new Set(options.skipKeys) : null;
  feed(h, value, 0, skip);
  return h.digest();
}

/** Hash einer Zeichenkette als 16 Hexziffern. */
export function hashString(text: string): string {
  const h = new Hasher();
  h.text(text);
  return h.digest();
}

/** JSON-Text mit sortierten Schlüsseln, zum Vergleichen und Fehlersuchen. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value, 0)) ?? 'null';
}

function canonicalize(input: unknown, depth: number): unknown {
  const value = unwrap(input);
  if (typeof value !== 'object' || value === null) return value;
  if (depth >= MAX_DEPTH) throw new RangeError('canonicalJson: Zustand ist zu tief verschachtelt oder zyklisch');
  if (Array.isArray(value)) return value.map((item) => canonicalize(item, depth + 1));
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(value).sort()) out[key] = canonicalize((value as Record<string, unknown>)[key], depth + 1);
  return out;
}

/**
 * Nennt die ersten Pfade, an denen sich zwei Zustände unterscheiden. Hilft, nach einer
 * gemeldeten Abweichung die Ursache zu finden (z. B. in einem Test mit zwei Zuständen).
 */
export function diffStates(a: unknown, b: unknown, limit: number = 20): string[] {
  const out: string[] = [];
  diffWalk(a, b, '$', out, limit, 0);
  return out;
}

function show(value: unknown): string {
  const text = JSON.stringify(value) ?? 'undefined';
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
}

function diffWalk(a: unknown, b: unknown, path: string, out: string[], limit: number, depth: number): void {
  if (out.length >= limit) return;
  const av = isAbsent(a) ? undefined : unwrap(a);
  const bv = isAbsent(b) ? undefined : unwrap(b);
  const aObj = typeof av === 'object' && av !== null;
  const bObj = typeof bv === 'object' && bv !== null;
  if (!aObj || !bObj || Array.isArray(av) !== Array.isArray(bv) || depth >= MAX_DEPTH) {
    if (hashState(av ?? null) !== hashState(bv ?? null) || (av === undefined) !== (bv === undefined)) {
      out.push(`${path}: ${show(av)} != ${show(bv)}`);
    }
    return;
  }
  if (Array.isArray(av) && Array.isArray(bv)) {
    if (av.length !== bv.length) out.push(`${path}.length: ${av.length} != ${bv.length}`);
    for (let i = 0; i < Math.min(av.length, bv.length); i++) diffWalk(av[i], bv[i], `${path}[${i}]`, out, limit, depth + 1);
    return;
  }
  const ao = av as Record<string, unknown>;
  const bo = bv as Record<string, unknown>;
  const keys = new Set([...Object.keys(ao), ...Object.keys(bo)]);
  for (const key of [...keys].sort()) diffWalk(ao[key], bo[key], `${path}.${key}`, out, limit, depth + 1);
}
