// Pole network planner (SPEC §5.3 Power): connect every module that needs power to a module that makes it, with
// lines of small electric poles between them. Modules carry their own poles (M4a), so the network here joins pole
// *components*: poles within wire reach of each other are connected (the game links them on build), and a component
// is powered when it holds a generator's pole. Prim-style: repeatedly join the unpowered consumer component nearest to
// the powered set, by an A* over pole positions (hops up to the wire reach) on free tiles of the terrain and layout.
//
// Resumable and budgeted like the rest of the planner (§5.6): `stepPoles` does about `budget` work units. The result
// is a list of pole lines added to the LayoutState (`layout.poles`), so routes and later plans keep off them, and the
// build list stamps them. Pure: no Factorio globals.

import { moduleId, poleId, poleLineId } from "../shared/ids"
import type { ModuleId, PoleId, PoleLineId } from "../shared/ids"
import { ProtoFacts } from "../modules/facts"
import { claimPoleTile, poleClaimConflict, releasePoleTile } from "./claims"
import { FREE, keyX, keyY, ROCK, TerrainView, tkey, TREE, WATER } from "./grid"
import { bumpLayout, LayoutState, PlannedPole } from "./layout"
import { LayoutPolicy } from "./policy"
import { cache as registerCache } from "../cache-registry"

interface PoleNode {
  owner: string
  x: number
  y: number
  reach: number
}

/** B210: a built pole as the game has it. */
export interface BuiltPole {
  /** B532: the pole's prototype, for a standing pole the layout does not hold (any more). Absent in older plans. */
  name?: string
  net: number
  wires: number
  /**
   * B372: tile keys of the own pole ghosts this pole is already wired to (their wires count in `wires`). A planned pole
   * on such a ghost joins this pole without a new wire (`b368` seed 44444: a roboport's pole had all 5 slots wired to
   * ghosts of its own pole line; every plan saw it full and failed "every pole has all wire connections in use").
   */
  ghosts?: number[]
}

export interface PoleJob {
  /** Pole entity to place. */
  pole: string
  reach: number
  phase: "init" | "connect" | "done"
  /** Id prefix of the poles and lines this job adds. */
  prefix: string
  nodes: PoleNode[]
  parent: number[]
  /**
   * M7: per node, the other nodes within wire reach (`wireDegree`), kept by `addNode`. Was counted over every node at
   * each look: O(poles²) per owner when `startNext` picks the next module on a large base. Absent in saves from before.
   */
  degree?: number[]
  /**
   * B210: built poles by tile key (`tkey` of the pole's tile): their electric network and copper wires in the game. Set
   * from the plan request before the job starts; absent in tests and older saves (every pole estimated by reach).
   */
  built?: Record<number, BuiltPole>
  /** B210: the first node of each built electric network. */
  nets?: Record<number, number>
  /** B210: per node, its copper wires counted exactly (a built pole, plus the wires this job gives it), or -1. */
  wires?: number[]
  /** B520 (`standingJob`): tile keys of layout poles that count as not there, and the only owners to join. */
  absent?: Record<number, boolean>
  only?: Record<string, boolean>
  /** Component root → powered. */
  powered: Record<number, boolean>
  /** Owners (module ids) that still need joining, nearest first when picked. */
  pending: ModuleId[]
  current?: PoleSearch
  added: PoleId[]
  failures: Record<string, string>
  /** B469: owners left with part of their poles off the grid, and why (`poleFailure`); logged, no plan failure. */
  partial?: Record<string, string>
  /** Of `failures`, the owners whose pole search found no path (B597). */
  noPath?: Record<string, boolean>
  work: number
  /** Module ids that ended up powered (or were). */
  connected: ModuleId[]
}

interface PoleSearch {
  target: ModuleId
  /** Window margin around the endpoints; a failed search is retried with a wider one. */
  margin: number
  /** Target component poles. */
  goals: PoleNode[]
  gx1: number
  gy1: number
  gx2: number
  gy2: number
  x0: number
  y0: number
  w: number
  h: number
  g: Record<number, number>
  par: Record<number, number>
  closed: Record<number, boolean>
  hs: number[]
  hf: number[]
  from: Record<number, string>
  /** B206: a source pole's wire reach by tile: its first hop reaches no farther (a small pole under a medium line). */
  fromReach?: Record<number, number>
  /** M7: `poleCost` by window tile, for the search's life (each tile is a neighbour of every pole in wire reach). */
  tc?: Record<number, number>
  found?: number
  status: "running" | "found" | "failed"
  expansions: number
}

/** Neighbour offsets of a pole: every tile within wire reach, longest hops first (fewer poles). */
function offsets(reach: number): { dx: number; dy: number; d: number }[] {
  const out: { dx: number; dy: number; d: number }[] = []
  const r = math.floor(reach)
  for (let dx = -r; dx <= r; dx++) {
    for (let dy = -r; dy <= r; dy++) {
      const d2 = dx * dx + dy * dy
      // Hops shorter than 3 tiles never help (a 3-tile hop dominates them).
      if (d2 > reach * reach + 1e-9 || d2 < 9) continue
      out.push({ dx, dy, d: math.sqrt(d2) })
    }
  }
  out.sort((a, b) => (a.d !== b.d ? b.d - a.d : a.dx !== b.dx ? a.dx - b.dx : a.dy - b.dy))
  return out
}

const OFFSET_CACHE: Record<string, { dx: number; dy: number; d: number }[]> = registerCache("power.OFFSET_CACHE", {})
function offsetsFor(reach: number): { dx: number; dy: number; d: number }[] {
  const k = tostring(reach)
  let o = OFFSET_CACHE[k]
  if (o === undefined) {
    o = offsets(reach)
    OFFSET_CACHE[k] = o
  }
  return o
}

function find(job: PoleJob, i: number): number {
  let r = i
  while (job.parent[r] !== r) r = job.parent[r]
  // Path compression.
  let j = i
  while (job.parent[j] !== r) {
    const n = job.parent[j]
    job.parent[j] = r
    j = n
  }
  return r
}

function union(job: PoleJob, a: number, b: number): void {
  const ra = find(job, a)
  const rb = find(job, b)
  if (ra === rb) return
  const p = job.powered[ra] || job.powered[rb]
  job.parent[ra] = rb
  if (p) job.powered[rb] = true
}

/**
 * Perf: the job's nodes by `NODE_CELL`-tile cell, so `addNode` looks only at nodes near the new one (a large base's
 * pole init compared every pair: O(poles²) in one step). Never saved: rebuilt when its count is not the node count, and
 * `addNode` visits its candidates in index order, so its answers are exactly the full scan's.
 */
const NODE_CELL = 8
const nodeIndex = new WeakMap<PoleJob, { count: number; cells: Record<number, number[]> }>()

function nodeCells(job: PoleJob): { count: number; cells: Record<number, number[]> } {
  let idx = nodeIndex.get(job)
  if (idx === undefined || idx.count !== job.nodes.length) {
    idx = { count: 0, cells: {} }
    for (let j = 0; j < job.nodes.length; j++) indexNode(idx, job.nodes[j], j)
    nodeIndex.set(job, idx)
  }
  return idx
}

function indexNode(idx: { count: number; cells: Record<number, number[]> }, n: PoleNode, i: number): void {
  const k = tkey(math.floor(n.x / NODE_CELL), math.floor(n.y / NODE_CELL))
  let list = idx.cells[k]
  if (list === undefined) {
    list = []
    idx.cells[k] = list
  }
  list.push(i)
  idx.count = i + 1
}

/** Indices of the nodes before `i` that may lie within `n`'s wire reach (a wire's reach is at most `n.reach`), ascending. */
function nearNodes(idx: { count: number; cells: Record<number, number[]> }, n: PoleNode, i: number): number[] {
  const out: number[] = []
  const r = math.ceil(n.reach / NODE_CELL) + 1
  const cx = math.floor(n.x / NODE_CELL)
  const cy = math.floor(n.y / NODE_CELL)
  for (let dx = -r; dx <= r; dx++) {
    for (let dy = -r; dy <= r; dy++) {
      const list = idx.cells[tkey(cx + dx, cy + dy)]
      if (list === undefined) continue
      for (const j of list) if (j < i) out.push(j)
    }
  }
  out.sort((a, b) => a - b)
  return out
}

function addNode(job: PoleJob, n: PoleNode): number {
  if (job.degree === undefined || job.degree.length !== job.nodes.length) job.degree = degrees(job.nodes)
  const deg = job.degree
  const i = job.nodes.length
  // Perf: the candidates within reach, from the node index (before `n` joins it).
  const idx = nodeCells(job)
  const near = nearNodes(idx, n, i)
  job.nodes.push(n)
  indexNode(idx, n, i)
  job.parent.push(i)
  deg.push(0)
  // B210: two built poles in reach are wired only if the game put them on one electric network (m7-b208 seed 222: a
  // steel column's poles stood 5 tiles from the grid, an island, while the plan counted it powered). Not "same network,
  // whatever the distance": the network may hold together only through poles this plan evicts (B37; m7-b213: every
  // seed lost power after its first production plan). Between a built pole and one still to be built, the wire exists
  // only while the built pole has a free connection.
  const built = job.built !== undefined ? job.built[tkey(math.floor(n.x), math.floor(n.y))] : undefined
  if (job.built !== undefined) {
    job.wires ??= []
    job.nets ??= {}
    while (job.wires.length < i) job.wires.push(-1)
    job.wires.push(built !== undefined ? built.wires : -1)
    if (built !== undefined) job.nets[i] = built.net
  }
  const wires = job.wires
  for (const j of near) {
    if (!inWireReach(job.nodes[j], n)) continue
    if (wires !== undefined) {
      const wj = wires[j] ?? -1
      const both = built !== undefined && job.nets![j] !== undefined
      if (both && job.nets![j] !== built!.net) continue
      // Two built poles: their wires are already counted.
      let exact = both ? -1 : built !== undefined ? i : wj >= 0 ? j : -1
      // B372: a planned pole on a ghost the built pole is wired to: that wire is already counted.
      if (exact >= 0 && ghostWired(job, exact, exact === i ? job.nodes[j] : n)) exact = -1
      if (exact >= 0) {
        if (wires[exact] >= MAX_WIRE_CONNECTIONS) continue
        wires[exact]++
      }
    }
    union(job, i, j)
    deg[i]++
    deg[j]++
  }
  return i
}

/** B372: whether built pole `i` is already wired to an own ghost pole standing where `other` goes. */
function ghostWired(job: PoleJob, i: number, other: PoleNode): boolean {
  const me = job.nodes[i]
  const b = job.built?.[tkey(math.floor(me.x), math.floor(me.y))]
  if (b?.ghosts === undefined) return false
  return b.ghosts.indexOf(tkey(math.floor(other.x), math.floor(other.y))) >= 0
}

/** Factorio electric poles have five copper-wire connections. The API exposes wire reach but not this count. */
const MAX_WIRE_CONNECTIONS = 5

/**
 * Existing copper wires a pole can still take (geometric neighbour count, conservative). B206: an upper bound only. The
 * game skips redundant wires: a medium-pole assembler row's poles have 5 others within reach but 2-3 wires (engine
 * test "B206 finding"), so callers fall back to "full" poles when nothing else is left.
 */
function wireDegree(job: PoleJob, i: number): number {
  const exact = job.wires?.[i] ?? -1
  if (exact >= 0) return exact
  if (job.degree === undefined || job.degree.length !== job.nodes.length) job.degree = degrees(job.nodes)
  return job.degree[i]
}

/** Whether pole `i` can take no new wire: B210 exactly for a built pole; by the estimate only when `strict` (B206). */
function saturated(job: PoleJob, i: number, strict: boolean): boolean {
  if ((job.wires?.[i] ?? -1) >= 0) return wireDegree(job, i) >= MAX_WIRE_CONNECTIONS
  return strict && wireDegree(job, i) >= MAX_WIRE_CONNECTIONS
}

/** Each node's count of other nodes within wire reach (a job saved before `degree` existed). */
function degrees(nodes: PoleNode[]): number[] {
  const out: number[] = []
  for (let i = 0; i < nodes.length; i++) out.push(0)
  for (let i = 0; i < nodes.length; i++) {
    for (let j = 0; j < i; j++) {
      if (!inWireReach(nodes[i], nodes[j])) continue
      out[i]++
      out[j]++
    }
  }
  return out
}

function inWireReach(a: PoleNode, b: PoleNode): boolean {
  const dx = a.x - b.x
  const dy = a.y - b.y
  const r = math.min(a.reach, b.reach)
  return dx * dx + dy * dy <= r * r + 1e-9
}

function isPumpLine(line: string): boolean {
  return string.sub(line, 1, 5) === "pump:"
}

/** Every pole of the layout (module poles and planned line poles), with what owns it. */
function layoutPoles(layout: LayoutState, facts: ProtoFacts, dropped?: Record<number, boolean>): PoleNode[] {
  const out: PoleNode[] = []
  for (const m of layout.modules) {
    for (const e of m.def.entities) {
      const f = facts.entity(e.name)
      if (f?.type !== "electric-pole") continue
      const x = m.origin.x + e.x
      const y = m.origin.y + e.y
      if (dropped !== undefined && dropped[tkey(math.floor(x), math.floor(y))] === true) continue
      out.push({ owner: m.id, x, y, reach: f.wireReach ?? 7.5 })
    }
  }
  for (const p of layout.poles ?? []) {
    if (dropped !== undefined && dropped[tkey(p.x, p.y)] === true) continue
    // M7c.8: each pump pole is its own consumer: one pump's pole beside the network does not power a pump 300 tiles
    // down the same line (seed 11: the far pump of a 900-tile crude line stood unpowered).
    const owner = isPumpLine(p.line) ? p.id : p.line
    out.push({ owner, x: p.x + 0.5, y: p.y + 0.5, reach: facts.entity(p.name)?.wireReach ?? 7.5 })
  }
  return out
}

/** Modules that make electricity (a generator entity inside) and modules that need it (a power port). */
export function powerRoles(layout: LayoutState, facts: ProtoFacts): { sources: ModuleId[]; consumers: ModuleId[] } {
  const sources: ModuleId[] = []
  const consumers: ModuleId[] = []
  for (const m of layout.modules) {
    let gen = false
    for (const e of m.def.entities) if (facts.entity(e.name)?.type === "generator") gen = true
    let port = false
    for (const p of m.def.ports) if (p.kind === "power") port = true
    if (gen) sources.push(m.id)
    else if (port) consumers.push(m.id)
  }
  // M7b: fluid route pumps, each with a pole beside it (`pumpPoleLine`): joined like a module.
  for (const l of layout.poleLines ?? []) if (l.from === "pump") for (const id of l.poles) consumers.push(id as unknown as ModuleId)
  return { sources, consumers }
}

export function newPoleJob(prefix: string, pole: string, facts: ProtoFacts): PoleJob {
  return {
    pole,
    reach: facts.entity(pole)?.wireReach ?? 7.5,
    phase: "init",
    prefix,
    nodes: [],
    parent: [],
    degree: [],
    powered: {},
    pending: [],
    added: [],
    failures: {},
    work: 0,
    connected: [],
  }
}

function init(job: PoleJob, layout: LayoutState, facts: ProtoFacts, dropped?: Record<number, boolean>): number {
  const roles = powerRoles(layout, facts)
  const poles = layoutPoles(layout, facts, dropped ?? job.absent)
  // B39: one network. Only the first generator module (the first power plant) is powered; later ones join it like
  // consumers do, or a second plant stays an island that powers nothing.
  const main = roles.sources[0]
  for (const p of poles) {
    const i = addNode(job, p)
    if (p.owner === main) job.powered[find(job, i)] = true
  }
  // Without a generator there is nothing to connect to yet: a later plan (the steam block's) joins everything.
  if (roles.sources.length === 0) {
    job.phase = "done"
    return poles.length
  }
  job.pending = [...roles.sources.slice(1), ...roles.consumers]
  if (job.only !== undefined) job.pending = job.pending.filter((o) => job.only![o] === true)
  job.phase = "connect"
  return poles.length
}

function partlyPowered(job: PoleJob, owner: string): boolean {
  for (let i = 0; i < job.nodes.length; i++) if (job.nodes[i].owner === owner && job.powered[find(job, i)]) return true
  return false
}

/**
 * On the grid: a pole of the owner is, and (B421) no standing pole of it is on another network. `rx12` seed 2034469: three
 * poles of a copper mine reached the grid, the twelve that fed its eight good drills did not; one powered pole counted
 * for the whole mine, so every repair said "nothing missing" for 14 game-hours.
 */
function ownerPowered(job: PoleJob, owner: string): boolean {
  let some = false
  for (let i = 0; i < job.nodes.length; i++) {
    if (job.nodes[i].owner !== owner) continue
    if (job.powered[find(job, i)]) some = true
    else if ((job.wires?.[i] ?? -1) >= 0) return false
  }
  return some
}

/** An owner that could not be joined. B421: one with part of its poles on the grid is as it was, no reason to fail a plan. */
function poleFailure(job: PoleJob, owner: ModuleId, why: string, noPath = false): void {
  if (partlyPowered(job, owner)) {
    job.connected.push(owner)
    job.partial ??= {}
    job.partial[owner] = why
  } else {
    job.failures[owner] = why
    if (noPath) (job.noPath ??= {})[owner] = true
  }
}

function ownerHasPoles(job: PoleJob, owner: string): boolean {
  for (const n of job.nodes) if (n.owner === owner) return true
  return false
}

/** Free for a pole: buildable terrain (trees and rocks at a cost) and not used by the layout. Returns -1 if not. */
function poleCost(layout: LayoutState, terrain: TerrainView, policy: LayoutPolicy, x: number, y: number): number {
  const k = tkey(x, y)
  if (poleClaimConflict(layout, k) !== undefined) return -1
  const b = terrain.block(x, y)
  let c = 1
  if (b === TREE) {
    if (policy.obstacles.trees !== "clear") return -1
    c += policy.router.clearTree
  } else if (b === ROCK) {
    if (policy.obstacles.rocks !== "clear") return -1
    c += policy.router.clearRock + (terrain.clearCost?.(x, y) ?? 0)
  } else if (b === WATER && (terrain.clearCost?.(x, y) ?? 0) > 0) {
    c += terrain.clearCost!(x, y) // M7d (D83): landfill under the pole
  } else if (b !== FREE) return -1
  // Corridors are for belts; ore stays minable.
  if (layout.corridor[k]) c += 0.5
  if (terrain.ore(x, y) !== undefined) c += 0.25
  return c
}

/**
 * Window margins tried in turn (detours around lakes need room). The 240/480 steps are agent guesses (M7d.5,
 * 2026-11-07): a power block on the far side of a lake arm had no pole path at 112, and the search window, not the
 * ground, bounded it.
 */
const MARGINS = [16, 48, 112, 240, 480]

/** Picks the pending owner nearest the powered set and starts a search for it. */
function startNext(job: PoleJob, retry?: { owner: ModuleId; margin: number }): boolean {
  let best: { owner: ModuleId; d2: number; src: PoleNode } | undefined
  const keep: ModuleId[] = []
  for (const owner of retry !== undefined ? [retry.owner] : job.pending) {
    if (ownerPowered(job, owner)) {
      job.connected.push(owner)
      continue
    }
    if (!ownerHasPoles(job, owner)) {
      job.failures[owner] = "module has no pole"
      continue
    }
    keep.push(owner)
    // B206: saturated sources first are skipped; when every powered pole counts as full, the count is only an upper
    // bound (the game wires fewer, see `wireDegree`), so they are tried anyway.
    for (const strict of [true, false]) {
      if (!strict && best !== undefined) break
      for (let i = 0; i < job.nodes.length; i++) {
        const a = job.nodes[i]
        if (a.owner !== owner || job.powered[find(job, i)]) continue
        for (let j = 0; j < job.nodes.length; j++) {
          if (!job.powered[find(job, j)] || saturated(job, j, strict)) continue
          const b = job.nodes[j]
          const d2 = (a.x - b.x) * (a.x - b.x) + (a.y - b.y) * (a.y - b.y)
          if (best === undefined || d2 < best.d2 || (d2 === best.d2 && owner < best.owner)) best = { owner, d2, src: b }
        }
      }
    }
  }
  if (retry === undefined) job.pending = keep
  if (best === undefined) {
    // B210: every powered pole is a built pole with five wires: nothing can join these owners.
    let powered = false
    for (let j = 0; j < job.nodes.length && !powered; j++) if (job.powered[find(job, j)]) powered = true
    if (powered) {
      for (const owner of keep) poleFailure(job, owner, "every pole has all wire connections in use")
      if (retry === undefined) job.pending = []
    }
    return false
  }
  job.pending = job.pending.filter((o) => o !== best!.owner)
  // The target: every pole of the owner's component(s). B43: that includes line poles joined to it, e.g. a line to a
  // mine whose trunk line a plan evicted (B37): the mine's own pole may sit where no new pole can reach it.
  const roots: Record<number, boolean> = {}
  for (let i = 0; i < job.nodes.length; i++) if (job.nodes[i].owner === best.owner && !job.powered[find(job, i)]) roots[find(job, i)] = true
  const goals: PoleNode[] = []
  let gx1 = math.huge
  let gy1 = math.huge
  let gx2 = -math.huge
  let gy2 = -math.huge
  // A saturated pole cannot accept the new wire; choose another pole in the target component. B206: when every pole
  // counts as saturated, the count overstates (the game wires fewer): all of them are targets.
  for (const strict of [true, false]) {
    if (!strict && goals.length > 0) break
    for (let i = 0; i < job.nodes.length; i++) {
      const n = job.nodes[i]
      if (!roots[find(job, i)] || saturated(job, i, strict)) continue
      goals.push(n)
      gx1 = math.min(gx1, n.x)
      gy1 = math.min(gy1, n.y)
      gx2 = math.max(gx2, n.x)
      gy2 = math.max(gy2, n.y)
    }
  }
  if (goals.length === 0) {
    poleFailure(job, best.owner, "every pole has all wire connections in use")
    return false
  }
  const margin = retry?.margin ?? MARGINS[0]
  const x0 = math.floor(math.min(gx1, best.src.x) - margin)
  const y0 = math.floor(math.min(gy1, best.src.y) - margin)
  const x1 = math.ceil(math.max(gx2, best.src.x) + margin)
  const y1 = math.ceil(math.max(gy2, best.src.y) + margin)
  const s: PoleSearch = {
    target: moduleId(best.owner),
    margin,
    goals,
    gx1,
    gy1,
    gx2,
    gy2,
    x0,
    y0,
    w: x1 - x0 + 1,
    h: y1 - y0 + 1,
    g: {},
    par: {},
    closed: {},
    hs: [],
    hf: [],
    from: {},
    status: "running",
    expansions: 0,
  }
  // Sources: powered poles inside the window (they exist already: g = 0). B210: not a built pole with no free wire.
  for (let j = 0; j < job.nodes.length; j++) {
    if (!job.powered[find(job, j)] || saturated(job, j, false)) continue
    const n = job.nodes[j]
    const tx = math.floor(n.x)
    const ty = math.floor(n.y)
    if (tx < s.x0 || ty < s.y0 || tx >= s.x0 + s.w || ty >= s.y0 + s.h) continue
    const st = (ty - s.y0) * s.w + (tx - s.x0)
    if (s.g[st] !== undefined) continue
    s.g[st] = 0
    s.from[st] = n.owner
    s.fromReach ??= {}
    s.fromReach[st] = n.reach
    push(s, job, st, 0, tx, ty)
  }
  job.current = s
  return true
}

function hdist(s: PoleSearch, job: PoleJob, x: number, y: number): number {
  const cx = x + 0.5
  const cy = y + 0.5
  const dx = math.max(s.gx1 - cx, 0, cx - s.gx2)
  const dy = math.max(s.gy1 - cy, 0, cy - s.gy2)
  const d = math.sqrt(dx * dx + dy * dy)
  return math.max(0, d - job.reach) / job.reach
}

function push(s: PoleSearch, job: PoleJob, st: number, g: number, x: number, y: number): void {
  const f = g + hdist(s, job, x, y)
  const hs = s.hs
  const hf = s.hf
  let i = hs.length
  hs.push(st)
  hf.push(f)
  while (i > 0) {
    const p = math.floor((i - 1) / 2)
    if (hf[p] <= f) break
    hs[i] = hs[p]
    hf[i] = hf[p]
    i = p
  }
  hs[i] = st
  hf[i] = f
}

function pop(s: PoleSearch): number {
  const hs = s.hs
  const hf = s.hf
  const top = hs[0]
  const lastS = hs[hs.length - 1]
  const lastF = hf[hf.length - 1]
  hs.pop()
  hf.pop()
  const n = hs.length
  if (n > 0) {
    let i = 0
    for (;;) {
      const l = 2 * i + 1
      if (l >= n) break
      let c = l
      if (l + 1 < n && hf[l + 1] < hf[l]) c = l + 1
      if (hf[c] >= lastF) break
      hs[i] = hs[c]
      hf[i] = hf[c]
      i = c
    }
    hs[i] = lastS
    hf[i] = lastF
  }
  return top
}

function reachesGoal(s: PoleSearch, job: PoleJob, x: number, y: number): boolean {
  const cx = x + 0.5
  const cy = y + 0.5
  for (const gl of s.goals) {
    const r = math.min(gl.reach, job.reach)
    const dx = gl.x - cx
    const dy = gl.y - cy
    if (dx * dx + dy * dy <= r * r + 1e-9) return true
  }
  return false
}

function stepSearch(job: PoleJob, layout: LayoutState, terrain: TerrainView, policy: LayoutPolicy, budget: number): number {
  const s = job.current!
  const offs = offsetsFor(job.reach)
  const unit = 1 + offs.length / 40
  s.tc ??= {}
  const tc = s.tc
  let used = 0
  while (s.status === "running" && used < budget) {
    if (s.hs.length === 0) {
      s.status = "failed"
      break
    }
    const cur = pop(s)
    if (s.closed[cur]) continue
    s.closed[cur] = true
    s.expansions++
    used += unit
    const x = s.x0 + (cur % s.w)
    const y = s.y0 + math.floor(cur / s.w)
    // A new pole (not a source pole) that reaches the target ends the search.
    if (s.from[cur] === undefined && reachesGoal(s, job, x, y)) {
      s.found = cur
      s.status = "found"
      break
    }
    const g = s.g[cur]
    const srcReach = s.fromReach?.[cur]
    for (const o of srcReach !== undefined && srcReach < job.reach ? offsetsFor(srcReach) : offs) {
      const nx = x + o.dx
      const ny = y + o.dy
      if (nx < s.x0 || ny < s.y0 || nx >= s.x0 + s.w || ny >= s.y0 + s.h) continue
      const nst = (ny - s.y0) * s.w + (nx - s.x0)
      if (s.closed[nst]) continue
      let c = tc[nst]
      if (c === undefined) {
        c = poleCost(layout, terrain, policy, nx, ny)
        tc[nst] = c
      }
      if (c < 0) continue
      const ng = g + c
      const old = s.g[nst]
      if (old !== undefined && old <= ng) continue
      s.g[nst] = ng
      s.par[nst] = cur
      push(s, job, nst, ng, nx, ny)
    }
  }
  return used
}

/** Commits a found pole line to the layout and the job's union-find. */
function commitLine(job: PoleJob, layout: LayoutState): void {
  const s = job.current!
  const tiles: number[] = []
  let st = s.found!
  let from: string | undefined
  for (;;) {
    if (s.from[st] !== undefined) {
      from = s.from[st]
      break
    }
    tiles.push(st)
    st = s.par[st]
  }
  // B37: evicted lines leave gaps in the numbering; the next free id keeps line ids unique.
  const used: Record<string, boolean> = {}
  for (const l of layout.poleLines ?? []) used[l.id] = true
  for (const p of layout.evictedPoles ?? []) used[p.line] = true
  let n = layout.poleLines?.length ?? 0
  while (used[`${job.prefix}${n}`]) n++
  const lineId: PoleLineId = poleLineId(`${job.prefix}${n}`)
  layout.poles ??= []
  layout.poleLines ??= []
  const ids: PoleId[] = []
  for (let i = tiles.length - 1; i >= 0; i--) {
    const x = s.x0 + (tiles[i] % s.w)
    const y = s.y0 + math.floor(tiles[i] / s.w)
    const id = poleId(`${lineId}.${tiles.length - 1 - i}`)
    layout.poles.push({ id, name: job.pole, x, y, line: lineId })
    claimPoleTile(layout, tkey(x, y), lineId)
    ids.push(id)
    job.added.push(id)
    addNode(job, { owner: lineId, x: x + 0.5, y: y + 0.5, reach: job.reach })
  }
  layout.poleLines.push({ id: lineId, to: s.target, from: from ?? "?", poles: ids })
  bumpLayout(layout)
  job.connected.push(s.target)
}

/** Advances the job by about `budget` work units. Returns true when it has finished. */
export function stepPoles(job: PoleJob, layout: LayoutState, terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, budget: number): boolean {
  let used = 0
  while (used < budget && job.phase !== "done") {
    if (job.phase === "init") {
      used += init(job, layout, facts) / 4 + 1
      continue
    }
    if (job.current === undefined) {
      if (!startNext(job)) {
        job.phase = "done"
        break
      }
      used += 1
      continue
    }
    used += stepSearch(job, layout, terrain, policy, budget - used)
    const s = job.current
    if (s.status === "found") {
      commitLine(job, layout)
      job.current = undefined
    } else if (s.status === "failed") {
      job.current = undefined
      const i = MARGINS.indexOf(s.margin)
      if (i >= 0 && i + 1 < MARGINS.length) startNext(job, { owner: s.target, margin: MARGINS[i + 1] })
      else poleFailure(job, s.target, `no pole path (window margin ${s.margin})`, true)
    }
  }
  job.work += used
  return job.phase === "done"
}

/** Runs a pole job to completion (tests, tools). */
export function polesNow(layout: LayoutState, terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, prefix = "poles:", pole = "small-electric-pole"): PoleJob {
  const job = newPoleJob(prefix, pole, facts)
  while (!stepPoles(job, layout, terrain, facts, policy, 1000)) {
    // budgeted steps
  }
  return job
}

/**
 * Independent check: the pole components of a layout (module poles and line poles joined within wire reach), and the
 * modules not on the first generator module's network: consumers, and (B39) later generator modules.
 */
export function unpoweredModules(layout: LayoutState, facts: ProtoFacts, built?: Record<number, BuiltPole>): string[] {
  return unpoweredWith(layout, facts, undefined, built)
}

/** `unpoweredModules` as it would be if the poles on the listed tiles were gone (B63: simulate a removal). */
export function unpoweredWith(layout: LayoutState, facts: ProtoFacts, dropped: Record<number, boolean> | undefined, built?: Record<number, BuiltPole>): string[] {
  const job = newPoleJob("check:", "small-electric-pole", facts)
  // B210: with the built poles' networks, a module the game left off the grid counts as unpowered.
  job.built = built
  init(job, layout, facts, dropped)
  const out: string[] = []
  const roles = powerRoles(layout, facts)
  // B39: a generator module off the first plant's network counts too (an island powers nothing).
  for (const owner of [...roles.sources.slice(1), ...roles.consumers]) if (!ownerPowered(job, owner)) out.push(owner)
  return out
}

/**
 * B520 (`fk18rand` seed 7625436, 8.82 h): a growth took a pole line of seven whose other end was also reached, on paper,
 * through two modules far to the east that nobody had built yet. The old line was picked up and 22 modules, blue science
 * among them, stood dark for over an hour while every check found "nothing missing". After a plan has taken pole lines:
 * the pole job that joins, with standing poles only, each owner that has power now (`before`: the layout before the
 * plan) and would lose it; undefined when nobody does. `own`: tile keys of the poles this plan itself adds, which are
 * built before the old ones go.
 */
export function standingJob(before: LayoutState, layout: LayoutState, facts: ProtoFacts, built: Record<number, BuiltPole>, own: Record<number, boolean>, prefix: string, pole: string): PoleJob | undefined {
  const key = (p: PoleNode): number => tkey(math.floor(p.x), math.floor(p.y))
  const unbuilt: Record<number, boolean> = {}
  for (const p of layoutPoles(before, facts)) if (built[key(p)] === undefined) unbuilt[key(p)] = true
  const dark: Record<string, boolean> = {}
  for (const o of unpoweredWith(withStanding(before, facts, built), facts, unbuilt, built)) dark[o] = true
  const roles = powerRoles(before, facts)
  const lit: Record<string, boolean> = {}
  for (const o of [...roles.sources.slice(1), ...roles.consumers]) if (dark[o] !== true) lit[o] = true
  const absent: Record<number, boolean> = {}
  for (const p of layoutPoles(layout, facts)) if (built[key(p)] === undefined && own[key(p)] !== true) absent[key(p)] = true
  const only: Record<string, boolean> = {}
  let cut = false
  for (const o of unpoweredWith(layout, facts, absent, built)) {
    if (lit[o] !== true) continue
    only[o] = true
    cut = true
  }
  if (!cut) return undefined
  const job = newPoleJob(prefix, pole, facts)
  job.built = built
  job.absent = absent
  job.only = only
  return job
}

/**
 * B532 (`base24fix` seed 46464, 10.75-12.3 h): `layout` with the standing poles it does not hold: a line an earlier goal
 * evicted stands until that goal's new poles do (D71 b). Three goals took parts of one line within two minutes. For the
 * second, everyone behind the first one's part was dark on paper already, so nobody was kept lit; once all new poles
 * stood and the old ones went, the only way round ran through a module nobody had built, and half the factory hung on
 * 7 MW beside 52 idle for an hour and a half.
 */
function withStanding(layout: LayoutState, facts: ProtoFacts, built: Record<number, BuiltPole>): LayoutState {
  const held: Record<number, boolean> = {}
  for (const p of layoutPoles(layout, facts)) held[tkey(math.floor(p.x), math.floor(p.y))] = true
  const line = poleLineId("standing:")
  const poles = [...(layout.poles ?? [])]
  for (const [k, b] of pairs(built)) {
    if (held[k] === true || b.name === undefined) continue
    const at = { x: keyX(k), y: keyY(k) }
    poles.push({ id: poleId(`standing:${k}`), name: b.name, x: at.x, y: at.y, line })
  }
  return { ...layout, poles }
}

/**
 * A plan's pole step (`stepPoles`). B520: when the plan took pole lines, a second job then keeps whoever has power now on
 * it through poles that stand, or that this plan builds (`modules`: the plan's own). An owner it cannot join is left to
 * the plan's own lines, as before, and logged (`partial`).
 */
export function stepPlanPoles(plan: { poleJob?: PoleJob; layout: LayoutState }, modules: { id: string }[], terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, budget: number): boolean {
  const job = plan.poleJob!
  if (!stepPoles(job, plan.layout, terrain, facts, policy, budget)) return false
  if (job.only !== undefined) {
    for (const [owner, why] of pairs(job.failures)) (job.partial ??= {})[owner as string] = `through standing poles only: ${why as string}`
    job.failures = {}
    return true
  }
  const evicted = plan.layout.evictedPoles ?? []
  if (job.built === undefined || evicted.length === 0) return true
  for (const [,] of pairs(job.failures)) return true
  const mine: Record<string, boolean> = {}
  for (const m of modules) mine[m.id] = true
  const own: Record<number, boolean> = {}
  for (const m of plan.layout.modules) if (mine[m.id]) for (const e of m.def.entities) own[tkey(math.floor(m.origin.x + e.x), math.floor(m.origin.y + e.y))] = true
  for (const p of plan.layout.poles ?? []) if (job.added.indexOf(p.id) >= 0) own[tkey(p.x, p.y)] = true
  const was: LayoutState = { ...plan.layout, poles: [...(plan.layout.poles ?? []), ...evicted] }
  const again = standingJob(was, plan.layout, facts, job.built, own, job.prefix, job.pole)
  if (again === undefined) return true
  again.added = job.added
  again.partial = job.partial
  again.work = job.work
  plan.poleJob = again
  return false
}

/** The tile keys of the poles in `layout` that `before` does not have (`standingJob`'s `own`). */
export function addedPoleKeys(before: LayoutState, layout: LayoutState, facts: ProtoFacts): Record<number, boolean> {
  const had: Record<number, boolean> = {}
  for (const p of layoutPoles(before, facts)) had[tkey(math.floor(p.x), math.floor(p.y))] = true
  const out: Record<number, boolean> = {}
  for (const p of layoutPoles(layout, facts)) {
    const k = tkey(math.floor(p.x), math.floor(p.y))
    if (had[k] !== true) out[k] = true
  }
  return out
}

/** A pole that must survive a removal because it is the only path from a generator to something (B63). */
export interface KeptPole {
  /** Tile key of the pole. */
  key: number
  name: string
  /** Layout tile (integers, like LayoutState.poles). */
  x: number
  y: number
  /** The kept line it belongs to, when it is a line pole (a module's own pole has none and is re-homed). */
  line?: string
  /** A module this pole is the only power path for: the line it is re-homed into serves it. */
  forModule: string
}

/**
 * B63 (bridge rule): a pole is a bridge when removing it disconnects a module that was powered. `abandonParts` takes a
 * module's own poles and its lines' poles with it, and a line that merely *passes through* the abandoned ground can be
 * the only link for everything behind it (seed 3891760: 91 modules went dark on a 17-tile gap).
 * Returns the lines that may still be removed, and the poles that must be kept with the module each protects.
 */
export function keepBridges(layout: LayoutState, facts: ProtoFacts, dropLines: string[], dropModules: string[], standing?: (this: void, key: number) => boolean): { dropLines: string[]; keepPoles: KeptPole[]; unbuilt: string[] } {
  const none = { dropLines, keepPoles: [] as KeptPole[], unbuilt: [] as string[] }
  const lineDrop: Record<string, boolean> = {}
  for (const id of dropLines) lineDrop[id] = true
  const modDrop: Record<string, boolean> = {}
  for (const id of dropModules) modDrop[id] = true
  const roles = powerRoles(layout, facts)
  const isSource: Record<string, boolean> = {}
  for (const id of roles.sources) isSource[id as string] = true
  for (const id of dropModules) if (isSource[id] === true) return none
  // Only modules that stay matter: the ones being abandoned are meant to go dark.
  const orphans = (dropped: Record<number, boolean> | undefined): string[] => {
    const out: string[] = []
    for (const id of unpoweredWith(layout, facts, dropped)) if (modDrop[id] !== true) out.push(id)
    return out
  }
  if (orphans(undefined).length > 0) return none
  const cands: { key: number; name: string; x: number; y: number; line: string | undefined }[] = []
  for (const m of layout.modules) {
    if (modDrop[m.id] !== true) continue
    for (const e of m.def.entities) {
      if (facts.entity(e.name)?.type !== "electric-pole") continue
      const x = math.floor(m.origin.x + e.x)
      const y = math.floor(m.origin.y + e.y)
      cands.push({ key: tkey(x, y), name: e.name, x, y, line: undefined })
    }
  }
  for (const p of layout.poles ?? []) if (lineDrop[p.line] === true) cands.push({ key: tkey(p.x, p.y), name: p.name, x: p.x, y: p.y, line: p.line })
  if (cands.length === 0) return none
  const all: Record<number, boolean> = {}
  for (const c of cands) all[c.key] = true
  if (orphans(all).length === 0) return none
  // B229 (`b228b-fresh` seed 222, min 425): only a standing pole is a bridge. A goal that gave up its location mid-build
  // kept 4 poles it had never placed; the layout showed them, so the next power plan put 7 outposts behind them with no
  // poles of its own, and those outposts stayed a 95-pole island for 9 game-hours ("nothing missing").
  const stands = (key: number): boolean => standing === undefined || standing(key)
  const keep: KeptPole[] = []
  for (const c of cands) {
    if (!stands(c.key)) continue
    const without: Record<number, boolean> = {}
    for (const k in all) without[k as unknown as number] = true
    delete without[c.key]
    const lost = orphans(without)
    if (lost.length === 0) continue
    keep.push({ key: c.key, name: c.name, x: c.x, y: c.y, line: c.line, forModule: lost[0] })
  }
  const finalDrop: Record<number, boolean> = {}
  for (const k in all) finalDrop[k as unknown as number] = true
  for (const k of keep) delete finalDrop[k.key]
  // Two bridges that only work together: rather than risk a cut, keep every candidate.
  if (orphans(finalDrop).length > 0) {
    keep.length = 0
    for (const c of cands) if (stands(c.key)) keep.push({ key: c.key, name: c.name, x: c.x, y: c.y, line: c.line, forModule: roles.consumers[0] ?? roles.sources[0] })
  }
  const keptLines: Record<string, boolean> = {}
  for (const c of cands) if (c.line !== undefined && keep.some((k) => k.key === c.key)) keptLines[c.line] = true
  const out: string[] = []
  for (const id of dropLines) if (keptLines[id] !== true) out.push(id)
  // A kept line stays whole in the layout: its poles that do not stand go (B229).
  const unbuilt: string[] = []
  for (const p of layout.poles ?? []) if (keptLines[p.line] === true && !stands(tkey(p.x, p.y))) unbuilt.push(p.id)
  return { dropLines: out, keepPoles: keep, unbuilt }
}

/**
 * B63: a kept pole that belonged to an abandoned module is put back into the layout as its own one-pole line, re-homed
 * to the module it protects, so the graph still shows the path that survived.
 */
export function rehomeKeptPoles(layout: LayoutState, keep: KeptPole[]): void {
  let any = false
  for (const k of keep) {
    if (k.line !== undefined) continue
    // The id must keep the `poles:` prefix: `poleTag` marks a pole's `occ` as `x:<line>` in the same space as an
    // interaction claim (`x:<module>`), and `isPoleTag` tells them apart by the prefix. A line id without it decodes as
    // an interaction claim owned by a module that does not exist, so every later plan is rejected as
    // `invalid-layout-claims` (measured: a 4-tile leak looping the goal forever).
    const line = poleLineId(`poles:kept:${k.key}`)
    const id = poleId(`${line}.0`)
    layout.poles ??= []
    layout.poleLines ??= []
    layout.poles.push({ id, name: k.name, x: k.x, y: k.y, line })
    claimPoleTile(layout, tkey(k.x, k.y), line)
    layout.poleLines.push({ id: line, to: moduleId(k.forModule), from: "?", poles: [id] })
    any = true
  }
  if (any) bumpLayout(layout)
}

/** Removes the pole lines whose ids are listed (a plan rolled back), from the layout. */
export function removePoleLines(layout: LayoutState, lineIds: string[]): void {
  const drop: Record<string, boolean> = {}
  for (const id of lineIds) drop[id] = true
  let removed = 0
  const kept: PlannedPole[] = []
  for (const p of layout.poles ?? []) {
    if (drop[p.line]) {
      removed++
      releasePoleTile(layout, tkey(p.x, p.y), p.line)
    } else kept.push(p)
  }
  const oldLines = layout.poleLines?.length ?? 0
  layout.poles = kept
  layout.poleLines = (layout.poleLines ?? []).filter((l) => !drop[l.id])
  if (removed > 0 || (layout.poleLines?.length ?? 0) !== oldLines) bumpLayout(layout)
}

/** Removes single poles (by id) from the layout and from their lines; a line left without poles goes too (B229). */
export function removePoles(layout: LayoutState, ids: string[]): void {
  if (ids.length === 0) return
  const drop: Record<string, boolean> = {}
  for (const id of ids) drop[id] = true
  const kept: PlannedPole[] = []
  for (const p of layout.poles ?? []) {
    if (drop[p.id]) releasePoleTile(layout, tkey(p.x, p.y), p.line)
    else kept.push(p)
  }
  layout.poles = kept
  const lines: NonNullable<LayoutState["poleLines"]> = []
  for (const line of layout.poleLines ?? []) {
    const poles = line.poles.filter((id) => drop[id] !== true)
    if (poles.length > 0) lines.push({ ...line, poles })
  }
  layout.poleLines = lines
  bumpLayout(layout)
}

export function poleTileKeys(layout: LayoutState): number[] {
  const out: number[] = []
  for (const p of layout.poles ?? []) out.push(tkey(p.x, p.y))
  return out
}

