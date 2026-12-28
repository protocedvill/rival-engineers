// P135 (user, in-session 2026-12-28: "Stuff like belts and such should be first in line to get iron"): a tap's splitter
// splits evenly whatever the plan, so science rows took the plates the mall's belt machines waited for, and the crew made
// belts by hand. Each tap splitter gives output priority to the side that leads to the mall or to a row that makes belts,
// everything up their supply chain included. Against power or the robots' own rows ("robots keep priority", the same day)
// the split stays even. Pure: no Factorio globals (T1: mall-first.test.ts).

import { tkey } from "../planner/grid"
import type { LayoutState, Route } from "../planner/layout"
import type { LogicalGraph } from "../planner/logical"
import type { RouteId } from "../shared/ids"
import { ROBOT_ITEMS } from "./priority-builds"

/** What a node's supply is for; where it is for several, the highest. */
export enum Use {
  Other = 0,
  /** Power and the robot network: never behind the mall. */
  Kept = 1,
  Mall = 2,
}

/** Stock rows that build the robot network. */
const ROBOT_ROWS = ROBOT_ITEMS.map((item) => `stock:${item}`)

/** The use of each node, `beltRows` being the roles of the stock rows that make belts, undergrounds and splitters. */
export function uses(g: LogicalGraph, beltRows: string[]): Record<string, Use> {
  const out: Record<string, Use> = {}
  const into: Record<string, string[]> = {}
  for (const id of g.edgeOrder) {
    const e = g.edges[id]
    if (e === undefined || e.kind === "power" || e.from === undefined) continue
    ;(into[e.to] ??= []).push(e.from)
  }
  const mall: string[] = []
  const kept: string[] = []
  for (const id of g.nodeOrder) {
    const n = g.nodes[id]
    if (n === undefined) continue
    out[id] = Use.Other
    if (n.role === "mall" || beltRows.indexOf(n.role) >= 0) mall.push(id)
    else if (n.kind === "power" || ROBOT_ROWS.indexOf(n.role) >= 0) kept.push(id)
  }
  const spread = (open: string[], use: Use): void => {
    for (let i = 0; i < open.length; i++) {
      if ((out[open[i]] ?? Use.Other) >= use) continue
      out[open[i]] = use
      for (const from of into[open[i]] ?? []) open.push(from)
    }
  }
  spread(mall, Use.Mall)
  spread(kept, Use.Kept)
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
  /** Another line merges in on this very splitter: its filter and priority are the merge's (B125). */
  merge?: boolean
}

/** Every tap splitter of the layout with the side that goes first. */
export function tapSplitters(layout: LayoutState, use: Record<string, Use>): TapSplitter[] {
  const taps: Record<string, Route[]> = {}
  for (const id of layout.routeOrder) {
    const r = layout.routes[id]
    if (r === undefined || r.fluid !== undefined || r.tapOf === undefined || r.steps[0]?.kind !== "splitter") continue
    ;(taps[r.tapOf] ??= []).push(r)
  }
  // Where on its trunk each tap leaves; undefined when its splitter does not stand on one of the trunk's own tiles.
  const at: Record<string, number | undefined> = {}
  const merges: Record<number, boolean> = {}
  for (const id of layout.routeOrder) {
    const r = layout.routes[id]
    if (r?.mergeSplitter !== undefined) for (const s of [r.mergeSplitter]) merges[tkey(s.x, s.y)] = merges[tkey(s.x2, s.y2)] = true
    if (r === undefined || taps[id] === undefined) continue
    const step: Record<number, number> = {}
    for (let i = r.steps.length - 1; i >= 0; i--) step[tkey(r.steps[i].x, r.steps[i].y)] = i
    for (const t of taps[id]) at[t.id] = step[tkey(t.steps[0].x, t.steps[0].y)]
  }
  const whole: Record<string, Use | false> = {}
  // The highest use a route serves past step `from`; undefined when it reaches a module the graph doesn't know.
  const span = (id: RouteId, from: number, depth: number): Use | undefined => {
    const r = layout.routes[id]
    let most = r === undefined || depth > 16 ? undefined : use[r.to.module]
    if (r === undefined || most === undefined) return undefined
    for (const t of taps[id] ?? []) {
      const i = at[t.id]
      if (i !== undefined && i <= from) continue
      const q = all(t.id, depth + 1)
      if (q === undefined) return undefined
      most = math.max(most, q)
    }
    return most
  }
  /** A whole route's use, worked out once. */
  const all = (id: RouteId, depth: number): Use | undefined => {
    const known = (whole[id] ??= span(id, -1, depth) ?? false)
    return known === false ? undefined : known
  }
  const out: TapSplitter[] = []
  for (const id of layout.routeOrder) {
    const trunk = layout.routes[id]
    if (trunk === undefined) continue
    for (const t of taps[id] ?? []) {
      const s = t.steps[0]
      const i = at[t.id]
      if (i === undefined || s.x2 === undefined || s.y2 === undefined) continue
      const on = span(trunk.id, i, 0)
      const off = all(t.id, 0)
      const first = on === Use.Mall && off === Use.Other ? "trunk" : off === Use.Mall && on === Use.Other ? "tap" : undefined
      out.push({ x: s.x, y: s.y, dir: s.dir, x2: s.x2, y2: s.y2, first, merge: merges[tkey(s.x, s.y)] || merges[tkey(s.x2, s.y2)] || undefined })
    }
  }
  return out
}
