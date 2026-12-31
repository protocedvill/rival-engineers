// B461 (`yc32` seed 222, 6.5-11 h): the blue line's circuit and science rows were upgraded in place (D82 a). All swap jobs
// lay ready with their items in stock, but the crew was busy elsewhere for `stall-ticks`: the upgrades counted as stuck
// (B285, meant for items nobody makes), were rolled back, and began again four hours later, to be rolled back once more.
// In 155 games 273 of 2,781 upgrades went that way.

import type { FactionState } from "../jobs/types"
import { takeable } from "../jobs/supply"
import type { FactoryGoal } from "./factory-state"
import { hurryGoal } from "./goal-holds"

/**
 * Whether the crew could take the items of an open job in `ids` now. B492 (`rr80up` seed 1212121): it was asked of every
 * open job together, so an upgrade with 45 of 47 parts in stock was rolled back untouched for the other two. A swap done
 * is progress: the missing parts get their time again while the rest goes in.
 */
export function openJobStocked(faction: FactionState, ids: number[], minTake: number): boolean {
  const have: Record<string, number> = {}
  for (const h of takeable(faction, minTake)) have[h.item] = (have[h.item] ?? 0) + h.amount
  for (const id of ids) {
    const j = faction.board.jobs[id]
    if (j !== undefined && j.status === "open" && j.materials.every((m) => (have[m.item] ?? 0) >= m.count)) return true
  }
  return false
}

/**
 * A stalled upgrade with a swap the crew could make now goes ahead of other builds, once (`priority`), instead of being rolled
 * back. Returns false when it must be rolled back: nothing for it is in stock, or it was put ahead before and still stalled.
 */
export function hurryStockedUpgrade(faction: FactionState, g: FactoryGoal, minTake: number, tick: number, priority: number): boolean {
  const b = g.growBuild
  if (b === undefined || g.hurried === true || !openJobStocked(faction, b.clearJobs, minTake)) return false
  const n = hurryGoal(faction.board.jobs, g, priority, undefined, b)
  if (n === 0) return false
  g.progressTick = tick
  log(`[rival-engineers] faction ${faction.name}: goal ${g.id} upgrade waits for the crew with items in stock: ${n} jobs go ahead of other builds (B461)`)
  return true
}
