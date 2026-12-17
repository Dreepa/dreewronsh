export class Camera {
  x = 0;
  y = 0;
  zoom = 1;
  viewW = 1;
  viewH = 1;
  minZoom = 0.35;
  maxZoom = 3;

  toWorld(sx: number, sy: number): { x: number; y: number } {
    return {
      x: (sx - this.viewW / 2) / this.zoom + this.x,
      y: (sy - this.viewH / 2) / this.zoom + this.y,
    };
  }

  toScreen(wx: number, wy: number): { x: number; y: number } {
    return {
      x: (wx - this.x) * this.zoom + this.viewW / 2,
      y: (wy - this.y) * this.zoom + this.viewH / 2,
    };
  }

  panScreen(dx: number, dy: number): void {
    this.x -= dx / this.zoom;
    this.y -= dy / this.zoom;
  }

  /** Zoomt so, dass der Weltpunkt unter dem Cursor stehen bleibt. */
  zoomAt(sx: number, sy: number, factor: number): void {
    const before = this.toWorld(sx, sy);
    this.zoom = Math.max(this.minZoom, Math.min(this.maxZoom, this.zoom * factor));
    const after = this.toWorld(sx, sy);
    this.x += before.x - after.x;
    this.y += before.y - after.y;
  }

  /** Passt ein Welt-Rechteck in einen Bildschirmausschnitt ein. */
  fit(worldW: number, worldH: number, area: { x: number; y: number; w: number; h: number }): void {
    this.zoom = Math.max(this.minZoom, Math.min(area.w / worldW, area.h / worldH));
    const cx = area.x + area.w / 2;
    const cy = area.y + area.h / 2;
    this.x = worldW / 2 - (cx - this.viewW / 2) / this.zoom;
    this.y = worldH / 2 - (cy - this.viewH / 2) / this.zoom;
  }
}
