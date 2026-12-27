import { LuaEntity, LuaSurface, MapPosition } from "factorio:runtime"
import { spawnFaction } from "../autospawn"
import { moduleId } from "../shared/ids"
import { clearConfigOverrides, getConfig, setConfigOverride } from "../config"
import { addPlaceJob, createFaction, destroyFaction, factionForce } from "../jobs/faction"
import { FactionState } from "../jobs/types"
import { Site } from "../strategy/types"
import { startBootstrap } from "../strategy/bootstrap"
import { bestPatch, positionDistance, scanPatches } from "../world/resources"
import { requiredResources } from "../world/spawn"
import { at, createLab, Lab } from "./lab"
import { evictSites } from "../strategy/evict"
import { claimView } from "../planner/runtime"
import { FREE, tkey, TREE } from "../planner/grid"
import { reserveWorldTile } from "../world/claim-index"
import { getPlannerEntry, removePlan, startBuild, startPlan } from "../planner/runtime"
import { allParts, partTiles } from "../planner/build-list"
import { generatedModule } from "../modules/library"
import { addStockpile, claimClearJob } from "../jobs/faction"

// M3 (SPEC §8): the burner bootstrap's pieces. The full bootstrap runs in the T3 soak (tools/harness), not here.
// Debug parity toggles stay off.

function ore(lab: Lab, name: string, x0: number, y0: number, w: number, h: number, amount = 5000): void {
  for (let x = x0; x < x0 + w; x++) {
    for (let y = y0; y < y0 + h; y++) lab.surface.create_entity({ name, position: at(lab, x + 0.5, y + 0.5), amount })
  }
}

function clearOre(lab: Lab, name: string): void {
  for (const e of lab.surface.find_entities_filtered({ name, area: [at(lab, -lab.radius, -lab.radius), at(lab, lab.radius, lab.radius)] })) e.destroy()
}

let seq = 0
function labFaction(lab: Lab, tag: string, items: Record<string, number>, dx = 0, dy = 8): FactionState {
  const faction = createFaction(`m3-${tag}-${++seq}`, { position: at(lab, dx, dy), crew: 2, starterItems: items })
  startBootstrap(faction, at(lab, dx, dy))
  return faction
}

/** Runs `check` every tick until it returns true (then `done()`), or fails after `timeout` ticks. */
function until(timeout: number, check: () => boolean): void {
  async(timeout)
  on_tick(() => {
    if (check()) done()
  })
}

function realSurface(name: string, seed: number): LuaSurface {
  const existing: LuaSurface | undefined = game.surfaces[name]
  if (existing !== undefined) return existing
  // Default Nauvis-like generation with no enemy bases (D6).
  return game.create_surface(name, { seed, autoplace_controls: { "enemy-base": { frequency: 0, size: 0, richness: 0 } } } as never)
}

describe("burner bootstrap", () => {
  // Leftover factions keep planning (and slow every later test in the shard).
  after_all(() => {
    for (const name of [...storage.factionOrder]) destroyFaction(name)
  })
  before_each(() => {
    for (const name of [...storage.factionOrder]) destroyFaction(name)
    clearConfigOverrides()
    const config = getConfig()
    assert(!config.debugTeleportWhenStuck && !config.debugInstantCraft && config.debugReachMultiplier === 1 && config.benchmarkWalkTiles === 0 && config.benchmarkCraftingMultiplier === 1, "debug parity toggles must be off")
    // Lab tests: keep scans inside the lab, so other tests' ore never counts.
    setConfigOverride("scanRadius", 40)
  })

  test("resource scan clusters patches and picks them by distance and size", () => {
    const lab = createLab(40)
    ore(lab, "iron-ore", 20, -5, 10, 10) // big iron, 20 tiles east
    ore(lab, "iron-ore", 6, 0, 2, 2) // tiny iron, close
    ore(lab, "iron-ore", -30, -30, 6, 6) // medium iron, far
    ore(lab, "copper-ore", -10, 10, 5, 4)
    ore(lab, "copper-ore", -10, 17, 5, 4) // 3-tile gap: a separate patch
    const patches = scanPatches(lab.surface, lab.origin, 40)
    const byName: Record<string, number[]> = {}
    let amount = 0
    for (const p of patches) {
      byName[p.name] ??= []
      byName[p.name].push(p.tiles)
      if (p.name === "iron-ore" && p.tiles === 100) amount = p.amount
    }
    assert(byName["iron-ore"].join(",") === "100,36,4", `iron patches ${byName["iron-ore"].join(",")}`)
    assert(byName["copper-ore"].join(",") === "20,20", `copper patches ${byName["copper-ore"].join(",")}`)
    assert(amount === 100 * 5000, `amount ${amount}`)
    // Too small patches are skipped; among the rest, nearer wins unless the other is much bigger.
    const best = bestPatch(patches, "iron-ore", lab.origin, 8)!
    assert(best.tiles === 100, `best iron patch has ${best.tiles} tiles`)
    const nearFar = bestPatch(patches, "iron-ore", at(lab, -30, -30), 8)!
    assert(nearFar.tiles === 36, "from the far corner, the medium patch next to it wins")
  })

  test("spawn placement: two factions get valid, distant spots with starting resources", () => {
    const surface = realSurface("m3-spawn", 4242)
    const config = getConfig()
    const a = spawnFaction("m3-spawn-a", { surface: surface.name })
    const b = spawnFaction("m3-spawn-b", { surface: surface.name })
    const origin = game.forces.player.get_spawn_position(surface)
    const required = requiredResources(config)
    for (const f of [a, b]) {
      const base = f.brain!.base
      assert(positionDistance(base, origin) >= config.spawnMinDistance, `${f.name} is ${positionDistance(base, origin)} from the player spawn`)
      assert(surface.can_place_entity({ name: "character", position: base }) || surface.find_non_colliding_position("character", base, 2, 0.5), `${f.name} stands on land`)
      const patches = scanPatches(surface, base, config.spawnResourceRadius)
      for (const res of required) assert(bestPatch(patches, res, base, 8) !== undefined, `${f.name} has ${res} within ${config.spawnResourceRadius} tiles`)
      // Crew got the freeplay starter items, and the force has researched nothing.
      const crew = storage.crew[f.crew[0]].character
      assert(crew.get_main_inventory()!.get_item_count("burner-mining-drill") === 1, "starter drill")
      assert(crew.get_main_inventory()!.get_item_count("iron-plate") === 8, "starter plates")
      let researched = 0
      for (const [, tech] of pairs(game.forces[f.force].technologies)) if (tech.researched) researched++
      assert(researched === 0, `${f.name} starts with ${researched} technologies researched`)
    }
    const d = positionDistance(a.brain!.base, b.brain!.base)
    assert(d >= config.spawnMinDistance, `factions are ${d} apart`)
    log(`[m3] spawns: ${a.brain!.base.x},${a.brain!.base.y} and ${b.brain!.base.x},${b.brain!.base.y}, ${d} apart`)
  })

  // B183 (m7-nocap seed 222): the depot was full, both pockets full of ore, and the next wooden chest needed wood no one
  // could gather with a full pocket, while a member carried 814 iron plates.
  test("B183: with plates and no wood, the depot is an iron chest", () => {
    const lab = createLab(40)
    setConfigOverride("bootstrapSites", "")
    setConfigOverride("firstElectricityItems", "")
    const faction = labFaction(lab, "depot-iron", { "iron-plate": 80, coal: 10 })
    until(3600, () => {
      for (const s of faction.brain!.sites) {
        if (s.kind !== "depot") continue
        assert(s.parts[0].entity === "iron-chest", `the depot is an iron chest, not ${s.parts[0].entity}`)
        for (const p of s.parts) if (p.built !== undefined && p.built.valid) return true
      }
      return false
    })
  })

  test("B183: with passive provider chests researched and their materials held, the depot is a passive provider", () => {
    const lab = createLab(40)
    setConfigOverride("bootstrapSites", "")
    setConfigOverride("firstElectricityItems", "")
    const faction = labFaction(lab, "depot-provider", { "steel-plate": 80, "plastic-bar": 40, "iron-plate": 200, "copper-plate": 200, coal: 10 })
    for (const r of ["steel-chest", "passive-provider-chest", "advanced-circuit", "electronic-circuit", "copper-cable"]) factionForce(faction).recipes[r].enabled = true
    until(7200, () => {
      for (const s of faction.brain!.sites) {
        if (s.kind !== "depot") continue
        assert(s.parts[0].entity === "passive-provider-chest", `the depot is a passive provider, not ${s.parts[0].entity}`)
        for (const p of s.parts) if (p.built !== undefined && p.built.valid) return true
      }
      return false
    })
  })

  test("B203: with storage chests researched, the depot is a storage chest (before a passive provider)", () => {
    // User, in-session 2026-11-12: "for robots we need the depots to actually be storage chests".
    const lab = createLab(40)
    setConfigOverride("bootstrapSites", "")
    setConfigOverride("firstElectricityItems", "")
    const faction = labFaction(lab, "depot-storage", { "steel-plate": 80, "plastic-bar": 40, "iron-plate": 200, "copper-plate": 200, coal: 10 })
    for (const r of ["steel-chest", "storage-chest", "passive-provider-chest", "advanced-circuit", "electronic-circuit", "copper-cable"]) factionForce(faction).recipes[r].enabled = true
    // m7-b222: a storage depot only inside a logistic network (B232: a whole row of it).
    const force = factionForce(faction)
    const eei = lab.surface.create_entity({ name: "electric-energy-interface", position: at(lab, 14, 4), force })!
    eei.electric_buffer_size = 1e9
    eei.power_production = 1e7
    lab.surface.create_entity({ name: "medium-electric-pole", position: at(lab, 14, 6), force })
    lab.surface.create_entity({ name: "roboport", position: at(lab, 14, 9), force })
    until(7200, () => {
      for (const s of faction.brain!.sites) {
        if (s.kind !== "depot") continue
        assert(s.parts[0].entity === "storage-chest", `the depot is a storage chest, not ${s.parts[0].entity}`)
        for (const p of s.parts) if (p.built !== undefined && p.built.valid) return true
      }
      return false
    })
  })

  // B232 (fade-222, min 751; user, in-session 2026-11-18: "depos should be expandable and blocks of chests", "overshoot
  // depo capacity by a lot"): the depot is a reserved block of chest rows, and the next row is planned while the depot
  // still has as much room free as it uses.
  test("B232: the depot fills cells of a reserved block, and grows before it is half full", () => {
    const lab = createLab(40)
    setConfigOverride("bootstrapSites", "")
    setConfigOverride("firstElectricityItems", "")
    const faction = labFaction(lab, "depot-rows", { "iron-plate": 400, coal: 10 })
    let first: Site | undefined
    until(14400, () => {
      const depots: Site[] = []
      for (const s of faction.brain!.sites) if (s.kind === "depot" && s.status !== "failed") depots.push(s)
      if (first === undefined) {
        if (depots.length === 0 || depots[0].status !== "built") return false
        first = depots[0]
        assert(first.depotBlock === 1, "the depot is in a block")
        // 64 free stacks plus the pockets' 5 (4 of plates, 1 of coal): 3 iron chests of 32.
        assert(first.parts.length === 3, `the first depot is 3 chests, not ${first.parts.length}`)
        // 20 of each chest's 32 stacks used: 60 used, 36 free, under the 64 kept free.
        for (const p of first.parts) p.built!.insert({ name: "stone", count: 1000 })
        return false
      }
      const next = depots[1]
      if (next === undefined) return false
      assert(next.depotBlock === 1, "the next chests are in the same block")
      const last = first.parts[first.parts.length - 1].position
      assert(next.parts[0].position.x === last.x + 1 && next.parts[0].position.y === last.y, "the next chest is the next cell of the row")
      return true
    })
  })

  // B296 (`acc10` seed 222): a block's free cells on ground the factory reserved are not refilled (the chests stood on a
  // route's tiles and blocked seven growths and repairs over 10 game-hours).
  test("B296: the depot skips block cells on ground another owner reserved", () => {
    const lab = createLab(40)
    setConfigOverride("bootstrapSites", "")
    setConfigOverride("firstElectricityItems", "")
    const faction = labFaction(lab, "depot-taken", { "iron-plate": 400, coal: 10 })
    let first: Site | undefined
    let skipped: MapPosition | undefined
    until(14400, () => {
      const depots: Site[] = []
      for (const s of faction.brain!.sites) if (s.kind === "depot" && s.status !== "failed") depots.push(s)
      if (first === undefined) {
        if (depots.length === 0 || depots[0].status !== "built") return false
        first = depots[0]
        // The next cell of the row is a factory route's now.
        const last = first.parts[first.parts.length - 1].position
        skipped = { x: last.x + 1, y: last.y }
        reserveWorldTile(faction.brain!, tkey(math.floor(skipped.x), math.floor(skipped.y)), "route:b296")
        for (const p of first.parts) p.built!.insert({ name: "stone", count: 1000 })
        return false
      }
      const next = depots[1]
      if (next === undefined) return false
      for (const p of next.parts) assert(p.position.x !== skipped!.x || p.position.y !== skipped!.y, `a chest on the reserved cell ${skipped!.x},${skipped!.y}`)
      return true
    })
  })

  // M7d (D82 b, proposed): the crew puts on the `crew-equipment` loadout once its recipes are enabled.
  test("D82 b: each crew member fetches and wears modular armour, an exoskeleton, a roboport with 10 robots, a battery and solar panels", () => {
    const lab = createLab(40)
    setConfigOverride("bootstrapSites", "")
    setConfigOverride("firstElectricityItems", "")
    const items = ["modular-armor", "exoskeleton-equipment", "personal-roboport-equipment", "construction-robot", "battery-equipment", "solar-panel-equipment"]
    const faction = labFaction(lab, "equip", { "iron-plate": 100, "modular-armor": 2, "exoskeleton-equipment": 2, "personal-roboport-equipment": 2, "battery-equipment": 2, "solar-panel-equipment": 30, "construction-robot": 30 })
    const force = game.forces[faction.force]
    for (const item of items) force.recipes[item].enabled = true
    const wearing = (id: number): string => {
      const ch = storage.crew[id].character
      const stack = ch.get_inventory(defines.inventory.character_armor)![0]
      if (!stack.valid_for_read) return "nothing"
      const c: Record<string, number> = {}
      for (const eq of stack.grid?.equipment ?? []) c[eq.name] = (c[eq.name] ?? 0) + 1
      return `${stack.name}: exo ${c["exoskeleton-equipment"] ?? 0} roboport ${c["personal-roboport-equipment"] ?? 0} battery ${c["battery-equipment"] ?? 0} panels ${c["solar-panel-equipment"] ?? 0}`
    }
    until(3600 * 3, () => {
      for (const id of faction.crew) if (wearing(id) !== "modular-armor: exo 1 roboport 1 battery 1 panels 11") return false
      // The robots stay in the pocket for the personal roboport (the deposits leave them).
      for (const id of faction.crew) if (storage.crew[id].character.get_main_inventory()!.get_item_count("construction-robot") !== 10) return false
      return true
    })
  })

  test("B554: nobody hand-crafts a construction robot, and waiting for one holds up no other equipment", () => {
    const lab = createLab(40)
    setConfigOverride("bootstrapSites", "")
    setConfigOverride("firstElectricityItems", "")
    // Everything a robot is made of is in stock: only the rule keeps the crew from crafting them.
    const faction = labFaction(lab, "norobots", { "iron-plate": 100, "modular-armor": 2, "personal-roboport-equipment": 2, "battery-equipment": 2, "flying-robot-frame": 40, "electronic-circuit": 100 })
    const force = game.forces[faction.force]
    setConfigOverride("crewEquipment", "modular-armor,personal-roboport-equipment,construction-robot=10,battery-equipment")
    for (const item of ["modular-armor", "personal-roboport-equipment", "construction-robot", "battery-equipment"]) force.recipes[item].enabled = true
    const robots = (): number => {
      let n = 0
      for (const id of faction.crew) n += storage.crew[id].character.get_main_inventory()!.get_item_count("construction-robot")
      for (const c of faction.stockpiles) if (c.valid) n += c.get_item_count("construction-robot")
      return n
    }
    until(3600 * 2, () => {
      assert(robots() === 0, `${robots()} robots were crafted by hand`)
      for (const id of faction.crew) {
        const stack = storage.crew[id].character.get_inventory(defines.inventory.character_armor)![0]
        if (!stack.valid_for_read || stack.grid?.equipment.some((e) => e.name === "battery-equipment") !== true) return false
      }
      return true
    })
  })

  test("B554: two members want ten robots each, ten are in stock: the missing ten are not hand-crafted", () => {
    const lab = createLab(40)
    setConfigOverride("bootstrapSites", "")
    setConfigOverride("firstElectricityItems", "")
    const faction = labFaction(lab, "tenrobots", { "iron-plate": 100, "modular-armor": 2, "personal-roboport-equipment": 2, "flying-robot-frame": 40, "electronic-circuit": 100 })
    const chest = lab.surface.create_entity({ name: "steel-chest", position: at(lab, 4, 8), force: faction.force })!
    chest.insert({ name: "construction-robot", count: 10 })
    addStockpile(faction, chest)
    const force = game.forces[faction.force]
    setConfigOverride("crewEquipment", "modular-armor,personal-roboport-equipment,construction-robot=10")
    for (const item of ["modular-armor", "personal-roboport-equipment", "construction-robot"]) force.recipes[item].enabled = true
    assert(faction.crew.length === 2, `two members: ${faction.crew.length}`)
    let asked = 0
    let since = 0
    until(3600 * 2, () => {
      let robots = 0
      for (const id of faction.crew) robots += storage.crew[id].character.get_main_inventory()!.get_item_count("construction-robot")
      for (const c of faction.stockpiles) if (c.valid) robots += c.get_item_count("construction-robot")
      assert(robots <= 10, `${robots} robots: some were crafted by hand`)
      asked = 0
      for (const id of faction.board.active) {
        const p = faction.board.jobs[id].payload
        if (p.kind === "equip" && p.item === "construction-robot") asked++
      }
      // Both asked at once, or the first is served and the second still asks.
      if (asked > 0) since++
      return since > 1200
    })
  })

  // Review fix (D82 b): free cells are not a free shape. Panels split the grid into 2x2 corners; the exoskeleton
  // (2x4) only fits once they are taken out and put back around it.
  test("D82 b: a grid split by solar panels is repacked to take the exoskeleton", () => {
    const lab = createLab(40)
    setConfigOverride("bootstrapSites", "")
    setConfigOverride("firstElectricityItems", "")
    setConfigOverride("crewEquipment", "modular-armor,exoskeleton-equipment,solar-panel-equipment*")
    const faction = labFaction(lab, "repack", { "iron-plate": 100, "exoskeleton-equipment": 2 })
    const force = game.forces[faction.force]
    for (const item of ["modular-armor", "exoskeleton-equipment", "solar-panel-equipment"]) force.recipes[item].enabled = true
    for (const id of faction.crew) {
      const armor = storage.crew[id].character.get_inventory(defines.inventory.character_armor)!
      armor.insert({ name: "modular-armor" })
      const grid = armor[0].grid!
      for (let y = 0; y < 5; y++) grid.put({ name: "solar-panel-equipment", position: { x: 2, y } })
      for (const x of [0, 1, 3, 4]) grid.put({ name: "solar-panel-equipment", position: { x, y: 2 } })
    }
    const state = (id: number): string => {
      const grid = storage.crew[id].character.get_inventory(defines.inventory.character_armor)![0].grid!
      return `${grid.count("exoskeleton-equipment")} exo, ${grid.count("solar-panel-equipment")} panels`
    }
    until(3600 * 2, () => {
      for (const id of faction.crew) if (storage.crew[id].character.get_inventory(defines.inventory.character_armor)![0].grid!.count("exoskeleton-equipment") !== 1) return false
      // Every panel taken out is back in the grid or in a pocket: none lost.
      for (const id of faction.crew) {
        const panels = storage.crew[id].character.get_inventory(defines.inventory.character_armor)![0].grid!.count("solar-panel-equipment")
        const loose = storage.crew[id].character.get_main_inventory()!.get_item_count("solar-panel-equipment")
        assert(panels + loose >= 9 || faction.stockpiles.some((c) => c.valid && c.get_item_count("solar-panel-equipment") > 0), `panels kept: ${state(id)}, ${loose} loose`)
      }
      return true
    })
  })

  test("a self-feeding coal drill pair is built and keeps itself fuelled", () => {
    const lab = createLab(40)
    ore(lab, "coal", 6, -8, 8, 8, 20000)
    setConfigOverride("bootstrapSites", "coal=2")
    setConfigOverride("firstElectricityItems", "")
    const faction = labFaction(lab, "pair", { "burner-mining-drill": 1, wood: 2, coal: 10 })
    const pairDrills = (): LuaEntity[] => {
      const out: LuaEntity[] = []
      for (const site of faction.brain!.sites) {
        if (site.kind !== "pair" || site.status !== "built") continue
        for (const p of site.parts) if (p.built && p.built.valid) out.push(p.built)
      }
      return out
    }
    let builtAt: number | undefined
    let refuels = 0
    const activeFuelJob = (): boolean => {
      for (const id of faction.board.active) if (faction.board.jobs[id].payload.kind === "fuel") return true
      return false
    }
    until(20000, () => {
      const drills = pairDrills()
      if (drills.length < 2) return false
      if (builtAt === undefined) {
        builtAt = game.tick
        // Each drill must point into the other.
        for (const d of drills) {
          const other = drills[0] === d ? drills[1] : drills[0]
          const drop = d.drop_position
          // Inside the other drill's 2×2 tile footprint (the collision box is a little smaller).
          const half = other.prototype.tile_width / 2
          const into = math.abs(drop.x - other.position.x) < half && math.abs(drop.y - other.position.y) < half
          assert(into, `${d.position.x},${d.position.y} dir ${d.direction} drop ${drop.x},${drop.y}; other ${other.position.x},${other.position.y} dir ${other.direction}`)
        }
      }
      // Give the first fuel loads time to land, then watch the pair run on its own coal for 3 minutes.
      if (game.tick - builtAt > 600 && activeFuelJob()) refuels++
      if (game.tick - builtAt < 600 + 3 * 3600) return false
      for (const d of drills) {
        assert(d.status === defines.entity_status.working || d.status === defines.entity_status.waiting_for_space_in_destination, `drill status ${d.status}`)
        assert(d.get_fuel_inventory()!.get_item_count("coal") > 0, "drill still has coal")
      }
      assert(refuels === 0, `no crew refuelling once running (a fuel job was active for ${refuels} ticks)`)
      assert(faction.brain!.milestones["burner-mining:coal"] !== undefined, "burner-mining:coal milestone")
      // B53: the lab has no water, so the factory's power goal finds no shore site; its kind then pauses
      // (factory-site-retry-minutes) instead of starting a new goal at once, forever. B184: the shore failure replans
      // once as an inland block, whose water pump finds no shore either: two goals, then the pause.
      const fac = storage.factories?.[faction.name]
      if (fac !== undefined) {
        let power = 0
        for (const g of fac.goals) if (g.kind === "power") power++
        assert(power <= 2, `B53: ${power} power goals planned on a lab with no water (want at most 2, then a pause)`)
      }
      log(`[m3] coal pair built at tick ${builtAt}; self-fed for 3 minutes, coal in the depot ${faction.stockpiles[0].get_item_count("coal")}`)
      return true
    })
  })

  test("a stall is detected, logged with a reason, and recovered from by replanning", () => {
    const lab = createLab(40)
    ore(lab, "stone", 10, -10, 6, 6)
    setConfigOverride("bootstrapSites", "stone=1")
    setConfigOverride("firstElectricityItems", "")
    setConfigOverride("stallTicks", 1800)
    // B232: the first depot is 5 wooden chests (64 free stacks and the pockets' room), the stone site's chest 1 more.
    const faction = labFaction(lab, "stall", { "burner-mining-drill": 1, wood: 12, coal: 10 })
    const brain = faction.brain!
    // The brain has scanned stone patch A. Remove it and put patch B elsewhere: the brain only learns about B by
    // rescanning, and exploring farther is already exhausted, so only the stall recovery (replan) can find it.
    clearOre(lab, "stone")
    ore(lab, "stone", -20, -14, 6, 6)
    brain.exploreRadius = getConfig().scanRadius * 3
    until(12000, () => {
      if (brain.stalls.length === 0) return false
      const stall = brain.stalls[0]
      assert(stall.idleFor >= 1800, `stalled after ${stall.idleFor} ticks`)
      assert(stall.reason.includes("stone"), `reason names the problem: ${stall.reason}`)
      if (stall.recoveredTick === undefined) return false
      let built = false
      for (const site of brain.sites) if (site.kind === "chest" && site.status === "built") built = true
      if (!built) return false
      log(`[m3] stall at tick ${stall.tick} (${stall.reason}); recovered at ${stall.recoveredTick}; replans ${brain.replans}`)
      assert(brain.replans >= 1, "replanned")
      return true
    })
  })

  test("a depleting mining site is replaced on remaining ore, then picked up (D43, B4)", () => {
    const lab = createLab(40)
    ore(lab, "stone", 6, -8, 12, 4)
    setConfigOverride("bootstrapSites", "stone=1")
    setConfigOverride("firstElectricityItems", "")
    const faction = labFaction(lab, "deplete", { "burner-mining-drill": 2, "wooden-chest": 2, wood: 4, coal: 30 })
    const brain = faction.brain!
    let first: Site | undefined
    let drained: MapPosition[] = []
    until(30000, () => {
      if (first === undefined) {
        for (const s of brain.sites) if (s.kind === "chest" && s.status === "built") first = s
        if (first === undefined) return false
        // Mine the patch under its drill down to a minute's worth (a burner drill mines 15 stone a minute).
        const drill = first.parts[0].built!
        for (const e of lab.surface.find_entities_filtered({ area: drill.mining_area, type: "resource" })) {
          e.amount = 3
          drained.push(e.position)
        }
        return false
      }
      if (first.status !== "retired") return false
      for (const part of first.parts) if (part.built && part.built.valid) return false
      let replacement: Site | undefined
      for (const s of brain.sites) if (s.kind === "chest" && s.status === "built" && s.id !== first.id) replacement = s
      assert(replacement !== undefined, "a replacement chest site is built")
      const drill = replacement!.parts[0].built!
      assert(drill.valid && drill.status !== defines.entity_status.no_minable_resources, `replacement drill status ${drill.status}`)
      for (const e of lab.surface.find_entities_filtered({ area: drill.mining_area, type: "resource" })) {
        for (const p of drained) assert(p.x !== e.position.x || p.y !== e.position.y, "the replacement is not on the drained tiles")
      }
      log(`[m3] depleting site ${first.id} replaced by ${replacement!.id} and picked up at tick ${game.tick}`)
      drained = []
      return true
    })
  })

  // fx8 (rx8 5387208): the only brick site's burner drill was destroyed (a crew car) and never rebuilt: bricks stopped
  // and the seed failed fast. The site's part is built again from its death ghost, and the site reads it back.
  test("fx8: a site part destroyed in play is built again and the site re-links it", () => {
    const lab = createLab(40)
    ore(lab, "stone", 6, -8, 12, 4)
    setConfigOverride("bootstrapSites", "stone=1")
    setConfigOverride("firstElectricityItems", "")
    const faction = labFaction(lab, "rebuild-site", { "burner-mining-drill": 2, "wooden-chest": 2, wood: 4, coal: 30 })
    const brain = faction.brain!
    let site: Site | undefined
    let dead: LuaEntity | undefined
    until(20000, () => {
      if (site === undefined) {
        for (const s of brain.sites) if (s.kind === "chest" && s.status === "built") site = s
        if (site === undefined) return false
        dead = site.parts[0].built!
        dead.die()
        return false
      }
      if (site.status !== "built") return false
      const drill = site.parts[0].built
      if (drill === undefined || !drill.valid) return false
      assert(drill !== dead, "a new drill")
      assert(drill.name === "burner-mining-drill", `rebuilt ${drill.name}`)
      log(`[fx8] site ${site.id}'s drill destroyed and rebuilt by tick ${game.tick}`)
      return true
    })
  })

  // B399 (rx8 seed 3891760, 6.7 h): the refineries waited for 30 stone bricks with 1777 stone in the depot: every stone
  // patch in the home zone was taken (the factory's stone mine, bootstrap chest sites), so the brick site goal never
  // found a spot. The crew puts down a furnace near the hub and feeds it the stone it holds, only what the bricks need.
  function handFedBricks(tag: string, taken: boolean): void {
    const lab = createLab(40)
    // Other tests' labs leave stone within the bootstrap's exploration (3 scans of 40 tiles, in 64-tile steps).
    for (const e of lab.surface.find_entities_filtered({ name: "stone", area: [at(lab, -200, -200), at(lab, 200, 200)] })) e.destroy()
    if (taken) ore(lab, "stone", 6, -12, 8, 6)
    // stone=0: stone is a bootstrap resource (its brick recipe is in the catalog) with no site of its own.
    setConfigOverride("bootstrapSites", "stone=0")
    setConfigOverride("firstElectricityItems", "")
    const faction = labFaction(lab, tag, { "wooden-chest": 2, "stone-furnace": 1, stone: 50, coal: 30 })
    const brain = faction.brain!
    if (taken) {
      // The factory's mine covers the whole patch (and its margin).
      const o = at(lab, 0, 0)
      for (let x = 4; x < 16; x++) for (let y = -14; y < -4; y++) brain.reserved[tkey(math.floor(o.x) + x, math.floor(o.y) + y)] = true
    }
    brain.goals.push({ kind: "items", items: { "stone-brick": 10 }, label: "b399-bricks" })
    until(20000, () => {
      const goal = brain.goals[brain.goals.length - 1]
      if (!goal.done) return false
      let site: Site | undefined
      for (const s of brain.sites) if (s.kind === "smelt" && s.resource === "stone") site = s
      assert(site !== undefined && site.status === "built", "a smelt site for stone is built")
      assert(site!.parts.length === 1 && site!.parts[0].entity === "stone-furnace", `a lone furnace: ${site!.parts.length} parts`)
      let stone = 0
      for (const id of faction.crew) stone += storage.crew[id].character.get_main_inventory()!.get_item_count("stone")
      for (const chest of faction.stockpiles) if (chest.valid) stone += chest.get_item_count("stone")
      // Each of the 2 members started with 50. 10 bricks take 20 stone (80 left in the run that pinned it; review: bricks
      // under the crew's take minimum count as made, which first over-fed 10): the rest stays for the crew's own crafts.
      assert(stone >= 76, `stone left in stock: ${stone} of 100`)
      log(`[b399] ${tag}: hand-fed furnace site ${site!.id} made the bricks by tick ${game.tick}, ${stone} stone left`)
      return true
    })
  }

  test("B399: with stone in stock and no stone patch, a hand-fed furnace makes bricks", () => handFedBricks("hand-fed", false))
  test("B399: with stone in stock and every stone patch taken, a hand-fed furnace makes bricks", () => handFedBricks("hand-fed-taken", true))

  // P95: crafts for the parts of the build that holds science back most go first; robots and urgent builds the same way.
  function rankedParts(tag: string, on: boolean): void {
    const lab = createLab(24)
    setConfigOverride("bootstrapSites", "stone=0")
    setConfigOverride("firstElectricityItems", "")
    setConfigOverride("partsFollowRank", on)
    const faction = labFaction(lab, tag, { "wooden-chest": 2, "iron-plate": 60 })
    const ghost = (inner: string, dx: number, priority: number): void => {
      const e = lab.surface.create_entity({ name: "entity-ghost", inner_name: inner, position: at(lab, dx + 0.5, -5.5), force: faction.force, expires: false } as never) as LuaEntity
      addPlaceJob(faction, e, { priority })
    }
    ghost("iron-chest", 0, 90)
    ghost("burner-inserter", 4, 94)
    // Kept from the tick each first shows: the crew may finish one craft before the other is made.
    let chest: { id: number; priority: number } | undefined
    let arm: { id: number; priority: number } | undefined
    const start = game.tick
    until(3000, () => {
      if (game.tick === start + 600) {
        const jobs: string[] = []
        for (const [, j] of pairs(faction.board.jobs)) jobs.push(`#${j.id} ${j.payload.kind} ${(j.payload as { item?: string }).item ?? ""} ${j.status} p${j.priority}`)
        log(`[p95] ${tag} after 600 ticks: ${jobs.join("; ")} | waiting: ${faction.brain!.waiting?.join("; ")}`)
      }
      for (const [, j] of pairs(faction.board.jobs)) {
        if (j.payload.kind !== "craft") continue
        if (j.payload.item === "iron-chest") chest ??= { id: j.id, priority: j.priority }
        if (j.payload.item === "burner-inserter") arm ??= { id: j.id, priority: j.priority }
      }
      if (chest === undefined || arm === undefined) return false
      if (on) assert(arm.priority === 54 && chest.priority === 50 && arm.id < chest.id, `the inserter first: ${arm.priority} (#${arm.id}), chest ${chest.priority} (#${chest.id})`)
      else assert(arm.priority === 50 && chest.priority === 50 && chest.id < arm.id, `as before, in job order: ${arm.priority} (#${arm.id}), chest ${chest.priority} (#${chest.id})`)
      return true
    })
  }
  test("P95: parts for a higher-ranked build are crafted first", () => rankedParts("ranked", true))
  test("P95: setting off: parts are crafted in the order their jobs were made", () => rankedParts("unranked", false))

  test("B15: a patch the factory reserved near the hub still gets a site on its far ore", () => {
    const lab = createLab(40)
    ore(lab, "stone", 2, -16, 36, 12)
    setConfigOverride("bootstrapSites", "stone=1")
    setConfigOverride("firstElectricityItems", "")
    const faction = labFaction(lab, "far", { "burner-mining-drill": 2, "wooden-chest": 2, wood: 4, coal: 30 })
    const brain = faction.brain!
    // The factory's modules (and their margins) cover the 28 columns nearest the hub: ~1,300 candidate spots there.
    const o = at(lab, 0, 0)
    for (let x = 2; x < 30; x++) for (let y = -16; y < -4; y++) brain.reserved[tkey(math.floor(o.x) + x, math.floor(o.y) + y)] = true
    until(20000, () => {
      for (const s of brain.sites) {
        if (s.kind !== "chest" || s.status !== "built") continue
        const d = s.parts[0].built!
        assert(d.position.x - o.x >= 29, `site on free ore (x ${d.position.x - o.x})`)
        log(`[m6] B15 far site built at x ${d.position.x - o.x} at tick ${game.tick}`)
        return true
      }
      return false
    })
  })

  test("B15: the factory's plans see bootstrap mining sites as clearable and evict them; the site is rebuilt elsewhere", () => {
    const lab = createLab(40)
    ore(lab, "stone", 6, -12, 16, 8)
    setConfigOverride("bootstrapSites", "stone=1")
    setConfigOverride("firstElectricityItems", "")
    const faction = labFaction(lab, "evict", { "burner-mining-drill": 2, "wooden-chest": 2, wood: 4, coal: 30 })
    const brain = faction.brain!
    let first: Site | undefined
    until(40000, () => {
      if (first === undefined) {
        for (const s of brain.sites) if (s.kind === "chest" && s.status === "built") first = s
        if (first === undefined) return false
        const drill = first.parts[0].built!
        const k = tkey(math.floor(drill.position.x), math.floor(drill.position.y))
        const view = claimView(faction.name, faction.surface, { block: () => FREE, ore: () => undefined })
        assert(view.block(math.floor(drill.position.x), math.floor(drill.position.y)) === TREE, "a site tile is clearable ground for plans")
        const out = evictSites(faction, lab.surface, { [k]: true }, "a test plan")
        assert(out.length === 2 && first.status === "retired", `evicted: ${out.length} entities, status ${first.status}`)
        assert(brain.reserved[k] === undefined, "its tiles are released")
        // B345: while its parts still stand, the retired site keeps making way: the next build over them clears them,
        // through one clear job per part raised to the build's priority.
        const again = evictSites(faction, lab.surface, { [k]: true }, "a second plan")
        // Only the parts in the way (a live site is evicted whole; a retired one is already going).
        assert(again.length === 1 && again[0] === drill && first.status === "retired", `the retired drill in the way: ${again.length}`)
        // B416: a failed site's standing part too (its other part could not be placed; nothing else picks it up).
        first.status = "failed"
        const half = evictSites(faction, lab.surface, { [k]: true }, "a third plan")
        assert(half.length === 1 && half[0] === drill, `the failed site's drill in the way: ${half.length}`)
        first.status = "retired"
        const j1 = claimClearJob(faction, again[0], 77)
        const j2 = claimClearJob(faction, again[0], 50)
        assert(j1 === j2 && faction.board.jobs[j1].priority >= 77, `one clear job, raised: ${j1} ${j2} ${faction.board.jobs[j1].priority}`)
        // The planned module would be built there: keep the bootstrap off it.
        for (const e of out) {
          const box = e.bounding_box
          for (let x = math.floor(box.left_top.x); x < math.ceil(box.right_bottom.x); x++) for (let y = math.floor(box.left_top.y); y < math.ceil(box.right_bottom.y); y++) brain.reserved[tkey(x, y)] = true
        }
        return false
      }
      for (const part of first.parts) if (part.built !== undefined && part.built.valid) return false
      for (const s of brain.sites) {
        if (s.kind === "chest" && s.status === "built" && s.id !== first.id) {
          log(`[m6] B15 evicted site ${first.id} picked up, replacement ${s.id} built at tick ${game.tick}`)
          return true
        }
      }
      return false
    })
  })

  test("B20: a planned outpost over a live bootstrap site: the site is evicted and picked up, the outpost built", () => {
    const lab = createLab(40)
    // A small patch: an outpost of two electric drills can only go where the bootstrap's site already stands.
    ore(lab, "stone", 8, -14, 5, 6)
    setConfigOverride("bootstrapSites", "stone=1")
    setConfigOverride("firstElectricityItems", "")
    const faction = labFaction(lab, "b20", { "burner-mining-drill": 2, "wooden-chest": 2, wood: 4, coal: 30 })
    const brain = faction.brain!
    let site: Site | undefined
    let planned = false
    let built = false
    const id = "b20-plan"
    if (getPlannerEntry(id) !== undefined) removePlan(id)
    until(50000, () => {
      if (site === undefined) {
        for (const s of brain.sites) if (s.kind === "chest" && s.status === "built") site = s
        if (site === undefined) return false
        // Materials for the outpost in a chest the crew uses as a depot.
        const chest = lab.surface.create_entity({ name: "iron-chest", position: at(lab, -6.5, 10.5), force: faction.force })!
        chest.insert({ name: "electric-mining-drill", count: 4 })
        chest.insert({ name: "transport-belt", count: 20 })
        chest.insert({ name: "small-electric-pole", count: 6 })
        addStockpile(faction, chest)
        const def = generatedModule("mining-outpost", { resource: "stone", rows: 2, sides: 1 })
        const o = at(lab, 0, 0)
        const region = { x: math.floor(o.x) - 30, y: math.floor(o.y) - 30, w: 60, h: 60 }
        startPlan({ id, surface: lab.surface.name, force: faction.force, faction: faction.name, baseFaction: faction.name, request: { modules: [{ id: moduleId("out"), def }], connections: [], center: at(lab, 10, -11), region } })
        return false
      }
      const entry = getPlannerEntry(id)!
      if (!planned) {
        if (entry.phase === "scan" || entry.phase === "plan") return false
        assert(entry.phase === "done", `plan failed: ${serpent.line(entry.job?.failures)}`)
        const parts = allParts(entry.job!.layout)
        const taken: Record<number, boolean> = {}
        for (const k of partTiles(entry.job!.layout, parts)) taken[k] = true
        // As the factory's adoption does (B23 / D52): a whole-patch mine's claim covers its unbuilt footprint too. B33:
        // the outpost is now a whole-patch mine in a point-to-point plan as well; its first drills may stand beside the site.
        for (const m of entry.job!.layout.modules) for (const k of m.minePlan?.claim ?? []) taken[k] = true
        const evicted = evictSites(faction, lab.surface, taken, "test plan")
        assert(evicted.length > 0 && site.status === "retired", `the bootstrap site under the outpost is evicted (${evicted.length}, ${site.status})`)
        for (const k of partTiles(entry.job!.layout, parts)) brain.reserved[k] = true
        startBuild(entry, { parts, clear: evicted, priority: 90 })
        planned = true
        return false
      }
      if (entry.build!.phase !== "done") return false
      let ghosts = 0
      let drills = 0
      const m = entry.job!.layout.modules[0]
      const area = { left_top: { x: m.rect.x, y: m.rect.y }, right_bottom: { x: m.rect.x + m.rect.w, y: m.rect.y + m.rect.h } }
      ghosts = lab.surface.count_entities_filtered({ area, type: "entity-ghost" })
      drills = lab.surface.count_entities_filtered({ area, name: "electric-mining-drill" })
      if (ghosts > 0 && !built) return false
      for (const part of site.parts) assert(part.built === undefined || !part.built.valid, "the evicted site was picked up")
      assert(drills === 2 && ghosts === 0, `outpost built: ${drills} drills, ${ghosts} ghosts`)
      built = true
      log(`[m6] B20 outpost built over evicted site ${site.id} at tick ${game.tick}`)
      return true
    })
  })
})
