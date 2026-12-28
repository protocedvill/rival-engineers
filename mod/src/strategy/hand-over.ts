// B379: a stalled repair ends before another build takes over the pieces it still holds.

import { failJob, getJob } from "../jobs/board"
import { addClearJob, clearJobFor } from "../jobs/faction"
import type { FactionState } from "../jobs/types"
import { destroyEntity } from "../planner/terrain"
import type { FactoryGoal, FactoryState } from "./factory"
import { stalledRepairsHolding } from "./goal-holds"

interface HandOverCtx {
  f: FactoryState
  faction: FactionState
  tick: number
  config: { stallTicks: number; factoryBuildPriority: number }
}

/** B379: stalled repair goals still holding pieces of `owners` end before a new repair or growth (B479) takes them over. */
export function handOverStalled(ctx: HandOverCtx, owners: string[], fail: (this: void, g: FactoryGoal) => void): void {
  const want: Record<string, boolean> = {}
  for (const o of owners) want[o] = true
  for (const g of stalledRepairsHolding(ctx.f, ctx.tick, ctx.config.stallTicks, want)) {
    const b = g.growBuild!
    // Review: its pick-ups go on (the layout dropped those pieces; nothing else would take them away), and so do the
    // old pieces still waiting for its early poles. Its placing stops, claimed or not (their ghosts go).
    for (const e of b.breakAfter ?? []) if (e.valid && clearJobFor(ctx.faction, e) === undefined) addClearJob(ctx.faction, e, b.priority ?? ctx.config.factoryBuildPriority)
    for (const id of [...b.placeJobs, ...(b.poleJobs ?? [])]) {
      const st = getJob(ctx.faction.board, id)?.status
      if (st === "open" || st === "claimed") failJob(ctx.faction.board, id, "B379: handed over to a new build", ctx.tick)
    }
    for (const gh of b.ghosts) if (gh.valid) destroyEntity(gh)
    b.phase = "done"
    fail(g)
    log(`[rival-engineers] faction ${ctx.faction.name}: stalled goal ${g.id} hands its pieces over to a new build (B379)`)
  }
}
