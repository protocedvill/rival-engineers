// B461 (`yc32` seed 222, 6.5-11 h): the blue line's circuit and science rows were upgraded in place (D82 a). All swap jobs
// lay ready with their items in stock, but the crew was busy elsewhere for `stall-ticks`: the upgrades counted as stuck
// (B285, meant for items nobody makes), were rolled back, and began again four hours later, to be rolled back once more.
// In 155 games 273 of 2,781 upgrades went that way.

import type { FactionState } from "../jobs/types"
import { takeable } from "../jobs/supply"
import type { FactoryGoal } from "./factory"
import { hurryGoal } from "./goal-holds"

/** Whether the crew could take the items of every open job in `ids` now (false when none is open). */
export function openJobsStocked(faction: FactionState, ids: number[], minTake: number): boolean {
  const need: Record<string, number> = {}
  let open = 0
  for (const id of ids) {
    const j = faction.board.jobs[id]
    if (j === undefined || j.status !== "open") continue
    open++
    for (const m of j.materials) need[m.item] = (need[m.item] ?? 0) + m.count
  }
  if (open === 0) return false
  const have: Record<string, number> = {}
  for (const h of takeable(faction, minTake)) have[h.item] = (have[h.item] ?? 0) + h.amount
  for (const [item, n] of pairs(need)) if ((have[item] ?? 0) < n) return false
  return true
}

/**
 * A stalled upgrade that waits only for the crew goes ahead of other builds, once (`priority`), instead of being rolled
 * back. Returns false when it must be rolled back: an item is missing, or it was put ahead before and still stalled.
 */
export function hurryStockedUpgrade(faction: FactionState, g: FactoryGoal, minTake: number, tick: number, priority: number): boolean {
  const b = g.growBuild
  if (b === undefined || g.hurried === true || !openJobsStocked(faction, b.clearJobs, minTake)) return false
  const n = hurryGoal(faction.board.jobs, g, priority, undefined, b)
  if (n === 0) return false
  g.progressTick = tick
  log(`[rival-engineers] faction ${faction.name}: goal ${g.id} upgrade waits only for the crew, its items are in stock: ${n} jobs go ahead of other builds (B461)`)
  return true
}
