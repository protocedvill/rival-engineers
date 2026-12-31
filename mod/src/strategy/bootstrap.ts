import { partBonus } from "./bottleneck"
import { BoundingBox, LuaEntity, LuaForce, LuaInventory, LuaSurface, MapPosition } from "factorio:runtime"
import { tkey } from "../planner/grid"
import { keyTaken, pruneFailedKeys } from "../jobs/keys"
import { Config, getConfig } from "../config"
import { addJob, failJob, ItemCount, Job, JobSpec } from "../jobs/board"
import { craftYield, resetMember } from "../jobs/crew"
import { addStockpile, applyForceModifiers, factionForce, factionSurface, tileRect } from "../jobs/faction"
import { FactionState, JobPayload } from "../jobs/types"
import { crewFreeStacks, hasNetwork, orderRemoval, ROBOT_STORAGE_RESERVE, robotStorageRoom } from "../jobs/robot-orders"
import { bestPatch, exploreNow, Patch, positionDistance, resourceProduct, scanPatches } from "../world/resources"
import { HOME_SCANS } from "./arms"
import { claimed, claimOreField, otherClaims } from "../world/claims"
import { releaseWorldTile, reserveWorldTile, siteClaim, worldClaimTag } from "../world/claim-index"
import { requiredResources } from "../world/spawn"
import { buildCatalog, depotChests, expandRecipe, handRecipe, productAmount } from "./catalog"
import * as TR from "../jobs/take-rank"
import * as FRP from "./factory-report"
import { pickTreeItem } from "./tree-products"
import * as BUF from "../modules/buffers"
import { goalJobs } from "./goal-holds"
import type { SupplyKind, SupplyPoint } from "../jobs/supply"
import * as CP from "../jobs/cut-parts"
import * as SUP from "../jobs/supply"
import { BrainState, Catalog, DepotBlock, Goal, Site, SiteKind, SitePart } from "./types"
import { NO_SOURCE } from "./design"
import { countEntities, findEntities } from "../work"
import { destroyEntity, markDirty } from "../planner/terrain"
import * as LD from "./loadout"
import { wornBy } from "../character/equipment"
import * as HF from "./hand-fed"
import * as SS from "./starter-sites"

// The burner bootstrap (SPEC §5.5, §8 M3): a first, simple strategy layer. Each faction's brain runs every
// `brain-interval-ticks` and turns goals into Job Board jobs; the crew does everything physically.
//
// Documented heuristics (§5.5 allows scripted heuristics for the burner bootstrap):
//  H1 Goal list. A depot chest first, then burner sites interleaved by resource: always the resource whose
//     built/target ratio is lowest (ties in `bootstrap-sites` order). The first-electricity kit comes as soon
//     as every resource has half its target sites (rounded up); the remaining sites follow it.
//     Site kind comes from prototypes: a resource whose product is a fuel gets self-feeding drill pairs, one
//     that smelts gets a drill feeding a furnace, anything else a drill feeding a chest.
//  H2 At most SITE_WINDOW goals are worked on at once, so materials go to the earliest goals first.
//  H3 Everything gathered or crafted goes to the depot; crew empty their pockets there between jobs. Craft jobs
//     take raw materials (the crafting queue makes intermediates).
//  H4 Demand-driven production: the materials of active jobs and the goal's items are the demand. Stock is what the
//     depot, the crew's pockets and the supply points hold (B32: furnace plates and chests of sites, surplus coal in
//     pairs, the factory's output chests, module buffers, within `supply-radius` of the hub): the crew takes from
//     supply points directly when a job needs the item. A shortfall beyond that is met by temporary cells, by
//     hand-crafting, or by hand-mining (ore goes straight into a furnace of its kind). Hand-mining is capped at one
//     job per crew member.
//  H5 Burners are refuelled when they hold less than FUEL_LOW_MINUTES of fuel, up to FUEL_TOP_MINUTES.
//     Outputs are never moved to the depot (B32): a full furnace just pauses its drill until a job takes its plates
//     (collecting everything filled depot after depot with plates nobody needed).
//  H6 Sites go on the patch chosen by distance and size from the hub (the depot), on the patch tiles
//     nearest the depot, facing it, one tile apart, on tiles free of trees and rocks.

const SITE_WINDOW = 2
const FUEL_LOW_MINUTES = 2
const FUEL_TOP_MINUTES = 8
/** Coal kept in each drill of a self-feeding pair when the crew takes its surplus. */
const PAIR_KEEP = 10
/** Coal the depot should hold on top of open fuel jobs. */
const FUEL_BUFFER = 20
const GATHER_CHUNK = 20
/** Most raw items in one craft job (a crew member carries them in one trip). */
const CRAFT_CHUNK_RAW = 60
const PRIORITY = { fuel: 100, place: 90, feed: 55, craft: 50, equip: 30, gather: 20 }
/** H7: when a needed resource has no known patch, explore this much farther, up to EXPLORE_MAX × scan-radius. */
const EXPLORE_STEP = 64
/** D62: bootstrap exploration stops at the home zone; past it, radar outposts explore. */
const EXPLORE_MAX = HOME_SCANS
/** D43: a new mining site must hold this many times the depletion lead time of ore, or it would be replaced at once. */
const SITE_MIN_LIFE = 2
const PRIORITY_RETIRE = 60
/** B116: a new depot goes within this many tiles of the hub (the hub fills up as the factory grows). */
const DEPOT_SEARCH_RADIUS = 64
/** B116: ticks between depot spot searches that found nothing (the search scans the whole square). */
const DEPOT_SEARCH_RETRY = 3600
/** B232: chests per depot row, and rows per depot block (user, in-session 2026-11-18: blocks of chests). */
const DEPOT_ROW_CHESTS = 8
const DEPOT_BLOCK_ROWS = 4
/** B232: unreserved ground kept around a depot block (walkways). */
const DEPOT_MARGIN = 2

type CrewJob = Job<JobPayload>

// ---------------------------------------------------------------------------------------------------
// Setup

function parseCounts(value: string): { name: string; count: number }[] {
  const out: { name: string; count: number }[] = []
  for (const [name, count] of string.gmatch(value, "([^=,%s]+)%s*=%s*(%d+)")) out.push({ name, count: tonumber(count)! })
  return out
}

export function siteKindFor(catalog: Catalog, resource: string): SiteKind {
  const product = prototypes.entity[resource]?.mineable_properties.products?.[0]?.name
  if (product === catalog.fuel) return "pair"
  if (product !== undefined && catalog.smelts[product] !== undefined) return "smelt"
  return "chest"
}

/** H1: the goal list from `bootstrap-sites` and `first-electricity-items`. */
export function makeGoals(catalog: Catalog, config: Config): Goal[] {
  const goals: Goal[] = [{ kind: "site", site: "depot" }]
  const targets = parseCounts(config.bootstrapSites)
  const planned: number[] = []
  const wanted: number[] = []
  for (const t of targets) {
    const kind = siteKindFor(catalog, t.name)
    planned.push(0)
    wanted.push(kind === "pair" ? math.ceil(t.count / 2) : t.count)
  }
  const items: Record<string, number> = {}
  for (const it of parseCounts(config.firstElectricityItems)) items[it.name] = it.count
  let kitPlaced = false
  for (;;) {
    if (!kitPlaced) {
      let half = true
      for (let i = 0; i < targets.length; i++) if (planned[i] < math.ceil(wanted[i] / 2)) half = false
      if (half) {
        goals.push({ kind: "items", items, label: "first-electricity-materials" })
        kitPlaced = true
      }
    }
    let pick = -1
    let pickRatio = math.huge
    for (let i = 0; i < targets.length; i++) {
      if (planned[i] >= wanted[i]) continue
      const ratio = planned[i] / wanted[i]
      if (ratio < pickRatio) {
        pick = i
        pickRatio = ratio
      }
    }
    if (pick < 0) break
    planned[pick]++
    goals.push({ kind: "site", site: siteKindFor(catalog, targets[pick].name), resource: targets[pick].name })
  }
  if (!kitPlaced) goals.push({ kind: "items", items, label: "first-electricity-materials" })
  return goals
}

/** Starts the burner bootstrap for a faction whose crew stands at `base`. */
export function startBootstrap(faction: FactionState, base: MapPosition): BrainState {
  const config = getConfig()
  const surface = factionSurface(faction)
  const force = factionForce(faction)
  const resources = requiredResources(config)
  const catalog = buildCatalog(force, resources)
  // Crew don't chart: generate what a player exploring around the base would see, and scan it.
  exploreNow(surface, base, config.scanRadius)
  const brain: BrainState = {
    base: { x: base.x, y: base.y },
    catalog,
    patches: scanPatches(surface, base, config.scanRadius),
    badPatches: {},
    sites: [],
    nextSiteId: 1,
    goals: makeGoals(catalog, config),
    reserved: {},
    jobKeys: {},
    milestones: {},
    progressTick: game.tick,
    progressSteps: 0,
    stalls: [],
    replans: 0,
    waiting: [],
    done: false,
    nextThink: game.tick,
    lastPrune: game.tick,
    steps: 0,
    exploreRadius: config.scanRadius,
  }
  faction.brain = brain
  brain.hub = chooseHub(brain, resources, parseCounts(config.bootstrapSites))
  log(`[rival-engineers] faction ${faction.name}: bootstrap at ${base.x},${base.y}, hub ${brain.hub.x},${brain.hub.y}, ${brain.patches.length} patches, ${brain.goals.length} goals`)
  return brain
}

/** The hub (where the depot goes): the nearest point of each needed patch, weighted by its drill target. */
function chooseHub(brain: BrainState, resources: string[], targets: { name: string; count: number }[]): MapPosition {
  let sx = 0
  let sy = 0
  let sw = 0
  for (const res of resources) {
    const patch = bestPatch(brain.patches, res, brain.base, 8)
    if (!patch) continue
    let w = 1
    for (const t of targets) if (t.name === res) w = math.max(1, t.count)
    sx += math.min(math.max(brain.base.x, patch.x1), patch.x2) * w
    sy += math.min(math.max(brain.base.y, patch.y1), patch.y2) * w
    sw += w
  }
  if (sw === 0) return brain.base
  return { x: sx / sw, y: sy / sw }
}

// ---------------------------------------------------------------------------------------------------
// Tick

export function onBrainTick(): void {
  const tick = game.tick
  let config: Config | undefined
  for (const name of storage.factionOrder) {
    const faction = storage.factions[name]
    const brain = faction.brain
    if (!brain || faction.paused || tick < brain.nextThink) continue
    config ??= getConfig()
    // Benchmark mode (parity-breaking, default off) also applies to a resumed save: the harness sets the overrides
    // after on_init, so the force is corrected at its next think.
    applyForceModifiers(factionForce(faction), config)
    brain.nextThink = tick + config.brainIntervalTicks
    think(faction, brain, config, tick)
  }
}

interface Ctx {
  faction: FactionState
  brain: BrainState
  config: Config
  tick: number
  surface: LuaSurface
  force: LuaForce
  /** What the depot, the crew's pockets and the supply points hold. */
  stock: Record<string, number>
  /** The depot and the crew's pockets only (ore there is fed into furnaces). */
  depotStock: Record<string, number>
  pending: Record<string, number>
  demand: Record<string, number>
  order: string[]
  /** Ore on its way into furnaces (hand-mined, fed from the depot), by ore. */
  oreInbound: Record<string, number>
  gathers: number
  /** Active gathers from trees (wood), counted apart: they are batched into trips (B3). */
  woodGathers: number
  depot?: LuaEntity
  waiting: string[]
  /** B38: this think's shortfalls and the path `produce` took for each (copied to `brain.shortfalls`). */
  shortfalls: Record<string, { demand: number; stock: number; pending: number; action: string }>
  /** D61: raw materials of poles being crafted this think: gathered at the power priority. */
  powerItems: Record<string, boolean>
  /** P95: the highest priority of the build jobs that wait for an item, or for something made from it. */
  itemRank: Record<string, number>
  /** B399: resources a site goal found no placeable patch of this think, with the home zone already explored. */
  patchless: Record<string, boolean>
}

function think(faction: FactionState, brain: BrainState, config: Config, tick: number): void {
  const ctx: Ctx = {
    faction,
    brain,
    config,
    tick,
    surface: factionSurface(faction),
    force: factionForce(faction),
    stock: {},
    depotStock: {},
    pending: {},
    demand: {},
    order: [],
    powerItems: {},
    itemRank: {},
    patchless: {},
    oreInbound: {},
    shortfalls: {},
    gathers: 0,
    woodGathers: 0,
    depot: undefined,
    waiting: [],
  }
  if (brain.rescanAt !== undefined && tick >= brain.rescanAt) {
    brain.rescanAt = undefined
    brain.patches = scanPatches(ctx.surface, brain.hub ?? brain.base, brain.exploreRadius)
    brain.badPatches = {}
  }
  updateSites(ctx)
  checkDepletion(ctx)
  ctx.depot = pickDepot(ctx)
  registerSupplies(ctx)
  countStock(ctx)
  advanceGoals(ctx)
  scanJobs(ctx)
  FRP.noteDemand(ctx.faction.name, ctx.demand)
  maintain(ctx)
  equipCrew(ctx)
  reconcile(ctx)
  starterSites(ctx)
  // B18: what the live orders leave of the surplus stocks the temporary cells (requests win; the refills' crew
  // priority is its own setting).
  topUpTempCells(ctx)
  milestones(ctx)
  brain.waiting = ctx.waiting
  brain.shortfalls = ctx.shortfalls
  checkStall(ctx)
  if (tick - brain.lastPrune >= 3600) {
    brain.lastPrune = tick
    pruneBoard(faction, tick)
  }
}

/**
 * M7d (D82 b, proposed): one equip job at a time per crew member for the next item of the `crew-equipment` loadout
 * (`strategy/loadout.ts`). Its material is the demand, so the economy makes the item like any build material (a
 * machine-only part, such as batteries or electric engines, through the no-source stock rows); the member fetches it
 * and puts it on.
 */
function equipCrew(ctx: Ctx): void {
  vehicleCrew(ctx)
  const loadout = LD.parseLoadout(ctx.config.crewEquipment)
  if (loadout.length === 0) return
  const facts: LD.LoadoutFacts = {
    enabled: (item) => {
      // B554: robots come from machines only, so a member asks for its share once it is there; until then it goes on
      // with the rest of its equipment.
      if (machineOnly(item)) {
        for (const e of loadout) if (e.item === item && (ctx.stock[item] ?? 0) >= (e.carry ?? 1)) return true
        return false
      }
      const hr = handRecipe(ctx.force, item)
      return hr !== undefined ? hr.enabled : ctx.force.recipes[item]?.enabled === true
    },
    kind: (item) => {
      const p = prototypes.item[item]
      if (p === undefined) return undefined
      if (p.type === "armor") return "armor"
      return p.place_as_equipment_result !== undefined ? "equipment" : undefined
    },
    cells: (item) => {
      const shape = prototypes.item[item]?.place_as_equipment_result?.shape
      return shape !== undefined ? shape.width * shape.height : math.huge
    },
  }
  const fillers: string[] = []
  for (const e of loadout) if (e.fill) fillers.push(e.item)
  for (const id of ctx.faction.crew) {
    const member = storage.crew[id]
    const ch = member?.character
    if (member === undefined || member.dead || ch === undefined || !ch.valid) continue
    const key = `equip:${member.id}`
    if (keyActive(ctx, key)) continue
    const worn = wornBy(ch, loadout)
    const item = LD.nextEquip(loadout, worn, facts)
    if (item === undefined) continue
    // A carry item (robots for the personal roboport) is fetched in one go: what is still missing.
    let count = 1
    for (const e of loadout) if (e.item === item && e.carry !== undefined) count = e.carry - (worn.carried?.[item] ?? 0)
    addKeyed(ctx, key, {
      kind: "equip",
      pos: ch.position,
      materials: [{ item, count }],
      priority: PRIORITY.equip,
      payload: { kind: "equip", item, member: member.id, fillers },
    })
    addDemand(ctx, item, count)
  }
}

/**
 * User request 2026-12-08: each crew member fetches the `crew-vehicle` once its recipe is enabled, and fuel for it, as
 * an equip job (the item stays in its pocket; `character/drive.ts` drives it on long trips). The material is the demand,
 * so the economy makes the vehicle like any equipment.
 */
function vehicleCrew(ctx: Ctx): void {
  const c = ctx.config
  if (c.crewVehicle === "" || prototypes.item[c.crewVehicle] === undefined || prototypes.item[c.crewVehicleFuel] === undefined) return
  const hr = handRecipe(ctx.force, c.crewVehicle)
  const enabled = hr !== undefined ? hr.enabled : ctx.force.recipes[c.crewVehicle]?.enabled === true
  for (const id of ctx.faction.crew) {
    const member = storage.crew[id]
    const ch = member?.character
    if (member === undefined || member.dead || ch === undefined || !ch.valid) continue
    const key = `vehicle:${member.id}`
    if (keyActive(ctx, key)) continue
    const main = ch.get_main_inventory()
    if (main === undefined) continue
    const car = ch.vehicle !== undefined && ch.vehicle.valid && ch.vehicle.name === c.crewVehicle ? ch.vehicle : undefined
    const vehicles = main.get_item_count(c.crewVehicle) + (car !== undefined ? 1 : 0)
    const fuel = main.get_item_count(c.crewVehicleFuel) + (car?.get_fuel_inventory()?.get_item_count(c.crewVehicleFuel) ?? 0)
    const next = LD.nextVehicleItem(c.crewVehicle, c.crewVehicleFuel, c.crewVehicleFuelCount, enabled, vehicles, fuel)
    if (next === undefined) continue
    addKeyed(ctx, key, {
      kind: "equip",
      pos: ch.position,
      materials: [{ item: next.item, count: next.count }],
      priority: PRIORITY.equip,
      payload: { kind: "equip", item: next.item, member: member.id, fillers: [] },
    })
    addDemand(ctx, next.item, next.count)
  }
}

// ---------------------------------------------------------------------------------------------------
// Sites

const UNIT: Record<number, [number, number]> = { 0: [0, -1], 4: [1, 0], 8: [0, 1], 12: [-1, 0] }

function rotate(v: { x: number; y: number }, direction: number): { x: number; y: number } {
  let x = v.x
  let y = v.y
  for (let q = 0; q < direction / 4; q++) {
    const nx = -y
    y = x
    x = nx
  }
  return { x, y }
}

function opposite(direction: number): defines.direction {
  return ((direction + 8) % 16) as defines.direction
}

interface PlannedPart {
  entity: string
  item: string
  position: MapPosition
  direction: defines.direction
  burner: boolean
  /** Tiles it covers. */
  x1: number
  y1: number
  x2: number
  y2: number
  /** Drills: every covered tile must be the resource. */
  onOre: boolean
}

function partAt(entity: string, item: string, position: MapPosition, direction: defines.direction, onOre: boolean): PlannedPart {
  const proto = prototypes.entity[entity]
  const sideways = direction === defines.direction.east || direction === defines.direction.west
  const w = sideways ? proto.tile_height : proto.tile_width
  const h = sideways ? proto.tile_width : proto.tile_height
  const x1 = math.floor(position.x - w / 2 + 0.01)
  const y1 = math.floor(position.y - h / 2 + 0.01)
  return { entity, item, position, direction, burner: proto.burner_prototype !== undefined, x1, y1, x2: x1 + w, y2: y1 + h, onOre }
}

function dropPoint(catalog: Catalog, center: MapPosition, direction: number): MapPosition {
  // vector_to_place_result reads back as a {x, y} table or an {x, y} array depending on the API path.
  const raw = (prototypes.entity[catalog.drill].vector_to_place_result ?? { x: 0, y: -1.3 }) as unknown as Record<string | number, number>
  const v = { x: raw.x ?? raw[1], y: raw.y ?? raw[2] }
  const r = rotate(v, direction)
  return { x: center.x + r.x, y: center.y + r.y }
}

function inside(p: MapPosition, part: PlannedPart): boolean {
  return p.x > part.x1 && p.x < part.x2 && p.y > part.y1 && p.y < part.y2
}

/** The parts of a site whose (first) drill is centred at `c` facing `direction`. */
function layout(catalog: Catalog, kind: SiteKind, c: MapPosition, direction: defines.direction): PlannedPart[] | undefined {
  const [ux, uy] = UNIT[direction]
  const drill = partAt(catalog.drill, catalog.drillItem, c, direction, true)
  const drop = dropPoint(catalog, c, direction)
  // A 2×2 drill's neighbour of the same size sits 2 tiles over; size it from the prototype.
  const step = prototypes.entity[catalog.drill].tile_width
  let out: PlannedPart
  if (kind === "smelt") {
    const fw = prototypes.entity[catalog.furnace].tile_width
    const off = (step + fw) / 2
    out = partAt(catalog.furnace, catalog.furnaceItem, { x: c.x + ux * off, y: c.y + uy * off }, defines.direction.north, false)
  } else if (kind === "chest") {
    out = partAt(catalog.chest, catalog.chestItem, { x: math.floor(drop.x) + 0.5, y: math.floor(drop.y) + 0.5 }, defines.direction.north, false)
  } else {
    const back = opposite(direction)
    out = partAt(catalog.drill, catalog.drillItem, { x: c.x + ux * step, y: c.y + uy * step }, back, true)
    if (!inside(dropPoint(catalog, out.position, back), drill)) return undefined
  }
  if (!inside(drop, out)) return undefined
  return [drill, out]
}

/** The table-lookup part of `rectFree`: own reservations, ore under a drill, active hand-mining. */
function rectCheap(ctx: Ctx, part: PlannedPart, ore: Record<number, boolean>): boolean {
  for (let x = part.x1; x < part.x2; x++) {
    for (let y = part.y1; y < part.y2; y++) {
      if (ctx.brain.reserved[tkey(x, y)]) return false
      if (part.onOre && !ore[tkey(x, y)]) return false
      if (keyActive(ctx, `res:${x},${y}`)) return false
    }
  }
  return true
}

/** Whether a site part fits: free, unclaimed tiles, and for a drill every tile on `resource` and no other ore in reach. */
function rectFree(ctx: Ctx, part: PlannedPart, ore: Record<number, boolean>, resource: string): boolean {
  const others = otherClaims(ctx.faction.name, ctx.faction.surface)
  for (let x = part.x1; x < part.x2; x++) {
    for (let y = part.y1; y < part.y2; y++) {
      if (ctx.brain.reserved[tkey(x, y)]) return false
      // Another faction's claim (M5a.2): its sites, planned modules and routes.
      if (claimed(others, tkey(x, y))) return false
      if (part.onOre && !ore[tkey(x, y)]) return false
      // Never plan over a tile someone is hand-mining: mining there would deconstruct the ghost.
      if (keyActive(ctx, `res:${x},${y}`)) return false
    }
  }
  // B6: a drill mines every resource in its mining area. A foreign ore would end up in the furnace or chest.
  if (part.onOre && foreignOreIn(ctx, part.entity, part.position, resource)) return false
  return ctx.surface.can_place_entity({
    name: part.entity,
    position: part.position,
    direction: part.direction,
    force: ctx.faction.force,
    build_check_type: defines.build_check_type.manual,
  })
}

/** A drill's mining area (D43, B6): centred on the drill, `mining_drill_radius` each way. */
function miningArea(drill: string, position: MapPosition): BoundingBox {
  const r = prototypes.entity[drill].mining_drill_radius ?? 1
  return { left_top: { x: position.x - r, y: position.y - r }, right_bottom: { x: position.x + r, y: position.y + r } }
}

/** Whether a resource other than `resource` lies in the drill's mining area. */
function foreignOreIn(ctx: Ctx, drill: string, position: MapPosition, resource: string): boolean {
  for (const e of findEntities(ctx.surface, { area: miningArea(drill, position), type: "resource" })) if (e.name !== resource) return true
  return false
}

/** Ore of `resource` left in the drill's mining area. */
function oreLeft(surface: LuaSurface, drill: string, position: MapPosition, resource: string): number {
  let n = 0
  for (const e of findEntities(surface, { area: miningArea(drill, position), name: resource })) n += e.amount
  return n
}

/** Ore a drill mines per minute from `resource`. */
function drillRate(drill: string, resource: string): number {
  const speed = prototypes.entity[drill].mining_speed ?? 0.25
  const time = prototypes.entity[resource].mineable_properties.mining_time || 1
  return (speed * 60) / time
}

/** Minutes of ore a planned or built drill has left. */
function drillMinutes(surface: LuaSurface, drill: string, position: MapPosition, resource: string): number {
  return oreLeft(surface, drill, position, resource) / drillRate(drill, resource)
}

function directionsToward(from: MapPosition, to: MapPosition): defines.direction[] {
  const dx = to.x - from.x
  const dy = to.y - from.y
  const dirs: { d: defines.direction; s: number }[] = [
    { d: defines.direction.north, s: -dy },
    { d: defines.direction.east, s: dx },
    { d: defines.direction.south, s: dy },
    { d: defines.direction.west, s: -dx },
  ]
  dirs.sort((a, b) => (a.s !== b.s ? b.s - a.s : a.d - b.d))
  const out: defines.direction[] = []
  for (const e of dirs) out.push(e.d)
  return out
}

function oreTiles(ctx: Ctx, patch: Patch, near: MapPosition, half: number): { set: Record<number, boolean>; tiles: { x: number; y: number; amount: number }[] } {
  const x1 = math.max(patch.x1, near.x - half)
  const y1 = math.max(patch.y1, near.y - half)
  const x2 = math.min(patch.x2, near.x + half)
  const y2 = math.min(patch.y2, near.y + half)
  const set: Record<number, boolean> = {}
  const tiles: { x: number; y: number; amount: number }[] = []
  if (x1 >= x2 || y1 >= y2) return { set, tiles }
  for (const e of findEntities(ctx.surface, { name: patch.name, area: [[x1, y1], [x2, y2]] })) {
    const tx = math.floor(e.position.x)
    const ty = math.floor(e.position.y)
    set[tkey(tx, ty)] = true
    tiles.push({ x: tx, y: ty, amount: e.amount })
  }
  return { set, tiles }
}

/** H6: find a spot for a site of `kind` on `patch`, nearest the hub. */
function findSiteSpot(ctx: Ctx, patch: Patch, kind: SiteKind): PlannedPart[] | undefined {
  const hub = ctx.brain.hub ?? ctx.brain.base
  const near = { x: math.min(math.max(hub.x, patch.x1), patch.x2), y: math.min(math.max(hub.y, patch.y1), patch.y2) }
  for (const half of [12, 32, 96]) {
    const { set, tiles } = oreTiles(ctx, patch, near, half)
    tiles.sort((a, b) => {
      const da = positionDistance(a, hub)
      const db = positionDistance(b, hub)
      return da !== db ? da - db : a.x !== b.x ? a.x - b.x : a.y - b.y
    })
    let checks = 0
    const w = prototypes.entity[ctx.brain.catalog.drill].tile_width
    // B15: a tile far below its share of the ore a drill needs for SITE_MIN_LIFE is worked out: skip it unscanned.
    const r = prototypes.entity[ctx.brain.catalog.drill].mining_drill_radius ?? 1
    const share = (SITE_MIN_LIFE * ctx.config.bootstrapDepletionMinutes * drillRate(ctx.brain.catalog.drill, patch.name)) / math.max(1, (2 * r) * (2 * r))
    for (const t of tiles) {
      if (checks > 600) break
      if (t.amount < share / 4) continue
      // The drill's top-left tile is t, so its centre is t + (w/2, h/2).
      const c = { x: t.x + w / 2, y: t.y + w / 2 }
      for (const d of directionsToward(c, hub)) {
        const parts = layout(ctx.brain.catalog, kind, c, d)
        if (!parts) continue
        // B15: only spots that pass the table lookups count toward the cap (the entity scans are what costs). Near
        // the hub a patch is often all reserved by the factory's modules or worked out: those must not use it up.
        let ok = true
        for (const p of parts) if (!rectCheap(ctx, p, set)) ok = false
        if (!ok) continue
        checks++
        for (const p of parts) if (ok && !rectFree(ctx, p, set, patch.name)) ok = false
        // D43: enough ore under every drill that the site is not replaced right away.
        const minLife = SITE_MIN_LIFE * ctx.config.bootstrapDepletionMinutes
        for (const p of parts) if (ok && p.onOre && minLife > 0 && drillMinutes(ctx.surface, p.entity, p.position, patch.name) < minLife) ok = false
        if (ok) return parts
      }
    }
  }
  return undefined
}

/**
 * B232: a new depot block's top-left corner: the free ground nearest the hub for `rows` rows of `chest`, with a 2-tile
 * margin of unreserved ground around it (aisles and walkways), no ore, trees, rocks or cliffs, every chest placeable.
 */
function findDepotBlock(ctx: Ctx, chest: string, rows: number): { x1: number; y1: number } | undefined {
  const hub = ctx.brain.hub ?? ctx.brain.base
  const cx = math.floor(hub.x)
  const cy = math.floor(hub.y)
  const others = otherClaims(ctx.faction.name, ctx.faction.surface)
  const proto = prototypes.entity[chest]
  const w = DEPOT_ROW_CHESTS * proto.tile_width
  const h = rows * (proto.tile_height + 1) - 1
  for (let r = 0; r <= DEPOT_SEARCH_RADIUS; r++) {
    for (let dx = -r; dx <= r; dx++) {
      for (let dy = -r; dy <= r; dy++) {
        if (math.max(math.abs(dx), math.abs(dy)) !== r) continue
        const x1 = cx + dx - math.floor(w / 2)
        const y1 = cy + dy - math.floor(h / 2)
        let ok = true
        for (let x = x1 - DEPOT_MARGIN; x < x1 + w + DEPOT_MARGIN && ok; x++) {
          for (let y = y1 - DEPOT_MARGIN; y < y1 + h + DEPOT_MARGIN && ok; y++) if (ctx.brain.reserved[tkey(x, y)] || claimed(others, tkey(x, y))) ok = false
        }
        if (!ok) continue
        const area: BoundingBox = [[x1 - 1, y1 - 1], [x1 + w + 1, y1 + h + 1]] as unknown as BoundingBox
        if (countEntities(ctx.surface, { type: "resource", area }) > 0) continue
        if (countEntities(ctx.surface, { area, type: ["tree", "simple-entity", "cliff"] }) > 0) continue
        const block: DepotBlock = { id: 0, x1, y1, cw: proto.tile_width, ch: proto.tile_height, rows }
        for (let c = 0; c < rows * DEPOT_ROW_CHESTS && ok; c++) {
          if (!ctx.surface.can_place_entity({ name: chest, position: cellPosition(block, c), force: ctx.faction.force, build_check_type: defines.build_check_type.manual })) ok = false
        }
        if (!ok) continue
        if (!ctx.surface.can_place_entity({ name: "character", position: { x: x1 + w + 0.5, y: y1 + 0.5 } })) continue
        return { x1, y1 }
      }
    }
  }
  return undefined
}

/** B232: the centre of cell `cell` of `block` (row-major, one aisle tile between rows). */
function cellPosition(block: DepotBlock, cell: number): MapPosition {
  const row = math.floor(cell / DEPOT_ROW_CHESTS)
  const i = cell % DEPOT_ROW_CHESTS
  return { x: block.x1 + i * block.cw + block.cw / 2, y: block.y1 + row * (block.ch + 1) + block.ch / 2 }
}

function reserveParts(ctx: Ctx, parts: PlannedPart[], margin: number, owner: string): number[] {
  const keys: number[] = []
  for (const p of parts) {
    for (let x = p.x1 - margin; x < p.x2 + margin; x++) {
      for (let y = p.y1 - margin; y < p.y2 + margin; y++) {
        const k = tkey(x, y)
        if (!ctx.brain.reserved[k]) {
          reserveWorldTile(ctx.brain, k, owner)
          keys.push(k)
        }
      }
    }
  }
  return keys
}

/** Creates the site's ghosts (the visible plan) and a place job for each. */
function createSite(ctx: Ctx, kind: SiteKind, parts: PlannedPart[], resource?: string, patch?: number): Site | undefined {
  const site: Site = { id: ctx.brain.nextSiteId++, kind, resource, patch, parts: [], tiles: [], status: "planned", createdTick: ctx.tick }
  const ghosts: LuaEntity[] = []
  for (const p of parts) {
    const ghost = ctx.surface.create_entity({ name: "entity-ghost", inner_name: p.entity, position: p.position, direction: p.direction, force: ctx.faction.force })
    if (!ghost) {
      for (const g of ghosts) if (g.valid) destroyEntity(g)
      return undefined
    }
    ghosts.push(ghost)
  }
  site.tiles = reserveParts(ctx, parts, kind === "depot" ? 2 : 1, siteClaim(site.id))
  if (resource !== undefined) {
    ctx.brain.oreFields ??= {}
    for (const p of parts) if (p.onOre) claimOreField(ctx.surface, ctx.brain.oreFields, resource, p.x1, p.y1)
  }
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]
    const ghost = ghosts[i]
    const job = addJob(
      ctx.faction.board,
      {
        kind: "place",
        pos: { x: ghost.position.x, y: ghost.position.y },
        footprint: tileRect(ghost.bounding_box),
        materials: [{ item: p.item, count: 1 }],
        priority: PRIORITY.place,
        payload: { kind: "place", item: p.item, entity: p.entity, position: ghost.position, direction: ghost.direction, ghost, ghostKey: ghost.unit_number! },
      },
      ctx.tick,
    )
    ctx.faction.ghostJobs[ghost.unit_number!] = job.id
    const part: SitePart = { entity: p.entity, item: p.item, position: ghost.position, direction: ghost.direction, job: job.id, burner: p.burner }
    site.parts.push(part)
  }
  ctx.brain.sites.push(site)
  return site
}

/** Reads the place jobs of planned sites: built parts, finished sites, failed placements. */
function updateSites(ctx: Ctx): void {
  const board = ctx.faction.board
  for (const site of ctx.brain.sites) {
    if (site.status !== "planned") continue
    let built = 0
    let failed: string | undefined
    for (const part of site.parts) {
      if (part.built && part.built.valid) {
        built++
        continue
      }
      const job = part.job !== undefined ? board.jobs[part.job] : undefined
      if (job === undefined) continue
      if (job.status === "done" && job.payload.kind === "place") {
        part.built = job.payload.built
        if (part.built && part.built.valid) {
          built++
          ctx.brain.steps++
          if (site.kind === "depot") addStockpile(ctx.faction, part.built)
        }
      } else if (job.status === "failed") failed = `${part.entity}: ${job.reason ?? "?"}`
    }
    if (built === site.parts.length) {
      site.status = "built"
      site.builtTick = ctx.tick
    } else if (failed !== undefined) failSite(ctx, site, `placement failed (${failed})`)
  }
}

function failSite(ctx: Ctx, site: Site, why: string): void {
  site.status = "failed"
  for (const part of site.parts) {
    const job = part.job !== undefined ? ctx.faction.board.jobs[part.job] : undefined
    if (job && job.status === "open") failJob(ctx.faction.board, job.id, `site-failed: ${why}`, ctx.tick)
    if (job && job.payload.kind === "place" && job.payload.ghost.valid && !(part.built && part.built.valid)) destroyEntity(job.payload.ghost)
  }
  // Keep the failed spot reserved (it is bad), but count failures per patch.
  if (site.patch !== undefined) {
    let fails = 0
    for (const s of ctx.brain.sites) if (s.patch === site.patch && s.status === "failed") fails++
    if (fails >= 2) ctx.brain.badPatches[site.patch] = true
  }
  for (const goal of ctx.brain.goals) if (goal.kind === "site" && goal.siteId === site.id) goal.siteId = undefined
  log(`[rival-engineers] faction ${ctx.faction.name}: site ${site.id} (${site.kind} ${site.resource ?? ""}) failed: ${why}`)
}

/**
 * D43 / B4: a built mining site whose drill has less than `bootstrap-depletion-minutes` of ore left (or none) gets a
 * replacement goal at the front of the goal list. The old site keeps running until the new one is built, then it is
 * retired (picked up). A pair counts its poorer drill: the two feed each other.
 */
function checkDepletion(ctx: Ctx): void {
  const brain = ctx.brain
  const lead = ctx.config.bootstrapDepletionMinutes
  for (const site of brain.sites) {
    if (site.status !== "built" || site.depleting || site.resource === undefined || site.kind === "depot" || SS.selfSupplied(brain, site.kind, site.resource)) continue
    let minutes = math.huge
    for (const part of site.parts) {
      const e = part.built
      if (e && e.valid && e.type === "mining-drill") minutes = math.min(minutes, drillMinutes(ctx.surface, e.name, e.position, site.resource))
    }
    if (minutes === math.huge || (minutes >= lead && minutes > 0)) continue
    site.depleting = true
    let first = 0
    while (first < brain.goals.length && brain.goals[first].done) first++
    brain.goals.splice(first, 0, { kind: "site", site: site.kind, resource: site.resource, replaces: site.id })
    log(string.format("[rival-engineers] faction %s: site %d (%s %s) has %.1f min of ore left: planning a replacement", ctx.faction.name, site.id, site.kind, site.resource, minutes))
  }
}

/**
 * P88 (user, in-session 2026-12-30): takes the starter sites of a product down once the factory's own supply of it has been
 * sufficient and stable (`starter-sites.ts`). Coal pairs stay: they feed themselves, and no mine has a chest for the crew.
 */
function starterSites(ctx: Ctx): void {
  const brain = ctx.brain
  const holdings = SUP.takeable(ctx.faction, ctx.config.supplyMinTake)
  const seen: Record<string, boolean> = {}
  for (const site of [...brain.sites]) {
    const resource = site.resource
    if (resource === undefined || (site.kind !== "smelt" && site.kind !== "chest")) continue
    const key = `${site.kind}:${resource}`
    if (seen[key]) continue
    seen[key] = true
    const product = site.kind === "smelt" ? HF.smeltOf(brain.catalog, resource)?.product : resourceProduct(resource)
    if (product === undefined) continue
    let factory = 0
    let sites = 0
    for (const h of holdings) {
      if (h.item !== product) continue
      if (SS.FACTORY_SOURCES[h.kind] === true) factory += h.amount
      else if (h.kind === "furnace" || h.kind === "chest-site") sites += h.amount
    }
    const covers = (ctx.stock[product] ?? 0) - sites >= (ctx.demand[product] ?? 0)
    const s = ((brain.selfSupply ??= {})[key] ??= {})
    const step = SS.selfSupplyStep(s, covers, factory > 0 && FRP.makesNow(ctx.faction.name, product), ctx.tick, ctx.config.stallTicks)
    if (step !== undefined) log(`[rival-engineers] faction ${ctx.faction.name}: ${step === "over" ? `the factory supplies ${product}: its starter sites go` : `the factory gives no ${product} any more: starter sites are allowed again`} (P88)`)
    if (s.on !== true) continue
    for (const goal of brain.goals) if (goal.kind === "site" && !goal.done && goal.site === site.kind && goal.resource === resource && goal.siteId === undefined) completeGoal(ctx, goal)
    for (const old of brain.sites) if (old.status === "built" && old.kind === site.kind && old.resource === resource) retireSite(ctx, old)
  }
}

/** D43: the replacement is built; the old site stops being maintained and its entities are picked up. */
function retireSite(ctx: Ctx, site: Site): void {
  site.status = "retired"
  // Its ground is free again: release the reservation now (the next resyncReserved would anyway; M6a.2, seed 222:
  // retired sites 2/4/14 kept reserving their tiles and read as OWN walls for good). The standing parts are still
  // protected by the terrain scan until the crew picks them up.
  for (const k of site.tiles) releaseWorldTile(ctx.brain, k)
  site.tiles = []
  // Its ore is (nearly) worked out: planners scan that ground again before they count on it (M6a.2, seed 222).
  for (const part of site.parts) markDirty(ctx.faction.surface, { x: part.position.x - 4, y: part.position.y - 4 }, { x: part.position.x + 4, y: part.position.y + 4 })
  log(`[rival-engineers] faction ${ctx.faction.name}: site ${site.id} (${site.kind} ${site.resource ?? ""}) retired`)
}

function pickDepot(ctx: Ctx): LuaEntity | undefined {
  let best: LuaEntity | undefined
  let bestFree = -1
  for (const chest of ctx.faction.stockpiles) {
    if (!chest.valid) continue
    const free = crewFreeStacks(chest)
    if (free > bestFree) {
      best = chest
      bestFree = free
    }
  }
  return best
}

// ---------------------------------------------------------------------------------------------------
// Goals

function goalLabel(goal: Goal): string {
  return goal.kind === "site" ? `site:${goal.site}${goal.resource ? ":" + goal.resource : ""}` : goal.label
}

function siteById(brain: BrainState, id: number | undefined): Site | undefined {
  if (id === undefined) return undefined
  for (const s of brain.sites) if (s.id === id) return s
  return undefined
}

/** B183: inventory stacks the crew carries of items it deposits (not buildings, which it keeps for its jobs). */
function carriedStacks(ctx: Ctx): number {
  let stacks = 0
  for (const id of ctx.faction.crew) {
    const m = storage.crew[id]
    if (m.dead || !m.character.valid) continue
    const inv = m.character.get_main_inventory()
    if (!inv) continue
    for (const { name, count } of inv.get_contents()) {
      const proto = prototypes.item[name]
      if (proto === undefined || proto.place_result !== undefined) continue
      stacks += math.ceil(count / proto.stack_size)
    }
  }
  return stacks
}

function advanceGoals(ctx: Ctx): void {
  const brain = ctx.brain
  // Depot short of room: add another depot goal in front of the rest.
  if (ctx.depot) {
    const robots = robotStorageRoom(ctx.faction.stockpiles)
    let depotPending = false
    for (const g of brain.goals) if (!g.done && g.kind === "site" && g.site === "depot") depotPending = true
    // B183: room for what the crew carries back too (picked-up belts bring their ore): a depot with no room left
    // for a full pocket deadlocked the crew (m7-nocap seed 222).
    // B232 (fade-222, min 751): adding a chest once the depot was nearly full came too late: one relocation hands back
    // hundreds of entities and the coal and ore on their belts, the pockets filled, and the crew could not build the
    // next chest. Keep the depot at most about half full instead.
    if ((depotDeficit(ctx) > 0 || (robots.has && robots.free < ROBOT_STORAGE_RESERVE)) && !depotPending) {
      let first = 0
      while (first < brain.goals.length && brain.goals[first].done) first++
      brain.goals.splice(first, 0, { kind: "site", site: "depot" })
    }
  }
  let active = 0
  for (const goal of brain.goals) {
    if (goal.done) continue
    if (active >= SITE_WINDOW) break
    active++
    if (goal.kind === "site") {
      let site = siteById(brain, goal.siteId)
      if (site && site.status === "planned" && site.kind === "depot") depotStuck(ctx, site)
      if (site && site.status === "built") {
        completeGoal(ctx, goal)
        const old = siteById(brain, goal.replaces)
        if (old !== undefined && old.status === "built") retireSite(ctx, old)
        active--
        continue
      }
      if (!site || site.status === "failed") {
        site = planSite(ctx, goal)
        goal.siteId = site?.id
        if (!site) ctx.waiting.push(`no spot for ${goalLabel(goal)}`)
      }
    } else {
      let ok = true
      for (const item in goal.items) if ((ctx.stock[item] ?? 0) < goal.items[item]) ok = false
      if (ok) {
        completeGoal(ctx, goal)
        active--
      }
    }
  }
  if (!brain.done) {
    let all = true
    for (const goal of brain.goals) if (!goal.done) all = false
    if (all) {
      brain.done = true
      brain.doneTick = ctx.tick
      log(`[rival-engineers] faction ${ctx.faction.name}: bootstrap done at tick ${ctx.tick}`)
    }
  }
}

function completeGoal(ctx: Ctx, goal: Goal): void {
  goal.done = true
  goal.doneTick = ctx.tick
  ctx.brain.steps++
  if (goal.kind === "items") ctx.brain.milestones[goal.label] ??= ctx.tick
}

/**
 * A raw material of `raw` the stock does not cover and that was short last think with no source (m7-b222 seed 222:
 * plastic for a storage chest). The shortfall sums every demand, so a chest the stock covers is still craftable.
 */
function unsourcedRaw(ctx: Ctx, raw: Record<string, number>): string | undefined {
  for (const item in raw) if ((ctx.stock[item] ?? 0) < raw[item] && ctx.brain.shortfalls?.[item]?.action === NO_SOURCE) return item
  return undefined
}

/**
 * m7-b222 seed 222: a depot planned as a storage chest waited for hours on plastic the crew had no source for, and the
 * robots had nowhere to unload meanwhile. A planned depot whose chest is not in stock and needs an unsourced material
 * fails, so its goal plans the next chest the stock covers.
 */
function depotStuck(ctx: Ctx, site: Site): void {
  for (const part of site.parts) {
    if ((part.built && part.built.valid) || (ctx.stock[part.item] ?? 0) > 0) continue
    let missing: string | undefined
    for (const c of depotChests(ctx.force)) if (c.entity === part.entity) missing = unsourcedRaw(ctx, c.raw)
    if (missing !== undefined) return failSite(ctx, site, `${part.entity} needs ${missing}: no source`)
  }
}

/**
 * B183: the depot's next chest: the best one (`depotChests`: passive provider, then most slots) whose materials the
 * faction holds now, else the catalog's (cheapest) chest. m7-nocap seed 222: the depot was full, both pockets were full of ore, and its wooden chest needed wood that no
 * one could gather with a full pocket, while a member carried 814 iron plates.
 */
function depotChest(ctx: Ctx, fits?: (this: void, entity: string) => boolean): { entity: string; item: string } | undefined {
  for (const c of depotChests(ctx.force)) {
    if (fits !== undefined && !fits(c.entity)) continue
    // A chest in stock (a stock row makes storage chests) needs no craft.
    let covered = true
    for (const item in c.raw) if ((ctx.stock[item] ?? 0) < c.raw[item]) covered = false
    if ((ctx.stock[c.item] ?? 0) > 0) covered = true
    if (covered) return c
  }
  const fallback = { entity: ctx.brain.catalog.chest, item: ctx.brain.catalog.chestItem }
  return fits === undefined || fits(fallback.entity) ? fallback : undefined
}

/**
 * B232 (user, in-session 2026-11-18: "overshoot depo capacity by a lot"): free stacks the depot lacks. It keeps at
 * least `depot-free-stacks` free, and `depot-free-per-used` free per used stack, plus room for what the crew carries.
 */
function depotDeficit(ctx: Ctx): number {
  let room = 0
  let used = 0
  for (const chest of ctx.faction.stockpiles) {
    if (!chest.valid) continue
    room += crewFreeStacks(chest)
    const inv = chest.get_inventory(defines.inventory.chest)!
    used += inv.length - inv.count_empty_stacks()
  }
  return math.max(ctx.config.depotFreeStacks, used * ctx.config.depotFreePerUsed) + carriedStacks(ctx) - room
}

/**
 * B232: the next depot: the next free cells of a reserved block, as many chests as the depot's deficit needs (a
 * storage chest only where all of them are in a logistic network), else the first cells of a new block by the hub.
 * A block too big for the free ground is reserved with fewer rows.
 */
function planDepot(ctx: Ctx): Site | undefined {
  const brain = ctx.brain
  const blocks = (brain.depotBlocks ??= [])
  const deficit = math.max(1, depotDeficit(ctx))
  for (const b of blocks) {
    const site = planDepotCells(ctx, b, deficit)
    if (site !== undefined) return site
  }
  if (brain.depotSearchAt !== undefined && ctx.tick < brain.depotSearchAt) return undefined
  const first = depotChest(ctx, (e) => !isStorage(e))
  if (first === undefined) return undefined
  for (let rows = DEPOT_BLOCK_ROWS; rows >= 1; rows--) {
    const spot = findDepotBlock(ctx, first.entity, rows)
    if (spot === undefined) continue
    brain.depotSearchAt = undefined
    const proto = prototypes.entity[first.entity]
    const b: DepotBlock = { id: blocks.length + 1, x1: spot.x1, y1: spot.y1, cw: proto.tile_width, ch: proto.tile_height, rows }
    blocks.push(b)
    log(`[rival-engineers] faction ${ctx.faction.name}: B232 depot block ${b.id} at (${b.x1}, ${b.y1}): ${rows} rows of ${DEPOT_ROW_CHESTS} cells`)
    const site = planDepotCells(ctx, b, deficit)
    if (site !== undefined) {
      // The whole block's ground (cells to come, aisles, margin) is the first depot's: nothing else is planned on it.
      const area = partAt(first.entity, first.item, { x: b.x1 + 0.5, y: b.y1 + 0.5 }, defines.direction.north, false)
      area.x1 = b.x1
      area.y1 = b.y1
      area.x2 = b.x1 + DEPOT_ROW_CHESTS * b.cw
      area.y2 = b.y1 + rows * (b.ch + 1) - 1
      for (const k of reserveParts(ctx, [area], DEPOT_MARGIN, siteClaim(site.id))) site.tiles.push(k)
    }
    return site
  }
  brain.depotSearchAt = ctx.tick + DEPOT_SEARCH_RETRY
  return undefined
}

function isStorage(entity: string): boolean {
  const proto = prototypes.entity[entity]
  return proto.type === "logistic-container" && proto.logistic_mode === "storage"
}

function planDepotCells(ctx: Ctx, b: DepotBlock, deficit: number): Site | undefined {
  const taken: Record<number, boolean> = {}
  for (const s of ctx.brain.sites) {
    if (s.depotBlock !== b.id || s.status === "failed") continue
    for (const c of s.depotCells ?? []) taken[c] = true
  }
  // B296 (`acc10` seed 222, from 2 h): a block outlives the depot that reserved its ground; once a factory plan took that
  // ground, its free cells were refilled while the plan's belts were still ghosts (`can_place_entity` ignores ghosts and
  // reservations; the chest's ghost removed the belt's). Seven growths and repairs over 10 game-hours failed on the same
  // chests and the iron and copper smelters' coal never arrived. A cell is used only on ground no one else reserved.
  const ours: Record<string, boolean> = {}
  for (const s of ctx.brain.sites) if (s.depotBlock === b.id) ours[siteClaim(s.id)] = true
  const probe = ctx.brain.catalog.chest
  const cells: number[] = []
  const positions: MapPosition[] = []
  for (let c = 0; c < b.rows * DEPOT_ROW_CHESTS; c++) {
    if (taken[c]) continue
    const pos = cellPosition(b, c)
    let foreign = false
    for (let x = math.floor(pos.x - b.cw / 2 + 0.01); x < pos.x + b.cw / 2 && !foreign; x++) {
      for (let y = math.floor(pos.y - b.ch / 2 + 0.01); y < pos.y + b.ch / 2 && !foreign; y++) {
        const k = tkey(x, y)
        if (ctx.brain.reserved[k] && !ours[worldClaimTag(ctx.brain, k) ?? ""]) foreign = true
      }
    }
    if (foreign) continue
    if (countEntities(ctx.surface, { type: "entity-ghost", position: pos, force: ctx.faction.force }) > 0) continue
    // Something else stands there (a chest of a failed depot that was built, say): skip the cell.
    if (!ctx.surface.can_place_entity({ name: probe, position: pos, force: ctx.faction.force, build_check_type: defines.build_check_type.manual })) continue
    cells.push(c)
    positions.push(pos)
  }
  if (cells.length === 0) return undefined
  let networked = true
  for (const p of positions) if (ctx.force.find_logistic_network_by_position(p, ctx.surface) === undefined) networked = false
  const chest = depotChest(ctx, (e) => {
    const proto = prototypes.entity[e]
    return proto.tile_width === b.cw && proto.tile_height === b.ch && (networked || !isStorage(e))
  })
  if (chest === undefined) return undefined
  const slots = prototypes.entity[chest.entity].get_inventory_size(defines.inventory.chest) ?? 1
  const n = math.min(cells.length, math.max(1, math.ceil(deficit / slots)))
  const parts: PlannedPart[] = []
  for (let i = 0; i < n; i++) parts.push(partAt(chest.entity, chest.item, positions[i], defines.direction.north, false))
  const site = createSite(ctx, "depot", parts)
  if (site !== undefined) {
    site.depotBlock = b.id
    site.depotCells = cells.slice(0, n)
  }
  return site
}

function planSite(ctx: Ctx, goal: Extract<Goal, { kind: "site" }>): Site | undefined {
  if (goal.site === "depot") return planDepot(ctx)
  const resource = goal.resource!
  for (let attempt = 0; attempt < 6; attempt++) {
    const patch = bestPatch(ctx.brain.patches, resource, ctx.brain.hub ?? ctx.brain.base, 8, ctx.brain.badPatches)
    if (!patch) {
      exploreFarther(ctx, resource)
      if (goal.site !== "smelt" || !ctx.patchless[resource]) return undefined
      // B399 (rx8 seed 3891760): no patch is left to put a drill on, but the depot may hold the ore: a lone furnace near
      // the hub, fed by hand (`feedSmelt`), once the depot holds the ore for one product.
      const s = HF.smeltOf(ctx.brain.catalog, resource)
      if (s === undefined) return undefined
      if ((ctx.depotStock[s.raw] ?? 0) < s.per) {
        ctx.waiting.push(`no ${s.raw} in stock for a hand-fed furnace`)
        return undefined
      }
      const catalog = ctx.brain.catalog
      const others = otherClaims(ctx.faction.name, ctx.faction.surface)
      const spot = HF.handFedSpot(ctx.surface, ctx.force, catalog.furnace, ctx.brain.hub ?? ctx.brain.base, DEPOT_SEARCH_RADIUS, (x, y) => ctx.brain.reserved[tkey(x, y)] === true || claimed(others, tkey(x, y)) || keyActive(ctx, `res:${x},${y}`))
      if (spot === undefined) {
        ctx.waiting.push(`no spot for a hand-fed ${s.product} furnace`)
        return undefined
      }
      const site = createSite(ctx, "smelt", [partAt(catalog.furnace, catalog.furnaceItem, spot, defines.direction.north, false)], resource)
      if (site !== undefined) log(`[rival-engineers] faction ${ctx.faction.name}: site ${site.id}: a hand-fed furnace for ${s.product} at ${spot.x},${spot.y} (no placeable ${resource} patch in the home zone; ${ctx.depotStock[s.raw]} ${s.raw} in stock)`)
      return site
    }
    const parts = findSiteSpot(ctx, patch, goal.site)
    if (parts) return createSite(ctx, goal.site, parts, resource, patch.id)
    ctx.brain.badPatches[patch.id] = true
  }
  return undefined
}

/** H7: no usable patch of `resource` is known: explore a ring farther out, like a player going to look. */
function exploreFarther(ctx: Ctx, resource: string): void {
  const brain = ctx.brain
  if (brain.rescanAt !== undefined) {
    ctx.waiting.push(`exploring for ${resource}`)
    return
  }
  if (brain.exploreRadius >= ctx.config.scanRadius * EXPLORE_MAX) {
    ctx.waiting.push(`no ${resource} within ${brain.exploreRadius} tiles`)
    ctx.patchless[resource] = true
    return
  }
  brain.exploreRadius += EXPLORE_STEP
  // Generated synchronously (one hitch per step) so the rescan never sees half-generated chunks.
  exploreNow(ctx.surface, brain.hub ?? brain.base, brain.exploreRadius)
  brain.rescanAt = ctx.tick + 1
  ctx.waiting.push(`exploring for ${resource}`)
  log(`[rival-engineers] faction ${ctx.faction.name}: no ${resource} known, exploring to ${brain.exploreRadius} tiles`)
}

// ---------------------------------------------------------------------------------------------------
// Stock and demand

function addInv(into: Record<string, number>, inv: LuaInventory | undefined): void {
  if (!inv) return
  for (const e of inv.get_contents()) into[e.name] = (into[e.name] ?? 0) + e.count
}

function countStock(ctx: Ctx): void {
  for (const chest of ctx.faction.stockpiles) if (chest.valid) addInv(ctx.stock, chest.get_inventory(defines.inventory.chest) ?? undefined)
  const loadout = LD.parseLoadout(ctx.config.crewEquipment)
  for (const id of ctx.faction.crew) {
    const m = storage.crew[id]
    if (m.dead || !m.character.valid) continue
    const own: Record<string, number> = {}
    addInv(own, m.character.get_main_inventory() ?? undefined)
    // Review fix (D82 b): what a member carries for itself (robots for its roboport) is no one else's stock.
    const carried = LD.carryAllowance(loadout, wornBy(m.character, loadout))
    const vc = LD.vehicleCarry(ctx.config.crewVehicle, ctx.config.crewVehicleFuel, ctx.config.crewVehicleFuelCount, (own[ctx.config.crewVehicle] ?? 0) > 0 || m.character.vehicle?.name === ctx.config.crewVehicle)
    for (const item in vc) carried[item] = (carried[item] ?? 0) + vc[item]
    for (const item in carried) if (own[item] !== undefined) own[item] = math.max(0, own[item] - carried[item])
    if (ctx.depot) {
      for (const item in own) ctx.stock[item] = (ctx.stock[item] ?? 0) + own[item]
      continue
    }
    // Without a depot, items in different pockets can't be pooled: count what the best-stocked member has.
    for (const item in own) ctx.stock[item] = math.max(ctx.stock[item] ?? 0, own[item])
  }
  for (const item in ctx.stock) ctx.depotStock[item] = ctx.stock[item]
  // B32: what the supply points hold is stock too: the crew takes it from there when a job needs it.
  const supply = SUP.supplyStock(ctx.faction, ctx.config.supplyMinTake)
  for (const item in supply) ctx.stock[item] = (ctx.stock[item] ?? 0) + supply[item]
}

function addDemand(ctx: Ctx, item: string, count: number): void {
  if (count <= 0) return
  if (ctx.demand[item] === undefined) {
    ctx.demand[item] = 0
    ctx.order.push(item)
  }
  ctx.demand[item] += count
}

function addPending(ctx: Ctx, item: string, count: number): void {
  ctx.pending[item] = (ctx.pending[item] ?? 0) + count
}

/** B38: a job feeding depot ore into a bootstrap furnace (`maintain`; B399: a building material's ore, `feedSmelt`); not furnace fuel. */
function isOreFeed(ctx: Ctx, p: JobPayload): boolean {
  if (p.kind !== "fuel" || p.item === ctx.brain.catalog.fuel || p.target === undefined || !p.target.valid || p.target.type !== "furnace") return false
  return ctx.brain.catalog.smelts[p.item] !== undefined || HF.isMaterialRaw(ctx.brain.catalog, p.item)
}

/** Demand and pending output from every active job. */
function scanJobs(ctx: Ctx): void {
  const board = ctx.faction.board
  const goals = storage.factories?.[ctx.faction.name]?.goals ?? []
  const forCuts = CP.partsAsked(ctx.faction, (id) => goals.some((g) => g.status === "building" && (g.id === id || g.plan === id)), ctx.stock)
  for (const m of forCuts) addDemand(ctx, m.item, m.count)
  // P87: an upgrade's parts are made before it starts.
  const swaps = FRP.upgradeParts(ctx.faction.name)
  for (const item of Object.keys(swaps).sort()) addDemand(ctx, item, swaps[item])
  for (const id of board.active) {
    const job = board.jobs[id]
    const p = job.payload
    switch (p.kind) {
      case "craft":
        if (p.item) addPending(ctx, p.item, p.count * craftYield(p.recipe, p.item))
        break
      case "gather":
        if (p.deliverTo && p.deliverTo.valid && p.deliverTo.type === "furnace") ctx.oreInbound[p.item] = (ctx.oreInbound[p.item] ?? 0) + p.count
        else addPending(ctx, p.item, p.count)
        if (p.target.valid && p.target.type === "tree") ctx.woodGathers++
        else ctx.gathers++
        break
      case "transfer":
        addPending(ctx, p.item, p.count)
        break
      case "fuel":
        if (p.item !== ctx.brain.catalog.fuel) ctx.oreInbound[p.item] = (ctx.oreInbound[p.item] ?? 0) + p.count
        break
    }
    if (p.kind === "haul" || p.kind === "deposit" || p.kind === "transfer") continue
    // B38: a feed moves ore the depot already holds into a furnace; as demand it sent the crew hand-mining ore for it.
    if (isOreFeed(ctx, p)) continue
    for (const m of job.materials) addDemand(ctx, m.item, m.count)
  }
  for (const m of forCuts) ctx.itemRank[m.item] = CP.PARTS_RANK
  rankItems(ctx)
}

/** P95: the parts of the highest-ranked builds are asked for, and so crafted and given stock, first. */
function rankItems(ctx: Ctx): void {
  const board = ctx.faction.board
  const raise = (item: string, rank: number): void => {
    ctx.itemRank[item] = math.max(ctx.itemRank[item] ?? 0, rank)
  }
  for (const id of board.active) {
    const job = board.jobs[id]
    const k = job.payload.kind
    if (k !== "place" && k !== "upgrade" && k !== "fill") continue
    for (const m of job.materials) raise(m.item, job.priority)
  }
  // A craft already on the board passes the rank of what it makes on to its materials, until none rises (review: a part's
  // craft may stand before the craft that needs it), and takes it itself.
  const crafts = board.active.map((id) => board.jobs[id]).filter((job) => job.payload.kind === "craft")
  for (let changed = true; changed; ) {
    changed = false
    for (const job of crafts) {
      const rank = ctx.itemRank[(job.payload as { item: string }).item]
      if (rank === undefined) continue
      for (const m of job.materials) {
        if ((ctx.itemRank[m.item] ?? 0) >= rank) continue
        ctx.itemRank[m.item] = rank
        changed = true
      }
    }
  }
  for (const job of crafts) {
    const bonus = partBonus(ctx.itemRank[(job.payload as { item: string }).item], ctx.config.factoryBuildPriority)
    if (job.status === "open" && bonus > 0) job.priority = math.max(job.priority, PRIORITY.craft + bonus)
  }
  const place: Record<string, number> = {}
  for (let i = 0; i < ctx.order.length; i++) place[ctx.order[i]] = i
  const by = (item: string): number => partBonus(ctx.itemRank[item], ctx.config.factoryBuildPriority)
  ctx.order.sort((a, b) => (by(a) !== by(b) ? by(b) - by(a) : place[a] - place[b]))
}

function keyActive(ctx: Ctx, key: string): boolean {
  return keyTaken(ctx.brain, ctx.faction.board.jobs, key, ctx.tick)
}

function addKeyed(ctx: Ctx, key: string, spec: JobSpec<JobPayload>): CrewJob {
  const job = addJob(ctx.faction.board, spec, ctx.tick)
  ctx.brain.jobKeys[key] = job.id
  return job
}

// ---------------------------------------------------------------------------------------------------
// Maintenance (H5)

function fuelCount(ctx: Ctx, entity: LuaEntity, minutes: number): number {
  const fuelValue = prototypes.item[ctx.brain.catalog.fuel].fuel_value
  const perTick = entity.prototype.get_max_energy_usage() ?? 0
  return math.max(1, math.ceil((minutes * 3600 * perTick) / fuelValue))
}

function maintain(ctx: Ctx): void {
  const fuel = ctx.brain.catalog.fuel
  for (const site of ctx.brain.sites) {
    if (site.status === "retired") {
      // D43: pick up what is left of a replaced site (re-added after a replan dropped the jobs).
      for (const part of site.parts) {
        const e = part.built
        if (!e || !e.valid) continue
        const key = `retire:${e.unit_number}`
        if (keyActive(ctx, key)) continue
        const job = addKeyed(ctx, key, { kind: "clear", pos: e.position, priority: PRIORITY_RETIRE, payload: { kind: "clear", target: e } })
        // M7d.5: a deconstruction order, as for every removal once the faction has a roboport network.
        if (hasNetwork(ctx.faction, e.surface.name)) orderRemoval(ctx.faction, job.id, job.payload as Extract<JobPayload, { kind: "clear" }>)
      }
      continue
    }
    if (site.status === "failed") continue
    for (const part of site.parts) {
      const e = part.built
      if (!e || !e.valid || !part.burner) continue
      const key = `fuel:${e.unit_number}`
      const have = e.get_fuel_inventory()?.get_item_count(fuel) ?? 0
      // Pair drills fuel each other: they only need a first load.
      const low = site.kind === "pair" ? 1 : fuelCount(ctx, e, FUEL_LOW_MINUTES)
      if (have >= low || keyActive(ctx, key)) continue
      const top = site.kind === "pair" ? 5 : fuelCount(ctx, e, FUEL_TOP_MINUTES)
      const count = math.min(top - have, prototypes.item[fuel].stack_size)
      addKeyed(ctx, key, {
        kind: "fuel",
        pos: e.position,
        materials: [{ item: fuel, count }],
        priority: PRIORITY.fuel,
        payload: { kind: "fuel", item: fuel, count, target: e, partial: true },
      })
      addDemand(ctx, fuel, count)
    }
  }
  if (ctx.brain.sites.length > 0) addDemand(ctx, fuel, FUEL_BUFFER)
  if (!ctx.depot) return
  // Ore sitting in the depot (leftovers of hand-mining) goes into furnaces of its kind. B38: only the ore no open feed has
  // claimed yet (feeds beyond what the depot holds are cancelled), never into a furnace whose output is full, and a feed
  // is no demand (it used to send the crew hand-mining ore to fill the feeds it had just over-booked).
  const catalog = ctx.brain.catalog
  const feeds: Record<string, number[]> = {}
  const claimedOre: Record<string, number> = {}
  for (const id of ctx.faction.board.active) {
    const job = ctx.faction.board.jobs[id]
    const p = job.payload
    if (!isOreFeed(ctx, p) || p.kind !== "fuel") continue
    claimedOre[p.item] = (claimedOre[p.item] ?? 0) + p.count
    if (job.status === "open") (feeds[p.item] ??= []).push(id)
  }
  // B399: a building material's ore is fed on demand (`feedSmelt`), never as leftovers, but its feeds are cancelled alike.
  const ores: string[] = []
  for (const ore in catalog.smelts) ores.push(ore)
  for (const ore in claimedOre) if (catalog.smelts[ore] === undefined) ores.push(ore)
  for (const ore of ores) {
    const inDepot = ctx.depotStock[ore] ?? 0
    let claimed = claimedOre[ore] ?? 0
    for (const id of [...(feeds[ore] ?? [])].reverse()) {
      if (claimed <= inDepot) break
      const p = ctx.faction.board.jobs[id].payload
      if (p.kind === "fuel") claimed -= p.count
      failJob(ctx.faction.board, id, "feed: the depot no longer holds the ore", ctx.tick)
    }
    const free = inDepot - claimed
    if (free <= 0 || catalog.smelts[ore] === undefined) continue
    for (const furnace of furnacesFor(ctx, ore)) {
      const key = `feed:${furnace.unit_number}`
      if (keyActive(ctx, key)) continue
      if (furnace.status === defines.entity_status.full_output) continue
      const room = sourceRoom(furnace, ore)
      if (room < 5) continue
      const count = math.min(room, free)
      addKeyed(ctx, key, {
        kind: "fuel",
        pos: furnace.position,
        materials: [{ item: ore, count }],
        priority: PRIORITY.feed,
        payload: { kind: "fuel", item: ore, count, target: furnace, partial: true },
      })
      ctx.oreInbound[ore] = (ctx.oreInbound[ore] ?? 0) + count
      break
    }
  }
}

/** Built furnaces of smelt sites on the resource yielding `ore`, emptiest source first. */
function furnacesFor(ctx: Ctx, ore: string): LuaEntity[] {
  const out: { e: LuaEntity; n: number }[] = []
  for (const site of ctx.brain.sites) {
    if (site.kind !== "smelt" || site.status === "failed" || site.status === "retired" || !site.resource) continue
    if (prototypes.entity[site.resource].mineable_properties.products?.[0]?.name !== ore) continue
    for (const part of site.parts) {
      const e = part.built
      if (e && e.valid && e.type === "furnace") out.push({ e, n: e.get_inventory(defines.inventory.furnace_source)!.get_item_count(ore) })
    }
  }
  out.sort((a, b) => (a.n !== b.n ? a.n - b.n : a.e.unit_number! - b.e.unit_number!))
  const list: LuaEntity[] = []
  for (const o of out) list.push(o.e)
  return list
}

function sourceRoom(furnace: LuaEntity, ore: string): number {
  const inv = furnace.get_inventory(defines.inventory.furnace_source)!
  const stack = prototypes.item[ore].stack_size
  for (const e of inv.get_contents()) if (e.name !== ore) return 0
  return stack - inv.get_item_count(ore)
}

/**
 * B32: the supply points the crew may take from when a job needs an item (`jobs/supply.ts`), registered every think:
 * the factory's chest-out ports (mall and temporary cells), module buffer chests, then the bootstrap sites' furnace
 * outputs, chest-site chests and pair drills' surplus coal. Only those within `supply-radius` of the hub (0 = any).
 * Stockpiles are not listed (the crew counts them anyway). Replaces B17's collect transfers to the depot.
 */
function registerSupplies(ctx: Ctx): void {
  const points: SupplyPoint[] = []
  const seen: Record<number, boolean> = {}
  for (const chest of ctx.faction.stockpiles) if (chest.valid) seen[chest.unit_number!] = true
  const hub = ctx.brain.hub ?? ctx.brain.base
  const radius = ctx.config.supplyRadius
  const add = (entity: LuaEntity, inventory: defines.inventory, kind: SupplyKind, item?: string, keep?: number): void => {
    if (!entity.valid || entity.unit_number === undefined || seen[entity.unit_number]) return
    if (radius > 0 && positionDistance(entity.position, hub) > radius) return
    seen[entity.unit_number] = true
    points.push({ entity, inventory, item, keep, kind })
  }
  for (const c of FRP.supplyChests(ctx.faction.name)) {
    if (c.mall !== undefined) FRP.limitMallChest(ctx.faction.name, c.entity, c.mall, c.share)
    add(c.entity, defines.inventory.chest, c.temp ? "temp-out" : c.stock ? "stock-out" : "chest-out")
  }
  // B36: buffers of modules the planner stamped were never registered; register any built one that is missing.
  FRP.repairBuffers(ctx.faction.name)
  // D98 (user, in-session 2026-12-07): a production module's buffer is the crew's last resort for its item.
  for (const chest of BUF.bufferChests(ctx.faction.force)) add(chest, defines.inventory.chest, BUF.bufferFeedsProduction(chest) ? "buffer-prod" : "buffer")
  const fuel = ctx.brain.catalog.fuel
  for (const site of ctx.brain.sites) {
    if (site.status === "failed" || site.status === "retired") continue
    for (const part of site.parts) {
      const e = part.built
      if (!e || !e.valid) continue
      if (site.kind === "smelt" && e.type === "furnace") add(e, defines.inventory.furnace_result, "furnace")
      else if (site.kind === "chest" && e.type === "container") add(e, defines.inventory.chest, "chest-site")
      else if (site.kind === "pair" && e.type === "mining-drill") add(e, defines.inventory.fuel, "pair", fuel, PAIR_KEEP)
    }
  }
  // B579 (user, in-session 2026-12-27: "20 Sounds good"): the output of any module's machine, finished or not, as the last resort: the
  // crew takes it when nothing above has the item. Before, five rules said which machines, each from one long wait: steel
  // from a smelter still being built (B134, 44 game-min), engine units from full assemblers (M7c.8, 85 game-min), steel
  // from a finished smelter (B197). An item the crew can hand-craft from what those sources hold is crafted.
  SUP.setSupplies(ctx.faction, points)
  // What the crew would take of it (review): not what others have claimed, nor a heap too small to fetch.
  const held: Record<string, number> = {}
  for (const h of SUP.takeable(ctx.faction, ctx.config.supplyMinTake)) held[h.item] = (held[h.item] ?? 0) + h.amount
  const machines: Record<string, { amount: number; unit: number; entity: LuaEntity; inventory: defines.inventory; kind: SupplyKind }[]> = {}
  const offer = (entity: LuaEntity, inventory: defines.inventory, kind: SupplyKind): void => {
    if (!entity.valid || entity.unit_number === undefined || seen[entity.unit_number]) return
    if (radius > 0 && positionDistance(entity.position, hub) > radius) return
    for (const it of entity.get_inventory(inventory)?.get_contents() ?? []) (machines[it.name] ??= []).push({ amount: it.count, unit: entity.unit_number, entity, inventory, kind })
  }
  for (const e of FRP.moduleFurnaces(ctx.faction.name)) offer(e, defines.inventory.furnace_result, "module-furnace")
  for (const e of FRP.moduleAssemblers(ctx.faction.name)) offer(e, defines.inventory.crafter_output, "module-out")
  const byHand = (item: string): { makes: number; needs: { item: string; count: number }[] } | undefined => {
    const r = handRecipe(ctx.force, item)
    if (r === undefined || !r.enabled) return undefined
    return { makes: productAmount(r.recipe, item), needs: r.recipe.ingredients.map((i) => ({ item: i.name, count: i.amount })) }
  }
  for (const item of Object.keys(machines).sort()) {
    if (TR.craftableFrom(item, 1, { ...held }, byHand)) continue
    // No more than the whole crew can use at once: a stack each.
    const enough = (prototypes.item[item]?.stack_size ?? 1) * ctx.faction.crew.length
    for (const m of TR.offered(machines[item], enough)) points.push({ entity: m.entity, inventory: m.inventory, item, kind: m.kind })
  }
  // P74 (c): the steam fuel reserve (own belts and chests holding fuel) while a dead steam block waits for its restart.
  for (const r of FRP.reservePoints(ctx.faction.name, fuel)) add(r.entity, defines.inventory.chest, r.kind, r.item)
  SUP.setSupplies(ctx.faction, points)
}

// ---------------------------------------------------------------------------------------------------
// Reconcile (H4)

function reconcile(ctx: Ctx): void {
  // D61: the materials of pole crafts already on the board are power materials too (a craft job in progress counts as
  // pending, so `craft` is not called for it again).
  for (const id of ctx.faction.board.active) {
    const j = ctx.faction.board.jobs[id]
    if (j.payload.kind !== "craft" || j.payload.item === undefined) continue
    if (prototypes.item[j.payload.item]?.place_result?.type !== "electric-pole") continue
    for (const m of j.materials) ctx.powerItems[m.item] = true
  }
  // Item goals among the active window are demand too.
  let active = 0
  for (const goal of ctx.brain.goals) {
    if (goal.done) continue
    if (active++ >= SITE_WINDOW) break
    if (goal.kind === "items") {
      const names: string[] = []
      for (const item in goal.items) names.push(item)
      names.sort()
      for (const item of names) addDemand(ctx, item, goal.items[item])
    }
  }
  // The order grows while we go: a craft adds its raw materials.
  for (let i = 0; i < ctx.order.length; i++) {
    const item = ctx.order[i]
    const short = ctx.demand[item] - (ctx.stock[item] ?? 0) - (ctx.pending[item] ?? 0)
    if (short <= 0) continue
    ctx.shortfalls[item] = { demand: ctx.demand[item], stock: ctx.stock[item] ?? 0, pending: ctx.pending[item] ?? 0, action: "?" }
    produce(ctx, item, short)
  }
  // D61: gathers already open for a pole's material move up too (they count as pending, so no new ones were added).
  const board = ctx.faction.board
  for (const id of board.active) {
    const j = board.jobs[id]
    if (j.status === "open" && j.payload.kind === "gather" && (ctx.powerItems[j.payload.item] || ctx.itemRank[j.payload.item] !== undefined)) j.priority = math.max(j.priority, gatherPriority(ctx, j.payload.item))
  }
}

/**
 * M7c.8 (seed 11: the blue chain's oil refineries need 10 stone bricks each, and nothing made bricks): whether a smelt
 * site on `resource` exists or is queued; queues one (in front of the open goals, like a depot) when neither. Its drill
 * feeds its furnace, whose output is a supply point.
 */
function brickSite(ctx: Ctx, resource: string): boolean {
  const brain = ctx.brain
  for (const g of brain.goals) if (g.kind === "site" && g.site === "smelt" && g.resource === resource) {
    const site = siteById(brain, g.siteId)
    if (!g.done || (site !== undefined && site.status === "built")) return true
  }
  // A goal whose site failed or was retired: queue a new one.
  let first = 0
  while (first < brain.goals.length && brain.goals[first].done) first++
  brain.goals.splice(first, 0, { kind: "site", site: "smelt", resource })
  log(`[rival-engineers] faction ${ctx.faction.name}: smelt site goal for ${resource} (a building material: ${resource} smelts into one)`)
  return true
}

/**
 * B399: feeds ore the depot holds (beyond the feeds already open) into the built furnaces smelting it, up to the ore
 * `short` products take, counting what is already on its way (open feeds and gathers, the furnaces' sources). Returns that inbound and
 * the ore still missing.
 */
function feedSmelt(ctx: Ctx, s: { raw: string; product: string; per: number }, short: number): { inbound: number; need: number } {
  const raw = s.raw
  const furnaces = furnacesFor(ctx, raw)
  let inbound = ctx.oreInbound[raw] ?? 0
  const counted = SUP.supplyHoldings(ctx.faction, ctx.config.supplyMinTake).filter((h) => h.item === s.product)
  for (const f of furnaces) {
    inbound += f.get_inventory(defines.inventory.furnace_source)!.get_item_count(raw)
    // Review (B399): products the stock does not count yet are on their way too, as the ore they took: one in the
    // making, and a result too small for the crew to fetch (`supplyHoldings`).
    const made = f.get_inventory(defines.inventory.furnace_result)!.get_item_count(s.product)
    let stocked = 0
    for (const h of counted) if (h.entity === f) stocked += h.amount
    inbound += (math.max(0, made - stocked) + (f.is_crafting() ? 1 : 0)) * s.per
  }
  let need = math.ceil(short * s.per) - inbound
  let free = (ctx.depotStock[raw] ?? 0) - (ctx.oreInbound[raw] ?? 0)
  for (const furnace of furnaces) {
    if (need <= 0 || free <= 0) break
    const key = `feed:${furnace.unit_number}`
    if (keyActive(ctx, key) || furnace.status === defines.entity_status.full_output) continue
    const count = math.min(sourceRoom(furnace, raw), need, free)
    if (count <= 0) continue
    addKeyed(ctx, key, {
      kind: "fuel",
      pos: furnace.position,
      materials: [{ item: raw, count }],
      priority: PRIORITY.feed,
      payload: { kind: "fuel", item: raw, count, target: furnace, partial: true },
    })
    ctx.oreInbound[raw] = (ctx.oreInbound[raw] ?? 0) + count
    inbound += count
    need -= count
    free -= count
  }
  return { inbound, need }
}

/**
 * Items the crew never hand-crafts (user, 2026-12-27: "robots don't need to be handcrafted as a priority, waste of time.
 * Let them only be automated"): construction robots. The robot row makes them.
 */
function machineOnly(item: string): boolean {
  return prototypes.item[item]?.place_result?.type === "construction-robot"
}

function produce(ctx: Ctx, item: string, short: number): void {
  const note = (action: string): void => {
    const f = ctx.shortfalls[item]
    if (f !== undefined) f.action = action
  }
  if (machineOnly(item)) {
    ctx.waiting.push(`${item}: only machines make it`)
    return note("left to its stock row")
  }
  // 1. B32: what the supply points hold is already in the stock (the crew takes it from there). 1b. D38: a temporary factory makes it: count what it will make within the wait, feed it what it lacks.
  const before = short
  short = feedTempCells(ctx, item, short)
  if (short <= 0) return note(`temp cells cover ${before}`)
  // 1c. B185 (user, 2026-11-11): a built stock row makes it; the crew waits for the row's buffer instead of hand-crafting.
  if (FRP.stockRowWaits(ctx.faction.name, item, short)) {
    ctx.waiting.push(`${item}: made by its stock row`)
    return note(`stock row makes ${short}`)
  }
  // 2. Hand-craft. A locked recipe is only a fallback: Space Age's scrap-recycling also produces raw items such as
  // coal, but a coal patch the crew can mine is a better source than an unresearched recipe.
  let lockedRecipe: string | undefined
  const hr = handRecipe(ctx.force, item)
  if (hr) {
    if (hr.enabled) {
      craft(ctx, item, hr.recipe.name, short)
      return note(`hand-craft ${short}`)
    }
    lockedRecipe = hr.recipe.name
  }
  // 3. Smelt: plates come from furnaces; hand-mine ore into them if what is on its way is not enough.
  const catalog = ctx.brain.catalog
  // 3a. M7c.8: a building material made in a furnace (stone-brick): a smelt site on its resource makes it.
  // A catalog saved before M7c.8 has no `materialSmelts`: rebuild it once from the same resources (deterministic).
  catalog.materialSmelts ??= buildCatalog(ctx.force, requiredResources(getConfig())).materialSmelts ?? {}
  const material = catalog.materialSmelts[item]
  if (material !== undefined) {
    if (SS.selfSupplied(ctx.brain, "smelt", material)) {
      ctx.waiting.push(`${item}: the factory makes it`)
      return note("the factory makes it (P88)")
    }
    brickSite(ctx, material)
    // B399: the ore in stock goes into the furnaces making it (a hand-fed one where no patch was left), as for plates.
    const s = HF.smeltOf(catalog, material)
    if (s === undefined) return note(`smelt site for ${item} on ${material}`)
    const fed = feedSmelt(ctx, s, short)
    if (fed.need <= 0) return note(`smelt: ${fed.inbound} ${s.raw} on its way into furnaces`)
    const furnaces = furnacesFor(ctx, s.raw).filter((f) => f.status !== defines.entity_status.full_output)
    if (furnaces.length > 0 && canGather(ctx, s.raw)) {
      gather(ctx, s.raw, fed.need, furnaces[0])
      return note(`smelt: hand-mine ${fed.need} ${s.raw} (${fed.inbound} on its way)`)
    }
    // Neither a site nor a patch for one, and no ore in stock to hand-feed: the factory's no-source stock row is the way.
    if (ctx.patchless[material] && (ctx.depotStock[s.raw] ?? 0) < s.per) {
      ctx.waiting.push(`no ${s.raw} for ${item}`)
      return note(NO_SOURCE)
    }
    return note(`smelt site for ${item} on ${material}`)
  }
  const ore = catalog.oreOf[item]
  if (ore !== undefined) {
    // P88: with the starter furnaces gone the crew waits for the factory's; if that stops for good, one is built again.
    const patch = ctx.brain.patches.find((p) => p.product === ore)
    if (patch !== undefined && SS.selfSupplied(ctx.brain, "smelt", patch.name)) {
      ctx.waiting.push(`${item}: the factory makes it`)
      return note("the factory makes it (P88)")
    }
    if (patch !== undefined && furnacesFor(ctx, ore).length === 0) brickSite(ctx, patch.name)
    let inbound = ctx.oreInbound[ore] ?? 0
    for (const f of furnacesFor(ctx, ore)) inbound += f.get_inventory(defines.inventory.furnace_source)!.get_item_count(ore)
    inbound += ctx.depotStock[ore] ?? 0
    const need = short - inbound
    if (need <= 0) return note(`smelt: ${inbound} ${ore} on its way`)
    // B38: never into a furnace whose output is full (it won't smelt until the plates are taken).
    const furnaces = furnacesFor(ctx, ore).filter((f) => f.status !== defines.entity_status.full_output)
    const into = furnaces.length > 0 ? furnaces[0] : ctx.depot
    if (furnaces.length === 0) ctx.waiting.push(`no furnace for ${ore}`)
    gather(ctx, ore, need, into)
    return note(`smelt: hand-mine ${need} ${ore} (${inbound} on its way)`)
  }
  // 4. Hand-mine a resource or cut trees. If there is no raw source, a locked hand recipe is the only known way.
  if (lockedRecipe !== undefined && !canGather(ctx, item)) {
    ctx.waiting.push(`recipe ${lockedRecipe} locked`)
    return note("recipe locked")
  }
  gather(ctx, item, short, ctx.depot)
  note(canGather(ctx, item) ? `gather ${short}` : NO_SOURCE)
}

/**
 * D38: temporary factory cells making `item` (strategy/small-factories.ts). What a cell holds (input chest and machine) and what
 * the crew is bringing it will come out: the economy counts up to `bootstrap-factory-wait-seconds` of the cell's output as
 * on its way. A cell is fed from the depot's **surplus** only (ingredients in stock beyond what the active jobs need),
 * so the economy never waits on a chain of cells (belts on gears on plates): what the cells can't cover from stock now
 * is hand-crafted. Returns what is still short.
 */
function feedTempCells(ctx: Ctx, item: string, short: number): number {
  const cells = FRP.tempCells(ctx.faction.name, item)
  if (cells.length === 0) return short
  const wait = ctx.config.bootstrapFactoryWaitSeconds
  for (const cell of cells) {
    if (short <= 0) break
    const m = cell.machine
    // A cell without power makes nothing: don't wait for it.
    if (m === undefined || !m.valid || m.status === defines.entity_status.no_power || m.to_be_deconstructed()) continue
    const recipe = prototypes.recipe[cell.recipe]
    const per = craftYield(cell.recipe, item)
    const cap = math.max(per, math.floor(cell.rate * wait))
    const inv = m.get_inventory(defines.inventory.crafter_input)
    const have: Record<string, number> = {}
    let queued = math.huge
    let coming = math.huge
    let feeding = false
    for (const ing of recipe.ingredients) {
      const n = cell.input.get_item_count(ing.name) + (inv?.get_item_count(ing.name) ?? 0)
      let inflight = 0
      const key = `tempfeed:${cell.input.unit_number}:${ing.name}`
      if (keyActive(ctx, key)) {
        feeding = true
        // B466 (br40 seed 8033112, crash at 0.56 h): a key also stays taken for a while after its job failed on an
        // unreachable target (B82); it names no job then, so nothing is on its way.
        const job = ctx.faction.board.jobs[ctx.brain.jobKeys[key] ?? -1]
        if (job !== undefined && job.payload.kind === "fuel") inflight = job.payload.count
      }
      have[ing.name] = n
      queued = math.min(queued, math.floor(n / ing.amount))
      coming = math.min(coming, math.floor((n + inflight) / ing.amount))
    }
    if (queued === math.huge) continue
    // What it holds and what the crew is bringing it (fed from surplus, so it is in stock) will come out.
    short -= math.min(coming * per, cap)
    if (short <= 0 || feeding) continue
    // Fill it up to `cap` of output from the depot's surplus.
    let crafts = math.floor((cap - queued * per) / per)
    for (const ing of recipe.ingredients) {
      const surplus = (ctx.stock[ing.name] ?? 0) - (ctx.demand[ing.name] ?? 0)
      crafts = math.min(crafts, math.floor((surplus + have[ing.name] - queued * ing.amount) / ing.amount))
    }
    if (crafts < 1) continue
    short -= crafts * per
    for (const ing of recipe.ingredients) {
      const add = (queued + crafts) * ing.amount - have[ing.name]
      if (add <= 0) continue
      addKeyed(ctx, `tempfeed:${cell.input.unit_number}:${ing.name}`, {
        kind: "fuel",
        pos: cell.input.position,
        materials: [{ item: ing.name, count: add }],
        priority: PRIORITY.feed,
        payload: { kind: "fuel", item: ing.name, count: add, target: cell.input, partial: true },
      })
      addDemand(ctx, ing.name, add)
    }
  }
  return short
}

/**
 * B18: keep temporary cells stocked **proactively** (every think): top each built cell's input chest up to the same
 * buffer the on-demand feed uses (`bootstrap-factory-wait-seconds` of output), from the depot's surplus, so the
 * cell's output chest builds a buffer that serves any later request without waiting for one. Each ingredient is one
 * keyed job - the same `tempfeed:` keys the on-demand feed uses, so the two never double-book; the configured
 * priority decides how the refills compete with other work (0 = never stock proactively). What the cell holds counts,
 * and an ingredient with a refill in flight waits for it, so a buffer arrives in chunks across thinks without
 * over-reserving.
 */
function topUpTempCells(ctx: Ctx): void {
  const priority = ctx.config.bootstrapTempCellFeedPriority
  if (priority <= 0) return
  const cells = FRP.tempCells(ctx.faction.name)
  if (cells.length === 0) return
  const wait = ctx.config.bootstrapFactoryWaitSeconds
  for (const cell of cells) {
    const m = cell.machine
    // A cell without power makes nothing: don't stock what won't run.
    if (m === undefined || !m.valid || m.status === defines.entity_status.no_power || m.to_be_deconstructed()) continue
    const recipe = prototypes.recipe[cell.recipe]
    const per = craftYield(cell.recipe, cell.item)
    const cap = math.max(per, math.floor(cell.rate * wait))
    const inv = m.get_inventory(defines.inventory.crafter_input)
    // B36: the buffer is the output chest. A cell whose output already holds `cap` products is stocked: topping it up
    // further only piles up its product and eats the ingredients other cells need (seed 11: the belt cell took every
    // gear while 218 belts sat in its chest, and the red-science cell never got one).
    const room = cap - cell.output.get_item_count(cell.item)
    if (room <= 0) continue
    const crafts = math.ceil(room / per)
    for (const ing of recipe.ingredients) {
      const key = `tempfeed:${cell.input.unit_number}:${ing.name}`
      // One job per key: the next chunk is queued once the refill in flight is done. Adding another while it was open
      // re-pointed the key and orphaned the first job (still on the board, its materials still demand, no longer
      // counted as in flight): seed 11 piled up ~800 one-item refills by game-minute 30 (M7c.7).
      if (keyActive(ctx, key)) continue
      const have = cell.input.get_item_count(ing.name) + (inv?.get_item_count(ing.name) ?? 0)
      const add = math.max(0, math.min(crafts * ing.amount - have, (ctx.stock[ing.name] ?? 0) - (ctx.demand[ing.name] ?? 0)))
      if (add <= 0) continue
      addKeyed(ctx, key, {
        kind: "fuel",
        pos: cell.input.position,
        materials: [{ item: ing.name, count: add }],
        priority,
        payload: { kind: "fuel", item: ing.name, count: add, target: cell.input, partial: true },
      })
      addDemand(ctx, ing.name, add)
    }
  }
}

function craft(ctx: Ctx, item: string, recipeName: string, short: number): void {
  const recipe = prototypes.recipe[recipeName]
  const per = craftYield(recipeName, item)
  let crafts = math.ceil(short / per)
  // B227: intermediates the faction holds beyond what other jobs already asked for are used, not crafted again.
  const have: Record<string, number> = {}
  for (const k in ctx.stock) have[k] = math.max(0, ctx.stock[k] - (ctx.demand[k] ?? 0))
  const oneHave: Record<string, number> = {}
  for (const k in have) oneHave[k] = have[k]
  const one = expandRecipe(ctx.force, recipe, 1, undefined, 0, oneHave)
  if (one.locked.length > 0) {
    ctx.waiting.push(`recipe ${one.locked[0]} locked`)
    return
  }
  let rawPer = 0
  for (const r in one.raw) rawPer += one.raw[r]
  // A job is claimed only with all its materials: size chunks to what the stock holds of each raw item (at least one
  // craft), or one big job on a scarce item (30 wood for small poles) would never start.
  let affordable = math.huge
  for (const r in one.raw) affordable = math.min(affordable, math.floor(math.max(0, ctx.stock[r] ?? 0) / one.raw[r]))
  const chunk = math.max(1, math.min(math.floor(CRAFT_CHUNK_RAW / math.max(1, rawPer)), affordable))
  // B54 (user decision 2026-10-21): poles for a power network are crafted first, like their place jobs.
  const placed = prototypes.item[item]?.place_result
  const power = placed?.type === "electric-pole"
  const priority = power ? math.max(PRIORITY.craft, ctx.config.factoryPowerBuildPriority) : PRIORITY.craft + partBonus(ctx.itemRank[item], ctx.config.factoryBuildPriority)
  // ...and so is what they are made of (B54: the poles waited 25 game-min on wood gathered at priority 20).
  if (power) for (const r in one.raw) ctx.powerItems[r] = true
  while (crafts > 0) {
    const n = math.min(chunk, crafts)
    crafts -= n
    const exp = expandRecipe(ctx.force, recipe, n, undefined, 0, have)
    const materials: ItemCount[] = []
    const names: string[] = []
    for (const r in exp.raw) names.push(r)
    names.sort()
    for (const r of names) materials.push({ item: r, count: exp.raw[r] })
    if (ctx.itemRank[item] !== undefined) for (const r of names) ctx.itemRank[r] = math.max(ctx.itemRank[r] ?? 0, ctx.itemRank[item])
    addJob(
      ctx.faction.board,
      {
        kind: "craft",
        pos: ctx.depot?.position ?? ctx.brain.hub ?? ctx.brain.base,
        materials,
        priority,
        payload: { kind: "craft", recipe: recipeName, count: n, item, deliverTo: ctx.depot },
      },
      ctx.tick,
    )
    addPending(ctx, item, n * per)
    for (const m of materials) addDemand(ctx, m.item, m.count)
  }
}

/** The tree nearest `near` that no active job targets. */
function freeTree(ctx: Ctx, near: MapPosition): LuaEntity | undefined {
  for (const radius of [32, 96, ctx.brain.exploreRadius]) {
    const tree = nearestFreeTree(ctx, near, radius)
    if (tree) return tree
  }
  return undefined
}

function nearestFreeTree(ctx: Ctx, near: MapPosition, radius: number): LuaEntity | undefined {
  const trees = findEntities(ctx.surface, { type: "tree", position: near, radius })
  let best: LuaEntity | undefined
  let bestD = 0
  for (const t of trees) {
    const k = `tree:${math.floor(t.position.x * 4)},${math.floor(t.position.y * 4)}`
    if (keyActive(ctx, k)) continue
    const d = positionDistance(t.position, near)
    if (best === undefined || d < bestD) {
      best = t
      bestD = d
    }
  }
  return best
}

/** A resource entity of `name` near `near`, off reserved tiles, holding at least `count`. */
/**
 * An ore tile of `name` the crew may mine by hand: on the best patch near `near` that has one. B472 (`rn60` seed
 * 6752307): only the best patch was tried, so once it was mined out or covered no hand mining was possible while
 * another known patch held millions.
 */
function freeResource(ctx: Ctx, name: string, near: MapPosition, count: number): LuaEntity | undefined {
  const tried: Record<number, boolean> = {}
  const others = otherClaims(ctx.faction.name, ctx.faction.surface)
  for (;;) {
    const patch = bestPatch(ctx.brain.patches, name, near, 1, tried)
    if (!patch) return undefined
    tried[patch.id] = true
    const p = { x: math.min(math.max(near.x, patch.x1), patch.x2), y: math.min(math.max(near.y, patch.y1), patch.y2) }
    for (const radius of [10, 24, 64]) {
      const found = findEntities(ctx.surface, { name, position: p, radius })
      let best: LuaEntity | undefined
      let bestD = 0
      for (const e of found) {
        if (e.amount < count) continue
        if (ctx.brain.reserved[tkey(math.floor(e.position.x), math.floor(e.position.y))]) continue
        // D46: never in another faction's field (nor on its claimed ground).
        if (others.length > 0 && claimed(others, tkey(math.floor(e.position.x), math.floor(e.position.y)))) continue
        const k = `res:${math.floor(e.position.x)},${math.floor(e.position.y)}`
        if (keyActive(ctx, k)) continue
        const d = positionDistance(e.position, near)
        if (best === undefined || d < bestD) {
          best = e
          bestD = d
        }
      }
      if (best) return best
    }
  }
}

function gatherPriority(ctx: Ctx, item: string): number {
  return ctx.powerItems[item] ? math.max(PRIORITY.gather, ctx.config.factoryPowerBuildPriority) : PRIORITY.gather + partBonus(ctx.itemRank[item], ctx.config.factoryBuildPriority)
}

/** Whether the bootstrap has a raw source for `item`: an ore patch product or a tree product. */
function canGather(ctx: Ctx, item: string): boolean {
  for (const p of ctx.brain.patches) if (p.product === item) return true
  return treeProduct() === item
}

function gather(ctx: Ctx, item: string, short: number, into: LuaEntity | undefined): void {
  // Crew respawn: dead members stay in the crew list (their stats), so count the living.
  let cap = 0
  for (const id of ctx.faction.crew) if (!storage.crew[id].dead) cap++
  // Which resource gives this item?
  let resource: string | undefined
  for (const p of ctx.brain.patches) {
    if (p.product === item) {
      resource = p.name
      break
    }
  }
  const isWood = resource === undefined && treeProduct() === item
  if (resource === undefined && !isWood) {
    ctx.waiting.push(`no source for ${item}`)
    return
  }
  const near = into?.position ?? ctx.brain.hub ?? ctx.brain.base
  // Wood: enough tree jobs for every member's trip (B3); ore gathers feed furnaces one job per member.
  const woodCap = cap * ctx.config.tripMaxJobs
  // B525 (`p110rand` seed 6752307): shortfalls are served in the order they came up, and 5600 missing iron took every
  // member's gather, pass after pass, while no furnace had coal to smelt it. While fuel is short, one gather is its own.
  const fuel = ctx.brain.catalog.fuel
  const oreCap = HF.oreGathers(cap, item === fuel, canGather(ctx, fuel) ? (ctx.demand[fuel] ?? 0) - (ctx.stock[fuel] ?? 0) - (ctx.pending[fuel] ?? 0) : 0)
  while (short > 0 && (isWood ? ctx.woodGathers < woodCap : ctx.gathers < oreCap)) {
    let target: LuaEntity | undefined
    let count: number
    let key: string
    if (isWood) {
      target = freeTree(ctx, near)
      if (!target) {
        exploreFarther(ctx, "trees")
        return
      }
      count = treeYield(target)
      key = `tree:${math.floor(target.position.x * 4)},${math.floor(target.position.y * 4)}`
    } else {
      count = math.min(GATHER_CHUNK, short)
      if (into && into.type === "furnace") count = math.min(count, math.max(1, sourceRoom(into, item) - (ctx.oreInbound[item] ?? 0)))
      target = freeResource(ctx, resource!, near, count)
      if (!target) {
        ctx.waiting.push(`no free ${resource} to mine`)
        return
      }
      key = `res:${math.floor(target.position.x)},${math.floor(target.position.y)}`
    }
    addKeyed(ctx, key, {
      kind: "gather",
      pos: target.position,
      priority: gatherPriority(ctx, item),
      payload: { kind: "gather", item, count, target, deliverTo: into },
    })
    if (isWood) ctx.woodGathers++
    else ctx.gathers++
    short -= count
    if (into && into.type === "furnace") ctx.oreInbound[item] = (ctx.oreInbound[item] ?? 0) + count
    else addPending(ctx, item, count)
  }
}

let woodItem: string | undefined
function treeProduct(): string | undefined {
  if (woodItem === undefined) {
    // Space Age trees have several products; the alphabetically first tree can yield carbon first and wood second,
    // so pick `wood` by name across every tree (tree-products.ts).
    const trees = prototypes.get_entity_filtered([{ filter: "type", type: "tree" }])
    const names: string[] = []
    for (const [name] of pairs(trees)) names.push(name as string)
    names.sort()
    let fallback: string | undefined
    for (const name of names) {
      const item = pickTreeItem(trees[name].mineable_properties.products)
      if (item === undefined) continue
      if (item === "wood") {
        woodItem = item
        break
      }
      if (fallback === undefined) fallback = item
    }
    if (woodItem === undefined) woodItem = fallback
  }
  return woodItem
}

function treeYield(tree: LuaEntity): number {
  const p = tree.prototype.mineable_properties.products?.[0]
  return p ? (p.amount ?? p.amount_max ?? 1) : 1
}

// ---------------------------------------------------------------------------------------------------
// Milestones and stalls

function mark(ctx: Ctx, name: string): void {
  if (ctx.brain.milestones[name] === undefined) {
    ctx.brain.milestones[name] = ctx.tick
    log(`[rival-engineers] faction ${ctx.faction.name}: milestone ${name} at tick ${ctx.tick}`)
  }
}

function milestones(ctx: Ctx): void {
  const resources = requiredResources(ctx.config)
  let all = true
  for (const res of resources) {
    const name = `burner-mining:${res}`
    if (ctx.brain.milestones[name] === undefined) {
      for (const site of ctx.brain.sites) {
        if (site.resource !== res || site.status !== "built") continue
        for (const part of site.parts) {
          const e = part.built
          if (e && e.valid && e.type === "mining-drill" && e.status === defines.entity_status.working) mark(ctx, name)
        }
      }
    }
    if (ctx.brain.milestones[name] === undefined) all = false
  }
  for (const site of ctx.brain.sites) {
    if (site.kind !== "smelt" || site.status !== "built" || !site.resource) continue
    if (ctx.brain.milestones[`smelting:${site.resource}`] !== undefined) continue
    for (const part of site.parts) {
      const e = part.built
      if (e && e.valid && e.type === "furnace" && e.products_finished > 0) mark(ctx, `smelting:${site.resource}`)
    }
  }
  if (all && resources.length > 0) mark(ctx, "self-sustaining")
}

/** Records a finished research for brain factions (on_research_finished). */
export function onResearchFinished(force: LuaForce, tech: string): void {
  for (const name of storage.factionOrder) {
    const f = storage.factions[name]
    if (f.brain && f.force === force.name) f.brain.milestones[`research:${tech}`] ??= game.tick
  }
}

function describeStall(ctx: Ctx): string {
  const parts: string[] = []
  for (const goal of ctx.brain.goals) {
    if (!goal.done) {
      parts.push(`goal ${goalLabel(goal)}`)
      break
    }
  }
  if (ctx.waiting.length > 0) parts.push(`waiting: ${ctx.waiting.join("; ")}`)
  const reasons: Record<string, number> = {}
  const board = ctx.faction.board
  for (const e of board.claimLog) {
    if (e.tick < ctx.brain.progressTick || (e.event !== "fail" && e.event !== "release") || !e.reason) continue
    reasons[e.reason] = (reasons[e.reason] ?? 0) + 1
  }
  const rs: string[] = []
  for (const r in reasons) rs.push(`${r} ×${reasons[r]}`)
  rs.sort()
  if (rs.length > 0) parts.push(`failures: ${rs.join(", ")}`)
  let open = 0
  let claimed = 0
  for (const id of board.active) {
    if (board.jobs[id].status === "open") open++
    else claimed++
  }
  parts.push(`jobs open ${open} claimed ${claimed}`)
  return parts.join(" | ")
}

function checkStall(ctx: Ctx): void {
  const brain = ctx.brain
  if (brain.steps > brain.progressSteps) {
    brain.progressSteps = brain.steps
    brain.progressTick = ctx.tick
    const last = brain.stalls[brain.stalls.length - 1]
    if (last && last.recoveredTick === undefined) last.recoveredTick = ctx.tick
    return
  }
  if (brain.done || ctx.tick - brain.progressTick < ctx.config.stallTicks) return
  const reason = describeStall(ctx)
  let goal: string | undefined
  for (const g of brain.goals) {
    if (!g.done) {
      goal = goalLabel(g)
      break
    }
  }
  brain.stalls.push({ tick: ctx.tick, idleFor: ctx.tick - brain.progressTick, reason, goal })
  log(`[rival-engineers] faction ${ctx.faction.name}: STALL at tick ${ctx.tick} (no progress for ${ctx.tick - brain.progressTick} ticks): ${reason}`)
  replan(ctx)
}

/**
 * Recovery (SPEC §3): drop every job, take back unbuilt site ghosts, rescan the surroundings and plan again
 * from what exists. Built sites and the depot stay.
 */
export function replan(ctx: Ctx): void {
  const { faction, brain } = ctx
  for (const id of faction.crew) {
    const m = storage.crew[id]
    if (!m.dead) resetMember(faction, m, ctx.tick)
  }
  for (const id of [...faction.board.active]) failJob(faction.board, id, "replan", ctx.tick)
  for (const site of brain.sites) {
    if (site.status !== "planned") continue
    let builtAny = false
    for (const part of site.parts) if (part.built && part.built.valid) builtAny = true
    if (builtAny) {
      // Keep what is built; replan the rest of the site in place.
      for (const part of site.parts) {
        if (part.built && part.built.valid) continue
        part.job = undefined
        const ghost: LuaEntity | undefined = findEntities(ctx.surface, { type: "entity-ghost", position: part.position, force: faction.force, limit: 1 })[0]
        if (ghost !== undefined) {
          const job = addJob(
            faction.board,
            {
              kind: "place",
              pos: ghost.position,
              footprint: tileRect(ghost.bounding_box),
              materials: [{ item: part.item, count: 1 }],
              priority: PRIORITY.place,
              payload: { kind: "place", item: part.item, entity: part.entity, position: ghost.position, direction: ghost.direction, ghost, ghostKey: ghost.unit_number! },
            },
            ctx.tick,
          )
          part.job = job.id
        } else site.status = "failed"
      }
      continue
    }
    site.status = "failed"
    for (const part of site.parts) {
      const ghost: LuaEntity | undefined = findEntities(ctx.surface, { type: "entity-ghost", position: part.position, force: faction.force, limit: 1 })[0]
      if (ghost !== undefined) destroyEntity(ghost)
    }
    for (const k of site.tiles) releaseWorldTile(brain, k)
  }
  for (const goal of brain.goals) {
    if (goal.kind !== "site" || goal.done) continue
    const site = siteById(brain, goal.siteId)
    if (!site || site.status === "failed") goal.siteId = undefined
  }
  faction.ghostJobs = {}
  brain.jobKeys = {}
  exploreNow(ctx.surface, brain.hub ?? brain.base, brain.exploreRadius)
  brain.patches = scanPatches(ctx.surface, brain.hub ?? brain.base, brain.exploreRadius)
  brain.badPatches = {}
  brain.replans++
  brain.progressTick = ctx.tick
}

/** Forgets finished jobs no active job depends on (keeps storage bounded over long runs). */
function pruneBoard(faction: FactionState, tick: number): void {
  const board = faction.board
  const needed: Record<number, boolean> = {}
  for (const id of board.active) for (const dep of board.jobs[id].deps) needed[dep] = true
  // B363 (`b361full` seed 3333, 11.5 h): a crew member's queued action can outlive its job's end by more than the prune
  // age; the job was deleted and the next poll indexed a nil job (`crew.lua` pollActions), killing the game. A job a
  // member still claims or has an action for stays.
  for (const mid of faction.crew) {
    const m = storage.crew?.[mid]
    if (m === undefined) continue
    for (const c of m.claims) needed[c] = true
    for (const a of m.actions) if (a.job !== undefined) needed[a.job] = true
  }
  const f = storage.factories?.[faction.name]
  // B139: a long build counts its progress and invariants from the jobs it queued. Pruning a completed job while its
  // goal is still building made `placed` stop advancing and produced hundreds of false `build-job-missing` invariants
  // (random seeds 44444/555555/1212121). Keep every job an active goal still references, done or failed.
  if (f !== undefined) {
    for (const goal of f.goals) {
      if (goal.status !== "planning" && goal.status !== "building") continue
      const b = goal.plan !== undefined ? storage.planner?.entries[goal.plan]?.build : undefined
      for (const id of goalJobs(goal, b)) needed[id] = true
    }
  }
  for (const [idx, job] of pairs(board.jobs)) {
    const id = idx as number
    if (job.status !== "done" && job.status !== "failed") continue
    if (needed[id] || (job.finishedTick ?? tick) > tick - 1800) continue
    delete board.jobs[id]
  }
  if (faction.brain !== undefined) pruneFailedKeys(faction.brain, tick)
  if (f !== undefined) pruneFailedKeys(f, tick)
}

/** Telemetry view of a brain (also on the remote interface). */
export function brainReport(faction: FactionState) {
  const brain = faction.brain
  if (!brain) return undefined
  let current: string | undefined
  let goalsDone = 0
  for (const g of brain.goals) {
    if (g.done) goalsDone++
    else current ??= goalLabel(g)
  }
  const sites: Record<string, number> = {}
  for (const s of brain.sites) {
    if (s.status !== "built") continue
    const k = `${s.kind}${s.resource ? ":" + s.resource : ""}`
    sites[k] = (sites[k] ?? 0) + 1
  }
  const timeline: { goal: string; done?: number }[] = []
  for (const g of brain.goals) timeline.push({ goal: goalLabel(g), done: g.doneTick })
  // Open site goals: their site's status and each part's job (a planned site waits on these).
  const open: { goal: string; site?: number; status?: string; parts?: string[] }[] = []
  for (const g of brain.goals) {
    if (g.done || g.kind !== "site") continue
    const site = siteById(brain, g.siteId)
    const parts: string[] = []
    for (const p of site?.parts ?? []) {
      const job = p.job !== undefined ? faction.board.jobs[p.job] : undefined
      parts.push(`${p.entity}@${p.position.x},${p.position.y} built=${p.built?.valid === true} job=${p.job ?? "-"}:${job?.status ?? "gone"}`)
    }
    open.push({ goal: goalLabel(g), site: site?.id, status: site?.status, parts })
  }
  return {
    open,
    timeline,
    base: brain.base,
    hub: brain.hub,
    done: brain.done,
    doneTick: brain.doneTick,
    goals: brain.goals.length,
    goalsDone,
    current,
    sites,
    milestones: brain.milestones,
    stalls: brain.stalls,
    replans: brain.replans,
    waiting: brain.waiting,
    shortfalls: brain.shortfalls,
    steps: brain.steps,
  }
}
