import { BoundingBox, LuaEntity, LuaEntityPrototype, LuaForce, LuaSurface, MapPosition } from "factorio:runtime"
import { createController, destroyController } from "../character/controller"
import type { JobId } from "../shared/ids"
import { getConfig, Config } from "../config"
import { addJob, getJob, newBoard, Rect } from "./board"
import { EntitySpec, swapMatches } from "../planner/build-list"
import { CrewMember, FactionState, JobPayload } from "./types"
import { findEntities } from "../work"
import { hasNetwork, orderRemoval } from "./robot-orders"
import { blastItemFor } from "../character/cliffs"

// Factions (SPEC §2 D4, §5.7): each AI faction is its own LuaForce with its own crew, stockpiles and Job
// Board. Nothing here is shared between factions, so they cannot take each other's jobs or materials.

export const FORCE_PREFIX = "rival-"

export interface CreateFactionOptions {
  /** Spawn the crew here (near it, on free ground). Without it, add crew later with `addCrew`. */
  position?: MapPosition
  /** Crew size; default: the `crew-size` setting. */
  crew?: number
  /** Surface name; default: the first surface (nauvis). */
  surface?: string
  /** Give each crew member the freeplay starter items (D5). */
  starterItems?: Record<string, number>
}

export function getFaction(name: string): FactionState | undefined {
  return storage.factions[name]
}

export function factionForce(faction: FactionState): LuaForce {
  return game.forces[faction.force]
}

export function factionSurface(faction: FactionState): LuaSurface {
  return game.surfaces[faction.surface]
}

/** Neutral to everyone (D6): cease-fire both ways with every other force except the biters. */
function makeNeutral(force: LuaForce): void {
  for (const [, other] of game.forces) {
    if (other === force || other.name === "enemy") continue
    force.set_cease_fire(other, true)
    other.set_cease_fire(force, true)
    force.set_friend(other, false)
    other.set_friend(force, false)
  }
}

/**
 * The faction force's modifiers, applied at creation and at every think (so a resumed save gets them too).
 * fx8: a destroyed building leaves a ghost from the start (vanilla turns this on with construction robotics), so the
 * crew can build it again with its recipe and settings (jobs/rebuild.ts); the layout already plans that entity.
 * Benchmark only (parity-breaking, never in acceptance runs): the crew's force hand-crafts `benchmarkCraftingMultiplier`
 * times as fast (the engine's force-wide manual-crafting modifier, so it covers every character of the force including
 * one spawned later). Movement is handled by the walker's path teleport (`character/walk.ts`): a running-speed modifier
 * big enough for a benchmark makes the waypoint stepper skip waypoints and turn back.
 */
export function applyForceModifiers(force: LuaForce, config: Config): void {
  if (!force.create_ghost_on_entity_death) force.create_ghost_on_entity_death = true
  const craft = math.max(0, config.benchmarkCraftingMultiplier - 1)
  if (force.manual_crafting_speed_modifier !== craft) force.manual_crafting_speed_modifier = craft
}

export function createFaction(name: string, options: CreateFactionOptions = {}): FactionState {
  assert(storage.factions[name] === undefined, `faction ${name} exists`)
  const forceName = FORCE_PREFIX + name
  const force = game.forces[forceName] ?? game.create_force(forceName)
  makeNeutral(force)
  applyForceModifiers(force, getConfig())
  const faction: FactionState = {
    name,
    surface: options.surface ?? game.surfaces[1].name,
    force: forceName,
    crew: [],
    stockpiles: [],
    board: newBoard<JobPayload>(),
    ghostJobs: {},
    paused: false,
    reserved: {},
  }
  storage.factions[name] = faction
  storage.factionOrder.push(name)
  if (options.position) {
    const count = options.crew ?? getConfig().crewSize
    for (let i = 0; i < count; i++) {
      const member = spawnCrew(faction, options.position)
      // D104: dead members respawn where the crew actually appeared (review: not the requested spot, which may be water).
      if (i === 0) faction.spawn = { x: member.character.position.x, y: member.character.position.y }
      const items = options.starterItems
      if (items) for (const item in items) member.character.insert({ name: item, count: items[item] })
    }
  }
  return faction
}

/**
 * Forgets a faction: stops its crew's controllers and drops its crew, stockpiles and board. The force,
 * characters and entities stay in the world. Used by tests and the harness to reset.
 */
export function destroyFaction(name: string): void {
  const faction = storage.factions[name]
  if (!faction) return
  for (const id of faction.crew) {
    destroyController(storage.crew[id].controller)
    delete storage.crew[id]
  }
  delete storage.factions[name]
  const index = storage.factionOrder.indexOf(name)
  if (index >= 0) storage.factionOrder.splice(index, 1)
}

/** Creates a character for the faction on free ground near `position` and adds it to the crew. */
export function spawnCrew(faction: FactionState, position: MapPosition): CrewMember {
  const surface = factionSurface(faction)
  const at = surface.find_non_colliding_position("character", position, 32, 0.5) ?? position
  const character = surface.create_entity({ name: "character", position: at, force: faction.force })
  assert(character, "spawned a crew character")
  return addCrew(faction, character!)
}

/** Adds an existing character to the crew (it joins the faction's force). */
export function addCrew(faction: FactionState, character: LuaEntity): CrewMember {
  character.force = faction.force
  const id = storage.nextCrewId++
  const member: CrewMember = {
    id,
    faction: faction.name,
    character,
    controller: createController(character),
    claims: [],
    actions: [],
    dead: false,
    stats: { ticks: 0, idleTicks: 0, busyTicks: 0, batches: 0, jobsDone: 0, jobsReleased: 0, hauls: 0, plans: 0 },
  }
  storage.crew[id] = member
  faction.crew.push(id)
  return member
}

/** Registers a chest the crew may take materials from. It must belong to the faction. */
export function addStockpile(faction: FactionState, chest: LuaEntity): void {
  assert(chest.valid && chest.force.name === faction.force, "stockpile must be the faction's own chest")
  faction.stockpiles.push(chest)
}

/** The tiles an entity covers, from its bounding box. */
export function tileRect(box: BoundingBox): Rect {
  return {
    x1: math.floor(box.left_top.x + 0.01),
    y1: math.floor(box.left_top.y + 0.01),
    x2: math.ceil(box.right_bottom.x - 0.01),
    y2: math.ceil(box.right_bottom.y - 0.01),
  }
}

export interface PlanGhostsOptions {
  area?: BoundingBox
  /** Also add a fuel job (after the place job) for every entity with a burner. */
  fuel?: { item: string; count: number }
  priority?: number
}

/**
 * Turns the faction's entity ghosts (in `area`, or everywhere) into place jobs, once per ghost. Returns the
 * number of place jobs added. The ghosts stay as the visible plan until a crew member fills them.
 */
export function planGhosts(faction: FactionState, options: PlanGhostsOptions = {}): number {
  const surface = factionSurface(faction)
  const ghosts = findEntities(surface, { type: "entity-ghost", force: faction.force, area: options.area })
  let added = 0
  for (const ghost of ghosts) if (addPlaceJob(faction, ghost, options) !== undefined) added++
  return added
}

/**
 * Adds a place job for one ghost (once per ghost; returns the job id, or undefined if it already has one or nothing
 * places it), with optional dependencies (e.g. clear jobs on its tiles) and a fuel job for burners.
 */
export function addPlaceJob(faction: FactionState, ghost: LuaEntity, options: PlanGhostsOptions & { deps?: JobId[] } = {}): JobId | undefined {
  const key = ghost.unit_number!
  const old = faction.ghostJobs[key]
  if (old !== undefined) {
    // B152: a finished/failed job's mapping can outlive the job (pruneBoard removes the job, and some callers do not
    // clear the mapping). Keeping it made every later attempt return undefined: the ghost could never be built.
    const prev = getJob(faction.board, old)
    if (prev !== undefined && prev.status !== "failed" && prev.status !== "done") return undefined
    delete faction.ghostJobs[key]
  }
  const proto = ghost.ghost_prototype as LuaEntityPrototype
  const toPlace = proto.items_to_place_this?.[0]
  if (!toPlace) return undefined
  // B54 (user decision 2026-10-21): a factory build's poles come before everything else. A build that re-lays a pole
  // line has already picked up the old one, so every module it powered waits on these poles.
  let priority = options.priority
  if (priority !== undefined && proto.type === "electric-pole") priority = math.max(priority, getConfig().factoryPowerBuildPriority)
  const job = addJob(
    faction.board,
    {
      kind: "place",
      pos: { x: ghost.position.x, y: ghost.position.y },
      footprint: tileRect(ghost.bounding_box),
      materials: [{ item: toPlace.name, count: 1 }],
      deps: options.deps,
      priority,
      payload: { kind: "place", item: toPlace.name, entity: proto.name, position: ghost.position, direction: ghost.direction, ghost, ghostKey: key },
    },
    game.tick,
  )
  faction.ghostJobs[key] = job.id
  const fuel = options.fuel
  if (fuel && proto.burner_prototype !== undefined) {
    addJob(
      faction.board,
      {
        kind: "fuel",
        pos: job.pos,
        materials: [{ item: fuel.item, count: fuel.count }],
        deps: [job.id],
        priority: options.priority,
        payload: { kind: "fuel", item: fuel.item, count: fuel.count, targetJob: job.id },
      },
      game.tick,
    )
  }
  return job.id
}

/** Adds a clear job: the crew mines a tree or rock (or picks up one of the faction's own entities). */
export function addClearJob(faction: FactionState, target: LuaEntity, priority?: number): JobId {
  // M7d (D83): a cliff is blasted with one cliff-destroying capsule, fetched like any job material (the economy makes it).
  const blast = target.type === "cliff" ? blastItemFor(game.forces[faction.force]) : undefined
  if (blast !== undefined) {
    const job = addJob(faction.board, { kind: "clear", pos: { x: target.position.x, y: target.position.y }, priority, materials: [{ item: blast, count: 1 }], payload: { kind: "clear", target, blast } }, game.tick)
    return job.id
  }
  const job = addJob(faction.board, { kind: "clear", pos: { x: target.position.x, y: target.position.y }, priority, payload: { kind: "clear", target } }, game.tick)
  // M7d.5: with a roboport network, a removal is a deconstruction order like a player's: robots in range take it.
  if (hasNetwork(faction, target.surface.name)) orderRemoval(faction, job.id, job.payload as Extract<JobPayload, { kind: "clear" }>)
  return job.id
}

/**
 * M7d (D83): a job filling the water tile at `position` with one `item` (landfill). An open fill job for the tile is
 * reused (two builds over the same water).
 */
export function addFillJob(faction: FactionState, surface: LuaSurface, position: MapPosition, item: string, priority?: number): JobId {
  for (const id of faction.board.active) {
    const p = faction.board.jobs[id].payload
    if (p.kind === "fill" && p.surface === surface.name && p.position.x === position.x && p.position.y === position.y) return id as JobId
  }
  const job = addJob(faction.board, { kind: "fill", pos: { x: position.x + 0.5, y: position.y + 0.5 }, priority, materials: [{ item, count: 1 }], payload: { kind: "fill", surface: surface.name, position, item } }, game.tick)
  return job.id
}

/**
 * D82 a: a job replacing `target` where it stands with the better entity `name` (the crew fast-replaces it: recipe,
 * contents and connections stay). Its material is the new entity's item.
 */
export function addUpgradeJob(faction: FactionState, target: LuaEntity, name: string, priority?: number, at?: { x: number; y: number }): JobId | undefined {
  const item = prototypes.entity[name]?.items_to_place_this?.[0]?.name
  if (item === undefined || !target.valid) return undefined
  const job = addJob(faction.board, { kind: "upgrade", pos: { x: target.position.x, y: target.position.y }, priority, materials: [{ item, count: 1 }], payload: { kind: "upgrade", target, name, item, at } }, game.tick)
  return job.id
}

/**
 * B500: the other end of the underground belt `e`, whose swap is job `id`, joins that job when `swaps` give it the same
 * tier: ends of two tiers do not connect, so swapped by two jobs the line stood cut until the second one's belt was made
 * (`xx95p93` seed 1212121: for 1.3 h and more). Returns that end, or undefined.
 */
export function pairSwap(faction: FactionState, id: JobId, e: LuaEntity, swaps: { from: EntitySpec; to: EntitySpec }[]): LuaEntity | undefined {
  if (e.type !== "underground-belt") return undefined
  const other = e.neighbours as LuaEntity | undefined
  const job = faction.board.jobs[id]
  if (other === undefined || !other.valid || job === undefined || job.payload.kind !== "upgrade") return undefined
  const p = job.payload
  if (!swaps.some((s) => s.to.name === p.name && s.from.name === other.name && s.from.x === other.position.x && s.from.y === other.position.y && swapMatches(other, s.from))) return undefined
  p.pair = other
  job.materials = [{ item: p.item, count: 2 }]
  return other
}

/** P90: puts a build's unfinished swaps just below its other jobs (`priority`), and marks them so their parts are crafted last. */
export function swapsLast(faction: FactionState, b: { upgradeJobs?: JobId[]; swapsLast?: boolean }, priority: number): void {
  b.swapsLast = true
  for (const id of b.upgradeJobs ?? []) {
    const j = faction.board.jobs[id]
    if (j === undefined || j.status === "done" || j.status === "failed" || j.payload.kind !== "upgrade") continue
    j.priority = priority - 1
    j.payload.late = true
  }
}

/**
 * B345: a clear job for `e` at `priority` or above: an existing one (a retired bootstrap site's low-priority retire job)
 * is raised to it, so the build that needs the tile waits on that job instead of a duplicate; else a new one.
 */
export function claimClearJob(faction: FactionState, e: LuaEntity, priority: number): JobId {
  const id = clearJobFor(faction, e)
  if (id === undefined) return addClearJob(faction, e, priority)
  const job = faction.board.jobs[id]
  if (job.priority < priority) job.priority = priority
  return id as JobId
}

/** B42: the active clear job that removes `e`, if one is already scheduled. */
export function clearJobFor(faction: FactionState, e: LuaEntity): number | undefined {
  const board = faction.board
  for (const id of board.active) {
    const job = board.jobs[id]
    if (job.payload.kind !== "clear" || job.status === "done" || job.status === "failed") continue
    if (job.payload.target.valid && job.payload.target === e) return id
  }
  return undefined
}
