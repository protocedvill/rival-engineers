/**
 * B210 / B372: the faction's built poles as the game wired them, for the pole planner and the reconciler's island check.
 * A leaf module (no strategy imports), so `factory.ts` can use it without a `require` cycle.
 */
import { LuaEntity, LuaSurface } from "factorio:runtime"
import { tkey } from "../planner/grid"
import type { BuiltPole } from "../planner/power"

/** Every built pole of `force` on `surface`, by tile key: its network, copper wires, and the own pole ghosts it is wired to. */
export function builtPoles(surface: LuaSurface, force: string): Record<number, BuiltPole> {
  const out: Record<number, BuiltPole> = {}
  for (const p of surface.find_entities_filtered({ force, type: "electric-pole" })) out[key(p)] = builtPole(p)
  return out
}

function key(e: LuaEntity): number {
  return tkey(math.floor(e.position.x), math.floor(e.position.y))
}

function builtPole(p: LuaEntity): BuiltPole {
  const c = p.get_wire_connector(defines.wire_connector_id.pole_copper, false)
  const out: BuiltPole = { net: p.electric_network_id ?? 0, wires: c?.connection_count ?? 0 }
  if (c === undefined) return out
  // B372: a ghost's wires take the pole's slots too; a planned pole on that ghost is already wired to it.
  for (const w of c.connections) {
    const o = w.target.owner
    if (!o.valid || o.type !== "entity-ghost" || o.ghost_type !== "electric-pole") continue
    out.ghosts ??= []
    out.ghosts.push(key(o))
  }
  return out
}
