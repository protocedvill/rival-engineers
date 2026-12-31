import { keyTaken } from "../jobs/keys"
import * as LO from "../planner/layout"
import * as WK from "../work"
import * as LF from "./lab-feed"
import * as GH from "./goal-holds"
import type { Ctx } from "./factory-state"
import * as FR from "./fuel-reserve"

export const UPKEEP_INTERVAL = 300
const FUEL_MINUTES = { low: 2, top: 8 }

// Upkeep: burners the crew keep fuelled (module upkeep.fuel, e.g. burner drills feeding the steam block)

export function upkeep(ctx: Ctx): void {
  const f = ctx.f
  const fuel = ctx.faction.brain!.catalog.fuel
  const fuelValue = prototypes.item[fuel]?.fuel_value ?? 0
  if (fuelValue <= 0) return
  let need = 0
  const dead: string[] = []
  const selfFuelled = FR.selfFuelled(ctx.faction, f, ctx.surface, fuel, ctx.entities.boiler ?? "boiler")
  for (const id of f.graph.nodeOrder) {
    const n = f.graph.nodes[id]
    // D54: a steam block's boilers are hand-fed whatever feeds them, also while it grows: before electric drills it
    // has no coal belt at all, and later an outage stops the electric coal mine that would refuel it. B440: not while a
    // belt feeds it and the network's other boilers carry the load (`selfFuelled`).
    if (n.kind === "power" && n.lifecycle !== "planned" && selfFuelled[id] !== true) {
      const wants = refuelBoilers(ctx, id, fuel)
      if (wants > 0) {
        need += wants
        dead.push(id)
      }
    }
    if (n.lifecycle !== "built") continue
    const m = LO.findModule(f.layout, id)
    const names = m?.canonical.upkeep?.fuel.map((x) => x.name) ?? []
    if (m === undefined || names.length === 0) continue
    // B336: a block burning another fuel (a surplus burner's overflow inserter) fuels itself from what it carries.
    if (((m.canonical.params?.fuel as string | undefined) ?? fuel) !== fuel) continue
    const found = WK.findEntities(ctx.surface, { name: names, force: ctx.faction.force, area: { left_top: { x: m.rect.x, y: m.rect.y }, right_bottom: { x: m.rect.x + m.rect.w, y: m.rect.y + m.rect.h } } })
    for (const e of found) {
      const inv = e.get_fuel_inventory()
      if (inv === undefined) continue
      const perTick = e.prototype.get_max_energy_usage() ?? 0
      const low = math.max(1, math.ceil((FUEL_MINUTES.low * 3600 * perTick) / fuelValue))
      const have = inv.get_item_count(fuel)
      const key = `upkeep:${e.unit_number}`
      if (have >= low || keyTaken(ctx.f, ctx.faction.board.jobs, key, ctx.tick)) continue
      const top = math.max(low + 1, math.ceil((FUEL_MINUTES.top * 3600 * perTick) / fuelValue))
      const count = math.min(top - have, prototypes.item[fuel].stack_size)
      LF.addKeyed(ctx, key, { kind: "fuel", pos: e.position, materials: [{ item: fuel, count }], priority: GH.POWER_JOB_PRIORITY, payload: { kind: "fuel", item: fuel, count, target: e, partial: true } })
    }
  }
  // P74 (c): boilers still waiting for fuel the depot and supply points cannot cover take it from own belts and chests.
  FR.updateFuelReserve(ctx.faction, f, ctx.surface, fuel, dead, need, ctx.config.supplyMinTake)
}

/**
 * D54 (user, 2026-10-19): a boiler whose fuel slot is empty gets a whole stack of fuel by hand. Returns the fuel its
 * boilers' refuel jobs still wait for (open, not yet claimed by a crew member): P74 (c)'s reserve covers it.
 */
export function refuelBoilers(ctx: Pick<Ctx, "faction" | "f" | "surface" | "tick" | "entities">, id: string, fuel: string): number {
  const m = LO.findModule(ctx.f.layout, id)
  if (m === undefined) return 0
  // B336: a block burning another fuel (a surplus burner's solid fuel) is fed by its own belt only.
  if (((m.canonical.params?.fuel as string | undefined) ?? fuel) !== fuel) return 0
  const area = { left_top: { x: m.rect.x, y: m.rect.y }, right_bottom: { x: m.rect.x + m.rect.w, y: m.rect.y + m.rect.h } }
  const count = prototypes.item[fuel].stack_size
  let waits = 0
  for (const e of WK.findEntities(ctx.surface, { name: ctx.entities.boiler ?? "boiler", force: ctx.faction.force, area })) {
    const inv = e.get_fuel_inventory()
    if (inv === undefined || inv.get_item_count(fuel) > 0) continue
    const key = `upkeep:${e.unit_number}`
    if (keyTaken(ctx.f, ctx.faction.board.jobs, key, ctx.tick)) {
      const job = ctx.faction.board.jobs[ctx.f.jobKeys[key] ?? -1]
      if (job !== undefined && job.status === "open") for (const mat of job.materials) if (mat.item === fuel) waits += mat.count
      continue
    }
    LF.addKeyed(ctx, key, { kind: "fuel", pos: e.position, materials: [{ item: fuel, count }], priority: GH.POWER_JOB_PRIORITY, payload: { kind: "fuel", item: fuel, count, target: e, partial: true } })
    waits += count
  }
  return waits
}
