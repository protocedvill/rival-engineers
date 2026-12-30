import { fieldPotential, wellRate } from "../strategy/oil"
import { LuaEntity, LuaForce, LuaSurface } from "factorio:runtime"
import { getJob, isReady } from "../jobs/board"
import { hold, release } from "../jobs/held"
import { clearConfigOverrides, getConfig, setConfigOverride } from "../config"
import { moduleId, connectionId, routeId } from "../shared/ids"
import type { ModuleId } from "../shared/ids"
import { addClearJob, addPlaceJob, addStockpile, createFaction, destroyFaction } from "../jobs/faction"
import { FactionState } from "../jobs/types"
import { encodeWells, miningOutpost } from "../modules/generators"
import { generatedModule } from "../modules/library"
import { prototypeFacts } from "../modules/prototype-facts"
import { portOutsideTile } from "../modules/geometry"
import { worldPos } from "../modules/stamp"
import { EAST, ModuleDef, NORTH, SOUTH } from "../modules/types"
import { beltTiers } from "../planner/capacity"
import { entityDiff, partEntities } from "../planner/build-list"
import { portSnapshot } from "../planner/conflicts"
import { FREE, OWN, tkey, Vec } from "../planner/grid"
import { commitModule, commitRoute, findModule, findPort, LayoutState, newLayout, PlacedModule, portTile } from "../planner/layout"
import { addEdge, addNode, edgesInto, LogicalGraph, LogicalNode, NodeKind, rateIn } from "../planner/logical"
import type { Route, RouteStep } from "../planner/layout"
import { newRoutingJob, runJob } from "../planner/plan"
import { tryExpand } from "../planner/placement"
import { prepareWholePatchPlacement } from "../planner/whole-patch"
import { selectPolicy } from "../planner/policy"
import { beforeBreak, claimView, heldOutputs, inTheWay, leavingPieces, placeBeforeBreak, stampParts } from "../planner/runtime"
import { newTerrain, requestArea, stepTerrain, terrainView } from "../planner/terrain"
import { startBootstrap } from "../strategy/bootstrap"
import { unbuiltPoles } from "../strategy/built-poles"
import { add as setConstraint } from "../strategy/constraints"
import { beginRetire, checkMineOre, relocate, serviceRetiring } from "../strategy/fuel"
import { FactoryGoal, FactoryState, getFactory, growNow, reconcileNow, refuelBoilers, remedyNow, replanGhostsNow, startFactory } from "../strategy/factory"
import { describeMachines, newMeter, sampleNodes } from "../strategy/measure"
import { reservePoints, selfFuelled, updateFuelReserve } from "../strategy/fuel-reserve"
import { feedAsks, nextFeeds } from "../strategy/stage"
import { sameItemChests } from "../jobs/crew"
import { setSupplies } from "../jobs/supply"
import { at, createLab, everyTickFor, Lab } from "./lab"
import { feed, followRoute } from "./route-lab"

// M5b T2 (SPEC §8 M5, §5.8): measurement and the reconciler on real entities. A module deliberately starved by an
// unpowered outpost upstream is classified starved with that outpost as its root cause; a smelter backed up behind an
// unpowered consumer; a smelter without fuel; labs fed by an undersized belt (the edge measured at its capacity); and a
// belt cut out of a built route is found, repaired by the crew through a reconciler goal, and the smelter recovers.

const SPEED = 100
let speed = 1
let seq = 0
// Faction names restart each test: a destroyed faction's force is never freed (the engine has 64), so the next test
// reuses it instead of creating another (the T2 shard holding this file ran out of forces).
let factionSeq = 0

/** Test cadence: measure every second, a 10 s window, 5 s probes, no warm-up, 2 confirmations. */
function fastReconciler(): void {
  setConfigOverride("factoryEnabled", false)
  setConfigOverride("measureIntervalTicks", 60)
  setConfigOverride("measureWindowSamples", 10)
  setConfigOverride("measureProbeTicks", 300)
  setConfigOverride("reconcileWarmupTicks", 0)
  setConfigOverride("reconcileConfirm", 2)
  setConfigOverride("reconcileCooldownTicks", 1200)
}

/** A faction whose bootstrap brain never thinks (the test drives the reconciler), with a factory state. */
function testFaction(lab: Lab, dx: number, dy: number): { faction: FactionState; f: FactoryState } {
  // Unique per test and reload: `before_each` destroys the last test's factions, and their forces merge away only at the
  // end of the tick, so a re-used name got the dying force ("Unknown force: rival-rec-1", T2 shard order).
  const faction = createFaction(`rec-${++factionSeq}-${game.tick}`, { position: at(lab, dx, dy), crew: 1, starterItems: {} })
  const brain = startBootstrap(faction, at(lab, dx, dy))
  brain.nextThink = math.huge
  const f = startFactory(faction)
  return { faction, f }
}

function scan(lab: Lab, force: string) {
  const t = newTerrain(`rec-t-${++seq}`, lab.surface.name, force)
  const r = lab.radius
  requestArea(t, { x: math.floor(lab.origin.x) - r, y: math.floor(lab.origin.y) - r, w: 2 * r, h: 2 * r })
  while (stepTerrain(t, 100) > 0) {
    // synchronous scan for the test
  }
  return t
}

function placeDef(layout: LayoutState, id: string, def: ModuleDef, origin: Vec): PlacedModule {
  const m: PlacedModule = { id: moduleId(id), canonical: def, def, transform: { rot: 0, mirror: false }, origin, rect: { x: origin.x, y: origin.y, w: def.footprint.w, h: def.footprint.h }, fixed: true }
  commitModule(layout, m, prototypeFacts, 2)
  return m
}

function node(g: LogicalGraph, m: PlacedModule, kind: NodeKind, item: string, planned: number, tick: number): LogicalNode {
  const def = m.def
  return addNode(g, {
    id: m.id,
    role: m.id,
    kind,
    module: def.id,
    recipe: def.recipe,
    item,
    capacity: { inputs: def.rates.inputs, outputs: def.rates.outputs },
    planned: { inputs: def.rates.inputs.filter((r) => r.item !== "electricity"), outputs: [{ item, perSecond: planned }] },
    powerW: 0,
    lifecycle: "built",
    status: "unknown",
    createdTick: tick,
    builtTick: tick,
  })
}

function edge(g: LogicalGraph, id: string, from: ModuleId, fromPort: string, to: ModuleId, toPort: string, item: string, rate: number): void {
  addEdge(g, { id, role: id, kind: "belt", item, from, fromPort, to, toPort, plannedRate: rate, physical: [`route:${id}`], belt: "transport-belt" })
}

/** An electric-energy-interface and a pole next to a module's power pole (test power). */
function power(surface: LuaSurface, force: LuaForce | string, m: PlacedModule): void {
  for (const p of m.def.ports) {
    if (p.kind !== "power") continue
    const pos = { x: m.origin.x + p.pos.x, y: m.origin.y + p.pos.y }
    const spot = surface.find_non_colliding_position("electric-energy-interface", pos, 6, 0.5, false)!
    const eei = surface.create_entity({ name: "electric-energy-interface", position: spot, force })!
    eei.power_production = 1e7
    eei.electric_buffer_size = 1e8
    eei.energy = 1e8
    const pole = surface.find_non_colliding_position("small-electric-pole", spot, 3, 1, true)
    if (pole !== undefined) surface.create_entity({ name: "small-electric-pole", position: pole, force })
  }
}

interface Chain {
  lab: Lab
  faction: FactionState
  f: FactoryState
  mine: PlacedModule
  smelt: PlacedModule
  gears: PlacedModule
}

/**
 * Iron outpost (electric drills on ore) → smelter column (stone furnaces) → gear row, placed 20 tiles apart, routed
 * and built as real entities. Power and fuel are left to each test.
 */
function chainLab(): Chain {
  const lab = createLab(48)
  const { faction, f } = testFaction(lab, 30, 30)
  const s = lab.surface
  const ox = math.floor(lab.origin.x)
  const oy = math.floor(lab.origin.y)
  for (let x = -20; x < 0; x++) for (let y = 22; y < 40; y++) s.create_entity({ name: "iron-ore", position: at(lab, x + 0.5, y + 0.5), amount: 100000 })
  const t = scan(lab, faction.force)
  const layout = newLayout()
  const mine = placeDef(layout, "mine", generatedModule("mining-outpost", { resource: "iron-ore", rows: 2, sides: 2 }), { x: ox - 15, y: oy + 24 })
  const smelt = placeDef(layout, "smelt", generatedModule("smelter-column", { recipe: "iron-plate", furnaces: 4 }), { x: ox - 5, y: oy - 8 })
  const gears = placeDef(layout, "gears", generatedModule("assembler-row", { recipe: "iron-gear-wheel", count: 2 }), { x: ox + 14, y: oy - 30 })
  const conns = [
    { id: connectionId("ore"), from: { module: moduleId("mine"), port: "out" }, to: { module: moduleId("smelt"), port: "in-ore" } },
    { id: connectionId("plates"), from: { module: moduleId("smelt"), port: "out" }, to: { module: moduleId("gears"), port: "in-iron-plate" } },
  ]
  const job = runJob(newRoutingJob({ modules: [], connections: conns, center: { x: ox, y: oy }, region: { x: ox - 48, y: oy - 48, w: 96, h: 96 } }, beltTiers(prototypeFacts)[0], layout), terrainView(t), prototypeFacts, selectPolicy("early-compact", {}))
  assert(job.phase === "done", "routed")
  const r = stampParts(s, faction.force, job.layout, { modules: [moduleId("mine"), moduleId("smelt"), moduleId("gears")], routes: [routeId("route:ore"), routeId("route:plates")], poles: [] }, false)
  assert(r.failed.length === 0, r.failed.join("; "))
  f.layout = job.layout
  const tick = game.tick
  const mineRate = rateOut(mine.def, "iron-ore")
  node(f.graph, findModule(job.layout, moduleId("mine"))!, "outpost", "iron-ore", mineRate, tick)
  node(f.graph, findModule(job.layout, moduleId("smelt"))!, "module", "iron-plate", math.min(mineRate, rateOut(smelt.def, "iron-plate")), tick)
  node(f.graph, findModule(job.layout, moduleId("gears"))!, "module", "iron-gear-wheel", rateOut(gears.def, "iron-gear-wheel") * 0.5, tick)
  edge(f.graph, "ore", moduleId("mine"), "out", moduleId("smelt"), "in-ore", "iron-ore", mineRate)
  edge(f.graph, "plates", moduleId("smelt"), "out", moduleId("gears"), "in-iron-plate", "iron-plate", rateOut(smelt.def, "iron-plate"))
  return { lab, faction, f, mine: findModule(job.layout, moduleId("mine"))!, smelt: findModule(job.layout, moduleId("smelt"))!, gears: findModule(job.layout, moduleId("gears"))! }
}

function rateOut(def: ModuleDef, item: string): number {
  let v = 0
  for (const r of def.rates.outputs) if (r.item === item) v += r.perSecond
  return v
}

function fuelFurnaces(c: Chain): void {
  const m = c.smelt
  // Furnaces and the column's burner inserters (in a real build they take coal from the fuel lane).
  for (const e of c.lab.surface.find_entities_filtered({ name: ["stone-furnace", "burner-inserter"], area: { left_top: { x: m.rect.x, y: m.rect.y }, right_bottom: { x: m.rect.x + m.rect.w, y: m.rect.y + m.rect.h } } })) {
    if (e.get_fuel_inventory()!.get_item_count("coal") < 5) e.insert({ name: "coal", count: 10 })
  }
}

function describe_(g: LogicalGraph, f: FactoryState): string {
  const parts: string[] = []
  for (const id of g.nodeOrder) {
    const n = g.nodes[id]
    const sh = n.measured?.states
    parts.push(`${id}: ${n.status} (${n.statusReason ?? ""}) states ${sh !== undefined ? string.format("w%.2f s%.2f b%.2f p%.2f f%.2f i%.2f", sh.working, sh.starved, sh.blocked, sh.unpowered, sh.unfuelled, sh.idle) : "-"} [${f.meter !== undefined ? describeMachines(f.meter, id) : ""}] cause ${n.cause !== undefined ? `${n.cause.kind} ${n.cause.id} ${n.cause.what}: ${n.cause.why}` : "-"}`)
  }
  for (const id of g.edgeOrder) {
    const e = g.edges[id]
    parts.push(`edge ${id}: ${string.format("%.2f", e.measuredRate ?? -1)}/s (planned ${string.format("%.2f", e.plannedRate)}) full ${e.measuredFull !== undefined ? string.format("%.2f/%.2f", e.measuredFull.from, e.measuredFull.to) : "-"}`)
  }
  return parts.join("\n  ")
}

/** Runs the reconciler every second (game time) until `check` passes or `ticks` run out. */
function reconcileUntil(faction: FactionState, f: FactoryState, ticks: number, each: (this: void) => void, check: (this: void) => boolean, then: (this: void, ok: boolean) => void): void {
  let n = 0
  on_tick(() => {
    n++
    each()
    if (n % 60 !== 0) return
    reconcileNow(faction, f)
    if (check()) {
      then(true)
      return false
    }
    if (n >= ticks) {
      then(false)
      return false
    }
  })
}

describe("M5b reconciler", () => {
  before_all(() => {
    speed = game.speed
    game.speed = SPEED
  })
  after_all(() => {
    game.speed = speed
    // Leftover factions keep planning (and slow every later test in the shard).
    for (const name of [...storage.factionOrder]) destroyFaction(name)
  })
  before_each(() => {
    for (const name of [...storage.factionOrder]) destroyFaction(name)
    clearConfigOverrides()
    fastReconciler()
  })

  test("a deliberately starved module: gears ← smelter ← unpowered outpost is starved, root cause the outpost", () => {
    const c = chainLab()
    power(c.lab.surface, c.faction.force, c.gears)
    power(c.lab.surface, c.faction.force, c.smelt)
    const g = c.f.graph
    async(60 * 60 * 5)
    reconcileUntil(c.faction, c.f, 60 * 60 * 3, () => fuelFurnaces(c), () => g.nodes.gears.status === "starved" && g.nodes.gears.cause?.kind === "node", (ok) => {
      log(`[m5b] starved:\n  ${describe_(g, c.f)}`)
      assert(ok, "classified in time")
      assert(g.nodes.mine.status === "unpowered", `outpost ${g.nodes.mine.status}`)
      assert(g.nodes.smelt.status === "starved", `smelter ${g.nodes.smelt.status}`)
      assert(g.nodes.gears.cause!.id === "mine", `gears' root cause ${g.nodes.gears.cause!.id}: ${g.nodes.gears.cause!.why}`)
      assert(g.nodes.gears.cause!.what === "no power node", g.nodes.gears.cause!.what)
      assert(g.nodes.smelt.cause!.id === "mine", "the smelter's root cause too")
      done()
    })
  })

  test("backed up: a smelter whose consumer has no power is backed-up, root cause the consumer", () => {
    const c = chainLab()
    power(c.lab.surface, c.faction.force, c.mine)
    power(c.lab.surface, c.faction.force, c.smelt)
    const g = c.f.graph
    // The plate belt (~40 tiles) and then the furnaces' output slots must fill before the column blocks.
    async(60 * 60 * 32)
    reconcileUntil(c.faction, c.f, 60 * 60 * 30, () => fuelFurnaces(c), () => g.nodes.smelt.status === "backed-up" && g.nodes.smelt.cause?.id === "gears", (ok) => {
      log(`[m5b] backed-up:\n  ${describe_(g, c.f)}`)
      assert(ok, `smelter backed-up with the gear row as cause: ${g.nodes.smelt.status}, ${g.nodes.smelt.cause?.why}`)
      assert(g.nodes.gears.status === "unpowered", `gears ${g.nodes.gears.status}`)
      done()
    })
  })

  test("unfuelled: a smelter without coal is unfuelled; with no fuel belt its cause is the crew's fuel", () => {
    const c = chainLab()
    power(c.lab.surface, c.faction.force, c.mine)
    power(c.lab.surface, c.faction.force, c.gears)
    power(c.lab.surface, c.faction.force, c.smelt)
    const g = c.f.graph
    async(60 * 60 * 5)
    reconcileUntil(c.faction, c.f, 60 * 60 * 3, () => undefined, () => g.nodes.smelt.status === "unfuelled" && g.nodes.smelt.cause !== undefined && g.nodes.gears.cause !== undefined && g.nodes.gears.cause.kind !== "measuring", (ok) => {
      log(`[m5b] unfuelled:\n  ${describe_(g, c.f)}`)
      assert(ok, `smelter ${g.nodes.smelt.status}`)
      assert(g.nodes.smelt.cause!.what === "crew fuel", g.nodes.smelt.cause!.why)
      // The gear row starves behind it; its root cause is the smelter's fuel.
      assert(g.nodes.gears.status === "starved", `gears ${g.nodes.gears.status}`)
      assert(g.nodes.gears.cause?.id === "smelt" && g.nodes.gears.cause?.what === "crew fuel", `gears' cause ${g.nodes.gears.cause?.why}`)
      done()
    })
  })

  test("labs fed by an undersized belt: the pack edge is measured at the belt's capacity and is the root cause", () => {
    const lab = createLab(40)
    const { faction, f } = testFaction(lab, 0, 20)
    const s = lab.surface
    const force = game.forces[faction.force]
    // Fast labs: 12 labs at speed 30 could take 36 packs/s through fast inserters (~2.3/s each, 27/s); a yellow belt
    // carries 15/s.
    force.laboratory_speed_modifier = 29
    force.technologies["automation-science-pack"].researched = true
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    const entities: ModuleDef["entities"] = []
    for (let i = 0; i < 6; i++) {
      const x = 3 * i + 1.5
      entities.push({ name: "lab", x, y: 1.5 }, { name: "fast-inserter", x, y: 3.5, dir: SOUTH }, { name: "lab", x, y: 7.5 }, { name: "fast-inserter", x, y: 5.5, dir: NORTH })
      entities.push({ name: "small-electric-pole", x: x - 1, y: 3.5 }, { name: "small-electric-pole", x: x - 1, y: 5.5 })
    }
    for (let x = 0; x < 18; x++) entities.push({ name: "transport-belt", x: x + 0.5, y: 4.5, dir: EAST })
    const RED = "automation-science-pack"
    const labDef: ModuleDef = {
      id: "lab-wall",
      source: "generated",
      footprint: { w: 18, h: 9 },
      entities,
      ports: [
        { id: "in", kind: "belt-in", pos: { x: 0.5, y: 4.5 }, dir: EAST, item: RED },
        { id: "power", kind: "power", pos: { x: 0.5, y: 3.5 }, dir: NORTH },
      ],
      recipes: [],
      machines: [{ name: "lab", count: 12 }],
      rates: { inputs: [{ item: RED, perSecond: 36 }], outputs: [{ item: "research-unit", perSecond: 36 }] },
      requiresTech: [],
      rotatable: false,
      mirrorable: false,
    }
    const srcDef: ModuleDef = {
      id: "red-source",
      source: "generated",
      footprint: { w: 1, h: 1 },
      entities: [{ name: "transport-belt", x: 0.5, y: 0.5, dir: EAST }],
      ports: [{ id: "out", kind: "belt-out", pos: { x: 0.5, y: 0.5 }, dir: EAST, item: RED }],
      recipes: [],
      machines: [],
      rates: { inputs: [], outputs: [{ item: RED, perSecond: 25 }] },
      requiresTech: [],
      rotatable: false,
      mirrorable: false,
    }
    const layout = newLayout()
    const labs = placeDef(layout, "labs", labDef, { x: ox, y: oy - 4 })
    const src = placeDef(layout, "src", srcDef, { x: ox - 12, y: oy })
    const t = scan(lab, faction.force)
    const job = runJob(newRoutingJob({ modules: [], connections: [{ id: connectionId("packs"), from: { module: moduleId("src"), port: "out" }, to: { module: moduleId("labs"), port: "in" } }], center: { x: ox, y: oy }, region: { x: ox - 40, y: oy - 40, w: 80, h: 80 } }, beltTiers(prototypeFacts)[0], layout), terrainView(t), prototypeFacts, selectPolicy("early-compact", {}))
    assert(job.phase === "done", "routed")
    const built = stampParts(s, faction.force, job.layout, { modules: [moduleId("labs"), moduleId("src")], routes: [routeId("route:packs")], poles: [] }, false)
    assert(built.failed.length === 0, built.failed.join("; "))
    power(s, force, findModule(job.layout, moduleId("labs"))!)
    f.layout = job.layout
    const g = f.graph
    const tick = game.tick
    node(g, src, "source", RED, 25, tick)
    node(g, labs, "labs", "research-unit", 25, tick)
    g.nodes.labs.planned.inputs = [{ item: RED, perSecond: 25 }]
    edge(g, "packs", moduleId("src"), "out", moduleId("labs"), "in", RED, 25)
    const belt = s.find_entities_filtered({ position: { x: src.origin.x + 0.5, y: src.origin.y + 0.5 }, type: "transport-belt" })[0]
    const fs = [{ item: RED, lines: [belt.get_transport_line(1), belt.get_transport_line(2)], perTick: 25 / 60, credit: 0, next: 0 }]
    // Research that never ends: automation again whenever it finishes.
    const research = (): void => {
      if (force.current_research !== undefined) return
      force.technologies["automation"].researched = false
      force.add_research("automation")
    }
    async(60 * 60 * 5)
    reconcileUntil(faction, f, 60 * 60 * 3, () => {
      research()
      feed(fs)
    }, () => g.nodes.labs.cause?.what === "at-capacity", (ok) => {
      log(`[m5b] undersized belt:\n  ${describe_(g, f)}\n  route ${followRoute(s, f.layout, f.layout.routes["route:packs"]) ?? "connected"}`)
      const e = g.edges.packs
      assert(ok, `labs ${g.nodes.labs.status}, cause ${g.nodes.labs.cause?.why}`)
      assert(g.nodes.labs.status === "starved", `labs ${g.nodes.labs.status}`)
      assert(g.nodes.labs.cause!.id === "packs" && g.nodes.labs.cause!.what === "at-capacity", g.nodes.labs.cause!.why)
      assert(e.measuredRate! >= 13.5 && e.measuredRate! <= 15.5, `probe measured ${e.measuredRate}/s on a 15/s belt`)
      done()
    })
  })

  test("a belt cut out of a built route: found as a broken edge, repaired by the crew through a reconciler goal, the smelter recovers", () => {
    const c = chainLab()
    power(c.lab.surface, c.faction.force, c.mine)
    power(c.lab.surface, c.faction.force, c.gears)
    power(c.lab.surface, c.faction.force, c.smelt)
    const s = c.lab.surface
    const route = c.f.layout.routes["route:ore"]
    const step = route.steps[math.floor(route.steps.length / 2)]
    const cut = s.find_entities_filtered({ position: { x: step.x + 0.5, y: step.y + 0.5 }, type: "transport-belt" })[0]
    assert(cut !== undefined, "a belt to cut")
    cut.destroy()
    // The crew's materials: a chest of belts next to them.
    const chest = s.create_entity({ name: "iron-chest", position: at(c.lab, 30, 26), force: c.faction.force })!
    chest.insert({ name: "transport-belt", count: 20 })
    chest.insert({ name: "coal", count: 50 })
    addStockpile(c.faction, chest)
    const g = c.f.graph
    let repaired: number | undefined
    async(60 * 60 * 15)
    reconcileUntil(c.faction, c.f, 60 * 60 * 14, () => fuelFurnaces(c), () => {
      const goal = c.f.goals.filter((x) => x.kind === "repair")[0]
      if (goal?.status === "done" && repaired === undefined) repaired = game.tick
      return repaired !== undefined && g.nodes.smelt.status === "ok"
    }, (ok) => {
      log(`[m5b] repair:\n  ${describe_(g, c.f)}\n  goals ${serpent.line(c.f.goals.map((x) => `${x.id} ${x.kind} ${x.status} ${x.reason ?? ""}`))}\n  remedies ${serpent.line(c.f.reconciler?.log)}`)
      assert(ok, `repaired ${repaired}, smelter ${g.nodes.smelt.status}`)
      const log0 = c.f.reconciler!.log[0]
      assert(log0.kind === "repair" && log0.key === "repair:ore", `first remedy ${serpent.line(log0)}`)
      assert(s.find_entities_filtered({ position: { x: step.x + 0.5, y: step.y + 0.5 }, type: "transport-belt" }).length === 1, "the belt is back")
      assert(getFactory(c.faction.name) === c.f, "same factory")
      done()
    })
  })

  test("B278: a shared-port reroute in place re-places a route piece the world lost (the layout still lists it)", () => {
    // acc6 seed 44444: B102's belt back under a picked-up splitter failed; three reroutes of the copper ore port diffed the
    // old layout against the new one, so the lost belt was "unchanged" and never placed again.
    // B385: the shared-port remedy now checks the merge tree against the world first, so a lost piece is re-placed by a
    // plain repair before any reroute is tried; the lost belt must be rebuilt either way.
    const c = chainLab()
    const s = c.lab.surface
    const route = c.f.layout.routes["route:ore"]
    // The route's last piece, on the consumer port's outside tile: every reroute ends there, whatever path it takes
    // (B344/D97 changed the middle of this one).
    const step = route.steps[route.steps.length - 1]
    const cut = s.find_entities_filtered({ position: { x: step.x + 0.5, y: step.y + 0.5 }, type: "transport-belt" })[0]
    assert(cut !== undefined, "a belt to cut")
    cut.destroy()
    // The faction's own terrain (the reroute's view), scanned with the routes built and the belt gone.
    const t = storage.terrains![c.f.terrain]
    const r = c.lab.radius
    requestArea(t, { x: math.floor(c.lab.origin.x) - r, y: math.floor(c.lab.origin.y) - r, w: 2 * r, h: 2 * r })
    while (stepTerrain(t, 100) > 0) {
      // synchronous scan for the test
    }
    const said = remedyNow(c.faction, c.f, { key: "shared:ore", kind: "repair", edge: "ore", why: "B278 test" })
    const goal = c.f.goals.filter((x) => x.kind === "repair")[0]
    assert(goal !== undefined, `a repair goal: ${serpent.line(said)}`)
    const add = goal.growBuild?.add ?? []
    // B501 (xx95fix seed 555555): a repair of a cut line goes ahead of plain builds (90), as a goal that restores a supply.
    assert((goal.growBuild?.priority ?? 0) > getConfig().factoryBuildPriority && goal.growBuild?.cut === true, `the repair goes ahead of other builds (${goal.growBuild?.priority})`)
    const clears = (goal.growBuild?.clearJobs ?? []).map((id) => getJob(c.faction.board, id)?.priority)
    assert(clears.every((p) => p === goal.growBuild?.priority), `so do its pick-ups, trees and landfill (${clears.join(", ")})`)
    assert(add.some((e) => e.name === "transport-belt" && math.floor(e.x) === step.x && math.floor(e.y) === step.y), `the lost belt at ${step.x},${step.y} is rebuilt: ${serpent.line(add.map((e) => `${e.name}@${e.x},${e.y}`))} (${serpent.line(said)})`)
  })

  test("B614: a shared port's belts that stand as planned and still deliver are not laid again", () => {
    // power613 seed 7718665 (9.5 h): 835 pieces of the copper smelter's only, whole ore belt were laid again.
    const c = chainLab()
    const ore = c.f.graph.edges.ore
    ore.measuredRate = 1
    const said = remedyNow(c.faction, c.f, { key: "shared:ore", kind: "repair", edge: "ore", why: "B614 test" })
    assert(c.f.goals.filter((x) => x.kind === "repair").length === 0 && said.some((x) => string.find(x, "B614")[0] !== undefined), `they stay: ${serpent.line(said)}`)
    // A reading from before the belts were last rebuilt does not keep them.
    ore.measuredFrom = game.tick
    ore.arrivesTick = game.tick + 1000
    const early = remedyNow(c.faction, c.f, { key: "shared:ore", kind: "repair", edge: "ore", why: "B614 test" })
    assert(early.some((x) => string.find(x, "nothing arrives")[0] !== undefined || string.find(x, "could not reroute")[0] !== undefined), `an early reading does not count: ${serpent.line(early)}`)
    ore.arrivesTick = undefined
    // The layout sends the belt to a port that is not the smelter's: that is a fault.
    const route = c.f.layout.routes["route:ore"]
    const to = route.to
    route.to = { module: to.module, port: "in-fuel" }
    const again = remedyNow(c.faction, c.f, { key: "shared:ore", kind: "repair", edge: "ore", why: "B614 test" })
    assert(!again.some((x) => string.find(x, "B614")[0] !== undefined), `a belt that lands elsewhere does not stay: ${serpent.line(again)}`)
    route.to = to
  })

  test("B385: a shared port's repair picks up an underground standing inside the merge tree's underground span", () => {
    // `fx5` seed 11 (6.8-8.2 h): old underground ends a tier rework had swapped fast stood inside n60's ore trunk's spans
    // and took their pairing. The shared-port remedy only rerouted in place (0 entities placed) and never looked.
    const c = chainLab()
    const s = c.lab.surface
    const route = c.f.layout.routes["route:ore"]
    // Three straight belts in a row (not the ends, which carry the port's turn): the outer two become an underground pair.
    let i = -1
    for (let k = 1; k + 3 < route.steps.length; k++) {
      const [a, b, d] = [route.steps[k], route.steps[k + 1], route.steps[k + 2]]
      if (a.kind !== "belt" || b.kind !== "belt" || d.kind !== "belt" || a.dir !== b.dir || b.dir !== d.dir) continue
      if (route.steps[k - 1].dir !== a.dir) continue
      i = k
      break
    }
    assert(i >= 0, "a straight run of three belts")
    const [a, mid, b] = [route.steps[i], route.steps[i + 1], route.steps[i + 2]]
    for (const st of [a, mid, b]) for (const e of s.find_entities_filtered({ position: { x: st.x + 0.5, y: st.y + 0.5 }, type: "transport-belt" })) e.destroy()
    const dir = a.dir * 4
    route.steps.splice(i, 3, { kind: "ug-in", x: a.x, y: a.y, dir: a.dir }, { kind: "ug-out", x: b.x, y: b.y, dir: b.dir })
    route.tiles = route.tiles.filter((k) => k !== tkey(mid.x, mid.y))
    s.create_entity({ name: route.underground, position: { x: a.x + 0.5, y: a.y + 0.5 }, direction: dir as never, type: "input", force: c.faction.force } as never)
    s.create_entity({ name: route.underground, position: { x: b.x + 0.5, y: b.y + 0.5 }, direction: dir as never, type: "output", force: c.faction.force } as never)
    // The leftover: an underground of the same tier and facing between them, which no route of the layout lists.
    const intruder = s.create_entity({ name: route.underground, position: { x: mid.x + 0.5, y: mid.y + 0.5 }, direction: dir as never, type: "output", force: c.faction.force } as never)!
    assert(intruder !== undefined && intruder.valid, "the intruder stands")
    const said = remedyNow(c.faction, c.f, { key: "shared:ore", kind: "repair", edge: "ore", why: "B385 test" })
    const goal = c.f.goals.filter((x) => x.kind === "repair")[0]
    assert(goal !== undefined, `a repair goal: ${serpent.line(said)}`)
    const targets = (goal.growBuild?.clearJobs ?? []).map((id) => c.faction.board.jobs[id]?.payload).filter((p) => p?.kind === "clear").map((p) => (p as { target: LuaEntity }).target)
    assert(targets.some((t) => t.valid && t === intruder), `the intruder is picked up: ${serpent.line(said)}`)
  })

  test("B360: a reroute places its new plain belts and poles beside the old line first; pieces on old tiles and undergrounds wait", () => {
    // `d98f11` seed 11 (20.3 h): an in-place reroute picked up a mall iron trunk and its taps before placing anything, and
    // the 959-piece rebuild starved every engine row (blue science 18/min -> 0).
    const lab = createLab(24)
    const { faction } = testFaction(lab, 0, 0)
    const s = lab.surface
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    const old = s.create_entity({ name: "transport-belt", position: { x: ox + 0.5, y: oy + 0.5 }, direction: EAST, force: faction.force })!
    const specs = [
      { name: "transport-belt", x: ox + 0.5, y: oy + 0.5, dir: NORTH, owner: "route:x" },
      { name: "transport-belt", x: ox + 0.5, y: oy - 0.5, dir: NORTH, owner: "route:x" },
      { name: "underground-belt", x: ox + 0.5, y: oy - 1.5, dir: NORTH, ioType: "input", owner: "route:x" },
      { name: "small-electric-pole", x: ox + 2.5, y: oy - 0.5, dir: NORTH, owner: "poles" },
    ] as unknown as Parameters<typeof placeBeforeBreak>[2]
    const jobs = placeBeforeBreak(s, faction, specs, [], [old], beforeBreak, { priority: 50 })
    const ghostAt = (x: number, y: number): boolean => s.find_entities_filtered({ name: "entity-ghost", area: [[x + 0.1, y + 0.1], [x + 0.9, y + 0.9]] }).length > 0
    assert(jobs.length === 2, `2 pieces go first (${jobs.length})`)
    assert(ghostAt(ox, oy - 1), "the free belt is ghosted")
    assert(ghostAt(ox + 2, oy - 1), "the pole is ghosted")
    assert(!ghostAt(ox, oy), "the belt on the old belt's tile waits")
    assert(!ghostAt(ox, oy - 2), "the underground waits")
    assert(old.valid && old.direction === EAST, "the old belt is untouched")
  })

  test("B101: a repair whose belt tile a tree from the next tile overlaps clears the tree first, then places the belt", () => {
    // Sweep 628fa29 seed 7718665: lab cluster 3's coal belt missed one piece; every repair (and an earlier growth) got
    // stuck "cannot-place": a tree centred in the next tile reached 0.15 into it, and repairs and growths placed their
    // ghosts without clearing trees (only a new plan's build did).
    const c = chainLab()
    power(c.lab.surface, c.faction.force, c.mine)
    power(c.lab.surface, c.faction.force, c.gears)
    power(c.lab.surface, c.faction.force, c.smelt)
    const s = c.lab.surface
    const route = c.f.layout.routes["route:ore"]
    const step = route.steps[math.floor(route.steps.length / 2)]
    const cut = s.find_entities_filtered({ position: { x: step.x + 0.5, y: step.y + 0.5 }, type: "transport-belt" })[0]
    assert(cut !== undefined, "a belt to cut")
    cut.destroy()
    // tree-01's box is ~0.8 wide: centred 0.27 past the tile's edge, across the route, it reaches ~0.03 into the belt's
    // box (the soak's tree: ~0.05, under the old leftover-ghost search's 0.05 inset).
    const across = step.dir === 1 || step.dir === 3
    const tree = s.create_entity({ name: "tree-01", position: across ? { x: step.x + 0.5, y: step.y - 0.27 } : { x: step.x - 0.27, y: step.y + 0.5 } })!
    assert(!s.can_place_entity({ name: "transport-belt", position: { x: step.x + 0.5, y: step.y + 0.5 }, force: c.faction.force }), "the tree blocks the belt")
    const chest = s.create_entity({ name: "iron-chest", position: at(c.lab, 30, 26), force: c.faction.force })!
    chest.insert({ name: "transport-belt", count: 20 })
    chest.insert({ name: "coal", count: 50 })
    // Wood in stock: the brain has no reason to gather this tree for wood.
    chest.insert({ name: "wood", count: 100 })
    addStockpile(c.faction, chest)
    const g = c.f.graph
    async(60 * 60 * 15)
    reconcileUntil(c.faction, c.f, 60 * 60 * 14, () => fuelFurnaces(c), () => g.nodes.smelt.status === "ok" && !tree.valid, (ok) => {
      log(`[b101] goals ${serpent.line(c.f.goals.map((x) => `${x.id} ${x.kind} ${x.status} ${x.reason ?? ""}`))}`)
      assert(ok, `tree ${tree.valid ? "still there" : "cleared"}, smelter ${g.nodes.smelt.status}`)
      assert(s.find_entities_filtered({ position: { x: step.x + 0.5, y: step.y + 0.5 }, type: "transport-belt" }).length === 1, "the belt is back")
      done()
    })
  })

  test("P36 (a), D76: a steam block's coal outpost with little ore left retires (nothing deconstructed until its replacement is built); one with plenty is kept", () => {
    const lab = createLab(48)
    const { faction, f } = testFaction(lab, 30, 30)
    const s = lab.surface
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    // Two coal patches: a poor one (1 per tile) and a rich one.
    for (let x = -20; x < 0; x++) for (let y = 22; y < 40; y++) s.create_entity({ name: "coal", position: at(lab, x + 0.5, y + 0.5), amount: 1 })
    for (let x = 10; x < 30; x++) for (let y = 22; y < 40; y++) s.create_entity({ name: "coal", position: at(lab, x + 0.5, y + 0.5), amount: 1000000 })
    scan(lab, faction.force)
    const layout = newLayout()
    const poor = placeDef(layout, "poor", generatedModule("mining-outpost", { resource: "coal", rows: 2, sides: 2 }), { x: ox - 15, y: oy + 24 })
    const rich = placeDef(layout, "rich", generatedModule("mining-outpost", { resource: "coal", rows: 2, sides: 2 }), { x: ox + 15, y: oy + 24 })
    const r = stampParts(s, faction.force, layout, { modules: [moduleId("poor"), moduleId("rich")], routes: [], poles: [] }, false)
    assert(r.failed.length === 0, r.failed.join("; "))
    f.layout = layout
    const tick = game.tick
    // B70: mines are outpost nodes (the check once took only `module` nodes and never fired).
    node(f.graph, poor, "outpost", "coal", 1, tick)
    node(f.graph, rich, "outpost", "coal", 1, tick)
    addNode(f.graph, { id: moduleId("pw"), role: "power", kind: "power", item: "electricity", capacity: { inputs: [], outputs: [] }, planned: { inputs: [], outputs: [] }, powerW: 0, lifecycle: "built", status: "unknown", createdTick: tick, builtTick: tick })
    addNode(f.graph, { id: moduleId("pw2"), role: "power#2", kind: "power", item: "electricity", capacity: { inputs: [], outputs: [] }, planned: { inputs: [], outputs: [] }, powerW: 0, lifecycle: "built", status: "unknown", createdTick: tick, builtTick: tick })
    edge(f.graph, "coal>power=>power.in-fuel", moduleId("poor"), "out", moduleId("pw"), "in-fuel", "coal", 1)
    edge(f.graph, "coal>power#2=>power#2.in-fuel", moduleId("rich"), "out", moduleId("pw2"), "in-fuel", "coal", 1)
    for (let x = poor.rect.x; x < poor.rect.x + poor.rect.w; x++) for (let y = poor.rect.y; y < poor.rect.y + poor.rect.h; y++) faction.brain!.reserved[tkey(x, y)] = true
    const ctx = { faction, f, config: getConfig(), surface: s, tick: 3600 * 100 }
    assert(checkMineOre(ctx, true) === undefined, "not while a plan works on a copy of the layout")
    assert(checkMineOre({ ...ctx, tick: 3600 * 100 + 1800 }, false) === undefined, "only once a minute")
    // D76: the poor outpost is marked as retiring, not deconstructed.
    const gone = checkMineOre(ctx, false)
    assert(gone === "poor", `the poor outpost starts retiring (${gone})`)
    assert(f.retiring?.["poor"] !== undefined, "it is recorded as retiring")
    assert(f.graph.nodes["poor"] !== undefined && f.graph.edges["coal>power=>power.in-fuel"] !== undefined, "its node and edge stay in the graph while the replacement is planned")
    assert(findModule(f.layout, moduleId("poor")) !== undefined, "the module stays in the layout")
    assert(f.fuelRelocations === undefined || f.fuelRelocations === 0, "nothing deconstructed yet")
    let clears = 0
    for (const id of faction.board.active) if (faction.board.jobs[id].payload.kind === "clear") clears++
    assert(clears === 0, `no clear jobs before the replacement is built (${clears})`)
    assert(checkMineOre(ctx, false) === undefined, "a retirement already under way is not started twice")
    // The replacement is planned, not built: the old outpost keeps producing.
    addNode(f.graph, { id: moduleId("poor2"), role: "poor~2", kind: "module", item: "coal", capacity: { inputs: [], outputs: [{ item: "coal", perSecond: 1 }] }, planned: { inputs: [], outputs: [{ item: "coal", perSecond: 1 }] }, powerW: 0, lifecycle: "planned", status: "unknown", createdTick: tick })
    serviceRetiring(ctx)
    assert(f.retiring?.["poor"] !== undefined && findModule(f.layout, moduleId("poor")) !== undefined, "kept while its replacement is not built")
    // The replacement (same family) is built: the old outpost is retired.
    node(f.graph, rich, "outpost", "coal", 1, tick)
    f.graph.nodes["poor2"].lifecycle = "built"
    f.graph.nodes["poor2"].builtTick = tick
    edge(f.graph, "poor~2=>power.in-fuel", moduleId("poor2"), "out", moduleId("pw"), "in-fuel", "coal", 1)
    // P92 (permanent, user 2026-12-27): connected is not enough, it must be able to make the 2/s the old one's drills can.
    serviceRetiring(ctx)
    assert(f.retiring?.["poor"] !== undefined, "a replacement half its size does not take it down")
    f.graph.nodes["poor2"].capacity = { inputs: [], outputs: [{ item: "coal", perSecond: 2 }] }
    serviceRetiring(ctx)
    assert(f.retiring?.["poor"] === undefined, "the retirement is finished")
    assert(f.graph.nodes["poor"] === undefined && f.graph.edges["coal>power=>power.in-fuel"] === undefined, "its node and edge leave the graph")
    assert(findModule(f.layout, moduleId("poor")) === undefined && findModule(f.layout, moduleId("rich")) !== undefined, "it leaves the layout, the rich one stays")
    const fuelled = (id: string): boolean => edgesInto(f.graph, id).some((e) => e.kind === "belt" && e.from !== undefined && f.graph.nodes[e.from]?.lifecycle === "built")
    assert(fuelled("pw"), "the replacement feeds the first steam block")
    assert(fuelled("pw2"), "the rich outpost is untouched")
    clears = 0
    for (const id of faction.board.active) if (faction.board.jobs[id].payload.kind === "clear") clears++
    assert(clears > 0, `its entities get clear jobs (${clears})`)
    assert(faction.brain!.reserved[tkey(poor.rect.x + 1, poor.rect.y + 1)] === undefined, "its tiles are no longer reserved")
    assert(f.fuelRelocations === 1, "counted")
    assert(checkMineOre(ctx, false) === undefined, "the rich one is kept")
  })

  test("B575: a worn-out mine on a one-belt port goes once the mine built to take over stands, though nothing connects that yet", () => {
    const lab = createLab(48)
    const { faction, f } = testFaction(lab, 30, 30)
    const s = lab.surface
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    for (let x = -20; x < 0; x++) for (let y = 22; y < 40; y++) s.create_entity({ name: "iron-ore", position: at(lab, x + 0.5, y + 0.5), amount: 1000 })
    scan(lab, faction.force)
    const layout = newLayout()
    const old = placeDef(layout, "old", generatedModule("mining-outpost", { resource: "iron-ore", rows: 2, sides: 2 }), { x: ox - 15, y: oy + 24 })
    const r = stampParts(s, faction.force, layout, { modules: [moduleId("old")], routes: [], poles: [] }, false)
    assert(r.failed.length === 0, r.failed.join("; "))
    f.layout = layout
    const tick = 3600 * 100
    node(f.graph, old, "outpost", "iron-ore", 2, tick)
    addNode(f.graph, { id: moduleId("smelt"), role: "smelter", kind: "module", item: "iron-plate", capacity: { inputs: [], outputs: [] }, planned: { inputs: [], outputs: [] }, powerW: 0, lifecycle: "built", status: "unknown", createdTick: tick, builtTick: tick })
    edge(f.graph, "old=>smelter.in-ore", moduleId("old"), "out", moduleId("smelt"), "in-ore", "iron-ore", 2)
    f.constraints = {}
    setConstraint(f.constraints, "noMerge", "smelter.in-ore")
    const ctx = { faction, f, config: getConfig(), surface: s, tick }
    assert(beginRetire(ctx, f.graph.nodes["old"], "test", "is worn out", true), "it retires")
    serviceRetiring(ctx)
    assert(findModule(f.layout, moduleId("old")) !== undefined, "nothing else makes ore: it stays")
    const ore = [{ item: "iron-ore", perSecond: 2 }]
    const next = addNode(f.graph, { id: moduleId("next"), role: "old~2", kind: "outpost", item: "iron-ore", capacity: { inputs: [], outputs: ore }, planned: { inputs: [], outputs: ore }, powerW: 0, lifecycle: "building", status: "unknown", createdTick: tick, feedsNext: [{ port: "out", to: "smelter", toPort: "in-ore", rate: 2 }] })
    serviceRetiring(ctx)
    assert(findModule(f.layout, moduleId("old")) !== undefined, "it stays while the new mine is being built")
    next.lifecycle = "built"
    serviceRetiring(ctx)
    assert(findModule(f.layout, moduleId("old")) === undefined && f.graph.nodes["old"] === undefined, "the new mine stands: the old one goes")
    assert(nextFeeds(f).some((x) => x.node === "next" && x.key === "smelter.in-ore"), "and the port waits for the new one's belt")
    // B591: it leaves the plans, but stands and works until that belt does.
    const jobs = (): { held?: boolean }[] => faction.board.active.map((id) => faction.board.jobs[id]).filter((j) => j.payload.kind === "clear")
    const drill = s.find_entities_filtered({ type: "mining-drill", force: faction.force })[0]
    assert(faction.handovers?.length === 1 && faction.handovers[0].ports.join() === "smelt.in-ore", `it is held for the smelter's port: ${serpent.line(faction.handovers?.map((h) => h.ports))}`)
    assert(jobs().length > 0 && jobs().every((j) => j.held === true) && !drill.to_be_deconstructed(), "nobody may pick it up yet")
    const at0 = tkey(math.floor(drill.position.x), math.floor(drill.position.y))
    assert(leavingPieces(faction, s.name)[at0] === undefined && leavingPieces(faction, s.name, { "other.in": true })[at0] === undefined, "for other plans its ground is taken")
    assert(leavingPieces(faction, s.name, { "smelt.in-ore": true })[at0] === drill, "the plan that feeds the smelter may use it")
    // Without power it brings nothing: it goes.
    serviceRetiring(ctx)
    assert(faction.handovers === undefined && jobs().every((j) => j.held === undefined), "it brings nothing any more: it is let go")
  })

  // `norepair` seed 7718665, 506-513 min: the belts the old mine handed on left a splitter over in the mall's ore line; it was
  // picked up and nothing went back in its place.
  for (const kept of [false, true]) {
    test(`B623: a belt goes back where a retired mine's leftover splitter stood in another line${kept ? ", once the mine is let go" : ""}`, () => {
      const lab = createLab(48)
      const { faction, f } = testFaction(lab, 4, 4)
      const s = lab.surface
      const ox = math.floor(lab.origin.x)
      const oy = math.floor(lab.origin.y)
      const layout = newLayout()
      const old = placeDef(layout, "old", generatedModule("mining-outpost", { resource: "iron-ore", rows: 2, sides: 2 }), { x: ox - 40, y: oy + 24 })
      const lay = (id: string, from: string, to: string, steps: RouteStep[], extra: Partial<Route> = {}): void => commitRoute(layout, {
        id: routeId(`route:${id}`), conn: connectionId(id), item: "iron-ore", from: { module: moduleId(from), port: "out" }, to: { module: moduleId(to), port: "in-ore" },
        steps, tiles: steps.map((st) => st.kind === "splitter" ? tkey(st.x2!, st.y2!) : tkey(st.x, st.y)), spans: [], belt: "transport-belt", underground: "underground-belt", splitter: "splitter",
        length: steps.length, undergrounds: 0, cost: steps.length, ripped: 0, fixed: true, ...extra,
      } as unknown as Route)
      const east = (x1: number, x2: number, y: number): RouteStep[] => {
        const out: RouteStep[] = []
        for (let x = x1; x <= x2; x++) out.push({ kind: "belt", x: ox + x, y: oy + y, dir: 1 } as RouteStep)
        return out
      }
      const fork = (x: number, y: number, y2: number) => ({ x: ox + x, y: oy + y, dir: 1, x2: ox + x, y2: oy + y2 })
      // The mall's line. The old mine's line two tiles below has a tap that joins it; a new mine joins the old one's line past that tap.
      lay("mall", "other", "mall", east(-2, 12, 0))
      lay("old", "old", "smelt", east(-6, 12, 2))
      const join = fork(4, 0, 1)
      lay("tap", "old", "mall", [{ kind: "splitter", ...fork(0, 2, 1) } as RouteStep, ...east(1, 3, 1), { kind: "splitter", ...join } as RouteStep], { tapOf: routeId("route:old"), mergeSplitter: join } as Partial<Route>)
      const take = fork(8, 2, 3)
      lay("new", "new", "smelt", [...east(2, 7, 3), { kind: "splitter", ...take } as RouteStep], { mergeSplitter: take } as Partial<Route>)
      const st = stampParts(s, faction.force, layout, { modules: [moduleId("old")], routes: [...layout.routeOrder], poles: [] }, false)
      assert(st.failed.length === 0, st.failed.join("; "))
      f.layout = layout
      const tick = game.tick
      const n = node(f.graph, old, "outpost", "iron-ore", 2, tick)
      const spot = { x: ox + 4.5, y: oy + 0.5 }
      const found = (name: string): LuaEntity | undefined => s.find_entities_filtered({ name, position: spot, force: faction.force })[0]
      assert(found("splitter") !== undefined && found("transport-belt") === undefined, "the splitter stands in the mall's line")
      const chest = s.create_entity({ name: "iron-chest", position: at(lab, 6.5, 6.5), force: faction.force })!
      chest.insert({ name: "transport-belt", count: 10 })
      addStockpile(faction, chest)
      relocate({ faction, f, config: getConfig(), surface: s, tick }, n, "test", "goes", 0, kept ? ["smelt.in-ore"] : [])
      assert(f.layout.routes[routeId("route:mall")] !== undefined && f.layout.routes[routeId("route:tap")] === undefined, "the mall's line stays, the tap goes")
      const swaps = faction.board.active.map((id) => faction.board.jobs[id]).filter((j) => j.payload.kind === "upgrade")
      assert(swaps.length === 1 && swaps[0].payload.kind === "upgrade" && swaps[0].payload.target === found("splitter"), `one swap, over that splitter (${swaps.length})`)
      if (kept) {
        assert(!isReady(faction.board, swaps[0], game.tick), "the old mine still sends ore through the splitter: it stays for now")
        assert(heldOutputs(faction, s.name)[tkey(ox + 5, oy + 1)] === true, "no other plan lays a belt at its open output")
        release(faction, faction.handovers![0], "test")
      }
      async(60 * 60 * 5)
      on_tick(() => {
        assert(found("splitter") !== undefined || found("transport-belt") !== undefined, "the mall's line is never cut")
        if (found("splitter") !== undefined) return
        assert(found("transport-belt")!.direction === EAST, "the belt runs on")
        done()
        return false
      })
    })
  }

  test("B591: a build lays what touches nothing standing first; then the old line goes and the rest follows", () => {
    const lab = createLab(24)
    const { faction } = testFaction(lab, 0, 0)
    const s = lab.surface
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    // An old line runs east across the way of a new one that runs north.
    const old: LuaEntity[] = []
    for (let x = -3; x <= 3; x++) old.push(s.create_entity({ name: "transport-belt", position: { x: ox + x + 0.5, y: oy + 0.5 }, direction: EAST, force: faction.force })!)
    const ids = old.map((e) => addClearJob(faction, e))
    hold(faction, "old", ["smelt.in"], ids)
    const specs = [3, 2, 1, 0, -1, -2].map((y) => ({ name: "transport-belt", x: ox + 0.5, y: oy + y + 0.5, dir: NORTH, owner: "route:x" })) as unknown as Parameters<typeof placeBeforeBreak>[2]
    const jobs = placeBeforeBreak(s, faction, specs, [], [], () => true, { priority: 50 })
    const ghost = (y: number): boolean => s.find_entities_filtered({ name: "entity-ghost", position: { x: ox + 0.5, y: oy + y + 0.5 } }).length > 0
    assert(jobs.length === 4 && ghost(3) && ghost(2) && ghost(-1) && ghost(-2), `all but the crossing and the belt that would run into it (${jobs.length})`)
    assert(!ghost(0) && !ghost(1), "those two wait")
    assert(old.every((e) => e.valid && !e.to_be_deconstructed()) && ids.every((id) => !isReady(faction.board, faction.board.jobs[id], game.tick)), "the old line works on")
    release(faction, faction.handovers![0], "test")
    assert(faction.handovers === undefined && ids.every((id) => isReady(faction.board, faction.board.jobs[id], game.tick)), "then it goes")
  })

  test("B618: no other plan lays a belt where an old mine that still produces puts its ore", () => {
    const lab = createLab(24)
    const { faction } = testFaction(lab, 0, 0)
    const s = lab.surface
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    const put = (name: string, x: number, y: number, direction: defines.direction): LuaEntity => s.create_entity({ name, position: { x: ox + x, y: oy + y }, direction, force: faction.force })!
    // A splitter going west (two tiles tall), a belt going north and a burner drill dropping north.
    const splitter = put("splitter", 0.5, 1, defines.direction.west)
    const belt = put("transport-belt", 6.5, 0.5, NORTH)
    const drill = put("burner-mining-drill", -6, 6, NORTH)
    hold(faction, "old", ["smelt.in"], [splitter, belt, drill].map((e) => addClearJob(faction, e)))
    const drop = drill.drop_position
    const outs = [{ x: ox - 1, y: oy }, { x: ox - 1, y: oy + 1 }, { x: ox + 6, y: oy - 1 }, { x: math.floor(drop.x), y: math.floor(drop.y) }]
    const found = heldOutputs(faction, s.name)
    for (const o of outs) assert(found[tkey(o.x, o.y)] === true, `the old mine feeds ${o.x - ox},${o.y - oy}`)
    assert(found[tkey(ox + 1, oy)] === undefined && found[tkey(ox + 6, oy + 1)] === undefined, "not what is behind it")
    const ground = { block: () => FREE, ore: () => undefined } as unknown as Parameters<typeof claimView>[2]
    const other = claimView(faction.name, s.name, ground, false)
    const heir = claimView(faction.name, s.name, ground, true, true, { "smelt.in": true })
    for (const o of outs) {
      assert(other.block(o.x, o.y) === OWN, `closed to other plans: ${o.x - ox},${o.y - oy}`)
      assert(heir.block(o.x, o.y) === FREE, `open to the plan that takes its place: ${o.x - ox},${o.y - oy}`)
    }
    release(faction, faction.handovers![0], "test")
    assert(heldOutputs(faction, s.name)[tkey(ox - 1, oy)] === undefined, "nothing is kept once it goes")
  })

  test("B614: of a long old line only the pieces in the way of the last new ones go before them", () => {
    const lab = createLab(24)
    const { faction } = testFaction(lab, 0, 0)
    const s = lab.surface
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    const old: LuaEntity[] = []
    for (let x = -15; x <= 15; x++) old.push(s.create_entity({ name: "transport-belt", position: { x: ox + x + 0.5, y: oy + 0.5 }, direction: EAST, force: faction.force })!)
    // The new line runs north across it: its far ends stand, the crossing and the two belts beside it are still to come.
    for (const y of [3, 2, -2]) s.create_entity({ name: "transport-belt", position: { x: ox + 0.5, y: oy + y + 0.5 }, direction: NORTH, force: faction.force })
    const belts = [3, 2, 1, 0, -1, -2].map((y) => ({ name: "transport-belt", x: ox + 0.5, y: oy + y + 0.5, dir: NORTH, owner: "route:x" })) as unknown as Parameters<typeof inTheWay>[2]
    const xs = (es: LuaEntity[]): string => es.map((e) => `${math.floor(e.position.x) - ox}`).join(",")
    assert(xs(inTheWay(s, faction, belts, old)) === "-1,0,1", `the belt on the crossing and its neighbours (${xs(inTheWay(s, faction, belts, old))})`)
    // An old underground a new one could pair with is in the way too, though it is tiles away.
    const far = s.create_entity({ name: "underground-belt", position: { x: ox + 8.5, y: oy - 5.5 }, direction: NORTH, type: "input", force: faction.force } as never) as unknown as LuaEntity
    const ug = [{ name: "underground-belt", x: ox + 8.5, y: oy - 8.5, dir: NORTH, ioType: "output", owner: "route:x" }] as unknown as Parameters<typeof inTheWay>[2]
    const got = inTheWay(s, faction, ug, [...old, far])
    assert(got.length === 1 && got[0] === far, `the underground only (${got.length})`)
  })

  test("D67, D76: a science chain's mine with less than factory-mine-lead-minutes of ore left retires; 0 turns it off", () => {
    const lab = createLab(48)
    const { faction, f } = testFaction(lab, 30, 30)
    const s = lab.surface
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    for (let x = -20; x < 0; x++) for (let y = 22; y < 40; y++) s.create_entity({ name: "iron-ore", position: at(lab, x + 0.5, y + 0.5), amount: 1 })
    scan(lab, faction.force)
    const layout = newLayout()
    const mine = placeDef(layout, "mine", generatedModule("mining-outpost", { resource: "iron-ore", rows: 2, sides: 2 }), { x: ox - 15, y: oy + 24 })
    const r = stampParts(s, faction.force, layout, { modules: [moduleId("mine")], routes: [], poles: [] }, false)
    assert(r.failed.length === 0, r.failed.join("; "))
    f.layout = layout
    const tick = game.tick
    node(f.graph, mine, "outpost", "iron-ore", 1, tick)
    addNode(f.graph, { id: moduleId("smelt"), role: "iron-plate>labs", kind: "module", item: "iron-plate", capacity: { inputs: [], outputs: [] }, planned: { inputs: [], outputs: [] }, powerW: 0, lifecycle: "built", status: "unknown", createdTick: tick, builtTick: tick })
    edge(f.graph, "iron-ore>iron-plate>labs=>iron-plate>labs.in-ore", moduleId("mine"), "out", moduleId("smelt"), "in-ore", "iron-ore", 1)
    const ctx = { faction, f, config: getConfig(), surface: s, tick: 3600 * 100 }
    setConfigOverride("factoryMineLeadMinutes", 0)
    assert(checkMineOre({ ...ctx, config: getConfig() }, false) === undefined, "0 = never")
    setConfigOverride("factoryMineLeadMinutes", 30)
    assert(checkMineOre({ ...ctx, config: getConfig() }, false) === "mine", "the mine starts retiring")
    assert(f.retiring?.["mine"] !== undefined && findModule(f.layout, moduleId("mine")) !== undefined, "recorded; the module stays until its replacement is built")
    // No replacement for a long time: a mine that still has ore keeps producing (D76 has no time limit).
    serviceRetiring({ ...ctx, tick: ctx.tick + 3600 * 60 })
    assert(f.retiring?.["mine"] !== undefined && findModule(f.layout, moduleId("mine")) !== undefined, "kept while it still has ore")
    // B73: a D55 retirement (the mine is short, one drill dry) is kept the same way while any drill still finds ore.
    delete f.retiring!["mine"]
    assert(beginRetire(ctx, f.graph.nodes["mine"], "D55 mine", "is worked out (test)"), "a D55 retirement starts")
    serviceRetiring({ ...ctx, tick: ctx.tick + 3600 * 60 })
    assert(f.retiring?.["mine"] !== undefined && findModule(f.layout, moduleId("mine")) !== undefined, "a D55 retirement keeps a mine that still has ore")
    setConfigOverride("factoryMineLeadMinutes", undefined)
  })
  test("P68 (b): a mine with plenty of ore left in all retires before its output falls short, and keeps running", () => {
    const lab = createLab(48)
    const { faction, f } = testFaction(lab, 30, 30)
    const s = lab.surface
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    for (let x = -20; x < 0; x++) for (let y = 22; y < 40; y++) s.create_entity({ name: "iron-ore", position: at(lab, x + 0.5, y + 0.5), amount: 20000 })
    scan(lab, faction.force)
    const layout = newLayout()
    const mine = placeDef(layout, "mine", generatedModule("mining-outpost", { resource: "iron-ore", rows: 2, sides: 2 }), { x: ox - 15, y: oy + 24 })
    const r = stampParts(s, faction.force, layout, { modules: [moduleId("mine")], routes: [], poles: [] }, false)
    assert(r.failed.length === 0, r.failed.join("; "))
    f.layout = layout
    const now = 3600 * 100
    node(f.graph, mine, "outpost", "iron-ore", 2, now)
    addNode(f.graph, { id: moduleId("smelt"), role: "iron-plate>labs", kind: "module", item: "iron-plate", capacity: { inputs: [], outputs: [] }, planned: { inputs: [], outputs: [] }, powerW: 0, lifecycle: "built", status: "unknown", createdTick: now, builtTick: now })
    edge(f.graph, "iron-ore>iron-plate>labs=>iron-plate>labs.in-ore", moduleId("mine"), "out", moduleId("smelt"), "in-ore", "iron-ore", 2)
    setConfigOverride("factoryMineLeadMinutes", 30)
    const check = () => checkMineOre({ faction, f, config: getConfig(), surface: s, tick: now }, false)
    const n = f.graph.nodes["mine"]
    n.builtTick = now - 3600 * 100
    assert(check() === undefined, "rich ore everywhere: kept")
    // One drill of four stands on nearly nothing: a quarter of the output goes within minutes.
    const drills = s.find_entities_filtered({ type: "mining-drill", force: faction.force, area: { left_top: { x: mine.rect.x, y: mine.rect.y }, right_bottom: { x: mine.rect.x + mine.rect.w, y: mine.rect.y + mine.rect.h } } })
    assert(drills.length === 4, `four drills (${drills.length})`)
    for (const e of s.find_entities_filtered({ type: "resource", area: drills[0].mining_area })) e.amount = 1
    n.builtTick = now - 3600 * 10
    assert(check() === undefined, "a mine younger than the lead is not replaced")
    n.builtTick = now - 3600 * 100
    f.constraints = {}
    setConstraint(f.constraints, "noMerge", "iron-plate>labs.in-ore")
    assert(check() === undefined, "no replacement could be connected while it runs: left to D55")
    f.constraints = {}
    // B457: the belt was planned for a tenth of what its consumers have grown to take.
    for (const id of f.graph.edgeOrder) f.graph.edges[id].plannedRate = 0.2
    n.measured = { outputs: [{ item: "iron-ore", perSecond: 0.2 }] } as never
    assert(check() === undefined, "three drills still give the little it is asked for")
    n.measured = { outputs: [{ item: "iron-ore", perSecond: 2 }] } as never
    assert(check() === "mine", "it starts retiring, reckoned from what it makes")
    const rec = f.retiring!["mine"]
    assert(rec.early === true && rec.depleting === undefined, "early: B259 may not take it down yet")
    // A port that turns out to take no merge does not take the running mine down.
    setConstraint(f.constraints, "noMerge", "iron-plate>labs.in-ore")
    serviceRetiring({ faction, f, config: getConfig(), surface: s, tick: now })
    assert(f.retiring!["mine"] !== undefined && findModule(f.layout, moduleId("mine")) !== undefined, "it keeps running")
    // Half its drills dry (the old rule): now it counts as depleting.
    n.measured = { missing: { depleted: 0.5 } } as never
    check()
    assert(rec.depleting === true && rec.early === undefined, "worked out: B259 applies again")
    setConfigOverride("factoryMineLeadMinutes", undefined)
  })
  test("eff1 seed 3333: a leftover ghost lifted for one rock does not crash the next rock under it", () => {
    // The pumpjack ghost covered several rocks whose first clear jobs had ended; lifting it for the first rock removed
    // it, and the log line for the next rock read its name: "LuaEntity API call when LuaEntity was invalid".
    const lab = createLab(32)
    const { faction, f } = testFaction(lab, 20, 20)
    const s = lab.surface
    const x = math.floor(lab.origin.x) + 0.5
    const y = math.floor(lab.origin.y) + 0.5
    // Obstacles first: script-creating an entity on a ghost removes the ghost.
    const rocks = [s.create_entity({ name: "huge-rock", position: { x: x - 1, y: y - 1 } })!, s.create_entity({ name: "huge-rock", position: { x: x + 1, y: y + 1 } })!]
    assert(rocks.every((r) => r !== undefined), "two rocks under the ghost")
    const ghost = s.create_entity({ name: "entity-ghost", inner_name: "assembling-machine-1", position: { x, y }, force: faction.force })!
    assert(ghost.valid, "the ghost stands over the rocks")
    const g = { id: "g-eff1", clearing: {} } as unknown as FactoryGoal
    const ended = -1 as unknown as NonNullable<FactoryGoal["clearing"]>[string]
    for (const r of rocks) g.clearing![`${r!.position.x},${r!.position.y}`] = ended
    replanGhostsNow(faction, f, g, [ghost])
    assert(!ghost.valid, "the ghost was lifted for the first rock")
    assert(rocks.every((r) => g.clearing![`${r!.position.x},${r!.position.y}`] !== ended), "both rocks got a new clear job")
    destroyFaction(faction.name)
  })
  test("B98: a growth that waited for a goal still building is not planned again until that goal's node is built", () => {
    const lab = createLab(32)
    const { faction, f } = testFaction(lab, 20, 20)
    const tick = game.tick
    node(f.graph, placeDef(f.layout, "mine", generatedModule("mining-outpost", { resource: "iron-ore", rows: 2, sides: 2 }), { x: math.floor(lab.origin.x) - 10, y: math.floor(lab.origin.y) }), "outpost", "iron-ore", 1, tick)
    addNode(f.graph, { id: moduleId("rep"), role: "rep", kind: "module", item: "iron-plate", capacity: { inputs: [], outputs: [] }, planned: { inputs: [], outputs: [] }, powerW: 0, lifecycle: "building", status: "unknown", createdTick: tick })
    f.growWaits = { mine: "rep" }
    const goals = f.goals.length
    const growth = { role: f.graph.nodes["mine"].role, node: "mine", units: 1, need: 0, have: 0, reclaim: true }
    assert(growNow(faction, f, growth) === "wait", "still waiting: no plan")
    assert(f.goals.length === goals && f.growthDiagnostics?.["mine"] === undefined, "nothing planned")
    f.graph.nodes["rep"].lifecycle = "built"
    growNow(faction, f, growth)
    assert(f.growWaits["mine"] === undefined, "built: the wait is over and the growth is planned again")
  })

  test("P85: a worn-out mine whose move picks up more than the cap allows is replaced instead; without the setting it moves", () => {
    const lab = createLab(48)
    const { faction, f } = testFaction(lab, 30, 30)
    const s = lab.surface
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    const region = { x: ox - 48, y: oy - 48, w: 96, h: 96 }
    for (let x = -38; x < 42; x++) for (let y = 22; y < 36; y++) s.create_entity({ name: "iron-ore", position: at(lab, x + 0.5, y + 0.5), amount: 1000 })
    const policy = selectPolicy("early-compact", {})
    const layout = newLayout()
    const t = scan(lab, faction.force)
    const view = terrainView(t)
    ;(storage.terrains ??= {})[f.terrain] = t
    const raw = miningOutpost(prototypeFacts, { resource: "iron-ore", rows: 2, sides: 1 })
    const mine: PlacedModule = { id: moduleId("mine"), canonical: raw, def: raw, transform: { rot: 0, mirror: false }, origin: { x: ox - 36, y: oy + 23 }, rect: { x: ox - 36, y: oy + 23, w: raw.footprint.w, h: raw.footprint.h }, fixed: true }
    prepareWholePatchPlacement(mine, view, prototypeFacts, region, policy, layout)
    commitModule(layout, mine, prototypeFacts, 2)
    const full = tryExpand(layout, view, prototypeFacts, policy, "mine", 1)
    assert(full.ok && mine.minePlan?.complete === true, `the mine is complete (${full.reason})`)
    placeDef(layout, "smelt", generatedModule("smelter-column", { recipe: "iron-plate", furnaces: 4 }), { x: ox - 5, y: oy - 20 })
    const job = runJob(newRoutingJob({ modules: [], connections: [{ id: connectionId("ore"), from: { module: moduleId("mine"), port: "out" }, to: { module: moduleId("smelt"), port: "in-ore" } }], center: { x: ox, y: oy }, region }, beltTiers(prototypeFacts)[0], layout), view, prototypeFacts, policy, 1e6)
    assert(job.phase === "done", "routed")
    const placed = findModule(job.layout, moduleId("mine"))!
    const r = stampParts(s, faction.force, job.layout, { modules: [moduleId("mine"), moduleId("smelt")], routes: [routeId("route:ore")], poles: [] }, false)
    assert(r.failed.length === 0, r.failed.join("; "))
    // A line of this kind is never put back in part (P138): the move picks up more than the cap of 1 below.
    job.layout.routes[routeId("route:ore")].external = true
    f.layout = job.layout
    const tick = game.tick
    node(f.graph, placed, "outpost", "iron-ore", 1, tick)
    node(f.graph, findModule(job.layout, moduleId("smelt"))!, "module", "iron-plate", 1, tick)
    edge(f.graph, "ore", moduleId("mine"), "out", moduleId("smelt"), "in-ore", "iron-ore", 1)
    // The ore its drills reach is used up; the rest of the patch is untouched.
    for (const e of s.find_entities_filtered({ type: "resource", area: { left_top: { x: placed.rect.x - 2, y: placed.rect.y - 2 }, right_bottom: { x: placed.rect.x + placed.rect.w + 2, y: placed.rect.y + placed.rect.h + 2 } } })) e.destroy()
    const remedy = { key: "deplete:mine", kind: "deplete" as const, node: "mine", why: "P85 test" }
    const goals = f.goals.length
    setConfigOverride("factoryGrowMaxPickup", 1)
    setConfigOverride("mineMovesCapped", true)
    const refused = remedyNow(faction, f, remedy)
    assert(f.goals.length === goals && findModule(f.layout, moduleId("mine"))!.origin.x === placed.origin.x, `it does not move (${refused.join("; ")})`)
    assert(f.retiring?.["mine"] !== undefined, `it retires, and runs until a new mine replaces it (${refused.join("; ")})`)
    assert(f.growthDiagnostics?.["mine"] === undefined, `the move could be planned (${f.growthDiagnostics?.["mine"]?.reason ?? ""})`)
    // The setting off (today's D55): the same move goes ahead, whatever it picks up.
    f.retiring = {}
    setConfigOverride("mineMovesCapped", false)
    // B479 (`rn60` seed 3891760): a repair is still placing the belt the move reroutes: the move waits for it.
    const repair = { id: "g-b479", kind: "repair", status: "building", nodes: [], edges: [], techs: [], attempts: 1, radius: 0, createdTick: game.tick, plannedTick: game.tick, placed: 0, rounds: 0, growBuild: { phase: "clear", clearJobs: [], add: [{ name: "transport-belt", x: ox + 0.5, y: oy + 0.5, dir: 0, owner: "route:ore" }], ghosts: [], placeJobs: [] } } as unknown as FactoryGoal
    f.goals.push(repair)
    const waited = remedyNow(faction, f, remedy)
    assert(f.goals.length === goals + 1 && f.growWaits?.["mine"] === "g-b479" && f.retiring["mine"] === undefined, `it waits for the repair (${waited.join("; ")})`)
    assert(findModule(f.layout, moduleId("mine"))!.origin.x === placed.origin.x, "and has not moved")
    // The repair stalls: it ends, and the move takes its pieces over.
    repair.plannedTick = game.tick - 1000000
    repair.createdTick = game.tick - 1000000
    const moved = remedyNow(faction, f, remedy)
    assert(repair.status === "failed" && repair.growBuild!.phase === "done", `the stalled repair hands over (${repair.status})`)
    assert(f.goals.length === goals + 2 && f.retiring["mine"] === undefined, `it moves (${moved.join("; ")})`)
    assert(findModule(f.layout, moduleId("mine"))!.origin.x !== placed.origin.x, "to another part of the patch")
    setConfigOverride("factoryGrowMaxPickup", undefined)
    setConfigOverride("mineMovesCapped", undefined)
  })

  test("P138: a worn-out mine moves and its ore lines stay but for the first stretch; the built belts join", () => {
    const lab = createLab(48)
    const { faction, f } = testFaction(lab, 30, 30)
    const s = lab.surface
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    const region = { x: ox - 48, y: oy - 48, w: 96, h: 96 }
    for (let x = -38; x < 42; x++) for (let y = 22; y < 36; y++) s.create_entity({ name: "iron-ore", position: at(lab, x + 0.5, y + 0.5), amount: 1000 })
    const policy = { ...selectPolicy("early-compact", {}), topology: "splitter-tap" as const }
    const layout = newLayout()
    const t = scan(lab, faction.force)
    const view = terrainView(t)
    ;(storage.terrains ??= {})[f.terrain] = t
    const raw = miningOutpost(prototypeFacts, { resource: "iron-ore", rows: 2, sides: 1 })
    const mine: PlacedModule = { id: moduleId("mine"), canonical: raw, def: raw, transform: { rot: 0, mirror: false }, origin: { x: ox - 36, y: oy + 23 }, rect: { x: ox - 36, y: oy + 23, w: raw.footprint.w, h: raw.footprint.h }, fixed: true }
    prepareWholePatchPlacement(mine, view, prototypeFacts, region, policy, layout)
    commitModule(layout, mine, prototypeFacts, 2)
    assert(tryExpand(layout, view, prototypeFacts, policy, "mine", 1).ok, "the mine is complete")
    placeDef(layout, "smelt", generatedModule("smelter-column", { recipe: "iron-plate", furnaces: 4 }), { x: ox - 5, y: oy - 20 })
    placeDef(layout, "smelt2", generatedModule("smelter-column", { recipe: "iron-plate", furnaces: 4 }), { x: ox + 20, y: oy - 20 })
    const conns = ["smelt", "smelt2"].map((to) => ({ id: connectionId(`ore-${to}`), from: { module: moduleId("mine"), port: "out" }, to: { module: moduleId(to), port: "in-ore" } }))
    const job = runJob(newRoutingJob({ modules: [], connections: conns, center: { x: ox, y: oy }, region }, beltTiers(prototypeFacts)[0], layout), view, prototypeFacts, policy, 1e6)
    assert(job.phase === "done", "routed")
    const placed = findModule(job.layout, moduleId("mine"))!
    const from = { ...placed.origin }
    const r = stampParts(s, faction.force, job.layout, { modules: [moduleId("mine"), moduleId("smelt"), moduleId("smelt2")], routes: [...job.layout.routeOrder], poles: [] }, false)
    assert(r.failed.length === 0, r.failed.join("; "))
    for (const rid of job.layout.routeOrder) assert(followRoute(s, job.layout, job.layout.routes[rid]) === undefined, `${rid} connects before the move`)
    f.layout = job.layout
    const tick = game.tick
    node(f.graph, placed, "outpost", "iron-ore", 1, tick)
    for (const to of ["smelt", "smelt2"]) {
      node(f.graph, findModule(job.layout, moduleId(to))!, "module", "iron-plate", 1, tick)
      edge(f.graph, `ore-${to}`, moduleId("mine"), "out", moduleId(to), "in-ore", "iron-ore", 0.5)
    }
    for (const e of s.find_entities_filtered({ type: "resource", area: { left_top: { x: placed.rect.x - 2, y: placed.rect.y - 2 }, right_bottom: { x: placed.rect.x + placed.rect.w + 2, y: placed.rect.y + placed.rect.h + 2 } } })) e.destroy()
    const before = partEntities(job.layout, { modules: [], routes: [...job.layout.routeOrder], poles: [] })
    const said = remedyNow(faction, f, { key: "deplete:mine", kind: "deplete" as const, node: "mine", why: "P138 test" })
    const now = findModule(f.layout, moduleId("mine"))!
    assert(now.origin.x !== from.x || now.origin.y !== from.y, `it moves (${said.join("; ")})`)
    // The world as the goal leaves it: the old mine and the lost stretch go, the new pieces come.
    const lines = partEntities(f.layout, { modules: [], routes: [...f.layout.routeOrder], poles: [] })
    const d = entityDiff([...before, ...partEntities({ ...job.layout, modules: [placed] }, { modules: [moduleId("mine")], routes: [], poles: [] })], [...lines, ...partEntities(f.layout, { modules: [moduleId("mine")], routes: [], poles: [] })])
    const belts = d.remove.filter((e) => e.owner !== "mine").length
    log(`[P138 finding] ${before.length} line pieces, ${belts} picked up`)
    assert(belts * 4 < before.length, `most of the lines stay (${belts} of ${before.length} picked up)`)
    for (const e of s.find_entities_filtered({ type: "entity-ghost", force: faction.force })) e.destroy()
    for (const e of d.remove) s.find_entity(e.name, { x: e.x, y: e.y })?.destroy()
    for (const e of d.add) {
      const built = s.create_entity({ name: e.name, position: { x: e.x, y: e.y }, direction: e.dir, force: faction.force, type: e.ioType } as never)
      assert(built !== undefined, `${e.name} at ${e.x},${e.y}`)
    }
    for (const rid of f.layout.routeOrder) {
      const broken = followRoute(s, f.layout, f.layout.routes[rid])
      assert(broken === undefined, `${rid} connects after the move: ${broken}`)
    }
  })

  test("B443: a smelter that ran dry without a fuel belt is asked a new one of the design; a steam block is not", () => {
    const lab = createLab(32)
    const { faction, f } = testFaction(lab, 20, 20)
    const layout = newLayout()
    const smelter = placeDef(layout, "sm", generatedModule("smelter-column", { recipe: "copper-plate", furnaces: 4 }), { x: math.floor(lab.origin.x) - 10, y: math.floor(lab.origin.y) - 10 })
    const steam = placeDef(layout, "pw", generatedModule("steam-block", { boilers: 1 }), { x: math.floor(lab.origin.x) + 4, y: math.floor(lab.origin.y) - 10 })
    f.layout = layout
    node(f.graph, smelter, "module", "copper-plate", 0.2, game.tick)
    node(f.graph, steam, "power", "electricity", 0, game.tick)
    const role = f.graph.nodes["sm"].role
    f.graph.nodes["sm"].capacity = { inputs: smelter.canonical.rates.inputs, outputs: smelter.canonical.rates.outputs }
    const said = remedyNow(faction, f, { key: "upkeep:sm", kind: "upkeep", node: "sm", why: "B443 test" })
    assert(f.fuelAsk?.[role] === true, `the smelter is asked for (${said.join("; ")})`)
    remedyNow(faction, f, { key: "upkeep:pw", kind: "upkeep", node: "pw", why: "B443 test" })
    assert(Object.keys(f.fuelAsk ?? {}).length === 1, "the steam block is the crew's")
    const asks = feedAsks(f, "coal")
    assert(asks.length === 1 && asks[0].to === role && asks[0].toPort === "in-fuel" && asks[0].rate > 0, "one ask, at the smelter's fuel port")
    // B447: an ore belt is asked for too, at the planned rate, not the full one.
    f.graph.nodes["sm"].planned = { inputs: [{ item: "copper-ore", perSecond: 0.2 }], outputs: [] }
    remedyNow(faction, f, { key: "feed:sm:copper-ore", kind: "upkeep", node: "sm", item: "copper-ore", why: "B447 test" })
    const both = feedAsks(f, "coal")
    assert(both.length === 2 && both[1].item === "copper-ore" && both[1].toPort === "in-ore" && both[1].rate === 0.2, `fuel and ore (${both.map((a) => `${a.item} ${a.rate}`).join(", ")})`)
    // B563: a module with two ports for the item asks for both, an even share each; a pipe port counts as well.
    const ports = (findModule(f.layout, moduleId("sm"))!.canonical as unknown as { ports: { id: string; kind: string; item?: string }[] }).ports
    const ore = ports.find((p) => p.id === "in-ore")!
    ports.push({ ...ore, id: "in-ore-2", kind: "pipe-in" })
    const shared = feedAsks(f, "coal").filter((a) => a.item === "copper-ore")
    assert(shared.length === 2 && shared[1].toPort === "in-ore-2" && shared[0].rate === 0.1 && shared[1].rate === 0.1, `both ports (${shared.map((a) => `${a.toPort} ${a.rate}`).join(", ")})`)
    ports.pop()
    ;(f.retiring ??= {})[role] = {} as never
    assert(feedAsks(f, "coal").length === 0, "not while it is on its way out")
    assert(f.fuelAsk?.[role] === true, "still asked if it stays after all")
    delete f.graph.nodes["sm"]
    f.graph.nodeOrder.splice(f.graph.nodeOrder.indexOf(moduleId("sm")), 1)
    assert(feedAsks(f, "coal").length === 0 && f.fuelAsk?.[role] === undefined && f.feedAsk?.[role] === undefined, "the asks end with their module")
  })
  test("D54: an empty boiler gets a whole stack of coal by hand, once; a boiler with any coal does not", () => {
    const lab = createLab(32)
    const { faction, f } = testFaction(lab, 20, 20)
    const s = lab.surface
    const layout = newLayout()
    const steam = placeDef(layout, "pw", generatedModule("steam-block", { boilers: 2 }), { x: math.floor(lab.origin.x) - 10, y: math.floor(lab.origin.y) - 10 })
    const r = stampParts(s, faction.force, layout, { modules: [moduleId("pw")], routes: [], poles: [] }, false)
    assert(r.failed.length === 0, r.failed.join("; "))
    f.layout = layout
    const boilers = s.find_entities_filtered({ name: "boiler", force: faction.force, area: [{ x: steam.rect.x, y: steam.rect.y }, { x: steam.rect.x + steam.rect.w, y: steam.rect.y + steam.rect.h }] })
    assert(boilers.length === 2, `two boilers (${boilers.length})`)
    boilers[1].insert({ name: "coal", count: 1 })
    const ctx = { faction, f, surface: s, tick: game.tick, entities: {} }
    const fuelJobs = () => {
      const out: { count: number; target: unknown }[] = []
      for (const id of faction.board.active) {
        const p = faction.board.jobs[id].payload
        if (p.kind === "fuel") out.push({ count: p.count, target: p.target })
      }
      return out
    }
    refuelBoilers(ctx, "pw", "coal")
    const jobs = fuelJobs()
    assert(jobs.length === 1, `one fuel job (${jobs.length})`)
    assert(jobs[0].target === boilers[0] && jobs[0].count === prototypes.item["coal"].stack_size, `a whole stack for the empty boiler (${jobs[0].count})`)
    refuelBoilers(ctx, "pw", "coal")
    assert(fuelJobs().length === 1, "not queued twice")
    // B440: with a coal belt, an empty boiler is left to it while the fuelled ones carry the load; with none left it is not.
    node(f.graph, steam, "power", "electricity", 0, game.tick)
    const own = () => selfFuelled(faction, f, s, "coal", "boiler")["pw"] === true
    assert(s.find_entities_filtered({ type: "generator", force: faction.force })[0]?.electric_network_id !== undefined, "the engines are on a network")
    assert(!own(), "no coal belt: fed by hand")
    addEdge(f.graph, { id: "e:coal", role: "coal>power=>power.in-fuel", kind: "belt", item: "coal", from: "mine", to: "pw" } as never)
    assert(!own(), "a fuelled boiler without water makes nothing and does not count")
    for (const b of boilers) b.insert_fluid({ name: "water", amount: 200 })
    for (const b of boilers) b.insert({ name: "coal", count: 5 })
    async(120)
    after_ticks(5, () => {
      assert(own(), "a coal belt and one boiler to spare: left to the belt")
      for (const b of boilers) b.get_fuel_inventory()!.clear()
      assert(!own(), "every boiler empty: fed by hand")
      done()
    })
  })
  test("P74 (c): a dead steam block with no coal in the depot is restarted from coal on an own belt and in an own chest", () => {
    // rx8 seed 2229258: the depot held 8 coal, no coal patch was left to gather, and the mall's coal belt stood backed up;
    // nine boiler fuel jobs were never claimed. The reserve registers the faction's own belt and chest holding coal.
    const lab = createLab(40)
    const { faction, f } = testFaction(lab, 12, 12)
    const s = lab.surface
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    const layout = newLayout()
    const steam = placeDef(layout, "pw", generatedModule("steam-block", { boilers: 1 }), { x: ox - 12, y: oy - 20 })
    const r = stampParts(s, faction.force, layout, { modules: [moduleId("pw")], routes: [], poles: [] }, false)
    assert(r.failed.length === 0, r.failed.join("; "))
    // A coal mine (no drills needed here) whose module holds a chest of coal, 20 tiles from the block.
    const mine = placeDef(layout, "coalmine", generatedModule("mining-outpost", { resource: "coal", rows: 2, sides: 2 }), { x: ox + 14, y: oy - 20 })
    const chest = s.create_entity({ name: "wooden-chest", position: { x: mine.rect.x + 0.5, y: mine.rect.y + 0.5 }, force: faction.force })!
    chest.insert({ name: "coal", count: 30 })
    // A coal route to some consumer: 6 belt tiles to a dead end, backed up with coal.
    const by = oy + 4
    const steps: { kind: "belt"; x: number; y: number; dir: number }[] = []
    const belts: LuaEntity[] = []
    for (let i = 0; i < 6; i++) {
      steps.push({ kind: "belt", x: ox - 10 + i, y: by, dir: 1 })
      belts.push(s.create_entity({ name: "transport-belt", position: { x: ox - 10 + i + 0.5, y: by + 0.5 }, direction: defines.direction.east, force: faction.force })!)
    }
    for (const b of belts) for (const li of [1, 2]) for (const at_ of [0.125, 0.375, 0.625, 0.875]) b.get_transport_line(li as defines.transport_line).insert_at(at_, { name: "coal", count: 1 })
    layout.routes["route:coal"] = { id: routeId("route:coal"), conn: connectionId("coal"), item: "coal", to: { module: "consumer", port: "in" }, steps, tiles: [], spans: [], belt: "transport-belt", underground: "underground-belt", splitter: "splitter", length: 6, undergrounds: 0, cost: 6, ripped: 0 } as never
    layout.routeOrder.push(routeId("route:coal"))
    f.layout = layout
    const tick = game.tick
    node(f.graph, findModule(layout, moduleId("pw"))!, "power", "electricity", 0, tick)
    node(f.graph, findModule(layout, moduleId("coalmine"))!, "outpost", "coal", 1, tick)
    const boiler = s.find_entities_filtered({ name: "boiler", force: faction.force, area: [{ x: steam.rect.x, y: steam.rect.y }, { x: steam.rect.x + steam.rect.w, y: steam.rect.y + steam.rect.h }] })[0]
    assert(boiler !== undefined, "a boiler")
    const onBelts = () => {
      let n = 0
      for (const b of belts) n += b.get_transport_line(1).get_item_count("coal") + b.get_transport_line(2).get_item_count("coal")
      return n
    }
    const beltCoal = onBelts()
    assert(beltCoal >= 40, `coal backed up on the belt (${beltCoal})`)
    // The factory's upkeep (D54 refuel jobs, then the reserve) and the brain's supply registration, as the game runs them.
    const upkeep = () => {
      const ctx = { faction, f, surface: s, tick: game.tick, entities: {} }
      const need = refuelBoilers(ctx, "pw", "coal")
      updateFuelReserve(faction, f, s, "coal", need > 0 ? ["pw"] : [], need, getConfig().supplyMinTake)
      const points = []
      for (const p of reservePoints(faction.name, "coal")) points.push({ entity: p.entity, inventory: defines.inventory.chest, kind: p.kind, item: p.item })
      setSupplies(faction, points)
    }
    upkeep()
    assert((f.fuelReserve ?? []).length > 0, "the reserve is registered")
    assert(f.fuelReserve!.indexOf(chest) >= 0, `the chest is in the reserve (belts hold ${beltCoal} of 50)`)
    // B404 (fx11/rx11, 25-32 game-min): a member putting coal back looked for a chest inventory on a reserve belt (nil).
    assert(sameItemChests(faction, "coal").length === 0, "nobody puts fuel back into the reserve")
    let n = 0
    async(60 * 60 * 6)
    on_tick(() => {
      n++
      if (n % 300 === 0) upkeep()
      const fuel = boiler.get_fuel_inventory()!.get_item_count("coal")
      if (fuel > 0 || n >= 60 * 60 * 5) {
        log(`[p74] boiler ${fuel} coal; belts ${onBelts()} of ${beltCoal}; chest ${chest.get_item_count("coal")} of 30; reserve ${(f.fuelReserve ?? []).length}`)
        assert(fuel >= 50, `the boiler got a whole stack (${fuel})`)
        assert(onBelts() < beltCoal, "coal was picked off the belt")
        assert(chest.get_item_count("coal") < 30, "and taken from the chest")
        upkeep()
        assert(f.fuelReserve === undefined, "the reserve is cleared once no boiler waits")
        done()
        return false
      }
    })
  })

  test("B47: a module whose own pole is gone is repaired through its power edge (the pole is re-placed, not its machines)", () => {
    const c = chainLab()
    const s = c.lab.surface
    const g = c.f.graph
    const tick = game.tick
    addNode(g, { id: moduleId("pw"), role: "power", kind: "power", item: "electricity", capacity: { inputs: [], outputs: [] }, planned: { inputs: [], outputs: [] }, powerW: 0, lifecycle: "built", status: "unknown", createdTick: tick, builtTick: tick })
    addEdge(g, { id: "e:power=>gears", role: "power=>gears", kind: "power", item: "electricity", from: moduleId("pw"), to: moduleId("gears"), plannedRate: 0, physical: [] })
    const m = c.gears
    const area = { left_top: { x: m.rect.x, y: m.rect.y }, right_bottom: { x: m.rect.x + m.rect.w, y: m.rect.y + m.rect.h } }
    const poles = s.find_entities_filtered({ area, type: "electric-pole" })
    assert(poles.length > 0, "the gear row has its own poles")
    const gone = poles[0].position
    poles[0].destroy()
    let goal: FactoryGoal | undefined
    async(60 * 60 * 6)
    reconcileUntil(c.faction, c.f, 60 * 60 * 5, () => undefined, () => {
      goal = c.f.goals.filter((x) => x.kind === "repair")[0]
      // B101: a repair's ghosts follow its clear phase (trees in the way first).
      return goal !== undefined && goal.growBuild?.phase !== "clear"
    }, (ok) => {
      log(`[b47] ${describe_(g, c.f)}\n  remedies ${serpent.line(c.f.reconciler?.log)}`)
      assert(ok, `a repair goal (gears ${g.nodes.gears.status}, cause ${g.nodes.gears.cause?.why})`)
      const ghosts = s.find_entities_filtered({ ghost_name: "small-electric-pole", position: gone })
      assert(ghosts.length === 1, `the module's pole is ghosted again (${ghosts.length})`)
      assert(s.find_entities_filtered({ area, type: "entity-ghost" }).length === 1, "nothing else of the module")
      done()
    })
  })

  test("B282: a power repair re-places a lost layout pole of another pole line", () => {
    // acc7 seed 44444: pole islands hung off the grid through other lines' poles the world had lost; every repair checked
    // only the edge's own line and said "nothing missing (the layout's poles reach it)".
    const c = chainLab()
    const s = c.lab.surface
    const g = c.f.graph
    const tick = game.tick
    addNode(g, { id: moduleId("pw"), role: "power", kind: "power", item: "electricity", capacity: { inputs: [], outputs: [] }, planned: { inputs: [], outputs: [] }, powerW: 0, lifecycle: "built", status: "unknown", createdTick: tick, builtTick: tick })
    addEdge(g, { id: "e:power=>gears", role: "power=>gears", kind: "power", item: "electricity", from: moduleId("pw"), to: moduleId("gears"), plannedRate: 0, physical: [] })
    const px = c.gears.rect.x - 3
    const py = c.gears.rect.y
    ;(c.f.layout.poles ??= []).push({ id: "pole:b282" as never, name: "small-electric-pole", x: px, y: py, line: "line:other" as never })
    const said = remedyNow(c.faction, c.f, { key: "repair:e:power=>gears", kind: "repair", edge: "e:power=>gears", why: "B282 test" })
    const goal = c.f.goals.filter((x) => x.kind === "repair")[0]
    const add = goal?.growBuild?.add ?? []
    const ghosts = s.find_entities_filtered({ ghost_name: "small-electric-pole", position: { x: px + 0.5, y: py + 0.5 }, radius: 0.6 })
    assert(ghosts.length === 1 || add.some((e) => e.name === "small-electric-pole" && math.floor(e.x) === px && math.floor(e.y) === py), `the other line's lost pole is re-placed (${serpent.line(add.map((e) => `${e.name}@${e.x},${e.y}`))}; ${serpent.line(said)})`)
  })

  test("B532: a power repair with nothing missing names the planned poles that are still ghosts", () => {
    // p91all seed 6666666: an oil field was dark for an hour and each repair said only "nothing missing".
    const c = chainLab()
    const s = c.lab.surface
    const px = c.gears.rect.x - 3
    const py = c.gears.rect.y
    assert(unbuiltPoles(s, c.faction, c.f.layout) === "", `no ghosts, nothing to say (${unbuiltPoles(s, c.faction, c.f.layout)})`)
    ;(c.f.layout.poles ??= []).push({ id: "pole:b532" as never, name: "small-electric-pole", x: px, y: py, line: "line:b532" as never })
    const at = { x: px + 0.5, y: py + 0.5 }
    const ghost = s.create_entity({ name: "entity-ghost", inner_name: "small-electric-pole", position: at, force: c.faction.force })!
    const without = unbuiltPoles(s, c.faction, c.f.layout)
    assert(without === `; 1 planned poles are not built yet: 1 of line:b532 from ${px},${py} (no job)`, without)
    // A pole's job is raised above the build's own priority.
    addPlaceJob(c.faction, ghost, { priority: 90 })
    const withJob = unbuiltPoles(s, c.faction, c.f.layout)
    assert(string.find(withJob, "(open at priority 150)", 1, true)[0] !== undefined, withJob)
    // A pole ghost the layout does not hold is not its business.
    s.create_entity({ name: "entity-ghost", inner_name: "small-electric-pole", position: { x: at.x, y: at.y - 2 }, force: c.faction.force })
    assert(unbuiltPoles(s, c.faction, c.f.layout) === withJob, "a ghost outside the layout is left out")
  })

  test("B201: a belt gone from inside the consumer module is re-placed through the edge's repair (not its machines)", () => {
    // m7-b199 seed 3333: an abandoned growth had picked up the mall smelter's tail; the route stood whole, every repair
    // found "nothing missing" and research stopped for 90 game-min.
    const c = chainLab()
    power(c.lab.surface, c.faction.force, c.mine)
    power(c.lab.surface, c.faction.force, c.gears)
    power(c.lab.surface, c.faction.force, c.smelt)
    const s = c.lab.surface
    const route = c.f.layout.routes["route:ore"]
    const last = route.steps[route.steps.length - 1]
    const m = c.smelt
    const area = { left_top: { x: m.rect.x, y: m.rect.y }, right_bottom: { x: m.rect.x + m.rect.w, y: m.rect.y + m.rect.h } }
    // The module's belt nearest the route's end: the first piece the ore crosses inside the smelter.
    let cut: LuaEntity | undefined
    let best = math.huge
    for (const b of s.find_entities_filtered({ area, type: "transport-belt" })) {
      const d = (b.position.x - last.x - 0.5) ** 2 + (b.position.y - last.y - 0.5) ** 2
      if (d < best) {
        best = d
        cut = b
      }
    }
    assert(cut !== undefined, "a smelter belt to cut")
    const gone = cut!.position
    cut!.destroy()
    let goal: FactoryGoal | undefined
    async(60 * 60 * 15)
    reconcileUntil(c.faction, c.f, 60 * 60 * 14, () => fuelFurnaces(c), () => {
      goal = c.f.goals.filter((x) => x.kind === "repair")[0]
      return goal !== undefined && goal.growBuild?.phase !== "clear"
    }, (ok) => {
      log(`[b201] ${describe_(c.f.graph, c.f)}\n  remedies ${serpent.line(c.f.reconciler?.log)}`)
      assert(ok, `a repair goal (smelt ${c.f.graph.nodes.smelt.status}, cause ${c.f.graph.nodes.smelt.cause?.why})`)
      assert(s.find_entities_filtered({ ghost_name: "transport-belt", position: gone }).length === 1, "the smelter's belt is ghosted again")
      assert(s.find_entities_filtered({ area, type: "entity-ghost" }).length === 1, "nothing else of the module")
      done()
    })
  })

  test("B48: drills built into a built mine later (same builtTick) join its measurement", () => {
    const lab = createLab(32)
    const { faction, f } = testFaction(lab, 20, 20)
    const s = lab.surface
    for (let x = -12; x < 12; x++) for (let y = -12; y < 12; y++) s.create_entity({ name: "iron-ore", position: at(lab, x + 0.5, y + 0.5), amount: 100000 })
    const layout = newLayout()
    const mine = placeDef(layout, "mine", generatedModule("mining-outpost", { resource: "iron-ore", rows: 2, sides: 2, drill: "electric-mining-drill" }), { x: math.floor(lab.origin.x) - 4, y: math.floor(lab.origin.y) - 6 })
    const r = stampParts(s, faction.force, layout, { modules: [moduleId("mine")], routes: [], poles: [] }, false)
    assert(r.failed.length === 0, r.failed.join("; "))
    f.layout = layout
    node(f.graph, mine, "outpost", "iron-ore", 1, game.tick)
    const area = { left_top: { x: mine.rect.x, y: mine.rect.y }, right_bottom: { x: mine.rect.x + mine.rect.w, y: mine.rect.y + mine.rect.h } }
    const drills = s.find_entities_filtered({ area, type: "mining-drill" })
    assert(drills.length === 4, `four drills planned and built (${drills.length})`)
    // Two of them are built later, as a shared mine's completion is: the node keeps its builtTick.
    const later = drills.slice(2).map((d) => ({ name: d.name, position: d.position, direction: d.direction }))
    for (const d of drills.slice(2)) d.destroy()
    const meter = newMeter()
    sampleNodes(meter, f.graph, layout, s, faction.force, game.tick, 5)
    assert(meter.nodes["mine"].machines.length === 2, `two drills measured first (${meter.nodes["mine"].machines.length})`)
    for (const d of later) s.create_entity({ ...d, force: faction.force })
    sampleNodes(meter, f.graph, layout, s, faction.force, game.tick + 60, 5)
    assert(meter.nodes["mine"].machines.length === 4, `all four measured once built (${meter.nodes["mine"].machines.length})`)
  })

  test("B333: a machine standing in a module's footprint but not in its layout is not measured as the module's", () => {
    // b330 seed 3333 (n151): leftover bootstrap burner drills inside a coal mine's footprint, "waiting for space", made
    // the mine read 81% blocked while its own two electric drills ran.
    const lab = createLab(32)
    const { faction, f } = testFaction(lab, 20, 20)
    const s = lab.surface
    for (let x = -12; x < 12; x++) for (let y = -12; y < 12; y++) s.create_entity({ name: "iron-ore", position: at(lab, x + 0.5, y + 0.5), amount: 100000 })
    const layout = newLayout()
    const mine = placeDef(layout, "mine", generatedModule("mining-outpost", { resource: "iron-ore", rows: 2, sides: 2, drill: "electric-mining-drill" }), { x: math.floor(lab.origin.x) - 4, y: math.floor(lab.origin.y) - 6 })
    const r = stampParts(s, faction.force, layout, { modules: [moduleId("mine")], routes: [], poles: [] }, false)
    assert(r.failed.length === 0, r.failed.join("; "))
    f.layout = layout
    node(f.graph, mine, "outpost", "iron-ore", 1, game.tick)
    // One planned drill gives way to a stray burner drill in its hole, off any planned position.
    const area = { left_top: { x: mine.rect.x, y: mine.rect.y }, right_bottom: { x: mine.rect.x + mine.rect.w, y: mine.rect.y + mine.rect.h } }
    const gone = s.find_entities_filtered({ area, type: "mining-drill" })[0]
    const at0 = { x: gone.position.x - 0.5, y: gone.position.y - 0.5 }
    gone.destroy()
    const stray = s.create_entity({ name: "burner-mining-drill", position: at0, force: faction.force })
    assert(stray !== undefined, "a stray drill fits in the footprint")
    const meter = newMeter()
    sampleNodes(meter, f.graph, layout, s, faction.force, game.tick, 5)
    const names = meter.nodes["mine"].machines.map((mc) => mc.entity.name)
    assert(names.length === 3 && names.indexOf("burner-mining-drill") < 0, `the mine's three remaining drills only (${names.join(",")})`)
    // Codex review: a meter from a save made before B333 already holds the stray drill; it is found again.
    meter.nodes["mine"].machines.push({ entity: stray!, kind: "drill", finished: 0 } as never)
    meter.nodes["mine"].ownOnly = undefined
    sampleNodes(meter, f.graph, layout, s, faction.force, game.tick + 60, 5)
    const again = meter.nodes["mine"].machines.map((mc) => mc.entity.name)
    assert(again.length === 3 && again.indexOf("burner-mining-drill") < 0, `an old meter drops it (${again.join(",")})`)
  })

  // B244 (old bench seed 3333, min 480): an engine cell's gear and pipe assemblers at full output made a steel-starved
  // cell read as backed up; the reconciler rerouted its output belt for hours instead of tracing the steel.
  test("B244: a module whose product machines lack an input is starved, though its intermediate machines are full", () => {
    const lab = createLab(32)
    const { faction, f } = testFaction(lab, 20, 20)
    const s = lab.surface
    const layout = newLayout()
    const cell = placeDef(layout, "cell", generatedModule("engine-cell", { count: 2, machine: "assembling-machine-1" }), { x: math.floor(lab.origin.x) - 10, y: math.floor(lab.origin.y) - 4 })
    const r = stampParts(s, faction.force, layout, { modules: [moduleId("cell")], routes: [], poles: [] }, false)
    assert(r.failed.length === 0, r.failed.join("; "))
    power(s, faction.force, cell)
    f.layout = layout
    node(f.graph, cell, "module", "engine-unit", 0.1, game.tick)
    const area = { left_top: { x: cell.rect.x, y: cell.rect.y }, right_bottom: { x: cell.rect.x + cell.rect.w, y: cell.rect.y + cell.rect.h } }
    // Gear and pipe assemblers: output full. Engine assemblers: gears and pipes, no steel.
    const meter = newMeter()
    sampleNodes(meter, f.graph, layout, s, faction.force, game.tick, 5)
    for (const r of ["engine-unit", "pipe", "iron-gear-wheel"]) game.forces[faction.force].recipes[r].enabled = true
    for (const mc of meter.nodes["cell"].machines) mc.entity.set_recipe(mc.recipe!)
    for (const m of s.find_entities_filtered({ area, type: "assembling-machine" })) {
      const recipe = m.get_recipe()[0]?.name
      if (recipe === "engine-unit") m.get_inventory(defines.inventory.assembling_machine_input)!.insert({ name: "iron-gear-wheel", count: 5 })
      else if (recipe !== undefined) m.get_inventory(defines.inventory.assembling_machine_output)!.insert({ name: recipe, count: 100 })
    }
    let n = 0
    async(300)
    everyTickFor(120, () => {
      if (++n % 30 === 0) sampleNodes(meter, f.graph, layout, s, faction.force, game.tick, 5)
      if (n < 120) return
      const c = meter.nodes["cell"].cum
      const machines = meter.nodes["cell"].machines.length
      assert(machines === 5, `five machines measured (${machines})`)
      const names: Record<number, string> = {}
      for (const [k, v] of pairs(defines.entity_status)) names[v as unknown as number] = k as string
      const statuses = meter.nodes["cell"].machines.map((mc) => `${mc.recipe}:${names[mc.entity.status as unknown as number]}:${mc.entity.get_recipe()[0]?.name}`).join(" ")
      assert(c.blocked === 0 && c.starved > 0, `${statuses} working ${c.working} idle ${c.idle} unpowered ${c.unpowered}; the cell's status comes from its engine assemblers: starved ${c.starved}, blocked ${c.blocked} of ${c.samples}`)
      assert((c.missing["steel-plate"] ?? 0) > 0, "steel is what it lacks")
      done()
    })
  })

  // B355 (b350r seed 3333): a pumpjack field kept the capacity of its wells' yields at planning (42/s) while they fell to
  // about 15/s; the design never planned more wells.
  test("B355: a pumpjack field's capacity follows its wells' current yields", () => {
    const lab = createLab(32)
    const { faction, f } = testFaction(lab, 20, 20)
    const s = lab.surface
    const normal = prototypes.entity["crude-oil"].normal_resource_amount ?? 300000
    const wells = [
      { x: -10, y: -10 },
      { x: -4, y: -9 },
      { x: -8, y: -3 },
    ]
    for (const w of wells) s.create_entity({ name: "crude-oil", position: at(lab, w.x + 0.5, w.y + 0.5), amount: normal / 4 })
    const def = generatedModule("pumpjack-field", { wells: encodeWells(wells.map((w) => ({ x: w.x + math.floor(lab.origin.x), y: w.y + math.floor(lab.origin.y), perSecond: 10 }))) })
    const layout = newLayout()
    const field = placeDef(layout, "field", def, { x: math.floor(lab.origin.x) - 13, y: math.floor(lab.origin.y) - 13 })
    const r = stampParts(s, faction.force, layout, { modules: [moduleId("field")], routes: [], poles: [] }, false)
    assert(r.failed.length === 0, r.failed.join("; "))
    f.layout = layout
    const n = node(f.graph, field, "outpost", "crude-oil", 30, game.tick)
    assert(math.abs(n.capacity.outputs[0].perSecond - 30) < 0.01, `planned at 30/s (${n.capacity.outputs[0].perSecond})`)
    const meter = newMeter()
    sampleNodes(meter, f.graph, layout, s, faction.force, game.tick, 5)
    assert(meter.nodes["field"].machines.length === 3, `three pumpjacks measured (${meter.nodes["field"].machines.length})`)
    const cap = f.graph.nodes["field"].capacity.outputs[0].perSecond
    assert(math.abs(cap - 7.5) < 0.1, `three wells at 25%: 7.5/s, read ${cap}`)
    // B581: with mining productivity, the same for what the field can still give and for a field being chosen.
    const force = game.forces[faction.force]
    force.mining_drill_productivity_bonus = 0.2
    sampleNodes(meter, f.graph, layout, s, faction.force, game.tick, 5)
    const more = f.graph.nodes["field"].capacity.outputs[0].perSecond
    const left = fieldPotential(s, faction.force, field, "crude-oil")
    assert(math.abs(more - 9) < 0.1 && math.abs(left - 9) < 0.1, `+20%: 9/s measured (${more}) and left (${left})`)
    assert(math.abs(wellRate("crude-oil", "crude-oil", normal, "pumpjack", faction.force) - 12) < 0.1, "a full well for a new field")
    force.mining_drill_productivity_bonus = 0
  })

  test("B610: an ore mine's capacity follows the force's mining productivity, and a full belt limits it", () => {
    const lab = createLab(32)
    const { faction, f } = testFaction(lab, 20, 20)
    const s = lab.surface
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    const layout = newLayout()
    const small = placeDef(layout, "small", generatedModule("mining-outpost", { resource: "iron-ore", rows: 2, sides: 2 }), { x: ox - 20, y: oy - 10 })
    // One side of drills fills one lane of its belt.
    const lane = placeDef(layout, "lane", generatedModule("mining-outpost", { resource: "iron-ore", rows: 14, sides: 1 }), { x: ox, y: oy - 25 })
    for (const m of [small, lane]) for (let x = m.rect.x; x < m.rect.x + m.rect.w; x++) for (let y = m.rect.y; y < m.rect.y + m.rect.h; y++) s.create_entity({ name: "iron-ore", position: { x: x + 0.5, y: y + 0.5 }, amount: 1000 })
    const r = stampParts(s, faction.force, layout, { modules: [moduleId("small"), moduleId("lane")], routes: [], poles: [] }, false)
    assert(r.failed.length === 0, r.failed.join("; "))
    f.layout = layout
    const nodes = [node(f.graph, small, "outpost", "iron-ore", 2, game.tick), node(f.graph, lane, "outpost", "iron-ore", 7, game.tick)]
    const made = (i: number): number => nodes[i].capacity.outputs[0].perSecond
    const plain = [made(0), made(1)]
    const meter = newMeter()
    const force = game.forces[faction.force]
    const read = (bonus: number): void => {
      force.mining_drill_productivity_bonus = bonus
      sampleNodes(meter, f.graph, layout, s, faction.force, game.tick, 5)
    }
    read(0)
    assert(made(0) === plain[0] && made(1) === plain[1], "no research: the modules' own rates")
    read(0.2)
    assert(math.abs(made(0) - plain[0] * 1.2) < 1e-6, `+20%: ${plain[0]} -> ${made(0)}`)
    assert(math.abs(made(1) - 7.5) < 1e-6, `one lane of a yellow belt carries 7.5/s: ${plain[1]} -> ${made(1)}`)
    read(0)
    assert(math.abs(made(0) - plain[0]) < 1e-6, "and back")
  })

  // B353 (b350r seed 3333): an oil complex whose petroleum could not leave read "starved, lacks heavy-oil" (its crackers
  // wait on its own refinery), and the reconciler stopped at "no producer of heavy-oil" instead of the output route.
  test("B353: an oil complex behind its full petroleum output reads backed up, not short of its own heavy and light oil", () => {
    const lab = createLab(40)
    const { faction, f } = testFaction(lab, 30, 30)
    const s = lab.surface
    const layout = newLayout()
    const def = generatedModule("oil-complex", { units: 1 })
    const cx = placeDef(layout, "oil", def, { x: math.floor(lab.origin.x) - 12, y: math.floor(lab.origin.y) - 15 })
    const r = stampParts(s, faction.force, layout, { modules: [moduleId("oil")], routes: [], poles: [] }, false)
    assert(r.failed.length === 0, r.failed.join("; "))
    power(s, faction.force, cx)
    f.layout = layout
    node(f.graph, cx, "module", "petroleum-gas", rateIn(def.rates.outputs, "petroleum-gas"), game.tick)
    for (const name of ["advanced-oil-processing", "heavy-oil-cracking", "light-oil-cracking", "lubricant"]) game.forces[faction.force].recipes[name].enabled = true
    // Crude and water from infinity pipes at the input ports; nothing takes the petroleum.
    for (const port of def.ports) {
      if (port.kind !== "pipe-in") continue
      const src = s.create_entity({ name: "infinity-pipe", position: worldPos(cx.origin, portOutsideTile(port)), force: faction.force })
      assert(src !== undefined, `no room for the ${port.item} source`)
      src!.set_infinity_pipe_filter({ name: port.item!, percentage: 1, mode: "at-least" })
    }
    // Its tanks are full, as after a long time.
    const tanks = def.entities.filter((e) => e.name === "storage-tank")
    for (let i = 0; i < 3; i++) s.find_entity("storage-tank", worldPos(cx.origin, tanks[i]))!.insert_fluid({ name: ["light-oil", "petroleum-gas", "lubricant"][i], amount: 25000 })
    const meter = newMeter()
    sampleNodes(meter, f.graph, layout, s, faction.force, game.tick, 5)
    for (const mc of meter.nodes["oil"].machines) if (mc.recipe !== undefined) mc.entity.set_recipe(mc.recipe)
    let n = 0
    async(60 * 60 * 3)
    everyTickFor(60 * 60 * 2 + 600, () => {
      n++
      if (n === 60 * 60 * 2) sampleNodes(meter, f.graph, layout, s, faction.force, game.tick, 5)
      if (n > 60 * 60 * 2 && n % 30 === 0) sampleNodes(meter, f.graph, layout, s, faction.force, game.tick, 5)
      if (n < 60 * 60 * 2 + 600) return
      const ring = meter.nodes["oil"].ring
      const a = ring[0]
      const c = meter.nodes["oil"].cum
      const names: Record<number, string> = {}
      for (const [k, v] of pairs(defines.entity_status)) names[v as unknown as number] = k as string
      const statuses = meter.nodes["oil"].machines.map((mc) => `${mc.recipe}:${names[mc.entity.status as unknown as number]}`).join(" ")
      const d = (k: "blocked" | "starved" | "idle" | "working"): number => c[k] - a[k]
      assert(statuses.indexOf("advanced-oil-processing:full_output") >= 0, `the refinery is behind its full output (${statuses})`)
      assert(d("starved") === 0 && d("blocked") > 0, `${statuses}: blocked ${d("blocked")}, starved ${d("starved")}, idle ${d("idle")}`)
      assert((c.missing["heavy-oil"] ?? 0) === (a.missing["heavy-oil"] ?? 0) && (c.missing["light-oil"] ?? 0) === (a.missing["light-oil"] ?? 0), "its own heavy and light oil are not missing")
      done()
    })
  })
  test("B389: a belt port's snapshot names what stands at it (belts, inserters, machines and a vehicle on its tiles)", () => {
    // fx6 seed 1212121 (4.8-15 h): a plastic plant starved of coal for ten game-hours while coal waited at its port, and
    // 26 repairs said "nothing missing" with nothing to tell why. The snapshot goes into that message.
    const c = chainLab()
    const s = c.lab.surface
    const layout = c.f.layout
    const at0 = portSnapshot(s, c.faction.force, layout, "gears", "in-iron-plate")
    log(at0)
    assert(string.find(at0, "transport-belt", 1, true)[0] !== undefined, `a belt on the port: ${at0}`)
    assert(string.find(at0, "inserter at", 1, true)[0] !== undefined, `the module's inserters: ${at0}`)
    assert(string.find(at0, "(iron-gear-wheel)", 1, true)[0] !== undefined, `the assembler's recipe: ${at0}`)
    // A car parked on the port's inside tile shows up, though it is no layout piece.
    const t = portTile(c.gears, findPort(c.gears, "in-iron-plate")!)
    assert(s.create_entity({ name: "car", position: { x: t.x + 0.5, y: t.y + 0.5 }, force: c.faction.force }) !== undefined, "car placed")
    const at1 = portSnapshot(s, c.faction.force, layout, "gears", "in-iron-plate")
    assert(string.find(at1, `in ${t.x},${t.y}: car`, 1, true)[0] !== undefined, `the car: ${at1}`)
    assert(portSnapshot(s, c.faction.force, layout, "gears", "no-such-port") === "port not in the layout", "unknown port")
  })
})
