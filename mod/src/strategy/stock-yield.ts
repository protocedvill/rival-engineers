// P97 (user, in-session 2026-12-23; B490): science is served before stock on a shared supply. A tap's splitter splits
// evenly whatever the plan, and a stock row takes all it gets until its chests are full: in `ll73` seed 4361783 nine
// stock rows left the engine row 1-4 of the 27 steel/min it needed for over two hours. Each tap splitter gives output
// priority to the side that leads to science or power when the other side leads to stock rows only; the stock rows take
// what backs up. Rows that serve the robots (user: "keep the robot priority") count as neither, and keep an even share.

import type { LogicalGraph } from "../planner/logical"
import type { LayoutState, Route } from "../planner/layout"
import type { RouteId } from "../shared/ids"

/** What a node's supply is for. */
export enum Use {
  Stock = 0,
  Robots = 1,
  Science = 2,
}

/** Items whose stock rows build the robot network. */
const ROBOT_ROWS = ["stock:construction-robot", "stock:roboport"]

/** The use of each node: science or power when anything it makes gets there, else robots, else stock. */
export function uses(g: LogicalGraph): Record<string, Use> {
  const out: Record<string, Use> = {}
  const into: Record<string, string[]> = {}
  for (const id of g.edgeOrder) {
    const e = g.edges[id]
    if (e === undefined || e.kind === "power" || e.from === undefined) continue
    ;(into[e.to] ??= []).push(e.from)
  }
  const spread = (open: string[], use: Use): void => {
    for (let i = 0; i < open.length; i++) {
      if ((out[open[i]] ?? Use.Stock) >= use) continue
      out[open[i]] = use
      for (const from of into[open[i]] ?? []) open.push(from)
    }
  }
  const science: string[] = []
  const robots: string[] = []
  for (const id of g.nodeOrder) {
    const n = g.nodes[id]
    out[id] = Use.Stock
    if (n.kind === "labs" || n.kind === "power") science.push(id)
    else if (ROBOT_ROWS.indexOf(n.role) >= 0) robots.push(id)
  }
  spread(science, Use.Science)
  spread(robots, Use.Robots)
  return out
}

export interface TapSplitter {
  /** The tapped belt's tile, and the tap's own tile beside it. */
  x: number
  y: number
  dir: number
  x2: number
  y2: number
  /** The side that goes first; undefined: an even split. */
  first?: "trunk" | "tap"
}

/** Every tap splitter of the layout with the side that goes first. */
export function tapSplitters(layout: LayoutState, use: Record<string, Use>): TapSplitter[] {
  const taps: Record<string, Route[]> = {}
  for (const id of layout.routeOrder) {
    const r = layout.routes[id]
    if (r === undefined || r.fluid !== undefined || r.tapOf === undefined || r.steps[0]?.kind !== "splitter") continue
    ;(taps[r.tapOf] ??= []).push(r)
  }
  // Where on its trunk a tap leaves; undefined when its splitter does not stand on one of the trunk's own tiles.
  const at = (trunk: Route, tap: Route): number | undefined => {
    const s = tap.steps[0]
    for (let i = 0; i < trunk.steps.length; i++) if (trunk.steps[i].x === s.x && trunk.steps[i].y === s.y) return i
    return undefined
  }
  // The most important use a route serves past step `from`; undefined when it reaches a module the graph doesn't know.
  const span = (id: RouteId, from: number, depth: number): Use | undefined => {
    const r = layout.routes[id]
    let most = r === undefined || depth > 16 ? undefined : use[r.to.module]
    if (r === undefined || most === undefined) return undefined
    for (const t of taps[id] ?? []) {
      const i = at(r, t)
      if (i !== undefined && i <= from) continue
      const q = span(t.id, -1, depth + 1)
      if (q === undefined) return undefined
      most = math.max(most, q)
    }
    return most
  }
  const out: TapSplitter[] = []
  for (const id of layout.routeOrder) {
    const trunk = layout.routes[id]
    if (trunk === undefined) continue
    for (const t of taps[id] ?? []) {
      const s = t.steps[0]
      const i = at(trunk, t)
      if (i === undefined || s.x2 === undefined || s.y2 === undefined) continue
      const on = span(trunk.id, i, 0)
      const off = span(t.id, -1, 0)
      const first = on === Use.Science && off === Use.Stock ? "trunk" : off === Use.Science && on === Use.Stock ? "tap" : undefined
      out.push({ x: s.x, y: s.y, dir: s.dir, x2: s.x2, y2: s.y2, first })
    }
  }
  return out
}
