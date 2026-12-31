// P146 (user, 2026-12-29): nothing is meant to damage a belt or a pole in this game, so a line that does not carry what it
// should is a fault of the mod. The reconciler's look at such a line says what is wrong with it and changes nothing.

import { prototypeFacts } from "../modules/prototype-facts"
import type { BuildParts, EntitySpec } from "../planner/build-list"
import { checkBuild, cloggedBelts, portSnapshot, routeCheck } from "../planner/conflicts"
import type { BuildCheck } from "../planner/conflicts"
import * as LO from "../planner/layout"
import type { LayoutState } from "../planner/layout"
import * as LG from "../planner/logical"
import { overlongSegment } from "../planner/plan"
import * as PW from "../planner/power"
import * as RT from "../planner/runtime"
import * as IDS from "../shared/ids"
import * as BP from "./built-poles"
import type { Ctx } from "./factory-state"
import * as GH from "./goal-holds"
import * as MS from "./measure"
import type { Remedy } from "./reconcile"
import { isLine } from "../world/line-pieces"

/** What stands wrong; `waits` (B544): another goal is still placing it, so it is looked at again later. */
export interface LineFault {
  said: string
  waits?: boolean
}

/** What is wrong with the belts, pipes or poles of `r`'s edge, or of every feed of its port (`shared:`, B140). */
export function lineFault(ctx: Ctx, r: Remedy): LineFault | undefined {
  const e = r.edge !== undefined ? ctx.f.graph.edges[r.edge] : undefined
  if (e === undefined) return undefined
  return e.kind === "power" ? powerFault(ctx, e) : beltFault(ctx, e, r.key.indexOf("shared:") === 0)
}

/** B282, B47: every pole of the layout and of the built modules counts: an island may hang off another line's lost pole. */
function powerFault(ctx: Ctx, e: LG.LogicalEdge): LineFault {
  const { f, faction, surface } = ctx
  const poles = (f.layout.poles ?? []).map((p) => p.id)
  const built = LG.nodesOf(f.graph).filter((n) => n.lifecycle === "built" && LO.findModule(f.layout, n.id) !== undefined).map((n) => n.id)
  const check = checkBuild(surface, faction.force, f.layout, { modules: [], routes: [], poles }, undefined, faction)
  const own = checkBuild(surface, faction.force, f.layout, { modules: built, routes: [], poles: [] }, (s) => prototypes.entity[s.name]?.type === "electric-pole", faction)
  for (const s of own.missing) check.missing.push(s)
  for (const s of own.orphans) check.orphans.push(s)
  const wrong = wrongPieces(ctx, check)
  if (wrong !== undefined) return wrong
  if (check.conflicts.length > 0) return { said: `blocked: ${check.conflicts[0].blocker}` }
  // B67: the plan itself leaves it off the network (B229), or the plan joins it and the game disagrees (B210).
  if (PW.unpoweredModules(f.layout, prototypeFacts).indexOf(e.to) >= 0) return { said: "wrong: the layout's poles do not reach it" }
  if (PW.unpoweredModules(f.layout, prototypeFacts, BP.builtPoles(surface, faction.force)).indexOf(e.to) >= 0) return { said: "wrong: its poles reach the grid's, but the game wired none" }
  return { said: `nothing missing (the layout's poles reach it${BP.unbuiltPoles(surface, faction, f.layout)})` }
}

function beltFault(ctx: Ctx, e: LG.LogicalEdge, shared: boolean): LineFault {
  const { f, faction, surface } = ctx
  const moduleOf = (node: string): string => LG.connectModule(f.graph, node, (id: string) => LO.findModule(f.layout, id) !== undefined) ?? node
  const feeds: LG.LogicalEdge[] = [e]
  if (shared) for (const id of f.graph.edgeOrder) {
    const o = f.graph.edges[id]
    if (o !== undefined && o !== e && o.kind === "belt" && o.to === e.to && o.toPort === e.toPort && o.item === e.item) feeds.push(o)
  }
  const routes: IDS.RouteId[] = []
  for (const o of feeds) for (const rid of o.physical) if (f.layout.routes[rid] !== undefined && routes.indexOf(IDS.routeId(rid)) < 0) routes.push(IDS.routeId(rid))
  // M7c.8: a fluid route's pump poles are part of it, and a belt's splitters stand on other routes' tiles (`routeCheck`).
  const poles = (f.layout.poles ?? []).filter((p) => routes.some((rid) => p.line === LO.pumpPoleLine(rid))).map((p) => p.id)
  const rc = routeCheck(f.layout, routes)
  const check = checkBuild(surface, faction.force, f.layout, { modules: [], routes: rc.routes, poles }, rc.only, faction)
  // B201: the belts and pipes inside the modules at its ends carry its items too.
  const ends: BuildParts = { modules: [], routes: [], poles: [] }
  for (const o of feeds) for (const node of [o.from ?? o.to, o.to]) {
    const id = IDS.moduleId(moduleOf(node))
    if (LO.findModule(f.layout, id) !== undefined && f.graph.nodes[id]?.lifecycle === "built" && ends.modules.indexOf(id) < 0) ends.modules.push(id)
  }
  for (const s of checkBuild(surface, faction.force, f.layout, ends, (s) => isLine(prototypes.entity[s.name]?.type), faction).missing) check.missing.push(s)
  const wrong = wrongPieces(ctx, check)
  if (wrong !== undefined) return wrong
  if (check.conflicts.length > 0) return { said: `blocked: ${check.conflicts[0].blocker}` }

  const to = moduleOf(e.to)
  const port = e.toPort
  if (port !== undefined) {
    // B107, B124: another input, or an item nobody there takes, fills the belts.
    const clogged = cloggedBelts(surface, faction.force, f.layout, to, port, routes)
    // B588: what is seen now stands until the next reading.
    if (!shared) e.held = clogged.length > 0
    if (clogged.length > 0) return { said: `wrong: ${clogged.length} belt(s) hold a foreign item or another input on both lanes${first(clogged[0].spec)}` }
    const astray = feeds.filter((o) => !LO.routesLand(f.layout, o.physical, { module: to, port }))
    if (astray.length > 0) {
      // B547: the line that will bring them there may still be on its way.
      const placing = placingNow(ctx)
      const busy = GH.placingAtPort(f.layout.routes, placing, to, port, routes)
      if (busy !== undefined) return { said: `waits for ${placing[busy]} to finish placing ${busy} (B180)`, waits: true }
      return { said: `wrong: the routes of ${astray.map((o) => o.id).join(", ")} do not reach ${e.to}.${port} in the layout` }
    }
  }
  const long = overlongSegment(f.layout, routes)
  if (long.taps.length > 0) return { said: `wrong: ${long.taps.length} fluid taps share a ${long.extent}-tile segment past the pipeline extent` }
  // B398: the layout's segments fit, but the game may disagree (a joint the layout does not model).
  const over = MS.overextendedPipe(surface, faction.force, f.layout, routes)
  if (over !== undefined) return { said: `wrong: the game says ${over} is past the pipeline extent, though the layout's segments fit` }
  const broken = brokenRoutes(f.layout, routes)
  if (broken.length > 0) return { said: `wrong: ${broken.length} of the layout's connection rules are broken (${broken.slice(0, 2).join("; ")})` }
  return { said: `nothing missing${port !== undefined ? `; at the port: ${portSnapshot(surface, faction.force, f.layout, to, port)}` : ""}` }
}

/** The pieces that are missing, turned, covered by an old belt, or split by a foreign underground (B52, B56, B95). */
function wrongPieces(ctx: Ctx, check: BuildCheck): LineFault | undefined {
  const turned = check.misdirected.map((w) => w.spec)
  const covered = check.stale.map((s) => s.spec)
  const wrong = [...check.missing, ...turned, ...covered]
  if (wrong.length === 0 && check.intruders.length === 0) return undefined
  const placing = placingNow(ctx)
  const busy = wrong.find((s) => placing[s.owner] !== undefined)
  if (busy !== undefined) return { said: `waits for ${placing[busy.owner]} to finish placing ${busy.owner} (B180)`, waits: true }
  const parts: string[] = []
  const add = (what: string, specs: EntitySpec[]): void => {
    if (specs.length > 0) parts.push(`${specs.length} ${what}${first(specs[0])}`)
  }
  add("missing", check.missing)
  add("of them ghosts no job builds", check.orphans)
  add("facing the wrong way", turned)
  add("under stale belts", covered)
  if (check.intruders.length > 0) parts.push(`${check.intruders.length} underground(s) inside its underground spans (first at ${check.intruders[0].position.x},${check.intruders[0].position.y})`)
  return { said: `wrong: ${parts.join(", ")}` }
}

function placingNow(ctx: Ctx): Record<string, IDS.GoalId> {
  return GH.placingOwners(ctx.f, ctx.tick, ctx.config.stallTicks, (id) => RT.getPlannerEntry(id)?.build)
}

function first(s: EntitySpec): string {
  return ` (first ${s.name} of ${s.owner} at ${s.x},${s.y})`
}

/** B354: what `routes` (and those hanging off them) break of the layout's own connection rules. */
function brokenRoutes(layout: LayoutState, routes: IDS.RouteId[]): string[] {
  const mine: Record<string, boolean> = {}
  for (const rid of LO.dependentRoutes(layout, routes)) mine[rid] = true
  const found = LO.checkLayout(layout, { block: () => 0 } as never, (ug) => prototypes.entity[ug]?.max_underground_distance ?? 5).broken
  return found.filter((p) => mine[p.route] === true).map((p) => `${p.route}: ${p.what}`)
}
