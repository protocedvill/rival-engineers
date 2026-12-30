import { LuaEntity, LuaSurface, MapPosition } from "factorio:runtime"
import { getJob } from "../jobs/board"
import type { FactionState } from "../jobs/types"
import { destroyEntity } from "../planner/terrain"

/**
 * M7c.9: a ghost taken off the ground while the tree or rock it covers is cleared. A ghost's selection wins over the
 * tree's, and the crew refuse to mine a selected ghost (a player's mining would cancel it), so a tree inside a 3×3
 * ghost can never be mined (seed 11: a pumpjack ghost over tree-08-brown, 10 build rounds). A player cancels the
 * ghost, mines the tree and places the ghost again; `FactoryGoal.lifted` does the same.
 */
export interface LiftedGhost {
  name: string
  position: MapPosition
  direction: defines.direction
  surface: string
  recipe?: string
  beltType?: "input" | "output"
  /** The clear job the ghost waits for. */
  clear: number
}

/** Own ghosts like `l`, on its spot and facing its way: two goals can each have put one there. */
function sameGhosts(surface: LuaSurface, l: LiftedGhost, force: string): LuaEntity[] {
  return surface.find_entities_filtered({ ghost_name: l.name, position: l.position, force }).filter((e) => e.position.x === l.position.x && e.position.y === l.position.y && e.direction === l.direction)
}

/**
 * Records `gh` (what re-creating it needs) and removes it. B628 (`approved-fixed` seed 555555): a second ghost of the
 * same piece on the same spot, another goal's, goes too. It kept covering the old pole, every pick-up was refused, and
 * the other goal took down 1,851 pieces over it. The one put back afterwards serves both.
 */
export function liftGhost(gh: LuaEntity, clear: number): LiftedGhost {
  const l: LiftedGhost = { name: gh.ghost_name, position: { x: gh.position.x, y: gh.position.y }, direction: gh.direction, surface: gh.surface.name, clear }
  if (gh.ghost_type === "assembling-machine") l.recipe = gh.get_recipe()[0]?.name
  if (gh.ghost_type === "underground-belt") l.beltType = gh.belt_to_ground_type
  const surface = gh.surface
  const force = gh.force.name
  destroyEntity(gh)
  for (const twin of sameGhosts(surface, l, force)) destroyEntity(twin)
  return l
}

/** B548: whether a ghost was lifted for clear job `clear`: any other ghost over the same tree or rock must go too. */
export function liftedFor(lifted: LiftedGhost[] | undefined, clear: number): boolean {
  return lifted !== undefined && lifted.some((l) => l.clear === clear)
}

/** Puts a lifted ghost back, or finds the same one standing there (B628); undefined if it can't be created. */
export function restoreGhost(l: LiftedGhost, force: string): LuaEntity | undefined {
  const surface = game.surfaces[l.surface]
  if (surface === undefined) return undefined
  const standing = sameGhosts(surface, l, force)[0]
  if (standing !== undefined) return standing
  return surface.create_entity({ name: "entity-ghost", inner_name: l.name, position: l.position, direction: l.direction, force, recipe: l.recipe, type: l.beltType })
}

/**
 * Puts `owner`'s lifted ghosts back once their clear jobs have ended, into `ghosts` (the build's, so its next round
 * re-places them). Returns whether one still waits: the build is not done while it does.
 */
export function restoreLifted(owner: { id: string; lifted?: LiftedGhost[] }, faction: FactionState, ghosts: LuaEntity[], planned: (this: void) => Record<string, boolean>): boolean {
  if (owner.lifted === undefined) return false
  const keep: LiftedGhost[] = []
  let plannedMap: Record<string, boolean> | undefined
  for (const l of owner.lifted) {
    const j = getJob(faction.board, l.clear as never)
    if (j !== undefined && j.status !== "done" && j.status !== "failed") {
      keep.push(l)
      continue
    }
    // B158: a ghost is put back only while its layout part is still planned. A dropped/evicted/rerouted part must not
    // come back as an unplanned ghost; the lift entry goes with it.
    plannedMap ??= planned()
    if (plannedMap[string.format("%s@%g,%g", l.name, l.position.x, l.position.y)] !== true) {
      log(`[rival-engineers] faction ${faction.name}: goal ${owner.id}: dropping the lifted ${l.name} ghost at ${l.position.x},${l.position.y}: its plan part is gone`)
      continue
    }
    const gh = restoreGhost(l, faction.force)
    if (gh !== undefined) ghosts.push(gh)
    else log(`[rival-engineers] faction ${faction.name}: goal ${owner.id}: could not put the ${l.name} ghost back at ${l.position.x},${l.position.y}`)
  }
  owner.lifted = keep.length > 0 ? keep : undefined
  return keep.length > 0
}
