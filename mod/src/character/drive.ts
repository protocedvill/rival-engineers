import { LuaEntity, MapPosition } from "factorio:runtime"
import { Config } from "../config"
import { countWork } from "../work"
import { forgetPathRequest, getPathRequest } from "./pathing"
import { distance } from "./steering"
import { ActionStats, DriveState, WalkState } from "./types"

// User request 2026-12-08: crew members drive on long trips, as a player would. A member carries its vehicle in its
// inventory; when a walk is long it asks the pathfinder for a route the vehicle fits, places the vehicle beside itself,
// fuels it, drives the route with riding_state, and at the end stops, gets out and picks the vehicle up again. The rest
// of the walk is on foot. Any failure (no vehicle route, stuck, the vehicle destroyed) ends the drive where the member
// is and the walk carries on on foot; a walk drives at most once.
//
// proto/cars engine findings (test/car-proto.test.ts): a player-less character drives with set_driver + riding_state,
// builds and reaches from the seat, and drove 330-670-tile routes on generated terrain 2.2-3x faster than walking them.

/** Half-size of the square the vehicle route is planned for: a car (1.4 x 2) turned any way fits in 2.4 x 2.4; the rest is room for the corners it cuts. */
const ROUTE_HALF = 2
/** The drive ends this close to the walk's goal (the route's radius); the member walks the rest. */
const DRIVE_ARRIVE_TILES = 8
/** Steer toward the first waypoint at least this far ahead: a car cannot turn on the spot. */
const LOOKAHEAD_TILES = 5
/** Heading error (turns) under which the car drives straight, and over which it slows for the turn. */
const STRAIGHT_TURNS = 0.02
const SHARP_TURNS = 0.08
/** Speed (tiles/tick) the car brakes down to before a sharp turn. */
const TURN_SPEED = 0.1
/** Brake ahead of a turn: the heading error is also checked toward the waypoint this many tiles past the aim point. */
const ANTICIPATE_TILES = 10
/** Stopped this long while driving: back up for REVERSE_TICKS, at most MAX_REVERSES times, then get out and walk. */
const STOPPED_TICKS = 60
const REVERSE_TICKS = 40
const MAX_REVERSES = 4
/** A drive that takes longer than this many ticks per route tile has failed (a stuck car crawling back and forth). */
const MAX_TICKS_PER_TILE = 12
/** How far from the member the vehicle may be placed (within its build reach). */
const PLACE_SEARCH_TILES = 6

/** The member's vehicle, when it sits in one this controller placed. */
function seat(character: LuaEntity, config: Config): LuaEntity | undefined {
  const v = character.vehicle
  return v !== undefined && v.valid && v.name === config.crewVehicle ? v : undefined
}

/**
 * Gets out of the vehicle and picks it up (with its fuel) into the inventory, as a player mines its car. Used at the
 * end of a drive and whenever an action ends while the member still drives (cancel, failure, death of the job).
 */
export function leaveVehicle(character: LuaEntity, config: Config): void {
  const car = seat(character, config)
  if (car === undefined) return
  car.riding_state = { acceleration: defines.riding.acceleration.nothing, direction: defines.riding.direction.straight }
  car.set_driver(undefined)
  // mine_entity moves the vehicle and its fuel into the member's inventory; if that is full the vehicle stays parked.
  if (!character.mine_entity(car, false)) log(string.format("[rival-engineers] drive: could not pick up the %s at %.1f,%.1f", car.name, car.position.x, car.position.y))
}

function carried(character: LuaEntity, item: string): number {
  return character.get_main_inventory()?.get_item_count(item) ?? 0
}

/** Whether this walk should be driven: long enough, the member carries its vehicle and fuel, and it has not driven yet. */
export function shouldDrive(character: LuaEntity, walk: WalkState, config: Config): boolean {
  // Benchmark walking teleports along the path (parity off): driving would only slow it.
  if (config.crewVehicle === "" || config.benchmarkWalkTiles > 0 || walk.drove === true || character.vehicle !== undefined) return false
  if (distance(character.position, walk.goal) < config.crewDriveMinTiles) return false
  if (prototypes.entity[config.crewVehicle] === undefined || prototypes.item[config.crewVehicleFuel] === undefined) return false
  return carried(character, config.crewVehicle) > 0 && carried(character, config.crewVehicleFuel) > 0
}

/** Starts a drive: finds a spot for the vehicle and asks for a route from there. */
export function startDrive(character: LuaEntity, walk: WalkState, config: Config): void {
  walk.drove = true
  const surface = character.surface
  const spot = surface.find_non_colliding_position(config.crewVehicle, character.position, PLACE_SEARCH_TILES, 0.5)
  if (spot === undefined) return
  const vehicle = prototypes.entity[config.crewVehicle]
  countWork("pathRequests")
  const id = surface.request_path({
    bounding_box: [[-ROUTE_HALF, -ROUTE_HALF], [ROUTE_HALF, ROUTE_HALF]],
    collision_mask: vehicle.collision_mask,
    start: spot,
    goal: walk.standIn ?? walk.goal,
    // As for walking (pathing.ts): neutral, so trees, rocks and every building block the route.
    force: "neutral",
    radius: DRIVE_ARRIVE_TILES,
    entity_to_ignore: character,
    pathfind_flags: { cache: false, prefer_straight_paths: true },
  })
  storage.pathRequests[id] = { status: "pending" }
  walk.drive = { phase: "pending", requestId: id, spot: { x: spot.x, y: spot.y }, index: 0, stopped: 0, reverse: 0, reverses: 0 }
}

/** The signed heading error toward `target`, in turns (-0.5..0.5, positive = clockwise). */
function headingError(car: LuaEntity, target: MapPosition): number {
  const want = (math.atan2(target.x - car.position.x, -(target.y - car.position.y)) / (2 * math.pi) + 1) % 1
  let d = want - car.orientation
  if (d > 0.5) d -= 1
  if (d < -0.5) d += 1
  return d
}

function end(character: LuaEntity, walk: WalkState, config: Config, why?: string): "running" {
  if (why !== undefined) log(string.format("[rival-engineers] drive: %s at %.1f,%.1f; walking on to %.1f,%.1f", why, character.position.x, character.position.y, walk.goal.x, walk.goal.y))
  leaveVehicle(character, config)
  const d = walk.drive
  if (d?.requestId !== undefined) forgetPathRequest(d.requestId)
  walk.drive = undefined
  walk.phase = "request"
  walk.waypoints = undefined
  return "running"
}

/** One tick of a drive. Always "running": when the drive ends, the walk goes back to its own request phase. */
export function stepDrive(character: LuaEntity, walk: WalkState, stats: ActionStats, config: Config, tick: number): "running" {
  const d: DriveState = walk.drive!
  if (d.phase === "pending") {
    const request = getPathRequest(d.requestId!)
    if (request === undefined) return end(character, walk, config)
    if (request.status === "pending") return "running"
    forgetPathRequest(d.requestId!)
    d.requestId = undefined
    if (request.status !== "found") return end(character, walk, config, request.tryAgainLater ? "pathfinder busy" : "no route for the vehicle")
    const main = character.get_main_inventory()!
    if (main.get_item_count(config.crewVehicle) < 1) return end(character, walk, config, "vehicle gone")
    const car = character.surface.create_entity({ name: config.crewVehicle, position: d.spot, force: character.force, raise_built: false })
    if (car === undefined) return end(character, walk, config, "vehicle spot taken")
    main.remove({ name: config.crewVehicle, count: 1 })
    const fuel = car.get_fuel_inventory()
    const have = main.get_item_count(config.crewVehicleFuel)
    if (fuel !== undefined && have > 0) main.remove({ name: config.crewVehicleFuel, count: fuel.insert({ name: config.crewVehicleFuel, count: have }) })
    car.set_driver(character)
    d.waypoints = []
    for (const wp of request.path!) d.waypoints.push({ x: wp.position.x, y: wp.position.y })
    d.index = 0
    d.since = tick
    d.length = 0
    let prev = d.spot
    for (const wp of d.waypoints) {
      d.length += distance(prev, wp)
      prev = wp
    }
    car.orientation = (math.atan2(d.waypoints[math.min(LOOKAHEAD_TILES, d.waypoints.length - 1)].x - d.spot.x, -(d.waypoints[math.min(LOOKAHEAD_TILES, d.waypoints.length - 1)].y - d.spot.y)) / (2 * math.pi) + 1) % 1
    d.phase = "follow"
    stats.drives = (stats.drives ?? 0) + 1
    stats.driveTiles = (stats.driveTiles ?? 0) + d.length
    return "running"
  }
  // phase === "follow"
  const car = seat(character, config)
  if (car === undefined) return end(character, walk, config, "no longer in the vehicle")
  stats.driveTicks = (stats.driveTicks ?? 0) + 1
  const wps = d.waypoints!
  const p = car.position
  while (d.index < wps.length - 1 && distance(wps[d.index], p) <= LOOKAHEAD_TILES) d.index++
  const speed = car.speed ?? 0
  if (distance(p, walk.goal) <= DRIVE_ARRIVE_TILES || (d.index >= wps.length - 1 && distance(p, wps[wps.length - 1]) <= 3)) {
    car.riding_state = { acceleration: defines.riding.acceleration.braking, direction: defines.riding.direction.straight }
    return math.abs(speed) < 0.01 ? end(character, walk, config) : "running"
  }
  if (tick - d.since! > (d.length! + 20) * MAX_TICKS_PER_TILE) return end(character, walk, config, "drive too slow")
  const err = headingError(car, wps[d.index])
  const dir = err > STRAIGHT_TURNS ? defines.riding.direction.right : err < -STRAIGHT_TURNS ? defines.riding.direction.left : defines.riding.direction.straight
  if (d.reverse > 0) {
    d.reverse--
    const back = dir === defines.riding.direction.left ? defines.riding.direction.right : dir === defines.riding.direction.right ? defines.riding.direction.left : dir
    car.riding_state = { acceleration: defines.riding.acceleration.reversing, direction: back }
    return "running"
  }
  if (math.abs(speed) < 0.005) d.stopped++
  else d.stopped = 0
  if (d.stopped > STOPPED_TICKS) {
    if (d.reverses >= MAX_REVERSES) return end(character, walk, config, "vehicle stuck")
    d.stopped = 0
    d.reverses++
    d.reverse = REVERSE_TICKS
  }
  // Turning is a fixed angle per tick, so the radius grows with speed: slow down for a turn coming up, not only one under way.
  let ahead = d.index
  while (ahead < wps.length - 1 && distance(wps[ahead], p) <= LOOKAHEAD_TILES + ANTICIPATE_TILES) ahead++
  const brake = (math.abs(err) > SHARP_TURNS || math.abs(headingError(car, wps[ahead])) > SHARP_TURNS) && speed > TURN_SPEED
  car.riding_state = { acceleration: brake ? defines.riding.acceleration.braking : defines.riding.acceleration.accelerating, direction: dir }
  return "running"
}
