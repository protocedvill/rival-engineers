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

/**
 * B516: the last riding state persists while the driver sits in the car, so a car left at full throttle at the end of a
 * test drove on into the next test's area and wrecked its machine about 1,000 ticks later.
 */
function removeCar(car: LuaEntity, driver: LuaEntity): void {
  if (car.valid) car.destroy()
  if (driver.valid) driver.destroy()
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

  // dv1 seed 222: two of four crew members died at 3.5 h and 3.7 h with no enemies on the map; the crew drives cars.
  test("a crew-driven car running into a standing crew member hurts it", () => {
    const lab = createLab(96)
    const driver = spawnEngineer(lab, -80, 0)
    const victim = spawnEngineer(lab, -40, 0)
    const car = enter(lab, driver, -78, 0)
    car.orientation = 0.25 // east, straight at the victim
    const hp = victim.health ?? 0
    let first: number | undefined
    everyTickFor(299, () => {
      if (car.valid) car.riding_state = { acceleration: defines.riding.acceleration.accelerating, direction: defines.riding.direction.straight }
      if (first === undefined && (!victim.valid || (victim.health ?? 0) < hp)) first = game.tick
    })
    after_ticks(300, () => {
      const left = victim.valid ? victim.health : 0
      log(`[car-proto] impact: victim ${victim.valid ? "alive" : "dead"} at ${left}/${hp} health (first hit tick ${first}), car speed ${car.valid ? car.speed : "-"}`)
      removeCar(car, driver)
      assert(first !== undefined, "the victim took damage")
    })
  })

  // fx8 (2026-12-18): faction buildings died in 6 of 9 seeds with no enemies on the map (assemblers, inserters, poles,
  // a burner drill). Does a crew-driven car hurt a building of its own force that it runs into?
  test("fx8 finding: a crew-driven car running into a building of its own force damages it", () => {
    const lab = createLab(96)
    const driver = spawnEngineer(lab, -80, 0)
    const machine = lab.surface.create_entity({ name: "assembling-machine-1", position: at(lab, -40, 0), force: "player" })!
    const car = enter(lab, driver, -78, 0)
    car.orientation = 0.25 // east, straight at the machine
    const hp = machine.health ?? 0
    let first: number | undefined
    let speed = 0
    everyTickFor(299, () => {
      if (car.valid) {
        car.riding_state = { acceleration: defines.riding.acceleration.accelerating, direction: defines.riding.direction.straight }
        if (first === undefined) speed = math.max(speed, car.speed ?? 0)
      }
      if (first === undefined && (!machine.valid || (machine.health ?? 0) < hp)) first = game.tick
    })
    after_ticks(300, () => {
      log(`[car-proto] building impact: machine ${machine.valid ? "standing" : "destroyed"} at ${machine.valid ? machine.health : 0}/${hp} health (first hit tick ${first}, peak car speed before it ${speed} tiles/tick), car health ${car.valid ? car.health : "-"}`)
      removeCar(car, driver)
      assert(first !== undefined, "the machine took damage")
    })
  })

  // dv1 seed 222: the crew's own drive brakes for a member who steps into its lane (through the controller's walk action).
  test("a crew member's drive does not run over a member who steps onto its route, nor reverse into one behind", () => {
    const lab = createLab(128)
    const driver = spawnEngineer(lab, -110, 0)
    const victim = spawnEngineer(lab, 0, 0)
    driver.get_main_inventory()!.insert({ name: "car", count: 1 })
    driver.get_main_inventory()!.insert({ name: "coal", count: 20 })
    const behind = spawnEngineer(lab, 0, 40)
    const hp = victim.health ?? 0
    const ctrl = createController(driver)
    enqueue(ctrl, { kind: "walk", goal: at(lab, 110, 0), radius: 1 })
    let hit = false
    let drove = false
    let stepped = false
    let backed = false
    everyTickFor(3500, () => {
      if (!victim.valid || (victim.health ?? 0) < hp || !behind.valid || (behind.health ?? 0) < hp) hit = true
      const car = driver.valid ? driver.vehicle : undefined
      if (car === undefined) return
      drove = true
      // The route was found around the victim; it steps onto the lane once the car is at speed (a member walking
      // across a drive's route after it was planned).
      if (!stepped && (car.speed ?? 0) > 0.2 && victim.valid) {
        const a = car.orientation * 2 * math.pi
        stepped = victim.teleport({ x: car.position.x + 15 * math.sin(a), y: car.position.y - 15 * math.cos(a) })
      }
      // Held still, the car reverses after a while: a second member steps in behind it.
      if (stepped && !backed && math.abs(car.speed ?? 0) < 0.01 && behind.valid) {
        const a = car.orientation * 2 * math.pi
        backed = behind.teleport({ x: car.position.x - 5 * math.sin(a), y: car.position.y + 5 * math.cos(a) })
      }
    })
    after_ticks(3500, () => {
      log(`[car-proto] lane: victim ${victim.valid ? `${victim.health}/${hp}` : "dead"}, driver at ${driver.position.x - at(lab, 0, 0).x}`)
      assert(drove, "the member drove (the test needs a drive)")
      assert(stepped, "the victim stepped into the lane")
      assert(backed, "a member stepped in behind the held car")
      assert(!hit, "the member in the lane was not hit")
      // Giving way must not strand the trip: the member gets out and walks on to the goal.
      const g = at(lab, 110, 0)
      assert(math.abs(driver.position.x - g.x) <= 2 && math.abs(driver.position.y - g.y) <= 2, `driver reached the goal (at ${driver.position.x - g.x},${driver.position.y - g.y})`)
      assert(driver.vehicle === undefined && driver.get_main_inventory()!.get_item_count("car") === 1, "the car was put away")
      destroyController(ctrl)
    })
  })

  // fx8: a car at speed damages a building of its own force (finding above). A crew drive brakes for one in its lane
  // and still gets the member to the goal (stuck, it ends the drive and the member walks on).
  test("fx8: a crew member's drive does not run into a building of its own force in its lane", () => {
    const lab = createLab(128)
    const driver = spawnEngineer(lab, -110, 0)
    driver.get_main_inventory()!.insert({ name: "car", count: 1 })
    driver.get_main_inventory()!.insert({ name: "coal", count: 20 })
    const ctrl = createController(driver)
    enqueue(ctrl, { kind: "walk", goal: at(lab, 110, 0), radius: 1 })
    let machine: LuaEntity | undefined
    let hp = 0
    let hit = false
    let drove = false
    everyTickFor(3500, () => {
      if (machine !== undefined && (!machine.valid || (machine.health ?? 0) < hp)) hit = true
      const car = driver.valid ? driver.vehicle : undefined
      if (car === undefined) return
      drove = true
      // The route was planned on open ground; a machine stands in the lane once the car is at speed (the car leaving
      // its path in a wide turn meets a building the same way).
      if (machine === undefined && (car.speed ?? 0) > 0.2) {
        const a = car.orientation * 2 * math.pi
        machine = lab.surface.create_entity({ name: "assembling-machine-1", position: { x: car.position.x + 16 * math.sin(a), y: car.position.y - 16 * math.cos(a) }, force: driver.force })
        hp = machine?.health ?? 0
      }
    })
    after_ticks(3500, () => {
      log(`[car-proto] building lane: machine ${machine === undefined ? "never placed" : machine.valid ? `${machine.health}/${hp}` : "destroyed"}, driver at ${driver.position.x - at(lab, 0, 0).x}`)
      assert(drove, "the member drove (the test needs a drive)")
      assert(machine !== undefined, "a machine was placed in the lane")
      assert(!hit, "the machine in the lane was not hit")
      const g = at(lab, 110, 0)
      assert(math.abs(driver.position.x - g.x) <= 2 && math.abs(driver.position.y - g.y) <= 2, `driver reached the goal (at ${driver.position.x - g.x},${driver.position.y - g.y})`)
      destroyController(ctrl)
    })
  })

  // B651: `first650` seed 1212121: a belt pushed a car back while it sped up and braked for a building ahead in turn. It
  // never stood still for a second, so it was not seen as stuck and stayed there for up to 3 minutes.
  test("B651: a car that a belt keeps pushing back from a building ahead is given up as stuck", () => {
    const lab = createLab(128)
    const driver = spawnEngineer(lab, -110, 0)
    driver.get_main_inventory()!.insert({ name: "car", count: 1 })
    driver.get_main_inventory()!.insert({ name: "coal", count: 20 })
    const ctrl = createController(driver)
    enqueue(ctrl, { kind: "walk", goal: at(lab, 110, 0), radius: 1 })
    let blocked = false
    let seated = 0
    everyTickFor(3500, () => {
      const car = driver.valid ? driver.vehicle : undefined
      if (car === undefined) return
      if (blocked) seated++
      else if ((car.speed ?? 0) > 0.2) {
        blocked = true
        // A wall of machines across the lane, and belts toward the car in front of it.
        const x = math.floor(car.position.x)
        const y = math.floor(car.position.y)
        for (let k = -4; k <= 4; k++) lab.surface.create_entity({ name: "assembling-machine-1", position: { x: x + 18.5, y: y + 3 * k + 0.5 }, force: driver.force })
        for (let bx = -12; bx < 17; bx++) for (let by = -13; by <= 13; by++) lab.surface.create_entity({ name: "express-transport-belt", position: { x: x + bx + 0.5, y: y + by + 0.5 }, direction: defines.direction.west, force: driver.force })
      }
    })
    after_ticks(3500, () => {
      log(`[car-proto] B651: ${seated} ticks in the car after the lane was blocked`)
      assert(blocked, "the lane was blocked (the test needs a drive)")
      assert(seated < 1200, `the member left the car in time (${seated} ticks)`)
      const g = at(lab, 110, 0)
      assert(math.abs(driver.position.x - g.x) <= 2 && math.abs(driver.position.y - g.y) <= 2, `driver reached the goal (at ${driver.position.x - g.x},${driver.position.y - g.y})`)
      destroyController(ctrl)
    })
  })

  // B653: `first650` seed 1212121 at (-595.6, 631.6): a pole past a turn stood 3 tiles ahead of the car part way round, and the
  // car stopped for it. A car turns only while it moves, so the drive was given up there, 10 times in an hour.
  test("B653: a car does not stop for a building it is turning away from", () => {
    const lab = createLab(128)
    const driver = spawnEngineer(lab, -100, 1)
    driver.get_main_inventory()!.insert({ name: "car", count: 1 })
    driver.get_main_inventory()!.insert({ name: "coal", count: 20 })
    const put = (name: string, x: number, y: number): LuaEntity => lab.surface.create_entity({ name, position: at(lab, x + 0.5, y + 0.5), force: driver.force })!
    const built: LuaEntity[] = []
    // A lane east between walls, then a lane south; a pole past the turn, as in the game.
    for (let x = -110; x <= 12; x++) built.push(put("stone-wall", x, -3))
    for (let y = -3; y <= 4; y++) built.push(put("stone-wall", -110, y))
    for (let x = -109; x <= -5; x++) built.push(put("stone-wall", x, 4))
    for (let y = 5; y <= 60; y++) built.push(put("stone-wall", -5, y))
    for (let y = -3; y <= 60; y++) built.push(put("stone-wall", 12, y))
    for (let y = 2; y <= 60; y += 3) built.push(put("small-electric-pole", 2, y))
    // The belts of the lane run against the car.
    for (let x = -40; x <= 1; x++) for (let y = -2; y <= 2; y++) lab.surface.create_entity({ name: "transport-belt", position: at(lab, x + 0.5, y + 0.5), direction: defines.direction.west, force: driver.force })
    const ctrl = createController(driver)
    enqueue(ctrl, { kind: "walk", goal: at(lab, -1, 110), radius: 1 })
    let past = 0
    let ticks = 0
    everyTickFor(3500, () => {
      const car = driver.valid ? driver.vehicle : undefined
      if (car === undefined) return
      ticks++
      past = math.max(past, car.position.y - at(lab, 0, 0).y)
    })
    after_ticks(3500, () => {
      log(`[car-proto] B653: ${ticks} ticks in the car, ${string.format("%.1f", past)} tiles past the turn`)
      assert(past > 60, `the car drove on past the turn (${past} tiles)`)
      assert(ticks < 950, `it took the turn at once (${ticks} ticks; 1249 when it stopped for the pole)`)
      assert(built.every((e) => e.valid && e.health === e.max_health), "it hit nothing")
      destroyController(ctrl)
    })
  })

  // fx8: the drive must stop on its route; this measures how far a car slides once it brakes (engine data for drive.ts).
  test("fx8 finding: a car's braking distance grows with the square of its speed", () => {
    const lab = createLab(160)
    const character = spawnEngineer(lab, -150, 0)
    const car = enter(lab, character, -148, 0)
    car.orientation = 0.25
    car.get_fuel_inventory()!.insert({ name: "coal", count: 10 })
    const targets = [0.1, 0.2, 0.3, 0.4]
    let k = 0
    let braking = false
    let from = 0
    let v0 = 0
    let ticks = 0
    const out: string[] = []
    async(20000)
    on_tick(() => {
      const v = car.speed ?? 0
      if (!braking) {
        car.riding_state = { acceleration: defines.riding.acceleration.accelerating, direction: defines.riding.direction.straight }
        if (v >= targets[k]) {
          braking = true
          from = car.position.x
          v0 = v
          ticks = 0
        }
        return
      }
      car.riding_state = { acceleration: defines.riding.acceleration.braking, direction: defines.riding.direction.straight }
      ticks++
      if (math.abs(v) > 0.001) return
      const dist = car.position.x - from
      out.push(string.format("v0 %.3f: %.2f tiles in %d ticks (v0^2/dist %.4f)", v0, dist, ticks, (v0 * v0) / dist))
      braking = false
      k++
      if (k >= targets.length) {
        log(`[car-proto] braking: ${out.join("; ")}`)
        car.set_driver(undefined)
        done()
        return false
      }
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
