import { LuaEntity, LuaForce, LuaSurface } from "factorio:runtime"
import { keyTaken } from "../jobs/keys"
import { Config, getConfig } from "../config"
import { failJob, getJob } from "../jobs/board"
import { resetMember } from "../jobs/crew"
import * as JF from "../jobs/faction"
import { FactionState } from "../jobs/types"
import * as LIB from "../modules/library"
import { prototypeFacts } from "../modules/prototype-facts"
import { ModuleDef } from "../modules/types"
import type { BuildParts, EntitySpec } from "../planner/build-list"
import * as BL from "../planner/build-list"
import * as GROW from "../planner/grow"
import { destroyEntity, markDirty, newTerrain, scanChunk, terrainView } from "../planner/terrain"
import * as LIFT from "./lifted"
import { DX, DY, keyX, keyY, Rect, tkey, Vec } from "../planner/grid"
import * as LO from "../planner/layout"
import type { LayoutState, PlacedModule } from "../planner/layout"
import { preparePlanDelta } from "../planner/plan-delta"
import type { PlanDelta } from "../planner/plan-delta"
import { recordDiagnostic } from "../diagnostic-events"
import * as IDS from "../shared/ids"
import { abandonParts, applyDiff, checkBuild, cloggedBelts, obstaclesFor, oldPieces, portSnapshot, routeCheck } from "../planner/conflicts"
import type { BuildCheck } from "../planner/conflicts"
import { planReroute } from "../planner/reroute"
import * as RI from "../planner/riders"
import { CompareOptions, CompareResult, ConnectionRequest, logisticsFirst, ModuleRequest, overlongSegment, PlanEvidence, PlanRequest, portFedByOther } from "../planner/plan"
import * as PW from "../planner/power"
import * as BP from "./built-poles"
import { claimOreField, claimOwner, foreignEntitiesOn } from "../world/claims"
import { researchGoal } from "./research-queue"
import { BAD_SHARE, BUSY_SHARE, MIN_ACTIVE, newReconcileState, reconcile, ReconcileParams, ReconcileState, recordRemedy, Remedy } from "./reconcile"
import type { RemedyKind } from "./reconcile"
import * as WK from "../work"
import { evictSites, isSitePart, resyncReserved } from "./evict"
import * as FU from "./fuel"
import type { RetireRecord } from "./retire"
import * as CS from "./constraints"
import * as FR from "./failure-rules"
import * as NF from "./node-facts"
import * as LF from "./lab-feed"
import { mark } from "./milestone"
import * as OIL from "./oil"
import * as Arms from "./arms"
import type { PlanFailure } from "../shared/plan-failure"
import * as OR from "../planner/orphans"
import * as LG from "../planner/logical"
import type { LogicalGraph, LogicalEdge, LogicalNode } from "../planner/logical"
import * as RT from "../planner/runtime"
import * as ST from "./stage"
import * as MS from "./measure"
import type { MeterState } from "./measure"
import * as DS from "./design"
import type { Design, DesignContext, ModuleKind, DesignEdge, DesignNode, GoalKind, GoalSpec } from "./design"
import { GoalSelectionSpec, GoalSelectionState, selectGoals } from "./goal-selection"
import * as GLC from "./goal-lifecycle"
import type { GoalStatus } from "./goal-lifecycle"
import * as REL from "./relocation"
import * as AR from "./adoption-runtime"
import * as EX from "./explore"
import * as GH from "./goal-holds"
import * as GR from "./growth-room"
import type { LatePoleState } from "./late-pole"
import { cache as registerCache } from "../cache-registry"
import { present } from "../shared/present"
export type { GoalStatus } from "./goal-lifecycle"

// The M5 strategy layer (SPEC §5.5, §5.8): takes over from the burner bootstrap once the first-electricity materials
// are gathered, and drives the faction toward staged science targets (D27) with the recipe-graph planner.
//
// Each think (every `brain-interval-ticks`, after the bootstrap brain):
//  1. Design: solve the current stage target (labs consuming N packs/min) down to raw resources and select and size
//     modules (design.ts); diff against the faction's logical graph (goal diff); group what is missing into build
//     goals in order: power (steam block and its fuel), labs, production, growth of existing modules.
//  2. Goals: one goal is planned at a time (on top of the faction's layout, so the base stays compact and later plans
//     see earlier ones); any number build at once. A goal waits for the technologies its modules need. A plan places
//     and routes with the M4 machinery, joins every consumer to the steam block with small poles, and is built by the
//     crew through the Job Board (clear jobs, then ghosts and place jobs; burners get a first load of fuel).
//  3. Research (§5.5): techs that unblock goals first, then the research goal; packs are hand-crafted and put into the
//     labs until the pack is automated (`factory-hand-feed-labs`).
//  4. Upkeep: burners the crew must keep fuelled (module `upkeep.fuel`, e.g. the steam block's burner coal drills).
//  5. Milestones, and stall recovery once the bootstrap brain is done (no progress for `stall-ticks`).
//
// Material supply: the bootstrap brain stays the faction's economy. Its demand loop (H4) sees the materials of every
// active job, the factory's place jobs included, and collects, hand-crafts or hand-mines them. The curated mall
// (a later stage goal) feeds that loop from its output chests once built; see docs/reports/M5-report.md.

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
}

export interface FactoryGoal {
  /** B249: times this goal's finished plan was discarded because the layout changed while it planned. */
  staleDiscards?: number
  /** B300: a priority build (`priority-builds.ts`): its jobs go first. */
  priority?: boolean
  id: IDS.GoalId
  kind: GoalKind
  status: GoalStatus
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
  growBuild?: { phase: "poles" | "clear" | "place" | "done"; clearJobs: IDS.JobId[]; add: EntitySpec[]; ghosts: LuaEntity[]; placeJobs: IDS.JobId[]; obstacles?: boolean; poleJobs?: IDS.JobId[]; poleWait?: RT.PoleWait; breakAfter?: LuaEntity[]; priority?: number; /** P102: its pick-ups of standing belts, until the first is done (`finishCut`). */ cutJobs?: IDS.JobId[]; failed?: string[]; failedSpecs?: EntitySpec[]; retryAt?: number; cleared?: number; polesDone?: number; upgrade?: { prev: ModuleDef; swaps: GROW.UpgradeSwap[]; restoring?: boolean } }
  /** Conflict repairs (M5a.2): reroutes and relocations so far, and a reroute waiting for its pick-ups. */
  repairs?: number
  /** D36 / B2: given up because undergrounds or splitters were worth researching first (planned again after it). */
  deferred?: boolean
  rework?: { clearJobs: IDS.JobId[]; add: EntitySpec[]; obstacles?: boolean }
  /** B330 / D92: started to restore a lost or running-out supply (`GH.restoringEdges`); one at a time is urgent. */
  restores?: boolean
  /** P111: it feeds a cut-off port again: its new belts are of the first tier, and upgrades wait for a later goal. */
  plainBelts?: boolean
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
  /** M7d.5: a roboport goal plans near this point, within `window` tiles of it. */
  anchor?: { x: number; y: number; window: number }
}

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
  /** B272: tick the current stage's packs were first all automated (cleared on each stage change). */
  stageReadyTick?: number
  /** B277: tick the current stage began (undefined: before B277, counts as tick 0). */
  stageStartTick?: number
  /** B288: since when a growth has been pending without one starting (reset when one starts). */
  growWaitSince?: number
  goals: FactoryGoal[]
  /** Last failed in-place growth plan by layout node, for diagnostics and the growth overlay. */
  growthDiagnostics?: Record<string, { tick: number; reason: string; units: number }>
  /** B98: node → the node still being built that its last growth plan had to wait for (B52); no replan until it is built. */
  growWaits?: Record<string, string>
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
  /** Last design (summary for telemetry and stall reports). */
  /** `short` (B470): roles the design wants to grow, i.e. it needs more of them than their capacity. */
  design?: { cluster1Share?: number; short?: Record<string, boolean>; stage: number; nodes: number; edges: number; electricW: number; techs: string[]; errors: string[]; overflow: Record<string, string>; clusters: number; missing: number; grow: number }
  /** Why no goal is being worked on right now. */
  waiting: string[]
  jobKeys: Record<string, number>
  /** B82: keys whose job failed, with the tick (jobs/keys.ts). */
  failedKeys?: Record<string, number>
  research: { current?: string; reason?: string; started: Record<string, string>; stuck?: { tech: string; progress: number; tick: number } }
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
  adoption?: AR.AdoptionIntent
  /**
   * D36: the technology that unlocks undergrounds is a prerequisite of production and mall goals, researched with
   * hand-fed packs like the other unblocking techs: a plan with undergrounds was at least `logistics-underground-min-saving`
   * tiles shorter, or (no plan at all without them) a goal failed every attempt without them.
   */
  needUndergrounds?: string
  /** B2 (D36): the same for splitters (`logistics-splitter-min-saving`); `taps` = which consumers then share a producer. */
  needSplitters?: string
  taps?: Record<string, string[]>
  /** m7-b222: items the bootstrap found no source for, with the largest demand seen (each gets a stock row). */
  unsourced?: Record<string, number>
  /**
   * B326 (D91): recipes the crew hand-crafted at least `BUILD_STOCK_HAND_MIN` times, with their hand-craft rate (crafts
   * a second over the game so far) when they crossed it. Never shrinks, so the generated stock it opens stays put.
   */
  handMade?: Record<string, number>
  /** P112: the most of each item the open jobs have asked for at once (`mall-stock.ts`). */
  itemPeaks?: Record<string, number>
  /** D36 / B2 comparisons so far (telemetry): goal, attempt, decision and one line per alternative. */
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
  rebuildFailedNeed?: Record<string, Record<string, number>>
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
  explore?: { resource: string; kind: GoalKind; since: number; phase: "outpost" | "scan" | "retry"; goal?: string; /** P107: `outposts` when its goal had its turn ahead of the others. */ foundTried?: number; radar?: Vec; scanUntil?: number; outposts: number; /** B465: the last modules logged as waiting for the resource. */ unsourced?: string; /** B521: whether the design still asks for a new source of it. */ wanted?: boolean; need?: "required" | "extra capacity"; generating?: boolean; generatingRadius?: number; ahead?: boolean; prep?: EX.OutpostPrep }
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
function transitionGoal(g: FactoryGoal, to: GoalStatus): void {
  g.status = GLC.nextGoalStatus(g.status, to, g.id)
}

declare global {
  interface RivalEngineersStorage {
    factories?: Record<string, FactoryState>
  }
}

const designCache: Record<string, { key: string; design: Design; dctx?: DesignContext; target?: unknown }> = registerCache("factory.designCache", {})

const UPKEEP_INTERVAL = 300
const FUEL_MINUTES = { low: 2, top: 8 }
const MAX_PLAN_ATTEMPTS = 4
/** D38: tiles temporary cells keep off every existing module (their ports' routes need room). */
const TEMP_CLEARANCE = 6
/** Leftover ghosts get new place jobs at most this often (their jobs failed or were dropped). */
const BUILD_ROUND_TICKS = 1800

// ---------------------------------------------------------------------------------------------------------
// Setup

/**
 * The `factory-entities` pairs. With `force`: B205 (user, in-session 2026-11-12: "use medium poles everywhere once
 * researched"): once the `late-pole` (default medium-electric-pole) recipe is enabled it is the `pole` of new modules
 * and pole lines, and `researched-pole` names it (machines make it; the small pole needs wood from trees).
 */
function parsePairs(value: string, force?: LuaForce, f?: FactoryState, faction?: FactionState): Record<string, string> {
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
    return LF.latePoleFlowing(f, faction, force, machineOnly, getConfig().supplyMinTake, game.tick, getConfig().stallTicks)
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

function factories(): Record<string, FactoryState> {
  storage.factories ??= {}
  return storage.factories
}

/** The planner takes over a faction (normally when its bootstrap gathered the first-electricity materials). */
export function startFactory(faction: FactionState): FactoryState {
  const brain = faction.brain!
  const hub = brain.hub ?? brain.base
  const center = { x: math.floor(hub.x), y: math.floor(hub.y) }
  const t = newTerrain(`faction:${faction.name}`, faction.surface, faction.force)
  const f: FactoryState = {
    faction: faction.name,
    terrain: t.id,
    center,
    layout: LO.newLayout(),
    graph: LG.newGraph(),
    stage: 0,
    goals: [],
    nextGoal: 1,
    waiting: [],
    jobKeys: {},
    research: { started: {} },
    progressSteps: brain.steps,
    progressTick: game.tick,
    lastUpkeep: 0,
  }
  factories()[faction.name] = f
  mark(faction, "planner-takeover")
  log(`[rival-engineers] faction ${faction.name}: factory planner takes over at tick ${game.tick}, hub ${center.x},${center.y}`)
  return f
}


// ---------------------------------------------------------------------------------------------------------
// Tick

export function onFactoryTick(): void {
  const tick = game.tick
  let config: Config | undefined
  for (const name of storage.factionOrder) {
    const faction = storage.factions[name]
    const brain = faction.brain
    if (brain === undefined || faction.paused) continue
    config ??= getConfig()
    // Same cadence as the bootstrap brain.
    if (tick % config.brainIntervalTicks !== 0 || !config.factoryEnabled) continue
    let f = getFactory(name)
    if (f === undefined) {
      if (brain.milestones["first-electricity-materials"] === undefined) continue
      f = startFactory(faction)
    }
    // B152/B158: a planned pole ghost whose place job was dropped is invisible to `unpoweredModules` (the layout still
    // has the pole) while the world is an island. The source is fixed at the drop (`dropEvictedPoleGhosts`); this is the
    // one-time repair for saves that already carry such ghosts, versioned so a save with the old `poleAdoptDone` runs it
    // once more.
    // Version 2 also repairs saves whose old one-shot flag is already set; bump only for a new repair migration.
    const poleAdopt = f.poleAdoptVersion ?? (f.poleAdoptDone === true ? 1 : 0)
    if (poleAdopt < 2) {
      f.poleAdoptVersion = 2
      f.poleAdoptDone = true
      const adopted = EX.adoptPlannedPoles(JF.factionSurface(faction), faction, f.layout, config.factoryPowerBuildPriority)
      if (adopted > 0) log(`[rival-engineers] faction ${faction.name}: adopted ${adopted} planned pole ghost(s) without a job (one-time migration)`)
    }
    think(faction, f, config)
  }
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

function think(faction: FactionState, f: FactoryState, config: Config): void {
  AR.reconcile(faction, f)
  // D69: a save from before the constraint store keeps its maps on the state; move them once.
  f.constraints = CS.adoptLegacy(f as never, f.constraints)
  const ctx: Ctx = {
    faction,
    f,
    config,
    force: JF.factionForce(faction),
    surface: JF.factionSurface(faction),
    tick: game.tick,
    entities: parsePairs(config.factoryEntities, JF.factionForce(faction), f, faction),
    waiting: [],
  }
  updateGoals(ctx)
  FU.serviceRetiring({ faction, f, config, surface: JF.factionSurface(faction), tick: game.tick })
  if (game.tick % 3600 < config.brainIntervalTicks) {
    const raised = GH.raisePower(f, config.powerFirstShare, faction.board.jobs, GH.POWER_JOB_PRIORITY, (id) => RT.getPlannerEntry(id)?.build)
    if (raised > 0) log(`[rival-engineers] faction ${faction.name}: power is short: ${raised} jobs of its power builds go first (P105)`)
    GH.trackNeglected(f.goals, faction, config.crewNeglectedBuildMinutes * 3600, game.tick, (g) => GH.goalJobs(g, g.plan !== undefined ? RT.getPlannerEntry(g.plan)?.build : undefined))
  }
  if (planning(f) === undefined) FU.relocateNoFeed(ctx)
  if (FU.checkMineOre(ctx, planning(f) !== undefined) === undefined) FU.replaceBurnerOutposts({ ...ctx, electricDrill: ctx.entities["electric-drill"] ?? "electric-mining-drill" }, planning(f) !== undefined)
  measureAndReconcile(ctx)
  GR.updateGrowRoom(f, faction.surface, policyFor(config))
  const d = designNow(ctx)
  tempFactories(ctx)
  const hooks: EX.ExploreHooks = { busy: () => (planning(f) !== undefined ? "the current plan" : !GLC.everDone(f.goals, "power") ? "power" : undefined), startRadar: (role, site) => startRadar(ctx, role, site) }
  EX.baseRadar(ctx, hooks)
  EX.robotsStep(ctx, {
    busy: hooks.busy,
    start: (role, anchor, window, chests) => {
      const params = { roboport: ctx.entities.roboport ?? "roboport", chests, pole: ctx.entities["researched-pole"] }
      const def = makeModule("roboport", params)
      const node: DesignNode = { role, kind: "sink", generator: "roboport", params, def, item: params.roboport, need: 0, capacity: 0, inputs: [], powerW: LG.rateIn(def.rates.inputs, "electricity"), cluster: 1 }
      return startGoal(ctx, { kind: "robots", nodes: [node], edges: [], techs: [] }, undefined, { x: anchor.x, y: anchor.y, window })
    },
    footprint: () => makeModule("roboport", { roboport: ctx.entities.roboport ?? "roboport", chests: 0 }).footprint,
  })
  EX.exploreAhead(ctx)
  EX.exploreStep(ctx, hooks)
  advanceGoals(ctx, d)
  GH.hurryFeeders(f, faction.board.jobs, config.factoryBuildPriority, GH.POWER_JOB_PRIORITY, (id) => RT.getPlannerEntry(id)?.build, (text) => log(`[rival-engineers] faction ${faction.name}: ${text}`))
  LF.research(ctx, d)
  LF.handFeed(ctx)
  if (ctx.tick - f.lastUpkeep >= UPKEEP_INTERVAL) {
    f.lastUpkeep = ctx.tick
    // B325: with the late pole off again (its materials dried up), a stalled goal still waiting on late-pole jobs gives
    // up its location and is planned again with the pole the crew can make (it was waiting for the material it restores).
    const latePole = ctx.entities["late-pole"] ?? "medium-electric-pole"
    if (ctx.entities.pole !== latePole && planning(f) === undefined) {
      for (const g of f.goals) {
        // B325 (Codex review): not the base radar (its failures count against a limit); an outpost is rebuilt on its arm.
        const entry = g.status === "building" && g.plan !== undefined && !(g.kind === "radar" && g.site === undefined) && GH.goalStalled(ctx.tick, getConfig().stallTicks, g) ? RT.getPlannerEntry(g.plan) : undefined
        if (entry?.build === undefined) continue
        const waits = [...(entry.build.placeJobs ?? []), ...(entry.build.poleJobs ?? [])].some((id) => {
          const j = getJob(ctx.faction.board, id)
          return j?.status === "open" && j.payload.kind === "place" && j.payload.ghost.valid && j.payload.ghost.ghost_name === latePole
        })
        if (waits) relocateGoal(ctx, g, entry, `B325: its ${latePole} jobs wait for materials the crew can no longer take`)
      }
    }
    upkeep(ctx)
    EX.robotsUpkeep(ctx, ctx.config.factoryBuildPriority)
    EX.upgradeOutputChests(ctx, ctx.config.factoryBuildPriority)
    // A running build retries its own ghosts in rounds (a pole waiting for its item fails `missing-item` meanwhile).
    const owned: Record<number, boolean> = {}
    for (const g of f.goals) {
      if (g.status !== "building") continue
      const b = g.plan !== undefined ? RT.getPlannerEntry(g.plan)?.build : undefined
      for (const gh of [...(b?.ghosts ?? []), ...(g.growBuild?.ghosts ?? [])]) if (gh.valid && gh.unit_number !== undefined) owned[gh.unit_number] = true
      for (const id of [...(b?.poleJobs ?? []), ...(g.growBuild?.poleJobs ?? [])]) {
        const j = getJob(ctx.faction.board, id)
        if (j?.payload.kind === "place" && j.payload.ghost.valid && j.payload.ghost.unit_number !== undefined) owned[j.payload.ghost.unit_number] = true
      }
    }
    EX.adoptPlannedPoles(ctx.surface, ctx.faction, f.layout, ctx.config.factoryPowerBuildPriority, owned)
  }
  LF.milestones(ctx)
  ST.sampleScience(ctx, LF.packsAutomated(f), (name) => mark(faction, name))
  f.waiting = ctx.waiting
  checkStall(ctx)
}

// ---------------------------------------------------------------------------------------------------------
// Design

function enabledRecipes(force: LuaForce): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const [name, r] of pairs(force.recipes)) if (r.enabled) out[name as string] = true
  return out
}

function researchedTechs(force: LuaForce): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const [name, t] of pairs(force.technologies)) if (t.researched) out[name as string] = true
  return out
}

function makeModule(this: void, gen: ModuleKind, params: Record<string, unknown>): ModuleDef {
  if (gen === "curated") return LIB.curatedModule(params.id as string)
  return LIB.generatedModule(gen, params)
}

export function designContext(ctx: { faction: FactionState; force: LuaForce; config: Config; entities: Record<string, string> }, stage = 0, forceSharing = false): DesignContext {
  const brain = ctx.faction.brain!
  const researched = researchedTechs(ctx.force)
  const plannable: Record<string, boolean> = {}
  for (const t of researchGoal()) plannable[t] = true
  const resources: string[] = []
  for (const p of brain.patches) if (resources.indexOf(p.name) < 0) resources.push(p.name)
  // M7c: fluid resources (crude oil) are never bootstrap patches: count them always, so crude demand gets a pumpjack
  // field, whose goal explores for a field when none is known (`OIL.fieldModule`).
  for (const [name, proto] of pairs(prototypes.get_entity_filtered([{ filter: "type", type: "resource" }]))) {
    if (proto.mineable_properties.products?.[0]?.type === "fluid" && resources.indexOf(name as string) < 0) resources.push(name as string)
  }
  resources.sort()
  const packs: string[] = []
  for (const [p] of string.gmatch(ctx.config.researchSciencePacks, "[^,%s]+")) packs.push(p)
  const bufferRows: string[] = []
  for (const [p] of string.gmatch(ctx.config.moduleBufferRows, "[^,%s]+")) bufferRows.push(p)
  const sharedStock: string[] = []
  for (const [p] of string.gmatch(ctx.config.sharedStockItems, "[^,%s]+")) sharedStock.push(p)
  const e = ctx.entities
  const factory = getFactory(ctx.faction.name)
  const oilLube: Record<string, boolean> = {}
  const oilCaps: Record<string, Record<string, number>> = {}
  const depotDraw: Record<string, number> = {}
  if (factory !== undefined) {
    for (const id of factory.graph.nodeOrder) {
      const n = factory.graph.nodes[id]
      // B337: the crew's measured draw from a built module's depot.
      const draw = n.lifecycle === "built" ? n.measured?.depotDraw : undefined
      if (draw !== undefined && draw > 0) depotDraw[n.role] = draw
      if (n.generator !== "oil-complex") continue
      const m = LO.findModule(factory.layout, id)
      // B336: only a built complex gets a burner (its power goal would otherwise need the complex's later goal).
      if (n.lifecycle === "built") {
        const caps: Record<string, number> = {}
        for (const r of n.capacity.outputs) caps[r.item] = (caps[r.item] ?? 0) + r.perSecond
        oilCaps[n.role] = caps
      }
      // Not laid out yet: unknown, so the design still sizes it for all it is asked.
      if (m !== undefined) oilLube[n.role] = ((m.canonical.params?.lubePlants as number | undefined) ?? 0) > 0
    }
  }
  return {
    facts: prototypeFacts,
    make: makeModule,
    researched,
    enabled: enabledRecipes(ctx.force),
    plannable,
    resources,
    // M7d.5: passive providers once researched (robots build from them).
    buffer: EX.bufferChest(ctx),
    robotHub: EX.robotHub(ctx, getFactory(ctx.faction.name)?.graph),
    bufferRows,
    sharedStock,
    // B396: a stock row is sized to fill its buffer chests (D87: they keep these slots).
    stockSlots: ctx.config.moduleBufferSlots,
    fuel: brain.catalog.fuel,
    assembler: e.assembler ?? "assembling-machine-1",
    assemblers: [e.assembler ?? "assembling-machine-1", e["assembler-2"] ?? "assembling-machine-2"],
    rowInputs: ctx.config.factoryRowInputs,
    furnace: brain.catalog.furnace,
    electricDrill: e["electric-drill"] ?? "electric-mining-drill",
    burnerDrill: brain.catalog.drill,
    lab: e.lab ?? "lab",
    boiler: e.boiler ?? "boiler",
    engine: e.engine ?? "steam-engine",
    pole: e["researched-pole"],
    fluidParts: [OIL.FLUID_PARTS.pipe, OIL.FLUID_PARTS.underground, OIL.FLUID_PARTS.pump],
    packs,
    researchUnitTime: ST.labUnitTime(ctx.config, stage),
    tiers: RT.tiers(),
    policy: policyFor(ctx.config),
    lines: ctx.config.beltPerLine && factory !== undefined ? LO.lineKinds(factory.layout) : undefined,
    taps: getFactory(ctx.faction.name)?.taps,
    curated: ST.curatedProducers(),
    sharing: ST.sharing(ctx, getFactory(ctx.faction.name), stage, forceSharing),
    retiring: ST.retiringRoles(factory),
    runningOut: ST.runningOut(factory),
    trackOilRebuilds: factory !== undefined,
    rebuilds: FU.activeRebuilds(factory),
    providerShort: CS.flags(getFactory(ctx.faction.name)?.constraints, "providerShort"),
    untappable: CS.flags(getFactory(ctx.faction.name)?.constraints, "noTap"),
    noMerge: CS.flags(getFactory(ctx.faction.name)?.constraints, "noMerge"),
    minTopUp: ctx.config.factoryMinTopUp,
    ownSite: CS.flags(getFactory(ctx.faction.name)?.constraints, "ownSite"),
    providerOverdraw: ST.providerOverdraw(factory),
    providerCaps: ST.providerCaps(getFactory(ctx.faction.name)),
    labPacks: ST.builtLabPacks(factory),
    installedSteam: ST.installedSteam(factory, brain.catalog.fuel, ctx.force.recipes[e["electric-drill"] ?? "electric-mining-drill"]?.enabled === true),
    labCounts: ST.builtLabCounts(getFactory(ctx.faction.name), ctx.entities.lab ?? "lab"),
    oilLube,
    oilCaps,
    oilBooked: ST.oilBooked(factory),
    depotDraw,
    builtGenerators: ST.builtGenerators(getFactory(ctx.faction.name)),
    providerFeeds: ST.providerFeeds(getFactory(ctx.faction.name)),
    solarPower: ST.noCoal(getFactory(ctx.faction.name), brain.patches),
    feedAsks: ST.feedAsks(factory, brain.catalog.fuel),
    coalDistance: ST.coalDistance(getFactory(ctx.faction.name), brain.patches, brain.hub ?? brain.base, brain.catalog.fuel),
    cluster1Max: ST.cluster1Max(getFactory(ctx.faction.name)),
    noFeed: CS.flags(getFactory(ctx.faction.name)?.constraints, "noFeed"),
    inlandPower: CS.flags(getFactory(ctx.faction.name)?.constraints, "inlandPower"),
    maxSmelters: stage >= 0 && ST.firstLateStage(ctx.config) >= 0 && stage >= ST.firstLateStage(ctx.config),
  }
}

function policyFor(config: Config) {
  // The same policy the planner entries use (config overrides applied).
  return RT.entryPolicy({ request: { modules: [], connections: [], center: { x: 0, y: 0 }, region: { x: 0, y: 0, w: 0, h: 0 } }, policy: config.layoutPolicy } as never)
}

/** The design of the current stage: the labs consume every pack of the stage target (times the design margin). */
function designNow(ctx: Ctx, checkRebuilds = true): Design | undefined {
  const f = ctx.f
  const stages = ST.parseStages(ctx.config.factoryTargets)
  const stageIndex = math.min(f.stage, stages.length - 1)
  const stage = stages[stageIndex]
  if (stage === undefined || stage.length === 0) return undefined
  const margin = ctx.config.factoryDesignMargin
  const items = stage.map((t) => ({ item: t.item, perSecond: (t.perMinute / 60) * margin }))
  const targetKey = items.map((t) => `${t.item}=${string.format("%.6g", t.perSecond)}`).join(",")
  // Ordinary save resumes rebuild this cache too. Recheck a short mark made while a legacy cell had no expansion.
  if (designCache[ctx.faction.name] === undefined) {
    for (const id of GROW.adoptLegacyCellGrowth(f.layout, prototypeFacts)) {
      const role = f.graph.nodes[id]?.role
      if (role === undefined || CS.has(f.constraints, "sealedShort", role) || CS.has(f.constraints, "noTap", role) ||
          (CS.value(f.constraints, "growFails", role) ?? 0) > 0) continue
      CS.remove(f.constraints, "providerShort", role)
    }
  }
  // The design is a pure function of the target, the force's tech and the graph: recompute it only when they change
  // (a session cache: rebuilt after load, same result, so it is deterministic).
  // B262: modules a sealed input caps are short providers too (Codex review: before this design and its key, so a
  // stage cannot advance on a design that never saw the mark).
  ST.markSealedShort(ctx.faction.name, f)
  let researchedCount = 0
  for (const [, t] of pairs(ctx.force.technologies)) if (t.researched) researchedCount++
  let taps = 0
  for (const [, list] of pairs(f.taps ?? {})) taps += (list as string[]).length
  const c = f.constraints
  let blocked = ""
  for (const role of CS.keys(c, "growFails")) if ((CS.value(c, "growFails", role) ?? 0) >= ST.GROW_MAX_FAILS) blocked += `${role};`
  const caps = ST.providerCaps(f)
  let short = ""
  for (const role of CS.keys(c, "providerShort")) short += `${role}:${string.format("%.6g", caps[role] ?? 0)};`
  let retiring = ""
  for (const [role, rec] of pairs(f.retiring ?? {})) retiring += `${role as string}${rec.depleting === true ? "!" : ""};`
  const flagKey = ["fallback", "noTap", "providerSplit", "providerNoTap", "noMerge", "noFeed", "ownSite", "inlandPower", "solarPower", "noUpgrade"].map((k) => CS.keys(c, k as CS.ConstraintKind).join(";")).join("|")
  const key = `${flagKey}|${blocked}|${short}|${retiring}|${ST.designSignals(f)}|${f.needUndergrounds ?? ""}|${f.needSplitters ?? ""}|${taps}|${ctx.faction.brain!.milestones["automated-science"] !== undefined}|${f.stage}|${targetKey}|${researchedCount}|${LG.designGraphKey(f.graph)}|${f.goals.length}|${ctx.faction.brain!.patches.length}|${ctx.config.factoryUpgrades}|${ctx.config.moduleBufferSlots}`
  // m7-b222 (user, 2026-11-14): storage chests and the items the crew has no source for (plastic) are stocked too.
  DS.noteUnsourced((f.unsourced ??= {}), ctx.faction.brain!.shortfalls, ctx.config.factoryMaterialRows ? ctx.faction.brain!.catalog.materialSmelts : undefined)
  const madeBy = (item: string): boolean => ctx.force.recipes[prototypeFacts.recipeForItem(item) ?? item]?.enabled === true
  const stock = [...DS.robotStock((t) => ctx.force.technologies[t]?.researched === true, madeBy), ...DS.supplyStock(f.unsourced, madeBy)]
  // B326 (D91, b325 soaks: the mall 93% blocked on full chests while the crew hand-crafted chemical plants, medium poles
  // and labs it never makes): a building the crew keeps hand-crafting gets a generated stock row before robots come.
  const handMade = (f.handMade ??= {})
  const crafted: Record<string, number> = {}
  for (const id of ctx.faction.crew) {
    const by = storage.crew[id]?.stats.craftedBy
    if (by !== undefined) for (const [r, n] of pairs(by)) crafted[r] = (crafted[r] ?? 0) + n
  }
  // Codex review: the rate is the game-long average and follows it up (only when it doubles, so the design key rarely
  // changes); a recipe in the set stays in it.
  for (const [r, n] of pairs(crafted)) {
    const rate = n / math.max(60, game.tick / 60)
    if (handMade[r] === undefined ? n >= DS.BUILD_STOCK_HAND_MIN : rate >= 2 * handMade[r]) handMade[r] = rate
  }
  // P84: belts the background swaps wait for: nobody hand-crafts them, so the waiting swaps ask for the row.
  for (const [item, n] of pairs(JF.backgroundItems(ctx.faction))) {
    const r = prototypeFacts.recipeForItem(item) ?? item
    if (handMade[r] === undefined && n >= DS.BUILD_STOCK_HAND_MIN) handMade[r] = DS.BUILD_STOCK / DS.STOCK_FILL_SECONDS
  }
  const handKeys: string[] = []
  for (const [r, v] of pairs(handMade)) handKeys.push(`${r}=${string.format("%.3g", v)}`)
  handKeys.sort()
  const stockKey = `${stock.map((st) => `${st.item}=${string.format("%.6g", st.perSecond)}`).join(",")}|${handKeys.join(",")}`
  // A mall that stands stays (a save from before another became the default): what it makes counts, not what the setting's would.
  const stands = LG.nodeByRole(f.graph, "mall")
  const mallId = (stands !== undefined ? LO.findModule(f.layout, stands.id)?.canonical.id : undefined) ?? ctx.config.factoryMall
  const fullKey = `${key}|${stockKey}|${mallId}=${ctx.config.factoryMallUtilization}`
  const cached = designCache[ctx.faction.name]
  if (cached !== undefined && cached.key === fullKey) return cached.design
  // The mall joins the design once science is automated (the crew hand-craft buildings until then).
  const mall = mallId !== "" && ctx.faction.brain!.milestones["automated-science"] !== undefined ? { id: mallId, utilization: ctx.config.factoryMallUtilization } : undefined
  const dctx = designContext(ctx, stageIndex)
  dctx.handMade = handMade
  if (ctx.config.planForFinal) {
    const end = stages[stages.length - 1].map((t) => ({ item: t.item, perSecond: (t.perMinute / 60) * margin }))
    // The robot stock counts before its technology is researched: it always comes.
    const rows = [...stock]
    for (const st of DS.robotStock(() => true, () => true)) if (!rows.some((r) => r.item === st.item)) rows.push(st)
    const mallAt = mallId !== "" ? { id: mallId, utilization: ctx.config.factoryMallUtilization } : undefined
    const finalKey = `${end.map((t) => `${t.item}=${string.format("%.6g", t.perSecond)}`).join(",")}|${rows.map((st) => `${st.item}=${string.format("%.6g", st.perSecond)}`).join(",")}|${dctx.assembler}|${dctx.furnace}|${dctx.buffer ?? ""}|${mallId}|${dctx.resources.join(",")}`
    dctx.horizon = ST.horizon(f, stageIndex, finalKey, DS.isMaker, () => {
      const recipes: Record<string, boolean> = {}
      for (const [name] of pairs(ctx.force.recipes)) recipes[name as string] = true
      const rates = DS.finalTotals(dctx, { item: end[0].item, perSecond: end[0].perSecond, also: end.slice(1), mall: mallAt, stock: rows }, recipes)
      log(`[rival-engineers] faction ${ctx.faction.name}: P110 the last stage's totals ${rates === undefined ? "not known (its design has errors)" : `per second: ${["iron-plate", "copper-plate", "steel-plate", "electronic-circuit", "plastic-bar"].map((i) => `${i} ${string.format("%.3g", rates[i] ?? 0)}`).join(", ")}`}`)
      return rates
    })
  }
  // M7d.5 (D77): construction robots and roboports are stocked once their technology is researched.
  // B185: a design with a solar field adds the stock rows of its buildings itself (`DS.design`).
  const d = DS.design(dctx, { item: items[0].item, perSecond: items[0].perSecond, also: items.slice(1), mall, stock })
  // B264 (Codex review): a graph node keeps what the design last said it serves (a built `coal>power~N` mine that feeds
  // only a smelter is production, not a power supply, for its growth's priority and goal order).
  for (const dn of d.nodes) {
    const gn = LG.nodeByRole(f.graph, dn.role)
    if (gn !== undefined && gn.family !== undefined && gn.serves !== dn.serves) gn.serves = dn.serves
  }
  const canMake = canMakeEntity(ctx)
  const diff = DS.diffDesign(d, f.graph, (node) => { const m = LO.findModule(f.layout, node); return m !== undefined ? LO.growthDef(m) : undefined }, ctx.config.factoryUpgrades ? (node) => (CS.value(f.constraints, "noUpgrade", node) === undefined ? GROW.upgradeFor(f.layout, node, prototypeFacts, canMake) : undefined) : undefined)
  for (const e of DS.newDangling(ctx.faction.name, diff)) log(`[rival-engineers] faction ${ctx.faction.name}: DANGLING DESIGN EDGE (B422): ${e.role} (${e.from} -> ${e.to}): an end is neither built nor designed; left out`)
  if (checkRebuilds && FU.rebuildOil(ctx, dctx, d.oilRebuilds)) return designNow(ctx, false)
  let rebuilding = false
  // B60: remember built providers with no expansion unit. The next design keeps their capacity and plans the
  // residual as a parallel provider; it never relocates this one.
  for (const gr of diff.grow) {
    if (gr.node === undefined) continue
    const node = f.graph.nodes[gr.node]
    if (node === undefined || !FR.unexpandableProvider(node.kind, gr) || f.retiring?.[node.role] !== undefined) continue
    if (checkRebuilds && node.item !== undefined && FU.rebuildLarger(ctx, node, dctx, node.item, gr.need, d.edges.filter((e) => e.from === node.role))) {
      rebuilding = true
      continue
    }
    // B262 (Codex review): this rule wants it short too; the sealed-input cleanup must not unmark it.
    CS.remove((f.constraints ??= {}), "sealedShort", gr.role)
    if (CS.add((f.constraints ??= {}), "providerShort", gr.role)) {
      log(`[rival-engineers] faction ${ctx.faction.name}: ${gr.role} is an unexpandable provider (${string.format("%.3g", gr.have)}/${string.format("%.3g", gr.need)}); keeping it and planning a parallel provider`)
    }
  }
  if (rebuilding) return designNow(ctx, false)
  f.design = {
    stage: f.stage,
    nodes: d.nodes.length,
    edges: d.edges.length,
    electricW: d.electricW,
    techs: d.techs,
    errors: d.errors,
    overflow: d.overflow,
    clusters: d.clusters,
    missing: diff.missing.length,
    grow: diff.grow.length,
    cluster1Share: DS.clusterFraction(dctx, 1, d.clusters),
    short: {},
  }
  for (const gr of diff.grow) f.design.short![gr.role] = true
  const researched = researchedTechs(ctx.force)
  // B19 (like D36): splitters first when sharing providers saves at least `logistics-share-min-modules` modules.
  const spTech = unresearchedTech(ctx, "splitter")
  if (f.needSplitters === undefined && spTech !== undefined && ctx.config.logisticsShareMinModules > 0) {
    const sc = designContext(ctx, stageIndex, true)
    if (sc.sharing !== undefined) {
      const alt = DS.design(sc, { item: items[0].item, perSecond: items[0].perSecond, also: items.slice(1), mall })
      const altDiff = DS.diffDesign(alt, f.graph, (node) => { const m = LO.findModule(f.layout, node); return m !== undefined ? LO.growthDef(m) : undefined })
      let fresh = 0
      for (const n of diff.missing) if (n.kind !== "power" && n.kind !== "labs" && NF.nodeServes(n) !== "power") fresh++
      const saved = diff.missing.length - altDiff.missing.length
      if (fresh > 0 && saved >= ctx.config.logisticsShareMinModules) {
        f.needSplitters = spTech
        log(`[rival-engineers] faction ${ctx.faction.name}: B19 sharing providers saves ${saved} modules: ${spTech} is now a prerequisite of production`)
      }
    }
  }
  // M7c: a technology no lab can research yet: an unresearched trigger technology, or one behind such a trigger.
  const triggerMemo: Record<string, boolean> = {}
  const waitsOnTrigger = (tech: string): boolean => {
    const known = triggerMemo[tech]
    if (known !== undefined) return known
    triggerMemo[tech] = false
    const t = ctx.force.technologies[tech]
    let blocked = t !== undefined && !t.researched && t.prototype.research_trigger !== undefined
    if (t !== undefined && !t.researched && !blocked) for (const [pre] of pairs(t.prerequisites)) if (waitsOnTrigger(pre as string)) blocked = true
    triggerMemo[tech] = blocked
    return blocked
  }
  // M7d.5 (user, 2026-11-07): once the design contains a cell, split a production goal by dependency layer, so no
  // plan carries the whole blue/robot chain (the 15-module g202 plan).
  const splitProduction = d.nodes.some((n) => n.generator === "engine-cell" || n.generator === "robot-cell")
  // B178: build materials the crew cannot hand-craft; their providers come before the oil field (`materials` layer).
  const fluidEdge = d.edges.find((e) => prototypeFacts.isFluid?.(e.item) === true)
  const fluid = fluidEdge !== undefined ? OIL.fluidConnection(fluidEdge.item, ctx.entities.pole ?? "small-electric-pole") : undefined
  const materials = splitProduction ? DS.buildMaterials(prototypeFacts, d.nodes, d.edges, fluid !== undefined ? [fluid.pipe, fluid.underground, fluid.pump] : []) : {}
  if (f.coPlan !== undefined) {
    // Kept until the replacement stands: an adopted node whose build is given up is relocated again (review, 2026-11-25).
    const built: Record<string, boolean> = {}
    for (const id of f.graph.nodeOrder) {
      const n = f.graph.nodes[id]
      if (n !== undefined && n.lifecycle === "built") built[n.role] = true
    }
    for (const role in f.coPlan) if (built[role]) delete f.coPlan[role]
  }
  const goals = DS.goalsFrom(diff, researched, waitsOnTrigger, splitProduction, materials, f.coPlan ?? {})
  for (const tech of present(f.needUndergrounds, f.needSplitters)) {
    if (researched[tech]) continue
    if (d.techs.indexOf(tech) < 0) d.techs = [...d.techs, tech]
    for (const spec of goals) if ((spec.kind === "production" || spec.kind === "mall") && spec.techs.indexOf(tech) < 0) spec.techs.push(tech)
    f.design.techs = d.techs
  }
  ;(d as Design & { goals?: GoalSpec[] }).goals = goals
  designCache[ctx.faction.name] = { key: fullKey, design: d, dctx, target: { item: items[0].item, perSecond: items[0].perSecond, also: items.slice(1), mall, stock } }
  return d
}

// ---------------------------------------------------------------------------------------------------------
// Goals

function activeGoal(f: FactoryState, kind: GoalKind): FactoryGoal | undefined {
  for (const g of f.goals) if (g.kind === kind && (g.status === "planning" || g.status === "building")) return g
  return undefined
}

function planning(f: FactoryState): FactoryGoal | undefined {
  for (const g of f.goals) if (g.status === "planning") return g
  return undefined
}


function lastOf(f: FactoryState, kind: GoalKind): FactoryGoal | undefined {
  let out: FactoryGoal | undefined
  for (const g of f.goals) if (g.kind === kind) out = g
  return out
}

function goalNodes(g: GoalSpec, f: FactoryState): GoalNode[] {
  const out: GoalNode[] = []
  for (const n of g.nodes) {
    out.push({ role: n.role, id: IDS.moduleId(`n${f.graph.nextId++}`), kind: n.kind, generator: n.generator, params: n.params, item: n.item, need: n.need, capacity: n.capacity, inputs: n.inputs, powerW: n.powerW, newSite: n.newSite, feedsNext: n.feedsNext, homeCluster: n.homeCluster, family: n.family, serves: n.serves, generatedStock: n.generatedStock })
  }
  return out
}

/** Built already (or being built): power, labs. A kind's goal may start once the previous kinds are built. */
function built(f: FactoryState, kind: GoalKind): boolean {
  const g = lastOf(f, kind)
  return g !== undefined && g.status === "done"
}

export interface FactoryGoalSelectionSnapshot {
  version: 1
  faction: string
  stage: number
  specs: GoalSelectionSpec[]
  state: GoalSelectionState
}

/**
 * Plain-data input to the goal scheduler. Capture this through the remote interface when a live game chooses the
 * wrong next goal, then paste it into a T1 fixture: replay does not need the save or any Factorio object.
 */
function selectionSnapshot(faction: string, f: FactoryState, specs: GoalSpec[], researched: Record<string, boolean>): FactoryGoalSelectionSnapshot {
  const active: Partial<Record<GoalKind, boolean>> = {}
  const stalled: Partial<Record<GoalKind, boolean>> = {}
  const completed: Partial<Record<GoalKind, boolean>> = {}
  // M7c: a stalled building goal still holds its kind's lock here. Released, it let the next blue cluster plan a second
  // copy of the stalled chain (seed 11, two oil modules on one field). Its feeders pass by `feedsBuilding`; the
  // growth waits (B52/B98, `startGrow`) skip it.
  for (const kind of ["power", "labs", "production", "mall", "grow", "repair", "temp", "radar", "robots"] as GoalKind[]) {
    active[kind] = f.goals.some((g) => g.kind === kind && (g.status === "planning" || g.status === "building"))
    stalled[kind] = active[kind] && !f.goals.some((g) => g.kind === kind && (g.status === "planning" || g.status === "building") && !GH.goalStalled(game.tick, getConfig().stallTicks, g))
    completed[kind] = built(f, kind)
  }
  const activeGrowth = activeGoal(f, "grow")
  // B321: any stalled goal (labs, radar: their pole crafts waited for steel), not only production.
  const feeds = GH.feedsBuildingAll(f, specs, f.goals.some((g) => GH.goalStalled(game.tick, getConfig().stallTicks, g)))
  const forPower = GH.feedsStalledPower(f, specs, game.tick, getConfig().stallTicks, (e) => prototypeFacts.itemToPlace(e) ?? e)
  const priority = GH.priorityGoals(f.graph, f.goals, specs)
  const restoring = GH.restoresSupplyAll(f, specs)
  const limits = getConfig().rankByLimit || getConfig().partsFollowRank ? GH.limitScores(f, specs) : undefined
  const sealHeld = GH.sealHeld(f, game.tick, getConfig().stallTicks)
  // P122, no exceptions (user, in-session 2026-12-27: robot builds and supply repairs wait too; "Their upstream requirements
  // are built first, they also have the priority of the robots").
  // Nor for the growth of a module whose own build is stalled: that may wait for this very goal (B571 review).
  const growFails = (r: string): number => (GH.nodeGoalStalled(f, game.tick, getConfig().stallTicks, LG.nodeByRole(f.graph, r)?.id ?? "") ? ST.GROW_MAX_FAILS : CS.value(f.constraints, "growFails", r) ?? 0)
  const first = GH.growthFirst(f, specs, growFails, ST.GROW_MAX_FAILS, limits, priority, specs.map((_s, i) => restoring[i] || feeds[i] || forPower[i]))
  return {
    version: 1,
    faction,
    stage: f.stage,
    specs: specs.map((spec, i) => ({
      kind: spec.kind,
      cluster: spec.cluster,
      techs: spec.techs,
      roles: spec.nodes.length > 0 ? spec.nodes.slice(0, 4).map((n) => n.role) : undefined,
      feedsBuilding: spec.kind === "production" ? feeds[i] || forPower[i] : undefined,
      // A growth such a goal waits for takes its turn; the goal itself keeps its own mark.
      restoresSupply: restoring[i] || (spec.kind === "grow" && first.restoring[i]) ? true : undefined,
      priority: first.priority[i] ? true : undefined,
      limits: first.limits?.[i],
      foundSource: getConfig().foundSourceNext && GH.foundSource(f, spec) ? true : undefined,
      heldBy: GH.heldBy(spec, sealHeld) ?? first.why[i],
      waitsFor: spec.kind === "power" ? GH.stockWaits(f, specs, spec, (e) => prototypeFacts.itemToPlace(e) ?? e, (item) => (prototypeFacts.unlockedBy(prototypeFacts.recipeForItem(item) ?? item) ?? "") !== "" && researched[prototypeFacts.unlockedBy(prototypeFacts.recipeForItem(item) ?? item)!] !== true) : undefined,
      growth: spec.growth === undefined ? undefined : {
        role: spec.growth.role,
        have: spec.growth.have,
        need: spec.growth.need,
        units: spec.growth.units,
        power: NF.servesPower(f.graph.nodes[spec.growth.node], spec.growth.role),
        failed: CS.value(f.constraints, "growFails", spec.growth.role) ?? 0,
        upgrade: spec.growth.upgrade,
      },
    })),
    state: {
      active,
      stalled,
      built: completed,
      planning: planning(f) !== undefined,
      powerNodeExists: LG.nodeByRole(f.graph, "power") !== undefined,
      growingPower: activeGrowth?.growth !== undefined && NF.servesPower(f.graph.nodes[activeGrowth.growth.node], ""),
      researched,
      growMaxFails: ST.GROW_MAX_FAILS,
      holdsExpired: getConfig().factoryStageMaxMinutes > 0 && game.tick - (f.stageStartTick ?? 0) >= getConfig().factoryStageMaxMinutes * 3600,
      growsStarved: GH.growsStarved(f.growWaitSince, game.tick, getConfig().stallTicks),
      restoring: f.goals.some((g) => g.restores === true && (g.status === "planning" || g.status === "building")) || undefined,
      rankByLimit: getConfig().rankByLimit || undefined,
      powerToSpare: !GH.powerShort(f, getConfig().powerGrowsFirstShare) || undefined,
      ...(getConfig().upgradeGoalsAtOnce > 0 ? GH.upgradeRoom(f, game.tick, getConfig().stallTicks, getConfig().upgradeGoalsAtOnce) : {}),
    },
  }
}

/** Latest live scheduler input, for turning a Factorio-only failure into a cheap deterministic replay. */
export function factoryGoalSelectionSnapshot(name: string): FactoryGoalSelectionSnapshot | undefined {
  const faction = storage.factions[name]
  const f = storage.factories?.[name]
  const design = designCache[name]?.design as (Design & { goals?: GoalSpec[] }) | undefined
  if (faction === undefined || f === undefined || design === undefined) return undefined
  return selectionSnapshot(name, f, design.goals ?? [], researchedTechs(JF.factionForce(faction)))
}

/**
 * Debug probe (remote `design_debug`): the latest design's edges whose role contains `filter`, and the goals built from
 * it (kind, node roles, edge roles, growth), as plain data.
 */
export function factoryDesignDebug(name: string, filter = ""): unknown {
  const design = designCache[name]?.design as (Design & { goals?: GoalSpec[] }) | undefined
  if (design === undefined) return undefined
  // B198: `dump:<file>` writes the last design's context (its data; T1 supplies facts and generators) and target, with
  // the curated modules it may make, for `mod/unit/design-replay.test.ts`.
  const dumpTo = string.match(filter, "^dump:(.+)$")[0]
  if (dumpTo !== undefined) {
    const entry = designCache[name]!
    const data: Record<string, unknown> = {}
    for (const [k, v] of pairs(entry.dctx ?? {})) if (k !== "facts" && k !== "make") data[k as string] = v
    const curated: Record<string, unknown> = {}
    for (const [, id] of pairs(entry.dctx?.curated ?? {})) curated[id as string] = entry.dctx!.make("curated", { id })
    const mallId = (entry.target as { mall?: { id: string } } | undefined)?.mall?.id
    if (mallId !== undefined) curated[mallId] = entry.dctx!.make("curated", { id: mallId })
    helpers.write_file(dumpTo, serpent.dump({ ctx: data, target: entry.target, curated }))
    return { written: dumpTo }
  }
  const has = (r: string): boolean => filter === "" || string.find(r, filter, 1, true)[0] !== undefined
  return {
    edges: design.edges.filter((e) => has(e.role)).map((e) => ({ role: e.role, item: e.item, from: e.from, to: e.to, toPort: e.toPort, rate: e.rate })),
    nodes: design.nodes.filter((n) => has(n.role)).map((n) => ({ role: n.role, kind: n.kind, generator: n.generator, need: n.need, capacity: n.capacity })),
    goals: (design.goals ?? []).map((g) => ({
      kind: g.kind,
      cluster: g.cluster,
      nodes: g.nodes.filter((n) => has(n.role)).map((n) => n.role),
      edges: g.edges.filter((e) => has(e.role)).map((e) => e.role),
      growth: g.growth !== undefined ? { role: g.growth.role, units: g.growth.units, need: g.growth.need, have: g.growth.have } : undefined,
    })),
  }
}

/** Debug probe: the live graph's edges whose role or item contains `filter`, with their last measurement. */
export function factoryEdgeDebug(name: string, filter = ""): unknown {
  const f = storage.factories?.[name]
  if (f === undefined) return undefined
  const has = (r: string): boolean => filter === "" || string.find(r, filter, 1, true)[0] !== undefined
  const out: unknown[] = []
  for (const id of f.graph.edgeOrder) {
    const e = f.graph.edges[id]
    if (e === undefined || e.kind !== "belt" || !(has(e.role) || has(e.item))) continue
    out.push({ id, item: e.item, planned: e.plannedRate, measured: e.measuredRate, tick: e.measuredTick, full: e.measuredFull, capacity: e.capacityRate })
  }
  return { probe: (f.meter?.active ?? []).map((p) => p.edge).join(","), probes: f.meter?.probes, edges: out }
}

/** Debug probe (M7c.8): the build check of an edge's routes (what a repair would find). */
export function factoryCheckDebug(name: string, edgeFilter: string): unknown {
  const f = storage.factories?.[name]
  const faction = storage.factions?.[name]
  if (f === undefined || faction === undefined) return undefined
  const out: unknown[] = []
  for (const id of f.graph.edgeOrder) {
    const e = f.graph.edges[id]
    if (e === undefined || e.kind !== "belt" || string.find(e.role, edgeFilter, 1, true)[0] === undefined) continue
    const parts: BuildParts = { modules: [], routes: [], poles: [] }
    for (const rid of e.physical) if (f.layout.routes[rid] !== undefined) parts.routes.push(IDS.routeId(rid))
    const c = checkBuild(game.get_surface(faction.surface)!, faction.force, f.layout, parts)
    const at = (s: EntitySpec): string => `${s.name}@${s.x},${s.y}:${s.dir ?? 0}`
    // B132: what the repair's B83 check would decide (all pieces can stand while a route's steps do not reach the port).
    const to = LG.connectModule(f.graph, e.to, (mid: string) => LO.findModule(f.layout, mid) !== undefined) ?? e.to
    const land = e.toPort !== undefined ? LO.routesLand(f.layout, e.physical, { module: to, port: e.toPort }) : undefined
    out.push({ edge: id, physical: e.physical, land, missing: c.missing.map((s) => at(s)), misdirected: c.misdirected.map((m) => at(m.spec)), stale: c.stale.map((m) => at(m.spec)), intruders: c.intruders.length, conflicts: c.conflicts.length })
  }
  return out
}

/** Debug probe (M7c.8): the layout routes with a step on tile (x, y), or whose item contains `item`: ends and ports. */
export function factoryRouteDebug(name: string, x?: number, y?: number, item?: string): unknown {
  const f = storage.factories?.[name]
  if (f === undefined) return undefined
  const out: unknown[] = []
  for (const [id, r] of pairs(f.layout.routes)) {
    let hit = item !== undefined && string.find(r.item, item, 1, true)[0] !== undefined
    if (!hit && x !== undefined && y !== undefined) for (const st of r.steps) if (st.x === x && st.y === y) hit = true
    if (!hit) continue
    const first = r.steps[0]
    const last = r.steps[r.steps.length - 1]
    const portAt = (ref: LO.PortRef | undefined): unknown => {
      if (ref === undefined) return undefined
      const m = LO.findModule(f.layout, ref.module)
      const p = m !== undefined ? LO.findPort(m, ref.port) : undefined
      return m !== undefined && p !== undefined ? { module: ref.module, port: ref.port, tile: LO.portTile(m, p), outside: LO.portOutside(m, p) } : { module: ref.module, port: ref.port, missing: true }
    }
    out.push({ id, item: r.item, conn: r.conn, from: portAt(r.from), to: portAt(r.to), steps: r.steps.length, first, last, tapOf: r.tapOf, fixed: (r as { fixed?: boolean }).fixed, all: r.steps.length <= 400 ? r.steps.map((st) => `${st.kind}@${st.x},${st.y}:${st.dir}`).join(" ") : undefined })
  }
  return out
}

/**
 * Debug probe (B156): the layout claims on and around a tile and the modules whose rect covers it. A fixed-spot
 * placement failure says `occupied at x,y` (or `reserved`, `routed`, `mine-claimed`); no entity need stand there,
 * because these are planner claims. Used to explain why a generated field/module cannot go where its plan put it.
 */
export function factoryClaimDebug(name: string, x: number, y: number, radius = 3): unknown {
  const f = storage.factories?.[name]
  if (f === undefined) return undefined
  const layout = f.layout
  const covering: unknown[] = []
  for (const m of layout.modules) {
    const r = m.rect
    if (x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h) {
      covering.push({ id: m.id, generator: m.canonical.generator, rect: r, wells: m.canonical.params?.wells })
    }
  }
  const claims: unknown[] = []
  const indexes: { index: "occ" | "reserved" | "routeOcc" | "mine"; map: Record<number, string> | undefined }[] = [
    { index: "occ", map: layout.occ },
    { index: "reserved", map: layout.reserved },
    { index: "routeOcc", map: layout.routeOcc },
    { index: "mine", map: layout.mine },
  ]
  for (const { index, map } of indexes) {
    for (const [k, tag] of pairs(map ?? {})) {
      const cx = keyX(k as number)
      const cy = keyY(k as number)
      if (math.abs(cx - x) > radius || math.abs(cy - y) > radius) continue
      claims.push({ index, x: cx, y: cy, owner: tag })
    }
  }
  return { at: { x, y }, covering, claims }
}

function advanceGoals(ctx: Ctx, d: Design | undefined): void {
  const f = ctx.f
  if (d === undefined) {
    ctx.waiting.push("no stage target")
    return
  }
  // B465: nothing is built behind a mine or field the search has found no ground for.
  const sourced = GH.trimUnsourced(f, (d as Design & { goals?: GoalSpec[] }).goals ?? [])
  if (f.explore !== undefined) f.explore.wanted = sourced.wanted
  if (sourced.held.length > 0) {
    const held = `${sourced.held.join(", ")}: waits for a new source of ${f.explore!.resource} (B465)`
    ctx.waiting.push(held)
    if (f.explore!.unsourced !== held) log(`[rival-engineers] faction ${ctx.faction.name}: ${held}`)
    f.explore!.unsourced = held
  } else if (f.explore !== undefined) f.explore.unsourced = undefined
  const specs = GH.trimHeld(sourced.specs, GH.sealHeld(f, ctx.tick, ctx.config.stallTicks))
  if (d.errors.length > 0) ctx.waiting.push(`design: ${d.errors.join("; ")}`)
  const snapshot = selectionSnapshot(ctx.faction.name, f, specs, researchedTechs(ctx.force))
  const selection = selectGoals(snapshot.specs, snapshot.state)
  for (const reason of selection.waiting) ctx.waiting.push(reason)
  f.growWaitSince = GH.nextGrowWait(f.growWaitSince, selection.growPending === true, ctx.tick, ctx.config.stallTicks)
  f.idle = false
  // B272: a stage whose packs are all automated ends after `factory-stage-max-minutes`, pending upkeep or not.
  const due = ST.stageOverdue(ST.parseStages(ctx.config.factoryTargets), f.stage, LF.packsAutomated(f), f.stageReadyTick, ctx.tick, ctx.config.factoryStageMaxMinutes, ctx.config.factoryRobots && LF.robotTechs(ctx).length === 0)
  if (!due.ready) f.stageReadyTick = undefined
  else f.stageReadyTick ??= ctx.tick
  if (due.overdue && selection.pending > 0) {
    f.stage++
    f.stageReadyTick = undefined
    f.stageStartTick = ctx.tick
    CS.newStage(f.constraints)
    mark(ctx.faction, `stage-${f.stage + 1}`)
    log(`[rival-engineers] faction ${ctx.faction.name}: stage ${f.stage + 1} of ${ST.parseStages(ctx.config.factoryTargets).length} (${due.robots === true ? "D93: the robot technologies are researched" : `B272: the last stage's packs were automated ${ctx.config.factoryStageMaxMinutes} game-min ago`}; ${selection.pending} goals still pending)`)
    return
  }
  if (selection.pending === 0) {
    // The stage is fully planned: once everything is built, move to the next stage.
    let allBuilt = true
    for (const n of LG.nodesOf(f.graph)) if (n.lifecycle !== "built") allBuilt = false
    const stages = ST.parseStages(ctx.config.factoryTargets)
    // B64: with the debug/soak infinite sink on, research is never finished: the labs still want packs, so the
    // factory must keep growing and repairing to sustain them (otherwise it idles and the sink only drains stockpiles).
    if (allBuilt && f.stage + 1 >= stages.length && activeGoal(f, "grow") === undefined && activeGoal(f, "repair") === undefined) f.idle = ST.researchDone(ctx.force) && !ctx.config.debugInfiniteResearch
    if (allBuilt && f.stage + 1 < stages.length) {
      f.stage++
      f.stageReadyTick = undefined
      f.stageStartTick = ctx.tick
      CS.newStage(f.constraints)
      mark(ctx.faction, `stage-${f.stage + 1}`)
      log(`[rival-engineers] faction ${ctx.faction.name}: stage ${f.stage + 1} of ${stages.length}`)
    }
    return
  }
  for (const decision of selection.decisions) {
    if (decision.waiting !== undefined) ctx.waiting.push(decision.waiting)
    if (decision.action === "skip") continue
    const spec = specs[decision.index]
    const retry = f.siteRetry?.[spec.kind]
    if (retry !== undefined) {
      if (ctx.tick < retry) {
        ctx.waiting.push(`${spec.kind}: paused, no site found (B53); planning again at tick ${retry}`)
        continue
      }
      f.siteRetry![spec.kind] = undefined
      log(`[rival-engineers] faction ${ctx.faction.name}: SITE RETRY PAUSE (B53) over: planning ${spec.kind} goals again`)
    }
    const held = EX.exploreHolds(ctx, spec.kind, spec.nodes)
    if (held !== undefined) {
      ctx.waiting.push(held)
      continue
    }
    if (spec.kind === "grow") {
      f.growWaitSince = ctx.tick
      if (startGrow(ctx, spec) === true) {
        // B571: a growth that a robot build or a supply repair waits for has their priority, its jobs too.
        const g = f.goals[f.goals.length - 1]
        const as = snapshot.specs[decision.index]
        if (as.priority === true) g.priority = true
        if (as.restoresSupply === true) g.restores = true
        if (g.priority === true || g.restores === true) {
          const n = GH.raiseBuild(ctx.faction.board.jobs, GH.goalPriority(g, ctx.config.factoryBuildPriority, GH.POWER_JOB_PRIORITY), g.growBuild)
          log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} has the priority of the ${g.restores === true ? "supply repair" : "priority build"} waiting for it (B571, ${n} jobs raised)`)
        }
        return
      }
      continue
    }
    if (startGoal(ctx, spec)) {
      if (snapshot.specs[decision.index].foundSource === true && f.explore !== undefined) {
        f.explore.foundTried = f.explore.outposts
        log(`[rival-engineers] faction ${ctx.faction.name}: goal ${f.goals[f.goals.length - 1].id} is planned next: the search found ${f.explore.resource} for it (P107)`)
      }
      // B300: remember a priority build (its jobs go first).
      if (snapshot.specs[decision.index].priority === true) f.goals[f.goals.length - 1].priority = true
      if (ctx.config.partsFollowRank) f.goals[f.goals.length - 1].limits = snapshot.specs[decision.index].limits
      // D92/D94 (Codex review): an urgent goal upstream of a restoration holds the one-at-a-time urgent turn too.
      if (snapshot.specs[decision.index].restoresSupply === true) f.goals[f.goals.length - 1].restores = true
      if (f.goals[f.goals.length - 1].restores === true) log(`[rival-engineers] faction ${ctx.faction.name}: goal ${f.goals[f.goals.length - 1].id} is urgent (D92/D94)`)
      return
    }
  }
}

function startGoal(ctx: Ctx, spec: GoalSpec, site?: FactoryGoal["site"], anchor?: FactoryGoal["anchor"]): boolean {
  const f = ctx.f
  // D55/P36: don't plan a replacement while the old module's clear jobs are still on the board. Its footprint is still
  // `OWN` in the terrain view, so the only free part of the patch would fail placement and the goal would burn every
  // attempt in a few game-seconds (seed 3333: coal>power, 266 entities, 8 plan failures in a row).
  if (f.relocation !== undefined && !REL.pruneRelocations(f.relocation, ctx.faction.board.active)) f.relocation = undefined
  const roles: string[] = []
  for (const n of spec.nodes) roles.push(n.role)
  const held = REL.pendingRelocation(f.relocation, roles, ctx.faction.board.active)
  if (held !== undefined) {
    ctx.waiting.push(`${held}: waits for its old module to be deconstructed`)
    return false
  }
  // B253 (bench15 seed 44444): a reroute the reconciler deferred for a plan in progress found another plan in progress
  // each time it came back (53 plans in a row, a broken ore line for 2 game-hours). New plans wait until it has run;
  // power and repairs do not, and the wait ends after `stall-ticks` in any case.
  const rw = GH.rerouteWaiting(ctx.f, ctx.tick, ctx.config.stallTicks)
  if (rw !== undefined && spec.kind !== "power" && spec.kind !== "repair") {
    ctx.waiting.push(`${spec.kind} waits for the reconciler's deferred reroute (${rw}; B253)`)
    return false
  }
  const plain = ctx.config.plainRestoreBelts ? GH.plainEdges(f, spec, (item) => prototypeFacts.isFluid?.(item) === true) : undefined
  const g: FactoryGoal = {
    id: IDS.goalId(`g${f.nextGoal++}`),
    kind: spec.kind,
    status: "planning",
    nodes: goalNodes(spec, f),
    edges: plain ?? spec.edges,
    techs: spec.techs,
    attempts: 0,
    radius: ctx.config.factoryRegionRadius,
    createdTick: ctx.tick,
    placed: 0,
    rounds: 0,
    site,
    anchor,
    restores: GH.restoringEdges(f, spec).length > 0 || undefined,
    plainBelts: plain !== undefined || undefined,
  }
  if (plain !== undefined) log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} restores a lost supply: ordinary belts, ${spec.edges.length - plain.length} belt upgrades left for later (P111)`)
  f.goals.push(g)
  planGoal(ctx, g)
  if (g.status === "failed") FU.failGoalRebuilds(ctx, g)
  return true
}

/**
 * Expand-first (LayoutPolicy.expansion): grow a built module that falls short of its design rate by whole units of its
 * `expand` axis. The moved entities and the belts of its rerouted ports are picked up, then the new entities built.
 * When it can't grow (no room, at its cap), the shortfall stays visible as a waiting reason (D24: a new producer
 * cluster is the remedy, M5b/M6).
 */
/** D82 a: whether the faction can make entity `name` now (the recipe of its item is enabled). */
function canMakeEntity(ctx: Ctx): (this: void, name: string) => boolean {
  return (name) => {
    const item = prototypes.entity[name]?.items_to_place_this?.[0]?.name
    return item !== undefined && ctx.force.recipes[item]?.enabled === true
  }
}

/**
 * D82 a (user decision in-session 2026-11-03): grows built module `gr.node` by upgrading it in place. Each swapped
 * entity is an upgrade job (the crew fast-replaces it: no pick-up, recipe and contents stay); entities the upgraded
 * module no longer needs are picked up. Its new rates raise its draw, which the next design pass carries upstream.
 */
function startUpgrade(ctx: Ctx, gr: NonNullable<GoalSpec["growth"]>): boolean {
  const f = ctx.f
  const node = f.graph.nodes[gr.node]!
  const plan = GROW.planUpgrade(f.layout, gr.node, prototypeFacts, canMakeEntity(ctx), policyFor(ctx.config).corridor.preferred)
  if (!plan.ok || plan.prev === undefined) {
    ctx.waiting.push(`${gr.role} short: no upgrade (${plan.reason})`)
    return false
  }
  // Every entity to swap must stand where the layout says: the layout only changes when the world can follow.
  const olds: LuaEntity[] = []
  for (const sw of plan.swaps) {
    const old = WK.findEntities(ctx.surface, { name: sw.from, position: { x: sw.x, y: sw.y }, force: ctx.faction.force, limit: 1 })[0]
    if (old === undefined) {
      CS.setValue((f.constraints ??= {}), "noUpgrade", gr.node, 1)
      ctx.waiting.push(`${gr.role} short: no upgrade (${sw.from} missing at ${sw.x},${sw.y})`)
      log(`[rival-engineers] faction ${ctx.faction.name}: ${gr.role} not upgraded: ${sw.from} missing at ${sw.x},${sw.y}`)
      return false
    }
    olds.push(old)
  }
  const g: FactoryGoal = {
    id: IDS.goalId(`g${f.nextGoal++}`),
    kind: "grow",
    status: "building",
    nodes: [],
    edges: [],
    techs: [],
    attempts: 1,
    radius: 0,
    createdTick: ctx.tick,
    plannedTick: ctx.tick,
    placed: 0,
    rounds: 0,
    growth: { node: gr.node, units: 0 },
  }
  f.goals.push(g)
  f.layout = plan.layout
  const m = LO.findModule(f.layout, gr.node)!
  setNodeDef(node, m.canonical)
  node.lifecycle = "building"
  node.goal = g.id
  const priority = GH.servingPriority(f, node, gr.role, ctx.config.powerFirstShare, GH.POWER_JOB_PRIORITY, GH.limitPriority(ctx.config.factoryBuildPriority, ctx.config.partsFollowRank ? GH.limitOf(f, gr.role) : 0))
  const jobs: IDS.JobId[] = []
  for (let k = 0; k < plan.swaps.length; k++) {
    const id = JF.addUpgradeJob(ctx.faction, olds[k], plan.swaps[k].to, priority)
    if (id !== undefined) jobs.push(id)
  }
  for (const e of plan.remove) {
    const found = WK.findEntities(ctx.surface, { name: e.name, position: { x: e.x, y: e.y }, force: ctx.faction.force, limit: 1 })[0]
    if (found !== undefined) jobs.push(JF.addClearJob(ctx.faction, found, priority))
  }
  g.growBuild = { phase: "clear", clearJobs: jobs, add: [], ghosts: [], placeJobs: [], poleJobs: [], priority, upgrade: { prev: plan.prev, swaps: plan.swaps } }
  log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} upgrades ${gr.role} in place (D82 a): ${plan.swaps.length} entities swapped, ${plan.remove.length} picked up (short: ${string.format("%.3g", gr.have)}/${string.format("%.3g", gr.need)})`)
  return true
}

/** D82 a: the graph node's capacity and module follow its (upgraded or rolled-back) definition. */
function setNodeDef(node: LG.LogicalNode, def: ModuleDef): void {
  node.capacity = { inputs: def.rates.inputs, outputs: def.rates.outputs }
  if (node.kind === "power") node.powerW = LG.rateIn(node.capacity.outputs, "electricity")
  node.module = def.id
}

/**
 * D82 a: once its jobs are through, an upgrade checks the world. Swaps still undone get new jobs (a member that could
 * not reach one, a job failed by stall recovery); after `build-stuck-rounds` rounds without progress the module rolls
 * back to its old definition and is not upgraded again this stage (`noUpgrade`). True while the goal is still working.
 *
 * B338 (b337f seed 3333, 8-10.7 h): a rollback used to leave the entities already swapped upgraded ("they only make the
 * module faster"). They disagreed with the restored layout (5 fast belts, 2 assembling-machine-2 and 4 fast inserters in
 * an advanced-circuit block): the next growth picked up 346 of the block's entities and could not place the old tier over
 * them, every repair after it failed the same way ("blocked: stale; at: fast-transport-belt"), and the half-rebuilt block
 * made nothing while blue science starved for 2.7 game-hours. A rollback now restores: the goal keeps working with the
 * swaps reversed (the crew holds the old items from the swaps), re-checking the world each round like the upgrade did,
 * so a swap that lands after the rollback goes back too. It fails once nothing upgraded is left, or when the restore
 * itself gets stuck (it is not rolled back again).
 */
export function upgradeUnfinished(ctx: Ctx, g: FactoryGoal, stalled = false): boolean {
  const b = g.growBuild!
  const up = b.upgrade
  if (up === undefined) return false
  const left: GROW.UpgradeSwap[] = []
  const olds: LuaEntity[] = []
  for (const sw of up.swaps) {
    const old = WK.findEntities(ctx.surface, { name: sw.from, position: { x: sw.x, y: sw.y }, force: ctx.faction.force, limit: 1 })[0]
    if (old === undefined) continue
    left.push(sw)
    olds.push(old)
  }
  if (left.length === 0 && up.restoring === true) {
    endRestore(ctx, g, "restored")
    return true
  }
  if (left.length === 0) {
    b.upgrade = undefined
    b.retryAt = undefined
    return false
  }
  if (!stalled && b.retryAt !== undefined && ctx.tick < b.retryAt) return true
  if (!stalled) {
    g.rounds++
    g.lastRound = ctx.tick
    g.reason = `${left.length} entities not ${up.restoring === true ? "swapped back" : "upgraded"} yet: ${failureReasons(ctx, b.clearJobs)}`
  }
  // B285: `stalled` (open jobs, no progress for `stall-ticks`) rolls back at once.
  if (stalled || stuckRound(ctx, g, left.length)) {
    // B285: swap jobs still open (waiting for an item nobody makes) go with it.
    for (const id of b.clearJobs) failJob(ctx.faction.board, id, up.restoring === true ? "restore gave up" : "upgrade rolled back", ctx.tick)
    if (up.restoring === true) {
      endRestore(ctx, g, `gave up with ${left.length} entities still upgraded`)
      return true
    }
    const node = ctx.f.graph.nodes[g.growth?.node ?? ""]
    GROW.setModuleDef(ctx.f.layout, g.growth?.node ?? "", up.prev, prototypeFacts, policyFor(ctx.config).corridor.preferred)
    if (node !== undefined) {
      setNodeDef(node, up.prev)
      CS.setValue((ctx.f.constraints ??= {}), "noUpgrade", node.id, 1)
    }
    log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} upgrade rolled back: ${g.reason}`)
    const back: GROW.UpgradeSwap[] = []
    for (const sw of up.swaps) back.push({ x: sw.x, y: sw.y, dir: sw.dir, from: sw.to, to: sw.from })
    b.upgrade = { prev: up.prev, swaps: back, restoring: true }
    b.clearJobs = []
    b.retryAt = undefined
    g.stuck = undefined
    g.lastLeft = undefined
    g.progressTick = ctx.tick
    return true
  }
  b.clearJobs = []
  for (let k = 0; k < left.length; k++) {
    const id = JF.addUpgradeJob(ctx.faction, olds[k], left[k].to, b.priority)
    if (id !== undefined) b.clearJobs.push(id)
  }
  b.retryAt = ctx.tick + BUILD_ROUND_TICKS
  return true
}

/** B338: a rolled-back upgrade's restore is over: the module is built again (old definition) and the goal fails. */
function endRestore(ctx: Ctx, g: FactoryGoal, how: string): void {
  const b = g.growBuild!
  const node = ctx.f.graph.nodes[g.growth?.node ?? ""]
  if (node !== undefined) {
    node.lifecycle = "built"
    node.builtTick = ctx.tick
  }
  b.upgrade = undefined
  b.retryAt = undefined
  b.phase = "done"
  transitionGoal(g, "failed")
  log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} upgrade rollback ${how} (B338)`)
}

function startGrow(ctx: Ctx, spec: GoalSpec): boolean | "wait" {
  const f = ctx.f
  const gr = spec.growth!
  const node = f.graph.nodes[gr.node]
  if (gr.upgrade === true && node !== undefined && node.lifecycle === "built") return startUpgrade(ctx, gr)
  if (gr.units < 1 || node === undefined || node.lifecycle !== "built") {
    ctx.waiting.push(`${gr.role} short (${string.format("%.3g", gr.have)}/${string.format("%.3g", gr.need)}): cannot expand`)
    return false
  }
  // B249 (bench10 seed 44444): a plan that takes game-hours (a 650-tile belt search) was discarded twice as stale: a
  // growth changed the layout while it planned, and each attempt started over. Once a goal's plan has been discarded
  // so, growths wait while that goal plans again, so it can finish. Codex review: never power or its fuel (a blackout
  // costs more than another attempt).
  // B253 (Codex review): a growth changes the layout too; it waits for a deferred reroute like a new plan.
  const rw = GH.rerouteWaiting(ctx.f, ctx.tick, ctx.config.stallTicks)
  if (rw !== undefined && !NF.servesPower(node, gr.role)) {
    ctx.waiting.push(`${gr.role} growth waits for the reconciler's deferred reroute (${rw}; B253)`)
    return "wait"
  }
  const slow = planning(f)
  if (slow !== undefined && (slow.staleDiscards ?? 0) > 0 && !NF.servesPower(node, gr.role)) {
    ctx.waiting.push(`${gr.role} growth waits for goal ${slow.id}'s plan (discarded as stale before; B249)`)
    return "wait"
  }
  // B98 (seed 2034469): a growth plan can take a minute of game time to compute (a whole-patch mine's move); one that
  // had to wait for a goal still building is not planned again until that goal is done.
  const blocker = f.growWaits?.[gr.node]
  if (blocker !== undefined) {
    // B479: or for a goal (a repair) placing belts it reroutes.
    const held = f.goals.find((x) => x.id === blocker)
    if (held?.status === "building" && !GH.goalStalled(ctx.tick, ctx.config.stallTicks, held)) {
      ctx.waiting.push(`${gr.role} growth waits for ${blocker} to finish placing belts it reroutes (B479)`)
      return "wait"
    }
    if (f.graph.nodes[blocker]?.lifecycle === "building" && !GH.nodeGoalStalled(f, ctx.tick, ctx.config.stallTicks, blocker)) {
      ctx.waiting.push(`${gr.role} growth waits for ${f.graph.nodes[blocker].goal ?? blocker} to finish building`)
      return "wait"
    }
    delete f.growWaits![gr.node]
  }
  const t = storage.terrains?.[f.terrain]
  if (t === undefined) return false
  // M6a.2 (seed 222): ore under a mining module's growth may be worked out since the last scan: look again.
  const gm = LO.findModule(f.layout, gr.node)
  if (gm?.canonical.anchor?.resource !== undefined) {
    const scan = { ...gm.rect }
    for (const area of [...LO.growthUnitRects(gm, gr.units, "head"), ...LO.growthUnitRects(gm, gr.units, "tail"), LO.growthArea(gm) ?? gm.rect]) {
      const right = math.max(scan.x + scan.w, area.x + area.w)
      const bottom = math.max(scan.y + scan.h, area.y + area.h)
      scan.x = math.min(scan.x, area.x)
      scan.y = math.min(scan.y, area.y)
      scan.w = right - scan.x
      scan.h = bottom - scan.y
    }
    for (let cx = math.floor(scan.x / 32); cx <= math.floor((scan.x + scan.w + 2) / 32); cx++) {
      for (let cy = math.floor(scan.y / 32); cy <= math.floor((scan.y + scan.h + 2) / 32); cy++) if (ctx.surface.is_chunk_generated({ x: cx, y: cy })) scanChunk(t, ctx.surface, cx, cy)
    }
  }
  const policy = policyFor(ctx.config)
  // B58 follow-up / 7718665: growth must obey the same underground cap as a normal plan. Before `logistics` that is 1
  // (no undergrounds); otherwise a growth can ghost underground belts with no craftable recipe and deadlock research.
  const tier = GROW.limitUnderground(RT.tiers()[0], maxUndergroundNow(ctx))
  // Codex review (bench15 capped growth): a strip mine may have fewer ore-backed units than its shape allows; a request
  // for all of them would fail outright and, three times over, mark it short. It grows as far as its ore runs.
  if (node.kind === "outpost" && gr.reclaim !== true && gr.units > 1) {
    const ore = GROW.maxExpandable(f.layout, RT.claimView(ctx.faction.name, ctx.faction.surface, terrainView(t), false), prototypeFacts, policy, gr.node)
    if (ore >= 1 && ore < gr.units) gr.units = ore
  }
  const plan = GROW.planGrowth(f.layout, RT.growthClaimView(ctx.faction.name, ctx.surface, terrainView(t)), prototypeFacts, policy, tier, gr.node, gr.units, ctx.entities.pole ?? "small-electric-pole", `poles:g${f.nextGoal}:`, gr.reclaim === true, true, ctx.config.factoryGrowMaxPickup, RI.ridersOf(f.graph, f.layout))
  if (plan.ok) {
    plan.reason = BP.keepPower(ctx.surface, ctx.faction.force, f.layout, plan, RT.growthClaimView(ctx.faction.name, ctx.surface, terrainView(t)), policy, `poles:g${f.nextGoal}:`, ctx.entities.pole ?? "small-electric-pole")
    if (plan.reason !== undefined) plan.ok = false
  }
  if (!plan.ok) {
    f.growthDiagnostics ??= {}
    // B293: the same failure as its last try (the same blocking tile) means nothing around it changed: the growth is
    // blocked now, not after GROW_MAX_FAILS tries. acc10 seed 222: the advanced-circuit row failed "blocked at 23,479"
    // twice, hours apart, then the stage change reset its count; no parallel row came and blue stayed at 5/min.
    const repeated = f.growthDiagnostics[gr.node]?.reason === (plan.reason ?? "unknown")
    f.growthDiagnostics[gr.node] = { tick: ctx.tick, reason: plan.reason ?? "unknown", units: gr.units }
    recordDiagnostic(ctx.faction, { tick: ctx.tick, kind: "planner", decision: "growth-rejected", reason: plan.reason, data: { node: gr.node, role: gr.role, units: gr.units } })
    ctx.waiting.push(`${gr.role} short: expansion failed (${plan.reason})`)
    // D55: a re-claim that finds no better part of the patch is no growth failure (the mine is relocated instead).
    if (gr.reclaim === true) return false
    const c = (f.constraints ??= {})
    const fails = repeated ? ST.GROW_MAX_FAILS : (CS.value(c, "growFails", gr.role) ?? 0) + 1
    CS.setValue(c, "growFails", gr.role, fails)
    // B60: after its growth attempts are spent, this provider is a fixed-capacity member of its group. The design
    // keeps it and adds a parallel provider for the residual; it is never deconstructed.
    if (fails >= ST.GROW_MAX_FAILS) {
      // B262 (Codex review): this rule wants it short too; the sealed-input cleanup must not unmark it.
      CS.remove(c, "sealedShort", gr.role)
      if (CS.add(c, "providerShort", gr.role)) {
        log(`[rival-engineers] faction ${ctx.faction.name}: ${gr.role} stays at its current capacity; planning a parallel provider`)
      }
    }
    // B182 (user, 2026-11-11: the cap stays off): no cluster-1 cap any more. The B60 parallel provider above makes the residual of a module
    // that can't grow; capping the whole cluster shrank every cluster-1 module and compounded (seed 11: 0.092 -> 0.012).
    log(`[rival-engineers] faction ${ctx.faction.name}: ${gr.role} cannot grow by ${gr.units} units (failure ${fails}): ${plan.reason}`)
    return false
  }
  // B293: a planned growth starts the repeat check afresh.
  if (f.growthDiagnostics !== undefined) delete f.growthDiagnostics[gr.node]
  // B52 (seed 3333): a growth that reroutes a connection still being built (its producer or consumer under
  // construction) leaves that goal placing its old copy of the route. Wait for it; no growth failure.
  for (const id of f.graph.edgeOrder) {
    const e = f.graph.edges[id]
    if (e.kind !== "belt" || plan.rerouted.indexOf(e.role) < 0) continue
    for (const end of present(e.from, e.to)) {
      const other = end !== gr.node ? f.graph.nodes[end] : undefined
      if (other === undefined || other.lifecycle !== "building") continue
      // M7c: a stalled goal places nothing, so the growth does not wait for it (it may be what the goal waits for).
      if (GH.nodeGoalStalled(f, ctx.tick, ctx.config.stallTicks, other.id)) continue
      ctx.waiting.push(`${gr.role} growth waits for ${other.goal ?? other.id} to finish building (it reroutes ${e.role})`)
      f.growWaits ??= {}
      f.growWaits[gr.node] = other.id
      return "wait"
    }
  }
  // B479 (`rn60` seed 3891760, 8.8-9.3 h): B52 looks at nodes, and a repair has none. Growth g126 rerouted the iron ore
  // trunk that repair g122 was still placing; g126 met g122's ghosts and g122 met g126's layout, both were abandoned with
  // the old trunk picked up, and iron was short for five game-hours. It waits as another repair would (B180).
  const changed: string[] = []
  for (const e of [...plan.remove, ...plan.add]) if (changed.indexOf(e.owner) < 0 && (f.layout.routes[e.owner] !== undefined || LO.findModule(f.layout, e.owner) !== undefined)) changed.push(e.owner)
  const placing = GH.placingOwners(f, ctx.tick, ctx.config.stallTicks, (id) => RT.getPlannerEntry(id)?.build?.parts)
  const busy = changed.find((o) => placing[o] !== undefined)
  if (busy !== undefined) {
    ctx.waiting.push(`${gr.role} growth waits for ${placing[busy]} to finish placing ${busy} (B479)`)
    f.growWaits ??= {}
    f.growWaits[gr.node] = placing[busy]
    return "wait"
  }
  // B242 (after B52: Codex review, a route still being built is waited for, not counted) (bench seed 3333, game min 199): growing one steel smelter by a unit planned 2584 entities to pick up, half
  // the base, its power plant's coal lines too; the whole base lost power and science stopped for hours. A growth
  // that disrupts more than the cap is refused at once: the module keeps its capacity and the design plans a
  // parallel provider for the rest (B60), which leaves everything built running.
  // B342 (user, 2026-12-06, in-session): the cap counts what the growth interrupts for others (shared trunks, other
  // modules' routes, pole lines), not the module's own entities and routes: those stop only the module being rebuilt.
  const maxPickup = ctx.config.factoryGrowMaxPickup
  const capped = maxPickup > 0 && (gr.reclaim !== true || ctx.config.mineMovesCapped)
  const interrupts = capped ? GROW.interruptingPickups(f.layout, gr.node, plan.remove).length : 0
  // P85 (user, in-session 2026-12-22: approved for testing; B455, `vf28` seed 98765): a worn-out coal mine's move to the
  // next part of its patch picked up 3,530 pieces, the power plants' coal lines among them. Over the cap it is replaced
  // instead (`relocateDepleted`): it keeps producing until the new mine is connected.
  if (gr.reclaim === true && interrupts > maxPickup && capped) {
    ctx.waiting.push(`its move would pick up ${plan.remove.length} entities, ${interrupts} of other flows (cap ${maxPickup}, P85)`)
    log(`[rival-engineers] faction ${ctx.faction.name}: ${gr.role} (${gr.node}) does not move to the next part of its patch: ${plan.remove.length} entities to pick up, ${interrupts} of other flows (cap ${maxPickup}); a new mine replaces it (P85)`)
    return false
  }
  if (interrupts > maxPickup && capped) {
    const c = (f.constraints ??= {})
    CS.setValue(c, "growFails", gr.role, ST.GROW_MAX_FAILS)
    // B262 (Codex review): this rule wants it short too; the sealed-input cleanup must not unmark it.
    CS.remove(c, "sealedShort", gr.role)
    CS.add(c, "providerShort", gr.role)
    recordDiagnostic(ctx.faction, { tick: ctx.tick, kind: "planner", decision: "growth-rejected", reason: "too disruptive", data: { node: gr.node, role: gr.role, units: gr.units, remove: plan.remove.length, interrupts } })
    ctx.waiting.push(`${gr.role} short: its growth would pick up ${plan.remove.length} entities, ${interrupts} of other flows (cap ${maxPickup}); a parallel provider is planned`)
    log(`[rival-engineers] faction ${ctx.faction.name}: ${gr.role} growth by ${gr.units} units would pick up ${plan.remove.length} entities, ${interrupts} of other flows (cap ${maxPickup}); planning a parallel provider instead (B242, B342)`)
    return false
  }
  const priority = GH.servingPriority(f, node, gr.role, ctx.config.powerFirstShare, GH.POWER_JOB_PRIORITY, math.max(GH.growthPriority(f, gr.node, plan.remove.length + plan.add.length, ctx.config.factoryBuildPriority, GH.POWER_JOB_PRIORITY), GH.limitPriority(ctx.config.factoryBuildPriority, ctx.config.partsFollowRank ? GH.limitOf(f, gr.role) : 0)))
  const g: FactoryGoal = {
    id: IDS.goalId(`g${f.nextGoal++}`),
    kind: "grow",
    status: "building",
    nodes: [],
    edges: [],
    techs: [],
    attempts: 1,
    radius: 0,
    createdTick: ctx.tick,
    plannedTick: ctx.tick,
    placed: 0,
    rounds: 0,
    growth: { node: gr.node, units: gr.units },
  }
  EX.handOverStalled(ctx, changed, (o) => transitionGoal(o, "failed"))
  f.goals.push(g)
  const replacesRoutes = plan.remove.some((e) => f.layout.routes[e.owner] !== undefined)
  f.layout = plan.layout
  // B37: the evicted poles are in `plan.remove`; the new lines join the power edges.
  EX.dropPolesFromBuilding(ctx.surface, ctx.faction, f.goals, g, f.layout, RT.getPlannerEntry)
  f.layout.evictedPoles = undefined
  powerEdges(f)
  const m = LO.findModule(f.layout, gr.node)!
  node.capacity = { inputs: m.canonical.rates.inputs, outputs: m.canonical.rates.outputs }
  // B52: a power node's supply grows with it (graph power balance, measured load).
  if (node.kind === "power") node.powerW = LG.rateIn(node.capacity.outputs, "electricity")
  node.module = m.canonical.id
  node.lifecycle = "building"
  node.goal = g.id
  // Their new routes (a splitter tap: its root's too; B503: a covered merge, those of the connection it rides on).
  RI.followRoutes(f.graph, f.layout, plan.job?.covered, plan.rerouted)
  const clearJobs: IDS.JobId[] = []
  const taken: Record<number, boolean> = {}
  for (const e of plan.add) {
    const p = prototypes.entity[e.name]
    const sideways = e.dir === defines.direction.east || e.dir === defines.direction.west
    const w = p !== undefined ? (sideways ? p.tile_height : p.tile_width) : 1
    const h = p !== undefined ? (sideways ? p.tile_width : p.tile_height) : 1
    const x1 = math.floor(e.x - w / 2 + 0.01)
    const y1 = math.floor(e.y - h / 2 + 0.01)
    for (let x = x1; x < x1 + w; x++) for (let y = y1; y < y1 + h; y++) taken[tkey(x, y)] = true
  }
  for (const e of evictSites(ctx.faction, ctx.surface, taken, `goal ${g.id} (grow ${gr.role})`)) clearJobs.push(JF.claimClearJob(ctx.faction, e, priority))
  const old = oldPieces(ctx.surface, ctx.faction, plan.remove)
  // Delay route pickups until compatible replacements stand (B360). For pole-only work, keep D71's pole handover.
  const breakAfter = replacesRoutes ? old : old.filter((e) => e.type === "electric-pole" && !plan.add.some((spec) =>
    prototypes.entity[spec.name]?.type === "electric-pole" && spec.x === e.position.x && spec.y === e.position.y))
  const cutJobs: IDS.JobId[] = []
  const pickUp = (e: LuaEntity): void => {
    const id = JF.addClearJob(ctx.faction, e, priority)
    clearJobs.push(id)
    if (RT.isLine(e.type)) cutJobs.push(id)
  }
  if (!replacesRoutes) for (const e of old) if (breakAfter.indexOf(e) < 0) pickUp(e)
  const reserved = ctx.faction.brain!.reserved
  for (let x = m.rect.x - 1; x <= m.rect.x + m.rect.w; x++) for (let y = m.rect.y - 1; y <= m.rect.y + m.rect.h; y++) reserved[tkey(x, y)] = true
  claimModuleFields(ctx, m)
  for (const rid of f.layout.routeOrder) if (plan.rerouted.indexOf(f.layout.routes[rid].conn) >= 0) for (const k of f.layout.routes[rid].tiles) reserved[k] = true
  // M6a.2: the tiles the growth gave up (old route tiles, the old footprint's margin) are free again.
  resyncReserved(ctx.faction, f.layout)
  const buildOpts = { fuel: { item: ctx.faction.brain!.catalog.fuel, count: 5 }, priority }
  const poleWait: RT.PoleWait = { specs: [], blockers: [] }
  const poleJobs = breakAfter.length === 0 ? [] : replacesRoutes
    ? RT.placeBeforeBreak(ctx.surface, ctx.faction, plan.add.filter((e) => e.owner !== gr.node || prototypes.entity[e.name]?.type === "electric-pole"), clearJobs, old, RT.beforeBreak, buildOpts, poleWait)
    : RT.placeReplacementPoles(ctx.surface, ctx.faction, plan.add, clearJobs, buildOpts, poleWait)
  const staged = poleJobs.length > 0 || poleWait.specs.length > 0
  if (!staged) for (const e of breakAfter) pickUp(e)
  g.growBuild = { phase: staged ? "poles" : "clear", clearJobs, add: plan.add, ghosts: [], placeJobs: [], poleJobs, poleWait, breakAfter: staged ? breakAfter : undefined, priority, cutJobs }
  log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} grows ${gr.role} by ${gr.units} units${priority > ctx.config.factoryBuildPriority ? " ahead of other builds (P78)" : ""}: ${plan.remove.length} entities to pick up, ${plan.add.length} to build, rerouted ${plan.rerouted.join(", ")}${plan.keptWhy !== undefined ? ` (routes not kept: ${plan.keptWhy})` : ""}`)
  return true
}

/**
 * B101 (sweep 628fa29 seed 7718665): before placing `w.add`, trees and rocks in their way are cleared, once (a tree from
 * the next tile reached into a repair's belt tile and its ghost never revived). Returns whether it queued clear jobs.
 */
function clearObstacles(ctx: Ctx, w: { clearJobs: IDS.JobId[]; add: EntitySpec[]; obstacles?: boolean; wetLeft?: number }, priority: number = ctx.config.factoryBuildPriority): boolean {
  // M7d (D83): water under the add's belts and poles is filled first, round by round while each round makes progress.
  const fills = RT.queueFills(ctx.faction, ctx.surface, w.add, priority, w)
  for (const id of fills) w.clearJobs.push(id)
  if (w.obstacles === true) return fills.length > 0
  w.obstacles = true
  let queued = fills.length > 0
  for (const o of obstaclesFor(ctx.surface, w.add, RT.obstacleTypesOf(ctx.faction))) {
    w.clearJobs.push(JF.claimClearJob(ctx.faction, o, priority))
    queued = true
  }
  return queued
}

/** Exported for tests. */
export function updateGrowing(ctx: Ctx, g: FactoryGoal): void {
  const b = g.growBuild!
  const board = ctx.faction.board
  if (ctx.config.finishCutGrowths) {
    const n = GH.finishCut(b, board.jobs, GH.goalPriority({ restores: true }, ctx.config.factoryBuildPriority, GH.POWER_JOB_PRIORITY))
    if (n !== undefined) log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} has cut a standing belt: its ${n} open jobs go first (P102)`)
  }
  if (b.phase === "poles") {
    // B375 (`b374s33` seed 3333, 10.7 h): pieces placed before the pick-up (D71 b, B360) are progress, as clear jobs are
    // (D82 a). Repair g145 placed 968 of them and still read as stalled, so B180 held nothing for it and another repair
    // rerouted the same port under it; g145's next stamp met the new ghosts.
    let placed = 0
    for (const id of b.poleJobs ?? []) if (getJob(board, id)?.status === "done") placed++
    if (placed > (b.polesDone ?? 0)) g.progressTick = ctx.tick
    b.polesDone = placed
    if (RT.stagedPolesPending(ctx.surface, ctx.faction, b, { fuel: { item: ctx.faction.brain!.catalog.fuel, count: 5 }, priority: b.priority })) return
    for (const e of b.breakAfter ?? []) {
      if (!e.valid) continue
      const id = JF.claimClearJob(ctx.faction, e, b.priority ?? ctx.config.factoryBuildPriority)
      b.clearJobs.push(id)
      if (b.cutJobs !== undefined && RT.isLine(e.type)) b.cutJobs.push(id)
    }
    b.breakAfter = undefined
    b.poleWait = undefined
    b.phase = "clear"
    return
  }
  if (b.phase === "clear") {
    let cleared = 0
    let open = false
    for (const id of b.clearJobs) {
      const j = getJob(board, id)
      if (j?.status === "done") cleared++
      else if (j !== undefined && j.status !== "failed") open = true
    }
    // D82 a (Codex review): a finished clear or swap job is progress, so a long upgrade is not taken for a stall.
    if (cleared > (b.cleared ?? 0)) g.progressTick = ctx.tick
    b.cleared = cleared
    // B285 (`acc8` seed 222): an upgrade's swap jobs waited 4.6 game-hours for steel furnaces nobody could make. Its
    // rounds only count once the jobs are through, so it never rolled back, and as the active growth it held every other
    // growth (the steam block's too, so all production). Open jobs with no progress for `stall-ticks` roll it back.
    if (b.upgrade !== undefined && GH.upgradeStalled(g, open, ctx.tick, ctx.config.stallTicks)) {
      // B461: its items are in stock, only the crew was busy: it goes ahead of other builds once.
      if (FU.hurryStockedUpgrade(ctx.faction, g, ctx.config.supplyMinTake, ctx.tick, GH.goalPriority({ restores: true }, ctx.config.factoryBuildPriority, GH.POWER_JOB_PRIORITY))) return
      g.reason = `upgrade made no progress for ${ctx.config.stallTicks} ticks: ${failureReasons(ctx, b.clearJobs)}`
      upgradeUnfinished(ctx, g, true)
      return
    }
    if (open) return
    if (upgradeUnfinished(ctx, g)) {
      b.cleared = 0
      return
    }
    if (b.retryAt !== undefined && ctx.tick < b.retryAt) return
    if (clearObstacles(ctx, b, b.priority)) return
    // One planned-key map for the stamp and its failure check (nothing changes a layout in between).
    const planned = EX.lazyPlanned(ctx.faction, ctx.f.layout)
    const d = applyDiff(ctx.surface, ctx.faction, [], b.add, { fuel: { item: ctx.faction.brain!.catalog.fuel, count: 5 }, priority: b.priority ?? ctx.config.factoryBuildPriority }, ctx.f.layout, planned)
    for (const gh of d.ghosts) b.ghosts.push(gh)
    for (const id of d.placeJobs) b.placeJobs.push(id)
    // B99: say so (a clear job that failed leaves its entity standing, and the goal ends with nothing placed).
    // B138 (random seed 1212121): two route belts could not be ghosted, but the growth still reported "grew" because
    // the failed specs were only logged. Retry them with backoff; after `build-stuck-rounds`, abandon the growth like a
    // stuck ghost instead of silently finishing with a hole.
    b.failed = d.failed
    b.failedSpecs = d.failedSpecs
    // B509 (`ae06fix` seed 3333, 9.8 h): old belts under this growth's undergrounds had pick-up jobs nobody waited for. Ten
    // rounds of 30 s passed before the crew got there, and an ore line's growth was given up with its old belts gone.
    for (const id of d.clearJobs) b.clearJobs.push(id)
    if (d.failed.length > 0) {
      // B144: a blocker a retry cannot clear rejects this growth at once (same cleanup as the stuck-round exit below).
      // B407 (`rx12` seed 8646103, 5.5 h): a growth has already picked up what it replaces. g84 had taken out 529 pieces
      // of an ore trunk's mine when one piece found "no blocker", and was abandoned at once. With nothing named in the way
      // it retries like a leftover ghost, and is abandoned after `build-stuck-rounds`.
      const hard = EX.hardGhostFailure(ctx.surface, ctx.faction, ctx.f.layout, d.failedSpecs ?? [], planned)
      if (hard?.unnamed === true) log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} retries: ${hard.reason}`)
      if (hard !== undefined && !hard.unnamed) {
        EX.recordBadBuild(ctx.faction, g.nodes.map((n) => n.role), hard.tiles, ctx.tick, `grow: ${hard.reason}`)
        for (const gh of b.ghosts) if (gh.valid) destroyEntity(gh)
        b.phase = "done"
        transitionGoal(g, "failed")
        const node = ctx.f.graph.nodes[g.growth?.node ?? ""]
        if (node !== undefined) {
          node.lifecycle = "built"
          node.builtTick = ctx.tick
        }
        // A repair goal reuses `growBuild` without `growth` (rerouteInPlace): only a real growth has a node to cap.
        // B512: keyed by role, as every reader looks it up. Under the node's id nothing saw it, and the next growth was
        // built past the unit this one never placed: its machines got no inputs for the rest of the run.
        if (node !== undefined) CS.setValue((ctx.f.constraints ??= {}), "growFails", node.role, ST.GROW_MAX_FAILS)
        log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} growth blocked: ${hard.reason}`)
        return
      }
      g.rounds++
      g.lastRound = ctx.tick
      g.reason = `${d.failed.length} ghosts could not be created (round ${g.rounds}): ${d.failed.slice(0, 4).join("; ")}`
      log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} cannot place ${d.failed.length}: ${d.failed.slice(0, 4).join("; ")}`)
      b.retryAt = ctx.tick + BUILD_ROUND_TICKS
      // B402 (`fx10` seed 3333, 3.7-8 h): a retired bootstrap furnace stood under one of growth g48's underground belts
      // ("blocked: stale; at: stone-furnace"). "Stale" is retryable because the site's retire job or a build's clear job
      // picks the part up, but the clear job (B345 `evictSites`) only ran for tiles under leftover *ghosts*, and this
      // ghost could never be created: 10 rounds, BUILD STUCK, and the growth was abandoned after it had already picked up
      // the old coal belts. The root coal trunk kept a hole and every coal consumer downstream starved (fail fast at 8 h).
      // A failed piece's tiles get the same eviction as a leftover ghost's.
      const under: Record<number, boolean> = {}
      for (const e of d.failedSpecs ?? []) for (const k of EX.specTiles(e)) under[k] = true
      for (const e of evictSites(ctx.faction, ctx.surface, under, `goal ${g.id}'s unplaced pieces`)) b.clearJobs.push(JF.claimClearJob(ctx.faction, e, b.priority ?? ctx.config.factoryBuildPriority))
      if (stuckRound(ctx, g, d.failed.length)) {
        for (const gh of b.ghosts) if (gh.valid) destroyEntity(gh)
        b.phase = "done"
        transitionGoal(g, "failed")
        const node = ctx.f.graph.nodes[g.growth?.node ?? ""]
        if (node !== undefined) {
          node.lifecycle = "built"
          node.builtTick = ctx.tick
          CS.setValue((ctx.f.constraints ??= {}), "growFails", node.role, ST.GROW_MAX_FAILS)
        }
      }
      return
    }
    b.retryAt = undefined
    b.failedSpecs = undefined
    b.phase = "place"
    return
  }
  let done = 0
  let open = false
  for (const id of b.placeJobs) {
    const j = getJob(board, id)
    if (j?.status === "done") done++
    else if (j !== undefined && j.status !== "failed") open = true
  }
  if (done > g.placed) {
    ctx.faction.brain!.steps += done - g.placed
    g.placed = done
    g.progressTick = ctx.tick
  }
  if (open) return
  if (LIFT.restoreLifted(g, ctx.faction, b.ghosts, () => RT.layoutEntityKeys(ctx.f.layout))) return
  const left = b.ghosts.filter((gh) => gh.valid)
  if (left.length > 0) {
    if (ctx.tick - (g.lastRound ?? 0) < BUILD_ROUND_TICKS) return
    g.lastRound = ctx.tick
    g.rounds++
    g.reason = `${left.length} ghosts left (round ${g.rounds}): ${failureReasons(ctx, b.placeJobs)}`
    if (stuckRound(ctx, g, left.length)) {
      // B20: a growth that keeps failing to place is abandoned: its leftover ghosts go, the module counts as built with
      // what stands, and it is not grown again this stage.
      for (const gh of left) if (gh.valid) destroyEntity(gh)
      b.phase = "done"
      transitionGoal(g, "failed")
      const node = ctx.f.graph.nodes[g.growth?.node ?? ""]
      if (node !== undefined) {
        node.lifecycle = "built"
        node.builtTick = ctx.tick
        CS.setValue((ctx.f.constraints ??= {}), "growFails", node.role, ST.GROW_MAX_FAILS)
      }
      return
    }
    const fake = { placeJobs: [] as IDS.JobId[], fuel: { item: ctx.faction.brain!.catalog.fuel, count: 5 }, priority: b.priority ?? ctx.config.factoryBuildPriority, phase: "place" }
    replanGhosts(ctx, g, fake as never, left, ctx.f.layout)
    b.placeJobs = fake.placeJobs
    return
  }
  b.phase = "done"
  transitionGoal(g, "done")
  g.builtTick = ctx.tick
  // B375: edges whose routes this build placed are measured again before any remedy judges them.
  const rebuilt: Record<string, boolean> = {}
  for (const s of b.add) rebuilt[s.owner] = true
  LG.markEdgesBuilt(ctx.f.graph, rebuilt, ctx.tick)
  if (g.growth === undefined) {
    // A reconciler repair: its pieces are back.
    mark(ctx.faction, `${g.kind}-built`)
    log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} (${g.kind}) done at tick ${ctx.tick} (${g.placed} placements)`)
    return
  }
  const node = ctx.f.graph.nodes[g.growth.node]
  if (node !== undefined) {
    node.lifecycle = "built"
    node.builtTick = ctx.tick
  }
  mark(ctx.faction, "grow-built")
  log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} grew ${node?.role ?? `${g.growth.node} (no longer in the graph)`} at tick ${ctx.tick}`)
}

function roleToId(f: FactoryState, g: FactoryGoal, role: string): IDS.ModuleId | undefined {
  for (const n of g.nodes) if (n.role === role) return n.id
  return LG.nodeByRole(f.graph, role)?.id
}

function nodeByRoleIn(f: FactoryState, role: string) {
  return LG.nodeByRole(f.graph, role)
}

function failedBefore(f: FactoryState, kind: GoalKind): number {
  let n = 0
  for (const g of f.goals) if (g.kind === kind && g.status === "failed" && !g.deferred) n++
  return n
}

function planGoal(ctx: Ctx, g: FactoryGoal): void {
  const f = ctx.f
  g.attempts++
  const modules: ModuleRequest[] = []
  for (const n of g.nodes) {
    // B393: a mine that fits no known patch at its designed size tries smaller ones (merged by the next design, B60).
    const fallbacks = DS.mineFallbackParams(prototypeFacts, n.generator, n.params).map((p) => makeModule(n.generator, p))
    modules.push({ id: n.id, def: makeModule(n.generator, n.params), newSite: n.newSite, need: n.need, fallbacks: fallbacks.length > 0 ? fallbacks : undefined })
  }
  const connections: ConnectionRequest[] = []
  // B78: a node folded into another module (a shared mine) connects through that module's ports. New nodes of this
  // goal are not in the layout yet: they keep their own ids.
  const inLayout = (id: string): boolean => LO.findModule(f.layout, id) !== undefined || g.nodes.some((n) => n.id === id)
  // B575: a mine built before its belt can be laid stands where that belt will start.
  g.nodes.forEach((n, i) => {
    const next = n.feedsNext?.[0]
    const to = next !== undefined ? roleToId(f, g, next.to) : undefined
    if (next !== undefined && to !== undefined) modules[i].toward = { port: next.port, to: { module: LG.connectModule(f.graph, to, inLayout) ?? to, port: next.toPort } }
  })
  for (const e of g.edges) {
    const fromNode = roleToId(f, g, e.from)
    const toNode = roleToId(f, g, e.to)
    const from = fromNode !== undefined ? LG.connectModule(f.graph, fromNode, inLayout) ?? fromNode : undefined
    const to = toNode !== undefined ? LG.connectModule(f.graph, toNode, inLayout) ?? toNode : undefined
    if (from === undefined || to === undefined) continue
    connections.push({ id: IDS.connectionId(e.role), from: { module: from, port: e.fromPort }, to: { module: to, port: e.toPort }, rate: e.rate, belt: g.plainBelts === true ? RT.tiers()[0].belt : e.belt, upgrade: e.upgrade, merge: e.merge === true, beside: string.find(`,${string.gsub(ctx.config.factoryBesideItems, "%s", "")[0]},`, `,${e.item},`, 1, true)[0] !== undefined || undefined, fluid: OIL.fluidConnection(e.item, ctx.entities.pole ?? "small-electric-pole") })
  }
  // D62: plan regions stay in the home zone, plus the ground explored past it: an outpost's arm strip, or for a goal
  // with a mine every outpost's radar reach and strip.
  // A mine's candidate patches are cheap to enumerate (no placement scan), so a mine goal always searches all known
  // ground: the radius ladder only exists to bound the expensive scan, and spending attempts to widen it three times
  // before looking at a patch that was already known just costs plans (1376111: "1 of 1 patches tried", four times).
  const mine = modules.some((m) => m.def.site === "resource-patch" || m.def.generator === "pumpjack-field")
  // B369 (`b368` seed 11): a shore is a fixed site too. The spawn check finds water within `spawn-water-radius` of the
  // spawn, but plans centre on the hub (the starting patches' middle, 70 tiles away there): the lake lay 141 tiles from
  // it, outside the 112-tile region, and every steam block and water pump failed "no shore site" until fail-fast.
  const shore = modules.some((m) => m.def.site === "shore")
  const r = mine ? EX.mineRadius(ctx) : shore ? EX.homeRadius(ctx) : math.min(g.radius, EX.homeRadius(ctx))
  let region = EX.planRegion(ctx, g, r)
  // M7d.5: a roboport stays near its grid point, or the network's logistic areas stop touching.
  if (g.anchor !== undefined) region = { x: math.floor(g.anchor.x - g.anchor.window), y: math.floor(g.anchor.y - g.anchor.window), w: 2 * g.anchor.window, h: 2 * g.anchor.window }
  // B120: a blue-chain goal can connect to an oil field placed by an earlier goal far outside the home zone.
  // Scan the known ground between that source and the new consumers so its pipe route does not see UNKNOWN.
  for (const c of connections) {
    if (c.fluid === undefined || c.from === undefined) continue
    const source = LO.findModule(f.layout, c.from.module)
    if (source !== undefined) {
      region = Arms.rectUnion(region, source.rect)
      const port = LO.findPort(source, c.from.port)
      if (port !== undefined) {
        const outside = LO.portOutside(source, port)
        // A source built many goals ago may have a stale terrain chunk (a removed ghost is still OWN there).
        // Rescan its exit before routing from it; the live surface is authoritative for this tile.
        markDirty(ctx.surface.name, { x: outside.x - 1, y: outside.y - 1 }, { x: outside.x + 2, y: outside.y + 2 })
        const verifiedFree: Record<number, boolean> = {}
        for (let d = -1; d < 4; d++) {
          const x = outside.x + (d < 0 ? 0 : DX[d])
          const y = outside.y + (d < 0 ? 0 : DY[d])
          if (ctx.surface.can_place_entity({ name: c.fluid.pipe, position: { x: x + 0.5, y: y + 0.5 }, force: ctx.faction.force })) verifiedFree[tkey(x, y)] = true
        }
        c.fluid.verifiedFree = verifiedFree
      }
    }
  }
  // Every goal attempt (and a goal that failed before, retried as a new goal) starts the cluster somewhere else, so a
  // retry is not the same plan again: the hub, then 24 tiles off it in turn (deterministic).
  const tries = g.attempts - 1 + MAX_PLAN_ATTEMPTS * failedBefore(f, g.kind)
  const offsets = [[0, 0], [24, 0], [0, 24], [-24, 0], [0, -24], [24, 24], [-24, -24], [24, -24], [-24, 24]]
  const off = offsets[tries % offsets.length]
  // D62: an outpost's radar goes at its arm target, a little off it on a retry (a cliff or water there).
  const center = g.anchor !== undefined ? { x: math.floor(g.anchor.x), y: math.floor(g.anchor.y) } : g.site !== undefined ? { x: g.site.x + off[0] / 2, y: g.site.y + off[1] / 2 } : { x: f.center.x + off[0], y: f.center.y + off[1] }
  // M7c: a pumpjack field is generated from a real field and placed on it; with none known, the goal explores for one.
  // M7c.8: wells of the layout's fields (planned too) and of this goal's earlier fields are taken.
  const takenWells = OIL.moduleWells(f.layout.modules.map((x) => x.canonical))
  // M7d.5: fields whose pumpjack provider had no pole path are not offered again.
  for (const [wk, wv] of pairs(f.badWells ?? {})) takenWells[wk as string] = wv as boolean
  const moduleRects = f.layout.modules.map((x) => x.rect)
  // B156: a fixed field box must not cover a tile the layout already claims. `layField` shrank only away from module
  // rects, so a field could still cover a port reservation, a route or another module's interaction tile, and
  // `placeFixed` then failed the whole plan at the first one ("occupied at x,y"). Match `placementClaimConflict`:
  // poles give way, every other claim is hard. B400: so is ground the plan's view reads as a structure from claims alone
  // (a module's reserved margin ring, another faction's claim): `placeFixed` rejects it the same way.
  const byClaims = RT.claimBlocked(ctx.faction.name, ctx.surface.name)
  function claimed(this: void, x: number, y: number): boolean {
    const k = tkey(x, y)
    const occ = f.layout.occ[k]
    if (occ !== undefined && !LO.isPoleTag(occ)) return true
    if (f.layout.reserved[k] !== undefined || f.layout.routeOcc[k] !== undefined) return true
    if (f.layout.mine !== undefined && f.layout.mine[k] !== undefined) return true
    return byClaims(x, y)
  }
  // A goal with two crude providers must not lay its second field over the first field's box: only the wells were
  // taken, so both boxes landed on the same patch and the second module failed at its fixed spot (B156).
  const fieldBoxes: Rect[] = []
  for (const m of modules) {
    if (m.def.generator !== "pumpjack-field") continue
    const n = g.nodes.find((x) => x.id === m.id)!
    const resource = (n.params.resource as string | undefined) ?? "crude-oil"
    const field = OIL.fieldModule(ctx.surface, ctx.faction.force, region, EX.chunkKnownFor(ctx, g), center, resource, n.need, (n.params.pumpjack as string | undefined) ?? "pumpjack", (params) => makeModule("pumpjack-field", { ...params, pole: n.params.pole }), takenWells, [...moduleRects, ...fieldBoxes, ...EX.badBuildRects(ctx.faction, [n.role], ctx.tick)], claimed)
    if (field === undefined) {
      transitionGoal(g, "failed")
      g.deferred = true
      g.reason = `exploring for ${resource}: no ${resource} field within the plan region`
      // B319: not held by a search of another kind: B53's pause.
      if (!EX.exploreFor(ctx, g, resource) && ctx.config.factorySiteRetryMinutes > 0) {
        f.siteRetry ??= {}
        f.siteRetry[g.kind] = ctx.tick + ctx.config.factorySiteRetryMinutes * 3600
        log(`[rival-engineers] faction ${ctx.faction.name}: SITE RETRY PAUSE (B319): ${g.kind} goal ${g.id} found no ${resource} field while the search for ${f.explore?.resource ?? "?"} runs; no ${g.kind} goal plans until tick ${f.siteRetry[g.kind]}`)
      }
      return
    }
    m.def = field.def
    m.at = field.at
    // The field may lie in charted-but-unscanned chunks; scan its ground and the corridor from the plan centre before
    // the pole step sees UNKNOWN there.
    RT.requestCorridor(storage.terrains?.[f.terrain], center, field.at)
    OIL.moduleWells([field.def], takenWells)
    fieldBoxes.push({ x: field.at.x, y: field.at.y, w: field.def.footprint.w, h: field.def.footprint.h })
    EX.knowRect(f, { x: field.at.x, y: field.at.y, w: field.def.footprint.w, h: field.def.footprint.h })
  }
  // B320: an outpost's arm target or an anchored cell is where the plan must be, not where the base grows.
  const request: PlanRequest = { modules, connections, installedDraw: LG.installedRouteDraw(f.graph), center, region, poles: ctx.entities.pole ?? "small-electric-pole", pinnedCenter: g.site !== undefined || g.anchor !== undefined || undefined }
  // B210: the pole step joins built poles as the game wired them (network, copper wires), not by reach.
  request.builtPoles = BP.builtPoles(ctx.surface, ctx.faction.force)
  // B63: a consumer whose input port boxed a plan in gets a wider window for this whole plan (see wideJoin).
  for (const e of g.edges) if (CS.has(f.constraints, "wideJoin", CS.portKey(e.to, e.toPort))) request.windowScale = 3
  // D57 (c): patches earlier plans' mines found no room on.
  if (f.deadPatches !== undefined) request.deadPatches = { ...f.deadPatches }
  // Tunnel crossings may not rebuild routes other goals are still building (their ghosts are out already): a plan's
  // build parts, and the routes a growth, reroute or repair rebuilds (its entities' owners). Inline: factory.lua is at
  // its main-chunk local limit.
  const busy: Record<string, boolean> = {}
  for (const o of f.goals) {
    if (o === g || o.status !== "building") continue
    const other = o.plan !== undefined ? RT.getPlannerEntry(o.plan) : undefined
    for (const rid of other?.build?.parts?.routes ?? []) busy[rid] = true
    for (const e of [...(o.growBuild?.add ?? []), ...(o.rework?.add ?? []), ...(other?.build?.extraAdd ?? [])]) {
      if (e.owner !== undefined && string.sub(e.owner, 1, 6) === "route:") busy[e.owner] = true
    }
  }
  request.busyRoutes = []
  for (const [id] of pairs(busy)) request.busyRoutes.push(id as string)
  request.busyRoutes.sort()
  // D38: temporary cells keep TEMP_CLEARANCE tiles off every existing module, so they never box in a port the real
  // factory still has to connect (seed 11: cells next to the labs' pack input made production unroutable).
  if (g.kind === "temp") request.avoid = f.layout.modules.map((m) => ({ x: m.rect.x - TEMP_CLEARANCE, y: m.rect.y - TEMP_CLEARANCE, w: m.rect.w + 2 * TEMP_CLEARANCE, h: m.rect.h + 2 * TEMP_CLEARANCE }))
  // B144: a role whose plan failed on a blocker a retry cannot clear starts its next attempt away from that tile.
  const bad = EX.badBuildRects(ctx.faction, g.nodes.map((n) => n.role), ctx.tick)
  if (bad.length > 0) request.avoid = [...(request.avoid ?? []), ...bad]
  // B324 (b322r3333, 96 give-ups): and its connections' routes avoid their own bad tiles (route-only goals have no nodes).
  request.routeAvoid = {}
  for (const e of g.edges) {
    const rs = EX.badBuildRects(ctx.faction, [e.role], ctx.tick)
    if (rs.length > 0) request.routeAvoid[IDS.connectionId(e.role)] = rs
  }
  const id = `${ctx.faction.name}:${g.id}:${g.attempts}`
  if (RT.getPlannerEntry(id) !== undefined) RT.removePlan(id)
  const maxUnderground = maxUndergroundNow(ctx)
  request.compare = compareOptions(ctx, g, maxUnderground)
  // P44 (b): whole-patch mines join several drill rows only with splitters.
  request.splitters = unresearchedTech(ctx, "splitter") === undefined
  // Splitter taps: recorded B2 taps, or a shared fuel producer (M6) feeding several consumers.
  let sharedProducer = false
  const fromCount: Record<string, number> = {}
  for (const e of g.edges) fromCount[e.from] = (fromCount[e.from] ?? 0) + 1
  for (const [, n] of pairs(fromCount)) if ((n as number) > 1) sharedProducer = true
  // B19: a new consumer of a built producer taps its route.
  for (const e of g.edges) {
    const p = LG.nodeByRole(f.graph, e.from)
    if (p === undefined) continue
    for (const id of f.graph.edgeOrder) if (f.graph.edges[id].kind === "belt" && f.graph.edges[id].from === p.id) sharedProducer = true
  }
  // B84: or a connection whose source port already starts a route in the layout, whatever node owns that route (a mine
  // another role was folded into, B78): point-to-point cannot start a second route there (vps-b77/eecca19 2229258:
  // 8 failures "port n6.out already feeds a route").
  if (!sharedProducer) for (const c of connections) if (c.from !== undefined && LO.portFeedsRoute(f.layout, c.from)) sharedProducer = true
  const topology = (f.taps !== undefined && next(f.taps)[0] !== undefined) || sharedProducer ? "splitter-tap" : undefined
  RT.startPlan({ id, surface: ctx.faction.surface, force: ctx.faction.force, faction: ctx.faction.name, request, terrain: f.terrain, baseFaction: ctx.faction.name, maxUnderground, topology, known: EX.knownGround(ctx, g) })
  g.plan = id
  transitionGoal(g, "planning")
  log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} (${g.kind}) attempt ${g.attempts}: ${g.nodes.length} modules, ${connections.length} connections, region radius ${r}`)
}

/** The technology that unlocks a belt tier's underground (`what` = "underground") or splitter, if not researched yet. */
function unresearchedTech(ctx: Ctx, what: "underground" | "splitter"): string | undefined {
  const entity = RT.tiers()[0]?.[what]
  if (entity === undefined) return undefined
  const tech = prototypeFacts.unlockedBy(prototypeFacts.recipeForItem(entity) ?? entity)
  return tech !== undefined && !ctx.force.technologies[tech]?.researched ? tech : undefined
}

/**
 * D36 / B2: what to compare a production or mall plan against while the technology that unlocks undergrounds
 * (splitters) is not researched and not already decided: the same placement routed with undergrounds; and, for items
 * this goal makes in several point-to-point producers (and no earlier goal makes, except the power node's fuel), one
 * producer feeding the others' consumers through splitter taps.
 */
function compareOptions(ctx: Ctx, g: FactoryGoal, maxUnderground: number | undefined): CompareOptions | undefined {
  const f = ctx.f
  const c = ctx.config
  if (g.kind !== "production" && g.kind !== "mall") return undefined
  const opts: CompareOptions = { workFactor: c.plannerCompareWorkFactor, minWork: c.plannerCompareMinWork }
  if (c.logisticsUndergroundMinSaving > 0 && maxUnderground !== undefined && f.needUndergrounds === undefined && unresearchedTech(ctx, "underground") !== undefined) {
    opts.undergrounds = { tiers: RT.tiers() }
  }
  if (c.logisticsSplitterCompare && c.logisticsSplitterMinSaving > 0 && f.needSplitters === undefined && policyFor(c).topology !== "splitter-tap" && unresearchedTech(ctx, "splitter") !== undefined) {
    const count: Record<string, number> = {}
    for (const n of g.nodes) count[n.item] = (count[n.item] ?? 0) + 1
    const items: string[] = []
    for (const n of g.nodes) {
      if (count[n.item] < 2 || items.indexOf(n.item) >= 0) continue
      let earlier = false
      for (const other of LG.nodesOf(f.graph)) if (other.item === n.item && NF.nodeServes(other) !== "power") earlier = true
      if (!earlier) items.push(n.item)
    }
    if (items.length > 0) opts.splitters = { items }
  }
  return opts.undergrounds !== undefined || opts.splitters !== undefined ? opts : undefined
}

/** Undergrounds only once they can be crafted (`logistics`): 1 (none) before. */
function maxUndergroundNow(ctx: Ctx): number | undefined {
  const ug = RT.tiers()[0]?.underground
  const ugRecipe = ug !== undefined ? (prototypeFacts.recipeForItem(ug) ?? ug) : undefined
  return ugRecipe !== undefined && ctx.force.recipes[ugRecipe]?.enabled ? undefined : 1
}

function updateGoals(ctx: Ctx): void {
  const f = ctx.f
  for (const g of f.goals) {
    const active = g.status === "planning" || g.status === "building"
    if (g.status === "planning") updatePlanning(ctx, g)
    else if (g.status === "building" && g.growBuild !== undefined) updateGrowing(ctx, g)
    else if (g.status === "building") updateBuilding(ctx, g)
    if (active && g.status === "failed" && g.deferred !== true) FU.failGoalRebuilds(ctx, g)
  }
}

function updatePlanning(ctx: Ctx, g: FactoryGoal): void {
  const f = ctx.f
  const entry = g.plan !== undefined ? RT.getPlannerEntry(g.plan) : undefined
  if (entry === undefined) {
    transitionGoal(g, "failed")
    g.reason = "plan lost"
    return
  }
  if (entry.phase === "scan" || entry.phase === "plan") return
  for (const [k, v] of pairs(entry.job?.deadPatches ?? {})) {
    f.deadPatches ??= {}
    f.deadPatches[k as string] = v as string
  }
  // Planned against a terrain scan: another faction (or a player) may have claimed or built on its ground since.
  const contest = entry.phase === "done" ? contested(ctx, entry) : undefined
  // D36: a finished plan, or one that failed to route without undergrounds but routes with them (infinitely shorter).
  if ((entry.phase === "done" || entry.phase === "failed") && contest === undefined && deferForLogistics(ctx, g, entry)) return
  if (entry.phase === "failed" || contest !== undefined) {
    const why: string[] = []
    const roles: Record<string, string> = {}
    for (const n of g.nodes) roles[n.id] = n.role
    // D69: typed failures (old saved jobs carry text only: "other").
    const failures: { key: string; failure: PlanFailure }[] = []
    for (const [k, v] of pairs(entry.job?.failures ?? {})) {
      const m = string.match(k as string, "^module:(.*)$")[0]
      why.push(`${m !== undefined ? `module ${m} (${roles[m] ?? "?"})` : k}: ${v}`)
      failures.push({ key: k as string, failure: entry.job?.failed?.[k as string] ?? { kind: "other", reason: v as string } })
    }
    // B400: a fixed-spot module (a pumpjack field on its wells) that found a blocker at its spot: the next field choice for
    // its role keeps off that tile (`badBuildRects` into `OIL.fieldModule`), so the retry is a different box or field,
    // not the same spot again.
    for (const x of failures) {
      const mid = string.match(x.key, "^module:(.*)$")[0]
      if (x.failure.at !== undefined && mid !== undefined && roles[mid] !== undefined) EX.recordBadBuild(ctx.faction, [roles[mid]], [x.failure.at], ctx.tick, x.failure.reason)
    }
    const failureFacts: FR.FailedPlanFacts = {
      failures,
      edges: g.edges.map((e) => ({ role: e.role, from: e.from, to: e.to, toPort: e.toPort, item: e.item })),
      nodes: g.nodes.map((n) => ({ id: n.id, role: n.role, item: n.item })),
      provider: (role) => {
        const n = nodeByRoleIn(f, role)
        return n === undefined ? undefined : n.lifecycle === "built" ? "built" : "planned"
      },
      portFed: (to, port, conn) => {
        const id = roleToId(f, g, to)
        return id !== undefined && portFedByOther(f.layout, { module: id, port }, conn)
      },
      aliasOf: (id) => entry.job?.alias[id],
      fallbackFor: (item) => ctx.config.factoryFuelFallback && (ST.fallbackProducers(f, [item])?.[item]?.length ?? 0) > 0,
      untappable: (role) => CS.has(f.constraints, "noTap", role),
      failedFeeds: ctx.config.banFailedFeedOnly ? (role) => CS.feedsFrom(f.constraints, "providerNoTap", role) : undefined,
      connected: (role) => {
        const n = nodeByRoleIn(f, role)
        if (n === undefined) return false
        for (const id of f.graph.edgeOrder) {
          const e = f.graph.edges[id]
          if (e.kind === "belt" && e.from === n.id) return true
        }
        return false
      },
    }
    // P80: the goals an urgent one waits for go ahead of other builds too (power is above them already).
    const hurryHolders = (): void => {
      if (g.restores !== true) return
      for (const e of g.edges) {
        const id = failures.some((x) => x.key === e.role) ? (f.sealHolds?.[e.from] ?? f.sealHolds?.[CS.portKey(e.to, e.toPort ?? "")])?.goal : undefined
        const by = id !== undefined ? f.goals.find((o) => o !== g && o.status === "building" && o.id === id) : undefined
        if (by === undefined || by.kind === "power" || by.hurried === true) continue
        const n = GH.hurryGoal(ctx.faction.board.jobs, by, GH.goalPriority({ restores: true }, ctx.config.factoryBuildPriority, GH.POWER_JOB_PRIORITY), by.plan !== undefined ? RT.getPlannerEntry(by.plan)?.build : undefined, by.growBuild)
        log(`[rival-engineers] faction ${ctx.faction.name}: goal ${by.id} goes ahead of other builds: urgent goal ${g.id} waits for its route (P80, ${n} jobs raised)`)
      }
    }
    // B316 (b315 seed 222: g18/g28 learned "no tap"/"no merge" from B314's refusal, for good): a route that may only
    // start or merge on another goal's unbuilt route holds its provider (B291's seal hold) until that goal has built; when
    // nothing else failed, the goal waits instead of failing.
    let busyOnly = failures.length > 0
    for (const x of failures) {
      if (x.failure.kind !== "busy") {
        busyOnly = false
        continue
      }
      const e = g.edges.find((y) => y.role === x.key)
      const by = e === undefined ? undefined : (GH.routeHolder(f, g, e.from, e.to, (id) => {
        const b = RT.getPlannerEntry(id)?.build
        return [...(b?.parts?.routes ?? []), ...(b?.extraAdd ?? []).filter((x) => x.owner !== undefined).map((x) => x.owner)]
      }) ?? f.goals.find((o) => o !== g && o.status === "building" && o.edges.some((y) => y.from === e.from || y.to === e.to)) ?? f.goals.find((o) => o !== g && o.status === "building"))
      if (e !== undefined && by !== undefined) (f.sealHolds ??= {})[e.from] ??= { goal: by.id, tick: ctx.tick }
    }
    if (busyOnly) {
      RT.removePlan(entry.id)
      const blocked: Record<string, boolean> = {}
      for (const x of failures) blocked[x.key] = true
      const free = contest === undefined ? GH.withoutBusyEdges(g, blocked) : undefined
      if (free === undefined) {
        transitionGoal(g, "failed")
        g.deferred = true
        g.busyWait = true
      }
      hurryHolders()
      if (free !== undefined) {
        // B442: planned again at once without them; each round leaves out at least one, so this ends.
        log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} goes on with ${free.length} of ${g.edges.length} connections; left out for now: ${why.join("; ")} (B442)`)
        g.edges = free
        g.plan = undefined
        g.attempts--
        planGoal(ctx, g)
        return
      }
      g.reason = `waits for a route another goal is still building: ${why.join("; ")}`
      log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} ${g.reason} (B316)`)
      return
    }
    if (FU.rebuildsForGoal(f, g).length > 0) {
      if (contest !== undefined) why.push(contest)
      g.reason = why.join("; ")
      RT.removePlan(entry.id)
      g.plan = undefined
      log(`[rival-engineers] faction ${ctx.faction.name}: D103 goal ${g.id} attempt ${g.attempts} failed: ${g.reason}`)
      if (g.attempts >= MAX_PLAN_ATTEMPTS) transitionGoal(g, "failed")
      else {
        if (contest === undefined) g.radius = math.floor(g.radius * 1.5)
        planGoal(ctx, g)
      }
      return
    }
    const learned = FR.learnFromFailure(failureFacts)
    const added: FR.Replan[] = []
    for (const l of learned) {
      if (!CS.add((f.constraints ??= {}), l.kind, l.key)) continue
      added.push(l.replan)
      if (l.say !== undefined) log(`[rival-engineers] faction ${ctx.faction.name}: ${l.say}`)
    }
    if (contest !== undefined) why.push(contest)
    g.reason = why.join("; ")
    // eff2 seed 3333 (13-14 h): before a replan at once too; six of those into one port left nothing to replay.
    // With frame dumps on (soaks), keep the failed layout for tools/render (--graph over the nearest frame).
    // The plan's input too (for a T1 replay: mod/unit/fixtures).
    if (ctx.config.frameDumpIntervalTicks > 0) {
      const name = `rival-engineers/failed-plans/${ctx.faction.name}/${g.id}-a${g.attempts}-t${ctx.tick}`
      RT.exportGraph(entry, `${name}.graph.json`)
      // Region radius 384 plans (a far mine or a late cluster) are 768 tiles across: export those up to 800 tiles a side
      // too, or a failure there leaves nothing to replay (B85 and 1376111 needed capture runs). M7c: 3,000, so a plan
      // reaching a remote oil field (~900 tiles from the hub on seed 11) is captured with the base. 5,000: seed 222's crude
      // fields lay ~2,100 tiles out (region 1355×4525), and its sealed field starts left nothing to replay.
      RT.exportPlanInput(entry, `${name}.input.lua`, 5000)
    }
    const replan = FR.strongestReplan(added)
    if (replan !== undefined) {
      // Planned again at once without that tap / with one provider per consumer / without that merge.
      RT.removePlan(entry.id)
      transitionGoal(g, "failed")
      g.deferred = true
      g.reason = `replan ${replan === "a mine of its own" ? "with a mine of its own" : replan === "parallel providers" ? "with parallel providers" : replan} for ${g.reason}`
      // B212: say so, or the goal vanishes from the log (m7-b208 seed 44444: g162 planned 33 game-minutes, then nothing).
      log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} plan failed (attempt ${g.attempts}), planned again at once: ${g.reason}`)
      return
    }
    log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} plan failed (attempt ${g.attempts}): ${g.reason}`)
    RT.removePlan(entry.id)
    // B57/B61: a sealed consumer port is authoritative even while relocation waits. Mark it now, so the next design
    // plans no provider for a port that cannot receive one.
    // B281 (`acc6`/`acc7` seed 3333, labs' blue input): a port already given a wider window (`wideJoin`) and walled in
    // again is enclosed for good: wider windows never proved the seal (the floods met), each search failed anyway, at up
    // to 13.5M work units a window, and the goal looped (B279). Treat the edge-cut proof as enclosure: `noFeed`, then
    // relocation (B57/B256) move the consumer instead.
    for (const subject of FR.escalateWidenedSeals(entry.job?.evidence ?? [], (port) => {
      const n = f.graph.nodes[port.module]
      return n !== undefined && CS.has(f.constraints, "wideJoin", CS.portKey(n.role, port.port))
    })) log(`[rival-engineers] faction ${ctx.faction.name}: B281 ${subject}: its consumer port is walled in again after a wider window (goal ${g.id}): treated as sealed`)
    markSealedNoFeed(ctx, entry.job?.evidence ?? [], g)
    // B63: a consumer's own input port was proved boxed in (or the window cut it). Re-plan this goal with a wider route
    // window first: the blockage was built by the plan's other routes under the narrow window, so widening a single
    // connection rescues nothing while the wider plan routes (seed 1376111: 265k work, vs 50k spent failing).
    if (contest === undefined) {
      let widened = false
      // B387: a built consumer's port that failed for good in rip mode without a seal proof is widened the same way.
      const failedSubjects: Record<string, boolean> = {}
      for (const x of failures) failedSubjects[x.key] = true
      // A plan stopped by the work cap (B279, the only "plan" failure key) failed every connection it had not routed yet.
      if (failedSubjects["plan"] === true && entry.job !== undefined) {
        for (const ev of entry.job.evidence ?? []) {
          if (ev.kind === "route" && entry.job.layout.routes[IDS.routeId(`route:${ev.subject}`)] === undefined) failedSubjects[ev.subject] = true
        }
      }
      for (const port of FR.unprovenWalledGoals(f.layout, entry.job?.evidence ?? [], failedSubjects)) {
        const n = f.graph.nodes[port.module]
        if (n === undefined || CS.has(f.constraints, "noFeed", CS.portKey(n.role, port.port))) continue
        if (!CS.add((f.constraints ??= {}), "wideJoin", CS.portKey(n.role, port.port))) continue
        widened = true
        log(`[rival-engineers] faction ${ctx.faction.name}: ${n.role} has its ${port.port} port walled in without a seal proof (goal ${g.id}, B387); its plans will use a wider route window`)
      }
      for (const ev of entry.job?.evidence ?? []) {
        // B157: a pipe failure carries the same evidence shape, but `wideJoin` only widens a belt window; the pipe
        // retry works inside its own plan, so do not queue a no-op constraint (and a misleading log).
        if (ev.kind !== "route" || ev.mode === "pipe" || ev.sealed === undefined || ev.sealed.side !== "goal") continue
        const n = f.graph.nodes[ev.sealed.port.module]
        if (n === undefined) continue
        // B256: a port the faction's own layout seals (marked `noFeed` above) is not widened: it relocates instead.
        if (CS.has(f.constraints, "noFeed", CS.portKey(n.role, ev.sealed.port.port))) continue
        if (!CS.add((f.constraints ??= {}), "wideJoin", CS.portKey(n.role, ev.sealed.port.port))) continue
        widened = true
        log(`[rival-engineers] faction ${ctx.faction.name}: ${n.role} has its ${ev.sealed.port.port} port boxed in (goal ${g.id}); its plans will use a wider route window`)
      }
      if (widened) {
        transitionGoal(g, "failed")
        g.deferred = true
        g.reason = `replan with a wider route window: ${g.reason}`
        return
      }
    }
    // B57: a built module's open input proved walled in: no plan can feed it, so it moves and the goal plans again.
    const moved = contest === undefined ? relocateSealed(ctx, g, entry.job?.evidence ?? []) : undefined
    if (moved !== undefined) {
      transitionGoal(g, "failed")
      g.deferred = true
      g.reason = `replan after relocating ${moved}: ${g.reason}`
      return
    }
    // B585 (`full10` seed 3333, 5.5-6 h): its move waits for another goal, so this one waits too (B291 held new goals only:
    // g102 and g103 spent three more plans each on the same walled-in inlet, and 8 failures in a row stopped the game).
    // Only when nothing else failed: another failure needs its own remedy below.
    const sealHeld = GH.sealHeld(f, ctx.tick, ctx.config.stallTicks)
    let sealWait: string | undefined
    for (const x of contest !== undefined ? [] : failures) {
      sealWait = GH.heldBy({ kind: g.kind, edges: g.edges.filter((e) => e.role === x.key) }, sealHeld)
      if (sealWait === undefined) break
    }
    if (sealWait !== undefined) {
      hurryHolders()
      transitionGoal(g, "failed")
      g.deferred = true
      g.busyWait = true
      g.reason = `${sealWait}: ${g.reason}`
      log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} waits: ${sealWait} (B585)`)
      return
    }
    // A plan can prove that the faction's *known* ground is exhausted (no free ore patch in the region, every known
    // patch full, no site for this kind). Retrying cannot help; only more world or a different place can. That is a
    // knowledge failure, not a design failure, so it acts on the FIRST attempt rather than burning MAX_PLAN_ATTEMPTS
    // plans on the search-radius ladder (seed 1376111 died one attempt short of its first exploration), it keeps the
    // goal (`deferred`, attempts intact) instead of replacing it with a freshly minted id, and it pauses its kind (or
    // the ore search) so one exhausted site cannot become a run of failures on new goals.
    // B184 (user, 2026-11-11): a steam block that found no shore is planned inland, fed by a water pump (which needs only
    // a small shore anywhere a pipe reaches). Replan at once; a pump that finds no shore either pauses as before.
    if (contest === undefined) {
      let inland = false
      for (const x of failures) {
        const id = string.match(x.key, "^module:(.*)$")[0]
        const n = id !== undefined ? g.nodes.find((m) => m.id === id) : undefined
        // B403 (`fx10` seed 1212121, 9.4-11.6 h): the surplus burner `oil-complex~4>burner` failed 8 plans "no feasible
        // position" (fail fast): placement had tried its nearest shore points and found every one built out, which it
        // reports as no-position (M7c.8 `deadSites`), so this inland fallback, keyed on no-site, never ran. Either way the
        // block has no usable shore.
        if ((x.failure.kind !== "no-site" && x.failure.kind !== "no-position") || n === undefined || n.generator !== "steam-block" || n.params?.water === "pipe") continue
        if (CS.add((f.constraints ??= {}), "inlandPower", n.role)) inland = true
        log(`[rival-engineers] faction ${ctx.faction.name}: ${n.role} found no shore (goal ${g.id}): planned as an inland steam block fed by a water pump (B184)`)
      }
      if (inland) {
        transitionGoal(g, "failed")
        g.deferred = true
        g.reason = `replan with an inland steam block: ${g.reason}`
        return
      }
    }
    const gone = contest === undefined && g.site === undefined ? EX.exhausted(failures.map((x) => x.failure)) : undefined
    if (gone !== undefined) {
      transitionGoal(g, "failed")
      g.deferred = true
      if (gone.kind === "site") {
        // B580: designed again at once if that gives solar; else power stays steam and the pause below holds.
        if (g.kind === "power" && FR.waterless(failures, g.nodes) && FU.solarForWater(ctx, g, designContext(ctx))) {
          g.reason = `no water for steam, solar instead: ${g.reason}`
          return
        }
        // B53 (user, 2026-10-20): no site in the region (e.g. no shore for a steam block) stays true for a while.
        if (ctx.config.factorySiteRetryMinutes > 0) {
          f.siteRetry ??= {}
          f.siteRetry[g.kind] = ctx.tick + ctx.config.factorySiteRetryMinutes * 3600
          log(`[rival-engineers] faction ${ctx.faction.name}: SITE RETRY PAUSE (B53): ${g.kind} goal ${g.id} found no ${gone.what} site (${g.reason}); no ${g.kind} goal plans for ${ctx.config.factorySiteRetryMinutes} game-min, until tick ${f.siteRetry[g.kind]} (setting factory-site-retry-minutes)`)
        }
        g.reason = `paused: ${g.reason}`
        return
      }
      g.reason = `exploring for ${gone.what}: ${g.reason}`
      // B185 (user, 2026-11-11; trigger proposed): no known patch for a steam block's fuel supply: new power comes from
      // solar fields (built steam blocks keep their capacity) until the exploration finds more patches of it.
      for (const x of failures) {
        const id = string.match(x.key, "^module:(.*)$")[0]
        const n = id !== undefined ? g.nodes.find((m) => m.id === id) : undefined
        if (n === undefined || NF.nodeServes(n) !== "power" || n.generator === "steam-block" || (x.failure.kind !== "no-patch" && x.failure.kind !== "no-position")) continue
        if (!CS.has(f.constraints, "solarPower", gone.what)) log(`[rival-engineers] faction ${ctx.faction.name}: no ${gone.what} for ${n.role} (goal ${g.id}): new power comes from solar fields (B185)`)
        CS.setValue((f.constraints ??= {}), "solarPower", gone.what, ST.patchCount(ctx.faction.brain!.patches, gone.what))
      }
      // B319 (b318s11 seed 11, 4.7 h): a search of another kind (crude for production) does not hold this goal's kind;
      // a power goal whose only coal patch was full failed 152 times back to back (solar needs batteries, so crude). It
      // waits with B53's pause instead.
      if (!EX.exploreFor(ctx, g, gone.what) && ctx.config.factorySiteRetryMinutes > 0) {
        f.siteRetry ??= {}
        f.siteRetry[g.kind] = ctx.tick + ctx.config.factorySiteRetryMinutes * 3600
        log(`[rival-engineers] faction ${ctx.faction.name}: SITE RETRY PAUSE (B319): ${g.kind} goal ${g.id} found no ${gone.what} while the search for ${f.explore?.resource ?? "?"} runs; no ${g.kind} goal plans until tick ${f.siteRetry[g.kind]}`)
      }
      return
    }
    // M7c.8: a radar outpost whose pole line can't reach the base (seed 11: lakes 90-300 tiles wide across the E and S
    // arms) fails the same way on every attempt: the region radius doesn't bound the pole search. It fails at once, so
    // the exploration tries the next arm instead of spending 4 plans per arm (8 failed plans in a row stopped the soak).
    const fixedSite = g.site !== undefined || g.kind === "power" || g.nodes.some((n) => n.generator === "mining-outpost" || n.generator === "pumpjack-field" || n.generator === "water-pump" || n.generator === "steam-block")
    // B192: a roboport goal plans in its grid cell's fixed window (CELL_WINDOW): a wider radius searches the same tiles.
    const cannotHelp = FR.retryCannotHelp(fixedSite, failures) || (g.kind === "robots" && failures.length > 0 && !failures.some((x) => x.failure.kind !== "no-position"))
    // B481: at the region cap a wider radius plans the same region again: the same failure twice is the last attempt.
    const thisFail: FR.FailedAttempt = { reason: g.reason ?? "", revision: entry.job?.sourceRevision, region: { ...entry.request.region } }
    const repeated = contest === undefined && FR.sameFailure(g.lastFail, thisFail)
    g.lastFail = contest === undefined ? thisFail : undefined
    if (repeated && g.attempts < MAX_PLAN_ATTEMPTS) log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} failed twice the same way in the same region: not planned again (B481)`)
    if (g.attempts >= MAX_PLAN_ATTEMPTS || cannotHelp || repeated) {
      if (cannotHelp) FU.markUnreachableMinePatches(ctx, g.id, entry.job!.layout, g.nodes.map((n) => n.id), entry.job!.sitePatches)
      // B315: a pinned crude field whose own pipe found no path on every attempt is not chosen again.
      else {
        const roles = FR.unroutableFields(failures, g.nodes.filter((n) => n.generator === "pumpjack-field").map((n) => n.role))
        if (roles.length > 0) FU.markUnreachableMinePatches(ctx, g.id, entry.job!.layout, g.nodes.filter((n) => roles.indexOf(n.role) >= 0).map((n) => n.id), entry.job!.sitePatches, "has no pipe path out")
        // B467: a new mine on ground no belt leads off is not placed on that patch again.
        const cut = FR.cutOffMines(failures, entry.job?.evidence ?? [], g.nodes.filter((n) => n.generator === "mining-outpost").map((n) => n.role))
        if (cut.length > 0) FU.markUnreachableMinePatches(ctx, g.id, entry.job!.layout, g.nodes.filter((n) => cut.indexOf(n.role) >= 0).map((n) => n.id), entry.job!.sitePatches, "has no belt path out")
      }
      // An idle provider an earlier layer goal built for a route that never came is moved, so the design plans it again
      // with that route toward its (built) consumer instead of leaving it unconnected.
      for (const role of FR.idleProviderMoves(failureFacts)) {
        const n = nodeByRoleIn(f, role)
        if (n === undefined || LO.findModule(f.layout, n.id) === undefined) continue
        FU.relocate(ctx, n, `idle provider ${role}`, `has no route to its built consumer after ${g.attempts} plans (goal ${g.id})`)
      }
      transitionGoal(g, "failed")
      // B191 (trigger user-approved in-session, 2026-11-11): a steam block's fuel route found no path after every plan: solar, as B185's no-patch.
      const fuel = ctx.faction.brain!.catalog.fuel
      // B580: the pump's shores are all built out (B403), or its pipe found no path, on every plan.
      const dry = g.kind === "power" && (FR.waterless(failures, g.nodes) || FR.unreachableFuel(failureFacts, "water", NF.rolePower).length > 0)
      const solar = dry && FU.solarForWater(ctx, g, designContext(ctx))
      for (const role of FR.unreachableFuel(failureFacts, fuel, NF.rolePower)) {
        if (!CS.has(f.constraints, "solarPower", fuel)) log(`[rival-engineers] faction ${ctx.faction.name}: no path for ${fuel} to ${role} after ${g.attempts} plans (goal ${g.id}): new power comes from solar fields (B191)`)
        CS.setValue((f.constraints ??= {}), "solarPower", fuel, ST.patchCount(ctx.faction.brain!.patches, fuel))
      }
      // B53 (user, 2026-10-20): no site in the region (e.g. no shore for a steam block) stays true for a while: goals of
      // this kind wait `factory-site-retry-minutes` instead of planning again at once, forever.
      if (!solar && (dry || failures.some((x) => x.failure.kind === "no-site")) && ctx.config.factorySiteRetryMinutes > 0) {
        f.siteRetry ??= {}
        f.siteRetry[g.kind] = ctx.tick + ctx.config.factorySiteRetryMinutes * 3600
        log(`[rival-engineers] faction ${ctx.faction.name}: SITE RETRY PAUSE (B53): ${g.kind} goal ${g.id} failed all ${g.attempts} plans (${g.reason}; region radius up to ${g.radius}); no ${g.kind} goal plans for ${ctx.config.factorySiteRetryMinutes} game-min, until tick ${f.siteRetry[g.kind]} (setting factory-site-retry-minutes)`)
      }
      // Planned without undergrounds and boxed in: research them before the next try (see needUndergrounds).
      const ug = RT.tiers()[0]?.underground
      const tech = ug !== undefined ? prototypeFacts.unlockedBy(prototypeFacts.recipeForItem(ug) ?? ug) : undefined
      if ((g.kind === "production" || g.kind === "mall") && f.needUndergrounds === undefined && tech !== undefined && !ctx.force.technologies[tech]?.researched && entry.maxUnderground !== undefined) {
        f.needUndergrounds = tech
        log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} failed ${g.attempts} plans without undergrounds: ${tech} is now a prerequisite of production`)
      }
      return
    }
    // A contested plan retries in the same region: the terrain now shows the claim.
    if (contest === undefined) g.radius = math.floor(g.radius * 1.5)
    planGoal(ctx, g)
    return
  }
  const prepared = preparePlanDelta({
    sourceRevision: entry.job!.sourceRevision,
    facts: prototypeFacts,
    layout: entry.job!.layout,
    baseModules: entry.job!.baseModules,
    baseRoutes: entry.job!.baseRoutes,
    addedPoles: entry.job!.poleJob?.added,
    expanded: entry.job!.expanded,
    covered: entry.job!.covered,
  }, f.layout)
  if (prepared.status === "rejected") {
    const decision = prepared.code === "stale-base-revision" ? "stale-plan-rejected" : "invalid-plan-delta"
    recordDiagnostic(ctx.faction, { tick: ctx.tick, kind: "planner", goal: g.id, plan: entry.id, decision, reason: prepared.detail })
    if (prepared.code === "invalid-layout-claims") reportOrphanClaims(ctx, g, prepared.problems)
    log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} discards plan ${entry.id} (${prepared.code}): ${prepared.detail}`)
    RT.removePlan(entry.id)
    g.plan = undefined
    g.reason = `${prepared.code}: ${prepared.detail}`
    if (prepared.code === "stale-base-revision") {
      g.attempts-- // A concurrent logical change is not a failed planning attempt.
      g.staleDiscards = (g.staleDiscards ?? 0) + 1
    }
    else if (g.attempts >= MAX_PLAN_ATTEMPTS) {
      transitionGoal(g, "failed")
      return
    }
    planGoal(ctx, g)
    return
  }
  adoptPlan(ctx, g, prepared.delta)
}

/**
 * D36 / B2: a finished plan that compared itself with undergrounds / splitter taps. When an alternative is shorter by
 * at least the setting, the goal is given up (deferred, not a failure) and the technology becomes a prerequisite of
 * production and mall goals; the next design plans the same goal again once it is researched (with splitter taps for
 * the recorded consumers). Returns true when deferred.
 */
function deferForLogistics(ctx: Ctx, g: FactoryGoal, entry: NonNullable<ReturnType<typeof RT.getPlannerEntry>>): boolean {
  const results: CompareResult[] = entry.job?.compare?.results ?? []
  if (results.length === 0) return false
  const f = ctx.f
  const d = logisticsFirst(results, ctx.config.logisticsUndergroundMinSaving, ctx.config.logisticsSplitterMinSaving)
  const research = d.undergrounds || d.splitters
  f.compares ??= []
  f.compares.push({ goal: `${g.id}-a${g.attempts}`, tick: ctx.tick, research, why: d.why })
  if (f.compares.length > 20) f.compares.shift()
  log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} logistics comparison: ${d.why.join("; ")}${research ? "" : ": build the plan as it is"}`)
  if (!research) return false
  const ugTech = d.undergrounds ? unresearchedTech(ctx, "underground") : undefined
  const spTech = d.splitters ? unresearchedTech(ctx, "splitter") : undefined
  if (ugTech !== undefined) f.needUndergrounds = ugTech
  if (spTech !== undefined) {
    f.needSplitters = spTech
    const roles: Record<string, string> = {}
    for (const n of g.nodes) roles[n.id] = n.role
    f.taps ??= {}
    for (const [item, consumers] of pairs(d.taps)) {
      const list = f.taps[item as string] ?? []
      for (const id of consumers as string[]) {
        const role = roles[id]
        if (role !== undefined && list.indexOf(role) < 0) list.push(role)
      }
      f.taps[item as string] = list
    }
  }
  if (ctx.config.frameDumpIntervalTicks > 0) RT.exportPlanInput(entry, `rival-engineers/plans/${ctx.faction.name}/${g.id}-a${g.attempts}-t${ctx.tick}-deferred.input.lua`)
  RT.removePlan(entry.id)
  transitionGoal(g, "failed")
  g.deferred = true
  g.reason = `research first: ${present(ugTech, spTech).join(", ")} (${d.why.join("; ")})`
  log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} deferred: ${g.reason}`)
  return true
}

/** The new parts of a finished plan on ground another faction claimed or something foreign stands on, if any. */
function contested(ctx: Ctx, entry: NonNullable<ReturnType<typeof RT.getPlannerEntry>>): string | undefined {
  const job = entry.job!
  const parts: BuildParts = { modules: [], routes: [], poles: [] }
  for (const m of job.layout.modules) if (!job.baseModules[m.id]) parts.modules.push(m.id)
  for (const id of job.layout.routeOrder) if (!job.baseRoutes[id]) parts.routes.push(id)
  for (const id of job.poleJob?.added ?? []) parts.poles.push(id)
  const keys = BL.partTiles(job.layout, parts)
  const claims: Record<string, number> = {}
  let n = 0
  for (const k of keys) {
    const owner = claimOwner(ctx.faction.name, ctx.faction.surface, k)
    if (owner === undefined) continue
    claims[owner] = (claims[owner] ?? 0) + 1
    n++
  }
  const foreign = foreignEntitiesOn(ctx.surface, ctx.faction.force, keys)
  if (n === 0 && foreign.length === 0) return undefined
  const who: string[] = []
  for (const name of storage.factionOrder) if (claims[name] !== undefined) who.push(`${claims[name]} tiles claimed by faction ${name}`)
  if (foreign.length > 0) who.push(`${foreign.length} foreign entities (${foreign[0].name} of ${foreign[0].force.name} at ${foreign[0].position.x},${foreign[0].position.y})`)
  return `contested: ${who.join(", ")}`
}

/**
 * A validated plan delta becomes the faction's layout; its new parts become graph nodes and edges and are built.
 *
 * The phases run in this fixed order. Everything before `f.layout = layout` is pure or diagnostic; after that the
 * function creates Factorio entities and jobs, which cannot be rolled back. The delta is already prepared and
 * validated (revision, indexes, claim owners, logical and claim evidence) by `updatePlanning`, so no decision is made
 * here that the prepared evidence does not already carry:
 *   1. explore bookkeeping and the plan-input frame dump (reads only);
 *   2. swap the persistent layout and add the logical nodes, belt edges and power edges from the delta;
 *   3. pick up bootstrap sites and pole lines the plan's ground evicts (world effects);
 *   4. reserve the taken ground for the bootstrap and claim the new mines' ore fields;
 *   5. start the build job from the delta's physical parts, then add the completed mines' entities.
 * The record in `f.adoption` (adoption-intent.ts) marks the phases. A Lua error part-way leaves it persisted; the next
 * tick sees the goal still planning and re-runs adoption, whose phases are made safe to repeat (idempotent graph adds,
 * evictions and reservations; `entry.build` is reused; completed-mine entities are deduped). The record is cleared at
 * the commit point (the goal becoming `building`).
 */
function adoptPlan(ctx: Ctx, g: FactoryGoal, delta: PlanDelta): void {
  const f = ctx.f
  const entry = RT.getPlannerEntry(g.plan!)!
  const job = entry.job!
  const layout = delta.layout
  const intent = AR.begin(ctx.faction, f, g, entry.id, ctx.tick)
  EX.exploreDone(ctx, g)
  // With frame dumps on (soaks), every adopted plan's input too (before its layout becomes the base): plan-replay
  // fixtures for planner changes (D36 / B2).
  if (ctx.config.frameDumpIntervalTicks > 0) RT.exportPlanInput(entry, `rival-engineers/plans/${ctx.faction.name}/${g.id}-a${g.attempts}-t${ctx.tick}.input.lua`, 3000)
  job.layout = layout
  f.layout = layout
  const parts = delta.add
  for (const n of g.nodes) {
    const m = LO.findModule(layout, n.id)
    const def = m?.canonical ?? makeModule(n.generator, n.params)
    const util = n.capacity > 0 ? math.min(1, n.need / n.capacity) : 1
    const node: LogicalNode = {
      id: n.id,
      role: n.role,
      kind: n.kind,
      module: def.id,
      alias: m === undefined && job.alias[n.id] !== undefined ? IDS.moduleId(job.alias[n.id]) : undefined,
      generator: n.generator,
      recipe: def.recipe,
      item: n.item,
      capacity: { inputs: def.rates.inputs, outputs: def.rates.outputs },
      planned: {
        inputs: n.inputs.map((p) => ({ item: p.item, perSecond: p.rate })),
        outputs: [{ item: n.item, perSecond: n.kind === "labs" ? n.need : math.min(n.need, n.capacity) }],
      },
      powerW: n.kind === "power" ? n.capacity : n.powerW * util,
      lifecycle: "building",
      status: "unknown",
      goal: g.id,
      createdTick: ctx.tick,
      homeCluster: n.homeCluster,
      family: n.family,
      serves: n.serves,
      generatedStock: n.generatedStock,
      feedsNext: n.feedsNext,
    }
    LG.addNode(f.graph, node)
  }
  for (const e of g.edges) {
    const from = roleToId(f, g, e.from)
    const to = roleToId(f, g, e.to)
    if (from === undefined || to === undefined) continue
    const physical = [...(delta.logical.routesByConn[e.role] ?? [])]
    LG.addEdge(f.graph, { id: `e:${e.role}`, role: e.role, kind: "belt", item: e.item, from, fromPort: e.fromPort, to, toPort: e.toPort, plannedRate: e.rate, headroomRate: e.headroomRate, physical, belt: layout.routes[physical[physical.length - 1]]?.belt ?? e.belt, overflow: e.decision.action !== "none" ? e.decision.action : undefined })
  }
  for (const rw of delta.reworked) {
    const r = layout.routes[rw.route]
    const edge = LG.edgeByRole(f.graph, r.conn)
    if (edge !== undefined && r.fluid === undefined) edge.belt = r.belt
  }
  powerEdges(f, delta.logical.poleLines)
  AR.advance(intent, "state")
  // B15 / D51: bootstrap mining sites on the plan's ground make way (picked up first, rebuilt elsewhere).
  // B23 / D52: a whole-patch mine's claim covers its unbuilt footprint too; a site standing on it would block the
  // mine's completion (m6a2-b21l, seed 222: the mall's iron line found the patch full of retired sites). The delta
  // prepared the new parts' tiles and those claims together.
  const taken: Record<number, boolean> = {}
  for (const k of delta.claims.takenTiles) taken[k] = true
  const evicted = evictSites(ctx.faction, ctx.surface, taken, `goal ${g.id} (${g.kind})`)
  // B37: pole lines the plan's modules and routes took are picked up (ghosts cancelled at once); the plan's pole step
  // joined what they powered again. A pole the new lines place at the same spot stays.
  const relaid: Record<string, boolean> = {}
  for (const p of layout.poles ?? []) {
    relaid[`${p.name}@${p.x},${p.y}`] = true
    relaid[`${p.x},${p.y}`] = true
  }
  const queued: Record<number, boolean> = {}
  for (const e of evicted) if (e.valid && e.unit_number !== undefined) queued[e.unit_number] = true
  // D71 (b): built evicted poles are picked up once the plan's new poles stand (make before break, `RT.startBuild`).
  // B207: but one on the tile of a new pole of another kind (a medium pole replacing a small one) is cleared before
  // the ghosts: its replacement can't stand while it does (b205-222: 10 rounds, then the goal gave up its location).
  const breakAfter: LuaEntity[] = []
  for (const p of layout.evictedPoles ?? []) {
    if (relaid[`${p.name}@${p.x},${p.y}`]) continue
    const at = { x: p.x + 0.5, y: p.y + 0.5 }
    const built = WK.findEntities(ctx.surface, { name: p.name, position: at, force: ctx.faction.force, limit: 1 })[0]
    if (built !== undefined && !queued[built.unit_number!]) {
      queued[built.unit_number!] = true
      if (relaid[`${p.x},${p.y}`]) evicted.push(built)
      else breakAfter.push(built)
    }
    for (const gh of WK.findEntities(ctx.surface, { ghost_name: p.name, position: at, force: ctx.faction.force, limit: 1 })) destroyEntity(gh)
  }
  EX.dropPolesFromBuilding(ctx.surface, ctx.faction, f.goals, g, layout, RT.getPlannerEntry)
  if ((layout.evictedPoles?.length ?? 0) > 0) log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} evicts ${layout.evictedPoles!.length} poles (B37)`)
  f.layout.evictedPoles = undefined
  AR.advance(intent, "world")
  // The bootstrap keeps its sites and hand-mining off the planned tiles.
  const reserved = ctx.faction.brain!.reserved
  for (const k of BL.partTiles(layout, parts)) reserved[k] = true
  for (const id of parts.modules) {
    const m = LO.findModule(layout, id)!
    for (let x = m.rect.x - 1; x <= m.rect.x + m.rect.w; x++) for (let y = m.rect.y - 1; y <= m.rect.y + m.rect.h; y++) reserved[tkey(x, y)] = true
    claimModuleFields(ctx, m)
  }
  resyncReserved(ctx.faction, layout)
  AR.advance(intent, "build")
  const fuel = ctx.faction.brain!.catalog.fuel
  // A resumed adoption reuses the build job this plan already started instead of duplicating its clear targets.
  const b = entry.build ?? RT.startBuild(entry, { fuel: { item: fuel, count: 5 }, priority: g.kind === "power" ? GH.powerPriority(f, ctx.config.powerFirstShare, ctx.config.factoryBuildPriority, GH.POWER_JOB_PRIORITY) : GH.goalPriority(g, ctx.config.factoryBuildPriority, GH.POWER_JOB_PRIORITY), parts, clear: evicted, breakAfter })
  // P80: what the build clears and swaps goes with it; its pieces wait for them.
  const jobPriority = b.priority ?? ctx.config.factoryBuildPriority
  // B23: a request that completed a built whole-patch mine (wholePatchCandidate): the mine is a base module, so its
  // new entities are not in `parts`. Build them the growth way: evict and clear what stands on the new ground, then
  // ghost and place (`stepBuild` stamps `extraAdd` once the clear is done). The out port of a completed mine is the
  // partial mine's, so no routes move. A resumed adoption skips entities it already queued in `extraAdd`.
  const alreadyAdded: Record<string, boolean> = {}
  for (const s of b.extraAdd ?? []) alreadyAdded[`${s.name}@${s.x},${s.y}`] = true
  for (const completion of delta.mineCompletions) {
    const add: EntitySpec[] = []
    for (const s of completion.entities) {
      if (alreadyAdded[`${s.name}@${s.x},${s.y}`]) continue
      const found = WK.findEntities(ctx.surface, { name: s.name, position: { x: s.x, y: s.y }, force: ctx.faction.force, limit: 1 })
      if (found.length > 0) continue
      add.push(s)
    }
    if (add.length === 0) continue
    const mineTaken: Record<number, boolean> = {}
    for (const s of add) mineTaken[tkey(math.floor(s.x), math.floor(s.y))] = true
    for (const e of evictSites(ctx.faction, ctx.surface, mineTaken, `goal ${g.id} (${g.kind}) mine completion`)) AR.queueClear(ctx.faction, b, e, jobPriority)
    for (const e of RT.obstaclesUnder(ctx.surface, layout, { modules: [completion.module], routes: [], poles: [] }, RT.blastUnlocked(ctx.faction))) AR.queueClear(ctx.faction, b, e, jobPriority)
    // B25: the completion's new entities replace the faction's own earlier structures on their tiles (pole lines
    // and routes placed before the mine's claim): pick them up first, then ghost. The reconcile layer turns the
    // broken edge into a repair goal.
    // B66 (5387208): the entity's whole footprint, not its centre tile: a completed drill's outer rows kept a later
    // route's belts and its ghost could never be placed.
    for (const s of add) {
      const p = prototypes.entity[s.name]
      const side = s.dir === defines.direction.east || s.dir === defines.direction.west
      const w = p !== undefined ? (side ? p.tile_height : p.tile_width) : 1
      const h = p !== undefined ? (side ? p.tile_width : p.tile_height) : 1
      const r = { x: math.floor(s.x - w / 2 + 0.01), y: math.floor(s.y - h / 2 + 0.01), w, h }
      for (const e of WK.findEntities(ctx.surface, { type: ["electric-pole", ...RT.LINE_PIECES], force: ctx.faction.force, area: { left_top: { x: r.x + 0.05, y: r.y + 0.05 }, right_bottom: { x: r.x + r.w - 0.05, y: r.y + r.h - 0.05 } } })) {
        // B37: an evicted pole is already queued.
        if (e.unit_number !== undefined && queued[e.unit_number]) continue
        if (e.unit_number !== undefined) queued[e.unit_number] = true
        AR.queueClear(ctx.faction, b, e, jobPriority)
      }
    }
    // B47: one plan can complete several shared mines; each one's entities join the list (seed 3333: g14 completed n6
    // and n18, n18's list replaced n6's, and n6's poles, the only link to two new modules, were never built).
    b.extraAdd = [...(b.extraAdd ?? []), ...add]
    log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} completes the shared mine ${completion.module}: ${add.length} entities to build`)
  }
  // Tunnel crossings (`planner/tunnel.ts`): a built route this plan's belts cross is rebuilt on those tiles the
  // mine-completion way. Its old belts there are picked up first (the clear phase), then its underground ends are
  // ghosted with the plan's own parts (`extraAdd`), so the crossing belt and the pair go up together.
  const removed: LuaEntity[] = []
  const tapped: LuaEntity[] = []
  for (const rw of delta.reworked) {
    let cleared = 0
    // eff1 seed 11: a tier upgrade swaps each piece in place (fast-replace) so the line keeps running; only what is not
    // a like-for-like swap is picked up first. A failed swap leaves the old piece, which the stale-piece check before
    // stamping picks up (`stepBuild`), as before.
    const t = BL.tierSwaps(rw.remove, rw.add, (name) => prototypes.entity[name]?.type)
    let swapped = 0
    if (ctx.config.beltSwapsBackground && RT.onlySwaps(layout, b.parts, t)) {
      swapped = JF.addBackgroundSwaps(ctx.faction, ctx.surface, t.swaps, ctx.config.factoryBuildPriority)
      for (const s of t.remove) for (const e of WK.findEntities(ctx.surface, { name: s.name, position: { x: s.x, y: s.y }, force: ctx.faction.force, limit: 1 })) tapped.push(e)
      log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} reworks ${rw.route}: ${swapped} pieces swapped in the background (P84)`)
      continue
    }
    for (const sw of t.swaps) {
      // Pre-soak review: a resumed adoption queued its swaps already (their new pieces are in `extraAdd`).
      if (alreadyAdded[`${sw.to.name}@${sw.to.x},${sw.to.y}`]) continue
      for (const e of WK.findEntities(ctx.surface, { name: sw.from.name, position: { x: sw.from.x, y: sw.from.y }, force: ctx.faction.force, limit: 1 })) {
        if (e.unit_number !== undefined && queued[e.unit_number]) continue
        if (e.unit_number !== undefined) queued[e.unit_number] = true
        const id = BL.swapMatches(e, sw.from) ? JF.addUpgradeJob(ctx.faction, e, sw.to.name, jobPriority) : undefined
        if (id !== undefined) {
          ;(b.upgradeJobs ??= []).push(id)
          swapped++
          // B500: an underground's other end goes in the same job (not one queued already).
          const other = e.type === "underground-belt" ? (e.neighbours as LuaEntity | undefined) : undefined
          if (other?.unit_number !== undefined && !queued[other.unit_number] && JF.pairSwap(ctx.faction, id, e, t.swaps) !== undefined) {
            queued[other.unit_number] = true
            swapped++
          }
        } else removed.push(e)
      }
    }
    // eff6 seed 3333 (g94): what the rework removes is picked up after its swaps (RT.BuildState.clearAfterUpgrade), so the
    // line keeps running while they are made. With no swap, as before.
    for (const s of t.remove) {
      for (const e of WK.findEntities(ctx.surface, { name: s.name, position: { x: s.x, y: s.y }, force: ctx.faction.force, limit: 1 })) {
        if (e.unit_number !== undefined && queued[e.unit_number]) continue
        if (e.unit_number !== undefined) queued[e.unit_number] = true
        removed.push(e)
        cleared++
      }
    }
    const add = rw.add.filter((s) => !alreadyAdded[`${s.name}@${s.x},${s.y}`])
    for (const s of add) alreadyAdded[`${s.name}@${s.x},${s.y}`] = true
    b.extraAdd = [...(b.extraAdd ?? []), ...add]
    log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} reworks ${rw.route}: ${swapped} pieces swapped in place, ${cleared} to pick up, ${add.length - swapped} to build`)
  }
  // P84: a pick-up `startBuild` queued for a belt under a new tap is withdrawn, as for a waiting rework (B441).
  if (tapped.length > 0) RT.deferUntilSwapped(ctx.faction, b, tapped, ctx.tick, layout)
  if (b.upgradeJobs !== undefined) {
    // Pre-soak review D1: startBuild cleared a reworked route's own belt under a new tap's splitter (B19) before this
    // loop; that clear waits for the swaps too.
    const reworkTile: Record<string, boolean> = {}
    for (const rw of delta.reworked) for (const sp of [...rw.add, ...rw.remove]) reworkTile[`${math.floor(sp.x)},${math.floor(sp.y)}`] = true
    for (const id of b.clearJobs) {
      const p = getJob(ctx.faction.board, id)?.payload
      const e = p?.kind === "clear" ? p.target : undefined
      if (e === undefined || !e.valid || !RT.isLine(e.type)) continue
      if (reworkTile[`${math.floor(e.position.x)},${math.floor(e.position.y)}`] && removed.indexOf(e) < 0) removed.push(e)
    }
    RT.deferUntilSwapped(ctx.faction, b, removed, ctx.tick, layout)
    RT.deferLines(ctx.faction, b, ctx.tick, layout)
    // P90 (user, in-session 2026-12-23; B480, B451): the swaps rank just below the goal's new pieces. Not when pick-ups
    // wait for the swaps: then the new pieces wait for them too.
    if (ctx.config.newPiecesFirst && (b.clearAfterUpgrade ?? []).length === 0 && parts.modules.length + parts.routes.length > 0) JF.swapsLast(ctx.faction, b, jobPriority)
  }
  else for (const e of removed) AR.queueClear(ctx.faction, b, e, jobPriority)
  transitionGoal(g, "building")
  f.adoptions = (f.adoptions ?? 0) + 1
  if (f.adoption === intent) f.adoption = undefined
  g.plannedTick = ctx.tick
  g.progressTick = ctx.tick
  const s = job.stats
  // B580: a steam block or a pump found water after all: the next power may be steam again.
  if (g.nodes.some((n) => n.generator === "steam-block" || n.generator === "water-pump")) CS.remove(f.constraints, "solarPower", "water")
  log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} (${g.kind}) planned in ${entry.scanTicks + entry.planTicks} ticks (work ${s.work}, ${s.searches} searches, ${s.ripups} rip-ups): ${parts.modules.length} modules, ${parts.routes.length} routes, ${parts.poles.length} poles`)
  // B469: an empty pole repair "built" every 70 min while 75% of a mine stood unpowered; the reason was never logged.
  for (const [owner, why] of pairs(job.poleJob?.partial ?? {})) log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} leaves part of ${owner} off the grid: ${why}`)
  ctx.faction.brain!.steps++
  mark(ctx.faction, `${g.kind}-planned`)
}

/** Power edges: the power node to every consumer node, physical = the pole lines that joined it. */
/** D46: a mining module's ore fields (under its drills' mining areas) become the faction's. */
function claimModuleFields(ctx: Ctx, m: PlacedModule): void {
  const resource = m.def.anchor?.resource
  const areas = m.def.anchor?.miningAreas
  if (resource === undefined || areas === undefined) return
  const brain = ctx.faction.brain!
  brain.oreFields ??= {}
  for (const a of areas) {
    const area = { left_top: { x: m.origin.x + a.x, y: m.origin.y + a.y }, right_bottom: { x: m.origin.x + a.x + a.w, y: m.origin.y + a.y + a.h } }
    for (const e of WK.findEntities(ctx.surface, { name: resource, area })) {
      claimOreField(ctx.surface, brain.oreFields, resource, math.floor(e.position.x), math.floor(e.position.y))
    }
  }
}

function powerEdges(f: FactoryState, poleLines?: { id: string; to: string; from: string }[]): void {
  const power = LG.nodesOf(f.graph, "power")[0]
  if (power === undefined) return
  const roles = PW.powerRoles(f.layout, prototypeFacts)
  for (const id of roles.consumers) {
    const n = f.graph.nodes[id]
    if (n === undefined) continue
    const role = `power=>${n.role}`
    const lines: string[] = []
    for (const l of poleLines ?? f.layout.poleLines ?? []) if (l.to === id) lines.push(l.id)
    // B37: evicted lines are gone from the layout and new lines may have joined the consumer: keep `physical` current.
    const existing = LG.edgeByRole(f.graph, role)
    if (existing !== undefined) {
      existing.physical = lines
      continue
    }
    LG.addEdge(f.graph, { id: `e:${role}`, role, kind: "power", item: "electricity", from: power.id, to: id, plannedRate: n.powerW, physical: lines })
  }
}

function updateBuilding(ctx: Ctx, g: FactoryGoal): void {
  const f = ctx.f
  const entry = g.plan !== undefined ? RT.getPlannerEntry(g.plan) : undefined
  const b = entry?.build
  if (entry === undefined || b === undefined) {
    transitionGoal(g, "failed")
    g.reason = "build lost"
    return
  }
  // B144: a ghost blocked by terrain, a foreign entity, a module or an overlap in the plan's own add list cannot be
  // stamped by retrying. Record where and give up the location at once, before any place job exists, instead of
  // building most of the plan and then relocating it.
  if (b.hard !== undefined) {
    // B324: a tile on one of the plan's routes is bad for that route's edge (Codex review: not for every edge, which also
    // filled the 32-entry cap); a tile no route of this goal covers is bad for all of them.
    // B325 (Codex review): per tile, so one route's tile is not recorded for another route's edge.
    const lay = entry.job?.layout
    for (const t of b.badTiles ?? []) {
      const rid = lay?.routeOcc[tkey(math.floor(t.x), math.floor(t.y))]
      const e = rid !== undefined ? g.edges.find((x) => `route:${x.role}` === rid) : undefined
      EX.recordBadBuild(ctx.faction, [...g.nodes.map((n) => n.role), ...(e !== undefined ? [e.role] : g.edges.map((x) => x.role))], [t], ctx.tick, b.hard)
    }
    log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} build blocked: ${b.hard}`)
    relocateGoal(ctx, g, entry, `build blocked: ${b.hard}`)
    return
  }
  // B373 (`b371` seed 3333, 9.17 h): finished clear jobs and the replacement poles placed before them (D71 b) are progress
  // too, as for an upgrade (D82 a). A plan that evicted 63 poles and a smelter site counted as stalled after 15 minutes of
  // clearing; a repair then rerouted routes it still had to stamp (B180 holds nothing for a stalled goal), and its stamp
  // met the repair's ghost and gave up its location (1052 built entities).
  let prep = 0
  // eff6 seed 3333: in-place swaps (`upgradeJobs`) are progress as well.
  for (const id of [...b.clearJobs, ...(b.poleJobs ?? []), ...(b.upgradeJobs ?? [])]) if (getJob(ctx.faction.board, id)?.status === "done") prep++
  if (prep > (g.prepDone ?? 0)) g.progressTick = ctx.tick
  g.prepDone = prep
  // Progress: place jobs done since the last look.
  let done = 0
  for (const id of b.placeJobs) if (getJob(ctx.faction.board, id)?.status === "done") done++
  if (done > g.placed) {
    ctx.faction.brain!.steps += done - g.placed
    g.placed = done
    g.progressTick = ctx.tick
  }
  // B135 (seed 11, minute 330): a plan's modules become built only when the whole plan finishes. The blue line's steel
  // smelter stood and ran, but the pumpjack in the same plan waited for steel from it: a circular wait. Mark a module
  // built as soon as all its own entities stand, on every think; the reconciler can then feed it and its output is a
  // supply point (B134). Only in the place phase: before it the plan's ghosts are not stamped yet (`b.ghosts` unset), and
  // "no ghost left" would mark every module of a plan still clearing (or retrying a failed stamp, B138) as built.
  if (b.phase === "place" && b.ghosts !== undefined) {
    const layout = entry.job?.layout
    if (layout !== undefined) {
      for (const gn of g.nodes) {
        const node = f.graph.nodes[gn.id]
        if (node === undefined || node.lifecycle === "built") continue
        const m = LO.findModule(layout, gn.id)
        if (m === undefined) continue
        const own: { x: number; y: number }[] = []
        for (const e of m.def.entities) own.push({ x: m.origin.x + e.x, y: m.origin.y + e.y })
        if (!GLC.modulePlaced(own, b.ghosts)) continue
        node.lifecycle = "built"
        node.builtTick = ctx.tick
      }
    }
  }
  if (g.rework !== undefined && !rework(ctx, g, b)) return
  // B266 (bench23 seed 3333, g89): a cliff on the plan waits for a blasting item the faction cannot get (`canBlast` now
  // says no: none in stock, a leaf of its chain without a source). Give up the location once a round; the design plans
  // it again, and the planner leaves cliffs alone while the item has no source.
  let blastWaits = false
  if (b.phase === "clear" && ctx.tick - (g.lastRound ?? 0) >= BUILD_ROUND_TICKS) {
    for (const id of b.clearJobs) {
      const j = getJob(ctx.faction.board, id)
      if (j !== undefined && j.status === "open" && j.payload.kind === "clear" && j.payload.blast !== undefined) blastWaits = true
    }
  }
  if (blastWaits && !RT.canBlast(ctx.faction)) {
    g.lastRound = ctx.tick
    g.reason = "a cliff blast waits for a blasting item with no source (B266)"
    log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} ${g.reason}`)
    // Codex review: the abandoned blast jobs go too, or a capsule arriving later is spent on a cliff no plan uses.
    for (const id of b.clearJobs) {
      const j = getJob(ctx.faction.board, id)
      if (j !== undefined && j.status === "open" && j.payload.kind === "clear" && j.payload.blast !== undefined) failJob(ctx.faction.board, id, "B266: location given up", ctx.tick)
    }
    relocateGoal(ctx, g, entry, `build stuck: ${g.reason}`)
    return
  }
  // B138: the plan is still in its clear phase because a ghost could not be created. Count the retry rounds and give up
  // the location after `build-stuck-rounds` instead of leaving the goal building forever.
  if (b.phase === "clear" && (b.failed?.length ?? 0) > 0) {
    // B173: once per round. A reroute that found no path was searched again on every tick of the round (m7-benchLayers15
    // g216: 601 searches of a 550-tile route in 11 rounds).
    if (ctx.tick - (g.lastRound ?? 0) < BUILD_ROUND_TICKS) return
    g.lastRound = ctx.tick
    // B142: when every failed ghost is a route piece, reroute those routes around the failing tiles (B123) instead of
    // abandoning the whole plan. Seed 1212121 g111 had 281 blocked route pieces and was relocated twice for them.
    const specs = b.failedSpecs ?? []
    if (specs.length > 0) {
      const layout = entry.job?.layout
      let onlyRoutes = layout !== undefined
      const routes: IDS.RouteId[] = []
      const tiles: Record<number, boolean> = {}
      for (const s of specs) {
        if (layout === undefined || layout.routes[s.owner] === undefined) {
          onlyRoutes = false
          break
        }
        const rid = IDS.routeId(s.owner)
        if (routes.indexOf(rid) < 0) routes.push(rid)
        tiles[tkey(math.floor(s.x), math.floor(s.y))] = true
      }
      // B328: a reroute before the first stamp counts a round, so a plan whose new routes keep failing still relocates.
      const capped = b.ghosts === undefined && ctx.config.buildStuckRounds > 0 && g.rounds >= ctx.config.buildStuckRounds
      if (onlyRoutes && routes.length > 0 && !capped && reroute(ctx, g, entry, routes, tiles)) {
        g.stuck = 0
        b.failed.length = 0
        b.failedSpecs = undefined
        b.retryAt = undefined
        return
      }
    }
    g.rounds++
    g.reason = `${b.failed.length} ghosts could not be created (round ${g.rounds}): ${b.failed.slice(0, 4).join("; ")}`
    log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} ${g.reason}`)
    if (stuckRound(ctx, g, b.failed.length)) relocateGoal(ctx, g, entry, `build stuck: ${g.reason}`)
    return
  }
  if (b.phase !== "done") return
  // Every job finished: ghosts left over (failed jobs, a replan dropping jobs) get new place jobs.
  if (LIFT.restoreLifted(g, ctx.faction, (b.ghosts ??= []), () => RT.layoutEntityKeys(entry.job?.layout ?? ctx.f.layout))) return
  const left: LuaEntity[] = []
  for (const gh of b.ghosts) if (gh.valid) left.push(gh)
  if (left.length > 0 && ctx.tick - (g.lastRound ?? 0) < BUILD_ROUND_TICKS) return
  // Before a retry round and before calling the build done: is any part blocked by something the faction doesn't own?
  if (resolveConflicts(ctx, g, entry)) {
    g.lastRound = ctx.tick
    return
  }
  if (left.length > 0) {
    // Retry the leftovers every BUILD_ROUND_TICKS, saying why. B20: after `build-stuck-rounds` rounds in a row that
    // placed nothing, the goal gives up its location (as a conflict repair would) so the design plans it elsewhere.
    g.lastRound = ctx.tick
    g.rounds++
    g.reason = `${left.length} ghosts left (round ${g.rounds}): ${failureReasons(ctx, b.placeJobs)}`
    log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} ${g.reason}`)
    const t = storage.terrains?.[ctx.f.terrain]
    const wet = t !== undefined && RT.onUnfillable(terrainView(t), left)
    const cutOff = wet || (t !== undefined && RT.cutOff(terrainView(t), left, g.reason))
    const again = (stuckRound(ctx, g, left.length) || cutOff) && (g.repairs ?? 0) < ctx.config.conflictMaxRepairs
    // B545: a try that meets a plan in progress is made at the next round, not `build-stuck-rounds` rounds later.
    if (again && planning(ctx.f) !== undefined) g.stuck = ctx.config.buildStuckRounds
    if (GH.rebuildTurn(ctx.f, g.id, again, planning(ctx.f) !== undefined, ctx.tick)) {
      if (wet) log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} has pieces on water nobody can fill: planned again (B545)`)
      else if (cutOff) log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} has pieces on land nobody can walk to: planned again (B514)`)
      g.repairs = (g.repairs ?? 0) + 1
      // M7 (seed 11 g113, user request in-session 2026-11-04): ghosts that are all route pieces only reroute those routes
      // around their tiles; the goal gave up 5653 built entities for one underground belt that could not be placed.
      const stuckRoutes: IDS.RouteId[] = []
      const stuckTiles: Record<number, boolean> = {}
      let onlyRoutes = true
      for (const gh of left) {
        const k = tkey(math.floor(gh.position.x), math.floor(gh.position.y))
        const rid = ctx.f.layout.routeOcc[k]
        if (rid === undefined || ctx.f.layout.routes[rid] === undefined) onlyRoutes = false
        else if (stuckRoutes.indexOf(rid) < 0) stuckRoutes.push(rid)
        stuckTiles[k] = true
      }
      if (onlyRoutes && stuckRoutes.length > 0 && reroute(ctx, g, entry, stuckRoutes, stuckTiles)) {
        g.stuck = 0
        return
      }
      relocateGoal(ctx, g, entry, `build stuck: ${g.reason}`)
      return
    }
    replanGhosts(ctx, g, b, left, entry.job?.layout ?? ctx.f.layout)
    return
  }
  GH.rebuildTurn(ctx.f, g.id, false, false, ctx.tick)
  transitionGoal(g, "done")
  g.builtTick = ctx.tick
  // B375 (`b374s33` seed 3333, 9.75 h): a route-only goal sets no node's `builtTick`, so a shared-port reading taken
  // before its belts stood judged them, and a 1037-piece reroute started three minutes after they were built.
  const builtRoutes: Record<string, boolean> = {}
  for (const rid of b.parts?.routes ?? entry.job?.layout.routeOrder ?? []) builtRoutes[rid] = true
  LG.markEdgesBuilt(f.graph, builtRoutes, ctx.tick)
  for (const n of g.nodes) {
    const node = f.graph.nodes[n.id]
    if (node !== undefined) {
      node.lifecycle = "built"
      node.builtTick = ctx.tick
    }
  }
  RT.removePlan(entry.id)
  ctx.faction.brain!.steps++
  mark(ctx.faction, `${g.kind}-built`)
  log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} (${g.kind}) built at tick ${ctx.tick} (${g.placed} placements, ${g.rounds} extra rounds)`)
}

// ---------------------------------------------------------------------------------------------------------
// Conflicts (M5a.2): parts of a build blocked by something the faction doesn't own

type Entry = NonNullable<ReturnType<typeof RT.getPlannerEntry>>

/**
 * Checks a goal's build against the world (planner/conflicts.ts). Blocked routes are rerouted around the blocker (the
 * old pieces the new route doesn't reuse are picked up first); a blocked module or pole gives up the goal's location:
 * its built entities are deconstructed, its parts leave the layout and its nodes the graph, and the goal fails so the
 * design starts it again elsewhere. At most `conflict-max-repairs` repairs per goal. Returns whether it acted.
 */
function resolveConflicts(ctx: Ctx, g: FactoryGoal, entry: Entry): boolean {
  const b = entry.build!
  if (b.parts === undefined) return false
  const check = checkBuild(ctx.surface, ctx.faction.force, ctx.f.layout, b.parts)
  if (check.conflicts.length === 0) return false
  const what = check.conflicts.map((c) => `${c.kind} ${c.id} at ${c.at.x},${c.at.y} blocked by ${c.blocker}`).join("; ")
  if ((g.repairs ?? 0) >= ctx.config.conflictMaxRepairs) {
    g.reason = `conflict, no repairs left: ${what}`
    return false
  }
  // A plan in progress works on a copy of the layout and replaces it when adopted: repair after it.
  if (planning(ctx.f) !== undefined) {
    g.reason = `conflict, waiting for the current plan: ${what}`
    return true
  }
  g.repairs = (g.repairs ?? 0) + 1
  log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} conflict (repair ${g.repairs}): ${what}`)
  const routes: IDS.RouteId[] = []
  let relocate = false
  for (const c of check.conflicts) {
    if (c.kind === "route") routes.push(IDS.routeId(c.id))
    else relocate = true
  }
  if (!relocate && reroute(ctx, g, entry, routes)) return true
  relocateGoal(ctx, g, entry, what)
  return true
}

export function reroute(ctx: Ctx, g: FactoryGoal, entry: Entry, routes: IDS.RouteId[], avoid?: Record<number, boolean>): boolean {
  const f = ctx.f
  const b = entry.build!
  const t = storage.terrains?.[f.terrain]
  if (t === undefined) return false
  // The blocker may be newer than the terrain scan: rescan the chunks of the blocked routes now.
  const chunks: Record<string, boolean> = {}
  for (const rid of routes) {
    for (const k of f.layout.routes[rid]?.tiles ?? []) {
      const cx = math.floor(keyX(k) / 32)
      const cy = math.floor(keyY(k) / 32)
      const ck = `${cx},${cy}`
      if (chunks[ck] || !ctx.surface.is_chunk_generated({ x: cx, y: cy })) continue
      chunks[ck] = true
      scanChunk(t, ctx.surface, cx, cy)
    }
  }
  let all = RT.tiers()
  const maxUg = maxUndergroundNow(ctx)
  if (maxUg !== undefined) all = all.map((x) => ({ ...x, maxUnderground: math.min(x.maxUnderground, maxUg) }))
  const region: Rect = { x: f.center.x - g.radius, y: f.center.y - g.radius, w: 2 * g.radius, h: 2 * g.radius }
  const plan = planReroute(f.layout, RT.claimView(ctx.faction.name, ctx.faction.surface, terrainView(t)), prototypeFacts, RT.entryPolicy(entry), all[0], routes, region, avoid, RI.ridersOf(f.graph, f.layout))
  if (!plan.ok) {
    log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id}: ${plan.reason}`)
    return false
  }
  f.layout = plan.layout
  entry.job!.layout = plan.layout
  // Build parts: the ripped routes (and their taps) are replaced by the new ones.
  const gone: Record<string, boolean> = {}
  for (const rid of b.parts!.routes) if (plan.layout.routes[rid] === undefined) gone[rid] = true
  const kept = b.parts!.routes.filter((rid) => !gone[rid])
  for (const rid of plan.routes) if (kept.indexOf(rid) < 0) kept.push(rid)
  b.parts!.routes = kept
  const reserved = ctx.faction.brain!.reserved
  for (const k of BL.partTiles(plan.layout, { modules: [], routes: plan.routes, poles: [] })) reserved[k] = true
  resyncReserved(ctx.faction, plan.layout)
  // Graph edges: their physical routes.
  RI.followRoutes(f.graph, plan.layout, plan.covered, undefined, plan.left)
  if (plan.left !== undefined) log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id}: ${plan.left.join(", ")} rode on the rerouted belts and found no way with them: the design plans it again (B503)`)
  // Old pieces first (picked up by the crew, items kept), then the new ghosts: a ghost can't go where a belt stands.
  const d = applyDiff(ctx.surface, ctx.faction, plan.remove, [], { priority: b.priority }, f.layout)
  // B328 (b327r seed 44444, g106): a plan whose stamp failed has no ghosts yet (`b.ghosts` unset). Its rework used to
  // ghost only the new routes and move to "place": the plan's modules were never stamped, read as built (no ghost of
  // theirs left), and the advanced-circuit blocks stood empty for good (blue 0). Stay in the clear phase instead: the
  // runtime stamps the whole plan, rerouted routes included, once these pick-ups and the new tiles' obstacles are cleared.
  if (b.ghosts === undefined) {
    g.rounds++
    // Codex review: `plan.add` may hold pieces outside the parts (a trunk belt put back where a tap moved, a fluid route's
    // pump pole); the stamp adds them after the parts (deduplicated). The new route may cross more water than the last
    // fill round left: the clear phase counts its fill rounds afresh.
    b.extraAdd = [...(b.extraAdd ?? []), ...plan.add]
    b.wetLeft = undefined
    for (const id of d.clearJobs) b.clearJobs.push(id)
    for (const o of obstaclesFor(ctx.surface, plan.add, RT.obstacleTypesOf(ctx.faction))) b.clearJobs.push((JF.clearJobFor(ctx.faction, o) as IDS.JobId | undefined) ?? JF.addClearJob(ctx.faction, o, b.priority))
    log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} rerouted ${routes.join(", ")} before stamping: ${plan.remove.length} entities to pick up, the plan stamps again (B328)`)
    return true
  }
  g.rework = { clearJobs: d.clearJobs, add: plan.add }
  b.ghosts = (b.ghosts ?? []).filter((gh) => gh.valid)
  log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} rerouted ${routes.join(", ")}: ${plan.remove.length} entities to pick up, ${plan.add.length} to build`)
  rework(ctx, g, b)
  return true
}

/** A reroute's second phase: once its pick-ups are done, its new ghosts and place jobs. Returns whether it is done. */
export function rework(ctx: Ctx, g: FactoryGoal, b: NonNullable<Entry["build"]>): boolean {
  const w = g.rework!
  if (b.retryAt !== undefined && ctx.tick < b.retryAt) return false
  for (const id of w.clearJobs) {
    const j = getJob(ctx.faction.board, id)
    if (j !== undefined && j.status !== "done" && j.status !== "failed") return false
  }
  if (clearObstacles(ctx, w, b.priority)) return false
  const d = applyDiff(ctx.surface, ctx.faction, [], w.add, { fuel: b.fuel, priority: b.priority }, ctx.f.layout)
  for (const gh of d.ghosts) b.ghosts!.push(gh)
  for (const id of d.placeJobs) b.placeJobs.push(id)
  if (d.failed.length > 0) {
    // B152: `applyDiff` is two-phase, so a partial add created ghosts but no jobs. Keep the add list and retry; the
    // old path cleared `g.rework` and moved on, leaving every successful ghost jobless (the splitter at 350,-41.5).
    g.reason = `${d.failed.length} rerouted ghosts could not be created: ${d.failed.slice(0, 4).join("; ")}`
    log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id}: ${g.reason}`)
    for (const id of d.clearJobs) w.clearJobs.push(id) // B509
    b.retryAt = ctx.tick + BUILD_ROUND_TICKS
    if (!stuckRound(ctx, g, d.failed.length)) return false
    // Persistent blocker: give the successful ghosts their jobs anyway rather than leaving them orphans; the failed
    // piece stays missing and the reconciler can repair its edge.
    for (const gh of d.ghosts) {
      const id = JF.addPlaceJob(ctx.faction, gh, { fuel: b.fuel, priority: b.priority })
      if (id !== undefined) b.placeJobs.push(id)
    }
  }
  b.retryAt = undefined
  g.rework = undefined
  b.phase = "place"
  return true
}

/** Gives up a goal's location: deconstructs what it built, drops its parts and nodes; the design starts it again. */
function relocateGoal(ctx: Ctx, g: FactoryGoal, entry: Entry, what: string): void {
  const f = ctx.f
  const b = entry.build!
  const r = abandonParts(ctx.surface, ctx.faction, f.layout, b.parts!, b.priority)
  // D55/P36: its roles' replacement goals wait for the same clear jobs (the old footprint is still `OWN`).
  if (r.clearJobs.length > 0) {
    f.relocation ??= {}
    for (const n of g.nodes) f.relocation[n.role] = r.clearJobs
  }
  const reserved = ctx.faction.brain!.reserved
  for (const k of r.tiles) delete reserved[k]
  for (const id of b.parts!.modules) {
    // Module margins were reserved with the module (adoptPlan).
    const m = LO.findModule(entry.job!.layout, id)
    if (m !== undefined) for (let x = m.rect.x - 1; x <= m.rect.x + m.rect.w; x++) for (let y = m.rect.y - 1; y <= m.rect.y + m.rect.h; y++) delete reserved[tkey(x, y)]
  }
  resyncReserved(ctx.faction, f.layout)
  for (const n of g.nodes) {
    LG.removeNode(f.graph, n.id)
    GH.dropHolds(f, n.role)
  }
  // eff3 seed 11 (g100, 9.0 h): a goal reworking built connections gave up and dropped their edges, while the routes they
  // had before it stayed in the layout, fixed on their ports (B202's leftover). The design asked for them again and
  // every search met its own installed copy: a false seal that tore down three working modules. An edge whose routes
  // still land keeps them; otherwise its leftover routes go with it.
  const edges = g.edges.map((e) => {
    const x = f.graph.edges[`e:${e.role}`]
    return { role: e.role, to: x?.to, toPort: x?.toPort, belt: x?.kind === "belt" }
  })
  const { keep, leftover } = OR.goalEdgeRoutes(f.layout, edges)
  let keptEdges = 0
  for (const e of g.edges) {
    const edge = f.graph.edges[`e:${e.role}`]
    if (edge === undefined) continue
    if (keep[e.role] !== undefined) {
      edge.physical = keep[e.role]
      keptEdges++
    } else LG.removeEdge(f.graph, edge.id)
  }
  const before = r.clearJobs.length
  if (leftover.length > 0) {
    const o = abandonParts(ctx.surface, ctx.faction, f.layout, { modules: [], routes: leftover, poles: [] }, b.priority)
    for (const id of o.clearJobs) r.clearJobs.push(id)
    resyncReserved(ctx.faction, f.layout)
    // A leftover route's edge (another goal's or not this goal's) rides on the abandoned tree: it goes too.
    const gone: Record<string, boolean> = {}
    for (const rid of leftover) gone[rid] = true
    for (const id of [...f.graph.edgeOrder]) {
      const x = f.graph.edges[id]
      if (x !== undefined && x.kind === "belt" && (x.physical ?? []).some((rid) => gone[rid])) LG.removeEdge(f.graph, id)
    }
  }
  if (r.clearJobs.length > 0 && before === 0) {
    f.relocation ??= {}
    for (const n of g.nodes) f.relocation[n.role] = r.clearJobs
  }
  if (g.edges.length > 0) log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} gives up ${g.edges.length} connection(s): ${keptEdges} keep their earlier routes, ${leftover.length} leftover route(s) picked up (${r.clearJobs.length - before} entities)`)
  transitionGoal(g, "failed")
  g.reason = `relocating: ${what}`
  RT.removePlan(entry.id)
  const kept = r.keptPoles > 0 ? `, ${r.keptPoles} pole(s) kept as a power bridge` : ""
  log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} (${g.kind}) gives up its location: ${r.clearJobs.length} built entities to deconstruct, ${r.routes.length} routes dropped${kept}; the design plans it again elsewhere`)
}

/**
 * B63 diagnostics: a plan was discarded because the layout carries claims whose owner module is gone. Counting is O(1)
 * per event; the summary (kinds, the owner ids that leaked and their counts) is built and logged at most once a game
 * minute per faction, so a claim loop cannot flood the log or cost anything on the hot path.
 */
function reportOrphanClaims(ctx: Ctx, g: FactoryGoal, problems: string[]): void {
  const f = ctx.f
  f.orphanClaims = (f.orphanClaims ?? 0) + problems.length
  f.orphanEvents = (f.orphanEvents ?? 0) + 1
  // Once a game minute per faction (60 s).
  if (ctx.tick - (f.orphanLogTick ?? -3600) < 3600) return
  f.orphanLogTick = ctx.tick
  const kinds: Record<string, number> = {}
  const owners: Record<string, number> = {}
  const order: string[] = []
  for (const p of problems) {
    const [kind] = string.match(p, "names missing (%S+)")
    if (kind !== undefined) kinds[kind] = (kinds[kind] ?? 0) + 1
    const [owner] = string.match(p, "names missing %S+ (%S+)$")
    if (owner === undefined) continue
    if (owners[owner] === undefined) order.push(owner)
    owners[owner] = (owners[owner] ?? 0) + 1
  }
  let kk = ""
  for (const k in kinds) kk += `${k}:${kinds[k]} `
  let oo = ""
  let n = 0
  for (const o of order) {
    if (n++ >= 4) break
    oo += `${o}x${owners[o]} `
  }
  const detail = `${problems.length} tile(s), kinds ${kk.trim()}, owners ${oo.trim()}`
  log(`[rival-engineers] faction ${ctx.faction.name}: ORPHAN CLAIMS in plan ${g.id}: ${detail} (running total ${f.orphanClaims} tiles in ${f.orphanEvents} plan(s); first ${problems[0] ?? ""})`)
  recordDiagnostic(ctx.faction, { tick: ctx.tick, kind: "planner", goal: g.id, decision: "orphan-claims", reason: detail })
}

/**
 * B20: counts leftover-ghost rounds that placed nothing; true (and a BUILD STUCK log line) once `build-stuck-rounds` are
 * reached (0 = never escalate).
 */
function stuckRound(ctx: Ctx, g: FactoryGoal, left: number): boolean {
  const r = DS.stuckRounds(g.stuck, g.lastLeft, left, ctx.config.buildStuckRounds)
  g.stuck = r.stuck
  g.lastLeft = left
  if (!r.escalate) return false
  log(`[rival-engineers] faction ${ctx.faction.name}: BUILD STUCK goal ${g.id} (${g.kind}): ${ctx.config.buildStuckRounds} rounds placed nothing: ${g.reason}`)
  return true
}

function failureReasons(ctx: Ctx, ids: number[]): string {
  const count: Record<string, number> = {}
  for (const id of ids) {
    const j = getJob(ctx.faction.board, id)
    if (j === undefined || j.status !== "failed") continue
    const p = j.payload as { item?: string }
    const k = `${p.item ?? j.kind} at ${math.floor(j.pos.x)},${math.floor(j.pos.y)}: ${j.reason ?? "?"}`
    count[k] = (count[k] ?? 0) + 1
  }
  const out: string[] = []
  for (const [k, n] of pairs(count)) if (out.length < 4) out.push(`${k as string} ×${n}`)
  return out.join("; ")
}

/** Re-places leftover ghosts, after clearing what blocks them; `layout` is what the build realizes. */
function replanGhosts(ctx: Ctx, g: FactoryGoal, b: NonNullable<ReturnType<typeof RT.getPlannerEntry>>["build"], left: LuaEntity[], layout: LayoutState): void {
  const faction = ctx.faction
  b!.placeJobs = []
  // B15: a bootstrap site built after the plan's terrain scan may stand under a leftover ghost: evict it.
  const under: Record<number, boolean> = {}
  for (const gh of left) {
    if (!gh.valid) continue
    const box = gh.bounding_box
    for (let x = math.floor(box.left_top.x + 0.05); x < math.ceil(box.right_bottom.x - 0.05); x++) for (let y = math.floor(box.left_top.y + 0.05); y < math.ceil(box.right_bottom.y - 0.05); y++) under[tkey(x, y)] = true
  }
  // B21/D52: a whole-patch mine is materialized after its small seed placement, so its internal collector can reveal
  // a collision with a D38 temporary cell on already-depleted ore. The accepted permanent plan wins: retire only the
  // temporary cells actually under leftover ghosts. `modulesOnTiles` cannot rely on `occ`, because the mine's later
  // exact claim may already own those keys.
  for (const m of LO.modulesOnTiles(ctx.f.layout, under)) {
    const n = ctx.f.graph.nodes[m.id]
    if (n !== undefined && n.lifecycle === "built" && ST.isTempRole(n.role)) retireTemp(ctx, n)
  }
  for (const e of evictSites(faction, ctx.surface, under, `goal ${g.id}'s leftover ghosts`)) JF.claimClearJob(faction, e, b!.priority ?? ctx.config.factoryBuildPriority)
  // B327 (b326 seed 44444, g104 at 6.2-8.7 h): water under a leftover ghost never got its landfill (make-before-break
  // poles are ghosted before the fill round, which never ran again), and every round failed cannot-place on water while
  // four production goals waited on the power goal's routes. Each round fills what water is still under its ghosts.
  const wet: EntitySpec[] = []
  for (const gh of left) if (gh.valid) wet.push({ name: gh.ghost_name, x: gh.position.x, y: gh.position.y, dir: gh.direction, owner: "" })
  RT.queueFills(faction, ctx.surface, wet, b!.priority, {})
  for (const gh of left) {
    // A tree or rock under a leftover ghost (its clear job failed, or it overlaps the footprint only at the box edge)
    // blocks the placement for good: clear it again. B101: the ghost's whole box (any overlap blocks; seed 7718665's
    // tree reached ~0.05 into a belt's box and was missed by a 0.05 inset).
    if (!gh.valid) continue
    const area = gh.bounding_box
    // eff1 seed 3333 (8.2 h): lifting the ghost for one rock removes it, and the next rock under the same ghost read
    // its name: "LuaEntity API call when LuaEntity was invalid". Read what the log needs before the loop.
    const ghostName = gh.ghost_name
    for (const e of WK.findEntities(ctx.surface, { area, type: RT.obstacleTypesOf(ctx.faction) })) {
      const k = `${e.position.x},${e.position.y}`
      g.clearing ??= {}
      const old = g.clearing[k]
      const j = old !== undefined ? getJob(faction.board, old) : undefined
      if (j !== undefined && j.status !== "done" && j.status !== "failed") {
        // B548 (`c3two` seed 11): two ghosts covered one tree and took turns being lifted, so one always covered it.
        if (gh.valid && LIFT.liftedFor(g.lifted, old!)) g.lifted!.push(LIFT.liftGhost(gh, old!))
        continue
      }
      const job = JF.addClearJob(faction, e, b!.priority)
      g.clearing[k] = job
      log(`[rival-engineers] faction ${faction.name}: goal ${g.id}: clearing ${e.name} at ${k} under a leftover ${ghostName} ghost${j !== undefined ? ` (last clear job ${j.status}: ${j.reason ?? "?"})` : ""}`)
      // M7c.9: cleared once already and still there: the ghost may cover it (the crew refuse to mine a selected
      // ghost). Lift the ghost until this clear job ends, as a player would cancel it, mine, and place it again.
      if (old !== undefined && gh.valid) {
        const l = LIFT.liftGhost(gh, job)
        ;(g.lifted ??= []).push(l)
        log(`[rival-engineers] faction ${faction.name}: goal ${g.id}: lifted the ${l.name} ghost at ${l.position.x},${l.position.y} until what it covers is cleared`)
      }
    }
  }
  // B42: one of the faction's own entities the layout no longer plans (an obsolete route piece put back) blocks a
  // leftover ghost for good: pick it up. Stockpiles and bootstrap sites (evicted above) stay, and an entity already
  // being cleared is not cleared twice.
  let planned: Record<string, boolean> | undefined
  for (const gh of left) {
    if (!gh.valid) continue
    if (planned === undefined) {
      // A plan's layout copied the base when it was planned: what the faction's layout gained since is planned too.
      planned = RT.layoutEntityKeys(layout)
      if (layout !== ctx.f.layout) for (const [k] of pairs(RT.layoutEntityKeys(ctx.f.layout))) planned[k as string] = true
    }
    const ghostName = gh.ghost_name
    for (const e of RT.strayUnder(ctx.surface, faction.force, planned, gh)) {
      if (faction.stockpiles.indexOf(e) >= 0 || isSitePart(faction.brain, e) || JF.clearJobFor(faction, e) !== undefined) continue
      const k = `${e.position.x},${e.position.y}`
      g.clearing ??= {}
      const old = g.clearing[k]
      const job = JF.addClearJob(faction, e, b!.priority)
      g.clearing[k] = job
      log(`[rival-engineers] faction ${faction.name}: goal ${g.id}: picking up ${e.name} at ${k} under a leftover ${ghostName} ghost (not in the layout)`)
      // B207 (b205-222, min 300: a medium-pole ghost over the small pole it replaces, 10 rounds): picked up once
      // already and still there: the ghost covers it (the crew refuse to mine a selected ghost). Lift the ghost until
      // the pickup ends, as for a tree (M7c.9).
      if (old !== undefined && gh.valid) {
        const l = LIFT.liftGhost(gh, job)
        ;(g.lifted ??= []).push(l)
        log(`[rival-engineers] faction ${faction.name}: goal ${g.id}: lifted the ${l.name} ghost at ${l.position.x},${l.position.y} until what it covers is picked up`)
      }
    }
  }
  for (const gh of left) {
    if (!gh.valid) continue
    const key = gh.unit_number!
    const old = faction.ghostJobs[key]
    if (old !== undefined) {
      const j = getJob(faction.board, old)
      if (j === undefined || j.status === "failed" || j.status === "done") delete faction.ghostJobs[key]
    }
    const id = JF.addPlaceJob(faction, gh, { fuel: b!.fuel, priority: b!.priority })
    if (id !== undefined) b!.placeJobs.push(id)
    else if (faction.ghostJobs[key] !== undefined) b!.placeJobs.push(faction.ghostJobs[key])
  }
  b!.phase = "place"
}

// ---------------------------------------------------------------------------------------------------------
// Measurement and reconciler (M5b, SPEC §5.8 D26): measure.ts samples, reconcile.ts classifies and finds root causes,
// here remedies become goals: grow an undersized producer (expand-first, like a design growth), repair a broken route
// or pole line (its missing pieces re-placed), refuel a crew-fuelled burner (upkeep now).

/** Fixed reconciler thresholds (docs/reports/M5-report.md "Magic numbers"); the rest are settings. */
const RECONCILE_EDGE_FULL = 0.9
const RECONCILE_PORT_FULL = 0.5
const RECONCILE_ARRIVED_SHARE = 0.75

export function reconcileParams(config: Config): ReconcileParams {
  return {
    warmupTicks: config.reconcileWarmupTicks,
    confirm: config.reconcileConfirm,
    shortfall: config.reconcileShortfall,
    badShare: BAD_SHARE,
    minActive: MIN_ACTIVE,
    busyShare: BUSY_SHARE,
    edgeFull: RECONCILE_EDGE_FULL,
    portFull: RECONCILE_PORT_FULL,
    arrivedShare: RECONCILE_ARRIVED_SHARE,
    probeTicks: config.measureProbeTicks,
    // An edge measurement is fresh for one node window.
    probeMaxAge: config.measureIntervalTicks * config.measureWindowSamples,
    maxRemedies: config.reconcileMaxRemedies,
    cooldownTicks: config.reconcileCooldownTicks,
    forgetTicks: config.reconcileForgetTicks,
  }
}

function isFuel(this: void, item: string): boolean {
  return prototypeFacts.fuelValue(item) > 0
}

function measureAndReconcile(ctx: Ctx): void {
  const f = ctx.f
  f.meter ??= MS.newMeter()
  const meter = f.meter
  if (ctx.tick - meter.lastSample >= ctx.config.measureIntervalTicks) {
    meter.lastSample = ctx.tick
    MS.sampleNodes(meter, f.graph, f.layout, ctx.surface, ctx.faction.force, ctx.tick, ctx.config.measureWindowSamples)
    if (ctx.config.rankByLimit || ctx.config.partsFollowRank) {
      const stages = ST.parseStages(ctx.config.factoryTargets)
      GH.trackLimits(f, stages[math.min(f.stage, stages.length - 1)] ?? [], ctx.tick)
    }
    // B125: built merge splitters get their filter and trunk-side priority (the crew sets them like a player would).
    const tuned = RT.tuneMergeSplitters(ctx.surface, ctx.faction.force, f.layout)
    if (tuned > 0) log(`[rival-engineers] faction ${ctx.faction.name}: ${tuned} merge splitter(s) set to their item, trunk side first (B125)`)
    // P135: where a belt splits, the mall and the rows that make belts go first.
    const beltRows: string[] = []
    for (const t of RT.tiers()) for (const part of [t.belt, t.underground, t.splitter]) beltRows.push(`stock:${part}`)
    const taps = GH.tapSplitters(f.layout, GH.uses(f.graph, beltRows))
    const turned = RT.tuneTapSplitters(ctx.surface, ctx.faction.force, taps)
    if (turned > 0) log(`[rival-engineers] faction ${ctx.faction.name}: ${turned} tap splitter(s) set, ${taps.filter((t) => t.first !== undefined).length} of ${taps.length} serve the mall first (P135)`)
    f.reconciler ??= newReconcileState()
    // D49: labs are hand-fed by the crew until a built producer belts their pack in. B329 (Codex review): so is a sink's
    // item that no built belt brings (a temp chest cell's crew-filled chest, the mall's internal intermediates).
    const crewSupplied = (n: LogicalNode, item: string): boolean => {
      if (n.kind !== "labs" && n.kind !== "sink") return false
      for (const e of LG.edgesInto(f.graph, n.id)) if (e.kind === "belt" && e.item === item && e.from !== undefined && f.graph.nodes[e.from]?.lifecycle === "built") return false
      return true
    }
    const retiring = (n: LogicalNode): boolean => f.retiring?.[n.role]?.node === n.id
    // B588: looked at once per reading of the edge, along its routes and the consumer's own belts as the repair does.
    const clogged = (e: LogicalEdge): boolean => {
      if (e.kind !== "belt" || e.toPort === undefined) return false
      if (e.heldTick !== e.measuredTick) {
        const to = LG.connectModule(f.graph, e.to, (id) => LO.findModule(f.layout, id) !== undefined) ?? e.to
        e.heldTick = e.measuredTick
        e.held = cloggedBelts(ctx.surface, ctx.faction.force, f.layout, to, e.toPort, e.physical.map((rid) => IDS.routeId(rid))).length > 0
      }
      return e.held === true
    }
    const params = reconcileParams(ctx.config)
    params.probeMaxAge = MS.probeMaxAgeFor(params.probeMaxAge, ctx.config.measureProbeTicks, ctx.config.brainIntervalTicks, MS.probeableCount(f.graph), ctx.config.measureProbeSlots)
    // B351: a reading older than that is dropped, for the reconciler and the design alike (it read 7 h old draws).
    MS.expireReadings(f.graph, ctx.tick, params.probeMaxAge)
    const r = reconcile(f.graph, f.reconciler, { tick: ctx.tick, params, isFuel, isFluid: (item) => prototypes.fluid[item] !== undefined, crewSupplied, retiring, clogged, designShort: (n) => f.design?.short?.[n.role] === true })
    WK.countWork("reconcilerEvaluations", f.graph.nodeOrder.length)
    MS.requestProbes(meter, r.probe)
    if (ctx.config.reconcileRemedies) for (const rem of r.remedies) applyRemedy(ctx, rem)
  }
  MS.startProbes(meter, f.graph, f.layout, ctx.surface, ctx.tick, ctx.config.measureProbeTicks, ctx.config.measureProbeSlots)
}

/** Every tick: the running edge probes sample when due (cheap when none is due). */
export function onFactoryMeterTick(): void {
  const all = storage.factories
  if (all === undefined) return
  const tick = game.tick
  for (const name of storage.factionOrder) {
    const f = all[name]
    if (f?.meter !== undefined) MS.probeTick(f.meter, f.graph, tick)
  }
}

/** For tests: one measurement + reconcile pass (and the goal updates remedies need) outside the brain's cadence. */
export function reconcileNow(faction: FactionState, f: FactoryState, config: Config = getConfig()): void {
  const ctx: Ctx = { faction, f, config, force: JF.factionForce(faction), surface: JF.factionSurface(faction), tick: game.tick, entities: parsePairs(config.factoryEntities, JF.factionForce(faction), f, faction), waiting: [] }
  updateGoals(ctx)
  f.meter ??= MS.newMeter()
  f.meter.lastSample = -math.huge
  measureAndReconcile(ctx)
  if (ctx.waiting.length > 0) f.waiting = ctx.waiting
}

/** For tests (B98): one `startGrow` outside the reconciler. */
export function growNow(faction: FactionState, f: FactoryState, growth: NonNullable<GoalSpec["growth"]>): boolean | "wait" {
  const ctx: Ctx = { faction, f, config: getConfig(), force: JF.factionForce(faction), surface: JF.factionSurface(faction), tick: game.tick, entities: parsePairs(getConfig().factoryEntities, JF.factionForce(faction), f, faction), waiting: [] }
  const r = startGrow(ctx, { kind: "grow", nodes: [], edges: [], techs: [], growth })
  f.waiting = ctx.waiting
  return r
}

/** Test hook (eff1 seed 3333): one `replanGhosts` pass for `g`'s leftover ghosts outside the build cadence. */
export function replanGhostsNow(faction: FactionState, f: FactoryState, g: FactoryGoal, left: LuaEntity[]): void {
  const ctx: Ctx = { faction, f, config: getConfig(), force: JF.factionForce(faction), surface: JF.factionSurface(faction), tick: game.tick, entities: parsePairs(getConfig().factoryEntities, JF.factionForce(faction), f, faction), waiting: [] }
  const b = { placeJobs: [] as IDS.JobId[], fuel: { item: faction.brain!.catalog.fuel, count: 5 }, priority: ctx.config.factoryBuildPriority, phase: "place" }
  replanGhosts(ctx, g, b as never, left, f.layout)
}

/** Test hook: applies one reconciler remedy now, as the reconciler would (B278 T2). */
export function remedyNow(faction: FactionState, f: FactoryState, r: Remedy): string[] {
  const ctx: Ctx = { faction, f, config: getConfig(), force: JF.factionForce(faction), surface: JF.factionSurface(faction), tick: game.tick, entities: parsePairs(getConfig().factoryEntities, JF.factionForce(faction), f, faction), waiting: [] }
  const said: string[] = []
  REMEDIES[r.kind](ctx, r, (text) => said.push(text))
  return said
}

/**
 * B57/B61: mark every consumer port the failed plan proved sealed as `noFeed`, before relocation (which may wait for
 * another goal) and even when the plan is contested. The design then stops planning providers for a port that cannot
 * receive one. The mark goes with the role when the module moves (`constraints.ts` `dropRole`).
 */
function markSealedNoFeed(ctx: Ctx, evidence: PlanEvidence[], g: FactoryGoal): void {
  const f = ctx.f
  const t = storage.terrains?.[f.terrain]
  if (t === undefined) return
  const escape = policyFor(ctx.config).placement.portEscape ?? 0
  const view = FU.laneView(ctx.faction, terrainView(t))
  const idOfRole = (role: string): string | undefined => {
    for (const x of g.nodes) if (x.role === role) return x.id
    return LG.nodeByRole(f.graph, role)?.id
  }
  for (const port of FR.noFeedPorts(f.layout, view, evidence, idOfRole, escape)) {
    const n = f.graph.nodes[port.module]
    if (n === undefined) continue
    if (CS.add((f.constraints ??= {}), "noFeed", CS.portKey(n.role, port.port))) log(`[rival-engineers] faction ${ctx.faction.name}: ${n.role} has its ${port.port} port sealed (goal ${g.id}); its input stays unplanned until the module moves`)
  }
}

/**
 * B57 (seed 555555): the plan's seal check proved the goal end of a connection walled in, and that end is a built
 * module's unconnected input (the labs' green-science input in a pocket). No plan can feed it there: relocate the module
 * (as P36 / B51: deconstructed, out of the layout and graph; the design plans it again). M7d.5: the same for a built
 * provider's output: a later fixed route or a tree at the port can wall it in, and the consumer is innocent. Not while
 * another goal builds a connection to or from the module: until then the goals that need the port wait (`sealHolds`).
 * Returns the relocated role.
 */
function relocateSealed(ctx: Ctx, g: FactoryGoal, evidence: PlanEvidence[]): string | undefined {
  const f = ctx.f
  // B63: trust the router's proof. It names the *consumer's own input port* in every measured join failure
  // (3891760 n1.in-fuel, 1376111 n8.in-ore, 6752307 n23.in-iron-plate). The old second opinion here (`sealedInputs`,
  // a 32-tile lane-escape check) disagreed in all three and vetoed the only cheap remedy. A flood that hit the window
  // edge (`edge`) is not enclosure: the wider-window replan above answers that first.
  // B577 (user, in-session 2026-12-27): inputs and outputs by one rule.
  for (const s of LO.sealedPorts(f.layout, evidence)) {
    const n = f.graph.nodes[s.port.module]
    if (n === undefined) continue
    let busy: string | undefined
    for (const o of f.goals) {
      if (o === g || (o.status !== "building" && o.status !== "planning")) continue
      for (const e of o.edges) if (e.from === n.role || e.to === n.role) busy = o.id
    }
    if (busy !== undefined) {
      log(`[rival-engineers] faction ${ctx.faction.name}: ${n.role} (${n.id}) has its ${s.port.port} ${s.side} lane walled in; relocation waits for goal ${busy} (B57)`)
      // B291: goals that need the port wait for that goal instead of failing again.
      ;(f.sealHolds ??= {})[s.side === "output" ? n.role : CS.portKey(n.role, s.port.port)] ??= { goal: busy, tick: ctx.tick }
      continue
    }
    if (s.side === "output") {
      // B233: its replacement is planned with this consumer, so the route out is part of choosing its place.
      const [consumer] = string.match(s.subject, "=>([^%.]+)%.")
      if (consumer !== undefined) (f.coPlan ??= {})[n.role] = consumer
    }
    FU.relocate(ctx, n, `B57 ${n.role}`, `has its ${s.port.port} ${s.side} lane walled in (goal ${g.id}: ${s.subject})`)
    return n.role
  }
  return undefined
}

/**
 * D55: gives up a worked-out mine (P36's relocation: deconstructed, out of the layout and graph); the design plans its
 * producer again on fresh ore. Not while a plan works on a copy of the layout, nor while a goal builds a connection from it.
 */
function relocateDepleted(ctx: Ctx, n: LogicalNode, why: string, say: (this: void, result: string) => void): void {
  // D76: nothing is deconstructed here. The provider is marked as retiring and the design plans a replacement for its
  // consumers; `serviceRetiring` deconstructs it once that replacement is built or its drills run dry.
  FU.beginRetire(ctx, n, `D55 ${n.role}`, `is worked out (${why})`, true)
  say("retiring: it keeps producing until its replacement is built (D55, D76)")
}

/** `waits` (B544): it only waits for another goal: no try used up, and no plan held for it (`deferred` holds plans, B253). */
type RemedySay = (this: void, result: string, deferred?: boolean, waits?: boolean) => void

/** D69: one handler per remedy kind (was one ~270-line function branching on the kind and on the key's prefix). */
const REMEDIES: Record<RemedyKind, (this: void, ctx: Ctx, r: Remedy, say: RemedySay) => void> = {
  upkeep: (ctx, r, say) => {
    const f = ctx.f
    // B443: the crew fuels steam blocks and `upkeep.fuel` modules only; a module with a fuel port gets its belt back.
    const n = r.node !== undefined ? f.graph.nodes[r.node] : undefined
    if (r.item !== undefined) {
      if (n === undefined) {
        say("cannot ask: the node left the graph")
        return
      }
      const items = ((f.feedAsk ??= {})[n.role] ??= {})
      items[r.item] = true
      say(`the design is asked for a new ${r.item} feed (B447)`)
      return
    }
    if (n !== undefined && n.kind === "module" && f.fuelAsk?.[n.role] !== true) {
      ;(f.fuelAsk ??= {})[n.role] = true
      if (ST.feedAsks(f, ctx.faction.brain!.catalog.fuel).some((a) => a.to === n.role)) {
        say("the design is asked for a new fuel belt (B443)")
        return
      }
      delete f.fuelAsk[n.role]
    }
    f.lastUpkeep = -math.huge
    upkeep(ctx)
    f.lastUpkeep = ctx.tick
    say("upkeep pass")
  },
  // B60 group remedy: a shared trunk at capacity. The provider keeps every consumer it serves; the design caps it at
  // its real capacity and gives the residual demand a parallel role (with merge side-loads), instead of asking this
  // one to grow into a belt that is already full.
  parallel: (ctx, r, say) => {
    const f = ctx.f
    const n = f.graph.nodes[r.node!]
    if (n === undefined) {
      say("cannot split: the node left the graph")
      return
    }
    // B262 (Codex review): this rule wants it short too; the sealed-input cleanup must not unmark it.
    CS.remove((f.constraints ??= {}), "sealedShort", n.role)
    if (!CS.add((f.constraints ??= {}), "providerShort", n.role)) {
      say("group remedy: already split")
      return
    }
    say(`group remedy: ${n.role} keeps its consumers and the rest go to a parallel provider`)
  },
  grow: (ctx, r, say) => {
    const f = ctx.f
    // A plan in flight works on a copy of the layout and replaces it when adopted: grow after it.
    const busyGrow = activeGoal(f, "grow")
    if (planning(f) !== undefined || (busyGrow !== undefined && busyGrow.growth?.node === r.node)) return
    const n = f.graph.nodes[r.node!]
    const m = n !== undefined ? LO.findModule(f.layout, n.id) : undefined
    if (n === undefined || m === undefined || LO.growthDef(m).expand === undefined) {
      if (n !== undefined && f.retiring?.[n.role] !== undefined) return
      if (n?.kind === "module" && n.item !== undefined && m !== undefined) {
        const need = FU.outputDraw(f, n)
        if (need > LG.rateIn(n.capacity.outputs, n.item) + 1e-6 && FU.rebuildLarger(ctx, n, designContext(ctx), n.item, need, [])) {
          say("rebuilding larger (D103)")
          return
        }
      }
      // B350: a flat-out module with no expansion is a fixed-capacity provider (B60): the design keeps it and plans a
      // parallel provider for the rest, as after failed growths.
      if (n !== undefined && m !== undefined && CS.add((f.constraints ??= {}), "providerShort", n.role)) say(`cannot grow: no expandable module; ${n.role} keeps its consumers and the rest go to a parallel provider`)
      else say("cannot grow: no expandable module")
      return
    }
    growNode(ctx, r, say, n, false)
  },
  // A worked-out outpost must expand now (it is starving the line), so only a growth of the SAME node blocks it (D52:
  // a depleted outpost expands even while other goals plan or grow).
  deplete: (ctx, r, say) => {
    const f = ctx.f
    const busyGrow = activeGoal(f, "grow")
    if (busyGrow !== undefined && busyGrow.growth?.node === r.node) return
    const n = f.graph.nodes[r.node!]
    const m = n !== undefined ? LO.findModule(f.layout, n.id) : undefined
    if (n === undefined || m === undefined) {
      say("cannot grow: no expandable module")
      return
    }
    // D55 (user, 2026-10-20): a worked-out mine that can't expand in place (a completed whole-patch mine, or a partial one
    // with no `expand`) first moves to the next free part of its own patch; with nothing better left there, it retires
    // and is planned again elsewhere.
    if (m.minePlan?.complete === true || (m.minePlan !== undefined && m.canonical.expand === undefined)) {
      const before = f.goals.length
      const moved = startGrow(ctx, { kind: "grow", nodes: [], edges: [], techs: [], growth: { role: n.role, node: n.id, units: 1, need: 0, have: 0, reclaim: true } })
      // B52: it reroutes a connection still being built: try again later.
      if (moved === "wait") return
      if (moved === true && f.goals.length > before) {
        say(`goal ${f.goals[f.goals.length - 1].id} moves it to the next part of its patch (D55)`)
        return
      }
      relocateDepleted(ctx, n, ctx.waiting[ctx.waiting.length - 1] ?? "its patch is used up", say)
      return
    }
    // D55: a depleted mine with neither an in-place `expand` nor a whole-patch plan (a shared mine) retires and is
    // planned again elsewhere. Without this it repeats "cannot grow" every check while its consumers starve (B59, seed
    // 3333: n39, logistic science).
    if (m.canonical.expand === undefined) {
      relocateDepleted(ctx, n, ctx.waiting[ctx.waiting.length - 1] ?? "its ore is used up", say)
      return
    }
    growNode(ctx, r, say, n, true)
  },
  // Repair: re-place the missing pieces of the edge's route (belt) or pole lines (power).
  repair: (ctx, r, say) => {
    const f = ctx.f
    const handOver = (owners: string[]): void => EX.handOverStalled(ctx, owners, (g) => transitionGoal(g, "failed"))
    /**
     * B88: routes `routes` (and every route tapping them) again in place, to their ports as they are now, as a repair goal:
     * the old pieces the new routes don't reuse are picked up first, then the new ones placed. The graph keeps its edges;
     * their physical routes follow. Returns false when no reroute was found. `verify` (B398) judges the new layout: a
     * reason from it means the reroute would not fix what it is for, and it is not built.
     */
    const rerouteInPlace = (routes: IDS.RouteId[], why: string, verify?: (this: void, layout: LayoutState, routes: IDS.RouteId[]) => string | undefined): boolean => {
      const t = storage.terrains?.[f.terrain]
      if (t === undefined || routes.length === 0) return false
      const tree = LO.dependentRoutes(f.layout, routes)
      // B180: never reroute a route another goal is still placing; try again once it is built.
      const placing = GH.placingOwners(f, ctx.tick, ctx.config.stallTicks, (id) => RT.getPlannerEntry(id)?.build?.parts)
      const busy = tree.find((rid) => placing[rid] !== undefined)
      if (busy !== undefined) {
        say(`reroute waits for ${placing[busy]} to finish placing ${busy} (B180)`, true)
        return true
      }
      let all = RT.tiers()
      const maxUg = maxUndergroundNow(ctx)
      if (maxUg !== undefined) all = all.map((x) => ({ ...x, maxUnderground: math.min(x.maxUnderground, maxUg) }))
      // The whole factory, with the router's detour room around it.
      const base = policyFor(ctx.config)
      const policy = tree.length > routes.length ? { ...base, topology: "splitter-tap" as const } : base
      let x1 = math.huge
      let y1 = math.huge
      let x2 = -math.huge
      let y2 = -math.huge
      for (const m of f.layout.modules) {
        x1 = math.min(x1, m.rect.x); y1 = math.min(y1, m.rect.y)
        x2 = math.max(x2, m.rect.x + m.rect.w); y2 = math.max(y2, m.rect.y + m.rect.h)
      }
      for (const rid of f.layout.routeOrder) {
        for (const k of f.layout.routes[rid].tiles) {
          x1 = math.min(x1, keyX(k)); y1 = math.min(y1, keyY(k))
          x2 = math.max(x2, keyX(k) + 1); y2 = math.max(y2, keyY(k) + 1)
        }
      }
      const pad = policy.router.margin
      const region: Rect = { x: x1 - pad, y: y1 - pad, w: x2 - x1 + 2 * pad, h: y2 - y1 + 2 * pad }
      const plan = planReroute(f.layout, RT.claimView(ctx.faction.name, ctx.faction.surface, terrainView(t)), prototypeFacts, policy, all[0], tree, region, undefined, RI.ridersOf(f.graph, f.layout))
      if (!plan.ok) {
        log(`[rival-engineers] faction ${ctx.faction.name}: B88 reroute of ${tree.join(", ")} failed: ${plan.reason}`)
        return false
      }
      // B398 (`fx8` seed 11, 11.3-15.9 h): the B248 reroute came back with the same over-long segment and was built anyway,
      // 33 times ("2 entities to pick up, 2 to build"), while every water consumer starved. A reroute that leaves the fault
      // in place is said and not built; the remedy's tries run out instead of rebuilding forever.
      const still = verify?.(plan.layout, plan.routes)
      if (still !== undefined) {
        say(`routed again, ${still}: the reroute is not built (B398)`)
        return true
      }
      handOver(tree)
      f.layout = plan.layout
      // B278 (`acc6` seed 44444, 9.4 h): the plan is a layout-to-layout diff, so a piece the old layout had but the world
      // lost (B102's belt back under a picked-up splitter failed) stays "unchanged" and is never placed. Three reroutes of
      // the copper ore port each left that hole, used up the edge's remedies, and the main copper smelter starved for good.
      // Pieces of the new routes missing from the world are built too.
      const planned: Record<string, boolean> = {}
      for (const s of plan.add) planned[`${s.name}@${s.x},${s.y}`] = true
      const lost = checkBuild(ctx.surface, ctx.faction.force, plan.layout, { modules: [], routes: plan.routes, poles: [] }, undefined, ctx.faction).missing
      let restored = 0
      for (const s of lost) {
        if (planned[`${s.name}@${s.x},${s.y}`] === true) continue
        planned[`${s.name}@${s.x},${s.y}`] = true
        plan.add.push(s)
        restored++
      }
      if (restored > 0) log(`[rival-engineers] faction ${ctx.faction.name}: B278 reroute also re-places ${restored} lost piece(s) of its routes (first ${lost[0].name} at ${lost[0].x},${lost[0].y})`)
      const reserved = ctx.faction.brain!.reserved
      for (const k of BL.partTiles(plan.layout, { modules: [], routes: plan.routes, poles: [] })) reserved[k] = true
      resyncReserved(ctx.faction, plan.layout)
      RI.followRoutes(f.graph, plan.layout, plan.covered, undefined, plan.left)
      if (plan.left !== undefined) say(`${plan.left.join(", ")} rode on the rerouted belts and found no way with them: the design plans it again (B503)`)
      // B360 (`d98f11` seed 11, 20.3 h): picking up the whole tree before placing anything cut a mall iron trunk and
      // every tap on it for the length of a 959-piece rebuild, and blue science fell to 0. New plain belts, pipes and
      // poles on tiles the old pieces leave free go first (make before break, as D71 does for poles); the old pieces are
      // picked up once those stand, then the rest is placed (a ghost can't go where a belt stands).
      const old = oldPieces(ctx.surface, ctx.faction, plan.remove)
      // B501: a reroute that waits behind other builds leaves the line cut once its old pieces are gone (g113: 487 pieces
      // of the main ore trunk).
      const priority = GH.repairPriority(ctx.config.factoryBuildPriority, GH.POWER_JOB_PRIORITY)
      const clearJobs: IDS.JobId[] = []
      // B296: bootstrap sites (a depot's chests) standing where the new pieces go make way, as for a growth.
      const under: Record<number, boolean> = {}
      for (const sp of plan.add) under[tkey(math.floor(sp.x), math.floor(sp.y))] = true
      for (const e of evictSites(ctx.faction, ctx.surface, under, `repair of ${tree[0]} (B296)`)) clearJobs.push(JF.claimClearJob(ctx.faction, e, priority))
      const poleWait: RT.PoleWait = { specs: [], blockers: [] }
      const early = RT.placeBeforeBreak(ctx.surface, ctx.faction, plan.add, clearJobs, old, RT.beforeBreak, { fuel: { item: ctx.faction.brain!.catalog.fuel, count: 5 }, priority }, poleWait)
      const staged = early.length > 0 || poleWait.specs.length > 0
      if (!staged) for (const e of old) clearJobs.push(JF.addClearJob(ctx.faction, e, priority))
      const g: FactoryGoal = {
        id: IDS.goalId(`g${f.nextGoal++}`),
        kind: "repair",
        status: "building",
        nodes: [],
        edges: [],
        techs: [],
        attempts: 1,
        radius: 0,
        createdTick: ctx.tick,
        plannedTick: ctx.tick,
        placed: 0,
        rounds: 0,
        reason: why,
        growBuild: staged
          ? { phase: "poles", clearJobs, add: plan.add, ghosts: [], placeJobs: [], poleJobs: early, poleWait, breakAfter: old, priority }
          : { phase: clearJobs.length > 0 ? "clear" : "place", clearJobs, add: plan.add, ghosts: [], placeJobs: [], priority },
      }
      f.goals.push(g)
      EX.dropPolesFromBuilding(ctx.surface, ctx.faction, f.goals, g, plan.layout, RT.getPlannerEntry)
      say(`its routes do not reach their port in the layout: goal ${g.id} reroutes ${tree.length} routes in place (${plan.remove.length} entities to pick up, ${plan.add.length} to build, ${early.length} of them before the pick-up) (B83, B88, B360)`)
      return true
    }
    /**
     * The pieces `check` found wrong (missing, misdirected, stale, intruders) and `clogged`'s belts are re-placed by a
     * repair goal (or it waits for the goal still placing them, B180). B385: the shared-port repair uses it too.
     */
    const repairPieces = (check: BuildCheck, clogged: { spec: EntitySpec; entity: LuaEntity }[]): void => {
      // B52: a belt facing the wrong way is picked up first, then placed as planned (a ghost on the live one never revives).
      // B56: so are the faction's own stale belt pieces standing where a missing route piece goes.
      // B180: pieces another goal is still placing are its own to place: re-placing them too raced it for the same tiles.
      const placing = GH.placingOwners(f, ctx.tick, ctx.config.stallTicks, (id) => RT.getPlannerEntry(id)?.build?.parts)
      const busy = [...check.missing, ...check.misdirected.map((w) => w.spec), ...check.stale.map((x) => x.spec), ...clogged.map((c) => c.spec)].find((x) => placing[x.owner] !== undefined)
      if (busy !== undefined) {
        say(`waits for ${placing[busy.owner]} to finish placing ${busy.owner} (B180)`, undefined, true)
        return
      }
      handOver([...check.missing, ...check.misdirected.map((w) => w.spec), ...check.stale.map((x) => x.spec), ...clogged.map((c) => c.spec)].map((x) => x.owner))
      const clearJobs: IDS.JobId[] = []
      // B454 (`wr29` seed 5387208, 11.3-14.3 h): emptying a belt takes it out of a line that starves. At the plain build
      // priority its 74 belts waited hours behind urgent builds with belts in stock: it goes ahead like any goal that
      // restores a supply (P80).
      // B501 (`xx95fix` seed 555555, 7.7-9.7 h): so does every repair, missing pieces too.
      const priority = GH.repairPriority(ctx.config.factoryBuildPriority, GH.POWER_JOB_PRIORITY)
      // B370 (`b368` seed 3333, 9.6-10.1 h): a clear job another goal already scheduled is waited for too. A repair that only
      // added jobs for entities without one went straight to placing over a stale splitter the previous repair's job had
      // not picked up yet; two repairs in a row placed nothing for 10 rounds each and steel had no iron for 30 game-min.
      for (const w of check.misdirected) clearJobs.push(JF.claimClearJob(ctx.faction, w.entity, priority))
      for (const s of check.stale) for (const e of s.entities) clearJobs.push(JF.claimClearJob(ctx.faction, e, priority))
      // B306: a ghost intruder has nothing to mine: it is removed at once. B310: the log below reads the first one's
      // position, so it is taken before (reading a destroyed ghost killed the game: b309r seed 44444, 7.7 h).
      const firstIntruder = check.intruders.length > 0 ? `${check.intruders[0].position.x},${check.intruders[0].position.y}` : ""
      for (const e of check.intruders) if (e.type === "entity-ghost") e.destroy()
      else clearJobs.push(JF.claimClearJob(ctx.faction, e, priority))
      for (const c of clogged) clearJobs.push(JF.claimClearJob(ctx.faction, c.entity, priority))
      // B345: bootstrap sites (live or retired) standing where the pieces go make way first, as for a reroute (B296).
      const under: Record<number, boolean> = {}
      for (const sp of [...check.missing, ...check.misdirected.map((w) => w.spec), ...check.stale.map((x) => x.spec)]) under[tkey(math.floor(sp.x), math.floor(sp.y))] = true
      for (const e of evictSites(ctx.faction, ctx.surface, under, `repair of ${r.edge ?? r.key} (B345)`)) clearJobs.push(JF.claimClearJob(ctx.faction, e, priority))
      const g: FactoryGoal = {
        id: IDS.goalId(`g${f.nextGoal++}`),
        kind: "repair",
        status: "building",
        nodes: [],
        edges: [],
        techs: [],
        attempts: 1,
        radius: 0,
        createdTick: ctx.tick,
        plannedTick: ctx.tick,
        placed: 0,
        rounds: 0,
        reason: r.why,
        // B101: the missing pieces too go through the clear phase (trees in their way are cleared before their ghosts).
        growBuild: { phase: "clear", clearJobs, add: [...check.misdirected.map((w) => w.spec), ...check.stale.map((s) => s.spec), ...check.missing, ...clogged.map((c) => c.spec)], ghosts: [], placeJobs: [], priority },
      }
      f.goals.push(g)
      let turned = check.misdirected.length > 0 ? `, turns ${check.misdirected.length} facing the wrong way (first ${check.misdirected[0].spec.name} at ${check.misdirected[0].spec.x},${check.misdirected[0].spec.y})` : ""
      if (check.stale.length > 0) turned += `, picks up stale belts under ${check.stale.length} (first ${check.stale[0].spec.name} at ${check.stale[0].spec.x},${check.stale[0].spec.y} over ${check.stale[0].entities[0].name})`
      if (check.intruders.length > 0) turned += `, picks up ${check.intruders.length} underground(s) inside its underground spans (first at ${firstIntruder}) (B95)`
      if (clogged.length > 0) turned += `, empties ${clogged.length} belt(s) of ${clogged[0].spec.owner} holding a foreign item or another input on both lanes (first at ${clogged[0].spec.x},${clogged[0].spec.y}) (B107, B124)`
      if (check.orphans.length > 0) turned += `, ${check.orphans.length} of them ghosts no job builds (first ${check.orphans[0].name} at ${check.orphans[0].x},${check.orphans[0].y})`
      say(`goal ${g.id} re-places ${check.missing.length} entities${turned}`)
    }
    // B140: several feeds share one consumer port. Reroute the whole merge tree once instead of repairing each feed
    // into "nothing missing".
    if (r.key.indexOf("shared:") === 0) {
      const rep = r.edge !== undefined ? f.graph.edges[r.edge] : undefined
      if (rep === undefined) return
      if (planning(f) !== undefined) {
        say("the shared port reroutes after the current plan", true)
        return
      }
      const routes: IDS.RouteId[] = []
      for (const id of f.graph.edgeOrder) {
        const o = f.graph.edges[id]
        if (o === undefined || o.kind !== "belt" || o.to !== rep.to || o.toPort !== rep.toPort || o.item !== rep.item) continue
        for (const rid of o.physical) if (f.layout.routes[rid] !== undefined && routes.indexOf(IDS.routeId(rid)) < 0) routes.push(IDS.routeId(rid))
      }
      // B385 (`fx5` seed 11, 6.8-8.2 h): every feed of n60's ore port read full at its producer and empty at n60. Old
      // underground ends a tier rework had swapped fast stood inside the merged trunk's underground spans and took their
      // pairing. This remedy only rerouted the tree in place: the layout was right, so the reroutes placed nothing (g127: 0
      // entities) while the edge check that finds such intruders (B95) never ran for a shared port. The merge tree's
      // pieces are checked against the world first, as one edge's would be.
      const rc = routeCheck(f.layout, routes)
      const world = checkBuild(ctx.surface, ctx.faction.force, f.layout, { modules: [], routes: rc.routes, poles: [] }, rc.only, ctx.faction)
      if (world.missing.length > 0 || world.misdirected.length > 0 || world.stale.length > 0 || world.intruders.length > 0) {
        repairPieces(world, [])
        return
      }
      // B340 (b338r seed 3333, 13.2-14.3 h): copper plates on both lanes of two science lines' iron feeds held their ports
      // full while the assemblers starved; the shared-port remedy rerouted the same 10 routes in place five times (0 to
      // pick up, 0 to build), as a reroute cannot empty a belt. Belts holding a foreign item are emptied first (B107/B124).
      if (rep.toPort !== undefined) {
        const to = LG.connectModule(f.graph, rep.to, (id: string) => LO.findModule(f.layout, id) !== undefined) ?? rep.to
        const clog = cloggedBelts(ctx.surface, ctx.faction.force, f.layout, to, rep.toPort, routes)
        if (clog.length > 0) {
          const placing = GH.placingOwners(f, ctx.tick, ctx.config.stallTicks, (id) => RT.getPlannerEntry(id)?.build?.parts)
          const busy = clog.find((c) => placing[c.spec.owner] !== undefined)
          if (busy !== undefined) {
            say(`waits for ${placing[busy.spec.owner]} to finish placing ${busy.spec.owner} (B180)`, undefined, true)
            return
          }
          handOver(clog.map((c) => c.spec.owner))
          const clearJobs: IDS.JobId[] = []
          // B454: ahead of other builds, as above.
          const priority = GH.repairPriority(ctx.config.factoryBuildPriority, GH.POWER_JOB_PRIORITY)
          for (const c of clog) clearJobs.push(JF.claimClearJob(ctx.faction, c.entity, priority))
          const g: FactoryGoal = {
            id: IDS.goalId(`g${f.nextGoal++}`),
            kind: "repair",
            status: "building",
            nodes: [],
            edges: [],
            techs: [],
            attempts: 1,
            radius: 0,
            createdTick: ctx.tick,
            plannedTick: ctx.tick,
            placed: 0,
            rounds: 0,
            reason: r.why,
            growBuild: { phase: "clear", clearJobs, add: clog.map((c) => c.spec), ghosts: [], placeJobs: [], priority },
          }
          f.goals.push(g)
          say(`goal ${g.id} empties ${clog.length} belt(s) holding a foreign item or another input on both lanes (first ${clog[0].spec.owner} at ${clog[0].spec.x},${clog[0].spec.y}) (B340, B107, B124)`)
          return
        }
      }
      if (rerouteInPlace(routes, r.why)) return
      say("could not reroute the shared port")
      return
    }
    const e = f.graph.edges[r.edge!]
    if (e === undefined) return
    const parts: BuildParts = { modules: [], routes: [], poles: [] }
    if (e.kind === "power") {
      // B282 (`acc7` seed 44444, 10 h): four pole islands (55 machines unpowered) hung off the grid through poles of
      // *other* lines the world had lost (gaps of 10-18 tiles, no ghosts). Only this edge's own line was checked, so every
      // repair said "nothing missing (the layout's poles reach it)". A power repair re-places every lost layout pole.
      for (const p of f.layout.poles ?? []) parts.poles.push(p.id)
    } else {
      for (const rid of e.physical) if (f.layout.routes[rid] !== undefined) parts.routes.push(IDS.routeId(rid))
      // M7c.8: a fluid route's pump poles are part of it (plan deltas before the fix never built them).
      for (const p of f.layout.poles ?? []) if (e.physical.some((rid) => p.line === LO.pumpPoleLine(rid))) parts.poles.push(p.id)
    }
    // M7c.8: with the splitters other routes stand on its tiles (`routeCheck`).
    let only: ((this: void, s: EntitySpec) => boolean) | undefined
    if (e.kind === "belt") {
      const rc = routeCheck(f.layout, parts.routes)
      parts.routes = rc.routes
      only = rc.only
    }
    const check = checkBuild(ctx.surface, ctx.faction.force, f.layout, parts, only, ctx.faction)
    let clogged: { spec: EntitySpec; entity: LuaEntity }[] = []
    if (e.kind === "power") {
      // B47: built modules' own poles carry the network too (a completed mine's poles linked two new modules): missing
      // ones are re-placed like line poles. Never their machines (D49).
      const built: BuildParts = { modules: [], routes: [], poles: [] }
      for (const n of LG.nodesOf(f.graph)) if (n.lifecycle === "built" && LO.findModule(f.layout, n.id) !== undefined) built.modules.push(n.id)
      const own = checkBuild(ctx.surface, ctx.faction.force, f.layout, built, (s) => prototypes.entity[s.name]?.type === "electric-pole", ctx.faction)
      for (const s of own.missing) check.missing.push(s)
      for (const s of own.orphans) check.orphans.push(s)
    } else if (e.kind === "belt") {
      // B201 (`m7-b199` seed 3333, min 104-194): the belts inside the edge's two modules carry its items too. An abandoned
      // growth (B20/B138) had already picked up the mall smelter's tail; the route stood whole to the moved port, the
      // reconciler found "nothing missing" for 90 game-min and research stopped. Missing belt and pipe pieces of either module are
      // re-placed like route pieces; never its machines (D49).
      const ends: BuildParts = { modules: [], routes: [], poles: [] }
      const inLayout = (id: string): boolean => LO.findModule(f.layout, id) !== undefined
      for (const node of present(e.from, e.to)) {
        const id = LG.connectModule(f.graph, node, inLayout) ?? node
        if (inLayout(id) && f.graph.nodes[id]?.lifecycle === "built" && ends.modules.indexOf(id) < 0) ends.modules.push(id)
      }
      const lines = checkBuild(ctx.surface, ctx.faction.force, f.layout, ends, (sp) => RT.isLine(prototypes.entity[sp.name]?.type), ctx.faction)
      for (const sp of lines.missing) check.missing.push(sp)
    }
    if (check.missing.length === 0 && check.misdirected.length === 0 && check.stale.length === 0 && check.intruders.length === 0) {
      // B83: every entity stands, but the edge's routes do not bring items to the consumer's port in the layout (a
      // side-load stub onto a trunk that is gone). Its own routes are dropped (belts picked up) with the edge, and the
      // design plans the connection again.
      if (e.kind === "belt" && check.conflicts.length === 0 && e.toPort !== undefined) {
        const inLayout = (id: string): boolean => LO.findModule(f.layout, id) !== undefined
        const to = LG.connectModule(f.graph, e.to, inLayout) ?? e.to
        if (!LO.routesLand(f.layout, e.physical, { module: to, port: e.toPort })) {
          const own: IDS.RouteId[] = []
          for (const rid of e.physical) {
            const r = f.layout.routes[rid]
            if (r === undefined || r.conn !== e.role) continue
            own.push(IDS.routeId(rid))
            // B313: the edge's own route aimed at another module's port (an old B289 re-root) is rerouted to the edge's.
            if (r.to.module !== to || r.to.port !== e.toPort) {
              log(`[rival-engineers] faction ${ctx.faction.name}: B313 ${rid} went to ${r.to.module}.${r.to.port}; rerouted to ${to}.${e.toPort}`)
              r.to = { module: to, port: e.toPort }
            }
          }
          // B88 (soak vps-b85-r1264816): the routes are routed again in place, with the taps hanging off them, to the
          // ports as they are now (the edges stay: the design need not plan anything again; dropping them left the power
          // plant crew-fuelled for 400 game-min). A plan in progress works on a copy of the layout: wait for it.
          if (planning(f) !== undefined) {
            say(`its routes do not reach ${e.to}.${e.toPort} in the layout: rerouted after the current plan (B83)`, true)
            return
          }
          // B547 (`c2randb` seed 8033112, 5.55 h): a plastic row's coal came over a line a reroute goal was still laying; the
          // edge had no route of its own, "0 routes dropped", and its new 8/s mine was never joined to the row again.
          if (own.length === 0) {
            const placing = GH.placingOwners(f, ctx.tick, ctx.config.stallTicks, (id) => RT.getPlannerEntry(id)?.build?.parts)
            const busy = GH.placingAtPort(f.layout.routes, placing, to, e.toPort, e.physical)
            if (busy !== undefined) {
              say(`waits for ${placing[busy]} to finish placing ${busy} (B180)`, undefined, true)
              return
            }
          }
          if (rerouteInPlace(own, r.why)) return
          // The reroute failed. A kept tapped route still bore the connection's id, and planned again the new route
          // replaced it in place (ripping its taps) while tapping one of them: an orphan tap. Its taps go with it, and
          // their edges are planned again too.
          const tree = LO.tapTree(f.layout, own)
          const inTree: Record<string, boolean> = {}
          for (const rid of tree) inTree[rid] = true
          const edges: string[] = [e.id]
          for (const id of f.graph.edgeOrder) {
            const o = f.graph.edges[id]
            if (o === undefined || o.id === e.id || o.kind !== "belt") continue
            if (o.physical.some((rid) => inTree[rid] && f.layout.routes[rid]?.conn === o.role)) edges.push(o.id)
          }
          const dropped = abandonParts(ctx.surface, ctx.faction, f.layout, { modules: [], routes: tree, poles: [] }, ctx.config.factoryBuildPriority)
          for (const id of edges) LG.removeEdge(f.graph, id)
          resyncReserved(ctx.faction, f.layout)
          say(`its routes do not reach ${e.to}.${e.toPort} in the layout: ${tree.length} routes dropped (${dropped.clearJobs.length} entities to pick up), the design plans ${edges.length === 1 ? "the connection" : `${edges.length} connections`} again (B83, B88)`)
          return
        }
      }
      let over: string | undefined
      // B248 (bench8 seed 44444): every pipe stands, but taps joined one segment past the pipeline extent and it carries
      // nothing ("nothing missing" for hours). The taps on it are routed again, which now counts the whole segment
      // and puts pumps in.
      if (e.kind === "belt" && check.missing.length === 0 && check.conflicts.length === 0) {
        const long = overlongSegment(f.layout, e.physical).taps
        if (long.length > 0) {
          if (planning(f) !== undefined) {
            say(`${long.length} fluid taps share a segment past the pipeline extent: rerouted after the current plan (B248)`, true)
            return
          }
          say(`${long.length} fluid taps share a segment past the pipeline extent: routing them again with pumps (B248)`)
          if (rerouteInPlace(long, r.why, (layout, routes) => {
            const left = overlongSegment(layout, routes)
            return left.taps.length === 0 ? undefined : `${left.taps.length} taps still share a ${left.extent}-tile segment`
          })) return
        } else {
          // B398: the layout's segments fit; the game may still disagree (a joint the layout does not model).
          over = MS.overextendedPipe(ctx.surface, ctx.faction.force, f.layout, e.physical)
        }
      }
      // B354 (b350r seed 3333, 18 h): every pipe stood, but the tap feeding n122 started beside a pipe-to-ground of the
      // petroleum line (its line was routed again after the tap was laid), and a pipe-to-ground joins only along its axis:
      // the tap's segment stayed empty for hours, "nothing missing". The layout's own connection rules (a tap starts beside
      // a plain pipe of its line, a tap splitter stands on a straight belt, a route ends into its port...) are checked on
      // the edge's routes; any route that breaks one is routed again in place.
      if (e.kind === "belt" && check.missing.length === 0 && check.conflicts.length === 0) {
        const mine: Record<string, boolean> = {}
        for (const rid of LO.dependentRoutes(f.layout, e.physical.map((x) => IDS.routeId(x)))) mine[rid] = true
        const broken: IDS.RouteId[] = []
        const first: string[] = []
        for (const prob of LO.checkLayout(f.layout, { block: () => 0 } as never, (ug) => prototypes.entity[ug]?.max_underground_distance ?? 5).problems) {
          const cut = prob.indexOf(": ")
          const rid = cut > 0 ? prob.substring(0, cut) : ""
          if (mine[rid] !== true || prob.indexOf("blocked terrain") >= 0 || prob.indexOf("shares a tile") >= 0 || prob.indexOf("inside module") >= 0) continue
          if (broken.indexOf(rid as IDS.RouteId) < 0) broken.push(rid as IDS.RouteId)
          if (first.length < 2) first.push(prob)
        }
        if (broken.length > 0) {
          if (planning(f) !== undefined) {
            say(`${broken.length} route(s) break the layout's connection rules (${first.join("; ")}): rerouted after the current plan (B354)`, true)
            return
          }
          say(`${broken.length} route(s) break the layout's connection rules (${first.join("; ")}): routing them again (B354)`)
          if (rerouteInPlace(broken, r.why)) return
        }
      }
      // B67: with every planned pole standing, say whether the plan itself leaves the consumer off the network (a layout
      // gap, e.g. a growth that moved its poles) or the plan joins it and the game disagrees.
      const off = e.kind === "power" && e.to !== undefined && PW.unpoweredModules(f.layout, prototypeFacts).indexOf(e.to) >= 0
      // B210: the layout's poles reach it, but the game may have wired none (every pole near it had 5 wires).
      let island = false
      if (e.kind === "power" && e.to !== undefined && !off) {
        const wired = BP.builtPoles(ctx.surface, ctx.faction.force)
        island = PW.unpoweredModules(f.layout, prototypeFacts, wired).indexOf(e.to) >= 0
      }
      // B107: every piece stands, but another input fills both lanes of the consumer's belts past this port: they are
      // picked up (emptied) and placed again. B124: so are its belts and the edge's route belts that hold a foreign item.
      if (e.kind === "belt" && check.conflicts.length === 0 && e.toPort !== undefined) {
        const inLayout = (id: string): boolean => LO.findModule(f.layout, id) !== undefined
        clogged = cloggedBelts(ctx.surface, ctx.faction.force, f.layout, LG.connectModule(f.graph, e.to, inLayout) ?? e.to, e.toPort, e.physical.map((rid) => IDS.routeId(rid)))
        // B588: what the repair sees now stands until the next reading.
        e.held = clogged.length > 0
      }
      // B210: an island the game left unwired gets a plan of its own: no module, no connection, only the pole step, which
      // sees the built poles' networks and joins it through poles with a free wire. One such plan per stall window: a
      // failed one (every pole full) is not retried at every reconciler pass.
      // B229: so does a module the layout's own poles leave off the grid (a dropped pole that was never built).
      if ((island || off) && clogged.length === 0 && planning(f) === undefined && !f.goals.some((x) => x.kind === "repair" && x.nodes.length === 0 && x.growBuild === undefined && (x.status === "planning" || x.status === "building" || x.createdTick > ctx.tick - ctx.config.stallTicks))) {
        startGoal(ctx, { kind: "repair", nodes: [], edges: [], techs: [] })
        say(off ? "the layout's poles do not reach it: a pole plan joins it (B229)" : "its poles reach the grid's, but the game wired none: a pole plan joins it (B210)")
        return
      }
      if (clogged.length === 0) {
        // B389: a belt edge with nothing missing and nothing clogged says what stands at the port (fx6 seed 1212121: the
        // plastic plant starved of coal for ten game-hours, 26 times "nothing missing", out of the frame dumps' reach).
        let at = ""
        if (e.kind === "belt" && e.toPort !== undefined && check.conflicts.length === 0) {
          const inLayout = (id: string): boolean => LO.findModule(f.layout, id) !== undefined
          at = `; at the port: ${portSnapshot(ctx.surface, ctx.faction.force, f.layout, LG.connectModule(f.graph, e.to, inLayout) ?? e.to, e.toPort)}`
        }
        if (over !== undefined) at = `${at}; the game says ${over} is past the pipeline extent, though the layout's segments fit (B398)`
        say(check.conflicts.length > 0 ? `blocked: ${check.conflicts[0].blocker}` : e.kind === "power" ? `nothing missing (${off ? "the layout's poles do not reach it" : island ? "its poles reach the grid's, but the game wired none: the next plan joins it (B210)" : `the layout's poles reach it${BP.unbuiltPoles(ctx.surface, ctx.faction, f.layout)}`})` : `nothing missing${at}`)
        return
      }
    }
    repairPieces(check, clogged)
  },
}

/** Grows a node's module by what its ore (outposts) or one unit allows; `depleted`: it is a worked-out outpost (D55). */
export function growNode(ctx: Ctx, r: Remedy, say: RemedySay, n: LogicalNode, depleted: boolean): void {
  const f = ctx.f
  const st = f.reconciler!
  const have = LG.rateIn(n.capacity.outputs, n.item ?? "")
  // D52/B21: a mining outpost expands in place over the rest of its patch; other modules grow by one unit at a time.
  // The patch is usually smaller than the belt limit, so grow only as far as the ore runs (a full-size expansion
  // would land the far drills off-ore and fail outright).
  const t = storage.terrains?.[f.terrain]
  let units = 1
  if (n.kind === "outpost" && t !== undefined) {
    units = GROW.maxExpandable(f.layout, RT.claimView(ctx.faction.name, ctx.faction.surface, terrainView(t), false), prototypeFacts, policyFor(ctx.config), n.id)
    // D55: nothing left to expand over: the mine is planned again elsewhere.
    if (units < 1) {
      if (depleted) relocateDepleted(ctx, n, "no ore in its growth area", say)
      else {
        // B263 (bench21 seed 3333): a mine with no ore to grow over cannot grow, whatever a growth goal tries. Waiting
        // for `GROW_MAX_FAILS` failed growths left its consumers starved for 16+ game-min; as a short provider now, the
        // next design plans the parallel provider (B60). The mark is cleared at the next stage like any other.
        // Codex review: `maxExpandable` is 0 for blocked ground too; only a mine whose ore runs out is marked.
        const view = RT.claimView(ctx.faction.name, ctx.faction.surface, terrainView(t!), false)
        if (GROW.outOfOre(f.layout, view, prototypeFacts, policyFor(ctx.config), n.id) && CS.add((f.constraints ??= {}), "providerShort", n.role)) {
          CS.remove(f.constraints, "sealedShort", n.role)
          say("cannot grow: no ore in the growth area; planning a parallel provider (B263)")
        } else {
          // B365 (`b363full` seed 3333, 8-11 h): growth blocked by the ground around the mine (not its ore) said "cannot
          // grow" and returned, 20 times: no growth goal ran, so no failure was counted and B60's parallel provider never
          // came. The 2-drill coal mine n30 (1/s) fed 16 consumers; plastic, then blue, then the labs stopped. A blocked
          // growth area counts as a failed growth, like a growth plan that fails.
          const c = (f.constraints ??= {})
          const fails = (CS.value(c, "growFails", n.role) ?? 0) + 1
          CS.setValue(c, "growFails", n.role, fails)
          if (fails >= ST.GROW_MAX_FAILS && CS.add(c, "providerShort", n.role)) {
            CS.remove(c, "sealedShort", n.role)
            say(`cannot grow: its growth area is blocked (failure ${fails}); planning a parallel provider (B365)`)
          } else say(`cannot grow: its growth area is blocked (failure ${fails})`)
        }
      }
      return
    }
  }
  // B331 (b329r seed 44444, 10-13 h): an in-place upgrade is the first growth tried (D82 a), here as in the design. The
  // advanced-circuit block ran flat out at its planned rate (so the design never marked it short) with assembling
  // machine 1s, assembling machine 2 researched; this remedy only grew it by units, which hit terrain, and blue science
  // waited 2.4 game-hours for a parallel block. Needs no ground and moves no route, so a blocked growth does not stop it.
  const up = ctx.config.factoryUpgrades && n.lifecycle === "built" && CS.value(f.constraints, "noUpgrade", n.id) === undefined ? GROW.upgradeFor(f.layout, n.id, prototypeFacts, canMakeEntity(ctx)) : undefined
  if (up !== undefined && LG.rateIn(up.rates.outputs, n.item ?? "") > have + 1e-6) {
    // Codex review: an upgrade replaces the layout, so a plan in progress would be discarded as stale. Not a try: the
    // remedy is offered again on the next pass.
    if (planning(f) !== undefined) return
    const before = f.goals.length
    const ok = startGrow(ctx, { kind: "grow", nodes: [], edges: [], techs: [], growth: { role: n.role, node: n.id, units: 0, need: LG.rateIn(up.rates.outputs, n.item ?? ""), have, upgrade: true } })
    if (ok === true && f.goals.length > before) {
      say(`goal ${f.goals[f.goals.length - 1].id} upgrades it in place (D82 a, B331)`)
      // Codex review: an upgrade does not use up the growth's tries (`reconcile-max-remedies`): with them spent, a node
      // still short after its upgrades never grew by units, nor reached the parallel-provider fallback below.
      const rec = st.remedies[r.key]
      if (rec !== undefined && rec.count > 0) rec.count--
      return
    }
    // A failed upgrade is not offered again this stage; this remedy grows by units instead.
    CS.setValue((f.constraints ??= {}), "noUpgrade", n.id, 1)
    log(`[rival-engineers] faction ${ctx.faction.name}: ${n.role} not upgraded by the reconciler (${ctx.waiting[ctx.waiting.length - 1] ?? "?"}); growing by units (B331)`)
  }
  if (units < 1) { say("cannot grow: at its expansion limit"); return }
  // B242 (bench5 seed 44444): a growth refused as too disruptive was planned again by this remedy every few minutes
  // (1214-1293 entities each time). A blocked growth stays blocked; the design plans the parallel provider.
  if (!depleted && (CS.value(f.constraints, "growFails", n.role) ?? 0) >= ST.GROW_MAX_FAILS) {
    say("cannot grow: its growth is blocked this stage (a parallel provider is planned)")
    return
  }
  const before = f.goals.length
  const failsBefore = CS.value(f.constraints, "growFails", n.role) ?? 0
  const ok = startGrow(ctx, { kind: "grow", nodes: [], edges: [], techs: [], growth: { role: n.role, node: n.id, units, need: have, have } })
  // B52: waiting for a goal still building is no attempt (it doesn't use up the remedy's tries).
  if (ok === "wait") return
  say(ok === true && f.goals.length > before ? `goal ${f.goals[f.goals.length - 1].id} grows it by ${units} unit(s)` : `grow failed: ${ctx.waiting[ctx.waiting.length - 1] ?? "?"}`)
  // B52: the remedy's tries (earlier successful growths count) can run out before GROW_MAX_FAILS expansion failures:
  // its last failed try marks the growth blocked, so the design's fallback (a second steam block, other producers)
  // takes over instead of nothing.
  const fails = CS.value(f.constraints, "growFails", n.role) ?? 0
  if (ok === false && fails > failsBefore && fails < ST.GROW_MAX_FAILS && (st.remedies[r.key]?.count ?? 0) >= ctx.config.reconcileMaxRemedies) {
    CS.setValue((f.constraints ??= {}), "growFails", n.role, ST.GROW_MAX_FAILS)
    log(`[rival-engineers] faction ${ctx.faction.name}: ${n.role} growth blocked: the reconciler's ${ctx.config.reconcileMaxRemedies} tries are used up (${fails} expansion failures)`)
  }
}

function applyRemedy(ctx: Ctx, r: Remedy): void {
  const st = ctx.f.reconciler!
  REMEDIES[r.kind](ctx, r, (result, deferred, waits) => {
    // B544 (`c2fix` seed 8080808, 7.5 h): three waits for a slow goal used up the repair of blue science's engine belt; the
    // goal was done at 7.89 h, nothing tried the repair again, and science stood still.
    recordRemedy(st, r, ctx.tick, result, deferred !== true && waits !== true)
    // B253: a deferred reroute holds new plans until it runs (each key apart: Codex review).
    if (deferred === true) (ctx.f.rerouteWaits ??= {})[r.key] ??= ctx.tick
    else if (ctx.f.rerouteWaits !== undefined) delete ctx.f.rerouteWaits[r.key]
    log(`[rival-engineers] faction ${ctx.faction.name}: reconciler ${r.kind} ${r.node ?? r.edge}: ${r.why} -> ${result}`)
  })
}

// ---------------------------------------------------------------------------------------------------------
// ---------------------------------------------------------------------------------------------------------
// D38: temporary factories. Once assemblers can be built and the steam block stands, the faction builds small
// chest-fed assembler cells (generator chest-cell) for the products in `bootstrap-factories` (gears, belts, red packs
// while the labs are hand-fed). The crew fills their input chests and empties their output chests through the bootstrap
// economy (bootstrap.ts `produce`: collect, then feed the cell, then hand-craft what the cell can't make in time). A
// cell is deconstructed once the real factory covers its product: the mall's chest for buildings and intermediates,
// automated science for packs. Its small poles stay (later pole lines may run through them).

/** A temp goal that failed this many plans is not tried again. */
const TEMP_MAX_FAILED = 2


function parseCounts(value: string): { item: string; count: number }[] {
  const out: { item: string; count: number }[] = []
  for (const [item, n] of string.gmatch(value, "([^=,%s]+)%s*=%s*(%d+)")) out.push({ item, count: tonumber(n)! })
  return out
}

/** Whether the real factory makes `item` now: a built mall chest of it, or (packs) automated science. */
function tempCovered(f: FactoryState, item: string): boolean {
  if (LF.packsAutomated(f)[item]) return true
  for (const n of LG.nodesOf(f.graph, "sink")) {
    if (n.lifecycle !== "built" || ST.isTempRole(n.role)) continue
    const m = LO.findModule(f.layout, n.id)
    if (m === undefined) continue
    for (const p of m.def.ports) if (p.kind === "chest-out" && p.item === item) return true
  }
  return false
}

function tempFactories(ctx: Ctx): void {
  const f = ctx.f
  const want = parseCounts(ctx.config.bootstrapFactories)
  if (want.length === 0) return
  f.temp ??= { built: {}, retired: 0 }
  // Retire the cells whose product the real factory covers now.
  for (const n of LG.nodesOf(f.graph, "sink")) if (ST.isTempRole(n.role) && n.lifecycle === "built" && tempCovered(f, n.item!)) retireTemp(ctx, n)
  if (planning(f) !== undefined || activeGoal(f, "temp") !== undefined) return
  if (!GLC.everDone(f.goals, "power")) return
  let failed = 0
  for (const g of f.goals) if (g.kind === "temp" && g.status === "failed") failed++
  if (failed >= TEMP_MAX_FAILED) return
  const machine = ctx.entities.assembler ?? "assembling-machine-1"
  const machineRecipe = ctx.force.recipes[prototypeFacts.recipeForItem(machine) ?? machine]
  if (machineRecipe === undefined || !machineRecipe.enabled) return
  const chest = ctx.entities.chest ?? "iron-chest"
  const nodes: DesignNode[] = []
  for (const w of want) {
    if (tempCovered(f, w.item)) continue
    const recipe = prototypeFacts.recipeForItem(w.item)
    if (recipe === undefined || !ctx.force.recipes[recipe]?.enabled) continue
    for (let k = (f.temp.built[w.item] ?? 0) + 1; k <= w.count; k++) {
      const params = { recipe, machine, chest, pole: ctx.entities["researched-pole"] }
      const def = makeModule("chest-cell", params)
      const cap = LG.rateIn(def.rates.outputs, w.item)
      const inputs = def.rates.inputs.filter((r) => r.item !== "electricity").map((r) => ({ item: r.item, rate: r.perSecond, port: `in-${r.item}` }))
      nodes.push({ role: `${ST.TEMP_PREFIX}${w.item}#${k}`, kind: "sink", generator: "chest-cell", params, def, item: w.item, need: cap, capacity: cap, inputs: inputs as never, powerW: LG.rateIn(def.rates.inputs, "electricity"), cluster: 1 })
    }
  }
  if (nodes.length === 0) return
  for (const n of nodes) {
    const item = n.item
    f.temp.built[item] = (f.temp.built[item] ?? 0) + 1
  }
  log(`[rival-engineers] faction ${ctx.faction.name}: D38 temporary factories: ${nodes.map((n) => n.role).join(", ")}`)
  startGoal(ctx, { kind: "temp", nodes, edges: [], techs: [] })
}

/** D56 / D62: starts a radar goal (the base radar, or an outpost at `site`); returns its id. */
function startRadar(ctx: Ctx, role: string, site?: FactoryGoal["site"]): string | undefined {
  const radar = ctx.entities.radar ?? "radar"
  const params = { radar, pole: ctx.entities["researched-pole"] }
  const def = makeModule("radar", params)
  const node: DesignNode = { role, kind: "sink", generator: "radar", params, def, item: radar, need: 0, capacity: 0, inputs: [], powerW: LG.rateIn(def.rates.inputs, "electricity"), cluster: 1 }
  // B309: startGoal may decline (B253's reroute wait, a pending relocation); the previous goal's id is not this one's.
  if (!startGoal(ctx, { kind: "radar", nodes: [node], edges: [], techs: [] }, site)) return undefined
  return `g${ctx.f.nextGoal - 1}`
}

/** Deconstructs a temporary cell (its small poles stay) and drops its node; its layout footprint stays reserved. */
function retireTemp(ctx: Ctx, n: LogicalNode): void {
  const f = ctx.f
  const m = LO.findModule(f.layout, n.id)
  let jobs = 0
  if (m !== undefined) {
    // Exact specs matter when a permanent whole-patch mine overlaps this disposable cell: clearing the rectangle
    // would also destroy the mine's waiting belt ghosts, making the build look complete with a gap in its collector.
    const own = BL.partEntities(f.layout, { modules: [m.id], routes: [], poles: [] }).filter((e) => prototypeFacts.entity(e.name)?.type !== "electric-pole")
    jobs = applyDiff(ctx.surface, ctx.faction, own, [], { priority: ctx.config.factoryBuildPriority }, f.layout).clearJobs.length
  }
  LG.removeNode(f.graph, n.id)
  f.temp!.retired++
  mark(ctx.faction, "temp-retired")
  log(`[rival-engineers] faction ${ctx.faction.name}: D38 temporary factory ${n.role} retired (the factory covers ${n.item}): ${jobs} entities to deconstruct`)
}

// ---------------------------------------------------------------------------------------------------------
// Upkeep: burners the crew keep fuelled (module upkeep.fuel, e.g. burner drills feeding the steam block)

function upkeep(ctx: Ctx): void {
  const f = ctx.f
  const fuel = ctx.faction.brain!.catalog.fuel
  const fuelValue = prototypes.item[fuel]?.fuel_value ?? 0
  if (fuelValue <= 0) return
  let need = 0
  const dead: string[] = []
  const selfFuelled = FU.selfFuelled(ctx.faction, f, ctx.surface, fuel, ctx.entities.boiler ?? "boiler")
  for (const id of f.graph.nodeOrder) {
    const n = f.graph.nodes[id]
    // D54: a steam block's boilers are hand-fed whatever feeds them, also while it grows: before electric drills it
    // has no coal belt at all, and later an outage stops the electric coal mine that would refuel it. B440: not while a
    // belt feeds it and the network's other boilers carry the load (`selfFuelled`).
    if (n.kind === "power" && n.lifecycle !== "planned" && selfFuelled[id] !== true) {
      const wants = refuelBoilers(ctx, id, fuel)
      if (wants > 0) {
        need += wants
        dead.push(id)
      }
    }
    if (n.lifecycle !== "built") continue
    const m = LO.findModule(f.layout, id)
    const names = m?.canonical.upkeep?.fuel.map((x) => x.name) ?? []
    if (m === undefined || names.length === 0) continue
    // B336: a block burning another fuel (a surplus burner's overflow inserter) fuels itself from what it carries.
    if (((m.canonical.params?.fuel as string | undefined) ?? fuel) !== fuel) continue
    const found = WK.findEntities(ctx.surface, { name: names, force: ctx.faction.force, area: { left_top: { x: m.rect.x, y: m.rect.y }, right_bottom: { x: m.rect.x + m.rect.w, y: m.rect.y + m.rect.h } } })
    for (const e of found) {
      const inv = e.get_fuel_inventory()
      if (inv === undefined) continue
      const perTick = e.prototype.get_max_energy_usage() ?? 0
      const low = math.max(1, math.ceil((FUEL_MINUTES.low * 3600 * perTick) / fuelValue))
      const have = inv.get_item_count(fuel)
      const key = `upkeep:${e.unit_number}`
      if (have >= low || keyTaken(ctx.f, ctx.faction.board.jobs, key, ctx.tick)) continue
      const top = math.max(low + 1, math.ceil((FUEL_MINUTES.top * 3600 * perTick) / fuelValue))
      const count = math.min(top - have, prototypes.item[fuel].stack_size)
      LF.addKeyed(ctx, key, { kind: "fuel", pos: e.position, materials: [{ item: fuel, count }], priority: GH.POWER_JOB_PRIORITY, payload: { kind: "fuel", item: fuel, count, target: e, partial: true } })
    }
  }
  // P74 (c): boilers still waiting for fuel the depot and supply points cannot cover take it from own belts and chests.
  FU.updateFuelReserve(ctx.faction, f, ctx.surface, fuel, dead, need, ctx.config.supplyMinTake)
}

/**
 * D54 (user, 2026-10-19): a boiler whose fuel slot is empty gets a whole stack of fuel by hand. Returns the fuel its
 * boilers' refuel jobs still wait for (open, not yet claimed by a crew member): P74 (c)'s reserve covers it.
 */
export function refuelBoilers(ctx: Pick<Ctx, "faction" | "f" | "surface" | "tick" | "entities">, id: string, fuel: string): number {
  const m = LO.findModule(ctx.f.layout, id)
  if (m === undefined) return 0
  // B336: a block burning another fuel (a surplus burner's solid fuel) is fed by its own belt only.
  if (((m.canonical.params?.fuel as string | undefined) ?? fuel) !== fuel) return 0
  const area = { left_top: { x: m.rect.x, y: m.rect.y }, right_bottom: { x: m.rect.x + m.rect.w, y: m.rect.y + m.rect.h } }
  const count = prototypes.item[fuel].stack_size
  let waits = 0
  for (const e of WK.findEntities(ctx.surface, { name: ctx.entities.boiler ?? "boiler", force: ctx.faction.force, area })) {
    const inv = e.get_fuel_inventory()
    if (inv === undefined || inv.get_item_count(fuel) > 0) continue
    const key = `upkeep:${e.unit_number}`
    if (keyTaken(ctx.f, ctx.faction.board.jobs, key, ctx.tick)) {
      const job = ctx.faction.board.jobs[ctx.f.jobKeys[key] ?? -1]
      if (job !== undefined && job.status === "open") for (const mat of job.materials) if (mat.item === fuel) waits += mat.count
      continue
    }
    LF.addKeyed(ctx, key, { kind: "fuel", pos: e.position, materials: [{ item: fuel, count }], priority: GH.POWER_JOB_PRIORITY, payload: { kind: "fuel", item: fuel, count, target: e, partial: true } })
    waits += count
  }
  return waits
}

// ---------------------------------------------------------------------------------------------------------
// ---------------------------------------------------------------------------------------------------------
// Stalls (SPEC §3: no planner progress for stall-ticks). Before the bootstrap is done its own check runs.

function checkStall(ctx: Ctx): void {
  const f = ctx.f
  const brain = ctx.faction.brain!
  // Research progress counts as progress (the plan is waiting on it).
  const units = ctx.force.research_progress + (ctx.force.current_research !== undefined ? 0 : 1)
  // An adopted plan counts too (the long plan that held an overdue stall has produced something). Planner work alone
  // does not: a replan loop works forever and places nothing (see `GLC.stallDecision` for the long-plan grace).
  const key = brain.steps * 1000 + math.floor(units * 100) + (f.adoptions ?? 0) * 1e9
  if (key !== f.progressSteps) {
    f.progressSteps = key
    f.progressTick = ctx.tick
    f.stallHold = undefined
    const last = brain.stalls[brain.stalls.length - 1]
    if (last !== undefined && last.recoveredTick === undefined && brain.done) last.recoveredTick = ctx.tick
    return
  }
  // Nothing left to do by design (final stage built, research goal done): idle, not stalled.
  if (f.idle) f.progressTick = ctx.tick
  if (!brain.done) return
  const running: string[] = []
  for (const g of f.goals) {
    if (g.status !== "planning" || g.plan === undefined) continue
    const phase = RT.getPlannerEntry(g.plan)?.phase
    if (phase === "scan" || phase === "plan") running.push(g.plan)
  }
  running.sort()
  const wasHeld = f.stallHold !== undefined
  const decision = GLC.stallDecision(ctx.tick - f.progressTick >= ctx.config.stallTicks, running, f.stallHold)
  f.stallHold = decision.hold
  if (decision.hold !== undefined && !wasHeld) log(`[rival-engineers] faction ${ctx.faction.name}: no progress for ${ctx.tick - f.progressTick} ticks; the stall waits for plan(s) ${decision.hold.join(", ")} to finish`)
  if (!decision.fire) return
  const goals: string[] = []
  for (const g of f.goals) if (g.status === "planning" || g.status === "building") goals.push(`${g.id} ${g.kind} ${g.status} (placed ${g.placed})`)
  // B256: Lua's `or` keeps "" (truthy): pick the fallbacks by length (bench17 logged "factory: ; waiting: ").
  const waits = f.waiting.length > 0 ? f.waiting.join("; ") : brain.waiting.length > 0 ? brain.waiting.join("; ") : "-"
  const reason = `factory: ${goals.length > 0 ? goals.join(", ") : "no active goal"}; waiting: ${waits}`
  brain.stalls.push({ tick: ctx.tick, idleFor: ctx.tick - f.progressTick, reason, goal: goals[0] })
  log(`[rival-engineers] faction ${ctx.faction.name}: STALL at tick ${ctx.tick}: ${reason}`)
  recover(ctx)
  f.progressTick = ctx.tick
  f.stallHold = undefined
}

/** Recovery: drop the crew's current work and every non-build job, and re-plan place jobs for leftover ghosts. */
function recover(ctx: Ctx): void {
  const faction = ctx.faction
  for (const id of faction.crew) {
    const m = storage.crew[id]
    if (!m.dead) resetMember(faction, m, ctx.tick)
  }
  for (const id of [...faction.board.active]) {
    const j = faction.board.jobs[id]
    if (j.payload.kind !== "place") failJob(faction.board, id, "replan", ctx.tick)
  }
  ctx.f.jobKeys = {}
  faction.brain!.jobKeys = {}
  for (const g of ctx.f.goals) {
    if (g.status !== "building") continue
    const entry = g.plan !== undefined ? RT.getPlannerEntry(g.plan) : undefined
    const b = entry?.build
    if (b === undefined) continue
    const left: LuaEntity[] = []
    for (const gh of b.ghosts ?? []) if (gh.valid) left.push(gh)
    if (left.length > 0) replanGhosts(ctx, g, b, left, entry!.job?.layout ?? ctx.f.layout)
  }
  faction.brain!.replans++
}

