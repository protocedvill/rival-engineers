import { ProtoFacts } from "../modules/facts"
import { rawCost } from "./power-choice"

// P112 (user, in-session 2026-12-24: "only on materials that aren't used commonly. size the limits to how much we need the
// materials and how expensive it is to maek them"; B526): the mall's chests had no limit, so 1,600 assemblers and 1,600
// drills were made before the machines behind them on the trunk got plates. Pure: no Factorio globals (T1: mall-stock.test.ts).

/**
 * What the base uses by the hundred (most waiting to be placed at once, 13 games of 816d2bf: belts 1326-3935, pipes 473,
 * underground pipes 708, underground belts 258, inserters 181) or crafts with (gears): these keep the whole chest. The
 * mall's other products peaked at 64 (drills), 46 (assemblers), 22 (long-handed inserters), 14 (splitters), 13 and 11.
 */
const COMMON: Record<string, boolean> = {
  "transport-belt": true,
  "underground-belt": true,
  pipe: true,
  "pipe-to-ground": true,
  inserter: true,
  "iron-gear-wheel": true,
}

/** Follows the most of each item the open jobs have asked for at once. */
export function notePeaks(peaks: Record<string, number>, demand: Record<string, number>): void {
  for (const [item, n] of pairs(demand)) if (n > (peaks[item] ?? 0)) peaks[item] = n
}

/**
 * The slots a mall chest for `item` may fill; undefined: all of them. It holds the most ever asked for at once (`peak`) and
 * a spare of at most as much again, smaller the dearer the item: no more of it than `spareOre` raw ore makes. Whole
 * stacks, at least one.
 */
export function mallSlots(item: string, peak: number, spareOre: number, stack: number, facts: ProtoFacts): number | undefined {
  if (COMMON[item]) return undefined
  const spare = math.floor(math.min(peak, spareOre / math.max(1, rawCost(facts, item))))
  return math.max(1, math.ceil((peak + spare) / math.max(1, stack)))
}

/** P118 (user, in-session 2026-12-25: "just set the limit to one stack of 10"): stacks each chest of the roboport row keeps. */
export const ROBOPORT_CHEST_STACKS = 1

/** P118 (B536): the slots each chest of the stock row for `item` keeps: `slots` (D87), the roboport row's one stack. */
export function stockChestSlots(item: string, slots: number): number {
  return item === "roboport" ? math.min(slots, ROBOPORT_CHEST_STACKS) : slots
}
