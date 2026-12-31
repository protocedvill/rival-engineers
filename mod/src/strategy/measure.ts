import { BELT_PIECES, PIPE_PIECES } from "../world/line-pieces"
import { LuaEntity, LuaForce, LuaSurface } from "factorio:runtime"
import { takenFrom } from "../modules/buffers"
import { laneCapacity } from "../modules/generators"
import { prototypeFacts } from "../modules/prototype-facts"
import { Rate } from "../modules/types"
import { findModule, findPort, LayoutState, portOutside, portTile } from "../planner/layout"
import { LogicalEdge, LogicalGraph, LogicalNode, outputShare, portShare, rateIn, setMineGain, StateShares } from "../planner/logical"
import * as PP from "./probe-pick"
import * as FD from "./fluid-draw"
import { wellRate } from "./oil"
export { expireReadings, probeableCount, probeMaxAgeFor } from "./probe-pick"
import { findEntities } from "../work"

// Measurement (SPEC §5.8, D26): measured rates and machine states per Factory Graph node, measured flow per belt edge.
// Per-faction flow statistics are too coarse, so everything is sampled per module:
//
// - **Nodes**, every `measure-interval-ticks`: each machine of a built node (crafting machines, mining drills, labs,
//   boilers, steam engines; never chests, so D42 buffer chests are never demand) is put in one state class by its
//   `status` (working, starved, blocked, unpowered, unfuelled, idle); crafting machines add their `products_finished`
//   deltas (times the recipe's products and ingredients: counted rates); a starved machine's input inventory says
//   which ingredient is missing. Drills and labs have no counter: their rates are estimated from the working share
//   and full-speed rates. Steam engines add the power they generated. Cumulative counters are snapshotted into a
//   ring; a node's `measured` is the difference across the ring (a sliding window of `measure-window-samples`).
// - **Edges**, up to `measure-probe-slots` probes at a time per faction (B351), each for `measure-probe-ticks`: the belt tile at the consumer's port is
//   sampled often enough to see every item cross it (items on belts keep a `unique_id`), so arrivals per second is
//   the flow the consumer actually gets. The probe also records how often the tiles at both ports were full (items
//   piling up). The reconciler's requests and the edge measured longest ago take turns; readings older than the
//   reconciler's freshness limit are dropped (B351, `probe-pick.ts`).
// - **Fluid edges** (M7c.8, a pipe port at the consumer): fluids have no ids and the API has no flow counter, so the
//   probe samples how full the pipes at both ports are (`fullFrom`/`fullTo`: the share of samples at least
//   `PIPE_FULL_SHARE` full) and the edge's rate is what the consumer used of the fluid in its measurement window (its
//   crafts' ingredient counts), split over its edges of that fluid by planned rate. Before, a fluid edge was measured
//   as "no belt at the port": 0/s, and the reconciler asked for repairs of working pipelines.
//
// Everything lives in `storage` (entity references included) and runs at fixed ticks: deterministic (§5.6).

export type StateClass = keyof StateShares

export interface Counters {
  tick: number
  samples: number
  working: number
  starved: number
  blocked: number
  unpowered: number
  unfuelled: number
  idle: number
  /** Items made / used by counted crafts. */
  made: Record<string, number>
  used: Record<string, number>
  /** B642: of the unpowered samples, those on a grid that gives too little (absent in counters from older saves). */
  lowPower?: number
  /** Starved machine-samples per missing item (split when several are missing). */
  missing: Record<string, number>
  /** Steam engines: generated W summed over samples. */
  energy: number
  /** Inserters: samples, and samples without power / fuel. */
  insSamples: number
  insUnpowered: number
  insUnfuelled: number
  /** D51: items the module's buffer chests gained, summed over samples (absent in counters from older saves). */
  bufferIn?: number
  /** B337: items taken out of the module's buffer chests (the crew's withdrawals), summed over samples. */
  bufferOut?: number
}

type MachineKind = "crafter" | "drill" | "lab" | "boiler" | "generator"

interface Machine {
  entity: LuaEntity
  kind: MachineKind
  recipe?: string
  finished: number
}

export interface NodeMeter {
  machines: Machine[]
  /** The module's inserters (power and fuel only). */
  inserters: LuaEntity[]
  /** D51: the module's buffer chests, and the items they held at the last sample. */
  buffers?: LuaEntity[]
  bufferLast?: number
  /** B337: the start of the current depot-draw window, `cum.bufferOut` then, and the last full window's draw (items/s). */
  drawAt?: number
  drawOut?: number
  draw?: number
  /** B337: the crew's cumulative withdrawals from the buffer chests at the last sample. */
  takenLast?: number
  /** The node's builtTick when the machines were found (a grown node is searched again). */
  builtTick: number
  /** B48: machines the module's layout plans; while fewer are found, they are searched again every sample. */
  planned?: number
  /** B333: its machines were found with the planned-position filter (meters saved before it are found again once). */
  ownOnly?: boolean
  /** Lab packs (the module's belt-in items). */
  packs: string[]
  cum: Counters
  ring: Counters[]
}

export interface EdgeProbe {
  edge: string
  to: LuaEntity
  from?: LuaEntity
  every: number
  next: number
  first?: number
  last: number
  end: number
  initial: Record<number, boolean>
  seen: Record<number, boolean>
  arrivals: number
  samples: number
  fullFrom: number
  fullTo: number
  /** Nominal items/s of the consumer's port belt (both lanes). */
  capacity: number
  /** M7c.8: a fluid edge (pipe ports): `to`/`from` are fluid entities at the port tiles, sampled for fill. */
  fluid?: string
  /** M7c.8: each port tile's lanes at the last sample (item ids), to tell a stopped full lane from a moving one. */
  laneTo?: string[]
  laneFrom?: string[]
  /** B351: finished or dropped (removed from `active` after this tick's samples). */
  done?: boolean
}

export interface MeterState {
  nodes: Record<string, NodeMeter>
  lastSample: number
  /** Before B351: the one running probe (moved into `active` on the next start). */
  probe?: EdgeProbe
  /** B351: the running probes (up to `measure-probe-slots`). */
  active?: EdgeProbe[]
  /** Edges the reconciler wants measured (they take turns with the stalest edge, B351). */
  queue: string[]
  /** Before B351: round-robin position over belt edges (unused). */
  cursor: number
  /** B351: whether the queue has the next turn. */
  queueTurn?: boolean
  /** Probes finished so far (telemetry). */
  probes: number
}

export function newMeter(): MeterState {
  return { nodes: {}, lastSample: -math.huge, queue: [], cursor: 0, probes: 0 }
}

/**
 * B337 (agent guess): the window of a module's depot-draw rate. The crew takes a build's materials in bursts (45
 * circuits for a roboport); a one-minute window read a burst as a rate.
 */
const DEPOT_DRAW_TICKS = 10 * 3600

export const MACHINE_TYPES = ["assembling-machine", "furnace", "mining-drill", "lab", "boiler", "generator"]
/** Items per belt tile on both lanes when full (4 per lane). */
const TILE_ITEMS = 8
/** A port tile holding at least this many items counts as full (one gap allowed). */
const FULL_TILE_ITEMS = 7
/** Items one lane of a belt tile holds (game data: 4 per lane on a straight belt). */
const LANE_ITEMS = 4
/** Probe samples are this fraction of the time an item takes to cross the tile apart, so none is missed. */
const PROBE_SAMPLE_FRACTION = 0.75
const FLUID_TYPES = [...PIPE_PIECES, "storage-tank", "offshore-pump"]
/** M7c.8: a pipe at least this full counts as full in a fluid probe. */
const PIPE_FULL_SHARE = 0.9
/** M7c.8: fluid probe sample spacing (ticks): fill changes slowly, nothing has to be seen crossing. */
const PIPE_PROBE_EVERY = 30
/** Throughput of one pipeline within the extent (engine-capabilities test "M7b finding": ~1000-1170/s). */
const PIPE_CAPACITY = 1000

// --------------------------------------------------------------------------------------------------------------
// Status classes

let classes: Record<number, StateClass> | undefined

const CLASS_OF: Record<string, StateClass> = {
  working: "working",
  normal: "working",
  low_input_fluid: "working",
  no_ingredients: "starved",
  item_ingredient_shortage: "starved",
  fluid_ingredient_shortage: "starved",
  missing_science_packs: "starved",
  no_input_fluid: "starved",
  missing_required_fluid: "starved",
  waiting_for_source_items: "starved",
  waiting_for_more_items: "starved",
  no_minable_resources: "starved",
  full_output: "blocked",
  not_enough_space_in_output: "blocked",
  full_burnt_result_output: "blocked",
  waiting_for_space_in_destination: "blocked",
  no_power: "unpowered",
  low_power: "unpowered",
  not_plugged_in_electric_network: "unpowered",
  recharging_after_power_outage: "unpowered",
  no_fuel: "unfuelled",
}

/** The state class of an entity status (anything not listed is idle: no recipe, no research, disabled, ...). */
export function statusClass(status: number | undefined): StateClass {
  if (status === undefined) return "idle"
  if (classes === undefined) {
    classes = {}
    for (const [name, value] of pairs(defines.entity_status)) {
      const c = CLASS_OF[name as string]
      if (c !== undefined) classes[value as unknown as number] = c
    }
  }
  return classes[status] ?? "idle"
}

function statusName(status: number): string {
  for (const [name, value] of pairs(defines.entity_status)) if ((value as unknown as number) === status) return name as string
  return "?"
}

// --------------------------------------------------------------------------------------------------------------
// Nodes

function newCounters(tick: number): Counters {
  return { tick, samples: 0, working: 0, starved: 0, blocked: 0, unpowered: 0, unfuelled: 0, idle: 0, made: {}, used: {}, missing: {}, energy: 0, insSamples: 0, insUnpowered: 0, insUnfuelled: 0, bufferIn: 0 }
}

function copyCounters(c: Counters): Counters {
  return { ...c, made: { ...c.made }, used: { ...c.used }, missing: { ...c.missing } }
}

function kindOf(type: string): MachineKind | undefined {
  if (type === "assembling-machine" || type === "furnace") return "crafter"
  if (type === "mining-drill") return "drill"
  if (type === "lab") return "lab"
  if (type === "boiler") return "boiler"
  if (type === "generator") return "generator"
  return undefined
}

/** B48: how many machines (measured entity types) the module's layout entities hold. */
function plannedMachines(layout: LayoutState, n: LogicalNode): number {
  const m = findModule(layout, n.id)
  if (m === undefined) return 0
  let count = 0
  for (const e of m.def.entities) {
    const type = prototypes.entity[e.name]?.type
    if (type !== undefined && kindOf(type) !== undefined) count++
  }
  return count
}

function findMachines(surface: LuaSurface, force: string, layout: LayoutState, n: LogicalNode): { machines: Machine[]; packs: string[]; inserters: LuaEntity[]; buffers: LuaEntity[] } {
  const m = findModule(layout, n.id)
  if (m === undefined) return { machines: [], packs: [], inserters: [], buffers: [] }
  const area = { left_top: { x: m.rect.x, y: m.rect.y }, right_bottom: { x: m.rect.x + m.rect.w, y: m.rect.y + m.rect.h } }
  // B333 (b330 seed 3333, n151): only entities standing where the module's layout puts one are its own. Four leftover
  // bootstrap burner drills inside a coal mine's footprint, "waiting for space", made the mine read 81% blocked while
  // its two electric drills ran and its belt left half empty. Codex review: no fallback to the whole footprint (a
  // stray machine would hide an empty built module from the B328 check), and `%.1f`, not `%g`, which merges 100000 and
  // 100000.5 (positions are whole or half tiles).
  const planned: Record<string, boolean> = {}
  for (const e of m.def.entities) planned[string.format("%.1f,%.1f", m.origin.x + e.x, m.origin.y + e.y)] = true
  const own = (es: LuaEntity[]): LuaEntity[] => es.filter((e) => planned[string.format("%.1f,%.1f", e.position.x, e.position.y)] === true)
  const machines: Machine[] = []
  for (const e of own(findEntities(surface, { area, force, type: MACHINE_TYPES }))) {
    const kind = kindOf(e.type)
    if (kind === undefined) continue
    let recipe: string | undefined
    if (kind === "crafter") recipe = e.type === "assembling-machine" ? e.get_recipe()[0]?.name : n.recipe
    machines.push({ entity: e, kind, recipe, finished: kind === "crafter" ? e.products_finished : 0 })
  }
  const packs: string[] = []
  for (const p of m.def.ports) if (p.kind === "belt-in" && p.item !== undefined) packs.push(p.item)
  const inserters = own(findEntities(surface, { area, force, type: "inserter" }))
  const buffers: LuaEntity[] = []
  for (const e of m.def.entities) {
    if (e.buffer !== true) continue
    const chest = findEntities(surface, { type: ["container", "logistic-container"], force, position: { x: m.origin.x + e.x, y: m.origin.y + e.y }, limit: 1 })[0]
    if (chest !== undefined) buffers.push(chest)
  }
  return { machines, packs, inserters, buffers }
}

/** D51: items held by a module's buffer chests. */
function bufferItems(chests: LuaEntity[]): number {
  let n = 0
  for (const c of chests) if (c.valid) n += c.get_inventory(defines.inventory.chest)?.get_item_count() ?? 0
  return n
}

function add(t: Record<string, number>, k: string, v: number): void {
  t[k] = (t[k] ?? 0) + v
}

/** Which ingredients a starved crafting machine lacks. */
function crafterLacking(e: LuaEntity, recipe: string | undefined): string[] {
  const r = recipe !== undefined ? prototypeFacts.recipe(recipe) : undefined
  const inv = e.get_inventory(defines.inventory.crafter_input)
  const lacking: string[] = []
  if (r === undefined || inv === undefined) return lacking
  // M7c.8: a fluid ingredient is in the machine's fluid boxes (`get_item_count` throws on a fluid name: seed 11 crashed
  // on the first refinery chain's petroleum gas).
  for (const ing of r.ingredients) {
    const have = ing.fluid === true ? e.get_fluid_count(ing.name) : inv.get_item_count(ing.name)
    if (have < ing.amount) lacking.push(ing.name)
  }
  return lacking
}

/** Products of a module's crafters' recipes: items the module makes for itself (B353). */
function madeInside(machines: Machine[]): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const mc of machines) {
    if (mc.kind !== "crafter" || mc.recipe === undefined) continue
    const r = prototypeFacts.recipe(mc.recipe)
    if (r !== undefined) for (const p of r.products) out[p.name] = true
  }
  return out
}

/** Whether a crafter's recipe makes `item` (machines of a multi-recipe module that make its product). */
function makes(mc: Machine, item: string | undefined): boolean {
  if (item === undefined || mc.kind !== "crafter" || mc.recipe === undefined) return false
  const r = prototypeFacts.recipe(mc.recipe)
  return r !== undefined && r.products.some((p) => p.name === item)
}

/**
 * `intermediate`: a crafter of a module whose product other machines make (B244). Its full output says nothing about
 * the module (its parts wait for the product machines), so that sample is left out; starved, unpowered or unfuelled
 * it counts like any machine (Codex review: an unpowered frame assembler must still show). Made/used always count.
 */
function sampleMachine(c: Counters, mc: Machine, packs: string[], intermediate = false, inside: Record<string, boolean> = {}): boolean {
  const e = mc.entity
  if (!e.valid) return false
  const status = e.status as unknown as number | undefined
  const cls = statusClass(status)
  // B353 (b350r seed 3333): an oil complex's crackers starve on heavy and light oil whenever its refinery is blocked; two
  // of three machines read starved, the module "lacks heavy-oil, which no graph node produces", and the trace stopped
  // there instead of following the refinery's full petroleum output downstream. A crafter starved only of items its own
  // module makes waits on the module's other machines: that sample counts as idle (neutral: the others' states decide,
  // and a module jammed inside still has samples); lacking anything from outside, it counts as starved, with only the
  // outside items as missing.
  let missing: string[] = []
  let state = cls
  if (cls === "starved" && mc.kind === "crafter") {
    const recipeNow = e.type === "furnace" ? (e.get_recipe()[0]?.name ?? mc.recipe) : mc.recipe
    const lacking = crafterLacking(e, recipeNow)
    missing = lacking.filter((i) => inside[i] !== true)
    if (lacking.length > 0 && missing.length === 0) state = "idle"
  }
  if (!(intermediate && cls === "blocked")) {
    c[state]++
    c.samples++
    if (status === (defines.entity_status.low_power as unknown as number)) c.lowPower = (c.lowPower ?? 0) + 1
  }
  if (mc.kind === "crafter") {
    const pf = e.products_finished
    const d = pf - mc.finished
    mc.finished = pf
    // A furnace's recipe is whatever it smelts now (the node's recipe when idle).
    const recipe = e.type === "furnace" ? (e.get_recipe()[0]?.name ?? mc.recipe) : mc.recipe
    if (d > 0 && recipe !== undefined) {
      const r = prototypeFacts.recipe(recipe)
      if (r !== undefined) {
        for (const p of r.products) add(c.made, p.name, d * p.amount)
        for (const i of r.ingredients) add(c.used, i.name, d * i.amount)
      }
    }
    if (state === "starved") for (const item of missing) add(c.missing, item, 1 / missing.length)
  } else if (mc.kind === "lab") {
    if (cls === "starved") {
      const inv = e.get_inventory(defines.inventory.lab_input)
      const lacking = packs.filter((p) => (inv?.get_item_count(p) ?? 0) === 0)
      for (const item of lacking) add(c.missing, item, 1 / lacking.length)
    }
  } else if (mc.kind === "drill") {
    if (status === (defines.entity_status.no_minable_resources as unknown as number)) add(c.missing, "depleted", 1)
  } else if (mc.kind === "boiler") {
    if (status === (defines.entity_status.no_input_fluid as unknown as number)) add(c.missing, "water", 1)
  } else if (mc.kind === "generator") {
    c.energy += e.energy_generated_last_tick * 60
  }
  return true
}

function scaled(rates: Rate[], factor: number, only?: Rate[]): Rate[] {
  const out: Rate[] = []
  for (const r of rates) {
    if (r.item === "electricity") continue
    if (only !== undefined && only.length > 0 && rateIn(only, r.item) <= 0) continue
    out.push({ item: r.item, perSecond: r.perSecond * factor })
  }
  return out
}

/** The node's `measured` from the window [ring[0], cum]. */
function evaluate(n: LogicalNode, meter: NodeMeter): void {
  const old = meter.ring[0]
  const cur = meter.cum
  const window = cur.tick - old.tick
  const samples = cur.samples - old.samples
  if (window <= 0 || samples <= 0) return
  const states: StateShares = {
    working: (cur.working - old.working) / samples,
    starved: (cur.starved - old.starved) / samples,
    blocked: (cur.blocked - old.blocked) / samples,
    unpowered: (cur.unpowered - old.unpowered) / samples,
    unfuelled: (cur.unfuelled - old.unfuelled) / samples,
    idle: (cur.idle - old.idle) / samples,
  }
  const missing: Record<string, number> = {}
  for (const [k, v] of pairs(cur.missing)) {
    const d = (v as number) - (old.missing[k as string] ?? 0)
    if (d > 0) missing[k as string] = d / samples
  }
  const perSec = (a: Record<string, number>, b: Record<string, number>, item: string): number => (((a[item] ?? 0) - (b[item] ?? 0)) * 60) / window
  let crafters = false
  for (const mc of meter.machines) if (mc.kind === "crafter") crafters = true
  let outputs: Rate[] = []
  let inputs: Rate[] = []
  let estimated = false
  let load: number | undefined
  if (n.kind === "power") {
    const gens = meter.machines.filter((m) => m.kind === "generator").length
    // Energy was summed per generator sample; samples per generator = samples / machines.
    const perSample = meter.machines.length > 0 ? samples / meter.machines.length : 0
    const w = perSample > 0 ? (cur.energy - old.energy) / perSample : 0
    outputs = [{ item: "electricity", perSecond: w }]
    // B52: against what is built (the capacity follows growth; powerW was the first unit's).
    const cap = rateIn(n.capacity.outputs, "electricity")
    const built = cap > 0 ? cap : n.powerW
    load = built > 0 && gens > 0 ? w / built : 0
  } else if (crafters) {
    const items: string[] = []
    for (const r of [...n.capacity.outputs, ...n.planned.outputs]) if (items.indexOf(r.item) < 0) items.push(r.item)
    for (const item of items) outputs.push({ item, perSecond: perSec(cur.made, old.made, item) })
    for (const r of n.planned.inputs.length > 0 ? n.planned.inputs : n.capacity.inputs) {
      if (r.item === "electricity" || inputs.some((x) => x.item === r.item)) continue
      inputs.push({ item: r.item, perSecond: perSec(cur.used, old.used, r.item) })
    }
  } else {
    // Drills and labs: the working share of full speed.
    estimated = true
    outputs = scaled(n.capacity.outputs, outputShare(n, states.working))
    inputs = scaled(n.capacity.inputs, states.working, n.planned.inputs)
  }
  const ins = cur.insSamples - old.insSamples
  const inserters = ins > 0 ? { unpowered: (cur.insUnpowered - old.insUnpowered) / ins, unfuelled: (cur.insUnfuelled - old.insUnfuelled) / ins } : undefined
  const bufferIn = (((cur.bufferIn ?? 0) - (old.bufferIn ?? 0)) * 60) / window
  n.measured = { tick: cur.tick, window, inputs, outputs, machines: meter.machines.length, states, lowPower: ((cur.lowPower ?? 0) - (old.lowPower ?? 0)) / samples, missing, estimated, load, inserters, bufferIn: bufferIn > 0 ? bufferIn : undefined, depotDraw: (meter.draw ?? 0) > 0 ? meter.draw : undefined }
  if (n.item !== undefined && outputs.some((o) => o.item === n.item && o.perSecond > 0)) n.madeTick = cur.tick
}

/**
 * One measurement sample of every built node of a graph (see the file comment). `windowSamples` snapshots make the
 * sliding window.
 */
export function sampleNodes(meter: MeterState, graph: LogicalGraph, layout: LayoutState, surface: LuaSurface, force: string, tick: number, windowSamples: number): void {
  for (const id of graph.nodeOrder) {
    const n = graph.nodes[id]
    if (n.lifecycle !== "built") {
      delete meter.nodes[id]
      continue
    }
    const built = n.builtTick ?? n.createdTick
    let nm = meter.nodes[id]
    if (nm === undefined || nm.builtTick !== built) {
      const found = findMachines(surface, force, layout, n)
      nm = { machines: found.machines, inserters: found.inserters, buffers: found.buffers, bufferLast: bufferItems(found.buffers), packs: found.packs, builtTick: built, planned: plannedMachines(layout, n), ownOnly: true, cum: newCounters(tick), ring: [] }
      meter.nodes[id] = nm
      // B328 follow-up: a node that just became built with none of its planned machines standing is a leak (a plan's
      // modules marked built but never stamped read only as "not measured", and blue stayed 0 for 270 game-hours).
      if (found.machines.length === 0 && (nm.planned ?? 0) > 0) log(`[rival-engineers] EMPTY BUILT MODULE: ${n.id} (${n.role}) is built but none of its ${nm.planned} planned machines stand (a leak to fix upstream)`)
    } else if (nm.machines.length < (nm.planned = plannedMachines(layout, n)) || nm.ownOnly !== true) {
      // B48: machines built into a built module later (a shared mine's completion keeps its builtTick) are measured
      // once they stand; the counters go on (seed 3333: 5 of n28's 17 drills were measured, it read as depleted).
      // B333 (Codex review): a meter from before B333 may hold machines of other modules: found again once.
      const found = findMachines(surface, force, layout, n)
      const stale = nm.ownOnly !== true
      nm.ownOnly = true
      if (found.machines.length > nm.machines.length || stale) {
        nm.machines = found.machines
        nm.inserters = found.inserters
        nm.buffers = found.buffers
        nm.bufferLast = bufferItems(found.buffers)
        nm.takenLast = undefined
      }
    }
    let lost = false
    // B244 (old bench seed 3333, min 480): an engine cell's gear and pipe assemblers stood at full output while its
    // engine assemblers lacked steel; the cell read as backed up, and the reconciler rerouted its merged output belt
    // again and again instead of tracing the steel. An intermediate crafter's full output is not the module's.
    let finals = false
    for (const mc of nm.machines) if (makes(mc, n.item)) finals = true
    const inside = madeInside(nm.machines)
    for (const mc of nm.machines) if (!sampleMachine(nm.cum, mc, nm.packs, finals && !makes(mc, n.item), inside)) lost = true
    for (const e of nm.inserters) {
      if (!e.valid) {
        lost = true
        continue
      }
      const cls = statusClass(e.status as unknown as number | undefined)
      nm.cum.insSamples++
      if (cls === "unpowered") nm.cum.insUnpowered++
      else if (cls === "unfuelled") nm.cum.insUnfuelled++
    }
    // D87: a meter from an older save has no buffer list: look it up once.
    if (nm.buffers === undefined) {
      nm.buffers = findMachines(surface, force, layout, n).buffers
      nm.bufferLast = bufferItems(nm.buffers)
      nm.takenLast = undefined
    }
    // D87: what the buffer chests took in since the last sample. Net of crew withdrawals in the same interval, so it can
    // read low (never high): the reconciler then falls back to its usual checks.
    if (nm.buffers.length > 0) {
      let valid = true
      for (const b of nm.buffers) if (!b.valid) valid = false
      if (valid) {
        const held = bufferItems(nm.buffers)
        nm.cum.bufferIn = (nm.cum.bufferIn ?? 0) + math.max(0, held - (nm.bufferLast ?? held))
        nm.bufferLast = held
        // B337 (Codex review): the crew's withdrawals as counted where it takes them (a drop in the chest's contents
        // missed what its inserter refilled between samples).
        let taken = 0
        for (const b of nm.buffers) taken += takenFrom(b)
        nm.cum.bufferOut = (nm.cum.bufferOut ?? 0) + math.max(0, taken - (nm.takenLast ?? taken))
        nm.takenLast = taken
      } else lost = true
    }
    if (lost) {
      // A machine is gone (mined, destroyed): look again next sample, keep the counters.
      const found = findMachines(surface, force, layout, n)
      nm.machines = found.machines
      nm.inserters = found.inserters
      nm.buffers = found.buffers
      nm.bufferLast = bufferItems(found.buffers)
      nm.takenLast = undefined
    }
    nm.cum.tick = tick
    // B337: the crew's draw from the buffer chests over a long window (withdrawals come in bursts).
    if (nm.drawAt === undefined) {
      nm.drawAt = tick
      nm.drawOut = nm.cum.bufferOut ?? 0
    } else if (tick - nm.drawAt >= DEPOT_DRAW_TICKS) {
      nm.draw = (((nm.cum.bufferOut ?? 0) - (nm.drawOut ?? 0)) * 60) / (tick - nm.drawAt)
      nm.drawAt = tick
      nm.drawOut = nm.cum.bufferOut ?? 0
    }
    fluidDrillCapacity(n, nm.machines)
    mineCapacity(n, layout, nm.machines, force)
    nm.ring.push(copyCounters(nm.cum))
    while (nm.ring.length > windowSamples + 1) nm.ring.shift()
    if (nm.ring.length >= 2) evaluate(n, nm)
  }
  for (const [id] of pairs(meter.nodes)) if (graph.nodes[id as string] === undefined) delete meter.nodes[id as string]
  // B352: a pumpjack field's output is what its consumers take (a pumpjack reads working behind full pipes).
  FD.applyConsumerDraw(graph, isFluidItem)
}

/** B355: a capacity change smaller than this share is not written back (it moves a little with every pumped cycle). */
const DRILL_CAPACITY_STEP = 0.05

/**
 * B355 (b350r seed 3333, 18 h): a pumpjack field's capacity was its wells' yields when it was planned (42.15/s); 10 game-h
 * later the wells were at 25%, 30% and 93% (about 15/s: a well loses about 10 amount per pumped second, roughly 12% yield
 * an hour at 100%). The design counted 42/s and never planned more wells while every pipe from the field stood empty.
 * A node whose machines are all fluid drills takes its capacity from its wells' current amounts (a fluid product's
 * amount x amount / normal amount x mining speed / mining time, with the force's mining productivity), written back
 * when it moved by `DRILL_CAPACITY_STEP` or more.
 */
function fluidDrillCapacity(n: LogicalNode, machines: Machine[]): void {
  if (machines.length === 0 || n.capacity.outputs.length !== 1) return
  const item = n.capacity.outputs[0].item
  if (prototypes.fluid[item] === undefined) return
  let rate = 0
  for (const mc of machines) {
    if (mc.kind !== "drill") return
    const e = mc.entity
    if (!e.valid) return
    // `mining_target` is set once the drill has mined (empty on an unpowered or new pumpjack): the well under it.
    const t = e.mining_target ?? e.surface.find_entities_filtered({ position: e.position, type: "resource", limit: 1 })[0]
    if (t === undefined || !t.valid) continue
    rate += wellRate(t.name, item, t.amount, e.name, (e.force as LuaForce).name)
  }
  const old = n.capacity.outputs[0].perSecond
  if (old > 0 && math.abs(rate - old) < DRILL_CAPACITY_STEP * old) return
  n.capacity = { inputs: n.capacity.inputs, outputs: [{ item, perSecond: rate }] }
}

/** B610: an ore mine's capacity follows the force's mining productivity, up to both lanes of its belt out (one if it has drills on one side). */
function mineCapacity(n: LogicalNode, layout: LayoutState, machines: Machine[], force: string): void {
  if (machines.length === 0 || n.item === undefined || prototypes.fluid[n.item] !== undefined) return
  for (const mc of machines) if (mc.kind !== "drill") return
  const def = findModule(layout, n.id)?.canonical
  if (def === undefined) return
  // A whole-patch mine keeps the `sides` of the strip it was planned from; its lines have drills on both.
  const lanes = def.params?.sides === 1 && def.params.wholePatch !== 1 ? 1 : 2
  let belt = 0
  for (const p of def.ports) {
    if (p.kind !== "belt-out" || p.item !== n.item) continue
    const e = def.entities.find((x) => math.floor(x.x) === math.floor(p.pos.x) && math.floor(x.y) === math.floor(p.pos.y) && prototypes.entity[x.name]?.belt_speed !== undefined)
    if (e !== undefined) belt += lanes * laneCapacity(prototypeFacts, e.name)
  }
  if (belt > 0) setMineGain(n, game.forces[force]?.mining_drill_productivity_bonus ?? 0, belt)
}

function isFluidItem(this: void, item: string): boolean {
  return prototypes.fluid[item] !== undefined
}

// --------------------------------------------------------------------------------------------------------------
// Edges

function beltAt(surface: LuaSurface, x: number, y: number): LuaEntity | undefined {
  return findEntities(surface, { position: { x: x + 0.5, y: y + 0.5 }, type: BELT_PIECES, limit: 1 })[0]
}

function portBelt(surface: LuaSurface, layout: LayoutState, module: string | undefined, port: string | undefined): LuaEntity | undefined {
  if (module === undefined || port === undefined) return undefined
  const m = findModule(layout, module)
  const p = m !== undefined ? findPort(m, port) : undefined
  if (m === undefined || p === undefined) return undefined
  const t = portTile(m, p)
  return beltAt(surface, t.x, t.y)
}

function isPipePort(layout: LayoutState, module: string | undefined, port: string | undefined): boolean {
  if (module === undefined || port === undefined) return false
  const m = findModule(layout, module)
  const p = m !== undefined ? findPort(m, port) : undefined
  return p !== undefined && (p.kind === "pipe-in" || p.kind === "pipe-out")
}

/** A fluid entity (pipe, pump, tank) at a pipe port's tile or the tile outside it. */
function portPipe(surface: LuaSurface, layout: LayoutState, module: string | undefined, port: string | undefined): LuaEntity | undefined {
  if (module === undefined || port === undefined) return undefined
  const m = findModule(layout, module)
  const p = m !== undefined ? findPort(m, port) : undefined
  if (m === undefined || p === undefined) return undefined
  for (const t of [portTile(m, p), portOutside(m, p)]) {
    const e = findEntities(surface, { position: { x: t.x + 0.5, y: t.y + 0.5 }, type: FLUID_TYPES, limit: 1 })[0]
    if (e !== undefined) return e
  }
  return undefined
}

/** How full a fluid entity is with `fluid` (0..1; 0 without a fluid box). */
function pipeFill(e: LuaEntity, fluid: string): number {
  const fb = e.fluidbox
  if (fb.length < 1) return 0
  const cap = fb.get_capacity(1)
  if (cap <= 0) return 0
  return math.min(1, (e.get_fluid_contents()[fluid] ?? 0) / cap)
}

/** M7c.8: a fluid edge's rate: what its consumer used of the fluid, its planned share of the consumer's feeds. */
function fluidUsed(graph: LogicalGraph, edge: LogicalEdge): number {
  const c = graph.nodes[edge.to]
  const used = rateIn(c?.measured?.inputs ?? [], edge.item)
  if (used <= 0) return 0
  let planned = 0
  for (const id of graph.edgeOrder) {
    const o = graph.edges[id]
    if (o !== undefined && o.kind === "belt" && o.to === edge.to && o.item === edge.item) planned += o.plannedRate
  }
  return planned > 0 ? (used * edge.plannedRate) / planned : used
}

/** B351: the running probes (moves a pre-B351 single probe into the list). */
export function activeProbes(meter: MeterState): EdgeProbe[] {
  meter.active ??= []
  if (meter.probe !== undefined) {
    meter.active.push(meter.probe)
    meter.probe = undefined
  }
  return meter.active
}

/** B351: fills free probe slots (requested edges and the stalest edge take turns). */
export function startProbes(meter: MeterState, graph: LogicalGraph, layout: LayoutState, surface: LuaSurface, tick: number, length: number, slots: number): void {
  const active = activeProbes(meter)
  const busy: Record<string, boolean> = {}
  for (const p of active) busy[p.edge] = true
  // Bounded: an edge with no port belt is read at once (0/s) and starts no probe.
  for (let i = 0; i < slots * 2 && active.length < slots; i++) {
    const pick = PP.pickProbe(graph, meter.queue, busy, meter.queueTurn ?? true)
    if (pick === undefined) return
    meter.queueTurn = !pick.fromQueue
    busy[pick.edge.id] = true
    const p = newProbe(pick.edge, graph, layout, surface, tick, length)
    if (p !== undefined) active.push(p)
  }
}

function newProbe(edge: LogicalEdge, graph: LogicalGraph, layout: LayoutState, surface: LuaSurface, tick: number, length: number): EdgeProbe | undefined {
  if (isPipePort(layout, edge.to, edge.toPort)) {
    const pipe = portPipe(surface, layout, edge.to, edge.toPort)
    return {
      edge: edge.id,
      to: pipe ?? (undefined as unknown as LuaEntity),
      from: portPipe(surface, layout, edge.from, edge.fromPort),
      every: PIPE_PROBE_EVERY,
      next: tick,
      last: tick,
      end: tick + length,
      initial: {},
      seen: {},
      arrivals: 0,
      samples: 0,
      fullFrom: 0,
      fullTo: 0,
      capacity: PIPE_CAPACITY,
      fluid: edge.item,
    }
  }
  const to = portBelt(surface, layout, edge.to, edge.toPort)
  if (to === undefined) {
    // No belt at the consumer's port: nothing arrives.
    edge.measuredRate = 0
    edge.measuredTick = tick
    edge.measuredFrom = tick
    edge.measuredFull = { from: 0, to: 0 }
    return undefined
  }
  const speed = to.prototype.belt_speed ?? 0.03125
  return {
    edge: edge.id,
    to,
    from: portBelt(surface, layout, edge.from, edge.fromPort),
    every: math.max(1, math.floor(PROBE_SAMPLE_FRACTION / speed)),
    next: tick,
    last: tick,
    end: tick + length,
    initial: {},
    seen: {},
    arrivals: 0,
    samples: 0,
    fullFrom: 0,
    fullTo: 0,
    capacity: speed * 60 * TILE_ITEMS,
  }
}

function tileCount(e: LuaEntity): number {
  return e.get_transport_line(1).get_item_count() + e.get_transport_line(2).get_item_count()
}

/**
 * M7c.8: whether a port tile is backed up: nearly full on both lanes, or one lane full with the same items as at the last
 * sample (stopped). An inserter loads one lane, so a stopped single-item line holds 4 of 8 and never read as full: a
 * backed-up line read 0/s and not full at both ends, and the reconciler asked for repairs that found "nothing missing"
 * (seed 11: the circuits-to-packs and coal-to-plastic edges). `last` holds the lanes' item ids between samples.
 */
function backedUp(e: LuaEntity, last: string[]): boolean {
  let full = tileCount(e) >= FULL_TILE_ITEMS
  for (const i of [1, 2]) {
    const line = e.get_transport_line(i)
    const ids: number[] = []
    for (const item of line.get_detailed_contents()) ids.push(item.unique_id)
    const sig = ids.join(",")
    if (ids.length >= LANE_ITEMS && last[i - 1] === sig) full = true
    last[i - 1] = sig
  }
  return full
}

/** Samples the running probes when due; finishes each into its edge's measured values. */
export function probeTick(meter: MeterState, graph: LogicalGraph, tick: number): void {
  const active = activeProbes(meter)
  if (active.length === 0) return
  let done = false
  for (const p of active) if (tick >= p.next && stepProbe(meter, p, graph, tick)) done = true
  if (!done) return
  const left: EdgeProbe[] = []
  for (const p of active) if (!p.done) left.push(p)
  meter.active = left
}

/** One sample of `p`; true when it finished or was dropped (marked `done`). */
function stepProbe(meter: MeterState, p: EdgeProbe, graph: LogicalGraph, tick: number): boolean {
  const edge = graph.edges[p.edge]
  if (p.fluid !== undefined) return fluidProbeTick(meter, p, edge, graph, tick)
  if (edge === undefined || !p.to.valid) {
    p.done = true
    return true
  }
  p.next = tick + p.every
  for (const i of [1, 2]) {
    for (const item of p.to.get_transport_line(i).get_detailed_contents()) {
      // B186: only the edge's item. A lab array's port belt carries every pack, so red packs counted as green.
      if (item.stack.name !== edge.item) continue
      const id = item.unique_id
      if (p.first === undefined) p.initial[id] = true
      else if (!p.initial[id] && !p.seen[id]) {
        p.seen[id] = true
        p.arrivals++
      }
    }
  }
  if (p.first === undefined) p.first = tick
  p.last = tick
  p.samples++
  p.laneTo ??= []
  p.laneFrom ??= []
  if (backedUp(p.to, p.laneTo)) p.fullTo++
  if (p.from !== undefined && p.from.valid && backedUp(p.from, p.laneFrom)) p.fullFrom++
  if (tick < p.end) return false
  const span = p.last - p.first
  edge.measuredRate = portShare(graph, edge, span > 0 ? (p.arrivals * 60) / span : 0)
  edge.measuredTick = tick
  edge.measuredFrom = p.first ?? tick
  edge.measuredFull = { from: p.fullFrom / p.samples, to: p.fullTo / p.samples }
  edge.capacityRate = p.capacity
  p.done = true
  meter.probes++
  return true
}

function fluidProbeTick(meter: MeterState, p: EdgeProbe, edge: LogicalEdge | undefined, graph: LogicalGraph, tick: number): boolean {
  if (edge === undefined) {
    p.done = true
    return true
  }
  p.next = tick + p.every
  if (p.first === undefined) p.first = tick
  p.last = tick
  p.samples++
  // A port with no fluid entity reads empty (nothing built there, or the machine's own box: no pipe to sample).
  if (p.to !== undefined && p.to.valid && pipeFill(p.to, p.fluid!) >= PIPE_FULL_SHARE) p.fullTo++
  if (p.from !== undefined && p.from.valid && pipeFill(p.from, p.fluid!) >= PIPE_FULL_SHARE) p.fullFrom++
  if (tick < p.end) return false
  edge.measuredRate = fluidUsed(graph, edge)
  edge.measuredTick = tick
  edge.measuredFrom = p.first ?? tick
  edge.measuredFull = { from: p.fullFrom / p.samples, to: p.fullTo / p.samples }
  edge.capacityRate = p.capacity
  p.done = true
  meter.probes++
  return true
}

/** Requests probes for edges (front of the queue, no duplicates). */
export function requestProbes(meter: MeterState, edges: string[]): void {
  const busy: Record<string, boolean> = {}
  for (const p of activeProbes(meter)) busy[p.edge] = true
  for (const id of edges) if (meter.queue.indexOf(id) < 0 && !busy[id]) meter.queue.push(id)
}

/** Debug: a node's machines and their statuses (probes, tests). */
export function describeMachines(meter: MeterState, node: string): string {
  const nm = meter.nodes[node]
  if (nm === undefined) return "not measured"
  const counts: Record<string, number> = {}
  for (const mc of nm.machines) {
    if (!mc.entity.valid) continue
    const k = `${mc.entity.name}:${statusName(mc.entity.status as unknown as number)}`
    counts[k] = (counts[k] ?? 0) + 1
  }
  const parts: string[] = []
  for (const [k, v] of pairs(counts)) parts.push(`${k as string}×${v}`)
  parts.sort()
  return parts.join(" ")
}

/**
 * B398 (`fx8` seed 11): the first built pipe of fluid routes `rids` the game marks `pipeline_overextended` (its segment's
 * bounding rectangle is past the pipeline extent: it carries nothing), as "pipe at x,y"; undefined when none is.
 */
export function overextendedPipe(surface: LuaSurface, force: string | LuaForce, layout: LayoutState, rids: string[]): string | undefined {
  for (const rid of rids) {
    const r = layout.routes[rid]
    if (r?.fluid === undefined) continue
    for (const st of r.steps) {
      if (st.kind === "pump") continue
      for (const e of findEntities(surface, { position: { x: st.x + 0.5, y: st.y + 0.5 }, type: PIPE_PIECES, force })) {
        if (e.status === defines.entity_status.pipeline_overextended) return `${e.name} at ${st.x},${st.y}`
      }
    }
  }
  return undefined
}
