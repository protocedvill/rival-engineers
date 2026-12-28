import { labArray, miningOutpost, smelterColumn, steamBlock } from "../src/modules/generators"
import { ModuleDef } from "../src/modules/types"
import { connectionId } from "../src/shared/ids"
import { moduleId, poleId, poleLineId } from "../src/shared/ids"
import { beltTiers } from "../src/planner/capacity"
import { CLIFF, FREE, rectContains, TerrainView, tkey, UNKNOWN, WATER } from "../src/planner/grid"
import { planGrowth } from "../src/planner/grow"
import { commitModule, growthArea, LayoutState, newLayout, PlacedModule } from "../src/planner/layout"
import { cloneLayout, ConnectionRequest, newRoutingJob, runJob } from "../src/planner/plan"
import { placeNow } from "../src/planner/placement"
import { prepareWholePatchPlacement } from "../src/planner/whole-patch"
import { addedPoleKeys, BuiltPole, polesNow, newPoleJob, standingJob, stepPlanPoles, stepPoles, unpoweredModules, unpoweredWith } from "../src/planner/power"
import { selectPolicy } from "../src/planner/policy"
import { RouteRequest, tileCost } from "../src/planner/router"
import { eq, ok, run, test } from "./harness"
import { vanillaFacts as F } from "./vanilla-facts"

// T1, B37: pole lines give way like trees. A growth, a new module or a route may take a pole line's tile at a small
// cost (`obstacles.poleEvict`); the line is evicted (its poles listed for pick-up) and a new line joins what it powered.

const POLICY = selectPolicy("early-compact", {})
const TIER = beltTiers(F)[0]

function free(w: number, h: number): TerrainView {
  return { block: (x, y) => (x < 0 || y < 0 || x >= w || y >= h ? UNKNOWN : FREE), ore: () => undefined }
}

function place(l: LayoutState, id: string, def: ModuleDef, x: number, y: number): PlacedModule {
  const m: PlacedModule = { id: moduleId(id), canonical: def, def, transform: { rot: 0, mirror: false }, origin: { x, y }, rect: { x, y, w: def.footprint.w, h: def.footprint.h }, fixed: true }
  commitModule(l, m, F, 2)
  return m
}

/** A steam block and a lab array 60 tiles east, joined by a pole line (the line the tests then run into). */
function powered(): LayoutState {
  const l = newLayout()
  place(l, "steam", steamBlock(F, { boilers: 1 }), 2, 20)
  place(l, "labs", labArray(F, { labs: 2, packs: ["automation-science-pack"] }), 70, 20)
  const j = polesNow(l, free(100, 80), F, POLICY, "poles:a:")
  eq(j.phase, "done", "first line done")
  eq(unpoweredModules(l, F).length, 0, "labs powered")
  return l
}

function lineTiles(l: LayoutState, line: string): number[] {
  const out: number[] = []
  for (const p of l.poles ?? []) if (p.line === line) out.push(tkey(p.x, p.y))
  return out
}

test("B597: a pole line that finds no way says so by a code", () => {
  const l = newLayout()
  place(l, "steam", steamBlock(F, { boilers: 1 }), 2, 20)
  place(l, "labs", labArray(F, { labs: 2, packs: ["automation-science-pack"] }), 70, 20)
  const open = free(100, 80)
  const lake: TerrainView = { block: (x, y) => (x >= 40 && x < 60 ? WATER : open.block(x, y)), ore: () => undefined }
  const j = polesNow(l, lake, F, POLICY, "poles:a:")
  ok(j.failures.labs !== undefined, "the labs are not joined")
  eq(j.noPath?.labs, true, j.failures.labs)
})

test("B37: a smelter grows over a pole line: the line is evicted, its poles picked up, a new line joins the labs", () => {
  const l = powered()
  const line = l.poleLines![0].id
  const poles = l.poles!.map((p) => `${p.x},${p.y}`).join(" ")
  print(`  line ${line}: ${poles}`)
  // The smelter north of the line, its growth (south, 4 tiles a unit) reaching over it within 2 units.
  let lowest = 0
  for (const p of l.poles!) if (p.x >= 30 && p.x < 47) lowest = math.max(lowest, p.y)
  const sm = place(l, "smelt", smelterColumn(F, { recipe: "iron-plate", furnaces: 4 }), 36, lowest - 13)
  polesNow(l, free(100, 80), F, POLICY, "poles:b:")
  eq(unpoweredModules(l, F).length, 0, "smelter powered too")
  const g = growthArea(sm)!
  let inside = 0
  for (const p of l.poles!) if (p.line === line && rectContains({ x: g.x, y: g.y, w: g.w, h: 8 }, p.x, p.y)) inside++
  ok(inside > 0, `a pole of ${line} stands in the smelter's first 2 growth units (${g.x},${g.y} ${g.w}x8)`)
  const grown = planGrowth(l, free(100, 80), F, POLICY, TIER, "smelt", 2)
  ok(grown.ok, `grown (${grown.reason})`)
  ok(!grown.layout.poleLines!.some((x) => x.id === line), "the old line is gone from the layout")
  for (const k of lineTiles(l, line)) ok(grown.layout.occ[k] !== `x:${line}`, "its tiles are untagged")
  eq(unpoweredModules(grown.layout, F).length, 0, "everything powered again")
  let picked = 0
  let built = 0
  for (const e of grown.remove) if (e.name === "small-electric-pole") picked++
  for (const e of grown.add) if (e.name === "small-electric-pole" && string.sub(e.owner, 1, 11) === "poles:grow:") built++
  ok(picked > 0, `${picked} poles of the old line picked up`)
  ok(built > 0, `${built} poles of the new line built`)
  for (const p of grown.layout.poles!) ok(!rectContains(findRect(grown.layout, "smelt"), p.x, p.y), `pole ${p.id} off the grown smelter`)
})

function findRect(l: LayoutState, id: string): { x: number; y: number; w: number; h: number } {
  for (const m of l.modules) if (m.id === id) return m.rect
  error(`no module ${id}`)
}

test("B37: a route crosses a pole line at the eviction cost; committing it evicts the line, the pole step re-joins", () => {
  const l = powered()
  const line = l.poleLines![0].id
  const p0 = l.poles![math.floor(l.poles!.length / 2)]
  const req: RouteRequest = { id: "r", conn: "r", item: "coal", to: { module: "labs", port: "in" }, goal: { x: 0, y: 0, dir: 0 }, tier: TIER, own: {} }
  const view = free(100, 80)
  const onPole = tileCost(l, view, POLICY, req, false, p0.x, p0.y)
  const beside = tileCost(l, view, POLICY, req, false, p0.x, p0.y - 3)
  ok(onPole >= 0, "a pole tile is passable")
  ok(onPole > beside, `and costs more than free ground (${onPole} vs ${beside})`)
  const pol = { ...POLICY, obstacles: { ...POLICY.obstacles, poleEvict: 1000 } }
  ok(tileCost(l, view, pol, req, false, p0.x, p0.y) > 900, "the setting sets the cost")
  // A band of cliffs across the map along the line, open only on the middle pole's tile: a route from a smelter north
  // of the band to one south of it must take that pole's tile.
  const walled: TerrainView = {
    block: (x, y) => {
      const b = view.block(x, y)
      if (b === FREE && y >= p0.y - 4 && y <= p0.y + 4 && x !== p0.x) return CLIFF
      return b
    },
    ore: () => undefined,
  }
  place(l, "src", miningOutpost(F, { resource: "iron-ore", rows: 2, sides: 1 }), p0.x - 5, p0.y - 20)
  place(l, "dst", smelterColumn(F, { recipe: "iron-plate", furnaces: 4 }), p0.x - 5, p0.y + 8)
  const conns: ConnectionRequest[] = [{ id: connectionId("plates"), from: { module: "src", port: "out" }, to: { module: "dst", port: "in-ore" } }]
  const job = runJob(newRoutingJob({ modules: [], connections: conns, center: { x: p0.x, y: p0.y }, region: { x: 0, y: 0, w: 100, h: 80 } }, TIER, cloneLayout(l)), walled, F, POLICY)
  eq(job.phase, "done", `routed (${tostring(job.failures.plates)})`)
  ok(job.layout.routeOcc[tkey(p0.x, p0.y)] !== undefined, "the route takes the pole's tile")
  ok(!job.layout.poleLines!.some((x) => x.id === line), "the crossed line is gone")
  eq((job.layout.evictedPoles ?? []).length, lineTiles(l, line).length, "all its poles are listed for pick-up")
  ok(unpoweredModules(job.layout, F).indexOf("labs") >= 0, "the labs lost power")
  const j = polesNow(job.layout, walled, F, POLICY, "poles:c:")
  eq(unpoweredModules(job.layout, F).length, 0, `the pole step joins the labs again (${tostring(j.failures.labs)})`)
  for (const p of job.layout.poles!) ok(job.layout.routeOcc[tkey(p.x, p.y)] === undefined, `pole ${p.id} off the route`)
})

test("B37: a new module placed on a pole line evicts it; new line ids never repeat an evicted one", () => {
  const l = powered()
  const line = l.poleLines![0].id
  const p0 = l.poles![math.floor(l.poles!.length / 2)]
  place(l, "smelt", smelterColumn(F, { recipe: "iron-plate", furnaces: 4 }), p0.x - 3, p0.y - 3)
  ok(!l.poleLines!.some((x) => x.id === line), "the line under the module is gone")
  ok((l.evictedPoles ?? []).length > 0, "its poles are listed for pick-up")
  for (const p of l.evictedPoles!) eq(p.line, line, "only that line")
  const j = polesNow(l, free(100, 80), F, POLICY, "poles:a:")
  eq(unpoweredModules(l, F).length, 0, `everything powered again (${tostring(j.failures.labs)})`)
  for (const x of l.poleLines!) ok(x.id !== line, `new line ${x.id} has a fresh id`)
})

test("B37: the placement search may put a module on a pole line (old: hard), and prefers free ground at equal cost", () => {
  const l = powered()
  const p0 = l.poles![math.floor(l.poles!.length / 2)]
  const def = smelterColumn(F, { recipe: "iron-plate", furnaces: 4 })
  // Only a 14-row band around the line is buildable (cliffs elsewhere): every 8-row spot in it crosses the line.
  const band: TerrainView = { block: (x, y) => (y >= p0.y - 7 && y <= p0.y + 6 ? free(100, 80).block(x, y) : CLIFF), ore: () => undefined }
  const region = { x: 28, y: 0, w: 36, h: 80 }
  const s = placeNow({ id: "smelt", def, targets: {}, center: { x: p0.x, y: p0.y }, region }, l, band, POLICY)
  const why: string[] = []
  for (const [r, f] of pairs(s.rejections ?? {})) why.push(`${r as string}=${f.count}@${f.sample.x},${f.sample.y}`)
  eq(s.phase, "done", `placed on the line (${tostring(s.reason)}: ${why.join(" ")})`)
  let covers = false
  for (const p of l.poles!) if (rectContains(s.result!.rect, p.x, p.y)) covers = true
  ok(covers, "its footprint covers a pole")
  // With room off the line, the cost keeps it off.
  const s2 = placeNow({ id: "smelt", def, targets: {}, center: { x: p0.x, y: p0.y }, region }, l, free(100, 80), POLICY)
  eq(s2.phase, "done", "placed")
  for (const p of l.poles!) ok(!rectContains(s2.result!.rect, p.x, p.y), `pole ${p.id} not under the module when free ground is as good`)
})

test("B67: a D55 reclaim moves a whole-patch mine off its pole line's reach; the growth joins it again", () => {
  // Seed 8646103 (p6-rand): two reclaims moved the power block's coal mine n6 within its patch. The line that reached
  // its old poles ended 9.2 tiles from the new ones, out of wire reach; n6 and the two iron outposts powered through it
  // went dark for the rest of the run, and the reconciler's repair found "nothing missing".
  const tap: typeof POLICY = { ...POLICY, topology: "splitter-tap" }
  const region = { x: 0, y: 0, w: 140, h: 140 }
  const oreAt = (x: number, y: number): boolean => x >= 40 && x < 80 && y >= 40 && y < 60
  const view: TerrainView = { block: free(140, 140).block, ore: (x, y) => (oreAt(x, y) ? "iron-ore" : undefined) }
  const l = newLayout()
  place(l, "steam", steamBlock(F, { boilers: 1 }), 2, 2)
  const s = placeNow({ id: "mine", def: miningOutpost(F, { resource: "iron-ore", rows: 2, sides: 1 }), targets: {}, center: { x: 44, y: 44 }, region }, l, view, tap)
  eq(s.phase, "done", `mine placed (${s.reason})`)
  const m = s.result!
  prepareWholePatchPlacement(m, view, F, region, tap, l, true)
  commitModule(l, m, F, tap.corridor.preferred)
  polesNow(l, view, F, tap, "poles:a:")
  eq(unpoweredModules(l, F).length, 0, "the mine is powered")
  // The ore under (and next to) its drills is worked out: the reclaim moves it to the next part of the patch.
  const r = { ...m.rect }
  const worked: TerrainView = { block: view.block, ore: (x, y) => (oreAt(x, y) && !(x >= r.x - 1 && x < r.x + r.w + 1 && y >= r.y - 1 && y < r.y + r.h + 1) ? "iron-ore" : undefined) }
  const g = planGrowth(l, worked, F, tap, TIER, "mine", 1, "small-electric-pole", "poles:grow:", true)
  ok(g.ok, `reclaimed (${g.reason})`)
  const moved = g.layout.modules.filter((x) => x.id === "mine")[0]
  ok(moved.rect.x !== r.x || moved.rect.y !== r.y, `the mine moved: ${r.x},${r.y} -> ${moved.rect.x},${moved.rect.y}`)
  eq(unpoweredModules(g.layout, F).join(","), "", "still powered after the move")
  ok(g.add.some((e) => e.name === "small-electric-pole" && string.sub(e.owner, 1, 11) === "poles:grow:"), "a new line pole is built")
})

// B520 (fk18rand seed 7625436, 8.82 h): the taken line's far end was also joined on paper, through a module nobody had built.
test("B520: a taken pole line is replaced when the only other way round runs over poles that do not stand", () => {
  const l = powered()
  const line = l.poleLines![0].id
  const built: Record<number, BuiltPole> = {}
  const stand = (id: string): void => {
    const m = l.modules.find((x) => x.id === id)!
    for (const e of m.def.entities) if (F.entity(e.name)?.type === "electric-pole") built[tkey(math.floor(m.origin.x + e.x), math.floor(m.origin.y + e.y))] = { net: 1, wires: 0 }
  }
  stand("steam")
  stand("labs")
  for (const p of l.poles!) built[tkey(p.x, p.y)] = { net: 1, wires: 2 }
  // A second line of poles, planned beside the first and not built.
  const spare = l.poles!.map((p, i) => ({ id: poleId(`poles:spare:0.${i}`), name: p.name, x: p.x, y: p.y + 2, line: poleLineId("poles:spare:0") }))
  const before = { ...l, poles: [...l.poles!, ...spare], poleLines: [...l.poleLines!, { id: poleLineId("poles:spare:0"), to: moduleId("labs"), from: "steam", poles: spare.map((p) => p.id) }] }
  const after = { ...before, poles: before.poles.filter((p) => p.line !== line), poleLines: before.poleLines.filter((x) => x.id !== line) }
  eq(unpoweredModules(after, F).length, 0, "on paper the labs still have power")
  const job = standingJob(before, after, F, built, addedPoleKeys(before, after, F), "poles:c:", "small-electric-pole")
  ok(job !== undefined, "the labs would go dark")
  while (!stepPoles(job!, after, free(100, 80), F, POLICY, 1000)) {
    // budgeted steps
  }
  ok(job!.added.length > 0, `a new line of ${job!.added.length} poles`)
  const missing: Record<number, boolean> = {}
  for (const p of spare) missing[tkey(p.x, p.y)] = true
  eq(unpoweredWith(after, F, missing).length, 0, "the labs keep power without the planned poles")
  // The same in a plan's own pole step, which finds everything joined on paper first.
  const layout: LayoutState = { ...before, poles: before.poles.filter((p) => p.line !== line), poleLines: before.poleLines.filter((x) => x.id !== line), evictedPoles: before.poles.filter((p) => p.line === line) }
  const plan = { layout, poleJob: { ...newPoleJob("poles:e:", "small-electric-pole", F), built } }
  while (!stepPlanPoles(plan, [], free(100, 80), F, POLICY, 1000)) {
    // budgeted steps
  }
  ok(plan.poleJob.added.length > 0, `the plan adds ${plan.poleJob.added.length} poles`)
  eq(unpoweredWith(layout, F, missing).length, 0, "the labs keep power through them")
  // The second line stands too: nothing to do.
  for (const p of spare) built[tkey(p.x, p.y)] = { net: 1, wires: 2 }
  ok(standingJob(before, { ...before, poles: before.poles.filter((p) => p.line !== line) }, F, built, {}, "poles:d:", "small-electric-pole") === undefined, "a standing second line is enough")
})

// B532 (base24fix seed 46464, 10.75 h): three goals took parts of one standing line in turn. The first one's part had left the
// layout but still stood, so for the second the labs were dark on paper already and nobody kept their power.
test("B532: a line an earlier goal took still carries power until it goes: the next goal's check counts it", () => {
  const l = powered()
  const all = l.poles!
  const half = math.floor(all.length / 2)
  ok(half >= 1, `a line of ${all.length} poles to split`)
  const built: Record<number, BuiltPole> = {}
  for (const id of ["steam", "labs"]) {
    const m = l.modules.find((x) => x.id === id)!
    for (const e of m.def.entities) if (F.entity(e.name)?.type === "electric-pole") built[tkey(math.floor(m.origin.x + e.x), math.floor(m.origin.y + e.y))] = { name: e.name, net: 1, wires: 0 }
  }
  for (const p of all) built[tkey(p.x, p.y)] = { name: p.name, net: 1, wires: 2 }
  // Another goal's line beside it, planned and not built: the only way round on paper.
  const spare = all.map((p, i) => ({ id: poleId(`poles:spare:0.${i}`), name: p.name, x: p.x, y: p.y + 2, line: poleLineId("poles:spare:0") }))
  const spareLine = { id: poleLineId("poles:spare:0"), to: moduleId("labs"), from: "steam", poles: spare.map((p) => p.id) }
  // The first goal took the first half (it still stands); this plan takes the second.
  const second = all.filter((_, i) => i >= half).map((p) => ({ ...p, line: poleLineId("poles:second:0") }))
  const before = { ...l, poles: [...second, ...spare], poleLines: [{ id: poleLineId("poles:second:0"), to: moduleId("labs"), from: "steam", poles: second.map((p) => p.id) }, spareLine] }
  const layout: LayoutState = { ...before, poles: [...spare], poleLines: [spareLine], evictedPoles: second }
  eq(unpoweredModules(layout, F).length, 0, "on paper the labs still have power")
  const plan = { layout, poleJob: { ...newPoleJob("poles:e:", "small-electric-pole", F), built } }
  while (!stepPlanPoles(plan, [], free(100, 80), F, POLICY, 1000)) {
    // budgeted steps
  }
  ok(plan.poleJob.added.length > 0, `the plan adds ${plan.poleJob.added.length} poles`)
  const missing: Record<number, boolean> = {}
  for (const p of spare) missing[tkey(p.x, p.y)] = true
  eq(unpoweredWith(layout, F, missing).length, 0, "the labs keep power without the planned line and without the first half")
})

run("pole-eviction")
