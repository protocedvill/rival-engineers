import type { LuaEntity } from "factorio:runtime"
import { getJob } from "../jobs/board"
import * as JF from "../jobs/faction"
import { prototypeFacts } from "../modules/prototype-facts"
import * as BL from "../planner/build-list"
import type { BuildParts, EntitySpec } from "../planner/build-list"
import { destroyEntity, markDirty, terrainView, requestCorridor } from "../planner/terrain"
import { DX, DY, tkey } from "../planner/grid"
import type { Rect } from "../planner/grid"
import * as LO from "../planner/layout"
import { preparePlanDelta } from "../planner/plan-delta"
import type { PlanDelta } from "../planner/plan-delta"
import { recordDiagnostic } from "../diagnostic-events"
import * as IDS from "../shared/ids"
import { logisticsFirst, portFedByOther } from "../planner/plan"
import type { CompareOptions, CompareResult, ConnectionRequest, ModuleRequest, PlanEvidence, PlanRequest } from "../planner/plan"
import * as BP from "./built-poles"
import { claimOwner, foreignEntitiesOn } from "../world/claims"
import * as WK from "../work"
import { evictSites, resyncReserved } from "./evict"
import * as FU from "./fuel"
import * as HELD from "../jobs/held"
import * as CS from "./constraints"
import * as FR from "./failure-rules"
import * as NF from "./node-facts"
import { mark } from "./milestone"
import * as OIL from "./oil"
import * as Arms from "./arms"
import type { PlanFailure } from "../shared/plan-failure"
import * as LG from "../planner/logical"
import type { LogicalNode } from "../planner/logical"
import * as RT from "../planner/runtime"
import * as LP from "../planner/live-plan"
import * as ST from "./stage"
import * as DS from "./design"
import type { GoalKind } from "./design"
import * as AR from "./adoption-runtime"
import * as EX from "./explore"
import * as GH from "./goal-holds"
import { makeModule, maxUndergroundNow, nodeByRoleIn, policyFor, roleToId, transitionGoal, unresearchedTech } from "./factory-state"
import type { Ctx, FactoryGoal, FactoryState } from "./factory-state"
import { designContext } from "./factory-design"
import { claimModuleFields, powerEdges, reportOrphanClaims } from "./goal-build"
import { badBuildRects, recordBadBuild } from "../planner/bad-build"
import { exhausted } from "../shared/exhausted"
import { patchCount } from "./power-choice"
import { dropPolesFromBuilding } from "./ghost-adopt"
import { LINE_PIECES, isLine } from "../world/line-pieces"

// Plans a goal: trying places, handling failures, taking the finished plan over.

const MAX_PLAN_ATTEMPTS = 4

/** D38: tiles temporary cells keep off every existing module (their ports' routes need room). */
const TEMP_CLEARANCE = 6

function failedBefore(f: FactoryState, kind: GoalKind): number {
  let n = 0
  for (const g of f.goals) if (g.kind === kind && g.status === "failed" && !g.deferred) n++
  return n
}

export function planGoal(ctx: Ctx, g: FactoryGoal): void {
  const f = ctx.f
  g.attempts++
  const modules: ModuleRequest[] = []
  for (const n of g.nodes) {
    // B393: a mine that fits no known patch at its designed size tries smaller ones (merged by the next design, B60).
    const fallbacks = DS.mineFallbackParams(prototypeFacts, n.generator, n.params).map((p) => makeModule(n.generator, p))
    modules.push({ id: n.id, def: makeModule(n.generator, n.params), newSite: n.newSite, need: n.need, fallbacks: fallbacks.length > 0 ? fallbacks : undefined })
  }
  const connections: ConnectionRequest[] = []
  // B78: a node folded into another module (a shared mine) connects through that module's ports. New nodes of this
  // goal are not in the layout yet: they keep their own ids.
  const inLayout = (id: string): boolean => LO.findModule(f.layout, id) !== undefined || g.nodes.some((n) => n.id === id)
  // B575: a mine built before its belt can be laid stands where that belt will start.
  g.nodes.forEach((n, i) => {
    const next = n.feedsNext?.[0]
    const to = next !== undefined ? roleToId(f, g, next.to) : undefined
    if (next !== undefined && to !== undefined) modules[i].toward = { port: next.port, to: { module: LG.connectModule(f.graph, to, inLayout) ?? to, port: next.toPort } }
  })
  for (const e of g.edges) {
    const fromNode = roleToId(f, g, e.from)
    const toNode = roleToId(f, g, e.to)
    const from = fromNode !== undefined ? LG.connectModule(f.graph, fromNode, inLayout) ?? fromNode : undefined
    const to = toNode !== undefined ? LG.connectModule(f.graph, toNode, inLayout) ?? toNode : undefined
    if (from === undefined || to === undefined) continue
    connections.push({ id: IDS.connectionId(e.role), from: { module: from, port: e.fromPort }, to: { module: to, port: e.toPort }, rate: e.rate, belt: e.belt, upgrade: e.upgrade, merge: e.merge === true, fluid: OIL.fluidConnection(e.item, ctx.entities.pole ?? "small-electric-pole") })
  }
  // D62: plan regions stay in the home zone, plus the ground explored past it: an outpost's arm strip, or for a goal
  // with a mine every outpost's radar reach and strip.
  // A mine's candidate patches are cheap to enumerate (no placement scan), so a mine goal always searches all known
  // ground: the radius ladder only exists to bound the expensive scan, and spending attempts to widen it three times
  // before looking at a patch that was already known just costs plans (1376111: "1 of 1 patches tried", four times).
  const mine = modules.some((m) => m.def.site === "resource-patch" || m.def.generator === "pumpjack-field")
  // B369 (`b368` seed 11): a shore is a fixed site too. The spawn check finds water within `spawn-water-radius` of the
  // spawn, but plans centre on the hub (the starting patches' middle, 70 tiles away there): the lake lay 141 tiles from
  // it, outside the 112-tile region, and every steam block and water pump failed "no shore site" until fail-fast.
  const shore = modules.some((m) => m.def.site === "shore")
  const r = mine ? EX.mineRadius(ctx) : shore ? EX.homeRadius(ctx) : math.min(g.radius, EX.homeRadius(ctx))
  let region = EX.planRegion(ctx, g, r)
  // M7d.5: a roboport stays near its grid point, or the network's logistic areas stop touching.
  if (g.anchor !== undefined) region = { x: math.floor(g.anchor.x - g.anchor.window), y: math.floor(g.anchor.y - g.anchor.window), w: 2 * g.anchor.window, h: 2 * g.anchor.window }
  // B120: a blue-chain goal can connect to an oil field placed by an earlier goal far outside the home zone.
  // Scan the known ground between that source and the new consumers so its pipe route does not see UNKNOWN.
  for (const c of connections) {
    if (c.fluid === undefined || c.from === undefined) continue
    const source = LO.findModule(f.layout, c.from.module)
    if (source !== undefined) {
      region = Arms.rectUnion(region, source.rect)
      const port = LO.findPort(source, c.from.port)
      if (port !== undefined) {
        const outside = LO.portOutside(source, port)
        // A source built many goals ago may have a stale terrain chunk (a removed ghost is still OWN there).
        // Rescan its exit before routing from it; the live surface is authoritative for this tile.
        markDirty(ctx.surface.name, { x: outside.x - 1, y: outside.y - 1 }, { x: outside.x + 2, y: outside.y + 2 })
        const verifiedFree: Record<number, boolean> = {}
        for (let d = -1; d < 4; d++) {
          const x = outside.x + (d < 0 ? 0 : DX[d])
          const y = outside.y + (d < 0 ? 0 : DY[d])
          if (ctx.surface.can_place_entity({ name: c.fluid.pipe, position: { x: x + 0.5, y: y + 0.5 }, force: ctx.faction.force })) verifiedFree[tkey(x, y)] = true
        }
        c.fluid.verifiedFree = verifiedFree
      }
    }
  }
  // Every goal attempt (and a goal that failed before, retried as a new goal) starts the cluster somewhere else, so a
  // retry is not the same plan again: the hub, then 24 tiles off it in turn (deterministic).
  const tries = g.attempts - 1 + MAX_PLAN_ATTEMPTS * failedBefore(f, g.kind)
  const offsets = [[0, 0], [24, 0], [0, 24], [-24, 0], [0, -24], [24, 24], [-24, -24], [24, -24], [-24, 24]]
  const off = offsets[tries % offsets.length]
  // D62: an outpost's radar goes at its arm target, a little off it on a retry (a cliff or water there).
  const center = g.anchor !== undefined ? { x: math.floor((g.anchor.aim ?? g.anchor).x), y: math.floor((g.anchor.aim ?? g.anchor).y) } : g.site !== undefined ? { x: g.site.x + off[0] / 2, y: g.site.y + off[1] / 2 } : { x: f.center.x + off[0], y: f.center.y + off[1] }
  // M7c: a pumpjack field is generated from a real field and placed on it; with none known, the goal explores for one.
  // M7c.8: wells of the layout's fields (planned too) and of this goal's earlier fields are taken.
  const takenWells = OIL.moduleWells(f.layout.modules.map((x) => x.canonical))
  // M7d.5: fields whose pumpjack provider had no pole path are not offered again.
  for (const [wk, wv] of pairs(f.badWells ?? {})) takenWells[wk as string] = wv as boolean
  const moduleRects = f.layout.modules.map((x) => x.rect)
  // B156: a fixed field box must not cover a tile the layout already claims. `layField` shrank only away from module
  // rects, so a field could still cover a port reservation, a route or another module's interaction tile, and
  // `placeFixed` then failed the whole plan at the first one ("occupied at x,y"). Match `placementClaimConflict`:
  // poles give way, every other claim is hard. B400: so is ground the plan's view reads as a structure from claims alone
  // (a module's reserved margin ring, another faction's claim): `placeFixed` rejects it the same way.
  const byClaims = RT.claimBlocked(ctx.faction.name, ctx.surface.name)
  function claimed(this: void, x: number, y: number): boolean {
    const k = tkey(x, y)
    const occ = f.layout.occ[k]
    if (occ !== undefined && !LO.isPoleTag(occ)) return true
    if (f.layout.reserved[k] !== undefined || f.layout.routeOcc[k] !== undefined) return true
    if (f.layout.mine !== undefined && f.layout.mine[k] !== undefined) return true
    return byClaims(x, y)
  }
  // A goal with two crude providers must not lay its second field over the first field's box: only the wells were
  // taken, so both boxes landed on the same patch and the second module failed at its fixed spot (B156).
  const fieldBoxes: Rect[] = []
  for (const m of modules) {
    if (m.def.generator !== "pumpjack-field") continue
    const n = g.nodes.find((x) => x.id === m.id)!
    const resource = (n.params.resource as string | undefined) ?? "crude-oil"
    const field = OIL.fieldModule(ctx.surface, ctx.faction.force, region, EX.chunkKnownFor(ctx, g), center, resource, n.need, (n.params.pumpjack as string | undefined) ?? "pumpjack", (params) => makeModule("pumpjack-field", { ...params, pole: n.params.pole }), takenWells, [...moduleRects, ...fieldBoxes, ...badBuildRects(ctx.faction, [n.role], ctx.tick)], claimed, (at) => EX.pipesReach(ctx, at))
    if (field === undefined) {
      transitionGoal(g, "failed")
      g.deferred = true
      g.reason = `exploring for ${resource}: no ${resource} field within the plan region`
      // B319: not held by a search of another kind: B53's pause.
      if (!EX.exploreFor(ctx, g, resource) && ctx.config.factorySiteRetryMinutes > 0) {
        f.siteRetry ??= {}
        f.siteRetry[g.kind] = ctx.tick + ctx.config.factorySiteRetryMinutes * 3600
        log(`[rival-engineers] faction ${ctx.faction.name}: SITE RETRY PAUSE (B319): ${g.kind} goal ${g.id} found no ${resource} field while the search for ${f.explore?.resource ?? "?"} runs; no ${g.kind} goal plans until tick ${f.siteRetry[g.kind]}`)
      }
      return
    }
    m.def = field.def
    m.at = field.at
    // The field may lie in charted-but-unscanned chunks; scan its ground and the corridor from the plan centre before
    // the pole step sees UNKNOWN there.
    requestCorridor(storage.terrains?.[f.terrain], center, field.at)
    OIL.moduleWells([field.def], takenWells)
    fieldBoxes.push({ x: field.at.x, y: field.at.y, w: field.def.footprint.w, h: field.def.footprint.h })
    EX.knowRect(f, { x: field.at.x, y: field.at.y, w: field.def.footprint.w, h: field.def.footprint.h })
  }
  // B320: an outpost's arm target or an anchored cell is where the plan must be, not where the base grows.
  const request: PlanRequest = { modules, connections, installedDraw: LG.installedRouteDraw(f.graph), center, region, poles: ctx.entities.pole ?? "small-electric-pole", pinnedCenter: g.site !== undefined || g.anchor !== undefined || undefined }
  // B210: the pole step joins built poles as the game wired them (network, copper wires), not by reach.
  request.builtPoles = BP.builtPoles(ctx.surface, ctx.faction.force)
  // B63: a consumer whose input port boxed a plan in gets a wider window for this whole plan (see wideJoin).
  for (const e of g.edges) if (CS.has(f.constraints, "wideJoin", CS.portKey(e.to, e.toPort))) request.windowScale = 3
  // D57 (c): patches earlier plans' mines found no room on.
  if (f.deadPatches !== undefined) request.deadPatches = { ...f.deadPatches }
  // Tunnel crossings may not rebuild routes other goals are still building (their ghosts are out already): a plan's
  // build parts, and the routes a growth, reroute or repair rebuilds (its entities' owners).
  const busy: Record<string, boolean> = {}
  for (const o of f.goals) {
    if (o === g || o.status !== "building") continue
    const other = o.plan !== undefined ? RT.getPlannerEntry(o.plan) : undefined
    for (const rid of other?.build?.parts?.routes ?? []) busy[rid] = true
    for (const e of [...(o.growBuild?.add ?? []), ...(o.rework?.add ?? []), ...(other?.build?.extraAdd ?? [])]) {
      if (e.owner !== undefined && string.sub(e.owner, 1, 6) === "route:") busy[e.owner] = true
    }
  }
  request.busyRoutes = []
  for (const [id] of pairs(busy)) request.busyRoutes.push(id as string)
  request.busyRoutes.sort()
  // D38: temporary cells keep TEMP_CLEARANCE tiles off every existing module, so they never box in a port the real
  // factory still has to connect (seed 11: cells next to the labs' pack input made production unroutable).
  if (g.kind === "temp") request.avoid = f.layout.modules.map((m) => ({ x: m.rect.x - TEMP_CLEARANCE, y: m.rect.y - TEMP_CLEARANCE, w: m.rect.w + 2 * TEMP_CLEARANCE, h: m.rect.h + 2 * TEMP_CLEARANCE }))
  // B144: a role whose plan failed on a blocker a retry cannot clear starts its next attempt away from that tile.
  const bad = badBuildRects(ctx.faction, g.nodes.map((n) => n.role), ctx.tick)
  if (bad.length > 0) request.avoid = [...(request.avoid ?? []), ...bad]
  // B324 (b322r3333, 96 give-ups): and its connections' routes avoid their own bad tiles (route-only goals have no nodes).
  request.routeAvoid = {}
  for (const e of g.edges) {
    const rs = badBuildRects(ctx.faction, [e.role], ctx.tick)
    if (rs.length > 0) request.routeAvoid[IDS.connectionId(e.role)] = rs
  }
  const id = `${ctx.faction.name}:${g.id}:${g.attempts}`
  if (RT.getPlannerEntry(id) !== undefined) RT.removePlan(id)
  const maxUnderground = maxUndergroundNow(ctx)
  request.compare = compareOptions(ctx, g, maxUnderground)
  // P44 (b): whole-patch mines join several drill rows only with splitters.
  request.splitters = unresearchedTech(ctx, "splitter") === undefined
  request.longHop = RT.longestHop(ctx.force)
  // Splitter taps: a shared fuel producer (M6) feeding several consumers.
  let sharedProducer = false
  const fromCount: Record<string, number> = {}
  for (const e of g.edges) fromCount[e.from] = (fromCount[e.from] ?? 0) + 1
  for (const [, n] of pairs(fromCount)) if ((n as number) > 1) sharedProducer = true
  // B19: a new consumer of a built producer taps its route.
  for (const e of g.edges) {
    const p = LG.nodeByRole(f.graph, e.from)
    if (p === undefined) continue
    for (const id of f.graph.edgeOrder) if (f.graph.edges[id].kind === "belt" && f.graph.edges[id].from === p.id) sharedProducer = true
  }
  // B84: or a connection whose source port already starts a route in the layout, whatever node owns that route (a mine
  // another role was folded into, B78): point-to-point cannot start a second route there (vps-b77/eecca19 2229258:
  // 8 failures "port n6.out already feeds a route").
  if (!sharedProducer) for (const c of connections) if (c.from !== undefined && LO.portFeedsRoute(f.layout, c.from)) sharedProducer = true
  const topology = sharedProducer ? "splitter-tap" : undefined
  RT.startPlan({ id, surface: ctx.faction.surface, force: ctx.faction.force, faction: ctx.faction.name, request, terrain: f.terrain, baseFaction: ctx.faction.name, maxUnderground, topology, known: EX.knownGround(ctx, g) })
  g.plan = id
  transitionGoal(g, "planning")
  log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} (${g.kind}) attempt ${g.attempts}: ${g.nodes.length} modules, ${connections.length} connections, region radius ${r}`)
}

/**
 * D36: what to compare a production or mall plan against while the technology that unlocks undergrounds is not
 * researched and not already decided: the same placement routed with undergrounds.
 */
function compareOptions(ctx: Ctx, g: FactoryGoal, maxUnderground: number | undefined): CompareOptions | undefined {
  const c = ctx.config
  if (g.kind !== "production" && g.kind !== "mall") return undefined
  if (c.logisticsUndergroundMinSaving <= 0 || maxUnderground === undefined || ctx.f.needUndergrounds !== undefined || unresearchedTech(ctx, "underground") === undefined) return undefined
  return { workFactor: c.plannerCompareWorkFactor, minWork: c.plannerCompareMinWork, undergrounds: { tiers: RT.tiers() } }
}

export function updatePlanning(ctx: Ctx, g: FactoryGoal): void {
  const f = ctx.f
  const entry = g.plan !== undefined ? RT.getPlannerEntry(g.plan) : undefined
  if (entry === undefined) {
    transitionGoal(g, "failed")
    g.reason = "plan lost"
    return
  }
  if (entry.phase === "scan" || entry.phase === "plan") return
  for (const [k, v] of pairs(entry.job?.deadPatches ?? {})) {
    f.deadPatches ??= {}
    f.deadPatches[k as string] = v as string
  }
  // Planned against a terrain scan: another faction (or a player) may have claimed or built on its ground since.
  const contest = entry.phase === "done" ? contested(ctx, entry) : undefined
  // D36: a finished plan, or one that failed to route without undergrounds but routes with them (infinitely shorter).
  if ((entry.phase === "done" || entry.phase === "failed") && contest === undefined && deferForLogistics(ctx, g, entry)) return
  if (entry.phase === "failed" || contest !== undefined) {
    const why: string[] = []
    const roles: Record<string, string> = {}
    for (const n of g.nodes) roles[n.id] = n.role
    // D69: typed failures (old saved jobs carry text only: "other").
    const failures: { key: string; failure: PlanFailure }[] = []
    for (const [k, v] of pairs(entry.job?.failures ?? {})) {
      const m = string.match(k as string, "^module:(.*)$")[0]
      why.push(`${m !== undefined ? `module ${m} (${roles[m] ?? "?"})` : k}: ${v}`)
      failures.push({ key: k as string, failure: entry.job?.failed?.[k as string] ?? { kind: "other", reason: v as string } })
    }
    // B400: a fixed-spot module (a pumpjack field on its wells) that found a blocker at its spot: the next field choice for
    // its role keeps off that tile (`badBuildRects` into `OIL.fieldModule`), so the retry is a different box or field,
    // not the same spot again.
    for (const x of failures) {
      const mid = string.match(x.key, "^module:(.*)$")[0]
      if (x.failure.at !== undefined && mid !== undefined && roles[mid] !== undefined) recordBadBuild(ctx.faction, [roles[mid]], [x.failure.at], ctx.tick, x.failure.reason)
    }
    const failureFacts: FR.FailedPlanFacts = {
      failures,
      edges: g.edges.map((e) => ({ role: e.role, from: e.from, to: e.to, toPort: e.toPort, item: e.item })),
      nodes: g.nodes.map((n) => ({ id: n.id, role: n.role, item: n.item })),
      provider: (role) => {
        const n = nodeByRoleIn(f, role)
        return n === undefined ? undefined : n.lifecycle === "built" ? "built" : "planned"
      },
      portFed: (to, port, conn) => {
        const id = roleToId(f, g, to)
        return id !== undefined && portFedByOther(f.layout, { module: id, port }, conn)
      },
      aliasOf: (id) => entry.job?.alias[id],
      fallbackFor: (item) => ctx.config.factoryFuelFallback && (ST.fallbackProducers(f, [item])?.[item]?.length ?? 0) > 0,
      untappable: (role) => CS.has(f.constraints, "noTap", role),
      connected: (role) => {
        const n = nodeByRoleIn(f, role)
        if (n === undefined) return false
        for (const id of f.graph.edgeOrder) {
          const e = f.graph.edges[id]
          if (e.kind === "belt" && e.from === n.id) return true
        }
        return false
      },
    }
    // P80: the goals an urgent one waits for go ahead of other builds too (power is above them already).
    const hurryHolders = (): void => {
      if (g.restores !== true) return
      for (const e of g.edges) {
        const id = failures.some((x) => x.key === e.role) ? (f.sealHolds?.[e.from] ?? f.sealHolds?.[CS.portKey(e.to, e.toPort ?? "")])?.goal : undefined
        const by = id !== undefined ? f.goals.find((o) => o !== g && o.status === "building" && o.id === id) : undefined
        if (by === undefined || by.kind === "power" || by.hurried === true) continue
        const n = GH.hurryGoal(ctx.faction.board.jobs, by, GH.goalPriority({ restores: true }, ctx.config.factoryBuildPriority, GH.POWER_JOB_PRIORITY), by.plan !== undefined ? RT.getPlannerEntry(by.plan)?.build : undefined, by.growBuild)
        log(`[rival-engineers] faction ${ctx.faction.name}: goal ${by.id} goes ahead of other builds: urgent goal ${g.id} waits for its route (P80, ${n} jobs raised)`)
      }
    }
    // B316 (b315 seed 222: g18/g28 learned "no tap"/"no merge" from B314's refusal, for good): a route that may only
    // start or merge on another goal's unbuilt route holds its provider (B291's seal hold) until that goal has built; when
    // nothing else failed, the goal waits instead of failing.
    let busyOnly = failures.length > 0
    for (const x of failures) {
      if (x.failure.kind !== "busy") {
        busyOnly = false
        continue
      }
      const e = g.edges.find((y) => y.role === x.key)
      const by = e === undefined ? undefined : (GH.routeHolder(f, g, e.from, e.to, (id) => {
        const b = RT.getPlannerEntry(id)?.build
        return [...(b?.parts?.routes ?? []), ...(b?.extraAdd ?? []).filter((x) => x.owner !== undefined).map((x) => x.owner)]
      }) ?? f.goals.find((o) => o !== g && o.status === "building" && o.edges.some((y) => y.from === e.from || y.to === e.to)) ?? f.goals.find((o) => o !== g && o.status === "building"))
      if (e !== undefined && by !== undefined) (f.sealHolds ??= {})[e.from] ??= { goal: by.id, tick: ctx.tick }
    }
    if (busyOnly) {
      RT.removePlan(entry.id)
      const blocked: Record<string, boolean> = {}
      for (const x of failures) blocked[x.key] = true
      const free = contest === undefined ? GH.withoutBusyEdges(g, blocked) : undefined
      if (free === undefined) {
        transitionGoal(g, "failed")
        g.deferred = true
        g.busyWait = true
      }
      hurryHolders()
      if (free !== undefined) {
        // B442: planned again at once without them; each round leaves out at least one, so this ends.
        log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} goes on with ${free.length} of ${g.edges.length} connections; left out for now: ${why.join("; ")} (B442)`)
        g.edges = free
        g.plan = undefined
        g.attempts--
        planGoal(ctx, g)
        return
      }
      g.reason = `waits for a route another goal is still building: ${why.join("; ")}`
      log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} ${g.reason} (B316)`)
      return
    }
    const learned = FR.learnFromFailure(failureFacts)
    const added: FR.Replan[] = []
    for (const l of learned) {
      if (!CS.add((f.constraints ??= {}), l.kind, l.key)) continue
      added.push(l.replan)
      if (l.say !== undefined) log(`[rival-engineers] faction ${ctx.faction.name}: ${l.say}`)
    }
    if (contest !== undefined) why.push(contest)
    g.reason = why.join("; ")
    g.cause = failures.some((x) => x.failure.cause === "no-pole-path") ? "no-pole-path" : undefined
    // eff2 seed 3333 (13-14 h): before a replan at once too; six of those into one port left nothing to replay.
    // With frame dumps on (soaks), keep the failed layout for tools/render (--graph over the nearest frame).
    // The plan's input too (for a T1 replay: mod/unit/fixtures).
    if (ctx.config.frameDumpIntervalTicks > 0) {
      const name = `rival-engineers/failed-plans/${ctx.faction.name}/${g.id}-a${g.attempts}-t${ctx.tick}`
      RT.exportGraph(entry, `${name}.graph.json`)
      // Region radius 384 plans (a far mine or a late cluster) are 768 tiles across: export those up to 800 tiles a side
      // too, or a failure there leaves nothing to replay (B85 and 1376111 needed capture runs). M7c: 3,000, so a plan
      // reaching a remote oil field (~900 tiles from the hub on seed 11) is captured with the base. 5,000: seed 222's crude
      // fields lay ~2,100 tiles out (region 1355×4525), and its sealed field starts left nothing to replay.
      RT.exportPlanInput(entry, `${name}.input.lua`, 5000)
    }
    const replan = FR.strongestReplan(added)
    if (replan !== undefined) {
      // Planned again at once without that tap / with one provider per consumer / without that merge.
      RT.removePlan(entry.id)
      transitionGoal(g, "failed")
      g.deferred = true
      g.reason = `replan ${replan === "a mine of its own" ? "with a mine of its own" : replan === "parallel providers" ? "with parallel providers" : replan} for ${g.reason}`
      // B212: say so, or the goal vanishes from the log (m7-b208 seed 44444: g162 planned 33 game-minutes, then nothing).
      log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} plan failed (attempt ${g.attempts}), planned again at once: ${g.reason}`)
      return
    }
    log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} plan failed (attempt ${g.attempts}): ${g.reason}`)
    RT.removePlan(entry.id)
    // B57/B61: a sealed consumer port is authoritative even while relocation waits. Mark it now, so the next design
    // plans no provider for a port that cannot receive one.
    // B281 (`acc6`/`acc7` seed 3333, labs' blue input): a port already given a wider window (`wideJoin`) and walled in
    // again is enclosed for good: wider windows never proved the seal (the floods met), each search failed anyway, at up
    // to 13.5M work units a window, and the goal looped (B279). Treat the edge-cut proof as enclosure: `noFeed`, then
    // relocation (B57/B256) move the consumer instead.
    for (const subject of FR.escalateWidenedSeals(entry.job?.evidence ?? [], (port) => {
      const n = f.graph.nodes[port.module]
      return n !== undefined && CS.has(f.constraints, "wideJoin", CS.portKey(n.role, port.port))
    })) log(`[rival-engineers] faction ${ctx.faction.name}: B281 ${subject}: its consumer port is walled in again after a wider window (goal ${g.id}): treated as sealed`)
    markSealedNoFeed(ctx, entry.job?.evidence ?? [], g)
    // B63: a consumer's own input port was proved boxed in (or the window cut it). Re-plan this goal with a wider route
    // window first: the blockage was built by the plan's other routes under the narrow window, so widening a single
    // connection rescues nothing while the wider plan routes (seed 1376111: 265k work, vs 50k spent failing).
    if (contest === undefined) {
      let widened = false
      // B387: a built consumer's port that failed for good in rip mode without a seal proof is widened the same way.
      const failedSubjects: Record<string, boolean> = {}
      for (const x of failures) failedSubjects[x.key] = true
      // A plan stopped by the work cap (B279, the only "plan" failure key) failed every connection it had not routed yet.
      if (failedSubjects["plan"] === true && entry.job !== undefined) {
        for (const ev of entry.job.evidence ?? []) {
          if (ev.kind === "route" && entry.job.layout.routes[IDS.routeId(`route:${ev.subject}`)] === undefined) failedSubjects[ev.subject] = true
        }
      }
      for (const port of FR.unprovenWalledGoals(f.layout, entry.job?.evidence ?? [], failedSubjects)) {
        const n = f.graph.nodes[port.module]
        if (n === undefined || CS.has(f.constraints, "noFeed", CS.portKey(n.role, port.port))) continue
        if (!CS.add((f.constraints ??= {}), "wideJoin", CS.portKey(n.role, port.port))) continue
        widened = true
        log(`[rival-engineers] faction ${ctx.faction.name}: ${n.role} has its ${port.port} port walled in without a seal proof (goal ${g.id}, B387); its plans will use a wider route window`)
      }
      for (const ev of entry.job?.evidence ?? []) {
        // B157: a pipe failure carries the same evidence shape, but `wideJoin` only widens a belt window; the pipe
        // retry works inside its own plan, so do not queue a no-op constraint (and a misleading log).
        if (ev.kind !== "route" || ev.mode === "pipe" || ev.sealed === undefined || ev.sealed.side !== "goal") continue
        const n = f.graph.nodes[ev.sealed.port.module]
        if (n === undefined) continue
        // B256: a port the faction's own layout seals (marked `noFeed` above) is not widened: it relocates instead.
        if (CS.has(f.constraints, "noFeed", CS.portKey(n.role, ev.sealed.port.port))) continue
        if (!CS.add((f.constraints ??= {}), "wideJoin", CS.portKey(n.role, ev.sealed.port.port))) continue
        widened = true
        log(`[rival-engineers] faction ${ctx.faction.name}: ${n.role} has its ${ev.sealed.port.port} port boxed in (goal ${g.id}); its plans will use a wider route window`)
      }
      if (widened) {
        transitionGoal(g, "failed")
        g.deferred = true
        g.reason = `replan with a wider route window: ${g.reason}`
        return
      }
    }
    // B57: a built module's open input proved walled in: no plan can feed it, so it moves and the goal plans again.
    const moved = contest === undefined ? relocateSealed(ctx, g, entry.job?.evidence ?? [], failures) : undefined
    if (moved !== undefined) {
      transitionGoal(g, "failed")
      g.deferred = true
      g.reason = `replan after ${moved}: ${g.reason}`
      return
    }
    // B585 (`full10` seed 3333, 5.5-6 h): its move waits for another goal, so this one waits too (B291 held new goals only:
    // g102 and g103 spent three more plans each on the same walled-in inlet, and 8 failures in a row stopped the game).
    // Only when nothing else failed: another failure needs its own remedy below.
    const sealHeld = GH.sealHeld(f, ctx.tick, ctx.config.stallTicks)
    let sealWait: string | undefined
    for (const x of contest !== undefined ? [] : failures) {
      sealWait = GH.heldBy({ kind: g.kind, edges: g.edges.filter((e) => e.role === x.key) }, sealHeld)
      if (sealWait === undefined) break
    }
    if (sealWait !== undefined) {
      hurryHolders()
      transitionGoal(g, "failed")
      g.deferred = true
      g.busyWait = true
      g.reason = `${sealWait}: ${g.reason}`
      log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} waits: ${sealWait} (B585)`)
      return
    }
    // A plan can prove that the faction's *known* ground is exhausted (no free ore patch in the region, every known
    // patch full, no site for this kind). Retrying cannot help; only more world or a different place can. That is a
    // knowledge failure, not a design failure, so it acts on the FIRST attempt rather than burning MAX_PLAN_ATTEMPTS
    // plans on the search-radius ladder (seed 1376111 died one attempt short of its first exploration), it keeps the
    // goal (`deferred`, attempts intact) instead of replacing it with a freshly minted id, and it pauses its kind (or
    // the ore search) so one exhausted site cannot become a run of failures on new goals.
    // B184 (user, 2026-11-11): a steam block that found no shore is planned inland, fed by a water pump (which needs only
    // a small shore anywhere a pipe reaches). Replan at once; a pump that finds no shore either pauses as before.
    if (contest === undefined) {
      let inland = false
      for (const x of failures) {
        const id = string.match(x.key, "^module:(.*)$")[0]
        const n = id !== undefined ? g.nodes.find((m) => m.id === id) : undefined
        // B403 (`fx10` seed 1212121, 9.4-11.6 h): the surplus burner `oil-complex~4>burner` failed 8 plans "no feasible
        // position" (fail fast): placement had tried its nearest shore points and found every one built out, which it
        // reports as no-position (M7c.8 `deadSites`), so this inland fallback, keyed on no-site, never ran. Either way the
        // block has no usable shore.
        if ((x.failure.kind !== "no-site" && x.failure.kind !== "no-position") || n === undefined || n.generator !== "steam-block" || n.params?.water === "pipe") continue
        if (CS.add((f.constraints ??= {}), "inlandPower", n.role)) inland = true
        log(`[rival-engineers] faction ${ctx.faction.name}: ${n.role} found no shore (goal ${g.id}): planned as an inland steam block fed by a water pump (B184)`)
      }
      if (inland) {
        transitionGoal(g, "failed")
        g.deferred = true
        g.reason = `replan with an inland steam block: ${g.reason}`
        return
      }
    }
    const gone = contest === undefined && g.site === undefined ? exhausted(failures.map((x) => x.failure)) : undefined
    if (gone !== undefined) {
      transitionGoal(g, "failed")
      g.deferred = true
      if (gone.kind === "site") {
        // B580: designed again at once if that gives solar; else power stays steam and the pause below holds.
        if (g.kind === "power" && FR.waterless(failures, g.nodes) && FU.solarForWater(ctx, g, designContext(ctx))) {
          g.reason = `no water for steam, solar instead: ${g.reason}`
          return
        }
        // B53 (user, 2026-10-20): no site in the region (e.g. no shore for a steam block) stays true for a while.
        if (ctx.config.factorySiteRetryMinutes > 0) {
          f.siteRetry ??= {}
          f.siteRetry[g.kind] = ctx.tick + ctx.config.factorySiteRetryMinutes * 3600
          log(`[rival-engineers] faction ${ctx.faction.name}: SITE RETRY PAUSE (B53): ${g.kind} goal ${g.id} found no ${gone.what} site (${g.reason}); no ${g.kind} goal plans for ${ctx.config.factorySiteRetryMinutes} game-min, until tick ${f.siteRetry[g.kind]} (setting factory-site-retry-minutes)`)
        }
        g.reason = `paused: ${g.reason}`
        return
      }
      g.reason = `exploring for ${gone.what}: ${g.reason}`
      // B185 (user, 2026-11-11; trigger proposed): no known patch for a steam block's fuel supply: new power comes from
      // solar fields (built steam blocks keep their capacity) until the exploration finds more patches of it.
      for (const x of failures) {
        const id = string.match(x.key, "^module:(.*)$")[0]
        const n = id !== undefined ? g.nodes.find((m) => m.id === id) : undefined
        if (n === undefined || NF.nodeServes(n) !== "power" || n.generator === "steam-block" || (x.failure.kind !== "no-patch" && x.failure.kind !== "no-position")) continue
        if (!CS.has(f.constraints, "solarPower", gone.what)) log(`[rival-engineers] faction ${ctx.faction.name}: no ${gone.what} for ${n.role} (goal ${g.id}): new power comes from solar fields (B185)`)
        CS.setValue((f.constraints ??= {}), "solarPower", gone.what, patchCount(ctx.faction.brain!.patches, gone.what))
      }
      // B319 (b318s11 seed 11, 4.7 h): a search of another kind (crude for production) does not hold this goal's kind;
      // a power goal whose only coal patch was full failed 152 times back to back (solar needs batteries, so crude). It
      // waits with B53's pause instead.
      if (!EX.exploreFor(ctx, g, gone.what) && ctx.config.factorySiteRetryMinutes > 0) {
        f.siteRetry ??= {}
        f.siteRetry[g.kind] = ctx.tick + ctx.config.factorySiteRetryMinutes * 3600
        log(`[rival-engineers] faction ${ctx.faction.name}: SITE RETRY PAUSE (B319): ${g.kind} goal ${g.id} found no ${gone.what} while the search for ${f.explore?.resource ?? "?"} runs; no ${g.kind} goal plans until tick ${f.siteRetry[g.kind]}`)
      }
      return
    }
    // M7c.8: a radar outpost whose pole line can't reach the base (seed 11: lakes 90-300 tiles wide across the E and S
    // arms) fails the same way on every attempt: the region radius doesn't bound the pole search. It fails at once, so
    // the exploration tries the next arm instead of spending 4 plans per arm (8 failed plans in a row stopped the soak).
    const fixedSite = g.site !== undefined || g.kind === "power" || g.nodes.some((n) => n.generator === "mining-outpost" || n.generator === "pumpjack-field" || n.generator === "water-pump" || n.generator === "steam-block")
    // B192: a roboport goal plans in its grid cell's fixed window (CELL_WINDOW): a wider radius searches the same tiles.
    const cannotHelp = FR.retryCannotHelp(fixedSite, failures) || (g.kind === "robots" && failures.length > 0 && !failures.some((x) => x.failure.kind !== "no-position"))
    // B481: at the region cap a wider radius plans the same region again: the same failure twice is the last attempt.
    const thisFail: FR.FailedAttempt = { reason: g.reason ?? "", revision: entry.job?.sourceRevision, region: { ...entry.request.region } }
    const repeated = contest === undefined && FR.sameFailure(g.lastFail, thisFail)
    g.lastFail = contest === undefined ? thisFail : undefined
    if (repeated && g.attempts < MAX_PLAN_ATTEMPTS) log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} failed twice the same way in the same region: not planned again (B481)`)
    if (g.attempts >= MAX_PLAN_ATTEMPTS || cannotHelp || repeated) {
      if (cannotHelp) FU.markUnreachableMinePatches(ctx, g.id, entry.job!.layout, g.nodes.map((n) => n.id), entry.job!.sitePatches)
      // B315: a pinned crude field whose own pipe found no path on every attempt is not chosen again.
      else {
        const roles = FR.unroutableFields(failures, g.nodes.filter((n) => n.generator === "pumpjack-field").map((n) => n.role))
        if (roles.length > 0) FU.markUnreachableMinePatches(ctx, g.id, entry.job!.layout, g.nodes.filter((n) => roles.indexOf(n.role) >= 0).map((n) => n.id), entry.job!.sitePatches, "has no pipe path out")
        // B467: a new mine on ground no belt leads off is not placed on that patch again.
        const cut = FR.cutOffMines(failures, entry.job?.evidence ?? [], g.nodes.filter((n) => n.generator === "mining-outpost").map((n) => n.role))
        if (cut.length > 0) FU.markUnreachableMinePatches(ctx, g.id, entry.job!.layout, g.nodes.filter((n) => cut.indexOf(n.role) >= 0).map((n) => n.id), entry.job!.sitePatches, "has no belt path out")
      }
      // An idle provider an earlier layer goal built for a route that never came is moved, so the design plans it again
      // with that route toward its (built) consumer instead of leaving it unconnected.
      for (const role of FR.idleProviderMoves(failureFacts)) {
        const n = nodeByRoleIn(f, role)
        if (n === undefined || LO.findModule(f.layout, n.id) === undefined) continue
        FU.relocate(ctx, n, `idle provider ${role}`, `has no route to its built consumer after ${g.attempts} plans (goal ${g.id})`)
      }
      transitionGoal(g, "failed")
      // B191 (trigger user-approved in-session, 2026-11-11): a steam block's fuel route found no path after every plan: solar, as B185's no-patch.
      const fuel = ctx.faction.brain!.catalog.fuel
      // B580: the pump's shores are all built out (B403), or its pipe found no path, on every plan.
      const dry = g.kind === "power" && (FR.waterless(failures, g.nodes) || FR.unreachableFuel(failureFacts, "water", NF.rolePower).length > 0)
      const solar = dry && FU.solarForWater(ctx, g, designContext(ctx))
      for (const role of FR.unreachableFuel(failureFacts, fuel, NF.rolePower)) {
        if (!CS.has(f.constraints, "solarPower", fuel)) log(`[rival-engineers] faction ${ctx.faction.name}: no path for ${fuel} to ${role} after ${g.attempts} plans (goal ${g.id}): new power comes from solar fields (B191)`)
        CS.setValue((f.constraints ??= {}), "solarPower", fuel, patchCount(ctx.faction.brain!.patches, fuel))
      }
      // B53 (user, 2026-10-20): no site in the region (e.g. no shore for a steam block) stays true for a while: goals of
      // this kind wait `factory-site-retry-minutes` instead of planning again at once, forever.
      if (!solar && (dry || failures.some((x) => x.failure.kind === "no-site")) && ctx.config.factorySiteRetryMinutes > 0) {
        f.siteRetry ??= {}
        f.siteRetry[g.kind] = ctx.tick + ctx.config.factorySiteRetryMinutes * 3600
        log(`[rival-engineers] faction ${ctx.faction.name}: SITE RETRY PAUSE (B53): ${g.kind} goal ${g.id} failed all ${g.attempts} plans (${g.reason}; region radius up to ${g.radius}); no ${g.kind} goal plans for ${ctx.config.factorySiteRetryMinutes} game-min, until tick ${f.siteRetry[g.kind]} (setting factory-site-retry-minutes)`)
      }
      // Planned without undergrounds and boxed in: research them before the next try (see needUndergrounds).
      const ug = RT.tiers()[0]?.underground
      const tech = ug !== undefined ? prototypeFacts.unlockedBy(prototypeFacts.recipeForItem(ug) ?? ug) : undefined
      if ((g.kind === "production" || g.kind === "mall") && f.needUndergrounds === undefined && tech !== undefined && !ctx.force.technologies[tech]?.researched && entry.maxUnderground !== undefined) {
        f.needUndergrounds = tech
        log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} failed ${g.attempts} plans without undergrounds: ${tech} is now a prerequisite of production`)
      }
      return
    }
    // A contested plan retries in the same region: the terrain now shows the claim.
    if (contest === undefined) g.radius = math.floor(g.radius * 1.5)
    planGoal(ctx, g)
    return
  }
  const prepared = preparePlanDelta({
    sourceRevision: entry.job!.sourceRevision,
    facts: prototypeFacts,
    layout: entry.job!.layout,
    baseModules: entry.job!.baseModules,
    baseRoutes: entry.job!.baseRoutes,
    addedPoles: entry.job!.poleJob?.added,
    expanded: entry.job!.expanded,
    covered: entry.job!.covered,
  }, f.layout)
  if (prepared.status === "rejected") {
    const decision = prepared.code === "stale-base-revision" ? "stale-plan-rejected" : "invalid-plan-delta"
    recordDiagnostic(ctx.faction, { tick: ctx.tick, kind: "planner", goal: g.id, plan: entry.id, decision, reason: prepared.detail })
    if (prepared.code === "invalid-layout-claims") reportOrphanClaims(ctx, g, prepared.problems)
    log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} discards plan ${entry.id} (${prepared.code}): ${prepared.detail}`)
    RT.removePlan(entry.id)
    g.plan = undefined
    g.reason = `${prepared.code}: ${prepared.detail}`
    if (prepared.code === "stale-base-revision") {
      g.attempts-- // A concurrent logical change is not a failed planning attempt.
      g.staleDiscards = (g.staleDiscards ?? 0) + 1
    }
    else if (g.attempts >= MAX_PLAN_ATTEMPTS) {
      transitionGoal(g, "failed")
      return
    }
    planGoal(ctx, g)
    return
  }
  // B629: on land nobody can walk to? Asked before anything is placed.
  const cut = EX.planCutOff(ctx.faction, f, prepared.delta.layout, prepared.delta.add)
  if (cut !== undefined) {
    log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} discards plan ${entry.id}: the land at ${math.floor(cut.x)},${math.floor(cut.y)} is an island of ${cut.tiles} tiles nobody can walk to (B629)`)
    RT.removePlan(entry.id)
    g.plan = undefined
    g.reason = `on an island at ${math.floor(cut.x)},${math.floor(cut.y)}`
    if (g.attempts >= MAX_PLAN_ATTEMPTS) transitionGoal(g, "failed")
    else planGoal(ctx, g)
    return
  }
  adoptPlan(ctx, g, prepared.delta)
}

/**
 * D36: a finished plan that compared itself with undergrounds. When the alternative is shorter by at least the setting,
 * the goal is given up (deferred, not a failure) and the technology becomes a prerequisite of production and mall goals;
 * the next design plans the same goal again once it is researched. Returns true when deferred.
 */
function deferForLogistics(ctx: Ctx, g: FactoryGoal, entry: NonNullable<ReturnType<typeof RT.getPlannerEntry>>): boolean {
  const results: CompareResult[] = entry.job?.compare?.results ?? []
  if (results.length === 0) return false
  const f = ctx.f
  const d = logisticsFirst(results, ctx.config.logisticsUndergroundMinSaving)
  const research = d.undergrounds
  f.compares ??= []
  f.compares.push({ goal: `${g.id}-a${g.attempts}`, tick: ctx.tick, research, why: d.why })
  if (f.compares.length > 20) f.compares.shift()
  log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} logistics comparison: ${d.why.join("; ")}${research ? "" : ": build the plan as it is"}`)
  if (!research) return false
  const ugTech = d.undergrounds ? unresearchedTech(ctx, "underground") : undefined
  if (ugTech !== undefined) f.needUndergrounds = ugTech
  if (ctx.config.frameDumpIntervalTicks > 0) RT.exportPlanInput(entry, `rival-engineers/plans/${ctx.faction.name}/${g.id}-a${g.attempts}-t${ctx.tick}-deferred.input.lua`)
  RT.removePlan(entry.id)
  transitionGoal(g, "failed")
  g.deferred = true
  g.reason = `research first: ${ugTech ?? "undergrounds"} (${d.why.join("; ")})`
  log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} deferred: ${g.reason}`)
  return true
}

/** The new parts of a finished plan on ground another faction claimed or something foreign stands on, if any. */
function contested(ctx: Ctx, entry: NonNullable<ReturnType<typeof RT.getPlannerEntry>>): string | undefined {
  const job = entry.job!
  const parts: BuildParts = { modules: [], routes: [], poles: [] }
  for (const m of job.layout.modules) if (!job.baseModules[m.id]) parts.modules.push(m.id)
  for (const id of job.layout.routeOrder) if (!job.baseRoutes[id]) parts.routes.push(id)
  for (const id of job.poleJob?.added ?? []) parts.poles.push(id)
  const keys = BL.partTiles(job.layout, parts)
  const claims: Record<string, number> = {}
  let n = 0
  for (const k of keys) {
    const owner = claimOwner(ctx.faction.name, ctx.faction.surface, k)
    if (owner === undefined) continue
    claims[owner] = (claims[owner] ?? 0) + 1
    n++
  }
  const foreign = foreignEntitiesOn(ctx.surface, ctx.faction.force, keys)
  if (n === 0 && foreign.length === 0) return undefined
  const who: string[] = []
  for (const name of storage.factionOrder) if (claims[name] !== undefined) who.push(`${claims[name]} tiles claimed by faction ${name}`)
  if (foreign.length > 0) who.push(`${foreign.length} foreign entities (${foreign[0].name} of ${foreign[0].force.name} at ${foreign[0].position.x},${foreign[0].position.y})`)
  return `contested: ${who.join(", ")}`
}

/**
 * A validated plan delta becomes the faction's layout; its new parts become graph nodes and edges and are built.
 *
 * The phases run in this fixed order. Everything before `f.layout = layout` is pure or diagnostic; after that the
 * function creates Factorio entities and jobs, which cannot be rolled back. The delta is already prepared and
 * validated (revision, indexes, claim owners, logical and claim evidence) by `updatePlanning`, so no decision is made
 * here that the prepared evidence does not already carry:
 *   1. explore bookkeeping and the plan-input frame dump (reads only);
 *   2. swap the persistent layout and add the logical nodes, belt edges and power edges from the delta;
 *   3. pick up bootstrap sites and pole lines the plan's ground evicts (world effects);
 *   4. reserve the taken ground for the bootstrap and claim the new mines' ore fields;
 *   5. start the build job from the delta's physical parts, then add the completed mines' entities.
 * The record in `f.adoption` (adoption-intent.ts) marks the phases. A Lua error part-way leaves it persisted; the next
 * tick sees the goal still planning and re-runs adoption, whose phases are made safe to repeat (idempotent graph adds,
 * evictions and reservations; `entry.build` is reused; completed-mine entities are deduped). The record is cleared at
 * the commit point (the goal becoming `building`).
 */
function adoptPlan(ctx: Ctx, g: FactoryGoal, delta: PlanDelta): void {
  const f = ctx.f
  const entry = RT.getPlannerEntry(g.plan!)!
  const job = entry.job!
  const layout = delta.layout
  const intent = AR.begin(ctx.faction, f, g, entry.id, ctx.tick)
  EX.exploreDone(ctx, g)
  // With frame dumps on (soaks), every adopted plan's input too (before its layout becomes the base): plan-replay
  // fixtures for planner changes (D36).
  if (ctx.config.frameDumpIntervalTicks > 0) RT.exportPlanInput(entry, `rival-engineers/plans/${ctx.faction.name}/${g.id}-a${g.attempts}-t${ctx.tick}.input.lua`, 3000)
  job.layout = layout
  f.layout = layout
  const parts = delta.add
  for (const n of g.nodes) {
    const m = LO.findModule(layout, n.id)
    const def = m?.canonical ?? makeModule(n.generator, n.params)
    const util = n.capacity > 0 ? math.min(1, n.need / n.capacity) : 1
    const node: LogicalNode = {
      id: n.id,
      role: n.role,
      kind: n.kind,
      module: def.id,
      alias: m === undefined && job.alias[n.id] !== undefined ? IDS.moduleId(job.alias[n.id]) : undefined,
      generator: n.generator,
      recipe: def.recipe,
      item: n.item,
      capacity: { inputs: def.rates.inputs, outputs: def.rates.outputs },
      planned: {
        inputs: n.inputs.map((p) => ({ item: p.item, perSecond: p.rate })),
        outputs: [{ item: n.item, perSecond: n.kind === "labs" ? n.need : math.min(n.need, n.capacity) }],
      },
      powerW: n.kind === "power" ? n.capacity : n.powerW * util,
      lifecycle: "building",
      status: "unknown",
      goal: g.id,
      createdTick: ctx.tick,
      homeCluster: n.homeCluster,
      family: n.family,
      serves: n.serves,
      generatedStock: n.generatedStock,
      crew: n.crew,
      feedsNext: n.feedsNext,
    }
    LG.addNode(f.graph, node)
  }
  for (const e of g.edges) {
    const from = roleToId(f, g, e.from)
    const to = roleToId(f, g, e.to)
    if (from === undefined || to === undefined) continue
    const physical = [...(delta.logical.routesByConn[e.role] ?? [])]
    LG.addEdge(f.graph, { id: `e:${e.role}`, role: e.role, kind: "belt", item: e.item, from, fromPort: e.fromPort, to, toPort: e.toPort, plannedRate: e.rate, headroomRate: e.headroomRate, physical, belt: layout.routes[physical[physical.length - 1]]?.belt ?? e.belt, overflow: e.decision.action !== "none" ? e.decision.action : undefined })
  }
  for (const rw of delta.reworked) {
    const r = layout.routes[rw.route]
    const edge = LG.edgeByRole(f.graph, r.conn)
    if (edge !== undefined && r.fluid === undefined) edge.belt = r.belt
  }
  powerEdges(f, delta.logical.poleLines)
  AR.advance(intent, "state")
  // B15 / D51: bootstrap mining sites on the plan's ground make way (picked up first, rebuilt elsewhere).
  // B23 / D52: a whole-patch mine's claim covers its unbuilt footprint too; a site standing on it would block the
  // mine's completion (m6a2-b21l, seed 222: the mall's iron line found the patch full of retired sites). The delta
  // prepared the new parts' tiles and those claims together.
  const taken: Record<number, boolean> = {}
  for (const k of delta.claims.takenTiles) taken[k] = true
  const evicted = evictSites(ctx.faction, ctx.surface, taken, `goal ${g.id} (${g.kind})`)
  // B37: pole lines the plan's modules and routes took are picked up (ghosts cancelled at once); the plan's pole step
  // joined what they powered again. A pole the new lines place at the same spot stays.
  const relaid: Record<string, boolean> = {}
  for (const p of layout.poles ?? []) {
    relaid[`${p.name}@${p.x},${p.y}`] = true
    relaid[`${p.x},${p.y}`] = true
  }
  // B611: a pole of the plan's own modules on an evicted pole's tile, too.
  for (const e of BL.partEntities(layout, { modules: parts.modules, routes: [], poles: [] })) {
    if (prototypes.entity[e.name]?.type !== "electric-pole") continue
    relaid[`${e.name}@${math.floor(e.x)},${math.floor(e.y)}`] = true
    relaid[`${math.floor(e.x)},${math.floor(e.y)}`] = true
  }
  const queued: Record<number, boolean> = {}
  for (const e of evicted) if (e.valid && e.unit_number !== undefined) queued[e.unit_number] = true
  // D71 (b): built evicted poles are picked up once the plan's new poles stand (make before break, `RT.startBuild`).
  // One on the tile of a new pole of another kind is swapped (`swapPole`, B207, B633).
  const breakAfter: LuaEntity[] = []
  for (const p of layout.evictedPoles ?? []) {
    if (relaid[`${p.name}@${p.x},${p.y}`]) continue
    const at = { x: p.x + 0.5, y: p.y + 0.5 }
    const built = WK.findEntities(ctx.surface, { name: p.name, position: at, force: ctx.faction.force, limit: 1 })[0]
    if (built !== undefined && !queued[built.unit_number!]) {
      queued[built.unit_number!] = true
      breakAfter.push(built)
    }
    for (const gh of WK.findEntities(ctx.surface, { ghost_name: p.name, position: at, force: ctx.faction.force, limit: 1 })) destroyEntity(gh)
  }
  dropPolesFromBuilding(ctx.surface, ctx.faction, f.goals, g, layout, RT.getPlannerEntry, BL.partEntities(layout, { modules: parts.modules, routes: [], poles: parts.poles }))
  LP.followPlan(f)
  if ((layout.evictedPoles?.length ?? 0) > 0) log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} evicts ${layout.evictedPoles!.length} poles (B37)`)
  f.layout.evictedPoles = undefined
  AR.advance(intent, "world")
  // The bootstrap keeps its sites and hand-mining off the planned tiles.
  const reserved = ctx.faction.brain!.reserved
  for (const k of BL.partTiles(layout, parts)) reserved[k] = true
  for (const id of parts.modules) {
    const m = LO.findModule(layout, id)!
    for (let x = m.rect.x - 1; x <= m.rect.x + m.rect.w; x++) for (let y = m.rect.y - 1; y <= m.rect.y + m.rect.h; y++) reserved[tkey(x, y)] = true
    claimModuleFields(ctx, m)
  }
  resyncReserved(ctx.faction, layout)
  AR.advance(intent, "build")
  const fuel = ctx.faction.brain!.catalog.fuel
  // A resumed adoption reuses the build job this plan already started instead of duplicating its clear targets.
  const b = entry.build ?? RT.startBuild(entry, { fuel: { item: fuel, count: 5 }, priority: g.kind === "power" ? GH.powerPriority(f, ctx.config.powerFirstShare, ctx.config.factoryBuildPriority, GH.POWER_JOB_PRIORITY) : GH.goalPriority(g, ctx.config.factoryBuildPriority, GH.POWER_JOB_PRIORITY), parts, clear: evicted, breakAfter })
  // P80: what the build clears and swaps goes with it; its pieces wait for them.
  const jobPriority = b.priority ?? ctx.config.factoryBuildPriority
  // B23: a request that completed a built whole-patch mine (wholePatchCandidate): the mine is a base module, so its
  // new entities are not in `parts`. Build them the growth way: evict and clear what stands on the new ground, then
  // ghost and place (`stepBuild` stamps `extraAdd` once the clear is done). The out port of a completed mine is the
  // partial mine's, so no routes move. A resumed adoption skips entities it already queued in `extraAdd`.
  const alreadyAdded: Record<string, boolean> = {}
  for (const s of b.extraAdd ?? []) alreadyAdded[`${s.name}@${s.x},${s.y}`] = true
  for (const completion of delta.mineCompletions) {
    const add: EntitySpec[] = []
    for (const s of completion.entities) {
      if (alreadyAdded[`${s.name}@${s.x},${s.y}`]) continue
      const found = WK.findEntities(ctx.surface, { name: s.name, position: { x: s.x, y: s.y }, force: ctx.faction.force, limit: 1 })
      if (found.length > 0) continue
      add.push(s)
    }
    if (add.length === 0) continue
    const mineTaken: Record<number, boolean> = {}
    for (const s of add) mineTaken[tkey(math.floor(s.x), math.floor(s.y))] = true
    for (const e of evictSites(ctx.faction, ctx.surface, mineTaken, `goal ${g.id} (${g.kind}) mine completion`)) AR.queueClear(ctx.faction, b, e, jobPriority)
    for (const e of RT.obstaclesUnder(ctx.surface, layout, { modules: [completion.module], routes: [], poles: [] }, RT.blastUnlocked(ctx.faction))) AR.queueClear(ctx.faction, b, e, jobPriority)
    // B25: the completion's new entities replace the faction's own earlier structures on their tiles (pole lines
    // and routes placed before the mine's claim): pick them up first, then ghost. The reconcile layer turns the
    // broken edge into a repair goal.
    // B66 (5387208): the entity's whole footprint, not its centre tile: a completed drill's outer rows kept a later
    // route's belts and its ghost could never be placed.
    for (const s of add) {
      const p = prototypes.entity[s.name]
      const side = s.dir === defines.direction.east || s.dir === defines.direction.west
      const w = p !== undefined ? (side ? p.tile_height : p.tile_width) : 1
      const h = p !== undefined ? (side ? p.tile_width : p.tile_height) : 1
      const r = { x: math.floor(s.x - w / 2 + 0.01), y: math.floor(s.y - h / 2 + 0.01), w, h }
      for (const e of WK.findEntities(ctx.surface, { type: ["electric-pole", ...LINE_PIECES], force: ctx.faction.force, area: { left_top: { x: r.x + 0.05, y: r.y + 0.05 }, right_bottom: { x: r.x + r.w - 0.05, y: r.y + r.h - 0.05 } } })) {
        // B37: an evicted pole is already queued.
        if (e.unit_number !== undefined && queued[e.unit_number]) continue
        if (e.unit_number !== undefined) queued[e.unit_number] = true
        AR.queueClear(ctx.faction, b, e, jobPriority)
      }
    }
    // B47: one plan can complete several shared mines; each one's entities join the list (seed 3333: g14 completed n6
    // and n18, n18's list replaced n6's, and n6's poles, the only link to two new modules, were never built).
    b.extraAdd = [...(b.extraAdd ?? []), ...add]
    log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} completes the shared mine ${completion.module}: ${add.length} entities to build`)
  }
  // Tunnel crossings (`planner/tunnel.ts`): a built route this plan's belts cross is rebuilt on those tiles the
  // mine-completion way. Its old belts there are picked up first (the clear phase), then its underground ends are
  // ghosted with the plan's own parts (`extraAdd`), so the crossing belt and the pair go up together.
  const removed: LuaEntity[] = []
  for (const rw of delta.reworked) {
    let cleared = 0
    // eff1 seed 11: a tier upgrade swaps each piece in place (fast-replace) so the line keeps running; only what is not
    // a like-for-like swap is picked up first. A failed swap leaves the old piece, which the stale-piece check before
    // stamping picks up (`stepBuild`), as before.
    const t = BL.tierSwaps(rw.remove, rw.add, (name) => prototypes.entity[name]?.type)
    let swapped = 0
    for (const sw of t.swaps) {
      // Pre-soak review: a resumed adoption queued its swaps already (their new pieces are in `extraAdd`).
      if (alreadyAdded[`${sw.to.name}@${sw.to.x},${sw.to.y}`]) continue
      for (const e of WK.findEntities(ctx.surface, { name: sw.from.name, position: { x: sw.from.x, y: sw.from.y }, force: ctx.faction.force, limit: 1 })) {
        if (e.unit_number !== undefined && queued[e.unit_number]) continue
        if (e.unit_number !== undefined) queued[e.unit_number] = true
        const id = BL.swapMatches(e, sw.from) ? JF.addUpgradeJob(ctx.faction, e, sw.to.name, jobPriority) : undefined
        if (id !== undefined) {
          ;(b.upgradeJobs ??= []).push(id)
          swapped++
          // B500: an underground's other end goes in the same job (not one queued already).
          const other = e.type === "underground-belt" ? (e.neighbours as LuaEntity | undefined) : undefined
          if (other?.unit_number !== undefined && !queued[other.unit_number] && JF.pairSwap(ctx.faction, id, e, t.swaps) !== undefined) {
            queued[other.unit_number] = true
            swapped++
          }
        } else removed.push(e)
      }
    }
    // eff6 seed 3333 (g94), B624: what the rework removes is picked up last (`RT.BuildState.clearLast`), so the line runs on.
    for (const s of t.remove) {
      for (const e of WK.findEntities(ctx.surface, { name: s.name, position: { x: s.x, y: s.y }, force: ctx.faction.force, limit: 1 })) {
        if (e.unit_number !== undefined && queued[e.unit_number]) continue
        if (e.unit_number !== undefined) queued[e.unit_number] = true
        removed.push(e)
        cleared++
      }
    }
    const add = rw.add.filter((s) => !alreadyAdded[`${s.name}@${s.x},${s.y}`])
    for (const s of add) alreadyAdded[`${s.name}@${s.x},${s.y}`] = true
    b.extraAdd = [...(b.extraAdd ?? []), ...add]
    b.closes = [...(b.closes ?? []), ...rw.add]
    log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} reworks ${rw.route}: ${swapped} pieces swapped in place, ${cleared} to pick up, ${add.length - swapped} to build`)
  }
  if (b.upgradeJobs !== undefined || removed.length > 0) {
    // Pre-soak review D1: startBuild cleared a reworked route's own belt under a new tap's splitter (B19) before this
    // loop; that clear waits too.
    const reworkTile: Record<string, boolean> = {}
    for (const rw of delta.reworked) for (const sp of [...rw.add, ...rw.remove]) reworkTile[`${math.floor(sp.x)},${math.floor(sp.y)}`] = true
    for (const id of b.clearJobs) {
      const p = getJob(ctx.faction.board, id)?.payload
      const e = p?.kind === "clear" ? p.target : undefined
      if (e === undefined || !e.valid || !isLine(e.type)) continue
      if (reworkTile[`${math.floor(e.position.x)},${math.floor(e.position.y)}`] && removed.indexOf(e) < 0) removed.push(e)
    }
    RT.pickUpLast(ctx.faction, b, removed, ctx.tick, layout)
    RT.pickUpLinesLast(ctx.faction, b, ctx.tick, layout)
  }
  transitionGoal(g, "building")
  f.adoptions = (f.adoptions ?? 0) + 1
  if (f.adoption === intent) f.adoption = undefined
  g.plannedTick = ctx.tick
  g.progressTick = ctx.tick
  const s = job.stats
  // B580: a steam block or a pump found water after all: the next power may be steam again.
  if (g.nodes.some((n) => n.generator === "steam-block" || n.generator === "water-pump")) CS.remove(f.constraints, "solarPower", "water")
  log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} (${g.kind}) planned in ${entry.scanTicks + entry.planTicks} ticks (work ${s.work}, ${s.searches} searches, ${s.ripups} rip-ups): ${parts.modules.length} modules, ${parts.routes.length} routes, ${parts.poles.length} poles`)
  // B469: an empty pole repair "built" every 70 min while 75% of a mine stood unpowered; the reason was never logged.
  for (const [owner, why] of pairs(job.poleJob?.partial ?? {})) log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} leaves part of ${owner} off the grid: ${why}`)
  ctx.faction.brain!.steps++
  mark(ctx.faction, `${g.kind}-planned`)
}

/**
 * B57/B61: mark every consumer port the failed plan proved sealed as `noFeed`, before relocation (which may wait for
 * another goal) and even when the plan is contested. The design then stops planning providers for a port that cannot
 * receive one. The mark goes with the role when the module moves (`constraints.ts` `dropRole`).
 */
function markSealedNoFeed(ctx: Ctx, evidence: PlanEvidence[], g: FactoryGoal): void {
  const f = ctx.f
  const t = storage.terrains?.[f.terrain]
  if (t === undefined) return
  const view = FU.laneView(ctx.faction, terrainView(t))
  const idOfRole = (role: string): string | undefined => {
    for (const x of g.nodes) if (x.role === role) return x.id
    return LG.nodeByRole(f.graph, role)?.id
  }
  for (const port of FR.noFeedPorts(f.layout, view, evidence, idOfRole, policyFor(ctx.config), RT.longestHop(ctx.force)?.maxUnderground)) {
    const n = f.graph.nodes[port.module]
    if (n === undefined) continue
    if (CS.add((f.constraints ??= {}), "noFeed", CS.portKey(n.role, port.port))) log(`[rival-engineers] faction ${ctx.faction.name}: ${n.role} has its ${port.port} port sealed (goal ${g.id}); its input stays unplanned until the module moves`)
  }
}

/**
 * B57 (seed 555555): the plan's seal check proved the goal end of a connection walled in, and that end is a built
 * module's unconnected input (the labs' green-science input in a pocket). No plan can feed it there: relocate the module
 * (as P36 / B51: deconstructed, out of the layout and graph; the design plans it again). M7d.5: the same for a built
 * provider's output: a later fixed route or a tree at the port can wall it in, and the consumer is innocent. Not while
 * another goal builds a connection to or from the module: until then the goals that need the port wait (`sealHolds`).
 * A producer that feeds something stays (B659): the failed feed is banned (`providerNoTap`), so the design gives the
 * consumer another supplier.
 * Returns what was done, for the goal's reason.
 */
function relocateSealed(ctx: Ctx, g: FactoryGoal, evidence: PlanEvidence[], failures: { key: string }[]): string | undefined {
  const f = ctx.f
  // B63: trust the router's proof. It names the *consumer's own input port* in every measured join failure
  // (3891760 n1.in-fuel, 1376111 n8.in-ore, 6752307 n23.in-iron-plate). The old second opinion here (`sealedInputs`,
  // a 32-tile lane-escape check) disagreed in all three and vetoed the only cheap remedy. A flood that hit the window
  // edge (`edge`) is not enclosure: the wider-window replan above answers that first.
  // B577 (user, in-session 2026-12-27): inputs and outputs by one rule.
  const held = HELD.heldPorts(ctx.faction)
  for (const s of LO.sealedPorts(f.layout, evidence)) {
    const n = f.graph.nodes[s.port.module]
    // B613: the old mine still feeds it (B591): it works until that is let go.
    if (n === undefined || held[`${s.port.module}.${s.port.port}`] === true) continue
    let busy: string | undefined
    for (const o of f.goals) {
      if (o === g || (o.status !== "building" && o.status !== "planning")) continue
      for (const e of o.edges) if (e.from === n.role || e.to === n.role) busy = o.id
    }
    if (busy !== undefined) {
      log(`[rival-engineers] faction ${ctx.faction.name}: ${n.role} (${n.id}) has its ${s.port.port} ${s.side} lane walled in; relocation waits for goal ${busy} (B57)`)
      // B291: goals that need the port wait for that goal instead of failing again.
      ;(f.sealHolds ??= {})[s.side === "output" ? n.role : CS.portKey(n.role, s.port.port)] ??= { goal: busy, tick: ctx.tick }
      continue
    }
    if (s.side === "output" && GH.feedsBuilt(f.graph, n.id)) {
      log(`[rival-engineers] faction ${ctx.faction.name}: ${n.role} (${n.id}) has its ${s.port.port} output lane walled in (goal ${g.id}: ${s.subject}) but feeds others: it stays, and the consumer gets another supplier (B659)`)
      GH.dropHolds(f, n.role)
      // Review: not every failure that brings this proof has banned the feed by now (`failure-rules.ts`), and a
      // connection that found a way at a later try keeps its proof.
      if (!failures.some((x) => x.key === s.subject)) continue
      for (const e of g.edges) if (e.role === s.subject && e.from === n.role && CS.add((f.constraints ??= {}), "providerNoTap", CS.feedKey(e.from, e.to, e.toPort))) return `banning ${s.subject}`
      continue
    }
    if (s.side === "output") {
      // B233: its replacement is planned with this consumer, so the route out is part of choosing its place.
      const [consumer] = string.match(s.subject, "=>([^%.]+)%.")
      if (consumer !== undefined) (f.coPlan ??= {})[n.role] = consumer
    }
    FU.relocate(ctx, n, `B57 ${n.role}`, `has its ${s.port.port} ${s.side} lane walled in (goal ${g.id}: ${s.subject})`)
    return `relocating ${n.role}`
  }
  return undefined
}
