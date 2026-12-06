// M7d.5: removals go through Factorio's own deconstruction orders, as a player's deconstruction planner does: a clear
// job marks its target, construction robots in range take it down, and the crew does the rest. Orders are only issued
// once the faction has a roboport network (a marked machine stops working, and without robots nothing would come).

import { LuaEntity } from "factorio:runtime"
import { JobId } from "../shared/ids"
import { FactionState, JobPayload } from "./types"

/** Whether the faction has a roboport network on `surface`. */
export function hasNetwork(faction: FactionState, surface: string): boolean {
  const networks = game.forces[faction.force]?.logistic_networks[surface]
  return networks !== undefined && networks.some((n) => n.valid && n.cells.length > 0)
}

/** B347: whether a network of the faction with construction robots has `target` in its construction range. */
export function robotsReach(faction: FactionState, target: LuaEntity): boolean {
  for (const n of game.forces[faction.force]?.logistic_networks[target.surface.name] ?? []) {
    if (!n.valid || n.all_construction_robots <= 0) continue
    for (const c of n.cells) if (c.valid && c.is_in_construction_range(target.position)) return true
  }
  return false
}

/** Marks a clear job's target for deconstruction (once) and remembers the order. Returns whether it is marked. */
export function orderRemoval(faction: FactionState, job: JobId, p: Extract<JobPayload, { kind: "clear" }>): boolean {
  if (p.robotOrdered === true) return true
  if (!p.target.valid) return false
  // M7d (D83): the crew blasts cliffs itself (robots need cliff explosives in a logistic network to do it).
  if (p.blast !== undefined) return false
  // B347 (d97f44 seed 44444, 14.1 h): only a target some network's robots can reach. A marked entity stops working at
  // once (a marked belt carries nothing), and with no robot in range only the crew's clear job removes it: a trunk
  // belt outside every construction area, marked when a new lab tap was planned, froze the blue-pack trunk for all
  // four lab clusters for 30+ game-min. Out of range, the crew clears it unmarked (`robotWork` marks it later if a
  // network comes to reach it within the robots' window).
  if (!p.target.to_be_deconstructed() && !robotsReach(faction, p.target)) return false
  p.robotOrdered = p.target.to_be_deconstructed() || p.target.order_deconstruction(faction.force)
  if (p.robotOrdered) {
    faction.deconOrders ??= []
    faction.deconOrders.push({ job, target: p.target })
  }
  return p.robotOrdered
}

/**
 * Cancels the orders of clear jobs that ended (failed, or dropped by a replan) with their target still standing, so the
 * robots never remove what the plan kept; forgets the orders that are done.
 */
export function sweepOrders(faction: FactionState): void {
  const orders = faction.deconOrders
  if (orders === undefined || orders.length === 0) return
  const kept: { job: JobId; target: LuaEntity }[] = []
  const ended: LuaEntity[] = []
  for (const o of orders) {
    if (!o.target.valid) continue
    const job = faction.board.jobs[o.job]
    if (job !== undefined && (job.status === "open" || job.status === "claimed")) kept.push(o)
    else ended.push(o.target)
  }
  // A replan can drop a clear job and queue a new one for the same target: that one keeps the order.
  for (const e of ended) if (!kept.some((o) => o.target === e) && e.to_be_deconstructed()) e.cancel_deconstruction(faction.force)
  faction.deconOrders = kept
}

/**
 * Empty stacks the crew leaves in a storage chest of a roboport network, for what the robots bring back (agent guess,
 * proposed). m7-b222 seed 222: the crew's depots were the network's storage chests and it filled them all with ore,
 * coal and plates from picked-up belts; every robot then hovered holding its cargo and nothing more was built.
 */
export const ROBOT_STORAGE_RESERVE = 16

/** Whether `chest` is a storage chest in a roboport network (robots unload there). */
function robotStorage(chest: LuaEntity): boolean {
  return chest.type === "logistic-container" && chest.prototype.logistic_mode === "storage" && chest.logistic_network !== undefined
}

/** How many `item` the crew may put into `chest`: what fits, less the robots' reserved stacks in a network storage chest. */
export function crewInsertable(chest: LuaEntity, item: string): number {
  const inv = chest.get_inventory(defines.inventory.chest)!
  const room = inv.get_insertable_count(item)
  if (room <= 0 || !robotStorage(chest)) return room
  const empty = inv.count_empty_stacks()
  const stack = prototypes.item[item]?.stack_size ?? 1
  // `room` is the partial stacks' room plus the empty stacks': keep ROBOT_STORAGE_RESERVE of the empty ones.
  return math.max(0, room - math.min(empty, ROBOT_STORAGE_RESERVE) * stack)
}

/** Empty stacks the crew may fill in `chest` (its depot room). */
export function crewFreeStacks(chest: LuaEntity): number {
  const empty = chest.get_inventory(defines.inventory.chest)!.count_empty_stacks()
  return robotStorage(chest) ? math.max(0, empty - ROBOT_STORAGE_RESERVE) : empty
}

/** Empty stacks in the faction's depots that are network storage chests, and whether it has any (robots' room). */
export function robotStorageRoom(chests: LuaEntity[]): { has: boolean; free: number } {
  let has = false
  let free = 0
  for (const c of chests) {
    if (!c.valid || !robotStorage(c)) continue
    has = true
    free += c.get_inventory(defines.inventory.chest)!.count_empty_stacks()
  }
  return { has, free }
}

