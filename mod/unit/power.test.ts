import { assemblerRow, labArray, miningOutpost, radarCell, steamBlock } from "../src/modules/generators"
import { IDENTITY, Transform, transformModule } from "../src/modules/geometry"
import { moduleId, poleId, poleLineId, layoutClaimTag } from "../src/shared/ids"
import { ModuleDef } from "../src/modules/types"
import { CLIFF, FREE, OWN, TerrainView, tkey, UNKNOWN, WATER } from "../src/planner/grid"
import { commitModule, growthArea, LayoutState, newLayout, PlacedModule, pumpPoleLine } from "../src/planner/layout"
import { BuiltPole, newPoleJob, polesNow, powerRoles, stepPoles, unpoweredModules } from "../src/planner/power"
import { selectPolicy } from "../src/planner/policy"
import { RouteRequest, tileCost } from "../src/planner/router"
import { beltTiers } from "../src/planner/capacity"
import { eq, ok, run, test } from "./harness"
import { vanillaFacts as F } from "./vanilla-facts"

// T1: the pole network planner (SPEC §5.3 Power): lines of small poles join every consumer module's poles to a
// generator module's, around obstacles, within wire reach, on free tiles only.

const POLICY = selectPolicy("early-compact", {})

function place(state: LayoutState, id: string, def: ModuleDef, x: number, y: number, t: Transform = IDENTITY): PlacedModule {
  const d = t.rot === 0 && !t.mirror ? def : transformModule(def, t)
  const m: PlacedModule = { id: moduleId(id), canonical: def, def: d, transform: t, origin: { x, y }, rect: { x, y, w: d.footprint.w, h: d.footprint.h } }
  commitModule(state, m, F, 1)
  return m
}

/** Free terrain w × h with optional per-tile blocks. */
function terrain(w: number, h: number, blocks: Record<number, number> = {}): TerrainView {
  return {
    block: (x, y) => (x < 0 || y < 0 || x >= w || y >= h ? UNKNOWN : (blocks[tkey(x, y)] ?? FREE)),
    ore: () => undefined,
  }
}

/** Checks every planned pole: on a free tile, and the line chains within wire reach. */
function poleProblems(layout: LayoutState, view: TerrainView): string[] {
  const out: string[] = []
  for (const p of layout.poles ?? []) {
    if (view.block(p.x, p.y) !== FREE) out.push(`pole ${p.id} on blocked terrain`)
    const occ = layout.occ[tkey(p.x, p.y)]
    if (occ !== `x:${p.line}`) out.push(`pole ${p.id} tile tagged ${occ}`)
    if (layout.routeOcc[tkey(p.x, p.y)] !== undefined) out.push(`pole ${p.id} on a route`)
  }
  return out
}

const steam = steamBlock(F, { boilers: 1 })
const labs = labArray(F, { labs: 2, packs: ["automation-science-pack"], headFed: false })

test("power roles: the steam block is a source, a lab array a consumer", () => {
  const layout = newLayout()
  place(layout, "steam", steam, 2, 2)
  place(layout, "labs", labs, 40, 4)
  const r = powerRoles(layout, F)
  eq(r.sources.join(","), "steam", "sources")
  eq(r.consumers.join(","), "labs", "consumers")
})

test("a line of small poles joins a lab array 40 tiles from the steam block; each hop within wire reach", () => {
  const layout = newLayout()
  place(layout, "steam", steam, 2, 2)
  place(layout, "labs", labs, 50, 4)
  const view = terrain(80, 30)
  eq(unpoweredModules(layout, F).join(","), "labs", "unpowered before")
  const job = polesNow(layout, view, F, POLICY)
  eq(job.phase, "done", "done")
  eq(unpoweredModules(layout, F).length, 0, "everything powered after")
  const n = layout.poles?.length ?? 0
  // The gap between the two modules' nearest poles is about 41 tiles: at least 5 hops, few more.
  ok(n >= 5 && n <= 8, `${n} poles`)
  eq(poleProblems(layout, view).length, 0, poleProblems(layout, view).join("; "))
  eq(layout.poleLines?.length, 1, "one line")
  eq(layout.poleLines![0].to, "labs", "joined the labs")
})

test("B206: a medium-pole module whose every pole has 5 others in reach still gets a line (the count is an upper bound)", () => {
  // seed 222 (min ~250): "every pole has all wire connections in use" on each new medium-pole module. In-game these
  // poles have 2-3 wires (engine test "B206 finding").
  const row = assemblerRow(F, { recipe: "iron-gear-wheel", count: 8, pole: "medium-electric-pole" })
  const layout = newLayout()
  place(layout, "steam", steam, 2, 2)
  place(layout, "row", row, 50, 4)
  const view = terrain(90, 40)
  const job = polesNow(layout, view, F, POLICY, "poles:", "medium-electric-pole")
  const why: string[] = []
  for (const [k, v] of pairs(job.failures)) why.push(`${k as string}: ${v as string}`)
  eq(job.phase, "done", `done (${why.join("; ")})`)
  eq(unpoweredModules(layout, F).join(","), "", `everything powered (${why.join("; ")}; ${(layout.poles ?? []).length} line poles)`)
  eq(poleProblems(layout, view).length, 0, poleProblems(layout, view).join("; "))
})

/** B210: every module pole of the layout as built, on `net` by module id, with `wires` copper wires each. */
function builtPoles(layout: LayoutState, net: Record<string, number>, wires: Record<string, number>): Record<number, { net: number; wires: number }> {
  const out: Record<number, { net: number; wires: number }> = {}
  for (const m of layout.modules) {
    for (const e of m.def.entities) {
      if (F.entity(e.name)?.type !== "electric-pole") continue
      out[tkey(math.floor(m.origin.x + e.x), math.floor(m.origin.y + e.y))] = { net: net[m.id], wires: wires[m.id] }
    }
  }
  return out
}

test("B210: a built module whose poles the game left off the network gets a line, though its poles are in reach", () => {
  // m7-b208 seed 222: a steel column's poles stood 5 tiles from the grid's poles, each of those with 5 wires already:
  // the game made no wire, the column stood unpowered for 6 game-hours, and every plan counted it powered by reach.
  const layout = newLayout()
  place(layout, "steam", steam, 2, 2)
  place(layout, "labs", labs, steam.footprint.w + 4, 2)
  eq(unpoweredModules(layout, F).join(","), "", "by reach the labs are on the network")
  const job = newPoleJob("poles:", "small-electric-pole", F)
  job.built = builtPoles(layout, { steam: 1, labs: 2 }, { steam: 4, labs: 0 })
  const view = terrain(80, 40)
  while (!stepPoles(job, layout, view, F, POLICY, 1000)) {
    // budgeted steps
  }
  const why: string[] = []
  for (const [k, v] of pairs(job.failures)) why.push(`${k as string}: ${v as string}`)
  eq(job.phase, "done", `done (${why.join("; ")})`)
  eq(why.length, 0, why.join("; "))
  ok(job.connected.indexOf(moduleId("labs")) >= 0, "the labs joined")
  ok((layout.poles ?? []).length >= 1, `a line pole bridges them (${(layout.poles ?? []).length})`)
})

test("B421 (rx12 seed 2034469): a built module with part of its poles off the grid is not powered, and is joined", () => {
  const layout = newLayout()
  place(layout, "steam", steam, 2, 2)
  place(layout, "labs", labs, steam.footprint.w + 4, 2)
  // The labs' first pole (the nearest to the plant) is on the grid; the others are one island.
  const built = builtPoles(layout, { steam: 1, labs: 2 }, { steam: 1, labs: 1 })
  const own: number[] = []
  for (const e of labs.entities) if (F.entity(e.name)?.type === "electric-pole") own.push(tkey(math.floor(steam.footprint.w + 4 + e.x), math.floor(2 + e.y)))
  ok(own.length >= 2, `the labs have several poles (${own.length})`)
  built[own[0]] = { net: 1, wires: 5 }
  eq(unpoweredModules(layout, F).join(","), "", "by reach all is well")
  eq(unpoweredModules(layout, F, built).join(","), "labs", "as wired, part of the labs is off")
  const job = newPoleJob("poles:", "small-electric-pole", F)
  job.built = built
  while (!stepPoles(job, layout, terrain(80, 40), F, POLICY, 1000)) {
    // budgeted steps
  }
  eq(job.failures[moduleId("labs")], undefined, "no failure")
  ok((layout.poles ?? []).length >= 1, "a line pole joins the island")
  eq(unpoweredModules(layout, F, built).join(","), "", "and the labs count as powered with it")
})

test("B421: a module partly on the grid that cannot be joined fails no plan", () => {
  const layout = newLayout()
  place(layout, "steam", steam, 2, 2)
  place(layout, "labs", labs, steam.footprint.w + 4, 2)
  const built = builtPoles(layout, { steam: 1, labs: 2 }, { steam: 5, labs: 5 })
  for (const e of labs.entities) if (F.entity(e.name)?.type === "electric-pole") {
    built[tkey(math.floor(steam.footprint.w + 4 + e.x), math.floor(2 + e.y))] = { net: 1, wires: 5 }
    break
  }
  const job = newPoleJob("poles:", "small-electric-pole", F)
  job.built = built
  while (!stepPoles(job, layout, terrain(80, 40), F, POLICY, 1000)) {
    // budgeted steps
  }
  eq(job.failures[moduleId("labs")], undefined, "left as it was")
  ok(job.partial?.[moduleId("labs")] !== undefined, "B469: and the job says why")
})

test("B210: a built pole with five wires is no source and no target", () => {
  const layout = newLayout()
  place(layout, "steam", steam, 2, 2)
  place(layout, "labs", labs, steam.footprint.w + 4, 2)
  const job = newPoleJob("poles:", "small-electric-pole", F)
  job.built = builtPoles(layout, { steam: 1, labs: 2 }, { steam: 5, labs: 0 })
  while (!stepPoles(job, layout, terrain(80, 40), F, POLICY, 1000)) {
    // budgeted steps
  }
  eq(job.failures[moduleId("labs")], "every pole has all wire connections in use", "the labs cannot join a full network")
  eq((layout.poles ?? []).length, 0, "no line from a full pole")
})

test("B372: a full built pole wired to the ghosts of planned poles still joins them (b368 seed 44444)", () => {
  // A roboport's pole had all 5 copper slots wired to ghosts of its own pole line; every plan saw it full and failed
  // "every pole has all wire connections in use". The labs' poles here are those ghosts: still unbuilt, already wired.
  const layout = newLayout()
  place(layout, "steam", steam, 2, 2)
  place(layout, "labs", labs, steam.footprint.w + 4, 2)
  const all = builtPoles(layout, { steam: 1, labs: 2 }, { steam: 5, labs: 0 })
  const labsPoles: number[] = []
  for (const e of labs.entities) if (F.entity(e.name)?.type === "electric-pole") labsPoles.push(tkey(math.floor(steam.footprint.w + 4 + e.x), math.floor(2 + e.y)))
  const built: Record<number, BuiltPole> = {}
  for (const [k, v] of pairs(all)) if (labsPoles.indexOf(k as number) < 0) built[k as number] = { ...v, ghosts: labsPoles }
  const job = newPoleJob("poles:", "small-electric-pole", F)
  job.built = built
  while (!stepPoles(job, layout, terrain(80, 40), F, POLICY, 1000)) {
    // budgeted steps
  }
  const why: string[] = []
  for (const [k, v] of pairs(job.failures)) why.push(`${k as string}: ${v as string}`)
  eq(why.length, 0, why.join("; "))
  ok(job.connected.indexOf(moduleId("labs")) >= 0, "the labs joined through the wired ghosts")
})

test("B210: built poles on one network but out of reach are not joined (the poles between them may be evicted)", () => {
  // m7-b213: the first production plan evicted bootstrap pole lines (B37); the grid and the temp factories were still
  // one game network through them, so the pole step joined them by network and planned no line: every seed lost power.
  const layout = newLayout()
  place(layout, "steam", steam, 2, 2)
  place(layout, "labs", labs, steam.footprint.w + 20, 2)
  eq(unpoweredModules(layout, F, builtPoles(layout, { steam: 1, labs: 1 }, { steam: 1, labs: 1 })).join(","), "labs", "one game network, nothing in reach: unpowered")
  const job = newPoleJob("poles:", "small-electric-pole", F)
  job.built = builtPoles(layout, { steam: 1, labs: 1 }, { steam: 1, labs: 1 })
  while (!stepPoles(job, layout, terrain(100, 40), F, POLICY, 1000)) {
    // budgeted steps
  }
  eq(job.phase, "done", "done")
  ok((layout.poles ?? []).length >= 1, `a line joins them (${(layout.poles ?? []).length})`)
})

test("M7c.8: each pump pole of a fluid route needs its own path to the network, not just one pump of the line", () => {
  const layout = newLayout()
  place(layout, "steam", steam, 2, 2)
  const line = pumpPoleLine("route:crude")
  // One pump beside the steam block's pole, the other 60 tiles down the same line.
  const sp = steam.entities.find((e) => F.entity(e.name)?.type === "electric-pole")!
  const sx = math.floor(2 + sp.x)
  const sy = math.floor(2 + sp.y)
  const near = { id: poleId(`${line}:1`), name: "small-electric-pole", x: sx + 3, y: sy, line }
  const far = { id: poleId(`${line}:2`), name: "small-electric-pole", x: sx + 60, y: sy, line }
  layout.poles = [near, far]
  for (const p of layout.poles) layout.occ[tkey(p.x, p.y)] = layoutClaimTag(`x:${line}`)
  layout.poleLines = [{ id: line, to: moduleId("route:crude"), from: "pump", poles: [near.id, far.id] }]
  eq(unpoweredModules(layout, F).join(","), far.id, "only the far pump's pole is off the network")
  const job = polesNow(layout, terrain(100, 30), F, POLICY)
  eq(job.phase, "done", "done")
  eq(unpoweredModules(layout, F).length, 0, "both pumps powered after")
})

test("D52 (3): a mining outpost's room to grow is a hard claim: the pole line goes around it", () => {
  const layout = newLayout()
  place(layout, "steam", steam, 2, 2)
  // The labs east of the strip the mine grows into (south of it, x 30..38): a straight line would cross it.
  place(layout, "labs", labs, 60, 20)
  const mine = place(layout, "mine", miningOutpost(F, { resource: "coal", rows: 2, sides: 2, drill: "burner-mining-drill" }), 30, 0)
  const g = growthArea(mine)!
  print(`  mine ${mine.rect.x},${mine.rect.y} ${mine.rect.w}x${mine.rect.h}, growth ${g.x},${g.y} ${g.w}x${g.h}`)
  let claimed = 0
  for (const [, owner] of pairs(layout.mine ?? {})) if (owner === "mine") claimed++
  eq(claimed, g.w * g.h, "every tile of its growth area is claimed")
  const view = terrain(100, 90)
  const job = polesNow(layout, view, F, POLICY)
  eq(job.phase, "done", "done")
  eq(unpoweredModules(layout, F).length, 0, "everything powered")
  for (const p of layout.poles ?? []) ok(layout.mine![tkey(p.x, p.y)] === undefined, `pole ${p.id} at ${p.x},${p.y} off the mine's room to grow`)
  // Routes: another module's route can't take it, the outpost's own can.
  const req = (to: string): RouteRequest => ({ id: "r", conn: "r", item: "coal", to: { module: to, port: "in" }, goal: { x: 0, y: 0, dir: 0 }, tier: beltTiers(F)[0], own: {} })
  ok(tileCost(layout, view, POLICY, req("labs"), false, g.x + 1, g.y + 3) < 0, "another module's route is refused")
  ok(tileCost(layout, view, POLICY, req("mine"), false, g.x + 1, g.y + 3) >= 0, "the outpost's own route may pass")
})

test("poles go around a lake and never stand on water, cliffs or other structures", () => {
  const layout = newLayout()
  place(layout, "steam", steam, 2, 10)
  place(layout, "labs", labs, 55, 12)
  const blocks: Record<number, number> = {}
  // A wall of water 12 wide from y = 0 to y = 34 (open below), and a cliff band.
  for (let x = 25; x < 37; x++) for (let y = 0; y < 34; y++) blocks[tkey(x, y)] = WATER
  for (let x = 40; x < 42; x++) for (let y = 0; y < 30; y++) blocks[tkey(x, y)] = CLIFF
  blocks[tkey(20, 36)] = OWN
  const view = terrain(80, 50, blocks)
  const job = polesNow(layout, view, F, POLICY)
  eq(unpoweredModules(layout, F).length, 0, `powered (failures: ${tostring(job.failures.labs)})`)
  eq(poleProblems(layout, view).length, 0, poleProblems(layout, view).join("; "))
  let below = false
  for (const p of layout.poles!) if (p.y >= 34) below = true
  ok(below, "the line passes below the lake")
})

test("no generator yet: nothing to connect, no poles; modules within reach need none", () => {
  const a = newLayout()
  place(a, "labs", labs, 2, 2)
  const j = polesNow(a, terrain(40, 20), F, POLICY)
  eq(j.phase, "done", "done")
  eq(a.poles?.length ?? 0, 0, "no poles without a generator")
  const b = newLayout()
  place(b, "steam", steam, 2, 2)
  // The lab array's poles are within 7.5 of the steam block's right-hand poles.
  place(b, "labs", labs, 8, 2)
  polesNow(b, terrain(40, 20), F, POLICY)
  eq(b.poles?.length ?? 0, 0, "adjacent modules join directly")
  eq(unpoweredModules(b, F).length, 0, "powered")
})

test("B43: a consumer whose trunk line was evicted joins through the line still hanging off it", () => {
  const layout = newLayout()
  place(layout, "steam", steam, 2, 2)
  const m = place(layout, "labs", labs, 50, 4)
  polesNow(layout, terrain(80, 30), F, POLICY)
  eq(unpoweredModules(layout, F).length, 0, "joined first")
  // B37 evicted the line's first part (report 333968: a route took the trunk): only its last two poles stay, as a line
  // of their own still joined to the labs.
  const line = layout.poleLines![0]
  const keep = layout.poles!.filter((p) => p.line === line.id).slice(-2)
  for (const p of layout.poles!) delete layout.occ[tkey(p.x, p.y)]
  layout.poles = keep.map((p, i) => ({ ...p, id: poleId(`poles:old:0.${i}`), line: poleLineId("poles:old:0") }))
  for (const p of layout.poles) layout.occ[tkey(p.x, p.y)] = layoutClaimTag("x:poles:old:0")
  layout.poleLines = [{ id: poleLineId("poles:old:0"), from: "poles:gone", to: moduleId("labs"), poles: layout.poles.map((p) => p.id) }]
  // Every tile in wire reach of the labs' own poles is taken (a mine's growth room in the report).
  for (const e of m.def.entities) {
    if (e.name !== "small-electric-pole") continue
    for (let x = math.floor(m.origin.x + e.x) - 8; x <= m.origin.x + e.x + 8; x++) {
      for (let y = math.floor(m.origin.y + e.y) - 8; y <= m.origin.y + e.y + 8; y++) {
        const k = tkey(x, y)
        if (layout.occ[k] === undefined) layout.reserved[k] = layoutClaimTag("test")
      }
    }
  }
  eq(unpoweredModules(layout, F).join(","), "labs", "cut off")
  const job = polesNow(layout, terrain(80, 30), F, POLICY, "poles:new:")
  eq(unpoweredModules(layout, F).length, 0, `joined again (${tostring(job.failures.labs)})`)
})

test("B39: a second steam block joins the first one's network (old: its own island, powering nothing)", () => {
  const layout = newLayout()
  place(layout, "steam", steam, 2, 2)
  place(layout, "labs", labs, 12, 2)
  // The second plant 40 tiles south, nothing near it.
  place(layout, "steam2", steam, 2, 50)
  polesNow(layout, terrain(60, 80), F, POLICY)
  eq(unpoweredModules(layout, F).length, 0, "one network")
  ok((layout.poleLines ?? []).some((l) => l.to === "steam2"), "a line joins the second plant")
  eq(poleProblems(layout, terrain(60, 80)).length, 0, poleProblems(layout, terrain(60, 80)).join("; "))
})

test("budgeted: stepping 5 units at a time gives the same line", () => {
  const mk = (): LayoutState => {
    const l = newLayout()
    place(l, "steam", steam, 2, 2)
    place(l, "labs", labs, 50, 4)
    return l
  }
  const a = mk()
  polesNow(a, terrain(80, 30), F, POLICY)
  const b = mk()
  const job = newPoleJob("poles:", "small-electric-pole", F)
  let steps = 0
  while (!stepPoles(job, b, terrain(80, 30), F, POLICY, 5)) steps++
  ok(steps > 3, `${steps} steps`)
  eq(b.poles!.length, a.poles!.length, "same pole count")
  for (let i = 0; i < a.poles!.length; i++) eq(`${b.poles![i].x},${b.poles![i].y}`, `${a.poles![i].x},${a.poles![i].y}`, `pole ${i}`)
})

test("unreachable consumer (walled in by water): reported, not crashing", () => {
  const layout = newLayout()
  place(layout, "steam", steam, 2, 2)
  place(layout, "labs", labs, 50, 6)
  const blocks: Record<number, number> = {}
  // Wires span water, so the moat is wider than a hop and covers the whole map's height.
  for (let x = 28; x < 40; x++) for (let y = 0; y < 30; y++) blocks[tkey(x, y)] = WATER
  const job = polesNow(layout, terrain(80, 30, blocks), F, POLICY)
  eq(job.phase, "done", "done")
  ok(job.failures.labs !== undefined, "failure recorded")
  eq(unpoweredModules(layout, F).join(","), "labs", "still unpowered")
})

test("D62: a radar outpost 400 tiles out gets a pole line along its explored strip, around a lake, never onto unknown ground", () => {
  const layout = newLayout()
  // Home zone x 0..119, y 400..519 (the steam block in it); the arm's strip runs north from it, x 30..94, to y -20.
  place(layout, "steam", steam, 50, 460)
  place(layout, "radar", radarCell(F, {}), 60, 0)
  const blocks: Record<number, number> = {}
  // A lake across most of the strip at y 200..230 (a gap on its west side), and scattered cliffs.
  for (let y = 200; y <= 230; y++) for (let x = 40; x <= 94; x++) blocks[tkey(x, y)] = WATER
  for (let y = 0; y < 400; y += 37) for (let x = 30; x <= 94; x += 11) blocks[tkey(x, y)] = CLIFF
  const known = (x: number, y: number): boolean => (x >= 0 && x < 120 && y >= 400 && y < 520) || (x >= 30 && x <= 94 && y >= -20 && y < 400)
  const view: TerrainView = { block: (x, y) => (!known(x, y) ? UNKNOWN : (blocks[tkey(x, y)] ?? FREE)), ore: () => undefined }
  const job = polesNow(layout, view, F, POLICY)
  eq(job.phase, "done", "done")
  eq(unpoweredModules(layout, F).length, 0, `radar powered (${job.failures.radar ?? ""})`)
  eq(poleProblems(layout, view).length, 0, poleProblems(layout, view).join("; "))
  const n = layout.poles?.length ?? 0
  // About 460 tiles at up to 7.5 per hop, plus the detour: 62 at best.
  ok(n >= 60 && n <= 90, `${n} poles`)
  // 65 poles for about 75k work when written: less than a typical production plan.
  ok(job.work < 300000, `work ${job.work}`)
})

run("power")
