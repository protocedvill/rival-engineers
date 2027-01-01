// Pipe router (M7b, see the M7 report "plan for fluids"): one fluid from a `pipe-out` port to a `pipe-in` port.
// A* over (tile, heading) states, like the belt router, with three moves from (T, h) (the fluid arrives at T from T − h):
//   - a plain pipe at T, continuing to (T + d, d) for any d but back;
//   - a pipe-to-ground pair: entrance at T (its above-ground side faces back to T − h), exit at E = T + k·h
//     (2 ≤ k ≤ maxUnderground) facing on, continuing to (E + h, h);
//   - a pump at T, T + h (it starts a new fluid segment), continuing to (T + 2h, h).
// Two fluids must never touch. Underground ends and pumps connect only along their axis, so only a plain pipe can join
// a neighbour by accident: it may not stand next to a tile where another fluid box connects (`fluidNear`), except the
// route's own previous and next tiles. A 2.0 fluid segment longer than the pipeline extent carries nothing (CLAUDE.md,
// M7b.1): neither axis of the bounding rectangle between pumps can exceed `extent` tiles.
//
// M7 performance: the search is resumable (`newPipeSearch` / `stepPipeSearch`, plain data, so a plan job holding it can
// sit in `storage`) and runs under the planner's per-tick budget like the belt router; a single remote crude line used
// to search for seconds in one tick. Tile costs and underground checks are cached for the search's life. A coarse pass
// first runs over `cell`-tile cells split into their 4-connected traversable components (a tile a route can use at
// all: a placeable tile, or one an underground may pass under). Its graph has a path exactly when the tile graph has
// one, so a coarse search that runs out proves "no path" cheaply, and on a long line the tile search keeps to a
// corridor around the coarse path instead of flooding the open ground in front of a walled-in goal.
//
// Pure: no Factorio globals; terrain, claims and other fluids come in as callbacks (T1: mod/unit/pipe-router.test.ts).

import { DX, DY, keyX, keyY, opposite, tkey } from "./grid"
import { fluidExtent, fluidTile, unionFluidBounds } from "./fluids"
import type { FluidBounds } from "./fluids"
import { proveSealFromGoal, SealOutcome, SealProof } from "./route-seal"
import { cache as registerCache } from "../cache-registry"

/** M7 B120: weighted A* keeps remote oil routes bounded when many near-equivalent pipe layouts exist. */
const PIPE_HEURISTIC_WEIGHT = 4
/** M7c.8: how many of a node's ancestors a move checks for its tiles (`markHeld`); `found` checks whole paths. */
const PIPE_CROSS_DEPTH = 24
/** M7c.9: the share of the work budget the corridor search may use before the search drops the corridor (agent guess). */
const PIPE_CORRIDOR_SHARE = 0.5

/** What the search reads from the layout and terrain. Passed to every step, never stored (the search stays plain data). */
export interface PipeCallbacks {
  /** Cost of putting an entity on a tile (≥ the cheapest tile), or < 0 when it cannot go there. */
  cost: (this: void, x: number, y: number) => number
  /** Whether a pipe-to-ground span may pass under a tile running along `axis` (0 = N/S, 1 = E/W). */
  under: (this: void, x: number, y: number, axis: number) => boolean
  /** Whether another fluid box (another route's pipe, another port) connects into this tile. */
  fluidNear: (this: void, x: number, y: number) => boolean
  /**
   * B157: whether a pole can stand beside a pump at (x, y) facing `dir`. A pump without power carries nothing, so a
   * pump move whose pole spot is taken is not a move. Absent: do not check (one-shot tests and old callers).
   */
  pole?: (this: void, x: number, y: number, dir: number) => boolean
}

export interface PipeParams {
  /** First tile outside the `pipe-out` port, and the direction away from the machine. */
  start: { x: number; y: number; dir: number }
  /**
   * B120: start tiles instead of `start` (a tap: tiles beside a line of the same fluid, heading away from it; the first
   * pipe placed there joins the line).
   */
  /** M7c.8: `run` is the length of the existing segment a tap joins (the joined segment's tiles count toward its extent). */
  starts?: { x: number; y: number; dir: number; run?: number; bounds?: FluidBounds }[]
  /** Tile outside the `pipe-in` port, and the direction from it into the machine. */
  goal: { x: number; y: number; dir: number }
  /** Farthest a pipe-to-ground exit may be from its entrance (`max_underground_distance`). */
  maxUnderground: number
  /** Maximum axis of a fluid segment (`default_pipeline_extent`); a pump starts a new one. */
  extent: number
  /** New searches seed with world bounds. Older serialized searches can finish with their scalar runs. */
  geometry?: boolean
  startBounds?: FluidBounds
  goalBounds?: FluidBounds
  startRun?: number
  goalRun?: number
  /** The cheapest a tile can cost (keeps the heuristic honest). */
  minCost: number
  /** Extra cost of a pipe-to-ground pair, and of a pump (they are dearer items than a pipe). */
  ugCost: number
  pumpCost: number
  /** Work (expansions, plus the coarse pass's cell work) before giving up. */
  budget: number
  /** Coarse cell size in tiles (the router's `coarseCell`); 0 or absent: no coarse pass. */
  cell?: number
  /** Ends at least this far apart (Manhattan) keep to the coarse corridor (the router's `longRoute`); 0: never. */
  longRoute?: number
  /** Corridor half-width around the coarse path, in cells (the router's `corridorCells`; the ends get one more). */
  corridorCells?: number
}

export interface PipeRequest extends PipeParams, PipeCallbacks {
  /** Filled when routing fails, for planner diagnostics. */
  failure?: { expansions?: number; reason?: string }
}

export interface PipeStep {
  kind: "pipe" | "ug-in" | "ug-out" | "pump"
  x: number
  y: number
  /** Heading index 0..3 (N, E, S, W): the flow direction for pumps and underground ends. */
  dir: number
}

export interface PipeResult {
  steps: PipeStep[]
  cost: number
  /** All the search's work (tile expansions and coarse cell work). */
  expansions: number
}

/** Move into a node: a plain pipe on the parent's tile, an underground pair from it, a pump on it, or a start. */
const MV_START = 0
const MV_PIPE = 1
const MV_UG = 2
const MV_PUMP = 3

/** The coarse pass: A* over (cell, component) nodes. */
interface PipeCoarse {
  /** Per cell key: each of its tiles' component (row-major, -1 untraversable), filled when the cell is first reached. */
  comps: Record<number, number[]>
  g: Record<number, number>
  par: Record<number, number>
  closed: Record<number, boolean>
  hs: number[]
  hf: number[]
  hn?: number
  goal: number
  starts: number[]
}

export interface PipeSearch {
  p: PipeParams
  /** B485: the tile the search's own keys count from (`pipeKey`). Absent in searches saved before it. */
  ox?: number
  oy?: number
  status: "running" | "found" | "failed"
  /** Decided by (a code, not free text). */
  reason?: "search exhausted" | "budget exhausted" | `goal segment full (${string})`
  result?: PipeResult
  /** Work so far (counts against `p.budget`). */
  work: number
  /** Tile nodes, parallel arrays: position, heading, cost, tiles since the last pump, parent (-1: none), move. */
  nx: number[]
  ny: number[]
  nd: number[]
  ng: number[]
  nrun: number[]
  /** Sparse bounds by tile-search node. Access by node index only. */
  nBounds?: Record<number, FluidBounds>
  /** Non-dominated nodes per tile/heading and marks for superseded heap entries. */
  fronts?: Record<number, number[]>
  superseded?: Record<number, boolean>
  npar: number[]
  nmv: number[]
  /** Heap of node indices by f (`hn`: its size, `heapSize`). */
  hs: number[]
  hf: number[]
  hn?: number
  /** Best cost per (tile, heading) state. */
  best: Record<number, number>
  /**
   * B146: the shortest run (tiles since the segment's start) any node at a (tile, heading) state had. A node that is
   * dearer but has a shorter run is kept too: seed 11's g154 water line reached its goal only with runs over the extent,
   * because every path with a pump (cost +10) came to a state after a cheaper pump-free one and was dropped.
   */
  bestRun?: Record<number, number>
  /** Caches for the search's life (the layout does not change while it runs). */
  tc: Record<number, number>
  uc: Record<number, boolean>
  /** M7c.9: `crossable` per tile and axis (optional: searches stored before it have none). */
  xc?: Record<number, boolean>
  coarse?: PipeCoarse
  /** Cell keys the tile search keeps to (a long line after the coarse pass). */
  corridor?: Record<number, boolean>
  /** Corridor distances per coarse node, in cells of open ground (`stepDistances`), and the analysed cells they refer to. */
  cd?: Record<number, number>
  comps?: Record<number, number[]>
  /**
   * B409: what a coarse node's ground adds to a line crossing its cell, over the cheapest tile (trees, fillable water).
   * Optional: searches stored before it have none.
   */
  nodeExtra?: Record<number, number>
  /** The corridor distances' BFS queue and its next index, while it runs. */
  cdq?: number[]
  cdi?: number
  /** B409: the corridor distances' heap, by cost, while they run (`cdq` / `cdi`: searches stored before it). */
  cdh?: Heap
  /** The corridor search ran out and the tile search was run again without it. */
  widened?: boolean
  /** The corridor's cells, in tiles: the ground a long line was guided over (a failure's capture must hold it). */
  corridorBox?: { x: number; y: number; w: number; h: number }
  /** Where the corridor search stood when it was given up, for the failure message (`corridorNotes`). */
  corridorEnd?: string
  /** The first step has set up the coarse pass or the tile search. */
  started?: boolean
  /** B156: the goal-side flood proved the port sealed after the search failed (`provePipeSeal`). */
  sealed?: SealProof
  /** B364: the coarse pass found the ends unconnected: the nodes it reached and their cells (`proveStartEnclosed`). */
  coarseDead?: { closed: Record<number, boolean>; comps: Record<number, number[]> }
}

/** Perf: heap size beside the arrays (as router.ts `Heap`: `#` on a big table costs ~1 µs in Factorio's Lua). */
interface Heap {
  hs: number[]
  hf: number[]
  hn?: number
}

function heapSize(s: Heap): number {
  let n = s.hn
  if (n === undefined) {
    n = s.hs.length
    s.hn = n
  }
  return n
}

function heapPush(s: Heap, v: number, f: number): void {
  const hs = s.hs
  const hf = s.hf
  let i = heapSize(s)
  s.hn = i + 1
  while (i > 0) {
    const p = math.floor((i - 1) / 2)
    if (hf[p] <= f) break
    hs[i] = hs[p]
    hf[i] = hf[p]
    i = p
  }
  hs[i] = v
  hf[i] = f
}

function heapPop(s: Heap): number {
  const hs = s.hs
  const hf = s.hf
  const top = hs[0]
  const n = heapSize(s) - 1
  const lastS = hs[n]
  const lastF = hf[n]
  ;(hs as (number | undefined)[])[n] = undefined
  ;(hf as (number | undefined)[])[n] = undefined
  s.hn = n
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

function startsOf(p: PipeParams): { x: number; y: number; dir: number; run?: number; bounds?: FluidBounds }[] {
  return p.starts ?? [p.start]
}

/** Heuristic cost per tile: undergrounds cover up to `maxUnderground` tiles for two entities and their pair cost. */
function perTile(p: PipeParams): number {
  return math.min(p.minCost, (2 * p.minCost + p.ugCost) / (p.maxUnderground + 1))
}

/**
 * B485: Factorio's Lua places a number key by its leading 31 bits, and a tile key's round multiplier piles tiles onto the
 * same slots: 60 to 174 steps a lookup for this search's states, from 16,000 of them on. Within `NEAR` tiles of the goal
 * they are counted from it instead, from 2^30 up (never past 2^31): at most 1.8 steps in every table size tried. Farther
 * tiles keep the tile key plus a half, which no near key can equal. `parts`: keys per tile (headings, axes), `i` which.
 */
const NEAR = 7000
const NEAR_SPAN = 14143
const NEAR_BASE = 1073741824
export function pipeKey(s: Pick<PipeSearch, "ox" | "oy">, x: number, y: number, parts: number, i: number): number {
  if (s.ox === undefined || s.oy === undefined) return tkey(x, y) * parts + i
  const dx = x - s.ox + NEAR
  const dy = y - s.oy + NEAR
  if (dx >= 0 && dy >= 0 && dx < 2 * NEAR && dy < 2 * NEAR) return NEAR_BASE + (dx * NEAR_SPAN + dy) * parts + i
  return tkey(x, y) * parts + i + 0.5
}

function cachedCost(s: PipeSearch, cb: PipeCallbacks, x: number, y: number): number {
  const k = pipeKey(s, x, y, 1, 0)
  const c = s.tc[k]
  if (c !== undefined) return c
  const v = cb.cost(x, y)
  s.tc[k] = v
  return v
}

function cachedUnder(s: PipeSearch, cb: PipeCallbacks, x: number, y: number, axis: number): boolean {
  const k = pipeKey(s, x, y, 2, axis)
  const u = s.uc[k]
  if (u !== undefined) return u
  const v = cb.under(x, y, axis)
  s.uc[k] = v
  return v
}

/** A tile any route move can use: placeable, or passable under along either axis. */
function traversable(s: PipeSearch, cb: PipeCallbacks, x: number, y: number): boolean {
  if (cachedCost(s, cb, x, y) >= 0) return true
  return crossable(s, cb, x, y, 0) || crossable(s, cb, x, y, 1)
}

/**
 * M7c.9: whether a pipe-to-ground pair along `axis` (0 = N/S, 1 = E/W) can pass under the unplaceable tile x, y: its
 * run of unplaceable tiles on that axis is at most `maxUnderground - 1` long, every one may be passed under, and both
 * ends are placeable tiles. Every tile a real route uses qualifies, so the coarse graph still has a path whenever the
 * tile graph has one. Before, any tile an underground could pass under counted, so a band of belts wider than a span
 * (seed 11's base edge) read as open: the corridor ran into it and the tile search flooded the ground in front of it.
 */
function crossable(s: PipeSearch, cb: PipeCallbacks, x: number, y: number, axis: number): boolean {
  const k = pipeKey(s, x, y, 2, axis)
  const xc = (s.xc ??= {})
  const known = xc[k]
  if (known !== undefined) return known
  const dx = axis === 1 ? 1 : 0
  const dy = axis === 0 ? 1 : 0
  const max = s.p.maxUnderground - 1
  let run = 1
  let ok = cachedUnder(s, cb, x, y, axis)
  for (const sign of [-1, 1]) {
    let n = 1
    while (ok) {
      const tx = x + sign * dx * n
      const ty = y + sign * dy * n
      if (cachedCost(s, cb, tx, ty) >= 0) break
      run++
      if (run > max || !cachedUnder(s, cb, tx, ty, axis)) ok = false
      n++
    }
  }
  xc[k] = ok
  return ok
}

/** A plain pipe at (x, y) touches no other fluid except through its own previous and next tiles. */
function pipeClear(cb: PipeCallbacks, x: number, y: number, back: number, next: number): boolean {
  for (let d = 0; d < 4; d++) {
    const nx = x + DX[d]
    const ny = y + DY[d]
    const k = tkey(nx, ny)
    if (k === back || k === next) continue
    if (cb.fluidNear(nx, ny)) return false
  }
  return true
}

// ---------------------------------------------------------------------------------------------------------
// Cells: cell (cx, cy) holds the tiles goal + (cx·C .. cx·C + C − 1, cy·C .. cy·C + C − 1).

function cellSize(s: PipeSearch): number {
  return s.p.cell ?? 0
}

function cellKeyOf(s: PipeSearch, x: number, y: number): number {
  const C = cellSize(s)
  return tkey(math.floor((x - s.p.goal.x) / C), math.floor((y - s.p.goal.y) / C))
}

/** The components of a cell's traversable tiles (4-connected inside the cell). Returns the work it cost. */
function analyzeCell(s: PipeSearch, cb: PipeCallbacks, co: PipeCoarse, cx: number, cy: number): number {
  return analyzeCellInto(s, cb, co.comps, cx, cy)
}

function analyzeCellInto(s: PipeSearch, cb: PipeCallbacks, comps: Record<number, number[]>, cx: number, cy: number): number {
  const ck = tkey(cx, cy)
  if (comps[ck] !== undefined) return 0
  const C = cellSize(s)
  const x0 = s.p.goal.x + cx * C
  const y0 = s.p.goal.y + cy * C
  const comp: number[] = []
  for (let i = 0; i < C * C; i++) comp[i] = traversable(s, cb, x0 + (i % C), y0 + math.floor(i / C)) ? -2 : -1
  let n = 0
  // B409: a line puts a pipe-to-ground pair on every maxUnderground + 1 tiles, so this many of the cell's tiles are paid.
  const paid = (2 * C) / (s.p.maxUnderground + 1)
  const extras = (s.nodeExtra ??= {})
  for (let i = 0; i < C * C; i++) {
    if (comp[i] !== -2) continue
    comp[i] = n
    let inverse = 0
    let placeable = 0
    const stack = [i]
    while (stack.length > 0) {
      const t = stack.pop()!
      const tx = t % C
      const ty = math.floor(t / C)
      const cost = cachedCost(s, cb, x0 + tx, y0 + ty)
      if (cost >= 0) {
        inverse += 1 / math.max(cost, s.p.minCost)
        placeable++
      }
      if (tx > 0 && comp[t - 1] === -2) {
        comp[t - 1] = n
        stack.push(t - 1)
      }
      if (tx < C - 1 && comp[t + 1] === -2) {
        comp[t + 1] = n
        stack.push(t + 1)
      }
      if (ty > 0 && comp[t - C] === -2) {
        comp[t - C] = n
        stack.push(t - C)
      }
      if (ty < C - 1 && comp[t + C] === -2) {
        comp[t + C] = n
        stack.push(t + C)
      }
    }
    // The harmonic mean: a line picks its tiles, so a cell half open costs little more than an open one.
    if (placeable > 0) extras[ck * C * C + n] = paid * (placeable / inverse - s.p.minCost)
    n++
  }
  comps[ck] = comp
  // As the belt router's cell work: a cell's tiles cost an eighth of an expansion each.
  return (C * C) / 8
}

/** The coarse node of a tile (cell and component), or undefined when the tile is not traversable. */
function coarseNode(s: PipeSearch, co: { comps: Record<number, number[]> }, x: number, y: number): number | undefined {
  const C = cellSize(s)
  const cx = math.floor((x - s.p.goal.x) / C)
  const cy = math.floor((y - s.p.goal.y) / C)
  const cell = co.comps[tkey(cx, cy)]
  if (cell === undefined) return undefined
  const comp = cell[(y - s.p.goal.y - cy * C) * C + (x - s.p.goal.x - cx * C)]
  return comp < 0 ? undefined : tkey(cx, cy) * C * C + comp
}

function coarseH(s: PipeSearch, co: PipeCoarse, node: number): number {
  const C = cellSize(s)
  const ck = math.floor(node / (C * C))
  const gk = math.floor(co.goal / (C * C))
  const dx = math.abs(keyX(ck) - keyX(gk))
  const dy = math.abs(keyY(ck) - keyY(gk))
  return PIPE_HEURISTIC_WEIGHT * perTile(s.p) * C * (dx + dy)
}

/** Starts the coarse pass when there is a cell size (`s.coarse`); returns the work. Fails the search when no end is traversable. */
function newCoarse(s: PipeSearch, cb: PipeCallbacks): number {
  const C = cellSize(s)
  if (C <= 1) return 0
  const co: PipeCoarse = { comps: {}, g: {}, par: {}, closed: {}, hs: [], hf: [], goal: -1, starts: [] }
  const g = s.p.goal
  let work = analyzeCell(s, cb, co, 0, 0)
  const goal = coarseNode(s, co, g.x, g.y)
  if (goal !== undefined) {
    co.goal = goal
    for (const st of startsOf(s.p)) {
      const cx = math.floor((st.x - g.x) / C)
      const cy = math.floor((st.y - g.y) / C)
      work += analyzeCell(s, cb, co, cx, cy)
      const node = coarseNode(s, co, st.x, st.y)
      if (node === undefined || co.g[node] !== undefined) continue
      co.starts.push(node)
      co.g[node] = 0
      heapPush(co, node, coarseH(s, co, node))
    }
  }
  // An untraversable goal or no traversable start: the coarse search is empty and fails at once.
  s.coarse = co
  return work
}

/**
 * The coarse nodes joined to `node` (4-adjacent traversable tiles across a cell side), analysing the neighbour cells
 * (only those in `within`, when given) as needed; `work` is that analysis.
 */
function coarseNeighbours(s: PipeSearch, cb: PipeCallbacks, comps: Record<number, number[]>, node: number, within?: Record<number, boolean>): { nodes: number[]; work: number } {
  const C = cellSize(s)
  const ck = math.floor(node / (C * C))
  const comp = node % (C * C)
  const cx = keyX(ck)
  const cy = keyY(ck)
  const tiles = comps[ck]
  const nodes: number[] = []
  let work = 0
  for (let d = 0; d < 4; d++) {
    const ncx = cx + DX[d]
    const ncy = cy + DY[d]
    const nk = tkey(ncx, ncy)
    if (within !== undefined && within[nk] !== true) continue
    work += analyzeCellInto(s, cb, comps, ncx, ncy)
    const ntiles = comps[nk]
    const seen: Record<number, boolean> = {}
    for (let i = 0; i < C; i++) {
      // Edge tile i of this cell on side d, and the tile across it in the neighbour.
      const lx = d === 1 ? C - 1 : d === 3 ? 0 : i
      const ly = d === 2 ? C - 1 : d === 0 ? 0 : i
      if (tiles[ly * C + lx] !== comp) continue
      const nlx = d === 1 ? 0 : d === 3 ? C - 1 : i
      const nly = d === 2 ? 0 : d === 0 ? C - 1 : i
      const nc = ntiles[nly * C + nlx]
      if (nc < 0 || seen[nc]) continue
      seen[nc] = true
      nodes.push(nk * C * C + nc)
    }
  }
  return { nodes, work }
}

/**
 * The tile search's guide on a long line: each coarse node's distance to the goal inside the corridor, in cells of open
 * ground (a reverse Dijkstra over the coarse graph, `s.cdh` its heap), within `budget`. B409 (seeds 222 and 3333): it
 * counted cells whatever stood on them, so fillable water in the corridor (20 a tile) promised far less than it cost, and
 * the tile search flooded all the ground in front of it. Seeds the tile search when done.
 */
function stepDistances(s: PipeSearch, cb: PipeCallbacks, budget: number): number {
  const cd = s.cd!
  const heap = s.cdh!
  const cellCost = cellSize(s) * perTile(s.p)
  let used = 0
  while (used < budget && heapSize(heap) > 0) {
    const f = heap.hf[0]
    const cur = heapPop(heap)
    if (f > cd[cur]) continue
    const nb = coarseNeighbours(s, cb, s.comps!, cur, s.corridor)
    used += nb.work + 1
    for (const n of nb.nodes) {
      // A node's own ground counts (a tile in it still has to cross it); unweighted: it is a known cost, not a guess.
      const d = cd[cur] + 1 + (s.nodeExtra?.[n] ?? 0) / (cellCost * PIPE_HEURISTIC_WEIGHT)
      if (cd[n] !== undefined && cd[n] <= d) continue
      cd[n] = d
      heapPush(heap, n, d)
    }
  }
  if (heapSize(heap) === 0) {
    s.cdh = undefined
    seedTiles(s)
  }
  return used
}

/** Marks the corridor around the coarse path ending at `last`. */
function setCorridor(s: PipeSearch, co: PipeCoarse, last: number): void {
  const C = cellSize(s)
  const r = s.p.corridorCells ?? 1
  const corridor: Record<number, boolean> = {}
  const mark = (node: number, rad: number): void => {
    const ck = math.floor(node / (C * C))
    const cx = keyX(ck)
    const cy = keyY(ck)
    for (let dx = -rad; dx <= rad; dx++) for (let dy = -rad; dy <= rad; dy++) corridor[tkey(cx + dx, cy + dy)] = true
  }
  for (let n: number | undefined = last; n !== undefined; n = co.par[n]) mark(n, r)
  mark(co.goal, r + 1)
  for (const n of co.starts) mark(n, r + 1)
  s.corridor = corridor
  let x1 = math.huge
  let y1 = math.huge
  let x2 = -math.huge
  let y2 = -math.huge
  for (const [k] of pairs(corridor)) {
    x1 = math.min(x1, keyX(k))
    y1 = math.min(y1, keyY(k))
    x2 = math.max(x2, keyX(k))
    y2 = math.max(y2, keyY(k))
  }
  s.corridorBox = { x: s.p.goal.x + x1 * C, y: s.p.goal.y + y1 * C, w: (x2 - x1 + 1) * C, h: (y2 - y1 + 1) * C }
}

/**
 * `fx10` seed 222: a crude line round a lake failed "budget exhausted ... pass widened", and the nodes of the widened
 * search hid where the corridor had stopped leading on. The tile it came closest at (in corridor cells to the goal).
 */
function corridorNotes(s: PipeSearch): string {
  let near = math.huge
  let at = "-"
  let far = 0
  for (let i = 0; i < s.nx.length; i++) {
    const node = coarseNode(s, s as { comps: Record<number, number[]> }, s.nx[i], s.ny[i])
    const cells = node !== undefined ? s.cd?.[node] : undefined
    if (cells === undefined) continue
    if (cells > far) far = cells
    if (cells < near) {
      near = cells
      at = `${s.nx[i]},${s.ny[i]}`
    }
  }
  const b = s.corridorBox
  const box = b !== undefined ? ` over ${b.x},${b.y} ${b.w}x${b.h}` : ""
  return `corridor${box} ${heapSize(s) === 0 ? "ran out" : "used its share"} after ${s.nx.length} nodes, ${near === math.huge ? "-" : string.format("%d", math.floor(near))} of ${string.format("%d", math.floor(far))} cells left at ${at}`
}

/** Whether the ends are far enough apart for the tile search to keep to the corridor. */
function isLong(p: PipeParams): boolean {
  const long = p.longRoute ?? 0
  if (long <= 0) return false
  let near = math.huge
  for (const st of startsOf(p)) near = math.min(near, math.abs(st.x - p.goal.x) + math.abs(st.y - p.goal.y))
  return near >= long
}

/** Runs the coarse pass within `budget`; on its end, either fails the search (no path) or seeds the tile search. */
function stepCoarse(s: PipeSearch, cb: PipeCallbacks, budget: number): number {
  const co = s.coarse!
  const C = cellSize(s)
  let used = 0
  while (used < budget) {
    if (heapSize(co) === 0) {
      // The traversable tiles do not connect the ends: no move sequence can either.
      s.coarseDead = { closed: co.closed, comps: co.comps }
      s.coarse = undefined
      s.status = "failed"
      s.reason = "search exhausted"
      return used
    }
    const cur = heapPop(co)
    if (co.closed[cur]) continue
    co.closed[cur] = true
    used++
    if (cur === co.goal) {
      s.coarse = undefined
      if (!isLong(s.p)) {
        seedTiles(s)
        return used
      }
      setCorridor(s, co, cur)
      s.comps = co.comps
      s.cd = { [co.goal]: 0 }
      s.cdh = { hs: [co.goal], hf: [0], hn: 1 }
      return used
    }
    const nb = coarseNeighbours(s, cb, co.comps, cur)
    used += nb.work
    for (const n of nb.nodes) {
      if (co.closed[n]) continue
      const g = co.g[cur] + C * perTile(s.p) + (s.nodeExtra?.[n] ?? 0)
      if (co.g[n] !== undefined && co.g[n] <= g) continue
      co.g[n] = g
      co.par[n] = cur
      heapPush(co, n, g + coarseH(s, co, n))
    }
  }
  return used
}

// ---------------------------------------------------------------------------------------------------------
// The tile search.

/** Tiles to the goal: Manhattan, or on a long line at least the corridor distance (walls included) of the tile's cell. */
function tilesToGoal(s: PipeSearch, x: number, y: number, cells: number | undefined): number {
  const m = math.abs(x - s.p.goal.x) + math.abs(y - s.p.goal.y)
  return cells === undefined ? m : math.max(m, cellSize(s) * (cells - 1))
}

function containsBounds(outer: FluidBounds | undefined, inner: FluidBounds | undefined): boolean {
  return inner === undefined || (outer !== undefined && outer.minX <= inner.minX && outer.maxX >= inner.maxX &&
    outer.minY <= inner.minY && outer.maxY >= inner.maxY)
}

function visit(s: PipeSearch, x: number, y: number, d: number, g: number, run: number, par: number, mv: number, bounds?: FluidBounds): void {
  if (s.corridor !== undefined && s.corridor[cellKeyOf(s, x, y)] !== true) return
  let cells: number | undefined
  if (s.cd !== undefined) {
    // Inside the corridor, a tile whose component does not lead to the goal there is a dead end.
    const node = coarseNode(s, s as { comps: Record<number, number[]> }, x, y)
    cells = node !== undefined ? s.cd[node] : undefined
    if (cells === undefined) return
  }
  const key = pipeKey(s, x, y, 4, d)
  const i = s.nx.length
  if (s.fronts !== undefined && s.nBounds !== undefined && s.superseded !== undefined) {
    // A shorter extent alone does not dominate: both axes must leave at least as much room in every direction.
    const front = (s.fronts[key] ??= [])
    for (const other of front) if (s.ng[other] <= g && containsBounds(bounds, s.nBounds[other])) return
    let kept = 0
    for (const other of front) {
      if (g <= s.ng[other] && containsBounds(s.nBounds[other], bounds)) s.superseded[other] = true
      else front[kept++] = other
    }
    while (front.length > kept) front.pop()
    front.push(i)
    if (bounds !== undefined) s.nBounds[i] = bounds
  } else {
    const b = s.best[key]
    const bestRun = (s.bestRun ??= {})
    const br = bestRun[key]
    if (b !== undefined && b <= g && br !== undefined && br <= run) return
    if (b === undefined || g < b) s.best[key] = g
    if (br === undefined || run < br) bestRun[key] = run
  }
  s.nx[i] = x
  s.ny[i] = y
  s.nd[i] = d
  s.ng[i] = g
  s.nrun[i] = run
  s.npar[i] = par
  s.nmv[i] = mv
  heapPush(s, i, g + tilesToGoal(s, x, y, cells) * perTile(s.p) * PIPE_HEURISTIC_WEIGHT)
}

function seedTiles(s: PipeSearch): void {
  s.nx = []
  s.ny = []
  s.nd = []
  s.ng = []
  s.nrun = []
  s.npar = []
  s.nmv = []
  s.hs = []
  s.hn = 0
  s.hf = []
  s.best = {}
  s.bestRun = {}
  if (s.p.geometry === true) {
    s.nBounds = {}
    s.fronts = {}
    s.superseded = {}
  }
  for (const st of startsOf(s.p)) {
    const bounds = st.bounds ?? s.p.startBounds
    const run = s.p.geometry === true ? fluidExtent(bounds) : st.run ?? s.p.startRun ?? 0
    visit(s, st.x, st.y, st.dir, 0, run, -1, MV_START, bounds)
  }
}

/** The steps from the start to node `i` (each move placed something on or from its parent's tile). */
function stepsTo(s: PipeSearch, i: number): PipeStep[] {
  const rev: PipeStep[][] = []
  for (let n = i; n >= 0 && s.nmv[n] !== MV_START; n = s.npar[n]) {
    const p = s.npar[n]
    const px = s.nx[p]
    const py = s.ny[p]
    const mv = s.nmv[n]
    if (mv === MV_PIPE) rev.push([{ kind: "pipe", x: px, y: py, dir: s.nd[n] }])
    else if (mv === MV_PUMP) rev.push([{ kind: "pump", x: px, y: py, dir: s.nd[p] }])
    else {
      const d = s.nd[n]
      rev.push([
        { kind: "ug-in", x: px, y: py, dir: d },
        { kind: "ug-out", x: s.nx[n] - DX[d], y: s.ny[n] - DY[d], dir: d },
      ])
    }
  }
  const steps: PipeStep[] = []
  for (let k = rev.length - 1; k >= 0; k--) for (const st of rev[k]) steps.push(st)
  return steps
}

/** Accepts the path to node `i` plus `last`, unless it crosses itself (then the search goes on). */
function found(s: PipeSearch, i: number, last: PipeStep[], cost: number): boolean {
  const steps = stepsTo(s, i)
  for (const st of last) steps.push(st)
  if (crossesItself(steps)) return false
  s.status = "found"
  s.result = { steps, cost, expansions: s.work }
  return true
}

/**
 * M7c.8: a found path is checked for a tile it takes twice (seed 11 minute 780: a water route came back to the tile of
 * its own underground exit on another heading, and only one pipe-to-ground can stand there). The search state is
 * (tile, heading), so nothing else stops a path from crossing itself; such an arrival is skipped and the search goes on.
 * (Checking each expansion against its ancestors cost 4x on a flooding search.)
 */
/**
 * Whether a path uses a tile twice (any step's tiles, a pump's both), or two of its underground stretches overlap on one
 * line (B654: a crude line went under a column, turned round and came back under it; the game joins the nearest ends).
 */
function crossesItself(steps: PipeStep[]): boolean {
  const used: Record<number, boolean> = {}
  const spans: { axis: number; line: number; a: number; b: number }[] = []
  for (let i = 0; i < steps.length; i++) {
    const st = steps[i]
    if (st.kind === "ug-in") {
      const out = steps[i + 1]
      const axis = st.dir % 2
      const line = axis === 0 ? st.x : st.y
      const from = axis === 0 ? st.y : st.x
      const to = axis === 0 ? out.y : out.x
      const a = math.min(from, to)
      const b = math.max(from, to)
      for (const o of spans) if (o.axis === axis && o.line === line && o.a <= b && a <= o.b) return true
      spans.push({ axis, line, a, b })
    }
    const ks = [tkey(st.x, st.y)]
    if (st.kind === "pump") ks.push(tkey(st.x + DX[st.dir], st.y + DY[st.dir]))
    for (const k of ks) {
      if (used[k]) return true
      used[k] = true
    }
  }
  return false
}

/** Scratch marks for `markHeld` (not in `storage`: a stamp is only compared within one expansion). */
const pipeHeld: Record<number, number> = registerCache("pipe-router.pipeHeld", {})
let pipeHeldStamp = 0
/** B654: the recent underground stretches on the marked node's own line, along its heading (`markHeld`; scratch too). */
const heldSpans: { a: number; b: number }[] = registerCache("pipe-router.heldSpans", [])
let heldSpanCount = 0

/**
 * M7c.8: marks the tiles that hold a piece of the path to node `i` within its last `PIPE_CROSS_DEPTH` nodes (each node's
 * own tile, and the exit or pump tile one behind a node an underground or pump move made). Seed 11 minute 654 (g107):
 * a cheap path looped round to turn north under a wall through its own underground exit; it reached that (tile,
 * heading) first, so every path the search kept descended from the loop and each of its goal arrivals crossed itself,
 * and the search flooded its whole 200000-expansion budget (76 s of planner time in a game minute). Rejecting such a
 * move where it is made keeps the loop from owning the state; `found` still checks the whole path.
 */
function markHeld(s: PipeSearch, i: number): number {
  // M7 (seed 11 g51): marked once per expansion and looked up per move, as the belt router (`router.ts` `markHeld`).
  pipeHeldStamp++
  heldSpanCount = 0
  const axis = s.nd[i] % 2
  const line = axis === 0 ? s.nx[i] : s.ny[i]
  let n = i
  for (let depth = 0; depth < PIPE_CROSS_DEPTH && n >= 0; depth++) {
    const x = s.nx[n]
    const y = s.ny[n]
    pipeHeld[tkey(x, y)] = pipeHeldStamp
    const mv = s.nmv[n]
    if (mv === MV_UG || mv === MV_PUMP) pipeHeld[tkey(x - DX[s.nd[n]], y - DY[s.nd[n]])] = pipeHeldStamp
    if (mv === MV_START) break
    if (mv === MV_UG && s.nd[n] % 2 === axis && (axis === 0 ? x : y) === line) {
      const p = s.npar[n]
      const from = axis === 0 ? s.ny[p] : s.nx[p]
      const to = axis === 0 ? y - DY[s.nd[n]] : x - DX[s.nd[n]]
      heldSpans[heldSpanCount] = { a: math.min(from, to), b: math.max(from, to) }
      heldSpanCount++
    }
    n = s.npar[n]
  }
  return pipeHeldStamp
}

/** B654: whether a stretch between `from` and `to` on the marked node's line overlaps one the route already has there. */
function overlapsHeld(from: number, to: number): boolean {
  const a = math.min(from, to)
  const b = math.max(from, to)
  for (let i = 0; i < heldSpanCount; i++) if (heldSpans[i].a <= b && a <= heldSpans[i].b) return true
  return false
}

/** Expands node `i`. */
function expand(s: PipeSearch, cb: PipeCallbacks, i: number): void {
  const p = s.p
  const goal = p.goal
  const x = s.nx[i]
  const y = s.ny[i]
  const d0 = s.nd[i]
  const g0 = s.ng[i]
  const run = s.nrun[i]
  const geometry = p.geometry === true
  const withPipe = geometry ? unionFluidBounds(s.nBounds?.[i], fluidTile(x, y)) : undefined
  const pipeRun = geometry ? fluidExtent(withPipe) : run + 1
  const goalExtent = (box: FluidBounds | undefined, count: number): number =>
    geometry ? fluidExtent(unionFluidBounds(box, p.goalBounds)) : count + (p.goalRun ?? 0)
  const back = tkey(x - DX[d0], y - DY[d0])
  const c = cachedCost(s, cb, x, y)
  if (c < 0) return
  const held = markHeld(s, i)
  const heldBy = (k: number): boolean => pipeHeld[k] === held
  // This node's piece goes on its own tile: not on one the path already took.
  // Arrived: a plain pipe on the goal tile joins the port.
  if (x === goal.x && y === goal.y && goalExtent(withPipe, pipeRun) <= p.extent && pipeClear(cb, x, y, back, tkey(x + DX[goal.dir], y + DY[goal.dir]))) {
    if (found(s, i, [{ kind: "pipe", x, y, dir: d0 }], g0 + c)) return
  }
  // B362 (d99r44 seed 44444): arrived through a pump whose output end is the goal tile. A pump belongs to no fluid
  // segment (engine test "B362 finding"), so a joined stretch already at the extent gains nothing: the pump on this
  // tile and the goal tile pushes into the joined pipe. A plain arrival there was refused ("goal segment full").
  // Only when a plain arrival from here would pass the extent: a plain pipe is the cheaper, simpler end.
  if (run > 0 && d0 === goal.dir && x + DX[d0] === goal.x && y + DY[d0] === goal.y &&
      goalExtent(unionFluidBounds(withPipe, fluidTile(goal.x, goal.y)), pipeRun + 1) > p.extent &&
      (!geometry || fluidExtent(p.goalBounds) <= p.extent)) {
    const cg = cachedCost(s, cb, goal.x, goal.y)
    if (cg >= 0 && !heldBy(tkey(goal.x, goal.y)) && (cb.pole === undefined || cb.pole(goal.x, goal.y, d0))) {
      if (found(s, i, [{ kind: "pump", x, y, dir: d0 }], g0 + c + cg + p.pumpCost)) return
    }
  }
  // A plain pipe here, turning any way but back.
  if (pipeRun <= p.extent) {
    for (let d = 0; d < 4; d++) {
      if (d === opposite(d0)) continue
      const nx = x + DX[d]
      const ny = y + DY[d]
      if (cb.fluidNear(nx, ny) || !pipeClear(cb, x, y, back, tkey(nx, ny)) || heldBy(tkey(nx, ny))) continue
      visit(s, nx, ny, d, g0 + c, pipeRun, i, MV_PIPE, withPipe)
    }
  }
  // A pipe-to-ground pair along the heading.
  const axis = d0 % 2
  for (let k = 2; k <= p.maxUnderground; k++) {
    const ex = x + DX[d0] * k
    const ey = y + DY[d0] * k
    if (!cachedUnder(s, cb, ex - DX[d0], ey - DY[d0], axis)) break
    const withExit = geometry ? unionFluidBounds(withPipe, fluidTile(ex, ey)) : undefined
    const ugRun = geometry ? fluidExtent(withExit) : run + k + 1
    if (ugRun > p.extent) break
    const ce = cachedCost(s, cb, ex, ey)
    if (ce < 0) continue
    // B654: not over another underground stretch of this route (a longer one would overlap it too).
    if (heldSpanCount > 0 && overlapsHeld(axis === 0 ? y : x, axis === 0 ? ey : ex)) break
    const g = g0 + c + ce + p.ugCost
    // The exit on the goal tile, facing into the port, arrives too.
    if (ex === goal.x && ey === goal.y && d0 === goal.dir && goalExtent(withExit, ugRun) <= p.extent) {
      if (
        found(s, i, [
          { kind: "ug-in", x, y, dir: d0 },
          { kind: "ug-out", x: ex, y: ey, dir: d0 },
        ], g)
      )
        return
    }
    if (heldBy(tkey(ex, ey)) || heldBy(tkey(ex + DX[d0], ey + DY[d0]))) continue
    // B217: the tile after the exit takes the next piece, like a plain pipe's next tile: never another fluid's tile
    // (seed 11 g62: an exit, then a pipe on a steam engine's connection, joined the water route to the steam).
    if (cb.fluidNear(ex + DX[d0], ey + DY[d0])) continue
    visit(s, ex + DX[d0], ey + DY[d0], d0, g, ugRun, i, MV_UG, withExit)
  }
  // A pump along the heading: a new segment starts behind it.
  const px = x + DX[d0]
  const py = y + DY[d0]
  if (run > 0) {
    const cp = cachedCost(s, cb, px, py)
    if (cp >= 0 && !heldBy(tkey(px, py)) && !heldBy(tkey(px + DX[d0], py + DY[d0])) && !cb.fluidNear(px + DX[d0], py + DY[d0]) && (cb.pole === undefined || cb.pole(px, py, d0))) {
      visit(s, px + DX[d0], py + DY[d0], d0, g0 + c + cp + p.pumpCost, 0, i, MV_PUMP)
    }
  }
}

/** A new pipe search; step it with `stepPipeSearch`. */
export function newPipeSearch(p: PipeParams): PipeSearch {
  return { p, ox: p.goal.x, oy: p.goal.y, status: "running", work: 0, nx: [], ny: [], nd: [], ng: [], nrun: [], npar: [], nmv: [], hs: [], hf: [], best: {}, bestRun: {}, tc: {}, uc: {} }
}

/** Advances the search by about `budget` work units; returns the work done. */
export function stepPipeSearch(s: PipeSearch, cb: PipeCallbacks, budget: number): number {
  let used = 0
  if (s.status !== "running") return 0
  if (!s.started) {
    s.started = true
    // B356 (b355r seed 3333 g368): the goal's own segment (a joined line's) already held the whole pump-free extent, so
    // every arrival was refused ("run 48+312/312") and the search spent its 400000 expansions. No arrival can fit: fail now.
    // B362: unless a pump can arrive (its tiles: the one before the goal and the goal, a pole beside it).
    const g = s.p.goal
    const bx = g.x - DX[g.dir]
    const by = g.y - DY[g.dir]
    const pumpIn = cb.cost(bx, by) >= 0 && cb.cost(g.x, g.y) >= 0 && (cb.pole === undefined || cb.pole(g.x, g.y, g.dir))
    const goalRun = s.p.geometry === true ? fluidExtent(s.p.goalBounds) : s.p.goalRun ?? 0
    const arrival = s.p.geometry === true ? fluidExtent(unionFluidBounds(s.p.goalBounds, fluidTile(g.x, g.y))) : goalRun + 1
    if (goalRun > s.p.extent || (arrival > s.p.extent && !pumpIn)) {
      s.status = "failed"
      s.reason = `goal segment full (${goalRun}/${s.p.extent})`
      return 0
    }
    used += newCoarse(s, cb)
    if (s.coarse === undefined) seedTiles(s)
  }
  while (s.status === "running" && used < budget) {
    if (s.work + used >= s.p.budget) {
      s.status = "failed"
      s.reason = "budget exhausted"
      break
    }
    if (s.coarse !== undefined) {
      used += stepCoarse(s, cb, math.min(budget - used, s.p.budget - s.work - used))
      continue
    }
    if (s.cdq !== undefined) {
      // A search stored while the older queue ran: its first entry is the goal; start the distances again.
      s.cd = { [s.cdq[0]]: 0 }
      s.cdh = { hs: [s.cdq[0]], hf: [0], hn: 1 }
      s.cdq = undefined
      s.cdi = undefined
    }
    if (s.cdh !== undefined) {
      used += stepDistances(s, cb, budget - used)
      continue
    }
    // M7c.9: the corridor search gets a share of the budget; then the rest searches without it. Seed 11's g160: the
    // corridor led north of a module block into ground closed by belt bands wider than a span, took the whole budget
    // there, and open ground just outside it reached the goal.
    const widen = s.corridor !== undefined && s.work + used >= s.p.budget * PIPE_CORRIDOR_SHARE
    if (heapSize(s) === 0 || widen) {
      if (s.corridor !== undefined) {
        // The corridor search ran out (or used its share): search without it (the coarse path exists, so there is one).
        s.corridorEnd = corridorNotes(s)
        s.corridor = undefined
        s.cd = undefined
        s.widened = true
        seedTiles(s)
        continue
      }
      s.status = "failed"
      s.reason = "search exhausted"
      break
    }
    const i = heapPop(s)
    const key = pipeKey(s, s.nx[i], s.ny[i], 4, s.nd[i])
    if (s.p.geometry === true) {
      if (s.superseded?.[i]) continue
    } else if (s.best[key] < s.ng[i] && (s.bestRun?.[key] ?? -1) < s.nrun[i]) continue
    used++
    expand(s, cb, i)
  }
  s.work += used
  if (s.result !== undefined) s.result.expansions = s.work
  return used
}

/**
 * M7c.8: where a failed search stood, for its failure message: the pass it ended in, the tile nodes it reached, the
 * closest of them to the goal (Manhattan), and how many tiles within 2 of the goal a pipe could take.
 */
export function pipeFailureNotes(s: PipeSearch, cb: PipeCallbacks): string {
  const g = s.p.goal
  let near = math.huge
  let at = ""
  let nearRun = 0
  for (let i = 0; i < s.nx.length; i++) {
    const d = math.abs(s.nx[i] - g.x) + math.abs(s.ny[i] - g.y)
    if (d < near) {
      near = d
      at = `${s.nx[i]},${s.ny[i]}`
      nearRun = s.nrun[i]
    }
  }
  // M7d.5 g198: a goal reached but not accepted is usually the segment extent (the port's own run plus the approach):
  // show both numbers beside the nearest node so the next failure does not have to be re-instrumented.
  const runs = s.p.geometry === true ? `extent ${nearRun} approaching goal ${fluidExtent(s.p.goalBounds)}/${s.p.extent}` : `run ${nearRun}+${s.p.goalRun ?? 0}/${s.p.extent}`
  // Rows north to south: `.` a pipe can go, `f` another fluid connects there, `#` no entity can go, `G` the goal.
  let open = 0
  const rows: string[] = []
  for (let dy = -2; dy <= 2; dy++) {
    let row = ""
    for (let dx = -2; dx <= 2; dx++) {
      const free = cachedCost(s, cb, g.x + dx, g.y + dy) >= 0
      const fluid = cb.fluidNear(g.x + dx, g.y + dy)
      if (free && !fluid) open++
      row += dx === 0 && dy === 0 ? "G" : fluid ? "f" : free ? "." : "#"
    }
    rows.push(row)
  }
  const pass = s.coarse !== undefined ? "coarse" : s.cdh !== undefined ? "corridor distances" : s.corridor !== undefined ? "corridor" : s.widened ? "widened" : "tiles"
  return `pass ${pass}, ${s.corridorEnd !== undefined ? `${s.corridorEnd}, ` : ""}${s.nx.length} nodes, nearest ${near === math.huge ? "-" : `${near} at ${at}`}, ${runs}, goal dir ${g.dir} open ${open}/25 [${rows.join("/")}]`
}

/**
 * B188 (seed 11 g135/g136): a tile search that ran out of states without a corridor explored every move from the start,
 * so the start side is enclosed: a water pump's pocket (its own margin, a steam block's, the lake) left no move out,
 * and the goal-side flood, open on its side, hit its cap with no proof, so the pump was never moved. Not a proof when a
 * reached tile touches ground the plan does not know (`unknown`: the region's edge) or the search never left its
 * coarse pass.
 */
export function proveStartEnclosed(s: PipeSearch, unknown: (this: void, x: number, y: number) => boolean): SealProof | undefined {
  if (s.status !== "failed" || s.reason !== "search exhausted" || s.coarse !== undefined || s.corridor !== undefined) return undefined
  // B364 (`b361full` seed 11, 12.5 h): the coarse pass ran out ("pass tiles, 0 nodes"): the tiles of every component it
  // reached from the start are the start's side. Same test as the tile search's nodes below.
  if (s.coarseDead !== undefined) {
    let tiles = 0
    let edge = false
    coarseDeadTiles(s, (x, y) => {
      tiles++
      for (let d = 0; d < 4; d++) if (unknown(x + DX[d], y + DY[d])) edge = true
      return edge
    })
    return { side: "start", tiles, edge }
  }
  if (s.nx.length === 0) return undefined
  const seen: Record<number, boolean> = {}
  let tiles = 0
  for (let i = 0; i < s.nx.length; i++) {
    const k = tkey(s.nx[i], s.ny[i])
    if (seen[k]) continue
    seen[k] = true
    tiles++
    for (let d = 0; d < 4; d++) if (unknown(s.nx[i] + DX[d], s.ny[i] + DY[d])) return { side: "start", tiles, edge: true }
  }
  return { side: "start", tiles, edge: false }
}

/**
 * B383 (`fx5` seed 222, `fx4` seed 222): the chunks of unknown (unscanned) ground beside the tiles a failed search
 * reached from the start (its tile nodes, or the components of a dead coarse pass), at most `cap`. A remote line is
 * scanned only along a straight corridor (`requestCorridor`); when a lake sits across it, the way around lies in
 * unknown ground and the search fails "no pipe path" on ground nobody has looked at.
 */
export function unknownFrontier(s: PipeSearch, unknown: (this: void, x: number, y: number) => boolean, cap: number): { x: number; y: number }[] {
  const out: { x: number; y: number }[] = []
  const seen: Record<number, boolean> = {}
  const visit = (x: number, y: number): boolean => {
    for (let d = 0; d < 4; d++) {
      const ux = x + DX[d]
      const uy = y + DY[d]
      if (!unknown(ux, uy)) continue
      const cx = math.floor(ux / 32)
      const cy = math.floor(uy / 32)
      const k = tkey(cx, cy)
      if (seen[k]) continue
      seen[k] = true
      out.push({ x: cx, y: cy })
      if (out.length >= cap) return true
    }
    return false
  }
  if (s.coarseDead !== undefined) coarseDeadTiles(s, visit)
  for (let i = 0; i < s.nx.length && out.length < cap; i++) if (visit(s.nx[i], s.ny[i])) break
  return out
}

/** B364: calls `f` on each tile of the components a dead coarse pass reached from the start, until it returns true. */
function coarseDeadTiles(s: PipeSearch, f: (this: void, x: number, y: number) => boolean): void {
  const dead = s.coarseDead
  if (dead === undefined) return
  const C = cellSize(s)
  const g = s.p.goal
  for (const [n] of pairs(dead.closed)) {
    const node = n as number
    const ck = math.floor(node / (C * C))
    const comp = node - ck * C * C
    const cell = dead.comps[ck]
    if (cell === undefined) continue
    const cx = keyX(ck)
    const cy = keyY(ck)
    for (let i = 0; i < C * C; i++) {
      if (cell[i] !== comp) continue
      if (f(g.x + cx * C + (i % C), g.y + cy * C + math.floor(i / C))) return
    }
  }
}

/**
 * B156/B157: proves the failed search's goal sealed by flooding backwards from the goal over the router's **actual**
 * moves: a plain pipe with `pipeClear` (a pipe joins every neighbour, so another fluid beside it forbids it), a
 * pipe-to-ground pair, and a pump (pole spot included). The goal seeds pass the same arrival rule the search uses. A
 * `budget exhausted` search says nothing about enclosure; this bounded flood does, and only a proof is turned into
 * evidence.
 */
export function provePipeSeal(s: PipeSearch, cb: PipeCallbacks, starts: { x: number; y: number; dir: number }[], cap: number): SealOutcome {
  // If no start tile can take a pipe, the provider is the sealed end; never blame the goal for a blocked provider.
  let openStart = false
  for (const st of starts) if (cachedCost(s, cb, st.x, st.y) >= 0) openStart = true
  if (!openStart) return { proof: { side: "start", tiles: 0, edge: false }, visited: 0, inconclusive: false }
  const encode = (x: number, y: number, d: number): number => tkey(x, y) * 4 + d
  const g = s.p.goal
  const goals: number[] = []
  if (cachedCost(s, cb, g.x, g.y) >= 0) {
    // A plain pipe on the goal tile, entered from any heading; the port's own back/next sides are exempt from the moat.
    const next = tkey(g.x + DX[g.dir], g.y + DY[g.dir])
    for (let d = 0; d < 4; d++) if (pipeClear(cb, g.x, g.y, tkey(g.x - DX[d], g.y - DY[d]), next)) goals.push(encode(g.x, g.y, d))
    // A pipe-to-ground exit on the goal tile, facing into the port: seed its entrance state (same heading).
    for (let k = 2; k <= s.p.maxUnderground; k++) {
      if (!cachedUnder(s, cb, g.x - DX[g.dir] * (k - 1), g.y - DY[g.dir] * (k - 1), g.dir % 2)) break
      const ix = g.x - DX[g.dir] * k
      const iy = g.y - DY[g.dir] * k
      if (cachedCost(s, cb, ix, iy) >= 0) goals.push(encode(ix, iy, g.dir))
    }
  }
  const startSet: Record<number, boolean> = {}
  for (const st of starts) startSet[encode(st.x, st.y, st.dir)] = true
  return proveSealFromGoal({
    goals,
    start: (state) => startSet[state] === true,
    before: (state, emit) => pipeBefore(s, cb, state, emit),
    cap,
  })
}

/** One reverse move under the pipe router's mechanics (see `expand`); emits every predecessor state. */
function pipeBefore(s: PipeSearch, cb: PipeCallbacks, state: number, emit: (this: void, prev: number) => void): void {
  const d = state % 4
  const x = keyX(math.floor(state / 4))
  const y = keyY(math.floor(state / 4))
  // Plain pipe: P = T − d, arrived at P with any heading h that may turn into d. The move P→T must pass `pipeClear`.
  const px = x - DX[d]
  const py = y - DY[d]
  if (cachedCost(s, cb, px, py) >= 0 && !cb.fluidNear(x, y)) {
    for (let h = 0; h < 4; h++) {
      if (h === opposite(d)) continue
      if (!pipeClear(cb, px, py, tkey(px - DX[h], py - DY[h]), tkey(x, y))) continue
      emit(tkey(px, py) * 4 + h)
    }
  }
  // Pipe-to-ground: the exit E = T − d, the entrance P = E − k·d, entered straight at the same heading.
  const ex = x - DX[d]
  const ey = y - DY[d]
  if (cachedCost(s, cb, ex, ey) >= 0 && !cb.fluidNear(x, y)) {
    for (let k = 2; k <= s.p.maxUnderground; k++) {
      const ix = ex - DX[d] * k
      const iy = ey - DY[d] * k
      if (cachedCost(s, cb, ix, iy) < 0) continue
      let ok = true
      for (let i = 1; i < k && ok; i++) ok = cachedUnder(s, cb, ix + DX[d] * i, iy + DY[d] * i, d % 2)
      if (ok) emit(tkey(ix, iy) * 4 + d)
    }
  }
  // Pump: at T − d, from P = T − 2d along the heading; it needs a pole spot, as the search does.
  const mx = x - DX[d]
  const my = y - DY[d]
  const qx = x - 2 * DX[d]
  const qy = y - 2 * DY[d]
  if (cachedCost(s, cb, mx, my) >= 0 && cachedCost(s, cb, qx, qy) >= 0 && !cb.fluidNear(x, y) && (cb.pole === undefined || cb.pole(mx, my, d))) emit(tkey(qx, qy) * 4 + d)
}

/** Routes one pipe line to the end (tests, one-shot callers); `undefined` when no path was found within the budget. */
export function routePipe(req: PipeRequest): PipeResult | undefined {
  const s = newPipeSearch(req)
  while (s.status === "running") stepPipeSearch(s, req, req.budget)
  if (s.status === "found") return s.result
  if (req.failure !== undefined) {
    req.failure.expansions = s.work
    req.failure.reason = s.reason
  }
  return undefined
}
