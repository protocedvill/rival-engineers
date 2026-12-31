import { partsAsked } from "../jobs/cut-parts"
import { LuaEntity, LuaSurface } from "factorio:runtime"
import { clearConfigOverrides } from "../config"
import { moduleId, connectionId, poleId, poleLineId, layoutClaimTag, routeId } from "../shared/ids"
import { addPlaceJob, createFaction, destroyFaction } from "../jobs/faction"
import { generatedModule } from "../modules/library"
import { prototypeFacts } from "../modules/prototype-facts"
import { allParts, partEntities, routeEntities } from "../planner/build-list"
import { followPlan } from "../planner/live-plan"
import { beltTiers } from "../planner/capacity"
import { tkey, Vec } from "../planner/grid"
import { planGrowth, planUpgrade } from "../planner/grow"
import { commitModule, findModule, newLayout, PlacedModule, portTile } from "../planner/layout"
import { FactoryGoal, getFactory } from "../strategy/factory-state"
import { rework } from "../strategy/goal-build"
import { startFactory } from "../strategy/factory"
import { dropEvictedPoleGhosts, dropPlannedPoles, dropPoleSwaps, dropPolesFromBuilding } from "../strategy/ghost-adopt"
import { liftGhost, restoreGhost, restoreLifted } from "../strategy/lifted"
import { placePendingGhosts } from "../jobs/pending-ghosts"
import { getConfig } from "../config"
import { adoptPlannedPoles } from "../strategy/ghost-adopt"
import { startBootstrap } from "../strategy/bootstrap"
import { goalId } from "../shared/ids"
import type { JobId } from "../shared/ids"
import { hold, SWITCH_JOB_PRIORITY } from "../jobs/held"
import { recentDiagnosticBuckets } from "../diagnostic-events"
import { newRoutingJob, runJob } from "../planner/plan"
import { commitPlacement, placeNow } from "../planner/placement"
import { polesNow, unpoweredModules } from "../planner/power"
import { selectPolicy } from "../planner/policy"
import { BuildState, claimView, finishLines, layoutEntityKeys, PlannerEntry, pickUpLast, placeReplacementPoles, polesPending, PoleWait, stagedPolesPending, stampParts, startBuild, stepBuild, strayUnder } from "../planner/runtime"
import { claim, complete, failJob, getJob } from "../jobs/board"
import { addClearJob, addFillJob, addUpgradeJob, clearJobFor } from "../jobs/faction"
import { newTerrain, requestArea, stepTerrain, terrainView } from "../planner/terrain"
import { dumpEntities } from "../telemetry"
import { stockRowWaits } from "../strategy/factory-report"
import { addNode } from "../planner/logical"
import * as CS from "../strategy/constraints"
import * as ST from "../strategy/stage"
import { at, createLab, Lab } from "./lab"
import { labForce } from "./module-lab"
import { powerModules } from "./route-lab"

// M5a T2 (SPEC §8 M5): a steam block on a shore and a pole network planned between modules power a lab array built
// from ghosts the way the crew builds them (ghost revive); a built smelter column grows in place (expand-first): the
// planner picks up its moved end, builds the new furnaces, reroutes its ore belt, and it then smelts faster.

const SPEED = 100
let speed = 1

function scan(lab: Lab, id: string, force: string) {
  const t = newTerrain(id, lab.surface.name, force)
  const r = lab.radius
  requestArea(t, { x: math.floor(lab.origin.x) - r, y: math.floor(lab.origin.y) - r, w: 2 * r, h: 2 * r })
  while (stepTerrain(t, 100) > 0) {
    // synchronous scan for the test
  }
  return t
}

/** Revives every ghost in a list, as the crew's place action does (ghost.revive, raise_revive). */
function reviveAll(ghosts: LuaEntity[]): LuaEntity[] {
  const out: LuaEntity[] = []
  for (const g of ghosts) {
    if (!g.valid) continue
    const [, e] = g.revive({ raise_revive: true })
    if (e !== undefined) out.push(e)
  }
  return out
}

function place(layout: ReturnType<typeof newLayout>, id: string, gen: Parameters<typeof generatedModule>[0], params: Record<string, unknown>, origin: Vec): PlacedModule {
  const def = generatedModule(gen, params)
  const m: PlacedModule = { id: moduleId(id), canonical: def, def, transform: { rot: 0, mirror: false }, origin, rect: { x: origin.x, y: origin.y, w: def.footprint.w, h: def.footprint.h }, fixed: true }
  commitModule(layout, m, prototypeFacts, 2)
  return m
}

function render(surface: LuaSurface, name: string, center: Vec, radius: number): void {
  dumpEntities(`m5/${name}.json`, center, radius, surface, true)
}

describe("M5a power and growth", () => {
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
  })

  test("M6b: a persisted adoption record survives a save and is cleared once its goal committed", () => {
    const lab = createLab(32)
    const faction = createFaction("m6-adopt-reload", { position: at(lab, 0, 0), crew: 1 })
    const brain = startBootstrap(faction, at(lab, 0, 0))
    brain.nextThink = math.huge
    brain.milestones["first-electricity-materials"] = game.tick
    const f = startFactory(faction)
    f.goals.push({ id: goalId("g1"), kind: "labs", status: "building", nodes: [], edges: [], techs: [], attempts: 1, radius: 128, createdTick: game.tick, placed: 0, rounds: 0 })
    storage.testScratch = { faction: faction.name }
    // A crash after the commit point leaves this record behind; it must be detected, not double-applied.
    async(60)
    on_tick(() => {
      f.adoption = { goal: goalId("g1"), plan: "p-interrupted", phase: "build", tick: game.tick }
      storage.testScratch!.record = f.adoption
      // Paused until the reload: a factory think between here and the save would clear the record first (the test
      // failed or passed with the tick it started on).
      faction.paused = true
      done()
      return false
    })
  }).after_reload_script(() => {
    const scratch = storage.testScratch!
    const faction = storage.factions[scratch.faction as string]
    const f = getFactory(faction.name)!
    assert(f.adoption !== undefined, "the interrupted adoption record survives the save")
    faction.paused = false
    let waited = 0
    on_tick(() => {
      waited++
      if (waited < 120) return
      assert(f.adoption === undefined, "the next think clears the record once the goal is not planning")
      const events = recentDiagnosticBuckets(faction).planner ?? []
      assert(events.some((e) => e.decision === "adoption-intent-cleared"), "the clear is recorded as a diagnostic")
      storage.testScratch = undefined
      return false
    })
  })

  test("power-up: steam block on a shore + planned pole line power a lab array 40 tiles away, built from ghosts", () => {
    const lab = createLab(64)
    const force = labForce()
    const s = lab.surface
    // A lake along the west edge.
    const water = []
    for (let x = -64; x < -50; x++) for (let y = -64; y < 64; y++) water.push({ name: "water", position: at(lab, x, y) })
    s.set_tiles(water)
    const t = scan(lab, "m5-power", force.name)
    const view = terrainView(t)
    const policy = selectPolicy("early-compact", {})
    const layout = newLayout()
    const steamDef = generatedModule("steam-block", { boilers: 1 })
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    const sp = placeNow({ id: moduleId("steam"), def: steamDef, targets: {}, center: { x: ox - 50, y: oy }, region: { x: ox - 64, y: oy - 64, w: 128, h: 128 } }, layout, view, policy)
    assert(sp.phase === "done", `steam placement: ${sp.reason}`)
    commitPlacement(layout, sp.result!, prototypeFacts, policy)
    const steam = findModule(layout, moduleId("steam"))!
    place(layout, "labs", "lab-array", { labs: 2, packs: ["automation-science-pack"] }, { x: steam.rect.x + steam.rect.w + 40, y: oy })
    const poles = polesNow(layout, view, prototypeFacts, policy)
    const lines = layout.poles?.length ?? 0
    log(`[m5] power-up: steam at ${steam.origin.x - ox},${steam.origin.y - oy}, ${lines} poles in ${layout.poleLines?.length ?? 0} line(s), failures ${serpent.line(poles.failures)}`)
    assert(lines >= 4, `a pole line (${lines} poles)`)
    assert(unpoweredModules(layout, prototypeFacts).length === 0, "planned network joins the labs")
    const r = stampParts(s, force.name, layout, allParts(layout), true)
    assert(r.failed.length === 0, `ghosts: ${r.failed.join("; ")}`)
    const built = reviveAll(r.entities)
    assert(built.length === r.entities.length, `revived ${built.length}/${r.entities.length}`)
    // Fuel: the boiler and its burner inserter get a first load (the crew's fuel job after placing burners).
    for (const e of built) if (e.prototype.burner_prototype !== undefined) e.insert({ name: "coal", count: 20 })
    const labs = s.find_entities_filtered({ type: "lab", force, area: [at(lab, -64, -64), at(lab, 64, 64)] })
    for (const l of labs) l.insert({ name: "automation-science-pack", count: 20 })
    force.reset()
    for (const [, recipe] of pairs(force.recipes)) recipe.enabled = true
    force.technologies["automation-science-pack"].researched = true
    force.add_research("automation")
    const engine = s.find_entities_filtered({ type: "generator", force, area: [at(lab, -64, -64), at(lab, 64, 64)] })[0]
    let ticks = 0
    async(60 * 60 * 5)
    on_tick(() => {
      ticks++
      if (ticks < 1800) return
      const net = engine.electric_network_id
      const problems: string[] = []
      for (const l of labs) {
        if (l.electric_network_id !== net) problems.push(`lab at ${l.position.x - ox},${l.position.y - oy} on network ${l.electric_network_id}, engine on ${net}`)
        if (l.energy <= 0) problems.push("lab has no energy")
      }
      const progress = force.research_progress
      log(`[m5] power-up: after ${ticks} ticks automation progress ${progress}, labs on the engine's network: ${problems.length === 0}`)
      render(s, "power-up", { x: (steam.rect.x + steam.rect.x + steam.rect.w + 60) / 2, y: oy }, 48)
      assert(problems.length === 0, problems.join("; "))
      assert(progress > 0 || force.technologies["automation"].researched, "research progresses on steam power")
      done()
      return false
    })
  })

  test("planner-driven expansion: a built 4-furnace smelter grows to 8 in place, its ore belt rerouted, and smelts faster", () => {
    const lab = createLab(64)
    const force = labForce()
    const s = lab.surface
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    for (let x = -20; x < 0; x++) for (let y = 30; y < 50; y++) s.create_entity({ name: "iron-ore", position: at(lab, x + 0.5, y + 0.5), amount: 100000 })
    const t = scan(lab, "m5-grow", force.name)
    const view = terrainView(t)
    const policy = selectPolicy("early-compact", {})
    const tier = beltTiers(prototypeFacts)[0]
    const layout = newLayout()
    place(layout, "smelt", "smelter-column", { recipe: "iron-plate", furnaces: 4 }, { x: ox - 5, y: oy - 30 })
    place(layout, "mine", "mining-outpost", { resource: "iron-ore", rows: 4, sides: 2 }, { x: ox - 15, y: oy + 30 })
    const job = runJob(newRoutingJob({ modules: [], connections: [{ id: connectionId("ore"), from: { module: moduleId("mine"), port: "out" }, to: { module: moduleId("smelt"), port: "in-ore" } }], center: { x: ox, y: oy }, region: { x: ox - 64, y: oy - 64, w: 128, h: 128 } }, tier, layout), view, prototypeFacts, policy)
    assert(job.phase === "done", "ore routed")
    const r = stampParts(s, force.name, job.layout, allParts(job.layout), false)
    assert(r.failed.length === 0, r.failed.join("; "))
    // Test equipment: power from interfaces next to each power pole (removed before the growth, which may need the tiles).
    const before0: Record<number, boolean> = {}
    for (const e of s.find_entities_filtered({ force, area: [at(lab, -64, -64), at(lab, 64, 64)] })) if (e.unit_number !== undefined) before0[e.unit_number] = true
    const powered = powerModules(s, force, job.layout)
    assert(powered.length === 0, powered.join("; "))
    const equipment: LuaEntity[] = []
    for (const e of s.find_entities_filtered({ force, area: [at(lab, -64, -64), at(lab, 64, 64)] })) if (e.unit_number !== undefined && !before0[e.unit_number]) equipment.push(e)
    const furnaces = (): LuaEntity[] => s.find_entities_filtered({ type: "furnace", force, area: [at(lab, -64, -64), at(lab, 64, 64)] })
    const fuel = (): void => {
      for (const f of furnaces()) if (f.get_fuel_inventory()!.get_item_count("coal") < 5) f.insert({ name: "coal", count: 20 })
    }
    const plates = (): number => {
      let n = 0
      for (const f of furnaces()) n += f.products_finished
      return n
    }
    const measure = (ticks: number, then: (this: void, rate: number) => void): void => {
      let n = 0
      let start = 0
      on_tick(() => {
        fuel()
        // Sink: the column's output belt tile is emptied every tick.
        const m = findModule(job.layout, moduleId("smelt"))!
        // B344: only the output port's tile (a head-fed column's inputs enter on the same row).
        const op = portTile(m, m.def.ports.find((p) => p.kind === "belt-out")!)
        for (const b of s.find_entities_filtered({ type: "transport-belt", area: [{ x: op.x, y: op.y }, { x: op.x + 1, y: op.y + 1 }] })) for (const i of [1, 2]) b.get_transport_line(i).clear()
        n++
        if (n === 3600) start = plates()
        if (n < 3600 + ticks) return
        then(((plates() - start) / ticks) * 60)
        return false
      })
    }
    async(60 * 60 * 30)
    measure(3600 * 3, (before) => {
      log(`[m5] grow: 4 furnaces smelt ${string.format("%.3f", before)} plates/s`)
      render(s, "grow-before", { x: ox, y: oy }, 56)
      const g = planGrowth(job.layout, terrainView(t), prototypeFacts, policy, tier, moduleId("smelt"), 1)
      assert(g.ok, `growth planned: ${g.reason}`)
      // Test equipment in the way of the growth goes (the drills keep theirs).
      const gr = findModule(g.layout, moduleId("smelt"))!.rect
      for (const e of equipment) {
        if (!e.valid) continue
        const p = e.position
        if (p.x > gr.x - 3 && p.x < gr.x + gr.w + 3 && p.y > gr.y - 3 && p.y < gr.y + gr.h + 3) e.destroy()
      }
      // Build the diff the way the crew's clear and place jobs do: pick up what moves, then revive ghosts.
      let removed = 0
      for (const e of g.remove) {
        const found = s.find_entities_filtered({ name: e.name, position: { x: e.x, y: e.y }, force, limit: 1 })[0]
        if (found !== undefined && found.destroy()) removed++
      }
      const ghosts: LuaEntity[] = []
      for (const e of g.add) {
        const params: Record<string, unknown> = { name: "entity-ghost", inner_name: e.name, position: { x: e.x, y: e.y }, direction: e.dir, force }
        if (e.ioType !== undefined) params.type = e.ioType
        const gh = s.create_entity(params as never)
        assert(gh !== undefined, `ghost ${e.name} at ${e.x - ox},${e.y - oy}`)
        ghosts.push(gh!)
      }
      const revived = reviveAll(ghosts)
      log(`[m5] grow: picked up ${removed}/${g.remove.length}, built ${revived.length}/${g.add.length}, rerouted ${g.rerouted.join(",")}`)
      const notBuilt: string[] = []
      for (const gh of ghosts) if (gh.valid) {
        const blockers = s.find_entities_filtered({ area: gh.bounding_box })
        notBuilt.push(`${gh.ghost_name}@${gh.position.x - ox},${gh.position.y - oy} blocked by ${blockers.map((b) => `${b.name}@${b.position.x - ox},${b.position.y - oy}`).join(" ")}`)
      }
      assert(revived.length === g.add.length, `every new entity built: ${notBuilt.join("; ")}`)
      // The grown module's poles join the old ones; repower the test interfaces' neighbourhood.
      // Test power again: a pole just outside the grown module (within wire reach of its poles) with an interface.
      const gm = findModule(g.layout, moduleId("smelt"))!
      const pp = gm.def.ports.filter((p) => p.kind === "power")[0]
      const outside = s.find_non_colliding_position("small-electric-pole", { x: gm.origin.x - 2.5, y: gm.origin.y + pp.pos.y }, 3, 1, true)!
      s.create_entity({ name: "small-electric-pole", position: outside, force })
      const spot = s.find_non_colliding_position("electric-energy-interface", { x: outside.x - 2, y: outside.y }, 3, 0.5)!
      const eei = s.create_entity({ name: "electric-energy-interface", position: spot, force })!
      eei.power_production = 1e7
      eei.electric_buffer_size = 1e8
      eei.energy = 1e8
      job.layout = g.layout
      measure(3600 * 3, (after) => {
        const names: Record<number, string> = {}
        for (const [k, v] of pairs(defines.entity_status)) names[v as unknown as number] = k as string
        const stat: Record<string, number> = {}
        for (const e of s.find_entities_filtered({ force, type: ["inserter", "mining-drill", "furnace"], area: [at(lab, -64, -64), at(lab, 64, 64)] })) {
          const k = `${e.type}:${names[e.status as unknown as number]}`
          stat[k] = (stat[k] ?? 0) + 1
        }
        log(`[m5] grow: status after ${serpent.line(stat)}`)
        log(`[m5] grow: 8 furnaces smelt ${string.format("%.3f", after)} plates/s (before ${string.format("%.3f", before)})`)
        render(s, "grow-after", { x: ox, y: oy }, 56)
        assert(furnaces().length === 8, `${furnaces().length} furnaces`)
        assert(after > before * 1.5, `rate ${after} vs ${before}`)
        done()
      })
    })
  })

  test("D82 a: a built 4-furnace stone smelter is upgraded in place to steel furnaces and smelts faster", () => {
    const lab = createLab(64)
    const force = labForce()
    const s = lab.surface
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    for (let x = -20; x < 0; x++) for (let y = 30; y < 50; y++) s.create_entity({ name: "iron-ore", position: at(lab, x + 0.5, y + 0.5), amount: 100000 })
    const t = scan(lab, "d82a-upgrade", force.name)
    const view = terrainView(t)
    const policy = selectPolicy("early-compact", {})
    const tier = beltTiers(prototypeFacts)[0]
    const layout = newLayout()
    place(layout, "smelt", "smelter-column", { recipe: "iron-plate", furnaces: 4 }, { x: ox - 5, y: oy - 30 })
    place(layout, "mine", "mining-outpost", { resource: "iron-ore", rows: 4, sides: 2 }, { x: ox - 15, y: oy + 30 })
    const job = runJob(newRoutingJob({ modules: [], connections: [{ id: connectionId("ore"), from: { module: moduleId("mine"), port: "out" }, to: { module: moduleId("smelt"), port: "in-ore" } }], center: { x: ox, y: oy }, region: { x: ox - 64, y: oy - 64, w: 128, h: 128 } }, tier, layout), view, prototypeFacts, policy)
    assert(job.phase === "done", "ore routed")
    const r = stampParts(s, force.name, job.layout, allParts(job.layout), false)
    assert(r.failed.length === 0, r.failed.join("; "))
    // Test equipment: power from interfaces next to each power pole (removed before the growth, which may need the tiles).
    const before0: Record<number, boolean> = {}
    for (const e of s.find_entities_filtered({ force, area: [at(lab, -64, -64), at(lab, 64, 64)] })) if (e.unit_number !== undefined) before0[e.unit_number] = true
    const powered = powerModules(s, force, job.layout)
    assert(powered.length === 0, powered.join("; "))
    const equipment: LuaEntity[] = []
    for (const e of s.find_entities_filtered({ force, area: [at(lab, -64, -64), at(lab, 64, 64)] })) if (e.unit_number !== undefined && !before0[e.unit_number]) equipment.push(e)
    const furnaces = (): LuaEntity[] => s.find_entities_filtered({ type: "furnace", force, area: [at(lab, -64, -64), at(lab, 64, 64)] })
    const fuel = (): void => {
      for (const f of furnaces()) if (f.get_fuel_inventory()!.get_item_count("coal") < 5) f.insert({ name: "coal", count: 20 })
    }
    const plates = (): number => {
      let n = 0
      for (const f of furnaces()) n += f.products_finished
      return n
    }
    const measure = (ticks: number, then: (this: void, rate: number) => void): void => {
      let n = 0
      let start = 0
      on_tick(() => {
        fuel()
        // Sink: the column's output belt tile is emptied every tick.
        const m = findModule(job.layout, moduleId("smelt"))!
        // B344: only the output port's tile (a head-fed column's inputs enter on the same row).
        const op = portTile(m, m.def.ports.find((p) => p.kind === "belt-out")!)
        for (const b of s.find_entities_filtered({ type: "transport-belt", area: [{ x: op.x, y: op.y }, { x: op.x + 1, y: op.y + 1 }] })) for (const i of [1, 2]) b.get_transport_line(i).clear()
        n++
        if (n === 3600) start = plates()
        if (n < 3600 + ticks) return
        then(((plates() - start) / ticks) * 60)
        return false
      })
    }
    async(60 * 60 * 30)
    measure(3600 * 3, (before) => {
      const up = planUpgrade(job.layout, moduleId("smelt"), prototypeFacts, (e) => e === "steel-furnace", policy.corridor.preferred)
      assert(up.ok, `upgrade planned: ${up.reason}`)
      assert(up.swaps.length === 4 && up.remove.length === 0, `4 furnaces swapped, nothing picked up (${up.swaps.length}, ${up.remove.length})`)
      // Applied the way the crew's upgrade jobs do: a fast replace where each entity stands.
      for (const sw of up.swaps) {
        const old = s.find_entities_filtered({ name: sw.from, position: { x: sw.x, y: sw.y }, force, limit: 1 })[0]
        assert(old !== undefined, `${sw.from} stands at ${sw.x - ox},${sw.y - oy}`)
        const made = s.create_entity({ name: sw.to, position: old!.position, direction: old!.direction, force, fast_replace: true, spill: false } as never)
        assert(made !== undefined, `${sw.to} replaces it`)
      }
      job.layout = up.layout
      const um = findModule(up.layout, moduleId("smelt"))!
      log(`[d82a] upgrade: ${um.canonical.id}, declared ${serpent.line(um.canonical.rates.outputs)}`)
      measure(3600 * 3, (after) => {
        const names: Record<number, string> = {}
        for (const [k, v] of pairs(defines.entity_status)) names[v as unknown as number] = k as string
        const stat: Record<string, number> = {}
        for (const e of s.find_entities_filtered({ force, type: ["inserter", "mining-drill", "furnace"], area: [at(lab, -64, -64), at(lab, 64, 64)] })) {
          const k = `${e.type}:${names[e.status as unknown as number]}`
          stat[k] = (stat[k] ?? 0) + 1
        }
        log(`[d82a] upgrade: status after ${serpent.line(stat)}; steel furnaces smelt ${string.format("%.3f", after)} plates/s (before ${string.format("%.3f", before)})`)
        assert(furnaces().length === 4 && furnaces().every((f) => f.name === "steel-furnace"), "4 steel furnaces")
        assert(after > before * 1.5, `rate ${after} vs ${before}`)
        done()
      })
    })
  })

  test("B37: a built smelter grows over a built pole line: the line is picked up and re-laid, the labs stay powered", () => {
    const lab = createLab(64)
    const force = labForce()
    const s = lab.surface
    const water = []
    for (let x = -64; x < -50; x++) for (let y = -64; y < 64; y++) water.push({ name: "water", position: at(lab, x, y) })
    s.set_tiles(water)
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    const policy = selectPolicy("early-compact", {})
    const tier = beltTiers(prototypeFacts)[0]
    const layout = newLayout()
    const t0 = scan(lab, "b37-before", force.name)
    const sp = placeNow({ id: moduleId("steam"), def: generatedModule("steam-block", { boilers: 1 }), targets: {}, center: { x: ox - 50, y: oy + 10 }, region: { x: ox - 64, y: oy - 64, w: 128, h: 128 } }, layout, terrainView(t0), policy)
    assert(sp.phase === "done", `steam placement: ${sp.reason}`)
    commitPlacement(layout, sp.result!, prototypeFacts, policy)
    const steam = findModule(layout, moduleId("steam"))!
    place(layout, "labs", "lab-array", { labs: 2, packs: ["automation-science-pack"] }, { x: steam.rect.x + steam.rect.w + 60, y: steam.rect.y })
    polesNow(layout, terrainView(t0), prototypeFacts, policy, "poles:a:")
    const line = layout.poleLines![0].id
    // The smelter north of the line's middle pole, its first two growth units (south) over it.
    const mid = layout.poles!.filter((p) => p.line === line)[math.floor(layout.poles!.length / 2)]
    place(layout, "smelt", "smelter-column", { recipe: "iron-plate", furnaces: 4 }, { x: mid.x - 5, y: mid.y - 13 })
    polesNow(layout, terrainView(t0), prototypeFacts, policy, "poles:b:")
    assert(unpoweredModules(layout, prototypeFacts).length === 0, "everything joined")
    const r = stampParts(s, force.name, layout, allParts(layout), true)
    assert(r.failed.length === 0, `ghosts: ${r.failed.join("; ")}`)
    const built = reviveAll(r.entities)
    assert(built.length === r.entities.length, `revived ${built.length}/${r.entities.length}`)
    // The built poles read as own entities in a fresh scan: growth over them used to fail here ("blocked at").
    const t = scan(lab, "b37", force.name)
    const raw = planGrowth(layout, terrainView(t), prototypeFacts, policy, tier, moduleId("smelt"), 2)
    log(`[b37] growth on the raw scan: ${raw.ok ? "ok" : raw.reason}`)
    assert(!raw.ok, "the raw scan blocks the growth at a built pole")
    // The faction's planner view (claimView) reads its own pole-line poles as clearable ground.
    storage.factories ??= {}
    storage.factories["b37-test"] = { layout } as never
    const g = planGrowth(layout, claimView("b37-test", s.name, terrainView(t), false), prototypeFacts, policy, tier, moduleId("smelt"), 2, "small-electric-pole", "poles:g:")
    delete storage.factories["b37-test"]
    assert(g.ok, `growth planned: ${g.reason}`)
    let polesOut = 0
    let polesIn = 0
    for (const e of g.remove) if (e.name === "small-electric-pole") polesOut++
    for (const e of g.add) if (e.name === "small-electric-pole" && string.sub(e.owner, 1, 8) === "poles:g:") polesIn++
    log(`[b37] growth: ${g.remove.length} to pick up (${polesOut} poles), ${g.add.length} to build (${polesIn} new line poles)`)
    assert(polesOut > 0 && polesIn > 0, "the line is picked up and re-laid")
    // Build the diff as the crew does: pick up, then revive ghosts.
    for (const e of g.remove) s.find_entities_filtered({ name: e.name, position: { x: e.x, y: e.y }, force, limit: 1 })[0]?.destroy()
    const ghosts: LuaEntity[] = []
    for (const e of g.add) {
      const params: Record<string, unknown> = { name: "entity-ghost", inner_name: e.name, position: { x: e.x, y: e.y }, direction: e.dir, force }
      if (e.ioType !== undefined) params.type = e.ioType
      const gh = s.create_entity(params as never)
      assert(gh !== undefined, `ghost ${e.name} at ${e.x - ox},${e.y - oy}`)
      ghosts.push(gh!)
    }
    const revived = reviveAll(ghosts)
    assert(revived.length === g.add.length, `every new entity built (${revived.length}/${g.add.length})`)
    const engine = s.find_entities_filtered({ type: "generator", force, area: [at(lab, -64, -64), at(lab, 64, 64)] })[0]
    const net = engine.electric_network_id
    const off: string[] = []
    for (const l of s.find_entities_filtered({ type: "lab", force, area: [at(lab, -64, -64), at(lab, 64, 64)] })) if (l.electric_network_id !== net) off.push(`lab at ${l.position.x - ox},${l.position.y - oy}`)
    for (const i of s.find_entities_filtered({ type: "inserter", force, area: [at(lab, -64, -64), at(lab, 64, 64)] })) if (i.name !== "burner-inserter" && i.electric_network_id !== net) off.push(`inserter at ${i.position.x - ox},${i.position.y - oy}`)
    render(s, "b37-after", { x: ox, y: oy }, 64)
    assert(off.length === 0, `on the engine's network: ${off.join("; ")}`)
  })

  test("B41: a re-laid pole line reuses a live pole instead of ghosting over it", () => {
    const lab = createLab(16)
    const force = labForce()
    const layout = newLayout()
    const x = math.floor(lab.origin.x)
    const y = math.floor(lab.origin.y)
    layout.poles = [
      { id: poleId("kept"), name: "small-electric-pole", x, y, line: poleLineId("poles:b41:0") },
      { id: poleId("new"), name: "small-electric-pole", x: x + 6, y, line: poleLineId("poles:b41:0") },
    ]
    layout.poleLines = [{ id: poleLineId("poles:b41:0"), from: "power", to: moduleId("consumer"), poles: [poleId("kept"), poleId("new")] }]
    const built = lab.surface.create_entity({ name: "small-electric-pole", position: { x: x + 0.5, y: y + 0.5 }, force })
    assert(built !== undefined, "the old line's pole was built")

    const r = stampParts(lab.surface, force.name, layout, { modules: [], routes: [], poles: [poleId("kept"), poleId("new")] }, true)
    assert(r.failed.length === 0, `ghost failures: ${r.failed.join("; ")}`)
    assert(r.entities.length === 1, `only the new pole gets a ghost (${r.entities.length})`)
    assert(r.entities[0].type === "entity-ghost" && r.entities[0].ghost_name === "small-electric-pole", "the new pole is ghosted")
    assert(r.entities[0].position.x === x + 6.5 && r.entities[0].position.y === y + 0.5, "the ghost is at the new tile")
    assert(built!.valid, "the re-used pole stays built")
    const overlaid = lab.surface.find_entities_filtered({ ghost_name: "small-electric-pole", position: built!.position, force })
    assert(overlaid.length === 0, "no impossible ghost is stamped over the live pole")
  })

  test("D71 (b): a build that evicts a pole line places its new poles before the old ones are picked up", () => {
    const lab = createLab(16)
    const f = createFaction("d71b", { position: at(lab, 0, 0), crew: 0 })
    const s = lab.surface
    const layout = newLayout()
    const x = math.floor(lab.origin.x)
    const y = math.floor(lab.origin.y)
    // The plan's new line: one pole on open ground, one where an old entity is still to be picked up.
    layout.poles = [
      { id: poleId("new"), name: "small-electric-pole", x: x + 3, y, line: poleLineId("poles:d71:0") },
      { id: poleId("late"), name: "small-electric-pole", x: x + 6, y, line: poleLineId("poles:d71:0") },
    ]
    layout.poleLines = [{ id: poleLineId("poles:d71:0"), from: "power", to: moduleId("consumer"), poles: [poleId("new"), poleId("late")] }]
    const old = s.create_entity({ name: "small-electric-pole", position: { x: x + 0.5, y: y + 0.5 }, force: f.force })!
    const site = s.create_entity({ name: "wooden-chest", position: { x: x + 6.5, y: y + 0.5 }, force: f.force })!
    const parts = { modules: [], routes: [], poles: [poleId("new"), poleId("late")] }
    const entry = { id: "d71b", surface: s.name, force: f.force, faction: f.name, terrain: "", phase: "done", request: {}, belt: "transport-belt", job: { layout }, startTick: 0, scanTicks: 0, planTicks: 0 } as never as PlannerEntry
    const b = startBuild(entry, { parts, clear: [site], breakAfter: [old], priority: 90 })
    assert(b.phase === "poles", `the build starts with the new poles (${b.phase})`)
    assert(clearJobFor(f, old) === undefined, "the evicted pole is not picked up yet")
    assert(clearJobFor(f, site) !== undefined, "other clearing starts at once")
    const ghosts = s.find_entities_filtered({ ghost_name: "small-electric-pole", force: f.force })
    assert(ghosts.length === 1 && ghosts[0].position.x === x + 3.5, `only the pole on open ground is ghosted ahead (${ghosts.length})`)
    stepBuild(entry)
    assert(b.phase === "poles" && clearJobFor(f, old) === undefined, "waits while the new pole is not placed")
    ghosts[0].revive({ raise_revive: true })
    for (const id of b.poleJobs ?? []) {
      claim(f.board, [id], 1, game.tick)
      complete(f.board, id, 1, game.tick)
    }
    // B483: the pole behind the old chest counts too: the old line stays until it stands.
    stepBuild(entry)
    assert(b.phase === "poles" && clearJobFor(f, old) === undefined, "waits for the pole whose ground is still being cleared")
    const siteJob = clearJobFor(f, site)!
    site.destroy()
    claim(f.board, [siteJob], 1, game.tick)
    complete(f.board, siteJob, 1, game.tick)
    stepBuild(entry)
    const late = s.find_entities_filtered({ ghost_name: "small-electric-pole", force: f.force })
    assert(late.length === 1 && late[0].position.x === x + 6.5, `the late pole is ghosted once its ground is free (${late.length})`)
    assert(b.phase === "poles" && clearJobFor(f, old) === undefined, "and the old pole still stands")
    late[0].revive({ raise_revive: true })
    for (const id of b.poleJobs ?? []) {
      if (getJob(f.board, id)?.status === "done") continue
      claim(f.board, [id], 1, game.tick)
      complete(f.board, id, 1, game.tick)
    }
    stepBuild(entry)
    assert(b.phase === "clear", `then the clearing (${b.phase})`)
    stepBuild(entry)
    assert(clearJobFor(f, old) !== undefined, "the evicted pole is picked up once every replacement stands")
    // Without an eviction the build is unchanged: clearing first.
    const plain = startBuild({ ...(entry as object), build: undefined } as never as PlannerEntry, { parts, priority: 90 })
    assert(plain.phase === "clear", `no eviction: no poles phase (${plain.phase})`)
    destroyFaction("d71b")
  })

  test("B611: a build that evicts a pole line also places its own modules' poles before the old ones are picked up", () => {
    // pass-fixed seed 8080808, 9.2 h: the way round ran through a new plastic row. Its poles went up with the row, 11
    // minutes after the old line went.
    const lab = createLab(16)
    const f = createFaction("b611", { position: at(lab, 0, 0), crew: 0 })
    const s = lab.surface
    const layout = newLayout()
    const x = math.floor(lab.origin.x)
    const y = math.floor(lab.origin.y)
    const row = {
      id: moduleId("row"),
      origin: { x: x + 3, y },
      rect: { x: x + 3, y, w: 3, h: 1 },
      def: { id: "row", size: { w: 3, h: 1 }, ports: [], entities: [{ name: "wooden-chest", x: 0.5, y: 0.5 }, { name: "small-electric-pole", x: 2.5, y: 0.5 }] },
    }
    ;(layout.modules as unknown[]).push(row)
    const old = s.create_entity({ name: "small-electric-pole", position: { x: x + 0.5, y: y + 0.5 }, force: f.force })!
    const parts = { modules: [row.id], routes: [], poles: [] }
    const entry = { id: "b611", surface: s.name, force: f.force, faction: f.name, terrain: "", phase: "done", request: {}, belt: "transport-belt", job: { layout }, startTick: 0, scanTicks: 0, planTicks: 0 } as unknown as PlannerEntry
    const b = startBuild(entry, { parts, breakAfter: [old], priority: 90 })
    assert(b.phase === "poles", `the build starts with the row's pole (${b.phase})`)
    const ghosts = s.find_entities_filtered({ name: "entity-ghost", force: f.force })
    assert(ghosts.length === 1 && ghosts[0].ghost_name === "small-electric-pole", `only the pole is ghosted ahead (${ghosts.length})`)
    stepBuild(entry)
    assert(clearJobFor(f, old) === undefined, "the old pole waits for it")
    ghosts[0].revive({ raise_revive: true })
    for (const id of b.poleJobs ?? []) {
      claim(f.board, [id], 1, game.tick)
      complete(f.board, id, 1, game.tick)
    }
    stepBuild(entry)
    stepBuild(entry)
    assert(clearJobFor(f, old) !== undefined, "then it is picked up")
    // The row's stamp takes the standing pole as it is: no ghost over it, no failure.
    const r = stampParts(s, f.force, layout, parts, true)
    assert(r.failed.length === 0, `no failed ghost (${r.failed.join("; ")})`)
    assert(r.entities.length === 1 && r.entities[0].ghost_name === "wooden-chest", `only the chest is left to build (${r.entities.length})`)
    destroyFaction("b611")
  })

  test("B483: a replacement pole on ground still to be filled is waited for, and ghosted once the fill is done", () => {
    const lab = createLab(16)
    const f = createFaction("b483", { position: at(lab, 0, 0), crew: 0 })
    const s = lab.surface
    const x = math.floor(lab.origin.x)
    const y = math.floor(lab.origin.y)
    const fill = addFillJob(f, s, { x: x + 4, y }, "landfill")
    const poleWait: PoleWait = { specs: [], blockers: [] }
    const spec = { name: "small-electric-pole", x: x + 4.5, y: y + 0.5, dir: 0, owner: "" }
    const poleJobs = placeReplacementPoles(s, f, [spec], [fill], [], {}, poleWait)
    const b = { clearJobs: [fill], poleJobs, poleWait }
    const ghosts = (): LuaEntity[] => s.find_entities_filtered({ ghost_name: "small-electric-pole", force: f.force })
    assert(poleJobs.length === 0 && poleWait.specs.length === 1 && poleWait.blockers.length === 1, "the pole waits for the fill")
    assert(stagedPolesPending(s, f, b, {}) && ghosts().length === 0, "still waiting, no ghost on the water")
    claim(f.board, [fill], 1, game.tick)
    complete(f.board, fill, 1, game.tick)
    assert(stagedPolesPending(s, f, b, {}) && ghosts().length === 1, `the fill is done: the pole is ghosted and waited for (${ghosts().length})`)
    const id = b.poleJobs[0]
    claim(f.board, [id], 1, game.tick)
    complete(f.board, id, 1, game.tick)
    assert(!stagedPolesPending(s, f, b, {}), "it stands: the old line may go")
    // Clearing that failed ends the wait: such a pole is left to the normal stamp.
    const lost = addFillJob(f, s, { x: x + 8, y }, "landfill")
    const wait2: PoleWait = { specs: [], blockers: [] }
    const b2 = { clearJobs: [lost], poleJobs: placeReplacementPoles(s, f, [{ ...spec, x: x + 8.5 }], [lost], [], {}, wait2), poleWait: wait2 }
    assert(stagedPolesPending(s, f, b2, {}), "waits for the second fill")
    claim(f.board, [lost], 1, game.tick)
    failJob(f.board, lost, "test", game.tick)
    assert(!stagedPolesPending(s, f, b2, {}), "a failed fill is not waited for")
    destroyFaction("b483")
  })

  test("B644: a pole on the ground of a held old mine is not waited for: that mine goes only after this phase", () => {
    // `merge31` seed 1212121, 399-555 min: the new mine's build waited for the old one's pick-up and the other way round.
    const lab = createLab(16)
    const f = createFaction("b644", { position: at(lab, 0, 0), crew: 0 })
    const s = lab.surface
    const x = math.floor(lab.origin.x)
    const y = math.floor(lab.origin.y)
    const old = s.create_entity({ name: "wooden-chest", position: { x: x + 4.5, y: y + 0.5 }, force: f.force })!
    const spec = { name: "small-electric-pole", x: x + 4.5, y: y + 0.5, dir: 0, owner: "" }
    const poles = (): number => s.count_entities_filtered({ ghost_name: "small-electric-pole", force: f.force })
    // Held after the build has started waiting for it.
    const clear = addClearJob(f, old)
    const poleWait: PoleWait = { specs: [], blockers: [] }
    const b = { clearJobs: [clear], poleJobs: placeReplacementPoles(s, f, [spec], [clear], [], {}, poleWait), poleWait }
    assert(poleWait.specs.length === 1 && stagedPolesPending(s, f, b, {}), "an ordinary pick-up is waited for")
    hold(f, "old-mine", ["n1.in"], [clear])
    assert(getJob(f.board, clear)?.held === true, "the pick-up is held")
    assert(!stagedPolesPending(s, f, b, {}), "the poles phase ends while the old mine is held")
    // Held before the build starts.
    const wait2: PoleWait = { specs: [], blockers: [] }
    const jobs = placeReplacementPoles(s, f, [spec], [clear], [], {}, wait2)
    assert(jobs.length === 0 && wait2.specs.length === 0, `left to the normal stamp (${jobs.length} jobs, ${wait2.specs.length} waiting)`)
    assert(poles() === 0 && old.valid, "nothing is placed over the old mine")
    destroyFaction("b644")
  })

  test("B645: a build leaves out the pieces of a line another goal has dropped", () => {
    // `size641` seed 1459426, 278 min: the splitter of a dropped branch was placed all the same and fed ore into a coal belt.
    const lab = createLab(16)
    const f = createFaction("b645", { position: at(lab, 0, 0), crew: 0 })
    const s = lab.surface
    const x = math.floor(lab.origin.x)
    const y = math.floor(lab.origin.y)
    const line = (id: string, dx: number) => ({ id, conn: id, item: "iron-ore", belt: "transport-belt", underground: "underground-belt", steps: [0, 1].map((i) => ({ kind: "belt", x: x + dx, y: y + i, dir: 2 })), tiles: [tkey(x + dx, y), tkey(x + dx, y + 1)] })
    const live = newLayout()
    const layout = newLayout()
    for (const r of [line("route:kept", 0), line("route:heir", 4)]) {
      ;(live.routes as Record<string, unknown>)[r.id] = r
      ;(live.routeOrder as string[]).push(r.id)
    }
    // The build's own copy of the plan still has the dropped line `gone`, and `heir` under its old name.
    for (const r of [line("route:kept", 0), line("route:gone", 2), line("route:old", 4)]) {
      ;(layout.routes as Record<string, unknown>)[r.id] = r
      ;(layout.routeOrder as string[]).push(r.id)
    }
    ;(storage.factories ??= {})[f.name] = { layout: live, goals: [{ plan: "b645" }] } as never
    const splitter = { name: "splitter", x: x + 7, y: y + 0.5, dir: 0, owner: "route:gone" }
    const ids = ["route:kept", "route:gone", "route:old"].map((r) => routeId(r))
    const b: BuildState = { phase: "clear", faction: f.name, clearJobs: [], placeJobs: [], failed: [], parts: { modules: [], routes: ids, poles: [] }, extraAdd: [splitter] }
    const entry = { id: "b645", surface: s.name, force: f.force, faction: f.name, terrain: "", phase: "done", request: { modules: [], connections: [] }, belt: "transport-belt", job: { layout }, build: b, startTick: 0, scanTicks: 0, planTicks: 0 } as never as PlannerEntry
    ;(storage.planner ??= { entries: {}, order: [] }).entries["b645"] = entry
    followPlan(storage.factories![f.name])
    stepBuild(entry)
    delete storage.planner!.entries["b645"]
    delete storage.factories![f.name]
    const at2 = (dx: number): number => s.count_entities_filtered({ ghost_name: "transport-belt", force: f.force, area: { left_top: { x: x + dx, y }, right_bottom: { x: x + dx + 1, y: y + 2 } } })
    assert(b.phase === "place", `stamped (${b.phase}; ${b.failed.join("; ")})`)
    assert(s.count_entities_filtered({ ghost_name: "splitter", force: f.force }) === 0, "no splitter of the dropped line")
    assert(at2(0) === 2 && at2(2) === 0, `the kept line is placed, the dropped one is not (${at2(0)}, ${at2(2)})`)
    assert(at2(4) === 2, `a line that only changed its name is placed (${at2(4)})`)
    destroyFaction("b645")
  })

  test("B646: a waiting build places its lines as the plan has them now, not as it was planned", () => {
    // `size641` seed 1212121: a build waited 70 min for its ground, a goal made the line it branches off faster meanwhile, and
    // its own slow splitter met the fast one's ghost: the whole build was rejected.
    const lab = createLab(16)
    const f = createFaction("b646", { position: at(lab, 0, 0), crew: 0 })
    const s = lab.surface
    const x = math.floor(lab.origin.x)
    const y = math.floor(lab.origin.y)
    // A branch: its splitter on the trunk's belt at (x, y), then two belts north from the splitter's other half.
    const branch = (tier: string, last: number) => ({
      id: "route:tap", conn: "tap", item: "iron-ore", belt: `${tier}transport-belt`, underground: `${tier}underground-belt`, splitter: `${tier}splitter`, tapOf: "route:trunk",
      steps: [{ kind: "splitter", x, y, x2: x + 1, y2: y, dir: 0 }, { kind: "belt", x: x + 1, y: y - 1, dir: 0 }, { kind: "belt", x: x + 1, y: y - 2, dir: last }],
      tiles: [tkey(x + 1, y), tkey(x + 1, y - 1), tkey(x + 1, y - 2)], spans: [],
    })
    const old = newLayout()
    const live = newLayout()
    for (const [l, r] of [[old, branch("", 0)], [live, branch("fast-", 1)]] as const) {
      ;(l.routes as Record<string, unknown>)[r.id] = r
      ;(l.routeOrder as string[]).push(r.id)
    }
    // The goal that made the line faster placed the splitter's ghost, and the branch's last belt, which it turned.
    for (const spec of routeEntities(live)) if (spec.name === "fast-splitter" || spec.dir === 1) s.create_entity({ name: "entity-ghost", inner_name: spec.name, position: { x: spec.x, y: spec.y }, direction: (spec.dir * 4) as never, force: f.force })
    const b: BuildState = { phase: "clear", faction: f.name, clearJobs: [], placeJobs: [], failed: [], parts: { modules: [], routes: [routeId("route:tap")], poles: [] } }
    const entry = { id: "b646", surface: s.name, force: f.force, faction: f.name, terrain: "", phase: "done", request: { modules: [], connections: [] }, belt: "transport-belt", job: { layout: old }, build: b, startTick: 0, scanTicks: 0, planTicks: 0 } as never as PlannerEntry
    ;(storage.factories ??= {})[f.name] = { layout: live, goals: [{ plan: "b646" }] } as never
    ;(storage.planner ??= { entries: {}, order: [] }).entries["b646"] = entry
    followPlan(storage.factories![f.name])
    stepBuild(entry)
    delete storage.planner!.entries["b646"]
    delete storage.factories![f.name]
    const count = (name: string): number => s.count_entities_filtered({ ghost_name: name, force: f.force })
    assert(b.phase === "place", `stamped (${b.phase}; ${b.failed.join("; ")})`)
    assert(count("fast-splitter") === 1 && count("splitter") === 0, `one fast splitter (${count("fast-splitter")}, ${count("splitter")} slow)`)
    assert(count("fast-transport-belt") === 2 && count("transport-belt") === 0, `two fast belts (${count("fast-transport-belt")}, ${count("transport-belt")} slow)`)
    assert(b.placeJobs.length === 3, `a job for every piece (${b.placeJobs.length})`)
    destroyFaction("b646")
  })

  test("B207, B633: a pole planned over an evicted one of another kind is swapped where it stands, its wires kept", () => {
    // b205-222: a ghost over the live small pole could never be revived. B207 picked the small pole up first, and what it fed
    // had no power until the medium one stood (`norep9` seed 5387208: 7.4 min).
    const lab = createLab(16)
    const f = createFaction("b207", { position: at(lab, 0, 0), crew: 0 })
    const s = lab.surface
    const x = math.floor(lab.origin.x)
    const y = math.floor(lab.origin.y)
    const pole = (dx: number): LuaEntity => s.create_entity({ name: "small-electric-pole", position: { x: x + dx + 0.5, y: y + 0.5 }, force: f.force })!
    const ends = [pole(-5), pole(5)]
    const old = pole(0)
    assert(ends[0].electric_network_id === ends[1].electric_network_id, "the old pole joins both ends")
    const layout = newLayout()
    layout.poles = [{ id: poleId("medium"), name: "medium-electric-pole", x, y, line: poleLineId("poles:b207:0") }]
    layout.poleLines = [{ id: poleLineId("poles:b207:0"), from: "power", to: moduleId("consumer"), poles: [poleId("medium")] }]
    const parts = { modules: [], routes: [], poles: [poleId("medium")] }
    const entry = { id: "b207", surface: s.name, force: f.force, faction: f.name, terrain: "", phase: "done", request: {}, belt: "transport-belt", job: { layout }, startTick: 0, scanTicks: 0, planTicks: 0 } as never as PlannerEntry
    const b = startBuild(entry, { parts, breakAfter: [old], priority: 90 })
    const swap = () => getJob(f.board, b.poleJobs![0])!
    assert(b.phase === "poles" && b.poleJobs?.length === 1 && swap().payload.kind === "upgrade", `the pole is swapped (${b.phase})`)
    assert(clearJobFor(f, old) === undefined, "not picked up")
    // Nobody has the pole yet: it is asked for again later, and the old one stays.
    claim(f.board, [b.poleJobs![0]], 1, game.tick)
    failJob(f.board, b.poleJobs![0], "test", game.tick, 1, "missing-item")
    stepBuild(entry)
    assert(b.phase === "poles" && old.valid, "it waits for the new pole to be made")
    const medium = s.create_entity({ name: "medium-electric-pole", position: old.position, force: f.force, fast_replace: true, spill: false } as never)!
    assert(!old.valid && ends[0].electric_network_id === ends[1].electric_network_id, "engine: the swapped pole keeps both wires")
    stepBuild(entry)
    stepBuild(entry)
    assert(medium.valid && clearJobFor(f, medium) === undefined, "the new pole is not picked up")
    assert(s.count_entities_filtered({ ghost_name: "medium-electric-pole", force: f.force }) === 0 && b.placeJobs.length === 0, "nor planned again")
    destroyFaction("b207")
  })

  test("B633: an old pole is not swapped into one that another goal took out of the plan", () => {
    const lab = createLab(16)
    const f = createFaction("b633", { position: at(lab, 0, 0), crew: 0 })
    const old = lab.surface.create_entity({ name: "small-electric-pole", position: at(lab, 0.5, 0.5), force: f.force })!
    const p = old.position
    const drop = [{ id: poleId("medium"), name: "medium-electric-pole", x: math.floor(p.x), y: math.floor(p.y), line: poleLineId("poles:b633:0") }]
    const open = addUpgradeJob(f, old, "medium-electric-pole", 90)!
    const failed = addUpgradeJob(f, old, "medium-electric-pole", 90)!
    failJob(f.board, failed, "test", game.tick, 0, "missing-item")
    const jobs = [open, failed]
    dropPoleSwaps(f, drop, jobs)
    assert(getJob(f.board, open)!.status === "failed" && jobs.length === 0, "the swap is called off, and not tried again")
    destroyFaction("b633")
  })

  test("B624: a build that tucks a running belt underground cuts it last and closes it first", () => {
    // `cuts` seeds 1376111, 1212121: the belts went with the first clearing and stood cut for 8 to 26 min.
    const lab = createLab(16)
    const f = createFaction(`b624-${game.tick}`, { position: at(lab, 0, 0), crew: 0 })
    const s = lab.surface
    const x = math.floor(lab.origin.x) + 0.5
    const y = math.floor(lab.origin.y) + 0.5
    const east = defines.direction.east
    const north = defines.direction.north
    const belts = [0, 1, 2].map((dx) => s.create_entity({ name: "transport-belt", position: { x: x + dx, y }, direction: east, force: f.force })!)
    const site = s.create_entity({ name: "wooden-chest", position: { x: x + 1, y: y + 2 }, force: f.force })!
    const spec = (name: string, sx: number, sy: number, dir: number, ioType?: "input" | "output") => ({ name, x: sx, y: sy, dir, ioType, owner: "route:x" })
    const pair = [spec("underground-belt", x, y, east, "input"), spec("underground-belt", x + 2, y, east, "output")]
    const crossing = [-1, 0, 1].map((dy) => spec("transport-belt", x + 1, y + dy, north))
    const parts = { modules: [], routes: [], poles: [] }
    const entry = { id: "b624", surface: s.name, force: f.force, faction: f.name, terrain: "", phase: "done", request: {}, belt: "transport-belt", job: { layout: newLayout() }, startTick: 0, scanTicks: 0, planTicks: 0 } as never as PlannerEntry
    const b = startBuild(entry, { parts, clear: [site, belts[1]], priority: 90 })
    b.extraAdd = [...crossing, ...pair]
    b.closes = pair
    pickUpLast(f, b, belts, game.tick)
    const gone = (e: LuaEntity): void => {
      const id = clearJobFor(f, e) as JobId
      e.destroy()
      claim(f.board, [id], 1, game.tick)
      complete(f.board, id, 1, game.tick)
    }
    stepBuild(entry)
    assert(clearJobFor(f, site) !== undefined && belts.every((e) => clearJobFor(f, e) === undefined), "the line runs while the ground is cleared, also where the new belt crosses it")
    gone(site)
    stepBuild(entry)
    assert(belts.every((e) => getJob(f.board, clearJobFor(f, e) as JobId)?.priority === SWITCH_JOB_PRIORITY), "then its belts go, ahead of other building")
    for (const e of belts) gone(e)
    stepBuild(entry)
    assert(b.phase === "place" && b.placeJobs.length === 5, `all is ghosted (${b.phase}, ${b.placeJobs.length})`)
    for (const id of b.placeJobs) {
      const j = getJob(f.board, id)!
      const name = j.payload.kind === "place" ? j.payload.ghost.ghost_name : ""
      assert(j.priority === (name === "underground-belt" ? SWITCH_JOB_PRIORITY : 90), `${name}: priority ${j.priority}`)
    }
    destroyFaction(f.name)
  })

  test("B624: a line is not cut before the pieces that close it are in stock", () => {
    // `cuts2` seed 1376111, 59 min: three feeds stood cut for 15 min, and no underground belt had been made.
    const lab = createLab(16)
    const f = createFaction(`b624-parts-${game.tick}`, { position: at(lab, 0, 0), crew: 0 })
    f.brain = {} as never
    const s = lab.surface
    const x = math.floor(lab.origin.x) + 0.5
    const y = math.floor(lab.origin.y) + 0.5
    const dir = defines.direction.east
    const belts = [0, 1, 2].map((dx) => s.create_entity({ name: "transport-belt", position: { x: x + dx, y }, direction: dir, force: f.force })!)
    const pair = [{ name: "underground-belt", x, y, dir, ioType: "input" as const, owner: "route:x" }, { name: "underground-belt", x: x + 2, y, dir, ioType: "output" as const, owner: "route:x" }]
    const entry = { id: "b624-parts", surface: s.name, force: f.force, faction: f.name, terrain: "", phase: "done", request: {}, belt: "transport-belt", job: { layout: newLayout() }, startTick: 0, scanTicks: 0, planTicks: 0 } as never as PlannerEntry
    const b = startBuild(entry, { parts: { modules: [], routes: [], poles: [] }, clear: [], priority: 90 })
    b.extraAdd = pair
    b.closes = pair
    pickUpLast(f, b, belts, game.tick)
    const uncut = (): boolean => belts.every((e) => clearJobFor(f, e) === undefined)
    stepBuild(entry)
    assert(uncut(), "nothing in stock is known yet: the line runs")
    const asked = partsAsked(f, () => true, { "underground-belt": 1 })
    assert(asked.length === 1 && asked[0].item === "underground-belt" && asked[0].count === 2, "the crew is asked for both ends")
    stepBuild(entry)
    assert(uncut(), "one end is not enough")
    partsAsked(f, () => true, { "underground-belt": 2 })
    stepBuild(entry)
    assert(!uncut(), "with both in stock the line is cut")
    partsAsked(f, () => false, {})
    assert(f.cutParts!["b624-parts"] === undefined, "a build that ended asks for nothing")
    f.brain = undefined
    destroyFaction(f.name)
  })

  test("B624: a build given up before its cut still finishes the lines it changed", () => {
    const lab = createLab(16)
    const f = createFaction(`b624-up-${game.tick}`, { position: at(lab, 0, 0), crew: 0 })
    const s = lab.surface
    const x = math.floor(lab.origin.x) + 0.5
    const y = math.floor(lab.origin.y) + 0.5
    const dir = defines.direction.east
    const belts = [0, 1, 2, 3].map((dx) => s.create_entity({ name: "transport-belt", position: { x: x + dx, y }, direction: dir, force: f.force })!)
    const pair = [{ name: "underground-belt", x, y, dir, ioType: "input" as const, owner: "route:x" }, { name: "underground-belt", x: x + 2, y, dir, ioType: "output" as const, owner: "route:x" }]
    const swapped = { name: "fast-transport-belt", x: x + 3, y, dir, owner: "route:x" }
    const b = { phase: "clear", faction: f.name, clearJobs: [], placeJobs: [], failed: [], clearLast: belts.slice(0, 3), closes: [...pair, swapped] } as unknown as Parameters<typeof finishLines>[2]
    finishLines(s, f, b)
    placePendingGhosts()
    assert(clearJobFor(f, belts[3]) === undefined && s.count_entities_filtered({ name: "entity-ghost", force: f.force }) === 0, "the belt a swap changes stays, and nothing is ghosted over a standing belt")
    for (const e of belts.slice(0, 3)) {
      const id = clearJobFor(f, e) as JobId
      assert(getJob(f.board, id)?.priority === SWITCH_JOB_PRIORITY, "its belts go")
      e.destroy()
      claim(f.board, [id], 1, game.tick)
      complete(f.board, id, 1, game.tick)
    }
    placePendingGhosts()
    const ghosts = s.find_entities_filtered({ name: "entity-ghost", force: f.force })
    assert(ghosts.length === 2 && ghosts.every((g) => g.ghost_name === "underground-belt"), `the pair follows (${ghosts.length})`)
    destroyFaction(f.name)
  })

  test("B625: a build whose new poles another build takes over keeps its old line until that one's poles stand", () => {
    // `norepair` seed 7718665, 803 min: g137 took its old line down when g139 had taken 4 of its new poles: 15 modules dark.
    const lab = createLab(16)
    const f = createFaction(`b625-${game.tick}`, { position: at(lab, 0, 0), crew: 0 })
    const s = lab.surface
    const x = math.floor(lab.origin.x)
    const y = math.floor(lab.origin.y)
    const pole = (id: string, px: number, py: number) => ({ id: poleId(id), name: "small-electric-pole", x: px, y: py, line: poleLineId(`poles:${id}`) })
    const spec = (px: number, py: number) => ({ name: "small-electric-pole", x: px + 0.5, y: py + 0.5, dir: 0, owner: "p" })
    const layout = newLayout()
    layout.poles = [pole("mine", x + 3, y)]
    const old = s.create_entity({ name: "small-electric-pole", position: { x: x + 0.5, y: y + 0.5 }, force: f.force })!
    const entry = { id: "b625", surface: s.name, force: f.force, faction: f.name, terrain: "", phase: "done", request: {}, belt: "transport-belt", job: { layout }, startTick: 0, scanTicks: 0, planTicks: 0 } as never as PlannerEntry
    const b = startBuild(entry, { parts: { modules: [], routes: [], poles: [poleId("mine")] }, breakAfter: [old], priority: 90 })
    assert(b.phase === "poles", "it starts with its new pole")
    const goals = ["g1", "g2", "g3"].map((id) => ({ id, status: "building", plan: id === "g1" ? "b625" : undefined }))
    ;(storage.factories ??= {})[f.name] = { goals, layout: newLayout() } as never
    const evict = (by: number, px: number, py: number, nx: number, ny: number): void => {
      const theirs = newLayout()
      theirs.evictedPoles = [pole("mine", px, py)]
      dropPolesFromBuilding(s, f, goals as never, goals[by] as never, theirs, (id) => (id === "b625" ? entry : undefined), [spec(nx, ny)])
    }
    evict(1, x + 3, y, x + 3, y + 3)
    // As the crew does with a job whose ghost is gone.
    for (const id of b.poleJobs ?? []) failJob(f.board, id, "target gone", game.tick)
    const waits = (why: string): void => {
      for (let i = 0; i < 3; i++) stepBuild(entry)
      assert(old.valid && clearJobFor(f, old) === undefined, why)
    }
    waits("its new pole went to g2, whose own does not stand yet")
    // g3 takes over what g2 was to place.
    evict(2, x + 3, y + 3, x + 3, y - 3)
    s.create_entity({ name: "small-electric-pole", position: { x: x + 3.5, y: y + 3.5 }, force: f.force })
    waits("and that one went to g3")
    s.create_entity({ name: "small-electric-pole", position: { x: x + 3.5, y: y - 2.5 }, force: f.force })
    stepBuild(entry)
    assert(clearJobFor(f, old) !== undefined, "it goes once the poles that take over stand")
    delete storage.factories![f.name]
    destroyFaction(f.name)
  })

  test("B46: poles another plan evicted leave a building goal's own plan: its ghost stamp no longer creates them", () => {
    const lab = createLab(16)
    const force = labForce()
    const s = lab.surface
    const layout = newLayout()
    const x = math.floor(lab.origin.x)
    const y = math.floor(lab.origin.y)
    layout.poles = [
      { id: poleId("evicted"), name: "small-electric-pole", x, y, line: poleLineId("poles:b46:0") },
      { id: poleId("kept"), name: "small-electric-pole", x: x + 6, y, line: poleLineId("poles:b46:0") },
    ]
    layout.poleLines = [{ id: poleLineId("poles:b46:0"), from: "power", to: moduleId("consumer"), poles: [poleId("evicted"), poleId("kept")] }]
    layout.occ[tkey(x, y)] = layoutClaimTag("x:poles:b46:0")
    layout.occ[tkey(x + 6, y)] = layoutClaimTag("x:poles:b46:0")
    const parts = { modules: [], routes: [], poles: [poleId("evicted"), poleId("kept")] }
    // A later plan's route took the first pole's tile (B37) before this goal stamped its ghosts.
    const dropped = dropPlannedPoles(layout, parts, { [`small-electric-pole@${x},${y}`]: true })
    assert(dropped.length === 1, `one pole dropped (${dropped.length})`)
    assert(parts.poles.length === 1 && parts.poles[0] === "kept", `parts keep the other pole (${parts.poles.join(",")})`)
    assert(layout.occ[tkey(x, y)] === undefined && layout.occ[tkey(x + 6, y)] === "x:poles:b46:0", "its tile is no longer the goal's")
    assert(layout.poleLines?.[0]?.poles.join(",") === "kept", `the line drops the removed pole (${layout.poleLines?.[0]?.poles.join(",")})`)
    const r = stampParts(s, force.name, layout, parts, true)
    assert(r.failed.length === 0, r.failed.join("; "))
    assert(r.entities.length === 1 && r.entities[0].position.x === x + 6.5, `only the kept pole is ghosted (${r.entities.length})`)
    assert(s.find_entities_filtered({ ghost_name: "small-electric-pole", position: { x: x + 0.5, y: y + 0.5 } }).length === 0, "no ghost where the other plan's belt goes")
    assert(dropPlannedPoles(layout, parts, { [`small-electric-pole@${x},${y}`]: true }).length === 0, "idempotent")
  })

  test("B158: dropping an evicted pole also removes its stamped ghost and place job", () => {
    // B46 removes the pole from the building goal's plan. If the goal had already stamped its ghost, the world kept a
    // ghost no plan owned and no job built: the power graph said "powered", the world was an island.
    const lab = createLab(16)
    const faction = createFaction(`b158-drop-${game.tick}`, { position: at(lab, 0, 0), crew: 1, starterItems: {} })
    const s = lab.surface
    const x = math.floor(lab.origin.x)
    const y = math.floor(lab.origin.y)
    const gh = s.create_entity({ name: "entity-ghost", inner_name: "small-electric-pole", position: { x: x + 0.5, y: y + 0.5 }, force: faction.force })!
    const unit = gh.unit_number!
    const job = addPlaceJob(faction, gh, { priority: 90 })!
    assert(job !== undefined && faction.ghostJobs[unit] === job, "the ghost has a place job")
    const placeJobs = [job]
    const n = dropEvictedPoleGhosts(s, faction, [{ id: poleId("evicted"), name: "small-electric-pole", x, y, line: poleLineId("l") }], placeJobs)
    assert(n === 1, `one stamped ghost removed (${n})`)
    assert(!gh.valid, "the ghost is gone")
    assert(faction.ghostJobs[unit] === undefined, "its job mapping is gone")
    assert(placeJobs.length === 0, "the build no longer waits on it")
  })

  test("B477: a growth still clearing drops the poles another plan evicted, and its stamped ones leave the world", () => {
    // Seed 98765, 0.4 h: growth g7 kept a pole the lab plan had evicted, met the lab's inserter there and was abandoned.
    const lab = createLab(16)
    const faction = createFaction(`b477-${game.tick}`, { position: at(lab, 0, 0), crew: 1, starterItems: {} })
    const s = lab.surface
    const x = math.floor(lab.origin.x)
    const y = math.floor(lab.origin.y)
    const pole = (id: string, px: number) => ({ id: poleId(id), name: "small-electric-pole", x: px, y, line: poleLineId("poles:g7:4") })
    const spec = (name: string, px: number, owner: string) => ({ name, x: px + 0.5, y: y + 0.5, dir: 0, owner })
    const layout = newLayout()
    layout.poles = [pole("again", x + 3)]
    layout.evictedPoles = [pole("gone", x), pole("again", x + 3)]
    const gh = s.create_entity({ name: "entity-ghost", inner_name: "small-electric-pole", position: { x: x + 0.5, y: y + 0.5 }, force: faction.force })!
    const job = addPlaceJob(faction, gh, { priority: 90 })!
    const goal = (id: string, phase: "clear" | "done") => ({ id, status: "building", growBuild: { phase, clearJobs: [], add: [spec("small-electric-pole", x, "gone"), spec("small-electric-pole", x + 3, "again"), spec("pipe", x, "n1")], ghosts: [gh], placeJobs: [job] } })
    const growth = goal("g7", "clear")
    const ended = goal("g3", "done")
    const by = goal("g9", "clear")
    dropPolesFromBuilding(s, faction, [growth, ended, by] as never, by as never, layout, () => undefined, [])
    assert(growth.growBuild.add.length === 2, `the evicted pole is dropped, the re-laid pole and the pipe stay (${growth.growBuild.add.length})`)
    assert(growth.growBuild.add[0].owner === "again" && growth.growBuild.add[1].name === "pipe", "the right piece went")
    assert(!gh.valid && growth.growBuild.placeJobs.length === 0, "its stamped ghost and job are gone")
    assert(ended.growBuild.add.length === 3 && by.growBuild.add.length === 3, "an ended build and the evicting goal keep theirs")
    destroyFaction(faction.name)
  })

  test("B158: a lifted ghost comes back only while its plan part still exists", () => {
    const lab = createLab(16)
    const faction = createFaction(`b158-lift-${game.tick}`, { position: at(lab, 0, 0), crew: 1, starterItems: {} })
    const s = lab.surface
    const x = math.floor(lab.origin.x) + 0.5
    const y = math.floor(lab.origin.y) + 0.5
    const lift = { name: "small-electric-pole", position: { x, y }, direction: 0 as defines.direction, surface: s.name, clear: 0 }
    const owner = { id: "g158", lifted: [lift] }
    const ghosts: LuaEntity[] = []
    assert(restoreLifted(owner, faction, ghosts, () => ({})) === false, "nothing waits")
    assert(ghosts.length === 0 && owner.lifted === undefined, "the unplanned lift is dropped, not restored")
    const planned: Record<string, boolean> = { [string.format("small-electric-pole@%g,%g", x, y)]: true }
    const owner2 = { id: "g158b", lifted: [lift] }
    assert(restoreLifted(owner2, faction, ghosts, () => planned) === false, "nothing waits after restoring")
    assert(ghosts.length === 1 && ghosts[0].valid && ghosts[0].name === "entity-ghost", "the planned lift is restored")
    destroyFaction(faction.name)
  })

  test("B628: lifting a pole's ghost lifts another goal's ghost of the same pole too; one comes back for both", () => {
    const lab = createLab(16)
    const force = labForce()
    const s = lab.surface
    const p = at(lab, 0.5, 0.5)
    const old = s.create_entity({ name: "small-electric-pole", position: p, force })!
    const ghost = (): LuaEntity => s.create_entity({ name: "entity-ghost", inner_name: "medium-electric-pole", position: p, force })!
    const mine = ghost()
    const other = ghost()
    const count = (): number => s.count_entities_filtered({ ghost_name: "medium-electric-pole", force })
    log(`B628 finding: ${count()} ghosts of one pole on one spot, the first ${mine.valid ? "still there" : "gone"}`)
    const l = liftGhost(other, 1)
    assert(count() === 0 && old.valid, `nothing covers the old pole (${count()})`)
    old.destroy()
    const back = restoreGhost(l, force.name)!
    assert(restoreGhost(l, force.name) === back && count() === 1, "one ghost for both goals")
  })

  test("B158: a pending ghost whose kept route is gone is dropped instead of created", () => {
    const lab = createLab(16)
    const faction = createFaction(`b158-pending-${game.tick}`, { position: at(lab, 0, 0), crew: 1, starterItems: {} })
    const s = lab.surface
    const x = math.floor(lab.origin.x) + 0.5
    const y = math.floor(lab.origin.y) + 0.5
    // The jobs layer reads the running factory's layout; install a minimal one for the test.
    storage.factories ??= {}
    storage.factories[faction.name] = { layout: newLayout() } as never
    faction.pendingGhosts = [{ name: "transport-belt", x, y, dir: 0, after: [], priority: 90, owner: "route:missing" }]
    placePendingGhosts()
    assert(s.find_entities_filtered({ ghost_name: "transport-belt", position: { x, y }, force: faction.force }).length === 0, "no unplanned ghost")
    assert((faction.pendingGhosts ?? []).length === 0, "the entry is gone")
    // A legacy entry (no owner) keeps the old path.
    faction.pendingGhosts = [{ name: "transport-belt", x, y, dir: 0, after: [], priority: 90 }]
    placePendingGhosts()
    assert(s.find_entities_filtered({ ghost_name: "transport-belt", position: { x, y }, force: faction.force }).length === 1, "the legacy entry is restored")
    destroyFaction(faction.name)
  })

  test("B635: a pending belt whose line is gone goes to the line that has the tile now", () => {
    const lab = createLab(16)
    const faction = createFaction(`b635-${game.tick}`, { position: at(lab, 0, 0), crew: 1, starterItems: {} })
    const s = lab.surface
    const x = math.floor(lab.origin.x)
    const y = math.floor(lab.origin.y)
    const pos = { x: x + 0.5, y: y + 0.5 }
    const layout = newLayout()
    const id = routeId("route:new")
    layout.routes[id] = { id, conn: "new", item: "coal", to: { module: "m", port: "in" }, steps: [{ kind: "belt", x, y, dir: 1 }], tiles: [], spans: [], belt: "transport-belt", underground: "underground-belt", splitter: "splitter", length: 1 } as never
    layout.routeOrder.push(id)
    storage.factories ??= {}
    storage.factories[faction.name] = { layout } as never
    const ghosts = (): LuaEntity[] => s.find_entities_filtered({ ghost_name: "transport-belt", position: pos, force: faction.force })
    const held = { name: "transport-belt", ...pos, dir: defines.direction.east, after: [], priority: 90, owner: "route:old" }
    faction.pendingGhosts = [{ ...held }]
    placePendingGhosts()
    assert(ghosts().length === 1 && ghosts()[0].direction === defines.direction.east, "the new line's belt is asked for")
    const jobs = Object.keys(faction.ghostJobs).length
    faction.pendingGhosts = [{ ...held }]
    placePendingGhosts()
    assert(ghosts().length === 1 && Object.keys(faction.ghostJobs).length === jobs, "once")
    // B519: a swap to the same belt is not stopped by the change of name.
    ghosts()[0].destroy()
    const splitter = s.create_entity({ name: "splitter", position: { x: x + 0.5, y: y + 1 }, direction: defines.direction.east, force: faction.force })!
    const swap = addUpgradeJob(faction, splitter, "transport-belt", 90, pos)!
    faction.pendingGhosts = [{ ...held, after: [swap], swap: splitter }]
    placePendingGhosts()
    assert(getJob(faction.board, swap)!.status === "open" && faction.pendingGhosts!.length === 1 && faction.pendingGhosts![0].owner === "route:new", "the swap goes on for the new line")
    // Another piece than the swap's, and the splitter gone: the new line still gets its own.
    splitter.destroy()
    layout.routes[id].steps[0].dir = 2
    faction.pendingGhosts = [{ ...held, after: [swap], swap: splitter }]
    placePendingGhosts()
    assert(ghosts().length === 1 && ghosts()[0].direction === defines.direction.south, "the new line's piece follows the ended swap")
    delete storage.factories[faction.name]
    destroyFaction(faction.name)
  })

  test("B42: an own entity the layout does not plan under a leftover ghost is a stray to pick up; planned ones are not", () => {
    const lab = createLab(16)
    const force = labForce()
    const s = lab.surface
    const layout = newLayout()
    const x = math.floor(lab.origin.x)
    const y = math.floor(lab.origin.y)
    layout.poles = [
      { id: poleId("blocked"), name: "small-electric-pole", x, y, line: poleLineId("poles:b42:0") },
      { id: poleId("built"), name: "small-electric-pole", x: x + 4, y, line: poleLineId("poles:b42:0") },
      { id: poleId("other"), name: "small-electric-pole", x: x + 8, y, line: poleLineId("poles:b42:0") },
    ]
    layout.poleLines = [{ id: poleLineId("poles:b42:0"), from: "power", to: moduleId("consumer"), poles: [poleId("blocked"), poleId("built"), poleId("other")] }]
    // Report 125521: an obsolete underground belt put back on the tile of a planned pole.
    const belt = s.create_entity({ name: "underground-belt", type: "input", position: { x: x + 0.5, y: y + 0.5 }, direction: defines.direction.south, force })!
    const ghost = s.create_entity({ name: "entity-ghost", inner_name: "small-electric-pole", position: { x: x + 0.5, y: y + 0.5 }, force })!
    // B41: the planned pole already built under its own ghost is not a stray.
    s.create_entity({ name: "small-electric-pole", position: { x: x + 4.5, y: y + 0.5 }, force })
    const overBuilt = s.create_entity({ name: "entity-ghost", inner_name: "small-electric-pole", position: { x: x + 4.5, y: y + 0.5 }, force })!
    // A planned entity under some other ghost is the layout's own: never picked up by this rule.
    s.create_entity({ name: "small-electric-pole", position: { x: x + 8.5, y: y + 0.5 }, force })
    const overPlanned = s.create_entity({ name: "entity-ghost", inner_name: "wooden-chest", position: { x: x + 8.5, y: y + 0.5 }, force })!
    const planned = layoutEntityKeys(layout)
    // B453: a robot flying over the ghost is not a stray.
    s.create_entity({ name: "construction-robot", position: { x: x + 0.5, y: y + 0.5 }, force })
    const strays = strayUnder(s, force.name, planned, ghost)
    assert(strays.length === 1 && strays[0] === belt, `the belt is the one stray (${strays.length})`)
    assert(strayUnder(s, force.name, planned, overBuilt).length === 0, "a built planned pole under its own ghost is not a stray")
    assert(strayUnder(s, force.name, planned, overPlanned).length === 0, "a planned pole under another ghost is not a stray")
  })

  test("B152: a reroute's partial add retries instead of leaving its successful ghosts jobless", () => {
    // The splitter at 350,-41.5: `applyDiff` is two-phase, so one failed add left every successful add jobless, and
    // `rework` cleared itself and moved on. It must keep the add list and retry.
    const lab = createLab(32)
    const faction = createFaction(`rework-retry-${game.tick}`, { position: at(lab, 0, 0), crew: 1, starterItems: {} })
    const brain = startBootstrap(faction, at(lab, 0, 0))
    brain.nextThink = math.huge
    brain.milestones["first-electricity-materials"] = game.tick
    const f = startFactory(faction)
    const s = lab.surface
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    const good = { name: "transport-belt", x: ox + 2.5, y: oy + 0.5, dir: 0, owner: "route:r" }
    const bad = { name: "transport-belt", x: ox + 4.5, y: oy + 0.5, dir: 0, owner: "route:r" }
    const stale = s.create_entity({ name: "underground-belt", type: "input", position: { x: bad.x, y: bad.y }, direction: defines.direction.north, force: faction.force })!
    const g: FactoryGoal = {
      id: goalId("g-rework"),
      kind: "production",
      status: "building",
      nodes: [],
      edges: [],
      techs: [],
      attempts: 1,
      radius: 0,
      createdTick: game.tick,
      placed: 0,
      rounds: 0,
      rework: { clearJobs: [], add: [good, bad] },
    }
    // The rerouted line is in the layout, as in a game (B645: pieces of a dropped line are left out).
    ;(f.layout.routes as Record<string, unknown>)["route:r"] = { id: "route:r", belt: "transport-belt", steps: [2, 4].map((dx) => ({ kind: "belt", x: ox + dx, y: oy, dir: 0 })), tiles: [tkey(ox + 2, oy), tkey(ox + 4, oy)] }
    ;(f.layout.routeOrder as string[]).push("route:r")
    const b = { phase: "place", faction: faction.name, clearJobs: [], placeJobs: [], failed: [], ghosts: [] } as never
    const ctx = { faction, f, config: getConfig(), surface: s, tick: game.tick, entities: {} } as never
    assert(rework(ctx, g, b) === false, "the partial add waits")
    assert(g.rework !== undefined, "the add list is kept for a retry")
    assert((b as unknown as { placeJobs: number[] }).placeJobs.length === 0, "no job while a ghost of the list is missing")
    // B509: the old piece's pick-up job is the reroute's own, and it waits for it.
    const picks = g.rework!.clearJobs
    assert(picks.length === 1, `the old piece's pick-up job is waited for (${picks.length})`)
    ;(ctx as unknown as { tick: number }).tick += 2000
    ;(b as unknown as { retryAt?: number }).retryAt = undefined
    const roundsBefore = g.stuck ?? 0
    assert(rework(ctx, g, b) === false && (g.stuck ?? 0) === roundsBefore, "no stuck round is counted while the job is open")
    stale.destroy()
    failJob(faction.board, picks[0], "target-invalid", game.tick) // as the crew loop does for a target that is gone
    assert(rework(ctx, g, b) === true, "the retry completes")
    assert(g.rework === undefined && (b as unknown as { phase: string }).phase === "place", "the reroute proceeds")
    assert((b as unknown as { placeJobs: number[] }).placeJobs.length === 2, "both successful ghosts got jobs")
  })

  test("B152: a retried stamp adopts an existing pole ghost instead of skipping its job", () => {
    // This was the upstream path: a partial stamp created pole ghosts but no jobs; the retry found each existing pole
    // ghost and `continue`d, so the ghost never entered the job loop and stayed jobless for good.
    const lab = createLab(32)
    const faction = createFaction(`stamp-adopt-${game.tick}`, { position: at(lab, 0, 0), crew: 1, starterItems: {} })
    const s = lab.surface
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    const layout = newLayout()
    layout.poles = [{ id: poleId("p"), name: "small-electric-pole", x: ox, y: oy, line: poleLineId("l") }]
    const ghost = s.create_entity({ name: "entity-ghost", inner_name: "small-electric-pole", position: { x: ox + 0.5, y: oy + 0.5 }, force: faction.force })!
    const r = stampParts(s, faction.force, layout, { modules: [], routes: [], poles: [poleId("p")] }, true)
    assert(r.failed.length === 0, r.failed.join("; "))
    assert(r.entities.length === 1 && r.entities[0] === ghost, "the existing pole ghost is part of the stamp")
  })

  test("M7d.5: a planned pole ghost with no job is adopted; an unplanned or already-jobbed one is not", () => {
    // The robot block's connecting pole ghosts had job=none, so the layout's power graph said "powered" while the
    // built networks were islands and no power repair ran.
    const lab = createLab(32)
    const faction = createFaction(`adopt-${game.tick}`, { position: at(lab, 0, 0), crew: 1, starterItems: {} })
    const s = lab.surface
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    const layout = newLayout()
    layout.poles = [
      { id: poleId("planned"), name: "small-electric-pole", x: ox, y: oy, line: poleLineId("l") },
      { id: poleId("planned2"), name: "small-electric-pole", x: ox + 8, y: oy, line: poleLineId("l") },
    ]
    const planned = s.create_entity({ name: "entity-ghost", inner_name: "small-electric-pole", position: { x: ox + 0.5, y: oy + 0.5 }, force: faction.force })!
    const unplanned = s.create_entity({ name: "entity-ghost", inner_name: "small-electric-pole", position: { x: ox + 4.5, y: oy + 0.5 }, force: faction.force })!
    assert(planned !== undefined && unplanned !== undefined, "ghosts placed")
    assert(adoptPlannedPoles(s, faction, layout, 150) === 1, "one planned orphan adopted")
    const id = faction.ghostJobs[planned.unit_number!]
    assert(id !== undefined, "the planned ghost got a job")
    assert(getJob(faction.board, id!)!.status !== "failed", "the job is open")
    assert(faction.ghostJobs[unplanned.unit_number!] === undefined, "the unplanned ghost was left alone")
    assert(adoptPlannedPoles(s, faction, layout, 150) === 0, "a live job is not duplicated")
    // m7-b219 seed 3333: a running build's pole ghosts failed `missing-item` and were re-adopted at every upkeep; the
    // build retries its own ghosts in rounds.
    const second = s.create_entity({ name: "entity-ghost", inner_name: "small-electric-pole", position: { x: ox + 8.5, y: oy + 0.5 }, force: faction.force })!
    assert(adoptPlannedPoles(s, faction, layout, 150, { [second.unit_number!]: true }) === 0, "a running build's ghost is left to it")
    assert(adoptPlannedPoles(s, faction, layout, 150) === 1, "the same ghost outside a build is adopted")
  })

  test("D71: a replacement pole that waits for its item keeps the old line up", () => {
    // m7-b219 seed 3333: a replacement pole's job failed `missing-item`, and the poles phase moved on and picked up the
    // old line before the new one stood.
    const lab = createLab(32)
    const faction = createFaction(`poles-wait-${game.tick}`, { position: at(lab, 0, 0), crew: 1, starterItems: {} })
    const s = lab.surface
    const ghost = s.create_entity({ name: "entity-ghost", inner_name: "small-electric-pole", position: { x: math.floor(lab.origin.x) + 0.5, y: math.floor(lab.origin.y) + 0.5 }, force: faction.force })!
    const first = addPlaceJob(faction, ghost)!
    const jobs = [first]
    assert(polesPending(faction, jobs, {}), "an open job is waited on")
    failJob(faction.board, first, "missing-item: small-electric-pole", game.tick, 0, "missing-item")
    assert(polesPending(faction, jobs, {}) && jobs[0] === first, "a job short of its item is waited on, not retried at once")
    getJob(faction.board, first)!.finishedTick = game.tick - 1800
    assert(polesPending(faction, jobs, {}) && jobs[0] !== first, "it gets a new job later")
    failJob(faction.board, jobs[0], "cannot-place", game.tick)
    assert(!polesPending(faction, jobs, {}), "another failure ends the wait")
    destroyFaction(faction.name)
  })

  test("B216/m7-b222: a stock row that has made nothing for stallTicks no longer holds the crew", () => {
    // seed 44444: the roboport row lacked advanced circuits (its route was never built) while its own chain read ok or
    // backed-up; a roboport goal waited for it for hours.
    const lab = createLab(32)
    const faction = createFaction(`stock-idle-${game.tick}`, { position: at(lab, 0, 0), crew: 1, starterItems: {} })
    const brain = startBootstrap(faction, at(lab, 0, 0))
    brain.nextThink = math.huge
    const f = startFactory(faction)
    const stall = getConfig().stallTicks
    const row = addNode(f.graph, { id: moduleId("row"), role: "stock:roboport", kind: "sink", item: "roboport", capacity: { inputs: [], outputs: [] }, planned: { inputs: [], outputs: [] }, powerW: 0, lifecycle: "built", status: "ok", createdTick: game.tick, builtTick: game.tick })
    assert(stockRowWaits(faction.name, "roboport", 1), "a new row: the crew waits for it")
    row.builtTick = game.tick - stall
    assert(!stockRowWaits(faction.name, "roboport", 1), "nothing made since it was built, stallTicks ago: hand-craft")
    row.madeTick = game.tick - 60
    assert(stockRowWaits(faction.name, "roboport", 1), "it made one a moment ago: wait")
    destroyFaction(faction.name)
  })

  test("B219: an adopted pole ghost over a rock gets a clear job first", () => {
    // m7-b215 seed 3333: a pole ghost over a big rock had no job for hours; it was the only line to the oil outposts.
    const lab = createLab(32)
    const faction = createFaction(`adopt-rock-${game.tick}`, { position: at(lab, 0, 0), crew: 1, starterItems: {} })
    const s = lab.surface
    const ox = math.floor(lab.origin.x) + 6
    const oy = math.floor(lab.origin.y)
    const layout = newLayout()
    layout.poles = [{ id: poleId("rocky"), name: "small-electric-pole", x: ox, y: oy, line: poleLineId("l") }]
    const rock = s.create_entity({ name: "big-rock", position: { x: ox + 0.9, y: oy + 1 } })!
    const ghost = s.create_entity({ name: "entity-ghost", inner_name: "small-electric-pole", position: { x: ox + 0.5, y: oy + 0.5 }, force: faction.force })!
    assert(rock !== undefined && ghost !== undefined && ghost.valid, "rock and ghost placed")
    assert(adoptPlannedPoles(s, faction, layout, 150) === 1, "the orphan is adopted")
    const job = getJob(faction.board, faction.ghostJobs[ghost.unit_number!]!)!
    const deps = job.deps ?? []
    assert(deps.length === 1, `one dependency (${deps.length})`)
    const clear = getJob(faction.board, deps[0])!
    assert(clear.payload.kind === "clear" && clear.payload.target === rock, "it clears the rock")
  })

  test("B144: a repair goal (growBuild without growth) survives a hard ghost blocker", () => {
    // The m7d5-robotsB run crashed at minute 1044: a repair goal reuses `growBuild` but has no `growth`, and the hard
    // blocker branch dereferenced `g.growth.node`. A repair goal with two pieces on one tile is enough to reach it.
    const lab = createLab(64)
    const faction = createFaction(`b144-repair-${game.tick}`, { position: at(lab, 0, 0), crew: 1, starterItems: {} })
    const brain = startBootstrap(faction, at(lab, 0, 0))
    brain.nextThink = math.huge
    brain.milestones["first-electricity-materials"] = game.tick
    const f = startFactory(faction)
    const s = lab.surface
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    for (let x = -20; x < 0; x++) for (let y = 30; y < 50; y++) s.create_entity({ name: "iron-ore", position: at(lab, x + 0.5, y + 0.5), amount: 100000 })
    const layout = newLayout()
    place(layout, "b144-src", "mining-outpost", { resource: "iron-ore", rows: 4, sides: 2 }, { x: ox - 15, y: oy + 30 })
    place(layout, "b144-dst", "smelter-column", { recipe: "iron-plate", furnaces: 4 }, { x: ox - 5, y: oy - 30 })
    const t = scan(lab, `b144-${game.tick}`, faction.force)
    const job = runJob(newRoutingJob({
      modules: [],
      connections: [{ id: connectionId("b144"), from: { module: moduleId("b144-src"), port: "out" }, to: { module: moduleId("b144-dst"), port: "in-ore" } }],
      center: { x: ox, y: oy },
      region: { x: ox - 64, y: oy - 64, w: 128, h: 128 },
    }, beltTiers(prototypeFacts)[0], layout), terrainView(t), prototypeFacts, selectPolicy("early-compact", {}))
    assert(job.phase === "done", `the test route plans: ${job.phase}`)
    f.layout = job.layout
    const parts = { modules: [], routes: [routeId("route:b144")], poles: [] }
    const stamped = stampParts(s, faction.force, job.layout, parts, true)
    assert(stamped.failed.length === 0, stamped.failed.join("; "))
    let belt
    for (const e of partEntities(job.layout, parts)) if (belt === undefined && e.name === "transport-belt") belt = e
    assert(belt !== undefined, "a route belt")
    const clash = { name: "underground-belt", x: belt!.x, y: belt!.y, dir: belt!.dir, ioType: "input" as const, owner: "b144-dst" } // B646: a line's own pieces are read from the plan and cannot clash
    // B512 (ch10fix seed 6666666): a growth given up here is marked by its node's role, as every reader looks it up.
    addNode(f.graph, { id: moduleId("b144-dst"), role: "b512-row", kind: "module", item: "iron-plate", capacity: { inputs: [], outputs: [] }, planned: { inputs: [], outputs: [] }, powerW: 0, lifecycle: "building", status: "ok", createdTick: game.tick })
    const grow: FactoryGoal = { id: goalId("g145"), kind: "grow", status: "building", nodes: [], edges: [], techs: [], attempts: 1, radius: 64, createdTick: game.tick, placed: 0, rounds: 0, growth: { node: "b144-dst", units: 1 }, growBuild: { phase: "clear", clearJobs: [], add: [belt!, clash], ghosts: [], placeJobs: [] } }
    f.goals = [grow]
    async(300)
    on_tick(() => {
      if (grow.status !== "failed") return
      assert(CS.value(f.constraints, "growFails", "b512-row") === ST.GROW_MAX_FAILS, "the row is not grown again")
      assert(CS.value(f.constraints, "growFails", "b144-dst") === undefined, "nothing is stored under the node's id")
      done()
      return false
    })
  })
})
