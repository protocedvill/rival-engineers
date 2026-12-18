// fx8 (2026-12-18): a faction building destroyed in play was never built again. The engine leaves a ghost of it
// (ghost-on-death), but only ghosts the planner stamps get place jobs, so the ghost stood unbuilt for game-hours: rx8
// 5387208's only brick site lost its burner drill at ~3.8 h (bricks stopped, then steel furnaces and the refinery could
// not be built: fail-fast at 11.4 h); a green-pack assembler (8646103) and an assembler-2 (fx8 11) stayed missing.
// A player rebuilds from the ghost; so does the crew: the ghost gets a place job like any planned piece.
import { OnPostEntityDiedEvent } from "factorio:runtime"
import { getConfig } from "../config"
import { addPlaceJob, FORCE_PREFIX, getFaction } from "./faction"

/** Fuel put into a rebuilt burner entity, as a factory build's burners get (factory.ts `buildOpts`). */
const REBUILD_FUEL_COUNT = 5

export function onPostEntityDied(e: OnPostEntityDiedEvent): void {
  // `e.force` is the killer's force (neutral for a car crash or `die()`); the ghost carries the owner's.
  const ghost = e.ghost
  if (ghost === undefined || !ghost.valid) return
  const force = ghost.force
  if (string.sub(force.name, 1, FORCE_PREFIX.length) !== FORCE_PREFIX) return
  const faction = getFaction(string.sub(force.name, FORCE_PREFIX.length + 1))
  if (faction === undefined) return
  const where = string.format("%.1f,%.1f", e.position.x, e.position.y)
  const fuel = faction.brain?.catalog.fuel
  const job = addPlaceJob(faction, ghost, { priority: getConfig().factoryBuildPriority, fuel: fuel !== undefined ? { item: fuel, count: REBUILD_FUEL_COUNT } : undefined })
  log(`[rival-engineers] REBUILD faction ${faction.name}: ${e.prototype.name} at ${where} destroyed; ${job !== undefined ? `place job ${job} for its ghost` : "its ghost got no place job"}`)
}
