import { LuaEntity, LuaSurface } from "factorio:runtime"
import { FactionState } from "../jobs/types"
import { SupplyKind, reserveKind, reservedAt, takeable } from "../jobs/supply"
import { beltCount } from "../character/belt-items"
import { BELT_PIECES, isBelt } from "../world/line-pieces"
import { findModule } from "../planner/layout"
import * as LG from "../planner/logical"
import { findEntities } from "../work"
import { boilersCover, pickReserve, ReserveCandidate } from "./reserve-pick"
import type { FactoryState } from "./factory-state"

// P74 (c) (user, in-session 2026-12-19: "p74 just (c), and a buffer is fine"; SPEC §11 P74, B395). A steam block that
// burns coal from electric mines on its own grid stays dead once it runs short: its mines stop with it. D54's hand
// restart then needs fuel from somewhere else, and in `rx8` seed 2229258 the depot held 8 coal and the bootstrap had no
// coal patch left to gather from ("no coal within 384 tiles") while the mall's coal belt stood backed up: nine boiler
// fuel jobs were never claimed for 8 game-hours.
//
// While a steam block's boilers wait for fuel the depot and supply points cannot cover, the faction's own belts and
// chests holding the fuel become supply points of the restart's last resort (`reserve-belt`, `reserve-chest`): the
// belts of routes carrying the fuel and the belts and chests inside the modules producing it (a backed-up mine's
// collector), nearest the dead steam blocks first, until they hold what the open refuel jobs need. Routes and producers
// that feed the dead steam blocks themselves are left out (their fuel is already on its way to those boilers). Only
// entities of the faction's own force, found through its own layout.

/** The registered reserve: `FactoryState.fuelReserve`, valid entries, as supply points (bootstrap `registerSupplies`). */
export function reservePoints(factionName: string, fuel: string): { entity: LuaEntity; kind: SupplyKind; item: string }[] {
  const out: { entity: LuaEntity; kind: SupplyKind; item: string }[] = []
  const f = storage.factories?.[factionName]
  for (const e of f?.fuelReserve ?? []) if (e.valid) out.push({ entity: e, kind: isBelt(e.type) ? "reserve-belt" : "reserve-chest", item: fuel })
  return out
}

function areaOf(x1: number, y1: number, x2: number, y2: number) {
  return { left_top: { x: x1, y: y1 }, right_bottom: { x: x2, y: y2 } }
}

/** Fuel `e` holds (belt lines or chest inventory). */
function holds(e: LuaEntity, fuel: string): number {
  if (isBelt(e.type)) return beltCount(e, fuel)
  return e.get_inventory(defines.inventory.chest)?.get_item_count(fuel) ?? 0
}

/**
 * Updates the faction's fuel reserve (called by the factory's upkeep after the D54 refuel jobs). `dead`: the power nodes
 * with boilers waiting for fuel; `need`: what their open refuel jobs still need. Cleared when nothing waits or the depot
 * and supply points hold enough.
 */
export function updateFuelReserve(faction: FactionState, f: FactoryState, surface: LuaSurface, fuel: string, dead: string[], need: number, minTake: number): void {
  f.fuelReserve = undefined
  if (need <= 0 || dead.length === 0) return
  let normal = 0
  for (const h of takeable(faction, minTake)) if (h.item === fuel && !reserveKind(h.kind)) normal += h.amount
  if (normal >= need) return
  const deadSet: Record<string, boolean> = {}
  const centres: { x: number; y: number }[] = []
  for (const id of dead) {
    deadSet[id] = true
    const m = findModule(f.layout, id)
    if (m !== undefined) centres.push({ x: m.rect.x + m.rect.w / 2, y: m.rect.y + m.rect.h / 2 })
  }
  if (centres.length === 0) return
  const found: Record<number, LuaEntity> = {}
  const keep = (e: LuaEntity): void => {
    if (e.valid && e.unit_number !== undefined && e.force.name === faction.force) found[e.unit_number] = e
  }
  // Belts of routes carrying the fuel, except routes into a dead steam block.
  for (const rid of f.layout.routeOrder) {
    const r = f.layout.routes[rid]
    if (r === undefined || r.fluid !== undefined || r.item !== fuel || deadSet[r.to.module]) continue
    const tiles: Record<string, boolean> = {}
    let x1 = math.huge
    let y1 = math.huge
    let x2 = -math.huge
    let y2 = -math.huge
    for (const s of r.steps) {
      tiles[`${s.x},${s.y}`] = true
      x1 = math.min(x1, s.x)
      y1 = math.min(y1, s.y)
      x2 = math.max(x2, s.x + 1)
      y2 = math.max(y2, s.y + 1)
      if (s.x2 !== undefined && s.y2 !== undefined) {
        tiles[`${s.x2},${s.y2}`] = true
        x1 = math.min(x1, s.x2)
        y1 = math.min(y1, s.y2)
        x2 = math.max(x2, s.x2 + 1)
        y2 = math.max(y2, s.y2 + 1)
      }
    }
    if (x1 > x2) continue
    for (const e of findEntities(surface, { type: BELT_PIECES, force: faction.force, area: areaOf(x1, y1, x2, y2) })) {
      if (tiles[`${math.floor(e.position.x)},${math.floor(e.position.y)}`]) keep(e)
    }
  }
  // Belts and chests inside the modules producing the fuel (a mine's collector), except producers feeding a dead block.
  for (const id of f.graph.nodeOrder) {
    const n = f.graph.nodes[id]
    if (n === undefined || n.kind === "power" || n.item !== fuel || n.lifecycle !== "built") continue
    let feedsDead = false
    for (const e of LG.edgesFrom(f.graph, id)) if (e.to !== undefined && deadSet[e.to]) feedsDead = true
    if (feedsDead) continue
    const m = findModule(f.layout, id)
    if (m === undefined) continue
    const area = areaOf(m.rect.x, m.rect.y, m.rect.x + m.rect.w, m.rect.y + m.rect.h)
    for (const e of findEntities(surface, { type: [...BELT_PIECES, "container", "logistic-container"], force: faction.force, area })) keep(e)
  }
  // Chests already registered (the depot, buffers, chest-outs) are counted in `normal`.
  const registered: Record<number, boolean> = {}
  for (const c of faction.stockpiles) if (c.valid && c.unit_number !== undefined) registered[c.unit_number] = true
  for (const p of faction.supplies ?? []) if (p.entity.valid && p.entity.unit_number !== undefined && !reserveKind(p.kind)) registered[p.entity.unit_number] = true
  const cands: ReserveCandidate[] = []
  for (const [id, e] of pairs(found)) {
    if (registered[id]) continue
    let dist = math.huge
    for (const c of centres) dist = math.min(dist, math.sqrt((e.position.x - c.x) ** 2 + (e.position.y - c.y) ** 2))
    cands.push({ id, dist, amount: holds(e, fuel) - reservedAt(faction, e, fuel) })
  }
  const picked = pickReserve(cands, need - normal)
  if (picked.length === 0) return
  f.fuelReserve = []
  for (const id of picked) f.fuelReserve.push(found[id])
}

/**
 * B440 (user, in-session 2026-12-22; narrows D54): the steam blocks whose empty boilers need no coal by hand now: a belt
 * brings them `fuel`, and the fuelled boilers on their electric network carry its load without them. In seven soaks all
 * 431 trips that only fuelled boilers were made with the other boilers at a third of their output. A block without a
 * fuel belt is hand-fed as before. A fuelled boiler that gets no water makes nothing and is not counted.
 */
export function selfFuelled(faction: FactionState, f: Pick<FactoryState, "graph" | "layout">, surface: LuaSurface, fuel: string, boiler: string): Record<string, boolean> {
  const nets: Record<number, { fuelled: number; watts: number; boilers: number; load: number }> = {}
  const belted: { id: string; net: number }[] = []
  for (const id of f.graph.nodeOrder) {
    if (f.graph.nodes[id].kind !== "power") continue
    const m = findModule(f.layout, id)
    if (m === undefined) continue
    const area = areaOf(m.rect.x, m.rect.y, m.rect.x + m.rect.w, m.rect.y + m.rect.h)
    const engines = findEntities(surface, { type: "generator", force: faction.force, area })
    const net = engines.length > 0 ? engines[0].electric_network_id : undefined
    if (net === undefined) continue
    const s = (nets[net] ??= { fuelled: 0, watts: 0, boilers: 0, load: 0 })
    for (const e of engines) s.load += e.energy_generated_last_tick * 60
    for (const e of findEntities(surface, { name: boiler, force: faction.force, area })) {
      s.boilers++
      s.watts += (e.prototype.get_max_energy_usage() ?? 0) * 60
      if ((e.get_fuel_inventory()?.is_empty() ?? true) || e.status === defines.entity_status.no_input_fluid) continue
      s.fuelled++
    }
    if (LG.edgesInto(f.graph, id).some((e) => e.kind === "belt" && e.item === fuel)) belted.push({ id, net })
  }
  const out: Record<string, boolean> = {}
  for (const b of belted) {
    const s = nets[b.net]
    if (boilersCover(s.fuelled, s.watts / math.max(1, s.boilers), s.load)) out[b.id] = true
  }
  return out
}
