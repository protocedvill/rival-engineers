import { ProtoFacts } from "../modules/facts"
import { rawCost } from "./power-choice"

// P112 (user, in-session 2026-12-24: "only on materials that aren't used commonly. size the limits to how much we need the
// materials and how expensive it is to maek them"; B526): the mall's chests had no limit, so 1,600 assemblers and 1,600
// drills were made before the machines behind them on the trunk got plates. Pure: no Factorio globals (T1: mall-stock.test.ts).

/** Follows the most of each item the open jobs have asked for at once. */
export function notePeaks(peaks: Record<string, number>, demand: Record<string, number>): void {
  for (const [item, n] of pairs(demand)) if (n > (peaks[item] ?? 0)) peaks[item] = n
}

/**
 * The slots each of the mall's `chests` chests for `item` may fill (user, in-session 2026-12-28: "every mall chest should be
 * limited"). Together they hold the most ever asked for at once (`peak`) and a spare of at most as much again, smaller
 * the dearer the item: no more of it than `spareOre` raw ore makes. Belts keep the whole spare, twice the most needed
 * (user, the same day: "Belts can have a larger limit"). Whole stacks, at least one a chest.
 */
export function mallSlots(item: string, peak: number, spareOre: number, stack: number, facts: ProtoFacts, chests = 1): number {
  const spare = facts.entity(item)?.type === "transport-belt" ? peak : math.floor(math.min(peak, spareOre / math.max(1, rawCost(facts, item))))
  return math.max(1, math.ceil((peak + spare) / math.max(1, stack) / math.max(1, chests)))
}

/** P118 (user, in-session 2026-12-25: "just set the limit to one stack of 10"): stacks each chest of the roboport row keeps. */
export const ROBOPORT_CHEST_STACKS = 1

/** P118 (B536): the slots each chest of the stock row for `item` keeps: `slots` (D87), the roboport row's one stack. */
export function stockChestSlots(item: string, slots: number): number {
  return item === "roboport" ? math.min(slots, ROBOPORT_CHEST_STACKS) : slots
}
