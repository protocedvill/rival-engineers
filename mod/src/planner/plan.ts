// Layout planning job (SPEC §5.3): place a set of module instances on the terrain, then route their single-item belt
// connections (D23), with rip-up-and-reroute when routes block each other. A resumable state machine (§5.6): each
// `stepPlan` call does at most `budget` work units (a placement candidate or an A* expansion is one unit; a summed-area
// table tile is 1/2), so the runtime spreads it over ticks. The job is plain data and lives in `storage`; the policy
// is looked up by id each step. Pure: no Factorio globals.

import { isPlanFailure, planFailure } from "../shared/plan-failure"
import type { PlanFailure } from "../shared/plan-failure"
import { ProtoFacts } from "../modules/facts"
import { BeltTier, tierByBelt } from "./capacity"
import * as CL from "./claims"
import { dirIndex, DX, DY, FREE, keyX, keyY, manhattan, Rect, isWet, opposite, TerrainView, tkey, UNKNOWN, Vec } from "./grid"
import { mergeGoals } from "./merge"
import * as TU from "./tunnel"
import type { MergeGoal } from "./merge"
import * as MV from "./move"
import { bumpLayout, commitRoute, dependentRoutes, fillSoftUnits, findModule, findPort, LayoutState, layoutMargins, layoutRevision, newLayout, portOutside, PortRef, portTag, portTile, pipeLine, pumpPoleLine, rerootTap, tapJoinIndex, ripRoute, Route, landsDownstream, pointFeeds, routeDangles, routesLand, RouteStep, tapTree, unmarkModule, raiseLine } from "./layout"
import { newWholePatchPrep, stepWholePatch, WholePatchPrep } from "./whole-patch"
import { commitPlacement, expansionCandidate, isMining, placedPatch, placeFixed, laneTag, laneWayOut, layoutLaneGround, portLaneEnd, ringCloses, newPlacement, placementFailureCertificate, PlacementSearch, stepPlacement, tryExpand, wholePatchCandidate } from "./placement"
import { LayoutPolicy, ORGANIC_REGION_PAD, OrganicModule, organicFront, organicPolicy } from "./policy"
import { BuiltPole, newPoleJob, PoleJob, stepPlanPoles } from "./power"
import { exposeTap, minTileCost, newSearch, proveBeltClosed, retargetSearch, RouteRequest, Search, searchResult, stepSearch, tileCost, underPassable } from "./router"
import { newPipeSearch, pipeFailureNotes, provePipeSeal, proveStartEnclosed, stepPipeSearch, unknownFrontier } from "./pipe-router"
import type { PipeCallbacks, PipeSearch, PipeStep } from "./pipe-router"
import type { RouteFailure } from "./route-failure"
import { planTrace, traceEvent, traceRouteFailure } from "./trace"
import { ModuleDef } from "../modules/types"
import * as FL from "./fluids"
import type { FluidBounds, FluidSegmentRim } from "./fluids"
import { moduleId, poleId, routeId } from "../shared/ids"
import type { ConnectionId, PoleId, RouteId } from "../shared/ids"
import { present } from "../shared/present"

export interface ModuleRequest {
  id: string
  /** Canonical module. */
  def: ModuleDef
  /** Requested output when choosing between a fresh template and a reserved mine completion. */
  need?: number
  /** Route-reassignment provider: place an independent module instead of completing another logical provider's mine. */
  newSite?: boolean
  /** B393: smaller variants of a mine, largest first, tried when no known patch holds `def` (`PlacementRequest`). */
  fallbacks?: ModuleDef[]
  /**
   * With an expand-first policy: satisfy this request by growing a compatible placed module (same generator, recipe
   * and resource) by this many units, if there is room, instead of placing a new one.
   */
  expandUnits?: number
  /**
   * M7b: place exactly here (module origin), or fail: a module generated for one spot of the world (a pumpjack field on
   * its wells). It is never moved by a re-placement.
   */
  at?: Vec
  /** B575: a port that is connected by a later plan, and to what: placed as if it were connected now. */
  toward?: { port: string; to: PortRef }
}

export interface ConnectionRequest {
  id: ConnectionId
  /** Producer (a belt-out port). Absent: the input is fed from outside the layout (a one-tile stub is planned). */
  from?: PortRef
  /** Consumer (a belt-in port). */
  to: PortRef
  /** Planned rate (items/s); default: what the ports' rates allow. */
  rate?: number
  /** Belt tier for this connection (D24 upgrade-tier); default: the job's tier. */
  belt?: string
  /** Promote the installed connection in place if its route is still present. */
  upgrade?: boolean
  /** P83: whichever end is placed second (or again) looks for a site around the other's port. */
  beside?: boolean
  /**
   * B60 provider groups: another provider already feeds this consumer. Join that route with a side-load instead of
   * routing a second belt into the input port.
   */
  merge?: boolean
  /**
   * M7b: a fluid connection (`pipe-out` → `pipe-in`), routed with pipes by `planner/pipe-router.ts`. The caller reads
   * the entities and limits from the prototypes (the planner stays pure).
   */
  fluid?: { name: string; pipe: string; underground: string; pump: string; maxUnderground: number; extent: number; pole?: string; verifiedFree?: Record<number, boolean> }
}

export interface PlanRequest {
  modules: ModuleRequest[]
  connections: ConnectionRequest[]
  /** Committed draw by installed route, when supplied by the logical graph adapter. */
  installedDraw?: Record<string, number>
  /** Existing production: placement clusters around it. */
  center: Vec
  /** The scanned region the layout must stay in. */
  region: Rect
  /**
   * P44 (b): the force can build splitters. Whole-patch mines then join their drill rows with splitter merges (several
   * rows); without them a whole-patch mine is one row, which fills both lanes of its belt without side-loads.
   */
  splitters?: boolean
  /** Plan a pole network joining every consumer module to a generator module (this pole entity), after routing. */
  poles?: string
  /** B210: the faction's built poles by tile key, with their electric network and copper wires (`PoleJob.built`). */
  builtPoles?: Record<number, BuiltPole>
  /**
   * D36 / B2: after routing, route the same placement again with what an unresearched technology would allow, and
   * report how much shorter it is (the strategy researches it first when the saving is big enough).
   */
  compare?: CompareOptions
  /** Rectangles no module of this request may overlap (D38: temporary factories keep clear of the core's modules). */
  avoid?: Rect[]
  /** D57 (c): ore patches a mine found no room on before (`patchKey` → terrain stamp); skipped while unchanged. */
  deadPatches?: Record<string, string>
  /** B63: multiply every route window's margin (1 = policy default; 3 for a plan feeding a boxed-in consumer). */
  windowScale?: number
  /**
   * Base routes another goal is still building (its ghosts already stand for their current tiles). No tunnel crosses
   * them (it would rebuild them), and (B314) no splitter tap or merge splitter replaces one of their belts.
   */
  busyRoutes?: string[]
  /**
   * B320: the centre is a place the factory chose (an outpost's arm target, an anchored cell), not the base: no D90
   * growth front moves it. Seed 11 (b319): with the base wide enough, the SW and NW arm targets fell inside its bounding
   * box and their radars were placed at the front, 400 tiles back toward the base; the west was never scanned.
   */
  pinnedCenter?: boolean
  /**
   * B324: per connection id, tiles its route avoids (B144 bad-build tiles of that connection). `avoid` only steers module
   * placement, so a route-only goal blocked by another goal's planned piece re-planned the same route every time.
   */
  routeAvoid?: Record<string, Rect[]>
}

/** What the comparison routes (SPEC D36, backlog B2). */
export interface CompareOptions {
  /** The belt tiers with their real undergrounds (the plan itself has them clamped to none). */
  undergrounds?: { tiers: BeltTier[] }
  /**
   * Point-to-point producers of these items that feed several consumers in this plan: route with one producer per
   * item feeding the others' consumers through splitter taps (D22 splitter-tap), the rest of their supply chain gone.
   */
  splitters?: { items: string[] }
  /** Bound per alternative: this many times the plan's own routing work (at least `minWork`). */
  workFactor: number
  minWork: number
}

export interface CompareResult {
  kind: "undergrounds" | "splitters"
  status: "done" | "failed" | "capped" | "none"
  /** Route length (entities: belts, underground ends, splitters) of the plan's new routes, and of the alternative. */
  base: number
  alt?: number
  /** base − alt (positive: the alternative is shorter). */
  saving?: number
  work: number
  /** Splitters: per item, the consumer modules (request ids) one producer would feed. */
  merged?: Record<string, string[]>
  /** Splitters: producers dropped (request ids). */
  dropped?: string[]
  reason?: string
  /** D36: the plan itself failed to route (no plan without undergrounds): a routed alternative saves infinitely much. */
  baseFailed?: boolean
}

export interface PlanStats {
  /** Calls to stepPlan (ticks, at runtime). */
  steps: number
  work: number
  placeWork: number
  routeWork: number
  /** Placement candidates scored (work counters). */
  candidates: number
  /** D36 / B2: work of the comparison alternatives (also in `work`). */
  compareWork?: number
  expansions: number
  searches: number
  ripups: number
  /** Modules taken out and placed again because a connection could not be routed. */
  replacements: number
  maxStepWork: number
  /** Tunnel crossings made (`tunnel.ts`): other routes' runs turned into underground pairs. */
  tunnels?: number
  /** B394: built routes a move pass ripped (and routed again). */
  moves?: number
}

export type PlanEvidence =
  | { kind: "placement"; subject: string; reason: string; candidates: number; rejections: Record<string, { count: number; sample: Vec }> }
  | {
      kind: "route"
      subject: string
      reason: string
      /** `RouteFailure.exhausted`. */
      exhausted?: boolean
      rip: boolean
      windowScale: number
      expansions: number
      /** Which router failed (B157): `wideJoin` only widens a belt window, so pipes are not offered it. */
      mode?: "belt" | "pipe"
      /**
       * B57/B63: the seal check ran out at this end: its port, resolved. `edge` says the window boundary cut the flood,
       * i.e. the proof is only "no path *inside this window*".
       */
      sealed?: { side: "start" | "goal"; port: PortRef; edge?: boolean }
      /** B281: the connection's consumer port, resolved (set whether or not a seal was proved). */
      goal?: PortRef
    }

export interface PlanJob {
  /** Revision of the base layout this plan copied. Old saved jobs omit it and retain legacy adoption behaviour. */
  sourceRevision?: number
  request: PlanRequest
  tier: BeltTier
  /** Tiers by belt name for per-connection tiers. */
  tiers?: BeltTier[]
  layout: LayoutState
  phase: "place" | "route" | "compare" | "poles" | "done" | "failed"
  /** The pole network phase (request.poles). */
  poleJob?: PoleJob
  /** Ids of what existed in the base layout before this job (to tell new parts from old). */
  baseModules: Record<string, boolean>
  baseRoutes: Record<string, boolean>
  order: string[]
  /** The order was adapted to the policy (D35 near-ore smelting) at the first placement step. */
  ordered?: boolean
  placeIdx: number
  placement?: PlacementSearch
  /** M7: the placed mine's whole-patch plan being prepared (`placement` is done; committed once this is). */
  wholePatch?: WholePatchPrep
  /** Request id → placed module id (an expanded module answers for the request). */
  alias: Record<string, string>
  /** D57 (c): patches this plan's mines found no room on (the strategy remembers them for later plans). */
  deadPatches?: Record<string, string>
  /** Module id → the patch its mining placement stands on (D57 key and stamp rect), for a later dead-site mark. */
  sitePatches?: Record<string, { key: string; area: Rect }>
  queue: string[]
  ripCount: Record<string, number>
  /**
   * Rip-up loop guard (seed 11 g104): `conn>victim` pairs ripped since the last re-placement. A connection ripping the
   * same route again means the routes are taking turns through a gap too narrow for all of them (four belts ripped
   * each other round after round, ~12M work units a round, until the rip-up limit moved the module).
   */
  ripPairs?: Record<string, boolean>
  /**
   * Window scale each connection last needed (seed 11 g108): a connection routed again after a rip-up or re-placement
   * starts there instead of failing the narrow windows again (a 400-tile coal tap paid ~2M units at window 1 every
   * round before widening). Only a hint: the ladder still widens from it.
   */
  winMemo?: Record<string, number>
  /** With `winMemo`: the connection was found in rip mode there (it starts in rip mode). */
  ripMemo?: Record<string, boolean>
  /**
   * M7 (B, seed 11 g111): merge connections that need no route of their own: a route from the same source port already
   * joins a belt that lands at their port (a trunk above their tap). Connection → that route's connection.
   */
  covered?: Record<string, string>
  /** M7 (B): merge connections put back once behind a sibling from the same source after their goals all failed. */
  deferred?: Record<string, number>
  /** M7: the fluid connection being routed (its search runs over several steps). */
  pipe?: PipeJob
  /**
   * B383: chunks of unknown ground a failed pipe search reached; the runtime scans them (generating them if needed) and
   * holds the plan until they are scanned, then the search starts over. `groundRounds` counts the rounds so far.
   */
  wantGround?: { x: number; y: number }[]
  groundRounds?: number
  /** The ground a failed long pipe search was guided over (`PipeSearch.corridorBox`): the failure's capture holds it. */
  searchedBox?: { x: number; y: number; w: number; h: number }
  /** B383 review: only a job the runtime steps (it scans what `wantGround` asks for) may ask; comparison and growth jobs may not. */
  scanGround?: boolean
  /**
   * `move`: the current search is a B394 move pass (`RouteRequest.move`).
   */
  current?: { conn: string; search: Search; rip: boolean; avoid: Record<number, boolean>; noSplit?: Record<number, boolean>; holdTap?: boolean; retries: number; winScale?: number; mergeGoals?: NonNullable<RouteRequest["mergeGoals"]>; mergeTry?: number; openGoals?: NonNullable<RouteRequest["mergeGoals"]>; work?: number; move?: boolean }
  /**
   * B394: built routes a move pass ripped, to be routed again: their connection (not in the request) by connection id,
   * and the connection whose route moved them (a moved route that cannot be routed again fails that one).
   */
  moved?: Record<string, ConnectionRequest>
  movedFor?: Record<string, string>
  /**
   * B394: each moved route as it was (put back if it cannot be routed again), and connections that may not start a move
   * pass (they had theirs, or their move was undone).
   */
  movedRoute?: Record<string, Route>
  noMove?: Record<string, boolean>
  failures: Record<string, string>
  /** D69: the same failures, typed (the factory decides from `kind`, never from the text). */
  failed?: Record<string, PlanFailure>
  /**
   * B323 (Codex review of B314/B316): connections whose tap sources or merge targets on a route another goal is still
   * building were left out. Such a connection's failure is temporary (`busy`): it must not teach a tap or merge rule.
   */
  busyFiltered?: Record<string, boolean>
  /** Structured failed attempts. Unlike `failures`, this preserves evidence from retries that later recover. */
  evidence?: PlanEvidence[]
  /** Expansions done instead of placements: request id → module id and the ports that moved. */
  expanded: Record<string, { module: string; units: number }>
  /** B23: a shared whole-patch mine that could not be expanded for the request: request id → reason. */
  wholeFail?: Record<string, string>
  /** B28: comparison branch probe: fail no-path edges the cheap way (the branches cap their work to compare). */
  compareProbe?: boolean
  /** Modules taken out after a connection could not be routed, to be placed again elsewhere (then routing resumes). */
  replaceQueue: string[]
  replaced: Record<string, number>
  /** Old footprints a re-placed module must avoid. */
  avoid: Record<string, Rect[]>
  stats: PlanStats
  /** D36 / B2 comparison (request.compare): alternatives still to route, the running one, and the results. */
  compare?: { queue: CompareResult["kind"][]; current?: { kind: CompareResult["kind"]; job: PlanJob; cap: number; base: number; merged?: Record<string, string[]>; dropped?: string[] }; results: CompareResult[] }
  /** D36: routing failed; the underground comparison still runs (the infinite case), then the plan fails. */
  routingFailed?: boolean
  /**
   * B57: the base's unconnected port lanes that led out when the plan started (port tag, lane end, way out), and the base
   * layout to plan again from if the plan walls one in (`guardLanes`). Undefined until the first step.
   */
  lanes?: { tag: string; module: string; port: string; path: Vec[] }[]
  laneBase?: LayoutState
  /** B57: tiles the plan, planned again, keeps clear for those lanes (reserved `lane:<port>`, dropped when it ends). */
  laneKeep?: number[]
  /** B85: this plan's new modules' port lanes it already re-routed around (once each), and the tiles it keeps clear. */
  newLaneTried?: Record<string, boolean>
  newLaneKeep?: number[]
}

function connectionsOf(req: PlanRequest, id: string): ConnectionRequest[] {
  return req.connections.filter((c) => c.from?.module === id || c.to.module === id)
}

/**
 * Shore sites first (water is rare), then repeatedly the module with the most connections to modules already ordered,
 * mining outposts last: each is placed on the ore nearest to the module it feeds (short ore belts).
 */
function placementOrder(req: PlanRequest): string[] {
  const order: string[] = []
  const done: Record<string, boolean> = {}
  for (const m of req.modules) {
    if (m.def.site === "shore") {
      order.push(m.id)
      done[m.id] = true
    }
  }
  for (const pass of [false, true]) for (;;) {
    let best: string | undefined
    let bestLinks = -1
    for (const m of req.modules) {
      if (done[m.id] || (m.def.site === "resource-patch") !== pass) continue
      let links = 0
      for (const c of connectionsOf(req, m.id)) {
        const other = c.from?.module === m.id ? c.to.module : c.from?.module
        if (other !== undefined && done[other]) links++
      }
      if (links > bestLinks) {
        best = m.id
        bestLinks = links
      }
    }
    if (best === undefined) break
    order.push(best)
    done[best] = true
  }
  return order
}

/** A smelter: a module (not site-anchored) whose main recipe is a smelting recipe. */
function isSmelter(def: ModuleDef, facts: ProtoFacts): boolean {
  return def.site === undefined && def.recipe !== undefined && facts.recipe(def.recipe)?.category === "smelting"
}

/** Connections into smelter `id` from mining outposts carrying one of its recipe's ingredients (its ore). */
function oreFeeds(req: PlanRequest, id: string, facts: ProtoFacts): ConnectionRequest[] {
  const def = req.modules.filter((m) => m.id === id)[0]?.def
  const r = def?.recipe !== undefined ? facts.recipe(def.recipe) : undefined
  if (r === undefined) return []
  const out: ConnectionRequest[] = []
  for (const c of req.connections) {
    if (c.to.module !== id || c.from === undefined) continue
    const src = req.modules.filter((m) => m.id === c.from!.module)[0]
    const port = src?.def.ports.filter((p) => p.id === c.from!.port)[0]
    if (src?.def.site === "resource-patch" && port?.item !== undefined && r.ingredients.some((i) => i.name === port.item)) out.push(c)
  }
  return out
}

/** D35 near-ore: each smelter's ore outposts move right before it, so the smelter is placed next to its ore. */
function nearOreOrder(req: PlanRequest, order: string[], facts: ProtoFacts): string[] {
  const out: string[] = []
  const done: Record<string, boolean> = {}
  for (const id of order) {
    if (done[id]) continue
    const def = req.modules.filter((m) => m.id === id)[0].def
    if (isSmelter(def, facts)) {
      for (const c of oreFeeds(req, id, facts)) {
        if (done[c.from!.module]) continue
        out.push(c.from!.module)
        done[c.from!.module] = true
      }
    }
    out.push(id)
    done[id] = true
  }
  return out
}

/** A copy of a layout that a plan job may change without touching the original (tables copied, defs shared). */
export function cloneLayout(l: LayoutState): LayoutState {
  const copy = <T>(r: Record<number, T>): Record<number, T> => {
    const o: Record<number, T> = {}
    for (const [k, v] of pairs(r)) o[k as number] = v as T
    return o
  }
  const spans: Record<string, LayoutState["spans"][string]> = {}
  for (const [k, list] of pairs(l.spans)) spans[k as string] = [...(list as LayoutState["spans"][string])]
  const routes: Record<string, Route> = {}
  for (const [k, r] of pairs(l.routes)) routes[k as string] = { ...(r as Route) }
  const out: LayoutState = {
    revision: l.revision,
    modules: l.modules.map((m) => ({ ...m, minePlan: m.minePlan !== undefined ? { ...m.minePlan, claim: [...m.minePlan.claim], occupied: [...m.minePlan.occupied] } : undefined })),
    occ: copy(l.occ),
    reserved: copy(l.reserved),
    routeOcc: copy(l.routeOcc),
    corridor: copy(l.corridor),
    soft: l.soft !== undefined ? copy(l.soft) : undefined,
    softUnit: l.softUnit !== undefined ? copy(l.softUnit) : {},
    mine: l.mine !== undefined ? copy(l.mine) : undefined,
    spans,
    routes,
    routeOrder: [...l.routeOrder],
    poles: l.poles !== undefined ? l.poles.map((p) => ({ ...p })) : undefined,
    poleLines: l.poleLines !== undefined ? l.poleLines.map((x) => ({ ...x, poles: [...x.poles] })) : undefined,
    evictedPoles: l.evictedPoles !== undefined ? l.evictedPoles.map((p) => ({ ...p })) : undefined,
  }
  // B52: soft claims marked before growth units were recorded (older saves and captures) get theirs.
  fillSoftUnits(out)
  return out
}

/**
 * A plan job. With `base`, it plans on top of an existing layout (the faction's base so far): a copy of it, where
 * existing modules never move and existing routes are never ripped up; connections may use existing modules' ports.
 */
export function newPlanJob(request: PlanRequest, tier: BeltTier, base?: LayoutState, tiers?: BeltTier[]): PlanJob {
  const layout = base !== undefined ? cloneLayout(base) : newLayout()
  const baseModules: Record<string, boolean> = {}
  const baseRoutes: Record<string, boolean> = {}
  const replaced: Record<string, number> = {}
  for (const m of layout.modules) {
    m.fixed = true
    baseModules[m.id] = true
    replaced[m.id] = math.huge
  }
  for (const id of layout.routeOrder) {
    layout.routes[id].fixed = true
    baseRoutes[id] = true
  }
  return {
    sourceRevision: base !== undefined ? layoutRevision(base) : 0,
    request,
    tier,
    tiers,
    baseModules,
    baseRoutes,
    layout,
    phase: "place",
    order: placementOrder(request),
    placeIdx: 0,
    alias: {},
    queue: [],
    ripCount: {},
    failures: {},
    expanded: {},
    replaceQueue: [],
    replaced,
    avoid: {},
    stats: { steps: 0, work: 0, placeWork: 0, routeWork: 0, candidates: 0, expansions: 0, searches: 0, ripups: 0, replacements: 0, maxStepWork: 0 },
  }
}

function moduleRequest(job: PlanJob, id: string): ModuleRequest {
  for (const m of job.request.modules) if (m.id === id) return m
  error(`unknown module request ${id}`)
}

function placementEvidence(job: PlanJob, id: string, search: PlacementSearch): void {
  job.evidence ??= []
  job.evidence.push({ kind: "placement", subject: id, reason: search.reason ?? "placement failed", candidates: search.candidates, rejections: placementFailureCertificate(search) })
}

function routeEvidence(job: PlanJob, conn: string, search: Search, rip: boolean, windowScale?: number, reason?: string): void {
  const sealed = search.sealed
  const failure: RouteFailure = { kind: sealed !== undefined && !sealed.edge ? "sealed" : "no-path", reason: reason ?? search.reason ?? "route failed", exhausted: reason === undefined && search.reason === "no path", work: search.expansions, sealed }
  if (reason !== undefined && planTrace.searches !== undefined) planTrace.searches(`belt ${conn} rejected: ${reason}`)
  pushRouteEvidence(job, conn, failure, "belt", rip, windowScale)
}

/** B157: one evidence shape for both transports: the failure, its work, and a proved seal (if any). */
function pushRouteEvidence(job: PlanJob, conn: string, failure: RouteFailure, mode: "belt" | "pipe", rip: boolean, windowScale?: number): void {
  job.evidence ??= []
  let sealed: { side: "start" | "goal"; port: PortRef; edge?: boolean } | undefined
  const proof = failure.sealed
  const c = connection(job, conn)
  if (proof !== undefined) {
    const ref = proof.side === "goal" ? c.to : c.from
    if (ref !== undefined) sealed = { side: proof.side, port: resolve(job, ref), edge: proof.edge }
  }
  job.evidence.push({ kind: "route", subject: conn, reason: failure.reason, exhausted: failure.exhausted, mode, rip, windowScale: windowScale ?? 1, expansions: failure.work, sealed, goal: resolve(job, c.to) })
}

/** B156/B157: a failed fluid route's evidence, including the goal seal its flood proved (`provePipeSeal`). */
function pipeEvidence(job: PlanJob, conn: string, s: PipeSearch): RouteFailure {
  const proof = s.sealed
  const failure: RouteFailure =
    proof !== undefined && !proof.edge
      ? { kind: "sealed", reason: s.reason ?? "no pipe path", work: s.work, sealed: proof }
      : s.reason === "budget exhausted"
        ? { kind: "budget", reason: s.reason, work: s.work, sealed: proof }
        : { kind: "no-path", reason: s.reason ?? "no pipe path", work: s.work, sealed: proof }
  pushRouteEvidence(job, conn, failure, "pipe", false)
  return failure
}

export function resolve(job: PlanJob, ref: PortRef): PortRef {
  return { module: moduleId(job.alias[ref.module] ?? ref.module), port: ref.port }
}

/** D50: the modules `id` connects to (placed or not): their soft claims don't push it away. */
function partnersOf(job: PlanJob, id: string): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const c of connectionsOf(job.request, id)) {
    const other = c.from?.module === id ? c.to : c.from
    if (other !== undefined) out[resolve(job, other).module] = true
  }
  const later = job.request.modules.find((m) => m.id === id)?.toward
  if (later !== undefined) out[resolve(job, later.to).module] = true
  return out
}

/** Where each belt port of module `id` should face: the partner port's outside tile, if placed. */
function targetsFor(job: PlanJob, id: string): Record<string, Vec> {
  const out: Record<string, Vec> = {}
  const aim = (port: string, at: PortRef): void => {
    const r = resolve(job, at)
    const m = findModule(job.layout, r.module)
    const p = m ? findPort(m, r.port) : undefined
    if (m && p) out[port] = portOutside(m, p)
  }
  for (const c of connectionsOf(job.request, id)) {
    const mine = c.from?.module === id ? c.from : c.to
    const other = c.from?.module === id ? c.to : c.from
    if (other !== undefined) aim(mine.port, other)
  }
  const later = job.request.modules.find((m) => m.id === id)?.toward
  if (later !== undefined) aim(later.port, later.to)
  return out
}

function startRouting(job: PlanJob): void {
  const conns = [...job.request.connections]
  const len = (c: ConnectionRequest): number => {
    if (c.from === undefined) return 0
    const a = resolve(job, c.from)
    const b = resolve(job, c.to)
    const ma = findModule(job.layout, a.module)
    const mb = findModule(job.layout, b.module)
    if (!ma || !mb) return 0
    return manhattan({ x: ma.rect.x, y: ma.rect.y }, { x: mb.rect.x, y: mb.rect.y })
  }
  // Short connections first (they have the fewest alternatives); ids break ties. B75: a provider-group merge goes
  // after every plain connection: it ends on another route's belt, which must be routed first. M7c.8: fluid lines go
  // before belts: a pipe cannot rip up, side-load or pass under a module, and on seed 11 the belts routed first boxed in
  // a remote crude line's last tile.
  conns.sort((a, b) => {
    const fa = a.fluid !== undefined ? 0 : 1
    const fb = b.fluid !== undefined ? 0 : 1
    if (fa !== fb) return fa - fb
    const ma = a.merge === true ? 1 : 0
    const mb = b.merge === true ? 1 : 0
    if (ma !== mb) return ma - mb
    const la = len(a)
    const lb = len(b)
    if (la !== lb) return la - lb
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })
  job.queue = conns.map((c) => c.id)
  job.covered = undefined
  job.deferred = undefined
  job.phase = "route"
}

function connection(job: PlanJob, id: string): ConnectionRequest {
  for (const c of job.request.connections) if (c.id === id) return c
  const moved = job.moved?.[id]
  if (moved !== undefined) return moved
  error(`unknown connection ${id}`)
}

/** Routes already serving the same producer port (splitter taps branch off them). B23: compared against the
 * alias-resolved source — a request aliased onto a whole-patch base mine feeds from the base route's port. */
function sameSource(job: PlanJob, from: PortRef, conn: string): string[] {
  const out: string[] = []
  // B88: never the connection's own route (in the base when it is planned again) or what taps it: committing the new
  // route replaces that route in place and rips its taps, so a tap of them would be left tapping nothing.
  const own: Record<string, boolean> = {}
  for (const id of tapTree(job.layout, [routeId(`route:${conn}`)])) own[id] = true
  for (const id of job.layout.routeOrder) {
    if (own[id]) continue
    // Routes of the base layout belong to earlier requests: compare the route's own source.
    const r = job.layout.routes[id]
    const src = r.tapOf === undefined ? r.from : job.layout.routes[r.tapOf]?.from
    if (src !== undefined && src.module === from.module && src.port === from.port) out.push(id)
  }
  return out
}

/**
 * B79: whether a route other than connection `conn`'s (not a crew-fed stub) already brings items to port `to`. B86: not
 * a dangling one (`routeDangles`): a side-load stub whose trunk was ripped (a growth rerouting the trunk) does not feed the
 * port, and treating it as a feed made the trunk itself a merge onto that stub (vps eecca19 2229258: the steam block's
 * coal route became a 15-step side-load that landed nowhere).
 */
export function portFedByOther(layout: LayoutState, to: PortRef, conn: string): boolean {
  for (const rid of layout.routeOrder) {
    const r = layout.routes[rid]
    if (r === undefined || r.external === true || r.to.module !== to.module || r.to.port !== to.port || routeDangles(layout, rid)) continue
    // B93 (sweep 3e1c4d7 seed 1376111): only the connection's own route (its id) is not a feed. (Route adoption, removed
    // by D76, kept routes under the replacement connection's name with an id of their own; skipping them by name routed
    // the replacement into the port they held.)
    if (rid === `route:${conn}`) continue
    // B476 (`cb60` seed 3333, 9.2 h): a merge names the port it was planned for, but its trunk may have led there only
    // through a tap that was ripped since. It counted as a feed, so the port's own belt became a merge onto it, and five
    // coal ports got nothing for hours: a merge feeds the port only if its items still arrive there.
    if (r.fluid !== undefined || (r.merge ?? r.mergeSplitter) === undefined || landsDownstream(layout, rid, to)) return true
  }
  return false
}

/** M7: a fluid connection being routed: its search (stepped under the plan's budget) and what finishing it needs. */
export interface PipeJob {
  conn: string
  search: PipeSearch
  /** Plain pipes of the same fluid's lines from this source, by tile (B120 tap). */
  trunk: Record<number, string>
  /** Tiles of other fluids (other routes, other pipe ports). */
  fluids: Record<number, boolean>
  /** B149: the line of this fluid already feeding the target port that the route ends beside (its goal), if any. */
  joins?: string
  costReq: RouteRequest
  /** Work so far (only kept while `planTrace.searches` is set). */
  work?: number
  /** B157: a `budget exhausted` search was resumed once with a larger budget. */
  retried?: boolean
  /**
   * B388: per chunk, a tile the search read as unknown ground (its cost is cached for the search's life). The search
   * steps over many ticks while the runtime scans; ground scanned under it stays blocked in its cache (`staleUnknown`).
   */
  unknownSeen?: Record<number, number>
}

/** The pump's tile and the pipe tiles immediately before and after it: its pole may not stand on the line it powers. */
function pumpLineTiles(x: number, y: number, dir: number): Record<number, boolean> {
  const out: Record<number, boolean> = {}
  out[tkey(x, y)] = true
  out[tkey(x - DX[dir], y - DY[dir])] = true
  out[tkey(x + DX[dir], y + DY[dir])] = true
  return out
}

/** The pipe search's view of the layout and terrain (rebuilt every step: callbacks never go in `storage`). */
function pipeCallbacks(job: PlanJob, terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, pj: PipeJob): PipeCallbacks {
  const f = connection(job, pj.conn).fluid!
  const routeTerrain = pipeTerrain(terrain, f)
  const reach = pumpPoleReach(facts, f.pole)
  const avoided = routeAvoidFor(job, pj.conn, {})
  // B325 (Codex review): never a pipe's own port tiles (both ends, the port and its outside tile).
  const pc = connection(job, pj.conn)
  for (const ref of present(pc.from, pc.to)) {
    const r = resolve(job, ref)
    const m = findModule(job.layout, r.module)
    const p = m !== undefined ? findPort(m, r.port) : undefined
    if (m === undefined || p === undefined) continue
    const t = portTile(m, p)
    const o = portOutside(m, p)
    delete avoided[tkey(t.x, t.y)]
    delete avoided[tkey(o.x, o.y)]
  }
  return {
    // B324 (Codex review): pipes avoid their connection's bad-build tiles too.
    cost: (x, y) => {
      if (avoided[tkey(x, y)] === true) return -1
      if (terrain.block(x, y) === UNKNOWN) {
        const ck = tkey(math.floor(x / 32), math.floor(y / 32))
        pj.unknownSeen ??= {}
        pj.unknownSeen[ck] ??= tkey(x, y)
      }
      return tileCost(job.layout, routeTerrain, policy, pj.costReq, false, x, y)
    },
    under: (x, y, axis) => underPassable(job.layout, terrain, policy, x, y, "pipe") && pipeSpanAt(job.layout, x, y, axis) === undefined,
    fluidNear: (x, y) => pj.fluids[tkey(x, y)] === true,
    pole: (x, y, dir) => pumpPoleSpot(job.layout, terrain, policy, pj.costReq, { kind: "pump", x, y, dir }, pumpLineTiles(x, y, dir), reach) !== undefined,
  }
}

/**
 * A built source's exit and its immediate neighbours can retain an OWN terrain/claim mark after an entity is gone. The
 * runtime verifies each tile can actually take a pipe before marking it free; layout collisions still apply.
 */
function pipeTerrain(terrain: TerrainView, f: NonNullable<ConnectionRequest["fluid"]>): TerrainView {
  // B439: only belts cross the modules' margin rings; without `belt` the pipe search sees them as the structures they were.
  if (f.verifiedFree === undefined && terrain.belt === undefined) return terrain
  return {
    block: (x, y) => f.verifiedFree?.[tkey(x, y)] === true ? FREE : terrain.block(x, y),
    wet: (x, y) => isWet(terrain, x, y),
    clearCost: (x, y) => terrain.clearCost?.(x, y) ?? 0,
    ore: (x, y) => terrain.ore(x, y),
  }
}

/**
 * M7b: starts routing a fluid connection (`pipe-router.ts`): the search runs under the step budget (`pipeStep`) and is
 * bounded by `PIPE_BUDGET` work units. Returns undefined (and records the failure) when the ports are missing.
 */
function newPipeJob(job: PlanJob, policy: LayoutPolicy, c: ConnectionRequest, facts: ProtoFacts): PipeJob | undefined {
  const f = c.fluid!
  const fromRef = c.from !== undefined ? resolve(job, c.from) : undefined
  const toRef = resolve(job, c.to)
  const fm = fromRef !== undefined ? findModule(job.layout, fromRef.module) : undefined
  const fp = fm !== undefined && fromRef !== undefined ? findPort(fm, fromRef.port) : undefined
  const tm = findModule(job.layout, toRef.module)
  const tp = tm !== undefined ? findPort(tm, toRef.port) : undefined
  if (fm === undefined || fp === undefined || fp.kind !== "pipe-out" || tm === undefined || tp === undefined || tp.kind !== "pipe-in") {
    fail(job, c.id, `no pipe ports ${fromRef?.module}.${fromRef?.port} → ${toRef.module}.${toRef.port}`)
    return undefined
  }
  const start = portOutside(fm, fp)
  const goal = portOutside(tm, tp)
  const id = `route:${c.id}`
  const own: Record<string, boolean> = { [portTag(fm.id, fp.id)]: true, [portTag(tm.id, tp.id)]: true }
  const costReq = { id, conn: c.id, item: f.name, from: fromRef, to: toRef, goal: { x: goal.x, y: goal.y, dir: 0 }, tier: job.tier, own } as RouteRequest
  // B120: a line of this fluid already leaves the source port (a second consumer of one pumpjack field): tap it. The
  // route starts beside any plain pipe of that line (a pipe joins every neighbouring pipe), not at the port.
  const trunk: Record<number, string> = {}
  const starts: { x: number; y: number; dir: number; bounds?: FluidBounds }[] = []
  if (fromRef !== undefined) {
    const lines = sameSource(job, fromRef, c.id).filter((rid) => job.layout.routes[rid].fluid?.name === f.name)
    for (const rid of lines) for (const k of job.layout.routes[rid].tiles) trunk[k] = rid
    // B335: every line of the fluid, joined through shared ports (another trunk into the same consumer counts too).
    const skip: Record<string, boolean> = {}
    for (const rid of tapTree(job.layout, [routeId(`route:${c.id}`)])) skip[rid] = true
    const seg = lines.length > 0 ? fluidBounds(job.layout, f.name, skip) : {}
    for (const rid of lines) {
      const route = job.layout.routes[rid]
      // M7c.8: a tap joins the trunk's segment there: it starts with that whole segment's length counted (seed 11: a
      // sulfur tap from beside the field merged 600 tiles into the first segment, which then carried nothing).
      for (let i = 0; i < route.steps.length; i++) {
        const st = route.steps[i]
        if (st.kind !== "pipe") continue
        for (let d = 0; d < 4; d++) {
          const k = tkey(st.x + DX[d], st.y + DY[d])
          const bounds = seg[rid]?.[i]
          if (trunk[k] === undefined) starts.push({ x: st.x + DX[d], y: st.y + DY[d], dir: d, bounds: bounds || undefined })
        }
      }
    }
  }
  // Other fluids: other fluid routes' tiles, every other pipe port of a module, and module pipes on its edge.
  const fluids: Record<number, boolean> = {}
  for (const rid of job.layout.routeOrder) {
    const r = job.layout.routes[rid]
    if (r.fluid === undefined || rid === id) continue
    for (const k of r.tiles) if (trunk[k] === undefined) fluids[k] = true
    // B295: and the tiles its underground ends and pumps open onto. A plain pipe there joins that line just as one on
    // its tiles does (found while tracing `acc10b` seed 44444 g109, whose water line filled with crude).
    if (r.fluid.name === f.name) continue
    for (const st of r.steps) {
      if (st.kind === "pipe") continue
      for (const face of FL.routePipeFaces(st)) {
        const k = tkey(face.x + DX[face.dir], face.y + DY[face.dir])
        if (trunk[k] === undefined) fluids[k] = true
      }
    }
  }
  for (const m of job.layout.modules) {
    for (const p of m.def.ports) {
      if ((p.kind !== "pipe-in" && p.kind !== "pipe-out") || (m.id === fm.id && p.id === fp.id) || (m.id === tm.id && p.id === tp.id)) continue
      const t = portTile(m, p)
      fluids[tkey(t.x, t.y)] = true
      // M7c.8: and, for another fluid, the tile its own pipe will take outside the port: a pipe beside it would join
      // that line (seed 11: a sulfur chain's water line ran past its crude port's outside tile, two tiles away).
      if (p.item !== f.name) {
        const o = portOutside(m, p)
        const ko = tkey(o.x, o.y)
        if (trunk[ko] === undefined) fluids[ko] = true
        // M7d.5 g198: a plain pipe joins every neighbour, so a pipe on the *side* of another fluid's outside tile seals
        // that port (a petroleum line one tile east of an oil complex's water port). Keep one tile clear around it.
        for (let d = 0; d < 4; d++) {
          const nx = o.x + DX[d]
          const ny = o.y + DY[d]
          if (nx === t.x && ny === t.y) continue
          const kn = tkey(nx, ny)
          if (trunk[kn] === undefined) fluids[kn] = true
        }
      }
    }
  }
  // B147 (seed 11 g154): and every pipe on a module's edge. A plain pipe joins every neighbour: a crude line laid along an
  // oil complex's top edge joined its water manifold, the crude flowed down the new water line, and its last pipe could
  // never be placed (Factorio refuses to mix fluids).
  // B398 (`fx8` seed 11, 11.3 h): this route's own ports' pipes too. They were exempt, and the water tap into oil complex
  // n130 ran two plain pipes beside the complex's water manifold on its way to a B362 pump arrival: the manifold joined
  // the line before the pump, so the trunk's segment took in the whole complex (x 880..1204, 325 tiles, past the 320-tile
  // extent; the game marked its pipes `pipeline_overextended`) and every water consumer on it starved for the rest of
  // the run. The search counts a port's segment at the start or the arrival only, so the route meets its own ports'
  // pipes there and nowhere else: the start's first piece and the arrival's last piece pass `pipeClear` with the port's
  // pipe as their back or next tile, and an underground end or a pump joins only along its axis.
  for (const m of job.layout.modules) {
    for (const face of FL.modulePipeRim(m.def)) fluids[tkey(m.origin.x + keyX(face.inside), m.origin.y + keyY(face.inside))] = true
  }
  // B217 (m7-b215 seed 11 g62): and every machine fluid connection that opens outside its module (a steam-engine
  // column's end). The water route of a steam block ran a plain pipe onto the top engine's steam connection: its last
  // pieces would mix water into steam, and the crew's placement check refused them for 20 rounds.
  const fromOut = portOutside(fm, fp)
  const toOut = portOutside(tm, tp)
  for (const m of job.layout.modules) {
    const { w: mw, h: mh } = m.def.footprint
    for (const e of m.def.entities) {
      const boxes = facts.entity(e.name)?.fluidBoxes
      if (boxes === undefined || e.name === "pipe" || string.find(e.name, "pipe-to-ground", 1, true)[0] !== undefined) continue
      const o = math.floor((e.dir ?? 0) / 4)
      for (const box of boxes) {
        for (const c of box.connections) {
          const q = c.positions?.[o] ?? (o === 0 ? { x: c.x, y: c.y } : o === 1 ? { x: -c.y, y: c.x } : o === 2 ? { x: -c.x, y: -c.y } : { x: c.y, y: -c.x })
          const d = (c.dir + o) % 4
          const lx = math.floor(e.x + q.x) + DX[d]
          const ly = math.floor(e.y + q.y) + DY[d]
          if (lx >= 0 && ly >= 0 && lx < mw && ly < mh) continue
          const x = m.origin.x + lx
          const y = m.origin.y + ly
          if ((x === fromOut.x && y === fromOut.y) || (x === toOut.x && y === toOut.y)) continue
          const k = tkey(x, y)
          if (trunk[k] === undefined) fluids[k] = true
        }
      }
    }
  }
  // B149 (seed 11 g198): a line of this fluid from another provider already feeds the target port and holds its outside
  // tile: the route ends beside one of its plain pipes instead (the nearest free tile to the start), and joins it there.
  let goalAt = { x: goal.x, y: goal.y, dir: math.floor(tp.dir / 4) }
  let goalBounds = FL.worldPortBounds(tm, tp)
  let joins: string | undefined
  const fed = feedingLines(job, toRef, f.name, id)
  if (fed.length > 0) {
    let best: { x: number; y: number; dir: number; bounds?: FluidBounds; room: boolean; line: string; d: number } | undefined
    // B190: prefer arrivals where a plain pipe fits on the joined segment. A full segment needs a pump arrival.
    const better = (room: boolean, dist: number): boolean => {
      if (best === undefined) return true
      if (room !== best.room) return room
      return dist < best.d
    }
    const ownTree: Record<string, boolean> = {}
    for (const rid of tapTree(job.layout, [routeId(id)])) ownTree[rid] = true
    const joined = fluidBounds(job.layout, f.name, ownTree)
    for (const rid of fed) {
      // Codex review: a line of this route's own tap tree is ripped when the route is replaced: never join it.
      if (ownTree[rid]) continue
      const route = job.layout.routes[rid]
      const tiles: Record<number, boolean> = {}
      for (const k of route.tiles) tiles[k] = true
      // B335: the joined segment (its taps and other lines into this port count), not this route alone.
      const seg = joined[rid]
      for (let i = 0; i < route.steps.length; i++) {
        const st = route.steps[i]
        if (st.kind !== "pipe") continue
        for (let d = 0; d < 4; d++) {
          const x = st.x + DX[d]
          const y = st.y + DY[d]
          const k = tkey(x, y)
          if (tiles[k] || fluids[k] || trunk[k] !== undefined || job.layout.occ[k] !== undefined || job.layout.routeOcc[k] !== undefined) continue
          // Its other neighbours must not be another fluid's (the arrival allows only the joined pipe).
          let clear = true
          for (let e = 0; e < 4 && clear; e++) if (e !== opposite(d) && fluids[tkey(x + DX[e], y + DY[e])]) clear = false
          if (!clear) continue
          const dist = math.abs(x - start.x) + math.abs(y - start.y)
          const bounds = seg[i] || undefined
          const room = FL.fluidExtent(FL.unionFluidBounds(bounds, FL.fluidTile(x, y))) <= f.extent
          if (better(room, dist)) best = { x, y, dir: opposite(d), bounds, room, line: rid, d: dist }
        }
      }
    }
    if (best !== undefined) {
      goalAt = { x: best.x, y: best.y, dir: best.dir }
      goalBounds = best.bounds
      joins = best.line
    }
  }
  const w = policy.router
  const search = newPipeSearch({
    start: { x: start.x, y: start.y, dir: math.floor(fp.dir / 4) },
    starts: starts.length > 0 ? starts : undefined,
    goal: goalAt,
    maxUnderground: f.maxUnderground,
    extent: f.extent,
    geometry: true,
    startBounds: starts.length > 0 ? undefined : FL.worldPortBounds(fm, fp),
    goalBounds,
    minCost: minTileCost(policy),
    ugCost: w.pipeUnderground ?? 2,
    pumpCost: w.pump ?? 10,
    budget: PIPE_BUDGET,
    cell: w.coarseCell,
    longRoute: w.longRoute,
    corridorCells: w.corridorCells,
  })
  return { conn: c.id, search, trunk, fluids, costReq, joins }
}

/** B149: lines of fluid `fluid` (not connection `id`'s own, not dangling) that already feed port `to`. */
function feedingLines(job: PlanJob, to: PortRef, fluid: string, id: string): string[] {
  const out: string[] = []
  for (const rid of job.layout.routeOrder) {
    const r = job.layout.routes[rid]
    if (r === undefined || rid === id || r.fluid?.name !== fluid || r.to.module !== to.module || r.to.port !== to.port) continue
    if (!routeDangles(job.layout, rid)) out.push(rid)
  }
  return out
}

function fluidBounds(layout: LayoutState, fluid: string, skip: Record<string, boolean> = {}, roots?: Record<string, string[]>, rim?: FluidSegmentRim): Record<string, (FluidBounds | false)[]> {
  const lines = layout.routeOrder.filter((id) => !skip[id] && layout.routes[id]?.fluid?.name === fluid)
  return FL.joinedFluidBounds(layout, lines, roots, rim)
}

/** The largest axis of each route piece's connected segment, including attached routes and manifolds. */
export function fluidSegments(layout: LayoutState, fluid: string, skip: Record<string, boolean> = {}, roots?: Record<string, string[]>, rim?: FluidSegmentRim): Record<string, number[]> {
  const out: Record<string, number[]> = {}
  for (const [id, bounds] of pairs(fluidBounds(layout, fluid, skip, roots, rim))) {
    out[id] = bounds.map((box) => FL.fluidExtent(box || undefined))
  }
  return out
}

/**
 * B248: the taps of `rids`' fluid lines (every route tapping, directly or not, the same trunk) that lie in a segment
 * longer than the pipeline extent. Built so, the segment carries nothing; rerouted, each gets a pump.
 */
export function overlongTaps(layout: LayoutState, rids: string[]): RouteId[] {
  const out: RouteId[] = []
  const fluids: Record<string, boolean> = {}
  for (const id of rids) {
    const name = layout.routes[id]?.fluid?.name
    if (name !== undefined) fluids[name] = true
  }
  for (const [fluid] of pairs(fluids)) {
    // B335: every line of the fluid, joined through taps, adjacent pipes and shared ports (B248 joined only the taps of
    // one trunk; two trunks into one consumer were never counted together).
    // Codex review (B248): a line too long on its own is not the others' fault: rerouting them would not help, and the
    // repair would pick them again. Those lines are left out, and a line is picked only if its segment is still too long
    // without them.
    const tooLong: Record<string, boolean> = {}
    for (const id of layout.routeOrder) {
      const r = layout.routes[id]
      if (r?.fluid?.name !== fluid) continue
      const alone = FL.joinedFluidBounds(layout, [id])[id]
      if (alone.some((box) => FL.fluidExtent(box || undefined) > (r.fluid!.extent ?? FL.DEFAULT_PIPELINE_EXTENT))) tooLong[id] = true
    }
    const roots: Record<string, string[]> = {}
    const seg = fluidSegments(layout, fluid, tooLong, roots)
    const feeds: Record<string, number> = {}
    for (const id of layout.routeOrder) {
      const q = layout.routes[id]
      if (q?.fluid?.name === fluid) feeds[`${q.to.module}|${q.to.port}`] = (feeds[`${q.to.module}|${q.to.port}`] ?? 0) + 1
    }
    // Codex review: only segments the edge's own routes are in (the caller checked those pieces stand).
    const mine: Record<string, boolean> = {}
    for (const id of rids) {
      const ext = layout.routes[id]?.fluid?.extent ?? FL.DEFAULT_PIPELINE_EXTENT
      if (seg[id] !== undefined) for (let i = 0; i < seg[id].length; i++) if (seg[id][i] > ext) mine[roots[id][i]] = true
    }
    for (const id of layout.routeOrder) {
      const r = layout.routes[id]
      if (r?.fluid?.name !== fluid || seg[id] === undefined) continue
      const extent = r.fluid.extent ?? FL.DEFAULT_PIPELINE_EXTENT
      let hit = false
      for (let i = 0; i < seg[id].length; i++) if (seg[id][i] > extent && mine[roots[id][i]] === true) hit = true
      if (!hit) continue
      if (r.tapOf !== undefined || (feeds[`${r.to.module}|${r.to.port}`] ?? 0) > 1) out.push(id as RouteId)
    }
  }
  return out
}

/**
 * B248/B398: `overlongTaps` with the largest extent among their segments (0 when there are none). The B248 repair picks
 * the taps with it, and checks its own reroute with it: taps left in a segment past the extent mean the reroute fixes
 * nothing.
 */
export function overlongSegment(layout: LayoutState, rids: string[]): { taps: RouteId[]; extent: number } {
  const taps = overlongTaps(layout, rids)
  let extent = 0
  const seen: Record<string, Record<string, number[]>> = {}
  for (const id of taps) {
    const fluid = layout.routes[id].fluid!.name
    seen[fluid] ??= fluidSegments(layout, fluid)
    for (const v of seen[fluid][id] ?? []) extent = math.max(extent, v)
  }
  return { taps, extent }
}

function pipeStep(job: PlanJob, terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, budget: number): number {
  const pj = job.pipe!
  const s = pj.search
  const used = stepPipeSearch(s, pipeCallbacks(job, terrain, facts, policy, pj), budget)
  job.stats.routeWork += used
  job.stats.expansions += used
  if (planTrace.searches !== undefined) {
    pj.work = (pj.work ?? 0) + used
    if (s.status !== "running") planTrace.searches(`pipe ${pj.conn} ${s.status} work=${math.floor(pj.work)}`)
  }
  if (s.status === "running") return used
  const c = connection(job, pj.conn)
  const f = c.fluid!
  if (s.status === "failed") {
    // B388 (`fx6` seed 222, g118 x4, fail-fast): the search steps over many ticks; ground it read as unknown (cached as
    // blocked) was scanned meanwhile by another plan's B383 round. Judged on today's terrain, its failure meant nothing:
    // no unknown chunk was left beside it (B383 asked for nothing), and the start-side proof below read its stale nodes
    // as enclosed. Search again, fresh, before any proof (bounded by PIPE_GROUND_ROUNDS with B383's rounds).
    const stale = staleUnknown(pj, terrain)
    if (stale > 0 && (job.groundRounds ?? 0) < PIPE_GROUND_ROUNDS) {
      job.groundRounds = (job.groundRounds ?? 0) + 1
      if (pj.retried === true) s.p.budget /= PIPE_BUDGET_RETRY
      pj.search = newPipeSearch(s.p)
      pj.retried = undefined
      pj.unknownSeen = undefined
      if (planTrace.searches !== undefined) planTrace.searches(`pipe ${pj.conn}: ${stale} chunks it read as unknown were scanned meanwhile; searching again (round ${job.groundRounds})`)
      return used
    }
    const cb = pipeCallbacks(job, terrain, facts, policy, pj)
    // B156: prove the seal first. It is bounded (`sealCheck` states) and decisive: a sealed port is not helped by a
    // bigger search budget, and the proof is what re-placement/relocation consumes.
    if (s.sealed === undefined && (policy.router.sealCheck ?? 0) > 0) {
      const seal = provePipeSeal(s, cb, s.p.starts ?? [s.p.start], policy.router.sealCheck!)
      if (seal.proof !== undefined) {
        s.sealed = seal.proof
        if (planTrace.searches !== undefined) planTrace.searches(`pipe ${pj.conn}: seal ${seal.proof.side} ${seal.proof.tiles} tiles (${seal.visited} states)`)
      } else if (planTrace.searches !== undefined) {
        planTrace.searches(`pipe ${pj.conn}: seal flood ${seal.inconclusive ? "hit its cap" : "reached the start side"} (${seal.visited} states)`)
      }
      // B188: the goal side is open, but the search itself explored everything the start can reach.
      if (s.sealed === undefined) {
        const enclosed = proveStartEnclosed(s, (x, y) => terrain.block(x, y) === UNKNOWN)
        if (enclosed !== undefined && !enclosed.edge) s.sealed = enclosed
        if (enclosed !== undefined && planTrace.searches !== undefined) planTrace.searches(`pipe ${pj.conn}: start side ${enclosed.edge ? "reached unknown ground" : "enclosed"} (${enclosed.tiles} tiles)`)
      }
    }
    // B383: a search that reached unknown ground asks for it to be scanned and starts over (fresh tile costs) once it
    // is, instead of failing on ground nobody looked at. Bounded by PIPE_GROUND_ROUNDS per plan.
    // Review: a goal-side seal proof counts unknown ground as blocked, so it is no proof while the search reached unknown
    // ground; a start-side one is (the search itself flooded that side).
    if (job.scanGround === true && (s.sealed === undefined || s.sealed.edge === true || s.sealed.side === "goal") && (job.groundRounds ?? 0) < PIPE_GROUND_ROUNDS) {
      const chunks = unknownFrontier(s, (x, y) => terrain.block(x, y) === UNKNOWN, PIPE_GROUND_CHUNKS)
      if (chunks.length > 0) {
        job.groundRounds = (job.groundRounds ?? 0) + 1
        job.wantGround = chunks
        if (pj.retried === true) s.p.budget /= PIPE_BUDGET_RETRY
        pj.search = newPipeSearch(s.p)
        pj.retried = undefined
        pj.unknownSeen = undefined
        if (planTrace.searches !== undefined) planTrace.searches(`pipe ${pj.conn}: reached unknown ground; scanning ${chunks.length} chunks, then searching again (round ${job.groundRounds})`)
        return used
      }
    }
    // B157 phase 2: only a reachable-but-expensive goal gets the one budget retry; a sealed one goes to the remedies.
    if (s.sealed === undefined && s.reason === "budget exhausted" && pj.retried !== true) {
      pj.retried = true
      s.p.budget *= PIPE_BUDGET_RETRY
      s.status = "running"
      s.reason = undefined
      if (planTrace.searches !== undefined) planTrace.searches(`pipe ${pj.conn}: budget exhausted, retrying at ${s.p.budget}`)
      return used
    }
  }
  job.pipe = undefined
  if (s.status === "failed") {
    const cb = pipeCallbacks(job, terrain, facts, policy, pj)
    const failure = pipeEvidence(job, pj.conn, s)
    if (failure.sealed !== undefined && !failure.sealed.edge && tryReplace(job, c, facts, policy, failure.sealed)) return used
    if (s.corridorBox !== undefined) job.searchedBox = job.searchedBox === undefined ? s.corridorBox : FL.unionRect(job.searchedBox, s.corridorBox)
    const st = s.p.start
    const routeTerrain = pipeTerrain(terrain, f)
    const k = tkey(st.x, st.y)
    const g = s.p.goal
    fail(job, c.id, planFailure(failure.sealed !== undefined && failure.sealed.side === "start" && failure.sealed.edge !== true ? "start-sealed" : "other", `no pipe path (${failure.reason}, ${failure.work} expansions; start ${st.x},${st.y} raw block ${terrain.block(st.x, st.y)} routed block ${routeTerrain.block(st.x, st.y)} cost ${tileCost(job.layout, routeTerrain, policy, pj.costReq, false, st.x, st.y)} occ ${job.layout.occ[k] ?? "-"} reserve ${job.layout.reserved[k] ?? "-"} route ${job.layout.routeOcc[k] ?? "-"}, goal ${g.x},${g.y}, taps ${s.p.starts?.length ?? 0}${failure.sealed !== undefined ? `, sealed ${failure.sealed.side} ${failure.sealed.tiles} tiles` : ""}; ${pipeFailureNotes(s, cb)})`, undefined, undefined, "no-pipe-path"))
    return used
  }
  const r = s.result!
  const id = pj.costReq.id
  const first = r.steps[0]
  let tapOf: string | undefined
  if (s.p.starts !== undefined && first !== undefined) for (let d = 0; d < 4 && tapOf === undefined; d++) tapOf = pj.trunk[tkey(first.x + DX[d], first.y + DY[d])]
  const route = pipeRoute(id, c, f, r.steps, r.cost)
  if (tapOf !== undefined) route.tapOf = routeId(tapOf)
  if (pj.joins !== undefined) route.joins = routeId(pj.joins)
  commitRoute(job.layout, route)
  // Each pump needs power: a pole on a free tile beside it, as a pole line the pole step joins to the network.
  const poles: PoleId[] = []
  const line = pumpPoleLine(id)
  const routeTiles: Record<number, boolean> = {}
  for (const st of r.steps) routeTiles[tkey(st.x, st.y)] = true
  for (let i = 0; i < r.steps.length; i++) {
    const st = r.steps[i]
    if (st.kind !== "pump") continue
    const spot = pumpPoleSpot(job.layout, terrain, policy, pj.costReq, st, routeTiles, pumpPoleReach(facts, f.pole))
    if (spot === undefined) {
      fail(job, c.id, `no room for a pole beside the pump at ${st.x},${st.y}`)
      return used
    }
    const pid = poleId(`${line}:${i}`)
    job.layout.poles = [...(job.layout.poles ?? []), { id: pid, name: f.pole ?? "small-electric-pole", x: spot.x, y: spot.y, line }]
    CL.claimPoleTile(job.layout, tkey(spot.x, spot.y), line)
    poles.push(pid)
  }
  if (poles.length > 0) job.layout.poleLines = [...(job.layout.poleLines ?? []), { id: line, to: moduleId(id), from: "pump", poles }]
  return used
}

/** Whether (x, y) can hold a pump's pole: free, not on the route, and buildable. */
function poleSpotFree(
  layout: LayoutState,
  terrain: TerrainView,
  policy: LayoutPolicy,
  req: RouteRequest,
  x: number,
  y: number,
  forbid: Record<number, boolean> | undefined,
): boolean {
  const k = tkey(x, y)
  if (forbid !== undefined && forbid[k] === true) return false
  if (layout.occ[k] !== undefined || layout.routeOcc[k] !== undefined) return false
  // B439: only belts may stand on a margin ring, so the pole's check asks `block` alone.
  const solid: TerrainView = { block: (tx, ty) => terrain.block(tx, ty), ore: (tx, ty) => terrain.ore(tx, ty), clearCost: (tx, ty) => terrain.clearCost?.(tx, ty) ?? 0 }
  return tileCost(layout, solid, policy, req, false, x, y) >= 0
}

/**
 * B208: how many tiles from a pump its pole may stand: the pole's supply area (2 for a small pole, 3 for a medium one).
 * It was 2 for every pole; with medium poles (B205) a pump in a one-tile corridor between two modules, free tiles 3 away,
 * failed its plan 3 times (`b204b-44444` g238).
 */
export function pumpPoleReach(facts: ProtoFacts, pole: string | undefined): number {
  return math.max(1, math.floor(facts.entity(pole ?? "small-electric-pole")?.supplyDistance ?? 2.5))
}

/** A free tile beside a pump for its pole, within the pole's supply area (`reach` tiles). */
export function pumpPoleSpot(
  layout: LayoutState,
  terrain: TerrainView,
  policy: LayoutPolicy,
  req: RouteRequest,
  st: PipeStep,
  forbid?: Record<number, boolean>,
  reach = 2,
): Vec | undefined {
  // The router asks this for every pump candidate, and the old pattern's two sides plus the two diagonal-ahead tiles
  // are free in almost every case: check them first so the common path never pays for the full square. A small
  // electric pole's 5×5 supply area covers a pump two tiles off (including diagonally), so a crowded pump falls back to
  // the full square (B159: oil complex, "no room for a pole beside the pump at 412,35" with free tiles two away).
  const side = [(st.dir + 1) % 4, (st.dir + 3) % 4]
  for (let along = 0; along < 2; along++) {
    for (const d of side) {
      const x = st.x + DX[st.dir] * along + DX[d]
      const y = st.y + DY[st.dir] * along + DY[d]
      if (poleSpotFree(layout, terrain, policy, req, x, y, forbid)) return { x, y }
    }
  }
  let best: Vec | undefined
  let bestD = 99
  for (let dx = -reach; dx <= reach; dx++) {
    for (let dy = -reach; dy <= reach; dy++) {
      if (dx === 0 && dy === 0) continue
      const x = st.x + dx
      const y = st.y + dy
      if (!poleSpotFree(layout, terrain, policy, req, x, y, forbid)) continue
      const d = math.abs(dx) + math.abs(dy)
      if (d < bestD) {
        bestD = d
        best = { x, y }
      }
    }
  }
  return best
}

/** Expansions one fluid route may take (agent guess; a 600-tile line needs a few thousand). */
const PIPE_BUDGET = 200000
/** B388: how many chunks the pipe search read as unknown are known ground now. */
function staleUnknown(pj: PipeJob, terrain: TerrainView): number {
  let n = 0
  for (const [, k] of pairs(pj.unknownSeen ?? {})) if (terrain.block(keyX(k), keyY(k)) !== UNKNOWN) n++
  return n
}

/** B157: multiplier for the one resumed search after `budget exhausted` (a 2× budget; one retry only). */
const PIPE_BUDGET_RETRY = 2
/** B383: rounds of scanning unknown ground a failed pipe search reached, per plan, and chunks per round (agent values). */
const PIPE_GROUND_ROUNDS = 6
const PIPE_GROUND_CHUNKS = 128

/** The fluid route whose pipe-to-ground span on `axis` covers (x, y), if any. */
function pipeSpanAt(layout: LayoutState, x: number, y: number, axis: number): string | undefined {
  const c = axis === 1 ? x : y
  for (const sp of layout.spans[pipeLine(x, y, axis)] ?? []) if (sp.a <= c && c <= sp.b) return sp.route
  return undefined
}

function pipeRoute(id: string, c: ConnectionRequest, f: NonNullable<ConnectionRequest["fluid"]>, steps: PipeStep[], cost: number): Route {
  const out: RouteStep[] = []
  const tiles: number[] = []
  const spans: Route["spans"] = []
  let ugs = 0
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]
    const kind = s.kind === "ug-in" ? "pipe-ug-in" : s.kind === "ug-out" ? "pipe-ug-out" : s.kind
    out.push({ kind, x: s.x, y: s.y, dir: s.dir })
    tiles.push(tkey(s.x, s.y))
    if (s.kind === "pump") tiles.push(tkey(s.x + DX[s.dir], s.y + DY[s.dir]))
    if (s.kind === "ug-in") {
      const e = steps[i + 1]
      const axis = s.dir % 2
      spans.push({ line: pipeLine(s.x, s.y, axis), span: { a: axis === 1 ? math.min(s.x, e.x) : math.min(s.y, e.y), b: axis === 1 ? math.max(s.x, e.x) : math.max(s.y, e.y), route: id } })
      ugs++
    }
  }
  return {
    id: routeId(id),
    conn: c.id,
    item: f.name,
    from: c.from,
    to: c.to,
    steps: out,
    tiles,
    spans,
    belt: "",
    underground: "",
    splitter: "",
    length: steps.length,
    undergrounds: ugs,
    cost,
    ripped: 0,
    fluid: { name: f.name, pipe: f.pipe, underground: f.underground, pump: f.pump, maxUnderground: f.maxUnderground, extent: f.extent, pole: f.pole },
  }
}

/** Base routes other goals are still building (`PlanRequest.busyRoutes`): no tunnel, tap or merge splitter changes them. */
function busyRoutes(job: PlanJob): Record<string, boolean> {
  const busy: Record<string, boolean> = {}
  for (const id of job.request.busyRoutes ?? []) busy[id] = true
  return busy
}

/** Tunnel crossings for this job's searches (`tunnel.ts`): the policy's cost, and the base routes others still build. */
function tunnelOption(job: PlanJob, policy: LayoutPolicy, maxUnderground: number): RouteRequest["tunnel"] {
  const cost = policy.router.tunnel ?? 0
  // Span 2: the crossed run needs undergrounds of at least that reach (none before their technology).
  if (cost <= 0 || maxUnderground < 2) return undefined
  return { cost, busy: busyRoutes(job) }
}

/**
 * Records a failure of `key` (a connection, `module:<id>` or `power:<owner>`): its text and, D69, its kind. Returns the
 * text. B394: a built route a move pass ripped that cannot be routed again fails the connection that moved it (the
 * strategy knows only the goal's own connections, and that one's port is what stays walled).
 */
function fail(job: PlanJob, key: string, failure: PlanFailure | string): string {
  let f = typeof failure === "string" ? planFailure("other", failure) : failure
  // A closed start says something of the provider only when this connection itself failed on it for good: not for the
  // connection that moved its route, nor when candidates on unbuilt routes were left out.
  const cause = f.cause === "no-start" ? undefined : f.cause
  const mover = job.movedFor?.[key]
  if (mover !== undefined) {
    if (MV.undoMove(job, key, mover)) return `${f.reason} (the move is undone)`
    f = planFailure(f.kind, `the built route ${key} it moved could not be routed again (${f.reason})`, undefined, undefined, cause)
    key = mover
  }
  if (job.busyFiltered?.[key] === true && f.kind !== "busy") f = planFailure("busy", `${f.reason} (with candidates on a route another goal is still building left out)`, undefined, undefined, cause)
  job.failures[key] = f.reason
  ;(job.failed ??= {})[key] = f
  return f.reason
}


/**
 * B324: the connection's avoided tiles plus its `routeAvoid` rectangles (a copy when there are any). Codex review: never
 * its port's own goal tile (`keep`), which no other route can replace.
 */
function routeAvoidFor(job: PlanJob, conn: string, avoid: Record<number, boolean>, keep?: Vec): Record<number, boolean> {
  const rects = job.request.routeAvoid?.[conn]
  if (rects === undefined || rects.length === 0) return avoid
  const out: Record<number, boolean> = {}
  for (const [k, v] of pairs(avoid)) out[k as number] = v as boolean
  for (const r of rects) for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++) out[tkey(x, y)] = true
  if (keep !== undefined) delete out[tkey(keep.x, keep.y)]
  return out
}

/** P101: raises the installed line of `conn` alone to `tier`; what it joins keeps its own (`splitterName` joins the two). */
function promoteLine(job: PlanJob, c: ConnectionRequest, conn: string, tier: BeltTier): BeltTier | PlanFailure {
  const slow = (belt: string): boolean => (tierByBelt(job.tiers!, belt)?.laneCapacity ?? 0) < tier.laneCapacity
  const busy = busyRoutes(job)
  const lines: Route[] = []
  for (const id of job.layout.routeOrder) {
    const r = job.layout.routes[id]
    if (r.conn !== conn || r.fluid !== undefined || !slow(r.belt)) continue
    if (busy[id]) return planFailure("busy", `the belt line of ${c.id} is still building`)
    lines.push(r)
  }
  for (const r of lines) raiseLine(r, tier, slow)
  if (lines.length > 0) bumpLayout(job.layout)
  return tier
}

/** Every belt connected by a tap or join must use the same tier where a splitter replaces a trunk tile. */
function promoteConnectedBelts(job: PlanJob, c: ConnectionRequest, policy: LayoutPolicy, carrier: string = c.id): BeltTier | PlanFailure {
  const tiers = job.tiers
  if (tiers === undefined) return job.tier
  let tier = tierByBelt(tiers, c.belt ?? job.tier.belt) ?? job.tier
  if (policy.overflow.perLine === true) return promoteLine(job, c, carrier, tier)
  const outgoing: Record<string, Route[]> = {}
  const incoming: Record<string, Route[]> = {}
  const children: Record<string, Route[]> = {}
  const key = (ref: PortRef): string => `${ref.module}.${ref.port}`
  for (const id of job.layout.routeOrder) {
    const r = job.layout.routes[id]
    if (r.fluid !== undefined) continue
    if (r.from !== undefined) (outgoing[key(r.from)] ??= []).push(r)
    ;(incoming[key(r.to)] ??= []).push(r)
    for (const parent of present(r.tapOf, r.joins)) (children[parent] ??= []).push(r)
  }
  const component = [...(incoming[key(resolve(job, c.to))] ?? [])]
  if (c.from !== undefined) component.push(...(outgoing[key(resolve(job, c.from))] ?? []))
  const visited: Record<string, boolean> = {}
  const ports: Record<string, boolean> = {}
  const routes: Route[] = []
  for (let i = 0; i < component.length; i++) {
    const r = component[i]
    if (visited[r.id]) continue
    visited[r.id] = true
    routes.push(r)
    const speed = tierByBelt(tiers, r.belt)
    if (speed === undefined) return planFailure("belt-tier", `installed ${r.belt} is unavailable for connection ${c.id}`)
    if (speed.laneCapacity > tier.laneCapacity) tier = speed
    const to = key(r.to)
    if (!ports[`in:${to}`]) {
      ports[`in:${to}`] = true
      component.push(...incoming[to])
    }
    if (r.from !== undefined) {
      const from = key(r.from)
      if (!ports[`out:${from}`]) {
        ports[`out:${from}`] = true
        component.push(...outgoing[from])
      }
    }
    for (const parent of present(r.tapOf, r.joins)) {
      const route = job.layout.routes[parent]
      if (route !== undefined && route.fluid === undefined) component.push(route)
    }
    component.push(...(children[r.id] ?? []))
  }
  const changes = routes.filter((r) => r.belt !== tier.belt)
  const busy = busyRoutes(job)
  if (changes.some((r) => busy[r.id])) return planFailure("busy", `the belt network for ${c.id} is still building`)
  const slow = (belt: string): boolean => (tierByBelt(tiers, belt)?.laneCapacity ?? 0) < tier.laneCapacity
  for (const r of changes) raiseLine(r, tier, slow)
  if (changes.length > 0) bumpLayout(job.layout)
  return tier
}

function routeRequest(job: PlanJob, c: ConnectionRequest, policy: LayoutPolicy, avoid: Record<number, boolean>, winScale?: number, noSplit?: Record<number, boolean>, holdTap?: boolean): RouteRequest | PlanFailure {
  const to = resolve(job, c.to)
  const tm = findModule(job.layout, to.module)
  const tp = tm ? findPort(tm, to.port) : undefined
  if (!tm || !tp || tp.kind !== "belt-in") return planFailure("other", `no belt-in port ${to.module}.${to.port}`)
  const goalTile = portTile(tm, tp)
  const own: Record<string, boolean> = { [portTag(tm.id, tp.id)]: true, [laneTag(portTag(tm.id, tp.id))]: true }
  const tier = promoteConnectedBelts(job, c, policy)
  if (isPlanFailure(tier)) return tier
  const req: RouteRequest = {
    id: `route:${c.id}`,
    conn: c.id,
    item: tp.item ?? "",
    to,
    goal: { x: goalTile.x, y: goalTile.y, dir: dirIndex(tp.dir), side: tp.side },
    tier,
    own,
    avoid: routeAvoidFor(job, c.id, avoid, goalTile),
    windowMargin: winScale,
    tunnel: tunnelOption(job, policy, tier.maxUnderground),
  }
  // B394: a moved built route never rips the route that moved it.
  const mover = job.movedFor?.[c.id]
  if (mover !== undefined) req.keep = { [`route:${mover}`]: true }
  if (c.from !== undefined) {
    const from = resolve(job, c.from)
    const fm = findModule(job.layout, from.module)
    const fp = fm ? findPort(fm, from.port) : undefined
    if (!fm || !fp || fp.kind !== "belt-out") return planFailure("other", `no belt-out port ${from.module}.${from.port}`)
    if (fp.item !== undefined && tp.item !== undefined && fp.item !== tp.item) return planFailure("other", `item mismatch ${fp.item} → ${tp.item}`)
    req.from = from
    own[portTag(fm.id, fp.id)] = true
    own[laneTag(portTag(fm.id, fp.id))] = true
    const all = sameSource(job, from, c.id)
    // B314 (resume3333, g110 at 9 h): a route another goal is still building may not be tapped. Its ghosts stand for
    // its belts; a tap's splitter on one of them clashed with that goal's belt spec, its build was rejected before
    // stamping and it gave up its location (74 built entities). Tunnels already respect `busyRoutes`.
    const busy = busyRoutes(job)
    const compatible = all
    const taps = compatible.filter((id) => busy[id] !== true)
    if (taps.length === 0 && compatible.length > 0) return planFailure("busy", `port ${from.module}.${from.port} feeds a route another goal is still building`)
    if (taps.length > 0) {
      // B284 (`acc8` seed 44444, 8 plans in a row): the factory's B84 check reads the connection's own source, but here
      // it resolves through the plan's aliases (a new mine folded into a built one) to a port that already feeds a route.
      // With splitters researched, tap it like a splitter-tap plan would.
      if (policy.topology !== "splitter-tap" && job.request.splitters !== true) return planFailure("other", `port ${from.module}.${from.port} already feeds a route (point-to-point topology; use splitter-tap)`)
      // B323: only now does leaving the busy taps out shape the route (Codex: a point-to-point failure is not busy).
      if (taps.length < compatible.length) (job.busyFiltered ??= {})[c.id] = true
      req.taps = taps
      req.noSplit = noSplit
      req.holdTap = holdTap
    } else {
      const o = portOutside(fm, fp)
      req.start = { x: o.x, y: o.y, dir: dirIndex(fp.dir) }
    }
  }
  // B79: a port tile takes one belt. A plain connection into a port another route already ends at can never route
  // there (every plan "no path": vps-b78-r2034469, a parallel smelter given whole consumers its short sibling still
  // feeds); it joins that route like a provider-group merge (B60).
  if (c.merge === true || portFedByOther(job.layout, to, c.id)) {
    const share = policy.router.sideLoadLaneShare
    // B314: a merge splitter replaces a trunk tile: never on a route another goal is still building.
    const busy = busyRoutes(job)
    const every = mergeGoals(job.layout, to, c.from, share !== undefined ? { capacity: req.tier.laneCapacity, share } : undefined,
      siblingScore(job, c))
    const goals = every.filter((g) => g.x2 === undefined || busy[job.layout.routeOcc[tkey(g.x, g.y)] ?? ""] !== true)
    // B316: every merge target lies on a route another goal is still building: wait for it, not "no merge target".
    if (goals.length === 0 && every.length > 0) return planFailure("busy", `every merge target for ${to.module}.${to.port} is on a route another goal is still building`)
    if (goals.length < every.length) (job.busyFiltered ??= {})[c.id] = true
    if (goals.length > 0) {
      req.mergeGoals = goals
      applyMergeGoal(req, goals[0])
    } else if (portFedByOther(job.layout, to, c.id)) return planFailure("no-merge-target", `no merge target for ${to.module}.${to.port}`)
    // B89 (vps-b88b-r1264816-m60): a merge whose trunk is gone (ripped, or never landing) has nothing to join; the port
    // is free, so it routes there itself (the B88 in-place reroute of power's coal trunk failed "no merge target").
  }
  return req
}

/**
 * Points the request at merge goal `g`: a side-load ends on the trunk belt from the requested side, a splitter merge
 * ends on the tile beside the trunk, parallel to it, and appends the splitter.
 */
function applyMergeGoal(req: RouteRequest, g: MergeGoal): void {
  if (g.x2 !== undefined && g.y2 !== undefined) {
    req.merge = false
    req.mergeSplitter = { x: g.x, y: g.y, dir: g.dir, x2: g.x2, y2: g.y2 }
    req.goal = { x: g.x2, y: g.y2, dir: g.dir }
    return
  }
  req.merge = true
  req.mergeSplitter = undefined
  req.goal = { x: g.x, y: g.y, dir: g.dir, side: g.side ?? "left" }
}

/** An external input: a one-tile belt stub on the port's outside tile, fed from outside the layout. */
function externalStub(job: PlanJob, terrain: TerrainView, policy: LayoutPolicy, c: ConnectionRequest, req: RouteRequest): Route | string {
  const tm = findModule(job.layout, req.to.module)!
  const tp = findPort(tm, req.to.port)!
  const o = portOutside(tm, tp)
  if (tileCost(job.layout, terrain, policy, req, false, o.x, o.y) < 0) return `external input ${req.to.module}.${req.to.port}: outside tile blocked`
  const dir = dirIndex(tp.dir)
  return {
    id: routeId(req.id),
    conn: c.id,
    item: req.item,
    to: req.to,
    steps: [{ kind: "belt", x: o.x, y: o.y, dir }],
    startDir: dir,
    tiles: [tkey(o.x, o.y)],
    spans: [],
    belt: req.tier.belt,
    underground: req.tier.underground,
    splitter: req.tier.splitter,
    length: 1,
    undergrounds: 0,
    cost: 1,
    external: true,
    ripped: 0,
  }
}

/** D90 / P67: the policy a placement uses on this plan's base (organic once the base has grown; `organicPolicy`). */
export function organicFor(job: Pick<PlanJob, "layout" | "request">, policy: LayoutPolicy): LayoutPolicy {
  if (job.request.pinnedCenter === true) return policy
  const built: OrganicModule[] = []
  for (const m of job.layout.modules) if (m.fixed === true) built.push({ rect: m.rect, mining: isMining(m.canonical) })
  return organicPolicy(policy, built, job.request.center)
}

/** Steps a module's placement search (none once it is done: its whole-patch plan may still be preparing). */
function searchPlacement(job: PlanJob, s: PlacementSearch, terrain: TerrainView, policy: LayoutPolicy, budget: number): number {
  if (s.phase === "done") return 0
  const c0 = s.candidates ?? 0
  const p = organicFor(job, policy)
  // P83 (B446): a module whose partner must stand beside it searches around the partner's port. Each went to the growth
  // front on the side of its other connections instead, a median 271 tiles apart, and the belt between filled up.
  let near: Vec | undefined
  if (s.organicFront !== true && s.req.def.site === undefined) {
    for (const c of connectionsOf(job.request, s.req.id)) if (c.beside === true) near ??= s.req.targets[c.from?.module === s.req.id ? c.from.port : c.to.port]
  }
  // D90: on an organic base a module without a site searches around the growth front, on the side of its connections;
  // the region grows to hold that search (the router has no region; unknown terrain is hard).
  if ((p.organic !== undefined || near !== undefined) && s.organicFront !== true && s.req.def.site === undefined) {
    s.organicFront = true
    const fp = s.req.def.footprint
    const ts: Vec[] = []
    for (const [, t] of pairs(s.req.targets)) ts.push(t as Vec)
    const f = near !== undefined || p.organic === undefined ? { x: near!.x, y: near!.y } : organicFront(s.req.center, p.organic.envelope + (p.placement.crowdRing ?? 0) + math.ceil(math.max(fp.w, fp.h) / 2), ts)
    s.req.center = f
    s.target = f
    const half = ORGANIC_REGION_PAD
    const r = s.req.region
    const x1 = math.min(r.x, f.x - half)
    const y1 = math.min(r.y, f.y - half)
    s.req.region = { x: x1, y: y1, w: math.max(r.x + r.w, f.x + half) - x1, h: math.max(r.y + r.h, f.y + half) - y1 }
  }
  const used = stepPlacement(s, job.layout, terrain, p, budget)
  keepDeadPatches(job, s)
  job.stats.placeWork += used
  job.stats.candidates = (job.stats.candidates ?? 0) + (s.candidates ?? 0) - c0
  return used
}

/**
 * M7: a placed mine's whole-patch plan (`stepWholePatch`), prepared under the step's budget before the module is
 * committed (`job.wholePatch` is cleared once it is ready). Work counts as placement work.
 */
function wholePatchStep(job: PlanJob, s: PlacementSearch, terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, budget: number): number {
  const p = (job.wholePatch ??= newWholePatchPrep())
  let used = 0
  if (budget > 0 || p.stage === "done") {
    used = stepWholePatch(p, s.result!, { terrain, facts, region: s.req.region, policy, state: job.layout, splitters: job.request.splitters === true }, budget)
    job.stats.placeWork += used
  }
  if (p.stage === "done") job.wholePatch = undefined
  return used
}

function replaceStep(job: PlanJob, terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, budget: number): number {
  const id = moduleId(job.replaceQueue[0])
  if (job.placement === undefined) {
    const mreq = moduleRequest(job, id)
    job.placement = newPlacement({ id, def: mreq.def, targets: targetsFor(job, id), center: job.request.center, region: job.request.region, avoid: [...(job.avoid[id] ?? []), ...(job.request.avoid ?? [])], softExempt: partnersOf(job, id), dead: job.request.deadPatches, fallbacks: mreq.fallbacks })
  }
  const s = job.placement
  let used = searchPlacement(job, s, terrain, policy, budget)
  if (s.phase === "done") {
    used += wholePatchStep(job, s, terrain, facts, policy, budget - used)
    if (job.wholePatch !== undefined) return used
  }
  if (s.phase === "done" || s.phase === "failed") {
    if (s.phase === "done") {
      commitPlacement(job.layout, s.result!, facts, policy)
      notePlacedPatch(job, id, s)
    } else {
      placementEvidence(job, id, s)
      fail(job, `module:${id}`, { kind: s.failure?.kind ?? "other", reason: `re-placement: ${s.reason ?? "failed"}`, what: s.failure?.what })
      if (planTrace.sink !== undefined) traceEvent(`module ${id}: re-placement failed: ${s.reason ?? "failed"}`)
    }
    job.placement = undefined
    job.replaceQueue.shift()
    if (job.replaceQueue.length === 0) job.phase = "route"
  }
  return used
}

/**
 * B28: the ground a re-placed module must leave. The old footprint alone is not enough: a candidate just beside it can
 * sit in the same pocket, so the failed feed repeats. Pad by the route margin, which is the distance at which a
 * detour would have been found if one existed.
 */
export function replacementAvoid(rect: Rect, margin: number): Rect {
  return { x: rect.x - margin, y: rect.y - margin, w: rect.w + 2 * margin, h: rect.h + 2 * margin }
}

/**
 * B158: removes every plan route touching module `mid`, keeping `rerootTap`'s trunk prefix where it can, and takes the
 * **merge joins** on that route's belt with it (the B91 rule growth uses). A merge join is not a tap: re-rooting/routing
 * only the touching route left it pointing at a tile the re-rooted tap now owned, and the completed layout failed
 * `checkLayoutIndexes`. Routes the plan does not own (base/fixed, or a connection not in its request) are left alone.
 * Returns the removed route ids; their connections must be routed again after the module moves.
 */
export function ripForReplace(layout: LayoutState, mid: string, requested: Record<string, boolean>): RouteId[] {
  const handled: Record<RouteId, boolean> = {}
  const removed: RouteId[] = []
  const take = (id: RouteId): void => {
    if (handled[id] === true) return
    handled[id] = true
    removed.push(id)
  }
  for (const rid of [...layout.routeOrder]) {
    if (handled[rid] === true) continue
    const r = layout.routes[rid]
    if (r === undefined || r.fixed === true || requested[r.conn] !== true || (r.to.module !== mid && r.from?.module !== mid)) continue
    let root: RouteId = rid
    while (layout.routes[root]?.tapOf !== undefined) root = layout.routes[root]!.tapOf!
    // Snapshot the routes that hang off the group before `rerootTap` moves the trunk's prefix (and its tiles) onto the
    // tap: a provider-group merge stands on one of the trunk's belts, and a fluid `joins` line ends beside one of its
    // pipes; both are routed again with the group.
    const dependents: RouteId[] = []
    for (const gid of dependentRoutes(layout, [root])) {
      const gr = layout.routes[gid]
      if (gr === undefined || gr.fixed === true || requested[gr.conn] !== true || gid === rid) continue
      if (gr.tapOf === undefined && (gr.merge !== undefined || gr.mergeSplitter !== undefined)) dependents.push(gid)
      // B149/B158: a joining line's end is only a connection while the joined line's pipe is there.
      else if (gr.joins !== undefined) dependents.push(gid)
    }
    for (const id of rerootOrRip(layout, rid, mid)) take(id)
    for (const gid of dependents) {
      if (handled[gid] === true || layout.routes[gid] === undefined) continue
      for (const id of ripRoute(layout, gid)) take(id)
    }
  }
  return removed
}

/**
 * Takes out route `rid` for module `mid` moving. A trunk whose consumer moves (its source stays) keeps its longest tap
 * that does not touch `mid` (`rerootTap`); otherwise it goes with all its taps (`ripRoute`).
 */
function rerootOrRip(layout: LayoutState, rid: RouteId, mid: string): RouteId[] {
  const r = layout.routes[rid]
  if (r !== undefined && r.from !== undefined && r.from.module !== mid) {
    let best: RouteId | undefined
    let bestLen = 0
    for (const id of layout.routeOrder) {
      const t = layout.routes[id]
      if (t.tapOf !== rid || t.to.module === mid) continue
      const i = tapJoinIndex(r, t)
      if (i < 0 || i + t.length <= bestLen) continue
      best = id
      bestLen = i + t.length
    }
    if (best !== undefined) {
      const removed = rerootTap(layout, rid, best)
      if (removed !== undefined) {
        if (planTrace.sink !== undefined) traceEvent(`route ${best}: keeps its belt and ${rid}'s first part (that route's consumer ${mid} moves)`)
        return removed
      }
    }
  }
  return ripRoute(layout, rid)
}

/**
 * A connection that rip-up could not route: take out one of its modules (the consumer first, or the producer when the
 * seal check proved the start walled in; never a site-anchored, built or expanded one, at most twice each) with every
 * route touching it, and place it again away from its old footprint. Returns false if no module can move.
 */
function tryReplace(job: PlanJob, c: ConnectionRequest, facts: ProtoFacts, policy: LayoutPolicy, sealed?: { side: "start" | "goal"; edge?: boolean }): boolean {
  const ids = [c.to.module]
  if (c.from !== undefined) ids.push(c.from.module)
  // B57 (seed 11): the seal check proved the start walled in: moving the consumer can't help, move the producer first.
  if (sealed !== undefined && !sealed.edge && sealed.side === "start" && c.from !== undefined) ids.reverse()
  for (const mid of ids) {
    if (job.alias[mid] !== undefined) continue
    const m = findModule(job.layout, mid)
    // A module on a site (a mine on its patch, a steam block on its shore) keeps its place, unless the router proved its
    // own port walled in (B106, 5387208: a new copper mine placed in a pocket of trees and built ground; every attempt
    // put it back there and the plan failed 8 times): then it is placed again away from that spot like any module.
    const provenSealed = sealed !== undefined && !sealed.edge && (sealed.side === "start" ? c.from?.module : c.to.module) === mid
    if (m === undefined || m.fixed || (m.canonical.site !== undefined && !provenSealed) || (job.replaced[mid] ?? 0) >= 2) continue
    if (job.request.modules.some((r) => r.id === mid && r.at !== undefined)) continue
    const requested: Record<string, boolean> = {}
    for (const x of job.request.connections) requested[x.id] = true
    for (const removed of ripForReplace(job.layout, mid, requested)) {
      const conn = removed.substring("route:".length)
      if (job.queue.indexOf(conn) < 0) job.queue.push(conn)
    }
    unmarkModule(job.layout, m, facts)
    job.layout.modules = job.layout.modules.filter((x) => x.id !== mid)
    job.replaced[mid] = (job.replaced[mid] ?? 0) + 1
    // New geometry: earlier rip-ups say nothing about loops around the new spot.
    job.ripPairs = undefined
    // B28: only a sealed end needs the wider exclusion. Ordinary congestion keeps the old, tight rectangle: padding
    // every replacement by the route margin pushed a dense comparison plan into failure (seed3333-production-ok).
    const pad = sealed !== undefined ? policy.router.margin : 0
    job.avoid[mid] = [...(job.avoid[mid] ?? []), replacementAvoid(m.rect, pad)]
    job.replaceQueue.push(mid)
    if (planTrace.sink !== undefined) traceEvent(`module ${mid}: taken out to be placed again (connection ${c.id} unroutable; old rect ${m.rect.x},${m.rect.y} ${m.rect.w}x${m.rect.h})`)
    if (job.queue.indexOf(c.id) < 0) job.queue.push(c.id)
    job.stats.replacements++
    job.phase = "place"
    return true
  }
  return false
}

function placeStep(job: PlanJob, terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, budget: number): number {
  if (job.replaceQueue.length > 0) return replaceStep(job, terrain, facts, policy, budget)
  if (job.placeIdx >= job.order.length) {
    startRouting(job)
    return 0
  }
  if (!job.ordered) {
    job.ordered = true
    if (policy.smelting === "near-ore") job.order = nearOreOrder(job.request, job.order, facts)
  }
  const id = moduleId(job.order[job.placeIdx])
  const mreq = moduleRequest(job, id)
  // M7b: a module generated for one spot goes exactly there, or the plan fails.
  if (mreq.at !== undefined) {
    const m = placeFixed(job.layout, terrain, policy, id, mreq.def, mreq.at, facts)
    if (!("id" in m)) {
      fail(job, `module:${id}`, planFailure("no-position", `no room at its fixed spot: ${m.reason}`, undefined, m.at))
      job.phase = "failed"
    } else {
      commitPlacement(job.layout, m, facts, policy)
      job.placeIdx++
    }
    return 1
  }
  if (job.placement === undefined) {
    // D52: a second request on the same field completes and shares the already planned 2D mine instead of trying to
    // squeeze another independent strip into its reserved footprint. B23: a built (fixed) mine that is not complete
    // yet counts too; the plan's adoption builds its completion.
    // B33: only a splitter-tap plan can share the mine's one output; a point-to-point request places its own mine on
    // the part of the field no other mine claims.
    const whole = policy.topology === "splitter-tap" && mreq.newSite !== true ? wholePatchCandidate(job.layout, mreq.def, mreq.need, job.request.installedDraw) : undefined
    if (whole !== undefined) {
      const r = tryExpand(job.layout, terrain, facts, policy, whole.id, 1)
      if (r.ok) {
        if (planTrace.sink !== undefined) traceEvent(`module ${id}: completes the shared whole-patch mine ${whole.id}`)
        delete (job.wholeFail ?? {})[id]
        job.alias[id] = whole.id
        job.expanded[id] = { module: whole.id, units: 1 }
        job.placeIdx++
        return 1
      }
      // B23: remember why, so the module's failure names the shared mine instead of the misleading new placement.
      job.wholeFail ??= {}
      job.wholeFail[id] = `${whole.id}: ${r.reason ?? "expansion failed"}`
      if (planTrace.sink !== undefined) traceEvent(`module ${id}: shared mine ${job.wholeFail[id]}`)
    }
    // Expand-first: grow a compatible module when there is room.
    if (mreq.expandUnits !== undefined && policy.expansion === "expand-first") {
      const cand = expansionCandidate(job.layout, mreq.def, mreq.expandUnits)
      if (cand !== undefined) {
        const r = tryExpand(job.layout, terrain, facts, policy, cand.id, mreq.expandUnits)
        if (planTrace.sink !== undefined) traceEvent(`module ${id}: expand ${cand.id} by ${mreq.expandUnits}: ${r.ok ? "ok" : r.reason ?? "failed"}`)
        if (r.ok) {
          job.alias[id] = cand.id
          job.expanded[id] = { module: cand.id, units: mreq.expandUnits }
          job.placeIdx++
          return 1
        }
      }
    }
    const targets = targetsFor(job, id)
    // A mining outpost looks for ore nearest the module it feeds.
    let center = job.request.center
    if (mreq.def.site === "resource-patch") for (const [, t] of pairs(targets)) center = { x: (t as Vec).x, y: (t as Vec).y }
    // D35 near-ore: a smelter clusters around its (already placed) ore outpost's port instead of the cluster centre.
    if (policy.smelting === "near-ore" && isSmelter(mreq.def, facts)) {
      for (const c of oreFeeds(job.request, id, facts)) {
        const t = targets[c.to.port]
        if (t !== undefined) center = { x: t.x, y: t.y }
      }
    }
    job.placement = newPlacement({ id, def: mreq.def, targets, center, region: job.request.region, avoid: job.request.avoid, softExempt: partnersOf(job, id), dead: job.request.deadPatches, fallbacks: mreq.fallbacks })
  }
  const s = job.placement
  let used = searchPlacement(job, s, terrain, policy, budget)
  if (s.phase === "done") {
    used += wholePatchStep(job, s, terrain, facts, policy, budget - used)
    if (job.wholePatch !== undefined) return used
    delete (job.wholeFail ?? {})[id]
    commitPlacement(job.layout, s.result!, facts, policy)
    notePlacedPatch(job, id, s)
    job.placement = undefined
    job.placeIdx++
  } else if (s.phase === "failed") {
    // New-module-first policies still try to grow before giving up.
    let grown = false
    if (mreq.expandUnits !== undefined && policy.expansion !== "expand-first") {
      const cand = expansionCandidate(job.layout, mreq.def, mreq.expandUnits)
      if (cand !== undefined && tryExpand(job.layout, terrain, facts, policy, cand.id, mreq.expandUnits).ok) {
        job.alias[id] = cand.id
        job.expanded[id] = { module: cand.id, units: mreq.expandUnits }
        grown = true
      }
    }
    if (!grown) {
      placementEvidence(job, id, s)
      // B23: a request that wanted the shared mine says so in its failure.
      const wf = job.wholeFail?.[id]
      const reason = wf !== undefined ? `${s.reason ?? "placement failed"} (shared mine ${wf})` : (s.reason ?? "placement failed")
      fail(job, `module:${id}`, { kind: s.failure?.kind ?? "other", reason, what: s.failure?.what })
      if (planTrace.sink !== undefined) traceEvent(`module ${id}: ${job.failures[`module:${id}`]}`)
      job.phase = "failed"
    }
    job.placement = undefined
    job.placeIdx++
  }
  return used
}

/** B57: the base's unconnected belt ports whose lane leads `portEscape` steps out, with that way out. */
function openLanes(layout: LayoutState, terrain: TerrainView, need: number): { tag: string; module: string; port: string; path: Vec[] }[] {
  const out: { tag: string; module: string; port: string; path: Vec[] }[] = []
  for (const m of layout.modules) {
    for (const p of m.def.ports) {
      if (p.kind !== "belt-in" && p.kind !== "belt-out") continue
      const o = portOutside(m, p)
      if (layout.routeOcc[tkey(o.x, o.y)] !== undefined) continue
      const tag = portTag(m.id, p.id)
      const a = portLaneEnd(m, p)
      if (layout.reserved[tkey(a.x, a.y)] !== tag) continue
      const g = layoutLaneGround(layout, terrain, tag)
      const path = laneWayOut(a, g.free, need, g.hop)
      if (path !== undefined) out.push({ tag, module: m.id, port: p.id, path })
    }
  }
  return out
}

/**
 * B57 (seed 555555): a plan must not wall in an unconnected port lane of the base that led out before it (the labs'
 * green-science input, walled in by a red-science plan's modules and routes; every green plan then failed on "no
 * path"). Placement checks its modules (B45), but routes are only known now. When the routed plan seals such a lane,
 * it is planned again, once, from the base with each sealed lane's way out reserved (`lane:<port>`: only routes to that
 * port may use it; undergrounds pass under it). Returns true when it restarts.
 */
function guardLanes(job: PlanJob, terrain: TerrainView, policy: LayoutPolicy): boolean {
  const need = policy.placement.portEscape ?? 0
  if (need <= 0 || job.lanes === undefined || job.laneBase === undefined || job.laneKeep !== undefined) return false
  const sealed: { tag: string; path: Vec[] }[] = []
  for (const lane of job.lanes) {
    const m = findModule(job.layout, lane.module)
    const p = m !== undefined ? findPort(m, lane.port) : undefined
    if (m === undefined || p === undefined) continue
    const end = portLaneEnd(m, p)
    // Fed by this plan: no longer an open lane.
    const o = portOutside(m, p)
    if (job.layout.routeOcc[tkey(o.x, o.y)] !== undefined) continue
    const g = layoutLaneGround(job.layout, terrain, lane.tag)
    if (laneWayOut(end, g.free, need, g.hop) === undefined) sealed.push(lane)
  }
  if (sealed.length === 0) return false
  const stats = job.stats
  const evidence = job.evidence
  const dead = job.deadPatches
  const fresh = newPlanJob(job.request, job.tier, job.laneBase, job.tiers)
  const keep: number[] = []
  for (const lane of sealed) {
    for (const t of lane.path) {
      const k = tkey(t.x, t.y)
      if (CL.reserveFreeTile(fresh.layout, k, laneTag(lane.tag))) keep.push(k)
    }
  }
  if (planTrace.sink !== undefined) traceEvent(`B57: the plan walls in ${sealed.map((l) => l.tag).join(", ")}: planned again with ${keep.length} lane tiles kept clear`)
  job.layout = fresh.layout
  job.phase = "place"
  job.poleJob = undefined
  job.order = fresh.order
  job.ordered = undefined
  job.placeIdx = 0
  job.placement = undefined
  job.wholePatch = undefined
  job.alias = {}
  job.queue = []
  job.ripCount = {}
  job.ripPairs = undefined
  job.current = undefined
  job.pipe = undefined
  job.failures = {}
  job.failed = undefined
  job.busyFiltered = undefined
  job.expanded = {}
  job.wholeFail = undefined
  job.replaceQueue = []
  job.replaced = fresh.replaced
  job.avoid = {}
  job.compare = undefined
  job.routingFailed = undefined
  job.stats = stats
  job.evidence = evidence
  job.deadPatches = dead
  // Every module is placed again: the earlier placements' patches no longer describe this plan.
  job.sitePatches = undefined
  job.laneKeep = keep
  job.newLaneTried = undefined
  job.newLaneKeep = undefined
  job.evidence ??= []
  job.evidence.push({ kind: "route", subject: sealed.map((l) => l.tag).join(","), reason: "B57: walled in an open port lane; planned again keeping it clear", rip: false, windowScale: 1, expansions: 0 })
  return true
}

/**
 * B85 (soak vps-b83-r5480563, goal g27): a plan must not wall in an unconnected port lane of a module it places itself
 * (lab cluster 3's red assembler output, whose labs come in a later goal: the same plan's copper routes ran up its only
 * way out and under its mouth, and every later route to it found no path). B57 plans again from the base, which can't keep a lane of a module the
 * new plan may put elsewhere. Here the module stays: when its lane no longer leads out but would with this plan's own
 * routes lifted, those routes are ripped, the way out is kept clear (`lane:<port>`), and they are routed again. Once per
 * lane. Returns true when routing continues.
 */
function guardNewLanes(job: PlanJob, terrain: TerrainView, policy: LayoutPolicy): boolean {
  const need = policy.placement.portEscape ?? 0
  if (need <= 0 || job.compareProbe === true) return false
  const layout = job.layout
  const tried = (job.newLaneTried ??= {})
  const ripped: string[] = []
  const tags: string[] = []
  for (const m of layout.modules) {
    if (m.fixed === true) continue
    for (const p of m.def.ports) {
      if (p.kind !== "belt-in" && p.kind !== "belt-out") continue
      const o = portOutside(m, p)
      if (layout.routeOcc[tkey(o.x, o.y)] !== undefined) continue
      const tag = portTag(m.id, p.id)
      if (tried[tag] === true) continue
      const a = portLaneEnd(m, p)
      const g = layoutLaneGround(layout, terrain, tag)
      if (laneWayOut(a, g.free, need, g.hop) !== undefined) continue
      const margins = layoutMargins(layout)
      // The plan's own (unbuilt) routes lifted: the tiles they hold would be ground again.
      const lifted = (x: number, y: number): boolean => {
        if (g.free(x, y)) return true
        const k = tkey(x, y)
        const r = layout.routeOcc[k]
        if (r === undefined || layout.routes[r]?.fixed === true) return false
        const occ = layout.occ[k]
        if (occ !== undefined && string.sub(occ, 1, 2) === "m:") return false
        const res = layout.reserved[k]
        if (res === tag || res === laneTag(tag)) return true
        return res === undefined && !(ringCloses(terrain, false) && margins[k])
      }
      tried[tag] = true
      const path = laneWayOut(a, lifted, need, g.hop)
      if (path === undefined) continue
      const victims: RouteId[] = []
      for (const t of path) {
        const r = layout.routeOcc[tkey(t.x, t.y)]
        if (r !== undefined && victims.indexOf(r) < 0) victims.push(r)
      }
      for (const v of victims) {
        for (const removed of MV.ripWithJoins(layout, v)) {
          const conn = removed.substring("route:".length)
          job.stats.ripups++
          if (ripped.indexOf(conn) < 0) ripped.push(conn)
          if (job.queue.indexOf(conn) < 0) job.queue.push(conn)
        }
      }
      const keep = (job.newLaneKeep ??= [])
      for (const t of path) {
        const k = tkey(t.x, t.y)
        if (layout.routeOcc[k] === undefined && CL.reserveFreeTile(layout, k, laneTag(tag))) keep.push(k)
      }
      tags.push(tag)
    }
  }
  if (ripped.length === 0) return false
  if (planTrace.sink !== undefined) traceEvent(`B85: the plan walls in its own ${tags.join(", ")}: re-routing ${ripped.join(", ")} around the lane`)
  job.evidence ??= []
  job.evidence.push({ kind: "route", subject: tags.join(","), reason: `B85: walled in a new module's open port lane; re-routing ${ripped.join(", ")}`, rip: true, windowScale: 1, expansions: 0 })
  return true
}

function routeStep(job: PlanJob, terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, budget: number): number {
  if (job.pipe !== undefined) return pipeStep(job, terrain, facts, policy, budget)
  if (job.current === undefined) {
    const used = startConnection(job, terrain, facts, policy, budget)
    // A new belt search runs in the same call; anything else (a pipe, a stub, a failure, the end) is done.
    if (job.current === undefined) return used
  }
  const cur = job.current
  const used = stepSearch(cur.search, job.layout, terrain, policy, budget)
  job.stats.routeWork += used
  job.stats.expansions += used
  const st = cur.search.status
  if (planTrace.searches !== undefined) {
    cur.work = (cur.work ?? 0) + used
    if (st !== "running") {
      planTrace.searches(`belt ${cur.conn} ${st} rip=${cur.rip} win=${cur.winScale ?? 1} work=${math.floor(cur.work)} ${cur.search.reason ?? ""} seal=${cur.search.sealSteps ?? "-"}${cur.search.sealFull === true ? "F" : ""}${cur.search.sealed !== undefined ? `:${cur.search.sealed.side}${cur.search.sealed.edge ? "/edge" : ""}` : ""}${cur.search.widened === true ? " widened" : ""}${cur.search.ripHit === true ? " ripHit" : ""} exp=${cur.search.expansions}${cur.search.coarse !== undefined || cur.search.corridor !== undefined ? " corridor" : ""} box=${cur.search.w}x${cur.search.h} merge=${cur.mergeTry ?? 0}/${cur.mergeGoals?.length ?? 0}`)
      cur.work = 0
    }
  }
  if (st === "running") return used
  if (st === "failed") searchFailed(job, terrain, facts, policy, cur)
  else searchFound(job, terrain, facts, policy, cur)
  return used
}

type CurrentRoute = NonNullable<PlanJob["current"]>

/**
 * The next queued connection: its search (`job.current`, stepped by the caller), a pipe search, an external stub, or a
 * recorded failure. With the queue empty, routing ends: the lane guards, then the next phase.
 */
function startConnection(job: PlanJob, terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, budget: number): number {
  const id = job.queue.shift()
  if (id === undefined) return endRouting(job, terrain, policy)
  const c = connection(job, id)
  if (c.fluid !== undefined) {
    job.pipe = newPipeJob(job, policy, c, facts)
    if (job.pipe === undefined) return 1
    return pipeStep(job, terrain, facts, policy, budget)
  }
  if (c.upgrade === true) {
    // B537 (`p117rand` seed 8646103, 6.1 h): a feed that rides on another feed's belt has no route of its own name. Its
    // upgrade was routed as a new line from an outlet already in use: "no start" in every replan. The belt that carries
    // it is upgraded, and it goes on riding there.
    const own = job.layout.routeOrder.some((rid) => job.layout.routes[rid].conn === c.id)
    const carrier = own ? c.id : coveredBy(job, c)
    if (carrier !== undefined) {
      const promotion = promoteConnectedBelts(job, c, policy, carrier)
      if (isPlanFailure(promotion)) fail(job, id, promotion)
      else {
        // Pre-soak review (DeepSeek V4.1 Flash): an upgrade is done only when every installed route of the connection
        // carries the requested tier. Reported done without it, the design asked for the same upgrade on every pass.
        const want = job.tiers !== undefined && c.belt !== undefined ? tierByBelt(job.tiers, c.belt) : undefined
        if (want !== undefined) {
          for (const rid of job.layout.routeOrder) {
            const r = job.layout.routes[rid]
            const have = r.conn === carrier && r.fluid === undefined ? tierByBelt(job.tiers!, r.belt) : undefined
            if (r.conn === carrier && r.fluid === undefined && (have === undefined || have.laneCapacity + 1e-9 < want.laneCapacity)) {
              fail(job, id, planFailure("belt-tier", `connection ${c.id} stays ${r.belt} after its upgrade to ${c.belt}`))
              break
            }
          }
        }
        if (!own && job.failures[id] === undefined) (job.covered ??= {})[id] = carrier
      }
      return 1
    }
  }
  // eff3 seed 11 (g147-g151, 9.3 h): the design asked again for connections whose routes the base layout still held,
  // port to port. Each new search met its own installed copy at the port ("the start side ran out after 1 tiles"), and
  // that false seal tore down three working modules (output-sealed n83, B57 n78, output-sealed n82). A connection whose
  // installed routes already land on its port is routed: the plan keeps them (plan-delta lists them by connection).
  // Pre-soak review (DeepSeek V4.1 Flash): only routes from the requested producer, at least the requested belt tier; a
  // merge must land downstream of the tap that reaches the port (`landsDownstream`, as `coveredBy`).
  if (c.fluid === undefined && c.from !== undefined) {
    const from = resolve(job, c.from)
    const to = resolve(job, c.to)
    const want = job.tiers !== undefined && c.belt !== undefined ? tierByBelt(job.tiers, c.belt) : undefined
    const own = job.layout.routeOrder.filter((rid) => {
      const r = job.layout.routes[rid]
      if (r.conn !== c.id || r.fixed !== true || r.fluid !== undefined) return false
      if (r.from !== undefined && (r.from.module !== from.module || r.from.port !== from.port)) return false
      const have = want !== undefined ? tierByBelt(job.tiers!, r.belt) : undefined
      return want === undefined || (have !== undefined && have.laneCapacity + 1e-9 >= want.laneCapacity)
    })
    const lands = c.merge === true ? own.some((rid) => landsDownstream(job.layout, rid, to)) : routesLand(job.layout, own, to)
    if (own.length > 0 && own.length === job.layout.routeOrder.filter((rid) => job.layout.routes[rid].conn === c.id).length && !own.some((rid) => routeDangles(job.layout, rid)) && lands) {
      if (planTrace.searches !== undefined) planTrace.searches(`belt ${id} already installed (${own.length} route(s))`)
      return 1
    }
  }
  const via = coveredBy(job, c)
  if (via !== undefined) {
    ;(job.covered ??= {})[id] = via
    if (planTrace.searches !== undefined) planTrace.searches(`belt ${id} covered by ${via}`)
    return 1
  }
  const winScale = job.winMemo?.[id]
  const req = routeRequest(job, c, policy, {}, winScale)
  if (isPlanFailure(req)) {
    fail(job, id, req)
    traceRouteFailure(job.layout, terrain, policy, id, req.reason, job.compareProbe ? "compare" : "plan")
    return 1
  }
  if (c.from === undefined) {
    const stub = externalStub(job, terrain, policy, c, req)
    if (typeof stub === "string") {
      fail(job, id, stub)
      traceRouteFailure(job.layout, terrain, policy, id, stub, job.compareProbe ? "compare" : "plan")
    } else commitRoute(job.layout, stub)
    return 1
  }
  // A connection that last needed rip mode starts in it (g91a2: two belts found only by rip searches at window 3 each
  // failed a ~420k non-rip search there first, every round).
  const rip = job.winMemo?.[id] !== undefined && job.ripMemo?.[id] === true
  let search = newSearch(job.layout, terrain, policy, req, rip)
  if (search.tapStarts.length === 0 && req.taps !== undefined && exposeTap(job.layout, terrain, policy, req)) {
    search = newSearch(job.layout, terrain, policy, req, rip)
  }
  job.current = { conn: id, search, rip, avoid: {}, retries: 0, winScale, mergeGoals: req.mergeGoals, mergeTry: 0 }
  job.stats.searches++
  return 0
}

/**
 * M7 (B, user request in-session 2026-11-03; seed 11 g111): the connection (a merge) of a route from the same source port
 * that already lands at `c`'s port: its join sits on a trunk above `c`'s tap, so `c`'s items arrive without a belt of
 * its own. A heir mine of a retiring coal mine joined its tap tree once for one smelter; each other smelter's merge
 * searched a 200×585 window for its own way into a sealed fuel line.
 */
function coveredBy(job: PlanJob, c: ConnectionRequest): string | undefined {
  if ((c.merge !== true && c.upgrade !== true) || c.from === undefined || c.fluid !== undefined) return undefined
  const to = resolve(job, c.to)
  for (const rid of sameSource(job, resolve(job, c.from), c.id)) {
    const r = job.layout.routes[rid as RouteId]
    if (r !== undefined && !routeDangles(job.layout, rid) && landsDownstream(job.layout, rid, to)) return r.conn
  }
  return undefined
}

/**
 * M7 (B, user request in-session 2026-11-03): scores a merge goal by how many sibling merges (same source, not routed or
 * covered yet) a join there would feed too (`mergeGoals` puts such points first; P44's splitters-first order holds per
 * kind). One heir mine of a retiring coal mine then joins its tap tree above every smelter it replaces, and the others
 * are covered (seed 11 g111: the tree's root ran 27 tiles from the old mine, its first tap 3 tiles in).
 */
function siblingScore(job: PlanJob, c: ConnectionRequest): ((this: void, x: number, y: number) => number) | undefined {
  if (c.merge !== true || c.from === undefined) return undefined
  const from = resolve(job, c.from)
  const ports: PortRef[] = []
  for (const o of job.request.connections) {
    if (o.id === c.id || o.merge !== true || o.from === undefined || job.covered?.[o.id] !== undefined) continue
    if (job.layout.routes[routeId(`route:${o.id}`)] !== undefined) continue
    const f = resolve(job, o.from)
    if (f.module === from.module && f.port === from.port) ports.push(resolve(job, o.to))
  }
  if (ports.length === 0) return undefined
  const layout = job.layout
  return (x, y) => {
    let n = 0
    for (const p of ports) if (pointFeeds(layout, x, y, p)) n++
    return n
  }
}

/** M7 (B): a queued merge connection from the same source as `c` (it may join a trunk above `c`'s port). */
function siblingQueued(job: PlanJob, c: ConnectionRequest): boolean {
  if (c.from === undefined) return false
  const from = resolve(job, c.from)
  for (const id of job.queue) {
    const o = connection(job, id)
    if (o.merge !== true || o.from === undefined) continue
    const f = resolve(job, o.from)
    if (f.module === from.module && f.port === from.port) return true
  }
  return false
}

/** Every connection routed or failed: guard the lanes (B57, B85), then compare, poles, done or failed. */
function endRouting(job: PlanJob, terrain: TerrainView, policy: LayoutPolicy): number {
  // M7 (B): a covering route ripped or re-routed since: its covered connections route again (twice at most each).
  for (const [id] of pairs(job.covered ?? {})) {
    const c = connection(job, id as string)
    if (coveredBy(job, c) !== undefined) continue
    delete job.covered![id as string]
    const n = (job.deferred ??= {})[id as string] ?? 0
    if (n >= 2) {
      fail(job, id as string, "no path (its covering route is gone)")
      continue
    }
    job.deferred[id as string] = n + 1
    job.queue.push(id as string)
  }
  if (job.queue.length > 0) return 1
  let failed = false
  for (const [k] of pairs(job.failures)) if (k !== undefined) failed = true
  // D36: a plan that can't route without undergrounds still tries the same placement with them (the infinite case).
  if (failed) job.phase = job.request.compare?.undergrounds !== undefined && job.routingFailed === undefined ? "compare" : "failed"
  else if (guardLanes(job, terrain, policy)) return 1
  else if (guardNewLanes(job, terrain, policy)) return 1
  else job.phase = job.request.compare !== undefined ? "compare" : job.request.poles !== undefined ? "poles" : "done"
  if (failed) job.routingFailed = true
  return 0
}

/** Searches the current connection again (`rip` mode, `retry` after "no path"), or fails it if its request can't be made. */
function restartRoute(job: PlanJob, terrain: TerrainView, policy: LayoutPolicy, cur: CurrentRoute, rip: boolean, retry = false): void {
  const c = connection(job, cur.conn)
  const req = routeRequest(job, c, policy, cur.avoid, cur.winScale, cur.noSplit, cur.holdTap)
  if (isPlanFailure(req)) {
    fail(job, cur.conn, req)
    traceRouteFailure(job.layout, terrain, policy, cur.conn, req.reason, job.compareProbe ? "compare" : "plan")
    job.current = undefined
    return
  }
  // B428: the request starts at its first merge spot: a plain retry stays on the current one, the rip pass takes the
  // first of those kept (a wider window tries fewer than the request lists).
  if (cur.mergeGoals !== undefined) applyMergeGoal(req, cur.mergeGoals[rip ? 0 : (cur.mergeTry ?? 0)])
  if (cur.move === true && rip) req.move = MV.moveOption(job, policy, req)
  cur.rip = rip
  cur.search = newSearch(job.layout, terrain, policy, req, rip, retry)
  job.stats.searches++
}

/** Gives up on the current connection with `reason` (traced). */
function failRoute(job: PlanJob, terrain: TerrainView, policy: LayoutPolicy, cur: CurrentRoute, reason: string): void {
  const why = fail(job, cur.conn, reason)
  traceRouteFailure(job.layout, terrain, policy, cur.conn, why, job.compareProbe ? "compare" : "plan")
  job.current = undefined
}

/** The current connection's search found no path: other merge goals (B60), a wider window (B28), rip mode, re-placement. */
function searchFailed(job: PlanJob, terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, cur: CurrentRoute): void {
  const c = connection(job, cur.conn)
  // B157: the same reverse-goal flood the pipe uses, over the belt's real moves. `stepSeal` usually has an answer by
  // now; this covers a failure it left unpriced (a cap, or a search that stopped before the seal finished).
  if (cur.search.sealed === undefined && (policy.router.sealCheck ?? 0) > 0) {
    // B419: tiles a retry ruled out (`avoid`) are this search's, not the layout's: no pocket proof with them.
    cur.search.sealed = proveBeltClosed(cur.search, job.layout, terrain, policy, policy.router.sealCheck!, next(cur.avoid)[0] === undefined)
  }
  routeEvidence(job, cur.conn, cur.search, cur.rip, cur.winScale)
  // B394: a failed move pass goes on as a failed rip pass (wider windows, then re-placement).
  cur.move = false
  // B428: which spots a wider window tries, and which need no search.
  MV.mergeSpotFailed(cur)
  // B60: the nearest merge point may be inside the built factory. Try the other free sides of the existing route
  // before the general rip/widen retries (a new coal mine can approach a different part of the same trunk).
  if (cur.mergeGoals !== undefined && (cur.mergeTry ?? 0) + 1 < cur.mergeGoals.length) {
    cur.mergeTry = (cur.mergeTry ?? 0) + 1
    // Seed 11 g111: a search that ran to the end already knows every route from the producer; the next goal reuses it.
    if (!cur.rip && policy.router.mergeReuse === true) {
      applyMergeGoal(cur.search.req, cur.mergeGoals[cur.mergeTry])
      if (retargetSearch(cur.search)) {
        job.stats.searches++
        return
      }
    }
    const req = routeRequest(job, c, policy, cur.avoid, cur.winScale, cur.noSplit, cur.holdTap)
    if (!isPlanFailure(req) && req.mergeGoals !== undefined) {
      applyMergeGoal(req, cur.mergeGoals[cur.mergeTry])
      cur.rip = false
      cur.search = newSearch(job.layout, terrain, policy, req, false, true)
      job.stats.searches++
      return
    }
  }
  // B28: the window is endpoints ± margin; dense infrastructure (or a mine's D52 claim) between them can wall
  // the direct band off, while a detour just past it exists. The rip retries come first (they stay cheap), and
  // only after the rip pass fails too does the window widen (×3, then ×9): region retries widen placement, never
  // these route windows. Comparison branches probe cheap: their work is capped against the real plan's.
  // Seal check: an end boxed in well inside the window stays boxed in a wider one (only rip mode can open it).
  // B394 (`fx8` seed 44444 g68): every rip pass of the labs' blue input failed "no path" over a 577x433 window; the only
  // way into its port's pocket was through a built route (the plan's own A* reached the pocket's edge everywhere). Before
  // the wider windows, one move pass at this window may rip a built route too, which the plan then routes again.
  if (cur.rip && MV.canMove(job, policy, cur)) {
    ;(job.noMove ??= {})[cur.conn] = true
    cur.move = true
    // A request that can no longer be made fails the connection (`restartRoute`): handled either way.
    restartRoute(job, terrain, policy, cur, true, true)
    return
  }
  if (cur.rip && widenSearch(job, terrain, policy, cur, c)) return
  // M7 (B): every merge goal failed, and a sibling from the same source is still queued: it may join a trunk above this
  // port, which then covers this one. Try that first (once), before rip mode.
  if (!cur.rip && c.merge === true && (job.deferred?.[cur.conn] ?? 0) === 0 && siblingQueued(job, c)) {
    ;(job.deferred ??= {})[cur.conn] = 1
    job.queue.push(cur.conn)
    job.current = undefined
    return
  }
  if (!cur.rip) {
    // B307 (b306r seed 3333, 10.6 h): a rip-mode search reaches more ground only through routes it may rip. When the
    // plain search failed without one blocking it, the rip pass explores the same ground and fails the same way (the
    // in-game trace: 1,190,486 / 1,190,556 and 5,928,763 / 5,929,256 units at windows ×3 and ×9; failed widened
    // searches were 92% of all route work while g193 planned for 11 game-min). Skip it. `ripHit` also covers a tap
    // search's starts: a tap's side tile only another rippable route blocks.
    if (cur.search.reason === "no path" && cur.search.ripHit !== true) {
      cur.rip = true
      // B394: a built route may still be what blocks it: its move pass (as below).
      if (MV.canMove(job, policy, cur)) {
        ;(job.noMove ??= {})[cur.conn] = true
        cur.move = true
        restartRoute(job, terrain, policy, cur, true, true)
        return
      }
      if (widenSearch(job, terrain, policy, cur, c)) return
      replaceOrFail(job, terrain, facts, policy, cur, c)
      return
    }
    restartRoute(job, terrain, policy, cur, true, cur.search.reason === "no path")
  } else replaceOrFail(job, terrain, facts, policy, cur, c)
}

/** B28: after the rip pass, a wider window (×3, then ×9). Returns whether a new search started. */
function widenSearch(job: PlanJob, terrain: TerrainView, policy: LayoutPolicy, cur: CurrentRoute, c: ConnectionRequest): boolean {
  // Seal check: an end boxed in well inside the window stays boxed in a wider one (only rip mode can open it).
  // B428 (rf19 seed 8646103 g123): a merge has many ends, and the one the rip pass tried (the nearest) says nothing about
  // the others: 12 of 24 spots had run into the window's edge, the nearest was boxed in, and the mine was given up.
  const open = cur.mergeGoals !== undefined ? (cur.openGoals ?? []) : undefined
  const sealedInside = open !== undefined ? open.length === 0 : cur.search.sealed !== undefined && !cur.search.sealed.edge
  // B498 (`xx95rand` seed 4819313 g79): a plan already widened as a whole (`windowScale`, B63) starts at ×3: its last
  // rung is ×9 of the normal margin too. At ×27 the searches covered all explored ground and used up the work cap (50M
  // units, 35 game-min), and a plan stopped there says nothing of the sealed port, so the port's module never moved.
  const scale = (cur.winScale ?? 1) * (job.request.windowScale ?? 1)
  if (cur.search.reason !== "no path" || job.compareProbe || scale >= 9 || sealedInside) return false
  cur.winScale = (cur.winScale ?? 1) * 3
  cur.rip = false
  const req = routeRequest(job, c, policy, {}, cur.winScale, undefined, cur.holdTap)
  if (isPlanFailure(req)) return false
  if (open !== undefined) {
    cur.mergeGoals = open
    cur.mergeTry = 0
    cur.openGoals = undefined
    applyMergeGoal(req, open[0])
  }
  cur.search = newSearch(job.layout, terrain, policy, req, false, true)
  job.stats.searches++
  return true
}

/** Every window failed: place a module again and retry the connection, or record the failure. */
function replaceOrFail(job: PlanJob, terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, cur: CurrentRoute, c: ConnectionRequest): void {
  const reason = cur.search.reason ?? "no path"
  // Traced before tryReplace changes the layout; a re-placement only retries the connection.
  const t = traceRouteFailure(job.layout, terrain, policy, cur.conn, reason, job.compareProbe ? "compare" : "plan", cur.search)
  if (!tryReplace(job, c, facts, policy, cur.search.sealed)) fail(job, cur.conn, planFailure("other", reason, undefined, undefined, cur.search.reason === "no start" ? "no-start" : undefined))
  else if (t !== undefined) t.reason = `${reason} (a module is placed again, then the connection retried)`
  job.current = undefined
}

/** The current connection's search found a route: checked (self-crossing, B58, rip-up limit), then committed. */
function searchFound(job: PlanJob, terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, cur: CurrentRoute): void {
  const c = connection(job, cur.conn)
  const res = searchResult(cur.search, job.layout, policy)
  if (res.selfCross !== undefined) {
    routeEvidence(job, cur.conn, cur.search, cur.rip, cur.winScale, `route crosses itself at ${keyX(res.selfCross)},${keyY(res.selfCross)}${res.selfTap !== undefined ? " (its tap splitter's tile)" : ""}`)
    if (cur.retries < 3) {
      cur.retries++
      // B290 (acc9 seed 222 g86): the tile is its own tap splitter's, and the route's way out of the port's pocket (an
      // underground under the trunk) starts on it. Avoiding the tile sealed the pocket: every retry and window failed
      // "no path" at 1.7-3.2M work, 33 game-min an attempt. Only that splitter spot is ruled out.
      if (res.selfTap !== undefined) (cur.noSplit ??= {})[res.selfTap] = true
      else cur.avoid[res.selfCross] = true
      restartRoute(job, terrain, policy, cur, cur.rip)
    } else if (res.selfTap !== undefined && cur.holdTap !== true) {
      // B414 (rx12 seed 3088988 g14): the cheapest way back was a U-turn over the splitter, and each retry only ruled out
      // one splitter spot: the next one along the trunk made the same loop. Once more, with that tile held by the search.
      cur.holdTap = true
      restartRoute(job, terrain, policy, cur, cur.rip)
    } else {
      fail(job, cur.conn, "route crosses itself")
      traceRouteFailure(job.layout, terrain, policy, cur.conn, "route crosses itself", job.compareProbe ? "compare" : "plan")
      job.current = undefined
    }
    return
  }
  const route = res.route!
  // B58: a splitter tap that would rip up its own trunk is not a valid branch. The tap search saw the old trunk,
  // chose a splitter on it and then used a tile of that trunk, so the trunk was ripped; the tap is committed, the
  // trunk re-routes (without ripping the not-yet-existing tap), and its new underground span can cover the splitter's
  // input. Retry with the old trunk and this tap path avoided; another tap spot on the same trunk is safe.
  const trunk = route.tapOf
  if (trunk !== undefined && res.victims.indexOf(trunk) >= 0) {
    routeEvidence(job, cur.conn, cur.search, cur.rip, cur.winScale, "splitter tap would rip its own route")
    if (cur.retries < 3) {
      cur.retries++
      for (const k of route.tiles) cur.avoid[k] = true
      restartRoute(job, terrain, policy, cur, cur.rip)
    } else failRoute(job, terrain, policy, cur, "splitter tap would rip its own route")
    return
  }
  // B473: nor may a merge rip the belt it joins, or one that belt depends on.
  const cut = MV.cutsOwnTrunk(job.layout, route, res.victims.map((v) => routeId(v)))
  if (cut !== undefined) {
    routeEvidence(job, cur.conn, cur.search, cur.rip, cur.winScale, "merge would rip its own trunk")
    if (cur.retries < 3) {
      cur.retries++
      for (const k of cut) cur.avoid[k] = true
      restartRoute(job, terrain, policy, cur, cur.rip)
    } else failRoute(job, terrain, policy, cur, "merge would rip its own trunk")
    return
  }
  // B172 (m7-benchLayers14 g227): a tap that tunnels under its own trunk next to its splitter would put the tunnel's
  // underground end on the splitter's tile; the splitter replaces it and cuts the trunk. The search can't see it (its
  // states don't carry their tap start), so retry with no splitter on that run: the crossing itself stays allowed.
  const s0 = route.steps[0]
  // B230: a merge's own join tile (its splitter's trunk tile, or the side-loaded belt) counts the same way.
  const ownJoinAt = route.mergeSplitter ?? route.merge
  const ownSplit = route.tapOf !== undefined && s0?.kind === "splitter" ? tkey(s0.x, s0.y) : ownJoinAt !== undefined ? tkey(ownJoinAt.x, ownJoinAt.y) : undefined
  if (ownSplit !== undefined) {
    for (const t of res.tunnels ?? []) {
      if (job.layout.routeOcc[tkey(t.x, t.y)] !== route.tapOf) continue
      const site = TU.tunnelSite(job.layout, t.x, t.y, t.dir, route.id, cur.search.req.tunnel?.busy)
      if (site === undefined || TU.tunnelSite(job.layout, t.x, t.y, t.dir, route.id, cur.search.req.tunnel?.busy, ownSplit) !== undefined) continue
      routeEvidence(job, cur.conn, cur.search, cur.rip, cur.winScale, `tunnel at ${t.x},${t.y} runs over the tap's own splitter at ${s0!.x},${s0!.y}`)
      if (cur.retries < 3) {
        cur.retries++
        cur.noSplit ??= {}
        for (let j = -2; j <= 2; j++) cur.noSplit[tkey(t.x + DX[site.dir] * j, t.y + DY[site.dir] * j)] = true
        restartRoute(job, terrain, policy, cur, cur.rip)
      } else failRoute(job, terrain, policy, cur, "tunnel crossing runs over the tap's splitter")
      return
    }
  }
  // Tunnel crossings: every crossed run must still allow its tunnel, and two on one route need 3 steps between them
  // (each rebuilds steps i-2..i+2). Checked before anything changes; a bad one is avoided on a retry.
  const bad = badTunnel(job.layout, res.tunnels ?? [], route.id, cur.search.req.tunnel?.busy, ownSplit)
  if (bad !== undefined) {
    routeEvidence(job, cur.conn, cur.search, cur.rip, cur.winScale, `tunnel at ${keyX(bad)},${keyY(bad)} no longer possible`)
    if (cur.retries < 3) {
      cur.retries++
      cur.avoid[bad] = true
      restartRoute(job, terrain, policy, cur, cur.rip)
    } else failRoute(job, terrain, policy, cur, "tunnel crossing not possible")
    return
  }
  for (const v of res.victims) {
    const vr = job.layout.routes[v]
    if (vr === undefined) continue
    const n = job.ripCount[vr.conn] ?? 0
    // A loop moves a module now; if none can move, ripping goes on up to the limit as before.
    if ((policy.router.ripLoop ?? 0) > 0 && n < policy.router.maxRipups && job.ripPairs?.[`${cur.conn}>${vr.conn}`] === true) {
      routeEvidence(job, cur.conn, cur.search, cur.rip, cur.winScale, `rip-up loop: ripped ${vr.conn} for this connection before`)
      if (tryReplace(job, c, facts, policy)) {
        job.current = undefined
        return
      }
      continue
    }
    if (n >= policy.router.maxRipups) {
      routeEvidence(job, cur.conn, cur.search, cur.rip, cur.winScale, `blocked by ${vr.conn} after ${n} ripups`)
      if (!tryReplace(job, c, facts, policy)) {
        const why = fail(job, cur.conn, `blocked by ${vr.conn} (ripped ${n} times already)`)
        traceRouteFailure(job.layout, terrain, policy, cur.conn, why, job.compareProbe ? "compare" : "plan")
      }
      job.current = undefined
      return
    }
  }
  for (const v of res.victims) {
    const vr = job.layout.routes[v]
    if (vr !== undefined) (job.ripPairs ??= {})[`${cur.conn}>${vr.conn}`] = true
  }
  if (planTrace.searches !== undefined && res.victims.length > 0) planTrace.searches(`  rips ${res.victims.join(" ")}`)
  // B394: a built route only a move pass rips (`RouteRequest.move`): the plan routes it again from its own ports, first,
  // before another connection takes the ground it needs.
  const moving: string[] = []
  for (const v of res.victims) {
    const vr = job.layout.routes[v]
    if (vr === undefined || vr.fixed !== true) continue
    ;(job.moved ??= {})[vr.conn] = { id: vr.conn, from: vr.from, to: vr.to, belt: vr.belt }
    ;(job.movedFor ??= {})[vr.conn] = cur.conn
    ;(job.movedRoute ??= {})[vr.conn] = vr
    job.stats.moves = (job.stats.moves ?? 0) + 1
    moving.push(vr.conn)
    if (planTrace.sink !== undefined) traceEvent(`B394: ${cur.conn} moves the built route ${v} (routed again)`)
  }
  for (const v of res.victims) {
    for (const removed of MV.ripWithJoins(job.layout, routeId(v))) {
      const conn = removed.substring("route:".length)
      job.ripCount[conn] = (job.ripCount[conn] ?? 0) + 1
      job.stats.ripups++
      if (job.queue.indexOf(conn) < 0 && moving.indexOf(conn) < 0) job.queue.push(conn)
    }
  }
  if (moving.length > 0) job.queue = [...moving, ...job.queue.filter((q) => moving.indexOf(q) < 0)]
  // The crossed runs become underground pairs, freeing the tiles this route takes (a ripped run needs none).
  for (const t of res.tunnels ?? []) {
    const on = job.layout.routeOcc[tkey(t.x, t.y)]
    if (on !== undefined && TU.tunnelRoute(job.layout, t.x, t.y, t.dir, route.id, cur.search.req.tunnel?.busy, ownSplit) === undefined) {
      fail(job, cur.conn, `tunnel at ${t.x},${t.y} failed after its check`)
      job.current = undefined
      return
    }
  }
  if ((res.tunnels?.length ?? 0) > 0) job.stats.tunnels = (job.stats.tunnels ?? 0) + res.tunnels!.length
  commitRoute(job.layout, route)
  if ((cur.winScale ?? 1) > 1 && !job.compareProbe) {
    ;(job.winMemo ??= {})[cur.conn] = cur.winScale!
    ;(job.ripMemo ??= {})[cur.conn] = cur.rip
  }
  job.current = undefined
}

/** The first tunnel of `tunnels` that cannot be made (see `searchFound`), as a tile key; undefined when all can. */
function badTunnel(layout: LayoutState, tunnels: { x: number; y: number; dir: number }[], self: string, busy?: Record<string, boolean>, ownSplit?: number): number | undefined {
  const seen: Record<string, number[]> = {}
  for (const t of tunnels) {
    const site = TU.tunnelSite(layout, t.x, t.y, t.dir, self, busy, ownSplit)
    if (site === undefined) return tkey(t.x, t.y)
    const list = (seen[site.route] ??= [])
    for (const i of list) if (math.abs(i - site.i) < 3) return tkey(t.x, t.y)
    list.push(site.i)
  }
  return undefined
}

// ---------------------------------------------------------------------------------------------------------
// D36 / B2 comparison: the same placement routed again with undergrounds, or with splitter taps instead of one
// producer per consumer. Bounded: each alternative is a routing-only job on a copy of the layout (no placement, which is
// ~90% of a plan's work), capped at `workFactor` × the plan's routing work. A capped or failed alternative is no
// evidence (the strategy then keeps the plan).

/** Total length of the routes a plan added (belts + underground ends, + 1 per splitter tap). */
export function newRouteLength(layout: LayoutState, baseRoutes: Record<string, boolean>): number {
  let n = 0
  for (const id of layout.routeOrder) {
    if (baseRoutes[id]) continue
    const r = layout.routes[id]
    n += r.length + (r.tapOf !== undefined ? 1 : 0)
  }
  return n
}

/** A copy of the plan's layout without the routes it added (the alternative routes them again). */
function unroutedCopy(job: PlanJob): LayoutState {
  const l = cloneLayout(job.layout)
  for (const id of [...l.routeOrder]) if (!job.baseRoutes[id] && l.routes[id] !== undefined) ripRoute(l, id)
  return l
}

function portItem(job: PlanJob, ref: PortRef): string | undefined {
  const m = findModule(job.layout, resolve(job, ref).module)
  return m !== undefined ? findPort(m, ref.port)?.item : undefined
}

/** The patch a mining module was placed on (absent for every other module). */
function notePlacedPatch(job: PlanJob, id: string, s: PlacementSearch): void {
  const site = placedPatch(s)
  if (site === undefined) return
  job.sitePatches ??= {}
  job.sitePatches[id] = site
}

/** D57 (c): the patches a placement found no room on, for the strategy to remember. */
function keepDeadPatches(job: PlanJob, s: PlacementSearch): void {
  for (const [k, v] of pairs(s.deadFound ?? {})) {
    job.deadPatches ??= {}
    job.deadPatches[k as string] = v as string
  }
}

/** A routing-only job over `layout` for `request` (aliases of expanded requests carried over). */
function altJob(job: PlanJob, request: PlanRequest, tier: BeltTier, tiers: BeltTier[] | undefined, layout: LayoutState): PlanJob {
  // Not `{ ...request, compare: undefined }`: TSTL drops undefined fields from object literals, so the spread keeps them.
  const r: PlanRequest = { ...request }
  r.compare = undefined
  r.poles = undefined
  const alt = newRoutingJob(r, tier, layout)
  alt.tiers = tiers
  // B28: comparison branches stay cheap: the loop-capped branches measure work against each other, so the widened
  // no-path retries (a real plan's last resort) are off here and the branches fail fast like before.
  alt.compareProbe = true
  for (const [k, v] of pairs(job.alias)) alt.alias[k as string] = v as string
  alt.baseRoutes = job.baseRoutes
  // B394: a built route this plan moved is no longer fixed in the copy; ripped there, it is routed again the same way.
  if (job.moved !== undefined) alt.moved = { ...job.moved }
  if (job.movedFor !== undefined) alt.movedFor = { ...job.movedFor }
  if (job.movedRoute !== undefined) alt.movedRoute = { ...job.movedRoute }
  return alt
}

/**
 * Splitter alternative: per candidate item, the new producers feeding this plan's consumers of it are merged into the
 * one nearest to all those consumers; the others and everything that only feeds them (their supply chain) are dropped,
 * and their consumers are fed from the kept producer through splitter taps. Undefined when no item has two producers.
 */
interface SplitterAlt {
  request: PlanRequest
  layout: LayoutState
  merged: Record<string, string[]>
  dropped: string[]
}

function splitterAlt(job: PlanJob, items: string[], facts: ProtoFacts): SplitterAlt | undefined {
  const req = job.request
  const isNew = (id: string): boolean => job.alias[id] === undefined && !job.baseModules[id] && findModule(job.layout, id) !== undefined
  const groups: Record<string, ConnectionRequest[]> = {}
  const order: string[] = []
  for (const c of req.connections) {
    if (c.from === undefined || !isNew(c.from.module)) continue
    const item = portItem(job, c.to)
    if (item === undefined || items.indexOf(item) < 0) continue
    if (groups[item] === undefined) {
      groups[item] = []
      order.push(item)
    }
    groups[item].push(c)
  }
  const dropped: Record<string, boolean> = {}
  const rewire: Record<string, PortRef> = {}
  const merged: Record<string, string[]> = {}
  for (const item of order) {
    const g = groups[item]
    const producers: string[] = []
    for (const c of g) if (producers.indexOf(c.from!.module) < 0) producers.push(c.from!.module)
    if (producers.length < 2) continue
    // Keep the producer whose out port is nearest to all the group's consumers (first in request order on ties).
    let keep: ConnectionRequest | undefined
    let best = math.huge
    for (const c of g) {
      const pm = findModule(job.layout, c.from!.module)!
      const o = portOutside(pm, findPort(pm, c.from!.port)!)
      let d = 0
      for (const other of g) {
        const cm = findModule(job.layout, resolve(job, other.to).module)!
        const ct = portTile(cm, findPort(cm, other.to.port)!)
        d += math.abs(o.x - ct.x) + math.abs(o.y - ct.y)
      }
      if (d < best) {
        best = d
        keep = c
      }
    }
    merged[item] = []
    for (const c of g) {
      merged[item].push(c.to.module)
      if (c.from!.module === keep!.from!.module) continue
      dropped[c.from!.module] = true
      rewire[c.id] = keep!.from!
    }
  }
  if (order.filter((i) => merged[i] !== undefined).length === 0) return undefined
  // Supply chains of dropped producers: new modules all of whose consumers are dropped.
  for (let changed = true; changed; ) {
    changed = false
    for (const m of req.modules) {
      if (dropped[m.id] || !isNew(m.id)) continue
      let outs = 0
      let toDropped = 0
      for (const c of req.connections) {
        if (c.from?.module !== m.id) continue
        outs++
        if (dropped[c.to.module]) toDropped++
      }
      if (outs > 0 && outs === toDropped) {
        dropped[m.id] = true
        changed = true
      }
    }
  }
  const connections: ConnectionRequest[] = []
  for (const c of req.connections) {
    if (dropped[c.to.module]) continue
    if (rewire[c.id] !== undefined) connections.push({ ...c, from: rewire[c.id] })
    else if (c.from === undefined || !dropped[c.from.module]) connections.push(c)
  }
  const layout = unroutedCopy(job)
  const droppedIds: string[] = []
  for (const m of req.modules) {
    if (!dropped[m.id]) continue
    droppedIds.push(m.id)
    const pm = findModule(layout, m.id)
    if (pm !== undefined) {
      unmarkModule(layout, pm, facts)
      layout.modules = layout.modules.filter((x) => x.id !== m.id)
    }
  }
  return { request: { ...req, modules: req.modules.filter((m) => !dropped[m.id]), connections }, layout, merged, dropped: droppedIds }
}

function compareStep(job: PlanJob, terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, budget: number): number {
  const opts = job.request.compare!
  if (job.compare === undefined) {
    const queue: CompareResult["kind"][] = []
    if (opts.undergrounds !== undefined) queue.push("undergrounds")
    if (opts.splitters !== undefined && opts.splitters.items.length > 0 && job.routingFailed !== true) queue.push("splitters")
    job.compare = { queue, results: [] }
  }
  const cmp = job.compare
  if (cmp.current === undefined) {
    const kind = cmp.queue.shift()
    if (kind === undefined) {
      job.phase = job.routingFailed === true ? "failed" : job.request.poles !== undefined ? "poles" : "done"
      return 0
    }
    const base = newRouteLength(job.layout, job.baseRoutes)
    const cap = math.max(opts.minWork, opts.workFactor * job.stats.routeWork)
    if (kind === "undergrounds") {
      const tiers = opts.undergrounds!.tiers
      const tier = tierByBelt(tiers, job.tier.belt) ?? tiers[0]
      cmp.current = { kind, job: altJob(job, job.request, tier, tiers, unroutedCopy(job)), cap, base }
    } else {
      const s = splitterAlt(job, opts.splitters!.items, facts)
      if (s === undefined) {
        cmp.results.push({ kind, status: "none", base, work: 0, reason: "no item has two producers in this plan" })
        return 1
      }
      cmp.current = { kind, job: altJob(job, s.request, job.tier, job.tiers, s.layout), cap, base, merged: s.merged, dropped: s.dropped }
    }
    return 1
  }
  const cur = cmp.current
  const altPolicy: LayoutPolicy = cur.kind === "splitters" ? { ...policy, topology: "splitter-tap" } : policy
  const e0 = cur.job.stats.expansions
  const w0 = cur.job.stats.work
  stepPlan(cur.job, terrain, facts, altPolicy, budget)
  const used = cur.job.stats.work - w0
  job.stats.expansions += cur.job.stats.expansions - e0
  job.stats.compareWork = (job.stats.compareWork ?? 0) + used
  const done = cur.job.phase === "done" || cur.job.phase === "failed"
  if (!done && cur.job.stats.work < cur.cap) return used
  const r: CompareResult = { kind: cur.kind, status: "capped", base: cur.base, work: cur.job.stats.work, merged: cur.merged, dropped: cur.dropped }
  if (cur.job.phase === "done") {
    r.status = "done"
    r.alt = newRouteLength(cur.job.layout, job.baseRoutes)
    r.saving = r.base - r.alt
    if (job.routingFailed === true) {
      r.baseFailed = true
      r.saving = math.huge
    }
  } else if (cur.job.phase === "failed") {
    r.status = "failed"
    const why: string[] = []
    for (const [k, v] of pairs(cur.job.failures)) why.push(`${k as string}: ${v as string}`)
    r.reason = why.join("; ")
  } else r.reason = `capped at ${cur.cap} work units (${cur.job.phase}, ${cur.job.stats.work})`
  cmp.results.push(r)
  cmp.current = undefined
  return used
}

export interface LogisticsDecision {
  /** Research the technology first (and plan again afterwards). */
  undergrounds: boolean
  splitters: boolean
  /** Splitters: per item, the consumer modules one producer feeds through taps (request ids). */
  taps: Record<string, string[]>
  /** One line per alternative, for logs and telemetry. */
  why: string[]
}

/**
 * D36 / B2: research what unlocks undergrounds (splitters) before building this plan when the alternative is at least
 * `minUnderground` (`minSplitter`) tiles shorter. 0 turns a rule off. Capped, failed or missing alternatives are no
 * evidence (keep the plan).
 */
export function logisticsFirst(results: CompareResult[], minUnderground: number, minSplitter: number): LogisticsDecision {
  const d: LogisticsDecision = { undergrounds: false, splitters: false, taps: {}, why: [] }
  for (const r of results) {
    const min = r.kind === "undergrounds" ? minUnderground : minSplitter
    const hit = r.status === "done" && min > 0 && r.saving !== undefined && r.saving >= min
    const done = r.baseFailed === true ? ` (no plan without them) → ${r.alt} tiles` : ` ${r.base} → ${r.alt} tiles (saves ${r.saving}, threshold ${min})`
    d.why.push(`${r.kind}: ${r.status}${r.status === "done" ? done : r.reason !== undefined ? ` (${r.reason})` : ""}, work ${math.floor(r.work)}${hit ? ": research first" : ""}`)
    if (!hit) continue
    if (r.kind === "undergrounds") d.undergrounds = true
    else {
      d.splitters = true
      for (const [item, consumers] of pairs(r.merged ?? {})) d.taps[item as string] = [...(consumers as string[])]
    }
  }
  return d
}

/** The pole network phase: joins every consumer module to a generator module. Unreachable modules are failures. */
function poleStep(job: PlanJob, terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, budget: number): number {
  if (job.poleJob === undefined) {
    job.poleJob = newPoleJob(`poles:${job.stats.steps}:`, job.request.poles!, facts)
    job.poleJob.built = job.request.builtPoles
  }
  const before = job.poleJob.work
  if (stepPlanPoles(job, job.request.modules, terrain, facts, policy, budget)) {
    let failed = false
    for (const [owner, why] of pairs(job.poleJob.failures)) {
      fail(job, `power:${owner}`, planFailure("other", why as string, undefined, undefined, job.poleJob.noPath?.[owner as string] === true ? "no-pole-path" : undefined))
      failed = true
    }
    job.phase = failed ? "failed" : "done"
  }
  return job.poleJob.work - before
}

/** Advances the job by about `budget` work units. Returns true when it has finished (done or failed). */
export function stepPlan(job: PlanJob, terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, budget: number, maxWork = 0): boolean {
  let used = 0
  // B57: the base's open lanes, before the plan changes anything (comparison branches route on a copy: not theirs).
  if (job.lanes === undefined && job.phase === "place" && job.placeIdx === 0 && job.compareProbe !== true) {
    const need = policy.placement.portEscape ?? 0
    job.lanes = need > 0 && job.layout.modules.length > 0 ? openLanes(job.layout, terrain, need) : []
    if (job.lanes.length > 0) job.laneBase = cloneLayout(job.layout)
    used += job.lanes.length
  }
  while (used < budget && (job.phase === "place" || job.phase === "route" || job.phase === "compare" || job.phase === "poles")) {
    const before = used
    if (job.phase === "place") used += placeStep(job, terrain, facts, policy, budget - used)
    else if (job.phase === "route") used += routeStep(job, terrain, facts, policy, budget - used)
    else if (job.phase === "compare") used += compareStep(job, terrain, facts, policy, budget - used)
    else used += poleStep(job, terrain, facts, policy, budget - used)
    if (used === before) used += 0.01
  }
  job.stats.steps++
  job.stats.work += used
  job.stats.maxStepWork = math.max(job.stats.maxStepWork, used)
  // B279 (`acc6` seed 3333, goal g66): a plan routing into a boxed-in port ran for over an hour of game time, at up to
  // 100 µs a work unit, and every other goal waited for it. Past `maxWork` it fails like any plan; its goal retries.
  if (maxWork > 0 && job.stats.work >= maxWork && job.phase !== "done" && job.phase !== "failed") {
    fail(job, "plan", planFailure("other", `plan work over ${maxWork} units (B279)`))
    job.phase = "failed"
  }
  const finished = job.phase === "done" || job.phase === "failed"
  if (finished && job.laneBase !== undefined) {
    // B57: the lane reservations only bind this plan; the base copy is no longer needed.
    for (const k of job.laneKeep ?? []) CL.releaseLaneReservation(job.layout, k)
    job.laneBase = undefined
  }
  if (finished && job.newLaneKeep !== undefined) {
    for (const k of job.newLaneKeep) CL.releaseLaneReservation(job.layout, k)
    job.newLaneKeep = undefined
  }
  return finished
}

/** Runs a plan to completion (tests, tools). */
export function planNow(request: PlanRequest, tier: BeltTier, terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, budget = 1000): PlanJob {
  const job = newPlanJob(request, tier)
  while (!stepPlan(job, terrain, facts, policy, budget)) {
    // budgeted steps, as at runtime
  }
  return job
}

/**
 * A job that only routes: the modules are already in `layout` (placed earlier or by hand). `queue` limits which
 * connections are routed now (default: all, shortest first); the others may still be ripped up and rerouted.
 */
export function newRoutingJob(request: PlanRequest, tier: BeltTier, layout: LayoutState, queue?: string[]): PlanJob {
  const job = newPlanJob(request, tier)
  job.layout = layout
  job.placeIdx = job.order.length
  // Modules that already exist never move.
  for (const m of layout.modules) job.replaced[m.id] = math.huge
  startRouting(job)
  if (queue !== undefined) job.queue = [...queue]
  return job
}

export function runJob(job: PlanJob, terrain: TerrainView, facts: ProtoFacts, policy: LayoutPolicy, budget = 1000): PlanJob {
  while (!stepPlan(job, terrain, facts, policy, budget)) {
    // budgeted steps, as at runtime
  }
  return job
}
