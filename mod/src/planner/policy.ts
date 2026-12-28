import { cache as registerCache } from "../cache-registry"
// LayoutPolicy (SPEC §5.3): how a faction lays out its base at a given stage. Policies are data plus small
// registered strategy functions (packing scorers), selected per faction through config (§5.7: `layout-policy`,
// `auto` by default), so new ones can be added without touching the planner and A/B-tested in soak runs.
// Pure: no Factorio globals.

export interface LayoutContext {
  /** Technologies researched by the faction. */
  researched?: Record<string, boolean>
  /** Placed modules so far. */
  modules?: number
  /** Fraction of the planning region that is free land (0..1). */
  freeSpace?: number
}

export type OverflowAction = "upgrade-tier" | "parallel-route" | "new-producer-cluster"

export interface RouterWeights {
  /** Extra cost of a turn (belt tiles cost 1). */
  turn: number
  /** Cost of an underground pair (two entities: ~17 plates of material vs 1.5 per belt tile). */
  underground: number
  /** Cost of a splitter tap. */
  splitter: number
  /** M7b: extra cost of a pipe-to-ground pair and of a pump on a fluid route (pipe tiles cost like belt tiles). */
  pipeUnderground?: number
  pump?: number
  /** Extra cost per tree or rock to clear (when the policy clears them). */
  clearTree: number
  clearRock: number
  /** Extra cost of a belt on ore (it blocks future mining there). */
  oreTile: number
  /** Cost factor of a tile in a reserved corridor (< 1: routes prefer corridors). */
  corridorFactor: number
  /** Extra cost of passing through another route's tile in rip-up mode. */
  rip: number
  /** Times a connection may be ripped up before routing gives up on it. */
  maxRipups: number
  /**
   * Seed 11 g104: 1 = a connection that would rip the same route a second time moves a module at once (plan.ts
   * `ripPairs`), 0 = off (rip up to `maxRipups`).
   */
  ripLoop?: number
  /** Seed 11 g111: a provider-group merge's next goal reuses the failed search for the previous one (`retargetSearch`). */
  mergeReuse?: boolean
  /** Search window margin around a connection's endpoints (tiles). */
  margin: number
  /** Undergrounds may pass under module footprints. */
  underModules: boolean
  /**
   * Tunnel crossings (user request, 2026-11-03; `planner/tunnel.ts`): extra cost of crossing another route's straight
   * run, whose three tiles around the crossing become an underground pair. Paid instead of ripping that route up (or
   * failing on a built one). Absent or 0: off.
   */
  tunnel?: number
  /**
   * B394 (user, 2026-12-19: "allow moving / undergrounding of blockers"): a connection whose rip pass found no path gets
   * one move pass, which may also rip built routes (plain point-to-point belts, `plan.ts` `moveOption`) at this extra
   * cost per tile on top of `rip`; the plan routes each one again and the adoption rebuilds it. Absent or 0: off.
   */
  moveFixed?: number
  /**
   * B7: cost factor of a tile next to another route's belt (< 1: routes bundle). Multiplies with `corridorFactor`.
   * Reserved tiles (port outside and approach tiles, P5/P15) stay blocked whatever the bonus.
   */
  bundleFactor?: number
  /**
   * B9 (D48 (4)): extra cost of a tile an expandable module can still grow into (its soft claim), in its next growth
   * unit. B52: was 0.5; a route crossed the steam block's whole growth strip for 7 extra (user: "10 or so").
   */
  softClaim?: number
  /**
   * B52 (user, 2026-10-20: "diminish a bit after every single expansion unit"): the soft-claim cost is multiplied by this
   * for each growth unit farther out. An underground crossing pays only its ends, so the far units must be much cheaper
   * than the near one: on seed 3333's g20 replay 10 / 0.5 crossed unit 5, 10 / 0.55 still unit 1.
   */
  softClaimDecay?: number
  /**
   * Seal check (user, 2026-10-20): before a route search, a relaxed flood from both ends proves "no path" when one end
   * is boxed in, at the cost of that end's enclosed tiles. It gives up (the search runs as before) after this many
   * tiles. 0: off.
   */
  sealCheck?: number
  /** Seal check cap on a retry after "no path" (rip pass, wider windows): 0 runs it to the end. */
  sealRetry?: number
  /**
   * P44 (user, 2026-10-28: avoid side-loading, it puts everything on one lane): a provider-group merge side-loads only
   * when the consumer port takes at most this share of one lane (everything it gets then fits one lane, whatever lanes
   * the trunk uses); otherwise it joins with a splitter only. Splitter merges are tried first either way. Absent: the
   * old order (side-loads first, no rate check).
   */
  sideLoadLaneShare?: number
  /**
   * Two-level routing (user, 2026-10-20): a connection whose ends are at least this far apart (Manhattan tiles) is
   * routed over `coarseCell`-tile cells first, then tile by tile inside a corridor of those cells. 0: off.
   */
  longRoute?: number
  /** Cell size (tiles) of the coarse search. */
  coarseCell?: number
  /** Corridor half-width around the coarse path, in cells (the ends get one more). */
  corridorCells?: number
  /** Heuristic weight inside a corridor (weighted A*: the route costs at most this times the corridor's best). */
  corridorWeight?: number
}

export interface PlacementWeights {
  /** Per tile of distance from the cluster centre. */
  center: number
  /** Per tile from a belt port to where its connection comes from. */
  port: number
  /** M7c.8: a pipe port's distance to its connection counts this many times a belt port's (default 1). */
  pipePort?: number
  /** A port facing away from its connection. */
  facing: number
  /** Per clear-cost unit of trees and rocks in the footprint. */
  clear: number
  /** Bonus per module tile within the preferred corridor of the footprint (compact clustering). */
  adjacent: number
  /** Extra bonus per module tile at exactly the preferred corridor width. */
  exactGap: number
  /** Mining modules: penalty per missing fraction of ore coverage. */
  coverage: number
  /** D52: penalty per missing fraction of ore coverage of the first growth unit (the mine must be able to expand). */
  growthCoverage?: number
  /** B9 (D48 (4)): per footprint tile in another module's soft claim (the area it can still grow into). */
  softClaim?: number
  /**
   * B26: per footprint tile in the near part (the first `growthBandUnits` units) of another expandable module's growth
   * area, on top of `softClaim` and for partners too: the growth corridor that `tryExpand` needs first stays clear.
   */
  growthBand?: number
  /** B26: how many growth units, next to the module, count as its near band (`growthBand`). */
  growthBandUnits?: number
  /**
   * B26: an expandable non-mining module, per growth unit it could not grow by at this site: `tryExpand`'s checks
   * (terrain, ore, other modules and their corridor, routes, reservations, mine and soft claims) over its own band.
   */
  growthBlocked?: number
  /**
   * B45: a placement must leave every other module's unconnected port lane leading at least this many steps (Manhattan)
   * out (0: off): its footprint and margin ring, and a whole-patch mine's claim, must not wall the lane in. B57: its own
   * port lanes too, and a plan's routes (plan.ts `guardLanes`). 8 let a 112-tile pocket (seed 555555) and a 221-tile one
   * (seed 11) count as open.
   */
  portEscape?: number
  /**
   * Seed 11 g104: all of a candidate's belt ports must be able to leave together, no two belts sharing a tile, to this
   * many tiles out from its footprint (or to their connections' targets): `egress.ts` (0: off). `portEscape` checks
   * each port alone.
   */
  portEgress?: number
  /**
   * D57: a new mine ranks the patches it may use by distance; a patch where the faction has no mine yet (a fresh
   * field) counts this many tiles farther.
   */
  newField?: number
  /** P100: hours the ore under a new mine's drills must last at its full rate, where the region has such ground (0: off). */
  mineMinHours?: number
  /**
   * D90 / P67 step 1: per unit of crowding (the share of module, route and built tiles in a `crowdRing`-tile ring
   * around the footprint) once the base is organic (`organicMin` built modules). 0: off.
   */
  crowding?: number
  crowdRing?: number
  /** D90: built modules from which a base grows organically (outward placement, growing gaps). 0: never. */
  organicMin?: number
  /** D90 / P67 step 2: one more corridor tile per this many built modules, up to `spacingMax` extra. 0: off. */
  spacingPer?: number
  spacingMax?: number
}

export interface LayoutPolicy {
  id: string
  /** Suitability for the stage/terrain/tech (highest wins under `auto`). */
  applies(this: void, ctx: LayoutContext): number
  /** Tiles between modules: `min` is enforced, `preferred` is what packing aims for (and reserves as corridor). */
  corridor: { min: number; preferred: number }
  /**
   * D90: set by `organicPolicy` for one plan once its base is organic: `envelope` is how far (Manhattan) the base's
   * built core reaches from the plan centre, `extra` the corridor tiles added for its complexity.
   */
  organic?: { envelope: number; extra: number }
  moduleSelection: { preferGenerated: boolean; variants?: string[] }
  /** Packing strategy: a registered scorer (`registerPacking`). */
  packing: string
  expansion: "expand-first" | "new-module-first"
  /** B37 `poleEvict`: placement/routing cost per pole-line tile taken (the line is evicted and re-poled). */
  obstacles: { trees: "clear" | "avoid"; rocks: "clear" | "avoid"; maxClearCost: number; poleEvict?: number }
  /** D22: how one producer feeds several consumers. */
  topology: "point-to-point" | "splitter-tap"
  /**
   * D35: where smelters go. compact-core: with the rest of the factory (their ore outposts are placed after them, on
   * the ore nearest them; ore is belted in). near-ore: the ore outpost first (on the ore nearest the cluster centre),
   * the smelter next to it (plates are belted in). A/B-tested in M6.
   */
  smelting: "compact-core" | "near-ore"
  /** Never put a non-mining module on ore (routes over ore pay `router.oreTile`). */
  protectOre: boolean
  /** Mining modules: each drill's mining area must be at least this fraction ore of the module's resource. */
  minOreCoverage: number
  /** Placement search radii tried in turn around the target point. */
  searchRadii: number[]
  /** D25: plan edges up to this fraction of nominal capacity. */
  utilization: number
  /** D24: remedies tried in order when an edge overflows; most parallel routes before a new cluster. */
  /** `perLine` (P101): each belt line gets the tier its own load needs, not that of the fastest line it is joined to. */
  overflow: { order: OverflowAction[]; maxParallel: number; perLine?: boolean }
  /** P138: a growth or a mine's move puts the lines it ripped back and lays only the stretch in the way or at a moved port again. */
  keepLines?: boolean
  /** D27: corridors and space sized for this multiple of the current target. */
  headroom: number
  router: RouterWeights
  placement: PlacementWeights
}

/** Packing scorer: extra score for a candidate (lower is better), from its precomputed features. */
export interface CandidateFeatures {
  /** Manhattan distance from the footprint centre to the cluster centre. */
  centerDist: number
  /** Sum of port-to-target distances and the number of ports facing away. */
  portDist: number
  facingAway: number
  clearCost: number
  /** Module tiles within the preferred corridor, and at exactly the preferred width. */
  adjacent: number
  exactGap: number
  /** Mining modules: ore coverage of the mining areas (0..1). */
  coverage: number
  /** D52: ore coverage of the first growth unit (0..1) — a mine placed where it can't expand is a dead end. */
  growthCoverage?: number
  /** Footprint tiles in other modules' soft claims (B9). */
  softClaim?: number
  /** B26: footprint tiles in the near band of another module's growth area (partners included). */
  growthBand?: number
  /** B26: growth units this module's own band would refuse (0 = it can grow by every unit it may). */
  growthBlocked?: number
  /** D90: share (0..1) of the ring around the footprint that modules, routes and built entities take. */
  crowding?: number
}

export type PackingScorer = (this: void, f: CandidateFeatures, policy: LayoutPolicy) => number

const packings: Record<string, PackingScorer> = registerCache("policy.packings", {})
const policies: Record<string, LayoutPolicy> = registerCache("policy.policies", {})
const policyOrder: string[] = []

export function registerPacking(name: string, scorer: PackingScorer): void {
  packings[name] = scorer
}

export function packingScorer(name: string): PackingScorer {
  const s = packings[name]
  if (s === undefined) error(`unknown packing strategy ${name}`)
  return s
}

export function registerPolicy(p: LayoutPolicy): void {
  if (policies[p.id] === undefined) policyOrder.push(p.id)
  policies[p.id] = p
}

export function getPolicy(id: string): LayoutPolicy | undefined {
  return policies[id]
}

export function policyIds(): string[] {
  return [...policyOrder]
}

/** Compact cluster: close to the centre and to the module's connections, hugging neighbours at the preferred gap. */
registerPacking("compact-cluster", (f, p) => {
  const w = p.placement
  return (
    w.center * f.centerDist +
    w.port * f.portDist +
    w.facing * f.facingAway +
    w.clear * f.clearCost -
    w.adjacent * f.adjacent -
    w.exactGap * f.exactGap +
    w.coverage * (1 - f.coverage) +
    (w.growthCoverage ?? 0) * (f.growthCoverage !== undefined && f.growthCoverage < 0.3 ? 1 : 0) +
    (w.softClaim ?? 0) * (f.softClaim ?? 0) +
    (w.growthBand ?? 0) * (f.growthBand ?? 0) +
    (w.growthBlocked ?? 0) * (f.growthBlocked ?? 0) +
    (w.crowding ?? 0) * (f.crowding ?? 0)
  )
})

/**
 * The compact-cluster score split into its weighted terms (plan dumps, `planner/trace.ts`); they sum to the scorer's
 * value (pinned by a T1 test). Not on the hot path: the scorer above stays allocation-free.
 */
export function placementTerms(f: CandidateFeatures, p: LayoutPolicy): Record<string, number> {
  const w = p.placement
  return {
    center: w.center * f.centerDist,
    port: w.port * f.portDist,
    facing: w.facing * f.facingAway,
    clear: w.clear * f.clearCost,
    adjacent: -w.adjacent * f.adjacent,
    exactGap: -w.exactGap * f.exactGap,
    coverage: w.coverage * (1 - f.coverage),
    growthCoverage: (w.growthCoverage ?? 0) * (f.growthCoverage !== undefined && f.growthCoverage < 0.3 ? 1 : 0),
    softClaim: (w.softClaim ?? 0) * (f.softClaim ?? 0),
    crowding: (w.crowding ?? 0) * (f.crowding ?? 0),
  }
}

/** The v1 early-game policy (SPEC §5.3): compact cluster, 1–2-tile corridors, expand-first, clear trees and rocks. */
export const EARLY_COMPACT: LayoutPolicy = {
  id: "early-compact",
  applies: (ctx) => ((ctx.modules ?? 0) < 40 ? 1 : 0.1),
  corridor: { min: 1, preferred: 2 },
  moduleSelection: { preferGenerated: true },
  packing: "compact-cluster",
  expansion: "expand-first",
  obstacles: { trees: "clear", rocks: "clear", maxClearCost: 400, poleEvict: 0.5 },
  topology: "point-to-point",
  smelting: "compact-core",
  protectOre: true,
  minOreCoverage: 0.6,
  searchRadii: [24, 48, 96],
  utilization: 1,
  overflow: { order: ["upgrade-tier", "parallel-route", "new-producer-cluster"], maxParallel: 2 },
  headroom: 2,
  router: {
    turn: 0.5,
    underground: 8,
    splitter: 4,
    clearTree: 2,
    clearRock: 4,
    oreTile: 3,
    corridorFactor: 0.9,
    rip: 25,
    maxRipups: 3,
    ripLoop: 1,
    mergeReuse: true,
    margin: 24,
    underModules: false,
    tunnel: 12,
    moveFixed: 50,
    bundleFactor: 0.9,
    // D97: raised from the D86 value 8 (agent value; the setting overrides it).
    softClaim: 16,
    softClaimDecay: 0.5,
    sealCheck: 2000,
    sealRetry: 0,
    sideLoadLaneShare: 0.8,
    longRoute: 128,
    coarseCell: 8,
    corridorCells: 1,
    corridorWeight: 1.5,
  },
  placement: { center: 1, port: 1.5, pipePort: 4, facing: 12, clear: 0.5, adjacent: 0.4, exactGap: 0.2, coverage: 80, growthCoverage: 40, softClaim: 2, growthBand: 8, growthBandUnits: 4, growthBlocked: 20, portEscape: 32, portEgress: 50, newField: 50, crowding: 60, crowdRing: 8, organicMin: 30, spacingPer: 20, spacingMax: 4 },
}
registerPolicy(EARLY_COMPACT)

/** Config overrides a faction may apply to its policy (SPEC §5.7). Absent/0/"" = keep the policy's value. */
export interface PolicyOverrides {
  corridorMin?: number
  corridorPreferred?: number
  topology?: string
  utilization?: number
  smelting?: string
  /** D50: soft-claim and bundling weights (settings; absent or negative = keep the policy's value). */
  placementSoftClaim?: number
  routerSoftClaim?: number
  routerSoftClaimDecay?: number
  routerBundleFactor?: number
  /** B26: near growth band weight, its depth in units, and the per-unit cost of a blocked own band (negative = keep). */
  placementGrowthBand?: number
  placementGrowthBandUnits?: number
  placementGrowthBlocked?: number
  /** B37: cost per pole-line tile a placement or route takes (negative = keep). */
  poleEvict?: number
  /** D57: extra tiles a new mine pays for a fresh field (negative = keep). */
  placementNewField?: number
  /** P100 (`placement.mineMinHours`). */
  placementMineMinHours?: number
  /** D90: crowding weight, organic threshold, spacing step and cap (negative = keep). */
  placementCrowding?: number
  organicMin?: number
  spacingPer?: number
  spacingMax?: number
}

/**
 * The policy for a faction: `id` names one ("auto" or empty: the registered policy with the highest `applies`),
 * then config overrides apply to a copy.
 */
export function selectPolicy(id: string | undefined, ctx: LayoutContext, overrides: PolicyOverrides = {}): LayoutPolicy {
  let chosen: LayoutPolicy | undefined
  if (id !== undefined && id !== "" && id !== "auto") {
    chosen = policies[id]
    if (chosen === undefined) error(`unknown layout policy ${id}`)
  } else {
    let best = -math.huge
    for (const pid of policyOrder) {
      const s = policies[pid].applies(ctx)
      if (s > best) {
        best = s
        chosen = policies[pid]
      }
    }
  }
  if (chosen === undefined) error("no layout policy registered")
  const p: LayoutPolicy = { ...chosen, corridor: { ...chosen.corridor } }
  if (overrides.corridorMin !== undefined && overrides.corridorMin > 0) p.corridor.min = overrides.corridorMin
  if (overrides.corridorPreferred !== undefined && overrides.corridorPreferred > 0) p.corridor.preferred = overrides.corridorPreferred
  if (p.corridor.preferred < p.corridor.min) p.corridor.preferred = p.corridor.min
  if (overrides.topology === "point-to-point" || overrides.topology === "splitter-tap") p.topology = overrides.topology
  if (overrides.utilization !== undefined && overrides.utilization > 0) p.utilization = overrides.utilization
  if (overrides.smelting === "compact-core" || overrides.smelting === "near-ore") p.smelting = overrides.smelting
  if (overrides.placementSoftClaim !== undefined && overrides.placementSoftClaim >= 0) p.placement = { ...p.placement, softClaim: overrides.placementSoftClaim }
  if (overrides.placementGrowthBand !== undefined && overrides.placementGrowthBand >= 0) p.placement = { ...p.placement, growthBand: overrides.placementGrowthBand }
  if (overrides.placementGrowthBandUnits !== undefined && overrides.placementGrowthBandUnits >= 0) p.placement = { ...p.placement, growthBandUnits: overrides.placementGrowthBandUnits }
  if (overrides.placementGrowthBlocked !== undefined && overrides.placementGrowthBlocked >= 0) p.placement = { ...p.placement, growthBlocked: overrides.placementGrowthBlocked }
  if (overrides.placementNewField !== undefined && overrides.placementNewField >= 0) p.placement = { ...p.placement, newField: overrides.placementNewField }
  if ((overrides.placementMineMinHours ?? 0) > 0) p.placement = { ...p.placement, mineMinHours: overrides.placementMineMinHours }
  if (overrides.poleEvict !== undefined && overrides.poleEvict >= 0) p.obstacles = { ...p.obstacles, poleEvict: overrides.poleEvict }
  if (overrides.placementCrowding !== undefined && overrides.placementCrowding >= 0) p.placement = { ...p.placement, crowding: overrides.placementCrowding }
  if (overrides.organicMin !== undefined && overrides.organicMin >= 0) p.placement = { ...p.placement, organicMin: overrides.organicMin }
  if (overrides.spacingPer !== undefined && overrides.spacingPer >= 0) p.placement = { ...p.placement, spacingPer: overrides.spacingPer }
  if (overrides.spacingMax !== undefined && overrides.spacingMax >= 0) p.placement = { ...p.placement, spacingMax: overrides.spacingMax }
  if (overrides.routerSoftClaim !== undefined && overrides.routerSoftClaim >= 0) p.router = { ...p.router, softClaim: overrides.routerSoftClaim }
  if (overrides.routerSoftClaimDecay !== undefined && overrides.routerSoftClaimDecay >= 0) p.router = { ...p.router, softClaimDecay: overrides.routerSoftClaimDecay }
  if (overrides.routerBundleFactor !== undefined && overrides.routerBundleFactor > 0) p.router = { ...p.router, bundleFactor: overrides.routerBundleFactor }
  return p
}

/** A built module as `organicPolicy` sees it: its footprint and whether it mines (mines stand where the ore is). */
export interface OrganicModule {
  rect: { x: number; y: number; w: number; h: number }
  mining: boolean
}

/**
 * D90: an organic placement's region holds this many tiles around its growth front (the factory's first plan region,
 * centre ±112, lay inside seed 44444's core; the normal radius ladder is 24, 48, 96).
 */
export const ORGANIC_REGION_PAD = 96

/**
 * D90 / P67 step 1: where an organic base grows a module: `dist` tiles (Manhattan, like the core's edge) from `center`,
 * in the direction of the module's connection targets (the sum of their unit directions, so it grows next to what it
 * trades with). Without a direction (no targets, or they cancel out) it grows east. The placement searches its normal
 * radius ladder around this point instead of the base's centre (a window over the whole core scored every gap in it:
 * 22 s of planner a game-minute in the organic1 soak).
 */
export function organicFront(center: { x: number; y: number }, dist: number, targets: { x: number; y: number }[]): { x: number; y: number } {
  let dx = 0
  let dy = 0
  for (const t of targets) {
    const ax = t.x - center.x
    const ay = t.y - center.y
    const n = math.abs(ax) + math.abs(ay)
    if (n < 1) continue
    dx += ax / n
    dy += ay / n
  }
  const n = math.abs(dx) + math.abs(dy)
  if (n < 1e-6) return { x: math.floor(center.x + dist), y: math.floor(center.y) }
  return { x: math.floor(center.x + (dx / n) * dist), y: math.floor(center.y + (dy / n) * dist) }
}

/**
 * D90: the core is the non-mining modules reachable from the plan centre outward with no empty band wider than this
 * (in centre distance) between one and the next; the rest are outposts. A percentile of all modules (the first rule)
 * put seed 11's core edge at 433 tiles, past pumps, steam blocks and outpost smelters, so nothing inside it was tried.
 */
export const ORGANIC_CORE_GAP = 48

/**
 * D90 / P67 steps 1-2 (organic growth): the policy one plan's placement uses on a base of `built` modules around
 * `center`. Below `organicMin` built modules it is `p` unchanged. From there the base grows outward: placement scans
 * from the edge of its core (`organic.envelope`: the farthest non-mining module reached from the centre without a gap
 * of `ORGANIC_CORE_GAP`), the centre pull stops there, crowded candidates pay `crowding`, and the gaps between modules grow
 * by one tile per `spacingPer` built modules (up to `spacingMax`; the minimum by half that) while the bonus for hugging
 * other modules fades out.
 */
export function organicPolicy(p: LayoutPolicy, built: OrganicModule[], center: { x: number; y: number }): LayoutPolicy {
  const w = p.placement
  const min = w.organicMin ?? 0
  if (min <= 0 || built.length < min) return p
  // Only a plan centred in the base grows it (an outpost's plan, centred hundreds of tiles out, made the "core's edge" the
  // whole map: organic1 seed 44444's radar plan searched for minutes).
  let x1 = math.huge
  let y1 = math.huge
  let x2 = -math.huge
  let y2 = -math.huge
  for (const m of built) {
    if (m.mining) continue
    x1 = math.min(x1, m.rect.x); y1 = math.min(y1, m.rect.y)
    x2 = math.max(x2, m.rect.x + m.rect.w); y2 = math.max(y2, m.rect.y + m.rect.h)
  }
  if (center.x < x1 || center.x > x2 || center.y < y1 || center.y > y2) return p
  const dists: number[] = []
  for (const m of built) {
    if (m.mining) continue
    dists.push(math.abs(m.rect.x + m.rect.w / 2 - center.x) + math.abs(m.rect.y + m.rect.h / 2 - center.y))
  }
  if (dists.length === 0) return p
  dists.sort((a, b) => a - b)
  let envelope = dists[0]
  for (const d of dists) {
    if (d - envelope > ORGANIC_CORE_GAP) break
    envelope = d
  }
  const per = w.spacingPer ?? 0
  const cap = w.spacingMax ?? 0
  const extra = per > 0 && cap > 0 ? math.min(cap, math.floor(built.length / per)) : 0
  const fade = cap > 0 ? math.max(0, 1 - extra / cap) : 1
  return {
    ...p,
    corridor: { min: p.corridor.min + math.floor(extra / 2), preferred: p.corridor.preferred + extra },
    organic: { envelope, extra },
    placement: { ...w, adjacent: w.adjacent * fade, exactGap: w.exactGap * fade },
  }
}
