// Where a crew member stands to fill a water tile (M7d, D83). Pure: no Factorio globals.

export interface Spot {
  x: number
  y: number
  /** Squared distance to the crew member. */
  d: number
}

/** Which of eight directions (dx, dy) points in: 0-7, E, SE, S, SW, W, NW, N, NE (tan 22.5° ≈ 0.414). */
export function octant(dx: number, dy: number): number {
  const ax = math.abs(dx)
  const ay = math.abs(dy)
  if (ay <= 0.414 * ax) return dx > 0 ? 0 : 4
  if (ax <= 0.414 * ay) return dy > 0 ? 2 : 6
  if (dx > 0) return dy > 0 ? 1 : 7
  return dy > 0 ? 3 : 5
}

/** The connected patch of ground each spot is on: spots a tile apart, side by side, belong to one. */
function patches(spots: Spot[]): number[] {
  const at: Record<string, number> = {}
  const key = (x: number, y: number): string => `${x},${y}`
  for (let i = 0; i < spots.length; i++) at[key(spots[i].x, spots[i].y)] = i
  const out: number[] = spots.map(() => -1)
  let n = 0
  for (let i = 0; i < spots.length; i++) {
    if (out[i] >= 0) continue
    out[i] = n
    const stack = [i]
    while (stack.length > 0) {
      const s = spots[stack.pop()!]
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const j = at[key(s.x + dx, s.y + dy)]
        if (j === undefined || out[j] >= 0) continue
        out[j] = n
        stack.push(j)
      }
    }
    n++
  }
  return out
}

/**
 * The spots to try, in order, from all free `spots` in reach of `centre`: the nearest the member in each of eight
 * directions, and (B497) the nearest on each connected patch of ground. `xx95rand` seed 1376111: a strip between steam
 * engines and a lake was nearest in every direction and had no way in; the open ground beyond the engines, in reach too,
 * was never tried, and the build stopped on two belts over water. The nearest spot goes first, then one on each patch
 * not tried yet, then the rest.
 */
export function pickStands(spots: Spot[], centre: { x: number; y: number }): Spot[] {
  const all = [...spots]
  all.sort((a, b) => (a.d !== b.d ? a.d - b.d : a.x !== b.x ? a.x - b.x : a.y - b.y))
  const patch = patches(all)
  const first: Spot[] = []
  const rest: Spot[] = []
  const seenPatch: Record<number, boolean> = {}
  const seenDir: Record<number, boolean> = {}
  for (let i = 0; i < all.length; i++) {
    const dir = octant(all[i].x - centre.x, all[i].y - centre.y)
    if (seenPatch[patch[i]] !== true) first.push(all[i])
    else if (seenDir[dir] !== true) rest.push(all[i])
    seenPatch[patch[i]] = true
    seenDir[dir] = true
  }
  return [...first, ...rest]
}
