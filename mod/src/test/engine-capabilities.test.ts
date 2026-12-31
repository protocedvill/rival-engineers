import { boxTiles } from "../planner/grid"
import { LuaEntity, LuaForce, LuaSurface, MapPosition } from "factorio:runtime"
import { PathfinderWaypoint } from "factorio:runtime"
import { forgetPathRequest, getPathRequest, requestCharacterPath, spotInPocket } from "../character/pathing"
import { FREE, tkey } from "../planner/grid"
import { growthClaimView } from "../planner/runtime"
import { chunkKnown } from "../strategy/arms"
import { packsResearched } from "../strategy/stage"
import { onSectorScanned } from "../strategy/explore"
import { encodeWells } from "../modules/generators"
import { generatedModule } from "../modules/library"
import { rateOf } from "../modules/rates"
import { stampModule } from "../modules/stamp"
import { at, createLab, everyTickFor, itemCount, spawnEngineer } from "./lab"

// M0 spike: can a character entity with NO attached player perform every player action the crew
// needs, using player-equivalent APIs (SPEC §5.1)? These tests pin those engine assumptions so a
// Factorio update that breaks them fails CI instead of silently breaking the AI.

function maxDetour(y0: number, path: PathfinderWaypoint[]): number {
  let max = 0
  for (const wp of path) max = math.max(max, math.abs(wp.position.y - y0))
  return max
}

describe("player-less character", () => {
  test("walks when walking_state is set", () => {
    const lab = createLab()
    const character = spawnEngineer(lab)
    const startX = character.position.x
    everyTickFor(59, () => {
      character.walking_state = { walking: true, direction: defines.direction.east }
    })
    after_ticks(60, () => {
      // Vanilla running speed is 0.15 tiles/tick, so ~9 tiles in 60 ticks.
      const moved = character.position.x - startX
      assert(moved > 7 && moved < 10, `moved ${moved} tiles`)
    })
  })

  test("walking_state persists without being re-set each tick", () => {
    const lab = createLab()
    const character = spawnEngineer(lab)
    const startX = character.position.x
    character.walking_state = { walking: true, direction: defines.direction.east }
    after_ticks(60, () => {
      const moved = character.position.x - startX
      // Record the behaviour either way; the controller re-sets every tick regardless.
      log(`[spike] walking_state set once: moved ${moved} tiles in 60 ticks`)
    })
  })

  test("pathfinder routes a character around an obstacle", () => {
    const lab = createLab()
    const character = spawnEngineer(lab, -10, 0)
    for (let y = -8; y <= 8; y++) {
      lab.surface.create_entity({ name: "stone-wall", position: at(lab, 0.5, y + 0.5), force: "neutral" })
    }
    const id = requestCharacterPath(character, at(lab, 10, 0))
    async(600)
    on_tick(() => {
      const req = getPathRequest(id)!
      if (req.status === "pending") return
      assert(req.status === "found", `path status ${req.status}`)
      assert(maxDetour(lab.origin.y, req.path!) > 8, "path goes around the wall, not through it")
      forgetPathRequest(id)
      done()
    })
  })

  // fx2 seed 11 (3.7-9.2 h): members 1 and 4 stood 0.2 tiles apart at 904.9,19.2 and every path request of either
  // failed for 5.5 game-hours, with open ground all round ("no pocket: more than 900 tiles").
  test("B378 finding: a character standing on another blocks the other's path request", () => {
    const lab = createLab()
    const a = spawnEngineer(lab, 0, 0)
    a.teleport({ x: a.position.x + 0.43, y: a.position.y + 0.3 })
    const b = lab.surface.create_entity({ name: "character", position: { x: a.position.x - 0.08, y: a.position.y - 0.17 }, force: a.force })!
    const alone = spawnEngineer(lab, 0, 20)
    const ids = [requestCharacterPath(a, at(lab, 20, 0)), requestCharacterPath(b, at(lab, 20, 0)), requestCharacterPath(alone, at(lab, 20, 20))]
    async(600)
    on_tick(() => {
      const reqs = ids.map((id) => getPathRequest(id)!)
      if (reqs.some((r) => r.status === "pending")) return
      log(`[engine] B378: stacked ${reqs[0].status}/${reqs[1].status} (b at ${b.position.x - a.position.x},${b.position.y - a.position.y}), alone ${reqs[2].status}`)
      assert(reqs[2].status === "found", "a lone character finds its path")
      // If this starts finding paths, an engine update changed it: the B378 escape rule (walk.ts) may be unneeded.
      assert(reqs[0].status !== "found" && reqs[1].status !== "found", "stacked characters block each other's path start")
      for (const id of ids) forgetPathRequest(id)
      done()
    })
  })

  test("pathfinder only routes around obstacles when requested as the neutral force", () => {
    // The unit pathfinder treats entities the requesting force could attack as destroyable and paths
    // through them. Requested as the character's own force, it walks straight through a neutral wall
    // (and trees, and other forces' buildings). As the neutral force, everything blocks. If this test
    // fails, an engine update changed that behaviour: revisit requestCharacterPath.
    const lab = createLab()
    const character = spawnEngineer(lab, -10, 0)
    for (let y = -20; y <= 20; y++) {
      lab.surface.create_entity({ name: "stone-wall", position: at(lab, 0.5, y + 0.5), force: "neutral" })
    }
    const request = (force: string) => {
      const id = lab.surface.request_path({
        bounding_box: character.prototype.collision_box,
        collision_mask: character.prototype.collision_mask,
        start: character.position,
        goal: at(lab, 10, 0),
        force,
        radius: 1,
        entity_to_ignore: character,
        pathfind_flags: { cache: false },
      })
      storage.pathRequests[id] = { status: "pending" } // collected by the mod's handler
      return id
    }
    const asPlayer = request("player")
    const asNeutral = request("neutral")
    async(600)
    on_tick(() => {
      const p = getPathRequest(asPlayer)!
      const n = getPathRequest(asNeutral)!
      if (p.status === "pending" || n.status === "pending") return
      const through = maxDetour(lab.origin.y, p.path!)
      const around = maxDetour(lab.origin.y, n.path!)
      log(`[spike] wall detour as player force: ${through}, as neutral force: ${around}`)
      assert(through < 1, "player-force path goes through the neutral wall")
      assert(around > 20, "neutral-force path goes around")
      forgetPathRequest(asPlayer)
      forgetPathRequest(asNeutral)
      done()
    })
  })

  test("mines a resource at real speed via mining_state", () => {
    const lab = createLab()
    const character = spawnEngineer(lab)
    const orePos = at(lab, 1.5, 0.5)
    lab.surface.create_entity({ name: "iron-ore", position: orePos, amount: 100 })
    everyTickFor(299, () => {
      character.update_selected_entity(orePos)
      character.mining_state = { mining: true, position: orePos }
    })
    after_ticks(300, () => {
      // Hand mining: iron ore mining_time 1 / character mining_speed 0.5 = 2 s = 120 ticks each.
      const mined = itemCount(character, "iron-ore")
      log(`[spike] mined ${mined} iron ore in 300 ticks`)
      assert(mined >= 2 && mined <= 3, `mined ${mined}`)
    })
  })

  test("hand-crafts with real crafting time via begin_crafting", () => {
    const lab = createLab()
    const character = spawnEngineer(lab)
    character.insert({ name: "iron-plate", count: 4 })
    const started = character.begin_crafting({ recipe: "iron-gear-wheel", count: 2 })
    assert(started === 2, `queued ${started}`)
    after_ticks(20, () => {
      // Gear takes 0.5 s = 30 ticks: none finished yet.
      assert(itemCount(character, "iron-gear-wheel") === 0, "no instant crafting")
    })
    after_ticks(70, () => {
      assert(itemCount(character, "iron-gear-wheel") === 2, "both gears crafted")
    })
  })

  test("can_place_entity respects reach; placing consumes the item", () => {
    const lab = createLab()
    const character = spawnEngineer(lab)
    character.insert({ name: "stone-furnace", count: 1 })
    const near = at(lab, 3, 0)
    const far = at(lab, 30, 0)
    assert(character.can_place_entity({ name: "stone-furnace", position: near }), "near placement allowed")
    const farAllowed = character.can_place_entity({ name: "stone-furnace", position: far })
    log(`[spike] can_place_entity at 30 tiles: ${farAllowed} (build_distance=${character.build_distance})`)
    assert(!farAllowed, "far placement must be out of reach")

    const removed = character.remove_item({ name: "stone-furnace", count: 1 })
    assert(removed === 1)
    const furnace = lab.surface.create_entity({
      name: "stone-furnace",
      position: near,
      force: character.force,
      raise_built: true,
    })
    assert(furnace?.valid, "furnace placed")
    assert(itemCount(character, "stone-furnace") === 0)
  })

  test("reach-checked insert into an entity", () => {
    const lab = createLab()
    const character = spawnEngineer(lab)
    const furnace = lab.surface.create_entity({ name: "stone-furnace", position: at(lab, 3, 0), force: "player" })!
    const farChest = lab.surface.create_entity({ name: "wooden-chest", position: at(lab, 30, 0), force: "player" })!
    assert(character.can_reach_entity(furnace), "furnace in reach")
    assert(!character.can_reach_entity(farChest), "far chest out of reach")
    character.insert({ name: "coal", count: 5 })
    const moved = furnace.insert({ name: "coal", count: character.remove_item({ name: "coal", count: 5 }) })
    assert(moved === 5)
    assert(furnace.get_fuel_inventory()!.get_item_count("coal") === 5)
  })

  test("picks up a placed entity via mining_state", () => {
    const lab = createLab()
    const character = spawnEngineer(lab)
    const pos = at(lab, 2.5, 0.5)
    lab.surface.create_entity({ name: "wooden-chest", position: pos, force: "player" })
    everyTickFor(89, () => {
      character.update_selected_entity(pos)
      character.mining_state = { mining: true, position: pos }
    })
    after_ticks(90, () => {
      const pickedUp = itemCount(character, "wooden-chest")
      log(`[spike] mining_state pick-up of wooden chest: ${pickedUp}`)
      assert(pickedUp === 1, "chest returned to inventory")
    })
  })

  test("hand-crafting by a player-less character does not fire craft-item research triggers (M5a finding)", () => {
    const lab = createLab()
    const force = game.forces["m5-trigger"] ?? game.create_force("m5-trigger")
    force.reset()
    for (const t of ["steam-power", "electronics"]) force.technologies[t].researched = true
    const character = lab.surface.create_entity({ name: "character", position: at(lab, 0, 0), force })!
    character.insert({ name: "electronic-circuit", count: 10 })
    character.insert({ name: "iron-gear-wheel", count: 10 })
    character.insert({ name: "transport-belt", count: 4 })
    assert(character.begin_crafting({ recipe: "lab", count: 1 }) === 1, "lab queued")
    after_ticks(200, () => {
      assert(itemCount(character, "lab") === 1, "lab crafted")
      const researched = force.technologies["automation-science-pack"].researched
      log(`[spike] craft-item trigger (lab) after a player-less hand-craft: researched = ${researched}`)
      assert(!researched, "the engine fired the trigger: the crew's emulation (strategy/factory.ts) is no longer needed")
    })
  })
  // M7d (P48: "engine tests first: robots and personal roboports must work for a force with no players (radars do not,
  // D62)"). Each test sets the same scene up for a script-created force and for the player force, and logs both.
  test("M7d (P48): a roboport network builds ghosts and removes trees for a force with no players", () => {
    const lab = createLab(48)
    const npf = game.forces["m7d-net"] ?? game.create_force("m7d-net")
    const scene = (f: LuaForce, ox: number): { ghosts: LuaEntity[]; tree: LuaEntity } => {
      const p = (dx: number, dy: number): MapPosition => at(lab, ox + dx, dy)
      const eei = lab.surface.create_entity({ name: "electric-energy-interface", position: p(-6, 0), force: f })!
      eei.electric_buffer_size = 1e9
      eei.power_production = 1e7
      lab.surface.create_entity({ name: "medium-electric-pole", position: p(-4, 2), force: f })
      const port = lab.surface.create_entity({ name: "roboport", position: p(0, 0), force: f })!
      port.get_inventory(defines.inventory.roboport_robot)!.insert({ name: "construction-robot", count: 10 })
      const chest = lab.surface.create_entity({ name: "storage-chest", position: p(3.5, 3.5), force: f })!
      chest.insert({ name: "transport-belt", count: 20 })
      chest.insert({ name: "iron-chest", count: 2 })
      const ghosts: LuaEntity[] = []
      for (let x = -5; x < 5; x++) ghosts.push(lab.surface.create_entity({ name: "entity-ghost", inner_name: "transport-belt", position: p(x + 0.5, 10.5), force: f })!)
      ghosts.push(lab.surface.create_entity({ name: "entity-ghost", inner_name: "iron-chest", position: p(6.5, 12.5), force: f })!)
      const tree = lab.surface.create_entity({ name: "tree-01", position: p(-8, 14) })!
      tree.order_deconstruction(f)
      return { ghosts, tree }
    }
    const np = scene(npf, -22)
    const pl = scene(game.forces.player, 22)
    const count = (sc: { ghosts: LuaEntity[] }): number => sc.ghosts.filter((g) => !g.valid).length
    async(3600 * 2)
    const start = game.tick
    on_tick(() => {
      const t = game.tick - start
      if (t % 600 === 0) log(`[m7d-net] ${t / 60}s: player-less built ${count(np)}/11 tree ${np.tree.valid ? "standing" : "gone"}; player built ${count(pl)}/11 tree ${pl.tree.valid ? "standing" : "gone"}`)
      const finished = count(np) === 11 && !np.tree.valid
      if (!finished && t < 3600 * 2 - 10) return
      assert(count(pl) === 11 && !pl.tree.valid, `the scene works for the player force (${count(pl)}/11, tree ${pl.tree.valid})`)
      assert(finished, `player-less force: robots built ${count(np)}/11 ghosts, tree ${np.tree.valid ? "standing" : "gone"}`)
      done()
      return false
    })
  })

  test("M7d (P48): a player-less character's personal roboport builds ghosts from its inventory", () => {
    const lab = createLab(48)
    const npf = game.forces["m7d-personal"] ?? game.create_force("m7d-personal")
    const scene = (f: LuaForce, ox: number): { ghosts: LuaEntity[]; ch: LuaEntity; tree: LuaEntity } => {
      const p = (dx: number, dy: number): MapPosition => at(lab, ox + dx, dy)
      const ch = lab.surface.create_entity({ name: "character", position: p(0, 0), force: f })!
      const armor = ch.get_inventory(defines.inventory.character_armor)!
      armor.insert({ name: "modular-armor" })
      const grid = armor[0].grid!
      grid.put({ name: "personal-roboport-equipment" })
      grid.put({ name: "battery-equipment" })
      ch.get_main_inventory()!.insert({ name: "construction-robot", count: 10 })
      ch.get_main_inventory()!.insert({ name: "transport-belt", count: 20 })
      const ghosts: LuaEntity[] = []
      for (let x = -4; x < 4; x++) ghosts.push(lab.surface.create_entity({ name: "entity-ghost", inner_name: "transport-belt", position: p(x + 0.5, 6.5), force: f })!)
      const tree = lab.surface.create_entity({ name: "tree-01", position: p(-6, -6) })!
      tree.order_deconstruction(f)
      return { ghosts, ch, tree }
    }
    const np = scene(npf, -22)
    const pl = scene(game.forces.player, 22)
    const charge = (ch: LuaEntity): void => {
      const grid = ch.get_inventory(defines.inventory.character_armor)![0].grid!
      for (const e of grid.equipment) e.energy = e.max_energy
    }
    const count = (sc: { ghosts: LuaEntity[] }): number => sc.ghosts.filter((g) => !g.valid).length
    async(3600 * 2)
    const start = game.tick
    on_tick(() => {
      const t = game.tick - start
      charge(np.ch)
      charge(pl.ch)
      if (t % 600 === 0) log(`[m7d-personal] ${t / 60}s: player-less built ${count(np)}/8 tree ${np.tree.valid ? "standing" : "gone"} robots in inventory ${np.ch.get_main_inventory()!.get_item_count("construction-robot")}; player built ${count(pl)}/8 tree ${pl.tree.valid ? "standing" : "gone"}`)
      const finished = count(np) === 8 && !np.tree.valid
      if (!finished && t < 3600 * 2 - 10) return
      assert(count(pl) === 8 && !pl.tree.valid, `the scene works for the player force (${count(pl)}/8, tree ${pl.tree.valid})`)
      assert(finished, `player-less character: personal robots built ${count(np)}/8 ghosts, tree ${np.tree.valid ? "standing" : "gone"}`)
      done()
      return false
    })
  })

  test("D62 finding: a player-less force's radar still sector-scans (events fire) but charts and generates nothing, even through force.chart", () => {
    async(3600 * 4)
    const surface = game.create_surface("d62-diag", { seed: 4242, autoplace_controls: { "enemy-base": { frequency: 0, size: 0, richness: 0 } } } as never)
    const npf = game.forces["d62-diag"] ?? game.create_force("d62-diag")
    const pf = game.forces.player
    const scans: Record<string, number> = {}
    const scanDist: Record<string, number[]> = {}
    const charted: Record<string, number> = {}
    // Restored afterwards: the mod handles on_sector_scanned itself (P43 (a)).
    const modScan = script.get_event_handler(defines.events.on_sector_scanned)
    const modCharted = script.get_event_handler(defines.events.on_chunk_charted)
    script.on_event(defines.events.on_sector_scanned, (e) => {
      const f = e.radar.force.name
      scans[f] = (scans[f] ?? 0) + 1
      const r = e.radar.position
      const d = math.max(math.abs(e.chunk_position.x - math.floor(r.x / 32)), math.abs(e.chunk_position.y - math.floor(r.y / 32)))
      ;(scanDist[f] ??= []).push(d)
    })
    script.on_event(defines.events.on_chunk_charted, (e) => {
      if (e.surface_index !== surface.index) return
      charted[e.force.name] = (charted[e.force.name] ?? 0) + 1
    })
    const setUp = (pos: MapPosition, f: LuaForce): LuaEntity => {
      surface.request_to_generate_chunks(pos, 0)
      surface.force_generate_chunk_requests()
      for (const e of surface.find_entities_filtered({ area: [[pos.x - 6, pos.y - 6], [pos.x + 6, pos.y + 6]] })) if (e.type !== "resource") e.destroy()
      const radar = surface.create_entity({ name: "radar", position: pos, force: f })!
      const eei = surface.create_entity({ name: "electric-energy-interface", position: { x: pos.x + 4, y: pos.y }, force: f })!
      eei.electric_buffer_size = 1e8
      eei.power_production = 1e6
      surface.create_entity({ name: "small-electric-pole", position: { x: pos.x + 2, y: pos.y - 1 }, force: f })
      return radar
    }
    const a = { x: 1600.5, y: 1600.5 }
    const b = { x: 1920.5, y: 1600.5 }
    setUp(a, npf)
    setUp(b, pf)
    const count = (f: LuaForce, pos: MapPosition, what: string): number => {
      let n = 0
      const cx = math.floor(pos.x / 32)
      const cy = math.floor(pos.y / 32)
      for (let dy = -3; dy <= 3; dy++) {
        for (let dx = -3; dx <= 3; dx++) {
          const c = { x: cx + dx, y: cy + dy }
          if (what === "charted" && f.is_chunk_charted(surface, c)) n++
          if (what === "requested" && f.is_chunk_requested_for_charting(surface, c)) n++
          if (what === "generated" && surface.is_chunk_generated(c)) n++
          if (what === "visible" && f.is_chunk_visible(surface, c)) n++
        }
      }
      return n
    }
    const report = (label: string): void => {
      for (const [f, pos] of [[npf, a], [pf, b]] as [LuaForce, MapPosition][]) {
        log(`[d62] ${label} ${f.name}: charted ${count(f, pos, "charted")} requested ${count(f, pos, "requested")} visible ${count(f, pos, "visible")} generated ${count(f, pos, "generated")}/49; sector scans ${scans[f.name] ?? 0} at rings ${(scanDist[f.name] ?? []).join(",")}; chunk_charted events ${charted[f.name] ?? 0}`)
      }
    }
    after_ticks(600, () => report("10s"))
    after_ticks(3600 * 3, () => {
      report("3min")
      // 10 MJ per sector at 300 kW: one scan about every 33 s, for either force.
      assert((scans[npf.name] ?? 0) >= 4, `player-less radar sector-scans: ${scans[npf.name] ?? 0} events`)
      assert(count(npf, a, "charted") === 0 && count(npf, a, "requested") > 0, "player-less: scanned chunks are requested for charting, never charted")
      assert(count(npf, a, "generated") === 1, "player-less: the radar generates nothing")
      assert(count(pf, b, "charted") === 49 && count(pf, b, "generated") === 49, "player force: nearby square charted and generated")
      // A script chart of the player-less force's nearby square.
      npf.chart(surface, [[a.x - 112, a.y - 112], [a.x + 112, a.y + 112]])
    })
    after_ticks(3600 * 3 + 300, () => {
      report("after force.chart")
      assert(count(npf, a, "charted") === 0 && count(npf, a, "requested") === 49, "player-less: force.chart only requests")
      script.on_event(defines.events.on_sector_scanned, modScan as never)
      script.on_event(defines.events.on_chunk_charted, modCharted as never)
      game.delete_surface(surface)
      done()
    })
  })

  test("P43 (a): a faction radar's sector scan makes the chunk known ground for that faction's plans", () => {
    const lab = createLab()
    const force = game.forces["p43-scan"] ?? game.create_force("p43-scan")
    const radar = lab.surface.create_entity({ name: "radar", position: at(lab, 0.5, 0.5), force })!
    assert(script.get_event_handler(defines.events.on_sector_scanned) !== undefined, "the mod handles on_sector_scanned")
    // A stand-in faction, only for this synchronous call (tick handlers never see it).
    const name = "p43-test"
    const factions = storage.factions as Record<string, unknown>
    const factories = (storage.factories ??= {}) as Record<string, unknown>
    factions[name] = { force: force.name }
    factories[name] = {}
    storage.factionOrder.push(name)
    const chunk = { x: 7, y: -3 }
    onSectorScanned({ radar, chunk_position: chunk, area: { left_top: { x: 224, y: -96 }, right_bottom: { x: 256, y: -64 } }, name: defines.events.on_sector_scanned, tick: game.tick } as never)
    const got = (factories[name] as { radarChunks?: Record<number, boolean> }).radarChunks
    storage.factionOrder.pop()
    delete factions[name]
    delete factories[name]
    radar.destroy()
    assert(got?.[tkey(chunk.x, chunk.y)] === true, "scanned chunk recorded")
    const known = { home: { x: 0, y: 0, w: 64, h: 64 }, explored: [], scanned: got }
    assert(chunkKnown(chunk.x, chunk.y, known, () => false), "known to the planner")
    assert(!chunkKnown(chunk.x + 1, chunk.y, known, () => false), "its neighbour is not")
  })

  test("D62 finding: a powered radar charts for the player force but not for a force with no players", () => {
    const surface = game.create_surface("d62-radar", { seed: 4242, autoplace_controls: { "enemy-base": { frequency: 0, size: 0, richness: 0 } } } as never)
    const force = game.forces["d62-radar"] ?? game.create_force("d62-radar")
    const setUp = (pos: MapPosition, f: LuaForce): LuaEntity => {
      surface.request_to_generate_chunks(pos, 0)
      surface.force_generate_chunk_requests()
      for (const e of surface.find_entities_filtered({ area: [[pos.x - 6, pos.y - 6], [pos.x + 6, pos.y + 6]] })) if (e.type !== "resource") e.destroy()
      const radar = surface.create_entity({ name: "radar", position: pos, force: f })!
      const eei = surface.create_entity({ name: "electric-energy-interface", position: { x: pos.x + 4, y: pos.y }, force: f })!
      // A script-created interface makes nothing until told to.
      eei.electric_buffer_size = 1e8
      eei.power_production = 1e6
      surface.create_entity({ name: "small-electric-pole", position: { x: pos.x + 2, y: pos.y - 1 }, force: f })
      return radar
    }
    // Far from the surface's starting area: nothing generated there yet.
    const a = { x: 1600.5, y: 1600.5 }
    const b = { x: 1920.5, y: 1600.5 }
    const ra = setUp(a, force)
    setUp(b, game.forces.player)
    const charted = (f: LuaForce, pos: MapPosition): number => {
      let n = 0
      const cx = math.floor(pos.x / 32)
      const cy = math.floor(pos.y / 32)
      for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) if (f.is_chunk_charted(surface, { x: cx + dx, y: cy + dy })) n++
      return n
    }
    after_ticks(60, () => assert(ra.energy > 0, `radar powered (energy ${ra.energy})`))
    after_ticks(3600, () => {
      const p = charted(game.forces.player, b)
      const q = charted(force, a)
      log(`[d62] nearby square after 60 s: player force ${p}/49 charted, player-less force ${q}/49 (players: ${force.players.length})`)
      assert(p === 49, `the player force's radar charts its nearby square: ${p}/49`)
      // D62 depends on this: if it changes, faction radars chart by themselves and the emulation is not needed.
      assert(q === 0, `a player-less force's radar charted ${q}/49: the engine charts for it now`)
      game.delete_surface(surface)
    })
  })
})

// M7b (D73: crude is piped home from an oil field outside the starting area). How much a long 2.0 pipeline of
// pipe-to-ground pairs delivers, so the planner knows when a pump is needed. An offshore pump pushes water in at one end
// (flow does not depend on the fluid) and a storage tank at the other end, emptied every tick, counts what arrives.
describe("belts", () => {
  test("P74 finding: a belt tile's transport lines count and give up only that tile's items", () => {
    // The crew picks fuel off its own belts (`character/belt-items.ts`): one take must not empty the neighbouring tiles,
    // or the per-entity reservations of the supply registry would undercount.
    const lab = createLab()
    const belts: LuaEntity[] = []
    for (let i = 0; i < 4; i++) belts.push(lab.surface.create_entity({ name: "transport-belt", position: at(lab, i + 0.5, 0.5), direction: defines.direction.east, force: "player" })!)
    for (const b of belts) for (const li of [1, 2]) for (const p of [0.125, 0.375, 0.625, 0.875]) b.get_transport_line(li as defines.transport_line).insert_at(p, { name: "coal", count: 1 })
    after_ticks(120, () => {
      const per = belts.map((b) => b.get_transport_line(1).get_item_count("coal") + b.get_transport_line(2).get_item_count("coal"))
      log(`[p74] per tile after backing up: ${per.join(",")}`)
      assert(per.every((n) => n === 8), `a backed-up yellow belt tile holds 8 per tile, 4 a lane (${per.join(",")})`)
      const removed = belts[1].get_transport_line(1).remove_item({ name: "coal", count: 10 })
      assert(removed === 4, `one lane of one tile gives up its 4 (${removed})`)
      const after = belts.map((b) => b.get_transport_line(1).get_item_count("coal"))
      assert(after[0] === 4 && after[1] === 0 && after[2] === 4 && after[3] === 4, `the other tiles keep theirs (${after.join(",")})`)
    })
  })
})

describe("fluids", () => {
  function pipeline(surface: LuaSurface, y: number, length: number, pumpEvery = 0): { tank: LuaEntity; source: LuaEntity } {
    const tiles = []
    for (let x = -8; x <= length + 6; x++) for (let dy = -2; dy <= 2; dy++) tiles.push({ name: x < -1 ? "water" : "lab-dark-1", position: { x, y: y + dy } })
    surface.set_tiles(tiles)
    // An offshore pump pushes water like pumpjacks push crude (an infinity pipe sets its whole segment instead).
    const source = surface.create_entity({ name: "offshore-pump", position: { x: -1.5, y: y + 0.5 }, direction: defines.direction.west, force: "player" })!
    surface.create_entity({ name: "pipe", position: { x: -0.5, y: y + 0.5 }, force: "player" })
    surface.create_entity({ name: "pipe", position: { x: 0.5, y: y + 0.5 }, force: "player" })
    // Pairs: an entrance facing back toward the source, an exit 10 tiles on facing onward, then the next entrance.
    let x = 1
    let sincePump = 0
    while (x + 10 <= length) {
      if (pumpEvery > 0 && sincePump >= pumpEvery) {
        surface.create_entity({ name: "pump", position: { x: x + 1, y: y + 0.5 }, direction: defines.direction.east, force: "player" })
        const eei = surface.create_entity({ name: "electric-energy-interface", position: { x: x + 0.5, y: y - 2.5 }, force: "player" })!
        eei.electric_buffer_size = 1e7
        eei.power_production = 1e6
        surface.create_entity({ name: "small-electric-pole", position: { x: x + 1.5, y: y - 0.5 }, force: "player" })
        x += 2
        sincePump = 0
      }
      surface.create_entity({ name: "pipe-to-ground", position: { x: x + 0.5, y: y + 0.5 }, direction: defines.direction.west, force: "player" })
      surface.create_entity({ name: "pipe-to-ground", position: { x: x + 10.5, y: y + 0.5 }, direction: defines.direction.east, force: "player" })
      sincePump += 11
      x += 11
    }
    const tank = surface.create_entity({ name: "storage-tank", position: { x: x + 1, y: y + 1 }, force: "player" })!
    return { tank, source }
  }

  function crude(tank: LuaEntity): number {
    return tank.get_fluid_contents()["water"] ?? 0
  }

  test("M7b: a generated pumpjack field on real wells delivers its declared crude at its pipe-out port", () => {
    async(3600 * 2)
    const surface = game.create_surface("m7b-field", { seed: 2, width: 200, height: 200, autoplace_controls: {} } as never)
    surface.request_to_generate_chunks({ x: 0, y: 0 }, 2)
    surface.force_generate_chunk_requests()
    const tiles = []
    for (let x = -40; x < 40; x++) for (let y = -40; y < 40; y++) tiles.push({ name: "lab-dark-1", position: { x, y } })
    surface.set_tiles(tiles)
    // Wells at 100% (the prototype's normal amount): 10 crude/s each.
    const normal = prototypes.entity["crude-oil"].normal_resource_amount
    const wells = [
      { x: -10, y: -10 },
      { x: -4, y: -9 },
      { x: -8, y: -3 },
    ]
    for (const w of wells) surface.create_entity({ name: "crude-oil", position: { x: w.x + 0.5, y: w.y + 0.5 }, amount: normal })
    const def = generatedModule("pumpjack-field", { wells: encodeWells(wells.map((w) => ({ ...w, perSecond: 10 }))) })
    const ox = -10 - 3
    const oy = -10 - 3
    const placed = stampModule(surface, "player", def, { x: ox, y: oy })
    let missing = 0
    for (let i = 0; i < def.entities.length; i++) if (placed[i] === undefined) missing++
    assert(missing === 0, `${missing} entities could not be placed`)
    const port = def.ports.find((p) => p.kind === "pipe-out")!
    // A pump on the port's outside tiles starts a separate segment; the pipe after it is drained and counted every tick.
    const px = ox + math.floor(port.pos.x)
    const py = oy + math.floor(port.pos.y)
    surface.create_entity({ name: "pump", position: { x: px + 2, y: py + 0.5 }, direction: defines.direction.east, force: "player" })
    const tank = surface.create_entity({ name: "pipe", position: { x: px + 3.5, y: py + 0.5 }, force: "player" })!
    surface.create_entity({ name: "small-electric-pole", position: { x: px + 1.5, y: py - 0.5 }, force: "player" })
    const eei2 = surface.create_entity({ name: "electric-energy-interface", position: { x: px + 1, y: py - 2 }, force: "player" })!
    eei2.electric_buffer_size = 1e7
    eei2.power_production = 1e6
    const powerPort = def.ports.find((p) => p.kind === "power")!
    const eei = surface.create_entity({ name: "electric-energy-interface", position: { x: ox + powerPort.pos.x, y: oy - 3 }, force: "player" })!
    eei.electric_buffer_size = 1e8
    eei.power_production = 1e7
    surface.create_entity({ name: "small-electric-pole", position: { x: ox + powerPort.pos.x, y: oy - 1.5 }, force: "player" })
    const start = game.tick
    let got = 0
    on_tick(() => {
      const t = game.tick - start
      if (t > 600) got += tank.get_fluid_contents()["crude-oil"] ?? 0
      tank.clear_fluid_inside()
      if (t < 1800) return true
      const rate = got / 20
      const declared = rateOf(def.rates.outputs, "crude-oil")
      log(`[m7b] pumpjack field: ${string.format("%.2f", rate)} crude/s measured, ${declared} declared`)
      assert(rate >= 0.9 * declared, `pumpjack field delivers ${rate}/s of ${declared}/s`)
      game.delete_surface(surface)
      done()
      return false
    })
  })

  test("B352 finding: a pumpjack whose pipes are full reads as working (a working share overstates its crude)", () => {
    async(3600 * 4)
    const surface = game.create_surface("b352-field", { seed: 2, width: 200, height: 200, autoplace_controls: {} } as never)
    surface.request_to_generate_chunks({ x: 0, y: 0 }, 2)
    surface.force_generate_chunk_requests()
    const tiles = []
    for (let x = -40; x < 40; x++) for (let y = -40; y < 40; y++) tiles.push({ name: "lab-dark-1", position: { x, y } })
    surface.set_tiles(tiles)
    const normal = prototypes.entity["crude-oil"].normal_resource_amount
    const wells = [
      { x: -10, y: -10 },
      { x: -4, y: -9 },
      { x: -8, y: -3 },
    ]
    const res: LuaEntity[] = []
    for (const w of wells) res.push(surface.create_entity({ name: "crude-oil", position: { x: w.x + 0.5, y: w.y + 0.5 }, amount: normal })!)
    const def = generatedModule("pumpjack-field", { wells: encodeWells(wells.map((w) => ({ ...w, perSecond: 10 }))) })
    const ox = -13
    const oy = -13
    const placed = stampModule(surface, "player", def, { x: ox, y: oy })
    const jacks: LuaEntity[] = []
    for (const e of placed) if (e !== undefined && e.valid && e.type === "mining-drill") jacks.push(e)
    const port = def.ports.find((p) => p.kind === "pipe-out")!
    const px = ox + math.floor(port.pos.x)
    const py = oy + math.floor(port.pos.y)
    const tank = surface.create_entity({ name: "pipe", position: { x: px + 1.5, y: py + 0.5 }, force: "player" })!
    const powerPort = def.ports.find((p) => p.kind === "power")!
    const eei = surface.create_entity({ name: "electric-energy-interface", position: { x: ox + powerPort.pos.x, y: oy - 3 }, force: "player" })!
    eei.electric_buffer_size = 1e8
    eei.power_production = 1e7
    surface.create_entity({ name: "small-electric-pole", position: { x: ox + powerPort.pos.x, y: oy - 1.5 }, force: "player" })
    // Phases with different drains at the end pipe; per phase, each pumpjack's statuses and how full its fluidbox is.
    const drains = [0, 8, 20, 40]
    const PHASE = 1800
    const WARM = 600
    const names: Record<number, string> = {}
    for (const [k, v] of pairs(defines.entity_status)) names[v as unknown as number] = k as string
    const start = game.tick
    let got = 0
    let samples = 0
    let working = 0
    const fills = [0.5, 0.8, 0.9, 0.95, 0.99]
    const over: number[] = fills.map(() => 0)
    const lines: string[] = []
    let drained8 = 0
    let working8 = 0
    on_tick(() => {
      const t = game.tick - start
      const phase = math.floor(t / PHASE)
      const inPhase = t % PHASE
      const drain = drains[phase]
      if (drain === undefined) {
        log(`[b352] ${lines.join(" | ")}`)
        // The fact measure.ts works around (fluid-draw.ts): status says working while only part of the crude leaves.
        assert(drained8 > 7.5 && drained8 < 8.5 && working8 > 0.95, `pumpjacks at drain 8/s of 30/s: ${drained8}/s, working ${working8}`)
        game.delete_surface(surface)
        done()
        return false
      }
      const took = tank.remove_fluid({ name: "crude-oil", amount: drain / 60 })
      if (inPhase >= WARM) {
        got += took
        for (const j of jacks) {
          if (names[j.status as unknown as number] === "working") working++
          const cap = j.fluidbox.get_capacity(1)
          const fill = (j.get_fluid_contents()["crude-oil"] ?? 0) / cap
          for (let k = 0; k < fills.length; k++) if (fill >= fills[k]) over[k]++
          samples++
        }
      }
      if (inPhase === PHASE - 1) {
        const secs = (PHASE - WARM) / 60
        const parts: string[] = []
        for (let k = 0; k < fills.length; k++) parts.push(`fill>=${fills[k]} ${string.format("%.2f", over[k] / samples)}`)
        if (drain === 8) {
          drained8 = got / secs
          working8 = working / samples
        }
        lines.push(`drain ${drain}: got ${string.format("%.1f", got / secs)}/s, working ${string.format("%.2f", working / samples)}, ${parts.join(" ")}`)
        got = 0
        samples = 0
        working = 0
        for (let k = 0; k < fills.length; k++) over[k] = 0
      }
      return true
    })
  })

  test("review2 plumbing: a bent segment has an axis extent and live pipe faces are directional", () => {
    const lab = createLab(32)
    const surface = lab.surface
    const pipe = surface.create_entity({ name: "pipe", position: at(lab, 0.5, 0.5), force: "player" })!
    for (let x = 1; x < 8; x++) surface.create_entity({ name: "pipe", position: at(lab, x + 0.5, 0.5), force: "player" })
    for (let y = 1; y < 5; y++) surface.create_entity({ name: "pipe", position: at(lab, 7.5, y + 0.5), force: "player" })
    const box = pipe.fluidbox.get_fluid_segment_extent_bounding_box(1)!
    // The engine exposes collision-box coordinates. Round up to occupied columns and rows for these tile-sized pipes.
    assert(math.ceil(box.right_bottom.x - box.left_top.x) === 8 && math.ceil(box.right_bottom.y - box.left_top.y) === 5,
      `12 pipes span ${box.right_bottom.x - box.left_top.x} by ${box.right_bottom.y - box.left_top.y} tiles`)
    const view = growthClaimView("review2", surface, { block: () => FREE, ore: () => undefined })
    const { x, y } = lab.origin
    assert(view.untrackedFluidAt?.(x, y, 0), "plain pipe has an exposed north face")
    surface.create_entity({ name: "pipe-to-ground", position: at(lab, 10.5, 0.5), direction: defines.direction.north, force: "player" })
    assert(view.untrackedFluidAt?.(x + 10, y, 0), "underground endpoint has an open north face")
    assert(!view.untrackedFluidAt?.(x + 10, y, 2), "the buried south face cannot connect")
    surface.create_entity({ name: "pump", position: at(lab, 14, 0.5), direction: defines.direction.east, force: "player" })
    assert(view.untrackedFluidAt?.(x + 13, y, 3), "pump inlet opens west")
    assert(view.untrackedFluidAt?.(x + 14, y, 1), "pump outlet opens east")
    assert(!view.untrackedFluidAt?.(x + 14, y, 0), "pump side is closed")
  })

  test("B488: water runs on through a boiler, whose tiles count to the segment's extent", () => {
    const lab = createLab(32)
    const surface = lab.surface
    // Three pipes, a boiler, a pipe, a boiler, a pipe: the row a steam block builds, 11 tiles.
    const first = surface.create_entity({ name: "pipe", position: at(lab, 0.5, 11.5), force: "player" })!
    for (const x of [1, 2, 6, 10]) surface.create_entity({ name: "pipe", position: at(lab, x + 0.5, 11.5), force: "player" })
    for (const x of [3, 7]) surface.create_entity({ name: "boiler", position: at(lab, x + 1.5, 11), direction: defines.direction.north, force: "player" })
    const box = first.fluidbox.get_fluid_segment_extent_bounding_box(1)!
    assert(math.ceil(box.right_bottom.x - box.left_top.x) === 11, `the segment spans ${box.right_bottom.x - box.left_top.x} columns`)
  })

  test("M7b finding: fluid flow through a long pipe-to-ground pipeline (pumps, tank at the end)", () => {
    async(3600 * 2)
    const surface = game.create_surface("m7b-pipes", { seed: 1, width: 4000, height: 400, autoplace_controls: {} } as never)
    surface.request_to_generate_chunks({ x: 0, y: 0 }, 1)
    surface.force_generate_chunk_requests()
    const lengths = [22, 110, 308, 330, 1100, 2200]
    const runs: { length: number; pump: boolean; tank: LuaEntity }[] = []
    let row = 0
    for (const length of lengths) {
      for (const pump of [false, true]) {
        if (pump && length < 300) continue
        for (let cx = 0; cx * 32 < length + 40; cx++) surface.request_to_generate_chunks({ x: cx * 32, y: row * 8 }, 0)
        surface.force_generate_chunk_requests()
        runs.push({ length, pump, tank: pipeline(surface, row * 8, length, pump ? 220 : 0).tank })
        row++
      }
    }
    const start = game.tick
    // The tank is emptied every tick and what arrived is counted (a full tank would read as no flow).
    const got: number[] = runs.map(() => 0)
    on_tick(() => {
      const t = game.tick - start
      for (let i = 0; i < runs.length; i++) {
        if (t > 600) got[i] += crude(runs[i].tank)
        runs[i].tank.clear_fluid_inside()
      }
      if (t < 900) return true
      const lines: string[] = []
      const rates: number[] = []
      for (let i = 0; i < runs.length; i++) {
        const r = runs[i]
        rates.push(got[i] / 5)
        lines.push(`${r.length} tiles${r.pump ? " (pump every 220)" : ""}: ${string.format("%.1f", got[i] / 5)}/s`)
      }
      log(`[m7b] fluid through pipe-to-ground pipelines (offshore pump source): ${lines.join("; ")}`)
      // 2.0 fluid segments longer than the pipeline extent (utility constant `default_pipeline_extent`, 320) carry
      // nothing; a pump starts a new segment. So a long crude line needs a pump at least every extent. The blue chain
      // needs about 42 crude/s (3 refineries on basic oil processing).
      const extent = (prototypes.utility_constants as unknown as { default_pipeline_extent?: number }).default_pipeline_extent
      log(`[m7b] default_pipeline_extent ${extent}`)
      for (let i = 0; i < runs.length; i++) {
        const r = runs[i]
        if (r.pump || r.length <= (extent ?? 320)) assert(rates[i] > 42, `a pipeline within the extent (or pumped) carries the blue chain's crude (${lines[i]})`)
        else assert(rates[i] === 0, `a segment longer than the extent carries nothing (${lines[i]}): the engine changed`)
      }
      game.delete_surface(surface)
      done()
      return false
    })
  })
})

describe("B362 pump segments", () => {
  // B362 (d99r44 seed 44444): a line joining a pipe stretch already at the pipeline extent adds to it and the plan fails
  // "goal segment full". A pump at the end of the joining line would separate it, if the pump itself is not part of the
  // stretch it pushes into. Which fluid segment a pump's own box belongs to decides that.
  test("B362 finding: a pump's own fluid box is not in the segment of the pipe it pushes into", () => {
    const lab = createLab(16)
    const s = lab.surface
    const f = "player"
    // West to east: pipe, pump (2 tiles, facing east: takes from the west, pushes east), pipe.
    const inPipe = s.create_entity({ name: "pipe", position: at(lab, 0.5, 0.5), force: f })!
    const pump = s.create_entity({ name: "pump", position: at(lab, 2, 0.5), direction: defines.direction.east, force: f })!
    const outPipe = s.create_entity({ name: "pipe", position: at(lab, 3.5, 0.5), force: f })!
    const seg = (e: LuaEntity): number | undefined => e.fluidbox.get_fluid_segment_id(1)
    const ids = `in ${seg(inPipe)}, pump ${seg(pump)}, out ${seg(outPipe)}`
    log(`[b362] fluid segments: ${ids}`)
    assert(seg(inPipe) !== seg(outPipe), `a pump separates the segments (${ids})`)
    assert(seg(pump) !== seg(outPipe), `the pump's box is not in the output pipe's segment (${ids})`)
  })
})

describe("ghosts", () => {
  // B173 (m7-benchLayers15 g216): unlike a pole (B41/B66), a belt ghost is refused on its live twin, and on a belt facing
  // another way. A route piece that already stands as planned must be reused, not ghosted (`stampParts`).
  test("B173 finding: a belt ghost is refused on a live belt, its twin included; a pole ghost is accepted", () => {
    const lab = createLab(16)
    const s = lab.surface
    const ghostOn = (x: number, live: string, liveDir: defines.direction, ghostDir: defines.direction): boolean => {
      const pos = at(lab, x + 0.5, 0.5)
      s.create_entity({ name: live, position: pos, direction: liveDir, force: "player" })
      return s.create_entity({ name: "entity-ghost", inner_name: live, position: pos, direction: ghostDir, force: "player" }) !== undefined
    }
    assert(!ghostOn(0, "transport-belt", defines.direction.west, defines.direction.west), "a belt ghost on its live twin is refused")
    assert(!ghostOn(2, "transport-belt", defines.direction.north, defines.direction.west), "a belt ghost on a belt facing another way is refused")
    assert(ghostOn(4, "small-electric-pole", defines.direction.north, defines.direction.north), "a pole ghost on its live pole is accepted")
  })
})

describe("pole wires", () => {
  // B206 finding: revived poles skip redundant copper wires, so counting the poles within wire reach overstates a pole's
  // wires (planner/power.ts `wireDegree`), and a later pole still connects to a module whose poles "look" full.
  test("B206 finding: a medium-pole module's poles take fewer wires than poles in reach; a new pole still connects", () => {
    const lab = createLab(48)
    const def = generatedModule("assembler-row", { recipe: "iron-gear-wheel", count: 8, pole: "medium-electric-pole" })
    const origin = at(lab, -20, -10)
    const poles: LuaEntity[] = []
    for (const e of def.entities) {
      if (e.name !== "medium-electric-pole") continue
      const g = lab.surface.create_entity({ name: "entity-ghost", inner_name: e.name, position: { x: origin.x + e.x, y: origin.y + e.y }, force: "player" })!
      const [, built] = g.revive()
      poles.push(built!)
    }
    const counts: string[] = []
    let max = 0
    let geo = 0
    for (const p of poles) {
      const n = p.get_wire_connector(defines.wire_connector_id.pole_copper, true)!.connection_count
      counts.push(tostring(n))
      max = math.max(max, n)
      let near = 0
      for (const q of poles) if (q !== p && (q.position.x - p.position.x) ** 2 + (q.position.y - p.position.y) ** 2 <= 81) near++
      geo = math.max(geo, near)
    }
    log(`[pole-probe] ${poles.length} poles, copper wires ${counts.join(",")}, max ${max}, most poles within reach ${geo}`)
    // A new pole 8 tiles left of the first pole.
    const first = poles[0]
    const extra = lab.surface.create_entity({ name: "entity-ghost", inner_name: "medium-electric-pole", position: { x: first.position.x - 8, y: first.position.y }, force: "player" })!
    const [, x] = extra.revive()
    const xn = x!.get_wire_connector(defines.wire_connector_id.pole_copper, true)!.connection_count
    log(`[pole-probe] new pole wires ${xn}, same network ${tostring(x!.electric_network_id === first.electric_network_id)}`)
    assert(geo >= 5, `some pole has 5 others within reach (${geo})`)
    assert(max < geo, `fewer wires than poles in reach (${max} < ${geo})`)
    assert(xn >= 1 && x!.electric_network_id === first.electric_network_id, "the new pole joins the module's network")
  })
})

describe("pathfinder pockets", () => {
  // m7-fresh4 seed 11: the crew's walk to the standing spot 447.0,55.0 found no path 23 times. The spot is in the
  // one-tile corridor between two steam-engine columns, where a small pole stands every 5 tiles: a character fits
  // beside a pole (0.6 tiles), and `can_place_entity` says every spot here is free. The pathfinder reaches the corridor
  // up to the first pole and nothing past it, and `spotInPocket` (jobs/pockets.ts) must agree on each spot.
  // The test asks one path at a time, as a crew member's walk does: two requests of one character on the same tick,
  // one of them unreachable, both failed (another character's request that tick was found).
  test("B176 finding: the pathfinder does not pass beside a pole in a steam block's corridor; spotInPocket agrees", () => {
    const lab = createLab()
    // Local x 0 = world 447 (the failing spot), y 0 = world 54.
    for (const y of [0.5, 5.5]) {
      for (const x of [-2.5, 1.5]) lab.surface.create_entity({ name: "steam-engine", position: at(lab, x, y), direction: defines.direction.north, force: "player" })
      lab.surface.create_entity({ name: "small-electric-pole", position: at(lab, -0.5, y), force: "player" })
    }
    const character = spawnEngineer(lab, -0.5, -12)
    const goals: [string, number, number, boolean][] = [
      ["open ground", 6, -6, true],
      ["corridor mouth", -0.5, -4, true],
      ["corridor before the first pole", -0.5, -2.5, true],
      ["the spot beside the pole", 0, 1, false],
      ["corridor between the poles", -0.5, 3, false],
      ["tile centre beside the pole", 0, 3, false],
    ]
    // Spots close to a machine on open ground (an assembler east of the block) are reached: no pocket.
    lab.surface.create_entity({ name: "assembling-machine-1", position: at(lab, 9.5, -6.5), force: "player" })
    goals.push(["0.3 from an assembler", 8, -6.5, true], ["0.25 above an engine, on open ground", 1.5, -2.1, true])
    for (const [name, x, y] of goals) assert(lab.surface.can_place_entity({ name: "character", position: at(lab, x, y) }), `${name}: a character fits`)
    let i = 0
    let id: number | undefined
    async(6000)
    on_tick(() => {
      if (id !== undefined) {
        const req = getPathRequest(id)!
        if (req.status === "pending") return
        const [name, x, y, reach] = goals[i]
        forgetPathRequest(id)
        id = undefined
        i++
        assert((req.status === "found") === reach, `${name}: path ${req.status}, expected ${reach ? "found" : "failed"}`)
        assert(spotInPocket(lab.surface, at(lab, x, y)) === !reach, `${name}: spotInPocket says ${!reach ? "open" : "pocket"}`)
      }
      if (i < goals.length) {
        const [, x, y] = goals[i]
        id = requestCharacterPath(character, at(lab, x, y), 0.3)
        return
      }
      done()
    })
  })
})

// M7d items 8 and 10 (D82 b, D83): what a player-less character can do with armour equipment, cliff explosives and
// landfill. Each test logs which route works ("[m7d-*]" lines) so the implementation is built on the engine's facts.
describe("M7d armour, cliffs and landfill", () => {
  test("D82 b finding: a player-less character's armour grid charges from personal solar panels, and an exoskeleton makes it walk faster", () => {
    const lab = createLab(48)
    const s = lab.surface
    s.daytime = 0
    s.freeze_daytime = true
    const f = game.forces["m7d-armor"] ?? game.create_force("m7d-armor")
    const mk = (dy: number, exo: boolean): LuaEntity => {
      const ch = s.create_entity({ name: "character", position: at(lab, -40, dy), force: f })!
      const armor = ch.get_inventory(defines.inventory.character_armor)!
      armor.insert({ name: "modular-armor" })
      const grid = armor[0].grid!
      // Modular armour is 5×5: one exoskeleton (2×4), a battery (1×2) and solar panels (1×1) in what is left.
      if (exo) grid.put({ name: "exoskeleton-equipment" })
      grid.put({ name: "battery-equipment" })
      for (let i = 0; i < 9; i++) grid.put({ name: "solar-panel-equipment" })
      return ch
    }
    const fast = mk(-10, true)
    const plain = mk(10, false)
    const x0 = fast.position.x
    let t = 0
    let charged = -1
    on_tick(() => {
      t++
      const grid = fast.get_inventory(defines.inventory.character_armor)![0].grid!
      if (charged < 0 && grid.available_in_batteries > 0) charged = t
      // Walk only once the battery has some charge (or after 30 s, to measure the uncharged speed).
      if (charged >= 0 || t > 1800) {
        fast.walking_state = { walking: true, direction: defines.direction.east }
        plain.walking_state = { walking: true, direction: defines.direction.east }
      }
      if (t < 1800 + 300 && (charged < 0 || t < charged + 300)) return
      const df = fast.position.x - x0
      const dp = plain.position.x - x0
      log(`[m7d-armor] battery charged after ${charged} ticks (${grid.available_in_batteries} J, ${grid.get_generator_energy()} J/tick from panels); 300 ticks walking: exoskeleton ${string.format("%.1f", df)} tiles, plain ${string.format("%.1f", dp)} tiles`)
      assert(charged >= 0, "the grid charges from personal solar panels without a player")
      assert(df > dp * 1.2, `the exoskeleton walks faster (${df} vs ${dp} tiles)`)
      done()
      return false
    })
    async(3600)
  })

  test("D82 a finding: a player-less character can fast-replace an entity in place, getting the old one back", () => {
    const lab = createLab(32)
    const s = lab.surface
    const f = game.forces["m7d-upgrade"] ?? game.create_force("m7d-upgrade")
    const ch = s.create_entity({ name: "character", position: at(lab, 0, 4), force: f })!
    const main = ch.get_main_inventory()!
    main.insert({ name: "steel-furnace", count: 1 })
    main.insert({ name: "assembling-machine-2", count: 1 })
    main.insert({ name: "fast-inserter", count: 1 })
    const furnace = s.create_entity({ name: "stone-furnace", position: at(lab, -4, 0), force: f })!
    furnace.insert({ name: "iron-ore", count: 10 })
    furnace.insert({ name: "coal", count: 5 })
    const am = s.create_entity({ name: "assembling-machine-1", position: at(lab, 2, 0), force: f, recipe: "iron-gear-wheel" } as never)!
    am.insert({ name: "iron-plate", count: 20 })
    const ins = s.create_entity({ name: "inserter", position: at(lab, 5, 0), force: f, direction: defines.direction.east })!
    // The upgrade planner's chain, from prototypes: what each entity upgrades to.
    const nexts = ["stone-furnace", "assembling-machine-1", "inserter", "transport-belt", "burner-mining-drill", "small-electric-pole"].map((n) => `${n}→${prototypes.entity[n].next_upgrade?.name ?? "-"}`)
    const results: string[] = []
    for (const [old, name] of [[furnace, "steel-furnace"], [am, "assembling-machine-2"], [ins, "fast-inserter"]] as [LuaEntity, string][]) {
      const pos = old.position
      const dir = old.direction
      const made = s.create_entity({ name, position: pos, direction: dir, force: f, fast_replace: true, character: ch, raise_built: true } as never)
      results.push(`${name}: ${made !== undefined && made.valid ? `made at ${made.position.x - lab.origin.x},${made.position.y - lab.origin.y}` : "failed"}; old ${old.valid ? "kept" : "gone"}`)
      if (made !== undefined && name === "assembling-machine-2") results.push(`recipe ${made.get_recipe()[0]?.name ?? "none"}, plates ${made.get_item_count("iron-plate")}`)
      if (made !== undefined && name === "steel-furnace") results.push(`ore ${made.get_item_count("iron-ore")}, coal ${made.get_item_count("coal")}`)
    }
    log(`[m7d-upgrade] next_upgrade: ${nexts.join(", ")}; ${results.join("; ")}; pocket: stone-furnace ${main.get_item_count("stone-furnace")}, am1 ${main.get_item_count("assembling-machine-1")}, inserter ${main.get_item_count("inserter")}, steel-furnace ${main.get_item_count("steel-furnace")}`)
    assert(prototypes.entity["stone-furnace"].next_upgrade?.name === "steel-furnace", "stone furnaces upgrade to steel furnaces")
    for (const r of results) assert(string.find(r, "failed", 1, true)[0] === undefined, r)
  })

  test("B415 finding: a player-less character fast-replaces one belt of a line with a splitter, and the line goes on", () => {
    const lab = createLab(32)
    const s = lab.surface
    const f = game.forces["m7d-upgrade"] ?? game.create_force("m7d-upgrade")
    const north = defines.direction.north
    const ch = s.create_entity({ name: "character", position: at(lab, 4, 0), force: f })!
    const x = math.floor(at(lab, 0, 0).x)
    const y = math.floor(at(lab, 0, 0).y)
    const line: LuaEntity[] = []
    for (let i = 2; i >= -2; i--) line.push(s.create_entity({ name: "transport-belt", position: { x: x + 0.5, y: y + i + 0.5 }, direction: north, force: f })!)
    for (const side of [1, 0]) {
      const old = line[side === 1 ? 2 : 3]
      const row = old.position.y
      // The splitter's other half goes on the free tile east (1), then west (0) of the line.
      const made = s.create_entity({ name: "splitter", position: { x: x + side, y: row }, direction: north, force: f, fast_replace: true, character: ch, raise_built: true } as never)
      assert(made !== undefined && made.valid && !old.valid, `the splitter took the belt's place (side ${side}: ${made !== undefined ? "made" : "failed"}, old ${old.valid ? "kept" : "gone"})`)
      assert(made!.position.x === x + side && made!.belt_neighbours.inputs.length === 1 && made!.belt_neighbours.outputs.length === 1, `the line runs through it (${made!.position.x - x}, ${made!.belt_neighbours.inputs.length} in, ${made!.belt_neighbours.outputs.length} out)`)
    }
    assert(ch.get_main_inventory()!.get_item_count("transport-belt") === 2, "the old belts come back to the pocket")
  })

  test("B519 finding: a player-less character fast-replaces a splitter on a line with one belt, and the line goes on", () => {
    const lab = createLab(32)
    const s = lab.surface
    const f = game.forces["m7d-upgrade"] ?? game.create_force("m7d-upgrade")
    const x = math.floor(at(lab, 0, 0).x)
    const y = math.floor(at(lab, 0, 0).y)
    const ch = s.create_entity({ name: "character", position: at(lab, 6, 6), force: f })!
    let back = 0
    const seen: string[] = []
    // Every facing, and the splitter's other half on either side of the line.
    const dirs: [defines.direction, number, number][] = [[defines.direction.north, 0, -1], [defines.direction.east, 1, 0], [defines.direction.south, 0, 1], [defines.direction.west, -1, 0]]
    for (const [dir, dx, dy] of dirs) {
      for (const side of [1, -1]) {
        for (const e of s.find_entities_filtered({ force: f, type: ["transport-belt", "splitter"] })) e.destroy()
        for (const i of [-2, -1, 1, 2]) s.create_entity({ name: "transport-belt", position: { x: x + i * dx + 0.5, y: y + i * dy + 0.5 }, direction: dir, force: f })
        const c = { x: x + 0.5 + (dx === 0 ? side * 0.5 : 0), y: y + 0.5 + (dy === 0 ? side * 0.5 : 0) }
        const old = s.create_entity({ name: "splitter", position: c, direction: dir, force: f })!
        const made = s.create_entity({ name: "transport-belt", position: { x: x + 0.5, y: y + 0.5 }, direction: dir, force: f, fast_replace: true, character: ch, raise_built: true } as never)
        const belts = made !== undefined && made.valid ? `${made.belt_neighbours.inputs.length}/${made.belt_neighbours.outputs.length}` : "failed"
        seen.push(`${dir}/${side}: ${belts}, old ${old.valid ? "kept" : "gone"}, at line ${made !== undefined && made.valid && made.position.x === x + 0.5 && made.position.y === y + 0.5 ? "yes" : "no"}`)
        back++
      }
    }
    const got = ch.get_main_inventory()!.get_item_count("splitter")
    log(`[b519] ${seen.join("; ")}; splitters back ${got}/${back}`)
    for (const r of seen) assert(string.find(r, "1/1, old gone, at line yes", 1, true)[0] !== undefined, r)
    assert(got === back, `the splitters come back to the pocket (${got}/${back})`)
  })

  test("B408: the terrain scan's cliff tiles hold every tile a build finds the cliff on, for every cliff shape", () => {
    const lab = createLab(32)
    const s = lab.surface
    const shapes: string[] = []
    const ends = ["west", "east", "north", "south", "none"]
    for (const a of ends) for (const b of ends) if (a !== b) shapes.push(`${a}-to-${b}`)
    const bad: string[] = []
    let made = 0
    for (const o of shapes) {
      const c = s.create_entity({ name: "cliff", position: at(lab, 0, 0), cliff_orientation: o } as never)
      if (c === undefined) continue
      made++
      const box = c.bounding_box
      const scan: Record<string, boolean> = {}
      for (const p of boxTiles(box.left_top, box.right_bottom, box.orientation)) scan[`${p.x},${p.y}`] = true
      for (let dx = -6; dx <= 6; dx++) for (let dy = -6; dy <= 6; dy++) {
        const x = math.floor(c.position.x) + dx
        const y = math.floor(c.position.y) + dy
        const found = s.find_entities_filtered({ area: { left_top: { x: x + 0.05, y: y + 0.05 }, right_bottom: { x: x + 0.95, y: y + 0.95 } }, type: "cliff" }).length > 0
        const free = s.can_place_entity({ name: "transport-belt", position: { x: x + 0.5, y: y + 0.5 }, force: "player" })
        const inScan = scan[`${x},${y}`] === true
        if (found !== inScan || free === inScan) bad.push(`${o} ${dx},${dy}: scan ${inScan} find ${found} belt fits ${free} turn ${box.orientation ?? 0}`)
      }
      c.destroy()
    }
    log(`[b408-cliff] ${made} shapes, ${bad.length} tiles differ: ${bad.join("; ")}`)
    assert(made >= 12 && bad.length === 0, `${made} shapes, ${bad.length} tiles differ: ${bad.slice(0, 12).join("; ")}`)
  })

  test("D83 finding: how a player-less character can destroy a cliff with cliff explosives", () => {
    const lab = createLab(48)
    const s = lab.surface
    const f = game.forces["m7d-cliff"] ?? game.create_force("m7d-cliff")
    const results: string[] = []
    const cliffAt = (dx: number): LuaEntity => s.create_entity({ name: "cliff", position: at(lab, dx, 0), cliff_orientation: "west-to-east" } as never)!
    // (a) The player route: the character throws from its cursor.
    const a = cliffAt(-24)
    const ch = s.create_entity({ name: "character", position: at(lab, -24, 6), force: f })!
    ch.cursor_stack!.set_stack({ name: "cliff-explosives", count: 1 })
    const [okA, errA] = pcall(() => (ch as unknown as { use_from_cursor(p: MapPosition): void }).use_from_cursor(a.position))
    results.push(`use_from_cursor: ${okA ? "called" : `error ${errA}`}`)
    // (b) The scripted equivalent: the capsule's projectile created at the character, aimed at the cliff.
    const b = cliffAt(24)
    const ch2 = s.create_entity({ name: "character", position: at(lab, 24, 6), force: f })!
    const proj = s.create_entity({ name: "cliff-explosives", position: ch2.position, target: b.position, source: ch2, force: f, speed: 0.3 } as never)
    results.push(`projectile: ${proj !== undefined ? "created" : "not created"}`)
    let t = 0
    on_tick(() => {
      t++
      if (t < 240) return
      log(`[m7d-cliff] ${results.join("; ")}; cliff (a) ${a.valid ? "standing" : "gone"}, cliff (b) ${b.valid ? "standing" : "gone"}; cursor left ${ch.cursor_stack!.valid_for_read ? ch.cursor_stack!.count : 0}`)
      assert(!a.valid || !b.valid, `some route destroys a cliff: ${results.join("; ")}`)
      done()
      return false
    })
    async(600)
  })

  test("D83 finding: how a player-less character can fill water with landfill", () => {
    const lab = createLab(32)
    const s = lab.surface
    const f = game.forces["m7d-land"] ?? game.create_force("m7d-land")
    const tiles = []
    for (let x = -3; x <= 3; x++) for (let y = -3; y <= 3; y++) tiles.push({ name: "water", position: at(lab, x, y) })
    s.set_tiles(tiles)
    const ch = s.create_entity({ name: "character", position: at(lab, 0, 8), force: f })!
    ch.cursor_stack!.set_stack({ name: "landfill", count: 10 })
    const results: string[] = []
    const target = at(lab, 0, 0)
    const ctl = ch as unknown as { build_from_cursor(p: { position: MapPosition; terrain_building_size?: number }): void }
    const [okB, errB] = pcall(() => ctl.build_from_cursor({ position: target, terrain_building_size: 1 }))
    results.push(`build_from_cursor: ${okB ? "called" : `error ${errB}`}`)
    const viaCursor = s.get_tile(target.x, target.y).name
    // The scripted equivalent: set the tile, paid from the inventory (the game's `landfill` tile).
    const spot = at(lab, 2, 2)
    s.set_tiles([0, 1].flatMap((dx) => [0, 1].map((dy) => ({ name: "landfill", position: { x: spot.x + dx, y: spot.y + dy } }))))
    const viaScript = s.get_tile(spot.x, spot.y).name
    const placeable = s.can_place_entity({ name: "stone-furnace", position: { x: spot.x + 1, y: spot.y + 1 }, force: f })
    // The cursor routes are player-only (LuaPlayer): `build_from_cursor` / `use_from_cursor` do not exist on a character.
    log(`[m7d-land] ${results.join("; ")}; tile after cursor build ${viaCursor}, landfill left ${ch.cursor_stack!.valid_for_read ? ch.cursor_stack!.count : 0}; set_tiles gives ${viaScript}`)
    assert(viaScript === "landfill", "set_tiles fills water with landfill")
    assert(placeable, "a building fits on the landfilled tiles")
  })

  // mf23 seed 98765: 31 research units a minute with a red, a green and a blue pack each, while the force's consumption
  // statistics showed 31 red, 29 blue and 23 green. The lab rows hand packs from one lab to the next with an inserter.
  test("B444 finding: the consumption statistics miss science packs that labs hand on", () => {
    const run = (dy: number, chained: boolean) => {
      const lab = createLab(24)
      const s = lab.surface
      const f = game.forces[`b444-${chained}`] ?? game.create_force(`b444-${chained}`)
      const tech = f.technologies["rival-engineers-throughput-test-blue"]
      for (const [pre] of pairs(tech.prerequisites)) f.technologies[pre as string].researched = true
      const eei = s.create_entity({ name: "electric-energy-interface", position: at(lab, 0, dy + 6), force: f })!
      eei.power_production = 1e6
      eei.electric_buffer_size = 1e8
      eei.energy = 1e8
      s.create_entity({ name: "substation", position: at(lab, 0, dy + 3), force: f })
      const a = s.create_entity({ name: "lab", position: at(lab, -2.5, dy - 0.5), force: f })!
      const b = s.create_entity({ name: "lab", position: at(lab, 1.5, dy - 0.5), force: f })!
      if (chained) s.create_entity({ name: "inserter", position: at(lab, -0.5, dy - 0.5), direction: defines.direction.west, force: f })
      return { s, f, a, b, tech, chained, level: tech.level, fed: 0, base: packsResearched(f) }
    }
    const packs = ["automation-science-pack", "logistic-science-pack", "chemical-science-pack"]
    const cases = [run(0, false), run(0, true)]
    const left = (l: LuaEntity, p: string): number => {
      const inv = l.get_inventory(defines.inventory.lab_input)!
      let n = 0
      for (let i = 0; i < inv.length; i++) {
        const st = inv[i]
        if (st !== undefined && st.valid_for_read && st.name === p) n += st.count - 1 + st.durability! / st.prototype.get_durability(st.quality)!
      }
      return n
    }
    let t = 0
    on_tick(() => {
      t++
      for (const c of cases) {
        if (c.f.current_research === undefined) c.f.add_research(c.tech)
        // One of each pack every 2 s, staggered, as a belt brings them; the unchained labs take turns.
        for (let i = 0; i < 3; i++) if (t % 120 === i * 37 && t < 60 * 60 * 8) {
          const to = c.chained || t % 240 < 120 ? c.a : c.b
          to.insert({ name: packs[i], count: 1 })
          if (i === 0) c.fed++
        }
      }
      if (t < 60 * 60 * 9) return
      const seen: number[] = []
      for (const c of cases) {
        const units = (c.tech.level - c.level) * 30 + c.f.research_progress * 30
        const stats = c.f.get_item_production_statistics(c.s)
        const used = packs.map((p) => stats.get_output_count(p))
        const rest = packs.map((p) => left(c.a, p) + left(c.b, p))
        log(`[b444] chained=${c.chained} fed ${c.fed} units ${string.format("%.2f", units)} counted ${used.join("/")} left ${rest.map((x) => string.format("%.2f", x)).join("/")}`)
        const now = packsResearched(c.f)
        const counted = (p: string): number => ((now[p] as number | undefined) ?? 0) - ((c.base[p] as number | undefined) ?? 0)
        for (const p of packs) assert(math.abs(counted(p) - units) < 0.01, `packsResearched counts the units (${p}: ${counted(p)}, ${units})`)
        // An ordinary technology: nothing while untouched, its whole cost once finished.
        const red = c.f.technologies["automation-2"]
        assert(!red.researched && red.level === red.prototype.level, "an unresearched technology stands at its first level")
        red.researched = true
        const cost = red.research_unit_count * red.research_unit_ingredients.find((x) => x.name === packs[0])!.amount
        assert(math.abs(packsResearched(c.f)[packs[0]] - now[packs[0]] - cost) < 0.01, "a finished technology counts its cost once")
        seen.push(units - math.min(used[0], used[1], used[2]))
      }
      assert(math.abs(seen[0]) <= 3, `separate labs: the statistics follow the units (${seen[0]})`)
      assert(seen[1] > 3, `chained labs: the statistics miss packs (${seen[1]})`)
      done()
      return false
    })
    async(60 * 60 * 10)
  })

  test("P135 finding: a machine built with a recipe that is not researched keeps it, and starts once it is", () => {
    const lab = createLab(12)
    const s = lab.surface
    const f = game.create_force("p135-locked")
    const at = (dx: number, dy: number) => ({ x: lab.origin.x + dx, y: lab.origin.y + dy })
    const tech = f.technologies["fast-inserter"]
    const recipe = f.recipes["fast-inserter"]
    assert(!recipe.enabled, "locked at the start")
    s.create_entity({ name: "electric-energy-interface", position: at(-2, 0), force: f })
    s.create_entity({ name: "medium-electric-pole", position: at(0.5, 0.5), force: f })
    s.create_entity({ name: "entity-ghost", inner_name: "assembling-machine-1", position: at(3, 0), force: f, recipe: "fast-inserter" } as never)
    const ghost = s.find_entities_filtered({ type: "entity-ghost", force: f })[0]
    const m = ghost.revive({ raise_revive: true })[1] as LuaEntity
    const name = (): string | undefined => m.get_recipe()[0]?.name
    assert(name() === "fast-inserter", `revived with its recipe (${name() ?? "none"})`)
    const power = s.find_entities_filtered({ name: "electric-energy-interface", force: f })[0]
    power.electric_buffer_size = 1e8
    power.power_production = 1e6
    const put = (): number => m.insert({ name: "iron-plate", count: 10 }) + m.insert({ name: "electronic-circuit", count: 10 }) + m.insert({ name: "inserter", count: 5 })
    const before = put()
    on_tick(() => {
      const t = game.tick - start
      if (t === 300) {
        log(`[p135] locked: took ${before}, made ${m.products_finished}, status ${m.status}`)
        assert(m.status === defines.entity_status.recipe_not_researched, "it waits for the research")
        assert(m.products_finished === 0, "makes nothing while locked")
        assert(name() === "fast-inserter", "still set")
        tech.researched = true
        recipe.enabled = true
        put()
      }
      if (t < 900) return
      let word = ""
      for (const [k, v] of pairs(defines.entity_status)) if (v === m.status) word = k as string
      log(`[p135] researched: made ${m.products_finished}, status ${word}`)
      assert(name() === "fast-inserter" && m.products_finished > 0, `runs once researched (${m.products_finished})`)
      done()
      return false
    })
    const start = game.tick
    async(1200)
  })

  test("B642 finding: a machine on a grid that gives too little says so; one without a pole or on a dead pole does not", () => {
    const lab = createLab(16)
    const s = lab.surface
    const f = game.create_force("b642-status")
    f.recipes["iron-gear-wheel"].enabled = true
    const at = (dx: number, dy: number) => ({ x: lab.origin.x + dx, y: lab.origin.y + dy })
    const machine = (dx: number, dy: number): LuaEntity => {
      const m = s.create_entity({ name: "assembling-machine-1", position: at(dx, dy), force: f, recipe: "iron-gear-wheel" } as never) as LuaEntity
      m.insert({ name: "iron-plate", count: 50 })
      return m
    }
    const bare = machine(-10, 0)
    const dead = machine(0, -10)
    s.create_entity({ name: "small-electric-pole", position: at(2.5, -10.5), force: f })
    const weak = machine(0, 8)
    s.create_entity({ name: "small-electric-pole", position: at(2.5, 8.5), force: f })
    const eei = s.create_entity({ name: "electric-energy-interface", position: at(5, 8), force: f })!
    eei.electric_buffer_size = 1e4
    eei.power_production = 400
    const start = game.tick
    on_tick(() => {
      if (game.tick - start < 300) return
      const word = (e: LuaEntity): string => {
        for (const [k, v] of pairs(defines.entity_status)) if (v === e.status) return k as string
        return "?"
      }
      const got = `${word(weak)} ${word(bare)} ${word(dead)}`
      log(`[b642] weak grid, no pole, pole without a plant: ${got}`)
      assert(weak.status === defines.entity_status.low_power, `too little power (${got})`)
      assert(bare.status !== defines.entity_status.low_power && dead.status !== defines.entity_status.low_power, `off the grid is another status (${got})`)
      done()
      return false
    })
    async(600)
  })
})
