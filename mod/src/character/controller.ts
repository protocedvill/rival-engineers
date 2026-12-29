import { isBelt } from "../world/line-pieces"
import { onHandCrafted } from "./triggers"
import { LuaEntity, LuaForce, LuaProfiler, MapPosition, Product } from "factorio:runtime"
import { Config, getConfig } from "../config"
import { distance } from "./steering"
import { ActionRecord, ActionSpec, ActionStatus, ControllerState, FailureReason, ReachGoal } from "./types"
import { newWalk, reachSatisfied, stepWalk, StepResult, stopWalking } from "./walk"
import { leaveVehicle } from "./drive"
import { forgetPathRequest } from "./pathing"
import { findEntities } from "../work"
import { noteTaken } from "../modules/buffers"
import * as BI from "./belt-items"
import { markDirty } from "../planner/terrain"
import { blastProjectile, blastRange, FILL_REACH_MARGIN, fillTile } from "./cliffs"
import { pickStands, Spot } from "./stands"

// Character Controller (SPEC §5.1): one per character body. Each controller runs a queue of actions;
// each action is a resumable state machine stepped once per tick from on_tick, under a per-tick budget.
// All state lives in storage.actions / storage.controllers, so a save/load resumes mid-action.

/** Finished actions kept per controller for status queries before they are dropped from storage. */
const FINISHED_KEPT = 64

// ---------------------------------------------------------------------------------------------------
// Queue API (used by M2's Job Board and the remote interface)

export function createController(character: LuaEntity): number {
  const id = storage.nextControllerId++
  storage.controllers[id] = { id, character, queue: [], finished: [], dead: false }
  storage.controllerOrder.push(id)
  return id
}

export function getController(id: number): ControllerState | undefined {
  return storage.controllers[id]
}

/** Cancels everything and forgets the controller and its actions. */
export function destroyController(id: number): void {
  const ctrl = storage.controllers[id]
  if (!ctrl) return
  cancelAll(id)
  for (const actionId of ctrl.finished) delete storage.actions[actionId]
  delete storage.controllers[id]
  const order = storage.controllerOrder
  const index = order.indexOf(id)
  if (index >= 0) order.splice(index, 1)
}

/** Queues an action and returns its id. A dead controller fails it immediately. */
export function enqueue(controllerId: number, spec: ActionSpec): number {
  const ctrl = storage.controllers[controllerId]
  assert(ctrl, `no controller ${controllerId}`)
  const id = storage.nextActionId++
  storage.actions[id] = {
    id,
    controller: controllerId,
    spec,
    status: "queued",
    queuedTick: game.tick,
    stats: { repaths: 0, teleports: 0, pathTiles: 0, walkTicks: 0, items: 0 },
  }
  ctrl.queue.push(id)
  if (ctrl.dead) finishAll(ctrl, "failed", "character-invalid")
  return id
}

export function getAction(id: number): ActionRecord | undefined {
  return storage.actions[id]
}

export function actionStatus(id: number): ActionStatus | undefined {
  return storage.actions[id]?.status
}

export function isIdle(controllerId: number): boolean {
  const ctrl = storage.controllers[controllerId]
  return !ctrl || ctrl.queue.length === 0
}

/**
 * Cancels a queued or running action. A running action stops walking and mining at once. A running
 * craft also cancels the crafts it queued, which returns their ingredients.
 */
export function cancel(actionId: number): boolean {
  const action = storage.actions[actionId]
  if (!action || (action.status !== "queued" && action.status !== "running")) return false
  const ctrl: ControllerState | undefined = storage.controllers[action.controller]
  if (ctrl !== undefined) finish(ctrl, action, "cancelled")
  return true
}

/**
 * B429: moves actions (in this order) behind everything else queued, without finishing them: a member waiting for its
 * hand-crafts works on meanwhile and collects them after. A running one starts over when its turn comes; only waits
 * ("await" crafts) and actions not started yet may be moved.
 */
export function postpone(controllerId: number, actionIds: number[]): void {
  const ctrl = storage.controllers[controllerId]
  if (ctrl === undefined) return
  for (const id of actionIds) {
    const index = ctrl.queue.indexOf(id)
    if (index < 0) continue
    ctrl.queue.splice(index, 1)
    ctrl.queue.push(id)
    const action = storage.actions[id]
    if (action.status === "running") {
      action.status = "queued"
      action.phase = undefined
    }
  }
}

export function cancelAll(controllerId: number): void {
  const ctrl: ControllerState | undefined = storage.controllers[controllerId]
  if (ctrl !== undefined) finishAll(ctrl, "cancelled")
}

// ---------------------------------------------------------------------------------------------------
// Scheduler

let tickProfiler: { total: LuaProfiler; tick: LuaProfiler } | undefined

/** Measurement only: accumulate the controllers' on_tick time into `total` (no gameplay effect). */
export function setControllerProfiler(total: LuaProfiler | undefined): void {
  tickProfiler = total ? { total, tick: helpers.create_profiler(true) } : undefined
}

export function onControllerTick(): void {
  const order = storage.controllerOrder
  const n = order.length
  if (n === 0) return
  if (tickProfiler) tickProfiler.tick.reset() // reset() starts from zero; restart() would resume
  const config = getConfig()
  const tick = game.tick
  // Budget: at most controllerStepsPerTick busy controllers per tick, round-robin. Idle ones are free.
  const cursor = storage.schedulerCursor % n
  let stepped = 0
  let visited = 0
  while (visited < n && stepped < config.controllerStepsPerTick) {
    const ctrl = storage.controllers[order[(cursor + visited) % n]]
    visited++
    if (ctrl && !ctrl.dead && ctrl.queue.length > 0) {
      stepController(ctrl, config, tick)
      stepped++
    } else if (ctrl && !ctrl.dead && !ctrl.character.valid) {
      stepController(ctrl, config, tick) // marks it dead
    }
  }
  storage.schedulerCursor = (cursor + visited) % n
  if (tickProfiler) {
    tickProfiler.tick.stop()
    tickProfiler.total.add(tickProfiler.tick)
  }
}

function stepController(ctrl: ControllerState, config: Config, tick: number): void {
  if (ctrl.dead) return
  if (!ctrl.character.valid) {
    ctrl.dead = true
    finishAll(ctrl, "failed", "character-invalid")
    return
  }
  applyReachMultiplier(ctrl, config.debugReachMultiplier)
  const actionId = ctrl.queue[0]
  if (actionId === undefined) return
  const action = storage.actions[actionId]
  if (action.status === "queued") {
    action.status = "running"
    action.startedTick = tick
    action.phase = "start"
  }
  const result = stepAction(ctrl.character, action, config, tick)
  if (result === "running") return
  if (result === "done") finish(ctrl, action, "succeeded")
  else finish(ctrl, action, "failed", result.fail, result.detail)
}

function finish(ctrl: ControllerState, action: ActionRecord, status: ActionStatus, reason?: FailureReason, detail?: string): void {
  if (action.status === "running" && ctrl.character.valid) {
    stopCharacter(ctrl.character)
    // Crafting runs one action at a time, so every craft still queued was started by this action.
    if (action.spec.kind === "craft" && status !== "succeeded") cancelQueuedCrafts(ctrl.character)
  } else if (action.spec.kind === "craft" && action.spec.mode === "await" && status !== "succeeded" && ctrl.character.valid) {
    // D38: a background craft's wait cancelled before it ran: its crafts are still queued; give the ingredients back.
    cancelQueuedCrafts(ctrl.character)
  }
  action.status = status
  action.reason = reason
  action.detail = detail
  action.finishedTick = game.tick
  // Codex review (D101): a walk dropped mid-request leaves its path request in storage for good.
  if (action.walk?.requestId !== undefined) forgetPathRequest(action.walk.requestId)
  if (action.walk?.drive?.requestId !== undefined) forgetPathRequest(action.walk.drive.requestId)
  action.walk = undefined
  action.phase = undefined
  const index = ctrl.queue.indexOf(action.id)
  if (index >= 0) ctrl.queue.splice(index, 1)
  ctrl.finished.push(action.id)
  while (ctrl.finished.length > FINISHED_KEPT) delete storage.actions[ctrl.finished.shift()!]
}

function finishAll(ctrl: ControllerState, status: ActionStatus, reason?: FailureReason): void {
  // Copy: finish() removes from the queue.
  const ids = [...ctrl.queue]
  for (const id of ids) finish(ctrl, storage.actions[id], status, reason)
}

function cancelQueuedCrafts(character: LuaEntity): void {
  // Cancel from the back; a bounded loop in case the engine keeps an entry.
  for (let guard = 0; guard < 100 && character.crafting_queue_size > 0; guard++) {
    const queue = character.crafting_queue!
    const last = queue[queue.length - 1]
    character.cancel_crafting({ index: last.index, count: last.count })
  }
}

/**
 * Debug only (breaks player parity): scales the character's build, reach and resource reach through the
 * player-equivalent per-character bonuses. Applied lazily whenever the configured multiplier changes.
 */
function applyReachMultiplier(ctrl: ControllerState, multiplier: number): void {
  if ((ctrl.reachMultiplier ?? 1) === multiplier) return
  const character = ctrl.character
  const proto = character.prototype
  // The bonuses are whole tiles (uint), so round down.
  character.character_build_distance_bonus = math.floor((proto.build_distance ?? 0) * (multiplier - 1))
  character.character_reach_distance_bonus = math.floor((proto.reach_distance ?? 0) * (multiplier - 1))
  character.character_resource_reach_distance_bonus = math.floor((proto.reach_resource_distance ?? 0) * (multiplier - 1))
  ctrl.reachMultiplier = multiplier
}

function stopCharacter(character: LuaEntity): void {
  leaveVehicle(character, getConfig())
  stopWalking(character)
  character.mining_state = { mining: false }
}

// ---------------------------------------------------------------------------------------------------
// Actions

function fail(reason: FailureReason, detail?: string): StepResult {
  return { fail: reason, detail }
}

function itemCount(character: LuaEntity, item: string): number {
  return character.get_main_inventory()!.get_item_count(item)
}

function stepAction(character: LuaEntity, action: ActionRecord, config: Config, tick: number): StepResult {
  const spec = action.spec
  switch (spec.kind) {
    case "walk":
      if (action.phase === "start") {
        action.walk = newWalk(spec.goal, Math.max(0.5, spec.radius ?? 1), undefined, tick)
        action.phase = "approach"
      }
      return stepWalk(character, action.walk!, action.stats, config, tick)
    case "mine":
      return stepMine(character, action, spec, config, tick)
    case "craft":
      return stepCraft(character, action, spec, config, tick)
    case "place":
      return stepPlace(character, action, spec, config, tick)
    case "insert":
    case "take":
      return stepTransfer(character, action, spec, config, tick)
    case "equip":
      return stepEquip(character, spec)
    case "blast":
      return stepBlast(character, action, spec, config, tick)
    case "fill":
      return stepFill(character, action, spec, config, tick)
    case "upgrade":
      return stepUpgrade(character, action, spec, config, tick)
    case "pickUp":
      return stepPickUp(character, action, spec, config, tick)
  }
}

/** Walks until the reach goal is satisfied. Returns "done" once in reach. */
function approach(character: LuaEntity, action: ActionRecord, reach: ReachGoal, goal: MapPosition, config: Config, tick: number): StepResult {
  if (!action.walk) {
    if (reachSatisfied(character, reach)) return "done"
    action.walk = newWalk(goal, 0, reach, tick)
  }
  const result = stepWalk(character, action.walk, action.stats, config, tick)
  if (result !== "running") action.walk = undefined
  return result
}

/** Stall detection for long-running work: `progress` must keep increasing. */
function stalled(action: ActionRecord, progress: number, config: Config, tick: number): boolean {
  if (action.lastProgressValue === undefined || progress > action.lastProgressValue + 1e-6) {
    action.lastProgressValue = progress
    action.lastProgressTick = tick
    return false
  }
  return tick - action.lastProgressTick! > config.actionStallTicks
}

function startWork(action: ActionRecord, tick: number): void {
  action.phase = "work"
  action.lastProgressTick = tick
  action.lastProgressValue = undefined
}

function primaryProduct(entity: LuaEntity): string | undefined {
  const products = entity.prototype.mineable_properties.products
  const first = products?.[0]
  return first?.type === "item" ? first.name : undefined
}

/** Points per side of the grid scanned over an entity's selection box for a spot where it is the one selected. */
const SELECT_GRID = 5

/**
 * A point where the character selects `entity` (mining acts on whatever is selected at the mining position), or
 * undefined. Tries `cached`, the centre, then a grid over the selection box, nearest to the character first. In a
 * dense forest the next tree's tall selection box covers a tree's centre and its whole collision box (B1). On success
 * the character's selection is left on `entity`.
 */
function selectPoint(character: LuaEntity, entity: LuaEntity, cached?: MapPosition): MapPosition | undefined {
  if (cached !== undefined) {
    character.update_selected_entity(cached)
    if (character.selected === entity) return cached
  }
  character.update_selected_entity(entity.position)
  if (character.selected === entity) return entity.position
  const box = entity.selection_box
  const x0 = box.left_top.x + 0.05
  const y0 = box.left_top.y + 0.05
  const w = box.right_bottom.x - 0.05 - x0
  const h = box.right_bottom.y - 0.05 - y0
  const points: { p: MapPosition; d: number; i: number }[] = []
  for (let i = 0; i < SELECT_GRID; i++) {
    for (let j = 0; j < SELECT_GRID; j++) {
      const p = { x: x0 + (w * i) / (SELECT_GRID - 1), y: y0 + (h * j) / (SELECT_GRID - 1) }
      points.push({ p, d: distance(character.position, p), i: points.length })
    }
  }
  points.sort((a, b) => (a.d !== b.d ? a.d - b.d : a.i - b.i))
  for (const c of points) {
    character.update_selected_entity(c.p)
    if (character.selected === entity) return c.p
  }
  return undefined
}

/** How deep a chain of trees/rocks covering each other is followed (tree over tree over the target). */
const MAX_COVER_DEPTH = 3

type MineStep = "mining" | "refused" | { approach: LuaEntity }

/** The box `e` covers, remembered while it is valid so its ground is rescanned once it is gone (M6a.2, seed 222: a
 *  character's mining raises no event the terrain model listens to). */
function boxOf(e: LuaEntity): { surface: string; left: MapPosition; right: MapPosition } {
  return { surface: e.surface.name, left: e.bounding_box.left_top, right: e.bounding_box.right_bottom }
}

function rescanGone(box: { surface: string; left: MapPosition; right: MapPosition } | undefined): void {
  if (box !== undefined) markDirty(box.surface, box.left, box.right)
}

/**
 * Starts or continues mining `target`. Mining acts on whatever is selected at the mining position, so mine from a
 * point of the target's selection box where the target itself is selected. If there is none, the entity covering it
 * decides: a ghost (a player would deconstruct it) or, over ore, a built entity (a player would pick it up: seed 77
 * lost two belts of an ore route to a stale hand-mining job) refuse the mining; a tree or rock is mined first, as by a
 * player, after walking into its reach if needed (B1: in dense forests the covering tree was often out of reach and
 * the action stalled).
 */
function mineTick(character: LuaEntity, target: LuaEntity, action?: ActionRecord): MineStep {
  let want = target
  for (let depth = 0; depth <= MAX_COVER_DEPTH; depth++) {
    const p = selectPoint(character, want, want === target ? action?.minePoint : undefined)
    if (p !== undefined) {
      if (want !== target && !character.can_reach_entity(want)) return { approach: want }
      if (want === target && action !== undefined) action.minePoint = p
      if (want !== target && action !== undefined) {
        action.obstacle = want
        action.obstacleBox = boxOf(want)
      }
      character.mining_state = { mining: true, position: p }
      return "mining"
    }
    character.update_selected_entity(want.position)
    const selected = character.selected
    if (!selected || !selected.valid) {
      character.mining_state = { mining: true, position: want.position }
      return "mining"
    }
    if (selected.type === "entity-ghost") return "refused"
    if (selected.type === "character") {
      // Someone stands in the way: wait (the stall check bounds it).
      character.mining_state = { mining: false }
      return "mining"
    }
    if (selected.type !== "tree" && selected.type !== "simple-entity") {
      // A built entity covers the whole target: mining would pick it up. Only the faction's own pick-ups may do that.
      if (target.type === "resource" || selected.force.name !== "neutral") return "refused"
    }
    want = selected
  }
  return "refused"
}

function stepMine(character: LuaEntity, action: ActionRecord, spec: Extract<ActionSpec, { kind: "mine" }>, config: Config, tick: number): StepResult {
  if (action.phase === "start") {
    let target = spec.target
    if (!target && spec.position) {
      const found = findEntities(character.surface, { position: spec.position, type: "resource", limit: 1 })
      target = found[0]
    }
    if (!target || !target.valid) return fail("target-invalid")
    if (!target.minable || !target.prototype.mineable_properties.minable) return fail("not-minable", target.name)
    action.target = target
    action.goneBox = boxOf(target)
    action.item = primaryProduct(target)
    action.baseline = action.item ? itemCount(character, action.item) : 0
    action.goalCount = spec.count
    action.phase = "approach"
  }
  const target = action.target!
  const gained = action.item ? itemCount(character, action.item) - action.baseline! : 0
  action.stats.items = gained
  if (action.goalCount !== undefined && gained >= action.goalCount) return "done"
  if (!target.valid) {
    rescanGone(action.goneBox) // depleted or mined away
    return "done"
  }
  if (action.obstacle !== undefined && !action.obstacle.valid) {
    // The character's mining stays on the mined-away obstacle: restart it so it picks the target up next tick.
    rescanGone(action.obstacleBox)
    action.obstacle = undefined
    action.obstacleBox = undefined
    action.cleared = (action.cleared ?? 0) + 1
    character.mining_state = { mining: false }
    return "running"
  }
  // While a covering tree or rock out of reach is in the way, walk to it instead of the target.
  const goal = action.obstacle !== undefined && action.obstacleFar ? action.obstacle : target
  const reach: ReachGoal = goal.type === "resource" ? { kind: "resource", entity: goal } : { kind: "entity", entity: goal }

  if (action.phase === "approach") {
    const result = approach(character, action, reach, goal.position, config, tick)
    if (result !== "done") return result
    startWork(action, tick)
  }
  if (!reachSatisfied(character, reach)) {
    action.phase = "approach"
    return "running"
  }
  action.obstacleFar = undefined
  if (action.item && !character.get_main_inventory()!.can_insert({ name: action.item, count: 1 })) {
    return fail("inventory-full", action.item)
  }
  if (stalled(action, gained + (action.cleared ?? 0) + character.character_mining_progress, config, tick)) return fail("stalled", "mining made no progress")
  const step = mineTick(character, target, action)
  if (step === "refused") return fail("not-minable", "a ghost or another entity covers the target")
  if (step !== "mining") {
    action.obstacle = step.approach
    action.obstacleBox = boxOf(step.approach)
    action.obstacleFar = true
    character.mining_state = { mining: false }
    action.phase = "approach"
    action.walk = undefined
  }
  return "running"
}

function productAmount(product: Product): number {
  if (product.amount !== undefined) return product.amount
  return product.amount_min ?? 1
}

/** Debug only (breaks player parity): craft at once when every direct ingredient is in the inventory. */
function instantCraft(character: LuaEntity, recipeName: string, count: number): boolean {
  const recipe = prototypes.recipe[recipeName]
  for (const ing of recipe.ingredients) {
    if (ing.type !== "item" || itemCount(character, ing.name) < ing.amount * count) return false
  }
  for (const ing of recipe.ingredients) character.remove_item({ name: ing.name, count: ing.amount * count })
  for (const product of recipe.products) {
    if (product.type === "item") character.insert({ name: product.name, count: productAmount(product) * count })
  }
  return true
}

function stepCraft(character: LuaEntity, action: ActionRecord, spec: Extract<ActionSpec, { kind: "craft" }>, config: Config, tick: number): StepResult {
  if (spec.mode === "await") return stepCraftAwait(character, action, spec, config, tick)
  if (action.phase === "start") {
    const recipe = prototypes.recipe[spec.recipe]
    if (!recipe) return fail("unknown-recipe", spec.recipe)
    if (!character.force.recipes[spec.recipe].enabled) return fail("recipe-locked", spec.recipe)
    const categories = character.prototype.crafting_categories
    if (!categories || !categories[recipe.category]) return fail("not-handcraftable", recipe.category)
    const product = recipe.main_product ?? recipe.products[0]
    if (!product || product.type !== "item") return fail("not-handcraftable", "no item product")
    action.item = product.name
    action.baseline = itemCount(character, product.name)
    action.goalCount = productAmount(product) * spec.count
    const craftable = character.get_craftable_count(spec.recipe)
    if (craftable < spec.count) return fail("missing-ingredients", `can craft ${craftable} of ${spec.count}`)
    if (config.debugInstantCraft && instantCraft(character, spec.recipe, spec.count)) {
      action.stats.items = action.goalCount
      return "done"
    }
    const started = character.begin_crafting({ recipe: spec.recipe, count: spec.count, silent: true })
    if (started < spec.count) return fail("missing-ingredients", `started ${started} of ${spec.count}`)
    // D38: queued; the crafts run while the character walks and works (an "await" action collects them).
    if (spec.mode === "start") return "done"
    startWork(action, tick)
  }
  const gained = itemCount(character, action.item!) - action.baseline!
  action.stats.items = gained
  if (gained >= action.goalCount!) {
    onHandCrafted(character.force as LuaForce, action.item!, gained)
    return "done"
  }
  if (character.crafting_queue_size === 0) return fail("craft-interrupted", `got ${gained} of ${action.goalCount}`)
  // Progress counts finished queue entries too: intermediates (a lab's circuits, gears, belts) each restart
  // crafting_queue_progress at 0, so a long chain of them must not look stalled.
  let queued = 0
  for (const q of character.crafting_queue ?? []) queued += q.count
  if (stalled(action, gained * 1000 - queued + character.crafting_queue_progress, config, tick)) return fail("stalled", "crafting made no progress")
  return "running"
}

/** D38: waits until the crafting queue (started by "start" crafts) is empty; fires the emulated craft triggers. */
function stepCraftAwait(character: LuaEntity, action: ActionRecord, spec: Extract<ActionSpec, { kind: "craft" }>, config: Config, tick: number): StepResult {
  if (action.phase === "start") {
    const recipe = prototypes.recipe[spec.recipe]
    const product = recipe?.main_product ?? recipe?.products[0]
    if (!recipe || !product || product.type !== "item") return fail("unknown-recipe", spec.recipe)
    action.item = product.name
    action.goalCount = productAmount(product) * spec.count
    startWork(action, tick)
  }
  if (character.crafting_queue_size === 0) {
    action.stats.items = action.goalCount!
    onHandCrafted(character.force as LuaForce, action.item!, action.goalCount!)
    return "done"
  }
  let queued = 0
  for (const q of character.crafting_queue ?? []) queued += q.count
  if (stalled(action, -queued + character.crafting_queue_progress, config, tick)) return fail("stalled", "crafting made no progress")
  return "running"
}

/**
 * B620 (`norepair` seed 1212121, 95 min): the game puts items that lie on the ground onto a belt built over them. A burner
 * drill whose chest was picked up first had dropped a stone there, and it rode the new iron belt to red science. The
 * member picks such items up before it builds the belt; what does not fit in its inventory stays.
 */
function pickUpUnder(character: LuaEntity, belt: string, at: MapPosition, direction: defines.direction): void {
  const p = prototypes.entity[belt]
  // A splitter lies on two tiles; which two depends on its direction.
  const turned = direction === defines.direction.east || direction === defines.direction.west
  const w = (turned ? p.tile_height : p.tile_width) / 2
  const h = (turned ? p.tile_width : p.tile_height) / 2
  for (const item of findEntities(character.surface, { type: "item-entity", area: { left_top: { x: at.x - w, y: at.y - h }, right_bottom: { x: at.x + w, y: at.y + h } } })) {
    if (!item.valid || !item.stack.valid_for_read) continue
    const got = character.insert(item.stack)
    if (got >= item.stack.count) item.destroy()
    else if (got > 0) item.stack.count -= got
  }
}

function stepPlace(character: LuaEntity, action: ActionRecord, spec: Extract<ActionSpec, { kind: "place" }>, config: Config, tick: number): StepResult {
  const itemProto = prototypes.item[spec.item]
  const entityName = itemProto?.place_result?.name
  if (!entityName) return fail("not-placeable", spec.item)
  if (itemCount(character, spec.item) < 1) return fail("missing-item", spec.item)
  if (action.phase === "start") action.phase = "approach"
  if (action.phase === "approach") {
    const result = approach(character, action, { kind: "build", position: spec.position }, spec.position, config, tick)
    if (result !== "done") return result
    action.phase = "work"
    // Hand speed (SPEC §5.7): a placement takes a moment once in reach, like a player aiming and clicking.
    // Belts are drag-placed, so they go faster.
    const belt = prototypes.entity[entityName].type === "transport-belt"
    action.readyTick = tick + (belt ? config.beltPlaceDelayTicks : config.placeDelayTicks)
  }
  if (tick < (action.readyTick ?? 0)) return "running"
  const direction = spec.direction ?? defines.direction.north
  // The player's build check: reach, collisions and placement rules.
  if (!character.can_place_entity({ name: entityName, position: spec.position, direction })) {
    return fail("cannot-place", `${entityName} at ${spec.position.x},${spec.position.y} (distance ${distance(character.position, spec.position)})`)
  }
  const ghost = spec.ghost
  if (ghost && !ghost.valid) return fail("target-invalid", "ghost removed")
  character.remove_item({ name: spec.item, count: 1 })
  if (isBelt(prototypes.entity[entityName].type)) pickUpUnder(character, entityName, spec.position, ghost?.direction ?? spec.direction ?? defines.direction.north)
  let entity: LuaEntity | undefined
  if (ghost) {
    // Like a player building over a ghost: the ghost becomes the entity and keeps its settings.
    const [, revived] = ghost.revive({ raise_revive: true })
    entity = revived ?? undefined
  } else {
    entity = character.surface.create_entity({
      name: entityName,
      position: spec.position,
      direction,
      force: character.force,
      raise_built: true,
    })
  }
  if (!entity) {
    character.insert({ name: spec.item, count: 1 })
    return fail("cannot-place", ghost ? "ghost revive failed" : "create_entity failed")
  }
  action.placed = entity
  action.stats.items = 1
  return "done"
}

/**
 * M7d (D82 b): wears one item from the main inventory (an instant player action, like dragging it onto the armour slot
 * or into the grid). Armour moves as an item stack so its grid and equipment move with it.
 */
/**
 * M7d (D83): walk to within the capsule's range of the cliff, throw it (the scripted projectile: a player-less character
 * cannot use a capsule, engine-capabilities "D83 finding") and wait for the cliff to go.
 */
function stepBlast(character: LuaEntity, action: ActionRecord, spec: Extract<ActionSpec, { kind: "blast" }>, config: Config, tick: number): StepResult {
  const target = spec.target
  if (action.phase === "start") {
    if (!target.valid) return "done"
    action.goneBox = boxOf(target)
    action.walk = newWalk(target.position, math.max(1, blastRange(spec.item) - 2), undefined, tick)
    action.phase = "approach"
  }
  if (!target.valid) {
    rescanGone(action.goneBox)
    return "done"
  }
  if (action.phase === "approach") {
    const r = stepWalk(character, action.walk!, action.stats, config, tick)
    if (r !== "done") return r
    const main = character.get_main_inventory()!
    if (main.get_item_count(spec.item) < 1) return fail("missing-item", spec.item)
    main.remove({ name: spec.item, count: 1 })
    character.surface.create_entity({ name: blastProjectile(spec.item), position: character.position, target: target.position, source: character, force: character.force, speed: 0.3 } as never)
    action.stats.items = 1
    startWork(action, tick)
    action.readyTick = tick
  }
  // The projectile lands within a second or two; a cliff still standing then was missed (moved target, odd shape).
  if (tick - (action.readyTick ?? tick) > config.actionStallTicks) return fail("stalled", "the blast left the cliff standing")
  return "running"
}

/**
 * D82 a: walk within reach of `target` and replace it where it stands with the better entity, as a player's fast
 * replace (`create_entity{fast_replace, character}`: recipe and contents stay, the old entity's item comes back to the
 * main inventory; engine-capabilities "D82 a finding"). The script call does not take the new item: the action does.
 */
function stepUpgrade(character: LuaEntity, action: ActionRecord, spec: Extract<ActionSpec, { kind: "upgrade" }>, config: Config, tick: number): StepResult {
  const target = spec.target
  if (!target.valid) {
    // Already replaced (by a robot, or an earlier try): done if the better entity stands there.
    const box = action.goneBox
    if (box !== undefined && character.surface.count_entities_filtered({ area: [box.left, box.right], name: spec.name, force: character.force }) > 0) return "done"
    return fail("target-invalid")
  }
  if (action.phase === "start") {
    action.goneBox = boxOf(target)
    action.phase = "approach"
  }
  if (action.phase === "approach") {
    const r = approach(character, action, { kind: "entity", entity: target }, target.position, config, tick)
    if (r !== "done") return r
    startWork(action, tick)
  }
  if (!character.can_reach_entity(target)) {
    action.phase = "approach"
    return "running"
  }
  const main = character.get_main_inventory()!
  const pair = spec.pair !== undefined && spec.pair.valid ? spec.pair : undefined
  if (main.get_item_count(spec.item) < (pair !== undefined ? 2 : 1)) return fail("missing-item", spec.item)
  // eff1 seed 11: an underground end is replaced only as the same end (`type`); without it the swap failed cannot-place.
  const ioType = target.type === "underground-belt" ? target.belt_to_ground_type : undefined
  // B438 (`mf23` seed 11, 5.4 h): a splitter set over a belt while another splitter stands on its second tile takes the
  // belt away and builds nothing (T2 "B438"). Refused before the call, the belt stays.
  const old = target.name
  const at = spec.at ?? target.position
  if (prototypes.entity[spec.name].type === "splitter") {
    const across = target.direction === defines.direction.north || target.direction === defines.direction.south
    const w = across ? 0.9 : 0.4
    const h = across ? 0.4 : 0.9
    const area = { left_top: { x: at.x - w, y: at.y - h }, right_bottom: { x: at.x + w, y: at.y + h } }
    for (const e of character.surface.find_entities_filtered({ area, type: "splitter" })) if (e !== target) return fail("cannot-place", `${spec.name} over ${old}: ${e.name} in the way`)
  }
  const made = character.surface.create_entity({ name: spec.name, position: spec.at ?? target.position, direction: target.direction, force: character.force, fast_replace: true, character, raise_built: true, type: ioType } as never)
  if (made === undefined) return fail("cannot-place", `${spec.name} over ${old}`)
  main.remove({ name: spec.item, count: 1 })
  action.placed = made
  action.stats.items = 1
  if (pair !== undefined) {
    // B500: the underground's other end right after, so the line is cut only for the walk between them.
    spec.target = pair
    spec.pair = undefined
    action.phase = "start"
    return "running"
  }
  return "done"
}

/**
 * M7d (D83): walk to within reach of the water tile and fill it with the item's tile (`set_tiles`: a player-less
 * character cannot build tiles from a cursor, engine-capabilities "D83 finding"), paid from the main inventory.
 */
/**
 * M7d (D83): free spots within `reach` of `centre`, nearest `character` first (tile centres; the engine's placement
 * check): the nearest in each direction around the tile and on each patch of ground (`pickStands`). The nearest may
 * still be no way out (a walkway sealed inside a module, a tile filled before as an island): the fill tries the next one
 * when the pathfinder finds no path.
 */
function fillStands(character: LuaEntity, centre: MapPosition, reach: number): MapPosition[] {
  const surface = character.surface
  const p = character.position
  const all: Spot[] = []
  const r = math.floor(reach)
  for (let dx = -r; dx <= r; dx++) {
    for (let dy = -r; dy <= r; dy++) {
      if (dx * dx + dy * dy > reach * reach) continue
      const c = { x: centre.x + dx, y: centre.y + dy }
      if (!surface.can_place_entity({ name: character.name, position: c })) continue
      all.push({ x: c.x, y: c.y, d: (c.x - p.x) ** 2 + (c.y - p.y) ** 2 })
    }
  }
  return pickStands(all, centre).map((s) => ({ x: s.x, y: s.y }))
}

function stepFill(character: LuaEntity, action: ActionRecord, spec: Extract<ActionSpec, { kind: "fill" }>, config: Config, tick: number): StepResult {
  const surface = character.surface
  const centre = { x: spec.position.x + 0.5, y: spec.position.y + 0.5 }
  const water = (): boolean => surface.get_tile(spec.position.x, spec.position.y).collides_with("water_tile")
  if (action.phase === "start") {
    if (!water()) return "done"
    // The tile itself is no walk goal (the pathfinder ends on land): walk to land within reach of it. Bench2 seed 3333:
    // the land nearest the *tile* was the tile filled just before it, an island in the lake the pathfinder cannot
    // reach, so the crossing stopped half filled. The land nearest the *member* is the shore it stands on.
    const reach = math.max(1, character.reach_distance - FILL_REACH_MARGIN)
    action.stands = fillStands(character, centre, reach)
    const stand = action.stands.shift()
    if (stand === undefined) return fail("unreachable", "no land within reach of the water tile")
    action.walk = newWalk(stand, 1, undefined, tick)
    action.phase = "approach"
  }
  const r = stepWalk(character, action.walk!, action.stats, config, tick)
  if (r !== "done" && r !== "running" && r.fail === "no-path") {
    const next = action.stands?.shift()
    if (next !== undefined) {
      action.walk = newWalk(next, 1, undefined, tick)
      return "running"
    }
  }
  if (r !== "done") return r
  if (!water()) return "done"
  const main = character.get_main_inventory()!
  if (main.get_item_count(spec.item) < 1) return fail("missing-item", spec.item)
  main.remove({ name: spec.item, count: 1 })
  surface.set_tiles([{ name: fillTile(spec.item), position: spec.position }], true)
  markDirty(surface.name, spec.position, { x: spec.position.x + 1, y: spec.position.y + 1 })
  action.stats.items = 1
  return "done"
}

function stepEquip(character: LuaEntity, spec: Extract<ActionSpec, { kind: "equip" }>): StepResult {
  const main = character.get_main_inventory()!
  const [stack] = main.find_item_stack(spec.item)
  if (stack === undefined) return fail("missing-item", spec.item)
  const worn = character.get_inventory(defines.inventory.character_armor)![0]
  const proto = prototypes.item[spec.item]
  // A carry item (construction robots for the personal roboport) is worn by holding it: fetching it was the work.
  if (proto.type !== "armor" && proto.place_as_equipment_result === undefined) return "done"
  if (proto.type === "armor") {
    if (worn.valid_for_read) return worn.swap_stack(stack) ? "done" : fail("no-room", "armour swap")
    return worn.transfer_stack(stack) ? "done" : fail("no-room", "armour slot")
  }
  const equipment = proto.place_as_equipment_result
  if (equipment === undefined) return fail("not-placeable", `${spec.item} is not equipment`)
  const grid = worn.valid_for_read ? worn.grid : undefined
  if (grid === undefined) return fail("no-room", `no armour grid for ${spec.item}`)
  if (grid.put({ name: equipment.name }) === undefined) {
    // Review fix: free cells are not a free shape (panels can split a 5x5 grid so no 2x4 exoskeleton fits). Like a
    // player, take the filler pieces out, put this one in, and put back what fits; the rest goes to the main inventory.
    const fillers = spec.fillers ?? []
    const out: string[] = []
    for (const eq of grid.equipment) {
      const name = eq.name
      const item = eq.prototype.take_result?.name ?? name
      if (fillers.indexOf(item) < 0) continue
      grid.take({ equipment: eq }) // eq is invalid from here
      out.push(name)
    }
    const placed = grid.put({ name: equipment.name }) !== undefined
    const back: Record<string, number> = {}
    for (const name of out) {
      if (grid.put({ name }) !== undefined) continue
      const item = prototypes.equipment[name].take_result?.name ?? name
      back[item] = (back[item] ?? 0) + 1
    }
    for (const item in back) {
      const n = main.insert({ name: item, count: back[item] })
      if (n < back[item]) character.surface.spill_item_stack({ position: character.position, stack: { name: item, count: back[item] - n } })
    }
    if (!placed) return fail("no-room", `${spec.item}: the grid is full`)
  }
  main.remove({ name: spec.item, count: 1 })
  return "done"
}

function stepTransfer(
  character: LuaEntity,
  action: ActionRecord,
  spec: Extract<ActionSpec, { kind: "insert" | "take" }>,
  config: Config,
  tick: number,
): StepResult {
  const entity = spec.entity
  if (!entity.valid) return fail("target-invalid")
  if (action.phase === "start") action.phase = "approach"
  if (action.phase === "approach") {
    const result = approach(character, action, { kind: "entity", entity }, entity.position, config, tick)
    if (result !== "done") return result
    action.phase = "work"
  }
  if (!character.can_reach_entity(entity)) {
    action.phase = "approach"
    return "running"
  }
  const item = spec.item
  if (spec.kind === "insert") {
    const have = itemCount(character, item)
    if (spec.allowPartial ? have === 0 : have < spec.count) return fail("missing-item", `${item}: have ${have} of ${spec.count}`)
    const want = math.min(have, spec.count)
    const removed = character.remove_item({ name: item, count: want })
    const inserted = removed > 0 ? entity.insert({ name: item, count: removed }) : 0
    if (inserted < removed) character.insert({ name: item, count: removed - inserted })
    action.stats.items = inserted
    if (spec.allowPartial) return "done"
    return inserted < spec.count ? fail("target-full", `inserted ${inserted} of ${spec.count}`) : "done"
  }
  // P74 (c): a belt tile (the steam fuel reserve): pick the items off its lines, like a player.
  const belt = isBelt(entity.type)
  const available = belt ? BI.beltCount(entity, item) : entity.get_item_count(item)
  let want = spec.count
  if (spec.allowPartial) {
    if (available === 0) return fail("not-enough", `${item}: none available`)
    want = math.min(available, spec.count)
  } else if (available < spec.count) {
    return fail("not-enough", `${item}: ${available} of ${spec.count} available`)
  }
  if (!character.can_insert({ name: item, count: spec.allowPartial ? 1 : want })) return fail("inventory-full", item)
  if (belt) {
    // Items taken off a belt cannot be put back where they were: take only what the pockets hold.
    want = math.min(want, character.get_main_inventory()?.get_insertable_count(item) ?? 0)
    if (want <= 0) return fail("inventory-full", item)
  }
  const removed = belt ? BI.takeFromBelt(entity, item, want) : entity.remove_item({ name: item, count: want })
  const inserted = removed > 0 ? character.insert({ name: item, count: removed }) : 0
  if (inserted < removed) {
    if (belt) character.surface.spill_item_stack({ position: character.position, stack: { name: item, count: removed - inserted }, force: character.force })
    else entity.insert({ name: item, count: removed - inserted })
  }
  // B337: a module depot's draw is what the crew takes from it.
  noteTaken(entity, inserted)
  action.stats.items = inserted
  if (spec.allowPartial) return inserted > 0 ? "done" : fail("inventory-full", item)
  return inserted < want ? fail("inventory-full", `took ${inserted} of ${want}`) : "done"
}

function stepPickUp(character: LuaEntity, action: ActionRecord, spec: Extract<ActionSpec, { kind: "pickUp" }>, config: Config, tick: number): StepResult {
  const entity = spec.entity
  if (action.phase === "start") {
    if (!entity.valid) return fail("target-invalid")
    if (!entity.minable || !entity.prototype.mineable_properties.minable) return fail("not-minable", entity.name)
    action.goneBox = boxOf(entity)
    action.item = primaryProduct(entity)
    action.baseline = action.item ? itemCount(character, action.item) : 0
    action.phase = "approach"
  }
  if (!entity.valid) {
    // Picked up if the item arrived; otherwise something else removed the entity.
    rescanGone(action.goneBox)
    const gained = action.item ? itemCount(character, action.item) - action.baseline! : 1
    action.stats.items = gained
    return gained > 0 ? "done" : fail("target-invalid", "entity vanished")
  }
  // B99: while a covering tree or rock out of reach is in the way, walk to it instead of the target (as `stepMine`).
  const goal = action.obstacle !== undefined && action.obstacle.valid && action.obstacleFar ? action.obstacle : entity
  if (action.phase === "approach") {
    const result = approach(character, action, { kind: "entity", entity: goal }, goal.position, config, tick)
    if (result !== "done") return result
    startWork(action, tick)
  }
  if (!character.can_reach_entity(goal)) {
    action.phase = "approach"
    return "running"
  }
  action.obstacleFar = undefined
  if (action.item && !character.can_insert({ name: action.item, count: 1 })) return fail("inventory-full", action.item)
  if (action.obstacle !== undefined && !action.obstacle.valid) {
    rescanGone(action.obstacleBox)
    action.obstacle = undefined
    action.obstacleBox = undefined
    action.cleared = (action.cleared ?? 0) + 1
    character.mining_state = { mining: false }
    return "running"
  }
  if (stalled(action, (action.cleared ?? 0) + character.character_mining_progress, config, tick)) return fail("stalled", "pick-up made no progress")
  const step = mineTick(character, entity, action)
  if (step === "refused") return fail("not-minable", "a ghost or another entity covers the target")
  if (step !== "mining") {
    action.obstacle = step.approach
    action.obstacleBox = boxOf(step.approach)
    action.obstacleFar = true
    character.mining_state = { mining: false }
    action.phase = "approach"
    action.walk = undefined
  }
  return "running"
}
