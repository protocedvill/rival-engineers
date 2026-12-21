// D98 (user, in-session 2026-12-07): the order in which the crew takes an item from the faction's sources. Pure (T1).
//
// Seed 11 (`b358f11`, 14-16.4 h): both blue engine rows got their steel from a steel smelter that also supplies the
// mall; the crew kept emptying that smelter's buffer chest, and blue science ran at 2.7/min. The user decided: the crew
// takes from the buffer of a module that supplies the mall before any buffer of a module that feeds production, and a
// mall supplier the crew drains is sized for that draw (B337), so production buffers are the last resort.

/** Whether a graph role supplies the mall: a stock row itself (`stock:...`) or a provider of one (`...>stock:...`). */
export function servesMall(role: string): boolean {
  return string.find(role, "stock:", 1, true)[0] !== undefined
}

/**
 * A source kind the crew takes from only when no other source holds the item: a production module's buffer, or P74 (c)'s
 * steam fuel reserve (belt tiles and chests registered for a dead steam block's hand restart).
 */
export function lastResort(kind: string): boolean {
  return kind === "buffer-prod" || kind === "reserve-belt" || kind === "reserve-chest"
}

/**
 * Whether source `a` (kind, distance) is a better take than `b`: a source that is not a last resort first, then the
 * nearer one.
 */
export function betterTake(aKind: string, aDist: number, bKind: string, bDist: number): boolean {
  const al = lastResort(aKind)
  const bl = lastResort(bKind)
  if (al !== bl) return !al
  return aDist < bDist
}
