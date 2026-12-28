import * as TR from "./take-rank"
import { LuaEntity } from "factorio:runtime"
import { FactionState } from "./types"
import { cache as registerCache } from "../cache-registry"
import { beltCount } from "../character/belt-items"

// B32: supply points. When a crew member needs an item for a job (craft, place, fuel, research feed...), its haul
// takes it straight from wherever the faction holds it: the depot (stockpiles) and the supply points the brain
// registers every think (furnace and chest outputs of bootstrap sites, pair-drill surplus coal, the factory's
// chest-out ports — mall and temporary cells — and module buffer chests). Nothing shuffles stacks to the depot first.
//
// A leaf module (no strategy imports): the crew and the brain both read it. Takes are reserved per source
// (`FactionState.reservedAt`), so two members never count the same stack.

/** One place the crew may take from: an inventory of an own entity, optionally one item only, keeping some back. */
export interface SupplyPoint {
  entity: LuaEntity
  inventory: defines.inventory
  /** Only this item (a pair drill's fuel). */
  item?: string
  /** Left in place (a pair drill keeps coal to feed its partner). */
  keep?: number
  /** B36: what kind of source it is, for the per-source take counters (`CrewStats.takes`). */
  kind: SupplyKind
}

/** B36: source kinds for telemetry. `depot`: a stockpile. */
/**
 * `module-furnace` / `module-out`: the output of a factory module's furnace or assembler, taken when no chest or site has the
 * item (B579), at any amount (an assembler's slot holds a few at most, often fewer than `minTake`). `stock-out` (M7d.5): a
 * stock row's chest (roboports, robots), also at any amount (seed 11: the hub's roboport place job could not take the
 * one roboport made so far, "below minimum 5", and hand-crafted one from 90 plastic).
 */
export type SupplyKind = "depot" | "chest-out" | "temp-out" | "buffer" | "furnace" | "chest-site" | "pair" | "module-furnace" | "module-out" | "stock-out" | "buffer-prod" | "reserve-belt" | "reserve-chest"

/**
 * P74 (c) (user, in-session 2026-12-19): `reserve-belt` / `reserve-chest` are the steam fuel reserve, registered only
 * while a dead steam block's D54 hand restart has no other source (`strategy/fuel-reserve.ts`): belt tiles and chests
 * holding the fuel. The brain does not count them as stock (`supplyStock`).
 */
export function reserveKind(kind: string): boolean {
  return kind === "reserve-belt" || kind === "reserve-chest"
}


/** What one source holds of one item, after what it keeps back. `depot`: a stockpile (no minimum take). */
export interface Holding {
  entity: LuaEntity
  item: string
  amount: number
  depot: boolean
  kind: SupplyKind
}

/** Replaces the faction's supply points (the brain, every think). */
export function setSupplies(faction: FactionState, points: SupplyPoint[]): void {
  faction.supplies = points
  delete cache[faction.name]
}

// Per-tick cache of raw holdings for the crew: idle members plan every tick and each plan reads every source. Only
// valid within one tick (the controller, which moves items, steps after the crew), so it never outlives a save.
const cache: Record<string, { tick: number; list: Holding[] }> = registerCache("supply.cache", {})

function addInventory(out: Holding[], entity: LuaEntity, inv: defines.inventory, kind: SupplyKind, only?: string, keep?: number): void {
  const inventory = entity.get_inventory(inv)
  if (inventory === undefined || inventory === null) return
  for (const c of inventory.get_contents()) {
    if (only !== undefined && c.name !== only) continue
    const amount = c.count - (keep ?? 0)
    if (amount > 0) out.push({ entity, item: c.name, amount, depot: kind === "depot", kind })
  }
}

/**
 * Everything the faction holds where the crew may take it: stockpiles first, then the supply points in registration
 * order (deterministic). Live counts, before reservations.
 */
export function rawHoldings(faction: FactionState): Holding[] {
  const out: Holding[] = []
  for (const chest of faction.stockpiles) if (chest.valid) addInventory(out, chest, defines.inventory.chest, "depot")
  for (const p of faction.supplies ?? []) {
    if (!p.entity.valid) continue
    if (p.kind === "reserve-belt") {
      // P74 (c): items on the belt tile's transport lines (a belt has no inventory).
      const amount = p.item !== undefined ? beltCount(p.entity, p.item) : 0
      if (amount > 0) out.push({ entity: p.entity, item: p.item!, amount, depot: false, kind: p.kind })
    } else addInventory(out, p.entity, p.inventory, p.kind, p.item, p.keep)
  }
  return out
}

function cachedHoldings(faction: FactionState): Holding[] {
  const tick = game.tick
  const c = cache[faction.name]
  if (c !== undefined && c.tick === tick) return c.list
  const list = rawHoldings(faction)
  cache[faction.name] = { tick, list }
  return list
}

/** Reserved for takes already on their way from this source. */
export function reservedAt(faction: FactionState, entity: LuaEntity, item: string): number {
  const r = faction.reservedAt?.[entity.unit_number ?? -1]
  return r?.[item] ?? 0
}

/**
 * What the crew can still take: each source's holding minus its reservations. A supply point holding less than
 * `minTake` of an item is not worth the walk and does not count (stockpiles always do). The brain counts the same
 * sources (`supplyStock`), so it never hand-sources what a supply point holds.
 */
export function takeable(faction: FactionState, minTake: number): Holding[] {
  return worthTaking(unclaimed(faction, cachedHoldings(faction)), minTake)
}

/** The holdings of `list`, less what takes already on their way will fetch. */
function unclaimed(faction: FactionState, list: Holding[]): Holding[] {
  const out: Holding[] = []
  for (const h of list) {
    if (!h.entity.valid) continue
    const amount = h.amount - reservedAt(faction, h.entity, h.item)
    if (amount > 0) out.push({ entity: h.entity, item: h.item, amount, depot: h.depot, kind: h.kind })
  }
  return out
}

/** The holdings of `list` the crew takes from: all but the small ones of an item another source has (B568: one rule for crew and brain). */
function worthTaking(list: Holding[], minTake: number): Holding[] {
  const out: Holding[] = []
  const small: Holding[] = []
  const has: Record<string, boolean> = {}
  for (const h of list) {
    if (!h.depot && h.kind !== "module-out" && h.kind !== "module-furnace" && h.kind !== "stock-out" && h.amount < minTake) {
      small.push(h)
      continue
    }
    // D98 (Codex review): only a source the crew takes from before the small one makes it redundant. A production
    // buffer is the last resort: counting it here dropped a mall buffer holding 4 steel and sent the crew to production.
    if (!TR.lastResort(h.kind)) has[h.item] = true
    out.push(h)
  }
  // B311 (b308r seed 11, 13.8 h): the minimum skips walks that are not worth it when another source has the item. The
  // only splitters were 4 in a chest-out: hidden below the minimum of 5, a splitter's place job on the iron trunk was
  // never claimable for hours (blue science stopped). An item no other source holds counts its small holdings.
  for (const h of small) if (has[h.item] !== true) out.push(h)
  return out
}

/**
 * The brain's view: what the supply points (not the stockpiles) hold that the crew would take (`worthTaking`). B568: before, a
 * small holding never counted here, though the crew takes it when no other source has the item (B311): four splitters in
 * a chest were usable, and the brain saw none and ordered more by hand.
 */
export function supplyHoldings(faction: FactionState, minTake: number): Holding[] {
  // P74 (c): the steam fuel reserve is the restart's last resort, not stock the economy plans with.
  const list = rawHoldings(faction).filter((h) => !reserveKind(h.kind))
  const out = worthTaking(unclaimed(faction, list), minTake).filter((h) => !h.depot)
  // What a member is on its way to fetch is stock until it is taken: the job it is for still asks for it.
  for (const h of list) {
    const amount = math.min(h.amount, reservedAt(faction, h.entity, h.item))
    if (!h.depot && amount > 0) out.push({ entity: h.entity, item: h.item, amount, depot: false, kind: h.kind })
  }
  return out
}

/** `supplyHoldings`, summed by item. */
export function supplyStock(faction: FactionState, minTake: number): Record<string, number> {
  const out: Record<string, number> = {}
  for (const h of supplyHoldings(faction, minTake)) out[h.item] = (out[h.item] ?? 0) + h.amount
  return out
}

/** Reserves `count` `item` at `entity` for a take on its way. */
export function reserveAt(faction: FactionState, entity: LuaEntity, item: string, count: number): void {
  const id = entity.unit_number
  if (id === undefined) return
  faction.reservedAt ??= {}
  const r = (faction.reservedAt[id] ??= {})
  r[item] = (r[item] ?? 0) + count
}

/** Gives back a reservation made with `reserveAt` (by unit number: the entity may be gone). */
export function unreserveAt(faction: FactionState, id: number, item: string, count: number): void {
  const r = faction.reservedAt?.[id]
  if (r === undefined) return
  const left = (r[item] ?? 0) - count
  if (left > 0) r[item] = left
  else delete r[item]
  const [first] = next(r)
  if (first === undefined) delete faction.reservedAt![id]
}
