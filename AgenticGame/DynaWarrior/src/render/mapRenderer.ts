import type { Camera } from '../engine/camera';
import { hash } from '../engine/rng';
import { clamp, controller, route } from '../game/core';
import { FACTION_IDS, FACTIONS, RESONANCE_COLOR } from '../game/data';
import { mapOf, MAPS } from '../game/maps';
import type { MapDef } from '../game/maps';
import type { FactionId, GameState, Sector } from '../game/types';
import { getLang, sectorName } from '../i18n';
import { drawCoopOverlay } from './coopOverlay';

export interface ViewState {
  /** Der Konzern, aus dessen Sicht gezeichnet wird: seine Agenten, seine Farbe, seine Warnungen. */
  localCorp: FactionId;
  selectedSector: string | null;
  hoverSector: string | null;
  selectedAgent: number | null;
}

interface Burst {
  x: number;
  y: number;
  t0: number;
  color: string;
  big: boolean;
}

interface Popup {
  x: number;
  y: number;
  t0: number;
  text: string;
  color: string;
  /** Wie oft derselbe Text hier kurz hintereinander kam. */
  n: number;
}

/** Sekunden, die ein Ergebnistext sichtbar bleibt, und wie lange ein gleicher Text noch mit ihm verschmilzt. */
const POPUP_LIFE = 2.6;
const POPUP_MERGE = 1.4;

type P = { x: number; y: number };

const TAU = Math.PI * 2;
/** Wie in style.css: Ersatzschriften für Kyrillisch und CJK, je Sprache in passender Reihenfolge. */
const FONT_BASE = 'Bahnschrift, "Segoe UI", "Noto Sans"';
const FONT_CJK: Record<string, string> = {
  ja: '"Yu Gothic UI", "Meiryo", "Noto Sans JP", "Noto Sans CJK JP", "Hiragino Sans"',
  ko: '"Malgun Gothic", "Noto Sans KR", "Noto Sans CJK KR", "Apple SD Gothic Neo"',
  'zh-tw': '"Microsoft JhengHei UI", "Microsoft JhengHei", "Noto Sans TC", "Noto Sans CJK TC", "PingFang TC"',
  zh: '"Microsoft YaHei UI", "Microsoft YaHei", "Noto Sans SC", "Noto Sans CJK SC", "PingFang SC"',
};
const FONT_ALL = `${FONT_CJK.zh}, ${FONT_CJK.ja}, ${FONT_CJK.ko}`;
function uiFont(): string {
  const lang = getLang().toLowerCase();
  const key = /^zh-(tw|hk|hant)/.test(lang) ? 'zh-tw' : lang.slice(0, 2);
  const first = FONT_CJK[key];
  return `${FONT_BASE}, ${first ? `${first}, ` : ''}${FONT_ALL}, system-ui, sans-serif`;
}
/** Wo eine Beschriftung am Knoten stehen kann: die vier Seiten und, als Ausweg in dichten Gegenden, die Ecken. */
type LabelSide = 't' | 'b' | 'l' | 'r' | 'tl' | 'tr' | 'bl' | 'br';
const LABEL_SIDES: readonly LabelSide[] = ['t', 'b', 'l', 'r', 'tl', 'tr', 'bl', 'br'];
/** Bevorzugte Seite je Sektor. Sektorkennungen sind über alle Karten eindeutig, also genügt eine Tabelle. */
const LABEL_SIDE = new Map<string, LabelSide>(MAPS.flatMap((m) => m.sectors.map((d) => [d.id, d.label ?? 'b'] as [string, LabelSide])));

/** Mitte der Beschriftung relativ zum Knoten, in Knoteneinheiten. tw ist die Textbreite. */
function labelOffset(side: LabelSide, r: number, hq: boolean, tw: number): P {
  const off = r + (hq && side === 't' ? 20 : 12);
  switch (side) {
    case 't': return { x: 0, y: -off - 8 };
    case 'b': return { x: 0, y: off + 8 };
    case 'l': return { x: -off - tw / 2 - 4, y: 0 };
    case 'r': return { x: off + tw / 2 + 4, y: 0 };
    default: {
      // Ecke: schräg über oder unter dem Knoten, der Text beginnt bzw. endet an dessen Flanke.
      const up = side === 'tl' || side === 'tr';
      const left = side === 'tl' || side === 'bl';
      const dy = r * 0.7 + (hq && up ? 20 : 12) + 4;
      const dx = r * 0.7 + tw / 2 + 6;
      return { x: left ? -dx : dx, y: up ? -dy : dy };
    }
  }
}

function inPolygon(x: number, y: number, poly: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function tracePolys(g: CanvasRenderingContext2D, polys: [number, number][][]): void {
  g.beginPath();
  for (const p of polys) {
    p.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
    g.closePath();
  }
}

/** Rendert Land, Küstenglühen, Punktraster und Stadtlichter einer Karte einmalig vor. */
function buildLand(map: MapDef): HTMLCanvasElement {
  const { land: LAND, holes: HOLES, w: WORLD_W, h: WORLD_H } = map;
  // Umschließende Rechtecke sparen den Punkt-in-Polygon-Test für fast alle Rasterpunkte.
  const boxed = (polys: [number, number][][]) =>
    polys.map((p) => {
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      for (const [x, y] of p) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
      return { p, x0, y0, x1, y1 };
    });
  const landBoxes = boxed(LAND);
  const holeBoxes = boxed(HOLES);
  const within = (list: typeof landBoxes, x: number, y: number): boolean =>
    list.some((b) => x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1 && inPolygon(x, y, b.p));
  const isLand = (x: number, y: number): boolean => within(landBoxes, x, y) && !within(holeBoxes, x, y);

  const scale = 1.5;
  const c = document.createElement('canvas');
  c.width = WORLD_W * scale;
  c.height = WORLD_H * scale;
  const g = c.getContext('2d')!;
  g.scale(scale, scale);
  g.lineJoin = 'round';

  // Küstenglühen, dann Landfläche.
  tracePolys(g, LAND);
  g.shadowColor = '#1fa3d6';
  g.shadowBlur = 18;
  g.strokeStyle = '#1b6f93';
  g.lineWidth = 2.2;
  g.stroke();
  g.shadowBlur = 0;
  g.fillStyle = '#07121c';
  g.fill();
  g.strokeStyle = 'rgba(64, 170, 210, 0.75)';
  g.lineWidth = 1;
  g.stroke();

  // Binnenmeere ausstanzen.
  g.globalCompositeOperation = 'destination-out';
  tracePolys(g, HOLES);
  g.fill();
  g.globalCompositeOperation = 'source-over';
  // Ausschnittkarten: Binnenmeere und Hafenbecken glühen am Ufer wie die offene Küste.
  if (map.fade && HOLES.length) {
    g.save();
    tracePolys(g, HOLES);
    g.clip();
    tracePolys(g, HOLES);
    g.shadowColor = '#1fa3d6';
    g.shadowBlur = 18;
    g.strokeStyle = '#1b6f93';
    g.lineWidth = 2.2;
    g.stroke();
    g.restore();
  }
  tracePolys(g, HOLES);
  g.strokeStyle = 'rgba(64, 170, 210, 0.45)';
  g.stroke();

  // Punktraster.
  const step = 7;
  let i = 0;
  for (let y = step; y < WORLD_H; y += step) {
    for (let x = step + ((y / step) % 2) * (step / 2); x < WORLD_W; x += step) {
      i++;
      if (!isLand(x, y)) continue;
      const h = hash(i);
      g.fillStyle = `rgba(80, 165, 200, ${0.16 + h * 0.34})`;
      g.fillRect(x - 0.9, y - 0.9, 1.8, 1.8);
    }
  }

  // Stadtlichter: dicht um die Sektoren, dünn überall sonst.
  let n = 0;
  for (const d of map.sectors) {
    const sx = d.x;
    const sy = d.y;
    for (let k = 0; k < 40 + d.wealth * 22; k++) {
      n++;
      const ang = hash(n) * TAU;
      const dist = Math.pow(hash(n + 0.5), 1.8) * (26 + d.wealth * 7);
      const x = sx + Math.cos(ang) * dist;
      const y = sy + Math.sin(ang) * dist * 0.8;
      if (!isLand(x, y)) continue;
      const h = hash(n + 0.25);
      g.fillStyle = h > 0.8 ? 'rgba(170, 235, 255, 0.9)' : `rgba(255, 205, 140, ${0.35 + h * 0.5})`;
      const s = h > 0.9 ? 2 : 1.1;
      g.fillRect(x, y, s, s);
    }
  }
  for (let k = 0; k < 2600; k++) {
    const x = hash(k * 2.1 + 7) * WORLD_W;
    const y = hash(k * 3.3 + 11) * WORLD_H;
    if (!isLand(x, y)) continue;
    g.fillStyle = `rgba(255, 205, 140, ${0.12 + hash(k) * 0.3})`;
    g.fillRect(x, y, 1, 1);
  }

  // Ausschnittkarten: Das Land läuft zum Rand hin aus, statt an der Kante der Kartenfläche abzubrechen.
  if (map.fade) {
    g.globalCompositeOperation = 'destination-out';
    const band = Math.min(WORLD_W, WORLD_H) * 0.11;
    const edge = (x0: number, y0: number, x1: number, y1: number, rx: number, ry: number, rw: number, rh: number): void => {
      const grad = g.createLinearGradient(x0, y0, x1, y1);
      grad.addColorStop(0, 'rgba(0, 0, 0, 1)');
      grad.addColorStop(0.25, 'rgba(0, 0, 0, 0.8)');
      grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
      g.fillStyle = grad;
      g.fillRect(rx, ry, rw, rh);
    };
    edge(0, 0, band, 0, 0, 0, band, WORLD_H);
    edge(WORLD_W, 0, WORLD_W - band, 0, WORLD_W - band, 0, band, WORLD_H);
    edge(0, 0, 0, band, 0, 0, WORLD_W, band);
    edge(0, WORLD_H, 0, WORLD_H - band, 0, WORLD_H - band, WORLD_W, band);
    g.globalCompositeOperation = 'source-over';
  }
  return c;
}

/** Konstant große Knoten und Schrift, egal wie weit herausgezoomt ist. */
export const nodeScale = (zoom: number): number => clamp(zoom, 0.85, 1.9) / zoom;
export const sectorRadius = (sec: Sector): number => 12 + sec.wealth * 0.9;

/** Flugbahn zwischen zwei Sektoren: eine nach oben gewölbte Kurve. */
function arc(a: P, b: P): P {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const d = Math.hypot(dx, dy) || 1;
  let nx = -dy / d;
  let ny = dx / d;
  if (ny > 0 || (ny === 0 && nx < 0)) {
    nx = -nx;
    ny = -ny;
  }
  const k = d * 0.16;
  return { x: (a.x + b.x) / 2 + nx * k, y: (a.y + b.y) / 2 + ny * k };
}

function arcPoint(a: P, b: P, t: number): P {
  const c = arc(a, b);
  const u = 1 - t;
  return { x: u * u * a.x + 2 * u * t * c.x + t * t * b.x, y: u * u * a.y + 2 * u * t * c.y + t * t * b.y };
}

export class MapRenderer {
  private g: CanvasRenderingContext2D;
  /** Die vorgerenderte Landfläche gehört zu genau einer Karte und wird beim Kartenwechsel neu gebaut. */
  private map: MapDef = mapOf(null);
  private land: HTMLCanvasElement | null = null;
  private glow = document.createElement('canvas');
  private glowCtx = this.glow.getContext('2d')!;
  private scan: CanvasPattern | null = null;
  private bursts: Burst[] = [];
  private popups: Popup[] = [];
  private time = 0;
  private shake = 0;
  private font = uiFont();
  private locale = getLang();
  w = 1;
  h = 1;
  private dpr = 1;
  /** Was die Oberfläche von der Karte verdeckt (Kopfzeile, Seitenleisten); wie --top/--left/--right in style.css. */
  insets = { left: 318, right: 340, top: 58, bottom: 0 };
  /** Seite der Beschriftung je Sektor für die aktuelle Ansicht und Sprache, siehe layoutLabels(). */
  private labelSides = new Map<string, LabelSide>();
  private labelKey = '';
  /** Flächen über der Karte (Bildschirmpunkte), unter die keine Beschriftung geraten soll, z. B. die Spielerleiste. */
  blocked: { x: number; y: number; w: number; h: number }[] = [];
  /**
   * Einstellungen der Anzeige: bloom 0 = keine Nachbearbeitung (kein Bloom, kein Zeilenraster), 1 = schwacher
   * Bloom ohne Weichzeichner, 2 = alles. calm: kein Bildwackeln, keine Bildstörungen, kein Pulsieren.
   */
  fx: { bloom: 0 | 1 | 2; calm: boolean } = { bloom: 2, calm: false };

  constructor(private canvas: HTMLCanvasElement, private cam: Camera) {
    this.g = canvas.getContext('2d')!;
    const p = document.createElement('canvas');
    p.width = 2;
    p.height = 3;
    const pg = p.getContext('2d')!;
    pg.fillStyle = 'rgba(0,0,0,0.16)';
    pg.fillRect(0, 2, 2, 1);
    this.scan = this.g.createPattern(p, 'repeat');
    this.resize();
  }

  resize(): void {
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.w = window.innerWidth;
    this.h = window.innerHeight;
    this.canvas.width = Math.round(this.w * this.dpr);
    this.canvas.height = Math.round(this.h * this.dpr);
    this.glow.width = Math.ceil(this.canvas.width / 4);
    this.glow.height = Math.ceil(this.canvas.height / 4);
    this.cam.viewW = this.w;
    this.cam.viewH = this.h;
  }

  burst(x: number, y: number, color: string, big = false): void {
    this.bursts.push({ x, y, t0: this.time, color, big });
  }

  /**
   * Ein aufsteigender Ergebnistext über einem Sektor. Derselbe Text am selben Ort kurz hintereinander
   * wird zu einer Zeile mit Zähler („… ×2“); verschiedene Texte stapeln sich beim Zeichnen übereinander.
   */
  popup(x: number, y: number, text: string, color: string): void {
    const twin = this.popups.find((p) => p.x === x && p.y === y && p.text === text && p.color === color && this.time - p.t0 < POPUP_MERGE);
    if (twin) {
      twin.n++;
      return;
    }
    this.popups.push({ x, y, t0: this.time, text, color, n: 1 });
  }

  quake(amount: number): void {
    if (this.fx.calm) return;
    this.shake = Math.max(this.shake, amount);
  }

  render(s: GameState, view: ViewState, time: number, dayFrac: number): void {
    this.time = time;
    this.font = uiFont();
    this.locale = getLang();
    const { g, cam, dpr } = this;
    const res = s.resonance / 100;
    const byId = new Map(s.sectors.map((x) => [x.id, x]));
    const map = mapOf(s.map);
    if (map !== this.map || !this.land) {
      this.map = map;
      this.land = buildLand(map);
      this.bursts = [];
      this.popups = [];
    }
    const land = this.land;
    const { w: WORLD_W, h: WORLD_H } = map;
    const z = cam.zoom;
    const S = nodeScale(z);

    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.globalAlpha = 1;
    g.globalCompositeOperation = 'source-over';
    g.fillStyle = '#02040a';
    g.fillRect(0, 0, this.w, this.h);

    this.shake *= 0.9;
    const sx = this.shake > 0.3 ? (hash(time * 60) - 0.5) * this.shake : 0;
    const sy = this.shake > 0.3 ? (hash(time * 61) - 0.5) * this.shake : 0;
    g.setTransform(dpr * z, 0, 0, dpr * z, dpr * (this.w / 2 - cam.x * z + sx), dpr * (this.h / 2 - cam.y * z + sy));

    // Ozean.
    const ocean = g.createRadialGradient(WORLD_W / 2, WORLD_H * 0.42, 100, WORLD_W / 2, WORLD_H / 2, WORLD_W * 0.75);
    ocean.addColorStop(0, '#0a1a2c');
    ocean.addColorStop(0.6, '#050c17');
    ocean.addColorStop(1, '#02040a');
    g.fillStyle = ocean;
    g.fillRect(-600, -400, WORLD_W + 1200, WORLD_H + 800);

    // Gradnetz.
    g.strokeStyle = 'rgba(60, 120, 160, 0.10)';
    g.lineWidth = 1 / z;
    g.beginPath();
    for (const x of map.grid.xs) {
      g.moveTo(x, map.fade ? -400 : 0);
      g.lineTo(x, map.fade ? WORLD_H + 400 : WORLD_H);
    }
    for (const y of map.grid.ys) {
      g.moveTo(map.fade ? -600 : -60, y);
      g.lineTo(WORLD_W + (map.fade ? 600 : 60), y);
    }
    g.stroke();

    // Was unter der Karte liegt: Ringe, die vom Bohrfeld ausgehen.
    if (res > 0.02) {
      const src = byId.get(map.borehole) ?? s.sectors[0];
      g.strokeStyle = RESONANCE_COLOR;
      for (let i = 0; i < 10; i++) {
        const p = (time * 0.016 + i / 10) % 1;
        g.globalAlpha = res * 0.3 * (1 - p);
        g.lineWidth = 1 + res * 2.5;
        g.beginPath();
        g.ellipse(src.x, src.y, p * 2100, p * 1300, 0, 0, TAU);
        g.stroke();
      }
      g.globalAlpha = 1;
    }

    // Land. Mit steigender Resonanz löst sich ein Doppelbild.
    g.drawImage(land, 0, 0, WORLD_W, WORLD_H);
    if (res > 0.3) {
      g.globalAlpha = (res - 0.3) * 0.5;
      g.globalCompositeOperation = 'lighter';
      g.drawImage(land, Math.sin(time * 0.6) * res * 9, Math.cos(time * 0.45) * res * 6, WORLD_W, WORLD_H);
      g.globalCompositeOperation = 'source-over';
      g.globalAlpha = 1;
    }

    // Abtaststrahl.
    const sweep = ((time * 0.045) % 1.2) * WORLD_W - 100;
    const sg = g.createLinearGradient(sweep - 260, 0, sweep + 30, 0);
    sg.addColorStop(0, 'rgba(25, 227, 255, 0)');
    sg.addColorStop(0.9, 'rgba(25, 227, 255, 0.028)');
    sg.addColorStop(1, 'rgba(25, 227, 255, 0)');
    g.fillStyle = sg;
    g.fillRect(sweep - 260, -400, 290, WORLD_H + 800);

    this.layoutLabels(s);
    this.drawLinks(s, byId, time, z);
    this.drawTravel(s, byId, view, time, dayFrac, S);
    for (const sec of s.sectors) this.drawSector(s, sec, view, time, dayFrac, S);
    // Koop: Signale und Agenten der Verbündeten.
    drawCoopOverlay(g, s, view.localCorp, time, dayFrac, S, sectorRadius);

    // Ausbrüche nach Operationen und Machtwechseln.
    this.bursts = this.bursts.filter((b) => time - b.t0 < (b.big ? 2 : 1.2));
    for (const b of this.bursts) {
      const dur = b.big ? 2 : 1.2;
      const p = (time - b.t0) / dur;
      const ease = 1 - Math.pow(1 - p, 3);
      g.strokeStyle = b.color;
      for (let ring = 0; ring < (b.big ? 3 : 1); ring++) {
        const rp = clamp(ease - ring * 0.12, 0, 1);
        g.globalAlpha = (1 - p) * 0.9;
        g.lineWidth = (3 * (1 - p) + 0.6) * S;
        g.beginPath();
        g.arc(b.x, b.y, (18 + rp * (b.big ? 150 : 60)) * S, 0, TAU);
        g.stroke();
      }
    }
    g.globalAlpha = 1;

    // Aufsteigende Ergebnistexte.
    this.popups = this.popups.filter((p) => time - p.t0 < POPUP_LIFE);
    g.textAlign = 'center';
    g.textBaseline = 'alphabetic';
    g.font = `700 ${14 * S}px ${this.font}`;
    g.lineWidth = 4 * S;
    g.strokeStyle = 'rgba(2, 4, 10, 0.9)';
    // Vom jüngsten zum ältesten: Wer älter ist, steht höher und weicht nach oben aus, bis nichts mehr aufeinanderliegt.
    const lowest = new Map<string, number>();
    for (let i = this.popups.length - 1; i >= 0; i--) {
      const p = this.popups[i];
      const t = (time - p.t0) / POPUP_LIFE;
      const spot = `${p.x}|${p.y}`;
      const above = lowest.get(spot);
      let y = p.y - (34 + (1 - Math.pow(1 - t, 3)) * 46) * S;
      if (above !== undefined) y = Math.min(y, above - 17 * S);
      lowest.set(spot, y);
      const text = p.n > 1 ? `${p.text} ×${p.n}` : p.text;
      g.globalAlpha = t < 0.75 ? 1 : (1 - t) * 4;
      g.strokeText(text, p.x, y);
      g.fillStyle = p.color;
      g.fillText(text, p.x, y);
    }
    g.globalAlpha = 1;

    this.post(s, view, time, res);
  }

  private drawLinks(s: GameState, byId: Map<string, Sector>, time: number, z: number): void {
    const g = this.g;
    this.map.links.forEach(([ia, ib], i) => {
      const a = byId.get(ia);
      const b = byId.get(ib);
      if (!a || !b) return;
      const c = arc(a, b);
      const ca = controller(a);
      const same = ca !== null && ca === controller(b);
      const color = same ? FACTIONS[ca].color : '#3d6f8f';
      g.strokeStyle = color;
      g.globalAlpha = same ? 0.75 : 0.42;
      g.lineWidth = (same ? 1.8 : 1) / Math.max(0.6, z);
      g.beginPath();
      g.moveTo(a.x, a.y);
      g.quadraticCurveTo(c.x, c.y, b.x, b.y);
      g.stroke();
      // Datenpakete in beide Richtungen.
      for (let k = 0; k < 2; k++) {
        const p = (time * (0.07 + hash(i + k * 9) * 0.06) + hash(i + 50 + k)) % 1;
        const pt = arcPoint(a, b, k ? 1 - p : p);
        g.globalAlpha = 0.95;
        g.fillStyle = same ? color : '#9fd8ee';
        g.beginPath();
        g.arc(pt.x, pt.y, 1.7 / Math.max(0.6, z), 0, TAU);
        g.fill();
      }
    });
    g.globalAlpha = 1;
    void s;
  }

  /** Agenten auf dem Weg zum Einsatzort: Marker mit Leuchtspur entlang der Route. */
  private drawTravel(s: GameState, byId: Map<string, Sector>, view: ViewState, time: number, dayFrac: number, S: number): void {
    const g = this.g;
    const ours = FACTIONS[view.localCorp].color;
    for (const a of s.corps[view.localCorp].agents) {
      const op = a.op;
      if (a.status !== 'op' || !op || op.travel <= 0) continue;
      const elapsed = op.total - op.daysLeft + dayFrac;
      if (elapsed >= op.travel) continue;
      const path = route(s, op.from, op.sector).map((id) => byId.get(id)!);
      const segs = path.length - 1;
      if (segs < 1) continue;
      const pos = (elapsed / op.travel) * segs;
      const at = (q: number): P => {
        const qq = clamp(q, 0, segs - 0.0001);
        const i = Math.floor(qq);
        return arcPoint(path[i], path[i + 1], qq - i);
      };
      // Geplante Route gestrichelt.
      g.strokeStyle = '#e9fbff';
      g.globalAlpha = 0.5;
      g.lineWidth = 1.4 * S;
      g.setLineDash([5 * S, 5 * S]);
      g.lineDashOffset = -time * 14;
      g.beginPath();
      for (let q = pos; q <= segs; q += 0.05) {
        const p = at(q);
        if (q === pos) g.moveTo(p.x, p.y);
        else g.lineTo(p.x, p.y);
      }
      g.stroke();
      g.setLineDash([]);
      // Leuchtspur.
      for (let k = 12; k >= 0; k--) {
        const p = at(pos - k * 0.02);
        g.globalAlpha = (1 - k / 13) * 0.8;
        g.fillStyle = ours;
        g.beginPath();
        g.arc(p.x, p.y, (4 - k * 0.25) * S, 0, TAU);
        g.fill();
      }
      const head = at(pos);
      g.globalAlpha = 1;
      g.fillStyle = '#ffffff';
      g.beginPath();
      g.arc(head.x, head.y, 3 * S, 0, TAU);
      g.fill();
      if (view.selectedAgent === a.id) {
        g.strokeStyle = '#ffffff';
        g.lineWidth = 1.5 * S;
        g.beginPath();
        g.arc(head.x, head.y, (9 + Math.sin(time * 6) * 1.5) * S, 0, TAU);
        g.stroke();
      }
    }
    g.globalAlpha = 1;
  }

  /**
   * Wählt je Sektor die Seite der Beschriftung. Vorgabe ist die Seite aus den Stammdaten; nur wo ein Name
   * (je nach Sprache verschieden lang) einen anderen Namen oder Knoten überdeckt oder unter eine Seitenleiste
   * gerät, weicht er auf eine andere Seite aus. Gerechnet wird in Bildschirmpunkten, neu nur wenn sich
   * Ansicht, Fenster oder Sprache ändern.
   */
  /**
   * Schrift der Sektornamen. Chinesisch gibt es unter Windows nur in normal und fett: Fett läuft bei dieser
   * Größe zu, deshalb dort normal, etwas größer und leicht gesperrt.
   */
  private labelFont(): void {
    const zh = this.locale.toLowerCase().startsWith('zh');
    this.g.font = zh ? `400 12.5px ${this.font}` : `600 11.5px ${this.font}`;
    this.g.letterSpacing = zh ? '1px' : '0px';
  }

  private layoutLabels(s: GameState): void {
    const { g, cam } = this;
    const key = `${this.locale}|${this.font}|${cam.x}|${cam.y}|${cam.zoom}|${this.w}|${this.h}|${s.map}|${s.sectors.length}|${this.blocked.map((b) => `${b.x},${b.y},${b.w},${b.h}`).join(';')}`;
    if (key === this.labelKey) return;
    this.labelKey = key;
    // Knoten und Schrift haben auf dem Bildschirm diese Größe je Einheit (siehe nodeScale).
    const k = nodeScale(cam.zoom) * cam.zoom;
    const area = { x0: this.insets.left + 2, y0: this.insets.top + 2, x1: this.w - this.insets.right - 2, y1: this.h - this.insets.bottom - 2 };
    this.labelFont();
    type Rect = { x0: number; y0: number; x1: number; y1: number };
    const overlap = (a: Rect, b: Rect): number =>
      Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
    const nodes = s.sectors.map((sec) => {
      const p = cam.toScreen(sec.x, sec.y);
      const r = sectorRadius(sec);
      const tw = g.measureText(sectorName(sec).toLocaleUpperCase(this.locale)).width;
      const rect = (side: LabelSide): Rect => {
        const o = labelOffset(side, r, !!sec.hq, tw);
        return { x0: p.x + (o.x - tw / 2 - 5) * k, y0: p.y + (o.y - 8) * k, x1: p.x + (o.x + tw / 2 + 5) * k, y1: p.y + (o.y + 8) * k };
      };
      const preferred = LABEL_SIDE.get(sec.id) ?? 'b';
      const visible = p.x > area.x0 && p.x < area.x1 && p.y > area.y0 && p.y < area.y1;
      // Der Knoten selbst mit Ring; ein Hauptquartier trägt oben noch seine Marke.
      const body: Rect = { x0: p.x - (r + 5) * k, y0: p.y - (r + (sec.hq ? 13 : 5)) * k, x1: p.x + (r + 5) * k, y1: p.y + (r + 5) * k };
      return { id: sec.id, preferred, visible, body, rect, side: preferred, box: rect(preferred) };
    });
    const cost = (n: (typeof nodes)[number], side: LabelSide): number => {
      const box = n.rect(side);
      let c = side === n.preferred ? 0 : side.length === 1 ? 36 : 64;
      for (const o of nodes) {
        if (o === n) continue;
        c += overlap(box, o.box) + overlap(box, o.body) * 1.5;
      }
      for (const b of this.blocked) c += overlap(box, { x0: b.x, y0: b.y, x1: b.x + b.w, y1: b.y + b.h }) * 4;
      if (n.visible) {
        const inside = overlap(box, area);
        c += ((box.x1 - box.x0) * (box.y1 - box.y0) - inside) * 4;
      }
      return c;
    };
    for (let pass = 0; pass < 4; pass++) {
      let changed = false;
      for (const n of nodes) {
        let best = n.side;
        let bestCost = cost(n, n.side);
        for (const side of LABEL_SIDES) {
          const c = cost(n, side);
          if (c < bestCost - 0.5) {
            best = side;
            bestCost = c;
          }
        }
        if (best !== n.side) {
          n.side = best;
          n.box = n.rect(best);
          changed = true;
        }
      }
      if (!changed) break;
    }
    this.labelSides.clear();
    for (const n of nodes) this.labelSides.set(n.id, n.side);
  }

  private drawSector(s: GameState, sec: Sector, view: ViewState, time: number, dayFrac: number, S: number): void {
    const g = this.g;
    const r = sectorRadius(sec);
    const owner = controller(sec);
    const color = owner ? FACTIONS[owner].color : '#6c8298';
    const still = sec.stillness / 100;
    const selected = view.selectedSector === sec.id;
    const hover = view.hoverSector === sec.id;

    g.save();
    g.translate(sec.x, sec.y);
    g.scale(S, S);

    // Leuchten des Besitzers, pulsierend.
    if (owner) {
      const pulse = 0.85 + 0.15 * Math.sin(time * 1.6 + sec.x);
      const glow = g.createRadialGradient(0, 0, r * 0.4, 0, 0, r * 3.4 * pulse);
      glow.addColorStop(0, color + '66');
      glow.addColorStop(0.5, color + '1c');
      glow.addColorStop(1, color + '00');
      g.fillStyle = glow;
      g.beginPath();
      g.arc(0, 0, r * 3.4, 0, TAU);
      g.fill();
    }

    // Stille: gegenläufige, gebrochene Ringe, die sehr langsam drehen.
    if (still > 0) {
      g.strokeStyle = RESONANCE_COLOR;
      g.lineWidth = 1.3;
      for (let i = 0; i < 3; i++) {
        g.globalAlpha = still * (0.85 - i * 0.22);
        g.setLineDash([3 + i * 4, 5 + i * 3]);
        g.lineDashOffset = time * (i % 2 ? 4 : -3);
        g.beginPath();
        g.arc(0, 0, r + 10 + i * 7 + Math.sin(time * 0.5 + i) * 1.5, 0, TAU);
        g.stroke();
      }
      g.setLineDash([]);
      g.globalAlpha = 1;
    }

    // Absicherung: Sechseck-Schild.
    if (sec.shield > 0) {
      g.strokeStyle = '#e9fbff';
      g.globalAlpha = 0.55 + 0.2 * Math.sin(time * 2);
      g.lineWidth = 1.5;
      g.beginPath();
      for (let i = 0; i < 6; i++) {
        const a = (i / 6) * TAU + Math.PI / 6;
        const px = Math.cos(a) * (r + 7);
        const py = Math.sin(a) * (r + 7);
        if (i) g.lineTo(px, py);
        else g.moveTo(px, py);
      }
      g.closePath();
      g.stroke();
      g.globalAlpha = 1;
    }

    // Bewachung durch einen Rivalen: kleines Schildzeichen unten rechts am Knoten.
    if (sec.bulwark > 0) {
      const bx = Math.cos(Math.PI * 0.2) * (r + 12);
      const by = Math.sin(Math.PI * 0.2) * (r + 12);
      g.fillStyle = color;
      g.strokeStyle = '#04070c';
      g.lineWidth = 1.5;
      g.globalAlpha = 0.9;
      g.beginPath();
      g.moveTo(bx - 4.5, by - 5);
      g.lineTo(bx + 4.5, by - 5);
      g.lineTo(bx + 4.5, by);
      g.lineTo(bx, by + 5.5);
      g.lineTo(bx - 4.5, by);
      g.closePath();
      g.fill();
      g.stroke();
      g.globalAlpha = 1;
    }

    // Grundscheibe.
    g.fillStyle = still > 0.5 ? '#0b0914' : '#060b13';
    g.beginPath();
    g.arc(0, 0, r + 2.5, 0, TAU);
    g.fill();

    // Skyline im Kern: Höhe nach Wohlstand. Verstummte Sektoren stehen in Reih und Glied.
    g.save();
    g.beginPath();
    g.arc(0, 0, r - 4, 0, TAU);
    g.clip();
    const bars = 7;
    const bw = ((r - 4) * 2) / bars;
    for (let i = 0; i < bars; i++) {
      const hgt = still > 0.5 ? 0.62 : 0.3 + hash(sec.x + i * 5.3) * 0.75;
      const bh = hgt * (r - 4) * (1.1 + sec.wealth * 0.07);
      const x = -(r - 4) + i * bw;
      const grad = g.createLinearGradient(0, r - 4 - bh, 0, r - 4);
      const c = still > 0.5 ? RESONANCE_COLOR : color;
      grad.addColorStop(0, c + 'ee');
      grad.addColorStop(1, c + '22');
      g.fillStyle = grad;
      g.fillRect(x + 0.6, r - 4 - bh, bw - 1.2, bh);
    }
    g.restore();

    // Einflussring.
    g.lineCap = 'butt';
    g.lineWidth = 4.5;
    g.strokeStyle = '#1a2634';
    g.beginPath();
    g.arc(0, 0, r, 0, TAU);
    g.stroke();
    let a0 = -Math.PI / 2;
    for (const f of FACTION_IDS) {
      const share = sec.influence[f];
      if (share < 0.5) continue;
      const a1 = a0 + (share / 100) * TAU;
      g.strokeStyle = FACTIONS[f].color;
      g.beginPath();
      g.arc(0, 0, r, a0 + 0.03, Math.max(a0 + 0.04, a1 - 0.03));
      g.stroke();
      a0 = a1;
    }
    // Marke bei 50 %.
    g.strokeStyle = '#ffffff';
    g.globalAlpha = 0.7;
    g.lineWidth = 1.2;
    g.beginPath();
    g.moveTo(0, r - 4);
    g.lineTo(0, r + 4);
    g.stroke();
    g.globalAlpha = 1;

    // Unser Hauptquartier in Gefahr: Ein Rivale hält dort mehr als ein Drittel. Roter Warnring.
    if (sec.hq === view.localCorp && s.corps[view.localCorp].alive) {
      let threat = 0;
      for (const f of FACTION_IDS) if (f !== view.localCorp && sec.influence[f] > threat) threat = sec.influence[f];
      if (threat >= 35) {
        const pulse = 0.5 + 0.5 * Math.sin(time * 5);
        g.strokeStyle = '#ff4d5e';
        g.globalAlpha = 0.35 + 0.55 * pulse;
        g.lineWidth = 2.5;
        g.beginPath();
        g.arc(0, 0, r + 22 + pulse * 5, 0, TAU);
        g.stroke();
        g.globalAlpha = 1;
      }
    }

    // Hauptquartier: Krone über dem Knoten.
    if (sec.hq) {
      const hc = FACTIONS[sec.hq].color;
      g.fillStyle = hc;
      g.shadowColor = hc;
      g.shadowBlur = 8;
      g.beginPath();
      g.moveTo(0, -r - 14);
      g.lineTo(6, -r - 8);
      g.lineTo(0, -r - 2);
      g.lineTo(-6, -r - 8);
      g.closePath();
      g.fill();
      g.shadowBlur = 0;
      g.strokeStyle = hc;
      g.lineWidth = 1;
      g.beginPath();
      g.arc(0, 0, r + 5, 0, TAU);
      g.stroke();
    }

    // Laufende Operationen und wartende Agenten.
    let opIndex = 0;
    let idleIndex = 0;
    for (const a of s.corps[view.localCorp].agents) {
      const op = a.op;
      if (a.status === 'op' && op && op.sector === sec.id) {
        const elapsed = op.total - op.daysLeft + dayFrac;
        if (elapsed < op.travel) continue;
        const work = op.total - op.travel;
        const p = clamp((elapsed - op.travel) / work, 0, 1);
        const rr = r + 8 + opIndex * 5;
        g.strokeStyle = 'rgba(233, 251, 255, 0.25)';
        g.lineWidth = 2.5;
        g.beginPath();
        g.arc(0, 0, rr, 0, TAU);
        g.stroke();
        g.strokeStyle = '#e9fbff';
        g.beginPath();
        g.arc(0, 0, rr, -Math.PI / 2, -Math.PI / 2 + p * TAU);
        g.stroke();
        const ang = time * 2.2 + opIndex * 2;
        g.fillStyle = '#ffffff';
        g.beginPath();
        g.arc(Math.cos(ang) * rr, Math.sin(ang) * rr, 3, 0, TAU);
        g.fill();
        opIndex++;
      } else if (a.status !== 'op' && a.location === sec.id) {
        const ang = Math.PI * 0.82 + idleIndex * 0.42;
        const x = Math.cos(ang) * (r + 12);
        const y = Math.sin(ang) * (r + 12);
        const sel = view.selectedAgent === a.id;
        g.fillStyle = a.status === 'recovering' ? '#ff4d5e' : FACTIONS[view.localCorp].color;
        g.strokeStyle = '#04070c';
        g.lineWidth = 1.5;
        g.beginPath();
        g.moveTo(x, y - 6);
        g.lineTo(x + 5, y);
        g.lineTo(x, y + 6);
        g.lineTo(x - 5, y);
        g.closePath();
        g.fill();
        g.stroke();
        if (sel) {
          g.strokeStyle = '#ffffff';
          g.lineWidth = 1.5;
          g.beginPath();
          g.arc(x, y, 9 + Math.sin(time * 6), 0, TAU);
          g.stroke();
        }
        idleIndex++;
      }
    }

    // Auswahl und Hover.
    if (selected || hover) {
      const rr = r + 15 + (selected ? Math.sin(time * 3) * 1.5 : 0);
      g.strokeStyle = selected ? '#ffffff' : '#9fd8ee';
      g.lineWidth = selected ? 2 : 1.2;
      const rot = selected ? time * 0.6 : 0;
      for (let i = 0; i < 4; i++) {
        const a = rot + (i / 4) * TAU;
        g.beginPath();
        g.arc(0, 0, rr, a + 0.28, a + TAU / 4 - 0.28);
        g.stroke();
      }
    }

    // Beschriftung.
    const side = this.labelSides.get(sec.id) ?? LABEL_SIDE.get(sec.id) ?? 'b';
    const label = sectorName(sec).toLocaleUpperCase(this.locale);
    this.labelFont();
    const tw = g.measureText(label).width;
    const { x: lx, y: ly } = labelOffset(side, r, !!sec.hq, tw);
    g.fillStyle = 'rgba(3, 6, 12, 0.82)';
    g.fillRect(lx - tw / 2 - 5, ly - 8, tw + 10, 16);
    g.fillStyle = color;
    g.fillRect(lx - tw / 2 - 5, ly - 8, 2, 16);
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillStyle = selected || hover ? '#ffffff' : still > 0.5 ? RESONANCE_COLOR : '#c4d6e6';
    g.fillText(label, lx, ly + 0.5);
    g.letterSpacing = '0px';

    g.restore();
  }

  /** Nachbearbeitung im Bildschirmraum: Bloom, Störungen, Vignette, Zeilenraster. */
  private post(s: GameState, view: ViewState, time: number, res: number): void {
    const { g, dpr, w, h } = this;

    // Bloom: verkleinertes, weichgezeichnetes Bild additiv zurücklegen.
    const { bloom, calm } = this.fx;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (bloom > 0) {
      const gc = this.glowCtx;
      gc.setTransform(1, 0, 0, 1, 0, 0);
      gc.globalCompositeOperation = 'copy';
      // Der Weichzeichner ist der teure Teil; die niedrige Stufe begnügt sich mit dem verkleinerten Bild.
      gc.filter = bloom > 1 ? 'blur(5px)' : 'none';
      gc.drawImage(this.canvas, 0, 0, this.glow.width, this.glow.height);
      gc.filter = 'none';
      g.globalCompositeOperation = 'lighter';
      g.globalAlpha = bloom > 1 ? 0.75 : 0.4;
      g.drawImage(this.glow, 0, 0, w, h);
      g.globalCompositeOperation = 'source-over';
      g.globalAlpha = 1;
    }

    // Bildstörungen, sobald der Unterton laut genug ist.
    if (res > 0.2) {
      const tick = Math.floor(time * 8);
      if (!calm && hash(tick) < res * 0.35) {
        const n = 1 + Math.floor(hash(tick + 1) * 3 * res);
        for (let i = 0; i < n; i++) {
          const y = Math.floor(hash(tick * 7 + i) * h);
          const hh = 4 + Math.floor(hash(tick * 13 + i) * 26);
          const dx = (hash(tick * 3 + i) - 0.5) * 60 * res;
          g.drawImage(this.canvas, 0, y * dpr, w * dpr, hh * dpr, dx, y, w, hh);
        }
      }
      g.fillStyle = RESONANCE_COLOR;
      g.globalAlpha = res * 0.07 * (calm ? 0.8 : 0.6 + 0.4 * Math.sin(time * 0.9));
      g.fillRect(0, 0, w, h);
      g.globalAlpha = 1;
    }

    const vig = g.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.4, w / 2, h / 2, Math.max(w, h) * 0.78);
    vig.addColorStop(0, 'rgba(0,0,0,0)');
    vig.addColorStop(1, 'rgba(0,0,0,0.7)');
    g.fillStyle = vig;
    g.fillRect(0, 0, w, h);

    if (s.corps[view.localCorp].heat >= 70) {
      const edge = g.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.45, w / 2, h / 2, Math.max(w, h) * 0.7);
      edge.addColorStop(0, 'rgba(255,40,60,0)');
      edge.addColorStop(1, `rgba(255,40,60,${calm ? 0.16 : 0.14 + 0.08 * Math.sin(time * 4)})`);
      g.fillStyle = edge;
      g.fillRect(0, 0, w, h);
    }

    if (this.scan && bloom > 0) {
      g.fillStyle = this.scan;
      g.fillRect(0, 0, w, h);
    }
  }
}
