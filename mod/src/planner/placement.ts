// Module placement on real terrain (SPEC §5.3): choose an origin and a rotation/mirror for a module instance so it is
// compact (packing strategy of the LayoutPolicy), its ports face where their connections come from, it respects the
// obstacle map (water, cliffs, structures, ore we need, trees and rocks at a clearing cost) and its site (`shore`: the
// anchor's water tiles are water; `resource-patch`: the drills' mining areas cover the resource).
//
// Resumable and budgeted: `stepPlacement` builds summed-area tables over a search window row by row, then scores
// candidates (every transform × origin within the radius) in O(1) each. Radii grow (policy.searchRadii) until one
// candidate is feasible. Pure: no Factorio globals.

import { moduleId, RouteId } from "../shared/ids"
import { planFailure } from "../shared/plan-failure"
import type { PlanFailure } from "../shared/plan-failure"

import { expandHeadModule, expandModule, expandMoves, expandTail } from "../modules/build"
import { EntityFacts, ProtoFacts } from "../modules/facts"
import { entityRect, IDENTITY, transformModule, transformPoint, transformRect, Transform } from "../modules/geometry"
import { ModuleDef, ModuleEntity, Port } from "../modules/types"
import { laneClaimConflict, moduleGrowthClaimConflict, placementClaimConflict } from "./claims"
import { laneTag } from "./claim-tags"
import { rateOf } from "../modules/rates"
import { EgressGround, EgressJob, newEgress, stepEgress } from "./egress"
import { defPipeFluids, fluidConflicts, fluidRouteMap, modulePipeRim, pipeFaceKey, routeFluidMaps, routePipeFluids } from "./fluids"
import * as GROUND from "./ground"
import { CLIFF, DX, DY, FOREIGN, FREE, inflate, keyX, keyY, manhattan, OWN, Rect, rectContains, ROCK, isWet, TerrainView, tkey, TREE, UNKNOWN, Vec, WATER } from "./grid"
import { commitModule, dependentRoutes, findModule, isPoleTag, Route, growthEnd, growthStrip, LayoutState, layoutMargins, lineKey, markModule, PlacedModule, pipeLine, portApproach, portOutside, portTag, portTile, spanConflicts, unmarkModule, growthUnitRects } from "./layout"
import { CandidateFeatures, LayoutPolicy, packingScorer, placementTerms } from "./policy"
import { CandidateTrace, describeTile, newPlacementAcc, noteFeasible, noteReject, PlacementAcc, planTrace, RejectTrace, traceEvent } from "./trace"
import { moduleTunnelEnds, routeTunnelMaps, TunnelEnd, tunnelCut, tunnelCuts, TunnelMaps } from "./tunnel-cuts"
import { claimPart, connectedPatch, materializeMinePlan, openOutputTiles, patchDrillCount, patchOfKeys, planWholePatch } from "./mine-plan"
import { present } from "../shared/present"

export interface PlacementRequest {
  /** Instance id. */
  id: string
  /** The module in its canonical orientation. */
  def: ModuleDef
  /** Where each belt port's connection comes from (world tile), by port id. */
  targets: Record<string, Vec>
  /** Cluster centre: existing production. */
  center: Vec
  /** Planning region: the search never leaves it. */
  region: Rect
  /** Rectangles the footprint must not overlap (a module re-placed after its routes failed avoids its old spot). */
  avoid?: Rect[]
  /**
   * D50 / B9: modules whose soft claims don't count for this one: its direct partners (it feeds them or they feed it).
   * Their ports sit at their growing end, where a partner belongs; growth reroutes their connection anyway.
   */
  softExempt?: Record<string, boolean>
  /**
   * D57: patches a mine found no room on, with the terrain stamp they were searched under: `patchKey` (no mine of any
   * size: its site is useless) or `deadKey` (no room for that module def).
   */
  dead?: Record<string, string>
  /**
   * B393 (user direction in-session 2026-12-18: "can fall back to multiple mines that merge together"): smaller
   * variants of a mine, largest first. When no known patch holds `def`, the search tries each in turn on every patch
   * before it fails; the design plans a parallel provider for what the smaller mine cannot make (B60).
   */
  fallbacks?: ModuleDef[]
  /** P142: a mine's patch must be joined to what it feeds by ground a route may take (absent: not checked). */
  ground?: GROUND.GroundRules
}

/** D57: a connected patch of free ore a new mine may use. */
export interface SitePatch {
  key: string
  tiles: number
  x1: number
  y1: number
  x2: number
  y2: number
  /** Distance from the request centre to its nearest free ore tile, plus `newField` for a fresh field. */
  rank: number
  fresh: boolean
  /** P142: its free ore tile nearest the request centre (absent in a search saved before it: not checked). */
  at?: Vec
}

interface TDef {
  t: Transform
  def: ModuleDef
  /** Belt and pipe ports: local outside tile, outward normal, port id, whether it is a pipe port (and its fluid). */
  ports: { id: string; ox: number; oy: number; nx: number; ny: number; pipe: boolean; item?: string }[]
  /** B295: local tiles and faces a module pipe can join from outside the footprint. */
  pipeRim?: { ox: number; oy: number; dir: number; fluid?: string }[]
  /** B406: the module's own underground ends (undefined in a search saved before them). */
  tunnelEnds?: TunnelEnd[]
}

export interface PlacementSearch {
  req: PlacementRequest
  /** D90: the search was moved to the organic base's growth front (once per search; `organicFront`). */
  organicFront?: boolean
  phase: "site" | "sat" | "scan" | "done" | "failed"
  /** Site search: ring radius reached, and the target point found. */
  ring: number
  /** Next point of the current ring (`ringPoint` index): a ring is scanned across ticks under the budget. */
  ringIdx?: number
  target?: Vec
  /** M7c.8: site targets whose windows found no room (a built-out lake shore); the ring search skips their windows. */
  deadSites?: Vec[]
  /** B187: the radius ladder of a module without a site (`wideRadii`), computed once. */
  radii?: number[]
  /** D57 (mines): the ranked free-ore patches, the next one to try, the one being searched, and those found full. */
  patches?: SitePatch[]
  patchIdx?: number
  patch?: SitePatch & { r: number }
  deadFound?: Record<string, string>
  /** P142: whether ground leads from each patch to what the mine feeds, by patch key; the chunks to look at first. */
  joined?: Record<string, boolean>
  wantGround?: Vec[]
  /** D57: patches tried (searched or skipped as remembered dead). */
  patchesTried?: number
  /** B393: the request's `fallbacks` already switched to (0: still the requested def). */
  fallbackIdx?: number
  radiusIdx: number
  tdefs: TDef[]
  /** Window (world) and the summed-area tables over it, (w + 1) × (h + 1). */
  wx: number
  wy: number
  ww: number
  wh: number
  row: number
  sat: Record<string, number[]>
  /** Layers this search builds: a module only needs the ones its type and policy query (see `startWindow`). */
  satLayers?: string[]
  /** B26: tiles of the window in the near band of other modules' growth areas (built with the window). */
  band?: Record<number, boolean>
  /** Candidate cursor: transform index and origin offset index (on a grid of `stride`). */
  ti: number
  ci: number
  /** 2: coarse pass, then the best few per transform are refined at ±1; 1: full scan (fallback). */
  stride: number
  /** This target's refused origins (`skipRuledOut`): the grid scanned before in this window, and the last window's radius. */
  ruledStride?: number
  ruledR?: number
  top: { score: number; ox: number; oy: number }[][]
  refine: { ti: number; ox: number; oy: number }[]
  ri: number
  best?: { score: number; ti: number; ox: number; oy: number; coverage: number; clear: number }
  work: number
  /** Best spots whose belt ports could not all leave together (`egressGate`): candidates overlapping them are out. */
  crowded?: Rect[]
  /** The egress check of the best spot in progress (`egressStep`), and the last spot that passed it. */
  egress?: { key: string; job: EgressJob }
  egressOk?: string
  /** M7d.5 g198: the fluid carried by each base/planned fluid route tile (a pipe port may not stand beside another). */
  fluidRoutes?: Record<number, string>
  /** Legacy placement cache, superseded by the directional map. */
  fluidPipes?: Record<number, string>
  fluidFaces?: Record<number, string>
  /** B406: the tiles over the routes' tunnels, once per placement. */
  tunnels?: TunnelMaps
  /** B157 phase 3: per fluid item, the tiles a pipe of it may not take (other routes and other pipe ports' moats). */
  fluidConflicts?: Record<string, Record<number, boolean>>
  /** Candidates scored (work counters, SPEC §9). */
  candidates: number
  reason?: string
  /** D69: the typed failure, when the search knows what kind it is (no patch, no position, no site). */
  failure?: PlanFailure
  /** Machine-readable certificate explaining why candidates were rejected. */
  rejections?: Record<string, { count: number; sample: Vec }>
  result?: PlacedModule
  /** Decision trace (T1 plan dumps only: set while `planTrace.sink` is on, never in game). */
  trace?: PlacementAcc
  /**
   * B45: other modules' unconnected port lane ends near the window; `ok` once known to lead out without the candidate,
   * `box` the bounds of that way out, and `sealedBy` whether a candidate footprint (`rectKey`) walls it in (M7: the
   * transforms of a module share two footprints, and the refine pass revisits origins: each is flooded once).
   */
  openPorts?: { x: number; y: number; out?: number; fluid?: string; ok?: boolean; path?: Vec[]; box?: Rect; sealedBy?: Record<string, boolean> }[]
  /** B364: per fluid, the tiles a plain pipe of that fluid may not take (`fluidConflicts`), for pipe port lanes. */
  laneConflicts?: Record<string, Record<number, boolean>>
}

const LAYERS = ["hard", "ore", "clear", "water", "mods", "res", "soft", "band", "gblock", "busy"]

function transformsOf(def: ModuleDef): Transform[] {
  const out: Transform[] = []
  const rots = def.rotatable ? [0, 1, 2, 3] : [0]
  const mirrors = def.mirrorable ? [false, true] : [false]
  for (const mirror of mirrors) for (const rot of rots) out.push({ rot, mirror })
  return out
}

export function isMining(def: ModuleDef): boolean {
  return def.site === "resource-patch"
}

/**
 * D52: ore coverage of the FIRST growth unit of a candidate mining outpost (0..1), or undefined if it can't grow or
 * the unit leaves the search window. A mine placed where its first expansion lands off-ore will deplete and be
 * unable to grow in place (seed 222: the red-line iron mine sat on the wide part of an irregular patch, and the only
 * growth direction led into a neck with no ore under the drills).
 */
function firstGrowthCoverage(s: PlacementSearch, td: TDef, ox: number, oy: number, end: "auto" | "head" | "tail" = "auto"): number | undefined {
  const cdef = s.req.def
  const spec = cdef.expand
  if (spec === undefined || spec.maxUnits < 1) return undefined
  const W = cdef.footprint.w
  const H = cdef.footprint.h
  const strip = growthStrip(cdef, 0, end)
  const r = transformRect(strip, W, H, td.t)
  const n = sum(s, "res", { x: ox + r.x, y: oy + r.y, w: r.w, h: r.h })
  if (n === undefined) return undefined
  return n / (r.w * r.h)
}

function tdefOf(def: ModuleDef, t: Transform): TDef {
  const d = t.rot === 0 && !t.mirror ? def : transformModule(def, t)
  const ports: TDef["ports"] = []
  for (const p of d.ports) {
    // M7c.8 (seed 11): pipe ports too. Without them a sulfur chain was placed with both fluid inputs facing a row of
    // built belts, and its water and crude lines searched the whole region for an entry that did not exist.
    if (p.kind !== "belt-in" && p.kind !== "belt-out" && p.kind !== "pipe-in" && p.kind !== "pipe-out") continue
    const dx = DX[math.floor(p.dir / 4)]
    const dy = DY[math.floor(p.dir / 4)]
    const sign = p.kind === "belt-in" || p.kind === "pipe-in" ? -1 : 1
    ports.push({ id: p.id, ox: math.floor(p.pos.x) + sign * dx, oy: math.floor(p.pos.y) + sign * dy, nx: sign * dx, ny: sign * dy, pipe: p.kind === "pipe-in" || p.kind === "pipe-out", item: p.item })
  }
  const faces = modulePipeRim(d)
  const carries = faces.length > 0 ? defPipeFluids(d) : {}
  const pipeRim = faces.map((f) => ({ ox: f.x, oy: f.y, dir: f.dir, fluid: carries[f.inside] }))
  return { t, def: d, ports, pipeRim, tunnelEnds: moduleTunnelEnds(d) }
}

function portFluidConflict(p: TDef["ports"][number], x: number, y: number, routes: Record<number, string>): boolean {
  for (let d = 0; d < 4; d++) {
    const dx = DX[d]
    const dy = DY[d]
    if (dx === -p.nx && dy === -p.ny) continue
    const fluid = routes[tkey(x + dx, y + dy)]
    if (fluid !== undefined && fluid !== p.item) return true
  }
  return false
}

function rimFluidConflict(td: TDef, x: number, y: number, pipes: Record<number, string>, terrain?: TerrainView): boolean {
  for (const q of td.pipeRim ?? []) {
    const nx = x + q.ox
    const ny = y + q.oy
    const fluid = pipes[pipeFaceKey(nx, ny, q.dir)]
    if (fluid !== undefined && fluid !== q.fluid) return true
    // Untracked live plumbing has neither a planned fluid nor a known segment extent.
    if (fluid === undefined && terrain?.untrackedFluidAt?.(nx, ny, q.dir) === true) return true
  }
  return false
}

/**
 * The fluid-port and rim checks for a module at its proposed position, against the routes that remain.
 * `growingModule`: that module's own routes (and the taps/merges hanging off them) are about to be ripped and
 * rerouted by the growth, so they cannot veto it; the check runs once with both maps built in one pass.
 */
export function moduleFluidBlocker(state: LayoutState, def: ModuleDef, origin: Vec, terrain?: TerrainView, growingModule?: string): string | undefined {
  if (state.routeOrder.length === 0 && terrain?.untrackedFluidAt === undefined) return undefined
  if (!def.ports.some((p) => p.kind === "pipe-in" || p.kind === "pipe-out") && modulePipeRim(def).length === 0) return undefined
  const skip: Record<string, boolean> = {}
  if (growingModule !== undefined) {
    const own: RouteId[] = []
    for (const rid of state.routeOrder) {
      const r = state.routes[rid]
      if (r !== undefined && (r.from?.module === growingModule || r.to.module === growingModule)) own.push(rid)
    }
    if (own.length > 0) for (const rid of dependentRoutes(state, own)) skip[rid] = true
  }
  const td = tdefOf(def, IDENTITY)
  const maps = routeFluidMaps(state, skip)
  for (const p of td.ports) {
    if (p.pipe && portFluidConflict(p, origin.x + p.ox, origin.y + p.oy, maps.tiles)) return `port-fluid: ${p.id} beside another fluid`
  }
  if (rimFluidConflict(td, origin.x, origin.y, maps.faces, terrain)) return "rim-fluid: module pipe beside incompatible or untracked plumbing"
  return undefined
}

/** B406: a route tunnel that `def`'s own undergrounds would cut at `origin`. */
function moduleTunnelBlocker(state: LayoutState, def: ModuleDef, origin: Vec): string | undefined {
  const ends = moduleTunnelEnds(def)
  if (ends.length === 0) return undefined
  const rid = tunnelCut(ends, origin, routeTunnelMaps(state))
  return rid === undefined ? undefined : `tunnel-cut: an underground of the module stands in the tunnel of ${rid}`
}

export function newPlacement(req: PlacementRequest): PlacementSearch {
  const tdefs: TDef[] = []
  for (const t of transformsOf(req.def)) tdefs.push(tdefOf(req.def, t))
  return {
    req,
    phase: req.def.site !== undefined ? "site" : "sat",
    ring: 0,
    target: req.def.site !== undefined ? undefined : req.center,
    radiusIdx: 0,
    tdefs,
    wx: 0,
    wy: 0,
    ww: 0,
    wh: 0,
    row: 0,
    sat: {},
    ti: 0,
    ci: 0,
    stride: 2,
    top: [],
    refine: [],
    ri: -1,
    work: 0,
    candidates: 0,
    trace: planTrace.sink !== undefined ? newPlacementAcc() : undefined,
  }
}

/** Whether a tile is a site point: water with land next to it (shore), or ore of the resource. */
export function patchKey(resource: string, p: { x1: number; y1: number; x2: number; y2: number }): string {
  return `${resource}:${p.x1},${p.y1},${p.x2},${p.y2}`
}

/**
 * B393: the D57 memory key of a patch with no room for module `def`. A patch too small for one size may still hold a
 * smaller one (the fallbacks), so "no room" is remembered per def; a plain `patchKey` entry still means no mine at all.
 */
export function deadKey(patch: string, def: ModuleDef): string {
  return `${patch}|${def.id}`
}

/** Tiles closer than this (Chebyshev) belong to one patch, as in `world/resources.ts`. */
const PATCH_JOIN = 2

/**
 * D57 (a, b): the connected patches of free ore of the mine's resource in the region: ore not under a structure, route,
 * reservation or another mine's claim (trees and rocks as the policy clears them). Patches with too little free ore
 * for the template's drill areas at `minOreCoverage` are left out. Ranked by distance to the request centre, a fresh
 * field (no mine of this resource on or next to it) `newField` tiles farther (the user, 2026-10-20). Returns the work.
 */
function buildPatches(s: PlacementSearch, state: LayoutState, terrain: TerrainView, policy: LayoutPolicy): number {
  const resource = s.req.def.anchor?.resource
  s.patches = []
  s.patchIdx = 0
  if (resource === undefined) return 1
  let need = 0
  for (const a of s.req.def.anchor?.miningAreas ?? []) need += math.ceil(policy.minOreCoverage * a.w * a.h)
  // Mines of this resource already in the layout: a patch on or next to one is not a fresh field.
  const mines: Rect[] = []
  for (const m of state.modules) if (m.id !== s.req.id && isMining(m.canonical) && m.canonical.anchor?.resource === resource) mines.push(inflate(m.rect, PATCH_JOIN + 1))
  const newField = policy.placement.newField ?? 0
  const c = s.req.center
  const found = freeOrePatches(state, terrain, policy, resource, s.req.region, s.req.id)
  for (const p of found.patches) {
    if (p.keys.length < need) continue
    const at = GROUND.nearestTile(p.keys, c)
    const near = math.sqrt((at.x - c.x) * (at.x - c.x) + (at.y - c.y) * (at.y - c.y))
    const { x1, y1, x2, y2 } = p
    const box = { x: x1, y: y1, w: x2 - x1 + 1, h: y2 - y1 + 1 }
    let fresh = true
    for (const r of mines) if (r.x < box.x + box.w && box.x < r.x + r.w && r.y < box.y + box.h && box.y < r.y + r.h) fresh = false
    s.patches.push({ key: patchKey(resource, { x1, y1, x2, y2 }), tiles: p.keys.length, x1, y1, x2, y2, rank: near + (fresh ? newField : 0), fresh, at })
  }
  s.patches.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.x1 !== b.x1 ? a.x1 - b.x1 : a.y1 - b.y1))
  return 1 + found.tiles / 8
}

/**
 * D57 (a, b) / P71 (a): the connected patches of free ore of `resource` in `region`: ore not under a structure, route,
 * reservation or another mine's claim (`owner`'s own claim is free; trees and rocks as the policy clears them). Tiles
 * closer than PATCH_JOIN belong to one patch. `tiles`: the ore tiles read (the search's work).
 */
export function freeOrePatches(state: LayoutState, terrain: TerrainView, policy: LayoutPolicy, resource: string, region: Rect, owner?: string): { patches: { keys: number[]; x1: number; y1: number; x2: number; y2: number }[]; tiles: number } {
  const treeHard = policy.obstacles.trees !== "clear"
  const rockHard = policy.obstacles.rocks !== "clear"
  const free = (x: number, y: number, k: number): boolean => {
    const b = terrain.block(x, y)
    if (b >= OWN || b === WATER || (b === TREE && treeHard) || (b === ROCK && rockHard)) return false
    return placementClaimConflict(state, k, owner) === undefined
  }
  const keys: number[] = []
  if (terrain.oreTiles !== undefined) {
    for (const k of terrain.oreTiles(resource, region)) keys.push(k)
  } else {
    for (let y = region.y; y < region.y + region.h; y++) for (let x = region.x; x < region.x + region.w; x++) if (terrain.ore(x, y) === resource) keys.push(tkey(x, y))
  }
  const isFree: Record<number, boolean> = {}
  for (const k of keys) if (free(keyX(k), keyY(k), k)) isFree[k] = true
  const patches: { keys: number[]; x1: number; y1: number; x2: number; y2: number }[] = []
  const seen: Record<number, boolean> = {}
  for (const k0 of keys) {
    if (!isFree[k0] || seen[k0]) continue
    seen[k0] = true
    const stack = [k0]
    const members: number[] = []
    let x1 = keyX(k0)
    let y1 = keyY(k0)
    let x2 = x1
    let y2 = y1
    while (stack.length > 0) {
      const k = stack.pop()!
      const x = keyX(k)
      const y = keyY(k)
      members.push(k)
      x1 = math.min(x1, x)
      y1 = math.min(y1, y)
      x2 = math.max(x2, x)
      y2 = math.max(y2, y)
      for (let dx = -PATCH_JOIN; dx <= PATCH_JOIN; dx++) {
        for (let dy = -PATCH_JOIN; dy <= PATCH_JOIN; dy++) {
          const j = tkey(x + dx, y + dy)
          if (isFree[j] && !seen[j]) {
            seen[j] = true
            stack.push(j)
          }
        }
      }
    }
    patches.push({ keys: members, x1, y1, x2, y2 })
  }
  return { patches, tiles: keys.length }
}

/**
 * P77 (a) (user-approved in-session 2026-12-19, "p77 sure"): the ore rate free patches of `resource` could deliver
 * (`patches`: tile keys of each, free by `freeOrePatches`), as `patchDrillCount` drills of `drill` per patch times
 * `perDrill` items/s. The drill grid sees only the patch's own tiles as ore and claimed ground as taken. Largest patches
 * first; stops once `enough` is reached (the caller only asks whether the demand is met), so a fresh field costs one
 * patch. `work`: `stepPatchSearch` units.
 */
export function freePatchRate(state: LayoutState, terrain: TerrainView, policy: LayoutPolicy, resource: string, patches: number[][], drill: EntityFacts, perDrill: number, enough: number): { rate: number; drills: number; searched: number; work: number } {
  const order = patches.map((keys, i) => ({ keys, i }))
  order.sort((a, b) => (a.keys.length !== b.keys.length ? b.keys.length - a.keys.length : a.i - b.i))
  let rate = 0
  let drills = 0
  let searched = 0
  let work = 0
  for (const { keys } of order) {
    if (rate >= enough) break
    const own: Record<number, boolean> = {}
    for (const k of keys) own[k] = true
    const view: TerrainView = {
      block: (x, y) => {
        const b = terrain.block(x, y)
        return b < OWN && placementClaimConflict(state, tkey(x, y)) !== undefined ? OWN : b
      },
      ore: (x, y) => {
        const o = terrain.ore(x, y)
        // The patch's own free tiles are its ore; the same ore elsewhere (taken, or another patch) is neither.
        return own[tkey(x, y)] === true ? resource : o === resource ? undefined : o
      },
    }
    const n = patchDrillCount(view, patchOfKeys(resource, keys), drill, policy.minOreCoverage)
    searched++
    work += n.work
    drills += n.drills
    rate += n.drills * perDrill
  }
  return { rate, drills, searched, work }
}

/** The window rect a patch is searched over (for its terrain stamp). */
function patchArea(p: SitePatch, margin: number): Rect {
  return { x: p.x1 - margin, y: p.y1 - margin, w: p.x2 - p.x1 + 1 + 2 * margin, h: p.y2 - p.y1 + 1 + 2 * margin }
}

/**
 * P142: whether ground leads from patch `p` to what the mine feeds (the connection's other end, else the centre).
 * Undefined while unknown ground must be looked at first (`s.wantGround`).
 */
function patchJoined(s: PlacementSearch, terrain: TerrainView, p: SitePatch): { joined?: boolean; work: number } {
  const rules = s.req.ground
  const seen = (s.joined ??= {})
  if (rules === undefined || p.at === undefined || seen[p.key] !== undefined) return { joined: seen[p.key] ?? true, work: 0 }
  let to: Vec | undefined
  for (const [, t] of pairs(s.req.targets)) if (to === undefined || tkey(math.floor((t as Vec).x), math.floor((t as Vec).y)) < tkey(math.floor(to.x), math.floor(to.y))) to = t as Vec
  const at = p.at
  const r = GROUND.groundBetween(terrain, at, to ?? s.req.center, rules)
  if (r.status === "unknown") {
    s.wantGround = r.chunks
    return { work: r.work }
  }
  seen[p.key] = r.status === "connected"
  if (r.status === "cut" && planTrace.sink !== undefined) traceEvent(`module ${s.req.id}: P142 no ground leads to the patch at ${at.x},${at.y}`)
  return { joined: seen[p.key], work: r.work }
}

/**
 * D57: starts the window search on the next ranked patch, skipping (c) those remembered as having no room under the
 * same terrain; fails once none is left. Returns the work.
 */
function nextPatch(s: PlacementSearch, state: LayoutState, terrain: TerrainView, policy: LayoutPolicy): number {
  let used = 0
  if (s.patches === undefined) used += buildPatches(s, state, terrain, policy)
  const list = s.patches!
  while (s.patchIdx! < list.length) {
    const p = list[s.patchIdx!]
    s.patchIdx = s.patchIdx! + 1
    s.patchesTried = (s.patchesTried ?? 0) + 1
    used++
    if (terrain.stamp !== undefined) {
      // Review: each entry against the current stamp (a stale plain entry must not hide a current per-def one).
      const plain = s.req.dead?.[p.key]
      const sized = s.req.dead?.[deadKey(p.key, s.req.def)]
      if (plain !== undefined || sized !== undefined) {
        const stamp = terrain.stamp(patchArea(p, maxDim(s)))
        if (plain === stamp || sized === stamp) continue
      }
    }
    const g = patchJoined(s, terrain, p)
    used += g.work
    if (g.joined === undefined) {
      s.patchIdx = s.patchIdx! - 1
      s.patchesTried = s.patchesTried! - 1
      return used
    }
    if (!g.joined) continue
    // Module centres anywhere over the patch's box (and half a footprint past it).
    const r = math.ceil(math.max(p.x2 - p.x1 + 1, p.y2 - p.y1 + 1) / 2) + 1
    s.patch = { ...p, r }
    s.target = { x: math.floor((p.x1 + p.x2 + 1) / 2), y: math.floor((p.y1 + p.y2 + 1) / 2) }
    s.radiusIdx = 0
    startWindow(s, state, policy)
    return used
  }
  // B393 (fx8 seed 222 g107): no known patch holds the mine at this size (every candidate of a 24-drill strip failed
  // ore coverage on the remains of two patches, while smaller mines fitted). Try the next smaller one on every patch.
  const fallbacks = s.req.fallbacks ?? []
  const fi = s.fallbackIdx ?? 0
  if (fi < fallbacks.length) {
    useFallback(s, fallbacks[fi])
    s.fallbackIdx = fi + 1
    if (planTrace.sink !== undefined) traceEvent(`module ${s.req.id}: B393 no patch holds the mine; trying ${fallbacks[fi].id}`)
    return used + 1
  }
  s.phase = "failed"
  const ore = s.req.def.anchor?.resource
  const sizes = fallbacks.length > 0 ? `, ${fallbacks.length + 1} mine sizes` : ""
  // P142: ore no route can get to is no ore: the search for it goes on elsewhere (D62).
  let cut = 0
  for (const p of list) if (s.joined?.[p.key] === false) cut++
  const apart = cut > 0 ? `; ${cut} cut off by water (P142)` : ""
  s.failure = list.length === cut ? planFailure("no-patch", `no free ${ore ?? "ore"} patch in the region${sizes}${apart}`, ore) : planFailure("no-position", `no feasible position (${s.patchesTried ?? 0} of ${list.length} patches tried${sizes}${apart})`, ore)
  s.reason = s.failure.reason
  if (s.trace !== undefined) finishTrace(s, state, terrain, policy)
  return used
}

/** B393: the search starts over with a smaller variant of its mine: every patch again, at the new size. */
function useFallback(s: PlacementSearch, def: ModuleDef): void {
  s.req = { ...s.req, def }
  s.tdefs = transformsOf(def).map((t) => tdefOf(def, t))
  s.patches = undefined
  s.patchIdx = undefined
  s.patch = undefined
  s.patchesTried = 0
  s.target = undefined
  s.radiusIdx = 0
  s.best = undefined
  s.crowded = undefined
  s.egress = undefined
  s.egressOk = undefined
  s.phase = "site"
}

/**
 * D57 (c): a patch with no room is remembered under its terrain stamp, unless a module this plan placed (not fixed:
 * not built) lies over it: then it is full only for this plan.
 */
function noteDeadPatch(s: PlacementSearch, state: LayoutState, terrain: TerrainView): void {
  const p = s.patch
  if (p === undefined || terrain.stamp === undefined) return
  const area = patchArea(p, maxDim(s))
  for (const m of state.modules) {
    if (m.fixed || m.id === s.req.id) continue
    if (m.rect.x < area.x + area.w && area.x < m.rect.x + m.rect.w && m.rect.y < area.y + area.h && area.y < m.rect.y + m.rect.h) return
  }
  s.deadFound ??= {}
  s.deadFound[deadKey(p.key, s.req.def)] = terrain.stamp(area)
}

/**
 * The patch a finished mining placement stands on: its D57 key and the window rect whose terrain stamp identifies it.
 * A later failure that proves this site useless (its power line cannot reach) remembers it under the same key and the
 * stamp of the same rect, exactly as `noteDeadPatch` does for a patch with no room.
 */
export function placedPatch(s: PlacementSearch): { key: string; area: Rect } | undefined {
  const p = s.patch
  if (s.phase !== "done" || p === undefined) return undefined
  return { key: p.key, area: patchArea(p, maxDim(s)) }
}

function sitePoint(def: ModuleDef, terrain: TerrainView, x: number, y: number): boolean {
  if (def.site === "shore") {
    if (!isWet(terrain, x, y)) return false
    for (let d = 0; d < 4; d++) {
      const b = terrain.block(x + DX[d], y + DY[d])
      if (b !== WATER && b !== UNKNOWN && b !== CLIFF) return true
    }
    return false
  }
  return terrain.ore(x, y) === def.anchor?.resource
}

/**
 * M6: search radii around the target; resource-patch modules (mining outposts) get one more, up to
 * OUTPOST_FAR_RADIUS (within the plan's region): the ore near the core runs out once several clusters mine it.
 */
const OUTPOST_FAR_RADIUS = 192

/** M7c.8: site targets (shores) a placement searches around before it fails (agent guess; each is a full window scan). */
const MAX_SITE_TARGETS = 4

/** M7c.8: whether `p` lies in the window already searched around a dead site target (its largest radius). */
function inDeadSite(s: PlacementSearch, policy: LayoutPolicy, p: Vec): boolean {
  if (s.deadSites === undefined) return false
  let R = 0
  for (const r of radii(s, policy)) R = math.max(R, r)
  for (const d of s.deadSites) if (math.abs(p.x - d.x) <= R && math.abs(p.y - d.y) <= R) return true
  return false
}
function radii(s: PlacementSearch, policy: LayoutPolicy): number[] {
  // D57: a mine searches one window over the patch it is trying.
  if (s.patch !== undefined) return [s.patch.r]
  if (s.req.def.site === undefined) return s.radii ??= wideRadii(policy.searchRadii, s.req.center, s.req.region)
  if (s.req.def.site !== "resource-patch") return policy.searchRadii
  const last = policy.searchRadii[policy.searchRadii.length - 1] ?? 0
  return last >= OUTPOST_FAR_RADIUS ? policy.searchRadii : [...policy.searchRadii, OUTPOST_FAR_RADIUS]
}

/**
 * B187 (seed 44444 g212): a module without a site searches past the policy's radii, doubling, until a window covers the
 * plan region. A goal's retries widen its region (×1.5 an attempt), but the placement stopped at the last policy radius
 * (96): once the base filled that disc an 85-tile engine cell found no position on any attempt. A wider window is only
 * scanned when every smaller one had no feasible position, so plans that fit near the centre cost the same.
 */
export function wideRadii(base: number[], center: Vec, region: Rect): number[] {
  const reach = math.max(center.x - region.x, region.x + region.w - center.x, center.y - region.y, region.y + region.h - center.y)
  const out = [...base]
  let last = out[out.length - 1] ?? 0
  if (last <= 0) return out
  while (last < reach) {
    last = math.min(last * 2, math.ceil(reach))
    out.push(last)
  }
  return out
}

function maxDim(s: PlacementSearch): number {
  let m = 0
  for (const td of s.tdefs) m = math.max(m, td.def.footprint.w, td.def.footprint.h)
  return m
}

/** B26: an expandable non-mining module: the length of its whole growth band (0 if it can't grow or is a mine). */
function ownGrowthLength(def: ModuleDef): number {
  const spec = def.expand
  if (spec === undefined || spec.maxUnits < 1 || isMining(def)) return 0
  return spec.maxUnits * (spec.axis === "x" ? spec.unit.footprint.w : spec.unit.footprint.h)
}

/**
 * B26 / M7: the length of the growth band `evaluate` scores (`growthBandUnits` units on the end `tryExpand` grows), 0 for
 * a mine or a module that can't grow. Was the whole band up to `maxUnits`: a blue-pack assembler row (~300 tiles of
 * growth) made a 711×224 window at the smallest radius, rebuilt for every re-placement.
 */
function scoredGrowthLength(def: ModuleDef, policy: LayoutPolicy): number {
  const spec = def.expand
  if (spec === undefined || spec.maxUnits < 1 || isMining(def)) return 0
  const units = math.min(spec.maxUnits, policy.placement.growthBandUnits ?? spec.maxUnits)
  return units * (spec.axis === "x" ? spec.unit.footprint.w : spec.unit.footprint.h)
}

/** The window's margin around the scanned square: the largest footprint, its corridor ring and its scored growth band. */
function windowMargin(s: PlacementSearch, policy: LayoutPolicy): number {
  return maxDim(s) + policy.corridor.preferred + 4 + scoredGrowthLength(s.req.def, policy) + policy.corridor.min
}

/**
 * B26: the near band of every other expandable module (its first `growthBandUnits` growth units, on the end
 * `tryExpand` grows), inside the window. Mines are left out: their room to grow is already a hard claim (D52 (3)).
 */
function nearBandTiles(s: PlacementSearch, state: LayoutState, policy: LayoutPolicy): Record<number, boolean> {
  const out: Record<number, boolean> = {}
  const units = policy.placement.growthBandUnits ?? 0
  if (units <= 0 || (policy.placement.growthBand ?? 0) <= 0) return out
  for (const m of state.modules) {
    const c = m.canonical
    // Partners (P28) are exempt as from the soft claim: their feed ports sit at this growing end.
    if (m.id === s.req.id || (s.req.softExempt ?? {})[m.id] || m.minePlan !== undefined || c.expand === undefined || c.expand.maxUnits < 1) continue
    const n = math.min(units, c.expand.maxUnits)
    for (let i = 0; i < n; i++) {
      const r = transformRect(growthStrip(c, i, "auto"), c.footprint.w, c.footprint.h, m.transform)
      const x1 = math.max(m.origin.x + r.x, s.wx)
      const y1 = math.max(m.origin.y + r.y, s.wy)
      const x2 = math.min(m.origin.x + r.x + r.w, s.wx + s.ww)
      const y2 = math.min(m.origin.y + r.y + r.h, s.wy + s.wh)
      for (let x = x1; x < x2; x++) for (let y = y1; y < y2; y++) out[tkey(x, y)] = true
    }
  }
  return out
}

/**
 * B45: the lane end (approach tile) of every belt port in the layout that no route uses yet, except module `except`'s,
 * inside `area`. A later route must still reach it, so a new module must not wall it in.
 */
export function openPortEnds(state: LayoutState, except: string | undefined, area?: Rect): LaneEnd[] {
  const out: LaneEnd[] = []
  for (const m of state.modules) {
    if (m.id === except) continue
    for (const p of m.def.ports) {
      const pipe = p.kind === "pipe-in" || p.kind === "pipe-out"
      if (!pipe && p.kind !== "belt-in" && p.kind !== "belt-out") continue
      const o = portOutside(m, p)
      if (state.routeOcc[tkey(o.x, o.y)] !== undefined) continue
      const a = portLaneEnd(m, p)
      // B45/B57: a pipe port's lane must stay open too. A pipe port has no transport-belt lane reservation (the planner
      // reserves `portTag` for belt lanes), so a pipe counts as open unless its outside tile already feeds a route.
      if (!pipe && state.reserved[tkey(a.x, a.y)] !== portTag(m.id, p.id)) continue
      if (area !== undefined && !rectContains(area, a.x, a.y)) continue
      if (pipe && p.item !== undefined) a.fluid = p.item
      out.push(a)
    }
  }
  return out
}

/**
 * B57: how far an underground may jump on a lane's way out: the `transport-belt` tier's underground (game data, 5). A
 * lane walled in by one belt or a short claim is not sealed: the router goes under it.
 */
export const LANE_HOP = 5

/**
 * B157 phase 3: a pipe-to-ground span's reach (`max_underground_distance`, vanilla 10). A pipe lane may pass under a
 * band wider than a belt's 5 tiles; judging it with `LANE_HOP` rejected valid pipe ports.
 */
export const PIPE_LANE_HOP = 10

/** Work units per node an egress check searches (a node's residual moves cost about a quarter of a placement unit). */
const EGRESS_WORK = 0.25
/** Crowded best spots (`egressGate`) a placement search rescans past before it takes the best unchecked. */
const EGRESS_RETRIES = 6

/**
 * B57: what a lane's way out may go under (an underground's span): anything but a module or unknown ground; and, as the
 * router, not along another underground's span on the same line (seed 11: a pocket "led out" along a route's spans).
 */
export interface LaneHop {
  under: (this: void, x: number, y: number) => boolean
  max: number
  state?: LayoutState
  /** B364: pipe-to-ground hops: they may not overlap another pipe span on their line (the router's `pipeSpanAt`). */
  pipe?: boolean
}

/** B57: an underground from (x, y) heading `d` to (ex, ey) overlaps no other underground on its line. */
function spanFree(state: LayoutState | undefined, x: number, y: number, ex: number, ey: number, d: number, pipe?: boolean): boolean {
  if (state === undefined) return true
  const a = d % 2 === 1 ? math.min(x, ex) : math.min(y, ey)
  const b = d % 2 === 1 ? math.max(x, ex) : math.max(y, ey)
  // B364 (`b361full` seed 11): a pipe lane hopped under a water line's pipe-to-ground span on the same column; the router
  // can't (its end would pair with that span), so a lane the check called open was a 12-tile pocket.
  return spanConflicts(state, pipe === true ? pipeLine(x, y, d % 2) : lineKey(x, y, d), a, b).length === 0
}

/**
 * B45: a way out of a port lane ending at `start`: a path over `free` ground (and, with `hop`, undergrounds under what
 * `hop.under` allows, as the router's seal check) to a tile `need` steps (Manhattan) away, or undefined if the lane is
 * walled in (seed 222, D54: the power plant's coal mine, its claim and its margin sealed the labs' pack input, and every
 * later production plan failed on "no path").
 * With `goal`, reaching it (or a tile next to it) also counts: a lane to a partner in the same pocket is not sealed.
 * B57: farthest-first (a bucket per distance), not breadth-first: on open ground it walks about `need` tiles straight
 * out, so a far `need` stays cheap, and it only explores a whole pocket when the lane is in one (8 steps let a 112-tile
 * pocket through on seed 555555 and a 221-tile one on seed 11).
 */
export function laneWayOut(start: LaneEnd, free: (this: void, x: number, y: number) => boolean, need: number, hop?: LaneHop, goal?: Vec, work?: { n: number }): Vec[] | undefined {
  // B85: states are (tile, heading), as the router's seal check has them: a belt goes on or turns left or right (never
  // back), and an underground runs straight along the heading, from where the belt is. A tile-only flood let a lane turn
  // round in a one-wide dead end, or dive sideways from the lane end, under a belt there (seed 5480563: lab cluster 3's
  // red assembler faced into such a pocket; every lane check passed it, and the router found it sealed).
  // M7: moves are tried in place (no table per move); `work` counts the states expanded.
  const from: Record<number, number> = {}
  const buckets: number[][] = [[]]
  const k0 = tkey(start.x, start.y)
  for (let h = 0; h < 4; h++) {
    if (start.out !== undefined && h !== start.out) continue
    from[k0 * 4 + h] = -1
    buckets[0].push(k0 * 4 + h)
  }
  const path = (st: number): Vec[] => {
    const out: Vec[] = []
    for (let at = st; at !== -1; at = from[at]) out.push({ x: keyX(math.floor(at / 4)), y: keyY(math.floor(at / 4)) })
    return out
  }
  let top = 0
  /** Takes the move from `st` onto (x, y) heading `d` (an underground's exit at (ex, ey) first); the new state, or -1. */
  const move = (st: number, cx: number, cy: number, x: number, y: number, d: number, ex?: number, ey?: number): number => {
    const ns = tkey(x, y) * 4 + d
    if (from[ns] !== undefined || !free(x, y)) return -1
    if (ex !== undefined && ey !== undefined) {
      const es = tkey(ex, ey) * 4 + d
      if (from[es] !== undefined || !free(ex, ey) || !spanFree(hop!.state, cx, cy, ex, ey, d, hop!.pipe)) return -1
      from[es] = st
      from[ns] = es
    } else from[ns] = st
    const dist = math.abs(x - start.x) + math.abs(y - start.y)
    if (dist >= need || (goal !== undefined && math.abs(x - goal.x) + math.abs(y - goal.y) <= 1)) return -2 - ns
    const bk = buckets[dist]
    if (bk === undefined) buckets[dist] = [ns]
    else bk.push(ns)
    if (dist > top) top = dist
    return ns
  }
  while (top >= 0) {
    const st = buckets[top]?.pop()
    if (st === undefined) {
      top--
      continue
    }
    if (work !== undefined) work.n++
    const h = st % 4
    const cx = keyX(math.floor(st / 4))
    const cy = keyY(math.floor(st / 4))
    // A step on or to either side; then (with `hop`) the undergrounds straight on: the exit 2..max tiles on, over tiles
    // it may go under, and its exit belt feeds the tile straight on.
    let hops = 0
    if (hop !== undefined) {
      for (let n = 2; n <= hop.max; n++) {
        if (!hop.under(cx + DX[h] * (n - 1), cy + DY[h] * (n - 1))) break
        hops = n - 1
      }
    }
    for (let j = 0; j < 3 + hops; j++) {
      let r: number
      if (j < 3) {
        const nd = j === 0 ? h : j === 1 ? (h + 1) % 4 : (h + 3) % 4
        r = move(st, cx, cy, cx + DX[nd], cy + DY[nd], nd)
      } else {
        const n = j - 1
        const ex = cx + DX[h] * n
        const ey = cy + DY[h] * n
        r = move(st, cx, cy, ex + DX[h], ey + DY[h], h, ex, ey)
      }
      if (r <= -2) return path(-2 - r)
    }
  }
  return undefined
}

/** B85: a lane end, and the heading a belt leaves it with (away from its module); undefined: any. */
export interface LaneEnd extends Vec {
  out?: number
  /** B364: a pipe port's fluid: its lane may not lead through another fluid's line or port moat. */
  fluid?: string
}

/** B85: the direction index (DX/DY) of a unit step, or undefined. */
export function stepDir(dx: number, dy: number): number | undefined {
  for (let d = 0; d < 4; d++) if (DX[d] === dx && DY[d] === dy) return d
  return undefined
}

/** B85: the lane end of port `p` of module `m` (its approach tile), heading out of the module. */
export function portLaneEnd(m: PlacedModule, p: Port): LaneEnd {
  const o = portOutside(m, p)
  const a = portApproach(m, p)
  return { x: a.x, y: a.y, out: stepDir(a.x - o.x, a.y - o.y) }
}

/**
 * B51 / B57: the ground a lane of port `tag` may lead out over in a layout (not a module, route, mine claim or another
 * port's reservation; trees and rocks pass), and what its undergrounds may go under (anything but a module). `ring`: the tile is
 * a module's margin ring that is closed to it.
 */
export function layoutLaneGround(state: LayoutState, terrain: TerrainView, tag: string, pipe?: { conflicts: Record<number, boolean>; hop: number }): { free: (this: void, x: number, y: number) => boolean; ring: (this: void, k: number) => boolean; hop: LaneHop } {
  const protectedLane = laneTag(tag)
  // B85: a module's margin ring is own ground once built (reserved by the faction): not a way out. B613: except for a belt
  // where the view opens the rings to belts (`TerrainView.belt`, B439), as the router reads them.
  const margins = pipe !== undefined || terrain.belt === undefined ? layoutMargins(state) : undefined
  const ring = (k: number): boolean => margins !== undefined && margins[k] === true
  const conflicts = pipe?.conflicts
  const free = (x: number, y: number): boolean => {
    const k = tkey(x, y)
    // B157: a pipe may not lead out through another fluid's line or port moat, not even on its own port reservation.
    if (conflicts !== undefined && conflicts[k] === true) return false
    if (laneClaimConflict(state, k, tag, protectedLane) !== undefined) return false
    const r = state.reserved[k]
    if (r === tag || r === protectedLane) return true
    if (ring(k)) return false
    const b = (pipe === undefined ? terrain.belt?.(x, y) : undefined) ?? terrain.block(x, y)
    return b === FREE || b === TREE || b === ROCK
  }
  const under = (x: number, y: number): boolean => {
    const o = state.occ[tkey(x, y)]
    return !(o !== undefined && string.sub(o, 1, 2) === "m:") && terrain.block(x, y) !== UNKNOWN
  }
  return { free, ring, hop: { under, max: pipe?.hop ?? LANE_HOP, state, pipe: pipe !== undefined } }
}

/** B57: the reservation tag of a protected lane's way out (a plan keeps it clear; see plan.ts `guardLanes`). */
export { laneTag }

/**
 * B51: the belt inputs of module `id` not in `fed` whose lane (from the approach tile) no longer leads `need` steps out
 * over ground a route could use (`layoutLaneGround`).
 */
export function sealedInputs(state: LayoutState, terrain: TerrainView, id: string, fed: Record<string, boolean>, need: number): string[] {
  const m = findModule(state, id)
  const out: string[] = []
  if (m === undefined) return out
  const routes = fluidRouteMap(state)
  const conflicts: Record<string, Record<number, boolean>> = {}
  for (const p of m.def.ports) {
    if ((p.kind !== "belt-in" && p.kind !== "pipe-in") || fed[p.id]) continue
    let pipe: { conflicts: Record<number, boolean>; hop: number } | undefined
    if (p.kind === "pipe-in" && p.item !== undefined) pipe = { conflicts: (conflicts[p.item] ??= fluidConflicts(state, p.item, routes)), hop: PIPE_LANE_HOP }
    const g = layoutLaneGround(state, terrain, portTag(m.id, p.id), pipe)
    if (!laneLeadsOut(portLaneEnd(m, p), g.free, need, g.hop)) out.push(p.id)
  }
  return out
}

export function laneLeadsOut(start: LaneEnd, free: (this: void, x: number, y: number) => boolean, need: number, hop?: LaneHop, goal?: Vec, work?: { n: number }): boolean {
  return laneWayOut(start, free, need, hop, goal, work) !== undefined
}

/**
 * B45: whether `blocked` walls in an open port lane that leads out without it. B57: each lane's way out is found once
 * (`openPorts[].path`); only a candidate that touches it is checked again.
 */
function sealsPortLane(s: PlacementSearch, state: LayoutState | undefined, blocked: Rect, need: number, moats?: CandidateMoats): boolean {
  const ports = s.openPorts ?? []
  for (const p of ports) {
    if (p.ok === undefined) wayOutWithout(s, state, p, need)
    // B364: a pipe lane is also walled in by the candidate's ports of another fluid (their moat: a plain pipe beside one
    // joins it), up to a tile beyond the footprint ring.
    const pipeMoat = p.fluid !== undefined && moats !== undefined && moats.sig !== "" ? moats : undefined
    const reach = pipeMoat !== undefined ? inflate(blocked, 1) : blocked
    if (!p.ok || !rectsOverlap(p.box!, reach)) continue
    const cut = (x: number, y: number): boolean => {
      if (rectContains(blocked, x, y)) return true
      const f = pipeMoat?.tiles[tkey(x, y)]
      return f !== undefined && f !== p.fluid
    }
    let touches = false
    for (const t of p.path!) if (cut(t.x, t.y)) touches = true
    if (!touches) continue
    p.sealedBy ??= {}
    const key = `${blocked.x},${blocked.y},${blocked.w},${blocked.h}${pipeMoat !== undefined ? `|${pipeMoat.sig}` : ""}`
    let sealed = p.sealedBy[key]
    if (sealed === undefined) {
      sealed = laneWayOut(p, laneFree(s, state, blocked, p.fluid, pipeMoat), need, laneHop(s, state, blocked, p.fluid !== undefined)) === undefined
      p.sealedBy[key] = sealed
    }
    if (sealed) return true
  }
  return false
}

/** B364: a candidate's pipe-port moats (outside tile and its four neighbours, by fluid) and a key for them. */
export interface CandidateMoats {
  tiles: Record<number, string>
  sig: string
}

export function candidateMoats(ports: { ox: number; oy: number; pipe: boolean; item?: string }[], ox: number, oy: number): CandidateMoats {
  const tiles: Record<number, string> = {}
  let sig = ""
  for (const p of ports) {
    if (!p.pipe || p.item === undefined) continue
    const x = ox + p.ox
    const y = oy + p.oy
    sig += `${x},${y},${p.item};`
    tiles[tkey(x, y)] = p.item
    for (let d = 0; d < 4; d++) tiles[tkey(x + DX[d], y + DY[d])] = p.item
  }
  return { tiles, sig }
}

/** B45: a port lane's way out with no candidate in it (`p.path`, `p.ok`, and its bounds `p.box`). */
function wayOutWithout(s: PlacementSearch, state: LayoutState | undefined, p: NonNullable<PlacementSearch["openPorts"]>[number], need: number): void {
  p.path = laneWayOut(p, laneFree(s, state, undefined, p.fluid), need, laneHop(s, state, undefined, p.fluid !== undefined))
  p.ok = p.path !== undefined
  if (p.path === undefined) return
  let x1 = math.huge
  let y1 = math.huge
  let x2 = -math.huge
  let y2 = -math.huge
  for (const t of p.path) {
    x1 = math.min(x1, t.x)
    y1 = math.min(y1, t.y)
    x2 = math.max(x2, t.x)
    y2 = math.max(y2, t.y)
  }
  p.box = { x: x1, y: y1, w: x2 - x1 + 1, h: y2 - y1 + 1 }
}

/** B45 / B85: ground a lane may lead out over in the window: not hard, not a placed module's margin ring, not `blocked`. */
function laneFree(s: PlacementSearch, state: LayoutState | undefined, blocked?: Rect, fluid?: string, moats?: CandidateMoats): (this: void, x: number, y: number) => boolean {
  const margins = state !== undefined ? layoutMargins(state) : {}
  // B364: a pipe lane may not lead through another fluid's line or port moat (the router's `pipeClear`).
  let conflicts: Record<number, boolean> | undefined
  if (fluid !== undefined && state !== undefined) {
    s.laneConflicts ??= {}
    conflicts = s.laneConflicts[fluid] ??= fluidConflicts(state, fluid)
  }
  return (x, y) => {
    const k = tkey(x, y)
    if (margins[k] === true || (sum(s, "hard", { x, y, w: 1, h: 1 }) ?? 0) !== 0) return false
    if (blocked !== undefined && rectContains(blocked, x, y)) return false
    if (conflicts !== undefined && conflicts[k] === true) return false
    const f = moats?.tiles[k]
    return f === undefined || f === fluid
  }
}

/** B57: a lane's undergrounds go under anything but a module (or `blocked`). */
function laneHop(s: PlacementSearch, state: LayoutState | undefined, blocked?: Rect, pipe?: boolean): LaneHop {
  return { under: (x, y) => (sum(s, "mods", { x, y, w: 1, h: 1 }) ?? 0) === 0 && (blocked === undefined || !rectContains(blocked, x, y)), max: pipe === true ? PIPE_LANE_HOP : LANE_HOP, state, pipe }
}

function rectsOverlap(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

/**
 * B57 (seed 11): each of the candidate's own belt ports must have a lane that leads out past its own footprint, or to
 * its connection's target (the iron mine for green science faced into a 221-tile pocket; only one tile of clearance
 * was checked).
 */
function ownLanesOut(s: PlacementSearch, state: LayoutState, policy: LayoutPolicy, td: TDef, ox: number, oy: number): boolean {
  const need = policy.placement.portEscape ?? 0
  if (need <= 0) return true
  const rect = { x: ox, y: oy, w: td.def.footprint.w, h: td.def.footprint.h }
  // B85: the candidate's own margin ring and the placed modules' rings are own ground once built: not a way out.
  const ring = inflate(rect, 1)
  const margins = layoutMargins(state)
  for (const p of td.ports) {
    // B157 phase 3: a pipe port's lane is judged with the pipe's own rules: no other fluid's route or port moat, and a
    // pipe-to-ground span of 10, not a belt's 5. The conflicts are built once per fluid item per placement.
    const pipe = p.pipe
    let conflicts: Record<number, boolean> | undefined
    if (pipe && p.item !== undefined) {
      const cache = (s.fluidConflicts ??= {})
      conflicts = cache[p.item] ??= fluidConflicts(state, p.item, s.fluidRoutes)
    }
    const free = (x: number, y: number): boolean =>
      !rectContains(ring, x, y) && !margins[tkey(x, y)] && (sum(s, "hard", { x, y, w: 1, h: 1 }) ?? 0) === 0 && (conflicts === undefined || conflicts[tkey(x, y)] !== true)
    const hop = laneHop(s, state, rect, pipe)
    // Reaching the port's connection (its target) is enough: the partner may share the pocket.
    if (!laneLeadsOut({ x: ox + p.ox + p.nx, y: oy + p.oy + p.ny, out: stepDir(p.nx, p.ny) }, free, need, hop, s.req.targets[p.id])) return false
  }
  return true
}

/**
 * Seed 11 g104: the ground the candidate's belts may leave over: what a route may use (not hard, not the candidate's
 * footprint). Unlike the lane checks, modules' margin rings count: in a compact cluster they are the corridors the
 * router lays belts in (with them out, every compact spot read as crowded and the seed 11 production replay failed).
 */
function egressGround(s: PlacementSearch, state: LayoutState, td: TDef, ox: number, oy: number): EgressGround {
  const rect = { x: ox, y: oy, w: td.def.footprint.w, h: td.def.footprint.h }
  const free = (x: number, y: number): boolean => !rectContains(rect, x, y) && (sum(s, "hard", { x, y, w: 1, h: 1 }) ?? 0) === 0
  const under = (x: number, y: number): boolean => !rectContains(rect, x, y) && (sum(s, "mods", { x, y, w: 1, h: 1 }) ?? 0) === 0
  return { free, under, hop: LANE_HOP }
}

/** B57: `ownLanesOut`, only for a candidate that would become the best (a flood per port is too dear for every one). */
function sealGate(s: PlacementSearch, state: LayoutState, policy: LayoutPolicy, td: TDef, ox: number, oy: number): boolean {
  if (!ownLanesOut(s, state, policy, td, ox, oy)) {
    reject(s, "own-lane-sealed", ox, oy)
    return false
  }
  // A spot overlapping one whose belts could not all leave together shares its pocket (`egressGate`).
  for (const c of s.crowded ?? []) {
    if (rectsOverlap(c, { x: ox, y: oy, w: td.def.footprint.w, h: td.def.footprint.h })) {
      reject(s, "ports-crowded", ox, oy)
      return false
    }
  }
  return true
}

/**
 * Seed 11 g104: the scan's best must let all its belt ports leave together, no two belts sharing a tile, to
 * `portEgress` tiles out or to their connections' targets (`egress.ts`). Dear (a flood of that box per port), so only
 * the final choice is checked, in budgeted steps (`egressStep`). True: go ahead with the best. False: the check is
 * running, or the best was crowded and the radius is being scanned again without it. After `EGRESS_RETRIES` crowded
 * spots the best is taken unchecked (the router's rip-ups and re-placements remain).
 */
function egressGate(s: PlacementSearch, policy: LayoutPolicy): boolean {
  const ring = policy.placement.portEgress ?? 0
  const best = s.best!
  if (ring <= 0 || (s.crowded?.length ?? 0) >= EGRESS_RETRIES) return true
  const td = s.tdefs[best.ti]
  const key = `${best.ti}:${best.ox},${best.oy}`
  if (s.egressOk === key) return true
  const belts = td.ports.filter((p) => !p.pipe)
  if (belts.length < 2) return true
  const starts: Vec[] = []
  const targets: Vec[] = []
  for (const p of belts) {
    starts.push({ x: best.ox + p.ox + p.nx, y: best.oy + p.oy + p.ny })
    const t = s.req.targets[p.id]
    if (t !== undefined) targets.push(t)
  }
  const rect = { x: best.ox, y: best.oy, w: td.def.footprint.w, h: td.def.footprint.h }
  s.egress = { key, job: newEgress(starts, inflate(rect, ring), targets) }
  return false
}

/** Steps the running egress check for about `budget` work units; on its verdict, accepts the best or rescans. */
function egressStep(s: PlacementSearch, state: LayoutState, budget: number): number {
  const e = s.egress!
  const best = s.best!
  const td = s.tdefs[best.ti]
  const n = stepEgress(e.job, egressGround(s, state, td, best.ox, best.oy), math.max(1, math.floor(budget / EGRESS_WORK)))
  if (!e.job.done) return n * EGRESS_WORK
  s.egress = undefined
  if (e.job.paths >= e.job.starts.length) {
    s.egressOk = e.key
    return n * EGRESS_WORK
  }
  reject(s, "ports-crowded", best.ox, best.oy)
  ;(s.crowded ??= []).push({ x: best.ox, y: best.oy, w: td.def.footprint.w, h: td.def.footprint.h })
  s.best = undefined
  s.ti = 0
  s.ci = 0
  s.stride = 2
  s.ruledStride = undefined
  s.top = []
  s.refine = []
  s.ri = -1
  return n * EGRESS_WORK
}

/** M7c.8: whether a pipe port's connection comes from farther than the largest search radius from the target. */
function remotePipe(s: PlacementSearch, policy: LayoutPolicy): boolean {
  const rs = radii(s, policy)
  // B187: measured against the policy's radii, not the wider ones a module without room falls back to.
  const far = rs[(s.req.def.site === undefined ? math.min(rs.length, policy.searchRadii.length) : rs.length) - 1] ?? 0
  const t = s.target
  if (t === undefined) return false
  for (const td of s.tdefs) {
    for (const p of td.ports) {
      const src = p.pipe ? s.req.targets[p.id] : undefined
      if (src !== undefined && math.abs(src.x - t.x) + math.abs(src.y - t.y) > far) return true
    }
    return false
  }
  return false
}

function startWindow(s: PlacementSearch, state: LayoutState, policy: LayoutPolicy): void {
  // M7d.5 g198: a pipe stands on its port's outside tile and joins every neighbour. A fluid route of another kind one
  // tile beside that tile seals the port (a built crude line beside a new oil complex's water port), so record which
  // fluid each existing fluid route carries once per placement, not per candidate.
  s.fluidRoutes ??= fluidRouteMap(state)
  const R = radii(s, policy)[s.radiusIdx]
  s.ruledStride = undefined
  if (s.radiusIdx === 0) s.ruledR = undefined
  // B26: an expandable module's own scored growth band (and its corridor ring) must fit in the window.
  const M = windowMargin(s, policy)
  const t = s.target!
  s.wx = math.max(t.x - R - M, s.req.region.x)
  s.wy = math.max(t.y - R - M, s.req.region.y)
  s.ww = math.min(t.x + R + M, s.req.region.x + s.req.region.w) - s.wx
  s.wh = math.min(t.y + R + M, s.req.region.y + s.req.region.h) - s.wy
  s.row = 0
  s.sat = {}
  s.band = nearBandTiles(s, state, policy)
  s.openPorts = openPortEnds(state, s.req.id, { x: s.wx, y: s.wy, w: s.ww, h: s.wh })
  // Only the layers this module can query: `sum` reads a missing layer as 0, and every rejection that needs a layer
  // (mining's ore/res, a shore's water, an expandable module's gblock) gets it here. The window SAT is a big share of
  // placement work, and a non-mining, non-shore, non-expandable row uses three of the nine.
  const def = s.req.def
  const mining = isMining(def)
  const layers: string[] = ["hard", "clear", "mods", "soft"]
  if (mining || policy.protectOre) layers.push("ore")
  if (mining) layers.push("res")
  if (def.site === "shore" || def.anchor?.wet !== undefined) layers.push("water")
  if (s.band !== undefined) layers.push("band")
  if (!mining && def.expand !== undefined && def.expand.maxUnits > 0 && (policy.placement.growthBlocked ?? 0) > 0) layers.push("gblock")
  if (policy.organic !== undefined && (policy.placement.crowding ?? 0) > 0) layers.push("busy")
  s.satLayers = layers
  for (const l of layers) {
    const a: number[] = []
    for (let i = 0; i < s.ww + 1; i++) a.push(0)
    s.sat[l] = a
  }
  s.ti = 0
  s.ci = 0
  // Large windows (a remote module's radius 96 search) coarse-scan at stride 4: the refine pass around the coarse top
  // covers the immediate neighbourhood, and a coarse pass with nothing feasible falls back to stride 2, then 1. Fluid
  // modules keep stride 2: their pipe ports need a spot whose side lanes are free, the pocket is narrow, and a coarse
  // grid can pick a site that later re-placement cannot replace (replay m7-seed11-g154-a1's oil complex).
  const simple = s.req.def.ports.every((p) => p.kind !== "pipe-in" && p.kind !== "pipe-out")
  s.stride = simple && R >= 64 ? 4 : 2
  s.top = []
  s.refine = []
  s.ri = -1
  s.phase = "sat"
}

function keepTop(s: PlacementSearch, ti: number, score: number, ox: number, oy: number): void {
  const TOP_K = 3
  let list = s.top[ti]
  if (list === undefined) {
    list = []
    s.top[ti] = list
  }
  list.push({ score, ox, oy })
  list.sort((a, b) => a.score - b.score)
  if (list.length > TOP_K) list.pop()
}

/** Builds one row of the summed-area tables (only the layers `startWindow` selected). */
function satRow(s: PlacementSearch, state: LayoutState, terrain: TerrainView, policy: LayoutPolicy): void {
  const y = s.wy + s.row
  const W = s.ww + 1
  const resource = s.req.def.anchor?.resource
  const treeHard = policy.obstacles.trees !== "clear"
  const rockHard = policy.obstacles.rocks !== "clear"
  const clearTree = policy.router.clearTree
  const clearRock = policy.router.clearRock
  const clearPole = policy.obstacles.poleEvict ?? 0
  const aHard = s.sat.hard
  const aOre = s.sat.ore
  const aClear = s.sat.clear
  const aWater = s.sat.water
  const aMods = s.sat.mods
  const aRes = s.sat.res
  const aSoft = s.sat.soft
  const aBand = s.sat.band
  const aGblock = s.sat.gblock
  const aBusy = s.sat.busy
  const band = s.band ?? {}
  // B26: tiles where this module's own growth would be refused (`tryExpand`'s checks), for expandable non-mining modules.
  const ownGrowth = ownGrowthLength(s.req.def) > 0
  const oreBlocks = policy.protectOre && !isMining(s.req.def)
  const wantOre = aOre !== undefined || aRes !== undefined || (aGblock !== undefined && oreBlocks)
  const treeBlocks = policy.obstacles.trees !== "clear"
  const rockBlocks = policy.obstacles.rocks !== "clear"
  const self = s.req.id
  const softTiles = state.soft
  const exempt = s.req.softExempt ?? {}
  const occ = state.occ
  const reserved = state.reserved
  const routeOcc = state.routeOcc
  const mine = state.mine ?? {}
  let hard = 0
  let ores = 0
  let clear = 0
  let water = 0
  let mods = 0
  let res = 0
  let soft = 0
  let nearBand = 0
  let gblock = 0
  let busy = 0
  const base = (s.row + 1) * W
  const prev = base - W
  aHard[base] = 0
  aClear[base] = 0
  aMods[base] = 0
  if (aOre !== undefined) aOre[base] = 0
  if (aWater !== undefined) aWater[base] = 0
  if (aRes !== undefined) aRes[base] = 0
  if (aSoft !== undefined) aSoft[base] = 0
  if (aBand !== undefined) aBand[base] = 0
  if (aGblock !== undefined) aGblock[base] = 0
  if (aBusy !== undefined) aBusy[base] = 0
  for (let i = 0; i < s.ww; i++) {
    const x = s.wx + i
    const k = tkey(x, y)
    const b = terrain.block(x, y)
    // B37: a pole line's tile is clearable ground (the line is evicted and re-poled), at `obstacles.poleEvict`.
    const pole = isPoleTag(occ[k])
    const o = pole ? undefined : occ[k]
    if (b >= OWN || (b === TREE && treeHard) || (b === ROCK && rockHard) || o !== undefined || reserved[k] !== undefined || routeOcc[k] !== undefined || (mine[k] !== undefined && mine[k] !== s.req.id)) hard++
    const ore = wantOre ? terrain.ore(x, y) : undefined
    if (ore !== undefined) {
      if (aOre !== undefined) ores++
      if (aRes !== undefined && ore === resource) res++
    }
    if (b === TREE) clear += clearTree
    else if (b === ROCK) clear += clearRock + (terrain.clearCost?.(x, y) ?? 0)
    if (pole) clear += clearPole
    else if (aWater !== undefined && b === WATER && (terrain.wet === undefined || terrain.wet(x, y))) water++
    if (o !== undefined && string.sub(o, 1, 2) === "m:") mods++
    if (aSoft !== undefined && softTiles !== undefined && softTiles[k] !== undefined && !exempt[softTiles[k]]) soft++
    if (aBand !== undefined && band[k]) nearBand++
    // D90: the base's own stuff around a candidate (modules and their claims, routes, reservations, built entities).
    if (aBusy !== undefined && (b === OWN || occ[k] !== undefined || routeOcc[k] !== undefined || reserved[k] !== undefined)) busy++
    if (
      aGblock !== undefined &&
      ownGrowth &&
      ((b !== FREE && !(b === TREE && !treeBlocks) && !(b === ROCK && !rockBlocks)) ||
        o !== undefined ||
        routeOcc[k] !== undefined ||
        reserved[k] !== undefined ||
        (mine[k] !== undefined && mine[k] !== self) ||
        (softTiles !== undefined && softTiles[k] !== undefined && softTiles[k] !== self) ||
        (oreBlocks && ore !== undefined))
    )
      gblock++
    const j = base + i + 1
    const p = prev + i + 1
    aHard[j] = aHard[p] + hard
    aClear[j] = aClear[p] + clear
    aMods[j] = aMods[p] + mods
    if (aOre !== undefined) aOre[j] = aOre[p] + ores
    if (aWater !== undefined) aWater[j] = aWater[p] + water
    if (aRes !== undefined) aRes[j] = aRes[p] + res
    if (aSoft !== undefined) aSoft[j] = aSoft[p] + soft
    if (aBand !== undefined) aBand[j] = aBand[p] + nearBand
    if (aGblock !== undefined) aGblock[j] = aGblock[p] + gblock
    if (aBusy !== undefined) aBusy[j] = aBusy[p] + busy
  }
  s.row++
}

/** Sum of a layer over a world rect; undefined if the rect leaves the window. */
function sum(s: PlacementSearch, layer: string, r: Rect): number | undefined {
  const x1 = r.x - s.wx
  const y1 = r.y - s.wy
  const x2 = x1 + r.w
  const y2 = y1 + r.h
  if (x1 < 0 || y1 < 0 || x2 > s.ww || y2 > s.wh) return undefined
  const a = s.sat[layer]
  // A search saved before the layer existed (old storage) has no table for it.
  if (a === undefined) return 0
  const W = s.ww + 1
  return a[y2 * W + x2] - a[y1 * W + x2] - a[y2 * W + x1] + a[y1 * W + x1]
}

/** Why `evaluate` last rejected a candidate, and the features it last scored (plan traces; plain upvalue writes). */
let why = ""
let lastF: CandidateFeatures | undefined

/** Rejects a candidate: the trace's `why` and the search's failure certificate (counts and one sample per reason). */
function reject(s: PlacementSearch, reason: string, ox: number, oy: number): undefined {
  why = reason
  s.rejections ??= {}
  const finding = s.rejections[reason]
  if (finding === undefined) s.rejections[reason] = { count: 1, sample: { x: ox, y: oy } }
  else finding.count++
  return undefined
}

export function placementFailureCertificate(s: PlacementSearch): Record<string, { count: number; sample: Vec }> {
  return s.rejections ?? {}
}

/**
 * M7c.8 (seed 11): whether a shore module's only hard tiles are water on its `anchor.wet` tiles (entity-free tiles
 * that may stand in water). The lake's straight shore was used up and the rest curves, so a sixth steam block found
 * no rectangle of land beside a 2x3 strip of water; its pump column may now hang over the water.
 */
function wetOnly(s: PlacementSearch, def: ModuleDef, rect: Rect, hard: number | undefined): boolean {
  const wet = def.anchor?.wet
  if (wet === undefined || hard === undefined) return false
  const water = sum(s, "water", rect)
  if (water !== hard) return false
  let n = 0
  for (const w of wet) n += sum(s, "water", { x: rect.x + w.x, y: rect.y + w.y, w: w.w, h: w.h }) ?? 0
  return n === water
}

function evaluate(s: PlacementSearch, policy: LayoutPolicy, td: TDef, ox: number, oy: number, state: LayoutState): { score: number; coverage: number; clear: number } | undefined {
  const def = td.def
  const rect = { x: ox, y: oy, w: def.footprint.w, h: def.footprint.h }
  if (!rectContains(s.req.region, rect.x, rect.y) || !rectContains(s.req.region, rect.x + rect.w - 1, rect.y + rect.h - 1)) {
    return reject(s, "region", ox, oy)
  }
  const hard = sum(s, "hard", rect)
  if (hard !== 0 && !wetOnly(s, def, rect, hard)) {
    return reject(s, "hard", ox, oy)
  }
  for (const a of s.req.avoid ?? []) {
    if (rect.x < a.x + a.w && a.x < rect.x + rect.w && rect.y < a.y + a.h && a.y < rect.y + rect.h) {
      return reject(s, "avoid", ox, oy)
    }
  }
  const mining = isMining(def)
  // M7b: a module anchored to a resource (a pumpjack field) stands on its own wells.
  if (policy.protectOre && !mining && def.anchor?.resource === undefined && sum(s, "ore", rect) !== 0) {
    return reject(s, "ore", ox, oy)
  }
  if (sum(s, "mods", inflate(rect, policy.corridor.min)) !== 0) {
    return reject(s, "corridor", ox, oy)
  }
  const clear = sum(s, "clear", rect)!
  if (clear > policy.obstacles.maxClearCost) {
    return reject(s, "clear-cost", ox, oy)
  }
  if (def.site === "shore") {
    for (const w of def.anchor?.water ?? []) {
      const wr = { x: ox + w.x, y: oy + w.y, w: w.w, h: w.h }
      if (sum(s, "water", wr) !== w.w * w.h) {
        return reject(s, "shore", ox, oy)
      }
    }
  }
  let coverage = 1
  if (mining) {
    let have = 0
    let all = 0
    for (const a of def.anchor?.miningAreas ?? []) {
      const area = { x: ox + a.x, y: oy + a.y, w: a.w, h: a.h }
      const n = sum(s, "res", area)
      if (n === undefined || n < policy.minOreCoverage * a.w * a.h) {
        return reject(s, "coverage", ox, oy)
      }
      // B6: a drill mines every ore in its area; a second ore would clog the single-item line (D23).
      if (sum(s, "ore", area)! !== n) {
        return reject(s, "foreign-ore", ox, oy)
      }
      have += n
      all += a.w * a.h
    }
    coverage = all > 0 ? have / all : 1
  }
  // D52: a mine that can't expand in place is a dead end. Hard: an expandable outpost's first growth unit must still
  // have some ore (seed 222: the rotated red-line iron mine sat on the patch's right edge, its growth led off-ore, it
  // depleted and could not grow). Soft (below): prefer sites with more growth ore.
  let growthCoverage: number | undefined
  if (mining) {
    // D52/OutpostPlanner: the mine may grow at either end, so both ends count — it is a dead end only if neither has
    // ore. `def` is the transformed def (expand dropped); the expand spec lives on the canonical request def.
    const tailCov = firstGrowthCoverage(s, td, ox, oy, "tail")
    const headCov = firstGrowthCoverage(s, td, ox, oy, "head")
    const cands = present(tailCov, headCov)
    if (cands.length > 0) {
      growthCoverage = Math.max(...cands)
      if ((s.req.def.expand?.maxUnits ?? 0) > 0 && growthCoverage === 0) {
        return reject(s, "no-growth-ore", ox, oy)
      }
    }
  }
  // B26: the same for any expandable module that is not a mine: how many units of its own growth band (on the end
  // `tryExpand` grows) are clear of what `tryExpand` refuses — terrain, ore, other modules and their corridor ring,
  // routes, port reservations, interaction tiles, mine and soft claims. Near units past the first refused one count too.
  let growthBlocked: number | undefined
  const spec = s.req.def.expand
  if (!mining && spec !== undefined && spec.maxUnits > 0 && (policy.placement.growthBlocked ?? 0) > 0) {
    const cdef = s.req.def
    // Only the near band counts (the units growth needs first, `growthBandUnits`): asking every unit up to the cap
    // to be clear (a smelter's is 20 tiles deep) pulled whole clusters apart on the plan replays.
    const want = math.min(spec.maxUnits, policy.placement.growthBandUnits ?? spec.maxUnits)
    let clearUnits = 0
    for (let i = 0; i < want; i++) {
      const r = transformRect(growthStrip(cdef, i, "auto"), cdef.footprint.w, cdef.footprint.h, td.t)
      const wr = { x: ox + r.x, y: oy + r.y, w: r.w, h: r.h }
      const g = sum(s, "gblock", wr)
      const near = sum(s, "mods", inflate(wr, policy.corridor.min))
      if (g === undefined || g > 0 || near === undefined || near > 0) break
      clearUnits++
    }
    growthBlocked = want - clearUnits
  }
  let portDist = 0
  let facingAway = 0
  for (const p of td.ports) {
    const x = ox + p.ox
    const y = oy + p.oy
    if (sum(s, "hard", { x, y, w: 1, h: 1 }) !== 0) {
      return reject(s, "port-blocked", ox, oy)
    }
    // Port clearance: the tile beyond the outside tile is not another module or blocked, so the port has a lane out.
    if (sum(s, "hard", { x: x + p.nx, y: y + p.ny, w: 1, h: 1 }) !== 0 || sum(s, "mods", { x: x + p.nx, y: y + p.ny, w: 1, h: 1 }) !== 0) {
      return reject(s, "port-lane", ox, oy)
    }
    // M7d.5 g198: a pipe on the port's outside tile joins all four neighbours, so another fluid's route beside that tile
    // seals the port. The port tile itself is its own pipe; the other three directions must be another fluid's free.
    if (p.pipe && s.fluidRoutes !== undefined && portFluidConflict(p, x, y, s.fluidRoutes)) return reject(s, "port-fluid", ox, oy)
    if (policy.protectOre && sum(s, "ore", { x, y, w: 1, h: 1 }) !== 0 && !mining) portDist += policy.router.oreTile
    const t = s.req.targets[p.id]
    if (t === undefined) continue
    // M7c.8: a pipe tile costs `pipePort` belt tiles: a fluid line cannot rip or side-load its way through a built
    // block, and its undergrounds cannot pass under modules (seed 11: a plastic chain 100 tiles inside the base).
    portDist += (math.abs(t.x - x) + math.abs(t.y - y)) * (p.pipe ? policy.placement.pipePort ?? 1 : 1)
    if (p.nx * (t.x - x) + p.ny * (t.y - y) < 0) facingAway++
  }
  // B295: no other fluid route beside a plain pipe on the module's edge (it would join that line).
  if (s.fluidFaces !== undefined && rimFluidConflict(td, ox, oy, s.fluidFaces)) return reject(s, "rim-fluid", ox, oy)
  // B406: nor an underground end of the module inside a route's tunnel (it would cut it).
  const ends = (td.tunnelEnds ??= moduleTunnelEnds(td.def))
  if (ends.length > 0) {
    s.tunnels ??= routeTunnelMaps(state)
    if (tunnelCut(ends, { x: ox, y: oy }, s.tunnels) !== undefined) return reject(s, "tunnel-cut", ox, oy)
  }
  // B45: nor wall in another module's unconnected port lane (its margin ring reads as own ground to later plans).
  const escape = policy.placement.portEscape ?? 0
  if (escape > 0 && sealsPortLane(s, state, inflate(rect, 1), escape, candidateMoats(td.ports, ox, oy))) {
    return reject(s, "port-sealed", ox, oy)
  }
  const adjacent = sum(s, "mods", inflate(rect, policy.corridor.preferred + 1)) ?? 0
  const inner = sum(s, "mods", inflate(rect, policy.corridor.preferred)) ?? 0
  // D90 / P67 step 1: on an organic base the search centre is its growth front (`organicFront`), and a candidate pays
  // for crowding.
  const centerDist = manhattan({ x: ox + def.footprint.w / 2, y: oy + def.footprint.h / 2 }, s.req.center)
  let crowding: number | undefined
  const organic = policy.organic
  if (organic !== undefined) {
    const ring = policy.placement.crowdRing ?? 0
    if (ring > 0 && (policy.placement.crowding ?? 0) > 0) {
      // The ring clipped to the window (a candidate at its edge measures what the window holds).
      const o = inflate(rect, ring)
      const x1 = math.max(o.x, s.wx)
      const y1 = math.max(o.y, s.wy)
      const outer = { x: x1, y: y1, w: math.min(o.x + o.w, s.wx + s.ww) - x1, h: math.min(o.y + o.h, s.wy + s.wh) - y1 }
      const area = outer.w * outer.h - rect.w * rect.h
      const taken = (sum(s, "busy", outer) ?? 0) - (sum(s, "busy", rect) ?? 0)
      crowding = area > 0 ? math.max(0, taken) / area : 0
    }
  }
  const f: CandidateFeatures = {
    centerDist,
    portDist,
    facingAway,
    clearCost: clear,
    adjacent,
    exactGap: adjacent - inner,
    coverage,
    growthCoverage,
    softClaim: sum(s, "soft", rect) ?? 0,
    growthBand: sum(s, "band", rect) ?? 0,
    growthBlocked,
    crowding,
  }
  lastF = f
  return { score: packingScorer(policy.packing)(f, policy), coverage, clear }
}

/** Point `i` of ring `r` around `c`, in scan order: the top and bottom rows by x (alternating), then the sides by y. */
function ringPoint(c: Vec, r: number, i: number): Vec {
  if (r === 0) return { x: c.x, y: c.y }
  const row = 2 * (2 * r + 1)
  if (i < row) return { x: c.x - r + math.floor(i / 2), y: i % 2 === 0 ? c.y - r : c.y + r }
  const j = i - row
  return { x: j % 2 === 0 ? c.x - r : c.x + r, y: c.y - r + 1 + math.floor(j / 2) }
}

/** Advances a placement search by about `budget` work units. Returns the work used. */
export function stepPlacement(s: PlacementSearch, state: LayoutState, terrain: TerrainView, policy: LayoutPolicy, budget: number): number {
  if (s.fluidFaces === undefined) {
    s.fluidFaces = routePipeFluids(state)
    if (s.fluidPipes !== undefined || s.tdefs.some((td) => td.pipeRim?.some((q) => q.dir === undefined) === true)) {
      s.tdefs = s.tdefs.map((td) => tdefOf(s.req.def, td.t))
      s.fluidPipes = undefined
    }
  }
  let used = 0
  while (used < budget && s.wantGround === undefined && (s.phase === "site" || s.phase === "sat" || s.phase === "scan")) {
    if (s.phase === "site" && isMining(s.req.def)) {
      used += nextPatch(s, state, terrain, policy)
    } else if (s.phase === "site") {
      const r = siteStep(s, state, terrain, policy, budget - used)
      used += r.used
      if (r.stop) break
    } else if (s.phase === "sat") {
      if (s.ww <= 0 && s.row === 0 && s.sat.hard === undefined) startWindow(s, state, policy)
      if (s.row >= s.wh) {
        s.phase = "scan"
        continue
      }
      satRow(s, state, terrain, policy)
      used += (s.ww * (s.satLayers?.length ?? LAYERS.length)) / (2 * LAYERS.length)
    } else if (s.egress !== undefined) used += egressStep(s, state, budget - used)
    else if (s.ri >= 0) used += refineStep(s, state, policy)
    else if (s.ti >= s.tdefs.length) passEnd(s, state, terrain, policy)
    else used += scanStep(s, state, policy)
  }
  s.work += used
  return used
}

/**
 * The site phase of a non-mining module: ring by ring around the centre, the nearest shore tile or ore tile of the
 * resource. Only points whose window (`startWindow`: the target ± the largest radius and margin, clipped to the region)
 * still meets the region count: the rings are clipped to that box. Half a work unit a tile checked, as `satRow` (B53:
 * r / 2 a ring of 8r tiles let one planner tick scan ~16× its budget; a region with no water spun at ~50 ms a tick).
 * `stop`: the step ends here (the search failed, or the budget ran out mid-ring).
 */
function siteStep(s: PlacementSearch, state: LayoutState, terrain: TerrainView, policy: LayoutPolicy, budget: number): { used: number; stop: boolean } {
  let used = 0
  const c = s.req.center
  const r = s.ring
  const reg = s.req.region
  let reach = 0
  for (const R of radii(s, policy)) reach = math.max(reach, R)
  reach += windowMargin(s, policy)
  const bx1 = reg.x - reach
  const by1 = reg.y - reach
  const bx2 = reg.x + reg.w - 1 + reach
  const by2 = reg.y + reg.h - 1 + reach
  const maxR = math.min(math.max(reg.w, reg.h), math.max(c.x - bx1, bx2 - c.x, c.y - by1, by2 - c.y))
  if (r > maxR) {
    s.phase = "failed"
    s.failure = planFailure("no-site", `no ${s.req.def.site} site in the region`, s.req.def.site)
    s.reason = s.failure.reason
    if (s.trace !== undefined) finishTrace(s, state, terrain, policy)
    return { used, stop: true }
  }
  // Resumes the ring where the last step stopped; half a work unit a point checked.
  let found: Vec | undefined
  const n = r === 0 ? 1 : 8 * r
  let i = s.ringIdx ?? 0
  while (i < n && found === undefined && used < budget) {
    const p = ringPoint(c, r, i)
    i++
    if (p.x < bx1 || p.x > bx2 || p.y < by1 || p.y > by2) continue
    used += 0.5
    if (sitePoint(s.req.def, terrain, p.x, p.y) && !inDeadSite(s, policy, p)) found = p
  }
  if (found === undefined && i < n) {
    s.ringIdx = i
    return { used, stop: true }
  }
  s.ringIdx = undefined
  used += 0.5
  s.ring++
  if (found !== undefined) {
    s.target = found
    startWindow(s, state, policy)
  }
  return { used, stop: false }
}

/** `radii(s, policy)[s.radiusIdx]`; perf: a mine's one radius without a new list per candidate. */
function scanRadius(s: PlacementSearch, policy: LayoutPolicy): number {
  if (s.patch !== undefined && s.radiusIdx === 0) return s.patch.r
  return radii(s, policy)[s.radiusIdx]
}

/** `sum` over the rect (x, y, w, h) without building it (perf: `precheck` runs per candidate). */
function sumAt(s: PlacementSearch, layer: string, x: number, y: number, w: number, h: number): number | undefined {
  const x1 = x - s.wx
  const y1 = y - s.wy
  const x2 = x1 + w
  const y2 = y1 + h
  if (x1 < 0 || y1 < 0 || x2 > s.ww || y2 > s.wh) return undefined
  const a = s.sat[layer]
  if (a === undefined) return 0
  const W = s.ww + 1
  return a[y2 * W + x2] - a[y1 * W + x2] - a[y2 * W + x1] + a[y1 * W + x1]
}

/** Scores the next candidate of the scan: transform `ti`, origin `ci` every `stride` tiles around the target. */
/**
 * The cheap first checks of `evaluate` (region, hard/wet, avoid, ore, corridor). `scanStep`/`refineStep` run them before
 * the full evaluation: in a dense plan most candidates die here (96% of one 213k-candidate module), and the ports,
 * coverage and growth checks afterwards are not cheap.
 */
function precheck(s: PlacementSearch, policy: LayoutPolicy, td: TDef, ox: number, oy: number): string | undefined {
  const def = td.def
  const fw = def.footprint.w
  const fh = def.footprint.h
  const reg = s.req.region
  if (!rectContains(reg, ox, oy) || !rectContains(reg, ox + fw - 1, oy + fh - 1)) return "region"
  const hard = sumAt(s, "hard", ox, oy, fw, fh)
  if (hard !== 0 && (def.anchor?.wet === undefined || !wetOnly(s, def, { x: ox, y: oy, w: fw, h: fh }, hard))) return "hard"
  const avoid = s.req.avoid
  if (avoid !== undefined) {
    for (const a of avoid) {
      if (ox < a.x + a.w && a.x < ox + fw && oy < a.y + a.h && a.y < oy + fh) return "avoid"
    }
  }
  if (policy.protectOre && !isMining(def) && def.anchor?.resource === undefined && sumAt(s, "ore", ox, oy, fw, fh) !== 0) return "ore"
  const m = policy.corridor.min
  if (sumAt(s, "mods", ox - m, oy - m, fw + 2 * m, fh + 2 * m) !== 0) return "corridor"
  return undefined
}

/**
 * B639 (user, in-session 2026-12-31): moves the cursor past origins that were refused already. A finer grid, and a wider
 * window, is scanned only when every origin of the one before was refused, and what refuses an origin does not depend on
 * either: with no room in the base one placement tried the same origins at up to three grids in each of its windows.
 */
function skipRuledOut(s: PlacementSearch, R: number, n: number): void {
  const step = s.stride
  const coarse = s.ruledStride !== undefined ? s.ruledStride / step : 0
  const inner = s.ruledR ?? -1
  while (s.ci < n * n) {
    const i = s.ci % n
    const j = math.floor(s.ci / n)
    if (math.abs(j * step - R) <= inner && math.abs(i * step - R) <= inner) {
      // To the first origin of this row past the window before.
      s.ci += math.min(n, math.floor((R + inner) / step) + 1) - i
    } else if (coarse > 1 && i % coarse === 0 && j % coarse === 0) s.ci++
    else return
  }
}

function scanStep(s: PlacementSearch, state: LayoutState, policy: LayoutPolicy): number {
  // The square of origins scanned at the current radius: its side in candidates (perf: no result table per candidate).
  const R = scanRadius(s, policy)
  const n = math.floor((2 * R + 1 - 1) / s.stride) + 1
  const td = s.tdefs[s.ti]
  const t = s.target!
  skipRuledOut(s, R, n)
  if (s.ci >= n * n) {
    s.ci = 0
    s.ti++
    return 1
  }
  const cx = (s.ci % n) * s.stride
  const cy = math.floor(s.ci / n) * s.stride
  const ox = t.x - R + cx - math.floor(td.def.footprint.w / 2)
  const oy = t.y - R + cy - math.floor(td.def.footprint.h / 2)
  const why = precheck(s, policy, td, ox, oy)
  const e = why !== undefined ? reject(s, why, ox, oy) : evaluate(s, policy, td, ox, oy, state)
  s.candidates = (s.candidates ?? 0) + 1
  if (s.trace !== undefined) traceCandidate(s, s.ti, ox, oy, e?.score)
  if (e !== undefined) {
    if ((s.best === undefined || e.score < s.best.score - 1e-9) && sealGate(s, state, policy, td, ox, oy)) s.best = { score: e.score, ti: s.ti, ox, oy, coverage: e.coverage, clear: e.clear }
    if (s.stride >= 2) keepTop(s, s.ti, e.score, ox, oy)
  }
  s.ci++
  if (s.ci >= n * n) {
    s.ci = 0
    s.ti++
  }
  return 1
}


/** Scores the next refine candidate (±1 around the coarse pass's best); past the last, ends the pass. */
function refineStep(s: PlacementSearch, state: LayoutState, policy: LayoutPolicy): number {
  if (s.ri >= s.refine.length) {
    s.ti = s.tdefs.length
    s.ri = -1
    s.refine = []
    s.stride = 0
    return 0
  }
  const c = s.refine[s.ri]
  const td = s.tdefs[c.ti]
  const why = precheck(s, policy, td, c.ox, c.oy)
  const e = why !== undefined ? reject(s, why, c.ox, c.oy) : evaluate(s, policy, td, c.ox, c.oy, state)
  s.candidates = (s.candidates ?? 0) + 1
  if (s.trace !== undefined) traceCandidate(s, c.ti, c.ox, c.oy, e?.score)
  if (e !== undefined && (s.best === undefined || e.score < s.best.score - 1e-9) && sealGate(s, state, policy, td, c.ox, c.oy)) s.best = { score: e.score, ti: c.ti, ox: c.ox, oy: c.oy, coverage: e.coverage, clear: e.clear }
  s.ri++
  return 1
}

/**
 * Every transform scanned: refine around the coarse pass's best, or scan every origin when the coarse grid had nothing
 * feasible; then place the best, or widen the radius, or try the next patch, or fail.
 */
function passEnd(s: PlacementSearch, state: LayoutState, terrain: TerrainView, policy: LayoutPolicy): void {
  if (s.stride >= 2 && s.best !== undefined) {
    // Refine around the coarse top: ±1 from a stride-2 pass, ±(stride-1) from a stride-4 one, so the true best inside
    // the coarse cell is still seen.
    const seen: Record<string, boolean> = {}
    const dmax = s.stride - 1
    for (let ti = 0; ti < s.tdefs.length; ti++) {
      for (const c of s.top[ti] ?? []) {
        for (let dx = -dmax; dx <= dmax; dx++) {
          for (let dy = -dmax; dy <= dmax; dy++) {
            const key = `${ti}:${c.ox + dx},${c.oy + dy}`
            if ((dx === 0 && dy === 0) || seen[key]) continue
            seen[key] = true
            s.refine.push({ ti, ox: c.ox + dx, oy: c.oy + dy })
          }
        }
      }
    }
    s.ri = 0
    return
  }
  if (s.stride > 2) {
    // Nothing feasible on the coarse grid: try the finer grid before scanning every origin.
    s.ruledStride = s.stride
    s.stride = 2
    s.ti = 0
    s.ci = 0
    return
  }
  if (s.stride === 2) {
    // Still nothing feasible on the stride-2 grid: scan every origin before widening the radius.
    s.ruledStride = 2
    s.stride = 1
    s.ti = 0
    s.ci = 0
    return
  }
  if (s.best !== undefined && s.radiusIdx + 1 < math.min(radii(s, policy).length, policy.searchRadii.length) && remotePipe(s, policy)) {
    // M7c.8: a pipe port fed from beyond every search radius (a remote oil field) looks at every radius: the nearest
    // room is often deep in a built block, and `pipePort` prefers the base edge facing the source. Only the policy's
    // radii: B187's wider ones are for a module with no room at all.
    s.radiusIdx++
    startWindow(s, state, policy)
  } else if (s.best !== undefined) {
    if (!egressGate(s, policy)) return
    const td = s.tdefs[s.best.ti]
    s.result = {
      id: moduleId(s.req.id),
      canonical: s.req.def,
      def: td.def,
      transform: td.t,
      origin: { x: s.best.ox, y: s.best.oy },
      rect: { x: s.best.ox, y: s.best.oy, w: td.def.footprint.w, h: td.def.footprint.h },
    }
    s.phase = "done"
    if (s.trace !== undefined) finishTrace(s, state, terrain, policy)
  } else if (s.radiusIdx + 1 < radii(s, policy).length) {
    s.ruledR = scanRadius(s, policy)
    s.radiusIdx++
    startWindow(s, state, policy)
  } else if (s.patch === undefined && s.req.def.site !== undefined && s.req.def.site !== "resource-patch" && (s.deadSites?.length ?? 0) + 1 < MAX_SITE_TARGETS) {
    // M7c.8: no room around the nearest site (seed 11: the base lake's shore was built out by six steam blocks, and
    // power#7 failed 8 plans "no feasible position" with other lakes in the region). The ring search goes on past the
    // windows already searched, to the next site point.
    s.deadSites ??= []
    s.deadSites.push(s.target!)
    s.target = undefined
    s.radiusIdx = 0
    s.phase = "site"
  } else if (s.patch !== undefined) {
    // B50 / D57: no room on this patch (seed 3333: the home field was built out): remember it, try the next one.
    noteDeadPatch(s, state, terrain)
    s.patch = undefined
    s.target = undefined
    s.radiusIdx = 0
    s.phase = "site"
  } else {
    s.phase = "failed"
    s.failure = planFailure("no-position", "no feasible position", s.req.def.anchor?.resource)
    s.reason = s.failure.reason
    if (s.trace !== undefined) finishTrace(s, state, terrain, policy)
  }
}

// ---------------------------------------------------------------------------------------------------------
// Decision trace (planner/trace.ts): only runs while a tool has `planTrace.sink` set.

function tname(t: Transform): string {
  return `r${t.rot}${t.mirror ? "m" : ""}`
}

function traceCandidate(s: PlacementSearch, ti: number, ox: number, oy: number, score: number | undefined): void {
  const acc = s.trace!
  if (score !== undefined) {
    noteFeasible(acc, ti, ox, oy, score)
    return
  }
  const def = s.tdefs[ti].def
  noteReject(acc, why, ti, ox, oy, manhattan({ x: ox + def.footprint.w / 2, y: oy + def.footprint.h / 2 }, s.req.center))
}

/** The first tile of `r` where `test` holds, described. */
function firstTile(state: LayoutState, terrain: TerrainView, r: Rect, test: (this: void, x: number, y: number) => boolean): string | undefined {
  for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++) if (test(x, y)) return `${x},${y}: ${describeTile(state, terrain, x, y)}`
  return undefined
}

/** What rules out a rejected candidate, in words (re-derived from the layout and terrain, like `satRow` does). */
function rejectBlocker(s: PlacementSearch, state: LayoutState, terrain: TerrainView, policy: LayoutPolicy, reason: string, td: TDef, ox: number, oy: number): string {
  const def = td.def
  const rect = { x: ox, y: oy, w: def.footprint.w, h: def.footprint.h }
  const treeHard = policy.obstacles.trees !== "clear"
  const rockHard = policy.obstacles.rocks !== "clear"
  const hard = (x: number, y: number): boolean => {
    const k = tkey(x, y)
    const b = terrain.block(x, y)
    return b >= OWN || (b === TREE && treeHard) || (b === ROCK && rockHard) || placementClaimConflict(state, k, s.req.id) !== undefined
  }
  const isMod = (x: number, y: number): boolean => {
    const o = state.occ[tkey(x, y)]
    return o !== undefined && string.sub(o, 1, 2) === "m:"
  }
  if (reason === "hard") return `blocked at ${firstTile(state, terrain, rect, hard) ?? "?"}`
  if (reason === "ore") return `ore at ${firstTile(state, terrain, rect, (x, y) => terrain.ore(x, y) !== undefined) ?? "?"}`
  if (reason === "corridor") return `module within ${policy.corridor.min} tiles at ${firstTile(state, terrain, inflate(rect, policy.corridor.min), isMod) ?? "?"}`
  if (reason === "clear-cost") return `clearing cost over ${policy.obstacles.maxClearCost}`
  if (reason === "region") return "footprint leaves the planning region"
  if (reason === "avoid") return "overlaps an avoided rectangle (old footprint or the request's avoid list)"
  if (reason === "port-blocked" || reason === "port-lane") {
    for (const p of td.ports) {
      const x = ox + p.ox + (reason === "port-lane" ? p.nx : 0)
      const y = oy + p.oy + (reason === "port-lane" ? p.ny : 0)
      if (hard(x, y) || (reason === "port-lane" && isMod(x, y))) return `port ${p.id} ${reason === "port-lane" ? "lane" : "outside tile"} at ${x},${y}: ${describeTile(state, terrain, x, y)}`
    }
  }
  if (reason === "port-fluid") {
    for (const p of td.ports) {
      if (!p.pipe) continue
      const x = ox + p.ox
      const y = oy + p.oy
      const px = x - p.nx
      const py = y - p.ny
      for (let d = 0; d < 4; d++) {
        const nx = x + DX[d]
        const ny = y + DY[d]
        if (nx === px && ny === py) continue
        const fluid = s.fluidRoutes?.[tkey(nx, ny)]
        if (fluid !== undefined && fluid !== p.item) return `port ${p.id} outside tile ${x},${y} is beside a ${fluid} route at ${nx},${ny}`
      }
    }
  }
  return reason
}

function candidateTrace(s: PlacementSearch, state: LayoutState, policy: LayoutPolicy, ti: number, ox: number, oy: number): CandidateTrace | undefined {
  const td = s.tdefs[ti]
  const e = evaluate(s, policy, td, ox, oy, state)
  if (e === undefined || lastF === undefined) return undefined
  return { transform: tname(td.t), origin: { x: ox, y: oy }, rect: { x: ox, y: oy, w: td.def.footprint.w, h: td.def.footprint.h }, score: e.score, terms: placementTerms(lastF, policy), features: lastF }
}

function finishTrace(s: PlacementSearch, state: LayoutState, terrain: TerrainView, policy: LayoutPolicy): void {
  const acc = s.trace!
  s.trace = undefined
  const sink = planTrace.sink
  if (sink === undefined) return
  const top: CandidateTrace[] = []
  for (const c of acc.top) {
    const t = candidateTrace(s, state, policy, c.ti, c.ox, c.oy)
    if (t !== undefined) top.push(t)
  }
  const rejected: Record<string, { count: number; examples: RejectTrace[] }> = {}
  for (const [reason, r] of pairs(acc.rejected)) {
    rejected[reason as string] = {
      count: r.count,
      examples: r.examples.map((x) => ({ transform: tname(s.tdefs[x.ti].t), origin: { x: x.ox, y: x.oy }, centerDist: x.dist, blocker: rejectBlocker(s, state, terrain, policy, reason as string, s.tdefs[x.ti], x.ox, x.oy) })),
    }
  }
  sink.placements.push({
    module: s.req.id,
    def: s.req.def.id,
    phase: s.phase === "done" ? "done" : "failed",
    reason: s.reason,
    center: s.req.center,
    target: s.target,
    radius: radii(s, policy)[s.radiusIdx],
    candidates: s.candidates,
    feasible: acc.feasible,
    chosen: s.best !== undefined ? candidateTrace(s, state, policy, s.best.ti, s.best.ox, s.best.oy) : undefined,
    top,
    rejected,
  })
}

/** Places synchronously (tests, tools). */
/** B400: why a fixed-spot module cannot go at its spot, and the first tile that blocks it. */
export interface FixedSpotBlock {
  reason: string
  at: Vec
}

/**
 * M7b: a module generated for one spot (a pumpjack field on its wells) is placed exactly at `origin` if every footprint
 * tile is placeable and unclaimed, without a search. Returns the module, or the reason it cannot go there and the first
 * tile that blocks it (B400: the factory chooses the field again away from that tile).
 */
export function placeFixed(state: LayoutState, terrain: TerrainView, policy: LayoutPolicy, id: string, def: ModuleDef, origin: Vec, facts: ProtoFacts): PlacedModule | FixedSpotBlock {
  const td = tdefOf(def, IDENTITY)
  // B119: the module is generated around what stands there (a pumpjack field's pipes go around cliffs): only its
  // entities' tiles need placeable ground; elsewhere in the box only other structures block.
  const under: Record<number, boolean> = {}
  for (const e of def.entities) {
    const r = entityRect(e, facts)
    for (let x = r.x; x < r.x + r.w; x++) for (let y = r.y; y < r.y + r.h; y++) under[tkey(origin.x + x, origin.y + y)] = true
  }
  for (let x = origin.x; x < origin.x + def.footprint.w; x++) {
    for (let y = origin.y; y < origin.y + def.footprint.h; y++) {
      const b = terrain.block(x, y)
      if (!under[tkey(x, y)]) {
        if (b === OWN || b === FOREIGN) return { reason: `structure at ${x},${y}`, at: { x, y } }
      } else {
        if (b === TREE && policy.obstacles.trees !== "clear") return { reason: `tree at ${x},${y}`, at: { x, y } }
        if (b === ROCK && policy.obstacles.rocks !== "clear") return { reason: `rock at ${x},${y}`, at: { x, y } }
        if (b !== FREE && b !== TREE && b !== ROCK) return { reason: `blocked (${describeTile(state, terrain, x, y)}) at ${x},${y}`, at: { x, y } }
      }
      const c = placementClaimConflict(state, tkey(x, y), id)
      if (c !== undefined) return { reason: `${c.code} at ${x},${y}`, at: { x, y } }
    }
  }
  return { id: moduleId(id), canonical: def, def: td.def, transform: IDENTITY, origin: { x: origin.x, y: origin.y }, rect: { x: origin.x, y: origin.y, w: def.footprint.w, h: def.footprint.h } }
}

export function placeNow(req: PlacementRequest, state: LayoutState, terrain: TerrainView, policy: LayoutPolicy): PlacementSearch {
  const s = newPlacement(req)
  while (s.phase !== "done" && s.phase !== "failed") stepPlacement(s, state, terrain, policy, 1e9)
  return s
}

export function drillCount(def: ModuleDef, facts: ProtoFacts): number {
  let n = 0
  for (const e of def.entities) if (facts.entity(e.name)?.type === "mining-drill") n++
  return n
}

/**
 * B33: growth units of a strip mine (no whole-patch plan) that still put every new drill on its ore (ore under the
 * drill's body, the whole-patch plan's own test), counted from the growing end until the first unit that doesn't.
 * Its growth area, and so its hard claim, stops there instead of running the belt-limited cap off the patch.
 */
export function stripOreUnits(m: PlacedModule, terrain: TerrainView, facts: ProtoFacts): number {
  const c = m.canonical
  const spec = c.expand
  const resource = c.anchor?.resource
  if (spec === undefined || resource === undefined || m.minePlan !== undefined) return 0
  // A mine grows at its tail (its head holds the output port, B25): unit i is the new ground past the far end.
  if (growthEnd(c) !== "tail") return spec.maxUnits
  const size = spec.axis === "x" ? spec.unit.footprint.w : spec.unit.footprint.h
  const W = c.footprint.w
  const H = c.footprint.h
  let n = 0
  for (let i = 0; i < spec.maxUnits; i++) {
    const off = (spec.axis === "x" ? W : H) + i * size
    for (const e of spec.unit.entities) {
      if (facts.entity(e.name)?.type !== "mining-drill") continue
      const er = entityRect(e, facts)
      const local = spec.axis === "x" ? { x: er.x + off, y: er.y, w: er.w, h: er.h } : { x: er.x, y: er.y + off, w: er.w, h: er.h }
      const r = transformRect(local, W, H, m.transform)
      let on = false
      for (let x = m.origin.x + r.x; x < m.origin.x + r.x + r.w && !on; x++) for (let y = m.origin.y + r.y; y < m.origin.y + r.y + r.h; y++) if (terrain.ore(x, y) === resource) on = true
      if (!on) return n
    }
    n++
  }
  return n
}

/** The layout and terrain as if every route made way, as a growth re-lays the routes it meets. Copies no tiles. */
export function withoutRoutes(state: LayoutState, terrain: TerrainView, m: PlacedModule): { bare: LayoutState; view: TerrainView } {
  const r = m.rect
  return {
    bare: { ...state, routeOcc: {}, spans: {}, routes: {}, routeOrder: [] },
    view: {
      ...terrain,
      block: (x, y) => {
        if (x >= r.x && y >= r.y && x < r.x + r.w && y < r.y + r.h) return FREE
        const b = terrain.block(x, y)
        return b === OWN && state.routeOcc[tkey(x, y)] !== undefined ? FREE : b
      },
    },
  }
}

/**
 * B571: how many units module `m` could grow by at its head and at its tail as far as the tiles go: strip by strip outward
 * until one is blocked, claimed, too close to a neighbour or (a mine) off its ore. Cheap enough to ask all the time (0.5 ms;
 * `maxExpandable` took up to 19 s on a large base). `confirmUnits` checks the grown module itself.
 */
export function groundUnits(state: LayoutState, terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, m: PlacedModule): { head: number; tail: number } {
  const { bare, view } = withoutRoutes(state, terrain, m)
  if (m.minePlan !== undefined) return { head: 0, tail: m.minePlan.complete || minePlanBlocker(bare, view, facts, m) !== undefined ? 0 : 1 }
  const c = m.canonical
  const spec = c.expand
  if (spec === undefined) return { head: 0, tail: 0 }
  const mining = isMining(c)
  const resource = c.anchor?.resource
  const size = spec.axis === "x" ? spec.unit.footprint.w : spec.unit.footprint.h
  const W = c.footprint.w
  const H = c.footprint.h
  const out = { head: 0, tail: 0 }
  for (const end of ["head", "tail"] as const) {
    const strips = growthUnitRects(m, spec.maxUnits, end)
    let n = 0
    for (let i = 0; i < strips.length; i++) {
      if (newGroundBlocker(bare, view, policy, m, strips[i]) !== undefined || growthRingBlocker(bare, m, strips[i], policy.corridor.min) !== undefined) break
      if (mining) {
        const off = end === "head" ? -(i + 1) * size : (spec.axis === "x" ? W : H) + i * size
        let ok = true
        for (const e of spec.unit.entities) {
          const f = facts.entity(e.name)
          if (f?.type !== "mining-drill") continue
          const er = entityRect(e, facts)
          const r = transformRect(spec.axis === "x" ? { x: er.x + off, y: er.y, w: er.w, h: er.h } : { x: er.x, y: er.y + off, w: er.w, h: er.h }, W, H, m.transform)
          let on = false
          for (let x = m.origin.x + r.x; x < m.origin.x + r.x + r.w; x++) for (let y = m.origin.y + r.y; y < m.origin.y + r.y + r.h; y++) if (terrain.ore(x, y) === resource) on = true
          if (!on) ok = false
        }
        if (!ok) break
      }
      n++
    }
    out[end] = n
  }
  return out
}

/** One cached growth geometry relative to the module origin; origin/rect are rebuilt per call (pure derivation). */
interface GrownCacheEntry {
  grown?: ModuleDef
  placed?: ModuleDef
  reason?: string | boolean
  dx: number
  dy: number
  w: number
  h: number
  size: number
}

// Session cache of `grownGeometry` for `confirmUnits`, per module definition (pure derived data: definition, transform, k
// and end; `renameChest`, the one edit of a definition in place, swaps a chest for one of the same size). Weak keys: an
// entry goes with its definition. Never saved.
const grownCache = new WeakMap<ModuleDef, Record<string, GrownCacheEntry>>()

/**
 * B571: the units of `ground` (`groundUnits`) that hold for the grown module itself: its ports stay reachable, its belts closed,
 * no second ore in a drill's reach, no foreign pipe beside it. All of them, else the most found by halving.
 */
export function confirmUnits(state: LayoutState, terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, m: PlacedModule, ground: { head: number; tail: number }): number {
  if (m.minePlan !== undefined) return ground.tail
  const { bare, view } = withoutRoutes(state, terrain, m)
  const known = grownCache.get(m.canonical) ?? {}
  grownCache.set(m.canonical, known)
  const fitGeom = (k: number, end: "head" | "tail"): GrownGeometry | string | undefined => {
    const t = m.transform
    const key = `${t.rot}|${t.mirror ? 1 : 0}|${k}|${end}`
    let e: GrownCacheEntry | undefined = known[key]
    if (e === undefined) {
      const g = grownGeometry(m, k, end, facts)
      if (g === undefined || typeof g === "string") {
        e = { reason: g === undefined ? false : g, dx: 0, dy: 0, w: 0, h: 0, size: 0 }
      } else {
        e = { grown: g.grown, placed: g.placed, dx: g.origin.x - m.origin.x, dy: g.origin.y - m.origin.y, w: g.rect.w, h: g.rect.h, size: g.size }
      }
      known[key] = e
    }
    if (e.reason !== undefined) return typeof e.reason === "string" ? e.reason : undefined
    const x = m.origin.x + e.dx
    const y = m.origin.y + e.dy
    return { grown: e.grown!, placed: e.placed!, origin: { x, y }, rect: { x, y, w: e.w, h: e.h }, size: e.size }
  }
  let best = 0
  for (const end of ["head", "tail"] as const) {
    const fits = (k: number): boolean => {
      const g = fitGeom(k, end)
      return g !== undefined && typeof g !== "string" && grownBlocker(bare, view, facts, policy, m, g, k, end) === undefined
    }
    let no = ground[end] + 1
    let k = ground[end]
    let yes = 0
    // Until this end cannot beat the other one.
    while (k > yes && no - 1 > best) {
      if (fits(k)) yes = k
      else no = k
      k = math.floor((yes + no) / 2)
    }
    best = math.max(best, yes)
  }
  return best
}

export function commitPlacement(state: LayoutState, m: PlacedModule, facts: ProtoFacts, policy: LayoutPolicy): void {
  commitModule(state, m, facts, policy.corridor.preferred)
}

// ---------------------------------------------------------------------------------------------------------
// Expansion (LayoutPolicy.expansion): grow a placed module in place along its `expand` axis.

/** A placed module that can take `units` more units of the same kind as `def` (same generator and recipe). */
export function expansionCandidate(state: LayoutState, def: ModuleDef, units: number): PlacedModule | undefined {
  for (const m of state.modules) {
    const c = m.canonical
    if (m.fixed) continue
    if (m.minePlan !== undefined) {
      if (m.minePlan.complete) continue
    } else if (c.expand === undefined || c.expand.maxUnits < units) continue
    if (c.generator === undefined || c.generator !== def.generator) continue
    if (c.recipe !== def.recipe || c.site !== def.site) continue
    if (c.anchor?.resource !== def.anchor?.resource) continue
    return m
  }
  return undefined
}

/** A partial whole-patch mine compatible with a second logical outpost request. */
export function wholePatchCandidate(state: LayoutState, def: ModuleDef, draw?: number, installedDraw?: Record<string, number>): PlacedModule | undefined {
  if (!isMining(def)) return undefined
  for (const m of state.modules) {
    // B23: a built (fixed) mine still counts: completing it adds the planned entities and moves nothing, so it is
    // compatible with `fixed` (never moves). A completed mine has no room left.
    if (m.minePlan === undefined || m.minePlan.complete) continue
    const c = m.canonical
    if (c.generator !== def.generator || c.anchor?.resource !== def.anchor?.resource) continue
    if (draw === undefined) {
      if (c.params?.belt === def.params?.belt) return m
      continue
    }
    const item = def.rates.outputs[0]?.item
    if (item === undefined) continue
    let committed = 0
    for (const id of state.routeOrder) {
      const route = state.routes[id]
      if (route.from?.module !== m.id || route.item !== item) continue
      const booked = installedDraw?.[id]
      if (booked === undefined) {
        // A legacy plan without logical rates can still leave room for the installed mine's full current output.
        committed = math.max(committed, rateOf(c.rates.outputs, item))
        break
      }
      committed += booked
    }
    if (committed + draw <= rateOf(m.minePlan.full.rates.outputs, item) + 1e-6) return m
  }
  return undefined
}

function axisCoord(e: ModuleEntity, axis: "x" | "y"): number {
  return axis === "x" ? e.x : e.y
}

/**
 * What refused an expansion, where a caller decides by it (B597): `opens-belt` (B25), the grown layout would run a belt out
 * of the module at its head (`expandHeadModule`); `ore`, another ore in a drill's reach or none of its own under it.
 */
export type RefusedBy = "opens-belt" | "ore"

export interface ExpansionResult {
  ok: boolean
  reason?: string
  by?: RefusedBy
  /** Ports whose world tile changed: their routes must be rerouted. */
  movedPorts: string[]
  /** Entities removed and re-placed (canonical, pre-growth): see `expandMoves`. */
  moved: ModuleEntity[]
}

/**
 * Grows module `id` by `k` units if the new tiles are free (same rules as placement: terrain, other modules' corridor,
 * routes, ore). `end` picks which side the new units go on: "auto" keeps whichever end moves fewer entities in place
 * (`expandMoves`); "head" grows before 0 (D52/OutpostPlanner: a mine on the edge of an irregular patch grows back
 * toward the ore, not just away from it); "tail" grows past the far end. Commits on success.
 */
/**
 * D55 (user, 2026-10-20): a completed whole-patch mine whose ore is used up claims the next free part of its own patch:
 * a new plan with as many drills (and, point to point, one lane) over the ore left, next to its old output port. It
 * replaces the mine in `state` only if it covers more ore tiles than the mine's drills still reach (else the patch is
 * spent and the caller relocates the mine). Returns why it could not, or undefined.
 */
function reclaimWholePatch(state: LayoutState, terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, m: PlacedModule): string | undefined {
  const resource = m.canonical.anchor?.resource
  const drillName = m.canonical.params?.drill
  if (m.minePlan === undefined || resource === undefined || typeof drillName !== "string") return "not a whole-patch mine"
  const drill = facts.entity(drillName)
  const out = m.def.ports.find((p) => p.id === "out")
  if (drill === undefined || out === undefined) return "not a whole-patch mine"
  const near = portOutside(m, out)
  // What the mine's drills still reach (their mining areas, game data).
  const reach = math.ceil(drill.miningRadius ?? math.max(drill.tileW, drill.tileH) / 2)
  const still: Record<number, boolean> = {}
  let have = 0
  const seeds: Vec[] = []
  const box = inflate(m.rect, reach)
  for (let x = box.x; x < box.x + box.w; x++) for (let y = box.y; y < box.y + box.h; y++) if (terrain.ore(x, y) === resource) seeds.push({ x, y })
  for (const e of m.def.entities) {
    if (facts.entity(e.name)?.type !== "mining-drill") continue
    for (let x = math.floor(m.origin.x + e.x - reach); x < m.origin.x + e.x + reach; x++) {
      for (let y = math.floor(m.origin.y + e.y - reach); y < m.origin.y + e.y + reach; y++) {
        const k = tkey(x, y)
        if (still[k] || terrain.ore(x, y) !== resource) continue
        still[k] = true
        have++
      }
    }
  }
  // The whole patch, wherever it reaches (bounded by what the terrain scan knows).
  const all = { x: -1e6, y: -1e6, w: 2e6, h: 2e6 }
  const patch = connectedPatch(terrain, resource, seeds, all)
  if (patch === undefined) return `no ${resource} left in its patch`
  unmarkModule(state, m, facts)
  const restore = (why: string): string => {
    markModule(state, m, facts, policy.corridor.preferred)
    return why
  }
  const taken = (x: number, y: number): boolean => {
    const k = tkey(x, y)
    return placementClaimConflict(state, k) !== undefined
  }
  const view: TerrainView = { block: (x, y) => (taken(x, y) ? FOREIGN : terrain.block(x, y)), wet: (x, y) => isWet(terrain, x, y), clearCost: (x, y) => terrain.clearCost?.(x, y) ?? 0, ore: (x, y) => terrain.ore(x, y) }
  const cap = drillCount(m.minePlan.full, facts)
  // P44 (b): a mine keeps its collector: only a splitter-collector mine takes several rows.
  const collector = m.minePlan.full.params?.collector === "splitter" ? "splitter" : undefined
  const plan = claimPart(planWholePatch(view, patch, drill), view, drill, near, cap, policy.topology === "splitter-tap" && collector !== undefined ? math.huge : 1)
  if (plan.covered.length <= have) return restore(`its patch has no better part left (${plan.covered.length} ore tiles, its drills reach ${have})`)
  const built = materializeMinePlan(m.minePlan.full, plan, facts, near, policy.minOreCoverage, collector)
  if (built === undefined) return restore("no mine fits the rest of its patch")
  const open = openOutputTiles(built.full, built.origin, facts)
  for (const k of built.claim) {
    const x = keyX(k)
    const y = keyY(k)
    const b = view.block(x, y)
    if (open[k] && (b === WATER || b === CLIFF)) continue
    if (b !== FREE && b !== OWN && !(b === TREE && policy.obstacles.trees === "clear") && !(b === ROCK && policy.obstacles.rocks === "clear")) return restore(`the new part is blocked at ${x},${y}`)
  }
  const nout = built.full.ports.find((p) => p.id === "out")
  const rect = { x: built.origin.x, y: built.origin.y, w: built.full.footprint.w, h: built.full.footprint.h }
  if (nout !== undefined) {
    const probe: PlacedModule = { ...m, canonical: built.full, def: built.full, transform: IDENTITY, origin: built.origin, rect }
    for (const o of [portOutside(probe, nout), portApproach(probe, nout)]) {
      const b = view.block(o.x, o.y)
      if (b !== FREE && b !== TREE && b !== ROCK) return restore(`the new part's output is blocked at ${o.x},${o.y}`)
    }
  }
  m.canonical = built.full
  m.def = built.full
  m.transform = IDENTITY
  m.origin = built.origin
  m.rect = rect
  m.oreUnits = undefined
  m.minePlan = { full: built.full, claim: built.claim, occupied: [...built.claim], complete: true }
  markModule(state, m, facts, policy.corridor.preferred)
  return undefined
}

/** B74: route `rid` carries mine `mine`'s output: it starts at the mine, or taps a route that does. */
function fromMine(state: LayoutState, rid: string, mine: string): boolean {
  let r: Route | undefined = state.routes[rid]
  for (let hop = 0; r !== undefined && hop < 8; hop++) {
    if (r.from?.module === mine) return true
    r = r.tapOf !== undefined ? state.routes[r.tapOf] : undefined
  }
  return false
}

/** Why module `m` cannot take the ground of its grown shape `g` (undefined: it can). Reads only. */
export function grownBlocker(state: LayoutState, terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, m: PlacedModule, g: GrownGeometry, k: number, end: "auto" | "head" | "tail"): { reason: string; by?: RefusedBy } | undefined {
  const ground = newGroundBlocker(state, terrain, policy, m, g.rect)
  if (ground !== undefined) return { reason: ground }
  const ore = growthOreBlocker(terrain, facts, m, g, k, end)
  if (ore !== undefined) return { reason: ore, by: "ore" }
  const why = growthRingBlocker(state, m, g.rect, policy.corridor.min) ?? grownPortBlocker(state, terrain, m, g) ?? moduleFluidBlocker(state, g.placed, g.origin, terrain, m.id) ??
    moduleTunnelBlocker(state, g.placed, g.origin)
  return why !== undefined ? { reason: why } : undefined
}

/**
 * Grows module `id` in place by `k` units at `end` (or completes a whole-patch mine's plan, or with `reclaim` re-plans
 * its patch). Each check is a `...Blocker` returning why the growth is refused; nothing changes unless all pass.
 */
export function tryExpand(state: LayoutState, terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, id: string, k: number, end: "auto" | "head" | "tail" = "auto", reclaim = false): ExpansionResult {
  const m = findModule(state, id)
  if (m === undefined) return refused("unknown module")
  if (reclaim) {
    const why = reclaimWholePatch(state, terrain, facts, policy, m)
    return why === undefined ? { ok: true, movedPorts: [], moved: [] } : refused(why)
  }
  if (m.minePlan !== undefined) {
    if (m.minePlan.complete || k < 1) return refused("whole-patch mine is already complete")
    const why = minePlanBlocker(state, terrain, facts, m)
    if (why !== undefined) return refused(why)
    unmarkModule(state, m, facts)
    m.canonical = m.minePlan.full
    m.def = m.minePlan.full
    m.minePlan.complete = true
    m.minePlan.occupied = [...m.minePlan.claim]
    markModule(state, m, facts, policy.corridor.preferred)
    return { ok: true, movedPorts: [], moved: [] }
  }
  const canon = m.canonical
  const spec = canon.expand
  if (spec === undefined || k < 1 || k > spec.maxUnits) return refused("cannot expand by that much")
  const g = grownGeometry(m, k, end, facts)
  if (g === undefined) return refused("head growth would leave a belt open at the module edge (B25)", "opens-belt")
  if (typeof g === "string") return refused(g)
  const why = grownBlocker(state, terrain, facts, policy, m, g, k, end)
  if (why !== undefined) return refused(why.reason, why.by)
  const before: Record<string, Vec> = {}
  for (const p of m.def.ports) before[p.id] = portTile(m, p)
  unmarkModule(state, m, facts)
  m.canonical = g.grown
  m.def = g.placed
  m.origin = g.origin
  m.rect = g.rect
  // B33: a strip mine's growth claim keeps stopping where its ore ends.
  if (isMining(canon) && m.oreUnits !== undefined) m.oreUnits = stripOreUnits(m, terrain, facts)
  markModule(state, m, facts, policy.corridor.preferred)
  const movedPorts: string[] = []
  for (const p of m.def.ports) {
    const now = portTile(m, p)
    const was = before[p.id]
    if (was === undefined || was.x !== now.x || was.y !== now.y) movedPorts.push(p.id)
  }
  // Forced head growth keeps every existing entity in place; forced tail growth moves the canonical tail. Auto keeps
  // the original minimum-movement behaviour.
  const moved = end === "auto" ? expandMoves(canon, k).moved : end === "head" ? [] : expandTail(canon)
  return { ok: true, movedPorts, moved }
}

/** Routes on ground this particular expansion needs. The module-spacing ring alone may carry routes. */
export function growthRouteBlockers(state: LayoutState, m: PlacedModule, k: number, end: "auto" | "head" | "tail", facts: ProtoFacts): Record<string, boolean> {
  const hits: Record<string, boolean> = {}
  const hit = (rid: RouteId | undefined): void => { if (rid !== undefined) hits[rid] = true }
  if (m.minePlan !== undefined) {
    for (const tile of m.minePlan.claim) hit(state.routeOcc[tile])
    return hits
  }
  const spec = m.canonical.expand
  if (spec === undefined || k < 1 || k > spec.maxUnits) return hits
  const g = grownGeometry(m, k, end, facts)
  if (g === undefined || typeof g === "string") return hits
  for (let x = g.rect.x; x < g.rect.x + g.rect.w; x++) {
    for (let y = g.rect.y; y < g.rect.y + g.rect.h; y++) {
      if (!rectContains(m.rect, x, y)) hit(state.routeOcc[tkey(x, y)])
    }
  }
  // B406: a route whose tunnel the grown module's undergrounds would cut moves too.
  const ends = moduleTunnelEnds(g.placed)
  if (ends.length > 0) for (const [rid] of pairs(tunnelCuts(ends, g.origin, routeTunnelMaps(state)))) hits[rid as string] = true
  const grown: PlacedModule = { ...m, def: g.placed, origin: g.origin, rect: g.rect }
  for (const p of grown.def.ports) {
    if (!routePort(p)) continue
    const o = portOutside(grown, p)
    const rid = state.routeOcc[tkey(o.x, o.y)]
    if (rid !== undefined && !routeAtPort(state.routes[rid], m, p, o)) hit(rid)
    if (!portStays(m, p, o)) {
      const a = portApproach(grown, p)
      hit(state.routeOcc[tkey(a.x, a.y)])
    }
  }
  return hits
}

function routePort(p: Port): boolean {
  return p.kind === "belt-in" || p.kind === "belt-out" || p.kind === "pipe-in" || p.kind === "pipe-out"
}

function portStays(m: PlacedModule, p: Port, outside: Vec): boolean {
  const old = m.def.ports.find((q) => q.id === p.id)
  if (old === undefined || p.dir !== old.dir) return false
  const was = portOutside(m, old)
  return was.x === outside.x && was.y === outside.y
}

/** A route can keep a port tile only when the port remains at that tile and the route serves it. */
function routeAtPort(route: Route | undefined, m: PlacedModule, p: Port, outside: Vec): boolean {
  return route !== undefined && portStays(m, p, outside) &&
    ((route.from?.module === m.id && route.from.port === p.id) || (route.to.module === m.id && route.to.port === p.id))
}

function refused(reason: string, by?: RefusedBy): ExpansionResult {
  return { ok: false, reason, by, movedPorts: [], moved: [] }
}

function entityKey(e: ModuleEntity): string {
  return string.format("%s@%g,%g:%g", e.name, e.x, e.y, e.dir ?? 0)
}

/** Why a whole-patch mine's full plan cannot be completed now (undefined: it can). */
function minePlanBlocker(state: LayoutState, terrain: TerrainView, facts: ProtoFacts, m: PlacedModule): string | undefined {
  const plan = m.minePlan!
  const current: Record<string, boolean> = {}
  for (const e of m.def.entities) current[entityKey(e)] = true
  // B23: completion re-checks geometry (terrain, other modules, routes) but not ore: the patch was validated whole
  // at planning time, and between planning and completion the terrain can only lose ore (mining) — a drill over
  // depleted ground idles and the mine's depletion handling deals with it. (The captured g10 full plan even
  // contains drills whose mining rect touches the adjacent coal and copper patches, so a completion-time B6 check
  // would be stricter than the planning-time one that accepted them.)
  // B55: the tile its output route starts on is never the mine's, whatever B25 lets give way (a full plan made
  // before the fix could put a pole there).
  const fullOut = plan.full.ports.find((p) => p.id === "out")
  const outside = fullOut !== undefined ? portOutside(m, fullOut) : undefined
  for (const e of plan.full.entities) {
    if (current[entityKey(e)]) continue
    const er = entityRect(e, facts)
    const r = { x: m.origin.x + er.x, y: m.origin.y + er.y, w: er.w, h: er.h }
    if (outside !== undefined && rectContains(r, outside.x, outside.y)) return `planned mine covers its output at ${outside.x},${outside.y}`
    for (let x = r.x; x < r.x + r.w; x++) {
      for (let y = r.y; y < r.y + r.h; y++) {
        const why = mineTileBlocker(state, terrain, m, x, y)
        if (why !== undefined) return why
      }
    }
  }
  return undefined
}

/** One tile of a whole-patch mine's unbuilt plan: what keeps the completion off it. */
function mineTileBlocker(state: LayoutState, terrain: TerrainView, m: PlacedModule, x: number, y: number): string | undefined {
  const kk = tkey(x, y)
  const b = terrain.block(x, y)
  // B24: the mine's own D52 footprint is reserved — the adoption reserves the whole rect plus 1 ring and the
  // plan's claim is the mine's own — so those tiles read as OWN for a later request, but they are exactly
  // what the completion builds. Only a ground someone else reserved (or raw obstacles) still blocks.
  const own = state.mine?.[kk] === m.id || rectContains(m.rect, x, y)
  if (b !== FREE && b !== TREE && b !== ROCK && !(b === OWN && own)) return `planned mine blocked at ${x},${y}`
  const o = state.occ[kk]
  // B25: pole lines placed before the mine's claim, and the faction's own earlier routes, can stand on its
  // still unbuilt plan tiles (the plan is authored on a fixed grid and the claim only reserves free tiles).
  // The completion build picks those own structures up first and the reconcile layer re-routes the edge that
  // the rip breaks, so neither blocks a completion.
  // B37: pole lines anywhere on the new ground give way (markModule evicts them; the plan re-poles).
  if (o !== undefined && o !== `m:${m.id}` && o !== `x:${m.id}` && !isPoleTag(o) && !(own && string.sub(o as string, 1, 6) === "route:")) return `planned mine occupied at ${x},${y}`
  // B25: own earlier routes on the mine's own unbuilt tiles give way (the completion build picks their
  // belts up and reconcile re-routes the broken edge).
  const rid = state.routeOcc[kk]
  if (rid !== undefined && !own) return `planned mine route at ${x},${y}`
  // B74 (soak vps-d67 seed 7718665): B55 for the whole output route, not just its first tile. The mine's own
  // output belt ran west along its unbuilt top row; the completion put a pole on its second tile and picked the
  // belt up. With the mine backed up nothing measured the break, and three science clusters starved 150 min.
  if (rid !== undefined && fromMine(state, rid, m.id)) return `planned mine covers its own output route at ${x},${y}`
  return undefined
}

/** A module grown by k units: its canonical and placed defs and where it then stands. */
export interface GrownGeometry {
  grown: ModuleDef
  placed: ModuleDef
  origin: Vec
  rect: Rect
  /** Unit length along the growth axis. */
  size: number
}

/** Where module `m` stands grown by k units at `end`, keeping its fixed end in place; or why it cannot grow (undefined: a belt would stay open, B25). */
function grownGeometry(m: PlacedModule, k: number, end: "auto" | "head" | "tail", facts: ProtoFacts): GrownGeometry | string | undefined {
  const canon = m.canonical
  const spec = canon.expand!
  const grown = end === "head" ? expandHeadModule(canon, k, facts) : expandModule(canon, k, facts)
  if (grown === undefined) return undefined
  const size = spec.axis === "x" ? spec.unit.footprint.w : spec.unit.footprint.h
  // Which end stays put. "head" growth keeps the far end (largest coordinate) in place; otherwise `expandMoves` decides.
  let headMoves: boolean
  let anchor: ModuleEntity | undefined
  if (end === "head") {
    headMoves = true
    let best = -1
    for (const e of canon.entities) {
      const c = axisCoord(e, spec.axis)
      if (c > best) { best = c; anchor = e }
    }
  } else {
    const moves = expandMoves(canon, k)
    headMoves = end === "tail" ? false : (moves.originShift.x !== 0 || moves.originShift.y !== 0)
    for (const e of canon.entities) {
      const tail = axisCoord(e, spec.axis) >= spec.insertAt
      if (tail === headMoves) { anchor = e; break }
    }
  }
  if (anchor === undefined) return "no fixed entity"
  const grownAnchor = headMoves ? (spec.axis === "x" ? { x: anchor.x + k * size, y: anchor.y } : { x: anchor.x, y: anchor.y + k * size }) : anchor
  const pOld = transformPoint(anchor, canon.footprint.w, canon.footprint.h, m.transform)
  const pNew = transformPoint(grownAnchor, grown.footprint.w, grown.footprint.h, m.transform)
  const placed = m.transform.rot === 0 && !m.transform.mirror ? grown : transformModule(grown, m.transform)
  const origin = { x: m.origin.x + pOld.x - pNew.x, y: m.origin.y + pOld.y - pNew.y }
  return { grown, placed, origin, rect: { x: origin.x, y: origin.y, w: placed.footprint.w, h: placed.footprint.h }, size }
}

/** The ground a growth adds: buildable terrain, no other claim, no ore under a non-mine (`protectOre`). */
function newGroundBlocker(state: LayoutState, terrain: TerrainView, policy: LayoutPolicy, m: PlacedModule, rect: Rect): string | undefined {
  const mining = isMining(m.canonical)
  for (let x = rect.x; x < rect.x + rect.w; x++) {
    for (let y = rect.y; y < rect.y + rect.h; y++) {
      if (rectContains(m.rect, x, y)) continue
      const kk = tkey(x, y)
      const b = terrain.block(x, y)
      if (b !== FREE && !(b === TREE && policy.obstacles.trees === "clear") && !(b === ROCK && policy.obstacles.rocks === "clear")) return `blocked at ${x},${y}`
      const c = moduleGrowthClaimConflict(state, kk, m.id)
      // B37: a pole line on the new ground gives way (markModule evicts it; the growth re-poles).
      if (c !== undefined) {
        const why = c.code === "occupied" ? "occupied" : c.code === "routed" ? "route" : c.code === "mine-claimed" ? `mine claim of ${c.claim.owner}` : "reserved"
        return `${why} at ${x},${y}`
      }
      if (policy.protectOre && !mining && terrain.ore(x, y) !== undefined) return `ore at ${x},${y}`
    }
  }
  return undefined
}

/** A growing mine: no foreign ore in any drill's mining area (B6, D46), and its own ore under each added drill. */
function growthOreBlocker(terrain: TerrainView, facts: ProtoFacts, m: PlacedModule, g: GrownGeometry, k: number, end: "auto" | "head" | "tail"): string | undefined {
  const canon = m.canonical
  if (!isMining(canon)) return undefined
  const spec = canon.expand!
  // B6: every grown drill's mining area must not reach a second ore (or another faction's field, D46).
  const resource = canon.anchor?.resource
  for (const a of g.placed.anchor?.miningAreas ?? []) {
    for (let x = g.origin.x + a.x; x < g.origin.x + a.x + a.w; x++) {
      for (let y = g.origin.y + a.y; y < g.origin.y + a.y + a.h; y++) {
        const ore = terrain.ore(x, y)
        if (ore !== undefined && ore !== resource) return `foreign ore ${ore} at ${x},${y}`
      }
    }
  }
  // A depleted outpost is expected to have old drills on worked-out ground. Only the drills added by this growth
  // need resource; otherwise depletion could never be remedied in place (M6a.2, seed 222). B33: under the drill
  // itself (the whole-patch plan's test), not just somewhere in its mining area: a strip growing on a drill that
  // only grazes the patch edge is growth off the patch.
  for (let i = 0; i < k; i++) {
    for (const e of spec.unit.entities) {
      const f = facts.entity(e.name)
      if (f?.type !== "mining-drill") continue
      const offset = end === "head" ? i * g.size : spec.insertAt + i * g.size
      const er = entityRect(e, facts)
      const local = spec.axis === "x" ? { x: er.x + offset, y: er.y, w: er.w, h: er.h } : { x: er.x, y: er.y + offset, w: er.w, h: er.h }
      const r = transformRect(local, g.grown.footprint.w, g.grown.footprint.h, m.transform)
      const x1 = g.origin.x + r.x
      const y1 = g.origin.y + r.y
      let mine = false
      for (let x = x1; x < x1 + r.w; x++) for (let y = y1; y < y1 + r.h; y++) if (terrain.ore(x, y) === resource) mine = true
      if (!mine) return `no ${resource} under a drill at ${x1},${y1}`
    }
  }
  return undefined
}

/** The grown module's corridor ring holds no other module (mines on one patch may touch each other's rings). */
function growthRingBlocker(state: LayoutState, m: PlacedModule, rect: Rect, corridor: number): string | undefined {
  const mining = isMining(m.canonical)
  const ring = inflate(rect, corridor)
  for (let x = ring.x; x < ring.x + ring.w; x++) {
    for (let y = ring.y; y < ring.y + ring.h; y++) {
      const o = state.occ[tkey(x, y)]
      if (o === undefined || string.sub(o, 1, 2) !== "m:" || o === `m:${m.id}` || o === `x:${m.id}`) continue
      const other = findModule(state, string.sub(o, 3))
      // Mining outposts intentionally cluster on one patch. Their footprints still cannot overlap (checked above),
      // but a mine's corridor ring may touch another mine while it fills the preplanned patch footprint.
      if (!mining || other === undefined || !isMining(other.canonical)) return `too close to ${o}`
    }
  }
  return undefined
}

/** New port outside tiles must be usable. */
function grownPortBlocker(state: LayoutState, terrain: TerrainView, m: PlacedModule, g: GrownGeometry): string | undefined {
  const grownPlaced: PlacedModule = { ...m, canonical: g.grown, def: g.placed, origin: g.origin, rect: g.rect }
  for (const p of g.placed.ports) {
    if (!routePort(p)) continue
    const o = portOutside(grownPlaced, p)
    // B113 / B161 (Codex review of 04ceda4): a port whose outside tile lands inside the grown footprint can never be
    // routed (a lubricant chem row grown at its head moved both west pipe ports inward). Those tiles are not claimed yet,
    // so the claim and terrain checks below pass them.
    if (rectContains(g.rect, o.x, o.y)) return `port ${p.id} outside tile ${o.x},${o.y} lies inside the grown module`
    const stays = portStays(m, p, o)
    const claim = moduleGrowthClaimConflict(state, tkey(o.x, o.y), m.id)
    if (claim?.code === "routed") {
      if (!routeAtPort(state.routes[claim.claim.owner], m, p, o)) return `port ${p.id} outside tile routed`
    } else if (claim !== undefined && (!stays || claim.code === "occupied")) return `port ${p.id} outside tile ${claim.code}`
    const b = terrain.block(o.x, o.y)
    if (b === WATER || b === CLIFF || b === UNKNOWN || b === OWN || b === FOREIGN) return `port ${p.id} outside tile ${o.x},${o.y} blocked (terrain ${b})`
    if (!stays) {
      // A moved port needs the same two-tile lane as a newly placed port (D34).
      const a = portApproach(grownPlaced, p)
      const approach = moduleGrowthClaimConflict(state, tkey(a.x, a.y), m.id)
      if (approach !== undefined) return `port ${p.id} approach tile ${approach.code}`
      const ab = terrain.block(a.x, a.y)
      if (ab === WATER || ab === CLIFF || ab === UNKNOWN || ab === OWN || ab === FOREIGN) return `port ${p.id} approach tile ${a.x},${a.y} blocked (terrain ${ab})`
    }
  }
  return undefined
}
