import { LuaSurface, MapPosition } from "factorio:runtime"
import { spawnFaction } from "../autospawn"
import { clearConfigOverrides, getConfig } from "../config"
import { destroyFaction } from "../jobs/faction"
import { exploreNow, positionDistance } from "../world/resources"
import { hasWater, repairStartingLake } from "../world/spawn"
import { fieldModule, moduleWells } from "../strategy/oil"
import { generatedModule } from "../modules/library"
import { ModuleDef } from "../modules/types"
import { tkey } from "../planner/grid"
import type { Rect } from "../planner/grid"
import { claimBlocked } from "../planner/runtime"
import { badBuildRects, recordBadBuild } from "../planner/bad-build"
import type { BadBuildHost } from "../planner/bad-build"
import { at, createLab } from "./lab"
import { exploreStep } from "../strategy/explore"
import type { ExploreCtx, ExploreHooks } from "../strategy/explore"
import type { FactoryState } from "../strategy/factory-state"

// M5a.2: every faction spawned with a starting area (D32) has water near its spawn, like a player's starting lake.

function newSurface(name: string, seed: number, startingPoints?: MapPosition[]): LuaSurface {
  const existing: LuaSurface | undefined = game.surfaces[name]
  if (existing !== undefined) game.delete_surface(existing)
  const settings: Record<string, unknown> = { seed, autoplace_controls: { "enemy-base": { frequency: 0, size: 0, richness: 0 } } }
  if (startingPoints) settings.starting_points = startingPoints
  return game.create_surface(name, settings as never)
}

function addStartingPoint(surface: LuaSurface, p: MapPosition): void {
  const mgs = surface.map_gen_settings as unknown as { starting_points?: MapPosition[] }
  mgs.starting_points = [...(mgs.starting_points ?? []), p]
  surface.map_gen_settings = mgs as never
}

describe("starting water", () => {
  // Leftover factions keep planning (and slow every later test in the shard).
  after_all(() => {
    for (const name of [...storage.factionOrder]) destroyFaction(name)
  })
  before_each(() => {
    for (const name of [...storage.factionOrder]) destroyFaction(name)
    clearConfigOverrides()
  })

  test("a starting lake whose tiles were generated before its starting point is repainted from the noise", () => {
    const config = getConfig()
    const r = config.spawnWaterRadius
    const p = { x: 336, y: 139 }
    // Correctly generated (point registered first): the repair changes nothing.
    const good = newSurface("water-good", 3709422084, [{ x: 0, y: 0 }, p])
    exploreNow(good, p, r)
    assert(hasWater(good, p, r), "a correctly generated starting area has its lake")
    assert(repairStartingLake(good, p, r, config.spawnLakeRepairMinTiles) === 0, "no repair on a correct starting area")
    // Stale (tiles generated first, as for chunks the engine queued around the origin at game start).
    const stale = newSurface("water-stale", 3709422084)
    exploreNow(stale, p, r)
    const before = stale.count_tiles_filtered({ position: p, radius: r, collision_mask: "water_tile" })
    addStartingPoint(stale, p)
    const repaired = repairStartingLake(stale, p, r, config.spawnLakeRepairMinTiles)
    const after = stale.count_tiles_filtered({ position: p, radius: r, collision_mask: "water_tile" })
    const want = good.count_tiles_filtered({ position: p, radius: r, collision_mask: "water_tile" })
    log(`[water] stale: ${before} water tiles before, ${repaired} repainted, ${after} after; correct generation has ${want}`)
    assert(repaired >= config.spawnLakeRepairMinTiles, `repaired ${repaired} tiles`)
    assert(after >= want * 0.95, `${after} water tiles after the repair, correct generation has ${want}`)
    // Nothing stands in the new water.
    const inWater = stale.find_entities_filtered({ position: p, radius: r, type: ["tree", "simple-entity", "resource"] })
    let wet = 0
    for (const e of inWater) if (stale.get_tile(e.position.x, e.position.y).collides_with("water_tile")) wet++
    assert(wet === 0, `${wet} trees, rocks or ore entities stand in water`)
  })

  test("factions spawned on a new map, next to chunks queued at game start, have water near their spawn", () => {
    const surface = newSurface("water-spawn", 3709422084)
    // Like a new game: the engine queues chunks around the origin and generates them in the background.
    surface.request_to_generate_chunks({ x: 0, y: 0 }, 11)
    after_ticks(3, () => {
      const config = getConfig()
      const a = spawnFaction("water-a", { surface: surface.name })
      const b = spawnFaction("water-b", { surface: surface.name })
      for (const f of [a, b]) {
        const base = f.brain!.base
        assert(hasWater(surface, base, config.spawnWaterRadius), `${f.name} at ${base.x},${base.y} has water within ${config.spawnWaterRadius} tiles (${f.brain!.spawnNote ?? ""})`)
        log(`[water] ${f.name} at ${base.x},${base.y}: ${f.brain!.spawnNote ?? "no note"}`)
      }
      assert(positionDistance(a.brain!.base, b.brain!.base) >= config.spawnMinDistance, "factions apart")
    })
  })
})

/** Wells in a pumpjack field module's params (`encodeWells`: `x,y,perSecond;…`). */
function wellCount(f: { def: ModuleDef } | undefined): number {
  if (f === undefined) return 0
  const [, n] = string.gsub(f.def.params!.wells as string, "[^;]+", "")
  return n
}

describe("oil fields", () => {
  test("M7c.8: wells that already carry a pumpjack are no field for a new crude provider", () => {
    // Seed 11, minute 720–747: a second crude provider was placed on the only known field (already fully taken) for 8
    // plans in a row; with its wells taken, the goal explores for another field instead.
    const lab = createLab(24)
    const s = lab.surface
    const wells = [at(lab, -6.5, 0.5), at(lab, 0.5, 0.5), at(lab, 7.5, 0.5)]
    for (const w of wells) s.create_entity({ name: "crude-oil", position: w, amount: 300000 })
    const region = { x: math.floor(lab.origin.x) - 24, y: math.floor(lab.origin.y) - 24, w: 48, h: 48 }
    const find = () => fieldModule(s, "player", region, () => true, lab.origin, "crude-oil", 1, "pumpjack", (params) => generatedModule("pumpjack-field", params))
    assert(wellCount(find()) === 3, `a field of three wells (${wellCount(find())})`)
    s.create_entity({ name: "pumpjack", position: wells[0], force: "player" })
    assert(wellCount(find()) === 2, `a built pumpjack's well is left out (${wellCount(find())})`)
    s.create_entity({ name: "entity-ghost", inner_name: "pumpjack", position: wells[1], force: "player" })
    assert(wellCount(find()) === 1, `a ghost's well too (${wellCount(find())})`)
    s.create_entity({ name: "pumpjack", position: wells[2], force: "player" })
    assert(find() === undefined, "no free well: no field")
  })

  test("M7c.8: wells of a planned field (not built yet) are taken too", () => {
    // Seed 11, minute 947: a goal with two crude providers picked the same free field for both (g164/g165, "no room at
    // its fixed spot", 8 plans): only pumpjacks on the ground counted as taken.
    const lab = createLab(24)
    const s = lab.surface
    for (const w of [at(lab, -6.5, 0.5), at(lab, 0.5, 0.5)]) s.create_entity({ name: "crude-oil", position: w, amount: 300000 })
    const region = { x: math.floor(lab.origin.x) - 24, y: math.floor(lab.origin.y) - 24, w: 48, h: 48 }
    const taken: Record<string, boolean> = {}
    const find = () => fieldModule(s, "player", region, () => true, lab.origin, "crude-oil", 1, "pumpjack", (params) => generatedModule("pumpjack-field", params), taken)
    const first = find()
    assert(wellCount(first) === 2, `a field of two wells (${wellCount(first)})`)
    moduleWells([first!.def], taken)
    assert(find() === undefined, "its wells are taken by the planned field: no second field there")
  })

  test("M7c.9: wells next to a structure in the field's box are left out until the box is clear", () => {
    // Seed 11, minute 995: a second crude provider's field box took in the poles and pumpjack of a one-well field next
    // to it ("no room at its fixed spot: structure at -442,-169", 8 plans in a row).
    const lab = createLab(24)
    const s = lab.surface
    for (const w of [at(lab, 0.5, 0.5), at(lab, 0.5, 6.5)]) s.create_entity({ name: "crude-oil", position: w, amount: 300000 })
    const region = { x: math.floor(lab.origin.x) - 24, y: math.floor(lab.origin.y) - 24, w: 48, h: 48 }
    const find = (avoid?: Rect[]) => fieldModule(s, "player", region, () => true, lab.origin, "crude-oil", 1, "pumpjack", (params) => generatedModule("pumpjack-field", params), undefined, avoid)
    assert(wellCount(find()) === 2, `a field of two wells (${wellCount(find())})`)
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    // A planned module over the box's south edge: the south well goes.
    const south = find([{ x: ox - 6, y: oy + 9, w: 4, h: 4 }])
    assert(wellCount(south) === 1 && south!.at.y + south!.def.footprint.h <= oy + 9, `the box ends above the module (${wellCount(south)} wells)`)
    // A pole (another force's structure counts too) at the box's south-east corner.
    const pole = s.create_entity({ name: "small-electric-pole", position: at(lab, 3.5, 9.5), force: "player" })!
    const f = find()
    assert(wellCount(f) === 1, `the well next to the pole is left out (${wellCount(f)})`)
    assert(f!.at.y + f!.def.footprint.h <= oy + 9, "the box ends above the pole")
    pole.destroy()
  })

  test("B156: a layout claim in the field's box is treated like a cliff, not left for placeFixed", () => {
    // Seed 11, minute ~1166: module n705 (a second crude provider) failed at its fixed spot with "occupied at
    // 1390,-522" while no entity stood there. `occupied` is a planner claim (a port reservation, a route or another
    // module's interaction tile), and `placeFixed` rejects the whole plan at the first claimed tile. The field must
    // shrink away from claims the way it does from cliffs.
    const lab = createLab(24)
    const s = lab.surface
    for (const w of [at(lab, -6.5, 0.5), at(lab, 0.5, 0.5)]) s.create_entity({ name: "crude-oil", position: w, amount: 300000 })
    const region = { x: math.floor(lab.origin.x) - 24, y: math.floor(lab.origin.y) - 24, w: 48, h: 48 }
    const claimedTile = { x: math.floor(lab.origin.x) - 6, y: math.floor(lab.origin.y) }
    const claimed = (x: number, y: number): boolean => x === claimedTile.x && y === claimedTile.y
    const find = (c?: (this: void, x: number, y: number) => boolean) => fieldModule(s, "player", region, () => true, lab.origin, "crude-oil", 1, "pumpjack", (params) => generatedModule("pumpjack-field", params), undefined, [], c)
    assert(wellCount(find()) === 2, "without the claim both wells are in the field")
    const f = find(claimed)
    assert(wellCount(f) === 1, `the well next to the claim is left out (${wellCount(f)})`)
    assert(f!.at.x > claimedTile.x, `the box starts east of the claim (${f!.at.x} > ${claimedTile.x})`)
  })

  test("B156: a goal's second crude provider does not lay a field over the first field's box", () => {
    // `takenWells` excludes the first field's wells, not its box: a second provider could reuse a well the first
    // field's generator left out, and its fixed box then overlapped the first field's `m:` claim. A goal must pass its
    // earlier field boxes as avoid rects too (as `planGoal` now does).
    const lab = createLab(24)
    const s = lab.surface
    for (const w of [at(lab, 0.5, 0.5), at(lab, 0.5, 6.5)]) s.create_entity({ name: "crude-oil", position: w, amount: 300000 })
    const region = { x: math.floor(lab.origin.x) - 24, y: math.floor(lab.origin.y) - 24, w: 48, h: 48 }
    const find = (taken?: Record<string, boolean>, avoid?: Rect[]) => fieldModule(s, "player", region, () => true, lab.origin, "crude-oil", 1, "pumpjack", (params) => generatedModule("pumpjack-field", params), taken, avoid)
    const first = find()
    assert(wellCount(first) === 2, "the first field takes both wells")
    const firstRect: Rect = { x: first!.at.x, y: first!.at.y, w: first!.def.footprint.w, h: first!.def.footprint.h }
    // Simulate the generator leaving one well out of the first field: the second must not build there.
    const taken = { [`${math.floor(lab.origin.x)},${math.floor(lab.origin.y)}`]: true }
    const second = find(taken, [firstRect])
    assert(second === undefined, "the leftover well is inside the first field's box: no second field there")
  })

  test("B400: a module's reserved margin ring keeps a fixed field box off it", () => {
    // rx9 seed 5387208, g81/g82 (8 plans): a one-well field's box covered the margin ring the faction reserves around
    // the next field's module (`brain.reserved`, `factoryReserveTiles`). Nothing stood there, so `layField` saw no
    // structure, but the plan's view reads the ring as own ground and `placeFixed` failed "structure at -1062,777".
    const lab = createLab(24)
    const s = lab.surface
    for (const w of [at(lab, 0.5, 0.5), at(lab, 0.5, 6.5)]) s.create_entity({ name: "crude-oil", position: w, amount: 300000 })
    const region = { x: math.floor(lab.origin.x) - 24, y: math.floor(lab.origin.y) - 24, w: 48, h: 48 }
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    const name = `b400-${ox}`
    const reserved: Record<number, boolean> = {}
    // The top row of a ring around a module just south of the field: on the field box's last row (oy + 9).
    for (let x = ox - 12; x <= ox + 12; x++) reserved[tkey(x, oy + 9)] = true
    storage.factions[name] = { surface: s.name, brain: { reserved, sites: [] } } as never
    const find = (c?: (this: void, x: number, y: number) => boolean) => fieldModule(s, "player", region, () => true, lab.origin, "crude-oil", 1, "pumpjack", (params) => generatedModule("pumpjack-field", params), undefined, [], c)
    try {
      assert(wellCount(find()) === 2, "without the claims both wells are in the field")
      const f = find(claimBlocked(name, s.name))
      assert(wellCount(f) === 1, `the well next to the reserved ring is left out (${wellCount(f)})`)
      assert(f!.at.y + f!.def.footprint.h <= oy + 9, `the box ends above the ring (${f!.at.y + f!.def.footprint.h} <= ${oy + 9})`)
      assert(!claimBlocked(name, s.name)(ox + 20, oy + 9), "unreserved ground is free")
    } finally {
      delete storage.factions[name]
    }
  })

  test("B400: a fixed-spot failure's tile moves the role's next field choice off it", () => {
    // The same goal retried the same fixed spot 4 times, and the next goal for the role 4 more. The factory records the
    // blocking tile as a bad build for the role (B144) and passes its rects to `fieldModule`.
    const lab = createLab(24)
    const s = lab.surface
    const wells = [at(lab, 0.5, 0.5), at(lab, 0.5, 6.5)]
    for (const w of wells) s.create_entity({ name: "crude-oil", position: w, amount: 300000 })
    const region = { x: math.floor(lab.origin.x) - 24, y: math.floor(lab.origin.y) - 24, w: 48, h: 48 }
    const find = (avoid: Rect[]) => fieldModule(s, "player", region, () => true, lab.origin, "crude-oil", 1, "pumpjack", (params) => generatedModule("pumpjack-field", params), undefined, avoid)
    const first = find([])
    assert(wellCount(first) === 2, "both wells at first")
    const host: BadBuildHost = {}
    // The first plan failed at the box's south-west corner tile.
    const tile = { x: first!.at.x, y: first!.at.y + first!.def.footprint.h - 1 }
    recordBadBuild(host, ["crude-oil>oil-complex"], [tile], 0, "structure")
    const again = find(badBuildRects(host, ["crude-oil>oil-complex"], 1))
    assert(wellCount(again) === 1, `the well next to the bad tile is left out (${wellCount(again)})`)
    assert(again!.at.y + again!.def.footprint.h <= tile.y - 1, "the new box keeps off the bad tile's square")
    assert(badBuildRects(host, ["another-role"], 1).length === 0, "other roles are unaffected")
  })

  // B297 (`acc11` seed 11): an outpost radar's powered square with none of the searched resource sends the search to the
  // next outpost at once; one with it lets the blocked goal kind plan again.
  test("B297: an outpost square without the resource goes to the next outpost, one with it retries the plan", () => {
    const lab = createLab(16)
    const force = game.create_force(`b297-${lab.origin.x}`)
    const eei = lab.surface.create_entity({ name: "electric-energy-interface", position: at(lab, -4, 0), force })!
    eei.electric_buffer_size = 1e9
    eei.power_production = 1e7
    lab.surface.create_entity({ name: "medium-electric-pole", position: at(lab, -2, 0), force })
    const radar = lab.surface.create_entity({ name: "radar", position: at(lab, 0, 0), force })!
    // D102: the outpost radar explores its whole sector range, so the test clears that range.
    const reach = prototypes.entity["radar"].get_max_distance_of_sector_revealed() ?? 14
    lab.surface.request_to_generate_chunks(radar.position, reach)
    lab.surface.force_generate_chunk_requests()
    const cx = math.floor(radar.position.x / 32)
    const cy = math.floor(radar.position.y / 32)
    const area: [[number, number], [number, number]] = [[(cx - reach) * 32, (cy - reach) * 32], [(cx + reach + 1) * 32, (cy + reach + 1) * 32]]
    for (const e of lab.surface.find_entities_filtered({ area, name: "crude-oil" })) e.destroy()
    const pos = { x: math.floor(radar.position.x), y: math.floor(radar.position.y) }
    const f = { center: { x: -100000, y: -100000 }, explore: { resource: "crude-oil", kind: "production", since: 0, phase: "scan", radar: pos, scanUntil: game.tick + 600, outposts: 1 } } as unknown as FactoryState
    const ctx = (): ExploreCtx => ({ faction: { name: "b297" }, f, config: getConfig(), force, surface: lab.surface, tick: game.tick, entities: { radar: "radar" }, waiting: [] })
    const hooks: ExploreHooks = { busy: () => "test", startRadar: () => "g0" }
    let crude = false
    let known = false
    async(1200)
    on_tick(() => {
      if (f.explore!.phase === "scan") {
        exploreStep(ctx(), hooks)
        return
      }
      if (!crude) {
        assert(f.explore!.phase === "outpost", `no crude: next outpost, not ${f.explore!.phase}`)
        crude = true
        lab.surface.create_entity({ name: "crude-oil", position: at(lab, 8, 8), amount: 300000 })
        f.explore = { resource: "crude-oil", kind: "production", since: 0, phase: "scan", radar: pos, scanUntil: game.tick + 600, outposts: 2 }
        return
      }
      if (!known) {
        assert(f.explore!.phase === "retry", `crude in the square: retry, not ${f.explore!.phase}`)
        // B521: the same crude on ground scanned before this outpost, while the design still asks for a new source.
        known = true
        f.explore = { resource: "crude-oil", kind: "production", since: 0, phase: "scan", radar: pos, scanUntil: game.tick + 600, outposts: 3, wanted: true }
        return
      }
      assert(f.explore!.phase === "outpost", `B521: crude on known ground only: next outpost, not ${f.explore!.phase}`)
      done()
      return false
    })
  })
  test("B309: an outpost goal that could not start advances no arm", () => {
    const force = game.create_force("b309")
    force.recipes["radar"].enabled = true
    const f = { center: { x: 0, y: 0 }, goals: [], explore: { resource: "crude-oil", kind: "production", since: 0, phase: "outpost", outposts: 0 } } as unknown as FactoryState
    const ctx = (): ExploreCtx => ({ faction: { name: "b309" }, f, config: getConfig(), force, surface: game.surfaces[1], tick: game.tick, entities: { radar: "radar" }, waiting: [] })
    let next: string | undefined = undefined
    const roles: string[] = []
    const hooks: ExploreHooks = { busy: () => undefined, startRadar: (role) => { roles.push(role); return next } }
    // P73: an outpost's ground is generated and its walk checked (over ticks) before the goal is offered; step until it is.
    async(36000)
    let checked = false
    on_tick(() => {
      if (roles.length < 2) {
        exploreStep(ctx(), hooks)
        return
      }
      if (!checked) {
        checked = true
        assert(f.explore!.outposts === 0 && f.explore!.goal === undefined, `declined: no outpost counted (${f.explore!.outposts})`)
        assert(roles[0] === roles[1], `declined: the same outpost is tried again (${roles.join(",")})`)
        next = "g7"
        exploreStep(ctx(), hooks)
        assert(f.explore!.outposts === 1 && f.explore!.goal === "g7", `started: one outpost, its own goal (${f.explore!.outposts}, ${f.explore!.goal})`)
        assert(f.arms!.steps[0] === 1, `started: arm N advanced once (${f.arms!.steps.join(",")})`)
        game.merge_forces("b309", "neutral")
        done()
        return false
      }
    })
  })
})
