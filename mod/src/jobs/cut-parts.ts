// B624 (`cuts2` seed 1376111, 59 min): three of red science's feeds were cut for a crossing with no underground belt in stock
// and iron plates 1,100 short: the crew laid 1,700 belts of the same build before it made one, 15 min later. So a build asks
// for what closes a running line first, ahead of everything the crew makes, and cuts the line once that is in stock. The
// brain answers (`strategy/bootstrap.ts` `scanJobs`): it knows the whole stock, the crew's pockets too.

import { depsDone, fitMaterials } from "./board"
import { SWITCH_JOB_PRIORITY } from "./held"
import type { Job } from "./board"
import type { FactionState, JobPayload } from "./types"

type CrewJob = Job<JobPayload>

/** What the parts rank at: the same as the jobs that place them. */
export const PARTS_RANK = SWITCH_JOB_PRIORITY

export interface CutParts {
  /** Items and how many. */
  need: Record<string, number>
  /** The brain found them all in stock when it last looked. */
  ready?: boolean
}

/**
 * Whether the parts for `specs`, which close what build `id` (a plan or a goal) is about to cut, are there; asks for them the
 * first time. A faction without a brain makes nothing: nothing to wait for.
 */
export function partsReady(faction: FactionState, id: string, specs: { name: string }[]): boolean {
  if (faction.brain === undefined) return true
  const asked = faction.cutParts?.[id]
  if (asked !== undefined) return asked.ready === true
  const need: Record<string, number> = {}
  let any = false
  for (const s of specs) {
    const item = prototypes.entity[s.name]?.items_to_place_this?.[0]?.name
    if (item === undefined) continue
    need[item] = (need[item] ?? 0) + 1
    any = true
  }
  if (!any) return true
  ;(faction.cutParts ??= {})[id] = { need }
  return false
}

/** Build `id` has its place jobs, which ask for the parts themselves from here on. */
export function partsPlaced(faction: FactionState, id: string): void {
  if (faction.cutParts !== undefined) delete faction.cutParts[id]
}

/**
 * The brain's side: the parts builds wait for, of those that still go on (`alive`), each marked ready if `stock` has it on
 * top of what the ones before it need and what members have already taken jobs for or other cut lines
 * wait for.
 */
export function partsAsked(faction: FactionState, alive: (this: void, id: string) => boolean, stock: Record<string, number>): { item: string; count: number }[] {
  const out: { item: string; count: number }[] = []
  const used: Record<string, number> = {}
  if (faction.cutParts === undefined) return out
  for (const id of faction.board.active) {
    const j = faction.board.jobs[id]
    if (j.status === "claimed" || waitsForParts(faction, j)) for (const m of j.materials) used[m.item] = (used[m.item] ?? 0) + m.count
  }
  for (const id of Object.keys(faction.cutParts).sort()) {
    if (!alive(id)) {
      delete faction.cutParts![id]
      continue
    }
    const asked = faction.cutParts![id]
    let ready = true
    for (const item of Object.keys(asked.need).sort()) {
      used[item] = (used[item] ?? 0) + asked.need[item]
      if ((stock[item] ?? 0) < used[item]) ready = false
      out.push({ item, count: asked.need[item] })
    }
    asked.ready = ready
  }
  return out
}

/** Whether `job` places what closes a cut line (`held.ts` `hurryLines`). */
export function closesCut(job: CrewJob): boolean {
  return job.kind === "place" && job.priority === PARTS_RANK
}

/** Whether open `job` closes a cut line and its piece could be placed now. */
function waitsForParts(faction: FactionState, job: CrewJob): boolean {
  return job.status === "open" && closesCut(job) && job.held !== true && depsDone(faction.board, job)
}

/**
 * What the crew keeps for cut lines: other jobs only use what is left over. `cuts3` seed 1212121, 57 min: both ends of an
 * underground were in stock. The member that set the first one put the other down on an ordinary belt beside it, as a load
 * is filled with what is near, and red science's iron stood cut for 13 min.
 */
export function keptParts(faction: FactionState): Record<string, number> | undefined {
  const kept: Record<string, number> = {}
  let any = false
  const keep = (item: string, count: number): void => {
    kept[item] = (kept[item] ?? 0) + count
    any = true
  }
  for (const id in faction.cutParts ?? {}) for (const item in faction.cutParts![id].need) keep(item, faction.cutParts![id].need[item])
  for (const id of faction.board.active) {
    const j = faction.board.jobs[id]
    if (waitsForParts(faction, j)) for (const m of j.materials) keep(m.item, m.count)
  }
  return any ? kept : undefined
}

/** Whether `job` may use its materials out of `avail` with `kept` set aside. A craft may: it can be what makes them. */
export function leavesKept(job: CrewJob, avail: Record<string, number>, kept: Record<string, number> | undefined): boolean {
  if (kept === undefined || job.kind === "craft" || closesCut(job)) return true
  for (const m of job.materials) if (kept[m.item] !== undefined && (avail[m.item] ?? 0) - kept[m.item] < m.count) return false
  return true
}

/** `fitMaterials` with `kept` set aside: the jobs, in order, `avail` has enough for. */
export function fitKept(jobs: CrewJob[], avail: Record<string, number>, kept: Record<string, number> | undefined): CrewJob[] {
  if (kept === undefined) return fitMaterials(jobs, avail)
  const left: Record<string, number> = {}
  for (const item in avail) left[item] = avail[item] - (kept[item] ?? 0)
  const first = (j: CrewJob): boolean => j.kind === "craft" || closesCut(j)
  const fits: Record<number, boolean> = {}
  for (const j of fitMaterials(jobs.filter((x) => first(x)), avail)) fits[j.id] = true
  for (const j of fitMaterials(jobs.filter((x) => !first(x)), left)) fits[j.id] = true
  return jobs.filter((j) => fits[j.id] === true)
}
