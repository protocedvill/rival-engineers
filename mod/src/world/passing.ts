import { LuaEntity } from "factorio:runtime"

/** Entity types that are never in the way of a build: they fly, walk or lie there, or are only drawn. */
const PASSING_TYPES: Record<string, boolean> = {
  character: true,
  "character-corpse": true,
  corpse: true,
  "construction-robot": true,
  "logistic-robot": true,
  "combat-robot": true,
  "item-entity": true,
  fish: true,
  "particle-source": true,
  projectile: true,
  sticker: true,
  explosion: true,
  "highlight-box": true,
  "speech-bubble": true,
  "deconstructible-tile-proxy": true,
  "tile-ghost": true,
  "item-request-proxy": true,
  "smoke-with-trigger": true,
  fire: true,
  stream: true,
  beam: true,
  arrow: true,
  "flying-text": true,
}

/**
 * B567: whether `e` is only passing or lying there, not a structure in the way of a build. The one list for the terrain scan,
 * the strays under a ghost, what blocks a ghost and other factions' structures; before, each had its own, and robots
 * (B453, B512) and a driven car (B411) were added to one at a time. An entity ghost is no passer-by: each caller decides.
 */
export function isPassing(e: LuaEntity): boolean {
  return PASSING_TYPES[e.type] === true || (e.type === "car" && e.get_driver() !== undefined)
}
