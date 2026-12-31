// Factory goal scheduling policy. Pure: no Factorio globals, storage, entities, jobs, planner calls or logging.
//
// Keep this module boring. goals.ts translates the live game into this snapshot, then executes the returned
// decisions. That makes the ordering rules replayable in T1 without pretending Factorio objects can be serialized.
//
// P137 (user, in-session 2026-12-28: "Yeah the goal order looks good"; exceptions audit 7): three rules, no exceptions.
//   1. Order (`rankOf`): lost supply restored (one at a time), power while it is short, priority builds (robots) with all that
//      feeds them, growth of what runs flat out, what sets off research that others wait for (B652), the rest by stage.
//   2. What cannot run side by side (`clashes`). Belts and ground are not judged here: a growth checks the very pieces other
//      builds are placing (B52, B479 in `startGrow`), and a plan that meets a route under construction waits for it (B316).
//   3. A stalled build (`goalStalled`) holds nobody: `busy` leaves it out.
// What a goal needs first (`needs`: research, the first power plant, a supplier's growth, machine-made parts) is no order.

import { byLimit } from "./bottleneck"
import type { GoalKind } from "./design"

/** What runs one at a time: each kind of goal, and upgrades apart from the growths that move belts. */
export type Lane = GoalKind | "upgrade"

export interface GoalSelectionSpec {
  kind: GoalKind
  cluster?: number
  techs: string[]
  growth?: { role: string; have: number; need: number; units: number; power: boolean; failed: number; upgrade?: boolean; flatOut?: boolean }
  /**
   * B330 / D92 (user, 2026-12-05: "restore supply first"): the goal restores a built module's input fed only by retiring
   * providers or by nothing (`restoresSupplyAll`), or is upstream of one on its chain, or such a goal waits for this growth.
   */
  restoresSupply?: boolean
  /** Its first four rows, for the goal probe only: the selection never reads it (B528, P89, P91: which row waited). */
  roles?: string[]
  /** B291, P122: what must happen before it can be planned: a sealed output that moves, a supplier that grows. */
  heldBy?: string
  /** B185: stock rows (roles) that must be built before this goal starts (a solar field's machine-made buildings). */
  waitsFor?: string[]
  /** B271: a priority build that can start (`priorityGoals`), or what one waits for. */
  priority?: boolean
  /** B652: once built it sets off research that other goals wait for (`unlockingGoals`). */
  unlocks?: boolean
  /** P94: how far it holds science back, 0-1 (`limitScores`). */
  limits?: number
}

export interface GoalSelectionState {
  /** What is being built, but for what is stalled (nothing placed for `stallTicks`). */
  busy: Partial<Record<Lane, boolean>>
  planning: boolean
  /** The first power plant: not planned yet, or not finished yet. */
  noPower?: boolean
  firstPower?: boolean
  /** P105: power is short (`powerShort`). */
  powerShort: boolean
  /** The growth under way enlarges a power plant or its fuel. */
  growingPower: boolean
  researched: Record<string, boolean>
  growMaxFails: number
  /** B330 / D92: an active goal was started to restore supply (`FactoryGoal.restores`); only one at a time is urgent. */
  restoring?: boolean
}

export interface GoalDecision {
  index: number
  /** A start is attempted by the runtime adapter. A grow attempt may still fail and allow later decisions. */
  action: "start" | "skip"
  /** User-facing causal explanation for a skip. Silent: another of its kind is being built. */
  waiting?: string
}

export interface GoalSelection {
  /** Blocked-growth explanations are always reported, even if another goal starts. */
  waiting: string[]
  /** Decisions in rank order. The adapter stops after the first successfully started goal. */
  decisions: GoalDecision[]
  pending: number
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

const RANKS = 6

/** Rule 1: 0 first. */
function rankOf(spec: GoalSelectionSpec, state: GoalSelectionState): number {
  if (spec.restoresSupply === true && state.restoring !== true) return 0
  if (state.powerShort && (spec.kind === "power" || spec.growth?.power === true)) return 1
  if (spec.priority === true) return 2
  if (spec.growth?.flatOut === true) return 3
  return spec.unlocks === true ? 4 : 5
}

/** The pending goals by rank, then stage (a growth's is the first), then what holds science back most (P94). */
function inOrder<T extends { spec: GoalSelectionSpec }>(pending: T[], state: GoalSelectionState): T[] {
  const out: T[] = []
  for (let rank = 0; rank < RANKS; rank++) {
    const here = pending.filter((p) => rankOf(p.spec, state) === rank)
    const stages: number[] = []
    for (const p of here) if (stages.indexOf(p.spec.cluster ?? 1) < 0) stages.push(p.spec.cluster ?? 1)
    stages.sort((a, b) => a - b)
    for (const stage of stages) {
      const group = here.filter((p) => (p.spec.cluster ?? 1) === stage)
      out.push(...byLimit(group, (p) => p.spec.kind !== "power" && p.spec.kind !== "labs", (p) => p.spec.limits ?? 0))
    }
  }
  return out
}

/** Rule 2: what is being built that `spec` cannot run beside. */
function clashes(spec: GoalSelectionSpec, rank: number, state: GoalSelectionState): string[] {
  const out: string[] = []
  const lane: Lane = spec.growth?.upgrade === true ? "upgrade" : spec.kind
  // One of each at a time; lost supply and priority builds start beside those of their kind.
  if (state.busy[lane] === true && rank !== 0 && spec.priority !== true) out.push(lane)
  // B60: a new plant joins the very belts a plant's growth is laying again, and the other way round.
  if (spec.kind === "power" && state.busy.grow === true && state.growingPower) out.push("the power plant's growth")
  if (spec.growth?.power === true && spec.growth.upgrade !== true && state.busy.power === true) out.push("power")
  return out
}

/** What must be there before `spec` can start at all. */
function needs(spec: GoalSelectionSpec, state: GoalSelectionState): string | undefined {
  if (spec.heldBy !== undefined) return `${spec.kind} waits: ${spec.heldBy}`
  if (spec.waitsFor !== undefined && spec.waitsFor.length > 0) return `${spec.kind} waits for its machine-made buildings: ${spec.waitsFor.join(", ")}`
  if (spec.kind === "labs" && state.noPower === true) return "labs wait for power"
  if (spec.kind !== "power" && spec.kind !== "labs" && spec.growth === undefined && state.firstPower === true && state.busy.power === true) return `${spec.kind} waits for the first power plant`
  const missing = spec.kind === "power" || spec.kind === "labs" ? [] : spec.techs.filter((tech) => !state.researched[tech])
  return missing.length > 0 ? `${spec.kind} waits for research: ${missing.join(", ")}` : undefined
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
  if (state.planning) return { waiting, decisions: [], pending: pending.length }
  const decisions: GoalDecision[] = []
  for (const { spec, index } of inOrder(pending, state)) {
    const why = needs(spec, state)
    const beside = why === undefined ? clashes(spec, rankOf(spec, state), state) : []
    if (why === undefined && beside.length === 0) decisions.push({ index, action: "start" })
    else if (why !== undefined) decisions.push({ index, action: "skip", waiting: why })
    else decisions.push({ index, action: "skip", waiting: beside[0] === spec.kind || beside[0] === "upgrade" ? undefined : `${spec.kind} waits for ${beside.join(", ")}` })
  }
  return { waiting, decisions, pending: pending.length }
}
