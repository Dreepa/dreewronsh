# Integration guide: run variety and meta-progression

> **Status: implemented (November 2026).** Everything described here is wired into the game:
> `sim.ts`, `core.ts` and `story.ts` read the modifiers; the new-game dialog, the briefing, the
> company archive and the final assessment are in `src/ui/hud.ts`; `main.ts` records finished
> solo runs (`recordRun`) and unlocks Steam achievements from there. This file is kept as a
> reference for how the pieces fit together. Where it says "not yet wired" or shows a diff to
> apply, read it as history: the code is the authority, and it has moved on in places
> (multiplayer rules, per-corporation doctrines, persistence through `src/storage.ts`).

Two self-contained modules (at the time of writing not yet wired into the game):

| File | Contents |
| --- | --- |
| `src/game/modifiers.ts` | `Mods` / `AgentMods`, 6 doctrines, 11 mandates, 20 world conditions, 19 agent traits ("file notes"), `runMods`, `modsOf`, `agentMods`, `describeMods`, roll functions, small sim helpers |
| `src/game/legacy.ts` | `scoreRun`, 58 achievements, `Profile` (load/save/unlock), `finishRun`, daily board directive |
| `src/i18n/locales/{en,de}/mods.json`, `legacy.json` | all text; picked up automatically by the glob in `src/i18n/index.ts` |
| `tests/modifiers.test.ts`, `tests/legacy.test.ts` | 57 tests |

Neither module imports `sim.ts`. They read `types.ts`, `data.ts` (`OP_IDS`, `STATS`, `CLASS_IDS`, `WIN_SECTORS`,
`HQ`, `RIVAL_IDS`), `core.ts` (`controlledCount`, `controller`) and the `game.*` name keys
(`game.op.<id>.name`, `game.stat.<id>.name`, `game.class.<id>`, `game.directive.<id>.name`,
`game.difficulty.<id>.name`). If one of those keys is renamed, the fallback is the raw id; the tests will say so.

Everything below in section 2 was applied to a scratch copy of `sim.ts`/`core.ts`/`story.ts`/`types.ts`
(copied on 14 Nov 2026), type-checked under the project's strict settings and played with the balance bot from
`tests/sim.test.ts`. The diffs are the exact lines that were tested. Where the files have moved on since,
the left-hand side tells you what to look for.

## 1. New state

`types.ts`:

```diff
-export type Outcome = 'dominion' | 'convergence' | 'bankrupt' | 'takeover';
+export type Outcome = 'dominion' | 'convergence' | 'bankrupt' | 'takeover' | 'deadline';

-  price?: number;
-}
+  price?: number;
+  trait?: string;
+}

-  stats: { opsOk: number; opsFail: number; agentsLost: number };
-}
+  stats: { opsOk: number; opsFail: number; agentsLost: number; opsStarted: Partial<Record<OpId, number>>; raids: number; rivalsAbsorbed: number };
+  doctrine: string;
+  mandates: string[];
+  conditions: string[];
+}
```

- `doctrine` / `mandates` / `conditions` are plain id strings so old or foreign ids survive a round trip; every
  function here ignores ids it does not know. `RunFields` in `modifiers.ts` is the same shape if you prefer to
  extend it.
- `Agent.trait` is an `AgentTraitId`; `undefined` (old saves) is neutral.
- **Saves:** the simplest route is to bump `SAVE_VERSION` and let version-3 saves go. If you migrate them
  instead, default `doctrine` to `'board'` and the two lists to `[]`, but make the three new counters optional
  in the type and leave them `undefined` on a migrated save: `legacy.ts` treats a missing counter as "not
  tracked" and withholds the achievements that depend on it, whereas a migrated `0` would hand out
  "no sabotage all game" to a run that was half over. Initialise them only in `createGame`.
- Add one more boolean to the save, e.g. `recorded`, set after `finishRun` was called for this run
  (see section 4, end screen). `finishRun` is pure and cannot protect itself against being called twice.

## 2. Hook points

`modsOf(s)` returns the cached, read-only `Mods` of a state (neutral for a state without the new fields).
`agentMods(a.trait)` returns the `AgentMods` of one agent. Factors (`…Mult`) are neutral at 1, additions at 0.

### `core.ts`

```diff
-import { CLASSES,
+import { agentLimit, agentMods, bakeStats, modsOf, rollAgentTrait } from './modifiers';
+import { CLASSES,

-  return has(s, 'academy') ? 6 : 4;
+  return agentLimit(has(s, 'academy') ? 6 : 4, modsOf(s));

-  return {
-    id: s.nextAgentId++,
+  const trait = rollAgentTrait(s, cls);
+  return {
+    trait,
+    id: s.nextAgentId++,

-    xp: 0,
-    stats,
+    xp: 0,
+    stats: bakeStats(stats, modsOf(s), agentMods(trait)),
```

- `maxAgents` is also what `hud.ts` and `story.ts` call, so they follow automatically. `agentLimit` never
  returns less than 2, however many reductions stack (`ghost` plus `skeleton` would otherwise leave one slot).
- `rollAgentTrait` consumes exactly one `rand(s)` per agent. Every existing seed therefore plays out
  differently after wiring. In the scratch copy the bot's win rates stayed where they were (normal/sauber
  60 %, normal/dunkel 73 % over 60 seeds, against 60 % and 70 % over 30 seeds unpatched), but the corridor
  asserts in `tests/sim.test.ts` should be re-checked.
- Stats are baked in once at creation (`bakeStats`: doctrine `agentStatAdd` plus the trait's `stat`), so the UI
  can keep showing `a.stats` as is.

### `sim.ts`

```diff
-import { STORY, STORY_BY_ID } from './story';
+import { STORY, STORY_BY_ID } from './story';
+import { agentMods, chanceBonus, modsOf, startClasses, travelDays, winTarget } from './modifiers';
+import type { RunFields } from './modifiers';

-const rivalActivity = (s: GameState): number => diffOf(s).activity * RIVAL_BASE;
+const rivalActivity = (s: GameState): number => diffOf(s).activity * RIVAL_BASE * modsOf(s).rivalActivityMult;

-const rivalStrength = (s: GameState): number => diffOf(s).strength * RIVAL_BASE;
+const rivalStrength = (s: GameState): number => diffOf(s).strength * RIVAL_BASE * modsOf(s).rivalStrengthMult;
+const cartelDay = (s: GameState): number => Math.round(diffOf(s).cartelDay * modsOf(s).cartelDayMult);

-export function createGame(seed: number = Date.now() & 0x7fffffff, difficulty: Difficulty = 'normal'): GameState {
+export function createGame(seed: number = Date.now() & 0x7fffffff, difficulty: Difficulty = 'normal', setup: RunFields = {}): GameState {

-    stats: { opsOk: 0, opsFail: 0, agentsLost: 0 },
-  };
+    stats: { opsOk: 0, opsFail: 0, agentsLost: 0, opsStarted: {}, raids: 0, rivalsAbsorbed: 0 },
+    doctrine: setup.doctrine ?? 'board',
+    mandates: [...(setup.mandates ?? [])],
+    conditions: [...(setup.conditions ?? [])],
+  };
+  const m = modsOf(s);
+  s.credits = Math.max(0, s.credits + m.startCredits);
+  s.data = Math.max(0, s.data + m.startData);
+  s.heat = clamp(s.heat + m.startHeat, 0, 100);
+  s.resonance = clamp(m.startResonance, 0, 100);
+  s.directives = [...m.startDirectives];

-  s.agents.push(makeAgent(s, 'ghost', 1, HQ), makeAgent(s, 'suit', 1, HQ));
+  for (const cls of startClasses(m) ?? (['ghost', 'suit'] as const)) s.agents.push(makeAgent(s, cls, 1, HQ));

-  for (const a of s.recruits) a.price = Math.round(((250 + a.level * 150) * scale) / 10) * 10;
+  for (const a of s.recruits) a.price = Math.round(((250 + a.level * 150) * scale * modsOf(s).recruitCostMult) / 10) * 10;

-  if (has(s, 'shellcos')) gross *= 1.2;
+  if (has(s, 'shellcos')) gross *= 1.2;
+  gross *= modsOf(s).incomeMult;

-  for (const a of s.agents) upkeep += 10 + a.level * 4;
+  for (const a of s.agents) upkeep += (10 + a.level * 4) * modsOf(s).wageMult * agentMods(a.trait).salaryMult;
+  upkeep = Math.round(upkeep * modsOf(s).upkeepMult);

-  return Math.round((def.cost * local * size) / 5) * 5;
+  return Math.round((def.cost * local * size * modsOf(s).opCostMult) / 5) * 5;

-  return clamp(0.55 + (skill - difficulty) / 100, 0.05, 0.95);
+  return clamp(0.55 + (skill - difficulty) / 100 + chanceBonus(op, modsOf(s), agentMods(a.trait)), 0.05, 0.95);

-  return OPS[op].days + hops(s, a.location, sec.id);
+  return OPS[op].days + travelDays(hops(s, a.location, sec.id), modsOf(s), agentMods(a.trait));

-  const travel = hops(s, a.location, sec.id);
-  const total = OPS[op].days + travel;
+  const travel = travelDays(hops(s, a.location, sec.id), modsOf(s), agentMods(a.trait));
+  const total = OPS[op].days + travel;
+  s.stats.opsStarted[op] = (s.stats.opsStarted[op] ?? 0) + 1;

-  const heatMul = has(s, 'ghostnet') ? 0.7 : 1;
-  const strainMul = (1 + s.resonance / 100) * (has(s, 'choir') ? 1.5 : 1);
+  const m = modsOf(s);
+  const am = agentMods(a.trait);
+  const heatMul = (has(s, 'ghostnet') ? 0.7 : 1) * m.heatGainMult * am.heatGainMult;
+  const strainMul = (1 + s.resonance / 100) * (has(s, 'choir') ? 1.5 : 1) * m.strainGainMult * am.strainGainMult;

-        const gain = 5 + Math.floor(a.level / 2) + randInt(s, 0, 3);
+        const gain = Math.round((5 + Math.floor(a.level / 2) + randInt(s, 0, 3)) * m.influenceGainMult);

-        const gain = 9 + randInt(s, 0, 5) + (chest ? 3 : 0);
+        const gain = Math.round((9 + randInt(s, 0, 5) + (chest ? 3 : 0)) * m.influenceGainMult);

-        sec.unrest = clamp(sec.unrest + 12, 0, 100);
+        sec.unrest = clamp(sec.unrest + 12 * m.unrestGainMult, 0, 100);

-        sec.shield = has(s, 'bastion') ? 80 : 45;
+        sec.shield = Math.round((has(s, 'bastion') ? 80 : 45) * m.shieldDaysMult);

-        addInfluence(s, sec, 'dyna', 3);
+        addInfluence(s, sec, 'dyna', 3 * m.influenceGainMult);

-        const data = (10 + sec.wealth * 2 + randInt(s, 0, 8)) * (sec.trait === 'archive' ? 2 : 1);
+        const data = Math.round((10 + sec.wealth * 2 + randInt(s, 0, 8)) * (sec.trait === 'archive' ? 2 : 1) * m.dataGainMult);

-        const gain = 22 + randInt(s, 0, 8);
+        const gain = Math.round((22 + randInt(s, 0, 8)) * m.influenceGainMult);

-        s.resonance = clamp(s.resonance + (source ? 8 : 5), 0, 100);
+        s.resonance = clamp(s.resonance + (source ? 8 : 5) * m.resonanceGainMult, 0, 100);

-      a.strain += 12;
-      s.heat = clamp(s.heat + def.heat * heatMul, 0, 100);
+      a.strain += 12 * m.strainGainMult * am.strainGainMult;
+      s.heat = clamp(s.heat + def.heat * heatMul, 0, 100);

-  a.xp += ok ? 10 : 4;
+  a.xp += (ok ? 10 : 4) * m.xpGainMult * am.xpGainMult;

-  if (d.resonance) s.resonance = clamp(s.resonance + d.resonance, 0, 100);
+  if (d.resonance) s.resonance = clamp(s.resonance + d.resonance * modsOf(s).resonanceGainMult, 0, 100);

-  return { leader, dynaN, late: Math.max(0, s.day - diffOf(s).cartelDay) / 150,
+  return { leader, dynaN, late: Math.max(0, s.day - cartelDay(s)) / 150,

-  st.grudge = Math.max(0, st.grudge - 0.12);
-  if (st.truce > 0) st.truce--;
+  st.grudge = Math.max(0, st.grudge - 0.12);
+  if (modsOf(s).noTruces) st.truce = 0;
+  if (st.truce > 0) st.truce--;

-  if (r === 'meridian' && !peace && st.grudge < 6 &&
+  if (r === 'meridian' && !modsOf(s).noTruces && !peace && st.grudge < 6 &&

-      sec.unrest = clamp(sec.unrest + (shielded ? 12 : 32), 0, 100);
+      sec.unrest = clamp(sec.unrest + (shielded ? 12 : 32) * modsOf(s).unrestGainMult, 0, 100);

-      const bounty = 2000;
+      const bounty = 2000;
+      s.stats.rivalsAbsorbed++;

-  else if (controlledCount(s, 'dyna') >= WIN_SECTORS) s.outcome = 'dominion';
+  else if (controlledCount(s, 'dyna') >= winTarget(modsOf(s))) s.outcome = 'dominion';
+  else if (modsOf(s).deadlineDay !== null && s.day >= modsOf(s).deadlineDay!) s.outcome = 'deadline';

-  if (s.day === diffOf(s).cartelDay && RIVAL_IDS.some(
+  if (s.day === cartelDay(s) && RIVAL_IDS.some(

-      a.strain = Math.max(0, a.strain - (has(s, 'blackclinic') ? 4 : 2));
+      a.strain = Math.max(0, a.strain - (has(s, 'blackclinic') ? 4 : 2) * modsOf(s).strainRecoveryMult * agentMods(a.trait).strainRecoveryMult);

-  s.heat = Math.max(0, s.heat - (has(s, 'lobby') ? 0.5 : 0.25));
+  s.heat = Math.max(0, s.heat - (has(s, 'lobby') ? 0.5 : 0.25) * modsOf(s).heatDecayMult);

-* (has(s, 'lobby') ? 0.5 : 1));
-    s.credits -= fine;
+* (has(s, 'lobby') ? 0.5 : 1) * modsOf(s).fineMult);
+    s.stats.raids++;
+    s.credits -= fine;

-  s.resonance = clamp(s.resonance + (stillTotal / 100) * 0.06 - (has(s, 'dampers') ? 0.08 : 0), 0, 100);
+  s.resonance = clamp(s.resonance + (stillTotal / 100) * 0.06 * modsOf(s).resonanceGainMult + modsOf(s).resonanceDriftAdd - (has(s, 'dampers') ? 0.08 : 0), 0, 100);
```

Notes:

- After the `checkOutcome` change the `WIN_SECTORS` import in `sim.ts` is unused; remove it.
- `createGame` gets the setup as a third, optional argument, so every existing call keeps working and the
  existing tests stay on neutral mods. Roll the conditions *before* calling it (the player should see them on
  the setup screen) and from a separate holder, so the main stream is not shifted:
  `rollConditions({ rng: (seed ^ 0x51ed270b) | 0 })`.
- Start directives are pushed without their purchase effects on purpose (`survey` carries its own
  `startResonance` instead of the +5 from buying Deep Listening).
- `noTruces` is enforced centrally at the top of `rivalTurn` (any truce, from any source, is zeroed). The two
  other edits only keep the game from offering a standstill that would evaporate at once. `story.ts` has a
  second truce in the `coalition` event (`s.rivals[r].truce = Math.max(…, 45)`); give that choice a
  `can: (s) => !modsOf(s).noTruces && …` as well.
- `deadlineDay` is checked after the dominion check, so winning on the last day counts. It needs the new
  outcome `'deadline'`; title and text for the end screen are `legacy.ending.deadline.title` / `.text`, and
  `legacy.ending.deadline.warn` (`{n}` days) is there for a log line or HUD warning at, say, 60/30/10 days.
- `dataGainMult` applies to data theft only, not to data from events. `heatGainMult` applies to attention from
  our own operations only, not to smear campaigns (those already scale with `rivalStrengthMult`).
- `influenceGainMult` and `chanceAll` are wired above but no current doctrine, mandate or condition uses them.
  They are there for content you add later (and for folding difficulty into `runMods(…, difficultyMods)` if
  you ever want that).

### `story.ts`

```diff
-const resonance = (s: GameState, d: number) => {
-  s.resonance = clamp(s.resonance + d, 0, 100);
+const resonance = (s: GameState, d: number) => {
+  s.resonance = clamp(s.resonance + (d > 0 ? d * modsOf(s).resonanceGainMult : d), 0, 100);

-import { sectorName, t } from '../i18n';
+import { sectorName, t } from '../i18n';
+import { modsOf } from './modifiers';

-    cond: (s) => s.rivals.meridian.alive && s.rivals.meridian.truce === 0 && s.day >= 30,
+    cond: (s) => !modsOf(s).noTruces && s.rivals.meridian.alive && s.rivals.meridian.truce === 0 && s.day >= 30,
```

### `ui/hud.ts`

Replace every use of `WIN_SECTORS` (segment bar, world chip and its tooltip, mission text, help text) with
`winTarget(modsOf(s))`; the `overreach` mandate raises it by 2. `ui.outcome.dominion.text` says "Eleven
sectors" literally and will be wrong under that mandate.

## 3. Counters the simulation must keep

All three are in the diffs above; listed here because nothing in the current state can stand in for them.

| Counter | Where | Needed by |
| --- | --- | --- |
| `stats.opsStarted[op]` | `startOp` | achievements `no_sabotage`, `no_purge` |
| `stats.raids` | raid branch of `tickDay` | achievement `no_raids` |
| `stats.rivalsAbsorbed` | player branch of `checkAbsorb` | achievement `absorb_three`; exact "rivals absorbed" score line |

Without `rivalsAbsorbed` the score falls back to "rival is gone and we control its headquarters", which also
counts a rival that another rival swallowed if we later took that headquarters. The four achievements above stay
unreachable (never guessed) until their counter exists; `AchievementDef.needs` names it.

## 4. UI surfaces

Texts never contain numbers. Effect lines come from `describeMods(partialMods)` /
`describeAgentMods(partialAgentMods)`, which return `{ text, tone: 'good' | 'bad' | 'neutral' }[]` built from
the values themselves; `toneOf(lines)` gives one overall tone for a frame colour. Labels for the screens are in
`mods.ui.*` and `legacy.ui.*`. The meta currency is called **Goodwill** (de: **Firmenwert**), achievements are
entries in **The Record** (de: **Das Protokoll**), agent traits are **file notes** (de: **Aktenvermerke**).

**Run setup screen** (replaces the difficulty picker)

- `const profile = loadProfile()`.
- Doctrines: `DOCTRINES` → `d.name`, `d.tagline`, `d.desc`, `describeMods(d.mods)`; locked state
  `!isUnlocked(profile, d.id)` with price `d.unlockCost`; buying is
  `const next = unlock(profile, d.id); if (next) saveProfile(next)`.
- Mandates: `MANDATES` → `m.name`, `m.desc`, `describeMods(m.mods)`, `scoreBonusText(m.scoreBonus)`; same
  lock/unlock calls. Total multiplier preview: `1 + mandateBonus(selectedIds)`.
- Conditions: roll once per screen (see above) and show `conditionById(id)` → `name`, `desc`, `tone`,
  `describeMods(c.mods)`. A reroll button would defeat them.
- "Everything in force" summary: `describeMods(runMods(doctrine, mandates, conditions))`.
- Start: `const setup = sanitizeSetup({ doctrine, mandates, conditions, difficulty }, profile)`, then
  `createGame(seed, setup.difficulty, setup)`.

**In game**

- A chip or panel listing doctrine, mandates and conditions with their effect lines (same calls as above).
- Deadline countdown when `modsOf(s).deadlineDay !== null`.
- Agent card and recruit card: `const tr = agentTraitById(a.trait)` → `tr.name`, `tr.desc`, `tr.kind`
  (`'plain' | 'edged' | 'undertone'`, label in `mods.ui.traitKind.*`; `undertone` wants the resonance
  colour), `describeAgentMods(tr.mods)`. Showing the trait on recruit candidates is what makes hiring a
  choice.

**End-of-run screen**

```ts
if (!s.recorded) {
  const r = finishRun(loadProfile(), s, setupOf(s), new Date(), dailyKeyIfThisWasTheDaily);
  saveProfile(r.profile);
  s.recorded = true; // and save the game state
}
```

- `r.score.breakdown`: lines `{ label, value, kind }`; show `t(label)` and `+value` for `kind: 'points'`,
  `×value` for `kind: 'mult'`. `r.score.score` is the total, `RANKS[r.score.rank]` has `name` and `desc`.
- `r.pointsEarned` Goodwill; `r.newAchievements` → `achievementById(id)` → `name`, `desc`, `points`;
  `r.newlyAffordable` → ids of doctrines/mandates that just came within budget.
- For a mid-run "current standing" readout, `scoreRun(s, setupOf(s))` works on an unfinished state.
- On Steam, `r.newAchievements` are the ids to pass to the Steamworks achievement call; the ids are stable,
  lower-case and unique.

**Archive screen** (profile, achievements, unlocks)

- `ACHIEVEMENTS.map((a) => achievementText(a, profile))` → `{ name, desc, earned }`, already redacted for
  hidden entries; date in `profile.achievements[a.id]`.
- `profile.points`, `profile.bestScore`, `profile.runs`, `profile.wins`, `profile.doctrineWins`,
  `profile.endings`, `profile.history` (last 30, oldest first; ending names in `legacy.ending.<id>.name`).
- Unlock shop: `UNLOCKABLES` (`{ id, kind, cost }`), `isUnlocked`, `affordable(profile)`, `unlock`.

**Daily board directive button**

```ts
const { key, seed, setup } = dailyRun();           // same for every player on that UTC day
const s = createGame(seed, setup.difficulty, setup);
// at the end: finishRun(profile, s, setupOf(s), new Date(), key)
```

The daily ignores unlocks on purpose: it is how a new player gets to try a doctrine before buying it.
`profile.dailies[key]` holds today's best `{ score, won }`. Remember the key in the save so a reloaded daily
still counts as one.

## 5. Scoring and pacing, for reference

- Dominion: 1000 + speed (2 per day under day 600, at most 800) + staff retention (200 minus 70 per agent
  lost) + 40 per sector held + 250 per rival absorbed. Convergence: 500 + 40 per silent sector (stillness of
  50 or more, at most 12) + sectors + rivals. Anything else: 1 per 3 days in office (at most 200) + sectors +
  rivals. Times difficulty (0.75 / 1 / 1.4), times 1 + the sum of mandate bonuses. Constants: `SCORE`,
  `DIFFICULTY_SCORE`, `RANKS` in `legacy.ts`.
- Goodwill per run: score / 50 plus the points of newly earned achievements. Everything unlockable costs 540
  in total; all achievements together pay 570.
- Simulated careers (200 each, in `tests/legacy.test.ts`): an average player (55 % wins) has everything
  after a median of 15 runs (10th–90th percentile 12–19) and the first doctrine after run 2; a strong player
  after 9; a weak one (30 % wins) after 25. Even the worst possible first win on normal pays for one doctrine.
- Once everything is bought, Goodwill has nothing left to buy. That is the natural place for later content.

## 6. Balance check with the bot

Scratch copy with all hooks above, bot from `tests/sim.test.ts`, 60 seeds each, normal difficulty. The bot
does not know about doctrines, so it plays none of them to its strengths; read the numbers as "nothing is
broken", not as a final balance. Win rates:

| Setup | sauber | dunkel |
| --- | --- | --- |
| `board` (reference) | 60 % | 73 % |
| `ledger` | 65 % | 80 % |
| `ghost` | 48 % | 75 % (and 15 % convergence) |
| `survey` | 40 % | 55 % (and 40 % convergence) |
| `ironhand` | 77 % | 58 % |
| `syndicate` | 72 % | 63 % |

Single mandates on `board` land between 35 % and 52 % (sauber). Two of them change how games end rather
than only how often they are won: `deadline` turns every long game into a loss (42 % wins, 58 % dissolved),
and `thinwalls` pushes a listening player into convergence (dunkel: 22 % wins, 58 % convergence). The three
free mandates together: 47 %. Eight mandates on the easiest difficulty (all but `deadline`, `overreach` and
`skeleton`): 3–5 %, so the `mandate_8` achievement is hard but real. All eleven at once: the bot never won,
which is why no achievement asks for it.

Single conditions range from 40 % (`consolidation`) to 78 % (`porous`, `boom`) and mostly follow their tone
labels. Two do not register for the bot: `encryption` (labelled bad, 63 %) and `dataglut` (labelled good,
53 %). The bot does not ration data the way a player does, so these two want a human check.

Two sensitivities worth knowing before you tune anything: a 10 % change in `incomeMult` moves the bot's win
rate by roughly 15–20 points, and so does a 10 % change in `rivalActivityMult` or `rivalStrengthMult`. The
first draft with ±15 % values produced win rates of 90 % and 13 %; the values now in `modifiers.ts` are
deliberately small.
