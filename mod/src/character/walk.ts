import { LuaEntity, MapPosition } from "factorio:runtime"
import { Config } from "../config"
import { forgetPathRequest, getPathRequest, requestCharacterPath, spotInPocket } from "./pathing"
import { directionTowards, distance, newProgressTracker, nextWaypointIndex, pathLength, ungeneratedChunksAround, updateProgress } from "./steering"
import { ActionStats, FailureReason, ReachGoal, WalkState } from "./types"
import { findEntities } from "../work"
import { FILL_REACH_MARGIN } from "./cliffs"
import { planDrive, startDrive, stepDrive } from "./drive"

// Walking as a resumable state machine: request a path, wait for the async result, then steer along
// the waypoints by setting walking_state every tick. Stuck → re-path, with bounded retries.

export type StepResult = "running" | "done" | { fail: FailureReason; detail?: string }

/** Steer to the next waypoint once within this distance of the current one. */
const WAYPOINT_TOLERANCE = 0.3
/** When the pathfinder says "try again later" (it is busy), wait this long. */
const BUSY_RETRY_TICKS = 30
const MAX_BUSY_RETRIES = 20
/** Escapes per walk: a player wedged between machines steps out before heading off. */
const MAX_ESCAPES = 3
const ESCAPE_TICKS = 30
/** B257: how close to a stand-in spot the pathfinder must end (tiles). */
const STAND_RADIUS = 0.5
/** B257 (agent): stand-in spots a reach walk tries after the pathfinder found no path to its goal's radius. */
/** B268 (agent): a stand-in tile with fewer standable 8-neighbours is a gap the grid pathfinder may not enter. */
const STAND_OPEN_MIN = 5
const NEIGHBOURS: [number, number][] = [[-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]]
const MAX_STAND_TRIES = 3
/**
 * eff2 seed 3333: before a no-path walk gives up, the ground between it and its goal is generated and the path asked
 * again, in up to GROUND_ROUNDS rounds whose box margin is (round / 2) x the walk's distance (agent guesses: the lake
 * detour that was missing ran ~450 tiles off an 800-tile line). Only walks at least GROUND_MIN_TILES long; at most
 * GROUND_CAP chunks a round; the walk waits until they exist (at most GROUND_WAIT_TICKS), checking every GROUND_CHECK_TICKS.
 * A second round runs only when the first requested every chunk it found (a capped round would pick the same ones).
 * The distance is measured from where the walk stands when it fails, once per walk.
 */
const GROUND_ROUNDS = 2
const GROUND_MIN_TILES = 200
const GROUND_CAP = 2000
const GROUND_WAIT_TICKS = 3 * 3600
const GROUND_CHECK_TICKS = 60
/** Pre-soak review: most chunks one round may scan (one tick's work), and the least ticks between two rounds game-wide. */
const GROUND_SCAN_CAP = 4000
const GROUND_COOLDOWN_TICKS = 36000

/**
 * B257 (bench17/18 seed 3333): the pathfinder's goal radius did not match land that lies diagonally from a goal on a
 * lake island (a ghost 6.4 tiles from a reachable shore pocket: no path at radius 7, 8 or 9, even from the pocket), so
 * every build walk to it failed. A reach walk then aims at a concrete standable tile within `radius` of the goal,
 * nearest to the walker first, skipping the `skip` nearest ones already tried. Deterministic: ties go by y, then x.
 */
function standInSpot(character: LuaEntity, goal: MapPosition, radius: number, skip: number): MapPosition | undefined {
  const s = character.surface
  const cands: { p: MapPosition; d: number; open: number }[] = []
  const r = math.floor(radius)
  const gx = math.floor(goal.x)
  const gy = math.floor(goal.y)
  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      const p = { x: gx + dx + 0.5, y: gy + dy + 0.5 }
      const d = distance(p, goal)
      if (d > radius || !s.can_place_entity({ name: "character", position: p })) continue
      // B268 (bench24 seed 3333, g107): open ground first. The character fits in the 1-tile gaps between furnaces, but
      // the grid pathfinder treats them as blocked; nearest-first spent every try in such gaps beside a ghost on water
      // while an open shore tile in reach stayed untried. Count the standable 8-neighbours.
      let open = 0
      for (const [nx, ny] of NEIGHBOURS) if (s.can_place_entity({ name: "character", position: { x: p.x + nx, y: p.y + ny } })) open++
      // Codex review: ranked by distance from the walker, not the goal: standable tiles next to the goal (on its own
      // island) would otherwise use up every try before a shore tile on the walker's side is tried.
      cands.push({ p, d: distance(p, character.position), open })
    }
  }
  // Codex review: openness only splits gaps from open ground (bounded), so a far bank more open than the walker's shore
  // does not use up every try; within each class the walker's side still goes first (B257).
  const gap = (c: { open: number }): number => (c.open >= STAND_OPEN_MIN ? 0 : 1)
  cands.sort((a, b) => (gap(a) !== gap(b) ? gap(a) - gap(b) : a.d !== b.d ? a.d - b.d : a.p.y !== b.p.y ? a.p.y - b.p.y : a.p.x - b.p.x))
  // B425 (rx12 seed 8033112): the nearest open tiles were an islet of four, so every try went there. Tiles in a pocket the
  // pathfinder cannot enter (B176) come last; the flood runs only for as many tiles as it takes to find this try's.
  const pockets: MapPosition[] = []
  let open = 0
  for (const c of cands) {
    if (spotInPocket(s, c.p)) pockets.push(c.p)
    else if (open++ === skip) return c.p
  }
  return pockets[skip - open]
}

/**
 * How far from its goal a stand-in spot may lie. A build walk has arrived `build_distance - 1` from it
 * (`reachSatisfied`) and ends within `STAND_RADIUS` of the spot. B425: the path radius (7) left out the only shore the
 * crew could reach, 7.2 tiles away.
 */
function standInRadius(character: LuaEntity, walk: WalkState): number {
  const r = pathRadiusFor(character, walk.reach, walk.radius)
  return walk.reach?.kind === "build" ? Math.max(r, character.build_distance - 1 - STAND_RADIUS) : r
}

/**
 * A free spot about a tile away, for stepping out of a place the pathfinder can't start from (the grid
 * pathfinder treats a tile partly covered by machines as blocked, though the character fits beside them).
 */
function escapeSpot(character: LuaEntity, attempt: number): MapPosition | undefined {
  const pos = character.position
  for (const r of [1.2, 2, 3]) {
    for (let k = 0; k < 8; k++) {
      const a = ((k + attempt * 3) / 8) * 2 * math.pi
      const p = { x: pos.x + r * math.cos(a), y: pos.y + r * math.sin(a) }
      if (!character.surface.can_place_entity({ name: "character", position: p })) continue
      // The tile under it must be free too, so the pathfinder can start there.
      const tile = { x: math.floor(p.x) + 0.5, y: math.floor(p.y) + 0.5 }
      let blocked = false
      for (const e of findEntities(character.surface, { area: [[tile.x - 0.5, tile.y - 0.5], [tile.x + 0.5, tile.y + 0.5]], collision_mask: "player" })) {
        if (e !== character && e.type !== "character") blocked = true
      }
      if (blocked) continue
      return tile
    }
  }
  return undefined
}

/**
 * B378 (fx2 seed 11, 3.7-9.2 h): two members stood 0.2 tiles apart; a character on the start blocks the other's path
 * request (engine test "B378 finding"), and neither could walk out (engine test "B378: two stacked members both walk
 * out to their goals" without this): half the crew stood still for 5.5 game-hours. A player can never be in that
 * state, so the walker whose path failed steps to the nearest free spot (at most `UNSTACK_TILES`), once per failure.
 */
const UNSTACK_TILES = 3

function unstack(character: LuaEntity, stats: ActionStats): boolean {
  const p = character.position
  const box = character.prototype.collision_box
  const area = { left_top: { x: p.x + box.left_top.x, y: p.y + box.left_top.y }, right_bottom: { x: p.x + box.right_bottom.x, y: p.y + box.right_bottom.y } }
  let other: LuaEntity | undefined
  for (const e of findEntities(character.surface, { area, type: "character" })) if (e !== character) other = e
  if (other === undefined) return false
  // Review: a spot the pathfinder can start from first (`escapeSpot` keeps its tile free of machines; its spots are at
  // least 1.2 tiles out, clear of the other character), else any spot the character fits.
  const spot = escapeSpot(character, 0) ?? character.surface.find_non_colliding_position("character", p, UNSTACK_TILES, 0.5, true)
  if (spot === undefined || !character.teleport(spot)) return false
  stats.teleports++
  log(string.format("[rival-engineers] walk: stacked on another character at %.1f,%.1f; stepped to %.1f,%.1f (B378)", p.x, p.y, spot.x, spot.y))
  return true
}

export function newWalk(goal: MapPosition, radius: number, reach: ReachGoal | undefined, tick: number): WalkState {
  return {
    goal: { x: goal.x, y: goal.y },
    radius,
    reach,
    phase: "request",
    index: 0,
    tracker: newProgressTracker(tick),
    repaths: 0,
    busyRetries: 0,
    teleports: 0,
  }
}

export function stopWalking(character: LuaEntity): void {
  character.walking_state = { walking: false, direction: defines.direction.north }
}

/** Whether the character can act on the reach goal from where it stands (the engine's reach rules). */
export function reachSatisfied(character: LuaEntity, reach: ReachGoal): boolean {
  switch (reach.kind) {
    case "entity":
      return reach.entity.valid && character.can_reach_entity(reach.entity)
    case "resource":
      // Hand-mining resources uses the shorter resource reach, measured to the resource's centre.
      return reach.entity.valid && distance(character.position, reach.entity.position) <= character.resource_reach_distance
    case "build":
      // build_distance is measured to the entity edge; stay a tile inside it.
      return distance(character.position, reach.position) <= character.build_distance - 1
  }
}

/** B219 (agent, proposed): how far inside the mining reach a walk to a tree or rock ends (tiles; was 1.2). */
const ROCK_REACH_MARGIN = 0.6

/** How close the pathfinder must get to the goal for a reach goal: comfortably inside the reach. */
export function pathRadiusFor(character: LuaEntity, reach: ReachGoal | undefined, radius: number): number {
  if (!reach) return Math.max(0.3, radius / 2)
  switch (reach.kind) {
    case "entity": {
      // Trees and rocks are mined like resources: can_reach_entity uses the short resource reach for them
      // (about 2.7 tiles plus their box), not reach_distance.
      const type = reach.entity.valid ? reach.entity.type : ""
      // The reach counts from the box, so a big rock (2×2) can be reached from farther: aim at its box plus the margin.
      // With only the margin, every pathfinder end node next to a big rock collided with it and the walk failed
      // ("no path"; a rock under a planned outpost stayed and its ghosts were never placed, seed 3333).
      if (type === "tree" || type === "simple-entity") {
        const box = reach.entity.bounding_box
        const half = Math.min(box.right_bottom.x - box.left_top.x, box.right_bottom.y - box.left_top.y) / 2
        // B219 (m7-b215 seed 3333): with a 1.2 margin, a big rock deep in a rock field had its free tiles 2.44-2.5 from
        // its centre against a 2.45 radius, and every clear job failed "no path". The box edge stays at least
        // ROCK_REACH_MARGIN inside the mining reach from any point of this radius.
        return Math.max(0.5, character.resource_reach_distance - ROCK_REACH_MARGIN + half)
      }
      return Math.max(1, character.reach_distance - 3)
    }
    case "resource":
      return Math.max(0.5, character.resource_reach_distance - 1.2)
    case "build":
      // B245: anything the planner lets the crew fill (`fillReachTiles`) must also be in a build walk's reach.
      return Math.max(1, character.build_distance - FILL_REACH_MARGIN)
  }
}

function arrived(character: LuaEntity, walk: WalkState): boolean {
  if (walk.reach) return reachSatisfied(character, walk.reach)
  return distance(character.position, walk.goal) <= walk.radius
}

function repath(character: LuaEntity, walk: WalkState, stats: ActionStats, config: Config, reason: FailureReason): StepResult {
  stopWalking(character)
  if (walk.repaths >= config.maxRepaths) {
    return { fail: reason, detail: `after ${walk.repaths} re-paths` }
  }
  walk.repaths++
  stats.repaths++
  walk.phase = "request"
  walk.waypoints = undefined
  return "running"
}

/**
 * Debug only (breaks player parity): when stuck, hop two waypoints ahead (past a one-tile obstacle).
 * Bounded by maxRepaths like re-pathing, after which the walk re-paths normally.
 */
function teleportAhead(character: LuaEntity, walk: WalkState, stats: ActionStats, config: Config, tick: number): boolean {
  if (walk.teleports >= config.maxRepaths) return false
  const waypoints = walk.waypoints!
  const targetIndex = Math.min(walk.index + 2, waypoints.length - 1)
  const target = waypoints[targetIndex]
  const spot = character.surface.find_non_colliding_position("character", target, 3, 0.1)
  if (!spot || !character.teleport(spot)) return false
  walk.index = targetIndex
  walk.teleports++
  stats.teleports++
  walk.tracker = newProgressTracker(tick)
  return true
}

/**
 * Benchmark only (parity-breaking): move along the stored path up to `tiles` in one tick. A running-speed modifier big
 * enough for a benchmark cannot be used: the stepper advances a waypoint only within 0.3 tiles (`nextWaypointIndex`), so
 * a body moving farther than that per tick skips waypoints and turns back towards one behind it. Teleporting along the
 * same path keeps its length, its curves and the reach check, without the walking time.
 */
function teleportAlong(character: LuaEntity, waypoints: MapPosition[], index: number, tiles: number): number {
  let at = character.position
  let j = index
  let left = tiles
  while (j < waypoints.length) {
    const wp = waypoints[j]
    const d = distance(at, wp)
    if (d > left) break
    left -= d
    at = wp
    j++
  }
  // The next waypoint is farther than a whole step (rare: path nodes are about a tile apart): let the walker step.
  if (j === index) return index
  const target = waypoints[j - 1]
  stopWalking(character) // a player-less character's walking_state persists
  // Bench2 seed 3333: with no free spot near the waypoint (an assembler built on the path since it was found), the
  // fallback teleported the member onto the waypoint, inside the machine, where no path can start (~10 game-min of
  // escape pick-ups). Without a free spot the walker steps instead, and collides like a player.
  const spot = character.surface.find_non_colliding_position("character", target, 1, 0.1)
  if (spot === undefined || !character.teleport(spot)) return index
  return j
}

/**
 * eff2 seed 3333: a long walk that found no path asks the engine to generate the ground around its line (a player-less
 * character generates none as it goes) and asks for the path again once that ground exists. False: nothing left to try.
 */
function askForGround(character: LuaEntity, walk: WalkState, tick: number): boolean {
  const d = distance(character.position, walk.goal)
  if (d < GROUND_MIN_TILES) return false
  // A walk's own later round is not held back; a new walk's first round is.
  if ((walk.groundRounds ?? 0) === 0 && tick < (storage.walkGroundAt ?? -math.huge) + GROUND_COOLDOWN_TICKS) return false
  const surface = character.surface
  while ((walk.groundRounds ?? 0) < GROUND_ROUNDS) {
    if ((walk.groundRounds ?? 0) > 0 && walk.groundAll !== true) return false
    const round = (walk.groundRounds ?? 0) + 1
    walk.groundRounds = round
    const chunks = ungeneratedChunksAround(character.position, walk.goal, (d * round) / 2, GROUND_CAP, (cx, cy) => surface.is_chunk_generated({ x: cx, y: cy }), GROUND_SCAN_CAP)
    walk.groundAll = chunks.length < GROUND_CAP
    if (chunks.length === 0) continue
    for (const c of chunks) surface.request_to_generate_chunks({ x: c.x * 32 + 16, y: c.y * 32 + 16 }, 0)
    storage.walkGroundAt = tick
    walk.groundChunks = chunks
    walk.groundUntil = tick + GROUND_WAIT_TICKS
    walk.groundCheckAt = tick + GROUND_CHECK_TICKS
    walk.escapes = 0
    walk.standTries = 0
    walk.standIn = undefined
    walk.phase = "ground-wait"
    log(string.format("[rival-engineers] walk: no path from %.1f,%.1f to %.1f,%.1f; generating %d chunks around the way (round %d) and asking again", character.position.x, character.position.y, walk.goal.x, walk.goal.y, chunks.length, round))
    return true
  }
  return false
}

export function stepWalk(character: LuaEntity, walk: WalkState, stats: ActionStats, config: Config, tick: number): StepResult {
  // A drive first: it ends out of the vehicle (picked up again), and the walk goes on on foot.
  if (walk.drive !== undefined) return stepDrive(character, walk, stats, config, tick)
  if (arrived(character, walk)) {
    stopWalking(character)
    if (walk.requestId !== undefined) forgetPathRequest(walk.requestId)
    return "done"
  }

  if (walk.phase === "escape") {
    const to = walk.escapeTo!
    if (distance(character.position, to) < 0.25 || tick >= walk.escapeUntil!) {
      stopWalking(character)
      walk.phase = "request"
    } else {
      const direction = directionTowards(to.x - character.position.x, to.y - character.position.y)
      if (direction !== undefined) character.walking_state = { walking: true, direction: direction as defines.direction }
      stats.walkTicks++
      return "running"
    }
  }

  if (walk.phase === "retry-wait") {
    if (tick < walk.retryAtTick!) return "running"
    walk.phase = "request"
  }

  if (walk.phase === "ground-wait") {
    if (tick < walk.groundUntil!) {
      if (tick < (walk.groundCheckAt ?? 0)) return "running"
      walk.groundCheckAt = tick + GROUND_CHECK_TICKS
      if ((walk.groundChunks ?? []).some((c) => !character.surface.is_chunk_generated(c))) return "running"
    }
    walk.groundChunks = undefined
    walk.phase = "request"
  }

  if (walk.phase === "request") {
    stopWalking(character)
    walk.driveAt = undefined // planned again on the new path
    walk.requestId = walk.standIn !== undefined ? requestCharacterPath(character, walk.standIn, STAND_RADIUS) : requestCharacterPath(character, walk.goal, pathRadiusFor(character, walk.reach, walk.radius))
    walk.phase = "pending"
    return "running"
  }

  if (walk.phase === "pending") {
    const request = getPathRequest(walk.requestId!)
    if (!request) {
      // The request was lost (e.g. storage migrated); ask again.
      walk.phase = "request"
      return "running"
    }
    if (request.status === "pending") return "running"
    forgetPathRequest(walk.requestId!)
    walk.requestId = undefined
    if (request.status === "failed") {
      if (request.tryAgainLater && walk.busyRetries < MAX_BUSY_RETRIES) {
        walk.busyRetries++
        walk.retryAtTick = tick + BUSY_RETRY_TICKS
        walk.phase = "retry-wait"
        return "running"
      }
      if (!request.tryAgainLater && unstack(character, stats)) {
        walk.phase = "request"
        return "running"
      }
      if (!request.tryAgainLater && (walk.escapes ?? 0) < MAX_ESCAPES) {
        const spot = escapeSpot(character, walk.escapes ?? 0)
        if (spot) {
          walk.escapes = (walk.escapes ?? 0) + 1
          walk.escapeTo = spot
          walk.escapeUntil = tick + ESCAPE_TICKS
          walk.phase = "escape"
          return "running"
        }
      }
      // B257: a reach walk tries concrete spots in reach before it gives up.
      if (!request.tryAgainLater && walk.reach !== undefined && (walk.standTries ?? 0) < MAX_STAND_TRIES) {
        const spot = standInSpot(character, walk.goal, standInRadius(character, walk), walk.standTries ?? 0)
        walk.standTries = (walk.standTries ?? 0) + 1
        if (spot !== undefined) {
          walk.standIn = spot
          walk.phase = "request"
          return "running"
        }
        walk.standTries = MAX_STAND_TRIES
      }
      if (!request.tryAgainLater && askForGround(character, walk, tick)) return "running"
      if (!request.tryAgainLater) log(string.format("[rival-engineers] walk: no path from %.1f,%.1f to %.1f,%.1f (radius %.2f, %d escapes)", character.position.x, character.position.y, walk.goal.x, walk.goal.y, pathRadiusFor(character, walk.reach, walk.radius), walk.escapes ?? 0))
      return { fail: "no-path", detail: request.tryAgainLater ? "pathfinder busy" : "pathfinder found no path" }
    }
    const waypoints: MapPosition[] = []
    for (const wp of request.path!) waypoints.push({ x: wp.position.x, y: wp.position.y })
    walk.waypoints = waypoints
    walk.index = 0
    walk.tracker = newProgressTracker(tick)
    walk.phase = "follow"
    stats.pathTiles += pathLength(character.position, waypoints)
    planDrive(character, walk, waypoints, config)
  }

  // phase === "follow"
  const waypoints = walk.waypoints!
  if (config.benchmarkWalkTiles > 0) {
    const moved = teleportAlong(character, waypoints, walk.index, config.benchmarkWalkTiles)
    if (moved > walk.index) {
      walk.index = moved
      stats.walkTicks++
      return "running"
    }
  }
  // The planned drive starts once the walk reaches open ground.
  if (walk.driveAt !== undefined && walk.index >= walk.driveAt) {
    stopWalking(character)
    startDrive(character, walk, config)
    if (walk.drive !== undefined) return "running"
  }
  const pos = character.position
  walk.index = nextWaypointIndex(pos, waypoints, walk.index, WAYPOINT_TOLERANCE, Math.min(WAYPOINT_TOLERANCE, walk.radius / 2))
  if (walk.index >= waypoints.length) {
    // The path ended but we are not there (goal moved, or the reach goal is not satisfiable from here).
    return repath(character, walk, stats, config, "unreachable")
  }
  const wp = waypoints[walk.index]
  if (updateProgress(walk.tracker, walk.index, distance(pos, wp), tick, config.stuckTicks)) {
    if (!(config.debugTeleportWhenStuck && teleportAhead(character, walk, stats, config, tick))) {
      return repath(character, walk, stats, config, "stuck")
    }
  }
  const direction = directionTowards(wp.x - pos.x, wp.y - pos.y)
  if (direction === undefined) return "running"
  character.walking_state = { walking: true, direction: direction as defines.direction }
  stats.walkTicks++
  return "running"
}
