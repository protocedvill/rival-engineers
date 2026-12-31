// Build conflicts (M5a.2): a faction's planned parts (modules, routes, poles) checked against the world. A planned
// entity that is neither built nor a ghost of the faction is missing; a missing one, or a ghost, whose ground holds an
// entity of another force (another faction's building or ghost, a player's) is in conflict. The faction's brain
// (strategy/goal-build.ts) then reroutes conflicting routes (reroute.ts) or gives up a conflicting module's location
// (`abandonParts`), and the crew picks up what became useless, like a player deconstructing.

import { BELT_PIECES, isBelt, isDirected, isLine, isPipe, LINE_PIECES, PIPE_PIECES } from "../world/line-pieces"
import { isPassing } from "../world/passing"
import { LuaEntity, LuaSurface } from "factorio:runtime"
import { addClearJob, addPlaceJob, addUpgradeJob, claimClearJob, clearJobFor, FORCE_PREFIX } from "../jobs/faction"
import { activeChanges, activeOfKind, failJob, getJob } from "../jobs/board"
import { FactionState } from "../jobs/types"
import { prototypeFacts } from "../modules/prototype-facts"
import { registerBuffer } from "../modules/buffers"
import { ownGhostAt } from "../modules/stamp"
import { foreignEntitiesOn } from "../world/claims"
import { allParts, BuildParts, entityDiff, EntitySpec, partEntities, partTiles, routeEntities } from "./build-list"
import type { JobId, RouteId } from "../shared/ids"
import { ccw, DX, DY, keyX, keyY, tkey, Vec } from "./grid"
import { dependentRoutes, findModule, findPort, innerFork, LayoutState, portOutside, portTile, pumpPoleLine, removeModule, ripRoute, Route } from "./layout"
import { keepBridges, rehomeKeptPoles, removePoleLines, removePoles } from "./power"
import { destroyEntity, markDirty } from "./terrain"
import { findEntities } from "../work"
import { recordDiagnostic } from "../diagnostic-events"
import { cache as registerCache } from "../cache-registry"

export interface PartConflict {
  kind: "route" | "module" | "pole"
  /** Route id, module id or pole line id. */
  id: string
  /** What stands in the way (name, force, position). */
  blocker: string
  at: Vec
}

export interface BuildCheck {
  /** Planned entities with neither a built entity nor a ghost of the faction. */
  missing: EntitySpec[]
  /** Parts with a missing entity or a ghost blocked by another force's entity (one per part). */
  conflicts: PartConflict[]
  /**
   * B52: planned belts, undergrounds, splitters and inserters whose own entity of that name stands there facing another
   * way (another goal's stale copy of a rerouted route turned it): pick it up, then place the planned one.
   */
  misdirected: { spec: EntitySpec; entity: LuaEntity }[]
  /**
   * B56: planned route pieces with no own entity or ghost, standing on the faction's own belt pieces of another kind
   * or place (an older copy of a rerouted connection): the ghost can't be created over them. Pick them up, then place.
   */
  stale: { spec: EntitySpec; entities: LuaEntity[] }[]
  /**
   * B95: the faction's own undergrounds between a route's underground pair, on its line and facing its flow: the
   * entrance pairs with the nearest such exit, so the route's items surface there (sweep 3e1c4d7 seed 4819313: an old
   * route's underground between a new pair's ends; 2/s of ore made, none arriving, "nothing missing"). Pick them up.
   */
  intruders: LuaEntity[]
  /** M7c.8: with a faction given, the `missing` entities that stand as its ghost with no job to build it. */
  orphans: EntitySpec[]
}

/** True when `ghost` has a place job that can still build it (not failed, done or gone). */
function ghostHasJob(faction: FactionState, ghost: LuaEntity): boolean {
  const id = faction.ghostJobs[ghost.unit_number!]
  if (id === undefined) return false
  const j = getJob(faction.board, id)
  return j !== undefined && j.status !== "failed" && j.status !== "done"
}

/**
 * B573: the pipes beside planned pipe `e` that wait for pick-up. A pipe joins whatever pipe stands beside it, so one laid
 * now would join the ends of an old line. Every stamp waits until they are gone: plans, growths and repairs.
 */
export function leavingPipesBeside(surface: LuaSurface, faction: FactionState, e: EntitySpec): LuaEntity[] {
  if (!isPipe(prototypes.entity[e.name]?.type)) return []
  const out: LuaEntity[] = []
  for (const k of specTiles(e)) for (let d = 0; d < 4; d++) {
    const x = keyX(k) + DX[d] + 0.5
    const y = keyY(k) + DY[d] + 0.5
    for (const p of findEntities(surface, { position: { x, y }, type: PIPE_PIECES, force: faction.force })) if (clearJobFor(faction, p) !== undefined) out.push(p)
  }
  return out
}

/**
 * B56: the faction's own belts, undergrounds and splitters on `e`'s tiles that are not `e` itself (seed 3333: a reroute
 * planned an underground exit where the old copy's belt still stood, so its ghost was never created and the coal never
 * arrived; repairs failed on the same ghost forever).
 * M7c.8: pipes too (seed 11, minute 780: an older copy of a water route left a pipe-to-ground facing west where the new
 * route's exit goes; the new entrance connected to nothing and the sulfur plant had no water for an hour, "nothing missing").
 */
export function staleBeltsUnder(surface: LuaSurface, force: string, e: EntitySpec): LuaEntity[] {
  const out: LuaEntity[] = []
  const seen: Record<number, boolean> = {}
  const swaps = pendingSwaps(force)
  for (const k of specTiles(e)) {
    const x = keyX(k)
    const y = keyY(k)
    for (const b of findEntities(surface, { area: { left_top: { x: x + 0.05, y: y + 0.05 }, right_bottom: { x: x + 0.95, y: y + 0.95 } }, type: LINE_PIECES, force })) {
      if (b.unit_number === undefined || seen[b.unit_number]) continue
      seen[b.unit_number] = true
      // The planned piece itself (B52's misdirected check handles a wrong direction of the same name).
      if (b.name === e.name && b.position.x === e.x && b.position.y === e.y) continue
      // B381: the piece an open swap is turning into the planned one (a tier rework's yellow belt waiting for its fast
      // belt) is that piece on its way, not stale.
      if (swappingInto(swaps, b, e)) continue
      out.push(b)
    }
  }
  return out
}

/**
 * B381 (`fx4` seed 555555, 6.6-8.3 h): goal g90 reworked mine n46's eight ore routes to fast belts with 665 in-place swaps
 * (upgrade jobs) while fast belts were scarce. The layout said fast; the ground was still mostly yellow. Repair g101 read
 * the yellow belts under the layout's fast specs as stale and picked them up, cutting the live iron trunk; rebuilding it
 * needed belts made from the iron that no longer arrived, and science stayed near 0 for 5 game-hours. Every stale or
 * missing check now treats a piece with an open swap into the planned piece as that piece.
 */
// Review: keyed by the boards' change count, not the tick (swaps added or ended earlier in the same tick count at once).
// Derived data only (rebuilt after a load).
const swapCache = registerCache("conflicts.swapCache", new LuaTable<string, { epoch: number; into: Record<number, string> }>())

/** B381: open in-place swaps of the faction owning `force`: the name each piece (by unit number) is becoming. */
export function pendingSwaps(force: string): Record<number, string> {
  const c = swapCache.get(force)
  const epoch = activeChanges()
  if (c !== undefined && c.epoch === epoch) return c.into
  const into: Record<number, string> = {}
  for (const [, f] of pairs(storage.factions ?? {})) {
    if (f.force !== force) continue
    for (const id of activeOfKind(f.board, "upgrade")) {
      const j = f.board.jobs[id]
      if (j === undefined || j.status === "done" || j.status === "failed" || j.payload.kind !== "upgrade" || !j.payload.target.valid) continue
      const n = j.payload.target.unit_number
      if (n !== undefined) into[n] = j.payload.name
      const other = j.payload.pair
      if (other !== undefined && other.valid && other.unit_number !== undefined) into[other.unit_number] = j.payload.name
    }
  }
  swapCache.set(force, { epoch, into })
  return into
}

/** B381: whether `b` has an open swap into the piece `e` plans at its position (same facing for directed pieces). */
function swappingInto(swaps: Record<number, string>, b: LuaEntity, e: EntitySpec): boolean {
  if (b.unit_number === undefined || swaps[b.unit_number] !== e.name) return false
  if (b.position.x !== e.x || b.position.y !== e.y) return false
  if (b.supports_direction && b.direction !== e.dir) return false
  return e.ioType === undefined || b.type !== "underground-belt" || b.belt_to_ground_type === e.ioType
}

/**
 * Entity types whose direction carries the plan (a belt's flow, an inserter's pickup side; M7c.8: the side a
 * pipe-to-ground goes underground, a pump's flow).
 */
const directed = (type: string): boolean => type === "inserter" || isDirected(type)

/** B52: an own entity of `e`'s name at its position that faces another way (or is the other underground end). */
function ownMisdirected(surface: LuaSurface, force: string, e: EntitySpec): LuaEntity | undefined {
  const found = findEntities(surface, { name: e.name, position: { x: e.x, y: e.y }, force, limit: 1 })[0]
  if (found === undefined || !directed(found.type)) return undefined
  if (found.direction !== e.dir) return found
  if (e.ioType !== undefined && found.type === "underground-belt" && found.belt_to_ground_type !== e.ioType) return found
  return undefined
}

/** Tile keys under an entity spec (its prototype's footprint at its direction). */
export function specTiles(e: EntitySpec): number[] {
  const p = prototypes.entity[e.name]
  let w = p?.tile_width ?? 1
  let h = p?.tile_height ?? 1
  if (e.dir === 4 || e.dir === 12) [w, h] = [h, w]
  const x0 = math.floor(e.x - w / 2 + 0.01)
  const y0 = math.floor(e.y - h / 2 + 0.01)
  const out: number[] = []
  for (let x = x0; x < x0 + w; x++) for (let y = y0; y < y0 + h; y++) out.push(tkey(x, y))
  return out
}

/**
 * fx1 seed 11 (g79 → g87, 7-8 h): a D82 upgrade whose rollback restore gave up left 4 fast belts in a module laid out
 * with yellow ones; every repair then picked the faster belts up to place slower ones and got stuck ("blocked: stale; at:
 * fast-transport-belt", 10 rounds). A better tier (the spec's `next_upgrade` chain) standing where a piece is planned,
 * facing the same way and (an underground) the same end, is that piece, built. One facing another way is not: it stays
 * stale and is picked up (pre-soak review D1: B52's misdirected check looks the spec's own name up only).
 * Prototypes are fixed for a session, so the cache is not game state (§5.6).
 */
const tierChains: Record<string, string[]> = registerCache("conflicts.tierChains", {})
function betterTiers(name: string): string[] {
  const known = tierChains[name]
  if (known !== undefined) return known
  const out: string[] = []
  const base = prototypes.entity[name]
  let next = base?.next_upgrade
  while (next !== undefined && next.name !== name && out.indexOf(next.name) < 0 && next.type === base!.type && next.tile_width === base!.tile_width && next.tile_height === base!.tile_height) {
    out.push(next.name)
    next = next.next_upgrade
  }
  tierChains[name] = out
  return out
}

function ownBuilt(surface: LuaSurface, force: string, e: EntitySpec): LuaEntity | undefined {
  const exact = findEntities(surface, { name: e.name, position: { x: e.x, y: e.y }, force, limit: 1 })[0]
  if (exact !== undefined) return exact
  const better = betterTiers(e.name)
  for (const b of better.length > 0 ? findEntities(surface, { name: better, position: { x: e.x, y: e.y }, force }) : []) {
    if (b.position.x !== e.x || b.position.y !== e.y) continue
    if (keyDir(b.name, b.direction) !== keyDir(e.name, e.dir)) continue
    if (b.type === "underground-belt" && e.ioType !== undefined && b.belt_to_ground_type !== e.ioType) continue
    return b
  }
  // B381: a piece an open swap is turning into this one is it, on its way (neither missing nor stale). Only belt pieces
  // are swapped by tier reworks (review: skip the extra lookup for everything else).
  if (!isBelt(prototypes.entity[e.name]?.type)) return undefined
  const swaps = pendingSwaps(force)
  if (next(swaps)[0] === undefined) return undefined
  for (const b of findEntities(surface, { position: { x: e.x, y: e.y }, type: LINE_PIECES, force })) if (swappingInto(swaps, b, e)) return b
  return undefined
}

function ownGhost(surface: LuaSurface, force: string, e: EntitySpec): LuaEntity | undefined {
  // B150/B144: a ghost of the same entity facing another way is an orphan, not the planned piece. Matching only the
  // name adopted it and its place job built a belt that carried nothing to the port.
  return ownGhostAt(surface, force, e.name, { x: e.x, y: e.y }, e.dir)
}

/** Any own ghost of the entity's name at its tile, whatever it faces (removing a piece). */
function ownGhostAny(surface: LuaSurface, force: string, e: EntitySpec): LuaEntity | undefined {
  return findEntities(surface, { ghost_name: e.name, position: { x: e.x, y: e.y }, force, limit: 1 })[0]
}

/**
 * The direction a key names: 0 for an entity that cannot face any way. B179 (m7-fresh6 seeds 11 and 44444): a rotated
 * module's poles are specs facing east or south, but a pole ghost reads back facing north, so every pole ghost of such a
 * module missed its own planned key. The next build stamping its tile reported it "ORPHAN GHOST", deleted it and placed
 * the same pole again.
 */
function keyDir(name: string, dir: number | undefined): number {
  return prototypes.entity[name]?.supports_direction === false ? 0 : (dir ?? 0)
}

/** Key of a planned entity: name, tile and direction (and underground end). */
export function specKey(e: EntitySpec): string {
  // Tile coordinates, like `ghostKey`: an entity spec is centred on .5, a ghost reads back with the same centre but
  // `position.x` is a float; both keys must name the tile.
  return `${e.name}@${math.floor(e.x)},${math.floor(e.y)}@${keyDir(e.name, e.dir)}@${e.ioType ?? ""}`
}

/** The tile key part a ghost would have as a planned spec (its direction and underground end included). */
export function ghostKey(gh: LuaEntity): string {
  // `belt_to_ground_type` errors on any entity that is not an underground belt. By type, not name: a fast underground's
  // ghost missed its own planned key and was removed as an orphan (B417, nx14 seed 222).
  const io = gh.ghost_type === "underground-belt" ? gh.belt_to_ground_type : undefined
  const name = gh.ghost_name ?? gh.name
  return `${name}@${math.floor(gh.position.x)},${math.floor(gh.position.y)}@${keyDir(name, gh.direction)}@${io === "input" || io === "output" ? io : ""}`
}

/** Every entity the live layout plans, keyed by `specKey`. */
export function plannedSpecKeys(layout: LayoutState): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const e of partEntities(layout, allParts(layout))) out[specKey(e)] = true
  return out
}

/**
 * Review fix (risk 8): what *any* live plan of the faction plans, not only the layout a caller holds. A plan job's
 * layout is a copy of the base taken when it was planned; a goal adopted later (or a growth/repair that changed the
 * faction layout directly) is missing from it, and its ghosts on this plan's tiles would read as orphans. The union of
 * `layout`, the faction's persistent layout and every live plan entry's layout is what "planned" means.
 */
export function livePlannedKeys(faction: FactionState, layout: LayoutState): Record<string, boolean> {
  const layouts: LayoutState[] = [layout]
  const base = storage.factories?.[faction.name]?.layout
  if (base !== undefined && layouts.indexOf(base) < 0) layouts.push(base)
  const planner = storage.planner
  if (planner !== undefined) {
    for (const id of planner.order) {
      const entry = planner.entries[id]
      const l = entry?.job?.layout
      if (entry === undefined || l === undefined || entry.faction !== faction.name || layouts.indexOf(l) >= 0) continue
      layouts.push(l)
    }
  }
  const out: Record<string, boolean> = {}
  for (const l of layouts) for (const [k] of pairs(plannedSpecKeys(l))) out[k as string] = true
  return out
}

/**
 * The planned-key map, built on first use (most stamps meet no foreign ghost and never need it). Building it walks every
 * live layout (~0.6 s in game on a late base): calls that run back to back with no layout change in between share one.
 */
export function lazyPlanned(faction: FactionState, layout: LayoutState): (this: void) => Record<string, boolean> {
  let planned: Record<string, boolean> | undefined
  return () => (planned ??= livePlannedKeys(faction, layout))
}

/** Own ghosts whose bounding box covers tile `k` (a multi-tile ghost centred on another tile included). */
function ghostsOnTile(surface: LuaSurface, force: string, k: number): LuaEntity[] {
  const x = keyX(k)
  const y = keyY(k)
  return findEntities(surface, { area: { left_top: { x: x + 0.05, y: y + 0.05 }, right_bottom: { x: x + 0.95, y: y + 0.95 } }, type: "entity-ghost", force })
}

/**
 * Review fix (the user: orphans must not be swept silently): an own ghost no live plan owns is removed **and reported**.
 * The build cannot stamp over it (creating a ghost over another removes it), so it must go, but each one is a leak
 * somewhere upstream: an abandoned part whose world piece was not taken with it. The alert names the ghost and where it
 * was found, and a `planner` diagnostic (`orphan-ghost`) counts them for telemetry.
 */
function removeOrphanGhost(faction: FactionState, gh: LuaEntity, where: string): void {
  const unit = gh.unit_number
  const name = gh.ghost_name ?? gh.name
  const x = gh.position.x
  const y = gh.position.y
  const job = unit !== undefined ? faction.ghostJobs[unit] : undefined
  log(`[rival-engineers] ORPHAN GHOST faction ${faction.name}: ${name} at ${x},${y} (dir ${gh.direction}${job !== undefined ? `, job ${job}` : ", no job"}) on ${where}: no live plan owns it; removed. This is a leak: a removed plan part left its ghost behind.`)
  recordDiagnostic(faction, { tick: game.tick, kind: "planner", decision: "orphan-ghost", reason: where, data: { name, x, y, job } })
  destroyEntity(gh)
  if (unit !== undefined) delete faction.ghostJobs[unit]
}

/** B144: remove (and report) the faction's own ghosts on `specs`' tiles that no live plan owns (a failed add's retry). */
export function sweepOrphanGhostsAt(surface: LuaSurface, faction: FactionState, layout: LayoutState, specs: EntitySpec[], where = "a build's tiles", plannedKeys?: (this: void) => Record<string, boolean>): number {
  const planned = plannedKeys ?? lazyPlanned(faction, layout)
  const seen: Record<number, boolean> = {}
  let swept = 0
  for (const e of specs) {
    const want = specKey(e)
    for (const k of specTiles(e)) {
      for (const gh of ghostsOnTile(surface, faction.force, k)) {
        if (gh.unit_number === undefined || seen[gh.unit_number]) continue
        const gkey = ghostKey(gh)
        if (gkey === want || planned()[gkey] === true) continue
        seen[gh.unit_number] = true
        removeOrphanGhost(faction, gh, where)
        swept++
      }
    }
  }
  return swept
}

/** Two planned entities of different kinds/directions on one tile (a plan that cannot stand as written). */
export function overlappingSpecs(specs: EntitySpec[]): { a: EntitySpec; b: EntitySpec; tile: Vec }[] {
  const owner: Record<number, EntitySpec> = {}
  const out: { a: EntitySpec; b: EntitySpec; tile: Vec }[] = []
  for (const e of specs) {
    const key = specKey(e)
    let clash = false
    for (const k of specTiles(e)) {
      const prev = owner[k]
      if (prev !== undefined && specKey(prev) !== key) clash = true
      else if (prev === undefined) owner[k] = e
    }
    if (clash) {
      // Report against the first tile's owner (the caller only needs one tile and the two specs).
      for (const k of specTiles(e)) if (owner[k] !== undefined && specKey(owner[k]) !== key) {
        out.push({ a: owner[k], b: e, tile: { x: keyX(k), y: keyY(k) } })
        break
      }
    }
  }
  return out
}

/**
 * B144 preflight, before any ghost is created: a script-created ghost on a tile **removes** the ghost already there
 * (CLAUDE.md), so a different ghost must be found first, not after a failed create.
 *
 * - two planned pieces on one tile (`overlappingSpecs`) block the later one;
 * - an own ghost that a live plan owns (another goal's piece) blocks this spec: creating over it would delete it;
 * - an own ghost no live plan owns is an orphan: removed and reported (`removeOrphanGhost`).
 *
 * Every ghost whose box covers a spec tile counts (review fix, risk 7: a multi-tile ghost centred on a neighbouring
 * tile was skipped and then deleted by the create). Built entities are not checked here (`ghostBlockerKind` does).
 */
export function preflightSpecs(surface: LuaSurface, faction: FactionState, layout: LayoutState, specs: EntitySpec[], where = "a build's tiles", plannedKeys?: (this: void) => Record<string, boolean>): { blocked: Record<string, { reason: string; at: Vec }>; swept: number } {
  const planned = plannedKeys ?? lazyPlanned(faction, layout)
  const blocked: Record<string, { reason: string; at: Vec }> = {}
  const overlaps = overlappingSpecs(specs)
  for (const o of overlaps) blocked[specKey(o.b)] = { reason: `overlap with ${o.a.name} at ${o.tile.x},${o.tile.y}`, at: o.tile }
  let swept = 0
  const gone: Record<number, boolean> = {}
  for (const e of specs) {
    const key = specKey(e)
    if (blocked[key] !== undefined) continue
    for (const k of specTiles(e)) {
      for (const gh of ghostsOnTile(surface, faction.force, k)) {
        if (gh.unit_number === undefined || gone[gh.unit_number]) continue
        const gkey = ghostKey(gh)
        if (gkey === key) continue
        if (planned()[gkey] === true) {
          blocked[key] = { reason: `${gh.ghost_name} ghost is another planned piece at ${keyX(k)},${keyY(k)}`, at: { x: keyX(k), y: keyY(k) } }
          break
        }
        gone[gh.unit_number] = true
        removeOrphanGhost(faction, gh, where)
        swept++
      }
      if (blocked[key] !== undefined) break
    }
  }
  return { blocked, swept }
}

export type GhostBlockerKind = "orphan" | "stale" | "planned" | "foreign" | "structure" | "none"

/**
 * B144: what stands on a failed spec's tiles. `orphan` (an own ghost no live plan owns) and `stale` (an own belt
 * piece the plan does not want there) can be removed locally and the spec retried. `planned` (another planned piece
 * already stands there: an overlap inside the plan's own add list), `foreign` (another force) and `structure` (an own
 * module or machine) cannot: the plan itself is wrong for this ground. `plannedKeys` may be passed in (one lazily built
 * map for many specs: review fix, risk 6); it defaults to every live plan's keys, built only if a blocker is found.
 */
export function ghostBlockerKind(surface: LuaSurface, faction: FactionState, layout: LayoutState, e: EntitySpec, plannedKeys?: (this: void) => Record<string, boolean>): { kind: GhostBlockerKind; at: Vec; blocker?: string } {
  const planned = plannedKeys ?? lazyPlanned(faction, layout)
  const want = specKey(e)
  for (const k of specTiles(e)) {
    const x = keyX(k)
    const y = keyY(k)
    const area = { left_top: { x: x + 0.05, y: y + 0.05 }, right_bottom: { x: x + 0.95, y: y + 0.95 } }
    for (const gh of ghostsOnTile(surface, faction.force, k)) {
      const key = ghostKey(gh)
      if (key === want) continue
      return planned()[key] === true
        ? { kind: "planned", at: { x, y }, blocker: `${gh.ghost_name} ghost` }
        : { kind: "orphan", at: { x, y }, blocker: `${gh.ghost_name} ghost` }
    }
    const foreign = foreignEntitiesOn(surface, faction.force, [k])
    if (foreign.length > 0) return { kind: "foreign", at: { x, y }, blocker: `${foreign[0].name} of ${foreign[0].force.name}` }
    for (const b of findEntities(surface, { area, force: faction.force })) {
      // B411, B512: a driven car or a robot passes through, like a member.
      if (b.type === "entity-ghost" || isPassing(b)) continue
      // B382 (fx4 seed 11, 10.1 h): a tap's splitter replaces the tapped route's belt (layout.ts). An older live plan's
      // layout copy still lists that belt, so it read as planned, the blocker as "none", and repair g167 retried 10 rounds
      // and gave up while n51's coal stayed cut. A splitter never shares its footprint with a belt of its own direction.
      // Review: only for a splitter the faction's current layout plans (an older copy's tap, since dropped, must not cut
      // the live belt).
      if (b.type === "transport-belt" && prototypes.entity[e.name]?.type === "splitter" && b.direction === e.dir && currentlyPlanned(faction, e)) return { kind: "stale", at: { x, y }, blocker: b.name }
      // Keyed by the entity's own centre tile (a multi-tile machine covering this tile from a neighbour counts too).
      const bx = math.floor(b.position.x)
      const by = math.floor(b.position.y)
      const key = `${b.name}@${bx},${by}@${keyDir(b.name, b.direction)}@${b.type === "underground-belt" ? b.belt_to_ground_type : ""}`
      if (planned()[key] === true) {
        // B410: only an older plan's layout copy still lists it (the B382 case for every route piece).
        if (isLine(b.type) && replacedInLayout(faction, e, b, key)) return { kind: "stale", at: { x, y }, blocker: b.name }
        continue
      }
      // B345: a retired bootstrap site's machine is being picked up (its retire job, or the build's own clear job via
      // `evictSites`): retryable like a stale belt, not a reason to reject the build.
      return { kind: isLine(b.type) || retiredSitePart(faction, b) ? "stale" : "structure", at: { x, y }, blocker: b.name }
    }
  }
  return { kind: "none", at: { x: math.floor(e.x), y: math.floor(e.y) } }
}

/** B382: whether the faction's current layout plans route piece `e` (true when the faction has no factory layout). */
function currentlyPlanned(faction: FactionState, e: EntitySpec): boolean {
  const layout = storage.factories?.[faction.name]?.layout
  if (layout === undefined) return true
  const routes: RouteId[] = []
  for (const [id] of pairs(layout.routes)) routes.push(id as RouteId)
  const want = specKey(e)
  for (const p of partEntities(layout, { modules: [], routes, poles: [] })) if (specKey(p) === want) return true
  return false
}

/**
 * B410 (`rx12` seed 3891760, 11.4 h): the faction's current layout plans route piece `e` where the piece `b` (spec key
 * `key`) stands, and `b` nowhere. Mine growth g93 changed a trunk belt into an underground end; growth g101, still
 * building, held an older layout copy with the belt, so the belt read as planned for 9 rounds ("blocked: none"), and the
 * mine's 727 new pieces were given up over one.
 */
function replacedInLayout(faction: FactionState, e: EntitySpec, b: LuaEntity, key: string): boolean {
  if (b.position.x === e.x && b.position.y === e.y) {
    // The same piece turned round is B52's (`ownMisdirected`); a slower tier of the same piece is swapped, not picked up.
    if (b.name === e.name) return false
    if (keyDir(b.name, b.direction) === keyDir(e.name, e.dir) && betterTiers(b.name).indexOf(e.name) >= 0) return false
  }
  const layout = storage.factories?.[faction.name]?.layout
  if (layout === undefined || layout.routes[e.owner as RouteId] === undefined) return false
  const routes: RouteId[] = []
  for (const [id] of pairs(layout.routes)) routes.push(id as RouteId)
  const want = specKey(e)
  let wanted = false
  // Every route, not only `e`'s: another route's tap splitter may be what stands there, or cover `e` itself.
  for (const p of partEntities(layout, { modules: [], routes, poles: [] })) {
    const pk = specKey(p)
    if (pk === key) return false
    if (pk === want) wanted = true
  }
  return wanted
}

/** B345: `e` is a standing part of one of the faction's retired or failed bootstrap sites (picked up in time). */
function retiredSitePart(faction: FactionState, e: LuaEntity): boolean {
  const id = e.unit_number
  if (id === undefined) return false
  for (const site of faction.brain?.sites ?? []) {
    if (site.status !== "retired" && site.status !== "failed") continue
    for (const part of site.parts) if (part.built !== undefined && part.built.valid && part.built.unit_number === id) return true
  }
  return false
}

/**
 * B144: whether failed ghosts include a blocker a retry cannot clear. `orphan`/`stale` are retryable (the sweep or the
 * crew's clear jobs remove them); everything else means this plan is wrong for the ground and should be rejected.
 */
export function hardGhostFailure(surface: LuaSurface, faction: FactionState, layout: LayoutState, specs: EntitySpec[], plannedKeys?: (this: void) => Record<string, boolean>): { reason: string; tiles: Vec[]; /** B407: no blocker found for any of them. */ unnamed: boolean } | undefined {
  const tiles: Vec[] = []
  const reasons: string[] = []
  let hard = false
  let unnamed = true
  // Review fix (risk 6): one planned-key map for every failed spec (it was rebuilt over the whole layout per spec).
  const planned = plannedKeys ?? lazyPlanned(faction, layout)
  for (const e of specs) {
    const b = ghostBlockerKind(surface, faction, layout, e, planned)
    if (b.kind === "orphan" || b.kind === "stale") continue
    // A route piece with no blocker the engine names is not a bad site: B142 reroutes those routes around the failing
    // tiles (g192: 2 route belts with no blocker rejected a 21-module plan and dropped its 45 routes).
    if (b.kind === "none" && layout.routes[e.owner] !== undefined) continue
    hard = true
    if (b.kind !== "none") unnamed = false
    tiles.push(b.at)
    reasons.push(b.kind === "none" ? `no blocker found for ${e.name} at ${b.at.x},${b.at.y} (terrain? there: ${standingOn(surface, e)})` : `${b.kind} ${b.blocker ?? "blocked"} at ${b.at.x},${b.at.y}`)
  }
  return hard ? { reason: reasons.slice(0, 4).join("; "), tiles, unnamed } : undefined
}

/** B407: what covers the tiles of `e`, any type and force, for the log line of a ghost with no known blocker. */
function standingOn(surface: LuaSurface, e: EntitySpec): string {
  const out: string[] = []
  for (const k of specTiles(e)) {
    const x = keyX(k)
    const y = keyY(k)
    const tile = surface.get_tile(x, y)
    out.push(tile.valid ? tile.name : "no tile")
    for (const b of findEntities(surface, { area: { left_top: { x, y }, right_bottom: { x: x + 1, y: y + 1 } } })) out.push(`${b.name}@${b.position.x},${b.position.y}`)
  }
  return out.slice(0, 6).join(" ")
}

function partKind(layout: LayoutState, owner: string): PartConflict["kind"] {
  if (layout.routes[owner] !== undefined) return "route"
  if (findModule(layout, owner) !== undefined) return "module"
  return "pole"
}

/** B144: every own belt piece under `specs` that the plan does not want there (stale route pieces on any tile). */
export function staleUnderSpecs(surface: LuaSurface, force: string, specs: EntitySpec[]): LuaEntity[] {
  const out: LuaEntity[] = []
  const seen: Record<number, boolean> = {}
  for (const e of specs) for (const b of staleBeltsUnder(surface, force, e)) {
    if (b.unit_number === undefined || seen[b.unit_number]) continue
    seen[b.unit_number] = true
    out.push(b)
  }
  return out
}

/**
 * B56: before a build stamps its routes, the faction's own belt pieces on their tiles that are not the planned piece
 * (another kind, another place, or the same belt facing another way): the ghost could not be created over them.
 */
export function staleUnderRoutes(surface: LuaSurface, force: string, layout: LayoutState, routes: RouteId[]): LuaEntity[] {
  const out: LuaEntity[] = []
  const seen: Record<number, boolean> = {}
  const push = (e: LuaEntity): void => {
    if (e.unit_number === undefined || seen[e.unit_number]) return
    seen[e.unit_number] = true
    out.push(e)
  }
  for (const e of partEntities(layout, { modules: [], routes, poles: [] })) {
    if (ownBuilt(surface, force, e) !== undefined) {
      const wrong = ownMisdirected(surface, force, e)
      if (wrong !== undefined) push(wrong)
      continue
    }
    for (const b of staleBeltsUnder(surface, force, e)) push(b)
  }
  return out
}

/**
 * M7c.8 (seed 11): what to check for a belt edge's routes: those routes, plus the pieces other routes stand on their
 * tiles (the splitters of taps off them and of merges onto them), which carry the edge's items too. A merge splitter
 * onto an ore branch stood unbuilt over the branch's old belt; the branch's own pieces all stood, so its repair found
 * "nothing missing" while only the merge route's check (never run: its edge looked fine) saw the stale belt.
 *
 * B407 (`rx12` seed 8646103, 5.3-7.9 h): with every route they tap, up to the provider's own trunk. An edge lists its
 * route and the one it taps; a tap of a tap left out the trunk above. An abandoned growth had left 5 holes in an ore
 * trunk, 20 repairs of the edges below it said "nothing missing", and steel, poles and then all building stopped.
 */
export function routeCheck(layout: LayoutState, edgeRoutes: RouteId[]): { routes: RouteId[]; only?: (this: void, e: EntitySpec) => boolean } {
  const routes = [...edgeRoutes]
  for (let i = 0; i < routes.length; i++) {
    const parent = layout.routes[routes[i]]?.tapOf
    if (parent !== undefined && layout.routes[parent] !== undefined && routes.indexOf(parent) < 0) routes.push(parent)
  }
  const deps = dependentRoutes(layout, routes)
  if (deps.length <= routes.length) return { routes }
  const own: Record<string, boolean> = {}
  const tiles: Record<number, boolean> = {}
  const include = (rid: RouteId): void => {
    own[rid] = true
    for (const k of layout.routes[rid]?.tiles ?? []) tiles[k] = true
  }
  for (const rid of routes) include(rid)
  // A provider's taps are part of its own repair tree: their splitter sits on the trunk and their belts hang off it.
  // Repairing a shared trunk must rebuild them too (M7d.5: a trunk repair left two taps at 0/s). A merge join from
  // another provider is not included: that edge repairs its own belt (its splitter on our tile is stale instead).
  for (const rid of deps) if (layout.routes[rid]?.tapOf !== undefined) include(rid)
  return { routes: deps, only: (e) => own[e.owner] === true || specTiles(e).some((k) => tiles[k] === true) }
}

/**
 * Checks `parts` of `layout` against the world (see the file comment). M7c.8 (fixes-360 seed 11, minute 370): with
 * `faction`, a ghost no job will ever build is missing too (`orphans`). A mine's pole line kept 6 pole ghosts whose
 * place jobs had failed; a ghost counted as present, so every repair of the mine's power edge said "nothing missing"
 * while its 24 drills had no power.
 */
export function checkBuild(surface: LuaSurface, force: string, layout: LayoutState, parts: BuildParts, only?: (this: void, e: EntitySpec) => boolean, faction?: FactionState): BuildCheck {
  const missing: EntitySpec[] = []
  const conflicts: PartConflict[] = []
  const misdirected: { spec: EntitySpec; entity: LuaEntity }[] = []
  const stale: { spec: EntitySpec; entities: LuaEntity[] }[] = []
  const seen: Record<string, boolean> = {}
  const orphans: EntitySpec[] = []
  for (const e of partEntities(layout, parts)) {
    if (only !== undefined && !only(e)) continue
    if (ownBuilt(surface, force, e) !== undefined) {
      const wrong = ownMisdirected(surface, force, e)
      if (wrong !== undefined) misdirected.push({ spec: e, entity: wrong })
      continue
    }
    const ghost = ownGhost(surface, force, e)
    if (ghost !== undefined && faction !== undefined && !ghostHasJob(faction, ghost)) {
      missing.push(e)
      orphans.push(e)
    }
    if (ghost === undefined) {
      const under = layout.routes[e.owner] !== undefined ? staleBeltsUnder(surface, force, e) : []
      if (under.length > 0) stale.push({ spec: e, entities: under })
      else missing.push(e)
    }
    if (seen[e.owner]) continue
    const foreign = foreignEntitiesOn(surface, force, specTiles(e))
    if (foreign.length === 0) continue
    seen[e.owner] = true
    const b = foreign[0]
    conflicts.push({ kind: partKind(layout, e.owner), id: e.owner, blocker: `${b.name === "entity-ghost" ? `${b.ghost_name} ghost` : b.name} of ${b.force.name}`, at: { x: e.x, y: e.y } })
  }
  const intruders: LuaEntity[] = []
  const seenIntruder: Record<number, boolean> = {}
  for (const rid of parts.routes) {
    const r = layout.routes[rid]
    if (r === undefined) continue
    for (let i = 0; i + 1 < r.steps.length; i++) {
      const a = r.steps[i]
      const b = r.steps[i + 1]
      if (a.kind !== "ug-in" || b.kind !== "ug-out") continue
      const dx = b.x === a.x ? 0 : b.x > a.x ? 1 : -1
      const dy = b.y === a.y ? 0 : b.y > a.y ? 1 : -1
      const n = math.abs(b.x - a.x) + math.abs(b.y - a.y)
      for (let t = 1; t < n; t++) {
        const x = a.x + dx * t
        const y = a.y + dy * t
        // B306 (b305 seed 44444, 10 h): a ghost too. A replaced route's underground ghost inside the engine route's span
        // took the entrance's pairing; no engine reached either blue row for hours, and B95 saw nothing (it searched
        // built undergrounds only).
        for (const u of findEntities(surface, { area: { left_top: { x: x + 0.05, y: y + 0.05 }, right_bottom: { x: x + 0.95, y: y + 0.95 } }, type: ["underground-belt", "entity-ghost"], force })) {
          if (u.type === "entity-ghost" && u.ghost_type !== "underground-belt") continue
          if (u.unit_number === undefined || seenIntruder[u.unit_number] || u.direction !== a.dir * 4) continue
          seenIntruder[u.unit_number] = true
          intruders.push(u)
        }
      }
    }
  }
  return { missing, conflicts, misdirected, stale, intruders, orphans }
}

/** Item names on one transport line of a belt entity. */
function lineItems(e: LuaEntity, line: number): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const it of e.get_transport_line(line).get_contents()) out[it.name] = true
  return out
}

/**
 * B389 (fx6 seed 1212121, 4.8-15 h): what stands at a belt-in port when a repair finds nothing missing and nothing
 * clogged, for the log: the belts on the port's outside and inside tiles (each lane's items), and the inserters and
 * machines of the module near the port (status, held items, recipe). The plastic plant n144 starved of coal for ten
 * game-hours with coal waiting at its port; 26 repairs said "nothing missing" and the frame dumps did not reach it.
 */
export function portSnapshot(surface: LuaSurface, force: string, layout: LayoutState, module: string, port: string): string {
  const m = findModule(layout, module)
  const p = m !== undefined ? findPort(m, port) : undefined
  if (m === undefined || p === undefined) return "port not in the layout"
  const statusName: Record<number, string> = {}
  for (const [k, v] of pairs(defines.entity_status)) statusName[v as unknown as number] = k as string
  const lanes = (e: LuaEntity): string => {
    const out: string[] = []
    for (const line of [1, 2]) {
      const items: string[] = []
      for (const c of e.get_transport_line(line).get_contents()) items.push(`${c.name}x${c.count}`)
      out.push(items.length > 0 ? items.join("+") : "-")
    }
    return out.join("|")
  }
  const parts: string[] = []
  const inner = portTile(m, p)
  const outer = portOutside(m, p)
  for (const [label, t] of [["out", outer], ["in", inner]] as [string, Vec][]) {
    // Any force: a vehicle or another force's entity on the tile counts (an inserter takes from a parked car's trunk).
    const es = findEntities(surface, { position: { x: t.x + 0.5, y: t.y + 0.5 } }).filter((e) => e.type !== "resource")
    if (es.length === 0) parts.push(`${label} ${t.x},${t.y}: empty`)
    for (const e of es) parts.push(`${label} ${t.x},${t.y}: ${e.name} dir ${e.direction}${isBelt(e.type) ? ` ${lanes(e)}` : ""}`)
  }
  const near = findEntities(surface, { area: [[inner.x - 3, inner.y - 3], [inner.x + 4, inner.y + 4]], type: ["inserter", "assembling-machine", "furnace", "lab"], force })
  for (const e of near) {
    const st = e.status !== undefined ? statusName[e.status as unknown as number] ?? `${e.status}` : "-"
    if (e.type === "inserter") {
      const held = e.held_stack.valid_for_read ? `${e.held_stack.name}x${e.held_stack.count}` : "nothing"
      parts.push(`${e.name} at ${e.position.x},${e.position.y} dir ${e.direction} ${st} holds ${held} from ${e.pickup_target?.name ?? "ground"}`)
    } else {
      let r: string | undefined
      if (e.type !== "lab") {
        const [recipe] = e.get_recipe()
        r = recipe?.name
      }
      // DeepSeek review: each machine type has its own inventories; outputs count too (a full output stops a machine).
      const held: string[] = []
      const invs =
        e.type === "furnace" ? [defines.inventory.furnace_source, defines.inventory.furnace_result]
        : e.type === "lab" ? [defines.inventory.lab_input]
        : [defines.inventory.crafter_input, defines.inventory.crafter_output]
      for (const id of invs) {
        const inv = e.get_inventory(id)
        if (inv !== undefined) for (const c of inv.get_contents()) held.push(`${c.name}x${c.count}`)
      }
      for (const [name, amount] of pairs(e.get_fluid_contents())) held.push(`${name}x${math.floor(amount)}`)
      parts.push(`${e.name} at ${e.position.x},${e.position.y} ${st}${r !== undefined ? ` (${r})` : ""} has ${held.length > 0 ? held.join("+") : "nothing"}`)
    }
  }
  return parts.join("; ")
}

/**
 * B107: the module's own belts downstream of its input port `port` (followed in the world, inside the module's rect)
 * where another of its input items fills both lanes: the port's item has no lane left there. Sweep 628fa29 seed
 * 1264816: a smelter column grew, its fuel arrived before the new ore side-load belt stood, the merge tile curved and
 * put coal on both lanes; 10 of 12 furnaces never saw ore again and every repair said "nothing missing". Picking the
 * belts up and placing them again empties them.
 *
 * B124 (soak m7c-cont8 seed 11, min 720): also belts holding an item that does not belong there at all: on those module
 * belts, an item that is none of the module's belt inputs (iron plates on an iron smelter's ore belt); on the edge's own
 * `routes`, any item but the route's (iron ore and iron plates stranded on coal lanes, 4 per lane, no source upstream).
 * Nothing takes such an item off its lane, so it stops the lane for good: 122 furnaces and 76 drills sat blocked while
 * their consumers starved, and every repair said "nothing missing".
 */
export function cloggedBelts(surface: LuaSurface, force: string, layout: LayoutState, module: string, port: string, routes: RouteId[] = []): { spec: EntitySpec; entity: LuaEntity }[] {
  const out: { spec: EntitySpec; entity: LuaEntity }[] = []
  const seen: Record<number, boolean> = {}
  const routeSet: Record<string, boolean> = {}
  const routeTiles: Record<number, boolean> = {}
  for (const rid of routes) {
    routeSet[rid] = true
    for (const k of layout.routes[rid]?.tiles ?? []) routeTiles[k] = true
  }
  for (const spec of routeEntities(layout)) {
    if (!isBelt(prototypes.entity[spec.name]?.type)) continue
    // B126 (m7c-cont12 seed 11, minute 780): a branch's merge splitter stands on the trunk's tile but belongs to the
    // branch route. Coal stranded in it could only leave by its branch-side output (B125 filters the trunk item to the
    // trunk side), which has no belt: it held the trunk's ore lane for good. Pieces on the edge's tiles count too.
    if (!routeSet[spec.owner] && !specTiles(spec).some((k) => routeTiles[k] === true)) continue
    const item = spec.carries
    if (item === undefined) continue
    for (const e of findEntities(surface, { position: { x: spec.x, y: spec.y }, type: BELT_PIECES, force, limit: 1 })) {
      if (e.unit_number === undefined || seen[e.unit_number]) continue
      if (foreignOn(e, (name) => name === item)) {
        seen[e.unit_number] = true
        out.push({ spec, entity: e })
      }
    }
  }
  const m = findModule(layout, module)
  const p = m !== undefined ? findPort(m, port) : undefined
  if (m === undefined || p === undefined || p.kind !== "belt-in" || p.item === undefined) return out
  const others: Record<string, boolean> = {}
  const inputs: Record<string, boolean> = {}
  const outTiles: Record<number, boolean> = {}
  for (const q of m.def.ports) {
    if (q.kind === "belt-in" && q.item !== undefined) {
      inputs[q.item] = true
      if (q.item !== p.item) others[q.item] = true
    }
    if (q.kind === "belt-out") {
      const ot = portTile(m, q)
      outTiles[tkey(ot.x, ot.y)] = true
    }
  }
  const specs: Record<string, EntitySpec> = {}
  for (const e of partEntities(layout, { modules: [m.id], routes: [], poles: [] })) specs[string.format("%s@%g,%g", e.name, e.x, e.y)] = e
  const inside = (e: LuaEntity): boolean => e.position.x > m.rect.x && e.position.x < m.rect.x + m.rect.w && e.position.y > m.rect.y && e.position.y < m.rect.y + m.rect.h
  const t = portTile(m, p)
  let todo = findEntities(surface, { position: { x: t.x + 0.5, y: t.y + 0.5 }, type: BELT_PIECES, force, limit: 1 })
  while (todo.length > 0) {
    const e = todo.pop()!
    if (!e.valid || e.unit_number === undefined || seen[e.unit_number] || !inside(e)) continue
    // The input belt ends where the module's output starts (a belt-out port): its items belong there.
    if (outTiles[tkey(math.floor(e.position.x), math.floor(e.position.y))]) continue
    seen[e.unit_number] = true
    const spec = specs[string.format("%s@%g,%g", e.name, e.position.x, e.position.y)]
    if (spec !== undefined) {
      const a = lineItems(e, 1)
      const b = lineItems(e, 2)
      let bad = foreignOn(e, (name) => inputs[name] === true)
      for (const [item] of pairs(others)) if (a[item] && b[item]) bad = true
      if (bad) out.push({ spec, entity: e })
    }
    if (e.type === "underground-belt" && e.belt_to_ground_type === "input") {
      const n = e.neighbours as LuaEntity | undefined
      if (n !== undefined) todo.push(n)
    } else for (const o of e.belt_neighbours.outputs) todo.push(o)
  }
  return out
}

/** B124: whether any transport line of belt `e` holds an item `belongs` rejects. */
function foreignOn(e: LuaEntity, belongs: (this: void, name: string) => boolean): boolean {
  for (let i = 1; i <= e.get_max_transport_line_index(); i++) for (const it of e.get_transport_line(i).get_contents()) if (!belongs(it.name)) return true
  return false
}

/**
 * Makes the world follow a diff: own entities of `remove` get clear jobs (the crew picks them up and keeps the items),
 * own ghosts of it are removed; `add` gets ghosts and place jobs. Returns the new ghosts and job ids.
 */
/**
 * B101 (sweep 628fa29 seed 7718665): trees and rocks in the way of entities about to be placed. A tree centred in the
 * next tile can reach into a planned entity's box (0.15 of a belt tile there); its ghost then never revives. The box is
 * the prototype's collision box at the spec's place, turned for east/west.
 */
export function obstaclesFor(surface: LuaSurface, specs: EntitySpec[], types: string[] = ["tree", "simple-entity"]): LuaEntity[] {
  const out: LuaEntity[] = []
  const seen: Record<string, boolean> = {}
  for (const e of specs) {
    const box = prototypes.entity[e.name]?.collision_box
    if (box === undefined) continue
    const turned = e.dir === 4 || e.dir === 12
    const x1 = turned ? -box.right_bottom.y : box.left_top.x
    const x2 = turned ? -box.left_top.y : box.right_bottom.x
    const y1 = turned ? box.left_top.x : box.left_top.y
    const y2 = turned ? box.right_bottom.x : box.right_bottom.y
    const area = { left_top: { x: e.x + math.min(x1, x2), y: e.y + math.min(y1, y2) }, right_bottom: { x: e.x + math.max(x1, x2), y: e.y + math.max(y1, y2) } }
    for (const o of findEntities(surface, { area, type: types })) {
      const id = `${o.name}@${o.position.x},${o.position.y}`
      if (seen[id]) continue
      seen[id] = true
      out.push(o)
    }
  }
  return out
}

/**
 * B360 make before break: the removal half of `applyDiff` without its clear jobs. Removed pieces' ghosts go now; the
 * built ones are returned for the caller to pick up once their replacements stand.
 */
export function oldPieces(surface: LuaSurface, faction: FactionState, remove: EntitySpec[]): LuaEntity[] {
  const out: LuaEntity[] = []
  for (const e of remove) {
    const ghost = ownGhostAny(surface, faction.force, e)
    if (ghost !== undefined) destroyEntity(ghost)
    const built = ownBuilt(surface, faction.force, e)
    if (built !== undefined) out.push(built)
  }
  return out
}

export function applyDiff(surface: LuaSurface, faction: FactionState, remove: EntitySpec[], add: EntitySpec[], opts: { fuel?: { item: string; count: number }; priority?: number }, layout?: LayoutState, plannedKeys?: (this: void) => Record<string, boolean>): { ghosts: LuaEntity[]; placeJobs: JobId[]; clearJobs: JobId[]; failed: string[]; failedSpecs: EntitySpec[] } {
  const force = faction.force
  const clearJobs: JobId[] = []
  for (const e of remove) {
    // Removing a piece must find its ghost whatever way it faces (a turned orphan still occupies the tile).
    const ghost = ownGhostAny(surface, force, e)
    if (ghost !== undefined) destroyEntity(ghost)
    const built = ownBuilt(surface, force, e)
    if (built !== undefined) clearJobs.push(addClearJob(faction, built, opts.priority))
  }
  const ghosts: LuaEntity[] = []
  const placeJobs: JobId[] = []
  const failed: string[] = []
  const failedSpecs: EntitySpec[] = []
  // B144: find blockers before creating anything. Creating a ghost over a different ghost deletes that ghost (an engine
  // fact), so creation must not be the first time we look.
  // Review fix (risk 6): one planned-key map for the whole add list, built only when a blocker needs it. Each spec
  // without a ghost used to rebuild the keys of the whole layout. The preflight shares it: removing orphan ghosts and
  // creating ghosts change no layout.
  const planned = layout !== undefined ? plannedKeys ?? lazyPlanned(faction, layout) : undefined
  const pre = layout !== undefined ? preflightSpecs(surface, faction, layout, add, "an add list's tiles", planned) : undefined
  for (const e of add) {
    if (ownBuilt(surface, force, e) !== undefined) continue
    const beside = leavingPipesBeside(surface, faction, e)
    if (beside.length > 0) {
      for (const p of beside) {
        const id = clearJobFor(faction, p) as JobId
        if (clearJobs.indexOf(id) < 0) clearJobs.push(id)
      }
      failed.push(`${e.owner}: ${e.name}@${e.x},${e.y} (beside a pipe that waits for pick-up)`)
      failedSpecs.push(e)
      continue
    }
    const key = specKey(e)
    if (pre !== undefined && pre.blocked[key] !== undefined) {
      failed.push(`${e.owner}: ${e.name}@${e.x},${e.y}`)
      failedSpecs.push(e)
      continue
    }
    let gh: LuaEntity | undefined
    let why = "create_entity refused"
    // B144: at most two local rounds. An orphan ghost of a different type on the tile (an abandoned route's, or one
    // this add list's earlier piece created) is removed; any other blocker is left for the caller's retry or rejection.
    for (let round = 0; round < 2 && gh === undefined; round++) {
      gh = ownGhost(surface, force, e)
      // M7c.8: a ghost whose place job failed or ended keeps no job: forget it so this one places it again.
      if (gh !== undefined && !ghostHasJob(faction, gh)) delete faction.ghostJobs[gh.unit_number!]
      if (gh !== undefined) break
      if (layout !== undefined) {
        const blocker = ghostBlockerKind(surface, faction, layout, e, planned)
        why = `blocked: ${blocker.kind}`
        if (blocker.kind === "planned" || blocker.kind === "foreign" || blocker.kind === "structure") break
        if (blocker.kind === "stale") {
          // Own built belt pieces the plan does not want there: the crew picks them up first (B56). The retry stamps it.
          // B509: the caller gets these jobs too and waits for them; an open one is reused, not added again each round.
          for (const b of staleBeltsUnder(surface, force, e)) {
            const id = opts.priority === undefined ? (clearJobFor(faction, b) as JobId | undefined) ?? addClearJob(faction, b) : claimClearJob(faction, b, opts.priority)
            if (clearJobs.indexOf(id) < 0) clearJobs.push(id)
          }
          break
        }
        if (blocker.kind === "orphan") {
          if (sweepOrphanGhostsAt(surface, faction, layout, [e], "an add list's tiles", planned) === 0) break
          continue
        }
      }
      const params: Record<string, unknown> = { name: "entity-ghost", inner_name: e.name, position: { x: e.x, y: e.y }, direction: e.dir, force }
      if (e.ioType !== undefined) params.type = e.ioType
      if (e.recipe !== undefined && prototypes.entity[e.name]?.type === "assembling-machine") params.recipe = e.recipe
      gh = surface.create_entity(params as never)
      if (gh !== undefined && e.buffer) registerBuffer(surface, force, gh)
    }
    if (gh === undefined) {
      // B280: say why (repairs of one belt failed "could not be created" on three seeds with no cause in the log).
      const at = surface.find_entities_filtered({ position: { x: e.x, y: e.y } }).map((x) => (x.type === "entity-ghost" ? `ghost:${x.ghost_name}` : x.name)).join("+")
      failed.push(`${e.owner}: ${e.name}@${e.x},${e.y} (${why}; at: ${at === "" ? "nothing" : at})`)
      failedSpecs.push(e)
      continue
    }
    ghosts.push(gh)
    markDirty(surface.name, gh.bounding_box.left_top, gh.bounding_box.right_bottom)
  }
  // B144: two-phase stamp. No place jobs until every ghost of this add list stands; otherwise a partial stamp would
  // start the crew building a plan that can never complete, and a later retry would have nothing to re-create. The
  // successful ghosts stay for the retry (ownGhostAt reuses them).
  if (failed.length === 0) for (const gh of ghosts) {
    const id = addPlaceJob(faction, gh, opts)
    if (id !== undefined) placeJobs.push(id)
    else if (ghostHasJob(faction, gh)) placeJobs.push(faction.ghostJobs[gh.unit_number!])
  }
  return { ghosts, placeJobs, clearJobs, failed, failedSpecs }
}

/** Whether the piece `e` lies under the splitter `t`. */
function under(t: LuaEntity, e: EntitySpec): boolean {
  const b = t.bounding_box
  return e.x > b.left_top.x && e.x < b.right_bottom.x && e.y > b.left_top.y && e.y < b.right_bottom.y
}

/**
 * B102: kept route pieces a dropped splitter stood on, ghosted once that splitter's clear job is over (`jobs/crew.ts`).
 * B519 (`ej14fix` seed 3333, 9.7-10.4 h): picked up first, the splitter left a hole in a running line until the belt's own
 * job came up; a smelter's coal stood still for over half an hour and set off a repair of 3,225 pieces. The belt is
 * swapped in over the splitter instead (one step for the crew, engine-capabilities "B519 finding"), so the line is never
 * cut. A splitter with two kept pieces under it, or one that turns there, still goes the old way.
 */
function restoreUnderSplitters(faction: FactionState, specs: EntitySpec[], clearJobs: JobId[], priority?: number): void {
  for (const e of specs) {
    const after: JobId[] = []
    let swap: LuaEntity | undefined
    for (let i = 0; i < clearJobs.length; i++) {
      const id = clearJobs[i]
      const j = getJob(faction.board, id)
      const t = j !== undefined && j.payload.kind === "clear" ? j.payload.target : undefined
      if (t === undefined || !t.valid || t.type !== "splitter" || !under(t, e)) continue
      const alone = j!.status === "open" && t.direction === e.dir && prototypes.entity[e.name]?.type === "transport-belt" && !specs.some((o) => o !== e && under(t, o))
      const by = alone ? addUpgradeJob(faction, t, e.name, priority, { x: e.x, y: e.y }) : undefined
      if (by !== undefined) {
        failJob(faction.board, id, "its line's belt is swapped in over it (B519)", game.tick)
        clearJobs[i] = by
        swap = t
      }
      after.push(clearJobs[i])
    }
    faction.pendingGhosts ??= []
    faction.pendingGhosts.push({ name: e.name, x: e.x, y: e.y, dir: e.dir, ioType: e.ioType, after, priority, owner: e.owner, swap })
  }
}

/**
 * The belts `restore` that a removed splitter's line gets back under it; `clearJobs` has the splitters' pick-ups. Whoever
 * takes routes off a layout passes what the kept ones gain here (B102; B623: `relocate` did not).
 */
export function giveBackBelts(surface: LuaSurface, faction: FactionState, restore: EntitySpec[], clearJobs: JobId[], priority?: number): void {
  // B415: a belt whose splitter was never swapped in still stands: a ghost over it could never be revived.
  const lost = restore.filter((e) => {
    const at = findEntities(surface, { name: e.name, position: { x: e.x, y: e.y }, force: faction.force, limit: 1 })[0]
    return at === undefined || at.direction !== e.dir || clearJobFor(faction, at) !== undefined
  })
  if (lost.length > 0) restoreUnderSplitters(faction, lost, clearJobs, priority)
}

/**
 * Gives up some parts of a layout (a module location something foreign took): their own ghosts are removed, their
 * built entities get clear jobs (the crew deconstructs them and keeps the items), and they leave the layout, with the
 * routes to and from removed modules and the pole lines of removed poles. Returns the tiles freed and the clear jobs.
 */
export function abandonParts(surface: LuaSurface, faction: FactionState, layout: LayoutState, parts: BuildParts, priority?: number): { tiles: number[]; clearJobs: JobId[]; routes: RouteId[]; keptPoles: number } {
  const mods: Record<string, boolean> = {}
  for (const id of parts.modules) mods[id] = true
  const touching: RouteId[] = [...parts.routes]
  for (const rid of layout.routeOrder) {
    const r = layout.routes[rid]
    if (mods[r.to.module] || (r.from !== undefined && mods[r.from.module])) touching.push(rid)
  }
  // B158: the routes that hang off these (splitter taps, merge joins, a same-fluid line that `joins` one of them) go
  // with them. `ripRoute` already took the taps out of the plan, but their world pieces were never in the removal set, so
  // a tap's ghost/job (or built belt) was left behind the moment its trunk was abandoned.
  const routes = [...touching]
  for (const rid of dependentRoutes(layout, touching)) if (routes.indexOf(rid) < 0) routes.push(rid)
  const lineIds: string[] = []
  for (const p of layout.poles ?? []) if (parts.poles.indexOf(p.id) >= 0 && lineIds.indexOf(p.line) < 0) lineIds.push(p.line)
  // M7b/B158: a fluid route's pump poles are part of its world, not of `parts.poles`. `ripRoute` removes them from the
  // layout; without adding their line here their ghosts/place jobs stayed in the world as orphans.
  for (const rid of routes) {
    const r = layout.routes[rid]
    if (r !== undefined && r.fluid !== undefined) {
      const line = pumpPoleLine(rid)
      if (lineIds.indexOf(line) < 0) lineIds.push(line)
    }
  }
  // B63 (bridge rule): a pole that is the only path from a generator to a module that stays is not removed with the
  // abandoned ground. A line passing through it can carry everything behind it (3891760: 91 modules on a 17-tile gap).
  // B229: only a pole standing in the game is a bridge (a planned one, or its ghost, carries no power).
  const standing = (key: number): boolean => findEntities(surface, { position: { x: keyX(key) + 0.5, y: keyY(key) + 0.5 }, type: "electric-pole", force: faction.force, limit: 1 }).length > 0
  const bridge = keepBridges(layout, prototypeFacts, lineIds, parts.modules, standing)
  const all: BuildParts = { modules: parts.modules, routes, poles: (layout.poles ?? []).filter((p) => bridge.dropLines.indexOf(p.line) >= 0 || bridge.unbuilt.indexOf(p.id) >= 0).map((p) => p.id) }
  const keepTiles: Record<number, boolean> = {}
  for (const k of bridge.keepPoles) keepTiles[k.key] = true
  const going: EntitySpec[] = []
  for (const e of partEntities(layout, all)) if (keepTiles[tkey(math.floor(e.x), math.floor(e.y))] !== true) going.push(e)
  const tiles = partTiles(layout, all)
  // B415: a tap's splitter not yet swapped in over the trunk's belt is not wanted any more; the belt stays.
  const goingTile: Record<number, boolean> = {}
  for (const e of going) if (prototypes.entity[e.name]?.type === "splitter") for (const k of specTiles(e)) goingTile[k] = true
  for (const id of [...activeOfKind(faction.board, "upgrade")]) {
    const p = faction.board.jobs[id]?.payload
    if (p?.kind !== "upgrade" || p.at === undefined || !p.target.valid) continue
    if (goingTile[tkey(math.floor(p.target.position.x), math.floor(p.target.position.y))] === true) failJob(faction.board, id, "its tap was abandoned", game.tick)
  }
  const { clearJobs } = applyDiff(surface, faction, going, [], { priority }, layout)
  // B102 (sweep 628fa29 seed 1264816): a dropped tap's or merge's splitter stood on a kept route's tile in place of its
  // belt. Once the splitter is picked up, that belt goes back (else the kept route has a hole: cluster 2's ore stopped
  // there for 300 game-min).
  const dropped: Record<string, boolean> = {}
  for (const rid of routes) dropped[rid] = true
  const keptBefore = routeEntities(layout).filter((e) => !dropped[e.owner])
  for (const rid of routes) ripRoute(layout, rid)
  const restore = entityDiff(keptBefore, routeEntities(layout)).add
  giveBackBelts(surface, faction, restore, clearJobs, priority)
  for (const id of parts.modules) removeModule(layout, id, prototypeFacts)
  removePoleLines(layout, bridge.dropLines)
  removePoles(layout, bridge.unbuilt)
  rehomeKeptPoles(layout, bridge.keepPoles)
  return { tiles, clearJobs, routes, keptPoles: bridge.keepPoles.length }
}

// B125 (seed 11, soak m7c-cont10): a provider-group merge splitter (`Route.mergeSplitter`) replaces the trunk tile and
// the branch tile beside it. Its trunk-side output carries the joined flow on; its branch-side output faces whatever
// stands in front of the branch tile. At (470,-36) that was a coal route: half of the merged iron plates went onto the
// coal line, stranded there and stopped the iron smelters' fuel (B124 emptied the same 65 belts three times).
// A player sets such a splitter's filter to the item and its output priority to the trunk side: every item then leaves
// on the trunk side and waits there when the trunk is full; nothing ever leaves through the branch side.


/** The trunk side of a merge splitter facing `dir` (planner directions) with its trunk tile at x,y and branch at x2,y2. */
export function mergeTrunkSide(ms: { x: number; y: number; dir: number; x2: number; y2: number }): "left" | "right" {
  const l = ccw(ms.dir)
  return ms.x - ms.x2 === DX[l] && ms.y - ms.y2 === DY[l] ? "left" : "right"
}

/** The tile a merge splitter's branch-side output faces (planner tile coordinates). */
export function mergeBranchOutlet(ms: { dir: number; x2: number; y2: number }): { x: number; y: number } {
  return { x: ms.x2 + DX[ms.dir], y: ms.y2 + DY[ms.dir] }
}

function beltOn(surface: LuaSurface, force: string, x: number, y: number): boolean {
  return findEntities(surface, { position: { x: x + 0.5, y: y + 0.5 }, type: BELT_PIECES, force, limit: 1 }).length > 0
}

/**
 * Sets every built merge splitter's filter (its route's item) and output priority (the trunk side). Returns how many it
 * changed.
 *
 * B590 (`rpoles95` seed 2229258, min 260 to the end): so does a splitter inside a line whose unused output faces a line of
 * another item. A new coal line had joined the old one, the old one was retired and its successor kept the splitter; the
 * circuit line was laid past its open output later and filled with coal, 32 times emptied. A line of the same item there
 * is fed through it (a branch that stayed), so that output stays open.
 *
 * B129 (m7c-cont12 seed 11): a merge splitter whose branch-side outlet has no belt is *meant* to have that outlet back
 * up, so the splitter sends everything down the trunk. B125's filter breaks that: with a filter, everything that is not
 * the route's item goes to the *other* (branch-side) output, where it sticks for good (B126 found and emptied it). Only
 * set the filter when something can leave through that side, now or once the planned line there is built (B626);
 * otherwise clear it and let the dead outlet back up.
 */
export function tuneMergeSplitters(surface: LuaSurface, force: string, layout: LayoutState): number {
  let changed = 0
  for (const id of layout.routeOrder) {
    const r = layout.routes[id]
    if (r === undefined || r.fluid !== undefined) continue
    const forks: { ms: { x: number; y: number; dir: number; x2: number; y2: number }; inner: boolean }[] = []
    if (r.mergeSplitter !== undefined) forks.push({ ms: r.mergeSplitter, inner: false })
    for (let i = 0; i < r.steps.length; i++) {
      const ms = r.steps[i].kind === "splitter" ? innerFork(layout, r, i) : undefined
      if (ms !== undefined) forks.push({ ms, inner: true })
    }
    for (const f of forks) if (tuneFork(surface, force, layout, r, f.ms, f.inner)) changed++
  }
  return changed
}

/**
 * B626 (`norep9` seed 7718665, 230 min; user, in-session 2026-12-30): a splitter gets its filter the moment it stands. Set
 * only at the next measurement, coal had already run onto the sulfur line past its open output, and stayed there.
 */
export function onSplitterBuilt(entity: LuaEntity | undefined): void {
  if (entity === undefined || !entity.valid || entity.type !== "splitter") return
  const force = entity.force.name
  if (string.sub(force, 1, FORCE_PREFIX.length) !== FORCE_PREFIX) return
  const layout = storage.factories?.[string.sub(force, FORCE_PREFIX.length + 1)]?.layout
  if (layout !== undefined) tuneMergeSplitters(entity.surface, force, layout)
}

/** Sets or clears one fork's filter and output priority. True when it changed. */
function tuneFork(surface: LuaSurface, force: string, layout: LayoutState, r: Route, ms: { x: number; y: number; dir: number; x2: number; y2: number }, inner: boolean): boolean {
  const out = mergeBranchOutlet(ms)
  // B626: the planned line counts, not only a standing belt: filtered when the belt came, the splitter had already filled it.
  const facing = layout.routes[layout.routeOcc[tkey(out.x, out.y)] ?? ""]
  const live = inner ? facing !== undefined && facing.item !== r.item : facing !== undefined || beltOn(surface, force, out.x, out.y)
  const side = mergeTrunkSide(ms)
  let changed = false
  for (const e of findEntities(surface, { position: { x: (ms.x + ms.x2) / 2 + 0.5, y: (ms.y + ms.y2) / 2 + 0.5 }, type: "splitter", force, limit: 1 }) as LuaEntity[]) {
    if (!live) {
      if (e.splitter_filter === undefined && e.splitter_output_priority === "none") continue
      e.splitter_filter = undefined as never
      e.splitter_output_priority = "none"
      changed = true
      continue
    }
    const fl = e.splitter_filter
    // Read back, the filter's name is a prototype in the typings but a plain string in 2.0.77: accept both.
    const n = fl === undefined || typeof fl === "string" ? fl : (fl.name as unknown as string | { name: string } | undefined)
    const have = n === undefined || typeof n === "string" ? n : n.name
    if (have === r.item && e.splitter_output_priority === side) continue
    e.splitter_filter = { name: r.item } as never
    e.splitter_output_priority = side
    changed = true
  }
  return changed
}

/**
 * P135: sets each built tap splitter's output priority to the side that goes `first` (both alike when undefined). Returns
 * how many it changed.
 */
export function tuneTapSplitters(surface: LuaSurface, force: string, taps: { x: number; y: number; dir: number; x2: number; y2: number; first?: "trunk" | "tap"; merge?: boolean }[]): number {
  let changed = 0
  for (const t of taps) {
    if (t.merge === true) continue
    const trunk = mergeTrunkSide(t)
    const want = t.first === undefined ? "none" : t.first === "trunk" ? trunk : trunk === "left" ? "right" : "left"
    const at = { x: (t.x + t.x2) / 2 + 0.5, y: (t.y + t.y2) / 2 + 0.5 }
    for (const e of findEntities(surface, { position: at, type: "splitter", force, limit: 1 }) as LuaEntity[]) {
      if (e.direction !== t.dir * 4 || (e.splitter_filter === undefined && e.splitter_output_priority === want)) continue
      // A filter here is left from a merge that stood on these tiles before (B125).
      e.splitter_filter = undefined as never
      e.splitter_output_priority = want
      changed++
    }
  }
  return changed
}
