import { LuaEntity, LuaForce, LuaSurface } from "factorio:runtime"
import { clearConfigOverrides, setConfigOverride } from "../config"
import { moduleId, connectionId } from "../shared/ids"
import { addClearJob, addStockpile, createFaction, destroyFaction } from "../jobs/faction"
import { hold, release } from "../jobs/held"
import { prototypeFacts } from "../modules/prototype-facts"
import { generatedModule } from "../modules/library"
import { ModuleDef } from "../modules/types"
import { moduleEntities, routeEntities } from "../planner/build-list"
import { beltTiers, decideOverflow, availableTiers } from "../planner/capacity"
import { buildGraph } from "../planner/graph"
import { FREE, Rect, TerrainView, tkey, WATER } from "../planner/grid"
import { fillReachTiles } from "../character/cliffs"
import { commitModule, findModule, LayoutState, newLayout, PlacedModule } from "../planner/layout"
import { newRoutingJob, PlanRequest, runJob } from "../planner/plan"
import { selectPolicy } from "../planner/policy"
import { canBlast, canFill, claimView, cutOff, getPlannerEntry, islands as islandsOf, itemSourced, obstaclesUnder, PlannerEntry, removePlan, stampLayout, startBuild, startPlan } from "../planner/runtime"
import { landCutOff, deleteTerrain, ISLAND_LOOK_TICKS, ISLAND_RETRY_TICKS, ISLAND_SCAN_TICKS, learnIsland, newTerrain, requestArea, scanChunk, stepTerrain, terrainView } from "../planner/terrain"
import { setAiProfiler } from "../profiling"
import { at, createLab } from "./lab"
import { labForce } from "./module-lab"
import { feed, feeders, followRoute, layoutBill, layoutProblems, m4Modules, powerModules, writeRender } from "./route-lab"

// M4b acceptance (SPEC §8): the router connects 5 modules in a lab (no crossings through footprints, every route
// arriving at the right port from the right side, and the factory runs), the early-compact LayoutPolicy places and
// routes them on real generated terrain (cliffs, water, trees, pre-placed structures; ≥ 4 of 5 seeds), the crew build
// one routed plan from a stockpile, and a deliberately undersized belt caps throughput as the capacity math says.

const SPEED = 100
const SEEDS = [123456, 987654, 555555, 31337, 2718281]

function surfaceFor(seed: number, name = `m4b-${seed}`): LuaSurface {
  const existing: LuaSurface | undefined = game.surfaces[name]
  if (existing !== undefined) return existing
  // Default Nauvis generation (cliffs, water, trees, starting area at the origin) with no enemy bases (D6).
  return game.create_surface(name, { seed, autoplace_controls: { "enemy-base": { frequency: 0, size: 0, richness: 0 } } } as never)
}

/** The red-only technology with the most units, with its prerequisites researched: labs research it during runs. */
function startRedResearch(force: LuaForce): string {
  let best: string | undefined
  let units = -1
  const names: string[] = []
  for (const [n] of pairs(prototypes.technology)) names.push(n as string)
  names.sort()
  for (const n of names) {
    const t = prototypes.technology[n]
    const ing = t.research_unit_ingredients
    if (ing.length !== 1 || ing[0].name !== "automation-science-pack" || t.research_unit_count_formula !== undefined) continue
    if (t.research_unit_count > units) {
      units = t.research_unit_count
      best = n
    }
  }
  const research = (name: string): void => {
    for (const [p] of pairs(prototypes.technology[name].prerequisites)) {
      if (!force.technologies[p as string].researched) {
        research(p as string)
        force.technologies[p as string].researched = true
      }
    }
  }
  research(best!)
  force.cancel_current_research()
  force.add_research(best!)
  return best!
}

function labPacks(surface: LuaSurface, layout: LayoutState): number {
  const m = findModule(layout, moduleId("labs"))!
  let n = 0
  for (const e of surface.find_entities_filtered({ type: "lab", area: { left_top: { x: m.rect.x, y: m.rect.y }, right_bottom: { x: m.rect.x + m.rect.w, y: m.rect.y + m.rect.h } } })) {
    n += e.get_inventory(defines.inventory.lab_input)!.get_item_count("automation-science-pack")
  }
  return n
}

interface PlanRun {
  entry: PlannerEntry
  ticks: number
}

/** Runs the planner (through the mod's on_tick) until the job finishes; logs per-tick planner time. */
function awaitPlan(id: string, tag: string, then: (this: void, run: PlanRun) => void): void {
  const total = helpers.create_profiler(true)
  setAiProfiler(total)
  let ticks = 0
  on_tick(() => {
    const entry = getPlannerEntry(id)!
    ticks++
    if (entry.phase === "scan" || entry.phase === "plan") return
    setAiProfiler(undefined)
    const s = entry.job?.stats
    log(["", `[m4b] ${tag} planned in ${ticks} ticks (scan ${entry.scanTicks}, plan ${entry.planTicks}), work ${s?.work} (placement ${s?.placeWork}, routing ${s?.routeWork}), ${s?.expansions} A* expansions in ${s?.searches} searches, ${s?.ripups} rip-ups, max ${s?.maxStepWork} units/tick; AI time `, total])
    then({ entry, ticks })
    return false
  })
}

function routeNumbers(layout: LayoutState): { tiles: number; ugs: number; routes: number; longest: number } {
  let tiles = 0
  let ugs = 0
  let longest = 0
  let routes = 0
  for (const id of layout.routeOrder) {
    const r = layout.routes[id]
    if (r.external) continue
    routes++
    tiles += r.length
    ugs += r.undergrounds
    longest = math.max(longest, r.length)
  }
  return { tiles, ugs, routes, longest }
}

function failures(entry: PlannerEntry): string {
  const parts: string[] = []
  for (const [k, v] of pairs(entry.job?.failures ?? {})) parts.push(`${k}: ${v}`)
  return parts.join("; ")
}

/** Builds a plan with real entities (script), after clearing trees and rocks; then checks every route in-game. */
function scriptBuild(surface: LuaSurface, entry: PlannerEntry): string[] {
  const layout = entry.job!.layout
  for (const e of obstaclesUnder(surface, layout)) e.destroy()
  const problems: string[] = []
  const r = stampLayout(surface, entry.force, layout, false)
  for (const f of r.failed) problems.push(`could not build ${f}`)
  for (const id of layout.routeOrder) {
    const route = layout.routes[id]
    if (route.external) continue
    const p = followRoute(surface, layout, route)
    if (p !== undefined) problems.push(`${id}: ${p}`)
  }
  return problems
}

function siteProblems(surface: LuaSurface, layout: LayoutState): string[] {
  const out: string[] = []
  const steam = findModule(layout, moduleId("steam"))
  if (steam) {
    for (const w of steam.def.anchor?.water ?? []) {
      for (let x = w.x; x < w.x + w.w; x++) {
        for (let y = w.y; y < w.y + w.h; y++) {
          if (!surface.get_tile(steam.origin.x + x, steam.origin.y + y).collides_with("water_tile")) out.push(`steam: anchor ${x},${y} is not water`)
        }
      }
    }
  }
  const mine = findModule(layout, moduleId("outpost"))
  if (mine) {
    for (const a of mine.def.anchor?.miningAreas ?? []) {
      const n = surface.count_entities_filtered({ name: "iron-ore", area: { left_top: { x: mine.origin.x + a.x, y: mine.origin.y + a.y }, right_bottom: { x: mine.origin.x + a.x + a.w, y: mine.origin.y + a.y + a.h } } })
      if (n < 0.5 * a.w * a.h) out.push(`outpost: drill area at ${a.x},${a.y} has ${n} iron tiles`)
    }
  }
  return out
}

let speed = 1

describe("M4b routing", () => {
  before_all(() => {
    speed = game.speed
    game.speed = SPEED
  })
  after_all(() => {
    game.speed = speed
    // Leftover factions keep planning (and slow every later test in the shard).
    for (const name of [...storage.factionOrder]) destroyFaction(name)
  })
  before_each(() => {
    for (const name of [...storage.factionOrder]) destroyFaction(name)
    clearConfigOverrides()
    // The default budgets (settings.ts), pinned so the logged per-tick costs are at the defaults.
    setConfigOverride("plannerWorkPerTick", 100)
    setConfigOverride("terrainChunksPerTick", 2)
  })

  test("routing lab: 5 modules placed and routed, no crossings, right port sides, and red science reaches the labs", () => {
    const lab = createLab(80)
    const force = labForce()
    const s = lab.surface
    for (let x = 30; x < 48; x++) for (let y = -72; y < -50; y++) s.create_entity({ name: "iron-ore", position: at(lab, x + 0.5, y + 0.5), amount: 100000 })
    const set = m4Modules(false)
    const region: Rect = { x: lab.origin.x - 76, y: lab.origin.y - 76, w: 152, h: 152 }
    const request: PlanRequest = { modules: set.modules, connections: set.connections, center: { x: lab.origin.x, y: lab.origin.y }, region }
    if (getPlannerEntry("lab") !== undefined) removePlan("lab")
    startPlan({ id: "lab", surface: s.name, force: force.name, request })
    async(60 * 60 * 20)
    awaitPlan("lab", "lab", ({ entry }) => {
      assert(entry.phase === "done", `plan failed: ${failures(entry)}`)
      const layout = entry.job!.layout
      const t = storage.terrains![entry.terrain]
      const problems = layoutProblems(layout, terrainView(t))
      assert(problems.length === 0, problems.join("; "))
      const built = scriptBuild(s, entry)
      assert(built.length === 0, built.join("; "))
      const n = routeNumbers(layout)
      log(`[m4b] lab: ${n.routes} routes, ${n.tiles} belt tiles (longest ${n.longest}), ${n.ugs} undergrounds; modules ${layout.modules.map((m) => `${m.id}@${m.origin.x - lab.origin.x},${m.origin.y - lab.origin.y} r${m.transform.rot}${m.transform.mirror ? "m" : ""}`).join(" ")}`)
      writeRender(s, entry, "lab-planned")
      const powered = powerModules(s, force, layout)
      assert(powered.length === 0, powered.join("; "))
      const tech = startRedResearch(force)
      const fs = feeders(s, layout, { coal: 1, "copper-plate": 1.5 })
      let ticks = 0
      const RUN = 60 * 60 * 8
      on_tick(() => {
        feed(fs)
        ticks++
        if (ticks % 3600 === 0) print(`[m4b] lab factory: ${ticks / 3600} game-min`)
        if (ticks < RUN) return
        const progress = force.research_progress
        const packs = labPacks(s, layout)
        log(`[m4b] lab run: after ${RUN / 3600} game-min, ${tech} progress ${progress}, ${packs} red packs in the labs`)
        writeRender(s, entry, "lab-running")
        assert(progress > 0 || packs > 0, "no red science reached the labs")
        done()
        return false
      })
    })
  })

  for (const seed of SEEDS) {
    test(`real terrain [slow]: seed ${seed}: 6 modules placed and routed around water, cliffs, trees and structures`, () => {
      const surface = surfaceFor(seed)
      const center = { x: 0, y: 0 }
      surface.request_to_generate_chunks(center, 5)
      surface.force_generate_chunk_requests()
      const faction = createFaction(`m4b-${seed}`, { surface: surface.name })
      // Pre-placed structures: some of the faction's own (existing production) and another force's.
      const own: [string, number, number][] = [
        ["stone-furnace", 2, 2],
        ["stone-furnace", 5, 2],
        ["wooden-chest", 3, -3],
        ["burner-mining-drill", -4, 4],
      ]
      for (const [name, x, y] of own) {
        const p = surface.find_non_colliding_position(name, { x, y }, 10, 1)
        if (p) surface.create_entity({ name, position: p, force: faction.force })
      }
      for (let i = 0; i < 6; i++) {
        const p = surface.find_non_colliding_position("stone-wall", { x: -12 + i, y: -10 }, 6, 1)
        if (p) surface.create_entity({ name: "stone-wall", position: p, force: faction.force })
      }
      const other = game.forces["m4b-other"] ?? game.create_force("m4b-other")
      for (const [x, y] of [[14, -6], [15, -6], [-15, 12]]) {
        const p = surface.find_non_colliding_position("iron-chest", { x, y }, 8, 1)
        if (p) surface.create_entity({ name: "iron-chest", position: p, force: other })
      }
      const set = m4Modules(true)
      const region: Rect = { x: -112, y: -112, w: 224, h: 224 }
      const id = `seed-${seed}`
      if (getPlannerEntry(id) !== undefined) removePlan(id)
      startPlan({ id, surface: surface.name, force: faction.force, faction: faction.name, request: { modules: set.modules, connections: set.connections, center, region } })
      async(60 * 60 * 20)
      awaitPlan(id, `seed ${seed}`, ({ entry, ticks }) => {
        // Terrain fingerprint: tells a planner difference from a terrain difference between runs.
        const view = terrainView(storage.terrains![entry.terrain])
        let hash = 0
        for (let x = region.x; x < region.x + region.w; x++) {
          for (let y = region.y; y < region.y + region.h; y++) {
            const b = view.block(x, y)
            const o = view.ore(x, y)
            if (b !== 0 || o !== undefined) hash = (hash * 31 + (x - region.x) * 7 + (y - region.y) * 13 + b * 101 + (o !== undefined ? string.len(o) : 0)) % 1000000007
          }
        }
        log(`[m4b] seed ${seed}: terrain hash ${hash}`)
        const result: string[] = []
        if (entry.phase !== "done") result.push(`plan failed: ${failures(entry)}`)
        else {
          const layout = entry.job!.layout
          for (const p of layoutProblems(layout, terrainView(storage.terrains![entry.terrain]))) result.push(p)
          for (const p of siteProblems(surface, layout)) result.push(p)
          let trees = 0
          for (const e of obstaclesUnder(surface, layout)) if (e.valid) trees++
          for (const p of scriptBuild(surface, entry)) result.push(p)
          const n = routeNumbers(layout)
          log(`[m4b] seed ${seed}: ${n.routes} routes, ${n.tiles} belt tiles (longest ${n.longest}), ${n.ugs} undergrounds, ${trees} trees/rocks cleared, ${ticks} ticks; modules ${layout.modules.map((m) => `${m.id}@${m.origin.x},${m.origin.y} r${m.transform.rot}${m.transform.mirror ? "m" : ""}`).join(" ")}`)
        }
        writeRender(surface, entry, `seed-${seed}`)
        storage.testScratch ??= {}
        const scratch = (storage.testScratch.m4seeds ??= {}) as Record<string, string>
        scratch[tostring(seed)] = result.length === 0 ? "valid" : result.join("; ")
        log(`[m4b] seed ${seed}: ${result.length === 0 ? "VALID" : "INVALID: " + result.join("; ")}`)
        destroyFaction(faction.name)
        done()
      })
    })
  }

  test("real terrain [slow]: valid on at least 4 of 5 seeds", () => {
    const scratch = (storage.testScratch?.m4seeds ?? {}) as Record<string, string>
    let valid = 0
    const bad: string[] = []
    for (const seed of SEEDS) {
      if (scratch[tostring(seed)] === "valid") valid++
      else bad.push(`${seed}: ${scratch[tostring(seed)] ?? "not run"}`)
    }
    log(`[m4b] real terrain: ${valid}/${SEEDS.length} seeds valid`)
    assert(valid >= 4, `only ${valid} of ${SEEDS.length} seeds valid: ${bad.join(" | ")}`)
  })

  test("crew-built [slow]: the crew build a routed real-terrain plan from a stockpile, and it runs", () => {
    // Its own copy of the first seed's map (the seed test built at its origin with script).
    const seed = SEEDS[0]
    const surface = surfaceFor(seed, `m4b-crew-${seed}`)
    const base = { x: 0, y: 0 }
    surface.request_to_generate_chunks(base, 5)
    surface.force_generate_chunk_requests()
    const faction = createFaction(`m4b-crew`, { surface: surface.name, position: base, crew: 2 })
    const set = m4Modules(true)
    const region: Rect = { x: base.x - 112, y: base.y - 112, w: 224, h: 224 }
    if (getPlannerEntry("crew") !== undefined) removePlan("crew")
    startPlan({ id: "crew", surface: surface.name, force: faction.force, faction: faction.name, request: { modules: set.modules, connections: set.connections, center: base, region } })
    async(60 * 60 * 120)
    awaitPlan("crew", "crew seed", ({ entry }) => {
      assert(entry.phase === "done", `plan failed: ${failures(entry)}`)
      const layout = entry.job!.layout
      const specs = [...moduleEntities(layout), ...routeEntities(layout)]
      const bill = layoutBill(specs, { coal: 200 })
      // Stockpile chests next to the crew, out of the layout.
      const remaining = { ...bill }
      for (let i = 0; i < 12; i++) {
        let any = false
        for (const [k, v] of pairs(remaining)) if (v > 0 && k !== undefined) any = true
        if (!any) break
        const p = surface.find_non_colliding_position("iron-chest", { x: base.x - 30 + i, y: base.y + 40 }, 30, 1)!
        const chest = surface.create_entity({ name: "iron-chest", position: p, force: faction.force })!
        for (const [item, n] of pairs(remaining)) {
          if (n <= 0) continue
          const put = chest.insert({ name: item as string, count: n })
          remaining[item as string] = n - put
        }
        addStockpile(faction, chest)
      }
      // Obstacles on the plan: a few trees on the longest route's tiles, which the crew must clear before building.
      let longest = layout.routes[layout.routeOrder[0]]
      for (const id of layout.routeOrder) if (layout.routes[id].length > longest.length) longest = layout.routes[id]
      for (const i of [3, 8, 13]) {
        const st = longest.steps[math.min(i, longest.steps.length - 1)]
        surface.create_entity({ name: "tree-01", position: { x: st.x + 0.5, y: st.y + 0.5 } })
      }
      const build = startBuild(entry, { fuel: { item: "coal", count: 5 } })
      log(`[m4b] crew: ${specs.length} entities to build, ${build.clearJobs.length} trees/rocks to clear`)
      const startTick = game.tick
      on_tick(() => {
        if (entry.build!.phase !== "done") return
        const ticks = game.tick - startTick
        const r = entry.build!
        let ghosts = 0
        for (const m of layout.modules) ghosts += surface.count_entities_filtered({ type: "entity-ghost", force: faction.force, area: { left_top: { x: m.rect.x, y: m.rect.y }, right_bottom: { x: m.rect.x + m.rect.w, y: m.rect.y + m.rect.h } } })
        log(`[m4b] crew: built in ${ticks} ticks (${string.format("%.1f", ticks / 3600)} game-min), ${r.placeJobs.length} place jobs, ${ghosts} ghosts left in modules, problems: ${r.failed.join("; ")}`)
        writeRender(surface, entry, "crew-built")
        const problems: string[] = []
        for (const id of layout.routeOrder) {
          const route = layout.routes[id]
          if (route.external) continue
          const p = followRoute(surface, layout, route)
          if (p !== undefined) problems.push(`${id}: ${p}`)
        }
        assert(ghosts === 0 && problems.length === 0, `not built: ${ghosts} ghosts; ${problems.join("; ")}`)
        const force = game.forces[faction.force]
        for (const [, recipe] of pairs(force.recipes)) recipe.enabled = true
        const powered = powerModules(surface, force, layout)
        assert(powered.length === 0, powered.join("; "))
        const tech = startRedResearch(force)
        const fs = feeders(surface, layout, { coal: 1, "copper-plate": 1.5 })
        let ticksRun = 0
        const RUN = 60 * 60 * 8
        on_tick(() => {
          feed(fs)
          // A heartbeat on stdout: the test CLI kills Factorio after a stretch with no output.
          if (++ticksRun % 3600 === 0) print(`[m4b] crew-built factory: ${ticksRun / 3600} game-min`)
          if (ticksRun < RUN) return
          const progress = force.research_progress
          const packs = labPacks(surface, layout)
          log(`[m4b] crew-built run: ${tech} progress ${progress}, ${packs} red packs in the labs`)
          writeRender(surface, entry, "crew-running")
          destroyFaction(faction.name)
          assert(progress > 0 || packs > 0, "no red science reached the labs")
          done()
          return false
        })
        return false
      })
    })
  })

  test("undersized belt: a 20/s flow on a yellow route measures ≤ 15/s; the overflow decision upgrades it and it carries 20/s", () => {
    const lab = createLab(40)
    const force = labForce()
    force.technologies["logistics-2"].researched = true
    const s = lab.surface
    // A pond between source and sink.
    const tiles = []
    for (let x = -4; x < 4; x++) for (let y = -6; y < 6; y++) tiles.push({ name: "water", position: at(lab, x, y) })
    s.set_tiles(tiles)
    const beltBox = (id: string, kind: "belt-in" | "belt-out", rate: number): ModuleDef => ({
      id,
      source: "generated",
      footprint: { w: 1, h: 1 },
      entities: [{ name: "transport-belt", x: 0.5, y: 0.5, dir: 4 }],
      ports: [{ id: kind === "belt-out" ? "out" : "in", kind, pos: { x: 0.5, y: 0.5 }, dir: 4, item: "iron-plate" }],
      recipes: [],
      machines: [],
      rates: kind === "belt-out" ? { inputs: [], outputs: [{ item: "iron-plate", perSecond: rate }] } : { inputs: [{ item: "iron-plate", perSecond: rate }], outputs: [] },
      requiresTech: [],
      rotatable: true,
      mirrorable: true,
    })
    const layout = newLayout()
    const place = (def: ModuleDef, x: number, y: number): PlacedModule => {
      const m: PlacedModule = { id: moduleId(def.id), canonical: def, def, transform: { rot: 0, mirror: false }, origin: { x, y }, rect: { x, y, w: 1, h: 1 } }
      commitModule(layout, m, prototypeFacts, 0)
      return m
    }
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    place(beltBox("src", "belt-out", 20), ox - 20, oy)
    place(beltBox("dst", "belt-in", 20), ox + 20, oy)
    const terrain = newTerrain("m4b-undersized", s.name, force.name)
    requestArea(terrain, { x: ox - 40, y: oy - 40, w: 80, h: 80 })
    while (stepTerrain(terrain, 100) > 0) {
      // synchronous scan for the test
    }
    const tiersList = beltTiers(prototypeFacts)
    const policy = selectPolicy("early-compact", {})
    const request: PlanRequest = { modules: [], connections: [{ id: connectionId("flow"), from: { module: moduleId("src"), port: "out" }, to: { module: moduleId("dst"), port: "in" } }], center: { x: ox, y: oy }, region: { x: ox - 40, y: oy - 40, w: 80, h: 80 } }
    const job = runJob(newRoutingJob(request, tiersList[0], layout), terrainView(terrain), prototypeFacts, policy)
    assert(job.phase === "done", "routed")
    const g = buildGraph(layout, policy, { tiers: tiersList, researched: { "logistics-2": true } })
    const edge = g.physical.edges[0]
    log(`[m4b] undersized: planned ${edge.plannedRate}/s, capacity ${edge.capacity.capacity}/s, usable ${edge.capacity.usable}/s, decision ${serpent.line(edge.decision)}; route ${edge.length} tiles, ${edge.undergrounds} undergrounds`)
    assert(!edge.capacity.ok && edge.capacity.limitedBy === "belt", "flagged as over capacity")
    assert(edge.decision.action === "upgrade-tier", `decision ${edge.decision.action}`)
    const without = decideOverflow({ demand: 20, edge: { tier: tiersList[0], lanes: 2, utilization: 0.99 }, available: availableTiers(tiersList, {}), order: policy.overflow.order, maxParallel: 2 })
    assert(without.action === "parallel-route", "without logistics-2: parallel routes")
    let built = stampLayout(s, force.name, layout, false)
    assert(built.failed.length === 0, built.failed.join("; "))
    const dstPos = { x: ox + 20.5, y: oy + 0.5 }
    const measure = (ticks: number, then: (this: void, rate: number) => void): void => {
      let n = 0
      let t = 0
      const srcBelt = (): LuaEntity => s.find_entities_filtered({ position: { x: ox - 19.5, y: oy + 0.5 }, type: "transport-belt" })[0]
      const dstBelt = (): LuaEntity => s.find_entities_filtered({ position: dstPos, type: "transport-belt" })[0]
      const sb = srcBelt()
      const db = dstBelt()
      const fs = [{ item: "iron-plate", lines: [sb.get_transport_line(1), sb.get_transport_line(2)], perTick: 25 / 60, credit: 0, next: 0 }]
      on_tick(() => {
        feed(fs)
        t++
        for (const i of [1, 2]) {
          const line = db.get_transport_line(i)
          if (t > 3600) n += line.get_item_count()
          line.clear()
        }
        if (t < 3600 + ticks) return
        then((n / ticks) * 60)
        return false
      })
    }
    async(60 * 60 * 5)
    measure(60 * 60, (yellow) => {
      log(`[m4b] undersized: yellow route measured ${string.format("%.2f", yellow)}/s for 20/s planned (capacity 15/s)`)
      assert(yellow <= 15.05 && yellow >= 14, `yellow carried ${yellow}/s`)
      // Act on the decision: rebuild the route (and the end belts) with the upgraded tier.
      const fast = tiersList.filter((t) => t.belt === (edge.decision as { belt: string }).belt)[0]
      for (const e of built.entities) if (e.valid) e.destroy()
      for (const id of layout.routeOrder) {
        const r = layout.routes[id]
        r.belt = fast.belt
        r.underground = fast.underground
        r.splitter = fast.splitter
      }
      for (const m of layout.modules) m.def = { ...m.def, entities: m.def.entities.map((e) => ({ ...e, name: fast.belt })) }
      built = stampLayout(s, force.name, layout, false)
      assert(built.failed.length === 0, built.failed.join("; "))
      measure(60 * 60, (red) => {
        log(`[m4b] undersized: after upgrade to ${fast.belt} measured ${string.format("%.2f", red)}/s`)
        assert(red >= 19.5, `upgraded route carried ${red}/s`)
        done()
      })
    })
  })

  // M7d (D83, proposed): an obstacle across the whole lab between a source and its sink. Without the item that removes
  // it no route exists; once the faction can make it, the plan crosses, the build removes what is in the way and the
  // crew lays the belt.
  const crossWall = (tag: string, wall: (s: LuaSurface, ox: number, oy: number) => void, recipe: string, item: string, kind: "blast" | "fill"): void => {
    const lab = createLab(60)
    const s = lab.surface
    const faction = createFaction(`d83-${tag}-${game.tick}`, { position: at(lab, -30, 30), crew: 1 })
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    wall(s, ox, oy)
    const box = (id: string, k: "belt-in" | "belt-out"): ModuleDef => ({
      id,
      source: "generated",
      footprint: { w: 1, h: 1 },
      entities: [],
      ports: [{ id: k === "belt-out" ? "out" : "in", kind: k, pos: { x: 0.5, y: 0.5 }, dir: 4, item: "iron-plate" }],
      recipes: [],
      machines: [],
      rates: { inputs: [], outputs: [] },
      requiresTech: [],
      rotatable: false,
      mirrorable: false,
    })
    const layout = newLayout()
    const put = (def: ModuleDef, x: number, y: number): void => {
      commitModule(layout, { id: moduleId(def.id), canonical: def, def, transform: { rot: 0, mirror: false }, origin: { x, y }, rect: { x, y, w: 1, h: 1 } } as PlacedModule, prototypeFacts, 0)
    }
    put(box("a", "belt-out"), ox - 20, oy - 20)
    put(box("b", "belt-in"), ox + 20, oy - 20)
    const request: PlanRequest = {
      modules: [],
      connections: [{ id: connectionId("c"), from: { module: moduleId("a"), port: "out" }, to: { module: moduleId("b"), port: "in" } }],
      center: { x: ox, y: oy },
      region: { x: ox - 58, y: oy - 58, w: 116, h: 116 },
    }
    storage.factories ??= {}
    storage.factories[faction.name] = { layout } as never
    const plan = (id: string): void => {
      if (getPlannerEntry(id) !== undefined) removePlan(id)
      startPlan({ id, surface: s.name, force: faction.force, faction: faction.name, request, maxUnderground: 1, baseFaction: faction.name })
    }
    plan(`d83-${tag}-a`)
    async(60 * 60 * 20)
    let stage = "without"
    let chest: LuaEntity | undefined
    on_tick(() => {
      if (stage === "without") {
        const e = getPlannerEntry(`d83-${tag}-a`)!
        if (e.phase === "scan" || e.phase === "plan") return
        assert(e.phase === "failed", `without ${item} the obstacle blocks every route`)
        game.forces[faction.force].recipes[recipe].enabled = true
        // Audit 31: landfill goes by the same rule; stone can always be dug, explosives come from nowhere here.
        const own = game.forces[faction.force]
        assert(canFill(faction) === (kind !== "blast"), "it fills water once landfill is unlocked")
        assert(itemSourced(faction, own, "landfill") === (kind !== "blast") && !itemSourced(faction, own, "explosives"), "landfill from dug stone; no explosives")
        // B266: the planner takes cliffs only when the blasting item can be had (an unlocked recipe whose explosives
        // nothing makes is not enough); stock it before planning.
        if (kind === "blast") {
          assert(!canBlast(faction), "an unlocked blasting recipe without a source for its ingredients blasts nothing")
          plan(`d83-${tag}-n`)
          stage = "nosource"
          return
        }
        chest = s.create_entity({ name: "iron-chest", position: at(lab, -30, 34), force: faction.force })!
        chest.insert({ name: item, count: 40 })
        addStockpile(faction, chest)
        plan(`d83-${tag}-b`)
        stage = "with"
        return
      }
      if (stage === "nosource") {
        const n = getPlannerEntry(`d83-${tag}-n`)!
        if (n.phase === "scan" || n.phase === "plan") return
        assert(n.phase === "failed", `with ${recipe} unlocked but nothing to make it from, the obstacle still blocks every route`)
        chest = s.create_entity({ name: "iron-chest", position: at(lab, -30, 34), force: faction.force })!
        chest.insert({ name: item, count: 40 })
        addStockpile(faction, chest)
        plan(`d83-${tag}-b`)
        stage = "with"
        return
      }
      const e = getPlannerEntry(`d83-${tag}-b`)!
      if (stage === "with") {
        if (e.phase === "scan" || e.phase === "plan") return
        assert(e.phase === "done", `plan failed with ${item}: ${failures(e)}`)
        const route = e.job!.layout.routes["route:c"]
        log(`[d83] ${tag}: route of ${route.length} tiles across`)
        for (const [it, n] of pairs(layoutBill(routeEntities(e.job!.layout), {}))) chest!.insert({ name: it as string, count: n })
        const build = startBuild(e, {})
        let removals = 0
        for (const id of build.clearJobs) {
          const p = faction.board.jobs[id].payload
          if ((kind === "blast" && p.kind === "clear" && p.blast !== undefined) || (kind === "fill" && p.kind === "fill")) removals++
        }
        log(`[d83] ${tag}: ${removals} ${kind} job(s) of ${build.clearJobs.length}`)
        assert(removals >= 1 && removals <= 40, `the build removes what is on the route (${removals} ${kind} jobs of ${build.clearJobs.length})`)
        stage = "build"
        return
      }
      if (e.build!.phase !== "done") return
      // The stub modules have no entities, so the belt cannot be followed into them: every route tile holds its belt.
      const route = e.job!.layout.routes["route:c"]
      let missing = 0
      for (const st of route.steps) if (s.count_entities_filtered({ position: { x: st.x + 0.5, y: st.y + 0.5 }, force: faction.force, type: ["transport-belt", "underground-belt"] }) === 0) missing++
      if (missing > 0) {
        const js: string[] = []
        for (const id of e.build!.clearJobs) js.push(`${id}:${faction.board.jobs[id]?.status}/${faction.board.jobs[id]?.reason}`)
        const ts: string[] = []
        for (const st of route.steps) ts.push(`${st.x - math.floor(lab.origin.x)},${st.y - math.floor(lab.origin.y)}=${s.get_tile(st.x, st.y).name}/${s.count_entities_filtered({ position: { x: st.x + 0.5, y: st.y + 0.5 } })}`)
        log(`[d83] ${tag}: jobs ${js.join(" ")}; tiles ${ts.join(" ")}; place jobs ${e.build!.placeJobs.length}`)
      }
      assert(missing === 0, `${missing} of ${route.steps.length} route tiles have no belt; problems ${e.build!.failed.join("; ")}`)
      destroyFaction(faction.name)
      delete storage.factories![faction.name]
      done()
      return false
    })
  }

  test("D83: a route through a cliff wall is planned once cliff explosives can be made, and the crew blasts and builds it", () => {
    crossWall("cliff", (s, ox, oy) => {
      for (let y = -160; y <= 160; y += 4) s.create_entity({ name: "cliff", position: { x: ox + 0.5, y: oy + y }, cliff_orientation: "north-to-south" } as never)
    }, "cliff-explosives", "cliff-explosives", "blast")
  })

  test("B591: the new line is laid up to the old one while that still works; then the old one goes and the last pieces follow", () => {
    const lab = createLab(40)
    const s = lab.surface
    const faction = createFaction(`b591-${game.tick}`, { position: at(lab, -5, 12), crew: 1 })
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    const box = (id: string, k: "belt-in" | "belt-out"): ModuleDef => ({
      id, source: "generated", footprint: { w: 1, h: 1 }, entities: [], recipes: [], machines: [], rates: { inputs: [], outputs: [] }, requiresTech: [], rotatable: false, mirrorable: false,
      ports: [{ id: k === "belt-out" ? "out" : "in", kind: k, pos: { x: 0.5, y: 0.5 }, dir: 4, item: "iron-ore" }],
    })
    const layout = newLayout()
    for (const [def, x] of [[box("a", "belt-out"), ox - 15], [box("b", "belt-in"), ox + 15]] as [ModuleDef, number][]) {
      commitModule(layout, { id: moduleId(def.id), canonical: def, def, transform: { rot: 0, mirror: false }, origin: { x, y: oy }, rect: { x, y: oy, w: 1, h: 1 } } as PlacedModule, prototypeFacts, 0)
    }
    // The old mine's belt comes from the north and turns into the consumer: the layout has given it up already.
    const old: LuaEntity[] = []
    for (let y = -15; y <= 0; y++) old.push(s.create_entity({ name: "transport-belt", position: { x: ox + 14.5, y: oy + y + 0.5 }, direction: y === 0 ? defines.direction.east : defines.direction.south, force: faction.force })!)
    hold(faction, "old", ["b.in"], old.map((e) => addClearJob(faction, e)))
    storage.factories ??= {}
    storage.factories[faction.name] = { layout } as never
    const connections = [{ id: connectionId("c"), from: { module: moduleId("a"), port: "out" }, to: { module: moduleId("b"), port: "in" } }]
    startPlan({ id: faction.name, surface: s.name, force: faction.force, faction: faction.name, request: { modules: [], connections, center: { x: ox, y: oy }, region: { x: ox - 38, y: oy - 38, w: 76, h: 76 } }, baseFaction: faction.name })
    async(60 * 60 * 10)
    let released = false
    on_tick(() => {
      const e = getPlannerEntry(faction.name)!
      if (e.phase === "scan" || e.phase === "plan") return
      assert(e.phase === "done", `the plan may use the old line's ground: ${failures(e)}`)
      const steps = e.job!.layout.routes["route:c"].steps
      const mine: Record<number, boolean> = {}
      for (const x of old) if (x.valid) mine[x.unit_number!] = true
      const standing = steps.filter((st) => s.find_entities_filtered({ position: { x: st.x + 0.5, y: st.y + 0.5 }, force: faction.force, type: ["transport-belt", "underground-belt"] }).some((x) => mine[x.unit_number!] !== true)).length
      if (e.build === undefined) {
        const chest = s.create_entity({ name: "iron-chest", position: at(lab, -3, 12), force: faction.force })!
        for (const [it, n] of pairs(layoutBill(routeEntities(e.job!.layout), {}))) chest.insert({ name: it as string, count: n })
        addStockpile(faction, chest)
        startBuild(e, {})
        return
      }
      const h = faction.handovers?.[0]
      if (!released) {
        assert(old.every((x) => x.valid && !x.to_be_deconstructed()), "the old line stands until the new one does")
        if (h === undefined || h.ready.length === 0) return
        assert(standing >= steps.length - 3 && standing < steps.length, `the new line stands but for what is in its way (${standing} of ${steps.length})`)
        release(faction, h, "test")
        released = true
        return
      }
      if (e.build.phase !== "done") return
      assert(standing === steps.length, `the whole new line stands (${standing} of ${steps.length}); ${e.build.failed.join("; ")}`)
      destroyFaction(faction.name)
      delete storage.factories![faction.name]
      done()
      return false
    })
  })

  // Bench3 seed 3333: a pole line across a wide lake planned fills 30+ tiles out; each would be an island no member
  // reaches. The planner's view offers water for landfill only within a member's fill reach of known land.
  test("D83: water is fillable only within a member's fill reach of land", () => {
    const lab = createLab(8)
    const faction = createFaction(`d83-reach-${game.tick}`, { position: at(lab, 0, 0), crew: 1 })
    game.forces[faction.force].recipes["landfill"].enabled = true
    const base: TerrainView = {
      block: (x) => (x >= 0 && x < 30 ? WATER : FREE),
      ore: () => undefined,
    }
    const view = claimView(faction.name, lab.surface.name, base)
    const reach = fillReachTiles()
    assert(reach === 7, `fill reach ${reach}`)
    assert((view.clearCost?.(0, 5) ?? 0) > 0, "next to the shore: fillable")
    assert((view.clearCost?.(6, 5) ?? 0) > 0, "7 tiles out: fillable")
    assert((view.clearCost?.(23, 5) ?? 0) > 0, "7 tiles from the far shore: fillable")
    assert((view.clearCost?.(7, 5) ?? 0) === 0 && (view.clearCost?.(15, 5) ?? 0) === 0, "8+ tiles from any land: not fillable")
    game.forces[faction.force].recipes["landfill"].enabled = false
  })

  // B243 (bench4 seed 3333): a pipe hopped a lake by undergrounds onto an island no member could walk to.
  test("B243: land cut off by water reads as water, and island land is no shore for fills", () => {
    const lab = createLab(8)
    const faction = createFaction(`b242-isle-${game.tick}`, { position: at(lab, 0, 0), crew: 1 })
    game.forces[faction.force].recipes["landfill"].enabled = true
    // A 60×60 lake east of x = 0 with a 6×7 island 20 tiles out and a 2×1 islet 3 tiles out.
    const lake = (x: number, y: number): boolean => x >= 0 && x < 60 && y >= -30 && y < 30
    const isle = (x: number, y: number): boolean => (x >= 20 && x < 26 && y >= -3 && y < 4) || (x >= 3 && x < 5 && y === 10)
    const base: TerrainView = {
      block: (x, y) => (lake(x, y) && !isle(x, y) ? WATER : FREE),
      ore: () => undefined,
    }
    const view = claimView(faction.name, lab.surface.name, base)
    assert(view.block(-5, 0) === FREE && view.block(70, 0) === FREE, "mainland on both sides is land")
    assert(view.block(22, 0) === WATER, `the far island reads as water: ${view.block(22, 0)}`)
    assert((view.clearCost?.(22, 0) ?? 0) === 0, "the far island is out of fill reach")
    assert((view.clearCost?.(19, 0) ?? 0) === 0, "water next to the far island: its land is no shore")
    assert(view.block(3, 10) === WATER && (view.clearCost?.(3, 10) ?? 0) === 0, "an islet near the shore is blocked (dry land gets no fill)")
    assert((view.clearCost?.(3, 9) ?? 0) > 0, "real water next to it is fillable")
    assert(islandsOf(base)(-5, 0) === false && islandsOf(base)(22, 0) === true, "islands() directly")
    game.forces[faction.force].recipes["landfill"].enabled = false
  })

  // B448 (seed 1459426): an island of 15,344 tiles read as mainland, and belts planned over it were never built.
  test("B448: a failed walk finds a large island, and later plans read it as water; the mainland stays land", () => {
    const lab = createLab(96)
    const s = lab.surface
    const o = { x: math.floor(lab.origin.x), y: math.floor(lab.origin.y) }
    // A 90×90 island (it holds whole chunks without water) in a moat 4 wide; the hub is west of it.
    const tiles = []
    for (let x = -49; x < 49; x++) for (let y = -49; y < 49; y++) if (x < -45 || x >= 45 || y < -45 || y >= 45) tiles.push({ name: "water", position: { x: o.x + x, y: o.y + y } })
    s.set_tiles(tiles)
    const faction = createFaction(`b448-${game.tick}`, { position: at(lab, -80, 0), crew: 1 })
    const t = newTerrain(`b448-${game.tick}`, s.name, faction.force)
    const hub = { x: o.x - 80, y: o.y }
    const mid = { x: o.x, y: o.y }
    const shore = { x: o.x + 44, y: o.y + 44 }
    assert(learnIsland(t, mid, [hub], 0) === undefined && t.isle === undefined, "unscanned ground is no island")
    assert(t.queue.length > 0, "the unscanned ground is asked for")
    requestArea(t, { x: o.x - 96, y: o.y - 96, w: 192, h: 192 })
    while (stepTerrain(t, 100) > 0) {
      // synchronous scan for the test
    }
    assert(claimView(faction.name, s.name, terrainView(t)).block(mid.x, mid.y) !== WATER, "read as mainland before a walk fails")
    const S = ISLAND_SCAN_TICKS
    const T = S + ISLAND_RETRY_TICKS
    assert(learnIsland(t, mid, [hub], S - 1) === undefined && t.isle === undefined, "not looked at again before the scan had time")
    assert(learnIsland(t, mid, [hub, { x: shore.x, y: shore.y }], S) === undefined && t.isle === undefined, "a member stands on it: something else is in the way")
    assert(learnIsland(t, mid, [hub], T - 1) === undefined && t.isle === undefined, "the same land waits its full time")
    assert(learnIsland(t, hub, [{ x: hub.x + 5, y: hub.y }], T - 1) === undefined && t.isleLooked === T - 1, "ground the hub is on is no island")
    assert(learnIsland(t, mid, [hub], T - 1 + ISLAND_LOOK_TICKS - 1) === undefined && t.isle === undefined, "one look a second")
    // B629: a finished plan asks at once, before anything is placed.
    const far = { x: o.x + 52, y: o.y }
    assert(landCutOff(t, [hub, far], [hub], 7) === undefined && t.isle === undefined, "ground round the moat is one land")
    assert(landCutOff(t, [hub, mid], [mid], 7) === undefined, "a member on it: reachable")
    const bridge = []
    for (let x = -51; x <= -40; x++) bridge.push({ x: o.x + x + 0.5, y: o.y + 0.5 })
    assert(landCutOff(t, [...bridge, mid], [hub], 7) === undefined && t.isle === undefined, "a line that fills the water leads there")
    // B636: from the other bank a piece on the shore is in build reach; water to be filled is no island.
    const wet = { x: o.x + 46.5, y: o.y + 0.5 }
    assert(landCutOff(t, [hub, { x: shore.x + 0.5, y: shore.y + 0.5 }], [hub], 7) === undefined && t.isle === undefined, "a piece within reach of the mainland is built from there")
    assert(landCutOff(t, [wet, { x: wet.x + 1, y: wet.y }], [hub], 7) === undefined && t.isle === undefined, "water to be filled is not judged as land")
    const cut = landCutOff(t, [hub, far, wet, { x: o.x + 45.5, y: o.y + 0.5 }, mid], [hub], 7)
    assert(t.isle !== undefined && !terrainView(t).isle!(o.x + 45, o.y), "water beside the island can still be filled")
    assert(cut?.tiles !== undefined && cut.tiles >= 90 * 90 && cut.x === mid.x && cut.y === mid.y, `the first piece on the island: ${cut?.x},${cut?.y} ${cut?.tiles}`)
    assert(landCutOff(t, [mid], [hub], 7)?.tiles === 0, "remembered")
    t.isle = undefined
    const n = learnIsland(t, mid, [hub], T - 1 + ISLAND_LOOK_TICKS)
    assert(n === 90 * 90, `the island's tiles: ${n}`)
    const view = claimView(faction.name, s.name, terrainView(t))
    assert(view.block(mid.x, mid.y) === WATER && view.block(shore.x, shore.y) === WATER, "the island reads as water, its shore too")
    assert(view.block(hub.x, hub.y) === FREE && view.block(o.x + 52, o.y) === FREE, "the mainland on both sides is land")
    // B514: a route planned before the island was known: its leftover ghosts there are given up, others are not.
    const ghostAt = (x: number, y: number): LuaEntity => s.create_entity({ name: "entity-ghost", inner_name: "transport-belt", position: { x: x + 0.5, y: y + 0.5 }, force: faction.force })!
    const near = ghostAt(hub.x + 3, hub.y)
    const over = ghostAt(mid.x, mid.y)
    assert(cutOff(terrainView(t), [near, over], true), "a ghost on the island is cut off")
    assert(!cutOff(terrainView(t), [near], true), "one on the mainland is not")
    assert(!cutOff(terrainView(t), [near, over], false), "no failed walk: it waits")
    near.destroy()
    over.destroy()
    // The crew fills the moat at one place: the island is forgotten once that chunk is scanned.
    const fill = []
    for (let x = -49; x < -45; x++) fill.push({ name: "landfill", position: { x: o.x + x, y: o.y } })
    s.set_tiles(fill)
    scanChunk(t, s, math.floor((o.x - 47) / 32), math.floor(o.y / 32))
    assert(claimView(faction.name, s.name, terrainView(t)).block(mid.x, mid.y) !== WATER, "joined to the mainland: land again")
    deleteTerrain(t.id)
  })

  // P142 (user, in-session 2026-12-28; B606): a mine was planned across a lake 44 times. Ground nobody looked at between
  // the ore and the base is generated and scanned first; ore behind water no belt can cross is no ore.
  for (const moat of [false, true]) {
    test(`P142: ${moat ? "ore behind a wide moat is left out, so the search for ore goes on" : "the unknown ground between a mine's ore and the base is looked at, then the belt is planned"}`, () => {
      const lab = createLab(144)
      const s = lab.surface
      const faction = createFaction(`p142-${moat ? "moat" : "gap"}-${game.tick}`, { position: at(lab, -120, 12), crew: 1 })
      const ox = math.floor(lab.origin.x)
      const oy = math.floor(lab.origin.y)
      for (let x = 0; x < 24; x++) for (let y = -12; y < 12; y++) s.create_entity({ name: "iron-ore", position: { x: ox + 80 + x + 0.5, y: oy + y + 0.5 }, amount: 5000 })
      if (moat) {
        const tiles = []
        for (let x = 40; x < 144; x++) for (let y = -52; y < 52; y++) if (x < 52 || x >= 132 || y < -40 || y >= 40) tiles.push({ name: "water", position: { x: ox + x, y: oy + y } })
        s.set_tiles(tiles)
      }
      const sink: ModuleDef = {
        id: "b", source: "generated", footprint: { w: 1, h: 1 }, entities: [], recipes: [], machines: [], rates: { inputs: [], outputs: [] }, requiresTech: [], rotatable: false,
        ports: [{ id: "in", kind: "belt-in", pos: { x: 0.5, y: 0.5 }, dir: 12, item: "iron-ore" }],
      } as unknown as ModuleDef
      const layout = newLayout()
      const x = ox - 110
      commitModule(layout, { id: moduleId("b"), canonical: sink, def: sink, transform: { rot: 0, mirror: false }, origin: { x, y: oy }, rect: { x, y: oy, w: 1, h: 1 } } as PlacedModule, prototypeFacts, 0)
      storage.factories ??= {}
      storage.factories[faction.name] = { layout } as never
      const id = `p142-${faction.name}`
      const request: PlanRequest = {
        modules: [{ id: moduleId("mine"), def: generatedModule("mining-outpost", { resource: "iron-ore", rows: 2, sides: 2 }) }],
        connections: [{ id: connectionId("c"), from: { module: moduleId("mine"), port: "out" }, to: { module: moduleId("b"), port: "in" } }],
        center: { x, y: oy },
        region: { x: ox - 140, y: oy - 60, w: 280, h: 120 },
      }
      // The base's surroundings and the ore are known, the ground between them is not.
      const known = { home: { x: ox - 140, y: oy - 60, w: 64, h: 120 }, explored: [{ x: ox + 36, y: oy - 60, w: 108, h: 120 }] }
      const e = startPlan({ id, surface: s.name, force: faction.force, faction: faction.name, baseFaction: faction.name, request, known })
      const t = storage.terrains![e.terrain]!
      const middle = (): boolean => t.chunks[tkey(math.floor((ox - 20) / 32), math.floor(oy / 32))] !== undefined
      async(60 * 60 * 10)
      let before: boolean | undefined
      on_tick(() => {
        if (e.phase === "scan") return
        before ??= middle()
        if (e.phase === "plan") return
        assert(!before, "the ground between was unknown when the plan began")
        if (moat) {
          const f = e.job!.failed?.["module:mine"]
          assert(e.phase === "failed" && f?.kind === "no-patch" && f.what === "iron-ore", `no ore to be had: ${e.phase} ${f?.kind} ${failures(e)}`)
        } else {
          assert(middle(), "it was looked at")
          assert(e.phase === "done", `plan failed: ${failures(e)}`)
          assert(e.job!.layout.routes["route:c"].length > 100, "a belt from the ore to the base")
        }
        removePlan(id)
        delete storage.factories![faction.name]
        destroyFaction(faction.name)
        done()
        return false
      })
    })
  }

  // Water is fillable only within a member's fill reach (7 tiles) of land: a 14-tile river is filled from both shores in.
  test("D83: a route across a 14-tile river (filled in rounds from both shores) is planned once landfill can be made, and the crew fills and builds it", () => {
    crossWall("river", (s, ox, oy) => {
      const tiles = []
      for (let x = -7; x < 7; x++) for (let y = -160; y < 160; y++) tiles.push({ name: "water", position: { x: ox + x, y: oy + y } })
      s.set_tiles(tiles)
    }, "landfill", "landfill", "fill")
  })

  test("D36: a plan without undergrounds compares itself with them in game (river detour), bounded and counted", () => {
    const lab = createLab(60)
    const force = labForce()
    const s = lab.surface
    // A 3-wide river from the north edge down to y = +20: a source west of it, a sink east of it, both near the top.
    const tiles = []
    for (let x = -1; x < 2; x++) for (let y = -60; y < 20; y++) tiles.push({ name: "water", position: at(lab, x, y) })
    s.set_tiles(tiles)
    const box = (id: string, kind: "belt-in" | "belt-out"): ModuleDef => ({
      id,
      source: "generated",
      footprint: { w: 1, h: 1 },
      entities: [],
      ports: [{ id: kind === "belt-out" ? "out" : "in", kind, pos: { x: 0.5, y: 0.5 }, dir: 4, item: "iron-plate" }],
      recipes: [],
      machines: [],
      rates: { inputs: [], outputs: [] },
      requiresTech: [],
      rotatable: false,
      mirrorable: false,
    })
    const a = box("a", "belt-out")
    const b = box("b", "belt-in")
    const layout = newLayout()
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    const put = (def: ModuleDef, x: number, y: number): void => {
      commitModule(layout, { id: moduleId(def.id), canonical: def, def, transform: { rot: 0, mirror: false }, origin: { x, y }, rect: { x, y, w: 1, h: 1 } } as PlacedModule, prototypeFacts, 0)
    }
    put(a, ox - 20, oy - 40)
    put(b, ox + 20, oy - 40)
    const request: PlanRequest = {
      modules: [],
      connections: [{ id: connectionId("c"), from: { module: moduleId("a"), port: "out" }, to: { module: moduleId("b"), port: "in" } }],
      center: { x: ox, y: oy },
      region: { x: ox - 58, y: oy - 58, w: 116, h: 116 },
      compare: { undergrounds: { tiers: beltTiers(prototypeFacts) }, workFactor: 2, minWork: 5000 },
    }
    // Planned on top of a "base" layout holding the two modules (a plan normally takes its faction's), with
    // undergrounds clamped to none (logistics not researched).
    storage.factories ??= {}
    storage.factories["d36-test"] = { layout } as never
    const work0 = storage.work?.total.routerExpansions ?? 0
    if (getPlannerEntry("d36") !== undefined) removePlan("d36")
    startPlan({ id: "d36", surface: s.name, force: force.name, request, maxUnderground: 1, baseFaction: "d36-test" })
    async(60 * 60 * 10)
    on_tick(() => {
      const e = getPlannerEntry("d36")!
      if (e.phase === "scan" || e.phase === "plan") return
      delete storage.factories!["d36-test"]
      assert(e.phase === "done", `plan failed: ${failures(e)}`)
      const route = e.job!.layout.routes["route:c"]
      assert(route.undergrounds === 0, "the plan has no undergrounds")
      const r = (e.job!.compare?.results ?? [])[0]
      assert(r !== undefined && r.status === "done", `comparison: ${serpent.line(r)}`)
      log(`[d36] in game: without undergrounds ${r.base} tiles, with ${r.alt} (saving ${r.saving}); comparison work ${r.work}, plan routing work ${e.job!.stats.routeWork}`)
      // The router's window (24 tiles past the endpoints) bounds the detour this lab can force: ~46 tiles. The ≥ 50 cases
      // and the decision are pinned by T1 (planner-batch, plan-replay); this checks the in-game runtime path.
      assert(r.saving! >= 40, `saving ${r.saving}`)
      assert(r.work <= math.max(5000, 2 * e.job!.stats.routeWork) + 200, `bounded work ${r.work}`)
      assert((storage.work?.total.routerExpansions ?? 0) > work0, "router expansions counted")
      done()
      return false
    })
  })
})
