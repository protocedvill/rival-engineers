/**
 * B210 / B372: the faction's built poles as the game wired them, for the pole planner and the reconciler's island check.
 * A leaf module (no strategy imports), so `factory.ts` can use it without a `require` cycle.
 */
import { LuaEntity, LuaSurface } from "factorio:runtime"
import { tkey } from "../planner/grid"
import { partEntities } from "../planner/build-list"
import type { EntitySpec } from "../planner/build-list"
import type { LayoutState } from "../planner/layout"
import type { LayoutPolicy } from "../planner/policy"
import { addedPoleKeys, standingJob, stepPoles } from "../planner/power"
import type { BuiltPole } from "../planner/power"
import type { TerrainView } from "../planner/grid"
import { prototypeFacts } from "../modules/prototype-facts"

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

/**
 * B520: a growth that takes pole lines away leaves nobody dark who has power now: the lines it needs over standing poles
 * are added to its plan. Returns why it cannot, or undefined.
 */
export function keepPower(surface: LuaSurface, force: string, before: LayoutState, plan: { layout: LayoutState; remove: EntitySpec[]; add: EntitySpec[] }, terrain: TerrainView, policy: LayoutPolicy, prefix: string, pole: string): string | undefined {
  if (!plan.remove.some((e) => prototypes.entity[e.name]?.type === "electric-pole")) return undefined
  const built = builtPoles(surface, force)
  const job = standingJob(before, plan.layout, prototypeFacts, built, addedPoleKeys(before, plan.layout, prototypeFacts), prefix, pole)
  if (job === undefined) return undefined
  while (!stepPoles(job, plan.layout, terrain, prototypeFacts, policy, 1000)) {
    // budgeted steps
  }
  for (const [owner, why] of pairs(job.failures)) return `it takes the only standing pole line to ${owner as string}: ${why as string}`
  for (const e of partEntities(plan.layout, { modules: [], routes: [], poles: job.added })) plan.add.push(e)
  log(`[rival-engineers] a growth takes a standing pole line: ${job.added.length} poles keep ${job.connected.join(", ")} powered (B520)`)
  return undefined
}
