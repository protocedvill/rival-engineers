// B394 (`fx8` seed 44444 g68; user, 2026-12-19: "allow moving / undergrounding of blockers"): moving built routes. A
// connection whose rip pass found no path gets one move pass (plan.ts `searchFailed`), a rip search that may also rip
// the built routes `moveOption` lists (router `RouteRequest.move`); the plan routes each one it rips again
// (`PlanJob.moved`), and the adoption rebuilds it in place (plan-delta `reworked`). Kept out of plan.ts, whose Lua main
// chunk is at its local-variable limit.
//
// Pure: no Factorio globals (T1: mod/unit/move-fixed.test.ts).

import { RouteId, routeId } from "../shared/ids"
import { isPoleTag } from "./claim-tags"
import { tkey } from "./grid"
import { commitRoute, dependentRoutes, LayoutState, ripRoute, Route, spanConflicts } from "./layout"
import type { PlanJob } from "./plan"
import type { LayoutPolicy } from "./policy"
import { RouteRequest, samePocket } from "./router"
import { planTrace, traceEvent } from "./trace"

/**
 * B428: a merge spot's search failed. A spot not proved boxed in may only have been cut off by the window: `openGoals`
 * keeps it for `widenSearch`. The next spots in the pocket just proved closed fail the same way: `mergeTry` moves past
 * them. The rip pass tries the first spot again that something it may rip stood before (`ripSpot`; P147: `full10` seed 98765,
 * only the second of three was one, and it was never tried); one it found a way out of (into the window's edge) is kept, first.
 */
export function mergeSpotFailed(cur: NonNullable<PlanJob["current"]>): void {
  const goals = cur.mergeGoals
  if (goals === undefined) return
  const sealed = cur.search.sealed
  const isOpen = sealed === undefined || sealed.edge
  if (isOpen) {
    const g = goals[cur.rip ? (cur.ripSpot ?? 0) : (cur.mergeTry ?? 0)]
    const open = (cur.openGoals ??= [])
    if (open.indexOf(g) < 0) {
      if (cur.rip) open.unshift(g)
      else open.push(g)
    }
  }
  if (cur.rip) return
  if (cur.search.ripHit === true) cur.ripSpot ??= cur.mergeTry ?? 0
  let n = cur.mergeTry ?? 0
  while (n + 1 < goals.length && samePocket(cur.search, goals[n + 1])) {
    n++
    if (isOpen) (cur.openGoals ??= []).push(goals[n])
  }
  cur.mergeTry = n
}

/**
 * B394: a moved built route (connection `conn`) that cannot be routed again goes back where it was, and the connection
 * that moved it (`mover`) is ripped and routed again without a move pass: its other remedies (wider windows,
 * re-placement) run as they did before moves existed (replay `m6acc-555555-green-labs`). Returns false, changing
 * nothing, when the old route's ground is no longer free (the failure then goes to the mover).
 */
export function undoMove(job: PlanJob, conn: string, mover: string): boolean {
  const old = job.movedRoute?.[conn]
  const L = job.layout
  if (old === undefined || L.routes[old.id] !== undefined) return false
  const moverId = routeId(`route:${mover}`)
  // Its ground must be free but for the mover's own tiles and spans (checked before anything changes).
  for (const k of old.tiles) {
    const on = L.routeOcc[k]
    if ((on !== undefined && on !== moverId) || (L.occ[k] !== undefined && !isPoleTag(L.occ[k]))) return false
  }
  for (const sp of old.spans) for (const id of spanConflicts(L, sp.line, sp.span.a, sp.span.b)) if (id !== moverId) return false
  const ripped = L.routes[moverId] !== undefined ? ripWithJoins(L, moverId) : []
  commitRoute(L, old)
  const queued = job.queue.indexOf(conn)
  if (queued >= 0) job.queue.splice(queued, 1)
  delete job.movedFor![conn]
  job.stats.moves = (job.stats.moves ?? 0) - 1
  ;(job.noMove ??= {})[mover] = true
  for (const id of ripped) {
    const c = id.substring("route:".length)
    if (c !== mover && job.queue.indexOf(c) < 0) job.queue.push(c)
  }
  if (job.queue.indexOf(mover) < 0) job.queue.unshift(mover)
  if (planTrace.sink !== undefined) traceEvent(`B394: ${conn} could not be routed again: put back, ${mover} routed again without moving it`)
  return true
}

/**
 * B394 (`fx8` seed 44444 g68; user, 2026-12-19: "allow moving / undergrounding of blockers"): the built routes a move
 * pass may rip, routed again by the plan with the same id (the adoption reworks them in place, `plan-delta.ts`). Only a
 * belt from a port, or a splitter tap: no merge or join of its own, nothing tapping or joining it, not still being built
 * by another goal, and not one of this plan's own connections. Undefined when the policy has no `moveFixed` cost or
 * nothing qualifies.
 */
export function moveOption(job: PlanJob, policy: LayoutPolicy, req?: RouteRequest): RouteRequest["move"] {
  const cost = policy.router.moveFixed ?? 0
  if (cost <= 0 || job.compareProbe) return undefined
  const L = job.layout
  const busy: Record<string, boolean> = {}
  for (const id of job.request.busyRoutes ?? []) busy[id] = true
  const planned: Record<string, boolean> = {}
  for (const c of job.request.connections) planned[c.id] = true
  const depended: Record<string, boolean> = {}
  // The search's own feed and join: a route it taps (as B58) or merges into (its trunk tile is the goal) stays.
  for (const id of req?.taps ?? []) depended[id] = true
  const into = req?.mergeSplitter ?? (req?.merge === true ? req.goal : undefined)
  const trunk = into !== undefined ? L.routeOcc[tkey(into.x, into.y)] : undefined
  if (trunk !== undefined) depended[trunk] = true
  for (const id of L.routeOrder) {
    const r = L.routes[id]
    if (r.tapOf !== undefined) depended[r.tapOf] = true
    if (r.joins !== undefined) depended[r.joins] = true
    const join = r.merge ?? r.mergeSplitter
    const on = join !== undefined ? L.routeOcc[tkey(join.x, join.y)] : undefined
    if (on !== undefined) depended[on] = true
  }
  const routes: Record<string, boolean> = {}
  let any = false
  for (const id of L.routeOrder) {
    const r = L.routes[id]
    if (r.fixed !== true || r.fluid !== undefined || r.external || r.from === undefined || busy[id] || depended[id] || planned[r.conn]) continue
    if (r.merge !== undefined || r.mergeSplitter !== undefined || r.joins !== undefined || id !== routeId(`route:${r.conn}`)) continue
    // A splitter tap moves too (g68's blocker was one): routed again, it taps its trunk wherever it fits.
    if (r.steps.some((st, i) => st.kind === "splitter" && (i > 0 || r.tapOf === undefined))) continue
    routes[id] = true
    any = true
  }
  return any ? { cost, routes } : undefined
}

/**
 * Whether the current connection gets its move pass now (the caller marks it in `noMove`): once per connection, after a search that found no path, never
 * for a route a move pass ripped (no cascades) or whose move was undone, never in a comparison branch, and only when
 * some built route may move.
 */
export function canMove(job: PlanJob, policy: LayoutPolicy, cur: NonNullable<PlanJob["current"]>): boolean {
  if (job.compareProbe || cur.search.reason !== "no path" || job.moved?.[cur.conn] !== undefined || job.noMove?.[cur.conn] === true) return false
  return moveOption(job, policy) !== undefined
}

/**
 * B473 (`bg63` seed 222): rips plan route `id` with its taps, and the plan's own routes that end on their belts (a merge,
 * a joining fluid line; at any depth). `ripRoute` alone left those standing: their trunk was routed again elsewhere and
 * they ended at nothing. Two green rows' belts to one lab block did, and every later belt into that port found "no path".
 * Built routes stay (B394 never moves one that others join). Returns the removed ids, dependents after their trunk.
 */
export function ripWithJoins(layout: LayoutState, id: RouteId): RouteId[] {
  const joins: RouteId[] = []
  for (const d of dependentRoutes(layout, [id])) {
    const r = layout.routes[d]
    if (d !== id && r.fixed !== true && (r.merge !== undefined || r.mergeSplitter !== undefined || r.joins !== undefined)) joins.push(d)
  }
  const removed = ripRoute(layout, id)
  for (const d of joins) for (const r of ripRoute(layout, d)) removed.push(r)
  return removed
}

/**
 * B473: the tiles of the found merge `route` that stand on the belts carrying it to its port (the trunk it joins, that
 * trunk's own trunk, ...), when one of them is among `victims`: it would rip what it joins. All its tiles when it only
 * crosses their spans. Undefined when its trunk stays. (B58 is the same rule for splitter taps.)
 */
export function cutsOwnTrunk(layout: LayoutState, route: Route, victims: RouteId[]): number[] | undefined {
  const carriers: Record<string, boolean> = {}
  let cut = false
  const at = (r: Route): RouteId | undefined => {
    const join = r.merge ?? r.mergeSplitter
    return join !== undefined ? layout.routeOcc[tkey(join.x, join.y)] : undefined
  }
  // A carrier may both tap one belt and merge into another: ripping either takes it along.
  const todo: RouteId[] = []
  const first = at(route)
  if (first !== undefined) todo.push(first)
  for (let i = 0; i < todo.length; i++) {
    const id = todo[i]
    const r: Route | undefined = layout.routes[id]
    if (r === undefined || id === route.id || carriers[id] === true) continue
    carriers[id] = true
    if (victims.indexOf(id) >= 0) cut = true
    const joined = at(r)
    if (joined !== undefined) todo.push(joined)
    if (r.tapOf !== undefined) todo.push(r.tapOf)
  }
  if (!cut) return undefined
  const on = route.tiles.filter((k) => carriers[layout.routeOcc[k] ?? ""] === true)
  return on.length > 0 ? on : route.tiles
}
