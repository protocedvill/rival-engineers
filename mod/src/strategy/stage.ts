import { CREW, CREW_PORT } from "./crew-stock"
import { LuaForce, LuaSurface, MapPosition } from "factorio:runtime"
import { Config } from "../config"
import { FactionState } from "../jobs/types"
import { curatedIds, curatedModule } from "../modules/library"
import { prototypeFacts } from "../modules/prototype-facts"
import { crewTakes, edgeDraw, edgesFrom, edgesInto, elasticConsumer, inputCapacity, labsStanding, nodeByRole, rateIn } from "../planner/logical"
import type { LogicalGraph, LogicalNode } from "../planner/logical"
import { findModule, growthDef } from "../planner/layout"
import { tiers } from "../planner/runtime"
import { factionSurface, getFaction } from "../jobs/faction"
import * as OIL from "./oil"
import { maxUnitTime, meanUnitTime, researchGoal } from "./research-queue"
import type { FactoryState } from "./factory-state"
import * as CS from "./constraints"
import { requiredRates, SupplyEdge, SupplyNode } from "./growth-plan"
import * as SS from "./sealed-supply"
import type { Patch } from "../world/resources"
import * as PC from "./power-choice"
import { rolePower } from "./node-facts"

// M6 stage helpers: stage targets, lab sizing per
// stage, the design's curated fallbacks, shared fuel and a second steam block, and the science-throughput sampling that
// checks the v1 bar (SPEC §3).

/** A grow whose expansion failed this many times no longer holds its stage (M6). */
export const GROW_MAX_FAILS = 3

/** D38: role prefix of temporary chest cells. */
export const TEMP_PREFIX = "temp:"

export function isTempRole(role: string): boolean {
  return string.sub(role, 1, TEMP_PREFIX.length) === TEMP_PREFIX
}

/** Science packs the first two stages use; a later pack (chemical, production, ...) starts the blue-and-beyond era. */
const EARLY_PACKS = ["automation-science-pack", "logistic-science-pack"]

/** The first stage whose target uses a pack beyond red/green (0-based), or -1. */
export function firstLateStage(config: Config): number {
  const stages = parseStages(config.factoryTargets)
  for (let i = 0; i < stages.length; i++) {
    for (const t of stages[i]) if (EARLY_PACKS.indexOf(t.item) < 0) return i
  }
  return -1
}

/** Stages of `factory-targets`: per stage, item → packs per minute. */
export function parseStages(value: string): { item: string; perMinute: number }[][] {
  const stages: { item: string; perMinute: number }[][] = []
  for (const [part] of string.gmatch(value, "[^;]+")) {
    const stage: { item: string; perMinute: number }[] = []
    for (const [item, n] of string.gmatch(part, "([^=,%s]+)%s*=%s*([%d%.]+)")) stage.push({ item, perMinute: tonumber(n)! })
    if (stage.length > 0) stages.push(stage)
  }
  return stages
}

/**
 * Seconds per research unit the labs of `stage` are sized for: `factory-research-unit-time` when set, else the stage's
 * entry of `factory-lab-sizing` ("mean" / "max" over the research goal's pack technologies, or seconds; the last entry
 * repeats).
 */
export function labUnitTime(config: Config, stage: number): number {
  if (config.factoryResearchUnitTime > 0) return config.factoryResearchUnitTime
  const parts: string[] = []
  for (const [p] of string.gmatch(config.factoryLabSizing, "[^;%s]+")) parts.push(p)
  const v = parts[math.min(stage, parts.length - 1)] ?? "mean"
  if (v === "max") return maxUnitTime()
  const n = tonumber(v)
  return n !== undefined && n > 0 ? n : meanUnitTime()
}

/**
 * How much output node `id` can add by growing in place: the units its ground was found to have room and ore for
 * (`growth-room.ts`), at their per-unit rate. Zero when it has no expansion unit (a fork is then the only way). The chain's
 * own feed is not consulted here; `supplyPass` raises it, `diffDesign` grows or forks it in turn, and a new consumer is
 * connected only once all of it stands (P122, `growthFirst`).
 *
 * B227 (`m7d6-222b` seed 222): zero once a growth of this provider was rejected: a steel column whose fuel port runs into
 * terrain failed every growth, yet kept offering four more units, and the robot, roboport and storage-chest stock rows
 * were tapped onto it until it carried 46 plates/min for 30/min of furnaces. A rejected growth is evidence; the next
 * design forks a parallel provider instead (B60). The count is kept until the next stage clears it (factory.ts), like
 * `providerShort`.
 */
function growableInPlace(f: Pick<FactoryState, "graph" | "layout" | "constraints" | "growRoom" | "upgradeRoom">, id: string, item: string): number {
  const node = f.graph.nodes[id]
  // P149: by units or by an upgrade, whichever adds more; the other counts once that one stands.
  return math.max(growableByUnits(f, id, item), node?.item === item ? (f.upgradeRoom?.[id] ?? 0) : 0)
}

/** The part of `growableInPlace` that adding units gives. */
function growableByUnits(f: Pick<FactoryState, "graph" | "layout" | "constraints" | "growRoom">, id: string, item: string): number {
  const node = f.graph.nodes[id]
  if (node !== undefined && (CS.value(f.constraints, "growFails", node.role) ?? 0) > 0) return 0
  const units = f.growRoom?.[id]?.units ?? 0
  if (units <= 0) return 0
  const m = findModule(f.layout, id as never)
  const e = m !== undefined ? growthDef(m).expand : undefined
  if (e === undefined || e.maxUnits <= 0) return 0
  let per = 0
  for (const r of e.perUnit.rates.outputs) if (r.item === item) per += r.perSecond
  return per * math.min(units, e.maxUnits)
}

/** What is booked of every producer, by node id: what its belts draw, or, where that is more, what is asked of it up the chain (B552). */
function bookings(f: FactoryState): Record<string, number> {
  const out: Record<string, number> = {}
  for (const id of f.graph.edgeOrder) {
    const e = f.graph.edges[id]
    if (e.kind !== "belt" || e.from === undefined || f.graph.nodes[e.from] === undefined || f.graph.nodes[e.to] === undefined) continue
    out[e.from] = (out[e.from] ?? 0) + edgeDraw(e, f.graph)
  }
  const drawn = chainDraws(f.graph)
  for (const id of f.graph.nodeOrder) {
    const asked = drawn[f.graph.nodes[id].role] ?? 0
    if (asked > (out[id] ?? 0)) out[id] = asked
  }
  for (const x of nextFeeds(f)) out[x.node] = (out[x.node] ?? 0) + x.rate
  return out
}

/** B576: what the belts and pipes out of each oil complex are booked for (`plannedOnly`: planned for, P144), by role, fluid and consumer port; not its surplus burner (B336), which takes what is left. */
export function oilBooked(f: FactoryState | undefined, plannedOnly = false): Record<string, Record<string, Record<string, number>>> {
  const out: Record<string, Record<string, Record<string, number>>> = {}
  if (f === undefined) return out
  for (const id of f.graph.edgeOrder) {
    const e = f.graph.edges[id]
    const from = e.from !== undefined ? f.graph.nodes[e.from] : undefined
    const to = f.graph.nodes[e.to]
    if (from?.generator !== "oil-complex" || to === undefined || e.kind !== "belt" || string.sub(to.role, -7) === ">burner") continue
    const m = ((out[from.role] ??= {})[e.item] ??= {})
    const port = `${to.role}.${e.toPort ?? ""}`
    m[port] = (m[port] ?? 0) + (plannedOnly ? e.plannedRate : edgeDraw(e, f.graph))
  }
  return out
}

/** P143: petroleum a second each oil complex is proven able to add by growing where it stands, by role. */
export function oilGrows(f: FactoryState | undefined): Record<string, number> {
  const out: Record<string, number> = {}
  if (f === undefined) return out
  for (const id of f.graph.nodeOrder) {
    const n = f.graph.nodes[id]
    if (n.generator === "oil-complex" && n.item !== undefined) out[n.role] = growableInPlace(f, id, n.item)
  }
  return out
}

/**
 * B575: the ports mines were built for that they are not connected to yet: those nobody but a retiring mine feeds. One that
 * got its belt from another mine, or whose feed from this one has no path, is no longer meant for it. `port`: by node id.
 */
export function nextFeeds(f: FactoryState): { node: string; role: string; port: string; key: string; rate: number; built: boolean }[] {
  const out: { node: string; role: string; port: string; key: string; rate: number; built: boolean }[] = []
  for (const id of f.graph.nodeOrder) {
    const n = f.graph.nodes[id]
    if (n.feedsNext === undefined || f.retiring?.[n.role] !== undefined) continue
    for (const x of n.feedsNext) {
      const to = nodeByRole(f.graph, x.to)
      if (to === undefined || CS.has(f.constraints, "providerNoTap", CS.feedKey(n.role, x.to, x.toPort))) continue
      const fed = edgesInto(f.graph, to.id).some((e) => e.kind === "belt" && e.toPort === x.toPort && e.from !== undefined && f.retiring?.[f.graph.nodes[e.from]?.role ?? ""] === undefined)
      if (!fed) out.push({ node: id, role: n.role, port: `${to.id}.${x.toPort}`, key: `${x.to}.${x.toPort}`, rate: x.rate, built: n.lifecycle === "built" })
    }
  }
  return out
}

/**
 * B571 (user, in-session 2026-12-27: "A mine is either fully booked or it is undersubscribed and has room for more
 * connections. [...] I would not let anything oversubscribe to anything."; oil: "Same logic applies"): what producer `id`
 * can still take on, the one number for every kind of producer and for both ways a consumer finds one (`sharing`'s
 * spare and the D68 fallback, which counted neither dry drills nor what is asked up the chain). What it makes, less
 * what is `booked`, plus its proven room to grow. One booked past what it makes offers nothing until it has grown (P96).
 */
function roomLeft(f: FactoryState, id: string, booked: Record<string, number>): number {
  const p = f.graph.nodes[id]
  if (p === undefined || p.item === undefined || !tappable(f, p.role)) return 0
  const used = booked[id] ?? 0
  const m = findModule(f.layout, (p.alias ?? p.id) as never)
  const room = spareForNode(p, used, wellsGive(f, p))
  if (room < -1e-6) return 0
  // B599 (user, in-session 2026-12-28: "that needs to be tackled and simplified"): `providerShort` says it cannot grow, no
  // more. Before (B265) one with a belt out offered nothing, as the mark can also stand for a full belt: a smelter once
  // asked for 15.2 of its 15 plates/s then stood 82% idle for hours while new ones were built (rand20 seed 7587711, 9 h).
  // The belt is counted itself instead (`beltsCarry`).
  if (CS.has(f.constraints, "providerShort", p.role)) return sealedInput(f, p.role) && used > 0 ? 0 : math.max(0, math.min(room, beltsCarry(f, id, m) - used))
  return math.max(0, room) + growableInPlace(f, id, p.item)
}

/** B599: what the belts out of producer `id` can carry of its item; no limit for a pipe, or while no belt of it was measured. */
function beltsCarry(f: FactoryState, id: string, m: ReturnType<typeof findModule>): number {
  const item = f.graph.nodes[id].item
  let ports = 0
  if (m !== undefined) for (const x of m.def.ports) if (x.kind === "belt-out" && x.item === item) ports++
  if (ports === 0) return math.huge
  let carries = 0
  for (const e of edgesFrom(f.graph, id)) if (e.kind === "belt" && e.item === item) carries = math.max(carries, e.capacityRate ?? 0)
  return carries > 0 ? carries * ports : math.huge
}

/** `roomLeft` of one producer. */
export function roomOf(f: FactoryState, id: string): number {
  return roomLeft(f, id, bookings(f))
}

/** B634: the makers with room for a consumer worth a belt of its own (`least` items/s, `factory-min-top-up`), by module id. */
export function roomyMakers(f: FactoryState, least: number): Record<string, boolean> {
  const booked = bookings(f)
  const out: Record<string, boolean> = {}
  for (const id of f.graph.nodeOrder) if (roomLeft(f, id, booked) >= math.max(least, 1e-6)) out[id] = true
  return out
}

/**
 * What the wells of pumpjack field `p` give now; undefined for anything else, and for a field being built: that one is
 * counted by its planned wells, like any module being built (B641). B658 (`mall156` seed 44444, 190 min): `fieldPotential`
 * reads built pumpjacks only, so a field just planned could be booked for nothing and the design asked for another, nine
 * in a minute, until no known field was left.
 */
function wellsGive(f: FactoryState, p: LogicalNode): number | undefined {
  if (p.generator !== "pumpjack-field" || p.item === undefined || p.lifecycle !== "built") return undefined
  const m = findModule(f.layout, (p.alias ?? p.id) as never)
  const faction = getFaction(f.faction)
  return faction !== undefined && m !== undefined ? OIL.fieldPotential(factionSurface(faction), faction.force, m, p.item) : undefined
}

/**
 * B574: what each standing producer of `item` can make beyond what is booked of it, by role; its belts into `ports` do not
 * count as booked (a retiring mine's consumers: what is planned there is what it would take over), unless it had them
 * before (`had`, as in `RetireRecord`): those carry what it gave already. `growth`: what it is
 * proven able to add by growing. None from one that is retiring, or that takes no new consumer unless it feeds one of
 * `ports` already.
 */
export function freeOutput(f: FactoryState, item: string, ports: Record<string, boolean>, had: string[]): { free: Record<string, number>; growth: Record<string, number> } {
  const booked = bookings(f)
  const there: Record<string, number> = {}
  for (const id of f.graph.edgeOrder) {
    const e = f.graph.edges[id]
    if (e.kind === "belt" && e.from !== undefined && e.toPort !== undefined && ports[`${e.to}.${e.toPort}`] === true && had.indexOf(`${f.graph.nodes[e.from]?.role}@${e.to}.${e.toPort}`) < 0) there[e.from] = (there[e.from] ?? 0) + edgeDraw(e, f.graph)
  }
  for (const x of nextFeeds(f)) if (ports[x.port] === true) there[x.node] = (there[x.node] ?? 0) + x.rate
  const free: Record<string, number> = {}
  const growth: Record<string, number> = {}
  for (const id of f.graph.nodeOrder) {
    const p = f.graph.nodes[id]
    if (p.item !== item || p.lifecycle !== "built" || f.retiring?.[p.role] !== undefined) continue
    const open = tappable(f, p.role)
    if (there[id] === undefined && !open) continue
    const room = spareForNode(p, math.max(0, (booked[id] ?? 0) - (there[id] ?? 0)), wellsGive(f, p))
    free[p.role] = math.max(0, room)
    if (open && room > -1e-6 && !CS.has(f.constraints, "providerShort", p.role)) growth[p.role] = growableInPlace(f, id, item)
  }
  return { free, growth }
}

/**
 * What a built provider can still deliver of its item: its machines' full rate, less a mine's dry drills, minus `used`.
 * B552 (user, in-session 2026-12-27: "same rule everywhere"; "there is sharing and excess capacity is used first"): for
 * every kind. A consumer that joins raises its provider's planned rate and, up the chain, its feeds' (`supplyPass`). Before
 * (B65) only the rate it was sized for counted, but for pumpjack fields and water pumps, so a module at full size, with no
 * unit left to grow by, offered nothing. `potential`: what a pumpjack field's wells give now.
 */
export function spareForNode(p: LogicalNode, used: number, potential?: number): number {
  if (p.item === undefined) return 0
  const made = rateIn(p.capacity.outputs, p.item) * (1 - math.min(1, p.measured?.missing?.depleted ?? 0))
  return (potential ?? made) - used
}

/**
 * The provider groups split into one provider per consumer (`providerSplit`, B61: the site of a new shared provider could
 * not reach them all). B510 (`af07fix` seed 44444, 6.2 h on): the mark outlived its reason. The mine was built minutes
 * later for one consumer, with room for 12 coal/s more, and until the end of the stage every other coal consumer was
 * still given a mine of its own (13 of them, no free patch left). Once the provider stands its site is settled: it is
 * tapped like any other, and a feed that finds no route is banned by itself (`providerNoTap`).
 */
export function openSplits(f: Pick<FactoryState, "graph" | "constraints"> | undefined): Record<string, boolean> | undefined {
  const all = CS.flags(f?.constraints, "providerSplit")
  if (f === undefined || all === undefined) return all
  const built: Record<string, boolean> = {}
  for (const id of f.graph.nodeOrder) {
    const n = f.graph.nodes[id]
    // Review: a growing provider reads "building" again but keeps its first `builtTick`; its mark must not come back.
    if (n.lifecycle === "built" || n.builtTick !== undefined) built[n.role] = true
  }
  const out: Record<string, boolean> = {}
  for (const [role] of pairs(all)) if (built[role] !== true) out[role] = true
  return out
}

/**
 * B19 (M6): from stage `factory-shared-providers` on (1-based; 0 = never) and once splitters can be built, providers are
 * shared (design.ts `DesignContext.sharing`): consumers already fed keep their producer; a producer's spare capacity
 * (planned output minus what its edges carry) is offered to new consumers of its item.
 */
export function sharing(ctx: { config: Config; force: LuaForce }, f: FactoryState | undefined, stage: number, force = false): { keep: Record<string, string>; spare: Record<string, Record<string, number>>; fallback?: Record<string, string[]>; fallbackRoom?: Record<string, number>; split?: Record<string, boolean>; blocked?: Record<string, boolean>; next?: Record<string, { role: string; rate: number; built: boolean }>; at?: Record<string, MapPosition>; center?: MapPosition; idle?: Record<string, boolean>; feeders?: Record<string, { role: string; rate: number }[]> } | undefined {
  const from = ctx.config.factorySharedProviders
  if (from <= 0 || stage + 1 < from || (!force && !splittersEnabled(ctx.force))) return undefined
  const keep: Record<string, string> = {}
  const spare: Record<string, Record<string, number>> = {}
  const idle: Record<string, boolean> = {}
  const feeds: Record<string, { role: string; rate: number }[]> = {}
  if (f !== undefined) {
    const offers: Record<string, boolean> = {}
    for (const id of f.graph.edgeOrder) {
      const e = f.graph.edges[id]
      if (e.kind !== "belt" || e.from === undefined) continue
      const p = f.graph.nodes[e.from]
      const c = f.graph.nodes[e.to]
      if (p === undefined || c === undefined) continue
      const key = `${e.item}@${c.role}@${e.toPort}`
      keep[key] = p.role
      // Keep the older role-level key for callers that do not distinguish ports. `blocked` below is authoritative:
      // expandShared checks the exact provider→consumer feed after either exact or legacy lookup.
      keep[`${e.item}@${c.role}`] = p.role
      offers[p.id] = true
      ;(feeds[`${c.role}.${e.toPort}`] ??= []).push({ role: p.role, rate: e.plannedRate })
    }
    // P136: the crew's stock stays with the producer that has it.
    for (const id of f.graph.nodeOrder) {
      const n = f.graph.nodes[id]
      if (n.item !== undefined && (n.crew ?? 0) > 0) keep[`${n.item}@${CREW}@${CREW_PORT}`] = n.role
    }
    const booked = bookings(f)
    for (const id of f.graph.nodeOrder) {
      const p = f.graph.nodes[id]
      if (p.item === undefined) continue
      // Review fix (M7d.5 Layers14): a built provider with no belt edge at all is idle capacity, not absent. Since D84's
      // layer split builds a raw provider one goal before the consumer route it was made for, a consumer goal that fails
      // leaves it built and unconnected. Leaving it out of `spare` made every later design fork another provider for the
      // same consumer (`parallelRole` skips built roles): 96 unconnected coal mines for one steel smelter.
      if (offers[id] !== true && (p.lifecycle !== "built" || (p.kind !== "module" && p.kind !== "outpost"))) continue
      // B65: with no capacity free, a provider that can grow in place still takes the consumer: it joins its role, the
      // design node's `need` rises to the total and `diffDesign` asks for the units (and, through `supplyPass`, its feed
      // chain for the ore). A whole new chain (mine, smelter, routes) is for a provider at its ceiling.
      const room = roomLeft(f, id, booked)
      if (room <= 0) continue
      ;(spare[p.item] ??= {})[p.role] = room
      if (offers[id] !== true && (p.crew ?? 0) <= 0 && p.feedsNext === undefined) idle[p.role] = true
    }
  }
  const feeders: Record<string, { role: string; rate: number }[]> = {}
  for (const [port, list] of pairs(feeds)) if (list.length > 1) feeders[port] = list
  const next: Record<string, { role: string; rate: number; built: boolean }> = {}
  if (f !== undefined) for (const x of nextFeeds(f)) next[x.key] = { role: x.role, rate: x.rate, built: x.built }
  const fallback = fallbackProducers(f)
  return { keep, spare, fallback, fallbackRoom: fallbackRoom(f, fallback), split: openSplits(f), blocked: CS.flags(f?.constraints, "providerNoTap"), next, at: f !== undefined ? placedAt(f) : undefined, center: f?.center, idle, feeders }
}

/**
 * B552: what is asked of every producer, by role, once each one's own consumers are counted up the chain: a belt laid
 * earlier keeps its old planned rate when the module it feeds gets more consumers. What a mine or field brings counts at
 * the module's full rate, as it is planned (design.ts `feedPorts`).
 */
function chainDraws(g: LogicalGraph): Record<string, number> {
  const raw: Record<string, boolean> = {}
  for (const id of g.nodeOrder) {
    const n = g.nodes[id]
    if (n.item !== undefined && (n.kind === "outpost" || n.generator === "pumpjack-field")) raw[n.item] = true
  }
  const nodes: SupplyNode[] = []
  const edges: SupplyEdge[] = []
  for (const id of g.nodeOrder) {
    const n = g.nodes[id]
    if (n.item === undefined || (n.kind !== "module" && n.kind !== "outpost")) continue
    const out = rateIn(n.capacity.outputs, n.item)
    if (out <= 0) continue
    const inputs: { item: string; perOutput: number }[] = []
    for (const r of n.capacity.inputs) if (r.item !== "electricity" && r.perSecond > 0) inputs.push({ item: r.item, perOutput: r.perSecond / out })
    let alongside: Record<string, number> | undefined
    for (const r of n.capacity.outputs) if (r.item !== n.item && r.perSecond > 0) (alongside ??= {})[r.item] = out / r.perSecond
    nodes.push({ role: n.role, item: n.item, inputs, alongside })
  }
  for (const id of g.edgeOrder) {
    const e = g.edges[id]
    if (e.kind !== "belt" || e.from === undefined || g.nodes[e.from] === undefined || g.nodes[e.to] === undefined) continue
    const c = g.nodes[e.to]
    let rate = edgeDraw(e, g)
    if (c.kind === "module" && raw[e.item] === true) {
      let total = 0
      for (const o of edgesInto(g, e.to)) if (o.kind === "belt" && o.item === e.item) total += o.plannedRate
      if (total > 0) rate = math.max(rate, ((inputCapacity(c, e.item) ?? 0) * e.plannedRate) / total)
    }
    edges.push({ from: g.nodes[e.from].role, to: c.role, item: e.item, rate })
  }
  // What the crew takes from a module's chests is one more consumer (review), as in the design (B337).
  for (const n of nodes) {
    const crew = crewTakes(nodeByRole(g, n.role))
    if (crew > 0) edges.push({ from: n.role, to: "<crew>", item: n.item, rate: crew })
  }
  return requiredRates(nodes, edges)
}

/** P136: the producers placed with a chest the crew takes from, by role. */
export function chestRoles(f: FactoryState | undefined): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  if (f === undefined) return out
  for (const id of f.graph.nodeOrder) {
    const n = f.graph.nodes[id]
    if (n.kind === "module" && findModule(f.layout, id)?.def.entities.some((e) => e.buffer === true) === true) out[n.role] = true
  }
  return out
}

/** B552: the middle of every placed module, by role. */
function placedAt(f: FactoryState): Record<string, MapPosition> {
  const out: Record<string, MapPosition> = {}
  for (const id of f.graph.nodeOrder) {
    const m = findModule(f.layout, id)
    if (m !== undefined) out[f.graph.nodes[id].role] = { x: m.rect.x + m.rect.w / 2, y: m.rect.y + m.rect.h / 2 }
  }
  return out
}

/** B265: whether one of `role`'s own input ports takes no merge (`noMerge`, keyed `role.port`). */
function sealedInput(f: FactoryState, role: string): boolean {
  const prefix = `${role}.`
  for (const k of CS.keys(f.constraints, "noMerge")) if (string.sub(k, 1, prefix.length) === prefix) return true
  return false
}

/**
 * D69: whether new consumers may tap provider `role` (not marked no-tap, not retiring, not running out). B265 (b264
 * replay, seed 3333 min 350): a short provider (it cannot grow) still offers the room it has; only its growth is not
 * offered (`spare`). Excluded, a built 15/s iron mine with no consumer left idled while its smelter waited on a new mine
 * 490 tiles away. A module capped by a sealed input (B262, `sealedShort`) offers nothing: its nameplate overstates it.
 */
function tappable(f: FactoryState, role: string): boolean {
  return !CS.has(f.constraints, "noTap", role) && !CS.has(f.constraints, "sealedShort", role) && f.retiring?.[role] === undefined && !oreRunsOut(f, role)
}

/** M7c: steps per item/s of over-planned measured draw in the design cache key (agent guess: a quarter item/s). */
const DRAW_KEY_STEPS = 4

/** B443, B447: what a built module may be asked a belt for: its role, and the item (`fuel` for `fuelAsk`). */
interface FeedAsk {
  to: string
  toPort: string
  rate: number
  item: string
}

/** B443: the asked roles whose module stands and stays; an ask ends with its module (a later one may take the role). */
function activeAsks(f: FactoryState, asks: Record<string, unknown> | undefined): LogicalNode[] {
  const out: LogicalNode[] = []
  for (const role of Object.keys(asks ?? {}).sort()) {
    const n = nodeByRole(f.graph, role)
    if (n === undefined) delete asks![role]
    else if (n.lifecycle === "built" && f.retiring?.[role] === undefined) out.push(n)
  }
  return out
}

/**
 * The asks for a feed of `item` to `n`, `rate` in all; none when it has no belt or pipe port for it. B563: every port that
 * takes the item gets an even share, as `portRate` splits it (a red line has two for iron plates), not only the first.
 */
function askFeeds(f: FactoryState, n: LogicalNode, item: string, rate: number, out: FeedAsk[]): void {
  if (rate <= 0) return
  const ports = (findModule(f.layout, n.id)?.canonical.ports ?? []).filter((p) => (p.kind === "belt-in" || p.kind === "pipe-in") && p.item === item)
  for (const p of ports) out.push({ to: n.role, toPort: p.id, rate: rate / ports.length, item })
}

/**
 * B443, B447: the belts the design is asked for: fuel (`FactoryState.fuelAsk`, at the module's full draw) and other
 * inputs (`feedAsk`, at the rate it was last planned for, so a small share does not call for a whole new mine).
 */
export function feedAsks(f: FactoryState | undefined, fuel: string): FeedAsk[] {
  const out: FeedAsk[] = []
  if (f === undefined) return out
  for (const n of activeAsks(f, f.fuelAsk)) {
    askFeeds(f, n, fuel, rateIn(n.capacity.inputs, fuel), out)
  }
  for (const n of activeAsks(f, f.feedAsk)) {
    for (const item of Object.keys(f.feedAsk![n.role]).sort()) {
      const full = rateIn(n.capacity.inputs, item)
      const planned = rateIn(n.planned.inputs, item)
      askFeeds(f, n, item, planned > 0 ? math.min(planned, full) : full, out)
    }
  }
  return out
}

/**
 * P110: the design's look ahead to the last stage: that stage's totals (kept in the factory's state per `key`, computed by
 * `totals`) and what the makers in the graph, but retiring ones, are planned for. Undefined in the first stage, and while
 * the last stage's design has errors (`key` holds the known resources: a newly found one tries again).
 */
export function horizon(f: FactoryState, stage: number, key: string, isMaker: (this: void, generator: string | undefined) => boolean, totals: (this: void) => Record<string, number> | undefined): { rates: Record<string, number>; need: Record<string, number>; have: Record<string, number> } | undefined {
  if (stage < 1) return undefined
  if (f.finalTotals === undefined || f.finalTotals.key !== key) f.finalTotals = { key, rates: totals() }
  const rates = f.finalTotals.rates
  if (rates === undefined) return undefined
  const need: Record<string, number> = {}
  const have: Record<string, number> = {}
  for (const id of f.graph.nodeOrder) {
    const n = f.graph.nodes[id]
    if (n.item === undefined || !isMaker(n.generator) || n.kind === "sink" || f.retiring?.[n.role] !== undefined) continue
    const rate = rateIn(n.planned.outputs, n.item)
    need[n.role] = rate
    have[n.item] = (have[n.item] ?? 0) + rate
  }
  return { rates, need, have }
}

/** B443, B447: the asks' part of the design cache key. */
function feedAskKey(f: FactoryState): string {
  const feeds = activeAsks(f, f.feedAsk).map((n) => `${n.role}:${Object.keys(f.feedAsk![n.role]).sort().join(",")}`)
  return `${activeAsks(f, f.fuelAsk).map((n) => n.role).join(";")}|${feeds.join(";")}`
}

/**
 * M7c: the design cache key's part for this session's signals: mines about to run out (`oreRunsOut`, no new taps), and
 * what consumers take beyond their plan (it counts against what a provider can still offer) and the crew from the chests,
 * in quarter item/s steps so measurement noise does not redesign every think.
 */
export function designSignals(f: FactoryState): string {
  const runningOut: string[] = []
  for (const [role] of pairs(f.oreLeft ?? {})) if (oreRunsOut(f, role as string)) runningOut.push(role as string)
  runningOut.sort()
  const draws: string[] = []
  for (const id of f.graph.edgeOrder) {
    const e = f.graph.edges[id]
    if (e.kind === "belt" && !elasticConsumer(f.graph, e) && (e.measuredRate ?? 0) > e.plannedRate) draws.push(`${id}:${math.floor((e.measuredRate! - e.plannedRate) * DRAW_KEY_STEPS)}`)
  }
  // B337 (Codex review): the crew's depot draws (design.ts supplyPass), in the same steps.
  const depots: string[] = []
  for (const id of f.graph.nodeOrder) {
    const d = f.graph.nodes[id].measured?.depotDraw
    if (d !== undefined && d > 0) depots.push(`${id}:${math.floor(d * DRAW_KEY_STEPS)}`)
  }
  // B571: what each provider was found able to grow by, and whether a growth of it was refused since.
  const rooms: string[] = []
  for (const id of f.graph.nodeOrder) {
    const units = f.growRoom?.[id]?.units ?? 0
    if (f.growRoom?.[id] !== undefined) rooms.push(`${id}:${(CS.value(f.constraints, "growFails", f.graph.nodes[id].role) ?? 0) === 0 ? units : 0}`)
    // P149: and by an upgrade.
    const up = f.upgradeRoom?.[id] ?? 0
    if (up > 0) rooms.push(`${id}^${string.format("%.6g", up)}`)
  }
  return `${runningOut.join(";")}|${rooms.join(";")}|${draws.join(";")}|${depots.join(";")}|${feedAskKey(f)}`
}

/**
 * M7c (seed 11): a mine whose ore at full output lasts less than its `minMinutes`. Full output, not the planned draw:
 * consumers with room take all a mine makes (two 4-furnace columns planned at 0.47/s drew its whole 1/s), so the planned
 * spare was never there and the mine ran out ~40 game-min after the blue line tapped it.
 */
export function oreRunsOut(f: FactoryState, role: string): boolean {
  const o = f.oreLeft?.[role]
  if (o === undefined) return false
  const n = nodeByRole(f.graph, role)
  if (n === undefined || n.item === undefined) return false
  // B391: the drain at full output as fuel.ts `checkMineOre` last computed it (capped by the drills, net of
  // productivity); a save from before B391 has none until the next check.
  const rate = o.fullDrain ?? rateIn(n.capacity.outputs, n.item)
  return rate > 0 && o.amount / rate / 60 < o.minMinutes
}

/**
 * P36 (b, proposed): for each item whose new producer could not be placed (the `fallback` constraint, plus `extra`), the
 * built producers of it new consumers tap instead, nearest the hub first (growable ones before those whose growth keeps
 * failing). Never one that is not tapped again (`noTap`).
 */
export function fallbackProducers(f: FactoryState | undefined, extra: string[] = []): Record<string, string[]> | undefined {
  if (f === undefined) return undefined
  const items = [...CS.keys(f.constraints, "fallback"), ...extra]
  if (items.length === 0) return undefined
  const booked = bookings(f)
  let out: Record<string, string[]> | undefined
  for (const item of items) {
    const list: { role: string; key: number }[] = []
    for (const id of f.graph.nodeOrder) {
      const n = f.graph.nodes[id]
      if (n.item !== item || (n.kind !== "module" && n.kind !== "outpost") || n.lifecycle !== "built") continue
      if (roomLeft(f, id, booked) <= 1e-6) continue
      const m = findModule(f.layout, id)
      if (m === undefined) continue
      const dx = m.rect.x + m.rect.w / 2 - f.center.x
      const dy = m.rect.y + m.rect.h / 2 - f.center.y
      const blocked = (CS.value(f.constraints, "growFails", n.role) ?? 0) >= GROW_MAX_FAILS ? 1e9 : 0
      list.push({ role: n.role, key: blocked + dx * dx + dy * dy })
    }
    list.sort((a, b) => (a.key !== b.key ? a.key - b.key : a.role < b.role ? -1 : 1))
    if (list.length === 0) continue
    out ??= {}
    out[item] = list.map((x) => x.role)
  }
  return out
}

/** B393: what each D68 fallback producer can still take (role → items/s, `roomLeft`). The design taps it only that far. */
export function fallbackRoom(f: FactoryState | undefined, fallback: Record<string, string[]> | undefined): Record<string, number> | undefined {
  if (f === undefined || fallback === undefined) return undefined
  const booked = bookings(f)
  const out: Record<string, number> = {}
  for (const [, roles] of pairs(fallback)) {
    for (const role of roles) {
      const n = nodeByRole(f.graph, role)
      if (n !== undefined) out[role] = roomLeft(f, n.id, booked)
    }
  }
  return out
}

/**
 * M6: the largest share of the stage target cluster 1 may take, from its modules that can't grow (`cluster1Caps`: role →
 * the share it could still serve when its growth failed for good). Undefined: no cap.
 */
export function cluster1Max(f: FactoryState | undefined): number | undefined {
  let out: number | undefined
  for (const [, v] of pairs(CS.values(f?.constraints, "cluster1Caps") ?? {})) out = math.min(out ?? 1, v)
  return out
}

/**
 * B583 (user, in-session 2026-12-27: "Yes on 14, 15, 22"): every built steam block, the one record of what steam can give: its size, what
 * its built coal supply can burn (shared among all it feeds; B191: not from a mine that is retiring or running out), and
 * whether it can still grow (B66, B286: not after `GROW_MAX_FAILS` failed growths). Before, four lists held parts of this.
 */
export function installedSteam(f: FactoryState | undefined, fuel: string, automaticFuel: boolean): NonNullable<import("./design").DesignContext["installedSteam"]> {
  const out: NonNullable<import("./design").DesignContext["installedSteam"]> = []
  if (f === undefined) return out
  const fuels: Record<string, number> = {}
  const fuelJ = prototypeFacts.fuelValue(fuel)
  for (const id of f.graph.edgeOrder) {
    const e = f.graph.edges[id]
    if (e.item !== fuel || e.from === undefined) continue
    const from = f.graph.nodes[e.from]
    if (from?.lifecycle !== "built" || f.retiring?.[from.role] !== undefined || oreRunsOut(f, from.role)) continue
    fuels[from.id] = (fuels[from.id] ?? 0) + edgeDraw(e, f.graph)
  }
  for (const id of f.graph.nodeOrder) {
    const n = f.graph.nodes[id]
    if (n.lifecycle !== "built" || n.generator !== "steam-block" || !rolePower(n.role)) continue
    const capacity = rateIn(n.capacity.outputs, "electricity")
    let usable = capacity
    if (automaticFuel) {
      let supplied = 0
      for (const eid of f.graph.edgeOrder) {
        const e = f.graph.edges[eid]
        if (e.to !== id || e.item !== fuel || e.from === undefined || fuels[e.from] === undefined) continue
        const available = rateIn(f.graph.nodes[e.from].capacity.outputs, fuel)
        const used = fuels[e.from]
        if (used > 0) supplied += edgeDraw(e, f.graph) * math.min(1, available / used)
      }
      usable = math.min(capacity, supplied * fuelJ)
    }
    out.push({ role: n.role, capacity, usable, grows: (CS.value(f.constraints, "growFails", n.role) ?? 0) < GROW_MAX_FAILS })
  }
  out.sort((a, b) => (a.role === "power" ? 1 : tonumber(string.sub(a.role, 7)) ?? math.huge) -
    (b.role === "power" ? 1 : tonumber(string.sub(b.role, 7)) ?? math.huge) || (a.role < b.role ? -1 : a.role > b.role ? 1 : 0))
  return out
}

/** B185: power must come from solar fields (`PC.noCoal`). */
export function noCoal(f: FactoryState | undefined, patches: Patch[]): boolean {
  return PC.noCoal(f?.constraints, patches)
}

/** B185: tiles to the nearest free coal patch (`PC.coalDistance`). */
export function coalDistance(f: FactoryState | undefined, patches: Patch[], from: MapPosition, fuel: string): number {
  return PC.coalDistance(f?.layout.modules ?? [], patches, from, fuel)
}

/** Actual output capacity of built provider roles, for the B60 provider-group split. */
export function providerCaps(f: FactoryState | undefined): Record<string, number> {
  const out: Record<string, number> = {}
  if (f === undefined) return out
  for (const id of f.graph.nodeOrder) {
    const n = f.graph.nodes[id]
    if (n.lifecycle !== "built" || n.item === undefined) continue
    const cap = rateIn(n.capacity.outputs, n.item)
    // B596: a module left without a machine (`builtShare` 0) gives nothing; left out, it would read as not built yet.
    if (cap > 0 || n.builtShare !== undefined) out[n.role] = math.max(out[n.role] ?? 0, cap)
  }
  // B262: a module whose sealed input is fed only by unexpandable providers makes what that input carries.
  for (const [role, lim] of pairs(SS.sealedLimits(f.graph, CS.flags(f.constraints, "noMerge"), CS.flags(f.constraints, "providerShort"), out))) {
    out[role as string] = math.min(out[role as string] ?? lim.cap, lim.cap)
  }
  // B601: one that cannot grow gives no more than its belts out carry, for the consumers it has too.
  for (const role of CS.keys(f.constraints, "providerShort")) {
    const n = nodeByRole(f.graph, role)
    if (n !== undefined && out[role] !== undefined) out[role] = math.min(out[role], beltsCarry(f, n.id, findModule(f.layout, (n.alias ?? n.id) as never)))
  }
  return out
}

/**
 * B641 (user, in-session 2026-12-31: "yes to all four"): the most each placed provider can be booked for, by role, from
 * the moment its place is planned: what it makes at the size it was placed at, and the growth proven for it. Before, one
 * still being built, or built and to be grown, counted as able to grow to any size: a mine placed at 1/s (B393) was booked
 * for 8.1/s, and the second mine was only planned once it stood. A `providerShort` one is held to `providerCaps`.
 */
export function providerLimits(f: FactoryState | undefined): Record<string, number> {
  const out: Record<string, number> = {}
  if (f?.growRoom === undefined) return out
  for (const id of f.graph.nodeOrder) {
    const n = f.graph.nodes[id]
    if ((n.lifecycle !== "built" && n.lifecycle !== "building") || n.item === undefined || (n.kind !== "module" && n.kind !== "outpost")) continue
    if (CS.has(f.constraints, "providerShort", n.role) || f.retiring?.[n.role] !== undefined || findModule(f.layout, id as never) === undefined) continue
    out[n.role] = math.max(0, spareForNode(n, 0, wellsGive(f, n))) + growableInPlace(f, id, n.item)
  }
  return out
}

/** B350: a short provider must still supply the committed draw of consumers outside the active design. */
export function providerOverdraw(f: FactoryState | undefined): Record<string, Record<string, number>> {
  const result: Record<string, Record<string, number>> = {}
  if (f === undefined) return result
  for (const role of CS.keys(f.constraints, "providerShort")) {
    const n = nodeByRole(f.graph, role)
    if (n?.lifecycle !== "built" || f.retiring?.[role] !== undefined) continue
    for (const e of edgesFrom(f.graph, n.id)) {
      if (e.kind !== "belt" || e.item !== n.item || e.physical.length === 0) continue
      const draw = edgeDraw(e, f.graph)
      const consumer = f.graph.nodes[e.to]
      if (draw <= 0 || consumer === undefined) continue
      const key = `${e.item}@${consumer.role}@${e.toPort}`
      const draws = (result[role] ??= {})
      draws[key] = (draws[key] ?? 0) + draw
    }
  }
  return result
}

/**
 * B262: marks the modules a sealed input caps (see `strategy/sealed-supply.ts`) as short providers, so the next design
 * keeps them at that capacity and plans the rest as a parallel module (B60), and unmarks those it marked whose cap went
 * (Codex review: a replacement feed restored it), unless their own failed growths made them short too.
 */
export function markSealedShort(faction: string, f: FactoryState): void {
  const raw: Record<string, number> = {}
  for (const id of f.graph.nodeOrder) {
    const n = f.graph.nodes[id]
    if (n.lifecycle !== "built" || n.item === undefined) continue
    const cap = rateIn(n.capacity.outputs, n.item)
    if (cap > 0) raw[n.role] = math.max(raw[n.role] ?? 0, cap)
  }
  const c = (f.constraints ??= {})
  const limits = SS.sealedLimits(f.graph, CS.flags(c, "noMerge"), CS.flags(c, "providerShort"), raw)
  for (const role of CS.keys(c, "sealedShort")) {
    if (limits[role] !== undefined) continue
    CS.remove(c, "sealedShort", role)
    if ((CS.value(c, "growFails", role) ?? 0) >= GROW_MAX_FAILS) continue
    CS.remove(c, "providerShort", role)
    log(`[rival-engineers] faction ${faction}: ${role} is no longer capped by a sealed input (B262)`)
  }
  const roles: string[] = []
  for (const [role] of pairs(limits)) roles.push(role as string)
  roles.sort()
  for (const role of roles) {
    const lim = limits[role]
    if (!CS.add(c, "providerShort", role)) continue
    CS.add(c, "sealedShort", role)
    log(string.format("[rival-engineers] faction %s: %s is capped by its sealed %s (%.3g of %.3g/s in, %.3g of %.3g/s out): keeping it and planning a parallel module (B262)", faction, role, lim.port, lim.supply, lim.need, lim.cap, lim.full))
  }
}

/** B247: the labs each built lab array has (its canonical module), by role. */
export function builtLabCounts(f: FactoryState | undefined, lab: string): Record<string, number> {
  const out: Record<string, number> = {}
  if (f === undefined) return out
  for (const id of f.graph.nodeOrder) {
    const n = f.graph.nodes[id]
    if (n.lifecycle !== "built" || n.kind !== "labs") continue
    const m = findModule(f.layout, n.id)
    if (m === undefined) continue
    let c = 0
    for (const e of m.canonical.entities) if (e.name === lab) c++
    out[n.role] = labsStanding(n, c)
  }
  return out
}

/** The actual belt inputs of each installed lab array. */
export function builtLabPacks(f: FactoryState | undefined): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  if (f === undefined) return out
  for (const id of f.graph.nodeOrder) {
    const n = f.graph.nodes[id]
    if (n.kind !== "labs" || n.lifecycle !== "built") continue
    const def = findModule(f.layout, n.id)?.canonical
    if (def === undefined) continue
    const packs: string[] = []
    for (const p of def.ports) if (p.kind === "belt-in" && p.item !== undefined) packs.push(p.item)
    out[n.role] = packs
  }
  return out
}

/** M7d.4: the generator of every role in the factory graph (any lifecycle), for `DesignContext.builtGenerators`. */
export function builtGenerators(f: FactoryState | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (f === undefined) return out
  for (const id of f.graph.nodeOrder) {
    const n = f.graph.nodes[id]
    if (n.generator !== undefined) out[n.role] = n.generator
  }
  return out
}

/** B97: the consumer ports (`role.port`) each built provider role feeds over its belt edges. */
export function providerFeeds(f: FactoryState | undefined): Record<string, Record<string, boolean>> {
  const out: Record<string, Record<string, boolean>> = {}
  if (f === undefined) return out
  for (const id of f.graph.edgeOrder) {
    const e = f.graph.edges[id]
    if (e === undefined || e.kind !== "belt" || e.from === undefined || e.to === undefined || e.toPort === undefined) continue
    const from = f.graph.nodes[e.from]
    const to = f.graph.nodes[e.to]
    if (from === undefined || to === undefined || from.lifecycle !== "built") continue
    ;(out[from.role] ??= {})[`${to.role}.${e.toPort}`] = true
  }
  // P136: the crew, from its chest.
  for (const id of f.graph.nodeOrder) {
    const n = f.graph.nodes[id]
    if (n.lifecycle === "built" && (n.crew ?? 0) > 0) (out[n.role] ??= {})[`${CREW}.${CREW_PORT}`] = true
  }
  return out
}

/**
 * D76: provider roles being retired. Their consumers need a replacement planned under a distinct parallel role, and
 * their spare capacity must not be offered to new consumers (the provider is going away).
 */
export function retiringRoles(f: FactoryState | undefined): Record<string, boolean> | undefined {
  let out: Record<string, boolean> | undefined
  for (const [role] of pairs(f?.retiring ?? {})) {
    out ??= {}
    out[role as string] = true
  }
  return out
}

/** B575: the retiring mines whose ore runs out (the design's `runningOut`): `replacement` lets go of those only while a port they feed takes no second belt. */
export function runningOut(f: FactoryState | undefined): Record<string, boolean> | undefined {
  let out: Record<string, boolean> | undefined
  for (const [role, rec] of pairs(f?.retiring ?? {})) if (rec.depleting === true) (out ??= {})[role as string] = true
  return out
}

function splittersEnabled(force: LuaForce): boolean {
  const sp = tiers()[0]?.splitter
  const r = sp !== undefined ? (prototypeFacts.recipeForItem(sp) ?? sp) : undefined
  return r !== undefined && force.recipes[r]?.enabled === true
}

/** Curated modules by the item they make (their recipe's product on a belt-out port): the design's fallback (M6 green). */
export function curatedProducers(): Record<string, string> {
  const out: Record<string, string> = {}
  for (const id of curatedIds()) {
    const def = curatedModule(id)
    if (def.recipe === undefined) continue
    for (const p of def.ports) if (p.kind === "belt-out" && p.item !== undefined && out[p.item] === undefined) out[p.item] = id
  }
  return out
}


// Science throughput (SPEC §3)

const SCIENCE_SAMPLE_TICKS = 3600
/** Samples kept (game minutes): an 8-hour run plus margin. */
const SCIENCE_MAX_SAMPLES = 600

export function researchDone(force: LuaForce): boolean {
  for (const t of researchGoal()) if (!force.technologies[t]?.researched) return false
  return true
}

/** What a stage whose packs are all automated still waits for: nothing, or the robot technologies its packs can research (D93). */
export type StageWait = "none" | "robots"

/**
 * Whether the factory moves on from stage `stage`. P116 (user, in-session 2026-12-28): as soon as every pack of the stage is
 * automated, whatever is still pending: replacements, repairs and growths never all finish (B272), and each finished build
 * asks for the next; in 47 games the blue stage waited 82 game-min in the median for a moment with nothing pending. What is
 * left of the stage stays in the design of the next. D93 (user, 2026-12-05): the small blue stage (P46) is there so that the
 * robot technologies get researched before the base grows, so a stage whose packs can research them (`waits`) goes on until
 * they are, without a time limit (user, in-session 2026-12-30: the 120 game-min fallback never ran in 26 long games).
 */
export function stageOver(stages: { item: string; perMinute: number }[][], stage: number, automated: Record<string, boolean>, waits: StageWait): boolean {
  if (stage + 1 >= stages.length) return false
  for (const t of stages[stage] ?? []) if (automated[t.item] !== true) return false
  return waits === "none"
}

/**
 * B444: the science packs `force` has used on research, from the units it finished (finished technologies, levels and
 * partial progress; packs of technologies unlocked by script count too, a constant in every difference). The force's
 * consumption statistics miss packs that one lab hands to the next: a half-used pack joins the next lab's stack without
 * being counted (engine-capabilities "B444 finding": 184 used, 92 counted). Every level is taken at the current level's
 * cost: right for the throughput sinks (30 units a level); no other infinite technology is in the research goal.
 */
export function packsResearched(force: LuaForce): Record<string, number> {
  const out: Record<string, number> = {}
  const current = force.current_research?.name
  for (const [name, t] of pairs(force.technologies)) {
    const packs = t.research_unit_ingredients
    if (packs.length === 0) continue
    const levels = t.researched ? t.level - t.prototype.level + 1 : t.level - t.prototype.level
    const units = (levels + (name === current ? force.research_progress : t.saved_progress)) * t.research_unit_count
    if (units > 0) for (const p of packs) out[p.name] = (out[p.name] ?? 0) + units * p.amount
  }
  return out
}

/** B612: the packs a minute that pass: the passing rate, or the stage's own target when it asks for less. */
export function passRate(target: number, pass: number): number {
  return math.min(target, pass)
}

/** Once per game minute: packs made and used, the `automated:<pack>`, `science-sustained`, `research-goal-done` and `v1-done` milestones. */
export function sampleScience(ctx: { f: FactoryState; faction: FactionState; force: LuaForce; surface: LuaSurface; tick: number; config: Config }, automated: Record<string, boolean>, mark: (this: void, name: string) => void): void {
  const f = ctx.f
  const brain = ctx.faction.brain!
  if (brain.milestones["research-goal-done"] === undefined && researchDone(ctx.force)) mark("research-goal-done")
  f.science ??= { samples: [], best: 0 }
  const sc = f.science
  if (sc.byUnits !== true) {
    // A save from before B444: its samples hold the statistics' count.
    sc.samples = []
    sc.byUnits = true
  }
  const last = sc.samples[sc.samples.length - 1]
  if (last !== undefined && ctx.tick - last.tick < SCIENCE_SAMPLE_TICKS) return
  const stages = parseStages(ctx.config.factoryTargets)
  const target = stages[stages.length - 1] ?? []
  const stats = ctx.force.get_item_production_statistics(ctx.surface)
  const made: Record<string, number> = {}
  const used: Record<string, number> = {}
  const researched = packsResearched(ctx.force)
  for (const t of target) {
    made[t.item] = stats.get_input_count(t.item)
    used[t.item] = researched[t.item] ?? 0
  }
  sc.samples.push({ tick: ctx.tick, made, used })
  if (sc.samples.length > SCIENCE_MAX_SAMPLES) sc.samples.shift()
  // Automated packs beyond the first (green): its producer is built and the labs used some.
  for (const t of target) if (brain.milestones[`automated:${t.item}`] === undefined && automated[t.item] && used[t.item] >= 10) mark(`automated:${t.item}`)
  // Sustained: every pack over the window at the passing rate. P82: the last stage is built for more than that (B612).
  const window = ctx.config.factorySustainMinutes
  const n = sc.samples.length
  if (n <= window || target.length === 0) return
  const then = sc.samples[n - 1 - window]
  const minutes = (ctx.tick - then.tick) / 3600
  let worst = math.huge
  const rates: Record<string, number> = {}
  for (const t of target) {
    const r = (used[t.item] - (then.used[t.item] ?? 0)) / minutes
    rates[t.item] = r
    worst = math.min(worst, r / passRate(t.perMinute, ctx.config.factoryPassRate))
  }
  sc.rates = rates
  if (worst > sc.best) {
    sc.best = worst
    sc.bestTick = ctx.tick
  }
  if (worst >= 1 && brain.milestones["science-sustained"] === undefined) {
    mark("science-sustained")
    log(`[rival-engineers] faction ${ctx.faction.name}: science sustained over ${window} min: ${target.map((t) => `${t.item} ${string.format("%.1f", rates[t.item])}/min`).join(", ")}`)
  }
  if (brain.milestones["science-sustained"] !== undefined && brain.milestones["research-goal-done"] !== undefined) mark("v1-done")
}

