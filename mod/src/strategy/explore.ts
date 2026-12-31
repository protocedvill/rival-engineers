// Radars (D56) and exploration past the home zone (D62). Kept out of factory.ts (its Lua main chunk is near the
// 200-local limit); the factory passes its context and a few hooks.

import { LuaEntity, LuaForce, LuaSurface, OnSectorScannedEvent } from "factorio:runtime"
import { Config } from "../config"
import { prototypeFacts } from "../modules/prototype-facts"
import { keyX, keyY, Rect, tkey, Vec } from "../planner/grid"
import { groundBetween, GroundAnswer, nearestTile } from "../planner/ground"
import { freeOrePatches, freePatchRate } from "../planner/placement"
import type { LayoutPolicy } from "../planner/policy"
import * as RT from "../planner/runtime"
import { fillReachTiles } from "../character/cliffs"
import { landCutOff, requestArea, scanChunk, terrainView } from "../planner/terrain"
import { BuildParts, partEntities } from "../planner/build-list"
import { findModule, LayoutState } from "../planner/layout"
import * as LG from "../planner/logical"
import * as Arms from "./arms"
import type { FactionState } from "../jobs/types"
import type { FactoryGoal, FactoryState } from "./factory"

// The knowledge-failure classifier lives in `shared/` (pure, T1-tested); re-exported here so the factory keeps using
// one namespace and its Lua main chunk does not gain a local (it is close to the 200 limit).
export { exhausted } from "../shared/exhausted"
// M7d.5: the roboport network, through the same namespace for the same reason.
export { robotHub, robotsStep, robotsUpkeep } from "./robots"
export { bufferChest, upgradeOutputChests } from "./provider-chests"
// B144: the bad-build tile ledger, through the same namespace (the factory is close to Lua's local limit).
export { badBuildRects, recordBadBuild } from "../planner/bad-build"
export { hardGhostFailure, lazyPlanned, specTiles } from "../planner/conflicts"
// M7d.5/B67: planned pole ghosts whose place jobs were lost, through the same namespace for the factory local budget.
export { adoptPlannedPoles, dropEvictedPoleGhosts, dropPolesFromBuilding } from "./ghost-adopt"
export { handOverStalled } from "./hand-over"
export { giveUpGrowth, recountBuilt, unbuiltPieces } from "./give-up"
import { exploreNeed, ExploreNeed, needsNewSource, Producer, SourceNode } from "../shared/explore-need"

/** D56: radar goals that may fail before the faction stops trying. */
const RADAR_MAX_FAILED = 2
/** D56: the base radar module's graph role (outposts: "radar:N1", ...). */
export const RADAR_ROLE = "radar"

export interface ExploreCtx {
  faction: { name: string }
  f: FactoryState
  config: Config
  force: LuaForce
  surface: LuaSurface
  tick: number
  entities: Record<string, string>
  waiting: string[]
}

export interface ExploreHooks {
  /** What keeps a new radar goal from starting now (another plan, no power), if anything. */
  busy: (this: void) => string | undefined
  /** Starts a radar goal (graph role, outpost site or none for the base radar); returns its goal id. */
  /** Undefined when the goal could not start now (B309: nothing changes; the next pass tries again). */
  startRadar: (this: void, role: string, site?: FactoryGoal["site"]) => string | undefined
}

/** D62: the home zone's radius (tiles): bootstrap exploration (H7) and plan regions stop there. */
export function homeRadius(ctx: ExploreCtx): number {
  return ctx.config.scanRadius * Arms.HOME_SCANS
}

/**
 * B368 (user, in-session 2026-12-08: "wider search"): how far a mine or pumpjack field looks around the hub before the
 * radar search: the home zone, or the base radar's sector-scan reach if that is farther (game data: 480 tiles for the
 * vanilla radar). The base radar scans that ground anyway, one chunk per ~33 s; generating it for the search finds a
 * patch there now. Seed 11 with the faction's starting area clear of the origin's: crude 401 tiles out, past the
 * 384-tile home zone, which would have started a radar search for it.
 */
export function mineRadius(ctx: ExploreCtx): number {
  return math.max(homeRadius(ctx), radarReach(ctx).sector)
}

function minesAny(g: FactoryGoal): boolean {
  for (const n of g.nodes) if (n.generator === "mining-outpost" || n.generator === "pumpjack-field") return true
  return false
}

/** The radar's scan reach (game data): nearby square in chunks, sector scan in tiles from the radar. */
function radarReach(ctx: ExploreCtx): { nearby: number; sector: number } {
  const p = prototypes.entity[ctx.entities.radar ?? "radar"]
  return { nearby: p?.get_max_distance_of_nearby_sector_revealed() ?? 3, sector: ((p?.get_max_distance_of_sector_revealed() ?? 14) + 1) * 32 }
}

/** D102: the radar's sector range in chunks around its own chunk (game data; 14 for the vanilla radar). */
function radarSectorChunks(ctx: ExploreCtx): number {
  return prototypes.entity[ctx.entities.radar ?? "radar"]?.get_max_distance_of_sector_revealed() ?? 14
}

function radarRecipe(ctx: ExploreCtx): boolean {
  const radar = ctx.entities.radar ?? "radar"
  return ctx.force.recipes[prototypeFacts.recipeForItem(radar) ?? radar]?.enabled === true
}

/**
 * D62: the plan region of goal `g` (radius `r` around the hub, within the home zone) plus the ground explored past
 * it: an outpost's own arm strip, or for a goal with a mine every outpost's sector-scan reach and every strip.
 */
export function planRegion(ctx: ExploreCtx, g: FactoryGoal, r: number): Rect {
  const f = ctx.f
  const c = f.center
  let region: Rect = { x: c.x - r, y: c.y - r, w: 2 * r, h: 2 * r }
  if (g.site !== undefined) return Arms.rectUnion(region, g.site.strip)
  if (f.arms === undefined) return region
  // B115: a pumpjack field mines a fluid resource: it searches the explored ground too.
  if (!minesAny(g)) return region
  const reach = radarReach(ctx).sector
  region = Arms.rectUnion(region, Arms.homeRect(c, mineRadius(ctx)))
  for (const o of f.arms.outposts) region = Arms.rectUnion(region, { x: o.x - reach, y: o.y - reach, w: 2 * reach, h: 2 * reach })
  for (const s of f.arms.strips) region = Arms.rectUnion(region, s)
  return region
}

/** D62: what goal `g`'s plan may scan: the home zone, every explored strip (its own too), and charted chunks. */
export function knownGround(ctx: ExploreCtx, g: FactoryGoal): Arms.KnownGround {
  const explored = [...(ctx.f.arms?.strips ?? [])]
  if (g.site !== undefined) for (const r of g.site.strips ?? [g.site.strip]) explored.push(r)
  return { home: Arms.homeRect(ctx.f.center, minesAny(g) ? mineRadius(ctx) : homeRadius(ctx)), explored, scanned: ctx.f.radarChunks }
}

/**
 * A pumpjack field chosen from wells the faction has seen becomes known ground under its whole footprint (agent design,
 * proposed): its box reaches past the wells, and on seed 11 the explored square ended at chunk row 0 while the box went
 * on to y = 32, so its fixed-spot check read "terrain unknown" on every attempt. Recorded with the radar-scanned chunks.
 */
export function knowRect(f: FactoryState, r: Rect): void {
  f.radarChunks ??= {}
  for (let cy = math.floor(r.y / 32); cy <= math.floor((r.y + r.h - 1) / 32); cy++) {
    for (let cx = math.floor(r.x / 32); cx <= math.floor((r.x + r.w - 1) / 32); cx++) f.radarChunks[tkey(cx, cy)] = true
  }
}

/** B115: whether goal `g`'s plan may read chunk (cx, cy) (the planner's rule, for searches outside the planner). */
export function chunkKnownFor(ctx: ExploreCtx, g: FactoryGoal): (this: void, cx: number, cy: number) => boolean {
  const known = knownGround(ctx, g)
  return (cx, cy) => Arms.chunkKnown(cx, cy, known, (x, y) => ctx.force.is_chunk_charted(ctx.surface, { x, y }))
}

/**
 * P43 (a) (user, 2026-10-21): a radar charts nothing for a force with no players, but its sector scan still runs
 * (nearest chunks first, one per ~33 s at full power) and raises this event: the scanned chunk becomes known ground for
 * its faction's plans (generated and scanned when a plan needs it).
 */
export function onSectorScanned(e: OnSectorScannedEvent): void {
  const radar = e.radar
  if (!radar.valid) return
  const force = radar.force.name
  for (const name of storage.factionOrder) {
    if (storage.factions[name]?.force !== force) continue
    const f = storage.factories?.[name]
    if (f === undefined) return
    f.radarChunks ??= {}
    f.radarChunks[tkey(e.chunk_position.x, e.chunk_position.y)] = true
    return
  }
}

/** The outpost's radar entity near `pos`, if it is still there. */
function radarAt(ctx: ExploreCtx, pos: Vec): LuaEntity | undefined {
  for (const e of ctx.surface.find_entities_filtered({ area: [[pos.x - 3, pos.y - 3], [pos.x + 3, pos.y + 3]], type: "radar", force: ctx.force })) if (e.valid) return e
  return undefined
}

/**
 * D56 (user, 2026-10-20): once power is built and the radar can be made, one radar module goes up at the base, planned
 * and powered like any module. D62: what it charts past the home zone counts as explored once outposts are needed.
 */
export function baseRadar(ctx: ExploreCtx, hooks: ExploreHooks): void {
  const f = ctx.f
  if (!ctx.config.factoryRadar || hooks.busy() !== undefined || LG.nodeByRole(f.graph, RADAR_ROLE) !== undefined) return
  let failed = 0
  for (const g of f.goals) {
    if (g.kind !== "radar") continue
    if (g.status === "planning" || g.status === "building") return
    if (g.site !== undefined) continue
    if (g.status === "done") return
    if (g.status === "failed") failed++
  }
  if (failed >= RADAR_MAX_FAILED || !radarRecipe(ctx)) return
  log(`[rival-engineers] faction ${ctx.faction.name}: D56 radar goal`)
  hooks.startRadar(RADAR_ROLE)
}

/**
 * D62: goal `g` found no free `ore` patch on known ground: build the next radar outpost before its kind plans again
 * (unless a search is on whose outpost is still being built or scanned: then the failure just waits for it).
 */
/**
 * Returns whether goals of `g`'s kind now wait for the search (`exploreHolds`). B319: false when a search of another kind
 * is building or scanning an outpost: this goal's kind is not held by it, and the caller must hold it another way.
 */
export function exploreFor(ctx: ExploreCtx, g: FactoryGoal, ore: string): boolean {
  const f = ctx.f
  const ex = f.explore
  const need = searchNeed(ctx, ore)
  // P71 (a): a goal now fails for want of an ore while a search started ahead runs: the search becomes this goal's,
  // keeping the outposts it has built (and the one it is building or scanning).
  if (ex !== undefined && ex.ahead === true) {
    ex.ahead = undefined
    ex.resource = ore
    ex.kind = g.kind
    ex.need = need
    log(`[rival-engineers] faction ${ctx.faction.name}: EXPLORING (D62) since tick ${ex.since} (${need}): goal ${g.id} (${g.kind}) found no free ${ore} patch; the search started ahead (P71) is now its search (${ex.outposts} outposts, phase ${ex.phase})`)
  }
  if (ex === undefined) {
    f.explore = { resource: ore, kind: g.kind, since: ctx.tick, phase: "outpost", outposts: 0, need }
    log(`[rival-engineers] faction ${ctx.faction.name}: EXPLORING (D62) since tick ${ctx.tick} (${need}): goal ${g.id} (${g.kind}) found no free ${ore} patch within ${mineRadius(ctx)} tiles or on explored ground; radar outposts N, E, S, W in turn`)
    return true
  }
  // An outpost is being built or scanned already: this failure waits for it like the others.
  // B323 (Codex review of B322): only if the search holds this goal (`exploreHolds`): a goal of the same kind that failed
  // for another resource and needs no new source of the searched one is not held, so without B319's pause it replans
  // into the same failure every pass.
  if (ex.phase !== "retry") return ex.kind === g.kind && (ore === ex.resource || needsNewSource(g.nodes, ex.resource, (role) => LG.nodeByRole(f.graph, role)?.lifecycle === "built"))
  ex.resource = ore
  // B195 (`m7-b193` seed 3333): the goal kind too. A crude search that took over a power goal's coal search kept
  // `kind: "power"`: only a power plan could end it, and the production goals it was for were never held for an outpost.
  ex.kind = g.kind
  ex.phase = "outpost"
  ex.goal = undefined
  // D70: the search now wants something the factory can't run without: from here it counts as required.
  if (need !== ex.need) {
    ex.need = need
    log(`[rival-engineers] faction ${ctx.faction.name}: EXPLORING (D62) since tick ${ctx.tick} (${need}): goal ${g.id} (${g.kind}) now searches for ${ore}`)
  }
  log(`[rival-engineers] faction ${ctx.faction.name}: EXPLORING (D62): goal ${g.id} still found no free ${ore} patch after ${ex.outposts} outposts (${math.floor((ctx.tick - ex.since) / 3600)} game-min); next outpost`)
  return true
}

/** P71 (a): explore-ahead check interval (ticks; 5 game-min). */
const AHEAD_CHECK_TICKS = 18000

/**
 * P71 (a) (user, in-session 2026-12-08: "Explore ahead"): `b372s44` seed 44444 ran its last copper mines dry at ~8 h and
 * only then searched; the nearest patch lay in chunks the base radar had not scanned yet, and science stayed at 0 from
 * 8.7 h. Every 5 game-min, per ore: the ore under the built mines (not retiring) plus the free ore on the ground a mine
 * may use (`mineRadius`, outposts, strips, scanned chunks; outside every built mine), at the mines' planned draw. When
 * that lasts less than `factory-explore-ahead-minutes`, the D62 radar search starts now. It holds no goal (`ahead`), a
 * goal that then fails for the ore takes it over (`exploreFor`), and it ends once an outpost finds the ore.
 * P77 (a) (user-approved in-session 2026-12-19, "p77 sure"): also when the free patches could not deliver the draw
 * (`freeKnownOre`'s rate: the drills a grid puts on them at the placement's coverage), however much ore they hold.
 */
/**
 * P71 (a): the ore left under each built mine's ore and the rate the factory draws it at, per ore (mines `checkMineOre`
 * lists; fluid wells have no entry).
 */
function oreReserves(ctx: ExploreCtx): { amount: Record<string, number>; draw: Record<string, number>; ores: string[] } {
  const f = ctx.f
  const amount: Record<string, number> = {}
  const draw: Record<string, number> = {}
  const ores: string[] = []
  for (const id of f.graph.nodeOrder) {
    const n = f.graph.nodes[id]
    if (n === undefined || n.lifecycle !== "built" || (n.kind !== "outpost" && n.kind !== "module")) continue
    const m = findModule(f.layout, id)
    const resource = m?.def.anchor?.resource
    if (m === undefined || resource === undefined) continue
    // `checkMineOre` lists the ore left under each mine that is not retiring (fluid wells have no entry).
    const left = f.oreLeft?.[n.role]
    if (left === undefined) continue
    if (amount[resource] === undefined) ores.push(resource)
    amount[resource] = (amount[resource] ?? 0) + left.amount
    let rate = 0
    let feeds = false
    for (const e of LG.edgesFrom(f.graph, id)) {
      if (e.kind !== "belt") continue
      feeds = true
      rate += e.plannedRate
    }
    if (!feeds) rate = LG.rateIn(n.capacity.outputs, n.item ?? resource)
    // Measured on `b372s44` seed 44444 at 8 h: the copper mines' belts were planned for 1.57/s and the mines made 2.67/s.
    // Ore goes at what the mine makes.
    rate = math.max(rate, LG.rateIn(n.measured?.outputs ?? [], n.item ?? resource))
    draw[resource] = (draw[resource] ?? 0) + rate
  }
  return { amount, draw, ores }
}

export function exploreAhead(ctx: ExploreCtx): void {
  const f = ctx.f
  const lead = ctx.config.factoryExploreAheadMinutes
  if (f.explore !== undefined || f.oreLeft === undefined || ctx.tick < (f.aheadNext ?? 0)) return
  f.aheadNext = ctx.tick + AHEAD_CHECK_TICKS
  const { amount, draw, ores } = oreReserves(ctx)
  ores.sort()
  for (const ore of ores) {
    const rate = draw[ore]
    if (rate <= 0 || amount[ore] / rate / 60 >= lead) continue
    const found = freeKnownOre(ctx, ore, mineNeed(ctx, ore), rate)
    if (found === undefined) {
      // The mine search ground is still generating or being scanned: count it on the next pass.
      f.aheadNext = ctx.tick + 60
      return
    }
    const free = found.amount
    const minutes = (amount[ore] + free) / rate / 60
    // P77 (a): the free patches must also deliver the rate. A field of small remains can hold hours of ore at a rate
    // far below the draw (fx8 seed 222: 6.5M "free" iron at 768 s, yet the 24-drill mine fitted nowhere).
    const fast = found.rate === undefined || found.rate >= rate
    const rateText = found.rate === undefined ? "rate not estimated" : string.format("%.2f/s from %d drills on %d of %d patches", found.rate, found.drills, found.searched, found.patches)
    if (minutes >= lead && fast) {
      log(string.format("[rival-engineers] faction %s: explore ahead (P71): %s lasts %.0f min at %.2f/s (%.0f under the built mines, %.0f in free patches on known ground; %s): no search yet", ctx.faction.name, ore, minutes, rate, amount[ore], free, rateText))
      continue
    }
    f.explore = { resource: ore, kind: "production", since: ctx.tick, phase: "outpost", outposts: 0, need: searchNeed(ctx, ore), ahead: true }
    const why = minutes < lead ? string.format("lasts %.0f min", minutes) : string.format("free patches deliver %s, under the draw", rateText)
    log(string.format("[rival-engineers] faction %s: EXPLORING AHEAD (P71) since tick %d: %s %s at %.2f/s (%.0f under the built mines, %.0f free on known ground, %s; ahead at %d min); radar outposts N, E, S, W in turn", ctx.faction.name, ctx.tick, ore, why, rate, amount[ore], free, rateText, lead))
    return
  }
}

/** P71 (a): known chunks the explore-ahead check scans into the faction's terrain per pass (the rest wait 1 s). */
const AHEAD_SCAN_CHUNKS = 40

/** P73: ground generated around an outpost target (tiles), beyond its arm strips. */
const PREP_MARGIN = 96
/** P73: how far an unreachable target moves back toward the base per try (tiles), and how many tries. */
const PREP_RETREAT = 48
const PREP_TRIES = 4
/** P73: walking-path goal radius around the target (the radar and its poles stand within it). */
const PREP_REACH = 12

export interface OutpostPrep {
  arm: number
  step: number
  target: Vec
  phase: "generate" | "path" | "walk" | "ready"
  /** Chunks the found walking path crosses (and their neighbours), scanned before planning ("cx,cy"). */
  walkChunks?: string[]
  /** Chunks the found walk itself crosses ("cx,cy"); one not generated yet means the path ran over ground that does not exist. */
  walkCore?: string[]
  /** Chunks the walk crossed before they were generated: generated and scanned before the walk is asked again. */
  extra?: string[]
  /** How often the walk was asked again after crossing ungenerated ground. */
  redos?: number
  tries: number
  requestId?: number
}

/**
 * P73 (user chose (c), 2026-12-09): before an outpost is planned, (a) its arm strips and the target's
 * surroundings are generated and scanned, the ground a player walking the arm would see; (b) the engine pathfinder is
 * asked for a walking path from the base to the target, and an unreachable target moves back along the arm. Returns the
 * target once ready, undefined while preparing.
 */
/** Codex review (P73): a search that ends with an outpost's walk check pending leaves its path request in storage. */
function releasePrep(f: FactoryState): void {
  const id = f.explore?.prep?.requestId
  if (id !== undefined) delete storage.pathRequests[id]
}

function prepareOutpost(ctx: ExploreCtx, arm: number, step: number): Vec | undefined {
  const f = ctx.f
  const ex = f.explore!
  let prep = ex.prep
  if (prep === undefined || prep.arm !== arm || prep.step !== step) {
    if (prep?.requestId !== undefined) delete storage.pathRequests[prep.requestId]
    prep = { arm, step, target: Arms.armTarget(f.center, arm, step), phase: "generate", tries: 0 }
    ex.prep = prep
  }
  // Checked already: the target stays ready until its goal starts (a radar that cannot start yet must not repeat the walk).
  if (prep.phase === "ready") return prep.target
  if (prep.phase === "walk") {
    // The ground the crew walks to the outpost is ground it sees: scan it, so a pole line may follow the walk (the
    // planner refuses UNKNOWN chunks; b376p71 seed 3333's SE1 was walkable by a detour around a lake that no strip covered).
    const t = storage.terrains?.[f.terrain]
    // No terrain to fill (a faction without one): nothing to scan.
    if (t === undefined) prep.walkChunks = undefined
    let scanned = 0
    while (t !== undefined && prep.walkChunks !== undefined && prep.walkChunks.length > 0 && scanned < AHEAD_SCAN_CHUNKS) {
      const [cx, cy] = prep.walkChunks.pop()!.split(",").map((v) => tonumber(v)!)
      if (t.chunks[tkey(cx, cy)] === undefined && ctx.surface.is_chunk_generated({ x: cx, y: cy })) {
        scanChunk(t, ctx.surface, cx, cy)
        scanned++
      }
    }
    if (prep.walkChunks !== undefined && prep.walkChunks.length > 0) {
      ctx.waiting.push(`exploring for ${ex.resource} (D62): scanning the walk to the outpost (${prep.walkChunks.length} chunks)`)
      return undefined
    }
    prep.walkChunks = undefined
    // se1probe (seed 3333, 5.6 h): SE1's 772-waypoint walk ran out to x 1385, through chunks that were not generated; the
    // pathfinder crossed them, the planner saw them as UNKNOWN, and the pole search failed 55 tiles short. A walk over
    // ground that does not exist proves nothing: generate that ground and ask again.
    const missing = (prep.walkCore ?? []).filter((k) => {
      const [cx, cy] = k.split(",").map((v) => tonumber(v)!)
      return !ctx.surface.is_chunk_generated({ x: cx, y: cy })
    })
    prep.walkCore = undefined
    if (missing.length > 0 && (prep.redos ?? 0) < PREP_TRIES) {
      prep.redos = (prep.redos ?? 0) + 1
      prep.extra = [...(prep.extra ?? []), ...missing]
      log(`[rival-engineers] faction ${ctx.faction.name}: EXPLORING (P73): the walk to outpost ${Arms.ARM_NAMES[arm]}${step + 1} crossed ${missing.length} ungenerated chunks; generating them and checking the walk again`)
      prep.phase = "generate"
      return undefined
    }
    prep.phase = "ready"
    return prep.target
  }
  if (prep.phase === "generate") {
    const rects = [...Arms.armStrips(f.center, arm, homeRadius(ctx), prep.target), { x: prep.target.x - PREP_MARGIN, y: prep.target.y - PREP_MARGIN, w: 2 * PREP_MARGIN, h: 2 * PREP_MARGIN }]
    for (const k of prep.extra ?? []) {
      const [cx, cy] = k.split(",").map((v) => tonumber(v)!)
      rects.push({ x: cx * 32, y: cy * 32, w: 32, h: 32 })
    }
    const t = storage.terrains?.[f.terrain]
    let missing = 0
    let scanned = 0
    for (const r of rects) {
      for (let cy = math.floor(r.y / 32); cy <= math.floor((r.y + r.h - 1) / 32); cy++) {
        for (let cx = math.floor(r.x / 32); cx <= math.floor((r.x + r.w - 1) / 32); cx++) {
          if (!ctx.surface.is_chunk_generated({ x: cx, y: cy })) {
            ctx.surface.request_to_generate_chunks({ x: cx * 32 + 16, y: cy * 32 + 16 }, 0)
            missing++
          } else if (t !== undefined && t.chunks[tkey(cx, cy)] === undefined && scanned < AHEAD_SCAN_CHUNKS) {
            scanChunk(t, ctx.surface, cx, cy)
            scanned++
          }
        }
      }
    }
    if (missing > 0 || scanned > 0) {
      ctx.waiting.push(`exploring for ${ex.resource} (D62): outpost ground generating (${missing} chunks)`)
      return undefined
    }
    // The margin is ground the crew sees as it builds the outpost (like the strips).
    const m = { x: prep.target.x - PREP_MARGIN, y: prep.target.y - PREP_MARGIN, w: 2 * PREP_MARGIN, h: 2 * PREP_MARGIN }
    const arms = f.arms!
    if (!arms.strips.some((s) => s.x === m.x && s.y === m.y && s.w === m.w && s.h === m.h)) arms.strips.push(m)
    const start = ctx.surface.find_non_colliding_position("character", f.center, 40, 1)
    if (start === undefined) return prep.target
    const proto = prototypes.entity.character
    prep.requestId = ctx.surface.request_path({ bounding_box: proto.collision_box, collision_mask: proto.collision_mask, start, goal: prep.target, force: "neutral", radius: PREP_REACH, pathfind_flags: { cache: false } })
    storage.pathRequests[prep.requestId] = { status: "pending" }
    prep.phase = "path"
    return undefined
  }
  const req = storage.pathRequests[prep.requestId!]
  if (req === undefined) {
    prep.phase = "generate"
    return undefined
  }
  if (req.status === "pending") {
    ctx.waiting.push(`exploring for ${ex.resource} (D62): checking the walk to outpost ${Arms.ARM_NAMES[arm]}${step + 1}`)
    return undefined
  }
  delete storage.pathRequests[prep.requestId!]
  if (req.status === "found") {
    log(`[rival-engineers] faction ${ctx.faction.name}: EXPLORING (P73): outpost ${Arms.ARM_NAMES[arm]}${step + 1} at ${prep.target.x},${prep.target.y} is walkable from the base (${req.path!.length} waypoints, ${prep.tries} moves)`)
    const seen: Record<string, boolean> = {}
    const chunks: string[] = []
    for (const wp of req.path!) {
      const cx0 = math.floor(wp.position.x / 32)
      const cy0 = math.floor(wp.position.y / 32)
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const k = `${cx0 + dx},${cy0 + dy}`
          if (seen[k] !== true) {
            seen[k] = true
            chunks.push(k)
          }
        }
      }
    }
    prep.walkChunks = chunks
    const core: Record<string, boolean> = {}
    prep.walkCore = []
    for (const wp of req.path!) {
      const k = `${math.floor(wp.position.x / 32)},${math.floor(wp.position.y / 32)}`
      if (core[k] !== true) {
        core[k] = true
        prep.walkCore.push(k)
      }
    }
    prep.phase = "walk"
    return undefined
  }
  if (req.tryAgainLater) {
    prep.phase = "generate"
    return undefined
  }
  if (prep.tries >= PREP_TRIES) {
    log(`[rival-engineers] faction ${ctx.faction.name}: EXPLORING (P73): outpost ${Arms.ARM_NAMES[arm]}${step + 1} has no walking path after ${prep.tries} moves; planned at ${prep.target.x},${prep.target.y} anyway`)
    prep.phase = "ready"
    return prep.target
  }
  // Back toward the base along the arm.
  const dx = prep.target.x - f.center.x
  const dy = prep.target.y - f.center.y
  const len = math.sqrt(dx * dx + dy * dy)
  const old = prep.target
  const next = { x: math.floor(prep.target.x - (dx / len) * PREP_RETREAT), y: math.floor(prep.target.y - (dy / len) * PREP_RETREAT) }
  // An outpost moves back only while its radar's range (D102) still reaches past the home zone (a radar that sees only
  // home ground explores nothing). abarm2: a floor at the home edge itself stopped every first outpost (400 tiles out,
  // home 384) from moving at all, though abarm's SW1, moved to 367, was built and scanned new ground.
  const rangeTiles = (radarSectorChunks(ctx) + 0.5) * 32
  if (Arms.armReach(f.center, arm, next) + rangeTiles <= homeRadius(ctx)) {
    log(`[rival-engineers] faction ${ctx.faction.name}: EXPLORING (P73): outpost ${Arms.ARM_NAMES[arm]}${step + 1} has no walking path and moving back would leave its radar only home ground; planned at ${old.x},${old.y} anyway`)
    prep.phase = "ready"
    return prep.target
  }
  prep.target = next
  prep.tries++
  prep.phase = "generate"
  log(`[rival-engineers] faction ${ctx.faction.name}: EXPLORING (P73): no walking path to outpost ${Arms.ARM_NAMES[arm]}${step + 1} at ${old.x},${old.y}; trying ${prep.target.x},${prep.target.y}`)
  return undefined
}

/** The policy of a plan that asks for nothing special. */
function plainPolicy(ctx: ExploreCtx): LayoutPolicy {
  return RT.entryPolicy({ request: { modules: [], connections: [], center: { x: 0, y: 0 }, region: { x: 0, y: 0, w: 0, h: 0 } }, policy: ctx.config.layoutPolicy } as never)
}

/**
 * P142: whether ground leads from `from` to the base's centre, as far round as the widest route search goes
 * (`plan.ts` `widenSearch`: nine margins), over water that undergrounds of `crossing` tiles or landfill can pass.
 */
function groundHome(ctx: ExploreCtx, from: Vec, crossing: number, ask = true): GroundAnswer {
  const t = storage.terrains![ctx.f.terrain]!
  const view = RT.claimView(ctx.faction.name, ctx.surface.name, terrainView(t), false)
  return groundBetween(view, from, ctx.f.center, { margin: plainPolicy(ctx).router.margin * 9, crossing: math.max(0, crossing), ask })
}

/**
 * P142 for oil: whether pipes can come home from a field at `at`. The field search reads the surface at once
 * (`oil.ts` `fieldModule`), so ground on the way that does not exist yet is generated and scanned here and now.
 */
export function pipesReach(ctx: ExploreCtx, at: Vec): boolean {
  const t = storage.terrains?.[ctx.f.terrain]
  if (t === undefined) return true
  const crossing = (prototypeFacts.entity("pipe-to-ground")?.maxPipeUnderground ?? 10) - 1
  for (;;) {
    const g = groundHome(ctx, at, crossing)
    if (g.status !== "unknown") return g.status === "connected"
    for (const c of g.chunks!) ctx.surface.request_to_generate_chunks({ x: c.x * 32 + 16, y: c.y * 32 + 16 }, 0)
    ctx.surface.force_generate_chunk_requests()
    let looked = 0
    for (const c of g.chunks!) {
      if (!ctx.surface.is_chunk_generated(c)) continue
      scanChunk(t, ctx.surface, c.x, c.y)
      looked++
    }
    if (looked === 0) return groundHome(ctx, at, crossing, false).status === "connected"
  }
}

/**
 * P71 (a): the ore of `ore` a new mine could use on the ground a mine may plan on: free patches by the mine planner's own
 * rule (`freeOrePatches`: no structure, route, reservation or mine claim; at least `need` tiles). Measured on `b372s44`
 * seed 44444 at 8 h: 257k copper lay outside every drill, all of it inside the built base, and the planner found "no
 * free copper-ore patch"; counting raw ore read hours of supply and the search never started. Undefined while that ground
 * is still generating or being scanned. P77 (a): with the rate those patches could deliver (`freePatchRate`, stopping
 * once it reaches `draw`).
 */
function freeKnownOre(ctx: ExploreCtx, ore: string, mine: MineRef, draw: number): FreeOre | undefined {
  const need = mine.need
  const f = ctx.f
  const t = storage.terrains?.[f.terrain]
  if (t === undefined) return undefined
  const home = Arms.homeRect(f.center, mineRadius(ctx))
  for (let cy = math.floor(home.y / 32); cy <= math.floor((home.y + home.h - 1) / 32); cy++) {
    for (let cx = math.floor(home.x / 32); cx <= math.floor((home.x + home.w - 1) / 32); cx++) {
      if (ctx.surface.is_chunk_generated({ x: cx, y: cy })) continue
      ctx.surface.request_to_generate_chunks(f.center, math.ceil(mineRadius(ctx) / 32))
      return undefined
    }
  }
  const reach = radarReach(ctx).sector
  let region = home
  for (const o of f.arms?.outposts ?? []) region = Arms.rectUnion(region, { x: o.x - reach, y: o.y - reach, w: 2 * reach, h: 2 * reach })
  for (const s of f.arms?.strips ?? []) region = Arms.rectUnion(region, s)
  const known: Arms.KnownGround = { home, explored: [...(f.arms?.strips ?? [])], scanned: f.radarChunks }
  const charted = (x: number, y: number): boolean => ctx.force.is_chunk_charted(ctx.surface, { x, y })
  let scanned = 0
  for (let cy = math.floor(region.y / 32); cy <= math.floor((region.y + region.h - 1) / 32); cy++) {
    for (let cx = math.floor(region.x / 32); cx <= math.floor((region.x + region.w - 1) / 32); cx++) {
      if (t.chunks[tkey(cx, cy)] !== undefined || !Arms.chunkKnown(cx, cy, known, charted) || !ctx.surface.is_chunk_generated({ x: cx, y: cy })) continue
      if (scanned >= AHEAD_SCAN_CHUNKS) return undefined
      scanChunk(t, ctx.surface, cx, cy)
      scanned++
    }
  }
  if (scanned > 0) return undefined
  const policy = plainPolicy(ctx)
  const view = RT.claimView(ctx.faction.name, ctx.surface.name, terrainView(t), false)
  const usable: Record<number, boolean> = {}
  const patches: number[][] = []
  for (const p of freeOrePatches(f.layout, view, policy, ore, region).patches) {
    if (p.keys.length < need) continue
    const keys: number[] = []
    for (const k of p.keys) if (Arms.chunkKnown(math.floor(keyX(k) / 32), math.floor(keyY(k) / 32), known, charted)) keys.push(k)
    // Review: the known part of a patch must hold the smallest mine too.
    if (keys.length < need) continue
    // P142: nor does ore count that no belt can bring home; unknown ground on its way is looked at first.
    const g = groundHome(ctx, nearestTile(keys, f.center), RT.canTunnel(ctx.force) ? RT.tiers()[0].maxUnderground - 1 : 0)
    if (g.status === "unknown") {
      for (const c of g.chunks!) requestArea(t, { x: c.x * 32, y: c.y * 32, w: 32, h: 32 })
      return undefined
    }
    if (g.status === "cut") continue
    for (const k of keys) usable[k] = true
    patches.push(keys)
  }
  if (patches.length === 0) return { amount: 0, rate: 0, drills: 0, searched: 0, patches: 0 }
  let free = 0
  for (const e of ctx.surface.find_entities_filtered({ area: [[region.x, region.y], [region.x + region.w, region.y + region.h]], name: ore, type: "resource" })) {
    if (usable[tkey(math.floor(e.position.x), math.floor(e.position.y))] === true) free += e.amount
  }
  // P77 (a): the rate those patches could deliver, by the drills a grid of the built mine's drill puts on each (the
  // placement's per-drill coverage rule), until it reaches the draw. Measured by the drill's base rate plus the force's
  // mining productivity, as the built mines' draw is.
  const drill = mine.drill !== undefined ? prototypeFacts.entity(mine.drill) : undefined
  const time = prototypeFacts.resourceMiningTime(ore)
  if (drill === undefined || drill.miningSpeed === undefined || time === undefined || time <= 0) return { amount: free, drills: 0, searched: 0, patches: patches.length }
  const perDrill = (drill.miningSpeed / time) * (1 + ctx.force.mining_drill_productivity_bonus)
  const r = freePatchRate(f.layout, view, policy, ore, patches, drill, perDrill, draw)
  return { amount: free, rate: r.rate, drills: r.drills, searched: r.searched, patches: patches.length }
}

/** P77 (a): free ore on known ground: its amount and the rate its patches could deliver (undefined: not estimated). */
interface FreeOre {
  amount: number
  rate?: number
  drills: number
  searched: number
  patches: number
}

/** P71 (a) / P77 (a): the smallest built mine's free-tile need and the fastest drill of an ore's built mines. */
interface MineRef {
  need: number
  drill?: string
}

/**
 * P71 (a): the fewest free ore tiles a patch needs for the smallest built mine of `ore` (the planner's `need`). P77 (a):
 * and the fastest drill its built mines use, whose grid estimates what the free patches deliver.
 */
function mineNeed(ctx: ExploreCtx, ore: string): MineRef {
  const policy = plainPolicy(ctx)
  let best = math.huge
  let drill: string | undefined
  let speed = 0
  for (const m of ctx.f.layout.modules) {
    if (m.def.anchor?.resource !== ore) continue
    let need = 0
    for (const a of m.def.anchor.miningAreas ?? []) need += math.ceil(policy.minOreCoverage * a.w * a.h)
    if (need > 0) best = math.min(best, need)
    // The fastest drill a built mine of the ore uses (burner mines beside electric ones: the electric drill).
    for (const e of m.def.entities) {
      const d = prototypeFacts.entity(e.name)
      if (d?.type !== "mining-drill" || (d.miningSpeed ?? 0) <= speed) continue
      drill = e.name
      speed = d.miningSpeed ?? 0
    }
  }
  return best === math.huge ? { need: 1 } : { need: best, drill }
}

/** D70: whether the faction already makes `what` (a built node or bootstrap site): if so the search is extra capacity. */
function searchNeed(ctx: ExploreCtx, what: string): ExploreNeed {
  const producers: Producer[] = []
  for (const n of LG.nodesOf(ctx.f.graph)) producers.push({ item: n.item, built: n.lifecycle === "built" })
  for (const s of storage.factions[ctx.faction.name]?.brain?.sites ?? []) producers.push({ item: s.resource, built: s.status === "built" })
  return exploreNeed(producers, what)
}

/** D62: a plan of the searching kind was adopted: the search is over. */
export function exploreDone(ctx: ExploreCtx, g: FactoryGoal): void {
  const ex = ctx.f.explore
  if (ex === undefined || g.kind !== ex.kind || g.site !== undefined) return
  // B317: an extra-capacity search is over only when a goal that needed the new source plans (others no longer wait).
  // B322 (b320 seed 11): a required search too; a route-only production goal planned and ended the crude search at 91 min.
  if (!needsNewSource(g.nodes, ex.resource, (role) => LG.nodeByRole(ctx.f.graph, role)?.lifecycle === "built")) return
  log(`[rival-engineers] faction ${ctx.faction.name}: EXPLORE (D62) over: goal ${g.id} (${g.kind}) planned after ${ex.outposts} radar outposts, ${math.floor((ctx.tick - ex.since) / 3600)} game-min exploring for ${ex.resource}`)
  releasePrep(ctx.f)
  ctx.f.explore = undefined
}

/** D62: goals of this kind wait while the search builds or scans an outpost (a reason for the waiting list). */
export function exploreHolds(ctx: ExploreCtx, kind: string, nodes?: readonly SourceNode[]): string | undefined {
  const ex = ctx.f.explore
  // P71 (a): a search started ahead holds nothing: no goal has failed for want of the ore yet.
  if (ex === undefined || ex.ahead === true || kind !== ex.kind || ex.phase === "retry") return undefined
  // B317: a search for extra capacity holds only the goals that need a new source of what it looks for.
  // B322 (b321br3333, seed 3333 8.6-10.3 h): a required one too. It held the iron mine replacing the steel row's dry
  // supplier, while the outpost it was building waited for medium poles made of that steel.
  if (nodes !== undefined && !needsNewSource(nodes, ex.resource, (role) => LG.nodeByRole(ctx.f.graph, role)?.lifecycle === "built")) return undefined
  return `${kind}: exploring for ${ex.resource} (D62, ${ex.phase})`
}

/**
 * D62 (user, 2026-10-21): the exploration search. Builds one radar outpost (a radar and a pole line from the base, on
 * the next arm), waits for its range (D102) to be generated, then lets the blocked goal kind plan again.
 */
export function exploreStep(ctx: ExploreCtx, hooks: ExploreHooks): void {
  const f = ctx.f
  const ex = f.explore
  if (ex === undefined || ex.phase === "retry") return
  if (ex.phase === "scan") {
    // P43 (a): a powered outpost radar's nearby square counts as explored at once (the engine's nearby scan, which
    // charts nothing for a player-less force); its sector scans add farther chunks over time (onSectorScanned).
    const pos = ex.radar!
    const radar = radarAt(ctx, pos)
    const powered = radar !== undefined && radar.energy > 0
    if (!powered && ctx.tick < ex.scanUntil!) {
      ctx.waiting.push(`exploring for ${ex.resource} (D62): the outpost radar at ${pos.x},${pos.y} has no power yet`)
      return
    }
    if (powered) {
      f.radarChunks ??= {}
      // D102 (user, in-session 2026-12-09: "have the radar generate the entire large range"): the radar's whole sector
      // range (game data: 14 chunks around its own, 29x29 chunks), not only its nearby square, is generated and becomes
      // explored ground at once. A player's radar charts that range over time; a player-less force's charts nothing.
      const square = Arms.chunksAround(radar!.position, radarSectorChunks(ctx))
      // B297 (`acc11` seed 11, 3.2-5.2 h): the blocked goal kind plans again only when no other goal is active, which
      // took up to 30 game-min after an outpost (a growth, then a power plant came first): 10 outposts took 114 game-min
      // and the run hit the 120-min fail-fast. The square is generated here (a plan would generate it anyway) and,
      // when it holds none of the resource, the next outpost is built at once.
      let ungenerated = 0
      for (const c of square) if (!ctx.surface.is_chunk_generated(c)) ungenerated++
      if (ungenerated > 0 && ctx.tick < ex.scanUntil! + Arms.ARM_SCAN_WAIT) {
        // Codex review (D102): a save from before D102 has generating set for the 7x7 square only; ask again for more.
        if (ex.generating !== true || (ex.generatingRadius ?? 0) < radarSectorChunks(ctx)) {
          ex.generating = true
          ex.generatingRadius = radarSectorChunks(ctx)
          ctx.surface.request_to_generate_chunks(radar!.position, radarSectorChunks(ctx))
        }
        ctx.waiting.push(`exploring for ${ex.resource} (D62): generating the outpost radar's range at ${pos.x},${pos.y} (${ungenerated} chunks left)`)
        return
      }
      ex.generating = undefined
      ex.generatingRadius = undefined
      // B521 (`gn24fix` seed 3333, 5.5-9.4 h): the square reaches back over the home zone, so the wells the base pumped
      // from counted as a find; the crude goal then waited 1.1 h and over 2 h for its turn to fail again. Of 120 games 98
      // had such waits. Only ground this outpost opened counts, while the design still asks for a new source (`wanted`):
      // the goals failed on the rest before the outpost was built.
      const fresh: Record<number, boolean> = {}
      const newOnly = ex.ahead !== true && ex.wanted === true
      if (newOnly) for (const c of Arms.freshChunks(square, Arms.homeRect(f.center, mineRadius(ctx)), f.radarChunks)) fresh[tkey(c.x, c.y)] = true
      // Only generated ground is known (a chunk still generating when the wait ran out stays unknown).
      let found = 0
      for (const c of square) {
        if (!ctx.surface.is_chunk_generated(c)) continue
        f.radarChunks[tkey(c.x, c.y)] = true
        if (found === 0 && (!newOnly || fresh[tkey(c.x, c.y)] === true)) found = ctx.surface.count_entities_filtered({ area: [[c.x * 32, c.y * 32], [(c.x + 1) * 32, (c.y + 1) * 32]], name: ex.resource, limit: 1 })
      }
      if (found === 0) {
        log(`[rival-engineers] faction ${ctx.faction.name}: EXPLORING (D62): outpost radar at ${pos.x},${pos.y} powered: no ${ex.resource} ${newOnly ? "on the new ground " : ""}in its range (${square.length - ungenerated}/${square.length} chunks generated) after ${ex.outposts} outposts (${math.floor((ctx.tick - ex.since) / 3600)} game-min); next outpost (B297)`)
        ex.phase = "outpost"
        ex.goal = undefined
        return
      }
    }
    // P71 (a): a search started ahead is over once the ore known now (this radar's range included) lasts the lead time,
    // the same test that started it. Codex review: any ore in the square ended it, even ore under a built mine or in the
    // home zone, and the next check started the same search again.
    if (ex.ahead === true && powered) {
      const { amount, draw } = oreReserves(ctx)
      const rate = draw[ex.resource] ?? 0
      const found = freeKnownOre(ctx, ex.resource, mineNeed(ctx, ex.resource), rate)
      if (found === undefined) {
        ctx.waiting.push(`exploring ahead for ${ex.resource} (P71): scanning the outpost radar's range`)
        return
      }
      const free = found.amount
      const minutes = rate > 0 ? ((amount[ex.resource] ?? 0) + free) / rate / 60 : math.huge
      // P77 (a): the same test that started the search, the free patches' rate included.
      // Review: as in `exploreAhead`, only while the built mines alone fall short of the lead time.
      const slow = rate > 0 && found.rate !== undefined && found.rate < rate && (amount[ex.resource] ?? 0) / rate / 60 < ctx.config.factoryExploreAheadMinutes
      if (minutes < ctx.config.factoryExploreAheadMinutes || slow) {
        log(string.format("[rival-engineers] faction %s: EXPLORE AHEAD (P71): outpost radar at %d,%d found too little %s (lasts %.0f min with %.0f free on known ground; free patches deliver %.2f/s of %.2f/s); next outpost", ctx.faction.name, pos.x, pos.y, ex.resource, minutes, free, found.rate ?? -1, rate))
        ex.phase = "outpost"
        ex.goal = undefined
        return
      }
    }
    if (ex.ahead === true) {
      log(`[rival-engineers] faction ${ctx.faction.name}: EXPLORE AHEAD (P71) over: outpost radar at ${pos.x},${pos.y} ${powered ? `found ${ex.resource}` : "gave up waiting"} after ${ex.outposts} outposts, ${math.floor((ctx.tick - ex.since) / 3600)} game-min`)
      releasePrep(f)
      f.explore = undefined
      return
    }
    log(`[rival-engineers] faction ${ctx.faction.name}: EXPLORING (D62): outpost radar at ${pos.x},${pos.y} ${powered ? "powered: its range is explored" : radar === undefined ? "not found (gave up waiting)" : "still unpowered (gave up waiting)"}; ${ex.kind} goals plan again`)
    ex.phase = "retry"
    return
  }
  if (ex.goal !== undefined) {
    let g: FactoryGoal | undefined
    for (const x of f.goals) if (x.id === ex.goal) g = x
    if (g === undefined || g.status === "failed") {
      log(`[rival-engineers] faction ${ctx.faction.name}: EXPLORING (D62): outpost goal ${ex.goal} failed (${g?.reason ?? "gone"}); trying the next arm`)
      // M7c.8: no pole path from the base (seed 11: lakes 90-300 tiles wide across arms E and S). Every later outpost on
      // that arm needs a line through the same water, so the arm is skipped from then on.
      const arm = g?.site?.arm
      if (arm !== undefined && f.arms !== undefined && g?.cause === "no-pole-path") {
        f.arms.cut ??= [false, false, false, false]
        f.arms.cut[arm] = true
        log(`[rival-engineers] faction ${ctx.faction.name}: EXPLORING (D62): arm ${Arms.ARM_NAMES[arm]} is cut off (no pole path from the base); skipped from now on`)
      }
      // B325 (Codex review): an outpost given up for a pole change is rebuilt at the same arm target, not skipped.
      if (arm !== undefined && f.arms !== undefined && g?.site?.step !== undefined && g?.cause === "late-pole") {
        f.arms.steps[arm] = g.site.step
        f.arms.next = arm
        ex.outposts--
        log(`[rival-engineers] faction ${ctx.faction.name}: EXPLORING (D62): arm ${Arms.ARM_NAMES[arm]} outpost ${g.site.step + 1} is planned again (B325)`)
      }
      ex.goal = undefined
      return
    }
    if (g.status !== "done") {
      ctx.waiting.push(`exploring for ${ex.resource} (D62): outpost goal ${g.id} ${g.status}`)
      return
    }
    const m = findModule(f.layout, g.nodes[0].id)
    const radar: Vec = m !== undefined ? { x: m.rect.x + 1, y: m.rect.y + 1 } : { x: g.site!.x, y: g.site!.y }
    f.arms!.outposts.push(radar)
    ex.radar = radar
    ex.scanUntil = ctx.tick + Arms.ARM_SCAN_WAIT
    ex.phase = "scan"
    ex.goal = undefined
    return
  }
  const busy = hooks.busy()
  if (busy !== undefined) {
    ctx.waiting.push(`exploring for ${ex.resource} (D62): outpost waits for ${busy}`)
    return
  }
  if (!radarRecipe(ctx)) {
    ctx.waiting.push(`exploring for ${ex.resource} (D62): no ${ctx.entities.radar ?? "radar"} recipe`)
    return
  }
  f.arms ??= { next: 0, steps: [0, 0, 0, 0], strips: [], outposts: [] }
  const arms = f.arms
  const arm = Arms.nextArm(arms.next, arms.cut)
  if (arm === undefined) {
    // M7c.8: no outpost can be powered any more. The search ends (waiting in "outpost" would hold its kind's goals for
    // good), and B53's pause keeps the failed goal from re-planning into a new search at once.
    log(`[rival-engineers] faction ${ctx.faction.name}: EXPLORE (D62) over: every arm is cut off (no pole path from the base) after ${ex.outposts} radar outposts, ${math.floor((ctx.tick - ex.since) / 3600)} game-min exploring for ${ex.resource}`)
    if (ctx.config.factorySiteRetryMinutes > 0) {
      f.siteRetry ??= {}
      f.siteRetry[ex.kind] = ctx.tick + ctx.config.factorySiteRetryMinutes * 3600
    }
    releasePrep(f)
    f.explore = undefined
    return
  }
  // D89: saves from before the diagonals have four steps.
  const step = arms.steps[arm] ?? 0
  // P73: the outpost's ground exists and is scanned, and the crew can walk to its target, before it is planned.
  const prepared = prepareOutpost(ctx, arm, step)
  if (prepared === undefined) return
  const target = prepared
  const strips = Arms.armStrips(f.center, arm, homeRadius(ctx), target)
  const strip = Arms.rectsBounds(strips)
  const role = `${RADAR_ROLE}:${Arms.ARM_NAMES[arm]}${step + 1}`
  // B309 (b308 seed 44444, 5.7 h): a declined start returned the previous outpost's finished goal; every "new" outpost
  // read that radar's square (no crude) at once and the arms advanced 430 outposts in 11 game-min, to 13,000 tiles
  // out, where planning hung the game. The arm advances only once the outpost's goal exists.
  const goal = hooks.startRadar(role, { x: target.x, y: target.y, arm, step, strip, strips: strips.length > 1 ? strips : undefined })
  if (goal === undefined) {
    ctx.waiting.push(`exploring for ${ex.resource} (D62): outpost ${role} could not start yet`)
    return
  }
  ex.prep = undefined
  arms.next = (arm + 1) % Arms.ARM_COUNT
  arms.steps[arm] = step + 1
  // The crew explores the strip as it builds there (the user: "The player should just explore the terrain while building it").
  // B325 (Codex review): an outpost planned again after a relocation does not add its strips twice.
  for (const r of strips) if (!arms.strips.some((s) => s.x === r.x && s.y === r.y && s.w === r.w && s.h === r.h)) arms.strips.push(r)
  ex.outposts++
  log(`[rival-engineers] faction ${ctx.faction.name}: EXPLORING (D62): radar outpost ${role} at ${target.x},${target.y} (arm ${Arms.ARM_NAMES[arm]}, outpost ${step + 1}) for ${ex.resource}`)
  ex.goal = goal
}

/**
 * B629 (`cuts3` seed 1376111: 721 pieces built, then taken down): the first of `parts` on land that only water bounds
 * and that holds neither the hub nor a crew member; undefined when there is none. Such land is remembered as an island
 * (B448), so the goal's next plan keeps off it. Until now it was found out by the first failed walk there.
 */
export function planCutOff(faction: FactionState, f: FactoryState, layout: LayoutState, parts: BuildParts): { x: number; y: number; tiles: number } | undefined {
  const t = storage.terrains?.[f.terrain]
  if (t === undefined) return undefined
  const reach: { x: number; y: number }[] = [f.center]
  for (const id of faction.crew) {
    const c = storage.crew[id]?.character
    if (c !== undefined && c.valid) reach.push(c.position as { x: number; y: number })
  }
  return landCutOff(t, partEntities(layout, parts), reach, fillReachTiles())
}
