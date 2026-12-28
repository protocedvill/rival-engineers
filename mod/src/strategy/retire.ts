// D76 (user decision in-session 2026-10-30; replaces goalpost 1's verified handover): a provider that must go (a mine
// running out, a burner-drill outpost once electric drills exist, a steam block's fuel running low) is marked retiring.
// The design plans a parallel provider for its consumers (provider-group rule) while the old one keeps producing; it
// is deconstructed once its drills run dry, or once every consumer port it feeds is also fed by a built provider that
// did not feed that port when it began retiring (its replacement). No route survives its module, and there is no time
// limit: a provider whose replacement can never be built keeps producing.
//
// The replacement is judged by the ports, not by the provider family: parallel providers of one family serve different
// consumers (fixed seed 222: `iron-ore>…labs~2` fed the parallel smelter while the family's first mine fed the first
// one), so a new mine of the family is not necessarily this one's replacement.
//
// This is the pure decision boundary, like `relocation.ts` and `providers.ts`: `strategy/fuel.ts` owns the state and
// performs the deconstruction, this module only decides. Pure: no Factorio globals (T1: mod/unit/retire.test.ts).

import * as LG from "../planner/logical"

export interface RebuildDemand {
  item: string
  rate: number
  to: string
  toPort: string
  /** This port already receives the retiring provider's output. */
  merge?: boolean
}

export interface Rebuild {
  role: string
  generator: string
  item: string
  need: number
  demands: RebuildDemand[]
}

export const REBUILD_LARGER = "D103 rebuilt larger"

// Same rate tolerance as diffDesign.
export function shouldRebuild(kind: string, built: boolean, expandable: boolean, retiring: boolean, have: number, need: number, maximum: number, failedNeed?: number): boolean {
  const epsilon = 1e-6
  return kind === "module" && built && !expandable && !retiring &&
    need > have + epsilon && maximum > have + epsilon && (failedNeed === undefined || need > failedNeed + epsilon)
}

/** One provider being retired while its replacement is planned and built. */
export interface RetireRecord {
  /** Role being retired (the replacement gets a distinct parallel role). */
  role: string
  /** Graph node id of the retiring provider. */
  node: string
  /** Tick it began retiring. */
  since: number
  /** Why it is retiring (for telemetry and the log). */
  why: string
  /** Built providers that already fed one of its consumer ports when it began retiring (`role@port`): none replaces it. */
  had: string[]
  /** B259: it retires because its ore runs out (D55, D67), not to make way for a better provider (D54). */
  depleting?: boolean
  /** P68 (b): it retired because its output was about to fall short, with ore still left (see `mineShortIn`). */
  early?: boolean
  /** B574: it was logged that nothing covers what it still makes. */
  kept?: boolean
  /** B543: the most it was measured making since it began retiring (items/s). */
  peak?: number
  rebuild?: Rebuild
}

/** One belt feed between two graph nodes, as the retirement decision sees it. */
export interface RetireFeed {
  /** The providing node's role. */
  role: string
  /** The consumer port it feeds (`module.port`). */
  port: string
  /** The provider is built (not still being constructed). */
  built: boolean
  /** What the belt is planned to carry (items/s). */
  rate?: number
}

function portsOf(feeds: RetireFeed[], role: string): string[] {
  const out: string[] = []
  for (const f of feeds) if (f.role === role && out.indexOf(f.port) < 0) out.push(f.port)
  return out
}

/** Marks `role` as retiring. Returns false when it already is (the first reason and tick are kept). */
export function beginRetire(records: Record<string, RetireRecord>, role: string, node: string, tick: number, why: string, feeds: RetireFeed[], depleting = false): boolean {
  if (records[role] !== undefined) return false
  const ports = portsOf(feeds, role)
  const had: string[] = []
  for (const f of feeds) if (f.built && f.role !== role && ports.indexOf(f.port) >= 0) had.push(`${f.role}@${f.port}`)
  records[role] = { role, node, since: tick, why, had, depleting: depleting || undefined }
  return true
}

/**
 * The provider that replaced `r` on its first consumer port, once every port it feeds is fed by a built provider that
 * did not feed that port when it began retiring; `""` when it feeds nothing (ports in `noMerge` do not count: B259);
 * undefined while any port waits.
 */
export function replacement(r: RetireRecord, feeds: RetireFeed[], noMerge?: Record<string, boolean>): string | undefined {
  // B259 (proposed, bench19b seed 44444): a port that takes no merge (B71) cannot get a replacement feed while this
  // provider's belt still holds it: the design plans that feed only once the provider is gone. Waiting for it kept a
  // dying mine as the port's only supply until its drills ran dry (a copper smelter starved for over an hour). Such a port
  // of a depleting provider holds it no longer; `takeOver` keeps it until other mines can make what it still makes.
  // A provider retired for a better one (D54) still has ore and keeps producing.
  // B486 (ll73 seed 6752307): an open port holds it only until that port has its new feed. That feed may merge into this
  // provider's belt, but the relocation hands the belt over to it (B289). One open port, fed again since 6.2 h, held a
  // mine with 90% of its drills dry until 14 h, the only supply of three sealed smelters.
  const ports = portsOf(feeds, r.role)
  if (ports.length === 0) return ""
  let first: string | undefined
  let sealed = false
  for (const port of ports) {
    if (r.depleting === true && noMerge?.[port] === true) {
      sealed = true
      continue
    }
    let by: string | undefined
    for (const f of feeds) if (f.built && f.port === port && f.role !== r.role && (r.rebuild === undefined || f.role === r.rebuild.role) && r.had.indexOf(`${f.role}@${port}`) < 0) by = by ?? f.role
    if (by === undefined) return undefined
    first = first ?? by
  }
  return sealed ? "" : first
}

/** What a replacement took over of a retired mine's output at one consumer port. */
export interface Takeover {
  /** The mine that took it over. */
  role: string
  port: string
  /** Items/s. */
  share: number
}

/**
 * B574 (user, in-session 2026-12-27: "12 go ahead"): the one rule for a mine that is being replaced. It stays until free
 * capacity elsewhere covers what it still makes (`made`, items/s), port by port. Before there were three: P92 for ports with a
 * new feed (three mines making 12 ore/s had gone for one that could make 4, B484), B489 for a mine with some ports that take
 * one feed only, and none where all its ports do (B259: one went making 7.5/s).
 * A port gets its share from the built mines newly connected to it. One in `noMerge` can be connected only once this mine is
 * gone: for it, any mine in `spare.free` counts, and its proven growth (`spare.growth`), which nothing would start before.
 * `spare.free` is what each mine can make less what is booked of it, this mine's own ports not counted; `taken` what was taken
 * over before, which counts until the new belt is in the bookings. Undefined while it is not covered.
 */
export function takeOver(r: RetireRecord, feeds: RetireFeed[], made: number, spare: { free: Record<string, number>; growth: Record<string, number> }, taken: Takeover[], noMerge?: Record<string, boolean>): Takeover[] | undefined {
  const ports = portsOf(feeds, r.role)
  const left: Record<string, number> = {}
  const roles: string[] = []
  for (const [role] of pairs(spare.free)) roles.push(role as string)
  roles.sort()
  for (const role of roles) left[role] = spare.free[role]
  for (const t of taken) {
    // What its belt there is planned to carry is in the bookings, unless that port is one of this mine's.
    let booked = 0
    if (ports.indexOf(t.port) < 0) for (const f of feeds) if (f.role === t.role && f.port === t.port) booked += f.rate ?? t.share
    if (left[t.role] !== undefined) left[t.role] -= math.max(0, t.share - booked)
  }
  let planned = 0
  for (const f of feeds) if (f.role === r.role) planned += f.rate ?? 0
  const out: Takeover[] = []
  for (const port of ports) {
    let rate = 0
    for (const f of feeds) if (f.role === r.role && f.port === port) rate += f.rate ?? 0
    let need = made * (planned > 0 ? rate / planned : 1 / ports.length)
    const from: string[] = []
    for (const f of feeds) if (f.built && f.role !== r.role && f.port === port && r.had.indexOf(`${f.role}@${port}`) < 0 && from.indexOf(f.role) < 0) from.push(f.role)
    if (noMerge?.[port] === true) for (const role of roles) if (role !== r.role && from.indexOf(role) < 0) from.push(role)
    // What stands first, then what can be added.
    for (const grown of noMerge?.[port] === true ? [false, true] : [false]) for (const role of from) {
      const share = math.min(need, math.max(0, (left[role] ?? 0) + (grown ? spare.growth[role] ?? 0 : 0)))
      if (share <= 0) continue
      out.push({ role, port, share })
      left[role] -= share
      need -= share
    }
    if (need > 1e-6) return undefined
  }
  return out
}

/** Whether the port of `t` got its belt from other mines that stay: the one that was to take it over no longer owes it. */
export function takenByOther(t: Takeover, feeds: RetireFeed[], retiring: Record<string, unknown>): boolean {
  const stay = feeds.filter((f) => f.port === t.port && retiring[f.role] === undefined)
  return stay.length > 0 && !stay.some((f) => f.role === t.role)
}

/**
 * B543: what a retiring mine can still be counted on for: the most it made since it began retiring (`peak`), but no more
 * than its drills with ore can make. One reading is not enough: `c2rand` seed 7718665 kept a mine making 3.5/s, whose belt
 * then stood still while its 1/s replacement was joined to it; six minutes later it read as making next to nothing and went.
 */
export function stillMakes(peak: number, capacity: number, dryShare: number): number {
  return math.min(peak, capacity * math.max(0, 1 - dryShare))
}

/** Whether the provider goes now: its drills ran dry, or its replacement feeds every consumer port it fed. */
export function shouldRetire(r: RetireRecord, dry: boolean, feeds: RetireFeed[]): boolean {
  return (r.rebuild === undefined && dry) || replacement(r, feeds) !== undefined
}

/** Drops records whose role is no longer in the graph; returns the dropped roles (sorted). */
export function pruneRetiring(records: Record<string, RetireRecord>, roles: string[]): string[] {
  const dropped: string[] = []
  for (const [role] of pairs(records)) if (roles.indexOf(role as string) < 0) dropped.push(role as string)
  dropped.sort()
  for (const role of dropped) delete records[role]
  return dropped
}

/**
 * B391 (fx7 seed 222, n115): the ore a mine drains from its patch per second. Its consumers take at most `planned` items/s
 * (its belts' planned rate), which costs `planned / (1 + productivity)` ore/s, since mining productivity adds output
 * without depleting the patch; its drills mine at most `drillRates` ore/s (one entry per drill still on ore,
 * `mining_speed / mining_time`). The D67 lead read the planned rate alone (14.66/s on a 7-drill mine making 3.5/s), so it
 * saw a quarter of the minutes left and retired the mine early. A mine with no planned rate drains at its drills' rate;
 * one with no drill on ore read keeps the planned drain (every drill dry is handled apart, D55).
 */
export function mineDrainRate(planned: number, drillRates: number[], productivity = 0): number {
  let drills = 0
  for (const r of drillRates) drills += r
  const consumed = planned > 0 ? planned / (1 + math.max(0, productivity)) : 0
  if (consumed <= 0) return drills
  return drillRates.length > 0 ? math.min(consumed, drills) : consumed
}

/** One mining drill for `mineShortIn`: the ore it can still reach (a tile shared between drills is split) and its ore/s. */
export interface DrillOre {
  ore: number
  rate: number
}

/**
 * P68 (b) (user, in-session 2026-12-21: "mine change is ok"): seconds until a mine's output falls short of what its
 * consumers need. Its drills run dry one by one, so the output drops long before the last ore is gone: in fx10/rx10 the
 * total-ore lead (D67) started 11 replacements while 58 mines were replaced only once worked out, a median 110
 * game-min after their first drills ran dry (seed 11's copper mine: 245 min, its circuits starving).
 *
 * `need`: items/s its consumers are planned to take, counted up to what the whole mine makes. Short means below
 * `1 - slack` of that. While the drills together make more than is needed they take turns, so each lasts longer.
 */
export function mineShortIn(drills: DrillOre[], need: number, productivity: number, slack: number): number {
  const gain = 1 + math.max(0, productivity)
  let alive = 0
  for (const d of drills) alive += d.rate
  const wanted = math.min(need, alive * gain)
  if (wanted <= 0) return math.huge
  const order = drills.filter((d) => d.rate > 0)
  order.sort((a, b) => a.ore / a.rate - b.ore / b.rate)
  let t = 0
  let life = 0
  for (const d of order) {
    const out = alive * gain
    if (out < wanted * (1 - slack) - 1e-9) return t
    const next = d.ore / d.rate
    t += (next - life) / math.min(1, wanted / out)
    life = next
    alive -= d.rate
  }
  return t
}

/** B511: mines that together can bring less than this share of what the ports need do not inherit a belt to them. */
export const HEIR_MIN_SHARE = 0.5

/**
 * B511 (`ch10fix` seed 98765, 5.8 and 6.98 h; user, in-session 2026-12-24: "seems like a bug with how it's being
 * assigned"): the belt of a retired copper mine to a smelter of 7.5/s, whose port takes no merge, passed to a mine of 1/s,
 * and later to another. The port counted as fed, so the new mine of 8/s got no way in for 2.3 h. Whether producers
 * `heirs` together have too little to spare for `ports` once module `gone` is away: what they make, less what their edges
 * to elsewhere are planned to draw, against what the ports need. An unknown item or need is not too small.
 */
export function smallHeirs(g: LG.LogicalGraph, gone: string, heirs: string[], ports: { module: string; port: string }[]): boolean {
  const isPort: Record<string, boolean> = {}
  for (const p of ports) isPort[`${p.module}.${p.port}`] = true
  let item: string | undefined
  for (const id of g.edgeOrder) {
    const e = g.edges[id]
    if (e !== undefined && e.from === gone && isPort[`${e.to}.${e.toPort}`] === true) item = item ?? e.item
  }
  if (item === undefined) return false
  let need = 0
  // A consumer's need is the whole module's, however many of its ports the belt ends at.
  const counted: Record<string, boolean> = {}
  for (const p of ports) {
    const n = g.nodes[p.module]
    if (n === undefined) return false
    if (counted[p.module] !== true) need += LG.rateIn(n.capacity.inputs, item)
    counted[p.module] = true
  }
  let room = 0
  for (const h of heirs) {
    const n = g.nodes[h]
    if (n === undefined) return false
    let left = LG.rateIn(n.capacity.outputs, item)
    for (const id of g.edgeOrder) {
      const e = g.edges[id]
      if (e !== undefined && e.from === h && e.item === item && isPort[`${e.to}.${e.toPort}`] !== true) left -= e.plannedRate
    }
    room += math.max(0, left)
  }
  return need > 0 && room < HEIR_MIN_SHARE * need
}
