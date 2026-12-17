/**
 * Koop auf der Karte: Signale der Verbündeten als pulsierende Marken, ihre Agenten als kleine Rauten in
 * der Farbe ihres Konzerns (wartend), als Fortschrittsbogen (im Einsatz) oder als Punkt auf dem Weg.
 * Gezeichnet wird in Weltkoordinaten, nach den Sektoren; scale gleicht wie dort den Zoom aus.
 */
import { activePings, alliesOf, inAlliance } from '../game/coop';
import { FACTIONS } from '../game/data';
import type { FactionId, GameState, Sector } from '../game/types';

const TAU = Math.PI * 2;

export function drawCoopOverlay(
  g: CanvasRenderingContext2D, s: GameState, me: FactionId, time: number, dayFrac: number, scale: number, radius: (sec: Sector) => number,
): void {
  if (!s.coop || !inAlliance(s, me)) return;
  const byId = new Map(s.sectors.map((x) => [x.id, x]));

  // Agenten der Verbündeten.
  const idle = new Map<string, number>();
  const busy = new Map<string, number>();
  for (const f of alliesOf(s, me)) {
    const c = s.corps[f];
    if (!c.alive) continue;
    const color = FACTIONS[f].color;
    for (const a of c.agents) {
      const op = a.op;
      if (a.status === 'op' && op) {
        const to = byId.get(op.sector);
        const from = byId.get(op.from);
        if (!to) continue;
        const elapsed = op.total - op.daysLeft + dayFrac;
        if (elapsed < op.travel && from && op.travel > 0) {
          // Unterwegs: ein Punkt auf der Geraden zum Ziel, mit kurzem Schweif.
          const q = Math.min(1, elapsed / op.travel);
          for (let k = 4; k >= 0; k--) {
            const qq = Math.max(0, q - k * 0.025);
            g.globalAlpha = (1 - k / 5) * 0.75;
            g.fillStyle = color;
            g.beginPath();
            g.arc(from.x + (to.x - from.x) * qq, from.y + (to.y - from.y) * qq, (3.2 - k * 0.4) * scale, 0, TAU);
            g.fill();
          }
          g.globalAlpha = 1;
          continue;
        }
        // Im Einsatz: Bogen außen um den Sektor, in der Farbe des Verbündeten.
        const n = busy.get(to.id) ?? 0;
        busy.set(to.id, n + 1);
        const work = Math.max(1, op.total - op.travel);
        const p = Math.min(1, Math.max(0, (elapsed - op.travel) / work));
        const rr = (radius(to) + 26 + n * 4) * scale;
        g.lineWidth = 2 * scale;
        g.globalAlpha = 0.3;
        g.strokeStyle = color;
        g.beginPath();
        g.arc(to.x, to.y, rr, 0, TAU);
        g.stroke();
        g.globalAlpha = 0.95;
        g.beginPath();
        g.arc(to.x, to.y, rr, -Math.PI / 2, -Math.PI / 2 + p * TAU);
        g.stroke();
        g.globalAlpha = 1;
      } else {
        const at = byId.get(a.location);
        if (!at) continue;
        const n = idle.get(at.id) ?? 0;
        idle.set(at.id, n + 1);
        // Wartend: Raute rechts unten am Sektor (die eigenen stehen links unten).
        const ang = Math.PI * 0.18 - n * 0.4;
        const x = at.x + Math.cos(ang) * (radius(at) + 12) * scale;
        const y = at.y + Math.sin(ang) * (radius(at) + 12) * scale;
        const d = 4.2 * scale;
        g.fillStyle = color;
        g.strokeStyle = '#04070c';
        g.lineWidth = 1.2 * scale;
        g.beginPath();
        g.moveTo(x, y - d);
        g.lineTo(x + d * 0.85, y);
        g.lineTo(x, y + d);
        g.lineTo(x - d * 0.85, y);
        g.closePath();
        g.fill();
        g.stroke();
      }
    }
  }

  // Signale: pulsierende Ringe und eine Marke über dem Sektor.
  const stack = new Map<string, number>();
  for (const p of activePings(s)) {
    const sec = byId.get(p.sector);
    if (!sec) continue;
    const n = stack.get(sec.id) ?? 0;
    stack.set(sec.id, n + 1);
    const color = p.kind === 'help' ? '#ff4d5e' : '#ffc24a';
    const r0 = radius(sec) + 20;
    for (let i = 0; i < 2; i++) {
      const q = (time * 0.7 + i * 0.5 + n * 0.25) % 1;
      g.globalAlpha = (1 - q) * 0.75;
      g.strokeStyle = color;
      g.lineWidth = 2.2 * scale;
      g.beginPath();
      g.arc(sec.x, sec.y, (r0 + q * 26) * scale, 0, TAU);
      g.stroke();
    }
    g.globalAlpha = 1;
    // Marke: Fähnchen in der Farbe des Rufers mit „!“ (Hilfe) oder Fadenkreuz (Ziel).
    const mx = sec.x + (n * 20 - 0) * scale;
    const my = sec.y - (radius(sec) + 30 + Math.sin(time * 4 + n) * 2) * scale;
    const w = 8 * scale;
    g.fillStyle = '#04070c';
    g.strokeStyle = FACTIONS[p.corp].color;
    g.lineWidth = 2 * scale;
    g.beginPath();
    g.moveTo(mx, my + w * 1.5);
    g.lineTo(mx - w, my);
    g.lineTo(mx, my - w);
    g.lineTo(mx + w, my);
    g.closePath();
    g.fill();
    g.stroke();
    g.strokeStyle = color;
    g.fillStyle = color;
    g.lineWidth = 1.8 * scale;
    if (p.kind === 'help') {
      g.beginPath();
      g.moveTo(mx, my - w * 0.5);
      g.lineTo(mx, my + w * 0.15);
      g.stroke();
      g.beginPath();
      g.arc(mx, my + w * 0.5, 1.1 * scale, 0, TAU);
      g.fill();
    } else {
      g.beginPath();
      g.arc(mx, my, w * 0.38, 0, TAU);
      g.moveTo(mx - w * 0.62, my);
      g.lineTo(mx + w * 0.62, my);
      g.moveTo(mx, my - w * 0.62);
      g.lineTo(mx, my + w * 0.62);
      g.stroke();
    }
  }
  g.globalAlpha = 1;
}
