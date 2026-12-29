// P142 (user, in-session 2026-12-28; B606): whether a belt or pipe can get from one place to another over the ground.
// rand20 seed 8033112 put an iron mine across a lake some 300 tiles wide, 44 times in a row. The user: "So if it's on an
// island, yet it should be skipped and blocked, unless there's landfill that could rescue it. If it's ungenerated
// terrain, then the terrain should be generated to allow a plan to path."
// Only water, the map's edge and ground nobody looked at count here: buildings, trees and cliffs are the router's.
import { keyX, keyY, TerrainView, tkey, UNKNOWN, Vec, WATER } from "./grid"

/** A chunk's ground: 1024 land numbers (0: cannot be crossed), or true when all of it is one piece. */
export type ChunkGround = true | number[]

/** What a search may cross and how far around its two ends it looks. */
export interface GroundRules {
  /** Tiles past the box round both ends that a route search looks at, at its widest. */
  margin: number
  /** Tiles of water an underground passes beneath (0: none). */
  crossing: number
  /** Unknown ground may be asked for; else it is as closed as water. */
  ask: boolean
}

export interface GroundAnswer {
  /** `cut`: only water, the map's edge or the window lies around one side. `unknown`: `chunks` must be looked at first. */
  status: "connected" | "cut" | "unknown"
  chunks?: Vec[]
  work: number
}

/** The tile of `keys` nearest `c` (the first of equals). */
export function nearestTile(keys: number[], c: Vec): Vec {
  let best = 0
  let d = math.huge
  for (const k of keys) {
    const x = keyX(k) - c.x
    const y = keyY(k) - c.y
    if (x * x + y * y >= d) continue
    d = x * x + y * y
    best = k
  }
  return { x: keyX(best), y: keyY(best) }
}

/** Work of reading a chunk with water in it tile by tile, and of stepping over one piece of ground. */
const READ_WORK = 128
const STEP_WORK = 4
/** The nearest ground to `to` is looked for this far (it may be a tile of a shore). */
const HOME_RING = 32

/** Which tiles of a chunk can be crossed, and which of them hang together inside it. */
function readChunk(terrain: TerrainView, cx: number, cy: number, crossing: number): ChunkGround | undefined {
  const x0 = cx * 32
  const y0 = cy * 32
  if (terrain.dryChunk?.(x0, y0) === true) return true
  const fill = terrain.fillReach ?? 0
  // Both ends of an underground may stand on filled water.
  const pad = crossing + fill
  const n = 32 + 2 * pad
  const kind: number[] = [] // 0 land, 1 water, 2 unknown or off the map
  let known = false
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const b = terrain.block(x0 + i - pad, y0 + j - pad)
      const k = b === WATER ? 1 : b === UNKNOWN ? 2 : 0
      kind.push(k)
      if (k !== 2 && i >= pad && j >= pad && i < pad + 32 && j < pad + 32) known = true
    }
  }
  // Off the map: as closed as water. Never scanned: unknown.
  if (!known && terrain.scanned?.(x0, y0) !== true) return undefined
  const open: boolean[] = kind.map((k) => k === 0)
  if (fill > 0) {
    // Landfill reaches `fill` tiles out from any land (`claimView`): first the distance to land in each column.
    const down: number[] = []
    for (let i = 0; i < n * n; i++) down.push(0)
    for (let i = 0; i < n; i++) {
      let d = n
      for (let j = 0; j < n; j++) down[j * n + i] = d = kind[j * n + i] === 0 ? 0 : d + 1
      d = n
      for (let j = n - 1; j >= 0; j--) {
        d = kind[j * n + i] === 0 ? 0 : d + 1
        down[j * n + i] = math.min(down[j * n + i], d)
      }
    }
    for (let j = fill; j < n - fill; j++) {
      for (let i = fill; i < n - fill; i++) {
        if (kind[j * n + i] !== 1) continue
        for (let dx = -fill; dx <= fill; dx++) {
          const d = down[j * n + i + dx]
          if (d * d + dx * dx > fill * fill) continue
          open[j * n + i] = true
          break
        }
      }
    }
  }
  if (crossing > 0) {
    // An underground passes a straight run of water with ground (or filled water) at both ends. Unknown ground at one end
    // may be land: the way to it stays open, so that it is asked for.
    const ends = [...open]
    for (const [step, next] of [[1, n], [n, 1]]) {
      for (let line = 0; line < n; line++) {
        let last = -1
        for (let i = 0; i < n; i++) {
          const at = line * next + i * step
          if (!ends[at] && kind[at] !== 2) continue
          if (last >= 0 && i - last - 1 <= crossing && (ends[at] || ends[line * next + last * step])) {
            for (let q = last + 1; q < i; q++) open[line * next + q * step] = true
          }
          last = i
        }
      }
    }
  }
  const out: number[] = []
  for (let i = 0; i < 1024; i++) out.push(0)
  let whole = false
  for (let s = 0; s < 1024; s++) {
    if (out[s] !== 0 || !open[(math.floor(s / 32) + pad) * n + (s % 32) + pad]) continue
    out[s] = s + 1
    const stack = [s]
    let tiles = 0
    while (stack.length > 0) {
      const c = stack.pop()!
      tiles++
      const x = c % 32
      const y = math.floor(c / 32)
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const u = x + dx
        const v = y + dy
        if (u < 0 || v < 0 || u > 31 || v > 31) continue
        const q = v * 32 + u
        if (out[q] !== 0 || !open[(v + pad) * n + u + pad]) continue
        out[q] = s + 1
        stack.push(q)
      }
    }
    if (tiles === 1024) whole = true
  }
  return whole ? true : out
}

/**
 * Whether ground leads from `from` to `to` within `rules.margin` tiles of the box round both. Known ground first; where
 * only unknown ground could join them, the chunks on the way through the fewest unknown ones are named (with those
 * beside them), to be generated and scanned before asking again.
 */
export function groundBetween(terrain: TerrainView, from: Vec, to: Vec, rules: GroundRules): GroundAnswer {
  const memo: Record<number, ChunkGround> = terrain.groundMemo?.(rules.crossing) ?? {}
  const touched: Record<number, boolean> = {}
  const unseen: Record<number, boolean> = {}
  let work = 0
  const ground = (cx: number, cy: number): ChunkGround | undefined => {
    const k = tkey(cx, cy)
    if (unseen[k] === true) return undefined
    let g: ChunkGround | undefined = memo[k]
    if (g === undefined) g = readChunk(terrain, cx, cy, rules.crossing)
    if (g === undefined) unseen[k] = true
    else memo[k] = g
    // The same work whether the memo had it or not: a loaded game's memo starts empty.
    if (touched[k] !== true) {
      touched[k] = true
      if (g !== true) work += READ_WORK
    }
    return g
  }
  /** The piece of ground a tile belongs to, as one of its tiles (undefined: none); an unknown chunk is one piece. */
  const pieceAt = (x: number, y: number): number | undefined => {
    const cx = math.floor(x / 32)
    const cy = math.floor(y / 32)
    const g = ground(cx, cy)
    if (g === undefined || g === true) return tkey(cx * 32, cy * 32)
    const id = g[(y - cy * 32) * 32 + (x - cx * 32)]
    return id === 0 ? undefined : tkey(cx * 32 + ((id - 1) % 32), cy * 32 + math.floor((id - 1) / 32))
  }
  const start = pieceAt(math.floor(from.x), math.floor(from.y))
  if (start === undefined) return { status: "cut", work }
  let home: number | undefined
  const hx = math.floor(to.x)
  const hy = math.floor(to.y)
  for (let r = 0; r <= HOME_RING && home === undefined; r++) {
    for (let d = -r; d <= r && home === undefined; d++) home = pieceAt(hx + d, hy - r) ?? pieceAt(hx + d, hy + r) ?? pieceAt(hx - r, hy + d) ?? pieceAt(hx + r, hy + d)
  }
  // Nothing to stand on at the other end: no answer to give, the router decides.
  if (home === undefined) return { status: "connected", work }
  const cx1 = math.floor((math.min(from.x, to.x) - rules.margin) / 32)
  const cy1 = math.floor((math.min(from.y, to.y) - rules.margin) / 32)
  const cx2 = math.floor((math.max(from.x, to.x) + rules.margin) / 32)
  const cy2 = math.floor((math.max(from.y, to.y) + rules.margin) / 32)
  const isUnseen = (piece: number): boolean => unseen[tkey(math.floor(keyX(piece) / 32), math.floor(keyY(piece) / 32))] === true
  const parent: Record<number, number> = { [start]: start }
  // Pieces by distance to the other end, nearest first; ties in the order they were found.
  let heap: { d: number; n: number; piece: number }[] = []
  let count = 0
  const less = (a: { d: number; n: number }, b: { d: number; n: number }): boolean => a.d < b.d || (a.d === b.d && a.n < b.n)
  const push = (piece: number): void => {
    const e = { d: math.abs(keyX(piece) - to.x) + math.abs(keyY(piece) - to.y), n: count++, piece }
    let i = heap.length
    heap.push(e)
    while (i > 0) {
      const p = math.floor((i - 1) / 2)
      if (!less(e, heap[p])) break
      heap[i] = heap[p]
      i = p
    }
    heap[i] = e
  }
  const pop = (): number => {
    const top = heap[0].piece
    const e = heap.pop()!
    if (heap.length === 0) return top
    let i = 0
    for (;;) {
      let c = 2 * i + 1
      if (c >= heap.length) break
      if (c + 1 < heap.length && less(heap[c + 1], heap[c])) c++
      if (!less(heap[c], e)) break
      heap[i] = heap[c]
      i = c
    }
    heap[i] = e
    return top
  }
  let later: number[] = []
  if (isUnseen(start)) later.push(start)
  else push(start)
  while (heap.length > 0 || (rules.ask && later.length > 0)) {
    if (heap.length === 0) {
      // Every way over known ground is used up: one more unknown chunk.
      const next = later
      later = []
      for (const p of next) push(p)
    }
    const piece = pop()
    work += STEP_WORK
    if (piece === home) {
      const chunks: Vec[] = []
      const named: Record<number, boolean> = {}
      for (let p = piece; ; p = parent[p]) {
        if (isUnseen(p)) {
          const cx = math.floor(keyX(p) / 32)
          const cy = math.floor(keyY(p) / 32)
          for (const [dx, dy] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
            const k = tkey(cx + dx, cy + dy)
            if (named[k] === true || ground(cx + dx, cy + dy) !== undefined) continue
            named[k] = true
            chunks.push({ x: cx + dx, y: cy + dy })
          }
        }
        if (parent[p] === p) break
      }
      return chunks.length > 0 ? { status: "unknown", chunks, work } : { status: "connected", work }
    }
    const cx = math.floor(keyX(piece) / 32)
    const cy = math.floor(keyY(piece) / 32)
    const own = ground(cx, cy)
    const id = own === undefined || own === true ? 0 : (keyY(piece) - cy * 32) * 32 + (keyX(piece) - cx * 32) + 1
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = cx + dx
      const ny = cy + dy
      if (nx < cx1 || ny < cy1 || nx > cx2 || ny > cy2) continue
      for (let t = 0; t < 32; t++) {
        // The border tile on this side and the one beside it on the other.
        const x = dx === 0 ? t : dx > 0 ? 31 : 0
        const y = dy === 0 ? t : dy > 0 ? 31 : 0
        if (id !== 0 && (own as number[])[y * 32 + x] !== id) continue
        const other = pieceAt(cx * 32 + x + dx, cy * 32 + y + dy)
        if (other !== undefined && parent[other] === undefined) {
          parent[other] = piece
          if (isUnseen(other)) later.push(other)
          else push(other)
        }
        if ((own === undefined || own === true) && ground(nx, ny) === true) break
        if (ground(nx, ny) === undefined) break
      }
    }
  }
  return { status: "cut", work }
}
