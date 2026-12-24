import { BoundingBox, LuaForce, LuaSurface, MapPosition } from "factorio:runtime"
import { resourceProduct } from "../world/resources"
import { countEntities } from "../work"
import { Catalog } from "./types"

// B399 (rx8 seed 3891760, 6.7 h): the oil refineries waited for 30 stone bricks with 1777 stone in the depot. The two
// stone patches near the hub were taken (bootstrap chest sites on the small one, the factory's stone mine on the other)
// and the next lay outside the home zone, so the bootstrap's brick site goal never found a spot ("no stone within 384
// tiles"). A smelt goal with no patch left to mine gets a lone furnace near the hub instead, fed by hand from the depot
// (`bootstrap.ts` `planSite`, `feedSmelt`). Kept apart from bootstrap.ts for its main-chunk local count.

/**
 * The furnace recipe the bootstrap smelts `resource`'s ore with (a plate, or a building material such as stone-brick):
 * its ore item, product and ore per product. Prototype data: undefined when there is none.
 */
export function smeltOf(catalog: Catalog, resource: string): { raw: string; product: string; per: number } | undefined {
  const raw = resourceProduct(resource)
  if (raw === undefined) return undefined
  let product = catalog.smelts[raw]
  if (product === undefined) {
    const materials: string[] = []
    for (const [m, res] of pairs(catalog.materialSmelts ?? {})) if (res === resource) materials.push(m as string)
    materials.sort()
    product = materials[0]
  }
  if (product === undefined) return undefined
  const recipes = prototypes.get_recipe_filtered([{ filter: "has-product-item", elem_filters: [{ filter: "name", name: product }] }])
  const names: string[] = []
  for (const [name] of pairs(recipes)) names.push(name as string)
  names.sort()
  // Review (B399): only a recipe the bootstrap's furnace makes, with its expected yield.
  const cats = prototypes.entity[catalog.furnace]?.crafting_categories ?? {}
  for (const name of names) {
    const r = recipes[name]
    if (!cats[r.category] || r.ingredients.length !== 1 || r.ingredients[0].name !== raw || r.products.length !== 1) continue
    const out = r.products[0]
    if (out.type !== "item") continue
    const amount = (out.amount ?? ((out.amount_min ?? 0) + (out.amount_max ?? 0)) / 2) * (out.probability ?? 1)
    if (!(amount > 0) || !(r.ingredients[0].amount > 0)) continue
    return { raw, product, per: r.ingredients[0].amount / amount }
  }
  return undefined
}

/** The ore item of a building material's resource (stone for stone-brick): fed into furnaces on demand only. */
export function isMaterialRaw(catalog: Catalog, item: string): boolean {
  for (const [, res] of pairs(catalog.materialSmelts ?? {})) if (resourceProduct(res) === item) return true
  return false
}

/**
 * The centre of free ground nearest `hub` (within `radius` tiles) for one `entity`: no tile of it or of a one-tile
 * margin around it `taken` (reserved, claimed, being hand-mined), no ore there (hand-mining under a ghost
 * deconstructs it), no ghost, placeable by hand.
 */
export function handFedSpot(
  surface: LuaSurface,
  force: LuaForce,
  entity: string,
  hub: MapPosition,
  radius: number,
  taken: (this: void, x: number, y: number) => boolean,
): MapPosition | undefined {
  const proto = prototypes.entity[entity]
  const w = proto.tile_width
  const h = proto.tile_height
  const cx = math.floor(hub.x)
  const cy = math.floor(hub.y)
  for (let r = 0; r <= radius; r++) {
    for (let dx = -r; dx <= r; dx++) {
      for (let dy = -r; dy <= r; dy++) {
        if (math.max(math.abs(dx), math.abs(dy)) !== r) continue
        const x1 = cx + dx
        const y1 = cy + dy
        let ok = true
        for (let x = x1 - 1; x < x1 + w + 1 && ok; x++) for (let y = y1 - 1; y < y1 + h + 1 && ok; y++) if (taken(x, y)) ok = false
        if (!ok) continue
        const area: BoundingBox = [[x1 - 1, y1 - 1], [x1 + w + 1, y1 + h + 1]] as unknown as BoundingBox
        if (countEntities(surface, { type: "resource", area }) > 0) continue
        // Review (B399): `can_place_entity` ignores ghosts, and a ghost created over another removes it (B144).
        if (countEntities(surface, { type: "entity-ghost", area }) > 0) continue
        const position = { x: x1 + w / 2, y: y1 + h / 2 }
        if (!surface.can_place_entity({ name: entity, position, direction: defines.direction.north, force, build_check_type: defines.build_check_type.manual })) continue
        return position
      }
    }
  }
  return undefined
}

/** B525: how many ore gathers may be open at once with `crew` members: one fewer for other ores while `fuelShort` fuel is missing. */
export function oreGathers(crew: number, isFuel: boolean, fuelShort: number): number {
  return isFuel || fuelShort <= 0 ? crew : math.max(1, crew - 1)
}
