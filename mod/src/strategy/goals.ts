import { getConfig } from "../config"
import { prototypeFacts } from "../modules/prototype-facts"
import * as IDS from "../shared/ids"
import * as CS from "./constraints"
import * as NF from "./node-facts"
import * as LF from "./lab-feed"
import { mark } from "./milestone"
import * as LG from "../planner/logical"
import * as ST from "./stage"
import * as UP from "./upgrade-parts"
import type { Design, GoalSpec } from "./design"
import { selectGoals } from "./goal-selection"
import type { GoalSelectionSpec, GoalSelectionState } from "./goal-selection"
import * as REL from "./relocation"
import * as EX from "./explore"
import * as GH from "./goal-holds"
import * as RT from "../planner/runtime"
import { triggersBefore } from "./research"
import { activeGoal, built, growthTurn, plannerBusy, researchedTechs } from "./factory-state"
import type { Ctx, FactoryGoal, FactoryState, GoalNode } from "./factory-state"
import { updateBuilding } from "./goal-build"
import { raiseGrowth, startGrow, updateGrowing } from "./goal-grow"
import { planGoal, updatePlanning } from "./goal-plan"
import { priorityGoals, priorityRoles, unlockingGoals } from "./priority-builds"
import { limitScores } from "./bottleneck"
import { flatOut } from "./reconcile"

// Which goal starts next.

function goalNodes(g: GoalSpec, f: FactoryState): GoalNode[] {
  const out: GoalNode[] = []
  for (const n of g.nodes) {
    out.push({ role: n.role, id: IDS.moduleId(`n${f.graph.nextId++}`), kind: n.kind, generator: n.generator, params: n.params, item: n.item, need: n.need, capacity: n.capacity, inputs: n.inputs, powerW: n.powerW, newSite: n.newSite, feedsNext: n.feedsNext, homeCluster: n.homeCluster, family: n.family, serves: n.serves, generatedStock: n.generatedStock, crew: n.crew })
  }
  return out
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
export function selectionSnapshot(faction: string, f: FactoryState, specs: GoalSpec[], researched: Record<string, boolean>): FactoryGoalSelectionSnapshot {
  const stalled = (g: FactoryGoal): boolean => GH.goalStalled(game.tick, getConfig().stallTicks, g)
  // P137: a stalled build places nothing and holds nobody.
  const busy: GoalSelectionState["busy"] = {}
  for (const g of f.goals) if ((g.status === "planning" || g.status === "building") && !stalled(g)) busy[g.growBuild?.upgrade !== undefined && g.kind === "grow" ? "upgrade" : g.kind] = true
  const priority = priorityGoals(f.graph, f.goals, specs, priorityRoles(f.graph, specs, (item) => UP.partWanted(f, item)))
  const restoring = GH.restoresSupplyAll(f, specs)
  const limits = limitScores(f, specs)
  const unlocks = unlockingGoals(f.graph, specs, researched, (tech) => triggersBefore(tech, researched))
  const sealHeld = GH.sealHeld(f, game.tick, getConfig().stallTicks)
  // P122, no exceptions (user, in-session 2026-12-27: robot builds and supply repairs wait too; "Their upstream requirements
  // are built first, they also have the priority of the robots").
  const first = GH.growthFirst(f, specs, GH.growFails(f, game.tick, getConfig().stallTicks, ST.GROW_MAX_FAILS), ST.GROW_MAX_FAILS, limits, priority, restoring)
  return {
    version: 1,
    faction,
    stage: f.stage,
    specs: specs.map((spec, i) => ({
      kind: spec.kind,
      cluster: spec.cluster,
      techs: spec.techs,
      roles: spec.nodes.length > 0 ? spec.nodes.slice(0, 4).map((n) => n.role) : undefined,
      // A growth such a goal waits for takes its turn; the goal itself keeps its own mark.
      restoresSupply: restoring[i] || (spec.kind === "grow" && first.restoring[i]) ? true : undefined,
      priority: first.priority[i] ? true : undefined,
      unlocks: unlocks[i] || undefined,
      limits: first.limits?.[i],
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
        flatOut: (f.graph.nodes[spec.growth.node] !== undefined && flatOut(f.graph.nodes[spec.growth.node])) || undefined,
      },
    })),
    state: {
      busy,
      planning: plannerBusy(f),
      noPower: (LG.nodeByRole(f.graph, "power") === undefined && busy.power !== true && !built(f, "power")) || undefined,
      firstPower: !LG.nodesOf(f.graph).some((n) => n.kind === "power" && n.lifecycle === "built") || undefined,
      powerShort: GH.powerShort(f, getConfig().powerFirstShare),
      growingPower: f.goals.some((g) => g.kind === "grow" && (g.status === "planning" || g.status === "building") && g.growth !== undefined && g.growBuild?.upgrade === undefined && NF.servesPower(f.graph.nodes[g.growth.node], "")),
      researched,
      growMaxFails: ST.GROW_MAX_FAILS,
      restoring: f.goals.some((g) => g.restores === true && (g.status === "planning" || g.status === "building") && !stalled(g)) || undefined,
    },
  }
}

export function advanceGoals(ctx: Ctx, d: Design | undefined): void {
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
  const specs = GH.startable(f, sourced.specs, ctx.tick, ctx.config.stallTicks, ST.GROW_MAX_FAILS)
  if (d.errors.length + d.powerShort.length > 0) ctx.waiting.push(`design: ${[...d.errors, ...d.powerShort].join("; ")}`)
  const snapshot = selectionSnapshot(ctx.faction.name, f, specs, researchedTechs(ctx.force))
  const selection = selectGoals(snapshot.specs, snapshot.state)
  if (ctx.tick % 3600 < ctx.config.brainIntervalTicks) {
    const raised = GH.raiseBuilds(f, specs, ctx.faction.board.jobs, ctx.config, (id) => RT.getPlannerEntry(id)?.build)
    if (raised.length > 0) log(`[rival-engineers] faction ${ctx.faction.name}: builds that hold science back more now: ${raised.map((r) => `${r.id} to ${r.priority} (${r.jobs} jobs)`).join(", ")} (P153)`)
  }
  for (const reason of selection.waiting) ctx.waiting.push(reason)
  f.idle = false
  // P116: a stage ends once its packs are automated; the small blue one (D93) once the robot technologies are researched too.
  const stages = ST.parseStages(ctx.config.factoryTargets)
  const waits = LF.robotTechsWithin(ctx, (stages[f.stage] ?? []).map((t) => t.item)) ? "robots" : "none"
  if (ST.stageOver(stages, f.stage, LF.packsAutomated(f), waits)) {
    f.stage++
    CS.newStage(f.constraints)
    mark(ctx.faction, `stage-${f.stage + 1}`)
    log(`[rival-engineers] faction ${ctx.faction.name}: stage ${f.stage + 1} of ${stages.length} (the packs are automated; ${selection.pending} goals still pending)`)
    return
  }
  if (selection.pending === 0) {
    // The stage is fully planned: once everything is built, move to the next stage.
    let allBuilt = true
    for (const n of LG.nodesOf(f.graph)) if (n.lifecycle !== "built") allBuilt = false
    // B64: with the debug/soak infinite sink on, research is never finished: the labs still want packs, so the
    // factory must keep growing and repairing to sustain them (otherwise it idles and the sink only drains stockpiles).
    if (allBuilt && f.stage + 1 >= stages.length && activeGoal(f, "grow") === undefined) f.idle = ST.researchDone(ctx.force) && !ctx.config.debugInfiniteResearch
    if (allBuilt && f.stage + 1 < stages.length) {
      f.stage++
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
      if (startGrow(ctx, spec) === true) {
        const as = snapshot.specs[decision.index]
        raiseGrowth(ctx, as.priority === true, as.restoresSupply === true)
        return
      }
      // Also one that began to be planned earlier: a repair may have come to wait for it since.
      const run = f.growRuns?.[spec.growth!.node]
      if (run !== undefined) {
        run.priority = snapshot.specs[decision.index].priority
        run.restores = snapshot.specs[decision.index].restoresSupply
        if (growthTurn(f) !== undefined) return
      }
      continue
    }
    if (startGoal(ctx, spec)) {
      // B300: remember a priority build (its jobs go first).
      if (snapshot.specs[decision.index].priority === true) f.goals[f.goals.length - 1].priority = true
      f.goals[f.goals.length - 1].limits = snapshot.specs[decision.index].limits
      // D92/D94 (Codex review): an urgent goal upstream of a restoration holds the one-at-a-time urgent turn too.
      if (snapshot.specs[decision.index].restoresSupply === true) f.goals[f.goals.length - 1].restores = true
      if (f.goals[f.goals.length - 1].restores === true) log(`[rival-engineers] faction ${ctx.faction.name}: goal ${f.goals[f.goals.length - 1].id} is urgent (D92/D94)`)
      return
    }
  }
}

export function startGoal(ctx: Ctx, spec: GoalSpec, site?: FactoryGoal["site"], anchor?: FactoryGoal["anchor"]): boolean {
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
  // B253, B545: a stuck build that waited for a plan in progress found another one each time it came back. New plans wait
  // until it has had its turn; power does not, and the wait ends after `stall-ticks` in any case.
  const rw = GH.rerouteWaiting(ctx.f, ctx.tick, ctx.config.stallTicks)
  if (rw !== undefined && spec.kind !== "power") {
    ctx.waiting.push(`${spec.kind} waits for a stuck build's turn to plan (${rw}; B253)`)
    return false
  }
  const g: FactoryGoal = {
    id: IDS.goalId(`g${f.nextGoal++}`),
    kind: spec.kind,
    status: "planning",
    nodes: goalNodes(spec, f),
    edges: spec.edges,
    techs: spec.techs,
    attempts: 0,
    radius: ctx.config.factoryRegionRadius,
    createdTick: ctx.tick,
    placed: 0,
    rounds: 0,
    site,
    anchor,
    restores: GH.restoringEdges(f, spec).length > 0 || undefined,
  }
  f.goals.push(g)
  planGoal(ctx, g)
  return true
}

export function updateGoals(ctx: Ctx): void {
  const f = ctx.f
  for (const g of f.goals) {
    if (g.status === "planning") updatePlanning(ctx, g)
    else if (g.status === "building" && g.growBuild !== undefined) updateGrowing(ctx, g)
    else if (g.status === "building") updateBuilding(ctx, g)
  }
}
