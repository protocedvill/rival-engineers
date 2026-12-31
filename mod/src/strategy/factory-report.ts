import { LuaEntity, LuaForce } from "factorio:runtime"
import { getConfig } from "../config"
import { buildGraph, FactoryGraph } from "../planner/graph"
import { Vec } from "../planner/grid"
import { findModule } from "../planner/layout"
import { LogicalNode, nodesOf, rateIn, supplyGaps } from "../planner/logical"
import { entryPolicy, tiers } from "../planner/runtime"
import { statusCounts } from "./reconcile"
import { isTempRole } from "./stage"
import { findEntities } from "../work"
import { wireModule } from "../modules/circuits"
import { bufferAt, bufferSlotsFor, registerBuffer, setBufferProduction, setBufferSlots } from "../modules/buffers"
import { servesMall } from "../jobs/take-rank"
import * as UP from "./upgrade-parts"
import { notePlaced } from "./placed"
import { mallSlots, notePeaks, stockChestSlots } from "./mall-stock"
import type { FactoryState } from "./factory-state"
import * as CS from "./constraints"
import * as SW from "./stock-wait"
import { prototypeFacts } from "../modules/prototype-facts"
import { cache as registerCache } from "../cache-registry"

/** P74 (c): the steam fuel reserve as supply points (bootstrap `registerSupplies`). */
/** Re-exported for `bootstrap.ts`, which imports this module as a namespace (Lua's limit on locals per file). */
export { reservePoints } from "./fuel-reserve"

// Read-only views of a faction's factory: the D38 temporary cells and the mall's chests as supply sources for the bootstrap economy, and the telemetry / graph
// reports (D29).

function getFactory(name: string): FactoryState | undefined {
  return storage.factories?.[name]
}

function researchedTechs(force: LuaForce): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const [name, t] of pairs(force.technologies)) if (t.researched) out[name as string] = true
  return out
}

function policyFor() {
  return entryPolicy({ request: { modules: [], connections: [], center: { x: 0, y: 0 }, region: { x: 0, y: 0, w: 0, h: 0 } }, policy: getConfig().layoutPolicy } as never)
}

/** A built temporary cell of `item`: its input and output chests and the assembler, for the economy (bootstrap.ts). */
export interface TempCell {
  node: string
  /** The product the cell makes (its node's item). */
  item: string
  recipe: string
  input: LuaEntity
  output: LuaEntity
  machine?: LuaEntity
  /** Products per second at full speed. */
  rate: number
}

export function tempCells(factionName: string, item?: string): TempCell[] {
  const out: TempCell[] = []
  const f = getFactory(factionName)
  if (f === undefined) return out
  const faction = storage.factions[factionName]
  const surface = game.surfaces[faction.surface]
  for (const n of nodesOf(f.graph, "sink")) {
    if (!isTempRole(n.role) || n.lifecycle !== "built" || n.recipe === undefined || n.item === undefined) continue
    const nodeItem = n.item
    const recipe = n.recipe
    if (item !== undefined && nodeItem !== item) continue
    const m = findModule(f.layout, n.id)
    if (m === undefined) continue
    let inPos: Vec | undefined
    let outPos: Vec | undefined
    for (const p of m.def.ports) {
      if (p.kind === "chest-in") inPos = p.pos
      if (p.kind === "chest-out") outPos = p.pos
    }
    if (inPos === undefined || outPos === undefined) continue
    const input = findEntities(surface, { type: "container", force: faction.force, position: { x: m.origin.x + inPos.x, y: m.origin.y + inPos.y }, limit: 1 })[0]
    const output = findEntities(surface, { type: "container", force: faction.force, position: { x: m.origin.x + outPos.x, y: m.origin.y + outPos.y }, limit: 1 })[0]
    if (input === undefined || output === undefined) continue
    const area = { left_top: { x: m.rect.x, y: m.rect.y }, right_bottom: { x: m.rect.x + m.rect.w, y: m.rect.y + m.rect.h } }
    const machine = findEntities(surface, { type: "assembling-machine", force: faction.force, area, limit: 1 })[0]
    out.push({ node: n.id, item: nodeItem, recipe, input, output, machine, rate: rateIn(n.capacity.outputs, nodeItem) })
  }
  return out
}

// ---------------------------------------------------------------------------------------------------------
// Material supply (B32): the factory's output chests (the mall's and the temporary cells') are supply points the crew
// takes from directly when a job needs their items.

/** Built chest-out port chests of the factory's sink modules (mall, temporary cells), in node order; `mall`: a mall chest's item, `share`: how many of its chests hold it. */
export function supplyChests(factionName: string): { entity: LuaEntity; temp: boolean; stock: boolean; mall?: string; share: number }[] {
  const out: { entity: LuaEntity; temp: boolean; stock: boolean; mall?: string; share: number }[] = []
  const f = getFactory(factionName)
  if (f === undefined) return out
  const faction = storage.factions[factionName]
  const surface = game.surfaces[faction.surface]
  for (const n of nodesOf(f.graph)) {
    // P136: a producer that keeps the crew's stock serves it like a stock row.
    const keeps = (n.crew ?? 0) > 0
    if (n.kind !== "sink" && !keeps) continue
    // M7d.5: a stock row's (roboports, robots) buffer chest is supply that is taken from in any amount (one roboport
    // is all a goal may need), so it registers here, before the buffers. It counts once the chest is in the world, not
    // when its node is built: the robot row's roboport head is in the same goal as the roboport row, so the goal
    // waited for its own roboport (soak m7d5-robots5: 2 roboports in the chest, the ghost unfilled for 86 game-min
    // until 5 had piled up).
    const stock = keeps || string.sub(n.role, 1, 6) === "stock:"
    if (n.lifecycle !== "built" && !stock) continue
    const m = findModule(f.layout, n.id)
    if (m === undefined) continue
    const at: { pos: { x: number; y: number }; mall?: string }[] = []
    if (n.kind === "sink") for (const p of m.def.ports) if (p.kind === "chest-out") at.push({ pos: p.pos, mall: n.role === "mall" ? p.item : undefined })
    if (stock) for (const e of m.def.entities) if (e.buffer === true) at.push({ pos: e })
    for (const { pos, mall } of at) {
      // M7d.5: output chests may be passive providers.
      const chest = findEntities(surface, { type: ["container", "logistic-container"], force: faction.force, position: { x: m.origin.x + pos.x, y: m.origin.y + pos.y }, limit: 1 })[0]
      if (chest !== undefined) out.push({ entity: chest, temp: isTempRole(n.role), stock, mall, share: at.filter((o) => o.mall === mall).length })
    }
  }
  return out
}

/** P88: whether a built module makes `item` and runs, or stands full: not one that lacks something. */
export function makesNow(factionName: string, item: string): boolean {
  const f = getFactory(factionName)
  return f !== undefined && nodesOf(f.graph).some((n) => n.item === item && n.lifecycle === "built" && !isTempRole(n.role) && (n.status === "ok" || n.status === "backed-up"))
}

/** P87: counts what is placed of each building, by crew and robots (`control.ts`, on every built entity). */
export function notePlacedEntity(e: LuaEntity | undefined): void {
  if (e === undefined || !e.valid || e.force.name === "player") return
  const item = prototypes.entity[e.name]?.items_to_place_this?.[0]?.name
  if (item === undefined) return
  for (const name of Object.keys(storage.factions ?? {}).sort()) {
    if (storage.factions[name].force !== e.force.name) continue
    const f = getFactory(name)
    if (f !== undefined) notePlaced((f.placed ??= {}), item, game.tick)
  }
}

/** P87: the parts in-place upgrades wait for: item → how many. */
export function upgradeParts(factionName: string): Record<string, number> {
  const f = getFactory(factionName)
  return f !== undefined ? UP.partsAsked(f, game.tick, getConfig().stallTicks) : {}
}

/** P112: follows what the open jobs ask for (`demand`), which sizes the mall's chests. */
export function noteDemand(factionName: string, demand: Record<string, number>): void {
  const f = getFactory(factionName)
  if (f !== undefined) notePeaks((f.itemPeaks ??= {}), demand)
}

/** P112, P135: limits a built mall chest for `item`, one of `chests` that hold it (`mall-spare-ore`). */
export function limitMallChest(factionName: string, chest: LuaEntity, item: string, chests = 1): void {
  setBufferSlots(chest, mallSlots(item, getFactory(factionName)?.itemPeaks?.[item] ?? 0, getConfig().mallSpareOre, prototypes.item[item]?.stack_size ?? 1, prototypeFacts, chests))
}

/**
 * B36: makes sure every built module's buffer chest (D42/D51) is a registered buffer. Modules stamped as ghosts by the
 * planner runtime were never registered before B36 (only growth and conflict ghosts were), so their chests had no slot
 * limit and were no supply points. Cheap: one lookup per buffered module, a search only for unregistered ones.
 */
export function repairBuffers(factionName: string): void {
  const f = getFactory(factionName)
  if (f === undefined) return
  const faction = storage.factions[factionName]
  const surface = game.surfaces[faction.surface]
  const cfg = getConfig()
  for (const n of nodesOf(f.graph)) {
    if (n.lifecycle !== "built") continue
    const m = findModule(f.layout, n.id)
    if (m === undefined) continue
    // P143: a module's circuit wires, also those of a pump or tank rebuilt since.
    if (m.def.entities.some((e) => e.wire !== undefined)) wireModule(surface, faction.force, m.def, m.origin)
    // D51 (user, 2026-11-26): a production module's buffer holds a few minutes of its output. Stock rows (robots,
    // roboports) are stockpiles: they keep the full slots, the roboport row one stack in each chest (P118).
    let slots = cfg.moduleBufferSlots
    const item = n.item
    if (string.sub(n.role, 1, 6) === "stock:") slots = stockChestSlots(string.sub(n.role, 7), slots)
    else if (item !== undefined) {
      const stack = prototypes.item[item]?.stack_size ?? 0
      const planned = rateIn(n.planned.outputs, item)
      slots = bufferSlotsFor(planned > 0 ? planned : rateIn(n.capacity.outputs, item), stack, cfg.moduleBufferMinutes, cfg.moduleBufferSlots)
      if ((n.crew ?? 0) > 0) slots = math.max(slots, stockChestSlots(item, cfg.moduleBufferSlots))
    }
    for (const e of m.def.entities) {
      if (!e.buffer) continue
      const pos = { x: m.origin.x + e.x, y: m.origin.y + e.y }
      const known = bufferAt(surface.name, pos)
      // P136: a row planned to keep the crew's stock is sized for what it takes (D98).
      const production = !servesMall(n.role) && (n.crew ?? 0) <= 0
      if (known !== undefined) {
        setBufferSlots(known, slots)
        setBufferProduction(known, production)
        continue
      }
      const chest = findEntities(surface, { type: ["container", "logistic-container"], force: faction.force, position: pos, limit: 1 })[0]
      if (chest !== undefined) {
        registerBuffer(surface, faction.force, chest)
        setBufferSlots(chest, slots)
        setBufferProduction(chest, production)
      }
    }
  }
}

/** Perf: entity prototype types by name (prototype data, fixed for a session: a non-persistent memo; "" for none). */
const entityTypes: Record<string, string> = registerCache("factory-report.entityTypes", {})

function entityType(name: string): string {
  let t = entityTypes[name]
  if (t === undefined) {
    t = prototypes.entity[name]?.type ?? ""
    entityTypes[name] = t
  }
  return t
}

/** The furnaces of factory modules, built or being built: the crew's last resort for what they make (B579, `bootstrap.ts`). */
export function moduleFurnaces(factionName: string): LuaEntity[] {
  const out: LuaEntity[] = []
  const f = getFactory(factionName)
  if (f === undefined) return out
  const faction = storage.factions[factionName]
  const surface = game.surfaces[faction.surface]
  for (const n of nodesOf(f.graph)) {
    // B134: a module inside a plan still being built can already run (the blue line's steel smelter). Its output must
    // be a supply point, or the same plan's pumpjack craft waits for steel that the smelter has made.
    if (n.lifecycle !== "built" && n.lifecycle !== "building") continue
    const m = findModule(f.layout, n.id)
    if (m === undefined) continue
    let any = false
    for (const e of m.def.entities) if (entityType(e.name) === "furnace") any = true
    if (!any) continue
    const area = { left_top: { x: m.rect.x, y: m.rect.y }, right_bottom: { x: m.rect.x + m.rect.w, y: m.rect.y + m.rect.h } }
    for (const e of findEntities(surface, { type: "furnace", force: faction.force, area })) {
      out.push(e)
    }
  }
  return out
}

/**
 * M7c.8: the assemblers of built factory modules (the crew may take a product the economy has no other source for from
 * their output slots; `bootstrap.ts` registers them).
 */
/**
 * B185 (user, 2026-11-11: "this is an automation game"): whether the crew waits for a built stock row to make `short` more of `item` instead of hand-crafting them.
 * Solar and robot stock rows are always waited for (B185, user: solar buildings are made by machines). M7d.6: a
 * generated-mall row (`generatedStock`) only while it is not starved and makes them sooner than a hand-craft
 * (`stock-wait.ts`): every building has one now, and at a few items a game-minute it would hold the crew up.
 */
export function stockRowWaits(factionName: string, item: string, short: number): boolean {
  const f = getFactory(factionName)
  if (f === undefined) return false
  let row: LogicalNode | undefined
  for (const n of nodesOf(f.graph)) if ((n.role === `stock:${item}` || (n.item === item && (n.crew ?? 0) > 0)) && n.lifecycle === "built") row = n
  if (row === undefined) return false
  // M7d.6: every building has a generated row now, at a few items a game-minute: the crew waits for one only while it
  // makes the shortfall sooner than a hand-craft (`stock-wait.ts`). Solar and robot rows are always waited for (B185).
  // A sink's planned output is its utilization (`factory.ts`), so the row makes capacity × utilization a second.
  if (row.generatedStock === true) {
    const planned = row.planned.outputs[0]?.perSecond ?? 0
    const rate = row.kind === "sink" ? rateIn(row.capacity.outputs, item) * math.min(1, planned) : planned
    if (!SW.waitForStockRow(SW.handCraftSeconds(prototypeFacts, item, short), short, rate, row.status)) return false
  }
  // B216 (m7-b215 seed 44444, min 288-434): the medium-pole row made nothing for 2.4 game-hours, its steel smelter out
  // of fuel; the coal growth that fuels it and a production goal both waited for medium poles, which the crew waited
  // for from the row. A row that made none of its item while a node of its chain has been starved, unfuelled or
  // unpowered for `stallTicks` holds the crew no longer: the shortfall is hand-crafted.
  for (const o of row.measured?.outputs ?? []) if (o.item === item && o.perSecond > 0) return true
  const stall = getConfig().stallTicks
  // m7-b222 seed 44444: the roboport row had no advanced circuits (its route from a shared provider was never built), so
  // it made nothing for hours while every node of its own chain read ok or backed-up, and a roboport goal waited on it.
  // A row that has made none of its item for `stallTicks` since it was built holds the crew no longer either.
  const since = row.madeTick ?? row.builtTick
  if (since !== undefined && game.tick - since >= stall) return false
  const suffix = `>${row.role}`
  for (const n of nodesOf(f.graph)) {
    if (n.lifecycle !== "built" || (n.role !== row.role && string.sub(n.role, -suffix.length) !== suffix)) continue
    if ((n.status === "starved" || n.status === "unfuelled" || n.status === "unpowered") && game.tick - (n.statusTick ?? game.tick) >= stall) return false
  }
  return true
}

export function moduleAssemblers(factionName: string): LuaEntity[] {
  const out: LuaEntity[] = []
  const f = getFactory(factionName)
  if (f === undefined) return out
  const faction = storage.factions[factionName]
  const surface = game.surfaces[faction.surface]
  for (const n of nodesOf(f.graph)) {
    // B134: same as moduleFurnaces: a building module's output can already be the only source of a needed item.
    if (n.lifecycle !== "built" && n.lifecycle !== "building") continue
    const m = findModule(f.layout, n.id)
    if (m === undefined) continue
    let any = false
    for (const e of m.def.entities) if (entityType(e.name) === "assembling-machine") any = true
    if (!any) continue
    const area = { left_top: { x: m.rect.x, y: m.rect.y }, right_bottom: { x: m.rect.x + m.rect.w, y: m.rect.y + m.rect.h } }
    for (const e of findEntities(surface, { type: "assembling-machine", force: faction.force, area })) out.push(e)
  }
  return out
}

// ---------------------------------------------------------------------------------------------------------
// Reports

export function factoryReport(name: string) {
  const f = getFactory(name)
  if (f === undefined) return undefined
  const nodes: Record<string, number> = {}
  for (const n of nodesOf(f.graph)) nodes[n.lifecycle] = (nodes[n.lifecycle] ?? 0) + 1
  return {
    stage: f.stage,
    goals: f.goals.map((g) => ({ id: g.id, kind: g.kind, status: g.deferred ? "deferred" : g.status, modules: g.nodes.length, flows: g.edges.length, attempts: g.attempts, placed: g.placed, rounds: g.rounds, created: g.createdTick, planned: g.plannedTick, built: g.builtTick, reason: g.reason })),
    nodes,
    edges: f.graph.edgeOrder.length,
    design: f.design,
    research: f.research,
    waiting: f.waiting,
    verify: f.verify,
    reconciler: reconcilerReport(f),
    logistics: { undergrounds: f.needUndergrounds, splitters: f.needSplitters, compares: f.compares },
    science: f.science,
    // B65: providers whose consumers asked for more than their plan delivers (fictional capacity). The number the
    // over-subscription bug hid for 270 game-min; a non-zero list is the first thing to read in a slow seed.
    supply: supplyReport(f),
    idle: f.idle,
    growFails: CS.values(f.constraints, "growFails"),
    // The hub network's construction robots when last topped up (`strategy/robots.ts`; P49 asks for about 50).
    robots: f.networkRobots,
  }
}

/** B65: the worst over-subscribed providers (top 5), with the gap in the item's unit per second. */
function supplyReport(f: FactoryState) {
  const gaps = supplyGaps(f.graph)
  if (gaps.length === 0) return undefined
  gaps.sort((a, b) => (b.committed - b.planned) - (a.committed - a.planned))
  const top: Record<string, { planned: number; committed: number }> = {}
  for (const g of gaps.slice(0, 5)) top[g.role] = { planned: g.planned, committed: g.committed }
  return { count: gaps.length, worst: top }
}

/** M5b telemetry: statuses, root causes of nodes that are not ok, remedies so far, probes. */
function reconcilerReport(f: FactoryState) {
  const st = f.reconciler
  if (st === undefined) return undefined
  const causes: string[] = []
  for (const id of f.graph.nodeOrder) {
    const n = f.graph.nodes[id]
    if (n.cause !== undefined) causes.push(`${n.id} ${n.role} ${n.status}: ${n.cause.kind}${n.cause.id !== undefined ? ` ${n.cause.id}` : ""} ${n.cause.what} (${n.cause.why})`)
  }
  const remedies: Record<string, number> = {}
  for (const [, r] of pairs(st.remedies)) remedies[r.kind] = (remedies[r.kind] ?? 0) + r.count
  return { evaluations: st.evaluations, statuses: statusCounts(f.graph), changes: st.changes, causes, remedies, log: st.log, probes: f.meter?.probes ?? 0 }
}

/** Both graph layers for tools/render and the soak report (D29): the physical layer of the faction's layout plus the logical graph. */
export function factoryGraph(name: string): FactoryGraph | undefined {
  const f = getFactory(name)
  if (f === undefined) return undefined
  const faction = storage.factions[name]
  const force = game.forces[faction.force]
  const researched = force !== undefined ? researchedTechs(force) : {}
  const policy = policyFor()
  const g = buildGraph(f.layout, policy, { tiers: tiers(), researched })
  g.faction = name
  g.tick = game.tick
  const out = g as FactoryGraph & { nodes?: unknown; flows?: unknown; poles?: unknown }
  out.logical = { nodes: nodesOf(f.graph).map((n) => ({ ...n, recipe: n.recipe })) as never, edges: f.graph.edgeOrder.map((id) => f.graph.edges[id]) as never }
  out.poles = f.layout.poles ?? []
  return g
}

export function exportFactoryGraph(name: string, file: string, forPlayer?: number): boolean {
  const g = factoryGraph(name)
  if (g === undefined) return false
  helpers.write_file(file, helpers.table_to_json(g as never), false, forPlayer)
  return true
}
