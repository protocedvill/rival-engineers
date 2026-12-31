import { eq, ok, run, test } from "./harness"
import { asciiTerrain, DX, DY, FREE, OWN, tkey, UNKNOWN } from "../src/planner/grid"
import { fluidExtent, fluidTile, joinedFluidBounds } from "../src/planner/fluids"
import { fluidSegments, overlongTaps } from "../src/planner/plan"
import { LayoutState, RouteStep } from "../src/planner/layout"
import { newPipeSearch, pipeFailureNotes, PipeRequest, PipeResult, PipeStep, provePipeSeal, routePipe, stepPipeSearch, unknownFrontier } from "../src/planner/pipe-router"

// T1: M7b pipe router. One fluid from a pipe-out port to a pipe-in port, preferring pipe-to-ground pairs, never letting
// a plain pipe touch another fluid, with a pump at least every pipeline extent.

function request(rows: string[], start: PipeRequest["start"], goal: PipeRequest["goal"], over: Partial<PipeRequest> = {}, fluids: Record<number, boolean> = {}): PipeRequest {
  const t = asciiTerrain(rows)
  return {
    start,
    goal,
    maxUnderground: 10,
    extent: 320,
    cost: (x, y) => (t.block(x, y) === FREE ? 1 : -1),
    under: (x, y) => t.block(x, y) !== 7,
    fluidNear: (x, y) => fluids[tkey(x, y)] === true,
    minCost: 1,
    ugCost: 2,
    pumpCost: 10,
    budget: 100000,
    ...over,
  }
}

/** Follows the steps as the game connects them: each element joins the next through its connection. Returns the error. */
function connected(steps: PipeStep[], req: PipeRequest): string | undefined {
  let x = req.start.x
  let y = req.start.y
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]
    if (s.x !== x || s.y !== y) return `step ${i} (${s.kind}) at ${s.x},${s.y}, expected ${x},${y}`
    if (s.kind === "ug-in") {
      const out = steps[i + 1]
      if (out === undefined || out.kind !== "ug-out" || out.dir !== s.dir) return `step ${i}: entrance without its exit`
      const k = math.abs(out.x - s.x) + math.abs(out.y - s.y)
      if (k < 2 || k > req.maxUnderground) return `step ${i}: exit ${k} tiles away`
      x = out.x + DX[s.dir]
      y = out.y + DY[s.dir]
      i++
    } else if (s.kind === "pump") {
      x = s.x + 2 * DX[s.dir]
      y = s.y + 2 * DY[s.dir]
    } else {
      x = s.x + DX[s.dir]
      y = s.y + DY[s.dir]
    }
  }
  const last = steps[steps.length - 1]
  const into = { x: req.goal.x + DX[req.goal.dir], y: req.goal.y + DY[req.goal.dir] }
  if (last.kind === "pipe" && (last.x !== req.goal.x || last.y !== req.goal.y)) return "the last pipe is not on the goal tile"
  if (last.kind === "ug-out" && (last.x + DX[last.dir] !== into.x || last.y + DY[last.dir] !== into.y)) return "the last exit does not face the port"
  return undefined
}

function route(req: PipeRequest): PipeResult {
  const r = routePipe(req)
  ok(r !== undefined, "a route")
  const bad = connected(r!.steps, req)
  ok(bad === undefined, bad ?? "")
  return r!
}

const OPEN = [".".repeat(60), ".".repeat(60), ".".repeat(60), ".".repeat(60), ".".repeat(60)]

test("pipe router: a straight line is mostly pipe-to-ground pairs", () => {
  const req = request(OPEN, { x: 1, y: 2, dir: 1 }, { x: 40, y: 2, dir: 1 })
  const r = route(req)
  let pairs = 0
  for (const s of r.steps) if (s.kind === "ug-in") pairs++
  ok(pairs >= 3, `undergrounds carry the line (${pairs} pairs)`)
  ok(r.steps.length <= 12, `few entities (${r.steps.length})`)
})

test("pipe router: M7c.8 a route never comes back to a tile it already took", () => {
  // Seed 11 minute 780: an underground arrives heading west at (4, 4); the port is three tiles north of it. The cheapest
  // state path loops (3,4) -> (3,5) -> (4,5) and enters (4, 4) again heading north for an underground up, but the exit
  // already stands there. The route has to take the longer loop through row 6 and go under from (4, 5).
  const rows = ["##########", "####.#####", "##########", "##########", "###..##.##", "###..#####", "###..#####", "##########"]
  const req = request(rows, { x: 7, y: 4, dir: 3 }, { x: 4, y: 1, dir: 0 }, { maxUnderground: 4, under: () => true })
  const r = route(req)
  const seen: Record<number, boolean> = {}
  for (const st of r.steps) {
    ok(seen[tkey(st.x, st.y)] !== true, `tile ${st.x},${st.y} used twice: ${r.steps.map((q) => `${q.kind}@${q.x},${q.y}`).join(" ")}`)
    seen[tkey(st.x, st.y)] = true
  }
})

test("B654: a route's own underground stretches never overlap on one line", () => {
  // full31-rand seed 2229258 (g100): the crude line comes down a column to a port on the side, with no room above the
  // port's tile. It went under that tile, turned round and came back up under its own stretch; the game joined the
  // wrong ends. The way round on the right is longer.
  const rows = [
    "###########", "###########", "#.#########", "###########", "###########", "###########", "###########", "###########",
    "###########", "#.........#", "#.#######.#", "#.#######.#", "#.#######.#", "#..######.#", "##.######.#", "#..######.#",
    "#.........#",
  ]
  const req = request(rows, { x: 1, y: 2, dir: 2 }, { x: 1, y: 9, dir: 3 }, { under: (x) => x === 1 })
  const r = route(req)
  const spans: { x: number; a: number; b: number }[] = []
  for (let i = 0; i < r.steps.length; i++) {
    const s = r.steps[i]
    if (s.kind !== "ug-in" || s.dir % 2 !== 0) continue
    const span = { x: s.x, a: math.min(s.y, r.steps[i + 1].y), b: math.max(s.y, r.steps[i + 1].y) }
    for (const o of spans) ok(o.x !== span.x || o.b < span.a || span.b < o.a, `stretches overlap: ${r.steps.map((q) => `${q.kind}@${q.x},${q.y}`).join(" ")}`)
    spans.push(span)
  }
})

test("pipe router: a plain pipe never stands next to another fluid", () => {
  // Another fluid's pipes run along row 1 from x = 5 to 50; this line passes right next to them along row 2 (only
  // underground ends may stand there), then turns down to its port on row 4.
  const fluids: Record<number, boolean> = {}
  for (let x = 5; x <= 50; x++) fluids[tkey(x, 1)] = true
  const req = request(OPEN, { x: 1, y: 2, dir: 1 }, { x: 55, y: 4, dir: 2 }, { under: (x, y) => y === 2 }, fluids)
  const r = route(req)
  for (const s of r.steps) {
    if (s.kind !== "pipe") continue
    for (let d = 0; d < 4; d++) ok(!fluids[tkey(s.x + DX[d], s.y + DY[d])], `pipe at ${s.x},${s.y} touches the other fluid`)
  }
})

test("pipe router: a wall is passed under, a long wall is gone around", () => {
  const rows = [".".repeat(40), ".".repeat(40), "....................#...................", ".".repeat(40), ".".repeat(40)]
  route(request(rows, { x: 1, y: 2, dir: 1 }, { x: 35, y: 2, dir: 1 }))
  // Water too wide to pass under (12 tiles): the line goes around.
  const wide = [".".repeat(40), "..........~~~~~~~~~~~~..................", "..........~~~~~~~~~~~~..................", "..........~~~~~~~~~~~~..................", ".".repeat(40)]
  const r = route(request(wide, { x: 1, y: 2, dir: 1 }, { x: 35, y: 2, dir: 1 }, { under: () => true }))
  for (const s of r.steps) ok(!(s.y >= 1 && s.y <= 3 && s.x >= 10 && s.x <= 21), `nothing placed on the water (${s.kind} at ${s.x},${s.y})`)
})

test("pipe router: a pump at least every extent; none on a short line", () => {
  const long = [".".repeat(400), ".".repeat(400), ".".repeat(400)]
  const r = route(request(long, { x: 1, y: 1, dir: 1 }, { x: 390, y: 1, dir: 1 }, { extent: 100 }))
  // The path between pumps (or from the source) stays within the extent.
  let pumps = 0
  let from = 1
  for (const s of r.steps) {
    if (s.kind !== "pump") continue
    pumps++
    ok(s.x - from <= 100, `segment from ${from} to the pump at ${s.x} within the extent`)
    from = s.x + 2
  }
  ok(390 - from <= 100, "the last segment within the extent")
  ok(pumps >= 3, `pumps on a 390-tile line with extent 100 (${pumps})`)
  eq(route(request(OPEN, { x: 1, y: 2, dir: 1 }, { x: 40, y: 2, dir: 1 }, { extent: 100 })).steps.filter((s) => s.kind === "pump").length, 0, "no pump within the extent")
})

test("B157: a pump needs a pole spot; without one the extent cannot be crossed", () => {
  const long = [".".repeat(120), ".".repeat(120), ".".repeat(120)]
  const req = (pole: (x: number, y: number, dir: number) => boolean) => request(long, { x: 1, y: 1, dir: 1 }, { x: 110, y: 1, dir: 1 }, { extent: 20, pole })
  eq(routePipe(req(() => false)), undefined, "no pump can stand: no route across the extent")
  ok(routePipe(req(() => true)) !== undefined, "with pole spots the line routes")
})

test("B157: a budget-exhausted search resumes on the same heap with a larger budget", () => {
  const req = request(OPEN, { x: 1, y: 2, dir: 1 }, { x: 55, y: 2, dir: 1 }, { budget: 1 })
  const s = newPipeSearch(req)
  while (s.status === "running") stepPipeSearch(s, req, 10)
  eq(s.status, "failed")
  eq(s.reason, "budget exhausted")
  // The plan's one retry: same search, same heap, a doubled budget.
  s.p.budget = 100000
  s.status = "running"
  s.reason = undefined
  while (s.status === "running") stepPipeSearch(s, req, 100000)
  eq(s.status, "found")
  eq(connected(s.result!.steps, req), undefined)
})

test("pipe router: M7c.8 the source's and consumer's own pipes count toward the first and last segments", () => {
  const rows = [".".repeat(200), ".".repeat(200), ".".repeat(200)]
  // 95 tiles apart with extent 100: no pump alone; a source holding 30 tiles of its own pipe needs one, early enough.
  eq(route(request(rows, { x: 1, y: 1, dir: 1 }, { x: 96, y: 1, dir: 1 }, { extent: 100 })).steps.filter((s) => s.kind === "pump").length, 0, "no pump without")
  const r = route(request(rows, { x: 1, y: 1, dir: 1 }, { x: 96, y: 1, dir: 1 }, { extent: 100, startRun: 30, goalRun: 10 }))
  const pumps = r.steps.filter((s) => s.kind === "pump")
  ok(pumps.length >= 1, `a pump (${pumps.length})`)
  ok(pumps[0].x - 1 + 30 <= 100, `the first segment with the source's pipes within the extent (pump at ${pumps[0].x})`)
  ok(96 - (pumps[pumps.length - 1].x + 2) + 10 <= 100, "the last segment with the consumer's pipes within the extent")
})

test("pipe router: M7c.8 a tap joining a nearly full segment puts a pump right away", () => {
  const rows = [".".repeat(120), ".".repeat(120), ".".repeat(120)]
  const r = route(request(rows, { x: 1, y: 1, dir: 1 }, { x: 60, y: 1, dir: 1 }, { extent: 100, starts: [{ x: 1, y: 1, dir: 1, run: 95 }] }))
  const pumps = r.steps.filter((s) => s.kind === "pump")
  ok(pumps.length >= 1 && pumps[0].x - 1 + 95 <= 100, `the first pump within the joined segment's last 5 tiles (${pumps[0]?.x})`)
})

test("pipe router: B362 a goal whose segment is already full is reached through a pump at the goal", () => {
  // d99r44 seed 44444: the joined crude stretch was at the extent. A pump belongs to no fluid segment, so a pump whose
  // output end is the goal tile adds nothing to it.
  const req = request(OPEN, { x: 1, y: 2, dir: 1 }, { x: 40, y: 2, dir: 1 }, { extent: 100, goalRun: 100 })
  const r = routePipe(req)
  ok(r !== undefined, "a route")
  const last = r!.steps[r!.steps.length - 1]
  eq(last.kind, "pump", `ends in a pump (${r!.steps.map((x) => x.kind).join(",")})`)
  eq(last.x + 1, 40, `its output end is the goal tile (${last.x},${last.y})`)
  eq(last.dir, 1, "facing the joined pipe")
})

test("pipe router: B356 a goal whose segment is already full fails at once when no pump fits there", () => {
  // The tile before the goal is blocked: no pump can arrive.
  const rows = OPEN.map((row, y) => (y === 2 ? row.substring(0, 39) + "#" + row.substring(40) : row))
  const req = request(rows, { x: 1, y: 2, dir: 1 }, { x: 40, y: 2, dir: 1 }, { extent: 100, goalRun: 100 })
  eq(routePipe(req), undefined)
  const s = newPipeSearch(req)
  const used = stepPipeSearch(s, req, 100000)
  eq(s.status, "failed")
  eq(used, 0)
  ok(s.reason !== undefined && s.reason.indexOf("goal segment full") >= 0, s.reason ?? "")
})

test("pipe router: B120 a tap starts beside an existing line of the same fluid", () => {
  // The line runs along row 1 (x 2..30); a tap may start on row 2 below any of its pipes, heading south.
  const starts: PipeRequest["starts"] = []
  for (let x = 2; x <= 30; x++) starts.push({ x, y: 2, dir: 2 })
  const rows = [".".repeat(40), ".".repeat(40), ".".repeat(40), ".".repeat(40), ".".repeat(40), ".".repeat(40)]
  const req = request(rows, { x: 0, y: 0, dir: 1 }, { x: 25, y: 5, dir: 2 }, { starts })
  const r = routePipe(req)
  ok(r !== undefined, "a route")
  const first = r!.steps[0]
  ok(first.y === 2 && first.x >= 2 && first.x <= 30, `starts beside the line (${first.x},${first.y})`)
  ok(r!.steps.length <= 4, `a short tap (${r!.steps.length} steps)`)
})

test("pipe router: a remote 800-tile field has a bounded search", () => {
  const rows: string[] = []
  for (let y = 0; y < 16; y++) rows.push(".".repeat(820))
  const req = request(rows, { x: 2, y: 8, dir: 1 }, { x: 810, y: 8, dir: 1 }, { extent: 320, budget: 200000 })
  const r = routePipe(req)
  ok(r !== undefined, "the remote field routes")
  ok(r!.expansions < 1000, `remote line is found without a broad search (${r!.expansions} expansions)`)
})

test("B156: a failed search's boxed-in goal is proved sealed; an open one is not", () => {
  // The walled-in case above: the goal at (10,2) is a one-tile pocket behind a ring of cliffs.
  const boxed = request([".".repeat(20), ".........###........", ".........#.#........", ".........###........", ".".repeat(20)], { x: 1, y: 2, dir: 1 }, { x: 10, y: 2, dir: 0 }, { under: () => false, budget: 20000 })
  const s = newPipeSearch(boxed)
  const seal = provePipeSeal(s, boxed, [boxed.start], 2000)
  ok(seal.proof !== undefined, "a proof")
  eq(seal.proof!.side, "goal")
  eq(seal.proof!.tiles, 1, "the pocket is one tile")
  eq(seal.proof!.edge, false)
  // Open ground: the goal reaches the start, so there is no seal to report.
  const open = request(OPEN, { x: 1, y: 2, dir: 1 }, { x: 10, y: 2, dir: 0 })
  eq(provePipeSeal(newPipeSearch(open), open, [open.start], 2000).proof, undefined)
  // A cap smaller than the pocket: inconclusive, never a false seal.
  const capped = provePipeSeal(newPipeSearch(open), open, [open.start], 3)
  eq(capped.proof, undefined)
  ok(capped.inconclusive, "the cap was hit")
  // The provider's own outside tile blocked: name the start side, never the goal.
  const startRows = [".".repeat(20), ".".repeat(20), ".#" + ".".repeat(18), ".".repeat(20), ".".repeat(20)]
  const startBlocked = request(startRows, { x: 1, y: 2, dir: 1 }, { x: 10, y: 2, dir: 0 })
  eq(provePipeSeal(newPipeSearch(startBlocked), startBlocked, [startBlocked.start], 2000).proof!.side, "start")
})

test("B157: the goal flood uses pipeClear; a passable goal reached only around another fluid is sealed", () => {
  // The goal tile is free and the start is connected, but a pipe at the goal would join another fluid one tile west.
  // Every arrival from the west, north or south is rejected by `pipeClear`; with no pipe-to-ground and no pump, the
  // exact reverse flood proves the seal (the old free-tile flood walked around and reached the goal).
  const start = { x: 1, y: 2, dir: 1 }
  const goal = { x: 10, y: 2, dir: 1 }
  const fluids: Record<number, boolean> = { [tkey(9, 2)]: true }
  const req = request(OPEN, start, goal, { maxUnderground: 1, pole: () => false }, fluids)
  const seal = provePipeSeal(newPipeSearch(req), req, [start], 2000)
  ok(seal.proof !== undefined, "a proof")
  eq(seal.proof!.side, "goal")
})

test("pipe router: no route when the goal is walled in", () => {
  const rows = [".".repeat(20), ".........###........", ".........#.#........", ".........###........", ".".repeat(20)]
  eq(routePipe(request(rows, { x: 1, y: 2, dir: 1 }, { x: 10, y: 2, dir: 0 }, { under: () => false, budget: 20000 })), undefined)
})

/**
 * M7 performance: a remote line into a pocket that opens away from the source (the seed 11 blue plan: crude from ~800
 * tiles west into a block walled by modules, open to the east). Walls are modules: nothing passes under them.
 */
function pocket(): { rows: string[]; under: (this: void, x: number, y: number) => boolean } {
  const rows: string[] = []
  for (let y = 0; y < 81; y++) {
    let row = ""
    for (let x = 0; x < 300; x++) {
      const wall = x >= 200 && x <= 262 && y >= 20 && y <= 60 && (x <= 201 || y <= 21 || y >= 59 || (x >= 261 && (y < 36 || y > 44)))
      row += wall ? "#" : "."
    }
    rows.push(row)
  }
  const t = asciiTerrain(rows)
  return { rows, under: (x, y) => t.block(x, y) !== OWN && t.block(x, y) !== UNKNOWN }
}

const COARSE = { cell: 8, longRoute: 128, corridorCells: 1 }

test("pipe router: M7 a long line into a pocket open away from it keeps to the coarse corridor", () => {
  const pk = pocket()
  const flat = routePipe(request(pk.rows, { x: 2, y: 40, dir: 1 }, { x: 210, y: 40, dir: 3 }, { under: pk.under, budget: 400000 }))
  const req = request(pk.rows, { x: 2, y: 40, dir: 1 }, { x: 210, y: 40, dir: 3 }, { under: pk.under, budget: 400000, ...COARSE })
  const r = route(req)
  ok(flat !== undefined, "the tile search alone routes it too")
  ok(r.expansions * 8 < flat!.expansions, `the corridor search is far cheaper (${r.expansions} work against ${flat!.expansions})`)
  ok(r.cost <= flat!.cost * 1.5, `and not much dearer (${r.cost} against ${flat!.cost})`)
})

test("pipe router: M7 the coarse pass proves a walled-in goal at once", () => {
  // The pocket closed: the goal cannot be reached, however much the tile search floods.
  const pk = pocket()
  const rows = pk.rows.map((row) => row.substring(0, 261) + "##" + row.substring(263))
  const t = asciiTerrain(rows)
  const under = (x: number, y: number): boolean => t.block(x, y) !== OWN && t.block(x, y) !== UNKNOWN
  const failure: { expansions?: number; reason?: string } = {}
  eq(routePipe(request(rows, { x: 2, y: 40, dir: 1 }, { x: 210, y: 40, dir: 3 }, { under, budget: 400000, failure, ...COARSE })), undefined)
  eq(failure.reason, "search exhausted")
  ok(failure.expansions! < 20000, `proved by the cells (${failure.expansions} work)`)
})

test("pipe router: M7 a resumed search keeps to the step budget and finds the one-shot route", () => {
  const pk = pocket()
  const req = request(pk.rows, { x: 2, y: 40, dir: 1 }, { x: 210, y: 40, dir: 3 }, { under: pk.under, budget: 400000, ...COARSE })
  const whole = route(req)
  const s = newPipeSearch(req)
  let steps = 0
  let most = 0
  while (s.status === "running") {
    // A cell's analysis may overrun the budget by one cell's work (8 for 8-tile cells).
    most = math.max(most, stepPipeSearch(s, req, 50))
    steps++
  }
  eq(s.status, "found")
  ok(steps > 10, `several steps (${steps})`)
  ok(most <= 50 + 4 * 8, `each step near its budget (most ${most})`)
  eq(s.result!.steps.length, whole.steps.length, "the same route")
  eq(s.result!.cost, whole.cost)
})

/** M7c.9: a band only undergrounds may pass under (belts), wider than a span, with one gap far to the south. */
function wideBand(): { rows: string[]; under: (this: void, x: number, y: number) => boolean } {
  const rows: string[] = []
  for (let y = 0; y < 120; y++) {
    let row = ""
    for (let x = 0; x < 300; x++) row += x >= 150 && x <= 163 && y < 110 ? "b" : "."
    rows.push(row)
  }
  return { rows, under: () => true }
}

test("pipe router: M7c.9 a band of belts wider than a span is no coarse passage (the corridor goes round it)", () => {
  const band = wideBand()
  const t = asciiTerrain(band.rows)
  // `b` is a belt: no pipe on it, but an underground may pass under (asciiTerrain reads it as free; cost says no).
  const req = request(band.rows, { x: 2, y: 10, dir: 1 }, { x: 290, y: 10, dir: 1 }, { cost: (x, y) => (t.block(x, y) === UNKNOWN || band.rows[y]?.substring(x, x + 1) === "b" ? -1 : 1), under: band.under, budget: 400000, ...COARSE })
  const r = routePipe(req)
  ok(r !== undefined, `routed (${req.failure?.reason ?? ""})`)
  ok(r!.steps.some((st) => st.y >= 110), "through the gap")
  // Before, the coarse pass read the band as open: the corridor ran straight at it and the search flooded the ground
  // in front of it (112297 expansions, against 3341).
  ok(r!.expansions < 20000, `a bounded search (${r!.expansions} expansions)`)
})

test("pipe router: B217 an underground exit never hands the next piece onto another fluid's tile", () => {
  // Seed 11 g62: an exit, then a plain pipe on the tile a steam engine's connection opens on; the water route joined
  // the steam and its last pieces could never be placed. Only one exit reaches past the gap: its next tile is that one.
  const rows = ["??????????????????????", "...XXXXXXXX...........", "??????????????????????"]
  const fluids: Record<number, boolean> = { [tkey(12, 1)]: true }
  const r = routePipe(request(rows, { x: 0, y: 1, dir: 1 }, { x: 21, y: 1, dir: 1 }, { maxUnderground: 9 }, fluids))
  ok(r === undefined || !r.steps.some((st) => st.x === 12 && st.y === 1), "no piece on the other fluid's tile")
})


test("pipeline extent routing accepts a bend inside both axes without a pump", () => {
  const rows = [
    "........",
    "???????.",
    "???????.",
    "???????.",
    "???????.",
    "???????.",
    "???????.",
    "???????.",
  ]
  const from = { x: 0, y: 0, dir: 1 }
  const to = { x: 7, y: 7, dir: 2 }
  const req = request(rows, from, to, { geometry: true, extent: 8, maxUnderground: 1, pole: () => false })
  const result = routePipe(req)
  ok(result !== undefined, "both axes fit")
  eq(result!.steps.length, 15, "the bend takes more pipes than the extent")
  const source = request(rows, from, to, { ...req, startBounds: fluidTile(-1, 0) })
  eq(routePipe(source), undefined, "the source pushes the horizontal axis past the extent")
  const sink = request(rows, from, to, { ...req, goalBounds: fluidTile(7, 8) })
  eq(routePipe(sink), undefined, "the destination pushes the vertical axis past the extent")
})

function column(x: number, y: number, count: number): RouteStep[] {
  const out: RouteStep[] = []
  for (let i = 0; i < count; i++) out.push({ kind: "pipe", x, y: y + i, dir: 2 })
  return out
}

test("B248: joined extent includes taps and facing underground ends, with pumps splitting segments", () => {
  const trunk: RouteStep[] = [...column(0, 0, 10), { kind: "pump", x: 0, y: 10, dir: 2 }, ...column(0, 12, 100)]
  const to = { module: "other", port: "in" }
  const branches = { trunk: { steps: trunk, to }, a: { steps: column(1, 20, 130), tapOf: "trunk", to } }
  for (const dir of [0, 2]) {
    const pair: RouteStep[] = [{ kind: "pipe-ug-in", x: 0, y: 112, dir }, { kind: "pipe-ug-out", x: 0, y: 155, dir }]
    const layout = { modules: [], routes: { ...branches, b: { steps: pair, tapOf: "trunk", to } } } as unknown as LayoutState
    const boxes = joinedFluidBounds(layout, ["trunk", "a", "b"])
    eq(fluidExtent(boxes.trunk[0] || undefined), 10, "the inlet side is separate")
    eq(boxes.trunk[10], false, "pump occupies neither segment")
    eq(fluidExtent(boxes.a[0] || undefined), dir === 2 ? 144 : 138, "only a facing underground extends the trunk")
    eq(fluidExtent(boxes.b[0] || undefined), dir === 2 ? 144 : 44, "underground span includes both ends")
  }
})

test("B335: opposite routes can share a manifold through two ports", () => {
  const from = { module: "s", port: "out" }
  const to = { module: "s", port: "in" }
  const def = { footprint: { w: 1, h: 5 }, entities: column(0, 0, 5).map((s) => ({ name: "pipe", x: s.x + 0.5, y: s.y + 0.5 })),
    ports: [{ id: "in", kind: "pipe-in", item: "water", pos: { x: 0.5, y: 0.5 }, dir: 8 },
      { id: "out", kind: "pipe-out", item: "water", pos: { x: 0.5, y: 4.5 }, dir: 8 }] }
  const fluid = { name: "water", extent: 320 }
  const layout = { modules: [{ id: "s", def, origin: { x: 0, y: 160 } }], routeOrder: ["a", "b"],
    routes: { a: { steps: column(0, 0, 160), to, fluid },
      b: { steps: column(0, 165, 160), from, to: { module: "other", port: "in" }, fluid } } } as unknown as LayoutState
  const extents = fluidSegments(layout, "water")
  eq(extents.a[0], 325, "both routes reach the same manifold")
  eq(extents.b[0], 325, "the two directions share one bounding extent")
})

test("B335: the repair targets overlong joined branches and skips a line too long on its own", () => {
  const fluid = { name: "crude-oil", extent: 320 }
  const to = { module: "s", port: "in" }
  const layout = (aLen: number, bStart: number) => ({
    modules: [],
    routeOrder: ["a", "b", "t", "x", "y"],
    routes: {
      a: { steps: column(0, 0, aLen), to, fluid },
      b: { steps: column(1, bStart, 200), to, joins: "a", fluid },
      t: { steps: column(2, bStart + 1, 100), to: { module: "other", port: "in" }, tapOf: "b", fluid },
      x: { steps: column(500, 0, 180), to: { module: "s2", port: "in" }, fluid },
      y: { steps: column(501, 170, 180), to: { module: "s2", port: "in" }, joins: "x", fluid },
    },
  } as unknown as LayoutState)
  eq(overlongTaps(layout(150, 130), ["t"]).join(","), "a,b,t", "pick the two joined feeds and their tap")
  eq(overlongTaps(layout(150, 100), ["t"]).join(","), "", "fits together")
  eq(overlongTaps(layout(400, 130), ["t"]).join(","), "", "trunk A is too long on its own")
  eq(overlongTaps(layout(150, 130), ["x"]).join(","), "x,y", "other segments are independent")
  eq(overlongTaps(layout(150, 155), ["t"]).join(","), "", "a logical B149 link with no physical contact does not join")
})

test("pre-soak review: joined fluid bounds of no lines is empty (no nil index)", () => {
  const layout = { modules: [], routes: {} } as unknown as LayoutState
  const boxes = joinedFluidBounds(layout, [])
  let n = 0
  for (const [_k] of pairs(boxes)) n++
  eq(n, 0, "no segments")
})


/**
 * B383 (`fx5` seed 222): a remote crude line was scanned only along a straight corridor and a lake ~100 tiles wide sat
 * across it; the way around lay in unknown ground. The failed search names the unknown chunks beside what it reached,
 * and once they are scanned a fresh search finds the way round.
 */
function lakeAcross(scanned: boolean): string[] {
  const rows: string[] = []
  for (let y = 0; y < 96; y++) {
    let row = ""
    for (let x = 0; x < 160; x++) {
      const lake = x >= 60 && x <= 99 && y >= 16 && y <= 79
      const corridor = y >= 32 && y <= 63
      row += lake ? "~" : corridor || scanned ? "." : "?"
    }
    rows.push(row)
  }
  return rows
}

test("pipe router: B383 a search stopped by unknown ground names its chunks, and routes once they are scanned", () => {
  const blocked = asciiTerrain(lakeAcross(false))
  const req = request(lakeAcross(false), { x: 2, y: 48, dir: 1 }, { x: 157, y: 48, dir: 1 }, { budget: 400000, ...COARSE })
  const s = newPipeSearch(req)
  while (s.status === "running") stepPipeSearch(s, req, 5000)
  eq(s.status, "failed", "no way round the lake on known ground")
  const chunks = unknownFrontier(s, (x, y) => blocked.block(x, y) === UNKNOWN, 128)
  ok(chunks.length > 0, "the unknown chunks beside the reached ground are named")
  ok(chunks.some((c) => c.x >= 0 && (c.y === 0 || c.y === 2)), "chunks of the unknown bands round the lake among them")
  const open = request(lakeAcross(true), { x: 2, y: 48, dir: 1 }, { x: 157, y: 48, dir: 1 }, { budget: 400000, ...COARSE })
  const again = newPipeSearch(s.p)
  while (again.status === "running") stepPipeSearch(again, open, 5000)
  eq(again.status, "found", "a fresh search over the scanned ground goes round the lake")
})

test("pipe router: a long search that gives up its corridor says where the corridor stopped leading on", () => {
  // No pump can stand anywhere and the extent is short: the corridor round the lake is open, but no segment reaches.
  const open = request(lakeAcross(true), { x: 2, y: 48, dir: 1 }, { x: 157, y: 48, dir: 1 }, { budget: 60000, extent: 70, geometry: true, pole: () => false, ...COARSE })
  const s = newPipeSearch(open)
  while (s.status === "running") stepPipeSearch(s, open, 5000)
  eq(s.status, "failed", "no way within the extent")
  const box = s.corridorBox!
  ok(box.x <= 2 && box.x + box.w > 157 && (box.y < 16 || box.y + box.h > 80), `the box holds the way round (${box.x},${box.y} ${box.w}x${box.h})`)
  const notes = pipeFailureNotes(s, open)
  const m = string.match(notes, "corridor over .- (%d+) of (%d+) cells left at (%d+),")
  ok(m[0] !== undefined, notes)
  ok(tonumber(m[0])! > 0 && tonumber(m[0])! < tonumber(m[1])!, `it got part of the way: ${notes}`)
})

// B409 (seeds 222 and 3333, five runs): water the crew can fill costs 20 a tile, and the coarse pass and the corridor's
// guide counted it like open ground. The corridor led through the lake, and the tile search, which pays for the fill,
// flooded the shore until its budget was gone. The lake here is wider than a span and fillable from both shores.
test("pipe router: a long line goes round a lake it could fill (B409)", () => {
  const lake = (x: number, y: number): boolean => x >= 60 && x < 340 && y >= -400 && y < 260 && x % 40 < 26
  const inside = (x: number, y: number): boolean => x >= -40 && x < 440 && y >= -440 && y < 440
  const req = request(OPEN, { x: 0, y: 0, dir: 1 }, { x: 400, y: 0, dir: 1 }, {
    cost: (x, y) => (!inside(x, y) ? -1 : lake(x, y) ? 21 : 1),
    under: (x, y) => inside(x, y),
    minCost: 0.81,
    geometry: true,
    budget: 400000,
    cell: 8,
    longRoute: 128,
    corridorCells: 1,
  })
  const r = route(req)
  ok(r.expansions < 100000, `found well inside the budget (${r.expansions})`)
})

run("pipe-router")
