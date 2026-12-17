import { describe, expect, it } from 'vitest';
import { rand } from '../src/engine/rng';
import { applyCommand, applyCommands, applyTurn, parseCommand } from '../src/game/commands';
import type { TurnCommands } from '../src/game/commands';
import { controlledCount, controller, has, hops, hqOf, humansOf, logText, maxAgents, sectorById, topRival, truceBroker } from '../src/game/core';
import { DIFFICULTIES, DIRECTIVES, FACTION_IDS, HQ, HQ_OF, OP_IDS, OPS } from '../src/game/data';
import { mapOf, MAPS, seatKeyOf } from '../src/game/maps';
import {
  createGame, DAMPEN_INFLUENCE, DAMPEN_STILL, defaultChoice, directiveBlocked, ENDGAME_DAY, ENDGAME_STEP_DAYS, EVENT_DEADLINE_DAYS,
  HQ_CHARTER_DAYS, incomePerDay, isListener, LISTENER_EXPOSED, LISTENER_FED, MULTI_HQ_WEALTH, opAvailable, opBlocked,
  opChance, opCost, outcomeOf, recruitCost, resonanceShare, sectorIncome, tickDay, winTargetOf,
} from '../src/game/sim';
import { STORY, STORY_BY_ID, storyCtx } from '../src/game/story';
import type {
  Agent, Command, Difficulty, DirectiveId, FactionId, GameResult, GameSetup, GameState, OpId, Sector,
} from '../src/game/types';
import { allKeys } from '../src/i18n';

function checkInvariants(s: GameState): void {
  expect(Number.isFinite(s.resonance)).toBe(true);
  expect(s.resonance).toBeGreaterThanOrEqual(0);
  expect(s.resonance).toBeLessThanOrEqual(100);
  for (const f of FACTION_IDS) {
    const c = s.corps[f];
    for (const v of [c.credits, c.data, c.heat]) expect(Number.isFinite(v)).toBe(true);
    expect(c.heat).toBeGreaterThanOrEqual(0);
    expect(c.heat).toBeLessThanOrEqual(100);
    for (const h of FACTION_IDS) {
      expect(c.truce[h]).toBeGreaterThanOrEqual(0);
      expect(c.grudge[h]).toBeGreaterThanOrEqual(0);
    }
    // Nur Menschen führen Agenten; ein ausgeschiedener Konzern hat kein offenes Ereignis.
    if (!s.humans.includes(f)) expect(c.agents).toHaveLength(0);
    if (!c.alive) expect(c.pendingEvent).toBeNull();
  }
  for (const sec of s.sectors) {
    let sum = 0;
    for (const f of FACTION_IDS) {
      expect(sec.influence[f]).toBeGreaterThanOrEqual(0);
      sum += sec.influence[f];
    }
    expect(sum).toBeLessThanOrEqual(100.0001);
    expect(sec.shield > 0).toBe(sec.shieldBy !== null);
    expect(sec.bulwark > 0).toBe(sec.bulwarkBy !== null);
    // Zugeschrieben wird nie mehr Stille, als da ist. (Ein expect je Sektor: Diese Prüfung läuft an jedem Spieltag.)
    let caused = 0;
    let sane = sec.stillness >= 0 && sec.stillness <= 100;
    for (const f of FACTION_IDS) {
      if (!(sec.stillBy[f] >= 0)) sane = false;
      caused += sec.stillBy[f];
    }
    if (!sane || caused > sec.stillness + 0.0001) expect(`${sec.id}: Stille ${sec.stillness}, zugeschrieben ${JSON.stringify(sec.stillBy)}`).toBe('');
  }
  for (const f of FACTION_IDS) if (!Number.isFinite(s.corps[f].fed)) expect(`${f}: fed ${s.corps[f].fed}`).toBe('');
  if (s.result) {
    expect([...s.result.placements].sort()).toEqual([...FACTION_IDS].sort());
    if (s.result.winner) expect(s.result.placements[0]).toBe(s.result.winner);
  }
}

/** Wendet ein Kommando an und merkt es sich, falls ein Mitschnitt läuft. */
type Issue = (cmd: Command) => boolean;
const direct = (s: GameState, tape?: Command[]): Issue => (cmd) => {
  const ok = applyCommand(s, cmd);
  if (ok) tape?.push(cmd);
  return ok;
};

/** Beantwortet ein offenes Ereignis mit der ersten erlaubten Wahl ab einem Zufallsindex. */
function answerEvent(s: GameState, corp: FactionId, bot: { rng: number }, issue: Issue = direct(s)): void {
  const p = s.corps[corp].pendingEvent;
  if (!p) return;
  const e = STORY_BY_ID[p.id];
  const start = Math.floor(rand(bot) * e.choices.length);
  for (let i = 0; i < e.choices.length; i++) {
    if (issue({ type: 'event', corp, event: p.id, choice: (start + i) % e.choices.length })) return;
  }
  throw new Error(`Ereignis ${e.id} hat keine wählbare Option`);
}

/** Ein Spieler, der wahllos alles tut, was erlaubt ist. */
function randomTurn(s: GameState, corp: FactionId, bot: { rng: number }, issue: Issue = direct(s)): void {
  const c = s.corps[corp];
  if (!c.alive || c.control !== 'human') return;
  answerEvent(s, corp, bot, issue);
  for (const a of c.agents) {
    if (a.status !== 'idle' || rand(bot) < 0.3) continue;
    const sec = s.sectors[Math.floor(rand(bot) * s.sectors.length)];
    const op = OP_IDS[Math.floor(rand(bot) * OP_IDS.length)];
    issue({ type: 'op', corp, agent: a.id, op, sector: sec.id });
  }
  if (rand(bot) < 0.05 && c.recruits[0]) issue({ type: 'recruit', corp, agent: c.recruits[0].id });
  if (rand(bot) < 0.05) issue({ type: 'directive', corp, id: DIRECTIVES[Math.floor(rand(bot) * DIRECTIVES.length)].id });
}

function playRandom(seed: number, days: number, setup: GameSetup = {}): GameState {
  const s = createGame(seed, undefined, setup);
  const bot = { rng: seed ^ 0x5bd1e995 };
  for (let d = 0; d < days && !s.result; d++) {
    for (const h of s.humans) randomTurn(s, h, bot);
    tickDay(s);
    checkInvariants(s);
  }
  return s;
}

/**
 * Spielweisen der Testspieler:
 * sauber  – kein Unterton, nutzt alle gewöhnlichen Operationen.
 * dunkel  – nutzt Einstimmung mit Maß, kauft Dämpferfelder, hört bei hoher Resonanz auf.
 * gierig  – stimmt ein, wo es nur geht, und erlässt jede Unterton-Direktive.
 */
type Style = 'sauber' | 'dunkel' | 'gierig' | 'rausch';

/** Umgebungsvariablen ohne Node-Typen: BALANCE_ROWS zeigt jede Partie, BALANCE_TRACE=<seed> den Verlauf einer Partie. */
const ENV: Record<string, string | undefined> =
  (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};

const WISHLIST: Record<Style, DirectiveId[]> = {
  sauber: ['shellcos', 'blackclinic', 'academy', 'ghostnet', 'lobby', 'bastion', 'warchest'],
  dunkel: ['deeplisten', 'shellcos', 'blackclinic', 'dampers', 'academy', 'ghostnet', 'lobby', 'bastion'],
  gierig: ['deeplisten', 'shellcos', 'choir', 'blackclinic', 'silence', 'academy', 'ghostnet', 'lobby', 'bastion'],
  rausch: ['blackclinic', 'academy', 'shellcos', 'ghostnet', 'warchest'],
};

/** Entfernungen ändern sich nie, also nur einmal rechnen. */
const HOPS = new Map<string, number>();
function dist(s: GameState, a: string, b: string): number {
  const key = a + b;
  let v = HOPS.get(key);
  if (v === undefined) {
    v = hops(s, a, b);
    HOPS.set(key, v);
  }
  return v;
}

/**
 * Ein Zug eines Spielers, der vernünftig wirtschaftet, verteidigt und expandiert.
 * Er spielt ausschließlich über Kommandos, als der angegebene Konzern.
 */
function botTurn(s: GameState, me: FactionId, bot: { rng: number }, style: Style = 'sauber', issue: Issue = direct(s)): void {
  const c = s.corps[me];
  if (!c.alive || c.control !== 'human' || s.result) return;
  const home = hqOf(s, me);
  const hq = home.id;
  const others = FACTION_IDS.filter((f) => f !== me);

  const busyWith = (op: OpId, sectorId?: string): boolean =>
    c.agents.some((x) => x.op?.op === op && (sectorId === undefined || x.op.sector === sectorId));
  const tryOp = (a: Agent, op: OpId, sec: Sector, reserve = 0): boolean => {
    if (opBlocked(s, me, a, op, sec) || c.credits - opCost(s, me, op, sec) < reserve) return false;
    return issue({ type: 'op', corp: me, agent: a.id, op, sector: sec.id });
  };

  answerEvent(s, me, bot, issue);
  if (s.result) return;

  // Direktiven der Reihe nach, mit etwas Polster.
  const nextId = WISHLIST[style].find((id) => !has(c, id));
  const next = nextId ? DIRECTIVES.find((x) => x.id === nextId)! : null;
  if (next && !directiveBlocked(s, me, next.id) && c.credits - next.credits >= 250) issue({ type: 'directive', corp: me, id: next.id });
  if (s.result) return;
  const needData = !!next && c.data < next.data;

  // Rekruten nur, wenn der Sold danach noch gedeckt ist.
  if (c.agents.length < maxAgents(s, me) && incomePerDay(s, me).net >= 45) {
    let pickIdx = -1;
    c.recruits.forEach((r, i) => {
      if (c.credits - recruitCost(s, me, r) < 300) return;
      if (pickIdx < 0 || r.level > c.recruits[pickIdx].level) pickIdx = i;
    });
    if (pickIdx >= 0) issue({ type: 'recruit', corp: me, agent: c.recruits[pickIdx].id });
  }

  const strainMul = (1 + s.resonance / 100) * (has(c, 'choir') ? 1.5 : 1);
  const smearAhead = others.some((r) => s.corps[r].plan?.kind === 'smear' && s.corps[r].plan?.victim === me);
  const multi = s.mode === 'multi';
  // Am Tisch hört der Vorsichtige früher auf: Die Resonanz gehört allen, und wer als Lauscher gilt, wird zur Zielscheibe.
  const mayAttune =
    has(c, 'deeplisten') && (style === 'gierig' || (style === 'dunkel' && (multi ? s.resonance < 30 && c.fed < 4.5 : s.resonance < 50)));
  // Gegenwehr im Mehrspieler: dämpfen, sobald der Unterton spürbar ist. Wer ihn selbst ausreizt, tut das nicht.
  const DAMP_FROM = BOT.dampFrom;
  const dampening = multi && style !== 'gierig' && s.resonance >= DAMP_FROM;
  const dampers = c.agents.filter((x) => x.op?.op === 'dampen').length;

  let dampened = 0;
  // rausch: Überfall von Tag eins an. Alles, was gehen kann, geht auf das Hauptquartier des nächsten Menschen.
  const prey = style === 'rausch' ? s.humans.find((h) => h !== me && s.corps[h].alive) : undefined;
  for (const a of c.agents) {
    if (a.status !== 'idle' || a.strain > 60) continue;
    if (prey) {
      const target = hqOf(s, prey);
      let pick: OpId | null = null;
      for (const op of ['sabotage', 'subvert', 'infiltrate'] as const) {
        if (opBlocked(s, me, a, op, target) || (op === 'sabotage' && target.influence[me] < 20)) continue;
        if (!pick || opChance(s, me, a, op, target) * (op === 'infiltrate' ? 7 : 12) > opChance(s, me, a, pick, target) * (pick === 'infiltrate' ? 7 : 12)) pick = op;
      }
      if (pick && issue({ type: 'op', corp: me, agent: a.id, op: pick, sector: target.id })) continue;
    }
    const here = sectorById(s, a.location);
    const safe = (op: OpId): boolean => a.strain + OPS[op].strain * strainMul * 1.3 < 92;

    // 1. Aufsicht beruhigen, bevor die Razzien kommen.
    if (c.heat > (smearAhead ? 40 : 52) && (c.heat > 72 || !busyWith('purge')) && safe('purge') && tryOp(a, 'purge', here)) continue;

    // 2. Das Hauptquartier geht vor.
    const homeRival = topRival(home, me);
    if (homeRival && (home.influence[homeRival] >= 22 || home.influence[me] < 60) && dist(s, a.location, hq) <= 3) {
      if (home.shield === 0 && home.influence[homeRival] >= 32 && !busyWith('fortify', hq) && tryOp(a, 'fortify', home)) continue;
      if (opChance(s, me, a, 'sabotage', home) >= 0.5 && safe('sabotage') && tryOp(a, 'sabotage', home)) continue;
      if (mayAttune && safe('attune') && tryOp(a, 'attune', home)) continue;
      if (tryOp(a, 'subvert', home) || tryOp(a, 'infiltrate', home)) continue;
    }

    // 3. Angekündigte Vorstöße abfangen.
    let done = false;
    for (const r of others) {
      const plan = s.corps[r].plan;
      if (!plan || plan.victim !== me || (plan.kind !== 'offensive' && plan.kind !== 'pricewar')) continue;
      const sec = sectorById(s, plan.sectorId);
      if (sec.influence[me] < 40 || sec.shield > plan.daysLeft || busyWith('fortify', sec.id)) continue;
      if (dist(s, a.location, sec.id) + OPS.fortify.days > plan.daysLeft) continue;
      if (tryOp(a, 'fortify', sec, 100)) {
        done = true;
        break;
      }
    }
    if (done) continue;

    // 4. Wackelnde Sektoren stützen.
    for (const sec of s.sectors) {
      if (controller(sec) !== me || sec.influence[me] >= 62 || dist(s, a.location, sec.id) > 2) continue;
      const r = topRival(sec, me);
      if (!r || sec.influence[r] < 25) continue;
      if (sec.shield === 0 && !busyWith('fortify', sec.id) && tryOp(a, 'fortify', sec, 300)) done = true;
      else if (tryOp(a, 'subvert', sec, 300) || tryOp(a, 'infiltrate', sec)) done = true;
      if (done) break;
    }
    if (done) continue;

    // 4b. Dem Unterton die Sektoren wieder abnehmen: je lauter er wird, desto mehr Leute dafür.
    if (dampening && dampers + dampened < (s.resonance >= DAMP_FROM + 45 ? 4 : s.resonance >= DAMP_FROM + 20 ? 2 : 1) && safe('dampen')) {
      let best: Sector | null = null;
      let bestV = 0;
      for (const sec of s.sectors) {
        const dd = dist(s, a.location, sec.id);
        if (sec.stillness < 20 || dd > 4 || busyWith('dampen', sec.id) || opBlocked(s, me, a, 'dampen', sec)) continue;
        // Nicht die eigene Stille, solange andere mehr davon haben.
        const foreign = sec.stillness - sec.stillBy[me];
        const v = (opChance(s, me, a, 'dampen', sec) * (Math.min(34, sec.stillness) + foreign * 0.3)) / (OPS.dampen.days + dd);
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

    // 5. Daten und Kleingeld beschaffen.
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

    // 6. Expansion: Wert pro Tag, gebündelt auf Sektoren kurz vor dem Kippen.
    let best: { op: OpId; sec: Sector; score: number } | null = null;
    const poor = 1 - Math.min(1, c.credits / 1500);
    for (const sec of s.sectors) {
      const dd = dist(s, a.location, sec.id);
      if (dd > 3) continue;
      const dyn = sec.influence[me];
      const rival = topRival(sec, me);
      const rivalShare = rival ? sec.influence[rival] : 0;
      const need = dyn < 50 ? 1 + dyn / 50 : dyn < 70 ? 0.8 : dyn < 85 ? 0.3 : 0;
      const ops: OpId[] = ['infiltrate', 'subvert', 'sabotage'];
      if (mayAttune) ops.push('attune');
      for (const op of ops) {
        if (!safe(op) || opBlocked(s, me, a, op, sec)) continue;
        let value: number;
        if (op === 'infiltrate') value = 7.5;
        else if (op === 'subvert') value = 11.5 + Math.min(10, rivalShare) * 0.5;
        else if (op === 'attune') value = dyn < 60 ? 26 : 0;
        else value = rivalShare >= 45 && dyn >= 15 && c.heat < 45 ? 9 : 0;
        // Ein Lauscher ist Freiwild: Angriffe auf seine Sektoren lohnen mehr und fallen der Aufsicht weniger auf.
        const owner = controller(sec);
        if (multi && op !== 'attune' && owner && owner !== me && isListener(s, owner)) {
          if (op === 'sabotage' && rivalShare >= 45 && c.heat < 60) value = 11;
          value *= 1.15;
        }
        if (value <= 0 || need <= 0) continue;
        const cost = opCost(s, me, op, sec);
        if (c.credits - cost < 60) continue;
        const chance = opChance(s, me, a, op, sec);
        if (chance < 0.3) continue;
        const score = (chance * value * need * (1 + sec.wealth / 20)) / (OPS[op].days + dd) - (cost / 100) * poor;
        if (!best || score > best.score) best = { op, sec, score };
      }
    }
    if (best) issue({ type: 'op', corp: me, agent: a.id, op: best.op, sector: best.sec.id });
  }
}

/** Solopartie eines Testspielers als der gewählte Konzern. */
function playBot(
  seed: number, days: number, difficulty: Difficulty = 'normal', style: Style = 'sauber', corp: FactionId = 'dyna', setup: GameSetup = {},
): GameState {
  const s = createGame(seed, difficulty, { humans: [corp], ...setup });
  const bot = { rng: seed };
  const home = hqOf(s, corp);
  const others = FACTION_IDS.filter((f) => f !== corp);
  const tag = corp === 'dyna' ? `${seed}/${difficulty}/${style}` : `${seed}/${difficulty}/${style}/${corp}`;
  for (let d = 0; d < days && !s.result; d++) {
    botTurn(s, corp, bot, style);
    tickDay(s);
    if (ENV.BALANCE_LOG === tag) {
      for (const e of s.log) if (e.day === s.day && !e.key.startsWith('game.log.op.') && e.key !== 'game.log.levelUp') console.log(`L${e.day} [${e.kind}] ${logText(e)}`);
    }
    if (ENV.BALANCE_TRACE === tag && (s.day % 20 === 0 || s.result)) {
      const c = s.corps[corp];
      const inc = incomePerDay(s, corp);
      console.log(
        `T${s.day} Cr ${Math.round(c.credits)} (+${inc.gross} −${inc.upkeep}) Sek ${controlledCount(s, corp)} ` +
          `Ag ${c.agents.map((a) => `${a.cls[0]}${a.level}:${Math.round(a.strain)}`).join(' ')} Hitze ${Math.round(c.heat)} ` +
          `Res ${Math.round(s.resonance)} Dat ${Math.round(c.data)} HQ ${others.map((r) => Math.round(home.influence[r])).join('/')} ` +
          `Riv ${others.map((r) => controlledCount(s, r)).join('/')} Dir ${c.directives.join(',')} ${outcomeOf(s, corp) ?? ''}
   ` +
          s.sectors.filter((x) => x.influence[corp] >= 10).map((x) => `${x.id}:${Math.round(x.influence[corp])}`).join(' '),
      );
    }
  }
  return s;
}

/** Liest das Ergebnis ohne die Einengung, die der Compiler aus der Schleifenbedingung ableitet. */
const resultOf = (s: GameState): GameResult | null => s.result;

/** Spielweise je Konzern an einem gemischten Tisch. */
/** Stellschrauben der Testspieler, die einzelne Tests verstellen. dampFrom: Ab dieser Resonanz dämpfen die Vernünftigen. */
const BOT = { dampFrom: Number(ENV.BOT_DAMP ?? 30) };

const MIXED: Style[] = ['sauber', 'dunkel', 'sauber', 'gierig'];
const CLEAN: Style[] = ['sauber', 'sauber', 'sauber', 'sauber'];

/**
 * Mehrere Menschen, jeder von einem Testspieler geführt. Liefert den Spielstand und alle angenommenen
 * Kommandos je Tag. onDay kann vor den Zügen eines Tages eingreifen (z. B. einen Spieler ausfallen lassen).
 */
function playMulti(
  seed: number, humans: FactionId[], days: number,
  opts: { silent?: FactionId[]; onDay?: (s: GameState, issue: Issue) => void; setup?: GameSetup; styles?: Style[] } = {},
): { s: GameState; tape: Command[][] } {
  const s = createGame(seed, 'normal', { mode: 'multi', humans, ...opts.setup });
  const bots = new Map(humans.map((h, i) => [h, { rng: seed * 31 + i }]));
  const tape: Command[][] = [];
  for (let d = 0; d < days && !s.result; d++) {
    const today: Command[] = [];
    const issue = direct(s, today);
    const day = s.day;
    opts.onDay?.(s, issue);
    // Feste Konzernreihenfolge, wie applyTurn sie anwendet.
    for (const h of FACTION_IDS) {
      if (!humans.includes(h) || opts.silent?.includes(h)) continue;
      botTurn(s, h, bots.get(h)!, (opts.styles ?? MIXED)[FACTION_IDS.indexOf(h)], issue);
    }
    tickDay(s);
    if (ENV.MULTI_TRACE === `${seed}/${humans.join('+')}` && (s.day % 10 === 0 || s.result)) {
      const end = resultOf(s);
      console.log(
        `T${s.day} Res ${s.resonance.toFixed(1)} ` +
          FACTION_IDS.map((f) => {
            const c = s.corps[f];
            return `${f}${c.control === 'human' ? '*' : ''}${c.alive ? '' : '†'} ${controlledCount(s, f)}S ${Math.round(c.credits)}Cr H${Math.round(c.heat)} A${c.agents.length} [${c.directives.join(',')}]`;
          }).join(' | ') + (end ? ` => ${end.reason}/${end.winner}` : ''),
      );
    }
    // Im Mehrspieler bleibt die Zeit nie stehen.
    if (!s.result) expect(s.day, `Tag ${day}`).toBe(day + 1);
    tape.push(today);
  }
  return { s, tape };
}

const median = (xs: number[]): number => {
  const v = [...xs].sort((a, b) => a - b);
  return v.length ? v[Math.floor(v.length / 2)] : 0;
};

interface Summary {
  wins: number;
  open: number;
  medDay: number;
  medCredits: number;
  hist: Record<string, number>;
  line: string;
}

function summarize(label: string, games: GameState[], corp: FactionId = 'dyna'): Summary {
  const hist: Record<string, number> = {};
  for (const g of games) {
    const o = outcomeOf(g, corp) ?? 'offen';
    hist[o] = (hist[o] ?? 0) + 1;
  }
  const wins = hist.dominion ?? 0;
  const medDay = median(games.map((g) => g.day));
  const medCredits = Math.round(median(games.map((g) => g.corps[corp].credits)));
  const line =
    `${label.padEnd(18)} Siege ${String(Math.round((wins / games.length) * 100)).padStart(3)} %, ` +
    `Median Tag ${String(medDay).padStart(4)}, längste ${String(Math.max(...games.map((g) => g.day))).padStart(4)}, Median Cr ${String(medCredits).padStart(6)}, ` +
    Object.entries(hist).map(([k, v]) => `${k} ${v}`).join(', ');
  return { wins, open: hist.offen ?? 0, medDay, medCredits, hist, line };
}

describe('Simulation', () => {
  it('startet mit einem gültigen Spielstand', () => {
    const s = createGame(1);
    checkInvariants(s);
    expect(s.sectors).toHaveLength(18);
    expect(s.mode).toBe('solo');
    expect(s.humans).toEqual(['dyna']);
    expect(FACTION_IDS.map((f) => s.corps[f].control)).toEqual(['human', 'ai', 'ai', 'ai']);
    expect(sectorById(s, HQ).influence.dyna).toBe(70);
    expect(controlledCount(s, 'dyna')).toBe(1);
    expect(s.corps.dyna.agents).toHaveLength(2);
    expect(s.corps.dyna.recruits).toHaveLength(3);
    expect(s.corps.dyna.agents.every((a) => typeof a.trait === 'string')).toBe(true);
    expect(s.corps.helix.agents).toHaveLength(0);
    expect(hops(s, 'nrs', 'nrs')).toBe(0);
    expect(hops(s, 'nrs', 'lon')).toBe(1);
    expect(hops(s, 'nrs', 'syd')).toBeLessThan(10);
  });

  it('ist reines JSON und übersteht einen Rundlauf', () => {
    const s = playRandom(99, 150);
    const copy = JSON.parse(JSON.stringify(s)) as GameState;
    expect(copy).toEqual(s);
    // Die Kopie spielt genauso weiter wie das Original.
    for (let d = 0; d < 60; d++) {
      for (const g of [s, copy]) {
        const p = g.corps.dyna.pendingEvent;
        if (p) applyCommand(g, { type: 'event', corp: 'dyna', event: p.id, choice: defaultChoice(g, 'dyna') });
        tickDay(g);
      }
    }
    expect(JSON.stringify(copy)).toBe(JSON.stringify(s));
  });

  it('ist deterministisch bei gleichem Startwert', () => {
    expect(JSON.stringify(playRandom(42, 200))).toBe(JSON.stringify(playRandom(42, 200)));
  });

  it('führt Operationen aus und löst sie auf', () => {
    const s = createGame(7);
    const c = s.corps.dyna;
    const a = c.agents[0];
    const op: Command = { type: 'op', corp: 'dyna', agent: a.id, op: 'infiltrate', sector: 'lon' };
    expect(applyCommand(s, op)).toBe(true);
    expect(a.status).toBe('op');
    expect(c.stats.opsStarted.infiltrate).toBe(1);
    expect(applyCommand(s, op)).toBe(false);
    expect(applyCommand(s, { ...op, op: 'attune' })).toBe(false);
    for (let i = 0; i < 8 && a.status === 'op'; i++) {
      if (c.pendingEvent) applyCommand(s, { type: 'event', corp: 'dyna', event: c.pendingEvent.id, choice: defaultChoice(s, 'dyna') });
      tickDay(s);
    }
    expect(a.status).not.toBe('op');
    expect(a.location).toBe('lon');
    expect(c.stats.opsOk + c.stats.opsFail).toBe(1);
  });

  it('bleibt über viele zufällige Partien stabil', { timeout: 30_000 }, () => {
    for (let seed = 1; seed <= 25; seed++) checkInvariants(playRandom(seed * 7919, 900));
  });

  it('überrennt einen untätigen Spieler nicht sofort', () => {
    for (const diff of DIFFICULTIES) {
      for (const corp of FACTION_IDS) {
        for (let seed = 1; seed <= 20; seed++) {
          const s = createGame(seed, diff.id, { humans: [corp] });
          for (let d = 0; d < 80; d++) {
            answerEvent(s, corp, { rng: seed });
            tickDay(s);
          }
          expect(s.result, `${diff.id} ${corp} seed ${seed}`).toBeNull();
        }
      }
    }
  });

  it('trägt eine vernünftige Eröffnung wirtschaftlich', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const s = playBot(seed * 31337, 60);
      expect(s.result, `seed ${seed}`).toBeNull();
      expect(s.corps.dyna.debtDays, `seed ${seed}`).toBe(0);
      expect(incomePerDay(s, 'dyna').net, `seed ${seed}`).toBeGreaterThan(0);
    }
  });

  it('kennt Schwierigkeitsgrade und bleibt dabei deterministisch', () => {
    expect(createGame(5).difficulty).toBe('normal');
    expect(createGame(5, 'leicht').corps.dyna.credits).toBeGreaterThan(createGame(5, 'schwer').corps.dyna.credits);
    expect(createGame(5, undefined, { difficulty: 'schwer' }).difficulty).toBe('schwer');
    for (const diff of DIFFICULTIES) {
      const a = JSON.stringify(playBot(4711, 400, diff.id));
      expect(JSON.stringify(playBot(4711, 400, diff.id))).toBe(a);
    }
    expect(JSON.stringify(playBot(4711, 300, 'normal', 'gierig'))).toBe(JSON.stringify(playBot(4711, 300, 'normal', 'gierig')));
  });

  it('kündigt Vorhaben der Rivalen im Protokoll an', () => {
    let announced = 0;
    for (let seed = 1; seed <= 5; seed++) {
      const s = createGame(seed);
      for (let d = 0; d < 200 && !s.result; d++) {
        answerEvent(s, 'dyna', { rng: seed });
        tickDay(s);
        for (const r of FACTION_IDS) {
          const plan = s.corps[r].plan;
          if (plan && plan.victim === 'dyna') announced++;
        }
      }
    }
    expect(announced).toBeGreaterThan(0);
  });

  it('Balance-Übersicht', { timeout: 240_000 }, () => {
    const SEEDS = 30;
    const LIMIT = 1200;
    const verbose = !!ENV.BALANCE_ROWS;
    const SEED_MUL = Number(ENV.BALANCE_SEEDMUL ?? 104729);
    const lines: string[] = [];
    const result: Record<string, Summary> = {};
    for (const diff of DIFFICULTIES) {
      for (const style of ['sauber', 'dunkel', 'gierig'] as const) {
        const games: GameState[] = [];
        for (let seed = 1; seed <= SEEDS; seed++) {
          const s = playBot(seed * SEED_MUL, LIMIT, diff.id, style);
          checkInvariants(s);
          games.push(s);
          if (verbose || (diff.id === 'normal' && style === 'sauber')) {
            const c = s.corps.dyna;
            lines.push(
              `  seed ${String(seed).padStart(2)}: ${(outcomeOf(s) ?? 'offen').padEnd(11)} Tag ${String(s.day).padStart(4)}, ` +
                `Sektoren ${String(controlledCount(s, 'dyna')).padStart(2)}, Cr ${String(Math.round(c.credits)).padStart(6)}, ` +
                `Hitze ${String(Math.round(c.heat)).padStart(3)}, Res ${String(Math.round(s.resonance)).padStart(3)}, ` +
                `Agenten ${c.agents.length} (−${c.stats.agentsLost}), ok/fail ${c.stats.opsOk}/${c.stats.opsFail}, ` +
                `Direktiven ${c.directives.length}, Ende ${s.result?.reason ?? '-'}${s.result?.winner ? `/${s.result.winner}` : ''}`,
            );
          }
        }
        const sum = summarize(`${diff.id}/${style}`, games);
        result[`${diff.id}/${style}`] = sum;
        lines.push(sum.line);
      }
    }
    console.log(lines.join('\n'));

    // Harte Zusage: Keine Partie hängt ewig.
    for (const key of Object.keys(result)) expect(result[key].open, key).toBe(0);
    // Die Schwierigkeitsgrade sind geordnet und liegen grob in ihren Zielkorridoren.
    const rate = (key: string): number => result[key].wins / SEEDS;
    expect(rate('leicht/sauber')).toBeGreaterThanOrEqual(0.8);
    expect(rate('normal/sauber')).toBeGreaterThanOrEqual(0.35);
    expect(rate('normal/sauber')).toBeLessThanOrEqual(0.8);
    expect(rate('schwer/sauber')).toBeLessThanOrEqual(0.45);
    expect(rate('leicht/sauber')).toBeGreaterThan(rate('normal/sauber'));
    expect(rate('normal/sauber')).toBeGreaterThan(rate('schwer/sauber'));
    // Geld bleibt knapp, und man verliert nicht immer auf dieselbe Art.
    expect(result['normal/sauber'].medCredits).toBeLessThan(10_000);
    expect((result['normal/sauber'].hist.takeover ?? 0) > 0 && (result['normal/sauber'].hist.bankrupt ?? 0) > 0).toBe(true);
    // Der dunkle Pfad lockt, aber wer ihn ausreizt, endet oft in der Konvergenz.
    expect(result['normal/gierig'].hist.convergence ?? 0).toBeGreaterThanOrEqual(5);
    expect(result['normal/gierig'].hist.convergence ?? 0).toBeGreaterThan(result['normal/dunkel'].hist.convergence ?? 0);
    expect(rate('normal/gierig')).toBeLessThan(rate('normal/dunkel'));
  });
});

describe('Solo als jeder der vier Konzerne', () => {
  it('beginnt im eigenen Hauptquartier, mit den anderen drei als KI', () => {
    for (const corp of FACTION_IDS) {
      const s = createGame(3, 'normal', { humans: [corp] });
      checkInvariants(s);
      expect(s.mode).toBe('solo');
      expect(s.humans).toEqual([corp]);
      expect(humansOf(s)).toEqual([corp]);
      const home = hqOf(s, corp);
      expect(home.id).toBe(HQ_OF[corp]);
      expect(home.hq).toBe(corp);
      expect(home.influence[corp]).toBe(70);
      expect(controlledCount(s, corp)).toBe(1);
      expect(s.corps[corp].agents.every((a) => a.location === home.id)).toBe(true);
      expect(s.corps[corp].recruits.every((a) => a.location === home.id)).toBe(true);
      for (const f of FACTION_IDS) {
        if (f === corp) continue;
        expect(s.corps[f].control).toBe('ai');
        expect(hqOf(s, f).influence[f]).toBe(75);
      }
    }
  });

  it('lässt Ereignisse über einen bestimmten Konzern nie für diesen selbst zu', () => {
    const NAMED: [string, FactionId][] = [['truce', 'meridian'], ['meridian_custody', 'meridian'], ['helix_lapse', 'helix'], ['ostrava_convoy', 'ostrava']];
    for (const [id, corp] of NAMED) {
      const own = createGame(5, 'normal', { humans: [corp] });
      own.day = 100;
      expect(STORY_BY_ID[id].cond!(storyCtx(own, corp)), `${id} als ${corp}`).toBe(false);
      const other = createGame(5, 'normal', { humans: [corp === 'dyna' ? 'helix' : 'dyna'] });
      other.day = 100;
      expect(STORY_BY_ID[id].cond!(storyCtx(other, other.humans[0])), `${id} als anderer`).toBe(true);
    }
    // Ein Stillhalten gibt es nur mit einer KI: Führt ein Mensch Meridian, bleibt das Angebot von dort aus.
    const duo = createGame(5, 'normal', { humans: ['dyna', 'meridian'] });
    duo.day = 100;
    expect(STORY_BY_ID.truce.cond!(storyCtx(duo, 'dyna'))).toBe(false);
  });

  it('bietet jedem Konzern Stillhalteabkommen an: Führt ein Mensch Meridian, übernimmt Helix die Rolle', () => {
    // Anbieter ist Meridian, solange die KI es führt – für alle außer Meridian selbst.
    for (const corp of ['dyna', 'helix', 'ostrava'] as const) {
      const s = createGame(5, 'normal', { humans: [corp] });
      s.day = 100;
      expect(truceBroker(s)).toBe('meridian');
      expect(STORY_BY_ID.truce.cond!(storyCtx(s, corp)), corp).toBe(true);
      expect(STORY_BY_ID.truce_helix.cond!(storyCtx(s, corp)), corp).toBe(false);
    }
    // Wer Meridian führt, bekommt dieselben Angebote von Helix: als Ereignis gegen Gebühr …
    const s = createGame(5, 'normal', { humans: ['meridian'] });
    s.day = 100;
    expect(truceBroker(s)).toBe('helix');
    expect(STORY_BY_ID.truce.cond!(storyCtx(s, 'meridian'))).toBe(false);
    expect(STORY_BY_ID.truce_helix.cond!(storyCtx(s, 'meridian'))).toBe(true);
    s.corps.meridian.pendingEvent = { id: 'truce_helix', sectorId: null, deadline: null };
    const credits = s.corps.meridian.credits;
    expect(applyCommand(s, { type: 'event', corp: 'meridian', event: 'truce_helix', choice: 0 })).toBe(true);
    expect(s.corps.helix.truce.meridian).toBe(60);
    expect(s.corps.meridian.credits).toBe(credits - 300);
    expect(STORY_BY_ID.truce_helix.cond!(storyCtx(s, 'meridian'))).toBe(false);
    for (const lang of ['en', 'de']) {
      const keys = allKeys(lang);
      for (const k of ['title', 'text', 'c0.label', 'c0.hint', 'c0.result', 'c1.label', 'c1.hint', 'c1.result']) expect(keys[`story.truce_helix.${k}`], `${lang} ${k}`).toBeTruthy();
    }
    // … und von sich aus, wenn ein anderer Konzern die größere Gefahr ist (selten, deshalb über viele Partien gezählt).
    const offers: Record<string, number> = {};
    for (const corp of ['ostrava', 'meridian'] as const) {
      offers[corp] = 0;
      for (let seed = 1; seed <= 16; seed++) {
        const g = createGame(seed * 104729, 'normal', { humans: [corp] });
        const bot = { rng: seed };
        const broker = truceBroker(g)!;
        for (let d = 0; d < 400 && !g.result; d++) {
          botTurn(g, corp, bot);
          const before = g.corps[broker].lastOffer;
          tickDay(g);
          if (g.corps[broker].lastOffer !== before) offers[corp]++;
          // Niemand außer dem Anbieter macht solche Angebote.
          for (const f of FACTION_IDS) if (f !== broker && f !== corp) expect(g.corps[f].lastOffer).toBe(-999);
        }
      }
    }
    expect(offers.ostrava, JSON.stringify(offers)).toBeGreaterThan(0);
    expect(offers.meridian, JSON.stringify(offers)).toBeGreaterThan(0);
    // Am Tisch gibt es das Angebot von sich aus nicht: Es käme dem zugute, der zufällig neben dem Anbieter sitzt.
    const table = playMulti(7717, ['dyna', 'helix'], 300, { styles: [...CLEAN] }).s;
    for (const f of FACTION_IDS) expect(table.corps[f].lastOffer).toBe(-999);
  });

  it('ist als jeder Konzern spielbar und gewinnbar', { timeout: 300_000 }, () => {
    const SEEDS = 30;
    const lines: string[] = [];
    const rates: Record<string, number> = {};
    for (const diff of DIFFICULTIES) {
      for (const corp of FACTION_IDS) {
        const games: GameState[] = [];
        for (let seed = 1; seed <= SEEDS; seed++) {
          const s = playBot(seed * 104729, 1200, diff.id, 'sauber', corp);
          checkInvariants(s);
          games.push(s);
        }
        const sum = summarize(`${diff.id}/sauber/${corp}`, games, corp);
        // Wen der Spieler geschluckt hat, zeigt, ob ein Start vom leichten Zugriff auf ein Hauptquartier lebt.
        const eaten = FACTION_IDS.filter((f) => f !== corp)
          .map((f) => `${f} ${games.filter((g) => g.corps[f].fate?.by === corp).length}`)
          .join(', ');
        // Gewinnt ein KI-Konzern das Dominion, bevor der Spieler fällt?
        const outbid = games.filter((g) => g.result?.reason === 'dominion' && g.result.winner !== corp).length;
        lines.push(`${sum.line}; geschluckt: ${eaten}; KI-Dominion: ${outbid}`);
        rates[`${diff.id}/${corp}`] = sum.wins / SEEDS;
        // Harte Zusage für jeden Konzern auf jeder Stufe: Keine Partie hängt ewig.
        expect(sum.open, `${diff.id}/${corp}`).toBe(0);
      }
    }
    console.log(lines.join('\n'));
    for (const corp of FACTION_IDS) {
      // Kein Start ist aussichtslos, keiner geschenkt.
      expect(rates[`normal/${corp}`], corp).toBeGreaterThanOrEqual(0.35);
      expect(rates[`normal/${corp}`], corp).toBeLessThanOrEqual(0.85);
      // Die Schwierigkeitsgrade bleiben für jeden Konzern geordnet.
      expect(rates[`leicht/${corp}`], corp).toBeGreaterThan(rates[`normal/${corp}`]);
      expect(rates[`normal/${corp}`], corp).toBeGreaterThan(rates[`schwer/${corp}`]);
    }
  });
});

describe('Kommandos', () => {
  it('weist Unzulässiges ab, ohne den Spielstand zu berühren', () => {
    const s = createGame(11, 'normal', { mode: 'multi', humans: ['dyna', 'ostrava'] });
    for (let d = 0; d < 30; d++) tickDay(s);
    s.corps.dyna.pendingEvent = { id: 'witness', sectorId: null, deadline: s.day + 3 };
    const dynaAgent = s.corps.dyna.agents[0].id;
    const ostravaRecruit = s.corps.ostrava.recruits[0].id;
    const bad: unknown[] = [
      // Fremde Agenten, fremde Kandidaten, fremde Ereignisse.
      { type: 'op', corp: 'ostrava', agent: dynaAgent, op: 'infiltrate', sector: 'ist' },
      { type: 'recruit', corp: 'dyna', agent: ostravaRecruit },
      { type: 'event', corp: 'ostrava', event: 'witness', choice: 2 },
      // KI-Konzerne nehmen keine Befehle an.
      { type: 'op', corp: 'helix', agent: dynaAgent, op: 'infiltrate', sector: 'lon' },
      { type: 'directive', corp: 'meridian', id: 'shellcos' },
      { type: 'control', corp: 'helix', control: 'human' },
      { type: 'control', corp: 'helix', control: 'ai' },
      // Unzulässig oder unbezahlbar.
      { type: 'op', corp: 'dyna', agent: dynaAgent, op: 'attune', sector: 'lon' },
      { type: 'op', corp: 'dyna', agent: dynaAgent, op: 'infiltrate', sector: 'atlantis' },
      { type: 'op', corp: 'dyna', agent: 99999, op: 'infiltrate', sector: 'lon' },
      { type: 'op', corp: 'dyna', agent: dynaAgent, op: 'explode', sector: 'lon' },
      { type: 'directive', corp: 'dyna', id: 'warchest' },
      { type: 'directive', corp: 'dyna', id: 'bastion' },
      { type: 'directive', corp: 'dyna', id: 'nope' },
      { type: 'recruit', corp: 'dyna', agent: -1 },
      { type: 'event', corp: 'dyna', event: 'audit', choice: 0 },
      { type: 'event', corp: 'dyna', event: 'witness', choice: 7 },
      { type: 'control', corp: 'dyna', control: 'human' },
      { type: 'control', corp: 'dyna', control: 'robot' },
      // Müll von der Leitung.
      { type: 'op', corp: 'nobody', agent: dynaAgent, op: 'infiltrate', sector: 'lon' },
      { type: 'op', corp: 'dyna', agent: '1', op: 'infiltrate', sector: 'lon' },
      { type: 'cheat', corp: 'dyna', credits: 1e9 },
      { corp: 'dyna' },
      {},
      null,
      'op',
      42,
    ];
    const before = JSON.stringify(s);
    for (const cmd of bad) {
      expect(applyCommand(s, cmd as Command), JSON.stringify(cmd)).toBe(false);
      expect(JSON.stringify(s), JSON.stringify(cmd)).toBe(before);
    }
    // applyTurn verwirft Kommandos, die unter dem Schlüssel eines anderen Konzerns stehen.
    const twin = JSON.parse(before) as GameState;
    const good: Command = { type: 'op', corp: 'dyna', agent: dynaAgent, op: 'infiltrate', sector: 'lon' };
    expect(applyTurn(s, { ostrava: [good] })).toBe(0);
    tickDay(twin);
    expect(JSON.stringify(s)).toBe(JSON.stringify(twin));
    // Zulässiges geht durch.
    expect(applyCommand(s, { type: 'event', corp: 'dyna', event: 'witness', choice: 2 })).toBe(true);
    expect(applyCommand(s, good)).toBe(true);
    expect(applyCommand(s, { type: 'recruit', corp: 'ostrava', agent: ostravaRecruit })).toBe(true);
    // Nach dem Ende geht nichts mehr.
    s.resonance = 100;
    tickDay(s);
    expect(s.result?.reason).toBe('convergence');
    const over = JSON.stringify(s);
    expect(applyCommand(s, { type: 'op', corp: 'dyna', agent: s.corps.dyna.agents[1].id, op: 'infiltrate', sector: 'lon' })).toBe(false);
    expect(applyCommand(s, { type: 'control', corp: 'dyna', control: 'ai' })).toBe(false);
    expect(JSON.stringify(s)).toBe(over);
  });

  it('jedes Ereignis hat eine Wahl, die immer möglich ist', () => {
    for (const e of STORY) expect(e.choices.some((c) => !c.can), e.id).toBe(true);
  });

  it('gleicher Kommandostrom, gleiche Partie: applyTurn sortiert, egal in welcher Reihenfolge die Kommandos eintreffen', { timeout: 60_000 }, () => {
    const humans: FactionId[] = ['dyna', 'helix', 'meridian'];
    const { s: a, tape } = playMulti(2026, humans, 260);
    expect(tape.reduce((n, day) => n + day.length, 0)).toBeGreaterThan(200);
    const replay = (shuffleSeed: number): GameState => {
      const b = createGame(2026, 'normal', { mode: 'multi', humans });
      const h = { rng: shuffleSeed };
      for (const day of tape) {
        // Ankunft durcheinander: Die Kommandos verschiedener Konzerne mischen sich, je Konzern bleibt die Reihenfolge.
        const queues = new Map<FactionId, Command[]>();
        for (const cmd of day) queues.set(cmd.corp, [...(queues.get(cmd.corp) ?? []), cmd]);
        const arrival: Command[] = [];
        while (queues.size) {
          const keys = [...queues.keys()];
          const k = keys[Math.floor(rand(h) * keys.length)];
          const q = queues.get(k)!;
          arrival.push(q.shift()!);
          if (!q.length) queues.delete(k);
        }
        const byCorp: TurnCommands = {};
        for (const cmd of arrival) byCorp[cmd.corp] = [...(byCorp[cmd.corp] ?? []), cmd];
        const accepted = applyTurn(b, byCorp);
        expect(accepted).toBe(day.length);
      }
      return b;
    };
    const want = JSON.stringify(a);
    expect(JSON.stringify(replay(1))).toBe(want);
    expect(JSON.stringify(replay(77))).toBe(want);

    // Kurze Züge, wie die Netzschicht sie fährt: acht Züge je Tag, Kommandos in jedem Zug, der Tag nur im letzten.
    // Zwei Rechner mit derselben Zugfolge bleiben gleich, auch wenn die Kommandos je Zug verschieden eintreffen.
    const TURNS_PER_DAY = 8;
    const fine = (shuffleSeed: number): GameState => {
      const b = createGame(2026, 'normal', { mode: 'multi', humans });
      const split = { rng: 4242 };
      const h = { rng: shuffleSeed };
      for (const day of tape.slice(0, 120)) {
        const turns: Command[][] = Array.from({ length: TURNS_PER_DAY }, () => []);
        for (const cmd of day) turns[Math.floor(rand(split) * TURNS_PER_DAY)].push(cmd);
        turns.forEach((turn, i) => {
          const byCorp: TurnCommands = {};
          const corps = [...new Set(turn.map((c) => c.corp))];
          // Schlüssel in zufälliger Reihenfolge einfügen.
          while (corps.length) {
            const k = corps.splice(Math.floor(rand(h) * corps.length), 1)[0];
            byCorp[k] = turn.filter((c) => c.corp === k);
          }
          const day0 = b.day;
          applyCommands(b, byCorp);
          expect(b.day).toBe(day0);
          if (i === TURNS_PER_DAY - 1) tickDay(b);
        });
      }
      return b;
    };
    expect(JSON.stringify(fine(5))).toBe(JSON.stringify(fine(6)));
  });

  it('prüft Kommandos vom Draht: nur der eigene Konzern, nie eine Übergabe', () => {
    const op = { type: 'op', corp: 'helix', agent: 3, op: 'infiltrate', sector: 'lon' };
    expect(parseCommand(op, 'helix')).toEqual(op);
    // Fremder Konzern.
    expect(parseCommand(op, 'dyna')).toBeNull();
    // Die Übergabe an die KI kommt nie vom Draht, auch nicht für den eigenen Konzern.
    expect(parseCommand({ type: 'control', corp: 'helix', control: 'ai' }, 'helix')).toBeNull();
    expect(parseCommand({ type: 'control', corp: 'dyna', control: 'ai' }, 'helix')).toBeNull();
    // Zusätzliche Felder fallen weg, das Kommando wird neu aufgebaut.
    const dirty = { ...op, credits: 1e9, __proto__: { x: 1 }, corpse: 'dyna' };
    expect(parseCommand(dirty, 'helix')).toEqual(op);
    expect(Object.keys(parseCommand(dirty, 'helix')!).sort()).toEqual(['agent', 'corp', 'op', 'sector', 'type']);
    expect(parseCommand({ type: 'recruit', corp: 'helix', agent: 9 }, 'helix')).toEqual({ type: 'recruit', corp: 'helix', agent: 9 });
    expect(parseCommand({ type: 'directive', corp: 'helix', id: 'lobby' }, 'helix')).toEqual({ type: 'directive', corp: 'helix', id: 'lobby' });
    expect(parseCommand({ type: 'event', corp: 'helix', event: 'audit', choice: 1 }, 'helix')).toEqual({ type: 'event', corp: 'helix', event: 'audit', choice: 1 });
    for (const raw of [
      null, undefined, 7, 'op', [], [op], {}, { type: 'op' }, { ...op, agent: '3' }, { ...op, agent: 1.5 }, { ...op, op: 'explode' },
      { ...op, sector: 42 }, { ...op, corp: 'nobody' }, { ...op, type: 'cheat' }, { type: 'recruit', corp: 'helix' },
      { type: 'directive', corp: 'helix', id: 'nope' }, { type: 'event', corp: 'helix', event: 'audit', choice: -1 },
      { type: 'event', corp: 'helix', event: 7, choice: 0 }, { type: 'event', corp: 'helix', event: 'audit', choice: 0.5 },
    ]) {
      expect(parseCommand(raw, 'helix'), JSON.stringify(raw)).toBeNull();
    }
    // Was parseCommand durchlässt, wirft in applyCommand nie, auch wenn es in der Lage unzulässig ist.
    const s = createGame(3, 'normal', { mode: 'multi', humans: ['dyna', 'helix'] });
    expect(applyCommand(s, parseCommand({ ...op, agent: 9999 }, 'helix')!)).toBe(false);
    expect(applyCommand(s, parseCommand({ type: 'event', corp: 'helix', event: 'audit', choice: 1 }, 'helix')!)).toBe(false);
  });
});

/** Alle Tische mit 2, 3 und 4 Menschen. */
function seatCombos(): FactionId[][] {
  const out: FactionId[][] = [];
  for (let mask = 1; mask < 16; mask++) {
    const t = FACTION_IDS.filter((_, i) => mask & (1 << i));
    if (t.length >= 2) out.push(t);
  }
  return out.sort((a, b) => a.length - b.length);
}

interface TableStats {
  n: number;
  wins: Record<string, number>;
  reasons: Record<string, number>;
  medDay: number;
  maxDay: number;
  open: number;
  /** Frühester Tag, an dem ein Mensch ausschied. */
  firstOut: number;
  /** Bei Konvergenz: wie oft welcher Konzern auf Platz 1 bzw. dem letzten Platz steht. */
  convFirst: Record<string, number>;
  convLast: Record<string, number>;
  line: string;
}

function tableStats(humans: FactionId[], seeds: number, mul: number, styles: Style[], note = '', limit = 1500, setup: GameSetup = {}): TableStats {
  const wins: Record<string, number> = {};
  const reasons: Record<string, number> = {};
  const convFirst: Record<string, number> = {};
  const convLast: Record<string, number> = {};
  const days: number[] = [];
  let open = 0;
  let firstOut = Infinity;
  let outs = 0;
  const peaks: number[] = [];
  const fates: Record<string, number> = {};
  for (let seed = 1; seed <= seeds; seed++) {
    const { s } = playMulti(seed * mul, humans, limit, { styles, setup });
    const r = resultOf(s);
    if (!r) {
      open++;
      continue;
    }
    reasons[r.reason] = (reasons[r.reason] ?? 0) + 1;
    wins[r.winner ?? '-'] = (wins[r.winner ?? '-'] ?? 0) + 1;
    if (r.reason === 'convergence') {
      convFirst[r.placements[0]] = (convFirst[r.placements[0]] ?? 0) + 1;
      convLast[r.placements[3]] = (convLast[r.placements[3]] ?? 0) + 1;
    }
    days.push(s.day);
    peaks.push(s.resonance);
    for (const h of humans) {
      const fate = s.corps[h].fate;
      if (!fate) continue;
      outs++;
      if (fate.day < firstOut) firstOut = fate.day;
      const k = `${h.slice(0, 3)}<${fate.by ? fate.by.slice(0, 3) : 'pleite'}`;
      fates[k] = (fates[k] ?? 0) + 1;
    }
  }
  const pct = (k: string): string => String(Math.round(((wins[k] ?? 0) / seeds) * 100)).padStart(3);
  const ai = FACTION_IDS.filter((f) => !humans.includes(f)).reduce((n, f) => n + (wins[f] ?? 0), 0);
  const line =
    `${humans.map((h) => h.slice(0, 3)).join('+').padEnd(16)}${note.padEnd(16)}` +
    humans.map((h) => `${h.slice(0, 3)}${pct(h)}%`).join(' ') + ` | KI ${String(Math.round((ai / seeds) * 100)).padStart(3)}% Konv ${pct('-')}%` +
    ` | Tag med ${String(median(days)).padStart(4)} max ${String(Math.max(0, ...days)).padStart(4)} | raus ${outs}, frühestens ${firstOut}` +
    ` | ${Object.entries(reasons).map(([k, v]) => `${k} ${v}`).join(', ')}` +
    ` | Res med ${Math.round(median(peaks))} max ${Math.round(Math.max(0, ...peaks))}` +
    (ENV.MEASURE_FATES ? ` | ${Object.entries(fates).sort().map(([k, v]) => `${k} ${v}`).join(', ')}` : '') +
    (reasons.convergence ? ` | K-erster ${JSON.stringify(convFirst)} K-letzter ${JSON.stringify(convLast)}` : '') + (open ? ` | OFFEN ${open}` : '');
  return { n: seeds, wins, reasons, medDay: median(days), maxDay: Math.max(0, ...days), open, firstOut, convFirst, convLast, line };
}

describe('Mehrere Menschen', () => {
  const WORLD = mapOf('world');
  const TABLES: FactionId[][] = [['dyna', 'ostrava'], ['helix', 'meridian'], ['dyna', 'helix', 'meridian'], ['dyna', 'helix', 'ostrava', 'meridian']];
  const LIMIT = 1500;
  /** MULTI_SEEDS=40 für eine belastbarere Siegerverteilung. */
  const MULTI_SEEDS = Number(ENV.MULTI_SEEDS ?? 6);

  it('startet symmetrisch', () => {
    const s = createGame(8, 'normal', { humans: ['dyna', 'helix', 'ostrava', 'meridian'], doctrines: { helix: 'ghost', ostrava: 'syndicate' } });
    checkInvariants(s);
    expect(s.mode).toBe('multi');
    expect(s.mandates).toEqual([]);
    for (const f of FACTION_IDS) {
      const c = s.corps[f];
      expect(c.control).toBe('human');
      expect(hqOf(s, f).influence[f]).toBe(70);
      expect(c.recruits).toHaveLength(3);
      expect(c.pendingEvent).toBeNull();
    }
    expect(s.corps.dyna.doctrine).toBe('board');
    expect(s.corps.helix.agents.map((a) => a.cls)).toEqual(['ghost', 'wire']);
    expect(s.corps.ostrava.agents).toHaveLength(3);
    expect(s.corps.helix.credits).toBeLessThan(s.corps.dyna.credits);
    // Kennungen der Agenten sind über alle Konzerne eindeutig.
    const ids = FACTION_IDS.flatMap((f) => [...s.corps[f].agents, ...s.corps[f].recruits].map((a) => a.id));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('spielt 2, 3 und 4 Menschen deterministisch zu Ende', { timeout: 300_000 }, () => {
    const lines: string[] = [];
    for (const [label, styles] of [['gemischt', MIXED], ['sauber', CLEAN]] as const) {
      for (const humans of TABLES) {
        const reasons: Record<string, number> = {};
        const winners: Record<string, number> = {};
        const days: number[] = [];
        for (let seed = 1; seed <= MULTI_SEEDS; seed++) {
          const { s } = playMulti(seed * 7717, humans, LIMIT, { styles: [...styles] });
          checkInvariants(s);
          const name = `${label} ${humans.join('+')} seed ${seed}`;
          expect(s.result, `${name} endet nicht bis Tag ${LIMIT}`).not.toBeNull();
          const r = s.result!;
          // Es gibt einen Sieger oder die Konvergenz.
          expect(r.winner !== null || r.reason === 'convergence', `${name}: ${r.reason}`).toBe(true);
          reasons[r.reason] = (reasons[r.reason] ?? 0) + 1;
          winners[r.winner ?? '-'] = (winners[r.winner ?? '-'] ?? 0) + 1;
          days.push(s.day);
          if (seed === 1) expect(JSON.stringify(playMulti(seed * 7717, humans, LIMIT, { styles: [...styles] }).s)).toBe(JSON.stringify(s));
        }
        lines.push(
          `${label.padEnd(9)}${humans.join('+').padEnd(30)} Median Tag ${String(median(days)).padStart(4)}, längste ${String(Math.max(...days)).padStart(4)}, ` +
            `Ende ${Object.entries(reasons).map(([k, v]) => `${k} ${v}`).join(', ')}; Sieger ${Object.entries(winners).map(([k, v]) => `${k} ${v}`).join(', ')}`,
        );
      }
    }
    console.log(lines.join('\n'));
  });

  /**
   * Messlauf, nur auf Wunsch: MEASURE=2,3,4 (Tischgrößen), MEASURE_SEEDS, MEASURE_MUL (Startwertfaktor),
   * MEASURE_GREEDY=1 (je Tisch ein gieriger Platz, reihum), MEASURE_STYLE (Spielweise aller Übrigen),
   * MEASURE_STYLES=a,b,c,d (feste Spielweise je Konzern), MEASURE_FATES=1 (wer wen aus dem Spiel nimmt),
   * BOT_DAMP=<Resonanz> (ab wann die Vernünftigen dämpfen; 999 = nie), MEASURE_MAP=<Karte>, MEASURE_SHUFFLE=1
   * (zufällige Hauptquartiere; die Zeile nennt dann weiter die Konzerne, nicht die Plätze).
   * Aufruf: MEASURE=2,3,4 npx vitest run tests/sim.test.ts -t Messung --silent=false
   */
  it.skipIf(!ENV.MEASURE)('Messung: alle Sitzkombinationen', { timeout: 3_600_000 }, () => {
    const sizes = (ENV.MEASURE ?? '').split(',').map(Number);
    const seeds = Number(ENV.MEASURE_SEEDS ?? 60);
    const mul = Number(ENV.MEASURE_MUL ?? 7717);
    const base = (ENV.MEASURE_STYLE ?? 'sauber') as Style;
    const lines: string[] = [];
    let dev2 = 0;
    let devN = 0;
    let devMax = 0;
    let kiMax = 0;
    for (const humans of seatCombos().filter((t) => sizes.includes(t.length))) {
      const greedySeats: (FactionId | null)[] = ENV.MEASURE_GREEDY ? humans : [null];
      for (const greedy of greedySeats) {
        const fixed = ENV.MEASURE_STYLES?.split(',') as Style[] | undefined;
        const styles = fixed ?? FACTION_IDS.map((f) => (f === greedy ? 'gierig' : base));
        const st = tableStats(humans, seeds, mul, styles, greedy ? `gierig=${greedy}` : '', 1500, { map: ENV.MEASURE_MAP ?? 'world', shuffleHq: !!ENV.MEASURE_SHUFFLE });
        lines.push(st.line);
        let ki = 100;
        for (const h of humans) {
          const share = ((st.wins[h] ?? 0) / seeds) * 100;
          const d = Math.abs(share - 100 / humans.length);
          ki -= share;
          dev2 += d * d;
          devN++;
          devMax = Math.max(devMax, d);
        }
        kiMax = Math.max(kiMax, ki);
      }
    }
    console.log(lines.join('\n'));
    console.log(`SCORE rms ${Math.sqrt(dev2 / devN).toFixed(1)} max ${devMax.toFixed(0)} KImax ${kiMax.toFixed(0)}`);
  });

  it.skipIf(!ENV.DIAG)('Diagnose: Verlauf je Platz', { timeout: 3_600_000 }, () => {
    const humans = (ENV.DIAG ?? '').split('+') as FactionId[];
    const seeds = Number(ENV.MEASURE_SEEDS ?? 60);
    const marks = [30, 60, 100, 150, 200, 300, 400];
    const acc: Record<string, number[]> = {};
    const add = (k: string, v: number): void => {
      acc[k] ??= [0, 0];
      acc[k][0] += v;
      acc[k][1]++;
    };
    for (let seed = 1; seed <= seeds; seed++) {
      playMulti(seed * 7717, humans, 401, {
        styles: CLEAN,
        onDay: (g) => {
          if (!marks.includes(g.day)) return;
          if (g.day === Number(ENV.DIAG_DAY ?? 100)) {
            for (const sec of g.sectors) {
              add(`own ${sec.id} ${controller(sec) ?? '-'}`, 1);
              for (const f of FACTION_IDS) add(`inf ${sec.id} ${f}`, sec.influence[f]);
            }
          }
          for (const f of FACTION_IDS) {
            const c = g.corps[f];
            add(`${g.day} ${f} alive`, c.alive ? 1 : 0);
            if (!c.alive) continue;
            add(`${g.day} ${f} sek`, controlledCount(g, f));
            add(`${g.day} ${f} hq`, hqOf(g, f).influence[f]);
            if (c.control === 'human') {
              add(`${g.day} ${f} net`, incomePerDay(g, f).net);
              add(`${g.day} ${f} cr`, c.credits);
              add(`${g.day} ${f} ag`, c.agents.length);
              add(`${g.day} ${f} heat`, c.heat);
              add(`${g.day} ${f} ok%`, (100 * c.stats.opsOk) / Math.max(1, c.stats.opsOk + c.stats.opsFail));
            }
          }
        },
      });
    }
    const out: string[] = [];
    for (const sec of createGame(1).sectors) {
      out.push(
        `S ${sec.id} w${sec.wealth} s${sec.security}  ` +
          [...FACTION_IDS, '-'].map((f) => `${f.slice(0, 3)} ${String(acc[`own ${sec.id} ${f}`]?.[0] ?? 0).padStart(3)}`).join(' ') + '   Einfluss ' +
          FACTION_IDS.map((f) => String(Math.round((acc[`inf ${sec.id} ${f}`]?.[0] ?? 0) / seeds)).padStart(3)).join(' '),
      );
    }
    for (const d of marks) {
      for (const f of FACTION_IDS) {
        out.push(`T${String(d).padStart(3)} ${f.padEnd(8)} ` + ['alive', 'sek', 'hq', 'net', 'cr', 'ag', 'heat', 'ok%'].map((k) => {
          const a = acc[`${d} ${f} ${k}`];
          return `${k} ${a ? (a[0] / a[1]).toFixed(k === 'alive' || k === 'sek' ? 2 : 0).padStart(5) : '    -'}`;
        }).join('  '));
      }
    }
    console.log(out.join('\n'));
  });

  it('bleibt auch mit zufällig handelnden Spielern stabil', { timeout: 30_000 }, () => {
    for (let seed = 1; seed <= 6; seed++) {
      checkInvariants(playRandom(seed * 104723, 600, { humans: TABLES[seed % TABLES.length] }));
    }
  });

  it('entscheidet offene Ereignisse nach der Frist selbst und bleibt nie stehen', () => {
    // Ostrava antwortet nie.
    let seen = 0;
    let oldest = 0;
    const { s } = playMulti(555, ['dyna', 'ostrava'], 400, {
      silent: ['ostrava'],
      onDay: (g) => {
        const p = g.corps.ostrava.pendingEvent;
        if (!p) return;
        seen++;
        expect(p.deadline).not.toBeNull();
        expect(p.deadline! - g.day).toBeLessThanOrEqual(EVENT_DEADLINE_DAYS);
        oldest = Math.max(oldest, g.day - (p.deadline! - EVENT_DEADLINE_DAYS));
      },
    });
    expect(s.day >= 400 || s.result !== null).toBe(true);
    expect(seen).toBeGreaterThan(0);
    // Kein Ereignis bleibt länger offen als die Frist.
    expect(oldest).toBeLessThanOrEqual(EVENT_DEADLINE_DAYS);
    expect(s.corps.ostrava.seenEvents.length).toBeGreaterThan(2);
    // Im Solo dagegen hält ein offenes Ereignis die Zeit an.
    const solo = createGame(555);
    solo.corps.dyna.pendingEvent = { id: 'witness', sectorId: null, deadline: null };
    const day = solo.day;
    tickDay(solo);
    expect(solo.day).toBe(day);
  });

  it('übergibt einen ausgefallenen Spieler an die KI und spielt weiter', { timeout: 60_000 }, () => {
    let dropped = -1;
    let back = -1;
    const { s } = playMulti(909, ['dyna', 'helix', 'ostrava'], 500, {
      onDay: (g, issue) => {
        if (g.day === 60) {
          // Mitten in einer Operation, mit offenem Ereignis.
          g.corps.helix.pendingEvent = { id: 'witness', sectorId: null, deadline: g.day + 2 };
          expect(issue({ type: 'control', corp: 'helix', control: 'ai' })).toBe(true);
          dropped = g.day;
          const c = g.corps.helix;
          expect(c.control).toBe('ai');
          expect(c.alive).toBe(true);
          expect(c.pendingEvent).toBeNull();
          expect(c.agents.every((a) => a.op === null && a.status !== 'op')).toBe(true);
          // Seine Befehle gelten nicht mehr.
          const frozen = JSON.stringify(g);
          expect(applyCommand(g, { type: 'op', corp: 'helix', agent: c.agents[0].id, op: 'infiltrate', sector: 'nyc' })).toBe(false);
          expect(JSON.stringify(g)).toBe(frozen);
        }
        if (g.day > 60 && g.day < 200) {
          expect(humansOf(g)).not.toContain('helix');
          expect(g.corps.helix.agents.every((a) => a.status !== 'op')).toBe(true);
          expect(g.corps.helix.pendingEvent).toBeNull();
        }
        if (g.day === 200 && g.corps.helix.alive) {
          // Der Spieler kommt zurück.
          expect(issue({ type: 'control', corp: 'helix', control: 'human' })).toBe(true);
          back = g.day;
        }
      },
    });
    checkInvariants(s);
    expect(dropped).toBe(60);
    expect(s.day > 200 || s.result !== null).toBe(true);
    if (back > 0) expect(s.humans).toContain('helix');
    // Die KI hat den Konzern tatsächlich geführt: Ein Solo-Vergleich ohne Übergabe verläuft anders.
    const plain = playMulti(909, ['dyna', 'helix', 'ostrava'], 120).s;
    const handed = playMulti(909, ['dyna', 'helix', 'ostrava'], 120, {
      onDay: (g, issue) => {
        if (g.day === 60) issue({ type: 'control', corp: 'helix', control: 'ai' });
      },
    }).s;
    expect(JSON.stringify(handed.sectors)).not.toBe(JSON.stringify(plain.sectors));
    expect(handed.corps.helix.control).toBe('ai');
    // Fällt der letzte Mensch aus, endet die Partie.
    const last = createGame(4, 'normal', { mode: 'multi', humans: ['dyna', 'helix'] });
    expect(applyCommand(last, { type: 'control', corp: 'dyna', control: 'ai' })).toBe(true);
    expect(last.result).toBeNull();
    expect(applyCommand(last, { type: 'control', corp: 'helix', control: 'ai' })).toBe(true);
    expect(last.result?.reason).toBe('eliminated');
  });

  it('schluckt Konzerne über ihr Hauptquartier, auch zwischen Menschen', () => {
    const s = createGame(21, 'normal', { mode: 'multi', humans: ['dyna', 'helix'] });
    const nyc = hqOf(s, 'helix');
    nyc.influence = { dyna: 61, helix: 30, ostrava: 0, meridian: 0 };
    const before = s.corps.dyna.credits;
    tickDay(s);
    expect(s.corps.helix.alive).toBe(false);
    expect(s.corps.helix.fate).toEqual({ kind: 'takeover', day: 1, by: 'dyna' });
    expect(outcomeOf(s, 'helix')).toBe('takeover');
    expect(s.corps.dyna.stats.rivalsAbsorbed).toBe(1);
    expect(s.corps.dyna.credits).toBeGreaterThan(before + 1500);
    expect(s.sectors.every((sec) => sec.influence.helix === 0)).toBe(true);
    expect(s.result).toBeNull();
    expect(humansOf(s)).toEqual(['dyna']);
    // Der Ausgeschiedene kann nichts mehr tun, die Partie läuft weiter.
    expect(applyCommand(s, { type: 'directive', corp: 'helix', id: 'ghostnet' })).toBe(false);
    for (let d = 0; d < 30 && !s.result; d++) {
      answerEvent(s, 'dyna', { rng: d });
      tickDay(s);
    }
    checkInvariants(s);
    // Wer als Letzter übrig bleibt, gewinnt.
    for (const f of ['ostrava', 'meridian'] as const) hqOf(s, f).influence = { dyna: 70, helix: 0, ostrava: 0, meridian: 0, [f]: 20 };
    for (let d = 0; d < 3 && !s.result; d++) tickDay(s);
    expect(s.result?.winner).toBe('dyna');
    expect(outcomeOf(s, 'dyna')).toBe('dominion');
    expect(s.result?.placements[0]).toBe('dyna');
  });

  it('teilt die Resonanz: Was einer füttert, trifft alle', () => {
    const s = createGame(31, 'normal', { mode: 'multi', humans: ['dyna', 'meridian'] });
    s.corps.dyna.credits = 5000;
    s.corps.dyna.data = 500;
    expect(applyCommand(s, { type: 'directive', corp: 'dyna', id: 'deeplisten' })).toBe(true);
    // Jeder am Tisch bewegt die gemeinsame Resonanz mit seinem Anteil: zu zweit die Hälfte.
    expect(s.resonance).toBe(2.5);
    const solo = createGame(31);
    solo.corps.dyna.credits = 5000;
    solo.corps.dyna.data = 500;
    expect(applyCommand(solo, { type: 'directive', corp: 'dyna', id: 'deeplisten' })).toBe(true);
    expect(solo.resonance).toBe(5);
    s.resonance = 99.99;
    expect(applyCommand(s, { type: 'directive', corp: 'dyna', id: 'choir' })).toBe(true);
    expect(s.result?.reason).toBe('convergence');
    expect(s.result?.winner).toBeNull();
    expect(outcomeOf(s, 'dyna')).toBe('convergence');
    expect(outcomeOf(s, 'meridian')).toBe('convergence');
    // Die Schlusswertung nennt den Schuldigen: Wer gefüttert hat, steht hinter allen, die es nicht getan haben.
    expect(s.corps.dyna.fed).toBeGreaterThan(2.5);
    expect(s.corps.meridian.fed).toBe(0);
    expect(s.result?.placements[3]).toBe('dyna');
    // Ein Lauscher landet sogar hinter einem Ausgeschiedenen.
    const trio = createGame(32, 'normal', { mode: 'multi', humans: ['dyna', 'helix', 'meridian'] });
    hqOf(trio, 'helix').influence = { dyna: 0, helix: 30, ostrava: 0, meridian: 61 };
    tickDay(trio);
    expect(trio.corps.helix.alive).toBe(false);
    trio.corps.dyna.fed = LISTENER_FED + 1;
    trio.corps.meridian.fed = -2;
    trio.resonance = 100;
    tickDay(trio);
    expect(trio.result?.reason).toBe('convergence');
    expect(trio.result?.placements).toEqual(['meridian', 'ostrava', 'helix', 'dyna']);
  });

  it('gleicht die Hauptquartiere an und schützt sie in der Eröffnung', () => {
    const duo = createGame(5, 'normal', { humans: ['dyna', 'meridian'] });
    for (const f of FACTION_IDS) {
      // KI-Konzerne: der einheitliche Wert. Menschen: der Platzausgleich ihrer Besetzung (versus in maps.ts).
      expect(hqOf(duo, f).wealth).toBe(duo.humans.includes(f) ? (WORLD.versus['dyna+meridian']?.[f] ?? MULTI_HQ_WEALTH) : MULTI_HQ_WEALTH);
      expect(hqOf(duo, f).security).toBe(8);
    }
    const full = createGame(5, 'normal', { humans: [...FACTION_IDS] });
    for (const f of FACTION_IDS) expect(hqOf(full, f).wealth).toBe(WORLD.versus[FACTION_IDS.join('+')]?.[f] ?? MULTI_HQ_WEALTH);
    // Der Ausgleich verschiebt nur zwischen den Plätzen: Im Mittel bleibt ein Hauptquartier so viel wert wie überall.
    expect(Math.abs(FACTION_IDS.reduce((n, f) => n + hqOf(full, f).wealth - MULTI_HQ_WEALTH, 0))).toBeLessThanOrEqual(4);
    // Der Ausgleich ist auf „normal“ geeicht. Im Versus beginnen deshalb alle auf jeder Stufe mit demselben Kapital, und
    // die KI-Konzerne spielen auf jeder Stufe gleich stark; die Stufe verschiebt nur Schonzeit und Kartelltag.
    const cash = (difficulty: Difficulty, setup: GameSetup): number => createGame(5, difficulty, setup).corps.dyna.credits;
    const table: GameSetup = { humans: ['dyna', 'meridian'] };
    expect(cash('leicht', table)).toBe(cash('normal', table));
    expect(cash('schwer', table)).toBe(cash('normal', table));
    expect(cash('leicht', {})).toBeGreaterThan(cash('schwer', {}));
    expect(cash('leicht', { ...table, coop: true })).toBeGreaterThan(cash('schwer', { ...table, coop: true }));
    // Eine Partie ohne Eingaben: Bis zum Ende der kürzesten Schonzeit ziehen die KI-Konzerne auf jeder Stufe gleich.
    const quiet = (difficulty: Difficulty): string => {
      const g = createGame(5, difficulty, table);
      for (let d = 0; d < 14; d++) tickDay(g);
      return JSON.stringify(g.sectors.map((sec) => sec.influence));
    };
    expect(quiet('leicht')).toBe(quiet('normal'));
    expect(quiet('schwer')).toBe(quiet('normal'));
    // Im Solo gilt die Karte unverändert.
    expect(hqOf(createGame(5), 'dyna').wealth).toBe(7);
    expect(hqOf(createGame(5), 'dyna').security).toBe(6);

    // Schonfrist: Kein Mensch greift vor Tag HQ_CHARTER_DAYS das Hauptquartier eines anderen Menschen an.
    const a = duo.corps.dyna.agents[0];
    for (const op of ['infiltrate', 'subvert', 'sabotage'] as const) {
      expect(opBlocked(duo, 'dyna', a, op, hqOf(duo, 'meridian')), op).not.toBeNull();
      expect(applyCommand(duo, { type: 'op', corp: 'dyna', agent: a.id, op, sector: 'tok' })).toBe(false);
    }
    // KI-Hauptquartiere und alles andere bleiben offen.
    expect(opBlocked(duo, 'dyna', a, 'infiltrate', hqOf(duo, 'helix'))).toBeNull();
    expect(opBlocked(duo, 'dyna', a, 'infiltrate', sectorById(duo, 'sha'))).toBeNull();
    duo.day = HQ_CHARTER_DAYS;
    expect(opBlocked(duo, 'dyna', a, 'infiltrate', hqOf(duo, 'meridian'))).toBeNull();
    // Im Solo gibt es die Frist nicht.
    const solo = createGame(5);
    expect(opBlocked(solo, 'dyna', solo.corps.dyna.agents[0], 'infiltrate', hqOf(solo, 'helix'))).toBeNull();
  });

  it('senkt im Mehrspieler das Sektorziel, bis die Partie endet', () => {
    const s = createGame(77, 'normal', { humans: ['dyna', 'helix', 'ostrava'] });
    const base = winTargetOf(s, 'dyna');
    s.day = ENDGAME_DAY - 1;
    expect(winTargetOf(s, 'dyna')).toBe(base);
    expect(winTargetOf(s, 'meridian')).toBe(base);
    s.day = ENDGAME_DAY;
    expect(winTargetOf(s, 'dyna')).toBe(base - 1);
    s.day = ENDGAME_DAY + 3 * ENDGAME_STEP_DAYS;
    expect(winTargetOf(s, 'helix')).toBe(base - 4);
    s.day = 5000;
    expect(winTargetOf(s, 'dyna')).toBe(1);
    // Im Solo bleibt das Ziel stehen.
    const solo = createGame(77);
    solo.day = 5000;
    expect(winTargetOf(solo, 'dyna')).toBe(base);
    // Niemand spielt: Trotzdem ist nach der letzten Stufe Schluss, und zwar mit einem Sieger.
    const idle = createGame(78, 'normal', { humans: [...FACTION_IDS] });
    const last = ENDGAME_DAY + base * ENDGAME_STEP_DAYS;
    for (let d = 0; d < last && !idle.result; d++) tickDay(idle);
    expect(idle.result?.reason).toBe('dominion');
    expect(idle.result?.winner).not.toBeNull();
    expect(idle.day).toBeLessThanOrEqual(last);
    // Bei Gleichstand an Sektoren entscheidet der Gesamteinfluss, nicht die Reihenfolge der Konzerne.
    const tie = createGame(79, 'normal', { humans: [...FACTION_IDS] });
    for (const sec of tie.sectors) if (!sec.hq) sec.influence = { dyna: 0, helix: 0, ostrava: 0, meridian: 0 };
    hqOf(tie, 'meridian').influence.meridian = 90;
    tie.day = ENDGAME_DAY + (base - 2) * ENDGAME_STEP_DAYS - 1;
    tickDay(tie);
    expect(winTargetOf(tie, 'dyna')).toBe(1);
    expect(tie.result?.winner).toBe('meridian');
  });

  /** Lässt einen Agenten eine Operation mit Sicherheit gelingen und spielt, bis sie aufgelöst ist. */
  function forceOp(s: GameState, corp: FactionId, op: OpId, sector: string): void {
    const c = s.corps[corp];
    const a = c.agents.find((x) => x.status === 'idle')!;
    a.strain = 0;
    c.credits = Math.max(c.credits, 5000);
    expect(applyCommand(s, { type: 'op', corp, agent: a.id, op, sector }), `${corp} ${op} ${sector}`).toBe(true);
    a.op!.chance = 2;
    for (let d = 0; d < 30 && a.status === 'op'; d++) tickDay(s);
    expect(a.status).not.toBe('op');
  }

  it('führt Buch, wer die Resonanz füttert, und gibt den anderen Mittel dagegen', () => {
    const s = createGame(41, 'normal', { mode: 'multi', humans: ['dyna', 'meridian'] });
    s.day = HQ_CHARTER_DAYS;
    const dyna = s.corps.dyna;
    const meridian = s.corps.meridian;
    dyna.credits = 20_000;
    dyna.data = 2000;
    expect(dyna.fed).toBe(0);
    expect(resonanceShare(s, 'dyna')).toBe(0);

    // Direktiven zählen mit dem Anteil am Tisch.
    expect(applyCommand(s, { type: 'directive', corp: 'dyna', id: 'deeplisten' })).toBe(true);
    expect(dyna.fed).toBeCloseTo(2.5, 6);
    expect(isListener(s, 'dyna')).toBe(false);

    // Einstimmung: Stille und Resonanz gehen auf das Konto des Einstimmenden.
    const cai = sectorById(s, 'cai');
    forceOp(s, 'dyna', 'attune', 'cai');
    expect(cai.stillness).toBe(25);
    expect(cai.stillBy.dyna).toBe(25);
    expect(cai.stillBy.meridian).toBe(0);
    expect(dyna.fed).toBeGreaterThan(5);
    expect(dyna.fed).toBeCloseTo(s.resonance, 6);
    expect(meridian.fed).toBe(0);
    expect(resonanceShare(s, 'dyna')).toBe(1);
    // Der tägliche Sog der Stille zählt weiter mit.
    const fed = dyna.fed;
    tickDay(s);
    expect(dyna.fed).toBeGreaterThan(fed);
    expect(dyna.fed).toBeCloseTo(s.resonance, 6);

    // Ein fremdes Hauptquartier lässt sich im Mehrspieler nicht einstimmen.
    expect(opBlocked(s, 'dyna', dyna.agents[0], 'attune', hqOf(s, 'meridian'))).not.toBeNull();
    expect(opBlocked(s, 'dyna', dyna.agents[0], 'attune', hqOf(s, 'dyna'))).toBeNull();

    // Ab LISTENER_FED ist der Konzern als Lauscher gebrandmarkt: Alle erfahren es, Angriffe auf seine Sektoren fallen leichter.
    cai.influence = { dyna: 80, helix: 0, ostrava: 0, meridian: 5 };
    const agent = meridian.agents[0];
    const before = opChance(s, 'meridian', agent, 'infiltrate', cai);
    expect(applyCommand(s, { type: 'directive', corp: 'dyna', id: 'choir' })).toBe(true);
    expect(dyna.fed).toBeGreaterThanOrEqual(LISTENER_FED);
    expect(isListener(s, 'dyna')).toBe(true);
    expect(isListener(s, 'meridian')).toBe(false);
    expect(s.log.some((e) => e.key === 'game.log.listener' && e.audience === null)).toBe(true);
    expect(opChance(s, 'meridian', agent, 'infiltrate', cai)).toBeCloseTo(before + LISTENER_EXPOSED / 100, 6);
    // Nur dort, wo der Lauscher den Sektor hält, und nie zu seinen eigenen Gunsten.
    expect(opChance(s, 'meridian', agent, 'infiltrate', sectorById(s, 'lag'))).toBe(opChance(s, 'meridian', agent, 'infiltrate', sectorById(s, 'lag')));
    const own = opChance(s, 'dyna', dyna.agents[0], 'infiltrate', cai);
    dyna.fed = 0;
    expect(opChance(s, 'dyna', dyna.agents[0], 'infiltrate', cai)).toBe(own);
    dyna.fed = LISTENER_FED + 2;

    // Stille kostet im Mehrspieler Einkommen, solange man das Schweigen nicht zu nutzen weiß.
    const loud = sectorIncome(s, 'dyna', { ...cai, stillness: 0 });
    expect(sectorIncome(s, 'dyna', cai)).toBeLessThan(loud);
    dyna.directives.push('silence');
    expect(sectorIncome(s, 'dyna', cai)).toBeGreaterThan(loud);
    dyna.directives.pop();

    // Dämpfung: nimmt Stille und Resonanz, kostet den Urheber Einfluss, und wird dem Dämpfenden gutgeschrieben.
    expect(opAvailable(s, 'dampen')).toBe(true);
    expect(opBlocked(s, 'meridian', agent, 'dampen', sectorById(s, 'lag'))).not.toBeNull();
    const resonance = s.resonance;
    const hold = cai.influence.dyna;
    const guilt = dyna.fed;
    forceOp(s, 'meridian', 'dampen', 'cai');
    expect(cai.stillness).toBe(0);
    expect(cai.stillBy.dyna).toBe(0);
    expect(s.resonance).toBeLessThan(resonance);
    expect(meridian.fed).toBeLessThan(0);
    expect(dyna.fed).toBeGreaterThanOrEqual(guilt);
    // 25 Punkte Stille genommen: anteilig DAMPEN_INFLUENCE (abzüglich dessen, was der Halter in den Tagen dazwischen zulegt).
    expect(cai.influence.dyna).toBeLessThan(hold - (DAMPEN_INFLUENCE * 25) / DAMPEN_STILL + 3);
    expect(s.log.some((e) => e.key === 'game.log.op.dampened' && e.audience === 'dyna')).toBe(true);
    expect(resonanceShare(s, 'meridian')).toBe(0);
    checkInvariants(s);

    // Im Solo gibt es weder Dämpfung noch Lauscher; die Buchführung läuft trotzdem mit.
    const solo = createGame(41);
    solo.corps.dyna.credits = 20_000;
    solo.corps.dyna.data = 2000;
    expect(opAvailable(solo, 'dampen')).toBe(false);
    for (const id of ['deeplisten', 'choir'] as const) expect(applyCommand(solo, { type: 'directive', corp: 'dyna', id })).toBe(true);
    expect(solo.corps.dyna.fed).toBe(15);
    expect(isListener(solo, 'dyna')).toBe(false);
    sectorById(solo, 'cai').stillness = 40;
    expect(applyCommand(solo, { type: 'op', corp: 'dyna', agent: solo.corps.dyna.agents[0].id, op: 'dampen', sector: 'cai' })).toBe(false);
    const still = { ...sectorById(solo, 'cai'), influence: { dyna: 60, helix: 0, ostrava: 0, meridian: 0 } };
    expect(sectorIncome(solo, 'dyna', still)).toBe(sectorIncome(solo, 'dyna', { ...still, stillness: 0 }));

    // Ältere Spielstände ohne die neuen Felder laufen weiter.
    const old = JSON.parse(JSON.stringify(createGame(42, 'normal', { humans: ['dyna', 'helix'] }))) as GameState;
    for (const f of FACTION_IDS) delete (old.corps[f] as { fed?: number }).fed;
    for (const sec of old.sectors) delete (sec as { stillBy?: unknown }).stillBy;
    for (let d = 0; d < 5; d++) tickDay(old);
    checkInvariants(old);
  });

  /**
   * Platzausgleich im Versus (versus in maps.ts): Auf jeder Karte, an jedem Tisch mit 2, 3 und 4 Menschen und in
   * jeder Besetzung liegt jeder Platz nahe am fairen Anteil. Richtwert: zu zweit 42–58 %, zu dritt 25–42 %, zu
   * viert 18–32 %. Eingestellt und geprüft mit je 1000 Startwerten je Tisch (Standardfehler rund 1,5 Punkte;
   * Tabellen in docs/MULTIPLAYER.md, Abschnitt 2.10); dieser Test rechnet eine kleine Stichprobe nach und prüft
   * zweierlei: Kein einzelner Platz fällt aus dem Rahmen, den die Streuung der Stichprobe lässt, und über alle
   * Tische einer Karte bleibt die mittlere Abweichung klein – das zweite schlägt an, lange bevor ein Platz kippt.
   * Vor dem Ausgleich lag die mittlere Abweichung bei 13 bis 16 Punkten (Weltkarte, zu dritt: Dyna 7 %).
   */
  it.each(MAPS.map((m) => [m.id] as const))('Platzausgleich auf %s: Siegverteilung über alle Tischbesetzungen', { timeout: 900_000 }, (map) => {
    const SEEDS = Number(ENV.SEAT_SEEDS ?? 48);
    const lines: string[] = [];
    let dev2 = 0;
    let devN = 0;
    for (const humans of seatCombos()) {
      const full = humans.length === 4;
      const st = tableStats(humans, SEEDS, 7717, CLEAN, map, 1500, { map });
      lines.push(st.line);
      const name = `${map} ${humans.join('+')}`;
      // Jede Partie endet, spätestens mit der letzten Stufe der Marktbereinigung, und keine in der Eröffnung.
      expect(st.open, name).toBe(0);
      expect(st.maxDay, name).toBeLessThanOrEqual(ENDGAME_DAY + 11 * ENDGAME_STEP_DAYS);
      expect(st.firstOut, name).toBeGreaterThanOrEqual(HQ_CHARTER_DAYS);
      // Ziel für die Partielänge: grob 250 bis 500 Tage im Median.
      expect(st.medDay, name).toBeGreaterThanOrEqual(250);
      expect(st.medDay, name).toBeLessThanOrEqual(full ? 500 : 560);
      expect(st.reasons.convergence ?? 0, name).toBe(0);
      let human = 0;
      for (const h of humans) human += st.wins[h] ?? 0;
      // Die Partie gehört den Menschen: Ein KI-Konzern gewinnt nur ausnahmsweise.
      expect(human / st.n, name).toBeGreaterThanOrEqual(0.85);
      // Jeder Platz im Rahmen: fairer Anteil ± 3,2 Standardfehler der Stichprobe (bei 48 Partien zu zweit 27–73 %).
      const fair = 1 / humans.length;
      const slack = 3.2 * Math.sqrt((fair * (1 - fair)) / st.n);
      for (const h of humans) {
        const share = (st.wins[h] ?? 0) / st.n;
        expect(share, `${name} ${h}`).toBeGreaterThanOrEqual(fair - slack);
        expect(share, `${name} ${h}`).toBeLessThanOrEqual(fair + slack);
        dev2 += (share - fair) ** 2;
        devN++;
      }
    }
    const rms = Math.sqrt(dev2 / devN) * 100;
    console.log(`${lines.join('\n')}\n${map}: mittlere Abweichung vom fairen Anteil ${rms.toFixed(1)} Punkte (${SEEDS} Partien je Tisch)`);
    // Reine Streuung ergibt bei 48 Partien je Tisch rund 7 Punkte; ein schiefer Tisch treibt den Wert schnell darüber.
    expect(rms).toBeLessThanOrEqual(SEEDS >= 48 ? 10.5 : 14);
  });

  it('Platzausgleich wandert mit dem Platz: zufällige Hauptquartiere ändern nichts an der Fairness', { timeout: 900_000 }, () => {
    // Je Karte ein Duell und der volle Tisch, die Konzerne per Startwert auf die Plätze verteilt. Gezählt wird je Platz.
    const SEEDS = Number(ENV.SEAT_SEEDS ?? 48) * 2;
    const lines: string[] = [];
    for (const m of MAPS) {
      for (const humans of [['dyna', 'meridian'], [...FACTION_IDS]] as FactionId[][]) {
        const seatWins: Record<string, number> = {};
        const seatGames: Record<string, number> = {};
        for (let seed = 1; seed <= SEEDS; seed++) {
          const { s } = playMulti(seed * 7717, humans, 1500, { styles: [...CLEAN], setup: { map: m.id, shuffleHq: true } });
          expect(s.result, `${m.id} ${seed}`).not.toBeNull();
          for (const h of humans) {
            const seat = seatKeyOf(s, h);
            seatGames[seat] = (seatGames[seat] ?? 0) + 1;
            if (s.result!.winner === h) seatWins[seat] = (seatWins[seat] ?? 0) + 1;
            // Der Ausgleich gilt dem Platz, auf dem der Konzern in dieser Partie sitzt.
            if (seed <= 4) expect(sectorById(s, s.hq[h]).hq).toBe(h);
          }
        }
        const fair = 1 / humans.length;
        const parts: string[] = [];
        for (const seat of FACTION_IDS) {
          const n = seatGames[seat] ?? 0;
          if (!n) continue;
          const share = (seatWins[seat] ?? 0) / n;
          parts.push(`${seat.slice(0, 3)} ${Math.round(share * 100)} % (${n})`);
          // Kein Platz ist chancenlos oder geschenkt, egal welcher Konzern dort sitzt.
          const slack = 3.5 * Math.sqrt((fair * (1 - fair)) / n);
          expect(share, `${m.id} ${humans.length} Platz ${seat}`).toBeGreaterThanOrEqual(fair - slack);
          expect(share, `${m.id} ${humans.length} Platz ${seat}`).toBeLessThanOrEqual(fair + slack);
        }
        lines.push(`${m.id.padEnd(6)}${humans.length} Menschen, je Platz: ${parts.join(', ')}`);
      }
    }
    console.log(lines.join('\n'));
  });

  it('hält einen gierigen Lauscher in Schach, wenn der Tisch dämpft, und nur dann', { timeout: 600_000 }, () => {
    const SEEDS = 16;
    const humans = [...FACTION_IDS];
    const lines: string[] = [];
    let games = 0;
    let convergences = 0;
    let greedyWins = 0;
    let blame = 0;
    let blamed = 0;
    for (const greedy of FACTION_IDS) {
      for (const company of ['sauber', 'dunkel'] as const) {
        const styles = FACTION_IDS.map((f): Style => (f === greedy ? 'gierig' : company));
        for (let seed = 1; seed <= SEEDS; seed++) {
          const { s } = playMulti(seed * 7717, humans, 1500, { styles });
          checkInvariants(s);
          const r = resultOf(s);
          expect(r, `${greedy}/${company}/${seed}`).not.toBeNull();
          games++;
          if (r!.reason === 'convergence') convergences++;
          if (r!.winner === greedy) greedyWins++;
          if (company === 'sauber') {
            blame += resonanceShare(s, greedy);
            blamed++;
          }
        }
      }
    }
    lines.push(`mit Dämpfung: ${convergences}/${games} Konvergenz, der Gierige gewinnt ${greedyWins}/${games}, sein Anteil an der Resonanz ${(blame / blamed).toFixed(2)}`);
    // Zwischen lauter Sauberen ist es der Gierige, dem die Resonanz zugeschrieben wird.
    expect(blame / blamed).toBeGreaterThan(0.6);
    // Ziel: Konvergenz in klarer Minderheit (höchstens ein Viertel), und Gier zahlt sich nicht aus.
    expect(convergences / games).toBeLessThanOrEqual(0.25);
    expect(greedyWins / games).toBeLessThan(0.25);

    // Gegenprobe: Dämpft niemand, kippt derselbe Tisch deutlich öfter. Die Gefahr ist echt.
    const dampFrom = BOT.dampFrom;
    BOT.dampFrom = Infinity;
    let passive = 0;
    let passiveGames = 0;
    const culprits = { gierig: 0, andere: 0 };
    try {
      for (const greedy of FACTION_IDS) {
        const styles = FACTION_IDS.map((f): Style => (f === greedy ? 'gierig' : 'dunkel'));
        for (let seed = 1; seed <= SEEDS; seed++) {
          const { s } = playMulti(seed * 7717, humans, 1500, { styles });
          const r = resultOf(s);
          expect(r, `passiv ${greedy}/${seed}`).not.toBeNull();
          passiveGames++;
          if (r!.reason !== 'convergence') continue;
          passive++;
          // Die Schlusswertung nennt die Schuldigen (das muss nicht der Gierige sein, wenn die anderen fleißiger gefüttert haben):
          // Wer am meisten beigetragen hat, steht nie vorn; vorn steht der Lebende mit dem kleinsten Beitrag;
          // und jeder Lauscher steht hinter allen, die keine sind, auch hinter den Ausgeschiedenen.
          const name = `passiv ${greedy}/${seed}`;
          expect(r!.winner).toBeNull();
          const culprit = FACTION_IDS.reduce((a, b) => (s.corps[b].fed > s.corps[a].fed ? b : a));
          expect(s.corps[culprit].fed, name).toBeGreaterThanOrEqual(LISTENER_FED);
          // Unter den Lebenden steigt der Beitrag von Platz zu Platz; der Hauptschuldige ist ihr Letzter.
          const living = r!.placements.filter((f) => s.corps[f].alive);
          for (let i = 1; i < living.length; i++) {
            expect(Math.round(s.corps[living[i]].fed), name).toBeGreaterThanOrEqual(Math.round(s.corps[living[i - 1]].fed));
          }
          if (s.corps[culprit].alive) {
            expect(Math.round(s.corps[living[living.length - 1]].fed), name).toBe(Math.round(s.corps[culprit].fed));
            expect(r!.placements[3], name).toBe(living[living.length - 1]);
          }
          const firstListener = r!.placements.findIndex((f) => isListener(s, f));
          expect(firstListener, name).toBeGreaterThanOrEqual(0);
          for (const f of r!.placements.slice(firstListener)) expect(isListener(s, f), `${name} ${f}`).toBe(true);
          culprits[culprit === greedy ? 'gierig' : 'andere']++;
        }
      }
    } finally {
      BOT.dampFrom = dampFrom;
    }
    lines.push(`ohne Dämpfung: ${passive}/${passiveGames} Konvergenz, Hauptschuldiger der Gierige ${culprits.gierig}, ein anderer ${culprits.andere}`);
    console.log(lines.join('\n'));
    expect(passive).toBeGreaterThan(convergences);
    expect(passive / passiveGames).toBeGreaterThanOrEqual(0.1);
  });

  it('überlebt einen Überfall von Tag eins an bis über die Schonfrist', { timeout: 300_000 }, () => {
    let earliest = Infinity;
    for (const rusher of FACTION_IDS) {
      const styles = FACTION_IDS.map((f): Style => (f === rusher ? 'rausch' : 'sauber'));
      for (const humans of seatCombos().filter((t) => t.includes(rusher) && t.length !== 3)) {
        const st = tableStats(humans, 8, 7717, styles);
        expect(st.open, `${rusher} ${humans.join('+')}`).toBe(0);
        earliest = Math.min(earliest, st.firstOut);
      }
    }
    expect(earliest).toBeGreaterThanOrEqual(HQ_CHARTER_DAYS);
  });
});

/**
 * Jede Karte außer der Weltkarte (die prüfen die Tabellen oben): Die Testspieler spielen sie solo von jedem
 * Platz und zu viert zu Ende, die Partielänge liegt im Zielkorridor, und kein Platz ist durch die Topologie
 * chancenlos oder geschenkt. Die Feinabstimmung der Plätze (seats in maps.ts) ist nicht Sache dieser Prüfung;
 * die Grenzen sind entsprechend weit. MAP_SEEDS=60 für belastbarere Zahlen.
 */
describe.each(MAPS.filter((m) => m.id !== 'world').map((m) => [m.id] as const))('Karte %s', (map) => {
  const SEEDS = Number(ENV.MAP_SEEDS ?? 20);

  it('ist solo von jedem Platz spielbar und gewinnbar', { timeout: 600_000 }, () => {
    const lines: string[] = [];
    const days: number[] = [];
    const rates: Record<string, number> = {};
    for (const diff of ['normal', 'schwer'] as const) {
      for (const corp of FACTION_IDS) {
        const games: GameState[] = [];
        for (let seed = 1; seed <= SEEDS; seed++) {
          const s = playBot(seed * 104729, 1200, diff, 'sauber', corp, { map });
          checkInvariants(s);
          expect(s.map).toBe(map);
          games.push(s);
          if (diff === 'normal') days.push(s.day);
        }
        const sum = summarize(`${map}/${diff}/${corp}`, games, corp);
        lines.push(sum.line);
        rates[`${diff}/${corp}`] = sum.wins / SEEDS;
        expect(sum.open, `${map}/${diff}/${corp}`).toBe(0);
      }
    }
    console.log(lines.join('\n') + `\n${map}: Median Tag (normal, alle Plätze) ${median(days)}`);
    const all = (diff: string): number => FACTION_IDS.reduce((n, f) => n + rates[`${diff}/${f}`], 0) / FACTION_IDS.length;
    // Im Mittel über die Plätze liegt die Karte im selben Korridor wie die Weltkarte, und schwer bleibt schwerer.
    expect(all('normal')).toBeGreaterThanOrEqual(0.35);
    expect(all('normal')).toBeLessThanOrEqual(0.85);
    expect(all('schwer')).toBeLessThan(all('normal'));
    // Kein Platz ist aussichtslos.
    for (const corp of FACTION_IDS) expect(rates[`normal/${corp}`], corp).toBeGreaterThanOrEqual(0.2);
    // Ziel für die Partielänge: grob 250 bis 500 Tage im Median.
    expect(median(days)).toBeGreaterThanOrEqual(250);
    expect(median(days)).toBeLessThanOrEqual(500);
  });

  it('trägt den vollen Tisch: deterministisch, endlich, kein Platz chancenlos', { timeout: 600_000 }, () => {
    const humans: FactionId[] = [...FACTION_IDS];
    const a = playMulti(7717, humans, 1500, { styles: [...CLEAN], setup: { map } });
    const b = playMulti(7717, humans, 1500, { styles: [...CLEAN], setup: { map } });
    expect(JSON.stringify(b.s)).toBe(JSON.stringify(a.s));
    checkInvariants(a.s);
    const st = tableStats(humans, SEEDS * 2, 7717, CLEAN, map, 1500, { map });
    const duo = tableStats(['dyna', 'meridian'], SEEDS, 7717, CLEAN, map, 1500, { map });
    console.log(`${st.line}\n${duo.line}`);
    for (const t of [st, duo]) {
      expect(t.open).toBe(0);
      expect(t.maxDay).toBeLessThanOrEqual(ENDGAME_DAY + 11 * ENDGAME_STEP_DAYS);
      expect(t.firstOut).toBeGreaterThanOrEqual(HQ_CHARTER_DAYS);
      expect(t.medDay).toBeGreaterThanOrEqual(250);
      expect(t.medDay).toBeLessThanOrEqual(560);
    }
    // Voller Tisch: Kein Platz geht leer aus, keiner räumt ab.
    for (const h of humans) {
      expect((st.wins[h] ?? 0) / st.n, `${map} ${h}`).toBeGreaterThanOrEqual(0.05);
      expect((st.wins[h] ?? 0) / st.n, `${map} ${h}`).toBeLessThanOrEqual(0.55);
    }
  });

  it('zufällige Hauptquartiere: gleiche Regeln, andere Plätze, gleicher Startwert gleiche Partie', { timeout: 120_000 }, () => {
    const a = playBot(104729, 1200, 'normal', 'sauber', 'helix', { map, shuffleHq: true });
    const b = playBot(104729, 1200, 'normal', 'sauber', 'helix', { map, shuffleHq: true });
    checkInvariants(a);
    expect(a.result).not.toBeNull();
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
  });
});
