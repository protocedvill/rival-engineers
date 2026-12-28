import { connectionId, moduleId, RouteId, routeId } from "../src/shared/ids"
import { present } from "../src/shared/present"
import { EAST, ModuleDef, Port, SOUTH } from "../src/modules/types"
import { IDENTITY } from "../src/modules/geometry"
import { beltTiers, BeltTier, tierByBelt } from "../src/planner/capacity"
import { EntitySpec, routeEntities } from "../src/planner/build-list"
import { asciiTerrain, tkey } from "../src/planner/grid"
import { checkLayout, commitModule, LayoutState, lineKinds, newLayout, rerootMerge, rerootTap, Route } from "../src/planner/layout"
import { cloneLayout, ConnectionRequest, newPlanJob, PlanJob, PlanRequest, runJob } from "../src/planner/plan"
import { preparePlanDelta } from "../src/planner/plan-delta"
import { LayoutPolicy, selectPolicy } from "../src/planner/policy"
import { tunnelRoute } from "../src/planner/tunnel"
import { eq, ok, run, test } from "./harness"
import { vanillaFacts as F } from "./vanilla-facts"

// T1: P101, lines of different belt tiers joined by splitters. What is built must read back from the layout piece by piece
// after one line takes over part of another, and an upgrade must reach every slower piece and joint splitter.

const TIERS = beltTiers(F)
const [YELLOW, FAST, EXPRESS] = TIERS
const terrain = asciiTerrain(Array.from({ length: 50 }, () => ".".repeat(50)))
const TRUNK = routeId("route:trunk")
const TAP = routeId("route:tap")
const JOIN = routeId("route:join")

function policy(perLine: boolean): LayoutPolicy {
  const p = selectPolicy("early-compact", {})
  return { ...p, topology: "splitter-tap", overflow: { ...p.overflow, perLine } }
}

function box(id: string, port: Port): ModuleDef {
  return {
    id, source: "generated", footprint: { w: 1, h: 1 }, entities: [], ports: [port], recipes: [], machines: [],
    rates: { inputs: [], outputs: [] }, requiresTech: [], rotatable: true, mirrorable: true,
  }
}

function put(state: LayoutState, id: string, x: number, y: number, dir: number, out: boolean): void {
  const def = box(id, { id: out ? "out" : "in", kind: out ? "belt-out" : "belt-in", pos: { x: 0.5, y: 0.5 }, dir: dir as 0, item: "iron-plate" })
  commitModule(state, { id: moduleId(id), canonical: def, def, transform: IDENTITY, origin: { x, y }, rect: { x, y, w: 1, h: 1 } }, F, 0)
}

function conn(id: string, from: string, to: string): ConnectionRequest {
  return { id: connectionId(id), from: { module: moduleId(from), port: "out" }, to: { module: moduleId(to), port: "in" } }
}

function plan(base: LayoutState, connections: ConnectionRequest[], perLine = true): PlanJob {
  const request: PlanRequest = { modules: [], connections, center: { x: 25, y: 25 }, region: { x: 0, y: 0, w: 50, h: 50 } }
  const job = newPlanJob(request, YELLOW, base, TIERS)
  runJob(job, terrain, F, policy(perLine))
  const why: string[] = []
  for (const [id, f] of pairs(job.failures)) why.push(`${id}: ${f}`)
  eq(job.phase, "done", why.join("; "))
  return job
}

/** `source` feeds `sink`; `tap` splits off that line; with `join`, `branch` joins it (a second provider of `sink`). */
function network(join = true): LayoutState {
  const base = newLayout()
  put(base, "source", 4, 20, EAST, true)
  put(base, "branch", 4, 10, EAST, true)
  put(base, "sink", 40, 20, EAST, false)
  put(base, "tapped", 30, 32, SOUTH, false)
  const first = plan(base, [conn("trunk", "source", "sink"), conn("tap", "source", "tapped")]).layout
  return !join ? first : plan(first, [{ ...conn("join", "branch", "sink"), merge: true, rate: 2 }]).layout
}

function tiered(state: LayoutState, tiers: [RouteId, BeltTier][]): LayoutState {
  const out = cloneLayout(state)
  for (const [id, t] of tiers) out.routes[id] = { ...out.routes[id], belt: t.belt, underground: t.underground, splitter: t.splitter }
  return out
}

function at(es: EntitySpec[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const e of es) out[`${e.x},${e.y}/${e.dir}`] = e.name
  return out
}

function maxUg(this: void, name: string): number {
  return tierByBelt(TIERS, name.replace("underground-belt", "transport-belt"))?.maxUnderground ?? 5
}

function names(es: EntitySpec[], owner: RouteId, splitters: boolean): string {
  const seen: Record<string, boolean> = {}
  for (const e of es) if (e.owner === owner && (string.find(e.name, "splitter", 1, true)[0] !== undefined) === splitters) seen[e.name] = true
  return Object.keys(seen).sort().join(",")
}

/** Every entity `after` still has is the one that stood there `before`. */
function unchanged(before: LayoutState, after: LayoutState, what: string): void {
  const was = at(routeEntities(before))
  const now = at(routeEntities(after))
  let count = 0
  for (const k of Object.keys(now).sort()) {
    count++
    eq(now[k], was[k], `${what}: the piece at ${k}`)
  }
  ok(count > 10, `${what}: pieces compared (${count})`)
  const problems = checkLayout(after, terrain, maxUg).problems
  eq(problems.length, 0, `${what}: ${problems.join("; ")}`)
}

const MIXES: [string, BeltTier, BeltTier][] = [
  ["yellow on yellow", YELLOW, YELLOW], ["yellow on fast", YELLOW, FAST], ["fast on yellow", FAST, YELLOW], ["fast on express", FAST, EXPRESS],
]

test("P101: the network under test has a splitter tap and a join; the hanging lines are branches", () => {
  const n = network()
  eq(n.routes[TAP].tapOf, TRUNK, "a tap")
  ok(n.routes[JOIN].merge !== undefined || n.routes[JOIN].mergeSplitter !== undefined, "a join")
  const kinds = lineKinds(n)
  eq(`${kinds.trunk},${kinds.tap},${kinds.join}`, "trunk,branch,branch")
})

test("P101: a joint splitter is as fast as the faster of its lines", () => {
  for (const [what, tap, trunk] of MIXES) {
    const n = tiered(network(), [[TRUNK, trunk], [TAP, tap]])
    const faster = tap.laneCapacity > trunk.laneCapacity ? tap : trunk
    eq(names(routeEntities(n), TAP, true), faster.splitter, what)
    eq(names(routeEntities(n), TAP, false).indexOf(tap.belt) >= 0, true, `${what}: its belts are its own`)
  }
})

test("P101: a tap that takes over its trunk's first part leaves every built piece as it is", () => {
  for (const [what, tap, trunk] of MIXES) {
    const n = tiered(network(false), [[TRUNK, trunk], [TAP, tap]])
    const after = cloneLayout(n)
    ok(rerootTap(after, TRUNK, TAP, true) !== undefined, `${what}: re-rooted`)
    unchanged(n, after, what)
  }
})

test("P101: a join that takes over its trunk's last part leaves every built piece as it is", () => {
  for (const [what, join, trunk] of MIXES) {
    const n = tiered(network(), [[TRUNK, trunk], [TAP, trunk], [JOIN, join]])
    const after = cloneLayout(n)
    ok(rerootMerge(after, TRUNK, JOIN) !== undefined, `${what}: re-rooted`)
    unchanged(n, after, what)
  }
})

test("P101: upgrading a trunk swaps its own pieces and its joint splitters, not the lines on it", () => {
  const n = network()
  const job = plan(n, [{ ...conn("trunk", "source", "sink"), belt: FAST.belt, upgrade: true }])
  const now = routeEntities(job.layout)
  eq(names(now, TRUNK, false).indexOf("transport-belt"), names(now, TRUNK, false).indexOf("fast-transport-belt") + 5, "no yellow belt left on the trunk")
  eq(job.layout.routes[TAP].belt, YELLOW.belt, "the tap keeps its tier")
  eq(names(now, TAP, true), FAST.splitter, "its splitter is the trunk's")
  const prepared = preparePlanDelta(job, n)
  if (prepared.status !== "ready") error(prepared.detail)
  const tap = prepared.delta.reworked.find((r) => r.route === TAP)
  eq(tap?.add.map((e) => e.name).join(","), FAST.splitter, "the tap's build is one splitter")
  eq(tap?.remove.map((e) => e.name).join(","), YELLOW.splitter, "in place of the old one")
  // The setting off: one tier for the whole network, as before.
  const all = plan(n, [{ ...conn("trunk", "source", "sink"), belt: FAST.belt, upgrade: true }], false).layout
  for (const id of all.routeOrder) eq(all.routes[id].belt, FAST.belt, id)
})

test("P101: an upgrade of a mixed line reaches its slower pieces and leaves the faster ones", () => {
  const n = tiered(network(), [[TRUNK, EXPRESS]])
  ok(rerootTap(n, TRUNK, TAP, true) !== undefined)
  eq(n.routes[TAP].belt, YELLOW.belt, "named by its slower part")
  const to = (t: BeltTier): Route => plan(n, [{ ...conn("tap", "source", "tapped"), belt: t.belt, upgrade: true }]).layout.routes[TAP]
  const tiers = (r: Route): string => {
    const seen: Record<string, boolean> = {}
    for (const s of r.steps) seen[s.tier ?? "own"] = true
    return Object.keys(seen).sort().join(",")
  }
  eq(tiers(n.routes[TAP]), `${EXPRESS.belt},own`)
  eq(tiers(to(FAST)), `${EXPRESS.belt},own`, "fast: the express part stays")
  eq(tiers(to(EXPRESS)), "own", "express: one tier again")
  // B564: with the setting off again, a mixed line left from it is raised as a whole, no older mark left behind.
  const m = tiered(network(), [[TRUNK, FAST]])
  ok(rerootTap(m, TRUNK, TAP, true) !== undefined)
  eq(tiers(m.routes[TAP]), `${FAST.belt},own`)
  const off = plan(m, [{ ...conn("tap", "source", "tapped"), belt: EXPRESS.belt, upgrade: true }], false).layout
  ok(off.routes[TRUNK] === undefined, "the trunk went with the takeover")
  eq(`${off.routes[TAP].belt} ${tiers(off.routes[TAP])}`, `${EXPRESS.belt} own`, "express throughout")
})

test("P101: a tunnel dug under a mixed line is one tier at both ends, that of the faster piece", () => {
  const n = tiered(network(), [[TRUNK, FAST]])
  ok(rerootTap(n, TRUNK, TAP, true) !== undefined)
  const r = n.routes[TAP]
  let dug = false
  for (let i = 2; i < r.steps.length && !dug; i++) {
    const s = r.steps[i]
    if (s.tier !== FAST.belt || s.kind !== "belt" || s.dir !== 1) continue
    dug = tunnelRoute(n, s.x, s.y, 0, "route:x") !== undefined
  }
  ok(dug, "a tunnel fits the fast part")
  const ends = n.routes[TAP].steps.filter((s) => s.kind === "ug-in" || s.kind === "ug-out")
  eq(ends.length, 2)
  for (const e of ends) eq(e.tier, FAST.belt, e.kind)
})

test("B560: a pair with an empty first entry still yields the second", () => {
  eq(present<string>(undefined, "b").join(","), "b")
  eq(present<string>("a", undefined).join(","), "a")
  eq(present("a", "b").join(","), "a,b")
  eq(present<string>(undefined, undefined).length, 0)
})

test("B560: two taps on one trunk tile are reported", () => {
  const n = network()
  const tap = n.routes[TAP]
  const twin: Route = { ...tap, id: routeId("route:twin"), conn: connectionId("twin") }
  n.routes[twin.id] = twin
  n.routeOrder.push(twin.id)
  const at0 = tap.steps[0]
  ok(checkLayout(n, terrain, maxUg).problems.some((p) => p === `route:twin: joins the trunk at ${at0.x},${at0.y} where ${TAP} already joins`), "reported")
  ok(n.routeOcc[tkey(at0.x, at0.y)] === TRUNK, "on the trunk's own tile")
})

run("belt-tiers")
