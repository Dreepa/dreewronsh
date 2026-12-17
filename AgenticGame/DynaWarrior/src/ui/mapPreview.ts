import { FACTION_IDS, FACTIONS, RESONANCE_COLOR } from '../game/data';
import { mapOf } from '../game/maps';
import type { MapDef, Poly } from '../game/maps';

/**
 * Kleine Vorschau einer Karte als SVG: Land, Verbindungen, Sektoren, die vier Plätze und das Bohrfeld.
 * Reine Stammdaten, also je Karte und Variante nur einmal gebaut. shuffle: Die Plätze tragen keine
 * Konzernfarbe, weil erst der Startwert entscheidet, wer wo sitzt.
 */
const cache = new Map<string, string>();

const path = (polys: Poly[]): string => polys.map((p) => `M${p.map(([x, y]) => `${Math.round(x)} ${Math.round(y)}`).join('L')}Z`).join('');

function build(map: MapDef, shuffle: boolean): string {
  const [x0, y0, x1, y1] = map.view;
  const pad = 40;
  const box = `${Math.round(x0 - pad)} ${Math.round(y0 - pad)} ${Math.round(x1 - x0 + pad * 2)} ${Math.round(y1 - y0 + pad * 2)}`;
  const at = new Map(map.sectors.map((sec) => [sec.id, sec]));
  const seatColor = new Map<string, string>(FACTION_IDS.map((f) => [map.seats[f].sector, shuffle ? '#e9fbff' : FACTIONS[f].color]));
  const links = map.links
    .map(([a, b]) => {
      const p = at.get(a);
      const q = at.get(b);
      return p && q ? `M${p.x} ${p.y}L${q.x} ${q.y}` : '';
    })
    .join('');
  const nodes = map.sectors
    .map((sec) => {
      const seat = seatColor.get(sec.id);
      if (seat) return `<circle cx="${sec.x}" cy="${sec.y}" r="34" fill="${seat}" stroke="#02040a" stroke-width="8"/>`;
      if (sec.id === map.borehole) return `<circle cx="${sec.x}" cy="${sec.y}" r="20" fill="none" stroke="${RESONANCE_COLOR}" stroke-width="10"/>`;
      return `<circle cx="${sec.x}" cy="${sec.y}" r="18" fill="#9fd8ee"/>`;
    })
    .join('');
  return (
    `<svg class="mapthumb" viewBox="${box}" preserveAspectRatio="xMidYMid meet" aria-hidden="true">` +
    `<path d="${path(map.land)}" fill="#14384f" stroke="#2b86ab" stroke-width="7" stroke-linejoin="round"/>` +
    (map.holes.length ? `<path d="${path(map.holes)}" fill="#060d18" stroke="#2b86ab" stroke-width="5" stroke-linejoin="round"/>` : '') +
    `<path d="${links}" fill="none" stroke="#5f9fc0" stroke-width="7" stroke-opacity="0.75"/>` +
    nodes +
    '</svg>'
  );
}

export function mapPreview(mapId: string, shuffle = false): string {
  const map = mapOf(mapId);
  const key = `${map.id}|${shuffle ? 1 : 0}`;
  let svg = cache.get(key);
  if (!svg) {
    svg = build(map, shuffle);
    cache.set(key, svg);
  }
  return svg;
}
