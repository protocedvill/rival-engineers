import { LuaEntity, LuaForce, LuaPumpControlBehavior, LuaSurface, MapPosition } from "factorio:runtime"
import { findEntities } from "../work"
import { ModuleDef, ModuleEntity } from "./types"

// P143: circuit wires and pump conditions of a module (`ModuleEntity.wire`, `runsWhen`). Neither the crew nor robots lay
// wires, and a rebuilt pump loses its own: they are set on the standing entities by a pass that changes nothing once all
// is as planned. A pump not wired yet just runs.

const RED = defines.wire_connector_id.circuit_red

/** Lays the missing wires of `def` (transformed) at `origin` and sets its pumps' conditions; how many changes it made. */
export function wireModule(surface: LuaSurface, force: LuaForce | string, def: ModuleDef, origin: MapPosition): number {
  let changed = 0
  const standing = (e: ModuleEntity): LuaEntity | undefined =>
    findEntities(surface, { name: e.name, position: { x: origin.x + e.x, y: origin.y + e.y }, force, limit: 1 })[0]
  for (const e of def.entities) {
    if (e.wire === undefined && e.runsWhen === undefined) continue
    const a = standing(e)
    if (a === undefined) continue
    const w = e.wire
    const to = w !== undefined ? def.entities.find((o) => math.abs(o.x - e.x - w.x) < 0.01 && math.abs(o.y - e.y - w.y) < 0.01) : undefined
    const b = to !== undefined ? standing(to) : undefined
    if (b !== undefined) {
      const from = a.get_wire_connector(RED, true)
      const into = b.get_wire_connector(RED, true)
      if (from !== undefined && into !== undefined && !from.is_connected_to(into) && from.connect_to(into)) changed++
    }
    const c = e.runsWhen
    if (c === undefined || a.type !== "pump") continue
    // Before its wire is laid it reads zero, so it runs.
    const control = a.get_or_create_control_behavior() as LuaPumpControlBehavior
    const now = control.circuit_condition
    const second = typeof c.than === "string" ? c.than : undefined
    const constant = typeof c.than === "number" ? c.than : 0
    if (control.circuit_enable_disable && now?.comparator === "<" && now.first_signal?.name === c.less && now.second_signal?.name === second && (now.constant ?? 0) === constant) continue
    control.circuit_enable_disable = true
    control.circuit_condition = {
      comparator: "<",
      first_signal: { type: "fluid", name: c.less },
      second_signal: second !== undefined ? { type: "fluid", name: second } : undefined,
      constant: second === undefined ? constant : undefined,
    }
    changed++
  }
  return changed
}
