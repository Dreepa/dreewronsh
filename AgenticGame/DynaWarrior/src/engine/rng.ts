/**
 * Deterministischer Zufall (mulberry32). Der Zustand liegt im übergebenen
 * Objekt, damit er mit dem Spielstand gespeichert wird.
 */
export interface RngHolder {
  rng: number;
}

export function rand(h: RngHolder): number {
  h.rng = (h.rng + 0x6d2b79f5) | 0;
  let t = h.rng;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

/** Ganzzahl in [a, b]. */
export function randInt(h: RngHolder, a: number, b: number): number {
  return a + Math.floor(rand(h) * (b - a + 1));
}

export function pick<T>(h: RngHolder, arr: readonly T[]): T {
  return arr[Math.floor(rand(h) * arr.length)];
}

/** Zustandsloser Hash für rein visuelle Variation. */
export function hash(n: number): number {
  const x = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return x - Math.floor(x);
}
