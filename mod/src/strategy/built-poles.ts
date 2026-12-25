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
import { getJob } from "../jobs/board"
import type { FactionState } from "../jobs/types"

/** Every built pole of `force` on `surface`, by tile key: its network, copper wires, and the own pole ghosts it is wired to. */
export function builtPoles(surface: LuaSurface, force: string): Record<number, BuiltPole> {
  const out: Record<number, BuiltPole> = {}
  for (const p of surface.find_entities_filtered({ force, type: "electric-pole" })) out[key(p)] = builtPole(p)
  return out
}

/**
 * B532 (`p91all` seed 6666666, 8.3-9.4 h): an oil field stood without power for an hour while each repair said "nothing
 * missing": a planned pole counts as there while it is still a ghost. Names the layout's poles that are ghosts, by pole
 * line (the longest three), with their place jobs' status and priority; "" when every one stands. A report only.
 */
export function unbuiltPoles(surface: LuaSurface, faction: FactionState, layout: LayoutState): string {
  const line: Record<number, string> = {}
  for (const p of layout.poles ?? []) line[tkey(p.x, p.y)] = p.line
  const by: Record<string, { n: number; at: string; jobs: string[] }> = {}
  const names: string[] = []
  let total = 0
  for (const g of surface.find_entities_filtered({ force: faction.force, ghost_type: "electric-pole" })) {
    const l = line[key(g)]
    if (l === undefined) continue
    total++
    const id = g.unit_number !== undefined ? faction.ghostJobs[g.unit_number] : undefined
    const job = id !== undefined ? getJob(faction.board, id) : undefined
    const what = job !== undefined ? `${job.status} at priority ${job.priority}` : "no job"
    if (by[l] === undefined) {
      by[l] = { n: 0, at: `${math.floor(g.position.x)},${math.floor(g.position.y)}`, jobs: [] }
      names.push(l)
    }
    const b = by[l]
    b.n++
    if (b.jobs.indexOf(what) < 0) b.jobs.push(what)
  }
  if (total === 0) return ""
  names.sort((a, b) => (by[a].n !== by[b].n ? by[b].n - by[a].n : a < b ? -1 : 1))
  return `; ${total} planned poles are not built yet: ${names.slice(0, 3).map((l) => `${by[l].n} of ${l} from ${by[l].at} (${by[l].jobs.join(", ")})`).join("; ")}`
}

function key(e: LuaEntity): number {
  return tkey(math.floor(e.position.x), math.floor(e.position.y))
}

function builtPole(p: LuaEntity): BuiltPole {
  const c = p.get_wire_connector(defines.wire_connector_id.pole_copper, false)
  const out: BuiltPole = { name: p.name, net: p.electric_network_id ?? 0, wires: c?.connection_count ?? 0 }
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
