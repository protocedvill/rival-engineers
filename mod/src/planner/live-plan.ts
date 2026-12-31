// B646 (user, in-session 2026-12-31): a faction has one plan. A plan made on a copy of the layout becomes the faction's when
// it is adopted; the builds still under way kept the copy they were planned on, for up to three game-hours. They then placed
// what that said: a belt turned since, or a slow splitter where a goal that made the line faster had put a fast one's ghost,
// which rejected the whole build (`size641` seed 3891760: five builds in 21 game-min).

import type { RouteId } from "../shared/ids"
import type { FactoryState } from "../strategy/factory-state"
import { EntitySpec, partEntities, routeEntities } from "./build-list"
import type { LayoutState } from "./layout"
import { positionKey } from "../modules/geometry"

/**
 * Points every build under way at the plan of `f`, after a new one was adopted. Poles the new plan took from them are found
 * in their old copy, so `dropPolesFromBuilding` goes first.
 */
export function followPlan(f: FactoryState): void {
  const layout = f.layout
  for (const g of f.goals) {
    const entry = g.plan !== undefined ? storage.planner?.entries[g.plan] : undefined
    const b = entry?.build
    if (entry?.job === undefined || b === undefined || entry.job.layout === layout) continue
    const gone = b.parts?.routes.filter((r: RouteId) => layout.routes[r] === undefined) ?? []
    if (gone.length > 0) {
      // B645: a line that left the plan is not built, but for the pieces another line took over.
      if (b.ghosts === undefined) b.extraAdd = [...(b.extraAdd ?? []), ...partEntities(entry.job.layout, { modules: [], routes: gone, poles: [] })]
      b.parts!.routes = b.parts!.routes.filter((r: RouteId) => layout.routes[r] !== undefined)
    }
    entry.job.layout = layout
    b.linesOf = undefined
  }
}

/**
 * B645, B646: the line pieces of `specs` as `layout` has them now: at the same spot, whatever line, direction and tier it has
 * there. A spot it has no piece on any more is left out: another goal's splitter covers it, or the line is gone (`size641` seed
 * 1459426, 278 min: a dropped branch's splitter was placed all the same, and its open side filled a coal belt with ore).
 */
export function asPlanned(layout: LayoutState, specs: EntitySpec[]): EntitySpec[] {
  const isLine = (e: EntitySpec): boolean => string.sub(e.owner, 1, 6) === "route:"
  if (!specs.some((e) => isLine(e))) return specs
  const now: Record<string, EntitySpec | undefined> = {}
  for (const e of routeEntities(layout)) now[positionKey(e.x, e.y)] = e
  const out: EntitySpec[] = []
  const seen: Record<string, boolean> = {}
  for (const e of specs) {
    const key = positionKey(e.x, e.y)
    const spec = isLine(e) ? now[key] : e
    if (spec === undefined || (isLine(e) && seen[key])) continue
    if (isLine(e)) seen[key] = true
    out.push(spec)
  }
  return out
}
