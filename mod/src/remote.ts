import { rawHoldings, reservedAt } from "./jobs/supply"
import { memoryCensus, memoryDrill } from "./memory-census"
import { LuaEntity, MapPosition } from "factorio:runtime"
import { moduleId } from "./shared/ids"
import { spawnFaction, SpawnFactionOptions } from "./autospawn"
import { cancel, createController, enqueue, getAction, isIdle } from "./character/controller"
import { ActionSpec } from "./character/types"
import { clearConfigOverrides, Config, ConfigKey, getConfig, setConfigOverride } from "./config"
import { addCrew, addStockpile, createFaction, CreateFactionOptions, destroyFaction, getFaction, planGhosts, PlanGhostsOptions, spawnCrew } from "./jobs/faction"
import { brainReport, startBootstrap } from "./strategy/bootstrap"
import { computeResearchGoal } from "./strategy/research"
import { getFactory } from "./strategy/factory-state"
import { factoryCheckDebug, factoryClaimDebug, factoryDesignDebug, factoryEdgeDebug, factoryRouteDebug, factoryGoalSelectionSnapshot } from "./strategy/factory-debug"
import { startFactory } from "./strategy/factory"
import { factoryPowerDebug } from "./strategy/power-debug"
import { factoryGhostDebug } from "./strategy/ghost-debug"
import { exportFactoryGraph, factoryReport } from "./strategy/factory-report"
import { claimView, entryPolicy, exportGraph, getPlannerEntry, islands, startPlan, StartPlanOptions, tiers } from "./planner/runtime"
import { claimed, otherClaims } from "./world/claims"
import { tkey } from "./planner/grid"
import { planTrace } from "./planner/trace"
import { interruptingPickups, planGrowth } from "./planner/grow"
import { dependentRoutes } from "./planner/layout"
import { prototypeFacts } from "./modules/prototype-facts"
import { getTerrain, terrainView } from "./planner/terrain"
import { dumpEntities, writeTelemetry } from "./telemetry"
import { factionDiagnostics } from "./diagnostics"
import { writeStateDump } from "./determinism"
import { boardSummary } from "./jobs/board-summary"

// Remote interface used by the test harness and tools (SPEC §5.7). Harness code drives the mod only
// through this and settings.

function mustFaction(name: string) {
  const faction = getFaction(name)
  assert(faction, `no faction ${name}`)
  return faction!
}

function factionStats(name: string) {
  const faction = mustFaction(name)
  const board = faction.board
  const byStatus: Record<string, number> = { open: 0, claimed: 0, done: 0, failed: 0 }
  for (let id = 1; id < board.nextId; id++) {
    const job = board.jobs[id]
    if (job !== undefined) byStatus[job.status]++
  }
  const crew = []
  for (const id of faction.crew) {
    const m = storage.crew[id]
    crew.push({ id, dead: m.dead, claims: m.claims.length, stats: m.stats })
  }
  return { force: faction.force, counters: board.counters, jobs: byStatus, crew, brain: brainReport(faction) }
}

export function registerRemoteInterface(): void {
  remote.add_interface("rival-engineers", {
    version: () => script.active_mods["rival-engineers"],
    /** Debug: logs every finished route search of every plan (`[plan-search]` lines; B279 diagnosis). Not saved. */
    plan_trace: (on: boolean) => {
      planTrace.searches = on ? (line: string) => log(`[plan-search] tick=${game.tick} ${line}`) : undefined
    },
    /** Debug (B311): what the crew sees of one item: takeable sources, reservations (global and per source), held. */
    items_debug: (name: string, item: string) => {
      const faction = storage.factions?.[name]
      if (faction === undefined) return undefined
      const sources: unknown[] = []
      for (const h of rawHoldings(faction)) {
        if (h.item !== item || !h.entity.valid) continue
        sources.push({ at: `${h.entity.name}@${h.entity.position.x},${h.entity.position.y}`, kind: h.kind, depot: h.depot, amount: h.amount, reservedAt: reservedAt(faction, h.entity, h.item) })
      }
      const held: unknown[] = []
      for (const id of faction.crew) {
        const m = storage.crew[id]
        const ch = m !== undefined ? storage.controllers[m.controller]?.character : undefined
        if (ch !== undefined && ch.valid) held.push({ id, count: ch.get_item_count(item) })
      }
      return { reserved: faction.reserved[item], sources, held }
    },
    /** Debug probes: each crew member's position, claims (job kind and position) and running action. */
    crew_debug: () => {
      const out: unknown[] = []
      for (const [id, m] of pairs(storage.crew)) {
        const ctrl = storage.controllers[m.controller]
        const cur = ctrl?.queue[0] !== undefined ? getAction(ctrl.queue[0]) : undefined
        const claims: string[] = []
        for (const j of m.claims) {
          const job = storage.factions[m.faction]?.board.jobs[j]
          if (job !== undefined) claims.push(`${j}:${job.payload.kind}@${math.floor(job.pos.x)},${math.floor(job.pos.y)}`)
        }
        out.push({ id, dead: m.dead, pos: m.character.valid ? m.character.position : undefined, claims, actions: m.actions.length, running: cur && { kind: cur.spec.kind, status: cur.status, phase: (cur as unknown as { phase?: string }).phase, reason: cur.reason } })
      }
      return out
    },
    /**
     * B249 probe: times `reps` passes of block lookups over a `w`×`h` window at (x, y) through the base terrain view, the
     * faction's claim view built once, and the claim view rebuilt per pass (as the planner does per tick); logs them.
     */
    view_bench: (name: string, x: number, y: number, w: number, h: number, reps: number) => {
      const faction = mustFaction(name)
      let t: ReturnType<typeof getTerrain>
      for (const [, x] of pairs(storage.terrains ?? {})) if (x.force === faction.force && x.surface === faction.surface) t = x
      if (t === undefined) return "no terrain"
      const base = terrainView(t)
      const p0 = helpers.create_profiler()
      let sink = 0
      for (let r = 0; r < reps; r++) for (let dy = 0; dy < h; dy++) for (let dx = 0; dx < w; dx++) sink += base.block(x + dx, y + dy)
      p0.stop()
      const view = claimView(name, faction.surface, base)
      const p1 = helpers.create_profiler()
      for (let r = 0; r < reps; r++) for (let dy = 0; dy < h; dy++) for (let dx = 0; dx < w; dx++) sink += view.block(x + dx, y + dy)
      p1.stop()
      const p2 = helpers.create_profiler()
      for (let r = 0; r < reps; r++) {
        const v = claimView(name, faction.surface, base)
        for (let dy = 0; dy < h; dy++) for (let dx = 0; dx < w; dx++) sink += v.block(x + dx, y + dy)
      }
      p2.stop()
      const p3 = helpers.create_profiler()
      for (let r = 0; r < reps; r++) claimView(name, faction.surface, base)
      p3.stop()
      const isle = islands(base)
      const p4 = helpers.create_profiler()
      for (let r = 0; r < reps; r++) for (let dy = 0; dy < h; dy++) for (let dx = 0; dx < w; dx++) if (isle(x + dx, y + dy)) sink++
      p4.stop()
      const others = otherClaims(name, faction.surface)
      const p5 = helpers.create_profiler()
      for (let r = 0; r < reps; r++) for (let dy = 0; dy < h; dy++) for (let dx = 0; dx < w; dx++) if (claimed(others, tkey(x + dx, y + dy))) sink++
      p5.stop()
      const reserved = faction.brain?.reserved
      const layout = storage.factories?.[name]?.layout
      const p6 = helpers.create_profiler()
      for (let r = 0; r < reps; r++)
        for (let dy = 0; dy < h; dy++)
          for (let dx = 0; dx < w; dx++) {
            const k = tkey(x + dx, y + dy)
            if (reserved?.[k] === true) sink++
            if (layout !== undefined && (layout.occ[k] !== undefined || layout.routeOcc[k] !== undefined)) sink++
          }
      p6.stop()
      log(["", `[view-bench2] others=${others.length} isle `, p4, ` | claimed `, p5, ` | reserved+layout `, p6])
      log(["", `[view-bench] ${w}x${h}x${reps} lookups: base `, p0, ` | claim (one view) `, p1, ` | claim (view per pass) `, p2, ` | view builds only `, p3, ` (${sink})`])
      return w * h * reps
    },
    /** Debug probe: the board's recent claim/done/fail/release events, newest last (bounded by CLAIM_LOG_KEPT). */
    board_events: (name: string) => {
      const events = mustFaction(name).board.claimLog
      return events.map((e) => ({ ...e }))
    },
    /** Debug probe (B54): the board's active jobs whose item or recipe contains `item`, with priority, deps and claim. */
    job_debug: (name: string, item: string) => {
      const board = mustFaction(name).board
      const out: unknown[] = []
      for (const id of board.active) {
        const j = board.jobs[id]
        const p = j.payload as { item?: string; recipe?: string }
        const what = p.item ?? p.recipe ?? ""
        if (string.find(what, item, 1, true)[0] === undefined) continue
        const deps = j.deps.map((d) => `${d}:${board.jobs[d]?.payload.kind ?? "?"}:${board.jobs[d]?.status ?? "gone"}`)
        out.push({ id, kind: j.payload.kind, what, status: j.status, priority: j.priority, deps, claimedBy: j.claimedBy, attempts: j.attempts, reason: j.reason, pos: j.pos })
      }
      return out
    },
    /** Each faction's milestones (name -> tick); the soak harness saves the game when one is reached (`--save-at`). */
    milestones: () => {
      const out: Record<string, Record<string, number>> = {}
      for (const n of storage.factionOrder) out[n] = { ...(mustFaction(n).brain?.milestones ?? {}) }
      return out
    },
    /** Debug probe: the board's active jobs grouped by key prefix, kind, item and target; claimed / waiting / ready. */
    board_summary: (name?: string) => {
      const out: Record<string, ReturnType<typeof boardSummary>> = {}
      for (const n of name !== undefined ? [name] : storage.factionOrder) out[n] = boardSummary(mustFaction(n), game.tick)
      return out
    },
    /** Cross-layer goal → planner → build → Job Board links plus stable blocker codes and invariant violations. */
    diagnostics: (name: string) => factionDiagnostics(name),
    /** Debug (soak memory): sizes of the mod's saved state by part, and its Lua heap if allowed (`memory-census.ts`). */
    memory_census: (deep?: number, limit?: number) => memoryCensus(deep, limit),
    /** Debug (soak memory): follows the biggest child of `storage.<path>` down `levels` levels (`memoryDrill`). */
    memory_drill: (path?: string, levels?: number, limit?: number) => memoryDrill(path, levels, limit),
    /** Debug probe: the latest design's edges and nodes whose role contains `filter`, and its goals. */
    design_debug: (name: string, filter?: string) => factoryDesignDebug(name, filter),
    /** Debug probe (M7c.8): the live graph's belt and fluid edges matching `filter`, with their measured flow. */
    edge_debug: (name: string, filter?: string) => factoryEdgeDebug(name, filter),
    /** Debug probe (M7c.8): layout routes on tile (x, y) or carrying `item`, with their ends and port tiles. */
    route_debug: (name: string, x?: number, y?: number, item?: string) => factoryRouteDebug(name, x, y, item),
    /** Debug probe (B156): layout claims on/around a tile and the modules covering it (`occupied`/`reserved` causes). */
    claim_debug: (name: string, x: number, y: number, radius?: number) => factoryClaimDebug(name, x, y, radius),
    /** Debug (M7c.8): the build check of the belt edges whose role contains `filter` (what a repair would find). */
    check_debug: (name: string, filter: string) => factoryCheckDebug(name, filter),
    /** B67/M7d.5: the layout's pole graph beside its built world for modules whose id contains `filter`. */
    power_debug: (name: string, filter?: string) => factoryPowerDebug(name, filter ?? ""),
    /** B158/B159: every ghost with its plan key and place job; `planned=no` is an orphan, `job=none` unbuilt. */
    ghost_debug: (name: string) => factoryGhostDebug(name),
    /** Plain-data input to the next-goal policy; capture a live failure and replay it in a T1 test. */
    goal_selection_snapshot: (name: string) => factoryGoalSelectionSnapshot(name),
    /** T4 determinism: the canonical state (sorted storage, the factions' entities) to script-output/`file`. */
    state_dump: (file: string) => writeStateDump(file),
    /** dump_entities(file, center, radius, surface?, water?) */
    dump_entities: (file: string, center: MapPosition, radius: number, surface?: string, water?: boolean) =>
      dumpEntities(file, center, radius, surface !== undefined ? game.surfaces[surface] : undefined, water),

    // Character Controller (M1). M2's Job Board calls the same functions directly.
    create_controller: (character: LuaEntity) => createController(character),
    enqueue: (controllerId: number, spec: ActionSpec) => enqueue(controllerId, spec),
    cancel: (actionId: number) => cancel(actionId),
    is_idle: (controllerId: number) => isIdle(controllerId),
    /** Status, failure reason and stats of an action (kept for the controller's last 64 actions). */
    action: (actionId: number) => {
      const a = getAction(actionId)
      return a && { id: a.id, kind: a.spec.kind, status: a.status, reason: a.reason, detail: a.detail, stats: a.stats, placed: a.placed }
    },

    // Factions and the Job Board (M2).
    /** Creates a faction (its own LuaForce, neutral to everyone) and returns its force name. */
    create_faction: (name: string, options?: CreateFactionOptions) => createFaction(name, options).force,
    destroy_faction: (name: string) => destroyFaction(name),
    spawn_crew: (faction: string, position: MapPosition) => spawnCrew(mustFaction(faction), position).id,
    add_crew: (faction: string, character: LuaEntity) => addCrew(mustFaction(faction), character).id,
    add_stockpile: (faction: string, chest: LuaEntity) => addStockpile(mustFaction(faction), chest),
    /** Turns the faction's ghosts into place (and optional fuel) jobs; returns the number of place jobs. */
    plan_ghosts: (faction: string, options?: PlanGhostsOptions) => planGhosts(mustFaction(faction), options),
    set_faction_paused: (faction: string, paused: boolean) => {
      mustFaction(faction).paused = paused
    },
    /** Board counters, job counts by status, per-crew stats and the brain's report. */
    faction_stats: (faction: string) => factionStats(faction),
    /**
     * Debug probe (M6a.2): the faction's reserved tiles, its bootstrap sites (with per-site tile lists), and for the
     * queried tiles the split between terrain, reservation (and which site owns it) and layout presence.
     */
    reserved_debug: (name: string, tiles?: { x: number; y: number }[]) => {
      const faction = mustFaction(name)
      const brain = faction.brain
      if (brain === undefined) return undefined
      const owner: Record<number, number> = {}
      for (const s of brain.sites) for (const k of s.tiles) owner[k] = s.id
      const siteList = brain.sites.map((s) => ({ id: s.id, kind: s.kind, resource: s.resource, status: s.status, depleting: s.depleting, tiles: s.tiles.length }))
      let reservedCount = 0
      for (const [k] of pairs(brain.reserved)) if (brain.reserved[k as number]) reservedCount++
      let terrainId: string | undefined
      for (const [id, t] of pairs(storage.terrains ?? {})) if (t.force === faction.force) { terrainId = id; break }
      const view = terrainId !== undefined ? terrainView(getTerrain(terrainId)!) : undefined
      const layout = storage.factories?.[faction.name]?.layout
      let routeOccCount = 0
      if (layout !== undefined) for (const [k] of pairs(layout.routeOcc)) if (layout.routeOcc[k] !== undefined) routeOccCount++
      const detail = (tiles ?? []).map((p) => {
        const k = tkey(p.x, p.y)
        let inLayout: string | false = false
        if (layout !== undefined) {
          if (layout.occ[k] !== undefined) inLayout = "occ:" + layout.occ[k]
          else if (layout.routeOcc[k] !== undefined) inLayout = "route:" + layout.routeOcc[k]
          else if (layout.reserved[k] !== undefined) inLayout = "reserved:" + layout.reserved[k]
          else if (layout.mine !== undefined && layout.mine[k] !== undefined) inLayout = "mine:" + layout.mine[k]
        }
        return {
          x: p.x,
          y: p.y,
          terrain: view?.block(p.x, p.y),
          reserved: brain.reserved[k] === true,
          site: owner[k],
          inLayout,
        }
      })
      return { sites: siteList, reservedCount, terrain: terrainId, routeOccCount, routeCount: layout?.routeOrder?.length, detail }
    },

    /** Debug probe (M6a.2): replays startGrow's planGrowth for a module and reports which route owns a tile. */
    growth_debug: (name: string, module: string, units: number, x: number, y: number) => {
      const faction = storage.factions?.[name]
      const f = storage.factories?.[name]
      const t = f !== undefined ? storage.terrains?.[f.terrain] : undefined
      if (faction === undefined || f === undefined || t === undefined) return undefined
      const base = f.layout
      const k = tkey(x, y)
      const touching: { id: string; to: string; from: string | null; tapOf: string | null; hasTile: boolean }[] = []
      for (const rid of base.routeOrder) {
        const r = base.routes[rid]
        if (r === undefined) continue
        touching.push({ id: rid, to: r.to.module, from: r.from?.module ?? null, tapOf: r.tapOf ?? null, hasTile: r.tiles.indexOf(k) >= 0 })
      }
      const policy = entryPolicy({ request: { modules: [], connections: [], center: { x: 0, y: 0 }, region: { x: 0, y: 0, w: 0, h: 0 } }, policy: getConfig().layoutPolicy } as never)
      const plan = planGrowth(base, claimView(faction.name, faction.surface, terrainView(t), false), prototypeFacts, policy, tiers()[0], moduleId(module), units)
      const after = plan.ok ? plan.layout : base
      const ownerBefore = base.routeOcc[k]
      const ownerAfter = after.routeOcc[k]
      // B342: what the growth picks up, by owner, and how much of it the cap counts (other flows).
      const pickups: Record<string, { n: number; other: number; to?: string; from?: string | null }> = {}
      const other = interruptingPickups(base, module, plan.remove)
      const isOther: Record<string, number> = {}
      for (const e of other) isOther[e.owner] = (isOther[e.owner] ?? 0) + 1
      for (const e of plan.remove) {
        const r = base.routes[e.owner as never]
        pickups[e.owner] ??= { n: 0, other: isOther[e.owner] ?? 0, to: r?.to.module, from: r !== undefined ? (r.from?.module ?? null) : undefined }
        pickups[e.owner].n++
      }
      return { ok: plan.ok, reason: plan.reason, ownerBefore, ownerAfter, module, touching, remove: plan.remove.length, interrupts: other.length, pickups, rerouted: plan.rerouted, keptWhy: plan.keptWhy }
    },

    /**
     * proto/flexible-belts: for every built module that can grow, what a one-unit growth would pick up, by category.
     * own: the module; ownRoute: routes that are its own (B342); trunkIn: a route into it whose taps or merges feed
     * others; foreignTrunk: a route not touching it, ripped as the root/sibling of a tap that feeds it; inWay: a route
     * neither touching it nor in its tap groups; pole: pole-line poles.
     */
    growth_survey: (name: string, units?: number) => {
      const faction = storage.factions?.[name]
      const f = storage.factories?.[name]
      const t = f !== undefined ? storage.terrains?.[f.terrain] : undefined
      if (faction === undefined || f === undefined || t === undefined) return undefined
      const base = f.layout
      const policy = entryPolicy({ request: { modules: [], connections: [], center: { x: 0, y: 0 }, region: { x: 0, y: 0, w: 0, h: 0 } }, policy: getConfig().layoutPolicy } as never)
      const out: unknown[] = []
      for (const m of base.modules) {
        if (m.canonical.expand === undefined || m.canonical.expand.maxUnits <= 0 || m.minePlan !== undefined) continue
        const node = f.graph.nodes[m.id]
        if (node === undefined || node.lifecycle !== "built") continue
        const id = m.id as string
        // The tap groups touching the module (their roots), to tell a foreign trunk from a route in the way.
        const group: Record<string, boolean> = {}
        for (const rid of base.routeOrder) {
          const r = base.routes[rid]
          if (r.to.module !== id && r.from?.module !== id) continue
          let root = rid
          while (base.routes[root]?.tapOf !== undefined) root = base.routes[root]!.tapOf!
          for (const g of dependentRoutes(base, [root])) group[g] = true
        }
        const plan = planGrowth(base, claimView(faction.name, faction.surface, terrainView(t), false), prototypeFacts, policy, tiers()[0], moduleId(id), units ?? 1)
        const other: Record<string, number> = {}
        for (const e of interruptingPickups(base, id, plan.remove)) other[e.owner] = (other[e.owner] ?? 0) + 1
        const cat: Record<string, number> = { own: 0, ownRoute: 0, trunkIn: 0, foreignTrunk: 0, inWay: 0, pole: 0, other: 0 }
        for (const e of plan.remove) {
          const r = base.routes[e.owner as never]
          let c: string
          if (e.owner === id) c = "own"
          else if (r === undefined) c = "pole"
          else if (other[e.owner] === undefined) c = "ownRoute"
          else if (r.to.module === id || r.from?.module === id) c = "trunkIn"
          else if (group[e.owner]) c = "foreignTrunk"
          else c = "inWay"
          cat[c]++
        }
        // What holds the tile a kept-routes growth was blocked at: the module's own route, another route, a module.
        let blocker: string | undefined
        const bm = string.match(plan.keptWhy ?? plan.reason ?? "", "blocked at (%-?%d+),(%-?%d+)")
        if (bm[0] !== undefined) {
          const k = tkey(tonumber(bm[0])!, tonumber(bm[1])!)
          const rid = base.routeOcc[k]
          const r = rid !== undefined ? base.routes[rid] : undefined
          blocker = r !== undefined ? (r.to.module === id || r.from?.module === id ? "own-route" : group[rid as string] ? "group-route" : "other-route") : base.occ[k] !== undefined ? `module ${base.occ[k]}` : "terrain/reserved"
        }
        out.push({ id, role: node.role, ok: plan.ok, reason: plan.reason, keptWhy: plan.keptWhy, blocker, remove: plan.remove.length, interrupts: interruptingPickups(base, id, plan.remove).length, cat, rerouted: plan.rerouted.length })
      }
      return out
    },

    // Burner bootstrap (M3).
    /** Spawns a faction per `spawn-mode` (or at `options.position`) with starter items and the bootstrap brain. */
    spawn_faction: (name: string, options?: SpawnFactionOptions) => spawnFaction(name, options).force,
    /** Starts the bootstrap brain for an existing faction whose crew stands near `base`. */
    start_bootstrap: (name: string, base: MapPosition) => {
      startBootstrap(mustFaction(name), base)
    },
    faction_report: (name: string) => brainReport(mustFaction(name)),
    write_telemetry: () => writeTelemetry(),
    /** The v1 research goal (SPEC §3.2), computed from prototypes. */
    research_goal: () => computeResearchGoal(),

    // Layout planner (M4b).
    /** Starts a layout job (scan, place, route under budget); see planner/runtime.ts StartPlanOptions. */
    start_plan: (options: StartPlanOptions) => startPlan(options).id,
    /** Phase, stats and failures of a layout job. */
    plan_status: (id: string) => {
      const e = getPlannerEntry(id)
      return e && { phase: e.phase, scanTicks: e.scanTicks, planTicks: e.planTicks, stats: e.job?.stats, failures: e.job?.failures, build: e.build?.phase }
    },
    /** Debug probe: every planner entry (phase, ticks, work) and every terrain's rescan queue and scan count. */
    planner_debug: () => {
      const entries: Record<string, unknown>[] = []
      for (const id of storage.planner?.order ?? []) {
        const e = storage.planner!.entries[id]
        if (e !== undefined) entries.push({ id, phase: e.phase, build: e.build?.phase, planTicks: e.planTicks, work: e.job?.stats.work, terrain: e.terrain })
      }
      const terrains: Record<string, unknown>[] = []
      for (const [id, t] of pairs(storage.terrains ?? {})) terrains.push({ id, queue: t.queue.length, scans: t.scans, chunks: table_size(t.chunks) })
      return { entries, terrains }
    },
    /** Writes the Factory Graph (both layers) of a layout job to script-output/<file>. */
    dump_graph: (id: string, file: string) => {
      const e = getPlannerEntry(id)
      return e !== undefined && exportGraph(e, file)
    },

    // Strategy (M5).
    /** The factory planner's state for a faction: goals, graph summary, design, research, waiting reasons. */
    factory_report: (name: string) => factoryReport(name),
    /** Hands a bootstrapped faction to the factory planner now (normally at the first-electricity milestone). */
    start_factory: (name: string) => {
      if (getFactory(name) === undefined) startFactory(mustFaction(name))
    },
    /** Writes both Factory Graph layers of a faction (physical layout + logical graph) to script-output/<file>. */
    dump_factory_graph: (name: string, file: string) => exportFactoryGraph(name, file),

    // Config (SPEC §5.7): tests and the harness override settings here.
    get_config: () => getConfig(),
    set_config_override: <K extends ConfigKey>(key: K, value: Config[K] | undefined) => setConfigOverride(key, value),
    clear_config_overrides: () => clearConfigOverrides(),
  })
}
