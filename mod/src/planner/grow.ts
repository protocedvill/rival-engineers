// Growing a built module in place (SPEC §5.3 incremental expansion, LayoutPolicy.expansion = expand-first): the
// module gets `k` more units along its `expand` axis (`tryExpand`), the routes of ports that move are ripped and
// routed again, and the result is a diff of world entities: what the crew picks up (moved entities, belts of ripped
// routes) and what it builds (the grown module's new and moved entities, the new routes). Entities that stay where
// they are (same name, position and direction) are neither removed nor rebuilt. Pure: no Factorio globals.

import { expandMoves } from "../modules/build"
import { laneCapacity } from "../modules/generators"
import { positionKey, transformModule } from "../modules/geometry"
import { ModuleDef, Rate } from "../modules/types"
import { cachedUpgrade, CanMake, inPlaceSwaps, upgradePairs, withLegacyCellGrowth } from "../modules/upgrade"
import type { ModuleId, PoleId, RouteId } from "../shared/ids"
import { ProtoFacts } from "../modules/facts"
import { beltTiers, BeltTier } from "./capacity"
import { BuildParts, bystanderDiff, diffKey, entityDiff, EntitySpec, partEntities, routeEntitiesById } from "./build-list"
import { DEFAULT_PIPELINE_EXTENT } from "./fluids"
import { FREE, isWet, OWN, Rect, TerrainView, tkey } from "./grid"
import { bumpLayout, claimModuleGrowth, dependentRoutes, findModule, growthEnd, LayoutState, markModule, PlacedModule, portOutside, ripRoute, unmarkModule } from "./layout"
import { closedLanes, settleLanes } from "./lanes"
import { cloneLayout, ConnectionRequest, fluidSegments, newRoutingJob, PlanJob, runJob, stepPlan } from "./plan"
import { keepLines } from "./keep-lines"
import { growthRouteBlockers, isMining, moduleFluidBlocker, tryExpand } from "./placement"
import { LayoutPolicy } from "./policy"
import { polesNow, unpoweredModules } from "./power"
import { pumpPoles, rerouteConnection } from "./reroute"
import type { Rider } from "./riders"
import { present } from "../shared/present"

/** Cap a growth tier's underground reach before `logistics` (1 = no undergrounds). */
export function limitUnderground(tier: BeltTier, max: number | undefined): BeltTier {
  if (max === undefined) return tier
  return { ...tier, maxUnderground: math.min(tier.maxUnderground, max) }
}

export interface GrowthPlan {
  ok: boolean
  reason?: string
  layout: LayoutState
  /** World entities to pick up and to build. */
  remove: EntitySpec[]
  add: EntitySpec[]
  /** Connections (route conn ids) that were rerouted. */
  rerouted: string[]
  job?: PlanJob
  /** B250: why the growth could not keep its routes in place (the rip-and-reroute path was used). */
  keptWhy?: string
  /** B250: a partial rip refused because this kept route's port moves. */
  movedRoute?: RouteId
  /** B648: a belt search of `GrowthRun` is not finished: step it (`stepGrowth`), then ask again. */
  pending?: true
}

/**
 * B648 (`live646` seed 1212121: one growth plan froze the game for 28 min): the belt searches of a growth planned over
 * several ticks. `planGrowth` with one goes from the start every time and takes the finished searches from here, so
 * nothing else of it has to be kept. Only for one layout and one request.
 */
export interface GrowthRun {
  /** Each search by which end, lines and way it was made for. */
  jobs: Record<string, PlanJob | undefined>
  /** The search under way, and what `growthView` needs to see the ground as it was planned. */
  now?: { key: string; rect: Rect; freed: Record<number, boolean>; taps: boolean }
  /** Work units of all searches together. */
  work: number
}

/** What `planGrowth` may spend in this call, and the most `run` may spend in all (0: no limit). */
export interface GrowthPace {
  run: GrowthRun
  budget: number
  maxWork: number
}

/** The ground with the growing module and the lines it picked up gone. `ports`: tiles its own kept lines hold. */
function growthView(terrain: TerrainView, rect: Rect, freed: Record<number, boolean>, ports?: (this: void, k: number) => boolean): TerrainView {
  return {
    untrackedFluidAt: terrain.untrackedFluidAt === undefined ? undefined : (x, y, dir) =>
      !freed[tkey(x, y)] && terrain.untrackedFluidAt?.(x, y, dir) === true,
    wet: (x, y) => isWet(terrain, x, y),
    block: (x, y) => {
      if (x >= rect.x && y >= rect.y && x < rect.x + rect.w && y < rect.y + rect.h) return FREE
      const b = terrain.block(x, y)
      const k = tkey(x, y)
      return b === OWN && (freed[k] || ports?.(k) === true) ? FREE : b
    },
    clearCost: (x, y) => terrain.clearCost?.(x, y) ?? 0,
    ore: (x, y) => terrain.ore(x, y),
  }
}

/** Steps the search under way. Returns whether none is left under way. */
export function stepGrowth(pace: GrowthPace, terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy): boolean {
  const run = pace.run
  const now = run.now
  if (now === undefined) return true
  const job = run.jobs[now.key]!
  const before = job.stats.work
  const limit = pace.maxWork > 0 ? before + math.max(1, pace.maxWork - run.work) : 0
  const done = stepPlan(job, growthView(terrain, now.rect, now.freed), facts, now.taps ? { ...policy, topology: "splitter-tap" } : policy, pace.budget, limit)
  run.work += job.stats.work - before
  pace.budget -= job.stats.work - before
  if (done) run.now = undefined
  return done
}

/** `group` with `root` first (a tap is routed onto its root). */
function rootFirst(group: RouteId[], root: RouteId): RouteId[] {
  return [root, ...group.filter((id) => id !== root)]
}

type GrowEnd = "auto" | "head" | "tail"

function growthEnds(m: PlacedModule, reclaim: boolean): GrowEnd[] {
  if (reclaim || m.minePlan !== undefined || m.canonical.expand === undefined) return ["auto"]
  return ["auto", growthEnd(m.canonical) === "head" ? "tail" : "head"]
}

/** Plans growth against the faction's built terrain, using the required ground of each candidate end. `keepRoutes` false: straight to the last resort, every line routed whole (tests of that path). */
export function planGrowth(base: LayoutState, terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, tier: BeltTier, id: string, units: number, pole = "small-electric-pole", polePrefix = "poles:grow:", reclaim = false, keepRoutes = true, maxPickup = 0, riders: Rider[] = [], pace?: GrowthPace): GrowthPlan {
  const m = findModule(base, id)
  if (m === undefined) return failedGrowth(base, `no module ${id}`)
  let keptWhy: string | undefined
  const keep = !reclaim && keepRoutes && m.minePlan === undefined
  // B432: a growth that closes an unused port's lane is taken only when no other way to grow is found.
  let closing: GrowthPlan | undefined
  const fits = (plan: GrowthPlan): boolean => {
    if (!base.modules.some((was) => closedLanes(base, plan.layout, terrain, policy, was).length > 0)) return true
    closing ??= plan
    return false
  }
  if (keep) {
    const kept = growKeepingRoutes(base, terrain, facts, policy, id, units, pole, polePrefix)
    if (typeof kept !== "string" && (!kept.ok || fits(kept))) return kept
    keptWhy = typeof kept === "string" ? kept : "it closes an unused port's lane"
  }
  let first: GrowthPlan | undefined
  for (const end of growthEnds(m, reclaim)) {
    const blockers = reclaim ? {} : growthRouteBlockers(base, m, units, end, facts)
    const moved: Record<string, boolean> = {}
    let last: GrowthPlan | undefined
    let lastRoots: RouteId[] | undefined
    // B343: try the module's own tap legs before rerouting their trunks. A foreign tap takes its whole group.
    for (const full of keep ? [false, true] : [true]) {
      if (full && last?.job !== undefined && maxPickup > 0 && touchingEntities(base, id) > maxPickup) {
        keptWhy = `${keptWhy ?? "routes not kept"}; a full rip would pick up more than ${maxPickup}`
        break
      }
      for (const legOnly of [true, false]) {
        const roots = growthRouteRoots(base, id, blockers, moved, full, legOnly)
        // A wider rip or tap-group fallback can select the same routes. Search that layout only once.
        if (lastRoots !== undefined && lastRoots.length === roots.length && roots.every((rid, i) => rid === lastRoots![i])) continue
        lastRoots = roots
        const rip = (which: RouteId[]): GrowthPlan => {
          // P138: lines go back where they stood; routed whole only when that finds no plan.
          const back = keepRoutes ? growRipping(base, terrain, facts, policy, tier, id, units, pole, polePrefix, reclaim, end, which, riders, true, pace) : undefined
          return back !== undefined && (back.ok || back.pending || back.movedRoute !== undefined) ? back : growRipping(base, terrain, facts, policy, tier, id, units, pole, polePrefix, reclaim, end, which, riders, false, pace)
        }
        let plan = rip(roots)
        while (plan.movedRoute !== undefined && !moved[plan.movedRoute]) {
          moved[plan.movedRoute] = true
          lastRoots = growthRouteRoots(base, id, blockers, moved, full, legOnly)
          plan = rip(lastRoots)
        }
        if (plan.pending) return plan
        if (plan.ok) {
          plan.keptWhy = keep && !full ? `${keptWhy ?? "routes not kept"}; ripped only the routes in the way` : keptWhy
          if (fits(plan)) return plan
        }
        last = plan
      }
    }
    if (last !== undefined && (first === undefined || (first.job === undefined && last.job !== undefined))) first = last
  }
  if (closing !== undefined) return closing
  const failed = first ?? failedGrowth(base, keptWhy)
  failed.keptWhy = keptWhy
  return failed
}

function failedGrowth(base: LayoutState, reason?: string): GrowthPlan {
  return { ok: false, reason, layout: base, remove: [], add: [], rerouted: [] }
}

function growthRouteRoots(base: LayoutState, id: string, blockers: Record<string, boolean>, moved: Record<string, boolean>, full: boolean, legOnly: boolean): RouteId[] {
  const seen: Record<string, boolean> = {}
  const roots: RouteId[] = []
  for (const rid of base.routeOrder) {
    const r = base.routes[rid]
    if (r === undefined || !(blockers[rid] || moved[rid] || (full && (r.to.module === id || r.from?.module === id)))) continue
    const root = ripRoot(base, rid, id, legOnly)
    if (seen[root]) continue
    seen[root] = true
    roots.push(root)
  }
  return roots
}

/**
 * B342 (user, 2026-12-06, in-session: "I would do 2"): the B242 cap counted every entity a growth picks up, so a
 * module's own belts weighed as much as the power plant's coal line (b340f seed 3333: the blue block's growth was refused
 * at 423 and blue stayed at ~12/min). What a growth breaks for others is what the cap is about: a route is the growing
 * module's own when it and every route hanging off it (taps, merges) start or end at that module. Its pickup stops only
 * the module, which its rebuild stops anyway. Anything else picked up interrupts another flow: a shared trunk, another
 * module's route, a pole of a pole line (power for others), an entity of unknown owner.
 * B437 (user, in-session 2026-12-22): a mine's own output routes count too. They are other modules' supply: `pf19` seed
 * 46464's growth of a coal mine with 13 consumers took up 1,543 pieces and left the smelters without fuel for 3 h.
 */
export function interruptingPickups(layout: LayoutState, id: string, remove: EntitySpec[]): EntitySpec[] {
  const own: Record<string, boolean> = {}
  const self = findModule(layout, id)
  const mine = self !== undefined && isMining(self.canonical)
  const isOwn = (owner: string): boolean => {
    if (owner === id) return true
    const cached = own[owner]
    if (cached !== undefined) return cached
    let yes = layout.routes[owner as RouteId] !== undefined
    if (yes) {
      for (const rid of dependentRoutes(layout, [owner as RouteId])) {
        const r = layout.routes[rid]
        if (r === undefined || (r.to.module !== id && (mine || r.from?.module !== id))) {
          yes = false
          break
        }
      }
    }
    own[owner] = yes
    return yes
  }
  // Codex review: a tap's or merge's splitter stands on the trunk it joins but is owned by the tap route. Picking it up
  // breaks the trunk too, so a splitter is the module's own only when every route on the tiles it may cover is.
  const splitterOwn = (e: EntitySpec): boolean => {
    for (const dx of [-0.5, 0.5]) {
      for (const dy of [-0.5, 0.5]) {
        const rid = layout.routeOcc[tkey(math.floor(e.x + dx), math.floor(e.y + dy))]
        if (rid !== undefined && !isOwn(rid)) return false
      }
    }
    return true
  }
  return remove.filter((e) => !isOwn(e.owner) || (string.find(e.name, "splitter", 1, true)[0] !== undefined && !splitterOwn(e)))
}

/** B250: of the module's entities and those of every route group touching it (what a full rip picks up at most), those whose pickup interrupts another flow (B342). */
function touchingEntities(layout: LayoutState, id: string): number {
  const roots: Record<string, boolean> = {}
  const routes: RouteId[] = []
  for (const rid of layout.routeOrder) {
    const r = layout.routes[rid]
    if (r.to.module !== id && r.from?.module !== id) continue
    // B343: the leg-only rip comes first, so the estimate counts the module's own tap legs, not their trunks.
    const root = ripRoot(layout, rid, id, true)
    if (roots[root]) continue
    roots[root] = true
    for (const g of dependentRoutes(layout, [root])) routes.push(g)
  }
  // B342: what such a rip would interrupt for others (the cap's measure), not every entity it picks up. A lower bound
  // (Codex review): evicted poles and bystanders join only in the final plan, which the cap checks again.
  return interruptingPickups(layout, id, partEntities(layout, { modules: [id], routes, poles: [] })).length
}

/**
 * The route a growth of module `id` rips to free `rid` (a route touching `id`). M6a.2: a tap's whole group, from its
 * root. B343 (`legOnly`): a tap that feeds `id` is ripped alone; the trunk it taps and the trunk's other taps stay.
 */
function ripRoot(layout: LayoutState, rid: RouteId, id: string, legOnly: boolean): RouteId {
  const r = layout.routes[rid]
  if (legOnly && r !== undefined && r.tapOf !== undefined && r.to.module === id) return rid
  let root = rid
  while (layout.routes[root]?.tapOf !== undefined) root = layout.routes[root]!.tapOf!
  return root
}

/** B250: the outside tiles of `m`'s belt ports that hold a route starting or ending at that port of `m`. */
function keptPortTiles(layout: LayoutState, m: PlacedModule): Record<number, boolean> {
  const out: Record<number, boolean> = {}
  for (const p of m.def.ports) {
    if (p.kind !== "belt-in" && p.kind !== "belt-out" && p.kind !== "pipe-in" && p.kind !== "pipe-out") continue
    const o = portOutside(m, p)
    const rid = layout.routeOcc[tkey(o.x, o.y)]
    const r = rid !== undefined ? layout.routes[rid] : undefined
    if (r === undefined) continue
    if ((r.from?.module === m.id && r.from.port === p.id) || (r.to.module === m.id && r.to.port === p.id)) out[tkey(o.x, o.y)] = true
  }
  return out
}

/** Rips the selected route groups on a private layout, expands at this end, and reconnects every ripped connection. */
function growRipping(base: LayoutState, terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, tier: BeltTier, id: string, units: number, pole: string, polePrefix: string, reclaim: boolean, end: GrowEnd, roots: RouteId[], riders: Rider[], putBack = false, pace?: GrowthPace): GrowthPlan {
  const layout = cloneLayout(base)
  const m = findModule(layout, id)!
  const before = partEntities(layout, { modules: [id], routes: [], poles: [] })
  const ripped: RouteId[] = []
  let conns: ConnectionRequest[] = []
  let taps = false
  const routeTiles: Record<number, boolean> = {}
  for (const root of roots) {
    if (layout.routes[root] === undefined) continue
    // The route and the splitter taps hanging off it (ripRoute rips those too): their entities are picked up, their
    // tiles freed and their connections routed again (seed 11: a tap's belts were left standing, untracked, and the
    // grown coal outpost's drill ghost overlapped them forever).
    const group = rootFirst(dependentRoutes(layout, [root]), root)
    const groupEntities = routeEntitiesById(layout, group)
    for (const gid of group) {
      const gr = layout.routes[gid]
      if (gr.tapOf !== undefined || gr.merge !== undefined || gr.mergeSplitter !== undefined) taps = true
      for (const k of gr.tiles) routeTiles[k] = true
      for (const e of groupEntities[gid]) before.push(e)
      for (const e of partEntities(layout, { modules: [], routes: [], poles: pumpPoles(layout, gid) })) {
        routeTiles[tkey(math.floor(e.x), math.floor(e.y))] = true
        before.push(e)
      }
      conns.push(rerouteConnection(gr, facts))
    }
    // B91: ripRoute takes the taps; the joins onto the group's belts go too.
    for (const gid of group) for (const removed of ripRoute(layout, gid)) ripped.push(removed)
  }
  // Every other route stays put.
  for (const rid of layout.routeOrder) layout.routes[rid].fixed = true
  const rect = { ...m.rect }
  // B250 (bench14): while the module grows, a kept route's own first tile at its port is not a blocker.
  const portTiles = keptPortTiles(layout, m)
  let expanding = true
  const view = growthView(terrain, rect, routeTiles, (k) => expanding && portTiles[k])
  m.fixed = false
  const r = tryExpand(layout, view, facts, policy, id, units, end, reclaim)
  m.fixed = true
  expanding = false
  if (!r.ok) return failedGrowth(base, r.reason)
  for (const rid of layout.routeOrder) {
    const rr = layout.routes[rid]
    if ((rr.from?.module === id && r.movedPorts.indexOf(rr.from.port) >= 0) || (rr.to.module === id && r.movedPorts.indexOf(rr.to.port) >= 0)) {
      return { ...failedGrowth(base, `port of kept route ${rid} moves`), movedRoute: rid }
    }
  }
  // P138: what the new ground does not touch goes back where it stood.
  const kept = putBack ? keepLines(base, layout, view, facts, policy, tier, id, ripped) : { kept: [], relaid: [], left: ripped }
  if (kept === undefined) return failedGrowth(base, "a kept tunnel would be cut")
  const relaid: string[] = []
  if (putBack) {
    const left: Record<string, boolean> = {}
    for (const rid of kept.left) left[base.routes[rid].conn] = true
    for (const rid of kept.relaid) relaid.push(base.routes[rid].conn)
    for (const rid of kept.kept) layout.routes[rid].fixed = true
    conns = conns.filter((c) => left[c.id])
  }
  // B503: what rode on a ripped route is routed again too.
  const rippedConns: Record<string, boolean> = {}
  for (const c of conns) rippedConns[c.id] = true
  for (const x of riders) if (rippedConns[x.on]) conns.push(x.conn)
  // Reroute the ripped connections on the grown layout. The region must reach every module a rerouted connection
  // touches: a tap group's routes feed the modules far from the growth (seed 222: the coal taps feed the smelter
  // columns west of the grown steam block).
  let rx = rect.x
  let ry = rect.y
  let rw = rect.w
  let rh = rect.h
  for (const c of conns) {
    for (const p of present(c.from, c.to)) {
      const mm = findModule(layout, p.module)
      if (mm === undefined) continue
      const x1 = math.min(rx, mm.rect.x)
      const y1 = math.min(ry, mm.rect.y)
      const x2 = math.max(rx + rw, mm.rect.x + mm.rect.w)
      const y2 = math.max(ry + rh, mm.rect.y + mm.rect.h)
      rx = x1
      ry = y1
      rw = x2 - x1
      rh = y2 - y1
    }
  }
  // Ore under the mine's next part may run out between two calls, so the units count too.
  const key = `${end}|${units}|${putBack ? "back" : "whole"}|${roots.join(",")}`
  let job = pace?.run.jobs[key] ?? newRoutingJob({ modules: [], connections: conns, center: { x: rect.x, y: rect.y }, region: { x: rx - 96, y: ry - 96, w: rw + 192, h: rh + 192 } }, tier, layout)
  if (job.stats.steps === 0) job.tiers = beltTiers(facts).map((t) => t.belt === tier.belt ? tier : limitUnderground(t, tier.maxUnderground === 1 ? 1 : undefined))
  if (pace === undefined) runJob(job, view, facts, taps ? { ...policy, topology: "splitter-tap" } : policy)
  else {
    // What another way of routing it used up is gone.
    if (pace.run.jobs[key] === undefined && pace.maxWork > 0 && pace.run.work >= pace.maxWork) return failedGrowth(base, `reroute failed: plan work over ${pace.maxWork} units (B279)`)
    if (pace.run.jobs[key] === undefined) {
      pace.run.jobs[key] = job
      pace.run.now = { key, rect, freed: routeTiles, taps }
    }
    if (pace.run.now !== undefined && !stepGrowth(pace, terrain, facts, policy)) return { ...failedGrowth(base, "its belts are being planned"), pending: true }
    // What follows changes the layout, and the next call may come by here again.
    if (job.phase === "done") job = { ...job, layout: cloneLayout(job.layout) }
  }
  if (job.phase !== "done") {
    const why: string[] = []
    for (const [k, v] of pairs(job.failures)) why.push(`${k}: ${v}`)
    return { ok: false, reason: `reroute failed: ${why.join("; ")}`, layout: base, remove: [], add: [], rerouted: [], job }
  }
  const wanted: Record<string, boolean> = {}
  for (const c of conns) wanted[c.id] = true
  const routes: RouteId[] = []
  for (const rid of job.layout.routeOrder) {
    const rr = job.layout.routes[rid]
    if (wanted[rr.conn] && !rr.fixed) routes.push(rid)
  }
  for (const rid of routes) job.layout.routes[rid].fixed = true
  for (const rid of kept.kept) routes.push(rid)
  return finishGrowth(base, job.layout, view, facts, policy, id, before, routes, ripped, [...relaid, ...conns.map((c) => c.id)], pole, polePrefix, job)
}

/**
 * Bench11 seed 44444: a growth that keeps every route where it is, or undefined when it can't (the new ground is taken,
 * or a port with a route on it moves). A far coal mine's growth by one strip unit leaves its output port where it is,
 * yet ripping "every route touching the module" picked up its 575-tile belt and the tap group on it (586 entities): the
 * B242 cap refused it, and every later coal consumer got a new two-drill mine 600 tiles out instead of a tap.
 */
function growKeepingRoutes(base: LayoutState, terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, id: string, units: number, pole: string, polePrefix: string): GrowthPlan | string {
  const layout = cloneLayout(base)
  const m = findModule(layout, id)
  if (m === undefined) return "no module"
  const before = partEntities(layout, { modules: [id], routes: [], poles: [] })
  for (const rid of layout.routeOrder) layout.routes[rid].fixed = true
  const rect = { ...m.rect }
  // B250 (bench14): the port's outside tile holds the module's own kept route (its first belt): not a blocker while the
  // module grows. A port that moves onto it is refused below (its route would no longer reach it).
  const portTiles = keptPortTiles(layout, m)
  let expanding = true
  const view = growthView(terrain, rect, {}, (k) => expanding && portTiles[k])
  m.fixed = false
  let r = tryExpand(layout, view, facts, policy, id, units, "auto")
  if (!r.ok && m.canonical.expand !== undefined) {
    const moves = expandMoves(m.canonical, units)
    const first = r
    r = tryExpand(layout, view, facts, policy, id, units, moves.originShift.x !== 0 || moves.originShift.y !== 0 ? "tail" : "head")
    if (!r.ok && r.by === "opens-belt") r = first
  }
  m.fixed = true
  expanding = false
  if (!r.ok) return r.reason ?? "refused"
  for (const rid of layout.routeOrder) {
    const rr = layout.routes[rid]
    if (rr.from?.module === id && r.movedPorts.indexOf(rr.from.port) >= 0) return `port ${rr.from.port} moves`
    if (rr.to.module === id && r.movedPorts.indexOf(rr.to.port) >= 0) return `port ${rr.to.port} moves`
  }
  const why = growthExtentBlocker(base, layout, id, [])
  if (why !== undefined) return failedGrowth(base, why)
  const plan = finishGrowth(base, layout, view, facts, policy, id, before, [], [], [], pole, polePrefix)
  return plan.ok ? plan : plan.reason ?? "finish failed"
}

/** Recheck every joined pipe segment affected by the changed manifold or a rerouted connection. */
function growthExtentBlocker(base: LayoutState, layout: LayoutState, module: string, rerouted: RouteId[]): string | undefined {
  const fluids: Record<string, boolean> = {}
  for (const p of findModule(layout, module)!.def.ports) {
    if ((p.kind === "pipe-in" || p.kind === "pipe-out") && p.item !== undefined) fluids[p.item] = true
  }
  const changed: Record<string, boolean> = {}
  for (const rid of rerouted) changed[rid] = true
  for (const rid of layout.routeOrder) {
    const r = layout.routes[rid]
    if (r.fluid !== undefined && changed[rid]) {
      fluids[r.fluid.name] = true
    }
  }
  for (const fluid of Object.keys(fluids).sort()) {
    const roots: Record<string, string[]> = {}
    const affected: Record<string, boolean> = {}
    const lengths = fluidSegments(layout, fluid, {}, roots, { module, roots: affected })
    for (const rid of layout.routeOrder) {
      const segments: string[] | undefined = roots[rid]
      if (segments === undefined || segments.length === 0) continue
      if (changed[rid]) for (const root of segments) affected[root] = true
    }
    // Pre-soak review #5: the base layout's own joined bounds. A segment already past the extent (an old save, or the
    // engine's collision-box measure being one tile tighter than ours) must not block every future growth of a module
    // whose port touches it. Only a segment this growth creates over the limit, or lengthens while over it, refuses.
    const baseRoots: Record<string, string[]> = {}
    const baseLengths = fluidSegments(base, fluid, {}, baseRoots, { module, roots: {} })
    const baseExtent: Record<string, number> = {}
    for (const rid of base.routeOrder) {
      const segments: string[] | undefined = baseRoots[rid]
      const extents: number[] | undefined = baseLengths[rid]
      if (segments === undefined || extents === undefined) continue
      for (const [i, segment] of segments.entries()) {
        const before = extents[i]
        if (before !== undefined && (baseExtent[segment] === undefined || before > baseExtent[segment])) baseExtent[segment] = before
      }
    }
    const beforeOf: Record<string, number> = {}
    for (const rid of layout.routeOrder) {
      const segments: string[] | undefined = roots[rid]
      const previous: string[] | undefined = baseRoots[rid]
      if (segments === undefined || previous === undefined) continue
      for (const [i, segment] of segments.entries()) {
        const baseRoot = previous[i]
        if (baseRoot === undefined) continue
        const before = baseExtent[baseRoot]
        if (before === undefined) continue
        if (beforeOf[segment] === undefined || before > beforeOf[segment]) beforeOf[segment] = before
      }
    }
    for (const rid of layout.routeOrder) {
      const lengthsOnRoute: number[] | undefined = lengths[rid]
      if (lengthsOnRoute === undefined) continue
      const extent = layout.routes[rid].fluid?.extent ?? DEFAULT_PIPELINE_EXTENT
      for (const [i, length] of lengthsOnRoute.entries()) {
        const segment = roots[rid][i]
        const before = beforeOf[segment]
        if (length > extent && affected[segment] && (before === undefined || length > before)) {
          return string.format("pipeline extent: %s route %s would reach %g/%g", fluid, rid, length, extent)
        }
      }
    }
  }
  return undefined
}

/**
 * The shared end of a growth plan on `layout` (the grown layout): pole lines it evicted or cut are joined again, and
 * the build is the diff of the module, the rerouted `routes` and the new poles against `before`.
 */
function finishGrowth(base: LayoutState, layout: LayoutState, view: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, id: string, before: EntitySpec[], routes: RouteId[], ripped: RouteId[], rerouted: string[], pole: string, polePrefix: string, job?: PlanJob): GrowthPlan {
  if (job !== undefined) {
    const grown = findModule(layout, id)!
    const why = moduleFluidBlocker(layout, grown.def, grown.origin, view) ?? growthExtentBlocker(base, layout, id, routes)
    if (why !== undefined) return failedGrowth(base, why)
  }
  // B37: pole lines the growth or its reroutes took are gone (`evictPoleLines`): pick their poles up and join what
  // they powered again with new lines. A module that was powered and can't be joined again fails the growth.
  const evicted = (layout.evictedPoles ?? []).slice(base.evictedPoles?.length ?? 0)
  const newPoles: PoleId[] = []
  for (const rid of routes) for (const p of pumpPoles(layout, rid)) newPoles.push(p)
  // B67 (8646103): a growth also moves the module's own poles, most of all a D55 reclaim that moves a whole-patch mine
  // to the next part of its patch. The pole line that reached the old poles can end out of wire reach: the mine and
  // everything powered through it went dark, and the reconciler's repair found "nothing missing". Join them again too.
  const was: Record<string, boolean> = {}
  for (const u of unpoweredModules(base, facts)) was[u] = true
  let cut = evicted.length > 0
  if (!cut) for (const u of unpoweredModules(layout, facts)) if (!was[u]) cut = true
  if (cut) {
    const pj = polesNow(layout, view, facts, policy, polePrefix, pole)
    for (const u of unpoweredModules(layout, facts)) {
      if (!was[u]) return { ok: false, reason: `re-pole failed: ${u} ${pj.failures[u] ?? "stays unpowered"}`, layout: base, remove: [], add: [], rerouted: [], job }
    }
    newPoles.push(...pj.added)
  }
  const parts: BuildParts = { modules: [id], routes, poles: newPoles }
  const after = partEntities(layout, parts)
  const d = entityDiff(before, after)
  const changed: Record<string, boolean> = {}
  for (const rid of ripped) changed[rid] = true
  for (const rid of routes) changed[rid] = true
  const by = bystanderDiff(base, layout, changed)
  const remove = [...d.remove, ...by.remove]
  let add = [...d.add, ...by.add]
  // An evicted pole the new lines place again where it stands stays (neither picked up nor rebuilt).
  const added: Record<string, boolean> = {}
  for (const e of add) added[diffKey(e)] = true
  const kept: Record<string, boolean> = {}
  for (const p of evicted) {
    const e: EntitySpec = { name: p.name, x: p.x + 0.5, y: p.y + 0.5, dir: 0, owner: p.line }
    if (added[diffKey(e)]) kept[diffKey(e)] = true
    else remove.push(e)
  }
  add = add.filter((e) => !kept[diffKey(e)])
  settleLanes(layout, view, policy)
  return { ok: true, layout, remove, add, rerouted, job }
}

/**
 * D52/B21: the most units `id` can still grow by, right now (0 = none): the largest k such that the grown drills
 * still sit on ore (and the tiles stay free). The patch is usually smaller than the belt limit, so a full-size
 * expansion lands off-ore; grow only as far as the ore runs. Same route rip-up as `planGrowth` (ports may move and
 * the growth may need those tiles), but no routing: the result is only a count, on a throwaway clone.
 */
export function maxExpandable(base: LayoutState, terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, id: string): number {
  const m = findModule(base, id)
  if (m === undefined || m.minePlan?.complete) return 0
  const units = m.minePlan !== undefined ? 1 : m.canonical.expand?.maxUnits ?? 0
  for (let k = units; k >= 1; k--) {
    for (const end of growthEnds(m, false)) {
      if (probeGrowth(base, terrain, facts, policy, m, k, end).ok) return k
    }
  }
  return 0
}

/**
 * B263 (Codex review): whether a mine cannot grow because its ore runs out: every usable end fails the one-unit
 * geometry check for an ore reason, or a whole-patch mine's plan is complete.
 */
export function outOfOre(base: LayoutState, terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, id: string): boolean {
  const m = findModule(base, id)
  if (m === undefined) return false
  if (m.minePlan !== undefined) return m.minePlan.complete === true
  if ((m.canonical.expand?.maxUnits ?? 0) < 1) return false
  let oreBlocked = false
  for (const end of growthEnds(m, false)) {
    const r = probeGrowth(base, terrain, facts, policy, m, 1, end)
    if (r.ok) return false
    if (r.by === "opens-belt") continue
    if (r.by !== "ore") return false
    oreBlocked = true
  }
  return oreBlocked
}

/** Geometry-only growth probe on a private layout, using the same route groups as the actual expansion. */
function probeGrowth(base: LayoutState, terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, m: PlacedModule, units: number, end: GrowEnd): ReturnType<typeof tryExpand> {
  const layout = cloneLayout(base)
  const blockers = growthRouteBlockers(base, m, units, end, facts)
  const roots = growthRouteRoots(base, m.id, blockers, {}, true, false)
  const freed: Record<number, boolean> = {}
  const routes = dependentRoutes(layout, roots)
  for (const rid of routes) {
    for (const k of layout.routes[rid].tiles) freed[k] = true
    for (const p of partEntities(layout, { modules: [], routes: [], poles: pumpPoles(layout, rid) })) {
      freed[tkey(math.floor(p.x), math.floor(p.y))] = true
    }
  }
  for (const rid of routes) ripRoute(layout, rid)
  const r = m.rect
  const view: TerrainView = {
    wet: (x, y) => isWet(terrain, x, y),
    block: (x, y) => {
      if (x >= r.x && y >= r.y && x < r.x + r.w && y < r.y + r.h) return FREE
      const b = terrain.block(x, y)
      return b === OWN && freed[tkey(x, y)] ? FREE : b
    },
    clearCost: (x, y) => terrain.clearCost?.(x, y) ?? 0,
    ore: (x, y) => terrain.ore(x, y),
  }
  return tryExpand(layout, view, facts, policy, m.id, units, end)
}

/** D82 a: one entity an upgrade swaps for its better version where it stands. */
export interface UpgradeSwap {
  x: number
  y: number
  dir: number
  from: string
  to: string
}

/** D82 a: an upgrade's plan: the layout with the module's definition swapped, and what changes in the world. */
export interface UpgradePlan {
  ok: boolean
  reason?: string
  layout: LayoutState
  swaps: UpgradeSwap[]
  /** Entities the upgraded module no longer has (picked up). */
  remove: EntitySpec[]
  /** The module's definition before the upgrade (to roll back to). */
  prev?: ModuleDef
}

/** Restore growth for pre-expansion cells in an adopted layout, in placement order. No entities or routes move. */
export function adoptLegacyCellGrowth(layout: LayoutState, facts: ProtoFacts): ModuleId[] {
  const growable: ModuleId[] = []
  let changed = false
  for (const m of layout.modules) {
    const def = withLegacyCellGrowth(m.canonical, facts)
    if (def === undefined) continue
    m.def = m.def === m.canonical ? def : { ...m.def, params: def.params }
    m.canonical = def
    claimModuleGrowth(layout, m)
    if ((def.expand?.maxUnits ?? 0) > 0) growable.push(m.id)
    changed = true
  }
  if (changed) bumpLayout(layout)
  return growable
}

/**
 * D82 a: `up` (the upgrade of built module `m`) with its rates scaled down to what the belts already feeding it carry:
 * the upgrade moves no route, so an input it needs faster than its routes' lanes deliver would be capacity on paper
 * only (24 steel furnaces behind a one-lane yellow ore belt). An input fed by no route is not capped; neither is one
 * whose old rate already exceeded its routes (the upgrade is not held below what the module was planned at).
 */
function routeCapped(layout: LayoutState, id: string, old: ModuleDef, up: ModuleDef, facts: ProtoFacts): ModuleDef {
  let factor = 1
  for (const r of up.rates.inputs) {
    if (r.kind !== "item") continue
    const was = rateOf(old.rates.inputs, r.item)
    if (r.perSecond <= was + 1e-9) continue
    let cap = 0
    let fed = false
    for (const p of up.ports) {
      if (p.kind !== "belt-in" || p.item !== r.item) continue
      for (const [, route] of pairs(layout.routes)) {
        if (route.to.module !== id || route.to.port !== p.id) continue
        fed = true
        cap += laneCapacity(facts, route.belt) * (p.side !== undefined ? 1 : 2)
      }
    }
    if (!fed) continue
    const limit = math.max(cap, was)
    if (limit < r.perSecond) factor = math.min(factor, limit / r.perSecond)
  }
  if (factor >= 1) return up
  const scale = (rs: Rate[]): Rate[] => rs.map((r) => ({ ...r, perSecond: r.perSecond * factor }))
  return { ...up, rates: { inputs: scale(up.rates.inputs), outputs: scale(up.rates.outputs) } }
}

function rateOf(rs: Rate[], item: string): number {
  let n = 0
  for (const r of rs) if (r.item === item) n += r.perSecond
  return n
}

/** D82 a: the in-place upgrade of built module `id` (`modules/upgrade.ts`), or undefined when it has none. */
export function upgradeFor(layout: LayoutState, id: string, facts: ProtoFacts, canMake: CanMake): ModuleDef | undefined {
  const m = findModule(layout, id)
  if (m === undefined || m.minePlan !== undefined) return undefined
  const up = cachedUpgrade(m.canonical, facts, canMake)
  return up === undefined ? undefined : routeCapped(layout, id, m.canonical, up.def, facts)
}

/**
 * D82 a (user decision in-session 2026-11-03): upgrades module `id` of `base` in place. The module keeps its origin,
 * rect and ports; its entities are swapped one for one where they stand (and the ones it no longer needs are picked
 * up), so no route or pole changes.
 */
export function planUpgrade(base: LayoutState, id: string, facts: ProtoFacts, canMake: CanMake, corridor: number): UpgradePlan {
  const layout = cloneLayout(base)
  const m = findModule(layout, id)
  if (m === undefined || m.minePlan !== undefined) return { ok: false, reason: `no upgradable module ${id}`, layout: base, swaps: [], remove: [] }
  const up = upgradeFor(layout, id, facts, canMake)
  if (up === undefined) return { ok: false, reason: "no upgrade", layout: base, swaps: [], remove: [] }
  const prev = m.canonical
  const count = inPlaceSwaps(prev, up, upgradePairs(prev, facts, canMake))
  if (count === undefined || count === 0) return { ok: false, reason: "upgrade changes layout", layout: base, swaps: [], remove: [] }
  const before = partEntities(layout, { modules: [id], routes: [], poles: [] })
  setModuleDef(layout, id, up, facts, corridor)
  const after: Record<string, EntitySpec> = {}
  for (const e of partEntities(layout, { modules: [id], routes: [], poles: [] })) after[positionKey(e.x, e.y)] = e
  const swaps: UpgradeSwap[] = []
  const remove: EntitySpec[] = []
  for (const e of before) {
    const now = after[positionKey(e.x, e.y)]
    if (now === undefined) remove.push(e)
    else if (now.name !== e.name) swaps.push({ x: e.x, y: e.y, dir: e.dir ?? 0, from: e.name, to: now.name })
  }
  return { ok: true, layout, swaps, remove, prev }
}

/**
 * D82 a: puts `def` (a canonical definition standing where the module's does: an upgrade, or the definition it
 * replaced when an upgrade is rolled back) in module `id` of `layout`, in place.
 */
export function setModuleDef(layout: LayoutState, id: string, def: ModuleDef, facts: ProtoFacts, corridor: number): void {
  const m = findModule(layout, id)
  if (m === undefined) return
  // An upgrade begun in an old save can roll back to a stored pre-expansion definition after the resume pass.
  const canonical = withLegacyCellGrowth(def, facts) ?? def
  unmarkModule(layout, m, facts)
  m.canonical = canonical
  m.def = m.transform.rot === 0 && !m.transform.mirror ? canonical : transformModule(canonical, m.transform)
  markModule(layout, m, facts, corridor)
}
