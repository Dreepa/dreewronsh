/**
 * Der einzige Eingang für Spielerhandlungen. Kommandos sind reines JSON und nennen den
 * handelnden Konzern; applyCommand prüft Besitz, Bezahlbarkeit und Zulässigkeit und ändert
 * den Spielstand nur, wenn alles stimmt. Es wirft nie. Im Mehrspieler läuft jede Änderung
 * hier durch.
 *
 * Für die Netzschicht:
 * - parseCommand(raw, corp) prüft, was vom Draht kommt: Form, Absender (nur der eigene
 *   Konzern) und dass es keine Übergabe ('control') ist. Die kommt nie vom Draht, sondern nur
 *   aus der Sitzung selbst (Spieler fällt aus oder kehrt zurück) und geht direkt an applyCommand.
 * - applyCommands(state, byCorp) wendet die Kommandos eines Zugs in fester Konzernreihenfolge an.
 *   Kommandos gelten auch zwischen zwei Tagen; tickDay(state) aus sim.ts rechnet den Tag, wann
 *   immer die Sitzung es sagt (info.tick), und nie in der Pause.
 */
import { revive, setPing, transfer } from './coopRules';
import { DIRECTIVES, FACTION_IDS, OP_IDS } from './data';
import { buyDirective, recruit, resolveEvent, setControl, startOp, tickDay } from './sim';
import type { Command, DirectiveId, FactionId, GameState, OpId } from './types';

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
const isCorp = (v: unknown): v is FactionId => typeof v === 'string' && FACTION_IDS.includes(v as FactionId);

/**
 * Liest ein beliebiges JSON als Kommando. Liefert ein sauberes Kommando (nur die bekannten Felder)
 * oder null. Ob es in der aktuellen Lage zulässig ist, entscheidet erst applyCommand.
 */
function readCommand(raw: unknown): Command | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const c = raw as Record<string, unknown>;
  if (!isCorp(c.corp)) return null;
  const corp = c.corp;
  switch (c.type) {
    case 'op':
      if (!isInt(c.agent) || typeof c.sector !== 'string' || c.sector.length > 16 || !OP_IDS.includes(c.op as OpId)) return null;
      return { type: 'op', corp, agent: c.agent, op: c.op as OpId, sector: c.sector };
    case 'recruit':
      return isInt(c.agent) ? { type: 'recruit', corp, agent: c.agent } : null;
    case 'directive':
      return DIRECTIVES.some((d) => d.id === c.id) ? { type: 'directive', corp, id: c.id as DirectiveId } : null;
    case 'event':
      if (typeof c.event !== 'string' || c.event.length > 40 || !isInt(c.choice) || c.choice < 0 || c.choice > 8) return null;
      return { type: 'event', corp, event: c.event, choice: c.choice };
    case 'control':
      return c.control === 'ai' || c.control === 'human' ? { type: 'control', corp, control: c.control } : null;
    case 'transfer':
      // Ganze, nicht negative Beträge; ob sie gedeckt sind und der Empfänger ein Verbündeter ist, prüft transfer().
      if (!isCorp(c.to) || c.to === corp || !isInt(c.credits) || !isInt(c.data) || c.credits < 0 || c.data < 0 || c.credits + c.data <= 0) return null;
      return { type: 'transfer', corp, to: c.to, credits: c.credits, data: c.data };
    case 'ping':
      if (typeof c.sector !== 'string' || c.sector.length > 16 || (c.kind !== 'help' && c.kind !== 'target' && c.kind !== 'clear')) return null;
      return { type: 'ping', corp, sector: c.sector, kind: c.kind };
    case 'revive':
      return isCorp(c.ally) ? { type: 'revive', corp, ally: c.ally } : null;
    default:
      return null;
  }
}

/**
 * Prüft ein Kommando, das ein Spieler geschickt hat. corp ist der Konzern dieses Spielers:
 * Wer für einen anderen Konzern befiehlt, wird abgewiesen, ebenso jede Übergabe ('control').
 */
export function parseCommand(raw: unknown, corp: FactionId): Command | null {
  const cmd = readCommand(raw);
  if (!cmd || cmd.corp !== corp || cmd.type === 'control') return null;
  return cmd;
}

/** Wendet ein Kommando an. Liefert false und lässt den Spielstand unberührt, wenn es unzulässig ist. */
export function applyCommand(s: GameState, raw: Command): boolean {
  const cmd = readCommand(raw);
  if (!cmd || s.result) return false;
  const me = s.corps[cmd.corp];
  if (!me) return false;
  // Koop: Auch ein Gefallener darf seinen Verbündeten ein Signal geben und sich aus eigener Kasse zurückmelden.
  if (cmd.type === 'ping') return setPing(s, cmd.corp, cmd.sector, cmd.kind);
  if (cmd.type === 'revive') return revive(s, cmd.corp, cmd.ally);
  // Die Übergabe prüft selbst, ob sie gilt: Im Koop wechselt auch ein gefallener Konzern die Führung (setControl).
  if (cmd.type === 'control') return setControl(s, cmd.corp, cmd.control);
  if (!me.alive) return false;
  // Alles andere darf nur ein von einem Menschen geführter Konzern.
  if (me.control !== 'human') return false;
  switch (cmd.type) {
    case 'op':
      return startOp(s, cmd.corp, cmd.agent, cmd.op, cmd.sector);
    case 'recruit': {
      const index = me.recruits.findIndex((a) => a.id === cmd.agent);
      return index >= 0 && recruit(s, cmd.corp, index);
    }
    case 'directive':
      return buyDirective(s, cmd.corp, cmd.id);
    case 'event':
      return me.pendingEvent?.id === cmd.event && resolveEvent(s, cmd.corp, cmd.choice);
    case 'transfer':
      return transfer(s, cmd.corp, cmd.to, cmd.credits, cmd.data);
  }
}

/** Kommandos eines Zugs je Konzern. */
export type TurnCommands = Partial<Record<FactionId, readonly Command[]>>;

/**
 * Wendet die Kommandos eines Zugs an: in fester Konzernreihenfolge, je Konzern in der gelieferten
 * Reihenfolge. In welcher Reihenfolge sie eingetroffen sind, spielt damit keine Rolle. Ein Kommando,
 * das unter dem Schlüssel eines anderen Konzerns steht, wird verworfen. Liefert, wie viele
 * angenommen wurden.
 */
export function applyCommands(s: GameState, commandsByCorp: TurnCommands = {}): number {
  let applied = 0;
  for (const f of FACTION_IDS) {
    const list = commandsByCorp[f];
    if (!Array.isArray(list)) continue;
    for (const cmd of list) {
      if (cmd && cmd.corp === f && applyCommand(s, cmd)) applied++;
    }
  }
  return applied;
}

/**
 * Ein ganzer Zug: erst die Kommandos, dann – wenn tick – ein Tag. Im Gleichschritt mit kurzen Zügen
 * ruft die Sitzung applyCommands in jedem Zug und tickDay nur, wenn ein Tag fällig ist.
 */
export function applyTurn(s: GameState, commandsByCorp: TurnCommands = {}, tick = true): number {
  const applied = applyCommands(s, commandsByCorp);
  if (tick) tickDay(s);
  return applied;
}
