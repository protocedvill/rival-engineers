import { positionKey } from "../modules/geometry"
// What a layout builds: module entities at their origins plus route entities (belts, underground pairs, splitters,
// side-load blockers), as world entity specs. A splitter tap replaces the tapped route's belt on its first tile.
// Pure: no Factorio globals.

import { worldEntity } from "./world-entity"
import { DX, DY, dirValue, tkey } from "./grid"
import { LayoutState, moduleMargin, moduleTiles, Route, RouteStep, splitterName, stepTier } from "./layout"
import type { PoleId, RouteId } from "../shared/ids"

export interface EntitySpec {
  name: string
  /** Centre, world. */
  x: number
  y: number
  /** Factorio direction (0, 4, 8, 12). */
  dir: number
  recipe?: string
  ioType?: "input" | "output"
  /** Module instance or route id. */
  owner: string
  /** D42: a module buffer chest (its slots are limited when built). */
  buffer?: boolean
  /**
   * B100: what the entity carries, for rebuild diffs: a route's item, or `module:<id>` for a module's entities. A belt
   * that carries something else after a rebuild is picked up and placed again, so its old items go with it.
   */
  carries?: string
}

/** Diff key: an entity stands unchanged only with the same name, place, direction, underground end and carried item. */
export function diffKey(e: EntitySpec): string {
  return string.format("%s@%s:%d:%s:%s", e.name, positionKey(e.x, e.y), e.dir, e.ioType ?? "", e.carries ?? "")
}

/**
 * eff1 seed 11 (9.3-9.7 h): a reworked route's tier upgrade picked up every old belt and placed the new one later, so
 * the line carried nothing until the crew got back to it; science fell to 0 for 25+ game-min while 450 pieces waited.
 * A removed and an added piece that differ only in name (same place, direction, underground end, carried item and entity
 * type, by `typeOf`) are one in-place swap, done like a player's fast-replace: the line keeps running. The rest stays a
 * pick-up and a build.
 */
export function tierSwaps(remove: EntitySpec[], add: EntitySpec[], typeOf: (this: void, name: string) => string | undefined): { swaps: { from: EntitySpec; to: EntitySpec }[]; remove: EntitySpec[]; add: EntitySpec[] } {
  const slot = (e: EntitySpec): string | undefined => {
    const t = typeOf(e.name)
    return t === undefined ? undefined : string.format("%s@%s:%d:%s:%s", t, positionKey(e.x, e.y), e.dir, e.ioType ?? "", e.carries ?? "")
  }
  const wanted: Record<string, number> = {}
  for (const [i, e] of add.entries()) {
    const k = slot(e)
    if (k !== undefined && wanted[k] === undefined) wanted[k] = i
  }
  const swaps: { from: EntitySpec; to: EntitySpec }[] = []
  const paired: Record<number, boolean> = {}
  const rest: EntitySpec[] = []
  for (const e of remove) {
    const k = slot(e)
    const i = k !== undefined ? wanted[k] : undefined
    if (i === undefined || paired[i] || add[i].name === e.name) {
      rest.push(e)
      continue
    }
    paired[i] = true
    swaps.push({ from: e, to: add[i] })
  }
  return { swaps, remove: rest, add: add.filter((_, i) => paired[i] !== true) }
}

/**
 * Pre-soak review: a swap keeps the standing piece's own direction and underground end, so only a piece that already
 * matches the planned one (`from`) may be swapped; a misdirected piece (B52) is picked up and placed as planned.
 */
export function swapMatches(standing: { direction: number; type: string; belt_to_ground_type?: string }, from: EntitySpec): boolean {
  return standing.direction === from.dir && (standing.type !== "underground-belt" || standing.belt_to_ground_type === from.ioType)
}

/** What a rebuild from `before` to `after` picks up and builds (an entity in both, unchanged, stays). */
export function entityDiff(before: EntitySpec[], after: EntitySpec[]): { remove: EntitySpec[]; add: EntitySpec[] } {
  const had: Record<string, boolean> = {}
  for (const e of before) had[diffKey(e)] = true
  const has: Record<string, boolean> = {}
  for (const e of after) has[diffKey(e)] = true
  return { remove: before.filter((e) => !has[diffKey(e)]), add: after.filter((e) => !had[diffKey(e)]) }
}

/**
 * M7c.8: what changes on the routes a rebuild leaves alone (`changed` holds the route ids it rips and lays): a splitter
 * tap laid on one of them replaces that route's belt there, and a tap moved off one gives its belt back. A reroute or
 * growth that diffed only its own routes left the trunk's belt under the new splitter, so the splitter ghost could not
 * be created (fixes-360 seed 11: g101 and g103 "cannot place splitter@574,-25.5", the power plant's coal cut until the
 * next repair picked the belt up as stale), and left a gap where the old splitter stood.
 */
export function bystanderDiff(before: LayoutState, after: LayoutState, changed: Record<string, boolean>): { remove: EntitySpec[]; add: EntitySpec[] } {
  const was = routeEntities(before).filter((e) => !changed[e.owner] && after.routes[e.owner as RouteId] !== undefined)
  const now = routeEntities(after).filter((e) => !changed[e.owner] && before.routes[e.owner as RouteId] !== undefined)
  return entityDiff(was, now)
}

export function moduleEntities(layout: LayoutState): EntitySpec[] {
  const out: EntitySpec[] = []
  for (const m of layout.modules) for (const e of m.def.entities) out.push({ ...worldEntity(e, m.origin, m.id), carries: `module:${m.id}` })
  return out
}

export function routeEntities(layout: LayoutState): EntitySpec[] {
  const parts = routeEntityParts(layout, undefined)
  for (const e of parts.splitters) parts.belts.push(e)
  return parts.belts
}

/**
 * The entities of the routes in `only` (all: undefined), in `routeEntities` order: every belt, underground and pipe
 * (those under a splitter of any route left out), then every splitter. Perf: the other routes are scanned for splitters
 * only, not turned into entity specs.
 */
function routeEntityParts(layout: LayoutState, only: Record<string, boolean> | undefined): { belts: EntitySpec[]; splitters: EntitySpec[] } {
  const out: EntitySpec[] = []
  const splitters: EntitySpec[] = []
  const replaced: Record<number, boolean> = {}
  for (const id of layout.routeOrder) {
    const r = layout.routes[id]
    if (only !== undefined && !only[id]) {
      for (const s of r.steps) if (s.kind === "splitter") replaced[tkey(s.x, s.y)] = true
      if (r.blocker !== undefined && r.blocker.kind === "splitter") replaced[tkey(r.blocker.x, r.blocker.y)] = true
      continue
    }
    const steps = r.blocker ? [...r.steps, r.blocker] : r.steps
    for (const s of steps) {
      if (s.kind === "splitter") {
        splitters.push({ name: splitterName(layout, r, s), x: (s.x + s.x2!) / 2 + 0.5, y: (s.y + s.y2!) / 2 + 0.5, dir: dirValue(s.dir), owner: id, carries: r.item })
        replaced[tkey(s.x, s.y)] = true
        continue
      }
      if (r.fluid !== undefined) {
        out.push(fluidEntity(r, s))
        continue
      }
      const spec: EntitySpec = { name: s.kind === "belt" ? stepTier(r, s).belt : stepTier(r, s).underground, x: s.x + 0.5, y: s.y + 0.5, dir: dirValue(s.dir), owner: id, carries: r.item }
      if (s.kind === "ug-in") spec.ioType = "input"
      if (s.kind === "ug-out") spec.ioType = "output"
      out.push(spec)
    }
  }
  const kept: EntitySpec[] = []
  for (const e of out) if (!replaced[tkey(math.floor(e.x), math.floor(e.y))]) kept.push(e)
  return { belts: kept, splitters }
}

/**
 * B308: tiles where a route outside `own` puts a splitter (a tap or a merge on another route's belt). A plan's build
 * holds the layout copy it planned with; the faction's layout may have tapped the plan's routes since, and the plan's
 * plain belt on such a tile is replaced there.
 */
export function splitterTiles(layout: LayoutState, own: RouteId[]): Record<number, boolean> {
  const skip: Record<string, boolean> = {}
  for (const id of own) skip[id] = true
  const out: Record<number, boolean> = {}
  for (const id of layout.routeOrder) {
    if (skip[id]) continue
    const r = layout.routes[id]
    if (r === undefined) continue
    for (const st of r.steps) if (st.kind === "splitter") out[tkey(st.x, st.y)] = true
    if (r.blocker !== undefined && r.blocker.kind === "splitter") out[tkey(r.blocker.x, r.blocker.y)] = true
  }
  return out
}

/**
 * Perf: `partEntities(layout, { modules: [], routes: [id], poles: [] })` for each of `ids`, by route id, from one pass
 * over the layout (a growth's rip took one pass over every route per route of the group).
 */
export function routeEntitiesById(layout: LayoutState, ids: RouteId[]): Record<string, EntitySpec[]> {
  const want: Record<string, boolean> = {}
  for (const id of ids) want[id] = true
  const parts = routeEntityParts(layout, want)
  const out: Record<string, EntitySpec[]> = {}
  for (const id of ids) out[id] = []
  for (const e of parts.belts) out[e.owner]?.push(e)
  for (const e of parts.splitters) out[e.owner]?.push(e)
  return out
}

/**
 * M7b: the entity of a fluid route step. A pipe-to-ground faces its above-ground side: back against the flow at the
 * entrance, along it at the exit. A pump (two tiles along the flow) faces the flow and sits between its tiles.
 */
function fluidEntity(r: Route, s: RouteStep): EntitySpec {
  const f = r.fluid!
  if (s.kind === "pump") return { name: f.pump, x: s.x + 0.5 + DX[s.dir] / 2, y: s.y + 0.5 + DY[s.dir] / 2, dir: dirValue(s.dir), owner: r.id, carries: f.name }
  if (s.kind === "pipe-ug-in") return { name: f.underground, x: s.x + 0.5, y: s.y + 0.5, dir: dirValue((s.dir + 2) % 4), owner: r.id, carries: f.name }
  if (s.kind === "pipe-ug-out") return { name: f.underground, x: s.x + 0.5, y: s.y + 0.5, dir: dirValue(s.dir), owner: r.id, carries: f.name }
  return { name: f.pipe, x: s.x + 0.5, y: s.y + 0.5, dir: 0, owner: r.id, carries: f.name }
}

/** Which parts of a layout to build (a plan on top of an existing base builds only what it added). */
export interface BuildParts {
  modules: string[]
  routes: RouteId[]
  /** Planned pole ids (layout.poles). */
  poles: PoleId[]
}

/** Every part of a layout. */
export function allParts(layout: LayoutState): BuildParts {
  return { modules: layout.modules.map((m) => m.id), routes: [...layout.routeOrder], poles: (layout.poles ?? []).map((p) => p.id) }
}

/** World entity specs of the listed parts: module entities, route entities (splitters replace tapped belts), poles. */
export function partEntities(layout: LayoutState, parts: BuildParts): EntitySpec[] {
  const out: EntitySpec[] = []
  const mods: Record<string, boolean> = {}
  for (const id of parts.modules) mods[id] = true
  for (const m of layout.modules) if (mods[m.id]) for (const e of m.def.entities) out.push({ ...worldEntity(e, m.origin, m.id), carries: `module:${m.id}` })
  const routes: Record<string, boolean> = {}
  for (const id of parts.routes) routes[id] = true
  if (parts.routes.length > 0) {
    const rp = routeEntityParts(layout, routes)
    for (const e of rp.belts) if (routes[e.owner]) out.push(e)
    for (const e of rp.splitters) if (routes[e.owner]) out.push(e)
  }
  const poles: Record<string, boolean> = {}
  for (const id of parts.poles) poles[id] = true
  for (const p of layout.poles ?? []) if (poles[p.id]) out.push({ name: p.name, x: p.x + 0.5, y: p.y + 0.5, dir: 0, owner: p.line })
  return out
}

/**
 * B645 (`size641` seed 1459426, 278 min): the `specs` a build may still place. A line another goal has dropped meanwhile is
 * no longer in the live `layout`, but its pieces stayed in the lists of a build that was changing it: that placed a dropped
 * branch's splitter, whose open side then filled a coal belt with ore. A piece another line has taken over as it is stays.
 */
export function stillPlanned(layout: LayoutState, specs: EntitySpec[]): EntitySpec[] {
  const gone = (e: EntitySpec): boolean => string.sub(e.owner, 1, 6) === "route:" && layout.routes[e.owner] === undefined
  if (!specs.some((e) => gone(e))) return specs
  const live: Record<string, EntitySpec | undefined> = {}
  for (const e of routeEntities(layout)) live[`${e.name}@${positionKey(e.x, e.y)}`] = e
  const out: EntitySpec[] = []
  for (const e of specs) {
    const heir = gone(e) ? live[`${e.name}@${positionKey(e.x, e.y)}`] : e
    if (heir !== undefined && heir.dir === e.dir && heir.ioType === e.ioType) out.push(heir)
  }
  return out
}

/** The tiles the listed parts build on (footprints, route tiles, pole tiles). */
export function partTiles(layout: LayoutState, parts: BuildParts): number[] {
  const out: number[] = []
  const seen: Record<number, boolean> = {}
  const add = (k: number): void => {
    if (seen[k]) return
    seen[k] = true
    out.push(k)
  }
  const mods: Record<string, boolean> = {}
  for (const id of parts.modules) mods[id] = true
  for (const m of layout.modules) if (mods[m.id]) for (const k of moduleTiles(m)) add(k)
  for (const id of parts.routes) for (const k of layout.routes[id]?.tiles ?? []) add(k)
  const poles: Record<string, boolean> = {}
  for (const id of parts.poles) poles[id] = true
  for (const p of layout.poles ?? []) if (poles[p.id]) add(tkey(p.x, p.y))
  return out
}

/**
 * What the factory keeps the bootstrap off (`brain.reserved`): every tile the layout builds on plus a one-tile margin
 * around each module. Recomputed from the layout whenever the layout gives up ground (M6a.2: a growth that rerouted a
 * route left its old tiles reserved, and later plans saw them as the faction's own entities; seed 11's labs port was
 * walled in by them).
 */
export function factoryReserveTiles(layout: LayoutState): number[] {
  const out = layoutTiles(layout)
  const seen: Record<number, boolean> = {}
  for (const k of out) seen[k] = true
  // D52 (3): mining outposts' room to grow too (the bootstrap and other factions keep off it).
  for (const [k] of pairs(layout.mine ?? {})) {
    if (seen[k as number]) continue
    seen[k as number] = true
    out.push(k as number)
  }
  for (const m of layout.modules) {
    for (const k of moduleMargin(m)) {
      if (seen[k]) continue
      seen[k] = true
      out.push(k)
    }
  }
  return out
}

/** Every tile the layout builds on (footprints, route tiles, splitter tiles): where trees and rocks must go. */
export function layoutTiles(layout: LayoutState): number[] {
  const out: number[] = []
  const seen: Record<number, boolean> = {}
  const add = (k: number): void => {
    if (seen[k]) return
    seen[k] = true
    out.push(k)
  }
  for (const m of layout.modules) for (const k of moduleTiles(m)) add(k)
  for (const id of layout.routeOrder) for (const k of layout.routes[id].tiles) add(k)
  for (const p of layout.poles ?? []) add(tkey(p.x, p.y))
  return out
}
