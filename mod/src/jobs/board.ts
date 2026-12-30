// Job Board scheduling logic (SPEC §5.2): pure data and functions, no Factorio globals, so T1 unit tests
import { jobId } from "../shared/ids"
import type { JobId } from "../shared/ids"
import { cache as registerCache } from "../cache-registry"
// can run it outside the game (mod/unit/board.test.ts). The runtime side (mod/src/jobs/crew.ts) owns the
// entities and controller actions; it keeps them in each job's `payload`.
//
// A board belongs to one faction and lives in storage. Claims are exclusive: a job has at most one
// `claimedBy`, and `claim` refuses (and counts) any attempt to claim a job that is not ready and unclaimed.

export interface Pos {
  x: number
  y: number
}

/** Axis-aligned box, left-top to right-bottom, in map coordinates. */
export interface Rect {
  x1: number
  y1: number
  x2: number
  y2: number
}

export interface ItemCount {
  item: string
  count: number
}

export type JobKind = "gather" | "craft" | "haul" | "place" | "fuel" | "clear" | "equip" | "fill" | "upgrade"

/** open → claimed → done, or back to open (released), or failed (terminal, with a reason). */
export type JobStatus = "open" | "claimed" | "done" | "failed"

export interface Job<P = unknown> {
  id: JobId
  kind: JobKind
  /** Where the work happens: nearest-first selection and locality batching measure from here. */
  pos: Pos
  /** Tiles the finished job occupies (place jobs). Crew members don't pick standing spots inside these. */
  footprint?: Rect
  /** Items the crew member must carry to do the job. */
  materials: ItemCount[]
  /** Jobs that must be done first. A failed dependency fails this job too. */
  deps: JobId[]
  /** Higher first. */
  priority: number
  status: JobStatus
  claimedBy?: number
  /** Failed attempts so far (releases that count against the job). */
  attempts: number
  /** Unpenalised releases so far (crew death, a character in the way...). */
  deferrals?: number
  /** Not claimable before this tick (back-off after a failed attempt). */
  retryAt: number
  /** B591: not to be done yet, whoever asks (a pick-up of an old mine that still feeds someone; `jobs/held.ts`). */
  held?: boolean
  /** Why the last attempt failed, or why the job failed. */
  reason?: string
  /** B597: the crew action failure behind `reason` (`FailureReason`), for decisions; absent when none is. */
  failure?: string
  /** Who finished it. */
  doneBy?: number
  createdTick: number
  finishedTick?: number
  /** Runtime data (entities, item names...), opaque to the board. */
  payload: P
}

export interface JobSpec<P> {
  kind: JobKind
  pos: Pos
  footprint?: Rect
  materials?: ItemCount[]
  deps?: JobId[]
  priority?: number
  payload: P
}

export interface BoardCounters {
  added: number
  /** Successful claims (one per job claimed). */
  claims: number
  /** Claim attempts on a job that was already claimed or not ready. Must stay 0. */
  doubleClaims: number
  releases: number
  completions: number
  failures: number
}

export interface ClaimEvent {
  tick: number
  job: number
  member: number
  event: "claim" | "release" | "done" | "fail"
  reason?: string
}

export interface Board<P = unknown> {
  jobs: Record<number, Job<P>>
  /** Ids of jobs that are open or claimed, in creation order (iteration order must be deterministic). */
  active: number[]
  nextId: number
  counters: BoardCounters
  /** The most recent claim events, newest last (bounded by CLAIM_LOG_KEPT). */
  claimLog: ClaimEvent[]
}

export const CLAIM_LOG_KEPT = 512

/**
 * Perf: bumped on every change to any board's `active` list (only `addJob` and `removeActive` change it). A derived,
 * session-only cache key: a load starts a new Lua state, so the caches below are rebuilt from storage.
 */
let activeEpoch = 0
// Perf: per-board active ids by job kind, maintained incrementally on add/remove (a late base has thousands of
// open place jobs and the crew asks for the fuel list every tick).
const kindLists = registerCache("board.kindLists", new Map<Board<unknown>, Record<string, number[]>>())

export function newBoard<P>(): Board<P> {
  return {
    jobs: {},
    active: [],
    nextId: 1,
    counters: { added: 0, claims: 0, doubleClaims: 0, releases: 0, completions: 0, failures: 0 },
    claimLog: [],
  }
}

function logEvent(board: Board<unknown>, event: ClaimEvent): void {
  board.claimLog.push(event)
  if (board.claimLog.length > CLAIM_LOG_KEPT) board.claimLog.shift()
}

export function addJob<P>(board: Board<P>, spec: JobSpec<P>, tick: number): Job<P> {
  const id = jobId(board.nextId++)
  const job: Job<P> = {
    id,
    kind: spec.kind,
    pos: { x: spec.pos.x, y: spec.pos.y },
    footprint: spec.footprint,
    materials: spec.materials ?? [],
    deps: spec.deps ?? [],
    priority: spec.priority ?? 0,
    status: "open",
    attempts: 0,
    retryAt: tick,
    createdTick: tick,
    payload: spec.payload,
  }
  board.jobs[id] = job
  board.active.push(id)
  const km = kindLists.get(board)
  if (km !== undefined) {
    let list = km[job.kind]
    if (list === undefined) {
      list = []
      km[job.kind] = list
    }
    list.push(id)
  }
  activeEpoch++
  board.counters.added++
  return job
}

export function getJob<P>(board: Board<P>, id: number): Job<P> | undefined {
  return board.jobs[id]
}

export function depsDone(board: Board<unknown>, job: Job<unknown>): boolean {
  for (const dep of job.deps) {
    const d: Job<unknown> | undefined = board.jobs[dep]
    if (d === undefined || d.status !== "done") return false
  }
  return true
}

/** Open, past its back-off, and every dependency done. */
export function isReady(board: Board<unknown>, job: Job<unknown>, tick: number): boolean {
  return job.status === "open" && job.held !== true && job.retryAt <= tick && depsDone(board, job)
}

export function distance(a: Pos, b: Pos): number {
  const dx = a.x - b.x
  const dy = a.y - b.y
  return Math.sqrt(dx * dx + dy * dy)
}

/**
 * True if `a` should be picked before `b` by a crew member at `from`: priority, then distance, then id. B374: with
 * `aging` (tiles per tick waited, see `crew-job-aging-tiles-per-minute`), a job counts that much nearer for each tick
 * since it was made, so a far job is not starved by a stream of nearer ones of the same priority.
 */
export function better(a: Job<unknown>, b: Job<unknown>, from: Pos, tick = 0, aging = 0): boolean {
  if (a.priority !== b.priority) return a.priority > b.priority
  const da = distance(from, a.pos) - aging * math.max(0, tick - a.createdTick)
  const db = distance(from, b.pos) - aging * math.max(0, tick - b.createdTick)
  if (Math.abs(da - db) > 1e-9) return da < db
  return a.id < b.id
}

export type JobFilter<P> = (this: void, job: Job<P>) => boolean

/** The highest-priority ready job, nearest first (ties by id; B374: `aging` as in `better`). `accept` can veto candidates. */
export function selectJob<P>(board: Board<P>, from: Pos, tick: number, accept?: JobFilter<P>, aging = 0): Job<P> | undefined {
  let best: Job<P> | undefined
  for (const id of board.active) {
    const job = board.jobs[id]
    if (!isReady(board, job, tick)) continue
    if (accept && !accept(job)) continue
    if (best === undefined || better(job, best, from, tick, aging)) best = job
  }
  return best
}

/** Whether any active job is ready (`countReady` > 0, stopping at the first). */
export function anyReady(board: Board<unknown>, tick: number): boolean {
  for (const id of board.active) if (isReady(board, board.jobs[id], tick)) return true
  return false
}

export function countReady(board: Board<unknown>, tick: number): number {
  let n = 0
  for (const id of board.active) if (isReady(board, board.jobs[id], tick)) n++
  return n
}

/**
 * Claims every job in `ids` for `member`, or none: all must be ready. Each refused job counts as a
 * double-claim attempt if it is already claimed. Returns whether the claim happened.
 */
export function claim(board: Board<unknown>, ids: number[], member: number, tick: number): boolean {
  let okAll = true
  for (const id of ids) {
    const job: Job<unknown> | undefined = board.jobs[id]
    if (job === undefined || !isReady(board, job, tick)) {
      if (job !== undefined && job.status === "claimed") board.counters.doubleClaims++
      okAll = false
    }
  }
  if (!okAll) return false
  for (const id of ids) {
    const job = board.jobs[id]
    job.status = "claimed"
    job.claimedBy = member
    board.counters.claims++
    logEvent(board, { tick, job: id, member, event: "claim" })
  }
  return true
}

/** B381: bumped by every change to any board's active list (a job added, done, failed or dropped). */
export function activeChanges(): number {
  return activeEpoch
}

function removeActive(board: Board<unknown>, id: number): void {
  const index = board.active.indexOf(id)
  if (index >= 0) board.active.splice(index, 1)
  const km = kindLists.get(board)
  if (km !== undefined) {
    const job = board.jobs[id]
    const list = job !== undefined ? km[job.kind] : undefined
    if (list !== undefined) {
      const at = list.indexOf(id)
      if (at >= 0) list.splice(at, 1)
    }
  }
  activeEpoch++
}

/**
 * The active job ids of kind `kind`, in `board.active` order (a job's kind never changes). `preemptForUrgent` asks for
 * the refuels every tick; scanning the whole active list (~900 clear jobs on a late base) cost ~0.4 ms a tick in game.
 */
export function activeOfKind(board: Board<unknown>, kind: string): number[] {
  let km = kindLists.get(board)
  if (km === undefined) {
    km = {}
    for (const id of board.active) {
      const k = board.jobs[id].kind
      let list = km[k]
      if (list === undefined) {
        list = []
        km[k] = list
      }
      list.push(id)
    }
    kindLists.set(board, km)
  }
  const ids = km[kind]
  if (ids !== undefined) return ids
  const empty: number[] = []
  km[kind] = empty
  return empty
}

/** Marks a claimed job done by its claimant. Returns false if `member` does not hold the claim. */
export function complete(board: Board<unknown>, id: number, member: number, tick: number): boolean {
  const job: Job<unknown> | undefined = board.jobs[id]
  if (job === undefined || job.status !== "claimed" || job.claimedBy !== member) return false
  job.status = "done"
  job.claimedBy = undefined
  job.doneBy = member
  job.finishedTick = tick
  board.counters.completions++
  removeActive(board, id)
  logEvent(board, { tick, job: id, member, event: "done" })
  return true
}

/**
 * M7d.5: marks an open job done by someone off the board (a construction robot built its ghost). Its dependents become
 * ready as after a crew member's completion. Returns false unless the job was open.
 */
export function completeOpen(board: Board<unknown>, id: number, tick: number, by: string): boolean {
  const job: Job<unknown> | undefined = board.jobs[id]
  if (job === undefined || job.status !== "open") return false
  job.status = "done"
  job.doneBy = 0
  job.reason = by
  job.finishedTick = tick
  board.counters.completions++
  removeActive(board, id)
  logEvent(board, { tick, job: id, member: 0, event: "done", reason: by })
  return true
}

/** Fails a job for good, and every active job that depends on it (transitively). */
export function failJob(board: Board<unknown>, id: number, reason: string, tick: number, member = 0, failure?: string): void {
  const job: Job<unknown> | undefined = board.jobs[id]
  if (job === undefined || job.status === "done" || job.status === "failed") return
  job.status = "failed"
  job.claimedBy = undefined
  job.reason = reason
  job.failure = failure
  job.finishedTick = tick
  board.counters.failures++
  removeActive(board, id)
  logEvent(board, { tick, job: id, member, event: "fail", reason })
  for (const other of [...board.active]) {
    const o = board.jobs[other]
    if (o.deps.indexOf(jobId(id)) >= 0) failJob(board, other, `dep-failed:${id}`, tick, member)
  }
}

export interface ReleaseOptions {
  reason?: string
  /** The crew action failure behind it (`Job.failure`). */
  failure?: string
  /** Counts as a failed attempt: back-off, and fail after maxAttempts. False for e.g. crew death. */
  penalize: boolean
  maxAttempts: number
  /** Base back-off in ticks; doubles with each attempt. */
  retryTicks: number
  /** Unpenalised releases only: claimable again after this many ticks (default 0). */
  delay?: number
}

/**
 * Gives a claimed job back. A penalised release backs off (retryTicks × 2^(attempts−1)) or fails the
 * job once it has used up maxAttempts. Returns false if `member` does not hold the claim.
 */
export function release(board: Board<unknown>, id: number, member: number, tick: number, options: ReleaseOptions): boolean {
  const job: Job<unknown> | undefined = board.jobs[id]
  if (job === undefined || job.status !== "claimed" || job.claimedBy !== member) return false
  board.counters.releases++
  logEvent(board, { tick, job: id, member, event: "release", reason: options.reason })
  job.status = "open"
  job.claimedBy = undefined
  if (options.reason !== undefined) {
    job.reason = options.reason
    job.failure = options.failure
  }
  if (!options.penalize) {
    job.deferrals = (job.deferrals ?? 0) + 1
    job.retryAt = tick + (options.delay ?? 0)
    return true
  }
  job.attempts++
  if (job.attempts >= options.maxAttempts) {
    failJob(board, id, options.reason ?? "failed", tick, member, options.failure)
    return true
  }
  job.retryAt = tick + options.retryTicks * 2 ** (job.attempts - 1)
  return true
}

/** Releases every job `member` holds, without penalty (e.g. the crew member died). */
export function releaseAllOf(board: Board<unknown>, member: number, tick: number, reason: string): number[] {
  const released: number[] = []
  for (const id of [...board.active]) {
    const job = board.jobs[id]
    if (job.status === "claimed" && job.claimedBy === member) {
      release(board, id, member, tick, { reason, penalize: false, maxAttempts: 1, retryTicks: 0 })
      released.push(id)
    }
  }
  return released
}

// ---------------------------------------------------------------------------------------------------
// Locality batching: place every reachable job from one standing spot.

/** Half the side of the square a standing character is treated as occupying (its box is ±0.2). */
const STANDER_HALF = 0.3

function overlaps(p: Pos, r: Rect): boolean {
  return p.x + STANDER_HALF > r.x1 && p.x - STANDER_HALF < r.x2 && p.y + STANDER_HALF > r.y1 && p.y - STANDER_HALF < r.y2
}

/**
 * The standing spot nearest to `from` from which every target is within `reach` (centre distance)
 * and that is outside every `avoid` rect. Candidates lie on a half-tile grid (tile centres and edges).
 * `isFree` is the runtime's collision check against real entities; it is called in order of preference
 * and at most `maxFreeChecks` times; spots `skip` names are passed over without a check. Returns undefined if no
 * candidate works.
 */
export function chooseStandingSpot(
  targets: Pos[],
  avoid: Rect[],
  from: Pos,
  reach: number,
  isFree?: (this: void, p: Pos) => boolean,
  maxFreeChecks = 12,
  skip?: (this: void, p: Pos) => boolean,
): Pos | undefined {
  if (targets.length === 0) return undefined
  let minX = targets[0].x
  let maxX = minX
  let minY = targets[0].y
  let maxY = minY
  for (const t of targets) {
    minX = Math.min(minX, t.x)
    maxX = Math.max(maxX, t.x)
    minY = Math.min(minY, t.y)
    maxY = Math.max(maxY, t.y)
  }
  // Any spot within reach of every target lies within reach of the bbox corners' span.
  const x0 = Math.floor(maxX - reach)
  const x1 = Math.ceil(minX + reach)
  const y0 = Math.floor(maxY - reach)
  const y1 = Math.ceil(minY + reach)
  if (x0 > x1 || y0 > y1) return undefined
  // Only avoid rects near the candidate area matter.
  const near: Rect[] = []
  for (const r of avoid) if (r.x2 >= x0 - 1 && r.x1 <= x1 + 1 && r.y2 >= y0 - 1 && r.y1 <= y1 + 1) near.push(r)

  const candidates: { p: Pos; d: number }[] = []
  for (let x = x0; x <= x1; x += 0.5) {
    for (let y = y0; y <= y1; y += 0.5) {
      const p = { x, y }
      let ok = true
      for (const t of targets) {
        if (distance(p, t) > reach) {
          ok = false
          break
        }
      }
      if (!ok) continue
      for (const r of near) {
        if (overlaps(p, r)) {
          ok = false
          break
        }
      }
      if (ok) candidates.push({ p, d: distance(p, from) })
    }
  }
  candidates.sort((a, b) => {
    if (a.d !== b.d) return a.d - b.d
    if (a.p.x !== b.p.x) return a.p.x - b.p.x
    return a.p.y - b.p.y
  })
  let checks = 0
  for (const c of candidates) {
    if (skip !== undefined && skip(c.p)) continue
    if (!isFree) return c.p
    if (checks++ >= maxFreeChecks) break
    if (isFree(c.p)) return c.p
  }
  return undefined
}

export interface BatchOptions<P> {
  /** Distance from the standing spot to every job position (centre to centre). */
  reach: number
  maxJobs: number
  accept?: JobFilter<P>
  isFree?: (this: void, p: Pos) => boolean
  /** More places not to stand, e.g. where other crew members stand or are heading. */
  extraAvoid?: Rect[]
  /** B630: like `isFree`, with every piece still to be placed standing already; spots it takes are preferred. */
  isOpen?: (this: void, p: Pos) => boolean
  /** B630: spots `isOpen` is known to refuse (in a pocket it found): passed over without a check. */
  isShut?: (this: void, p: Pos) => boolean
}

export interface Batch {
  jobs: number[]
  /** Where to stand. Undefined: no common spot was found, so each job approaches on its own. */
  spot?: Pos
}

/**
 * Starting from `anchor` (already selected), collects other ready jobs of the same kind within reach of
 * the anchor, nearest the anchor first, and finds one standing spot that reaches all of them. Jobs are
 * dropped farthest-first until a spot exists. Footprints of every active job are avoided, so the crew
 * member never stands where something is about to be built.
 */
export function planBatch<P>(board: Board<P>, anchor: Job<P>, from: Pos, tick: number, options: BatchOptions<P>): Batch {
  const members: Job<P>[] = [anchor]
  const nearby: { job: Job<P>; d: number }[] = []
  const avoid: Rect[] = options.extraAvoid ? [...options.extraAvoid] : []
  for (const id of board.active) {
    const job = board.jobs[id]
    if (job.footprint) avoid.push(job.footprint)
    if (job === anchor || job.kind !== anchor.kind || !isReady(board, job, tick)) continue
    if (options.accept && !options.accept(job)) continue
    const d = distance(job.pos, anchor.pos)
    if (d <= options.reach) nearby.push({ job, d })
  }
  nearby.sort((a, b) => (a.d !== b.d ? a.d - b.d : a.job.id - b.job.id))
  for (const n of nearby) {
    if (members.length >= options.maxJobs) break
    members.push(n.job)
  }
  while (members.length > 0) {
    const targets: Pos[] = []
    for (const m of members) targets.push(m.pos)
    // B630: rather a spot the pieces still to be placed leave a way out of.
    const open = options.isOpen !== undefined ? chooseStandingSpot(targets, avoid, from, options.reach, options.isOpen, undefined, options.isShut) : undefined
    const spot = open ?? chooseStandingSpot(targets, avoid, from, options.reach, options.isFree)
    if (spot) {
      const ids: number[] = []
      for (const m of members) ids.push(m.id)
      return { jobs: ids, spot }
    }
    if (members.length === 1) break
    members.pop()
  }
  return { jobs: [anchor.id] }
}

export interface TourOptions<P> extends BatchOptions<P> {
  /** Most standing spots (legs); 1 = `planBatch` alone. */
  maxSpots: number
  /** A further leg starts at the nearest ready job within this distance of the last leg's spot. */
  hop: number
  /** Most jobs over all legs after the first (the member's share of the ready jobs). */
  maxTotal: number
  /** Inventory stacks the whole load must fit (with `slotsFor` and `held`); unlimited when undefined. */
  slots?: number
  slotsFor?: (this: void, need: ItemCount[]) => number
  held?: Record<string, number>
}

/**
 * User request (in-session, 2026-11-03): a batch walks to several standing spots in a row. The first leg is
 * `planBatch` unchanged; each further leg starts at the ready job of the anchor's kind nearest the last spot (ties by id)
 * within `hop`, and is planned from that spot like a batch. Legs are added while the whole load fits `slots`, the jobs
 * after the first leg stay within `maxTotal`, and every leg finds a standing spot.
 */
export function planTour<P>(board: Board<P>, anchor: Job<P>, from: Pos, tick: number, options: TourOptions<P>): Batch[] {
  const first = planBatch(board, anchor, from, tick, options)
  const legs: Batch[] = [first]
  if (first.spot === undefined || options.maxSpots <= 1) return legs
  const taken: Record<number, boolean> = {}
  const load: Job<P>[] = []
  for (const id of first.jobs) {
    taken[id] = true
    load.push(board.jobs[id])
  }
  const outer = options.accept
  const accept: JobFilter<P> = (job) => !taken[job.id] && (outer === undefined || outer(job))
  let extra = 0
  let at: Pos = first.spot
  while (legs.length < options.maxSpots && extra < options.maxTotal) {
    let next: Job<P> | undefined
    let nextD = 0
    for (const id of board.active) {
      const job = board.jobs[id]
      if (job.kind !== anchor.kind || !isReady(board, job, tick) || !accept(job)) continue
      const d = distance(job.pos, at)
      if (d > options.hop) continue
      if (next === undefined || d < nextD || (d === nextD && job.id < next.id)) {
        next = job
        nextD = d
      }
    }
    if (next === undefined) break
    const leg = planBatch(board, next, at, tick, { ...options, accept, maxJobs: math.min(options.maxJobs, options.maxTotal - extra) })
    if (leg.spot === undefined) break
    // Trim the leg (farthest last) until the whole load fits the inventory.
    const jobs = [...leg.jobs]
    while (jobs.length > 0 && options.slots !== undefined && options.slotsFor !== undefined) {
      const all = [...load]
      for (const id of jobs) all.push(board.jobs[id])
      if (options.slotsFor(missingMaterials(all, options.held ?? {})) <= options.slots) break
      jobs.pop()
    }
    if (jobs.length === 0) break
    legs.push({ jobs, spot: leg.spot })
    for (const id of jobs) {
      taken[id] = true
      load.push(board.jobs[id])
    }
    extra += jobs.length
    at = leg.spot
  }
  return legs
}

/**
 * Keeps the jobs (in order) whose materials fit in `available` cumulatively, so a batch never claims more
 * than the crew member can carry in or fetch. `available` is not modified. The first job is always
 * checked like the others.
 */
export function fitMaterials<P>(jobs: Job<P>[], available: Record<string, number>): Job<P>[] {
  const left: Record<string, number> = {}
  for (const item in available) left[item] = available[item]
  const kept: Job<P>[] = []
  for (const job of jobs) {
    let fits = true
    for (const m of job.materials) if ((left[m.item] ?? 0) < m.count) fits = false
    if (!fits) continue
    for (const m of job.materials) left[m.item] -= m.count
    kept.push(job)
  }
  return kept
}

/** Items still needed for `jobs` beyond what is `held` (sorted by item name for determinism). */
/**
 * D66 (user, 2026-10-28): ready jobs of `kind` whose materials a member fetching for `batch` should carry as well. A far
 * source made every batch a full round trip for what one standing spot needs (seed 8646103: ~10 belts per 500-tile
 * walk, a stall on a 300-belt route). Candidates are nearer to the batch (`to`) than the source is (`reach`), nearest
 * first (ties by id), and are added while the whole load fits `slots` (`slotsFor` counts inventory stacks).
 */
export function prefetchJobs<P>(
  board: Board<P>,
  batch: Job<P>[],
  to: Pos,
  reach: number,
  tick: number,
  held: Record<string, number>,
  slots: number,
  slotsFor: (this: void, need: ItemCount[]) => number,
  accept?: JobFilter<P>,
  maxJobs?: number,
): Job<P>[] {
  const taken: Record<number, boolean> = {}
  for (const j of batch) taken[j.id] = true
  const kind = batch[0]?.kind
  const cands: Job<P>[] = []
  for (const id of board.active) {
    const j = board.jobs[id]
    if (taken[j.id] || j.kind !== kind || j.materials.length === 0 || !isReady(board, j, tick)) continue
    if (accept !== undefined && !accept(j)) continue
    if (distance(j.pos, to) < reach) cands.push(j)
  }
  cands.sort((a, b) => {
    const da = distance(a.pos, to)
    const db = distance(b.pos, to)
    return da !== db ? da - db : a.id - b.id
  })
  const out: Job<P>[] = []
  const load = [...batch]
  for (const j of cands) {
    if (maxJobs !== undefined && out.length >= maxJobs) break
    load.push(j)
    if (slotsFor(missingMaterials(load, held)) > slots) {
      load.pop()
      break
    }
    out.push(j)
  }
  return out
}

export function missingMaterials(jobs: Job<unknown>[], held: Record<string, number>): ItemCount[] {
  const need: Record<string, number> = {}
  const names: string[] = []
  for (const job of jobs) {
    for (const m of job.materials) {
      if (need[m.item] === undefined) {
        need[m.item] = 0
        names.push(m.item)
      }
      need[m.item] += m.count
    }
  }
  names.sort()
  const out: ItemCount[] = []
  for (const item of names) {
    const missing = need[item] - (held[item] ?? 0)
    if (missing > 0) out.push({ item, count: missing })
  }
  return out
}

// ---------------------------------------------------------------------------------------------------
// Trip batching (B3): mining work whose products go back to the depot is chained into one trip.

export interface TripOptions<P> {
  /** Most jobs in one trip, the anchor included. */
  maxJobs: number
  /** Every job of the trip lies within this distance of the anchor. */
  radius: number
  /** Which other ready jobs may join the trip (same kind of work, materials in hand...). */
  accept: JobFilter<P>
  /** Inventory slots a job's products take (fractions add up: 4 wood are 0.04 of a 100-stack slot). */
  load: (this: void, job: Job<P>) => number
  /** Slots the trip may fill. The anchor always goes, whatever its load. */
  capacity: number
}

/**
 * The anchor plus nearby ready jobs to do in one trip, in visiting order: each next job is the nearest remaining
 * candidate to the previous one (ties by id). Stops at `maxJobs` or when the next job's load would exceed `capacity`.
 */
export function planTrip<P>(board: Board<P>, anchor: Job<P>, tick: number, options: TripOptions<P>): number[] {
  const trip = [anchor.id]
  let used = options.load(anchor)
  const candidates: Job<P>[] = []
  for (const id of board.active) {
    const job = board.jobs[id]
    if (job.id === anchor.id || !isReady(board, job, tick) || !options.accept(job)) continue
    if (distance(job.pos, anchor.pos) > options.radius) continue
    candidates.push(job)
  }
  let last = anchor.pos
  while (trip.length < options.maxJobs && candidates.length > 0) {
    let bestIndex = 0
    let bestD = math.huge
    for (let i = 0; i < candidates.length; i++) {
      const d = distance(last, candidates[i].pos)
      if (d < bestD - 1e-9 || (math.abs(d - bestD) <= 1e-9 && candidates[i].id < candidates[bestIndex].id)) {
        bestD = d
        bestIndex = i
      }
    }
    const next = candidates[bestIndex]
    const load = options.load(next)
    if (used + load > options.capacity) break
    used += load
    trip.push(next.id)
    last = next.pos
    candidates.splice(bestIndex, 1)
  }
  return trip
}
