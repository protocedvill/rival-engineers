// P87 (user, in-session 2026-12-30: "make sure to plan the rows big enough for the consumption based on average placement
// rates"): how fast each building is placed, by crew and robots alike, which sizes its stock row. A row was planned at
// the rate the crew had hand-made the item, and never above the smallest row's: 4.5 fast belts a minute while one upgrade
// takes 109. Pure: no Factorio globals (T1: placed.test.ts).

/** Items placed so far, and when the first was. */
export interface Placed {
  n: number
  since: number
}

export function notePlaced(all: Record<string, Placed>, item: string, tick: number): void {
  const p = all[item]
  if (p === undefined) all[item] = { n: 1, since: tick }
  else p.n++
}

/**
 * Items a second placed since the first one, over `leastSeconds` at least (a first burst is no average). Rounded up to a
 * power of two: a row is never planned below the average, and the design is not made anew for every belt.
 */
export function placeRate(p: Placed, tick: number, leastSeconds: number): number {
  const average = p.n / math.max(leastSeconds, (tick - p.since) / 60)
  return math.pow(2, math.ceil(math.log(average) / math.log(2) - 1e-9))
}

/** `placeRate` of every item. */
export function placeRates(all: Record<string, Placed> | undefined, tick: number, leastSeconds: number): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [item, p] of pairs(all ?? {})) out[item] = placeRate(p, tick, leastSeconds)
  return out
}
