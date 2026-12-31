import { LuaEntity } from "factorio:runtime"
import { clearConfigOverrides, setConfigOverride } from "../config"
import { moduleId, connectionId, routeId } from "../shared/ids"
import type { JobId } from "../shared/ids"
import { createFaction, destroyFaction } from "../jobs/faction"
import { FactionState } from "../jobs/types"
import { generatedModule } from "../modules/library"
import { prototypeFacts } from "../modules/prototype-facts"
import { EAST, ModuleDef } from "../modules/types"
import { allParts, factoryReserveTiles, partEntities } from "../planner/build-list"
import { beltTiers } from "../planner/capacity"
import { abandonParts, applyDiff, checkBuild, cloggedBelts, ghostBlockerKind, ghostKey, hardGhostFailure, mergeBranchOutlet, mergeTrunkSide, routeCheck, specKey, staleUnderRoutes, tuneMergeSplitters, tuneTapSplitters } from "../planner/conflicts"
import { boxTiles, FOREIGN, FREE, keyX, keyY, OWN, TerrainView, tkey, TREE, Vec } from "../planner/grid"
import { commitModule, findModule, growthUnitRects, layoutMargins, LayoutState, newLayout, PlacedModule, bumpLayout, layoutRevision } from "../planner/layout"
import { addEdge, addNode, newGraph } from "../planner/logical"
import { newRoutingJob, runJob } from "../planner/plan"
import { selectPolicy } from "../planner/policy"
import { planReroute } from "../planner/reroute"
import { claimView, obstaclesUnder, stampParts, strayUnder } from "../planner/runtime"
import { newTerrain, requestArea, stepTerrain, terrainView } from "../planner/terrain"
import { startBootstrap } from "../strategy/bootstrap"
import { sealedConsumers } from "../strategy/fuel"
import { foreignEntitiesOn } from "../world/claims"
import { leaveVehicle } from "../character/drive"
import { supplyStock, takeable } from "../jobs/supply"
import { claimOreField } from "../world/claims"
import { at, createLab, Lab } from "./lab"
import { followRoute } from "./route-lab"
import { onPlannerTick, SLOW_PLAN_TICKS, pickUpLast, getPlannerEntry, removePlan, startBuild, startPlan, stepBuild, tappedBelts } from "../planner/runtime"
import { FactoryGoal } from "../strategy/factory-state"
import { reroute } from "../strategy/goal-build"
import { updateGrowing, upgradeUnfinished } from "../strategy/goal-grow"
import { growNode, resumeGrowthNow } from "../strategy/remedies"
import { growNow, startFactory } from "../strategy/factory"
import { getConfig } from "../config"
import { openJobStocked } from "../strategy/upgrade-wait"
import { goalId } from "../shared/ids"
import { addClearJob, addPlaceJob, addStockpile, addUpgradeJob, clearJobFor } from "../jobs/faction"
import { failJob, getJob } from "../jobs/board"
import { SWITCH_JOB_PRIORITY } from "../jobs/held"
import { POWER_JOB_PRIORITY } from "../strategy/goal-holds"
import * as CS from "../strategy/constraints"
import { exploreStep } from "../strategy/explore"
import { recountBuilt } from "../strategy/give-up"

// M5a.2: factions sharing ground. A faction never plans on another faction's claim (its reserved tiles) or ghosts; a
// route blocked by something the faction doesn't own is rerouted (old pieces picked up); a module whose ground was
// taken is given up (its built entities deconstructed, its parts dropped from the layout).

const FOREIGN_FORCE = "player"

let seq = 0
function faction(lab: Lab, tag: string, dx: number, dy: number, paused = true): FactionState {
  const f = createFaction(`conf-${tag}-${++seq}`, { position: at(lab, dx, dy), crew: 1, starterItems: {} })
  startBootstrap(f, at(lab, dx, dy))
  f.paused = paused
  return f
}

function scan(lab: Lab, id: string, force: string) {
  const t = newTerrain(id, lab.surface.name, force)
  const r = lab.radius
  requestArea(t, { x: math.floor(lab.origin.x) - r, y: math.floor(lab.origin.y) - r, w: 2 * r, h: 2 * r })
  while (stepTerrain(t, 100) > 0) {
    // synchronous scan for the test
  }
  return t
}

function place(layout: LayoutState, id: string, gen: Parameters<typeof generatedModule>[0], params: Record<string, unknown>, origin: Vec): PlacedModule {
  const def = generatedModule(gen, params)
  const m: PlacedModule = { id: moduleId(id), canonical: def, def, transform: { rot: 0, mirror: false }, origin, rect: { x: origin.x, y: origin.y, w: def.footprint.w, h: def.footprint.h }, fixed: true }
  commitModule(layout, m, prototypeFacts, 2)
  return m
}

/** A built module making steel, so that steel furnaces have a source (B615). */
function addSteelSource(graph: { nodes: Record<string, unknown>; nodeOrder: string[] }): void {
  graph.nodes["steel-source"] = { id: "steel-source", role: "steel-plate>test", kind: "module", item: "steel-plate", lifecycle: "built", capacity: { inputs: [], outputs: [{ item: "steel-plate", perSecond: 1 }] }, planned: { inputs: [], outputs: [] } }
  graph.nodeOrder.push("steel-source")
}

/** P87: an upgrade starts once its parts are in stock: a chest with 20 steel furnaces. */
function stockSteel(lab: Lab, a: Parameters<typeof addStockpile>[0]): LuaEntity {
  const chest = lab.surface.create_entity({ name: "iron-chest", position: at(lab, 0.5, 20.5), force: a.force })!
  chest.insert({ name: "steel-furnace", count: 20 })
  addStockpile(a, chest)
  return chest
}

function revive(ghosts: LuaEntity[]): number {
  let n = 0
  for (const g of ghosts) {
    if (!g.valid) continue
    const [, e] = g.revive({ raise_revive: true })
    if (e !== undefined) n++
  }
  return n
}

/** A mining outpost and a smelter column 60 tiles apart, joined by an ore route; modules built, the route as ghosts. */
function smeltingLab(lab: Lab, force: string, headFed = true): { layout: LayoutState; ghosts: LuaEntity[] } {
  const s = lab.surface
  const ox = math.floor(lab.origin.x)
  const oy = math.floor(lab.origin.y)
  for (let x = -20; x < 0; x++) for (let y = 30; y < 50; y++) s.create_entity({ name: "iron-ore", position: at(lab, x + 0.5, y + 0.5), amount: 100000 })
  const t = scan(lab, `conf-${++seq}`, force)
  const layout = newLayout()
  place(layout, "smelt", "smelter-column", { recipe: "iron-plate", furnaces: 4, headFed: headFed ? 1 : 0 }, { x: ox - 5, y: oy - 30 })
  place(layout, "mine", "mining-outpost", { resource: "iron-ore", rows: 4, sides: 2 }, { x: ox - 15, y: oy + 30 })
  const job = runJob(newRoutingJob({ modules: [], connections: [{ id: connectionId("ore"), from: { module: moduleId("mine"), port: "out" }, to: { module: moduleId("smelt"), port: "in-ore" } }], center: { x: ox, y: oy }, region: { x: ox - 64, y: oy - 64, w: 128, h: 128 } }, beltTiers(prototypeFacts)[0], layout), terrainView(t), prototypeFacts, selectPolicy("early-compact", {}))
  assert(job.phase === "done", "ore routed")
  const mods = stampParts(s, force, job.layout, { modules: [moduleId("smelt"), moduleId("mine")], routes: [], poles: [] }, false)
  assert(mods.failed.length === 0, mods.failed.join("; "))
  const route = stampParts(s, force, job.layout, { modules: [], routes: [routeId("route:ore")], poles: [] }, true)
  assert(route.failed.length === 0, route.failed.join("; "))
  return { layout: job.layout, ghosts: route.entities }
}

describe("faction conflicts", () => {
  // Leftover factions keep planning (and slow every later test in the shard).
  after_all(() => {
    for (const name of [...storage.factionOrder]) destroyFaction(name)
  })
  before_each(() => {
    for (const name of [...storage.factionOrder]) destroyFaction(name)
    clearConfigOverrides()
    // These scenes hand the brain a one-chest depot; B232's free-room target would plan more chests in a treeless lab.
    setConfigOverride("depotFreeStacks", 0)
    setConfigOverride("depotFreePerUsed", 0)
  })

  test("B173: a route piece already standing as planned is reused by the stamp; one facing another way still fails", () => {
    // m7-benchLayers15 g216: the route into n325's fuel port ended on the port's receive belt, already built facing the
    // same way. The engine refuses a belt ghost on its live twin, so that one ghost failed every round.
    const lab = createLab(64)
    const force = `b173-${++seq}`
    game.create_force(force)
    const s = lab.surface
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    for (let x = -20; x < 0; x++) for (let y = 30; y < 50; y++) s.create_entity({ name: "iron-ore", position: at(lab, x + 0.5, y + 0.5), amount: 100000 })
    const t = scan(lab, `conf-${++seq}`, force)
    const layout = newLayout()
    place(layout, "smelt", "smelter-column", { recipe: "iron-plate", furnaces: 4 }, { x: ox - 5, y: oy - 30 })
    place(layout, "mine", "mining-outpost", { resource: "iron-ore", rows: 4, sides: 2 }, { x: ox - 15, y: oy + 30 })
    const job = runJob(newRoutingJob({ modules: [], connections: [{ id: connectionId("ore"), from: { module: moduleId("mine"), port: "out" }, to: { module: moduleId("smelt"), port: "in-ore" } }], center: { x: ox, y: oy }, region: { x: ox - 64, y: oy - 64, w: 128, h: 128 } }, beltTiers(prototypeFacts)[0], layout), terrainView(t), prototypeFacts, selectPolicy("early-compact", {}))
    assert(job.phase === "done", "ore routed")
    assert(stampParts(s, force, job.layout, { modules: [moduleId("smelt"), moduleId("mine")], routes: [], poles: [] }, false).failed.length === 0, "modules built")
    const parts = { modules: [], routes: [routeId("route:ore")], poles: [] }
    const belts = partEntities(job.layout, parts).filter((e) => e.name === "transport-belt")
    const last = belts[belts.length - 1]
    const twin = s.create_entity({ name: last.name, position: { x: last.x, y: last.y }, direction: last.dir, force })!
    const r = stampParts(s, force, job.layout, parts, true)
    assert(r.failed.length === 0, `stamp failed: ${r.failed.join("; ")}`)
    assert(twin.valid, "the live belt stays")
    assert(s.find_entities_filtered({ name: "entity-ghost", position: { x: last.x, y: last.y } }).length === 0, "no ghost on the live belt")
    assert(r.entities.length === partEntities(job.layout, parts).length - 1, `ghosts for every other piece (${r.entities.length})`)
    // A belt facing another way is not the planned piece: it still fails (the reconciler picks it up, B52).
    for (const g of r.entities) if (g.valid) g.destroy()
    twin.direction = (last.dir + 4) % 16
    assert(stampParts(s, force, job.layout, parts, true).failed.length === 1, "a turned belt is not reused")
  })

  test("another faction's claimed tiles and ghosts are foreign to a faction's planner", () => {
    const lab = createLab(32)
    const a = faction(lab, "a", -20, 0)
    const b = faction(lab, "b", 20, 0)
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    b.brain!.reserved[tkey(ox + 5, oy + 5)] = true
    lab.surface.create_entity({ name: "entity-ghost", inner_name: "wooden-chest", position: at(lab, -5.5, -5.5), force: b.force })
    const t = scan(lab, `conf-claims-${seq}`, a.force)
    const view = claimView(a.name, lab.surface.name, terrainView(t))
    assert(view.block(ox + 5, oy + 5) === FOREIGN, `claimed tile is ${view.block(ox + 5, oy + 5)}`)
    assert(view.block(ox - 6, oy - 6) === FOREIGN, `tile under b's ghost is ${view.block(ox - 6, oy - 6)}`)
    assert(view.block(ox + 6, oy + 6) !== FOREIGN, "an unclaimed tile is not foreign")
    // b's own view: its claim is its own (not foreign).
    const tb = scan(lab, `conf-claims-b-${seq}`, b.force)
    assert(claimView(b.name, lab.surface.name, terrainView(tb)).block(ox + 5, oy + 5) !== FOREIGN, "own claim")
  })

  test("bootstrap sites stay off another faction's claimed tiles", () => {
    const lab = createLab(40)
    for (let x = 6; x < 22; x++) for (let y = -8; y < 0; y++) lab.surface.create_entity({ name: "coal", position: at(lab, x + 0.5, y + 0.5), amount: 20000 })
    setConfigOverride("scanRadius", 40)
    setConfigOverride("bootstrapSites", "coal=2")
    setConfigOverride("firstElectricityItems", "")
    // b claims the near half of the coal patch (as a plan of its own would); a's pair must go on the far half.
    const b = faction(lab, "claim", -30, 30)
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    for (let x = 6; x < 14; x++) for (let y = -8; y < 0; y++) b.brain!.reserved[tkey(ox + x, oy + y)] = true
    const a = faction(lab, "pair", 0, 8, false)
    async(3600)
    on_tick(() => {
      let site
      for (const s of a.brain!.sites) if (s.kind === "pair") site = s
      if (site === undefined) return
      // Footprints (a 2×2 drill around its position) never on b's claim; the site's 1-tile margin may touch it.
      for (const p of site.parts) {
        for (let x = math.floor(p.position.x - 1); x < p.position.x + 1; x++) {
          for (let y = math.floor(p.position.y - 1); y < p.position.y + 1; y++) assert(!b.brain!.reserved[tkey(x, y)], `a's ${p.entity} at ${p.position.x - ox},${p.position.y - oy} is on b's claimed tile ${x - ox},${y - oy}`)
        }
      }
      done()
      return false
    })
  })

  test("factions never share an ore field: another faction's field is off limits for bootstrap sites and the planner (D46)", () => {
    const lab = createLab(48)
    // Field A: near the hub, two clumps 2 tiles apart (one field). Field B: 14 tiles farther (a separate field).
    for (let x = 6; x < 12; x++) for (let y = -8; y < 0; y++) lab.surface.create_entity({ name: "coal", position: at(lab, x + 0.5, y + 0.5), amount: 20000 })
    for (let x = 13; x < 16; x++) for (let y = -8; y < 0; y++) lab.surface.create_entity({ name: "coal", position: at(lab, x + 0.5, y + 0.5), amount: 20000 })
    for (let x = 30; x < 38; x++) for (let y = -8; y < 0; y++) lab.surface.create_entity({ name: "coal", position: at(lab, x + 0.5, y + 0.5), amount: 20000 })
    setConfigOverride("scanRadius", 48)
    setConfigOverride("bootstrapSites", "coal=2")
    setConfigOverride("firstElectricityItems", "")
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    const b = faction(lab, "field", -30, 30)
    b.brain!.oreFields = {}
    const n = claimOreField(lab.surface, b.brain!.oreFields, "coal", ox + 6, oy - 8)
    assert(n === 6 * 8 + 3 * 8, `the claim covers the whole field A (both clumps): ${n} tiles`)
    assert(!b.brain!.oreFields[tkey(ox + 30, oy - 8)], "field B is not claimed")
    const a = faction(lab, "far", 0, 8, false)
    const t = scan(lab, `conf-field-${seq}`, a.force)
    const view = claimView(a.name, lab.surface.name, terrainView(t))
    assert(view.ore(ox + 7, oy - 4) === "claimed:coal", `a sees b's field as claimed ore: ${view.ore(ox + 7, oy - 4)}`)
    assert(view.ore(ox + 31, oy - 4) === "coal", "field B is coal to a")
    async(3600)
    on_tick(() => {
      let site
      for (const s of a.brain!.sites) if (s.kind === "pair") site = s
      if (site === undefined) return
      for (const p of site.parts) assert(p.position.x - ox >= 29, `a's ${p.entity} at ${p.position.x - ox},${p.position.y - oy} is on b's field`)
      assert(a.brain!.oreFields !== undefined && a.brain!.oreFields[tkey(ox + 30, oy - 8)], "a claimed field B")
      done()
      return false
    })
  })

  test("a route blocked by another force's building is rerouted around it; old pieces it doesn't reuse are picked up", () => {
    const lab = createLab(64)
    const a = faction(lab, "route", 30, 0)
    const s = lab.surface
    const { layout, ghosts } = smeltingLab(lab, a.force)
    // The crew built the first half of the route; another force builds on the second half (removing a's ghost there).
    const half = math.floor(ghosts.length / 2)
    revive(ghosts.slice(0, half))
    const target = ghosts[half + 3]
    const bx = target.position.x
    const by = target.position.y
    const blocker = s.create_entity({ name: "wooden-chest", position: { x: bx, y: by }, force: FOREIGN_FORCE })!
    assert(blocker !== undefined, "blocker placed")
    const check = checkBuild(s, a.force, layout, allParts(layout))
    log(`[conflict] route check: ${serpent.line(check.conflicts)}, ${check.missing.length} missing`)
    assert(check.conflicts.length === 1 && check.conflicts[0].kind === "route" && check.conflicts[0].id === "route:ore", `conflict ${serpent.line(check.conflicts)}`)
    const t = scan(lab, `conf-route-${seq}`, a.force)
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    const plan = planReroute(layout, claimView(a.name, s.name, terrainView(t)), prototypeFacts, selectPolicy("early-compact", {}), beltTiers(prototypeFacts)[0], [routeId("route:ore")], { x: ox - 64, y: oy - 64, w: 128, h: 128 })
    assert(plan.ok, `reroute: ${plan.reason}`)
    const route = plan.layout.routes["route:ore"]
    for (const k of route.tiles) assert(!(keyX(k) === math.floor(bx) && keyY(k) === math.floor(by)), "the new route avoids the blocker")
    const d = applyDiff(s, a, plan.remove, [], {})
    log(`[conflict] reroute: ${plan.remove.length} to remove (${d.clearJobs.length} built: clear jobs), ${plan.add.length} to add; own ghosts left ${s.find_entities_filtered({ type: "entity-ghost", force: a.force }).length}`)
    log(`[conflict] remove ${serpent.line(plan.remove.slice(0, 3))} add ${serpent.line(plan.add.slice(0, 3))}`)
    // The crew's clear jobs pick up the built pieces; the new ghosts are built after them.
    for (const id of d.clearJobs) {
      const target = (a.board.jobs[id].payload as { target?: LuaEntity }).target
      assert(target !== undefined && target.valid && target.force.name === a.force, "clear job targets an own built piece")
      target!.destroy()
    }
    const d2 = applyDiff(s, a, [], plan.add, {})
    assert(d2.failed.length === 0, `new ghosts: ${d2.failed.join("; ")}`)
    // Leftover ghosts of the old route that the new one reuses are still there: build everything.
    revive(s.find_entities_filtered({ type: "entity-ghost", force: a.force }))
    const broken = followRoute(s, plan.layout, route)
    assert(broken === undefined, `rerouted belt connects the outpost to the column: ${broken}`)
    assert(checkBuild(s, a.force, plan.layout, allParts(plan.layout)).conflicts.length === 0, "no conflict left")
    // Nothing of the old route is left over: every own belt is part of the new route.
    const want: Record<string, boolean> = {}
    for (const e of partEntities(plan.layout, { modules: [], routes: [routeId("route:ore")], poles: [] })) want[string.format("%g,%g", e.x, e.y)] = true
    let stray = 0
    for (const e of plan.remove) {
      if (want[string.format("%g,%g", e.x, e.y)]) continue
      if (s.find_entities_filtered({ name: e.name, position: { x: e.x, y: e.y }, force: a.force, limit: 1 })[0] !== undefined) stray++
      if (s.find_entities_filtered({ ghost_name: e.name, position: { x: e.x, y: e.y }, force: a.force, limit: 1 })[0] !== undefined) stray++
    }
    assert(stray === 0, `${stray} old route pieces left`)
  })

  test("B328: a reroute before the plan's first stamp keeps the clear phase, and the runtime then stamps its modules", () => {
    // b327r seed 44444 g106: the stamp failed on one route belt; the B142 reroute ghosted only the new route and moved
    // to "place". The plan's two circuit blocks were never stamped yet read as built, and blue science stayed at 0.
    const lab = createLab(64)
    const a = faction(lab, "b328", 30, 0)
    const s = lab.surface
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    for (let x = -20; x < 0; x++) for (let y = 30; y < 50; y++) s.create_entity({ name: "iron-ore", position: at(lab, x + 0.5, y + 0.5), amount: 100000 })
    const t = scan(lab, `conf-b328-${++seq}`, a.force)
    const base = newLayout()
    place(base, "smelt", "smelter-column", { recipe: "iron-plate", furnaces: 4 }, { x: ox - 5, y: oy - 30 })
    place(base, "mine", "mining-outpost", { resource: "iron-ore", rows: 4, sides: 2 }, { x: ox - 15, y: oy + 30 })
    for (const m of base.modules) m.fixed = false
    const region = { x: ox - 64, y: oy - 64, w: 128, h: 128 }
    const job = runJob(newRoutingJob({ modules: [], connections: [{ id: connectionId("ore"), from: { module: moduleId("mine"), port: "out" }, to: { module: moduleId("smelt"), port: "in-ore" } }], center: { x: ox, y: oy }, region }, beltTiers(prototypeFacts)[0], base), terrainView(t), prototypeFacts, selectPolicy("early-compact", {}))
    assert(job.phase === "done", "ore routed")
    const tiles = job.layout.routes["route:ore"].tiles
    const bad = tiles[math.floor(tiles.length / 2)]
    const parts = { modules: [moduleId("smelt"), moduleId("mine")], routes: [routeId("route:ore")], poles: [] }
    const b = { phase: "clear", faction: a.name, clearJobs: [] as JobId[], placeJobs: [] as JobId[], failed: ["ghost route:ore: transport-belt"], parts, priority: 50 } as { phase: string; ghosts?: LuaEntity[]; clearJobs: JobId[]; failed: string[] }
    const entry = { id: `b328-${seq}`, surface: s.name, force: a.force, faction: a.name, request: { modules: [], connections: [], center: { x: ox, y: oy }, region }, job: { layout: job.layout }, build: b } as never
    const f = { layout: job.layout, graph: { nodes: {}, nodeOrder: [], edges: {}, edgeOrder: [] }, center: { x: ox, y: oy }, terrain: t.id, goals: [] } as never
    const g: FactoryGoal = { id: goalId("g-b328"), kind: "production", status: "building", nodes: [], edges: [], techs: [], attempts: 1, radius: 64, createdTick: game.tick, placed: 0, rounds: 0 }
    const ctx = { faction: a, f, force: game.forces[a.force], config: getConfig(), surface: s, tick: game.tick, entities: {} } as never
    assert(reroute(ctx, g, entry, [routeId("route:ore")], { [bad]: true }) === true, "the route is rerouted")
    assert(g.rework === undefined, "no rework of the new route alone")
    assert(b.phase === "clear" && b.ghosts === undefined, `the plan stays in its clear phase (${b.phase})`)
    const nr = (entry as { job: { layout: LayoutState } }).job.layout.routes["route:ore"]
    assert(nr.tiles.indexOf(bad) < 0, "the new route avoids the failing tile")
    for (const id of b.clearJobs) failJob(a.board, id, "test", game.tick)
    b.failed.length = 0
    stepBuild(entry)
    assert(b.failed.length === 0, `the stamp succeeds: ${b.failed.join("; ")}`)
    const furnaces = s.count_entities_filtered({ ghost_type: "furnace", force: a.force })
    const drills = s.count_entities_filtered({ ghost_type: "mining-drill", force: a.force })
    assert(furnaces === 4 && drills > 0, `the modules are stamped (${furnaces} furnace and ${drills} drill ghosts)`)
    assert(b.phase !== "clear", `the build moves on (${b.phase})`)
  })

  test("B331: the reconciler's growth of a module running flat out tries an in-place upgrade first", () => {
    // b329r seed 44444, 10-13 h: the advanced-circuit block ran flat out at its planned rate with assembling machine 1s;
    // the remedy only grew it by units (blocked by terrain) and never offered the upgrade the design tries first (D82 a).
    const lab = createLab(64)
    const a = faction(lab, "b331", 30, 0)
    const s = lab.surface
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    const t = scan(lab, `conf-b331-${++seq}`, a.force)
    const layout = newLayout()
    place(layout, "smelt", "smelter-column", { recipe: "iron-plate", furnaces: 4 }, { x: ox - 5, y: oy - 30 })
    const r = stampParts(s, a.force, layout, allParts(layout), false)
    assert(r.failed.length === 0, r.failed.join("; "))
    const force = game.forces[a.force]
    force.recipes["steel-furnace"].enabled = true
    const def = findModule(layout, moduleId("smelt"))!.canonical
    const node = { id: "smelt", role: "iron-plate>smelt", kind: "module", item: "iron-plate", lifecycle: "built", capacity: { inputs: def.rates.inputs, outputs: def.rates.outputs } } as never
    const f = { layout, graph: { nodes: { smelt: node }, nodeOrder: ["smelt"], edges: {}, edgeOrder: [] }, center: { x: ox, y: oy }, terrain: t.id, goals: [] as FactoryGoal[], nextGoal: 1, reconciler: { remedies: {} } } as never
    stockSteel(lab, a)
    addSteelSource((f as { graph: never }).graph)
    const ctx = { faction: a, f, force, config: getConfig(), surface: s, tick: game.tick, entities: {}, waiting: [] as string[] } as never
    const said: string[] = []
    const remedy = { key: "b331", kind: "grow", node: "smelt", why: "test" } as never
    const goals = (f as { goals: FactoryGoal[] }).goals
    // Codex review: a plan in progress would be discarded as stale by the layout change; the upgrade waits for it.
    goals.push({ id: goalId("g-plan"), kind: "production", status: "planning", nodes: [], edges: [], techs: [], attempts: 1, radius: 64, createdTick: game.tick, placed: 0, rounds: 0 })
    growNode(ctx, remedy, (x) => said.push(x), node, false)
    assert(goals.length === 1 && said.length === 0, `no upgrade while a plan is in progress (${said.join("; ")})`)
    goals.length = 0
    // The real `say` records the try (count 1 here); a started upgrade gives it back.
    ;(f as { reconciler: { remedies: Record<string, { count: number }> } }).reconciler.remedies.b331 = { count: 1 }
    growNode(ctx, remedy, (x) => said.push(x), node, false)
    assert((f as { reconciler: { remedies: Record<string, { count: number }> } }).reconciler.remedies.b331.count === 0, "the upgrade does not use up the growth's tries")
    assert(goals.length === 1 && goals[0].growBuild?.upgrade !== undefined, `an upgrade goal is started: ${said.join("; ")} / ${(ctx as { waiting: string[] }).waiting.join("; ")}`)
    assert(said[0].indexOf("upgrades it in place") >= 0, said[0])
    assert(goals[0].growBuild!.clearJobs.length === 4, `4 furnace swaps (${goals[0].growBuild!.clearJobs.length})`)
  })

  /** A built smelter column whose next unit stands on another built line. */
  function crossingGrowth(tag: string) {
    const lab = createLab(64)
    const a = faction(lab, tag, 40, 0)
    const f = startFactory(a)
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    const m = place(f.layout, "grow", "smelter-column", { recipe: "iron-plate", furnaces: 4, headFed: 1 }, { x: ox - 5, y: oy - 12 })
    const strip = growthUnitRects(m, 1)[0]
    const producer = moduleId("producer")
    const consumer = moduleId("consumer")
    for (const id of [producer, consumer]) {
      const output = id === producer
      const def: ModuleDef = {
        id, source: "generated", footprint: { w: 1, h: 1 }, recipes: [], machines: [], rates: { inputs: [], outputs: [] },
        entities: [{ name: "transport-belt", x: 0.5, y: 0.5, dir: EAST }],
        ports: [{ id: "port", kind: output ? "belt-out" : "belt-in", pos: { x: 0.5, y: 0.5 }, dir: EAST, item: "iron-plate" }],
        requiresTech: [], rotatable: true, mirrorable: true,
      }
      const x = output ? strip.x - 12 : strip.x + strip.w + 12
      const origin = { x, y: strip.y }
      commitModule(f.layout, { id, def, canonical: def, origin, rect: { ...origin, w: 1, h: 1 }, transform: { rot: 0, mirror: false }, fixed: true }, prototypeFacts, 2)
    }
    const conn = connectionId("crossing")
    const rid = routeId("route:crossing")
    const region = { x: ox - 48, y: oy - 48, w: 96, h: 96 }
    const ground = terrainView(scan(lab, f.terrain, a.force))
    const job = runJob(newRoutingJob({ modules: [], connections: [{ id: conn, from: { module: producer, port: "port" }, to: { module: consumer, port: "port" } }], center: m.origin, region }, { ...beltTiers(prototypeFacts)[0], maxUnderground: 1 }, f.layout),
      { ...ground, block: (x, y) => y === strip.y ? ground.block(x, y) : FOREIGN }, prototypeFacts, selectPolicy("early-compact", {}))
    assert(job.phase === "done", "the crossing route is planned")
    const route = job.layout.routes[rid]
    route.fixed = true
    const stamp = stampParts(lab.surface, a.force, job.layout, allParts(job.layout), false)
    assert(stamp.failed.length === 0, stamp.failed.join("; "))
    assert(followRoute(lab.surface, job.layout, route) === undefined, "old route connects before growth")
    scan(lab, f.terrain, a.force)
    const capacity = m.canonical.rates
    addNode(f.graph, { id: m.id, role: "grow", kind: "module", item: "iron-plate", capacity, planned: capacity, powerW: 0, lifecycle: "built", status: "ok", createdTick: game.tick })
    addEdge(f.graph, { id: "edge", role: conn, kind: "belt", from: producer, fromPort: "port", to: consumer, toPort: "port", item: "iron-plate", plannedRate: 2, physical: [rid] })
    // P78: the module runs flat out and a built consumer of it lacks its item: this growth goes ahead whatever its size (B528).
    f.graph.nodes[m.id].measured = { states: { working: 1 }, missing: {} } as never
    addNode(f.graph, { id: moduleId("starved"), role: "starved", kind: "module", capacity, planned: capacity, powerW: 0, lifecycle: "built", status: "ok", createdTick: game.tick, measured: { states: {}, missing: { "iron-plate": 0.6 } } } as never)
    addEdge(f.graph, { id: "relief", role: connectionId("relief"), kind: "belt", from: m.id, fromPort: "out", to: moduleId("starved"), toPort: "in", item: "iron-plate", plannedRate: 1, physical: [] })
    return { lab, a, f, m, rid, job, route }
  }

  test("B648: a growth whose belts take long is planned over several ticks, from the start again on a changed layout", () => {
    const { a, f, m, route } = crossingGrowth("b648")
    // A line of this kind is never put back (P138): it is searched for anew.
    route.external = true
    const growth = { node: m.id, role: "grow", units: 1, have: 1, need: 2 }
    const had = storage.factories
    storage.factories = { [a.name]: f }
    setConfigOverride("plannerWorkPerTick", 1)
    setConfigOverride("brainIntervalTicks", 1)
    const first = growNow(a, f, growth)
    assert(first === "wait" && f.goals.length === 0, `it waits for its belts (${first}, ${f.goals.length}: ${f.waiting.join("; ")})`)
    const run = f.growRuns![m.id]!
    assert(run.now !== undefined, "a search is under way")
    const before = run.work
    onPlannerTick()
    assert(run.work > before, `the planner's tick goes on with it (${run.work})`)
    assert(growNow(a, f, growth) === "wait" && f.growRuns?.[m.id] === run && f.waiting[0].indexOf("waits for the belts") >= 0, `another growth waits: ${f.waiting.join("; ")}`)
    // B650: it holds the planner for a game-minute of work, no longer.
    const other = { ...growth, node: "other" }
    assert(growNow(a, f, other) === "wait", "its turn: another module's growth waits")
    const used = run.work
    run.work = getConfig().plannerWorkPerTick * SLOW_PLAN_TICKS
    assert(growNow(a, f, other) === false && f.waiting[0].indexOf("cannot expand") >= 0, `its turn is over: ${f.waiting.join("; ")}`)
    assert(growNow(a, f, growth) === "wait" && f.growRuns?.[m.id] === run, "it stays under way")
    run.work = used
    // Another build changed the layout: what is planned no longer fits it.
    bumpLayout(f.layout)
    const spent = run.work
    onPlannerTick()
    assert(run.work === spent, "a search on the old layout does not go on")
    resumeGrowthNow(a, f)
    assert(f.growRuns?.[m.id] === run && run.revision === layoutRevision(f.layout) && run.work > spent, "it starts again, and what it used counts on")
    let ticks = 0
    for (; ticks < 100000 && f.growRuns?.[m.id] !== undefined; ticks++) {
      onPlannerTick()
      resumeGrowthNow(a, f)
    }
    storage.factories = had
    clearConfigOverrides()
    assert(ticks > 3, `over several ticks: ${ticks}`)
    assert(f.goals.length === 1 && f.goals[0].growBuild !== undefined, `the growth started: ${f.waiting.join("; ")}`)
  })

  test("crossing route growth stages the detour while the old line still connects", () => {
    const { lab, a, f, m, rid, job, route } = crossingGrowth("growth-crossing")
    const started = growNow(a, f, { node: m.id, role: "grow", units: 1, have: 1, need: 2 })
    assert(started === true, f.waiting.join("; "))
    const b = f.goals[0].growBuild!
    assert(b.phase === "poles" && (b.poleJobs?.length ?? 0) > 0, "replacement pieces stage before cutover")
    assert((b.priority ?? 0) > getConfig().factoryBuildPriority, `B528: a growth of 93 pieces goes ahead of other builds (${b.priority})`)
    assert((b.breakAfter?.length ?? 0) > 0 && b.clearJobs.length === 0, "old route pickups wait")
    assert(followRoute(lab.surface, job.layout, route) === undefined, "the built line still connects with replacement ghosts present")
    assert(f.graph.edges.edge.plannedRate === 2 && f.graph.edges.edge.physical[0] === rid, "the logical edge keeps its planned rate and physical route")
    // B614 (power613 seed 7718665): the switch waits only for the old pieces in the way of the last new ones.
    const old = b.breakAfter!.filter((e) => e.valid)
    for (const id of b.poleJobs ?? []) {
      const p = getJob(a.board, id)!.payload
      if (p.kind === "place" && p.ghost.valid) p.ghost.revive()
      failJob(a.board, id, "test", game.tick)
    }
    const look = (): void => updateGrowing({ faction: a, f, force: game.forces[a.force], config: getConfig(), surface: lab.surface, tick: game.tick, entities: {}, waiting: [] } as never, f.goals[0])
    look()
    assert(b.phase === "poles" && clearJobFor(a, old[0]) === undefined, "B624: not before the last new pieces are in stock")
    for (const id in a.cutParts) a.cutParts![id].ready = true
    look()
    assert(b.phase === "clear" && b.cut === true, `the switch (${b.phase})`)
    const waits: Record<number, boolean> = {}
    for (const id of b.clearJobs) waits[id] = true
    assert(b.clearJobs.length > 0 && b.clearJobs.length <= old.length, `it waits for ${b.clearJobs.length} of ${old.length} old pieces`)
    for (const e of old) {
      const id = clearJobFor(a, e)
      assert(id !== undefined, "every old piece has its pick-up")
      const p = getJob(a.board, id as JobId)!.priority
      assert(p === (waits[id!] ? SWITCH_JOB_PRIORITY : getConfig().factoryBuildPriority), `${waits[id!] ? "in the way" : "left over"}: priority ${p}`)
    }
    assert(SWITCH_JOB_PRIORITY === POWER_JOB_PRIORITY - 1, "just below power")
    for (const id of b.clearJobs) {
      const p = getJob(a.board, id)!.payload
      if (p.kind === "clear" && p.target.valid) p.target.destroy()
      failJob(a.board, id, "test", game.tick)
    }
    for (let i = 0; i < 3 && b.placeJobs.length === 0; i++) look()
    const lines = b.placeJobs.map((id) => getJob(a.board, id)!).filter((j) => j.payload.kind === "place" && j.payload.ghost.valid && ["transport-belt", "underground-belt", "splitter"].indexOf(j.payload.ghost.ghost_type) >= 0)
    assert(b.failed === undefined || b.failed.length === 0, `all are placed beside what is left of the old line (${b.failed?.join("; ")})`)
    assert(lines.length > 0 && lines.every((j) => j.priority === SWITCH_JOB_PRIORITY), `the last belts go ahead of other building (${lines.map((j) => j.priority).join(",")})`)
    const furnaces = b.placeJobs.map((id) => getJob(a.board, id)!).filter((j) => j.payload.kind === "place" && j.payload.ghost.valid && j.payload.ghost.ghost_name === "stone-furnace")
    assert(furnaces.length > 0 && furnaces.every((j) => j.priority === b.priority && j.priority < SWITCH_JOB_PRIORITY), `the new furnaces go after them (${furnaces.map((j) => j.priority).join(",")})`)
  })

  test("B408: a build blasts a cliff under one of its pieces, not one elsewhere in a module's box", () => {
    const lab = createLab(32)
    const s = lab.surface
    const cliff = s.create_entity({ name: "cliff", position: at(lab, 0, 0), cliff_orientation: "north-to-south" } as never)!
    const cb = cliff.bounding_box
    const on = boxTiles(cb.left_top, cb.right_bottom, cb.orientation)[0]
    // An oil field's box holds ground its pieces go around: here a 17x17 box about the cliff with two belts.
    const o = { x: on.x - 8, y: on.y - 8 }
    const field = (tiles: Vec[]): LayoutState => {
      const layout = newLayout()
      const def: ModuleDef = {
        id: "b408", source: "generated", footprint: { w: 17, h: 17 }, recipes: [], machines: [], rates: { inputs: [], outputs: [] },
        entities: tiles.map((t) => ({ name: "transport-belt", x: t.x + 0.5, y: t.y + 0.5, dir: EAST })), ports: [], requiresTech: [], rotatable: true, mirrorable: true,
      }
      commitModule(layout, { id: moduleId("field"), def, canonical: def, origin: o, rect: { ...o, w: 17, h: 17 }, transform: { rot: 0, mirror: false }, fixed: true }, prototypeFacts, 2)
      return layout
    }
    const around = field([{ x: 0, y: 0 }, { x: 16, y: 16 }])
    const tree = s.create_entity({ name: "tree-01", position: { x: o.x + 0.5, y: o.y + 0.5 } })!
    const found = obstaclesUnder(s, around, undefined, true)
    assert(found.length === 1 && found[0] === tree, `the tree only, not the cliff between the pieces (${found.map((e) => e.name).join(",")})`)
    const over = field([{ x: 0, y: 0 }, { x: 8, y: 8 }])
    const both = obstaclesUnder(s, over, undefined, true)
    assert(both.length === 2 && both.some((e) => e === cliff), `the cliff under a piece is cleared too (${both.map((e) => e.name).join(",")})`)
    assert(obstaclesUnder(s, over).length === 1, "without blasting, trees and rocks only")
  })

  test("P78: a growth of a module running flat out goes ahead of other builds", () => {
    // fx10 seed 11: the steel column's 47-piece growth waited 3.1 game-hours behind a 2511-piece build of its priority.
    const lab = createLab(64)
    const a = faction(lab, "p78", 40, 0)
    const f = startFactory(a)
    const m = place(f.layout, "steel", "smelter-column", { recipe: "iron-plate", furnaces: 4, headFed: 1 }, { x: math.floor(lab.origin.x) - 5, y: math.floor(lab.origin.y) - 12 })
    const stamp = stampParts(lab.surface, a.force, f.layout, allParts(f.layout), false)
    assert(stamp.failed.length === 0, stamp.failed.join("; "))
    // A tree on the new ground: clearing it goes ahead too.
    const strip = growthUnitRects(m, 1)[0]
    const tree = lab.surface.create_entity({ name: "tree-01", position: { x: strip.x + strip.w / 2, y: strip.y + strip.h / 2 } })!
    scan(lab, f.terrain, a.force)
    const capacity = m.canonical.rates
    const node = { kind: "module", capacity, planned: capacity, powerW: 0, lifecycle: "built", status: "ok", createdTick: game.tick }
    addNode(f.graph, { ...node, id: m.id, role: "steel", item: "iron-plate", measured: { states: { working: 1 }, missing: {} } } as never)
    addNode(f.graph, { ...node, id: moduleId("starved"), role: "starved", measured: { states: {}, missing: { "iron-plate": 0.6 } } } as never)
    addEdge(f.graph, { id: "relief", role: connectionId("relief"), kind: "belt", from: m.id, fromPort: "out", to: moduleId("starved"), toPort: "in", item: "iron-plate", plannedRate: 1, physical: [] })
    assert(growNow(a, f, { node: m.id, role: "steel", units: 1, have: 1, need: 2 }) === true, f.waiting.join("; "))
    const want = getConfig().factoryBuildPriority + 5
    const b = f.goals[0].growBuild!
    assert(b.priority === want, `its jobs go first (${b.priority}; want ${want})`)
    for (let i = 0; i < 4 && b.phase !== "place"; i++) {
      for (const id of b.clearJobs) {
        const job = a.board.jobs[id]
        if (job === undefined || job.status === "failed") continue
        assert(job.priority === want, `clear job at ${job.priority}`)
        if (job.payload.kind === "clear" && job.payload.target.valid) job.payload.target.destroy()
        failJob(a.board, id, "test", game.tick)
      }
      updateGrowing({ faction: a, f, force: game.forces[a.force], config: getConfig(), surface: lab.surface, tick: game.tick, entities: {}, waiting: [] } as never, f.goals[0])
    }
    assert(!tree.valid, "the tree was cleared for it")
    assert(b.phase === "place" && b.placeJobs.length > 0, `placed (${b.phase}): ${f.waiting.join("; ")}`)
    for (const id of b.placeJobs) assert(a.board.jobs[id].priority >= want, `place job at ${a.board.jobs[id].priority}`)
  })

  test("B598: an in-place upgrade of a module running flat out goes ahead of other builds, as a small growth does", () => {
    const lab = createLab(64)
    const a = faction(lab, "b598", 40, 0)
    const f = startFactory(a)
    const m = place(f.layout, "iron", "smelter-column", { recipe: "iron-plate", furnaces: 4 }, { x: math.floor(lab.origin.x) - 5, y: math.floor(lab.origin.y) - 12 })
    const stamp = stampParts(lab.surface, a.force, f.layout, allParts(f.layout), false)
    assert(stamp.failed.length === 0, stamp.failed.join("; "))
    game.forces[a.force].recipes["steel-furnace"].enabled = true
    const capacity = m.canonical.rates
    const shares = { starved: 0, blocked: 0, unpowered: 0, unfuelled: 0, idle: 0 }
    const node = { kind: "module", capacity, planned: capacity, powerW: 0, lifecycle: "built", status: "ok", createdTick: game.tick }
    // Its machines pause between two plates, but it makes its full rate.
    addNode(f.graph, { ...node, id: m.id, role: "iron", item: "iron-plate", measured: { states: { ...shares, working: 0.7, idle: 0.3 }, outputs: capacity.outputs, missing: {} } } as never)
    addNode(f.graph, { ...node, id: moduleId("starved"), role: "starved", measured: { states: { ...shares, working: 0.4, starved: 0.6 }, outputs: [], missing: { "iron-plate": 0.6 } } } as never)
    addEdge(f.graph, { id: "relief", role: connectionId("relief"), kind: "belt", from: m.id, fromPort: "out", to: moduleId("starved"), toPort: "in", item: "iron-plate", plannedRate: 1, physical: [] })
    stockSteel(lab, a)
    addSteelSource(f.graph as never)
    assert(growNow(a, f, { node: m.id, role: "iron", units: 0, have: 1, need: 2, upgrade: true }) === true, f.waiting.join("; "))
    const want = getConfig().factoryBuildPriority + 5
    const b = f.goals[0].growBuild!
    assert(b.upgrade !== undefined && b.clearJobs.length > 0, "an upgrade with jobs")
    assert(b.priority === want, `its jobs go first (${b.priority}; want ${want})`)
    for (const id of b.clearJobs) assert(a.board.jobs[id]!.priority === want, `job at ${a.board.jobs[id]!.priority}`)
  })

  /** B596: a built smelter column of 4 furnaces as graph node "iron", and what drives its growth goals without a crew. */
  function growingColumn(tag: string) {
    const lab = createLab(64)
    const a = faction(lab, tag, 40, 0)
    const f = startFactory(a)
    const m = place(f.layout, "iron", "smelter-column", { recipe: "iron-plate", furnaces: 4, headFed: 1 }, { x: math.floor(lab.origin.x) - 5, y: math.floor(lab.origin.y) - 12 })
    const stamp = stampParts(lab.surface, a.force, f.layout, allParts(f.layout), false)
    assert(stamp.failed.length === 0, stamp.failed.join("; "))
    scan(lab, f.terrain, a.force)
    const node = addNode(f.graph, { id: m.id, role: "iron", kind: "module", item: "iron-plate", capacity: m.canonical.rates, planned: m.canonical.rates, powerW: 0, lifecycle: "built", status: "ok", createdTick: game.tick })
    const made = (): number => node.capacity.outputs[0].perSecond
    const grow = (): FactoryGoal => {
      assert(growNow(a, f, { node: m.id, role: "iron", units: 1, have: 1, need: 2 }) === true, f.waiting.join("; "))
      return f.goals[f.goals.length - 1]
    }
    let tick = game.tick
    const look = (g: FactoryGoal): void => {
      tick += 3600
      updateGrowing({ faction: a, f, force: game.forces[a.force], config: getConfig(), surface: lab.surface, tick, entities: {}, waiting: [] } as never, g)
    }
    /** The crew's work: everything to pick up goes, every ghost but `skip` is built. */
    const work = (g: FactoryGoal, skip?: (this: void, gh: LuaEntity) => boolean): void => {
      const b = g.growBuild!
      for (const id of [...b.clearJobs, ...b.placeJobs, ...(b.poleJobs ?? [])]) {
        const job = a.board.jobs[id]
        if (job?.payload.kind === "clear" && job.payload.target.valid) job.payload.target.destroy()
        if (job !== undefined && job.status !== "failed" && job.status !== "done") failJob(a.board, id, "test", tick)
      }
      for (const gh of lab.surface.find_entities_filtered({ type: "entity-ghost", force: a.force })) if (skip === undefined || !skip(gh)) gh.revive()
    }
    const lacks = (): number => checkBuild(lab.surface, a.force, f.layout, { modules: [m.id], routes: [], poles: [] }).missing.length
    return { lab, a, f, m, node, made, grow, look, work, lacks }
  }

  test("B596: a growth given up at a blocked tile no longer counts, and the next growth builds what it left out", () => {
    // B512, ch10fix seed 6666666, 11.1 h: the advanced-circuit row kept 15 machines, the graph counted 20 for good.
    const c = growingColumn("b596a")
    const before = c.made()
    const g = c.grow()
    assert(c.made() > before, "while it is built the growth counts")
    const spot = g.growBuild!.add.find((e) => prototypes.entity[e.name].type === "furnace")!
    const wall = c.lab.surface.create_entity({ name: "stone-wall", position: { x: spot.x + 0.5, y: spot.y + 0.5 }, force: FOREIGN_FORCE })!
    for (let i = 0; i < 4 && g.status === "building"; i++) {
      c.work(g)
      c.look(g)
    }
    assert(g.status === "failed", `given up (${g.status}, ${g.growBuild!.phase}: ${g.reason})`)
    assert(c.node.lifecycle === "built", "the module counts as built")
    assert(c.made() <= before + 1e-6, `it counts ${c.made()}/s, not the new unit's (${before}/s before)`)
    assert(c.lacks() > 0, "the new unit was never built")
    // The rest goes to a parallel provider, as after any growth that failed for good (D64).
    assert(CS.has(c.f.constraints, "providerShort", "iron"), "marked a short provider")
    // The next stage lets it grow again: the unit left out is built with the new one, and both count.
    wall.destroy()
    CS.newStage(c.f.constraints)
    scan(c.lab, c.f.terrain, c.a.force)
    const whole = findModule(c.f.layout, c.m.id)!.canonical.rates.outputs[0].perSecond
    const next = c.grow()
    assert(math.abs(next.growBuild!.before!.outputs[0].perSecond - whole) < 1e-6, `given up again, it could count up to the whole module (${whole}/s), not what was left of it (review)`)
    for (let i = 0; i < 8 && next.status === "building"; i++) {
      c.look(next)
      c.work(next)
    }
    assert(next.status === "done", `the second growth is built (${next.status}, ${next.growBuild!.phase}: ${next.reason})`)
    assert(c.lacks() === 0, `every piece stands (${c.lacks()} missing)`)
    const full = findModule(c.f.layout, c.m.id)!.canonical.rates.outputs[0].perSecond
    assert(math.abs(c.made() - full) < 1e-6 && full > before, `and all of it counts (${c.made()} of ${full})`)
  })

  test("B596: a growth given up with one ghost left no longer counts", () => {
    const c = growingColumn("b596b")
    const before = c.made()
    const g = c.grow()
    const spot = g.growBuild!.add.find((e) => prototypes.entity[e.name].type === "furnace")!
    for (let i = 0; i < 40 && g.status === "building"; i++) {
      c.look(g)
      c.work(g, (gh) => gh.position.x === spot.x && gh.position.y === spot.y)
    }
    assert(g.status === "failed", `given up (${g.status}, ${g.growBuild!.phase}: ${g.reason})`)
    assert(c.lacks() === 1, `one piece missing (${c.lacks()})`)
    assert(c.made() <= before + 1e-6, `it counts ${c.made()}/s (${before}/s before)`)
    // Review: a repair brings the piece back.
    const ctx = { faction: c.a, f: c.f, surface: c.lab.surface, tick: game.tick }
    recountBuilt(ctx, { [c.m.id]: true })
    assert(c.made() <= before + 1e-6, `still missing: it counts no more (${c.made()})`)
    c.lab.surface.create_entity({ name: spot.name, position: { x: spot.x, y: spot.y }, direction: spot.dir, force: c.a.force })
    assert(c.lacks() === 0, `every piece stands (${c.lacks()} missing)`)
    recountBuilt(ctx, { other: true })
    assert(c.made() <= before + 1e-6, "another module's build says nothing about it")
    recountBuilt(ctx, { [c.m.id]: true })
    const full = findModule(c.f.layout, c.m.id)!.canonical.rates.outputs[0].perSecond
    assert(math.abs(c.made() - full) < 1e-6 && c.node.builtShare === undefined, `all of it counts again (${c.made()} of ${full})`)
  })

  test("B597: an outpost goal says by a code why it ended, whatever its text says", () => {
    const lab = createLab(16)
    const a = faction(lab, "b597", 6, 0)
    const f = startFactory(a)
    const step = (cause: FactoryGoal["cause"]): void => {
      f.explore = { resource: "iron-ore", kind: "production", since: 0, phase: "outpost", goal: "g900", outposts: 1 }
      f.arms = { next: 2, steps: [0, 3, 0, 0], strips: [], outposts: [] }
      f.goals = [{ id: goalId("g900"), kind: "radar", status: "failed", nodes: [], edges: [], techs: [], attempts: 1, radius: 0, createdTick: 0, placed: 0, rounds: 0, reason: "worded anew", cause, site: { x: 0, y: 0, arm: 1, step: 2, strip: { x: 0, y: 0, w: 1, h: 1 } } } as unknown as FactoryGoal]
      exploreStep({ faction: a, f, force: game.forces[a.force], config: getConfig(), surface: lab.surface, tick: game.tick, entities: {}, waiting: [] } as never, {} as never)
      assert(f.explore?.goal === undefined, "the failed goal is let go")
    }
    step("no-pole-path")
    assert(f.arms!.cut?.[1] === true && f.arms!.cut?.[2] === false, "its poles found no way: the arm is skipped from now on")
    step("late-pole")
    assert(f.arms!.cut === undefined && f.arms!.steps[1] === 2 && f.arms!.next === 1, "given up for the other pole: planned again at the same place")
    step(undefined)
    assert(f.arms!.cut === undefined && f.arms!.steps[1] === 3 && f.arms!.next === 2, "any other end changes neither")
  })

  test("B365: a mine whose growth area is blocked (ore left) counts failed growths and gets a parallel provider", () => {
    // b363full seed 3333, 8-11 h: the 2-drill coal mine n30 fed 16 consumers; its growth area was blocked by other ground,
    // so `growNode` said "cannot grow" and returned 20 times without counting a failure, and no parallel mine came.
    const lab = createLab(64)
    const a = faction(lab, "b365", 40, 0)
    const s = lab.surface
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    for (let x = -30; x < 30; x++) for (let y = -30; y < 30; y++) s.create_entity({ name: "iron-ore", position: at(lab, x + 0.5, y + 0.5), amount: 100000 })
    const layout = newLayout()
    const m = place(layout, "mine", "mining-outpost", { resource: "iron-ore", rows: 2, sides: 2 }, { x: ox - 5, y: oy - 5 })
    // Own walls one tile outside the footprint on every side: the ground blocks growth at both ends, the ore does not.
    const r = m.rect
    for (let x = r.x - 1; x <= r.x + r.w; x++) {
      for (let y = r.y - 1; y <= r.y + r.h; y++) {
        if (x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h) continue
        s.create_entity({ name: "stone-wall", position: { x: x + 0.5, y: y + 0.5 }, force: a.force })
      }
    }
    const t = scan(lab, `conf-b365-${++seq}`, a.force)
    const node = { id: "mine", role: "iron-ore>mine", kind: "outpost", item: "iron-ore", lifecycle: "built", capacity: { inputs: [], outputs: m.canonical.rates.outputs } } as never
    const f = { layout, graph: { nodes: { mine: node }, nodeOrder: ["mine"], edges: {}, edgeOrder: [] }, center: { x: ox, y: oy }, terrain: t.id, goals: [] as FactoryGoal[], nextGoal: 1, reconciler: { remedies: {} } } as never
    const ctx = { faction: a, f, force: game.forces[a.force], config: getConfig(), surface: s, tick: game.tick, entities: {}, waiting: [] as string[] } as never
    const said: string[] = []
    const remedy = { key: "b365", kind: "grow", node: "mine", why: "test" } as never
    for (let i = 0; i < 3; i++) growNode(ctx, remedy, (x) => said.push(x), node, false)
    const c = (f as { constraints?: { providerShort?: Record<string, unknown> } }).constraints
    assert(said.length === 3 && said[0].indexOf("growth area is blocked (failure 1)") >= 0, `blocked, counted: ${said.join("; ")}`)
    assert(said[2].indexOf("planning a parallel provider (B365)") >= 0, `the third try plans a parallel provider: ${said[2]}`)
    assert(c?.providerShort?.["iron-ore>mine"] !== undefined, "marked a short provider")
  })

  test("B615: an upgrade starts only when its parts are in stock or being made", () => {
    // freeze538 seed 1212121, 87-108 min: three smelters were upgraded to steel furnaces before anything made steel. They
    // waited `stall-ticks`, everything planned after them waited too, and they were rolled back.
    const lab = createLab(64)
    const a = faction(lab, "b615", 40, 0)
    const f = startFactory(a)
    const m = place(f.layout, "iron", "smelter-column", { recipe: "iron-plate", furnaces: 4 }, { x: math.floor(lab.origin.x) - 5, y: math.floor(lab.origin.y) - 12 })
    const stamp = stampParts(lab.surface, a.force, f.layout, allParts(f.layout), false)
    assert(stamp.failed.length === 0, stamp.failed.join("; "))
    game.forces[a.force].recipes["steel-furnace"].enabled = true
    const capacity = m.canonical.rates
    addNode(f.graph, { id: m.id, role: "iron", item: "iron-plate", kind: "module", capacity, planned: capacity, powerW: 0, lifecycle: "built", status: "ok", createdTick: game.tick } as never)
    const chest = lab.surface.create_entity({ name: "iron-chest", position: at(lab, 0.5, 20.5), force: a.force })!
    addStockpile(a, chest)
    const upgrade = () => growNow(a, f, { node: m.id, role: "iron", units: 0, have: 1, need: 2, upgrade: true })
    assert(upgrade() !== true && f.goals.length === 0, "nothing makes steel: no upgrade")
    chest.insert({ name: "steel-furnace", count: 3 })
    // The crew's holdings are read once per game tick.
    after_ticks(1, () => {
      assert(upgrade() !== true && f.goals.length === 0, "three of the four furnaces in stock, and no steel for the last")
      chest.insert({ name: "steel-furnace", count: 1 })
      after_ticks(1, () => {
        const min = getConfig().supplyMinTake
        const held = takeable(a, min).filter((h) => h.item === "steel-furnace").reduce((n, h) => n + h.amount, 0)
        assert(held === 4, `four in stock (${held})`)
        assert(upgrade() === true && f.goals.length === 1 && f.goals[0].growBuild?.upgrade !== undefined, `all four in stock: it starts (${f.waiting.join("; ")})`)
        done()
      })
    })
    async(60)
  })

  test("B338: a rolled-back upgrade restores the entities it already upgraded, including a swap that lands after the rollback", () => {
    // b337f seed 3333, 8-10.7 h: a stalled upgrade rolled the layout back but left its swapped entities upgraded; the next
    // growth and every repair could not place the old tier over them and the advanced-circuit block made nothing.
    const lab = createLab(64)
    const a = faction(lab, "b338", 30, 0)
    const s = lab.surface
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    const t = scan(lab, `conf-b338-${++seq}`, a.force)
    const layout = newLayout()
    place(layout, "smelt", "smelter-column", { recipe: "iron-plate", furnaces: 4 }, { x: ox - 5, y: oy - 30 })
    const r = stampParts(s, a.force, layout, allParts(layout), false)
    assert(r.failed.length === 0, r.failed.join("; "))
    const force = game.forces[a.force]
    force.recipes["steel-furnace"].enabled = true
    const def = findModule(layout, moduleId("smelt"))!.canonical
    const node = { id: "smelt", role: "iron-plate>smelt", kind: "module", item: "iron-plate", lifecycle: "built", capacity: { inputs: def.rates.inputs, outputs: def.rates.outputs } } as never
    const f = { layout, graph: { nodes: { smelt: node }, nodeOrder: ["smelt"], edges: {}, edgeOrder: [] }, center: { x: ox, y: oy }, terrain: t.id, goals: [] as FactoryGoal[], nextGoal: 1, reconciler: { remedies: {} } } as never
    stockSteel(lab, a)
    addSteelSource((f as { graph: never }).graph)
    const ctx = { faction: a, f, force, config: getConfig(), surface: s, tick: game.tick, entities: {}, waiting: [] as string[] } as never
    growNode(ctx, { key: "b338", kind: "grow", node: "smelt", why: "test" } as never, () => undefined, node, false)
    const g = (f as { goals: FactoryGoal[] }).goals[0]
    const up = g?.growBuild?.upgrade
    assert(up !== undefined && up.swaps.length === 4, `an upgrade of 4 furnaces is started (${up?.swaps.length})`)
    const swaps = up!.swaps
    const swap = (k: number, from: string, to: string): void => {
      const sw = swaps[k]
      const old = s.find_entities_filtered({ name: from, position: { x: sw.x, y: sw.y }, force: a.force, limit: 1 })[0]
      assert(old !== undefined, `${from} stands at ${sw.x},${sw.y}`)
      const placed = s.create_entity({ name: to, position: { x: sw.x, y: sw.y }, force: a.force, fast_replace: true, spill: false, create_build_effect_smoke: false })
      assert(placed !== undefined && placed.name === to, `swapped to ${to}`)
    }
    // The crew swaps two of them, as a fast-replace does.
    swap(0, swaps[0].from, swaps[0].to)
    swap(1, swaps[1].from, swaps[1].to)
    assert(upgradeUnfinished(ctx, g, true), "the stalled upgrade rolls back")
    assert(g.status === "building" && g.growBuild!.upgrade?.restoring === true, `the goal keeps working to restore (${g.status})`)
    assert(findModule(layout, moduleId("smelt"))!.canonical.id === def.id, "the layout has the old definition again")
    // Codex review: a swap the crew was already making lands after the rollback; the restore sees it too.
    swap(2, swaps[2].from, swaps[2].to)
    const back = (): string[] => {
      const out: string[] = []
      for (const id of g.growBuild!.clearJobs) {
        const j = a.board.jobs[id]
        if (j !== undefined && j.payload.kind === "upgrade" && j.status === "open") out.push(`${j.payload.target.name}>${j.payload.name}`)
      }
      return out
    }
    assert(upgradeUnfinished(ctx, g), "the restore works")
    const jobs = back()
    assert(jobs.length === 3 && jobs.every((x) => x === `${swaps[0].to}>${swaps[0].from}`), `the 3 swapped furnaces get jobs back (${jobs.join(", ")})`)
    for (let k = 0; k < 3; k++) swap(k, swaps[k].to, swaps[k].from)
    for (const id of g.growBuild!.clearJobs) failJob(a.board, id, "test", game.tick)
    // B596: an upgrade picks up what it no longer needs (a faster inserter does the work of two); a rollback does not put
    // it back, so the module counts for less until its next growth does.
    const inserters = s.find_entities_filtered({ type: "inserter", force: a.force })
    inserters[0].destroy()
    upgradeUnfinished(ctx, g)
    assert(g.status === "failed" && g.growBuild!.upgrade === undefined, `the restore ends and the goal fails (${g.status})`)
    const share = (node as { builtShare?: number }).builtShare
    assert(share !== undefined && share < 1 && share >= 0.5, `an inserter short, it counts for less (${share})`)
    assert((node as { lifecycle: string }).lifecycle === "built", "the module is built again")
  })

  test("B461: a stalled upgrade with its items in stock goes ahead of other builds once; without them it rolls back", () => {
    const lab = createLab(64)
    const a = faction(lab, "b461", 30, 0)
    const s = lab.surface
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    const t = scan(lab, `conf-b461-${++seq}`, a.force)
    const layout = newLayout()
    place(layout, "smelt", "smelter-column", { recipe: "iron-plate", furnaces: 4 }, { x: ox - 5, y: oy - 30 })
    const r = stampParts(s, a.force, layout, allParts(layout), false)
    assert(r.failed.length === 0, r.failed.join("; "))
    const force = game.forces[a.force]
    force.recipes["steel-furnace"].enabled = true
    const def = findModule(layout, moduleId("smelt"))!.canonical
    const node = { id: "smelt", role: "iron-plate>smelt", kind: "module", item: "iron-plate", lifecycle: "built", capacity: { inputs: def.rates.inputs, outputs: def.rates.outputs } } as never
    const f = { layout, graph: { nodes: { smelt: node }, nodeOrder: ["smelt"], edges: {}, edgeOrder: [] }, center: { x: ox, y: oy }, terrain: t.id, goals: [] as FactoryGoal[], nextGoal: 1, reconciler: { remedies: {} } } as never
    const chest = stockSteel(lab, a)
    addSteelSource((f as { graph: never }).graph)
    const ctx = { faction: a, f, force, config: getConfig(), surface: s, tick: game.tick, entities: {}, waiting: [] as string[] } as never
    growNode(ctx, { key: "b461", kind: "grow", node: "smelt", why: "test" } as never, () => undefined, node, false)
    const g = (f as { goals: FactoryGoal[] }).goals[0]
    const up = g?.growBuild?.upgrade
    assert(up !== undefined && up.swaps.length === 4, `an upgrade of 4 furnaces is started (${up?.swaps.length})`)
    const ids = g.growBuild!.clearJobs
    const min = getConfig().supplyMinTake
    // The parts it started with (P87) are gone. The crew's holdings are read once per game tick.
    chest.clear_items_inside()
    after_ticks(1, () => {
      assert(!openJobStocked(a, ids, min), "no steel furnace in stock: it would roll back")
      // B492: one of the four is enough.
      chest.insert({ name: up!.swaps[0].to, count: 1 })
    })
    after_ticks(2, () => {
      assert(openJobStocked(a, ids, min), "one of the four in stock")
      const before = a.board.jobs[ids[0]].priority
      g.progressTick = game.tick - getConfig().stallTicks
      const now = { ...(ctx as object), tick: game.tick } as never
      updateGrowing(now, g)
      assert(g.growBuild!.upgrade?.restoring !== true && g.growBuild!.upgrade !== undefined, "not rolled back")
      assert(ids.every((id) => a.board.jobs[id].status === "open" && a.board.jobs[id].priority > before), `its jobs go ahead (${before} -> ${a.board.jobs[ids[0]].priority})`)
      updateGrowing(now, g)
      assert(g.growBuild!.upgrade?.restoring !== true, "it gets its time again")
      g.progressTick = game.tick - getConfig().stallTicks
      updateGrowing(now, g)
      assert(g.growBuild!.upgrade?.restoring === true || g.growBuild!.upgrade === undefined, "stalled once more: it rolls back")
      done()
    })
    async(60)
  })

  test("B56: own stale belt pieces on a route's tiles are found, picked up, and the planned pieces then placed; M7c.8: a jobless ghost is missing", () => {
    // Seed 3333 (m6-prof, 2026-10-21): a reroute planned an underground exit where the old copy's belt still stood. Its
    // ghost was never created, the coal fell into the underground entrance with no exit, and every repair failed on it.
    const lab = createLab(64)
    const a = faction(lab, "stale", 30, 0)
    const s = lab.surface
    const { layout, ghosts } = smeltingLab(lab, a.force)
    // M7c.8 (fixes-360 seed 11, minute 370; checked here to spare a test force: a shard has at most 64): a ghost whose
    // place job failed counts as missing and gets a new job. 6 pole ghosts of a mine's pole line had failed jobs; the
    // power repair said "nothing missing" (a ghost counted as present) while the mine's 24 drills had no power.
    const jobs = ghosts.map((g) => addPlaceJob(a, g)!)
    const dead = ghosts[2]
    failJob(a.board, jobs[2], "unreachable", game.tick)
    const parts = { modules: [], routes: [routeId("route:ore")], poles: [] }
    const plain = checkBuild(s, a.force, layout, parts)
    assert(plain.missing.length === 0 && plain.orphans.length === 0, `without a faction a ghost is present (${plain.missing.length})`)
    const orphan = checkBuild(s, a.force, layout, parts, undefined, a)
    assert(orphan.orphans.length === 1 && orphan.missing.length === 1, `orphans ${orphan.orphans.length}, missing ${orphan.missing.length}`)
    assert(orphan.orphans[0].x === dead.position.x && orphan.orphans[0].y === dead.position.y, "the failed job's ghost")
    const again = applyDiff(s, a, [], orphan.missing, {})
    assert(again.placeJobs.length === 1 && again.placeJobs[0] !== jobs[2], `a new job (${serpent.line(again.placeJobs)})`)
    assert(getJob(a.board, again.placeJobs[0])!.status !== "failed", "the new job is open")
    assert(checkBuild(s, a.force, layout, parts, undefined, a).orphans.length === 0, "no orphan left")
    revive(ghosts)
    const specs = partEntities(layout, { modules: [], routes: [routeId("route:ore")], poles: [] }).filter((e) => e.name === "transport-belt")
    assert(specs.length > 10, `${specs.length} belts`)
    // One planned belt replaced by an own underground (another kind), another turned the wrong way (B52's case).
    const kind = specs[5]
    const turn = specs[8]
    s.find_entities_filtered({ name: "transport-belt", position: { x: kind.x, y: kind.y }, force: a.force })[0].destroy()
    const ug = s.create_entity({ name: "underground-belt", position: { x: kind.x, y: kind.y }, direction: kind.dir as never, type: "output", force: a.force })!
    assert(ug !== undefined, "stale underground placed")
    const turned = s.find_entities_filtered({ name: "transport-belt", position: { x: turn.x, y: turn.y }, force: a.force })[0]
    turned.direction = ((turn.dir + 8) % 16) as never
    const check = checkBuild(s, a.force, layout, allParts(layout))
    assert(check.stale.length === 1 && check.stale[0].entities[0] === ug, `stale ${serpent.line(check.stale.map((x) => x.spec))}`)
    assert(check.missing.length === 0, `the piece under the stale underground is not plain missing (${check.missing.length})`)
    assert(check.misdirected.length === 1, `misdirected ${check.misdirected.length}`)
    const under = staleUnderRoutes(s, a.force, layout, [routeId("route:ore")])
    assert(under.length === 2 && under.indexOf(ug) >= 0 && under.indexOf(turned) >= 0, `stale under the route: ${under.length}`)
    // The crew picks them up; then the planned pieces go in and the route connects again.
    for (const e of under) e.destroy()
    const d = applyDiff(s, a, [], [check.stale[0].spec, check.misdirected[0].spec], {})
    assert(d.failed.length === 0, `ghosts: ${d.failed.join("; ")}`)
    revive(d.ghosts)
    const broken = followRoute(s, layout, layout.routes["route:ore"])
    assert(broken === undefined, `route connects again: ${broken}`)
  })

  test("B144: an orphan ghost on a planned tile is swept, and the local retry stamps the planned piece", () => {
    // Seed 1212121 g111 (min-0660): the plan wanted an underground-belt ghost where an orphan transport-belt ghost
    // (unit 33568) stood; route_debug returned {} because no live layout route owned it. The ghost can never be built
    // and it blocks a different entity's ghost on the same tile.
    const lab = createLab(64)
    const a = faction(lab, "b144orphan", 30, 0)
    const s = lab.surface
    const { layout } = smeltingLab(lab, a.force)
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    const spec = { name: "transport-belt", x: ox + 25.5, y: oy + 0.5, dir: 0, owner: "route:b144" }
    const orphan = s.create_entity({ name: "entity-ghost", inner_name: "underground-belt", position: { x: spec.x, y: spec.y }, direction: defines.direction.north, force: a.force })!
    assert(orphan !== undefined, "orphan ghost placed")
    assert(ghostBlockerKind(s, a, layout, spec).kind === "orphan", "classified as an orphan")
    const d = applyDiff(s, a, [], [spec], {}, layout)
    assert(d.failed.length === 0, `ghost: ${d.failed.join("; ")}`)
    assert(d.placeJobs.length === 1, `a place job (${d.placeJobs.length})`)
    assert(!orphan.valid, "the orphan is gone")
    const made = s.find_entities_filtered({ ghost_name: "transport-belt", position: { x: spec.x, y: spec.y }, force: a.force })[0]
    assert(made !== undefined && made.direction === defines.direction.north, "the planned belt ghost stands")
  })

  test("B509: a stale belt's pick-up job is returned to the caller, and a retry reuses it", () => {
    // `ae06fix` seed 3333 g129: undergrounds planned where the old copy's fast belts stood. Each round added new clear
    // jobs, told nobody, and ten rounds later the growth was given up.
    const lab = createLab(64)
    const a = faction(lab, "b509stale", 30, 0)
    const s = lab.surface
    const { layout } = smeltingLab(lab, a.force)
    const x = math.floor(lab.origin.x) + 25.5
    const y = math.floor(lab.origin.y) + 0.5
    const old = s.create_entity({ name: "transport-belt", position: { x, y }, direction: defines.direction.north, force: a.force })!
    const spec = { name: "underground-belt", x, y, dir: 0, ioType: "input" as const, owner: "route:b509" }
    const first = applyDiff(s, a, [], [spec], { priority: 90 }, layout)
    assert(first.failed.length === 1 && first.clearJobs.length === 1, `failed ${first.failed.length}, clear jobs ${first.clearJobs.length}`)
    const second = applyDiff(s, a, [], [spec], { priority: 95 }, layout)
    assert(second.clearJobs.length === 1 && second.clearJobs[0] === first.clearJobs[0], "the retry reuses the open job")
    assert(a.board.jobs[first.clearJobs[0]].priority === 95, "at the higher priority")
    old.destroy()
    const third = applyDiff(s, a, [], [spec], { priority: 90 }, layout)
    assert(third.failed.length === 0 && third.clearJobs.length === 0 && third.placeJobs.length === 1, `placed: ${third.failed.join("; ")}`)
  })

  test("B179: a pole ghost of a rotated module is its own planned piece, not an orphan", () => {
    // m7-fresh6 seed 44444 (g123/g124) and seed 11 (g83/g88): a rotated module's pole specs face east, the pole ghost reads
    // back facing north, and the next stamp on its tile reported its own planned pole "ORPHAN GHOST" and replaced it.
    const lab = createLab(64)
    const a = faction(lab, "b179pole", 30, 0)
    const s = lab.surface
    const { layout } = smeltingLab(lab, a.force)
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    const pole = { name: "small-electric-pole", x: ox + 25.5, y: oy + 9.5, dir: 4, owner: "n63" }
    const first = applyDiff(s, a, [], [pole], {}, layout)
    assert(first.failed.length === 0 && first.ghosts.length === 1, `first stamp: ${first.failed.join("; ")}`)
    const ghost = first.ghosts[0]
    const before = a.diagnosticEvents?.buckets.planner?.length ?? 0
    const second = applyDiff(s, a, [], [pole], {}, layout)
    assert(second.failed.length === 0, `second stamp: ${second.failed.join("; ")}`)
    assert(ghost.valid, "the first ghost is kept")
    assert((a.diagnosticEvents?.buckets.planner?.length ?? 0) === before, "no orphan-ghost alert")
    const n = s.find_entities_filtered({ ghost_name: "small-electric-pole", position: { x: pole.x, y: pole.y }, force: a.force }).length
    assert(n === 1, `one pole ghost (${n})`)
  })

  test("B417: a fast underground's ghost is its own planned piece, not an orphan", () => {
    const lab = createLab(64)
    const a = faction(lab, "b417fast", 30, 0)
    const s = lab.surface
    const { layout } = smeltingLab(lab, a.force)
    const x = math.floor(lab.origin.x) + 25.5
    const y = math.floor(lab.origin.y) + 9.5
    for (const name of ["underground-belt", "fast-underground-belt"]) {
      for (const ioType of ["input", "output"] as const) {
        const spec = { name, x, y, dir: 4, ioType, owner: "route:b417" }
        const ghost = applyDiff(s, a, [], [spec], {}, layout).ghosts[0]
        assert(ghost !== undefined && ghostKey(ghost) === specKey(spec), `${name} ${ioType}: ${ghost !== undefined ? ghostKey(ghost) : "no ghost"} is not ${specKey(spec)}`)
        ghost.destroy()
      }
    }
  })

  test("review fix (risk 7): a multi-tile orphan ghost covering a spec tile is found, removed and reported", () => {
    const lab = createLab(64)
    const a = faction(lab, "orphan3x3", 30, 0)
    const s = lab.surface
    const { layout } = smeltingLab(lab, a.force)
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    // A 3x3 assembler ghost centred at (25.5, 5.5) covers tiles 24..26; the belt spec sits on tile 26 (not its centre).
    const orphan = s.create_entity({ name: "entity-ghost", inner_name: "assembling-machine-1", position: { x: ox + 25.5, y: oy + 5.5 }, force: a.force })!
    assert(orphan !== undefined, "orphan placed")
    const spec = { name: "transport-belt", x: ox + 26.5, y: oy + 5.5, dir: 0, owner: "route:orphan3x3" }
    const kind = ghostBlockerKind(s, a, layout, spec)
    assert(kind.kind === "orphan", `classified as an orphan, not missed (${kind.kind})`)
    const before = a.diagnosticEvents?.buckets.planner?.length ?? 0
    const d = applyDiff(s, a, [], [spec], {}, layout)
    assert(d.failed.length === 0, `ghost: ${d.failed.join("; ")}`)
    assert(!orphan.valid, "the orphan is gone")
    const events = a.diagnosticEvents?.buckets.planner ?? []
    assert(events.length === before + 1 && events[events.length - 1].decision === "orphan-ghost", "one orphan-ghost alert")
  })

  test("review fix (risk 8): a ghost another live plan owns is not an orphan, even if this plan's layout lacks it", () => {
    const lab = createLab(64)
    const a = faction(lab, "orphanlive", 30, 0)
    const s = lab.surface
    const { layout } = smeltingLab(lab, a.force)
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    // The faction's persistent layout plans a belt this plan's (older) layout copy does not know.
    const other = newLayout()
    const theirs = { name: "transport-belt", x: ox + 27.5, y: oy + 7.5, dir: 0, owner: "route:theirs" }
    other.routes[routeId("route:theirs")] = { ...layout.routes[routeId("route:ore")], id: routeId("route:theirs"), steps: [{ kind: "belt", x: theirs.x - 0.5, y: theirs.y - 0.5, dir: 0 }], tiles: [tkey(theirs.x - 0.5, theirs.y - 0.5)], spans: [] } as never
    other.routeOrder.push(routeId("route:theirs"))
    const ghost = s.create_entity({ name: "entity-ghost", inner_name: "transport-belt", position: { x: theirs.x, y: theirs.y }, direction: defines.direction.north, force: a.force })!
    storage.factories ??= {}
    storage.factories[a.name] = { layout: other } as never
    const mine = { name: "underground-belt", x: theirs.x, y: theirs.y, dir: 0, ioType: "input" as const, owner: "route:mine" }
    const kind = ghostBlockerKind(s, a, layout, mine)
    const d = applyDiff(s, a, [], [mine], {}, layout)
    delete storage.factories[a.name]
    assert(kind.kind === "planned", `another live plan's piece (${kind.kind})`)
    assert(ghost.valid, "its ghost is not deleted")
    assert(d.failed.length === 1, `this spec is blocked, not stamped over it (${d.failed.join("; ")})`)
  })

  test("B144: an overlap inside the plan's own add list is classified, and no partial place job is created", () => {
    // The other half of the g111 evidence: at 520.5,-161.5 the tile was buildable and no orphan stood there; one piece's
    // ghost had been created before another piece of the same plan wanted the same tile. A retry cannot clear that: the
    // plan itself is wrong for the ground.
    const lab = createLab(64)
    const a = faction(lab, "b144overlap", 30, 0)
    const s = lab.surface
    const { layout } = smeltingLab(lab, a.force)
    const belt = partEntities(layout, { modules: [], routes: [routeId("route:ore")], poles: [] }).filter((e) => e.name === "transport-belt")[5]
    const clash = { name: "underground-belt", x: belt.x, y: belt.y, dir: belt.dir, ioType: "input" as const, owner: "route:b144" }
    const d = applyDiff(s, a, [], [belt, clash], {}, layout)
    assert(d.failed.length === 1 && d.failed[0].indexOf("underground-belt") >= 0, `one failure (${d.failed.join("; ")})`)
    assert(d.placeJobs.length === 0, `no place job for a partial plan (${d.placeJobs.length})`)
    const kind = ghostBlockerKind(s, a, layout, clash)
    assert(kind.kind === "planned", `the planned piece is the blocker (${kind.kind})`)
  })

  test("B144: an own stale belt blocks a ghost and creates no place jobs for the rest of the add list; a clean retry creates them", () => {
    const lab = createLab(64)
    const a = faction(lab, "b144stale", 30, 0)
    const s = lab.surface
    const { layout } = smeltingLab(lab, a.force)
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    const free = { name: "transport-belt", x: ox + 26.5, y: oy + 0.5, dir: 0, owner: "route:b144" }
    const blocked = { name: "underground-belt", x: ox + 27.5, y: oy + 0.5, dir: 0, ioType: "input" as const, owner: "route:b144" }
    const stale = s.create_entity({ name: "transport-belt", position: { x: blocked.x, y: blocked.y }, direction: defines.direction.north, force: a.force })!
    assert(stale !== undefined, "stale belt placed")
    const d = applyDiff(s, a, [], [free, blocked], {}, layout)
    assert(d.failed.length === 1, `one failure (${d.failed.join("; ")})`)
    assert(d.placeJobs.length === 0, `no job while a ghost of the list is missing (${d.placeJobs.length})`)
    const blockedKind = ghostBlockerKind(s, a, layout, blocked)
    assert(blockedKind.kind === "stale", `stale (${blockedKind.kind}: ${blockedKind.blocker})`)
    // A foreign entity is a hard blocker when it does stand on the tile (the ghost itself may be created over it).
    const foreign = { name: "transport-belt", x: ox + 28.5, y: oy + 0.5, dir: 0, owner: "route:b144" }
    s.create_entity({ name: "wooden-chest", position: { x: foreign.x, y: foreign.y }, force: FOREIGN_FORCE })
    assert(ghostBlockerKind(s, a, layout, foreign).kind === "foreign", "a foreign entity is classified")
    stale.destroy()
    const again = applyDiff(s, a, [], [free, blocked], {}, layout)
    assert(again.failed.length === 0, `retry: ${again.failed.join("; ")}`)
    assert(again.placeJobs.length === 2, `both jobs after the blocker goes (${again.placeJobs.length})`)
  })

  test("B144/B150: applyDiff does not reuse a ghost of the same entity facing another way", () => {
    const lab = createLab(64)
    const a = faction(lab, "b144dir", 30, 0)
    const s = lab.surface
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    const spec = { name: "transport-belt", x: ox + 28.5, y: oy + 0.5, dir: defines.direction.east, owner: "route:b144" }
    s.create_entity({ name: "entity-ghost", inner_name: "transport-belt", position: { x: spec.x, y: spec.y }, direction: defines.direction.north, force: a.force })
    const d = applyDiff(s, a, [], [spec], {})
    assert(d.failed.length === 1, `the wrong-way ghost is not the planned piece (${d.failed.join("; ")})`)
    assert(d.placeJobs.length === 0, "no job for the wrong-way ghost")
  })

  test("B144: removing a piece finds its ghost whatever way it faces", () => {
    const lab = createLab(64)
    const a = faction(lab, "b144rm", 30, 0)
    const s = lab.surface
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    const spec = { name: "transport-belt", x: ox + 29.5, y: oy + 0.5, dir: defines.direction.east, owner: "route:b144" }
    const ghost = s.create_entity({ name: "entity-ghost", inner_name: "transport-belt", position: { x: spec.x, y: spec.y }, direction: defines.direction.north, force: a.force })!
    assert(ghost !== undefined && ghost.valid, "turned ghost placed")
    applyDiff(s, a, [spec], [], {})
    assert(!ghost.valid, "the turned ghost is removed")
  })

  test("B144: a route ghost with no named blocker is retryable; a module ghost is a hard site", () => {
    // g192 (seed 11, minute 1104): 2 route belts whose ghost creation failed with no blocker rejected a 21-module plan
    // and dropped its 45 routes. B142 can reroute route pieces; a module cannot move its own ground.
    const lab = createLab(64)
    const a = faction(lab, "b144class", 30, 0)
    const s = lab.surface
    const { layout, ghosts } = smeltingLab(lab, a.force)
    const route = partEntities(layout, { modules: [], routes: [routeId("route:ore")], poles: [] }).filter((e) => e.name === "transport-belt")[5]
    for (const g of ghosts) if (g.position.x === route.x && g.position.y === route.y) g.destroy()
    assert(hardGhostFailure(s, a, layout, [route]) === undefined, "a route piece with no blocker is not a hard site")
    const m = findModule(layout, "smelt")!
    const me = m.def.entities[0]
    const moduleSpec = { name: me.name, x: m.origin.x + me.x, y: m.origin.y + me.y, dir: me.dir ?? 0, owner: m.id }
    assert(hardGhostFailure(s, a, layout, [moduleSpec]) !== undefined, "a module piece with no blocker is a hard site")
  })

  test("B107: another input filling both lanes past a module's input port is found; picked up and placed again, the belts are empty", () => {
    // Sweep 628fa29 seed 1264816: a smelter column grew; its coal arrived before the new ore side-load belt stood, the
    // merge tile curved and filled the ore lane with coal. 10 of 12 furnaces starved for 400 game-min, "nothing missing".
    const lab = createLab(64)
    const a = faction(lab, "clog", 30, 0)
    const s = lab.surface
    const { layout } = smeltingLab(lab, a.force, false)
    const m = findModule(layout, "smelt")!
    const belts = partEntities(layout, { modules: [m.id], routes: [], poles: [] }).filter((e) => e.name === "transport-belt")
    const beltAt = (x: number, y: number) => s.find_entities_filtered({ name: "transport-belt", position: { x, y }, force: a.force })[0]
    const fill = (x: number, y: number, item: string, lines: number[]) => {
      const b = beltAt(x, y)
      for (const li of lines) for (let k = 0; k < 4; k++) b.get_transport_line(li).insert_at_back({ name: item, count: 1 })
    }
    const ox = m.origin.x
    const oy = m.origin.y
    const H = m.def.footprint.h
    const yt = H - 2
    // The normal state: coal on both lanes of the fuel port, coal and ore on the two lanes of the central belt,
    // plates on both lanes of the output belt.
    fill(ox + 4.5, oy + H - 0.5, "coal", [1, 2])
    fill(ox + 5.5, oy + 3.5, "coal", [1])
    fill(ox + 5.5, oy + 3.5, "iron-ore", [2])
    fill(ox + 3.5, oy + 0.5, "iron-plate", [1, 2])
    assert(cloggedBelts(s, a.force, layout, "smelt", "in-ore").length === 0, "a clean column has no clogged belt")
    // Coal on both lanes of the merge tile and two central belts: the ore has no lane there.
    const clog = [{ x: ox + 5.5, y: oy + yt + 0.5 }, { x: ox + 5.5, y: oy + yt - 0.5 }, { x: ox + 5.5, y: oy + 2.5 }]
    for (const c of clog) fill(c.x, c.y, "coal", [1, 2])
    const found = cloggedBelts(s, a.force, layout, "smelt", "in-ore")
    const at = found.map((c) => `${c.spec.x},${c.spec.y}`).sort()
    const want = clog.map((c) => `${c.x},${c.y}`).sort()
    assert(serpent.line(at) === serpent.line(want), `clogged ${serpent.line(at)}, want ${serpent.line(want)}`)
    assert(found.every((c) => belts.indexOf(c.spec) >= 0 || c.spec.owner === m.id), "the clogged pieces are the module's")
    // Coal is the fuel port's own item: from there nothing is clogged.
    assert(cloggedBelts(s, a.force, layout, "smelt", "in-fuel").length === 0, "the fuel port's own item clogs nothing")
    // The crew picks them up (their items go with them); placed again, they are empty and nothing is clogged.
    for (const c of found) c.entity.destroy()
    const d = applyDiff(s, a, [], found.map((c) => c.spec), {})
    assert(d.failed.length === 0, `ghosts: ${d.failed.join("; ")}`)
    revive(d.ghosts)
    for (const c of clog) assert(beltAt(c.x, c.y).get_transport_line(1).get_item_count() + beltAt(c.x, c.y).get_transport_line(2).get_item_count() === 0, `belt at ${c.x},${c.y} empty`)
    assert(cloggedBelts(s, a.force, layout, "smelt", "in-ore").length === 0, "nothing clogged after the flush")
  })

  test("B107/B344: on a head-fed column, coal filling both lanes of the centre belt below the head merge is found and flushed", () => {
    // Codex review (B344): the head merge (ore from the east, coal from the west onto the south-flowing centre belt at
    // (5, 1)) curves while one of its feeds is missing, and the other input then takes both lanes.
    const lab = createLab(64)
    const a = faction(lab, "clog-head", 30, 0)
    const s = lab.surface
    const { layout } = smeltingLab(lab, a.force)
    const m = findModule(layout, "smelt")!
    assert(m.def.params?.headFed === 1, "a head-fed column")
    const beltAt = (x: number, y: number) => s.find_entities_filtered({ name: "transport-belt", position: { x, y }, force: a.force })[0]
    const fill = (x: number, y: number, item: string, lines: number[]) => {
      const b = beltAt(x, y)
      assert(b !== undefined, `a belt at ${x},${y}`)
      for (const li of lines) for (let k = 0; k < 4; k++) b.get_transport_line(li).insert_at_back({ name: item, count: 1 })
    }
    const ox = m.origin.x
    const oy = m.origin.y
    // The normal state: coal on its port, ore on one lane and coal on the other of the centre belt (a south-flowing
    // belt's left lane is its east side: the ore's).
    fill(ox + 4.5, oy + 0.5, "coal", [1, 2])
    fill(ox + 5.5, oy + 3.5, "iron-ore", [1])
    fill(ox + 5.5, oy + 3.5, "coal", [2])
    assert(cloggedBelts(s, a.force, layout, "smelt", "in-ore").length === 0, "a clean column has no clogged belt")
    const clog = [{ x: ox + 5.5, y: oy + 1.5 }, { x: ox + 5.5, y: oy + 2.5 }]
    for (const c of clog) fill(c.x, c.y, "coal", [1, 2])
    const found = cloggedBelts(s, a.force, layout, "smelt", "in-ore")
    const at = found.map((c) => `${c.spec.x},${c.spec.y}`).sort()
    const want = clog.map((c) => `${c.x},${c.y}`).sort()
    assert(serpent.line(at) === serpent.line(want), `clogged ${serpent.line(at)}, want ${serpent.line(want)}`)
    for (const c of found) c.entity.destroy()
    const d = applyDiff(s, a, [], found.map((c) => c.spec), {})
    assert(d.failed.length === 0, `ghosts: ${d.failed.join("; ")}`)
    revive(d.ghosts)
    assert(cloggedBelts(s, a.force, layout, "smelt", "in-ore").length === 0, "nothing clogged after the flush")
  })

  test("B124: a foreign item on a module's input belt or on the edge's route is found; the route's own item is not", () => {
    // Soak m7c-cont8 seed 11 (min 720): iron plates on an iron smelter's ore belt, iron ore and plates stranded on coal
    // lanes with no source upstream. Nothing takes them off, 122 furnaces sat blocked and every repair said "nothing missing".
    const lab = createLab(64)
    const a = faction(lab, "foul", 30, 0)
    const s = lab.surface
    const { layout, ghosts } = smeltingLab(lab, a.force)
    revive(ghosts)
    const m = findModule(layout, "smelt")!
    const beltAt = (x: number, y: number) => s.find_entities_filtered({ type: "transport-belt", position: { x, y }, force: a.force })[0]
    const fill = (x: number, y: number, item: string, lines: number[]) => {
      const b = beltAt(x, y)
      for (const li of lines) for (let k = 0; k < 2; k++) b.get_transport_line(li).insert_at_back({ name: item, count: 1 })
    }
    const route = [routeId("route:ore")]
    const steps = partEntities(layout, { modules: [], routes: route, poles: [] }).filter((e) => e.name === "transport-belt")
    assert(steps.length > 6, `${steps.length} route belts`)
    for (const st of [steps[2], steps[4]]) fill(st.x, st.y, "iron-ore", [1, 2])
    fill(m.origin.x + 5.5, m.origin.y + 3.5, "coal", [1])
    fill(m.origin.x + 5.5, m.origin.y + 3.5, "iron-ore", [2])
    assert(cloggedBelts(s, a.force, layout, "smelt", "in-ore", route).length === 0, "the route's own item and the module's inputs are no foreign items")
    // Coal on one lane of an empty route belt (an ore route), iron plates on one lane of the central (input) belt.
    fill(steps[3].x, steps[3].y, "coal", [1])
    fill(m.origin.x + 5.5, m.origin.y + 2.5, "iron-plate", [2])
    const found = cloggedBelts(s, a.force, layout, "smelt", "in-ore", route)
    const at = found.map((c) => `${c.spec.owner}@${c.spec.x},${c.spec.y}`).sort()
    const want = [`route:ore@${steps[3].x},${steps[3].y}`, `smelt@${m.origin.x + 5.5},${m.origin.y + 2.5}`].sort()
    assert(serpent.line(at) === serpent.line(want), `fouled ${serpent.line(at)}, want ${serpent.line(want)}`)
    // Without the edge's routes only the module's belt is looked at.
    assert(cloggedBelts(s, a.force, layout, "smelt", "in-ore").length === 1, "module belt only")
  })

  test("B125: a merge splitter set to its item and trunk side sends nothing out of its branch side", () => {
    // Seed 11 (m7c-cont10): an iron-plate merge splitter's branch-side output faced a coal route; half the plates went
    // onto the coal line and stopped the smelters' fuel.
    const lab = createLab(24)
    const a = faction(lab, "merge-splitter", 30, 0)
    const s = lab.surface
    const x0 = math.floor(lab.origin.x)
    const y0 = math.floor(lab.origin.y)
    // Trunk at x0, branch at x0+1, both flowing north (planner dir 0): the trunk is on the splitter's left.
    const ms = { x: x0, y: y0, dir: 0, x2: x0 + 1, y2: y0 }
    assert(mergeTrunkSide(ms) === "left", "trunk side left")
    assert(mergeTrunkSide({ x: x0 + 1, y: y0, dir: 0, x2: x0, y2: y0 }) === "right", "trunk side right")
    assert(mergeTrunkSide({ x: x0, y: y0, dir: 1, x2: x0, y2: y0 + 1 }) === "left", "east-facing: trunk north is left")
    const layout = newLayout()
    layout.routes["route:m"] = { id: routeId("route:m"), item: "iron-plate", mergeSplitter: ms, steps: [], tiles: [] } as never
    layout.routeOrder.push(routeId("route:m"))
    s.create_entity({ name: "splitter", position: { x: x0 + 1, y: y0 + 0.5 }, direction: 0 as never, force: a.force })
    for (const dx of [0, 1]) for (const dy of [1, 2, -1, -2, -3]) s.create_entity({ name: "transport-belt", position: { x: x0 + dx + 0.5, y: y0 + dy + 0.5 }, direction: 0 as never, force: a.force })
    assert(tuneMergeSplitters(s, a.force, layout) === 1, "one splitter set")
    assert(tuneMergeSplitters(s, a.force, layout) === 0, "already set")
    const feed = s.find_entities_filtered({ type: "transport-belt", position: { x: x0 + 1.5, y: y0 + 2.5 } })[0]
    let t = 0
    async(600)
    on_tick(() => {
      t++
      if (t < 40) for (const li of [1, 2]) feed.get_transport_line(li).insert_at_back({ name: "iron-plate", count: 1 })
      if (t < 300) return
      let trunk = 0
      let branch = 0
      for (const dy of [-1, -2, -3]) {
        trunk += s.find_entities_filtered({ type: "transport-belt", position: { x: x0 + 0.5, y: y0 + dy + 0.5 } })[0].get_item_count()
        branch += s.find_entities_filtered({ type: "transport-belt", position: { x: x0 + 1.5, y: y0 + dy + 0.5 } })[0].get_item_count()
      }
      assert(trunk > 0, `plates on the trunk side (${trunk})`)
      assert(branch === 0, `no plate out of the branch side (${branch})`)
      done()
      return false
    })
  })

  test("B573: a growth or repair lays no pipe beside an old one that waits for pick-up", () => {
    const lab = createLab(24)
    const a = faction(lab, "pipe-beside", 30, 0)
    const s = lab.surface
    const x = math.floor(lab.origin.x) + 0.5
    const y = math.floor(lab.origin.y) + 0.5
    const old = s.create_entity({ name: "pipe", position: { x, y }, force: a.force })!
    const job = addClearJob(a, old)
    const add = [{ name: "pipe", x: x + 1, y, dir: 0, owner: "route:x" }] as never
    const first = applyDiff(s, a, [], add, {})
    assert(first.failed.length === 1 && first.ghosts.length === 0, `it waits (${first.failed.join("; ")})`)
    assert(first.clearJobs.length === 1 && first.clearJobs[0] === job, "for that pick-up")
    old.destroy()
    const then = applyDiff(s, a, [], add, {})
    assert(then.failed.length === 0 && then.ghosts.length === 1, `then it is laid (${then.failed.join("; ")})`)
  })

  test("B590: a splitter left inside a line is filtered when its open output faces another item's line, not a line it feeds", () => {
    // rpoles95 seed 2229258: a retired line's successor kept the join's splitter; coal ran into the circuit line past it.
    const lab = createLab(24)
    const a = faction(lab, "inner-fork", 30, 0)
    const s = lab.surface
    const x0 = math.floor(lab.origin.x)
    const y0 = math.floor(lab.origin.y)
    const layout = newLayout()
    const steps = [{ kind: "belt", x: x0 + 1, y: y0 + 1, dir: 0 }, { kind: "splitter", x: x0, y: y0, dir: 0, x2: x0 + 1, y2: y0 }, { kind: "belt", x: x0, y: y0 - 1, dir: 0 }]
    layout.routes["route:coal"] = { id: routeId("route:coal"), item: "coal", steps, tiles: [] } as never
    layout.routes["route:other"] = { id: routeId("route:other"), item: "electronic-circuit", steps: [], tiles: [] } as never
    layout.routeOrder.push(routeId("route:coal"), routeId("route:other"))
    layout.routeOcc[tkey(x0 + 1, y0 - 1)] = routeId("route:other")
    const sp = s.create_entity({ name: "splitter", position: { x: x0 + 1, y: y0 + 0.5 }, direction: 0 as never, force: a.force })!
    s.create_entity({ name: "transport-belt", position: { x: x0 + 1.5, y: y0 - 0.5 }, direction: 4 as never, force: a.force })
    assert(tuneMergeSplitters(s, a.force, layout) === 1, "the circuit line is kept free of coal")
    assert((sp.splitter_output_priority as string) === "left", `priority ${sp.splitter_output_priority}`)
    layout.routes["route:other"].item = "coal"
    assert(tuneMergeSplitters(s, a.force, layout) === 1, "a coal line there is fed through the fork")
    assert(sp.splitter_filter === undefined && (sp.splitter_output_priority as string) === "none", "open again")
    layout.routes["route:other"].item = "electronic-circuit"
    layout.routes["route:coal"].steps = steps.slice(1) as never
    layout.routes["route:coal"].tapOf = routeId("route:other")
    assert(tuneMergeSplitters(s, a.force, layout) === 0, "a tap's own splitter stays open on both sides")
  })

  test("B626: a splitter is filtered as it is placed when a line of another item is planned past its open output", () => {
    // norep9 seed 7718665: the filter came once the sulfur belt stood; coal was on it by then.
    const lab = createLab(24)
    const a = faction(lab, "planned-fork", 30, 0)
    const s = lab.surface
    const x0 = math.floor(lab.origin.x)
    const y0 = math.floor(lab.origin.y)
    const layout = newLayout()
    const steps = [{ kind: "belt", x: x0 + 1, y: y0 + 1, dir: 0 }, { kind: "splitter", x: x0, y: y0, dir: 0, x2: x0 + 1, y2: y0 }, { kind: "belt", x: x0, y: y0 - 1, dir: 0 }]
    layout.routes["route:coal"] = { id: routeId("route:coal"), item: "coal", steps, tiles: [] } as never
    layout.routes["route:other"] = { id: routeId("route:other"), item: "sulfur", steps: [], tiles: [] } as never
    layout.routeOrder.push(routeId("route:coal"), routeId("route:other"))
    layout.routeOcc[tkey(x0 + 1, y0 - 1)] = routeId("route:other")
    const had = storage.factories
    storage.factories = { [a.name]: { layout } } as never
    // The event a crew member's placement raises runs `onSplitterBuilt`; no belt stands past the output yet.
    const sp = s.create_entity({ name: "splitter", position: { x: x0 + 1, y: y0 + 0.5 }, direction: 0 as never, force: a.force, raise_built: true })!
    storage.factories = had
    const fl: unknown = sp.splitter_filter
    const have = typeof fl === "string" ? fl : (fl as { name?: string } | undefined)?.name
    assert(have === "coal" && (sp.splitter_output_priority as string) === "left", `coal stays on its line: ${have}, ${sp.splitter_output_priority}`)
    delete layout.routeOcc[tkey(x0 + 1, y0 - 1)]
    assert(tuneMergeSplitters(s, a.force, layout) === 1 && sp.splitter_filter === undefined, "nothing planned there: the dead output backs up (B129)")
  })

  test("B129: a merge splitter whose branch-side outlet is dead gets no filter", () => {
    // Seed 11 (m7c-cont12): the branch-side outlet had no belt. B125's filter sent every non-route item to that dead
    // side, where coal stuck for good. A dead outlet must back up instead, so the splitter sends everything down the
    // trunk; a live outlet still gets the filter (B125).
    const lab = createLab(24)
    const a = faction(lab, "merge-dead", 30, 0)
    const s = lab.surface
    const x0 = math.floor(lab.origin.x)
    const y0 = math.floor(lab.origin.y)
    const ms = { x: x0, y: y0, dir: 0, x2: x0 + 1, y2: y0 }
    assert(mergeBranchOutlet(ms).x === x0 + 1, "branch outlet x")
    assert(mergeBranchOutlet(ms).y === y0 - 1, "branch outlet y")
    const layout = newLayout()
    layout.routes["route:m"] = { id: routeId("route:m"), item: "iron-plate", mergeSplitter: ms, steps: [], tiles: [] } as never
    layout.routeOrder.push(routeId("route:m"))
    const sp = s.create_entity({ name: "splitter", position: { x: x0 + 1, y: y0 + 0.5 }, direction: 0 as never, force: a.force })!
    sp.splitter_filter = { name: "iron-plate" } as never
    sp.splitter_output_priority = "left"
    assert(tuneMergeSplitters(s, a.force, layout) === 1, "the stale filter on a dead outlet is cleared")
    assert(sp.splitter_filter === undefined, "no filter")
    assert((sp.splitter_output_priority as string) === "none", "no output priority")
    assert(tuneMergeSplitters(s, a.force, layout) === 0, "already clear")
    s.create_entity({ name: "transport-belt", position: { x: x0 + 1.5, y: y0 - 0.5 }, direction: 0 as never, force: a.force })
    assert(tuneMergeSplitters(s, a.force, layout) === 1, "a live branch outlet gets the filter")
    const fl: unknown = sp.splitter_filter
    const have = typeof fl === "string" ? fl : (fl as { name?: string } | undefined)?.name
    assert(have === "iron-plate", `filter ${have}`)
    assert((sp.splitter_output_priority as string) === "left", "trunk side priority")
  })

  test("P135: a built tap splitter gives priority to the side that goes first, also where a merge stood before", () => {
    const lab = createLab(24)
    const f = faction(lab, "tap-first", 30, 0)
    const x = math.floor(lab.origin.x)
    const y = math.floor(lab.origin.y)
    const sp = lab.surface.create_entity({ name: "splitter", position: { x: x + 1, y: y + 0.5 }, direction: 0 as never, force: f.force })!
    const tap = { x, y, dir: 0, x2: x + 1, y2: y }
    const side = (): string => sp.splitter_output_priority as string
    assert(tuneTapSplitters(lab.surface, f.force, [{ ...tap, first: "tap" }]) === 1 && side() === "right", `the tap leaves on the right: ${side()}`)
    assert(tuneTapSplitters(lab.surface, f.force, [{ ...tap, first: "tap" }]) === 0, "already set")
    assert(tuneTapSplitters(lab.surface, f.force, [{ ...tap, first: "trunk" }]) === 1 && side() === "left", `the trunk: ${side()}`)
    sp.splitter_filter = { name: "iron-plate" } as never
    assert(tuneTapSplitters(lab.surface, f.force, [{ ...tap, merge: true }]) === 0 && sp.splitter_filter !== undefined, "a line merges here: left alone")
    assert(tuneTapSplitters(lab.surface, f.force, [tap]) === 1 && sp.splitter_filter === undefined && side() === "none", "a left-over filter goes; an even split")
  })

  test("B126: a branch's merge splitter on the edge's trunk holding a foreign item is found", () => {
    // m7c-cont12 seed 11, minute 780: coal stranded in a merge splitter owned by the branch route held the trunk's ore
    // lane; the trunk edge's repairs only looked at the trunk's own pieces and said "nothing missing".
    const lab = createLab(24)
    const a = faction(lab, "merge-clog", 30, 0)
    const s = lab.surface
    const x0 = math.floor(lab.origin.x)
    const y0 = math.floor(lab.origin.y)
    const layout = newLayout()
    const base = { item: "iron-ore", spans: [], belt: "transport-belt", underground: "underground-belt", splitter: "splitter", length: 3, undergrounds: 0, cost: 1, ripped: 0 }
    const trunkSteps = [
      { kind: "belt" as const, x: x0, y: y0 + 1, dir: 0 },
      { kind: "belt" as const, x: x0, y: y0, dir: 0 },
      { kind: "belt" as const, x: x0, y: y0 - 1, dir: 0 },
    ]
    const trunk = { ...base, id: routeId("route:t"), conn: connectionId("t"), to: { module: moduleId("x"), port: "in" }, steps: trunkSteps, tiles: trunkSteps.map((st) => tkey(st.x, st.y)) }
    const ms = { x: x0, y: y0, dir: 0, x2: x0 + 1, y2: y0 }
    const branchSteps = [
      { kind: "belt" as const, x: x0 + 1, y: y0 + 1, dir: 0 },
      { kind: "splitter" as const, ...ms },
    ]
    const branch = { ...base, id: routeId("route:b"), conn: connectionId("b"), to: { module: moduleId("x"), port: "in" }, mergeSplitter: ms, steps: branchSteps, tiles: [tkey(x0 + 1, y0 + 1), tkey(x0 + 1, y0)] }
    for (const r of [trunk, branch]) {
      layout.routes[r.id] = r as never
      layout.routeOrder.push(r.id)
    }
    const sp = s.create_entity({ name: "splitter", position: { x: x0 + 1, y: y0 + 0.5 }, direction: 0 as never, force: a.force })!
    for (const [dx, dy] of [[0, 1], [1, 1], [0, -1]]) s.create_entity({ name: "transport-belt", position: { x: x0 + dx + 0.5, y: y0 + dy + 0.5 }, direction: 0 as never, force: a.force })
    let found = cloggedBelts(s, a.force, layout, "x", "in", [trunk.id])
    assert(found.length === 0, `a clean splitter is no clog (${found.length})`)
    sp.get_transport_line(2).insert_at_back({ name: "coal", count: 1 })
    found = cloggedBelts(s, a.force, layout, "x", "in", [trunk.id])
    assert(found.length === 1 && found[0].entity === sp, `the branch's splitter holding coal is found (${found.length})`)
  })

  test("B95: an own underground between a route's underground pair, facing its flow, is an intruder to pick up", () => {
    // Sweep 3e1c4d7 seed 4819313: an old route's underground stood between a new pair's ends on the same line. The
    // entrance paired with it, the ore surfaced short of the port, and every repair said "nothing missing".
    const lab = createLab(32)
    const a = faction(lab, "intruder", 30, 0)
    const s = lab.surface
    const x0 = math.floor(lab.origin.x) + 4
    const y0 = math.floor(lab.origin.y) + 4
    const layout = newLayout()
    const steps = [
      { kind: "ug-in" as const, x: x0, y: y0, dir: 1 },
      { kind: "ug-out" as const, x: x0 + 5, y: y0, dir: 1 },
    ]
    const r = { id: routeId("route:ug"), conn: connectionId("ug"), item: "iron-ore", to: { module: moduleId("x"), port: "in" }, steps, tiles: [tkey(x0, y0), tkey(x0 + 5, y0)], spans: [], belt: "transport-belt", underground: "underground-belt", splitter: "splitter", length: 6, undergrounds: 1, cost: 1, ripped: 0 }
    layout.routes[r.id] = r as never
    layout.routeOrder.push(r.id)
    s.create_entity({ name: "underground-belt", position: { x: x0 + 0.5, y: y0 + 0.5 }, direction: 4 as never, type: "input", force: a.force })
    s.create_entity({ name: "underground-belt", position: { x: x0 + 5.5, y: y0 + 0.5 }, direction: 4 as never, type: "output", force: a.force })
    const across = s.create_entity({ name: "underground-belt", position: { x: x0 + 2.5, y: y0 + 0.5 }, direction: 8 as never, type: "input", force: a.force })!
    let check = checkBuild(s, a.force, layout, { modules: [], routes: [r.id], poles: [] })
    assert(check.intruders.length === 0, `an underground across the line is no intruder (${check.intruders.length})`)
    across.destroy()
    const intruder = s.create_entity({ name: "underground-belt", position: { x: x0 + 3.5, y: y0 + 0.5 }, direction: 4 as never, type: "output", force: a.force })!
    check = checkBuild(s, a.force, layout, { modules: [], routes: [r.id], poles: [] })
    assert(check.missing.length === 0, `the pair stands (${check.missing.length} missing)`)
    assert(check.intruders.length === 1 && check.intruders[0] === intruder, `the underground inside the span (${check.intruders.length})`)
    // B306 (b305 seed 44444, 10 h): a replaced route's underground *ghost* inside the span takes the pairing too.
    intruder.destroy()
    const ghost = s.create_entity({ name: "entity-ghost", inner_name: "underground-belt", position: { x: x0 + 3.5, y: y0 + 0.5 }, direction: 4 as never, type: "output", force: a.force })!
    const belt = s.create_entity({ name: "entity-ghost", inner_name: "transport-belt", position: { x: x0 + 2.5, y: y0 + 0.5 }, direction: 4 as never, force: a.force })!
    check = checkBuild(s, a.force, layout, { modules: [], routes: [r.id], poles: [] })
    assert(check.intruders.length === 1 && check.intruders[0] === ghost, `the underground ghost inside the span (${check.intruders.length})`)
    ghost.destroy()
    belt.destroy()
  })

  test("M7c.8: a branch's check takes in a merge splitter onto it, unbuilt over the branch's own old belt", () => {
    // Seed 11 (min 780): an ore branch's every piece stood, but a merge splitter onto it stood unbuilt over its belt, so
    // the branch was cut and every repair of its edge said "nothing missing".
    const lab = createLab(32)
    const a = faction(lab, "merge", 30, 0)
    const s = lab.surface
    const x0 = math.floor(lab.origin.x) + 4
    const y0 = math.floor(lab.origin.y) + 4
    const layout = newLayout()
    const route = (id: string, steps: { kind: "belt" | "splitter"; x: number; y: number; dir: number; x2?: number; y2?: number }[], tiles: number[], extra: Record<string, unknown>) => {
      const r = { id: routeId(id), conn: connectionId(id), item: "iron-ore", to: { module: moduleId("x"), port: "in" }, steps, tiles, spans: [], belt: "transport-belt", underground: "underground-belt", splitter: "splitter", length: steps.length, undergrounds: 0, cost: 1, ripped: 0, ...extra }
      layout.routes[r.id] = r as never
      layout.routeOrder.push(r.id)
      return r
    }
    const aSteps: { kind: "belt"; x: number; y: number; dir: number }[] = []
    const aTiles: number[] = []
    for (let i = 0; i < 6; i++) {
      aSteps.push({ kind: "belt", x: x0 + i, y: y0, dir: 1 })
      aTiles.push(tkey(x0 + i, y0))
    }
    const branch = route("route:branch", aSteps, aTiles, {})
    const ms = { x: x0 + 3, y: y0, dir: 1, x2: x0 + 3, y2: y0 + 1 }
    route("route:merge", [{ kind: "belt", x: x0 + 2, y: y0 + 1, dir: 1 }, { kind: "splitter", ...ms }], [tkey(x0 + 2, y0 + 1), tkey(x0 + 3, y0 + 1)], { mergeSplitter: ms })
    // A tap of the same provider: its splitter sits on the branch and its belt hangs off it. A repo of a shared trunk
    // must rebuild it; the merge's own belt above belongs to another edge.
    const tap = route("route:tap", [{ kind: "splitter", x: x0 + 4, y: y0, dir: 1, x2: x0 + 4, y2: y0 + 1 }, { kind: "belt", x: x0 + 4, y: y0 + 1, dir: 1 }], [tkey(x0 + 4, y0), tkey(x0 + 4, y0 + 1)], { tapOf: routeId("route:branch") })
    // Every belt of the branch stands, the one under the merge splitter too; the splitter is missing.
    for (let i = 0; i < 6; i++) s.create_entity({ name: "transport-belt", position: { x: x0 + i + 0.5, y: y0 + 0.5 }, direction: 4 as never, force: a.force })
    // The merge route's own belt off the branch is missing too: not the branch's to repair.
    const own = checkBuild(s, a.force, layout, { modules: [], routes: [branch.id], poles: [] })
    assert(own.missing.length === 0 && own.stale.length === 0, `the branch alone: nothing missing (${own.missing.length} missing, ${own.stale.length} stale)`)
    const rc = routeCheck(layout, [branch.id])
    assert(rc.routes.length === 3, `the tap and merge routes join the check (${rc.routes.length})`)
    const check = checkBuild(s, a.force, layout, { modules: [], routes: rc.routes, poles: [] }, rc.only)
    assert(check.stale.length === 2 && check.stale.some((x) => x.spec.name === "splitter"), `the merge and tap splitters over the old belt (${check.stale.length} stale: ${check.stale.map((x) => x.spec.name).join(",")})`)
    assert(check.missing.length === 1 && check.missing[0].owner === tap.id, `the tap's belt is repaired with the trunk (${check.missing.length} missing: ${check.missing.map((x) => `${x.owner}@${x.x},${x.y}`).join(",")})`)
    assert(!check.missing.some((x) => x.owner === "route:merge"), "the merge route's own belt off the branch is not checked")
    // B407 (rx12 seed 8646103): an edge fed by a tap of the tap lists its own route and the tap, not the trunk above. A
    // hole in that trunk is found from there too.
    const leaf = route("route:leaf", [{ kind: "belt", x: x0 + 5, y: y0 + 1, dir: 1 }], [tkey(x0 + 5, y0 + 1)], { tapOf: tap.id })
    s.find_entities_filtered({ name: "transport-belt", position: { x: x0 + 0.5, y: y0 + 0.5 }, force: a.force })[0].destroy()
    const up = routeCheck(layout, [leaf.id])
    const holes = checkBuild(s, a.force, layout, { modules: [], routes: up.routes, poles: [] }, up.only).missing
    assert(holes.some((x) => x.owner === branch.id && x.x === x0 + 0.5), `the trunk's hole is found (${holes.map((x) => `${x.owner}@${x.x},${x.y}`).join(",")})`)
  })

  test("a module whose ground another force took is given up: built entities deconstructed, parts dropped", () => {
    const lab = createLab(64)
    const a = faction(lab, "module", 30, 0)
    const s = lab.surface
    const { layout, ghosts } = smeltingLab(lab, a.force)
    revive(ghosts)
    // The smelter column's ground: pretend it was still ghosts, and another force built on one of its tiles.
    const m = findModule(layout, moduleId("smelt"))!
    for (const e of s.find_entities_filtered({ force: a.force, area: { left_top: { x: m.rect.x, y: m.rect.y }, right_bottom: { x: m.rect.x + m.rect.w, y: m.rect.y + m.rect.h } } })) {
      if (e.type === "furnace") {
        const p = e.position
        e.destroy()
        s.create_entity({ name: "entity-ghost", inner_name: "stone-furnace", position: p, force: a.force })
      }
    }
    const furnaceGhost = s.find_entities_filtered({ ghost_name: "stone-furnace", force: a.force })[0]
    const fp = furnaceGhost.position
    furnaceGhost.destroy()
    s.create_entity({ name: "stone-furnace", position: fp, force: FOREIGN_FORCE })
    const check = checkBuild(s, a.force, layout, allParts(layout))
    log(`[conflict] module check: ${serpent.line(check.conflicts)}`)
    assert(check.conflicts.some((c) => c.kind === "module" && c.id === "smelt"), `conflict ${serpent.line(check.conflicts)}`)
    // Inside the footprint only: a head-fed column's route enters beside it, and its pieces count below (B344).
    const builtBefore = s.find_entities_filtered({ force: a.force, area: { left_top: { x: m.rect.x, y: m.rect.y }, right_bottom: { x: m.rect.x + m.rect.w, y: m.rect.y + m.rect.h } } }).filter((e) => e.type !== "entity-ghost").length
    const r = abandonParts(s, a, layout, { modules: [moduleId("smelt")], routes: [], poles: [] })
    log(`[conflict] abandoned: ${r.clearJobs.length} clear jobs, routes ${r.routes.join(",")}, ${r.tiles.length} tiles`)
    assert(findModule(layout, moduleId("smelt")) === undefined, "module left the layout")
    assert(layout.routes["route:ore"] === undefined, "its route left the layout")
    assert(s.find_entities_filtered({ type: "entity-ghost", force: a.force }).length === 0, "its ghosts are gone")
    // Every built entity of the module and of the route into it gets a clear job (the crew deconstructs it).
    const routeBuilt = ghosts.length
    assert(r.clearJobs.length >= builtBefore + routeBuilt - 2, `clear jobs ${r.clearJobs.length}, built module entities ${builtBefore}, route pieces ${routeBuilt}`)
    for (const id of r.clearJobs) {
      const target = (a.board.jobs[id].payload as { target?: LuaEntity }).target
      assert(target !== undefined && target.valid && target.force.name === a.force, "clear job targets an own entity")
    }
  })

  test("B19: a new consumer taps a built route: the crew picks up the belt, builds the splitter, both routes connect", () => {
    tapRoute("b19-tap", false)
  })

  // B415 (rx12 seed 5581724): the swap that sets the splitter over the trunk's belt fails: the belt is picked up and the
  // splitter ghosted, as before the swap existed.
  test("B415: a tap whose in-place swap fails is still built", () => {
    tapRoute("b415-tap-fallback", false, false, false, true)
  })

  // B504 (xx95fix seeds 3333, 44444): the same for a merge: a second provider joining the line that feeds a consumer.
  test("B504: a provider that merges onto a built route sets its splitter over the belt; the route is never cut", () => {
    mergeRoute("b504-merge", false)
  })

  test("B504: a merge whose in-place swap fails is still built", () => {
    mergeRoute("b504-merge-fallback", true)
  })

  // B441 (mf23 seed 222 g165): the belt under the tap's splitter was deferred until every tier swap of the build was done, and
  // with it all the build's new pieces (3.9 h). With no fast belt in stock the swaps stay open: the tap is built regardless.
  test("B441: a tap on a line whose belts wait for their tier swaps is built before those swaps", () => {
    tapRoute("b441-tap", false, false, false, false, true)
  })

  // B69 (soak vps-d66 seed 5387208): the tapped route's belt was still another build's ghost when the tap was stamped;
  // the splitter ghost could not go over it and the build finished without its tap.
  test("B69: a tap on a belt another build has not placed yet waits for it, picks it up, then builds the splitter", () => {
    tapRoute("b69-tap", true)
  })

  // B102 (sweep 628fa29 seed 1264816): a production goal that gave up its location dropped its tap of a kept trunk; the
  // splitter was picked up and nothing put the trunk's belt back, so cluster 2's ore stopped there for 300 game-min.
  test("B102: abandoning a tap's consumer picks up the splitter and puts the tapped route's belt back", () => {
    tapRoute("b102-tap", false, true)
  })

  test("B519: when the belt cannot be swapped in over a dropped tap's splitter, the splitter is picked up and the belt placed", () => {
    tapRoute("b519-tap", false, true, false, true)
  })

  // B158: the other direction. A tap is a dependent of the trunk it hangs off, so abandoning the trunk's consumer must
  // take the tap's world pieces too, not only its plan entry.
  test("B158: abandoning a trunk's consumer takes its tap's built pieces with it", () => {
    tapRoute("b158-trunk-tap", false, false, true)
  })

  // fx1 seed 11 (g85): a retired mine's feed belts, queued for pickup, walled a smelter's only port approach for three
  // 25-game-min searches. Own belt pieces with an open clear job read as clearable ground in the faction's view.
  test("fx1 seed 11: own belts queued for pickup are clearable ground for the planner", () => {
    const lab = createLab(16)
    const a = faction(lab, "leaving", -6, 6)
    const s = lab.surface
    const x = math.floor(at(lab, 0, 0).x)
    const y = math.floor(at(lab, 0, 0).y)
    const going = s.create_entity({ name: "transport-belt", position: { x: x + 0.5, y: y + 0.5 }, direction: defines.direction.north, force: a.force })!
    s.create_entity({ name: "transport-belt", position: { x: x + 1.5, y: y + 0.5 }, direction: defines.direction.north, force: a.force })
    // Review: OWN only where the two belts stand, FREE elsewhere (an all-OWN base made the "staying" check vacuous).
    const base = { block: (_: void, bx: number, by: number) => (by === y && (bx === x || bx === x + 1) ? OWN : FREE), ore: () => undefined } as unknown as TerrainView
    const before = claimView(a.name, s.name, base, true, true)
    assert(before.block(x, y) === OWN && before.block(x + 1, y) === OWN, `built own belts are walls (${before.block(x, y)}, ${before.block(x + 1, y)})`)
    addClearJob(a, going)
    const view = claimView(a.name, s.name, base, true, true)
    assert(view.block(x, y) === TREE, `a belt being picked up is clearable (${view.block(x, y)})`)
    assert(view.block(x + 1, y) === OWN, "a belt staying is still a wall")
    assert(claimView(a.name, s.name, base).block(x, y) === OWN, "outside a plan's view (growths, reroutes) it stays a wall")
  })

  // B439 (mf23 seed 6666666, 2.65 h): a coal belt had crossed the copper smelter's empty margin ring; once it was gone the
  // ring read as a wall, no new belt could reach the iron smelter and it was torn down.
  test("B439: a built module's empty margin ring is open to the faction's belts and to nothing else", () => {
    const lab = createLab(24)
    const a = faction(lab, "ring", -10, 10)
    const layout = newLayout()
    const m = place(layout, "smelt", "smelter-column", { recipe: "iron-plate", furnaces: 4 }, { x: math.floor(lab.origin.x) - 4, y: math.floor(lab.origin.y) - 6 })
    ;(storage.factories ??= {})[a.name] = { layout } as never
    a.brain!.reserved = {}
    for (const k of factoryReserveTiles(layout)) a.brain!.reserved[k] = true
    const held = tkey(m.rect.x - 9, m.rect.y)
    a.brain!.reserved[held] = true
    const base = { block: () => FREE, ore: () => undefined } as unknown as TerrainView
    const view = claimView(a.name, lab.surface.name, base, true, true)
    const rings = layoutMargins(layout)
    let open = 0
    for (const [k0] of pairs(rings)) {
      const k = k0 as number
      if (layout.occ[k] !== undefined || layout.reserved[k] !== undefined) continue
      open++
      assert(view.block(keyX(k), keyY(k)) === OWN, "a wall to placement, poles and pipes")
      assert(view.belt!(keyX(k), keyY(k)) === FREE, "open to a belt")
    }
    assert(open > 0, "the module has empty ring tiles")
    assert(view.belt!(keyX(held), keyY(held)) === OWN, "ground reserved for something else stays a wall")
    delete storage.factories![a.name]
  })

  // B423 (nx16 seed 1212121, 5.88 h): the check ran while the belts of the module just given up still stood.
  test("B423: belts queued for pickup do not wall in the modules they fed", () => {
    const lab = createLab(40)
    const a = faction(lab, "chain", -30, 30)
    const s = lab.surface
    const layout = newLayout()
    const m = place(layout, "smelt", "smelter-column", { recipe: "iron-plate", furnaces: 4 }, { x: math.floor(lab.origin.x) - 4, y: math.floor(lab.origin.y) - 6 })
    // Belts all round it, too deep for an underground to pass.
    const belts: LuaEntity[] = []
    const r = m.rect
    for (let x = r.x - 10; x < r.x + r.w + 10; x++) {
      for (let y = r.y - 10; y < r.y + r.h + 10; y++) {
        if (x >= r.x - 2 && x < r.x + r.w + 2 && y >= r.y - 2 && y < r.y + r.h + 2) continue
        const b = s.create_entity({ name: "transport-belt", position: { x: x + 0.5, y: y + 0.5 }, direction: defines.direction.north, force: a.force })
        if (b !== undefined) belts.push(b)
      }
    }
    const t = scan(lab, `conf-chain-${seq}`, a.force)
    ;(storage.terrains ??= {})[t.id] = t
    const graph = newGraph()
    addNode(graph, { id: "smelt", role: "smelt", kind: "module", lifecycle: "built" } as never)
    const f = { layout, graph, terrain: t.id } as unknown as Parameters<typeof sealedConsumers>[0]["f"]
    const had = { "smelt.in-ore": true }
    const moved = () => sealedConsumers({ faction: a, f }, ["smelt"], had).length
    assert(moved() === 1, "belts that stay wall it in")
    // B565: labs and stock rows as well, but not power, and never for a port that had no feed to lose.
    for (const kind of ["labs", "sink"]) {
      graph.nodes["smelt"].kind = kind as never
      assert(moved() === 1, `${kind} too`)
    }
    // B613 (rates609 seed 7718665, 6.6 h): the smelter whose old mine goes on feeding it was torn down in the same tick.
    a.handovers = [{ role: "old", ports: ["smelt.in-ore"], ready: [], jobs: [] }]
    assert(moved() === 0, "a port the old mine still feeds is no reason to move")
    a.handovers = [{ role: "old", ports: ["smelt.in-coal"], ready: [], jobs: [] }]
    assert(moved() === 1, "another port's old mine does not help it")
    a.handovers = undefined
    assert(sealedConsumers({ faction: a, f }, ["smelt"], {}).length === 0, "a port that never had a feed is no reason to move")
    graph.nodes["smelt"].kind = "power"
    assert(moved() === 0, "power is fed by hand (D54)")
    graph.nodes["smelt"].kind = "module"
    for (const b of belts) addClearJob(a, b)
    assert(moved() === 0, "belts being picked up do not")
    delete storage.terrains![t.id]
  })

  // B382 (fx4 seed 11, 10.1 h): repair g167's tap splitter over the coal trunk's live belt. An older live plan's layout
  // copy still listed that belt, so it read as planned and the blocker as "none": 10 rounds placed nothing.
  test("B382: the tapped belt under a tap's splitter is stale even when an older layout plans it", () => {
    const lab = createLab(24)
    const a = faction(lab, "tap-belt", -10, 10)
    const s = lab.surface
    const layout = newLayout()
    const x = math.floor(at(lab, 0, 0).x)
    const y = math.floor(at(lab, 0, 0).y)
    const north = defines.direction.north
    const trunk = s.create_entity({ name: "transport-belt", position: { x: x + 0.5, y: y + 0.5 }, direction: north, force: a.force })!
    // Every key planned: as when another live plan's older layout lists the trunk's belt on this tile.
    const everything = setmetatable({}, { __index: () => true }) as Record<string, boolean>
    const spec = { name: "splitter", x: x + 1, y: y + 0.5, dir: north, owner: "route:tap" }
    const k = ghostBlockerKind(s, a, layout, spec, () => everything)
    assert(k.kind === "stale", `the tapped belt is stale (${k.kind}, ${k.blocker ?? "-"})`)
    const d = applyDiff(s, a, [], [spec], {}, layout, () => everything)
    assert(d.failed.length === 1, `the splitter waits for the belt (${d.failed.join("; ")})`)
    let picks = 0
    for (const id of a.board.active) {
      const j = a.board.jobs[id]
      if (j.payload.kind === "clear" && j.payload.target === trunk) picks++
    }
    assert(picks === 1, `the trunk belt is queued for pickup (${picks})`)
    // A belt facing another way is not the tapped one: it is still what the older plan wants (not touched here).
    const side = s.create_entity({ name: "transport-belt", position: { x: x + 4.5, y: y + 0.5 }, direction: defines.direction.east, force: a.force })!
    const k2 = ghostBlockerKind(s, a, layout, { name: "splitter", x: x + 5, y: y + 0.5, dir: north, owner: "route:tap2" }, () => everything)
    assert(k2.kind !== "stale" || side.direction === north, `a crossing belt is not taken for the tapped one (${k2.kind})`)
  })

  // B410 (rx12 seed 3891760, 11.4 h): mine growth g93 changed a trunk belt into an underground end; an older live plan's
  // layout copy still listed the belt, so the blocker read "none" for 9 rounds and the growth was given up.
  test("B410: a belt the current layout replaced is stale even when an older layout plans it", () => {
    const lab = createLab(64)
    const a = faction(lab, "replaced-belt", 30, 0)
    const s = lab.surface
    const { layout } = smeltingLab(lab, a.force)
    const x = math.floor(lab.origin.x) + 27
    const y = math.floor(lab.origin.y) + 3
    const north = defines.direction.north
    const old = s.create_entity({ name: "transport-belt", position: { x: x + 0.5, y: y + 0.5 }, direction: north, force: a.force })!
    const id = routeId("route:grown")
    const now = newLayout()
    now.routes[id] = { ...layout.routes[routeId("route:ore")], id, steps: [{ kind: "ug-in", x, y, dir: 0 }, { kind: "ug-out", x, y: y - 4, dir: 0 }], tiles: [tkey(x, y), tkey(x, y - 4)] }
    now.routeOrder.push(id)
    now.routeOcc[tkey(x, y)] = id
    now.routeOcc[tkey(x, y - 4)] = id
    const spec = partEntities(now, { modules: [], routes: [id], poles: [] }).filter((e) => e.y === y + 0.5)[0]
    assert(spec.name === "underground-belt" && spec.ioType === "input", `the new piece is an underground entrance (${spec.name})`)
    const everything = setmetatable({}, { __index: () => true }) as Record<string, boolean>
    storage.factories ??= {}
    storage.factories[a.name] = { layout: now } as never
    const k = ghostBlockerKind(s, a, now, spec, () => everything)
    const d = applyDiff(s, a, [], [spec], {}, now, () => everything)
    // Without the new piece in the current layout, the older plan's belt stays.
    delete now.routes[id]
    const kept = ghostBlockerKind(s, a, now, spec, () => everything)
    delete storage.factories[a.name]
    assert(k.kind === "stale", `the old belt is stale (${k.kind}, ${k.blocker ?? "-"})`)
    assert(d.failed.length === 1 && d.clearJobs.length === 1, `the piece waits for the belt (${d.failed.join("; ")})`)
    let picks = 0
    for (const j of a.board.active.map((i) => a.board.jobs[i])) if (j.payload.kind === "clear" && j.payload.target === old) picks++
    assert(picks === 1, `the old belt is queued for pickup (${picks})`)
    assert(kept.kind !== "stale", `a belt only an older plan knows about is left alone (${kept.kind})`)
  })

  // B411 (rx12 seed 2229258, 9.3 h): coal mine growth g96 had picked up 116 pieces when a member's car drove over one of
  // its new tiles: "growth blocked: structure car", the growth was abandoned at once and the power plant lost its coal.
  test("B411: a crew car on a planned tile does not block the piece's ghost", () => {
    const lab = createLab(24)
    const a = faction(lab, "car-over", -10, 10)
    const s = lab.surface
    const layout = newLayout()
    const x = math.floor(at(lab, 0, 0).x) + 0.5
    const y = math.floor(at(lab, 0, 0).y) + 0.5
    const car = s.create_entity({ name: "car", position: { x, y }, force: a.force })!
    const driver = s.create_entity({ name: "character", position: { x: x + 6, y: y + 6 }, force: a.force })!
    const specs = [
      { name: "transport-belt", x, y, dir: 0, owner: "route:car" },
      { name: "electric-mining-drill", x: x + 2, y, dir: 0, owner: "n6" },
    ]
    assert(ghostBlockerKind(s, a, layout, specs[0]).kind === "structure", "an empty car stays where it is: a blocker")
    car.set_driver(driver)
    for (const e of specs) {
      const k = ghostBlockerKind(s, a, layout, e)
      assert(k.kind === "none", `${e.name}: the car is no blocker (${k.kind}, ${k.blocker ?? "-"})`)
    }
    const d = applyDiff(s, a, [], specs, {}, layout)
    assert(d.failed.length === 0 && d.ghosts.length === 2, `both ghosts stand under the car (${d.failed.join("; ")})`)
    assert(car.valid, "the car is untouched")
    // A driver left in a car keeps its force when `freeStaleForces` (lab.ts) merges it away: the game then crashes in the
    // character's update (SIGSEGV in `Character::getLootPickupDistance`).
    car.set_driver(undefined)
    driver.destroy()
    car.destroy()
  })

  // B512 (ch10fix seed 6666666, 11.1 h): "growth blocked: structure construction-robot": the only advanced-circuit row's
  // growth was given up because a robot flew over one of its tiles.
  test("B512: a robot over a planned tile does not block the piece's ghost", () => {
    const lab = createLab(24)
    const a = faction(lab, "robot-over", -10, 10)
    const s = lab.surface
    const layout = newLayout()
    const x = math.floor(at(lab, 0, 0).x) + 0.5
    const y = math.floor(at(lab, 0, 0).y) + 0.5
    const robots = ["construction-robot", "logistic-robot"].map((name, i) => s.create_entity({ name, position: { x: x + i * 3, y }, force: a.force })!)
    const specs = robots.map((_, i) => ({ name: "transport-belt", x: x + i * 3, y, dir: 0, owner: "route:robot" }))
    for (const e of specs) {
      const k = ghostBlockerKind(s, a, layout, e)
      assert(k.kind === "none", `the robot is no blocker (${k.kind}, ${k.blocker ?? "-"})`)
    }
    const d = applyDiff(s, a, [], specs, {}, layout)
    assert(d.failed.length === 0 && d.ghosts.length === 2, `both ghosts stand under the robots (${d.failed.join("; ")})`)
    for (const r of robots) assert(r.valid, "the robot is untouched")
    // B567: nor for the scan, for a ghost's strays or for another faction, by the one rule (`isPassing`).
    const tiles = specs.map((e) => tkey(math.floor(e.x), math.floor(e.y)))
    assert(foreignEntitiesOn(s, "some-other-force", tiles).every((e) => e.type === "entity-ghost"), "no structure to another faction")
    for (const g of d.ghosts) assert(strayUnder(s, a.force, {}, g).length === 0, "no stray under its ghost")
    for (const g of d.ghosts) g.destroy()
    const view = terrainView(scan(lab, `conf-robot-${seq}`, a.force))
    for (const e of specs) assert(view.block(math.floor(e.x), math.floor(e.y)) === FREE, "free ground in the scan")
  })

  test("B567: a car is in the way while it is parked, not while it is driven", () => {
    const lab = createLab(24)
    const a = faction(lab, "car-over", -10, 10)
    const s = lab.surface
    const car = s.create_entity({ name: "car", position: at(lab, 0, 0), force: a.force })!
    const key = [tkey(math.floor(car.position.x), math.floor(car.position.y))]
    assert(foreignEntitiesOn(s, "some-other-force", key).length === 1, "parked: a structure")
    const driver = s.create_entity({ name: "character", position: at(lab, 4, 0), force: a.force })!
    car.set_driver(driver)
    assert(foreignEntitiesOn(s, "some-other-force", key).length === 0, "driven: passing through")
    // Left behind because the member's pockets are full: the scan sees it again.
    const t = scan(lab, `conf-car-${seq}`, a.force)
    ;(storage.terrains ??= {})[`conf-car-${seq}`] = t
    const [cx, cy] = [math.floor(car.position.x), math.floor(car.position.y)]
    assert(terrainView(t).block(cx, cy) === FREE, "driven: free ground in the scan")
    const main = driver.get_main_inventory()!
    for (let i = 0; i < main.length; i++) main.insert({ name: "wooden-chest", count: 50 })
    leaveVehicle(driver, getConfig())
    assert(car.valid && car.get_driver() === undefined, "it stays, parked")
    while (stepTerrain(t, 100) > 0) {
      // synchronous rescan
    }
    assert(terrainView(t).block(cx, cy) === OWN, "parked: in the way again")
    delete storage.terrains![`conf-car-${seq}`]
  })

  // B568: the brain counts what the crew would take: a small holding too when nothing else has the item (B311).
  test("B568: brain and crew agree on what a small holding is worth", () => {
    const lab = createLab(24)
    const a = faction(lab, "small-stock", -10, 10)
    const chest = (x: number): LuaEntity => lab.surface.create_entity({ name: "iron-chest", position: at(lab, x, 0), force: a.force })!
    const small = chest(0)
    const large = chest(3)
    small.insert({ name: "splitter", count: 4 })
    a.supplies = [small, large].map((entity) => ({ entity, inventory: defines.inventory.chest, kind: "chest-out" as const }))
    assert((supplyStock(a, 5)["splitter"] ?? 0) === 4, "the only four splitters count")
    large.insert({ name: "splitter", count: 20 })
    assert(supplyStock(a, 5)["splitter"] === 20, "not once another chest has plenty")
    assert(takeable(a, 5).filter((h) => h.item === "splitter").map((h) => h.amount).join(",") === "20", "as the crew sees it")
    // All 20 are being fetched: the four are the only ones left to take, and the 20 still count for the job that fetches them.
    a.reservedAt = { [large.unit_number!]: { splitter: 20 } }
    assert(takeable(a, 5).filter((h) => h.item === "splitter").map((h) => h.amount).join(",") === "4", "the crew can take the four")
    assert(supplyStock(a, 5)["splitter"] === 24, `the brain counts them too (${supplyStock(a, 5)["splitter"]})`)
  })

  // B381 (fx4 seed 555555, 6.6-8.3 h): a tier rework queued 665 in-place swaps on a mine's ore routes; the layout said
  // fast while the yellow belts waited for fast belts. A repair read them as stale and picked them up, cutting the iron
  // trunk. A piece with an open swap into the planned one is that piece on its way.
  test("B381: a belt with an open swap into the planned piece is neither stale nor missing", () => {
    const lab = createLab(24)
    const a = faction(lab, "swap-pending", -10, 10)
    const s = lab.surface
    const layout = newLayout()
    const x = math.floor(at(lab, 0, 0).x) + 0.5
    const y = math.floor(at(lab, 0, 0).y) + 0.5
    const east = defines.direction.east
    const waiting = s.create_entity({ name: "transport-belt", position: { x, y }, direction: east, force: a.force })!
    const swap = addUpgradeJob(a, waiting, "fast-transport-belt")!
    const spec = { name: "fast-transport-belt", x, y, dir: east, owner: "m:swap" }
    const d = applyDiff(s, a, [], [spec], {}, layout)
    assert(d.failed.length === 0 && d.ghosts.length === 0 && d.clearJobs.length === 0, `counts as built: failed ${d.failed.join("; ")}, ${d.ghosts.length} ghosts, ${d.clearJobs.length} clears`)
    for (const id of a.board.active) {
      const j = a.board.jobs[id]
      assert(!(j.payload.kind === "clear" && j.payload.target === waiting), "the belt waiting for its swap is not picked up")
    }
    assert(waiting.valid, "the yellow belt stands")
    // Without the swap (failed), the slower tier is stale again: the old rule.
    failJob(a.board, swap, "test", game.tick)
    after_ticks(1, () => {
      const d2 = applyDiff(s, a, [], [spec], {}, layout)
      assert(d2.failed.length === 1 && d2.failed[0].indexOf("stale") >= 0, `without its swap it is stale: ${d2.failed.join("; ")}`)
    })
  })

  // fx1 seed 11 (g79 -> g87): a better tier standing where a piece is planned is that piece, built. The repair placed
  // nothing for 10 rounds ("blocked: stale; at: fast-transport-belt") trying to swap fast belts back to yellow.
  test("fx1 seed 11: a better tier where a piece is planned counts as built, not stale", () => {
    const lab = createLab(24)
    const a = faction(lab, "tier", -10, 10)
    const s = lab.surface
    const layout = newLayout()
    const x = math.floor(at(lab, 0, 0).x) + 0.5
    const y = math.floor(at(lab, 0, 0).y) + 0.5
    s.create_entity({ name: "fast-transport-belt", position: { x, y }, direction: defines.direction.east, force: a.force })
    s.create_entity({ name: "transport-belt", position: { x: x + 1, y }, direction: defines.direction.east, force: a.force })
    const specs = [
      { name: "transport-belt", x, y, dir: defines.direction.east, owner: "m:tier" },
      { name: "transport-belt", x: x + 1, y, dir: defines.direction.east, owner: "m:tier" },
      // A slower tier standing where a faster one is planned is still stale (upgrades go one way).
      { name: "fast-transport-belt", x: x + 2, y, dir: defines.direction.east, owner: "m:tier" },
    ]
    s.create_entity({ name: "transport-belt", position: { x: x + 2, y }, direction: defines.direction.east, force: a.force })
    const d = applyDiff(s, a, [], specs, {}, layout)
    assert(d.failed.length === 0 || d.failed.every((f) => f.indexOf(`${x + 2}`) >= 0), `only the slower tier fails: ${d.failed.join("; ")}`)
    assert(d.ghosts.length === 0 || d.ghosts.every((g) => g.position.x === x + 2), `no ghost over the faster or same tier`)
    const fast = s.find_entities_filtered({ name: "fast-transport-belt", position: { x, y } })[0]
    for (const id of d.clearJobs) {
      const job = getJob(a.board, id)
      assert(job?.payload.kind !== "clear" || job.payload.target !== fast, "the faster belt is not picked up")
    }
    assert(fast !== undefined && fast.valid, "the faster belt stands")
    const before = a.board.active.length
    let clears = 0
    for (const id of a.board.active) {
      const j = a.board.jobs[id]
      if (j.payload.kind === "clear" && j.payload.target.valid && j.payload.target === fast) clears++
    }
    assert(clears === 0, `no clear job for the faster belt (${clears} of ${before})`)
    // Review D1: a faster belt facing another way is not the planned piece: it is misdirected/stale, not built.
    const wrong = s.create_entity({ name: "fast-transport-belt", position: { x: x + 4, y }, direction: defines.direction.west, force: a.force })!
    const d2 = applyDiff(s, a, [], [{ name: "transport-belt", x: x + 4, y, dir: defines.direction.east, owner: "m:tier" }], {}, layout)
    assert(d2.failed.length === 1 && d2.failed[0].indexOf("stale") >= 0, `a wrong-facing faster belt is stale: ${d2.failed.join("; ")}`)
    let wrongClears = 0
    for (const id of a.board.active) {
      const j = a.board.jobs[id]
      if (j.payload.kind === "clear" && j.payload.target.valid && j.payload.target === wrong) wrongClears++
    }
    assert(wrongClears === 1, `the wrong-facing faster belt is picked up (${wrongClears})`)
  })
})

/** B19/B69: a new smelter taps the built ore route; `unbuilt`: the tapped belt is still a ghost with a place job. */
function tapRoute(id: string, unbuilt: boolean, abandon = false, abandonTrunk = false, failSwap = false, openSwaps = false): void {
  const lab = createLab(64)
  const f = faction(lab, "tap", 10, 0, false)
  f.brain!.goals = []
  const { layout, ghosts } = smeltingLab(lab, f.force)
  revive(ghosts)
  const ox = math.floor(lab.origin.x)
  const oy = math.floor(lab.origin.y)
  // The faction's base: the built mine, smelter and ore route (fixed).
  for (const m of layout.modules) m.fixed = true
  for (const id of layout.routeOrder) layout.routes[id].fixed = true
  storage.factories ??= {}
  // A base layout under its own key (a real factory state would run its own strategy think).
  storage.factories["b19-base"] = { layout } as never
  const chest = lab.surface.create_entity({ name: "iron-chest", position: at(lab, 20.5, 20.5), force: f.force })!
  chest.insert({ name: "splitter", count: 2 })
  chest.insert({ name: "transport-belt", count: 120 })
  chest.insert({ name: "stone-furnace", count: 4 })
  chest.insert({ name: "inserter", count: 20 })
  chest.insert({ name: "small-electric-pole", count: 10 })
  addStockpile(f, chest)
  const def = generatedModule("smelter-column", { recipe: "iron-plate", furnaces: 4 })
  if (getPlannerEntry(id) !== undefined) removePlan(id)
  startPlan({ id, surface: lab.surface.name, force: f.force, faction: f.name, baseFaction: "b19-base", topology: "splitter-tap", request: { modules: [{ id: moduleId("smelt2"), def }], connections: [{ id: connectionId("ore2"), from: { module: moduleId("mine"), port: "out" }, to: { module: moduleId("smelt2"), port: "in-ore" } }], center: { x: ox + 10, y: oy - 20 }, region: { x: ox - 60, y: oy - 60, w: 120, h: 120 } } })
  let building = false
  let trunk: { x: number; y: number } | undefined
  let swapFailed = false
  let droppedSwap = false
  let abandoned: { clearJobs: JobId[] } | undefined
  const tierSwaps: JobId[] = []
  async(60 * 60 * 30)
  on_tick(() => {
    const e = getPlannerEntry(id)!
    if (abandoned !== undefined) {
      // B519: the belt is swapped in over the splitter: the kept line is never cut.
      if (!failSwap) assert(lab.surface.count_entities_filtered({ type: ["transport-belt", "splitter"], force: f.force, position: trunk! }) === 1, "a belt or the splitter carries the kept line")
      if (failSwap) {
        for (const j of abandoned.clearJobs) if (f.board.jobs[j]?.payload.kind === "upgrade" && f.board.jobs[j].status !== "failed") {
          failJob(f.board, j, "test", game.tick)
          droppedSwap = true
        }
        assert(droppedSwap, "the belt was to be swapped in")
        if ((f.pendingGhosts ?? []).length > 0) return
      }
      for (const j of abandoned.clearJobs) if (getJob(f.board, j)?.status !== "done" && getJob(f.board, j)?.status !== "failed") return
      if (lab.surface.count_entities_filtered({ type: "entity-ghost", force: f.force }) > 0) return
      const layout = e.job!.layout
      const p = followRoute(lab.surface, layout, layout.routes["route:ore"])
      assert(p === undefined, `the tapped route connects again: ${p}`)
      assert(lab.surface.count_entities_filtered({ name: "splitter", force: f.force }) === 0, "the splitter is picked up")
      delete storage.factories!["b19-base"]
      removePlan(id)
      done()
      return false
    }
    if (e.phase === "scan" || e.phase === "plan") return
    const job = e.job!
    if (!building) {
      assert(e.phase === "done", `plan failed: ${serpent.line(job.failures)}`)
      const r = job.layout.routes["route:ore2"]
      assert(r !== undefined && r.tapOf === "route:ore", `the new route taps the built one (${r?.tapOf})`)
      const parts = { modules: [moduleId("smelt2")], routes: [routeId("route:ore2")], poles: [] }
      const belts = tappedBelts(lab.surface, job.layout, parts, f.force)
      assert(belts.length === 1, `one built belt under the splitter (${belts.length})`)
      if (unbuilt) {
        // Another build's belt, not placed yet: a ghost with its place job.
        const b = belts[0]
        const spot = { name: b.name, position: b.position, direction: b.direction }
        b.destroy()
        const g = lab.surface.create_entity({ name: "entity-ghost", inner_name: spot.name, position: spot.position, direction: spot.direction, force: f.force })!
        assert(addPlaceJob(f, g, { priority: 10 }) !== undefined, "a place job for the tapped belt's ghost")
      }
      if (!unbuilt) trunk = { x: belts[0].position.x, y: belts[0].position.y }
      const build = startBuild(e, { parts, priority: 90 })
      if (openSwaps) {
        // As a rework does: the trunk's other belts get a tier swap, its belt under the splitter is a removed piece.
        for (const s of partEntities(layout, { modules: [], routes: [routeId("route:ore")], poles: [] })) {
          if (s.x === belts[0].position.x && s.y === belts[0].position.y) continue
          for (const o of lab.surface.find_entities_filtered({ type: "transport-belt", position: { x: s.x, y: s.y }, force: f.force, limit: 1 })) {
            const swap = addUpgradeJob(f, o, "fast-transport-belt", 90)
            if (swap !== undefined) tierSwaps.push(swap)
          }
        }
        assert(tierSwaps.length > 0, "the trunk has tier swaps")
        build.upgradeJobs = [...tierSwaps]
        pickUpLast(f, build, [belts[0]], game.tick, job.layout)
      }
      building = true
      return
    }
    if (failSwap && !swapFailed) {
      for (const [, j] of pairs(e.build!.tapSwaps ?? {})) {
        failJob(f.board, j as JobId, "test", game.tick)
        swapFailed = true
      }
    }
    // B415: the trunk is never cut: its belt stands until the splitter takes its place.
    if (trunk !== undefined && !failSwap && abandoned === undefined) {
      assert(lab.surface.count_entities_filtered({ type: ["transport-belt", "splitter"], force: f.force, position: trunk }) === 1, "a belt or the splitter carries the trunk")
    }
    if (openSwaps && tierSwaps.some((j) => getJob(f.board, j)?.status !== "failed")) {
      assert(e.build!.phase !== "done", "the build does not finish while its swaps are open")
      for (const j of tierSwaps) assert(getJob(f.board, j)?.status !== "done", "no fast belt exists: the tier swaps stay open")
      if (followRoute(lab.surface, job.layout, job.layout.routes["route:ore2"]) !== undefined) return
      for (const j of tierSwaps) failJob(f.board, j, "test", game.tick)
      return
    }
    if (e.build!.phase !== "done") return
    if (lab.surface.count_entities_filtered({ type: "entity-ghost", force: f.force }) > 0) return
    assert(!failSwap || swapFailed, "the swap was failed")
    const problems: string[] = []
    for (const rid of ["route:ore", "route:ore2"]) {
      const p = followRoute(lab.surface, job.layout, job.layout.routes[rid])
      if (p !== undefined) problems.push(`${rid}: ${p}`)
    }
    assert(problems.length === 0, problems.join("; "))
    assert(lab.surface.count_entities_filtered({ name: "splitter", force: f.force }) === 1, "a splitter")
    assert(e.build!.failed.length === 0, `ghosts failed: ${e.build!.failed.join("; ")}`)
    if (abandonTrunk) {
      // B158: a tap (or merge/joins dependent) is part of what the trunk's abandonment removes. `ripRoute` took it out of
      // the plan already, so before the fix its built pieces stayed on the ground with no clear job and no plan owner.
      const specs = partEntities(job.layout, { modules: [], routes: [routeId("route:ore2")], poles: [] })
      const built: LuaEntity[] = []
      for (const spec of specs) {
        const b = lab.surface.find_entities_filtered({ name: spec.name, position: { x: spec.x, y: spec.y }, force: f.force, limit: 1 })[0]
        if (b !== undefined) built.push(b)
      }
      assert(built.length > 0, "the tap has built pieces")
      const r = abandonParts(lab.surface, f, job.layout, { modules: [moduleId("smelt")], routes: [], poles: [] }, 90)
      assert(r.routes.indexOf(routeId("route:ore2")) >= 0, `the tap goes with its trunk (${r.routes.join(",")})`)
      const target: Record<number, boolean> = {}
      for (const jid of r.clearJobs) {
        const t = (f.board.jobs[jid].payload as { target?: LuaEntity }).target
        if (t !== undefined && t.unit_number !== undefined) target[t.unit_number] = true
      }
      for (const b of built) assert(b.valid && target[b.unit_number!] === true, `the tap's ${b.name} at ${b.position.x},${b.position.y} is deconstructed with its trunk`)
      delete storage.factories!["b19-base"]
      removePlan(id)
      done()
      return false
    }
    if (abandon) {
      abandoned = abandonParts(lab.surface, f, job.layout, { modules: [moduleId("smelt2")], routes: [], poles: [] }, 90)
      assert(job.layout.routes["route:ore2"] === undefined, "the tap route is dropped with its consumer")
      return
    }
    delete storage.factories!["b19-base"]
    removePlan(id)
    log(`[m6] ${id} tap on a built route built at tick ${game.tick}`)
    done()
    return false
  })
}

/** B504: a second ore source merges onto the built ore route; its splitter takes the place of one of the route's belts. */
function mergeRoute(id: string, failSwap: boolean): void {
  const lab = createLab(64)
  const f = faction(lab, "merge", 10, 0, false)
  f.brain!.goals = []
  const { layout, ghosts } = smeltingLab(lab, f.force)
  revive(ghosts)
  const ox = math.floor(lab.origin.x)
  const oy = math.floor(lab.origin.y)
  // A stand-in second provider: a belt outlet with no machines.
  const def: ModuleDef = { id: "src", params: {}, footprint: { w: 1, h: 1 }, entities: [], ports: [{ id: "out", kind: "belt-out", pos: { x: 0.5, y: 0.5 }, dir: EAST, item: "iron-ore" }], rates: { inputs: [], outputs: [] } } as never
  const src: PlacedModule = { id: moduleId("src"), canonical: def, def, transform: { rot: 0, mirror: false }, origin: { x: ox + 16, y: oy + 4 }, rect: { x: ox + 16, y: oy + 4, w: 1, h: 1 } }
  commitModule(layout, src, prototypeFacts, 0)
  for (const m of layout.modules) m.fixed = true
  for (const rid of layout.routeOrder) layout.routes[rid].fixed = true
  storage.factories ??= {}
  storage.factories["b19-base"] = { layout } as never
  const chest = lab.surface.create_entity({ name: "iron-chest", position: at(lab, 20.5, 20.5), force: f.force })!
  chest.insert({ name: "splitter", count: 2 })
  chest.insert({ name: "transport-belt", count: 120 })
  addStockpile(f, chest)
  if (getPlannerEntry(id) !== undefined) removePlan(id)
  startPlan({ id, surface: lab.surface.name, force: f.force, faction: f.name, baseFaction: "b19-base", topology: "splitter-tap", request: { modules: [], splitters: true, connections: [{ id: connectionId("ore2"), from: { module: moduleId("src"), port: "out" }, to: { module: moduleId("smelt"), port: "in-ore" }, merge: true }], center: { x: ox, y: oy }, region: { x: ox - 60, y: oy - 60, w: 120, h: 120 } } })
  let trunk: { x: number; y: number } | undefined
  let swapFailed = false
  async(60 * 60 * 30)
  on_tick(() => {
    const e = getPlannerEntry(id)!
    if (e.phase === "scan" || e.phase === "plan") return
    const job = e.job!
    if (trunk === undefined) {
      assert(e.phase === "done", `plan failed: ${serpent.line(job.failures)}`)
      const ms = job.layout.routes["route:ore2"]?.mergeSplitter
      assert(ms !== undefined, "the new route merges with a splitter")
      trunk = { x: ms!.x + 0.5, y: ms!.y + 0.5 }
      startBuild(e, { parts: { modules: [], routes: [routeId("route:ore2")], poles: [] }, priority: 90 })
      return
    }
    if (failSwap && !swapFailed) {
      for (const [, j] of pairs(e.build!.tapSwaps ?? {})) {
        failJob(f.board, j as JobId, "test", game.tick)
        swapFailed = true
      }
    }
    if (!failSwap) assert(lab.surface.count_entities_filtered({ type: ["transport-belt", "splitter"], force: f.force, position: trunk }) === 1, "a belt or the splitter carries the route")
    if (e.build!.phase !== "done") return
    if (lab.surface.count_entities_filtered({ type: "entity-ghost", force: f.force }) > 0) return
    assert(!failSwap || swapFailed, "the swap was failed")
    for (const rid of ["route:ore", "route:ore2"]) {
      const p = followRoute(lab.surface, job.layout, job.layout.routes[rid])
      assert(p === undefined, `${rid}: ${p}`)
    }
    assert(lab.surface.count_entities_filtered({ name: "splitter", force: f.force }) === 1, "one splitter")
    assert(e.build!.failed.length === 0, `ghosts failed: ${e.build!.failed.join("; ")}`)
    delete storage.factories!["b19-base"]
    removePlan(id)
    done()
    return false
  })
}
