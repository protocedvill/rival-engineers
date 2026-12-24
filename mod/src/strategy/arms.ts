// D62 (user, 2026-10-21): radar exploration arms. Within the home zone (HOME_SCANS × scan-radius of the hub) plans
// generate and scan chunks themselves; beyond it the planner knows only chunks the faction has charted (radars) and the
// strips its crew explored while laying an arm's pole line. When a mine finds no free patch of its ore, the faction
// builds one radar outpost at a time on the N, E, S, W arms in turn. D89 (user, 2026-12-01, P66): then on the NE, SE,
// SW, NW diagonals too, so the next ring reaches ground between the axes. Pure helpers: no Factorio globals (T1-tested).

import { Rect, tkey, Vec } from "../planner/grid"

/** Home zone radius in scan radii (3 × 128 = 384 tiles): bootstrap exploration (H7) and plan regions stop there. */
export const HOME_SCANS = 3
/** Distance from the hub of an arm's first outpost (tiles). Agent guess the user accepted ("Spacing is fine"). */
export const ARM_FIRST = 400
/** Distance between outposts along an arm (tiles). Agent guess the user accepted. */
export const ARM_SPACING = 200
/** Half width of the strip the crew explores along an arm while it builds (tiles). Agent guess. */
export const ARM_STRIP_HALF = 32
/** After an outpost is built, give up waiting for its nearby scan after this many ticks (5 game-min). Agent guess. */
export const ARM_SCAN_WAIT = 5 * 3600

/**
 * D89 (user, 2026-12-01: "p66 is fine"): the four axes, then the four diagonals. `acc12` seed 555555 explored 372
 * game-min on the axes for a second crude field that lay ~640 tiles north-west of the hub, between two arms.
 */
export const ARM_NAMES = ["N", "E", "S", "W", "NE", "SE", "SW", "NW"]
const ARM_DX = [0, 1, 0, -1, 1, 1, -1, -1]
const ARM_DY = [-1, 0, 1, 0, -1, 1, 1, -1]
export const ARM_COUNT = ARM_NAMES.length

function diagonal(arm: number): boolean {
  return ARM_DX[arm] !== 0 && ARM_DY[arm] !== 0
}

/**
 * Where outpost `step` (0 = first) of `arm` goes. A diagonal outpost is as far along *each* axis as an axis outpost is
 * along its own (just past the home square's corner): at the same straight-line distance it would sit inside the home
 * square, whose ground the planner already knows.
 */
export function armTarget(hub: Vec, arm: number, step: number): Vec {
  const o = ARM_FIRST + ARM_SPACING * step
  return { x: math.floor(hub.x) + ARM_DX[arm] * o, y: math.floor(hub.y) + ARM_DY[arm] * o }
}

/**
 * The ground the crew explores along `arm` out to `target`: one strip on an axis (`armStrip`); on a diagonal, squares
 * `ARM_STRIP_HALF` either side of the diagonal every `ARM_STRIP_HALF` tiles, from the home square's corner to just past
 * the target (one bounding box would mark a whole quadrant explored).
 */
export function armStrips(hub: Vec, arm: number, homeRadius: number, target: Vec): Rect[] {
  if (!diagonal(arm)) return [armStrip(hub, arm, homeRadius, target)]
  const hx = math.floor(hub.x)
  const hy = math.floor(hub.y)
  const half = ARM_STRIP_HALF
  const far = math.abs(target.x - hx) + half
  const out: Rect[] = []
  for (let k = homeRadius - half; k <= far; k += half) {
    out.push({ x: hx + ARM_DX[arm] * k - half, y: hy + ARM_DY[arm] * k - half, w: 2 * half + 1, h: 2 * half + 1 })
  }
  // A target inside the home zone still gets its own square (callers take the bounds of the strips).
  if (out.length === 0) out.push({ x: math.floor(target.x) - half, y: math.floor(target.y) - half, w: 2 * half + 1, h: 2 * half + 1 })
  return out
}

/** How far out along `arm` a target lies, in the measure the arm's strips use (an axis arm counts both offsets). */
export function armReach(hub: Vec, arm: number, target: Vec): number {
  const dx = math.abs(target.x - math.floor(hub.x))
  const dy = math.abs(target.y - math.floor(hub.y))
  return diagonal(arm) ? math.max(dx, dy) : dx + dy
}

/** The bounding box of some rectangles (a goal's plan region around an arm's strips). */
export function rectsBounds(rs: Rect[]): Rect {
  let b = rs[0]
  for (const r of rs) b = rectUnion(b, r)
  return b
}

/** The strip the crew explores along `arm` out to `target`: from the home zone's edge to just past the target. */
export function armStrip(hub: Vec, arm: number, homeRadius: number, target: Vec): Rect {
  const hx = math.floor(hub.x)
  const hy = math.floor(hub.y)
  const half = ARM_STRIP_HALF
  const far = math.abs(target.x - hx) + math.abs(target.y - hy) + half
  const near = homeRadius - half
  if (ARM_DX[arm] !== 0) {
    const x = ARM_DX[arm] > 0 ? hx + near : hx - far
    return { x, y: hy - half, w: far - near + 1, h: 2 * half + 1 }
  }
  const y = ARM_DY[arm] > 0 ? hy + near : hy - far
  return { x: hx - half, y, w: 2 * half + 1, h: far - near + 1 }
}

/** The home zone: a square, like the plan regions it bounds. */
export function homeRect(hub: Vec, homeRadius: number): Rect {
  const hx = math.floor(hub.x)
  const hy = math.floor(hub.y)
  return { x: hx - homeRadius, y: hy - homeRadius, w: 2 * homeRadius, h: 2 * homeRadius }
}

export function rectUnion(a: Rect, b: Rect): Rect {
  const x = math.min(a.x, b.x)
  const y = math.min(a.y, b.y)
  return { x, y, w: math.max(a.x + a.w, b.x + b.w) - x, h: math.max(a.y + a.h, b.y + b.h) - y }
}

function chunkTouches(cx: number, cy: number, r: Rect): boolean {
  return cx * 32 < r.x + r.w && r.x < cx * 32 + 32 && cy * 32 < r.y + r.h && r.y < cy * 32 + 32
}

/** What a faction may scan beyond its own home zone (persisted with the plan options). */
export interface KnownGround {
  home: Rect
  explored: Rect[]
  /** P43 (a): chunks the faction's radars scanned (`tkey` of the chunk position). */
  scanned?: Record<number, boolean>
}

/**
 * May the planner scan chunk (cx, cy)? Home zone and explored strips always; elsewhere only chunks the faction's radars
 * scanned, or charted ones (a radar charts nothing for a force with no players: P43).
 */
export function chunkKnown(cx: number, cy: number, known: KnownGround, charted: (this: void, cx: number, cy: number) => boolean): boolean {
  if (chunkTouches(cx, cy, known.home)) return true
  for (const r of known.explored) if (chunkTouches(cx, cy, r)) return true
  if (known.scanned?.[tkey(cx, cy)] === true) return true
  return charted(cx, cy)
}

/** Chunk positions within `r` chunks of the chunk holding `pos` (a radar's nearby square). */
export function chunksAround(pos: Vec, r: number): Vec[] {
  const cx = math.floor(pos.x / 32)
  const cy = math.floor(pos.y / 32)
  const out: Vec[] = []
  for (let y = cy - r; y <= cy + r; y++) for (let x = cx - r; x <= cx + r; x++) out.push({ x, y })
  return out
}

/** B521: the chunks of `square` that are new to the goals' plans: neither in the home zone nor scanned before. */
export function freshChunks(square: Vec[], home: Rect, scanned: Record<number, boolean> | undefined): Vec[] {
  return square.filter((c) => !chunkTouches(c.x, c.y, home) && scanned?.[tkey(c.x, c.y)] !== true)
}

/**
 * M7c.8: the next arm from `next` in round-robin order that no pole line has been proven unable to reach (`cut`: a lake
 * across the strip; every later outpost on that arm needs a line through the same water). Undefined when all are cut.
 */
export function nextArm(next: number, cut: boolean[] | undefined): number | undefined {
  for (let i = 0; i < ARM_COUNT; i++) {
    const arm = (next + i) % ARM_COUNT
    if (cut?.[arm] !== true) return arm
  }
  return undefined
}
