import type { LuaEntity } from "factorio:runtime"
import { getConfig } from "../config"
import type { Config } from "../config"
import { getJob } from "../jobs/board"
import * as JF from "../jobs/faction"
import type { FactionState } from "../jobs/types"
import { newTerrain } from "../planner/terrain"
import * as LO from "../planner/layout"
import type * as IDS from "../shared/ids"
import type { Remedy } from "./reconcile"
import * as FU from "./fuel"
import * as CS from "./constraints"
import * as LF from "./lab-feed"
import { mark } from "./milestone"
import * as LG from "../planner/logical"
import * as RT from "../planner/runtime"
import * as ST from "./stage"
import * as MS from "./measure"
import type { DesignNode, GoalSpec } from "./design"
import * as GLC from "./goal-lifecycle"
import * as AR from "./adoption-runtime"
import * as EX from "./explore"
import * as GH from "./goal-holds"
import * as GR from "./growth-room"
import { factories, getFactory, makeModule, parsePairs, plannerBusy, policyFor } from "./factory-state"
import type { Ctx, FactoryGoal, FactoryState } from "./factory-state"
import { designNow, upgradeRoom } from "./factory-design"
import { upkeep, UPKEEP_INTERVAL } from "./upkeep"
import { relocateGoal, replanGhosts } from "./goal-build"
import { startGrow } from "./goal-grow"
import { measureAndReconcile, REMEDIES, resumeGrowths } from "./remedies"
import { advanceGoals, startGoal, updateGoals } from "./goals"
import { startRadar, tempFactories } from "./small-factories"
import { checkStall } from "./stalls"
import { adoptPlannedPoles } from "./ghost-adopt"
import { trackNeglected } from "../jobs/neglected"
import { robotsStep, robotsUpkeep } from "./robots"
import { upgradeOutputChests } from "./provider-chests"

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
      const adopted = adoptPlannedPoles(JF.factionSurface(faction), faction, f.layout, config.factoryPowerBuildPriority)
      if (adopted > 0) log(`[rival-engineers] faction ${faction.name}: adopted ${adopted} planned pole ghost(s) without a job (one-time migration)`)
    }
    think(faction, f, config)
  }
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
  resumeGrowths(ctx)
  FU.serviceRetiring({ faction, f, config, surface: JF.factionSurface(faction), tick: game.tick })
  if (game.tick % 3600 < config.brainIntervalTicks) {
    const raised = GH.raisePower(f, config.powerFirstShare, faction.board.jobs, config.factoryBuildPriority, GH.POWER_JOB_PRIORITY, (id) => RT.getPlannerEntry(id)?.build)
    if (raised > 0) log(`[rival-engineers] faction ${faction.name}: power is short: ${raised} jobs of its power builds go first (P105)`)
    if (raised < 0) log(`[rival-engineers] faction ${faction.name}: power is no longer short: ${-raised} jobs of its power builds go back (B642)`)
    trackNeglected(f.goals, faction, config.crewNeglectedBuildMinutes * 3600, game.tick, (g) => GH.goalJobs(g, g.plan !== undefined ? RT.getPlannerEntry(g.plan)?.build : undefined))
  }
  if (!plannerBusy(f)) FU.relocateNoFeed(ctx)
  if (FU.checkMineOre(ctx, plannerBusy(f)) === undefined) FU.replaceBurnerOutposts({ ...ctx, electricDrill: ctx.entities["electric-drill"] ?? "electric-mining-drill" }, plannerBusy(f))
  measureAndReconcile(ctx)
  GR.updateGrowRoom(f, faction.surface, policyFor(config))
  f.upgradeRoom = upgradeRoom(ctx)
  // After `upgradeRoom`: a maker an upgrade gives room is one with room (P149, B634).
  f.layout.roomy = ST.roomyMakers(f, config.factoryMinTopUp)
  const d = designNow(ctx)
  tempFactories(ctx)
  const hooks: EX.ExploreHooks = { busy: () => (plannerBusy(f) ? "the current plan" : !GLC.everDone(f.goals, "power") ? "power" : undefined), startRadar: (role, site) => startRadar(ctx, role, site) }
  EX.baseRadar(ctx, hooks)
  robotsStep(ctx, {
    busy: hooks.busy,
    start: (role, anchor, window, chests, aim) => {
      const params = { roboport: ctx.entities.roboport ?? "roboport", chests, pole: ctx.entities["researched-pole"] }
      const def = makeModule("roboport", params)
      const node: DesignNode = { role, kind: "sink", generator: "roboport", params, def, item: params.roboport, need: 0, capacity: 0, inputs: [], powerW: LG.rateIn(def.rates.inputs, "electricity"), cluster: 1 }
      return startGoal(ctx, { kind: "robots", nodes: [node], edges: [], techs: [] }, undefined, { x: anchor.x, y: anchor.y, window, aim })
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
    if (ctx.entities.pole !== latePole && !plannerBusy(f)) {
      for (const g of f.goals) {
        // B325 (Codex review): not the base radar (its failures count against a limit); an outpost is rebuilt on its arm.
        const entry = g.status === "building" && g.plan !== undefined && !(g.kind === "radar" && g.site === undefined) && GH.goalStalled(ctx.tick, getConfig().stallTicks, g) ? RT.getPlannerEntry(g.plan) : undefined
        if (entry?.build === undefined) continue
        const waits = [...(entry.build.placeJobs ?? []), ...(entry.build.poleJobs ?? [])].some((id) => {
          const j = getJob(ctx.faction.board, id)
          return j?.status === "open" && (j.payload.kind === "place" ? j.payload.ghost.valid && j.payload.ghost.ghost_name === latePole : j.payload.kind === "upgrade" && j.payload.target.valid && j.payload.name === latePole)
        })
        if (waits) relocateGoal(ctx, g, entry, `B325: its ${latePole} jobs wait for materials the crew can no longer take`, "late-pole")
      }
    }
    upkeep(ctx)
    robotsUpkeep(ctx, ctx.config.factoryBuildPriority)
    upgradeOutputChests(ctx, ctx.config.factoryBuildPriority)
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
    adoptPlannedPoles(ctx.surface, ctx.faction, f.layout, ctx.config.factoryPowerBuildPriority, owned)
  }
  LF.milestones(ctx)
  ST.sampleScience(ctx, LF.packsAutomated(f), (name) => mark(faction, name))
  f.waiting = ctx.waiting
  checkStall(ctx)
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
