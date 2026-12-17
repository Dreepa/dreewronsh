import type { Camera } from './camera';

export interface InputHandlers {
  click(wx: number, wy: number): void;
  hover(wx: number, wy: number): void;
}

/** Wie die Maus die Karte bewegt. Wird bei jeder Bewegung neu gelesen, gilt also sofort. */
export interface MapInputOptions {
  /** Ziehen bewegt die Kamera in Zugrichtung statt die Karte (die Karte läuft dann entgegen). */
  invertDrag: boolean;
  /** Rad nach vorn verkleinert statt zu vergrößern. */
  invertZoom: boolean;
  /** Faktor auf die Empfindlichkeit des Rads; 1 = Vorgabe. */
  zoomSpeed: number;
}

const DEFAULT_OPTIONS: MapInputOptions = { invertDrag: false, invertZoom: false, zoomSpeed: 1 };

/** Zoomfaktor für eine Raddrehung. deltaY < 0 ist „nach vorn“. */
export function wheelFactor(deltaY: number, opts: Pick<MapInputOptions, 'invertZoom' | 'zoomSpeed'>): number {
  // Ein Raster eines gewöhnlichen Mausrads sind 100 Einheiten; mehr als drei auf einmal zählen nicht.
  const d = Math.max(-300, Math.min(300, deltaY)) * (opts.invertZoom ? -1 : 1);
  return Math.exp(-d * 0.0012 * opts.zoomSpeed);
}

/** Zeiger- und Radsteuerung für die Karte: Ziehen = verschieben, Rad = Zoom. */
export function attachMapInput(canvas: HTMLCanvasElement, cam: Camera, h: InputHandlers, options: () => MapInputOptions = () => DEFAULT_OPTIONS): void {
  let down = false;
  let dragged = false;
  let lastX = 0;
  let lastY = 0;
  let startX = 0;
  let startY = 0;

  canvas.addEventListener('pointerdown', (e) => {
    down = true;
    dragged = false;
    lastX = startX = e.clientX;
    lastY = startY = e.clientY;
    canvas.setPointerCapture(e.pointerId);
  });

  canvas.addEventListener('pointermove', (e) => {
    if (down) {
      if (!dragged && Math.hypot(e.clientX - startX, e.clientY - startY) > 5) dragged = true;
      if (dragged) {
        const dir = options().invertDrag ? -1 : 1;
        cam.panScreen((e.clientX - lastX) * dir, (e.clientY - lastY) * dir);
      }
      lastX = e.clientX;
      lastY = e.clientY;
    }
    const w = cam.toWorld(e.clientX, e.clientY);
    h.hover(w.x, w.y);
  });

  canvas.addEventListener('pointerup', (e) => {
    if (down && !dragged) {
      const w = cam.toWorld(e.clientX, e.clientY);
      h.click(w.x, w.y);
    }
    down = false;
  });

  canvas.addEventListener('pointercancel', () => {
    down = false;
  });

  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      // Zeilen- und seitenweises Rollen (deltaMode 1/2) auf Bildpunkte umrechnen.
      const unit = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 300 : 1;
      cam.zoomAt(e.clientX, e.clientY, wheelFactor(e.deltaY * unit, options()));
    },
    { passive: false },
  );
}
