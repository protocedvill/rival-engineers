import { chemRow, engineCell, miningOutpost, oilComplex, smelterColumn } from "../src/modules/generators"
import { transformModule } from "../src/modules/geometry"
import { connectionId, moduleId, routeId } from "../src/shared/ids"
import { beltTiers } from "../src/planner/capacity"
import { checkClaimOwners } from "../src/planner/claims"
import { entityDiff, EntitySpec, factoryReserveTiles, partEntities, routeEntities } from "../src/planner/build-list"
import { DX, DY, FOREIGN, FREE, keyX, keyY, OWN, TerrainView, tkey, UNKNOWN, WATER } from "../src/planner/grid"
import { adoptLegacyCellGrowth, interruptingPickups, GrowthPlan, GrowthRun, limitUnderground, maxExpandable, planGrowth, stepGrowth } from "../src/planner/grow"
import { checkLayout, checkLayoutIndexes, commitModule, commitRoute, findModule, growthUnitRects, LayoutState, layoutRevision, newLayout, PlacedModule, portFeedsRoute, portOutside, portRate, PortRef, ripRoute, RouteStep, routesLand, sealedGoalPorts, tapTree } from "../src/planner/layout"
import { confirmUnits, groundUnits, growthRouteBlockers, placeNow, tryExpand } from "../src/planner/placement"
import { moduleTunnelEnds, TunnelEnd } from "../src/planner/tunnel-cuts"
import { planReroute } from "../src/planner/reroute"
import { ConnectionRequest, fluidSegments, newRoutingJob, runJob } from "../src/planner/plan"
import { preparePlanDelta } from "../src/planner/plan-delta"
import { selectPolicy } from "../src/planner/policy"
import { EAST, ModuleDef } from "../src/modules/types"
import { eq, ok, run, test } from "./harness"
import { vanillaFacts as F } from "./vanilla-facts"

// T1: growing a built module in place (expand-first): new units, moved entities, rerouted ports, entity diff.

const POLICY = selectPolicy("early-compact", {})
const TIER = beltTiers(F)[0]

function free(w: number, h: number): TerrainView {
  return { block: (x, y) => (x < 0 || y < 0 || x >= w || y >= h ? UNKNOWN : FREE), ore: () => undefined }
}

/** Free terrain with iron ore from row `fromY` down (the mines' patch; the smelters stand north of it). */
function oreField(w: number, h: number, fromY: number): TerrainView {
  return { block: free(w, h).block, ore: (x, y) => (y >= fromY && x >= 0 && x < w && y < h ? "iron-ore" : undefined) }
}

function place(l: LayoutState, id: string, def: ModuleDef, x: number, y: number): PlacedModule {
  const m: PlacedModule = { id: moduleId(id), canonical: def, def, transform: { rot: 0, mirror: false }, origin: { x, y }, rect: { x, y, w: def.footprint.w, h: def.footprint.h }, fixed: true }
  commitModule(l, m, F, 2)
  return m
}

function claimProblems(layout: LayoutState): string[] {
  return checkClaimOwners(layout)
}

test("a built 4-furnace smelter grows to 8: 4 furnaces added; tail-fed, the moved end rebuilt and its routes rerouted; head-fed (B344), its route kept", () => {
  for (const headFed of [false, true]) growSmelter(headFed)
})

function growSmelter(headFed: boolean): void {
  const view = free(90, 90)
  const l = newLayout()
  const smelter = smelterColumn(F, { recipe: "iron-plate", furnaces: 4, headFed })
  const ore = miningOutpost(F, { resource: "iron-ore", rows: 2, sides: 1 })
  place(l, "smelt", smelter, 40, 20)
  place(l, "mine", ore, 44, 60)
  const conns: ConnectionRequest[] = [{ id: connectionId("ore"), from: { module: "mine", port: "out" }, to: { module: "smelt", port: "in-ore" } }]
  const job = runJob(newRoutingJob({ modules: [], connections: conns, center: { x: 45, y: 45 }, region: { x: 0, y: 0, w: 90, h: 90 } }, TIER, l), view, F, POLICY)
  eq(job.phase, "done", "routed")
  const g = planGrowth(job.layout, view, F, POLICY, TIER, "smelt", 1)
  ok(g.ok, `grown: ${g.reason}`)
  const m = findModule(g.layout, "smelt")!
  eq(m.canonical.params?.furnaces, 4, "params of the base def kept")
  let furnaces = 0
  for (const e of m.def.entities) if (e.name === "stone-furnace") furnaces++
  eq(furnaces, 8, "8 furnaces")
  let added = 0
  for (const e of g.add) if (e.name === "stone-furnace") added++
  eq(added, 4, "4 furnaces to build")
  for (const e of g.remove) ok(e.name !== "stone-furnace", "no furnace picked up")
  if (headFed) {
    // B344 / D97: the ore enters at the head and its route kept off the growth ground (own routes pay there).
    eq(g.rerouted.join(","), "", "head-fed: no route rerouted")
  } else {
    ok(g.remove.length > 0, "the moved end is picked up")
    eq(g.rerouted.join(","), "ore", "the ore route rerouted")
  }
  const problems = checkLayout(g.layout, view, () => 5).problems
  eq(problems.length, 0, problems.join("; "))
  const claims = claimProblems(g.layout)
  eq(claims.length, 0, claims.join("; "))
}

test("growing a producer with a splitter tap rips and reroutes the tap too (seed 11: tap belts left under the new drills)", () => {
  const view = oreField(120, 120, 45)
  const l = newLayout()
  const tapPolicy = { ...selectPolicy("early-compact", {}), topology: "splitter-tap" as const }
  const ore = miningOutpost(F, { resource: "iron-ore", rows: 2, sides: 1 })
  place(l, "mine", ore, 50, 70)
  place(l, "a", smelterColumn(F, { recipe: "iron-plate", furnaces: 4 }), 30, 20)
  place(l, "b", smelterColumn(F, { recipe: "iron-plate", furnaces: 4 }), 70, 20)
  const conns: ConnectionRequest[] = [
    { id: connectionId("ore-a"), from: { module: "mine", port: "out" }, to: { module: "a", port: "in-ore" } },
    { id: connectionId("ore-b"), from: { module: "mine", port: "out" }, to: { module: "b", port: "in-ore" } },
  ]
  const job = runJob(newRoutingJob({ modules: [], connections: conns, center: { x: 60, y: 60 }, region: { x: 0, y: 0, w: 120, h: 120 } }, TIER, l), view, F, tapPolicy)
  eq(job.phase, "done", "routed")
  let tapped = 0
  for (const rid of job.layout.routeOrder) if (job.layout.routes[rid].tapOf !== undefined) tapped++
  eq(tapped, 1, "one splitter tap")
  // The rip path (a growth that cannot keep its routes): forced here, the in-place path is tested below.
  const g = planGrowth(job.layout, view, F, POLICY, TIER, "mine", 1, undefined, undefined, false, false)
  ok(g.ok, `grown: ${g.reason}`)
  eq([...g.rerouted].sort().join(","), "ore-a,ore-b", "the route and its tap rerouted")
  let conns2 = 0
  for (const rid of g.layout.routeOrder) if (g.layout.routes[rid].conn === "ore-b" || g.layout.routes[rid].conn === "ore-a") conns2++
  eq(conns2, 2, "both connections still in the layout")
  // Every piece of the old tap is picked up or part of the new layout: none is left standing, untracked.
  const k = (e: { name: string; x: number; y: number; dir: number }) => string.format("%s@%g,%g:%g", e.name, e.x, e.y, e.dir)
  const accounted: Record<string, boolean> = {}
  for (const e of g.remove) accounted[k(e)] = true
  for (const e of partEntities(g.layout, { modules: [], routes: [...g.layout.routeOrder], poles: [] })) accounted[k(e)] = true
  const tapIds = job.layout.routeOrder.filter((rid) => job.layout.routes[rid].tapOf !== undefined)
  for (const e of partEntities(job.layout, { modules: [], routes: tapIds, poles: [] })) ok(accounted[k(e)] === true, `old tap piece ${k(e)} picked up or kept`)
  const problems = checkLayout(g.layout, view, () => 5).problems
  eq(problems.length, 0, problems.join("; "))
  const claims = claimProblems(g.layout)
  eq(claims.length, 0, claims.join("; "))
})

test("B342: the growth cap counts what a pickup interrupts for others, not the module's own entities and routes", () => {
  // One mine feeds smelters a and b through a trunk and a splitter tap.
  const view = oreField(120, 120, 45)
  const l = newLayout()
  const tapPolicy = { ...selectPolicy("early-compact", {}), topology: "splitter-tap" as const }
  place(l, "mine", miningOutpost(F, { resource: "iron-ore", rows: 2, sides: 1 }), 50, 70)
  place(l, "a", smelterColumn(F, { recipe: "iron-plate", furnaces: 4 }), 30, 20)
  place(l, "b", smelterColumn(F, { recipe: "iron-plate", furnaces: 4 }), 70, 20)
  const conns: ConnectionRequest[] = [
    { id: connectionId("ore-a"), from: { module: "mine", port: "out" }, to: { module: "a", port: "in-ore" } },
    { id: connectionId("ore-b"), from: { module: "mine", port: "out" }, to: { module: "b", port: "in-ore" } },
  ]
  const job = runJob(newRoutingJob({ modules: [], connections: conns, center: { x: 60, y: 60 }, region: { x: 0, y: 0, w: 120, h: 120 } }, TIER, l), view, F, tapPolicy)
  eq(job.phase, "done", "routed")
  const L = job.layout
  const trunk = L.routeOrder.find((rid) => L.routes[rid].tapOf === undefined)!
  const tap = L.routeOrder.find((rid) => L.routes[rid].tapOf !== undefined)!
  const consumer = L.routes[trunk].to.module
  const other = L.routes[tap].to.module
  const all = partEntities(L, { modules: ["mine", "a", "b"], routes: [...L.routeOrder], poles: [] })
  const ofOwner = (o: string): number => all.filter((e) => e.owner === o).length
  // B437: a mine's output routes (the trunk and its tap) are its consumers' supply; its own entities stop only itself.
  eq(interruptingPickups(L, "mine", all.filter((e) => e.owner === "mine" || e.owner === trunk || e.owner === tap)).length, ofOwner(trunk) + ofOwner(tap), "a mine's outputs interrupt its consumers")
  eq(interruptingPickups(L, "mine", all.filter((e) => e.owner === "mine")).length, 0, "its own entities do not")
  // For the trunk's consumer, its own module is free, but the trunk carries the other smelter's ore up to the tap.
  const forConsumer = interruptingPickups(L, consumer, all.filter((e) => e.owner === consumer || e.owner === trunk))
  eq(forConsumer.length, ofOwner(trunk), "the shared trunk interrupts the tapped smelter")
  ok(ofOwner(trunk) > 0 && ofOwner(consumer) > 0, "both have entities")
  // The tapped smelter owns its tap: only it is fed by it, except the tap's splitter, which stands on the trunk
  // (Codex review): picking that up breaks the trunk's flow to the other smelter.
  const splitters = all.filter((e) => e.owner === tap && e.name === "splitter")
  ok(splitters.length > 0, "the tap has a splitter")
  eq(interruptingPickups(L, other, all.filter((e) => e.owner === other || e.owner === tap)).length, splitters.length, "a tap that feeds only its module is its own, but for its splitter")
  eq(interruptingPickups(L, other, splitters).length, splitters.length, "a tap's splitter on a shared trunk interrupts it")
  eq(interruptingPickups(L, "mine", splitters).length, splitters.length, "a mine's tap splitter too")
  // Anything else (a pole line, another module) counts.
  eq(interruptingPickups(L, "a", [{ name: "small-electric-pole", x: 1.5, y: 1.5, dir: 0, owner: "poles:g1:" }, ...all.filter((e) => e.owner === "b")]).length, 1 + ofOwner("b"), "poles and other modules count")
})

test("bench11 seed 44444: a mine whose growth moves no routed port grows without touching its routes or taps", () => {
  // A far coal mine's growth ripped its 575-tile belt and the taps on it (586 entities): the B242 cap refused it and
  // every later coal consumer got its own new two-drill mine. Growing at the tail leaves the output port in place.
  const view = oreField(120, 120, 45)
  const l = newLayout()
  const tapPolicy = { ...selectPolicy("early-compact", {}), topology: "splitter-tap" as const }
  const ore = miningOutpost(F, { resource: "iron-ore", rows: 2, sides: 1 })
  place(l, "mine", ore, 50, 70)
  place(l, "a", smelterColumn(F, { recipe: "iron-plate", furnaces: 4 }), 30, 20)
  place(l, "b", smelterColumn(F, { recipe: "iron-plate", furnaces: 4 }), 70, 20)
  const conns: ConnectionRequest[] = [
    { id: connectionId("ore-a"), from: { module: "mine", port: "out" }, to: { module: "a", port: "in-ore" } },
    { id: connectionId("ore-b"), from: { module: "mine", port: "out" }, to: { module: "b", port: "in-ore" } },
  ]
  const job = runJob(newRoutingJob({ modules: [], connections: conns, center: { x: 60, y: 60 }, region: { x: 0, y: 0, w: 120, h: 120 } }, TIER, l), view, F, tapPolicy)
  eq(job.phase, "done", "routed")
  const g = planGrowth(job.layout, view, F, POLICY, TIER, "mine", 1)
  ok(g.ok, `grown: ${g.reason}`)
  eq(g.rerouted.length, 0, `nothing rerouted: ${g.rerouted.join(",")}`)
  const routeKeys: Record<string, boolean> = {}
  const k = (e: { name: string; x: number; y: number; dir: number }) => string.format("%s@%g,%g:%g", e.name, e.x, e.y, e.dir)
  for (const e of partEntities(job.layout, { modules: [], routes: [...job.layout.routeOrder], poles: [] })) routeKeys[k(e)] = true
  for (const e of g.remove) ok(routeKeys[k(e)] !== true, `route piece ${k(e)} not picked up`)
  let drills = 0
  for (const e of g.add) if (e.name === "electric-mining-drill") drills++
  ok(drills >= 1, `new drills to build: ${drills}`)
  const problems = checkLayout(g.layout, view, () => 5).problems
  eq(problems.length, 0, problems.join("; "))
  const claims = claimProblems(g.layout)
  eq(claims.length, 0, claims.join("; "))
})

test("B250: a growth rips only the routes in its way or on a moved port; its other routes stay", () => {
  const view = free(120, 120)
  const l = newLayout()
  const smelter = smelterColumn(F, { recipe: "iron-plate", furnaces: 4 })
  place(l, "smelt", smelter, 40, 40)
  place(l, "mine", miningOutpost(F, { resource: "iron-ore", rows: 2, sides: 1 }), 44, 90)
  place(l, "steel", smelterColumn(F, { recipe: "steel-plate", furnaces: 4 }), 80, 5)
  const conns: ConnectionRequest[] = [
    { id: connectionId("ore"), from: { module: "mine", port: "out" }, to: { module: "smelt", port: "in-ore" } },
    { id: connectionId("plates"), from: { module: "smelt", port: "out" }, to: { module: "steel", port: "in-ore" } },
  ]
  const job = runJob(newRoutingJob({ modules: [], connections: conns, center: { x: 60, y: 60 }, region: { x: 0, y: 0, w: 120, h: 120 } }, TIER, l), view, F, POLICY)
  eq(job.phase, "done", "routed")
  const full = planGrowth(job.layout, view, F, POLICY, TIER, "smelt", 1, undefined, undefined, false, false)
  ok(full.ok, `full rip grows: ${full.reason}`)
  const g = planGrowth(job.layout, view, F, POLICY, TIER, "smelt", 1)
  ok(g.ok, `grown: ${g.reason}`)
  ok(g.rerouted.length < full.rerouted.length, `fewer routes rerouted than the full rip: ${g.rerouted.join(",")} vs ${full.rerouted.join(",")} (${g.keptWhy})`)
  ok(g.remove.length <= full.remove.length, `no more entities picked up: ${g.remove.length} vs ${full.remove.length}`)
  const problems = checkLayout(g.layout, view, () => 5).problems
  eq(problems.length, 0, problems.join("; "))
  const claims = claimProblems(g.layout)
  eq(claims.length, 0, claims.join("; "))
})

test("B648: a growth planned over many steps is the one planned at once, and its work limit ends it", () => {
  const view = free(120, 120)
  const l = newLayout()
  place(l, "smelt", smelterColumn(F, { recipe: "iron-plate", furnaces: 4 }), 40, 40)
  place(l, "mine", miningOutpost(F, { resource: "iron-ore", rows: 2, sides: 1 }), 44, 90)
  place(l, "steel", smelterColumn(F, { recipe: "steel-plate", furnaces: 4 }), 80, 5)
  const conns: ConnectionRequest[] = [
    { id: connectionId("ore"), from: { module: "mine", port: "out" }, to: { module: "smelt", port: "in-ore" } },
    { id: connectionId("plates"), from: { module: "smelt", port: "out" }, to: { module: "steel", port: "in-ore" } },
  ]
  const job = runJob(newRoutingJob({ modules: [], connections: conns, center: { x: 60, y: 60 }, region: { x: 0, y: 0, w: 120, h: 120 } }, TIER, l), view, F, POLICY)
  eq(job.phase, "done", "routed")
  /** The growth asked for again and again with `budget` work units a call, stepped twice between two calls. */
  const paced = (budget: number, maxWork: number): { g: GrowthPlan; run: GrowthRun; calls: number } => {
    const run: GrowthRun = { jobs: {}, work: 0 }
    let calls = 0
    while (true) {
      calls++
      const g = planGrowth(job.layout, view, F, POLICY, TIER, "smelt", 1, undefined, undefined, false, false, 0, [], { run, budget, maxWork })
      if (g.pending !== true) return { g, run, calls }
      ok(!g.ok && run.now !== undefined, "a growth still planned is no plan yet, and has a search to step")
      if (calls > 100000) return { g, run, calls }
      for (let i = 0; i < 2; i++) stepGrowth({ run, budget, maxWork }, view, F, POLICY)
    }
  }
  const text = (g: GrowthPlan): string => [...g.add.map((e) => `+${e.name}@${e.x},${e.y}/${e.dir}`), ...g.remove.map((e) => `-${e.name}@${e.x},${e.y}`)].sort().join(" ")
  const base = layoutRevision(job.layout)
  const once = planGrowth(job.layout, view, F, POLICY, TIER, "smelt", 1, undefined, undefined, false, false)
  const slow = paced(20, 0)
  ok(once.ok && slow.g.ok, `both grow: ${once.reason} / ${slow.g.reason}`)
  ok(slow.calls > 3, `over several calls: ${slow.calls} (${slow.run.work} work)`)
  eq(text(slow.g), text(once), "the same pieces")
  eq(layoutRevision(job.layout), base, "the layout it is planned on is not touched")
  const cut = paced(20, 40)
  ok(!cut.g.ok, "over its work limit it fails")
  ok(cut.run.work >= 40 && cut.run.work < slow.run.work, `near the limit: ${cut.run.work} of ${slow.run.work}`)
})

test("B250 (bench14): built routes read as own ground; the module's own route at its port does not stop a growth that keeps it", () => {
  // The in-game view marks every built belt OWN, the first belt of a module's output route included: every growth that
  // kept its routes was refused "port out outside tile blocked (terrain 3)" and ripped them all.
  const base = oreField(120, 120, 45)
  const l = newLayout()
  place(l, "mine", miningOutpost(F, { resource: "iron-ore", rows: 2, sides: 1 }), 50, 70)
  place(l, "a", smelterColumn(F, { recipe: "iron-plate", furnaces: 4 }), 30, 20)
  const conns: ConnectionRequest[] = [{ id: connectionId("ore-a"), from: { module: "mine", port: "out" }, to: { module: "a", port: "in-ore" } }]
  const job = runJob(newRoutingJob({ modules: [], connections: conns, center: { x: 60, y: 60 }, region: { x: 0, y: 0, w: 120, h: 120 } }, TIER, l), base, F, POLICY)
  eq(job.phase, "done", "routed")
  const built: TerrainView = { block: (x, y) => (job.layout.routeOcc[tkey(x, y)] !== undefined ? 3 : base.block(x, y)), ore: base.ore }
  const g = planGrowth(job.layout, built, F, POLICY, TIER, "mine", 1)
  ok(g.ok, `grown: ${g.reason}`)
  eq(g.rerouted.length, 0, `nothing rerouted: ${g.rerouted.join(",")} (${g.keptWhy})`)
  const problems = checkLayout(g.layout, base, () => 5).problems
  eq(problems.length, 0, problems.join("; "))
})

test("growing a module fed by a tap reroutes only its own tap; the trunk and its other taps stay (B343; M6a.2 seed 222: route at 41,367)", () => {
  const view = free(120, 120)
  const l = newLayout()
  const tapPolicy = { ...selectPolicy("early-compact", {}), topology: "splitter-tap" as const }
  const ore = miningOutpost(F, { resource: "iron-ore", rows: 2, sides: 1 })
  place(l, "mine", ore, 50, 70)
  place(l, "b", smelterColumn(F, { recipe: "iron-plate", furnaces: 4, headFed: false }), 30, 20)
  place(l, "c", smelterColumn(F, { recipe: "iron-plate", furnaces: 4, headFed: false }), 70, 20)
  place(l, "d", smelterColumn(F, { recipe: "iron-plate", furnaces: 4, headFed: false }), 10, 20)
  const conns: ConnectionRequest[] = [
    { id: connectionId("ore-b"), from: { module: "mine", port: "out" }, to: { module: "b", port: "in-ore" } },
    { id: connectionId("ore-c"), from: { module: "mine", port: "out" }, to: { module: "c", port: "in-ore" } },
    { id: connectionId("ore-d"), from: { module: "mine", port: "out" }, to: { module: "d", port: "in-ore" } },
  ]
  const job = runJob(newRoutingJob({ modules: [], connections: conns, center: { x: 60, y: 60 }, region: { x: 0, y: 0, w: 120, h: 120 } }, TIER, l), view, F, tapPolicy)
  eq(job.phase, "done", "routed")
  // The chain is rooted at the first-routed route: the route feeding d is a tap, and its root feeds b instead.
  let dRoute = ""
  for (const rid of job.layout.routeOrder) if (job.layout.routes[rid].to.module === "d") dRoute = rid
  ok(dRoute !== "", "a route feeds d")
  const dr = job.layout.routes[dRoute]
  ok(dr.tapOf !== undefined, "the route feeding d is a tap of the group")
  ok(dr.tapOf !== undefined && job.layout.routes[dr.tapOf].to.module === "b", "the root feeds b (not d)")
  const g = planGrowth(job.layout, view, F, POLICY, TIER, "d", 1)
  ok(g.ok, `grown: ${g.reason}`)
  // B343 (user-approved 2026-12-06): the tap feeding d is rerouted alone, off the kept trunk (M6a.2 ripped the whole
  // group from its root; that is now the fallback when the leg cannot be rerouted).
  eq([...g.rerouted].sort().join(","), "ore-d", "only d's own tap rerouted")
  ok(g.layout.routes[dr.tapOf!] !== undefined, "the trunk to b is kept")
  const problems = checkLayout(g.layout, view, () => 5).problems
  eq(problems.length, 0, problems.join("; "))
  const claims = claimProblems(g.layout)
  eq(claims.length, 0, claims.join("; "))
})

test("P143: an oil complex grows by a block in every rotation, with nothing picked up and its pipes left as they are", () => {
  for (let rot = 0; rot < 4; rot++) {
    const view = free(200, 200)
    const l = newLayout()
    const canonical = oilComplex(F, { units: 1 })
    const def = transformModule(canonical, { rot, mirror: false })
    commitModule(l, { id: moduleId("oil"), canonical, def, transform: { rot, mirror: false }, origin: { x: 90, y: 90 }, rect: { x: 90, y: 90, w: def.footprint.w, h: def.footprint.h }, fixed: true }, F, 2)
    place(l, "plastic", chemRow(F, { recipe: "plastic-bar", chemPlants: 1 }), 20, 20)
    const conn: ConnectionRequest = { id: connectionId("gas"), from: { module: "oil", port: "out-petroleum-gas" }, to: { module: "plastic", port: "in-petroleum-gas" }, fluid: { name: "petroleum-gas", pipe: "pipe", underground: "pipe-to-ground", pump: "pump", maxUnderground: 10, extent: 320 } }
    const job = runJob(newRoutingJob({ modules: [], connections: [conn], center: { x: 80, y: 80 }, region: { x: 0, y: 0, w: 200, h: 200 } }, TIER, l), view, F, POLICY)
    eq(job.phase, "done", `rotation ${rot}: ${Object.values(job.failures ?? {}).join("; ")}`)
    const m = findModule(job.layout, "oil")!
    ok(confirmUnits(job.layout, view, F, POLICY, m, groundUnits(job.layout, view, F, POLICY, m)) >= 1, `rotation ${rot}: room to grow`)
    const g = planGrowth(job.layout, view, F, POLICY, TIER, "oil", 1)
    ok(g.ok, `rotation ${rot}: ${g.reason}`)
    eq(g.remove.length, 0, `rotation ${rot}: nothing is picked up`)
    eq(g.rerouted.length, 0, `rotation ${rot}: no pipe is laid again`)
    eq(g.add.filter((e) => e.name === "oil-refinery").length, 2, `rotation ${rot}: one more block`)
    const problems = checkLayout(g.layout, view, () => 5).problems
    eq(problems.length, 0, problems.join("; "))
  }
})

test("a mining outpost doesn't grow onto worked-out ground: every new drill needs its ore in reach (M6a.2, seed 222)", () => {
  const mk = (oreRows: number): TerrainView => ({
    block: (x, y) => (x < 0 || y < 0 || x >= 90 || y >= 90 ? UNKNOWN : FREE),
    ore: (x, y) => (y >= 55 && y < 55 + oreRows && x >= 30 && x < 70 ? "iron-ore" : undefined),
  })
  const l = newLayout()
  const mine = place(l, "mine", miningOutpost(F, { resource: "iron-ore", rows: 2, sides: 1 }), 44, 60)
  const rich = planGrowth(l, mk(40), F, POLICY, TIER, "mine", 1)
  ok(rich.ok, `grows on ore: ${rich.reason}`)
  // Ore only under the built drills (the rest worked out): the growth is refused, whichever end it takes.
  const r2 = planGrowth(l, { block: mk(0).block, ore: (x, y) => (x >= mine.rect.x - 2 && x < mine.rect.x + mine.rect.w + 2 && y >= mine.rect.y - 2 && y < mine.rect.y + mine.rect.h + 2 ? "iron-ore" : undefined) }, F, POLICY, TIER, "mine", 1)
  ok(!r2.ok && string.find(r2.reason ?? "", "no iron-ore under a drill", 1, true)[0] !== undefined, `refused: ${r2.reason}`)
})

test("a mining outpost may grow beside another mine, but not beside a non-mining module (M6a.2, seed 222)", () => {
  // Ore starts at the built mine: tail growth has ore, while the opposite/head fallback does not.
  const view = oreField(120, 120, 70)
  const mine = miningOutpost(F, { resource: "iron-ore", rows: 2, sides: 1 })
  const l = newLayout()
  place(l, "a", mine, 50, 70)
  const rotated = transformModule(mine, { rot: 2, mirror: false })
  const b: PlacedModule = { id: moduleId("b"), canonical: mine, def: rotated, transform: { rot: 2, mirror: false }, origin: { x: 50, y: 83 }, rect: { x: 50, y: 83, w: rotated.footprint.w, h: rotated.footprint.h }, fixed: true }
  commitModule(l, b, F, 2)
  const besideMine = planGrowth(l, view, F, POLICY, TIER, "a", 1)
  ok(besideMine.ok, `mine adjacency allowed: ${besideMine.reason}`)

  const blocked = newLayout()
  place(blocked, "a", mine, 50, 70)
  place(blocked, "c", smelterColumn(F, { recipe: "iron-plate", furnaces: 4, headFed: false }), 44, 83)
  const besideSmelter = tryExpand(blocked, view, F, POLICY, "a", 1, "tail")
  ok(!besideSmelter.ok && string.find(besideSmelter.reason ?? "", "too close to m:c", 1, true)[0] !== undefined, `non-mine adjacency refused: ${besideSmelter.reason}`)
})

test("the factory's reserved tiles follow its layout: tiles a growth or reroute gives up are released (M6a.2, seed 11)", () => {
  const view = oreField(120, 120, 45)
  const l = newLayout()
  const tapPolicy = { ...selectPolicy("early-compact", {}), topology: "splitter-tap" as const }
  place(l, "mine", miningOutpost(F, { resource: "iron-ore", rows: 2, sides: 1 }), 50, 70)
  place(l, "a", smelterColumn(F, { recipe: "iron-plate", furnaces: 4 }), 30, 20)
  place(l, "b", smelterColumn(F, { recipe: "iron-plate", furnaces: 4 }), 70, 20)
  const conns: ConnectionRequest[] = [
    { id: connectionId("ore-a"), from: { module: "mine", port: "out" }, to: { module: "a", port: "in-ore" } },
    { id: connectionId("ore-b"), from: { module: "mine", port: "out" }, to: { module: "b", port: "in-ore" } },
  ]
  const job = runJob(newRoutingJob({ modules: [], connections: conns, center: { x: 60, y: 60 }, region: { x: 0, y: 0, w: 120, h: 120 } }, TIER, l), view, F, tapPolicy)
  eq(job.phase, "done", "routed")
  const g = planGrowth(job.layout, view, F, POLICY, TIER, "mine", 1)
  ok(g.ok, `grown: ${g.reason}`)
  const after: Record<number, boolean> = {}
  for (const k of factoryReserveTiles(g.layout)) after[k] = true
  // Every module footprint and route tile of the grown layout is reserved, with a one-tile margin around modules.
  for (const m of g.layout.modules) ok(after[tkey(m.rect.x - 1, m.rect.y - 1)] === true && after[tkey(m.rect.x + m.rect.w, m.rect.y + m.rect.h)] === true, `${m.id} margin reserved`)
  for (const rid of g.layout.routeOrder) for (const k of g.layout.routes[rid].tiles) ok(after[k] === true, "route tile reserved")
  // A route the layout gives up (ripped, with its tap) is no longer reserved outside the module margins.
  const old = [...g.layout.routes["route:ore-a"].tiles]
  for (const rid of g.layout.routeOrder) if (g.layout.routes[rid].tapOf === "route:ore-a") for (const k of g.layout.routes[rid].tiles) old.push(k)
  ripRoute(g.layout, routeId("route:ore-a"))
  const now: Record<number, boolean> = {}
  for (const k of factoryReserveTiles(g.layout)) now[k] = true
  const near = (k: number): boolean => {
    const x = keyX(k)
    const y = keyY(k)
    for (const m of g.layout.modules) if (x >= m.rect.x - 1 && x <= m.rect.x + m.rect.w && y >= m.rect.y - 1 && y <= m.rect.y + m.rect.h) return true
    return false
  }
  let released = 0
  for (const k of old) if (!near(k)) {
    ok(now[k] === undefined, "a given-up route tile is released")
    released++
  }
  ok(released > 10, `route tiles released (${released})`)
})

test("growth tier: undergrounds are capped to 1 until logistics is researched", () => {
  const capped = limitUnderground(TIER, 1)
  eq(capped.maxUnderground, 1)
  eq(capped.belt, TIER.belt)
  eq(limitUnderground(TIER, undefined), TIER)
})


test("B75: growing a consumer fed by a provider-group merge keeps the merge: the second feed side-loads again (vps-b72 4410923)", () => {
  const view = oreField(120, 120, 60)
  const l = newLayout()
  const ore = miningOutpost(F, { resource: "iron-ore", rows: 2, sides: 1 })
  place(l, "smelt", smelterColumn(F, { recipe: "iron-plate", furnaces: 4, headFed: false }), 50, 15)
  place(l, "mine", ore, 30, 75)
  place(l, "mine2", ore, 75, 75)
  const conns: ConnectionRequest[] = [
    { id: connectionId("ore"), from: { module: "mine", port: "out" }, to: { module: "smelt", port: "in-ore" } },
    { id: connectionId("ore~2"), from: { module: "mine2", port: "out" }, to: { module: "smelt", port: "in-ore" }, merge: true },
  ]
  const job = runJob(newRoutingJob({ modules: [], connections: conns, center: { x: 60, y: 60 }, region: { x: 0, y: 0, w: 120, h: 120 } }, TIER, l), view, F, POLICY)
  eq(job.phase, "done", "routed")
  const merged = (layout: LayoutState): number => {
    let n = 0
    for (const rid of layout.routeOrder) {
      const r = layout.routes[rid]
      if (r.merge !== undefined || r.mergeSplitter !== undefined) n++
    }
    return n
  }
  eq(merged(job.layout), 1, "the second feed merges into the first")
  const g = planGrowth(job.layout, view, F, POLICY, TIER, "smelt", 1)
  ok(g.ok, `grown: ${g.reason}`)
  eq(merged(g.layout), 1, "the second feed merges again")
  // P138: only what has to is laid again; the last resort lays both, and keeps the merge too.
  const whole = planGrowth(job.layout, view, F, POLICY, TIER, "smelt", 1, undefined, undefined, false, false)
  ok(whole.ok, `grown, every line routed whole: ${whole.reason}`)
  eq([...whole.rerouted].sort().join(","), "ore,ore~2", "both feeds rerouted")
  eq(merged(whole.layout), 1, "the second feed merges again after a whole reroute")
  ok(g.remove.length <= whole.remove.length, `no more picked up than by the whole reroute (${g.remove.length}, ${whole.remove.length})`)
  const problems = checkLayout(g.layout, view, () => 5).problems
  eq(problems.length, 0, problems.join("; "))
})

test("B76: a sealed goal port already fed by a route is no relocation candidate; an unfed one is (vps-b75-r4410923 n15)", () => {
  const view = oreField(120, 120, 60)
  const l = newLayout()
  place(l, "smelt", smelterColumn(F, { recipe: "iron-plate", furnaces: 4 }), 50, 15)
  place(l, "mine", miningOutpost(F, { resource: "iron-ore", rows: 2, sides: 1 }), 30, 75)
  const conns: ConnectionRequest[] = [{ id: connectionId("ore"), from: { module: "mine", port: "out" }, to: { module: "smelt", port: "in-ore" } }]
  const job = runJob(newRoutingJob({ modules: [], connections: conns, center: { x: 60, y: 60 }, region: { x: 0, y: 0, w: 120, h: 120 } }, TIER, l), view, F, POLICY)
  eq(job.phase, "done", "routed")
  const sealed = (port: string) => ({ kind: "route", subject: `x=>smelt.${port}`, sealed: { side: "goal" as const, port: { module: "smelt", port } } })
  // in-ore is fed by the routed ore belt: its lane is walled in by that belt, not by a pocket.
  eq(sealedGoalPorts(job.layout, [sealed("in-ore")]).length, 0, "a fed port is not relocated")
  const open = sealedGoalPorts(job.layout, [sealed("in-ore"), sealed("in-fuel")])
  eq(open.map((c) => `${c.port.module}.${c.port.port}`).join(","), "smelt.in-fuel", "the unfed port still is")
  eq(sealedGoalPorts(job.layout, [{ ...sealed("in-fuel"), sealed: { side: "goal" as const, port: { module: "smelt", port: "in-fuel" }, edge: true } }]).length, 0, "a flood cut by the window edge is no proof")
  eq(sealedGoalPorts(job.layout, [{ kind: "route", subject: "s", sealed: { side: "start" as const, port: { module: "smelt", port: "in-fuel" } } }]).length, 0, "start side ignored")
})

test("B79: a plain connection into a port a built route already feeds joins that route (vps-b78-r2034469)", () => {
  const view = oreField(120, 120, 60)
  const l = newLayout()
  const ore = miningOutpost(F, { resource: "iron-ore", rows: 2, sides: 1 })
  place(l, "smelt", smelterColumn(F, { recipe: "iron-plate", furnaces: 4 }), 50, 15)
  place(l, "mine", ore, 30, 75)
  place(l, "mine2", ore, 75, 75)
  const first = runJob(newRoutingJob({ modules: [], connections: [{ id: connectionId("ore"), from: { module: "mine", port: "out" }, to: { module: "smelt", port: "in-ore" } }], center: { x: 60, y: 60 }, region: { x: 0, y: 0, w: 120, h: 120 } }, TIER, l), view, F, POLICY)
  eq(first.phase, "done", "the first feed routed")
  for (const rid of first.layout.routeOrder) first.layout.routes[rid].fixed = true
  // The design gave the whole consumer to the second provider (no merge flag), but the built belt still feeds the port.
  const second = runJob(newRoutingJob({ modules: [], connections: [{ id: connectionId("ore~2"), from: { module: "mine2", port: "out" }, to: { module: "smelt", port: "in-ore" } }], center: { x: 60, y: 60 }, region: { x: 0, y: 0, w: 120, h: 120 } }, TIER, first.layout), view, F, POLICY)
  let why = ""
  for (const [k, v] of pairs(second.failures)) why += `${k}: ${v}; `
  eq(second.phase, "done", `the second feed routed: ${why}`)
  let merged = 0
  for (const rid of second.layout.routeOrder) {
    const r = second.layout.routes[rid]
    if (r.conn === "ore~2" && (r.merge !== undefined || r.mergeSplitter !== undefined)) merged++
  }
  eq(merged, 1, "it joins the built belt")
  const problems = checkLayout(second.layout, view, () => 5).problems
  eq(problems.length, 0, problems.join("; "))
})

test("B83: routes land at a port directly or through the trunk they merge into; a stub onto a ripped trunk does not (vps-b81-r5480563)", () => {
  const view = oreField(120, 120, 60)
  const l = newLayout()
  const ore = miningOutpost(F, { resource: "iron-ore", rows: 2, sides: 1 })
  place(l, "smelt", smelterColumn(F, { recipe: "iron-plate", furnaces: 4 }), 50, 15)
  place(l, "mine", ore, 30, 75)
  place(l, "mine2", ore, 75, 75)
  const conns: ConnectionRequest[] = [
    { id: connectionId("ore"), from: { module: "mine", port: "out" }, to: { module: "smelt", port: "in-ore" } },
    { id: connectionId("ore~2"), from: { module: "mine2", port: "out" }, to: { module: "smelt", port: "in-ore" }, merge: true },
  ]
  const job = runJob(newRoutingJob({ modules: [], connections: conns, center: { x: 60, y: 60 }, region: { x: 0, y: 0, w: 120, h: 120 } }, TIER, l), view, F, POLICY)
  eq(job.phase, "done", "routed")
  const port = { module: "smelt", port: "in-ore" }
  const rid = (conn: string): string => job.layout.routeOrder.find((r) => job.layout.routes[r].conn === conn)!
  const trunk = rid("ore")
  const stub = rid("ore~2")
  ok(routesLand(job.layout, [trunk], port), "the trunk lands on the port")
  ok(routesLand(job.layout, [stub], port), "the merge lands through the trunk")
  ok(!routesLand(job.layout, [trunk], { module: "smelt", port: "in-fuel" }), "not on another port")
  ripRoute(job.layout, trunk as never)
  ok(!routesLand(job.layout, [stub], port), "a stub onto a ripped trunk lands nowhere")
})

test("B84: a source port that already starts a route is known from the layout (vps eecca19 2229258: n6.out)", () => {
  const view = oreField(120, 120, 60)
  const l = newLayout()
  place(l, "smelt", smelterColumn(F, { recipe: "iron-plate", furnaces: 4 }), 50, 15)
  place(l, "mine", miningOutpost(F, { resource: "iron-ore", rows: 2, sides: 1 }), 30, 75)
  place(l, "mine2", miningOutpost(F, { resource: "iron-ore", rows: 2, sides: 1 }), 75, 75)
  const job = runJob(newRoutingJob({ modules: [], connections: [{ id: connectionId("ore"), from: { module: "mine", port: "out" }, to: { module: "smelt", port: "in-ore" } }], center: { x: 60, y: 60 }, region: { x: 0, y: 0, w: 120, h: 120 } }, TIER, l), view, F, POLICY)
  eq(job.phase, "done", "routed")
  ok(portFeedsRoute(job.layout, { module: "mine", port: "out" }), "mine.out feeds the ore route")
  ok(!portFeedsRoute(job.layout, { module: "mine2", port: "out" }), "mine2.out feeds nothing")
})

test("B86: a ripped trunk routed again lands on its port; the side-load stub left on it is no feed (sweep eecca19 2229258)", () => {
  const view = oreField(120, 120, 60)
  const l = newLayout()
  const ore = miningOutpost(F, { resource: "iron-ore", rows: 2, sides: 1 })
  place(l, "smelt", smelterColumn(F, { recipe: "iron-plate", furnaces: 4 }), 50, 15)
  place(l, "mine", ore, 30, 75)
  place(l, "mine2", ore, 75, 75)
  const conns: ConnectionRequest[] = [
    { id: connectionId("ore"), from: { module: "mine", port: "out" }, to: { module: "smelt", port: "in-ore" } },
    { id: connectionId("ore~2"), from: { module: "mine2", port: "out" }, to: { module: "smelt", port: "in-ore" }, merge: true },
  ]
  const job = runJob(newRoutingJob({ modules: [], connections: conns, center: { x: 60, y: 60 }, region: { x: 0, y: 0, w: 120, h: 120 } }, TIER, l), view, F, POLICY)
  eq(job.phase, "done", "routed")
  const rid = (layout: LayoutState, conn: string): string => layout.routeOrder.find((r) => layout.routes[r].conn === conn)!
  // A growth rips the trunk (as the root of its group) and routes it again; the stub stays.
  ripRoute(job.layout, rid(job.layout, "ore") as never)
  for (const r of job.layout.routeOrder) job.layout.routes[r].fixed = true
  const again = runJob(newRoutingJob({ modules: [], connections: [conns[0]], center: { x: 60, y: 60 }, region: { x: 0, y: 0, w: 120, h: 120 } }, TIER, job.layout), view, F, POLICY)
  let why = ""
  for (const [k, v] of pairs(again.failures)) why += `${k}: ${v}; `
  eq(again.phase, "done", `trunk routed again: ${why}`)
  const trunk = again.layout.routes[rid(again.layout, "ore") as never]
  eq(trunk.merge === undefined && trunk.mergeSplitter === undefined, true, "the trunk is a plain route, not a merge onto the stub")
  ok(routesLand(again.layout, [rid(again.layout, "ore")], { module: "smelt", port: "in-ore" }), "and it lands on the port")
})

test("B88: a connection planned again while its tapped route stands never taps that route or its taps (vps-b85-r1264816)", () => {
  // B83 dropped the coal-to-power edge but kept its trunk (the smelters' fuel tapped it); planned again, the new route
  // (splitter taps, B84) tapped the old trunk's tap, then replaced the trunk in place, which ripped that tap: an orphan
  // tap, and telemetry crashed on it.
  const view = oreField(120, 120, 45)
  const l = newLayout()
  const tapPolicy = { ...selectPolicy("early-compact", {}), topology: "splitter-tap" as const }
  const ore = miningOutpost(F, { resource: "iron-ore", rows: 2, sides: 1 })
  place(l, "mine", ore, 50, 70)
  place(l, "a", smelterColumn(F, { recipe: "iron-plate", furnaces: 4 }), 30, 20)
  place(l, "b", smelterColumn(F, { recipe: "iron-plate", furnaces: 4 }), 70, 20)
  // Where the connection's consumer is now (the trunk no longer lands at it: why B83 dropped the edge).
  place(l, "c", smelterColumn(F, { recipe: "iron-plate", furnaces: 4 }), 95, 55)
  const conns: ConnectionRequest[] = [
    { id: connectionId("ore-a"), from: { module: "mine", port: "out" }, to: { module: "a", port: "in-ore" } },
    { id: connectionId("ore-b"), from: { module: "mine", port: "out" }, to: { module: "b", port: "in-ore" } },
  ]
  const job = runJob(newRoutingJob({ modules: [], connections: conns, center: { x: 60, y: 60 }, region: { x: 0, y: 0, w: 120, h: 120 } }, TIER, l), view, F, tapPolicy)
  eq(job.phase, "done", "routed")
  const trunk = job.layout.routeOrder.find((r) => job.layout.routes[r].tapOf === undefined)!
  // What the factory drops with the edge now (B83/B88): the trunk and its tap.
  eq(tapTree(job.layout, [trunk as never]).length, 2, "the trunk's tree holds its tap")
  for (const r of job.layout.routeOrder) job.layout.routes[r].fixed = true
  const conn = job.layout.routes[trunk].conn
  // The planner alone must still not corrupt the layout, whether the plan routes or fails (the old trunk holds the port).
  const replanned: ConnectionRequest = { id: connectionId(conn), from: { module: "mine", port: "out" }, to: { module: "c", port: "in-ore" } }
  const again = runJob(newRoutingJob({ modules: [], connections: [replanned], center: { x: 60, y: 60 }, region: { x: 0, y: 0, w: 120, h: 120 } }, TIER, job.layout), view, F, tapPolicy)
  const orphans = checkLayoutIndexes(again.layout).problems.filter((p) => string.find(p, "taps missing", 1, true)[0] !== undefined)
  eq(orphans.length, 0, orphans.join("; "))
  for (const r of again.layout.routeOrder) ok(again.layout.routes[r].tapOf !== r, `${r} does not tap itself`)
})

test("B88: rerouting a trunk in place routes its taps again with it; nothing is left tapping a missing route", () => {
  // The B83 repair now reroutes an edge's routes in place (planReroute over their whole tap tree) instead of dropping
  // the edge and waiting for the design (vps-b88-r1264816-m60: the power plant stayed crew-fuelled for 400 game-min).
  const view = oreField(120, 120, 45)
  const l = newLayout()
  const tapPolicy = { ...selectPolicy("early-compact", {}), topology: "splitter-tap" as const }
  const ore = miningOutpost(F, { resource: "iron-ore", rows: 2, sides: 1 })
  place(l, "mine", ore, 50, 70)
  place(l, "a", smelterColumn(F, { recipe: "iron-plate", furnaces: 4 }), 30, 20)
  place(l, "b", smelterColumn(F, { recipe: "iron-plate", furnaces: 4 }), 70, 20)
  const conns: ConnectionRequest[] = [
    { id: connectionId("ore-a"), from: { module: "mine", port: "out" }, to: { module: "a", port: "in-ore" } },
    { id: connectionId("ore-b"), from: { module: "mine", port: "out" }, to: { module: "b", port: "in-ore" } },
  ]
  const job = runJob(newRoutingJob({ modules: [], connections: conns, center: { x: 60, y: 60 }, region: { x: 0, y: 0, w: 120, h: 120 } }, TIER, l), view, F, tapPolicy)
  eq(job.phase, "done", "routed")
  for (const r of job.layout.routeOrder) job.layout.routes[r].fixed = true
  const trunk = job.layout.routeOrder.find((r) => job.layout.routes[r].tapOf === undefined)!
  const tree = tapTree(job.layout, [trunk as never])
  const plan = planReroute(job.layout, view, F, tapPolicy, TIER, tree, { x: 0, y: 0, w: 120, h: 120 })
  ok(plan.ok, `rerouted: ${plan.reason}`)
  const conns2 = plan.layout.routeOrder.map((r) => plan.layout.routes[r].conn).sort().join(",")
  eq(conns2, "ore-a,ore-b", "both connections routed again")
  const orphans = checkLayoutIndexes(plan.layout).problems.filter((p) => string.find(p, "taps missing", 1, true)[0] !== undefined)
  eq(orphans.length, 0, orphans.join("; "))
  ok(routesLand(plan.layout, plan.layout.routeOrder.filter((r) => plan.layout.routes[r].conn === "ore-a"), { module: "a", port: "in-ore" }), "the trunk lands on its port")
})

/** World entity keys a layout's routes build. */
function routeKeys(specs: EntitySpec[]): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const e of specs) out[string.format("%s@%g,%g:%g:%s", e.name, e.x, e.y, e.dir, e.ioType ?? "")] = true
  return out
}

test("M7c.8: a tap rerouted onto a trunk that stays picks up the trunk's belt under its new splitter and restores the old spot", () => {
  // fixes-360 seed 11: the coal line's reroutes g101/g103 "cannot place splitter@574,-25.5": the trunk's built belt
  // stood there, and only the next repair picked it up as stale; the power plant had no coal meanwhile.
  const view = oreField(120, 120, 45)
  const l = newLayout()
  const tapPolicy = { ...selectPolicy("early-compact", {}), topology: "splitter-tap" as const }
  place(l, "mine", miningOutpost(F, { resource: "iron-ore", rows: 2, sides: 1 }), 50, 70)
  place(l, "a", smelterColumn(F, { recipe: "iron-plate", furnaces: 4 }), 30, 20)
  place(l, "b", smelterColumn(F, { recipe: "iron-plate", furnaces: 4 }), 70, 20)
  const conns: ConnectionRequest[] = [
    { id: connectionId("ore-a"), from: { module: "mine", port: "out" }, to: { module: "a", port: "in-ore" } },
    { id: connectionId("ore-b"), from: { module: "mine", port: "out" }, to: { module: "b", port: "in-ore" } },
  ]
  const job = runJob(newRoutingJob({ modules: [], connections: conns, center: { x: 60, y: 60 }, region: { x: 0, y: 0, w: 120, h: 120 } }, TIER, l), view, F, tapPolicy)
  eq(job.phase, "done", "routed")
  for (const r of job.layout.routeOrder) job.layout.routes[r].fixed = true
  const tap = job.layout.routeOrder.find((r) => job.layout.routes[r].tapOf !== undefined)!
  const sp = job.layout.routes[tap].steps[0]
  eq(sp.kind, "splitter", "the tap starts at a splitter")
  // Keep the reroute off the old splitter's spot (both sides of its trunk tile): it must tap the trunk elsewhere.
  const blocked: Record<number, boolean> = { [tkey(sp.x2!, sp.y2!)]: true, [tkey(2 * sp.x - sp.x2!, 2 * sp.y - sp.y2!)]: true }
  const view2: TerrainView = { block: (x, y) => (blocked[tkey(x, y)] ? UNKNOWN : view.block(x, y)), ore: view.ore }
  const plan = planReroute(job.layout, view2, F, tapPolicy, TIER, [tap as never], { x: 0, y: 0, w: 120, h: 120 })
  ok(plan.ok, `rerouted: ${plan.reason}`)
  const now = plan.layout.routes[plan.routes.find((r) => plan.layout.routes[r].tapOf !== undefined)!]
  ok(now !== undefined && now.steps[0].kind === "splitter" && (now.steps[0].x !== sp.x || now.steps[0].y !== sp.y), "the new tap's splitter stands elsewhere on the trunk")
  // The world after the plan: what stood, minus what it picks up, plus what it builds, is what the new layout builds.
  const world = routeKeys(routeEntities(job.layout))
  for (const k of Object.keys(routeKeys(plan.remove))) delete world[k]
  for (const k of Object.keys(routeKeys(plan.add))) world[k] = true
  const want = routeKeys(routeEntities(plan.layout))
  const extra = Object.keys(world).filter((k) => !want[k])
  const lacking = Object.keys(want).filter((k) => !world[k])
  eq(extra.length, 0, `left standing: ${extra.slice(0, 3).join("; ")}`)
  eq(lacking.length, 0, `never built: ${lacking.slice(0, 3).join("; ")}`)
})

test("M7 (seed 11 g113): a stuck route reroutes around the tiles its ghosts could not be placed on", () => {
  const view = oreField(120, 120, 45)
  const l = newLayout()
  const tapPolicy = { ...selectPolicy("early-compact", {}), topology: "splitter-tap" as const }
  place(l, "mine", miningOutpost(F, { resource: "iron-ore", rows: 2, sides: 1 }), 50, 70)
  place(l, "a", smelterColumn(F, { recipe: "iron-plate", furnaces: 4 }), 30, 20)
  const conns: ConnectionRequest[] = [{ id: connectionId("ore-a"), from: { module: "mine", port: "out" }, to: { module: "a", port: "in-ore" } }]
  const job = runJob(newRoutingJob({ modules: [], connections: conns, center: { x: 60, y: 60 }, region: { x: 0, y: 0, w: 120, h: 120 } }, TIER, l), view, F, tapPolicy)
  eq(job.phase, "done", "routed")
  const rid = job.layout.routeOrder[0]
  const r = job.layout.routes[rid]
  const mid = r.steps[math.floor(r.steps.length / 2)]
  const avoid: Record<number, boolean> = { [tkey(mid.x, mid.y)]: true }
  const plan = planReroute(job.layout, view, F, tapPolicy, TIER, [rid], { x: 0, y: 0, w: 120, h: 120 }, avoid)
  ok(plan.ok, `rerouted: ${plan.reason}`)
  for (const id of plan.routes) for (const k of plan.layout.routes[id].tiles) ok(!avoid[k], `${id} keeps off ${mid.x},${mid.y}`)
})

/** B91: every join (side-load or splitter merge) points at a tile its trunk still runs straight through. */
function joinsHold(layout: LayoutState): string[] {
  const out: string[] = []
  for (const rid of layout.routeOrder) {
    const r = layout.routes[rid]
    const join = r.mergeSplitter ?? r.merge
    if (join === undefined) continue
    const owner = layout.routeOcc[tkey(join.x, join.y)]
    const trunk = owner !== undefined ? layout.routes[owner] : undefined
    if (trunk === undefined || owner === rid) {
      out.push(`${rid}: no trunk at ${join.x},${join.y}`)
      continue
    }
    const i = trunk.steps.findIndex((st) => st.x === join.x && st.y === join.y)
    const st = trunk.steps[i]
    if (st === undefined || st.kind !== "belt" || st.dir !== join.dir) out.push(`${rid}: trunk ${owner} at ${join.x},${join.y} heads ${st?.dir} (${st?.kind}), the join expects ${join.dir}`)
    else if (r.mergeSplitter !== undefined) {
      const next = trunk.steps[i + 1]
      const prev = trunk.steps[i - 1]
      if (next === undefined || next.dir !== st.dir || prev === undefined || prev.dir !== st.dir) out.push(`${rid}: trunk ${owner} turns at its splitter ${join.x},${join.y}`)
    }
  }
  return out
}

test("B91: growing a trunk's producer reroutes the splitter merge joined to the trunk too (sweep 922c77c 2034469)", () => {
  // A growth rerouted a trunk into a curve under a built merge splitter, which then cut the trunk: 2/s of ore made, none
  // arriving, "nothing missing" for 200 game-min. The joins onto a moved route move with it.
  const view = oreField(120, 120, 60)
  const l = newLayout()
  const ore = miningOutpost(F, { resource: "iron-ore", rows: 2, sides: 1 })
  place(l, "smelt", smelterColumn(F, { recipe: "iron-plate", furnaces: 4 }), 50, 15)
  place(l, "mine", ore, 30, 75)
  place(l, "mine2", ore, 75, 75)
  const conns: ConnectionRequest[] = [
    { id: connectionId("ore"), from: { module: "mine", port: "out" }, to: { module: "smelt", port: "in-ore" } },
    { id: connectionId("ore~2"), from: { module: "mine2", port: "out" }, to: { module: "smelt", port: "in-ore" }, merge: true },
  ]
  const job = runJob(newRoutingJob({ modules: [], connections: conns, center: { x: 60, y: 60 }, region: { x: 0, y: 0, w: 120, h: 120 } }, TIER, l), view, F, POLICY)
  eq(job.phase, "done", "routed")
  const splitMerge = job.layout.routeOrder.some((rid) => job.layout.routes[rid].mergeSplitter !== undefined)
  ok(splitMerge, "the second feed joins with a splitter (P44)")
  eq(joinsHold(job.layout).length, 0, joinsHold(job.layout).join("; "))
  const g = planGrowth(job.layout, view, F, POLICY, TIER, "mine", 1, undefined, undefined, false, false)
  ok(g.ok, `grown: ${g.reason}`)
  eq([...g.rerouted].sort().join(","), "ore,ore~2", "the trunk and its join rerouted")
  const bad = joinsHold(g.layout)
  eq(bad.length, 0, bad.join("; "))
})

test("B100: a belt that carries another item after a rebuild is picked up and placed again (its old items go with it)", () => {
  // Soak m6-random20-628fa29 seed 2229258: a smelter column's growth reused its old fuel belt (same tiles, same
  // direction) for its iron output route; the coal on it flowed into the green and red science modules and jammed both
  // for 270 game-min (nothing there takes coal).
  const belt = (x: number, carries: string, owner: string) => ({ name: "transport-belt", x: x + 0.5, y: 0.5, dir: 4, owner, carries })
  const before = [belt(0, "coal", "route:fuel"), belt(1, "coal", "route:fuel"), belt(2, "module:smelt", "smelt")]
  const after = [belt(0, "iron-plate", "route:out"), belt(1, "coal", "route:fuel#kept"), belt(2, "iron-plate", "route:out")]
  const d = entityDiff(before, after)
  eq(d.remove.map((e) => e.x).join(","), "0.5,2.5", "the belts whose item changes are picked up")
  eq(d.add.map((e) => e.x).join(","), "0.5,2.5", "and placed again")
  // The build lists say what each belt carries: its route's item, or its module.
  const view = free(90, 90)
  const l = newLayout()
  place(l, "smelt", smelterColumn(F, { recipe: "iron-plate", furnaces: 4 }), 40, 20)
  place(l, "mine", miningOutpost(F, { resource: "iron-ore", rows: 2, sides: 1 }), 44, 60)
  const job = runJob(newRoutingJob({ modules: [], connections: [{ id: connectionId("ore"), from: { module: "mine", port: "out" }, to: { module: "smelt", port: "in-ore" } }], center: { x: 45, y: 45 }, region: { x: 0, y: 0, w: 90, h: 90 } }, TIER, l), view, F, POLICY)
  const es = partEntities(job.layout, { modules: ["smelt"], routes: [...job.layout.routeOrder], poles: [] })
  ok(es.some((e) => e.owner === "smelt" && e.carries === "module:smelt"), "module entities carry their module")
  ok(es.some((e) => e.owner !== "smelt" && e.carries === "iron-ore"), "route entities carry the route's item")
})

for (const pipe of [false, true]) {
  test(`growth crossing: a built foreign ${pipe ? "pipe" : "underground belt"} can be rerouted`, () => crossingGrowth(pipe))
}

function crossingGrowth(pipe: boolean): void {
  const layout = newLayout()
  const smelter = smelterColumn(F, { recipe: "iron-plate", furnaces: 4, headFed: true })
  const m = place(layout, "grow", smelter, 25, 16)
  const strip = growthUnitRects(m, 1)[0]
  const row = strip.y
  const item = pipe ? "water" : "iron-ore"
  for (const output of [true, false]) {
    const id = output ? "source" : "sink"
    const rates = [{ item, perSecond: 2, kind: pipe ? "fluid" as const : "item" as const }]
    const def: ModuleDef = {
      id, source: "generated", footprint: { w: 1, h: 1 }, entities: [], recipes: [], machines: [],
      rates: { inputs: output ? [] : rates, outputs: output ? rates : [] },
      ports: [{ id: "port", kind: pipe ? (output ? "pipe-out" : "pipe-in") : (output ? "belt-out" : "belt-in"), pos: { x: 0.5, y: 0.5 }, dir: EAST, item }],
      requiresTech: [], rotatable: true, mirrorable: true,
    }
    place(layout, id, def, output ? strip.x - 10 : strip.x + strip.w + 10, row)
  }
  const c: ConnectionRequest = {
    id: connectionId("crossing"), from: { module: "source", port: "port" }, to: { module: "sink", port: "port" },
    fluid: pipe ? { name: item, pipe: "pipe", underground: "pipe-to-ground", pump: "pump", maxUnderground: 10, extent: 320 } : undefined,
  }
  const ground = free(70, 70)
  const narrow: TerrainView = { ...ground, block: (x, y) => y !== row || (!pipe && x === strip.x + 1) ? WATER : ground.block(x, y) }
  const job = runJob(newRoutingJob({ modules: [], connections: [c], center: m.origin, region: { x: 0, y: 0, w: 70, h: 70 } }, TIER, layout), narrow, F, POLICY)
  eq(job.phase, "done", "crossing routed")
  const rid = job.layout.routeOrder[0]
  const old = job.layout.routes[rid]
  old.fixed = true
  ok(old.steps.some((s) => s.y === row && s.x >= strip.x && s.x < strip.x + strip.w && (pipe || s.kind === "ug-in" || s.kind === "ug-out")), "a built route piece stands on the growth strip")
  const built: TerrainView = { ...ground, block: (x, y) => job.layout.routeOcc[tkey(x, y)] !== undefined ? OWN : ground.block(x, y) }
  const g = planGrowth(job.layout, built, F, POLICY, TIER, m.id, 1)
  ok(g.ok, g.reason ?? "grown")
  eq(g.rerouted.join(","), c.id, "rerouted the foreign connection")
  const next = g.layout.routes[rid]
  ok(routesLand(g.layout, [rid], c.to), "route still lands at its consumer")
  ok(portFeedsRoute(g.layout, c.from!), "route still starts at its producer")
  eq(portRate(g.layout, c.from!, true), 2, "producer rate")
  eq(portRate(g.layout, c.to, false), 2, "consumer rate")
  eq(next.belt, old.belt, "belt tier preserved")
  eq(next.fluid?.name, old.fluid?.name, "fluid preserved")
  eq(next.fluid?.extent, old.fluid?.extent, "pipeline extent preserved")
  eq(next.fluid?.maxUnderground, old.fluid?.maxUnderground, "pipe underground reach preserved")
  ok(g.remove.some((e) => e.owner === rid), "old pieces are picked up")
  ok(g.add.some((e) => e.owner === rid), "replacement pieces are built")
  const problems = checkLayout(g.layout, ground, () => pipe ? 10 : TIER.maxUnderground).problems
  eq(problems.length, 0, problems.join("; "))
  eq(claimProblems(g.layout).length, 0, "all claims have an owner")

  const sink = findModule(job.layout, "sink")!
  const exit = portOutside(sink, sink.def.ports[0])
  // Foreign terrain at a ripped route's old endpoint must stay blocked. The growth strip itself is still usable.
  const sealed: TerrainView = { ...built, block: (x, y) => x === exit.x && y === exit.y ? FOREIGN : built.block(x, y) }
  const refused = planGrowth(job.layout, sealed, F, POLICY, TIER, m.id, 1)
  ok(!refused.ok && refused.reason?.indexOf("reroute failed:") === 0, refused.reason ?? "expected reroute to fail")
  eq(refused.layout, job.layout, "the base layout is returned on reroute failure")
  eq(refused.layout.routes[rid], old, "the old route is intact")
  eq(refused.add.length + refused.remove.length, 0, "no partial build")
  print(`    [growth crossing] ${pipe ? "pipe" : "belt"}: ${old.length} → ${next.length} route pieces; ${g.remove.length} pickups, ${g.add.length} additions`)
}

function pipeLineForGrowth(layout: LayoutState, id: string, fluid: string, x: number, y: number, count: number, to: PortRef, extra: RouteStep[] = []): void {
  const steps: RouteStep[] = []
  for (let i = 0; i < count; i++) steps.push({ kind: "pipe", x: x + i, y, dir: 1 })
  steps.push(...extra)
  commitRoute(layout, {
    id: routeId(id), conn: connectionId(id), item: fluid, to, external: true, steps, spans: [],
    tiles: steps.flatMap((s) => s.kind === "pump" ? [tkey(s.x, s.y), tkey(s.x + DX[s.dir], s.y + DY[s.dir])] : [tkey(s.x, s.y)]), belt: "", underground: "", splitter: "",
    length: steps.length, undergrounds: 0, cost: steps.length, ripped: 0, fixed: true,
    fluid: { name: fluid, pipe: "pipe", underground: "pipe-to-ground", pump: "pump", extent: 320, maxUnderground: 10 },
  })
}

test("fluid growth refuses a new manifold rim beside a kept pipe carrying another fluid", () => {
  const view = free(90, 90)
  for (const fluid of ["petroleum-gas", "heavy-oil"]) {
    const layout = newLayout()
    const m = place(layout, "sulfur", chemRow(F, { recipe: "sulfur", chemPlants: 1 }), 8, 20)
    const gas = m.def.ports.find((p) => p.item === "petroleum-gas")!
    pipeLineForGrowth(layout, "kept", fluid, m.rect.x + m.rect.w, m.rect.y + math.floor(gas.pos.y) + 1, 1, { module: "other", port: "in" })
    const g = planGrowth(layout, view, F, POLICY, TIER, m.id, 1)
    if (fluid === "petroleum-gas") {
      ok(g.ok, g.reason ?? "same fluid may touch the rim")
      eq(g.rerouted.length, 0, "the line stays")
    } else {
      eq(g.ok, false, "the added pipe would connect the two fluids")
      ok(g.reason?.startsWith("rim-fluid") === true, g.reason ?? "missing rim failure")
      eq(g.layout, layout, "base layout returned")
      eq(g.job, undefined, "no routing job returned")
      eq(g.add.length + g.remove.length, 0, "no physical changes")
    }
  }
})

test("fluid growth recomputes the extent of kept routes with the grown manifold", () => {
  const view = free(400, 70)
  for (const count of [308, 313]) {
    const layout = newLayout()
    const m = place(layout, "lube", chemRow(F, { recipe: "lubricant", chemPlants: 1 }), 330, 20)
    const port = m.def.ports.find((p) => p.kind === "pipe-in")!
    const out = portOutside(m, port)
    pipeLineForGrowth(layout, "oil", "heavy-oil", out.x - count + 1, out.y, count, { module: m.id, port: port.id })
    const old = fluidSegments(layout, "heavy-oil").oil[0]
    const g = planGrowth(layout, view, F, POLICY, TIER, m.id, 1)
    eq(old, count + 5, "one-plant manifold width")
    if (count === 308) {
      ok(g.ok, g.reason ?? "within extent after extension")
      eq(fluidSegments(g.layout, "heavy-oil").oil[0], 316, "the manifold adds three columns to the kept segment")
      eq(g.rerouted.length, 0, "the route stays")
    } else {
      eq(g.ok, false, "the kept 318-column segment would grow to 321")
      ok(g.reason?.includes("321/320") === true, g.reason ?? "missing extent failure")
      eq(g.layout, layout, "base layout returned")
      eq(g.job, undefined, "no routing job returned")
      eq(g.add.length + g.remove.length, 0, "no physical changes")
    }
  }
})

test("fluid growth counts a kept route that joins the same fluid through the new rim", () => {
  const layout = newLayout()
  const view = free(720, 70)
  const m = place(layout, "lube", chemRow(F, { recipe: "lubricant", chemPlants: 1 }), 330, 20)
  const port = m.def.ports.find((p) => p.kind === "pipe-in")!
  pipeLineForGrowth(layout, "oil", "heavy-oil", m.rect.x + m.rect.w, m.rect.y + math.floor(port.pos.y) + 1, 320, { module: "other", port: "in" })
  const g = planGrowth(layout, view, F, POLICY, TIER, m.id, 1)
  eq(g.ok, false, "a 320-tile line joined to the grown manifold exceeds extent")
  ok(g.reason?.includes("pipeline extent") === true, g.reason ?? "missing extent failure")
  eq(g.layout, layout, "base layout returned")
  eq(g.job, undefined, "no routing job returned")
})

test("pre-soak review #5: a pre-existing over-limit segment does not block a growth that does not lengthen it", () => {
  // A kept heavy-oil line already passes the 320 extent. Growing the chem row adds three columns eastwards, but the
  // line's long axis does not change: the growth did not create or lengthen the over-limit segment.
  const view = free(400, 400)
  const layout = newLayout()
  const m = place(layout, "lube", chemRow(F, { recipe: "lubricant", chemPlants: 1 }), 330, 20)
  const port = m.def.ports.find((p) => p.kind === "pipe-in")!
  const out = portOutside(m, port)
  const steps: RouteStep[] = []
  for (let i = 0; i < 325; i++) steps.push({ kind: "pipe", x: out.x, y: out.y + i, dir: 2 })
  pipeRouteForGrowth(layout, "oil", "heavy-oil", steps, { module: m.id, port: port.id }, { module: "other", port: "in" })
  const before = fluidSegments(layout, "heavy-oil").oil[0]
  ok(before > 320, `the built line already sits past the extent (${before})`)
  const g = planGrowth(layout, view, F, POLICY, TIER, m.id, 1)
  ok(g.ok, `the growth does not lengthen the over-limit segment: ${g.reason}`)
  eq(fluidSegments(g.layout, "heavy-oil").oil[0], before, "the segment is not lengthened")
})

test("pre-soak review #6: the growing module's own fluid route does not veto its growth", () => {
  // A route of the module's own stands at the spot the grown manifold's new rim reaches. The growth owns that route
  // (it starts at the module's output port), so it cannot veto the growth; a foreign route at the same spot still does.
  const own = growthRimCase(true)
  ok(own.ok, `own route ignored: ${own.reason}`)
  const foreign = growthRimCase(false)
  ok(!foreign.ok && foreign.reason?.startsWith("rim-fluid") === true, `a foreign route still refuses: ${foreign.reason}`)
})

function growthRimCase(own: boolean): { ok: boolean; reason?: string } {
  const view = free(120, 120)
  const layout = newLayout()
  const m = place(layout, "lube", chemRow(F, { recipe: "lubricant", chemPlants: 1 }), 30, 20)
  const outPort = m.def.ports.find((p) => p.kind === "pipe-out")!
  // One unit adds three columns; its east rim is just beyond the grown footprint.
  const rimX = m.rect.x + m.rect.w + 3
  const row = m.rect.y + 8
  pipeRouteForGrowth(layout, "around", "lubricant", [{ kind: "pipe", x: rimX, y: row, dir: 2 }],
    { module: own ? m.id : "foreign", port: outPort.id }, { module: "sink", port: "in" })
  return tryExpand(layout, view, F, POLICY, m.id, 1)
}

function pipeRouteForGrowth(layout: LayoutState, id: string, fluid: string, steps: RouteStep[], from: PortRef, to: PortRef): void {
  commitRoute(layout, {
    id: routeId(id), conn: connectionId(id), item: fluid, from, to, external: true, steps, spans: [],
    tiles: steps.map((s) => tkey(s.x, s.y)), belt: "", underground: "", splitter: "",
    length: steps.length, undergrounds: 0, cost: steps.length, ripped: 0, fixed: true,
    fluid: { name: fluid, pipe: "pipe", underground: "pipe-to-ground", pump: "pump", extent: 320, maxUnderground: 10 },
  })
}

/** B406: a two-ended tunnel along `axis` through (x, y), its ends `reach` tiles to either side. */
function tunnelRoute(layout: LayoutState, id: string, pipe: boolean, axis: number, x: number, y: number, reach: number): void {
  const dir = axis === 1 ? 1 : 2
  const a = { x: x - DX[dir] * reach, y: y - DY[dir] * reach }
  const b = { x: x + DX[dir] * reach, y: y + DY[dir] * reach }
  pipeRouteForGrowth(layout, id, "crude-oil", [{ kind: pipe ? "pipe-ug-in" : "ug-in", ...a, dir }, { kind: pipe ? "pipe-ug-out" : "ug-out", ...b, dir }], { module: "field", port: "out" }, { module: "far", port: "in" })
}

const cutProblems = (l: LayoutState): string[] => checkLayout(l, free(200, 200), () => 10).problems.filter((p) => p.includes("tunnel is cut"))

test("B406: a module is not placed where its own pipe-to-ground would cut a route's tunnel", () => {
  // rx10 seed 7587711: a sulfuric acid plant stood over the crude trunk's tunnel; its own pair took both ends over.
  const view = free(200, 200)
  const def = chemRow(F, { recipe: "sulfuric-acid", chemPlants: 1 })
  const req = { id: "acid", def, targets: {}, center: { x: 100, y: 100 }, region: { x: 0, y: 0, w: 200, h: 200 } }
  const at = (l: LayoutState): PlacedModule => {
    const p = placeNow(req, l, view, POLICY).result
    ok(p !== undefined, "placed")
    return p!
  }
  const first = at(newLayout())
  const end = moduleTunnelEnds(first.def).find((e) => e.pipe)!
  ok(end !== undefined, "the plant has a pipe-to-ground of its own")
  const x = first.origin.x + end.x
  const y = first.origin.y + end.y
  for (const [pipe, axis, cut] of [[true, end.axis, true], [true, 1 - end.axis, false], [false, end.axis, false]] as [boolean, number, boolean][]) {
    const l = newLayout()
    tunnelRoute(l, "crude", pipe, axis, x, y, 14)
    const there = newLayout()
    tunnelRoute(there, "crude", pipe, axis, x, y, 14)
    commitModule(there, first, F, 2)
    // Another end of the plant may lie on the crossing tunnel's line: only the aligned pipe tunnel must be flagged here.
    if (cut || moduleTunnelEnds(first.def).every((e) => e.pipe !== pipe || e.axis !== axis)) eq(cutProblems(there).length > 0, cut, `standing there, pipe ${pipe} axis ${axis}: ${cutProblems(there).join("; ")}`)
    commitModule(l, at(l), F, 2)
    eq(cutProblems(l).length, 0, `placed clear of it, pipe ${pipe} axis ${axis}: ${cutProblems(l).join("; ")}`)
  }
})

test("B406: a growth does not put a pipe-to-ground into a kept route's tunnel, and names the route to move", () => {
  const view = free(200, 200)
  const def = chemRow(F, { recipe: "sulfur", chemPlants: 1 })
  const probe = newLayout()
  place(probe, "sulfur", def, 80, 80)
  // The new unit's pair lands on a column the smaller row already covers, without an underground there before.
  const old: Record<number, boolean> = {}
  for (const e of moduleTunnelEnds(def)) old[tkey(80 + e.x, 80 + e.y)] = true
  ok(tryExpand(probe, view, F, POLICY, "sulfur", 1).ok, "grows on free ground")
  const m = findModule(probe, "sulfur")!
  const added: TunnelEnd = moduleTunnelEnds(m.def).find((e) => e.pipe && !old[tkey(m.origin.x + e.x, m.origin.y + e.y)])!
  ok(added !== undefined, "the new unit brings a pipe-to-ground")
  const layout = newLayout()
  const s = place(layout, "sulfur", def, 80, 80)
  tunnelRoute(layout, "crude", true, added.axis, m.origin.x + added.x, m.origin.y + added.y, 14)
  const r = tryExpand(layout, view, F, POLICY, "sulfur", 1)
  ok(!r.ok && r.reason?.startsWith("tunnel-cut") === true, `refused: ${r.reason}`)
  eq(growthRouteBlockers(layout, s, 1, "auto", F).crude, true, "the crude route is one the growth must move")
})

test("legacy engine cells and chem rows regain growth only when their stored geometry matches", () => {
  const layout = newLayout()
  const view = free(600, 200)
  const engine = engineCell(F, { count: 2, headFed: false, pole: "medium-electric-pole", buffer: "iron-chest" })
  const chem = chemRow(F, { recipe: "plastic-bar", chemPlants: 1, headFed: false, belt: "fast-transport-belt", inserter: "fast-inserter" })
  const oldEngine = { ...engine, params: { count: 2, machine: "assembling-machine-2", belt: "transport-belt", inserter: "inserter", buffer: "iron-chest" } }
  const oldChem = { ...chem, params: { recipe: "plastic-bar", chemPlants: 1 } }
  oldEngine.expand = undefined
  oldChem.expand = undefined
  const legacy = place(layout, "engine", oldEngine, 20, 20)
  const transform = { rot: 1, mirror: false }
  const origin = { x: 40, y: 50 }
  const rotatedDef = transformModule(oldChem, transform)
  commitModule(layout, { id: moduleId("chem"), canonical: oldChem, def: rotatedDef, transform, origin,
    rect: { ...origin, ...rotatedDef.footprint }, fixed: true }, F, 2)
  const badPort = { ...oldChem, ports: oldChem.ports.map((p) => p.kind === "pipe-in" ? { ...p, item: "water" } : p) }
  const badRecipe = { ...oldEngine, entities: oldEngine.entities.map((e) => e.recipe === "pipe" ? { ...e, recipe: "iron-gear-wheel" } : e) }
  place(layout, "mismatched-port", badPort, 20, 90)
  place(layout, "mismatched-recipe", badRecipe, 20, 120)
  eq(maxExpandable(layout, view, F, POLICY, legacy.id), 0, "stored engine has no growth metadata")
  const before = layoutRevision(layout)
  const adopted = adoptLegacyCellGrowth(layout, F)
  eq(adopted.join(","), "engine,chem", "the matching definitions regain growth in placement order")
  const keptChem = findModule(layout, "chem")!
  eq(legacy.canonical.entities, oldEngine.entities, "engine entities are preserved")
  eq(legacy.canonical.ports, oldEngine.ports, "engine ports are preserved")
  eq(keptChem.def.entities, rotatedDef.entities, "rotated entities are preserved")
  eq(keptChem.def.ports, rotatedDef.ports, "rotated ports are preserved")
  eq(legacy.canonical.params?.pole, "medium-electric-pole", "recover the old pole type")
  eq(keptChem.canonical.params?.belt, "fast-transport-belt", "recover the old belt tier")
  eq(keptChem.canonical.params?.headFed, 0, "the stored layout stays tail-fed")
  for (const m of [legacy, keptChem]) {
    const strip = growthUnitRects(m, 1)[0]
    eq(layout.soft?.[tkey(strip.x, strip.y)], m.id, "first growth strip is claimed")
    eq(layout.softUnit?.[tkey(strip.x, strip.y)], 0, "the claim carries its unit")
    ok(planGrowth(layout, view, F, POLICY, TIER, m.id, 1).ok, "legacy module now grows")
  }
  eq(findModule(layout, "mismatched-port")!.canonical, badPort, "a mismatched port prevents adoption")
  eq(findModule(layout, "mismatched-recipe")!.canonical, badRecipe, "a mismatched machine recipe prevents adoption")
  eq(layoutRevision(layout), before + 1, "in-flight plans are invalidated once")
  adoptLegacyCellGrowth(layout, F)
  eq(layoutRevision(layout), before + 1, "compatibility is idempotent")
  eq(checkLayoutIndexes(layout).problems.length, 0, "layout indexes are intact")
})

test("review2 lossless growth diff produces the adopted manifold at distant coordinates", () => {
  const layout = newLayout()
  const m = place(layout, "lube", chemRow(F, { recipe: "lubricant", chemPlants: 1 }), 100000, 20)
  const g = planGrowth(layout, free(100100, 80), F, POLICY, TIER, m.id, 1)
  ok(g.ok, g.reason ?? "growth succeeds")
  const modules = { modules: [m.id], routes: [], poles: [] }
  const key = (e: EntitySpec): string => string.format("%s:%.17g:%.17g:%d:%s", e.name, e.x, e.y, e.dir, e.ioType ?? "")
  const actual: Record<string, boolean> = {}
  for (const e of partEntities(layout, modules)) actual[key(e)] = true
  for (const e of g.remove) delete actual[key(e)]
  for (const e of g.add) actual[key(e)] = true
  const expected = partEntities(g.layout, modules).map((e) => key(e)).sort()
  const missing = expected.filter((k) => !actual[k])
  eq(missing.join(","), "", "every adopted entity has a build piece")
  eq(Object.keys(actual).sort().join(","), expected.join(","), "no stale pieces")
})

test("review2 growth accepts 319 columns even with 321 pipes", () => {
  const layout = newLayout()
  const m = place(layout, "lube", chemRow(F, { recipe: "lubricant", chemPlants: 1 }), 330, 20)
  const port = m.def.ports.find((p) => p.kind === "pipe-in")!
  const out = portOutside(m, port)
  pipeLineForGrowth(layout, "oil", "heavy-oil", out.x - 310, out.y, 311, { module: m.id, port: port.id })
  const g = planGrowth(layout, free(420, 80), F, POLICY, TIER, m.id, 1)
  ok(g.ok, g.reason ?? "the width fits the extent")
  eq(g.rerouted.length, 0, "the feed stays")
})

test("review2 growth checks facing underground and pump connections on its rim", () => {
  const cases: { step: RouteStep; touches: boolean }[] = [
    { step: { kind: "pipe-ug-out", x: 335, y: 29, dir: 0 }, touches: true },
    { step: { kind: "pipe-ug-out", x: 335, y: 29, dir: 2 }, touches: false },
    { step: { kind: "pump", x: 335, y: 30, dir: 0 }, touches: true },
    { step: { kind: "pump", x: 335, y: 29, dir: 2 }, touches: true },
    { step: { kind: "pump", x: 335, y: 29, dir: 1 }, touches: false },
  ]
  for (const { step, touches } of cases) {
    const layout = newLayout()
    const m = place(layout, "lube", chemRow(F, { recipe: "lubricant", chemPlants: 1 }), 330, 20)
    pipeLineForGrowth(layout, "water", "water", 335, 29, 0, { module: "other", port: "in" }, [step])
    const g = planGrowth(layout, free(420, 80), F, POLICY, TIER, m.id, 1)
    eq(g.ok, !touches, g.reason ?? `${step.kind} dir ${step.dir} opens onto the heavy-oil rim`)
    if (!g.ok) eq(g.add.length, 0, "refusal queues no pieces")
  }
})

test("review2 growth detects a live unindexed fluid connection on its rim", () => {
  const layout = newLayout()
  const m = place(layout, "lube", chemRow(F, { recipe: "lubricant", chemPlants: 1 }), 330, 20)
  const view: TerrainView & { untrackedFluidAt(x: number, y: number, dir: number): boolean } = {
    ...free(420, 80),
    block: (x: number, y: number) => x === 335 && y === 29 ? OWN : FREE,
    untrackedFluidAt: (x: number, y: number, dir: number) => x === 335 && y === 29 && dir === 0,
  }
  const g = planGrowth(layout, view, F, POLICY, TIER, m.id, 1)
  eq(g.ok, false, "the new heavy-oil rim touches live unindexed plumbing")
  eq(g.add.length + g.remove.length, 0, "refusal queues no work")
})

test("review2 a terminal pump keeps the upstream feed separate from the grown rim", () => {
  const layout = newLayout()
  const m = place(layout, "lube", chemRow(F, { recipe: "lubricant", chemPlants: 1 }), 330, 20)
  const port = m.def.ports.find((p) => p.kind === "pipe-in")!
  const out = portOutside(m, port)
  pipeLineForGrowth(layout, "oil", "heavy-oil", out.x - 310, out.y, 309, { module: m.id, port: port.id },
    [{ kind: "pump", x: out.x - 1, y: out.y, dir: 1 }])
  pipeLineForGrowth(layout, "rim", "heavy-oil", 335, 29, 4, { module: "other", port: "in" })
  const g = planGrowth(layout, free(420, 80), F, POLICY, TIER, m.id, 1)
  ok(g.ok, g.reason ?? "the pump isolates the two segments")
  eq(fluidSegments(g.layout, "heavy-oil").oil[0], 309, "no destination pipes belong to the upstream segment")
  eq(g.rerouted.length, 0, "keep both lines")
})

test("review2 saved plan adoption restores legacy growth after the current layout has been checked", () => {
  const current = newLayout()
  eq(adoptLegacyCellGrowth(current, F).length, 0, "first design runs before the saved chem plan completes")
  const candidate = newLayout()
  const def = chemRow(F, { recipe: "plastic-bar", chemPlants: 1, headFed: false })
  def.expand = undefined
  const m = place(candidate, "legacy", def, 30, 30)
  const input = { layout: candidate, sourceRevision: layoutRevision(current), baseModules: {}, baseRoutes: {}, facts: F }
  const prepared = preparePlanDelta(input, current)
  ok(prepared.status === "ready", "the saved plan can adopt")
  if (prepared.status !== "ready") return
  const adopted = findModule(prepared.delta.layout, m.id)!
  ok(adopted.canonical.expand !== undefined, "growth is restored at adoption")
  eq(adopted.def.entities, def.entities, "the saved geometry is kept")
  const strip = growthUnitRects(adopted, 1)[0]
  eq(prepared.delta.layout.soft?.[tkey(strip.x, strip.y)], m.id, "growth reserve restored")
  eq(prepared.delta.candidateRevision, layoutRevision(candidate) + 1, "recovery advances the candidate revision")
})

test("confirmUnits: repeated checks reuse growth geometry per module origin and transform, and follow a layout revision", () => {
  const view = free(120, 80)
  const l = newLayout()
  const def = smelterColumn(F, { recipe: "iron-plate", furnaces: 4, headFed: false })
  const a = place(l, "a", def, 20, 20)
  const b = place(l, "b", def, 70, 20)
  const units = (m: typeof a): number => confirmUnits(l, view, F, POLICY, m, groundUnits(l, view, F, POLICY, m))
  const fa = units(a)
  ok(fa >= 1, `first module can grow: ${fa}`)
  const fb = units(b)
  eq(fb, fa, "second module of the same canonical def gets the same room")
  eq(units(a), fa, "cached geometry returns the same room")
  // A layout mutation advances the revision and clears the cache; the answer is unchanged.
  place(l, "c", smelterColumn(F, { recipe: "iron-plate", furnaces: 4, headFed: false }), 20, 55)
  eq(units(a), fa, "after a layout revision bump the room is unchanged")
})

run("grow")
