import type { LuaEntity } from "factorio:runtime"
import { failJob, getJob } from "../jobs/board"
import * as JF from "../jobs/faction"
import { prototypeFacts } from "../modules/prototype-facts"
import * as BL from "../planner/build-list"
import type { EntitySpec } from "../planner/build-list"
import { scanChunk, terrainView } from "../planner/terrain"
import * as LIFT from "./lifted"
import { keyX, keyY, tkey } from "../planner/grid"
import type { Rect } from "../planner/grid"
import * as LO from "../planner/layout"
import type { LayoutState, PlacedModule } from "../planner/layout"
import { recordDiagnostic } from "../diagnostic-events"
import * as IDS from "../shared/ids"
import { abandonParts, applyDiff, checkBuild, obstaclesFor } from "../planner/conflicts"
import { planReroute } from "../planner/reroute"
import * as RI from "../planner/riders"
import * as PW from "../planner/power"
import { claimOreField } from "../world/claims"
import * as WK from "../work"
import { evictSites, isSitePart, resyncReserved } from "./evict"
import { mark } from "./milestone"
import * as OR from "../planner/orphans"
import * as LG from "../planner/logical"
import type { LogicalNode } from "../planner/logical"
import * as RT from "../planner/runtime"
import * as LP from "../planner/live-plan"
import * as ST from "./stage"
import * as GLC from "./goal-lifecycle"
import * as GH from "./goal-holds"
import { BUILD_ROUND_TICKS, maxUndergroundNow, plannerBusy, stuckRound, transitionGoal } from "./factory-state"
import type { Ctx, FactoryGoal, FactoryState } from "./factory-state"
import { recordBadBuild } from "../planner/bad-build"
import { partsPlaced } from "../jobs/cut-parts"

// Sees a build through: placing, blocked spots, reroutes, leftover ghosts, finishing.

/**
 * B101 (sweep 628fa29 seed 7718665): before placing `w.add`, trees and rocks in their way are cleared, once (a tree from
 * the next tile reached into a repair's belt tile and its ghost never revived). Returns whether it queued clear jobs.
 */
export function clearObstacles(ctx: Ctx, w: { clearJobs: IDS.JobId[]; add: EntitySpec[]; obstacles?: boolean; wetLeft?: number }, priority: number = ctx.config.factoryBuildPriority): boolean {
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

/** Power edges: the power node to every consumer node, physical = the pole lines that joined it. */
/** D46: a mining module's ore fields (under its drills' mining areas) become the faction's. */
export function claimModuleFields(ctx: Ctx, m: PlacedModule): void {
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

export function powerEdges(f: FactoryState, poleLines?: { id: string; to: string; from: string }[]): void {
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

export function updateBuilding(ctx: Ctx, g: FactoryGoal): void {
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
      recordBadBuild(ctx.faction, [...g.nodes.map((n) => n.role), ...(e !== undefined ? [e.role] : g.edges.map((x) => x.role))], [t], ctx.tick, b.hard)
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
        // A growth or upgrade that took the module over ends that itself.
        if (node === undefined || node.lifecycle === "built" || GH.growingNode(f, gn.id)) continue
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
    const cutOff = wet || (t !== undefined && RT.cutOff(terrainView(t), left, b.placeJobs.some((id) => {
      const j = getJob(ctx.faction.board, id)
      return j?.status === "failed" && j.failure === "no-path"
    })))
    const stuck = stuckRound(ctx, g, left.length)
    // B628 (user-approved in-session 2026-12-30): all that is missing is poles: what stands stays, and the goal is built.
    // The upkeep keeps placing the poles (B219), and the reconciler re-places a power line that lacks one (B282).
    if (stuck && !cutOff && !left.some((gh) => gh.ghost_type !== "electric-pole")) {
      log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} (${g.kind}) lacks only ${left.length} pole(s): what it built stays, the upkeep goes on with them (B628)`)
      finishGoal(ctx, g, entry)
      return
    }
    const again = (stuck || cutOff) && (g.repairs ?? 0) < ctx.config.conflictMaxRepairs
    // B545: a try that meets a plan in progress is made at the next round, not `build-stuck-rounds` rounds later.
    if (again && plannerBusy(ctx.f)) g.stuck = ctx.config.buildStuckRounds
    if (GH.rebuildTurn(ctx.f, g.id, again, plannerBusy(ctx.f), ctx.tick)) {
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
  finishGoal(ctx, g, entry)
}

/** A goal's build stands: its nodes and edges are built, and its plan is done with. */
function finishGoal(ctx: Ctx, g: FactoryGoal, entry: NonNullable<ReturnType<typeof RT.getPlannerEntry>>): void {
  const f = ctx.f
  const b = entry.build!
  GH.rebuildTurn(ctx.f, g.id, false, false, ctx.tick)
  transitionGoal(g, "done")
  g.builtTick = ctx.tick
  // B375 (`b374s33` seed 3333, 9.75 h): a route-only goal sets no node's `builtTick`, so a shared-port reading taken
  // before its belts stood judged them, and a 1037-piece reroute started three minutes after they were built.
  const builtRoutes: Record<string, boolean> = {}
  for (const rid of b.parts?.routes ?? entry.job?.layout.routeOrder ?? []) builtRoutes[rid] = true
  LG.markEdgesBuilt(f.graph, builtRoutes, ctx.tick, (rids) => LO.itemWay(f.layout, rids, RT.beltSpeed))
  for (const n of g.nodes) {
    const node = f.graph.nodes[n.id]
    if (node !== undefined && !GH.growingNode(f, n.id)) {
      node.lifecycle = "built"
      node.builtTick = ctx.tick
    }
  }
  RT.removePlan(entry.id)
  ctx.faction.brain!.steps++
  mark(ctx.faction, `${g.kind}-built`)
  log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} (${g.kind}) built at tick ${ctx.tick} (${g.placed} placements, ${g.rounds} extra rounds)`)
}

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
  if (plannerBusy(ctx.f)) {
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
  entry.job!.layout = plan.layout
  f.layout = plan.layout
  LP.followPlan(f)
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
  w.add = LP.asPlanned(ctx.f.layout, w.add)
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
export function relocateGoal(ctx: Ctx, g: FactoryGoal, entry: Entry, what: string, cause?: FactoryGoal["cause"]): void {
  const f = ctx.f
  const b = entry.build!
  const r = abandonParts(ctx.surface, ctx.faction, f.layout, b.parts!, b.priority)
  RT.finishLines(ctx.surface, ctx.faction, b)
  partsPlaced(ctx.faction, entry.id)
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
  g.cause = cause
  RT.removePlan(entry.id)
  const kept = r.keptPoles > 0 ? `, ${r.keptPoles} pole(s) kept as a power bridge` : ""
  log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} (${g.kind}) gives up its location: ${r.clearJobs.length} built entities to deconstruct, ${r.routes.length} routes dropped${kept}; the design plans it again elsewhere`)
}

/**
 * B63 diagnostics: a plan was discarded because the layout carries claims whose owner module is gone. Counting is O(1)
 * per event; the summary (kinds, the owner ids that leaked and their counts) is built and logged at most once a game
 * minute per faction, so a claim loop cannot flood the log or cost anything on the hot path.
 */
export function reportOrphanClaims(ctx: Ctx, g: FactoryGoal, problems: string[]): void {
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

export function failureReasons(ctx: Ctx, ids: number[]): string {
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
export function replanGhosts(ctx: Ctx, g: FactoryGoal, b: NonNullable<ReturnType<typeof RT.getPlannerEntry>>["build"], left: LuaEntity[], layout: LayoutState): void {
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

/** Deconstructs a temporary cell (its small poles stay) and drops its node; its layout footprint stays reserved. */
export function retireTemp(ctx: Ctx, n: LogicalNode): void {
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
