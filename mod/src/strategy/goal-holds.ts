// M7c: when a goal holds up others (goal ordering, B52/B98 growth waits) and when it no longer may. Pure: plain factory
// state only.

import type { BuildParts } from "../planner/build-list"
import { rectContains, tkey } from "../planner/grid"
import { tapTree } from "../planner/layout"
import * as LG from "../planner/logical"
import type { GoalId } from "../shared/ids"
import type { Config } from "../config"
import { limitOf, limitPriority, limitScores } from "./bottleneck"
import type { GoalSpec } from "./design"
import type { FactoryGoal, FactoryState } from "./factory-state"
import { servesPower } from "./node-facts"
import * as CS from "./constraints"
import { partWanted } from "./upgrade-parts"
import { PRIORITY_MAX_FAILS, priorityRoles } from "./priority-builds"
import { flatOut, MIN_ACTIVE } from "./reconcile"


/**
 * M7c (user-approved 2026-11-02): a building goal that has placed nothing for `stallTicks`. Growths stop waiting for it
 * (B52/B98 in `startGrow`), so the ones that would unblock it may start (seed 11: the blue line waited ~6 game-hours on
 * 3 pumpjacks needing steel, while the iron mine feeding its steel waited for it). It keeps its kind's ordering lock.
 */
export function goalStalled(tick: number, stallTicks: number, g: FactoryGoal | undefined): boolean {
  if (g === undefined || g.status !== "building") return false
  return tick - (g.progressTick ?? g.plannedTick ?? g.createdTick) >= stallTicks
}

/** Whether a growth or upgrade of node `id` is under way (P137: an upgrade runs beside a growth). */
export function growingNode(f: Pick<FactoryState, "goals">, id: string | undefined): boolean {
  return f.goals.some((g) => g.kind === "grow" && (g.status === "planning" || g.status === "building") && g.growth?.node === id)
}

/** M7c: whether the goal building graph node `id` is stalled (`goalStalled`). */
export function nodeGoalStalled(f: FactoryState, tick: number, stallTicks: number, id: string): boolean {
  const goal = f.graph.nodes[id]?.goal
  return goal !== undefined && goalStalled(tick, stallTicks, f.goals.find((g) => g.id === goal))
}

/** What a belt is there to carry: its plan, or what it brings now if that is more. */
function drawOf(e: LG.LogicalEdge): number {
  return math.max(e.plannedRate ?? 0, e.measuredRate ?? 0)
}

/** What `from` can give the belt `e`: its capacity less what its other belts of the item carry. */
function roomFor(f: FactoryState, from: LG.LogicalNode, e: LG.LogicalEdge): number {
  let room = from.capacity === undefined ? math.huge : LG.rateIn(from.capacity.outputs, e.item)
  for (const id of f.graph.edgeOrder) {
    const o = f.graph.edges[id]
    if (o.from === from.id && o.id !== e.id && o.item === e.item) room -= drawOf(o)
  }
  return math.max(0, room)
}

/** B575: the belts a goal's mines will be given once the mines they replace are gone: as urgent as if they were laid now. */
function laterEdges(spec: GoalSpec): GoalSpec["edges"] {
  const out: GoalSpec["edges"] = []
  for (const n of spec.nodes) for (const x of n.feedsNext ?? []) {
    out.push({ role: `${n.role}=>${x.to}.${x.toPort}`, item: n.item, from: n.role, fromPort: x.port, to: x.to, toPort: x.toPort, rate: x.rate, headroomRate: x.rate, belt: "", decision: { action: "none" } })
  }
  return out
}

/**
 * B330 / D92 (user, 2026-12-05: "restore supply first"): the spec edges that restore a built module's input: a port fed
 * only by retiring providers (worked out, D55/D76: they keep producing until replaced), or fed by nothing after losing
 * its feed (`lostFeeds`: e.g. a depleting mine retired early because the port takes no merge, B259). A port that never
 * had a feed (hand-fed labs, D49) is not a lost supply (Codex review). B449 (`sf25` seed 46464, 7.8-11.5 h): a port with
 * a retiring feed and others that cannot cover its draw counts too: a 1/s mine beside the dying one hid the loss of the
 * 2/s it brought. "Cannot cover" is short by `MIN_ACTIVE`, as for D94. Any goal kind: a steam block's coal mine is a
 * power goal. c4 seed 3333: the copper supply was dead 4.7 game-hours while its replacement waited behind a power build
 * and then other production.
 */
export function restoringEdges(f: FactoryState, spec: GoalSpec, chain: { labs?: Record<string, boolean> } = {}, lostOnly = false): GoalSpec["edges"] {
  const out: GoalSpec["edges"] = []
  for (const e of [...spec.edges, ...laterEdges(spec)]) {
    const to = LG.nodeByRole(f.graph, e.to)
    if (to === undefined || to.lifecycle !== "built") continue
    let live = false
    let retiring = false
    // B449: what the port draws, and what its feeds that stay can give it.
    let planned = 0
    let arrives = 0
    let left = 0
    for (const id of f.graph.edgeOrder) {
      const ge = f.graph.edges[id]
      if (ge.to !== to.id || ge.toPort !== e.toPort) continue
      const from = ge.from !== undefined ? f.graph.nodes[ge.from] : undefined
      const rec = from !== undefined ? f.retiring?.[from.role] : undefined
      planned += ge.plannedRate ?? 0
      // Merged feeds of one port may each read the port's total (B140): the highest reading, not their sum.
      arrives = math.max(arrives, ge.measuredRate ?? 0)
      if (rec !== undefined && rec.node === from!.id) retiring = true
      else {
        live = true
        left += from !== undefined ? roomFor(f, from, ge) : math.huge
      }
    }
    if (retiring ? left < math.max(planned, arrives) * (1 - MIN_ACTIVE) || !live : !live && f.lostFeeds?.[`${e.to}.${e.toPort}`] !== undefined) out.push(e)
    else if (!lostOnly && relievesBottleneck(f, spec, e, to, chain)) out.push(e)
  }
  return out
}

/** The nodes that feed a lab array, directly or through other nodes (the science chain): one walk back from the labs. */
function labsChain(f: FactoryState): Record<string, boolean> {
  const into: Record<string, string[]> = {}
  for (const id of f.graph.edgeOrder) {
    const ge = f.graph.edges[id]
    if (ge.from !== undefined && ge.to !== undefined) (into[ge.to] ??= []).push(ge.from)
  }
  const out: Record<string, boolean> = {}
  const queue: string[] = []
  for (const id of f.graph.nodeOrder) if (f.graph.nodes[id].kind === "labs") {
    out[id] = true
    queue.push(id)
  }
  for (let i = 0; i < queue.length; i++) for (const from of into[queue[i]] ?? []) if (out[from] !== true) {
    out[from] = true
    queue.push(from)
  }
  return out
}

/**
 * D94 (user decision in-session 2026-12-05, P69: "bottleneck goes first"): a new provider of `e.item` for a built
 * consumer in the science chain that still lacks the item while a built provider of it already feeding the consumer
 * runs flat out: the reconciler's "undersized" root cause, measured. It restores supply like D92 and shares its
 * one-at-a-time urgent turn. b329r seed 44444: the parallel advanced-circuit block for the blue-pack row waited
 * 2.4 game-hours behind ten production goals and radars while the first block ran flat out.
 */
function relievesBottleneck(f: FactoryState, spec: GoalSpec, e: GoalSpec["edges"][number], to: NonNullable<ReturnType<typeof LG.nodeByRole>>, chain: { labs?: Record<string, boolean> }): boolean {
  if (!spec.nodes.some((n) => n.role === e.from) || LG.nodeByRole(f.graph, e.from)?.lifecycle === "built") return false
  if ((to.measured?.missing?.[e.item] ?? 0) < MIN_ACTIVE) return false
  let busy = false
  for (const id of f.graph.edgeOrder) {
    const ge = f.graph.edges[id]
    if (ge.to !== to.id || ge.item !== e.item || ge.from === undefined) continue
    const from = f.graph.nodes[ge.from]
    if (from !== undefined && from.lifecycle === "built" && flatOut(from)) busy = true
  }
  if (!busy) return false
  chain.labs ??= labsChain(f)
  return chain.labs[to.id] === true
}

/**
 * B330 / D92: which specs restore supply (`restoringEdges`), and the goals upstream of them that the restoring feed
 * needs: only along the chain into the restoring edges' sources (Codex review: following every input of a flagged goal
 * pulled unrelated upstream goals ahead of the queue too).
 */
export function restoresSupplyAll(f: FactoryState, specs: GoalSpec[]): boolean[] {
  const out = specs.map(() => false)
  const needed: Record<string, boolean> = {}
  const chain: { labs?: Record<string, boolean> } = {}
  for (let i = 0; i < specs.length; i++) {
    const r = restoringEdges(f, specs[i], chain)
    if (r.length === 0) continue
    // D94 (Codex review): a restoration whose goals failed (or were deferred) this often keeps its place in the queue,
    // like the robot rows (B271), or a failing one would take the first turn on every pass.
    let fails = 0
    // P80: a goal that waited for another goal's route (B316) did not fail.
    for (const g of f.goals) if ((g.status === "failed" || g.deferred === true) && g.busyWait !== true && g.nodes.some((n) => specs[i].nodes.some((m) => m.role === n.role))) fails++
    if (fails >= PRIORITY_MAX_FAILS) continue
    out[i] = true
    for (const e of r) needed[e.from] = true
  }
  for (let changed = true; changed; ) {
    changed = false
    for (let i = 0; i < specs.length; i++) {
      const s = specs[i]
      // A flagged spec's own nodes are needed when the restoring edge starts at one of them; a new upstream goal is
      // needed when it makes a role the chain needs. Either way, its nodes' inputs are needed next.
      let hit = false
      for (const n of s.nodes) if (needed[n.role] === true) hit = true
      if (!hit) continue
      if (!out[i]) {
        out[i] = true
        changed = true
      }
      for (const e of s.edges) {
        if (needed[e.to] !== true || needed[e.from] === true) continue
        needed[e.from] = true
        changed = true
      }
    }
  }
  return out
}

/**
 * B180 (m7-fresh6 seed 11, g111/g112): the parts building goals are still placing (route, module or pole-line ids), each
 * with its goal. A remedy that changed one of them under such a goal left that goal placing pieces no layout owned any
 * more (reported as orphans) and then blocked it on the new pieces; the remedy waits for the goal instead. A stalled
 * goal places nothing, so nothing waits for it (as in B52).
 * `growing`: asked for a growth. P137: a stalled growth no longer holds the others, but its pieces stay its own: nothing
 * ends it, and it goes on when its parts come.
 */
export function placingOwners(f: FactoryState, tick: number, stallTicks: number, buildOf: (this: void, plan: string) => { parts?: BuildParts; extraAdd?: { owner?: string }[] } | undefined, growing = false): Record<string, GoalId> {
  const out: Record<string, GoalId> = {}
  for (const g of f.goals) {
    if (!holdsPieces(tick, stallTicks, g, growing)) continue
    const b = g.plan !== undefined ? buildOf(g.plan) : undefined
    // A plan also lays again the routes it tunnels below, and completes a mine it shares (`extraAdd`).
    for (const e of [...(g.growBuild?.add ?? []), ...(g.rework?.add ?? []), ...(b?.extraAdd ?? [])]) if (e.owner !== undefined) out[e.owner] ??= g.id
    for (const id of [...(b?.parts?.routes ?? []), ...(b?.parts?.modules ?? [])]) out[id] ??= g.id
  }
  return out
}

/** Whether what goal `g` is placing is still its own (`placingOwners`). */
export function holdsPieces(tick: number, stallTicks: number, g: FactoryGoal, growing: boolean): boolean {
  return g.status === "building" && (!goalStalled(tick, stallTicks, g) || (growing && g.growth !== undefined))
}

/**
 * B518 (`di13fix` seed 98765, 8.2-9.4 h): the goal still building the route a "busy" connection (B316) met: one leaving
 * `from` first (its tap was refused), else one into `to` (its merge was). A growth, rework or repair names no edges, only
 * the pieces it re-places, so a search over the goals' edges missed it and took the first building goal instead: urgent
 * goal g143 waited for the mine whose belt growth g137 was re-laying, and an unrelated belt job was hurried (P80).
 * `planned`: the routes a goal's plan is still building.
 */
export function routeHolder(f: Pick<FactoryState, "goals" | "graph" | "layout">, g: FactoryGoal, from: string, to: string, planned: (this: void, plan: string) => string[]): FactoryGoal | undefined {
  let into: FactoryGoal | undefined
  for (const o of f.goals) {
    if (o === g || o.status !== "building") continue
    const ids: string[] = o.plan !== undefined ? [...planned(o.plan)] : []
    for (const e of [...(o.growBuild?.add ?? []), ...(o.rework?.add ?? [])]) if (e.owner !== undefined) ids.push(e.owner)
    for (const id of ids) {
      const r = f.layout.routes[id]
      if (r === undefined) continue
      if (r.from !== undefined && f.graph.nodes[r.from.module]?.role === from) return o
      if (into === undefined && f.graph.nodes[r.to.module]?.role === to) into = o
    }
  }
  return into
}

/**
 * B185 (user, 2026-11-11: solar buildings are made by machines): the stock rows (`stock:<item>`) a power goal's solar
 * fields wait for. A row waits while it is in the graph unbuilt or in another goal still to build; a stock the design
 * does not plan (its recipe not enabled yet) is waited for as `research:<item>` (B196, `locked`). `itemOf` maps an
 * entity to the item placing it.
 */
export function stockWaits(f: FactoryState, specs: GoalSpec[], spec: GoalSpec, itemOf: (this: void, entity: string) => string, locked?: (this: void, item: string) => boolean): string[] {
  const out: string[] = []
  for (const n of spec.nodes) {
    if (n.generator !== "solar-field") continue
    for (const e of n.def.entities) {
      const item = itemOf(e.name)
      // B196 (`m7-b193` seed 11, min 197): a building whose recipe is still locked has no stock row to wait for; the
      // goal started and its crew stalled placing solar panels nothing could make. It waits for the research instead.
      if (locked?.(item) === true) {
        if (out.indexOf(`research:${item}`) < 0) out.push(`research:${item}`)
        continue
      }
      const role = `stock:${item}`
      if (out.indexOf(role) >= 0) continue
      const built = LG.nodeByRole(f.graph, role)
      const planned = specs.some((s) => s !== spec && s.nodes.some((m) => m.role === role))
      if ((built !== undefined && built.lifecycle !== "built") || (built === undefined && planned)) out.push(role)
    }
  }
  return out
}

/** B547: a route a goal is still placing (`placing`: owner → goal) among `physical` or those that end at `module`.`port`. */
export function placingAtPort(routes: Record<string, { to: { module: string; port: string } }>, placing: Record<string, string>, module: string, port: string, physical: string[]): string | undefined {
  const owners: string[] = []
  for (const [k] of pairs(placing)) owners.push(k as string)
  owners.sort()
  for (const o of owners) {
    const r = routes[o]
    if (physical.indexOf(o) >= 0 || (r !== undefined && r.to.module === module && r.to.port === port)) return o
  }
  return undefined
}

/**
 * B545: whether goal `id`, whose leftover pieces must be planned again (`want`), may do so now. While another goal is
 * planned (`busy`) it asks for its turn as a deferred reroute does (B253): new plans wait for it. The one try after
 * `build-stuck-rounds` rounds was dropped when it met a plan in progress, and the count began again.
 */
export function rebuildTurn(f: FactoryState, id: string, want: boolean, busy: boolean, tick: number): boolean {
  const key = `build:${id}`
  if (want && busy) {
    ;(f.rerouteWaits ??= {})[key] ??= tick
    return false
  }
  if (f.rerouteWaits !== undefined) delete f.rerouteWaits[key]
  return want
}

/** B253: the first deferred reroute still holding new plans (keys older than `stall-ticks` are dropped), if any. */
export function rerouteWaiting(f: FactoryState, tick: number, stallTicks: number): string | undefined {
  const w = f.rerouteWaits
  if (w === undefined) return undefined
  const keys: string[] = []
  for (const [k] of pairs(w)) keys.push(k as string)
  keys.sort()
  let out: string | undefined
  for (const k of keys) {
    if (tick - w[k] >= stallTicks) delete w[k]
    else out ??= k
  }
  return out
}

/**
 * B558 (`c10fix` seed 222, 7.8-10.3 h): the goals still planning or building what `g` takes its inputs from, through any
 * depth, that do not go ahead of other builds yet. The oil complex of the robots' lubricant was urgent, the far oil field
 * that feeds it was not: its last seven trees waited 77 min and its pipes 66 more behind nearer jobs of equal priority,
 * with the whole robot chain built and idle.
 * B570 (user, in-session 2026-12-27: "Yes"): the growth of a module it takes from as well, and what feeds that module.
 */
export function feederGoals(f: Pick<FactoryState, "goals" | "graph">, g: FactoryGoal): FactoryGoal[] {
  const goals = f.goals
  const grows = (o: FactoryGoal): string | undefined => (o.growth !== undefined ? f.graph.nodes[o.growth.node]?.role : undefined)
  const suppliers = (o: FactoryGoal): string[] => {
    const from = o.edges.map((e) => e.from as string)
    if (o.growth !== undefined) for (const e of LG.edgesInto(f.graph, o.growth.node as never)) {
      const p = e.from !== undefined ? f.graph.nodes[e.from] : undefined
      if (e.kind === "belt" && p !== undefined) from.push(p.role)
    }
    return from
  }
  const out: FactoryGoal[] = []
  const seen: Record<string, boolean> = { [g.id]: true }
  const todo = [g]
  for (let i = 0; i < todo.length; i++) {
    for (const from of suppliers(todo[i])) {
      for (const o of goals) {
        if (seen[o.id] || (o.status !== "planning" && o.status !== "building") || (grows(o) !== from && !o.nodes.some((n) => n.role === from))) continue
        seen[o.id] = true
        todo.push(o)
        if (o.kind !== "power" && o.restores !== true && o.priority !== true && o.hurried !== true) out.push(o)
      }
    }
  }
  return out
}

/**
 * B285 (`acc8` seed 222): an in-place upgrade whose swap jobs are still open and that has made no progress (no swap or
 * clear finished) for `stallTicks` is stuck: its jobs wait for an item nobody makes, and as the active growth it holds
 * every other growth. The factory rolls it back.
 */
export function upgradeStalled(g: Pick<FactoryGoal, "progressTick" | "plannedTick" | "createdTick">, jobsOpen: boolean, tick: number, stallTicks: number): boolean {
  return jobsOpen && tick - (g.progressTick ?? g.plannedTick ?? g.createdTick) >= stallTicks
}

/**
 * B291 (`b289` seed 44444, 15.2-15.5 h): the plastic row n141's output lane was sealed, and its relocation waited for
 * goal g141, still building it after an hour short of plates. Meanwhile g169-g172, each a new goal for the row's
 * consumer, failed all four plans on the same sealed start: eight failures in a row stopped the soak. The held
 * providers (role → the goal they wait for): a hold ends when that goal is no longer planning or building, or after
 * twice `stall-ticks`.
 */
export function sealHeld(f: FactoryState, tick: number, stallTicks: number): Record<string, string> {
  const out: Record<string, string> = {}
  const holds = f.sealHolds
  if (holds === undefined) return out
  const active: Record<string, boolean> = {}
  for (const g of f.goals) if (g.status === "planning" || g.status === "building") active[g.id] = true
  const roles: string[] = []
  for (const [r] of pairs(holds)) roles.push(r as string)
  roles.sort()
  for (const r of roles) {
    const h = holds[r]
    if (active[h.goal] !== true || tick - h.tick >= 2 * stallTicks) delete holds[r]
    else out[r] = h.goal
  }
  return out
}

/** B577 review: a module that moved is no longer walled in: the holds of its output and its input ports end. */
export function dropHolds(f: Pick<FactoryState, "sealHolds">, role: string): void {
  const keys: string[] = []
  for (const [k] of pairs(f.sealHolds ?? {})) if (k === role || string.sub(k as string, 1, role.length + 1) === `${role}.`) keys.push(k as string)
  for (const k of keys) delete f.sealHolds![k]
}

/** B291/B577: the goal an edge waits for: its provider's output or its consumer's input port is walled in (`sealHeld`). */
function heldEdge(e: { from: string; to: string; toPort?: string }, held: Record<string, string>): string | undefined {
  return held[e.from] ?? held[CS.portKey(e.to, e.toPort ?? "")]
}

/**
 * B659 (user, in-session 2027-01-01: "yes", to keep a module that is still feeding something when only a new connection
 * can't get out): whether built producer `id` has a built belt or pipe to a built module, or a chest the crew takes from.
 * `full31-two` seed 3333, 490 min: a refinery was torn down for a gas burner's pipe while it fed a plastic plant.
 */
export function feedsBuilt(graph: LG.LogicalGraph, id: string): boolean {
  if (LG.crewTakes(graph.nodes[id]) > 0) return true
  return LG.edgesFrom(graph, id).some((e) => e.kind === "belt" && e.builtTick !== undefined && graph.nodes[e.to]?.lifecycle === "built")
}

/** B291: why a spec waits for a walled-in module (`sealHeld`), if one feeds it or is fed by it. */
export function heldBy(spec: Pick<GoalSpec, "kind" | "edges">, held: Record<string, string>): string | undefined {
  // B323 (Codex review of B316): any kind with edges. A busy hold comes from any goal's route failure (a power goal's
  // fuel route from a source whose route a production goal is still building), and only production and mall waited.
  // Growths still don't wait (B291 test): they reroute built routes and are retried on their own schedule.
  if (spec.kind === "grow") return undefined
  for (const e of spec.edges) {
    const goal = heldEdge(e, held)
    if (goal !== undefined) return held[e.from] !== undefined ? `${e.from}'s sealed output moves after goal ${goal} (B291)` : `${e.to}'s walled-in ${e.toPort} moves after goal ${goal} (B577)`
  }
  return undefined
}

/** P122: what built node `n` can give now: its machines' output, less where the modules feeding it cannot supply that. */
function givesNow(f: FactoryState, n: LG.LogicalNode): number {
  if (n.item === undefined) return 0
  const full = LG.rateIn(n.capacity.outputs, n.item)
  let share = 1
  for (const need of n.capacity.inputs) {
    if (need.perSecond <= 1e-6) continue
    let fed = false
    let arrives = 0
    // Each feeder once, however many belts it has here (review): what it makes less what its other consumers are planned.
    const own: Record<string, number> = {}
    const feeders: string[] = []
    for (const id of f.graph.edgeOrder) {
      const e = f.graph.edges[id]
      if (e === undefined || e.kind !== "belt" || e.to !== n.id || e.item !== need.item || e.from === undefined || f.graph.nodes[e.from] === undefined) continue
      if (own[e.from] === undefined) feeders.push(e.from)
      own[e.from] = (own[e.from] ?? 0) + e.plannedRate
    }
    for (const id of feeders) {
      fed = true
      arrives += math.max(0, LG.rateIn(f.graph.nodes[id].capacity.outputs, need.item) - (booked(f, id, need.item) - own[id]))
    }
    // An input no belt brings is the crew's (or a pipe's): it says nothing about room.
    if (fed) share = math.min(share, arrives / need.perSecond)
  }
  return full * share
}

/** P122: what the belts out of node `id` are planned to carry of `item`, and what the crew takes of it (P136). */
function booked(f: FactoryState, id: string, item: string): number {
  const n = f.graph.nodes[id]
  let sum = n !== undefined && n.item === item ? LG.crewTakes(n) : 0
  for (const eid of f.graph.edgeOrder) {
    const e = f.graph.edges[eid]
    if (e !== undefined && e.kind === "belt" && e.from === id && e.item === item) sum += e.plannedRate
  }
  return sum
}

/**
 * P122 (user, in-session 2026-12-27: "can't we just make it so the growth is required to happen first before assigning to
 * the plan"): a production or mall goal whose supplier cannot carry it yet waits until the supplier has grown. `c3fix`
 * seed 46464 connected two circuit rows (7.2/s) to a 5/s copper smelter at 7.5 h while its growth stood last in the queue;
 * it never grew. `why`: what each spec waits for. `limits`: the goals waited for (growths, new mines) take their waiting goals' rank (P94).
 * `priority`: the priority builds that can start (`priorityGoals`). What any goal with a priority build in it waits for takes
 * its place in the queue too (user, in-session 2026-12-27: "robots should still keep priority"; `c6first` seed 3891760 left
 * four robot rows behind a steel growth last in line).
 * Only while something that adds supply is pending or building: a growth of the supplier or of a module feeding it, or
 * another goal's belt into either. A growth that keeps failing (`maxFails`) is not waited for; the next design gives the
 * row another supplier (B227). Two goals never wait for each other.
 * `late`: per spec, its suppliers that are waited for (`splitLate`).
 */
export function growthFirst(f: FactoryState, specs: GoalSpec[], failed: (this: void, role: string) => number, maxFails: number, limits?: number[], priority?: boolean[], restoring?: boolean[]): { why: (string | undefined)[]; late: Record<string, boolean>[]; limits?: number[]; priority: boolean[]; restoring: boolean[] } {
  const growing: Record<string, boolean> = {}
  for (const g of f.goals) if (g.growth !== undefined && (g.status === "planning" || g.status === "building")) growing[g.growth.node] = true
  const why: (string | undefined)[] = []
  const late: Record<string, boolean>[] = specs.map(() => ({}))
  const roles = priorityRoles(f.graph, specs, (item) => partWanted(f, item))
  const after: number[][] = []
  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i]
    after.push([])
    if (spec.kind !== "production" && spec.kind !== "mall") continue
    const adds: Record<string, number> = {}
    const roles: string[] = []
    for (const e of spec.edges) {
      if (LG.nodeByRole(f.graph, e.from)?.item !== e.item) continue
      if (adds[e.from] === undefined) roles.push(e.from)
      adds[e.from] = (adds[e.from] ?? 0) + e.rate
    }
    for (const role of roles) {
      const n = LG.nodeByRole(f.graph, role)
      if (n === undefined || n.item === undefined || (n.lifecycle !== "built" && growing[n.id] !== true)) continue
      const chain: Record<string, boolean> = { [role]: true }
      let busy = growing[n.id] === true
      for (const id of f.graph.edgeOrder) {
        const e = f.graph.edges[id]
        const from = e !== undefined && e.kind === "belt" && e.to === n.id && e.from !== undefined ? f.graph.nodes[e.from] : undefined
        if (from === undefined) continue
        chain[from.role] = true
        if (growing[from.id] === true) busy = true
      }
      // A growth counts in `capacity` from its start: until it is built the row waits.
      if (!busy && booked(f, n.id, n.item) + adds[role] <= givesNow(f, n) * 1.02) continue
      let pending = busy
      for (let j = 0; j < specs.length; j++) {
        // B627: nor does the ready part of a split goal wait for its other part.
        if (j === i || (spec.split === "ready" && j === i + 1)) continue
        const other = specs[j]
        const gr = other.growth
        const helps = gr !== undefined ? chain[gr.role] === true && (gr.upgrade === true || (gr.units >= 1 && failed(gr.role) < maxFails)) : other.edges.some((e) => chain[e.to] === true)
        if (!helps) continue
        pending = true
        after[i].push(j)
      }
      if (pending) late[i][role] = true
      if (pending && why[i] === undefined) why[i] = `${role} grows first (P122)`
    }
  }
  const loops = (i: number): boolean => {
    const seen: Record<number, boolean> = {}
    const todo = [...after[i]]
    while (todo.length > 0) {
      const j = todo.pop()!
      if (j === i) return true
      if (seen[j]) continue
      seen[j] = true
      if (why[j] !== undefined) for (const k of after[j]) todo.push(k)
    }
    return false
  }
  const free: number[] = []
  for (let i = 0; i < specs.length; i++) if (why[i] !== undefined && loops(i)) free.push(i)
  for (const i of free) why[i] = undefined
  const rank = limits === undefined ? undefined : [...limits]
  // Down the chain: a row may wait for a mine whose goal waits for a growth of its own.
  const first = specs.map((s, i) => priority?.[i] === true || (why[i] !== undefined && s.nodes.some((n) => roles[n.role] === true)))
  const urgent = specs.map((_s, i) => restoring?.[i] === true)
  let raised = true
  while (raised) {
    raised = false
    for (let i = 0; i < specs.length; i++) if (why[i] !== undefined) for (const j of after[i]) {
      if (rank !== undefined && rank[j] < rank[i]) {
        rank[j] = rank[i]
        raised = true
      }
      if (first[i] && !first[j]) {
        first[j] = true
        raised = true
      }
      if (urgent[i] && !urgent[j]) {
        urgent[j] = true
        raised = true
      }
    }
  }
  return { why, late, limits: rank, priority: first, restoring: urgent }
}

/**
 * B627, B593 (user, in-session 2026-12-30): what a goal waits for holds only the rows that need it. `approved-rand` seed
 * 7718665: the second blue row shared a goal with processing units, whose acid row had to grow first, and stood unplanned
 * from 600 to 820 min. A goal with a late supplier (`first`: `growthFirst` of these specs) or a walled-in port (`held`:
 * `sealHeld`, B442) becomes two, one after the other: what is ready, and the rest, which waits as before. A connection
 * waits when its supplier is late, its port is walled in or a module at its end waits; a new module when one of its inputs
 * waits, or all that it feeds (one with a chest for the crew has that to feed too). `coPlan` (B233): a provider planned
 * with its consumer waits with it. Only production and mall goals part from modules: a power plant or lab array is one.
 */
export function splitLate(specs: GoalSpec[], first: Pick<ReturnType<typeof growthFirst>, "why" | "late">, held: Record<string, string>, coPlan: Record<string, string> = {}): GoalSpec[] {
  const out: GoalSpec[] = []
  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i]
    const grows = first.why[i] !== undefined ? first.late[i] : {}
    const waits = spec.kind === "grow" ? {} : waitingPart(spec, (e) => grows[e.from] === true || heldEdge(e, held) !== undefined, coPlan)
    const stays = (e: GoalSpec["edges"][number]): boolean => waits[`edge ${e.role}`] === true
    const nodes = spec.nodes.filter((n) => waits[n.role] !== true)
    const edges = spec.edges.filter((e) => !stays(e))
    const parts = nodes.length + edges.length > 0 && edges.length < spec.edges.length
    if (!parts || (nodes.length < spec.nodes.length && spec.kind !== "production" && spec.kind !== "mall")) {
      out.push(spec)
      continue
    }
    // Copies: the specs belong to the cached design. A technology no module asks for is the whole goal's (D36, B19).
    const asked = (of: GoalSpec["nodes"], tech: string): boolean => of.some((n) => n.def.requiresTech.indexOf(tech) >= 0)
    const techs = (of: GoalSpec["nodes"]): string[] => spec.techs.filter((t) => asked(of, t) || !asked(spec.nodes, t))
    const rest = spec.nodes.filter((n) => waits[n.role] === true)
    out.push({ ...spec, nodes, edges, techs: techs(nodes), split: "ready" })
    out.push({ ...spec, nodes: rest, edges: spec.edges.filter((e) => stays(e)), techs: techs(rest), split: "rest" })
  }
  return out
}

/**
 * How often the growth of a role failed, for `growthFirst`. One of a module whose own build is stalled is not waited for
 * either: that may wait for the very goal asking (B571 review).
 */
export function growFails(f: FactoryState, tick: number, stallTicks: number, maxFails: number): (this: void, role: string) => number {
  return (r) => (nodeGoalStalled(f, tick, stallTicks, LG.nodeByRole(f.graph, r)?.id ?? "") ? maxFails : CS.value(f.constraints, "growFails", r) ?? 0)
}

/** The design's goals as they can start now: what waits apart from what is ready (`splitLate`). */
export function startable(f: FactoryState, specs: GoalSpec[], tick: number, stallTicks: number, maxFails: number): GoalSpec[] {
  return splitLate(specs, growthFirst(f, specs, growFails(f, tick, stallTicks, maxFails), maxFails), sealHeld(f, tick, stallTicks), f.coPlan)
}

/** `splitLate`: the module roles of `spec` that wait, and its connections as `edge <role>`. */
function waitingPart(spec: GoalSpec, late: (this: void, e: GoalSpec["edges"][number]) => boolean, coPlan: Record<string, string>): Record<string, boolean> {
  const waits: Record<string, boolean> = {}
  for (const e of spec.edges) if (late(e)) waits[`edge ${e.role}`] = true
  let more = true
  while (more) {
    more = false
    for (const n of spec.nodes) {
      if (waits[n.role]) continue
      let input = false
      let feeds = 0
      let open = 0
      for (const e of spec.edges) {
        const w = waits[`edge ${e.role}`] === true
        if (e.to === n.role && w) input = true
        if (e.from !== n.role) continue
        feeds++
        if (!w) open++
      }
      if (!input && (feeds === 0 || open > 0 || n.crew !== undefined) && waits[coPlan[n.role] ?? ""] !== true) continue
      waits[n.role] = true
      for (const e of spec.edges) if (e.from === n.role || e.to === n.role) waits[`edge ${e.role}`] = true
      more = true
    }
  }
  return waits
}

/**
 * B465: while the goals' search (D62) finds no ground for a new mine or pumpjack field, the production modules that can
 * only be fed by it wait with it, and those fed only by them. `exploreHolds` holds just the goal with the field itself;
 * the oil complex behind it, a goal of its own, was built without its crude pipe and later rows were planned on its gas
 * (`xx95p97` seed 1212121, 5.2 h; 23 of 140 games had such a complex). A module with one other feed for that port goes
 * on, as does the rest of the goal. Fuel does not count (the crew can bring it). Returns the roles left out in `held`, and
 * whether the goals ask for a new source at all (`wanted`, B521).
 */
export function trimUnsourced(f: Pick<FactoryState, "graph" | "explore">, specs: GoalSpec[]): { specs: GoalSpec[]; held: string[]; wanted: boolean } {
  const ex = f.explore
  const held: string[] = []
  if (ex === undefined || ex.ahead === true) return { specs, held, wanted: false }
  const out: Record<string, boolean> = {}
  const wanted: Record<string, boolean> = {}
  const edges: GoalSpec["edges"] = []
  for (const spec of specs) {
    for (const e of spec.edges) edges.push(e)
    for (const n of spec.nodes) {
      if (LG.nodeByRole(f.graph, n.role) !== undefined) continue
      if (n.item === ex.resource && (n.generator === "mining-outpost" || n.generator === "pumpjack-field")) {
        // Only a source the search holds: one in another kind's goal still plans.
        if (spec.kind === ex.kind) out[n.role] = true
      } else if (spec.kind === "production") wanted[n.role] = true
    }
  }
  let changed = next(out)[0] !== undefined
  if (!changed) return { specs, held, wanted: false }
  while (changed) {
    changed = false
    // Per input port of a module not built yet: whether any of its feeds can come.
    const fed: Record<string, boolean> = {}
    for (const e of edges) if (wanted[e.to] && e.toPort !== "in-fuel") fed[`${e.to}|${e.toPort}`] = fed[`${e.to}|${e.toPort}`] === true || out[e.from] !== true
    for (const e of edges) {
      if (!wanted[e.to] || fed[`${e.to}|${e.toPort}`] !== false) continue
      wanted[e.to] = false
      out[e.to] = true
      held.push(e.to)
      changed = true
    }
  }
  if (held.length === 0) return { specs, held, wanted: true }
  held.sort()
  const waits: Record<string, boolean> = {}
  for (const r of held) waits[r] = true
  // Copies: the specs belong to the cached design. A goal left with nothing to build is dropped.
  const left: GoalSpec[] = []
  for (const spec of specs) {
    if (spec.kind === "grow") {
      left.push(spec)
      continue
    }
    const nodes = spec.nodes.filter((n) => waits[n.role] !== true)
    const kept = spec.edges.filter((e) => waits[e.from] !== true && waits[e.to] !== true)
    if (nodes.length === spec.nodes.length && kept.length === spec.edges.length) left.push(spec)
    else if (nodes.length > 0 || kept.length > 0) left.push({ ...spec, nodes, edges: kept })
  }
  return { specs: left, held, wanted: true }
}

/**
 * B300 (acc11 seed 3333): the battery rows feeding the robot row were planned at 11 h but built at 15 h, their place
 * jobs queued behind ~1,900 others of the same priority. A priority build (`priority-builds.ts`) gets this much more
 * (below power's). D88 (user-approved 2026-12-01); the value is an agent guess in the M7 report's magic numbers.
 */
export const PRIORITY_JOB_BONUS = 5

/** P78: how far above other builds a relieving growth's jobs go (agent value, as `PRIORITY_JOB_BONUS`; below power's). */
export const RELIEF_JOB_BONUS = 5

/**
 * P78 (user decision in-session 2026-12-21): the build priority of a growth's jobs. A growth of a producer that runs
 * flat out while a built consumer still lacks its item goes ahead of other builds, below power, whatever its size (user,
 * in-session 2026-12-30, B528: 57 growths of the science rows of over 80 pieces waited, 14 min in the median, 90 at worst). `fx10` seed 11: the
 * steel column's 47-piece growth waited 3.1 game-hours behind a 2511-piece build of the same priority while the blue
 * line's engine row lacked steel 60-100% of the time.
 */
export function growthPriority(f: { graph: FactoryState["graph"] }, node: string, build: number, power: number): number {
  const n = f.graph.nodes[node] as (typeof f.graph.nodes)[string] | undefined
  if (n === undefined || !flatOut(n)) return build
  for (const id of f.graph.edgeOrder) {
    const e = f.graph.edges[id]
    if (e.from !== node || e.item === undefined) continue
    const to = f.graph.nodes[e.to]
    if (!LG.runs(to) || (to!.measured?.missing?.[e.item] ?? 0) < MIN_ACTIVE) continue
    return math.max(build, math.min(build + RELIEF_JOB_BONUS, power - 1))
  }
  return build
}

/**
 * B442 (user, in-session 2026-12-22; `mf23` seed 222 g203): the edges a goal goes on with when a plan found others that may
 * only start or merge on another goal's unbuilt route (`busy`, by role): an urgent ore link waited two hours for a plate
 * link it had nothing to do with. The design asks for the ones left out again. Undefined when nothing is left to build, or
 * when one of them reaches a module of this goal (a new module would be built without its input or outlet).
 */
export function withoutBusyEdges(g: { nodes: { role: string }[]; edges: FactoryGoal["edges"] }, busy: Record<string, boolean>): FactoryGoal["edges"] | undefined {
  const own: Record<string, boolean> = {}
  for (const n of g.nodes) own[n.role] = true
  const left: FactoryGoal["edges"] = []
  for (const e of g.edges) {
    if (busy[e.role] !== true) left.push(e)
    else if (own[e.from] || own[e.to]) return undefined
  }
  return left.length > 0 && left.length < g.edges.length ? left : undefined
}

/**
 * P80 (user decision in-session 2026-12-22): the build priority of a goal's jobs. A goal that restores a lost supply or
 * relieves the measured bottleneck (D92/D94), and one such a goal waits for (`hurried`), goes ahead of other builds,
 * below power. Before, an urgent goal only started first: its pieces then waited their turn (B418). A roboport goes
 * before them (B643: four in stock waited 1.8 h while the 172 robots they would have linked to the base stood idle).
 */
export function goalPriority(g: Pick<FactoryGoal, "restores" | "hurried" | "priority" | "limits"> & { kind?: FactoryGoal["kind"] }, build: number, power: number): number {
  // B643 (user, in-session 2026-12-31): a roboport is a few pieces, and every robot of the networks it joins places the rest.
  if (g.kind === "robots") return power - 1
  if (g.restores !== true && g.hurried !== true) return g.priority === true ? build + PRIORITY_JOB_BONUS : limitPriority(build, g.limits ?? 0)
  return math.min(build + math.max(RELIEF_JOB_BONUS, g.priority === true ? PRIORITY_JOB_BONUS : 0), power - 1)
}

/** The parts of a goal's build that carry job ids, and the priority of the jobs still to be made. */
export interface HurriedBuild {
  priority?: number
  clearJobs?: number[]
  placeJobs?: number[]
  poleJobs?: number[]
  upgradeJobs?: number[]
}

/** Raises the jobs of build `b`, and those it will still make, to `priority`; returns how many. */
export function raiseBuild(jobs: Record<number, { status: string; priority: number } | undefined>, priority: number, b: HurriedBuild | undefined): number {
  return hurryGoal(jobs, {}, priority, undefined, b)
}

/** P80: raises the jobs a building goal has on the board, and those it will still make, to `priority`; returns how many. */
export function hurryGoal(jobs: Record<number, { status: string; priority: number } | undefined>, g: Pick<FactoryGoal, "hurried">, priority: number, plan: HurriedBuild | undefined, grow?: HurriedBuild): number {
  g.hurried = true
  let n = 0
  // Two arguments, not a list: a list with an undefined entry is a sparse Lua table.
  const raise = (b: HurriedBuild | undefined): void => {
    if (b === undefined) return
    if ((b.priority ?? 0) < priority) b.priority = priority
    for (const ids of [b.clearJobs ?? [], b.placeJobs ?? [], b.poleJobs ?? [], b.upgradeJobs ?? []]) {
      for (const id of ids) {
        const j = jobs[id]
        if (j === undefined || j.status === "done" || j.status === "failed" || j.priority >= priority) continue
        j.priority = priority
        n++
      }
    }
  }
  raise(plan)
  raise(grow)
  return n
}

/**
 * B558, B570: what an urgent goal or one of the robot chain (D88) takes its inputs from (`feederGoals`) goes ahead of other
 * builds with it, however that work was started. `buildOf`: a plan's build.
 */
export function hurryFeeders(f: Pick<FactoryState, "goals" | "graph">, jobs: Record<number, { status: string; priority: number } | undefined>, build: number, power: number, buildOf: (this: void, plan: NonNullable<FactoryGoal["plan"]>) => HurriedBuild | undefined, say: (this: void, text: string) => void): void {
  for (const first of f.goals) {
    if ((first.status !== "planning" && first.status !== "building") || (first.restores !== true && first.priority !== true)) continue
    for (const by of feederGoals(f, first)) {
      const n = hurryGoal(jobs, by, goalPriority({ restores: true }, build, power), by.plan !== undefined ? buildOf(by.plan) : undefined, by.growBuild)
      say(`goal ${by.id} goes ahead of other builds: goal ${first.id} takes its output (B558, ${n} jobs raised)`)
    }
  }
}

/** What a build counts its jobs by: those `hurryGoal` raises, what its poles wait for, and the swaps under its taps. */
type CountedBuild = HurriedBuild & { poleWait?: { blockers: number[] }; tapSwaps?: Record<number, number> }

/**
 * B569: every job goal `g` counts on, its plan's `build` included. The job board keeps them while the goal is open. Its own list
 * lacked the replacement poles, what they wait for and a reroute's pick-ups: a failed pole job was deleted 1800 ticks
 * after its end, the very tick its retry was due, and a job that is gone reads as done, so the old line went first.
 */
export function goalJobs(g: Pick<FactoryGoal, "growBuild" | "rework">, build: CountedBuild | undefined): number[] {
  const out: number[] = []
  const add = (ids: number[] | undefined): void => {
    for (const id of ids ?? []) out.push(id)
  }
  const all = (b: CountedBuild | undefined): void => {
    add(b?.clearJobs)
    add(b?.placeJobs)
    add(b?.poleJobs)
    add(b?.upgradeJobs)
    add(b?.poleWait?.blockers)
    for (const [, id] of pairs(b?.tapSwaps ?? {})) out.push(id)
  }
  all(build)
  all(g.growBuild)
  add(g.rework?.clearJobs)
  return out
}

/**
 * P105 (user, in-session 2026-12-24; B517, `ch10fixb` seed 11): whether power is short: the built plants deliver at least
 * `share` of what they can with the fuel and water they get, or a built module's grid gives it too little.
 * Always true with `share` 0 (off), without a measured plant, or before anything is built.
 *
 * B642 (user, in-session 2026-12-31: "yes fix the power alarm and roboports"): a module that is off the grid does not count:
 * more plants do not help it, its pole does. `skip639` seed 1459426: one new pump row without a pole put 1,600 solar panels
 * and accumulators before everything else for three hours, with the plants at 13-48%.
 */
export function powerShort(f: { graph: FactoryState["graph"] }, share: number): boolean {
  if (share <= 0) return true
  let can = 0
  let gives = 0
  for (const id of f.graph.nodeOrder) {
    const n = f.graph.nodes[id]
    if (n === undefined || n.lifecycle !== "built") continue
    if (n.kind !== "power") {
      if ((n.measured?.lowPower ?? 0) >= MIN_ACTIVE) return true
      continue
    }
    if (n.measured === undefined) continue
    const dry = (n.measured.states?.unfuelled ?? 0) + (n.measured.states?.starved ?? 0)
    can += LG.rateIn(n.capacity.outputs, "electricity") * math.max(0, 1 - dry)
    gives += LG.rateIn(n.measured.outputs, "electricity")
  }
  return can <= 0 || gives >= share * can
}

/** P105: the priority of a power build's jobs: before all others while power is short, else a plain build's. */
export function powerPriority(f: { graph: FactoryState["graph"] }, share: number, build: number, power: number): number {
  return powerShort(f, share) ? power : build
}

/**
 * B566 (user, in-session 2026-12-27: one rule instead of one per path): the priority of work on what node `n` (or a node of
 * `role` the graph no longer has) makes: power and its fuel as `powerPriority` says, anything else `other`. For placing and
 * picking up alike: a power growth placed its pieces at power's priority once pick-ups made at a plain build's were done.
 */
export function servingPriority(f: { graph: FactoryState["graph"] }, n: LG.LogicalNode | undefined, role: string, share: number, power: number, other: number): number {
  return servesPower(n, role) ? math.max(other, powerPriority(f, share, other, power)) : other
}

/**
 * The priority of the jobs that make built node `n` bigger, by units or by an in-place upgrade alike (B598): how far it
 * limits science (P95), or P78's when `n` runs flat out while a consumer lacks its item; power's for power and its fuel.
 * Asked before `n` counts for its new size.
 */
export function growJobPriority(f: FactoryState, n: LG.LogicalNode, c: Pick<Config, "factoryBuildPriority" | "powerFirstShare">): number {
  const build = c.factoryBuildPriority
  const other = math.max(growthPriority(f, n.id, build, POWER_JOB_PRIORITY), limitPriority(build, limitOf(f, n.role)))
  return servingPriority(f, n, n.role, c.powerFirstShare, POWER_JOB_PRIORITY, other)
}

/**
 * Priority of refuelling burners the power depends on, and (B111) of every build that restores the power supply: a power
 * goal, or the growth of a steam block or its fuel supply. At the build priority such a build was preempted by the
 * very refuels its shortage caused, for hours (fixed seed 222).
 */
export const POWER_JOB_PRIORITY = 100

/** B566: the same for a single piece put back at `x`, `y`: by the module it stands in, or those its belt or pipe feeds, the lines tapping it included. */
export function piecePriority(f: Pick<FactoryState, "graph" | "layout"> | undefined, x: number, y: number, share: number, power: number, other: number): number {
  if (f === undefined) return other
  const tx = math.floor(x)
  const ty = math.floor(y)
  const line = f.layout.routeOcc[tkey(tx, ty)]
  const ids = line !== undefined
    ? tapTree(f.layout, [line]).map((r) => f.layout.routes[r].to.module)
    : f.layout.modules.filter((m) => rectContains(m.rect, tx, ty)).map((m) => m.id)
  let best = other
  for (const id of ids) {
    const n = f.graph.nodes[id]
    if (n !== undefined) best = math.max(best, servingPriority(f, n, n.role, share, power, other))
  }
  return best
}

/**
 * P105: once power is short, the power builds under way go first too; B642: once it no longer is, their open jobs go back to
 * what they would have had. Returns how many jobs were raised (below 0: put back).
 */
export function raisePower(f: FactoryState, share: number, jobs: Record<number, { status: string; priority: number } | undefined>, build: number, power: number, buildOf: (this: void, plan: NonNullable<FactoryGoal["plan"]>) => HurriedBuild | undefined): number {
  const goals = f.goals.filter((g) => g.status === "building" && (g.kind === "power" || (g.growth !== undefined && isPower(f, g.growth.node))))
  if (goals.length === 0) return 0
  let n = 0
  if (!powerShort(f, share)) {
    for (const g of goals) {
      const node = g.growth !== undefined ? f.graph.nodes[g.growth.node] : undefined
      const to = node !== undefined ? growJobPriority(f, node, { factoryBuildPriority: build, powerFirstShare: share }) : build
      n -= lowerBuild(jobs, power, to, g.plan !== undefined ? buildOf(g.plan) : undefined) + lowerBuild(jobs, power, to, g.growBuild)
    }
    return n
  }
  // Not `hurried`: that mark puts a goal at a restored supply's priority, below power's.
  for (const g of goals) n += hurryGoal(jobs, {}, power, g.plan !== undefined ? buildOf(g.plan) : undefined, g.growBuild)
  return n
}

/**
 * P153 (user, in-session 2027-01-01): every build under way gets the priority the same rules give it now, when that is higher.
 * It was set once, at the start: seed 222's engine growth started before the blue rows lacked engines and took 149 min. `specs`:
 * the goals still waiting, for a supplier that is built before its consumer starts. Returns the goals raised, with their jobs.
 */
export function raiseBuilds(f: FactoryState, specs: GoalSpec[], jobs: Record<number, { status: string; priority: number } | undefined>, c: Pick<Config, "factoryBuildPriority" | "powerFirstShare">, buildOf: (this: void, plan: NonNullable<FactoryGoal["plan"]>) => HurriedBuild | undefined): { id: string; priority: number; jobs: number }[] {
  const out: { id: string; priority: number; jobs: number }[] = []
  // Power's own goes up and down with the supply: `raisePower`.
  const goals = f.goals.filter((g) => g.status === "building" && g.kind !== "power")
  const scores = limitScores(f, [...goals.map((g) => ({ kind: g.kind, nodes: g.nodes, edges: g.edges })), ...specs])
  for (let i = 0; i < goals.length; i++) {
    const g = goals[i]
    const node = g.growth !== undefined ? f.graph.nodes[g.growth.node] : undefined
    const to = math.max(
      goalPriority({ kind: g.kind, restores: g.restores, hurried: g.hurried, priority: g.priority, limits: node === undefined ? scores[i] : 0 }, c.factoryBuildPriority, POWER_JOB_PRIORITY),
      node !== undefined ? growJobPriority(f, node, c) : 0,
    )
    const n = hurryGoal(jobs, {}, to, g.plan !== undefined ? buildOf(g.plan) : undefined, g.growBuild)
    if (n > 0) out.push({ id: g.id, priority: to, jobs: n })
  }
  return out
}

/** B642: puts the open jobs of build `b` that are at `from`, and those it will still make, back to `to`; returns how many. */
function lowerBuild(jobs: Record<number, { status: string; priority: number } | undefined>, from: number, to: number, b: HurriedBuild | undefined): number {
  if (b === undefined) return 0
  let n = 0
  if (b.priority === from) b.priority = to
  for (const ids of [b.clearJobs ?? [], b.placeJobs ?? [], b.poleJobs ?? [], b.upgradeJobs ?? []]) {
    for (const id of ids) {
      const j = jobs[id]
      if (j === undefined || j.status !== "open" || j.priority !== from) continue
      j.priority = to
      n++
    }
  }
  return n
}

function isPower(f: FactoryState, node: string): boolean {
  const n = f.graph.nodes[node]
  return n !== undefined && servesPower(n, n.role)
}
