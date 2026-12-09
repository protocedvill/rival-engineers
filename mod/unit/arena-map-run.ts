// Explicit T1 entry point. The ordinary test suite compiles this runner but does not execute the build-out.
import { encodeWells } from "../src/modules/generators"
import { availableTiers } from "../src/planner/capacity"
import { keyX, keyY, rectContains, Rect, Vec } from "../src/planner/grid"
import { planGrowth } from "../src/planner/grow"
import { dependentRoutes, findModule, LayoutState, newLayout, PlacedModule, removeModule, ripRoute } from "../src/planner/layout"
import * as graph from "../src/planner/logical"
import { ConnectionRequest, ModuleRequest, newPlanJob, PlanJob, runJob } from "../src/planner/plan"
import { PlanDelta, preparePlanDelta } from "../src/planner/plan-delta"
import { removePoleLines } from "../src/planner/power"
import { connectionId, moduleId } from "../src/shared/ids"
import { buildMaterials, design, DesignContext, DesignEdge, DesignNode, DesignTarget, diffDesign, GoalSpec, goalsFrom, robotStock } from "../src/strategy/design"
import { ArenaMap, DEFAULT_SEED, MAP_CENTER, MAP_REGION, newArenaMap } from "./arena-map"
import { DEFAULT_PLAN, parseStages, SIM_BASES, STOCK_FROM_STAGE, STAGES_FROM_TOML } from "./arena-sim"
import { freshContext, loadCapture } from "./design-capture"
import { replayMetrics, startTrace, stopTrace, toJson, writeDump } from "./dump"
import { vanillaFacts as F } from "./vanilla-facts"

const out = os.getenv("ARENA_MAP_OUT") ?? error("ARENA_MAP_OUT is required")
const seed = tonumber(os.getenv("ARENA_MAP_SEED") ?? "") ?? DEFAULT_SEED
const planBudget = 100000 // Same unbudgeted batch size as plan-replay; runJob has no total work cap.
const fluidParts = ["pipe", "pipe-to-ground", "pump"]
const world = newArenaMap(seed)
const built = graph.newGraph()
const weakened: Record<string, number> = {}
let layout = newLayout()

function writeJson(file: string, data: unknown): void {
  const [handle, reason] = io.open(`${out}/${file}`, "w")
  if (handle === undefined) error(reason)
  handle.write(toJson(data) + "\n")
  handle.close()
}

function placed(node: graph.LogicalNode): PlacedModule | undefined {
  return findModule(layout, node.alias ?? node.id)
}

function applyEvents(step: number): string {
  const labels: string[] = []
  for (const event of DEFAULT_PLAN.events) {
    if (event.step !== step) continue
    const mines = graph.nodesOf(built, "outpost").filter((n) => n.item === event.item)
    const rate = (n: graph.LogicalNode): number => graph.rateIn(n.capacity.outputs, event.item)
    mines.sort((a, b) => {
      const byCapacity = rate(b) - rate(a)
      return byCapacity !== 0 ? byCapacity : a.role < b.role ? -1 : a.role > b.role ? 1 : 0
    })
    const target = mines[0]
    const mine = target !== undefined ? placed(target) : undefined
    if (mine === undefined) {
      labels.push(`${event.item} ${event.kind} skipped (no built mine)`)
      continue
    }
    if (event.kind === "low") {
      const factor = event.factor ?? 0.5
      weakened[target.role] = rate(target) * factor
      labels.push(`${event.item} capacity ×${factor} (${target.role})`)
      continue
    }
    const exhausted = world.deplete(event.item, mine.rect)
    if (exhausted === 0) {
      labels.push(`${event.item} depletion skipped (no active patch at ${mine.id})`)
      continue
    }
    // Remove every provider on the exhausted patch. Dangling branches will be planned again by the design diff.
    for (const n of mines) {
      const m = placed(n)
      if (m !== undefined && oreUnder(world, event.item, m.rect)) continue
      if (m !== undefined) {
        const touching = layout.routeOrder.filter((id) => layout.routes[id].from?.module === m.id || layout.routes[id].to.module === m.id)
        for (const id of dependentRoutes(layout, touching)) ripRoute(layout, id)
        removePoleLines(layout, (layout.poleLines ?? []).filter((line) => line.to === m.id || line.from === m.id).map((line) => line.id))
        removeModule(layout, m.id, F)
      }
      delete weakened[n.role]
      graph.removeNode(built, n.id)
    }
    syncGraph()
    labels.push(`${event.item} depleted (${target.role}, ${exhausted} ore tiles)`)
  }
  return labels.length === 0 ? "Stage design" : labels.join(", ")
}

function oreUnder(map: ArenaMap, item: string, rect: Rect): boolean {
  return (map.view.oreTiles?.(item, rect).length ?? 0) > 0
}

function syncGraph(): void {
  const routes: Record<string, string[]> = {}
  for (const id of layout.routeOrder) {
    const conn = layout.routes[id].conn
    const group = (routes[conn] ??= [])
    group.push(id)
  }
  for (const id of [...built.edgeOrder]) {
    const e = built.edges[id]
    const physical = routes[id]
    const last = e.physical[e.physical.length - 1]
    if (physical !== undefined) e.physical = physical
    else if (last === undefined || layout.routes[last] === undefined) graph.removeEdge(built, id)
  }
  for (const id of built.nodeOrder) {
    const n = built.nodes[id]
    const m = placed(n)
    if (m !== undefined && n.alias === undefined) n.capacity = m.canonical.rates
  }
}

function context(base: DesignContext, stage: number): DesignContext {
  const builtGenerators: Record<string, string> = {}
  const providerCaps: Record<string, number> = {}
  const providerShort: Record<string, boolean> = {}
  const labCounts: Record<string, number> = {}
  const oilCaps: Record<string, Record<string, number>> = {}
  const oilLube: Record<string, boolean> = {}
  const keep: Record<string, string> = {}
  const spare: Record<string, Record<string, number>> = {}
  const used: Record<string, number> = {}
  for (const id of built.edgeOrder) {
    const e = built.edges[id]
    if (e.from === undefined) continue
    const from = built.nodes[e.from].role
    const to = built.nodes[e.to].role
    const key = `${e.item}@${to}@${e.toPort ?? ""}`
    // Keep the trunk as the port's supplier when a residual provider also feeds it.
    keep[key] ??= from
    const demand = `${e.item}|${from}`
    used[demand] = (used[demand] ?? 0) + e.plannedRate
  }
  for (const id of built.nodeOrder) {
    const n = built.nodes[id]
    builtGenerators[n.role] = n.generator ?? ""
    if (n.kind === "labs") labCounts[n.role] = placed(n)?.def.entities.filter((e) => e.name === base.lab).length ?? 0
    if (n.generator === "oil-complex") {
      const outputs: Record<string, number> = {}
      for (const rate of n.capacity.outputs) outputs[rate.item] = rate.perSecond
      oilCaps[n.role] = outputs
      oilLube[n.role] = (outputs.lubricant ?? 0) > 0
    }
    const cap = weakened[n.role]
    if (cap !== undefined) providerShort[n.role] = true
    if (n.item === undefined) continue
    providerCaps[n.role] = cap ?? graph.rateIn(n.capacity.outputs, n.item)
    const room = providerCaps[n.role] - (used[`${n.item}|${n.role}`] ?? 0)
    if (room > 1e-6) {
      const producers = (spare[n.item] ??= {})
      producers[n.role] = room
    }
  }
  const sharing = base.sharing !== undefined || stage >= 1 ? { keep, spare } : undefined
  return { ...base, builtGenerators, providerCaps, providerShort, labCounts, oilCaps, oilLube, sharing }
}

function fieldRequest(n: DesignNode, id: string, ctx: DesignContext, taken: Record<string, boolean>): ModuleRequest | undefined {
  const distance = (field: ArenaMap["oil"][number]): number =>
    field.reduce((sum, w) => sum + math.abs(w.x - MAP_CENTER.x) + math.abs(w.y - MAP_CENTER.y), 0) / field.length
  const fields = world.oil.filter((field) => !taken[field[0].patch]).sort((a, b) => distance(a) - distance(b))
  // Synthetic fields are disjoint. Choose the nearest sufficient field, or the richest unused field.
  const rates = fields.map((field) => field.reduce((rate, w) => rate + w.perSecond, 0))
  let best = -1
  for (let i = 0; i < fields.length; i++) {
    if (rates[i] >= n.need) {
      best = i
      break
    }
    if (best < 0 || rates[i] > rates[best]) best = i
  }
  if (best < 0) return undefined
  const field = fields[best]
  taken[field[0].patch] = true
  const def = ctx.make(n.generator, { ...n.params, wells: encodeWells(field) })
  let minX = field[0].x
  let maxX = minX
  let minY = field[0].y
  let maxY = minY
  for (const well of field) {
    minX = math.min(minX, well.x)
    maxX = math.max(maxX, well.x)
    minY = math.min(minY, well.y)
    maxY = math.max(maxY, well.y)
  }
  const at = {
    x: (minX + maxX + 1 - def.footprint.w) / 2,
    y: (minY + maxY + 1 - def.footprint.h) / 2,
  }
  return { id, def, at }
}

function fluid(item: string, pole: string): ConnectionRequest["fluid"] | undefined {
  if (F.isFluid?.(item) !== true) return undefined
  const [pipe, underground, pump] = fluidParts
  return { name: item, pipe, underground, pump, extent: 320, maxUnderground: F.entity(underground)!.maxPipeUnderground!, pole }
}

function adopt(spec: GoalSpec, ids: Record<string, string>, job: PlanJob, delta: PlanDelta): void {
  layout = delta.layout
  layout.evictedPoles = undefined
  for (const n of spec.nodes) {
    const id = moduleId(ids[n.role])
    const alias = job.alias[id]
    graph.addNode(built, {
      id, alias: alias !== undefined ? moduleId(alias) : undefined, role: n.role, kind: n.kind, generator: n.generator, item: n.item,
      capacity: n.def.rates, planned: n.def.rates, powerW: n.powerW,
      lifecycle: "built", status: "unknown", createdTick: 0,
    })
  }
  const adoptEdge = (e: DesignEdge): void => {
    const from = graph.nodeByRole(built, e.from)!.id
    const to = graph.nodeByRole(built, e.to)!.id
    graph.addEdge(built, {
      id: e.role, role: e.role, kind: "belt", item: e.item, from, fromPort: e.fromPort, to, toPort: e.toPort,
      plannedRate: e.rate, belt: e.belt, physical: delta.logical.routesByConn[e.role] ?? [],
    })
  }
  for (const e of spec.edges) adoptEdge(e)
  syncGraph()
}

interface GoalResult {
  key: string
  kind: string
  roles: string[]
  connections: string[]
  status: "success" | "failed" | "blocked"
  reason?: string
  dump?: string
  metrics?: Record<string, unknown>
}

function runGoal(spec: GoalSpec, ctx: DesignContext, step: number, index: number): GoalResult {
  const id = `step-${step}-goal-${index}`
  const growth = spec.growth
  const result: GoalResult = {
    key: spec.key ?? (growth !== undefined ? `grow ${growth.role}` : spec.kind),
    kind: spec.kind, roles: spec.nodes.map((n) => n.role), connections: spec.edges.map((e) => e.role), status: "success",
  }
  const fail = (reason: string, status: GoalResult["status"] = "failed"): GoalResult => ({ ...result, reason, status })
  const tiers = availableTiers(ctx.tiers, ctx.researched)
  const pole = ctx.pole ?? "small-electric-pole"
  const policy = { ...ctx.policy, topology: ctx.sharing !== undefined ? "splitter-tap" as const : ctx.policy.topology }
  if (growth !== undefined) {
    if (growth.units < 1) return fail(`no expansion unit for ${growth.have} → ${growth.need}`)
    const node = built.nodes[growth.node]
    startTrace()
    const grown = planGrowth(layout, world.view, F, policy, tiers[0], node.alias ?? node.id, growth.units, pole, `poles:${id}:`, growth.reclaim)
    const trace = stopTrace()
    if (!grown.ok) {
      if (grown.job !== undefined) result.dump = writeDump(id, grown.job, trace, false)
      return fail(grown.reason ?? "growth failed")
    }
    layout = grown.layout
    layout.evictedPoles = undefined
    syncGraph()
    return result
  }

  const ids: Record<string, string> = {}
  for (const n of spec.nodes) ids[n.role] = graph.nextNodeId(built)
  const roleId = (role: string): string | undefined => {
    const existing = graph.nodeByRole(built, role)
    return ids[role] ?? existing?.alias ?? existing?.id
  }
  const connections: ConnectionRequest[] = []
  const missing: Record<string, boolean> = {}
  for (const e of spec.edges) {
    const from = roleId(e.from)
    const to = roleId(e.to)
    if (from === undefined) missing[e.from] = true
    if (to === undefined) missing[e.to] = true
    if (from === undefined || to === undefined) continue
    connections.push({
      id: connectionId(e.role), from: { module: from, port: e.fromPort }, to: { module: to, port: e.toPort },
      rate: e.rate, belt: e.belt, merge: e.merge === true, fluid: fluid(e.item, pole),
    })
  }
  const absent = Object.keys(missing).sort()
  if (absent.length > 0) return fail(`unbuilt endpoints: ${absent.join(", ")}`, "blocked")
  const taken: Record<string, boolean> = {}
  for (const field of world.oil) {
    if (layout.modules.some((m) => m.def.generator === "pumpjack-field"
      && field.some((w) => rectContains(m.rect, w.x, w.y)))) taken[field[0].patch] = true
  }
  const modules: ModuleRequest[] = []
  for (const n of spec.nodes) {
    if (n.generator === "pumpjack-field") {
      const field = fieldRequest(n, ids[n.role], ctx, taken)
      if (field === undefined) return fail(`no unused oil field for ${n.role}`, "blocked")
      modules.push(field)
    } else {
      modules.push({ id: ids[n.role], def: ctx.make(n.generator, n.params), newSite: n.newSite })
    }
  }

  const splitter = F.unlockedBy(F.recipeForItem(tiers[0].splitter) ?? tiers[0].splitter)
  const request = { modules, connections, center: MAP_CENTER, region: MAP_REGION, poles: pole, splitters: splitter === undefined || ctx.researched[splitter] === true }
  const job = newPlanJob(request, tiers[0], layout, tiers)
  startTrace()
  runJob(job, world.view, F, policy, planBudget)
  const trace = stopTrace()
  result.metrics = replayMetrics(id, job, job.phase === "done")
  if (job.phase !== "done") {
    result.dump = writeDump(id, job, trace, false)
    const reason = result.metrics.failures as string
    return fail(reason !== "" ? reason : `plan ended in ${job.phase}`)
  }
  const prepared = preparePlanDelta({
    sourceRevision: job.sourceRevision, layout: job.layout, baseModules: job.baseModules, baseRoutes: job.baseRoutes,
    addedPoles: job.poleJob?.added, expanded: job.expanded, covered: job.covered,
  }, layout)
  if (prepared.status === "rejected") {
    result.dump = writeDump(id, job, trace, false)
    return fail(`${prepared.code}: ${prepared.detail}`)
  }
  adopt(spec, ids, job, prepared.delta)
  return result
}

function dumpLayout(current: LayoutState) {
  const modules = current.modules.map((m) => {
    const n = built.nodes[m.id]
    const entities = m.def.entities.map((e) => ({ name: e.name, x: m.origin.x + e.x, y: m.origin.y + e.y, dir: e.dir }))
    return { id: m.id, role: n.role, generator: m.def.generator ?? "curated", item: n.item, kind: n.kind,
      rect: m.rect, ports: m.def.ports, origin: m.origin, entities }
  })
  const routes = current.routeOrder.map((id) => {
    const r = current.routes[id]
    return {
      id, item: r.item, from: r.from, to: r.to, tapOf: r.tapOf, fluid: r.fluid?.name, joins: r.joins,
      tiles: r.steps, occupied: r.tiles.map((k): Vec => ({ x: keyX(k), y: keyY(k) })), spans: r.spans,
      merge: r.merge, mergeSplitter: r.mergeSplitter, blocker: r.blocker, undergrounds: r.undergrounds,
    }
  })
  const poles: { id: string; name: string; x: number; y: number; line: string }[] = (current.poles ?? []).map((p) => ({ id: p.id, name: p.name, x: p.x + 0.5, y: p.y + 0.5, line: p.line }))
  for (const m of modules) {
    for (const e of m.entities) {
      if (F.entity(e.name)?.type === "electric-pole") poles.push({ id: `${m.id}@${e.x},${e.y}`, name: e.name, x: e.x, y: e.y, line: m.id })
    }
  }
  return { modules, routes, poles }
}

const captureName = SIM_BASES.find((name) => loadfile(`${os.getenv("UNIT_SRC") ?? "../unit"}/fixtures/${name}.lua`) !== undefined)
if (captureName === undefined) error("arena map: no stage simulation capture found")
const capture = loadCapture(captureName)
const base = freshContext(capture)
base.resources = ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"]
// The capture supplies technology and policy. Crew activity and resource distances come from the offline scenario.
base.handMade = undefined
base.depotDraw = undefined
base.coalDistance = undefined
const stages = parseStages(STAGES_FROM_TOML)
function runStep(step: number) {
  const stage = DEFAULT_PLAN.stages[step]
  const event = applyEvents(step)
  const ctx = context(base, stage)
  const target: DesignTarget = { ...stages[stage], mall: capture.target.mall, stock: stage >= STOCK_FROM_STAGE ? robotStock(() => true, () => true) : undefined }
  const d = design(ctx, target)
  const diff = diffDesign(d, built, (id) => placed(built.nodes[id])?.canonical)
  // The late-tech capture wants stock from the first stage. Use the existing
  // dependency-layer grouping throughout so a start does not batch the whole mall supply chain.
  const materials = buildMaterials(F, d.nodes, d.edges, fluidParts)
  const specs = goalsFrom(diff, ctx.researched, undefined, true, materials)
  const goals: GoalResult[] = []
  const before: Record<string, boolean> = {}
  for (const m of layout.modules) before[m.id] = true
  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i]
    print(`  step ${step} goal ${i + 1}: ${spec.key ?? spec.growth?.role ?? spec.kind} (${spec.nodes.length} modules, ${spec.edges.length} connections)`)
    goals.push(runGoal(spec, ctx, step, i + 1))
    const goal = goals[i]
    if (goal.reason !== undefined) print(`  ${goal.status}: ${goal.reason}`)
  }
  const map = dumpLayout(layout)
  const counts = {
    success: goals.filter((g) => g.status === "success").length,
    failed: goals.filter((g) => g.status === "failed").length,
    blocked: goals.filter((g) => g.status === "blocked").length,
    modules: map.modules.length, added: map.modules.filter((m) => !before[m.id]).length, routes: map.routes.length,
    routeTiles: Object.keys(layout.routeOcc).length, undergrounds: map.routes.reduce((n, r) => n + r.undergrounds, 0),
    poles: map.poles.length,
  }
  const info = { step, stage: stage + 1, event, goals, designErrors: d.errors }
  writeJson(`step-${step}.json`, { ...info, ...map, counts, seed, capture: captureName, region: MAP_REGION, ore: world.ore, water: world.water })
  return { ...info, ...counts }
}

const summary = DEFAULT_PLAN.stages.map((_, step) => runStep(step))
print("Step Stage   OK Fail Wait Modules   New Routes RouteTiles   UG Poles Event")
for (const row of summary) {
  print(string.format("%4d %5d %4d %4d %4d %7d %5d %6d %10d %4d %5d %s", row.step, row.stage, row.success, row.failed, row.blocked, row.modules, row.added, row.routes, row.routeTiles, row.undergrounds, row.poles, row.event))
}
writeJson("summary.json", { seed, capture: captureName, steps: summary })
