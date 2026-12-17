/**
 * Testspieler für die Kampagne. Er spielt wie die Testspieler aus sim.test.ts und coopBot.ts ausschließlich
 * über Kommandos und wirtschaftet, verteidigt und expandiert wie sie – liest aber zusätzlich die Ziele des
 * Kapitels aus dem Spielstand (goalViews) und richtet sich danach: Sektor nehmen und halten, Gegenspieler
 * im Hauptquartier angreifen, Rücklagen bilden, dämpfen, die Resonanz im Band halten.
 * Solo wie im Koop derselbe Spieler: Die Auskünfte aus coop.ts gelten außerhalb des Koop für den eigenen Konzern.
 */
import { rand } from '../src/engine/rng';
import { applyCommand } from '../src/game/commands';
import { chapterSetup, type ChapterCarry } from '../src/game/campaign';
import { activePings, alliesOf, foeShare, reviveCost, roomFor, sideHolds, sideShare, topFoe } from '../src/game/coop';
import { reviveBlocked } from '../src/game/coopRules';
import { controlledCount, controller, has, hops, hqOf, maxAgents, sectorById } from '../src/game/core';
import { DIRECTIVES, FACTION_IDS, OPS } from '../src/game/data';
import { chapterOf, goalViews } from '../src/game/scenario';
import { ctxOf, sectorRef, type ChapterDef } from '../src/game/scenarioKit';
import { createGame, directiveBlocked, incomePerDay, opAvailable, opBlocked, opChance, opCost, recruitCost, tickDay } from '../src/game/sim';
import { STORY_BY_ID } from '../src/game/story';
import type { Agent, Command, Difficulty, DirectiveId, FactionId, GameState, OpId, Sector } from '../src/game/types';

export type Issue = (cmd: Command) => boolean;
export const direct = (s: GameState, tape?: Command[]): Issue => (cmd) => {
  const ok = applyCommand(s, cmd);
  if (ok) tape?.push(cmd);
  return ok;
};

export interface CampaignBotOpts {
  /**
   * Wie der Testspieler Ereignisse beantwortet: 'random' (irgendeine mögliche Wahl), 'first' (die Vorgabe),
   * 'last' (die letzte mögliche – in der Kampagne meist die, die dem Unterton nachgibt).
   */
  events?: 'random' | 'first' | 'last';
}

const WISHLIST: DirectiveId[] = ['shellcos', 'blackclinic', 'academy', 'ghostnet', 'lobby', 'bastion', 'warchest'];

const HOPS = new Map<string, number>();
function dist(s: GameState, a: string, b: string): number {
  const key = `${s.map}:${a}>${b}`;
  let v = HOPS.get(key);
  if (v === undefined) {
    v = hops(s, a, b);
    HOPS.set(key, v);
  }
  return v;
}

function answerEvent(s: GameState, corp: FactionId, bot: { rng: number }, issue: Issue, mode: CampaignBotOpts['events']): void {
  const p = s.corps[corp].pendingEvent;
  if (!p) return;
  const e = STORY_BY_ID[p.id];
  const n = e.choices.length;
  const order = mode === 'first' ? [...Array(n).keys()] : mode === 'last' ? [...Array(n).keys()].reverse() : null;
  if (order) {
    for (const i of order) if (issue({ type: 'event', corp, event: p.id, choice: i })) return;
    return;
  }
  const start = Math.floor(rand(bot) * n);
  for (let i = 0; i < n; i++) if (issue({ type: 'event', corp, event: p.id, choice: (start + i) % n })) return;
}

/** Ein Zug des Kampagnen-Testspielers. */
export function campaignBotTurn(s: GameState, me: FactionId, bot: { rng: number }, opts: CampaignBotOpts = {}, issue: Issue = direct(s)): void {
  const c = s.corps[me];
  if (s.result || c.control !== 'human') return;
  const allies = alliesOf(s, me);

  if (!c.alive) {
    if (!s.coop) return;
    if (!reviveBlocked(s, me, me)) issue({ type: 'revive', corp: me, ally: me });
    else if (!c.ping) issue({ type: 'ping', corp: me, sector: hqOf(s, me).id, kind: 'help' });
    return;
  }

  const ch = chapterOf(s);
  const x = ch ? ctxOf(s, ch) : null;
  const goals = goalViews(s).filter((g) => !g.side);
  const open = (kind: string) => goals.find((g) => g.def.kind === kind && !g.state.done);
  const main = (kind: string) => goals.find((g) => g.def.kind === kind);

  const home = hqOf(s, me);
  const hq = home.id;
  const foes = FACTION_IDS.filter((f) => f !== me && !allies.includes(f));
  const busyWith = (op: OpId, sectorId?: string): boolean =>
    c.agents.some((a) => a.op?.op === op && (sectorId === undefined || a.op.sector === sectorId));
  const tryOp = (a: Agent, op: OpId, sec: Sector, reserve = 0): boolean => {
    if (opBlocked(s, me, a, op, sec) || c.credits - opCost(s, me, op, sec) < reserve) return false;
    return issue({ type: 'op', corp: me, agent: a.id, op, sector: sec.id });
  };

  answerEvent(s, me, bot, issue, opts.events);
  if (s.result) return;

  if (s.coop) {
    for (const f of allies) {
      if (s.corps[f].alive || c.credits < reviveCost(s, f) + 400) continue;
      issue({ type: 'revive', corp: me, ally: f });
    }
    const danger = foeShare(s, home, me) >= 38;
    if (danger && c.ping?.sector !== hq) issue({ type: 'ping', corp: me, sector: hq, kind: 'help' });
    else if (!danger && c.ping?.sector === hq && foeShare(s, home, me) < 25) issue({ type: 'ping', corp: me, sector: hq, kind: 'clear' });
  }

  // Rücklagen bilden: Sobald die Fläche steht (oder die Zeit drängt), wird nur noch das Nötigste ausgegeben.
  const reserveGoal = open('credits');
  const groundGoal = main('sectors');
  const saving = !!reserveGoal && ((groundGoal?.state.done ?? true) || s.day >= 150);
  // Im Koop teilt, wer hat: Das Ziel gilt für die gemeinsame Kasse, aber niemand soll dabei verhungern.
  if (s.coop && c.credits >= 2400 && !saving) {
    let poor: FactionId | null = null;
    for (const f of allies) {
      const need = s.corps[f].alive ? s.corps[f].credits < 350 : s.corps[f].control === 'human';
      if (need && (poor === null || s.corps[f].credits < s.corps[poor].credits)) poor = f;
    }
    if (poor) issue({ type: 'transfer', corp: me, to: poor, credits: 600, data: 0 });
  }

  const nextId = WISHLIST.find((id) => !has(c, id));
  const next = nextId ? DIRECTIVES.find((d) => d.id === nextId)! : null;
  if (next && !(saving && next.id !== 'shellcos') && !directiveBlocked(s, me, next.id) && c.credits - next.credits >= 250) {
    issue({ type: 'directive', corp: me, id: next.id });
  }
  if (s.result) return;
  const needData = (!!next && c.data < next.data) || !!goalViews(s).find((g) => g.def.kind === 'data' && !g.state.done);

  if (c.agents.length < maxAgents(s, me) && incomePerDay(s, me).net >= 45 && !(saving && c.agents.length >= 3)) {
    let pickIdx = -1;
    c.recruits.forEach((r, i) => {
      if (c.credits - recruitCost(s, me, r) < 300) return;
      if (pickIdx < 0 || r.level > c.recruits[pickIdx].level) pickIdx = i;
    });
    if (pickIdx >= 0) issue({ type: 'recruit', corp: me, agent: c.recruits[pickIdx].id });
  }

  const strainMul = (1 + s.resonance / 100) * (has(c, 'choir') ? 1.5 : 1);
  const smearAhead = foes.some((r) => s.corps[r].plan?.kind === 'smear' && s.corps[r].plan?.victim === me);

  // Was das Kapitel verlangt.
  const holdGoal = open('hold') ?? open('band');
  const focus = holdGoal && x ? sectorRef(s, x, holdGoal.def.sector) : null;
  const absorbGoal = open('absorb');
  const prey = absorbGoal && x ? hqOf(s, x.foe) : null;
  const approachesHeld = prey ? prey.links.filter((n) => controller(sectorById(s, n)) !== x!.foe).length : 0;
  const band = open('band');
  const quietGoal = open('quiet');
  const resGoal = main('resMax');
  const canDampen = opAvailable(s, 'dampen');
  // Wie viele Leute dämpfen sollen.
  let dampWant = 0;
  if (canDampen) {
    if (quietGoal) dampWant = Math.max(2, c.agents.length - 1);
    else if (band) dampWant = s.resonance > (band.def.hi ?? 100) - 4 ? 4 : s.resonance > (band.def.hi ?? 100) - 10 ? 2 : s.resonance > (band.def.hi ?? 100) - 14 ? 1 : 0;
    else if (resGoal) dampWant = s.resonance >= resGoal.target - 12 ? 4 : s.resonance >= resGoal.target - 28 ? 2 : s.resonance >= 25 ? 1 : 0;
    else dampWant = s.resonance >= 75 ? 4 : s.resonance >= 50 ? 2 : s.resonance >= 30 ? 1 : 0;
  }
  const mayAttune = !!band && has(c, 'deeplisten') && s.resonance < (band.def.lo ?? 0) + 3;
  let dampers = c.agents.filter((a) => a.op?.op === 'dampen').length;
  let attuners = c.agents.filter((a) => a.op?.op === 'attune').length;
  let onFocus = c.agents.filter((a) => a.op && (a.op.sector === focus?.id || a.op.sector === prey?.id)).length;
  const focusMax = Math.max(1, Math.ceil(c.agents.length * 0.67));

  const calls: Sector[] = [];
  if (s.coop) {
    for (const p of activePings(s)) if (p.corp !== me && p.kind === 'help') calls.push(sectorById(s, p.sector));
    for (const f of allies) {
      if (!s.corps[f].alive) continue;
      const theirs = hqOf(s, f);
      if (foeShare(s, theirs, f) >= 35 && !calls.includes(theirs)) calls.push(theirs);
    }
  }
  let helping = c.agents.filter((a) => a.op && calls.some((sec) => sec.id === a.op!.sector)).length;

  for (const a of c.agents) {
    if (a.status !== 'idle' || a.strain > 60) continue;
    const here = sectorById(s, a.location);
    const safe = (op: OpId): boolean => a.strain + OPS[op].strain * strainMul * 1.3 < 92;

    // 1. Aufsicht beruhigen.
    const heatGoal = goalViews(s).find((g) => g.def.kind === 'heatMax');
    const heatLine = Math.min(smearAhead ? 40 : 52, heatGoal ? heatGoal.target - 6 : 100);
    if (c.heat > heatLine && (c.heat > 72 || !busyWith('purge')) && safe('purge') && tryOp(a, 'purge', here)) continue;

    // 2. Das eigene Hauptquartier geht vor.
    const homeFoe = topFoe(s, home, me);
    if (homeFoe && (foeShare(s, home, me) >= 22 || sideShare(s, home, me) < 60) && dist(s, a.location, hq) <= 3) {
      if (home.shield === 0 && foeShare(s, home, me) >= 32 && !busyWith('fortify', hq) && tryOp(a, 'fortify', home)) continue;
      if (opChance(s, me, a, 'sabotage', home) >= 0.5 && safe('sabotage') && tryOp(a, 'sabotage', home)) continue;
      if (tryOp(a, 'subvert', home) || tryOp(a, 'infiltrate', home)) continue;
    }

    // 2a. Resonanz im Band: einstimmen, wenn sie zu leise wird.
    if (mayAttune && attuners < 1 && safe('attune')) {
      let best: Sector | null = null;
      for (const sec of s.sectors) {
        if (dist(s, a.location, sec.id) > 3 || opBlocked(s, me, a, 'attune', sec)) continue;
        if (!best || opChance(s, me, a, 'attune', sec) > opChance(s, me, a, 'attune', best)) best = sec;
      }
      if (best && tryOp(a, 'attune', best)) {
        attuners++;
        continue;
      }
    }

    // 2b. Dämpfen, wo das Kapitel es verlangt.
    if (dampers < dampWant && safe('dampen')) {
      let best: Sector | null = null;
      let bestV = 0;
      for (const sec of s.sectors) {
        const dd = dist(s, a.location, sec.id);
        const floor = quietGoal ? 50 : 20;
        if (sec.stillness < floor || dd > (quietGoal ? 9 : 4) || busyWith('dampen', sec.id) || opBlocked(s, me, a, 'dampen', sec)) continue;
        // Für „höchstens n stille Sektoren“ zählen die, die mit wenigen Zügen unter die Schwelle fallen.
        const near = quietGoal ? 1 + (100 - sec.stillness) / 60 : 1;
        const v = (opChance(s, me, a, 'dampen', sec) * Math.min(34, sec.stillness) * near) / (OPS.dampen.days + dd);
        if (v > bestV) {
          bestV = v;
          best = sec;
        }
      }
      if (best && opChance(s, me, a, 'dampen', best) >= 0.35 && tryOp(a, 'dampen', best, 60)) {
        dampers++;
        continue;
      }
    }

    // 2c. Der Sektor, um den es geht: nehmen, halten, absichern.
    if (focus && onFocus < focusMax && dist(s, a.location, focus.id) <= 6) {
      const ours = sideShare(s, focus, me);
      const foeTop = topFoe(s, focus, me);
      const foeInf = foeTop ? focus.influence[foeTop] : 0;
      let did = false;
      if (ours >= 50 && focus.shield === 0 && foeInf >= 18 && !busyWith('fortify', focus.id)) did = tryOp(a, 'fortify', focus);
      if (!did && ours < 72) {
        if (foeInf >= 35 && ours >= 15 && c.heat < 55 && opChance(s, me, a, 'sabotage', focus) >= 0.45 && safe('sabotage')) did = tryOp(a, 'sabotage', focus);
        if (!did && roomFor(s, focus, me) >= 4) {
          const sub = opChance(s, me, a, 'subvert', focus) * 12;
          const inf = opChance(s, me, a, 'infiltrate', focus) * 7.5;
          did = sub >= inf ? tryOp(a, 'subvert', focus, 60) || tryOp(a, 'infiltrate', focus) : tryOp(a, 'infiltrate', focus) || tryOp(a, 'subvert', focus, 60);
        }
      }
      if (did) {
        onFocus++;
        continue;
      }
    }

    // 2d. Den Gegenspieler schlucken: erst seine Zugänge nehmen, dann alles auf sein Hauptquartier.
    if (prey && approachesHeld >= 2 && onFocus < focusMax && dist(s, a.location, prey.id) <= 5) {
      const ours = sideShare(s, prey, me);
      let did = false;
      if (ours >= 20 && c.heat < 60 && opChance(s, me, a, 'sabotage', prey) >= 0.35 && safe('sabotage')) did = tryOp(a, 'sabotage', prey, 80);
      if (!did) {
        const sub = opChance(s, me, a, 'subvert', prey) * 14;
        const inf = opChance(s, me, a, 'infiltrate', prey) * 7.5;
        if (Math.max(sub / 14, inf / 7.5) >= 0.28) did = sub >= inf ? tryOp(a, 'subvert', prey, 80) || tryOp(a, 'infiltrate', prey) : tryOp(a, 'infiltrate', prey) || tryOp(a, 'subvert', prey, 80);
      }
      if (did) {
        onFocus++;
        continue;
      }
    }

    // 2e. Dem Verbündeten beistehen.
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

    // 3. Angekündigte Vorstöße abfangen.
    for (const r of foes) {
      const plan = s.corps[r].plan;
      if (!plan || (plan.kind !== 'offensive' && plan.kind !== 'pricewar')) continue;
      if (plan.victim !== me && !(plan.victim && allies.includes(plan.victim))) continue;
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

    // 5. Daten und Kleingeld; beim Sparen auch als Einnahmequelle.
    if ((needData || c.credits < 150 || saving) && safe('datamine') && (saving || !busyWith('datamine') || a.stats.net >= 6)) {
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
      if (best && opChance(s, me, a, 'datamine', best) >= 0.45 && c.heat < (heatGoal ? heatGoal.target - 4 : 60) && tryOp(a, 'datamine', best)) continue;
    }

    // 6. Expansion: Wert pro Tag, gebündelt auf Sektoren kurz vor dem Kippen.
    if (saving && (groundGoal?.state.done ?? true)) continue;
    let best: { op: OpId; sec: Sector; score: number } | null = null;
    const poor = 1 - Math.min(1, c.credits / 1500);
    for (const sec of s.sectors) {
      const dd = dist(s, a.location, sec.id);
      if (dd > 3 || roomFor(s, sec, me) < 4) continue;
      const ours = sideShare(s, sec, me);
      const foe = topFoe(s, sec, me);
      const foeTop = foe ? sec.influence[foe] : 0;
      const need = ours < 50 ? 1 + ours / 50 : ours < 70 ? 0.8 : ours < 85 ? 0.3 : 0;
      if (need <= 0) continue;
      const called = s.coop && activePings(s).some((p) => p.kind === 'target' && p.sector === sec.id) ? 1.3 : 1;
      // Auf dem Weg zum Gegenspieler zählen seine Sektoren mehr.
      const toward = prey && sec.links.includes(prey.id) && controller(sec) === x?.foe ? 2.2 : prey && controller(sec) === x?.foe ? 1.3 : 1;
      for (const op of ['infiltrate', 'subvert', 'sabotage'] as const) {
        if (!safe(op) || opBlocked(s, me, a, op, sec)) continue;
        let value: number;
        if (op === 'infiltrate') value = 7.5;
        else if (op === 'subvert') value = 11.5 + Math.min(10, foeTop) * 0.5;
        else value = foeTop >= 45 && ours >= 15 && c.heat < 45 ? 9 : 0;
        if (value <= 0) continue;
        const cost = opCost(s, me, op, sec);
        if (c.credits - cost < (saving ? 400 : 60)) continue;
        const chance = opChance(s, me, a, op, sec);
        if (chance < 0.3) continue;
        const score = (chance * value * need * called * toward * (1 + sec.wealth / 20)) / (OPS[op].days + dd) - (cost / 100) * poor;
        if (!best || score > best.score) best = { op, sec, score };
      }
    }
    if (best) issue({ type: 'op', corp: me, agent: a.id, op: best.op, sector: best.sec.id });
  }
}

export interface ChapterRun {
  s: GameState;
  tape: Command[][];
}

/** Spielt ein Kapitel mit Testspielern: humans 1 (solo), 2 oder 3 (Koop). */
export function playChapter(
  ch: ChapterDef, seed: number, humans = 1, difficulty: Difficulty = 'normal',
  opts: CampaignBotOpts & { carry?: ChapterCarry; days?: number } = {},
): ChapterRun {
  const s = createGame(seed, difficulty, chapterSetup(ch, humans, opts.carry));
  const bots = new Map(s.humans.map((h, i) => [h, { rng: seed * 31 + i }]));
  const tape: Command[][] = [];
  const limit = opts.days ?? ch.deadline + 30;
  for (let d = 0; d < limit && !s.result; d++) {
    const today: Command[] = [];
    const issue = direct(s, today);
    for (const h of FACTION_IDS) if (s.humans.includes(h)) campaignBotTurn(s, h, bots.get(h)!, opts, issue);
    tickDay(s);
    tape.push(today);
  }
  return { s, tape };
}

/** Kurzfassung einer Kapitelpartie für die Balance-Tabellen. */
export function runFacts(s: GameState): { won: boolean; day: number; cause: string; sectors: number; resonance: number } {
  const lead = s.humans[0];
  return {
    won: s.result?.scenario === 'won',
    day: s.day,
    cause: s.result ? (s.result.scenario === 'won' ? 'won' : s.result.reason === 'convergence' ? 'convergence' : (s.scenario?.cause ?? s.result.reason)) : 'open',
    sectors: s.coop ? s.sectors.filter((sec) => sideHolds(s, sec, lead)).length : controlledCount(s, lead),
    resonance: Math.round(s.resonance),
  };
}
