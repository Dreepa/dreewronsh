/**
 * Testspieler für den Koop-Modus. Wie die Testspieler in sim.test.ts spielen sie ausschließlich über
 * Kommandos; anders als jene kennen sie ihre Seite: Sie greifen nur das Kartell an, stützen bedrängte
 * Hauptquartiere der Verbündeten, folgen Signalen, überweisen Überschüsse und holen Gefallene zurück.
 * team: false schaltet all das ab – dann spielt jeder für sich (als Vergleich in den Balance-Tabellen).
 */
import { rand } from '../src/engine/rng';
import { applyCommand } from '../src/game/commands';
import { activePings, alliesOf, foeShare, reviveCost, roomFor, sideShare, topFoe } from '../src/game/coop';
import { reviveBlocked } from '../src/game/coopRules';
import { controller, has, hops, hqOf, maxAgents, sectorById } from '../src/game/core';
import { DIRECTIVES, FACTION_IDS, OPS } from '../src/game/data';
import { createGame, directiveBlocked, incomePerDay, opBlocked, opChance, opCost, recruitCost, tickDay } from '../src/game/sim';
import { STORY_BY_ID } from '../src/game/story';
import type { Agent, Command, Difficulty, DirectiveId, FactionId, GameSetup, GameState, OpId, Sector } from '../src/game/types';

export type Issue = (cmd: Command) => boolean;
export const direct = (s: GameState, tape?: Command[]): Issue => (cmd) => {
  const ok = applyCommand(s, cmd);
  if (ok) tape?.push(cmd);
  return ok;
};

export interface CoopBotOpts {
  /** Spielen die Testspieler als Mannschaft (Hilfe, Überweisungen, Rettung, Signale)? Vorgabe: ja. */
  team?: boolean;
}

const WISHLIST: DirectiveId[] = ['shellcos', 'blackclinic', 'academy', 'ghostnet', 'lobby', 'bastion', 'warchest'];

const HOPS = new Map<string, number>();
function dist(s: GameState, a: string, b: string): number {
  const key = `${s.sectors.length}:${a}>${b}`;
  let v = HOPS.get(key);
  if (v === undefined) {
    v = hops(s, a, b);
    HOPS.set(key, v);
  }
  return v;
}

function answerEvent(s: GameState, corp: FactionId, bot: { rng: number }, issue: Issue): void {
  const p = s.corps[corp].pendingEvent;
  if (!p) return;
  const e = STORY_BY_ID[p.id];
  const start = Math.floor(rand(bot) * e.choices.length);
  for (let i = 0; i < e.choices.length; i++) {
    if (issue({ type: 'event', corp, event: p.id, choice: (start + i) % e.choices.length })) return;
  }
}

/** Ein Zug eines Koop-Testspielers. */
export function coopBotTurn(s: GameState, me: FactionId, bot: { rng: number }, opts: CoopBotOpts = {}, issue: Issue = direct(s)): void {
  const c = s.corps[me];
  if (s.result || c.control !== 'human') return;
  const team = opts.team !== false;
  const allies = alliesOf(s, me);

  // Gefallen: um Hilfe rufen und, wenn die eigene Kasse reicht, selbst zurückkehren.
  if (!c.alive) {
    if (!team) return;
    if (!reviveBlocked(s, me, me)) issue({ type: 'revive', corp: me, ally: me });
    else if (!c.ping) issue({ type: 'ping', corp: me, sector: hqOf(s, me).id, kind: 'help' });
    return;
  }

  const home = hqOf(s, me);
  const hq = home.id;
  const foes = FACTION_IDS.filter((f) => f !== me && !allies.includes(f));
  const busyWith = (op: OpId, sectorId?: string): boolean =>
    c.agents.some((x) => x.op?.op === op && (sectorId === undefined || x.op.sector === sectorId));
  const tryOp = (a: Agent, op: OpId, sec: Sector, reserve = 0): boolean => {
    if (opBlocked(s, me, a, op, sec) || c.credits - opCost(s, me, op, sec) < reserve) return false;
    return issue({ type: 'op', corp: me, agent: a.id, op, sector: sec.id });
  };

  answerEvent(s, me, bot, issue);
  if (s.result) return;

  if (team) {
    // Gefallene Verbündete zurückholen, sobald es die Kasse erlaubt.
    for (const f of allies) {
      if (s.corps[f].alive || c.credits < reviveCost(s, f) + 400) continue;
      issue({ type: 'revive', corp: me, ally: f });
    }
    // Überschüsse teilen: Wer klamm ist (oder gefallen und auf seine Rückkehr spart), bekommt etwas ab.
    if (c.credits >= 2400) {
      let poor: FactionId | null = null;
      for (const f of allies) {
        const need = s.corps[f].alive ? s.corps[f].credits < 350 : s.corps[f].control === 'human';
        if (need && (poor === null || s.corps[f].credits < s.corps[poor].credits)) poor = f;
      }
      if (poor) issue({ type: 'transfer', corp: me, to: poor, credits: 600, data: 0 });
    }
    // Um Hilfe rufen, wenn das eigene Hauptquartier wankt.
    const danger = foeShare(s, home, me) >= 38;
    if (danger && c.ping?.sector !== hq) issue({ type: 'ping', corp: me, sector: hq, kind: 'help' });
    else if (!danger && c.ping?.sector === hq && foeShare(s, home, me) < 25) issue({ type: 'ping', corp: me, sector: hq, kind: 'clear' });
  }

  const nextId = WISHLIST.find((id) => !has(c, id));
  const next = nextId ? DIRECTIVES.find((x) => x.id === nextId)! : null;
  if (next && !directiveBlocked(s, me, next.id) && c.credits - next.credits >= 250) issue({ type: 'directive', corp: me, id: next.id });
  if (s.result) return;
  const needData = !!next && c.data < next.data;

  if (c.agents.length < maxAgents(s, me) && incomePerDay(s, me).net >= 45) {
    let pickIdx = -1;
    c.recruits.forEach((r, i) => {
      if (c.credits - recruitCost(s, me, r) < 300) return;
      if (pickIdx < 0 || r.level > c.recruits[pickIdx].level) pickIdx = i;
    });
    if (pickIdx >= 0) issue({ type: 'recruit', corp: me, agent: c.recruits[pickIdx].id });
  }

  const strainMul = (1 + s.resonance / 100) * (has(c, 'choir') ? 1.5 : 1);
  const smearAhead = foes.some((r) => s.corps[r].plan?.kind === 'smear' && s.corps[r].plan?.victim === me);
  const dampening = s.resonance >= 30;
  const dampers = c.agents.filter((x) => x.op?.op === 'dampen').length;
  let dampened = 0;
  // Wo ein Verbündeter Hilfe braucht: sein Signal oder sein bedrängtes Hauptquartier.
  const calls: Sector[] = [];
  if (team) {
    for (const p of activePings(s)) if (p.corp !== me && p.kind === 'help') calls.push(sectorById(s, p.sector));
    for (const f of allies) {
      if (!s.corps[f].alive) continue;
      const theirs = hqOf(s, f);
      if (foeShare(s, theirs, f) >= 35 && !calls.includes(theirs)) calls.push(theirs);
    }
  }
  let helping = c.agents.filter((x) => x.op && calls.some((sec) => sec.id === x.op!.sector)).length;

  for (const a of c.agents) {
    if (a.status !== 'idle' || a.strain > 60) continue;
    const here = sectorById(s, a.location);
    const safe = (op: OpId): boolean => a.strain + OPS[op].strain * strainMul * 1.3 < 92;

    // 1. Aufsicht beruhigen.
    if (c.heat > (smearAhead ? 40 : 52) && (c.heat > 72 || !busyWith('purge')) && safe('purge') && tryOp(a, 'purge', here)) continue;

    // 2. Das eigene Hauptquartier geht vor.
    const homeFoe = topFoe(s, home, me);
    if (homeFoe && (foeShare(s, home, me) >= 22 || sideShare(s, home, me) < 60) && dist(s, a.location, hq) <= 3) {
      if (home.shield === 0 && foeShare(s, home, me) >= 32 && !busyWith('fortify', hq) && tryOp(a, 'fortify', home)) continue;
      if (opChance(s, me, a, 'sabotage', home) >= 0.5 && safe('sabotage') && tryOp(a, 'sabotage', home)) continue;
      if (tryOp(a, 'subvert', home) || tryOp(a, 'infiltrate', home)) continue;
    }

    // 2b. Dem Verbündeten beistehen: höchstens die Hälfte der Leute, und nur in Reichweite.
    let done = false;
    if (helping < Math.ceil(c.agents.length / 2)) {
      for (const sec of calls) {
        if (dist(s, a.location, sec.id) > 3) continue;
        if (sec.shield === 0 && !busyWith('fortify', sec.id) && tryOp(a, 'fortify', sec, 150)) done = true;
        else if (opChance(s, me, a, 'sabotage', sec) >= 0.45 && safe('sabotage') && tryOp(a, 'sabotage', sec, 100)) done = true;
        else if (tryOp(a, 'subvert', sec, 200) || tryOp(a, 'infiltrate', sec)) done = true;
        if (done) break;
      }
      if (done) {
        helping++;
        continue;
      }
    }

    // 3. Angekündigte Vorstöße abfangen (eigene Sektoren, im Team auch die der Verbündeten).
    for (const r of foes) {
      const plan = s.corps[r].plan;
      if (!plan || (plan.kind !== 'offensive' && plan.kind !== 'pricewar')) continue;
      if (plan.victim !== me && !(team && plan.victim && allies.includes(plan.victim))) continue;
      const sec = sectorById(s, plan.sectorId);
      if (sideShare(s, sec, me) < 40 || sec.shield > plan.daysLeft || busyWith('fortify', sec.id)) continue;
      if (dist(s, a.location, sec.id) + OPS.fortify.days > plan.daysLeft) continue;
      if (plan.victim !== me && c.credits < 600) continue;
      if (tryOp(a, 'fortify', sec, 100)) {
        done = true;
        break;
      }
    }
    if (done) continue;

    // 4. Wackelnde eigene Sektoren stützen.
    for (const sec of s.sectors) {
      if (controller(sec) !== me || sec.influence[me] >= 62 || dist(s, a.location, sec.id) > 2) continue;
      if (foeShare(s, sec, me) < 25) continue;
      if (sec.shield === 0 && !busyWith('fortify', sec.id) && tryOp(a, 'fortify', sec, 300)) done = true;
      else if (tryOp(a, 'subvert', sec, 300) || tryOp(a, 'infiltrate', sec)) done = true;
      if (done) break;
    }
    if (done) continue;

    // 4b. Dem Unterton die Sektoren wieder abnehmen.
    if (dampening && dampers + dampened < (s.resonance >= 75 ? 4 : s.resonance >= 50 ? 2 : 1) && safe('dampen')) {
      let best: Sector | null = null;
      let bestV = 0;
      for (const sec of s.sectors) {
        const dd = dist(s, a.location, sec.id);
        if (sec.stillness < 20 || dd > 4 || busyWith('dampen', sec.id) || opBlocked(s, me, a, 'dampen', sec)) continue;
        const v = (opChance(s, me, a, 'dampen', sec) * Math.min(34, sec.stillness)) / (OPS.dampen.days + dd);
        if (v > bestV) {
          bestV = v;
          best = sec;
        }
      }
      if (best && opChance(s, me, a, 'dampen', best) >= 0.4 && tryOp(a, 'dampen', best, 100)) {
        dampened++;
        continue;
      }
    }

    // 5. Daten und Kleingeld.
    if ((needData || c.credits < 150) && safe('datamine') && (!busyWith('datamine') || a.stats.net >= 6)) {
      let best: Sector | null = null;
      let bestV = 0;
      for (const sec of s.sectors) {
        const dd = dist(s, a.location, sec.id);
        if (dd > 2 || opBlocked(s, me, a, 'datamine', sec)) continue;
        const v = (opChance(s, me, a, 'datamine', sec) * (10 + sec.wealth * 2) * (sec.trait === 'archive' ? 2 : 1)) / (3 + dd);
        if (v > bestV) {
          bestV = v;
          best = sec;
        }
      }
      if (best && opChance(s, me, a, 'datamine', best) >= 0.45 && tryOp(a, 'datamine', best)) continue;
    }

    // 6. Expansion gegen das Kartell: Wert pro Tag, gebündelt auf Sektoren kurz vor dem Kippen.
    let best: { op: OpId; sec: Sector; score: number } | null = null;
    const poor = 1 - Math.min(1, c.credits / 1500);
    for (const sec of s.sectors) {
      const dd = dist(s, a.location, sec.id);
      if (dd > 3 || roomFor(s, sec, me) < 4) continue;
      // Im Team zählt, was das Bündnis hält; allein nur das eigene.
      const ours = team ? sideShare(s, sec, me) : sec.influence[me];
      const foe = topFoe(s, sec, me);
      const foeTop = foe ? sec.influence[foe] : 0;
      const need = ours < 50 ? 1 + ours / 50 : ours < 70 ? 0.8 : ours < 85 ? 0.3 : 0;
      if (need <= 0) continue;
      // Signal „hier greifen wir an“: gemeinsam auf denselben Sektor.
      const called = team && activePings(s).some((p) => p.kind === 'target' && p.sector === sec.id) ? 1.3 : 1;
      for (const op of ['infiltrate', 'subvert', 'sabotage'] as const) {
        if (!safe(op) || opBlocked(s, me, a, op, sec)) continue;
        let value: number;
        if (op === 'infiltrate') value = 7.5;
        else if (op === 'subvert') value = 11.5 + Math.min(10, foeTop) * 0.5;
        else value = foeTop >= 45 && ours >= 15 && c.heat < 45 ? 9 : 0;
        if (value <= 0) continue;
        const cost = opCost(s, me, op, sec);
        if (c.credits - cost < 60) continue;
        const chance = opChance(s, me, a, op, sec);
        if (chance < 0.3) continue;
        const score = ((chance * value * need * called * (1 + sec.wealth / 20)) / (OPS[op].days + dd)) - (cost / 100) * poor;
        if (!best || score > best.score) best = { op, sec, score };
      }
    }
    if (best) issue({ type: 'op', corp: me, agent: a.id, op: best.op, sector: best.sec.id });
  }
}

/** Eine Koop-Partie mit Testspielern. Liefert den Spielstand und alle angenommenen Kommandos je Tag. */
export function playCoop(
  seed: number, humans: FactionId[], days: number, difficulty: Difficulty = 'normal',
  opts: CoopBotOpts & { setup?: GameSetup; onDay?: (s: GameState, issue: Issue) => void } = {},
): { s: GameState; tape: Command[][] } {
  const s = createGame(seed, difficulty, { mode: 'multi', humans, coop: true, ...opts.setup });
  const bots = new Map(humans.map((h, i) => [h, { rng: seed * 31 + i }]));
  const tape: Command[][] = [];
  for (let d = 0; d < days && !s.result; d++) {
    const today: Command[] = [];
    const issue = direct(s, today);
    opts.onDay?.(s, issue);
    for (const h of FACTION_IDS) if (humans.includes(h)) coopBotTurn(s, h, bots.get(h)!, opts, issue);
    tickDay(s);
    tape.push(today);
  }
  return { s, tape };
}
