// The terrain model as the planner sees it (SPEC §5.3): a per-tile obstacle class plus the ore under the tile.
// Pure: the runtime implementation (`terrain.ts`) fills it incrementally from the surface; T1 tests build one from
// ASCII art (`asciiTerrain`).

/** Obstacle classes, in increasing strength (a tile holding several takes the strongest). */
export const FREE = 0
/** Trees and rocks: clearable at a cost (LayoutPolicy.obstacles). */
export const TREE = 1
export const ROCK = 2
/** The faction's own entities (and its ghosts: planned structures). */
export const OWN = 3
/** Other forces' entities (and neutral buildings). */
export const FOREIGN = 4
export const WATER = 5
export const CLIFF = 6
/** Not generated, not scanned yet, or out of the map. */
export const UNKNOWN = 7

export const BLOCK_NAMES = ["free", "tree", "rock", "own", "foreign", "water", "cliff", "unknown"]

export interface TerrainView {
  /** Obstacle class of a tile (integer tile coordinates: the tile whose top-left corner is (x, y)). */
  block(x: number, y: number): number
  /**
   * B439 (user, in-session 2026-12-22): `block` as a belt route sees it. The one-tile margin ring the faction reserves round
   * its built modules is a structure to everything else, and open ground to its own belts. Absent: `block`.
   */
  belt?(x: number, y: number): number
  /** The resource under a tile, if any. */
  ore(x: number, y: number): string | undefined
  /** Live neighbor with a fluid connection in this direction. Used when growth touches plumbing absent from its layout. */
  untrackedFluidAt?(x: number, y: number, dir: number): boolean
  /**
   * M7d (D83): extra cost to clear the obstacle on a tile beyond its class's (a cliff seen as a rock costs an explosive).
   * On a WATER tile, a positive cost means routes and poles may fill it (landfill) at that cost. Absent: none.
   */
  clearCost?(x: number, y: number): number
  /** D57: tile keys of `resource` inside `rect`, from the scan's ore tables (absent: `ore` is read tile by tile). */
  oreTiles?(resource: string, rect: Rect): number[]
  /** D57: changes whenever a chunk under `rect` is scanned again (absent: no dead-patch memory). */
  stamp?(rect: Rect): string
  /**
   * B249: a memo of island answers (`runtime.ts` `islands`) for this view's blocks that outlives the view (absent: a
   * fresh memo per view). Only a view whose water and unscanned tiles are exactly the terrain's may offer it.
   */
  islandMemo?(): Record<number, boolean>
  /**
   * Soak memory (2026-12-17): whether the tile's chunk is scanned and holds no water. Such a tile is never on an island
   * (its chunk alone is 1024 connected land tiles, more than `ISLAND_MAX_TILES`), so `islands` answers it without a
   * flood or a memo entry. Only a view whose water is exactly the terrain's may offer it (like `islandMemo`).
   */
  landChunk?(x: number, y: number): boolean
  /** P142: whether the tile's chunk was scanned (it may lie off the map all the same). */
  scanned?(x: number, y: number): boolean
  /** P142: whether the tile's chunk is scanned, holds no water, no tile off the map and no island: one piece of ground. */
  dryChunk?(x: number, y: number): boolean
  /** P142: how far out from land the crew can fill water (absent or 0: it cannot). */
  fillReach?: number
  /** P142: what is known of each chunk's ground (`ground.ts`), kept across views while its water stays the same. */
  groundMemo?(crossing: number, fill?: number): Record<number, true | number[]>
  /** B448: whether the tile is on land a failed walk showed to be cut off from the base (`terrain.ts` `learnIsland`). */
  isle?(x: number, y: number): boolean
  /** B505: whether the crew lately found no way to stand on the tile when it was to fill water from there. */
  noShore?(x: number, y: number): boolean
  /**
   * B371: whether the tile is real water. A view may read land as water (B243: an island no member can reach), but an
   * offshore pump needs real water in front of it: the game refuses it over an island tile. Absent: `block` is WATER.
   */
  wet?(x: number, y: number): boolean
}

/** B371: real water under the view (its `block` is WATER and, if it knows better, `wet`). */
export function isWet(t: TerrainView, x: number, y: number): boolean {
  if (t.block(x, y) !== WATER) return false
  return t.wet === undefined || t.wet(x, y)
}

export interface Vec {
  x: number
  y: number
}

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

// Tile keys: one number per tile, exact in doubles. The active area uses a **small** encoding because Factorio's Lua
// 5.2 hashes large numeric keys very slowly (a microbenchmark: ~27x slower at 2e12 than at 1e6; see
// tools/harness/lua-bench). The old full-map encoding is kept for far coordinates (as a negative number) and for
// decoding pre-schema-2 saves; `storage-schema` migrates those keys once.
const OFF = 1048576
const SPAN = 2097152
/** The local fast box: |x|, |y| < 32768 tiles. Keys are < 2^32, where Factorio's Lua stays fast. */
const LOCAL_OFF = 32768
const LOCAL_SPAN = 65536
const LOCAL_MAX = LOCAL_SPAN * LOCAL_SPAN - 1

/** Tile key. Near the origin it is small; farther out it is the negative full-map encoding (unique, no collision). */
export function tkey(x: number, y: number): number {
  if (x >= -LOCAL_OFF && x < LOCAL_OFF && y >= -LOCAL_OFF && y < LOCAL_OFF) {
    return (x + LOCAL_OFF) * LOCAL_SPAN + (y + LOCAL_OFF)
  }
  return -((x + OFF) * SPAN + (y + OFF)) - 1
}

/**
 * Tile x of a key: a negative key is a far tile, a key up to `LOCAL_MAX` is the local encoding, and a larger positive
 * key is a pre-schema-2 key (fixtures and old saves before `rekeyStorage`).
 */
export function keyX(k: number): number {
  if (k < 0) return math.floor((-k - 1) / SPAN) - OFF
  if (k <= LOCAL_MAX) return math.floor(k / LOCAL_SPAN) - LOCAL_OFF
  return math.floor(k / SPAN) - OFF
}

/** Tile y of a key; see `keyX` for the three forms. */
export function keyY(k: number): number {
  if (k < 0) return ((-k - 1) % SPAN) - OFF
  if (k <= LOCAL_MAX) return (k % LOCAL_SPAN) - LOCAL_OFF
  return (k % SPAN) - OFF
}

// Directions as indices 0..3 = N, E, S, W (Factorio direction = 4 × index).
export const DX = [0, 1, 0, -1]
export const DY = [-1, 0, 1, 0]

export function cw(d: number): number {
  return (d + 1) % 4
}

export function ccw(d: number): number {
  return (d + 3) % 4
}

export function opposite(d: number): number {
  return (d + 2) % 4
}

/** Factorio 16-way direction value (0, 4, 8, 12) → index. */
export function dirIndex(dir: number): number {
  return math.floor(dir / 4) % 4
}

export function dirValue(index: number): 0 | 4 | 8 | 12 {
  return (index * 4) as 0 | 4 | 8 | 12
}

/**
 * A terrain view from ASCII rows (T1 tests, docs). Row 0 is y = oy. Characters:
 * `.` free, `T` tree, `R` rock, `#` own entity, `X` foreign entity, `~` water, `C` cliff, `?` unknown,
 * `i` iron ore, `c` copper ore, `k` coal, `s` stone (ore on free ground). Outside the rows: unknown.
 */
export function asciiTerrain(rows: string[], ox = 0, oy = 0): TerrainView {
  const ores: Record<string, string> = { i: "iron-ore", c: "copper-ore", k: "coal", s: "stone" }
  const blocks: Record<string, number> = { ".": FREE, T: TREE, R: ROCK, "#": OWN, X: FOREIGN, "~": WATER, C: CLIFF, "?": UNKNOWN }
  const ch = (x: number, y: number): string | undefined => {
    const row = rows[y - oy]
    if (row === undefined || x - ox < 0 || x - ox >= row.length) return undefined
    return row.substring(x - ox, x - ox + 1)
  }
  return {
    block: (x, y) => {
      const c = ch(x, y)
      if (c === undefined) return UNKNOWN
      return blocks[c] ?? FREE
    },
    ore: (x, y) => {
      const c = ch(x, y)
      return c === undefined ? undefined : ores[c]
    },
  }
}

/** A mutable terrain for tests: a base view plus per-tile overrides. */
export function overlayTerrain(base: TerrainView, blocks: Record<number, number>): TerrainView {
  return {
    block: (x, y) => blocks[tkey(x, y)] ?? base.block(x, y),
    wet: (x, y) => isWet(base, x, y),
    clearCost: (x, y) => base.clearCost?.(x, y) ?? 0,
    ore: (x, y) => base.ore(x, y),
  }
}

/** The smallest rectangle holding both. */
export function unionRect(a: Rect, b: Rect): Rect {
  const x = math.min(a.x, b.x)
  const y = math.min(a.y, b.y)
  return { x, y, w: math.max(a.x + a.w, b.x + b.w) - x, h: math.max(a.y + a.h, b.y + b.h) - y }
}

/** Grows a rectangle by `n` tiles on every side. */
export function inflate(r: Rect, n: number): Rect {
  return { x: r.x - n, y: r.y - n, w: r.w + 2 * n, h: r.h + 2 * n }
}

export function rectContains(r: Rect, x: number, y: number): boolean {
  return x >= r.x && y >= r.y && x < r.x + r.w && y < r.y + r.h
}

export function manhattan(a: Vec, b: Vec): number {
  return math.abs(a.x - b.x) + math.abs(a.y - b.y)
}

/**
 * M7 (seed 11 g113): the tiles a collision box covers. A box with an `orientation` (a diagonal cliff: 0.125 turns) is
 * that rectangle turned clockwise about its centre; the tiles are those it overlaps by more than `eps` (separating
 * axes), not its unturned corners: an underground entrance was planned on a tile a turned cliff reached ~0.4 into,
 * and its ghost could never be placed.
 */
export function boxTiles(lt: { x: number; y: number }, rb: { x: number; y: number }, orientation?: number, eps = 0.01): { x: number; y: number }[] {
  const out: { x: number; y: number }[] = []
  const o = orientation ?? 0
  if (o === 0 || o === 0.5) {
    const x1 = math.floor(lt.x + eps)
    const y1 = math.floor(lt.y + eps)
    const x2 = math.max(math.ceil(rb.x - eps), x1 + 1)
    const y2 = math.max(math.ceil(rb.y - eps), y1 + 1)
    for (let x = x1; x < x2; x++) for (let y = y1; y < y2; y++) out.push({ x, y })
    return out
  }
  const cx = (lt.x + rb.x) / 2
  const cy = (lt.y + rb.y) / 2
  const hx = (rb.x - lt.x) / 2
  const hy = (rb.y - lt.y) / 2
  const th = o * 2 * math.pi
  // Clockwise on the map (y grows south): the box's own x axis is u, its y axis v.
  const ux = math.cos(th)
  const uy = math.sin(th)
  const vx = -uy
  const vy = ux
  const ex = math.abs(hx * ux) + math.abs(hy * vx)
  const ey = math.abs(hx * uy) + math.abs(hy * vy)
  const cu = cx * ux + cy * uy
  const cv = cx * vx + cy * vy
  for (let x = math.floor(cx - ex + eps); x < math.ceil(cx + ex - eps); x++) {
    for (let y = math.floor(cy - ey + eps); y < math.ceil(cy + ey - eps); y++) {
      // The tile square against the box's own axes (its x and y axes hold by the envelope above).
      let minU = math.huge
      let maxU = -math.huge
      let minV = math.huge
      let maxV = -math.huge
      for (const [px, py] of [[x, y], [x + 1, y], [x, y + 1], [x + 1, y + 1]]) {
        const pu = px * ux + py * uy
        const pv = px * vx + py * vy
        minU = math.min(minU, pu)
        maxU = math.max(maxU, pu)
        minV = math.min(minV, pv)
        maxV = math.max(maxV, pv)
      }
      if (maxU > cu - hx + eps && minU < cu + hx - eps && maxV > cv - hy + eps && minV < cv + hy - eps) out.push({ x, y })
    }
  }
  return out
}
