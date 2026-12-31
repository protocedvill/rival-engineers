// The reconciler (SPEC §5.8, D26): compares measured rates and machine states with the plan, classifies every built
// node of the Factory Graph (ok / starved / backed-up / unpowered / unfuelled), walks to the **root cause** (upstream
// for a starved node, downstream for a backed-up one, to the power or fuel supply otherwise) and proposes **remedies**
// for the root cause, not the symptom. Pure: no Factorio globals (T1: mod/unit/reconcile.test.ts). Measurement
// (strategy/measure.ts) fills `node.measured` and the edges' `measuredRate`/`measuredFull`; the strategy layer
// (strategy/remedies.ts) turns remedies into goals.
//
// Robustness (no oscillation):
// - D49: the reconciler runs from the start (as soon as the factory graph exists); nodes the crew supplies by design
//   (hand-fed labs before their pack is automated) are "expected": neutral, no root cause, no remedy;
// - only built nodes past a warm-up are classified; a node's status changes only after the new raw status held for
//   `confirm` evaluations in a row (hysteresis);
// - a remedy acts on a root cause at most `maxRemedies` times, `cooldownTicks` apart; only confirmed statuses lead to
//   remedies; edges are judged from a fresh flow probe (older than `probeMaxAge`: measure first, act later).

import { crewTakes, edgesFrom, edgesInto, fedAsPlanned, inputCapacity, LogicalEdge, madeEnough, LogicalGraph, LogicalNode, NodeStatus, rateIn, readTooEarly, RootCause, StateShares } from "../planner/logical"

export interface ReconcileParams {
  /** Ticks after a node (and its direct feeders) was built before it is classified. */
  warmupTicks: number
  /** Evaluations a new raw status must hold before the node's status changes. */
  confirm: number
  /**
   * Output below planned × (1 − shortfall) is a deficit (B608: the plan's margin over the goal), in
   * whole items of a reading's window (`madeEnough`).
   */
  shortfall: number
  /** A bad state (no power, no fuel) with at least this share marks the node even without a deficit. */
  badShare: number
  /** Below this active (non-idle) share a node has nothing to judge: ok (idle). Also the least share of a bad state
   * that can explain a deficit. */
  minActive: number
  /** A producer whose working share is at least this runs flat out (undersized if its consumer still starves). */
  busyShare: number
  /** A producer is undersized only when at least this share of what it makes arrives (else the belt is filling). */
  arrivedShare: number
  /** Ticks of one edge probe (M7c.8: "none reaches" needs `LOST_MIN_ITEMS` owed to the belt in one probe). */
  probeTicks: number
  /** A belt edge measured at this fraction of its usable capacity is full (undersized for its demand). */
  edgeFull: number
  /** A port tile full in at least this share of probe samples has items piling up. */
  portFull: number
  /** Edge measurements older than this are stale: probe again before judging the edge. */
  probeMaxAge: number
  /** Remedies per root cause, and ticks between two of them. */
  maxRemedies: number
  cooldownTicks: number
  /** B312: a root cause whose remedies are used up gets them back this long after the last one (0 = never). */
  forgetTicks?: number
}

/** D69: one handler per kind (`remedies.ts` `REMEDIES`); `deplete` is a worked-out outpost (expand over its patch, else relocate). */
/** M7c.8: a belt must have been owed this many items in one edge probe before "none reaches" means items are lost. */
export const LOST_MIN_ITEMS = 3

export type RemedyKind = "grow" | "deplete" | "repair" | "upkeep" | "parallel"

export interface Remedy {
  /** Root-cause key: one remedy history per key. */
  key: string
  kind: RemedyKind
  /** grow / deplete / upkeep / parallel: the node; repair: the edge whose physical parts (route, pole lines) are re-placed. */
  node?: string
  edge?: string
  /** B447 (upkeep): the input `node` has no belt for; its fuel when unset. */
  item?: string
  why: string
  /** B102: the node whose trace found this root cause (its recovery ends the episode). */
  for?: string
}

export interface RemedyRecord {
  count: number
  last: number
  kind: RemedyKind
  why: string
  /** B102: the node the remedies were for; once it is ok again the history is dropped. */
  for?: string
}

/** Per-faction reconciler state (persisted with the factory). */
export interface ReconcileState {
  evaluations: number
  /** Raw status waiting for confirmation, per node. */
  pending: Record<string, { status: NodeStatus; count: number }>
  remedies: Record<string, RemedyRecord>
  /** Latest remedies (newest last), for telemetry. */
  log: { tick: number; key: string; kind: RemedyKind; why: string; result?: string }[]
  /** Status changes so far, by new status. */
  changes: Record<string, number>
}

export function newReconcileState(): ReconcileState {
  return { evaluations: 0, pending: {}, remedies: {}, log: [], changes: {} }
}

export interface ReconcileInput {
  tick: number
  params: ReconcileParams
  /** Items that are fuel: an unfuelled node is traced along its fuel edges. */
  isFuel: (this: void, item: string) => boolean
  /** B349: items that are fluids (their edges are pipes: they carry at once and never "fill"). Absent: none. */
  isFluid?: (this: void, item: string) => boolean
  /** B588: whether another input or a foreign item holds the consumer's own belts behind the port of belt edge `e`. */
  clogged?: (this: void, e: LogicalEdge) => boolean
  /**
   * D49: whether the crew supplies `item` to node `n` by design (hand-fed labs before the pack is automated). A node
   * short only of such items is "expected": not reported as a problem and never remedied.
   */
  crewSupplied?: (this: void, n: LogicalNode, item: string) => boolean
  /**
   * B98: whether node `n` is retiring (D76; D67/D55). A depleted outpost whose replacement is under way gets no
   * deplete remedy: the retirement is that remedy.
   */
  retiring?: (this: void, n: LogicalNode) => boolean
  /**
   * B470: whether the current design wants more of node `n`'s item than its capacity (a pending design growth). An edge's
   * planned rate is the one it was laid for, maybe a stage ago.
   */
  designShort?: (this: void, n: LogicalNode) => boolean
}

export interface ReconcileResult {
  remedies: Remedy[]
  /** Edges to probe first (their verdict decides a root cause). */
  probe: string[]
}

/** A producer working at least this share of the time runs flat out (`busyShare`; D94 uses it too). */
export const BUSY_SHARE = 0.85
/** Below this active share a node has nothing to judge; also the least share of a state that explains a deficit (`minActive`). */
export const MIN_ACTIVE = 0.1
/** The share of a module's machines in a bad state (starved, over worked-out ore) that makes it the cause. */
export const BAD_SHARE = 0.5

const MAX_DEPTH = 8
const LOG_KEPT = 30

const EMPTY: StateShares = { working: 0, starved: 0, blocked: 0, unpowered: 0, unfuelled: 0, idle: 1 }

function shares(n: LogicalNode): StateShares {
  return n.measured?.states ?? EMPTY
}

/**
 * B546 (`c2fix` seed 98765, 8.3-10.2 h): whether a producer makes all it can (`busyShare` of its size). A plastic row made
 * its full 0.9/s while 38% of its machines stood idle (it needs only some of its refining), so it read "62% working, below
 * plan" and never grew, with red circuits short of plastic more than half the time.
 */
function atSize(n: LogicalNode, busyShare: number): boolean {
  const item = n.item
  if (item === undefined || n.measured === undefined) return false
  // Short of an input or backed up, it is traced through that (B348, B357).
  if (shares(n).starved + shares(n).blocked > 1 - busyShare) return false
  const size = rateIn(n.capacity.outputs, item)
  return size > 0 && rateIn(n.measured.outputs, item) >= busyShare * size
}

/**
 * Whether a producer runs flat out. B463 (`yf34` seed 46464, 6-10 h): a mine's dry drills are out of it. Copper mine n55
 * had one of its 4 drills over worked-out ore: 75% working never reached `busyShare` and 25% dry never `badShare`, so it
 * read "below plan" with no remedy for hours while its smelter lacked ore 65% of the time. From `badShare` up the mine is
 * worked out (B339) and its own remedy covers it.
 */
export function flatOut(n: LogicalNode, busyShare = BUSY_SHARE, badShare = BAD_SHARE): boolean {
  const dry = n.measured?.missing?.depleted ?? 0
  return shares(n).working >= busyShare * (dry < badShare ? 1 - dry : 1) || atSize(n, busyShare)
}

/**
 * Ticks since the node and its direct feeders were all built; undefined while the node is not built (or being grown).
 * A feeder being grown (e.g. the steam block gaining boilers) keeps running: its consumers stay classified.
 *
 * B130 (seed 11, minutes 100-110): a *new* feeder under construction must not un-classify a consumer that has been
 * running for an hour. n17's fifth copper-ore mine (n34) was still building, so `builtFor` returned undefined every
 * evaluation and the smelter stayed "unknown / warming up" forever: no status, no remedy, while its other four mines
 * backed up behind it. Only built feeders set the age; an unbuilt one is reported by the starved trace as "under
 * construction" instead. A consumer with no built feeder at all still waits (a new module's first feed).
 */
function builtFor(g: LogicalGraph, n: LogicalNode, tick: number): number | undefined {
  if (n.lifecycle !== "built") return undefined
  let since = n.builtTick ?? n.createdTick
  let built = 0
  let unbuilt = false
  for (const e of edgesInto(g, n.id)) {
    if (e.from === undefined) continue
    const p = g.nodes[e.from]
    if (p === undefined || p.builtTick === undefined) {
      unbuilt = true
      continue
    }
    built++
    since = math.max(since, p.builtTick)
  }
  if (unbuilt && built === 0) return undefined
  return tick - since
}

/** The raw status of a node from its last measurement (see the file comment), with a reason. */
export function classify(n: LogicalNode, p: ReconcileParams, beltPlan = 0): { status: NodeStatus; why: string } {
  const m = n.measured
  if (m === undefined || m.states === undefined || (m.machines ?? 0) === 0) return { status: "unknown", why: "not measured" }
  const s = m.states
  const pct = (x: number): string => `${math.floor(x * 100 + 0.5)}%`
  if (n.kind === "power") {
    // B52: the shares are over boilers and engines together, and a boiler without fuel leaves its engines without steam
    // ("starved", like no water): with any boiler unfuelled, the engines it starves count toward the fuel shortage.
    if (s.unfuelled >= p.minActive && s.unfuelled + s.starved >= p.badShare) return { status: "unfuelled", why: `boilers without fuel ${pct(s.unfuelled)}, engines without steam ${pct(s.starved)}` }
    if (s.unfuelled >= p.badShare) return { status: "unfuelled", why: `boilers without fuel ${pct(s.unfuelled)}` }
    if (s.starved >= p.badShare) return { status: "starved", why: `boilers without water ${pct(s.starved)}` }
    return { status: "ok", why: `load ${pct(m.load ?? 0)}` }
  }
  const active = 1 - s.idle
  if (active < p.minActive) return { status: "ok", why: `idle ${pct(s.idle)}` }
  if (s.unpowered >= p.badShare) return { status: "unpowered", why: `no or low power ${pct(s.unpowered)}` }
  if (s.unfuelled >= p.badShare) return { status: "unfuelled", why: `no fuel ${pct(s.unfuelled)}` }
  // Machines starved behind their own inserters without power or fuel: the inserters are the cause.
  const ins = m.inserters
  if (ins !== undefined && s.working < p.busyShare) {
    if (ins.unpowered >= p.badShare) return { status: "unpowered", why: `inserters without power ${pct(ins.unpowered)}` }
    if (ins.unfuelled >= p.badShare) return { status: "unfuelled", why: `inserters without fuel ${pct(ins.unfuelled)}` }
  }
  // Sinks (the mall) run at a fraction of their capacity by design and stop when their chests are full.
  // B329 (D91; b326 seed 44444: the mall starved 55-66% of the time while its one iron smelter ran flat out at 1.4/s,
  // and the crew hand-crafted 26k belts). A machine whose output is full reads as blocked before any missing ingredient,
  // so a starved sink machine has room for more and lacks an input: that is demand. Trace it like any starved node.
  // P136: so does a row that fills the crew's chest and feeds nobody yet.
  const sink = n.kind === "sink" || ((n.crew ?? 0) > 0 && beltPlan <= 0)
  if (sink && s.starved >= p.badShare) return { status: "starved", why: `sink starved ${pct(s.starved)}` }
  if (sink || n.item === undefined) return { status: "ok", why: "sink" }
  // B103 (1264816): a built node keeps the plan it was built with; the belts later planned from it say what it must make
  // now (a shared smelter planned at 0.37/s fed belts planned for 3.4/s, and at 0.63/s it looked fine).
  const planned = math.max(rateIn(n.planned.outputs, n.item), beltPlan + (n.crew ?? 0))
  const out = rateIn(m.outputs, n.item)
  const rate = `${string.format("%.3g", out)}/${string.format("%.3g", planned)}/s`
  if (planned <= 0 || madeEnough(out, planned, 1 - p.shortfall, m.window)) return { status: "ok", why: rate }
  // Below plan: the state that took the most machine time decides.
  let best: NodeStatus = "ok"
  let bestShare = 0
  const cand: [NodeStatus, number][] = [["starved", s.starved], ["backed-up", s.blocked], ["unpowered", s.unpowered], ["unfuelled", s.unfuelled]]
  for (const [st, v] of cand) {
    if (v > bestShare) {
      best = st
      bestShare = v
    }
  }
  // A state below minActive is noise (a machine between two crafts), not a cause.
  if (best === "ok" || bestShare < p.minActive) return { status: "ok", why: `${rate}, below plan while working` }
  return { status: best, why: `${rate}, ${best} ${pct(bestShare)}` }
}

/**
 * D49: a starved node short only of items the crew supplies by design is "expected" (hand-fed labs before automated
 * science). The items it lacks come from measurement; when it can't tell, every planned input counts.
 */
export function expectedShortage(n: LogicalNode, raw: { status: NodeStatus; why: string }, crewSupplied: ReconcileInput["crewSupplied"]): { status: NodeStatus; why: string } {
  if (crewSupplied === undefined || raw.status !== "starved") return raw
  const items: string[] = []
  for (const [k, v] of pairs(n.measured?.missing ?? {})) if ((v as number) > 0) items.push(k as string)
  if (items.length === 0) for (const r of n.planned.inputs) items.push(r.item)
  if (items.length === 0) return raw
  items.sort()
  for (const item of items) if (!crewSupplied(n, item)) return raw
  return { status: "expected", why: `crew-supplied by design: ${items.join(", ")} (${raw.why})` }
}

/** What a belt edge's last flow probe says (see `trace`). */
export type EdgeVerdict = "stale" | "full" | "intake" | "broken" | "sparse"

export function edgeVerdict(e: LogicalEdge, tick: number, p: ReconcileParams): EdgeVerdict {
  if (e.measuredTick === undefined || e.measuredRate === undefined || tick - e.measuredTick > p.probeMaxAge) return "stale"
  // B375: a reading whose window began before the edge's routes were last built measured the old belts (or none).
  // B614: or before items had time to come along them.
  if (readTooEarly(e)) return "stale"
  const full = e.measuredFull ?? { from: 0, to: 0 }
  if (e.capacityRate !== undefined && e.capacityRate > 0 && e.measuredRate >= p.edgeFull * e.capacityRate) return "full"
  // Items wait at the consumer's port: the consumer takes them slower than the belt brings them.
  if (full.to >= p.portFull) return "intake"
  // Items pile up at the producer but don't arrive: the belt between is broken or blocked.
  if (full.from >= p.portFull) return "broken"
  return "sparse"
}

interface TraceCtx {
  g: LogicalGraph
  input: ReconcileInput
  remedies: Remedy[]
  probe: string[]
  seen: Record<string, boolean>
  /** The node being traced (B102: remedies remember it). */
  origin?: string
}

function remedy(t: TraceCtx, r: Remedy): void {
  for (const x of t.remedies) if (x.key === r.key) return
  r.for = t.origin
  t.remedies.push(r)
}

function wantProbe(t: TraceCtx, e: LogicalEdge): RootCause {
  if (t.probe.indexOf(e.id) < 0) t.probe.push(e.id)
  return { kind: "measuring", id: e.id, what: "probe", why: `measuring ${e.role}` }
}

/**
 * B131 (seed 11, minute 60): an edge probe taken while its producer or consumer was still warming up says nothing about
 * the belt after the node starts. n22's iron tap was probed at 0/s just before the smelter began producing; the repair
 * then ran on that pre-warm-up sample and found nothing. A verdict is only usable when it is newer than both ends'
 * last status change; otherwise probe again.
 */
function staleForStatus(e: LogicalEdge, a: LogicalNode, b: LogicalNode): boolean {
  const t = e.measuredTick
  if (t === undefined) return true
  return (a.statusTick ?? 0) > t || (b.statusTick ?? 0) > t
}

function label(n: LogicalNode): string {
  return `${n.id} (${n.role})`
}

/**
 * B99: the node whose machines make `n`'s output: a node folded into a shared whole-patch mine (`alias`, D52/B78) has
 * none of its own and is never measured; that mine's status and output are its own.
 */
function physicalNode(g: LogicalGraph, n: LogicalNode): LogicalNode {
  return n.alias !== undefined ? (g.nodes[n.alias] ?? n) : n
}

/** The belts `prod`'s machines feed: its own and those of the nodes folded into it. */
function beltsFrom(g: LogicalGraph, prod: LogicalNode): LogicalEdge[] {
  const out = edgesFrom(g, prod.id)
  for (const id of g.nodeOrder) if (g.nodes[id].alias === prod.id) for (const e of edgesFrom(g, id)) out.push(e)
  return out
}

/** Whether any belt from `prod` carrying `item` is already at capacity (the group remedy owns that case). */
function anyFull(g: LogicalGraph, prod: LogicalNode, item: string, tick: number, p: ReconcileParams): boolean {
  for (const o of beltsFrom(g, prod)) {
    if (o.kind !== "belt" || o.item !== item || o.from === undefined) continue
    if (edgeVerdict(o, tick, p) === "full") return true
  }
  return false
}

/**
 * B133 (seed 11, minute 210): a feed whose producer is backed up (or whose belt is broken) is a physical blockage.
 * It must be handled before another feed's "producer is undersized" cause: n22's iron arrived through four merged
 * feeds, the first one blamed n15 (already flat out and unable to grow) and returned, so the three backed-up smelters
 * feeding the same port were never repaired and n25's plates stayed at its port.
 */
function brokenFeed(t: TraceCtx, n: LogicalNode, item: string, e: LogicalEdge, prod: LogicalNode, depth: number): RootCause {
  const p = t.input.params
  // B127: a producer blocked only inside itself (its cable assemblers full while its circuit assemblers starve for
  // iron) with nothing piling up at its port: its missing inputs are the cause, not this belt.
  if (edgeVerdict(e, t.input.tick, p) !== "broken" && depth < MAX_DEPTH && shares(prod).starved >= p.minActive) {
    const lacking: string[] = []
    for (const [k, x] of pairs(prod.measured?.missing ?? {})) if ((x as number) > 0 && k !== "depleted") lacking.push(k as string)
    if (lacking.length > 0) {
      lacking.sort()
      return traceInputs(t, prod, lacking, depth + 1)
    }
  }
  remedy(t, { key: `repair:${e.id}`, kind: "repair", edge: e.id, why: `${item} piles up at ${label(prod)} but ${fmt(e.measuredRate)}/s reach ${label(n)}` })
  return { kind: "edge", id: e.id, what: "broken", why: `${e.role}: items pile up at the producer and don't arrive (${fmt(e.measuredRate)}/s)` }
}

/** Whether only its feeds say what `n` needs: labs, a sink (the mall), or a row that fills the crew's chest and no belt. */
function fedByPlan(t: TraceCtx, n: LogicalNode): boolean {
  return n.kind === "labs" || n.kind === "sink" || ((n.crew ?? 0) > 0 && !beltsFrom(t.g, n).some((e) => e.kind === "belt" && e.item === n.item))
}

/** What the plan asks of `prod`'s belts of `item` and crew chest, against what it can make (for the log). */
function bookedOf(t: TraceCtx, prod: LogicalNode, item: string): string {
  let booked = prod.item === item ? crewTakes(prod) : 0
  for (const o of beltsFrom(t.g, prod)) if (o.item === item) booked += o.plannedRate
  return `planned for ${fmt(booked)} of the ${fmt(rateIn(prod.capacity.outputs, item))}/s it can make`
}

/** B470: a built producer that runs flat out while the current design wants more of it than its capacity. */
function undersized(t: TraceCtx, prod: LogicalNode): boolean {
  return prod.lifecycle === "built" && flatOut(prod, t.input.params.busyShare, t.input.params.badShare) && t.input.designShort?.(prod) === true && t.input.retiring?.(prod) !== true
}

/** A starved (or unfuelled) node: which of its inputs is short, and why. */
function traceInputs(t: TraceCtx, n: LogicalNode, items: string[], depth: number): RootCause {
  const p = t.input.params
  // B87: an item no edge carries (crew-supplied, or an intermediate made inside the module, like a red line's gears) is
  // the cause only when no belt input explains the shortage: trace the belt inputs first.
  let external: RootCause | undefined
  // B105 (1264816): a feed that is only filling or below plan (nothing to act on) does not end the search: another feed
  // of the item may be broken or undersized. It is the answer only when no feed has more to say.
  let passive: RootCause | undefined
  for (const item of items) {
    let partlyDry: ((this: void) => RootCause) | undefined
    // B357 (b355f11 seed 11, 12-14 h): `depleted` is the share of a mine's drills over worked-out ore, not an item. A
    // partly worked-out mine reached through `heldBack` (B348) was searched for a producer of "depleted" and the trace
    // ended at "n34 lacks depleted, which no graph node produces": the steel and engine rows starved with no remedy.
    // A share below `badShare` is not the cause (B339: a few dry drills); the caller then looks at its other feeds (B346).
    if (item === "depleted") {
      if ((n.measured?.missing?.depleted ?? 0) >= p.badShare && (passive === undefined || passive.what !== "depleted")) passive = depleted(t, n)
      continue
    }
    const edges = edgesInto(t.g, n.id).filter((e) => e.kind === "belt" && e.item === item)
    // B367 (`b366pair` seed 3333, 3-16 h): labs take every pack that arrives, so they read "starved" of red and green
    // while blue holds them back. The trace then found each red/green row "flat out" and grew it (B331): upgrades and
    // parallel rows to 2-3x the stage target. Fed what its feeds were planned for, an elastic consumer is not short.
    // B470: unless a feed runs flat out below what the current design wants of it: then the old plan is the smaller one.
    const outgrown = edges.some((e) => e.from !== undefined && t.g.nodes[e.from] !== undefined && undersized(t, physicalNode(t.g, t.g.nodes[e.from])))
    // P144: the same for every consumer that no planned output judges (`fedByPlan`), now that a belt's plan is the current
    // one. B608 review: not for a row below its own plan, which is short of something whatever a 10 s belt reading says.
    if (!outgrown && t.origin === n.id && fedByPlan(t, n) && fedAsPlanned(t.g, n, item, (e) => edgeVerdict(e, t.input.tick, p) !== "stale", 1 - p.shortfall, p.probeTicks)) {
      passive ??= { kind: "node", id: n.id, what: "fed", why: `${label(n)} gets the ${item} its feeds were planned for (it could use more)` }
      continue
    }
    if (edges.length === 0) {
      // B447 (`sf25` seed 46464, 10.5 h to the end): copper smelter n57 lost its ore belt with its worked-out mine and the
      // design ran another smelter instead, while circuit rows still waited on n57's belts. When another module's trace
      // ends here, the design is asked for the belt (as for fuel, B443). B563: any built module, for any input it takes
      // from outside (its `capacity` lists those; an intermediate made inside is not among them), by belt or pipe, unless
      // the crew brings it by design (D49). What a burner runs on is B443's; measured as missing it is an ingredient
      // (plastic's coal), which a machine out of fuel never reports.
      if (t.origin !== n.id && n.lifecycle === "built" && inputCapacity(n, item) !== undefined && (!t.input.isFuel(item) || (n.measured?.missing?.[item] ?? 0) > 0) && t.input.crewSupplied?.(n, item) !== true) {
        remedy(t, { key: `feed:${n.id}:${item}`, kind: "upkeep", node: n.id, item, why: `${label(n)} has no ${item} feed` })
      }
      external = external ?? { kind: "external", what: "no producer", why: `${label(n)} lacks ${item}, which no graph node produces (crew-supplied)` }
      continue
    }
    // B140 (seed 11 n22/n167; random seeds): several feeds merge into one consumer port. The edge probe samples that
    // port, so every feed reports the same total arrivals and a backed-up feed is "repaired" while `checkBuild` finds
    // nothing missing. Treat the port as a group: if the total is below the feeds' plan while a producer is backed up,
    // reroute the merge tree once.
    if (edges.length > 1) {
      // Group by the consumer port: two feeds of the same item into different ports are not a shared-port problem.
      const byPort: Record<string, LogicalEdge[]> = {}
      for (const e of edges) {
        const k = e.toPort ?? ""
        byPort[k] ??= []
        byPort[k].push(e)
      }
      let group: LogicalEdge[] = []
      for (const [, g] of pairs(byPort)) if (g.length > group.length) group = g
      if (group.length > 1) {
        let stale = false
        let measured = 0
        let planned = 0
        let backed = false
        // B361 (`d98r44` seed 44444, 21-23 h): the oil complex n139's crude port read "0/s arrives" (a fluid edge's rate
        // is what the consumer used) with its pipes full; the rule rerouted the merge tree again and again. A feed whose
        // consumer end is full ("intake") delivers: the consumer is the limit, as for a single feed.
        let intake = false
        for (const e of group) {
          if (e.from === undefined) continue
          const own = t.g.nodes[e.from]
          if (own === undefined) continue
          const prod = physicalNode(t.g, own)
          if (prod.lifecycle !== "built") continue
          if (edgeVerdict(e, t.input.tick, p) === "stale" || staleForStatus(e, prod, n)) {
            stale = true
            break
          }
          if (edgeVerdict(e, t.input.tick, p) === "intake") intake = true
          planned += e.plannedRate
          // B608 review: each reading is the feed's share of the port's flow since B186 (`portShare`): they add up. The
          // largest was compared with the plan of all: up to 27 of 248 such reroutes (25 games) were of a port fed in full.
          measured += e.measuredRate ?? 0
          if (prod.status === "backed-up") backed = true
        }
        const enough = t.input.isFluid?.(item) === true ? measured >= planned * (1 - p.shortfall) : madeEnough(measured, planned, 1 - p.shortfall, p.probeTicks)
        if (!stale && !intake && backed && planned > 0 && !enough) {
          remedy(t, { key: `shared:${n.id}:${item}`, kind: "repair", edge: group[0].id, why: `${label(n)}'s ${item} port has ${group.length} feeds: ${fmt(measured)}/s arrives of ${fmt(planned)}/s planned while a producer is backed up` })
          return { kind: "edge", id: group[0].id, what: "shared-port", why: `${label(n)}'s ${item} port is fed by ${group.length} merged belts and receives ${fmt(measured)}/s of ${fmt(planned)}/s planned` }
        }
      }
    }
    // B133: physical blockages first, across every feed of the item, before any "undersized producer" cause.
    for (const e of edges) {
      if (e.from === undefined) continue
      const own = t.g.nodes[e.from]
      if (own === undefined) continue
      const prod = physicalNode(t.g, own)
      if (prod.lifecycle !== "built") continue
      const v = edgeVerdict(e, t.input.tick, p)
      if (v === "stale" || staleForStatus(e, prod, n)) return wantProbe(t, e)
      if (v === "broken" || (v === "sparse" && prod.status === "backed-up")) return brokenFeed(t, n, item, e, prod, depth)
    }
    for (const e of edges) {
      if (e.from === undefined) return { kind: "external", what: "no producer", why: `${label(n)} lacks ${item}, supplied from outside the graph` }
      const own = t.g.nodes[e.from]
      if (own === undefined) continue
      const prod = physicalNode(t.g, own)
      if (prod.lifecycle !== "built") return { kind: "building", id: prod.id, what: "under construction", why: `${item} comes from ${label(prod)}, still being built` }
      const v = edgeVerdict(e, t.input.tick, p)
      if (v === "stale" || staleForStatus(e, prod, n)) return wantProbe(t, e)
      // B390 (fx7 seed 11, 11-13 h): an offshore pump has no machine status and no output counter, so it is never measured
      // and nothing above or below judges its pipe (`made` is 0). Its water is endless: with nothing arriving at a starved
      // consumer whose port is not full, the pipe is the only suspect. DeepSeek review: only a producer still unmeasured a
      // probe age after it was built (not one awaiting its first sample), and only on a real reading of the edge.
      const unreadable = prod.measured === undefined && t.input.tick - (prod.builtTick ?? t.input.tick) > p.probeMaxAge
      if (t.input.isFluid?.(item) === true && unreadable && e.measuredRate !== undefined && e.measuredRate <= 0 && (e.measuredFull?.to ?? 0) < p.portFull) {
        remedy(t, { key: `repair:${e.id}`, kind: "repair", edge: e.id, why: `nothing of ${item} reaches ${label(n)} from ${label(prod)} (a source the meter cannot read): a pipe broken?` })
        return { kind: "edge", id: e.id, what: "broken", why: `${e.role}: no ${item} arrives from ${label(prod)}` }
      }
      if (v === "full" && t.input.isFluid?.(item) !== true) {
        const why = `${e.role} carries ${fmt(e.measuredRate)}/s, its belt's capacity (${fmt(e.capacityRate)}/s): undersized for ${fmt(e.plannedRate)}/s planned`
        // B60 group remedy: a shared trunk is undersized as a group. Growing one producer would not widen the belt it
        // shares, so the group gets a parallel provider instead (the design keeps this one at its real capacity and
        // assigns the residual consumers to a parallel role with merge side-loads). A point-to-point belt is a
        // single-route sizing decision, which the planner's overflow choice owns; the reconciler stays out of it.
        let shared = 0
        for (const o of beltsFrom(t.g, prod)) if (o.kind === "belt" && o.item === item) shared++
        if (shared > 1) remedy(t, { key: `parallel:${prod.id}`, kind: "parallel", node: prod.id, why })
        return { kind: "edge", id: e.id, what: "at-capacity", why }
      }
      if (v === "intake") {
        // B124 (seed 11, min 610-770): the starved consumer's port is full and nothing goes in: not a slow intake but a
        // stopped one. A foreign item stranded on its lane (iron ore on a smelter's coal lane, plates on an ore belt)
        // holds the lane for good. The repair empties the belts that hold one.
        // B128 (same run): a trickle is not a stop. The blue line's lab port was full while 0.1/s went in (the labs used
        // packs faster than the provider made them); `LOST_MIN_ITEMS` over a probe called that "stopped" and spent an
        // unclog repair that found nothing, again and again. Only zero arrivals means the lane is held.
        // B588 (`rand20` seed 2229258, min 440-808): or the belts show it. Coal held both lanes of eight belts of a copper
        // smelter; the furnaces before them still took 1.85/s, a trickle, and the other two thirds starved for six hours.
        if ((e.measuredRate ?? 0) <= 0 || t.input.clogged?.(e) === true) {
          // Its own key: a different fault from a missing piece, so earlier "nothing missing" repairs of the edge (which
          // used up its budget in the seed 11 save) do not stop it.
          remedy(t, { key: `unclog:${e.id}`, kind: "repair", edge: e.id, why: `${item} waits at ${label(n)}'s port but ${fmt(e.measuredRate)}/s go in while it starves: a lane held by a foreign item?` })
          return { kind: "edge", id: e.id, what: "stopped", why: `${item} waits at ${label(n)}'s port and ${fmt(e.measuredRate)}/s go in: its lane is held` }
        }
        return { kind: "node", id: n.id, what: "intake-limited", why: `${item} waits at ${label(n)}'s port (${fmt(e.measuredRate)}/s arrive): the module takes it slower than planned` }
      }
      if (v === "broken" || (v === "sparse" && prod.status === "backed-up")) return brokenFeed(t, n, item, e, prod, depth)
      // The belt is sparse at both ends: the producer doesn't make enough.
      // B346: a producer starved because its ore ran out is the fallback cause (see below): another feed may say more.
      // B541 (`c1rand117` seed 3891760, 9.2-12.7 h): below `badShare` too when dry drills are what it lacks most. Retiring
      // mine n49 had 33-40% dry drills; the trace ended at it and never reached the 1/s mine beside it, flat out for 16/s.
      // P144: with current plans a mine short of a few drills reads starved too. It is not worked out: it is judged like any
      // producer below (a broken belt, or its other drills flat out: `partlyDry`).
      const dry = prod.measured?.missing?.depleted ?? 0
      const fewDry = prod.status === "starved" && dry < p.badShare && missingItems(t, prod)[0] === "depleted" && t.input.retiring?.(prod) !== true
      if (!fewDry && prod.status === "starved" && (dry >= p.badShare || missingItems(t, prod)[0] === "depleted")) {
        const dep = depleted(t, prod)
        if (passive === undefined || passive.what !== "depleted") passive = dep
        continue
      }
      if (prod.status === "unpowered") {
        const spiral = powerSpiral(t, item, prod)
        if (spiral !== undefined) return spiral
      }
      if (!fewDry && (prod.status === "starved" || prod.status === "unfuelled" || prod.status === "unpowered")) return trace(t, prod, depth + 1)
      // B348 (b346r seed 3333, 11-13 h): a producer neither flat out nor starved enough to be called starved, but whose
      // machines spend part of the time short of an input, is held back by that input. The blue chain's circuit block
      // (77% working, 23% short of iron plate) and its smelter (likewise) read "below plan" with no remedy for 2 game-h
      // while the chemical-science row starved: their belts brought more than their stale plans, so nothing looked
      // short. b348r44 seed 44444 (16-17 h): the same for "filling" — the advanced-circuit block's circuit belt got 0.4
      // of 0.72/s from a circuit block 47% short of copper, read "the belt is filling" for hours. Trace the producer's
      // own missing inputs first; an answer with something to act on wins.
      const heldBack = (): RootCause | undefined => {
        if (shares(prod).starved < p.minActive || t.seen[prod.id]) return undefined
        t.seen[prod.id] = true
        const sub = traceInputs(t, prod, missingItems(t, prod), depth + 1)
        return sub.what !== "unknown" && sub.what !== "below plan" && sub.what !== "filling" ? sub : undefined
      }
      // One more unit of a producer that runs flat out.
      const askGrowth = (): void => {
        // Unless one of this producer's belts is already full: then the group remedy below covers it, and growing the
        // producer would not widen a belt that is at capacity.
        // B349: a pipe is never "full" at a belt's capacity (a pipe carries ~1000/s): only belts can be the group's limit.
        if (t.input.isFluid?.(item) === true || !anyFull(t.g, prod, item, t.input.tick, p)) remedy(t, { key: `grow:${prod.id}`, kind: "grow", node: prod.id, why: `${label(prod)} runs flat out (${fmt(rateIn(prod.measured?.outputs ?? [], prod.item ?? ""))}/s) and ${label(n)} still lacks ${item}; ${bookedOf(t, prod, item)}` })
      }
      // B445 (`mr23` seed 8646103, 9.8 h to the end): steel smelter n57 ran flat out at 1/s with belts planned for 2.09/s;
      // its other consumers took it all, the engine row at the end of the line got 0-0.2/s, and the trace called that a
      // broken belt ("nothing missing") or a filling one, so it never grew. A flat-out producer whose belts are planned
      // for more than it can make is undersized whatever one belt brings.
      let booked = prod.item === item ? crewTakes(prod) : 0
      for (const o of beltsFrom(t.g, prod)) if (o.item === item) booked += o.plannedRate
      // B470 (`bf42` seed 3333, 6-16 h): so is one the current design wants more of. The blue rows made 0.07-0.17/s flat out
      // for belts planned in the stage before (0.18/s in all, 0.5 wanted); a 10 s probe of such a belt often sees no pack,
      // the trace said "filling" (or the labs "fed") and neither row grew in ten game-hours.
      const oversold = undersized(t, prod) || (flatOut(prod, p.busyShare, p.badShare) && booked > rateIn(prod.capacity.outputs, item) + 1e-6)
      // The producer makes more than arrives: the belt between is still filling (or losing items). Wait.
      const made = rateIn(prod.measured?.outputs ?? [], item)
      // B96 (sweep 3e1c4d7 seed 1264816): a shared producer's other belts of this item carry the rest of its output;
      // only what they leave is this belt's to bring (0.3/s of 0.633 reached one of three consumers: "filling" for 300
      // game-min, no remedy).
      let others = 0
      // B358 (b357f11 seed 11, 14 h): a built consumer's belt with no current reading (B351 drops old ones) is not 0/s.
      // Counted as 0, a coal mine's whole 1/s looked owed to one of its four belts, and that belt was "repaired" again
      // and again ("nothing missing"). Where the output goes is unknown until those belts are read: probe them first.
      let unread: LogicalEdge | undefined
      for (const o of beltsFrom(t.g, prod)) {
        if (o.id === e.id || o.kind !== "belt" || o.item !== item) continue
        if (o.measuredRate === undefined || edgeVerdict(o, t.input.tick, p) === "stale") {
          if (unread === undefined && t.g.nodes[o.to]?.lifecycle === "built") unread = o
          continue
        }
        others += o.measuredRate
      }
      const forThis = math.max(0, made - others)
      // D51 (user, 2026-11-26, option c): the producer's own buffer chest takes its product ahead of every consumer until
      // it is full (advprobe seed 44444: an advanced-circuit block's buffer took all 154 circuits it made, and three
      // repairs re-laid the intact belt). While it takes in items, the belt is filling: wait, as for any filling belt.
      const buffered = prod.measured?.bufferIn ?? 0
      // Only when the buffer accounts for what does not arrive: a trickle into it must not hide a broken route.
      if (buffered > 0 && (e.measuredRate ?? 0) < p.arrivedShare * forThis && buffered + (e.measuredRate ?? 0) >= p.arrivedShare * forThis) {
        const held = heldBack()
        if (held !== undefined) return held
        passive ??= { kind: "edge", id: e.id, what: "filling", why: `${label(prod)}'s buffer chest takes ${fmt(buffered)}/s of the ${fmt(made)}/s of ${item} it makes while it fills: ${fmt(e.measuredRate)}/s arrive` }
        continue
      }
      // B69 (soak vps-d66 seed 5387208): nothing at all arrives at a warmed-up starved consumer while the producer makes
      // the item. A filling belt brings some; this route lost a piece (its splitter tap was never built, 150 game-min).
      // M7c.8 (fixes-360 seed 11, labs#2 iron plates): a tap that gets 0.03-0.5/s for this belt shows no item in some
      // 10 s probes; each zero re-laid an intact route ("nothing missing"). It must have been owed a few items.
      if (made > 0 && e.measuredRate === 0 && forThis * (p.probeTicks / 60) >= LOST_MIN_ITEMS) {
        if (unread !== undefined) return wantProbe(t, unread)
        remedy(t, { key: `repair:${e.id}`, kind: "repair", edge: e.id, why: `${label(prod)} makes ${fmt(made)}/s of ${item} but none reaches ${label(n)}` })
        if (oversold) askGrowth()
        return { kind: "edge", id: e.id, what: "broken", why: `${e.role}: nothing arrives while ${label(prod)} makes ${fmt(made)}/s` }
      }
      // B349 (b349r seed 3333, 14-16 h): a pipe does not fill over minutes. A flat-out pumpjack field made 42/s while
      // an oil complex drew 20/s of the 0.34/s planned for it and the two plastic chains got 8.3 of their 12-14/s; the
      // trace called their pipes "filling" for game-hours and blue science stayed at 15/min. A fluid edge skips the
      // wait: the checks below find a broken pipe, a dry well field, or a flat-out producer to grow.
      if (!oversold && forThis > 0 && (e.measuredRate ?? 0) < p.arrivedShare * forThis && t.input.isFluid?.(item) !== true) {
        const held = heldBack()
        if (held !== undefined) return held
        passive ??= { kind: "edge", id: e.id, what: "filling", why: `${label(prod)} makes ${fmt(made)}/s of ${item}, ${fmt(forThis)}/s of it for this belt, but ${fmt(e.measuredRate)}/s arrive: the belt is filling` }
        continue
      }
      // B339 (b337f seed 44444, 6-13 h): a mine's status is judged against its own plan, which a later consumer's demand
      // does not raise: n56 kept the 0.24/s it was built for while the smelter it feeds was asked for 4.2/s, so it read
      // "ok" at 1-2.5/s with 62-95% of its drills dry, every trace stopped at it ("below plan", no remedy) and blue science
      // starved of iron. A consumer starved of its item, on a sparse belt, from a producer whose own machines mostly lack
      // ore: the ore is the cause, whatever the producer's plan says. Checked after a broken or filling belt (Codex review:
      // a shared, partly dry mine is not the reason one route gets nothing).
      // B346 (b345r seed 3333, 9-10.5 h): only when no other feed is the cause. Three iron consumers were fed by a
      // depleted, retiring mine and by its built replacement; every trace stopped at the first ("replacement under way")
      // and never reached the replacement, which ran flat out at 2/s of the 4.7/s its belts were planned for, so it never
      // grew and the science lines starved for hours. The depleted feed is the fallback cause; a later feed that is
      // undersized (or broken) wins, and the depleted one's own remedy is still queued.
      if ((prod.measured?.missing?.depleted ?? 0) >= p.badShare) {
        const dep = depleted(t, prod)
        if (passive === undefined || passive.what !== "depleted") passive = dep
        continue
      }
      if (shares(prod).working < p.busyShare && !atSize(prod, p.busyShare) && flatOut(prod, p.busyShare, p.badShare)) {
        // B463: a partly dry mine grows only when no other feed is the cause: a mine with all its ore is the better one.
        partlyDry ??= () => {
          askGrowth()
          return { kind: "node", id: prod.id, what: "undersized", why: `${label(prod)}'s drills with ore run flat out and ${label(n)} still lacks ${item}` }
        }
        continue
      }
      if (shares(prod).working >= p.busyShare || atSize(prod, p.busyShare)) {
        askGrowth()
        return { kind: "node", id: prod.id, what: "undersized", why: `${label(prod)} runs flat out and ${label(n)} still lacks ${item}` }
      }
      const held = heldBack()
      if (held !== undefined) return held
      passive ??= { kind: "node", id: prod.id, what: "below plan", why: `${label(prod)} delivers ${fmt(e.measuredRate)}/s of ${item} (${fmt(e.plannedRate)}/s planned) without being starved or blocked` }
    }
    if (partlyDry !== undefined) return partlyDry()
    if (passive !== undefined) return passive
  }
  if (passive !== undefined) return passive
  return external ?? { kind: "node", id: n.id, what: "unknown", why: `${label(n)}: no input found short` }
}

function fmt(x: number | undefined): string {
  return x === undefined ? "?" : string.format("%.3g", x)
}

/** Items a starved node lacks, most first (or every belt input when measurement could not tell). */
function missingItems(t: TraceCtx, n: LogicalNode): string[] {
  const out: string[] = []
  const miss = n.measured?.missing ?? {}
  const keys: string[] = []
  for (const [k] of pairs(miss)) keys.push(k as string)
  keys.sort((a, b) => (miss[a] !== miss[b] ? miss[b] - miss[a] : a < b ? -1 : 1))
  for (const k of keys) out.push(k)
  if (out.length === 0) for (const e of edgesInto(t.g, n.id)) if (e.kind === "belt" && out.indexOf(e.item) < 0) out.push(e.item)
  return out
}

/**
 * B395 (rx8 seed 2229258, 7.5-16 h): a producer, unpowered, of something the very power node it hangs on needs (its
 * fuel). Both steam blocks went dark: their coal mines were electric, so a fuel shortfall browned out the grid, the
 * drills slowed, less coal came, and the grid died (a spiral). Each trace ran power → coal mine → power and stopped at
 * "cycle or depth limit" with no remedy for 8 game-hours. The coal mine n57 (1/s built) was planned to give 3.18/s: a
 * producer whose belts are planned for more than it can make is undersized whatever its power, so it grows (B60 gives a
 * parallel provider when it cannot). One that is big enough just waits for the crew to refuel the boilers by hand (D54).
 * Undefined when `prod`'s power node is not on the path being traced.
 */
function powerSpiral(t: TraceCtx, item: string, prod: LogicalNode): RootCause | undefined {
  // DeepSeek review: any of its power edges may come from the node on the path, not only the first.
  let pw: LogicalNode | undefined
  for (const e of edgesInto(t.g, prod.id)) {
    const from = e.kind === "power" && e.from !== undefined ? t.g.nodes[e.from] : undefined
    if (from !== undefined && t.seen[from.id] === true) pw = from
  }
  if (pw === undefined) return undefined
  const made = rateIn(prod.capacity.outputs, item)
  let planned = 0
  for (const o of beltsFrom(t.g, prod)) if (o.kind === "belt" && o.item === item) planned += o.plannedRate
  if (planned > made + 1e-6) {
    const why = `${label(prod)} is planned to give ${fmt(planned)}/s of ${item} but makes at most ${fmt(made)}/s, and ${label(pw)}, which powers it, depends on that ${item}: short, it browns the grid out and stops itself`
    remedy(t, { key: `grow:${prod.id}`, kind: "grow", node: prod.id, why })
    return { kind: "node", id: prod.id, what: "undersized", why }
  }
  remedy(t, { key: `upkeep:${pw.id}`, kind: "upkeep", node: pw.id, why: `${label(prod)} has no power from ${label(pw)}, which needs its ${item}: the crew refuels by hand (D54)` })
  return { kind: "node", id: pw.id, what: "power spiral", why: `${label(pw)} and ${label(prod)} wait on each other (power for ${item}): the crew restarts them by hand (D54)` }
}

/**
 * D52/B21: a worked-out outpost expands in place over the rest of its patch (its growth area is already claimed);
 * D55: a whole-patch mine re-claims the next free part of its patch, and with none left it is relocated.
 */
function depleted(t: TraceCtx, n: LogicalNode): RootCause {
  if (t.input.retiring?.(n) === true) return { kind: "node", id: n.id, what: "depleted", why: `${label(n)}: the ore under its drills is used up; its replacement is under way (retiring)` }
  if (n.kind === "outpost") remedy(t, { key: `deplete:${n.id}`, kind: "deplete", node: n.id, why: `${label(n)}: the ore under its drills is used up; expand over the rest of the patch, else relocate` })
  return { kind: "node", id: n.id, what: "depleted", why: `${label(n)}: the ore under its drills is used up (D52/D55: expand or move within the patch, else relocate)` }
}

/** P144: a mine with less than `badShare` of its drills dry is not worked out: no remedy of its own (its consumer's trace grows it). */
function partlyDepleted(n: LogicalNode): RootCause {
  return { kind: "node", id: n.id, what: "below plan", why: `${label(n)}: a few of its drills are over worked-out ore` }
}

/** The root cause of node `n`'s (confirmed) status. */
function trace(t: TraceCtx, n: LogicalNode, depth: number): RootCause {
  if (depth > MAX_DEPTH || t.seen[n.id]) return { kind: "node", id: n.id, what: n.status, why: `${label(n)}: ${n.status} (cycle or depth limit)` }
  t.seen[n.id] = true
  const p = t.input.params
  if (n.status === "starved") {
    const items = missingItems(t, n)
    if (items[0] === "depleted") return (n.measured?.missing?.depleted ?? 0) >= p.badShare ? depleted(t, n) : partlyDepleted(n)
    // B390 (fx7 seed 11, 11-13 h): only boilers with their own offshore pump lack water with no edge to trace. Three oil
    // complexes and the sulfur and acid plants starved of water piped from n78 for hours, and every trace stopped here
    // ("boilers without water") with no remedy. A module fed by a water edge traces that edge like any other input.
    if (items[0] === "water" && !edgesInto(t.g, n.id).some((e) => e.item === "water")) return { kind: "node", id: n.id, what: "no water", why: `${label(n)}: boilers without water` }
    return traceInputs(t, n, items, depth)
  }
  if (n.status === "unfuelled") {
    const fuels: string[] = []
    for (const e of edgesInto(t.g, n.id)) if (e.kind === "belt" && t.input.isFuel(e.item) && fuels.indexOf(e.item) < 0) fuels.push(e.item)
    if (fuels.length === 0) {
      remedy(t, { key: `upkeep:${n.id}`, kind: "upkeep", node: n.id, why: `${label(n)} has no fuel belt` })
      return { kind: "node", id: n.id, what: "crew fuel", why: `${label(n)} is fuelled by the crew and ran dry` }
    }
    return traceInputs(t, n, fuels, depth)
  }
  if (n.status === "unpowered") {
    const pe = edgesInto(t.g, n.id).filter((e) => e.kind === "power")[0]
    const pw = pe?.from !== undefined ? t.g.nodes[pe.from] : undefined
    if (pe === undefined || pw === undefined) return { kind: "node", id: n.id, what: "no power node", why: `${label(n)} has no power supply in the graph` }
    if (pw.lifecycle !== "built") return { kind: "building", id: pw.id, what: "under construction", why: `power ${label(pw)} is still being built` }
    if (pw.status === "unfuelled" || pw.status === "starved") return trace(t, pw, depth + 1)
    if ((pw.measured?.load ?? 0) >= p.busyShare) {
      remedy(t, { key: `grow:${pw.id}`, kind: "grow", node: pw.id, why: `power ${label(pw)} at ${math.floor((pw.measured?.load ?? 0) * 100)}% load while ${label(n)} lacks power` })
      return { kind: "node", id: pw.id, what: "undersized", why: `power ${label(pw)} runs at full load` }
    }
    remedy(t, { key: `repair:${pe.id}`, kind: "repair", edge: pe.id, why: `${label(n)} lacks power while ${label(pw)} has spare capacity: pole line broken?` })
    return { kind: "edge", id: pe.id, what: "not connected", why: `${label(n)} lacks power while ${label(pw)} has spare capacity` }
  }
  if (n.status === "backed-up") {
    const outs = beltsFrom(t.g, n).filter((e) => e.kind === "belt")
    if (outs.length === 0) return { kind: "demand", id: n.id, what: "no consumer", why: `${label(n)}: nothing in the graph takes its output` }
    for (const e of outs) {
      const c = t.g.nodes[e.to]
      if (c === undefined) continue
      if (c.lifecycle !== "built") return { kind: "building", id: c.id, what: "under construction", why: `consumer ${label(c)} is still being built` }
      const v = edgeVerdict(e, t.input.tick, p)
      if (v === "stale" || staleForStatus(e, n, c)) return wantProbe(t, e)
      if (v === "broken") {
        remedy(t, { key: `repair:${e.id}`, kind: "repair", edge: e.id, why: `${e.item} piles up at ${label(n)} but ${fmt(e.measuredRate)}/s reach ${label(c)}` })
        return { kind: "edge", id: e.id, what: "broken", why: `${e.role}: items pile up at the producer and don't arrive` }
      }
      if (v === "full") return { kind: "edge", id: e.id, what: "at-capacity", why: `${e.role} at its belt's capacity (${fmt(e.capacityRate)}/s)` }
      if (c.status === "unpowered" || c.status === "unfuelled" || c.status === "starved" || c.status === "backed-up") return trace(t, c, depth + 1)
      if (v === "intake") return { kind: "node", id: c.id, what: "intake-limited", why: `${label(c)} takes ${e.item} slower than planned` }
    }
    return { kind: "demand", id: n.id, what: "low demand", why: `${label(n)}: its consumers take less than planned` }
  }
  return { kind: "node", id: n.id, what: n.status, why: n.statusReason ?? n.status }
}

/**
 * One evaluation: classifies every built node (with hysteresis), traces the root cause of each node that is not ok,
 * and returns the remedies that may act now (cooldowns and limits applied; the caller records them with `recordRemedy`).
 */
export function reconcile(g: LogicalGraph, st: ReconcileState, input: ReconcileInput): ReconcileResult {
  const p = input.params
  st.evaluations++
  for (const id of g.nodeOrder) {
    const n = g.nodes[id]
    const age = builtFor(g, n, input.tick)
    if (age === undefined || age < p.warmupTicks) {
      delete st.pending[id]
      if (n.lifecycle !== "built" || n.status !== "unknown") {
        n.status = "unknown"
        n.statusReason = age === undefined ? "not built" : "warming up"
        n.cause = undefined
      }
      continue
    }
    let beltPlan = 0
    for (const e of edgesFrom(g, id)) if (e.kind === "belt" && e.item === n.item) beltPlan += e.plannedRate
    const raw = expectedShortage(n, classify(n, p, beltPlan), input.crewSupplied)
    if (raw.status === n.status) {
      delete st.pending[id]
      n.statusReason = raw.why
      continue
    }
    const pend = st.pending[id]
    const count = pend !== undefined && pend.status === raw.status ? pend.count + 1 : 1
    // From unknown, the first classification counts at once; between known statuses it must hold.
    if (n.status === "unknown" || count >= p.confirm) {
      delete st.pending[id]
      n.status = raw.status
      n.statusReason = raw.why
      n.statusTick = input.tick
      st.changes[raw.status] = (st.changes[raw.status] ?? 0) + 1
    } else st.pending[id] = { status: raw.status, count }
  }
  // B102 (sweep 628fa29 seed 1264816): a root cause whose node is ok again is over; its history starts again, so its
  // remedies can act when it fails later (cluster 2's ore belt used its repairs up before it ever worked, and later lost
  // a belt that nothing repaired).
  for (const [key, rec] of pairs(st.remedies)) if (rec.for !== undefined && g.nodes[rec.for]?.status === "ok") delete st.remedies[key as string]
  // B312 (b311s seed 11, 14-16 h): a node that never recovers kept its spent history for good. Blue science's circuit
  // block lost its iron route after its three repairs; for 2+ game-hours nothing tried again while 15 smelters stood
  // backed up. A spent history expires `forgetTicks` after its last remedy, so a lasting fault is tried again (the
  // layout around it has changed since).
  const forget = p.forgetTicks ?? 0
  if (forget > 0) {
    for (const [key, rec] of pairs(st.remedies)) if (rec.count >= p.maxRemedies && input.tick - rec.last >= forget) delete st.remedies[key as string]
  }
  const t: TraceCtx = { g, input, remedies: [], probe: [], seen: {} }
  for (const id of g.nodeOrder) {
    const n = g.nodes[id]
    if (n.status === "unknown" || n.status === "ok" || n.status === "expected") {
      n.cause = undefined
      continue
    }
    t.seen = {}
    t.origin = n.id
    n.cause = trace(t, n, 0)
  }
  const ready: Remedy[] = []
  for (const r of t.remedies) {
    const rec = st.remedies[r.key]
    if (rec !== undefined && (rec.count >= p.maxRemedies || input.tick - rec.last < p.cooldownTicks)) continue
    ready.push(r)
  }
  return { remedies: ready, probe: t.probe }
}

/**
 * Records that a remedy acted (or was tried: `result` says what happened). `counted` false: it only deferred (waits for
 * a plan in progress): its cooldown starts, its tries are not used up (bench15 seed 44444: two deferrals used up a
 * broken ore line's tries, and 53 later plans in a row left it broken for 2 game-hours, science at 1/6/1).
 */
export function recordRemedy(st: ReconcileState, r: Remedy, tick: number, result: string, counted = true): void {
  const rec = st.remedies[r.key] ?? { count: 0, last: tick, kind: r.kind, why: r.why }
  if (counted) rec.count++
  rec.last = tick
  rec.why = r.why
  if (r.for !== undefined) rec.for = r.for
  st.remedies[r.key] = rec
  st.log.push({ tick, key: r.key, kind: r.kind, why: r.why, result })
  while (st.log.length > LOG_KEPT) st.log.shift()
}

/** Counts of node statuses (for telemetry and the scorecard). */
export function statusCounts(g: LogicalGraph): Record<string, number> {
  const out: Record<string, number> = {}
  for (const id of g.nodeOrder) {
    const s = g.nodes[id].status
    out[s] = (out[s] ?? 0) + 1
  }
  return out
}
