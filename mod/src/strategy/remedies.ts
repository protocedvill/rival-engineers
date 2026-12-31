import { getConfig } from "../config"
import type { Config } from "../config"
import * as JF from "../jobs/faction"
import type { FactionState } from "../jobs/types"
import { prototypeFacts } from "../modules/prototype-facts"
import * as GROW from "../planner/grow"
import { terrainView } from "../planner/terrain"
import * as LO from "../planner/layout"
import * as IDS from "../shared/ids"
import { cloggedBelts } from "../planner/conflicts"
import { BAD_SHARE, BUSY_SHARE, MIN_ACTIVE, newReconcileState, reconcile, recordRemedy } from "./reconcile"
import type { ReconcileParams, Remedy, RemedyKind } from "./reconcile"
import * as WK from "../work"
import * as FU from "./fuel"
import * as CS from "./constraints"
import * as LFT from "./line-fault"
import * as LG from "../planner/logical"
import type { LogicalEdge, LogicalNode } from "../planner/logical"
import * as RT from "../planner/runtime"
import * as ST from "./stage"
import * as MS from "./measure"
import * as GH from "./goal-holds"
import { isFuel, parsePairs, plannerBusy, planning, policyFor } from "./factory-state"
import type { Ctx, FactoryState } from "./factory-state"
import { canMakeEntity } from "./factory-design"
import { upkeep } from "./upkeep"
import { raiseGrowth, startGrow } from "./goal-grow"
import { trackLimits } from "./bottleneck"
import { tapSplitters, uses } from "./mall-first"
import { expireReadings, probeMaxAgeFor, probeableCount } from "./probe-pick"

/**
 * B648: goes on with the growths whose belts are planned over several ticks, each once its search under way is over. On a
 * layout that has changed since it starts again; what it used counts on, so `planner-max-plan-work` ends that too.
 */
export function resumeGrowths(ctx: Ctx): void {
  for (const node of Object.keys(ctx.f.growRuns ?? {}).sort()) {
    const run = ctx.f.growRuns![node]
    if (run === undefined || planning(ctx.f) !== undefined) continue
    const gr = run.spec.growth!
    if (run.revision !== LO.layoutRevision(ctx.f.layout)) {
      run.revision = LO.layoutRevision(ctx.f.layout)
      run.jobs = {}
      run.now = undefined
    } else if (run.now !== undefined) continue
    run.resuming = true
    // A worked-out mine that finds no better part of its patch is planned again elsewhere (D55).
    if (gr.reclaim === true) REMEDIES.deplete(ctx, { kind: "deplete", node: gr.node, key: "", why: "" } as never, (text) => log(`[rival-engineers] faction ${ctx.faction.name}: ${gr.role}: ${text}`))
    else if (startGrow(ctx, run.spec) === true) raiseGrowth(ctx, run.priority === true, run.restores === true)
    run.resuming = undefined
    // Whatever else ended it (the module is gone, another plan's turn): it is asked for again if still needed.
    if (run.now === undefined) delete ctx.f.growRuns![node]
  }
}

// Measurement and reconciler (M5b, SPEC §5.8 D26): measure.ts samples, reconcile.ts classifies and finds root causes,
// here remedies become goals: grow an undersized producer (expand-first, like a design growth), repair a broken route
// or pole line (its missing pieces re-placed), refuel a crew-fuelled burner (upkeep now).

/** Fixed reconciler thresholds (docs/reports/M5-report.md "Magic numbers"); the rest are settings. */
const RECONCILE_EDGE_FULL = 0.9
const RECONCILE_PORT_FULL = 0.5
const RECONCILE_ARRIVED_SHARE = 0.75

export function reconcileParams(config: Config): ReconcileParams {
  return {
    warmupTicks: config.reconcileWarmupTicks,
    confirm: config.reconcileConfirm,
    // B608 (user, in-session 2026-12-28: "Yeah go ahead"; to compare, not merged): the plan is the goal times this margin, so
    // a row further below its plan than that misses the goal.
    shortfall: 1 - 1 / math.max(1, config.factoryDesignMargin),
    badShare: BAD_SHARE,
    minActive: MIN_ACTIVE,
    busyShare: BUSY_SHARE,
    edgeFull: RECONCILE_EDGE_FULL,
    portFull: RECONCILE_PORT_FULL,
    arrivedShare: RECONCILE_ARRIVED_SHARE,
    probeTicks: config.measureProbeTicks,
    // An edge measurement is fresh for one node window.
    probeMaxAge: config.measureIntervalTicks * config.measureWindowSamples,
    maxRemedies: config.reconcileMaxRemedies,
    cooldownTicks: config.reconcileCooldownTicks,
    forgetTicks: config.reconcileForgetTicks,
  }
}

export function measureAndReconcile(ctx: Ctx): void {
  const f = ctx.f
  f.meter ??= MS.newMeter()
  const meter = f.meter
  if (ctx.tick - meter.lastSample >= ctx.config.measureIntervalTicks) {
    meter.lastSample = ctx.tick
    MS.sampleNodes(meter, f.graph, f.layout, ctx.surface, ctx.faction.force, ctx.tick, ctx.config.measureWindowSamples)
    const stages = ST.parseStages(ctx.config.factoryTargets)
    trackLimits(f, stages[math.min(f.stage, stages.length - 1)] ?? [], ctx.tick)
    // B125: built merge splitters get their filter and trunk-side priority (the crew sets them like a player would).
    const tuned = RT.tuneMergeSplitters(ctx.surface, ctx.faction.force, f.layout)
    if (tuned > 0) log(`[rival-engineers] faction ${ctx.faction.name}: ${tuned} merge splitter(s) set to their item, trunk side first (B125)`)
    // P135: where a belt splits, the mall and the rows that make belts go first.
    const beltRows: string[] = []
    for (const t of RT.tiers()) for (const part of [t.belt, t.underground, t.splitter]) beltRows.push(`stock:${part}`)
    const taps = tapSplitters(f.layout, uses(f.graph, beltRows))
    const turned = RT.tuneTapSplitters(ctx.surface, ctx.faction.force, taps)
    if (turned > 0) log(`[rival-engineers] faction ${ctx.faction.name}: ${turned} tap splitter(s) set, ${taps.filter((t) => t.first !== undefined).length} of ${taps.length} serve the mall first (P135)`)
    f.reconciler ??= newReconcileState()
    // D49: labs are hand-fed by the crew until a built producer belts their pack in. B329 (Codex review): so is a sink's
    // item that no built belt brings (a temp chest cell's crew-filled chest, the mall's internal intermediates).
    const crewSupplied = (n: LogicalNode, item: string): boolean => {
      if (n.kind !== "labs" && n.kind !== "sink") return false
      for (const e of LG.edgesInto(f.graph, n.id)) if (e.kind === "belt" && e.item === item && e.from !== undefined && f.graph.nodes[e.from]?.lifecycle === "built") return false
      return true
    }
    const retiring = (n: LogicalNode): boolean => f.retiring?.[n.role]?.node === n.id
    // B588: looked at once per reading of the edge, along its routes and the consumer's own belts as the repair does.
    const clogged = (e: LogicalEdge): boolean => {
      if (e.kind !== "belt" || e.toPort === undefined) return false
      if (e.heldTick !== e.measuredTick) {
        const to = LG.connectModule(f.graph, e.to, (id) => LO.findModule(f.layout, id) !== undefined) ?? e.to
        e.heldTick = e.measuredTick
        e.held = cloggedBelts(ctx.surface, ctx.faction.force, f.layout, to, e.toPort, e.physical.map((rid) => IDS.routeId(rid))).length > 0
      }
      return e.held === true
    }
    const params = reconcileParams(ctx.config)
    params.probeMaxAge = probeMaxAgeFor(params.probeMaxAge, ctx.config.measureProbeTicks, ctx.config.brainIntervalTicks, probeableCount(f.graph), ctx.config.measureProbeSlots)
    // B351: a reading older than that is dropped, for the reconciler and the design alike (it read 7 h old draws).
    expireReadings(f.graph, ctx.tick, params.probeMaxAge)
    const r = reconcile(f.graph, f.reconciler, { tick: ctx.tick, params, isFuel, isFluid: (item) => prototypes.fluid[item] !== undefined, crewSupplied, retiring, clogged, designShort: (n) => f.design?.short?.[n.role] === true })
    WK.countWork("reconcilerEvaluations", f.graph.nodeOrder.length)
    MS.requestProbes(meter, r.probe)
    if (ctx.config.reconcileRemedies) for (const rem of r.remedies) applyRemedy(ctx, rem)
  }
  MS.startProbes(meter, f.graph, f.layout, ctx.surface, ctx.tick, ctx.config.measureProbeTicks, ctx.config.measureProbeSlots)
}

/** For tests (B648): one `resumeGrowths` outside the brain's cadence. */
export function resumeGrowthNow(faction: FactionState, f: FactoryState): void {
  const ctx: Ctx = { faction, f, config: getConfig(), force: JF.factionForce(faction), surface: JF.factionSurface(faction), tick: game.tick, entities: parsePairs(getConfig().factoryEntities, JF.factionForce(faction), f, faction), waiting: [] }
  resumeGrowths(ctx)
  f.waiting = ctx.waiting
}

/**
 * D55: gives up a worked-out mine (P36's relocation: deconstructed, out of the layout and graph); the design plans its
 * producer again on fresh ore. Not while a plan works on a copy of the layout, nor while a goal builds a connection from it.
 */
function relocateDepleted(ctx: Ctx, n: LogicalNode, why: string, say: (this: void, result: string) => void): void {
  // D76: nothing is deconstructed here. The provider is marked as retiring and the design plans a replacement for its
  // consumers; `serviceRetiring` deconstructs it once that replacement is built or its drills run dry.
  FU.beginRetire(ctx, n, `D55 ${n.role}`, `is worked out (${why})`, true)
  say("retiring: it keeps producing until its replacement is built (D55, D76)")
}

/** `waits` (B544): it only waits for another goal: no try used up. */
type RemedySay = (this: void, result: string, waits?: boolean) => void

/** D69: one handler per remedy kind (was one ~270-line function branching on the kind and on the key's prefix). */
export const REMEDIES: Record<RemedyKind, (this: void, ctx: Ctx, r: Remedy, say: RemedySay) => void> = {
  upkeep: (ctx, r, say) => {
    const f = ctx.f
    // B443: the crew fuels steam blocks and `upkeep.fuel` modules only; a module with a fuel port gets its belt back.
    const n = r.node !== undefined ? f.graph.nodes[r.node] : undefined
    if (r.item !== undefined) {
      if (n === undefined) {
        say("cannot ask: the node left the graph")
        return
      }
      const items = ((f.feedAsk ??= {})[n.role] ??= {})
      items[r.item] = true
      say(`the design is asked for a new ${r.item} feed (B447)`)
      return
    }
    if (n !== undefined && n.kind === "module" && f.fuelAsk?.[n.role] !== true) {
      ;(f.fuelAsk ??= {})[n.role] = true
      if (ST.feedAsks(f, ctx.faction.brain!.catalog.fuel).some((a) => a.to === n.role)) {
        say("the design is asked for a new fuel belt (B443)")
        return
      }
      delete f.fuelAsk[n.role]
    }
    f.lastUpkeep = -math.huge
    upkeep(ctx)
    f.lastUpkeep = ctx.tick
    say("upkeep pass")
  },
  // B60 group remedy: a shared trunk at capacity. The provider keeps every consumer it serves; the design caps it at
  // its real capacity and gives the residual demand a parallel role (with merge side-loads), instead of asking this
  // one to grow into a belt that is already full.
  parallel: (ctx, r, say) => {
    const f = ctx.f
    const n = f.graph.nodes[r.node!]
    if (n === undefined) {
      say("cannot split: the node left the graph")
      return
    }
    // B262 (Codex review): this rule wants it short too; the sealed-input cleanup must not unmark it.
    CS.remove((f.constraints ??= {}), "sealedShort", n.role)
    if (!CS.add((f.constraints ??= {}), "providerShort", n.role)) {
      say("group remedy: already split")
      return
    }
    say(`group remedy: ${n.role} keeps its consumers and the rest go to a parallel provider`)
  },
  grow: (ctx, r, say) => {
    const f = ctx.f
    // A plan in flight works on a copy of the layout and replaces it when adopted: grow after it.
    if (plannerBusy(f) || GH.growingNode(f, r.node)) return
    const n = f.graph.nodes[r.node!]
    const m = n !== undefined ? LO.findModule(f.layout, n.id) : undefined
    if (n === undefined || m === undefined || LO.growthDef(m).expand === undefined) {
      if (n !== undefined && f.retiring?.[n.role] !== undefined) return
      // B350: a flat-out module with no expansion is a fixed-capacity provider (B60): the design keeps it and plans a
      // parallel provider for the rest, as after failed growths.
      if (n !== undefined && m !== undefined && CS.add((f.constraints ??= {}), "providerShort", n.role)) say(`cannot grow: no expandable module; ${n.role} keeps its consumers and the rest go to a parallel provider`)
      else say("cannot grow: no expandable module")
      return
    }
    growNode(ctx, r, say, n, false)
  },
  // A worked-out outpost must expand now (it is starving the line), so only a growth of the SAME node blocks it (D52:
  // a depleted outpost expands even while other goals plan or grow).
  deplete: (ctx, r, say) => {
    const f = ctx.f
    if (GH.growingNode(f, r.node)) return
    const n = f.graph.nodes[r.node!]
    const m = n !== undefined ? LO.findModule(f.layout, n.id) : undefined
    if (n === undefined || m === undefined) {
      say("cannot grow: no expandable module")
      return
    }
    // D55 (user, 2026-10-20): a worked-out mine that can't expand in place (a completed whole-patch mine, or a partial one
    // with no `expand`) first moves to the next free part of its own patch; with nothing better left there, it retires
    // and is planned again elsewhere.
    if (m.minePlan?.complete === true || (m.minePlan !== undefined && m.canonical.expand === undefined)) {
      const before = f.goals.length
      const moved = startGrow(ctx, { kind: "grow", nodes: [], edges: [], techs: [], growth: { role: n.role, node: n.id, units: 1, need: 0, have: 0, reclaim: true } })
      // B52: it reroutes a connection still being built: try again later.
      if (moved === "wait") return
      if (moved === true && f.goals.length > before) {
        say(`goal ${f.goals[f.goals.length - 1].id} moves it to the next part of its patch (D55)`)
        return
      }
      relocateDepleted(ctx, n, ctx.waiting[ctx.waiting.length - 1] ?? "its patch is used up", say)
      return
    }
    // D55: a depleted mine with neither an in-place `expand` nor a whole-patch plan (a shared mine) retires and is
    // planned again elsewhere. Without this it repeats "cannot grow" every check while its consumers starve (B59, seed
    // 3333: n39, logistic science).
    if (m.canonical.expand === undefined) {
      relocateDepleted(ctx, n, ctx.waiting[ctx.waiting.length - 1] ?? "its ore is used up", say)
      return
    }
    growNode(ctx, r, say, n, true)
  },
  // P146: a line that does not carry what it should is a fault of the mod: said, not mended.
  repair: (ctx, r, say) => {
    const found = LFT.lineFault(ctx, r)
    if (found !== undefined) say(found.said, found.waits)
  },
}

/** Grows a node's module by what its ore (outposts) or one unit allows; `depleted`: it is a worked-out outpost (D55). */
export function growNode(ctx: Ctx, r: Remedy, say: RemedySay, n: LogicalNode, depleted: boolean): void {
  const f = ctx.f
  const st = f.reconciler!
  const have = LG.rateIn(n.capacity.outputs, n.item ?? "")
  // D52/B21: a mining outpost expands in place over the rest of its patch; other modules grow by one unit at a time.
  // The patch is usually smaller than the belt limit, so grow only as far as the ore runs (a full-size expansion
  // would land the far drills off-ore and fail outright).
  const t = storage.terrains?.[f.terrain]
  let units = 1
  if (n.kind === "outpost" && t !== undefined) {
    units = GROW.maxExpandable(f.layout, RT.claimView(ctx.faction.name, ctx.faction.surface, terrainView(t), false), prototypeFacts, policyFor(ctx.config), n.id)
    // D55: nothing left to expand over: the mine is planned again elsewhere.
    if (units < 1) {
      if (depleted) relocateDepleted(ctx, n, "no ore in its growth area", say)
      else {
        // B263 (bench21 seed 3333): a mine with no ore to grow over cannot grow, whatever a growth goal tries. Waiting
        // for `GROW_MAX_FAILS` failed growths left its consumers starved for 16+ game-min; as a short provider now, the
        // next design plans the parallel provider (B60). The mark is cleared at the next stage like any other.
        // Codex review: `maxExpandable` is 0 for blocked ground too; only a mine whose ore runs out is marked.
        const view = RT.claimView(ctx.faction.name, ctx.faction.surface, terrainView(t!), false)
        if (GROW.outOfOre(f.layout, view, prototypeFacts, policyFor(ctx.config), n.id) && CS.add((f.constraints ??= {}), "providerShort", n.role)) {
          CS.remove(f.constraints, "sealedShort", n.role)
          say("cannot grow: no ore in the growth area; planning a parallel provider (B263)")
        } else {
          // B365 (`b363full` seed 3333, 8-11 h): growth blocked by the ground around the mine (not its ore) said "cannot
          // grow" and returned, 20 times: no growth goal ran, so no failure was counted and B60's parallel provider never
          // came. The 2-drill coal mine n30 (1/s) fed 16 consumers; plastic, then blue, then the labs stopped. A blocked
          // growth area counts as a failed growth, like a growth plan that fails.
          const c = (f.constraints ??= {})
          const fails = (CS.value(c, "growFails", n.role) ?? 0) + 1
          CS.setValue(c, "growFails", n.role, fails)
          if (fails >= ST.GROW_MAX_FAILS && CS.add(c, "providerShort", n.role)) {
            CS.remove(c, "sealedShort", n.role)
            say(`cannot grow: its growth area is blocked (failure ${fails}); planning a parallel provider (B365)`)
          } else say(`cannot grow: its growth area is blocked (failure ${fails})`)
        }
      }
      return
    }
  }
  // B331 (b329r seed 44444, 10-13 h): an in-place upgrade is the first growth tried (D82 a), here as in the design. The
  // advanced-circuit block ran flat out at its planned rate (so the design never marked it short) with assembling
  // machine 1s, assembling machine 2 researched; this remedy only grew it by units, which hit terrain, and blue science
  // waited 2.4 game-hours for a parallel block. Needs no ground and moves no route, so a blocked growth does not stop it.
  const up = ctx.config.factoryUpgrades && n.lifecycle === "built" && CS.value(f.constraints, "noUpgrade", n.id) === undefined ? GROW.upgradeFor(f.layout, n.id, prototypeFacts, canMakeEntity(ctx)) : undefined
  if (up !== undefined && LG.rateIn(up.rates.outputs, n.item ?? "") > have + 1e-6) {
    // Codex review: an upgrade replaces the layout, so a plan in progress would be discarded as stale. Not a try: the
    // remedy is offered again on the next pass.
    if (plannerBusy(f)) return
    const before = f.goals.length
    const ok = startGrow(ctx, { kind: "grow", nodes: [], edges: [], techs: [], growth: { role: n.role, node: n.id, units: 0, need: LG.rateIn(up.rates.outputs, n.item ?? ""), have, upgrade: true } })
    if (ok === true && f.goals.length > before) {
      say(`goal ${f.goals[f.goals.length - 1].id} upgrades it in place (D82 a, B331)`)
      // Codex review: an upgrade does not use up the growth's tries (`reconcile-max-remedies`): with them spent, a node
      // still short after its upgrades never grew by units, nor reached the parallel-provider fallback below.
      const rec = st.remedies[r.key]
      if (rec !== undefined && rec.count > 0) rec.count--
      return
    }
    // P87, P137: it waits for its parts or another build; not a try either.
    if (ok === "wait") return
    // A failed upgrade is not offered again this stage; this remedy grows by units instead.
    CS.setValue((f.constraints ??= {}), "noUpgrade", n.id, 1)
    log(`[rival-engineers] faction ${ctx.faction.name}: ${n.role} not upgraded by the reconciler (${ctx.waiting[ctx.waiting.length - 1] ?? "?"}); growing by units (B331)`)
  }
  if (units < 1) { say("cannot grow: at its expansion limit"); return }
  // B242 (bench5 seed 44444): a growth refused as too disruptive was planned again by this remedy every few minutes
  // (1214-1293 entities each time). A blocked growth stays blocked; the design plans the parallel provider.
  if (!depleted && (CS.value(f.constraints, "growFails", n.role) ?? 0) >= ST.GROW_MAX_FAILS) {
    say("cannot grow: its growth is blocked this stage (a parallel provider is planned)")
    return
  }
  const before = f.goals.length
  const failsBefore = CS.value(f.constraints, "growFails", n.role) ?? 0
  const ok = startGrow(ctx, { kind: "grow", nodes: [], edges: [], techs: [], growth: { role: n.role, node: n.id, units, need: have, have } })
  // B52: waiting for a goal still building is no attempt (it doesn't use up the remedy's tries).
  if (ok === "wait") return
  say(ok === true && f.goals.length > before ? `goal ${f.goals[f.goals.length - 1].id} grows it by ${units} unit(s)` : `grow failed: ${ctx.waiting[ctx.waiting.length - 1] ?? "?"}`)
  // B52: the remedy's tries (earlier successful growths count) can run out before GROW_MAX_FAILS expansion failures:
  // its last failed try marks the growth blocked, so the design's fallback (a second steam block, other producers)
  // takes over instead of nothing.
  const fails = CS.value(f.constraints, "growFails", n.role) ?? 0
  if (ok === false && fails > failsBefore && fails < ST.GROW_MAX_FAILS && (st.remedies[r.key]?.count ?? 0) >= ctx.config.reconcileMaxRemedies) {
    CS.setValue((f.constraints ??= {}), "growFails", n.role, ST.GROW_MAX_FAILS)
    log(`[rival-engineers] faction ${ctx.faction.name}: ${n.role} growth blocked: the reconciler's ${ctx.config.reconcileMaxRemedies} tries are used up (${fails} expansion failures)`)
  }
}

function applyRemedy(ctx: Ctx, r: Remedy): void {
  const st = ctx.f.reconciler!
  REMEDIES[r.kind](ctx, r, (result, waits) => {
    // B544 (`c2fix` seed 8080808, 7.5 h): three waits for a slow goal used up the repair of blue science's engine belt; the
    // goal was done at 7.89 h, nothing tried the repair again, and science stood still.
    recordRemedy(st, r, ctx.tick, result, waits !== true)
    log(`[rival-engineers] faction ${ctx.faction.name}: reconciler ${r.kind} ${r.node ?? r.edge}: ${r.why} -> ${result}`)
  })
}
