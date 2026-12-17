/** Obergrenze der Bilder je Sekunde; 0 = jedes Bild, das der Bildschirm anbietet. */
let frameLimit = 0;

/** Begrenzt die Bildrate (z. B. 30 oder 60), 0 hebt die Grenze auf. Gilt ab dem nächsten Bild. */
export function setFrameLimit(fps: number): void {
  frameLimit = Number.isFinite(fps) && fps > 0 ? Math.max(10, Math.min(240, fps)) : 0;
}

/** Soll dieses Bild gerechnet werden? elapsed = Millisekunden seit dem letzten gerechneten Bild. */
export function frameDue(elapsed: number, limit: number): boolean {
  // Etwas Luft: Sonst fiele bei 60 Hz und Grenze 60 jedes zweite Bild knapp durch.
  return limit <= 0 || elapsed >= 1000 / limit - 4;
}

/** Hauptschleife: update(dt in Sekunden) und render(Zeit in Sekunden). */
export function startLoop(update: (dt: number) => void, render: (time: number) => void): void {
  let last = performance.now();
  const frame = (now: number) => {
    requestAnimationFrame(frame);
    if (!frameDue(now - last, frameLimit)) return;
    // Nach Tab-Wechsel keine Riesensprünge simulieren.
    const dt = Math.min(0.25, (now - last) / 1000);
    last = now;
    update(dt);
    render(now / 1000);
  };
  requestAnimationFrame(frame);
}
