// P138: a growth or a mine's move keeps the lines its new ground does not touch, and lays only the lost stretch again.

import { BeltTier, beltTiers } from "../src/planner/capacity"
import { ConnectionId, connectionId, moduleId, RouteId } from "../src/shared/ids"
import { miningOutpost, smelterColumn } from "../src/modules/generators"
import { FOREIGN, FREE, tkey, TerrainView, WATER } from "../src/planner/grid"
import { interruptingPickups, planGrowth } from "../src/planner/grow"
import { keepLines } from "../src/planner/keep-lines"
import { checkLayout, checkLayoutIndexes, commitModule, findModule, landsDownstream, LayoutState, markModule, newLayout, PlacedModule, portOutside, ripRoute, unmarkModule } from "../src/planner/layout"
import { cloneLayout, newRoutingJob, runJob } from "../src/planner/plan"
import { tryExpand } from "../src/planner/placement"
import { LayoutPolicy, selectPolicy } from "../src/planner/policy"
import { prepareWholePatchPlacement } from "../src/planner/whole-patch"
import { eq, ok, run, test } from "./harness"
import { vanillaFacts as F } from "./vanilla-facts"

const TIER = beltTiers(F)[0]
const TAP: LayoutPolicy = { ...selectPolicy("early-compact", {}), topology: "splitter-tap" }
const REGION = { x: 0, y: 0, w: 200, h: 120 }
const OPEN: TerrainView = { block: () => FREE, ore: () => undefined }

function smelter(state: LayoutState, id: string, x: number, y: number): PlacedModule {
  const def = smelterColumn(F, { recipe: "iron-plate", furnaces: 4 })
  const m: PlacedModule = { id: moduleId(id), canonical: def, def, transform: { rot: 0, mirror: false }, origin: { x, y }, rect: { x, y, w: def.footprint.w, h: def.footprint.h }, fixed: true }
  commitModule(state, m, F, 2)
  return m
}

function connect(state: LayoutState, view: TerrainView, conns: { id: string; from: [string, string]; to: [string, string] }[]): LayoutState {
  const job = runJob(newRoutingJob({ modules: [], connections: conns.map((c) => ({ id: connectionId(c.id), from: { module: moduleId(c.from[0]), port: c.from[1] }, to: { module: moduleId(c.to[0]), port: c.to[1] } })), center: { x: 60, y: 60 }, region: REGION }, TIER, state), view, F, TAP)
  eq(job.phase, "done", "routed")
  for (const rid of job.layout.routeOrder) job.layout.routes[rid].fixed = true
  return job.layout
}

/** No new fault in the layout, and every line still brings its items to its consumer. */
function sound(l: LayoutState): void {
  const index = checkLayoutIndexes(l).problems
  eq(index.length, 0, `index problems (${index.join("; ")})`)
  const geo = checkLayout(l, OPEN, () => TIER.maxUnderground).problems
  eq(geo.length, 0, `layout problems (${geo.join("; ")})`)
  for (const id of l.routeOrder) ok(landsDownstream(l, id, l.routes[id].to), `${id} reaches its consumer`)
}

/** A completed whole-patch mine at the left of a long patch, its ore line to one smelter and a tap to another. */
function wornMine(): { base: LayoutState; done: TerrainView } {
  const ore = (x: number, y: number): string | undefined => (x >= 20 && x < 100 && y >= 80 && y < 94 ? "iron-ore" : undefined)
  const view: TerrainView = { block: () => FREE, ore: (x, y) => ore(x, y) }
  const state = newLayout()
  const raw = miningOutpost(F, { resource: "iron-ore", rows: 2, sides: 1 })
  const mine: PlacedModule = { id: moduleId("mine"), canonical: raw, def: raw, transform: { rot: 0, mirror: false }, origin: { x: 22, y: 81 }, rect: { x: 22, y: 81, w: raw.footprint.w, h: raw.footprint.h }, fixed: true }
  prepareWholePatchPlacement(mine, view, F, REGION, TAP, state)
  commitModule(state, mine, F, 2)
  const full = tryExpand(state, view, F, TAP, "mine", 1)
  ok(full.ok && mine.minePlan?.complete === true, `complete (${full.reason})`)
  smelter(state, "near", 60, 20)
  smelter(state, "far", 150, 20)
  // A lake lay across the way when the lines were laid (filled since): laid again from end to end they go elsewhere.
  const lake: TerrainView = { block: (x, y) => (y >= 50 && y < 70 && x < 180 ? WATER : FREE), ore: (x, y) => ore(x, y) }
  const base = connect(state, lake, [{ id: "ore", from: ["mine", "out"], to: ["near", "in-ore"] }, { id: "ore2", from: ["mine", "out"], to: ["far", "in-ore"] }])
  const m = findModule(base, "mine")!
  const gone: Record<number, boolean> = {}
  for (const e of m.def.entities) {
    if (F.entity(e.name)?.type !== "mining-drill") continue
    for (let x = math.floor(m.origin.x + e.x - 2.5); x < m.origin.x + e.x + 2.5; x++) for (let y = math.floor(m.origin.y + e.y - 2.5); y < m.origin.y + e.y + 2.5; y++) gone[tkey(x, y)] = true
  }
  return { base, done: { block: () => FREE, ore: (x, y) => (gone[tkey(x, y)] ? undefined : ore(x, y)) } }
}

test("P138: a worn-out mine's move keeps its ore lines but for the first stretch (B455)", () => {
  const { base, done } = wornMine()
  const move = (keep: boolean) => planGrowth(base, done, F, TAP, TIER, "mine", 1, "small-electric-pole", "poles:t:", true, keep)
  const all = move(false)
  const kept = move(true)
  ok(all.ok && kept.ok, `both moves are planned (${all.reason}, ${kept.reason})`)
  const a = findModule(base, "mine")!
  const b = findModule(kept.layout, "mine")!
  ok(a.origin.x !== b.origin.x || a.origin.y !== b.origin.y, "the mine moves")
  const others = [interruptingPickups(base, "mine", all.remove).length, interruptingPickups(base, "mine", kept.remove).length]
  print(`  pieces of lines picked up: ${others[0]} before, ${others[1]} now; built ${all.add.length}, ${kept.add.length}`)
  ok(others[1] * 4 < others[0], "a fraction of the pieces")
  sound(kept.layout)
  const far = kept.layout.routeOrder.map((id) => kept.layout.routes[id]).find((r) => r.conn === ("ore2" as ConnectionId))!
  const wasFar = base.routes[far.id]
  eq(far.steps.length, wasFar.steps.length, "the tap to the far smelter stands as it was")
  // Every kept piece stands where the base has it: nothing is both picked up and built the same.
  for (const e of kept.add) ok(!kept.remove.some((q) => q.x === e.x && q.y === e.y && q.name === e.name && q.dir === e.dir), "no piece is rebuilt as it was")
})

/** Smelter "a" feeds "b" at `bx`,`by`; its line, and the layout with that line ripped and `id` moved by `dx`,`dy`. */
function moved(id: "a" | "b", dx: number, dy: number, tapped: boolean): { base: LayoutState; layout: LayoutState; ripped: RouteId[] } {
  const state = newLayout()
  smelter(state, "a", 20, 40)
  // The consumer only needs a belt-in port: the item is not checked by the line keeper.
  smelter(state, "b", 120, 60)
  smelter(state, "c", 120, 10)
  for (const m of state.modules) for (const p of m.def.ports) if (p.kind === "belt-in" || p.kind === "belt-out") p.item = "iron-ore"
  const conns = [{ id: "one", from: ["a", "out"] as [string, string], to: ["b", "in-ore"] as [string, string] }]
  if (tapped) conns.push({ id: "two", from: ["a", "out"], to: ["c", "in-ore"] })
  const base = connect(state, OPEN, conns)
  const layout = cloneLayout(base)
  const ripped = ripRoute(layout, base.routeOrder[0])
  const m = findModule(layout, id)!
  unmarkModule(layout, m, F)
  m.origin = { x: m.origin.x + dx, y: m.origin.y + dy }
  m.rect = { ...m.rect, x: m.rect.x + dx, y: m.rect.y + dy }
  markModule(layout, m, F, 2)
  return { base, layout, ripped }
}

test("P138: lines the module did not touch go back whole, taps included", () => {
  const { base, layout, ripped } = moved("a", 0, 0, true)
  const k = keepLines(base, layout, OPEN, F, TAP, TIER, "a", ripped)!
  eq(k.kept.length, 2, "both lines")
  eq(k.relaid.length + k.left.length, 0, "nothing laid again")
  sound(layout)
})

for (const [id, dx, dy, what] of [["a", 3, 2, "producer"], ["b", 4, -3, "consumer"]] as ["a" | "b", number, number, string][]) {
  test(`P138: a moved ${what} port takes only its end of the line with it`, () => {
    const { base, layout, ripped } = moved(id, dx, dy, false)
    const k = keepLines(base, layout, OPEN, F, TAP, TIER, id, ripped)!
    eq(k.relaid.length, 1, `laid again in part (left ${k.left.join(",")})`)
    sound(layout)
    const old = base.routes[k.kept[0]]
    const now = layout.routes[k.kept[0]]
    let same = 0
    for (const s of now.steps) if (old.steps.some((o) => o.x === s.x && o.y === s.y && o.dir === s.dir && o.kind === s.kind)) same++
    print(`  ${same} of ${old.steps.length} pieces stay, ${now.steps.length - same} new`)
    ok(same * 10 >= old.steps.length * 7, "most of the line stays")
    const m = findModule(layout, id)!
    const port = m.def.ports.find((p) => p.id === (id === "a" ? "out" : "in-ore"))!
    const o = portOutside(m, port)
    const end = id === "a" ? now.steps[0] : now.steps[now.steps.length - 1]
    ok(end.x === o.x && end.y === o.y, "it ends at the port where that stands now")
  })
}

test("P138: a line with a piece on the module's new ground goes around it and keeps both ends", () => {
  const { base, layout, ripped } = moved("a", 0, 0, false)
  const old = base.routes[ripped[0]]
  // Ground module "c" takes in the middle of the line.
  const mid = old.steps[math.floor(old.steps.length / 2)]
  const c = findModule(layout, "c")!
  unmarkModule(layout, c, F)
  c.origin = { x: mid.x - 3, y: mid.y - 3 }
  c.rect = { ...c.rect, x: mid.x - 3, y: mid.y - 3 }
  markModule(layout, c, F, 2)
  const k = keepLines(base, layout, OPEN, F, TAP, TIER, "c", ripped)!
  eq(k.relaid.length, 1, "laid again in part")
  sound(layout)
  const now = layout.routes[ripped[0]]
  ok(now.steps[0].x === old.steps[0].x && now.steps[0].y === old.steps[0].y, "starts as before")
  const a = now.steps[now.steps.length - 1]
  const b = old.steps[old.steps.length - 1]
  ok(a.x === b.x && a.y === b.y, "ends as before")
})

test("P138: a piece another force's entity stands on is laid again, not kept", () => {
  const { base, layout, ripped } = moved("a", 0, 0, false)
  const old = base.routes[ripped[0]]
  const at = old.steps[math.floor(old.steps.length / 2)]
  const view: TerrainView = { block: (x, y) => (x === at.x && y === at.y ? FOREIGN : FREE), ore: () => undefined }
  const k = keepLines(base, layout, view, F, TAP, TIER, "a", ripped)!
  eq(k.relaid.length, 1, "laid again in part")
  ok(!layout.routes[ripped[0]].steps.some((s) => s.x === at.x && s.y === at.y), "around the entity")
  sound(layout)
})

test("P138: a line laid again in part keeps to what its own underground belt spans, not the growth's tier's", () => {
  // Five tiles nobody may build on: red undergrounds pass below them, yellow ones do not.
  const across = (tier: BeltTier) => {
    const { base, layout, ripped } = moved("a", 0, 0, false)
    const old = base.routes[ripped[0]]
    old.belt = tier.belt
    old.underground = tier.underground
    old.splitter = tier.splitter
    const x0 = old.steps[math.floor(old.steps.length / 2)].x
    const view: TerrainView = { block: (x) => (x >= x0 - 2 && x <= x0 + 2 ? FOREIGN : FREE), ore: () => undefined }
    return keepLines(base, layout, view, F, TAP, beltTiers(F)[1], "a", ripped)!
  }
  eq(across(beltTiers(F)[1]).relaid.length, 1, "a red line goes below")
  eq(across(TIER).left.length, 1, "a yellow one is left to the routing job")
})

run("keep-lines")
