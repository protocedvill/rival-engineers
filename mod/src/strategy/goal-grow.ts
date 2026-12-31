import type { LuaEntity } from "factorio:runtime"
import { failJob, getJob } from "../jobs/board"
import * as JF from "../jobs/faction"
import { prototypeFacts } from "../modules/prototype-facts"
import * as GROW from "../planner/grow"
import { scanChunk, terrainView } from "../planner/terrain"
import * as LIFT from "./lifted"
import { tkey } from "../planner/grid"
import * as LO from "../planner/layout"
import { recordDiagnostic } from "../diagnostic-events"
import * as IDS from "../shared/ids"
import { applyDiff, oldPieces, lazyPlanned, hardGhostFailure, specTiles } from "../planner/conflicts"
import * as RI from "../planner/riders"
import * as BP from "./built-poles"
import * as WK from "../work"
import { evictSites, resyncReserved } from "./evict"
import * as HELD from "../jobs/held"
import * as CS from "./constraints"
import * as NF from "./node-facts"
import { mark } from "./milestone"
import * as LG from "../planner/logical"
import * as RT from "../planner/runtime"
import * as LP from "../planner/live-plan"
import * as ST from "./stage"
import * as UP from "./upgrade-parts"
import * as DS from "./design"
import type { GoalSpec } from "./design"
import * as GH from "./goal-holds"
import { present } from "../shared/present"
import { BUILD_ROUND_TICKS, endRestore, growthTurn, maxUndergroundNow, planning, policyFor, stuckRound, transitionGoal } from "./factory-state"
import type { Ctx, FactoryGoal, GrowRun } from "./factory-state"
import { canMakeEntity } from "./factory-design"
import { claimModuleFields, clearObstacles, failureReasons, powerEdges, replanGhosts } from "./goal-build"
import { takeable } from "../jobs/supply"
import { giveUpGrowth, recountBuilt, unbuiltPieces } from "./give-up"
import { dropPolesFromBuilding } from "./ghost-adopt"
import { isLine } from "../world/line-pieces"
import { partsPlaced, partsReady } from "../jobs/cut-parts"
import { hurryStockedUpgrade } from "./upgrade-wait"
import { recordBadBuild } from "../planner/bad-build"

// Growths and upgrades of built modules, from start to roll-back.

/**
 * D82 a (user decision in-session 2026-11-03): grows built module `gr.node` by upgrading it in place. Each swapped
 * entity is an upgrade job (the crew fast-replaces it: no pick-up, recipe and contents stay); entities the upgraded
 * module no longer needs are picked up. Its new rates raise its draw, which the next design pass carries upstream.
 */
function startUpgrade(ctx: Ctx, gr: NonNullable<GoalSpec["growth"]>): boolean | "wait" {
  const f = ctx.f
  const node = f.graph.nodes[gr.node]!
  const plan = GROW.planUpgrade(f.layout, gr.node, prototypeFacts, canMakeEntity(ctx), policyFor(ctx.config).corridor.preferred)
  if (!plan.ok || plan.prev === undefined) {
    ctx.waiting.push(`${gr.role} short: no upgrade (${plan.reason})`)
    return false
  }
  // Every entity to swap must stand where the layout says: the layout only changes when the world can follow.
  const olds: LuaEntity[] = []
  for (const sw of plan.swaps) {
    const old = WK.findEntities(ctx.surface, { name: sw.from, position: { x: sw.x, y: sw.y }, force: ctx.faction.force, limit: 1 })[0]
    if (old === undefined) {
      CS.setValue((f.constraints ??= {}), "noUpgrade", gr.node, 1)
      ctx.waiting.push(`${gr.role} short: no upgrade (${sw.from} missing at ${sw.x},${sw.y})`)
      log(`[rival-engineers] faction ${ctx.faction.name}: ${gr.role} not upgraded: ${sw.from} missing at ${sw.x},${sw.y}`)
      return false
    }
    olds.push(old)
  }
  // P87 (user, in-session 2026-12-30): it starts once its parts are in stock; until then the crew and their stock rows make them.
  const parts: Record<string, number> = {}
  for (const sw of plan.swaps) {
    const item = prototypeFacts.itemToPlace(sw.to) ?? sw.to
    parts[item] = (parts[item] ?? 0) + 1
  }
  const have: Record<string, number> = {}
  for (const h of takeable(ctx.faction, ctx.config.supplyMinTake)) have[h.item] = (have[h.item] ?? 0) + h.amount
  // What the swaps under way still take is theirs: two upgrades never count the same parts.
  for (const [, j] of pairs(ctx.faction.board.jobs)) if (j.payload.kind === "upgrade" && j.status !== "done" && j.status !== "failed") have[j.payload.item] = (have[j.payload.item] ?? 0) - (j.payload.pair !== undefined ? 2 : 1)
  const wait = UP.partsWait(f, gr.node, parts, have, ctx.tick, ctx.config.stallTicks)
  if (wait === "never") {
    CS.setValue((f.constraints ??= {}), "noUpgrade", gr.node, 1)
    ctx.waiting.push(`${gr.role} short: no parts came for its upgrade`)
    log(`[rival-engineers] faction ${ctx.faction.name}: ${gr.role} not upgraded: no parts came for it in ${ctx.config.stallTicks} ticks (P87)`)
    return false
  }
  if (wait !== undefined) {
    ctx.waiting.push(`${gr.role} upgrade waits for its parts: ${wait} (P87)`)
    return "wait"
  }
  const g: FactoryGoal = {
    id: IDS.goalId(`g${f.nextGoal++}`),
    kind: "grow",
    status: "building",
    nodes: [],
    edges: [],
    techs: [],
    attempts: 1,
    radius: 0,
    createdTick: ctx.tick,
    plannedTick: ctx.tick,
    placed: 0,
    rounds: 0,
    growth: { node: gr.node, units: 0 },
  }
  // Before the node counts for its new size: whether it runs flat out is measured against what stands.
  const priority = GH.growJobPriority(f, node, ctx.config)
  f.goals.push(g)
  f.layout = plan.layout
  LP.followPlan(f)
  const m = LO.findModule(f.layout, gr.node)!
  // B610: a faster belt out lets more of a mine's productivity through, before it is measured again too.
  node.outlet = DS.outletAfter(RT.tiers(), node, plan.prev, m.canonical)
  LG.setNodeDef(node, m.canonical)
  node.lifecycle = "building"
  node.goal = g.id
  const jobs: IDS.JobId[] = []
  for (let k = 0; k < plan.swaps.length; k++) {
    const id = JF.addUpgradeJob(ctx.faction, olds[k], plan.swaps[k].to, priority)
    if (id !== undefined) jobs.push(id)
  }
  for (const e of plan.remove) {
    const found = WK.findEntities(ctx.surface, { name: e.name, position: { x: e.x, y: e.y }, force: ctx.faction.force, limit: 1 })[0]
    if (found !== undefined) jobs.push(JF.addClearJob(ctx.faction, found, priority))
  }
  g.growBuild = { phase: "clear", clearJobs: jobs, add: [], ghosts: [], placeJobs: [], poleJobs: [], priority, upgrade: { prev: plan.prev, swaps: plan.swaps } }
  log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} upgrades ${gr.role} in place (D82 a)${priority > ctx.config.factoryBuildPriority ? " ahead of other builds (P78)" : ""}: ${plan.swaps.length} entities swapped, ${plan.remove.length} picked up (short: ${string.format("%.3g", gr.have)}/${string.format("%.3g", gr.need)})`)
  return true
}

/**
 * D82 a: once its jobs are through, an upgrade checks the world. Swaps still undone get new jobs (a member that could
 * not reach one, a job failed by stall recovery); after `build-stuck-rounds` rounds without progress the module rolls
 * back to its old definition and is not upgraded again this stage (`noUpgrade`). True while the goal is still working.
 *
 * B338 (b337f seed 3333, 8-10.7 h): a rollback used to leave the entities already swapped upgraded ("they only make the
 * module faster"). They disagreed with the restored layout (5 fast belts, 2 assembling-machine-2 and 4 fast inserters in
 * an advanced-circuit block): the next growth picked up 346 of the block's entities and could not place the old tier over
 * them, every repair after it failed the same way ("blocked: stale; at: fast-transport-belt"), and the half-rebuilt block
 * made nothing while blue science starved for 2.7 game-hours. A rollback now restores: the goal keeps working with the
 * swaps reversed (the crew holds the old items from the swaps), re-checking the world each round like the upgrade did,
 * so a swap that lands after the rollback goes back too. It fails once nothing upgraded is left, or when the restore
 * itself gets stuck (it is not rolled back again).
 */
export function upgradeUnfinished(ctx: Ctx, g: FactoryGoal, stalled = false): boolean {
  const b = g.growBuild!
  const up = b.upgrade
  if (up === undefined) return false
  const left: GROW.UpgradeSwap[] = []
  const olds: LuaEntity[] = []
  for (const sw of up.swaps) {
    const old = WK.findEntities(ctx.surface, { name: sw.from, position: { x: sw.x, y: sw.y }, force: ctx.faction.force, limit: 1 })[0]
    if (old === undefined) continue
    left.push(sw)
    olds.push(old)
  }
  if (left.length === 0 && up.restoring === true) {
    endRestore(ctx, g, "restored")
    return true
  }
  if (left.length === 0) {
    b.upgrade = undefined
    b.retryAt = undefined
    return false
  }
  if (!stalled && b.retryAt !== undefined && ctx.tick < b.retryAt) return true
  if (!stalled) {
    g.rounds++
    g.lastRound = ctx.tick
    g.reason = `${left.length} entities not ${up.restoring === true ? "swapped back" : "upgraded"} yet: ${failureReasons(ctx, b.clearJobs)}`
  }
  // B285: `stalled` (open jobs, no progress for `stall-ticks`) rolls back at once.
  if (stalled || stuckRound(ctx, g, left.length)) {
    // B285: swap jobs still open (waiting for an item nobody makes) go with it.
    for (const id of b.clearJobs) failJob(ctx.faction.board, id, up.restoring === true ? "restore gave up" : "upgrade rolled back", ctx.tick)
    if (up.restoring === true) {
      endRestore(ctx, g, `gave up with ${left.length} entities still upgraded`)
      return true
    }
    const node = ctx.f.graph.nodes[g.growth?.node ?? ""]
    const upgradedDef = LO.findModule(ctx.f.layout, g.growth?.node ?? "")?.canonical
    GROW.setModuleDef(ctx.f.layout, g.growth?.node ?? "", up.prev, prototypeFacts, policyFor(ctx.config).corridor.preferred)
    if (node !== undefined) {
      node.outlet = DS.outletAfter(RT.tiers(), node, upgradedDef, up.prev)
      LG.setNodeDef(node, up.prev)
      CS.setValue((ctx.f.constraints ??= {}), "noUpgrade", node.id, 1)
    }
    log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} upgrade rolled back: ${g.reason}`)
    const back: GROW.UpgradeSwap[] = []
    for (const sw of up.swaps) back.push({ x: sw.x, y: sw.y, dir: sw.dir, from: sw.to, to: sw.from })
    b.upgrade = { prev: up.prev, swaps: back, restoring: true }
    b.clearJobs = []
    b.retryAt = undefined
    g.stuck = undefined
    g.lastLeft = undefined
    g.progressTick = ctx.tick
    return true
  }
  b.clearJobs = []
  for (let k = 0; k < left.length; k++) {
    const id = JF.addUpgradeJob(ctx.faction, olds[k], left[k].to, b.priority)
    if (id !== undefined) b.clearJobs.push(id)
  }
  b.retryAt = ctx.tick + BUILD_ROUND_TICKS
  return true
}

/** B571: a growth that a robot build or a supply repair waits for has their priority, its jobs too. It is the last goal. */
export function raiseGrowth(ctx: Ctx, priority: boolean, restores: boolean): void {
  const g = ctx.f.goals[ctx.f.goals.length - 1]
  if (priority) g.priority = true
  if (restores) g.restores = true
  if (g.priority !== true && g.restores !== true) return
  const n = GH.raiseBuild(ctx.faction.board.jobs, GH.goalPriority(g, ctx.config.factoryBuildPriority, GH.POWER_JOB_PRIORITY), g.growBuild)
  log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} has the priority of the ${g.restores === true ? "supply repair" : "priority build"} waiting for it (B571, ${n} jobs raised)`)
}

export function startGrow(ctx: Ctx, spec: GoalSpec): boolean | "wait" {
  const f = ctx.f
  const gr = spec.growth!
  const node = f.graph.nodes[gr.node]
  const under = f.growRuns?.[gr.node]
  const first = under ?? growthTurn(f)
  if (first !== undefined && under?.resuming !== true) {
    ctx.waiting.push(`${gr.role} growth waits for the belts of ${first.spec.growth!.role}'s growth to be planned (B648)`)
    return "wait"
  }
  if (gr.upgrade === true && node !== undefined && node.lifecycle === "built") {
    // P137: an upgrade runs beside anything but a build of the same module.
    const by = GH.placingOwners(f, ctx.tick, ctx.config.stallTicks, (id) => RT.getPlannerEntry(id)?.build, true)[gr.node]
    if (by === undefined) return startUpgrade(ctx, gr)
    ctx.waiting.push(`${gr.role} upgrade waits for ${by} to finish building it (P137)`)
    return "wait"
  }
  if (gr.units < 1 || node === undefined || node.lifecycle !== "built") {
    ctx.waiting.push(`${gr.role} short (${string.format("%.3g", gr.have)}/${string.format("%.3g", gr.need)}): cannot expand`)
    return false
  }
  // B249 (bench10 seed 44444): a plan that takes game-hours (a 650-tile belt search) was discarded twice as stale: a
  // growth changed the layout while it planned, and each attempt started over. Once a goal's plan has been discarded
  // so, growths wait while that goal plans again, so it can finish. Codex review: never power or its fuel (a blackout
  // costs more than another attempt).
  // B253 (Codex review): a growth changes the layout too; it waits for a stuck build's turn like a new plan.
  const rw = GH.rerouteWaiting(ctx.f, ctx.tick, ctx.config.stallTicks)
  if (rw !== undefined && !NF.servesPower(node, gr.role)) {
    ctx.waiting.push(`${gr.role} growth waits for a stuck build's turn to plan (${rw}; B253)`)
    return "wait"
  }
  const slow = planning(f)
  if (slow !== undefined && (slow.staleDiscards ?? 0) > 0 && !NF.servesPower(node, gr.role)) {
    ctx.waiting.push(`${gr.role} growth waits for goal ${slow.id}'s plan (discarded as stale before; B249)`)
    return "wait"
  }
  // B98 (seed 2034469): a growth plan can take a minute of game time to compute (a whole-patch mine's move); one that
  // had to wait for a goal still building is not planned again until that goal is done.
  const blocker = f.growWaits?.[gr.node]
  if (blocker !== undefined) {
    // B479: or for a goal (a repair) placing belts it reroutes.
    const held = f.goals.find((x) => x.id === blocker)
    if (held !== undefined && GH.holdsPieces(ctx.tick, ctx.config.stallTicks, held, true)) {
      ctx.waiting.push(`${gr.role} growth waits for ${blocker} to finish placing belts it reroutes (B479)`)
      return "wait"
    }
    if (f.graph.nodes[blocker]?.lifecycle === "building" && !GH.nodeGoalStalled(f, ctx.tick, ctx.config.stallTicks, blocker)) {
      ctx.waiting.push(`${gr.role} growth waits for ${f.graph.nodes[blocker].goal ?? blocker} to finish building`)
      return "wait"
    }
    delete f.growWaits![gr.node]
  }
  const t = storage.terrains?.[f.terrain]
  if (t === undefined) return false
  // M6a.2 (seed 222): ore under a mining module's growth may be worked out since the last scan: look again.
  const gm = LO.findModule(f.layout, gr.node)
  if (gm?.canonical.anchor?.resource !== undefined) {
    const scan = { ...gm.rect }
    for (const area of [...LO.growthUnitRects(gm, gr.units, "head"), ...LO.growthUnitRects(gm, gr.units, "tail"), LO.growthArea(gm) ?? gm.rect]) {
      const right = math.max(scan.x + scan.w, area.x + area.w)
      const bottom = math.max(scan.y + scan.h, area.y + area.h)
      scan.x = math.min(scan.x, area.x)
      scan.y = math.min(scan.y, area.y)
      scan.w = right - scan.x
      scan.h = bottom - scan.y
    }
    for (let cx = math.floor(scan.x / 32); cx <= math.floor((scan.x + scan.w + 2) / 32); cx++) {
      for (let cy = math.floor(scan.y / 32); cy <= math.floor((scan.y + scan.h + 2) / 32); cy++) if (ctx.surface.is_chunk_generated({ x: cx, y: cy })) scanChunk(t, ctx.surface, cx, cy)
    }
  }
  const policy = policyFor(ctx.config)
  // B58 follow-up / 7718665: growth must obey the same underground cap as a normal plan. Before `logistics` that is 1
  // (no undergrounds); otherwise a growth can ghost underground belts with no craftable recipe and deadlock research.
  const tier = GROW.limitUnderground(RT.tiers()[0], maxUndergroundNow(ctx))
  // Codex review (bench15 capped growth): a strip mine may have fewer ore-backed units than its shape allows; a request
  // for all of them would fail outright and, three times over, mark it short. It grows as far as its ore runs.
  if (node.kind === "outpost" && gr.reclaim !== true && gr.units > 1) {
    const ore = GROW.maxExpandable(f.layout, RT.claimView(ctx.faction.name, ctx.faction.surface, terrainView(t), false), prototypeFacts, policy, gr.node)
    if (ore >= 1 && ore < gr.units) gr.units = ore
  }
  // B648: this call gets what a goal's plan gets between two looks of the brain; longer belt searches go on in the next ticks.
  const run: GrowRun = under ?? { jobs: {}, work: 0, spec, revision: LO.layoutRevision(f.layout) }
  const pace = { run, budget: ctx.config.plannerWorkPerTick * ctx.config.brainIntervalTicks, maxWork: ctx.config.plannerMaxPlanWork }
  const plan = GROW.planGrowth(f.layout, RT.growthClaimView(ctx.faction.name, ctx.surface, terrainView(t)), prototypeFacts, policy, tier, gr.node, gr.units, ctx.entities.pole ?? "small-electric-pole", `poles:g${f.nextGoal}:`, gr.reclaim === true, true, ctx.config.factoryGrowMaxPickup, RI.ridersOf(f.graph, f.layout), pace)
  if (plan.pending) {
    ;(f.growRuns ??= {})[gr.node] = run
    ctx.waiting.push(`${gr.role} growth: its belts are being planned (B648)`)
    return "wait"
  }
  if (under !== undefined) delete f.growRuns![gr.node]
  if (plan.ok) {
    plan.reason = BP.keepPower(ctx.surface, ctx.faction.force, f.layout, plan, RT.growthClaimView(ctx.faction.name, ctx.surface, terrainView(t)), policy, `poles:g${f.nextGoal}:`, ctx.entities.pole ?? "small-electric-pole")
    if (plan.reason !== undefined) plan.ok = false
  }
  if (!plan.ok) {
    f.growthDiagnostics ??= {}
    // B293: the same failure as its last try (the same blocking tile) means nothing around it changed: the growth is
    // blocked now, not after GROW_MAX_FAILS tries. acc10 seed 222: the advanced-circuit row failed "blocked at 23,479"
    // twice, hours apart, then the stage change reset its count; no parallel row came and blue stayed at 5/min.
    const repeated = f.growthDiagnostics[gr.node]?.reason === (plan.reason ?? "unknown")
    f.growthDiagnostics[gr.node] = { tick: ctx.tick, reason: plan.reason ?? "unknown", units: gr.units }
    recordDiagnostic(ctx.faction, { tick: ctx.tick, kind: "planner", decision: "growth-rejected", reason: plan.reason, data: { node: gr.node, role: gr.role, units: gr.units } })
    ctx.waiting.push(`${gr.role} short: expansion failed (${plan.reason})`)
    // D55: a re-claim that finds no better part of the patch is no growth failure (the mine is relocated instead).
    if (gr.reclaim === true) return false
    const c = (f.constraints ??= {})
    // B648: nor would one that used up its work find more the next time.
    const spent = pace.maxWork > 0 && run.work >= pace.maxWork
    const fails = repeated || spent ? ST.GROW_MAX_FAILS : (CS.value(c, "growFails", gr.role) ?? 0) + 1
    CS.setValue(c, "growFails", gr.role, fails)
    // B60: after its growth attempts are spent, this provider is a fixed-capacity member of its group. The design
    // keeps it and adds a parallel provider for the residual; it is never deconstructed.
    if (fails >= ST.GROW_MAX_FAILS) {
      // B262 (Codex review): this rule wants it short too; the sealed-input cleanup must not unmark it.
      CS.remove(c, "sealedShort", gr.role)
      if (CS.add(c, "providerShort", gr.role)) {
        log(`[rival-engineers] faction ${ctx.faction.name}: ${gr.role} stays at its current capacity; planning a parallel provider`)
      }
    }
    // B182 (user, 2026-11-11: the cap stays off): no cluster-1 cap any more. The B60 parallel provider above makes the residual of a module
    // that can't grow; capping the whole cluster shrank every cluster-1 module and compounded (seed 11: 0.092 -> 0.012).
    log(`[rival-engineers] faction ${ctx.faction.name}: ${gr.role} cannot grow by ${gr.units} units (failure ${fails}): ${plan.reason}`)
    return false
  }
  // B596: what an earlier growth of it left out is built now, so all of it counts again.
  if (node.builtShare !== undefined) for (const e of unbuiltPieces(ctx, plan.layout, gr.node, plan.add)) plan.add.push(e)
  // B293: a planned growth starts the repeat check afresh.
  if (f.growthDiagnostics !== undefined) delete f.growthDiagnostics[gr.node]
  // B52 (seed 3333): a growth that reroutes a connection still being built (its producer or consumer under
  // construction) leaves that goal placing its old copy of the route. Wait for it; no growth failure.
  for (const id of f.graph.edgeOrder) {
    const e = f.graph.edges[id]
    if (e.kind !== "belt" || plan.rerouted.indexOf(e.role) < 0) continue
    for (const end of present(e.from, e.to)) {
      const other = end !== gr.node ? f.graph.nodes[end] : undefined
      if (other === undefined || other.lifecycle !== "building") continue
      // M7c: a stalled goal places nothing, so the growth does not wait for it (it may be what the goal waits for).
      if (GH.nodeGoalStalled(f, ctx.tick, ctx.config.stallTicks, other.id)) continue
      ctx.waiting.push(`${gr.role} growth waits for ${other.goal ?? other.id} to finish building (it reroutes ${e.role})`)
      f.growWaits ??= {}
      f.growWaits[gr.node] = other.id
      return "wait"
    }
  }
  // B479 (`rn60` seed 3891760, 8.8-9.3 h): B52 looks at nodes, and a repair has none. Growth g126 rerouted the iron ore
  // trunk that repair g122 was still placing; g126 met g122's ghosts and g122 met g126's layout, both were abandoned with
  // the old trunk picked up, and iron was short for five game-hours. It waits as another repair would (B180).
  const changed: string[] = []
  for (const e of [...plan.remove, ...plan.add]) if (changed.indexOf(e.owner) < 0 && (f.layout.routes[e.owner] !== undefined || LO.findModule(f.layout, e.owner) !== undefined)) changed.push(e.owner)
  const placing = GH.placingOwners(f, ctx.tick, ctx.config.stallTicks, (id) => RT.getPlannerEntry(id)?.build, true)
  const busy = changed.find((o) => placing[o] !== undefined)
  if (busy !== undefined) {
    ctx.waiting.push(`${gr.role} growth waits for ${placing[busy]} to finish placing ${busy} (B479)`)
    f.growWaits ??= {}
    f.growWaits[gr.node] = placing[busy]
    return "wait"
  }
  // B242 (after B52: Codex review, a route still being built is waited for, not counted) (bench seed 3333, game min 199): growing one steel smelter by a unit planned 2584 entities to pick up, half
  // the base, its power plant's coal lines too; the whole base lost power and science stopped for hours. A growth
  // that disrupts more than the cap is refused at once: the module keeps its capacity and the design plans a
  // parallel provider for the rest (B60), which leaves everything built running.
  // B342 (user, 2026-12-06, in-session): the cap counts what the growth interrupts for others (shared trunks, other
  // modules' routes, pole lines), not the module's own entities and routes: those stop only the module being rebuilt.
  const maxPickup = ctx.config.factoryGrowMaxPickup
  // A worn-out mine moving to the next part of its patch (D55) has no cap: P138 keeps its lines but for the stretch in the way.
  const capped = maxPickup > 0 && gr.reclaim !== true
  const interrupts = capped ? GROW.interruptingPickups(f.layout, gr.node, plan.remove).length : 0
  if (interrupts > maxPickup && capped) {
    const c = (f.constraints ??= {})
    CS.setValue(c, "growFails", gr.role, ST.GROW_MAX_FAILS)
    // B262 (Codex review): this rule wants it short too; the sealed-input cleanup must not unmark it.
    CS.remove(c, "sealedShort", gr.role)
    CS.add(c, "providerShort", gr.role)
    recordDiagnostic(ctx.faction, { tick: ctx.tick, kind: "planner", decision: "growth-rejected", reason: "too disruptive", data: { node: gr.node, role: gr.role, units: gr.units, remove: plan.remove.length, interrupts } })
    ctx.waiting.push(`${gr.role} short: its growth would pick up ${plan.remove.length} entities, ${interrupts} of other flows (cap ${maxPickup}); a parallel provider is planned`)
    log(`[rival-engineers] faction ${ctx.faction.name}: ${gr.role} growth by ${gr.units} units would pick up ${plan.remove.length} entities, ${interrupts} of other flows (cap ${maxPickup}); planning a parallel provider instead (B242, B342)`)
    return false
  }
  const priority = GH.growJobPriority(f, node, ctx.config)
  const g: FactoryGoal = {
    id: IDS.goalId(`g${f.nextGoal++}`),
    kind: "grow",
    status: "building",
    nodes: [],
    edges: [],
    techs: [],
    attempts: 1,
    radius: 0,
    createdTick: ctx.tick,
    plannedTick: ctx.tick,
    placed: 0,
    rounds: 0,
    growth: { node: gr.node, units: gr.units },
  }
  f.goals.push(g)
  const replacesRoutes = plan.remove.some((e) => f.layout.routes[e.owner] !== undefined)
  // B596 (review): what the whole module made, not what an earlier growth given up left of it: this one builds that too.
  const before = LO.findModule(f.layout, gr.node)?.canonical.rates ?? LG.withoutGain(node)
  f.layout = plan.layout
  // B37: the evicted poles are in `plan.remove`; the new lines join the power edges.
  dropPolesFromBuilding(ctx.surface, ctx.faction, f.goals, g, f.layout, RT.getPlannerEntry, plan.add)
  LP.followPlan(f)
  f.layout.evictedPoles = undefined
  powerEdges(f)
  const m = LO.findModule(f.layout, gr.node)!
  node.builtShare = undefined
  LG.setNodeDef(node, m.canonical)
  node.lifecycle = "building"
  node.goal = g.id
  // Their new routes (a splitter tap: its root's too; B503: a covered merge, those of the connection it rides on).
  RI.followRoutes(f.graph, f.layout, plan.job?.covered, plan.rerouted)
  const clearJobs: IDS.JobId[] = []
  const taken: Record<number, boolean> = {}
  for (const e of plan.add) {
    const p = prototypes.entity[e.name]
    const sideways = e.dir === defines.direction.east || e.dir === defines.direction.west
    const w = p !== undefined ? (sideways ? p.tile_height : p.tile_width) : 1
    const h = p !== undefined ? (sideways ? p.tile_width : p.tile_height) : 1
    const x1 = math.floor(e.x - w / 2 + 0.01)
    const y1 = math.floor(e.y - h / 2 + 0.01)
    for (let x = x1; x < x1 + w; x++) for (let y = y1; y < y1 + h; y++) taken[tkey(x, y)] = true
  }
  for (const e of evictSites(ctx.faction, ctx.surface, taken, `goal ${g.id} (grow ${gr.role})`)) clearJobs.push(JF.claimClearJob(ctx.faction, e, priority))
  const old = oldPieces(ctx.surface, ctx.faction, plan.remove)
  // Delay route pickups until compatible replacements stand (B360). For pole-only work, keep D71's pole handover.
  const breakAfter = replacesRoutes ? old : old.filter((e) => e.type === "electric-pole")
  const pickUp = (e: LuaEntity): void => {
    const id = JF.addClearJob(ctx.faction, e, priority)
    clearJobs.push(id)
  }
  if (!replacesRoutes) for (const e of old) if (breakAfter.indexOf(e) < 0) pickUp(e)
  const reserved = ctx.faction.brain!.reserved
  for (let x = m.rect.x - 1; x <= m.rect.x + m.rect.w; x++) for (let y = m.rect.y - 1; y <= m.rect.y + m.rect.h; y++) reserved[tkey(x, y)] = true
  claimModuleFields(ctx, m)
  for (const rid of f.layout.routeOrder) if (plan.rerouted.indexOf(f.layout.routes[rid].conn) >= 0) for (const k of f.layout.routes[rid].tiles) reserved[k] = true
  // M6a.2: the tiles the growth gave up (old route tiles, the old footprint's margin) are free again.
  resyncReserved(ctx.faction, f.layout)
  const buildOpts = { fuel: { item: ctx.faction.brain!.catalog.fuel, count: 5 }, priority }
  const poleWait: RT.PoleWait = { specs: [], blockers: [] }
  const poleJobs = breakAfter.length === 0 ? [] : replacesRoutes
    ? RT.placeBeforeBreak(ctx.surface, ctx.faction, plan.add.filter((e) => e.owner !== gr.node || prototypes.entity[e.name]?.type === "electric-pole"), clearJobs, old, RT.beforeBreak, buildOpts, poleWait)
    : RT.placeReplacementPoles(ctx.surface, ctx.faction, plan.add, clearJobs, breakAfter, buildOpts, poleWait)
  // B614, B624: a line's old pieces go in the order `updateGrowing` gives them, also when nothing could be placed first.
  const staged = breakAfter.length > 0
  g.growBuild = { phase: staged ? "poles" : "clear", clearJobs, add: plan.add, ghosts: [], placeJobs: [], poleJobs, poleWait, breakAfter: staged ? breakAfter : undefined, priority, before }
  log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} grows ${gr.role} by ${gr.units} units${priority > ctx.config.factoryBuildPriority ? " ahead of other builds (P78)" : ""}: ${plan.remove.length} entities to pick up, ${plan.add.length} to build, rerouted ${plan.rerouted.join(", ")}${plan.keptWhy !== undefined ? ` (routes not kept: ${plan.keptWhy})` : ""}`)
  return true
}

/** Exported for tests. */
export function updateGrowing(ctx: Ctx, g: FactoryGoal): void {
  const b = g.growBuild!
  const board = ctx.faction.board
  if (b.phase === "poles") {
    // B375 (`b374s33` seed 3333, 10.7 h): pieces placed before the pick-up (D71 b, B360) are progress, as clear jobs are
    // (D82 a). Repair g145 placed 968 of them and still read as stalled, so B180 held nothing for it and another repair
    // rerouted the same port under it; g145's next stamp met the new ghosts.
    let placed = 0
    for (const id of b.poleJobs ?? []) if (getJob(board, id)?.status === "done") placed++
    let clearing = false
    for (const id of b.clearJobs) {
      const s = getJob(board, id)?.status
      if (s === "done") placed++
      else if (s !== undefined && s !== "failed") clearing = true
    }
    if (placed > (b.polesDone ?? 0)) g.progressTick = ctx.tick
    b.polesDone = placed
    if (RT.stagedPolesPending(ctx.surface, ctx.faction, b, { fuel: { item: ctx.faction.brain!.catalog.fuel, count: 5 }, priority: b.priority })) return
    // B624: the line is cut once nothing else is left to clear.
    if (clearing || clearObstacles(ctx, b, b.priority)) return
    if (RT.takenPolesPending(ctx.surface, ctx.faction, b)) return
    // B614: only the old pieces in the way of the last new ones go before them, and both ahead of other building: the line
    // is cut meanwhile. What else is left of the old line is picked up as ordinary work, and nothing waits for it.
    const old = (b.breakAfter ?? []).filter((e) => e.valid)
    if (old.some((e) => isLine(e.type))) {
      if (!partsReady(ctx.faction, g.id, RT.notStanding(ctx.surface, ctx.faction, b.add))) return
      b.cut = true
    }
    const first: Record<number, boolean> = {}
    for (const e of RT.inTheWay(ctx.surface, ctx.faction, b.add, old)) {
      first[e.unit_number ?? 0] = true
      b.clearJobs.push(JF.claimClearJob(ctx.faction, e, b.cut === true ? HELD.SWITCH_JOB_PRIORITY : b.priority ?? ctx.config.factoryBuildPriority))
    }
    for (const e of old) if (first[e.unit_number ?? 0] !== true) JF.claimClearJob(ctx.faction, e, ctx.config.factoryBuildPriority)
    b.breakAfter = undefined
    b.poleWait = undefined
    b.phase = "clear"
    return
  }
  if (b.phase === "clear") {
    let cleared = 0
    let open = false
    for (const id of b.clearJobs) {
      const j = getJob(board, id)
      if (j?.status === "done") cleared++
      else if (j !== undefined && j.status !== "failed") open = true
    }
    // D82 a (Codex review): a finished clear or swap job is progress, so a long upgrade is not taken for a stall.
    if (cleared > (b.cleared ?? 0)) g.progressTick = ctx.tick
    b.cleared = cleared
    // B285 (`acc8` seed 222): an upgrade's swap jobs waited 4.6 game-hours for steel furnaces nobody could make. Its
    // rounds only count once the jobs are through, so it never rolled back, and as the active growth it held every other
    // growth (the steam block's too, so all production). Open jobs with no progress for `stall-ticks` roll it back.
    if (b.upgrade !== undefined && GH.upgradeStalled(g, open, ctx.tick, ctx.config.stallTicks)) {
      // B461: its items are in stock, only the crew was busy: it goes ahead of other builds once.
      if (hurryStockedUpgrade(ctx.faction, g, ctx.config.supplyMinTake, ctx.tick, GH.goalPriority({ restores: true }, ctx.config.factoryBuildPriority, GH.POWER_JOB_PRIORITY))) return
      g.reason = `upgrade made no progress for ${ctx.config.stallTicks} ticks: ${failureReasons(ctx, b.clearJobs)}`
      upgradeUnfinished(ctx, g, true)
      return
    }
    if (open) return
    if (upgradeUnfinished(ctx, g)) {
      b.cleared = 0
      return
    }
    if (b.retryAt !== undefined && ctx.tick < b.retryAt) return
    if (clearObstacles(ctx, b, b.priority)) return
    b.add = LP.asPlanned(ctx.f.layout, b.add)
    // One planned-key map for the stamp and its failure check (nothing changes a layout in between).
    const planned = lazyPlanned(ctx.faction, ctx.f.layout)
    const d = applyDiff(ctx.surface, ctx.faction, [], b.add, { fuel: { item: ctx.faction.brain!.catalog.fuel, count: 5 }, priority: b.priority ?? ctx.config.factoryBuildPriority }, ctx.f.layout, planned)
    for (const gh of d.ghosts) b.ghosts.push(gh)
    for (const id of d.placeJobs) b.placeJobs.push(id)
    partsPlaced(ctx.faction, g.id)
    if (b.cut === true) HELD.hurryLines(ctx.faction, b.placeJobs)
    // B99: say so (a clear job that failed leaves its entity standing, and the goal ends with nothing placed).
    // B138 (random seed 1212121): two route belts could not be ghosted, but the growth still reported "grew" because
    // the failed specs were only logged. Retry them with backoff; after `build-stuck-rounds`, abandon the growth like a
    // stuck ghost instead of silently finishing with a hole.
    b.failed = d.failed
    b.failedSpecs = d.failedSpecs
    // B509 (`ae06fix` seed 3333, 9.8 h): old belts under this growth's undergrounds had pick-up jobs nobody waited for. Ten
    // rounds of 30 s passed before the crew got there, and an ore line's growth was given up with its old belts gone.
    for (const id of d.clearJobs) b.clearJobs.push(id)
    if (d.failed.length > 0) {
      // B144: a blocker a retry cannot clear rejects this growth at once (same cleanup as the stuck-round exit below).
      // B407 (`rx12` seed 8646103, 5.5 h): a growth has already picked up what it replaces. g84 had taken out 529 pieces
      // of an ore trunk's mine when one piece found "no blocker", and was abandoned at once. With nothing named in the way
      // it retries like a leftover ghost, and is abandoned after `build-stuck-rounds`.
      const hard = hardGhostFailure(ctx.surface, ctx.faction, ctx.f.layout, d.failedSpecs ?? [], planned)
      if (hard?.unnamed === true) log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} retries: ${hard.reason}`)
      if (hard !== undefined && !hard.unnamed) {
        recordBadBuild(ctx.faction, g.nodes.map((n) => n.role), hard.tiles, ctx.tick, `grow: ${hard.reason}`)
        giveUpGrowth(ctx, g, (x) => transitionGoal(x, "failed"))
        log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} growth blocked: ${hard.reason}`)
        return
      }
      g.rounds++
      g.lastRound = ctx.tick
      g.reason = `${d.failed.length} ghosts could not be created (round ${g.rounds}): ${d.failed.slice(0, 4).join("; ")}`
      log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} cannot place ${d.failed.length}: ${d.failed.slice(0, 4).join("; ")}`)
      b.retryAt = ctx.tick + BUILD_ROUND_TICKS
      // B402 (`fx10` seed 3333, 3.7-8 h): a retired bootstrap furnace stood under one of growth g48's underground belts
      // ("blocked: stale; at: stone-furnace"). "Stale" is retryable because the site's retire job or a build's clear job
      // picks the part up, but the clear job (B345 `evictSites`) only ran for tiles under leftover *ghosts*, and this
      // ghost could never be created: 10 rounds, BUILD STUCK, and the growth was abandoned after it had already picked up
      // the old coal belts. The root coal trunk kept a hole and every coal consumer downstream starved (fail fast at 8 h).
      // A failed piece's tiles get the same eviction as a leftover ghost's.
      const under: Record<number, boolean> = {}
      for (const e of d.failedSpecs ?? []) for (const k of specTiles(e)) under[k] = true
      for (const e of evictSites(ctx.faction, ctx.surface, under, `goal ${g.id}'s unplaced pieces`)) b.clearJobs.push(JF.claimClearJob(ctx.faction, e, b.priority ?? ctx.config.factoryBuildPriority))
      if (stuckRound(ctx, g, d.failed.length)) giveUpGrowth(ctx, g, (x) => transitionGoal(x, "failed"))
      return
    }
    b.retryAt = undefined
    b.failedSpecs = undefined
    b.phase = "place"
    return
  }
  let done = 0
  let open = false
  for (const id of b.placeJobs) {
    const j = getJob(board, id)
    if (j?.status === "done") done++
    else if (j !== undefined && j.status !== "failed") open = true
  }
  if (done > g.placed) {
    ctx.faction.brain!.steps += done - g.placed
    g.placed = done
    g.progressTick = ctx.tick
  }
  if (open) return
  if (LIFT.restoreLifted(g, ctx.faction, b.ghosts, () => RT.layoutEntityKeys(ctx.f.layout))) return
  const left = b.ghosts.filter((gh) => gh.valid)
  if (left.length > 0) {
    if (ctx.tick - (g.lastRound ?? 0) < BUILD_ROUND_TICKS) return
    g.lastRound = ctx.tick
    g.rounds++
    g.reason = `${left.length} ghosts left (round ${g.rounds}): ${failureReasons(ctx, b.placeJobs)}`
    if (stuckRound(ctx, g, left.length)) {
      // B20: a growth that keeps failing to place is abandoned: its leftover ghosts go, the module counts as built with
      // what stands, and it is not grown again this stage.
      giveUpGrowth(ctx, g, (x) => transitionGoal(x, "failed"))
      return
    }
    const fake = { placeJobs: [] as IDS.JobId[], fuel: { item: ctx.faction.brain!.catalog.fuel, count: 5 }, priority: b.priority ?? ctx.config.factoryBuildPriority, phase: "place" }
    replanGhosts(ctx, g, fake as never, left, ctx.f.layout)
    b.placeJobs = fake.placeJobs
    if (b.cut === true) HELD.hurryLines(ctx.faction, b.placeJobs)
    return
  }
  b.phase = "done"
  transitionGoal(g, "done")
  g.builtTick = ctx.tick
  // B375: edges whose routes this build placed are measured again before any remedy judges them.
  const rebuilt: Record<string, boolean> = {}
  for (const s of b.add) rebuilt[s.owner] = true
  LG.markEdgesBuilt(ctx.f.graph, rebuilt, ctx.tick, (rids) => LO.itemWay(ctx.f.layout, rids, RT.beltSpeed))
  if (g.growth !== undefined) rebuilt[g.growth.node] = true
  recountBuilt(ctx, rebuilt)
  if (g.growth === undefined) {
    // A reconciler repair: its pieces are back.
    mark(ctx.faction, `${g.kind}-built`)
    log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} (${g.kind}) done at tick ${ctx.tick} (${g.placed} placements)`)
    return
  }
  const node = ctx.f.graph.nodes[g.growth.node]
  if (node !== undefined) {
    node.lifecycle = "built"
    node.builtTick = ctx.tick
  }
  mark(ctx.faction, "grow-built")
  log(`[rival-engineers] faction ${ctx.faction.name}: goal ${g.id} grew ${node?.role ?? `${g.growth.node} (no longer in the graph)`} at tick ${ctx.tick}`)
}
