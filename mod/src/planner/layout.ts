// The planner's layout state: placed module instances, their reserved tiles and the routed belts (SPEC §5.3). It is an
// overlay on the terrain model (grid.ts): the router and placement read both. Plain tables, so it lives in `storage`.
// Pure: no Factorio globals.

import { isBelt } from "../world/line-pieces"
import { ProtoFacts } from "../modules/facts"
import { portOutsideTile, Transform, transformRect } from "../modules/geometry"
import { rateOf, rotateVec } from "../modules/rates"
import { ModuleDef, Port, Rate } from "../modules/types"
import { DEFAULT_TIER_NAMES } from "./capacity"
import { routeId } from "../shared/ids"
import type { ConnectionId, LayoutClaimTag, ModuleId, PoleId, PoleLineId, RouteId } from "../shared/ids"
import { claimInteractionTile, claimMineTile, claimModuleTile, claimPoleTile, claimRouteTile, claimSoftTile, dropLanes, releaseInteractionTile, releaseMineClaims, releaseModuleTile, releasePoleTile, releaseReservation, releaseRouteTile, releaseSoftClaims, reserveFreeTile, reserveTile } from "./claims"
import { isLaneReservation, isOwnPortReservation, isPoleTag, moduleTag, poleTag, portTag } from "./claim-tags"
import { CLIFF, DX, DY, FOREIGN, keyX, keyY, OWN, Rect, rectContains, TerrainView, tkey, UNKNOWN, Vec, WATER } from "./grid"
import { moduleTunnelEnds, routeTunnelMaps, tunnelCuts } from "./tunnel-cuts"
import { cache as registerCache } from "../cache-registry"
import { present } from "../shared/present"

export { isPoleTag, portTag }
/** Re-exported for the strategy layer, which already imports this module as a namespace. */
export { releasePoleTile }

export interface PlacedModule {
  /** Instance id (unique in the layout). */
  id: ModuleId
  /** The module in its canonical orientation (for expansion), and as placed (transformed, module-local). */
  canonical: ModuleDef
  def: ModuleDef
  transform: Transform
  /** World tile of the placed module's top-left corner. */
  origin: Vec
  /** World footprint. */
  rect: Rect
  /** Built already (routes to it may not be ripped... and it never moves). */
  fixed?: boolean
  /** D52: immutable whole-patch design; `def` is partial or complete, while `claim` is reserved up front. */
  minePlan?: { full: ModuleDef; claim: number[]; occupied: number[]; complete: boolean }
  /**
   * B33: a strip mine without a whole-patch plan (its plan did not fit): how many more growth units still put every
   * new drill on its ore. Its growth area (and so its hard claim) stops there instead of running the belt-limited
   * `expand.maxUnits` off the patch. Absent: not known (older saves, non-mines): `maxUnits`.
   */
  oreUnits?: number
}

export interface PortRef {
  module: string
  port: string
}

/** One piece of a route. `dir` is a direction index (0..3 = N, E, S, W). */
export interface RouteStep {
  /** Belt routes: belt, ug-in/ug-out, splitter. Fluid routes (M7b, `Route.fluid`): pipe, pipe-ug-in/out, pump. */
  kind: "belt" | "ug-in" | "ug-out" | "splitter" | "pipe" | "pipe-ug-in" | "pipe-ug-out" | "pump"
  x: number
  y: number
  dir: number
  /** Splitter: the second tile (the first, x/y, is the tapped route's belt, which the splitter replaces). */
  x2?: number
  y2?: number
  /** P101: the belt tier (its belt's name) of a piece that differs from its route's, after one line took over part of another. */
  tier?: string
}

export interface UgSpan {
  /** Line coordinate range (inclusive) along the axis. */
  a: number
  b: number
  route: string
}

export interface Route {
  id: RouteId
  /** Connection id this route serves. */
  conn: ConnectionId
  item: string
  from?: PortRef
  to: PortRef
  steps: RouteStep[]
  /** Heading items enter the first step with (the producer port's direction). */
  startDir?: number
  /** Tiles this route occupies (belts, underground ends, a splitter's second tile, a side-load blocker). */
  tiles: number[]
  spans: { line: string; span: UgSpan }[]
  /** Splitter tap: the route whose belt the splitter replaces. */
  tapOf?: RouteId
  belt: string
  underground: string
  splitter: string
  /** Belt tiles + underground ends (entities placed). */
  length: number
  undergrounds: number
  cost: number
  /** A one-tile stub into an input port fed from outside the layout (crew or another faction plan). */
  external?: boolean
  /** Side-loading: the unfed belt behind the port tile that makes the arrival a side-load, not a curve. */
  blocker?: RouteStep
  /** B60 provider-group merge: the existing belt this route side-loads into, instead of the consumer port. */
  merge?: { x: number; y: number; dir: number; side: "left" | "right" }
  /**
   * Provider-group merge through a splitter: the trunk tile it replaces (`x`,`y`, owned by the other route) and its
   * second tile (`x2`,`y2`, owned by this route). Used where a side-load is impossible: the trunk tile is a curve, an
   * underground or already a splitter. The trunk's second output lane is left unconnected, so it backs up and the
   * splitter feeds everything into the trunk.
   */
  mergeSplitter?: { x: number; y: number; dir: number; x2: number; y2: number }
  /** Times ripped up. */
  ripped: number
  /** Part of the built base. Ordinary routing keeps it fixed. Growth and repair can explicitly replace it. */
  fixed?: boolean
  /**
   * Tunnel crossings (`planner/tunnel.ts`, user request 2026-11-03): tiles where another route crosses this one, each
   * turned into an underground pair around it. A plan that adds one to a built route rebuilds those tiles (plan delta
   * `reworked`).
   */
  tunnels?: { x: number; y: number }[]
  /**
   * M7b: a fluid route (`pipe-out` → `pipe-in` port; `planner/pipe-router.ts`): the fluid and the entities it uses.
   * Its steps are pipes, pipe-to-ground pairs and pumps; `belt`/`underground`/`splitter` are unused.
   */
  fluid?: {
    name: string
    pipe: string
    underground: string
    pump: string
    /** B147: the connection's limits and pump pole, kept so a reroute can route it again (unset on older routes). */
    maxUnderground?: number
    extent?: number
    pole?: string
  }
  /**
   * B149: a fluid route that ends beside a plain pipe of this other line of the same fluid, which already feeds the same
   * port (a second provider's line joins the first, as a belt provider-group merge does), instead of at the port.
   */
  joins?: RouteId
}

/** A planned pole between modules (world tile; the entity sits at its centre). See power.ts. */
export interface PlannedPole {
  id: PoleId
  name: string
  x: number
  y: number
  /** The pole line (network edge) it belongs to. */
  line: PoleLineId
}

/** One edge of the pole network: poles from a powered component to a module. */
export interface PoleLine {
  id: PoleLineId
  /** The module joined to the network, and the owner of the powered pole it was joined from. */
  to: ModuleId
  from: string
  poles: PoleId[]
}

export interface LayoutState {
  /**
   * Monotonic logical-layout revision. Old saves/captures have no revision and read as 0 through `layoutRevision`.
   * Planner copies preserve it; every mutation through this module advances it. Runtime owners can therefore detect
   * that an intent was planned against an older layout instead of silently executing a stale copy.
   */
  revision?: number
  modules: PlacedModule[]
  /** Module footprints ("m:<id>") and tiles module entities interact with outside their footprint ("x:<id>"). */
  occ: Record<number, LayoutClaimTag>
  /** Port outside tiles ("p:<module>.<port>"): only the route of that port may use them. */
  reserved: Record<number, LayoutClaimTag>
  /** Route tiles → route id. */
  routeOcc: Record<number, RouteId>
  /** Reserved routing corridors around modules (routes prefer them; other modules stay out of `corridor.min`). */
  corridor: Record<number, boolean>
  /**
   * B9 soft claims (D48 (4)): tiles an expandable module (`ModuleDef.expand`) can still grow into, up to its unit cap →
   * that module's id. Placement and routing pay a cost there (policy weights), nothing blocks.
   */
  soft?: Record<number, ModuleId>
  /**
   * B52: the growth unit a soft-claimed tile belongs to (0: the unit next to the module). Routes pay less for each unit
   * farther out (`softClaimDecay`). Absent (a mine's claim, a layout from before B52): unit 0.
   */
  softUnit?: Record<number, number>
  /**
   * D52 (3): a mining outpost's planned room to grow (its growth area: tile → outpost id) is a hard claim: no other
   * module, no other module's route and no pole may take it (the user saw poles block mine expansion).
   */
  mine?: Record<number, ModuleId>
  /** Underground spans per line ("h<y>" or "v<x>"). */
  spans: Record<string, UgSpan[]>
  /** P147: the underground stretches of the lanes kept for unused ports (`lane:<port>` in `reserved`), per line, by port tag. */
  laneSpans?: Record<string, { a: number; b: number; port: string }[]>
  /**
   * B634: the makers that can still take a consumer, by module id (`stage.ts` `roomyMakers`; set before a plan starts):
   * a plan keeps a way out from the belts they have (`closedLanes`).
   */
  roomy?: Record<string, boolean>
  routes: Record<string, Route>
  routeOrder: RouteId[]
  /** Poles between modules (power.ts), occupying `occ` tiles tagged "x:<line>". */
  poles?: PlannedPole[]
  poleLines?: PoleLine[]
  /**
   * B37: poles of lines that a module, route or growth took the ground of (`evictPoleLines`). The adoption picks them
   * up; the plan's pole step (or the growth's) joins what they powered again.
   */
  evictedPoles?: PlannedPole[]
}

/**
 * B37: removes every pole line with a pole on one of `keys` (the whole line: a line with a gap joins nothing). Its poles
 * go to `evictedPoles`. Returns the removed line ids.
 */
export function evictPoleLines(state: LayoutState, keys: number[]): string[] {
  if (state.poles === undefined || state.poles.length === 0) return []
  const drop: Record<string, boolean> = {}
  const lines: string[] = []
  for (const k of keys) {
    const o = state.occ[k]
    if (!isPoleTag(o)) continue
    const line = string.sub(o!, 3)
    if (drop[line]) continue
    drop[line] = true
    lines.push(line)
  }
  if (lines.length === 0) return []
  const kept: PlannedPole[] = []
  state.evictedPoles ??= []
  for (const p of state.poles) {
    if (!drop[p.line]) {
      kept.push(p)
      continue
    }
    const k = tkey(p.x, p.y)
    releasePoleTile(state, k, p.line)
    state.evictedPoles.push(p)
  }
  state.poles = kept
  state.poleLines = (state.poleLines ?? []).filter((l) => !drop[l.id])
  if (lines.length > 0) bumpLayout(state)
  return lines
}

export function newLayout(): LayoutState {
  return { revision: 0, modules: [], occ: {}, reserved: {}, routeOcc: {}, corridor: {}, spans: {}, routes: {}, routeOrder: [] }
}

/** Compatible revision read for layouts stored before revisions existed. */
export function layoutRevision(state: LayoutState): number {
  return state.revision ?? 0
}

/** Records one completed logical-layout mutation. */
export function bumpLayout(state: LayoutState): number {
  state.revision = layoutRevision(state) + 1
  return state.revision
}

/**
 * Perf: module positions by id per layout (never saved). A hit is checked against `state.modules` at that position; a
 * stale or missing entry rebuilds the index from the list (first occurrence wins, as the scan), so the answer is always
 * the scan's for layouts with unique module ids (checkLayoutIndexes). The strategy looked modules up per node per think.
 */
const modulePos = new WeakMap<LayoutState, { list: PlacedModule[]; at: Record<string, number> }>()

export function findModule(state: LayoutState, id: string): PlacedModule | undefined {
  const mods = state.modules
  let idx = modulePos.get(state)
  if (idx !== undefined && idx.list === mods) {
    const i = idx.at[id]
    if (i !== undefined) {
      const m = mods[i]
      if (m !== undefined && m.id === id) return m
    }
  }
  idx = { list: mods, at: {} }
  for (let i = 0; i < mods.length; i++) if (idx.at[mods[i].id] === undefined) idx.at[mods[i].id] = i
  modulePos.set(state, idx)
  const i = idx.at[id]
  return i !== undefined ? mods[i] : undefined
}

export function findPort(m: PlacedModule, id: string): Port | undefined {
  for (const p of m.def.ports) if (p.id === id) return p
  return undefined
}

/** World tile (integer, top-left) of a port's own tile and of its outside tile. */
export function portTile(m: PlacedModule, p: Port): Vec {
  return { x: m.origin.x + math.floor(p.pos.x), y: m.origin.y + math.floor(p.pos.y) }
}

export function portOutside(m: PlacedModule, p: Port): Vec {
  const o = portOutsideTile(p)
  return { x: m.origin.x + math.floor(o.x), y: m.origin.y + math.floor(o.y) }
}

/** A port's planned rate (items/s) from its module's rates; several ports of a module with one item share it. */
export function portRate(state: LayoutState, ref: PortRef, output: boolean): number | undefined {
  const m = findModule(state, ref.module)
  const p = m ? findPort(m, ref.port) : undefined
  if (!m || !p || p.item === undefined) return undefined
  const list = output ? m.def.rates.outputs : m.def.rates.inputs
  // Several ports of a module may carry the same item: split its rate evenly.
  let n = 0
  for (const q of m.def.ports) if (q.item === p.item && q.kind === p.kind) n++
  return rateOf(list, p.item) / math.max(1, n)
}

/** The tile beyond a port's outside tile, straight out from the module. */
export function portApproach(m: PlacedModule, p: Port): Vec {
  const o = portOutside(m, p)
  const t = portTile(m, p)
  return { x: 2 * o.x - t.x, y: 2 * o.y - t.y }
}

/**
 * Module-local tiles outside the footprint that the module's entities interact with: where an edge belt points
 * (other than a belt-out port, whose outside tile is reserved for its route) and inserter pickup/drop tiles. Routes
 * must keep off them, or they would feed into or be fed by the module by accident.
 */
export function interactionTiles(def: ModuleDef, facts: ProtoFacts): Vec[] {
  const out: Vec[] = []
  const w = def.footprint.w
  const h = def.footprint.h
  const portOut: Record<string, boolean> = {}
  for (const p of def.ports) {
    if (p.kind === "belt-out" || p.kind === "belt-in") {
      const o = portOutsideTile(p)
      portOut[`${math.floor(o.x)},${math.floor(o.y)}`] = true
    }
  }
  const add = (x: number, y: number): void => {
    const tx = math.floor(x)
    const ty = math.floor(y)
    if (tx >= 0 && ty >= 0 && tx < w && ty < h) return
    if (portOut[`${tx},${ty}`]) return
    out.push({ x: tx, y: ty })
  }
  for (const e of def.entities) {
    const f = facts.entity(e.name)
    const d = math.floor((e.dir ?? 0) / 4)
    if (isBelt(f?.type) && f?.type !== "splitter") {
      if (f?.type === "underground-belt" && e.ioType === "input") continue
      add(e.x + DX[d], e.y + DY[d])
    } else if (f?.type === "inserter") {
      if (f.pickupVector) {
        const v = rotateVec(f.pickupVector, e.dir)
        add(e.x + v.x, e.y + v.y)
      }
      if (f.dropVectorIns) {
        const v = rotateVec(f.dropVectorIns, e.dir)
        add(e.x + v.x, e.y + v.y)
      }
    }
    // B258 (b257fix replay, seed 3333): an offshore pump's box reaches 0.55 into the water tile it faces; a route put an
    // underground end there and the player's build check refused it forever. Keep every tile the box reaches into by
    // more than 0.1 (a neighbour's own box keeps that margin inside its tile).
    if (f?.box !== undefined) for (const t of spillTiles(f.box, e.x, e.y, e.dir ?? 0)) add(t.x + 0.5, t.y + 0.5)
  }
  // B508 (`ad05fixb` seed 44444, g102 and g108): the water a shore module draws from. Once the crew has landfill, routes
  // and poles may stand on water; a coal belt planned across a pump's water had it filled, the pump could never be
  // placed, and the finished rest of two power plants (1,036 and 885 pieces) was taken down again.
  for (const r of def.anchor?.water ?? []) for (let x = r.x; x < r.x + r.w; x++) for (let y = r.y; y < r.y + r.h; y++) add(x, y)
  return out
}

/** B258: tiles a box (north-facing [l, t, r, b] about (x, y), turned to `dir`) reaches into by more than 0.1 tile. */
export function spillTiles(box: number[], x: number, y: number, dir: number): Vec[] {
  const [l, t, r, b] = box
  const d = math.floor(dir / 4) % 4
  // Clockwise quarter turns: (x, y) -> (-y, x).
  const rot = d === 0 ? [l, t, r, b] : d === 1 ? [-b, l, -t, r] : d === 2 ? [-r, -b, -l, -t] : [t, -r, b, -l]
  const x0 = x + rot[0]
  const y0 = y + rot[1]
  const x1 = x + rot[2]
  const y1 = y + rot[3]
  const out: Vec[] = []
  for (let tx = math.floor(x0); tx <= math.floor(x1); tx++) {
    if (math.min(tx + 1, x1) - math.max(tx, x0) <= 0.1 + 1e-6) continue
    for (let ty = math.floor(y0); ty <= math.floor(y1); ty++) {
      if (math.min(ty + 1, y1) - math.max(ty, y0) <= 0.1 + 1e-6) continue
      out.push({ x: tx, y: ty })
    }
  }
  return out
}

/** Entity tiles of a placed module (world), for checks. */
export function moduleTiles(m: PlacedModule): number[] {
  if (m.minePlan !== undefined) return m.minePlan.occupied
  const out: number[] = []
  for (let x = m.rect.x; x < m.rect.x + m.rect.w; x++) for (let y = m.rect.y; y < m.rect.y + m.rect.h; y++) out.push(tkey(x, y))
  return out
}

/**
 * A module's footprint and the 1-tile margin around it, which the faction reserves (`factoryReserveTiles`). B45: a
 * whole-patch mine's margin follows its claimed tiles, not its bounding box: the box can wrap around ground the mine
 * leaves free (seed 222: another module's port lane), which would read as own ground to every later plan.
 */
export function moduleMargin(m: PlacedModule): number[] {
  const out: number[] = []
  if (m.minePlan !== undefined) {
    const seen: Record<number, boolean> = {}
    for (const k of [...m.minePlan.claim, ...m.minePlan.occupied]) {
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          const n = tkey(keyX(k) + dx, keyY(k) + dy)
          if (seen[n]) continue
          seen[n] = true
          out.push(n)
        }
      }
    }
    return out
  }
  for (let x = m.rect.x - 1; x <= m.rect.x + m.rect.w; x++) for (let y = m.rect.y - 1; y <= m.rect.y + m.rect.h; y++) out.push(tkey(x, y))
  return out
}

/** B85: the last `layoutMargins` result (derived data, never stored: keyed by the layout object and its revision). */
let marginCache: { state: LayoutState; revision: number; modules: number; tiles: Record<number, boolean> } | undefined

/**
 * B85: every module's footprint and margin ring (`moduleMargin`). The faction reserves the ring (`factoryReserveTiles`),
 * so once built it reads as own ground to every later plan: lane tests must see it as a wall already while planning.
 */
export function layoutMargins(state: LayoutState): Record<number, boolean> {
  const c = marginCache
  if (c !== undefined && c.state === state && c.revision === layoutRevision(state) && c.modules === state.modules.length) return c.tiles
  const tiles: Record<number, boolean> = {}
  for (const m of state.modules) for (const k of moduleMargin(m)) tiles[k] = true
  marginCache = { state, revision: layoutRevision(state), modules: state.modules.length, tiles }
  return tiles
}

/** Modules whose actual entity footprint intersects `tiles`, even if a later overlapping claim replaced `occ`. */
export function modulesOnTiles(state: LayoutState, tiles: Record<number, boolean>): PlacedModule[] {
  const out: PlacedModule[] = []
  for (const m of state.modules) {
    for (const k of moduleTiles(m)) {
      if (!tiles[k]) continue
      out.push(m)
      break
    }
  }
  return out
}

/** Adds a placed module's tiles to the layout: footprint, interaction tiles, port reservations, corridor ring. */
export function commitModule(state: LayoutState, m: PlacedModule, facts: ProtoFacts, corridor: number): void {
  // B63: never two entries per id. `findModule` returns the first, while a removal filters every entry with the id, so
  // a duplicate silently orphaned the second entry's `occ`/`reserved` claims (`checkClaimOwners`: "names missing
  // interaction owner"), which discarded every later plan and stalled the factory.
  for (let i = 0; i < state.modules.length; i++) {
    const old = state.modules[i]
    if (old.id !== m.id) continue
    unmarkModule(state, old, facts)
    state.modules[i] = m
    markModule(state, m, facts, corridor)
    return
  }
  state.modules.push(m)
  markModule(state, m, facts, corridor)
}

/**
 * B63: removes a module id and releases **every** entry's claims for it (a layout saved before the duplicate guard may
 * hold two). Returns how many entries went. Callers that removed the module ad hoc leaked the second entry's claims.
 */
export function removeModule(state: LayoutState, id: string, facts: ProtoFacts): number {
  let n = 0
  // Unmark every entry *before* filtering: filtering first would drop the duplicates this exists to release.
  for (const m of state.modules) {
    if (m.id !== id) continue
    unmarkModule(state, m, facts)
    n++
  }
  if (n > 0) state.modules = state.modules.filter((x) => x.id !== id)
  return n
}

/**
 * A port whose outside and approach tiles are kept for its route: belt ports, and (M7c.8, seed 11) pipe ports, whose
 * entry tiles belt routes and poles otherwise took before the fluid lines were routed.
 */
function isLanePort(p: Port): boolean {
  return p.kind === "belt-in" || p.kind === "belt-out" || p.kind === "pipe-in" || p.kind === "pipe-out"
}

/** A lab block's belt input for one science pack. */
export function isSciencePort(p: Port): boolean {
  return p.kind === "belt-in" && p.item !== undefined && string.find(p.item, "science-pack", 1, true)[0] !== undefined
}

export function markModule(state: LayoutState, m: PlacedModule, facts: ProtoFacts, corridor: number): void {
  // B37: pole lines on the module's ground (footprint, interaction tiles, port lanes, a mine's claim) give way.
  if ((state.poles?.length ?? 0) > 0) {
    const keys = [...moduleTiles(m)]
    for (const t of interactionTiles(m.def, facts)) keys.push(tkey(m.origin.x + t.x, m.origin.y + t.y))
    for (const p of m.def.ports) {
      if (!isLanePort(p)) continue
      const o = portOutside(m, p)
      const a = portApproach(m, p)
      keys.push(tkey(o.x, o.y), tkey(a.x, a.y))
    }
    if (m.minePlan !== undefined) for (const k of m.minePlan.claim) keys.push(k)
    const ga = m.canonical.anchor?.resource !== undefined ? growthArea(m) : undefined
    if (ga !== undefined) for (let x = ga.x; x < ga.x + ga.w; x++) for (let y = ga.y; y < ga.y + ga.h; y++) keys.push(tkey(x, y))
    evictPoleLines(state, keys)
  }
  for (const k of moduleTiles(m)) {
    claimModuleTile(state, k, m.id)
    delete state.corridor[k]
  }
  for (const t of interactionTiles(m.def, facts)) {
    claimInteractionTile(state, tkey(m.origin.x + t.x, m.origin.y + t.y), m.id)
  }
  for (const p of m.def.ports) {
    if (!isLanePort(p)) continue
    const o = portOutside(m, p)
    reserveTile(state, tkey(o.x, o.y), portTag(m.id, p.id))
    // The approach tile beyond it too (P5 lane): later routes must not box in a port, built or not yet connected.
    const a = portApproach(m, p)
    const ka = tkey(a.x, a.y)
    if (state.occ[ka] === undefined) reserveFreeTile(state, ka, portTag(m.id, p.id))
  }
  // B9: the area it can still grow into (soft claim); D52 (3): hard for a mining outpost.
  const g = growthArea(m)
  if (m.minePlan !== undefined) {
    for (const k of m.minePlan.claim) {
      claimMineTile(state, k, m.id)
      claimSoftTile(state, k, m.id, 0)
    }
  } else if (g !== undefined && m.canonical.anchor?.resource !== undefined) {
    for (let x = g.x; x < g.x + g.w; x++) {
      for (let y = g.y; y < g.y + g.h; y++) claimMineTile(state, tkey(x, y), m.id)
    }
  }
  claimModuleGrowth(state, m)
  const r = m.rect
  for (let x = r.x - corridor; x < r.x + r.w + corridor; x++) {
    for (let y = r.y - corridor; y < r.y + r.h + corridor; y++) {
      const k = tkey(x, y)
      if (!rectContains(r, x, y) && state.occ[k] === undefined) state.corridor[k] = true
    }
  }
  bumpLayout(state)
}

/** Claims soft growth ground without changing the existing footprint, port reservations or pole lines. */
export function claimModuleGrowth(state: LayoutState, m: PlacedModule): void {
  const units = growthUnitRects(m)
  for (let i = 0; i < units.length; i++) {
    const u = units[i]
    for (let x = u.x; x < u.x + u.w; x++) {
      for (let y = u.y; y < u.y + u.h; y++) claimSoftTile(state, tkey(x, y), m.id, i)
    }
  }
}

/**
 * The end an expandable module grows at: "auto" is the end `tryExpand(..., "auto")` grows, the one whose entities move
 * (`expandMoves`: the head when it holds fewer entities than the tail).
 */
export function growthEnd(def: ModuleDef, end: "auto" | "head" | "tail" = "auto"): "head" | "tail" {
  if (end !== "auto") return end
  const spec = def.expand!
  let head = 0
  let tail = 0
  for (const e of def.entities) if ((spec.axis === "x" ? e.x : e.y) >= spec.insertAt) tail++
  else head++
  return head < tail ? "head" : "tail"
}

/** The canonical strip of new ground growth unit `i` (0 = the first) adds at one end. */
export function growthStrip(def: ModuleDef, i: number, end: "auto" | "head" | "tail" = "auto"): Rect {
  const spec = def.expand!
  const W = def.footprint.w
  const H = def.footprint.h
  const size = spec.axis === "x" ? spec.unit.footprint.w : spec.unit.footprint.h
  const head = growthEnd(def, end) === "head"
  return spec.axis === "x"
    ? { x: head ? -(i + 1) * size : W + i * size, y: 0, w: size, h: H }
    : { x: 0, y: head ? -(i + 1) * size : H + i * size, w: W, h: size }
}

/** B33: growth units a module may still add as planned (its cap, and for a strip mine the units over its ore). */
export function plannedGrowthUnits(m: PlacedModule): number {
  if (m.minePlan !== undefined) return 0
  const spec = m.canonical.expand
  if (spec === undefined || spec.maxUnits <= 0) return 0
  return m.oreUnits !== undefined ? math.max(0, math.min(spec.maxUnits, m.oreUnits)) : spec.maxUnits
}

/** B33: the world rects of a module's next `n` growth units (default: every planned one) in order, on `end`. */
export function growthUnitRects(m: PlacedModule, n?: number, end: "auto" | "head" | "tail" = "auto"): Rect[] {
  const out: Rect[] = []
  const c = m.canonical
  const units = n ?? plannedGrowthUnits(m)
  if (c.expand === undefined) return out
  for (let i = 0; i < units; i++) {
    const r = transformRect(growthStrip(c, i, end), c.footprint.w, c.footprint.h, m.transform)
    out.push({ x: m.origin.x + r.x, y: m.origin.y + r.y, w: r.w, h: r.h })
  }
  return out
}

/**
 * B9: the world rect an expandable module would add if it grew by every unit it still may (`plannedGrowthUnits`), on
 * the side `tryExpand` would grow it (the end that moves fewer entities, as `expandMoves` decides); undefined if it
 * can't. B33: a strip mine's stops at the end of its ore.
 */
/**
 * B254 (bench16): the def the design reads a module's growth from. A whole-patch mine (D52) keeps its initial layout as
 * `canonical`, which has no `expand`; its unbuilt drills are the rest of `minePlan.full`. The design read it as an
 * "unexpandable provider" (12 mines on one seed by 4 game-hours) and planned parallel mines next to it, while growing it
 * would complete its plan (`tryExpand`). Until complete, it reads as one unit worth the full plan's extra output.
 */
export function growthDef(m: PlacedModule): ModuleDef {
  const c = m.canonical
  const plan = m.minePlan
  if (c.expand !== undefined || plan === undefined || plan.complete) return c
  const outputs: Rate[] = []
  for (const r of plan.full.rates.outputs) {
    let have = 0
    for (const q of c.rates.outputs) if (q.item === r.item) have += q.perSecond
    if (r.perSecond - have > 1e-9) outputs.push({ item: r.item, perSecond: r.perSecond - have })
  }
  if (outputs.length === 0) return c
  return { ...c, expand: { unit: { footprint: { w: 0, h: 0 }, entities: [] }, axis: "y", insertAt: 0, maxUnits: 1, perUnit: { rates: { inputs: [], outputs }, machines: [] }, ports: "shift" } }
}

export function growthArea(m: PlacedModule): Rect | undefined {
  const units = plannedGrowthUnits(m)
  if (units <= 0) return undefined
  const rects = growthUnitRects(m, units)
  let x1 = math.huge
  let y1 = math.huge
  let x2 = -math.huge
  let y2 = -math.huge
  for (const r of rects) {
    x1 = math.min(x1, r.x)
    y1 = math.min(y1, r.y)
    x2 = math.max(x2, r.x + r.w)
    y2 = math.max(y2, r.y + r.h)
  }
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 }
}

/** B52: gives each soft-claimed tile without a growth unit (marked before units were recorded) the unit it lies in. */
export function fillSoftUnits(state: LayoutState): void {
  if (state.soft === undefined) return
  state.softUnit ??= {}
  // Perf: a no-op when every soft tile has its unit (layouts marked since B52); cloneLayout calls this on every copy.
  let missing = false
  for (const [k] of pairs(state.soft)) {
    if (state.softUnit[k as number] === undefined) {
      missing = true
      break
    }
  }
  if (!missing) return
  for (const m of state.modules) {
    const units = growthUnitRects(m)
    for (let i = 0; i < units.length; i++) {
      const u = units[i]
      for (let x = u.x; x < u.x + u.w; x++) {
        for (let y = u.y; y < u.y + u.h; y++) {
          const k = tkey(x, y)
          if (state.soft[k] === m.id && state.softUnit[k] === undefined) state.softUnit[k] = i
        }
      }
    }
  }
}

/** Removes a module's tiles (before re-marking it grown). Routes are untouched. */
export function unmarkModule(state: LayoutState, m: PlacedModule, facts: ProtoFacts): void {
  releaseSoftClaims(state, m.id)
  releaseMineClaims(state, m.id)
  for (const k of moduleTiles(m)) releaseModuleTile(state, k, m.id)
  for (const t of interactionTiles(m.def, facts)) {
    releaseInteractionTile(state, tkey(m.origin.x + t.x, m.origin.y + t.y), m.id)
  }
  // P147: the lanes kept for its unused science inputs go with it (`lanes.ts` `settleLanes` puts them back).
  if (m.def.ports.some((p) => isSciencePort(p))) {
    dropLanes(state, (port) => isOwnPortReservation(port, m.id))
  }
  for (const p of m.def.ports) {
    if (!isLanePort(p)) continue
    const o = portOutside(m, p)
    releaseReservation(state, tkey(o.x, o.y), portTag(m.id, p.id))
    const a = portApproach(m, p)
    releaseReservation(state, tkey(a.x, a.y), portTag(m.id, p.id))
  }
  bumpLayout(state)
}

/**
 * Perf: line keys by coordinate. Building a string costs ~2 µs in Factorio's Lua and the router asks for one per
 * expansion and per underground candidate. A pure memo of the same strings (never saved; the same answer whenever asked).
 */
const H_LINES: Record<number, string> = registerCache("layout.H_LINES", {})
const V_LINES: Record<number, string> = registerCache("layout.V_LINES", {})
/** Lua 5.3+ (T1) only: a float coordinate prints as `43.0`, and the memo (keyed by value) must not mix it with `43`. */
const mathType = (math as unknown as { type?: (this: void, x: number) => string }).type

export function lineKey(x: number, y: number, dir: number): string {
  const v = dir % 2 === 1 ? y : x
  // Zero too: 0 and -0 are one table key but print as "0" and "-0" (Codex review), so they are never memoised.
  if (v === 0 || (mathType !== undefined && mathType(v) === "float")) return dir % 2 === 1 ? `h${y}` : `v${x}`
  if (dir % 2 === 1) {
    let k = H_LINES[y]
    if (k === undefined) {
      k = `h${y}`
      H_LINES[y] = k
    }
    return k
  }
  let k = V_LINES[x]
  if (k === undefined) {
    k = `v${x}`
    V_LINES[x] = k
  }
  return k
}

/** The belts out of port `port` of module `module`, those that tap one of them included. */
export function routesFrom(state: LayoutState, module: string, port: string): RouteId[] {
  return state.routeOrder.filter((id) => {
    const r = state.routes[id]
    const src = r.tapOf === undefined ? r.from : state.routes[r.tapOf]?.from
    return src !== undefined && src.module === module && src.port === port
  })
}

/** P147: the lanes of other ports `route` takes ground of go: `settleLanes` finds each another way out. */
function pushLanes(state: LayoutState, route: Route): void {
  const own: Record<string, boolean> = {}
  for (const p of present(route.from, route.to)) own[portTag(p.module, p.port)] = true
  const gone: Record<string, boolean> = {}
  for (const k of route.tiles) {
    const tag = state.reserved[k]
    if (isLaneReservation(tag) && own[string.sub(tag, 6)] !== true) gone[string.sub(tag, 6)] = true
  }
  if (state.laneSpans !== undefined && route.fluid === undefined) {
    for (const s of route.spans) {
      for (const l of state.laneSpans[s.line] ?? []) if (l.a <= s.span.b && s.span.a <= l.b && own[l.port] !== true) gone[l.port] = true
    }
  }
  if (next(gone)[0] !== undefined) dropLanes(state, (port) => gone[port] === true)
}

export function commitRoute(state: LayoutState, route: Route): void {
  // B58: replacing a route in place (same id) must take its splitter taps with it. Otherwise the old tap keeps its
  // splitter on the new route's tiles, which may now be an underground span: the splitter stands with no input, the
  // logical edge still looks connected, and the reconciler finds "nothing missing".
  if (state.routes[route.id] !== undefined) ripRoute(state, route.id)
  // B37: pole lines on the route's tiles give way.
  evictPoleLines(state, route.tiles)
  state.routes[route.id] = route
  state.routeOrder.push(route.id)
  pushLanes(state, route)
  for (const k of route.tiles) claimRouteTile(state, k, route.id)
  for (const s of route.spans) {
    let list = state.spans[s.line]
    if (list === undefined) {
      list = []
      state.spans[s.line] = list
    }
    list.push(s.span)
  }
  bumpLayout(state)
}

/**
 * Re-rooting (seed 11 g108): trunk `id` goes (its consumer moves), but tap `tapId` keeps its belt: the tap takes over the
 * trunk's steps up to its splitter and becomes the route from the trunk's source. The splitter stays where it is with
 * its trunk-side output left dead (that tile stays reserved, empty), so every built belt of the kept part is unchanged
 * and the splitter sends everything to the tap. Taps on the kept part now hang off the re-rooted route; the trunk's
 * tail goes with its other taps, as `ripRoute`. Before this, a 400-tile coal tap was searched again from scratch
 * (~3M work units) each time the trunk's smelter moved. Returns the removed route ids, or undefined (nothing changed)
 * if the tap's splitter is not on the trunk.
 */
export function rerootTap(state: LayoutState, id: RouteId, tapId: RouteId, built = false): RouteId[] | undefined {
  const trunk = state.routes[id]
  const tap = state.routes[tapId]
  // `built` (B231): the faction's own layout, where built routes are `fixed` for plans but its relocation may re-root them.
  if (trunk === undefined || tap === undefined || tap.tapOf !== id || (!built && (trunk.fixed || tap.fixed))) return undefined
  if (trunk.fluid !== undefined) return rerootFluidTap(state, trunk, tap)
  const sp = tap.steps[0]
  if (sp === undefined || sp.kind !== "splitter") return undefined
  let at = -1
  for (let i = 0; i < trunk.steps.length && at < 0; i++) {
    const st = trunk.steps[i]
    if (st.kind === "belt" && st.x === sp.x && st.y === sp.y) at = i
  }
  if (at < 0) return undefined
  const prefix = trunk.steps.slice(0, at)
  // B158: claim only the tiles the trunk itself owns. A trunk that is itself a tap starts with a splitter on its outer
  // trunk: that head tile belongs to the outer route (the tap's `tiles` exclude it), and claiming it here left the
  // re-rooted route owning a tile the outer trunk still listed.
  const owned: Record<number, boolean> = {}
  for (const k of trunk.tiles) owned[k] = true
  const kept: Record<number, boolean> = {}
  for (const st of prefix) {
    const k = tkey(st.x, st.y)
    if (owned[k] === true) kept[k] = true
  }
  // Taps on the kept part move to the re-rooted route; the tap leaves the trunk, so the rip below spares them.
  for (const rid of state.routeOrder) {
    const r = state.routes[rid]
    const s0 = r.steps[0]
    if (rid !== tapId && r.tapOf === id && s0?.kind === "splitter" && kept[tkey(s0.x, s0.y)]) r.tapOf = tapId
  }
  const ownSteps = jointAsBuilt(state, tap, 0)
  tap.tapOf = trunk.tapOf
  const removed = ripRoute(state, id)
  const head = tkey(sp.x, sp.y)
  const tiles: number[] = []
  for (const st of prefix) {
    const k = tkey(st.x, st.y)
    if (owned[k] === true) tiles.push(k)
    // B590: a splitter inside the line holds its second tile too.
    if (st.kind === "splitter" && owned[tkey(st.x2!, st.y2!)] === true) tiles.push(tkey(st.x2!, st.y2!))
  }
  tiles.push(head)
  const spans: Route["spans"] = []
  let ugs = 0
  for (let i = 0; i < prefix.length; i++) {
    const st = prefix[i]
    const out = prefix[i + 1]
    if (st.kind !== "ug-in" || out === undefined) continue
    ugs++
    const line = lineKey(st.x, st.y, st.dir)
    const a = st.dir % 2 === 1 ? math.min(st.x, out.x) : math.min(st.y, out.y)
    const b = st.dir % 2 === 1 ? math.max(st.x, out.x) : math.max(st.y, out.y)
    spans.push({ line, span: { a, b, route: tapId } })
  }
  for (const k of tiles) claimRouteTile(state, k, tapId)
  for (const sp2 of spans) (state.spans[sp2.line] ??= []).push(sp2.span)
  const tiers = joinTiers(tap, ownSteps, trunk, prefix)
  tap.steps = [...tiers.taken, ...tiers.own]
  tap.tiles = [...tiles, ...tap.tiles]
  tap.spans = [...spans, ...tap.spans]
  tap.from = trunk.from
  tap.startDir = trunk.startDir
  tap.length += prefix.length
  tap.undergrounds += ugs
  tap.cost += trunk.cost * (prefix.length / math.max(1, trunk.length))
  // A tunnel's crossed tile lies between the kept underground pair around it.
  const own: Record<number, boolean> = {}
  for (const k of tiles) own[k] = true
  const tunnels = (trunk.tunnels ?? []).filter((t) => (own[tkey(t.x - 1, t.y)] && own[tkey(t.x + 1, t.y)]) || (own[tkey(t.x, t.y - 1)] && own[tkey(t.x, t.y + 1)]))
  if (tunnels.length > 0) tap.tunnels = [...tunnels, ...(tap.tunnels ?? [])]
  claimOpenOutputs(state, tap)
  bumpLayout(state)
  return removed
}

function tierRank(belt: string): number {
  for (let i = 0; i < DEFAULT_TIER_NAMES.length; i++) if (DEFAULT_TIER_NAMES[i].belt === belt) return i
  return -1
}

/** P101: the tier mark for an underground pair that replaces steps `a` and `b` of `r`: ends of two tiers would not connect. */
export function pairTier(r: Route, a: RouteStep, b: RouteStep): string | undefined {
  const x = stepTier(r, a).belt
  const y = stepTier(r, b).belt
  const fast = tierRank(y) > tierRank(x) ? y : x
  return fast !== r.belt ? fast : undefined
}

/** P101: the entity names step `s` of `r` is built with. */
export function stepTier(r: Route, s: RouteStep): { belt: string; underground: string; splitter: string } {
  return (s.tier !== undefined ? DEFAULT_TIER_NAMES.find((t) => t.belt === s.tier) : undefined) ?? r
}

/** P101: a copy of step `s` built with tier `tier` (its belt's name) on a line of tier `line`: marked only where the two differ. */
export function withTier(s: RouteStep, tier: string, line: string): RouteStep {
  const mark = tier !== line ? tier : undefined
  if (s.tier === mark) return s
  const out = { ...s }
  out.tier = mark
  return out
}

/** P101: raises line `r` to `tier`. Pieces already built as fast or faster (`slow`) stay as they are; older marks go (B564). */
export function raiseLine(r: Route, tier: { belt: string; underground: string; splitter: string }, slow: (this: void, belt: string) => boolean): void {
  r.belt = tier.belt
  r.underground = tier.underground
  r.splitter = tier.splitter
  r.steps = r.steps.map((s) => withTier(s, s.tier !== undefined && !slow(s.tier) ? s.tier : tier.belt, tier.belt))
}

/** P101: the tier of the splitter step `s` of `r`: the fastest of the lines it joins, so a trunk is never slowed. */
function splitterTier(state: LayoutState, r: Route, s: RouteStep): { belt: string; underground: string; splitter: string } {
  let best = stepTier(r, s)
  const owner = state.routeOcc[tkey(s.x, s.y)]
  for (const id of present(r.tapOf, owner)) {
    const o = id !== r.id ? state.routes[id] : undefined
    if (o === undefined || o.fluid !== undefined) continue
    const on = o.steps.find((t) => t.x === s.x && t.y === s.y)
    if (on === undefined) continue
    const t = stepTier(o, on)
    if (tierRank(t.belt) > tierRank(best.belt)) best = t
  }
  return best
}

export function splitterName(state: LayoutState, r: Route, s: RouteStep): string {
  return splitterTier(state, r, s).splitter
}

/** P101: `r`'s steps with the splitter it joins `trunk` by marked with the tier it stands as, before the trunk goes. */
function jointAsBuilt(state: LayoutState, r: Route, at: number): RouteStep[] {
  const s = r.steps[at]
  if (s === undefined || s.kind !== "splitter") return r.steps
  const joint = withTier(s, splitterTier(state, r, s).belt, r.belt)
  return joint === s ? r.steps : r.steps.map((o, i) => i === at ? joint : o)
}

/**
 * P101: line `r` (its own steps `own`) takes over the steps `taken` of `from`. Every piece keeps the tier it is built with.
 * The line is named by the slower of the two, so a later upgrade reaches all of it; pieces of another tier are marked.
 */
function joinTiers(r: Route, own: RouteStep[], from: Route, taken: RouteStep[]): { own: RouteStep[]; taken: RouteStep[] } {
  const slow = tierRank(from.belt) < tierRank(r.belt) ? from : r
  const line = { belt: slow.belt, underground: slow.underground, splitter: slow.splitter }
  const keep = (of: Route, steps: RouteStep[]): RouteStep[] => steps.map((s) => withTier(s, stepTier(of, s).belt, line.belt))
  const out = { own: keep(r, own), taken: keep(from, taken) }
  r.belt = line.belt
  r.underground = line.underground
  r.splitter = line.splitter
  return out
}

/**
 * B590: the splitter step `i` of `r` when it stands inside the line (left from a join or a tap whose other line went):
 * `x`,`y` is the tile the line goes on from, `x2`,`y2` the one whose output it does not use. As the line's last piece it
 * goes on into the consumer's port.
 */
export function innerFork(state: LayoutState, r: Route, i: number): { x: number; y: number; dir: number; x2: number; y2: number } | undefined {
  const s = r.steps[i]
  const next = r.steps[i + 1]
  if (s === undefined || s.kind !== "splitter" || s.x2 === undefined || s.y2 === undefined) return undefined
  // A tap's first step stands on the line it taps: both outputs go on.
  if (i === 0 && r.tapOf !== undefined) return undefined
  // The line's own join at its end: the other line goes on, not this one.
  if (next === undefined && (r.merge ?? r.mergeSplitter) !== undefined) return undefined
  const m = next === undefined ? findModule(state, r.to.module) : undefined
  const p = m !== undefined ? findPort(m, r.to.port) : undefined
  const port = m !== undefined && p !== undefined ? portOutside(m, p) : undefined
  // The next piece may be a splitter itself and take this output on either of its tiles.
  const ahead = (x: number, y: number): boolean => {
    if (next === undefined) return port !== undefined && port.x === x && port.y === y
    const ax = x + DX[s.dir]
    const ay = y + DY[s.dir]
    return (next.x === ax && next.y === ay) || (next.x2 === ax && next.y2 === ay)
  }
  const first = ahead(s.x, s.y)
  if (first === ahead(s.x2, s.y2)) return undefined
  return first ? { x: s.x, y: s.y, dir: s.dir, x2: s.x2, y2: s.y2 } : { x: s.x2, y: s.y2, dir: s.dir, x2: s.x, y2: s.y }
}

/** B590: the tile the unused output of an inner fork faces. */
function openOutput(f: { dir: number; x2: number; y2: number }): number {
  return tkey(f.x2 + DX[f.dir], f.y2 + DY[f.dir])
}

/** B590: `r` takes the free tiles in front of its inner forks' open outputs, so no other line is laid there and fed by them. */
function claimOpenOutputs(state: LayoutState, r: Route): void {
  for (let i = 0; i < r.steps.length; i++) {
    const f = r.steps[i].kind === "splitter" ? innerFork(state, r, i) : undefined
    if (f === undefined) continue
    const k = openOutput(f)
    if (state.routeOcc[k] !== undefined || state.occ[k] !== undefined || state.reserved[k] !== undefined || state.mine?.[k] !== undefined) continue
    claimRouteTile(state, k, r.id)
    r.tiles.push(k)
  }
}

/** B289: the step of belt `trunk` that the provider-group join of `r` (side-load or merge splitter) lands on, or -1. */
export function mergeJoinIndex(trunk: Route, r: Route): number {
  const j = r.mergeSplitter ?? r.merge
  if (j === undefined || trunk.fluid !== undefined || r.fluid !== undefined) return -1
  for (let i = 0; i < trunk.steps.length; i++) if (trunk.steps[i].kind === "belt" && trunk.steps[i].x === j.x && trunk.steps[i].y === j.y) return i
  return -1
}

/**
 * B289 (`b288` seed 44444, min 885): `mergeId` joins belt route `trunkId` (a provider-group merge, D76's replacement
 * feed) and takes over the trunk's tail from its join tile on: every built piece of it stays, now carrying only the
 * merging provider's items. The trunk's first part goes (with the taps on it); taps on the kept tail and other joins
 * onto it move to the merge route. Returns the removed routes, or undefined when `mergeId` does not join `trunkId`.
 */
export function rerootMerge(state: LayoutState, trunkId: RouteId, mergeId: RouteId): RouteId[] | undefined {
  const trunk = state.routes[trunkId]
  const m = state.routes[mergeId]
  if (trunk === undefined || m === undefined || trunkId === mergeId) return undefined
  // B313 (b312r seed 11): a merge that joins a trunk to reach one of its taps goes elsewhere. Re-rooted, it took the
  // trunk's consumer as its own (the circuit block's iron route ended at an engine cell), and every repair rerouted it
  // there again: blue science stopped for 2+ game-hours. Only a merge for the trunk's own port takes over its tail.
  if (m.to.module !== trunk.to.module || m.to.port !== trunk.to.port) return undefined
  const at = mergeJoinIndex(trunk, m)
  if (at < 0) return undefined
  // A merge splitter replaces the join tile's belt; a side-load ends beside it and the trunk's belt there stays.
  const tail = trunk.steps.slice(m.mergeSplitter !== undefined ? at + 1 : at)
  const head: Record<number, boolean> = {}
  for (let i = 0; i < at; i++) {
    const st = trunk.steps[i]
    head[tkey(st.x, st.y)] = true
    // A tap's own splitter (its first step) holds its second tile too.
    if (st.kind === "splitter") head[tkey(st.x2!, st.y2!)] = true
    const f = innerFork(state, trunk, i)
    if (f !== undefined) head[openOutput(f)] = true
  }
  const tiles = trunk.tiles.filter((k) => head[k] !== true)
  const kept: Record<number, boolean> = {}
  for (const k of tiles) kept[k] = true
  for (const rid of state.routeOrder) {
    const r = state.routes[rid]
    const s0 = r.steps[0]
    if (rid !== mergeId && r.tapOf === trunkId && s0?.kind === "splitter" && kept[tkey(s0.x, s0.y)]) r.tapOf = mergeId
  }
  const tunnels = (trunk.tunnels ?? []).filter((t) => (kept[tkey(t.x - 1, t.y)] && kept[tkey(t.x + 1, t.y)]) || (kept[tkey(t.x, t.y - 1)] && kept[tkey(t.x, t.y + 1)]))
  const ownSteps = jointAsBuilt(state, m, m.steps.length - 1)
  const removed = ripRoute(state, trunkId)
  for (const k of tiles) claimRouteTile(state, k, mergeId)
  const spans: Route["spans"] = []
  let ugs = 0
  for (let i = 0; i < tail.length; i++) {
    const st = tail[i]
    const out = tail[i + 1]
    if (st.kind !== "ug-in" || out === undefined) continue
    ugs++
    const line = lineKey(st.x, st.y, st.dir)
    const a = st.dir % 2 === 1 ? math.min(st.x, out.x) : math.min(st.y, out.y)
    const b = st.dir % 2 === 1 ? math.max(st.x, out.x) : math.max(st.y, out.y)
    spans.push({ line, span: { a, b, route: mergeId } })
  }
  for (const s of spans) (state.spans[s.line] ??= []).push(s.span)
  const tiers = joinTiers(m, ownSteps, trunk, tail)
  m.steps = [...tiers.own, ...tiers.taken]
  m.tiles = [...m.tiles, ...tiles]
  m.spans = [...m.spans, ...spans]
  if (tunnels.length > 0) m.tunnels = [...(m.tunnels ?? []), ...tunnels]
  m.to = trunk.to
  m.blocker = trunk.blocker
  m.merge = trunk.merge
  m.mergeSplitter = trunk.mergeSplitter
  m.length += tail.length
  m.undergrounds += ugs
  m.cost += trunk.cost * (tail.length / math.max(1, trunk.length))
  claimOpenOutputs(state, m)
  bumpLayout(state)
  return removed
}

/** P101: what a built belt line hangs on, by connection. */
export interface LineLink {
  /** The line its first splitter takes from. */
  tapOf?: string
  /** The line it ends on, and whether it ends there from the side (all of it on one lane) or by a splitter (both lanes). */
  joins?: string
  side?: boolean
}

/** P101: every built belt line by connection, with the lines it is tapped from and joined to. */
export function lineLinks(state: LayoutState): Record<string, LineLink> {
  const out: Record<string, LineLink> = {}
  for (const id of state.routeOrder) {
    const r = state.routes[id]
    if (r.fluid !== undefined) continue
    const link = (out[r.conn] ??= {})
    const join = r.merge ?? r.mergeSplitter
    const joined = join !== undefined ? state.routeOcc[tkey(join.x, join.y)] : undefined
    const trunk = r.tapOf !== undefined ? state.routes[r.tapOf] : undefined
    if (trunk !== undefined && trunk.conn !== r.conn) link.tapOf = trunk.conn
    const main = joined !== undefined ? state.routes[joined] : undefined
    if (main !== undefined && main.conn !== r.conn) {
      link.joins = main.conn
      link.side = r.merge !== undefined
    }
  }
  return out
}

/** The line key of pipe-to-ground spans (apart from belt undergrounds: the two never connect). */
export function pipeLine(x: number, y: number, axis: number): string {
  return `p${axis === 1 ? `h${y}` : `v${x}`}`
}

/**
 * The step of `trunk` that tap `r` joins, or -1: the belt its splitter stands on, or (a fluid tap) the trunk's last plain
 * pipe beside the tap's first piece (a pipe joins every neighbouring pipe).
 */
export function tapJoinIndex(trunk: Route, r: Route): number {
  const s0 = r.steps[0]
  if (s0 === undefined) return -1
  if (trunk.fluid === undefined) {
    if (s0.kind !== "splitter") return -1
    for (let i = 0; i < trunk.steps.length; i++) if (trunk.steps[i].kind === "belt" && trunk.steps[i].x === s0.x && trunk.steps[i].y === s0.y) return i
    return -1
  }
  let at = -1
  for (let i = 0; i < trunk.steps.length; i++) {
    const st = trunk.steps[i]
    if (st.kind === "pipe" && math.abs(st.x - s0.x) + math.abs(st.y - s0.y) === 1) at = i
  }
  return at
}

/**
 * B270: `rerootTap` for a fluid line. The tap takes over the trunk's pieces up to the pipe it joins (that pipe included,
 * every built piece unchanged); the tail past it goes, with its taps. Taps and joining lines on the kept part move to the
 * re-rooted route, and so do the kept pumps' poles.
 */
function rerootFluidTap(state: LayoutState, trunk: Route, tap: Route): RouteId[] | undefined {
  if (tap.fluid === undefined || tap.fluid.name !== trunk.fluid!.name) return undefined
  const at = tapJoinIndex(trunk, tap)
  if (at < 0) return undefined
  const prefix = trunk.steps.slice(0, at + 1)
  // The joined pipe now leads on into the tap (a plain pipe's direction is the route's, not the entity's).
  const j = prefix[at]
  const s0 = tap.steps[0]
  for (let d = 0; d < 4; d++) if (j.x + DX[d] === s0.x && j.y + DY[d] === s0.y) prefix[at] = { ...j, dir: d }
  return transferFluidRoute(state, trunk, tap, prefix)
}

/** Tile a directional fluid endpoint feeds next. A plain pipe connects in every direction. */
function fluidOutputAt(last: RouteStep): { x: number; y: number } | undefined {
  const n = last.kind === "pump" ? 2 : last.kind === "pipe-ug-out" ? 1 : 0
  return n > 0 ? { x: last.x + n * DX[last.dir], y: last.y + n * DY[last.dir] } : undefined
}

function fluidEndsAt(last: RouteStep, outside: { x: number; y: number }, inside: { x: number; y: number }): boolean {
  const offset = last.kind === "pump" ? 1 : 0
  if (last.x + offset * DX[last.dir] !== outside.x || last.y + offset * DY[last.dir] !== outside.y) return false
  if (last.kind === "pipe") return true
  const outlet = fluidOutputAt(last)
  return outlet !== undefined && outlet.x === inside.x && outlet.y === inside.y
}

/** The first pipe of a trunk reached by a same-fluid joining route, in flow order. */
export function fluidJoinIndex(trunk: Route, r: Route): number {
  const last = r.steps[r.steps.length - 1]
  if (r.joins !== trunk.id || r.fluid === undefined || r.fluid.name !== trunk.fluid?.name || last === undefined) return -1
  const outlet = fluidOutputAt(last)
  return trunk.steps.findIndex((st) => st.kind === "pipe" && (last.kind === "pipe"
    ? math.abs(st.x - last.x) + math.abs(st.y - last.y) === 1
    : outlet !== undefined && st.x === outlet.x && st.y === outlet.y))
}

function transferFluidRoute(state: LayoutState, trunk: Route, branch: Route, steps: RouteStep[]): RouteId[] {
  const id = trunk.id
  const tapId = branch.id
  const owned: Record<number, boolean> = {}
  for (const k of trunk.tiles) owned[k] = true
  const tiles: number[] = []
  const kept: Record<number, boolean> = {}
  for (const st of steps) {
    const ks = [tkey(st.x, st.y)]
    if (st.kind === "pump") ks.push(tkey(st.x + DX[st.dir], st.y + DY[st.dir]))
    for (const k of ks) {
      if (owned[k] !== true || kept[k] === true) continue
      kept[k] = true
      tiles.push(k)
    }
  }
  // Taps on the kept part move to the re-rooted route (the rip below spares them), and so do lines joining it (B149).
  for (const rid of state.routeOrder) {
    const r = state.routes[rid]
    if (rid === tapId) continue
    if (r.tapOf === id) {
      const j = trunk.steps[tapJoinIndex(trunk, r)]
      if (j !== undefined && kept[tkey(j.x, j.y)]) r.tapOf = tapId
    }
    const join = trunk.steps[fluidJoinIndex(trunk, r)]
    if (join !== undefined && kept[tkey(join.x, join.y)]) r.joins = tapId
  }
  // The kept pumps' poles: their line is the trunk's, which the rip removes.
  const oldLine = pumpPoleLine(id)
  const newLine = pumpPoleLine(tapId)
  const pumpTiles: Record<number, boolean> = {}
  for (const st of steps) if (st.kind === "pump") pumpTiles[tkey(st.x, st.y)] = true
  const movedPoles: PoleId[] = []
  for (const p of state.poles ?? []) {
    if (p.line !== oldLine) continue
    let near = false
    for (let dx = -2; dx <= 2 && !near; dx++) for (let dy = -2; dy <= 2 && !near; dy++) if (pumpTiles[tkey(p.x + dx, p.y + dy)]) near = true
    if (!near) continue
    releasePoleTile(state, tkey(p.x, p.y), oldLine)
    p.line = newLine
    p.id = `${p.id}:r` as PoleId
    claimPoleTile(state, tkey(p.x, p.y), newLine)
    movedPoles.push(p.id)
  }
  branch.tapOf = trunk.tapOf
  const removed: RouteId[] = []
  removed.push(...ripRoute(state, id))
  if (movedPoles.length > 0) {
    const line = (state.poleLines ?? []).find((l) => l.id === newLine)
    if (line !== undefined) for (const pid of movedPoles) line.poles.push(pid)
    else state.poleLines = [...(state.poleLines ?? []), { id: newLine, to: tapId as unknown as ModuleId, from: "pump", poles: movedPoles }]
  }
  const spans: Route["spans"] = []
  let ugs = 0
  for (let i = 0; i < steps.length; i++) {
    const st = steps[i]
    const out = steps[i + 1]
    if (st.kind !== "pipe-ug-in" || out === undefined) continue
    ugs++
    const axis = st.dir % 2
    spans.push({ line: pipeLine(st.x, st.y, axis), span: { a: axis === 1 ? math.min(st.x, out.x) : math.min(st.y, out.y), b: axis === 1 ? math.max(st.x, out.x) : math.max(st.y, out.y), route: tapId } })
  }
  for (const k of tiles) claimRouteTile(state, k, tapId)
  for (const sp of spans) (state.spans[sp.line] ??= []).push(sp.span)
  branch.steps = [...steps, ...branch.steps]
  branch.tiles = [...tiles, ...branch.tiles]
  branch.spans = [...spans, ...branch.spans]
  branch.from = trunk.from
  branch.startDir = trunk.startDir
  branch.length += steps.length
  branch.undergrounds += ugs
  branch.cost += trunk.cost * (steps.length / math.max(1, trunk.length))
  bumpLayout(state)
  return removed
}

/** Removes a route (and the splitter taps hanging off it). Returns the removed route ids. */
/**
 * B88: routes `rids` and every route that taps one of them, at any depth (what `ripRoute` takes with each): the routes a
 * connection's own route carries. Layout order.
 */
export function tapTree(state: LayoutState, rids: RouteId[]): RouteId[] {
  const inTree: Record<string, boolean> = {}
  for (const id of rids) if (state.routes[id] !== undefined) inTree[id] = true
  let grew = true
  while (grew) {
    grew = false
    for (const id of state.routeOrder) {
      const t = state.routes[id]?.tapOf
      if (!inTree[id] && t !== undefined && inTree[t]) {
        inTree[id] = true
        grew = true
      }
    }
  }
  return state.routeOrder.filter((id) => inTree[id])
}

/**
 * B91: routes `rids` and every route that depends on one of them, at any depth: its splitter taps (`tapOf`), the
 * provider-group joins onto its belt (a side-load `merge` or a `mergeSplitter` on one of its tiles), and the same-fluid
 * line that `joins` it beside a pipe (B149: a second provider ends beside the line already feeding the port). A route
 * that moves takes them with it: a join left behind points at a tile the trunk may no longer run straight through
 * (sweep 922c77c seed 2034469: a growth rerouted a trunk into a curve under a built merge splitter; the splitter cut
 * it), and a fluid `joins` left behind ends beside a pipe that is no longer there (`checkLayoutIndexes`: "joins … not a
 * line of its fluid"). Layout order.
 */
export function dependentRoutes(state: LayoutState, rids: RouteId[]): RouteId[] {
  const inTree: Record<string, boolean> = {}
  const tiles: Record<number, boolean> = {}
  const add = (id: string): void => {
    inTree[id] = true
    for (const k of state.routes[id]?.tiles ?? []) tiles[k] = true
  }
  for (const id of rids) if (state.routes[id] !== undefined) add(id)
  let grew = true
  while (grew) {
    grew = false
    for (const id of state.routeOrder) {
      if (inTree[id]) continue
      const r = state.routes[id]
      if (r === undefined) continue
      const join = r.merge ?? r.mergeSplitter
      if ((r.tapOf !== undefined && inTree[r.tapOf]) || (join !== undefined && tiles[tkey(join.x, join.y)]) || (r.joins !== undefined && inTree[r.joins])) {
        add(id)
        grew = true
      }
    }
  }
  return state.routeOrder.filter((id) => inTree[id])
}

/** M7b: the pole line of a fluid route's pumps (one pole beside each pump; the pole planner joins it to the network). */
export function pumpPoleLine(route: string): PoleLineId {
  return `pump:${route}` as PoleLineId
}

/** B430: gives belt route `id` the connection `conn` and the id that goes with it, everywhere the layout names it. */
export function renameRoute(state: LayoutState, id: RouteId, conn: ConnectionId): RouteId {
  const r = state.routes[id]
  const to = routeId(`route:${conn}`)
  if (r === undefined || r.fluid !== undefined || to === id || state.routes[to] !== undefined) return id
  for (const k of r.tiles) if (state.routeOcc[k] === id) claimRouteTile(state, k, to)
  // New records: `cloneLayout` shares them between layouts, and an edit in place renamed the route's undergrounds in the
  // other copies too (B435: a cutover's trial copy broke the faction's own index).
  for (const s of r.spans) {
    const list = state.spans[s.line]
    if (list !== undefined) state.spans[s.line] = list.map((x) => (x.route === id ? { ...x, route: to } : x))
  }
  r.spans = r.spans.map((s) => ({ ...s, span: { ...s.span, route: to } }))
  for (const other of state.routeOrder) {
    const o = state.routes[other]
    if (o?.tapOf === id) o.tapOf = to
    if (o?.joins === id) o.joins = to
  }
  r.id = to
  r.conn = conn
  delete state.routes[id]
  state.routes[to] = r
  state.routeOrder[state.routeOrder.indexOf(id)] = to
  bumpLayout(state)
  return to
}

export function ripRoute(state: LayoutState, id: RouteId): RouteId[] {
  const route = state.routes[id]
  if (route === undefined) return []
  const removed: RouteId[] = [id]
  for (const other of [...state.routeOrder]) {
    if (state.routes[other]?.tapOf === id) for (const r of ripRoute(state, other)) removed.push(r)
  }
  for (const k of route.tiles) releaseRouteTile(state, k, id)
  // M7b: a fluid route's pump poles go with it.
  if (route.fluid !== undefined) {
    const line = pumpPoleLine(id)
    const kept: PlannedPole[] = []
    for (const p of state.poles ?? []) {
      if (p.line === line) releasePoleTile(state, tkey(p.x, p.y), line)
      else kept.push(p)
    }
    if (state.poles !== undefined) state.poles = kept
    if (state.poleLines !== undefined) state.poleLines = state.poleLines.filter((l) => l.id !== line)
  }
  for (const s of route.spans) {
    const list = state.spans[s.line]
    if (list === undefined) continue
    const kept = list.filter((x) => x.route !== id)
    if (kept.length > 0) state.spans[s.line] = kept
    else delete state.spans[s.line]
  }
  delete state.routes[id]
  const i = state.routeOrder.indexOf(id)
  if (i >= 0) state.routeOrder.splice(i, 1)
  bumpLayout(state)
  return removed
}

// ---------------------------------------------------------------------------------------------------------
// Derived-index checker. This checks the layout's internal bookkeeping only; `checkLayout` below checks geometry and
// terrain. Keeping the two separate makes this useful after pure mutations and on replay fixtures without a surface.
export interface LayoutIndexCheck {
  problems: string[]
}

/**
 * Checks that the canonical module/route/pole collections agree with their derived lookup indexes. This deliberately
 * reports every mismatch instead of throwing at the first one, so a failed replay explains the whole stale-state
 * chain. It accepts compatible old layouts: optional indexes that are absent are treated as empty.
 */
export function checkLayoutIndexes(state: LayoutState): LayoutIndexCheck {
  const problems: string[] = []
  const moduleIds: Record<string, boolean> = {}
  for (const m of state.modules) {
    if (moduleIds[m.id]) problems.push(`duplicate module ${m.id}`)
    moduleIds[m.id] = true
    for (const k of moduleTiles(m)) if (state.occ[k] !== moduleTag(m.id)) problems.push(`module ${m.id} tile ${keyX(k)},${keyY(k)} indexed as ${state.occ[k] ?? "free"}`)
  }

  const order: Record<string, boolean> = {}
  for (const id of state.routeOrder) {
    if (order[id]) problems.push(`route ${id} occurs twice in routeOrder`)
    order[id] = true
    const route = state.routes[id]
    if (route === undefined) {
      problems.push(`routeOrder contains missing route ${id}`)
      continue
    }
    // B88: a tap whose trunk is gone (a replanned connection's route replaced the trunk it tapped; telemetry crashed on it).
    if (route.tapOf !== undefined && state.routes[route.tapOf] === undefined) problems.push(`route ${id} taps missing route ${route.tapOf}`)
    for (const k of route.tiles) {
      if (state.routeOcc[k] === id) continue
      const owner = state.routeOcc[k]
      const or = owner !== undefined ? state.routes[owner] : undefined
      const kx = keyX(k)
      const ky = keyY(k)
      const joinText = (x: Route | undefined): string => x === undefined ? "-" : `tap=${x.tapOf ?? "-"} merge=${x.merge !== undefined ? `${x.merge.x},${x.merge.y}` : "-"} ms=${x.mergeSplitter !== undefined ? `${x.mergeSplitter.x},${x.mergeSplitter.y}` : "-"}`
      const around = (x: Route | undefined): string => {
        if (x === undefined) return "-"
        const out: string[] = []
        for (const st of x.steps) if (math.abs(st.x - kx) <= 1 && math.abs(st.y - ky) <= 1) out.push(`${st.kind}@${st.x},${st.y}/${st.dir}${st.kind === "splitter" ? ` x2=${st.x2},${st.y2}` : ""}`)
        return out.join(" ")
      }
      problems.push(`route ${id} tile ${kx},${ky} indexed as ${owner ?? "free"} [${id}: ${joinText(route)} steps ${around(route)}; ${owner ?? "-"}: ${joinText(or)} steps ${around(or)}]`)
    }
    for (const s of route.spans) {
      const found = state.spans[s.line]?.some((x) => x.route === id && x.a === s.span.a && x.b === s.span.b) ?? false
      if (!found) problems.push(`route ${id} span ${s.line}:${s.span.a}..${s.span.b} is not indexed`)
    }
  }
  for (const [id] of pairs(state.routes)) if (!order[id as string]) problems.push(`route ${id as string} missing from routeOrder`)
  for (const [k, id] of pairs(state.routeOcc)) {
    const route = state.routes[id as string]
    if (route === undefined) problems.push(`routeOcc ${keyX(k as number)},${keyY(k as number)} names missing route ${id as string}`)
    else if (route.tiles.indexOf(k as number) < 0) problems.push(`routeOcc ${keyX(k as number)},${keyY(k as number)} is not a tile of ${id as string}`)
  }
  for (const [line, spans] of pairs(state.spans)) {
    for (const span of spans as UgSpan[]) {
      const route = state.routes[span.route]
      if (route === undefined) problems.push(`span ${line as string}:${span.a}..${span.b} names missing route ${span.route}`)
      else if (!route.spans.some((s) => s.line === line && s.span.a === span.a && s.span.b === span.b)) problems.push(`span ${line as string}:${span.a}..${span.b} is not owned by route ${span.route}`)
    }
  }

  const listedPoleIds: Record<string, boolean> = {}
  const lineIds: Record<string, boolean> = {}
  for (const line of state.poleLines ?? []) {
    if (lineIds[line.id]) problems.push(`duplicate pole line ${line.id}`)
    lineIds[line.id] = true
    for (const id of line.poles) listedPoleIds[id] = true
  }
  const actualPoleIds: Record<string, boolean> = {}
  for (const pole of state.poles ?? []) {
    actualPoleIds[pole.id] = true
    if (!lineIds[pole.line]) problems.push(`pole ${pole.id} names missing line ${pole.line}`)
    if (!listedPoleIds[pole.id]) problems.push(`pole ${pole.id} is missing from line ${pole.line}`)
    const k = tkey(pole.x, pole.y)
    if (state.occ[k] !== poleTag(pole.line)) problems.push(`pole ${pole.id} tile ${pole.x},${pole.y} indexed as ${state.occ[k] ?? "free"}`)
  }
  for (const line of state.poleLines ?? []) {
    for (const id of line.poles) if (!actualPoleIds[id]) problems.push(`pole line ${line.id} names missing pole ${id}`)
  }
  return { problems }
}

/** Whether a span overlaps any on its line (other than `except`'s); returns the owners it overlaps. */
export function spanConflicts(state: LayoutState, line: string, a: number, b: number): string[] {
  const out: string[] = []
  const list = state.spans[line]
  if (list !== undefined) for (const s of list) if (s.a <= b && a <= s.b) out.push(s.route)
  return out
}

// ---------------------------------------------------------------------------------------------------------
// Independent checker: what the acceptance tests assert about a finished layout.

/**
 * M7b: a fluid route connects from its `pipe-out` port's outside tile to its `pipe-in` port's: each entity joins the
 * next along the flow (a pipe-to-ground pair within reach, a pump two tiles long), and the last connects into the port.
 */
function checkPipeRoute(state: LayoutState, r: Route, to: PlacedModule, toPort: Port, claim: (this: void, route: Route, x: number, y: number, what: string) => void, rule: BrokenRule): void {
  const fm = r.from !== undefined ? findModule(state, r.from.module) : undefined
  const fp = fm !== undefined && r.from !== undefined ? findPort(fm, r.from.port) : undefined
  if (fm === undefined || fp === undefined) {
    rule(r.id, `unknown source`)
    return
  }
  let at = portOutside(fm, fp)
  // B120: a tap starts beside a plain pipe of the line it taps.
  const trunk = r.tapOf !== undefined ? state.routes[r.tapOf] : undefined
  if (r.tapOf !== undefined) {
    const s0 = r.steps[0]
    const beside = trunk !== undefined && s0 !== undefined && trunk.steps.some((t) => t.kind === "pipe" && math.abs(t.x - s0.x) + math.abs(t.y - s0.y) === 1)
    if (!beside) rule(r.id, `tap does not start beside a pipe of ${r.tapOf}`)
    else at = { x: s0.x, y: s0.y }
  }
  for (let i = 0; i < r.steps.length; i++) {
    const s = r.steps[i]
    if (s.x !== at.x || s.y !== at.y) rule(r.id, `step ${i} (${s.kind}) at ${s.x},${s.y}, expected ${at.x},${at.y}`)
    claim(r, s.x, s.y, s.kind)
    if (s.kind === "pipe-ug-in") {
      const out = r.steps[i + 1]
      if (out === undefined || out.kind !== "pipe-ug-out" || out.dir !== s.dir || out.x !== s.x + DX[s.dir] * (math.abs(out.x - s.x) + math.abs(out.y - s.y)) || out.y !== s.y + DY[s.dir] * (math.abs(out.x - s.x) + math.abs(out.y - s.y))) {
        rule(r.id, `pipe-to-ground at ${s.x},${s.y} has no exit on its line`)
        return
      }
      claim(r, out.x, out.y, out.kind)
      at = { x: out.x + DX[s.dir], y: out.y + DY[s.dir] }
      i++
    } else if (s.kind === "pump") {
      claim(r, s.x + DX[s.dir], s.y + DY[s.dir], "pump")
      at = { x: s.x + 2 * DX[s.dir], y: s.y + 2 * DY[s.dir] }
    } else at = { x: s.x + DX[s.dir], y: s.y + DY[s.dir] }
  }
  const last = r.steps[r.steps.length - 1]
  if (r.joins !== undefined) {
    const line = state.routes[r.joins]
    const beside = line !== undefined && fluidJoinIndex(line, r) >= 0
    if (line === undefined || line.fluid?.name !== r.fluid?.name || line.to.module !== r.to.module || line.to.port !== r.to.port) rule(r.id, `joins ${r.joins}, not a line of its fluid to ${r.to.module}.${r.to.port}`)
    else if (!beside) rule(r.id, `does not end beside a pipe of ${r.joins}`)
    return
  }
  const end = portOutside(to, toPort)
  const inner = portTile(to, toPort)
  const ok = last !== undefined && fluidEndsAt(last, end, inner)
  if (!ok) rule(r.id, `does not end on ${r.to.module}.${r.to.port}'s outside tile connecting into it`)
}

export interface LayoutCheck {
  problems: string[]
  /** B597: of `problems`, the routes that break a connection rule (B354), not those on ground something else holds. */
  broken: { route: string; what: string }[]
}

type BrokenRule = (this: void, route: string, what: string) => void

function hardTerrain(b: number): boolean {
  return b === WATER || b === CLIFF || b === UNKNOWN || b === OWN || b === FOREIGN
}

/**
 * Checks a layout: module footprints are disjoint and on placeable terrain; every route is continuous from its
 * producer's outside tile into its consumer's port tile from the required side, stays out of every footprint,
 * water, cliffs and other structures, shares no tile with another route, and its undergrounds respect the tier's
 * maximum and do not interleave with others on the same line.
 */
export function checkLayout(state: LayoutState, terrain: TerrainView, maxUnderground: (this: void, ug: string) => number): LayoutCheck {
  const problems: string[] = []
  const broken: LayoutCheck["broken"] = []
  const rule: BrokenRule = (route, what) => {
    problems.push(`${route}: ${what}`)
    broken.push({ route, what })
  }
  const foot: Record<number, string> = {}
  for (const m of state.modules) {
    for (const k of moduleTiles(m)) {
      if (foot[k] !== undefined) problems.push(`modules ${foot[k]} and ${m.id} overlap`)
      foot[k] = m.id
    }
  }
  // B406: a module's own underground pieces inside a route's tunnel cut it (the reconciler routes a flagged route again).
  const tunnels = routeTunnelMaps(state)
  for (const m of state.modules) {
    const ends = moduleTunnelEnds(m.def)
    if (ends.length === 0) continue
    const cuts = tunnelCuts(ends, m.origin, tunnels)
    for (const rid of state.routeOrder) {
      const at = cuts[rid]
      if (at !== undefined) rule(rid, `its tunnel is cut by an underground of module ${m.id} at ${at.x},${at.y}`)
    }
  }
  const used: Record<number, string> = {}
  const claim = (route: Route, x: number, y: number, what: string): void => {
    const k = tkey(x, y)
    if (used[k] !== undefined && used[k] !== route.id) problems.push(`${route.id}: ${what} at ${x},${y} shares a tile with ${used[k]}`)
    used[k] = route.id
    if (foot[k] !== undefined) problems.push(`${route.id}: ${what} at ${x},${y} inside module ${foot[k]}`)
    if (hardTerrain(terrain.belt?.(x, y) ?? terrain.block(x, y))) problems.push(`${route.id}: ${what} at ${x},${y} on blocked terrain`)
  }
  const lines: Record<string, { a: number; b: number; route: string }[]> = {}
  for (const id of state.routeOrder) {
    const r = state.routes[id]
    const to = findModule(state, r.to.module)
    const toPort = to ? findPort(to, r.to.port) : undefined
    if (!to || !toPort) {
      rule(id, `unknown target ${r.to.module}.${r.to.port}`)
      continue
    }
    if (r.fluid !== undefined) {
      checkPipeRoute(state, r, to, toPort, claim, rule)
      continue
    }
    const target = portTile(to, toPort)
    const portDir = math.floor(toPort.dir / 4)
    // The first tile: a belt-out's outside tile (or a splitter tap / an external stub).
    let expect: Vec | undefined
    let heading = -1
    let merged = false
    if (r.from !== undefined && r.tapOf === undefined) {
      const fm = findModule(state, r.from.module)
      const fp = fm ? findPort(fm, r.from.port) : undefined
      if (!fm || !fp) rule(id, `unknown source`)
      else {
        expect = portOutside(fm, fp)
        heading = math.floor(fp.dir / 4)
      }
    }
    for (let i = 0; i < r.steps.length; i++) {
      const s = r.steps[i]
      // A provider-group splitter merge ends the route: the branch arrives beside the trunk and the splitter replaces
      // both tiles, so the route stops here and joins the trunk's route to the same consumer.
      if (s.kind === "splitter" && i === r.steps.length - 1 && s.x2 !== undefined && s.y2 !== undefined && expect !== undefined && s.x2 === expect.x && s.y2 === expect.y) {
        claim(r, s.x2, s.y2, "splitter")
        const owner = state.routeOcc[tkey(s.x, s.y)]
        // B427: the splitter's trunk side is this route's own (`rerootMerge` with no belt left past the join).
        if (owner === r.id && heading === s.dir) {
          expect = { x: s.x + DX[s.dir], y: s.y + DY[s.dir] }
          heading = s.dir
          break
        }
        const other = owner !== undefined ? state.routes[owner] : undefined
        if (other === undefined || other.id === r.id || !routeFeedsPort(state, other.id, r.to)) {
          rule(id, `merge splitter ${s.x},${s.y} is not a route to ${r.to.module}.${r.to.port}`)
        }
        expect = undefined
        merged = true
        break
      }
      // B427: a merge that took over a retired mine's belt (`rerootMerge`) enters its splitter on the branch side and leaves on
      // the trunk side. Read as a break, that sound belt was rerouted by the B354 repair: 49 times, 10,868 pieces in 44 seeds.
      if (s.kind === "splitter" && expect !== undefined && heading === s.dir && s.x2 === expect.x && s.y2 === expect.y && state.routeOcc[tkey(s.x, s.y)] === r.id) {
        claim(r, s.x, s.y, "splitter")
        claim(r, s.x2, s.y2, "splitter")
        expect = { x: s.x + DX[s.dir], y: s.y + DY[s.dir] }
        heading = s.dir
        continue
      }
      if (expect !== undefined && (s.x !== expect.x || s.y !== expect.y)) rule(id, `step ${i} (${s.kind}) at ${s.x},${s.y}, expected ${expect.x},${expect.y}`)
      if (s.kind === "splitter") {
        // B172: a tap's splitter replaces a straight belt of its trunk, in the same direction. On an underground end
        // it replaces that end and cuts the trunk (a tap's tunnel under its own trunk put the entrance there).
        if (i === 0 && r.tapOf !== undefined) {
          const on = state.routes[r.tapOf]?.steps.find((t) => t.kind !== "splitter" && t.x === s.x && t.y === s.y)
          if (on !== undefined && (on.kind !== "belt" || on.dir !== s.dir)) rule(id, `tap splitter at ${s.x},${s.y} stands on ${on.kind}/${on.dir} of ${r.tapOf}`)
        }
        claim(r, s.x2!, s.y2!, "splitter")
        expect = { x: s.x2! + DX[s.dir], y: s.y2! + DY[s.dir] }
        heading = s.dir
        continue
      }
      claim(r, s.x, s.y, s.kind)
      if (heading >= 0 && s.kind !== "belt" && s.dir !== heading) rule(id, `${s.kind} at ${s.x},${s.y} not entered straight`)
      if (heading >= 0 && s.kind === "belt" && s.dir === (heading + 2) % 4) rule(id, `belt at ${s.x},${s.y} turns back`)
      if (s.kind === "ug-in") {
        const out = r.steps[i + 1]
        if (out === undefined || out.kind !== "ug-out" || out.dir !== s.dir) {
          rule(id, `underground entrance at ${s.x},${s.y} has no exit`)
          continue
        }
        const dist = math.abs(out.x - s.x) + math.abs(out.y - s.y)
        if (out.x !== s.x + DX[s.dir] * dist || out.y !== s.y + DY[s.dir] * dist) rule(id, `underground exit off line at ${out.x},${out.y}`)
        // P101: a stretch taken over from a faster line reaches as far as its own pieces do.
        const reach = maxUnderground(stepTier(r, s).underground)
        if (dist > reach) rule(id, `underground ${dist} > max ${reach}`)
        const line = lineKey(s.x, s.y, s.dir)
        const a = s.dir % 2 === 1 ? math.min(s.x, out.x) : math.min(s.y, out.y)
        const b = s.dir % 2 === 1 ? math.max(s.x, out.x) : math.max(s.y, out.y)
        lines[line] ??= []
        for (const o of lines[line]) if (o.a <= b && a <= o.b) rule(id, `underground span ${line} ${a}..${b} interleaves with ${o.route}`)
        lines[line].push({ a, b, route: id })
        expect = { x: out.x, y: out.y }
        heading = s.dir
        continue
      }
      expect = { x: s.x + DX[s.dir], y: s.y + DY[s.dir] }
      heading = s.dir
    }
    if (r.blocker) claim(r, r.blocker.x, r.blocker.y, "side-load blocker")
    // Arrival: into the port tile with the port's direction, or from the required side. A provider-group merge ends
    // on another belt of the same consumer: that belt (and its route) carries the joined flow into the port.
    const end = r.merge ?? target
    let want = toPort.side === undefined ? portDir : toPort.side === "left" ? (portDir + 1) % 4 : (portDir + 3) % 4
    if (r.merge !== undefined) {
      want = r.merge.side === "left" ? (r.merge.dir + 1) % 4 : (r.merge.dir + 3) % 4
      const owner = state.routeOcc[tkey(r.merge.x, r.merge.y)]
      const other = owner !== undefined ? state.routes[owner] : undefined
      if (other === undefined || other.id === r.id || !routeFeedsPort(state, other.id, r.to)) {
        rule(id, `merge target ${r.merge.x},${r.merge.y} is not a route to ${r.to.module}.${r.to.port}`)
      }
    }
    if (merged) continue
    if (expect === undefined || expect.x !== end.x || expect.y !== end.y) rule(id, `does not end at ${to.id}.${toPort.id} (${target.x},${target.y})`)
    else if (heading !== want) rule(id, `arrives at ${to.id}.${toPort.id} heading ${heading}, needs ${want}`)
  }
  // B174: a trunk tile takes one join. Two splitters (taps or merges) on it overlap, and a side-load into a splitter
  // has no belt to land on.
  const joined: Record<number, string> = {}
  for (const id of state.routeOrder) {
    const r = state.routes[id]
    const s0 = r.steps[0]
    for (const j of present<{ x: number; y: number }>(r.merge ?? r.mergeSplitter, r.tapOf !== undefined && s0?.kind === "splitter" ? s0 : undefined)) {
      const k = tkey(j.x, j.y)
      if (joined[k] !== undefined && joined[k] !== id) rule(id, `joins the trunk at ${j.x},${j.y} where ${joined[k]} already joins`)
      joined[k] = id
    }
  }
  return { problems, broken }
}

/**
 * B57 relocation candidates: the goal ports a failed plan's router proved walled in (`sealed` on the goal side, the flood
 * not cut by the window edge), on modules of `layout`, in evidence order. B76: a port some route of `layout` already
 * ends at is not a candidate: its lane is walled in by its own feed belt, the module is fed, and relocating it tore down
 * working red-science smelters (vps-b75-r4410923 n15/n17, no science for 130 min).
 */
export function sealedGoalPorts(layout: LayoutState, evidence: { kind: string; subject: string; sealed?: { side: "start" | "goal"; port: PortRef; edge?: boolean } }[]): { port: PortRef; subject: string }[] {
  const fed: Record<string, boolean> = {}
  for (const rid of layout.routeOrder) {
    const r = layout.routes[rid]
    if (r !== undefined) fed[`${r.to.module}.${r.to.port}`] = true
  }
  const out: { port: PortRef; subject: string }[] = []
  for (const ev of evidence) {
    const s = ev.sealed
    if (ev.kind !== "route" || s === undefined || s.side !== "goal" || s.edge === true) continue
    if (findModule(layout, s.port.module) === undefined || fed[`${s.port.module}.${s.port.port}`]) continue
    out.push({ port: s.port, subject: ev.subject })
  }
  return out
}

/**
 * B577: every port a failed plan's router proved walled in, on modules of `layout`: unfed inputs (`sealedGoalPorts`), then
 * outputs (the start side of a route).
 */
export function sealedPorts(layout: LayoutState, evidence: { kind: string; subject: string; sealed?: { side: "start" | "goal"; port: PortRef; edge?: boolean } }[]): { port: PortRef; subject: string; side: "input" | "output" }[] {
  const out: { port: PortRef; subject: string; side: "input" | "output" }[] = []
  for (const s of sealedGoalPorts(layout, evidence)) out.push({ port: s.port, subject: s.subject, side: "input" })
  for (const ev of evidence) {
    const s = ev.sealed
    if (ev.kind !== "route" || s === undefined || s.side !== "start" || s.edge === true) continue
    const m = findModule(layout, s.port.module)
    const p = m !== undefined ? findPort(m, s.port.port) : undefined
    if (p !== undefined && (p.kind === "belt-out" || p.kind === "pipe-out")) out.push({ port: s.port, subject: ev.subject, side: "output" })
  }
  return out
}

/**
 * B83: whether any of routes `rids` brings items to port `to` in the layout: a plain route ends on the port's tile; a
 * provider-group merge (side-load or splitter) lands if the route owning its trunk tile does, followed a few hops.
 * vps-b81-r5480563 (and vps-d68a): copper side-load stubs onto a trunk the layout no longer had; every entity of the
 * edge's routes stood, so the reconciler's repair found "nothing missing" while no copper reached the smelter.
 */
export function routesLand(layout: LayoutState, rids: string[], to: PortRef): boolean {
  const m = findModule(layout, to.module)
  const p = m !== undefined ? findPort(m, to.port) : undefined
  if (m === undefined || p === undefined) return false
  // A route's last belt is the port's outside tile (the module's input inserter picks up from it).
  const goal = portOutside(m, p)
  const inner = portTile(m, p)
  for (const rid of rids) {
    let r: Route | undefined = layout.routes[rid as RouteId]
    for (let hop = 0; hop < 8 && r !== undefined; hop++) {
      // B149/B158: a fluid line joining another ends beside one of its pipes, not on the port's tile; follow the joined
      // line. Without this a valid second feed read as "does not reach its port" and the reconciler rerouted it in place
      // forever (`2 feeds: 0/s arrives`, B83/B88).
      if (r.joins !== undefined) {
        const next: Route | undefined = layout.routes[r.joins]
        r = next !== undefined && next.id !== r.id ? next : undefined
        continue
      }
      const join: { x: number; y: number } | undefined = r.merge ?? r.mergeSplitter
      if (join === undefined) {
        if (endsAt(r, to, goal, inner)) return true
        // M7 (seed 11 g78): a merge onto a splitter tap's trunk lands through the tap (mergeGoals offers trunk tiles
        // above a tap). Taps of taps too, a few levels down.
        if (tapsReach(layout, r.id, to, goal, inner)) return true
        break
      }
      const owner: RouteId | undefined = layout.routeOcc[tkey(join.x, join.y)]
      r = owner !== undefined && owner !== r.id ? layout.routes[owner] : undefined
    }
  }
  return false
}

/**
 * B614: the routes the items of `rids` go along, the lines they tap and those they merge into included, and how many ticks
 * the way takes at `speed` tiles/tick (a tapped trunk counts whole). Pipes take no time.
 */
export function itemWay(layout: LayoutState, rids: string[], speed: (this: void, belt: string) => number): { routes: string[]; ticks: number } {
  const routes: string[] = []
  const seen: Record<string, boolean> = {}
  let ticks = 0
  const open: RouteId[] = []
  for (const rid of rids) open.push(rid as RouteId)
  while (open.length > 0) {
    const rid = open.pop()
    let r: Route | undefined = rid !== undefined ? layout.routes[rid] : undefined
    while (r !== undefined && seen[r.id] !== true) {
      seen[r.id] = true
      routes.push(r.id)
      if (r.tapOf !== undefined) open.push(r.tapOf)
      if (r.fluid !== undefined) {
        r = r.joins !== undefined ? layout.routes[r.joins] : undefined
        continue
      }
      let tiles = 1
      for (let i = 1; i < r.steps.length; i++) tiles += math.abs(r.steps[i].x - r.steps[i - 1].x) + math.abs(r.steps[i].y - r.steps[i - 1].y)
      ticks += math.ceil(tiles / speed(r.belt))
      const join: { x: number; y: number } | undefined = r.merge ?? r.mergeSplitter
      const owner: RouteId | undefined = join !== undefined ? layout.routeOcc[tkey(join.x, join.y)] : undefined
      r = owner !== undefined ? layout.routes[owner] : undefined
    }
  }
  return { routes, ticks }
}

function endsAt(r: Route, to: PortRef, goal: { x: number; y: number }, inner: { x: number; y: number }): boolean {
  const last = r.steps[r.steps.length - 1]
  if (r.to.module !== to.module || r.to.port !== to.port || last === undefined) return false
  if (r.fluid !== undefined && last.kind !== "pipe") return fluidEndsAt(last, goal, inner)
  return (last.x === goal.x && last.y === goal.y) || (last.x === inner.x && last.y === inner.y)
}

/**
 * Whether route `rid` goes to port `to`, itself or through its splitter taps (a merge onto a tap's trunk, M7), or, for a
 * route that merges into another (B122: a replacement joining another replacement's belt), through the route it joins.
 */
export function routeFeedsPort(layout: LayoutState, rid: RouteId, to: PortRef): boolean {
  let r: Route | undefined = layout.routes[rid]
  for (let hop = 0; hop < 8 && r !== undefined; hop++) {
    if (feedsDirect(layout, r, to)) return true
    const join: { x: number; y: number } | undefined = r.merge ?? r.mergeSplitter
    if (join === undefined) return false
    const owner: RouteId | undefined = layout.routeOcc[tkey(join.x, join.y)]
    r = owner !== undefined && owner !== r.id ? layout.routes[owner] : undefined
  }
  return false
}

/**
 * B132 (seed 11, minute 180): a tap is only a tap of its parent if its first splitter stands on a parent tile. A
 * re-rooted tap had its steps reversed: the first splitter was on another route and the last one was on the parent, so
 * the route physically led nowhere. `tapsReach` still followed it to n22 and the repair found "nothing missing".
 */
function tapOnRoute(layout: LayoutState, t: Route, parent: RouteId): boolean {
  const p = layout.routes[parent]
  const s0 = t.steps[0]
  if (p === undefined || s0 === undefined || s0.kind !== "splitter") return false
  if (p.tiles.indexOf(tkey(s0.x, s0.y)) >= 0) return true
  return s0.x2 !== undefined && s0.y2 !== undefined && p.tiles.indexOf(tkey(s0.x2, s0.y2)) >= 0
}

/** Whether route `r` goes to port `to`, itself or through its splitter taps (up to 8 levels). */
function feedsDirect(layout: LayoutState, r: Route, to: PortRef): boolean {
  if (r.to.module === to.module && r.to.port === to.port) return true
  let level: RouteId[] = [r.id]
  for (let depth = 0; depth < 8 && level.length > 0; depth++) {
    const next: RouteId[] = []
    for (const id of layout.routeOrder) {
      const t = layout.routes[id]
      if (t?.tapOf === undefined || level.indexOf(t.tapOf) < 0) continue
      if (!tapOnRoute(layout, t, t.tapOf)) continue
      if (t.to.module === to.module && t.to.port === to.port) return true
      next.push(t.id)
    }
    level = next
  }
  return false
}

/** Whether a splitter tap of route `rid` (or a tap of one, up to 8 levels) ends at port `to`. */
function tapsReach(layout: LayoutState, rid: RouteId, to: PortRef, goal: { x: number; y: number }, inner: { x: number; y: number }): boolean {
  let level: RouteId[] = [rid]
  for (let depth = 0; depth < 8 && level.length > 0; depth++) {
    const next: RouteId[] = []
    for (const id of layout.routeOrder) {
      const t = layout.routes[id]
      if (t?.tapOf === undefined || level.indexOf(t.tapOf) < 0) continue
      if (!tapOnRoute(layout, t, t.tapOf)) continue
      if (endsAt(t, to, goal, inner)) return true
      next.push(t.id)
    }
    level = next
  }
  return false
}

/**
 * M7 (B): whether the items of route `rid` reach port `to`, by position: a route that joins another (side-load or
 * splitter merge) feeds only what lies downstream of its join on that route: the route's own end, and the splitter taps
 * at or after the join (taps of taps too). `routesLand` accepts any tap of the joined trunk; a join below a tap's
 * splitter does not feed that tap.
 */
export function landsDownstream(layout: LayoutState, rid: string, to: PortRef, carries?: (this: void, r: Route) => boolean): boolean {
  const m = findModule(layout, to.module)
  const p = m !== undefined ? findPort(m, to.port) : undefined
  if (m === undefined || p === undefined) return false
  const goal = portOutside(m, p)
  const inner = portTile(m, p)
  let r: Route | undefined = layout.routes[rid as RouteId]
  let from = 0
  for (let hop = 0; hop < 8 && r !== undefined; hop++) {
    if (carries !== undefined && !carries(r)) return false
    const join: { x: number; y: number } | undefined = r.merge ?? r.mergeSplitter
    if (join === undefined) return reachesFrom(layout, r, from, to, goal, inner, 0, carries)
    const owner: RouteId | undefined = layout.routeOcc[tkey(join.x, join.y)]
    const next: Route | undefined = owner !== undefined && owner !== r.id ? layout.routes[owner] : undefined
    if (next === undefined) return false
    from = -1
    for (let i = 0; i < next.steps.length && from < 0; i++) if (next.steps[i].x === join.x && next.steps[i].y === join.y) from = i
    if (from < 0) return false
    r = next
  }
  return false
}

/**
 * M7 (B): whether items put onto the route belt at tile (x, y) (a merge goal) reach port `to`: the route's end, or a
 * splitter tap at or after that tile. Ports that cannot be resolved count as not reached.
 */
export function pointFeeds(layout: LayoutState, x: number, y: number, to: PortRef, carries?: (this: void, r: Route) => boolean): boolean {
  const owner: RouteId | undefined = layout.routeOcc[tkey(x, y)]
  const r = owner !== undefined ? layout.routes[owner] : undefined
  const m = findModule(layout, to.module)
  const p = m !== undefined ? findPort(m, to.port) : undefined
  if (r === undefined || m === undefined || p === undefined) return false
  let at = -1
  for (let i = 0; i < r.steps.length && at < 0; i++) if (r.steps[i].x === x && r.steps[i].y === y) at = i
  if (at < 0) return false
  if (reachesFrom(layout, r, at, to, portOutside(m, p), portTile(m, p), 0, carries)) return true
  // A merge route's items go on to the route it joins.
  return (r.merge ?? r.mergeSplitter) !== undefined && landsDownstream(layout, r.id, to, carries)
}

/**
 * B476: whether items on route `r` at step `at` reach port `to`: over the route's end, a tap at or after the step, or the
 * route it joins. A port that is not in the layout can't be judged: true.
 */
export function stepFeeds(layout: LayoutState, r: Route, at: number, to: PortRef): boolean {
  const m = findModule(layout, to.module)
  const p = m !== undefined ? findPort(m, to.port) : undefined
  if (m === undefined || p === undefined) return true
  if (reachesFrom(layout, r, at, to, portOutside(m, p), portTile(m, p), 0)) return true
  return (r.merge ?? r.mergeSplitter) !== undefined && landsDownstream(layout, r.id, to)
}

function reachesFrom(layout: LayoutState, r: Route, from: number, to: PortRef, goal: { x: number; y: number }, inner: { x: number; y: number }, depth: number, carries?: (this: void, r: Route) => boolean): boolean {
  if (carries !== undefined && !carries(r)) return false
  if (endsAt(r, to, goal, inner)) return true
  if (depth >= 8) return false
  for (const id of layout.routeOrder) {
    const t = layout.routes[id]
    const s0 = t?.steps[0]
    if (t === undefined || t.tapOf !== r.id || s0 === undefined) continue
    let at = -1
    for (let i = from; i < r.steps.length && at < 0; i++) if (r.steps[i].x === s0.x && r.steps[i].y === s0.y) at = i
    if (at >= 0 && reachesFrom(layout, t, 0, to, goal, inner, depth + 1, carries)) return true
  }
  return false
}

/** B84: whether a route of the layout already starts at belt-out port `from` (directly, not as a splitter tap). */
export function portFeedsRoute(layout: LayoutState, from: PortRef): boolean {
  for (const rid of layout.routeOrder) {
    const r = layout.routes[rid]
    if (r !== undefined && r.tapOf === undefined && r.from !== undefined && r.from.module === from.module && r.from.port === from.port) return true
  }
  return false
}

/**
 * B86: whether route `rid` dangles: it is a provider-group merge (side-load or splitter) whose trunk tile no route owns
 * any more, followed through a chain of merges. A plain route never dangles. A dangling stub brings nothing to its port.
 */
export function routeDangles(layout: LayoutState, rid: string): boolean {
  let r: Route | undefined = layout.routes[rid as RouteId]
  for (let hop = 0; hop < 8 && r !== undefined; hop++) {
    // B149: a fluid line joining another dangles when that line is gone.
    if (r.joins !== undefined) {
      const next: Route | undefined = layout.routes[r.joins]
      if (next === undefined || next.id === r.id) return true
      r = next
      continue
    }
    const join: { x: number; y: number } | undefined = r.merge ?? r.mergeSplitter
    if (join === undefined) return false
    const owner: RouteId | undefined = layout.routeOcc[tkey(join.x, join.y)]
    if (owner === undefined || owner === r.id) return true
    r = layout.routes[owner]
  }
  return r === undefined
}
