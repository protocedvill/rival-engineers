// Connections without a belt of their own (M7 (B), `PlanJob.covered`): a merge whose items already arrive on another
// connection's route "rides" on it. The graph keeps such an edge with the carrying route as its physical route.
// B503 (`xx95rand` seed 3088988, 8.7-11.2 h): in-place reroutes and growths dropped what their routing job had covered.
// The edges kept route ids that no longer existed, so no repair could find their belts ("0 to pick up, 0 to build"), and
// the next reroute of the carrying belt left its riders out: three consumers lost their iron. Pure: no Factorio globals.

import { ConnectionId, connectionId, ModuleId, RouteId } from "../shared/ids"
import { findModule, LayoutState } from "./layout"
import { LogicalGraph, removeEdge } from "./logical"
import type { ConnectionRequest } from "./plan"

/** A connection that rides on the route(s) of connection `on`, as the request that plans it again. */
export interface Rider {
  on: ConnectionId
  conn: ConnectionRequest
}

/** Every route id per connection of `layout` (a tap's base route is listed before the tap). */
function routesByConn(layout: LayoutState): Record<string, RouteId[]> {
  const out: Record<string, RouteId[]> = {}
  for (const rid of layout.routeOrder) {
    const r = layout.routes[rid]
    const list = (out[r.conn] ??= [])
    if (r.tapOf !== undefined) list.push(r.tapOf)
    list.push(rid)
  }
  return out
}

/** The belt edges of `graph` that have no route of their own in `layout` and ride on another connection's. */
export function ridersOf(graph: LogicalGraph, layout: LayoutState): Rider[] {
  const own = routesByConn(layout)
  const out: Rider[] = []
  for (const id of graph.edgeOrder) {
    const e = graph.edges[id]
    if (e === undefined || e.kind !== "belt" || own[e.role] !== undefined) continue
    if (e.from === undefined || e.fromPort === undefined || e.toPort === undefined || e.physical.length === 0) continue
    // The carrying connection's own route is listed last (after the trunk it taps).
    const carrier = layout.routes[e.physical[e.physical.length - 1] as RouteId]
    if (carrier === undefined || carrier.fluid !== undefined) continue
    if (findModule(layout, e.from) === undefined || findModule(layout, e.to) === undefined) continue
    out.push({ on: carrier.conn, conn: { id: connectionId(e.role), from: { module: e.from, port: e.fromPort }, to: { module: e.to as ModuleId, port: e.toPort }, belt: e.belt, merge: true } })
  }
  return out
}

/**
 * Points the belt edges of `graph` (all, or the `only` roles) at their routes in `layout`: their own, or for a
 * connection the routing job `covered`, those of the connection it rides on. An edge with neither keeps what it had,
 * except a rider the plan `left` out: nothing carries it any more, so its edge goes and the design plans it again.
 */
export function followRoutes(graph: LogicalGraph, layout: LayoutState, covered: Record<string, string> | undefined, only?: string[], left?: string[]): void {
  const own = routesByConn(layout)
  for (const id of [...graph.edgeOrder]) {
    const e = graph.edges[id]
    if (e === undefined || e.kind !== "belt" || (only !== undefined && only.indexOf(e.role) < 0)) continue
    const via = covered?.[e.role]
    const routes = own[e.role] ?? (via !== undefined ? own[via] : undefined)
    if (routes !== undefined) e.physical = [...routes]
    else if (left !== undefined && left.indexOf(e.role) >= 0) removeEdge(graph, id)
  }
}
