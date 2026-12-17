import { hash } from '../engine/rng';
import { CLASSES, RESONANCE_COLOR } from '../game/data';
import type { Agent } from '../game/types';

/** Prozedural erzeugte Bilder: Agentenporträts und Ereignisbanner. Keine Bilddateien. */

const TAU = Math.PI * 2;
const portraitCache = new Map<number, string>();
const bannerCache = new Map<string, string>();

function canvas(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return [c, c.getContext('2d')!];
}

export function portrait(a: Agent): string {
  const cached = portraitCache.get(a.id);
  if (cached) return cached;
  const S = 112;
  const [c, g] = canvas(S, S);
  const col = CLASSES[a.cls].color;
  const h = (n: number) => hash(a.id * 13.37 + n * 7.1);

  // Hintergrund: Leuchtreklame hinter Regen.
  const bg = g.createLinearGradient(0, 0, S, S);
  bg.addColorStop(0, '#0b1420');
  bg.addColorStop(1, '#04070c');
  g.fillStyle = bg;
  g.fillRect(0, 0, S, S);
  const halo = g.createRadialGradient(S * (0.3 + h(1) * 0.4), S * 0.35, 2, S / 2, S * 0.4, S * 0.7);
  halo.addColorStop(0, col + '66');
  halo.addColorStop(1, col + '00');
  g.fillStyle = halo;
  g.fillRect(0, 0, S, S);
  g.fillStyle = col + '30';
  for (let i = 0; i < 5; i++) g.fillRect(h(20 + i) * S, h(30 + i) * S * 0.6, 3 + h(40 + i) * 22, 2);

  const cx = S / 2;
  const headW = 20 + h(2) * 4;
  const headH = 26 + h(3) * 4;
  const cy = 46;
  const skin = '#1b2634';
  const dark = '#0c131c';
  const hair = Math.floor(h(4) * 5);

  // Haare hinter dem Kopf.
  g.fillStyle = dark;
  if (hair === 2) {
    g.beginPath();
    g.ellipse(cx, cy + 8, headW + 8, headH + 16, 0, 0, TAU);
    g.fill();
  } else if (hair === 4) {
    g.beginPath();
    g.ellipse(cx, cy + 4, headW + 11, headH + 12, 0, 0, TAU);
    g.fill();
  }

  // Schultern und Kragen.
  g.fillStyle = '#0f1823';
  g.beginPath();
  g.moveTo(4, S);
  g.quadraticCurveTo(10, 78, cx - 12, 74);
  g.lineTo(cx + 12, 74);
  g.quadraticCurveTo(S - 10, 78, S - 4, S);
  g.closePath();
  g.fill();
  g.strokeStyle = col + '88';
  g.lineWidth = 1.5;
  g.stroke();
  g.fillStyle = '#141e2b';
  g.fillRect(cx - 9, cy + headH - 8, 18, 18);
  g.strokeStyle = col;
  g.lineWidth = 1;
  g.beginPath();
  g.moveTo(cx - 12, 76);
  g.lineTo(cx, 92);
  g.lineTo(cx + 12, 76);
  g.stroke();

  // Kopf mit Kantenlicht.
  g.fillStyle = skin;
  g.beginPath();
  g.ellipse(cx, cy, headW, headH, 0, 0, TAU);
  g.fill();
  g.strokeStyle = col;
  g.lineWidth = 2;
  g.beginPath();
  g.ellipse(cx, cy, headW, headH, 0, -1.2, 1.1);
  g.stroke();
  g.fillStyle = 'rgba(0,0,0,0.35)';
  g.beginPath();
  g.ellipse(cx - 6, cy + 2, headW - 6, headH - 3, 0, 0, TAU);
  g.fill();

  // Frisur vor dem Kopf.
  g.fillStyle = dark;
  if (hair === 1) {
    g.beginPath();
    g.ellipse(cx, cy - headH * 0.62, headW + 1, headH * 0.5, 0, Math.PI, TAU);
    g.fill();
    g.fillRect(cx - headW - 1, cy - headH * 0.65, headW * 2 + 2, 8);
  } else if (hair === 2) {
    g.beginPath();
    g.ellipse(cx, cy - headH * 0.55, headW + 2, headH * 0.55, 0, Math.PI, TAU);
    g.fill();
  } else if (hair === 3) {
    g.fillRect(cx - 5, cy - headH - 9, 10, headH * 0.75);
    g.fillStyle = col;
    g.fillRect(cx - 1, cy - headH - 9, 2, headH * 0.6);
  } else if (hair === 4) {
    g.beginPath();
    g.ellipse(cx, cy - headH * 0.35, headW + 3, headH * 0.8, 0, Math.PI, TAU);
    g.fill();
  }

  // Augenpartie.
  const eyes = Math.floor(h(5) * 4);
  g.shadowColor = col;
  g.shadowBlur = 10;
  g.fillStyle = col;
  if (eyes === 0) {
    g.fillRect(cx - headW + 4, cy - 4, headW * 2 - 8, 5);
  } else if (eyes === 1) {
    g.fillRect(cx - 12, cy - 3, 7, 3);
    g.fillRect(cx + 5, cy - 3, 7, 3);
  } else if (eyes === 2) {
    g.strokeStyle = col;
    g.lineWidth = 2;
    g.beginPath();
    g.arc(cx + 8, cy - 2, 6, 0, TAU);
    g.stroke();
    g.fillRect(cx + 7, cy - 3, 2, 2);
    g.fillRect(cx - 12, cy - 3, 7, 2);
  } else {
    g.fillRect(cx - 12, cy - 4, 7, 3);
    g.fillRect(cx + 5, cy - 4, 7, 3);
    g.shadowBlur = 0;
    g.fillStyle = '#0a1018';
    g.beginPath();
    g.moveTo(cx - headW + 2, cy + 6);
    g.lineTo(cx + headW - 2, cy + 6);
    g.lineTo(cx + headW - 8, cy + headH - 2);
    g.lineTo(cx - headW + 8, cy + headH - 2);
    g.closePath();
    g.fill();
    g.fillStyle = col;
    for (let i = 0; i < 3; i++) g.fillRect(cx - 6, cy + 11 + i * 4, 12, 1);
  }
  g.shadowBlur = 0;

  // Implantate.
  g.strokeStyle = col + 'cc';
  g.lineWidth = 1;
  if (h(6) > 0.45) {
    g.beginPath();
    g.moveTo(cx + headW - 3, cy - 10);
    g.lineTo(cx + headW - 8, cy + 6);
    g.lineTo(cx + headW - 13, cy + 14);
    g.stroke();
  }
  if (h(7) > 0.6) {
    g.fillStyle = col;
    for (let i = 0; i < 3; i++) g.fillRect(cx - 5 + i * 4, cy - headH + 9, 2, 2);
  }

  // Zeilenraster.
  g.fillStyle = 'rgba(0,0,0,0.22)';
  for (let y = 0; y < S; y += 3) g.fillRect(0, y, S, 1);

  const url = c.toDataURL();
  portraitCache.set(a.id, url);
  return url;
}

function strHash(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) n = (n * 31 + s.charCodeAt(i)) % 100000;
  return n;
}

/** Banner für Ereignisdialoge: Skyline im Regen oder das, was unter den Zahlen liegt. */
export function banner(id: string, weird: boolean): string {
  const cached = bannerCache.get(id);
  if (cached) return cached;
  const W = 640;
  const H = 150;
  const [c, g] = canvas(W, H);
  const seed = strHash(id);
  const h = (n: number) => hash(seed + n * 3.7);

  if (weird) {
    g.fillStyle = '#07050f';
    g.fillRect(0, 0, W, H);
    g.font = '10px Consolas, monospace';
    for (let x = 6; x < W; x += 14) {
      const len = 4 + Math.floor(h(x) * 12);
      for (let i = 0; i < len; i++) {
        g.fillStyle = `rgba(185,166,255,${0.07 + (i / len) * 0.3})`;
        g.fillText(String(Math.floor(h(x * 3 + i) * 10)), x, 10 + i * 11 + h(x + 1) * 20);
      }
    }
    const cx = W * (0.35 + h(1) * 0.3);
    const glow = g.createRadialGradient(cx, H / 2, 2, cx, H / 2, 240);
    glow.addColorStop(0, 'rgba(185,166,255,0.5)');
    glow.addColorStop(1, 'rgba(185,166,255,0)');
    g.fillStyle = glow;
    g.fillRect(0, 0, W, H);
    g.strokeStyle = RESONANCE_COLOR;
    for (let i = 1; i < 12; i++) {
      g.globalAlpha = 0.75 - i * 0.055;
      g.lineWidth = i % 3 === 0 ? 2 : 1;
      g.setLineDash(i % 2 ? [] : [2 + i, 5]);
      g.beginPath();
      g.ellipse(cx, H / 2, i * 26, i * 11, 0, 0, TAU);
      g.stroke();
    }
    g.setLineDash([]);
    g.globalAlpha = 1;
    g.fillStyle = '#07050f';
    g.beginPath();
    g.ellipse(cx, H / 2, 16, 7, 0, 0, TAU);
    g.fill();
  } else {
    const sky = g.createLinearGradient(0, 0, 0, H);
    sky.addColorStop(0, '#060b14');
    sky.addColorStop(1, '#17233a');
    g.fillStyle = sky;
    g.fillRect(0, 0, W, H);
    const accents = ['#19e3ff', '#ff3d81', '#ffc24a'];
    for (let layer = 0; layer < 3; layer++) {
      const shade = ['#0e1826', '#0a121d', '#060b12'][layer];
      let x = -10;
      let i = 0;
      while (x < W) {
        const bw = 18 + h(layer * 100 + i) * 44;
        const bh = 30 + h(layer * 200 + i) * (95 - layer * 18) + layer * 6;
        g.fillStyle = shade;
        g.fillRect(x, H - bh, bw, bh);
        if (layer > 0) {
          for (let wy = H - bh + 5; wy < H - 4; wy += 6) {
            for (let wx = x + 3; wx < x + bw - 3; wx += 5) {
              const r = h(wx * 1.3 + wy * 7.7 + layer);
              if (r > 0.8) {
                g.fillStyle = r > 0.97 ? accents[Math.floor(h(wx + wy) * 3)] : 'rgba(255,214,150,0.5)';
                g.fillRect(wx, wy, 2, 2);
              }
            }
          }
        }
        if (layer === 1 && h(i * 9 + 5) > 0.7) {
          const col = accents[Math.floor(h(i) * 3)];
          g.shadowColor = col;
          g.shadowBlur = 12;
          g.fillStyle = col;
          g.fillRect(x + 4, H - bh + 8, 4, 18 + h(i + 2) * 20);
          g.shadowBlur = 0;
        }
        x += bw + 2;
        i++;
      }
    }
    g.strokeStyle = 'rgba(160,200,230,0.16)';
    g.lineWidth = 1;
    for (let i = 0; i < 110; i++) {
      const x = h(i + 900) * W;
      const y = h(i + 1900) * H;
      g.beginPath();
      g.moveTo(x, y);
      g.lineTo(x - 3, y + 12);
      g.stroke();
    }
  }
  const fade = g.createLinearGradient(0, H * 0.55, 0, H);
  fade.addColorStop(0, 'rgba(8,13,22,0)');
  fade.addColorStop(1, 'rgba(8,13,22,1)');
  g.fillStyle = fade;
  g.fillRect(0, 0, W, H);

  const url = c.toDataURL();
  bannerCache.set(id, url);
  return url;
}
