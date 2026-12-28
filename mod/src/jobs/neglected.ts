// P131 (user, in-session 2026-12-27: "Yeah that sounds like a good plan"; replaces P130): a guaranteed turn for a build nobody
// works on. Several builds are open at once and the crew takes the highest priority, nearest job first, so a distant build of
// plain priority could wait for hours: over 280 recorded games 7.1% of the builds 200 tiles or more out were open for over an hour,
// 0.9% of the nearer ones. A build none of whose jobs was done for `crew-neglected-build-minutes` gets one crew member: it makes
// the parts that are missing, then takes one full load there. One build at a time, the longest neglected first; power,
// refuelling, feeding labs by hand and repairs still go first. Pure (T1): `crew.ts` acts on it.
import { Board, ItemCount, Job } from "./board"

/** A build whose turn it is, longest neglected first. */
export interface NeglectedBuild {
  goal: string
  /** The last tick one of its jobs was done (or its last turn ended). */
  since: number
  /** Its open jobs. */
  jobs: number[]
  /** A crew member works on it right now: it needs no turn, but a turn it already has goes on. */
  busy?: boolean
}

/** The turn a crew member has: it makes parts for the build until `trip`, the batch of the build's own jobs. */
export interface Turn {
  goal: string
  since: number
  trip?: boolean
}

export interface NeglectState {
  board: Board<unknown>
  /** P131: builds nobody has worked on for long, and the open jobs of repairs, which go before them (each game-minute). */
  neglected?: NeglectedBuild[]
  repairJobs?: number[]
  /** P131: builds whose turn ended since the last look, and when. */
  turnEnded?: Record<string, number>
}

interface BuildFacts {
  id: string
  status: string
  kind?: string
  restores?: boolean
  workedTick?: number
}

/** Brings `workedTick` of the open builds up to date and lists those nobody worked on for `wait` ticks (0 = never). */
export function trackNeglected<G extends BuildFacts>(goals: G[], faction: NeglectState, wait: number, tick: number, jobsOf: (this: void, g: G) => number[]): void {
  const late: NeglectedBuild[] = []
  const repairs: number[] = []
  const ended = faction.turnEnded
  faction.turnEnded = undefined
  faction.neglected = undefined
  faction.repairJobs = undefined
  if (wait <= 0) return
  for (const g of goals) {
    if (g.status !== "building") continue
    let worked = math.max(g.workedTick ?? tick, ended?.[g.id] ?? 0)
    let busy = false
    const open: number[] = []
    for (const id of jobsOf(g)) {
      const job = faction.board.jobs[id] as Job<unknown> | undefined
      if (job === undefined) continue
      if (job.status === "claimed") busy = true
      else if (job.status === "open") open.push(id)
      else if (job.status === "done") worked = math.max(worked, job.finishedTick ?? 0)
    }
    // Nothing to do for the crew: it is not kept waiting.
    if (open.length === 0 && !busy) worked = tick
    g.workedTick = worked
    if (g.restores === true || g.kind === "repair") for (const id of open) repairs.push(id)
    if (open.length > 0 && tick - worked >= wait) late.push({ goal: g.id, since: worked, jobs: open, busy: busy ? true : undefined })
  }
  if (late.length === 0) return
  late.sort((a, b) => (a.since !== b.since ? a.since - b.since : a.goal < b.goal ? -1 : 1))
  faction.neglected = late
  if (repairs.length > 0) faction.repairJobs = repairs
}

/** The items `jobs` lack beyond `avail`, and through the crafts already asked for, what those lack in turn. */
export function partsWanted(jobs: { materials: ItemCount[] }[], avail: Record<string, number>, crafts: { makes: string; materials: ItemCount[] }[]): Record<string, boolean> {
  const need: Record<string, number> = {}
  for (const job of jobs) for (const m of job.materials) need[m.item] = (need[m.item] ?? 0) + m.count
  const wanted: Record<string, boolean> = {}
  for (const [item, count] of pairs(need)) if (count > (avail[item] ?? 0)) wanted[item] = true
  for (let changed = true; changed; ) {
    changed = false
    for (const c of crafts) {
      if (!wanted[c.makes]) continue
      for (const m of c.materials) {
        if (wanted[m.item] || (avail[m.item] ?? 0) >= m.count) continue
        wanted[m.item] = true
        changed = true
      }
    }
  }
  return wanted
}
