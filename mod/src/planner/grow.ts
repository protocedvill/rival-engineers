// Growing a built module in place (SPEC §5.3 incremental expansion, LayoutPolicy.expansion = expand-first): the
// module gets `k` more units along its `expand` axis (`tryExpand`), the routes of ports that move are ripped and
// routed again, and the result is a diff of world entities: what the crew picks up (moved entities, belts of ripped
// routes) and what it builds (the grown module's new and moved entities, the new routes). Entities that stay where
// they are (same name, position and direction) are neither removed nor rebuilt. Pure: no Factorio globals.

import { expandMoves } from "../modules/build"
import { laneCapacity } from "../modules/generators"
import { transformModule } from "../modules/geometry"
import { ModuleDef, Rate } from "../modules/types"
import { upgradedDef, upgradePairs } from "../modules/upgrade"
import type { PoleId, RouteId } from "../shared/ids"
import { ProtoFacts } from "../modules/facts"
import { BeltTier } from "./capacity"
import { BuildParts, bystanderDiff, entityDiff, EntitySpec, partEntities, routeEntitiesById } from "./build-list"
import { FREE, isWet, TerrainView, tkey } from "./grid"
import { dependentRoutes, findModule, growthUnitRects, LayoutState, markModule, PlacedModule, portOutside, ripRoute, unmarkModule } from "./layout"
import { cloneLayout, ConnectionRequest, newRoutingJob, PlanJob, runJob } from "./plan"
import { HEAD_GROWTH_OPENS_BELT, tryExpand } from "./placement"
import { LayoutPolicy } from "./policy"
import { polesNow, unpoweredModules } from "./power"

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
}

function key(e: EntitySpec): string {
  return string.format("%s@%g,%g:%g:%s", e.name, e.x, e.y, e.dir, e.ioType ?? "")
}

/**
 * Plans growing module `id` of `base` by `units`. The terrain is the faction's (it shows the module and its routes as
 * built): the module's footprint and the tiles of its ripped routes count as free for the growth and the reroute.
 */
/** `group` with `root` first (a tap is routed onto its root). */
function rootFirst(group: RouteId[], root: RouteId): RouteId[] {
  return [root, ...group.filter((id) => id !== root)]
}

export function planGrowth(base: LayoutState, terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, tier: BeltTier, id: string, units: number, pole = "small-electric-pole", polePrefix = "poles:grow:", reclaim = false, keepRoutes = true, maxPickup = 0): GrowthPlan {
  let keptWhy: string | undefined
  // B254 (Codex review): a whole-patch mine's completion may build over routes on its claimed ground (B25, B74): it
  // keeps the rip-every-touching-route path, whose diff picks those up.
  if (!reclaim && keepRoutes && findModule(base, id)?.minePlan === undefined) {
    const kept = growKeepingRoutes(base, terrain, facts, policy, id, units, pole, polePrefix)
    if (typeof kept !== "string") return kept
    keptWhy = kept
    // B250 (growprobe, bench13 min 120): mostly a route of the module lies on the growth ground (the rip path only
    // succeeded because ripped tiles count as free). Rip only the route groups in the way and keep the rest (a far
    // mine's long belt among them).
    const m0 = findModule(base, id)
    if (m0 !== undefined) {
      // Codex review: the new footprint only (the corridor ring is about modules; a long route through the ring stays).
      const area = growthGround(m0, units, 0)
      const extra: Record<string, boolean> = {}
      const inWay = (rid: RouteId): boolean => {
        if (extra[rid]) return true
        for (const k of base.routes[rid]?.tiles ?? []) if (area[k]) return true
        return false
      }
      // Codex review: a kept route on a port that moves joins the rip set (one retry per such route, at most the
      // module's ports), instead of falling back to ripping every route.
      // B343 (user-approved 2026-12-06): first reroute only the module's own tap legs, keeping the trunks they tap; if
      // that fails (a leg finds no path from the kept trunk, or crosses itself), rip the tap groups from their roots.
      let part = growRipping(base, terrain, facts, policy, tier, id, units, pole, polePrefix, reclaim, inWay, true)
      for (let i = 0; !part.ok && part.movedRoute !== undefined && !extra[part.movedRoute] && i < m0.def.ports.length; i++) {
        extra[part.movedRoute] = true
        part = growRipping(base, terrain, facts, policy, tier, id, units, pole, polePrefix, reclaim, inWay, true)
      }
      if (!part.ok) {
        part = growRipping(base, terrain, facts, policy, tier, id, units, pole, polePrefix, reclaim, inWay, false)
        for (let i = 0; !part.ok && part.movedRoute !== undefined && !extra[part.movedRoute] && i < m0.def.ports.length; i++) {
          extra[part.movedRoute] = true
          part = growRipping(base, terrain, facts, policy, tier, id, units, pole, polePrefix, reclaim, inWay, false)
        }
      }
      if (part.ok) {
        part.keptWhy = `${kept}; ripped only the routes in the way`
        return part
      }
      keptWhy = `${kept}; partial rip: ${part.reason}`
      // Bench14 seed 44444 (min 150): the growth fitted but rerouting the routes in its way failed; ripping every route
      // then failed the same way and the minute took 1347 s of AI time (unbudgeted routing jobs). Codex review: a kept
      // route may hold the only lane, so the full rip is still tried, unless it would pick up more than `maxPickup`
      // (the B242 cap, which refuses such a growth after planning anyway). B342: counted as the cap counts, entities
      // whose pickup interrupts a flow other than this module's own.
      if (part.reason !== undefined && string.sub(part.reason, 1, 15) === "reroute failed:" && maxPickup > 0 && touchingEntities(base, id) > maxPickup) {
        return { ...part, keptWhy: `${keptWhy}; a full rip would pick up more than ${maxPickup}` }
      }
    }
  }
  let all = growRipping(base, terrain, facts, policy, tier, id, units, pole, polePrefix, reclaim, undefined, true)
  if (!all.ok) all = growRipping(base, terrain, facts, policy, tier, id, units, pole, polePrefix, reclaim, undefined, false)
  all.keptWhy = keptWhy
  return all
}

/**
 * B342 (user, 2026-12-06, in-session: "I would do 2"): the B242 cap counted every entity a growth picks up, so a
 * module's own belts weighed as much as the power plant's coal line (b340f seed 3333: the blue block's growth was refused
 * at 423 and blue stayed at ~12/min). What a growth breaks for others is what the cap is about: a route is the growing
 * module's own when it and every route hanging off it (taps, merges) start or end at that module. Its pickup stops only
 * the module, which its rebuild stops anyway. Anything else picked up interrupts another flow: a shared trunk, another
 * module's route, a pole of a pole line (power for others), an entity of unknown owner.
 */
export function interruptingPickups(layout: LayoutState, id: string, remove: EntitySpec[]): EntitySpec[] {
  const own: Record<string, boolean> = {}
  const isOwn = (owner: string): boolean => {
    if (owner === id) return true
    const cached = own[owner]
    if (cached !== undefined) return cached
    let yes = layout.routes[owner as RouteId] !== undefined
    if (yes) {
      for (const rid of dependentRoutes(layout, [owner as RouteId])) {
        const r = layout.routes[rid]
        if (r === undefined || (r.to.module !== id && r.from?.module !== id)) {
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
    if (p.kind !== "belt-in" && p.kind !== "belt-out") continue
    const o = portOutside(m, p)
    const rid = layout.routeOcc[tkey(o.x, o.y)]
    const r = rid !== undefined ? layout.routes[rid] : undefined
    if (r === undefined) continue
    if ((r.from?.module === m.id && r.from.port === p.id) || (r.to.module === m.id && r.to.port === p.id)) out[tkey(o.x, o.y)] = true
  }
  return out
}

/**
 * B250: the tiles a growth of `m` by `units` takes at its usual end, with a ring of `ring` tiles around them. (A growth
 * that has to use the other end finds a kept route there and falls back to ripping every route.)
 */
function growthGround(m: PlacedModule, units: number, ring: number): Record<number, boolean> {
  const out: Record<number, boolean> = {}
  for (const r of growthUnitRects(m, units)) {
    for (let x = r.x - ring; x < r.x + r.w + ring; x++) for (let y = r.y - ring; y < r.y + r.h + ring; y++) out[tkey(x, y)] = true
  }
  return out
}

/**
 * The rip-and-reroute growth: rips the routes touching the module (only those `inWay` says, with their tap groups,
 * when given), grows it and routes the ripped connections again. With `inWay`, a moved port whose route was kept
 * refuses the growth.
 */
function growRipping(base: LayoutState, terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, tier: BeltTier, id: string, units: number, pole: string, polePrefix: string, reclaim: boolean, inWay: ((rid: RouteId) => boolean) | undefined, legOnly: boolean): GrowthPlan {
  const layout = cloneLayout(base)
  const m = findModule(layout, id)
  if (m === undefined) return { ok: false, reason: `no module ${id}`, layout: base, remove: [], add: [], rerouted: [] }
  const before = partEntities(layout, { modules: [id], routes: [], poles: [] })
  // Rip every route touching the module: ports may move, and the growth may need the tiles.
  const ripped: RouteId[] = []
  const conns: ConnectionRequest[] = []
  let taps = false
  const routeTiles: Record<number, boolean> = {}
  const roots: Record<string, boolean> = {}
  for (const rid of [...layout.routeOrder]) {
    const r = layout.routes[rid]
    if (r === undefined || (r.to.module !== id && r.from?.module !== id)) continue
    if (inWay !== undefined) {
      const root0 = ripRoot(layout, rid, id, legOnly)
      if (!dependentRoutes(layout, [root0]).some((g) => inWay(g))) continue
    }
    // M6a.2 (seed 222): the touching route may itself be a tap of its group (n1's fuel route was the deepest tap of
    // the coal line): rip the group's root so the whole chain is freed and rerouted, not just the root's own taps.
    // B343: or, `legOnly`, a tap that feeds this module alone (`ripRoot`).
    const root = ripRoot(layout, rid, id, legOnly)
    if (roots[root]) continue
    roots[root] = true
    // The route and the splitter taps hanging off it (ripRoute rips those too): their entities are picked up, their
    // tiles freed and their connections routed again (seed 11: a tap's belts were left standing, untracked, and the
    // grown coal outpost's drill ghost overlapped them forever).
    const group = rootFirst(dependentRoutes(layout, [root]), root)
    const groupEntities = routeEntitiesById(layout, group)
    for (const gid of group) {
      const gr = layout.routes[gid]
      if (gr.tapOf !== undefined) taps = true
      for (const k of gr.tiles) routeTiles[k] = true
      for (const e of groupEntities[gid]) before.push(e)
      // B75: a provider-group merge is routed as one again (side-load or splitter onto the trunk), not as a second
      // belt into the port that the trunk then blocks (vps-b72 4410923: the steam block never grew).
      conns.push({ id: gr.conn, from: gr.from, to: gr.to, belt: gr.belt, merge: gr.merge !== undefined || gr.mergeSplitter !== undefined || undefined })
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
  const view: TerrainView = {
    wet: (x, y) => isWet(terrain, x, y),
    block: (x, y) => {
      if (x >= rect.x && y >= rect.y && x < rect.x + rect.w && y < rect.y + rect.h) return FREE
      if (routeTiles[tkey(x, y)]) return FREE
      if (expanding && portTiles[tkey(x, y)]) return FREE
      return terrain.block(x, y)
    },
    clearCost: (x, y) => terrain.clearCost?.(x, y) ?? 0,
    ore: (x, y) => terrain.ore(x, y),
  }
  m.fixed = false
  // Preserve the original minimum-movement end first, then try the opposite end. A failed tryExpand commits nothing,
  // so a mine on the edge of an irregular patch can safely grow back toward the ore (D52/OutpostPlanner).
  // D55: a worked-out whole-patch mine moves to the next free part of its patch instead of growing.
  let r = tryExpand(layout, view, facts, policy, id, units, "auto", reclaim)
  // B254 (Codex review): a whole-patch mine's canonical has no expand (its growth completes its plan): no other end.
  if (!r.ok && !reclaim && m.canonical.expand !== undefined) {
    const moves = expandMoves(m.canonical, units)
    const other = moves.originShift.x !== 0 || moves.originShift.y !== 0 ? "tail" : "head"
    const first = r
    r = tryExpand(layout, view, facts, policy, id, units, other)
    // B25: a module that can't grow at its head at all says why its usual end failed.
    if (!r.ok && r.reason === HEAD_GROWTH_OPENS_BELT) r = first
  }
  m.fixed = true
  expanding = false
  if (!r.ok) return { ok: false, reason: r.reason, layout: base, remove: [], add: [], rerouted: [] }
  if (inWay !== undefined) {
    for (const rid of layout.routeOrder) {
      const rr = layout.routes[rid]
      if ((rr.from?.module === id && r.movedPorts.indexOf(rr.from.port) >= 0) || (rr.to.module === id && r.movedPorts.indexOf(rr.to.port) >= 0)) {
        return { ok: false, reason: `port of kept route ${rid} moves`, layout: base, remove: [], add: [], rerouted: [], movedRoute: rid }
      }
    }
  }
  // Reroute the ripped connections on the grown layout. The region must reach every module a rerouted connection
  // touches: a tap group's routes feed the modules far from the growth (seed 222: the coal taps feed the smelter
  // columns west of the grown steam block).
  let rx = rect.x
  let ry = rect.y
  let rw = rect.w
  let rh = rect.h
  for (const c of conns) {
    for (const p of [c.from, c.to]) {
      const mm = p !== undefined ? findModule(layout, p.module) : undefined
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
  const job = runJob(newRoutingJob({ modules: [], connections: conns, center: { x: rect.x, y: rect.y }, region: { x: rx - 96, y: ry - 96, w: rw + 192, h: rh + 192 } }, tier, layout), view, facts, taps ? { ...policy, topology: "splitter-tap" } : policy)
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
  return finishGrowth(base, job.layout, view, facts, policy, id, before, routes, ripped, conns.map((c) => c.id), pole, polePrefix, job)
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
  const view: TerrainView = {
    wet: (x, y) => isWet(terrain, x, y),
    block: (x, y) => (x >= rect.x && y >= rect.y && x < rect.x + rect.w && y < rect.y + rect.h ? FREE : expanding && portTiles[tkey(x, y)] ? FREE : terrain.block(x, y)),
    clearCost: (x, y) => terrain.clearCost?.(x, y) ?? 0,
    ore: (x, y) => terrain.ore(x, y),
  }
  m.fixed = false
  let r = tryExpand(layout, view, facts, policy, id, units, "auto")
  if (!r.ok && m.canonical.expand !== undefined) {
    const moves = expandMoves(m.canonical, units)
    const first = r
    r = tryExpand(layout, view, facts, policy, id, units, moves.originShift.x !== 0 || moves.originShift.y !== 0 ? "tail" : "head")
    if (!r.ok && r.reason === HEAD_GROWTH_OPENS_BELT) r = first
  }
  m.fixed = true
  expanding = false
  if (!r.ok) return r.reason ?? "refused"
  for (const rid of layout.routeOrder) {
    const rr = layout.routes[rid]
    if (rr.from?.module === id && r.movedPorts.indexOf(rr.from.port) >= 0) return `port ${rr.from.port} moves`
    if (rr.to.module === id && r.movedPorts.indexOf(rr.to.port) >= 0) return `port ${rr.to.port} moves`
  }
  const plan = finishGrowth(base, layout, view, facts, policy, id, before, [], [], [], pole, polePrefix)
  return plan.ok ? plan : plan.reason ?? "finish failed"
}

/**
 * The shared end of a growth plan on `layout` (the grown layout): pole lines it evicted or cut are joined again, and
 * the build is the diff of the module, the rerouted `routes` and the new poles against `before`.
 */
function finishGrowth(base: LayoutState, layout: LayoutState, view: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, id: string, before: EntitySpec[], routes: RouteId[], ripped: RouteId[], rerouted: string[], pole: string, polePrefix: string, job?: PlanJob): GrowthPlan {
  // B37: pole lines the growth or its reroutes took are gone (`evictPoleLines`): pick their poles up and join what
  // they powered again with new lines. A module that was powered and can't be joined again fails the growth.
  const evicted = (layout.evictedPoles ?? []).slice(base.evictedPoles?.length ?? 0)
  let newPoles: PoleId[] = []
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
    newPoles = pj.added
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
  for (const e of add) added[key(e)] = true
  const kept: Record<string, boolean> = {}
  for (const p of evicted) {
    const e: EntitySpec = { name: p.name, x: p.x + 0.5, y: p.y + 0.5, dir: 0, owner: p.line }
    if (added[key(e)]) kept[key(e)] = true
    else remove.push(e)
  }
  add = add.filter((e) => !kept[key(e)])
  return { ok: true, layout, remove, add, rerouted, job }
}

/**
 * D52/B21: the most units `id` can still grow by, right now (0 = none): the largest k such that the grown drills
 * still sit on ore (and the tiles stay free). The patch is usually smaller than the belt limit, so a full-size
 * expansion lands off-ore; grow only as far as the ore runs. Same route rip-up as `planGrowth` (ports may move and
 * the growth may need those tiles), but no routing: the result is only a count, on a throwaway clone.
 */
export function maxExpandable(base: LayoutState, terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, id: string): number {
  const layout = cloneLayout(base)
  const m = findModule(layout, id)
  if (m === undefined) return 0
  if (m.minePlan !== undefined) {
    if (m.minePlan.complete) return 0
    return tryExpand(layout, terrain, facts, policy, id, 1).ok ? 1 : 0
  }
  const spec = m.canonical.expand
  if (spec === undefined || spec.maxUnits < 1) return 0
  const view = freedView(layout, terrain, m, id)
  // Try the original minimum-movement end first, then the opposite. This keeps established layouts exact while still
  // allowing a mine on the edge of an irregular patch to grow back toward the ore.
  for (let k = spec.maxUnits; k >= 1; k--) {
    const moves = expandMoves(m.canonical, k)
    const other = moves.originShift.x !== 0 || moves.originShift.y !== 0 ? "tail" : "head"
    if (tryExpand(layout, view, facts, policy, id, k, "auto").ok) return k
    if (tryExpand(layout, view, facts, policy, id, k, other).ok) return k
  }
  return 0
}

/**
 * B263 (Codex review): whether a mine cannot grow because its ore runs out, not because something stands in the way:
 * a one-unit growth fails at both ends for an ore reason (no ore under a drill, foreign ore), or a whole-patch mine's
 * plan is complete. Ground blocked by a module, a claim or a reservation may clear later: not out of ore.
 */
export function outOfOre(base: LayoutState, terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, id: string): boolean {
  const layout = cloneLayout(base)
  const m = findModule(layout, id)
  if (m === undefined) return false
  if (m.minePlan !== undefined) return m.minePlan.complete === true
  const spec = m.canonical.expand
  if (spec === undefined || spec.maxUnits < 1) return false
  const view = freedView(layout, terrain, m, id)
  const moves = expandMoves(m.canonical, 1)
  const other = moves.originShift.x !== 0 || moves.originShift.y !== 0 ? "tail" : "head"
  for (const end of ["auto", other] as const) {
    const r = tryExpand(layout, view, facts, policy, id, 1, end)
    if (r.ok) return false
    const why = r.reason ?? ""
    if (string.find(why, " under a drill at ", 1, true)[0] === undefined && string.sub(why, 1, 12) !== "foreign ore ") return false
  }
  return true
}

/** The terrain as a growth of module `m` sees it: its own footprint and the routes it would rip are free (rips them in `layout`). */
function freedView(layout: LayoutState, terrain: TerrainView, m: PlacedModule, id: string): TerrainView {
  const routeTiles: Record<number, boolean> = {}
  const roots: Record<string, boolean> = {}
  for (const rid of [...layout.routeOrder]) {
    const r = layout.routes[rid]
    if (r === undefined || (r.to.module !== id && r.from?.module !== id)) continue
    let root = rid
    while (layout.routes[root]?.tapOf !== undefined) root = layout.routes[root]!.tapOf!
    if (roots[root]) continue
    roots[root] = true
    const group = dependentRoutes(layout, [root])
    for (const gid of group) for (const k of layout.routes[gid]!.tiles) routeTiles[k] = true
    for (const gid of group) for (const removed of ripRoute(layout, gid)) void removed
  }
  const rect = { ...m.rect }
  const view: TerrainView = {
    wet: (x, y) => isWet(terrain, x, y),
    block: (x, y) => {
      if (x >= rect.x && y >= rect.y && x < rect.x + rect.w && y < rect.y + rect.h) return FREE
      if (routeTiles[tkey(x, y)]) return FREE
      return terrain.block(x, y)
    },
    clearCost: (x, y) => terrain.clearCost?.(x, y) ?? 0,
    ore: (x, y) => terrain.ore(x, y),
  }
  return view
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

/**
 * Upgrades by module id and the upgrades the faction can make (`upgradedDef` is a pure function of both, so a cache
 * local to the load is deterministic). The design asks for every short module on each pass; each answer runs its
 * generator a few times.
 */
const upgradeCache: Record<string, ModuleDef | false> = {}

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
export function upgradeFor(layout: LayoutState, id: string, facts: ProtoFacts, canMake: (this: void, entity: string) => boolean): ModuleDef | undefined {
  const m = findModule(layout, id)
  if (m === undefined || m.minePlan !== undefined) return undefined
  const makeable: string[] = []
  for (const [, to] of pairs(upgradePairs(m.canonical, facts, canMake))) makeable.push(to)
  if (makeable.length === 0) return undefined
  makeable.sort()
  // B332 (Codex review): module ids leave out the pole type, and the upgrade regenerates with the module's own pole
  // (`upgradedDef`): a block with medium poles must not reuse the result cached for the same block with small ones.
  let pole = ""
  for (const e of m.canonical.entities) {
    if (facts.entity(e.name)?.type !== "electric-pole") continue
    pole = e.name
    break
  }
  const k = `${m.canonical.id}|${pole}|${makeable.join(",")}`
  let hit = upgradeCache[k]
  if (hit === undefined) {
    hit = upgradedDef(m.canonical, facts, canMake)?.def ?? false
    upgradeCache[k] = hit
  }
  return hit === false ? undefined : routeCapped(layout, id, m.canonical, hit, facts)
}

/**
 * D82 a (user decision in-session 2026-11-03): upgrades module `id` of `base` in place. The module keeps its origin,
 * rect and ports; its entities are swapped one for one where they stand (and the ones it no longer needs are picked
 * up), so no route or pole changes.
 */
export function planUpgrade(base: LayoutState, id: string, facts: ProtoFacts, canMake: (this: void, entity: string) => boolean, corridor: number): UpgradePlan {
  const layout = cloneLayout(base)
  const m = findModule(layout, id)
  if (m === undefined || m.minePlan !== undefined) return { ok: false, reason: `no upgradable module ${id}`, layout: base, swaps: [], remove: [] }
  const up = upgradeFor(layout, id, facts, canMake)
  if (up === undefined) return { ok: false, reason: "no upgrade", layout: base, swaps: [], remove: [] }
  const prev = m.canonical
  const before = partEntities(layout, { modules: [id], routes: [], poles: [] })
  setModuleDef(layout, id, up, facts, corridor)
  const after: Record<string, EntitySpec> = {}
  for (const e of partEntities(layout, { modules: [id], routes: [], poles: [] })) after[string.format("%g,%g", e.x, e.y)] = e
  const swaps: UpgradeSwap[] = []
  const remove: EntitySpec[] = []
  for (const e of before) {
    const now = after[string.format("%g,%g", e.x, e.y)]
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
  unmarkModule(layout, m, facts)
  m.canonical = def
  m.def = m.transform.rot === 0 && !m.transform.mirror ? def : transformModule(def, m.transform)
  markModule(layout, m, facts, corridor)
}
