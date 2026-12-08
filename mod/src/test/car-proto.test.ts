import { LuaEntity, MapPosition } from "factorio:runtime"
import { createController, destroyController, enqueue, getAction } from "../character/controller"
import { at, createLab, everyTickFor, spawnEngineer } from "./lab"

// proto/cars: can a player-less crew member drive a car the way a player does (enter, steer with riding_state, follow
// a pathfinder path, build from the seat, get out)? Throwaway experiment; findings go to the M7 report.

function enter(lab: ReturnType<typeof createLab>, character: LuaEntity, dx: number, dy: number): LuaEntity {
  const car = lab.surface.create_entity({ name: "car", position: at(lab, dx, dy), force: "player" })!
  car.get_fuel_inventory()!.insert({ name: "coal", count: 50 })
  car.set_driver(character)
  return car
}

describe("proto: player-less character drives a car", () => {
  test("enters a car and drives with riding_state", () => {
    const lab = createLab(96)
    const character = spawnEngineer(lab, -80, 0)
    const car = enter(lab, character, -78, 0)
    assert(character.vehicle === car, "character is in the car")
    car.orientation = 0.25 // east
    const x0 = car.position.x
    everyTickFor(299, () => {
      car.riding_state = { acceleration: defines.riding.acceleration.accelerating, direction: defines.riding.direction.straight }
    })
    after_ticks(300, () => {
      const moved = car.position.x - x0
      log(`[car-proto] straight: ${moved} tiles in 300 ticks (walking: 45), speed ${(car.speed ?? 0)}, character at ${character.position.x - x0}`)
      assert(moved > 45, `car moved ${moved} tiles`)
      car.set_driver(undefined)
      assert(character.vehicle === undefined, "character got out")
      log(`[car-proto] out at ${character.position.x},${character.position.y}; car at ${car.position.x},${car.position.y}`)
    })
  })

  test("the driver reaches and builds from the seat", () => {
    const lab = createLab()
    const character = spawnEngineer(lab, 0, 0)
    const car = enter(lab, character, 2, 0)
    character.get_main_inventory()!.insert({ name: "wooden-chest", count: 1 })
    const spot = at(lab, 6.5, 4.5)
    const canPlace = character.can_place_entity({ name: "wooden-chest", position: spot })
    const chest = lab.surface.create_entity({ name: "wooden-chest", position: spot, force: "player" })!
    log(`[car-proto] seat: can_place ${canPlace}, can_reach ${character.can_reach_entity(chest)}, character at ${character.position.x - lab.origin.x},${character.position.y - lab.origin.y}, car ${car.position.x - lab.origin.x}`)
    assert(canPlace, "can place from the seat")
    assert(character.can_reach_entity(chest), "reaches from the seat")
  })

  /** Walks (or drives) each trip in turn from the same start and logs the times. */
  function terrainTrips(seed: number, drive: boolean): void {
    test(`crew trips across generated terrain: seed ${seed}, ${drive ? "driving" : "walking"}`, () => {
      const name = `car-proto-${seed}`
      const surface = game.surfaces[name] ?? game.create_surface(name, { seed, autoplace_controls: { "enemy-base": { frequency: 0, size: 0, richness: 0 } } } as never)
      surface.request_to_generate_chunks({ x: 0, y: 0 }, 12)
      surface.force_generate_chunk_requests()
      const targets: MapPosition[] = []
      for (const [x, y] of [[0, -320], [320, 0], [0, 320], [-320, 0], [230, 230], [-230, -230]]) targets.push(surface.find_non_colliding_position("character", { x, y }, 40, 1) ?? { x, y })
      const start = surface.find_non_colliding_position("car", { x: 0, y: 0 }, 50, 1)!
      const character = surface.create_entity({ name: "character", position: start, force: "player" })!
      if (drive) {
        character.get_main_inventory()!.insert({ name: "car", count: 1 })
        character.get_main_inventory()!.insert({ name: "coal", count: 50 })
      }
      const ctrl = createController(character)
      let k = 0
      let id = -1
      let total = 0
      async(60000)
      on_tick(() => {
        if (id >= 0) {
          const a = getAction(id)!
          if (a.status === "queued" || a.status === "running") return
          const ticks = a.finishedTick! - a.startedTick!
          total += ticks
          log(`[car-proto] seed ${seed} ${drive ? "drive" : "walk"} trip ${k}: ${a.status} ${a.reason ?? ""} ${ticks} ticks (drove ${string.format("%.0f", a.stats.driveTiles ?? 0)} tiles in ${a.stats.driveTicks ?? 0}, walked ${a.stats.walkTicks})`)
          // Back to the start for the next trip (not timed).
          character.teleport(start)
          k++
          id = -1
        }
        if (k >= targets.length) {
          log(`[car-proto] seed ${seed} ${drive ? "drive" : "walk"} total ${total} ticks`)
          destroyController(ctrl)
          character.destroy()
          done()
          return false
        }
        id = enqueue(ctrl, { kind: "walk", goal: targets[k] })
      })
    })
  }
  for (const seed of [3333, 11, 44444]) {
    terrainTrips(seed, false)
    terrainTrips(seed, true)
  }
})
