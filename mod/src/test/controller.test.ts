import { LuaEntity, MapPosition } from "factorio:runtime"
import { clearConfigOverrides, getConfig, setConfigOverride } from "../config"
import {
  cancel,
  createController,
  destroyController,
  enqueue,
  getAction,
  isIdle,
  setControllerProfiler,
} from "../character/controller"
import { distance } from "../character/steering"
import { ActionRecord } from "../character/types"
import { liftGhost, restoreGhost } from "../strategy/lifted"
import { createFaction, destroyFaction } from "../jobs/faction"
import { at, createLab, itemCount, Lab, spawnEngineer } from "./lab"

// M1 acceptance (SPEC §8): the Character Controller drives a player-less character through every
// action at real player speed. Debug parity toggles stay off: every test asserts that.

/** Waits (async) until the action finishes, then runs `check` on its record. */
function awaitAction(actionId: number, timeout: number, check: (action: ActionRecord) => void): void {
  async(timeout)
  on_tick(() => {
    const action = getAction(actionId)!
    if (action.status === "queued" || action.status === "running") return
    check(action)
    done()
  })
}

function describeAction(a: ActionRecord): string {
  return `${a.spec.kind} #${a.id}: ${a.status} ${a.reason ?? ""} ${a.detail ?? ""} (repaths ${a.stats.repaths}, items ${a.stats.items})`
}

function wall(lab: Lab, x: number, y0: number, y1: number): void {
  for (let y = y0; y <= y1; y++) lab.surface.create_entity({ name: "stone-wall", position: at(lab, x + 0.5, y + 0.5), force: "neutral" })
}

function hwall(lab: Lab, y: number, x0: number, x1: number): void {
  for (let x = x0; x <= x1; x++) lab.surface.create_entity({ name: "stone-wall", position: at(lab, x + 0.5, y + 0.5), force: "neutral" })
}

function orePatch(lab: Lab, x0: number, y0: number, w: number, h: number, amount: number): void {
  for (let x = x0; x < x0 + w; x++) {
    for (let y = y0; y < y0 + h; y++) lab.surface.create_entity({ name: "iron-ore", position: at(lab, x + 0.5, y + 0.5), amount })
  }
}

function dumpFrame(lab: Lab, name: string): void {
  remote.call("rival-engineers", "dump_entities", `rival-engineers/${name}.json`, lab.origin, lab.radius)
}

describe("character controller", () => {
  before_each(() => {
    for (const id of [...storage.controllerOrder]) destroyController(id)
    clearConfigOverrides()
    const config = getConfig()
    assert(
      !config.debugTeleportWhenStuck && !config.debugInstantCraft && config.debugReachMultiplier === 1 &&
        config.benchmarkWalkTiles === 0 && config.benchmarkCraftingMultiplier === 1,
      "debug parity toggles must be off in acceptance tests",
    )
  })

  for (const east of [false, true]) {
    test(`B438: a belt whose new splitter would overlap another splitter stays (${east ? "east" : "north"}-going)`, () => {
      // mf23 seed 11: the engine took the belt, built nothing and returned nil; reading the lost belt's name ended the game.
      const lab = createLab(16)
      const force = game.forces.player
      const direction = east ? defines.direction.east : defines.direction.north
      const p = (along: number, across: number): MapPosition => at(lab, east ? along : across, east ? across : along)
      const belt = lab.surface.create_entity({ name: "transport-belt", position: p(0.5, 0.5), direction, force })!
      const other = lab.surface.create_entity({ name: "splitter", position: p(0.5, 2), direction, force })!
      const character = spawnEngineer(lab, 4.5, 4.5)
      character.insert({ name: "splitter", count: 1 })
      const ctrl = createController(character)
      const a = enqueue(ctrl, { kind: "upgrade", target: belt, name: "splitter", item: "splitter", at: p(0.5, 1) })
      awaitAction(a, 600, (r) => {
        assert(r.status === "failed" && r.reason === "cannot-place", describeAction(r))
        assert(belt.valid && other.valid, `the belt stands: ${belt.valid}, the other splitter: ${other.valid}`)
      })
    })
  }

  test("B620: a belt built over items on the ground does not carry them off; the member picks them up first", () => {
    const lab = createLab(16)
    const force = game.forces.player
    const stones = (e: LuaEntity): number => {
      let n = 0
      for (let i = 1; i <= e.get_max_transport_line_index(); i++) n += e.get_transport_line(i).get_item_count("stone")
      return n
    }
    // The game's own behaviour: what lies there goes onto the belt.
    lab.surface.create_entity({ name: "item-on-ground", position: at(lab, 6.5, 6.5), stack: { name: "stone", count: 1 } })
    const plain = lab.surface.create_entity({ name: "transport-belt", position: at(lab, 6.5, 6.5), direction: defines.direction.north, force })!
    assert(stones(plain) === 1, `the engine puts the stone on the belt (${stones(plain)})`)
    lab.surface.create_entity({ name: "item-on-ground", position: at(lab, 0.5, 0.7), stack: { name: "stone", count: 1 } })
    const ghost = lab.surface.create_entity({ name: "entity-ghost", inner_name: "transport-belt", position: at(lab, 0.5, 0.5), direction: defines.direction.north, force })!
    const character = spawnEngineer(lab, 3.5, 3.5)
    character.insert({ name: "transport-belt", count: 1 })
    const a = enqueue(createController(character), { kind: "place", item: "transport-belt", position: at(lab, 0.5, 0.5), direction: defines.direction.north, ghost })
    awaitAction(a, 600, (r) => {
      assert(r.status === "succeeded" && r.placed !== undefined, describeAction(r))
      assert(stones(r.placed!) === 0 && character.get_item_count("stone") === 1, `the stone is in its pocket (${character.get_item_count("stone")}), not on the belt (${stones(r.placed!)})`)
    })
  })

  test("walks 200 tiles through a wall maze and arrives", () => {
    const lab = createLab(112)
    // A walled box 216 x 81 with five staggered inner walls: the route snakes up and down.
    hwall(lab, -41, -108, 108)
    hwall(lab, 41, -108, 108)
    wall(lab, -109, -41, 41)
    wall(lab, 109, -41, 41)
    wall(lab, -66, -40, 30)
    wall(lab, -33, -30, 40)
    wall(lab, 0, -40, 30)
    wall(lab, 33, -30, 40)
    wall(lab, 66, -40, 30)
    const character = spawnEngineer(lab, -100, 0)
    const goal = at(lab, 100, 0)
    const id = enqueue(createController(character), { kind: "walk", goal })
    const profiler = helpers.create_profiler(true)
    setControllerProfiler(profiler)
    let frame = 0
    on_tick((tick) => {
      if (tick % 60 === 0) dumpFrame(lab, `m1-maze/frame-${string.format("%03d", frame++)}`)
    })
    awaitAction(id, 20000, (a) => {
      setControllerProfiler(undefined)
      dumpFrame(lab, `m1-maze/frame-${string.format("%03d", frame++)}`)
      assert(a.status === "succeeded", describeAction(a))
      assert(distance(character.position, goal) <= 1, "at the goal")
      const ticks = a.finishedTick! - a.startedTick!
      log([
        "",
        `[m1] maze walk: straight-line 200 tiles, path ${math.floor(a.stats.pathTiles)} tiles, ${ticks} ticks `,
        `(walking ${a.stats.walkTicks}), repaths ${a.stats.repaths}; controller time: total `,
        profiler,
      ])
      profiler.divide(ticks)
      log(["", "[m1] maze walk: controller time per tick ", profiler])
      // Real running speed is 0.15 tiles/tick, so the walk can't beat the path length / 0.15.
      assert(a.stats.walkTicks >= a.stats.pathTiles / 0.16, "no faster than a player")
    })
  })

  test("stuck recovery: re-paths around a wall dropped onto its route", () => {
    const lab = createLab(48)
    const character = spawnEngineer(lab, -30, 0)
    const goal = at(lab, 30, 0)
    const id = enqueue(createController(character), { kind: "walk", goal })
    let dropped = false
    on_tick(() => {
      const a = getAction(id)!
      if (!dropped && a.walk?.phase === "follow" && character.position.x > lab.origin.x - 25) {
        // Box in the route: a 13-tile wall straight across the path, 25 tiles ahead.
        wall(lab, 0, -6, 6)
        dropped = true
      }
    })
    awaitAction(id, 3000, (a) => {
      assert(dropped, "obstacle was dropped mid-walk")
      assert(a.status === "succeeded", describeAction(a))
      assert(a.stats.repaths >= 1, `re-pathed ${a.stats.repaths} times`)
      log(`[m1] stuck recovery: ${a.finishedTick! - a.startedTick!} ticks, repaths ${a.stats.repaths}`)
    })
  })

  test("steps out of a gap between machines that the pathfinder can't start from", () => {
    // Seen in a soak: a crew member stood in the 0.6-tile gap between the collision boxes of two burner drills
    // of a coal pair (one tile apart) when they were built. The pathfinder finds no path from there, though the
    // character fits and can walk out. Like a player, the walker steps to a free spot and asks again.
    const lab = createLab(24)
    const character = spawnEngineer(lab, 0.375, 0.94)
    lab.surface.create_entity({ name: "burner-mining-drill", position: at(lab, 1, 0), direction: defines.direction.south, force: "player" })
    lab.surface.create_entity({ name: "burner-mining-drill", position: at(lab, 1, 2), direction: defines.direction.north, force: "player" })
    const id = enqueue(createController(character), { kind: "walk", goal: at(lab, -15, 0.5) })
    awaitAction(id, 1200, (a) => {
      assert(a.status === "succeeded", describeAction(a))
      log(`[m3] escaped the drill gap and arrived in ${a.finishedTick! - a.startedTick!} ticks`)
    })
  })

  test("fails with no-path when the goal is walled in", () => {
    const lab = createLab(32)
    const character = spawnEngineer(lab, -15, 0)
    hwall(lab, -4, 6, 14)
    hwall(lab, 4, 6, 14)
    wall(lab, 6, -3, 3)
    wall(lab, 14, -3, 3)
    const id = enqueue(createController(character), { kind: "walk", goal: at(lab, 10.5, 0.5) })
    awaitAction(id, 3000, (a) => {
      assert(a.status === "failed" && a.reason === "no-path", describeAction(a))
    })
  })

  test("mines 50 iron ore", () => {
    const lab = createLab(16)
    orePatch(lab, 6, -1, 3, 3, 1000)
    const character = spawnEngineer(lab)
    const id = enqueue(createController(character), { kind: "mine", position: at(lab, 7.5, 0.5), count: 50 })
    awaitAction(id, 7000, (a) => {
      assert(a.status === "succeeded", describeAction(a))
      assert(itemCount(character, "iron-ore") === 50, `have ${itemCount(character, "iron-ore")}`)
      const ticks = a.finishedTick! - a.startedTick!
      log(`[m1] mined 50 iron ore in ${ticks} ticks (${a.stats.walkTicks} walking)`)
      // Hand mining is 2 s (120 ticks) per ore.
      assert(ticks >= 50 * 118, "real mining speed")
    })
  })

  test("mining stops when the resource is depleted", () => {
    const lab = createLab(16)
    lab.surface.create_entity({ name: "iron-ore", position: at(lab, 2.5, 0.5), amount: 3 })
    const character = spawnEngineer(lab)
    const id = enqueue(createController(character), { kind: "mine", position: at(lab, 2.5, 0.5), count: 10 })
    awaitAction(id, 1000, (a) => {
      assert(a.status === "succeeded", describeAction(a))
      assert(a.stats.items === 3 && itemCount(character, "iron-ore") === 3, describeAction(a))
    })
  })

  test("mines a tree 8 tiles away: trees use the short mining reach, not reach_distance", () => {
    const lab = createLab(16)
    const tree = lab.surface.create_entity({ name: "tree-01", position: at(lab, -8.5, 0.5) })!
    const character = spawnEngineer(lab)
    character.teleport(at(lab, -3.5, 0.5))
    assert(!character.can_reach_entity(tree), "a tree 5 tiles away is out of reach (reach_distance is 10)")
    character.teleport(at(lab, 0, 0))
    const id = enqueue(createController(character), { kind: "mine", target: tree })
    awaitAction(id, 600, (a) => {
      assert(a.status === "succeeded", describeAction(a))
      assert(!tree.valid && itemCount(character, "wood") > 0, "tree mined into wood")
    })
  })

  test("won't hand-mine ore under a built belt (mining there would pick the belt up)", () => {
    // Seed 77: a mine job planned before the ore route was built ran after it, picked up two of its belts, and the
    // smelters it fed starved for good.
    const lab = createLab(16)
    orePatch(lab, 2, 0, 1, 1, 50)
    const ore = lab.surface.find_entities_filtered({ type: "resource", position: at(lab, 2.5, 0.5) })[0]
    const belt = lab.surface.create_entity({ name: "transport-belt", position: at(lab, 2.5, 0.5), force: "player" })!
    const character = spawnEngineer(lab)
    const id = enqueue(createController(character), { kind: "mine", target: ore, count: 3 })
    awaitAction(id, 600, (a) => {
      assert(a.status === "failed" && a.reason === "not-minable", describeAction(a))
      assert(belt.valid, "the belt is still there")
      assert(itemCount(character, "transport-belt") === 0, "no belt picked up")
    })
  })

  test("M7c.9: a tree inside a 3×3 ghost can't be mined; lifted, it is, and the ghost goes back with its settings", () => {
    // Seed 11: tree-08-brown at (+0.625, +0.75) from a pumpjack ghost's centre; the ghost is selected at every point
    // of the tree's selection box, and its clear job failed "not-minable" for 10 build rounds.
    const lab = createLab(16)
    const centre = at(lab, 0.5, 0.5)
    const tree = lab.surface.create_entity({ name: "tree-08-brown", position: { x: centre.x + 0.625, y: centre.y + 0.75 } })!
    const ghost = lab.surface.create_entity({ name: "entity-ghost", inner_name: "assembling-machine-2", position: centre, direction: defines.direction.east, recipe: "iron-gear-wheel", force: "player" })!
    const character = spawnEngineer(lab, -5, 0)
    const ctl = createController(character)
    let first: number | undefined = enqueue(ctl, { kind: "mine", target: tree })
    let second: number | undefined
    let kept: ReturnType<typeof liftGhost> | undefined
    async(1800)
    on_tick(() => {
      if (first !== undefined) {
        const a = getAction(first)!
        if (a.status === "queued" || a.status === "running") return
        assert(a.status === "failed" && a.reason === "not-minable", `refused under the ghost: ${describeAction(a)}`)
        assert(tree.valid && ghost.valid, "tree and ghost still there")
        first = undefined
        const lifted = liftGhost(ghost, 0)
        assert(!ghost.valid, "the ghost is lifted")
        kept = lifted
        second = enqueue(ctl, { kind: "mine", target: tree })
        return
      }
      const b = getAction(second!)!
      if (b.status === "queued" || b.status === "running") return
      assert(b.status === "succeeded" && !tree.valid, `the tree is mined once the ghost is gone: ${describeAction(b)}`)
      const back = restoreGhost(kept!, "player")
      assert(back !== undefined && back.valid && back.ghost_name === "assembling-machine-2", "the ghost is back")
      assert(back!.direction === defines.direction.east, `its direction (${back!.direction})`)
      assert(back!.get_recipe()[0]?.name === "iron-gear-wheel", "its recipe")
      done()
    })
  })

  test("hand-mines ore under a tree (the tree is mined first, as by a player)", () => {
    // The refusal above is for built entities only: a tree whose box covers an ore tile (seed 555555's coal) must not
    // make the tile unminable.
    const lab = createLab(16)
    orePatch(lab, 2, 0, 1, 1, 50)
    const ore = lab.surface.find_entities_filtered({ type: "resource", position: at(lab, 2.5, 0.5) })[0]
    lab.surface.create_entity({ name: "tree-01", position: at(lab, 2.7, 0.8) })
    const character = spawnEngineer(lab)
    const id = enqueue(createController(character), { kind: "mine", target: ore, count: 3 })
    awaitAction(id, 1200, (a) => {
      assert(a.status === "succeeded", describeAction(a))
      assert(itemCount(character, "iron-ore") >= 3, "ore mined")
    })
  })

  test("mines a big rock boxed in by another rock and buildings (seed 3333 neighbourhood)", () => {
    // The M5a seed-3333 stall: a big rock off the tile grid, a second rock north of it and burner sites east. Walking
    // to within the short reach of its centre failed ("no path": every end node next to the rock collides with it),
    // so its clear job failed and the outpost ghosts on it were never placed. The walk now aims at its box.
    const lab = createLab(16)
    const rock = lab.surface.create_entity({ name: "big-rock", position: at(lab, 0.375, 0.5) })!
    lab.surface.create_entity({ name: "big-rock", position: at(lab, 1.75, -1.9375) })
    lab.surface.create_entity({ name: "burner-mining-drill", position: at(lab, 4, -3), force: "player" })
    lab.surface.create_entity({ name: "burner-mining-drill", position: at(lab, 4, 0), direction: defines.direction.south, force: "player" })
    lab.surface.create_entity({ name: "stone-furnace", position: at(lab, 4, 2), force: "player" })
    lab.surface.create_entity({ name: "electric-mining-drill", position: at(lab, -1.5, 5.5), force: "player" })
    lab.surface.create_entity({ name: "entity-ghost", inner_name: "electric-mining-drill", position: at(lab, -1.5, 2.5), force: "player" })
    lab.surface.create_entity({ name: "entity-ghost", inner_name: "transport-belt", position: at(lab, 0.5, 1.5), force: "player" })
    const character = spawnEngineer(lab, -8, -6)
    const id = enqueue(createController(character), { kind: "mine", target: rock })
    awaitAction(id, 1200, (a) => {
      assert(a.status === "succeeded", describeAction(a))
      assert(!rock.valid, "rock mined")
    })
  })

  test("crafts 10 gears at real speed", () => {
    const lab = createLab(8)
    const character = spawnEngineer(lab)
    character.insert({ name: "iron-plate", count: 20 })
    const id = enqueue(createController(character), { kind: "craft", recipe: "iron-gear-wheel", count: 10 })
    awaitAction(id, 600, (a) => {
      assert(a.status === "succeeded", describeAction(a))
      assert(itemCount(character, "iron-gear-wheel") === 10)
      assert(itemCount(character, "iron-plate") === 0)
      const ticks = a.finishedTick! - a.startedTick!
      log(`[m1] crafted 10 gears in ${ticks} ticks`)
      assert(ticks >= 295, "0.5 s per gear")
    })
  })

  test("craft fails cleanly without ingredients", () => {
    const lab = createLab(8)
    const character = spawnEngineer(lab)
    character.insert({ name: "iron-plate", count: 5 })
    const ctrl = createController(character)
    const id = enqueue(ctrl, { kind: "craft", recipe: "iron-gear-wheel", count: 10 })
    awaitAction(id, 60, (a) => {
      assert(a.status === "failed" && a.reason === "missing-ingredients", describeAction(a))
      assert(itemCount(character, "iron-plate") === 5, "nothing consumed")
      assert(character.crafting_queue_size === 0, "nothing queued")
      assert(isIdle(ctrl))
    })
  })

  describe("burner drill", () => {
    let lab: Lab
    let character: LuaEntity
    let ctrl: number
    let drill: LuaEntity
    test("is placed on ore and fuelled with coal, then mines", () => {
      lab = createLab(32)
      orePatch(lab, 18, -2, 4, 4, 500)
      character = spawnEngineer(lab, -10, 0)
      character.insert({ name: "burner-mining-drill", count: 1 })
      character.insert({ name: "wooden-chest", count: 1 })
      character.insert({ name: "coal", count: 10 })
      ctrl = createController(character)
      const id = enqueue(ctrl, { kind: "place", item: "burner-mining-drill", position: at(lab, 20, 0), direction: defines.direction.east })
      awaitAction(id, 600, (a) => {
        assert(a.status === "succeeded", describeAction(a))
        drill = a.placed!
        assert(drill.valid && drill.name === "burner-mining-drill")
        assert(itemCount(character, "burner-mining-drill") === 0, "item consumed")
        assert(distance(character.position, drill.position) <= character.build_distance, "placed from within reach")
      })
    })
      .step(() => {
        // Catch the output in a chest, then fuel the drill.
        const drop = drill.drop_position
        enqueue(ctrl, { kind: "place", item: "wooden-chest", position: { x: math.floor(drop.x) + 0.5, y: math.floor(drop.y) + 0.5 } })
        const id = enqueue(ctrl, { kind: "insert", entity: drill, item: "coal", count: 5 })
        awaitAction(id, 600, (a) => {
          assert(a.status === "succeeded", describeAction(a))
          assert(drill.get_fuel_inventory()!.get_item_count("coal") === 5, "fuelled")
          assert(itemCount(character, "coal") === 5)
        })
      })
      .step(() => {
        after_ticks(600, () => {
          // Burner drill: 0.25 ore/s, so ~2 ore in 10 s.
          const chest = lab.surface.find_entities_filtered({ name: "wooden-chest", area: [at(lab, 18, -4), at(lab, 26, 4)] })[0]
          assert(chest, "chest placed at the drill's output")
          const ore = chest.get_item_count("iron-ore")
          log(`[m1] burner drill mined ${ore} ore in 600 ticks`)
          assert(ore >= 1, `drill output ${ore}`)
        })
      })
  })

  test("insert, take and pick up a chest", () => {
    const lab = createLab(24)
    const character = spawnEngineer(lab)
    character.insert({ name: "coal", count: 10 })
    const chest = lab.surface.create_entity({ name: "wooden-chest", position: at(lab, 18.5, 0.5), force: "player" })!
    const ctrl = createController(character)
    const ins = enqueue(ctrl, { kind: "insert", entity: chest, item: "coal", count: 10 })
    const take = enqueue(ctrl, { kind: "take", entity: chest, item: "coal", count: 4 })
    const tooMuch = enqueue(ctrl, { kind: "take", entity: chest, item: "coal", count: 50 })
    const pick = enqueue(ctrl, { kind: "pickUp", entity: chest })
    awaitAction(pick, 1200, (a) => {
      assert(getAction(ins)!.status === "succeeded", describeAction(getAction(ins)!))
      assert(getAction(take)!.status === "succeeded", describeAction(getAction(take)!))
      const t = getAction(tooMuch)!
      assert(t.status === "failed" && t.reason === "not-enough", describeAction(t))
      assert(a.status === "succeeded", describeAction(a))
      assert(!chest.valid, "chest mined")
      assert(itemCount(character, "wooden-chest") === 1, "chest returned")
      assert(itemCount(character, "coal") === 10, "contents returned with the chest")
    })
  })

  test("B99: picking up an own entity a tree's selection box covers walks to the tree out of reach, clears it, then picks up", () => {
    // Soak vps-b97b-7625436: a stray underground on the power plant's coal trunk was never picked up: every clear job
    // failed "tree-08 in front of it is out of reach" (stepMine walks to such a tree since B1; the pick-up did not).
    const lab = createLab(24)
    const character = spawnEngineer(lab)
    const ug = lab.surface.create_entity({ name: "underground-belt", position: at(lab, 18.5, 0.5), direction: defines.direction.west, type: "input", force: "player" })!
    // Trees just south of it: their tall selection boxes cover the belt from every side the character can stand on.
    for (const dx of [-0.6, 0, 0.6]) lab.surface.create_entity({ name: "tree-08", position: at(lab, 18.5 + dx, 1.3) })
    const ctrl = createController(character)
    const pick = enqueue(ctrl, { kind: "pickUp", entity: ug })
    awaitAction(pick, 3600, (a) => {
      assert(a.status === "succeeded", describeAction(a))
      assert(!ug.valid, "underground picked up")
      assert(itemCount(character, "underground-belt") === 1, "returned to the inventory")
    })
  })

  test("take with allowPartial grabs what is there; strict take still fails", () => {
    const lab = createLab(16)
    const character = spawnEngineer(lab)
    const chest = lab.surface.create_entity({ name: "wooden-chest", position: at(lab, 6.5, 0.5), force: "player" })!
    chest.insert({ name: "coal", count: 3 })
    const ctrl = createController(character)
    const strict = enqueue(ctrl, { kind: "take", entity: chest, item: "coal", count: 10 })
    const partial = enqueue(ctrl, { kind: "take", entity: chest, item: "coal", count: 10, allowPartial: true })
    const empty = enqueue(ctrl, { kind: "take", entity: chest, item: "coal", count: 10, allowPartial: true })
    awaitAction(empty, 600, (a) => {
      const s = getAction(strict)!
      assert(s.status === "failed" && s.reason === "not-enough", describeAction(s))
      const p = getAction(partial)!
      assert(p.status === "succeeded" && p.stats.items === 3, describeAction(p))
      assert(itemCount(character, "coal") === 3 && chest.get_item_count("coal") === 0)
      assert(a.status === "failed" && a.reason === "not-enough", `nothing left: ${describeAction(a)}`)
    })
  })

  test("cancelling a craft cancels its queued crafts and returns the ingredients", () => {
    const lab = createLab(8)
    const character = spawnEngineer(lab)
    character.insert({ name: "iron-plate", count: 20 })
    const id = enqueue(createController(character), { kind: "craft", recipe: "iron-gear-wheel", count: 10 })
    after_ticks(70, () => {
      assert(getAction(id)!.status === "running" && character.crafting_queue_size > 0, "crafting")
      assert(cancel(id))
      assert(character.crafting_queue_size === 0, "crafting queue emptied")
      const gears = itemCount(character, "iron-gear-wheel")
      assert(gears >= 1 && gears < 10, `crafted ${gears} before the cancel`)
      assert(itemCount(character, "iron-plate") === 20 - 2 * gears, `plates returned: ${itemCount(character, "iron-plate")}`)
    })
  })

  test("fills a ghost under player rules: the build check passes over it, and the ghost becomes the entity", () => {
    const lab = createLab(16)
    const character = spawnEngineer(lab)
    character.insert({ name: "inserter", count: 2 })
    const make = (x: number) =>
      lab.surface.create_entity({ name: "entity-ghost", inner_name: "inserter", position: at(lab, x, 0.5), direction: defines.direction.east, force: "player" })!
    const ghost = make(4.5)
    // An obstacle first: script-creating an entity on a ghost would remove the ghost.
    lab.surface.create_entity({ name: "stone-wall", position: at(lab, 6.5, 0.5), force: "neutral" })
    const blockedGhost = make(6.5)
    assert(character.can_place_entity({ name: "inserter", position: ghost.position, direction: defines.direction.east }), "a ghost does not block the player's build check")
    const ctrl = createController(character)
    const ok = enqueue(ctrl, { kind: "place", item: "inserter", position: ghost.position, direction: defines.direction.east, ghost })
    const blocked = enqueue(ctrl, { kind: "place", item: "inserter", position: blockedGhost.position, direction: defines.direction.east, ghost: blockedGhost })
    awaitAction(blocked, 300, (b) => {
      const a = getAction(ok)!
      assert(a.status === "succeeded", describeAction(a))
      assert(!ghost.valid && a.placed!.valid && a.placed!.name === "inserter" && a.placed!.direction === defines.direction.east, "ghost revived as the entity")
      assert(b.status === "failed" && b.reason === "cannot-place", describeAction(b))
      assert(blockedGhost.valid, "a failed fill leaves the ghost")
      assert(itemCount(character, "inserter") === 1, "only the placed item was used")
    })
  })

  // B257: this geometry did not reproduce the soak's pathfinder failure (the radius walk succeeds here); it pins that a
  // crew member builds a lake-island ghost from the shore. The stand-in fallback was validated by replaying the soak.
  test("B257: a build walk reaches a lake-island ghost whose only land in reach lies diagonally", () => {
    const lab = createLab(24)
    const character = spawnEngineer(lab, -18, 4)
    character.insert({ name: "inserter", count: 1 })
    // Water everywhere except a corridor (row 4, x -20..1) ending in a pocket 6.4 tiles from the island ghost at (6, 0):
    // the bench17/18 seed 3333 lake crossing, whose ghosts no walk with a radius of 7 ever reached.
    const tiles = []
    for (let x = -24; x < 24; x++) {
      for (let y = -24; y < 24; y++) {
        const land = (y === 4 && x >= -20 && x <= 1) || ((x === 5 || x === 6) && (y === 0 || y === 1))
        tiles.push({ name: land ? "grass-1" : "water", position: at(lab, x, y) })
      }
    }
    lab.surface.set_tiles(tiles)
    character.teleport(at(lab, -17.5, 4.5))
    // The island's other half is taken (a built underground belt there in the soak): the ghost's tile is land of its own.
    for (const y of [0.5, 1.5]) lab.surface.create_entity({ name: "stone-wall", position: at(lab, 5.5, y), force: "player" })
    const ghost = lab.surface.create_entity({ name: "entity-ghost", inner_name: "inserter", position: at(lab, 6.5, 0.5), direction: defines.direction.east, force: "player" })!
    assert(ghost !== undefined && ghost.valid, "the island ghost exists")
    const ctrl = createController(character)
    const id = enqueue(ctrl, { kind: "place", item: "inserter", position: ghost.position, direction: defines.direction.east, ghost })
    awaitAction(id, 3600, (a) => {
      assert(a.status === "succeeded", describeAction(a))
      assert(!ghost.valid && a.placed !== undefined && a.placed.valid, "the ghost was built")
    })
  })

  // B425 (rx12 seed 8033112): the open tiles nearest the walker were an islet no walk can reach, and the shore it can reach
  // lay outside the path radius (7) but inside the build reach (9). All tries went to the islet; the ghost stayed forever.
  test("B425: a build walk skips an islet beside the ghost and builds from the far shore, 7.5 tiles away", () => {
    const lab = createLab(24)
    const character = spawnEngineer(lab, -18, 0)
    character.insert({ name: "inserter", count: 1 })
    const tiles = []
    for (let x = -14; x < 7; x++) {
      for (let y = -14; y < 14; y++) {
        const land = (x >= -5 && x <= -3 && y >= -1 && y <= 1) || (x === 0 && y === 0)
        if (!land) tiles.push({ name: "water", position: at(lab, x, y) })
      }
    }
    lab.surface.set_tiles(tiles)
    const ghost = lab.surface.create_entity({ name: "entity-ghost", inner_name: "inserter", position: at(lab, 0.5, 0.5), direction: defines.direction.east, force: "player" })!
    const ctrl = createController(character)
    const id = enqueue(ctrl, { kind: "place", item: "inserter", position: ghost.position, direction: defines.direction.east, ghost })
    awaitAction(id, 3600, (a) => {
      assert(a.status === "succeeded", describeAction(a))
      assert(!ghost.valid && a.placed !== undefined && a.placed.valid, "the ghost was built")
      assert(character.position.x > at(lab, 6, 0).x, "from the far shore")
    })
  })

  test("cancel stops a walk and the queue moves on", () => {
    const lab = createLab(32)
    const character = spawnEngineer(lab, -20, 0)
    character.insert({ name: "iron-plate", count: 2 })
    const ctrl = createController(character)
    const walk = enqueue(ctrl, { kind: "walk", goal: at(lab, 20, 0) })
    const craft = enqueue(ctrl, { kind: "craft", recipe: "iron-gear-wheel", count: 1 })
    let x = 0
    after_ticks(60, () => {
      assert(getAction(walk)!.status === "running")
      assert(cancel(walk))
      assert(getAction(walk)!.status === "cancelled")
      x = character.position.x
    })
    after_ticks(70, () => {
      assert(math.abs(character.position.x - x) < 0.01, "stopped walking")
    })
    after_ticks(120, () => {
      assert(getAction(craft)!.status === "succeeded", describeAction(getAction(craft)!))
    })
  })

  test("character death fails the running and queued actions", () => {
    const lab = createLab(32)
    const character = spawnEngineer(lab, -20, 0)
    const ctrl = createController(character)
    const walk = enqueue(ctrl, { kind: "walk", goal: at(lab, 20, 0) })
    const craft = enqueue(ctrl, { kind: "craft", recipe: "iron-gear-wheel", count: 1 })
    after_ticks(30, () => character.die())
    after_ticks(32, () => {
      const a = getAction(walk)!
      assert(a.status === "failed" && a.reason === "character-invalid", describeAction(a))
      assert(getAction(craft)!.reason === "character-invalid")
      const late = enqueue(ctrl, { kind: "walk", goal: at(lab, 0, 0) })
      assert(getAction(late)!.reason === "character-invalid", "dead controller rejects new work")
    })
  })

  test("an in-progress walk resumes after a script reload", () => {
    const lab = createLab(64)
    wall(lab, 0, -20, 20)
    const character = spawnEngineer(lab, -50, 0)
    const goal = at(lab, 50, 0)
    const id = enqueue(createController(character), { kind: "walk", goal })
    storage.testScratch = { reloadAction: id, goal, character }
    after_ticks(150, () => {
      const a = getAction(id)!
      assert(a.status === "running" && a.walk?.phase === "follow", describeAction(a))
      storage.testScratch!.xBeforeReload = character.position.x
    })
  }).after_reload_script(() => {
    const scratch = storage.testScratch!
    const id = scratch.reloadAction as number
    const character = scratch.character as LuaEntity
    const goal = scratch.goal as MapPosition
    const a = getAction(id)!
    assert(a.status === "running" && a.walk?.phase === "follow", `resumed mid-walk: ${describeAction(a)}`)
    assert(character.position.x > (scratch.xBeforeReload as number) - 1, "kept its position")
    awaitAction(id, 2000, (fin) => {
      assert(fin.status === "succeeded", describeAction(fin))
      assert(distance(character.position, goal) <= 1, "at the goal")
      assert(fin.stats.repaths === 0, "followed the stored path without re-pathing")
      storage.testScratch = undefined
    })
  })

  describe("debug parity toggles (off by default, never in acceptance runs)", () => {
    test("benchmark walk teleports along its path", () => {
      setConfigOverride("benchmarkWalkTiles", 32)
      const lab = createLab(64)
      const character = spawnEngineer(lab, -40, 0)
      const goal = at(lab, 40, 0)
      const id = enqueue(createController(character), { kind: "walk", goal })
      awaitAction(id, 120, (a) => {
        assert(a.status === "succeeded", describeAction(a))
        assert(distance(character.position, goal) <= 1, `at the goal (${character.position.x},${character.position.y})`)
        // A player at 0.15 tiles/tick needs ~530 ticks for 80 tiles; the benchmark walker does it in a few.
        assert(a.stats.walkTicks <= 10, `teleported (${a.stats.walkTicks} walking ticks)`)
      })
    })

    test("benchmark crafting multiplies the force's hand-crafting speed", () => {
      setConfigOverride("benchmarkCraftingMultiplier", 20)
      const lab = createLab(8)
      const faction = createFaction(`bench-craft-${game.tick}`, { position: at(lab, 0, 0), crew: 1, starterItems: {} })
      const force = game.forces[faction.force]
      assert(force.manual_crafting_speed_modifier === 19, `the force's crafting modifier (${force.manual_crafting_speed_modifier})`)
      const member = storage.crew[faction.crew[0]]
      const character = member.character
      character.insert({ name: "iron-plate", count: 20 })
      // 10 gears are 300 ticks at player parity; 20× finishes well inside 60.
      const id = enqueue(member.controller, { kind: "craft", recipe: "iron-gear-wheel", count: 10 })
      awaitAction(id, 60, (a) => {
        assert(a.status === "succeeded", describeAction(a))
        assert(itemCount(character, "iron-gear-wheel") === 10)
        destroyFaction(faction.name)
      })
    })

    test("instant-craft finishes at once", () => {
      setConfigOverride("debugInstantCraft", true)
      const character = spawnEngineer(createLab(8))
      character.insert({ name: "iron-plate", count: 20 })
      const id = enqueue(createController(character), { kind: "craft", recipe: "iron-gear-wheel", count: 10 })
      awaitAction(id, 5, (a) => {
        assert(a.status === "succeeded", describeAction(a))
        assert(itemCount(character, "iron-gear-wheel") === 10)
      })
    })

    test("reach multiplier lets the character place from farther away without walking", () => {
      setConfigOverride("debugReachMultiplier", 3)
      const lab = createLab(32)
      const character = spawnEngineer(lab)
      character.insert({ name: "wooden-chest", count: 1 })
      const id = enqueue(createController(character), { kind: "place", item: "wooden-chest", position: at(lab, 20.5, 0.5) })
      awaitAction(id, 600, (a) => {
        assert(a.status === "succeeded", describeAction(a))
        assert(a.stats.walkTicks === 0, `walked ${a.stats.walkTicks} ticks`)
        assert(character.build_distance >= 30, `build distance ${character.build_distance}`)
      })
    })

    test("teleport-when-stuck hops instead of re-pathing", () => {
      setConfigOverride("debugTeleportWhenStuck", true)
      const lab = createLab(48)
      const character = spawnEngineer(lab, -30, 0)
      const id = enqueue(createController(character), { kind: "walk", goal: at(lab, 30, 0) })
      let dropped = false
      on_tick(() => {
        if (!dropped && getAction(id)!.walk?.phase === "follow" && character.position.x > lab.origin.x - 25) {
          wall(lab, 0, -6, 6)
          dropped = true
        }
      })
      awaitAction(id, 3000, (a) => {
        assert(a.status === "succeeded", describeAction(a))
        assert(a.stats.teleports >= 1 && a.stats.repaths === 0, `teleports ${a.stats.teleports}, repaths ${a.stats.repaths}`)
      })
    })
  })

  // B378 (fx2 seed 11): two members stacked 0.2 tiles apart blocked each other's path start and both escaped to the
  // same spot for 5.5 game-hours. Each must step out its own way and arrive.
  test("B378: two stacked members both walk out to their goals", () => {
    const lab = createLab()
    const a = spawnEngineer(lab, 0, 0)
    a.teleport({ x: a.position.x + 0.43, y: a.position.y + 0.3 })
    const b = lab.surface.create_entity({ name: "character", position: { x: a.position.x - 0.08, y: a.position.y - 0.17 }, force: a.force })!
    const goals = [at(lab, 20, -10), at(lab, 20, 10)]
    const ids = [enqueue(createController(a), { kind: "walk", goal: goals[0] }), enqueue(createController(b), { kind: "walk", goal: goals[1] })]
    async(3000)
    on_tick(() => {
      const acts = ids.map((id) => getAction(id)!)
      if (acts.some((x) => x.status === "queued" || x.status === "running")) return
      for (const x of acts) assert(x.status === "succeeded", describeAction(x))
      assert(distance(a.position, goals[0]) <= 1 && distance(b.position, goals[1]) <= 1, "both at their goals")
      done()
    })
  })

  // User request 2026-12-08: the crew drives on long trips (character/drive.ts).
  function carryCar(character: LuaEntity): void {
    character.get_main_inventory()!.insert({ name: "car", count: 1 })
    character.get_main_inventory()!.insert({ name: "coal", count: 20 })
  }

  /** Courses for the drive tests: wall lines (x, y0, y1) the route must wind around. */
  const COURSES: [number, number, number][][] = [
    [[-40, -100, 60], [30, -60, 100]],
    [[-60, -20, 120], [0, -120, 20], [60, -20, 120]],
    [[-20, -90, 90]],
    [[-70, -120, 40], [-10, -40, 120], [50, -120, 40]],
    [[-80, -10, 120], [-50, -120, 10], [-20, -10, 120], [10, -120, 10], [40, -10, 120], [70, -120, 10]],
    [[-30, -5, 5], [0, -30, -10], [0, 10, 30], [30, -5, 5]],
    [[-60, -120, -3], [-60, 3, 120], [20, -120, -3], [20, 3, 120]],
    [[-90, -50, 50], [-45, -120, 0], [-45, 30, 120], [15, -60, 60], [65, -120, 20], [65, 40, 120]],
  ]
  function driveCourse(k: number): void {
    test(`drives a long walk around walls and puts the car away (course ${k})`, () => {
      const lab = createLab(128)
      for (const [x, y0, y1] of COURSES[k]) wall(lab, x, y0, y1)
      const character = spawnEngineer(lab, -110, 0)
      carryCar(character)
      const goal = at(lab, 110, 0)
      const id = enqueue(createController(character), { kind: "walk", goal })
      awaitAction(id, 8000, (a) => {
        const ticks = a.finishedTick! - a.startedTick!
        log(`[drive] course ${k}: ${a.status} in ${ticks} ticks, drove ${string.format("%.0f", a.stats.driveTiles ?? 0)} route tiles in ${a.stats.driveTicks} ticks, walked ${a.stats.walkTicks} ticks`)
        assert(a.status === "succeeded", describeAction(a))
        assert(distance(character.position, goal) <= 1, "at the goal")
        assert((a.stats.drives ?? 0) === 1, `drove ${a.stats.drives} times`)
        assert(character.vehicle === undefined, "out of the car")
        assert(itemCount(character, "car") === 1, "the car is back in the inventory")
        assert(lab.surface.count_entities_filtered({ name: "car" }) === 0, "no car left on the ground")
      })
    })
  }
  for (let k = 0; k < COURSES.length; k++) driveCourse(k)

  test("walks a trip shorter than crew-drive-min-tiles", () => {
    const lab = createLab(64)
    const character = spawnEngineer(lab, -30, 0)
    carryCar(character)
    const goal = at(lab, 30, 0)
    const id = enqueue(createController(character), { kind: "walk", goal })
    awaitAction(id, 1500, (a) => {
      assert(a.status === "succeeded", describeAction(a))
      assert((a.stats.drives ?? 0) === 0, "did not drive")
      assert(itemCount(character, "car") === 1, "kept the car")
    })
  })

  test("a cancelled drive gets out and picks the car up", () => {
    const lab = createLab(128)
    const character = spawnEngineer(lab, -110, 0)
    carryCar(character)
    const id = enqueue(createController(character), { kind: "walk", goal: at(lab, 110, 0) })
    async(2000)
    on_tick(() => {
      if (character.vehicle === undefined) return
      cancel(id)
      assert(character.vehicle === undefined, "out of the car")
      assert(itemCount(character, "car") === 1, "the car is back in the inventory")
      assert(lab.surface.count_entities_filtered({ name: "car" }) === 0, "no car left on the ground")
      done()
      return false
    })
  })
})

