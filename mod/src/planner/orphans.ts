// B202 (`m7-b199` seed 44444, min 283-316): what a relocation's dropped graph nodes leave behind. Pure (T1).

import { routeId } from "../shared/ids"
import type { ConnectionId, RouteId } from "../shared/ids"
import { LayoutState, PortRef, Route, routesLand, fluidJoinIndex, mergeJoinIndex, renameRoute, rerootFluidOutput, rerootMerge, rerootTap, routeDangles, tapJoinIndex, tapTree } from "./layout"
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
 * B507 (`ad05randb` seed 1376111, 4.68 h): the connections of a removed producer whose belts another producer now feeds
 * (`rerootOutputs`: the belts stay, renamed). `lost`: the edges the producer had. The belts ran on, but the graph no
 * longer had a feed for those ports, so the design planned new ones into ports already in use: eight plans in a row
 * failed ("no merge target"). Each such belt gets its edge from the producer it now comes from; when that one already
 * has an edge to the port, the belt is added to it. Returns the edges made. Call it once the old edges are gone.
 */
export function adoptFeeds(g: LG.LogicalGraph, layout: LayoutState, lost: LG.LogicalEdge[], tick: number): LG.LogicalEdge[] {
  const made: LG.LogicalEdge[] = []
  for (const old of lost) {
    if (old.kind !== "belt" || old.toPort === undefined || g.nodes[old.to] === undefined) continue
    for (const rid of layout.routeOrder) {
      const r = layout.routes[rid]
      if (r === undefined || r.fluid !== undefined || r.item !== old.item || r.to.module !== old.to || r.to.port !== old.toPort) continue
      const from = r.from?.module
      if (from === undefined || from === old.from || g.nodes[from] === undefined) continue
      let has: LG.LogicalEdge | undefined
      for (const eid of g.edgeOrder) {
        const e = g.edges[eid]
        if (e.role === r.conn || (e.kind === "belt" && e.from === from && e.to === old.to && e.toPort === old.toPort)) has = e
      }
      if (has !== undefined) {
        if (has.to === old.to && has.physical.indexOf(rid) < 0) has.physical.push(rid)
        continue
      }
      made.push(LG.addEdge(g, {
        id: `e:${r.conn}`, role: r.conn, kind: "belt", item: old.item, from: from as LG.LogicalEdge["from"], fromPort: r.from!.port, to: old.to, toPort: old.toPort,
        plannedRate: old.plannedRate, headroomRate: old.headroomRate, physical: [rid], belt: r.belt, capacityRate: old.capacityRate, builtTick: tick,
      }))
    }
  }
  return made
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
 * Everything module `mid` hands on before it goes: the belts and pipes into it that others tap (`rerootInputs`), then
 * those out of it that its replacement joins (`rerootOutputs`). B584: D103's check of a cutover handed over the outputs only,
 * while the cutover itself (`relocate`) does both, so a complex whose water or crude line another consumer taps was never
 * replaced, with its larger replacement already standing beside it. Both call this now.
 */
export function handOver(layout: LayoutState, mid: string, heir?: string, tooSmall?: (this: void, joining: string[], ports: PortRef[]) => boolean): { renamed: Record<string, RouteId>; dangling: RouteId[] } {
  const before: Record<string, boolean> = {}
  for (const id of layout.routeOrder) if (routeDangles(layout, id)) before[id] = true
  const { renamed } = rerootInputs(layout, mid)
  const out = rerootOutputs(layout, mid, heir, tooSmall)
  // A line the first half renamed may be renamed again by the second: follow it to the name it has now.
  for (const [from, to] of pairs(renamed)) renamed[from as string] = out[to] ?? to
  for (const [from, to] of pairs(out)) renamed[from as string] = to
  // Whichever half cut the line a merge joined, the merge brings nothing any more.
  const dangling = layout.routeOrder.filter((id) => before[id] !== true && routeDangles(layout, id))
  return { renamed, dangling }
}

/**
 * B289 (`b288` seed 44444, min 885): before module `mid` is relocated, each belt out of it that a provider-group merge
 * joins (D76: a retiring mine's replacement merges into the belt the mine still feeds) is handed to the merge that joins
 * furthest upstream (`rerootMerge`): the replacement keeps feeding the consumer through the built tail, and only the
 * part before the join goes. Before this the merge went with the mine's belt (`abandonParts` takes the joins), the
 * consumers (red science's iron and the mall's) starved, and the mall had no plates to build their new feed for an hour.
 * `tooSmall` (B511): whether the producers joining one of its belts are together no feed for the ports it ends at: such a
 * belt is handed to nobody, and goes with the module.
 * Returns the re-rooted belts (old route → the merge now carrying it).
 */
export function rerootOutputs(layout: LayoutState, mid: string, heir?: string, tooSmall?: (this: void, joining: string[], ports: PortRef[]) => boolean): Record<string, RouteId> {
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
  // B435 (bf21 seed 3333, 5.82 h): a tap that splits off past the join its trunk is handed over at stays whole with it.
  // Handed over first, the tap was gone when its trunk's turn came; the merge joining the trunk was named for that tap's
  // port, so nothing took the trunk, and a copper smelter's feed was removed (8 plans in a row found no way back in).
  const stays: Record<string, boolean> = {}
  if (heir === undefined && tooSmall !== undefined) {
    for (const rid of outs) {
      const r = layout.routes[rid]
      if (r.tapOf !== undefined && layout.routes[r.tapOf]?.from?.module === mid) continue
      const net = beltNet(layout, mid, r, outs)
      if (net.joining.length > 0 && tooSmall(net.joining, net.ports)) for (const id of net.routes) stays[id] = true
    }
  }
  if (heir === undefined) {
    for (let i = outs.length - 1; i >= 0; i--) {
      const t = layout.routes[outs[i]]
      const trunk = t.tapOf !== undefined ? layout.routes[t.tapOf] : undefined
      if (trunk === undefined || trunk.from?.module !== mid) continue
      const join = stays[trunk.id] ? undefined : firstJoin(layout, mid, trunk, heir)
      if (stays[trunk.id] || (join !== undefined && tapJoinIndex(trunk, t) >= join.at)) stays[t.id] = true
    }
  }
  for (const rid of outs) {
    const r = layout.routes[rid]
    if (r === undefined || stays[rid]) continue
    const join = firstJoin(layout, mid, r, heir)
    if (join === undefined) continue
    if (r.fluid !== undefined) {
      rerootFluidOutput(layout, r, layout.routes[join.id])
      renamed[rid] = join.id
    } else if (join.tap !== undefined) swapNames(layout, r, layout.routes[join.id], layout.routes[join.tap], renamed)
    else if (rerootMerge(layout, rid, join.id) !== undefined) renamed[rid] = join.id
  }
  handOverTaps(layout, mid, renamed)
  return renamed
}

/** B511: `mid`'s belt `trunk` with its taps (of `outs`), the ports they end at, and the producers whose belts join any of them, directly or through another's. */
function beltNet(layout: LayoutState, mid: string, trunk: Route, outs: RouteId[]): { routes: RouteId[]; ports: PortRef[]; joining: string[] } {
  const routes: RouteId[] = []
  const ports: PortRef[] = []
  for (const id of outs) {
    let top: Route | undefined = layout.routes[id]
    for (let d = 0; d < 16 && top !== undefined && top.id !== trunk.id; d++) top = top.tapOf !== undefined ? layout.routes[top.tapOf] : undefined
    if (top === undefined || top.id !== trunk.id) continue
    routes.push(id)
    ports.push(layout.routes[id].to)
  }
  const joining: string[] = []
  const carries = [...routes]
  const seen: Record<string, boolean> = {}
  for (const id of carries) seen[id] = true
  for (let i = 0; i < carries.length; i++) {
    const r = layout.routes[carries[i]]
    for (const id of layout.routeOrder) {
      const m = layout.routes[id]
      if (m === undefined || seen[id] || m.fluid !== undefined || m.from === undefined || m.from.module === mid || mergeJoinIndex(r, m) < 0) continue
      seen[id] = true
      carries.push(id)
      if (joining.indexOf(m.from.module) < 0) joining.push(m.from.module)
    }
  }
  return { routes, ports, joining }
}

/**
 * The merge that joins `mid`'s belt or line `r` furthest upstream (`at`) and may take it over; `tap`: it is meant for the
 * port of this tap of `r`, so the two swap names (`swapNames`).
 */
function firstJoin(layout: LayoutState, mid: string, r: Route, heir: string | undefined): { id: RouteId; at: number; tap?: RouteId } | undefined {
  let best: { id: RouteId; at: number; tap?: RouteId } | undefined
  for (const id of layout.routeOrder) {
    const m = layout.routes[id]
    if (m === undefined || id === r.id || m.from === undefined || m.from.module === mid) continue
    if (heir !== undefined && m.from.module !== heir) continue
    const at = r.fluid !== undefined ? fluidJoinIndex(r, m) : mergeJoinIndex(r, m)
    if (at < 0 || (best !== undefined && at >= best.at)) continue
    let tap: RouteId | undefined
    if (r.fluid === undefined && (m.to.module !== r.to.module || m.to.port !== r.to.port)) {
      // D103 checked its replacement against the old rule: its own feed for each port.
      tap = heir === undefined ? tapPast(layout, mid, r, at, m) : undefined
      if (tap === undefined) continue
    }
    best = { id, at, tap }
  }
  return best
}

/** B430: the retired module's tap below trunk `r`, split off at step `at` or later, that ends at the port merge `m` is for. */
function tapPast(layout: LayoutState, mid: string, r: Route, at: number, m: Route): RouteId | undefined {
  for (const id of layout.routeOrder) {
    const t = layout.routes[id]
    if (t === undefined || t.fluid !== undefined || t.from?.module !== mid || t.to.module !== m.to.module || t.to.port !== m.to.port) continue
    let top: Route | undefined = t
    for (let d = 0; d < 16 && top !== undefined && top.tapOf !== r.id; d++) top = top.tapOf !== undefined ? layout.routes[top.tapOf] : undefined
    if (top !== undefined && top.tapOf === r.id && tapJoinIndex(r, top) >= at) return id
  }
  return undefined
}

/**
 * B430: merge `m` joins trunk `r` to reach the port of one of its taps, `t` (B313: it must not take the trunk's consumer
 * under its own name). It takes the trunk's tail over under a name for the trunk's port, and `t` becomes the connection
 * `m` was: every belt past the join stays, and each route still ends where its connection says.
 */
function swapNames(layout: LayoutState, r: Route, m: Route, t: Route, renamed: Record<string, RouteId>): void {
  const conn = m.conn
  const trunkConn = r.conn
  const trunkId = r.id
  m.to = { module: r.to.module, port: r.to.port }
  if (rerootMerge(layout, r.id, m.id) === undefined) {
    m.to = { module: t.to.module, port: t.to.port }
    return
  }
  renamed[trunkId] = m.id
  rename(layout, m, freeName(layout, providerOf(conn), trunkConn), renamed)
  t.from = { module: m.from!.module, port: m.from!.port }
  rename(layout, t, conn, renamed)
}

/** The provider role in a connection's name (`<provider role>=><consumer role>.<port>`), without `freeName`'s number. */
function providerOf(conn: string): string {
  const at = conn.indexOf("=>")
  const provider = at >= 0 ? conn.substring(0, at) : conn
  const [role] = string.match(provider, "^(.-)%+%d+$")
  return role ?? provider
}

/** A connection name for `provider` to the port `conn` is for that no route has yet (numbered if it must be). */
function freeName(layout: LayoutState, provider: string, conn: string): ConnectionId {
  const at = conn.indexOf("=>")
  const rest = at >= 0 ? conn.substring(at) : `=>${conn}`
  let name = `${provider}${rest}`
  for (let n = 2; layout.routes[routeId(`route:${name}`)] !== undefined; n++) name = `${provider}+${n}${rest}`
  return name as ConnectionId
}

/** Renames route `r`; `renamed` maps every earlier name to the present one. */
function rename(layout: LayoutState, r: Route, conn: ConnectionId, renamed: Record<string, RouteId>): void {
  const old = r.id
  const now = renameRoute(layout, old, conn)
  for (const [from, to] of pairs(renamed)) if (to === old) renamed[from as string] = now
  renamed[old] = now
}

/**
 * B430 (`pr17` seed 2034469, 12.41 h): the taps on a tail that `rerootMerge` handed over, and the taps below them, now
 * carry the merging provider's items, but still named the retired module `mid` as their source, so its removal took them:
 * nine ore taps went with a worn-out mine, a smelter fed 8/s by the healthy mine got nothing, and blue science stopped.
 * They become the merging provider's routes. Their connection and id are renamed too: a later module may take `mid`'s
 * role, and its connections would meet these routes under their own names. Adds the new names to `renamed`.
 */
function handOverTaps(layout: LayoutState, mid: string, renamed: Record<string, RouteId>): void {
  for (const rid of [...layout.routeOrder]) {
    const r = layout.routes[rid]
    if (r === undefined || r.fluid !== undefined || r.from?.module !== mid || r.tapOf === undefined) continue
    let root: Route | undefined = layout.routes[r.tapOf]
    for (let d = 0; d < 16 && root !== undefined && root.from?.module === mid; d++) root = root.tapOf !== undefined ? layout.routes[root.tapOf] : undefined
    if (root === undefined || root.from === undefined || root.from.module === mid) continue
    r.from = { module: root.from.module, port: root.from.port }
    rename(layout, r, freeName(layout, providerOf(root.conn), r.conn), renamed)
  }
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
