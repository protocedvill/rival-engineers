// Planner at runtime: layout jobs in `storage`, stepped every tick under budget (§5.6): the terrain model scans the
// region (terrainChunksPerTick), then the plan job places and routes (plannerWorkPerTick work units). A finished plan
// becomes a build through the Job Board: clear jobs for trees and rocks first (the controller won't mine where a
// ghost is selected), then ghosts on the faction's force with place (and fuel) jobs, so the crew build it physically.
// The Factory Graph of a plan is exported to JSON for tools/render (D29).

import * as HELD from "../jobs/held"
import { partsPlaced, partsReady } from "../jobs/cut-parts"
import * as LP from "../world/line-pieces"
/** Re-exported for factory.ts, whose main chunk is at the local limit. */
export { isLine, LINE_PIECES } from "../world/line-pieces"
export { partsPlaced, partsReady } from "../jobs/cut-parts"
import { isPassing } from "../world/passing"
import * as PF from "../profiling"
import { evictableTiles } from "../strategy/evict"
import type { JobId, RouteId } from "../shared/ids"
import { hardGhostFailure, leavingPipesBeside, obstaclesFor, preflightSpecs, specKey, specTiles, staleUnderRoutes, staleUnderSpecs, tuneMergeSplitters, tuneTapSplitters } from "./conflicts"

export { tuneMergeSplitters, tuneTapSplitters }
export { requestCorridor } from "./terrain"
import { LuaEntity, LuaForce, LuaSurface, MapPosition } from "factorio:runtime"
import { Config, getConfig } from "../config"
import { activeOfKind, failJob, getJob } from "../jobs/board"
import { addClearJob, addFillJob, addPlaceJob, addUpgradeJob, claimClearJob, clearJobFor, getFaction } from "../jobs/faction"
import type { FactionState } from "../jobs/types"
import { prototypeFacts } from "../modules/prototype-facts"
import { ownGhostAt, stampModule } from "../modules/stamp"
import { registerBuffer } from "../modules/buffers"
import { allParts, BuildParts, EntitySpec, layoutTiles, partEntities, partTiles, routeEntities, splitterTiles, stillPlanned } from "./build-list"
import { beltTiers, BeltTier, tierByBelt } from "./capacity"
import { buildGraph, FactoryGraph } from "./graph"
import { claimed, otherClaims, otherOreFields } from "../world/claims"
import { boxTiles, CLIFF, DX, DY, FOREIGN, FREE, inflate, keyX, keyY, OWN, Rect, ROCK, isWet, TerrainView, tkey, TREE, unionRect, UNKNOWN, Vec, WATER } from "./grid"
import { findModule, isPoleTag, layoutMargins, LayoutState } from "./layout"
import type { LogicalGraph } from "./logical"
import { newPlanJob, PlanJob, PlanRequest, stepPlan } from "./plan"
import { LayoutPolicy, selectPolicy } from "./policy"
import { markDirty, newTerrain, requestArea, stepTerrain, terrainReady, terrainView } from "./terrain"
import { chunkKnown, KnownGround } from "../strategy/arms"
import { countWork, findEntities } from "../work"
import { blastItemFor, canBlastFor, canFillFor, fillItemFor, fillReachTiles, obstacleTypes } from "../character/cliffs"
import { takeable } from "../jobs/supply"
import { expandRecipe, handRecipe, productAmount } from "../strategy/catalog"
import { cache as registerCache } from "../cache-registry"
import { present } from "../shared/present"

export interface BuildState {
  /**
   * `poles` (D71 b): the plan's new pole-line poles are placed before anything is cleared, so a pole line the plan
   * evicts is picked up only once its replacement stands (make before break); `clear`, then `place`.
   */
  phase: "poles" | "clear" | "place" | "done"
  faction: string
  clearJobs: JobId[]
  /** M7d (D83): water tiles left under the build after the last landfill round (`queueFills`). */
  wetLeft?: number
  placeJobs: JobId[]
  fuel?: { item: string; count: number }
  priority?: number
  failed: string[]
  /** B138: specs whose ghost could not be created this attempt (retried with backoff, then rerouted/relocated). */
  failedSpecs?: EntitySpec[]
  /** B138: earliest tick to retry a failed ghost creation. */
  retryAt?: number
  /** B144: a failed ghost whose blocker a retry cannot clear (terrain, foreign, or an overlap in the plan's own list). */
  hard?: string
  /** B144: the tiles behind `hard`, for the bad-build ledger. */
  badTiles?: Vec[]
  /** Build only these parts (a plan on top of a base); absent: everything in the layout. */
  parts?: BuildParts
  /** B23: entities of a completed shared mine (a base module not in `parts`); ghosted after the clear. */
  extraAdd?: EntitySpec[]
  /** Ghosts created (for re-planning their place jobs if jobs get dropped). */
  ghosts?: LuaEntity[]
  /** B415: tapped belts (unit numbers) and the job that swaps the tap's splitter in over each. */
  tapSwaps?: Record<number, JobId>
  /** B69/B415: tapped belts (unit numbers) picked up instead (once each: a pickup that failed is not queued again). */
  tapCleared?: Record<number, boolean>
  /** D71 (b): place jobs of the replacement poles (`poles` phase), and the evicted poles cleared once they are done. */
  poleJobs?: JobId[]
  breakAfter?: LuaEntity[]
  /** B483: replacement poles whose ground is still being cleared; the evicted poles stay up for them too. */
  poleWait?: PoleWait
  /** B591: it feeds a port an old mine still feeds: what touches nothing standing is laid first (`laidAhead`; its jobs are in `poleJobs`). */
  ahead?: "lay" | "wait" | "ready"
  /** B591: the modules laid ahead (complete: the stamp leaves them out) and their ghosts. */
  aheadModules?: string[]
  aheadGhosts?: LuaEntity[]
  /** eff6 seed 3333: a tier rework's in-place swaps (upgrade jobs). */
  upgradeJobs?: JobId[]
  /**
   * Standing pieces whose pick-up cuts a running belt, pipe or power line: they go when nothing else is left to clear, just
   * before the stamp, and what closes the line again is placed first (`closes`; poles always are, B54).
   * eff6 seed 3333 (g94, 9.2 h): not before the build's swaps are done (592 of them left a tap's trunk cut for ~20 game-min).
   * B624 (user, in-session 2026-12-29; `cuts`): in a build without swaps they went first and the line stood cut for the whole
   * clearing: 8 to 26 min, up to three of red science's feeds at once.
   */
  clearLast?: LuaEntity[]
  closes?: EntitySpec[]
  /** `clearLast` was picked up: the stamp closes the lines first. */
  cut?: boolean
  /** B625: see `TakenOver`. */
  takenOver?: TakenOver[]
  /**
   * B380 (`fx4` seed 11): route specs the stamp left out because one of this build's swaps was still open on their tiles
   * (the build no longer waits for every swap before stamping). The build finishes once those swaps are done. A swap
   * that failed leaves its old piece, at the old tier: with no open swap it reads as stale (B381), so a repair replaces it
   * when its flow needs it. (Settling it here was tried; review: it could finish with holes or ghost over live belts.)
   */
  swapSkipped?: EntitySpec[]
}

/**
 * B625 (user, in-session 2026-12-29; `norepair` seed 7718665, 803 and 859 min: 15 and 8 modules without power): `goal` took
 * unbuilt poles of this build over (`dropPolesFromBuilding`), and places `poles` instead. The old line this build replaces
 * stays until those stand, or that goal has ended.
 */
export interface TakenOver {
  goal: string
  poles: { name: string; x: number; y: number }[]
}

/** B483: replacement poles that wait for clear or fill jobs on their tiles, and those jobs. */
export interface PoleWait {
  specs: EntitySpec[]
  blockers: JobId[]
}

export interface PlannerEntry {
  id: string
  /** B383, P142: waiting for the unknown ground a pipe search or a mine's site asked for (`PlanJob.wantGround`) to be scanned. */
  groundWait?: { x: number; y: number }[]
  groundSince?: number
  surface: string
  force: string
  faction?: string
  terrain: string
  phase: "scan" | "plan" | "done" | "failed"
  request: PlanRequest
  /** Policy id ("auto" or empty: from config). */
  policy?: string
  belt: string
  job?: PlanJob
  startTick: number
  scanTicks: number
  planTicks: number
  build?: BuildState
  /** The terrain belongs to someone else (a faction's): removePlan keeps it. */
  sharedTerrain?: boolean
  /** Plan on top of this faction's base layout (storage.factories[name].layout), and keep off its bootstrap sites. */
  baseFaction?: string
  /** Max underground distance override (1 = no undergrounds: `logistics` not researched yet). */
  maxUnderground?: number
  /** Topology override for this plan (B2: a goal whose producers feed several consumers through splitter taps). */
  topology?: string
}

declare global {
  interface RivalEngineersStorage {
    planner?: { entries: Record<string, PlannerEntry>; order: string[] }
  }
}

function planner(): { entries: Record<string, PlannerEntry>; order: string[] } {
  storage.planner ??= { entries: {}, order: [] }
  return storage.planner
}

export function getPlannerEntry(id: string): PlannerEntry | undefined {
  return planner().entries[id]
}

export function entryPolicy(entry: PlannerEntry): LayoutPolicy {
  const c = getConfig()
  const p = basePolicy(entry, c)
  const k = entry.request.windowScale ?? 1
  if (k !== 1) p.router = { ...p.router, margin: math.floor(p.router.margin * k) }
  return p
}

function basePolicy(entry: PlannerEntry, c: Config): LayoutPolicy {
  return selectPolicy(entry.policy ?? c.layoutPolicy, { modules: entry.request.modules.length }, {
    corridorMin: c.layoutCorridorMin,
    corridorPreferred: c.layoutCorridorPreferred,
    topology: entry.topology ?? c.layoutTopology,
    utilization: c.beltUtilization,
    smelting: c.layoutSmelting,
    placementSoftClaim: c.plannerPlacementSoftClaim,
    routerSoftClaim: c.plannerRouterSoftClaim,
    routerSoftClaimDecay: c.plannerRouterSoftClaimDecay,
    routerBundleFactor: c.plannerRouterBundleFactor,
    placementGrowthBand: c.plannerPlacementGrowthBand,
    placementGrowthBandUnits: c.plannerPlacementGrowthBandUnits,
    placementGrowthBlocked: c.plannerPlacementGrowthBlocked,
    poleEvict: c.plannerPoleEvictCost,
    placementNewField: c.plannerPlacementNewField,
    placementCrowding: c.plannerPlacementCrowding,
    organicMin: c.layoutOrganicMinModules,
    spacingPer: c.layoutSpacingPerModules,
    spacingMax: c.layoutSpacingMax,
  })
}

export function tiers(): BeltTier[] {
  return beltTiers(prototypeFacts)
}

export interface StartPlanOptions {
  id: string
  surface: string
  force: string
  faction?: string
  request: PlanRequest
  policy?: string
  belt?: string
  /** Reuse this terrain model (e.g. the faction's) instead of a new one; it is kept when the plan is removed. */
  terrain?: string
  baseFaction?: string
  maxUnderground?: number
  topology?: string
  /** D62: scan only this ground of the region (home zone, explored strips, charted chunks); all of it when unset. */
  known?: KnownGround
}

/** Starts a layout job: scan the request's region, then place and route, all under the per-tick budgets. */
export function startPlan(o: StartPlanOptions): PlannerEntry {
  const p = planner()
  if (p.entries[o.id] !== undefined) error(`planner job ${o.id} exists`)
  const t = (o.terrain !== undefined ? storage.terrains?.[o.terrain] : undefined) ?? newTerrain(`plan:${o.id}`, o.surface, o.force)
  const known = o.known
  if (known !== undefined) {
    const force = game.forces[o.force]
    const surface = game.surfaces[o.surface]
    requestArea(t, o.request.region, (cx, cy) => chunkKnown(cx, cy, known, (x, y) => force !== undefined && surface !== undefined && force.is_chunk_charted(surface, { x, y })))
  } else requestArea(t, o.request.region)
  const entry: PlannerEntry = {
    id: o.id,
    surface: o.surface,
    force: o.force,
    faction: o.faction,
    terrain: t.id,
    phase: "scan",
    request: o.request,
    policy: o.policy,
    belt: o.belt ?? "transport-belt",
    startTick: game.tick,
    scanTicks: 0,
    planTicks: 0,
    sharedTerrain: o.terrain !== undefined,
    baseFaction: o.baseFaction,
    maxUnderground: o.maxUnderground,
    topology: o.topology,
  }
  p.entries[o.id] = entry
  p.order.push(o.id)
  return entry
}

export function removePlan(id: string): void {
  const p = planner()
  const e = p.entries[id]
  delete p.entries[id]
  const i = p.order.indexOf(id)
  if (i >= 0) p.order.splice(i, 1)
  if (storage.terrains && !(e?.sharedTerrain ?? false)) delete storage.terrains[`plan:${id}`]
}

/**
 * The terrain as a plan of a faction sees it: tiles its burner bootstrap reserved (sites and their margins) count as
 * its own structures, except tiles the faction's planned base already uses (the base layout blocks those itself).
 * Tiles another faction on the surface claimed (world/claims.ts) count as foreign structures.
 */
export function factionView(entry: PlannerEntry, base: TerrainView): TerrainView {
  return claimView(entry.baseFaction, entry.surface, base, true, true, portsFed(entry))
}

/** The consumer ports (`module.port`) a plan's belts and pipes go to. */
function portsFed(entry: PlannerEntry): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const c of entry.request?.connections ?? []) out[`${c.to.module}.${c.to.port}`] = true
  return out
}

/** M7d (D83): whether `faction`'s plans may take cliff tiles (it can make cliff explosives; the cost setting allows it). */
export function canBlast(faction: FactionState | undefined): boolean {
  if (faction === undefined) return false
  const force = game.forces[faction.force]
  return canBlastFor(force) && itemSourced(faction, force, blastItemFor(force))
}

/** Exceptions audit 31 (user, in-session 2026-12-28: "Yes go ahead with all three"): whether `faction`'s routes and poles may cross water: it can get landfill too. */
export function canFill(faction: FactionState | undefined): boolean {
  if (faction === undefined) return false
  const force = game.forces[faction.force]
  return canFillFor(force) && itemSourced(faction, force, fillItemFor(force))
}

/** B266: whether a build clears cliffs under its parts (the recipe is unlocked; `canBlast` decides what plans take). */
export function blastUnlocked(faction: FactionState | undefined): boolean {
  return faction !== undefined && canBlastFor(game.forces[faction.force])
}

let naturalItems: Record<string, boolean> | undefined

/** Items mined from resources, trees and rocks (prototype data: computed once per load). */
function natural(item: string): boolean {
  if (naturalItems === undefined) {
    naturalItems = {}
    for (const [, proto] of pairs(prototypes.get_entity_filtered([{ filter: "type", type: ["resource", "tree", "simple-entity"] }]))) {
      for (const p of proto.mineable_properties.products ?? []) if (p.type === "item") naturalItems[p.name] = true
    }
  }
  return naturalItems[item] === true
}

/**
 * B266 (bench23 seed 3333, goal g89): whether the faction can get `item` (to blast, to fill). An unlocked recipe is not enough:
 * cliff explosives need explosives, which no hand-craft makes, and a copper mine planned through a cliff waited 2.3
 * game-hours in its clear phase for a capsule nothing could make while the stage waited for the mine. The item is in
 * stock, or every leaf of its hand-craft chain is covered by the stock, mined (resources, trees, rocks), smelted from
 * ore, or made by a built module of the faction's factory.
 *
 * B615: for `amount` of it, what the stock lacks must have a source. `from`: the factory asking and what its crew can take.
 */
export function itemSourced(faction: FactionState, force: LuaForce, item: string | undefined, amount = 1, from?: { stock: Record<string, number>; graph: LogicalGraph }): boolean {
  if (item === undefined) return false
  const hand = handRecipe(force, item)
  const catalog = faction.brain?.catalog
  const dug = (it: string): boolean => natural(it) || catalog?.oreOf[it] !== undefined || catalog?.materialSmelts?.[it] !== undefined
  // Perf: what is made by hand from dug things alone (landfill) needs no look at the stock (every supply point is read).
  if (hand !== undefined && hand.enabled) {
    let all = true
    for (const [k] of pairs(expandRecipe(force, hand.recipe, 1, undefined, 0, {}).raw)) if (!dug(k as string)) all = false
    if (all) return true
  }
  const before = from?.stock ?? takeableStock(faction)
  const lacking = amount - (before[item] ?? 0)
  if (lacking <= 0) return true
  const have: Record<string, number> = {}
  for (const [k, v] of pairs(before)) have[k as string] = v
  const made: Record<string, boolean> = {}
  const graph = from?.graph ?? storage.factories?.[faction.name]?.graph
  for (const id of graph?.nodeOrder ?? []) {
    const node = graph!.nodes[id]
    if (node === undefined || node.lifecycle !== "built") continue
    for (const o of node.capacity.outputs) made[o.item] = true
  }
  if (made[item] === true) return true
  const raw: Record<string, number> = hand !== undefined && hand.enabled ? expandRecipe(force, hand.recipe, math.ceil(lacking / productAmount(hand.recipe, item)), undefined, 0, have).raw : { [item]: lacking }
  for (const [k, n] of pairs(raw)) {
    const it = k as string
    if ((before[it] ?? 0) < n && !dug(it) && made[it] !== true) return false
  }
  return true
}

/** What the crew can take now, per item (`takeable`). */
export function takeableStock(faction: FactionState): Record<string, number> {
  const have: Record<string, number> = {}
  for (const h of takeable(faction, getConfig().supplyMinTake)) have[h.item] = (have[h.item] ?? 0) + h.amount
  return have
}

/** Entity types `faction`'s builds clear off their tiles first (`character/cliffs.ts` `obstacleTypes`). */
export function obstacleTypesOf(faction: FactionState): string[] {
  return obstacleTypes(game.forces[faction.force])
}

/** Read live normal connections beside a proposed growth, including pipes absent from the terrain scan or layout. */
export function growthClaimView(name: string, surface: LuaSurface, base: TerrainView): TerrainView {
  const view = claimView(name, surface.name, base, false)
  view.untrackedFluidAt = (x, y, dir) => {
    const targetX = x + DX[dir]
    const targetY = y + DY[dir]
    for (const e of findEntities(surface, { position: { x: x + 0.5, y: y + 0.5 } })) {
      if (!e.valid || e.type === "entity-ghost") continue
      const boxes = e.fluidbox
      for (let i = 1; i <= boxes.length; i++) {
        for (const c of boxes.get_pipe_connections(i)) {
          if (c.connection_type === "normal" && math.floor(c.position.x) === x && math.floor(c.position.y) === y &&
              math.floor(c.target_position.x) === targetX && math.floor(c.target_position.y) === targetY) return true
        }
      }
    }
    return false
  }
  return view
}

/**
 * fx1 seed 11 (g85): the faction's belt and pipe pieces (B573) queued for pickup (an open or claimed clear job) on `surface`,
 * by every tile they cover (a splitter covers two): a plan may route over them. Pre-soak review: clear jobs only (cached by kind), not the whole board.
 * B519: and the splitters a kept line's belt is being swapped in over.
 * B591: of an old mine that still feeds someone (`held.ts`) every piece, but only for a plan that feeds one of its ports
 * (`feeds`): for any other plan it stands.
 */
export function leavingPieces(faction: FactionState, surface: string, feeds?: Record<string, boolean>): Record<number, LuaEntity> {
  const out: Record<number, LuaEntity> = {}
  const mine: Record<number, boolean> = {}
  if (feeds !== undefined) for (const h of HELD.feeding(faction, feeds)) for (const id of h.jobs) mine[id] = true
  const ids = [...activeOfKind(faction.board, "clear")]
  for (const id of activeOfKind(faction.board, "upgrade")) {
    const p = faction.board.jobs[id].payload
    if (p.kind === "upgrade" && p.at !== undefined && p.target.valid && p.target.type === "splitter") ids.push(id)
  }
  for (const id of ids) {
    const job = faction.board.jobs[id]
    if ((job.payload.kind !== "clear" && job.payload.kind !== "upgrade") || job.status === "done" || job.status === "failed") continue
    const t = job.payload.target
    if (!t.valid || t.surface.name !== surface) continue
    if (job.held === true ? mine[id] !== true : !LP.isLine(t.type)) continue
    const box = t.bounding_box
    for (let x = math.floor(box.left_top.x); x < math.ceil(box.right_bottom.x); x++) {
      for (let y = math.floor(box.left_top.y); y < math.ceil(box.right_bottom.y); y++) out[tkey(x, y)] = t
    }
  }
  return out
}

/** Whether the force can craft the slowest underground belt yet (`logistics`). */
export function canTunnel(force: LuaForce): boolean {
  const ug = tiers()[0]?.underground
  const recipe = ug !== undefined ? (prototypeFacts.recipeForItem(ug) ?? ug) : undefined
  return recipe !== undefined && force.recipes[recipe]?.enabled === true
}

/** P147: the longest underground belt the force can build, when it reaches farther than the slowest one. */
export function longestHop(force: LuaForce): { underground: string; maxUnderground: number } | undefined {
  let best = tiers()[0]
  const least = best?.maxUnderground ?? 0
  for (const t of tiers()) {
    const recipe = prototypeFacts.recipeForItem(t.underground) ?? t.underground
    if (t.maxUnderground > best.maxUnderground && force.recipes[recipe]?.enabled === true) best = t
  }
  return best !== undefined && best.maxUnderground > least ? { underground: best.underground, maxUnderground: best.maxUnderground } : undefined
}

/** `factionView` for faction `name` on `surface`; with `ownReserved` false, only other factions' claims. */
export function claimView(name: string | undefined, surface: string, base: TerrainView, ownReserved = true, leavingClear = false, feeds?: Record<string, boolean>): TerrainView {
  const faction = name !== undefined ? storage.factions[name] : undefined
  const reserved = ownReserved ? faction?.brain?.reserved : undefined
  const others = name !== undefined ? otherClaims(name, surface) : []
  const fields = name !== undefined ? otherOreFields(name, surface) : []
  // B15 / D51: the faction's own bootstrap mining sites are clearable ground (evicted when a plan takes it).
  const evictable = evictableTiles(faction?.brain)
  const layout = name !== undefined ? storage.factories?.[name]?.layout : undefined
  const poles = (layout?.poles?.length ?? 0) > 0
  // M7d (D83, proposed): once the faction can blast cliffs, a cliff tile is a clearable obstacle (like a rock) that
  // costs `planner-cliff-clear-cost` more to take: the plan blasts it when that beats the detour.
  // Perf: asked at the first cliff tile only (it reads every supply point's inventory: up to ~12 s a game-minute while a
  // large base planned). A view is used within the tick it was made, so the answer is the one construction would get.
  let blastKnown: boolean | undefined
  const blast = (): boolean => (blastKnown ??= canBlast(faction))
  const cliffCost = getConfig().plannerCliffClearCost
  // D83: once it can make landfill, water stays WATER (shore sites need it) but costs `planner-landfill-cost` to fill.
  const fill = canFill(faction)
  const fillCost = getConfig().plannerLandfillCost
  // Bench3 seed 3333: a pole line across a wide lake planned fills 30+ tiles out, where no crew member can stand within
  // reach; each filled tile would be an island. Water is fillable only within a member's fill reach of land (the crew
  // fills from the shore; a crossing is filled from both shores in, `queueFills`).
  const fillReach = fill ? fillReachTiles() : 0
  // B243 (bench4 seed 3333, game min 177): a pipe crossed a lake by underground hops and surfaced on a ~10×6 island no
  // member can walk to; its ghost was never built. Land cut off by water reads as water here and is never filled
  // (Codex review: fills are queued for real water only, so nothing would connect a dry island tile).
  const isle = islands(base)
  const noShore = base.noShore
  const nearLand: Record<number, boolean> = {}
  const shore = (x: number, y: number): boolean => {
    const k = tkey(x, y)
    const hit = nearLand[k]
    if (hit !== undefined) return hit
    // Codex review: the same disc the fill action stands in (not rays, which missed land off-axis and overreached on
    // diagonals), and only ground a member can stand on (free, or trees/rocks it clears).
    let found = false
    for (const [dx, dy] of fillDisc(fillReach)) {
      const b = base.block(x + dx, y + dy)
      if ((b === FREE || b === TREE || b === ROCK) && !isle(x + dx, y + dy) && !(noShore !== undefined && noShore(x + dx, y + dy))) {
        found = true
        break
      }
    }
    nearLand[k] = found
    return found
  }
  // fx1 seed 11 (g85, 7-9 h): retiring a dry iron mine dropped its routes and queued their 682 pieces for pickup; the
  // goal that re-fed its smelter planned that tick, and the old feed belts still standing at the smelter's ore port read
  // as own walls. Each of 3 attempts searched ~25 game-min (742k expansions) for a path the port's only approach tile
  // walled off. In a plan's view (`leavingClear`), own belt pieces queued for pickup on tiles the layout no longer claims
  // are clearable ground: `stepBuild` adopts their clear jobs and stamps only after they are gone (`adoptLeaving`).
  let leavingTiles: Record<number, LuaEntity> | undefined
  const leaving = (): Record<number, LuaEntity> => (leavingTiles ??= leavingPieces(faction!, surface, feeds))
  const held = faction?.handovers !== undefined
  let heldTiles: Record<number, boolean> | undefined
  const oldOutput = (k: number): boolean => held && (heldTiles ??= heldOutputs(faction!, surface, feeds))[k] === true
  // (No faction: `canBlast` is false.)
  if (name === undefined && reserved === undefined && others.length === 0 && evictable === undefined && !poles && !fill && !held) return base
  const raw = (x: number, y: number): number => {
    const b = base.block(x, y)
    return b !== WATER && b !== UNKNOWN && isle(x, y) ? WATER : b
  }
  // B439: the empty margin rings of the layout's modules (only `belt` reads them as open ground).
  let rings: Record<number, boolean> | undefined
  const look = (x: number, y: number, belt: boolean): number => {
    // B249: the tile's raw block and key once per call (each `raw` is a terrain lookup plus the island check).
    const b = raw(x, y)
    const k = tkey(x, y)
    if (b === CLIFF && blast()) {
      if (others.length > 0 && claimed(others, k)) return FOREIGN
      return ROCK
    }
    // B37: the faction's own pole-line poles (built or ghosts) are clearable ground: the layout's pole tag carries
    // the eviction cost, and a plan that takes the tile evicts the line.
    if (poles && b === OWN && isPoleTag(layout!.occ[k])) return FREE
    if (leavingClear && b === OWN && faction !== undefined && leaving()[k] !== undefined && (layout === undefined || (layout.occ[k] === undefined && layout.routeOcc[k] === undefined))) {
      // Pre-soak review D5: another faction's claim still wins.
      return others.length > 0 && claimed(others, k) ? FOREIGN : TREE
    }
    if (evictable !== undefined && evictable[k] && (layout === undefined || (layout.occ[k] === undefined && layout.routeOcc[k] === undefined))) {
      if (b === FREE || b === TREE || b === ROCK || b === OWN) return TREE
    }
    if (b !== FREE && b !== TREE && b !== ROCK) return b
    if (others.length > 0 && claimed(others, k)) return FOREIGN
    if ((layout === undefined || (layout.occ[k] === undefined && layout.routeOcc[k] === undefined)) && oldOutput(k)) return OWN
    if (reserved === undefined || !reserved[k]) return b
    if (layout !== undefined && (layout.occ[k] !== undefined || layout.routeOcc[k] !== undefined || layout.reserved[k] !== undefined || layout.mine?.[k] !== undefined)) return b
    if (belt && layout !== undefined && (rings ??= layoutMargins(layout))[k]) return b
    return OWN
  }
  return {
    // B371: islands read as water above; real water is the base's.
    wet: (x, y) => isWet(base, x, y),
    clearCost: (x, y) => {
      const b = raw(x, y)
      if (b === CLIFF && blast()) return cliffCost
      if (fill && b === WATER) return (others.length > 0 && claimed(others, tkey(x, y))) || !shore(x, y) || base.block(x, y) !== WATER ? 0 : fillCost
      return base.clearCost?.(x, y) ?? 0
    },
    block: (x, y) => look(x, y, false),
    belt: reserved === undefined || layout === undefined ? undefined : (x, y) => look(x, y, true),
    // D46: ore of another faction's field is not this faction's resource (a drill reaching it is refused, B6).
    ore: (x, y) => {
      const o = base.ore(x, y)
      if (o !== undefined && fields.length > 0 && claimed(fields, tkey(x, y))) return `claimed:${o}`
      return o
    },
    oreTiles:
      base.oreTiles !== undefined
        ? (resource, rect) => (fields.length > 0 ? base.oreTiles!(resource, rect).filter((k) => !claimed(fields, k)) : base.oreTiles!(resource, rect))
        : undefined,
    stamp: base.stamp,
    dryChunk: base.dryChunk,
    scanned: base.scanned,
    fillReach,
    // The terrain behind the view is the faction's own, whose memo also tells what the crew can fill.
    groundMemo: base.groundMemo !== undefined ? (crossing) => base.groundMemo!(crossing, fillReach) : undefined,
  }
}

/**
 * B400 (rx9 seed 5387208, g81/g82: "no room at its fixed spot: structure at -1062,777", 8 plans): whether `claimView`
 * makes a free tile a structure (OWN or FOREIGN) from claims alone, with nothing standing there: another faction's claim,
 * or ground the faction reserves (`brain.reserved`: a module's one-tile margin ring, a bootstrap site) that its layout
 * does not plan on. The layout's own claims are the caller's (pole tags give way there). Mirrors `claimView`'s `block`
 * order on free ground, so a fixed field box (`OIL.fieldModule`) keeps off exactly what `placeFixed` will reject.
 */
export function claimBlocked(name: string, surface: string): (this: void, x: number, y: number) => boolean {
  const faction = storage.factions[name]
  const reserved = faction?.brain?.reserved
  const others = otherClaims(name, surface)
  const evictable = evictableTiles(faction?.brain)
  const layout = storage.factories?.[name]?.layout
  const oldOutputs = faction?.handovers !== undefined ? heldOutputs(faction, surface) : undefined
  return (x, y) => {
    const k = tkey(x, y)
    const planned = layout !== undefined && (layout.occ[k] !== undefined || layout.routeOcc[k] !== undefined)
    if (!planned && oldOutputs?.[k] === true) return true
    // An evictable bootstrap site's tile reads as clearable (TREE) before any claim.
    if (evictable !== undefined && evictable[k] && !planned) return false
    if (others.length > 0 && claimed(others, k)) return true
    if (reserved === undefined || !reserved[k]) return false
    return !(planned || (layout !== undefined && (layout.reserved[k] !== undefined || layout.mine?.[k] !== undefined)))
  }
}

/** One tick of one planner job; `budget`: its share of the planner's work this tick (default: all of it). */
export function stepEntry(entry: PlannerEntry, budget?: number): void {
  const c = getConfig()
  const t = storage.terrains?.[entry.terrain]
  if (t === undefined) return
  if (entry.phase === "scan") {
    entry.scanTicks++
    stepTerrain(t, c.terrainChunksPerTick)
    if (terrainReady(t)) {
      let all = tiers()
      if (entry.maxUnderground !== undefined) all = all.map((x) => ({ ...x, maxUnderground: math.min(x.maxUnderground, entry.maxUnderground!) }))
      const tier = tierByBelt(all, entry.belt) ?? all[0]
      const base = entry.baseFaction !== undefined ? storage.factories?.[entry.baseFaction]?.layout : undefined
      entry.job = newPlanJob(entry.request, tier, base, all)
      entry.job.scanGround = true
      entry.phase = "plan"
    }
    return
  }
  if (entry.phase === "plan") {
    entry.planTicks++
    // Rescans of dirty chunks keep running under budget while planning.
    PF.partStart(PF.PART_PLANNER_SCAN)
    stepTerrain(t, c.terrainChunksPerTick)
    PF.partStop(PF.PART_PLANNER_SCAN)
    // B383: the plan asked for unknown ground its pipe search reached: scan it (no D62 filter, like `requestCorridor`)
    // and hold the plan until it is.
    const want = entry.job!.wantGround
    if (want !== undefined) {
      // Review: tiles off the map read UNKNOWN in scanned chunks too; when nothing asked for is new, scanning cannot help:
      // no more rounds (the search already restarted runs once more on the same ground).
      const fresh = want.filter((ch) => t.chunks[tkey(ch.x, ch.y)] === undefined)
      if (fresh.length === 0) entry.job!.scanGround = false
      for (const ch of fresh) requestArea(t, { x: ch.x * 32, y: ch.y * 32, w: 32, h: 32 })
      entry.job!.wantGround = undefined
      entry.groundWait = fresh
      entry.groundSince = game.tick
      log(`[rival-engineers] plan ${entry.id}: unknown ground lies on its way; scanning ${fresh.length} chunks, then searching again (B383, P142)`)
    }
    if (entry.groundWait !== undefined) {
      // Only the chunks asked for (the faction terrain's queue also holds routine rescans).
      // Review guard: a chunk that never gets scanned must not hold the plan for good (GROUND_WAIT_TICKS, agent value).
      if (game.tick - (entry.groundSince ?? game.tick) < GROUND_WAIT_TICKS) {
        for (const ch of entry.groundWait) if (t.chunks[tkey(ch.x, ch.y)] === undefined) return
      } else entry.job!.scanGround = false // P142: it cannot be looked at: planned without it, never asked for again.
      entry.groundWait = undefined
      entry.groundSince = undefined
    }
    const st = entry.job!.stats
    const w0 = st.work
    const c0 = st.candidates ?? 0
    const e0 = st.expansions
    PF.partStart(PF.PART_PLANNER_VIEW)
    const view = factionView(entry, terrainView(t))
    const policy = entryPolicy(entry)
    PF.partStop(PF.PART_PLANNER_VIEW)
    PF.partStart(PF.PART_PLANNER_STEP)
    const finished = stepPlan(entry.job!, view, prototypeFacts, policy, budget ?? c.plannerWorkPerTick, c.plannerMaxPlanWork)
    PF.partStop(PF.PART_PLANNER_STEP)
    countWork("plannerWork", st.work - w0)
    countWork("placementCandidates", (st.candidates ?? 0) - c0)
    countWork("routerExpansions", st.expansions - e0)
    if (finished) entry.phase = entry.job!.phase === "done" ? "done" : "failed"
    // Soaks (frame dumps on): a plan still planning after a game-minute is captured once, so a slow plan can be replayed
    // and profiled whether it is adopted or not.
    else if (entry.planTicks === SLOW_PLAN_TICKS && c.frameDumpIntervalTicks > 0) exportPlanInput(entry, `rival-engineers/plans/slow/${entry.id}-t${game.tick}.input.lua`, 3000)
    return
  }
  if (entry.build !== undefined && entry.build.phase !== "done") stepBuild(entry)
}

/** B383: the longest a plan waits for the unknown ground its pipe search asked for (1 game-minute; agent value). */
const GROUND_WAIT_TICKS = 3600

/** Plans still planning after this many ticks have their input captured in soaks (`plans/slow/`). */
const SLOW_PLAN_TICKS = 3600

/**
 * The planner's work budget (`planner-work-per-tick`) is the whole mod's, shared by the jobs planning this tick (user,
 * 2026-10-20): each gets an equal share of what is left, and work a job doesn't use passes to the next. A job planning
 * alone gets all of it.
 */
export function onPlannerTick(): void {
  const p = storage.planner
  if (p === undefined) return
  let left = getConfig().plannerWorkPerTick
  let planning = 0
  for (const id of p.order) if (p.entries[id]?.phase === "plan") planning++
  for (const id of p.order) {
    const e = p.entries[id]
    if (e === undefined) continue
    if (e.phase !== "plan") {
      stepEntry(e)
      continue
    }
    const share = math.max(1, math.floor(left / planning))
    const w0 = e.job!.stats.work
    stepEntry(e, share)
    left = math.max(0, left - (e.job!.stats.work - w0))
    planning--
  }
}

// ---------------------------------------------------------------------------------------------------------
// Building

/**
 * Trees and rocks on the tiles a layout (or some of its parts) builds on, and with `cliffs` (D83) the cliffs under its
 * entities. B408 (`fx12b` seed 222, 6.3 h on): not every cliff in a module's box. A pumpjack field is laid out around
 * cliffs (B119, `placeFixed`); a blast was queued for one that no piece stood on, explosives had no source (B266), and
 * the field was given up and planned at the same spot 240 times.
 */
export function obstaclesUnder(surface: LuaSurface, layout: LayoutState, parts?: BuildParts, cliffs = false): LuaEntity[] {
  const types = ["tree", "simple-entity"]
  const out: LuaEntity[] = cliffs ? obstaclesFor(surface, partEntities(layout, parts ?? allParts(layout)), ["cliff"]) : []
  const seen: Record<string, boolean> = {}
  for (const k of parts !== undefined ? partTiles(layout, parts) : layoutTiles(layout)) {
    const x = keyX(k)
    const y = keyY(k)
    for (const e of findEntities(surface, { area: { left_top: { x: x + 0.05, y: y + 0.05 }, right_bottom: { x: x + 0.95, y: y + 0.95 } }, type: types })) {
      const key = `${e.name}@${e.position.x},${e.position.y}`
      if (seen[key]) continue
      seen[key] = true
      out.push(e)
    }
  }
  return out
}

/**
 * M7d (D83): water tiles under the given route and pole entities, to fill first. Modules never stand on water; an
 * underground's span is not built on, so only its two ends count.
 */
export function waterUnderSpecs(surface: LuaSurface, specs: EntitySpec[]): MapPosition[] {
  const out: MapPosition[] = []
  const seen: Record<number, boolean> = {}
  for (const e of specs) {
    const box = prototypes.entity[e.name]?.collision_box
    if (box === undefined) continue
    const turned = e.dir === 4 || e.dir === 12
    const x1 = turned ? -box.right_bottom.y : box.left_top.x
    const x2 = turned ? -box.left_top.y : box.right_bottom.x
    const y1 = turned ? box.left_top.x : box.left_top.y
    const y2 = turned ? box.right_bottom.x : box.right_bottom.y
    const area = { left_top: { x: e.x + math.min(x1, x2), y: e.y + math.min(y1, y2) }, right_bottom: { x: e.x + math.max(x1, x2), y: e.y + math.max(y1, y2) } }
    for (const t of surface.find_tiles_filtered({ area, collision_mask: "water_tile" })) {
      const k = tkey(t.position.x, t.position.y)
      if (seen[k]) continue
      seen[k] = true
      out.push({ x: t.position.x, y: t.position.y })
    }
  }
  return out
}

/**
 * B243 (agent guess): land cut off by water whose flood fill closes within this many tiles is an island. Mainland
 * fills exceed it at once; the island that trapped a build was ~60 tiles. Small: the planner makes a new view (and
 * memo) every step (Codex review).
 */
export const ISLAND_MAX_TILES = 256
// `TerrainView.landChunk` relies on it: a chunk of land (1024 tiles) is always more than an island.
assert(ISLAND_MAX_TILES < 1024, "ISLAND_MAX_TILES must stay under a chunk's 1024 tiles")

/**
 * B514 (`ch10rand` seed 1459426, 6.8-9.0 h): whether leftover ghosts the crew found no path to stand on an island. A route
 * planned before the island was known (B448) was tried 20 rounds; a new plan keeps off it. `noPath`: a walk to one of
 * them failed so.
 */
export function cutOff(base: TerrainView, left: LuaEntity[], noPath: boolean): boolean {
  if (!noPath) return false
  const isle = islands(base)
  for (const gh of left) if (gh.valid && isle(math.floor(gh.position.x), math.floor(gh.position.y))) return true
  return false
}

/**
 * B545 (`c2rand` seed 1677299, 8.1-9.6 h): whether a leftover ghost stands on water nobody can fill: all ground in fill
 * reach is ground the crew found no way to (B505) or an island. The pipe was planned before that was known, each round
 * failed `cannot-place` on the water, and only later plans kept off it.
 */
export function onUnfillable(base: TerrainView, left: LuaEntity[], reach = fillReachTiles()): boolean {
  const noShore = base.noShore
  if (noShore === undefined) return false
  const isle = islands(base)
  for (const gh of left) {
    if (!gh.valid) continue
    const x = math.floor(gh.position.x)
    const y = math.floor(gh.position.y)
    if (base.block(x, y) !== WATER) continue
    let noted = false
    let open = false
    for (const [dx, dy] of fillDisc(reach)) {
      const b = base.block(x + dx, y + dy)
      if (b !== FREE && b !== TREE && b !== ROCK) continue
      if (noShore(x + dx, y + dy)) noted = true
      else if (!isle(x + dx, y + dy)) {
        open = true
        break
      }
    }
    if (noted && !open) return true
  }
  return false
}

/**
 * Whether a land tile is on an island: a 4-connected flood fill over everything but water closes within
 * `ISLAND_MAX_TILES` without reaching unscanned ground (assumed mainland) or a tile already known to be mainland.
 * Memoized per view; every tile a fill visits shares its answer.
 */
export function islands(base: TerrainView): (this: void, x: number, y: number) => boolean {
  const known: Record<number, boolean> = base.islandMemo?.() ?? {}
  // Soak memory (2026-12-17): the memo held an entry for nearly every land tile the planner read (~55 MB 30 game-minutes
  // into seed 11). A tile in a scanned chunk without water is mainland (ISLAND_MAX_TILES < 1024): no flood, no entry.
  const land = base.landChunk !== undefined ? (x: number, y: number): boolean => base.landChunk!(x, y) : undefined
  const large = base.isle
  return (x, y) => {
    if (large !== undefined && large(x, y)) return true
    if (land !== undefined && land(x, y)) return false
    const k0 = tkey(x, y)
    const hit = known[k0]
    if (hit !== undefined) return hit
    // Codex review (B249): water or unscanned ground is no island, and a flood from it would cross the water and
    // poison the shared memo (an island reached over a one-tile channel read as mainland).
    const b0 = base.block(x, y)
    if (b0 === WATER || b0 === UNKNOWN) return false
    const seen: Record<number, boolean> = { [k0]: true }
    const qx = [x]
    const qy = [y]
    let island = true
    for (let i = 0; i < qx.length; i++) {
      if (qx.length > ISLAND_MAX_TILES) {
        island = false
        break
      }
      for (let d = 0; d < 4; d++) {
        const nx = qx[i] + (d === 0 ? 1 : d === 1 ? -1 : 0)
        const ny = qy[i] + (d === 2 ? 1 : d === 3 ? -1 : 0)
        const k = tkey(nx, ny)
        if (seen[k]) continue
        const b = base.block(nx, ny)
        if (b === WATER) continue
        if (b === UNKNOWN || known[k] === false || (land !== undefined && land(nx, ny))) {
          island = false
          break
        }
        seen[k] = true
        qx.push(nx)
        qy.push(ny)
      }
      if (!island) break
    }
    for (let i = 0; i < qx.length; i++) known[tkey(qx[i], qy[i])] = island
    return island
  }
}

/** Offsets within `r` of a tile, nearest first (cached per radius). */
const discs: Record<number, [number, number][]> = registerCache("runtime.discs", {})
function fillDisc(r: number): [number, number][] {
  const hit = discs[r]
  if (hit !== undefined) return hit
  const out: [number, number][] = []
  for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) if ((dx !== 0 || dy !== 0) && dx * dx + dy * dy <= r * r) out.push([dx, dy])
  out.sort((a, b) => a[0] * a[0] + a[1] * a[1] - (b[0] * b[0] + b[1] * b[1]) || a[0] - b[0] || a[1] - b[1])
  discs[r] = out
  return out
}

/** A layout's route and pole entities (or some of its parts'): what may stand on filled water. */
function wetSpecs(layout: LayoutState, parts?: BuildParts): EntitySpec[] {
  const all = parts ?? allParts(layout)
  return partEntities(layout, { modules: [], routes: all.routes, poles: all.poles })
}

/**
 * M7d (D83): fill jobs for the water still under `specs`, one round at a time: a round fills what land is within reach
 * of, so the next starts from there. Rounds go on while each leaves less water (`state.wetLeft`), so any crossing a
 * route made from land is filled from its shores in; a round that filled nothing ends it. Returns the jobs queued.
 */
export function queueFills(faction: FactionState, surface: LuaSurface, specs: EntitySpec[], priority: number | undefined, state: { wetLeft?: number }): JobId[] {
  const item = fillItemFor(game.forces[faction.force])
  if (item === undefined) return []
  const wet = waterUnderSpecs(surface, specs)
  if (wet.length === 0 || (state.wetLeft !== undefined && wet.length >= state.wetLeft)) return []
  state.wetLeft = wet.length
  const out: JobId[] = []
  for (const t of wet) out.push(addFillJob(faction, surface, t, item, priority))
  return out
}

/** B42: every entity `layout` plans, keyed `name@x,y` (`%g`: positions went through module arithmetic). */
export function layoutEntityKeys(layout: LayoutState): Record<string, boolean> {
  const keys: Record<string, boolean> = {}
  for (const e of partEntities(layout, allParts(layout))) keys[string.format("%s@%g,%g", e.name, e.x, e.y)] = true
  return keys
}

/**
 * B42: the faction's own built entities under `ghost` that the layout (`layoutEntityKeys`) does not plan: an obsolete
 * route piece put back, say. Nothing else removes them, so the ghost could never be placed. A live entity with the
 * ghost's own name and position is the planned one already built (B41), not a stray.
 */
export function strayUnder(surface: LuaSurface, force: string, planned: Record<string, boolean>, ghost: LuaEntity): LuaEntity[] {
  const box = ghost.bounding_box
  const area = { left_top: { x: box.left_top.x + 0.05, y: box.left_top.y + 0.05 }, right_bottom: { x: box.right_bottom.x - 0.05, y: box.right_bottom.y - 0.05 } }
  const out: LuaEntity[] = []
  for (const e of findEntities(surface, { area, force })) {
    if (e.type === "entity-ghost" || isPassing(e)) continue
    if (e.name === ghost.ghost_name && e.position.x === ghost.position.x && e.position.y === ghost.position.y) continue
    if (planned[string.format("%s@%g,%g", e.name, e.position.x, e.position.y)]) continue
    out.push(e)
  }
  return out
}

/** B36: a stamped module's buffer chest (ghost or real) is a registered buffer, like a route spec's (`createSpec`). */
function registerModuleBuffers(surface: LuaSurface, force: string, specs: { buffer?: boolean }[], placed: (LuaEntity | undefined)[]): void {
  for (let i = 0; i < specs.length; i++) {
    const e = placed[i]
    if (e !== undefined && specs[i].buffer) registerBuffer(surface, force, e)
  }
}

/**
 * B173 (m7-benchLayers15 g216): whether route piece `e` already stands as the faction's own built entity (same name,
 * position and direction, and the same underground end). Unlike a pole's (B41), a belt's ghost is refused on its live
 * twin: the route into a port whose receive belt already stood failed that one ghost every round for 25 game-minutes.
 * Such a piece is reused as built.
 */
function liveTwin(surface: LuaSurface, force: string, e: EntitySpec): boolean {
  for (const x of findEntities(surface, { name: e.name, position: { x: e.x, y: e.y }, force, limit: 1 })) {
    if (x.supports_direction && x.direction !== e.dir) continue
    if (e.ioType !== undefined && x.belt_to_ground_type !== e.ioType) continue
    return true
  }
  return false
}

function createSpec(surface: LuaSurface, force: string, e: EntitySpec, ghost: boolean): LuaEntity | undefined {
  // B142: a retried build re-stamps the same plan; an existing ghost is the wanted result.
  if (ghost) {
    const existing = ownGhostAt(surface, force, e.name, { x: e.x, y: e.y }, e.dir)
    if (existing !== undefined) return existing
  }
  const params: Record<string, unknown> = { name: ghost ? "entity-ghost" : e.name, position: { x: e.x, y: e.y }, direction: e.dir, force }
  if (ghost) params.inner_name = e.name
  if (e.ioType !== undefined) params.type = e.ioType
  const created = surface.create_entity(params as never)
  if (created !== undefined && e.buffer) registerBuffer(surface, force, created)
  return created
}

/** B380: the tiles under a build's open swaps, and the specs the stamp left out because of them. */
export interface SwapSkip {
  tiles: Record<number, boolean>
  skipped: EntitySpec[]
  seen: Record<string, boolean>
}

/** B380: whether `spec` stands on a tile an open swap still holds; if so, it is recorded as skipped (once). */
function skipSwapping(skip: SwapSkip, spec: EntitySpec): boolean {
  for (const k of specTiles(spec)) {
    if (skip.tiles[k] === true) {
      const key = `${spec.name}@${spec.x},${spec.y}@${spec.dir}@${spec.ioType ?? ""}`
      if (skip.seen[key] !== true) {
        skip.seen[key] = true
        skip.skipped.push(spec)
      }
      return true
    }
  }
  return false
}

/** B380: the tiles of the pieces this build's unfinished swaps (upgrade jobs) are still to replace; undefined when none. */
function openSwapTiles(faction: FactionState, b: BuildState): Record<number, boolean> | undefined {
  let out: Record<number, boolean> | undefined
  for (const id of b.upgradeJobs ?? []) {
    const j = getJob(faction.board, id)
    if (j === undefined || j.status === "done" || j.status === "failed" || j.payload.kind !== "upgrade" || !j.payload.target.valid) continue
    const box = j.payload.target.bounding_box
    for (const t of boxTiles(box.left_top, box.right_bottom, box.orientation)) (out ??= {})[tkey(t.x, t.y)] = true
  }
  return out
}

export interface StampResult {
  entities: LuaEntity[]
  failed: string[]
  /** B142: the specs behind `failed`, so route-only failures can be rerouted instead of abandoning the plan. */
  failedSpecs: EntitySpec[]
}

/** Creates some parts of a layout (modules, routes, poles) as real entities or as ghosts. */
export function stampParts(surface: LuaSurface, force: string, layout: LayoutState, parts: BuildParts, ghost: boolean, skipBelts?: Record<number, boolean>, skipAny?: SwapSkip): StampResult {
  const entities: LuaEntity[] = []
  const failed: string[] = []
  const failedSpecs: EntitySpec[] = []
  const mods: Record<string, boolean> = {}
  for (const id of parts.modules) mods[id] = true
  for (const m of layout.modules) {
    if (!mods[m.id]) continue
    const standing: Record<number, boolean> = {}
    const placed = stampModule(surface, force, m.def, m.origin, { ghost, standing })
    registerModuleBuffers(surface, force, m.def.entities, placed)
    for (let i = 0; i < m.def.entities.length; i++) {
      if (standing[i] === true) continue
      const e = placed[i]
      if (e === undefined) {
        const me = m.def.entities[i]
        failed.push(`${m.id}: ${me.name}@${m.origin.x + me.x},${m.origin.y + me.y}`)
        failedSpecs.push({ name: me.name, x: m.origin.x + me.x, y: m.origin.y + me.y, dir: me.dir ?? 0, owner: m.id })
      } else entities.push(e)
    }
  }
  const routes: BuildParts = { modules: [], routes: parts.routes, poles: [] }
  for (const spec of partEntities(layout, routes)) {
    if (skipBelts?.[tkey(math.floor(spec.x), math.floor(spec.y))] === true && prototypes.entity[spec.name]?.type === "transport-belt") continue
    if (skipAny !== undefined && skipSwapping(skipAny, spec)) continue
    if (ghost && liveTwin(surface, force, spec)) continue
    const e = createSpec(surface, force, spec, ghost)
    if (e === undefined) {
      failed.push(`${spec.owner}: ${spec.name}@${spec.x},${spec.y}`)
      failedSpecs.push(spec)
    } else entities.push(e)
  }
  const poles: BuildParts = { modules: [], routes: [], poles: parts.poles }
  for (const spec of partEntities(layout, poles)) {
    // B41: B37 can re-plan an evicted line through some of the same tiles. Those poles deliberately stay built;
    // Factorio nevertheless permits a pole ghost on top of a live pole, and that ghost can never be revived.
    // Reuse the live pole instead of creating an impossible ghost/place job for it.
    if (ghost && findEntities(surface, { name: spec.name, position: { x: spec.x, y: spec.y }, force, limit: 1 }).length > 0) continue
    // D71 (b) / B152: a replacement pole ghosted ahead of the build, or a pole ghost left by a partial stamp whose
    // other pieces failed. It must join `entities`: stepBuild gives a job to every entity of a successful stamp, and a
    // skipped ghost would stay in the world with no job forever (its line then reads as power in the layout only).
    if (ghost) {
      const existing = findEntities(surface, { ghost_name: spec.name, position: { x: spec.x, y: spec.y }, force, limit: 1 })[0]
      if (existing !== undefined) {
        entities.push(existing)
        continue
      }
    }
    const e = createSpec(surface, force, spec, ghost)
    if (e === undefined) {
      failed.push(`${spec.owner}: ${spec.name}@${spec.x},${spec.y}`)
      failedSpecs.push(spec)
    } else entities.push(e)
  }
  return { entities, failed, failedSpecs }
}

/** Creates a layout's modules and routes as real entities or as ghosts. */
export function stampLayout(surface: LuaSurface, force: string, layout: LayoutState, ghost: boolean, skipBelts?: Record<number, boolean>, skipAny?: SwapSkip): StampResult {
  const entities: LuaEntity[] = []
  const failed: string[] = []
  const failedSpecs: EntitySpec[] = []
  for (const m of layout.modules) {
    const standing: Record<number, boolean> = {}
    const placed = stampModule(surface, force, m.def, m.origin, { ghost, standing })
    registerModuleBuffers(surface, force, m.def.entities, placed)
    for (let i = 0; i < m.def.entities.length; i++) {
      if (standing[i] === true) continue
      const e = placed[i]
      if (e === undefined) {
        const me = m.def.entities[i]
        failed.push(`${m.id}: ${me.name}@${m.origin.x + me.x},${m.origin.y + me.y}`)
        failedSpecs.push({ name: me.name, x: m.origin.x + me.x, y: m.origin.y + me.y, dir: me.dir ?? 0, owner: m.id })
      } else entities.push(e)
    }
  }
  for (const spec of routeEntities(layout)) {
    if (skipBelts?.[tkey(math.floor(spec.x), math.floor(spec.y))] === true && prototypes.entity[spec.name]?.type === "transport-belt") continue
    if (skipAny !== undefined && skipSwapping(skipAny, spec)) continue
    if (ghost && liveTwin(surface, force, spec)) continue
    const e = createSpec(surface, force, spec, ghost)
    if (e === undefined) {
      failed.push(`${spec.owner}: ${spec.name}@${spec.x},${spec.y}`)
      failedSpecs.push(spec)
    } else entities.push(e)
  }
  return { entities, failed, failedSpecs }
}

/**
 * B308: tiles where the faction's current layout taps this plan's routes with a splitter the plan's own copy lacks
 * (`splitterTiles` of the routes outside the plan's parts). Empty when the plan builds on no base.
 */
function newerSplitterTiles(entry: PlannerEntry, layout: LayoutState, built: BuildParts): Record<number, boolean> {
  const base = entry.baseFaction !== undefined ? storage.factories?.[entry.baseFaction]?.layout : undefined
  if (base === undefined || base === layout) return {}
  const mine: Record<number, boolean> = {}
  for (const id of built.routes) for (const k of layout.routes[id]?.tiles ?? []) mine[k] = true
  const known = splitterTiles(layout, built.routes)
  const out: Record<number, boolean> = {}
  for (const [k] of pairs(splitterTiles(base, built.routes))) if (mine[k as number] === true && known[k as number] !== true) out[k as number] = true
  return out
}

/**
 * The new splitters of `parts` that replace a belt of a route outside `parts` (the base layout's), and that tile's centre:
 * a tap's first piece and (B504) a merge's last. Merges were left out: `xx95fix` seeds 3333 and 44444 and `xx95rand` seed
 * 5581724 each lost blue science to one belt picked up at a merge whose splitter then waited its turn.
 */
function tapSpots(layout: LayoutState, parts: BuildParts | undefined): { x: number; y: number; route: RouteId }[] {
  const out: { x: number; y: number; route: RouteId }[] = []
  if (parts === undefined) return out
  const mine: Record<string, boolean> = {}
  for (const id of parts.routes) mine[id] = true
  for (const id of parts.routes) {
    const r = layout.routes[id]
    if (r === undefined) continue
    const st = r.steps[0]
    if (r.tapOf !== undefined && !mine[r.tapOf] && st !== undefined && st.kind === "splitter") out.push({ x: st.x + 0.5, y: st.y + 0.5, route: id })
    const ms = r.mergeSplitter
    const trunk: RouteId | undefined = ms !== undefined ? layout.routeOcc[tkey(ms.x, ms.y)] : undefined
    if (ms !== undefined && trunk !== undefined && trunk !== id && !mine[trunk]) out.push({ x: ms.x + 0.5, y: ms.y + 0.5, route: id })
  }
  return out
}

export function tappedBelts(surface: LuaSurface, layout: LayoutState, parts: BuildParts | undefined, force: string): LuaEntity[] {
  const out: LuaEntity[] = []
  for (const s of tapSpots(layout, parts)) for (const e of findEntities(surface, { type: "transport-belt", force, position: { x: s.x, y: s.y }, limit: 1 })) out.push(e)
  return out
}

/** The splitter of `spot`'s route on that tile, as the entity to build. */
function tapSplitter(layout: LayoutState, spot: { x: number; y: number; route: RouteId }): EntitySpec | undefined {
  const at = tkey(math.floor(spot.x), math.floor(spot.y))
  for (const s of partEntities(layout, { modules: [], routes: [spot.route], poles: [] })) if (prototypes.entity[s.name]?.type === "splitter" && specTiles(s).indexOf(at) >= 0) return s
  return undefined
}

/**
 * B19: a new tap's (B504: or merge's) splitter takes the place of a belt of a built route. B415 (`rx12` seed 5581724, 9.8-11.1 h): the belt was
 * picked up before the build and the splitter then waited its turn among the goal's 2,535 pieces, so the circuits of the
 * blue-science row stopped for 1.3 game-hours. The crew now sets the splitter over the belt as a player does (an
 * in-place swap job), so the trunk runs until then; the stamp leaves its tiles to the swap (B380).
 * B69 (soak vps-d66 seed 5387208): a tap on a route another build has not finished waits while that belt's ghost has a
 * place job (the splitter's ghost cannot go over it, and the build completed without its tap).
 * A belt that cannot be swapped (turned since, or its swap failed) is picked up first, as before. True while waiting.
 */
function tapsPending(b: BuildState, surface: LuaSurface, force: string, layout: LayoutState): boolean {
  const faction = getFaction(b.faction)!
  let wait = false
  for (const spot of tapSpots(layout, b.parts)) {
    const position = { x: spot.x, y: spot.y }
    for (const g of findEntities(surface, { name: "entity-ghost", force, position, limit: 1 })) {
      if (g.ghost_type === "transport-belt" && faction.ghostJobs[g.unit_number!] !== undefined) wait = true
    }
    for (const e of findEntities(surface, { type: "transport-belt", force, position, limit: 1 })) {
      const unit = e.unit_number
      if (unit === undefined) continue
      const clearing = clearJobFor(faction, e) as JobId | undefined
      if (clearing !== undefined) {
        if (b.clearJobs.indexOf(clearing) < 0) b.clearJobs.push(clearing)
        wait = true
        continue
      }
      const tried = b.tapSwaps?.[unit]
      if (tried !== undefined) {
        const j = getJob(faction.board, tried)
        if (j !== undefined && j.status !== "done" && j.status !== "failed") continue
      }
      const s = tapSplitter(layout, spot)
      const swap = tried === undefined && s !== undefined && e.direction === s.dir ? addUpgradeJob(faction, e, s.name, b.priority, { x: s.x, y: s.y }) : undefined
      if (swap !== undefined) {
        ;(b.tapSwaps ??= {})[unit] = swap
        ;(b.upgradeJobs ??= []).push(swap)
        continue
      }
      if (b.tapCleared?.[unit] === true) continue
      ;(b.tapCleared ??= {})[unit] = true
      b.clearJobs.push(addClearJob(faction, e, b.priority))
      wait = true
    }
  }
  return wait
}

/**
 * B415: a tap whose swap failed is built the old way: its belt is picked up, then the splitter ghosted. Called once every
 * swap is over; true while a belt is still being picked up or a splitter was just ghosted.
 */
function retryTaps(entry: PlannerEntry, faction: FactionState, b: BuildState): boolean {
  if (b.tapSwaps === undefined) return false
  const surface = game.surfaces[entry.surface]
  const layout = entry.job!.layout
  // A belt that is not swapped yet gets its clear job here (its swap was tried).
  if (tapsPending(b, surface, entry.force, layout)) return true
  // It may have queued a swap for a belt placed since: that one runs first.
  if (b.upgradeJobs !== undefined && anyUnfinished(faction, b.upgradeJobs)) return true
  let queued = false
  for (const spot of tapSpots(layout, b.parts)) {
    const s = tapSplitter(layout, spot)
    if (s === undefined) continue
    if (findEntities(surface, { name: s.name, force: entry.force, position: { x: spot.x, y: spot.y }, limit: 1 }).some((e) => e.direction === s.dir)) continue
    // `createSpec` returns the splitter's own ghost when it stands already.
    const g = createSpec(surface, entry.force, s, true)
    if (g === undefined) {
      log(`[rival-engineers] plan ${entry.id}: the tap splitter at ${s.x},${s.y} could not be swapped in or ghosted (B415)`)
      continue
    }
    if (g.unit_number !== undefined && faction.ghostJobs[g.unit_number] !== undefined) continue
    ;(b.ghosts ??= []).push(g)
    const id = addPlaceJob(faction, g, { priority: b.priority })
    if (id !== undefined) {
      b.placeJobs.push(id)
      queued = true
    }
  }
  return queued
}

/**
 * Turns a finished plan into Job Board work for its faction: clear jobs now, ghosts and place jobs once the clearing
 * is done (`stepBuild`).
 */
export function startBuild(entry: PlannerEntry, opts: { fuel?: { item: string; count: number }; priority?: number; parts?: BuildParts; clear?: LuaEntity[]; breakAfter?: LuaEntity[] } = {}): BuildState {
  if (entry.phase !== "done" || entry.job === undefined) error(`plan ${entry.id} is not done`)
  const faction = getFaction(entry.faction ?? "")
  if (faction === undefined) error(`plan ${entry.id} has no faction`)
  const surface = game.surfaces[entry.surface]
  const clearJobs: JobId[] = []
  // Re-entrant: an adoption resumed after a Lua error must not queue the same target twice.
  // M7c.9: a target with an open clear job (another goal's, or a resumed adoption's) is waited on too: before, the
  // build skipped it and placed its ghosts while the tree still stood.
  const queueClear = (e: LuaEntity): void => {
    // B591: what still feeds its consumer goes last (`laidAhead`).
    if (e.valid && HELD.holds(faction, e)) return
    const open = e.valid ? (clearJobFor(faction, e) as JobId | undefined) : undefined
    if (open !== undefined) {
      if (clearJobs.indexOf(open) < 0) clearJobs.push(open)
      return
    }
    clearJobs.push(addClearJob(faction, e, opts.priority))
  }
  // B266 (Codex review): the build clears every cliff under its parts once the recipe is unlocked, even if the item ran
  // out since planning: the blast job then waits, and the factory gives the location up if the item has no source.
  for (const e of obstaclesUnder(surface, entry.job.layout, opts.parts, blastUnlocked(faction))) queueClear(e)
  // M7d (D83): water under routes and poles is filled first (the plan only crosses it when the faction can make landfill).
  const fillState: { wetLeft?: number } = {}
  for (const id of queueFills(faction, surface, wetSpecs(entry.job.layout, opts.parts), opts.priority, fillState)) clearJobs.push(id)
  // B15: entities of evicted bootstrap sites under the plan.
  for (const e of opts.clear ?? []) if (e.valid) queueClear(e)
  // B19/B415: a new splitter tap on a built route replaces that route's belt in place, once the clearing is done (`tapsPending`).
  const queued: Record<number, boolean> = {}
  for (const e of tappedBelts(surface, entry.job.layout, opts.parts, faction.force)) if (e.unit_number !== undefined) queued[e.unit_number] = true
  // B56: the faction's own stale belt pieces on the new routes' tiles (an older copy of a rerouted connection).
  if (opts.parts !== undefined) {
    for (const e of staleUnderRoutes(surface, faction.force, entry.job.layout, opts.parts.routes)) {
      if (e.unit_number !== undefined && queued[e.unit_number]) continue
      queueClear(e)
    }
  }
  entry.build = { phase: "clear", faction: faction.name, clearJobs, placeJobs: [], fuel: opts.fuel, priority: opts.priority, failed: [], parts: opts.parts, wetLeft: fillState.wetLeft }
  if (HELD.feeding(faction, portsFed(entry)).length > 0) entry.build.ahead = "lay"
  // D71 (b) (user decision in-session 2026-10-30): make before break. Evicted pole lines (`breakAfter`) are picked up
  // only after the plan's new poles stand; until then they keep the modules they served powered (two-faction seed 222:
  // a goal that evicted 22 poles left most of the factory dark for ~30 game-min while its 153-entity build went up).
  // B611 (`pass-fixed` seed 8080808, 9.2 h): the poles inside the plan's own modules too. The plan counts on them to carry
  // the power round (`stepPlanPoles`), but they went up with their modules: 182 poles, six mines and rows among them, were
  // dark for 11 minutes, until a pole of a new plastic row stood.
  const breakAfter = (opts.breakAfter ?? []).filter((e) => e.valid)
  const poleWait: PoleWait = { specs: [], blockers: [] }
  const poleJobs = breakAfter.length > 0 && opts.parts !== undefined ? placeReplacementPoles(surface, faction, partEntities(entry.job.layout, { modules: opts.parts.modules, routes: [], poles: opts.parts.poles }), clearJobs, breakAfter, opts, poleWait) : []
  if (poleJobs.length > 0 || poleWait.specs.length > 0) {
    entry.build.phase = "poles"
    entry.build.poleJobs = poleJobs
    entry.build.breakAfter = breakAfter
    entry.build.poleWait = poleWait
  } else if (breakAfter.length > 0) entry.build.clearLast = breakAfter
  return entry.build
}

/**
 * D71 (b): ghosts the electric poles among `specs` whose tiles nothing still has to be cleared from (`clearJobs`), with
 * place jobs, so they stand before the poles they replace are picked up. Poles where an obstacle or an old entity goes
 * first are left out; a pole of another kind on the tile of one it replaces (`old`) is swapped in over it (`swapPole`);
 * `wait` collects those whose tiles a job is clearing (B483), for `stagedPolesPending`.
 */
export function placeReplacementPoles(surface: LuaSurface, faction: FactionState, specs: EntitySpec[], clearJobs: JobId[], old: LuaEntity[], opts: { fuel?: { item: string; count: number }; priority?: number }, wait?: PoleWait): JobId[] {
  return placeBeforeBreak(surface, faction, specs, clearJobs, old, (type) => type === "electric-pole", opts, wait)
}

/**
 * B360: a reroute's new pieces that can stand beside the old line without touching it: plain belts, pipes and poles.
 * Undergrounds pair with the nearest matching end (a new entrance could take an old exit and cut the live line);
 * splitters and pumps join lines; inserters move items.
 */
export function beforeBreak(type: string): boolean {
  return type === "electric-pole" || LP.isPlain(type)
}

/** Unit offsets of the four directions (2.0 `defines.direction`: north 0, east 4, south 8, west 12). */
const DIR_STEP: Record<number, [number, number]> = { 0: [0, -1], 4: [1, 0], 8: [0, 1], 12: [-1, 0] }

/**
 * B618 (`both614` seed 7718665, from 440 min on): the free tiles an old mine that still produces (`held.ts`) puts items on:
 * ahead of its belts, splitters and underground exits, and under its drills' and inserters' drop points. It is in no plan any
 * more; the red science belt was laid beside its splitter and filled with iron ore. A mine whose
 * ports the plan itself feeds (`feeds`) does not count: that plan takes its place.
 */
export function heldOutputs(faction: FactionState, surface: string, feeds?: Record<string, boolean>): Record<number, boolean> {
  const out: Record<number, boolean> = {}
  const own = feeds !== undefined ? HELD.feeding(faction, feeds) : []
  for (const h of faction.handovers ?? []) {
    if (own.indexOf(h) >= 0) continue
    for (const id of h.jobs) {
      const t = HELD.removes(getJob(faction.board, id)?.payload)
      if (t === undefined || t.surface.name !== surface) continue
      if (t.type === "mining-drill" || t.type === "inserter") {
        out[tkey(math.floor(t.drop_position.x), math.floor(t.drop_position.y))] = true
        continue
      }
      if (!LP.isBelt(t.type) || (t.type === "underground-belt" && t.belt_to_ground_type === "input")) continue
      const d = DIR_STEP[t.direction as number]
      if (d === undefined) continue
      const box = t.bounding_box
      for (const c of boxTiles(box.left_top, box.right_bottom, box.orientation)) out[tkey(c.x + d[0], c.y + d[1])] = true
    }
  }
  return out
}

/**
 * Codex review (B360): whether an early piece would connect to a live entity the moment it is built, changing the working
 * line before the rest of the reroute exists. A pipe joins every fluid box beside it (two live segments joined can pass
 * the pipeline extent, or a new branch drains the old one); a belt side-loads the live belt it faces, and a live belt
 * facing its tile feeds it. Such pieces wait for the break like the rest. `source` (B591): tiles of the module the new line
 * starts at: its belt may feed the new one, which then fills up while the old line still works.
 */
function touchesLiveLine(surface: LuaSurface, faction: FactionState, spec: EntitySpec, type: string, source?: (this: void, x: number, y: number) => boolean): boolean {
  if (type === "pipe" || type === "pipe-to-ground") {
    for (const [, d] of pairs(DIR_STEP)) {
      const near = findEntities(surface, { position: { x: spec.x + d[0], y: spec.y + d[1] }, force: faction.force, limit: 4 })
      for (const e of near) if (e.valid && e.fluidbox !== undefined && e.fluidbox.length > 0 && e.type !== "entity-ghost") return true
    }
    return false
  }
  if (type === "transport-belt" || type === "underground-belt") {
    const out = DIR_STEP[spec.dir] ?? DIR_STEP[0]
    for (const e of findEntities(surface, { position: { x: spec.x + out[0], y: spec.y + out[1] }, force: faction.force, limit: 4 })) {
      if (e.valid && LP.isBelt(e.type)) return true
    }
    for (const [, d] of pairs(DIR_STEP)) {
      for (const e of findEntities(surface, { position: { x: spec.x + d[0], y: spec.y + d[1] }, force: faction.force, limit: 4 })) {
        if (!e.valid || !LP.isBelt(e.type) || source?.(math.floor(e.position.x), math.floor(e.position.y)) === true) continue
        const f = DIR_STEP[e.direction as number]
        // By the tile looked at, not the entity's middle: a splitter lies on two.
        if (f !== undefined && d[0] + f[0] === 0 && d[1] + f[1] === 0) return true
      }
    }
  }
  return false
}

/**
 * B633 (`norep9` seed 5387208, 168-176 min): a small pole with a medium one planned on its tile was picked up first (B207), and
 * the sulfur row it fed had no power for 7.4 min. The job that swaps the one of `old` on `spec`'s tile into it instead.
 */
function swapPole(surface: LuaSurface, faction: FactionState, spec: EntitySpec, old: LuaEntity[], priority?: number): JobId | undefined {
  const proto = prototypes.entity[spec.name]
  if (proto.type !== "electric-pole" || proto.fast_replaceable_group === undefined) return undefined
  const e = findEntities(surface, { type: "electric-pole", position: { x: spec.x, y: spec.y }, force: faction.force, limit: 1 })[0]
  if (e === undefined || e.name === spec.name || e.prototype.fast_replaceable_group !== proto.fast_replaceable_group || old.indexOf(e) < 0) return undefined
  return addUpgradeJob(faction, e, spec.name, priority)
}

/**
 * D71 (b) / B360 make before break: places the specs whose prototype type `types` accepts and whose box is clear of
 * `clearJobs`' targets and of `old` (pieces still to be picked up), as ghosts with place jobs. Returns the jobs.
 */
export function placeBeforeBreak(surface: LuaSurface, faction: FactionState, specs: EntitySpec[], clearJobs: JobId[], old: LuaEntity[], types: (this: void, type: string, spec: EntitySpec) => boolean, opts: { fuel?: { item: string; count: number }; priority?: number }, wait?: PoleWait, source?: (this: void, x: number, y: number) => boolean): JobId[] {
  const blocked: { x1: number; y1: number; x2: number; y2: number; job?: JobId }[] = []
  for (const e of old) {
    if (!e.valid) continue
    const b = e.bounding_box
    blocked.push({ x1: b.left_top.x, y1: b.left_top.y, x2: b.right_bottom.x, y2: b.right_bottom.y })
  }
  for (const id of clearJobs) {
    const j = getJob(faction.board, id)
    // B327: a tile still to be filled blocks a replacement pole too (it was ghosted on water before its landfill).
    if (j !== undefined && j.payload.kind === "fill") {
      // B483 (review): filled ground blocks nothing any more.
      if (j.status === "done") continue
      const p = j.payload.position
      blocked.push({ x1: p.x, y1: p.y, x2: p.x + 1, y2: p.y + 1, job: id })
      continue
    }
    const t = j !== undefined && j.payload.kind === "clear" ? j.payload.target : undefined
    if (t === undefined || !t.valid) continue
    const b = t.bounding_box
    blocked.push({ x1: b.left_top.x, y1: b.left_top.y, x2: b.right_bottom.x, y2: b.right_bottom.y, job: id })
  }
  // Pre-soak review D7 (fx1 seed 11 g85): another build's pieces queued for pickup block an early piece too.
  for (const id of activeOfKind(faction.board, "clear")) {
    const j = faction.board.jobs[id]
    const t = j.payload.kind === "clear" && j.status !== "done" && j.status !== "failed" ? j.payload.target : undefined
    if (t === undefined || !t.valid || (!LP.isLine(t.type) && j.held !== true)) continue
    const b = t.bounding_box
    blocked.push({ x1: b.left_top.x, y1: b.left_top.y, x2: b.right_bottom.x, y2: b.right_bottom.y, job: id as JobId })
  }
  const out: JobId[] = []
  for (const spec of specs) {
    const proto = prototypes.entity[spec.name]
    if (proto === undefined || !types(proto.type, spec)) continue
    const hw = (proto?.tile_width ?? 1) / 2
    const hh = (proto?.tile_height ?? 1) / 2
    const over = blocked.filter((b) => spec.x + hw > b.x1 && spec.x - hw < b.x2 && spec.y + hh > b.y1 && spec.y - hh < b.y2)
    if (over.length > 0) {
      // B633: a pole over an old one of another kind is swapped where it stands (its wires stay): the grid is never cut.
      const swapped = over.every((b) => b.job === undefined) ? swapPole(surface, faction, spec, old, opts.priority) : undefined
      if (swapped !== undefined) {
        out.push(swapped)
        continue
      }
      // B483: a pole waits only for open jobs. Ground under a piece that goes with the break, or whose clearing failed,
      // is left to the normal stamp.
      if (wait === undefined || proto.type !== "electric-pole" || over.some((b) => b.job === undefined)) continue
      // B644 (`merge31` seed 1212121): a held old mine goes only once this build has laid its line (`laidAhead`), after this
      // phase. The two waited for each other until the old mine was empty, 155 game-min.
      if (over.some((b) => getJob(faction.board, b.job!)?.held === true)) continue
      const open = over.filter((b) => {
        const s = getJob(faction.board, b.job!)?.status
        return s !== undefined && s !== "done" && s !== "failed"
      })
      if (open.length < over.length) continue
      wait.specs.push(spec)
      for (const b of open) if (wait.blockers.indexOf(b.job!) < 0) wait.blockers.push(b.job!)
      continue
    }
    if (findEntities(surface, { name: spec.name, position: { x: spec.x, y: spec.y }, force: faction.force, limit: 1 }).length > 0) continue
    if (touchesLiveLine(surface, faction, spec, proto.type, source)) continue
    const g = createSpec(surface, faction.force, spec, true)
    if (g === undefined) continue
    markDirty(surface.name, g.bounding_box.left_top, g.bounding_box.right_bottom)
    const id = addPlaceJob(faction, g, { fuel: opts.fuel, priority: opts.priority })
    if (id !== undefined) out.push(id)
  }
  return out
}

/** B591: whether no standing underground of the same kind lies in line with `spec`, near enough to pair with it. */
function aloneInLine(surface: LuaSurface, faction: FactionState, spec: EntitySpec): boolean {
  const reach = pairReach(spec.name) ?? 0
  const upright = spec.dir === 0 || spec.dir === 8
  const dx = upright ? 0.1 : reach
  const dy = upright ? reach : 0.1
  return findEntities(surface, { name: spec.name, force: faction.force, area: { left_top: { x: spec.x - dx, y: spec.y - dy }, right_bottom: { x: spec.x + dx, y: spec.y + dy } }, limit: 1 }).length === 0
}

/** B591: whether an old piece is in the way of `specs`: on their tiles or beside them, or an underground a new one could pair with. */
function wayOf(specs: EntitySpec[]): (this: void, old: LuaEntity) => boolean {
  const near: Record<number, boolean> = {}
  const line: Record<string, Record<number, boolean>> = {}
  for (const e of specs) {
    for (const k of specTiles(e)) {
      near[k] = true
      for (const [, d] of pairs(DIR_STEP)) near[tkey(keyX(k) + d[0], keyY(k) + d[1])] = true
    }
    const reach = pairReach(e.name)
    if (reach === undefined) continue
    const upright = e.dir === 0 || e.dir === 8
    for (let i = -reach; i <= reach; i++) (line[e.name] ??= {})[tkey(math.floor(e.x) + (upright ? 0 : i), math.floor(e.y) + (upright ? i : 0))] = true
  }
  return (t) => {
    const box = t.bounding_box
    return boxTiles(box.left_top, box.right_bottom, box.orientation).some((c) => near[tkey(c.x, c.y)] === true || line[t.name]?.[tkey(c.x, c.y)] === true)
  }
}

/** B591: the held pick-ups in the way of `specs`. */
function heldInWay(faction: FactionState, olds: HELD.Handover[], specs: EntitySpec[]): JobId[] {
  const inWay = wayOf(specs)
  const out: JobId[] = []
  for (const h of olds) for (const id of h.jobs) {
    const j = getJob(faction.board, id)
    const t = j?.held === true ? HELD.removes(j.payload) : undefined
    if (t !== undefined && inWay(t)) out.push(id)
  }
  return out
}

/**
 * B614: of the `old` pieces a rebuilt line leaves behind, those in the way of what is still to be placed of `add`. Only these
 * must go before the last pieces: `power613` seed 7718665 picked up 835 pieces along 900 tiles before it placed the last 82,
 * and the copper smelter had no ore for over an hour.
 */
export function inTheWay(surface: LuaSurface, faction: FactionState, add: EntitySpec[], old: LuaEntity[]): LuaEntity[] {
  const leaving: Record<number, boolean> = {}
  for (const e of old) leaving[e.unit_number ?? 0] = true
  const rest = add.filter((s) => findEntities(surface, { name: s.name, position: { x: s.x, y: s.y }, force: faction.force, limit: 1 }).every((e) => leaving[e.unit_number ?? 0] === true))
  const inWay = wayOf(rest)
  return old.filter((e) => inWay(e))
}

/** How far an underground belt or pipe pairs; undefined for anything else. */
function pairReach(name: string): number | undefined {
  const type = prototypes.entity[name]?.type
  if (type === "underground-belt") return prototypeFacts.entity(name)?.maxUnderground ?? 5
  return type === "pipe-to-ground" ? prototypeFacts.entity(name)?.maxPipeUnderground ?? 10 : undefined
}

/**
 * B591: first everything of the build that does not touch what stands, then the old mine is let go. Of the lines, splitters
 * and pumps wait (they join lines); of the modules, those with a piece of the old mine on or beside their ground. The old mine
 * goes once every port it still feeds is this far, or has no build under way (`fuel.ts` `serviceHeld`): the first of two
 * inputs to get its line must not cut off the other. True once it is gone and the rest can be stamped.
 */
function laidAhead(entry: PlannerEntry, faction: FactionState, b: BuildState): boolean {
  const surface = game.surfaces[entry.surface]
  const layout = entry.job!.layout
  const ports = portsFed(entry)
  const olds = HELD.feeding(faction, ports)
  if (olds.length === 0) {
    b.ahead = undefined
    return true
  }
  const opts = { fuel: b.fuel, priority: b.priority }
  const parts = b.parts ?? allParts(layout)
  if (b.ahead === "lay") {
    b.ahead = "wait"
    const from: Record<string, boolean> = {}
    for (const c of entry.request.connections) if (c.from !== undefined) from[`m:${c.from.module}`] = true
    const free = (e: EntitySpec): boolean => {
      for (const k of specTiles(e)) {
        for (const o of findEntities(surface, { force: faction.force, area: { left_top: { x: keyX(k) + 0.1, y: keyY(k) + 0.1 }, right_bottom: { x: keyX(k) + 0.9, y: keyY(k) + 0.9 } } })) {
          if (o.valid && o.type !== "character" && o.type !== "car" && o.type !== "entity-ghost") return false
        }
      }
      return true
    }
    const all = partEntities(layout, parts)
    const pre = preflightSpecs(surface, faction, layout, all, `the tiles of plan ${entry.id}`)
    const jobs: JobId[] = []
    // Whole modules only: the final stamp does not look at them again.
    if (b.parts !== undefined) {
      for (const id of b.parts.modules) {
        const own = partEntities(layout, { modules: [id], routes: [], poles: [] })
        if (own.some((e) => pre.blocked[specKey(e)] !== undefined || !free(e)) || heldInWay(faction, olds, own).length > 0) continue
        const r = stampParts(surface, entry.force, layout, { modules: [id], routes: [], poles: [] }, true)
        if (r.failed.length > 0) {
          // A piece could not be placed: the whole module waits for the final stamp, which retries it.
          for (const g of r.entities) if (g.valid) g.destroy()
          continue
        }
        ;(b.aheadModules ??= []).push(id)
        for (const g of r.entities) {
          ;(b.aheadGhosts ??= []).push(g)
          markDirty(entry.surface, g.bounding_box.left_top, g.bounding_box.right_bottom)
          const job = addPlaceJob(faction, g, opts)
          if (job !== undefined) jobs.push(job)
        }
      }
    }
    const lines = partEntities(layout, { modules: [], routes: parts.routes, poles: parts.poles }).filter((e) => pre.blocked[specKey(e)] === undefined)
    for (const id of placeBeforeBreak(surface, faction, lines, b.clearJobs, [], (type, spec) => {
      if (type === "splitter" || type === "pump") return false
      return (pairReach(spec.name) === undefined || aloneInLine(surface, faction, spec)) && free(spec)
    }, opts, undefined, (x, y) => from[layout.occ[tkey(x, y)] ?? ""] === true)) jobs.push(id)
    for (const id of jobs) (b.poleJobs ??= []).push(id)
    log(`[rival-engineers] plan ${entry.id}: lays ${jobs.length} of ${all.length} pieces while ${olds.map((h) => h.role).join(", ")} still produces (B591)`)
  }
  if (b.ahead === "wait") {
    if (polesPending(faction, b.poleJobs ?? [], opts)) return false
    b.ahead = "ready"
    // B614: the consumer has no feed from here until the rest stands, so the rest goes ahead of other building.
    b.priority = math.max(b.priority ?? 0, HELD.SWITCH_JOB_PRIORITY)
    // What is in the way of the rest goes first, and the stamp waits for it.
    const theirs: Record<number, boolean> = {}
    for (const h of olds) for (const id of h.jobs) {
      const j = getJob(faction.board, id)
      const t = j?.held === true ? HELD.removes(j.payload) : undefined
      if (t !== undefined) theirs[t.unit_number ?? 0] = true
    }
    const rest = partEntities(layout, { ...parts, modules: parts.modules.filter((m) => b.aheadModules === undefined || b.aheadModules.indexOf(m) < 0) })
      .filter((e) => findEntities(surface, { name: e.name, position: { x: e.x, y: e.y }, force: faction.force, limit: 1 }).every((o) => theirs[o.unit_number ?? 0] === true))
    for (const id of heldInWay(faction, olds, rest)) {
      const j = getJob(faction.board, id)!
      j.priority = math.max(j.priority, b.priority ?? 0)
      b.clearJobs.push(id)
    }
    for (const h of olds) for (const p of h.ports) if (ports[p] === true && h.ready.indexOf(p) < 0) h.ready.push(p)
  }
  return false
}

/** Ticks before a replacement pole whose job failed for want of the item gets a new place job. */
const POLE_RETRY_TICKS = 1800

/**
 * D71 (b) make before break: true while a replacement pole is still to stand. m7-b219 seed 3333: a pole job failed
 * `missing-item` (the poles were still being made) and the phase moved on, picking up the old line before the new one
 * stood. Such a job gets a new one after POLE_RETRY_TICKS (`poleJobs` is updated in place); other failures end the wait.
 */
export function polesPending(faction: FactionState, poleJobs: JobId[], opts: { fuel?: { item: string; count: number }; priority?: number }): boolean {
  let pending = false
  for (let i = 0; i < poleJobs.length; i++) {
    const j = getJob(faction.board, poleJobs[i])
    if (j === undefined || j.status === "done") continue
    if (j.status !== "failed") {
      pending = true
      continue
    }
    const p = j.payload
    if (j.failure !== "missing-item" || (p.kind !== "place" && p.kind !== "upgrade") || !(p.kind === "place" ? p.ghost : p.target).valid) continue
    pending = true
    if (game.tick - (j.finishedTick ?? 0) < POLE_RETRY_TICKS) continue
    const id = p.kind === "place" ? addPlaceJob(faction, p.ghost, opts) : addUpgradeJob(faction, p.target, p.name, opts.priority)
    if (id !== undefined) poleJobs[i] = id
  }
  return pending
}

/**
 * Perf (session-only, keyed by the list): the index of a job last found unfinished in a build's job list. `stepBuild`
 * asks every tick whether any job of a list is unfinished; a big build scanned thousands of finished jobs per tick to
 * reach its few open ones. The witness is checked first (still that id at that index, still open or claimed); any other
 * answer comes from the full scan, so it is the scan's answer. A load starts empty.
 */
const unfinishedAt = new WeakMap<JobId[], number>()

function anyUnfinished(faction: FactionState, ids: JobId[]): boolean {
  const w = unfinishedAt.get(ids)
  if (w !== undefined && w < ids.length) {
    const j = getJob(faction.board, ids[w])
    if (j !== undefined && j.status !== "done" && j.status !== "failed") return true
  }
  for (let i = 0; i < ids.length; i++) {
    const j = getJob(faction.board, ids[i])
    if (j !== undefined && j.status !== "done" && j.status !== "failed") {
      unfinishedAt.set(ids, i)
      return true
    }
  }
  return false
}

/**
 * eff6 seed 3333 (g94), B624: `pieces` cut a running line and are picked up last (`clearLast`). `startBuild` may already
 * have queued a clear job for one (B19: a belt under a new tap's splitter; B56: own pieces on a new route's tiles); an
 * open one is withdrawn, so the line keeps running meanwhile. A claimed one stays (it is under way).
 * B441 (`mf23` seed 222 g165, 10.8-14.7 h): a belt under a new tap's splitter does not wait. The splitter is swapped in over
 * it (B415, `tapsPending`), so the line is never cut; deferring it held every new piece of the build until all 2,658
 * swaps were done, for two belts (a build with nothing deferred goes on at once, B380).
 */
export function pickUpLast(faction: FactionState, b: BuildState, pieces: LuaEntity[], tick: number, layout?: LayoutState): void {
  const taps: Record<number, number> = {}
  if (layout !== undefined) {
    for (const spot of tapSpots(layout, b.parts)) {
      const s = tapSplitter(layout, spot)
      if (s !== undefined) taps[tkey(math.floor(spot.x), math.floor(spot.y))] = s.dir
    }
  }
  for (const e of pieces) {
    if (!e.valid) continue
    const id = clearJobFor(faction, e)
    const job = id !== undefined ? getJob(faction.board, id) : undefined
    if (job !== undefined && job.status === "open") {
      failJob(faction.board, id!, "it cuts a running line: picked up last (B624)", tick)
      const i = b.clearJobs.indexOf(id as JobId)
      if (i >= 0) b.clearJobs.splice(i, 1)
    } else if (job !== undefined) continue
    if (e.type === "transport-belt" && taps[tkey(math.floor(e.position.x), math.floor(e.position.y))] === e.direction) continue
    ;(b.clearLast ??= []).push(e)
  }
}

/**
 * B499 (`xx95p93` seed 1212121 g103, from 5.5 h): with a pick-up put last, the whole build waits for it. A belt of
 * a line it does not rework (the first power plant's coal, where a second feed joins) was still picked up at once: the
 * plant stood without coal for over 2 h behind 3,755 swaps. Such a build picks up every standing belt and pipe
 * last. With nothing put last it goes on at once, and so do its pick-ups.
 */
export function pickUpLinesLast(faction: FactionState, b: BuildState, tick: number, layout?: LayoutState): void {
  if ((b.clearLast ?? []).length === 0) return
  const lines: LuaEntity[] = []
  for (const id of b.clearJobs) {
    const p = getJob(faction.board, id)?.payload
    if (p?.kind === "clear" && p.target.valid && LP.isLine(p.target.type)) lines.push(p.target)
  }
  pickUpLast(faction, b, lines, tick, layout)
}

/**
 * B483: `polesPending`, and the replacement poles whose ground was still being cleared (`poleWait`): each gets its ghost
 * once the jobs on its tiles have ended. Until then the poles they replace stay up (jj71 seed 44444: a 33-pole line had
 * only its poles on free ground when the old one went, and two iron mines had no power for an hour).
 */
export function stagedPolesPending(surface: LuaSurface, faction: FactionState, b: { clearJobs: JobId[]; poleJobs?: JobId[]; poleWait?: PoleWait; breakAfter?: LuaEntity[] }, opts: { fuel?: { item: string; count: number }; priority?: number }): boolean {
  const jobs = (b.poleJobs ??= [])
  if (polesPending(faction, jobs, opts)) return true
  const w = b.poleWait
  if (w === undefined || w.specs.length === 0) return false
  if (anyUnfinished(faction, w.blockers.filter((id) => getJob(faction.board, id)?.held !== true))) return true
  const next: PoleWait = { specs: [], blockers: [] }
  const placed = placeReplacementPoles(surface, faction, w.specs, b.clearJobs, b.breakAfter ?? [], opts, next)
  for (const id of placed) jobs.push(id)
  b.poleWait = next
  return placed.length > 0 || next.specs.length > 0
}

/**
 * B624 (review): build `b` is given up before its stamp, but the lines it was to change stay as it planned them (tucked
 * underground, say). Their old pieces go now and what closes them follows (`placePendingGhosts`). Its old poles stay up: what
 * was to replace them goes with the build.
 */
export function finishLines(surface: LuaSurface, faction: FactionState, b: BuildState): void {
  if (b.ghosts !== undefined || b.closes === undefined) return
  const after: JobId[] = []
  for (const e of b.clearLast ?? []) if (e.valid && LP.isLine(e.type)) after.push(claimClearJob(faction, e, HELD.SWITCH_JOB_PRIORITY))
  for (const id of b.clearJobs) {
    const j = getJob(faction.board, id)
    if (j !== undefined && j.payload.kind === "clear" && j.payload.target.valid && LP.isLine(j.payload.target.type) && j.status !== "done" && j.status !== "failed") after.push(id)
  }
  const going: Record<number, boolean> = {}
  for (const id of after) {
    const p = getJob(faction.board, id)!.payload
    if (p.kind === "clear") going[p.target.unit_number ?? 0] = true
  }
  for (const s of b.closes) {
    // A piece an in-place swap is turning into it stands there: that job goes on.
    if (findEntities(surface, { type: LP.LINE_PIECES, position: { x: s.x, y: s.y }, force: faction.force }).some((e) => going[e.unit_number ?? 0] !== true)) continue
    ;(faction.pendingGhosts ??= []).push({ name: s.name, x: s.x, y: s.y, dir: s.dir, ioType: s.ioType, after, priority: HELD.SWITCH_JOB_PRIORITY, owner: s.owner })
  }
  b.clearLast = undefined
  b.closes = undefined
}

/** B625: true while a goal that took poles of build `b` over has some of its own still to place. */
export function takenPolesPending(surface: LuaSurface, faction: FactionState, b: { takenOver?: TakenOver[] }): boolean {
  if (b.takenOver === undefined) return false
  const goals = storage.factories?.[faction.name]?.goals ?? []
  b.takenOver = b.takenOver.filter((t) => goals.some((g) => g.id === t.goal && g.status === "building") &&
    t.poles.some((p) => findEntities(surface, { name: p.name, position: { x: p.x, y: p.y }, force: faction.force, limit: 1 }).length === 0))
  if (b.takenOver.length > 0) return true
  b.takenOver = undefined
  return false
}

/** B624: of `specs`, the line pieces and poles that do not stand yet: what a cut line waits for. */
export function notStanding(surface: LuaSurface, faction: FactionState, specs: EntitySpec[]): EntitySpec[] {
  return specs.filter((s) => {
    const type = prototypes.entity[s.name]?.type
    return (LP.isLine(type) || type === "electric-pole") &&
      findEntities(surface, { name: s.name, position: { x: s.x, y: s.y }, force: faction.force, limit: 1 }).length === 0
  })
}

/**
 * B624: queues the pick-up of `clearLast`, ahead of other building, once `specs` can go up right after. An old pole that is
 * not in their way is ordinary work nothing waits for (as in B614). True if the stamp has to wait.
 */
function cutLines(surface: LuaSurface, faction: FactionState, b: BuildState, specs: EntitySpec[]): boolean {
  const last = (b.clearLast ?? []).filter((e) => e.valid)
  b.clearLast = undefined
  if (last.length === 0) return false
  b.cut = true
  const first: Record<number, boolean> = {}
  for (const e of inTheWay(surface, faction, specs, last.filter((x) => x.type === "electric-pole"))) first[e.unit_number ?? 0] = true
  let waits = false
  for (const e of last) {
    if (e.type === "electric-pole" && first[e.unit_number ?? 0] !== true) {
      if (clearJobFor(faction, e) === undefined) addClearJob(faction, e, b.priority)
      continue
    }
    b.clearJobs.push(claimClearJob(faction, e, HELD.SWITCH_JOB_PRIORITY))
    waits = true
  }
  return waits
}

/** B645: takes the lines another goal has dropped since build `b` was planned off it (`stillPlanned`). */
function dropGoneLines(entry: PlannerEntry, faction: FactionState, b: BuildState): void {
  const live = storage.factories?.[faction.name]?.layout
  if (live === undefined) return
  const gone = b.parts?.routes.filter((r) => live.routes[r] === undefined) ?? []
  if (gone.length > 0) {
    b.extraAdd = [...(b.extraAdd ?? []), ...partEntities(entry.job!.layout, { modules: [], routes: gone, poles: [] })]
    b.parts!.routes = b.parts!.routes.filter((r) => live.routes[r] !== undefined)
  }
  if (b.extraAdd !== undefined) {
    const kept = stillPlanned(live, b.extraAdd)
    if (kept.length < b.extraAdd.length) log(`[rival-engineers] plan ${entry.id}: leaves out ${b.extraAdd.length - kept.length} pieces of lines dropped since it was planned (B645)`)
    b.extraAdd = kept
  }
  if (b.closes !== undefined) b.closes = stillPlanned(live, b.closes)
}

export function stepBuild(entry: PlannerEntry): void {
  const b = entry.build!
  const faction = getFaction(b.faction)
  if (faction === undefined) return
  if (b.phase === "poles") {
    if (stagedPolesPending(game.get_surface(entry.surface)!, faction, b, { fuel: b.fuel, priority: b.priority })) return
    // The replacement poles stand: the evicted ones go once the rest is cleared (B624).
    b.clearLast = [...(b.clearLast ?? []), ...(b.breakAfter ?? [])]
    b.breakAfter = undefined
    b.poleWait = undefined
    b.phase = "clear"
    return
  }
  if (b.phase === "clear") {
    // Pre-soak review D3: pieces appended after the swaps (a resumed adoption) are still picked up.
    // B380 (`fx4` seed 11, 5.7-6.4 h): only removals wait for the swaps. g105 upgraded ~1,190 belt pieces in place with
    // nothing to pick up, and the whole build (a new coal fuel route among it) waited for every swap; the fast belts came
    // from a stock row starved of iron, whose smelters waited for that coal. With nothing deferred, the build goes on and
    // the swaps finish as board jobs.
    if ((b.clearLast ?? []).length > 0) {
      if (b.upgradeJobs !== undefined && anyUnfinished(faction, b.upgradeJobs)) return
      if (takenPolesPending(game.surfaces[entry.surface], faction, b)) return
    }
    if (anyUnfinished(faction, b.clearJobs)) return
    // M7d (D83): water still under the parts (a tile no land was within reach of) gets another round of fills, starting
    // from the land the last round made.
    const more = queueFills(faction, game.surfaces[entry.surface], wetSpecs(entry.job!.layout, b.parts), b.priority, b)
    if (more.length > 0) {
      for (const id of more) b.clearJobs.push(id)
      return
    }
    dropGoneLines(entry, faction, b)
    if (b.ahead !== undefined && !laidAhead(entry, faction, b)) return
    // B138: a failed ghost must not let the plan advance to "place" and finish with a hole. Retry on the factory's build
    // round cadence (1800 ticks); the factory goal counts the rounds and relocates after `build-stuck-rounds`.
    if (b.retryAt !== undefined && game.tick < b.retryAt) return
    b.failed.length = 0
    b.hard = undefined
    b.badTiles = undefined
    const surface = game.surfaces[entry.surface]
    const layout = entry.job!.layout
    if (tapsPending(b, surface, entry.force, layout)) return
    // B144: a ghost of an earlier, abandoned route (or a completion ghost the layout never got) cannot be built and
    // blocks a different entity's ghost on its tile. Remove only ghosts on the plan's tiles that no live plan of the
    // faction owns (so another goal's build is untouched), and report each one: it is a leak, not routine. Two pieces on one tile, or a tile another planned piece owns, reject
    // the plan before any ghost is created (creating over a ghost deletes it).
    const parts = b.parts !== undefined && b.aheadModules !== undefined ? { ...b.parts, modules: b.parts.modules.filter((m) => b.aheadModules!.indexOf(m) < 0) } : b.parts
    const built = parts ?? allParts(layout)
    const pre = preflightSpecs(surface, faction, layout, partEntities(layout, built), `the tiles of plan ${entry.id}`)
    if (pre.swept > 0) log(`[rival-engineers] plan ${entry.id}: removed ${pre.swept} ORPHAN GHOST(s) off its tiles (each reported above: a leak to fix upstream)`)
    const hardTiles: Vec[] = []
    let hardReason: string | undefined
    for (const [, why] of pairs(pre.blocked)) {
      hardReason = hardReason ?? why.reason
      hardTiles.push(why.at)
    }
    if (hardReason !== undefined) {
      b.hard = hardReason
      b.badTiles = hardTiles
      log(`[rival-engineers] plan ${entry.id}: rejected before stamping: ${hardReason}`)
      b.retryAt = game.tick + 1800
      return
    }
    if ((b.clearLast ?? []).length > 0) {
      const specs = [...partEntities(layout, built), ...(b.extraAdd ?? [])]
      if (!partsReady(faction, entry.id, notStanding(surface, faction, b.closes ?? [])) || cutLines(surface, faction, b, specs)) return
    }
    // B144: an own belt/splitter the plan does not want on a tile is picked up first (a different-type own ghost was
    // swept above); the retry then stamps the planned piece instead of failing ten rounds and relocating.
    // B308 (b306r seed 44444, 11.2 h): the faction's layout may have tapped this plan's routes since it was planned. The
    // tap's live splitter read as a stale piece under the plan's belt and was picked up: coal stopped reaching the steel
    // row and the robot line, and every repair failed after. The plan's belts on those tiles are left to the tap.
    const tapped = newerSplitterTiles(entry, layout, built)
    // eff1 seed 11: a reworked route's pieces (`extraAdd`) too: a tier swap that failed left the old piece there.
    // B380: a piece an open swap of this build still has to replace is not stale: the stamp leaves its tiles alone.
    const swapTiles = b.upgradeJobs !== undefined ? openSwapTiles(faction, b) : undefined
    const onSwap = (e: EntitySpec): boolean => swapTiles !== undefined && specTiles(e).some((k) => swapTiles[k] === true)
    const own = [...partEntities(layout, built), ...(b.extraAdd ?? [])].filter((e) => (tapped[tkey(math.floor(e.x), math.floor(e.y))] !== true || prototypes.entity[e.name]?.type !== "transport-belt") && !onSwap(e))
    let staleQueued = false
    // Pre-soak review D1/D1b (fx1 seed 11 g85): a piece queued for pickup under one of the plan's specs is not the plan's
    // piece, even with the same name and facing (the live-twin reuse would adopt it, then its pickup would leave a hole;
    // a module ghost over it is refused). Its clear job is this build's: the stamp waits until it is gone.
    const goingAt = leavingPieces(faction, surface.name, portsFed(entry))
    for (const e of own) {
      const going = leavingPipesBeside(surface, faction, e)
      for (const k of specTiles(e)) if (goingAt[k]?.valid) going.push(goingAt[k])
      for (const p of going) {
        const open = clearJobFor(faction, p) as JobId | undefined
        if (open === undefined) continue
        if (b.clearJobs.indexOf(open) < 0) b.clearJobs.push(open)
        staleQueued = true
      }
    }
    for (const e of staleUnderSpecs(surface, entry.force, own)) {
      const open = clearJobFor(faction, e) as JobId | undefined
      if (open !== undefined) {
        if (b.clearJobs.indexOf(open) < 0) b.clearJobs.push(open)
      } else b.clearJobs.push(addClearJob(faction, e, b.priority))
      staleQueued = true
    }
    if (staleQueued) {
      log(`[rival-engineers] plan ${entry.id}: picking up its own stale belt and pipe pieces before stamping`)
      return
    }
    const skip: SwapSkip | undefined = swapTiles !== undefined ? { tiles: swapTiles, skipped: [], seen: {} } : undefined
    const r = parts !== undefined ? stampParts(surface, entry.force, layout, parts, true, tapped, skip) : stampLayout(surface, entry.force, layout, true, tapped, skip)
    for (const f of r.failed) b.failed.push(`ghost ${f}`)
    b.failedSpecs = r.failedSpecs
    if (r.failed.length > 0) {
      // B144: an overlap inside the plan's own list, a foreign entity or a structure cannot be cleared by a retry. Fail
      // the goal now, before its place jobs exist, and record the tiles so the next plan avoids them.
      const hard = hardGhostFailure(surface, faction, layout, r.failedSpecs)
      if (hard !== undefined) {
        b.hard = hard.reason
        b.badTiles = hard.tiles
      }
      log(`[rival-engineers] plan ${entry.id}: ${r.failed.length} ghosts could not be created: ${r.failed.slice(0, 6).join("; ")}${hard !== undefined ? ` (hard: ${hard.reason})` : ""}`)
      b.retryAt = game.tick + 1800
      return
    }
    b.retryAt = undefined
    // B591: a piece laid ahead whose job failed is still a ghost: it gets another job with the rest.
    const stamped: LuaEntity[] = [...r.entities, ...(b.aheadGhosts ?? []).filter((g) => g.valid)]
    // B23: a completed shared mine's new entities (a base module not in `parts`) join the same build.
    if (b.extraAdd !== undefined) {
      // B66 (5387208): the plan's own pole lines can put a pole on a completion pole's spot, and a pole can be built
      // there between planning and this stamp. Factorio accepts the second ghost (on the first ghost, or on the live
      // pole) but it can never be revived: its place job fails `cannot-place` forever and the goal stalls.
      const have: Record<string, boolean> = {}
      for (const g of stamped) if (g.valid) have[`${g.ghost_name}@${g.position.x},${g.position.y}`] = true
      for (const s of b.extraAdd) {
        if (have[`${s.name}@${s.x},${s.y}`]) continue
        if (skip !== undefined && skipSwapping(skip, s)) continue
        if (findEntities(surface, { name: s.name, position: { x: s.x, y: s.y }, force: entry.force, limit: 1 }).length > 0) continue
        have[`${s.name}@${s.x},${s.y}`] = true
        const e = createSpec(surface, entry.force, s, true)
        if (e === undefined) b.failed.push(`ghost ${s.owner}: ${s.name}@${s.x},${s.y}`)
        else stamped.push(e)
      }
    }
    b.ghosts = stamped
    if (skip !== undefined && skip.skipped.length > 0) b.swapSkipped = skip.skipped
    for (const g of stamped) {
      const id = addPlaceJob(faction, g, { fuel: b.fuel, priority: b.priority })
      if (id !== undefined) b.placeJobs.push(id)
    }
    partsPlaced(faction, entry.id)
    if (b.cut === true) {
      const closes: Record<string, boolean> = {}
      for (const s of b.closes ?? []) closes[`${s.name}@${s.x},${s.y}`] = true
      HELD.hurryLines(faction, b.placeJobs, (g) => closes[`${g.ghost_name}@${g.position.x},${g.position.y}`] === true)
    }
    // Ghost creation raises no event: mark their chunks for the terrain model (they are planned own structures).
    for (const g of stamped) if (g.valid) markDirty(entry.surface, g.bounding_box.left_top, g.bounding_box.right_bottom)
    b.phase = "place"
    return
  }
  if (b.phase === "place") {
    if (anyUnfinished(faction, b.placeJobs)) return
    if (b.swapSkipped !== undefined && !skippedSwapsDone(entry, faction, b)) return
    b.phase = "done"
  }
}

/** B380: true once the swaps the stamp left tiles for are finished; failed ones are reported (their pieces stay). */
function skippedSwapsDone(entry: PlannerEntry, faction: FactionState, b: BuildState): boolean {
  if (b.upgradeJobs !== undefined && anyUnfinished(faction, b.upgradeJobs)) return false
  if (retryTaps(entry, faction, b)) return false
  let failed = 0
  for (const id of b.upgradeJobs ?? []) if (getJob(faction.board, id)?.status === "failed") failed++
  if (failed > 0) log(`[rival-engineers] plan ${entry.id}: ${failed} in-place swap(s) failed; their pieces stay at the old tier until a repair replaces them (B380)`)
  b.swapSkipped = undefined
  return true
}

// ---------------------------------------------------------------------------------------------------------
// Graph export (D29)

export function entryGraph(entry: PlannerEntry): FactoryGraph | undefined {
  if (entry.job === undefined) return undefined
  const force = game.forces[entry.force]
  const researched: Record<string, boolean> = {}
  if (force !== undefined) for (const [name, tech] of pairs(force.technologies)) if (tech.researched) researched[name as string] = true
  const g = buildGraph(entry.job.layout, entryPolicy(entry), { tiers: tiers(), researched })
  g.faction = entry.faction
  g.tick = game.tick
  return g
}

/** Writes the graph of a plan to script-output/<file> (JSON). Returns false if there is none. */
export function exportGraph(entry: PlannerEntry, file: string): boolean {
  const g = entryGraph(entry)
  if (g === undefined) return false
  helpers.write_file(file, helpers.table_to_json(g as never))
  return true
}

/**
 * Writes what a plan job starts from (request, base layout, belt tiers, policy, and the terrain the plan sees over the
 * request's region as character rows) to script-output/<file> as a Lua chunk, so a failed in-game plan can be replayed
 * as a T1 test (mod/unit/fixtures, see plan-replay.test.ts). Regions wider than `maxSide` tiles are skipped.
 */
/** Tiles of ground exported around a connection's built end outside the plan region (a router window's reach). */
const EXPORT_SOURCE_MARGIN = 32

export function exportPlanInput(entry: PlannerEntry, file: string, maxSide = 400): boolean {
  const t = storage.terrains?.[entry.terrain]
  const r = entry.request.region
  if (t === undefined || r.w > maxSide || r.h > maxSide) {
    log(`[rival-engineers] plan input ${file} not exported: ${t === undefined ? "no terrain" : `region ${r.w}x${r.h} over ${maxSide}`}`)
    return false
  }
  // The routers' windows reach the built modules a connection starts or ends at, which can lie outside the region (a
  // coal mine 340 tiles out on seed 44444 g65): export the ground around them too, or the replay reads it as unknown
  // and fails a route the game routed.
  let area: Rect = { x: r.x, y: r.y, w: r.w, h: r.h }
  const baseLayout = entry.baseFaction !== undefined ? storage.factories?.[entry.baseFaction]?.layout : undefined
  if (baseLayout !== undefined) {
    for (const c of entry.request.connections) {
      for (const ref of present(c.from, c.to)) {
        const m = findModule(baseLayout, ref.module)
        if (m === undefined) continue
        const pad = inflate(m.rect, EXPORT_SOURCE_MARGIN)
        const x1 = math.min(area.x, pad.x)
        const y1 = math.min(area.y, pad.y)
        const next = { x: x1, y: y1, w: math.max(area.x + area.w, pad.x + pad.w) - x1, h: math.max(area.y + area.h, pad.y + pad.h) - y1 }
        if (next.w <= maxSide && next.h <= maxSide) area = next
      }
    }
  }
  // `fx10` seed 222: a crude line's way round a lake left the region, and the replay without that ground searched another.
  const searched = entry.job?.searchedBox
  if (searched !== undefined) {
    const next = unionRect(area, inflate(searched, EXPORT_SOURCE_MARGIN))
    if (next.w <= maxSide && next.h <= maxSide) area = next
  }
  const view = factionView(entry, terrainView(t))
  const blockChars = [".", "T", "R", "#", "X", "~", "C", "?"]
  const oreChars: Record<string, string> = { "iron-ore": "i", "copper-ore": "c", coal: "k", stone: "s" }
  const unknownChar = blockChars[UNKNOWN] ?? "?"
  const blocks: string[] = []
  const ores: string[] = []
  // Perf: rows are run-length encoded as they are read (a large base's capture spans ~2,500 tiles a side: building
  // per-tile arrays first took ~37 s of one tick). Each run is `<count><char>`, as before.
  for (let y = area.y; y < area.y + area.h; y++) {
    const b: string[] = []
    const o: string[] = []
    let bc = ""
    let bn = 0
    let oc = ""
    let on = 0
    const xEnd = area.x + area.w
    const cy = math.floor(y / 32)
    let x = area.x
    while (x < xEnd) {
      const spanEnd = math.min(xEnd, (math.floor(x / 32) + 1) * 32)
      // Perf (soak captures): an unscanned chunk reads UNKNOWN with no ore through every view (`claimView` returns
      // UNKNOWN as is), so its span joins the runs whole: ~29% of a large base's 1800x1950 capture region.
      if (t.chunks[tkey(math.floor(x / 32), cy)] === undefined) {
        const n = spanEnd - x
        if (bc === unknownChar) bn += n
        else {
          if (bn > 0) b.push(`${bn}${bc}`)
          bc = unknownChar
          bn = n
        }
        if (oc === ".") on += n
        else {
          if (on > 0) o.push(`${on}${oc}`)
          oc = "."
          on = n
        }
        x = spanEnd
        continue
      }
      for (; x < spanEnd; x++) {
        const cb = blockChars[view.block(x, y)] ?? "?"
        if (cb === bc) bn++
        else {
          if (bn > 0) b.push(`${bn}${bc}`)
          bc = cb
          bn = 1
        }
        const ore = view.ore(x, y)
        const co = ore === undefined ? "." : (oreChars[ore] ?? "o")
        if (co === oc) on++
        else {
          if (on > 0) o.push(`${on}${oc}`)
          oc = co
          on = 1
        }
      }
    }
    if (bn > 0) b.push(`${bn}${bc}`)
    if (on > 0) o.push(`${on}${oc}`)
    blocks.push(b.join(""))
    ores.push(o.join(""))
  }
  let all = tiers()
  if (entry.maxUnderground !== undefined) all = all.map((x) => ({ ...x, maxUnderground: math.min(x.maxUnderground, entry.maxUnderground!) }))
  const data = {
    id: entry.id,
    tick: game.tick,
    request: entry.request,
    belt: entry.belt,
    tiers: all,
    base: entry.baseFaction !== undefined ? storage.factories?.[entry.baseFaction]?.layout : undefined,
    policy: entryPolicy(entry),
    origin: { x: area.x, y: area.y },
    // M7c.8: rows are run-length encoded (`<count><char>`): a remote oil field's plan spans ~2,500 tiles a side.
    rle: true,
    blocks,
    ores,
  }
  helpers.write_file(file, serpent.dump(data))
  return true
}

/** Tiles per tick. */
export function beltSpeed(belt: string): number {
  return prototypeFacts.entity(belt)?.beltSpeed ?? 0.03125
}
