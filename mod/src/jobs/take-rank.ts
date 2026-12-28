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
 * How late the crew takes from a source kind: 0 first; 1 a production module's buffer (D98); 2 the output of a module's
 * machine (B579, user, in-session 2026-12-27: "20 Sounds good": from any machine, but only when no chest or other normal source has
 * the item); 3 P74 (c)'s steam fuel reserve (belt tiles and chests registered for a dead steam block's hand restart).
 */
export function resort(kind: string): number {
  if (kind === "buffer-prod") return 1
  if (kind === "module-furnace" || kind === "module-out") return 2
  return kind === "reserve-belt" || kind === "reserve-chest" ? 3 : 0
}

/** A source kind the crew takes from only when no ordinary source holds the item. */
export function lastResort(kind: string): boolean {
  return resort(kind) > 0
}

/** Whether source `a` (kind, distance) is a better take than `b`: the earlier resort first, then the nearer one. */
export function betterTake(aKind: string, aDist: number, bKind: string, bDist: number): boolean {
  const al = resort(aKind)
  const bl = resort(bKind)
  if (al !== bl) return al < bl
  return aDist < bDist
}

/**
 * B579: whether the crew can hand-craft one `item` from what `held` has, intermediates included. `recipe`: an item's enabled
 * hand recipe (ingredients per craft and how many it makes). Spends from `held`: pass a copy.
 */
export function craftableFrom(item: string, count: number, held: Record<string, number>, recipe: (this: void, item: string) => { makes: number; needs: { item: string; count: number }[] } | undefined, depth = 0): boolean {
  const r = depth < 8 ? recipe(item) : undefined
  if (r === undefined) return false
  const crafts = math.ceil(count / r.makes)
  for (const n of r.needs) {
    const want = n.count * crafts
    const have = math.min(want, held[n.item] ?? 0)
    held[n.item] = (held[n.item] ?? 0) - have
    if (have < want && !craftableFrom(n.item, want - have, held, recipe, depth + 1)) return false
  }
  return true
}

/**
 * B579: which machines offer an item to the crew: the fullest first, until they hold `enough` between them. The crew reads
 * every offered source each tick, and a big base has hundreds of furnaces.
 */
export function offered<T extends { amount: number; unit: number }>(machines: T[], enough: number): T[] {
  const out: T[] = []
  let sum = 0
  for (const m of [...machines].sort((a, b) => (a.amount !== b.amount ? b.amount - a.amount : a.unit - b.unit))) {
    if (sum >= enough) break
    out.push(m)
    sum += m.amount
  }
  return out
}
