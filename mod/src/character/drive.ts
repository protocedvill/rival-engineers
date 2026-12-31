import { LuaEntity, MapPosition } from "factorio:runtime"
import { Config } from "../config"
import { countWork } from "../work"
import { onEntityChanged } from "../planner/terrain"
import { forgetPathRequest, getPathRequest } from "./pathing"
import { distance } from "./steering"
import { ActionStats, DriveState, WalkState } from "./types"
import { cache as registerCache } from "../cache-registry"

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
/** Steer toward a waypoint up to this far ahead: a car cannot turn on the spot. */
const LOOKAHEAD_TILES = 5
/** Heading error (turns) under which the car drives straight, and over which it slows for the turn. */
const STRAIGHT_TURNS = 0.02
const SHARP_TURNS = 0.08
/** Speed (tiles/tick) the car brakes down to before a sharp turn. */
const TURN_SPEED = 0.1
/** Brake ahead of a turn: the heading error is also checked toward the waypoint this many tiles past the aim point. */
const ANTICIPATE_TILES = 10
/**
 * No nearer the route's end by `PROGRESS_TILES` for this long while driving (B651: not only at standstill; a belt that pushes
 * the car back kept it moving on the spot for minutes): back up for REVERSE_TICKS, at most MAX_REVERSES times, then get out and walk.
 */
const STOPPED_TICKS = 60
const PROGRESS_TILES = 1
const REVERSE_TICKS = 40
const MAX_REVERSES = 4
/** A drive that takes longer than this many ticks per route tile has failed (a stuck car crawling back and forth). */
const MAX_TICKS_PER_TILE = 12
/**
 * fx8: the car's braking distance (tiles) from speed `v` (tiles/tick), measured in game (T2 car-proto "fx8 finding: a
 * car's braking distance"): 0.36, 2.04, 6.21 and 13.34 tiles from 0.1, 0.2, 0.3 and 0.4; this curve fits all four within
 * 5%. Engine data for the vanilla car (the `crew-vehicle` default); another vehicle brakes differently.
 */
function brakingTiles(v: number): number {
  return 13.34 * math.pow(math.abs(v) / 0.4, 2.6)
}
/** Route left (tiles) beyond the braking distance at which the car starts braking for the route's end. */
const ARRIVE_MARGIN_TILES = 1
/** The drive has arrived when the car is stopped with this little route left (tiles). */
const ARRIVED_TILES = 3

/** How far from the member the vehicle may be placed (within its build reach). */
const PLACE_SEARCH_TILES = 6

/**
 * The member's vehicle, whatever it is: crew members sit only in vehicles their drives placed. Codex review (D101): keyed
 * on the current setting, a car entered before the setting changed was left behind on cancel.
 */
function seat(character: LuaEntity, _config: Config): LuaEntity | undefined {
  const v = character.vehicle
  return v !== undefined && v.valid ? v : undefined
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
  if (character.mine_entity(car, false)) return
  log(string.format("[rival-engineers] drive: could not pick up the %s at %.1f,%.1f", car.name, car.position.x, car.position.y))
  // B567: driven, it was no obstacle to the terrain scan (`isPassing`); parked, it is one.
  onEntityChanged(car)
}

function carried(character: LuaEntity, item: string): number {
  return character.get_main_inventory()?.get_item_count(item) ?? 0
}

/** Path tiles between open-ground checks along the walking path. */
const OPEN_SAMPLE_TILES = 4
/** How far along each end of the walking path the open stretch may start or end (walked on foot to and from it). */
const OPEN_SEARCH_TILES = 80

/** Collision layers per vehicle prototype (Codex review: one cache for whichever vehicle came first could desync). */
const carLayersByName: Record<string, string[]> = registerCache("drive.carLayersByName", {})

/** Whether the vehicle's route square fits at `p` (no entity or tile it collides with): open ground, as a player sees it. */
function openGround(character: LuaEntity, p: MapPosition, config: Config): boolean {
  let carLayers = carLayersByName[config.crewVehicle]
  if (carLayers === undefined) {
    carLayers = []
    for (const [layer] of pairs(prototypes.entity[config.crewVehicle].collision_mask.layers)) carLayers.push(layer as string)
    carLayersByName[config.crewVehicle] = carLayers
  }
  const area: [[number, number], [number, number]] = [[p.x - ROUTE_HALF, p.y - ROUTE_HALF], [p.x + ROUTE_HALF, p.y + ROUTE_HALF]]
  const s = character.surface
  for (const e of s.find_entities_filtered({ area, collision_mask: carLayers as never })) if (e !== character && e.type !== "character") return false
  return s.count_tiles_filtered({ area, collision_mask: carLayers as never, limit: 1 }) === 0
}

/**
 * Plans the drive of a long walk on its walking path, as a player does: walk out of the built area to the first open
 * ground, drive to the last open ground before the goal, walk the rest. The stretch is searched within
 * OPEN_SEARCH_TILES of each end of the path and must be at least `crew-drive-min-tiles` along it; otherwise the whole
 * walk is on foot. Sets `walk.driveAt` (the waypoint where the drive starts) and `walk.driveTo`.
 */
export function planDrive(character: LuaEntity, walk: WalkState, waypoints: MapPosition[], config: Config): void {
  walk.driveAt = undefined
  if (!shouldDrive(character, walk, config)) return
  const along: number[] = [0]
  for (let i = 1; i < waypoints.length; i++) along.push(along[i - 1] + distance(waypoints[i - 1], waypoints[i]))
  const total = along[waypoints.length - 1] ?? 0
  if (total < config.crewDriveMinTiles) return
  let from: number | undefined
  let next = 0
  for (let i = 0; i < waypoints.length && along[i] <= OPEN_SEARCH_TILES; i++) {
    if (along[i] < next) continue
    next = along[i] + OPEN_SAMPLE_TILES
    if (openGround(character, waypoints[i], config)) {
      from = i
      break
    }
  }
  if (from === undefined) return
  let to: number | undefined
  next = total
  for (let i = waypoints.length - 1; i > from && total - along[i] <= OPEN_SEARCH_TILES; i--) {
    if (along[i] > next) continue
    next = along[i] - OPEN_SAMPLE_TILES
    if (openGround(character, waypoints[i], config)) {
      to = i
      break
    }
  }
  if (to === undefined || along[to] - along[from] < config.crewDriveMinTiles) return
  walk.driveAt = from
  walk.driveTo = { x: waypoints[to].x, y: waypoints[to].y }
}

/** Whether this walk may be driven: long enough, the member carries its vehicle and fuel, and it has not driven yet. */
export function shouldDrive(character: LuaEntity, walk: WalkState, config: Config): boolean {
  // Benchmark walking teleports along the path (parity off): driving would only slow it.
  if (config.crewVehicle === "" || config.benchmarkWalkTiles > 0 || walk.drove === true || character.vehicle !== undefined) return false
  if (distance(character.position, walk.goal) < config.crewDriveMinTiles) return false
  if (!drivable(config)) return false
  return carried(character, config.crewVehicle) > 0 && spareFuel(character, config) > 0
}

/**
 * Codex review (D101): the setting may name any item; only a car its item places, burning the fuel setting's item, is
 * driven (riding_state and set_driver are vehicle APIs).
 */
function drivable(config: Config): boolean {
  const e = prototypes.entity[config.crewVehicle]
  const item = prototypes.item[config.crewVehicle]
  const fuel = prototypes.item[config.crewVehicleFuel]
  if (e === undefined || e.type !== "car" || item?.place_result?.name !== config.crewVehicle || fuel === undefined) return false
  const cats = e.burner_prototype?.fuel_categories
  return cats !== undefined && fuel.fuel_category !== undefined && cats[fuel.fuel_category] === true
}

/**
 * Fuel the vehicle may burn: at most its allowance, and none of what the member's queued inserts deliver. Codex review
 * (D101): a member carrying exactly a refuel job's coal drove, the car burned some, and the insert failed missing-item.
 */
function spareFuel(character: LuaEntity, config: Config): number {
  let reserved = 0
  for (const [, ctrl] of pairs(storage.controllers)) {
    if (ctrl.character !== character) continue
    for (const id of ctrl.queue) {
      const spec = storage.actions[id]?.spec
      if (spec !== undefined && spec.kind === "insert" && spec.item === config.crewVehicleFuel) reserved += spec.count
    }
  }
  return math.min(config.crewVehicleFuelCount, carried(character, config.crewVehicleFuel) - reserved)
}

/** Starts a drive: finds a spot for the vehicle and asks for a route from there. */
export function startDrive(character: LuaEntity, walk: WalkState, config: Config): void {
  const target = walk.driveTo!
  walk.driveAt = undefined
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
    goal: target,
    // As for walking (pathing.ts): neutral, so trees, rocks and every building block the route.
    force: "neutral",
    radius: DRIVE_ARRIVE_TILES,
    entity_to_ignore: character,
    pathfind_flags: { cache: false, prefer_straight_paths: true },
  })
  storage.pathRequests[id] = { status: "pending" }
  walk.drive = { phase: "pending", asked: game.tick, target, requestId: id, spot: { x: spot.x, y: spot.y }, index: 0, stopped: 0, reverse: 0, reverses: 0 }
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
  if (why !== undefined) log(string.format("[rival-engineers] drive: %s at %.1f,%.1f after %d ticks; walking on to %.1f,%.1f", why, character.position.x, character.position.y, game.tick - (walk.drive?.asked ?? game.tick), walk.goal.x, walk.goal.y))
  if (walk.drive?.offRoute !== undefined) log(string.format("[rival-engineers] drive: off route by up to %.2f tiles (%s)", walk.drive.offRoute, walk.drive.offPhase ?? "?"))
  leaveVehicle(character, config)
  const d = walk.drive
  if (d?.requestId !== undefined) forgetPathRequest(d.requestId)
  walk.drive = undefined
  walk.phase = "request"
  walk.waypoints = undefined
  return "running"
}

/** fx8: route length from each waypoint to the route's end. */
function restLengths(d: DriveState): number[] {
  const wps = d.waypoints!
  const rest: number[] = []
  let sum = 0
  for (let i = wps.length - 1; i >= 0; i--) {
    rest[i] = sum
    if (i > 0) sum += distance(wps[i - 1], wps[i])
  }
  return rest
}

/** fx8: distance from `q` to the segment `a`-`b`. */
function segmentDistance(q: MapPosition, a: MapPosition, b: MapPosition): number {
  const vx = b.x - a.x
  const vy = b.y - a.y
  const l2 = vx * vx + vy * vy
  const t = l2 > 0 ? math.max(0, math.min(1, ((q.x - a.x) * vx + (q.y - a.y) * vy) / l2)) : 0
  const dx = q.x - (a.x + t * vx)
  const dy = q.y - (a.y + t * vy)
  return math.sqrt(dx * dx + dy * dy)
}

/**
 * fx8: how far the car's centre may stray from its route and its body still stay inside the box the route was planned
 * for (`ROUTE_HALF`): the box's half-size less the car body's half-diagonal (its box turned any way).
 */
function routeSlack(car: LuaEntity): number {
  const box = car.prototype.collision_box
  const w = (box.right_bottom.x - box.left_top.x) / 2
  const h = (box.right_bottom.y - box.left_top.y) / 2
  return math.max(0, ROUTE_HALF - math.sqrt(w * w + h * h))
}

/**
 * fx8: the waypoint to steer at: the farthest one within `LOOKAHEAD_TILES` whose straight line from the car keeps every
 * waypoint before it within `slack`. A fixed look-ahead cut the corners and jogs the pathfinder made around obstacles
 * (1-2 tiles off the route, where the body had ~0.8 tiles of room) and ran into buildings.
 */
function aimIndex(d: DriveState, p: MapPosition, slack: number): number {
  const wps = d.waypoints!
  let aim = d.index
  for (let j = d.index + 1; j < wps.length && distance(wps[j], p) <= LOOKAHEAD_TILES; j++) {
    let ok = true
    for (let k = d.index; k < j && ok; k++) if (segmentDistance(wps[k], p, wps[j]) > slack) ok = false
    if (!ok) break
    aim = j
  }
  return aim
}

/** fx8: the distance from `p` to the route near waypoint `index` (the segments the car can be on). */
function routeOffset(d: DriveState, p: MapPosition): number {
  const wps = d.waypoints!
  let best = math.huge
  const last = math.min(wps.length - 1, d.index + 2)
  for (let i = math.max(0, d.index - 2 * LOOKAHEAD_TILES); i <= last; i++) best = math.min(best, segmentDistance(p, i === 0 ? d.spot : wps[i - 1], wps[i]))
  return best
}

function noteOffset(d: DriveState, stats: ActionStats, p: MapPosition, phase: string): void {
  const off = routeOffset(d, p)
  if (off > (d.offRoute ?? 0)) {
    d.offRoute = off
    d.offPhase = phase
  }
  if (off > (stats.driveOffRoute ?? 0)) stats.driveOffRoute = off
}

/** One tick of a drive. Always "running": when the drive ends, the walk goes back to its own request phase. */
/**
 * dv1 seed 222 (3.5 h, 3.7 h): two of four crew members died with no enemy on the map; a crew-driven car running into a
 * member kills it (engine test "a crew member's drive does not run over a member who steps onto its route", brake off),
 * and a dead member is never replaced (4 of 19 soaks lost one). The vehicle path goes around members standing when it
 * is planned, so the danger is a member who steps into the lane later. The driver brakes while another character is in
 * its lane within `CLEAR_TILES` plus `CLEAR_TICKS` of travel at its speed, and does not accelerate while one is within
 * `HOLD_TILES` (a speed-scaled distance alone shrinks as the car slows: it alternated brake and throttle and crept in).
 * `CLEAR_HALF_WIDTH` is the lane's half width.
 */
const CLEAR_TILES = 3
const CLEAR_TICKS = 40
const HOLD_TILES = 8
const CLEAR_HALF_WIDTH = 1.6
/**
 * B653: a building does not step into the lane, so the car stops for one its braking distance and this many tiles away. With the
 * tiles kept for people a car stopped part way round a turn for a pole past the turn, and standing it cannot turn on.
 */
const BUILDING_MARGIN_TILES = 1

/**
 * "brake" / "hold" (no throttle) for the nearest other character in the car's lane, undefined when the lane is clear.
 * `back`: the lane behind the car (reversing); `speed` is then the speed backwards.
 */
function laneAhead(car: LuaEntity, driver: LuaEntity, speed: number, back = false): "brake" | "hold" | undefined {
  const stop = CLEAR_TILES + math.max(speed, 0) * CLEAR_TICKS
  const reach = math.max(stop, HOLD_TILES)
  const a = car.orientation * 2 * math.pi
  const hx = back ? -math.sin(a) : math.sin(a)
  const hy = back ? math.cos(a) : -math.cos(a)
  const p = car.position
  const area = { left_top: { x: p.x - reach, y: p.y - reach }, right_bottom: { x: p.x + reach, y: p.y + reach } }
  let near: number | undefined
  for (const c of car.surface.find_entities_filtered({ area, type: "character" })) {
    if (c === driver || c.vehicle !== undefined) continue
    const dx = c.position.x - p.x
    const dy = c.position.y - p.y
    const along = dx * hx + dy * hy
    if (along <= 0 || along > reach || math.abs(dx * hy - dy * hx) > CLEAR_HALF_WIDTH) continue
    if (near === undefined || along < near) near = along
  }
  // fx8: a building of the driver's force that the car's body would hit within the stopping distance (a car at speed
  // takes 142 of an assembler-1's 300 health in one hit: T2 car-proto "fx8 finding"; buildings died in 6 of 9 seeds).
  // The route goes around buildings and the car now keeps to it (route-end braking, line-of-sight aim); this is the
  // backstop for what the route cannot know: a building placed on it after it was planned, and the ~2 tiles a sharp turn
  // at turn speed still swings out (car-proto terrain trips). A building does not step aside: from standstill the car
  // holds, and the stuck logic reverses or ends the drive (the member walks on).
  const hit = buildingAhead(car, driver, hx, hy, brakingTiles(speed) + BUILDING_MARGIN_TILES)
  if (hit !== undefined && (near === undefined || hit < near)) return speed > 0 ? "brake" : "hold"
  if (near === undefined) return undefined
  return near <= stop && speed > 0 ? "brake" : "hold"
}

/**
 * fx8: the gap along heading (`hx`, `hy`) from the car's nose to the nearest entity of the driver's force that the car
 * collides with (the car prototype's collision mask, so belts and other ground pieces are ignored) and that its body,
 * driven straight on, would hit within `reach` tiles; undefined when there is none. Entities beside the body but not
 * reaching past its nose are left out (a path may pass close along a row of machines).
 */
function buildingAhead(car: LuaEntity, driver: LuaEntity, hx: number, hy: number, reach: number): number | undefined {
  // The prototype's box is in the car's own frame: x across, y along.
  const box = car.prototype.collision_box
  const halfWidth = (box.right_bottom.x - box.left_top.x) / 2
  const nose = (box.right_bottom.y - box.left_top.y) / 2
  const p = car.position
  const fx = p.x + hx * (nose + reach)
  const fy = p.y + hy * (nose + reach)
  const pad = halfWidth + 3
  const area = { left_top: { x: math.min(p.x, fx) - pad, y: math.min(p.y, fy) - pad }, right_bottom: { x: math.max(p.x, fx) + pad, y: math.max(p.y, fy) + pad } }
  let near: number | undefined
  for (const e of car.surface.find_entities_filtered({ area, force: driver.force, collision_mask: car.prototype.collision_mask.layers as never })) {
    if (e === car || e.type === "character" || e.type === "car" || e.type === "entity-ghost") continue
    const bb = e.bounding_box
    const ex = (bb.left_top.x + bb.right_bottom.x) / 2 - p.x
    const ey = (bb.left_top.y + bb.right_bottom.y) / 2 - p.y
    // Half extents of the entity across and along the lane (its box is axis-aligned).
    const w = (bb.right_bottom.x - bb.left_top.x) / 2
    const h = (bb.right_bottom.y - bb.left_top.y) / 2
    const rAlong = math.abs(hx) * w + math.abs(hy) * h
    const rAcross = math.abs(hy) * w + math.abs(hx) * h
    const proj = ex * hx + ey * hy
    if (proj + rAlong <= nose) continue
    const gap = proj - rAlong - nose
    if (gap > reach) continue
    if (math.abs(ex * hy - ey * hx) - rAcross >= halfWidth) continue
    const d = math.max(gap, 0)
    if (near === undefined || d < near) near = d
  }
  return near
}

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
    const spare = spareFuel(character, config)
    if (fuel !== undefined && spare > 0) main.remove({ name: config.crewVehicleFuel, count: fuel.insert({ name: config.crewVehicleFuel, count: spare }) })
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
    d.rest = restLengths(d)
    car.orientation = (math.atan2(d.waypoints[math.min(LOOKAHEAD_TILES, d.waypoints.length - 1)].x - d.spot.x, -(d.waypoints[math.min(LOOKAHEAD_TILES, d.waypoints.length - 1)].y - d.spot.y)) / (2 * math.pi) + 1) % 1
    d.phase = "follow"
    log(string.format("[rival-engineers] drive: from %.1f,%.1f to %.1f,%.1f, %.0f route tiles (%.0f straight) in %d waypoints, route after %d ticks", d.spot.x, d.spot.y, d.target.x, d.target.y, d.length, distance(d.spot, d.target), d.waypoints.length, tick - d.asked!))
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
  // Progress along the route: a waypoint is passed once the car is nearer the leg after it than the leg that leads to it
  // (review: a half-plane test against the next leg skipped corners still ahead, unchecked by the aim; one against the
  // leg before never passed a corner the car had cut on the inside, and the aim turned back to it).
  const slack = routeSlack(car)
  while (d.index < wps.length - 1) {
    const a = wps[d.index]
    const o = d.index === 0 ? d.spot : wps[d.index - 1]
    if (distance(a, p) > slack && segmentDistance(p, a, wps[d.index + 1]) >= segmentDistance(p, o, a)) break
    d.index++
  }
  const aim = aimIndex(d, p, slack)
  const speed = car.speed ?? 0
  // fx8: the route ends where the pathfinder's goal radius starts, often among buildings: the car brakes so that it
  // stops on its route (it slid up to 12 tiles past the end and into the factory when it braked only at the end), and it
  // keeps steering along the route while it brakes.
  if (tick - d.since! > (d.length! + 20) * MAX_TICKS_PER_TILE) return end(character, walk, config, "drive too slow")
  d.rest ??= restLengths(d)
  const end1 = wps[wps.length - 1]
  const before1 = wps.length > 1 ? wps[wps.length - 2] : d.spot
  // Past the route's end (along its last leg) nothing is left: keep braking rather than turn back at speed.
  const past = d.index === wps.length - 1 && (p.x - end1.x) * (end1.x - before1.x) + (p.y - end1.y) * (end1.y - before1.y) > 0
  const left = past ? 0 : distance(p, wps[d.index]) + d.rest[d.index]
  if (d.reverse === 0 && left <= brakingTiles(speed) + ARRIVE_MARGIN_TILES) {
    d.stopped = 0
    noteOffset(d, stats, p, "arrive")
    const e = headingError(car, wps[aim])
    const steer = e > STRAIGHT_TURNS ? defines.riding.direction.right : e < -STRAIGHT_TURNS ? defines.riding.direction.left : defines.riding.direction.straight
    car.riding_state = { acceleration: defines.riding.acceleration.braking, direction: steer }
    if (math.abs(speed) >= 0.01) return "running"
  }
  if (left <= ARRIVED_TILES && math.abs(speed) < 0.01) {
    log(string.format("[rival-engineers] drive: arrived at %.1f,%.1f: %.0f route tiles in %d ticks (walking ~%d)", p.x, p.y, d.length!, tick - d.since!, math.floor(d.length! / 0.15)))
    return end(character, walk, config)
  }
  const err = headingError(car, wps[aim])
  const dir = err > STRAIGHT_TURNS ? defines.riding.direction.right : err < -STRAIGHT_TURNS ? defines.riding.direction.left : defines.riding.direction.straight
  if (d.reverse > 0) {
    noteOffset(d, stats, p, "reverse")
    d.reverse--
    const back = dir === defines.riding.direction.left ? defines.riding.direction.right : dir === defines.riding.direction.right ? defines.riding.direction.left : dir
    // A reverse (stuck, or held for someone ahead) must not back into a member either.
    const behind = laneAhead(car, character, -speed, true)
    car.riding_state = { acceleration: behind === undefined ? defines.riding.acceleration.reversing : behind === "brake" ? defines.riding.acceleration.braking : defines.riding.acceleration.nothing, direction: back }
    return "running"
  }
  if (d.nearest === undefined || left <= d.nearest - PROGRESS_TILES) {
    d.nearest = left
    d.stopped = 0
  } else d.stopped++
  if (d.stopped > STOPPED_TICKS) {
    if (d.reverses >= MAX_REVERSES) return end(character, walk, config, "vehicle stuck")
    d.stopped = 0
    d.nearest = undefined
    d.reverses++
    d.reverse = REVERSE_TICKS
  }
  // Turning is a fixed angle per tick, so the radius grows with speed: slow down for a turn coming up, not only one under way.
  let ahead = aim
  while (ahead < wps.length - 1 && distance(wps[ahead], p) <= LOOKAHEAD_TILES + ANTICIPATE_TILES) ahead++
  noteOffset(d, stats, p, math.abs(err) > STRAIGHT_TURNS ? "turn" : "straight")
  const lane = laneAhead(car, character, speed)
  const brake = ((math.abs(err) > SHARP_TURNS || math.abs(headingError(car, wps[ahead])) > SHARP_TURNS) && speed > TURN_SPEED) || lane === "brake"
  const acceleration = brake ? defines.riding.acceleration.braking : lane === "hold" ? defines.riding.acceleration.nothing : defines.riding.acceleration.accelerating
  car.riding_state = { acceleration, direction: dir }
  return "running"
}
