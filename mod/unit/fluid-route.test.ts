import { ModuleDef, EAST, NORTH, Port, SOUTH } from "../src/modules/types"
import { routeEntities } from "../src/planner/build-list"
import { asciiTerrain, DX, DY, FREE, OWN, TerrainView, tkey } from "../src/planner/grid"
import type { RouteStep } from "../src/planner/layout"
import { checkLayout, commitModule, commitRoute, dependentRoutes, fluidJoinIndex, LayoutState, newLayout, PlacedModule, routesLand } from "../src/planner/layout"
import { sealedInputs } from "../src/planner/lanes"
import { defPortSegment, fluidExtent } from "../src/planner/fluids"
import { cloneLayout, ConnectionRequest, fluidSegments, newPlanJob, newRoutingJob, overlongSegment, overlongTaps, PlanRequest, pumpPoleSpot, runJob } from "../src/planner/plan"
import { EARLY_COMPACT, selectPolicy } from "../src/planner/policy"
import { planReroute } from "../src/planner/reroute"
import { handOver, rerootInputs } from "../src/planner/orphans"
import { unpoweredModules } from "../src/planner/power"
import { fluidChain, oilComplex, pumpjackField, steamBlock } from "../src/modules/generators"
import { beltTiers } from "../src/planner/capacity"
import { IDENTITY, transformModule } from "../src/modules/geometry"
import { connectionId, moduleId, routeId } from "../src/shared/ids"
import { eq, ok, run, test } from "./harness"
import { vanillaFacts as F } from "./vanilla-facts"

// T1: M7b fluid routes through the plan job: a `pipe-out` → `pipe-in` connection is routed with pipes, committed as a
// fluid route that passes the layout check, and becomes pipe, pipe-to-ground and pump entities.

const YELLOW = beltTiers(F)[0]
const FLUID = { name: "crude-oil", pipe: "pipe", underground: "pipe-to-ground", pump: "pump", maxUnderground: 10, extent: 320 }

function box(id: string, w: number, h: number, ports: Port[]): ModuleDef {
  return { id, source: "generated", footprint: { w, h }, entities: [], ports, recipes: [], machines: [], rates: { inputs: [], outputs: [] }, requiresTech: [], rotatable: true, mirrorable: true }
}

function place(state: LayoutState, def: ModuleDef, x: number, y: number): PlacedModule {
  const m: PlacedModule = { id: moduleId(def.id), canonical: def, def, transform: IDENTITY, origin: { x, y }, rect: { x, y, w: def.footprint.w, h: def.footprint.h } }
  commitModule(state, m, F, 0)
  return m
}

function request(modules: ModuleDef[], connections: ConnectionRequest[], w: number, h: number): PlanRequest {
  return { modules: modules.map((def) => ({ id: def.id, def })), connections, center: { x: math.floor(w / 2), y: math.floor(h / 2) }, region: { x: 0, y: 0, w, h } }
}

function field(w: number, h: number): string[] {
  const rows: string[] = []
  for (let y = 0; y < h; y++) rows.push(string.rep(".", w))
  return rows
}

const policy = selectPolicy("early-compact", {})

test("B597: a pipe that finds no way says so by a code", () => {
  // Water across the whole region, wider than a pipe-to-ground reaches.
  const terrain = asciiTerrain(field(80, 30).map((r) => `${string.sub(r, 1, 20)}${string.rep("~", 30)}${string.sub(r, 51)}`))
  const state = newLayout()
  const well = box("well", 3, 3, [{ id: "out", kind: "pipe-out", pos: { x: 2.5, y: 1.5 }, dir: EAST as 0, item: "crude-oil" }])
  const refinery = box("ref", 5, 5, [{ id: "in", kind: "pipe-in", pos: { x: 0.5, y: 2.5 }, dir: EAST as 0, item: "crude-oil" }])
  place(state, well, 2, 10)
  place(state, refinery, 60, 9)
  const c: ConnectionRequest = { id: connectionId("crude"), from: { module: "well", port: "out" }, to: { module: "ref", port: "in" }, fluid: FLUID }
  const job = runJob(newRoutingJob(request([well, refinery], [c], 80, 30), YELLOW, state), terrain, F, policy)
  eq(job.failed?.["crude"]?.cause, "no-pipe-path", Object.values(job.failures).join("; "))
})

test("fluid route: a pipe-out → pipe-in connection is piped and passes the layout check", () => {
  const terrain = asciiTerrain(field(80, 30))
  const state = newLayout()
  const well = box("well", 3, 3, [{ id: "out", kind: "pipe-out", pos: { x: 2.5, y: 1.5 }, dir: EAST as 0, item: "crude-oil" }])
  const refinery = box("ref", 5, 5, [{ id: "in", kind: "pipe-in", pos: { x: 0.5, y: 2.5 }, dir: EAST as 0, item: "crude-oil" }])
  place(state, well, 2, 10)
  place(state, refinery, 60, 9)
  const c: ConnectionRequest = { id: connectionId("crude"), from: { module: "well", port: "out" }, to: { module: "ref", port: "in" }, fluid: FLUID }
  const job = runJob(newRoutingJob(request([well, refinery], [c], 80, 30), YELLOW, state), terrain, F, policy)
  eq(job.phase, "done", `phase: ${Object.values(job.failures ?? {}).join("; ")}`)
  const check = checkLayout(job.layout, terrain, () => 10)
  eq(check.problems.length, 0, check.problems.join("; "))
  const r = job.layout.routes["route:crude"]
  ok(r !== undefined && r.fluid !== undefined, "a fluid route")
  const names: Record<string, number> = {}
  for (const e of routeEntities(job.layout)) names[e.name] = (names[e.name] ?? 0) + 1
  ok((names["pipe-to-ground"] ?? 0) >= 4, `pipe-to-ground pairs carry the 55-tile line (${names["pipe-to-ground"] ?? 0})`)
  eq(names["transport-belt"], undefined, "no belts")
})

test("fluid route: a live-verified free source exit and neighbour can clear stale OWN terrain marks", () => {
  const rows = field(80, 30)
  rows[11] = rows[11].substring(0, 5) + "##" + rows[11].substring(7)
  const terrain = asciiTerrain(rows)
  const state = newLayout()
  const well = box("well-stale", 3, 3, [{ id: "out", kind: "pipe-out", pos: { x: 2.5, y: 1.5 }, dir: EAST as 0, item: "crude-oil" }])
  const refinery = box("ref-stale", 5, 5, [{ id: "in", kind: "pipe-in", pos: { x: 0.5, y: 2.5 }, dir: EAST as 0, item: "crude-oil" }])
  place(state, well, 2, 10)
  place(state, refinery, 60, 9)
  const c: ConnectionRequest = { id: connectionId("stale"), from: { module: "well-stale", port: "out" }, to: { module: "ref-stale", port: "in" }, fluid: { ...FLUID, verifiedFree: { [tkey(5, 11)]: true, [tkey(6, 11)]: true } } }
  const job = runJob(newRoutingJob(request([well, refinery], [c], 80, 30), YELLOW, state), terrain, F, policy)
  eq(job.phase, "done", `phase: ${Object.values(job.failures ?? {}).join("; ")}`)
  ok(job.layout.routes["route:stale"]?.fluid !== undefined, "the verified exit is routed")
})

test("fluid route: never runs a plain pipe next to another module's pipe port", () => {
  const terrain = asciiTerrain(field(60, 30))
  const state = newLayout()
  const src = box("src", 1, 1, [{ id: "out", kind: "pipe-out", pos: { x: 0.5, y: 0.5 }, dir: EAST as 0, item: "water" }])
  const dst = box("dst", 1, 1, [{ id: "in", kind: "pipe-in", pos: { x: 0.5, y: 0.5 }, dir: NORTH as 0, item: "water" }])
  // Another module's crude port faces the line's way: a plain pipe beside its tile would join the two fluids.
  const other = box("other", 1, 1, [{ id: "out", kind: "pipe-out", pos: { x: 0.5, y: 0.5 }, dir: NORTH as 0, item: "crude-oil" }])
  place(state, src, 2, 10)
  place(state, dst, 30, 20)
  place(state, other, 15, 11)
  const c: ConnectionRequest = { id: connectionId("water"), from: { module: "src", port: "out" }, to: { module: "dst", port: "in" }, fluid: { ...FLUID, name: "water" } }
  const job = runJob(newRoutingJob(request([src, dst, other], [c], 60, 30), YELLOW, state), terrain, F, policy)
  eq(job.phase, "done", `phase: ${Object.values(job.failures ?? {}).join("; ")}`)
  for (const s of job.layout.routes["route:water"].steps) {
    if (s.kind !== "pipe") continue
    for (let d = 0; d < 4; d++) ok(s.x + DX[d] !== 15 || s.y + DY[d] !== 11, `pipe at ${s.x},${s.y} touches the crude port`)
  }
  eq(checkLayout(job.layout, terrain, () => 10).problems.length, 0)
  ok(job.layout.routeOcc[tkey(15, 11)] === undefined, "the other port's tile stays its own")
})

test("B613: a belt input whose only way out is a module's margin ring is not walled in; a pipe input is", () => {
  // Own ground everywhere but four tiles north from the lane's end and the module's own ring (x 9 and 15, y 9 and 15).
  const ring = (x: number, y: number): boolean => x >= 9 && x <= 15 && y >= 9 && y <= 15
  const end = (x: number, y: number): boolean => x === 8 && y >= 9 && y <= 12
  const closed: TerrainView = { block: (x, y) => (end(x, y) ? FREE : OWN), ore: () => undefined }
  const open: TerrainView = { block: closed.block, belt: (x, y) => (end(x, y) || ring(x, y) ? FREE : OWN), ore: closed.ore }
  const belt = newLayout()
  place(belt, box("dst", 5, 5, [{ id: "in", kind: "belt-in", pos: { x: 0.5, y: 2.5 }, dir: EAST as 0, item: "iron-ore" }]), 10, 10)
  eq(sealedInputs(belt, open, EARLY_COMPACT, "dst", {}, 8).length, 0, "the router may lay the belt along the ring (B439)")
  eq(sealedInputs(belt, closed, EARLY_COMPACT, "dst", {}, 8).length, 1, "closed where the view does not open rings to belts")
  const pipe = newLayout()
  place(pipe, box("dst", 5, 5, [{ id: "in", kind: "pipe-in", pos: { x: 0.5, y: 2.5 }, dir: EAST as 0, item: "crude-oil" }]), 10, 10)
  eq(sealedInputs(pipe, open, EARLY_COMPACT, "dst", {}, 8).length, 1, "no pipe may use it")
})

test("B157 phase 3: a pipe lane is judged with pipe rules, not a belt's", () => {
  // The dst crude port's lane end is (8,12), walled by 1x1 modules north and south (a module blocks an underground too).
  // A 1x1 water module's pipe-out outside tile at (7,12) and its moat cover (8,11..13): every way out would mix fluids.
  const rows = field(30, 30)
  const dst = box("dst", 5, 5, [{ id: "in", kind: "pipe-in", pos: { x: 0.5, y: 2.5 }, dir: EAST as 0, item: "crude-oil" }])
  const other = box("other", 1, 1, [{ id: "out", kind: "pipe-out", pos: { x: 0.5, y: 0.5 }, dir: EAST as 0, item: "water" }])
  const wallN = box("wall-n", 1, 1, [])
  const wallS = box("wall-s", 1, 1, [])
  const state = newLayout()
  place(state, dst, 10, 10)
  place(state, other, 6, 12)
  place(state, wallN, 8, 11)
  place(state, wallS, 8, 13)
  ok(sealedInputs(state, asciiTerrain(rows), EARLY_COMPACT, "dst", {}, 8).indexOf("in") >= 0, "another fluid's port moat seals the lane")
  const clean = newLayout()
  place(clean, dst, 10, 10)
  place(clean, wallN, 8, 11)
  place(clean, wallS, 8, 13)
  eq(sealedInputs(clean, asciiTerrain(rows), EARLY_COMPACT, "dst", {}, 8).length, 0, "without the water port the lane leads west, out")

  // A 7-tile band west of the lane end: a pipe-to-ground span of 10 crosses it, a belt's 5 does not.
  const band = field(30, 30)
  for (let x = 2; x <= 7; x++) band[12] = band[12].substring(0, x) + "#" + band[12].substring(x + 1)
  const bandState = newLayout()
  place(bandState, dst, 10, 10)
  place(bandState, wallN, 8, 11)
  place(bandState, wallS, 8, 13)
  const terrain = asciiTerrain(band)
  eq(sealedInputs(bandState, terrain, EARLY_COMPACT, "dst", {}, 8).length, 0, "the pipe hop crosses a 7-tile band")
  const beltState = newLayout()
  place(beltState, box("dst", 5, 5, [{ id: "in", kind: "belt-in", pos: { x: 0.5, y: 2.5 }, dir: EAST as 0, item: "coal" }]), 10, 10)
  place(beltState, wallN, 8, 11)
  place(beltState, wallS, 8, 13)
  eq(sealedInputs(beltState, terrain, EARLY_COMPACT, "dst", {}, 8).length, 1, "the belt hop does not")
})

test("B147 (seed 11 g154): never runs a plain pipe next to a module's own pipe on its edge", () => {
  // An oil complex's water manifold runs along its top edge. A crude line along the outside of that edge joined it: the
  // crude flowed down the complex's new water line, and its last pipe could never be placed (Factorio refuses to mix).
  const terrain = asciiTerrain(field(60, 30))
  const state = newLayout()
  const src = box("src-edge", 1, 1, [{ id: "out", kind: "pipe-out", pos: { x: 0.5, y: 0.5 }, dir: SOUTH as 0, item: "crude-oil" }])
  const dst = box("dst-edge", 1, 1, [{ id: "in", kind: "pipe-in", pos: { x: 0.5, y: 0.5 }, dir: EAST as 0, item: "crude-oil" }])
  const complex = box("complex-edge", 20, 4, [])
  for (let x = 0; x < 20; x++) complex.entities.push({ name: "pipe", x: x + 0.5, y: 0.5 })
  // The line comes down from the north and turns east into the target's port tile (34,11), which touches the manifold.
  // Runs are underground pairs, but a turn is a plain pipe: it must not turn on the row beside the manifold.
  place(state, src, 25, 2)
  place(state, dst, 35, 11)
  place(state, complex, 20, 12)
  const c: ConnectionRequest = { id: connectionId("crude-edge"), from: { module: "src-edge", port: "out" }, to: { module: "dst-edge", port: "in" }, fluid: FLUID }
  const job = runJob(newRoutingJob(request([src, dst, complex], [c], 60, 30), YELLOW, state), terrain, F, policy)
  eq(job.phase, "done", `phase: ${Object.values(job.failures ?? {}).join("; ")}`)
  for (const st of job.layout.routes["route:crude-edge"].steps) {
    if (st.kind !== "pipe") continue
    for (let d = 0; d < 4; d++) {
      const x = st.x + DX[d]
      const y = st.y + DY[d]
      ok(y !== 12 || x < 20 || x > 39, `pipe at ${st.x},${st.y} touches the manifold at ${x},${y}`)
    }
  }
})

test("B217 (seed 11 g62): never runs a pipe onto a machine's fluid connection outside its module", () => {
  // A steam block's water route ran a plain pipe onto the top steam engine's steam connection: water would mix into
  // steam, so the crew's placement check refused the route's last pieces for 20 rounds.
  const WATER = { ...FLUID, name: "water", maxUnderground: 1 } // plain pipes only: the straight line crosses the engine
  const terrain = asciiTerrain(field(40, 30))
  const state = newLayout()
  const src = box("src-eng", 1, 1, [{ id: "out", kind: "pipe-out", pos: { x: 0.5, y: 0.5 }, dir: EAST as 0, item: "water" }])
  const dst = box("dst-eng", 1, 1, [{ id: "in", kind: "pipe-in", pos: { x: 0.5, y: 0.5 }, dir: EAST as 0, item: "water" }])
  // An engine standing north-south on the block's top edge: its north connection opens on the tile above the block.
  const block = box("block-eng", 3, 8, [])
  block.entities.push({ name: "steam-engine", x: 1.5, y: 2.5, dir: NORTH })
  place(state, src, 2, 9)
  place(state, dst, 36, 9)
  place(state, block, 18, 10)
  const open = tkey(19, 9)
  const c: ConnectionRequest = { id: connectionId("water-eng"), from: { module: "src-eng", port: "out" }, to: { module: "dst-eng", port: "in" }, fluid: WATER }
  const job = runJob(newRoutingJob(request([src, dst, block], [c], 40, 30), YELLOW, state), terrain, F, policy)
  eq(job.phase, "done", `phase: ${Object.values(job.failures ?? {}).join("; ")}`)
  for (const st of job.layout.routes["route:water-eng"].steps) ok(tkey(st.x, st.y) !== open, `a ${st.kind} on the engine's connection at ${st.x},${st.y}`)
})

test("B149 (seed 11 g198): a second provider's line joins the line already feeding the port", () => {
  // The plastic row's petroleum port was fed by the second oil complex; the design added the third as a parallel provider
  // into the same port. Its line could only aim at the port's outside tile, which the first line holds: "no pipe path".
  const terrain = asciiTerrain(field(80, 40))
  const state = newLayout()
  const a = box("src-a", 1, 1, [{ id: "out", kind: "pipe-out", pos: { x: 0.5, y: 0.5 }, dir: EAST as 0, item: "crude-oil" }])
  const b = box("src-b", 1, 1, [{ id: "out", kind: "pipe-out", pos: { x: 0.5, y: 0.5 }, dir: EAST as 0, item: "crude-oil" }])
  const dst = box("dst-join", 3, 3, [{ id: "in", kind: "pipe-in", pos: { x: 0.5, y: 1.5 }, dir: EAST as 0, item: "crude-oil" }])
  place(state, a, 2, 10)
  place(state, b, 2, 30)
  place(state, dst, 60, 15)
  const c1: ConnectionRequest = { id: connectionId("crude-a"), from: { module: "src-a", port: "out" }, to: { module: "dst-join", port: "in" }, fluid: FLUID }
  const first = runJob(newRoutingJob(request([a, b, dst], [c1], 80, 40), YELLOW, state), terrain, F, policy)
  eq(first.phase, "done", `first: ${Object.values(first.failures ?? {}).join("; ")}`)
  const c2: ConnectionRequest = { id: connectionId("crude-b"), from: { module: "src-b", port: "out" }, to: { module: "dst-join", port: "in" }, fluid: FLUID }
  const job = runJob(newRoutingJob(request([a, b, dst], [c2], 80, 40), YELLOW, first.layout), terrain, F, policy)
  eq(job.phase, "done", `second: ${Object.values(job.failures ?? {}).join("; ")}`)
  const r = job.layout.routes["route:crude-b"]
  eq(r.joins, "route:crude-a", "it joins the first line")
  const deps = dependentRoutes(job.layout, [routeId("route:crude-a")]).map((id) => id as string)
  ok(deps.indexOf("route:crude-b") >= 0, `the joining line goes with the line it joins (${deps.join(",")})`)
  // B158: the joining line lands through the line it joins; without this the reconciler reads a valid second feed as
  // "does not reach its port" and reroutes it in place forever (2 feeds, 0/s).
  ok(routesLand(job.layout, [routeId("route:crude-b")], { module: "dst-join", port: "in" }), "the joining line lands at the port through the joined one")
  eq(checkLayout(job.layout, terrain, () => 10).problems.join("; "), "")
  const trunk = job.layout.routes["route:crude-a"]
  const joinIndex = fluidJoinIndex(trunk, r)
  const join = trunk.steps[joinIndex]
  const directionalJoin = (kind: "pipe-ug-out" | "pump", length: number, dir: number) => ({
    ...r, steps: [{ kind, x: join.x - length, y: join.y, dir }],
  })
  eq(fluidJoinIndex(trunk, directionalJoin("pipe-ug-out", 1, 1)), joinIndex, "a pipe-to-ground exit")
  eq(fluidJoinIndex(trunk, directionalJoin("pump", 2, 1)), joinIndex, "a pump outlet")
  eq(fluidJoinIndex(trunk, { ...trunk, steps: [join] }), -1, "a route never joins itself by proximity")
})

test("B159: a pump's pole may stand two tiles off, inside the pole's supply area", () => {
  // The robot-chain oil complex failed every petroleum plan with "no room for a pole beside the pump at 412,35": its
  // pump sits deep in the module, where the two side tiles and the two diagonal-ahead tiles are taken. A small pole two
  // tiles off still powers the pump (its supply area is 5×5), so the search must look that far.
  const state = newLayout()
  const terrain = asciiTerrain(field(12, 12))
  const req = { id: "route:x", conn: "c", item: "water", to: { module: "m", port: "p" }, goal: { x: 0, y: 0, dir: 0 }, tier: YELLOW, own: {} } as never
  const pump = { kind: "pump" as const, x: 5, y: 5, dir: 1 }
  for (const k of [tkey(5, 4), tkey(5, 6), tkey(6, 4), tkey(6, 6), tkey(4, 5), tkey(6, 5)]) state.occ[k] = "occ" as never
  const spot = pumpPoleSpot(state, terrain, policy, req, pump)
  ok(spot !== undefined, "a pole spot two tiles off")
  ok(math.max(math.abs(spot!.x - 5), math.abs(spot!.y - 5)) <= 2, `in the pole's supply area (${spot!.x},${spot!.y})`)
  eq(math.abs(spot!.x - 5) + math.abs(spot!.y - 5), 2, "the nearest free ring")
  // B439 (DeepSeek review): a module's margin ring is open to belts only.
  const ringed: TerrainView = { ...terrain, block: (): number => OWN, belt: (): number => FREE }
  eq(pumpPoleSpot(state, ringed, policy, req, pump), undefined, "no pole on tiles only belts may use")
})

test("B147 (seed 11 g154): a stuck pipe route is rerouted with pipes around the stuck tile", () => {
  // The build's reroute rebuilt each connection without its fluid, so a pipe line was routed as a belt ("no belt-in
  // port") and the goal gave up its whole site over one pipe. Older routes have no stored limits: the facts give them.
  const terrain = asciiTerrain(field(80, 30))
  const state = newLayout()
  const well = box("well-rr", 3, 3, [{ id: "out", kind: "pipe-out", pos: { x: 2.5, y: 1.5 }, dir: EAST as 0, item: "crude-oil" }])
  const refinery = box("ref-rr", 5, 5, [{ id: "in", kind: "pipe-in", pos: { x: 0.5, y: 2.5 }, dir: EAST as 0, item: "crude-oil" }])
  place(state, well, 2, 10)
  place(state, refinery, 60, 9)
  const c: ConnectionRequest = { id: connectionId("crude-rr"), from: { module: "well-rr", port: "out" }, to: { module: "ref-rr", port: "in" }, fluid: FLUID }
  const job = runJob(newRoutingJob(request([well, refinery], [c], 80, 30), YELLOW, state), terrain, F, policy)
  eq(job.phase, "done", `phase: ${Object.values(job.failures ?? {}).join("; ")}`)
  const rid = routeId("route:crude-rr")
  const old = job.layout.routes[rid]
  eq(old.fluid?.extent, 320, "the route keeps its extent")
  old.fluid!.extent = undefined
  old.fluid!.maxUnderground = undefined
  // The stuck tile: a pipe-to-ground end in the middle of the line.
  const mid = old.steps[math.floor(old.steps.length / 2)]
  const avoid = { [tkey(mid.x, mid.y)]: true }
  const plan = planReroute(job.layout, terrain, F, policy, YELLOW, [rid], { x: 0, y: 0, w: 80, h: 30 }, avoid)
  ok(plan.ok, `reroute: ${plan.reason}`)
  const r = plan.layout.routes[plan.routes[0]]
  ok(r !== undefined && r.fluid?.name === "crude-oil", "a fluid route again")
  for (const st of r.steps) {
    ok(st.kind === "pipe" || st.kind === "pipe-ug-in" || st.kind === "pipe-ug-out" || st.kind === "pump", `a pipe step (${st.kind})`)
    ok(st.x !== mid.x || st.y !== mid.y, `avoids the stuck tile ${mid.x},${mid.y}`)
  }
  eq(checkLayout(plan.layout, terrain, () => 10).problems.length, 0)
  ok(plan.add.length > 0 && plan.add.every((e) => e.name !== "transport-belt"), "builds pipes, no belts")
})

test("B156: a pipe port the flood proves sealed re-places its consumer, like a belt seal", () => {
  // The refinery's in-water port outside tile (59,11) is a cliff: no pipe can stand there. The pipe search cannot route
  // and reports budget/exhaustion; the goal-side flood proves the pocket, and the consumer is placed again away from it.
  const rows: string[] = []
  for (let y = 0; y < 30; y++) rows.push(string.rep(".", 80))
  rows[11] = string.sub(rows[11], 1, 59) + "C" + string.sub(rows[11], 61)
  const terrain = asciiTerrain(rows)
  const state = newLayout()
  const well = box("well", 3, 3, [{ id: "out", kind: "pipe-out", pos: { x: 2.5, y: 1.5 }, dir: EAST as 0, item: "crude-oil" }])
  const refinery = box("ref", 5, 5, [{ id: "in", kind: "pipe-in", pos: { x: 0.5, y: 2.5 }, dir: EAST as 0, item: "crude-oil" }])
  place(state, well, 2, 10)
  place(state, refinery, 60, 9)
  const c: ConnectionRequest = { id: connectionId("crude"), from: { module: "well", port: "out" }, to: { module: "ref", port: "in" }, fluid: FLUID }
  const job = newRoutingJob(request([well, refinery], [c], 80, 30), YELLOW, state)
  // A routing job's modules are an existing base and never move. Here the refinery stands for a module this plan just
  // placed: unmark it as base so the B106 re-placement path applies (a real plan's own module has no `replaced` entry).
  job.replaced["ref"] = 0
  runJob(job, terrain, F, policy)
  eq(job.phase, "done", `phase: ${Object.values(job.failures ?? {}).join("; ")}`)
  ok((job.stats.replacements ?? 0) >= 1, `the sealed consumer moved (${job.stats.replacements ?? 0} replacements)`)
  ok(job.layout.routes["route:crude"]?.fluid !== undefined, "the re-placed consumer is piped")
  ok(
    (job.evidence ?? []).some((ev) => ev.kind === "route" && ev.mode === "pipe" && ev.sealed?.side === "goal"),
    "the failed pipe route carries its seal evidence",
  )
})

test("fluid route: a pumpjack field placed on its wells (fixed) pipes crude to a plastic block the planner places", () => {
  const terrain = asciiTerrain(field(140, 80))
  const wells = [
    { x: 10, y: 10, perSecond: 10 },
    { x: 16, y: 11, perSecond: 10 },
    { x: 12, y: 16, perSecond: 10 },
  ]
  const oil = pumpjackField(F, { wells })
  const plastic = fluidChain(F, { recipe: "plastic-bar", chemPlants: 2, refineries: 2 })
  // The field's footprint starts M tiles before the first well's pumpjack (wells' min x/y − 1 − M).
  const at = { x: 10 - 1 - 2, y: 10 - 1 - 2 }
  const req: PlanRequest = {
    modules: [
      { id: "oil", def: oil, at },
      { id: "plastic", def: plastic },
    ],
    connections: [{ id: connectionId("crude"), from: { module: "oil", port: "out-crude-oil" }, to: { module: "plastic", port: "in-crude-oil" }, fluid: FLUID }],
    center: { x: 60, y: 30 },
    region: { x: 0, y: 0, w: 140, h: 80 },
  }
  const job = runJob(newPlanJob(req, YELLOW), terrain, F, policy)
  eq(job.phase, "done", `phase: ${Object.values(job.failures ?? {}).join("; ")}`)
  const m = job.layout.modules.find((x) => x.id === "oil")!
  ok(m.origin.x === at.x && m.origin.y === at.y, `the field sits on its wells (${m.origin.x},${m.origin.y})`)
  eq(checkLayout(job.layout, terrain, () => 10).problems.length, 0)
  ok(job.layout.routes["route:crude"]?.fluid !== undefined, "crude is piped")
})

test("fluid route: B119 a field with cliffs in its box routes around them, leaves out a walled-off well, and is placed", () => {
  const rows = field(140, 80)
  // A ring of cliff around the middle well (x 17..23, y 7..13): its pumpjack cannot be piped out.
  const cliffs: string[] = []
  for (let x = 17; x <= 23; x++) for (let y = 7; y <= 13; y++) if (x === 17 || x === 23 || y === 7 || y === 13) cliffs.push(`${x},${y}`)
  for (const k of cliffs) {
    const [xs, ys] = string.match(k, "^(%d+),(%d+)$")
    const x = tonumber(xs)!
    const y = tonumber(ys)!
    rows[y] = string.sub(rows[y], 1, x) + "C" + string.sub(rows[y], x + 2)
  }
  const terrain = asciiTerrain(rows)
  const wells = [
    { x: 10, y: 10, perSecond: 10 },
    { x: 20, y: 10, perSecond: 10 },
    { x: 30, y: 11, perSecond: 10 },
  ]
  const oil = pumpjackField(F, { wells, obstacles: cliffs.join(";") })
  let jacks = 0
  for (const e of oil.entities) if (e.name === "pumpjack") jacks++
  eq(jacks, 2, "the walled-off well is left out")
  const plastic = fluidChain(F, { recipe: "plastic-bar", chemPlants: 2, refineries: 2 })
  const at = { x: 10 - 1 - 2, y: 10 - 1 - 2 }
  const req: PlanRequest = {
    modules: [
      { id: "oil", def: oil, at },
      { id: "plastic", def: plastic },
    ],
    connections: [{ id: connectionId("crude"), from: { module: "oil", port: "out-crude-oil" }, to: { module: "plastic", port: "in-crude-oil" }, fluid: FLUID }],
    center: { x: 60, y: 30 },
    region: { x: 0, y: 0, w: 140, h: 80 },
  }
  const job = runJob(newPlanJob(req, YELLOW), terrain, F, policy)
  eq(job.phase, "done", `phase: ${Object.values(job.failures ?? {}).join("; ")}`)
  const m = job.layout.modules.find((x) => x.id === "oil")!
  for (const e of m.def.entities) {
    const x = math.floor(m.origin.x + e.x)
    const y = math.floor(m.origin.y + e.y)
    ok(cliffs.indexOf(`${x},${y}`) < 0, `${e.name} at ${x},${y} stands on a cliff`)
  }
  ok(job.layout.routes["route:crude"]?.fluid !== undefined, "crude is piped")
})

test("fluid route: B120 two chains fed from one field's port: the second taps the first line", () => {
  const terrain = asciiTerrain(field(140, 80))
  const wells = [
    { x: 10, y: 10, perSecond: 10 },
    { x: 16, y: 11, perSecond: 10 },
  ]
  const oil = pumpjackField(F, { wells })
  const plastic = fluidChain(F, { recipe: "plastic-bar", chemPlants: 2, refineries: 2 })
  const sulfur = fluidChain(F, { recipe: "sulfur", chemPlants: 1, refineries: 1 })
  const at = { x: 10 - 1 - 2, y: 10 - 1 - 2 }
  const req: PlanRequest = {
    modules: [
      { id: "oil", def: oil, at },
      { id: "plastic", def: plastic },
      { id: "sulfur", def: sulfur },
    ],
    connections: [
      { id: connectionId("crude-plastic"), from: { module: "oil", port: "out-crude-oil" }, to: { module: "plastic", port: "in-crude-oil" }, fluid: FLUID },
      { id: connectionId("crude-sulfur"), from: { module: "oil", port: "out-crude-oil" }, to: { module: "sulfur", port: "in-crude-oil" }, fluid: FLUID },
    ],
    center: { x: 60, y: 30 },
    region: { x: 0, y: 0, w: 140, h: 80 },
  }
  const job = runJob(newPlanJob(req, YELLOW), terrain, F, policy)
  eq(job.phase, "done", `phase: ${Object.values(job.failures ?? {}).join("; ")}`)
  const a = job.layout.routes["route:crude-plastic"]
  const b = job.layout.routes["route:crude-sulfur"]
  ok(a !== undefined && b !== undefined, "both chains are piped")
  ok(a.tapOf !== undefined || b.tapOf !== undefined, "one line taps the other")
  eq(checkLayout(job.layout, terrain, () => 10).problems.join("; "), "")
})

test("B270: a relocated consumer's fluid trunk keeps its taps: the tap takes over the pipes up to the one it joins", () => {
  const terrain = asciiTerrain(field(260, 40))
  const state = newLayout()
  const gen = { ...box("gen", 5, 3, []), entities: [{ name: "steam-engine", x: 2.5, y: 1.5, dir: EAST as 0 }, { name: "small-electric-pole", x: 0.5, y: 0.5 }] }
  const src = box("src", 1, 1, [{ id: "out", kind: "pipe-out", pos: { x: 0.5, y: 0.5 }, dir: EAST as 0, item: "crude-oil" }])
  const b = box("b", 1, 1, [{ id: "in", kind: "pipe-in", pos: { x: 0.5, y: 0.5 }, dir: EAST as 0, item: "crude-oil" }])
  const c = box("c", 1, 1, [{ id: "in", kind: "pipe-in", pos: { x: 0.5, y: 0.5 }, dir: SOUTH as 0, item: "crude-oil" }])
  place(state, gen, 2, 2)
  place(state, src, 2, 10)
  // The trunk bends (plain pipes there): a straight one is all pipe-to-ground pairs, which nothing can tap.
  place(state, b, 230, 30)
  place(state, c, 120, 38)
  const fluid = { ...FLUID, extent: 60 }
  const cb: ConnectionRequest = { id: connectionId("sb"), from: { module: "src", port: "out" }, to: { module: "b", port: "in" }, fluid }
  const cc: ConnectionRequest = { id: connectionId("sc"), from: { module: "src", port: "out" }, to: { module: "c", port: "in" }, fluid }
  const req = { ...request([gen, src, b, c], [cb, cc], 260, 40), poles: "small-electric-pole" }
  const jc = runJob(newRoutingJob(req, YELLOW, state, ["sb", "sc"]), terrain, F, policy)
  eq(jc.phase, "done", `both lines: ${Object.values(jc.failures ?? {}).join("; ")}`)
  const tap = state.routes["route:sc"]
  eq(tap.tapOf, "route:sb", "c's line taps the trunk to b")
  const trunk = state.routes["route:sb"]
  const s0 = tap.steps[0]
  let at = -1
  for (let i = 0; i < trunk.steps.length; i++) if (trunk.steps[i].kind === "pipe" && math.abs(trunk.steps[i].x - s0.x) + math.abs(trunk.steps[i].y - s0.y) === 1) at = i
  ok(at >= 0, "the tap starts beside a trunk pipe")
  const keptPumps = trunk.steps.slice(0, at + 1).filter((st) => st.kind === "pump").length
  ok(keptPumps > 0, `the kept part has a pump (${keptPumps}; joined at step ${at} of ${trunk.steps.length})`)
  const tail: Record<number, boolean> = {}
  for (let i = at + 1; i < trunk.steps.length; i++) tail[tkey(trunk.steps[i].x, trunk.steps[i].y)] = true
  const fmt = (es: { name: string; x: number; y: number; dir: number }[]) => es.map((e) => `${e.name}@${e.x},${e.y}/${e.dir}`).sort().join(" ")
  const before = routeEntities(state).filter((e) => !tail[tkey(math.floor(e.x), math.floor(e.y))] && !(e.name === "pump" && tail[tkey(math.floor(e.x - 0.5), math.floor(e.y - 0.5))]))
  const tapLength = tap.length
  // B584: what goes on when b goes (`relocate`): the line of c, which taps b's.
  const trial = cloneLayout(state)
  const handed = handOver(trial, "b")
  eq(handed.renamed["route:sb"], "route:sc", "the check sees the tap take over the line")
  ok(routesLand(trial, ["route:sc"], { module: "c", port: "in" }), "c keeps its supply when b goes")
  const out = rerootInputs(state, "b")
  eq(out.renamed["route:sb"], "route:sc", "the tap carries the trunk now")
  eq(state.routes["route:sb"], undefined, "the trunk to b is gone")
  const r = state.routes["route:sc"]
  eq(r.tapOf, undefined, "no longer a tap")
  eq(r.from?.module, "src", "starts at the source's port")
  eq(r.length, tapLength + at + 1, "the trunk's pieces up to the joined pipe joined it")
  eq(fmt(routeEntities(state)), fmt(before), "the same pieces, minus the trunk's tail")
  const poles = (state.poles ?? []).filter((p) => p.line === "pump:route:sc").length
  ok(poles >= keptPumps, `the kept pumps keep their poles (${poles} poles, ${keptPumps} kept pumps)`)
  eq((state.poles ?? []).filter((p) => p.line === "pump:route:sb").length, 0, "no pole is left on the trunk's line")
  eq(checkLayout(state, terrain, () => 10).problems.join("; "), "")
})

test("fluid route: pumps on a long line get a pole each, joined to the power network by the pole step", () => {
  const terrain = asciiTerrain(field(260, 30))
  const state = newLayout()
  // A generator (steam engine + pole) near the start; the line needs a pump every 100 tiles.
  const gen = { ...box("gen", 5, 3, []), entities: [{ name: "steam-engine", x: 2.5, y: 1.5, dir: EAST as 0 }, { name: "small-electric-pole", x: 0.5, y: 0.5 }] }
  const src = box("src", 1, 1, [{ id: "out", kind: "pipe-out", pos: { x: 0.5, y: 0.5 }, dir: EAST as 0, item: "crude-oil" }])
  const dst = box("dst", 1, 1, [{ id: "in", kind: "pipe-in", pos: { x: 0.5, y: 0.5 }, dir: EAST as 0, item: "crude-oil" }])
  place(state, gen, 2, 2)
  place(state, src, 2, 10)
  place(state, dst, 230, 10)
  const c: ConnectionRequest = { id: connectionId("crude"), from: { module: "src", port: "out" }, to: { module: "dst", port: "in" }, fluid: { ...FLUID, extent: 100 } }
  const req = { ...request([gen, src, dst], [c], 260, 30), poles: "small-electric-pole" }
  const job = runJob(newRoutingJob(req, YELLOW, state), terrain, F, policy)
  eq(job.phase, "done", `phase: ${Object.values(job.failures ?? {}).join("; ")}`)
  let pumps = 0
  for (const st of job.layout.routes["route:crude"].steps) if (st.kind === "pump") pumps++
  ok(pumps >= 2, `pumps on a 228-tile line with extent 100 (${pumps})`)
  const line = (job.layout.poleLines ?? []).find((l) => l.from === "pump")
  ok(line !== undefined && line.poles.length === pumps, "a pole beside each pump")
  eq(unpoweredModules(job.layout, F).join(","), "", "every pump pole joined the network")
  eq(checkLayout(job.layout, terrain, () => 10).problems.length, 0)
})

test("B146 (seed 11 g154): a port's run inside its module counts its own fluid's pipes only", () => {
  // The oil complex's water reaches its plants along the bottom row, the west column and the top manifold (19 + 25 + 19
  // tiles, plus risers); its gas, oil and lube manifolds and their pipe-to-ground risers are other segments. Counting
  // every pipe read 221 and left the water line 91 tiles of the extent.
  const def = oilComplex(F, { units: 1 })
  const port = (id: string): Port => def.ports.find((q) => q.id === id)!
  const water = fluidExtent(defPortSegment(def, port("in-water")).bounds)
  ok(water >= 25 && water <= 30, `water extent ${water}`)
  const all = def.entities.filter((e) => e.name === "pipe").length
  for (const id of ["in-crude-oil", "out-petroleum-gas", "out-lubricant"]) {
    const r = fluidExtent(defPortSegment(def, port(id)).bounds)
    ok(r < all / 2, `${id} run ${r} of ${all} pipes`)
  }
})

test("fluid route: a 1000-tile line places pumps across the pipeline extent", () => {
  // M7d.5 g198: a third oil complex drew crude from a field ~1000 tiles away. The plan failed "no pipe path"; before
  // blaming the field or its terrain, pin that the router itself can carry a line past `default_pipeline_extent`.
  const W = 1100
  const H = 40
  const terrain = asciiTerrain(field(W, H))
  const state = newLayout()
  const well = box("far-well", 3, 3, [{ id: "out", kind: "pipe-out", pos: { x: 2.5, y: 1.5 }, dir: EAST as 0, item: "crude-oil" }])
  const refinery = box("far-ref", 5, 5, [{ id: "in", kind: "pipe-in", pos: { x: 0.5, y: 2.5 }, dir: EAST as 0, item: "crude-oil" }])
  place(state, well, 5, 18)
  place(state, refinery, W - 10, 17)
  const c: ConnectionRequest = { id: connectionId("far-crude"), from: { module: "far-well", port: "out" }, to: { module: "far-ref", port: "in" }, fluid: FLUID }
  const job = runJob(newRoutingJob(request([well, refinery], [c], W, H), YELLOW, state), terrain, F, policy)
  eq(job.phase, "done", `phase: ${Object.values(job.failures ?? {}).join("; ")}`)
  let pumps = 0
  for (const st of job.layout.routes["route:far-crude"].steps) if (st.kind === "pump") pumps++
  ok(pumps >= 3, `pumps on a ~1000-tile line (${pumps})`)
  eq(checkLayout(job.layout, terrain, () => 10).problems.length, 0)
})

/**
 * B398 (`fx8` seed 11, 11.3 h): one offshore pump fed seven water consumers through a trunk and its taps. The tap into
 * oil complex n130 ran plain pipes beside the complex's water manifold before its B362 pump arrival, so the manifold
 * joined the trunk's segment ahead of the pump (x 880..1204: 325 tiles past the 320 extent) and nothing flowed. The same
 * shape, scaled to a 19-tile extent: a trunk from a source to `a`, a tap to `b`, whose water manifold runs down its west
 * edge, a two-tile corridor along that edge (the trunk: plain pipes x 5..7). Joined to the manifold the tap's segment spans 20 columns; kept apart, 19.
 */
const B398_FLUID = { ...FLUID, name: "water", extent: 19 }
function b398Setup(): { terrain: ReturnType<typeof asciiTerrain>; job: ReturnType<typeof runJob>; manifold: Record<number, boolean>; b: PlacedModule } {
  const rows = field(40, 26)
  for (let y = 9; y <= 18; y++) rows[y] = string.rep("#", 22) + rows[y].substring(22)
  const terrain = asciiTerrain(rows)
  const state = newLayout()
  const well = box("w398", 3, 3, [{ id: "out", kind: "pipe-out", pos: { x: 2.5, y: 1.5 }, dir: EAST as 0, item: "water" }])
  const a = box("a398", 3, 3, [{ id: "in", kind: "pipe-in", pos: { x: 1.5, y: 0.5 }, dir: SOUTH as 0, item: "water" }])
  const bDef = box("b398", 3, 12, [{ id: "in", kind: "pipe-in", pos: { x: 0.5, y: 11.5 }, dir: EAST as 0, item: "water" }])
  for (let y = 0; y < 12; y++) bDef.entities.push({ name: "pipe", x: 0.5, y: y + 0.5 })
  place(state, well, 2, 3)
  place(state, a, 6, 6)
  const b = place(state, bDef, 24, 9)
  const manifold: Record<number, boolean> = {}
  for (let y = 9; y <= 20; y++) manifold[tkey(24, y)] = true
  const trunk: ConnectionRequest = { id: connectionId("w-a398"), from: { module: "w398", port: "out" }, to: { module: "a398", port: "in" }, fluid: B398_FLUID }
  const tap: ConnectionRequest = { id: connectionId("w-b398"), from: { module: "w398", port: "out" }, to: { module: "b398", port: "in" }, fluid: B398_FLUID }
  const job = runJob(newRoutingJob(request([well, a, bDef], [trunk, tap], 40, 26), YELLOW, state), terrain, F, policy)
  return { terrain, job, manifold, b }
}

function maxSegment(layout: LayoutState): number {
  let most = 0
  for (const [, extents] of pairs(fluidSegments(layout, "water"))) for (const v of extents) most = math.max(most, v)
  return most
}

/** Plain pipes of route `rid` beside a manifold pipe, other than through the port at the goal tile. */
function touches(layout: LayoutState, rid: string, manifold: Record<number, boolean>, goal: { x: number; y: number }): string[] {
  const out: string[] = []
  for (const st of layout.routes[rid].steps) {
    if (st.kind !== "pipe" || (st.x === goal.x && st.y === goal.y)) continue
    for (let d = 0; d < 4; d++) if (manifold[tkey(st.x + DX[d], st.y + DY[d])]) out.push(`${st.x},${st.y}`)
  }
  return out
}

test("B398: a tap never runs beside its goal's manifold before a pump arrival", () => {
  const { job, manifold } = b398Setup()
  eq(job.phase, "done", `phase: ${Object.values(job.failures ?? {}).join("; ")}`)
  const tap = job.layout.routes["route:w-b398"]
  ok(tap !== undefined && tap.tapOf === "route:w-a398", "the second line taps the trunk")
  ok(tap.steps.some((st) => st.kind === "pump"), "the 20-column join needs a pump")
  eq(touches(job.layout, "route:w-b398", manifold, { x: 23, y: 20 }).join(" "), "", "no plain pipe beside the manifold")
  ok(maxSegment(job.layout) <= 19, `every segment within the extent (${maxSegment(job.layout)})`)
  eq(checkLayout(job.layout, asciiTerrain(field(40, 26)), () => 10).problems.length, 0)
})

test("B398: the B248 repair reroutes a tap joined to its goal's manifold, and its check sees the fault gone", () => {
  const { terrain, job, manifold } = b398Setup()
  eq(job.phase, "done", `phase: ${Object.values(job.failures ?? {}).join("; ")}`)
  // The soak's shape: down the corridor beside the manifold, round to a pump arrival at the goal tile (23, 20).
  const steps: RouteStep[] = [{ kind: "pipe", x: 6, y: 3, dir: 1 }]
  for (let x = 7; x <= 23; x++) steps.push({ kind: "pipe", x, y: 3, dir: x === 23 ? 2 : 1 })
  for (let y = 4; y <= 19; y++) steps.push({ kind: "pipe", x: 23, y, dir: y === 19 ? 3 : 2 })
  steps.push({ kind: "pipe", x: 22, y: 19, dir: 3 }, { kind: "pipe", x: 21, y: 19, dir: 2 }, { kind: "pipe", x: 21, y: 20, dir: 1 }, { kind: "pump", x: 22, y: 20, dir: 1 })
  const good = job.layout.routes["route:w-b398"]
  const tiles: number[] = []
  for (const st of steps) {
    tiles.push(tkey(st.x, st.y))
    if (st.kind === "pump") tiles.push(tkey(st.x + DX[st.dir], st.y + DY[st.dir]))
  }
  commitRoute(job.layout, { ...good, steps, tiles, spans: [], length: steps.length, undergrounds: 0 })
  ok(touches(job.layout, "route:w-b398", manifold, { x: 23, y: 20 }).length > 0, "the bad tap runs beside the manifold")
  eq(maxSegment(job.layout), 20, "joined to the manifold ahead of its pump: 20 columns")
  const long = overlongTaps(job.layout, ["route:w-a398", "route:w-b398"])
  eq(long.join(","), "route:w-b398", "the repair picks the tap")
  const before = overlongSegment(job.layout, long)
  ok(before.taps.length === 1 && before.extent === 20, "a reroute leaving this layout would not be built")
  const plan = planReroute(job.layout, terrain, F, policy, YELLOW, long, { x: 0, y: 0, w: 40, h: 26 })
  ok(plan.ok, `reroute: ${plan.reason}`)
  eq(touches(plan.layout, "route:w-b398", manifold, { x: 23, y: 20 }).join(" "), "", "rerouted apart from the manifold")
  ok(maxSegment(plan.layout) <= 19, `within the extent (${maxSegment(plan.layout)})`)
  eq(overlongSegment(plan.layout, plan.routes).taps.length, 0, "the repair's check sees the fault gone")
})

test("B488 (hh67 seed 1212121): a steam block's water runs on through all its boilers", () => {
  // The pipes spanned 301 tiles and the plan let the 6-boiler block join; its row made them 325 and the game stopped the
  // water to every consumer for eight game-hours.
  const def = steamBlock(F, { boilers: 6, water: "pipe" })
  const port = def.ports.find((p) => p.id === "in-water")!
  eq(fluidExtent(defPortSegment(def, port).bounds), 25, "the pipe and six boilers with a pipe behind each")
  for (const dir of [1, 2, 3]) {
    const turned = transformModule(def, { rot: dir, mirror: false } as never)
    eq(fluidExtent(defPortSegment(turned, turned.ports.find((p) => p.id === "in-water")!).bounds), 25, `turned ${dir}`)
  }
})

test("B656 (full31-rand seed 2034469): a tank counts as part of the line it hangs on", () => {
  // The gas line read 320 tiles, the limit; the complex's tank made it 323 and the game stopped the gas.
  const def = oilComplex(F, { units: 1 })
  for (let rot = 0; rot < 4; rot++) {
    const turned = transformModule(def, { rot, mirror: false } as never)
    for (const [id, want] of [["out-petroleum-gas", 1], ["out-lubricant", 1], ["in-water", 0], ["in-crude-oil", 0]] as [string, number][]) {
      const segment = defPortSegment(turned, turned.ports.find((p) => p.id === id)!)
      const b = segment.bounds!
      let held = 0
      for (const e of turned.entities) {
        if (e.name !== "storage-tank" || segment.tiles[tkey(math.floor(e.x), math.floor(e.y))] !== true) continue
        held++
        ok(e.x - 1.5 >= b.minX && e.x + 1.5 <= b.maxX + 1 && e.y - 1.5 >= b.minY && e.y + 1.5 <= b.maxY + 1, `${id}: the whole tank is inside the bounds`)
      }
      eq(held, want, `${id}'s tanks, turned ${rot}`)
    }
  }
})

run("fluid-route")
