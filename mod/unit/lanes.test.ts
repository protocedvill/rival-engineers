// B432 / P147: lanes of ports nothing feeds yet, judged by the router (planner/lanes.ts).
import { eq, ok, run, test } from "./harness"
import { EAST, ModuleDef, Port } from "../src/modules/types"
import { IDENTITY } from "../src/modules/geometry"
import { beltTiers } from "../src/planner/capacity"
import { asciiTerrain, FREE, keyX, TerrainView, UNKNOWN, WATER } from "../src/planner/grid"
import { checkLayout, commitModule, findModule, LayoutState, newLayout, removeModule } from "../src/planner/layout"
import { closedLanes, sealedInputs, settleLanes } from "../src/planner/lanes"
import { cloneLayout, newPlanJob, newRoutingJob, PlanRequest, runJob } from "../src/planner/plan"
import { EARLY_COMPACT, LayoutPolicy } from "../src/planner/policy"
import { portWayOut } from "../src/planner/router"
import { connectionId, moduleId } from "../src/shared/ids"
import { vanillaFacts as F } from "./vanilla-facts"

const POLICY: LayoutPolicy = { ...EARLY_COMPACT, router: { ...EARLY_COMPACT.router, laneEscape: 20 } }
const TIERS = beltTiers(F)

function box(id: string, w: number, h: number, ports: Port[]): ModuleDef {
  return { id, version: 1, footprint: { w, h }, entities: [], ports, rates: { inputs: [], outputs: [] } } as unknown as ModuleDef
}

function place(state: LayoutState, def: ModuleDef, x: number, y: number): void {
  commitModule(state, { id: moduleId(def.id), canonical: def, def, transform: IDENTITY, origin: { x, y }, rect: { x, y, w: def.footprint.w, h: def.footprint.h } }, F, 0)
}

const packIn = (id: string, y: number): Port => ({ id, kind: "belt-in", pos: { x: 0.5, y: y + 0.5 }, dir: EAST as 0, item: `${id}-science-pack` })
const LABS = box("labs", 5, 5, [packIn("red", 1), packIn("blue", 3)])

/** 60×60 free ground; `wall(x, y)`: water. */
function ground(wall?: (this: void, x: number, y: number) => boolean): TerrainView {
  const rows: string[] = []
  for (let y = 0; y < 60; y++) {
    let r = ""
    for (let x = 0; x < 60; x++) r += wall?.(x, y) === true ? "~" : "."
    rows.push(r)
  }
  const t = asciiTerrain(rows)
  return { ...t, belt: (x, y) => t.block(x, y) }
}

function laneTiles(state: LayoutState, port: string): number[] {
  const out: number[] = []
  for (const [k, tag] of pairs(state.reserved)) if (tag === `lane:p:labs.${port}`) out.push(k as number)
  return out
}

/** Water around the labs' west side: a moat `thick` tiles wide, `gap` tiles from it. */
function moat(thick: number): (this: void, x: number, y: number) => boolean {
  return (x, y) => x >= 24 && x <= 42 && y >= 24 && y <= 42 && !(x >= 24 + thick && x <= 42 - thick && y >= 24 + thick && y <= 42 - thick)
}

test("the way out of a port is the router's: over open ground, under a narrow band, not under a wide one", () => {
  const state = newLayout()
  place(state, LABS, 33, 30)
  const m = findModule(state, "labs")!
  const p = m.def.ports[0]
  const open = portWayOut(state, ground(), POLICY, m, p, 5, 20)
  ok(open !== undefined, "open ground")
  ok(open!.tiles.every((k) => keyX(k) < 33), "it leaves on the port's side")
  ok(portWayOut(state, ground(moat(4)), POLICY, m, p, 5, 20) !== undefined, "under four tiles")
  ok(portWayOut(state, ground(moat(5)), POLICY, m, p, 5, 20) === undefined, "not under five")
  ok(portWayOut(state, ground(moat(5)), POLICY, m, p, 7, 20) !== undefined, "a fast underground gets under five")
  eq(sealedInputs(state, ground(moat(5)), POLICY, "labs", { blue: true }, 20).join(","), "red", "only the port nothing feeds")
})

test("unexplored ground and a large island are ways out, a small one is not", () => {
  const state = newLayout()
  place(state, LABS, 33, 30)
  const m = findModule(state, "labs")!
  const p = m.def.ports[0]
  const known: TerrainView = { block: (x: number, y: number) => (x >= 20 && y >= 20 && x < 45 && y < 45 ? FREE : UNKNOWN), ore: () => undefined }
  ok(portWayOut(state, { ...known, belt: (x, y) => known.block(x, y) }, POLICY, m, p, 5, 160) !== undefined, "the edge of what is explored")
  const island = (half: number): TerrainView => {
    const block = (x: number, y: number): number => (math.abs(x - 35) <= half && math.abs(y - 32) <= half ? FREE : WATER)
    return { block: (x, y) => block(x, y), belt: (x, y) => block(x, y), ore: () => undefined }
  }
  ok(portWayOut(state, island(40), POLICY, m, p, 5, 160) !== undefined, "an island of 81 by 81")
  ok(portWayOut(state, island(12), POLICY, m, p, 5, 160) === undefined, "25 by 25 is a pocket")
})

test("P147: labs keep a lane for each unused science input until it is fed or they go", () => {
  const terrain = ground()
  const state = newLayout()
  place(state, LABS, 33, 30)
  settleLanes(state, terrain, POLICY)
  ok(laneTiles(state, "red").length > 0 && laneTiles(state, "blue").length > 0, "both inputs have a lane")
  eq(checkLayout(state, terrain, () => 5).problems.length, 0, "the layout is consistent")
  const before = [...laneTiles(state, "blue")].sort((a, b) => a - b).join(",")
  settleLanes(state, terrain, POLICY)
  eq([...laneTiles(state, "blue")].sort((a, b) => a - b).join(","), before, "a second look moves nothing")
  // A module may not stand on the lane, and a plan puts it elsewhere.
  place(state, box("src", 3, 3, [{ id: "out", kind: "belt-out", pos: { x: 2.5, y: 1.5 }, dir: EAST as 0, item: "red-science-pack" }]), 5, 30)
  const conn = { id: connectionId("red"), from: { module: moduleId("src"), port: "out" }, to: { module: moduleId("labs"), port: "red" } }
  const job = runJob(newRoutingJob({ modules: [], connections: [conn], center: { x: 30, y: 30 }, region: { x: 0, y: 0, w: 60, h: 60 } }, TIERS[0], state), terrain, F, POLICY, 100000)
  eq(job.phase, "done")
  eq(laneTiles(job.layout, "red").length, 0, "the fed input's lane is gone")
  ok(laneTiles(job.layout, "blue").length > 0, "the other's stays")
  removeModule(job.layout, "labs", F)
  eq(laneTiles(job.layout, "blue").length, 0, "removed labs leave no lane")
})

test("B432: a lane counts as closed only when the layout before had a way out", () => {
  const terrain = ground()
  const base = newLayout()
  place(base, LABS, 33, 30)
  const layout = cloneLayout(base)
  // Water modules hold undergrounds of their own (nothing passes under them): a ring round the labs.
  const dam = { ...box("dam", 1, 1, []), entities: [{ name: "underground-belt", x: 0.5, y: 0.5 }] } as unknown as ModuleDef
  let n = 0
  for (let x = 28; x <= 42; x++) {
    for (let y = 26; y <= 38; y++) {
      if (x !== 28 && x !== 42 && y !== 26 && y !== 38) continue
      place(layout, { ...dam, id: `dam${n++}` } as ModuleDef, x, y)
    }
  }
  eq(base.modules.flatMap((m) => closedLanes(base, layout, terrain, POLICY, m)).map((l) => l.tag).join(","), "p:labs.red,p:labs.blue")
  eq(layout.modules.flatMap((m) => closedLanes(layout, layout, terrain, POLICY, m)).length, 0, "closed before: not this plan's doing")
})

test("P147: a belt boxed in with its own undergrounds goes in with the longest the force can build", () => {
  const terrain = ground(moat(5))
  const base = newLayout()
  place(base, LABS, 33, 30)
  place(base, box("src", 3, 3, [{ id: "out", kind: "belt-out", pos: { x: 2.5, y: 1.5 }, dir: EAST as 0, item: "red-science-pack" }]), 5, 30)
  for (const m of base.modules) m.fixed = true
  const conn = { id: connectionId("red"), from: { module: moduleId("src"), port: "out" }, to: { module: moduleId("labs"), port: "red" } }
  const request = (longHop: PlanRequest["longHop"]): PlanRequest => ({ modules: [], connections: [{ ...conn }], center: { x: 30, y: 30 }, region: { x: 0, y: 0, w: 60, h: 60 }, longHop })
  const plain = runJob(newPlanJob(request(undefined), TIERS[0], base, TIERS), terrain, F, POLICY, 100000)
  eq(plain.phase, "failed", "no way in with yellow undergrounds")
  const fast = runJob(newPlanJob(request({ underground: "fast-underground-belt", maxUnderground: 7 }), TIERS[0], base, TIERS), terrain, F, POLICY, 100000)
  eq(fast.phase, "done", "fast ones reach")
  const r = fast.layout.routes[fast.layout.routeOrder[0]]
  eq(`${r.belt} ${r.underground}`, "transport-belt fast-underground-belt", "the belt itself stays yellow")
  eq(checkLayout(fast.layout, terrain, (ug) => (ug === "fast-underground-belt" ? 7 : 5)).problems.join("; "), "", "a valid layout")
})
test("B634 (user, 2026-12-30): a plan keeps a way out from the belt of a maker with room", () => {
  // The maker feeds the labs beside it; the water leaves one gap, in the south, that a belt passing by would take.
  const wet = (x: number, y: number): boolean => x >= 8 && x <= 44 && y >= 20 && y <= 40 && !(x >= 14 && x <= 38 && y >= 26 && y <= 34) && !(x === 25 && y > 34)
  const terrain = ground(wet)
  const base = newLayout()
  const SHORT: LayoutPolicy = { ...POLICY, router: { ...POLICY.router, laneEscape: 30 } }
  const src = { ...box("src", 3, 3, [{ id: "out", kind: "belt-out", pos: { x: 2.5, y: 1.5 }, dir: EAST as 0, item: "red-science-pack" }]), id: "src" }
  place(base, src, 15, 29)
  place(base, LABS, 34, 29)
  const red = { id: connectionId("red"), from: { module: moduleId("src"), port: "out" }, to: { module: moduleId("labs"), port: "red" } }
  const fed = runJob(newRoutingJob({ modules: [], connections: [red], center: { x: 30, y: 30 }, region: { x: 0, y: 0, w: 60, h: 60 } }, TIERS[0], base), terrain, F, POLICY, 100000)
  eq(fed.phase, "done")
  const m = findModule(fed.layout, "src")!
  const way = portWayOut(fed.layout, terrain, SHORT, m, m.def.ports[0], 5, 30)
  ok(way !== undefined, "out by a splitter on its belt and through the gap")
  const shut = cloneLayout(fed.layout)
  place(shut, { ...box("plug", 1, 1, []), entities: [{ name: "underground-belt", x: 0.5, y: 0.5 }] } as unknown as ModuleDef, 25, 36)
  eq(closedLanes(fed.layout, shut, terrain, SHORT, m).length, 0, "a maker with no room needs none")
  fed.layout.roomy = { src: true }
  eq(cloneLayout(fed.layout).roomy?.src, true, "a plan's copy knows it")
  eq(closedLanes(fed.layout, shut, terrain, SHORT, m, true).length, 1, "one with room does")
})
run("lanes")
