// fx8 (2026-12-18): a faction building destroyed in play was never built again. The engine leaves a ghost of it
// (ghost-on-death), but only ghosts the planner stamps get place jobs, so the ghost stood unbuilt for game-hours: rx8
// 5387208's only brick site lost its burner drill at ~3.8 h (bricks stopped, then steel furnaces and the refinery could
// not be built: fail-fast at 11.4 h); a green-pack assembler (8646103) and an assembler-2 (fx8 11) stayed missing.
// A player rebuilds from the ghost; so does the crew: the ghost gets a place job like any planned piece.
// Only what the faction still plans is rebuilt: a bootstrap site's part (re-linked to its site) or an entity some live
// plan owns (`livePlannedKeys`, as the orphan sweep reads it). Any other ghost (a part a plan dropped) is removed.
import { LuaEntity, OnPostEntityDiedEvent } from "factorio:runtime"
import { getConfig } from "../config"
import { ghostKey, livePlannedKeys } from "../planner/conflicts"
import { newLayout } from "../planner/layout"
import { destroyEntity } from "../planner/terrain"
import { addPlaceJob, FORCE_PREFIX, getFaction } from "./faction"
import { FactionState } from "./types"
import { piecePriority, POWER_JOB_PRIORITY } from "../strategy/goal-holds"
import type { Site, SitePart } from "../strategy/types"

/** Fuel put into a rebuilt burner entity, as a factory build's burners get (goal-grow.ts `buildOpts`). */
const REBUILD_FUEL_COUNT = 5

/** A bootstrap site's part the dead entity was (same entity at the same spot, no live entity there now). */
function sitePartOf(faction: FactionState, ghost: LuaEntity): { site: Site; part: SitePart } | undefined {
  const brain = faction.brain
  if (brain === undefined) return undefined
  const x = ghost.position.x
  const y = ghost.position.y
  for (const site of brain.sites) {
    if (site.status !== "built" && site.status !== "planned") continue
    for (const part of site.parts) {
      if (part.entity !== ghost.ghost_name || part.position.x !== x || part.position.y !== y) continue
      if (part.built !== undefined && part.built.valid) continue
      return { site, part }
    }
  }
  return undefined
}

export function onPostEntityDied(e: OnPostEntityDiedEvent): void {
  // `e.force` is the killer's force (neutral for a car crash or `die()`); the ghost carries the owner's.
  const ghost = e.ghost
  if (ghost === undefined || !ghost.valid) return
  const force = ghost.force
  if (string.sub(force.name, 1, FORCE_PREFIX.length) !== FORCE_PREFIX) return
  const faction = getFaction(string.sub(force.name, FORCE_PREFIX.length + 1))
  if (faction === undefined) return
  const where = string.format("%.1f,%.1f", e.position.x, e.position.y)
  const site = sitePartOf(faction, ghost)
  let owner: string
  if (site !== undefined) owner = `site ${site.site.id} (${site.site.kind})`
  else {
    const base = storage.factories?.[faction.name]?.layout ?? newLayout()
    if (livePlannedKeys(faction, base)[ghostKey(ghost)] !== true) {
      log(`[rival-engineers] REBUILD faction ${faction.name}: ${e.prototype.name} at ${where} destroyed; no site or live plan has it, ghost removed`)
      destroyEntity(ghost)
      return
    }
    owner = "the factory layout"
  }
  const fuel = faction.brain?.catalog.fuel
  const config = getConfig()
  const priority = piecePriority(storage.factories?.[faction.name], e.position.x, e.position.y, config.powerFirstShare, POWER_JOB_PRIORITY, config.factoryBuildPriority)
  const job = addPlaceJob(faction, ghost, { priority, fuel: fuel !== undefined ? { item: fuel, count: REBUILD_FUEL_COUNT } : undefined })
  if (site !== undefined && job !== undefined) {
    // The site reads its parts again from their jobs (`updateSites` takes "planned" sites only).
    site.part.built = undefined
    site.part.job = job
    if (site.site.status === "built") site.site.status = "planned"
  }
  log(`[rival-engineers] REBUILD faction ${faction.name}: ${e.prototype.name} at ${where} destroyed (${owner}); ${job !== undefined ? `place job ${job} for its ghost` : "its ghost got no place job"}`)
}
