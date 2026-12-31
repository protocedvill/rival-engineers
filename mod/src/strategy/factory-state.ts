import type { LuaEntity, LuaForce, LuaSurface } from "factorio:runtime"
import { getConfig } from "../config"
import type { Config } from "../config"
import type { FactionState } from "../jobs/types"
import * as LIB from "../modules/library"
import { prototypeFacts } from "../modules/prototype-facts"
import type { ModuleDef } from "../modules/types"
import type { EntitySpec } from "../planner/build-list"
import type * as GROW from "../planner/grow"
import type * as LIFT from "./lifted"
import type { Rect, Vec } from "../planner/grid"
import type { LayoutState } from "../planner/layout"
import type * as IDS from "../shared/ids"
import type { ReconcileState } from "./reconcile"
import type { RetireRecord } from "./retire"
import type * as CS from "./constraints"
import type * as FR from "./failure-rules"
import type * as NF from "./node-facts"
import * as LG from "../planner/logical"
import type { LogicalGraph, LogicalNode } from "../planner/logical"
import * as RT from "../planner/runtime"
import type { MeterState } from "./measure"
import type { Placed } from "./placed"
import type * as UP from "./upgrade-parts"
import * as DS from "./design"
import type { DesignEdge, DesignNode, GoalKind, GoalSpec, ModuleKind } from "./design"
import * as GLC from "./goal-lifecycle"
import type { GoalStatus } from "./goal-lifecycle"
import * as EX from "./explore"
import type * as GR from "./growth-room"
import type { LatePoleState } from "./late-pole"
import type { AdoptionIntent } from "./adoption-intent"
import { latePoleFlowing } from "./late-pole"
import { giveUpGrowth } from "./give-up"

// What a goal and a faction's factory are (the types), and the small questions every other part asks of them: is a plan
// running, what is built, end this goal.

/** A design node a goal builds, as plain data (the module is regenerated from generator + params). */
export interface GoalNode {
  role: string
  /** Graph node id = module instance id. */
  id: IDS.ModuleId
  kind: DesignNode["kind"]
  generator: ModuleKind
  params: Record<string, unknown>
  item: string
  need: number
  capacity: number
  inputs: DesignNode["inputs"]
  powerW: number
  /** Route-reassignment provider: the planner must choose an independent site. */
  newSite?: boolean
  feedsNext?: DesignNode["feedsNext"]
  /** D69: facts the design minted with the role (`node-facts.ts`). */
  homeCluster?: number
  family?: string
  serves?: NF.Serves
  /** M7d.6: a generated-mall stock row (`design.ts` `buildStock`). */
  generatedStock?: boolean
  crew?: number
}

export interface FactoryGoal {
  /** B249: times this goal's finished plan was discarded because the layout changed while it planned. */
  staleDiscards?: number
  /** B300: a priority build (`priority-builds.ts`): its jobs go first. */
  priority?: boolean
  id: IDS.GoalId
  kind: GoalKind
  status: GoalStatus
  /**
   * B597: what ended its last plan or build, where the exploration decides by it: a module's poles found no way to the base's
   * (`no-pole-path`), or it gave up its place because the crew can no longer make the better pole (`late-pole`, B325).
   */
  cause?: "no-pole-path" | "late-pole"
  nodes: GoalNode[]
  edges: DesignEdge[]
  techs: string[]
  /** Planner entry of the current attempt. */
  plan?: string
  attempts: number
  /** Region radius of the current attempt (grows on failure). */
  radius: number
  createdTick: number
  plannedTick?: number
  builtTick?: number
  reason?: string
  /** Place jobs done so far (progress), and rounds of re-planning jobs for leftover ghosts. */
  placed: number
  /** M7c: the last tick `placed` went up (or the goal was planned): a building goal with none for `stall-ticks` is stalled. */
  progressTick?: number
  /** P131: the last tick one of its jobs was done, or it had its turn (`jobs/neglected.ts`). */
  workedTick?: number
  /** B373: the plan build's clear and pre-placed pole jobs done at the last look (finishing more is progress too). */
  prepDone?: number
  rounds: number
  lastRound?: number
  /** Clear jobs for trees/rocks found under leftover ghosts, by obstacle position. */
  clearing?: Record<string, IDS.JobId>
  /**
   * M7c.9: leftover ghosts lifted off a tree or rock they cover (a ghost's selection wins over the tree's, so the crew
   * can't mine it: seed 11's pumpjack ghost over tree-08-brown, 10 rounds). Each comes back once its clear job ends.
   */
  lifted?: LIFT.LiftedGhost[]
  /** Growth goals: the node and units, and their own build (pick up moved entities, then build the new ones). */
  growth?: { node: string; units: number }
  /** A growth or repair build: `poles` (D71 b) stages compatible replacements before the entities in `breakAfter` are picked up. */
  growBuild?: { phase: "poles" | "clear" | "place" | "done"; clearJobs: IDS.JobId[]; add: EntitySpec[]; ghosts: LuaEntity[]; placeJobs: IDS.JobId[]; obstacles?: boolean; poleJobs?: IDS.JobId[]; poleWait?: RT.PoleWait; breakAfter?: LuaEntity[]; priority?: number; /** B614: its line is cut (a switch, or a repair of single pieces): its belts and pipes go ahead of other building. */ cut?: boolean; /** B625. */ takenOver?: RT.TakenOver[]; /** B596: what its module counted for before a growth raised it. */ before?: LogicalNode["capacity"]; failed?: string[]; failedSpecs?: EntitySpec[]; retryAt?: number; cleared?: number; polesDone?: number; upgrade?: { prev: ModuleDef; swaps: GROW.UpgradeSwap[]; restoring?: boolean } }
  /** Conflict repairs (M5a.2): reroutes and relocations so far, and a reroute waiting for its pick-ups. */
  repairs?: number
  /** D36: given up because undergrounds were worth researching first (planned again after it). */
  deferred?: boolean
  rework?: { clearJobs: IDS.JobId[]; add: EntitySpec[]; obstacles?: boolean }
  /** B330 / D92: started to restore a lost or running-out supply (`GH.restoringEdges`); one at a time is urgent. */
  restores?: boolean
  /** P95: how far it held science back when it started, 0-1. */
  limits?: number
  /** P80: a restoring goal waits for a route of this one: its jobs go ahead of other builds. */
  hurried?: boolean
  /** P80: deferred only because another goal is still building a route it needs (B316): not a failure. */
  busyWait?: boolean
  /** B481: the last failed plan attempt, to see one that repeats it. */
  lastFail?: FR.FailedAttempt
  /** B20: leftover-ghost rounds in a row that placed nothing, and the leftover count of the last round. */
  stuck?: number
  lastLeft?: number
  /** D62: a radar outpost goal: where its radar goes, on which arm, and the strip the crew explores to get there. */
  site?: { x: number; y: number; arm: number; step: number; strip: Rect; /** D89: a diagonal arm's squares (`strip` bounds them). */ strips?: Rect[] }
  /** M7d.5: a roboport goal plans within `window` tiles of this point, as near `aim` as it can (default: the point; P134). */
  anchor?: { x: number; y: number; window: number; aim?: { x: number; y: number } }
}

export type GrowRun = GROW.GrowthRun & { spec: GoalSpec; revision: number; resuming?: true; priority?: boolean; restores?: boolean }

export interface FactoryState extends LatePoleState {
  faction: string
  /** B53: goal kinds whose last goal failed for want of a site, and the tick they may plan again. */
  siteRetry?: Partial<Record<GoalKind, number>>
  terrain: string
  center: Vec
  layout: LayoutState
  graph: LogicalGraph
  /**
   * P74 (c): the steam fuel reserve: own belt tiles and chests holding fuel, registered as last-resort supply points while
   * a dead steam block's refuel jobs have no other source (`strategy/fuel-reserve.ts`). Undefined: none.
   */
  fuelReserve?: LuaEntity[]
  stage: number
  goals: FactoryGoal[]
  /** Last failed in-place growth plan by layout node, for diagnostics and the growth overlay. */
  growthDiagnostics?: Record<string, { tick: number; reason: string; units: number }>
  /** B98: node → the node still being built that its last growth plan had to wait for (B52); no replan until it is built. */
  growWaits?: Record<string, string>
  /**
   * B648: the growths whose belts are being planned over several ticks, by node, each on the layout of `revision`.
   * `resuming`: `startGrow` is asked for it by `resumeGrowths`. `priority`, `restores`: B571.
   */
  growRuns?: Record<string, GrowRun | undefined>
  /** B443: roles of built modules that ran dry without a fuel belt while a starved module needs them (`ST.feedAsks`). */
  fuelAsk?: Record<string, boolean>
  /** B447: the same for other inputs: role → items it has no belt for (`ST.feedAsks`). */
  feedAsk?: Record<string, Record<string, boolean>>
  /** B152: the one-time adoption of planned pole ghosts in a save made before the stamp fix (kept for old saves). */
  poleAdoptDone?: boolean
  /** B158: version of the one-time planned-pole adoption (2: also repairs saves whose old flag is already set). */
  poleAdoptVersion?: number
  nextGoal: number
  /** B571: units each built provider was found able to grow by in place, by node (`growth-room.ts`), and whose turn it is to be checked again. */
  growRoom?: Record<string, GR.GrowRoom>
  growRoomNext?: number
  /** P149: items/s more each built provider would make once upgraded in place, by node; none it can be upgraded to: absent. */
  upgradeRoom?: Record<string, number>
  /** Last design (summary for telemetry and stall reports). */
  /** `short` (B470): roles the design wants to grow, i.e. it needs more of them than their capacity. */
  design?: { unplanned?: number; cluster1Share?: number; short?: Record<string, boolean>; stage: number; nodes: number; edges: number; electricW: number; techs: string[]; errors: string[]; overflow: Record<string, string>; clusters: number; missing: number; grow: number }
  /** Why no goal is being worked on right now. */
  waiting: string[]
  jobKeys: Record<string, number>
  /** B82: keys whose job failed, with the tick (jobs/keys.ts). */
  failedKeys?: Record<string, number>
  research: { current?: string; reason?: string; /** B597: it unblocks a goal of the factory, not only the research goal. */ unblocks?: boolean; started: Record<string, string>; stuck?: { tech: string; progress: number; tick: number } }
  /** Automated science check: research units done since hand-feeding stopped, and what was left in the labs then. */
  verify?: { tick: number; leftover: number; units: number; tech?: string; progress: number; made: number }
  progressSteps: number
  progressTick: number
  /** Plans adopted so far (a long plan that finishes is progress; see `checkStall`). */
  adoptions?: number
  /** The plan entries an overdue stall waits for (`GLC.stallDecision`); cleared on progress. */
  stallHold?: string[]
  lastUpkeep: number
  /**
   * A plan adoption that has begun but not committed (the goal is not yet `building`). Persisted so a Lua error
   * part-way is detected on the next tick and the idempotent adoption resumes; cleared at the commit point.
   */
  adoption?: AdoptionIntent
  /**
   * D36: the technology that unlocks undergrounds is a prerequisite of production and mall goals, researched with
   * hand-fed packs like the other unblocking techs: a plan with undergrounds was at least `logistics-underground-min-saving`
   * tiles shorter, or (no plan at all without them) a goal failed every attempt without them.
   */
  needUndergrounds?: string
  /** B19: the technology that unlocks splitters, once sharing providers is worth researching it first. */
  needSplitters?: string
  /** m7-b222: items the bootstrap found no source for, with the largest demand seen (each gets a stock row). */
  unsourced?: Record<string, number>
  /**
   * B326 (D91): recipes the crew hand-crafted at least `BUILD_STOCK_HAND_MIN` times, with their hand-craft rate (crafts
   * a second over the game so far) when they crossed it. Never shrinks, so the generated stock it opens stays put.
   */
  handMade?: Record<string, number>
  /** P87: how many of each building were placed (`placed.ts`). */
  placed?: Record<string, Placed>
  /** P87: in-place upgrades waiting for their parts, by node (`upgrade-parts.ts`). */
  upgradeWaits?: Record<string, UP.UpgradeWait>
  /** P112: the most of each item the open jobs have asked for at once (`mall-stock.ts`). */
  itemPeaks?: Record<string, number>
  /** D36 comparisons so far (telemetry): goal, attempt, decision and one line per alternative. */
  compares?: { goal: string; tick: number; research: boolean; why: string[] }[]
  /** D38: temporary factory cells built so far per product (never rebuilt once retired), and retired cells. */
  temp?: { built: Record<string, number>; retired: number }
  /**
   * M6 (SPEC §3): science packs made and consumed (force item statistics, cumulative) once per game minute, for the
   * sustained-throughput check and the scorecard; `best` = the best window so far (each pack's rate / its target, min).
   */
  science?: { samples: { tick: number; made: Record<string, number>; used: Record<string, number> }[]; best: number; bestTick?: number; rates?: Record<string, number>; /** B444: `used` counts research units. */ byUnits?: boolean }
  /** M6: the final stage is built and the research goal done: no planner progress is expected (not a stall). */
  idle?: boolean
  /** D69: what failed plans and growths taught the design (no tap, short providers, no merge, ...; `constraints.ts`). */
  constraints?: CS.ConstraintStore
  /** P36 (a, proposed): steam-block fuel producers replaced because their ore ran low (telemetry). */
  fuelRelocations?: number
  /** D55/P36: roles whose old module is being deconstructed, with the clear jobs a replacement goal waits for. */
  relocation?: Record<string, IDS.JobId[]>
  /** D57 (c): ore patches (`patchKey`) a mine found no room on, with the terrain stamp then; skipped until it changes. */
  deadPatches?: Record<string, string>
  /** M7d.5: crude wells whose pumpjack field had no pole path; `fieldModule` skips them for later providers. */
  badWells?: Record<string, boolean>
  /** B63 diagnostics: orphan claim tiles seen (`orphanEvents` = plans rejected for them), and the last log tick. */
  orphanClaims?: number
  orphanEvents?: number
  orphanLogTick?: number
  /**
   * D76: providers being retired. Their consumers get a replacement (a parallel role of the same family) and the old
   * provider keeps producing until that replacement is built or its drills run dry.
   */
  retiring?: Record<string, RetireRecord>
  /** B574: what mines took over from the retired mines they replaced. */
  takeovers?: import("./retire").Takeover[]
  /** P94: the last readings of what holds science back (`strategy/bottleneck.ts`). */
  limits?: import("./bottleneck").LimitReading[]
  /**
   * B330 / D92: consumer ports (`role.port`) whose feeding provider was relocated or retired (`fuel.ts` `relocate`), with
   * the tick. A port with no feed counts as a lost supply only if it is here (`GH.restoringEdges`).
   */
  lostFeeds?: Record<string, number>
  /**
   * B233 (bug 4): built providers relocated because their output lane was sealed, by role, with the consumer role whose
   * route was sealed: the design plans the replacement in that consumer's goal. Dropped once the replacement is built.
   */
  coPlan?: Record<string, string>
  /** M5b: measurement state (machines per node, counter ring, edge probes) and the reconciler's state. */
  meter?: MeterState
  reconciler?: ReconcileState
  /** B253: reconciler reroutes deferred because a plan or build was in progress (remedy key -> tick); new plans wait. */
  rerouteWaits?: Record<string, number>
  /**
   * B291: built modules with a walled-in lane while the goal that must finish before they move still builds: by role for
   * an output, by `role.port` for an input (B577) → that goal and the tick the hold began. A goal that needs the lane waits
   * instead of failing plan after plan.
   */
  sealHolds?: Record<string, { goal: string; tick: number }>
  /** Construction robots in the hub's network when the crew last checked it (`strategy/robots.ts`); none: no second roboport (P133). */
  networkRobots?: number
  /** B256: relocations per role by the sealed-port safety net (`fuel.ts` `relocateNoFeed`). */
  noFeedMoves?: Record<string, number>
  /**
   * D62: a search for ore past the home zone. `kind` goals wait while an outpost is built (`outpost`) and its radar's
   * nearby square is charted (`scan`), then plan again (`retry`); a plan of that kind ends the search.
   */
  explore?: { resource: string; kind: GoalKind; since: number; phase: "outpost" | "scan" | "retry"; goal?: string; radar?: Vec; scanUntil?: number; outposts: number; /** B465: the last modules logged as waiting for the resource. */ unsourced?: string; /** B521: whether the design still asks for a new source of it. */ wanted?: boolean; need?: "required" | "extra capacity"; generating?: boolean; generatingRadius?: number; ahead?: boolean; prep?: EX.OutpostPrep }
  /** P110: every item's whole demand at the last stage, and what it was computed for (`ST.horizon`). */
  finalTotals?: { key: string; rates?: Record<string, number> }
  /** P71 (a): the tick of the next explore-ahead check. */
  aheadNext?: number
  /**
   * D62: the next arm (N, E, S, W round robin; D89: then NE, SE, SW, NW), the outposts built per arm, and their explored strips. M7c.8: `cut`
   * marks arms whose outpost found no pole path from the base (skipped from then on).
   */
  arms?: { next: number; steps: number[]; strips: Rect[]; outposts: Vec[]; cut?: boolean[] }
  /** P43 (a): chunks the faction's radars scanned (sector scans, and powered outposts' nearby squares), by `tkey`. */
  radarChunks?: Record<number, boolean>
  /**
   * M7c: ore left under each built mine's drills (by role, refreshed by the ore check every game-minute) and the fewest
   * minutes of it at full output that still let new consumers tap it.
   */
  oreLeft?: Record<string, { amount: number; minMinutes: number; fullDrain?: number }>
}

/** The only legal status mutation boundary for an existing goal. Constructors set their initial status directly. */
export function transitionGoal(g: FactoryGoal, to: GoalStatus): void {
  g.status = GLC.nextGoalStatus(g.status, to, g.id)
}

declare global {
  interface RivalEngineersStorage {
    factories?: Record<string, FactoryState>
  }
}

/** Leftover ghosts get new place jobs at most this often (their jobs failed or were dropped). */
export const BUILD_ROUND_TICKS = 1800

/**
 * The `factory-entities` pairs. With `force`: B205 (user, in-session 2026-11-12: "use medium poles everywhere once
 * researched"): once the `late-pole` (default medium-electric-pole) recipe is enabled it is the `pole` of new modules
 * and pole lines, and `researched-pole` names it (machines make it; the small pole needs wood from trees).
 */
export function parsePairs(value: string, force?: LuaForce, f?: FactoryState, faction?: FactionState): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of string.gmatch(value, "([^=,;%s]+)%s*=%s*([^,;%s]+)")) out[k] = v
  const late = out["late-pole"] ?? "medium-electric-pole"
  const lateRecipe = prototypeFacts.recipeForItem(late) ?? late
  // B228 (user, in-session 2026-11-17: "medium once steel flows"): its machine-only materials need a built producer;
  // B236: one the crew takes from.
  const latePoleMaterials = (force: LuaForce, recipe: string, f: FactoryState): boolean => {
    const hand = prototypeFacts.handCategories?.() ?? { crafting: true }
    // B236: a source the crew takes from (a built stock row), not any module making it.
    const made = DS.crewSourced(LG.nodesOf(f.graph))
    const ingredients = (prototypeFacts.recipe(recipe)?.ingredients ?? []).filter((i) => i.fluid !== true).map((i) => i.name)
    return DS.latePoleSourced(
      ingredients,
      (item) => {
        const rn = prototypeFacts.recipeForItem(item)
        const r = rn !== undefined ? prototypeFacts.recipe(rn) : undefined
        return r !== undefined && hand[r.category] === true && force.recipes[rn!]?.enabled === true
      },
      (item) => made[item] === true,
    )
  }
  // B275: and only once the crew can take enough of the materials no hand-craft makes (steel).
  const flowing = (force: LuaForce, f: FactoryState): boolean => {
    const hand = prototypeFacts.handCategories?.() ?? { crafting: true }
    const machineOnly: { item: string; amount: number }[] = []
    for (const i of prototypeFacts.recipe(lateRecipe)?.ingredients ?? []) {
      if (i.fluid === true) continue
      const rn = prototypeFacts.recipeForItem(i.name)
      const r = rn !== undefined ? prototypeFacts.recipe(rn) : undefined
      if (r === undefined || hand[r.category] !== true || force.recipes[rn!]?.enabled !== true) machineOnly.push({ item: i.name, amount: i.amount })
    }
    return latePoleFlowing(f, faction, force, machineOnly, getConfig().supplyMinTake, game.tick, getConfig().stallTicks)
  }
  if (force !== undefined && late !== "" && force.recipes[lateRecipe]?.enabled === true && (f === undefined || (latePoleMaterials(force, lateRecipe, f) && flowing(force, f)))) {
    out.pole = late
    out["researched-pole"] = late
  }
  return out
}

export function getFactory(name: string): FactoryState | undefined {
  return storage.factories?.[name]
}

export function factories(): Record<string, FactoryState> {
  storage.factories ??= {}
  return storage.factories
}

export interface Ctx {
  faction: FactionState
  f: FactoryState
  config: Config
  force: LuaForce
  surface: LuaSurface
  tick: number
  entities: Record<string, string>
  waiting: string[]
}

export function researchedTechs(force: LuaForce): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const [name, t] of pairs(force.technologies)) if (t.researched) out[name as string] = true
  return out
}

export function makeModule(this: void, gen: ModuleKind, params: Record<string, unknown>): ModuleDef {
  if (gen === "curated") return LIB.curatedModule(params.id as string)
  return LIB.generatedModule(gen, params)
}

export function policyFor(config: Config) {
  return RT.growthPolicy(config)
}

export function activeGoal(f: FactoryState, kind: GoalKind): FactoryGoal | undefined {
  for (const g of f.goals) if (g.kind === kind && (g.status === "planning" || g.status === "building")) return g
  return undefined
}

export function planning(f: FactoryState): FactoryGoal | undefined {
  for (const g of f.goals) if (g.status === "planning") return g
  return undefined
}

/**
 * Whether a plan is under way, a goal's or a growth's (B648): what it is planned on must not change. B650: a growth has the
 * planner to itself for a game-minute of work, the time a plan counts as slow after; then goals go first and it uses the
 * time they leave (`grow648` seed 1212121: a growth that found no way kept every goal waiting for 35 game-min).
 */
export function plannerBusy(f: FactoryState): boolean {
  return planning(f) !== undefined || growthTurn(f) !== undefined
}

export function growthTurn(f: FactoryState): GrowRun | undefined {
  const turn = getConfig().plannerWorkPerTick * RT.SLOW_PLAN_TICKS
  for (const node of Object.keys(f.growRuns ?? {}).sort()) if (f.growRuns![node]!.work < turn) return f.growRuns![node]
  return undefined
}

function lastOf(f: FactoryState, kind: GoalKind): FactoryGoal | undefined {
  let out: FactoryGoal | undefined
  for (const g of f.goals) if (g.kind === kind) out = g
  return out
}

/** Built already (or being built): power, labs. A kind's goal may start once the previous kinds are built. */
export function built(f: FactoryState, kind: GoalKind): boolean {
  const g = lastOf(f, kind)
  return g !== undefined && g.status === "done"
}

/** B338: a rolled-back upgrade's restore is over: the module is built again (old definition) and the goal fails. */
export function endRestore(ctx: Ctx, g: FactoryGoal, how: string): void {
  const b = g.growBuild!
  b.upgrade = undefined
  b.retryAt = undefined
  giveUpGrowth(ctx, g, (x) => transitionGoal(x, "failed"), "upgrade")
  log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} upgrade rollback ${how} (B338)`)
}

export function roleToId(f: FactoryState, g: FactoryGoal, role: string): IDS.ModuleId | undefined {
  for (const n of g.nodes) if (n.role === role) return n.id
  return LG.nodeByRole(f.graph, role)?.id
}

export function nodeByRoleIn(f: FactoryState, role: string) {
  return LG.nodeByRole(f.graph, role)
}

/** The technology that unlocks a belt tier's underground (`what` = "underground") or splitter, if not researched yet. */
export function unresearchedTech(ctx: Ctx, what: "underground" | "splitter"): string | undefined {
  const entity = RT.tiers()[0]?.[what]
  if (entity === undefined) return undefined
  const tech = prototypeFacts.unlockedBy(prototypeFacts.recipeForItem(entity) ?? entity)
  return tech !== undefined && !ctx.force.technologies[tech]?.researched ? tech : undefined
}

/** Undergrounds only once they can be crafted (`logistics`): 1 (none) before. */
export function maxUndergroundNow(ctx: Ctx): number | undefined {
  return RT.canTunnel(ctx.force) ? undefined : 1
}

/**
 * B20: counts leftover-ghost rounds that placed nothing; true (and a BUILD STUCK log line) once `build-stuck-rounds` are
 * reached (0 = never escalate).
 */
export function stuckRound(ctx: Ctx, g: FactoryGoal, left: number): boolean {
  const r = DS.stuckRounds(g.stuck, g.lastLeft, left, ctx.config.buildStuckRounds)
  g.stuck = r.stuck
  g.lastLeft = left
  if (!r.escalate) return false
  log(`[rival-engineers] faction ${ctx.faction.name}: BUILD STUCK goal ${g.id} (${g.kind}): ${ctx.config.buildStuckRounds} rounds placed nothing: ${g.reason}`)
  return true
}

export function isFuel(this: void, item: string): boolean {
  return prototypeFacts.fuelValue(item) > 0
}
