// P138 (user, in-session 2026-12-28: "maybe try and reduce the amount of pieces torn up in the first place"): a growth or
// a worn-out mine's move ripped every line touching the module, with everything tapped off it, and laid each again from
// end to end. The module's port had moved by 11 tiles at most in the 41 recorded moves replayed (B455). Here the lines
// ripped for the module's new ground go back where they stood; of a line whose end moved, or that has a piece on the new
// ground, only the stretch between the good pieces is laid again. What cannot be put back is left to the routing job, as
// before. Pure: no Factorio globals (T1: mod/unit/keep-lines.test.ts).

import type { RouteId } from "../shared/ids"
import { laneTag, portTag } from "./claim-tags"
import { routeClaimConflict } from "./claims"
import { ccw, cw, dirIndex, DX, DY, FOREIGN, keyX, keyY, TerrainView, tkey } from "./grid"
import { commitRoute, findModule, findPort, LayoutState, lineKey, PlacedModule, PortRef, portOutside, portTile, Route, RouteStep, spanConflicts } from "./layout"
import type { ProtoFacts } from "../modules/facts"
import type { LayoutPolicy } from "./policy"
import { RouteRequest, routeNow } from "./router"
import type { BeltTier } from "./capacity"
import { present } from "../shared/present"
import { moduleTunnelEnds, routeTunnelMaps, tunnelCuts } from "./tunnel-cuts"

/** Places tried to join the new stretch to the kept part, the one that changes the fewest pieces first. */
const JOIN_TRIES = 8

export interface KeptLines {
  /** Ripped routes that stand again, whole or with a stretch laid again. */
  kept: RouteId[]
  /** Of those, the ones with a stretch laid again. */
  relaid: RouteId[]
  /** Ripped routes the routing job must route. */
  left: RouteId[]
}

interface Heading {
  x: number
  y: number
  dir: number
}

interface Kept {
  route: Route
  relaid: boolean
  /** The tiles it no longer holds, or holds with another piece: nothing may hang on them. */
  dropped: number[]
}

/**
 * Puts the routes `ripped` (of `base`, taken out of `layout`) back around module `id`, which has its new shape in
 * `layout` already. `terrain` reads their old tiles as free. Undefined: the module's own undergrounds cut a kept tunnel
 * (B406), and `layout` is spent.
 */
export function keepLines(base: LayoutState, layout: LayoutState, terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, tier: BeltTier, id: string, ripped: RouteId[]): KeptLines | undefined {
  const out: KeptLines = { kept: [], relaid: [], left: [] }
  const m = findModule(layout, id)
  const was = findModule(base, id)
  if (m === undefined || was === undefined) return { ...out, left: [...ripped] }
  const inRip: Record<string, boolean> = {}
  for (const rid of ripped) inRip[rid] = true
  // The tiles of each route that stands again only with its kept pieces: a tap or join on another tile cannot stand.
  const gone: Record<number, boolean> = {}
  const settled: Record<string, boolean> = {}
  // Each line after the line it hangs on.
  const order: RouteId[] = []
  const visit = (rid: RouteId): void => {
    if (settled[rid]) return
    settled[rid] = true
    const r = base.routes[rid]
    if (r !== undefined) for (const main of present(r.tapOf, joinOwner(base, r))) if (inRip[main]) visit(main)
    order.push(rid)
  }
  for (const rid of ripped) visit(rid)
  const ends = moduleTunnelEnds(m.def)
  for (const rid of order) {
    const old = base.routes[rid]
    const next = old !== undefined ? keepOne(base, layout, terrain, policy, tierOf(old, tier, facts), m, was, old, gone, ripped) : undefined
    if (next === undefined) {
      out.left.push(rid)
      if (old !== undefined) for (const k of old.tiles) gone[k] = true
      continue
    }
    commitRoute(layout, next.route)
    if (ends.length > 0 && tunnelCuts(ends, m.origin, routeTunnelMaps(layout))[rid] !== undefined) return undefined
    out.kept.push(rid)
    if (next.relaid) out.relaid.push(rid)
    for (const k of next.dropped) gone[k] = true
  }
  return out
}

/** The growth's `tier` with the line's own pieces, and what its own underground belt spans (1: no undergrounds yet). */
function tierOf(old: Route, tier: BeltTier, facts: ProtoFacts): BeltTier {
  const max = tier.maxUnderground === 1 ? 1 : facts.entity(old.underground)?.maxUnderground ?? tier.maxUnderground
  return { ...tier, belt: old.belt, underground: old.underground, splitter: old.splitter, maxUnderground: max }
}

/** The route a line's far end joins (its merge), when that is not the line it taps. */
function joinOwner(base: LayoutState, r: Route): RouteId | undefined {
  const j = r.merge ?? r.mergeSplitter
  return j !== undefined ? base.routeOcc[tkey(j.x, j.y)] : r.joins
}

/** Whether tile `k`, which `r` stood on, can no longer hold it: the module took it or keeps it clear, or another force's entity stands there. */
function tileLost(base: LayoutState, layout: LayoutState, terrain: TerrainView, r: Route, own: Record<string, boolean>, k: number): boolean {
  if (layout.routeOcc[k] !== undefined) return true
  const x = keyX(k)
  const y = keyY(k)
  if ((terrain.belt?.(x, y) ?? terrain.block(x, y)) === FOREIGN) return true
  if (layout.occ[k] === base.occ[k] && layout.reserved[k] === base.reserved[k] && layout.mine?.[k] === base.mine?.[k]) return false
  return routeClaimConflict(layout, k, own, r.from?.module, r.to.module, false) !== undefined
}

/** The tiles of step `s` that its route owns. */
function stepTiles(s: RouteStep, tap: boolean): number[] {
  if (s.kind !== "splitter") return [tkey(s.x, s.y)]
  return tap ? [tkey(s.x2!, s.y2!)] : [tkey(s.x, s.y), tkey(s.x2!, s.y2!)]
}

function samePort(a: PlacedModule, b: PlacedModule, port: string): boolean {
  const pa = findPort(a, port)
  const pb = findPort(b, port)
  if (pa === undefined || pb === undefined) return false
  const oa = portOutside(a, pa)
  const ob = portOutside(b, pb)
  return oa.x === ob.x && oa.y === ob.y && pa.dir === pb.dir && pa.side === pb.side
}

function ownTags(r: Route): Record<string, boolean> {
  const own: Record<string, boolean> = {}
  const add = (p: PortRef | undefined): void => {
    if (p === undefined) return
    own[portTag(p.module, p.port)] = true
    own[laneTag(portTag(p.module, p.port))] = true
  }
  add(r.from)
  add(r.to)
  return own
}

function keepOne(base: LayoutState, layout: LayoutState, terrain: TerrainView, policy: LayoutPolicy, tier: BeltTier, m: PlacedModule, was: PlacedModule, old: Route, gone: Record<number, boolean>, ripped: RouteId[]): Kept | undefined {
  // A pipe line's pumps, their poles and its extent are the pipe router's to judge.
  if (old.fluid !== undefined || old.external === true || old.steps.length === 0) return undefined
  const tap = old.tapOf !== undefined
  const s0 = old.steps[0]
  if (tap && (layout.routes[old.tapOf!] === undefined || s0.kind !== "splitter" || gone[tkey(s0.x, s0.y)])) return undefined
  const join = old.merge ?? old.mergeSplitter
  if (join !== undefined && (gone[tkey(join.x, join.y)] || layout.routeOcc[tkey(join.x, join.y)] === undefined)) return undefined
  const own = ownTags(old)
  const n = old.steps.length
  let lo = n
  let hi = -1
  const mark = (i: number): void => {
    lo = math.min(lo, i)
    hi = math.max(hi, i)
  }
  const claimed: Record<number, boolean> = {}
  const lost: Record<number, boolean> = {}
  for (let i = 0; i < n; i++) {
    const s = old.steps[i]
    // A tap's or a merge splitter's first tile belongs to the line it joins.
    const joint = s.kind === "splitter" && ((i === 0 && tap) || (i === n - 1 && old.mergeSplitter !== undefined))
    for (const k of stepTiles(s, joint)) {
      claimed[k] = true
      if (!tileLost(base, layout, terrain, old, own, k)) continue
      mark(i)
      lost[k] = true
    }
  }
  // Tiles it holds beside its steps: a side-loaded port's blocker, an inner fork's open output (B590).
  for (const k of old.tiles) if (!claimed[k] && tileLost(base, layout, terrain, old, own, k)) return undefined
  for (const s of old.spans) if (spanConflicts(layout, s.line, s.span.a, s.span.b).length > 0) return undefined
  const startMoved = !tap && old.from !== undefined && old.from.module === m.id && !samePort(was, m, old.from.port)
  const endMoved = join === undefined && old.to.module === m.id && !samePort(was, m, old.to.port)
  if (hi < 0 && !startMoved && !endMoved) return { route: { ...old }, relaid: false, dropped: [] }
  if (startMoved && endMoved) return undefined
  return relay(base, layout, terrain, policy, tier, m, old, own, lo, hi, lost, startMoved, endMoved, ripped)
}

/** A stretch to try: laid from `start` (after kept piece `p`; -1: the module's port) to `goal`, before kept piece `at`. */
interface Stretch {
  p: number
  start: Heading
  at: number
  goal: RouteRequest["goal"]
  merge?: boolean
  cost: number
}

/** Lays the lost steps `lo..hi` of `old` again, and as many beside them as it takes to join the rest. */
function relay(base: LayoutState, layout: LayoutState, terrain: TerrainView, policy: LayoutPolicy, tier: BeltTier, m: PlacedModule, old: Route, own: Record<string, boolean>, lo: number, hi: number, lost: Record<number, boolean>, startMoved: boolean, endMoved: boolean, ripped: RouteId[]): Kept | undefined {
  const n = old.steps.length
  const tap = old.tapOf !== undefined
  // Pieces of the lines that hang on a step: dropping it means routing them again.
  const hangs: Record<number, number> = {}
  for (const rid of ripped) {
    const r = base.routes[rid]
    if (r === undefined || rid === old.id) continue
    const s = r.steps[0]
    const j = r.merge ?? r.mergeSplitter
    const at = r.tapOf === old.id && s?.kind === "splitter" ? tkey(s.x, s.y) : j !== undefined ? tkey(j.x, j.y) : undefined
    if (at !== undefined) hangs[at] = (hangs[at] ?? 0) + r.length
  }
  const hang = (i: number): number => hangs[tkey(old.steps[i].x, old.steps[i].y)] ?? 0
  const stretches: Stretch[] = []
  // A stretch may not start or arrive on ground that is gone: past a straight piece lies the next piece's tile.
  const open = (x: number, y: number): boolean => !lost[tkey(x, y)]
  if (endMoved) {
    const port = findPort(m, old.to.port)
    // A side-loaded port also needs its blocker belt moved.
    if (port === undefined || port.kind !== "belt-in" || port.side !== undefined) return undefined
    const t = portTile(m, port)
    let dropped = 0
    for (let p = n - 1; p >= 0; p--) {
      const start = p < lo ? after(old, p, tap) : undefined
      if (start !== undefined && open(start.x, start.y)) stretches.push({ p, start, at: n, goal: { x: t.x, y: t.y, dir: dirIndex(port.dir) }, cost: dropped + (n - 1 - p) + math.abs(start.x - t.x) + math.abs(start.y - t.y) })
      dropped += hang(p)
    }
  } else {
    const starts: { p: number; start: Heading }[] = []
    if (startMoved) {
      const port = findPort(m, old.from!.port)
      if (port === undefined || port.kind !== "belt-out") return undefined
      const o = portOutside(m, port)
      const start = { x: o.x, y: o.y, dir: dirIndex(port.dir) }
      const facing = joinsAt(old, start, hi + 1, hang)
      if (facing === -1) return undefined
      if (facing !== undefined) return splice(old, -1, facing, [], start.dir, tap)
      starts.push({ p: -1, start })
    } else {
      for (let p = lo - 1; p >= 0 && starts.length < JOIN_TRIES; p--) {
        const start = after(old, p, tap)
        if (start !== undefined && open(start.x, start.y)) starts.push({ p, start })
      }
    }
    for (const { p, start } of starts) {
      let dropped = 0
      let joins = 0
      for (let i = p + 1; i < n && (startMoved || joins < JOIN_TRIES); i++) {
        const s = old.steps[i]
        if (i > hi && (s.kind === "belt" || s.kind === "ug-in")) {
          joins++
          const cost = dropped + (i - p) + math.abs(start.x - s.x) + math.abs(start.y - s.y)
          const to = { x: s.x, y: s.y, dir: s.dir }
          if (open(s.x - DX[s.dir], s.y - DY[s.dir])) stretches.push({ p, start, at: i, goal: to, cost })
          // From the side the piece turns into a corner: not under a splitter or beside a join, nor an underground's end.
          if (s.kind === "belt" && hang(i) === 0) {
            for (const side of ["left", "right"] as const) {
              const d = side === "left" ? ccw(s.dir) : cw(s.dir)
              if (open(s.x + DX[d], s.y + DY[d])) stretches.push({ p, start, at: i, goal: { ...to, side }, merge: true, cost })
            }
          }
        }
        dropped += hang(i)
      }
    }
  }
  // Equal costs keep the line's own order.
  const ranked = stretches.map((g, i) => ({ g, i }))
  ranked.sort((a, b) => a.g.cost - b.g.cost || a.i - b.i)
  for (let t = 0; t < math.min(JOIN_TRIES, ranked.length); t++) {
    const g = ranked[t].g
    // The kept pieces stand while the stretch is searched, so it cannot run over them.
    const rest = splice(old, g.p, g.at, [], old.startDir, tap)
    if (rest === undefined) continue
    commitRoute(layout, rest.route)
    const req: RouteRequest = { id: `relay:${old.id}`, conn: old.conn, item: old.item, from: old.from, to: old.to, start: g.start, goal: g.goal, merge: g.merge, tier, own }
    const found = routeNow(layout, terrain, policy, req).route
    takeOut(layout, rest.route)
    if (found !== undefined) return splice(old, g.p, g.at, found.steps, startMoved ? g.start.dir : old.startDir, tap)
  }
  return undefined
}

/** The kept step (from `first` on) that stands where the moved port's belt goes: undefined none, -1 one it cannot feed. */
function joinsAt(old: Route, start: Heading, first: number, hang: (this: void, i: number) => number): number | undefined {
  for (let i = first; i < old.steps.length; i++) {
    const s = old.steps[i]
    if (s.x !== start.x || s.y !== start.y) continue
    if (s.dir === start.dir && (s.kind === "belt" || s.kind === "ug-in")) return i
    return s.kind === "belt" && hang(i) === 0 && s.dir !== (start.dir + 2) % 4 ? i : -1
  }
  return undefined
}

/** Where a new stretch goes on after step `i` of `r`, or undefined when none can. */
function after(r: Route, i: number, tap: boolean): Heading | undefined {
  const s = r.steps[i]
  if (s.kind === "splitter" && i === 0 && tap) return { x: s.x2! + DX[s.dir], y: s.y2! + DY[s.dir], dir: s.dir }
  if (s.kind !== "belt" && s.kind !== "ug-out") return undefined
  return { x: s.x + DX[s.dir], y: s.y + DY[s.dir], dir: s.dir }
}

/** Takes back a route just committed (nothing hangs on it yet; `ripRoute` would also take what taps its id). */
function takeOut(layout: LayoutState, r: Route): void {
  for (const k of r.tiles) if (layout.routeOcc[k] === r.id) delete layout.routeOcc[k]
  for (const s of r.spans) {
    const kept = (layout.spans[s.line] ?? []).filter((x) => x.route !== r.id)
    if (kept.length > 0) layout.spans[s.line] = kept
    else delete layout.spans[s.line]
  }
  delete layout.routes[r.id]
  const i = layout.routeOrder.indexOf(r.id)
  if (i >= 0) layout.routeOrder.splice(i, 1)
}

/** `old` with its pieces after `p` and before `s` replaced by `mid` (undefined: a splitter of its own is among them). */
function splice(old: Route, p: number, s: number, mid: RouteStep[], startDir: number | undefined, tap: boolean): Kept | undefined {
  const n = old.steps.length
  const dropped: number[] = []
  const isDropped: Record<number, boolean> = {}
  for (let i = p + 1; i < s; i++) {
    const st = old.steps[i]
    // An inner fork (B590) also holds the tile before its open output.
    if (st.kind === "splitter") return undefined
    for (const k of stepTiles(st, false)) {
      dropped.push(k)
      isDropped[k] = true
    }
  }
  const steps: RouteStep[] = [...old.steps.slice(0, p + 1), ...mid, ...old.steps.slice(s)]
  const tiles = old.tiles.filter((k) => !isDropped[k])
  for (const st of mid) tiles.push(tkey(st.x, st.y))
  const spans: Route["spans"] = []
  let length = 0
  for (let i = 0; i < steps.length; i++) {
    const st = steps[i]
    if (st.kind !== "splitter") length++
    const out = steps[i + 1]
    if (st.kind !== "ug-in" || out === undefined) continue
    const across = st.dir % 2 === 1
    spans.push({ line: lineKey(st.x, st.y, st.dir), span: { a: across ? math.min(st.x, out.x) : math.min(st.y, out.y), b: across ? math.max(st.x, out.x) : math.max(st.y, out.y), route: old.id } })
  }
  const holds: Record<number, boolean> = {}
  for (const k of tiles) holds[k] = true
  const tunnels = (old.tunnels ?? []).filter((t) => (holds[tkey(t.x - 1, t.y)] && holds[tkey(t.x + 1, t.y)]) || (holds[tkey(t.x, t.y - 1)] && holds[tkey(t.x, t.y + 1)]))
  const route: Route = { ...old, steps, tiles, spans, length, undergrounds: spans.length, startDir, cost: old.cost * (length / math.max(1, n)) }
  route.tunnels = tunnels.length > 0 ? tunnels : undefined
  return { route, relaid: true, dropped }
}
