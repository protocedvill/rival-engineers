// Belt router (SPEC §5.3): A* over (tile, heading) states on the real terrain, with belts, turns, undergrounds
// (up to the tier's maximum) and splitter taps, arriving at an input port from the required side. Resumable and
// budgeted (§5.6): `stepSearch` runs a bounded number of expansions per call. Rip-up mode lets a search pass through
// other routes' tiles at a cost and reports them as victims (`plan.ts` rips them up and reroutes them).
// Pure: no Factorio globals.
//
// State (T, h): items arrive at tile T heading h (from T − h). Moves from (T, h):
//   - belt at T pointing d ∈ {h, left, right} → (T + d, d)    (a belt fed from its side with nothing behind is a curve)
//   - underground entrance at T pointing h, exit at E = T + k·h (2 ≤ k ≤ max) → (E + h, h)
// Start: (outside tile of the belt-out port, port dir), or a splitter tap next to a route of the same producer.
// Goal: (input port tile, port dir), or from the side for `Port.side` (with an unfed blocker belt behind the port
// tile, so the arrival is a side-load and not a curve).
// No foreign belt can point into a route tile: every belt's successor belongs to its own route, module edge belts
// and inserters reserve the tiles they touch (`interactionTiles`), and port outside tiles are reserved.

import { connectionId, routeId } from "../shared/ids"
import type { RouteId } from "../shared/ids"
import { BeltTier } from "./capacity"
import { isLaneReservation, laneTag, portTag } from "./claim-tags"
import { claimRouteTile, routeClaimConflict } from "./claims"
import { ccw, cw, dirIndex, DX, DY, FREE, keyX, keyY, OWN, ROCK, TerrainView, tkey, TREE, UNKNOWN, WATER } from "./grid"
import { bumpLayout, evictPoleLines, findModule, isPoleTag, layoutMargins, LayoutState, lineKey, PlacedModule, PortRef, portTile, Route, RouteStep, routesFrom, spanConflicts } from "./layout"
import type { ModuleDef, Port } from "../modules/types"
import { LayoutPolicy } from "./policy"
import { joinTiles, tunnelSite } from "./tunnel"
import { proveSealFromGoal, SealOutcome, SealProof, SealTransport } from "./route-seal"
import { cache as registerCache } from "../cache-registry"

const movesPortsCache: Record<string, boolean> = registerCache("router.movesPortsCache", {})

/**
 * B344 (D97): whether growing module `id` at its tail moves one of its belt or pipe ports (a tail-fed module), by its
 * canonical expand spec: a port at or beyond `insertAt` moves with the tail. Pure in the module definition (cached by id).
 */
function growthMovesPorts(state: LayoutState, id: string): boolean {
  const m = findModule(state, id as PlacedModule["id"])
  if (m === undefined) return false
  const def = m.canonical
  const cached = movesPortsCache[def.id]
  if (cached !== undefined) return cached
  let moves = false
  const spec = def.expand
  if (spec !== undefined) {
    for (const p of def.ports) {
      if (p.kind !== "belt-in" && p.kind !== "belt-out" && p.kind !== "pipe-in" && p.kind !== "pipe-out") continue
      if ((spec.axis === "x" ? p.pos.x : p.pos.y) >= spec.insertAt) moves = true
    }
  }
  movesPortsCache[def.id] = moves
  return moves
}

/**
 * B230 (`b229-fresh` seed 222, g140): the trunk tile this request joins (its merge splitter's, or the side-load's
 * target), not committed yet. A tunnel under the trunk may not put an underground end there: g140's merge splitter took
 * the tile of the entrance its own crossing made, the layout held both, the game neither, and no ore reached the column.
 */
export function ownJoin(req: Pick<RouteRequest, "merge" | "mergeSplitter" | "goal">): number | undefined {
  if (req.mergeSplitter !== undefined) return tkey(req.mergeSplitter.x, req.mergeSplitter.y)
  if (req.merge === true) return tkey(req.goal.x, req.goal.y)
  return undefined
}

export interface RouteRequest {
  id: string
  conn: string
  item: string
  from?: PortRef
  to: PortRef
  /** First route tile and heading (a belt-out port's outside tile and direction). Absent: taps only. */
  start?: { x: number; y: number; dir: number }
  /** The input port's own tile and direction (index); `side` for side-loading. */
  goal: { x: number; y: number; dir: number; side?: "left" | "right" }
  /** B60: the goal is a belt on another route: side-load into it, without placing a blocker belt behind it. */
  merge?: boolean
  /** B60: other merge points to try when this one is not reachable (nearest the new producer first). A goal with
   * `x2`/`y2` is a splitter merge, the others are side-loads. */
  mergeGoals?: { x: number; y: number; dir: number; side?: "left" | "right"; x2?: number; y2?: number; back?: Record<string, number> }[]
  /**
   * Provider-group merge through a splitter: appended as the route's last step. `x`,`y` is the trunk tile it replaces
   * (owned by the other route) and `x2`,`y2` the tile this route occupies beside it.
   */
  mergeSplitter?: { x: number; y: number; dir: number; x2: number; y2: number }
  /** Routes of the same producer port this one may tap with a splitter (splitter-tap topology). */
  taps?: string[]
  /** B638: by tapped route, the step from which on a split would get its own goods back from the present merge point. */
  tapsBack?: Record<string, number>
  /** B172: tapped routes' tiles a splitter may not stand on (a retry after the tap's tunnel ran over its splitter). */
  noSplit?: Record<number, boolean>
  /** B414: the search counts a tap splitter's outer tile as part of the route (`markHeld`): the last retry of a self-crossing tap. */
  holdTap?: boolean
  tier: BeltTier
  /** Reserved tags this route may use (its own ports' outside tiles). */
  own: Record<string, boolean>
  /** Tiles to avoid (blocked), e.g. after a self-intersecting attempt. */
  avoid?: Record<number, boolean>
  /** B28: this edge's search window scale (×the policy margin); a retry after "no path" widens the detour room. */
  windowMargin?: number
  /**
   * Tunnel crossings (`tunnel.ts`): this route may cross another route's straight run, which becomes an underground pair
   * around the crossing, at `cost` extra. `busy`: routes that may not be rebuilt. Only callers that apply the
   * conversion when they commit the route (`plan.ts`) set it.
   */
  tunnel?: { cost: number; busy?: Record<string, boolean> }
  /**
   * B394 (user, 2026-12-19: "allow moving / undergrounding of blockers"): a move pass. In rip mode the search may also
   * rip these built (`fixed`) routes, at `cost` more per tile (or underground span) than a planned route; the plan
   * routes each one it rips again (`plan.ts` `moveOption`). Only callers that do so set it.
   */
  move?: { cost: number; routes: Record<string, boolean> }
  /**
   * B394: routes this search may not rip (a moved built route's search keeps the route that moved it, or the two rip
   * each other in turn until one gives up: replay `m7-seed11-blue-wide`).
   */
  keep?: Record<string, boolean>
  /** P147: lanes of unused ports a rip pass may not push aside: all (`true`), or those of these ports (tags). */
  holdLanes?: true | Record<string, unknown>
  /** B432: no goal to reach: the search ends on the first tile this many steps (Manhattan) from its start, or from the box round the belts it may leave (`taps`) (`portWayOut`). */
  out?: number
}

interface TapStart {
  route: string
  x: number
  y: number
  x2: number
  y2: number
  dir: number
}

export interface Search {
  req: RouteRequest
  rip: boolean
  x0: number
  y0: number
  /** B485: the row the keys count from, above the window in a large one (`keyRows`). Absent: `y0`. */
  ky?: number
  w: number
  h: number
  g: Record<number, number>
  par: Record<number, number>
  /** Move into the state: 0 belt, k ≥ 2 underground of length k, -1 start, -2 splitter tap start, -3 tunnel cross. */
  mv: Record<number, number>
  closed: Record<number, boolean>
  hs: number[]
  hf: number[]
  /** Heap size (`heapSize`; absent in searches saved before it). */
  hn?: number
  taps: Record<number, TapStart>
  goalS: number
  hMin: number
  expansions: number
  status: "running" | "found" | "failed"
  found?: number
  /** Decided by (a code, not free text). */
  reason?: "no path" | "no start"
  /** Splitter tap starts (computed once; the tile search seeds them). */
  tapStarts: { tap: TapStart; cost: number }[]
  /** Two-level routing: the cell search still running, then the corridor of cells (`cellOf`) the tile search keeps to. */
  coarse?: Coarse
  corridor?: Record<number, boolean>
  /** Cell size of the coarse search and cells per window row. */
  cell: number
  cellsW: number
  /** The corridor search found no path and the whole window was searched instead. */
  widened?: boolean
  /** Tile costs by window tile for this search's life: the hot path, one array lookup per visit. */
  tc: Record<number, number>
  /** Heuristic weight: 1 (exact A*), `corridorWeight` while inside a corridor. */
  hw?: number
  /** Seal check still running (see `stepSeal`). */
  seal?: Seal
  /** The seal check proved "no path": the end that ran out, its enclosed tiles, and whether the window's edge cut it. */
  sealed?: { side: "start" | "goal"; tiles: number; edge: boolean }
  /** B428: the states of the pocket the seal check proved closed (`samePocket`). */
  pocket?: { forward: boolean; seen: Record<number, boolean> }
  /** Tiles the seal check visited (work). */
  sealSteps?: number
  /**
   * Perf: per expanded state, how many states back each heading last occurred on its path (`headingAges`). A move
   * whose last `BELT_CROSS_DEPTH` states and itself lack a heading cannot cross that stretch, so it skips the
   * self-crossing marks (`markHeld`). Absent (a search saved before it): every move is checked.
   */
  rt?: Record<number, number>
  /** A way-out search (`RouteRequest.out`): its farthest state so far, and how far that is. */
  far?: number
  farOut?: number
  /** The window's margin and the box of its starts (and tapped routes) before it (`retargetSearch`). */
  m?: number
  sb?: { x1: number; y1: number; x2: number; y2: number }
  /** The seal check ran (or runs) without a cap: a retry's, or the one before a corridor search falls back. */
  sealFull?: boolean
  /**
   * B307: a plain (non-rip) search met a tile or span only a rippable route blocked. Without it, a rip-mode search
   * would explore the same ground (`searchFailed` skips that pass).
   */
  ripHit?: boolean
}

/**
 * Seal check (user, 2026-10-20): a flood from the starts and one backwards from the goal over the search's own states
 * (tile, heading) and moves (a belt straight on or turning, an underground entered straight), passability and
 * underground-span rule, without costs. A side that runs out before the two meet proves "no path", at the cost of the
 * smaller enclosed region instead of the whole window (a boxed-in port otherwise exhausts the window, and every retry
 * exhausts it again). It expands the side with the shorter queue first; when they meet, or after `router.sealCheck`
 * states, the search runs as before. (A tile-only flood leaked: it entered an underground from the side.)
 */
interface Seal {
  fq: number[]
  fi: number
  /** Perf: queue lengths (as `Heap.hn`; absent in seals saved before them). */
  fn?: number
  rn?: number
  fseen: Record<number, boolean>
  fedge: boolean
  rq: number[]
  ri: number
  rseen: Record<number, boolean>
  redge: boolean
  /** Tile passability (cost ≥ 0), cached by tile. */
  pass: Record<number, boolean>
  /** A state reached from both ends: a path exists (the search runs). */
  met: boolean
  steps: number
  cap: number
}

/** A* over `cell`×`cell` tile cells of the window (two-level routing). */
interface Coarse {
  g: Record<number, number>
  par: Record<number, number>
  closed: Record<number, boolean>
  hs: number[]
  hf: number[]
  hn?: number
  /** Cell cost (entering it), -1 if impassable; evaluated lazily. */
  cost: Record<number, number>
  starts: number[]
  goal: number
}

// ---------------------------------------------------------------------------------------------------------
// Binary heap on parallel arrays (state, f). Ties: lower f first, then insertion order is not guaranteed but the
// whole procedure is deterministic.

/**
 * Perf: the heap's size, kept beside its arrays. Factorio's Lua takes ~1 µs for `#` on a table of a million entries
 * (a few hundredths on a small one), and every push and pop needed several. Heaps saved before it have none: counted once.
 */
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

function heapPush(s: Heap, state: number, f: number): void {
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
  hs[i] = state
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

// ---------------------------------------------------------------------------------------------------------

/**
 * B485 (`ll73` seed 4361783, 13.6 h: a game minute took 2 minutes, then a search hung the game for over ten): Factorio's
 * Lua places a number key by its leading 31 bits, and in a table of 2^21 slots (1 to 2 million entries) whole numbers from
 * 0 up share slots up to 512 at a time: 163 steps a lookup, measured in the running game, instead of about 1.5. Keys
 * from 2^30 up take 1.5 at most in every table size. A window whose states can fill such a table counts its rows from
 * this many above it; smaller ones keep keys from 0, which Lua can hold in arrays.
 */
const LARGE_WINDOW = 1048576
export function keyRows(w: number, h: number): number {
  return w * h * 4 > LARGE_WINDOW ? math.ceil(268435456 / w) : 0
}

function keyTop(s: Search): number {
  return s.ky ?? s.y0
}

function encode(s: Search, x: number, y: number, d: number): number {
  return ((y - keyTop(s)) * s.w + (x - s.x0)) * 4 + d
}

function inWindow(s: Search, x: number, y: number): boolean {
  return x >= s.x0 && y >= s.y0 && x < s.x0 + s.w && y < s.y0 + s.h && (s.corridor === undefined || s.corridor[cellOf(s, x, y)] === true)
}

function cellOf(s: Search, x: number, y: number): number {
  return math.floor((y - s.y0) / s.cell) * s.cellsW + math.floor((x - s.x0) / s.cell)
}

/** P147: whether this request may not push aside the lane of `port`. */
function laneHeld(req: RouteRequest, port: string): boolean {
  return req.holdLanes === true || (req.holdLanes !== undefined && req.holdLanes[port] !== undefined)
}

/** P147: how an underground from a to b on a line meets the lanes kept there: 0 none, 1 one it may push aside, -1 blocked. */
function laneSpanAt(s: Search, list: { a: number; b: number; port: string }[], a: number, b: number): number {
  let out = 0
  for (const l of list) {
    if (l.a > b || a > l.b || s.req.own[laneTag(l.port)]) continue
    if (laneHeld(s.req, l.port)) return -1
    if (!s.rip) {
      s.ripHit = true
      return -1
    }
    out = 1
  }
  return out
}

/**
 * Cost of a belt (or underground end) on a tile, or -1 if it can't go there. In rip mode, other routes' tiles cost
 * `rip` extra instead of blocking.
 */
export function tileCost(state: LayoutState, terrain: TerrainView, policy: LayoutPolicy, req: RouteRequest, rip: boolean, x: number, y: number): number {
  const k = tkey(x, y)
  // B37: a pole line's tile costs `obstacles.poleEvict` (commitRoute evicts the line; the plan's pole step re-poles).
  const o = state.occ[k]
  const pole = isPoleTag(o)
  const occupant = state.routeOcc[k]
  const moving = rip && occupant !== undefined && req.move?.routes[occupant] === true && state.routes[occupant]?.fixed === true
  const lane = state.reserved[k]
  const push = rip && isLaneReservation(lane) && req.own[lane] !== true && !laneHeld(req, string.sub(lane, 6))
  if (routeClaimConflict(state, k, req.own, req.from?.module, req.to.module, rip, moving, push) !== undefined) return -1
  // B33: a tile the route used twice is blocked on the retry. As an extra cost (`rip`) the retry found the same
  // self-crossing path whenever every detour cost more (seed 222's copper feed with undergrounds, three retries).
  if (req.avoid?.[k]) return -1
  const r = state.reserved[k]
  const w = policy.router
  let extra = pole ? policy.obstacles.poleEvict ?? 0 : 0
  if (push) extra += w.rip
  // B58: a splitter tap may not rip up a route it could tap. Its trunk is the branch's only feed; if the search
  // crosses it here, it is ripped, the tap is committed alone and the re-routed trunk can cover the splitter.
  if (occupant !== undefined && rip && req.taps !== undefined && req.taps.indexOf(occupant) >= 0) return -1
  if (occupant !== undefined && req.keep?.[occupant] === true) return -1
  if (occupant !== undefined) extra += w.rip + (moving ? req.move!.cost : 0) // The claim query admitted only a rippable route.
  const b = terrain.belt?.(x, y) ?? terrain.block(x, y)
  if (b === TREE) {
    if (policy.obstacles.trees !== "clear") return -1
    extra += w.clearTree
  } else if (b === ROCK) {
    if (policy.obstacles.rocks !== "clear") return -1
    extra += w.clearRock + (terrain.clearCost?.(x, y) ?? 0)
  } else if (b === WATER && (terrain.clearCost?.(x, y) ?? 0) > 0) {
    // M7d (D83): water the faction can fill (landfill) at that cost.
    extra += terrain.clearCost!(x, y)
  } else if (b !== FREE) {
    // B23: an input port's outside tile is reserved for the route that feeds it, and in the field that tile holds
    // the module's unfed receive belt (an own-terrain entity): the feeder route replaces the belt in place.
    if (b !== OWN || r === undefined || !req.own[r]) return -1
  }
  if (terrain.ore(x, y) !== undefined) extra += w.oreTile
  // B9: another module's room to grow (a route there would block its expansion). A tail-fed module's own routes don't
  // pay: its ports sit at the growing end and move with it, so its routes are rerouted when it grows anyway. B344 (D97):
  // a module whose growth moves no port (head-fed, mines) keeps its routes, so its own routes pay too.
  const soft = w.softClaim ?? 0
  if (soft > 0) {
    const owner = state.soft?.[k]
    // B52: most next to the module, less for each unit farther out: a route that must cross a growth strip crosses
    // its far end, keeping the module's next units free.
    if (owner !== undefined && ((owner !== req.to.module && owner !== req.from?.module) || !growthMovesPorts(state, owner))) extra += soft * (w.softClaimDecay ?? 1) ** (state.softUnit?.[k] ?? 0)
  }
  let f = state.corridor[k] ? w.corridorFactor : 1
  // B7: next to another route's belt, routes bundle.
  const bf = w.bundleFactor ?? 1
  if (bf < 1 && nextToRoute(state, k, req.id)) f *= bf
  return f + extra
}

/** Whether a 4-neighbour of the tile holds a belt of another route (existing or planned). */
function nextToRoute(state: LayoutState, k: number, self: string): boolean {
  // Derive the neighbours through `tkey` (not key arithmetic): local keys are linear, but a tile at the local box's
  // edge has a far-encoded neighbour, and the two encodings are not offset-compatible.
  const x = keyX(k)
  const y = keyY(k)
  const o = state.routeOcc[tkey(x + 1, y)]
  if (o !== undefined && o !== self) return true
  if (state.routeOcc[tkey(x - 1, y)] !== undefined && state.routeOcc[tkey(x - 1, y)] !== self) return true
  if (state.routeOcc[tkey(x, y + 1)] !== undefined && state.routeOcc[tkey(x, y + 1)] !== self) return true
  if (state.routeOcc[tkey(x, y - 1)] !== undefined && state.routeOcc[tkey(x, y - 1)] !== self) return true
  return false
}

/** The cheapest a route tile can cost (the A* heuristic per tile must not exceed it). */
export function minTileCost(policy: LayoutPolicy): number {
  const w = policy.router
  return w.corridorFactor * math.min(1, w.bundleFactor ?? 1)
}

/** Whether a module definition holds undergrounds of a kind (belt or pipe) of its own, cached by definition. */
const defUnderground = new WeakMap<ModuleDef, Record<string, boolean>>()

/**
 * Modules by id through the layout's validated index (`findModule`). Codex review: a router-local cache rebuilt only
 * on a missing id kept reading a module replaced under the same id (`commitModule`), which a load would not.
 */
function moduleById(state: LayoutState, id: string): PlacedModule | undefined {
  return findModule(state, id)
}

/** The entity name part that marks an underground of each kind (vanilla names: `*underground-belt`, `pipe-to-ground`). */
const UNDER_NAME: Record<UnderKind, string> = { belt: "underground-belt", pipe: "pipe-to-ground" }
export type UnderKind = "belt" | "pipe"

/**
 * B121 (seed 11 g78, in game): whether a module's footprint holds undergrounds of `kind`. An underground passing under
 * a module with none of its own can't pair with anything inside, so it may pass like a player's would. A smelter
 * column's dry coal tree had sealed its fuel ports inside the base: with every module a wall to undergrounds, no new
 * coal could get in. Modules with their own (curated belts; chemistry rows' and the oil complex's pipe-to-ground) stay
 * walls: their ends could pair with ours.
 */
export function moduleHasUndergrounds(def: ModuleDef, kind: UnderKind): boolean {
  let byKind = defUnderground.get(def)
  if (byKind === undefined) {
    byKind = {}
    defUnderground.set(def, byKind)
  }
  let v = byKind[kind]
  if (v === undefined) {
    v = false
    const part = UNDER_NAME[kind]
    for (const e of def.entities) if (string.find(e.name, part, 1, true)[0] !== undefined) v = true
    // In-place growth adds copies of the unit's entities inside the footprint.
    for (const e of def.expand?.unit.entities ?? []) if (string.find(e.name, part, 1, true)[0] !== undefined) v = true
    byKind[kind] = v
  }
  return v
}

/** Whether an underground of `kind` may pass under a tile: not under unknown land, nor a module with its own (B121). */
export function underPassable(state: LayoutState, terrain: TerrainView, policy: LayoutPolicy, x: number, y: number, kind: UnderKind = "belt"): boolean {
  const o = state.occ[tkey(x, y)]
  if (o !== undefined && !policy.router.underModules && string.sub(o, 1, 2) === "m:") {
    const m = moduleById(state, string.sub(o, 3))
    if (m === undefined || moduleHasUndergrounds(m.def, kind)) return false
  }
  return terrain.block(x, y) !== UNKNOWN
}

function sideHeading(dir: number, side: "left" | "right" | undefined): number {
  if (side === undefined) return dir
  return side === "left" ? cw(dir) : ccw(dir)
}

/** The tile behind an input port that a side-loaded arrival needs as an unfed blocker belt. */
export function blockerTile(goal: RouteRequest["goal"]): { x: number; y: number } {
  return { x: goal.x - DX[goal.dir], y: goal.y - DY[goal.dir] }
}

/** Splitter tap candidates on a route: a straight belt with a free tile beside it (on either side). */
function tapCandidates(state: LayoutState, terrain: TerrainView, policy: LayoutPolicy, req: RouteRequest, rip: boolean, routeId: string, seen: { ripHit?: boolean }): { tap: TapStart; cost: number }[] {
  const out: { tap: TapStart; cost: number }[] = []
  const route = state.routes[routeId]
  if (route === undefined) return out
  let heading = -1
  if (route.tapOf === undefined && route.startDir !== undefined) heading = route.startDir
  // Tiles another route already joins: a tap's splitter, a side-load, a merge splitter (B174: a merge splitter's tile
  // was offered to a tap).
  const splitAt = joinTiles(state)
  const back: number | undefined = req.tapsBack?.[routeId]
  let prevDir = -1
  for (let i = 0; i < route.steps.length; i++) {
    const st = route.steps[i]
    const incoming = i === 0 ? (route.tapOf === undefined ? heading : -1) : prevDir
    prevDir = st.dir
    if (back !== undefined && i >= back) break
    if (st.kind !== "belt" || st.dir !== incoming || splitAt[tkey(st.x, st.y)] || req.noSplit?.[tkey(st.x, st.y)]) continue
    // The next step must take the belt's output straight (any belt or entrance at T + d does).
    const next = route.steps[i + 1]
    if (next === undefined || next.x !== st.x + DX[st.dir] || next.y !== st.y + DY[st.dir]) continue
    for (const side of [cw(st.dir), ccw(st.dir)]) {
      const nx = st.x + DX[side]
      const ny = st.y + DY[side]
      const c = tileCost(state, terrain, policy, req, rip, nx, ny)
      if (c < 0) {
        // B307: a rip-mode search could start here (another route's tile, not fixed, not a trunk this search taps).
        const r = rip ? undefined : state.routeOcc[tkey(nx, ny)]
        if (r !== undefined && state.routes[r]?.fixed !== true && (req.taps ?? []).indexOf(r) < 0) seen.ripHit = true
        continue
      }
      out.push({ tap: { route: routeId, x: st.x, y: st.y, x2: nx, y2: ny, dir: st.dir }, cost: policy.router.splitter + c })
    }
  }
  return out
}

/**
 * A buried trunk can expose a tap without changing its endpoints. Move the entrance along a free prefix, leaving
 * the underground across the obstruction that needed it. Only try this when there are no ordinary tap starts.
 */
export function exposeTap(state: LayoutState, terrain: TerrainView, policy: LayoutPolicy, req: RouteRequest): boolean {
  const joined = joinTiles(state)
  const source = req.from !== undefined ? portTag(req.from.module, req.from.port) : undefined
  const lane = source !== undefined ? laneTag(source) : undefined
  for (const id of req.taps ?? []) {
    const r = state.routes[id]
    if (r === undefined) continue
    for (let i = 0; i + 1 < r.steps.length; i++) {
      const input = r.steps[i]
      const output = r.steps[i + 1]
      if (input.kind !== "ug-in" || output.kind !== "ug-out") continue
      const dir = input.dir
      if ((i === 0 ? r.startDir : r.steps[i - 1].dir) !== dir) continue
      const line = lineKey(input.x, input.y, dir)
      const along = (x: number, y: number): number => dir % 2 === 1 ? x : y
      const start = along(input.x, input.y)
      const finish = along(output.x, output.y)
      const span = r.spans.find((s) => s.line === line && s.span.a === math.min(start, finish) && s.span.b === math.max(start, finish))
      if (span === undefined) continue
      const exposed: RouteStep[] = [{ ...input, kind: "belt" }]
      const added: number[] = []
      for (let n = 1; n <= math.abs(finish - start) - 2; n++) {
        const x = input.x + n * DX[dir]
        const y = input.y + n * DY[dir]
        const tile = tkey(x, y)
        const reserved = state.reserved[tile]
        if (state.routeOcc[tile] !== undefined || (reserved !== undefined && reserved !== source && reserved !== lane)) break
        if ((terrain.belt?.(x, y) ?? terrain.block(x, y)) !== FREE || tileCost(state, terrain, policy, req, false, x, y) < 0) break
        added.push(tile)
        const prev = exposed[exposed.length - 1]
        const prevTile = tkey(prev.x, prev.y)
        const canTap = !joined[prevTile] && req.noSplit?.[prevTile] !== true &&
          [cw(dir), ccw(dir)].some((side) => tileCost(state, terrain, policy, req, false, prev.x + DX[side], prev.y + DY[side]) >= 0)
        if (!canTap) {
          exposed.push({ kind: "belt", x, y, dir, tier: input.tier })
          continue
        }
        const moved = { a: math.min(along(x, y), finish), b: math.max(along(x, y), finish), route: r.id }
        state.routes[id] = {
          ...r, steps: [...r.steps.slice(0, i), ...exposed, { kind: "ug-in", x, y, dir, tier: input.tier }, ...r.steps.slice(i + 1)],
          tiles: [...r.tiles, ...added], length: r.length + added.length,
          spans: r.spans.map((s) => s === span ? { line, span: moved } : s),
        }
        state.spans[line] = state.spans[line].map((s) => s.route === r.id && s.a === span.span.a && s.b === span.span.b ? moved : s)
        evictPoleLines(state, added)
        for (const k of added) claimRouteTile(state, k, r.id)
        bumpLayout(state)
        return true
      }
    }
  }
  return false
}

export function newSearch(state: LayoutState, terrain: TerrainView, policy: LayoutPolicy, req: RouteRequest, rip: boolean, retry = false): Search {
  // Window: the endpoints (and tapped routes) plus a margin.
  let x1 = math.huge
  let y1 = math.huge
  let x2 = -math.huge
  let y2 = -math.huge
  const grow = (x: number, y: number): void => {
    x1 = math.min(x1, x)
    y1 = math.min(y1, y)
    x2 = math.max(x2, x)
    y2 = math.max(y2, y)
  }
  if (req.start) grow(req.start.x, req.start.y)
  for (const id of req.taps ?? []) for (const k of state.routes[id]?.tiles ?? []) grow(keyX(k), keyY(k))
  // A provider-group merge's searches share one window over all its goals, so the next goal can reuse a failed search
  // (`retargetSearch`): each goal's window holds the one it had alone, so no route is lost.
  if (policy.router.mergeReuse === true) for (const g of req.mergeGoals ?? []) grow(g.x2 ?? g.x, g.y2 ?? g.y)
  const sb = x1 <= x2 ? { x1, y1, x2, y2 } : undefined
  grow(req.goal.x, req.goal.y)
  // A way out: every tile within its distance, and an underground's exit from there.
  const m = req.out !== undefined ? req.out + req.tier.maxUnderground + 2 : policy.router.margin * (req.windowMargin ?? 1)
  const w = policy.router
  const maxK = req.tier.maxUnderground
  const C = math.max(1, w.coarseCell ?? 8)
  const s: Search = {
    req,
    rip,
    x0: x1 - m,
    y0: y1 - m,
    ky: y1 - m - keyRows(x2 - x1 + 2 * m + 1, y2 - y1 + 2 * m + 1),
    w: x2 - x1 + 2 * m + 1,
    h: y2 - y1 + 2 * m + 1,
    g: {},
    par: {},
    mv: {},
    closed: {},
    hs: [],
    hf: [],
    taps: {},
    goalS: 0,
    hMin: math.min(minTileCost(policy), (w.underground + 2 * minTileCost(policy)) / (maxK + 1)),
    expansions: 0,
    status: "running",
    tapStarts: [],
    cell: C,
    cellsW: math.ceil((x2 - x1 + 2 * m + 1) / C),
    tc: {},
    rt: {},
    m,
    sb,
  }
  s.goalS = req.out !== undefined ? -1 : encode(s, req.goal.x, req.goal.y, sideHeading(req.goal.dir, req.goal.side))
  for (const id of req.taps ?? []) for (const c of tapCandidates(state, terrain, policy, req, rip, id, s)) s.tapStarts.push(c)
  // A retry after "no path" runs the seal check to the end (`sealRetry`, 0: no cap): proving the pocket closed there
  // skips the wider windows, while a first search only pays the small cap.
  const sealCap = req.out !== undefined || (w.sealCheck ?? 0) <= 0 ? 0 : retry ? (w.sealRetry ?? 0) > 0 ? w.sealRetry! : math.huge : w.sealCheck!
  if (sealCap > 0) s.seal = newSeal(s, state, terrain, policy, sealCap)
  s.sealFull = sealCap === math.huge
  // Two-level routing: a long connection searches cells first (`stepCoarse`), then tiles inside their corridor.
  const starts: { x: number; y: number }[] = []
  if (req.start) starts.push(req.start)
  for (const c of s.tapStarts) starts.push({ x: c.tap.x2, y: c.tap.y2 })
  let near = math.huge
  for (const p of starts) near = math.min(near, math.abs(p.x - req.goal.x) + math.abs(p.y - req.goal.y))
  const long = w.longRoute ?? 0
  if (long > 0 && C > 1 && starts.length > 0 && near >= long) {
    const co: Coarse = { g: {}, par: {}, closed: {}, hs: [], hf: [], cost: {}, starts: [], goal: cellOf(s, req.goal.x, req.goal.y) }
    for (const p of starts) {
      const c = cellOf(s, p.x, p.y)
      if (co.g[c] !== undefined) continue
      co.starts.push(c)
      co.g[c] = 0
      heapPush(co, c, coarseH(s, co, c))
    }
    s.coarse = co
    return s
  }
  seedFine(s)
  return s
}

/** Whether an underground from (x, y) heading d to the exit (ex, ey) may run there (the search's span rule). */
function sealSpanOk(s: Search, state: LayoutState, x: number, y: number, ex: number, ey: number, d: number): boolean {
  const list = state.spans[lineKey(x, y, d)]
  const lanes = state.laneSpans?.[lineKey(x, y, d)]
  if (list === undefined && lanes === undefined) return true
  const a = d % 2 === 1 ? math.min(x, ex) : math.min(y, ey)
  const b = d % 2 === 1 ? math.max(x, ex) : math.max(y, ey)
  if (lanes !== undefined && laneSpanAt(s, lanes, a, b) < 0) return false
  if (list === undefined) return true
  for (const sp of list) {
    if (sp.a <= b && a <= sp.b) {
      if (!s.rip && state.routes[sp.route]?.fixed !== true) s.ripHit = true
      if (!s.rip || (state.routes[sp.route]?.fixed && s.req.move?.routes[sp.route] !== true) || s.req.keep?.[sp.route] === true) return false
    }
  }
  return true
}

/** Perf: a heading's three belt moves (straight, clockwise, counter-clockwise) without a new table per expansion. */
const TURNS: number[][] = [
  [0, 1, 3],
  [1, 2, 0],
  [2, 3, 1],
  [3, 0, 2],
]



/**
 * Points a failed search at its request's new goal (a provider-group merge's next goal; the caller has changed
 * `s.req`'s goal) and keeps what it found (seed 11 g111). The search's costs from the start do not depend on the goal,
 * so a search that ran out of states has already reached everything reachable in its window: the new goal was either
 * reached (its route is known) or cannot be. Only the old goal's tile was never expanded (a splitter merge's goal is a
 * free tile); its states are opened again. Before this, each of a connection's up to 24 merge goals searched the same
 * 400 tiles from the producer again, three of them exhausting a 200×560 window (~3.4M work units each).
 * Returns false when the search cannot be reused (it did not search to the end, or the goal is outside its window):
 * the caller starts a new one.
 */
export function retargetSearch(s: Search): boolean {
  const req = s.req
  if (s.status !== "failed" || s.reason !== "no path" || s.expansions === 0 || heapSize(s) > 0 || s.coarse !== undefined || s.corridor !== undefined) return false
  if (sealTile(s, req.goal.x, req.goal.y) < 0) return false
  if (req.goal.side !== undefined && req.merge !== true) return false
  // "No path" carries over only if the new goal's own window lies inside this one (a smaller window has no more
  // routes); a route found here is valid either way.
  let inside = false
  if (s.m !== undefined && s.sb !== undefined) {
    const nx0 = math.min(s.sb.x1, req.goal.x) - s.m
    const ny0 = math.min(s.sb.y1, req.goal.y) - s.m
    const nx1 = math.max(s.sb.x2, req.goal.x) + s.m
    const ny1 = math.max(s.sb.y2, req.goal.y) + s.m
    inside = nx0 >= s.x0 && ny0 >= s.y0 && nx1 < s.x0 + s.w && ny1 < s.y0 + s.h
  }
  if (!inside && !s.closed[encode(s, req.goal.x, req.goal.y, sideHeading(req.goal.dir, req.goal.side))]) return false
  const oldTile = math.floor(s.goalS / 4)
  s.goalS = encode(s, req.goal.x, req.goal.y, sideHeading(req.goal.dir, req.goal.side))
  s.status = "running"
  s.reason = undefined
  s.sealed = undefined
  s.seal = undefined
  s.hw = 1
  if (s.closed[s.goalS]) {
    s.status = "found"
    s.found = s.goalS
    return true
  }
  // The old goal tile's states: closed without being expanded.
  for (let d = 0; d < 4; d++) {
    const st = oldTile * 4 + d
    if (!s.closed[st] || s.g[st] === undefined) continue
    delete s.closed[st]
    const t = math.floor(st / 4)
    heapPush(s, st, s.g[st] + s.hMin * (math.abs(s.x0 + (t % s.w) - req.goal.x) + math.abs(keyTop(s) + math.floor(t / s.w) - req.goal.y)))
  }
  if (heapSize(s) === 0) {
    s.status = "failed"
    s.reason = "no path"
  }
  return true
}

/**
 * B428: whether the failed search `s` also proves "no path" to merge goal `g` (they share one window). From the goal
 * side: `g` lies among the states that lead to the old goal, so a way to `g` would have been a way there. From the start
 * side: `g` is not among the states the start reaches. Without this each of 19 spots in one pocket flooded it again
 * (rx12 seed 6752307 g65: ~2.2M work units a spot).
 */
export function samePocket(s: Search, g: { x: number; y: number; dir: number; side?: "left" | "right"; x2?: number; y2?: number }): boolean {
  const p = s.pocket
  if (p === undefined) return false
  const x = g.x2 ?? g.x
  const y = g.y2 ?? g.y
  if (sealTile(s, x, y) < 0) return false
  const side = g.x2 === undefined ? g.side : undefined
  const d = sideHeading(g.dir, side)
  const at = p.seen[encode(s, x, y, d)] === true
  if (p.forward) return !at
  if (at || side === undefined) return at
  // A side-load ends on the trunk's own tile, which no flood crosses: the tile it comes from must lie in the pocket.
  const px = x - DX[d]
  const py = y - DY[d]
  if (sealTile(s, px, py) < 0) return false
  for (const t of TURNS[d]) if (p.seen[encode(s, px, py, t)] !== true) return false
  return true
}

/**
 * B279 (proposed): the tile search expands this many states for each one the seal check takes beside it. At 1 the 40
 * sampled slow plans cost 7% more routing work, for pockets few of them had.
 */
const SEAL_LAG = 4

/** Tile index in the window (corridor ignored), or -1 outside. */
function sealTile(s: Search, x: number, y: number): number {
  if (x < s.x0 || y < s.y0 || x >= s.x0 + s.w || y >= s.y0 + s.h) return -1
  return (y - keyTop(s)) * s.w + (x - s.x0)
}

function newSeal(s: Search, state: LayoutState, terrain: TerrainView, policy: LayoutPolicy, cap: number): Seal | undefined {
  const req = s.req
  const seal: Seal = { fq: [], fi: 0, fseen: {}, fedge: false, rq: [], ri: 0, rseen: {}, redge: false, pass: {}, met: false, steps: 0, cap }
  if (sealTile(s, req.goal.x, req.goal.y) < 0) return undefined
  sealAdd(seal, false, s.goalS)
  const addStart = (x: number, y: number, d: number): void => {
    if (sealTile(s, x, y) >= 0) sealAdd(seal, true, encode(s, x, y, d))
  }
  if (req.start) addStart(req.start.x, req.start.y, req.start.dir)
  for (const c of s.tapStarts) addStart(c.tap.x2 + DX[c.tap.dir], c.tap.y2 + DY[c.tap.dir], c.tap.dir)
  // No start: the search says "no start" itself.
  if ((seal.fn ?? seal.fq.length) === 0) return undefined
  return seal
}

/** Adds a state to one side's flood; reaching a state the other side holds proves a path. */
function sealAdd(seal: Seal, forward: boolean, st: number): void {
  if (forward) sealAddF(seal, st)
  else sealAddR(seal, st)
}

/** `sealAdd` to the flood from the starts. */
function sealAddF(seal: Seal, st: number): void {
  const seen = seal.fseen
  if (seen[st]) return
  seen[st] = true
  const n = seal.fn ?? seal.fq.length
  seal.fq[n] = st
  seal.fn = n + 1
  if (seal.rseen[st]) seal.met = true
}

/** `sealAdd` to the flood from the goal. */
function sealAddR(seal: Seal, st: number): void {
  const seen = seal.rseen
  if (seen[st]) return
  seen[st] = true
  const n = seal.rn ?? seal.rq.length
  seal.rq[n] = st
  seal.rn = n + 1
  if (seal.fseen[st]) seal.met = true
}

function sealPass(s: Search, seal: Seal, state: LayoutState, terrain: TerrainView, policy: LayoutPolicy, x: number, y: number): boolean {
  const t = sealTile(s, x, y)
  const cached = seal.pass[t]
  if (cached !== undefined) return cached
  let ok = true
  if (s.req.goal.side !== undefined && s.req.merge !== true) {
    const b = blockerTile(s.req.goal)
    if (b.x === x && b.y === y) ok = false
  }
  if (ok) ok = cachedCost(s, state, terrain, policy, x, y) >= 0
  seal.pass[t] = ok
  return ok
}

/** `sealSpanOk` with the line's spans already looked up (`list`: `state.spans` of the underground's line). */
function spanListOk(s: Search, state: LayoutState, list: { a: number; b: number; route: string }[] | undefined, a: number, b: number): boolean {
  if (list === undefined) return true
  for (const sp of list) {
    if (sp.a <= b && a <= sp.b) {
      if (!s.rip && state.routes[sp.route]?.fixed !== true) s.ripHit = true
      if (!s.rip || (state.routes[sp.route]?.fixed && s.req.move?.routes[sp.route] !== true) || s.req.keep?.[sp.route] === true) return false
    }
  }
  return true
}

/**
 * Expands one state of the flood from the starts: `stepSearch`'s moves. Perf: window-local coordinates (a tile is
 * inside the window when 0 <= lx < w and 0 <= ly < h; its state is as `encode`).
 */
function sealForward(s: Search, seal: Seal, state: LayoutState, terrain: TerrainView, policy: LayoutPolicy, st: number): number {
  const d = st % 4
  const t = math.floor(st / 4)
  const W = s.w
  const H = s.h
  const lx = t % W
  const rows = s.y0 - keyTop(s)
  const ly = math.floor(t / W) - rows
  const x = s.x0 + lx
  const y = s.y0 + ly
  if (x === s.req.goal.x && y === s.req.goal.y) return 0
  if (!sealPass(s, seal, state, terrain, policy, x, y)) return 0
  const turns = TURNS[d]
  for (let j = 0; j < 3; j++) {
    const nd = turns[j]
    const nx = lx + DX[nd]
    const ny = ly + DY[nd]
    if (nx < 0 || ny < 0 || nx >= W || ny >= H) seal.fedge = true
    else sealAddF(seal, ((ny + rows) * W + nx) * 4 + nd)
  }
  let work = ROUTER_MOVE_WORK * 3
  // Tunnel crossings (`stepSearch`'s cross move): over the crossed tile to the one past it.
  const tun = s.req.tunnel
  if (tun !== undefined) {
    for (let j = 0; j < 3; j++) {
      const nd = turns[j]
      const tx = x + DX[nd]
      const ty = y + DY[nd]
      if (state.routeOcc[tkey(tx, ty)] === undefined || sealTile(s, tx, ty) < 0) continue
      work += ROUTER_MOVE_WORK
      if (s.req.avoid?.[tkey(tx, ty)] || tunnelSite(state, tx, ty, nd, s.req.id, tun.busy, ownJoin(s.req)) === undefined) continue
      if (sealTile(s, tx + DX[nd], ty + DY[nd]) < 0) seal.fedge = true
      else sealAdd(seal, true, encode(s, tx + DX[nd], ty + DY[nd], nd))
    }
  }
  const maxK = s.req.tier.maxUnderground
  if (maxK < 2) return work
  const dx = DX[d]
  const dy = DY[d]
  const list = state.spans[lineKey(x, y, d)]
  const lanes = state.laneSpans?.[lineKey(x, y, d)]
  for (let k = 2; k <= maxK; k++) {
    work += ROUTER_MOVE_WORK
    if (!underPassable(state, terrain, policy, x + dx * (k - 1), y + dy * (k - 1))) break
    const ex = lx + dx * k
    const ey = ly + dy * k
    if (ex < 0 || ey < 0 || ex >= W || ey >= H) {
      seal.fedge = true
      break
    }
    const wx = x + dx * k
    const wy = y + dy * k
    if (!sealPass(s, seal, state, terrain, policy, wx, wy)) continue
    if (lanes !== undefined && laneSpanAt(s, lanes, d % 2 === 1 ? math.min(x, wx) : math.min(y, wy), d % 2 === 1 ? math.max(x, wx) : math.max(y, wy)) < 0) continue
    if (list !== undefined && !spanListOk(s, state, list, d % 2 === 1 ? math.min(x, wx) : math.min(y, wy), d % 2 === 1 ? math.max(x, wx) : math.max(y, wy))) continue
    const ox = ex + dx
    const oy = ey + dy
    if (ox < 0 || oy < 0 || ox >= W || oy >= H) seal.fedge = true
    else sealAddF(seal, ((oy + rows) * W + ox) * 4 + d)
  }
  return work
}

/** Expands one state of the flood from the goal: the states `stepSearch` reaches it from (window-local, as `sealForward`). */
function sealBackward(s: Search, seal: Seal, state: LayoutState, terrain: TerrainView, policy: LayoutPolicy, st: number): number {
  const d = st % 4
  const t = math.floor(st / 4)
  const W = s.w
  const H = s.h
  // A belt at P pointing d, arrived at heading d or turning into d.
  const lx = (t % W) - DX[d]
  const rows = s.y0 - keyTop(s)
  const ly = math.floor(t / W) - rows - DY[d]
  if (lx < 0 || ly < 0 || lx >= W || ly >= H) {
    seal.redge = true
    return 0
  }
  const px = s.x0 + lx
  const py = s.y0 + ly
  let work = ROUTER_MOVE_WORK * 3
  // A tunnel cross arriving here: its crossed tile is P (another route's run), entered from P0 = P − d.
  const tun = s.req.tunnel
  if (tun !== undefined && state.routeOcc[tkey(px, py)] !== undefined) {
    work += ROUTER_MOVE_WORK
    const qx = px - DX[d]
    const qy = py - DY[d]
    if (sealTile(s, qx, qy) < 0) seal.redge = true
    else if (!s.req.avoid?.[tkey(px, py)] && sealPass(s, seal, state, terrain, policy, qx, qy) && tunnelSite(state, px, py, d, s.req.id, tun.busy, ownJoin(s.req)) !== undefined) {
      const turns = TURNS[d]
      for (let j = 0; j < 3; j++) sealAdd(seal, false, encode(s, qx, qy, turns[j]))
    }
  }
  if (!sealPass(s, seal, state, terrain, policy, px, py)) return work
  const turns = TURNS[d]
  const base = ((ly + rows) * W + lx) * 4
  for (let j = 0; j < 3; j++) sealAddR(seal, base + turns[j])
  // An underground ending at E = P, entered straight (heading d) at E − k·d.
  const maxK = s.req.tier.maxUnderground
  if (maxK < 2) return work
  const dx = DX[d]
  const dy = DY[d]
  const list = state.spans[lineKey(px, py, d)]
  const lanes = state.laneSpans?.[lineKey(px, py, d)]
  for (let k = 2; k <= maxK; k++) {
    work += ROUTER_MOVE_WORK
    if (!underPassable(state, terrain, policy, px - dx * (k - 1), py - dy * (k - 1))) break
    const ix = lx - dx * k
    const iy = ly - dy * k
    if (ix < 0 || iy < 0 || ix >= W || iy >= H) {
      seal.redge = true
      break
    }
    const wx = px - dx * k
    const wy = py - dy * k
    if (!sealPass(s, seal, state, terrain, policy, wx, wy)) continue
    if (lanes !== undefined && laneSpanAt(s, lanes, d % 2 === 1 ? math.min(wx, px) : math.min(wy, py), d % 2 === 1 ? math.max(wx, px) : math.max(wy, py)) < 0) continue
    if (list !== undefined && !spanListOk(s, state, list, d % 2 === 1 ? math.min(wx, px) : math.min(wy, py), d % 2 === 1 ? math.max(wx, px) : math.max(wy, py))) continue
    sealAddR(seal, ((iy + rows) * W + ix) * 4 + d)
  }
  return work
}

/**
 * Runs the seal check for up to `budget` work, at most to `cap` states; returns the work used. At the cap the check
 * stays open: the tile search steps it on beside itself (B279, `stepSearch`).
 */
function stepSeal(s: Search, state: LayoutState, terrain: TerrainView, policy: LayoutPolicy, budget: number): number {
  const seal = s.seal!
  let used = 0
  const done = (): void => {
    s.seal = undefined
    s.sealSteps = seal.steps
  }
  while (used < budget) {
    if (seal.met) {
      done()
      return used
    }
    const fLeft = (seal.fn ?? seal.fq.length) - seal.fi
    const rLeft = (seal.rn ?? seal.rq.length) - seal.ri
    if (fLeft === 0 || rLeft === 0) {
      const forward = fLeft === 0
      const tiles: Record<number, boolean> = {}
      let n = 0
      for (const [st] of pairs(forward ? seal.fseen : seal.rseen)) {
        const t = math.floor(st / 4)
        if (!tiles[t]) n++
        tiles[t] = true
      }
      s.sealed = { side: forward ? "start" : "goal", tiles: n, edge: forward ? seal.fedge : seal.redge }
      s.pocket = { forward, seen: forward ? seal.fseen : seal.rseen }
      s.status = "failed"
      s.reason = "no path"
      done()
      return used
    }
    if (seal.steps >= seal.cap) return used
    used++
    seal.steps++
    if (fLeft <= rLeft) used += sealForward(s, seal, state, terrain, policy, seal.fq[seal.fi++])
    else used += sealBackward(s, seal, state, terrain, policy, seal.rq[seal.ri++])
  }
  return used
}

/**
 * B157: the belt's goal-side seal proof through the shared reverse-flood engine. `stepSeal` already proves most seals
 * during the search; this runs only after a failure that left no proof, over the same real moves (`sealBackward`). A
 * window edge marks the proof `edge`, which is not enclosure.
 */
function proveBeltSeal(s: Search, state: LayoutState, terrain: TerrainView, policy: LayoutPolicy, cap: number): SealOutcome {
  const m = beltMovesBack(s, state, terrain, policy, cap)
  return m === undefined ? { visited: 0, inconclusive: true } : proveSealFromGoal(m)
}

/**
 * B419 (rx12 seed 1376111, g71/g72: ~30 game-min each): `proveBeltSeal`'s flood ignores that a route may not use a tile
 * twice, so a pocket whose only way on turns back over the route's own underground exit looks open, and the search then
 * runs out of every window to find that out. This walks back from the goal one path at a time (depth first, no tile of
 * a path used again). If it runs out, no route exists: every path was tried. An open port or a large pocket reaches
 * `cap` states first: no conclusion.
 */
function proveBeltPocket(s: Search, state: LayoutState, terrain: TerrainView, policy: LayoutPolicy, cap: number): SealOutcome {
  const m = beltMovesBack(s, state, terrain, policy, cap)
  if (m === undefined || cap <= 0) return { visited: 0, inconclusive: true }
  const used: Record<number, boolean> = {}
  const tiles: Record<number, boolean> = {}
  // One frame per state of the path: the states before it, the next to try, and the tiles the path took to get here.
  const stack: { st: number; prev: number[]; i: number; held: number[] }[] = []
  let visited = 0
  const enter = (st: number, held: number[]): void => {
    const prev: number[] = []
    for (const h of held) {
      used[h] = true
      tiles[h] = true
    }
    m.before(st, (p) => {
      prev.push(p)
    })
    visited++
    stack.push({ st, prev, i: 0, held })
  }
  enter(s.goalS, [math.floor(s.goalS / 4)])
  while (stack.length > 0) {
    const top = stack[stack.length - 1]
    if (top.i >= top.prev.length) {
      for (const h of top.held) delete used[h]
      stack.pop()
      continue
    }
    const st = top.prev[top.i++]
    const own = math.floor(st / 4)
    // The tile one behind the later state: the belt itself, or an underground's exit (a tunnel cross's crossed tile).
    const d = top.st % 4
    const behind = math.floor(top.st / 4) - DX[d] - DY[d] * s.w
    if (used[own] === true || used[behind] === true) continue
    if (m.start(st)) return { visited, inconclusive: false }
    if (visited >= cap) return { visited, inconclusive: true }
    enter(st, own === behind ? [own] : [own, behind])
  }
  let n = 0
  for (const [,] of pairs(tiles)) n++
  return { proof: { side: "goal", tiles: n, edge: m.edge!() }, visited, inconclusive: false }
}

/** The proof that a failed search's goal is enclosed, if there is one: the flood's (B157), else (`pocket`) B419's. */
export function proveBeltClosed(s: Search, state: LayoutState, terrain: TerrainView, policy: LayoutPolicy, cap: number, pocket: boolean): SealProof | undefined {
  const flood = proveBeltSeal(s, state, terrain, policy, cap).proof
  if (flood !== undefined || !pocket || s.reason !== "no path") return flood
  return proveBeltPocket(s, state, terrain, policy, cap).proof
}

/** The belt's moves backwards from the goal, for the seal proofs (`sealBackward`'s, without its queues). */
function beltMovesBack(s: Search, state: LayoutState, terrain: TerrainView, policy: LayoutPolicy, cap: number): SealTransport | undefined {
  if (s.goalS < 0 || sealTile(s, s.req.goal.x, s.req.goal.y) < 0) return undefined
  const pass: Record<number, boolean> = {}
  let edge = false
  const passAt = (x: number, y: number): boolean => {
    const t = sealTile(s, x, y)
    if (t < 0) return false
    const cached = pass[t]
    if (cached !== undefined) return cached
    let ok = true
    if (s.req.goal.side !== undefined && s.req.merge !== true) {
      const b = blockerTile(s.req.goal)
      if (b.x === x && b.y === y) ok = false
    }
    if (ok) ok = cachedCost(s, state, terrain, policy, x, y) >= 0
    pass[t] = ok
    return ok
  }
  const starts: Record<number, boolean> = {}
  const add = (x: number, y: number, d: number): void => {
    if (sealTile(s, x, y) >= 0) starts[encode(s, x, y, d)] = true
  }
  if (s.req.start !== undefined) add(s.req.start.x, s.req.start.y, s.req.start.dir)
  for (const c of s.tapStarts) add(c.tap.x2 + DX[c.tap.dir], c.tap.y2 + DY[c.tap.dir], c.tap.dir)
  if (s.tapStarts.length === 0 && s.req.start === undefined) return undefined
  return {
    goals: [s.goalS],
    start: (st) => starts[st] === true,
    before: (st, emit) => {
      const d = st % 4
      const t = math.floor(st / 4)
      const px = s.x0 + (t % s.w) - DX[d]
      const py = keyTop(s) + math.floor(t / s.w) - DY[d]
      if (sealTile(s, px, py) < 0) {
        edge = true
        return
      }
      // A tunnel cross arriving here: crossed tile P, entered from P − d.
      const tun = s.req.tunnel
      if (tun !== undefined && state.routeOcc[tkey(px, py)] !== undefined) {
        const qx = px - DX[d]
        const qy = py - DY[d]
        if (sealTile(s, qx, qy) < 0) edge = true
        else if (!s.req.avoid?.[tkey(px, py)] && passAt(qx, qy) && tunnelSite(state, px, py, d, s.req.id, tun.busy, ownJoin(s.req)) !== undefined) {
          for (const h of [d, cw(d), ccw(d)]) emit(encode(s, qx, qy, h))
        }
      }
      if (!passAt(px, py)) return
      for (const h of [d, cw(d), ccw(d)]) emit(encode(s, px, py, h))
      // An underground ending at E = P, entered straight at E − k·d.
      for (let k = 2; k <= s.req.tier.maxUnderground; k++) {
        if (!underPassable(state, terrain, policy, px - DX[d] * (k - 1), py - DY[d] * (k - 1))) break
        const ix = px - DX[d] * k
        const iy = py - DY[d] * k
        if (sealTile(s, ix, iy) < 0) {
          edge = true
          break
        }
        if (!passAt(ix, iy) || !sealSpanOk(s, state, ix, iy, px, py, d)) continue
        emit(encode(s, ix, iy, d))
      }
    },
    edge: () => edge,
    cap,
  }
}

/** B307: records a blocked tile a rip-mode search could take (another route's, not fixed). Returns `cost`. */
function noteRip(s: Search, state: LayoutState, x: number, y: number, cost: number): number {
  if (cost < 0 && !s.rip && s.ripHit !== true) {
    const r = state.routeOcc[tkey(x, y)]
    const lane = state.reserved[tkey(x, y)]
    if ((r !== undefined && state.routes[r]?.fixed !== true) || (isLaneReservation(lane) && !laneHeld(s.req, string.sub(lane, 6)))) s.ripHit = true
  }
  return cost
}

/** `tileCost` of a window tile, cached for the search. */
function cachedCost(s: Search, state: LayoutState, terrain: TerrainView, policy: LayoutPolicy, x: number, y: number): number {
  const t = sealTile(s, x, y)
  if (t < 0) return noteRip(s, state, x, y, tileCost(state, terrain, policy, s.req, s.rip, x, y))
  const c = s.tc[t]
  if (c !== undefined) return c
  const v = noteRip(s, state, x, y, tileCost(state, terrain, policy, s.req, s.rip, x, y))
  s.tc[t] = v
  return v
}

function seedFine(s: Search): void {
  const req = s.req
  const push = (x: number, y: number, d: number, g: number, mv: number): number | undefined => {
    if (!inWindow(s, x, y)) return undefined
    const st = encode(s, x, y, d)
    if (s.g[st] !== undefined && s.g[st] <= g) return undefined
    s.g[st] = g
    s.mv[st] = mv
    heapPush(s, st, g + (s.hw ?? 1) * s.hMin * (req.out !== undefined ? req.out : math.abs(x - req.goal.x) + math.abs(y - req.goal.y)))
    return st
  }
  if (req.start) push(req.start.x, req.start.y, req.start.dir, 0, -1)
  for (const c of s.tapStarts) {
    const t = c.tap
    const st = push(t.x2 + DX[t.dir], t.y2 + DY[t.dir], t.dir, c.cost, -2)
    if (st !== undefined) s.taps[st] = t
  }
  if (heapSize(s) === 0) {
    s.status = "failed"
    s.reason = "no start"
  }
}

function coarseH(s: Search, co: Coarse, c: number): number {
  const dx = math.abs((c % s.cellsW) - (co.goal % s.cellsW))
  const dy = math.abs(math.floor(c / s.cellsW) - math.floor(co.goal / s.cellsW))
  return s.hMin * s.cell * (dx + dy)
}

/**
 * The cost of entering a cell: its passable tiles' mean tile cost over a cell's width, more when few of its tiles are
 * passable; -1 when none is (the start and goal cells always pass).
 */
function cellCost(s: Search, co: Coarse, state: LayoutState, terrain: TerrainView, policy: LayoutPolicy, c: number): number {
  const cached = co.cost[c]
  if (cached !== undefined) return cached
  const cx = s.x0 + (c % s.cellsW) * s.cell
  const cy = s.y0 + math.floor(c / s.cellsW) * s.cell
  let n = 0
  let all = 0
  let sum = 0
  for (let y = cy; y < math.min(cy + s.cell, s.y0 + s.h); y++) {
    for (let x = cx; x < math.min(cx + s.cell, s.x0 + s.w); x++) {
      all++
      const t = noteRip(s, state, x, y, tileCost(state, terrain, policy, s.req, s.rip, x, y))
      if (t < 0) continue
      n++
      sum += t
    }
  }
  let cost: number
  if (n === 0) cost = c === co.goal || co.starts.indexOf(c) >= 0 ? s.cell * 4 : -1
  // Only mostly blocked cells pay extra: a cell crossed by a belt stays as cheap as its tiles (routes bundle, B7).
  else cost = s.cell * (sum / n) * (1 + 3 * math.max(0, 0.5 - n / all) * 2)
  co.cost[c] = cost
  return cost
}

/** Runs the cell search; on reaching the goal cell, the corridor is set and the tile search seeded. Returns the work. */
function stepCoarse(s: Search, state: LayoutState, terrain: TerrainView, policy: LayoutPolicy, budget: number): number {
  const co = s.coarse!
  const cellsH = math.ceil(s.h / s.cell)
  const cellWork = (s.cell * s.cell) / 8
  let used = 0
  while (used < budget) {
    if (heapSize(co) === 0) {
      // No cell path: search the whole window tile by tile.
      s.coarse = undefined
      seedFine(s)
      return used
    }
    const cur = heapPop(co)
    if (co.closed[cur]) continue
    co.closed[cur] = true
    used++
    if (cur === co.goal) {
      const r = policy.router.corridorCells ?? 1
      const corridor: Record<number, boolean> = {}
      const mark = (c: number, rad: number): void => {
        const ccx = c % s.cellsW
        const ccy = math.floor(c / s.cellsW)
        for (let dx = -rad; dx <= rad; dx++) {
          for (let dy = -rad; dy <= rad; dy++) {
            const nx = ccx + dx
            const ny = ccy + dy
            if (nx >= 0 && ny >= 0 && nx < s.cellsW && ny < cellsH) corridor[ny * s.cellsW + nx] = true
          }
        }
      }
      for (let c: number | undefined = cur; c !== undefined; c = co.par[c]) mark(c, r)
      mark(co.goal, r + 1)
      for (const c of co.starts) mark(c, r + 1)
      s.corridor = corridor
      s.hw = math.max(1, policy.router.corridorWeight ?? 1)
      s.coarse = undefined
      seedFine(s)
      return used
    }
    const ccx = cur % s.cellsW
    const ccy = math.floor(cur / s.cellsW)
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = ccx + dx
      const ny = ccy + dy
      if (nx < 0 || ny < 0 || nx >= s.cellsW || ny >= cellsH) continue
      const nc = ny * s.cellsW + nx
      if (co.closed[nc]) continue
      if (co.cost[nc] === undefined) used += cellWork
      const c = cellCost(s, co, state, terrain, policy, nc)
      if (c < 0) continue
      const g = co.g[cur] + c
      if (co.g[nc] !== undefined && co.g[nc] <= g) continue
      co.g[nc] = g
      co.par[nc] = cur
      heapPush(co, nc, g + coarseH(s, co, nc))
    }
  }
  return used
}

/** M7: planner work per move an expansion (or seal step) tries, on top of one unit per expansion (see `stepSearch`). */
const ROUTER_MOVE_WORK = 0.5
/** Move code of a tunnel cross: a belt on the state's tile and on the crossed tile, arriving one tile past it. */
const MV_CROSS = -3

/** Runs up to `budget` expansions. Returns the number used. */
/** M7c.8: how many of a state's ancestors a move checks for its tiles (`markHeld`); `searchResult` checks whole routes. */
const BELT_CROSS_DEPTH = 24

/**
 * M7c.8: the tile indices (`encode` / 4) that hold a piece of the route to state `st` within its last
 * `BELT_CROSS_DEPTH` states (each state's own tile, and the underground exit one behind a state an underground made):
 * a move onto one of them would cross the route. The search state is (tile, heading), so a cheap route that loops back
 * over its own tile can own a state, and every route through that state then crosses itself (the pipe router's seed 11
 * g107 flood; the same plan's advanced-circuit belt failed "route crosses itself" three times over).
 * M7 (seed 11 g51): marked once per expansion and looked up per move (`heldMark[t] === stamp`). Walking the ancestors
 * for each of an expansion's ~10 moves was 55% of a slow plan's time. The marks are scratch (not in `storage`): a stamp
 * is only compared within one expansion.
 */
const heldMark: Record<number, number> = registerCache("router.heldMark", {})
let heldStamp = 0

/**
 * Perf: heading ages (`Search.rt`): for each heading h, a digit (base `AGE_BASE`) holding how many states back along the
 * path h last occurred (0: this state's own heading), `AGE_OUT` when not within the last `BELT_CROSS_DEPTH` states.
 * Consecutive tiles of a path step forward along the later state's heading, and a heading turns a quarter at a time.
 * If a stretch of path lacks one heading, its other three are consecutive: along the middle one's axis positions never
 * go back, and a run along the other axis cannot reverse without a step along the middle one, so no tile repeats there
 * (`markHeld` would find nothing).
 */
const AGE_BASE = 32
const AGE_OUT = BELT_CROSS_DEPTH
/** Every heading just seen: the code for a state whose path is unknown (every move is checked). */
const AGES_ALL = 0
const AGE_POW = [1, AGE_BASE, AGE_BASE * AGE_BASE, AGE_BASE * AGE_BASE * AGE_BASE]

/** The heading ages of a state with heading `d` whose parent has `parent` ages (undefined: a start). */
function headingAges(parent: number | undefined, d: number): number {
  let out = 0
  let rest = parent
  for (let h = 0; h < 4; h++) {
    let a = AGE_OUT
    if (rest !== undefined) {
      const digit = rest % AGE_BASE
      rest = (rest - digit) / AGE_BASE
      a = math.min(digit + 1, AGE_OUT)
    }
    if (h === d) a = 0
    out += a * AGE_POW[h]
  }
  return out
}

/** The heading a state's last `BELT_CROSS_DEPTH` states lack (-1: none lacking; -2: two or more lack). */
function missingHeading(ages: number): number {
  let missing = -1
  let rest = ages
  for (let h = 0; h < 4; h++) {
    const digit = rest % AGE_BASE
    rest = (rest - digit) / AGE_BASE
    if (digit < AGE_OUT) continue
    if (missing !== -1) return -2
    missing = h
  }
  return missing
}

function markHeld(s: Search, st: number): number {
  heldStamp++
  let cur = st
  for (let depth = 0; depth < BELT_CROSS_DEPTH; depth++) {
    const ct = math.floor(cur / 4)
    heldMark[ct] = heldStamp
    const mv = s.mv[cur]
    if (mv === -2) {
      // B414: a tap's splitter also takes the free tile behind its first state, straight behind it, so `headingAges`
      // holds for it too. Only on request: a pocket whose one way out is that tile needs another splitter spot (B290),
      // and here the nearest tap's states would own the pocket and the search would find no path.
      const tap = s.taps[cur]
      if (s.req.holdTap === true && tap !== undefined && inWindow(s, tap.x2, tap.y2)) heldMark[(tap.y2 - keyTop(s)) * s.w + (tap.x2 - s.x0)] = heldStamp
      break
    }
    if (mv === undefined || (mv < 0 && mv !== MV_CROSS)) break
    // An underground's exit, or a tunnel cross's crossed tile, is one behind the state.
    if (mv > 0 || mv === MV_CROSS) {
      const d = cur % 4
      heldMark[ct - DX[d] - DY[d] * s.w] = heldStamp
    }
    cur = s.par[cur]
  }
  return heldStamp
}

/** B432, B634: steps from (x, y) to where a way-out search starts: its port, or the box round the belts it may leave. */
function stepsOff(s: Search, x: number, y: number): number {
  const b = s.req.start === undefined ? s.sb : undefined
  if (b === undefined) return math.abs(x - s.req.goal.x) + math.abs(y - s.req.goal.y)
  return math.max(0, b.x1 - x, x - b.x2) + math.max(0, b.y1 - y, y - b.y2)
}

export function stepSearch(s: Search, state: LayoutState, terrain: TerrainView, policy: LayoutPolicy, budget: number): number {
  const req = s.req
  const w = policy.router
  const maxK = req.tier.maxUnderground
  const gx = req.goal.x
  const gy = req.goal.y
  const out = req.out
  let used = 0
  if (s.seal !== undefined) {
    if (s.seal.steps < s.seal.cap) used += stepSeal(s, state, terrain, policy, budget)
    if (s.status !== "running" || used >= budget || (s.seal !== undefined && s.seal.steps < s.seal.cap)) return used
  }
  if (s.coarse !== undefined) {
    used += stepCoarse(s, state, terrain, policy, budget - used)
    if (s.coarse !== undefined) return used
  }
  // The blocker tile behind a side-loaded port stays free. A merge side-loads into an existing belt: its own target
  // tile must keep that belt, so there is no blocker.
  let bx = math.huge
  let by = math.huge
  if (req.goal.side !== undefined && req.merge !== true) {
    const b = blockerTile(req.goal)
    bx = b.x
    by = b.y
  }
  const cost = (x: number, y: number): number => {
    if (x === bx && y === by) return -1
    return cachedCost(s, state, terrain, policy, x, y)
  }
  const rt = s.rt
  const push = (parent: number, x: number, y: number, d: number, g: number, mv: number): void => {
    if (!inWindow(s, x, y)) return
    const st = encode(s, x, y, d)
    if (s.closed[st]) return
    const old = s.g[st]
    if (old !== undefined && old <= g) return
    s.g[st] = g
    s.par[st] = parent
    s.mv[st] = mv
    const from = out !== undefined ? stepsOff(s, x, y) : math.abs(x - gx) + math.abs(y - gy)
    heapPush(s, st, g + (s.hw ?? 1) * s.hMin * (out !== undefined ? math.max(0, out - from) : from))
  }
  while (s.status === "running" && used < budget) {
    if (heapSize(s) === 0) {
      if (s.corridor !== undefined) {
        // Two-level routing: no path inside the corridor; search the whole window instead.
        s.corridor = undefined
        s.hw = 1
        s.widened = true
        s.g = {}
        s.par = {}
        s.mv = {}
        s.closed = {}
        s.taps = {}
        seedFine(s)
        // seed 11 g108: a 400-tile coal tap's corridor failed, then the whole window was searched to exhaustion (~2M
        // units, every round) where the retry's uncapped seal check proved the same "no path" in ~16k. Run that check
        // first: the tile search resumes only if the two floods meet.
        if (!s.sealFull && (w.sealCheck ?? 0) > 0 && s.status === "running") {
          s.sealFull = true
          if (s.seal !== undefined) s.seal.cap = math.huge
          else s.seal = newSeal(s, state, terrain, policy, math.huge)
          if (s.seal !== undefined) return used
        }
        continue
      }
      s.status = "failed"
      s.reason = "no path"
      break
    }
    const cur = heapPop(s)
    if (s.closed[cur]) continue
    s.closed[cur] = true
    used++
    s.expansions++
    if (cur === s.goalS) {
      s.status = "found"
      s.found = cur
      break
    }
    // B279 (user, in-session 2026-12-30): a pocket larger than the check's first cap was only found by searching the
    // whole window (7.2M work units instead of 0.45M on seed 1212121 g308 with the cap just below its pocket). The check
    // goes on beside the search, a state for every `SEAL_LAG` of its own.
    if (s.seal !== undefined && s.seal.steps * SEAL_LAG < s.expansions) {
      s.seal.cap = s.seal.steps + 1
      used += stepSeal(s, state, terrain, policy, 1)
      if (s.status !== "running") break
    }
    const d = cur % 4
    const t = math.floor(cur / 4)
    const x = s.x0 + (t % s.w)
    const y = keyTop(s) + math.floor(t / s.w)
    // The goal tile is the port's own tile (inside its module): nothing is placed there and nothing continues.
    if (x === gx && y === gy) continue
    const c = cost(x, y)
    if (out !== undefined) {
      const from = stepsOff(s, x, y)
      // Ground not explored yet is out, too: nothing is known to close it.
      if (c >= 0 ? from >= out : terrain.block(x, y) === UNKNOWN) {
        s.status = "found"
        s.found = cur
        break
      }
      if (c >= 0 && from > (s.farOut ?? -1)) {
        s.farOut = from
        s.far = cur
      }
    }
    if (c < 0) continue
    const g = s.g[cur]
    // The self-crossing marks, only for moves whose stretch of path has every heading (`headingAges`): `wide`, every
    // move; else only a turn onto the one heading missing (`turnCheck`: its index in `TURNS`), or none.
    let wide = true
    let turnCheck = -1
    if (rt !== undefined) {
      const mv0 = s.mv[cur]
      const p = mv0 === undefined || (mv0 < 0 && mv0 !== MV_CROSS) ? undefined : s.par[cur]
      const ages = headingAges(p !== undefined ? rt[p] ?? AGES_ALL : undefined, d)
      rt[cur] = ages
      const miss = missingHeading(ages)
      if (miss !== -1) {
        wide = false
        if (miss === cw(d)) turnCheck = 1
        else if (miss === ccw(d)) turnCheck = 2
      }
    }
    const held = wide || turnCheck >= 0 ? markHeld(s, cur) : -1
    // M7 (seed 11 g51, g78): an expansion's work counts the moves it tries (three turns, then one per underground
    // length), half a unit each. Counted as one unit, an expansion cost ~15-30 µs in T1 (more with longer undergrounds)
    // against the planner budget's ~4 µs a unit, and slow plans took 21-27 ms a tick of a 2 ms budget.
    used += ROUTER_MOVE_WORK * 3
    const turns = TURNS[d]
    for (let j = 0; j < 3; j++) {
      const nd = turns[j]
      const nx = x + DX[nd]
      const ny = y + DY[nd]
      if ((wide || j === turnCheck) && inWindow(s, nx, ny) && heldMark[(ny - keyTop(s)) * s.w + (nx - s.x0)] === held) continue
      push(cur, nx, ny, nd, g + c + (nd === d ? 0 : w.turn), 0)
    }
    // Tunnel crossings: over another route's straight run, which becomes an underground pair around the crossed tile.
    const tun = req.tunnel
    if (tun !== undefined) {
      for (let j = 0; j < 3; j++) {
        const nd = turns[j]
        const tx = x + DX[nd]
        const ty = y + DY[nd]
        if (state.routeOcc[tkey(tx, ty)] === undefined || !inWindow(s, tx, ty) || !inWindow(s, tx + DX[nd], ty + DY[nd])) continue
        used += ROUTER_MOVE_WORK
        if ((wide || j === turnCheck) && (heldMark[(ty - keyTop(s)) * s.w + (tx - s.x0)] === held || heldMark[(ty + DY[nd] - keyTop(s)) * s.w + (tx + DX[nd] - s.x0)] === held)) continue
        if (req.avoid?.[tkey(tx, ty)] || tunnelSite(state, tx, ty, nd, req.id, tun.busy, ownJoin(req)) === undefined) continue
        push(cur, tx + DX[nd], ty + DY[nd], nd, g + c + (nd === d ? 0 : w.turn) + 1 + tun.cost, MV_CROSS)
      }
    }
    // Undergrounds: entered straight, exit k tiles ahead.
    const spans = maxK >= 2 ? state.spans[lineKey(x, y, d)] : undefined
    const lanes = maxK >= 2 ? state.laneSpans?.[lineKey(x, y, d)] : undefined
    for (let k = 2; k <= maxK; k++) {
      used += ROUTER_MOVE_WORK
      const mx = x + DX[d] * (k - 1)
      const my = y + DY[d] * (k - 1)
      if (!underPassable(state, terrain, policy, mx, my)) break
      const ex = x + DX[d] * k
      const ey = y + DY[d] * k
      if (!inWindow(s, ex, ey)) break
      const ce = cost(ex, ey)
      if (ce < 0) continue
      let extra = 0
      if (lanes !== undefined) {
        const at = laneSpanAt(s, lanes, d % 2 === 1 ? math.min(x, ex) : math.min(y, ey), d % 2 === 1 ? math.max(x, ex) : math.max(y, ey))
        if (at < 0) continue
        extra = at * w.rip
      }
      if (spans !== undefined) {
        const a = d % 2 === 1 ? math.min(x, ex) : math.min(y, ey)
        const b = d % 2 === 1 ? math.max(x, ex) : math.max(y, ey)
        let hit = false
        let fixed = false
        let moved = false
        for (const sp of spans) {
          if (sp.a > b || a > sp.b) continue
          hit = true
          // B394: a move pass may rip a built route's span too (`RouteRequest.move`).
          if (state.routes[sp.route]?.fixed) {
            if (s.rip && req.move?.routes[sp.route] === true) moved = true
            else fixed = true
          }
          // B58: never run a branch's span through the trunk it taps for the same reason as `tileCost`.
          if (req.taps !== undefined && req.taps.indexOf(sp.route) >= 0) fixed = true
          if (req.keep?.[sp.route] === true) fixed = true
        }
        if (hit) {
          if (!s.rip && !fixed) s.ripHit = true
          if (!s.rip || fixed) continue
          extra += w.rip + (moved ? req.move!.cost : 0)
        }
      }
      if (wide && heldMark[(ey - keyTop(s)) * s.w + (ex - s.x0)] === held) continue
      if (wide && inWindow(s, ex + DX[d], ey + DY[d]) && heldMark[(ey + DY[d] - keyTop(s)) * s.w + (ex + DX[d] - s.x0)] === held) continue
      push(cur, ex + DX[d], ey + DY[d], d, g + w.underground + c + ce + extra, k)
    }
  }
  return used
}

/** B432: a port's way out: the tiles a belt would take, and the routes it would have to rip (`rip`). */
export interface PortWay {
  tiles: number[]
  spans: { line: string; a: number; b: number }[]
  victims: RouteId[]
}

/** States (four headings a tile) from which an enclosed area counts as open ground: an island or a peninsula, not a pocket. */
const WAY_OUT_ROOM = 10000

/** Heuristic weight of a way-out search: whether there is one matters, not that it is the cheapest. */
const WAY_OUT_WEIGHT = 3

/** The work of all way-out searches so far, in planner units: a caller that spreads them over ticks reads the difference. */
export const wayOutWork = { units: 0 }

/**
 * B432 (user, 2026-12-30: "having the guard and the actual router use the same router"): the way a belt can take between
 * port `p` of module `m` and ground `need` steps off (or unexplored, or the far end of a large area), or undefined when the port is walled in. This is the router's own
 * search (its tiles, its undergrounds of `reach`, its rule that a route may not cross itself), run from the port
 * outwards: every move of a belt route is one backwards too, so an input's lane is judged the same way. `rip`: over
 * routes not built yet; `cross`: with tunnel crossings under others' belts too. B634: an output that feeds a belt already
 * leaves by a splitter on one of its belts, as a new consumer's belt does.
 */
export function portWayOut(state: LayoutState, terrain: TerrainView, policy: LayoutPolicy, m: PlacedModule, p: Port, reach: number, need: number, rip = false, cross = false): PortWay | undefined {
  const at = portTile(m, p)
  const into = sideHeading(dirIndex(p.dir), p.side)
  const dir = p.kind === "belt-in" ? cw(cw(into)) : into
  const start = { x: at.x + DX[dir], y: at.y + DY[dir], dir }
  const tag = portTag(m.id, p.id)
  const ref = { module: m.id, port: p.id }
  const trunks = p.kind === "belt-out" ? routesFrom(state, m.id, p.id) : []
  const req: RouteRequest = {
    id: `way:${tag}`, conn: "", item: p.item ?? "", from: ref, to: ref, start: trunks.length === 0 ? start : undefined, taps: trunks.length > 0 ? trunks : undefined, goal: { x: at.x, y: at.y, dir: into },
    tier: { belt: "", underground: "", splitter: "", laneCapacity: 0, maxUnderground: reach },
    own: { [tag]: true, [laneTag(tag)]: true },
    tunnel: cross && reach >= 2 && (policy.router.tunnel ?? 0) > 0 ? { cost: policy.router.tunnel! } : undefined, out: need, holdLanes: true,
  }
  // B85: where the view does not open the modules' margin rings to belts (B439), a new module's ring is closed once built.
  if (terrain.belt === undefined) {
    req.avoid = {}
    for (const [k] of pairs(layoutMargins(state))) if (req.own[state.reserved[k as number] ?? ""] !== true) req.avoid[k as number] = true
  }
  if (p.side !== undefined) {
    const b = blockerTile({ x: at.x, y: at.y, dir: dirIndex(p.dir) })
    ;(req.avoid ??= {})[tkey(b.x, b.y)] = true
  }
  const s = newSearch(state, terrain, policy, req, rip)
  s.hw = WAY_OUT_WEIGHT
  while (s.status === "running") wayOutWork.units += stepSearch(s, state, terrain, policy, 100000)
  if (s.status !== "found") {
    if (s.expansions < WAY_OUT_ROOM || s.far === undefined) return undefined
    s.found = s.far
  }
  const r = searchResult(s, state, policy)
  return r.route !== undefined ? { tiles: r.route.tiles, spans: r.route.spans.map((x) => ({ line: x.line, a: x.span.a, b: x.span.b })), victims: r.victims.map((v) => routeId(v)) } : undefined
}

export interface RouteResult {
  route?: Route
  /** Routes this one passes through (rip mode). */
  victims: string[]
  /** A tile used twice (the search does not remember its own path): retry avoiding it. */
  selfCross?: number
  /**
   * B290: the trunk tile of the route's own tap splitter, when the tile used twice is one of the splitter's: retry with no
   * splitter there (the tile itself may be the only way out, e.g. for an underground under the trunk).
   */
  selfTap?: number
  /** Tunnel crossings the route makes (crossed tile, crossing heading): commit converts each crossed run first. */
  tunnels?: { x: number; y: number; dir: number }[]
}

/** Turns a found search into a Route (not committed). */
export function searchResult(s: Search, state: LayoutState, policy: LayoutPolicy): RouteResult {
  const req = s.req
  const victims: Record<string, boolean> = {}
  if (s.found === undefined) return { victims: [] }
  const decode = (st: number): { x: number; y: number; d: number } => {
    const t = math.floor(st / 4)
    return { x: s.x0 + (t % s.w), y: keyTop(s) + math.floor(t / s.w), d: st % 4 }
  }
  const rev: RouteStep[] = []
  const tunnels: { x: number; y: number; dir: number }[] = []
  const tunnelTiles: Record<number, boolean> = {}
  let st = s.found
  let tap: TapStart | undefined
  for (;;) {
    const mv = s.mv[st]
    if (mv === -1) break
    if (mv === -2) {
      tap = s.taps[st]
      break
    }
    const p = s.par[st]
    const a = decode(p)
    const b = decode(st)
    if (mv === 0) rev.push({ kind: "belt", x: a.x, y: a.y, dir: b.d })
    else if (mv === MV_CROSS) {
      const tx = a.x + DX[b.d]
      const ty = a.y + DY[b.d]
      rev.push({ kind: "belt", x: tx, y: ty, dir: b.d })
      rev.push({ kind: "belt", x: a.x, y: a.y, dir: b.d })
      tunnels.push({ x: tx, y: ty, dir: b.d })
      tunnelTiles[tkey(tx, ty)] = true
    } else {
      rev.push({ kind: "ug-out", x: a.x + DX[a.d] * mv, y: a.y + DY[a.d] * mv, dir: a.d })
      rev.push({ kind: "ug-in", x: a.x, y: a.y, dir: a.d })
    }
    st = p
  }
  const steps: RouteStep[] = []
  if (tap) steps.push({ kind: "splitter", x: tap.x, y: tap.y, x2: tap.x2, y2: tap.y2, dir: tap.dir })
  for (let i = rev.length - 1; i >= 0; i--) steps.push(rev[i])
  // Provider-group splitter merge: the branch ends beside the trunk, and the splitter replaces both tiles.
  const ms = req.mergeSplitter
  if (ms !== undefined) steps.push({ kind: "splitter", x: ms.x, y: ms.y, x2: ms.x2, y2: ms.y2, dir: ms.dir })
  const tiles: number[] = []
  const seen: Record<number, boolean> = {}
  let selfCross: number | undefined
  const use = (x: number, y: number): void => {
    const k = tkey(x, y)
    if (seen[k]) selfCross = k
    seen[k] = true
    tiles.push(k)
    const v = state.routeOcc[k]
    // A tunnel's crossed tile is freed by converting its route, not by ripping it.
    if (v !== undefined && !tunnelTiles[k]) victims[v] = true
  }
  const spans: Route["spans"] = []
  let length = 0
  let ugs = 0
  for (let i = 0; i < steps.length; i++) {
    const p = steps[i]
    if (p.kind === "splitter") {
      use(p.x2!, p.y2!)
      continue
    }
    use(p.x, p.y)
    length++
    if (p.kind === "ug-in") {
      ugs++
      const out = steps[i + 1]
      const line = lineKey(p.x, p.y, p.dir)
      const a = p.dir % 2 === 1 ? math.min(p.x, out.x) : math.min(p.y, out.y)
      const b = p.dir % 2 === 1 ? math.max(p.x, out.x) : math.max(p.y, out.y)
      for (const v of spanConflicts(state, line, a, b)) victims[v] = true
      for (const o of spans) if (o.line === line && o.span.a <= b && a <= o.span.b) selfCross = tkey(p.x, p.y)
      spans.push({ line, span: { a, b, route: req.id } })
    }
  }
  let blocker: RouteStep | undefined
  if (req.goal.side !== undefined && req.merge !== true) {
    const b = blockerTile(req.goal)
    blocker = { kind: "belt", x: b.x, y: b.y, dir: req.goal.dir }
    use(b.x, b.y)
  }
  if (selfCross !== undefined) {
    const s0 = steps[0]
    const selfTap = s0 !== undefined && s0.kind === "splitter" && (selfCross === tkey(s0.x, s0.y) || selfCross === tkey(s0.x2!, s0.y2!)) ? tkey(s0.x, s0.y) : undefined
    return { victims: [], selfCross, selfTap }
  }
  const out: RouteId[] = []
  for (const [v] of pairs(victims)) if ((v as string) !== req.id) out.push(routeId(v as string))
  out.sort()
  return {
    victims: out,
    tunnels: tunnels.length > 0 ? tunnels : undefined,
    route: {
      id: routeId(req.id),
      conn: connectionId(req.conn),
      item: req.item,
      from: req.from,
      to: req.to,
      steps,
      startDir: req.start?.dir,
      tiles,
      spans,
      tapOf: tap?.route !== undefined ? routeId(tap.route) : undefined,
      belt: req.tier.belt,
      underground: req.tier.underground,
      splitter: req.tier.splitter,
      length,
      undergrounds: ugs,
      cost: s.g[s.found],
      blocker,
      merge: req.merge === true && req.goal.side !== undefined ? { x: req.goal.x, y: req.goal.y, dir: req.goal.dir, side: req.goal.side } : undefined,
      mergeSplitter: ms,
      ripped: 0,
    },
  }
}

/** Routes synchronously (tests, tools): one search, no rip-up. */
export function routeNow(state: LayoutState, terrain: TerrainView, policy: LayoutPolicy, req: RouteRequest, rip = false): RouteResult & { expansions: number } {
  const s = newSearch(state, terrain, policy, req, rip)
  while (s.status === "running") stepSearch(s, state, terrain, policy, 100000)
  if (s.status !== "found") return { victims: [], expansions: s.expansions }
  return { ...searchResult(s, state, policy), expansions: s.expansions }
}
