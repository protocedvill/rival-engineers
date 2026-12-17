import { LuaForce, LuaRecipePrototype } from "factorio:runtime"
import { Catalog } from "./types"
import { cache as registerCache } from "../cache-registry"

// Prototype index for the burner bootstrap (SPEC §5.5: read from prototypes, no hardcoded vanilla names).
// Everything here is derived from prototypes and the force's enabled recipes, so it is rebuilt freely.

/** Recipes producing `item`, by name (prototype data is fixed for a session, so this is safe to memoise). */
const recipesFor: Record<string, string[]> = registerCache("catalog.recipesFor", {})

function recipeNamesProducing(item: string): string[] {
  let names = recipesFor[item]
  if (names === undefined) {
    names = []
    const found = prototypes.get_recipe_filtered([{ filter: "has-product-item", elem_filters: [{ filter: "name", name: item }] }])
    for (const [name] of pairs(found)) names.push(name as string)
    names.sort()
    // Prefer the recipe named after the item.
    const own = names.indexOf(item)
    if (own > 0) {
      names.splice(own, 1)
      names.unshift(item)
    }
    recipesFor[item] = names
  }
  return names
}

function handCategories(): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  const cats = prototypes.entity["character"]?.crafting_categories
  if (cats) for (const [c] of pairs(cats)) out[c as string] = true
  return out
}

/**
 * Perf: per item, the names of its plain hand recipes (a hand crafting category, not hidden, item ingredients only) in
 * `recipeNamesProducing` order. Prototype data only (fixed for a session; a non-persistent memo), so `handRecipe` asks
 * the force per candidate and no prototype property per call (it ran for every module assembler and furnace output
 * at each brain think).
 */
const plainHand: Record<string, string[]> = {}

function plainHandRecipes(item: string): string[] {
  let names = plainHand[item]
  if (names === undefined) {
    names = []
    const cats = handCategories()
    for (const name of recipeNamesProducing(item)) {
      const recipe = prototypes.recipe[name]
      if (!cats[recipe.category] || recipe.hidden) continue
      // Only plain recipes: item ingredients, the item as a product.
      let plain = true
      for (const ing of recipe.ingredients) if (ing.type !== "item") plain = false
      if (plain) names.push(name)
    }
    plainHand[item] = names
  }
  return names
}

/** The hand-craft recipe for `item` (enabled or not), or undefined if it can't be hand-crafted at all. */
/** Whether `handRecipe(force, item)` is defined, for any force (no recipe lookups: plain prototype data, memoised). */
export function hasHandRecipe(item: string): boolean {
  return plainHandRecipes(item).length > 0
}

export function handRecipe(force: LuaForce, item: string): { recipe: LuaRecipePrototype; enabled: boolean } | undefined {
  const names = plainHandRecipes(item)
  if (names.length === 0) return undefined
  for (const name of names) if (force.recipes[name].enabled) return { recipe: prototypes.recipe[name], enabled: true }
  return { recipe: prototypes.recipe[names[0]], enabled: false }
}

export function productAmount(recipe: LuaRecipePrototype, item: string): number {
  for (const p of recipe.products) if (p.type === "item" && p.name === item) return p.amount ?? p.amount_min ?? 1
  return 1
}

export interface Expansion {
  /** Raw items (no hand recipe) needed. */
  raw: Record<string, number>
  /** Items whose hand recipe exists but is not unlocked yet. */
  locked: string[]
}

/**
 * Expands `count` crafts of `recipe` into raw materials, recursing through hand-craftable ingredients
 * (the crafting queue makes intermediates itself). Raw = no hand recipe (plates, stone, wood, coal).
 *
 * B227 (`b226-robots` seed 222, min 390-430: each hand-crafted roboport asked for 90 plastic while 400 advanced circuits
 * sat in a buffer chest): `have` is what the faction holds and can spare, by item. A hand-craftable ingredient is taken
 * from it first, as a material like a raw item (the character's crafting uses intermediates in its inventory), and only
 * the rest is expanded. `have` is decremented, so one budget shared by several expansions never counts a stack twice.
 */
export function expandRecipe(force: LuaForce, recipe: LuaRecipePrototype, crafts: number, out?: Expansion, depth = 0, have?: Record<string, number>): Expansion {
  const result = out ?? { raw: {}, locked: [] }
  if (!force.recipes[recipe.name].enabled && result.locked.indexOf(recipe.name) < 0) result.locked.push(recipe.name)
  for (const ing of recipe.ingredients) {
    let need = ing.amount * crafts
    const sub = depth < 8 ? handRecipe(force, ing.name) : undefined
    // A locked recipe is not a way for the character to make the ingredient (Space Age's scrap-recycling is locked
    // and also lists raw items such as coal/stone). Treat it as a raw item; the bootstrap can mine/gather it.
    if (!sub || !sub.enabled) {
      result.raw[ing.name] = (result.raw[ing.name] ?? 0) + need
      continue
    }
    const held = have !== undefined ? math.min(need, math.max(0, have[ing.name] ?? 0)) : 0
    if (held > 0) {
      result.raw[ing.name] = (result.raw[ing.name] ?? 0) + held
      have![ing.name] -= held
      need -= held
      if (need <= 0) continue
    }
    const subCrafts = math.ceil(need / productAmount(sub.recipe, ing.name))
    expandRecipe(force, sub.recipe, subCrafts, result, depth + 1, have)
  }
  return result
}

/** Total raw item count of one craft (a crude cost for choosing between alternatives). */
function rawCost(force: LuaForce, recipe: LuaRecipePrototype): number {
  const e = expandRecipe(force, recipe, 1)
  let n = 0
  for (const item in e.raw) n += e.raw[item]
  return n + 1000 * e.locked.length
}

/**
 * The cheapest item placing an entity of `type` that matches `ok`, by raw cost of its enabled hand recipe.
 */
function cheapestPlaceable(force: LuaForce, type: string, ok: (this: void, name: string) => boolean): { entity: string; item: string } | undefined {
  let best: { entity: string; item: string } | undefined
  let bestCost = math.huge
  const entities = prototypes.get_entity_filtered([{ filter: "type", type: type as never }])
  const names: string[] = []
  for (const [name] of pairs(entities)) names.push(name as string)
  names.sort()
  for (const name of names) {
    if (!ok(name)) continue
    const items = prototypes.entity[name].items_to_place_this
    const item = items?.[0]?.name
    if (!item) continue
    const hr = handRecipe(force, item)
    if (!hr || !hr.enabled) continue
    const cost = rawCost(force, hr.recipe)
    if (cost < bestCost) {
      best = { entity: name, item }
      bestCost = cost
    }
  }
  return best
}

/**
 * B183: every chest the depot may use, best first, with the raw materials one craft takes. Candidates are hand-craftable
 * containers with an enabled recipe and at least 8 slots, and storage and passive provider chests (the depot then
 * serves robots). Order: storage chests first (B203, user in-session 2026-11-12: robots build from them and store
 * what they pick up), then passive providers (user, in-session 2026-11-11), then the most slots (an iron chest over a
 * wooden one), then the cheapest. The bootstrap takes the first one its stock covers: a depot that only knew the
 * wooden chest deadlocked when the faction had plates but no wood.
 */
export function depotChests(force: LuaForce): { entity: string; item: string; raw: Record<string, number> }[] {
  const out: { entity: string; item: string; raw: Record<string, number>; cost: number; slots: number; rank: number }[] = []
  const names: string[] = []
  for (const [name] of pairs(prototypes.get_entity_filtered([{ filter: "type", type: ["container", "logistic-container"] }]))) names.push(name as string)
  names.sort()
  for (const name of names) {
    const proto = prototypes.entity[name]
    const mode = proto.type === "logistic-container" ? proto.logistic_mode : undefined
    if (mode !== undefined && mode !== "storage" && mode !== "passive-provider") continue
    const slots = proto.get_inventory_size(defines.inventory.chest) ?? 0
    if (slots < 8) continue
    const item = proto.items_to_place_this?.[0]?.name
    if (!item) continue
    const hr = handRecipe(force, item)
    if (!hr || !hr.enabled) continue
    const e = expandRecipe(force, hr.recipe, 1)
    if (e.locked.length > 0) continue
    out.push({ entity: name, item, raw: e.raw, cost: rawCost(force, hr.recipe), slots, rank: mode === "storage" ? 0 : mode !== undefined ? 1 : 2 })
  }
  out.sort((a, b) =>
    a.rank !== b.rank ? a.rank - b.rank : a.slots !== b.slots ? b.slots - a.slots : a.cost !== b.cost ? a.cost - b.cost : a.entity < b.entity ? -1 : 1,
  )
  return out
}

function burnerOnly(this: void, name: string): boolean {
  const proto = prototypes.entity[name]
  return proto.burner_prototype !== undefined
}

/**
 * Builds the bootstrap catalog for a force: the cheapest burner drill, burner furnace and chest it can
 * hand-craft now, the fuel (a resource product with a fuel value) and which ores smelt into what.
 */
export function buildCatalog(force: LuaForce, resources: string[]): Catalog {
  const drill = cheapestPlaceable(force, "mining-drill", burnerOnly)
  const furnace = cheapestPlaceable(force, "furnace", burnerOnly)
  const chest = cheapestPlaceable(force, "container", (name) => (prototypes.entity[name].get_inventory_size(defines.inventory.chest) ?? 0) >= 8)
  assert(drill && furnace && chest, "bootstrap catalog: no burner drill, burner furnace or chest is hand-craftable")
  let fuel: string | undefined
  const smelts: Record<string, string> = {}
  const oreOf: Record<string, string> = {}
  const materialSmelts: Record<string, string> = {}
  const furnaceCats = prototypes.entity[furnace!.entity].crafting_categories ?? {}
  // The fuel: the first resource (configured ones first, then any, by name) whose product burns.
  const allResources: string[] = []
  for (const [name] of pairs(prototypes.get_entity_filtered([{ filter: "type", type: "resource" }]))) allResources.push(name as string)
  allResources.sort()
  for (const res of [...resources, ...allResources]) {
    const item = prototypes.entity[res]?.mineable_properties.products?.[0]?.name
    if (item !== undefined && prototypes.item[item] !== undefined && prototypes.item[item].fuel_value > 0) {
      fuel = item
      break
    }
  }
  for (const res of resources) {
    const products = prototypes.entity[res]?.mineable_properties.products
    const item = products?.[0]?.name
    if (!item) continue
    // A furnace recipe with this single ingredient (e.g. iron-ore → iron-plate).
    const recipes = prototypes.get_recipe_filtered([{ filter: "has-ingredient-item", elem_filters: [{ filter: "name", name: item }] }])
    const names: string[] = []
    for (const [name] of pairs(recipes)) names.push(name as string)
    names.sort()
    for (const name of names) {
      const r = recipes[name]
      if (!furnaceCats[r.category] || r.ingredients.length !== 1 || r.products.length !== 1) continue
      const plate = r.products[0].name
      // Skip recipes that turn the resource into a building material (stone → brick): only smelt what the
      // bootstrap's recipes actually consume as plates is the brain's business; take the first match.
      if (prototypes.item[plate]?.place_as_tile_result !== undefined) {
        // M7c.8: still a source when something needs it (an oil refinery's bricks), by a smelt site added then.
        materialSmelts[plate] ??= res
        continue
      }
      smelts[item] = plate
      oreOf[plate] = item
      break
    }
  }
  assert(fuel, "bootstrap catalog: no resource yields a fuel")
  return {
    drill: drill!.entity,
    drillItem: drill!.item,
    furnace: furnace!.entity,
    furnaceItem: furnace!.item,
    chest: chest!.entity,
    chestItem: chest!.item,
    fuel: fuel!,
    smelts,
    oreOf,
    materialSmelts,
  }
}
