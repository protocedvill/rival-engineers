import type { ModuleId, RouteId } from "../shared/ids"
import type { TerrainView } from "../planner/grid"
import { LuaEntity, LuaForce, LuaSurface } from "factorio:runtime"
import { Config } from "../config"
import { FactionState } from "../jobs/types"
import { abandonParts, applyDiff } from "../planner/conflicts"
import { entityDiff, partEntities, routeEntities } from "../planner/build-list"
import { dependentRoutes, findModule, growthDef, ripRoute, routesLand } from "../planner/layout"
import { adoptFeeds, dropOrphans, handOver } from "../planner/orphans"
import type { LayoutState } from "../planner/layout"
import type { Rect } from "../planner/grid"
import * as LG from "../planner/logical"
import type { LogicalGraph, LogicalNode } from "../planner/logical"
import { sealedInputs } from "../planner/placement"
import { decodeWells } from "../modules/generators"
import * as RT from "../planner/runtime"
import * as HELD from "../jobs/held"
import { getJob } from "../jobs/board"
import { cloneLayout } from "../planner/plan"
import * as DS from "./design"
import { markDirty, terrainView } from "../planner/terrain"
import { findEntities } from "../work"
import { resyncReserved } from "./evict"
import type { FactoryState, FactoryGoal } from "./factory"
import * as RE from "./retire"
import * as ST from "./stage"
import * as CS from "./constraints"
import * as GH from "./goal-holds"
import { BAD_SHARE, MIN_ACTIVE } from "./reconcile"

/** P74 (c): re-exported for factory.ts (whose main chunk is at the local limit). */
export { selfFuelled, updateFuelReserve } from "./fuel-reserve"
export { hurryStockedUpgrade } from "./upgrade-wait"

// P36 (a, proposed; an exception to D28 limited to power fuel, like D43 for bootstrap sites): a steam block's fuel
// producer (a coal outpost feeding a power node) whose drills have less than `factory-power-fuel-minutes` of ore left at
// its planned rate is given up: its entities are deconstructed, its module and routes (with their splitter taps) leave
// the layout and its node and edges the graph. The design then misses the steam block's fuel producer and plans a new
// one (a power goal) on fresh ore; consumers that tapped the old one get new producers the same way. The crew hand-feeds
// any empty boiler (D54, factory.ts upkeep), so electric drills on a dark network can't deadlock the rebuild.

/**
 * Items/s a mine's belts are planned to carry, or what it makes when that is more; its full output when it feeds none.
 * B457 (`wf29` seed 8080808, 9.7-11.3 h): a belt's planned rate is set when it is laid and stays there while its consumers
 * grow. Copper mine n63 was planned for 0.37/s and made 2-3/s: its ore was reckoned to last 5 times as long as it did, and
 * its replacement (D67, 30 min ahead) was asked for only once the ground was empty. Ore goes at what the mine makes.
 */
function plannedDraw(g: LogicalGraph, n: LogicalNode, resource: string): number {
  let planned = 0
  for (const e of LG.edgesFrom(g, n.id)) if (e.kind === "belt") planned += e.plannedRate
  if (planned <= 0) return LG.rateIn(n.capacity.outputs, n.item ?? resource)
  return math.max(planned, LG.rateIn(n.measured?.outputs ?? [], n.item ?? resource))
}

/** How often the ore under steam-block fuel producers is counted (find_entities per drill). */
const FUEL_CHECK_TICKS = 3600
/**
 * M7c (agent guess, proposed): a mine whose ore lasts less than this many retirement lead times at full output takes no
 * new consumers (seed 11: the blue line's iron smelter tapped an iron mine that was retired ~40 game-min later).
 */
const MINE_TAP_LIFE_LEADS = 2

/** Whether `n` (a built module) feeds a power node through a belt. */
function feedsPower(g: LogicalGraph, n: LogicalNode): boolean {
  for (const e of LG.edgesFrom(g, n.id)) if (e.kind === "belt" && g.nodes[e.to]?.kind === "power") return true
  return false
}

/** Whether a power node has a fuel belt from a built producer. */
export function powerFuelled(g: LogicalGraph, power: LogicalNode): boolean {
  for (const e of LG.edgesInto(g, power.id)) if (e.kind === "belt" && e.from !== undefined && g.nodes[e.from]?.lifecycle === "built") return true
  return false
}

/** M7c: whether a resource yields a fluid (crude oil): its wells never run dry the way ore does. */
function fluidResource(resource: string): boolean {
  const product = prototypes.entity[resource]?.mineable_properties.products?.[0]
  return product !== undefined && product.type === "fluid"
}

/** Whether every drill of `n`'s mine has run dry (true when it has no module, resource or drills left). */
function mineDry(ctx: FuelCtx, n: LogicalNode): boolean {
  const m = findModule(ctx.f.layout, n.id)
  const resource = m?.def.anchor?.resource
  if (m === undefined || resource === undefined) return true
  const area = { left_top: { x: m.rect.x, y: m.rect.y }, right_bottom: { x: m.rect.x + m.rect.w, y: m.rect.y + m.rect.h } }
  const drills = findEntities(ctx.surface, { type: "mining-drill", force: ctx.faction.force, area })
  return drills.length === 0 || oreLeft(ctx.surface, drills, resource).dry
}

/**
 * Ore left (summed over the distinct resource tiles its drills reach), whether every drill has run dry, and each
 * drill's share (a tile several drills reach is split between them).
 */
function oreLeft(surface: LuaSurface, drills: LuaEntity[], resource: string): { amount: number; dry: boolean; shares: number[] } {
  const seen: Record<string, { amount: number; by: number[] }> = {}
  let amount = 0
  let dry = drills.length > 0
  const keys: string[] = []
  const shares: number[] = []
  for (const d of drills) {
    const index = shares.length
    shares.push(0)
    if (d.status !== defines.entity_status.no_minable_resources) dry = false
    for (const e of findEntities(surface, { type: "resource", name: resource, area: d.mining_area })) {
      const k = `${e.position.x},${e.position.y}`
      const tile = seen[k] as { amount: number; by: number[] } | undefined
      if (tile !== undefined) {
        tile.by.push(index)
        continue
      }
      seen[k] = { amount: e.amount, by: [index] }
      keys.push(k)
      amount += e.amount
    }
  }
  for (const k of keys) for (const i of seen[k].by) shares[i] += seen[k].amount / seen[k].by.length
  return { amount, dry, shares }
}

/**
 * P36 (a): checks every built fuel producer of a steam block once per FUEL_CHECK_TICKS and gives up the first one whose
 * ore runs low. D67 (user, 2026-10-28): every other factory mine too, at `factory-mine-lead-minutes`; its retirement
 * starts ahead (soak vps-d66 seed 8646103: three science mines ran dry 200-220 game-min after being built, and each
 * replacement began only then, so lab clusters starved for the whole move). `busy`: a plan or growth works on a copy of the layout now (relocate after it). Returns the role given
 * up, if any.
 */
export function checkMineOre(ctx: FuelCtx, busy: boolean): string | undefined {
  const { f, config } = ctx
  if (config.factoryPowerFuelMinutes <= 0 && config.factoryMineLeadMinutes <= 0) return undefined
  if (busy || ctx.tick % FUEL_CHECK_TICKS >= config.brainIntervalTicks) return undefined
  // Rebuilt each check (a removed or replaced mine leaves no stale entry).
  const before = f.oreLeft ?? {}
  f.oreLeft = {}
  for (const id of [...f.graph.nodeOrder]) {
    const n = f.graph.nodes[id]
    // B70: mines are `outpost` nodes; this checked `module` only and never fired (no P36 line in any M6 soak).
    if (n === undefined || n.lifecycle !== "built" || (n.kind !== "outpost" && n.kind !== "module")) continue
    const rec = f.retiring?.[n.role]
    if (rec !== undefined && rec.early !== true) continue
    const power = feedsPower(f.graph, n)
    const lead = power ? config.factoryPowerFuelMinutes : config.factoryMineLeadMinutes
    if (lead <= 0) continue
    const m = findModule(f.layout, id)
    const resource = m?.def.anchor?.resource
    if (m === undefined || resource === undefined) continue
    // M7c: a fluid well's yield falls to a floor instead of running out: no ore count, no lead time.
    if (fluidResource(resource)) continue
    const area = { left_top: { x: m.rect.x, y: m.rect.y }, right_bottom: { x: m.rect.x + m.rect.w, y: m.rect.y + m.rect.h } }
    const drills = findEntities(ctx.surface, { type: "mining-drill", force: ctx.faction.force, area })
    if (drills.length === 0) continue
    const left = oreLeft(ctx.surface, drills, resource)
    // B391: the patch drains at most at what the drills still on ore mine, and productivity output costs no ore.
    const miningTime = prototypes.entity[resource]?.mineable_properties.mining_time || 1
    const drillRates: number[] = []
    for (const d of drills) if (d.status !== defines.entity_status.no_minable_resources) drillRates.push((prototypes.entity[d.name]?.mining_speed ?? 0) / miningTime)
    const productivity = game.forces[ctx.faction.force]?.mining_drill_productivity_bonus ?? 0
    // M7c: the design reads it to keep new consumers off a mine that runs out soon (stage.ts `oreRunsOut`).
    f.oreLeft ??= {}
    if (rec !== undefined) {
      // P68 (b): a mine that retired early counts as depleting (B259 may then take it down before its replacement
      // stands) only once the old rules would have retired it: half its drills dry, or its ore under the lead time.
      const drain = RE.mineDrainRate(plannedDraw(f.graph, n, resource), drillRates, productivity)
      if (left.dry || (n.measured?.missing?.depleted ?? 0) >= BAD_SHARE || (drain > 0 && left.amount / drain / 60 < lead)) {
        rec.early = undefined
        rec.depleting = true
      }
      continue
    }
    // `full`: the drain at full output, which the design reads too (stage.ts `oreRunsOut`).
    const full = RE.mineDrainRate(LG.rateIn(n.capacity.outputs, n.item ?? resource), drillRates, productivity)
    f.oreLeft[n.role] = { amount: left.amount, minMinutes: lead * MINE_TAP_LIFE_LEADS, fullDrain: full }
    const was = before[n.role]
    const short = (o: { amount: number; minMinutes: number } | undefined): boolean => o !== undefined && full > 0 && o.amount / full / 60 < o.minMinutes
    if (short(f.oreLeft[n.role]) && !short(was)) {
      log(string.format("[rival-engineers] faction %s: %s has %.0f min of %s left at full output (%.2f/s): no new consumers tap it", ctx.faction.name, n.role, left.amount / full / 60, resource, full))
    }
    // A goal still building a connection from it (a new tap on its route) finishes first.
    let used = false
    for (const g of f.goals) if (g.status === "building" || g.status === "planning") for (const e of g.edges) if (e.from === n.role) used = true
    if (used) continue
    const planned = plannedDraw(f.graph, n, resource)
    const rate = RE.mineDrainRate(planned, drillRates, productivity)
    const minutes = rate > 0 ? left.amount / rate / 60 : math.huge
    if (!left.dry && minutes >= lead) {
      // P68 (b): enough ore in total, but drills run dry one by one: start the replacement before the output falls short.
      // Not a mine younger than the lead (a new mine on uneven ore would be replaced at once, again and again), nor one
      // whose ports all take no merge: its replacement could not be connected while it runs (D55 and B259 handle it).
      if (n.builtTick === undefined || ctx.tick - n.builtTick < lead * 3600) continue
      const fed: Record<string, boolean> = {}
      for (const e of LG.edgesFrom(f.graph, id)) if (e.kind === "belt" && e.toPort !== undefined) fed[`${e.to}.${e.toPort}`] = true
      const closed = noMergePorts(f)
      let open = false
      for (const [port] of pairs(fed)) if (closed?.[port as string] !== true) open = true
      if (!open) continue
      const ore: RE.DrillOre[] = []
      for (let i = 0; i < drills.length; i++) ore.push({ ore: left.shares[i], rate: (prototypes.entity[drills[i].name]?.mining_speed ?? 0) / miningTime })
      const shortIn = RE.mineShortIn(ore, planned, productivity, MIN_ACTIVE) / 60
      if (shortIn >= lead) continue
      if (!beginRetire(ctx, n, `D67 ${n.role}`, string.format("falls short in %.1f min (needs %.2f/s of %s; %.0f min of ore left in all)", shortIn, planned, resource, minutes))) continue
      f.retiring![n.role].early = true
      return n.role
    }
    // D67: a dry mine that feeds no power is D55's (claim more of its patch first, else relocate).
    if (left.dry && !power) continue
    const what = power ? `P36 ${n.role}` : `D67 ${n.role}`
    const why = string.format("runs out (%.1f min of %s left at %.2f/s%s)", minutes, resource, rate, left.dry ? ", every drill dry" : "")
    // D76: a producer that still has ore keeps producing while its replacement is planned and built.
    if (!left.dry) {
      if (beginRetire(ctx, n, what, why, true)) return n.role
      continue
    }
    relocate(ctx, n, what, why)
    return n.role
  }
  return undefined
}

/**
 * D54 (user, 2026-10-19): once electric drills can be built, a built factory outpost still on burner drills (one that
 * can't grow, like the steam block's old coal mine) is given up like a P36 relocation, one at a time; the design plans
 * it again with electric drills. Bootstrap sites are not factory outposts and stay. Returns the role given up, if any.
 */
export function replaceBurnerOutposts(ctx: FuelCtx & { force: LuaForce; electricDrill: string }, busy: boolean): string | undefined {
  const { f, config } = ctx
  if (busy || ctx.tick % FUEL_CHECK_TICKS >= config.brainIntervalTicks) return undefined
  if (ctx.force.recipes[ctx.electricDrill]?.enabled !== true) return undefined
  for (const id of [...f.graph.nodeOrder]) {
    const n = f.graph.nodes[id]
    if (n === undefined || n.lifecycle !== "built") continue
    const drill = findModule(f.layout, id)?.canonical.params?.drill
    if (typeof drill !== "string" || drill === ctx.electricDrill || prototypes.entity[drill]?.burner_prototype === undefined) continue
    // A goal still building a connection from it finishes first.
    let used = false
    for (const g of f.goals) if (g.status === "building" || g.status === "planning") for (const e of g.edges) if (e.from === n.role) used = true
    if (used) continue
    // D76: the burner outpost still works; it retires once its replacement is built.
    return beginRetire(ctx, n, `D54 ${n.role}`, `uses ${drill}: electric drills are researched`) ? n.role : undefined
  }
  return undefined
}

interface FuelCtx {
  faction: FactionState
  f: FactoryState
  config: Config
  surface: LuaSurface
  tick: number
}

/**
 * M7d.5: a fixed-site raw provider whose only failure is its power pole line is not helped by a region-radius retry:
 * the site is across ground the line cannot cross. Only the failed goal's **own** new modules are marked (the plan's
 * layout also holds the whole base): a mine's patch is remembered dead under the placement's own D57 key and terrain
 * stamp (`sitePatches`, as `noteDeadPatch` does), so the next plan's patch search skips it until that ground changes;
 * a pumpjack field's wells are not offered again.
 */
export function markUnreachableMinePatches(ctx: FuelCtx, goal: string, layout: LayoutState, own: string[], sites: Record<string, { key: string; area: Rect }> | undefined, why = "has no pole path"): void {
  const mine: Record<string, boolean> = {}
  for (const id of own) mine[id] = true
  const t = storage.terrains?.[ctx.f.terrain]
  const stamp = t !== undefined ? terrainView(t).stamp : undefined
  for (const m of layout.modules) {
    if (mine[m.id] !== true || m.fixed === true) continue
    if (m.def.generator === "pumpjack-field" && typeof m.def.params?.wells === "string") {
      // A crude field whose pumpjack provider cannot reach power is not offered again; another field may be nearer.
      const wells = decodeWells(m.def.params.wells as string)
      ctx.f.badWells ??= {}
      let added = 0
      for (const w of wells) {
        const key = `${w.x},${w.y}`
        if (ctx.f.badWells[key] !== true) {
          ctx.f.badWells[key] = true
          added++
        }
      }
      if (added > 0) log(`[rival-engineers] faction ${ctx.faction.name}: ${goal} pumpjack field ${why}; marking ${added} well(s) bad for later plans`)
      continue
    }
    const site = sites?.[m.id]
    if (m.def.generator !== "mining-outpost" || site === undefined || stamp === undefined) continue
    ctx.f.deadPatches ??= {}
    ctx.f.deadPatches[site.key] = stamp(site.area)
    log(`[rival-engineers] faction ${ctx.faction.name}: ${goal} outpost patch ${site.key} ${why}; marking it dead for later plans`)
  }
}

/** B51: how far (Manhattan steps over free ground) an input lane must lead out, as B45's `portEscape` (B57: 32). */
const LANE_ESCAPE = 32

/**
 * B423: the ground as a "walled in" check sees it: as a plan does, with the faction's own belts queued for pickup out of
 * the way. `nx16` seed 1212121 (5.88 h): one smelter was torn down and in the same tick, its belts still standing, four
 * modules it had fed read as walled in and went too (1,713 pieces). Offline, all four lead out without them. All checks that
 * can move a module use this view, or one would set a mark another drops.
 */
export function laneView(faction: FactionState, base: TerrainView): TerrainView {
  return RT.claimView(faction.name, faction.surface, base, true, true, HELD.heldPorts(faction))
}

/** The input ports (`node.port`) a belt or pipe of the graph feeds from a node that has stood: not one still being built. */
export function fedPorts(g: LG.LogicalGraph): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const id of g.edgeOrder) {
    const e = g.edges[id]
    const from = e.from !== undefined ? g.nodes[e.from] : undefined
    if (e.kind === "belt" && e.toPort !== undefined && (from?.lifecycle === "built" || from?.builtTick !== undefined)) out[`${e.to}.${e.toPort}`] = true
  }
  return out
}

/**
 * B51 (seed 3333): the modules among `ids` with an input that lost its feed (`had`: `fedPorts` before) and whose lane no
 * longer leads out: built routes and other modules walled it in while a tap fed it. No plan can feed such a port. B565:
 * of every kind but power (hand-fed when its fuel stops, D54). Labs and stock rows were left out ("have no such lane")
 * and waited for B256, which acts only while nothing is planned or built. A port that never had a feed (a pack not made
 * yet, D49) is no reason to move. B613: nor is one the old mine still feeds (`jobs/held.ts`): it works.
 */
export function sealedConsumers(ctx: Pick<FuelCtx, "faction" | "f">, ids: string[], had: Record<string, boolean>): LogicalNode[] {
  const f = ctx.f
  const t = storage.terrains?.[f.terrain]
  if (t === undefined) return []
  const view = laneView(ctx.faction, terrainView(t))
  const held = HELD.heldPorts(ctx.faction)
  const out: LogicalNode[] = []
  for (const id of ids) {
    const n = f.graph.nodes[id]
    if (n === undefined || n.kind === "power" || out.indexOf(n) >= 0) continue
    const fed: Record<string, boolean> = {}
    for (const e of LG.edgesInto(f.graph, id)) if (e.kind === "belt" && e.toPort !== undefined) fed[e.toPort] = true
    if (sealedInputs(f.layout, view, id, fed, LANE_ESCAPE).some((p) => had[`${id}.${p}`] === true && held[`${id}.${p}`] !== true)) out.push(n)
  }
  return out
}

/**
 * B259: the consumer ports (`node.port`, as `retireFeeds` names them) whose `noMerge` constraint is set. The constraint
 * is keyed by the consumer's role (`role.port`), like the design's demands.
 */
function noMergePorts(f: FactoryState): Record<string, boolean> | undefined {
  const flags = CS.flags(f.constraints, "noMerge")
  if (flags === undefined) return undefined
  const out: Record<string, boolean> = {}
  for (const id of f.graph.edgeOrder) {
    const e = f.graph.edges[id]
    if (e === undefined || e.toPort === undefined) continue
    const to = f.graph.nodes[e.to]
    // A steam block keeps its dying fuel supply until the new one is built (D76): tearing it down first would black
    // out the base, the crews' power poles and the replacement's own drills included.
    if (to !== undefined && to.kind !== "power" && flags[`${to.role}.${e.toPort}`] === true) out[`${e.to}.${e.toPort}`] = true
  }
  return out
}

/** B261: consumer ports (`node.port`) that a goal still planning or building connects to. */
function pendingPorts(f: FactoryState): Record<string, boolean> {
  const idOf: Record<string, string> = {}
  for (const id of f.graph.nodeOrder) {
    const n = f.graph.nodes[id]
    if (n !== undefined) idOf[n.role] = id
  }
  const out: Record<string, boolean> = {}
  for (const g of f.goals) {
    if (g.status !== "planning" && g.status !== "building") continue
    for (const e of g.edges) {
      const id = idOf[e.to]
      if (id !== undefined) out[`${id}.${e.toPort}`] = true
    }
  }
  return out
}

/** Every belt feed in the graph: provider role → consumer port, and whether the provider is built. */
function retireFeeds(g: LogicalGraph): RE.RetireFeed[] {
  const out: RE.RetireFeed[] = []
  for (const id of g.edgeOrder) {
    const e = g.edges[id]
    if (e === undefined || e.kind !== "belt" || e.from === undefined || e.toPort === undefined) continue
    const p = g.nodes[e.from]
    if (p !== undefined) out.push({ role: p.role, port: `${e.to}.${e.toPort}`, built: p.lifecycle === "built", rate: e.plannedRate })
  }
  return out
}

/**
 * D76: mark a provider as retiring. The design plans a parallel provider for its consumers (the old role still exists
 * in the graph); the old one keeps producing until `serviceRetiring` deconstructs it.
 */
export function beginRetire(ctx: FuelCtx, n: LogicalNode, what: string, why: string, depleting = false): boolean {
  const f = ctx.f
  f.retiring ??= {}
  if (!RE.beginRetire(f.retiring, n.role, n.id, ctx.tick, why, retireFeeds(f.graph), depleting)) return false
  log(`[rival-engineers] faction ${ctx.faction.name}: ${what} (${n.id}) ${why}: retiring, it keeps producing until a replacement is built or its drills run dry (D76)`)
  return true
}

export function activeRebuilds(f: FactoryState | undefined): RE.Rebuild[] | undefined {
  const out: RE.Rebuild[] = []
  for (const role of Object.keys(f?.retiring ?? {}).sort()) {
    const rebuild = f?.retiring?.[role]?.rebuild
    if (rebuild !== undefined) out.push(rebuild)
  }
  return out.length > 0 ? out : undefined
}

export function outputDraw(f: FactoryState, n: LogicalNode): number {
  let need = 0
  for (const e of LG.edgesFrom(f.graph, n.id)) if (e.kind === "belt" && e.item === n.item) need += LG.edgeDraw(e, f.graph)
  return need
}

/** Capture all live ports before designing a replacement, including consumers outside the current stage target. */
export function rebuildLarger(ctx: FuelCtx, n: LogicalNode, dctx: DS.DesignContext, item: string, need: number, planned: RE.RebuildDemand[]): boolean {
  const f = ctx.f
  const module = findModule(f.layout, n.id)
  const generator = n.generator as DS.ModuleKind | undefined
  const have = LG.rateIn(n.capacity.outputs, item)
  if (module === undefined || generator === undefined || n.kind !== "module" || n.lifecycle !== "built" || need <= have + 1e-6) return false
  // D103 is scoped to oil complexes (user, in-session 2026-12-09: "keeping the existing work is better, but only for
  // oil since it can't be grown"). Every other module keeps its work: it grows, or B60 plans a parallel provider.
  if (generator !== "oil-complex") return false
  const expandable = growthDef(module).expand !== undefined
  const retiring = f.retiring?.[n.role] !== undefined
  const failed = f.rebuildFailedNeed?.[n.id]?.[item]
  if (expandable || retiring) return false
  if (!RE.shouldRebuild(n.kind, true, expandable, retiring, have, need, DS.maximumModuleRate(dctx, generator, item), failed)) return false

  const demands: RE.RebuildDemand[] = []
  for (const d of planned) {
    const same = demands.find((p) => p.item === d.item && p.to === d.to && p.toPort === d.toPort)
    if (same !== undefined) same.rate += d.rate
    else demands.push({ ...d })
  }
  const builtRates: Record<string, number> = {}
  for (const e of LG.edgesFrom(f.graph, n.id)) {
    const to = f.graph.nodes[e.to]
    if (e.kind !== "belt" || to === undefined || e.toPort === undefined) continue
    if (f.retiring?.[to.role] !== undefined || CS.has(f.constraints, "noMerge", CS.portKey(to.role, e.toPort))) return false
    const d = demands.find((p) => p.item === e.item && p.to === to.role && p.toPort === e.toPort)
    const rate = LG.edgeDraw(e, f.graph)
    if (d !== undefined) {
      d.rate = math.max(d.rate, rate)
      d.merge = true
    } else demands.push({ item: e.item, rate, to: to.role, toPort: e.toPort, merge: true })
    builtRates[e.item] = (builtRates[e.item] ?? 0) + rate
  }
  // A module needs an actual feed to hand over. While another rebuild needs this one, leave its input chain available.
  if (Object.keys(builtRates).length === 0) return false
  for (const e of LG.edgesInto(f.graph, n.id)) {
    if (e.from !== undefined && f.retiring?.[f.graph.nodes[e.from]?.role ?? ""]?.rebuild !== undefined) return false
  }

  const base = string.match(n.role, "^(.*)~%d+$")[0] ?? n.role
  let suffix = 2
  let role = `${base}~${suffix}`
  const occupied = (r: string): boolean => LG.nodeByRole(f.graph, r) !== undefined ||
    f.goals.some((g) => (g.status === "planning" || g.status === "building") && g.nodes.some((other) => other.role === r)) ||
    Object.values(f.retiring ?? {}).some((record) => record.rebuild?.role === r)
  while (occupied(role)) role = `${base}~${++suffix}`
  const rebuild: RE.Rebuild = { role, generator, item, need, demands }
  const size = DS.sizeRebuild(dctx, rebuild)
  if (size === undefined || size.capacity <= have + 1e-6 ||
    Object.keys(builtRates).some((output) =>
      LG.rateIn(size.def.rates.outputs, output) + 1e-6 < math.min(builtRates[output], LG.rateIn(n.capacity.outputs, output)))) return false
  if (!beginRetire(ctx, n, n.role, RE.REBUILD_LARGER)) return false
  f.retiring![n.role].rebuild = rebuild
  return true
}

/** Oil planning retains existing feeds without emitting a design node for the complex. */
export function rebuildOil(ctx: FuelCtx, dctx: DS.DesignContext, candidates?: Record<string, RE.RebuildDemand[]>): boolean {
  let started = false
  const booked = dctx.oilBooked
  for (const role of Object.keys(candidates ?? {}).sort()) {
    const n = LG.nodeByRole(ctx.f.graph, role)
    if (n === undefined) continue
    const demands = candidates![role]
    const totals: Record<string, number> = {}
    const kept: Record<string, number> = {}
    for (const d of demands) {
      totals[d.item] = (totals[d.item] ?? 0) + d.rate
      if (d.merge === true) kept[d.item] = (kept[d.item] ?? 0) + d.rate
    }
    // B576: consumers outside this design count as well, each port once.
    for (const [item, ports] of pairs(booked?.[role] ?? {})) {
      totals[item as string] ??= 0
      for (const [port, rate] of pairs(ports)) {
        let planned = 0
        for (const d of demands) if (d.item === item && `${d.to}.${d.toPort}` === port) planned += d.rate
        totals[item as string] += math.max(0, rate - planned)
      }
    }
    for (const item of Object.keys(totals).sort()) {
      if (rebuildLarger(ctx, n, dctx, item, totals[item], demands)) {
        started = true
        break
      }
      if (ctx.f.retiring?.[role] === undefined && (kept[item] ?? 0) > LG.rateIn(n.capacity.outputs, item) + 1e-6) {
        CS.remove((ctx.f.constraints ??= {}), "sealedShort", role)
        CS.add(ctx.f.constraints, "providerShort", role)
      }
    }
  }
  return started
}

export function failRebuild(ctx: FuelCtx, record: RE.RetireRecord, reason?: string): void {
  const rebuild = record.rebuild
  if (rebuild === undefined) return
  const f = ctx.f
  delete f.retiring![record.role]
  const failed = ((f.rebuildFailedNeed ??= {})[record.node] ??= {})
  failed[rebuild.item] = math.max(failed[rebuild.item] ?? 0, rebuild.need)
  CS.remove((f.constraints ??= {}), "sealedShort", record.role)
  CS.add(f.constraints, "providerShort", record.role)
  log(`[rival-engineers] faction ${ctx.faction.name}: ${record.role} rebuild at ${rebuild.need}/s failed${reason !== undefined ? `: ${reason}` : ""}; keeping it and planning a parallel provider (D103)`)
}

export function rebuildsForGoal(f: FactoryState, goal: FactoryState["goals"][number]): RE.RetireRecord[] {
  return Object.values(f.retiring ?? {}).filter((r) => {
    const role = r.rebuild?.role
    return role !== undefined && (goal.nodes.some((n) => n.role === role) || goal.edges.some((e) => e.from === role || e.to === role))
  })
}

export function failGoalRebuilds(ctx: FuelCtx, goal: FactoryState["goals"][number]): void {
  for (const record of rebuildsForGoal(ctx.f, goal)) failRebuild(ctx, record)
}

/** Check the handover on a layout copy before scheduling any pickups. */
function rebuildCutoverProblem(ctx: FuelCtx, old: LogicalNode, heir: LogicalNode): string | undefined {
  const f = ctx.f
  const trial = cloneLayout(f.layout)
  const { renamed, dangling } = handOver(trial, old.id, heir.id)
  const touching = trial.routeOrder.filter((rid) => trial.routes[rid].from?.module === old.id || trial.routes[rid].to.module === old.id || dangling.indexOf(rid) >= 0)
  const removed = dependentRoutes(trial, touching)
  // Pre-soak review (DeepSeek V4.1 Flash): take the removed routes off the trial too, as `relocate` will. Filtering only
  // the routes a check starts from let `routesLand` follow a join or merge into a removed route still on the trial and
  // approve a cutover that leaves a consumer without a route.
  for (const rid of removed) if (trial.routes[rid] !== undefined) ripRoute(trial, rid)
  const survives = (id: string): boolean => trial.routes[id] !== undefined && removed.indexOf(trial.routes[id].id) < 0
  for (const eid of f.graph.edgeOrder) {
    const e = f.graph.edges[eid]
    if (e.kind !== "belt" || e.toPort === undefined || e.to === old.id) continue
    const to = { module: e.to, port: e.toPort }
    if (e.from !== old.id) {
      const paths = e.physical ?? []
      const kept = paths.map((id) => renamed[id] ?? id).filter((id) => survives(id))
      if (paths.some((id) => !survives(id)) && routesLand(f.layout, paths, to) && !routesLand(trial, kept, to)) {
        return `cutover would disconnect ${e.role}`
      }
      continue
    }
    let connected = false
    let missing: string | undefined
    for (const feed of LG.edgesInto(f.graph, e.to)) {
      if (feed.kind !== "belt" || feed.from !== heir.id || feed.toPort !== e.toPort || feed.item !== e.item) continue
      const routes = (feed.physical ?? []).map((id) => renamed[id] ?? id).filter((id) => survives(id))
      if (!routesLand(trial, routes, to)) continue
      const specs = partEntities(trial, { modules: [], routes: routes.map((id) => trial.routes[id].id), poles: [] })
      const absent = specs.find((spec) => findEntities(ctx.surface, { name: spec.name, position: { x: spec.x, y: spec.y }, force: ctx.faction.force, limit: 1 }).length === 0)
      if (absent === undefined) {
        connected = true
        break
      }
      missing = `expected ${absent.name} at ${absent.x},${absent.y}`
    }
    if (!connected) return `cutover cannot feed ${e.to}.${e.toPort} (${missing ?? "no retained route"})`
  }
  return undefined
}

/**
 * B591: an old mine that was kept for its consumers' sake (`relocate` with `ports`) is let go by the build that feeds them
 * (`runtime.ts` `laidAhead` says when), or once it brings nothing any more, once none of those ports is left without another
 * feed, or when a build that does not feed them waits for its ground (no plan should take it; the build would never go on).
 */
function serviceHeld(ctx: FuelCtx): void {
  const f = ctx.f
  if (ctx.faction.handovers === undefined) return
  const pending = pendingPorts(f)
  // The new lines stand but for what is in their way, and nobody else is building one: at once, the crew waits for it.
  for (const h of [...ctx.faction.handovers]) {
    // A build that was given up leaves its port waiting again.
    h.ready = h.ready.filter((p) => pending[p] === true)
    if (h.ready.length > 0 && h.ports.every((p) => h.ready.indexOf(p) >= 0 || pending[p] !== true)) HELD.release(ctx.faction, h, "the line that takes over stands but for what is in its way")
  }
  if (ctx.faction.handovers === undefined || ctx.tick % FUEL_CHECK_TICKS >= ctx.config.brainIntervalTicks) return
  for (const h of [...ctx.faction.handovers]) {
    const open = h.ports.filter((p) => f.graph.nodeOrder.some((id) => string.sub(p, 1, id.length + 1) === `${id}.`) &&
      (pending[p] === true || !f.graph.edgeOrder.some((id) => `${f.graph.edges[id].to}.${f.graph.edges[id].toPort}` === p)))
    const held: Record<number, boolean> = {}
    for (const id of h.jobs) if (getJob(ctx.faction.board, id)?.held === true) held[id] = true
    let waits: string | undefined
    for (const g of f.goals) {
      if (g.status !== "building") continue
      const b = g.plan !== undefined ? storage.planner?.entries[g.plan]?.build : undefined
      if (b?.ahead !== undefined) continue
      for (const id of [...(b?.clearJobs ?? []), ...(g.growBuild?.clearJobs ?? [])]) if (held[id]) waits = waits ?? g.id
    }
    const why = !HELD.produces(ctx.faction, h) ? "it brings nothing any more" : open.length === 0 ? "nobody waits for its replacement" : waits !== undefined ? `goal ${waits} needs its ground` : undefined
    if (why === undefined) continue
    HELD.release(ctx.faction, h, why)
  }
}

/**
 * D76: deconstructs retiring providers whose drills ran dry or whose replacement feeds every consumer port they fed
 * (checked once a minute, like the ore). One whose replacement can never be built keeps producing.
 */
export function serviceRetiring(ctx: FuelCtx): void {
  serviceHeld(ctx)
  const f = ctx.f
  if (f.retiring === undefined || ctx.tick % FUEL_CHECK_TICKS >= ctx.config.brainIntervalTicks) return
  const roles: string[] = []
  for (const id of f.graph.nodeOrder) roles.push(f.graph.nodes[id].role)
  for (const r of RE.pruneRetiring(f.retiring, roles)) log(`[rival-engineers] faction ${ctx.faction.name}: retiring ${r} dropped: its role left the graph`)
  const feeds = retireFeeds(f.graph)
  const noMerge = noMergePorts(f)
  const pending = pendingPorts(f)
  const roleOf: Record<string, boolean> = {}
  for (const r of roles) roleOf[r] = true
  // What was taken over lasts as long as the mine that took it and the port it goes to.
  if (f.takeovers !== undefined) f.takeovers = f.takeovers.filter((t) => roleOf[t.role] === true && !RE.takenByOther(t, feeds, f.retiring!) && f.graph.nodeOrder.some((id) => string.sub(t.port, 1, id.length + 1) === `${id}.`))
  const repairing = f.goals.some((g) => g.kind === "repair" && (g.status === "planning" || g.status === "building"))
  for (const [role] of pairs(f.retiring)) {
    const rec = f.retiring[role as string]
    const n = f.graph.nodes[rec.node]
    if (n === undefined) continue
    const reads = n.measured !== undefined ? LG.rateIn(n.measured.outputs, n.item ?? "") : undefined
    if (reads !== undefined) rec.peak = math.max(rec.peak ?? 0, reads)
    let heir = RE.replacement(rec, feeds, noMerge)
    // B261 (Codex review): a replacement counts once its module stands (B135), before the plan's belt into the port is
    // finished. A goal still planning or building a feed into one of this provider's ports finishes first, or its
    // consumers (a steam block's fuel included) lose the old belt before the new one carries anything.
    // A route repair (an in-place reroute: no edges of its own) may be rebuilding the replacement's belt: wait for it too.
    if (heir !== undefined && (repairing || feeds.some((x) => x.role === rec.role && pending[x.port] === true))) heir = undefined
    if (rec.rebuild !== undefined) {
      if (f.goals.some((g) => g.status === "planning")) continue
      const next = LG.nodeByRole(f.graph, rec.rebuild.role)
      if (heir === undefined || next?.lifecycle !== "built" || pendingRebuild(f, rec.rebuild.role)) continue
      const problem = rebuildCutoverProblem(ctx, n, next)
      if (problem !== undefined) {
        failRebuild(ctx, rec, problem)
        continue
      }
    } else if (heir === undefined && !mineDry(ctx, n)) continue
    // B574: connected is not enough: what it still makes must be covered (`RE.takeOver`).
    const resource = findModule(f.layout, n.id)?.def.anchor?.resource
    if (heir !== undefined && resource !== undefined && !mineDry(ctx, n)) {
      const item = n.item ?? resource
      const size = LG.rateIn(n.capacity.outputs, item)
      const made = RE.stillMakes(rec.peak ?? size, size, n.measured?.states?.starved ?? 0)
      const ports: Record<string, boolean> = {}
      for (const x of feeds) if (x.role === rec.role) ports[x.port] = true
      const cover = RE.takeOver(rec, feeds, made, ST.freeOutput(f, item, ports, rec.had), (f.takeovers ??= []), noMerge)
      if (cover === undefined) {
        if (rec.kept !== true) log(string.format("[rival-engineers] faction %s: %s (%s) stays: it still makes %.1f/s, more than is free elsewhere (B574%s)", ctx.faction.name, n.role, n.id, made, heir !== "" ? `; connected: ${heir}` : ""))
        rec.kept = true
        continue
      }
      // What a mine was built for is booked already (B575).
      const next = ST.nextFeeds(f)
      for (const t of cover) if (!next.some((x) => x.role === t.role && x.port === t.port)) f.takeovers.push(t)
    }
    delete f.retiring[role as string]
    // B591: those ports have no new belt yet: it goes on for them while it brings anything.
    const keepFor = heir === "" && !mineDry(ctx, n) ? feeds.filter((x) => x.role === rec.role && noMerge?.[x.port] === true).map((x) => x.port) : []
    const sealed = heir === "" && RE.replacement(rec, feeds) !== "" ? ": the ports it feeds take no merge, so their new feed waits for it to go (B259)" : ""
    relocate(ctx, n, `retire ${n.role}`, heir !== undefined ? `replaced${heir !== "" ? ` by ${heir}` : sealed} (${rec.why})` : `drills dry (${rec.why})`, 0, rec.rebuild !== undefined ? LG.nodeByRole(f.graph, rec.rebuild.role)?.id : undefined, keepFor)
  }
}

function pendingRebuild(f: FactoryState, role: string): boolean {
  return f.goals.some((g) => (g.status === "planning" || g.status === "building") &&
    (g.nodes.some((n) => n.role === role) || g.edges.some((e) => e.from === role || e.to === role)))
}

/**
 * B580 (user, in-session 2026-12-27: "Yes steam plant with no water can switch to solar"): the inland steam block (B184) of `goal`
 * found no shore for its pump either, or no path for its pipe: new power comes from solar fields, as without coal (B185). Returns
 * whether the goal can be designed again at once as solar: not while machines cannot make solar's parts (B194), nor for the
 * first plant, which is always steam (`design.ts` `allocatePowerPool`): those wait and look for water again (B53).
 */
export function solarForWater(ctx: FuelCtx, goal: Pick<FactoryGoal, "id" | "nodes">, design: DS.DesignContext): boolean {
  const c = (ctx.f.constraints ??= {})
  if (!CS.has(c, "solarPower", "water")) log(`[rival-engineers] faction ${ctx.faction.name}: no water reaches a steam block (goal ${goal.id}): new power comes from solar fields (B580)`)
  CS.setValue(c, "solarPower", "water", 0)
  return !goal.nodes.some((n) => n.role === "power") && DS.solarBuildable(design)
}

/**
 * `keepFor` (B591): the consumer ports (`node.port`) that get their new belt only once this one is gone from the layout: it
 * goes on producing for them until that belt stands (`jobs/held.ts`).
 */
export function relocate(ctx: FuelCtx, n: LogicalNode, what: string, why: string, depth = 0, heir?: string, keepFor: string[] = []): void {
  const f = ctx.f
  const m = findModule(f.layout, n.id)!
  const had = fedPorts(f.graph)
  // B330 / D92: the consumer ports it fed lose their supply; a goal that feeds one again restores it (`restoringEdges`).
  for (const eid of f.graph.edgeOrder) {
    const e = f.graph.edges[eid]
    const to = e !== undefined && e.from === n.id && e.toPort !== undefined ? f.graph.nodes[e.to] : undefined
    if (to !== undefined) (f.lostFeeds ??= {})[`${to.role}.${e.toPort}`] = ctx.tick
  }
  // B231: belts into it that feed other consumers through taps stay up to their last tap; only the tail past it goes.
  const beforeReroot = routeEntities(f.layout)
  const beforeRoutes = heir !== undefined ? [...f.layout.routeOrder] : []
  const sealedPorts = heir === undefined ? noMergePorts(f) : undefined
  const tooSmall = (joining: string[], ports: { module: string; port: string }[]): boolean => {
    const sealed = ports.filter((p) => sealedPorts?.[`${p.module}.${p.port}`] === true)
    if (sealed.length === 0 || !RE.smallHeirs(f.graph, n.id, joining, sealed)) return false
    log(`[rival-engineers] faction ${ctx.faction.name}: ${n.role} (${n.id}) goes, and with it its belt to ${sealed.map((p) => `${f.graph.nodes[p.module]?.role}.${p.port}`).join(", ")}, which takes one feed only: what joins it (${joining.join(", ")}) has too little to spare (B511)`)
    return true
  }
  // B289: a replacement merging into its belts keeps their tail past its join.
  const rr = handOver(f.layout, n.id, heir, tooSmall)
  const tail = entityDiff(beforeReroot, routeEntities(f.layout)).remove
  const tailJobs = tail.length > 0 ? applyDiff(ctx.surface, ctx.faction, tail, [], { priority: ctx.config.factoryBuildPriority }, f.layout).clearJobs : []
  for (const eid of f.graph.edgeOrder) {
    const e = f.graph.edges[eid]
    if (e.physical === undefined) continue
    const ph: string[] = []
    for (const p of e.physical) {
      const q = rr.renamed[p] ?? p
      if (ph.indexOf(q) < 0) ph.push(q)
    }
    e.physical = ph
  }
  // B430: builds under way on this layout know the renamed belts by their old names.
  for (const g of f.goals) {
    const entry = g.plan !== undefined ? storage.planner?.entries[g.plan] : undefined
    const parts = entry?.job?.layout === f.layout ? entry.build?.parts : undefined
    if (parts === undefined) continue
    const routes: RouteId[] = []
    for (const p of parts.routes) {
      const q = rr.renamed[p] ?? p
      if (routes.indexOf(q) < 0) routes.push(q)
    }
    parts.routes = routes
  }
  const r = abandonParts(ctx.surface, ctx.faction, f.layout, { modules: [n.id], routes: rr.dangling, poles: [] }, ctx.config.factoryBuildPriority)
  for (const id of tailJobs) r.clearJobs.push(id)
  // D55/P36: the replacement goal waits for these clear jobs; until then the old footprint is still `OWN` on the map.
  if (r.clearJobs.length > 0 && keepFor.length === 0) {
    f.relocation ??= {}
    f.relocation[n.role] = r.clearJobs
  }
  // Belt edges from it lose their routes (their consumers get producers again from the design); taps on its routes went
  // with them (ripRoute), so edges whose physical route is gone are dropped too.
  const gone: Record<string, boolean> = {}
  for (const rid of r.routes) gone[rid] = true
  for (const rid of beforeRoutes) if (f.layout.routes[rid] === undefined && rr.renamed[rid] === undefined) gone[rid] = true
  // D52 aliases: a node that shared its whole-patch mine has no module of its own and fed through its routes; it goes
  // with it (the design plans its role again), or later goals connect to its missing port.
  const drop: LogicalNode[] = [n]
  const consumers: string[] = []
  const droppedRoles: string[] = []
  const fedBy: LG.LogicalEdge[] = []
  for (const eid of f.graph.edgeOrder) if (f.graph.edges[eid].from === n.id) fedBy.push(f.graph.edges[eid])
  for (const eid of [...f.graph.edgeOrder]) {
    const e = f.graph.edges[eid]
    if (e.kind !== "belt") continue
    let lost = false
    for (const p of e.physical ?? []) if (gone[p]) lost = true
    if (e.from === n.id) lost = true
    if (!lost) continue
    LG.removeEdge(f.graph, eid)
    droppedRoles.push(e.role)
    if (e.to !== undefined && consumers.indexOf(e.to) < 0) consumers.push(e.to)
    const from = e.from !== undefined ? f.graph.nodes[e.from] : undefined
    if (from !== undefined && drop.indexOf(from) < 0 && findModule(f.layout, from.id) === undefined) drop.push(from)
  }
  for (const id of LG.sharersOf(f.graph, drop.map((d) => d.id))) {
    const a = f.graph.nodes[id]
    if (a === undefined || drop.indexOf(a) >= 0 || findModule(f.layout, a.id) !== undefined) continue
    // D103: a rebuild's replacement already feeds every old port; what shared the old module shares it now.
    if (heir !== undefined && a.alias === n.id) a.alias = heir as ModuleId
    else if (drop.some((d) => d.id === a.alias)) drop.push(a)
  }
  // B202: a dropped alias takes all its edges, and their surviving routes go with what taps them (planner/orphans.ts).
  const orphans = dropOrphans(f.graph, f.layout, drop.map((d) => d.id), droppedRoles, gone)
  for (const c of orphans.consumers) if (consumers.indexOf(c) < 0) consumers.push(c)
  if (orphans.routes.length > 0) {
    const o = abandonParts(ctx.surface, ctx.faction, f.layout, { modules: [], routes: orphans.routes, poles: [] }, ctx.config.factoryBuildPriority)
    for (const id of o.clearJobs) r.clearJobs.push(id)
    for (const rid of orphans.routes) r.routes.push(rid)
  }
  for (const d of drop) {
    LG.removeNode(f.graph, d.id)
    if (f.rebuildFailedNeed !== undefined) delete f.rebuildFailedNeed[d.id]
    CS.dropRole(f.constraints, d.role)
    GH.dropHolds(f, d.role)
  }
  if (keepFor.length > 0) {
    HELD.hold(ctx.faction, n.role, keepFor, r.clearJobs)
    log(`[rival-engineers] faction ${ctx.faction.name}: ${n.role} (${n.id}) goes on producing for ${keepFor.join(", ")} until the line that takes over stands (B591)`)
  }
  // B507: the belts handed to another producer (`rerootOutputs`) keep their connections, from it.
  const adopted = adoptFeeds(f.graph, f.layout, fedBy, ctx.tick)
  if (adopted.length > 0) log(`[rival-engineers] faction ${ctx.faction.name}: ${n.role} (${n.id}) goes, its belts stay as ${adopted.map((e) => e.role).join(", ")} (B507)`)
  f.fuelRelocations = (f.fuelRelocations ?? 0) + 1
  resyncReserved(ctx.faction, f.layout)
  // Its ore tiles are worked out: the terrain is scanned again before the next plan.
  markDirty(ctx.faction.surface, { x: m.rect.x - 8, y: m.rect.y - 8 }, { x: m.rect.x + m.rect.w + 8, y: m.rect.y + m.rect.h + 8 })
  log(`[rival-engineers] faction ${ctx.faction.name}: ${what} (${n.id}) ${why}: ${r.clearJobs.length} entities to deconstruct, ${r.routes.length} routes dropped${drop.length > 1 ? `, ${drop.length - 1} aliased nodes dropped` : ""}; the design plans a new one`)
  // D103 already verified the replacement feeds every old port. B51 would otherwise relocate a consumer
  // because an unrelated, externally supplied input (the sulfur test's water) has no graph edge.
  // B51 relocates a consumer whose lost feed leaves its input lane walled in, once per chain.
  if (depth > 0 || heir !== undefined) return
  for (const c of sealedConsumers(ctx, consumers, had)) {
    if (f.graph.nodes[c.id] === undefined) continue
    relocate(ctx, c, `B51 ${c.role}`, "lost its feed and its input lane is walled in", depth + 1)
  }
}

/** B256: moves of one role for an unfed sealed port before the safety net leaves it to the design (Codex review). */
const NOFEED_MAX_MOVES = 2

/**
 * B256 (bench17 seed 44444): a port marked `noFeed` (proved sealed on the faction's layout) is never planned again, so
 * no later plan fails on it and the failure-time relocation (`relocateSealed`) never runs for it. Three modules (both
 * labs and the blue chain's electronic-circuit block) lost their iron for good and the faction idled at 0 science.
 * While no goal plans or builds and no deferred reroute waits, move one built module whose marked port is still unfed
 * and still sealed on the current layout; the move drops its marks (`CS.dropRole`) and the design plans it again. A
 * role moves at most NOFEED_MAX_MOVES times this way (a replacement sealed in the same place would otherwise repeat).
 * A mark the layout no longer proves is dropped instead. Returns the moved role.
 */
export function relocateNoFeed(ctx: FuelCtx): string | undefined {
  const f = ctx.f
  for (const g of f.goals) if (g.status === "building" || g.status === "planning") return undefined
  if (GH.rerouteWaiting(f, ctx.tick, ctx.config.stallTicks) !== undefined) return undefined
  const keys = CS.keys(f.constraints, "noFeed")
  if (keys.length === 0) return undefined
  const t = storage.terrains?.[f.terrain]
  if (t === undefined) return undefined
  const view = laneView(ctx.faction, terrainView(t))
  const held = HELD.heldPorts(ctx.faction)
  // The escape `markSealedNoFeed` proved the seal with (factory.ts), or the recheck could disagree and flip the mark.
  const escape = RT.entryPolicy({ request: { modules: [], connections: [], center: { x: 0, y: 0 }, region: { x: 0, y: 0, w: 0, h: 0 } }, policy: ctx.config.layoutPolicy } as never).placement.portEscape ?? 0
  if (escape <= 0) return undefined
  for (const key of keys) {
    const [role, port] = string.match(key, "^(.*)%.([^%.]+)$")
    if (role === undefined || port === undefined) continue
    const n = LG.nodeByRole(f.graph, role)
    if (n === undefined || findModule(f.layout, n.id) === undefined || f.relocation?.[role] !== undefined) continue
    const fed: Record<string, boolean> = {}
    for (const e of LG.edgesInto(f.graph, n.id)) if (e.kind === "belt" && e.toPort !== undefined) fed[e.toPort] = true
    for (const rid of f.layout.routeOrder) {
      const r = f.layout.routes[rid]
      if (r !== undefined && r.to.module === n.id) fed[r.to.port] = true
    }
    if (fed[port] === true) continue
    if (sealedInputs(f.layout, view, n.id, fed, escape).indexOf(port) < 0) {
      // The layout no longer seals it (what walled it in moved): plan its feed again.
      delete f.constraints!.noFeed![key]
      log(`[rival-engineers] faction ${ctx.faction.name}: ${role} has its ${port} port open again: its input is planned again (B256)`)
      return undefined
    }
    // B613: the old mine still feeds it, so it works: it moves once that is let go.
    if (held[`${n.id}.${port}`] === true) continue
    const moves = (f.noFeedMoves ??= {})
    if ((moves[role] ?? 0) >= NOFEED_MAX_MOVES) continue
    moves[role] = (moves[role] ?? 0) + 1
    relocate(ctx, n, `B256 ${role}`, `has its ${port} port marked sealed and unfed (move ${moves[role]} of ${NOFEED_MAX_MOVES})`)
    return role
  }
  return undefined
}
