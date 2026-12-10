// B202 (`m7-b199` seed 44444, min 283-316): what a relocation's dropped graph nodes leave behind. Pure (T1).

import type { RouteId } from "../shared/ids"
import { LayoutState, PortRef, routesLand, fluidJoinIndex, mergeJoinIndex, rerootFluidOutput, rerootMerge, rerootTap, routeDangles, tapJoinIndex, tapTree } from "./layout"
import { tkey } from "./grid"
import * as LG from "./logical"

/**
 * Removes every belt edge of the dropped nodes (`drop`; an alias goes with all its edges, not only the lost one),
 * then the routes still laid for a removed edge (`droppedRoles` plus those, by connection role; `gone`: routes already
 * abandoned) with what taps them, and every edge running over those routes. Seed 44444's alias n26 of a mine lost one
 * edge over a tap on a retired mine's belt; its healthy edge into a smelter went with the node but its route stayed,
 * `fixed` on the smelter's port, while the design planned the connection again: "no path, sealed" on every attempt.
 * Returns the routes to abandon and the consumers that lost an edge.
 */
export function dropOrphans(g: LG.LogicalGraph, layout: LayoutState, drop: string[], droppedRoles: string[], gone: Record<string, boolean>): { routes: RouteId[]; consumers: string[] } {
  const roles = [...droppedRoles]
  const consumers: string[] = []
  for (const d of drop) {
    for (const eid of [...g.edgeOrder]) {
      const e = g.edges[eid]
      if (e === undefined || e.kind !== "belt" || (e.from !== d && e.to !== d)) continue
      LG.removeEdge(g, eid)
      roles.push(e.role)
      if (e.to !== undefined && e.to !== d && consumers.indexOf(e.to) < 0) consumers.push(e.to)
    }
  }
  const orphans: RouteId[] = []
  for (const role of roles) for (const rid of layout.routeOrder) if (layout.routes[rid]?.conn === role && !gone[rid]) orphans.push(rid)
  if (orphans.length === 0) return { routes: [], consumers }
  const tree = tapTree(layout, orphans)
  const inTree: Record<string, boolean> = {}
  for (const rid of tree) inTree[rid] = true
  for (const eid of [...g.edgeOrder]) {
    const e = g.edges[eid]
    if (e.kind !== "belt" || !(e.physical ?? []).some((rid) => inTree[rid])) continue
    LG.removeEdge(g, eid)
    if (e.to !== undefined && consumers.indexOf(e.to) < 0) consumers.push(e.to)
  }
  return { routes: tree, consumers }
}

/**
 * B231 (`b230-fresh` seed 222, min 776): before module `mid` is relocated, each belt into it that other routes tap keeps
 * those taps. The tap that splits off furthest along takes over the trunk's first part (`rerootTap`: every built belt of
 * it stays, the splitter's trunk-side output is left dead); only the tail past that splitter goes, and every other tap
 * splits off the kept part. Before this the mall's copper trunk went whole with the mall, and with it the taps of six
 * healthy science rows, which starved for the rest of the run. Returns the re-rooted trunks (old route → the tap now
 * carrying it) and the merge routes left joining nothing (their join tile was on the tail).
 */
export function rerootInputs(layout: LayoutState, mid: string): { renamed: Record<string, RouteId>; dangling: RouteId[] } {
  const renamed: Record<string, RouteId> = {}
  const joined: RouteId[] = []
  for (const rid of [...layout.routeOrder]) {
    const r = layout.routes[rid]
    // B270: a fluid line into it keeps its taps too (seed 44444 min 778: a plastic row's gas trunk went with the row, and
    // with it every tap of the oil complex's gas: the blue chain stopped for 2.5 game-hours).
    if (r === undefined || r.to.module !== mid || r.from === undefined || r.from.module === mid) continue
    let best: RouteId | undefined
    let bestAt = -1
    for (const id of layout.routeOrder) {
      const t = layout.routes[id]
      if (t === undefined || t.tapOf !== rid || t.to.module === mid) continue
      const i = tapJoinIndex(r, t)
      if (i >= 0 && i > bestAt) {
        best = id
        bestAt = i
      }
    }
    if (best === undefined) continue
    const tiles: Record<number, boolean> = {}
    for (const k of r.tiles) tiles[k] = true
    // B231 (seed 3333 n1668): the tap taking over may itself join the trunk again (its second splitter on the next trunk
    // tile, the port's side of a splitter pair). That join is now part of its own head: it is no dangling merge.
    for (const id of layout.routeOrder) {
      const j = layout.routes[id]?.merge ?? layout.routes[id]?.mergeSplitter
      if (id !== best && j !== undefined && tiles[tkey(j.x, j.y)]) joined.push(id)
    }
    if (rerootTap(layout, rid, best, true) !== undefined) renamed[rid] = best
  }
  const dangling: RouteId[] = []
  for (const id of joined) if (layout.routes[id] !== undefined && routeDangles(layout, id) && dangling.indexOf(id) < 0) dangling.push(id)
  return { renamed, dangling }
}

/**
 * B289 (`b288` seed 44444, min 885): before module `mid` is relocated, each belt out of it that a provider-group merge
 * joins (D76: a retiring mine's replacement merges into the belt the mine still feeds) is handed to the merge that joins
 * furthest upstream (`rerootMerge`): the replacement keeps feeding the consumer through the built tail, and only the
 * part before the join goes. Before this the merge went with the mine's belt (`abandonParts` takes the joins), the
 * consumers (red science's iron and the mall's) starved, and the mall had no plates to build their new feed for an hour.
 * Returns the re-rooted belts (old route → the merge now carrying it).
 */
export function rerootOutputs(layout: LayoutState, mid: string, heir?: string): Record<string, RouteId> {
  const renamed: Record<string, RouteId> = {}
  // Taps first (deepest first): a merge may join a tap that splits off before the trunk's own join, and ripping the
  // trunk rips its taps.
  const depth: Record<string, number> = {}
  const outs: RouteId[] = []
  for (const rid of layout.routeOrder) {
    const r = layout.routes[rid]
    if (r === undefined || (r.fluid !== undefined && heir === undefined) || r.from?.module !== mid || r.to.module === mid) continue
    let d = 0
    for (let t = r.tapOf; t !== undefined && d < 16; t = layout.routes[t]?.tapOf) d++
    depth[rid] = d
    outs.push(rid)
  }
  outs.sort((a, b) => (depth[b] !== depth[a] ? depth[b] - depth[a] : a < b ? -1 : a > b ? 1 : 0))
  for (const rid of outs) {
    const r = layout.routes[rid]
    if (r === undefined) continue
    let best: RouteId | undefined
    let bestAt = math.huge
    for (const id of layout.routeOrder) {
      const m = layout.routes[id]
      if (m === undefined || id === rid || m.from === undefined || m.from.module === mid) continue
      if (heir !== undefined && m.from.module !== heir) continue
      const i = r.fluid !== undefined ? fluidJoinIndex(r, m) : mergeJoinIndex(r, m)
      if (i >= 0 && i < bestAt) {
        best = id
        bestAt = i
      }
    }
    if (best === undefined) continue
    if (r.fluid !== undefined) {
      rerootFluidOutput(layout, r, layout.routes[best])
      renamed[rid] = best
    } else if (rerootMerge(layout, rid, best) !== undefined) renamed[rid] = best
  }
  return renamed
}

/**
 * eff3 seed 11 (g100, 9.0 h): a goal that gives up its location drops the edges it was planning, but a connection it was
 * reworking still has the routes it had before, fixed on their ports. Per edge (`role`, target port): the routes of that
 * connection still in `layout` (a tap's parent first); kept when they land on the port, else returned as leftovers to
 * abandon with the edge. Pure (T1: mod/unit/orphans.test.ts).
 */
export function goalEdgeRoutes(
  layout: LayoutState,
  edges: { role: string; to?: string; toPort?: string; belt: boolean }[],
  lands: (this: void, rids: RouteId[], to: string, port: string) => boolean = (rids, to, port) => routesLand(layout, rids, { module: to, port } as PortRef),
): { keep: Record<string, RouteId[]>; leftover: RouteId[]; dropped: string[] } {
  const keep: Record<string, RouteId[]> = {}
  const leftover: RouteId[] = []
  for (const e of edges) {
    const rids: RouteId[] = []
    for (const rid of layout.routeOrder) {
      const r = layout.routes[rid]
      if (r === undefined || r.conn !== e.role) continue
      if (r.tapOf !== undefined && rids.indexOf(r.tapOf) < 0 && layout.routes[r.tapOf] !== undefined) rids.push(r.tapOf)
      rids.push(rid)
    }
    if (e.belt && e.to !== undefined && e.toPort !== undefined && rids.length > 0 && lands(rids, e.to, e.toPort)) {
      keep[e.role] = rids
      continue
    }
    for (const rid of rids) if (layout.routes[rid]?.conn === e.role && leftover.indexOf(rid) < 0) leftover.push(rid)
  }
  // Pre-soak review (DeepSeek V4.1 Flash): routes of different edges tap each other. The leftovers go with every tap below
  // them (`tapTree`), so a kept edge riding on any of those routes (a tap whose trunk's edge failed, or a parent pushed
  // above) is dropped too; repeat until no kept edge rides on the abandoned tree.
  const dropped: string[] = []
  for (const e of edges) if (keep[e.role] === undefined) dropped.push(e.role)
  let tree: RouteId[] = leftover.length > 0 ? tapTree(layout, leftover) : []
  for (let changed = true; changed && tree.length > 0; ) {
    changed = false
    const inTree: Record<string, boolean> = {}
    for (const rid of tree) inTree[rid] = true
    for (const e of edges) {
      const k = keep[e.role]
      if (k === undefined || !k.some((rid) => inTree[rid])) continue
      delete keep[e.role]
      dropped.push(e.role)
      const own = k.filter((rid) => layout.routes[rid]?.conn === e.role && !inTree[rid])
      if (own.length > 0) tree = tapTree(layout, [...tree, ...own])
      changed = true
    }
  }
  return { keep, leftover: tree, dropped }
}
