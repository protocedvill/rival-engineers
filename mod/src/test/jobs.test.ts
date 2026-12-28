import { newLayout } from "../planner/layout"
import { routeId } from "../shared/ids"
import { tkey } from "../planner/grid"
import { LuaEntity, LuaProfiler, MapPosition } from "factorio:runtime"
import { clearConfigOverrides, getConfig, setConfigOverride } from "../config"
import { Board, CLAIM_LOG_KEPT } from "../jobs/board"
import { addJob, failJob, getJob } from "../jobs/board"
import { crewFreeStacks, crewInsertable, ROBOT_STORAGE_RESERVE, sweepOrders } from "../jobs/robot-orders"
import { orderDepotUpgrades } from "../strategy/provider-chests"
import { bufferChests, registerBuffer } from "../modules/buffers"
import { addBackgroundSwaps, addClearJob, addFillJob, addPlaceJob, addStockpile, addUpgradeJob, createFaction, destroyFaction, pairSwap, planGhosts, swapsLast } from "../jobs/faction"
import { FactionState, JobPayload } from "../jobs/types"
import { setAiProfiler } from "../profiling"
import { latePoleFlowing, LATE_POLE_START_POLES } from "../strategy/late-pole"
import { BuildState, deferLines, deferUntilSwapped, PlannerEntry, queueFills, stepBuild } from "../planner/runtime"
import { at, createLab, itemCount, Lab } from "./lab"
import { fillReachTiles } from "../character/cliffs"
import { claimView, onUnfillable } from "../planner/runtime"
import { WATER } from "../planner/grid"
import { deleteTerrain, newTerrain, requestArea, stepTerrain, terrainView } from "../planner/terrain"

// M2 acceptance (SPEC §8): crews build ghost layouts through the Job Board. Debug parity toggles stay off.

const S = defines.direction.south
const E = defines.direction.east

interface Layout {
  /** Items needed to build every ghost, plus fuel. */
  bill: Record<string, number>
  ghosts: number
  /** Where each planned entity goes. */
  planned: { name: string; position: MapPosition }[]
}

const FUEL = { item: "coal", count: 5 }

/**
 * A small iron smelting block, 40 entities: 4 electric drills on ore → a belt → 5 burner inserters →
 * 5 stone furnaces → 5 inserters → 5 chests, with 4 small poles. Ghosts are on `force`.
 */
function smeltingLayout(lab: Lab, force: string, ox: number, oy: number): Layout {
  const layout: Layout = { bill: {}, ghosts: 0, planned: [] }
  const ghost = (name: string, x: number, y: number, direction = defines.direction.north) => {
    const position = at(lab, ox + x, oy + y)
    const g = lab.surface.create_entity({ name: "entity-ghost", inner_name: name, position, direction, force })
    assert(g, `ghost ${name} at ${x},${y}`)
    layout.bill[name] = (layout.bill[name] ?? 0) + 1
    layout.ghosts++
    layout.planned.push({ name, position: g!.position })
  }
  for (let x = -6; x < 6; x++) {
    for (let y = -12; y < -9; y++) lab.surface.create_entity({ name: "iron-ore", position: at(lab, ox + x + 0.5, oy + y + 0.5), amount: 2000 })
  }
  for (const x of [-4.5, -1.5, 1.5, 4.5]) ghost("electric-mining-drill", x, -10.5, S)
  for (let x = -5.5; x <= 5.5; x++) ghost("transport-belt", x, -8.5, E)
  for (const c of [-4, -2, 0, 2, 4]) {
    ghost("burner-inserter", c - 0.5, -7.5, S)
    ghost("stone-furnace", c, -6)
    ghost("inserter", c - 0.5, -4.5, S)
    ghost("wooden-chest", c - 0.5, -3.5)
  }
  ghost("small-electric-pole", -6.5, -8.5 + 1, defines.direction.north)
  ghost("small-electric-pole", 6.5, -8.5 + 1, defines.direction.north)
  ghost("small-electric-pole", -1.5, -4.5)
  ghost("small-electric-pole", 2.5, -4.5)
  // Burner inserters and furnaces get fuel jobs.
  layout.bill[FUEL.item] = 10 * FUEL.count
  return layout
}

/** An iron chest on the faction's force holding `bill` × `factor` (rounded up). */
function stockpile(lab: Lab, faction: FactionState, x: number, y: number, bill: Record<string, number>, extra = 0): LuaEntity {
  const chest = lab.surface.create_entity({ name: "iron-chest", position: at(lab, x, y), force: faction.force })!
  for (const item in bill) chest.insert({ name: item, count: bill[item] + extra })
  addStockpile(faction, chest)
  return chest
}

/** Replays the claim log: no job is ever claimed while held, and each job completes once. */
function auditClaims(board: Board<JobPayload>): string | undefined {
  if (board.claimLog.length >= CLAIM_LOG_KEPT) return "claim log truncated"
  const holder: Record<number, number | undefined> = {}
  const done: Record<number, boolean> = {}
  for (const e of board.claimLog) {
    const held = holder[e.job]
    if (e.event === "claim") {
      if (held !== undefined) return `job ${e.job} claimed by ${e.member} while held by ${held}`
      holder[e.job] = e.member
    } else if (e.event === "fail" && held === undefined) {
      // Failed as a dependent of a failed job: it was never held.
    } else {
      if (held !== e.member) return `job ${e.job}: ${e.event} by ${e.member} but held by ${tostring(held)}`
      holder[e.job] = undefined
      if (e.event === "done") {
        if (done[e.job]) return `job ${e.job} done twice`
        done[e.job] = true
      }
    }
  }
  return undefined
}

function builtCount(lab: Lab, force: string): number {
  return lab.surface.count_entities_filtered({
    area: [at(lab, -lab.radius, -lab.radius), at(lab, lab.radius, lab.radius)],
    force,
    type: ["mining-drill", "transport-belt", "inserter", "furnace", "container", "electric-pole"],
  })
}

function ghostCount(lab: Lab, force: string): number {
  return lab.surface.count_entities_filtered({ area: [at(lab, -lab.radius, -lab.radius), at(lab, lab.radius, lab.radius)], force, type: "entity-ghost" })
}

function assertPlannedBuilt(lab: Lab, layout: Layout, force: string): void {
  for (const p of layout.planned) {
    const found = lab.surface.find_entities_filtered({ position: p.position, name: p.name, force, limit: 1 })
    assert(found.length === 1, `${p.name} built at ${p.position.x},${p.position.y}`)
  }
}

/** Runs `check` (async) once the faction's board has no open or claimed jobs left. */
function awaitBoard(faction: FactionState, timeout: number, check: () => void): void {
  async(timeout)
  on_tick(() => {
    if (faction.board.active.length > 0) return
    check()
    done()
  })
}

/** Runs `check` every tick; the test passes when it returns true, and fails (with the board's state) after `timeout` ticks. */
function awaitEscape(faction: FactionState, timeout: number, check: () => boolean, report: () => void): void {
  async(timeout)
  const dead = game.tick + timeout
  on_tick(() => {
    const m = storage.crew[faction.crew[0]]
    if (check()) {
      report()
      done()
      return false
    }
    if (game.tick >= dead) {
      assert(false, `escape did not happen in ${timeout} ticks: ${describeBoard(faction)} unboxed ${m.stats.unboxed ?? 0}`)
      return false
    }
    return undefined
  })
}

function describeBoard(faction: FactionState): string {
  const c = faction.board.counters
  const parts = [`added ${c.added} claims ${c.claims} done ${c.completions} released ${c.releases} failed ${c.failures} double ${c.doubleClaims}`]
  for (let id = 1; id < faction.board.nextId; id++) {
    const j = faction.board.jobs[id]
    if (j.status === "done") continue
    parts.push(`#${j.id} ${j.kind} ${j.status} by ${tostring(j.claimedBy)} attempts ${j.attempts} ${j.reason ?? ""}`)
  }
  return parts.join("; ")
}

function dumpFrame(lab: Lab, name: string): void {
  remote.call("rival-engineers", "dump_entities", `rival-engineers/${name}.json`, lab.origin, lab.radius)
}

let factionSeq = 0
function newFactionName(tag: string): string {
  return `m2-${tag}-${++factionSeq}`
}

describe("job board", () => {
  // Leftover factions keep planning (and slow every later test in the shard).
  after_all(() => {
    for (const name of [...storage.factionOrder]) destroyFaction(name)
  })
  before_each(() => {
    for (const name of [...storage.factionOrder]) destroyFaction(name)
    clearConfigOverrides()
    const config = getConfig()
    assert(!config.debugTeleportWhenStuck && !config.debugInstantCraft && config.debugReachMultiplier === 1 && config.benchmarkWalkTiles === 0 && config.benchmarkCraftingMultiplier === 1, "debug parity toggles must be off")
  })

  test("B54: a factory build's pole place jobs come before every other job (power first)", () => {
    // Seeds 3333 and 6666666 (m6-prof, 2026-10-21): a goal re-laid a built module's pole line and placed the new poles
    // at build priority among its other work: the module had no power for 25-30 game-minutes.
    const lab = createLab(24)
    const faction = createFaction(newFactionName("power-first"), { position: at(lab, 0, 0), crew: 1, starterItems: {} })
    faction.paused = true
    const ghost = (name: string, x: number): LuaEntity =>
      lab.surface.create_entity({ name: "entity-ghost", inner_name: name, position: at(lab, x, 4), force: faction.force })!
    const pole = addPlaceJob(faction, ghost("small-electric-pole", 0.5), { priority: 90 })!
    const belt = addPlaceJob(faction, ghost("transport-belt", 3.5), { priority: 90 })!
    const loose = addPlaceJob(faction, ghost("small-electric-pole", 6.5), {})!
    assert(faction.board.jobs[pole].priority === getConfig().factoryPowerBuildPriority, `a build's pole: ${faction.board.jobs[pole].priority}`)
    assert(faction.board.jobs[belt].priority === 90, `a build's belt keeps the build priority: ${faction.board.jobs[belt].priority}`)
    assert(faction.board.jobs[loose].priority === 0, `a pole outside a factory build (no priority) is unchanged: ${faction.board.jobs[loose].priority}`)
    setConfigOverride("factoryPowerBuildPriority", 40)
    const low = addPlaceJob(faction, ghost("small-electric-pole", 9.5), { priority: 90 })!
    assert(faction.board.jobs[low].priority === 90, `never below the build's own priority: ${faction.board.jobs[low].priority}`)
  })

  test("B275/B325: medium poles start only once the crew can take enough steel, and stop when it dries up", () => {
    // acc4/acc5 seed 3333: a built steel stock row switched new builds to medium poles while it held 1-4 plates; every
    // pole job and its craft waited on steel and the crew idled until fail fast.
    const lab = createLab(24)
    const faction = createFaction(newFactionName("late-pole"), { position: at(lab, 0, 0), crew: 1, starterItems: {} })
    faction.paused = true
    const force = game.forces[faction.force]
    const steel = [{ item: "steel-plate", amount: 2 }]
    const state: { latePoleOn?: boolean; latePoleChecked?: number } = {}
    const chest = stockpile(lab, faction, 3, 3, { "steel-plate": 4 })
    assert(!latePoleFlowing(state, faction, force, steel, 5, 1000), "4 steel: small poles")
    chest.insert({ name: "steel-plate", count: 2 * LATE_POLE_START_POLES })
    // The crew's holdings are read once per game tick.
    after_ticks(1, () => {
      assert(!latePoleFlowing(state, faction, force, steel, 5, 1100), "not checked again within 600 ticks")
      assert(latePoleFlowing(state, faction, force, steel, 5, 1600), "enough steel: medium poles")
      chest.clear_items_inside()
      assert(latePoleFlowing(state, faction, force, steel, 5, 99999), "and they stay when the stock dips")
      // B325: with a dry time, they turn off once the crew could take less than one pole's worth for that long.
      after_ticks(1, () => {
        assert(latePoleFlowing(state, faction, force, steel, 5, 100000, 3600), "dry for 0 ticks: still medium")
        assert(latePoleFlowing(state, faction, force, steel, 5, 102000, 3600), "dry for 2000 ticks: still medium")
        assert(!latePoleFlowing(state, faction, force, steel, 5, 103700, 3600), "dry for 3700 ticks: small poles again")
        assert(!latePoleFlowing(state, faction, force, steel, 5, 104400, 3600), "and not back on without enough steel")
      })
    })
  })

  test("two crew jointly build a 40-entity ghost layout from a stockpile", () => {
    const lab = createLab(32)
    const name = newFactionName("build")
    const faction = createFaction(name, { position: at(lab, 0, 12), crew: 2 })
    const layout = smeltingLayout(lab, faction.force, 0, 0)
    assert(layout.ghosts === 40, `layout has ${layout.ghosts} ghosts`)
    const chest = stockpile(lab, faction, 0.5, 8.5, layout.bill)
    // Spread the two crew members apart.
    storage.crew[faction.crew[0]].character.teleport(at(lab, -14, 12))
    storage.crew[faction.crew[1]].character.teleport(at(lab, 14, 12))
    const planned = planGhosts(faction, { fuel: FUEL })
    assert(planned === 40, `planned ${planned}`)
    const start = game.tick
    const profiler: LuaProfiler = helpers.create_profiler(true)
    setAiProfiler(profiler)
    let frame = 0
    dumpFrame(lab, `m2-build/frame-${string.format("%03d", frame++)}`)
    on_tick((tick) => {
      if ((tick - start) % 15 === 0) dumpFrame(lab, `m2-build/frame-${string.format("%03d", frame++)}`)
    })
    awaitBoard(faction, 6000, () => {
      setAiProfiler(undefined)
      dumpFrame(lab, `m2-build/frame-${string.format("%03d", frame++)}`)
      const ticks = game.tick - start
      const board = faction.board
      assert(board.counters.failures === 0, describeBoard(faction))
      assertPlannedBuilt(lab, layout, faction.force)
      assert(builtCount(lab, faction.force) === 40 + 1, `built ${builtCount(lab, faction.force) - 1} (+ stockpile)`)
      assert(ghostCount(lab, faction.force) === 0, "no ghosts left")
      assert(board.counters.doubleClaims === 0, `double claims ${board.counters.doubleClaims}`)
      const audit = auditClaims(board)
      assert(audit === undefined, audit)
      assert(chest.get_inventory(defines.inventory.chest)!.is_empty(), "the stockpile was used up exactly")
      for (const furnace of lab.surface.find_entities_filtered({ name: ["stone-furnace", "burner-inserter"], force: faction.force })) {
        assert(furnace.get_fuel_inventory()!.get_item_count("coal") === FUEL.count, `${furnace.name} fuelled`)
      }
      const lines = [`[m2] 2 crew built 40 entities + 10 fuel jobs in ${ticks} ticks; claims ${board.counters.claims}, releases ${board.counters.releases}`]
      for (const id of faction.crew) {
        const m = storage.crew[id]
        const s = m.stats
        const idle = s.idleTicks / s.ticks
        lines.push(
          `[m2] crew ${id}: jobs ${s.jobsDone}, batches ${s.batches}, hauls ${s.hauls}, idle ${s.idleTicks}/${s.ticks} ticks = ${string.format("%.1f", idle * 100)}%`,
        )
        assert(idle < 0.1, `crew ${id} idle ${idle}`)
        assert(s.jobsDone >= 10, `crew ${id} did its share (${s.jobsDone})`)
      }
      log(lines.join("\n"))
      log(["", "[m2] AI time (crew + controllers), whole build: ", profiler])
      profiler.divide(ticks)
      log(["", "[m2] AI time per tick: ", profiler])
    })
  })

  test("a batch tours a long belt line: several standing spots per haul (user request 2026-11-03)", () => {
    // One member, 90 belt ghosts in a line from a stockpile at its start: with tours a batch walks on to the next spots,
    // so the line takes fewer batches than one spot per batch (24 jobs from one spot reach at most ~17 tiles of a line).
    // Config overrides are global, so the two runs go one after the other.
    const lab = createLab(64)
    const start = (spots: number, y: number): number => {
      setConfigOverride("batchMaxSpots", spots)
      const faction = createFaction(newFactionName(`tour${spots}`), { position: at(lab, -50, y + 4), crew: 1 })
      for (let x = -45; x < 45; x++) assert(lab.surface.create_entity({ name: "entity-ghost", inner_name: "transport-belt", position: at(lab, x + 0.5, y + 0.5), direction: defines.direction.east, force: faction.force }), `ghost at ${x}`)
      stockpile(lab, faction, -50.5, y + 2.5, { "transport-belt": 90 })
      assert(planGhosts(faction, {}) === 90, "90 place jobs")
      return faction.crew[0]
    }
    const finished = (id: number): boolean => storage.crew[id].claims.length === 0 && storage.crew[id].stats.jobsDone >= 90
    const one = start(1, -20)
    let four: number | undefined
    async(30000)
    on_tick(() => {
      if (four === undefined) {
        if (finished(one)) four = start(4, 10)
        return
      }
      if (!finished(four)) return
      const b1 = storage.crew[one].stats.batches
      const b4 = storage.crew[four].stats.batches
      log(`[tour] batches: 1 spot ${b1}, 4 spots ${b4}`)
      clearConfigOverrides()
      assert(b4 < b1, `tours take fewer batches (${b4} against ${b1})`)
      done()
    })
  })

  test("a blocked ghost fails with a reason after bounded retries and blocks nothing else", () => {
    const lab = createLab(32)
    const faction = createFaction(newFactionName("blocked"), { position: at(lab, 0, 12), crew: 2 })
    // Make one burner inserter unplaceable: a neutral wall where it goes (its fuel job depends on it).
    // The wall goes first: script-creating an entity on a ghost would remove the ghost.
    const blockedAt = at(lab, -0.5, -7.5)
    const wall = lab.surface.create_entity({ name: "stone-wall", position: blockedAt, force: "neutral" })
    assert(wall, "obstacle placed")
    const layout = smeltingLayout(lab, faction.force, 0, 0)
    stockpile(lab, faction, 0.5, 8.5, layout.bill)
    planGhosts(faction, { fuel: FUEL })
    const ghost = lab.surface.find_entities_filtered({ position: blockedAt, type: "entity-ghost", limit: 1 })[0]
    assert(ghost && ghost.valid, "the ghost exists under the wall")
    awaitBoard(faction, 6000, () => {
      const board = faction.board
      const failed = []
      for (let id = 1; id < board.nextId; id++) {
        const job = board.jobs[id]
        if (job.status === "failed") failed.push(job)
      }
      assert(failed.length === 2, describeBoard(faction) + ` failed ${failed.length}`)
      const place = failed[0].kind === "place" ? failed[0] : failed[1]
      const fuel = failed[0].kind === "fuel" ? failed[0] : failed[1]
      assert(place.kind === "place" && string.find(place.reason ?? "", "cannot%-place")[0] !== undefined, `reason: ${place.reason}`)
      assert(place.attempts === getConfig().jobMaxAttempts, `attempts ${place.attempts}`)
      assert(fuel.reason === `dep-failed:${place.id}`, `fuel reason ${fuel.reason}`)
      assert(builtCount(lab, faction.force) === 39 + 1, `built ${builtCount(lab, faction.force) - 1}`)
      assert(board.counters.doubleClaims === 0)
      log(`[m2] blocked ghost: failed after ${place.attempts} attempts (${place.reason}); the other 39 built`)
    })
  })

  test("B66: a ghost on top of its own live twin is done, not retried forever", () => {
    // Seed 5387208 (grow-ab): a completed mine's pole ghosts landed on poles the same build had just placed. Factorio
    // accepts such a ghost, but it can never be revived: the place job failed cannot-place on every round.
    const lab = createLab(24)
    const faction = createFaction(newFactionName("twin"), { position: at(lab, 0, 6), crew: 1 })
    const pos = at(lab, 2.5, 0.5)
    const live = lab.surface.create_entity({ name: "small-electric-pole", position: pos, force: faction.force })!
    const twin = lab.surface.create_entity({ name: "entity-ghost", inner_name: "small-electric-pole", position: pos, force: faction.force })
    assert(twin !== undefined && twin.valid, "the engine accepts a ghost on its live twin (B41/B66 engine fact)")
    stockpile(lab, faction, 0.5, 8.5, { "small-electric-pole": 1 })
    const id = addPlaceJob(faction, twin!, {})!
    awaitBoard(faction, 3600, () => {
      const job = faction.board.jobs[id]
      assert(job.status === "done", describeBoard(faction))
      assert(!twin!.valid, "the impossible ghost is gone")
      assert(live.valid, "the live pole stays")
    })
  })

  /** A powered roboport with 10 robots and a storage chest of 20 belts for `faction`, and six belt ghosts with place jobs. */
  function robotScene(lab: Lab, faction: FactionState): number[] {
    const f = faction.force
    const eei = lab.surface.create_entity({ name: "electric-energy-interface", position: at(lab, -6, 0), force: f })!
    eei.electric_buffer_size = 1e9
    eei.power_production = 1e7
    lab.surface.create_entity({ name: "medium-electric-pole", position: at(lab, -4, 2), force: f })
    const port = lab.surface.create_entity({ name: "roboport", position: at(lab, 0, 0), force: f })!
    port.get_inventory(defines.inventory.roboport_robot)!.insert({ name: "construction-robot", count: 10 })
    const chest = lab.surface.create_entity({ name: "storage-chest", position: at(lab, 3.5, 3.5), force: f })!
    chest.insert({ name: "transport-belt", count: 20 })
    const ids: number[] = []
    for (let x = -3; x < 3; x++) {
      const g = lab.surface.create_entity({ name: "entity-ghost", inner_name: "transport-belt", position: at(lab, x + 0.5, 10.5), force: f })!
      ids.push(addPlaceJob(faction, g, {})!)
    }
    return ids
  }

  test("m7-b222: the crew leaves the robots room in a network's storage chest", () => {
    // seed 222: the crew filled every storage chest of the network with ore and coal; the robots hovered with their
    // cargo for hours and built nothing.
    const lab = createLab(32)
    const faction = createFaction(newFactionName("reserve"), { position: at(lab, -10, 8), crew: 1 })
    robotScene(lab, faction)
    const store = lab.surface.find_entities_filtered({ name: "storage-chest", force: faction.force })[0]
    const loose = lab.surface.create_entity({ name: "wooden-chest", position: at(lab, -12.5, 12.5), force: faction.force })!
    const check = (got: number, want: number, what: string): void => {
      assert(got === want, `${what}: ${got}, want ${want}`)
    }
    // One partial stack of belts (20): room for 80 more there, plus the empty stacks the crew may fill.
    const free = store.get_inventory(defines.inventory.chest)!.length - 1
    check(crewFreeStacks(store), free - ROBOT_STORAGE_RESERVE, "the crew sees the reserve as taken")
    check(crewInsertable(store, "coal"), (free - ROBOT_STORAGE_RESERVE) * 50, "coal: only the unreserved empty stacks")
    check(crewInsertable(store, "transport-belt"), 80 + (free - ROBOT_STORAGE_RESERVE) * 100, "belts top up their own stack too")
    check(crewFreeStacks(loose), loose.get_inventory(defines.inventory.chest)!.length, "a chest outside the network keeps every slot")
    destroyFaction(faction.name)
  })

  test("M7d.5: a place job whose ghost a construction robot builds is done (robot-built), not failed", () => {
    // The crew has no belts (they are in the network's storage chest, not a stockpile): only the robots can build.
    setConfigOverride("factoryRobotFirstSeconds", 0)
    const lab = createLab(32)
    const faction = createFaction(newFactionName("robots"), { position: at(lab, -10, 8), crew: 1 })
    const ids = robotScene(lab, faction)
    awaitBoard(faction, 3600, () => {
      clearConfigOverrides()
      for (const id of ids) {
        const job = faction.board.jobs[id]
        const p = job.payload as Extract<JobPayload, { kind: "place" }>
        assert(job.status === "done" && job.reason === "robot-built", `job ${id}: ${job.status} (${job.reason}); ${describeBoard(faction)}`)
        assert(p.built !== undefined && p.built.valid && p.built.name === "transport-belt", `job ${id}: the built belt is recorded`)
      }
      assert(itemCount(storage.crew[faction.crew[0]].character, "transport-belt") === 0, "the crew placed none")
    })
  })

  // Bench2 seed 3333: a member that builds a machine over the spot it stands on steps out of it, like a player.
  test("a member stuck inside its own machine picks that machine up first and gets on with its job", () => {
    // Bench2 seed 3333: a bench-mode teleport left a member inside an assembler; the escape picked up 260 poles, belts
    // and inserters around it before the assembler itself.
    const lab = createLab(24)
    const faction = createFaction(newFactionName("inside"), { position: at(lab, -8, 8), crew: 1 })
    const spot = at(lab, 4.5, -3.5)
    lab.surface.create_entity({ name: "assembling-machine-1", position: spot, force: faction.force })
    for (const [dx, dy] of [[-2, 0], [2, 0], [0, -2], [0, 2]]) lab.surface.create_entity({ name: "small-electric-pole", position: { x: spot.x + dx, y: spot.y + dy }, force: faction.force })
    const ch = storage.crew[faction.crew[0]].character
    ch.teleport(spot)
    ch.insert({ name: "wooden-chest", count: 1 })
    lab.surface.create_entity({ name: "entity-ghost", inner_name: "wooden-chest", position: at(lab, -10.5, -3.5), force: faction.force })
    assert(planGhosts(faction, {}) === 1, "one place job")
    awaitBoard(faction, 3600, () => {
      const chest = lab.surface.find_entities_filtered({ name: "wooden-chest", position: at(lab, -10.5, -3.5) })[0]
      assert(chest !== undefined, "the chest was built: the member got out")
      const poles = lab.surface.count_entities_filtered({ name: "small-electric-pole", force: faction.force, area: [{ x: spot.x - 3, y: spot.y - 3 }, { x: spot.x + 3, y: spot.y + 3 }] })
      assert(poles === 4, `the poles around it stayed (${poles})`)
    })
  })

  // Bench2 seed 3333: a pipe crossing's ends 4 and 5 tiles out in a lake. Once the first was filled, the second's walk
  // aimed at that new island tile (the land nearest the water tile), found no path, and the crossing stopped half done.
  test("D83: fills in a line out into a lake are each reached from the shore", () => {
    const lab = createLab(32)
    const s = lab.surface
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    const tiles = []
    const restore: { name: string; position: { x: number; y: number } }[] = []
    for (let x = 0; x < 20; x++) {
      for (let y = -10; y < 10; y++) {
        const position = { x: ox + x, y: oy + y }
        restore.push({ name: s.get_tile(position.x, position.y).name, position })
        tiles.push({ name: "water", position })
      }
    }
    s.set_tiles(tiles)
    const faction = createFaction(newFactionName("lake-fill"), { position: at(lab, -8, 0), crew: 1 })
    stockpile(lab, faction, -10, 4, { landfill: 2 })
    const a = { x: ox + 4, y: oy }
    const b = { x: ox + 5, y: oy }
    const ids = [addFillJob(faction, s, a, "landfill"), addFillJob(faction, s, b, "landfill")]
    awaitBoard(faction, 3600, () => {
      const status = ids.map((id) => `${id}:${faction.board.jobs[id].status} (${faction.board.jobs[id].reason})`)
      const land = [a, b].map((t) => !s.get_tile(t.x, t.y).collides_with("water_tile"))
      // Labs share ground: put the original tiles back before asserting (later tests on this lab saw the lake).
      s.set_tiles(restore)
      assert(ids.every((id) => faction.board.jobs[id].status === "done"), `fill jobs: ${status.join(", ")}`)
      assert(land[0] && land[1], `both tiles are land: ${land[0]}, ${land[1]}`)
    })
  })

  // B327 (b326 seed 44444, goal g104): make-before-break pole ghosts stood on water with no fill job, and every ghost
  // round failed cannot-place for 2.5 game-hours. A round now queues fills from its leftover ghosts' own specs: the fill
  // must leave the ghost in place, and the pole then builds on the new land.
  // fx8: a destroyed faction building (a crew car ran into it) left a ghost no job built (or none before construction
  // robotics): rx8 5387208's brick-site drill, fx8 11's assembler-2. A ghost some live plan owns now gets a place job, so
  // the crew builds it again; one no plan owns (a part a plan dropped) is removed (jobs/rebuild.ts).
  test("fx8: a destroyed faction building is built again from its ghost if a plan still has it", () => {
    const lab = createLab(32)
    const faction = createFaction(newFactionName("rebuild"), { position: at(lab, 0, 8), crew: 1, starterItems: {} })
    stockpile(lab, faction, 4.5, 8.5, { "transport-belt": 1, "stone-furnace": 1 })
    const bx = math.floor(lab.origin.x) - 4
    const by = math.floor(lab.origin.y)
    // The faction's layout plans one belt (a route step); the furnace is in no plan.
    const layout = newLayout()
    const id = routeId("route:rebuild")
    layout.routes[id] = { id, item: "iron-ore", steps: [{ kind: "belt", x: bx, y: by, dir: 0 }], tiles: [tkey(bx, by)], spans: [], belt: "transport-belt", underground: "underground-belt", splitter: "splitter", length: 1, undergrounds: 0, cost: 1 } as never
    layout.routeOrder.push(id)
    storage.factories ??= {}
    storage.factories[faction.name] = { layout } as never
    const belt = lab.surface.create_entity({ name: "transport-belt", position: { x: bx + 0.5, y: by + 0.5 }, direction: defines.direction.north, force: faction.force })!
    const furnace = lab.surface.create_entity({ name: "stone-furnace", position: at(lab, 4, 0), force: faction.force })!
    const before = faction.board.counters.added
    belt.die()
    furnace.die()
    // on_post_entity_died may arrive after the call that killed them: wait for the place job.
    async(3000)
    let jobs = false
    on_tick(() => {
      if (!jobs) {
        jobs = faction.board.counters.added > before
        return
      }
      if (faction.board.active.length > 0) return
      delete storage.factories![faction.name]
      assert(faction.board.counters.failures === 0, describeBoard(faction))
      const rebuilt = lab.surface.find_entities_filtered({ name: "transport-belt", force: faction.force })
      assert(rebuilt.length === 1, `the planned belt was rebuilt (${rebuilt.length})`)
      assert(lab.surface.find_entities_filtered({ name: "stone-furnace", force: faction.force }).length === 0, "the unplanned furnace was not")
      assert(ghostCount(lab, faction.force) === 0, "no ghosts left (the unplanned one removed)")
      done()
      return false
    })
  })

  test("B327: water under a leftover pole ghost is filled from the ghost's spec, then the pole builds", () => {
    const lab = createLab(32)
    const s = lab.surface
    const ox = math.floor(lab.origin.x)
    const oy = math.floor(lab.origin.y)
    const tiles = []
    const restore: { name: string; position: { x: number; y: number } }[] = []
    for (let x = 0; x < 12; x++) {
      for (let y = -6; y < 6; y++) {
        const position = { x: ox + x, y: oy + y }
        restore.push({ name: s.get_tile(position.x, position.y).name, position })
        tiles.push({ name: "water", position })
      }
    }
    s.set_tiles(tiles)
    const faction = createFaction(newFactionName("ghost-fill"), { position: at(lab, -8, 0), crew: 1 })
    stockpile(lab, faction, -10, 4, { landfill: 2, "small-electric-pole": 1 })
    game.forces[faction.force].recipes["landfill"].enabled = true
    const ghost = s.create_entity({ name: "entity-ghost", inner_name: "small-electric-pole", position: { x: ox + 2.5, y: oy + 0.5 }, force: faction.force })
    assert(ghost !== undefined && ghost.valid, "a pole ghost can stand on water (as in the soak)")
    const fills = queueFills(faction, s, [{ name: ghost!.ghost_name, x: ghost!.position.x, y: ghost!.position.y, dir: ghost!.direction, owner: "" }], undefined, {})
    assert(fills.length === 1, `one fill job for the one wet tile (${fills.length})`)
    let place: number | undefined
    async(7200)
    on_tick(() => {
      if (faction.board.active.length > 0) return
      if (place === undefined) {
        const fill = faction.board.jobs[fills[0]]
        const ok = fill.status === "done" && ghost!.valid
        if (!ok) s.set_tiles(restore)
        assert(fill.status === "done", `fill: ${fill.status} (${fill.reason})`)
        assert(ghost!.valid, "the fill left the ghost in place")
        place = addPlaceJob(faction, ghost!)
        return
      }
      const pj = faction.board.jobs[place]
      const pole = s.find_entities_filtered({ name: "small-electric-pole", position: { x: ox + 2.5, y: oy + 0.5 }, force: faction.force })[0]
      s.set_tiles(restore)
      assert(pj.status === "done" && pole !== undefined, `the pole stands on the filled tile: ${pj.status} (${pj.reason})`)
      done()
    })
  })

  // D82 a (user decision in-session 2026-11-03): an upgrade job swaps an entity for its better version where it stands.
  test("D82 a: an upgrade job fast-replaces a stone furnace with a steel furnace, keeping its ore", () => {
    const lab = createLab(32)
    const faction = createFaction(newFactionName("upgrade"), { position: at(lab, -10, 8), crew: 1 })
    const chest = stockpile(lab, faction, -8, 10, { "steel-furnace": 1 })
    const furnace = lab.surface.create_entity({ name: "stone-furnace", position: at(lab, 10, -6), force: faction.force })!
    furnace.insert({ name: "iron-ore", count: 20 })
    const pos = furnace.position
    const id = addUpgradeJob(faction, furnace, "steel-furnace")!
    awaitBoard(faction, 3600, () => {
      const job = faction.board.jobs[id]
      assert(job.status === "done", `upgrade job: ${job.status} (${job.reason}); ${describeBoard(faction)}`)
      const now = lab.surface.find_entities_filtered({ position: pos, force: faction.force, type: "furnace" })[0]
      assert(now !== undefined && now.name === "steel-furnace", `a steel furnace stands there (${now?.name})`)
      assert(now.get_item_count("iron-ore") + now.get_item_count("iron-plate") === 20, "its ore stayed")
      assert(chest.get_item_count("steel-furnace") === 0, "the steel furnace came from the depot")
      const back = chest.get_item_count("stone-furnace") + itemCount(storage.crew[faction.crew[0]].character, "stone-furnace")
      assert(back === 1, `the stone furnace came back (${back})`)
    })
  })

  test("eff1 seed 11: upgrade jobs swap a yellow line's belts, underground pair and splitter in place, keeping its items", () => {
    const lab = createLab(32)
    const faction = createFaction(newFactionName("tier-swap"), { position: at(lab, -10, 8), crew: 1 })
    stockpile(lab, faction, -8, 10, { "fast-transport-belt": 4, "fast-underground-belt": 2, "fast-splitter": 1 })
    const s = lab.surface
    const force = faction.force
    const y = at(lab, 0, -6).y
    const x0 = math.floor(at(lab, 0, 0).x) + 0.5
    const east = defines.direction.east
    const olds: LuaEntity[] = []
    for (const dx of [0, 1]) olds.push(s.create_entity({ name: "transport-belt", position: { x: x0 + dx, y }, direction: east, force })!)
    olds.push(s.create_entity({ name: "underground-belt", type: "input", position: { x: x0 + 2, y }, direction: east, force })!)
    olds.push(s.create_entity({ name: "underground-belt", type: "output", position: { x: x0 + 5, y }, direction: east, force })!)
    for (const dx of [6, 7]) olds.push(s.create_entity({ name: "transport-belt", position: { x: x0 + dx, y }, direction: east, force })!)
    olds.push(s.create_entity({ name: "splitter", position: { x: x0 + 8, y: y + 0.5 }, direction: east, force })!)
    for (const e of olds) assert(e !== undefined && e.valid, "the yellow line stands")
    olds[0].get_transport_line(1).insert_at_back("iron-plate")
    olds[4].get_transport_line(1).insert_at_back("iron-plate")
    const items = (): number => {
      let n = 0
      for (const e of s.find_entities_filtered({ area: [{ x: x0 - 1, y: y - 2 }, { x: x0 + 10, y: y + 2 }], force, type: ["transport-belt", "underground-belt", "splitter"] })) {
        for (let i = 1; i <= e.get_max_transport_line_index(); i++) n += e.get_transport_line(i).get_item_count()
      }
      return n
    }
    const before = items()
    const to: Record<string, string> = { "transport-belt": "fast-transport-belt", "underground-belt": "fast-underground-belt", splitter: "fast-splitter" }
    const ids = olds.map((e) => addUpgradeJob(faction, e, to[e.name])!)
    awaitBoard(faction, 3600 * 2, () => {
      for (const id of ids) assert(faction.board.jobs[id].status === "done", `upgrade job: ${faction.board.jobs[id].status} (${faction.board.jobs[id].reason}); ${describeBoard(faction)}`)
      const left = s.count_entities_filtered({ area: [{ x: x0 - 1, y: y - 2 }, { x: x0 + 10, y: y + 2 }], force, name: ["transport-belt", "underground-belt", "splitter"] })
      assert(left === 0, `no yellow piece left (${left})`)
      const fast = s.find_entities_filtered({ area: [{ x: x0 - 1, y: y - 2 }, { x: x0 + 10, y: y + 2 }], force, name: "fast-underground-belt" })
      const input = fast.find((u) => u.belt_to_ground_type === "input")
      const output = fast.find((u) => u.belt_to_ground_type === "output")
      assert(input !== undefined && output !== undefined && (input.neighbours as LuaEntity | undefined) === output, `the fast underground ends are a pair (${fast.length})`)
      // A swap may hand items on the replaced piece to the crew member, as a player's fast-replace does: none are lost.
      const carried = itemCount(storage.crew[faction.crew[0]].character, "iron-plate")
      assert(items() + carried === before, `no item lost (${items()} on the line, ${carried} carried, of ${before})`)
    })
  })

  // eff6 seed 3333 (g94): swaps batch like placements (one depot trip per belt took hours of crew time).
  test("eff6 seed 3333: a line's in-place swaps are batched, not one trip per belt", () => {
    const lab = createLab(32)
    const faction = createFaction(newFactionName("swap-batch"), { position: at(lab, -10, 8), crew: 1 })
    stockpile(lab, faction, -8, 10, { "fast-transport-belt": 10 })
    const s = lab.surface
    const force = faction.force
    const y = at(lab, 0, -6).y
    const x0 = math.floor(at(lab, 0, 0).x) + 0.5
    const line: LuaEntity[] = []
    for (let dx = 0; dx < 10; dx++) line.push(s.create_entity({ name: "transport-belt", position: { x: x0 + dx, y }, direction: defines.direction.east, force })!)
    const ids = line.map((e) => addUpgradeJob(faction, e, "fast-transport-belt")!)
    const member = storage.crew[faction.crew[0]]
    const before = member.stats.batches
    awaitBoard(faction, 3600 * 2, () => {
      for (const id of ids) assert(getJob(faction.board, id)?.status === "done", `swap: ${getJob(faction.board, id)?.status ?? "gone"}`)
      const batches = member.stats.batches - before
      assert(batches <= 3, `10 swaps in ${batches} batches`)
    })
  })

  // Pre-soak review (upgrade batching): a long line's swaps run as a tour over several standing spots.
  test("eff6 seed 3333: a 40-belt line's swaps run as tours over several standing spots", () => {
    const lab = createLab(48)
    const faction = createFaction(newFactionName("swap-tour"), { position: at(lab, -20, 12), crew: 1 })
    stockpile(lab, faction, -18, 14, { "fast-transport-belt": 40 })
    const s = lab.surface
    const force = faction.force
    const y = at(lab, 0, -6).y
    const x0 = math.floor(at(lab, -20, 0).x) + 0.5
    const line: LuaEntity[] = []
    for (let dx = 0; dx < 40; dx++) line.push(s.create_entity({ name: "transport-belt", position: { x: x0 + dx, y }, direction: defines.direction.east, force })!)
    const ids = line.map((e) => addUpgradeJob(faction, e, "fast-transport-belt")!)
    const member = storage.crew[faction.crew[0]]
    const before = member.stats.batches
    awaitBoard(faction, 3600 * 3, () => {
      for (const id of ids) assert(getJob(faction.board, id)?.status === "done", `swap: ${getJob(faction.board, id)?.status ?? "gone"} (${getJob(faction.board, id)?.reason})`)
      const left = s.count_entities_filtered({ area: [{ x: x0 - 1, y: y - 1 }, { x: x0 + 41, y: y + 1 }], force, name: "transport-belt" })
      assert(left === 0, `no yellow belt left (${left})`)
      const batches = member.stats.batches - before
      assert(batches <= 6, `40 swaps in ${batches} batches`)
    })
  })

  test("P90: a goal's late swaps rank just below its other jobs; finished ones are left alone", () => {
    const lab = createLab(16)
    const faction = createFaction(newFactionName("late-swaps"), { position: at(lab, 0, 0), crew: 0 })
    const belt = (dx: number): LuaEntity => lab.surface.create_entity({ name: "transport-belt", position: at(lab, dx, 0), force: faction.force })!
    const ids = [addUpgradeJob(faction, belt(1), "fast-transport-belt", 90)!, addUpgradeJob(faction, belt(2), "fast-transport-belt", 90)!]
    faction.board.jobs[ids[1]].status = "done"
    const b: { upgradeJobs: typeof ids; swapsLast?: boolean } = { upgradeJobs: ids }
    swapsLast(faction, b, 90)
    const open = faction.board.jobs[ids[0]]
    assert(b.swapsLast === true && open.priority === 89, `below the build's other jobs (${open.priority})`)
    assert(open.payload.kind === "upgrade" && open.payload.late === true, "marked, so its parts are crafted last")
    assert(faction.board.jobs[ids[1]].priority === 90, "a finished swap is left alone")
    destroyFaction(faction.name)
  })

  // P84 (B451, tf26 seed 222): 2,658 belt swaps held an urgent goal for 4 hours, and the crew hand-crafted their belts.
  test("P84: background swaps use only the belts no open build needs", () => {
    const lab = createLab(32)
    const faction = createFaction(newFactionName("swap-spare"), { position: at(lab, -4, 0), crew: 1 })
    stockpile(lab, faction, -6, 2, { "fast-transport-belt": 3 })
    const s = lab.surface
    const force = faction.force
    const y = math.floor(at(lab, 0, -4).y) + 0.5
    const x0 = math.floor(at(lab, 0, 0).x) + 0.5
    const east = defines.direction.east
    // The line to swap is nearer than the build's two ghosts: without the reserve the swaps would take all three belts.
    const swaps = [0, 1, 2, 3].map((dx) => ({ from: { name: "transport-belt", x: x0 + dx, y, dir: east, owner: "r" }, to: { name: "fast-transport-belt", x: x0 + dx, y, dir: east, owner: "r" } }))
    for (const sw of swaps) s.create_entity({ name: "transport-belt", position: { x: sw.from.x, y }, direction: east, force })
    assert(addBackgroundSwaps(faction, s, swaps, 50) === 4, "four pieces wait")
    assert(addBackgroundSwaps(faction, s, swaps, 50) === 4 && faction.board.active.length === 4, "queued once")
    const ghosts = [0, 1].map((dx) => s.create_entity({ name: "entity-ghost", inner_name: "fast-transport-belt", position: { x: x0 + 14 + dx, y }, direction: east, force })!)
    const place = ghosts.map((g) => addPlaceJob(faction, g, { priority: 50 })!)
    const count = (x: number, n: number, name: string): number => s.count_entities_filtered({ area: [{ x: x - 0.4, y: y - 0.4 }, { x: x + n - 0.6, y: y + 0.4 }], force, name })
    after_ticks(3600, () => {
      for (const id of place) assert(getJob(faction.board, id)?.status === "done", `the build got its belts (${getJob(faction.board, id)?.status})`)
      const fast = count(x0, 4, "fast-transport-belt")
      assert(fast === 1 && count(x0, 4, "transport-belt") === 3, `one spare belt, one swap (${fast})`)
    })
  })

  test("P84: both ends of an underground belt are swapped by one job, and only with two belts to spare", () => {
    const lab = createLab(32)
    const faction = createFaction(newFactionName("swap-pair"), { position: at(lab, -4, 0), crew: 1 })
    stockpile(lab, faction, -6, 2, { "fast-underground-belt": 1 })
    const s = lab.surface
    const force = faction.force
    const y = math.floor(at(lab, 0, -4).y) + 0.5
    const x0 = math.floor(at(lab, 0, 0).x) + 0.5
    const east = defines.direction.east
    const end = (name: string, dx: number, ioType: "input" | "output"): { name: string; x: number; y: number; dir: number; owner: string; ioType: "input" | "output" } => ({ name, x: x0 + dx, y, dir: east, owner: "r", ioType })
    for (const [dx, io] of [[0, "input"], [5, "output"]] as [number, "input" | "output"][]) s.create_entity({ name: "underground-belt", position: { x: x0 + dx, y }, direction: east, type: io, force })
    const swaps = [{ from: end("underground-belt", 0, "input"), to: end("fast-underground-belt", 0, "input") }, { from: end("underground-belt", 5, "output"), to: end("fast-underground-belt", 5, "output") }]
    assert(addBackgroundSwaps(faction, s, swaps, 50) === 2 && faction.board.active.length === 1, "one job for the pair")
    const old = (): number => s.count_entities_filtered({ name: "underground-belt", force, area: [{ x: x0 - 1, y: y - 1 }, { x: x0 + 7, y: y + 1 }] })
    let stocked = false
    after_ticks(900, () => {
      assert(old() === 2, `one belt to spare is not enough for a pair (${old()} old ends)`)
      stockpile(lab, faction, -6, 5, { "fast-underground-belt": 1 })
      stocked = true
    })
    after_ticks(3600, () => {
      assert(stocked && old() === 0, `both ends swapped (${old()} old ends left)`)
      const a = s.find_entities_filtered({ name: "fast-underground-belt", force, position: { x: x0, y }, limit: 1 })[0]
      const b = a?.neighbours as LuaEntity | undefined
      assert(b !== undefined && b.position.x === x0 + 5, "the new ends connect")
    })
  })

  test("pre-soak review: an open swap whose piece was replaced already is done", () => {
    const lab = createLab(24)
    const faction = createFaction(newFactionName("swap-gone"), { position: at(lab, -8, 6), crew: 1 })
    const s = lab.surface
    const force = faction.force
    const p = { x: math.floor(at(lab, 4, -4).x) + 0.5, y: math.floor(at(lab, 4, -4).y) + 0.5 }
    const old = s.create_entity({ name: "transport-belt", position: p, direction: defines.direction.east, force })!
    const id = addUpgradeJob(faction, old, "fast-transport-belt")!
    // Another hand swaps it first.
    s.create_entity({ name: "fast-transport-belt", position: p, direction: defines.direction.east, force, fast_replace: true, spill: false } as never)
    assert(!old.valid, "the old belt was replaced")
    awaitBoard(faction, 600, () => {
      const job = getJob(faction.board, id)
      assert(job?.status === "done" && job.reason === "already-replaced", `swap job: ${job?.status} (${job?.reason})`)
    })
  })

  // B385 (`fx5` seed 11, 6.4-8.3 h): a tier rework's open swaps turned old underground ends fast after a growth had
  // rerouted their route and scheduled them to be picked up; the pick-up jobs then pointed at entities that were gone, and
  // the fast ends stayed inside the new route's underground spans. A piece that is being picked up is not swapped.
  test("B385: an open swap whose piece is being picked up fails, and the piece is picked up", () => {
    const lab = createLab(24)
    const faction = createFaction(newFactionName("swap-pickup"), { position: at(lab, -8, 6), crew: 1 })
    stockpile(lab, faction, -6, 8, { "fast-transport-belt": 2 })
    const s = lab.surface
    const force = faction.force
    const p = { x: math.floor(at(lab, 4, -4).x) + 0.5, y: math.floor(at(lab, 4, -4).y) + 0.5 }
    const old = s.create_entity({ name: "transport-belt", position: p, direction: defines.direction.east, force })!
    const swap = addUpgradeJob(faction, old, "fast-transport-belt")!
    const pick = addClearJob(faction, old)
    awaitBoard(faction, 3600, () => {
      const j = getJob(faction.board, swap)
      assert(j?.status === "failed" && j.reason === "picked-up", `swap job: ${j?.status} (${j?.reason})`)
      assert(getJob(faction.board, pick)?.status === "done", `pick-up job: ${getJob(faction.board, pick)?.status}`)
      const left = s.find_entities_filtered({ position: p, type: "transport-belt", force })
      assert(left.length === 0, `nothing stands at the piece's tile: ${left.map((e) => e.name).join(", ")}`)
    })
  })

  // eff6 seed 3333 (g94, 9.2 h): a rework's removed piece (a trunk tile its new tap's splitter replaces) was picked up
  // at once while 592 swaps ran one belt at a time: the trunk stayed cut ~20 game-min. It is picked up after the swaps.
  test("eff6 seed 3333: a rework picks up its removed pieces only after its in-place swaps", () => {
    const lab = createLab(32)
    const faction = createFaction(newFactionName("swap-order"), { position: at(lab, -10, 8), crew: 1 })
    stockpile(lab, faction, -8, 10, { "fast-transport-belt": 3 })
    const s = lab.surface
    const force = faction.force
    const y = at(lab, 0, -6).y
    const x0 = math.floor(at(lab, 0, 0).x) + 0.5
    const east = defines.direction.east
    const line: LuaEntity[] = []
    for (const dx of [0, 1, 2, 3]) line.push(s.create_entity({ name: "transport-belt", position: { x: x0 + dx, y }, direction: east, force })!)
    const trunk = line[3]
    const ids = line.slice(0, 3).map((e) => addUpgradeJob(faction, e, "fast-transport-belt")!)
    // As startBuild does for a belt under a new tap's splitter (B19): an open clear job, queued before the swaps.
    const early = addClearJob(faction, trunk)!
    const b: BuildState = { phase: "clear", faction: faction.name, clearJobs: [early], placeJobs: [], failed: [], upgradeJobs: ids }
    deferUntilSwapped(faction, b, [trunk], game.tick)
    assert(getJob(faction.board, early)?.status === "failed" && b.clearJobs.length === 0, "the early clear job is withdrawn")
    const entry = { id: "swap-order", surface: s.name, force: game.forces[force].name, terrain: "", phase: "done", build: b } as unknown as PlannerEntry
    async(3600 * 2)
    on_tick(() => {
      const pending = ids.some((id) => getJob(faction.board, id)?.status !== "done" && getJob(faction.board, id)?.status !== "failed")
      stepBuild(entry)
      if (pending) {
        assert(trunk.valid && b.clearJobs.length === 0, `the removed piece stands while swaps run (${b.clearJobs.length} clear jobs)`)
        return
      }
      if (b.upgraded !== true) return
      for (const id of ids) assert(getJob(faction.board, id)?.status === "done", `swap: ${getJob(faction.board, id)?.status ?? "gone"}`)
      assert(b.clearJobs.length === 1, `the removed piece's clear job is queued after the swaps (${b.clearJobs.length})`)
      done()
    })
  })

  // B499 (xx95p93 seed 1212121, 5.5-7.7 h): a build waiting for 3,755 swaps had picked up one belt of the power plant's coal
  // line at the start, a line it does not rework: the plant had no coal all that time.
  test("B499: a build that waits for its swaps leaves every standing belt until then; one that goes on at once does not", () => {
    const lab = createLab(24)
    const faction = createFaction(newFactionName("swap-lines"), { position: at(lab, -8, 6), crew: 1 })
    const s = lab.surface
    const force = faction.force
    const y = math.floor(at(lab, 0, -4).y) + 0.5
    const x0 = math.floor(at(lab, 0, 0).x) + 0.5
    const east = defines.direction.east
    const belt = (dx: number): LuaEntity => s.create_entity({ name: "transport-belt", position: { x: x0 + dx, y }, direction: east, force })!
    const swapped = belt(0)
    const trunk = belt(1)
    const coal = belt(4)
    const chest = s.create_entity({ name: "wooden-chest", position: { x: x0 + 6, y }, force })!
    const swap = addUpgradeJob(faction, swapped, "fast-transport-belt")!
    const line = addClearJob(faction, coal)!
    const other = addClearJob(faction, chest)!
    const b: BuildState = { phase: "clear", faction: faction.name, clearJobs: [line, other], placeJobs: [], failed: [], upgradeJobs: [swap] }
    deferLines(faction, b, game.tick)
    assert(b.clearJobs.length === 2 && getJob(faction.board, line)?.status === "open", "nothing deferred: the build goes on, the pick-up too")
    deferUntilSwapped(faction, b, [trunk], game.tick)
    deferLines(faction, b, game.tick)
    assert(getJob(faction.board, line)?.status === "failed" && (b.clearAfterUpgrade ?? []).indexOf(coal) >= 0, "the coal belt waits for the swaps")
    assert(b.clearJobs.length === 1 && b.clearJobs[0] === other && getJob(faction.board, other)?.status === "open", "the chest is picked up now")
  })

  // B500 (xx95p93 seed 1212121): the two ends of an underground were two swap jobs; for 1.3 h and more one end was fast and
  // the other yellow, and nothing passed.
  test("B500: a rework swaps both ends of an underground belt in one job", () => {
    const lab = createLab(24)
    const faction = createFaction(newFactionName("swap-both"), { position: at(lab, -8, 6), crew: 1 })
    const s = lab.surface
    const force = faction.force
    const y = math.floor(at(lab, 0, -4).y) + 0.5
    const x0 = math.floor(at(lab, -4, 0).x) + 0.5
    const east = defines.direction.east
    const ends = [0, 4, 6, 10].map((dx, i) => s.create_entity({ name: "underground-belt", position: { x: x0 + dx, y }, direction: east, type: i % 2 === 0 ? "input" : "output", force })!)
    const spec = (name: string, dx: number, ioType: "input" | "output"): { name: string; x: number; y: number; dir: number; owner: string; ioType: "input" | "output" } => ({ name, x: x0 + dx, y, dir: east, owner: "r", ioType })
    const swap = (dx: number, io: "input" | "output"): { from: ReturnType<typeof spec>; to: ReturnType<typeof spec> } => ({ from: spec("underground-belt", dx, io), to: spec("fast-underground-belt", dx, io) })
    const a = addUpgradeJob(faction, ends[0], "fast-underground-belt")!
    // The second pair's far end is not in the swaps: it stays on its own.
    const c = addUpgradeJob(faction, ends[2], "fast-underground-belt")!
    const swaps = [swap(0, "input"), swap(4, "output"), swap(6, "input")]
    assert(pairSwap(faction, a, ends[0], swaps) === ends[1], "the near pair goes in one job")
    assert(getJob(faction.board, a)?.materials[0].count === 2, "it needs two")
    assert(pairSwap(faction, c, ends[2], swaps) === undefined && getJob(faction.board, c)?.materials[0].count === 1, "an end whose other end is not swapped goes alone")
    stockpile(lab, faction, -8, 8, { "fast-underground-belt": 3 })
    awaitBoard(faction, 3600, () => {
      const b = s.find_entities_filtered({ name: "fast-underground-belt", force, position: { x: x0, y }, limit: 1 })[0]?.neighbours as LuaEntity | undefined
      assert(b !== undefined && b.position.x === x0 + 4, "the new ends connect")
    })
  })

  // B380 (fx4 seed 11, 5.7-6.4 h): a build with ~1,190 open swaps held its new coal route until every swap was done. The
  // build now stamps its other pieces at once and leaves the tiles of open swaps alone (their yellow belts keep running,
  // never read as stale); it finishes only after the swaps. A swap that failed leaves its old piece standing (a repair
  // replaces it when the flow needs it).
  test("B380: a build places its new pieces while its swaps are open, never picks up a belt waiting for its swap, and finishes after them", () => {
    const lab = createLab(32)
    const faction = createFaction(newFactionName("swap-go-on"), { position: at(lab, -10, 8), crew: 1 })
    stockpile(lab, faction, -8, 10, { "transport-belt": 1 })
    const s = lab.surface
    const force = faction.force
    const y = math.floor(at(lab, 0, -6).y) + 0.5
    const x0 = math.floor(at(lab, 0, 0).x) + 0.5
    const east = defines.direction.east
    const line: LuaEntity[] = []
    for (const dx of [0, 1, 2]) line.push(s.create_entity({ name: "transport-belt", position: { x: x0 + dx, y }, direction: east, force })!)
    const ids = line.map((e) => addUpgradeJob(faction, e, "fast-transport-belt")!)
    // As the rework does: the reworked route's new (fast) pieces are in `extraAdd`, on the tiles of the swaps.
    const fast = [0, 1, 2].map((dx) => ({ name: "fast-transport-belt", x: x0 + dx, y, dir: east, owner: "route:rework" }))
    const fresh = { name: "transport-belt", x: x0, y: y + 4, dir: east, owner: "route:new" }
    const b: BuildState = { phase: "clear", faction: faction.name, clearJobs: [], placeJobs: [], failed: [], parts: { modules: [], routes: [], poles: [] }, extraAdd: [...fast, fresh], upgradeJobs: ids }
    const entry = { id: "swap-go-on", surface: s.name, force: game.forces[force].name, terrain: "", phase: "done", build: b, job: { layout: newLayout() } } as unknown as PlannerEntry
    let stocked = false
    let failedOne = false
    async(3600 * 3)
    on_tick(() => {
      stepBuild(entry)
      const open = ids.filter((id) => getJob(faction.board, id)?.status !== "done" && getJob(faction.board, id)?.status !== "failed").length
      if (!stocked) {
        // No fast belt exists yet: every swap is open. The yellow line stands and the new belt gets built regardless.
        for (const e of line) assert(e.valid, "a belt waiting for its swap is never picked up")
        assert(b.phase !== "done", "the build does not finish while its swaps are open")
        const built = s.find_entities_filtered({ name: "transport-belt", position: { x: fresh.x, y: fresh.y }, force, limit: 1 })[0]
        if (built === undefined) return
        assert(open === 3, `the swaps are still open (${open})`)
        // The swap of the first piece fails (as when its piece is gone or blocked); the other two get their belts.
        failJob(faction.board, ids[0], "test", game.tick)
        failedOne = true
        stockpile(lab, faction, -6, 10, { "fast-transport-belt": 3 })
        stocked = true
        return
      }
      if (b.phase !== "done") return
      assert(failedOne && open === 0, `the build finished after its swaps (${open} open)`)
      for (let i = 0; i < fast.length; i++) {
        const p = fast[i]
        const e = s.find_entities_filtered({ position: { x: p.x, y: p.y }, force, type: "transport-belt", limit: 1 })[0]
        const want = i === 0 ? "transport-belt" : "fast-transport-belt"
        assert(e !== undefined && e.name === want, `${want} at ${p.x},${p.y} (${e?.name ?? "none"})`)
      }
      done()
    })
  })

  // fx1 seed 11 (g85), pre-soak review D1: a plan whose piece lands on a belt another build is picking up (same name,
  // same facing) must not take that belt as its own: the stamp waits for the pickup, then places its own.
  test("fx1 seed 11: a plan's build waits for a belt queued for pickup under its piece", () => {
    const lab = createLab(24)
    const faction = createFaction(newFactionName("leaving"), { position: at(lab, -8, 6), crew: 1 })
    const s = lab.surface
    const force = faction.force
    const x = math.floor(at(lab, 0, -4).x) + 0.5
    const y = math.floor(at(lab, 0, -4).y) + 0.5
    const going = s.create_entity({ name: "transport-belt", position: { x, y }, direction: defines.direction.east, force })!
    const pickup = addClearJob(faction, going)
    const spec = { name: "transport-belt", x, y, dir: defines.direction.east, owner: "route:test" }
    const b: BuildState = { phase: "clear", faction: faction.name, clearJobs: [], placeJobs: [], failed: [], parts: { modules: [], routes: [], poles: [] }, extraAdd: [spec] }
    const entry = { id: "leaving", surface: s.name, force: game.forces[force].name, terrain: "", phase: "done", build: b, job: { layout: newLayout() } } as unknown as PlannerEntry
    stepBuild(entry)
    assert(b.clearJobs.indexOf(pickup) >= 0, `the build adopts the pickup (${b.clearJobs.length} clear jobs)`)
    async(3600)
    on_tick(() => {
      stepBuild(entry)
      if (going.valid || getJob(faction.board, pickup)?.status === "claimed") return
      assert(getJob(faction.board, pickup)?.status === "done", `the old belt was picked up (${getJob(faction.board, pickup)?.status} ${getJob(faction.board, pickup)?.reason})`)
      done()
    })
  })

  // M7d (D83, proposed): a clear job on a cliff, for a faction that can make cliff explosives, is a blast: the crew
  // fetches one explosive from the depot, walks within throwing range and destroys the cliff.
  test("D83: a cliff's clear job is blasted with one cliff explosive from the depot", () => {
    const lab = createLab(40)
    const faction = createFaction(newFactionName("blast"), { position: at(lab, -14, 8), crew: 1 })
    game.forces[faction.force].recipes["cliff-explosives"].enabled = true
    const chest = stockpile(lab, faction, -12, 10, { "cliff-explosives": 3 })
    const cliff = lab.surface.create_entity({ name: "cliff", position: at(lab, 14, -10), cliff_orientation: "west-to-east" } as never)!
    const id = addClearJob(faction, cliff)
    const job = faction.board.jobs[id]
    assert(job.payload.kind === "clear" && job.payload.blast === "cliff-explosives", "the job blasts with cliff explosives")
    awaitBoard(faction, 3600, () => {
      assert(job.status === "done", `clear job: ${job.status} (${job.reason}); ${describeBoard(faction)}`)
      assert(!cliff.valid, "the cliff is gone")
      assert(chest.get_item_count("cliff-explosives") === 2, `one explosive used, ${chest.get_item_count("cliff-explosives")} left`)
    })
  })

  test("M7d.5: robots take down a clear job's tree in range; the job is done (robot-removed)", () => {
    const lab = createLab(32)
    const faction = createFaction(newFactionName("robots-clear"), { position: at(lab, -10, 8), crew: 1 })
    robotScene(lab, faction)
    const tree = lab.surface.create_entity({ name: "tree-01", position: at(lab, 8, -8) })!
    const id = addClearJob(faction, tree)!
    awaitBoard(faction, 3600, () => {
      const job = faction.board.jobs[id]
      assert(job.status === "done" && job.reason === "robot-removed", `clear job: ${job.status} (${job.reason}); ${describeBoard(faction)}`)
      assert(!tree.valid, "the tree is gone")
    })
  })

  test("M7d.5: with a network, a clear job is a deconstruction order at once; a dropped job's order is cancelled", () => {
    const lab = createLab(32)
    const faction = createFaction(newFactionName("robots-orders"), { position: at(lab, -10, 8), crew: 1 })
    robotScene(lab, faction)
    // B347: far outside the network's construction range nothing is marked (a marked entity stops working, and no
    // robot would come): the crew clears it.
    const far = lab.surface.create_entity({ name: "tree-01", position: at(lab, 90, -90) })!
    const farJob = faction.board.jobs[addClearJob(faction, far)]
    assert(!far.to_be_deconstructed() && farJob.payload.kind === "clear" && farJob.payload.robotOrdered !== true, "out of range: not marked")
    failJob(faction.board, farJob.id, "test", game.tick)
    far.destroy()
    // In range: the job is an order at once (the assertions run in this tick, before a robot arrives).
    const kept = lab.surface.create_entity({ name: "tree-01", position: at(lab, 8, -8) })!
    const id = addClearJob(faction, kept)
    assert(kept.to_be_deconstructed(), "marked when the job was made")
    failJob(faction.board, id, "replan", game.tick)
    sweepOrders(faction)
    assert(kept.valid && !kept.to_be_deconstructed(), "the dropped job's order is cancelled")
    assert((faction.deconOrders ?? []).length === 0, "and forgotten")
    // A replan that drops one job and queues another for the same target keeps the order.
    const a = addClearJob(faction, kept)
    addClearJob(faction, kept)
    failJob(faction.board, a, "replan", game.tick)
    sweepOrders(faction)
    assert(kept.to_be_deconstructed(), "the second job keeps the order")
    kept.destroy()
    sweepOrders(faction)
    assert((faction.deconOrders ?? []).length === 0, "a removed target's order is forgotten")
  })

  test("M7d.5: robots upgrade a buffer chest to a passive provider in place: contents kept, the registry follows", () => {
    const lab = createLab(32)
    const faction = createFaction(newFactionName("robots-upgrade"), { position: at(lab, -10, 8), crew: 1 })
    robotScene(lab, faction)
    const chests = lab.surface.find_entities_filtered({ name: "storage-chest", force: faction.force })
    chests[0].insert({ name: "passive-provider-chest", count: 1 })
    const old = lab.surface.create_entity({ name: "iron-chest", position: at(lab, 6.5, -6.5), force: faction.force })!
    registerBuffer(lab.surface, faction.force, old)
    old.insert({ name: "iron-gear-wheel", count: 50 })
    const pos = old.position
    assert(old.order_upgrade({ target: "passive-provider-chest", force: faction.force }), "upgrade ordered")
    async(3600)
    on_tick(() => {
      const now = lab.surface.find_entities_filtered({ position: pos, force: faction.force, type: ["container", "logistic-container"] })[0]
      if (now === undefined || now.name !== "passive-provider-chest") return
      assert(now.get_item_count("iron-gear-wheel") === 50, `contents kept (${now.get_item_count("iron-gear-wheel")})`)
      const listed = bufferChests(faction.force)
      assert(listed.length === 1 && listed[0] === now, `the registry follows the new chest (${listed.length})`)
      const inv = now.get_inventory(defines.inventory.chest)!
      assert(inv.get_bar() === getConfig().moduleBufferSlots + 1, `slot limit kept (bar ${inv.get_bar()})`)
      done()
      return false
    })
  })

  test("B203: robots upgrade the crew's depot chests in the network to storage chests: contents kept, still a depot", () => {
    // User, in-session 2026-11-12: "for robots we need the depots to actually be storage chests".
    const lab = createLab(32)
    const faction = createFaction(newFactionName("robots-depot"), { position: at(lab, -10, 8), crew: 1 })
    robotScene(lab, faction)
    lab.surface.find_entities_filtered({ name: "storage-chest", force: faction.force })[0].insert({ name: "storage-chest", count: 1 })
    const depot = stockpile(lab, faction, 6.5, -6.5, { "iron-gear-wheel": 50 })
    // Outside the network: robots can't reach it, so it stays as it is.
    const far = stockpile(lab, faction, 90.5, -90.5, { "iron-plate": 10 })
    const pos = depot.position
    // B453 (`xf30` seed 46464): the depot's bootstrap site follows the chest, or evicting the site picks nothing up.
    const part: { position: MapPosition; built?: LuaEntity } = { position: pos, built: depot }
    // An earlier depot's part on the same tile is not the new chest.
    const gone: { position: MapPosition; built?: LuaEntity } = { position: pos, built: depot }
    async(3600)
    on_tick(() => {
      // Only for the call: a brain changes how the crew works.
      faction.brain = { sites: [{ kind: "depot", status: "built", parts: [part] }, { kind: "depot", status: "retired", parts: [gone] }] } as unknown as NonNullable<typeof faction.brain>
      orderDepotUpgrades(faction, lab.surface, game.forces[faction.force], "storage-chest")
      faction.brain = undefined
      const now = lab.surface.find_entities_filtered({ position: pos, force: faction.force, type: ["container", "logistic-container"] })[0]
      if (now === undefined || now.name !== "storage-chest" || faction.stockpiles.indexOf(now) < 0) return
      assert(part.built !== undefined && part.built.valid && part.built === now, "the site's part is the new chest")
      assert(gone.built?.valid !== true, "a retired site's part is left alone")
      assert(now.get_item_count("iron-gear-wheel") === 50, `contents kept (${now.get_item_count("iron-gear-wheel")})`)
      assert(far.valid && far.name === "iron-chest" && !far.to_be_upgraded(), "the depot chest outside the network is left alone")
      assert((faction.depotUpgrades ?? []).length === 0, "no order left waiting")
      done()
      return false
    })
  })

  test("M7d.5: the crew leaves place jobs the robots can do now to them (factory-robot-first-seconds)", () => {
    // The crew has belts of its own next to it, yet the robots build every ghost.
    const lab = createLab(32)
    const faction = createFaction(newFactionName("robots-first"), { position: at(lab, -10, 8), crew: 1 })
    const own = stockpile(lab, faction, -8.5, 10.5, { "transport-belt": 6 })
    const ids = robotScene(lab, faction)
    awaitBoard(faction, 3600, () => {
      for (const id of ids) {
        const job = faction.board.jobs[id]
        assert(job.status === "done" && job.reason === "robot-built", `job ${id}: ${job.status} (${job.reason}); ${describeBoard(faction)}`)
      }
      assert(own.get_item_count("transport-belt") === 6, `the crew's belts stay (${own.get_item_count("transport-belt")})`)
    })
  })

  test("a crew member's death releases its claims and the other finishes the build", () => {
    const lab = createLab(32)
    const faction = createFaction(newFactionName("death"), { position: at(lab, 0, 12), crew: 2 })
    const layout = smeltingLayout(lab, faction.force, 0, 0)
    // Surplus: the dead member's inventory is lost with it.
    stockpile(lab, faction, 0.5, 8.5, layout.bill, 15)
    planGhosts(faction, { fuel: FUEL })
    const victim = storage.crew[faction.crew[0]]
    const survivor = storage.crew[faction.crew[1]]
    let killedAt: number | undefined
    let held: number[] = []
    on_tick((tick) => {
      if (killedAt !== undefined) {
        if (tick === killedAt + 1) {
          const board = faction.board
          for (const id of held) {
            const job = board.jobs[id]
            assert(job.claimedBy !== victim.id, `job ${id} still held by the dead member`)
            assert(job.kind === "haul" ? job.status === "failed" : job.status !== "claimed" || job.claimedBy === survivor.id, `job ${id} released`)
          }
          assert(victim.dead && victim.claims.length === 0, "member marked dead")
        }
        return
      }
      // Kill it mid-batch: holding claims, with some placements already done.
      if (victim.claims.length >= 2 && victim.stats.jobsDone >= 3) {
        held = [...victim.claims]
        killedAt = tick
        victim.character.die()
      }
    })
    awaitBoard(faction, 8000, () => {
      assert(killedAt !== undefined, "the member was killed mid-build")
      assert(faction.board.counters.failures === 0, describeBoard(faction))
      assertPlannedBuilt(lab, layout, faction.force)
      assert(faction.board.counters.doubleClaims === 0)
      const audit = auditClaims(faction.board)
      assert(audit === undefined, audit)
      log(`[m2] death: killed holding ${held.length} claims; survivor finished (${survivor.stats.jobsDone} jobs)`)
    })
  })

  // Crew respawn (user, in-session 2026-12-17: "Respawning dead crewmates is fine on a cooldown, just like in the actual
  // game"). B377: members killed by cars were never replaced (dv1 seed 222 ran on two of four for the rest of the game).
  test("crew respawn: a dead member is replaced at the faction's spawn after crew-respawn-seconds, and the new one works", () => {
    setConfigOverride("crewRespawnSeconds", 2)
    const lab = createLab(32)
    const spawn = at(lab, 0, 12)
    const faction = createFaction(newFactionName("respawn"), { position: spawn, crew: 1 })
    const victim = storage.crew[faction.crew[0]]
    const layout = smeltingLayout(lab, faction.force, 0, 0)
    stockpile(lab, faction, 0.5, 8.5, layout.bill, 15)
    let killedAt: number | undefined
    on_tick((tick) => {
      if (killedAt === undefined) {
        if (victim.stats.jobsDone < 2) return
        killedAt = tick
        victim.character.die()
        return
      }
      if (tick < killedAt + 120) {
        assert(victim.replacedBy === undefined, `respawned before the delay (${tick - killedAt} ticks)`)
        return
      }
      if (tick < killedAt + 125) return
      assert(victim.dead && victim.replacedBy !== undefined, "the dead member was replaced after the delay")
    })
    planGhosts(faction, { fuel: FUEL })
    awaitBoard(faction, 8000, () => {
      assert(killedAt !== undefined && victim.replacedBy !== undefined, "the member died and was replaced")
      const fresh = storage.crew[victim.replacedBy!]
      assert(fresh !== undefined && !fresh.dead && fresh.character.valid, "the new member is alive")
      assert(faction.crew.length === 2 && faction.crew.indexOf(fresh.id) >= 0, `the crew lists both (${faction.crew.length})`)
      assert(fresh.stats.jobsDone > 0, "the new member finished the build")
      assert(faction.board.counters.failures === 0, describeBoard(faction))
      assertPlannedBuilt(lab, layout, faction.force)
      const sp = faction.spawn
      assert(sp !== undefined && math.abs(sp.x - spawn.x) <= 2 && math.abs(sp.y - spawn.y) <= 2, "the faction keeps its spawn (where the crew appeared)")
    })
  })

  test("two factions build concurrently without taking each other's jobs or materials", () => {
    const labA = createLab(32)
    const labB = createLab(32)
    const a = createFaction(newFactionName("a"), { position: at(labA, 0, 12), crew: 2 })
    const b = createFaction(newFactionName("b"), { position: at(labB, 0, 12), crew: 2 })
    const layoutA = smeltingLayout(labA, a.force, 0, 0)
    const layoutB = smeltingLayout(labB, b.force, 0, 0)
    const chestA = stockpile(labA, a, 0.5, 8.5, layoutA.bill)
    const chestB = stockpile(labB, b, 0.5, 8.5, layoutB.bill)
    planGhosts(a, { fuel: FUEL })
    planGhosts(b, { fuel: FUEL })
    assert(a.board.active.length === 50 && b.board.active.length === 50, "each faction planned only its own ghosts")
    async(8000)
    on_tick(() => {
      if (a.board.active.length > 0 || b.board.active.length > 0) return
      for (const [faction, lab, layout, chest] of [
        [a, labA, layoutA, chestA],
        [b, labB, layoutB, chestB],
      ] as const) {
        assert(faction.board.counters.failures === 0, describeBoard(faction))
        assertPlannedBuilt(lab, layout, faction.force)
        assert(chest.get_inventory(defines.inventory.chest)!.is_empty(), `${faction.name}: its own stockpile used up exactly`)
        for (const e of faction.board.claimLog) assert(faction.crew.indexOf(e.member) >= 0 || e.member === 0, `${faction.name}: claim by outsider ${e.member}`)
        const audit = auditClaims(faction.board)
        assert(audit === undefined, audit)
      }
      // Each crew member only ever stood in its own faction's lab.
      for (const [faction, lab] of [
        [a, labA],
        [b, labB],
      ] as const) {
        for (const id of faction.crew) {
          const p = storage.crew[id].character.position
          assert(math.abs(p.x - lab.origin.x) <= lab.radius, `${faction.name} crew stayed home`)
        }
      }
      done()
    })
  })

  test("D38: a crew member crafts in the background while it builds (queues the craft, walks and places, collects it)", () => {
    // The same scenario twice: crafting standing at the depot (crew-background-crafts 0), then in the background.
    // A craft job (40 gears, 20 s) and 16 chests to place 24 tiles away, one crew member.
    const run = (background: number, then: (ticks: number, faction: FactionState) => void): void => {
      setConfigOverride("crewBackgroundCrafts", background)
      const lab = createLab(32)
      const faction = createFaction(newFactionName(`bgcraft${background}`), { position: at(lab, 0, 0), crew: 1 })
      faction.depositBetweenJobs = true
      const pile = lab.surface.create_entity({ name: "wooden-chest", position: at(lab, 0.5, 2.5), force: faction.force })!
      pile.insert({ name: "iron-plate", count: 80 })
      pile.insert({ name: "wooden-chest", count: 16 })
      addStockpile(faction, pile)
      for (let i = 0; i < 16; i++) lab.surface.create_entity({ name: "entity-ghost", inner_name: "wooden-chest", position: at(lab, 24.5 + 2 * (i % 2), -4 + math.floor(i / 2) + 0.5), force: faction.force })
      const tick = game.tick
      addJob(faction.board, { kind: "craft", pos: pile.position, materials: [{ item: "iron-plate", count: 80 }], payload: { kind: "craft", recipe: "iron-gear-wheel", count: 40, item: "iron-gear-wheel", deliverTo: pile } }, tick)
      planGhosts(faction, {})
      on_tick(() => {
        if (faction.board.active.length > 0) return
        if (storage.crew[faction.crew[0]].actions.length > 0) return
        then(game.tick - tick, faction)
        return false
      })
    }
    async(12000)
    run(0, (standing, f0) => {
      assert(f0.board.counters.completions === f0.board.counters.added, describeBoard(f0))
      run(1, (background, f1) => {
        assert(f1.board.counters.completions === f1.board.counters.added, describeBoard(f1))
        const m = storage.crew[f1.crew[0]]
        assert((m.stats.backgroundCrafts ?? 0) >= 1, "the craft ran in the background")
        assert(f1.stockpiles[0].get_item_count("iron-gear-wheel") === 40, "40 gears delivered to the depot")
        log(`[d38] craft + build: standing ${standing} ticks, in the background ${background} ticks`)
        // B117: the member keeps the chests between placements in both runs (1521 vs 1402 ticks), which narrowed the gap.
        assert(background < standing - 100, `background crafting saves time: ${background} vs ${standing} ticks`)
        done()
      })
    })
  })

  test("B561: work taken along with a craft goes by age too: a far job that waited comes before a near new one", () => {
    // The craft is picked first (priority 100) and runs while the member works. Both pick-ups have priority 90; the far one is
    // 10 game-min old, which counts as 200 tiles nearer (B374). Before, the pick beside a craft was the nearest job.
    setConfigOverride("crewBackgroundCrafts", 1)
    const lab = createLab(32)
    const faction = createFaction(newFactionName("aged"), { position: at(lab, 0, 0), crew: 1 })
    faction.depositBetweenJobs = true
    const pile = lab.surface.create_entity({ name: "wooden-chest", position: at(lab, 0.5, 2.5), force: faction.force })!
    pile.insert({ name: "iron-plate", count: 80 })
    addStockpile(faction, pile)
    const far = lab.surface.create_entity({ name: "transport-belt", position: at(lab, -26.5, 0.5), force: faction.force })!
    const near = lab.surface.create_entity({ name: "transport-belt", position: at(lab, 14.5, 0.5), force: faction.force })!
    addJob(faction.board, { kind: "craft", pos: pile.position, priority: 100, materials: [{ item: "iron-plate", count: 80 }], payload: { kind: "craft", recipe: "iron-gear-wheel", count: 40, item: "iron-gear-wheel", deliverTo: pile } }, game.tick)
    addClearJob(faction, near, 90)
    const old = addClearJob(faction, far, 90)
    getJob(faction.board, old!)!.createdTick = game.tick - 36000
    async(6000)
    on_tick(() => {
      if (far.valid && near.valid) return
      assert(near.valid && !far.valid, "the job that waited is done first")
      assert((storage.crew[faction.crew[0]].stats.backgroundCrafts ?? 0) >= 1, "beside the craft")
      done()
      return false
    })
  })

  test("P131: one member takes a load to a build nobody worked on for long; the other goes on, power work comes first", () => {
    const lab = createLab(64)
    const faction = createFaction(newFactionName("turn"), { position: at(lab, 0, 0), crew: 2 })
    faction.depositBetweenJobs = true
    addStockpile(faction, lab.surface.create_entity({ name: "wooden-chest", position: at(lab, 0.5, 2.5), force: faction.force })!)
    const belt = (x: number, y: number): LuaEntity => lab.surface.create_entity({ name: "transport-belt", position: at(lab, x, y), force: faction.force })!
    // Plain work far out, more urgent work without end near the crew, and one power job.
    const far = [belt(-40.5, 0.5), belt(-40.5, 1.5), belt(-40.5, 2.5)]
    const jobs = far.map((e) => addClearJob(faction, e, 90)!)
    const near: LuaEntity[] = []
    for (let x = 0; x < 16; x++) for (let y = 0; y < 12; y++) near.push(belt(10.5 + x * 2, -11.5 + y * 2))
    for (const e of near) addClearJob(faction, e, 95)
    const power = belt(20.5, 30.5)
    addClearJob(faction, power, 100)
    faction.neglected = [{ goal: "g1", since: 0, jobs }]
    let most = 0
    async(7200)
    on_tick(() => {
      let turns = 0
      for (const id of faction.crew) if (storage.crew[id].turn !== undefined) turns++
      most = math.max(most, turns)
      if (far.some((e) => e.valid) || faction.turnEnded?.g1 === undefined) return
      assert(near.some((e) => e.valid), "the far build did not wait for the end of the more urgent work")
      assert(!power.valid, "the power work went before it")
      assert(most === 1, `${most} members had a turn at once (want 1)`)
      let took = 0
      for (const id of faction.crew) took += storage.crew[id].stats.turns ?? 0
      assert(took === 1, `${took} loads for one turn`)
      // Review: until the next look the ended turn's build is still listed; it gets no second turn.
      for (const id of faction.crew) assert(storage.crew[id].turn === undefined, "a second turn at once")
      done()
      return false
    })
  })

  test("P131: the member whose turn it is makes the missing parts first, then places them", () => {
    const lab = createLab(64)
    const faction = createFaction(newFactionName("turnparts"), { position: at(lab, 0, 0), crew: 1 })
    faction.depositBetweenJobs = true
    const pile = lab.surface.create_entity({ name: "wooden-chest", position: at(lab, 0.5, 2.5), force: faction.force })!
    pile.insert({ name: "iron-plate", count: 40 })
    addStockpile(faction, pile)
    const near: LuaEntity[] = []
    for (let x = 0; x < 16; x++) for (let y = 0; y < 12; y++) near.push(lab.surface.create_entity({ name: "transport-belt", position: at(lab, 10.5 + x * 2, -11.5 + y * 2), force: faction.force })!)
    for (const e of near) addClearJob(faction, e, 95)
    lab.surface.create_entity({ name: "entity-ghost", inner_name: "iron-chest", position: at(lab, -30.5, 0.5), force: faction.force })
    planGhosts(faction)
    const place = faction.board.active.filter((id) => faction.board.jobs[id].kind === "place")
    assert(place.length === 1, "one chest to place")
    addJob(faction.board, { kind: "craft", pos: pile.position, priority: 50, materials: [{ item: "iron-plate", count: 8 }], payload: { kind: "craft", recipe: "iron-chest", count: 1, item: "iron-chest", deliverTo: pile } }, game.tick)
    faction.neglected = [{ goal: "g1", since: 0, jobs: [...place] }]
    async(7200)
    on_tick(() => {
      if (lab.surface.count_entities_filtered({ name: "iron-chest", force: faction.force }) === 0) return
      assert(near.some((e) => e.valid), "before the more urgent work was over")
      done()
      return false
    })
  })

  test("B429: a member waiting for its hand-crafts does ready work above their priority, then collects and delivers them", () => {
    // Crew of 1, priority-50 craft of 80 gears (40 s) and nothing else. Once it waits: a pick-up at 90 and one at 40.
    const lab = createLab(32)
    const faction = createFaction(newFactionName("carry"), { position: at(lab, 0, 0), crew: 1 })
    faction.depositBetweenJobs = true
    const pile = lab.surface.create_entity({ name: "wooden-chest", position: at(lab, 0.5, 2.5), force: faction.force })!
    pile.insert({ name: "iron-plate", count: 160 })
    addStockpile(faction, pile)
    const urgent = lab.surface.create_entity({ name: "transport-belt", position: at(lab, 15.5, 0.5), force: faction.force })!
    const chore = lab.surface.create_entity({ name: "wooden-chest", position: at(lab, -14.5, 0.5), force: faction.force })!
    const start = game.tick
    const craft = (count: number): void => {
      addJob(faction.board, { kind: "craft", pos: pile.position, priority: 50, materials: [{ item: "iron-plate", count: count * 2 }], payload: { kind: "craft", recipe: "iron-gear-wheel", count, item: "iron-gear-wheel", deliverTo: pile } }, start)
    }
    craft(40)
    craft(40)
    let urgentGone: number | undefined
    let craftingThen = false
    let choreGone: number | undefined
    let delivered: number | undefined
    let queued = false
    async(9000)
    on_tick(() => {
      const m = storage.crew[faction.crew[0]]
      if (!queued && game.tick >= start + 400) {
        queued = true
        assert(m.character.crafting_queue_size > 0, "the member is crafting")
        addClearJob(faction, chore, 40)
        addClearJob(faction, urgent, 90)
      }
      if (!queued) return
      if (urgentGone === undefined && !urgent.valid) {
        urgentGone = game.tick - start
        craftingThen = m.character.crafting_queue_size > 0
      }
      if (choreGone === undefined && !chore.valid) choreGone = game.tick - start
      if (delivered === undefined && pile.get_item_count("iron-gear-wheel") === 80) delivered = game.tick - start
      if (faction.board.active.length > 0 || m.actions.length > 0) return
      log(`[b429] urgent pick-up at ${urgentGone ?? -1}, gears delivered at ${delivered ?? -1}, chore at ${choreGone ?? -1}`)
      assert(urgentGone !== undefined && craftingThen, "the urgent pick-up was done while the gears were still being crafted")
      assert(delivered !== undefined && choreGone !== undefined && delivered < choreGone, "a job below the crafts' priority waited for them")
      assert(faction.board.counters.completions === faction.board.counters.added, describeBoard(faction))
      assert(m.stats.craftsCarried === 1, `one batch was taken along: ${m.stats.craftsCarried ?? 0}`)
      assert(pile.get_item_count("iron-plate") === 0 && pile.get_item_count("transport-belt") === 1, "the plates are used and the belt is in the depot")
      done()
      return false
    })
  })

  test("B232: a depositing member tops up nearby machines with what the depot holds a lot of, and only that", () => {
    // fade-222 (min 751): 15,000 coal filled every depot and ~4,000 more sat in each pocket. User, in-session 2026-11-18:
    // put raw materials back where they are used, "only when there's a lot of resources, and opportunistically".
    const lab = createLab(24)
    const faction = createFaction(newFactionName("sinks"), { position: at(lab, 0, 0), crew: 1 })
    faction.depositBetweenJobs = true
    const pile = lab.surface.create_entity({ name: "steel-chest", position: at(lab, 0.5, 4.5), force: faction.force })!
    pile.insert({ name: "coal", count: 1000 })
    pile.insert({ name: "iron-ore", count: 100 })
    addStockpile(faction, pile)
    const ironFurnace = lab.surface.create_entity({ name: "stone-furnace", position: at(lab, 8, 0), force: faction.force })!
    ironFurnace.get_inventory(defines.inventory.furnace_source)!.insert({ name: "iron-ore", count: 10 })
    const copperFurnace = lab.surface.create_entity({ name: "stone-furnace", position: at(lab, 8, 4), force: faction.force })!
    copperFurnace.get_inventory(defines.inventory.furnace_source)!.insert({ name: "copper-ore", count: 10 })
    const member = storage.crew[faction.crew[0]]
    member.character.insert({ name: "coal", count: 200 })
    member.character.insert({ name: "iron-ore", count: 100 })
    const check = (got: number, want: number, what: string): void => {
      assert(got === want, `${what}: ${got}, want ${want}`)
    }
    async(3600)
    on_tick(() => {
      if (member.character.get_item_count("coal") > 0 || member.character.get_item_count("iron-ore") > 0 || member.actions.length > 0) return
      // A furnace's fuel slot holds 50; it may have burnt one since.
      const fuel = (e: LuaEntity): number => e.get_fuel_inventory()!.get_item_count("coal") + (e.burner!.currently_burning !== undefined ? 1 : 0)
      check(fuel(ironFurnace), 50, "the iron furnace was fuelled")
      check(fuel(copperFurnace), 50, "the copper furnace was fuelled")
      // 100 iron ore in the depot is not a lot (under 20 stacks): the ore goes to the depot.
      const ore = ironFurnace.get_inventory(defines.inventory.furnace_source)!.get_item_count("iron-ore")
      assert(ore <= 10, `no ore without a surplus: ${ore}`)
      check(copperFurnace.get_inventory(defines.inventory.furnace_source)!.get_item_count("iron-ore"), 0, "no iron ore into a copper furnace")
      check(pile.get_item_count("coal"), 1100, "the rest of the coal went to the depot")
      check(pile.get_item_count("iron-ore"), 200, "the ore went to the depot")
      done()
      return false
    })
  })

  test("every job kind runs: gather, craft, clear, fuel", () => {
    const lab = createLab(24)
    const faction = createFaction(newFactionName("kinds"), { position: at(lab, 0, 0), crew: 1 })
    const ore = lab.surface.create_entity({ name: "iron-ore", position: at(lab, 6.5, 0.5), amount: 50 })!
    const sink = lab.surface.create_entity({ name: "wooden-chest", position: at(lab, 4.5, 2.5), force: faction.force })!
    const tree = lab.surface.create_entity({ name: "tree-01", position: at(lab, -6.5, 3.5) })!
    const furnace = lab.surface.create_entity({ name: "stone-furnace", position: at(lab, -4, -4), force: faction.force })!
    const pile = lab.surface.create_entity({ name: "wooden-chest", position: at(lab, 0.5, 4.5), force: faction.force })!
    pile.insert({ name: "iron-plate", count: 4 })
    pile.insert({ name: "coal", count: 3 })
    addStockpile(faction, pile)
    const tick = game.tick
    const board = faction.board
    addJob(board, { kind: "gather", pos: ore.position, payload: { kind: "gather", item: "iron-ore", count: 2, target: ore, deliverTo: sink } }, tick)
    addJob(board, { kind: "craft", pos: { x: 0, y: 0 }, materials: [{ item: "iron-plate", count: 4 }], payload: { kind: "craft", recipe: "iron-gear-wheel", count: 2 } }, tick)
    addJob(board, { kind: "clear", pos: tree.position, payload: { kind: "clear", target: tree } }, tick)
    addJob(board, { kind: "fuel", pos: furnace.position, materials: [{ item: "coal", count: 3 }], payload: { kind: "fuel", item: "coal", count: 3, target: furnace } }, tick)
    const character = storage.crew[faction.crew[0]].character
    awaitBoard(faction, 3000, () => {
      assert(board.counters.completions === board.counters.added, describeBoard(faction))
      assert(sink.get_item_count("iron-ore") === 2, "gathered ore delivered")
      assert(itemCount(character, "iron-gear-wheel") === 2, "crafted from stockpiled plates")
      assert(!tree.valid && itemCount(character, "wood") > 0, "tree cleared")
      assert(furnace.get_fuel_inventory()!.get_item_count("coal") === 3, "furnace fuelled")
    })
  })

  test("a build resumes after a save/reload mid-build", () => {
    const lab = createLab(32)
    const faction = createFaction(newFactionName("reload"), { position: at(lab, 0, 12), crew: 2 })
    const layout = smeltingLayout(lab, faction.force, 0, 0)
    stockpile(lab, faction, 0.5, 8.5, layout.bill)
    planGhosts(faction, { fuel: FUEL })
    storage.testScratch = { faction: faction.name, labOrigin: lab.origin, labRadius: lab.radius, planned: layout.planned }
    // Reload mid-build: once some jobs are done and most are not.
    async(2000)
    on_tick(() => {
      const c = faction.board.counters
      if (c.completions < 10) return
      assert(faction.board.active.length > 20, `mid-build: ${describeBoard(faction)}`)
      storage.testScratch!.doneBeforeReload = c.completions
      done()
      return false
    })
  }).after_reload_script(() => {
    const scratch = storage.testScratch!
    const faction = storage.factions[scratch.faction as string]
    const lab: Lab = { surface: game.surfaces[1], origin: scratch.labOrigin as MapPosition, radius: scratch.labRadius as number }
    assert(faction.board.active.length > 0, "still building after the reload")
    awaitBoard(faction, 6000, () => {
      assert(faction.board.counters.failures === 0, describeBoard(faction))
      assert(faction.board.counters.completions > (scratch.doneBeforeReload as number))
      assertPlannedBuilt(lab, { bill: {}, ghosts: 40, planned: scratch.planned as Layout["planned"] }, faction.force)
      const audit = auditClaims(faction.board)
      assert(audit === undefined, audit)
      storage.testScratch = undefined
    })
  })

  test("M6: a member boxed in by its own build picks up a pipe, gets out, does its job and the pipe is re-placed", () => {
    const lab = createLab(24)
    const faction = createFaction("m6-boxed", { position: at(lab, 0, 0), crew: 1, starterItems: {} })
    // A closed ring of pipes around the member (pipes collide with characters).
    let ring = 0
    for (let x = -2; x <= 2; x++) {
      for (let y = -2; y <= 2; y++) {
        if (math.abs(x) !== 2 && math.abs(y) !== 2) continue
        lab.surface.create_entity({ name: "pipe", position: at(lab, x, y), force: faction.force })
        ring++
      }
    }
    const chest = lab.surface.create_entity({ name: "iron-chest", position: at(lab, 10.5, 0.5), force: faction.force })!
    chest.insert({ name: "wooden-chest", count: 1 })
    addStockpile(faction, chest)
    const ghost = lab.surface.create_entity({ name: "entity-ghost", inner_name: "wooden-chest", position: at(lab, 10.5, 6.5), force: faction.force })!
    void ghost
    planGhosts(faction)
    async(60 * 60 * 5)
    on_tick(() => {
      const built = lab.surface.count_entities_filtered({ name: "wooden-chest", force: faction.force }) === 1
      const pipes = lab.surface.count_entities_filtered({ name: "pipe", force: faction.force, area: [at(lab, -3, -3), at(lab, 3, 3)] })
      if (!built || pipes !== ring) return
      const m = storage.crew[faction.crew[0]]
      assert((m.stats.unboxed ?? 0) >= 1, "it picked something up to get out")
      log(`[m6] boxed-in member got out (${m.stats.unboxed} pick-ups), built the chest and re-placed the ring at tick ${game.tick}`)
      done()
      return false
    })
  })

  // B587 (rand20 seed 5387208, min 333-368): the inserter chosen first stood under a tree the walled-in member could not
  // reach, so it could not be taken up; it was chosen again 1,360 times, and the pipes that blocked the member never.
  test("B587: a pick-up that cannot be done from inside an enclosure gives the next piece its turn", () => {
    const lab = createLab(24)
    const faction = createFaction("b587-turns", { position: at(lab, 0.5, 0.5), crew: 1, starterItems: {} })
    // One free tile: the member stays where the inserter is in reach and the tree is not.
    for (let x = 0; x <= 2; x++) {
      for (let y = 0; y <= 2; y++) {
        if (x === 1 && y === 1) continue
        lab.surface.create_entity({ name: "pipe", position: at(lab, x - 0.5, y - 0.5), force: faction.force })
      }
    }
    const inserter = lab.surface.create_entity({ name: "burner-inserter", position: at(lab, 3.5, 1.5), force: faction.force })!
    lab.surface.create_entity({ name: "tree-01", position: at(lab, 3.6, 2.8) })
    const chest = lab.surface.create_entity({ name: "iron-chest", position: at(lab, 10.5, 0.5), force: faction.force })!
    chest.insert({ name: "wooden-chest", count: 1 })
    addStockpile(faction, chest)
    lab.surface.create_entity({ name: "entity-ghost", inner_name: "wooden-chest", position: at(lab, 10.5, 6.5), force: faction.force })
    planGhosts(faction)
    awaitEscape(
      faction,
      60 * 60 * 3,
      () => lab.surface.count_entities_filtered({ name: "wooden-chest", force: faction.force }) === 1,
      () => {
        const m = storage.crew[faction.crew[0]]
        assert(inserter.valid, "the inserter under the tree could be taken up: the test no longer shows the case")
        assert((m.stats.unboxed ?? 0) >= 2 && (m.stats.unboxed ?? 0) <= 4, `the inserter once, then a pipe: ${m.stats.unboxed ?? 0} pick-ups`)
      },
    )
  })

  // B587 review: the only own piece in reach cannot be taken up; the rocks around the member can be mined.
  test("B587: when its only own piece in reach had its turn, a walled-in member mines its way out", () => {
    const lab = createLab(24)
    const faction = createFaction("b587-rocks", { position: at(lab, 0.5, 0.5), crew: 1, starterItems: {} })
    for (const [x, y] of [[-1.4, 0.5], [2.4, 0.5], [0.5, -1.4], [0.5, 2.4], [-1.2, -1.2], [2.2, -1.2], [-1.2, 2.2], [2.2, 2.2]]) lab.surface.create_entity({ name: "big-rock", position: at(lab, x, y) })
    const inserter = lab.surface.create_entity({ name: "burner-inserter", position: at(lab, 3.5, 1.5), force: faction.force })!
    lab.surface.create_entity({ name: "tree-01", position: at(lab, 3.6, 2.8) })
    const chest = lab.surface.create_entity({ name: "iron-chest", position: at(lab, 10.5, 0.5), force: faction.force })!
    chest.insert({ name: "wooden-chest", count: 1 })
    addStockpile(faction, chest)
    lab.surface.create_entity({ name: "entity-ghost", inner_name: "wooden-chest", position: at(lab, 10.5, 6.5), force: faction.force })
    planGhosts(faction)
    awaitEscape(
      faction,
      60 * 60 * 5,
      () => lab.surface.count_entities_filtered({ name: "wooden-chest", force: faction.force }) === 1,
      () => {
        const m = storage.crew[faction.crew[0]]
        assert(inserter.valid && (m.stats.unboxed ?? 0) >= 2, `the inserter first, then the rocks: ${m.stats.unboxed ?? 0}`)
      },
    )
  })

  // B513 (ch10fix seed 98765, 10.8-16 h): between two boilers and a pipe, with the boilers' coal belt in reach: the belt was
  // picked up and re-placed for 5 game-hours, though a character walks over belts.
  test("B513: a boxed-in member leaves belts alone and picks up what blocks it", () => {
    const lab = createLab(24)
    const faction = createFaction("b513-belts", { position: at(lab, 0, 0), crew: 1, starterItems: {} })
    for (let x = -2; x <= 2; x++) {
      for (let y = -2; y <= 2; y++) {
        if (math.abs(x) !== 2 && math.abs(y) !== 2) continue
        lab.surface.create_entity({ name: "pipe", position: at(lab, x, y), force: faction.force })
      }
    }
    // Belt pieces inside the ring, nearer than any pipe.
    const belts = [["transport-belt", 1.5, 1.5], ["transport-belt", -0.5, 1.5], ["underground-belt", 1.5, -0.5]].map(([name, x, y]) => lab.surface.create_entity({ name: name as string, position: at(lab, x as number, y as number), force: faction.force } as never)!)
    const chest = lab.surface.create_entity({ name: "iron-chest", position: at(lab, 10.5, 0.5), force: faction.force })!
    chest.insert({ name: "wooden-chest", count: 1 })
    addStockpile(faction, chest)
    lab.surface.create_entity({ name: "entity-ghost", inner_name: "wooden-chest", position: at(lab, 10.5, 6.5), force: faction.force })
    planGhosts(faction)
    awaitEscape(
      faction,
      60 * 60 * 5,
      () => lab.surface.count_entities_filtered({ name: "wooden-chest", force: faction.force }) === 1,
      () => {
        const m = storage.crew[faction.crew[0]]
        assert((m.stats.unboxed ?? 0) >= 1, "it picked something up to get out")
        for (const b of belts) assert(b.valid, "a belt piece was picked up")
      },
    )
  })

  test("B42: a boxed-in member that picks up an entity scheduled for removal does its clear job and does not re-place it", () => {
    const lab = createLab(24)
    const faction = createFaction("b42-cleared", { position: at(lab, 0, 0), crew: 1, starterItems: {} })
    // A closed ring of walls with one pipe in it: the escape picks up the pipe first (walls rank last), and the pipe is
    // what the planner wants gone (an obsolete route piece in report 125521).
    let pipe: LuaEntity | undefined
    for (let x = -2; x <= 2; x++) {
      for (let y = -2; y <= 2; y++) {
        if (math.abs(x) !== 2 && math.abs(y) !== 2) continue
        const name = x === 2 && y === 0 ? "pipe" : "stone-wall"
        const e = lab.surface.create_entity({ name, position: at(lab, x, y), force: faction.force })!
        if (name === "pipe") pipe = e
      }
    }
    const pipePos = pipe!.position
    // Below the place jobs' priority: the member tries the three chest ghosts outside first, fails to walk to each
    // and is boxed in before it would do the clear job from inside (the pipe is in reach).
    const clearId = addClearJob(faction, pipe!, -1)
    const chest = lab.surface.create_entity({ name: "iron-chest", position: at(lab, 10.5, 0.5), force: faction.force })!
    chest.insert({ name: "wooden-chest", count: 3 })
    addStockpile(faction, chest)
    for (const [x, y] of [[10.5, 8.5], [-9.5, 8.5], [0.5, -9.5]]) {
      lab.surface.create_entity({ name: "entity-ghost", inner_name: "wooden-chest", position: at(lab, x, y), force: faction.force })
    }
    planGhosts(faction)
    awaitEscape(
      faction,
      60 * 60 * 5,
      () => lab.surface.count_entities_filtered({ name: "wooden-chest", force: faction.force }) === 3,
      () => {
        const m = storage.crew[faction.crew[0]]
        const job = faction.board.jobs[clearId]
        assert((m.stats.unboxed ?? 0) >= 1, `it picked nothing up to get out: pipe ${lab.surface.count_entities_filtered({ name: "pipe", position: pipePos })}, ${describeBoard(faction)}`)
        assert(job.status === "done" && job.doneBy === m.id, `clear job ${job.status} by ${tostring(job.doneBy)}: ${describeBoard(faction)}`)
        const back = lab.surface.count_entities_filtered({ name: "pipe", position: pipePos })
        const ghost = lab.surface.count_entities_filtered({ ghost_name: "pipe", position: pipePos })
        assert(back === 0 && ghost === 0, `the cleared pipe came back: ${back} entity, ${ghost} ghost`)
        log(`[b42] boxed-in member did clear job ${clearId} on its way out, no ghost, built the chests at tick ${game.tick}`)
      },
    )
  })

  test("B22: a member boxed in behind trees mines its way out", () => {
    const lab = createLab(32)
    const faction = createFaction("b22-trees", { position: at(lab, 4.5, 4.5), crew: 1, starterItems: {} })
    const names: string[] = []
    for (const [name, proto] of pairs(prototypes.get_entity_filtered([{ filter: "type", type: "tree" }]))) {
      if (proto.mineable_properties.minable && proto.autoplace_specification !== undefined) names.push(name as string)
    }
    names.sort()
    // Two staggered rings of trees around the member: together they seal it off, while the nearest trees sit
    // inside the short hand-mining reach so the member can mine without walking (which is what fails).
    let planted = 0
    for (const [r, n, turn] of [[1.7, 12, 0], [2.5, 16, 0.5 / 2.5]] as [number, number, number][]) {
      for (let k = 0; k < n; k++) {
        const a = (k / n) * 2 * math.pi + turn
        const tree = lab.surface.create_entity({
          name: names[(k + (r === 1.7 ? 0 : 1)) % math.min(3, names.length)],
          position: { x: lab.origin.x + 4.5 + r * math.cos(a), y: lab.origin.y + 4.5 + r * math.sin(a) },
        })
        if (tree) planted++
      }
    }
    assert(planted >= 20, `trees planted ${planted}`)
    stockpile(lab, faction, 14.5, 4.5, { "wooden-chest": 1 })
    const ghost = lab.surface.create_entity({ name: "entity-ghost", inner_name: "wooden-chest", position: at(lab, 14.5, -3.5), force: faction.force })!
    void ghost
    planGhosts(faction)
    awaitEscape(
      faction,
      60 * 60 * 5,
      () =>
        lab.surface.count_entities_filtered({ name: "wooden-chest", force: faction.force }) === 1 &&
        lab.surface.count_entities_filtered({ type: "tree", area: [at(lab, 0, 0), at(lab, 9, 9)] }) < planted,
      () => {
        const m = storage.crew[faction.crew[0]]
        const standing = lab.surface.count_entities_filtered({ type: "tree", area: [at(lab, 0, 0), at(lab, 9, 9)] })
        assert((m.stats.unboxed ?? 0) >= 1, "it did not mine anything to get out")
        log(`[b22] the member mined ${planted - standing} tree(s) to get out and built the chest at tick ${game.tick}`)
      },
    )
  })

  test("M7c.8: a member walled in with nothing to clear leaves no haul or deposit job open", () => {
    // Seed 11 (fresh-11): 717 "stuck and nothing in reach to clear" unboxes each lost a haul's failed take with its
    // claim held; the leftover claims went back to the board as 2077 open self-jobs nobody may claim, and idle members
    // scanned them every tick (crew 1 -> 21 ms/tick).
    const lab = createLab(40)
    const centre = { x: 0.5, y: 0.5 }
    // Another force's walls: nothing the member may pick up or mine (a script-set water ring did not hold a character
    // on the lab surface: it walked across).
    for (let d = -4; d <= 4; d++) {
      for (const [x, y] of [[d, -4], [d, 4], [-4, d], [4, d]]) lab.surface.create_entity({ name: "stone-wall", position: at(lab, x + 0.5, y + 0.5), force: "player" })
    }
    const faction = createFaction("m7c8-selfjobs", { position: at(lab, centre.x, centre.y), crew: 1, starterItems: {} })
    stockpile(lab, faction, 12.5, 0.5, { "wooden-chest": 3 })
    for (const y of [-6.5, -8.5, -10.5]) lab.surface.create_entity({ name: "entity-ghost", inner_name: "wooden-chest", position: at(lab, 12.5, y), force: faction.force })
    planGhosts(faction)
    const m = storage.crew[faction.crew[0]]
    const openSelf = (): string | undefined => {
      for (const id of faction.board.active) {
        const j = faction.board.jobs[id]
        if ((j.payload.kind === "haul" || j.payload.kind === "deposit") && j.status === "open") return `#${id} ${j.payload.kind} ${j.reason ?? ""}`
      }
      return undefined
    }
    async(3700)
    let left = 3600
    on_tick(() => {
      const open = openSelf()
      assert(open === undefined, `an open self-job: ${open}`)
      if (left-- > 0) return undefined
      assert(m.unboxRetryAt !== undefined, `the member was never found boxed in with nothing to clear: ${describeBoard(faction)}`)
      assert(faction.board.counters.added > 3, `it planned hauls: ${describeBoard(faction)}`)
      done()
      return false
    })
  })

  test("B459: a member on open ground that finds no way to its target takes nothing of its own up", () => {
    const lab = createLab(48)
    const faction = createFaction("b459-open", { position: at(lab, -20, 0), crew: 1, starterItems: {} })
    // Its own belt line beside it, open ground all round.
    const belts: LuaEntity[] = []
    for (let x = -26; x < -14; x++) belts.push(lab.surface.create_entity({ name: "transport-belt", position: at(lab, x + 0.5, 1.5), direction: defines.direction.east, force: faction.force })!)
    // The chests to build stand inside a closed wall, farther from it than a member builds.
    for (let i = -14; i <= 14; i++) {
      for (const [x, y] of [[20 + i, -14], [20 + i, 14], [6, i], [34, i]]) if (lab.surface.can_place_entity({ name: "stone-wall", position: at(lab, x + 0.5, y + 0.5) })) lab.surface.create_entity({ name: "stone-wall", position: at(lab, x + 0.5, y + 0.5), force: "neutral" })
    }
    stockpile(lab, faction, -20.5, -4.5, { "wooden-chest": 4 })
    for (const [x, y] of [[20.5, 0.5], [21.5, 0.5], [20.5, 1.5], [21.5, 1.5]]) lab.surface.create_entity({ name: "entity-ghost", inner_name: "wooden-chest", position: at(lab, x, y), force: faction.force })
    planGhosts(faction)
    const m = storage.crew[faction.crew[0]]
    awaitEscape(
      faction,
      7200,
      () => {
        assert((m.stats.unboxed ?? 0) === 0 && belts.every((b) => b.valid), `it took up something: ${m.stats.unboxed ?? 0} times, ${belts.filter((b) => b.valid).length} of ${belts.length} belts left`)
        return m.unboxRetryAt !== undefined
      },
      () => log(`[b459] judged at tick ${game.tick}: nothing taken up`),
    )
  })

  // B448 (seed 1459426): belts planned over a large island waited 20 rounds each time; nothing remembered the failed walks.
  test("B448: a member that finds no way to a ghost on a large island makes the factory's terrain remember it", () => {
    const lab = createLab(64)
    const o = { x: math.floor(lab.origin.x), y: math.floor(lab.origin.y) }
    const tiles = []
    for (let x = -24; x < 24; x++) for (let y = -24; y < 24; y++) if (x < -14 || x >= 14 || y < -14 || y >= 14) tiles.push({ name: "water", position: { x: o.x + x, y: o.y + y } })
    lab.surface.set_tiles(tiles)
    const faction = createFaction("b448-walk", { position: at(lab, -40, 0), crew: 1, starterItems: {} })
    const t = newTerrain("b448-walk", lab.surface.name, faction.force)
    requestArea(t, { x: o.x - 64, y: o.y - 64, w: 128, h: 128 })
    while (stepTerrain(t, 100) > 0) {
      // synchronous scan for the test
    }
    ;(storage.factories ??= {})[faction.name] = { terrain: t.id, center: { x: o.x - 40, y: o.y } } as never
    stockpile(lab, faction, -40.5, -4.5, { "wooden-chest": 1 })
    lab.surface.create_entity({ name: "entity-ghost", inner_name: "wooden-chest", position: at(lab, 0.5, 0.5), force: faction.force })
    planGhosts(faction)
    awaitEscape(
      faction,
      7200,
      () => {
        if (t.isle === undefined) return false
        const view = terrainView(t)
        assert(view.isle!(o.x, o.y) && view.isle!(o.x + 13, o.y + 13) && !view.isle!(o.x - 40, o.y) && !view.isle!(o.x + 30, o.y), "the island and only it")
        delete storage.factories![faction.name]
        deleteTerrain(t.id)
        return true
      },
      () => log(`[b448] judged at tick ${game.tick}`),
    )
  })

  // B505 (seed 1677299): a pipe was planned over water whose only land in reach was a strip sealed by steam engines; the
  // reroute moved it one tile over, into the same water, and the game stopped after 20 rounds.
  test("B505: water that can only be filled from ground nobody can walk to stops being fillable for plans", () => {
    const lab = createLab(48)
    const o = { x: math.floor(lab.origin.x), y: math.floor(lab.origin.y) }
    // A lake east of x = -4, but for a strip of land at its west shore; walls close the strip off.
    const strip = (x: number, y: number): boolean => x < 0 && y >= -6 && y < 6
    const tiles = []
    for (let x = -4; x < 20; x++) for (let y = -20; y < 20; y++) if (!strip(x, y)) tiles.push({ name: "water", position: { x: o.x + x, y: o.y + y } })
    lab.surface.set_tiles(tiles)
    for (let y = -6; y < 6; y++) assert(lab.surface.create_entity({ name: "stone-wall", position: { x: o.x - 3.5, y: o.y + y + 0.5 }, force: "neutral" }) !== undefined, "wall")
    assert(lab.surface.create_entity({ name: "tree-01", position: { x: o.x - 1.5, y: o.y + 4.5 } }) !== undefined, "tree")
    const faction = createFaction("b505-strip", { position: at(lab, -30, 0), crew: 1, starterItems: { landfill: 1 } })
    game.forces[faction.force].recipes["landfill"].enabled = true
    const t = newTerrain("b505-strip", lab.surface.name, faction.force)
    requestArea(t, { x: o.x - 48, y: o.y - 48, w: 96, h: 96 })
    while (stepTerrain(t, 100) > 0) {
      // synchronous scan for the test
    }
    ;(storage.factories ??= {})[faction.name] = { terrain: t.id, center: { x: o.x - 30, y: o.y } } as never
    assert(fillReachTiles() === 7, `the fill reach: ${fillReachTiles()}`)
    const cost = (x: number, y: number): number => claimView(faction.name, lab.surface.name, terrainView(t)).clearCost?.(o.x + x, o.y + y) ?? 0
    assert(cost(4, 0) > 0 && cost(3, 1) > 0, "fillable before the crew tried")
    // B545: a ghost planned there before that was known is given up; one the open shore reaches is not.
    const ghostAt = (x: number, y: number): LuaEntity => lab.surface.create_entity({ name: "entity-ghost", inner_name: "pipe-to-ground", position: { x: o.x + x + 0.5, y: o.y + y + 0.5 }, force: faction.force })!
    const sealed = ghostAt(4, 0)
    const reached = ghostAt(-3, -12)
    assert(!onUnfillable(terrainView(t), [sealed, reached]), "both wait for their landfill")
    addFillJob(faction, lab.surface, { x: o.x + 4, y: o.y }, "landfill")
    awaitEscape(
      faction,
      7200,
      () => {
        if (t.noShore === undefined) return false
        assert(cost(4, 0) === 0 && cost(3, 1) === 0, "no plan fills it now, nor the tile beside it")
        assert(cost(-3, -12) > 0, "water by the open shore stays fillable")
        assert(onUnfillable(terrainView(t), [reached, sealed]), "the ghost over it is given up (B545)")
        assert(!onUnfillable(terrainView(t), [reached]), "the other is not")
        sealed.destroy()
        reached.destroy()
        assert(claimView(faction.name, lab.surface.name, terrainView(t)).block(o.x + 4, o.y) === WATER, "it is water still")
        game.forces[faction.force].recipes["landfill"].enabled = false
        delete storage.factories![faction.name]
        deleteTerrain(t.id)
        return true
      },
      () => log(`[b505] judged at tick ${game.tick}`),
    )
  })

  test("B22: a member enveloped by its own machines picks one up, gets out and the machine is re-placed", () => {
    const lab = createLab(40)
    // Eight 3×3 assemblers at a pitch-3 ring around the spawn leave an enclosed 3×3 pocket at its centre: the
    // member fits there, but the boxes touch in a continuous wall the pathfinder cannot lead out of.
    const centre = { x: 0.5, y: 0.5 }
    const faction = createFaction("b22-machines", { position: at(lab, centre.x, centre.y), crew: 1, starterItems: {} })
    let ring = 0
    for (const [dx, dy] of [[-3, -3], [0, -3], [3, -3], [-3, 0], [3, 0], [-3, 3], [0, 3], [3, 3]]) {
      const machine = lab.surface.create_entity({ name: "assembling-machine-1", position: at(lab, centre.x + dx, centre.y + dy), force: faction.force })
      if (machine) ring++
    }
    assert(ring === 8, `assembler ring placed ${ring}`)
    const stockpileChest = stockpile(lab, faction, 10.5, 0.5, { "wooden-chest": 1 })
    stockpileChest.insert({ name: "assembling-machine-1", count: 1 })
    const ghost = lab.surface.create_entity({ name: "entity-ghost", inner_name: "wooden-chest", position: at(lab, 10.5, -6.5), force: faction.force })!
    void ghost
    planGhosts(faction)
    awaitEscape(
      faction,
      60 * 60 * 5,
      () =>
        lab.surface.count_entities_filtered({ name: "wooden-chest", force: faction.force }) === 1 &&
        lab.surface.count_entities_filtered({ name: "assembling-machine-1", force: faction.force }) === ring,
      () => {
        const m = storage.crew[faction.crew[0]]
        assert((m.stats.unboxed ?? 0) >= 1, "it picked nothing up to get out")
        log(`[b22] enveloped member got out (${m.stats.unboxed} pick-ups), built the chest and re-placed the machines at tick ${game.tick}`)
      },
    )
  })
})
