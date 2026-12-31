import { LuaEntity, MapPosition } from "factorio:runtime"
import { ProgressTracker } from "./steering"

// Data shapes for the Character Controller. Everything here lives in `storage`, so it must be plain
// tables: no class instances, functions or metatables.

/** What a caller asks a controller to do (SPEC §5.1). */
/**
 * D38 opportunistic crafting: "start" queues the crafts and finishes at once (they run while the character walks and
 * works); "await" waits until the crafting queue is empty. Absent: queue and wait (one action).
 */
export type CraftMode = "start" | "await"

export type ActionSpec =
  /** Walk until within `radius` (default 1) of `goal`. */
  | { kind: "walk"; goal: MapPosition; radius?: number }
  /**
   * Mine `target` (a resource, tree, rock...) or the resource at `position`. With `count`, stop after
   * that many of the primary product. Without it (or when the target is depleted first), mine until the
   * target is gone.
   */
  | { kind: "mine"; target?: LuaEntity; position?: MapPosition; count?: number }
  /** Hand-craft `count` crafts of `recipe` at real speed. */
  | { kind: "craft"; recipe: string; count: number; mode?: CraftMode }
  /**
   * Place one `item` at `position` facing `direction` (default north). With `ghost`, fill that ghost like a
   * player building over it: the player's build check runs with the ghost present (ghosts don't collide),
   * then the item is consumed and the ghost revived, so it keeps its settings. On failure the ghost stays.
   */
  | { kind: "place"; item: string; position: MapPosition; direction?: defines.direction; ghost?: LuaEntity }
  /**
   * Move `count` of `item` from the character into `entity`. Strict by default. With `allowPartial`, moves
   * what the character has (up to `count`) and what fits; it fails only if the character has none.
   */
  | { kind: "insert"; entity: LuaEntity; item: string; count: number; allowPartial?: boolean }
  /**
   * M7d (D82 b): wear one `item` from the main inventory: an armour goes into the armour slot (the one worn before, if
   * any, back into the main inventory), equipment into the worn armour's grid. Fails `missing-item` without the item
   * and `no-room` when the grid has no space for it (or there is no armour with a grid).
   */
  | { kind: "equip"; item: string; fillers?: string[] }
  /** M7d (D83): destroy a cliff by throwing `item` (a cliff-destroying capsule) at it from within its range. */
  | { kind: "blast"; target: LuaEntity; item: string }
  /** D82 a: fast-replace `target` with `name`, paying `item` from the main inventory (the old one comes back). */
  | { kind: "upgrade"; target: LuaEntity; name: string; item: string; at?: { x: number; y: number }; pair?: LuaEntity }
  /** M7d (D83): fill the water tile at `position` (top-left corner) with `item` (landfill) from within reach. */
  | { kind: "fill"; position: MapPosition; item: string }
  /**
   * Move `count` of `item` from `entity` into the character. Strict by default: fails with `not-enough`
   * if fewer are there. With `allowPartial`, takes whatever is there up to `count`, like a player
   * grabbing a stack; it fails only if there is none at all.
   */
  | { kind: "take"; entity: LuaEntity; item: string; count: number; allowPartial?: boolean }
  /** Mine a placed entity back into the inventory. */
  | { kind: "pickUp"; entity: LuaEntity }

export type ActionKind = ActionSpec["kind"]

export type ActionStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled"

/** Why an action failed. Stable strings: M2's Job Board branches on them. */
export type FailureReason =
  | "character-invalid"
  | "no-path"
  | "stuck"
  | "unreachable"
  | "target-invalid"
  | "not-minable"
  | "inventory-full"
  | "stalled"
  | "unknown-recipe"
  | "recipe-locked"
  | "not-handcraftable"
  | "missing-ingredients"
  | "craft-interrupted"
  | "not-placeable"
  | "missing-item"
  | "cannot-place"
  | "target-full"
  | "not-enough"
  | "no-room"

/** When to stop walking early: the action's target is within the engine's reach. */
export type ReachGoal =
  | { kind: "entity"; entity: LuaEntity }
  | { kind: "resource"; entity: LuaEntity }
  | { kind: "build"; position: MapPosition }

export interface WalkState {
  goal: MapPosition
  /** Arrive when within this distance of `goal`. */
  radius: number
  reach?: ReachGoal
  phase: "request" | "pending" | "retry-wait" | "follow" | "escape" | "ground-wait"
  requestId?: number
  retryAtTick?: number
  waypoints?: MapPosition[]
  index: number
  tracker: ProgressTracker
  /** Re-paths done so far (stuck, or path ended short of the goal). */
  repaths: number
  /** Pathfinder "try again later" answers so far. */
  busyRetries: number
  teleports: number
  /** Escapes so far: steps out of a spot the pathfinder can't start from (e.g. wedged between machines). */
  escapes?: number
  escapeTo?: MapPosition
  escapeUntil?: number
  /** B257: a concrete spot in reach the walk aims at instead of `goal` (after a no-path to the goal's radius). */
  standIn?: MapPosition
  /** B257: stand-in spots tried so far. */
  standTries?: number
  /** eff2 seed 3333: rounds of ungenerated ground asked for after a no-path; the chunks being generated; until when. */
  groundRounds?: number
  groundChunks?: { x: number; y: number }[]
  groundUntil?: number
  groundCheckAt?: number
  /** The last round requested every chunk it found (not capped): a wider round can add new ground. */
  groundAll?: boolean
  /** User request 2026-12-08: the drive in progress (`drive.ts`). */
  drive?: DriveState
  /** This walk has driven (or tried to): the rest of it is on foot. */
  drove?: boolean
  /** The planned drive (`drive.ts` planDrive): it starts at this waypoint of the walking path and ends at `driveTo`. */
  driveAt?: number
  driveTo?: MapPosition
}

/** A drive on a long walk (`drive.ts`). */
export interface DriveState {
  phase: "pending" | "follow"
  /** When the route was asked for. */
  asked?: number
  /** Where the drive ends (the last open ground on the walking path). */
  target: MapPosition
  requestId?: number
  /** Where the vehicle is placed (the route's start). */
  spot: MapPosition
  waypoints?: MapPosition[]
  index: number
  since?: number
  /** The route's length (tiles). */
  length?: number
  /** fx8: route length from each waypoint to the route's end (tiles), so the car brakes in time to stop on its route. */
  rest?: number[]
  /** B651: least route left (tiles) when the car last got nearer its end. */
  nearest?: number
  /** Ticks without getting nearer in a row; reverse ticks left; reverses so far. */
  stopped: number
  reverse: number
  reverses: number
  /** fx8: the farthest the car's centre got from its route (tiles), and in which phase (turn, arrive, reverse, lane). */
  offRoute?: number
  offPhase?: string
}

/** Counters reported with the result, for telemetry and tests. */
export interface ActionStats {
  repaths: number
  teleports: number
  /** Sum of the lengths of every path followed. */
  pathTiles: number
  walkTicks: number
  /** Items mined, crafted, inserted or taken. */
  items: number
  /** Drives started, their route tiles and the ticks spent driving (`drive.ts`). */
  drives?: number
  driveTiles?: number
  driveTicks?: number
  /** fx8: the farthest any drive's car centre got from its route (tiles). */
  driveOffRoute?: number
}

export interface ActionRecord {
  id: number
  controller: number
  spec: ActionSpec
  status: ActionStatus
  reason?: FailureReason
  /** Human-readable detail for logs. */
  detail?: string
  queuedTick: number
  startedTick?: number
  finishedTick?: number
  stats: ActionStats

  // Runtime state of a running action.
  phase?: "start" | "approach" | "work"
  walk?: WalkState
  target?: LuaEntity
  item?: string
  baseline?: number
  /** Mine: a tree or rock over the ore being mined first, and how many such were cleared (count as progress). */
  obstacle?: LuaEntity
  cleared?: number
  /** Mine: the obstacle is out of reach, so the action walks to it first. */
  obstacleFar?: boolean
  /** Mine / pick up: the last point where the target was the selected entity. */
  minePoint?: MapPosition
  goalCount?: number
  lastProgressTick?: number
  lastProgressValue?: number
  /** A `place` action places on this tick or later (hand speed). */
  readyTick?: number
  /** The entity a `place` action created. */
  placed?: LuaEntity
  /**
   * Mine / pick up: the box the target (or a covering obstacle) covered while it was valid. Character mining raises
   * no event the terrain model listens to (M6a.2, seed 222), so the ground is rescanned when it vanishes.
   */
  goneBox?: { surface: string; left: MapPosition; right: MapPosition }
  /** Fill: the land spots within reach still to try (nearest the member first) when a walk finds no path. */
  stands?: MapPosition[]
  /** Mine: the box a covering obstacle (tree/rock) covered, for the same rescan. */
  obstacleBox?: { surface: string; left: MapPosition; right: MapPosition }
}

export interface ControllerState {
  id: number
  character: LuaEntity
  /** Action ids, in order. The first one is running. */
  queue: number[]
  /** Finished action ids, oldest first; trimmed to keep storage bounded. */
  finished: number[]
  dead: boolean
  /** Debug reach multiplier currently applied to the character (undefined = 1). */
  reachMultiplier?: number
}
