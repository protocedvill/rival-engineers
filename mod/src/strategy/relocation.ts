import type { JobId } from "../shared/ids"

/**
 * D55/P36: a replacement goal must wait until the old module's clear jobs are off the board. Otherwise its plan starts
 * in the same think that scheduled the deconstruction, while the old footprint is still `OWN` in the terrain view: the
 * only free part of the patch is too small to place on and the goal burns its attempts within a few game-seconds.
 *
 * Returns the first role among `roles` whose clear jobs are still active (open or claimed).
 */
export function pendingRelocation(relocation: Record<string, JobId[]> | undefined, roles: string[], active: number[]): string | undefined {
  if (relocation === undefined) return undefined
  // A set of the active ids: `active.indexOf` per job made this O(jobs x active) (seed 44444 min 846-870: ~25 s a
  // game-minute while a 1943-entity relocation's clear jobs stood on a board of thousands).
  let live: Record<number, boolean> | undefined
  for (const role of roles) {
    const jobs = relocation[role]
    if (jobs === undefined) continue
    live ??= activeSet(active)
    for (const id of jobs) if (live[id] === true) return role
  }
  return undefined
}

/** Drops entries whose clear jobs are all done or failed; returns whether any remain. */
export function pruneRelocations(relocation: Record<string, JobId[]>, active: number[]): boolean {
  const live = activeSet(active)
  let left = 0
  for (const [role, jobs] of pairs(relocation)) {
    let busy = false
    for (const id of jobs as JobId[]) {
      if (live[id] !== true) continue
      busy = true
      break
    }
    if (busy) left++
    else delete relocation[role as string]
  }
  return left > 0
}

function activeSet(active: number[]): Record<number, boolean> {
  const out: Record<number, boolean> = {}
  for (const id of active) out[id] = true
  return out
}
