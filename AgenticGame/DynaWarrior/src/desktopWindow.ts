/**
 * Das Fenster des Spiels: Vollbild, Größe der Oberfläche, Beenden.
 *
 * Im Desktop-Programm läuft das über die Brücke window.dwDesktop.win (desktop/preload.cjs). Im Browser
 * (Entwicklung) gibt es Vollbild über die Schnittstelle des Browsers, aber weder eine einstellbare
 * Oberflächengröße noch „Beenden“.
 */
import { effectiveUiScale } from './settings';

interface WindowBridge {
  isFullscreen(): Promise<{ fullscreen: boolean }>;
  setFullscreen(on: boolean): Promise<{ ok: boolean; fullscreen: boolean }>;
  onFullscreen(listener: (on: boolean) => void): () => void;
  setZoom(factor: number): number;
  getZoom(): number;
  quit(): Promise<{ ok: boolean }>;
}

function bridge(): WindowBridge | null {
  const win = (globalThis as { dwDesktop?: { win?: Partial<WindowBridge> } }).dwDesktop?.win;
  if (!win || typeof win.setFullscreen !== 'function' || typeof win.setZoom !== 'function' || typeof win.quit !== 'function') return null;
  return win as WindowBridge;
}

const desk = bridge();

export const gameWindow = {
  /** Läuft das Spiel im Desktop-Programm (mit Fenstersteuerung)? */
  desktop: desk !== null,

  async isFullscreen(): Promise<boolean> {
    if (desk) {
      try {
        return (await desk.isFullscreen()).fullscreen === true;
      } catch {
        return false;
      }
    }
    return typeof document !== 'undefined' && document.fullscreenElement !== null;
  },

  /** Schaltet Vollbild ein oder aus und liefert, was danach gilt. */
  async setFullscreen(on: boolean): Promise<boolean> {
    try {
      if (desk) return (await desk.setFullscreen(on)).fullscreen === true;
      if (on) await document.documentElement.requestFullscreen();
      else if (document.fullscreenElement) await document.exitFullscreen();
    } catch {
      // Abgelehnt (z. B. ohne Nutzergeste): Es bleibt, wie es ist.
    }
    return this.isFullscreen();
  },

  /** Meldet jeden Wechsel, wer ihn auch ausgelöst hat (F11, Alt+Enter, der Dialog). */
  onFullscreen(listener: (on: boolean) => void): void {
    if (desk) {
      try {
        desk.onFullscreen(listener);
      } catch {
        // Ältere Brücke: Dann zeigt der Dialog den Stand beim Öffnen.
      }
      return;
    }
    if (typeof document !== 'undefined') document.addEventListener('fullscreenchange', () => listener(document.fullscreenElement !== null));
  },

  /**
   * Stellt die Größe der Oberfläche ein und liefert, was wirklich gilt: Vergrößert wird nur, solange
   * dem Spiel die Mindestfläche bleibt (effectiveUiScale). Im Browser bleibt es bei 1.
   */
  applyScale(wanted: number): number {
    if (!desk) return 1;
    try {
      const now = desk.getZoom() || 1;
      // Maße des Fensters in unvergrößerten Punkten.
      const scale = effectiveUiScale(wanted, window.innerWidth * now, window.innerHeight * now);
      if (Math.abs(scale - now) > 0.001) desk.setZoom(scale);
      return scale;
    } catch {
      return 1;
    }
  },

  /** Schließt das Programm auf dem regulären Weg (der laufende Stand wird vorher abgelegt). */
  quit(): void {
    void desk?.quit().catch(() => undefined);
  },
};
