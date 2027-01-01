// Factory Graph, logical layer (SPEC §5.8): what flows. Nodes are production units (module instances, mining
// outposts, power, labs, sinks such as crew-supplied chests); edges are item flows (one item per edge, D23) and power
// flows, each with a **planned rate** and a slot for the **measured rate** (D26, filled by measurement in M5b). Every
// node maps to a module instance of the physical layer (the faction's LayoutState, same id), every belt edge to the
// routes that carry it and every power edge to its pole line. The graph is plain data, persisted per faction in
// `storage` (strategy/factory-state.ts) and exported with the physical layer for tools/render (D29). Pure: no Factorio globals.

import { Rate } from "../modules/types"
import type { ModuleId } from "../shared/ids"

export type NodeKind = "module" | "outpost" | "power" | "labs" | "sink" | "source"

/** Build lifecycle, set by the strategy layer. */
export type NodeLifecycle = "planned" | "building" | "built"

/**
 * Reconciler classification (D26), filled by M5b: ok, starved (input shortfall, traced upstream), backed-up (output
 * blocked), unpowered, unfuelled. "unknown" until measured. "expected" (D49): short only of what the crew supplies by
 * design (hand-fed labs before their pack is automated): not a problem, no root cause, no remedy.
 */
export type NodeStatus = "unknown" | "ok" | "expected" | "starved" | "backed-up" | "unpowered" | "unfuelled"

/** Shares of machine-samples in each state over a measurement window (0..1, summing to 1). */
export interface StateShares {
  working: number
  /** Missing ingredients (or ore under a drill, water for a boiler). */
  starved: number
  /** Output full (a belt or machine downstream doesn't take it). */
  blocked: number
  /** No or low power. */
  unpowered: number
  /** A burner without fuel. */
  unfuelled: number
  /** Nothing to do that measurement can blame (no research in progress, no recipe, disabled, ...). */
  idle: number
}

export interface Measured {
  tick: number
  /** Sampling window (ticks) the rates are averaged over. */
  window: number
  inputs: Rate[]
  outputs: Rate[]
  /** Machines sampled (crafting machines, drills, labs, boilers and engines of the module; never chests, D42). */
  machines?: number
  states?: StateShares
  /** Share of machine-samples starved of each item ("depleted": a drill with no ore left). */
  missing?: Record<string, number>
  /** B642: share of machine-samples on a grid with too little power (not those without a pole). */
  lowPower?: number
  /** Rates estimated from the working share and full-speed rates (drills, labs) rather than counted. */
  estimated?: boolean
  /**
   * Inserters inside the module: share of their samples without power / without fuel. Furnaces behind unpowered
   * inserters only look starved; this tells the real cause.
   */
  inserters?: { unpowered: number; unfuelled: number }
  /**
   * D51 (user, 2026-11-26): items a second the module's buffer chests took in. A filling buffer takes the product off
   * the line ahead of every consumer: the belt is "filling", not broken.
   */
  bufferIn?: number
  /**
   * B337 (user, in-session 2026-12-06: "more production", "size for crew draws"): items a second the crew took out of the
   * module's buffer chests, over a 10 game-minute window. The design counts it as one more consumer of the module.
   */
  depotDraw?: number
  /** Power nodes: generated power / the node's full output (0..1). */
  load?: number
}

/** The reconciler's root cause for a node that is not ok (D26). */
export interface RootCause {
  /** node: a graph node (the node itself or an upstream one); edge: a belt or power flow; external: outside the graph. */
  kind: "node" | "edge" | "external" | "building" | "measuring" | "demand"
  id?: string
  /** What is wrong there ("unpowered", "undersized", "broken", "at-capacity", ...). */
  what: string
  why: string
}

export interface LogicalNode {
  id: ModuleId
  /** Stable role in the design ("labs", "automation-science-pack>labs", ...): how plans and diffs find it again. */
  role: string
  kind: NodeKind
  /** Module definition id and generator (the physical instance has the node's id). */
  module?: string
  /**
   * D52 / B78: the layout module this node's role was folded into (a new mine that completed a shared whole-patch
   * mine): the node has no module of its own, and later connections from or to it use that module's ports.
   */
  alias?: ModuleId
  generator?: string
  recipe?: string
  /** The node's main product (an item, "electricity" or "research-unit"). */
  item?: string
  /** Full-speed rates of the module (its capacity). */
  capacity: { inputs: Rate[]; outputs: Rate[] }
  /** Rates the plan asks of it (≤ capacity). */
  planned: { inputs: Rate[]; outputs: Rate[] }
  /**
   * B596: the share of its module that counts after a growth or upgrade of it was given up with pieces missing (`capacity`
   * is that share of the module's rates). Absent when all of it was built. The next growth builds what is missing.
   */
  builtShare?: number
  /** B610: what mining productivity multiplies a mine's output by, as its belt lets through; in `capacity` already. Absent: 1. */
  gain?: number
  /** B610: the same without the belt's limit: how fast its drills mine while they work. */
  drillGain?: number
  /** B610: what its belt out carries (items/s): more drills add nothing beyond it. */
  outlet?: number
  /** Electric demand at full speed (W); generators: supply (W). */
  powerW: number
  lifecycle: NodeLifecycle
  /** M5b: reconciler status and its reason (the upstream root cause for starved nodes). */
  status: NodeStatus
  statusReason?: string
  /** M5b: measured rates. */
  measured?: Measured
  /** m7-b222: the last measurement that saw the node make its item (a sink's status stays "ok", so B216 reads this). */
  madeTick?: number
  /** M5b: when the status last changed, and the root cause of a status that is not ok. */
  statusTick?: number
  cause?: RootCause
  /** The build goal that created or last grew it. */
  goal?: string
  createdTick: number
  builtTick?: number
  /** D69: facts the design minted with the role (`strategy/node-facts.ts`); absent on nodes from older saves. */
  homeCluster?: number
  family?: string
  serves?: "power" | "mall"
  /** M7d.6: a generated-mall stock row; absent on older saves and every other node. */
  generatedStock?: boolean
  /** P136: what of its output the design plans for the crew's chest (items/s). */
  crew?: number
  feedsNext?: FeedNext[]
}

/**
 * B575: a consumer port a mine is built for but not connected to yet: the port takes one belt only, and the mine that runs
 * out of ore still holds it. Counts as booked (`stage.ts` `bookings`).
 */
export interface FeedNext {
  /** The mine's own port. */
  port: string
  /** The consumer's role and port. */
  to: string
  toPort: string
  /** Items/s. */
  rate: number
}

export type EdgeKind = "belt" | "power" | "crew"

export interface LogicalEdge {
  id: string
  /** Stable role ("<producer role>><consumer role>.<port>"). */
  role: string
  kind: EdgeKind
  /** An item, or "electricity" for power edges. */
  item: string
  /** Producer node and port (absent: supplied from outside the graph, e.g. by the crew). */
  from?: ModuleId
  fromPort?: string
  to: ModuleId
  toPort?: string
  /** Items/s (W for power) by plan, and at the next stage target (D27 headroom). */
  plannedRate: number
  headroomRate?: number
  /** M5b: measured items/s (W) and when. */
  measuredRate?: number
  measuredTick?: number
  /** B375: the first tick of the probe window behind `measuredRate`. */
  measuredFrom?: number
  /** B375: when a goal last finished building (or rebuilding) this edge's physical routes. */
  builtTick?: number
  /** B614: when what its producer put on the belt then can have reached the consumer, the whole way along. */
  arrivesTick?: number
  /**
   * M5b: share of probe samples where the belt tile at the producer's port (`from`) and at the consumer's port (`to`)
   * was full: items piling up there.
   */
  measuredFull?: { from: number; to: number }
  /** B588: whether another input or a foreign item held its belts or the consumer's, looked at for the reading of `heldTick`. */
  held?: boolean
  heldTick?: number
  /** M5b: the usable capacity (items/s) of the edge's belt, for comparing the measured rate. */
  capacityRate?: number
  /** Physical layer: route ids (belt edges) or pole line ids (power edges). */
  physical: string[]
  /** Belt tier the edge is built with (D24 upgrade-tier picks a faster one). */
  belt?: string
  /** D24 remedy applied when sizing it, if any. */
  overflow?: string
}

export interface LogicalGraph {
  nodes: Record<string, LogicalNode>
  nodeOrder: string[]
  edges: Record<string, LogicalEdge>
  edgeOrder: string[]
  nextId: number
}

export function newGraph(): LogicalGraph {
  return { nodes: {}, nodeOrder: [], edges: {}, edgeOrder: [], nextId: 1 }
}

/** A fresh node id ("n1", "n2", ...): also the module instance id in the physical layout. */
export function nextNodeId(g: LogicalGraph): string {
  return `n${g.nextId++}`
}

export function addNode(g: LogicalGraph, n: LogicalNode): LogicalNode {
  if (g.nodes[n.id] === undefined) g.nodeOrder.push(n.id)
  g.nodes[n.id] = n
  return n
}

export function addEdge(g: LogicalGraph, e: LogicalEdge): LogicalEdge {
  if (g.edges[e.id] === undefined) g.edgeOrder.push(e.id)
  g.edges[e.id] = e
  return e
}

export function removeNode(g: LogicalGraph, id: string): void {
  delete g.nodes[id]
  g.nodeOrder = g.nodeOrder.filter((x) => x !== id)
  for (const eid of [...g.edgeOrder]) {
    const e = g.edges[eid]
    if (e.from === id || e.to === id) removeEdge(g, eid)
  }
}

export function removeEdge(g: LogicalGraph, id: string): void {
  delete g.edges[id]
  g.edgeOrder = g.edgeOrder.filter((x) => x !== id)
}

/** P153: whether a node's machines run: built, or built once and being grown (it goes on meanwhile). */
export function runs(n: Pick<LogicalNode, "lifecycle" | "builtTick"> | undefined): boolean {
  return n !== undefined && (n.lifecycle === "built" || (n.lifecycle === "building" && n.builtTick !== undefined))
}

export function nodeByRole(g: LogicalGraph, role: string): LogicalNode | undefined {
  for (const id of g.nodeOrder) if (g.nodes[id].role === role) return g.nodes[id]
  return undefined
}

export function edgeByRole(g: LogicalGraph, role: string): LogicalEdge | undefined {
  for (const id of g.edgeOrder) if (g.edges[id].role === role) return g.edges[id]
  return undefined
}

export function nodesOf(g: LogicalGraph, kind?: NodeKind): LogicalNode[] {
  const out: LogicalNode[] = []
  for (const id of g.nodeOrder) if (kind === undefined || g.nodes[id].kind === kind) out.push(g.nodes[id])
  return out
}

export function edgesInto(g: LogicalGraph, node: string): LogicalEdge[] {
  const out: LogicalEdge[] = []
  for (const id of g.edgeOrder) if (g.edges[id].to === node) out.push(g.edges[id])
  return out
}

export function edgesFrom(g: LogicalGraph, node: string): LogicalEdge[] {
  const out: LogicalEdge[] = []
  for (const id of g.edgeOrder) if (g.edges[id].from === node) out.push(g.edges[id])
  return out
}

/** Sum of a rate list for one item. */
export function rateIn(list: Rate[], item: string): number {
  let v = 0
  for (const r of list) if (r.item === item) v += r.perSecond
  return v
}

/**
 * The node's capacity and module follow definition `def` (built, grown, upgraded or rolled back), as far as it stands
 * (`builtShare`). B52: a power node's supply with it (graph power balance, measured load).
 */
export function setNodeDef(n: LogicalNode, def: { id: string; rates: { inputs: Rate[]; outputs: Rate[] } }): void {
  const share = n.builtShare ?? 1
  const part = (rates: Rate[], by: number): Rate[] => (by === 1 ? rates : rates.map((r) => ({ ...r, perSecond: r.perSecond * by })))
  if (n.drillGain !== undefined && n.item !== undefined) n.gain = mineGain(rateIn(def.rates.outputs, n.item) * share, n.drillGain, n.outlet)
  n.capacity = { inputs: part(def.rates.inputs, share), outputs: part(def.rates.outputs, share * (n.gain ?? 1)) }
  if (n.kind === "power") n.powerW = rateIn(n.capacity.outputs, "electricity")
  n.module = def.id
}

/** B610: what mining productivity (`drills`) multiplies a mine's own rate `base` by, up to what its belt out carries. */
export function mineGain(base: number, drills = 1, outlet = math.huge): number {
  return base > 0 ? math.max(1, math.min(drills, outlet / base)) : 1
}

/**
 * B610: a mine's capacity with the force's mining productivity `bonus`, up to what its belt out carries (`belt`, items/s).
 * The module's rates leave the bonus out, so a mine at +20% read 17% below what it made: short of its plan at a 9%
 * tolerance, and grown or doubled while it had ore to spare.
 */
export function setMineGain(n: LogicalNode, bonus: number, belt: number): void {
  const old = n.gain ?? 1
  const base = n.item !== undefined ? rateIn(n.capacity.outputs, n.item) / old : 0
  if (base <= 0) return
  n.drillGain = 1 + bonus
  n.outlet = belt
  const gain = mineGain(base, n.drillGain, belt)
  if (math.abs(gain - old) < 1e-9) return
  n.capacity = { inputs: n.capacity.inputs, outputs: withoutGain(n).outputs.map((r) => ({ ...r, perSecond: r.perSecond * gain })) }
  n.gain = gain
}

/** B610: a node's capacity in its module's own rates, which hold no mining productivity. */
export function withoutGain(n: LogicalNode): LogicalNode["capacity"] {
  const gain = n.gain ?? 1
  return gain === 1 ? n.capacity : { inputs: n.capacity.inputs, outputs: n.capacity.outputs.map((r) => ({ ...r, perSecond: r.perSecond / gain })) }
}

/** B610: the share of its capacity a node makes with its drills or labs working a share `working` of the time (a full belt idles drills). */
export function outputShare(n: LogicalNode, working: number): number {
  return math.min(1, (working * (n.drillGain ?? 1)) / (n.gain ?? 1))
}

/**
 * B596: the share of a module's rates `full` that counts when its growth is given up. All of it when no piece is `missing`.
 * Else no more than it made `before` the growth (a unit with a hole in it can be cut off: B512's advanced-circuit row made
 * what 15 machines make with 20 standing), and no more than the machines still there make (a growth or a mine's move picks
 * up pieces first): of each kind of machine, `missing` of `planned`.
 */
export function standingShare(full: LogicalNode["capacity"], before: LogicalNode["capacity"] | undefined, planned: Record<string, number>, missing: Record<string, number>, complete: boolean): number {
  if (complete) return 1
  let share = 1
  for (const [name, count] of pairs(planned)) if (count > 0) share = math.min(share, 1 - (missing[name] ?? 0) / count)
  if (before !== undefined) {
    for (const r of full.outputs) if (r.perSecond > 0) share = math.min(share, rateIn(before.outputs, r.item) / rateIn(full.outputs, r.item))
  }
  return math.max(0, share)
}

/** B596: how many of a module's `planned` labs count (`builtShare`). */
export function labsStanding(n: LogicalNode, planned: number): number {
  return math.floor(planned * (n.builtShare ?? 1) + 1e-6)
}

/** Total power supply (generators) and planned demand (consumers) of the graph's nodes, in W, by lifecycle filter. */
/**
 * B65 (supply): a node whose consumers ask it for more than the plan sized it to deliver. `planned` is the rate its
 * input chain was built for (it is set from the design's need when the node is committed), while the edges are what
 * later consumers attached; when the second exceeds the first the extra is fictional — the provider cannot feed it,
 * which shows up as a starved consumer much later (seed 3891760: a copper smelter planned 0.183/s carrying 0.827/s of
 * edges for 270 game-min, half the science rate).
 *
 * Cheap: one pass over the nodes and their outgoing edges, no allocation per healthy node. `minRate` drops the noise
 * from float dust and rounding on tiny feeds.
 */
export interface SupplyGap {
  id: string
  role: string
  item: string
  /** What the plan sized this node to deliver. */
  planned: number
  /** What its consumers' edges ask for. */
  committed: number
}

export function supplyGaps(g: LogicalGraph, minRate = 0.01): SupplyGap[] {
  const out: SupplyGap[] = []
  for (const id of g.nodeOrder) {
    const n = g.nodes[id]
    if (n.item === undefined) continue
    const planned = rateIn(n.planned.outputs, n.item)
    if (planned <= 0) continue
    let committed = 0
    for (const eid of g.edgeOrder) {
      const e = g.edges[eid]
      if (e.from !== id || e.item !== n.item) continue
      committed += e.plannedRate
    }
    if (committed - planned > minRate) out.push({ id, role: n.role, item: n.item, planned, committed })
  }
  return out
}

/**
 * Upstream walk (M5b's reconciler traces a starved node to its root cause): every node feeding `node`, nearest first.
 */
export function upstream(g: LogicalGraph, node: string): string[] {
  const out: string[] = []
  const seen: Record<string, boolean> = { [node]: true }
  const queue = [node]
  while (queue.length > 0) {
    const cur = queue.shift()!
    for (const e of edgesInto(g, cur)) {
      if (e.from === undefined || seen[e.from]) continue
      seen[e.from] = true
      out.push(e.from)
      queue.push(e.from)
    }
  }
  return out
}

/**
 * The graph's part of the factory's design cache key: the design is diffed against the graph, so any change the diff
 * can see must change the key. B77: edges count too. A goal that only adds connections (no node) left the key unchanged,
 * so the cached diff still listed its edges as missing once they were built, and the next goal planned them again
 * (vps-b76-r4410923 g20 after g19); its failure marked the working feed "not tapped" and the design asked for a second
 * provider into an already fed port. B610: a mine's gain is measured after the research that raised it.
 */
export function designGraphKey(g: LogicalGraph): string {
  let built = 0
  let gain = 0
  for (const n of nodesOf(g)) {
    if (n.lifecycle === "built") built++
    gain += (n.gain ?? 1) - 1
  }
  return `${g.nodeOrder.length}|${built}|${g.edgeOrder.length}|${string.format("%.4g", gain)}`
}

/**
 * B78: the layout module a plan connects to for node `id`: the node's own module, else the module it was folded into
 * (`alias`, followed a few steps), else undefined. vps-b77a 2034469: a mine folded into the shared mine n16 stayed in the
 * graph as n22 with no module, and every later plan asked for `n22.out` ("no belt-out port"): 8 failures in a row.
 */
export function connectModule(g: LogicalGraph, id: string, inLayout: (this: void, id: string) => boolean): ModuleId | undefined {
  let cur: string | undefined = id
  for (let i = 0; i < 4 && cur !== undefined; i++) {
    if (inLayout(cur)) return cur as ModuleId
    cur = g.nodes[cur]?.alias
  }
  return undefined
}

/**
 * B431 (`pr17` seed 2034469, 13.40 h): the nodes folded into one of `ids` (`alias`, at any depth), layout order. A removed
 * mine takes them along whether or not one of their belts went too: n222 shared n127's mine, n127 was relocated with no
 * route dropped, and every later plan asked for `n222.out` ("no belt-out port") until the game stopped itself.
 */
export function sharersOf(g: LogicalGraph, ids: string[]): string[] {
  const gone: Record<string, boolean> = {}
  for (const id of ids) gone[id] = true
  const out: string[] = []
  for (let grew = true; grew; ) {
    grew = false
    for (const id of g.nodeOrder) {
      const a = g.nodes[id]?.alias
      if (gone[id] || a === undefined || !gone[a]) continue
      gone[id] = true
      out.push(id)
      grew = true
    }
  }
  return out
}

/**
 * D68 (user, 2026-10-28): the fuel a built producer can still give new consumers: its full-speed output minus what its
 * belt edges are planned to take. For a mine this is real (its drills stand on ore); a smelter's full speed also needs
 * its own feed grown (B65), so callers use it for fuel outposts.
 */
/**
 * M7c (user-approved 2026-11-01): what an edge's consumer takes: its planned rate, or the measured rate when that is
 * higher (a consumer with room takes what it can, not what was planned).
 */
export function edgeDraw(e: LogicalEdge, g?: LogicalGraph): number {
  if (g !== undefined && elasticConsumer(g, e)) return e.plannedRate
  let measured = currentReading(e)
  // B376 (b375s33 seed 3333, 12.4 h): a consumer never takes more than its machines use at full speed. A plastic row
  // whose coal port can use 0.45/s was counted at a 12/s reading (coal passing its port on the way to a power block's
  // tap further down the belt), the rewire planned a 12/s feed for it, and the reconciler chased the 12/s for hours.
  // Codex review: the cap holds for all of the consumer's feeds of the item together, each keeping its share.
  const full = g !== undefined ? inputCapacity(g.nodes[e.to], e.item) : undefined
  if (full !== undefined && g !== undefined && measured > 0) {
    let total = 0
    for (const o of edgesInto(g, e.to)) if (o.kind === e.kind && o.item === e.item) total += currentReading(o)
    if (total > full) measured = (measured * full) / total
  }
  return math.max(e.plannedRate, measured)
}

/** Load already booked on the last physical route of each retained feed. */
export function installedRouteDraw(g: LogicalGraph): Record<string, number> {
  const draws: Record<string, number> = {}
  for (const id of g.edgeOrder) {
    const edge = g.edges[id]
    if (edge.kind !== "belt") continue
    const route = edge.physical[edge.physical.length - 1]
    if (route !== undefined) draws[route] = (draws[route] ?? 0) + edgeDraw(edge, g)
  }
  return draws
}

/**
 * B375, B614: whether an edge's reading says nothing about its belt as it stands: its window began before the routes were last
 * built, or before items could have come all the way along them since. `power613` seed 7718665: a repair closed a gap in a
 * 926-tile ore belt; the next reading, 23 s later, caught the gap going by, and the whole belt was laid again for its 0/s.
 */
export function readTooEarly(e: LogicalEdge): boolean {
  return (e.measuredFrom ?? e.measuredTick ?? 0) < math.max(e.builtTick ?? 0, e.arrivesTick ?? 0)
}

/**
 * B375 / Codex review: an edge's reading, or 0 when its window began before the edge's routes were last built (it
 * measured the old belts). The reconciler's `edgeVerdict` rejects such readings as stale; the design must too.
 */
function currentReading(e: LogicalEdge): number {
  if (e.measuredRate === undefined) return 0
  if (readTooEarly(e)) return 0
  return e.measuredRate
}

/** B376: what `n`'s machines take of `item` at full speed, when its capacity lists that input. */
export function inputCapacity(n: LogicalNode | undefined, item: string | undefined): number | undefined {
  if (n === undefined || item === undefined) return undefined
  for (const r of n.capacity?.inputs ?? []) if (r.item === item && r.perSecond > 0) return r.perSecond
  return undefined
}

/**
 * B366 (`b365full` seed 44444): labs research as fast as packs arrive, so what they take is set by supply, not need. Read
 * as M7c draw, it grew the red and green rows without end: every parallel row (B350's residual) let the labs take more,
 * which read as more unmet demand (4 green rows planned for 51/min at 4 h, 8 for 114/min at 8 h, labs using 90-250/min,
 * stage target 33/min), and the crew hand-built them while blue waited. A lab's demand is the stage target its edges were
 * planned for.
 */
export function elasticConsumer(g: LogicalGraph, e: LogicalEdge): boolean {
  return elasticNode(g.nodes[e.to])
}

/** B366/B367: a consumer that takes whatever arrives (labs): its demand is its plan, not what it could take. */
export function elasticNode(n: LogicalNode | undefined): boolean {
  return n?.kind === "labs"
}

/**
 * B608: whether a reading of `rate` over `ticks` shows at least `share` of `planned`. Counted in whole items: a steady
 * flow of 0.55/s brings 5 or 6 items in 10 s, so what is asked is rounded down. Asked for less than one item, the rate
 * itself decides: nothing is never enough, and a row at its planned rate is (review).
 */
export function madeEnough(rate: number, planned: number, share: number, ticks: number): boolean {
  if (rate >= planned * share) return true
  const asked = math.floor((planned * share * ticks) / 60 + 1e-6)
  return asked >= 1 && (rate * ticks) / 60 + 1e-6 >= asked
}

/**
 * Whether the belt feeds of `item` into consumer `n` bring at least what they are planned for (`share` of it), every feed
 * freshly measured (`fresh`). Such a consumer may still read "starved" (it could use more), but nothing upstream is short:
 * the plan says how much it needs. B367 (`b366pair` seed 3333) had this for labs only; plans were out of date for every
 * other consumer then (see `applyPlan`). Per-edge readings are each feed's share of its port (B186), so they add up to
 * the port's flow. `ticks`: a reading's window (`madeEnough`).
 */
export function fedAsPlanned(g: LogicalGraph, n: LogicalNode, item: string, fresh: (this: void, e: LogicalEdge) => boolean, share: number, ticks: number): boolean {
  let planned = 0
  let arrived = 0
  for (const e of edgesInto(g, n.id)) {
    if (e.kind !== "belt" || e.item !== item) continue
    if (!fresh(e)) return false
    planned += e.plannedRate
    arrived += e.measuredRate ?? 0
  }
  // A row whose supplier cannot grow is planned to need more than its belts bring (B609): it is short.
  const needs = math.max(planned, rateIn(n.planned.inputs, item))
  return planned > 0 && madeEnough(arrived, needs, share, ticks)
}

/** What a plan asks of its rows and belts (`strategy/design.ts` `Design`, by role). */
export interface PlanRates {
  nodes: { role: string; item: string; need: number; inputs: { item: string; rate: number; port?: string }[] }[]
  edges: { role: string; rate: number; headroomRate: number }[]
}

/**
 * P144 (user, in-session 2026-12-28: "the plan should always be accurate since everything else should be derived from the
 * plan"): writes what the current plan asks onto the rows and belts that stand. Before, each kept the rate of the day it
 * was laid: 142 of 39,787 hourly readings ever changed, while the modules they feed got more consumers. A belt the plan
 * leaves out carries what the port's planned belts that stand do not bring, as far as its provider has it left; to a port
 * the plan does not know it keeps its rate. B594 (user, in-session 2026-12-30): it always kept its rate, so one need was
 * booked at several mines (507 of 2,370 fed ports in 5 games; `ring1` 5387208: 7.5/s of ore needed, 13/s booked).
 * Returns how many belts changed and how many the plan leaves out.
 */
export function applyPlan(g: LogicalGraph, plan: PlanRates): { changed: number; unplanned: number } {
  for (const p of plan.nodes) {
    const n = nodeByRole(g, p.role)
    if (n === undefined) continue
    const inputs: Rate[] = []
    for (const x of p.inputs) inputs.push({ item: x.item, perSecond: x.rate })
    // Labs are planned in research units, a sink (the mall) at a share of its full speed: no rate of `item` to cap.
    const most = n.kind === "labs" || n.kind === "sink" ? p.need : math.min(p.need, rateIn(n.capacity.outputs, p.item))
    n.planned = { inputs, outputs: [{ item: p.item, perSecond: most }] }
  }
  const covered: Record<string, boolean> = {}
  let changed = 0
  for (const p of plan.edges) {
    const e = edgeByRole(g, p.role)
    if (e === undefined) continue
    covered[e.id] = true
    if (math.abs(e.plannedRate - p.rate) > 1e-6) changed++
    e.plannedRate = p.rate
    e.headroomRate = p.headroomRate
  }
  const needs: Record<string, number> = {}
  for (const p of plan.nodes) {
    const n = nodeByRole(g, p.role)
    if (n === undefined) continue
    for (const x of p.inputs) if (x.port !== undefined) needs[feedKey(n.id, x.port, x.item)] = (needs[feedKey(n.id, x.port, x.item)] ?? 0) + x.rate
  }
  let unplanned = 0
  const open: { e: LogicalEdge; had: number }[] = []
  for (const id of g.edgeOrder) {
    const e = g.edges[id]
    if (e.kind !== "belt") continue
    const key = feedKey(e.to, e.toPort, e.item)
    if (covered[id] !== true) {
      unplanned++
      if (needs[key] === undefined || e.from === undefined || g.nodes[e.from] === undefined) continue
      open.push({ e, had: e.plannedRate })
      e.plannedRate = 0
    } else if (needs[key] !== undefined) needs[key] -= e.plannedRate
  }
  for (const { e, had } of open) {
    const key = feedKey(e.to, e.toPort, e.item)
    const from = g.nodes[e.from!]
    let left = rateIn(from.capacity.outputs, e.item) - (from.item === e.item ? crewTakes(from) : 0)
    for (const o of edgesFrom(g, from.id)) if (o.kind === "belt" && o.item === e.item) left -= o.plannedRate
    e.plannedRate = math.max(0, math.min(needs[key], left))
    e.headroomRate = e.plannedRate
    needs[key] -= e.plannedRate
    if (math.abs(e.plannedRate - had) > 1e-6) changed++
  }
  return { changed, unplanned }
}

function feedKey(to: string, port: string | undefined, item: string): string {
  return `${to}.${port ?? ""}:${item}`
}

/**
 * B186: an edge probe counts what reaches the consumer's port tile, which every belt edge of the same item into that port
 * shares (parallel providers merge into one belt). Each edge gets its planned share of the port's flow; before, each got
 * the whole flow, and the sharing draw summed them (seed 3333: ten green lines read 12/s into labs that take 0.14/s).
 */
export function portShare(g: LogicalGraph, edge: LogicalEdge, rate: number): number {
  let planned = 0
  let n = 0
  for (const id of g.edgeOrder) {
    const o = g.edges[id]
    if (o === undefined || o.kind !== "belt" || o.to !== edge.to || o.toPort !== edge.toPort || o.item !== edge.item) continue
    planned += o.plannedRate
    n++
  }
  if (n <= 1) return rate
  return planned > 0 ? (rate * edge.plannedRate) / planned : rate / n
}

/**
 * B375: stamps `builtTick` on every belt edge whose physical routes include one of `routes`: a reading whose probe
 * window began before then measured the old belts (or none) and is stale (`readTooEarly`). B614: `way` gives every route an
 * edge's items go along, those it merges into included, and how long they take.
 */
export function markEdgesBuilt(g: LogicalGraph, routes: Record<string, boolean>, tick: number, way?: (this: void, physical: string[]) => { routes: string[]; ticks: number }): void {
  for (const id of g.edgeOrder) {
    const e = g.edges[id]
    if (e === undefined) continue
    const w = way?.(e.physical)
    // A piece inside the consumer: g90 of `switch614` seed 7718665 lifted one belt behind a smelter's port for half an hour.
    // One at the consumer has its items waiting right before it; one at the producer cut the whole way.
    const inside = (node: string | undefined): boolean => node !== undefined && (routes[node] === true || routes[g.nodes[node]?.alias ?? ""] === true)
    const along = (w?.routes ?? e.physical).some((rid) => routes[rid] === true) || inside(e.from)
    if (!along && !inside(e.to)) continue
    e.builtTick = tick
    if (along) e.arrivesTick = tick + (w?.ticks ?? 0)
  }
}

/** P136: what of a producer's output is the crew's (items/s): what the design plans for its chest, or what they take when that is more. */
export function crewTakes(n: LogicalNode | undefined): number {
  return math.max(n?.measured?.depotDraw ?? 0, n?.crew ?? 0)
}
