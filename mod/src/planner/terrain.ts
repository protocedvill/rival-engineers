// Terrain model at runtime (SPEC §5.3, §5.6): a per-faction tile occupancy view of a region, filled chunk by chunk under a
// per-tick budget (no full-map scans per tick) and kept current by marking chunks dirty when entities are built, mined
// or destroyed on them. Lives in `storage` (sparse per-chunk tables). `terrainView` exposes it as the pure TerrainView
// the planner uses.

import { LuaEntity, LuaSurface, MapPosition } from "factorio:runtime"
import { boxTiles, CLIFF, FOREIGN, FREE, keyX, keyY, OWN, Rect, ROCK, TerrainView, tkey, TREE, UNKNOWN, Vec, WATER } from "./grid"
import { findEntities } from "../work"
import { isPassing } from "../world/passing"
import { cache as registerCache } from "../cache-registry"

export interface ChunkScan {
  /** Tile index (ly × 32 + lx) → obstacle class; absent = free. */
  block: Record<number, number>
  /** Tile index → resource index (TerrainState.resources), absent = none. */
  ore: Record<number, number>
  tick: number
  /** Whether any tile is water (absent on scans saved before 2026-12-17: computed on first use). */
  water?: boolean
}

export interface TerrainState {
  id: string
  surface: string
  /** The faction's force: its entities are OWN, every other force's are FOREIGN. */
  force: string
  chunks: Record<number, ChunkScan>
  /** Chunk keys waiting for a (re)scan, in order. */
  queue: number[]
  queued: Record<number, boolean>
  resources: string[]
  resourceIndex: Record<string, number>
  /** Chunks scanned so far (telemetry). */
  scans: number
  /** B249: bumped when a scan adds a chunk or changes which of its tiles are water or out of the map. */
  waterRev?: number
  /** B448: large islands a failed walk found: chunk key → the whole chunk (true) or its island tiles by index. */
  isle?: Record<number, true | Record<number, boolean>>
  /** B448: chunk key of a failed walk's target → the tick its land was last looked at. */
  isleTries?: Record<number, number>
  /** B448: the tick of the last look, wherever it was: one look a second at most. */
  isleLooked?: number
  /** B505: ground the crew found no way to when it was to fill water from there: tile key → the tick that ends. */
  noShore?: Record<number, number>
}

declare global {
  interface RivalEngineersStorage {
    terrains?: Record<string, TerrainState>
  }
}

function terrains(): Record<string, TerrainState> {
  storage.terrains ??= {}
  return storage.terrains
}

export function getTerrain(id: string): TerrainState | undefined {
  return terrains()[id]
}

export function newTerrain(id: string, surface: string, force: string): TerrainState {
  const t: TerrainState = { id, surface, force, chunks: {}, queue: [], queued: {}, resources: [], resourceIndex: {}, scans: 0 }
  terrains()[id] = t
  return t
}

export function deleteTerrain(id: string): void {
  delete terrains()[id]
}

function enqueue(t: TerrainState, cx: number, cy: number): void {
  const k = tkey(cx, cy)
  if (t.queued[k]) return
  t.queued[k] = true
  t.queue.push(k)
}

/**
 * Queues every chunk overlapping `area` (world tiles) that is not scanned yet. D62: with `known`, only the chunks it
 * allows (the rest stay UNKNOWN to the planner).
 */
/**
 * M7d.5: scan the ground a remote site and its connection to the plan's centre need. A pumpjack field chosen from the
 * surface can sit in charted-but-unscanned chunks; the planner then sees UNKNOWN there and refuses a pole line that
 * exists on the map. Queue a corridor, not the whole bounding box, so the scan cost stays proportional to the route.
 */
export function requestCorridor(t: TerrainState | undefined, from: Vec, to: Vec, halfWidth = 48): void {
  if (t === undefined) return
  const dx = to.x - from.x
  const dy = to.y - from.y
  const steps = math.max(1, math.ceil(math.max(math.abs(dx), math.abs(dy)) / 32))
  for (let i = 0; i <= steps; i++) {
    const x = from.x + (dx * i) / steps
    const y = from.y + (dy * i) / steps
    requestArea(t, { x: math.floor(x - halfWidth), y: math.floor(y - halfWidth), w: 2 * halfWidth, h: 2 * halfWidth })
  }
}

export function requestArea(t: TerrainState, area: Rect, known?: (this: void, cx: number, cy: number) => boolean): void {
  const cx1 = math.floor(area.x / 32)
  const cy1 = math.floor(area.y / 32)
  const cx2 = math.floor((area.x + area.w - 1) / 32)
  const cy2 = math.floor((area.y + area.h - 1) / 32)
  for (let cy = cy1; cy <= cy2; cy++) {
    for (let cx = cx1; cx <= cx2; cx++) if (t.chunks[tkey(cx, cy)] === undefined && (known === undefined || known(cx, cy))) enqueue(t, cx, cy)
  }
}

export function terrainReady(t: TerrainState): boolean {
  return t.queue.length === 0
}

function resourceId(t: TerrainState, name: string): number {
  let i = t.resourceIndex[name]
  if (i === undefined) {
    t.resources.push(name)
    i = t.resources.length
    t.resourceIndex[name] = i
  }
  return i
}

/** M7c.9: whether `e` is a structure the planner never plans over (OWN or FOREIGN in the scan). */
export function isStructure(e: LuaEntity): boolean {
  const type = e.type
  return !isPassing(e) && type !== "tree" && type !== "simple-entity" && type !== "cliff" && type !== "resource"
}

function classify(t: TerrainState, e: LuaEntity): number | undefined {
  const type = e.type
  if (isPassing(e)) return undefined
  if (type === "tree") return TREE
  if (type === "simple-entity") return ROCK
  if (type === "cliff") return CLIFF
  // Ghosts of other forces are their planned structures: never plan over them (M5a.2).
  if (type === "entity-ghost") return e.force.name === t.force ? OWN : FOREIGN
  return e.force.name === t.force ? OWN : FOREIGN
}

/** Scans one chunk (it must be generated). */
export function scanChunk(t: TerrainState, surface: LuaSurface, cx: number, cy: number): void {
  const x0 = cx * 32
  const y0 = cy * 32
  const area = { left_top: { x: x0, y: y0 }, right_bottom: { x: x0 + 32, y: y0 + 32 } }
  const scan: ChunkScan = { block: {}, ore: {}, tick: game.tick }
  const set = (x: number, y: number, b: number): void => {
    const lx = x - x0
    const ly = y - y0
    if (lx < 0 || ly < 0 || lx >= 32 || ly >= 32) return
    const i = ly * 32 + lx
    const old = scan.block[i]
    if (old === undefined || old < b) scan.block[i] = b
  }
  for (const tile of surface.find_tiles_filtered({ area, collision_mask: "water_tile" })) set(tile.position.x, tile.position.y, WATER)
  for (const tile of surface.find_tiles_filtered({ area, name: "out-of-map" })) set(tile.position.x, tile.position.y, UNKNOWN)
  for (const e of findEntities(surface, { area })) {
    if (!e.valid) continue
    if (e.type === "resource") {
      const x = math.floor(e.position.x)
      const y = math.floor(e.position.y)
      if (x >= x0 && y >= y0 && x < x0 + 32 && y < y0 + 32) {
        const i = (y - y0) * 32 + (x - x0)
        scan.ore[i] = resourceId(t, e.name)
      }
      continue
    }
    const b = classify(t, e)
    if (b === undefined) continue
    const box = e.bounding_box
    // M7 (seed 11 g113): a diagonal cliff's box is turned (`orientation`): its tiles are the turned rectangle's.
    for (const p of boxTiles(box.left_top, box.right_bottom, box.orientation)) set(p.x, p.y, b)
  }
  scan.water = hasWater(scan)
  const prev = t.chunks[tkey(cx, cy)]
  if (prev === undefined || landChanged(prev, scan)) {
    t.waterRev = (t.waterRev ?? 0) + 1
    forgetGround(t, cx, cy)
    // B448: filled water may have joined an island to the mainland: forget the islands here; a failed walk finds them again.
    if (prev !== undefined && t.isle !== undefined && nearIsle(t, cx, cy)) {
      delete t.isle
      delete t.isleTries
      delete groundMemos[t.id]
    }
  }
  t.chunks[tkey(cx, cy)] = scan
  t.scans++
}

function hasWater(scan: ChunkScan): boolean {
  for (const [, b] of pairs(scan.block)) if (b === WATER) return true
  return false
}

/** Soak memory: the tile's chunk is scanned and has no water (`TerrainView.landChunk`). */
function landChunk(t: TerrainState, x: number, y: number): boolean {
  const c = t.chunks[tkey(math.floor(x / 32), math.floor(y / 32))]
  if (c === undefined) return false
  c.water ??= hasWater(c)
  return !c.water
}

/** P142: like `landChunk`, and no tile of it lies off the map. */
function allLand(t: TerrainState, x: number, y: number): boolean {
  if (!landChunk(t, x, y)) return false
  const { block } = t.chunks[tkey(math.floor(x / 32), math.floor(y / 32))]!
  for (let j = 0; j < 1024; j++) if (block[j] === UNKNOWN) return false
  return true
}

/** Water, unscanned or land: all the island check reads of a tile. */
function landClass(b: number | undefined): number {
  return b === WATER ? 1 : b === UNKNOWN ? 2 : 0
}

/** B249: whether a rescan changed which tiles of the chunk are water or out of the map. */
function landChanged(a: ChunkScan, b: ChunkScan): boolean {
  for (let i = 0; i < 1024; i++) if (landClass(a.block[i]) !== landClass(b.block[i])) return true
  return false
}

/**
 * B249: the island memo (`runtime.ts` `islands`) of each terrain, kept across planner views. An island answer depends
 * only on which tiles are water or unscanned, and the memo gives the same answers in any order of queries, so it
 * stays exact until `waterRev` changes. Never saved: after a load it starts empty and gives the same answers.
 */
const islandMemos: Record<string, { t: TerrainState; rev: number; known: Record<number, boolean> }> = registerCache("terrain.islandMemos", {})

function islandMemo(t: TerrainState): Record<number, boolean> {
  const rev = t.waterRev ?? 0
  const m = islandMemos[t.id]
  // Codex review: a terrain replaced under the same id (a new state) starts a new memo.
  if (m !== undefined && m.t === t && m.rev === rev) return m.known
  const fresh = { t, rev, known: {} }
  islandMemos[t.id] = fresh
  return fresh.known
}

/**
 * P142: the ground of each terrain's chunks (`ground.ts`), by what may be crossed. A chunk's answer depends on the water
 * near it, and on whether land there is a small island (`runtime.ts` `islands`: up to 256 tiles, so 8 chunks long): a scan
 * that changes water forgets that far around; a new large island forgets all. Never saved, like the island memo.
 */
const FORGET_CHUNKS = 9
const groundMemos: Record<string, { t: TerrainState; by: Record<string, Record<number, true | number[]>> }> = registerCache("terrain.groundMemos", {})

function forgetGround(t: TerrainState, cx: number, cy: number): void {
  const m = groundMemos[t.id]
  if (m === undefined) return
  for (const [, chunks] of pairs(m.by)) for (let y = cy - FORGET_CHUNKS; y <= cy + FORGET_CHUNKS; y++) for (let x = cx - FORGET_CHUNKS; x <= cx + FORGET_CHUNKS; x++) delete chunks[tkey(x, y)]
}

/** The ground memo for undergrounds that cross `crossing` tiles and landfill that reaches `fill` tiles out. */
export function groundMemo(t: TerrainState, crossing: number, fill: number): Record<number, true | number[]> {
  let m = groundMemos[t.id]
  if (m === undefined || m.t !== t) m = groundMemos[t.id] = { t, by: {} }
  return (m.by[`${crossing}|${fill}`] ??= {})
}

/** B505: how long ground the crew could not stand on is no shore for fills (agent guess: buildings in the way can go). */
export const NO_SHORE_TICKS = 60 * 3600
/** B505: a patch of open ground larger than this is noted only within reach of the water (agent guess, a work bound). */
export const NO_SHORE_PATCH = 1024

/**
 * B505 (seed 1677299): the fill of the water tile at `tile` failed with no path to any spot in `reach` of it, one on each
 * connected patch of ground among them (B497): none of the free ground there can be walked to, nor the open ground it
 * joins. Later plans do not count it as shore (`claimView`), so they go round that water instead of a tile over. Returns
 * the tiles newly noted.
 */
export function noteNoShore(t: TerrainState, tile: Vec, reach: number, tick: number): number {
  const view = terrainView(t)
  const x0 = math.floor(tile.x)
  const y0 = math.floor(tile.y)
  const r = math.floor(reach)
  const until = (t.noShore ??= {})
  for (const [k, end] of pairs(until)) if (end <= tick) delete until[k as number]
  const seen: Record<number, boolean> = {}
  const near: number[] = []
  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      if (dx * dx + dy * dy > reach * reach || view.block(x0 + dx, y0 + dy) !== FREE) continue
      const k = tkey(x0 + dx, y0 + dy)
      seen[k] = true
      near.push(k)
    }
  }
  const patch = [...near]
  const edge: number[] = []
  for (let i = 0; i < patch.length && patch.length <= NO_SHORE_PATCH; i++) {
    const x = keyX(patch[i])
    const y = keyY(patch[i])
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const k = tkey(x + dx, y + dy)
      if (seen[k]) continue
      const b = view.block(x + dx, y + dy)
      // Review: a tree or rock on the patch is shore to plans as well; past it may be open ground, so it leads no farther.
      if (b === TREE || b === ROCK) edge.push(k)
      else if (b === FREE) patch.push(k)
      else continue
      seen[k] = true
    }
  }
  let n = 0
  for (const k of patch.length <= NO_SHORE_PATCH ? [...patch, ...edge] : near) {
    if (until[k] === undefined) n++
    until[k] = tick + NO_SHORE_TICKS
  }
  return n
}

/** B448: more land than this is taken as mainland (agent guess; seed 1459426's island was 15,344 tiles). */
export const ISLAND_GROUND_MAX = 65536
/** B448: land a failed walk already looked at is not looked at again for this long (agent guess, as `BAD_SPOT_TICKS`). */
export const ISLAND_RETRY_TICKS = 10 * 3600
/** B448: with unscanned ground at its edge, the land is looked at again after this long (time to scan it; agent guess). */
export const ISLAND_SCAN_TICKS = 1800
/** B448: at least this long between two looks (each can cost `ISLAND_GROUND_MAX` tiles; agent guess). */
export const ISLAND_LOOK_TICKS = 60

function nearIsle(t: TerrainState, cx: number, cy: number): boolean {
  for (let y = cy - 1; y <= cy + 1; y++) for (let x = cx - 1; x <= cx + 1; x++) if (t.isle![tkey(x, y)] !== undefined) return true
  return false
}

function onIsle(t: TerrainState, x: number, y: number): boolean {
  return t.isle !== undefined && inGround(t.isle, x, y)
}

/** Land tiles by chunk: the whole chunk (true) or its tiles by index. */
type Ground = Record<number, true | Record<number, boolean>>

function inGround(g: Ground, x: number, y: number): boolean {
  const cx = math.floor(x / 32)
  const cy = math.floor(y / 32)
  const c = g[tkey(cx, cy)]
  return c === true || (c !== undefined && c[(y - cy * 32) * 32 + (x - cx * 32)] === true)
}

/**
 * The land around a tile, a chunk without water at a time. `open`: it is more than `ISLAND_GROUND_MAX` tiles, or it
 * reaches `main`; `unknown`: the unscanned ground at its edge. Water in `fill` counts as land.
 */
function floodLand(t: TerrainState, sx: number, sy: number, main?: Ground, fill?: Record<number, boolean>): { found: Ground; tiles: number; unknown: Vec[]; open: boolean } {
  const found: Ground = {}
  const qx = [sx]
  const qy = [sy]
  const unknown: Vec[] = []
  let tiles = 0
  for (let i = 0; i < qx.length; i++) {
    const x = qx[i]
    const y = qy[i]
    const cx = math.floor(x / 32)
    const cy = math.floor(y / 32)
    const ck = tkey(cx, cy)
    if (main !== undefined && inGround(main, x, y)) return { found, tiles, unknown, open: true }
    const seen = found[ck]
    if (seen === true) continue
    const c = t.chunks[ck]
    if (c === undefined) {
      // Marked whole so it is asked for once; such a flood never becomes an island.
      found[ck] = true
      unknown.push({ x, y })
      continue
    }
    if (landChunk(t, x, y)) {
      found[ck] = true
      tiles += 1024
      for (let d = 0; d < 32; d++) {
        qx.push(cx * 32 + d, cx * 32 + d, cx * 32 - 1, cx * 32 + 32)
        qy.push(cy * 32 - 1, cy * 32 + 32, cy * 32 + d, cy * 32 + d)
      }
    } else {
      const j = (y - cy * 32) * 32 + (x - cx * 32)
      if (seen !== undefined && seen[j]) continue
      const b = c.block[j]
      if (b === WATER && fill?.[tkey(x, y)] !== true) continue
      if (b === UNKNOWN) continue // Out of the map: nobody walks there.
      if (seen === undefined) found[ck] = { [j]: true }
      else seen[j] = true
      tiles++
      qx.push(x + 1, x - 1, x, x)
      qy.push(y, y, y + 1, y - 1)
    }
    if (tiles > ISLAND_GROUND_MAX) return { found, tiles, unknown, open: true }
  }
  return { found, tiles, unknown, open: false }
}

/**
 * B448 (seed 1459426): a walk to `at` found no path at `tick`. Floods the land around it, a chunk without water at a time; if only
 * water bounds it and it holds none of `reach` (the hub, the crew), it is an island: every later plan reads it as
 * water (`runtime.ts` `islands`), as it does the small ones. Unscanned ground at its edge is asked for and the land is
 * looked at again on a later failed walk. Returns the island's tiles when it found a new one.
 */
export function learnIsland(t: TerrainState, at: Vec, reach: Vec[], tick: number): number | undefined {
  const sx = math.floor(at.x)
  const sy = math.floor(at.y)
  const start = tkey(math.floor(sx / 32), math.floor(sy / 32))
  if (onIsle(t, sx, sy)) return undefined
  const last = t.isleTries?.[start]
  if (last !== undefined && tick - last < ISLAND_RETRY_TICKS) return undefined
  if (t.isleLooked !== undefined && tick - t.isleLooked < ISLAND_LOOK_TICKS) return undefined
  t.isleLooked = tick
  const tries = (t.isleTries ??= {})
  tries[start] = tick
  const { found, tiles, unknown, open } = floodLand(t, sx, sy)
  if (open) return undefined
  if (unknown.length > 0) {
    tries[start] = tick - ISLAND_RETRY_TICKS + ISLAND_SCAN_TICKS
    for (const p of unknown) requestArea(t, { x: p.x, y: p.y, w: 1, h: 1 })
    return undefined
  }
  if (tiles === 0) return undefined
  for (const p of reach) if (inGround(found, math.floor(p.x), math.floor(p.y))) return undefined
  rememberIsland(t, found)
  return tiles
}

/** Adds the tiles of `more` to `ground`. */
function addGround(ground: Ground, more: Ground): void {
  for (const [k, c] of pairs(more)) {
    const old = ground[k as number]
    if (old === undefined || c === true) ground[k as number] = c
    else if (old !== true) for (const [j] of pairs(c as Record<number, boolean>)) old[j as number] = true
  }
}

/** B448: later plans read the land `found` as water. */
function rememberIsland(t: TerrainState, found: Ground): void {
  delete groundMemos[t.id]
  addGround((t.isle ??= {}), found)
}

/** Whether the tile is scanned and neither water nor off the map. */
function landTile(t: TerrainState, x: number, y: number): boolean {
  const cx = math.floor(x / 32)
  const cy = math.floor(y / 32)
  const c = t.chunks[tkey(cx, cy)]
  if (c === undefined) return false
  const b = c.block[(y - cy * 32) * 32 + (x - cx * 32)]
  return b !== WATER && b !== UNKNOWN
}

/**
 * B629: the first of `points` on land nobody can walk to, known to be an island or found to be one now, as after a failed
 * walk (`learnIsland`) but at once. Land at unscanned ground is not judged. Water under a point is filled by the build
 * (D83), so it carries the crew across; whether it can be filled is the planner's to say.
 *
 * B636 (user, in-session 2026-12-30: "build the islet fix first"): a piece within `build` tiles of ground the crew can
 * walk to is built from there. And water to be filled is no land: seed 5387208's plans were refused 3,000 times for an
 * "island" of the 3-4 tiles of water they were to fill, which was then remembered and could not be filled any more.
 */
export function landCutOff(t: TerrainState, points: Vec[], reach: Vec[], build: number): { x: number; y: number; tiles: number } | undefined {
  const main: Ground = {}
  const fill: Record<number, boolean> = {}
  for (const p of points) fill[tkey(math.floor(p.x), math.floor(p.y))] = true
  /** The tiles of the island around a land tile (0: a known one), undefined when the crew can walk there. */
  const island = (x: number, y: number): number | undefined => {
    if (onIsle(t, x, y)) return 0
    if (inGround(main, x, y)) return undefined
    const { found, tiles, unknown, open } = floodLand(t, x, y, main, fill)
    if (!open && unknown.length === 0 && tiles > 0 && !reach.some((r) => inGround(found, math.floor(r.x), math.floor(r.y)))) return tiles
    addGround(main, found)
    return undefined
  }
  for (const p of points) {
    const x = math.floor(p.x)
    const y = math.floor(p.y)
    if (!landTile(t, x, y)) continue
    const tiles = island(x, y)
    if (tiles === undefined) continue
    let near = false
    for (let dy = -build; dy <= build && !near; dy++) {
      for (let dx = -build; dx <= build && !near; dx++) {
        if (dx * dx + dy * dy <= build * build && landTile(t, x + dx, y + dy) && island(x + dx, y + dy) === undefined) near = true
      }
    }
    if (near) continue
    // Without the water to be filled.
    if (tiles > 0) rememberIsland(t, floodLand(t, x, y).found)
    return { x, y, tiles }
  }
  return undefined
}

/**
 * Scans up to `maxChunks` queued chunks. Chunks not generated yet are requested and retried later. Returns the
 * number scanned.
 */
export function stepTerrain(t: TerrainState, maxChunks: number): number {
  const surface = game.surfaces[t.surface]
  if (surface === undefined) return 0
  let scanned = 0
  let tries = t.queue.length
  while (scanned < maxChunks && t.queue.length > 0 && tries-- > 0) {
    const k = t.queue.shift()!
    const cx = keyX(k)
    const cy = keyY(k)
    if (!surface.is_chunk_generated({ x: cx, y: cy })) {
      surface.request_to_generate_chunks({ x: cx * 32 + 16, y: cy * 32 + 16 }, 0)
      t.queue.push(k)
      continue
    }
    delete t.queued[k]
    scanChunk(t, surface, cx, cy)
    scanned++
  }
  return scanned
}

/** Marks the chunks under a position/box dirty in every terrain of that surface (rescanned under budget). */
export function markDirty(surface: string, left: MapPosition, right: MapPosition): void {
  for (const [, t] of pairs(terrains())) {
    if (t.surface !== surface) continue
    for (let cy = math.floor(left.y / 32); cy <= math.floor(right.y / 32); cy++) {
      for (let cx = math.floor(left.x / 32); cx <= math.floor(right.x / 32); cx++) {
        if (t.chunks[tkey(cx, cy)] !== undefined) enqueue(t, cx, cy)
      }
    }
  }
}

export function onEntityChanged(entity: LuaEntity | undefined): void {
  if (entity === undefined || !entity.valid || storage.terrains === undefined) return
  const box = entity.bounding_box
  markDirty(entity.surface.name, box.left_top, box.right_bottom)
}

/**
 * Destroys `entity` and marks its ground for a rescan: `destroy()` raises no event the terrain model listens to
 * (M6a.2, seed 222: picked-up drills and dropped ghosts left their tiles OWN for good).
 */
export function destroyEntity(entity: LuaEntity): void {
  const surface = entity.surface.name
  const box = entity.bounding_box
  entity.destroy()
  markDirty(surface, box.left_top, box.right_bottom)
}

/**
 * Drains every terrain's dirty queue under a per-terrain budget. The planner entries drain their own region on demand,
 * but removals between entries (a pick-up, a dropped ghost) would otherwise wait for the next entry, and a synchronous
 * planGrowth in between could read stale ground (M6a.2, seed 222).
 */
export function stepAllTerrains(maxChunks: number): void {
  for (const [, t] of pairs(terrains())) stepTerrain(t, maxChunks)
}

/** The pure view the planner reads. Unscanned tiles are UNKNOWN. */
export function terrainView(t: TerrainState): TerrainView {
  const chunks = t.chunks
  const resources = t.resources
  return {
    block: (x, y) => {
      const cx = math.floor(x / 32)
      const cy = math.floor(y / 32)
      const c = chunks[tkey(cx, cy)]
      if (c === undefined) return UNKNOWN
      return c.block[(y - cy * 32) * 32 + (x - cx * 32)] ?? 0
    },
    ore: (x, y) => {
      const cx = math.floor(x / 32)
      const cy = math.floor(y / 32)
      const c = chunks[tkey(cx, cy)]
      if (c === undefined) return undefined
      const i = c.ore[(y - cy * 32) * 32 + (x - cx * 32)]
      return i !== undefined ? resources[i - 1] : undefined
    },
    oreTiles: (resource, rect) => {
      const out: number[] = []
      const id = t.resourceIndex[resource]
      if (id === undefined) return out
      for (let cx = math.floor(rect.x / 32); cx <= math.floor((rect.x + rect.w - 1) / 32); cx++) {
        for (let cy = math.floor(rect.y / 32); cy <= math.floor((rect.y + rect.h - 1) / 32); cy++) {
          const c = chunks[tkey(cx, cy)]
          if (c === undefined) continue
          for (const [i, r] of pairs(c.ore)) {
            if (r !== id) continue
            const x = cx * 32 + ((i as number) % 32)
            const y = cy * 32 + math.floor((i as number) / 32)
            if (x >= rect.x && y >= rect.y && x < rect.x + rect.w && y < rect.y + rect.h) out.push(tkey(x, y))
          }
        }
      }
      // pairs order is not deterministic across loads: sort.
      out.sort((a, b) => a - b)
      return out
    },
    islandMemo: () => islandMemo(t),
    landChunk: (x, y) => landChunk(t, x, y),
    scanned: (x, y) => t.chunks[tkey(math.floor(x / 32), math.floor(y / 32))] !== undefined,
    dryChunk: (x, y) => allLand(t, x, y) && !onIsle(t, x, y),
    groundMemo: (crossing, fill) => groundMemo(t, crossing, fill ?? 0),
    isle: t.isle !== undefined ? (x, y) => onIsle(t, x, y) : undefined,
    noShore: t.noShore !== undefined ? (x, y) => (t.noShore![tkey(x, y)] ?? 0) > game.tick : undefined,
    stamp: (rect) => {
      let n = 0
      let last = 0
      for (let cx = math.floor(rect.x / 32); cx <= math.floor((rect.x + rect.w - 1) / 32); cx++) {
        for (let cy = math.floor(rect.y / 32); cy <= math.floor((rect.y + rect.h - 1) / 32); cy++) {
          const c = chunks[tkey(cx, cy)]
          if (c === undefined) continue
          n++
          last = math.max(last, c.tick)
        }
      }
      return `${n}@${last}`
    },
  }
}
