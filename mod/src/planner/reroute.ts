// Rerouting blocked routes (M5a.2): some routes of a layout can't be (fully) built because something the faction
// doesn't own took their ground. They are ripped and routed again around it; every other route and module stays put.
// The result is a diff of world entities, like a growth (grow.ts): what the crew picks up (belts of the old route
// that the new one doesn't reuse) and what it builds. Pure: no Factorio globals.

import { ProtoFacts } from "../modules/facts"
import type { PoleId, RouteId } from "../shared/ids"
import { BuildParts, bystanderDiff, entityDiff, EntitySpec, partEntities, routeEntitiesById } from "./build-list"
import { BeltTier, beltTiers } from "./capacity"
import { isPoleTag } from "./claim-tags"
import { DEFAULT_PIPELINE_EXTENT } from "./fluids"
import { FOREIGN, FREE, OWN, Rect, isWet, TerrainView, tkey } from "./grid"
import { dependentRoutes, LayoutState, pumpPoleLine, ripRoute, Route } from "./layout"
import { cloneLayout, ConnectionRequest, newRoutingJob, runJob } from "./plan"
import { LayoutPolicy } from "./policy"
import type { Rider } from "./riders"

export interface ReroutePlan {
  ok: boolean
  reason?: string
  layout: LayoutState
  /** World entities to pick up (old route pieces not reused) and to build. */
  remove: EntitySpec[]
  add: EntitySpec[]
  /** Route ids of the new layout that replace the ripped ones (build parts). */
  routes: RouteId[]
  /** B503: connections that ride on another's route now (`PlanJob.covered`), by the connection they ride on. */
  covered?: Record<string, string>
  /** B503: riders the plan had to leave out: no way was found with them. `followRoutes` drops their edges, so the design plans them again. */
  left?: string[]
}

/** The pole ids of a fluid route's pump poles (`pumpPoleLine`). */
export function pumpPoles(layout: LayoutState, rid: string): PoleId[] {
  const line = pumpPoleLine(rid)
  const out: PoleId[] = []
  for (const p of layout.poles ?? []) if (p.line === line) out.push(p.id)
  return out
}

/** A fluid route's connection spec for routing it again (routes stored before B147 take their limits from the facts). */
function rerouteFluid(f: Route["fluid"], facts: ProtoFacts): ConnectionRequest["fluid"] {
  if (f === undefined) return undefined
  return {
    name: f.name,
    pipe: f.pipe,
    underground: f.underground,
    pump: f.pump,
    maxUnderground: f.maxUnderground ?? facts.entity(f.underground)?.maxPipeUnderground ?? 10,
    extent: f.extent ?? DEFAULT_PIPELINE_EXTENT,
    pole: f.pole,
  }
}

/** Reconstructs the routing request without changing the connection's endpoints or transport. */
export function rerouteConnection(r: Route, facts: ProtoFacts): ConnectionRequest {
  // P147: a line with a longer underground than its belt's keeps it.
  const own = beltTiers(facts).find((t) => t.belt === r.belt)
  const reach = facts.entity(r.underground)?.maxUnderground
  const longHop = r.fluid === undefined && own !== undefined && reach !== undefined && reach > own.maxUnderground ? { underground: r.underground, maxUnderground: reach } : undefined
  return { id: r.conn, from: r.from, to: r.to, belt: r.belt, merge: r.merge !== undefined || r.mergeSplitter !== undefined || undefined, fluid: rerouteFluid(r.fluid, facts), longHop }
}

/**
 * Plans new routes for `routeIds` of `base` (and the splitter taps hanging off them) inside `region`. `terrain` is the
 * faction's view (its built entities and ghosts are OWN, other forces' FOREIGN): the ripped routes' own tiles count as
 * free, so a reroute can reuse every piece not in the way; a foreign entity on them still blocks.
 */
/**
 * `avoid`: tiles the new routes must not use (M7: a build's ghosts there could never be placed, though the terrain scan
 * reads them as free).
 */
/**
 * `riders` (B503): the connections that ride on a route of the tree are routed again with it. When that fails, the tree
 * is planned without them (a cut trunk comes first) and they are listed as `left`.
 */
export function planReroute(base: LayoutState, terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, tier: BeltTier, routeIds: RouteId[], region: Rect, avoid?: Record<number, boolean>, riders?: Rider[]): ReroutePlan {
  const plan = rerouteWith(base, terrain, facts, policy, tier, routeIds, region, avoid, riders)
  if (plan.ok || riders === undefined || plan.riding === undefined) return plan
  const alone = rerouteWith(base, terrain, facts, policy, tier, routeIds, region, avoid)
  if (alone.ok) alone.left = plan.riding
  return alone.ok ? alone : plan
}

function rerouteWith(base: LayoutState, terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, tier: BeltTier, routeIds: RouteId[], region: Rect, avoid?: Record<number, boolean>, riders?: Rider[]): ReroutePlan & { riding?: string[] } {
  const layout = cloneLayout(base)
  const before: EntitySpec[] = []
  const conns: ConnectionRequest[] = []
  const freed: Record<number, boolean> = {}
  const seen: Record<string, boolean> = {}
  for (const id of routeIds) {
    if (layout.routes[id] === undefined) continue
    // The route and what depends on it (B88/B91: its taps at any depth, as `ripRoute` takes them, and the provider-group
    // joins onto its belt): their entities and tiles before they are ripped.
    const group: RouteId[] = dependentRoutes(layout, [id])
    const groupEntities = routeEntitiesById(layout, group)
    for (const rid of group) {
      if (seen[rid]) continue
      seen[rid] = true
      const r = layout.routes[rid]
      for (const k of r.tiles) freed[k] = true
      // B248 (Codex review): a fluid route's pump poles go with it (`ripRoute`); they are part of its entities.
      for (const e of groupEntities[rid]) before.push(e)
      for (const e of partEntities(layout, { modules: [], routes: [], poles: pumpPoles(layout, rid) })) before.push(e)
      // B75: a provider-group merge is routed as one again (side-load or splitter onto the trunk), not as a second
      // belt into the port that the trunk then blocks (vps-b72 4410923: the steam block never grew).
      // B147 (seed 11 g154): a fluid route is routed again with pipes. Without its fluid the routing job took it for a
      // belt ("no belt-in port"), and a stuck pipe line made its goal give up a 5000-entity site instead.
      conns.push(rerouteConnection(r, facts))
    }
    for (const rid of group) ripRoute(layout, rid)
  }
  const riding: string[] = []
  const rippedConns: Record<string, boolean> = {}
  for (const c of conns) rippedConns[c.id] = true
  for (const x of riders ?? []) {
    if (!rippedConns[x.on]) continue
    conns.push(x.conn)
    riding.push(x.conn.id)
  }
  if (conns.length === 0) return { ok: false, reason: "no route to reroute", layout: base, remove: [], add: [], routes: [] }
  // M7d.5: a reroute of a route whose source port already feeds another remaining route must join it with a splitter
  // tap. Point-to-point is refused by the planner ("port already feeds a route"), which left the robot chain's shared
  // iron feed with 0/s and no repair.
  let pol = policy
  if (pol.topology !== "splitter-tap") {
    for (const c of conns) {
      if (c.from === undefined) continue
      let feeds = c.merge === true
      for (const rid of layout.routeOrder) {
        const r = layout.routes[rid]
        if (r.from !== undefined && r.from.module === c.from.module && r.from.port === c.from.port) feeds = true
      }
      if (!feeds) continue
      pol = { ...policy, topology: "splitter-tap" }
      break
    }
  }
  for (const rid of layout.routeOrder) layout.routes[rid].fixed = true
  const look = (x: number, y: number, belt: boolean): number => {
      const k = tkey(x, y)
      // M7c.8 (fixes-360 seed 11, minute 630): a reroute never evicts or re-lays pole lines, so their poles stay solid
      // here. The claim view reads them as free (B37, for plans that re-lay them): an in-place coal reroute ran over
      // main-line poles, a later repair picked the pole up as "not in the layout" and the whole base lost power.
      if (isPoleTag(layout.occ[k])) return OWN
      if (avoid?.[k] === true) return FOREIGN
      const b = (belt ? terrain.belt?.(x, y) : undefined) ?? terrain.block(x, y)
      return freed[k] && b === OWN ? FREE : b
  }
  const view: TerrainView = {
    wet: (x, y) => isWet(terrain, x, y),
    block: (x, y) => look(x, y, false),
    belt: terrain.belt === undefined ? undefined : (x, y) => look(x, y, true),
    clearCost: (x, y) => terrain.clearCost?.(x, y) ?? 0,
    ore: (x, y) => terrain.ore(x, y),
  }
  const job = newRoutingJob({ modules: [], connections: conns, center: { x: region.x + region.w / 2, y: region.y + region.h / 2 }, region }, tier, layout)
  job.tiers = beltTiers(facts).map((t) => t.belt === tier.belt ? tier : { ...t, maxUnderground: tier.maxUnderground === 1 ? 1 : t.maxUnderground })
  runJob(job, view, facts, pol)
  if (job.phase !== "done") {
    const why: string[] = []
    for (const [k, v] of pairs(job.failures)) why.push(`${k}: ${v}`)
    return { ok: false, reason: `reroute failed: ${why.join("; ")}`, layout: base, remove: [], add: [], routes: [], riding: riding.length > 0 ? riding : undefined }
  }
  const routes: RouteId[] = []
  const wanted: Record<string, boolean> = {}
  for (const c of conns) wanted[c.id] = true
  for (const rid of job.layout.routeOrder) {
    const r = job.layout.routes[rid]
    if (wanted[r.conn] && !r.fixed) routes.push(rid)
  }
  for (const rid of routes) job.layout.routes[rid].fixed = true
  const poles: PoleId[] = []
  for (const rid of routes) for (const id of pumpPoles(job.layout, rid)) poles.push(id)
  const parts: BuildParts = { modules: [], routes, poles }
  const after = partEntities(job.layout, parts)
  const d = entityDiff(before, after)
  const changed: Record<string, boolean> = {}
  for (const [rid] of pairs(seen)) changed[rid as string] = true
  for (const rid of routes) changed[rid] = true
  const by = bystanderDiff(base, job.layout, changed)
  return { ok: true, layout: job.layout, remove: [...d.remove, ...by.remove], add: [...d.add, ...by.add], routes, covered: job.covered }
}
