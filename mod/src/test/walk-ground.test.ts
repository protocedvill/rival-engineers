import { LuaEntity, LuaSurface } from "factorio:runtime"
import { getConfig } from "../config"
import { newWalk, stepWalk } from "../character/walk"
import { ActionStats } from "../character/types"

// eff2 seed 3333 (8-11 h): the crude field at 830,765 was walkable from the base only around a lake, through chunks
// nothing had generated, and every walk there failed "no path". A probe on seed 3333 (faction spawn appended at 900,0
// as in the soak) found no path over the soak's generated ground and a 1471-waypoint path once the corridor existed.

function partialSurface(): LuaSurface {
  const name = "walkground3333"
  const existing: LuaSurface | undefined = game.surfaces[name]
  if (existing !== undefined) return existing
  const s = game.create_surface(name, { seed: 3333, starting_points: [{ x: 0, y: 0 }, { x: 900, y: 0 }], autoplace_controls: { "enemy-base": { frequency: 0, size: 0, richness: 0 } } } as never)
  // What the soak had generated: the plan region around the base and the field's own ground.
  for (let cx = math.floor((918 - 480) / 32); cx <= math.floor((918 + 480) / 32); cx++) for (let cy = math.floor((-69 - 480) / 32); cy <= math.floor((-69 + 480) / 32); cy++) s.request_to_generate_chunks({ x: cx * 32 + 16, y: cy * 32 + 16 }, 0)
  for (let cx = 24; cx <= 28; cx++) for (let cy = 22; cy <= 25; cy++) s.request_to_generate_chunks({ x: cx * 32 + 16, y: cy * 32 + 16 }, 0)
  s.force_generate_chunk_requests()
  return s
}

describe("walk over ungenerated ground", () => {
  test("eff2 seed 3333: a long walk with no path generates the ground around its line and finds the way", () => {
    const s = partialSurface()
    // The game-wide cooldown must not hold this walk back.
    storage.walkGroundAt = undefined
    const character = s.create_entity({ name: "character", position: s.find_non_colliding_position("character", { x: 930, y: -30 }, 20, 0.5)!, force: "player" })!
    const walk = newWalk({ x: 830, y: 765 }, 3, undefined, game.tick)
    const stats: ActionStats = { repaths: 0, teleports: 0, pathTiles: 0, walkTicks: 0, items: 0 }
    async(60 * 600)
    on_tick((tick) => {
      if (!character.valid) return false
      const r = stepWalk(character as LuaEntity, walk, stats, getConfig(), tick)
      if (typeof r === "object") {
        assert(false, `walk failed: ${r.fail} (${r.detail}) after ${walk.groundRounds ?? 0} ground rounds`)
      }
      if (walk.phase === "follow") {
        assert((walk.groundRounds ?? 0) >= 1, "it generated ground first")
        assert(walk.waypoints !== undefined && walk.waypoints.length > 1000, `a long path (${walk.waypoints?.length})`)
        character.destroy()
        game.delete_surface(s)
        done()
        return false
      }
      return true
    })
  })
})
