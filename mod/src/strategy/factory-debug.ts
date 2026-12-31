import { getConfig } from "../config"
import * as JF from "../jobs/faction"
import type { BuildParts, EntitySpec } from "../planner/build-list"
import { keyX, keyY } from "../planner/grid"
import * as LO from "../planner/layout"
import * as IDS from "../shared/ids"
import { checkBuild } from "../planner/conflicts"
import * as LG from "../planner/logical"
import * as ST from "./stage"
import type { Design, GoalSpec } from "./design"
import * as GH from "./goal-holds"
import { researchedTechs } from "./factory-state"
import { designCache } from "./factory-design"
import { selectionSnapshot } from "./goals"
import type { FactoryGoalSelectionSnapshot } from "./goals"

// Probes for tests and debugging.

/** Latest live scheduler input, for turning a Factorio-only failure into a cheap deterministic replay. */
export function factoryGoalSelectionSnapshot(name: string): FactoryGoalSelectionSnapshot | undefined {
  const faction = storage.factions[name]
  const f = storage.factories?.[name]
  const design = designCache[name]?.design as (Design & { goals?: GoalSpec[] }) | undefined
  if (faction === undefined || f === undefined || design === undefined) return undefined
  return selectionSnapshot(name, f, GH.startable(f, GH.trimUnsourced(f, design.goals ?? []).specs, game.tick, getConfig().stallTicks, ST.GROW_MAX_FAILS), researchedTechs(JF.factionForce(faction)))
}

/**
 * Debug probe (remote `design_debug`): the latest design's edges whose role contains `filter`, and the goals built from
 * it (kind, node roles, edge roles, growth), as plain data.
 */
export function factoryDesignDebug(name: string, filter = ""): unknown {
  const design = designCache[name]?.design as (Design & { goals?: GoalSpec[] }) | undefined
  if (design === undefined) return undefined
  // B198: `dump:<file>` writes the last design's context (its data; T1 supplies facts and generators) and target, with
  // the curated modules it may make, for `mod/unit/design-replay.test.ts`.
  const dumpTo = string.match(filter, "^dump:(.+)$")[0]
  if (dumpTo !== undefined) {
    const entry = designCache[name]!
    const data: Record<string, unknown> = {}
    for (const [k, v] of pairs(entry.dctx ?? {})) if (k !== "facts" && k !== "make") data[k as string] = v
    const curated: Record<string, unknown> = {}
    for (const [, id] of pairs(entry.dctx?.curated ?? {})) curated[id as string] = entry.dctx!.make("curated", { id })
    const mallId = (entry.target as { mall?: { id: string } } | undefined)?.mall?.id
    if (mallId !== undefined) curated[mallId] = entry.dctx!.make("curated", { id: mallId })
    helpers.write_file(dumpTo, serpent.dump({ ctx: data, target: entry.target, curated }))
    return { written: dumpTo }
  }
  const has = (r: string): boolean => filter === "" || string.find(r, filter, 1, true)[0] !== undefined
  return {
    edges: design.edges.filter((e) => has(e.role)).map((e) => ({ role: e.role, item: e.item, from: e.from, to: e.to, toPort: e.toPort, rate: e.rate })),
    nodes: design.nodes.filter((n) => has(n.role)).map((n) => ({ role: n.role, kind: n.kind, generator: n.generator, need: n.need, capacity: n.capacity })),
    goals: (design.goals ?? []).map((g) => ({
      kind: g.kind,
      cluster: g.cluster,
      nodes: g.nodes.filter((n) => has(n.role)).map((n) => n.role),
      edges: g.edges.filter((e) => has(e.role)).map((e) => e.role),
      growth: g.growth !== undefined ? { role: g.growth.role, units: g.growth.units, need: g.growth.need, have: g.growth.have } : undefined,
    })),
  }
}

/** Debug probe: the live graph's edges whose role or item contains `filter`, with their last measurement. */
export function factoryEdgeDebug(name: string, filter = ""): unknown {
  const f = storage.factories?.[name]
  if (f === undefined) return undefined
  const has = (r: string): boolean => filter === "" || string.find(r, filter, 1, true)[0] !== undefined
  const out: unknown[] = []
  for (const id of f.graph.edgeOrder) {
    const e = f.graph.edges[id]
    if (e === undefined || e.kind !== "belt" || !(has(e.role) || has(e.item))) continue
    out.push({ id, item: e.item, planned: e.plannedRate, measured: e.measuredRate, tick: e.measuredTick, full: e.measuredFull, capacity: e.capacityRate })
  }
  return { probe: (f.meter?.active ?? []).map((p) => p.edge).join(","), probes: f.meter?.probes, edges: out }
}

/** Debug probe (M7c.8): the build check of an edge's routes (what a repair would find). */
export function factoryCheckDebug(name: string, edgeFilter: string): unknown {
  const f = storage.factories?.[name]
  const faction = storage.factions?.[name]
  if (f === undefined || faction === undefined) return undefined
  const out: unknown[] = []
  for (const id of f.graph.edgeOrder) {
    const e = f.graph.edges[id]
    if (e === undefined || e.kind !== "belt" || string.find(e.role, edgeFilter, 1, true)[0] === undefined) continue
    const parts: BuildParts = { modules: [], routes: [], poles: [] }
    for (const rid of e.physical) if (f.layout.routes[rid] !== undefined) parts.routes.push(IDS.routeId(rid))
    const c = checkBuild(game.get_surface(faction.surface)!, faction.force, f.layout, parts)
    const at = (s: EntitySpec): string => `${s.name}@${s.x},${s.y}:${s.dir ?? 0}`
    // B132: what the repair's B83 check would decide (all pieces can stand while a route's steps do not reach the port).
    const to = LG.connectModule(f.graph, e.to, (mid: string) => LO.findModule(f.layout, mid) !== undefined) ?? e.to
    const land = e.toPort !== undefined ? LO.routesLand(f.layout, e.physical, { module: to, port: e.toPort }) : undefined
    out.push({ edge: id, physical: e.physical, land, missing: c.missing.map((s) => at(s)), misdirected: c.misdirected.map((m) => at(m.spec)), stale: c.stale.map((m) => at(m.spec)), intruders: c.intruders.length, conflicts: c.conflicts.length })
  }
  return out
}

/** Debug probe (M7c.8): the layout routes with a step on tile (x, y), or whose item contains `item`: ends and ports. */
export function factoryRouteDebug(name: string, x?: number, y?: number, item?: string): unknown {
  const f = storage.factories?.[name]
  if (f === undefined) return undefined
  const out: unknown[] = []
  for (const [id, r] of pairs(f.layout.routes)) {
    let hit = item !== undefined && string.find(r.item, item, 1, true)[0] !== undefined
    if (!hit && x !== undefined && y !== undefined) for (const st of r.steps) if (st.x === x && st.y === y) hit = true
    if (!hit) continue
    const first = r.steps[0]
    const last = r.steps[r.steps.length - 1]
    const portAt = (ref: LO.PortRef | undefined): unknown => {
      if (ref === undefined) return undefined
      const m = LO.findModule(f.layout, ref.module)
      const p = m !== undefined ? LO.findPort(m, ref.port) : undefined
      return m !== undefined && p !== undefined ? { module: ref.module, port: ref.port, tile: LO.portTile(m, p), outside: LO.portOutside(m, p) } : { module: ref.module, port: ref.port, missing: true }
    }
    out.push({ id, item: r.item, conn: r.conn, from: portAt(r.from), to: portAt(r.to), steps: r.steps.length, first, last, tapOf: r.tapOf, fixed: (r as { fixed?: boolean }).fixed, all: r.steps.length <= 400 ? r.steps.map((st) => `${st.kind}@${st.x},${st.y}:${st.dir}`).join(" ") : undefined })
  }
  return out
}

/**
 * Debug probe (B156): the layout claims on and around a tile and the modules whose rect covers it. A fixed-spot
 * placement failure says `occupied at x,y` (or `reserved`, `routed`, `mine-claimed`); no entity need stand there,
 * because these are planner claims. Used to explain why a generated field/module cannot go where its plan put it.
 */
export function factoryClaimDebug(name: string, x: number, y: number, radius = 3): unknown {
  const f = storage.factories?.[name]
  if (f === undefined) return undefined
  const layout = f.layout
  const covering: unknown[] = []
  for (const m of layout.modules) {
    const r = m.rect
    if (x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h) {
      covering.push({ id: m.id, generator: m.canonical.generator, rect: r, wells: m.canonical.params?.wells })
    }
  }
  const claims: unknown[] = []
  const indexes: { index: "occ" | "reserved" | "routeOcc" | "mine"; map: Record<number, string> | undefined }[] = [
    { index: "occ", map: layout.occ },
    { index: "reserved", map: layout.reserved },
    { index: "routeOcc", map: layout.routeOcc },
    { index: "mine", map: layout.mine },
  ]
  for (const { index, map } of indexes) {
    for (const [k, tag] of pairs(map ?? {})) {
      const cx = keyX(k as number)
      const cy = keyY(k as number)
      if (math.abs(cx - x) > radius || math.abs(cy - y) > radius) continue
      claims.push({ index, x: cx, y: cy, owner: tag })
    }
  }
  return { at: { x, y }, covering, claims }
}
