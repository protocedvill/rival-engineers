import { LuaEntity, LuaForce, LuaTechnologyPrototype } from "factorio:runtime"
import { CatalogEntry, catalogModule, generatedModule, V1_CATALOG } from "../modules/library"
import { prototypeFacts } from "../modules/prototype-facts"
import { expandModule } from "../modules/build"
import { ModuleDef } from "../modules/types"
import { portOutsideTile } from "../modules/geometry"
import { stampModule, worldPos } from "../modules/stamp"
import { wireModule } from "../modules/circuits"
import { createLab } from "./lab"
import { DesignContext, producerFor } from "../strategy/design"
import { LabOptions, LabResult, labForce, runModuleLab } from "./module-lab"

// M4 validation lab (SPEC §5.4 step 4, D33): every generator at representative parameters and every curated module is
// stamped into a lab, fed at exactly its declared input rates, and must deliver ≥ 90% of its declared output rates
// (malls: of their total plate throughput, plus product coverage) once its outputs reach a steady state. Slow modules (long craft cycles) carry "[slow]" in their test name, so a quick run can
// filter them out: npm test -- "validation fast".

const PASS_RATIO = 0.9
const SPEED = 100
/** Coal primed into each burner machine (`LabOptions.primeFuel`): the lab's own refuel amount (upkeep). */
const PRIME_FUEL = 5
/** The validation that starts its burners from empty (the rest are primed). */
const COLD_START = "smelter iron 12"

/** Writes the module as a tools/render dump: script-output/modules/<id>.json (ports drawn as small grey squares). */
function writeDump(def: ModuleDef): void {
  const entities: Record<string, unknown>[] = []
  for (const e of def.entities) {
    const p = prototypes.entity[e.name]
    const side = e.dir === 4 || e.dir === 12
    const tw = side ? p.tile_height : p.tile_width
    const th = side ? p.tile_width : p.tile_height
    entities.push({ name: e.name, type: p.type, x: e.x, y: e.y, direction: e.dir ?? 0, force: "player", w: tw - 0.2, h: th - 0.2, tw, th })
  }
  for (const port of def.ports) entities.push({ name: "port", type: "port", x: port.pos.x, y: port.pos.y, direction: port.dir, force: "player", w: 0.4, h: 0.4, tw: 1, th: 1 })
  const dump = { tick: 0, center: { x: def.footprint.w / 2, y: def.footprint.h / 2 }, radius: math.max(def.footprint.w, def.footprint.h) / 2 + 1, entities }
  helpers.write_file(`modules/${string.gsub(def.id, "[/+]", "_")[0]}.json`, helpers.table_to_json(dump))
}

function report(name: string, def: ModuleDef, r: LabResult): void {
  writeDump(def)
  const parts: string[] = []
  for (const [item, d] of pairs(r.declared)) parts.push(`${item} ${string.format("%.4f", r.measured[item] ?? 0)}/${string.format("%.4f", d)} (${string.format("%.1f", 100 * (r.ratio[item] ?? 0))}%)`)
  let worst = 1
  for (const [, ratio] of pairs(r.ratio)) worst = math.min(worst, ratio)
  if (worst < PASS_RATIO) for (const m of r.machines) log(`[module-lab-debug] ${name} ${m}`)
  const windows = r.windowRatios.map((w) => string.format("%.2f", w)).join(",")
  log(`[module-lab] ${name} | ${def.id} | ${parts.join(" ; ")} | warm-up ${string.format("%.1f", r.warmupTicks / 3600)} min, ${r.steady ? "steady" : "NOT steady"} [${windows}]${r.problems.length > 0 ? " | problems: " + r.problems.join(", ") : ""}`)
}

/** Plates (input-port items) per item, through the recipes made inside the module. */
function rawCost(def: ModuleDef, item: string, depth = 0): number {
  for (const p of def.ports) if (p.kind === "belt-in" && p.item === item) return 1
  const recipe = prototypeFacts.recipe(prototypeFacts.recipeForItem(item) ?? item)
  if (recipe === undefined || depth > 8) return 1
  let cost = 0
  for (const ing of recipe.ingredients) cost += ing.amount * rawCost(def, ing.name, depth + 1)
  return cost / (recipe.products[0]?.amount ?? 1)
}

function hasChests(def: ModuleDef): boolean {
  for (const p of def.ports) if (p.kind === "chest-out") return true
  return false
}

function check(name: string, def: ModuleDef, r: LabResult): void {
  report(name, def, r)
  assert(r.problems.length === 0, `${def.id}: ${r.problems.join(", ")}`)
  if (hasChests(def)) {
    // A mall's products share its intermediates, and which assembler gets them depends on belt order, so the
    // per-product split varies; its capacity is the plate throughput of all products together.
    let declared = 0
    let measured = 0
    for (const [item, d] of pairs(r.declared)) {
      const w = rawCost(def, item)
      declared += d * w
      measured += (r.measured[item] ?? 0) * w
    }
    log(`[module-lab] ${name} | aggregate (plates/s in products) ${string.format("%.3f/%.3f (%.1f%%)", measured, declared, (100 * measured) / declared)}`)
    assert(measured >= PASS_RATIO * declared, `${def.id}: products worth ${measured} plates/s, declared ${declared}`)
    return
  }
  let any = false
  for (const [item, ratio] of pairs(r.ratio)) {
    any = true
    assert(ratio >= PASS_RATIO, `${def.id}: ${item} at ${string.format("%.1f", 100 * ratio)}% of declared ${string.format("%.4f", r.declared[item])}/s (measured ${string.format("%.4f", r.measured[item] ?? 0)}/s)`)
  }
  assert(any, `${def.id} declares no outputs`)
}

/** The technology researched with exactly `packs` with the most units (a lab run never finishes it). */
function researchTarget(packs: string[] = ["automation-science-pack", "logistic-science-pack"]): LuaTechnologyPrototype {
  let best: LuaTechnologyPrototype | undefined
  const names: string[] = []
  for (const [n] of pairs(prototypes.technology)) names.push(n as string)
  names.sort()
  for (const n of names) {
    const t = prototypes.technology[n]
    const ing = t.research_unit_ingredients
    if (ing.length !== packs.length || t.research_unit_count_formula !== undefined) continue
    const set: Record<string, boolean> = {}
    for (const i of ing) set[i.name] = true
    if (packs.some((pk) => !set[pk])) continue
    if (best === undefined || t.research_unit_count > best.research_unit_count) best = t
  }
  return best!
}

function researchPrerequisites(force: LuaForce, tech: string): void {
  for (const [name] of pairs(prototypes.technology[tech].prerequisites)) {
    if (!force.technologies[name as string].researched) {
      researchPrerequisites(force, name as string)
      force.technologies[name as string].researched = true
    }
  }
}

function timing(slow: boolean): LabOptions {
  // Minimum warm-up, then steady-state detection (D33): 3 windows agreeing within 3%, capped. Measurement: ≥ 20
  // cycles of the slowest machine.
  return slow
    ? { warmupTicks: 60 * 90, maxWarmupTicks: 60 * 60 * 60, steadyWindowTicks: 60 * 60, measureTicks: 60 * 300 }
    : { warmupTicks: 60 * 45, maxWarmupTicks: 60 * 60 * 15, steadyWindowTicks: 60 * 30, measureTicks: 60 * 120 }
}

function labTest(entry: CatalogEntry): void {
  const tag = entry.slow ? "validation slow" : "validation fast"
  test(`${tag}: ${entry.name}`, () => {
    let def = catalogModule(entry)
    let setupForce: ((this: void, force: LuaForce) => void) | undefined
    if (entry.generator === "lab-array") {
      // Declare the lab array for the technology it will research.
      const packs = ((entry.params?.packs as string[] | undefined) ?? []).length > 0 ? (entry.params!.packs as string[]) : undefined
      const tech = researchTarget(packs)
      def = generatedModule("lab-array", { ...(entry.params ?? {}), unitTime: tech.research_unit_energy / 60 })
      setupForce = (force) => {
        researchPrerequisites(force, tech.name)
        force.cancel_current_research()
        force.add_research(tech.name)
      }
    }
    let steadyWeights: Record<string, number> | undefined
    if (hasChests(def)) {
      steadyWeights = {}
      for (const r of def.rates.outputs) steadyWeights[r.item] = rawCost(def, r.item)
    }
    const opts: LabOptions = { ...timing(entry.slow === true), setupForce, steadyWeights, primeFuel: entry.name === COLD_START ? undefined : PRIME_FUEL, measureSteady: true }
    // A mall's products are lumpy (an assembler is worth ~22 plates): measure its plate value over 15 minutes.
    if (steadyWeights !== undefined) {
      opts.measureTicks = 60 * 60 * 15
      opts.measureSteady = false
    }
    runModuleLab(def, opts, (r) => check(entry.name, def, r))
  })
}

test("B334: a buffer sink takes the item off its belt into its buffer chest", () => {
  const lab = createLab(20)
  const def = generatedModule("buffer-sink", { item: "plastic-bar", buffer: "iron-chest" })
  const origin = { x: lab.origin.x - 1, y: lab.origin.y - 1 }
  // Stamped buffers are barred by default (D33 validation); the factory's are open (D42).
  const placed = stampModule(lab.surface, labForce(), def, origin, { bufferSlots: 4 })
  let belt: LuaEntity | undefined
  let chest: LuaEntity | undefined
  for (let i = 0; i < def.entities.length; i++) {
    const e = placed[i]
    assert(e !== undefined && e.valid, `${def.entities[i].name} placed`)
    if (e!.type === "transport-belt") belt = e
    if (def.entities[i].buffer === true) chest = e
  }
  assert(belt !== undefined && chest !== undefined, "a belt and a buffer chest")
  const pp = def.ports.filter((p) => p.kind === "power")[0].pos
  lab.surface.create_entity({ name: "small-electric-pole", position: { x: origin.x + pp.x + 2, y: origin.y + pp.y }, force: labForce() })
  const eei = lab.surface.create_entity({ name: "electric-energy-interface", position: { x: origin.x + pp.x + 3.5, y: origin.y + pp.y + 0.5 }, force: labForce() })!
  eei.power_production = 1e7
  eei.electric_buffer_size = 1e7
  for (const line of [1, 2]) for (const pos of [0.1, 0.4]) belt!.get_transport_line(line).insert_at(pos, { name: "plastic-bar", count: 1 })
  after_ticks(600, () => {
    const n = chest!.get_item_count("plastic-bar")
    const ins = lab.surface.find_entities_filtered({ type: "inserter", area: [[origin.x, origin.y], [origin.x + 2, origin.y + 3]] })[0]
    let st = "none"
    if (ins !== undefined) for (const [k, v] of pairs(defines.entity_status)) if (v === ins.status) st = k as string
    const onBelt = belt!.get_transport_line(1).get_item_count() + belt!.get_transport_line(2).get_item_count()
    assert(n === 4, `the buffer chest holds the 4 plastic bars put on the belt: ${n} (inserter ${ins?.name} ${st} dir ${ins?.direction}, ${onBelt} on the belt)`)
  })
})

test("B336: a surplus burner's boilers take their fuel first and the rest goes into the overflow chest", () => {
  const lab = createLab(30)
  // Inland (water by pipe) so no shore is needed: the boilers take fuel without water.
  const def = generatedModule("steam-block", { boilers: 2, fuel: "solid-fuel", overflow: "iron-chest", water: "pipe" })
  const origin = { x: lab.origin.x - 5, y: lab.origin.y - 8 }
  const placed = stampModule(lab.surface, labForce(), def, origin)
  const belts: LuaEntity[] = []
  const boilers: LuaEntity[] = []
  let chest: LuaEntity | undefined
  for (let i = 0; i < def.entities.length; i++) {
    const e = placed[i]
    assert(e !== undefined && e.valid, `${def.entities[i].name} placed`)
    if (e!.type === "transport-belt") belts.push(e!)
    if (e!.type === "boiler") boilers.push(e!)
    if (e!.name === "iron-chest") chest = e
  }
  assert(chest !== undefined && boilers.length === 2, "two boilers and an overflow chest")
  let put = 0
  for (const b of belts) for (const line of [1, 2]) for (const pos of [0.1, 0.6]) if (b.get_transport_line(line).insert_at(pos, { name: "solid-fuel", count: 1 })) put++
  after_ticks(1800, () => {
    const kept = chest!.get_item_count("solid-fuel")
    let fed = 0
    for (const b of boilers) if (b.get_fuel_inventory()!.get_item_count("solid-fuel") > 0) fed++
    let onBelt = 0
    for (const b of belts) onBelt += b.get_transport_line(1).get_item_count() + b.get_transport_line(2).get_item_count()
    assert(fed === 2, `both boilers took fuel (${fed}; ${put} put on the belt, ${kept} in the chest, ${onBelt} on the belt)`)
    assert(kept > 0 && kept >= put - 20, `the rest went into the chest: ${kept} of ${put} (${onBelt} still on the belt)`)
  })
})

test("B185: a solar field's panels and accumulators are all on its power port's network and carry a load at noon", () => {
  const lab = createLab(40)
  const def = generatedModule("solar-field", { units: 2 })
  const origin = { x: lab.origin.x - 20, y: lab.origin.y - 10 }
  const placed = stampModule(lab.surface, labForce(), def, origin)
  const port = def.ports.find((p) => p.kind === "power")!
  const portPole = lab.surface.find_entities_filtered({ type: "electric-pole", position: worldPos(origin, port.pos) })[0]
  assert(portPole !== undefined, "a pole on the power port")
  let panels = 0
  for (let i = 0; i < def.entities.length; i++) {
    const e = placed[i]
    assert(e !== undefined && e.valid, `${def.entities[i].name} placed`)
    if (e!.type !== "solar-panel" && e!.type !== "accumulator") continue
    if (e!.type === "solar-panel") panels++
    assert(e!.electric_network_id === portPole.electric_network_id, `${e!.name} at ${e!.position.x},${e!.position.y} is on the port's network`)
  }
  assert(panels === 12, `12 panels: ${panels}`)
  // Bench seed 3333: a pole in the walkway sealed a pocket the crew walked into. A character fits on every walkway tile.
  for (let u = 0; u < 2; u++) {
    for (let y = 0; y < def.footprint.h; y++) {
      const pos = { x: origin.x + 6 * u + 3.5, y: origin.y + y + 0.5 }
      assert(lab.surface.can_place_entity({ name: "character", position: pos, force: labForce() }), `the walkway at unit ${u} row ${y} is free`)
    }
  }
  // Noon with no load: everything the panels make charges the accumulators (they take up to 300 kW each, more than the
  // panels give), so their stored energy grows at the panels' peak.
  const surface = lab.surface
  const wasFrozen = surface.freeze_daytime
  const wasTime = surface.daytime
  surface.daytime = 0
  surface.freeze_daytime = true
  const peakPerTick = (prototypeFacts.entity("solar-panel")?.productionPerTick ?? 0) * panels
  const stored = (): number => {
    let j = 0
    for (let i = 0; i < def.entities.length; i++) if (placed[i]!.type === "accumulator") j += placed[i]!.energy
    return j
  }
  const before = stored()
  after_ticks(120, () => {
    const gained = stored() - before
    surface.daytime = wasTime
    surface.freeze_daytime = wasFrozen
    assert(gained >= 0.9 * 120 * peakPerTick, `the accumulators charge at the panels' peak at noon: ${gained} J in 120 ticks, peak ${peakPerTick} J/tick`)
  })
})

for (const headFed of [1, 0]) {
  test(`B436: a ${headFed === 1 ? "head-fed" : "tail-fed"} smelter column's two furnace rows load both lanes of its output belt`, () => {
    // Soak pr18 seed 1376111: the head-fed copper smelter (12.5/s) gave exactly 7.5/s for 3 hours, one yellow lane, half its
    // furnaces full: both rows' plates lay on the collector's left lane. Burner inserters: the lab needs no power.
    const lab = createLab(24)
    const def = generatedModule("smelter-column", { recipe: "copper-plate", furnaces: 8, inserter: "burner-inserter", headFed })
    const origin = { x: lab.origin.x - 6, y: lab.origin.y - 10 }
    const placed = stampModule(lab.surface, labForce(), def, origin)
    for (let i = 0; i < def.entities.length; i++) {
      const e = placed[i]
      assert(e !== undefined && e.valid, `${def.entities[i].name} placed`)
      if (e!.type === "inserter") e!.get_fuel_inventory()!.insert({ name: "coal", count: 5 })
      else if (e!.type === "furnace") e!.get_output_inventory()!.insert({ name: "copper-plate", count: 100 })
    }
    const out = def.ports.find((q) => q.id === "out")!
    const belt = lab.surface.find_entities_filtered({ type: "transport-belt", position: worldPos(origin, out.pos) })[0]
    after_ticks(1800, () => {
      const left = belt.get_transport_line(1).get_item_count("copper-plate")
      const right = belt.get_transport_line(2).get_item_count("copper-plate")
      assert(left > 0 && right > 0, `plates on the output belt: ${left} on the left lane, ${right} on the right`)
    })
  })
}

test("B554: steel and electric engines that fill both lanes of their belts leave the robot cell's circuits and batteries a lane", () => {
  // Soak c8randb seed 5581724: steel came on both lanes, straight onto the belt it shares with the circuits; no frame
  // machine ever got a circuit, and the crew hand-crafted every robot.
  const lab = createLab(24)
  const def = generatedModule("robot-cell", { count: 2, machine: "assembling-machine-1" })
  const origin = { x: lab.origin.x - 6, y: lab.origin.y - 10 }
  stampModule(lab.surface, labForce(), def, origin)
  const at = (x: number, y: number) => lab.surface.find_entities_filtered({ type: "transport-belt", position: worldPos(origin, { x, y }) })[0]
  const feed = (id: string) => {
    const port = def.ports.find((q) => q.id === id)!
    const b = at(port.pos.x, port.pos.y)
    for (const li of [1, 2]) b.get_transport_line(li).insert_at_back({ name: port.item!, count: 1 })
  }
  on_tick((t) => {
    if (t > 1500) return false
    feed("in-steel-plate")
    feed("in-electric-engine-unit")
    if (t > 600) {
      feed("in-electronic-circuit-frame")
      feed("in-battery")
    }
  })
  after_ticks(1500, () => {
    // The frame machines' inserters take from rows 16 and 17: every tile there has both items, one on each lane.
    for (const [y, x0, x1, a, b] of [[16.5, 3.5, 8.5, "steel-plate", "electronic-circuit"], [17.5, 2.5, 7.5, "electric-engine-unit", "battery"]] as [number, number, number, string, string][]) {
      for (let x = x0; x <= x1; x++) {
        const lanes = [1, 2].map((li) => at(x, y).get_transport_line(li).get_contents().map((c) => c.name).join("+")).sort()
        assert(lanes.join(" | ") === [a, b].sort().join(" | "), `belt ${x},${y}: ${lanes.join(" | ")}`)
      }
    }
  })
})

test("M7d.5: the game's facts find a fluid's recipe, so the design makes sulfuric acid in a chemistry row", () => {
  // Soak m7d5-robots6: recipeForItem searched products by item only, so the design had "no module makes sulfuric-acid",
  // the battery plant stood without acid, and no robot was ever made. T1 facts hid it (they look recipes up by name).
  assert(prototypeFacts.recipeForItem("sulfuric-acid") === "sulfuric-acid", `acid: ${prototypeFacts.recipeForItem("sulfuric-acid")}`)
  assert(prototypeFacts.recipeForItem("lubricant") === "lubricant", `lubricant: ${prototypeFacts.recipeForItem("lubricant")}`)
  assert(prototypeFacts.recipeForItem("petroleum-gas") === undefined, "petroleum comes from the oil complex, not a recipe of its own")
  assert(prototypeFacts.recipeForItem("battery") === "battery", "an item still finds its recipe")
  const ctx = { facts: prototypeFacts, enabled: { "advanced-oil-processing": true }, assembler: "assembling-machine-2", assemblers: ["assembling-machine-2"], furnace: "stone-furnace", rowInputs: 4, resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"] } as unknown as DesignContext
  assert(producerFor(ctx, "sulfuric-acid") === "chem-row", `acid: ${producerFor(ctx, "sulfuric-acid")}`)
  assert(producerFor(ctx, "battery") === "chem-row", `battery: ${producerFor(ctx, "battery")}`)
})

describe("module validation lab", () => {
  let speed = 1
  before_all(() => {
    speed = game.speed
    game.speed = SPEED
  })
  after_all(() => {
    game.speed = speed
  })
  for (const entry of V1_CATALOG) labTest(entry)
  // B344: the catalog builds head-fed modules (the default); their tail-fed twins, for comparison. Run with:
  // npm test -- --no-build "tail%-fed"
  labTest({ name: "tail-fed gear 4", generator: "assembler-row", params: { recipe: "iron-gear-wheel", count: 4, headFed: 0 } })
  labTest({ name: "tail-fed engine 2", generator: "assembler-row", params: { recipe: "engine-unit", count: 2, machine: "assembling-machine-2", headFed: 0 }, slow: true })
  labTest({ name: "tail-fed flying-robot-frame 4", generator: "assembler-row", params: { recipe: "flying-robot-frame", count: 4, machine: "assembling-machine-2", headFed: 0 }, slow: true })
  labTest({ name: "tail-fed circuit-block advanced 1", generator: "circuit-block", params: { units: 1, recipe: "advanced-circuit", machine: "assembling-machine-2", headFed: 0 } })
  labTest({ name: "tail-fed lab-array 4 blue", generator: "lab-array", params: { labs: 4, packs: ["automation-science-pack", "logistic-science-pack", "chemical-science-pack"], headFed: 0 }, slow: true })

  test("validation slow: the mall makes every product (chests capped, 20 game-min)", () => {
    const def = catalogModule({ name: "mall", curated: "mall-polse" })
    runModuleLab(def, { warmupTicks: 0, measureTicks: 60 * 60 * 20, chestBar: 1 }, (r) => {
      report("mall coverage (chests capped at 1 slot, 20 min)", def, r)
      assert(r.problems.length === 0, r.problems.join(", "))
      const missing: string[] = []
      for (const p of def.ports) if (p.kind === "chest-out" && (r.measured[p.item!] ?? 0) <= 0) missing.push(p.item!)
      assert(missing.length === 0, `never made: ${missing.join(", ")}`)
    })
  })
})

// M7d (D81): the oil complex runs in the engine. Crude and water come from infinity pipes (only the outputs are judged);
// each fluid output goes through a pump into a pipe that is drained and counted every tick (a pump starts its own fluid
// segment, so draining that pipe does not empty the module's manifold). Passes at ≥ 90% of the declared rates.
function oilComplexLab(refineries: number, lubePlants: number): void {
  test(`validation slow: oil complex, ${refineries} refineries + ${lubePlants} lubricant plants delivers its declared fluids`, () => {
    async(60 * 60 * 6)
    const def = generatedModule("oil-complex", { refineries, lubePlants })
    writeDump(def)
    const radius = math.ceil(math.max(def.footprint.w, def.footprint.h) / 2) + 12
    const lab = createLab(radius)
    const surface = lab.surface
    const force = labForce()
    const ox = math.floor(lab.origin.x - def.footprint.w / 2)
    const oy = math.floor(lab.origin.y - def.footprint.h / 2)
    const origin = { x: ox, y: oy }
    const placed = stampModule(surface, force, def, origin)
    const missing: string[] = []
    for (let i = 0; i < def.entities.length; i++) if (placed[i] === undefined) missing.push(`${def.entities[i].name}@${def.entities[i].x},${def.entities[i].y}`)
    assert(missing.length === 0, `not placed: ${missing.join(" ")}`)
    const energy = (x: number, y: number): void => {
      const e = surface.create_entity({ name: "electric-energy-interface", position: { x, y }, force })!
      e.electric_buffer_size = 1e8
      e.power_production = 1e7
    }
    // Inputs.
    for (const port of def.ports) {
      if (port.kind !== "pipe-in") continue
      const src = surface.create_entity({ name: "infinity-pipe", position: worldPos(origin, portOutsideTile(port)), force })
      assert(src !== undefined, `no room for the ${port.item} source`)
      src!.set_infinity_pipe_filter({ name: port.item!, percentage: 1, mode: "at-least" })
    }
    // Outputs: pump, drained pipe. The east-side pumps share a pole and an energy interface.
    const drains: { item: string; pipe: LuaEntity }[] = []
    for (const port of def.ports) {
      if (port.kind !== "pipe-out") continue
      assert(port.dir === 4, `${port.id} faces east`)
      const px = ox + math.floor(port.pos.x)
      const py = oy + math.floor(port.pos.y)
      assert(surface.create_entity({ name: "pump", position: { x: px + 2, y: py + 0.5 }, direction: defines.direction.east, force }) !== undefined, `pump for ${port.item}`)
      drains.push({ item: port.item!, pipe: surface.create_entity({ name: "pipe", position: { x: px + 3.5, y: py + 0.5 }, force })! })
    }
    const east = ox + def.footprint.w
    surface.create_entity({ name: "small-electric-pole", position: { x: east + 0.5, y: oy + 12.5 }, force })
    energy(east + 3, oy + 13)
    // Module power: a pole west of the power port, its own energy interface.
    const power = def.ports.find((p) => p.kind === "power")!
    surface.create_entity({ name: "small-electric-pole", position: { x: ox - 1.5, y: oy + power.pos.y }, force })
    energy(ox - 4, oy + math.floor(power.pos.y) + 1)
    const warmup = 60 * 60 * 2
    const measure = 60 * 60 * 2
    const start = game.tick
    const got: Record<string, number> = {}
    on_tick(() => {
      const t = game.tick - start
      for (const d of drains) {
        if (t > warmup) got[d.item] = (got[d.item] ?? 0) + (d.pipe.get_fluid_contents()[d.item] ?? 0)
        d.pipe.clear_fluid_inside()
      }
      if (t < warmup + measure) return true
      const parts: string[] = []
      const short: string[] = []
      for (const r of def.rates.outputs) {
        if (r.kind !== "fluid") continue
        const rate = (got[r.item] ?? 0) / (measure / 60)
        parts.push(`${r.item} ${string.format("%.2f", rate)}/${string.format("%.2f", r.perSecond)}`)
        if (rate < PASS_RATIO * r.perSecond) short.push(r.item)
      }
      const machines: string[] = []
      for (const e of placed) if (e !== undefined && e.valid && (e.type === "assembling-machine" || e.type === "furnace")) machines.push(`${e.get_recipe()[0]?.name ?? "?"}@${e.position.x - ox},${e.position.y - oy}:${e.status}:${e.products_finished}`)
      // B295: each input port's own pipe holds only its declared fluid (a manifold that joins two inputs mixes them;
      // the crew's placement check then refuses the pieces a route adds next to it).
      const mixed: string[] = []
      for (const port of def.ports) {
        if (port.kind !== "pipe-in") continue
        for (const e of surface.find_entities_filtered({ position: worldPos(origin, port.pos), type: ["pipe", "pipe-to-ground"] })) {
          for (const [name] of pairs(e.get_fluid_contents())) if (name !== port.item) mixed.push(`${port.id} holds ${name}`)
        }
      }
      log(`[m7d] oil complex ${def.id}: ${parts.join(", ")}${mixed.length > 0 ? `; ${mixed.join(", ")}` : ""}`)
      assert(mixed.length === 0, `mixed inputs: ${mixed.join(", ")}`)
      if (short.length > 0) log(`[m7d] oil complex machines: ${machines.join(" ")}`)
      assert(short.length === 0, `short of ${short.join(", ")}: ${parts.join(", ")}; ${machines.join(" ")}`)
      done()
      return false
    })
  })
}

/**
 * P143: the oil plant runs in the engine and makes its declared fluids, also when it is grown by `more` blocks while it runs
 * (`expandModule`: only new pieces are placed). Inputs from infinity pipes, outputs pumped into drained pipes, as above.
 */
function oilPlantLab(units: number, more: number): void {
  test(`validation slow: oil plant, ${units} blocks${more > 0 ? ` grown by ${more} while running` : ""} delivers its declared fluids`, () => {
    async(60 * 60 * 8)
    const base = generatedModule("oil-plant", { units })
    const def = more > 0 ? expandModule(base, more, prototypeFacts) : base
    writeDump(def)
    const lab = createLab(math.ceil(math.max(def.footprint.w, def.footprint.h) / 2) + 12)
    const surface = lab.surface
    const force = labForce()
    const ox = math.floor(lab.origin.x - def.footprint.w / 2)
    const oy = math.floor(lab.origin.y - def.footprint.h / 2)
    const origin = { x: ox, y: oy }
    const stamp = (list: ModuleDef["entities"]): void => {
      const placed = stampModule(surface, force, { ...def, entities: list }, origin)
      for (let i = 0; i < list.length; i++) assert(placed[i] !== undefined, `not placed: ${list[i].name}@${list[i].x},${list[i].y}`)
    }
    stamp(base.entities)
    const drains: { item: string; pipe: LuaEntity }[] = []
    for (const port of def.ports) {
      if (port.kind === "pipe-in") {
        const src = surface.create_entity({ name: "infinity-pipe", position: worldPos(origin, portOutsideTile(port)), force })
        assert(src !== undefined, `no room for the ${port.item} source`)
        src!.set_infinity_pipe_filter({ name: port.item!, percentage: 1, mode: "at-least" })
      } else if (port.kind === "pipe-out") {
        assert(port.dir === 12, `${port.id} faces west`)
        const y = oy + math.floor(port.pos.y) + 0.5
        assert(surface.create_entity({ name: "pump", position: { x: ox - 1, y }, direction: defines.direction.west, force }) !== undefined, `pump for ${port.item}`)
        drains.push({ item: port.item!, pipe: surface.create_entity({ name: "pipe", position: { x: ox - 2.5, y }, force })! })
      }
    }
    // One pole west of the power port reaches it and both pumps.
    const power = def.ports.find((p) => p.kind === "power")!
    surface.create_entity({ name: "small-electric-pole", position: { x: ox - 0.5, y: oy + power.pos.y }, force })
    const e = surface.create_entity({ name: "electric-energy-interface", position: { x: ox - 2, y: oy + power.pos.y + 0.5 }, force })!
    e.electric_buffer_size = 1e8
    e.power_production = 1e7
    const growAt = more > 0 ? 60 * 60 : 0
    const from = growAt + 60 * 60 * 2
    const measure = 60 * 60 * 2
    const start = game.tick
    const got: Record<string, number> = {}
    on_tick(() => {
      const t = game.tick - start
      if (more > 0 && t === growAt) {
        const had: Record<string, boolean> = {}
        for (const b of base.entities) had[`${b.name}@${b.x},${b.y}`] = true
        stamp(def.entities.filter((b) => had[`${b.name}@${b.x},${b.y}`] !== true))
      }
      for (const d of drains) {
        if (t > from) got[d.item] = (got[d.item] ?? 0) + (d.pipe.get_fluid_contents()[d.item] ?? 0)
        d.pipe.clear_fluid_inside()
      }
      if (t < from + measure) return true
      const parts: string[] = []
      const short: string[] = []
      for (const r of def.rates.outputs) {
        const rate = (got[r.item] ?? 0) / (measure / 60)
        parts.push(`${r.item} ${string.format("%.2f", rate)}/${string.format("%.2f", r.perSecond)}`)
        if (rate < PASS_RATIO * r.perSecond) short.push(r.item)
      }
      log(`[P143] oil plant ${def.id}: ${parts.join(", ")}`)
      assert(short.length === 0, `short of ${short.join(", ")}: ${parts.join(", ")}`)
      done()
      return false
    })
  })
}

/** P143, a measurement: one-block plants side by side, by how the cracking pumps are controlled and what is drawn. */
test("oil control comparison", () => {
  async(60 * 60 * 45)
  const base = generatedModule("oil-plant", { units: 1 })
  const controls: [string, (this: void, e: ModuleDef["entities"][0]) => ModuleDef["entities"][0]][] = [
    ["none", (e) => { const o = { ...e }; o.runsWhen = undefined; return o }],
    ["80%", (e) => e],
    ["80%+lube first", (e) => (e.runsWhen?.less === "light-oil" ? { ...e, runsWhen: { less: "light-oil", than: "lubricant" } } : e)],
  ]
  // Petroleum and lubricant drawn a second at most.
  const draws: [number, number][] = [[1000, 1000], [1000, 3.33], [18, 3.33], [5, 8], [1000, 0]]
  const lab = createLab(110)
  const surface = lab.surface
  const force = labForce()
  const rows: { name: string; drains: { item: string; most: number; pipe: LuaEntity; got: number }[]; refineries: LuaEntity[]; run: number; tanks: LuaEntity[] }[] = []
  for (let c = 0; c < controls.length; c++) {
    for (let k = 0; k < draws.length; k++) {
      const def = { ...base, entities: base.entities.map((e) => controls[c][1](e)) }
      const ox = math.floor(lab.origin.x) - 95 + c * 40
      const oy = math.floor(lab.origin.y) - 95 + k * 36
      const origin = { x: ox, y: oy }
      const placed = stampModule(surface, force, def, origin)
      const all: LuaEntity[] = []
      for (let i = 0; i < def.entities.length; i++) {
        assert(placed[i] !== undefined, `not placed: ${def.entities[i].name}@${def.entities[i].x},${def.entities[i].y}`)
        all.push(placed[i]!)
      }
      const first = wireModule(surface, force, def, origin)
      const again = wireModule(surface, force, def, origin)
      if (k === 0) log(`[P143] ${controls[c][0]}: ${first} wires and conditions set, then ${again}`)
      const drains: { item: string; most: number; pipe: LuaEntity; got: number }[] = []
      for (const port of def.ports) {
        if (port.kind === "pipe-in") surface.create_entity({ name: "infinity-pipe", position: worldPos(origin, portOutsideTile(port)), force })!.set_infinity_pipe_filter({ name: port.item!, percentage: 1, mode: "at-least" })
        if (port.kind !== "pipe-out") continue
        const y = oy + math.floor(port.pos.y) + 0.5
        surface.create_entity({ name: "pump", position: { x: ox - 1, y }, direction: defines.direction.west, force })
        drains.push({ item: port.item!, most: draws[k][port.item === "lubricant" ? 1 : 0] / 60, pipe: surface.create_entity({ name: "pipe", position: { x: ox - 2.5, y }, force })!, got: 0 })
      }
      const power = def.ports.find((p) => p.kind === "power")!
      surface.create_entity({ name: "small-electric-pole", position: { x: ox - 0.5, y: oy + power.pos.y }, force })
      const e = surface.create_entity({ name: "electric-energy-interface", position: { x: ox - 2, y: oy + power.pos.y + 0.5 }, force })!
      e.electric_buffer_size = 1e8
      e.power_production = 1e7
      rows.push({ name: `${controls[c][0]} | draw ${draws[k][0]}/${draws[k][1]}`, drains, refineries: all.filter((x) => x.name === "oil-refinery"), run: 0, tanks: all.filter((x) => x.type === "storage-tank") })
    }
  }
  const start = game.tick
  const from = 60 * 60 * 25
  const end = 60 * 60 * 40
  on_tick(() => {
    const t = game.tick - start
    for (const r of rows) {
      for (const d of r.drains) {
        if (d.most <= 0) continue
        const n = d.pipe.remove_fluid({ name: d.item, amount: d.most })
        if (t > from) d.got += n
      }
      if (t > from && t % 60 === 0) for (const x of r.refineries) if (x.status === defines.entity_status.working) r.run++
    }
    if (t < end) return true
    for (const r of rows) {
      const parts = r.drains.map((d) => `${d.item} ${string.format("%.2f", d.got / ((end - from) / 60))}`)
      const tanks = r.tanks.map((x) => { for (const [n, a] of pairs(x.get_fluid_contents())) return `${n as string} ${math.floor((a as number) / 250)}%`; return "empty" })
      log(`[P143] ${r.name}: ${parts.join(", ")}; refineries ${math.floor((100 * r.run) / (2 * ((end - from) / 60)))}%; tanks ${tanks.join(", ")}`)
    }
    done()
    return false
  })
})

describe("oil complex validation", () => {
  oilPlantLab(2, 0)
  oilPlantLab(1, 1)
  oilPlantLab(6, 0)
  oilComplexLab(2, 1)
  oilComplexLab(4, 0)
  oilComplexLab(1, 0)
})
