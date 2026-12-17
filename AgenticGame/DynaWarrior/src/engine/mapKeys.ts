import type { Camera } from './camera';

/** Was sich mit gehaltenen Tasten tun lässt: die Karte schieben und zoomen. */
export type HeldAction = 'panUp' | 'panDown' | 'panLeft' | 'panRight' | 'zoomIn' | 'zoomOut';

export interface MapKeysOptions {
  /** Welche Aktion hinter einer Taste (KeyboardEvent.code) liegt; null = keine der gehaltenen. */
  actionOf(code: string): HeldAction | null;
  /** Darf die Karte gerade bewegt werden (kein Dialog offen)? */
  active(): boolean;
  keyScroll(): boolean;
  edgeScroll(): boolean;
  /** Faktor auf das Tempo; 1 = Vorgabe. */
  speed(): number;
  /** Nach jeder Bewegung der Kamera. */
  moved(): void;
}

/** Bildpunkte je Sekunde bei Tempo 1. */
export const PAN_SPEED = 720;
/** Breite des Randstreifens, in dem der Mauszeiger die Karte schiebt. */
export const EDGE_SIZE = 6;
/** Zoom je Sekunde bei gehaltener Taste (Faktor). */
const ZOOM_RATE = 2.2;

/** Richtung (−1, 0, 1 je Achse) für einen Zeiger am Rand eines Fensters der Größe w × h. */
export function edgeDirection(x: number, y: number, w: number, h: number, size = EDGE_SIZE): { x: number; y: number } {
  return { x: x <= size ? -1 : x >= w - 1 - size ? 1 : 0, y: y <= size ? -1 : y >= h - 1 - size ? 1 : 0 };
}

/** Tippt der Spieler gerade Text (Name, Adresse, Chat)? Regler und Schalter zählen nicht. */
export function isTyping(target: EventTarget | null): boolean {
  if (typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) return false;
  if (target instanceof HTMLTextAreaElement || target.isContentEditable) return true;
  return target instanceof HTMLInputElement && !['range', 'checkbox', 'radio', 'button'].includes(target.type);
}

/**
 * Bewegen der Karte ohne Ziehen: mit gehaltenen Tasten und, wenn eingeschaltet, mit dem Mauszeiger
 * am Fensterrand. update(dt) läuft einmal je Bild aus der Hauptschleife.
 */
export class MapKeys {
  private held = new Set<string>();
  /** Zeigerposition im Fenster; null, solange der Zeiger draußen ist oder das Fenster keinen Fokus hat. */
  private pointer: { x: number; y: number } | null = null;

  constructor(private cam: Camera, private opts: MapKeysOptions) {
    window.addEventListener('keydown', (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey || isTyping(e.target)) return;
      if (!opts.actionOf(e.code) || !opts.active()) return;
      this.held.add(e.code);
      // Pfeiltasten und Bild auf/ab sollen nichts im Fenster rollen.
      e.preventDefault();
    });
    window.addEventListener('keyup', (e) => this.held.delete(e.code));
    // Wer das Fenster verlässt, lässt keine Taste hängen.
    window.addEventListener('blur', () => {
      this.held.clear();
      this.pointer = null;
    });
    window.addEventListener('pointermove', (e) => {
      this.pointer = { x: e.clientX, y: e.clientY };
    });
    document.documentElement.addEventListener('pointerleave', () => {
      this.pointer = null;
    });
  }

  update(dt: number): void {
    const { opts, cam } = this;
    if (!opts.active()) {
      // Eine Taste, die vor dem Dialog gedrückt war, gilt danach nicht weiter.
      this.held.clear();
      return;
    }
    let dx = 0;
    let dy = 0;
    let zoom = 0;
    for (const code of this.held) {
      const a = opts.actionOf(code);
      if (a === 'zoomIn') zoom += 1;
      else if (a === 'zoomOut') zoom -= 1;
      else if (!opts.keyScroll()) continue;
      else if (a === 'panUp') dy -= 1;
      else if (a === 'panDown') dy += 1;
      else if (a === 'panLeft') dx -= 1;
      else if (a === 'panRight') dx += 1;
    }
    if (opts.edgeScroll() && this.pointer && document.hasFocus()) {
      const edge = edgeDirection(this.pointer.x, this.pointer.y, window.innerWidth, window.innerHeight);
      dx += edge.x;
      dy += edge.y;
    }
    dx = Math.sign(dx);
    dy = Math.sign(dy);
    if (!dx && !dy && !zoom) return;
    if (dx || dy) {
      // Schräg nicht schneller als gerade.
      const len = Math.hypot(dx, dy);
      const step = PAN_SPEED * opts.speed() * dt;
      // Die Kamera läuft in Tastenrichtung, die Karte also entgegen.
      cam.panScreen((-dx / len) * step, (-dy / len) * step);
    }
    if (zoom) cam.zoomAt(cam.viewW / 2, cam.viewH / 2, Math.pow(ZOOM_RATE, zoom * dt));
    opts.moved();
  }
}
