/**
 * Zeitquelle und Zeitgeber des Netzcodes. Alles, was im Netzcode wartet, geht über diese
 * Schnittstelle – so laufen Tests mit einer virtuellen Uhr in Millisekunden statt Minuten
 * und sind wiederholbar. Die Zeit beeinflusst nur das Tempo, nie den Spielzustand.
 */

export type TimerHandle = unknown;

export interface Scheduler {
  /** Monotone Zeit in Millisekunden. */
  now(): number;
  setTimeout(fn: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
}

/** Echte Uhr und echte Zeitgeber. */
export const realScheduler: Scheduler = {
  now: () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

interface VirtualTimer {
  at: number;
  seq: number;
  fn: () => void;
}

/**
 * Virtuelle Uhr: Zeitgeber feuern in der Reihenfolge (Zeitpunkt, Anlage), sobald die Zeit
 * mit `advance`/`runUntil` vorgestellt wird.
 */
export class VirtualScheduler implements Scheduler {
  private time = 0;
  private seq = 0;
  private timers: VirtualTimer[] = [];

  now(): number {
    return this.time;
  }

  setTimeout(fn: () => void, ms: number): TimerHandle {
    const timer: VirtualTimer = { at: this.time + Math.max(0, Number.isFinite(ms) ? ms : 0), seq: this.seq++, fn };
    // Sortiert einfügen; gleiche Zeitpunkte behalten die Reihenfolge ihrer Anlage.
    let i = this.timers.length;
    while (i > 0 && this.timers[i - 1].at > timer.at) i--;
    this.timers.splice(i, 0, timer);
    return timer;
  }

  clearTimeout(handle: TimerHandle): void {
    const i = this.timers.indexOf(handle as VirtualTimer);
    if (i >= 0) this.timers.splice(i, 1);
  }

  get pending(): number {
    return this.timers.length;
  }

  /** Führt den nächsten fälligen Zeitgeber aus, sofern er nicht nach `limit` liegt. */
  private step(limit: number): boolean {
    const next = this.timers[0];
    if (!next || next.at > limit) return false;
    this.timers.shift();
    this.time = Math.max(this.time, next.at);
    next.fn();
    return true;
  }

  /** Stellt die Uhr um `ms` vor und führt alles aus, was bis dahin fällig wird. */
  advance(ms: number): void {
    const end = this.time + ms;
    while (this.step(end)) {
      /* weiter */
    }
    this.time = end;
  }

  /**
   * Lässt die Uhr laufen, bis `done()` wahr wird oder `maxMs` verstrichen sind.
   * Liefert, ob die Bedingung erreicht wurde.
   */
  runUntil(done: () => boolean, maxMs: number): boolean {
    const end = this.time + maxMs;
    while (!done()) {
      if (!this.step(end)) {
        this.time = end;
        return done();
      }
    }
    return true;
  }
}

/** Kleiner typisierter Ereignisverteiler ohne Abhängigkeiten. */
export class Signal<T> {
  private listeners: ((event: T) => void)[] = [];

  on(fn: (event: T) => void): () => void {
    this.listeners.push(fn);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== fn);
    };
  }

  emit(event: T): void {
    for (const l of this.listeners.slice()) l(event);
  }

  clear(): void {
    this.listeners = [];
  }
}

/** Deterministischer Zufall (mulberry32) für Netzsimulation und Tests – nie für Spielzustand. */
export function seededRandom(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
