import { connectionId, moduleId, routeId } from "../src/shared/ids"
import { present } from "../src/shared/present"
import { EAST, ModuleDef, Port, SOUTH } from "../src/modules/types"
import { IDENTITY } from "../src/modules/geometry"
import { beltTiers, tierByBelt } from "../src/planner/capacity"
import { EntitySpec, routeEntities } from "../src/planner/build-list"
import { asciiTerrain, tkey } from "../src/planner/grid"
import { checkLayout, commitModule, LayoutState, newLayout, rerootMerge, rerootTap, Route } from "../src/planner/layout"
import { cloneLayout, ConnectionRequest, newPlanJob, PlanJob, PlanRequest, runJob } from "../src/planner/plan"
import { LayoutPolicy, selectPolicy } from "../src/planner/policy"
import { eq, ok, run, test } from "./harness"
import { vanillaFacts as F } from "./vanilla-facts"

// T1: belt lines joined by splitters. What is built must read back from the layout piece by piece after one line takes
// over part of another, and an upgrade must reach every line of the network.

const TIERS = beltTiers(F)
const [YELLOW, FAST] = TIERS
const terrain = asciiTerrain(Array.from({ length: 50 }, () => ".".repeat(50)))
const TRUNK = routeId("route:trunk")
const TAP = routeId("route:tap")
const JOIN = routeId("route:join")

const POLICY: LayoutPolicy = { ...selectPolicy("early-compact", {}), topology: "splitter-tap" }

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

function plan(base: LayoutState, connections: ConnectionRequest[]): PlanJob {
  const request: PlanRequest = { modules: [], connections, center: { x: 25, y: 25 }, region: { x: 0, y: 0, w: 50, h: 50 } }
  const job = newPlanJob(request, YELLOW, base, TIERS)
  runJob(job, terrain, F, POLICY)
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

function at(es: EntitySpec[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const e of es) out[`${e.x},${e.y}/${e.dir}`] = e.name
  return out
}

function maxUg(this: void, name: string): number {
  return tierByBelt(TIERS, name.replace("underground-belt", "transport-belt"))?.maxUnderground ?? 5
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

test("a tap that takes over its trunk's first part leaves every built piece as it is", () => {
  const n = network(false)
  eq(n.routes[TAP].tapOf, TRUNK, "a tap")
  const after = cloneLayout(n)
  ok(rerootTap(after, TRUNK, TAP, true) !== undefined, "re-rooted")
  unchanged(n, after, "tap")
})

test("a join that takes over its trunk's last part leaves every built piece as it is", () => {
  const n = network()
  ok(n.routes[JOIN].merge !== undefined || n.routes[JOIN].mergeSplitter !== undefined, "a join")
  const after = cloneLayout(n)
  ok(rerootMerge(after, TRUNK, JOIN) !== undefined, "re-rooted")
  unchanged(n, after, "join")
})

test("an upgrade of one line raises every line it is joined to", () => {
  const all = plan(network(), [{ ...conn("trunk", "source", "sink"), belt: FAST.belt, upgrade: true }]).layout
  for (const id of all.routeOrder) eq(`${all.routes[id].belt} ${all.routes[id].splitter}`, `${FAST.belt} ${FAST.splitter}`, id)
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
