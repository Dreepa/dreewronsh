/**
 * Eine Sitzung besitzt, was zwischen Oberfläche und Simulation liegt: welcher Konzern lokal
 * gespielt wird, wie Kommandos ihren Weg in den Spielstand finden und wann Tage vergehen.
 *
 * Die Oberfläche (main.ts, hud.ts) kennt nur diese Schnittstelle. Hier steht die SoloSession:
 * Kommandos gelten sofort, die Uhr läuft lokal. Die Netzsitzung (NetSession in netSession.ts)
 * setzt dieselbe Schnittstelle im Gleichschritt um: issue() reicht das Kommando an die
 * Netzschicht, und ein Tag vergeht erst, wenn die Züge aller Spieler vorliegen.
 */
import { applyCommand, applyTurn } from './game/commands';
import { isBlocked } from './game/sim';
import type { Command, FactionId, GameState } from './game/types';

/** Sekunden pro Spieltag bei einfachem Tempo. */
export const DAY_SECONDS = 2;

export interface Session {
  readonly kind: 'solo' | 'net';
  /** Der Spielstand. Die Oberfläche liest ihn, ändert ihn aber nie selbst. */
  readonly state: GameState;
  /** Der Konzern, den dieser Rechner führt. */
  readonly localCorp: FactionId;
  /** Darf dieser Rechner Tempo und Pause frei wählen? Im Netz entscheidet die Sitzung. */
  readonly ownsClock: boolean;
  readonly speed: number;
  readonly paused: boolean;
  setSpeed(speed: number): void;
  setPaused(paused: boolean): void;
  /**
   * Gibt ein Kommando des lokalen Spielers aus. Liefert false, wenn es sofort als unzulässig
   * erkannt wurde. Im Netz heißt true nur „abgeschickt“: Es wirkt erst in einem späteren Zug.
   */
  issue(cmd: Command): boolean;
  /**
   * Treibt die Uhr um dt Sekunden. hold: Die Oberfläche bittet um Stillstand (ein Dialog ist offen);
   * nur Sitzungen mit eigener Uhr richten sich danach. Liefert die Zahl der vergangenen Tage.
   */
  update(dt: number, hold: boolean): number;
  /** Anteil des laufenden Tages, 0..1, für Animationen zwischen zwei Tagen. */
  dayFraction(): number;
  /**
   * Nur Sitzungen, deren Stand sich ohne Zutun der Oberfläche ändert (Netz): Hat sich seit dem
   * letzten Aufruf etwas geändert, das neu gezeichnet werden muss, auch ohne dass ein Tag verging?
   */
  takeDirty?(): boolean;
  /** Beendet die Sitzung (Verbindungen schließen). */
  dispose(): void;
}

/** Eine Partie auf diesem Rechner allein: Kommandos gelten sofort, die Uhr gehört dem Spieler. */
export class SoloSession implements Session {
  readonly kind = 'solo' as const;
  readonly ownsClock = true;
  speed = 1;
  paused = true;
  private clock = 0;

  constructor(readonly state: GameState, readonly localCorp: FactionId) {}

  setSpeed(speed: number): void {
    this.speed = speed;
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
  }

  issue(cmd: Command): boolean {
    return applyCommand(this.state, cmd);
  }

  update(dt: number, hold: boolean): number {
    const s = this.state;
    if (this.paused || hold || s.result || isBlocked(s)) return 0;
    this.clock += dt * this.speed;
    let days = 0;
    while (this.clock >= DAY_SECONDS && !s.result && !isBlocked(s)) {
      this.clock -= DAY_SECONDS;
      // Derselbe Weg wie im Netz: ein Zug ohne weitere Kommandos, dann der Tag.
      applyTurn(s);
      days++;
    }
    return days;
  }

  dayFraction(): number {
    return Math.min(1, this.clock / DAY_SECONDS);
  }

  dispose(): void {
    // Nichts zu schließen.
  }
}
