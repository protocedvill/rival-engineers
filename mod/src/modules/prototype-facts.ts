// ProtoFacts read from the game's prototypes (SPEC §5.5: no hardcoded vanilla data). Prototypes are fixed for a
// session, so the lookups are memoised in module-level tables; nothing here is game state (§5.6).

import { LuaEntityPrototype } from "factorio:runtime"
import { EntityFacts, ProtoFacts, RecipeFacts } from "./facts"
import { cache as registerCache } from "../cache-registry"

function vec(v: unknown): { x: number; y: number } | undefined {
  if (v === undefined || v === null) return undefined
  const t = v as Record<string | number, number>
  // Prototype vectors read back as arrays ({0, -1}) or as {x, y}.
  const x = t.x ?? t[1]
  const y = t.y ?? t[2]
  if (x === undefined || y === undefined) return undefined
  return { x, y }
}

function tryCall<T>(f: () => T): T | undefined {
  const [ok, v] = pcall(f)
  return ok ? v : undefined
}

const entityCache: Record<string, EntityFacts | false> = registerCache("prototype-facts.entityCache", {})
const recipeCache: Record<string, RecipeFacts | false> = registerCache("prototype-facts.recipeCache", {})
let unlocks: Record<string, string> | undefined
const recipeForItemCache: Record<string, string | false> = {}
// Perf: the design asks these per node and per edge every redesign; each was a prototype API read. `false` stands for
// undefined (prototypes are fixed for the session, so a memo returns what the read would).
const resourceProductCache: Record<string, string | false> = {}
const miningTimeCache: Record<string, number | false> = {}
const fuelValueCache: Record<string, number> = {}
const unlockedByCache: Record<string, string | false> = {}
const isFluidCache: Record<string, boolean> = {}
const itemToPlaceCache: Record<string, string | false> = {}

function entityFacts(p: LuaEntityPrototype): EntityFacts {
  const f: EntityFacts = {
    name: p.name,
    type: p.type,
    tileW: p.tile_width,
    tileH: p.tile_height,
    electric: p.electric_energy_source_prototype !== undefined,
    burner: p.burner_prototype !== undefined,
    nextUpgrade: p.next_upgrade?.name,
  }
  // B258: a collision box past the tile footprint blocks the neighbouring tile for the player's build check.
  const cb = p.collision_box
  if (cb.left_top.x < -p.tile_width / 2 - 0.1 || cb.left_top.y < -p.tile_height / 2 - 0.1 || cb.right_bottom.x > p.tile_width / 2 + 0.1 || cb.right_bottom.y > p.tile_height / 2 + 0.1) {
    f.box = [cb.left_top.x, cb.left_top.y, cb.right_bottom.x, cb.right_bottom.y]
  }
  const t = p.type
  if (t === "assembling-machine" || t === "furnace") {
    f.craftingSpeed = p.get_crafting_speed()
    const cats: string[] = []
    if (p.crafting_categories) for (const [c] of pairs(p.crafting_categories)) cats.push(c as string)
    cats.sort()
    f.craftingCategories = cats
  }
  if (t === "mining-drill") {
    f.miningSpeed = p.mining_speed
    f.miningRadius = p.mining_drill_radius
    f.dropVector = vec(p.vector_to_place_result)
  }
  if (t === "electric-pole") {
    f.supplyDistance = p.get_supply_area_distance()
    f.wireReach = p.get_max_wire_distance()
  }
  if (t === "inserter") {
    f.rotationSpeed = p.get_inserter_rotation_speed()
    f.pickupVector = vec(p.inserter_pickup_position)
    f.dropVectorIns = vec(p.inserter_drop_position)
  }
  if (t === "lab") f.researchSpeed = p.get_researching_speed()
  if (t === "transport-belt" || t === "underground-belt" || t === "splitter") f.beltSpeed = p.belt_speed
  if (t === "underground-belt") f.maxUnderground = p.max_underground_distance
  if (t === "generator") {
    f.maxPowerPerTick = tryCall(() => p.get_max_power_output())
    f.fluidPerTick = tryCall(() => p.get_fluid_usage_per_tick())
  }
  if (t === "roboport") {
    f.logisticRadius = p.logistic_radius
    f.constructionRadius = p.construction_radius
  }
  if (t === "offshore-pump") f.pumpingPerTick = tryCall(() => p.get_pumping_speed())
  if (t === "storage-tank") f.fluidCapacity = p.fluid_capacity
  if (t === "solar-panel") f.productionPerTick = tryCall(() => p.get_max_energy_production())
  if (t === "accumulator") f.bufferJ = p.electric_energy_source_prototype?.buffer_capacity
  // M7b: fluid boxes, north-facing (`positions[0]` is the north orientation's connection tile offset).
  const boxes = p.fluidbox_prototypes
  if (boxes !== undefined && boxes.length > 0) {
    f.fluidBoxes = []
    for (const b of boxes) {
      const connections: { x: number; y: number; dir: number; positions?: { x: number; y: number }[] }[] = []
      for (const c of b.pipe_connections) {
        const pos = c.positions !== undefined ? vec(c.positions[0]) : undefined
        if (pos === undefined || c.direction === undefined || c.connection_type === "linked") continue
        const positions = c.positions!.length === 4 ? c.positions!.map((q) => vec(q)!) : undefined
        connections.push({ x: pos.x, y: pos.y, dir: math.floor(c.direction / 4), positions })
      }
      f.fluidBoxes.push({ production: b.production_type as "input", connections })
    }
  }
  if (t === "pipe-to-ground") {
    for (const b of boxes ?? []) for (const c of b.pipe_connections) if (c.connection_type === "underground" && c.max_underground_distance !== undefined) f.maxPipeUnderground = c.max_underground_distance
  }
  if (t !== "generator" && t !== "offshore-pump") f.energyPerTick = tryCall(() => p.get_max_energy_usage())
  return f
}

function buildUnlocks(): Record<string, string> {
  const out: Record<string, string> = {}
  const names: string[] = []
  for (const [name] of pairs(prototypes.technology)) names.push(name as string)
  names.sort()
  for (const name of names) {
    const tech = prototypes.technology[name]
    for (const effect of tech.effects) {
      if (effect.type === "unlock-recipe" && out[effect.recipe] === undefined) out[effect.recipe] = name
    }
  }
  return out
}

export const prototypeFacts: ProtoFacts = {
  recipe(name: string): RecipeFacts | undefined {
    let c = recipeCache[name]
    if (c === undefined) {
      const r = prototypes.recipe[name]
      if (r === undefined) c = false
      else {
        // M7b: fluids too (flagged): a refinery's or chemical plant's fluids come by pipe.
        const ingredients: RecipeFacts["ingredients"] = []
        for (const i of r.ingredients) {
          if (i.type === "item") ingredients.push({ name: i.name, amount: i.amount })
          else if (i.type === "fluid") ingredients.push({ name: i.name, amount: i.amount, fluid: true, box: (i as { fluidbox_index?: number }).fluidbox_index })
        }
        const products: RecipeFacts["products"] = []
        for (const p of r.products) {
          const amount = p.amount ?? ((p.amount_min ?? 1) + (p.amount_max ?? 1)) / 2
          if (p.type === "item") products.push({ name: p.name, amount })
          else if (p.type === "fluid") products.push({ name: p.name, amount, fluid: true, box: (p as { fluidbox_index?: number }).fluidbox_index })
        }
        c = { name, energy: r.energy, category: r.category, ingredients, products }
      }
      recipeCache[name] = c
    }
    return c === false ? undefined : c
  },
  entity(name: string): EntityFacts | undefined {
    let c = entityCache[name]
    if (c === undefined) {
      const p = prototypes.entity[name]
      c = p === undefined ? false : entityFacts(p)
      entityCache[name] = c
    }
    return c === false ? undefined : c
  },
  resourceMiningTime(resource: string): number | undefined {
    let c = miningTimeCache[resource]
    if (c === undefined) {
      c = prototypes.entity[resource]?.mineable_properties.mining_time ?? false
      miningTimeCache[resource] = c
    }
    return c === false ? undefined : c
  },
  resourceProduct(resource: string): string | undefined {
    let c = resourceProductCache[resource]
    if (c === undefined) {
      const products = prototypes.entity[resource]?.mineable_properties.products
      c = products !== undefined && products.length > 0 ? products[0].name : false
      resourceProductCache[resource] = c
    }
    return c === false ? undefined : c
  },
  fuelValue(item: string): number {
    let c = fuelValueCache[item]
    if (c === undefined) {
      c = prototypes.item[item]?.fuel_value ?? 0
      fuelValueCache[item] = c
    }
    return c
  },
  unlockedBy(recipe: string): string | undefined {
    let c = unlockedByCache[recipe]
    if (c === undefined) {
      // The prototype's `enabled` (enabled at game start), not the force's recipe: fixed for the session.
      const r = prototypes.recipe[recipe]
      if (r === undefined || r.enabled) c = false
      else {
        unlocks ??= buildUnlocks()
        c = unlocks[recipe] ?? false
      }
      unlockedByCache[recipe] = c
    }
    return c === false ? undefined : c
  },
  recipeForItem(item: string): string | undefined {
    let c = recipeForItemCache[item]
    if (c === undefined) {
      const names: string[] = []
      if (prototypes.fluid[item] !== undefined) {
        // M7d.5 (soak m7d5-robots6: "no module makes sulfuric-acid", so no batteries and no robots): a fluid's recipes
        // only match `has-product-fluid`. Only a same-named recipe counts (sulfuric acid, lubricant), as in the T1 facts:
        // petroleum gas comes from the oil complex, not from one of its five refinery and cracking recipes.
        const found = prototypes.get_recipe_filtered([{ filter: "has-product-fluid", elem_filters: [{ filter: "name", name: item }] }])
        for (const [name] of pairs(found)) if (name === item) names.push(name as string)
      } else {
        const found = prototypes.get_recipe_filtered([{ filter: "has-product-item", elem_filters: [{ filter: "name", name: item }] }])
        for (const [name] of pairs(found)) names.push(name as string)
      }
      names.sort()
      c = names.indexOf(item) >= 0 ? item : (names[0] ?? false)
      recipeForItemCache[item] = c
    }
    return c === false ? undefined : c
  },
  isFluid(name: string): boolean {
    let c = isFluidCache[name]
    if (c === undefined) {
      c = prototypes.fluid[name] !== undefined
      isFluidCache[name] = c
    }
    return c
  },
  handCategories(): Record<string, boolean> {
    const out: Record<string, boolean> = {}
    const cats = prototypes.entity["character"]?.crafting_categories
    if (cats !== undefined) for (const [c] of pairs(cats)) out[c as string] = true
    return out
  },
  stackSize(item: string): number | undefined {
    return prototypes.item[item]?.stack_size
  },
  itemToPlace(entity: string): string | undefined {
    let c = itemToPlaceCache[entity]
    if (c === undefined) {
      const items = prototypes.entity[entity]?.items_to_place_this
      c = items !== undefined && items.length > 0 ? items[0].name : false
      itemToPlaceCache[entity] = c
    }
    return c === false ? undefined : c
  },
}
