// Factory goal scheduling policy. Pure: no Factorio globals, storage, entities, jobs, planner calls or logging.
//
// Keep this module boring. factory.ts translates the live game into this snapshot, then executes the returned
// decisions. That makes the ordering rules replayable in T1 without pretending Factorio objects can be serialized.

import { byLimit } from "./bottleneck"
import type { GoalKind } from "./design"

export interface GoalSelectionSpec {
  kind: GoalKind
  cluster?: number
  techs: string[]
  growth?: { role: string; have: number; need: number; units: number; power: boolean; failed: number; upgrade?: boolean }
  /**
   * M7c: the goal feeds an input of a module a goal is still building, an input nothing feeds now (its provider was
   * retired). It may start while that goal builds: the building goal cannot finish without it (seed 11: the blue line
   * waited ~6 game-hours on steel whose iron mine was gone, and the replacement mine waited for the blue line).
   */
  feedsBuilding?: boolean
  /**
   * B330 / D92 (user, 2026-12-05: "restore supply first"): the goal restores a built module's input fed only by retiring
   * providers or by nothing (`restoresSupplyAll`), or is upstream of one on its chain. It starts ahead of the queue: not
   * held by another production goal building, nor by power, labs, the steam block's growth or growth turns.
   */
  restoresSupply?: boolean
  /** Its first four rows, for the goal probe only: the selection never reads it (B528, P89, P91: which row waited). */
  roles?: string[]
  /** B291: a provider it needs has a sealed output that moves only after another goal finishes. */
  heldBy?: string
  /** B185: stock rows (roles) that must be built before this goal starts (a solar field's machine-made buildings). */
  waitsFor?: string[]
  /**
   * B271: the goal builds the robot network's hub row or its own feeders, every other input built (`buildsRobotsAll`).
   * It goes before the other production goals and, like `feedsBuilding`, may start while one builds.
   */
  buildsRobots?: boolean
  /** P94: how far it holds science back, 0-1 (`limitScores`). */
  limits?: number
  /** P107: it holds the new source the search (D62) has just found ground for (`foundSource`): after urgent and robot goals, before the rest. */
  foundSource?: boolean
}

export interface GoalSelectionState {
  /** A planning/building goal already exists for each listed kind. */
  active: Partial<Record<GoalKind, boolean>>
  /**
   * B213: every active goal of each listed kind is stalled (`goalStalled`: building, nothing placed for `stallTicks`).
   * A growth does not wait for such a kind: a stalled goal places nothing, and may wait for what the growth makes.
   */
  stalled?: Partial<Record<GoalKind, boolean>>
  /** The most recent goal of each listed kind is done. */
  built: Partial<Record<GoalKind, boolean>>
  planning: boolean
  powerNodeExists: boolean
  /** The active growth goal expands the steam block. */
  growingPower: boolean
  researched: Record<string, boolean>
  growMaxFails: number
  /**
   * B277: the current stage has run `factory-stage-max-minutes`. A later cluster's labs and production then wait only
   * for active goals, not for pending ones (upkeep keeps some pending forever on a large base).
   */
  holdsExpired?: boolean
  /**
   * B288: growths have been pending for `stall-ticks` without one starting. New production and mall goals then wait for
   * a growth's turn (an active production goal holds every growth, B52).
   */
  growsStarved?: boolean
  /** B330 / D92: an active goal was started to restore supply (`FactoryGoal.restores`); only one at a time is urgent. */
  restoring?: boolean
  /** P94 (`Config.rankByLimit`): production, mall and growth goals go by `limits`; urgent, robot, power and labs goals keep their place. */
  rankByLimit?: boolean
  /** P117 (`Config.powerGrowsFirstShare`): power is not short: a pending growth of a power plant or its fuel holds no other goal. */
  powerToSpare?: boolean
  /** P93 (`Config.upgradeGoalsAtOnce`): the most goals that may run once an upgrade starts beside them; 0 or absent: it waits. */
  upgradeGoalsAtOnce?: number
  /** P93: goals planning or building now, but stalled ones and robot cells. */
  running?: number
  /** P93: the active growth is an upgrade: it moves no belt, so power and later clusters need not wait for it while there is room. */
  growMovesNothing?: boolean
}

export interface GoalDecision {
  index: number
  /** A start is attempted by the runtime adapter. A grow attempt may still fail and allow later decisions. */
  action: "start" | "skip"
  /** User-facing causal explanation for a skip. Silent skips encode ordering without duplicating a reason. */
  waiting?: string
}

export interface GoalSelection {
  /** Blocked-growth explanations are always reported, even if another goal starts. */
  waiting: string[]
  /** Decisions in source order. The adapter stops after the first successfully started goal. */
  decisions: GoalDecision[]
  pending: number
  /** B288: a growth is pending (not blocked by failed expansions). */
  growPending?: boolean
}

function growthBlocked(spec: GoalSelectionSpec, maxFails: number): boolean {
  const g = spec.growth
  // D82 a: an upgrade adds no units, and expansion failures do not stop it (a stuck upgrade is barred by `noUpgrade`).
  return spec.kind === "grow" && g !== undefined && g.upgrade !== true && (g.units < 1 || g.failed >= maxFails)
}

function shortGrowth(g: NonNullable<GoalSelectionSpec["growth"]>): string {
  const failed = g.failed > 0 ? ` (${g.failed} failed expansions)` : ""
  return `${g.role} short (${string.format("%.3g", g.have)}/${string.format("%.3g", g.need)}): cannot grow${failed}`
}

/** Evaluate ordering and blockers without touching live runtime state. */
export function selectGoals(specs: GoalSelectionSpec[], state: GoalSelectionState): GoalSelection {
  const waiting: string[] = []
  const pending: { spec: GoalSelectionSpec; index: number }[] = []
  for (let index = 0; index < specs.length; index++) {
    const spec = specs[index]
    if (growthBlocked(spec, state.growMaxFails)) waiting.push(shortGrowth(spec.growth!))
    else pending.push({ spec, index })
  }
  if (pending.length === 0 || state.planning) return { waiting, decisions: [], pending: pending.length }
  // B330 / D92: a goal restoring supply is urgent while no other restoring goal is active (one at a time, so a failing
  // one cannot fill the queue with concurrent builds). Urgent goals go first, then (B271) the robot hub's; stable.
  const urgent = (sp: GoalSelectionSpec): boolean => sp.restoresSupply === true && state.restoring !== true
  const rank = (sp: GoalSelectionSpec): number => (urgent(sp) ? 0 : sp.buildsRobots === true ? 1 : sp.foundSource === true ? 2 : 3)
  const rest = pending.filter((p) => rank(p.spec) === 3)
  const ranked = state.rankByLimit !== true ? rest : byLimit(rest, (p) => (p.spec.kind === "production" || p.spec.kind === "mall" || p.spec.kind === "grow") && p.spec.growth?.power !== true, (p) => p.spec.limits ?? 0)
  const ordered = [...pending.filter((p) => rank(p.spec) === 0), ...pending.filter((p) => rank(p.spec) === 1), ...pending.filter((p) => rank(p.spec) === 2), ...ranked]
  pending.length = 0
  for (const p of ordered) pending.push(p)

  let powerGrow = false
  let anyGrow = false
  let earlierProduction: number | undefined
  for (const { spec } of pending) {
    if (spec.kind === "grow") {
      anyGrow = true
      // P117: with power to spare it waits its turn like the rest, and nothing waits for it before it starts.
      if (spec.growth?.power && state.powerToSpare !== true) powerGrow = true
    }
    if (spec.kind === "production" && (earlierProduction === undefined || (spec.cluster ?? 1) < earlierProduction)) earlierProduction = spec.cluster ?? 1
  }

  const room = (state.running ?? 0) < (state.upgradeGoalsAtOnce ?? 0)
  const growing = state.active.grow === true && !(state.growMovesNothing === true && room)
  const decisions: GoalDecision[] = []
  for (const { spec, index } of pending) {
    if (state.active[spec.kind] && !urgent(spec) && !(spec.kind === "production" && (spec.feedsBuilding === true || spec.buildsRobots === true))) {
      decisions.push({ index, action: "skip" })
      continue
    }
    if (spec.heldBy !== undefined) {
      decisions.push({ index, action: "skip", waiting: `${spec.kind} waits: ${spec.heldBy}` })
      continue
    }
    if (spec.waitsFor !== undefined && spec.waitsFor.length > 0) {
      decisions.push({ index, action: "skip", waiting: `${spec.kind} waits for its machine-made buildings: ${spec.waitsFor.join(", ")}` })
      continue
    }
    const cluster = spec.cluster ?? 1
    if (spec.kind === "labs" && !state.built.power && !state.active.power && !state.powerNodeExists) {
      decisions.push({ index, action: "skip", waiting: "labs wait for power" })
      continue
    }
    if (cluster > 1 && (spec.kind === "labs" || spec.kind === "production") && !urgent(spec)) {
      const blocked: string[] = []
      // B277 (`acc6` seed 44444): with upkeep pending forever, labs #2 and #3 never started; research ran at what labs #1
      // could take (5/5/5 per minute for 3 game-hours). After `holdsExpired` only active goals hold them.
      const pendingHolds = state.holdsExpired !== true
      if (spec.kind === "labs" && (state.active.production || (pendingHolds && earlierProduction !== undefined && earlierProduction < cluster))) blocked.push("the previous cluster's production")
      if ((pendingHolds && anyGrow) || growing) blocked.push("growth of the built modules")
      if (blocked.length > 0) {
        decisions.push({ index, action: "skip", waiting: `${spec.kind} #${cluster} waits for ${blocked.join(", ")}` })
        continue
      }
    }
    // B60: a parallel provider for a power port must not plan while the steam block's growth is rerouting that same
    // port. Its merge target is the old route; planning into a half-rerouted layout fails with a misleading `no path`.
    if (spec.kind === "power" && (growing || state.growingPower)) {
      decisions.push({ index, action: "skip", waiting: "power waits for the steam block's growth" })
      continue
    }
    if (spec.kind === "production" || spec.kind === "grow" || spec.kind === "mall") {
      const blocked: string[] = []
      const fed = spec.kind === "production" && spec.feedsBuilding === true
      const restores = fed || urgent(spec)
      // B52: a growth reroutes the routes around its module; a goal still building (the mall's included) would keep
      // placing its old copy of a rerouted route. A growth waits for every other active goal.
      // B276 (`acc5` seed 44444, 9.4-12.5 h): not robot cells. Their goals place a roboport and poles, no routes, so they
      // leave no old copy of a rerouted route; up to `factory-roboport-goals` of them built back to back for 3 game-hours
      // and every growth (and the labs behind it) waited while 41 design nodes stayed unbuilt.
      const before: GoalKind[] = spec.kind === "production" ? ["power", "labs"] : spec.kind === "grow" ? ["power", "labs", "production", "mall", "repair", "temp", "radar"] : ["power", "labs", "production"]
      // P93 (B487): an upgrade swaps machines where they stand and moves no belt, so B52's reason does not hold for it.
      const beside = spec.growth?.upgrade === true && room
      if (!beside) for (const kind of before) {
        // B29: a power/fuel growth is the critical path out of a power-short production stall. An active production
        // building must not block it; `startGrow` still waits if its reroute would touch that production's route (B52).
        if (spec.kind === "grow" && spec.growth?.power === true && kind === "production") continue
        // B213 (m7-b208 seed 222): the robot cell's goal stalled for 7 game-hours waiting for a roboport item, and every
        // growth waited for it, so the second cluster's production waited for those growths: nothing was planned.
        if (spec.kind === "grow" && state.stalled?.[kind] === true) continue
        // B321 (b320 seed 3333, 5-6 h): nor does production that restores an unfed input (`feedsBuilding`). The iron mine
        // feeding the steel row ran dry; its replacement waited for the labs goal, whose medium poles waited for steel.
        if ((fed && state.stalled?.[kind] === true) || urgent(spec)) continue
        if (state.active[kind]) blocked.push(kind)
      }
      // B321: a pending steam growth or a growth turn does not hold such production either, nor a stalled active one
      // (b321r3333: the steam growth's medium poles waited for the same steel); one still placing does.
      if (spec.kind !== "grow" && ((powerGrow && !restores) || (state.growingPower && !((fed && state.stalled?.grow === true) || urgent(spec))))) blocked.push("the steam block's growth")
      // B288 (`b286` seed 44444, 12-16 h): 13 deferred production goals were retried one after another, so production
      // was always active and every growth waited for it (B52); the advanced-circuit row that capped blue science at
      // 5/min never grew. After `stall-ticks` of waiting growths get a turn.
      // B330 (Codex review): an urgent restoration takes this turn too, or a failing one retried on every pass would
      // keep growth waiting for good.
      if (spec.kind !== "grow" && !fed && anyGrow && state.growsStarved === true) blocked.push("the built modules' growth (its turn, B288)")
      if (blocked.length > 0) {
        decisions.push({ index, action: "skip", waiting: `${spec.kind} waits for ${blocked.join(", ")}` })
        continue
      }
      const missing = spec.techs.filter((tech) => !state.researched[tech])
      if (missing.length > 0) {
        decisions.push({ index, action: "skip", waiting: `${spec.kind} waits for research: ${missing.join(", ")}` })
        continue
      }
    }
    if (spec.kind === "grow" && powerGrow && !spec.growth?.power) {
      decisions.push({ index, action: "skip" })
      continue
    }
    decisions.push({ index, action: "start" })
  }
  return { waiting, decisions, pending: pending.length, growPending: anyGrow }
}
