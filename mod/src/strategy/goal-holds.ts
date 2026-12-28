// M7c: when a goal holds up others (goal ordering, B52/B98 growth waits) and when it no longer may. Pure: plain factory
// state only (split out of `factory.ts`, whose compiled chunk sits at the Lua locals limit).

import type { BuildParts } from "../planner/build-list"
import { rectContains, tkey } from "../planner/grid"
import { tapTree } from "../planner/layout"
import * as LG from "../planner/logical"
import type { GoalId } from "../shared/ids"
import { limitPriority } from "./bottleneck"
import type { GoalSpec } from "./design"
import type { FactoryGoal, FactoryState } from "./factory"
import { servesPower } from "./node-facts"
import { flatOut, MIN_ACTIVE } from "./reconcile"

export { tapSplitters, uses } from "./stock-yield"
export { byLimit, limitOf, limitPriority, limitScores, trackLimits } from "./bottleneck"

/**
 * M7c (user-approved 2026-11-02): a building goal that has placed nothing for `stallTicks`. Growths stop waiting for it
 * (B52/B98 in `startGrow`), so the ones that would unblock it may start (seed 11: the blue line waited ~6 game-hours on
 * 3 pumpjacks needing steel, while the iron mine feeding its steel waited for it). It keeps its kind's ordering lock.
 */
export function goalStalled(tick: number, stallTicks: number, g: FactoryGoal | undefined): boolean {
  if (g === undefined || g.status !== "building") return false
  return tick - (g.progressTick ?? g.plannedTick ?? g.createdTick) >= stallTicks
}

/** M7c: whether the goal building graph node `id` is stalled (`goalStalled`). */
export function nodeGoalStalled(f: FactoryState, tick: number, stallTicks: number, id: string): boolean {
  const goal = f.graph.nodes[id]?.goal
  return goal !== undefined && goalStalled(tick, stallTicks, f.goals.find((g) => g.id === goal))
}

/** M7c: whether `spec` feeds an input of a module still being built that no edge of the graph feeds now. */
export function feedsBuilding(f: FactoryState, spec: GoalSpec, stalled = false): boolean {
  for (const e of spec.edges) {
    const to = LG.nodeByRole(f.graph, e.to)
    // B198: with a production goal stalled, an unfed input of a built module counts too (see `feedsBuildingAll`).
    if (to === undefined || !(to.lifecycle === "building" || (stalled && to.lifecycle === "built"))) continue
    let fed = false
    for (const id of f.graph.edgeOrder) {
      const ge = f.graph.edges[id]
      if (ge.to === to.id && ge.toPort === e.toPort) fed = true
    }
    if (!fed) return true
  }
  return false
}

/**
 * B198 (`m7-b197` seed 3333, min 330): `feedsBuilding` for every spec. While a production goal is stalled, a goal that
 * restores an input nothing feeds on a built module may start too, and so may the goals upstream of one that may (a
 * chain is split into layer goals: the mine's goal has no edge of its own). The steel column's iron supplier was torn
 * down (B51); its replacement chain waited for the oil complex, whose refinery craft waited for that steel.
 */
export function feedsBuildingAll(f: FactoryState, specs: GoalSpec[], stalled: boolean): boolean[] {
  return upstreamOf(specs, specs.map((s) => s.kind === "production" && feedsBuilding(f, s, stalled)))
}

/** `out` with the production specs upstream of a flagged one flagged too. */
function upstreamOf(specs: GoalSpec[], out: boolean[]): boolean[] {
  for (let changed = true; changed; ) {
    changed = false
    for (let i = 0; i < specs.length; i++) {
      if (out[i] || specs[i].kind !== "production") continue
      const roles: Record<string, boolean> = {}
      for (const n of specs[i].nodes) roles[n.role] = true
      for (let j = 0; j < specs.length && !out[i]; j++) {
        if (out[j] && specs[j].edges.some((e) => roles[e.from] === true)) out[i] = true
      }
      if (out[i]) changed = true
    }
  }
  return out
}

/**
 * B450 (`uc27`, `uf27` seed 3333, 5.2 h to the end): the production specs a stalled power goal waits for: the stock rows
 * of the buildings its solar fields lack, and everything upstream of them. The field waited for five accumulators, their
 * batteries for a battery row, and that row, like all production, for the power goal; the crew idled for 10 game-hours.
 * These pass a stalled power goal (`feedsBuilding`); other production still waits for it.
 */
export function feedsStalledPower(f: FactoryState, specs: GoalSpec[], tick: number, stallTicks: number, itemOf: (this: void, entity: string) => string): boolean[] {
  const stock: Record<string, boolean> = {}
  for (const g of f.goals) {
    if (g.kind !== "power" || !goalStalled(tick, stallTicks, g)) continue
    for (const m of f.layout.modules) {
      const n = f.graph.nodes[m.id]
      if (n === undefined || n.goal !== g.id || n.lifecycle === "built" || n.generator !== "solar-field") continue
      for (const e of m.canonical.entities) stock[`stock:${itemOf(e.name)}`] = true
    }
  }
  const out = specs.map((s) => s.kind === "production" && s.nodes.some((n) => stock[n.role] === true))
  return upstreamOf(specs, out)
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
  for (const e of spec.edges) {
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
      // B424 (`fx12` seed 8080808, 12.2-14.25 h): a provider making way for a larger one (D103) is not a lost supply: it
      // works until the new one stands. Oil complexes rebuilt larger took the one urgent turn (D92) one after another
      // while the second advanced-circuit row blue science lacked (D94) waited.
      if (rec !== undefined && rec.node === from!.id && rec.rebuild === undefined) retiring = true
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

/**
 * P111 (user, in-session 2026-12-24; B524): what a goal that feeds a cut-off port again plans: its belts without the
 * upgrades of built ones, all of them ordinary (`FactoryGoal.plainBelts`). The design asks for the faster tier again once
 * they stand. Undefined when `spec` restores no lost supply (D94's relief of a bottleneck is none).
 */
export function plainEdges(f: FactoryState, spec: GoalSpec, isFluid: (this: void, item: string) => boolean): GoalSpec["edges"] | undefined {
  if (!restoringEdges(f, spec, {}, true).some((e) => e.upgrade !== true && !isFluid(e.item))) return undefined
  return spec.edges.filter((e) => e.upgrade !== true)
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
    if (fails >= ROBOT_FIRST_MAX_FAILS) continue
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
 * B535 (`b532rand` seed 8646103, 13.1 h): repair g276 rerouted 15 iron routes and placed the new belts beside the old ones
 * first (B360). It stalled for want of fast belts, the next repair took it over (B379), and that queued its 3,153 old belts,
 * still carrying ore, for pick-up with the new ones unbuilt: all seven iron mines stood still for 1.7 game-hours. A repair
 * that has cut nothing yet keeps its routes, stalled or not: the old line runs, and other repairs wait for it (B180).
 */
export function keepsOldLine(g: Pick<FactoryGoal, "kind" | "growth" | "growBuild">): boolean {
  if (g.kind !== "repair" || g.growth !== undefined || g.growBuild?.phase !== "poles") return false
  return (g.growBuild.breakAfter ?? []).some((e) => e.valid && isBelt(e.type))
}

/**
 * B180 (m7-fresh6 seed 11, g111/g112): the parts building goals are still placing (route, module or pole-line ids), each
 * with its goal. A remedy that changed one of them under such a goal left that goal placing pieces no layout owned any
 * more (reported as orphans) and then blocked it on the new pieces; the remedy waits for the goal instead. A stalled
 * goal places nothing, so nothing waits for it (as in B52), but for a repair whose old line still runs (B535).
 */
export function placingOwners(f: FactoryState, tick: number, stallTicks: number, planParts: (this: void, plan: string) => BuildParts | undefined): Record<string, GoalId> {
  const out: Record<string, GoalId> = {}
  for (const g of f.goals) {
    if (g.status !== "building" || (goalStalled(tick, stallTicks, g) && !keepsOldLine(g))) continue
    for (const e of g.growBuild?.add ?? []) out[e.owner] ??= g.id
    const parts = g.plan !== undefined ? planParts(g.plan) : undefined
    for (const id of [...(parts?.routes ?? []), ...(parts?.modules ?? [])]) out[id] ??= g.id
  }
  return out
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
 * B379 (`fx3` seed 11, 6.5-8.6 h): `placingOwners` lets a stalled goal hold nothing (B180: no repair waits forever on a
 * dead build), but the stalled goal kept building. Repair g113 rerouted 9 coal routes in place (652 pieces to pick up);
 * while the crew was busy elsewhere for `stall-ticks` it counted as stalled, repairs g134/g135 re-placed pieces of the
 * same routes, and two game-hours in g113's stamp met their ghosts ("growth blocked: planned transport-belt ghost") and
 * failed with the old pieces gone. The repair goals (a `growBuild` and no growth node) that are stalled but still hold
 * pieces of `owners`: the caller ends them before taking those pieces over.
 */
export function stalledRepairsHolding(f: FactoryState, tick: number, stallTicks: number, owners: Record<string, boolean>): FactoryGoal[] {
  const out: FactoryGoal[] = []
  for (const g of f.goals) {
    if (g.kind !== "repair" || g.growth !== undefined || g.growBuild === undefined || g.growBuild.phase === "done") continue
    if (!goalStalled(tick, stallTicks, g) || keepsOldLine(g)) continue
    if (g.growBuild.add.some((e) => owners[e.owner] === true)) out.push(g)
  }
  return out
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
 * B271 (agent, proposed): failed or deferred goals over a spec's nodes after which it is no longer moved to the front
 * (a robot row that cannot be placed must not hold every other production goal back).
 */
export const ROBOT_FIRST_MAX_FAILS = 2

/**
 * B271 (`acc2`, both seeds): the goals that build the construction-robot stock row (the robot network's hub) and its
 * own feeders (roles ending in `robotRole`), when every other input they take is already built. The design orders them
 * by dependency layer behind the science chain's goals, and relocations, replacements and parallel providers refilled
 * those layers all game: in 16 game-hours neither seed started the row, so no roboport was built and every build went at
 * crew speed. Such goals go first (`selectGoals`).
 */
export function buildsRobotsAll(f: FactoryState, specs: GoalSpec[], robotRole: string): boolean[] {
  const suffix = `>${robotRole}`
  // B298 (`acc11` seed 3333, 9.7 h; D88, user-approved 2026-12-01): every stock row, not just the robots'. The crew's personal
  // roboport waited 4+ game-hours for batteries (a no-source stock row, `stock:battery`) queued behind 14 production
  // goals, and the crew spent 3% of its time placing. Stock rows (robots, roboports, storage chests, the crew's
  // no-source items) all serve construction.
  const forRobots = (role: string): boolean =>
    role === robotRole || (role.length > suffix.length && string.sub(role, -suffix.length) === suffix) || string.sub(role, 1, 6) === "stock:" || string.find(role, ">stock:", 1, true)[0] !== undefined
  // B298: and every unbuilt node those rows need, through any depth (the battery row took acid from an unbuilt sulfur
  // row and water from an unbuilt pump: neither was a stock role, so nothing in its chain went first).
  // B326 (Codex review): a generated stock row opened before robots are coming (the buildings the crew keeps
  // hand-crafting) is a mall row, not construction supply: it keeps its place after the production layers.
  let robotsComing = false
  for (const id of f.graph.nodeOrder) {
    const g = f.graph.nodes[id].generator
    if (g === "robot-cell" || g === "roboport") robotsComing = true
  }
  // Its feeders too (Codex follow-up: a feeder-only goal under a built generated row still matched `>stock:`).
  const mallRows: string[] = []
  if (!robotsComing) {
    for (const id of f.graph.nodeOrder) if (f.graph.nodes[id].generatedStock === true) mallRows.push(f.graph.nodes[id].role)
    for (const spec of specs) for (const n of spec.nodes) if (n.generatedStock === true) mallRows.push(n.role)
  }
  const mallRow = (role: string): boolean => {
    for (const r of mallRows) if (role === r || (role.length > r.length + 1 && string.sub(role, -(r.length + 1)) === `>${r}`)) return true
    return false
  }
  const wanted: Record<string, boolean> = {}
  for (const spec of specs) for (const n of spec.nodes) if (forRobots(n.role) && !mallRow(n.role)) wanted[n.role] = true
  for (let changed = true; changed; ) {
    changed = false
    for (const spec of specs) {
      for (const e of spec.edges) {
        if (!wanted[e.to] || wanted[e.from] || LG.nodeByRole(f.graph, e.from)?.lifecycle === "built") continue
        wanted[e.from] = true
        changed = true
      }
    }
  }
  const out: boolean[] = []
  const ready: Record<string, boolean> = {}
  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i]
    let ok = spec.kind === "production" && (spec.nodes.length > 0 || spec.edges.length > 0)
    const own: Record<string, boolean> = {}
    for (const n of spec.nodes) {
      own[n.role] = true
      if (!wanted[n.role]) ok = false
    }
    for (const e of spec.edges) {
      if (!ok) break
      // A spec with nodes may also feed other consumers (a sulfur row feeds acid and science); one with routes only
      // must serve the wanted rows.
      if (spec.nodes.length === 0 && !wanted[e.to]) ok = false
      else if (own[e.from] !== true && ready[e.from] !== true && LG.nodeByRole(f.graph, e.from)?.lifecycle !== "built") ok = false
    }
    if (ok) {
      let fails = 0
      for (const g of f.goals) if ((g.status === "failed" || g.deferred === true) && g.nodes.some((n) => own[n.role] === true)) fails++
      if (fails >= ROBOT_FIRST_MAX_FAILS) ok = false
    }
    out.push(ok)
    if (ok) for (const n of spec.nodes) ready[n.role] = true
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
        if (o.kind !== "power" && o.restores !== true && o.robots !== true && o.hurried !== true) out.push(o)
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
 * B288: growths have waited `stallTicks` since `since` (pending, none started): new production waits for a growth's
 * turn. Bounded: see `nextGrowWait`.
 */
export function growsStarved(since: number | undefined, tick: number, stallTicks: number): boolean {
  return since !== undefined && tick - since >= stallTicks
}

/**
 * B288: the next `growWaitSince`. None while no growth is pending; the first tick one is pending otherwise. After a
 * hold of `stallTicks` more (no growth could start, e.g. each one's reroute was refused) it starts over, so production
 * waits at most half the time and never for good.
 */
export function nextGrowWait(since: number | undefined, growPending: boolean, tick: number, stallTicks: number): number | undefined {
  if (!growPending) return undefined
  if (since === undefined || tick - since >= 2 * stallTicks) return tick
  return since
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

/** B291: why a spec waits for a held provider (`sealHeld`), if one feeds it. */
export function heldBy(spec: Pick<GoalSpec, "kind" | "edges">, held: Record<string, string>): string | undefined {
  // B323 (Codex review of B316): any kind with edges. A busy hold comes from any goal's route failure (a power goal's
  // fuel route from a source whose route a production goal is still building), and only production and mall waited.
  // Growths still don't wait (B291 test): they reroute built routes and are retried on their own schedule.
  if (spec.kind === "grow") return undefined
  for (const e of spec.edges) {
    const goal = held[e.from]
    if (goal !== undefined) return `${e.from}'s sealed output moves after goal ${goal} (B291)`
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

/** P122: what the belts out of node `id` are planned to carry of `item`. */
function booked(f: FactoryState, id: string, item: string): number {
  let sum = 0
  for (const eid of f.graph.edgeOrder) {
    const e = f.graph.edges[eid]
    if (e !== undefined && e.kind === "belt" && e.from === id && e.item === item) sum += e.plannedRate
  }
  return sum
}

/** A row of the robot network itself (robots, roboports) or one that only feeds it (B553). */
function robotRow(role: string): boolean {
  for (const r of ["stock:construction-robot", "stock:roboport"]) if (role === r || string.sub(role, -(r.length + 1)) === `>${r}`) return true
  return false
}

/**
 * P122 (user, in-session 2026-12-27: "can't we just make it so the growth is required to happen first before assigning to
 * the plan"): a production or mall goal whose supplier cannot carry it yet waits until the supplier has grown. `c3fix`
 * seed 46464 connected two circuit rows (7.2/s) to a 5/s copper smelter at 7.5 h while its growth stood last in the queue;
 * it never grew. `why`: what each spec waits for. `limits`: the goals waited for (growths, new mines) take their waiting goals' rank (P94).
 * `robots`: the goals that build the robot network; what they wait for takes their place in the queue too (user, in-session
 * 2026-12-27: "robots should still keep priority"; `c6first` seed 3891760 left four robot rows behind a steel growth last in line).
 * Only while something that adds supply is pending or building: a growth of the supplier or of a module feeding it, or
 * another goal's belt into either. A growth that keeps failing (`maxFails`) is not waited for; the next design gives the
 * row another supplier (B227). Two goals never wait for each other.
 */
export function growthFirst(f: FactoryState, specs: GoalSpec[], failed: (this: void, role: string) => number, maxFails: number, limits?: number[], robots?: boolean[], restoring?: boolean[]): { why: (string | undefined)[]; limits?: number[]; robots: boolean[]; restoring: boolean[] } {
  const growing: Record<string, boolean> = {}
  for (const g of f.goals) if (g.growth !== undefined && (g.status === "planning" || g.status === "building")) growing[g.growth.node] = true
  const why: (string | undefined)[] = []
  const robotic = specs.map((s, i) => robots?.[i] === true || s.nodes.some((n) => robotRow(n.role)))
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
        if (j === i) continue
        const other = specs[j]
        const gr = other.growth
        const helps = gr !== undefined ? chain[gr.role] === true && (gr.upgrade === true || (gr.units >= 1 && failed(gr.role) < maxFails)) : other.edges.some((e) => chain[e.to] === true)
        if (!helps) continue
        pending = true
        after[i].push(j)
      }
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
  const first = [...robotic]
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
  return { why, limits: rank, robots: first, restoring: urgent }
}

/** B442: a goal not started yet leaves the connections from held providers out, where it can go on without them. */
export function trimHeld(specs: GoalSpec[], held: Record<string, string>): GoalSpec[] {
  // Copies: the specs belong to the cached design, which still wants the edges left out here.
  return specs.map((spec) => {
    if (spec.kind === "grow") return spec
    const busy: Record<string, boolean> = {}
    for (const e of spec.edges) if (held[e.from] !== undefined) busy[e.role] = true
    const free = withoutBusyEdges(spec, busy)
    return free === undefined ? spec : { ...spec, edges: free }
  })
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
 * jobs queued behind ~1,900 others of the same priority. A goal that brings construction robots gets this much more
 * (below power's). D88 (user-approved 2026-12-01); the value is an agent guess in the M7 report's magic numbers.
 */
export const ROBOT_JOB_BONUS = 5

/** P78: a growth's relief is "small" up to this many pieces, picked up and built (agent value; report's magic numbers). */
export const RELIEF_MAX_PIECES = 80
/** P78: how far above other builds a relieving growth's jobs go (agent value, as `ROBOT_JOB_BONUS`; below power's). */
export const RELIEF_JOB_BONUS = 5

/**
 * P78 (user decision in-session 2026-12-21): the build priority of a growth's jobs. A small growth of a producer that
 * runs flat out while a built consumer still lacks its item goes ahead of other builds, below power. `fx10` seed 11: the
 * steel column's 47-piece growth waited 3.1 game-hours behind a 2511-piece build of the same priority while the blue
 * line's engine row lacked steel 60-100% of the time.
 */
export function growthPriority(f: { graph: FactoryState["graph"] }, node: string, pieces: number, build: number, power: number): number {
  const n = f.graph.nodes[node] as (typeof f.graph.nodes)[string] | undefined
  if (pieces > RELIEF_MAX_PIECES || n === undefined || !flatOut(n)) return build
  for (const id of f.graph.edgeOrder) {
    const e = f.graph.edges[id]
    if (e.from !== node || e.item === undefined) continue
    const to = f.graph.nodes[e.to]
    if (to === undefined || to.lifecycle !== "built" || (to.measured?.missing?.[e.item] ?? 0) < MIN_ACTIVE) continue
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
 * below power. Before, an urgent goal only started first: its pieces then waited their turn (B418).
 */
export function goalPriority(g: Pick<FactoryGoal, "restores" | "hurried" | "robots" | "limits">, build: number, power: number): number {
  if (g.restores !== true && g.hurried !== true) return g.robots === true ? build + ROBOT_JOB_BONUS : limitPriority(build, g.limits ?? 0)
  return math.min(build + math.max(RELIEF_JOB_BONUS, g.robots === true ? ROBOT_JOB_BONUS : 0), power - 1)
}

/**
 * B501: the priority of a repair's jobs: that of a goal that restores a supply (P80), as the reconciler repairs only lines
 * that deliver nothing or too little. At the plain build priority, 194 of 2,803 repairs in 230 games stalled behind
 * urgent builds with their line cut.
 */
export function repairPriority(build: number, power: number): number {
  return goalPriority({ restores: true }, build, power)
}

/** The parts of a goal's build that carry job ids, and the priority of the jobs still to be made. */
export interface HurriedBuild {
  priority?: number
  clearJobs?: number[]
  placeJobs?: number[]
  poleJobs?: number[]
  upgradeJobs?: number[]
  swapsLast?: boolean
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
    const swaps = b.upgradeJobs ?? []
    for (const ids of [b.clearJobs ?? [], b.placeJobs ?? [], b.poleJobs ?? [], swaps]) {
      // P90: such swaps keep their place below the build's new pieces.
      const to = ids === swaps && b.swapsLast === true ? priority - 1 : priority
      for (const id of ids) {
        const j = jobs[id]
        if (j === undefined || j.status === "done" || j.status === "failed" || j.priority >= to) continue
        j.priority = to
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
    if ((first.status !== "planning" && first.status !== "building") || (first.restores !== true && first.robots !== true)) continue
    for (const by of feederGoals(f, first)) {
      const n = hurryGoal(jobs, by, goalPriority({ restores: true }, build, power), by.plan !== undefined ? buildOf(by.plan) : undefined, by.growBuild)
      say(`goal ${by.id} goes ahead of other builds: goal ${first.id} takes its output (B558, ${n} jobs raised)`)
    }
  }
}

/**
 * P107 (user, in-session 2026-12-24; B521, `gn24fix` seed 3333, 7.28-10.58 h): whether goal `spec` holds the new source the
 * search (D62) looks for, once an outpost has opened ground with it (`retry`). Such a goal is planned next, once per
 * outpost (`foundTried`): if its plan fails for another reason, it waits for its turn like the rest.
 */
export function foundSource(f: Pick<FactoryState, "graph" | "explore">, spec: Pick<GoalSpec, "kind" | "nodes">): boolean {
  const ex = f.explore
  if (ex === undefined || ex.ahead === true || ex.phase !== "retry" || ex.outposts < 1 || ex.foundTried === ex.outposts || spec.kind !== ex.kind) return false
  return spec.nodes.some((n) => n.item === ex.resource && (n.generator === "mining-outpost" || n.generator === "pumpjack-field") && LG.nodeByRole(f.graph, n.role) === undefined)
}

/** P102: whether an entity type is a piece of a belt line. */
export function isBelt(type: string): boolean {
  return type === "transport-belt" || type === "underground-belt" || type === "splitter"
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
 * P102 (user, in-session 2026-12-24; B502, `ch10fix` seed 46464, 6-7.4 h): a growth that has begun to take up a standing belt
 * finishes first: its remaining jobs, and those it still makes, get `priority` (that of a goal that restores a supply).
 * Before the first belt is up nothing changes, so it does not decide which build starts first. Returns how many jobs were
 * raised, once; undefined while it has cut nothing, or after.
 */
export function finishCut(b: HurriedBuild & { cutJobs?: number[] }, jobs: Record<number, { status: string; priority: number } | undefined>, priority: number): number | undefined {
  if (b.cutJobs === undefined || !b.cutJobs.some((id) => jobs[id]?.status === "done")) return undefined
  b.cutJobs = undefined
  return hurryGoal(jobs, {}, priority, undefined, b)
}

/** P93: what `selectGoals` needs to start an upgrade beside other builds. */
export function upgradeRoom(f: FactoryState, tick: number, stallTicks: number, most: number): { upgradeGoalsAtOnce: number; running: number; growMovesNothing?: boolean } {
  let running = 0
  let moves = false
  let upgrades = false
  for (const g of f.goals) {
    if (g.status !== "planning" && g.status !== "building") continue
    if (g.kind === "grow") {
      if (g.growBuild?.upgrade !== undefined) upgrades = true
      else moves = true
    }
    if (g.kind !== "robots" && !goalStalled(tick, stallTicks, g)) running++
  }
  return { upgradeGoalsAtOnce: most, running, growMovesNothing: (upgrades && !moves) || undefined }
}

/**
 * P105 (user, in-session 2026-12-24; B517, `ch10fixb` seed 11): whether power is short: the built plants deliver at least
 * `share` of what they can, or a built module lacks power (a plant without fuel delivers little and is short all the
 * same). Always true with `share` 0 (off), without a measured plant, or before anything is built.
 */
export function powerShort(f: { graph: FactoryState["graph"] }, share: number): boolean {
  if (share <= 0) return true
  let can = 0
  let gives = 0
  for (const id of f.graph.nodeOrder) {
    const n = f.graph.nodes[id]
    if (n === undefined || n.lifecycle !== "built") continue
    if (n.kind !== "power") {
      if ((n.measured?.states?.unpowered ?? 0) >= MIN_ACTIVE) return true
      continue
    }
    if (n.measured === undefined) continue
    can += LG.rateIn(n.capacity.outputs, "electricity")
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

/** P105: once power is short, the power builds under way go first too. Returns how many jobs were raised. */
export function raisePower(f: FactoryState, share: number, jobs: Record<number, { status: string; priority: number } | undefined>, power: number, buildOf: (this: void, plan: NonNullable<FactoryGoal["plan"]>) => HurriedBuild | undefined): number {
  const goals = f.goals.filter((g) => g.status === "building" && (g.kind === "power" || (g.growth !== undefined && isPower(f, g.growth.node))))
  if (goals.length === 0 || !powerShort(f, share)) return 0
  let n = 0
  // Not `hurried`: that mark puts a goal at a restored supply's priority, below power's.
  for (const g of goals) n += hurryGoal(jobs, {}, power, g.plan !== undefined ? buildOf(g.plan) : undefined, g.growBuild)
  return n
}

function isPower(f: FactoryState, node: string): boolean {
  const n = f.graph.nodes[node]
  return n !== undefined && servesPower(n, n.role)
}
