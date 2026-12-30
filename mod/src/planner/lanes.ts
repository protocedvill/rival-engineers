// B432 / P147: the lanes of ports nothing feeds yet. Whether a belt can still get to such a port is asked of the router
// itself (`portWayOut`), and the labs' unused science inputs keep a lane of their own in the plan.

import { isLaneReservation, portTag } from "./claim-tags"
import { claimLane, dropLanes } from "./claims"
import { fluidConflicts, fluidRouteMap } from "./fluids"
import { TerrainView, tkey } from "./grid"
import { findModule, isSciencePort, LayoutState, PlacedModule, portOutside } from "./layout"
import type { Port } from "../modules/types"
import { LANE_HOP, laneLeadsOut, pipeLaneGround, portLaneEnd } from "./placement"
import type { LayoutPolicy } from "./policy"
import type { PlanJob } from "./plan"
import { portWayOut, PortWay } from "./router"
import { planTrace, traceEvent } from "./trace"

/** A port's lane a plan closed (the port's tag), and its way out before the plan. */
export interface ClosedLane {
  tag: string
  way: PortWay
}

/** The belt ports of `m` no route uses yet. */
export function openBeltPorts(layout: LayoutState, m: PlacedModule): Port[] {
  return m.def.ports.filter((p) => {
    if (p.kind !== "belt-in" && p.kind !== "belt-out") return false
    const o = portOutside(m, p)
    return layout.routeOcc[tkey(o.x, o.y)] === undefined
  })
}

/**
 * B57, B432: the unused belt ports of `base` a belt could reach there and no longer can in `layout`, with their way out
 * before (`first`: only the first found). The base is searched only for ports closed now.
 */
export function closedLanes(base: LayoutState, layout: LayoutState, terrain: TerrainView, policy: LayoutPolicy, first = false): ClosedLane[] {
  const need = policy.router.laneEscape ?? 0
  const out: ClosedLane[] = []
  if (need <= 0) return out
  for (const was of base.modules) {
    const m = findModule(layout, was.id)
    if (m === undefined) continue
    for (const p of openBeltPorts(layout, m)) {
      if (portWayOut(layout, terrain, policy, m, p, LANE_HOP, need) !== undefined) continue
      const before = was.def.ports.find((q) => q.id === p.id)
      const way = before !== undefined ? portWayOut(base, terrain, policy, was, before, LANE_HOP, need) : undefined
      if (way === undefined) continue
      out.push({ tag: portTag(m.id, p.id), way })
      if (first) return out
    }
  }
  return out
}

/**
 * P147 (user, in-session 2026-12-30): a lab block's science inputs are fed one science at a time, hours apart, and the
 * factory grew over the later ones (B432). Each input nothing feeds yet has a lane out to open ground reserved in the
 * plan: only a belt to that input may use it, others pass under it, and a belt with no other way pushes it aside
 * (`pushLanes`). The lane goes when the input is fed. A growth or removal of the block drops them (`unmarkModule`). This
 * drops what is no longer wanted, a plan's own temporary lanes (`guardLanes`) included, and gives each input without a
 * lane one.
 */
export function settleLanes(layout: LayoutState, terrain: TerrainView, policy: LayoutPolicy): void {
  const need = policy.router.laneEscape ?? 0
  if (need <= 0) return
  const wanted: Record<string, { m: PlacedModule; p: Port }> = {}
  const order: string[] = []
  for (const m of layout.modules) {
    if (!m.def.ports.some((p) => isSciencePort(p))) continue
    for (const p of openBeltPorts(layout, m)) {
      if (!isSciencePort(p)) continue
      const tag = portTag(m.id, p.id)
      wanted[tag] = { m, p }
      order.push(tag)
    }
  }
  const has: Record<string, boolean> = {}
  for (const [, tag] of pairs(layout.reserved)) if (isLaneReservation(tag as string)) has[string.sub(tag as string, 6)] = true
  if (next(has)[0] !== undefined) dropLanes(layout, (port) => wanted[port] === undefined)
  const lay = (tags: string[]): string[] => {
    const none: string[] = []
    for (const tag of tags) {
      const { m, p } = wanted[tag]
      const way = portWayOut(layout, terrain, policy, m, p, LANE_HOP, need)
      if (way !== undefined) claimLane(layout, tag, way.tiles, way.spans)
      else none.push(tag)
    }
    return none
  }
  const missing = lay(order.filter((tag) => has[tag] !== true))
  if (missing.length === 0) return
  // Another input's lane may stand in its only way out, and have others itself: laid again with these first.
  const reserved = { ...layout.reserved }
  const spans = layout.laneSpans !== undefined ? { ...layout.laneSpans } : undefined
  const mine: Record<string, boolean> = {}
  for (const tag of missing) mine[tag] = true
  dropLanes(layout, () => true)
  if (lay([...missing, ...order.filter((tag) => mine[tag] !== true)]).length < missing.length) return
  layout.reserved = reserved
  layout.laneSpans = spans
}

/**
 * B51 / B57: the inputs of module `id` not in `fed` that no belt (by the router, with undergrounds of `reach`) or pipe can
 * reach from `need` steps out.
 */
export function sealedInputs(state: LayoutState, terrain: TerrainView, policy: LayoutPolicy, id: string, fed: Record<string, boolean>, need: number, reach = LANE_HOP): string[] {
  const m = findModule(state, id)
  const out: string[] = []
  if (m === undefined) return out
  const routes = fluidRouteMap(state)
  // A port a belt still stands at is reached.
  const bare = openBeltPorts(state, m)
  for (const p of m.def.ports) {
    if (fed[p.id]) continue
    if (p.kind === "belt-in") {
      if (bare.indexOf(p) >= 0 && portWayOut(state, terrain, policy, m, p, reach, need, false, true) === undefined) out.push(p.id)
    } else if (p.kind === "pipe-in") {
      const g = pipeLaneGround(state, terrain, portTag(m.id, p.id), p.item !== undefined ? fluidConflicts(state, p.item, routes) : {})
      // The pipe check is still the placement's own, judged at its own distance.
      if (!laneLeadsOut(portLaneEnd(m, p), g.free, math.min(need, policy.placement.portEscape ?? need), g.hop)) out.push(p.id)
    }
  }
  return out
}

/** B432: the plan keeping the lanes failed: back to the last complete one, at the end of its routing. */
export function takeUnguarded(job: PlanJob): void {
  const last = job.unguarded!
  const why: string[] = []
  for (const [k, v] of pairs(job.failures)) why.push(`${k}: ${v}`)
  const all = job as unknown as Record<string, unknown>
  for (const key of Object.keys(all)) delete all[key]
  for (const key of Object.keys(last)) all[key] = (last as unknown as Record<string, unknown>)[key]
  job.laneGiven = true
  job.longTried = undefined
  job.phase = "route"
  job.queue = []
  const reason = `B432: the plan that keeps the lanes fails (${why.join("; ")}); the one that closes them is taken`
  ;(job.evidence ??= []).push({ kind: "route", subject: "plan", reason, rip: false, windowScale: 1, expansions: 0 })
  if (planTrace.sink !== undefined) traceEvent(reason)
}
