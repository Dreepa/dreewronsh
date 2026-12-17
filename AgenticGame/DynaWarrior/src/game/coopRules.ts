/**
 * Koop: was Verbündete füreinander tun können. Jede Funktion hier ist das Ziel eines Kommandos
 * (commands.ts), prüft selbst, ob sie zulässig ist, und ändert den Spielstand nur dann. Keine wirft.
 *
 * - transfer: Credits und Daten an einen Verbündeten überweisen.
 * - setPing:  ein Signal auf einen Sektor setzen („hier brauche ich Hilfe“ / „hier greifen wir an“).
 * - revive:   einen gefallenen Verbündeten zurückholen.
 */
import {
  COOP_REVIVE_CREDITS, COOP_REVIVE_SHARE, COOP_REVIVE_SHIELD, COOP_TRANSFER_MAX, allianceOf, allied, inAlliance, reviveCost,
} from './coop';
import { bus, corpMods, hqOf, humansOf, log, makeAgent, ref, selfRefs } from './core';
import { FACTION_IDS } from './data';
import { startClasses } from './modifiers';
import { refreshRecruits } from './sim';
import type { FactionId, GameState, PingKind } from './types';

const isAmount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= COOP_TRANSFER_MAX;

/** Warum f gerade nichts an to überweisen kann (Schlüssel für die Oberfläche), sonst null. */
export function transferBlocked(s: GameState, f: FactionId, to: FactionId): string | null {
  const c = s.corps[f];
  if (!s.coop || s.result || !c || !c.alive || c.control !== 'human') return 'game.blocked.over';
  if (!allied(s, f, to) || !inAlliance(s, f)) return 'coop.blocked.notAllied';
  return null;
}

/**
 * Überweist Credits und Daten an einen Verbündeten. Ganze Beträge, höchstens was da ist; Schulden
 * lassen sich so nicht machen. Auch ein gefallener Verbündeter kann empfangen (für seine Rückkehr).
 */
export function transfer(s: GameState, f: FactionId, to: FactionId, credits: number, data: number): boolean {
  if (!isAmount(credits) || !isAmount(data) || credits + data <= 0) return false;
  if (transferBlocked(s, f, to)) return false;
  const c = s.corps[f];
  const r = s.corps[to];
  if (credits > Math.floor(c.credits) || data > Math.floor(c.data)) return false;
  c.credits -= credits;
  c.data -= data;
  r.credits += credits;
  r.data += data;
  c.stats.given = (c.stats.given ?? 0) + credits;
  c.stats.dataGiven = (c.stats.dataGiven ?? 0) + data;
  const params = { from: ref.faction(f), to: ref.faction(to), credits, data };
  log(s, f, 'coop.log.sent', params, 'info');
  log(s, to, 'coop.log.received', params, 'good');
  return true;
}

/**
 * Setzt das Signal eines Bündnismitglieds (eines je Konzern; ein neues ersetzt das alte) oder löscht es.
 * Auch Gefallene dürfen signalisieren. Das Signal verfällt nach COOP_PING_DAYS (tickDay in sim.ts).
 */
export function setPing(s: GameState, f: FactionId, sectorId: string, kind: PingKind | 'clear'): boolean {
  const c = s.corps[f];
  if (!s.coop || s.result || !c || !inAlliance(s, f) || c.control !== 'human') return false;
  if (kind === 'clear') {
    if (!c.ping) return false;
    c.ping = null;
    return true;
  }
  if (kind !== 'help' && kind !== 'target') return false;
  if (!s.sectors.some((x) => x.id === sectorId)) return false;
  // Dasselbe Signal noch einmal: nichts zu tun (schützt vor Dauerfeuer).
  if (c.ping && c.ping.sector === sectorId && c.ping.kind === kind && c.ping.day === s.day) return false;
  c.ping = { sector: sectorId, kind, day: s.day };
  bus.emit({ type: 'ping', corp: f, sectorId, kind });
  return true;
}

/** Warum payer den Verbündeten ally gerade nicht zurückholen kann (Schlüssel), sonst null. */
export function reviveBlocked(s: GameState, payer: FactionId, ally: FactionId): string | null {
  const p = s.corps[payer];
  const v = s.corps[ally];
  if (!s.coop || s.result || !p || !v) return 'game.blocked.over';
  if (!inAlliance(s, payer) || !inAlliance(s, ally)) return 'coop.blocked.notAllied';
  if (v.alive) return 'coop.blocked.notFallen';
  // Wer zahlt, muss selbst im Spiel sein – oder der Gefallene selbst sein, der sein Restvermögen einsetzt.
  if (payer !== ally && (!p.alive || p.control !== 'human')) return 'game.blocked.over';
  if (payer === ally && p.control !== 'human') return 'game.blocked.over';
  // Ohne einen lebenden Partner gibt es keine Rückkehr: Dann ist die Partie ohnehin vorbei.
  if (!humansOf(s).some((h) => h !== ally)) return 'game.blocked.over';
  if (p.credits < reviveCost(s, ally)) return 'game.blocked.credits';
  return null;
}

/**
 * Holt einen gefallenen Verbündeten zurück: Er steht wieder mit COOP_REVIVE_SHARE Prozent in seinem
 * Hauptquartier (alle anderen dort schrumpfen anteilig auf den Rest), abgesichert für
 * COOP_REVIVE_SHIELD Tage, mit seinen überlebenden Agenten (mindestens zwei) und etwas Startgeld.
 * Jede weitere Rettung desselben Konzerns kostet mehr.
 */
export function revive(s: GameState, payer: FactionId, ally: FactionId): boolean {
  if (reviveBlocked(s, payer, ally)) return false;
  const p = s.corps[payer];
  const v = s.corps[ally];
  p.credits -= reviveCost(s, ally);
  if (payer !== ally) p.stats.revives = (p.stats.revives ?? 0) + 1;
  v.alive = true;
  v.fate = null;
  v.revived = (v.revived ?? 0) + 1;
  v.debtDays = 0;
  v.credits = Math.max(0, v.credits) + COOP_REVIVE_CREDITS;
  v.heat = Math.min(v.heat, 40);
  v.pendingEvent = null;
  v.lastEventDay = s.day;
  v.ping = null;

  const hq = hqOf(s, ally);
  let others = 0;
  for (const g of FACTION_IDS) if (g !== ally) others += hq.influence[g];
  const k = others > 0 ? Math.min(1, (100 - COOP_REVIVE_SHARE) / others) : 1;
  for (const g of FACTION_IDS) if (g !== ally) hq.influence[g] *= k;
  hq.influence[ally] = COOP_REVIVE_SHARE;
  hq.shield = COOP_REVIVE_SHIELD;
  hq.shieldBy = ally;

  for (const a of v.agents) {
    a.status = 'idle';
    a.op = null;
    a.recover = 0;
    a.location = hq.id;
    a.strain = Math.min(a.strain, 50);
  }
  const classes = startClasses(corpMods(s, ally)) ?? (['ghost', 'suit'] as const);
  for (let i = 0; v.agents.length < 2; i++) v.agents.push(makeAgent(s, ally, classes[i % classes.length], 1, hq.id));
  refreshRecruits(s, ally);

  const params = { faction: ref.faction(ally), by: ref.faction(payer), ...selfRefs(s, ally) };
  for (const h of allianceOf(s)) log(s, h, h === ally ? 'coop.log.revivedSelf' : 'coop.log.revived', params, 'major');
  bus.emit({ type: 'flip', sectorId: hq.id, to: ally, from: null });
  return true;
}
