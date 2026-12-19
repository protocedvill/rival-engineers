// B394 (`fx8` seed 44444 g68): the labs' blue input sat in a pocket that only a built route's tiles led into; no tunnel
// could cross it there, so every rip pass failed "no path" and the plan re-placed the producer instead. A move pass
// (plan.ts `startMovePass`, router `RouteRequest.move`) may rip a built route too; the plan routes it again and the
// adoption rebuilds it in place (plan-delta `reworked`).

import { beltTiers } from "../src/planner/capacity"
import { checkClaimOwners } from "../src/planner/claims"
import { asciiTerrain, tkey } from "../src/planner/grid"
import { checkLayoutIndexes, commitModule, commitRoute, LayoutState, newLayout, PlacedModule, Route, RouteStep } from "../src/planner/layout"
import { preparePlanDelta } from "../src/planner/plan-delta"
import { ConnectionRequest, newPlanJob, PlanJob, PlanRequest, runJob } from "../src/planner/plan"
import { LayoutPolicy, selectPolicy } from "../src/planner/policy"
import { IDENTITY } from "../src/modules/geometry"
import { EAST, ModuleDef, Port, SOUTH, WEST } from "../src/modules/types"
import { connectionId, moduleId, routeId } from "../src/shared/ids"
import { eq, ok, run, test } from "./harness"
import { vanillaFacts as F } from "./vanilla-facts"

const YELLOW = beltTiers(F)[0]
/** Route step headings (direction indices: north 0, east 1, south 2, west 3). */
const E = 1
const S = 2

function policy(changes: Partial<LayoutPolicy["router"]> = {}): LayoutPolicy {
  const p = selectPolicy("early-compact", {})
  return { ...p, router: { ...p.router, ...changes } }
}

function box(id: string, ports: Port[]): ModuleDef {
  return {
    id,
    source: "generated",
    footprint: { w: 1, h: 1 },
    entities: [],
    ports,
    recipes: [],
    machines: [],
    rates: { inputs: [], outputs: [] },
    requiresTech: [],
    rotatable: true,
    mirrorable: true,
  }
}
const source = (id: string, dir: number): ModuleDef => box(id, [{ id: "out", kind: "belt-out", pos: { x: 0.5, y: 0.5 }, dir: dir as 0, item: "iron-plate" }])
const sink = (id: string, dir: number): ModuleDef => box(id, [{ id: "in", kind: "belt-in", pos: { x: 0.5, y: 0.5 }, dir: dir as 0, item: "iron-plate" }])

function place(state: LayoutState, def: ModuleDef, x: number, y: number): PlacedModule {
  const m: PlacedModule = { id: moduleId(def.id), canonical: def, def, transform: IDENTITY, origin: { x, y }, rect: { x, y, w: 1, h: 1 } }
  commitModule(state, m, F, 0)
  return m
}

function conn(id: string, from: string, to: string): ConnectionRequest {
  return { id: connectionId(id), from: { module: from, port: "out" }, to: { module: to, port: "in" } }
}

function request(connections: ConnectionRequest[], extra: Partial<PlanRequest> = {}): PlanRequest {
  return { modules: [], connections, center: { x: 10, y: 10 }, region: { x: 0, y: 0, w: 20, h: 20 }, splitters: true, ...extra }
}

function noProblems(state: LayoutState, what: string): void {
  const claims = checkClaimOwners(state)
  if (claims.length > 0) error(`${what} claims: ${claims.join("; ")}`, 2)
  const indexes = checkLayoutIndexes(state)
  if (indexes.problems.length > 0) error(`${what} indexes: ${indexes.problems.join("; ")}`, 2)
}

/**
 * b's input (10, 14) takes items heading west from (11, 14); walls south and east of that tile (row 14 from x 12, rows
 * 15+) leave only a belt at (11, 14) fed from (11, 13), and (11, 12..13) are the built route v's: it comes down x = 11
 * and turns east at (11, 13) to v-dst. No tunnel crosses a curve or along a run, and no underground ends on v's tiles.
 */
function pocket(): string[] {
  const rows: string[] = []
  for (let y = 0; y < 20; y++) {
    let row = ""
    for (let x = 0; x < 20; x++) row += y >= 15 || (y === 14 && x >= 12) || (y === 13 && x === 10) ? "X" : "."
    rows.push(row)
  }
  return rows
}

function belt(x: number, y: number, dir: number): RouteStep {
  return { kind: "belt", x, y, dir }
}

function route(id: string, from: string, to: string, steps: RouteStep[], extra: Partial<Route> = {}): Route {
  const tiles: number[] = []
  for (const s of steps) tiles.push(s.kind === "splitter" ? tkey(s.x2!, s.y2!) : tkey(s.x, s.y))
  return {
    id: routeId(`route:${id}`), conn: connectionId(id), item: "iron-plate", from: { module: moduleId(from), port: "out" }, to: { module: moduleId(to), port: "in" },
    steps, tiles, spans: [], belt: "transport-belt", underground: "underground-belt", splitter: "splitter",
    length: steps.length, undergrounds: 0, cost: steps.length, ripped: 0, ...extra,
  }
}

/** v's steps: (11, 9..12) south, (11, 13) turning east, (12..18, 13) east into v-dst at (19, 13). */
function vSteps(): RouteStep[] {
  const steps: RouteStep[] = []
  for (let y = 9; y <= 12; y++) steps.push(belt(11, y, S))
  for (let x = 11; x <= 18; x++) steps.push(belt(x, 13, E))
  return steps
}

function base(): LayoutState {
  const state = newLayout()
  place(state, source("a", SOUTH), 2, 0)
  place(state, sink("b", WEST), 10, 14)
  place(state, source("v-src", SOUTH), 11, 8)
  place(state, sink("v-dst", EAST), 19, 13)
  commitRoute(state, route("v", "v-src", "v-dst", vSteps(), { startDir: S }))
  noProblems(state, "base")
  return state
}

function plan(state: LayoutState, p: LayoutPolicy, extra: Partial<PlanRequest> = {}): PlanJob {
  return runJob(newPlanJob(request([conn("c", "a", "b")], extra), YELLOW, state), asciiTerrain(pocket()), F, p)
}

test("B394: a port walled in by a built route moves that route (routed again, rebuilt in place)", () => {
  const state = base()
  const job = plan(state, policy())
  eq(job.phase, "done", `phase (${Object.values(job.failures).join("; ")})`)
  eq(job.stats.moves, 1, "one built route moved")
  const v = job.layout.routes["route:v"]
  ok(v !== undefined && v.fixed !== true, "v routed again by the plan")
  ok(v.tiles.indexOf(tkey(11, 13)) < 0 && v.tiles.indexOf(tkey(11, 12)) < 0, "v gave up the pocket's way in")
  eq(job.layout.routeOcc[tkey(11, 13)], "route:c", "c comes in through it")
  eq(`${v.from?.module}.${v.from?.port}>${v.to.module}.${v.to.port}`, "v-src.out>v-dst.in", "v keeps its ports")
  eq(state.routes["route:v"].tiles.indexOf(tkey(11, 13)) >= 0, true, "planning leaves the base layout alone")
  noProblems(job.layout, "moved")
  const ready = preparePlanDelta({ sourceRevision: job.sourceRevision, layout: job.layout, baseModules: job.baseModules, baseRoutes: job.baseRoutes }, state)
  eq(ready.status, "ready")
  if (ready.status !== "ready") return
  eq(ready.delta.add.routes.join(","), "route:c", "v is reworked, not added")
  const rw = ready.delta.reworked.find((r) => r.route === "route:v")
  ok(rw !== undefined, "v is reworked")
  const at = (es: { x: number; y: number }[]): Record<string, boolean> => {
    const out: Record<string, boolean> = {}
    for (const e of es) out[`${math.floor(e.x)},${math.floor(e.y)}`] = true
    return out
  }
  ok(at(rw!.remove)["11,13"] && at(rw!.remove)["11,12"], "its old belts in the pocket's way are picked up")
  ok(rw!.add.length > 0, "and its new pieces are built")
})

test("B394: no move without the policy's cost, for a busy route, or one this plan routes itself", () => {
  const off = plan(base(), policy({ moveFixed: 0 }))
  eq(off.phase, "failed", "moveFixed 0: no move pass")
  eq(off.failures["c"], "no path", "the pocket has no way in without moving v")
  eq(off.stats.moves ?? 0, 0)
  const busy = plan(base(), policy(), { busyRoutes: ["route:v"] })
  eq(busy.phase, "failed", "a route another goal still builds stays")
  eq(busy.stats.moves ?? 0, 0)
  // v's connection is in the plan: ripping it is an ordinary rip-up (it is not fixed for its own plan's purposes).
  const both = runJob(newPlanJob(request([conn("c", "a", "b"), conn("v", "v-src", "v-dst")]), YELLOW, base()), asciiTerrain(pocket()), F, policy())
  eq(both.stats.moves ?? 0, 0, "a connection of the plan is never moved")
})

test("B394: a moved route that cannot be routed again goes back; the mover fails as it did without moves", () => {
  // Without undergrounds (and so tunnels), v-dst's input (19, 13) can only be reached along row 13 from (11, 12..13),
  // the tiles c needs too, and v may not rip c (the route that moved it): v has nowhere else to go.
  const rows = pocket()
  for (let y = 0; y < 13; y++) rows[y] = rows[y].substring(0, 12) + "XXXXXXXX"
  const state = base()
  const job = runJob(newPlanJob(request([conn("c", "a", "b")]), { ...YELLOW, maxUnderground: 0 }, state), asciiTerrain(rows), F, policy())
  eq(job.phase, "failed")
  eq(job.stats.moves ?? 0, 0, "the move was undone")
  ok(job.failures["v"] === undefined, "the strategy never sees the moved route's connection")
  eq(job.failures["c"], "no path", "c fails as it did before moves")
  const v = job.layout.routes["route:v"]
  ok(v !== undefined && v.fixed === true && v.tiles.indexOf(tkey(11, 13)) >= 0, "v is back where it was")
  ok(job.layout.routes["route:c"] === undefined, "c's route through v's ground is gone")
  noProblems(job.layout, "undone")
})

/**
 * The same pocket, but v is a splitter tap of trunk t (t-src (5, 0) down x = 5 to t-dst (5, 19)): its splitter at
 * (5, 9) feeds (6, 9), and v runs (6, 10) east to (10, 10), down x = 11 and east along row 13 as before. Moved, v taps
 * t again elsewhere: the trunk gets its belt back at (5, 9) and gives one up under the new splitter.
 */
function tapBase(): LayoutState {
  const state = newLayout()
  place(state, source("a", SOUTH), 8, 0)
  place(state, sink("b", WEST), 10, 14)
  place(state, source("t-src", SOUTH), 5, 0)
  place(state, sink("t-dst", SOUTH), 5, 19)
  place(state, sink("v-dst", EAST), 19, 13)
  const t: RouteStep[] = []
  for (let y = 1; y <= 18; y++) t.push(belt(5, y, S))
  commitRoute(state, route("t", "t-src", "t-dst", t, { startDir: S }))
  const v: RouteStep[] = [{ kind: "splitter", x: 5, y: 9, x2: 6, y2: 9, dir: S }, belt(6, 10, E)]
  for (let x = 7; x <= 10; x++) v.push(belt(x, 10, E))
  for (let y = 10; y <= 12; y++) v.push(belt(11, y, S))
  for (let x = 11; x <= 18; x++) v.push(belt(x, 13, E))
  commitRoute(state, route("v", "t-src", "v-dst", v, { tapOf: routeId("route:t") }))
  noProblems(state, "tap base")
  return state
}

test("B394: a built splitter tap moves too; the trunk is rebuilt only where the splitters were", () => {
  const rows = pocket()
  // t-dst sits in the walled rows; open its column.
  for (let y = 15; y < 20; y++) rows[y] = rows[y].substring(0, 5) + "." + rows[y].substring(6)
  const state = tapBase()
  const p: LayoutPolicy = { ...policy(), topology: "splitter-tap" }
  const job = runJob(newPlanJob(request([conn("c", "a", "b")]), YELLOW, state), asciiTerrain(rows), F, p)
  eq(job.phase, "done", `phase (${Object.values(job.failures).join("; ")})`)
  eq(job.stats.moves, 1, "v moved")
  const v = job.layout.routes["route:v"]
  eq(v.tapOf, "route:t", "v still taps t")
  const s0 = v.steps[0]
  noProblems(job.layout, "tap moved")
  const ready = preparePlanDelta({ sourceRevision: job.sourceRevision, layout: job.layout, baseModules: job.baseModules, baseRoutes: job.baseRoutes }, state)
  eq(ready.status, "ready")
  if (ready.status !== "ready") return
  const trunk = ready.delta.reworked.find((r) => r.route === "route:t")
  if (s0.x === 5 && s0.y === 9) {
    eq(trunk, undefined, "the splitter stayed: the trunk is unchanged")
    return
  }
  ok(trunk !== undefined, `the trunk is reworked (new splitter at ${s0.x},${s0.y})`)
  const fmt = (es: { name: string; x: number; y: number }[]): string => es.map((e) => `${e.name}@${math.floor(e.x)},${math.floor(e.y)}`).sort().join(" ")
  eq(fmt(trunk!.add), "transport-belt@5,9", "its belt comes back where the old splitter stood")
  eq(fmt(trunk!.remove), `transport-belt@${s0.x},${s0.y}`, "and goes under the new splitter")
})

run("move-fixed")
