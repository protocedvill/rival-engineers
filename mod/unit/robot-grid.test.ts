import { cellHasRoom, cellKey, cellPoint, cellRole, farPoint, hubOnly, nextCell, parseCellRole, stepAnchor } from "../src/strategy/robot-grid"
import { eq, ok, run, test } from "./harness"

const O = { x: 10, y: 20 }
const base = (rects: [number, number, number, number][]) => rects.map(([x, y, w, h]) => ({ x, y, w, h }))

test("M7d.5: roboport roles round-trip, negative cells too", () => {
  eq(cellRole({ i: -2, j: 3 }), "roboport:-2,3")
  const c = parseCellRole("roboport:-2,3")!
  eq(cellKey(c), "-2,3")
  eq(parseCellRole("radar"), undefined, "another role")
  eq(parseCellRole("roboport:x"), undefined, "malformed")
  const p = cellPoint(O, 36, { i: -1, j: 2 })
  eq(`${p.x},${p.y}`, "-26,92")
})

test("M7d.5: the hub first, then the neighbour cell covering the most uncovered base", () => {
  const modules = base([[0, 0, 20, 20], [100, 10, 30, 30], [10, 120, 10, 10]])
  const input = { modules, cells: [], failed: {}, origin: O, spacing: 36, constructionRadius: 55, max: 10 }
  eq(cellKey(nextCell(input)!), "0,0", "the hub")
  // The hub (10, 20) covers x -45..65, y -35..75: the module at (115, 25) and the one at (15, 125) are open.
  // Cell 1,0 (46, 20) reaches x to 101: not 115; cell 0,1 (10, 56) reaches y to 111: not 125. Nothing next to the hub
  // reaches either. B226: the network steps toward them anyway: cells 1,0 and 0,1 both come 69 tiles from one (the hub
  // is 105 away), so the lower i wins.
  eq(cellKey(nextCell({ ...input, cells: [{ i: 0, j: 0 }] })!), "0,1", "B226: a bridge cell toward the open modules")
  const near = base([[0, 0, 20, 20], [80, 10, 30, 30], [10, 100, 10, 10]])
  // Now cell 1,0 reaches the 900-tile module (centre x 95), cell 0,1 the 100-tile one (centre y 105): the bigger wins.
  eq(cellKey(nextCell({ ...input, modules: near, cells: [{ i: 0, j: 0 }] })!), "1,0", "most uncovered area")
  eq(cellKey(nextCell({ ...input, modules: near, cells: [{ i: 0, j: 0 }], failed: { "1,0": true } })!), "0,1", "a failed cell is skipped")
  eq(nextCell({ ...input, modules: near, cells: [{ i: 0, j: 0 }, { i: 1, j: 0 }, { i: 0, j: 1 }] }), undefined, "covered")
  eq(nextCell({ ...input, modules: near, cells: [{ i: 0, j: 0 }], max: 1 }), undefined, "network full")
  eq(nextCell({ ...input, failed: { "0,0": true } }), undefined, "the hub failed")
})

test("M7d.5: equal coverage goes to the cell nearest the hub, then the lowest i, then the lowest j", () => {
  // Two equal modules west and east of the hub, just outside its area.
  const modules = base([[-60, 15, 10, 10], [70, 15, 10, 10]])
  const input = { modules, cells: [{ i: 0, j: 0 }], failed: {}, origin: O, spacing: 36, constructionRadius: 55, max: 10 }
  eq(cellKey(nextCell(input)!), "-1,0", "lowest i")
  ok(nextCell({ ...input, cells: [{ i: 0, j: 0 }, { i: -1, j: 0 }] }) !== undefined, "the east one next")
  eq(cellKey(nextCell({ ...input, cells: [{ i: 0, j: 0 }, { i: -1, j: 0 }] })!), "1,0")
})

test("B192: a cell whose window has no room for the roboport among the modules is skipped", () => {
  const room = { w: 5, h: 4, window: 8 }
  // Window around (46, 20): x 38..54, y 12..28. A module covering it (and the hub's coverage, so it is not "open").
  const blocker: [number, number, number, number] = [36, 10, 20, 20]
  eq(cellHasRoom({ x: 46, y: 20 }, room, base([blocker])), false, "covered window")
  eq(cellHasRoom({ x: 46, y: 20 }, room, base([[36, 10, 20, 13]])), true, "rows 24..28 are clear past the margin row 23: 4 rows fit")
  eq(cellHasRoom({ x: 46, y: 20 }, room, base([[36, 10, 20, 14]])), false, "3 clear rows: neither rotation fits")
  eq(cellHasRoom({ x: 46, y: 20 }, room, []), true, "empty")
  const near = base([[0, 0, 20, 20], [80, 10, 30, 30], [10, 100, 10, 10], blocker])
  const input = { modules: near, cells: [{ i: 0, j: 0 }], failed: {}, origin: O, spacing: 36, constructionRadius: 55, max: 10 }
  eq(cellKey(nextCell(input)!), "1,0", "without the check: the blocked cell")
  eq(cellKey(nextCell({ ...input, room })!), "0,1", "with it: the next best cell")
})

test("m7-b219: a cell that brings a passive provider into logistic range comes first", () => {
  // seed 222: two roboports beside the robot cell; 19 of 21 providers lay outside every logistic area, so robots had
  // nothing to build from. The hub (10, 20) covers x -45..65 for construction but only -15..35 for logistics.
  const modules = base([[0, 0, 20, 20], [40, 80, 30, 30], [-40, 10, 10, 10]])
  const input = { modules, cells: [{ i: 0, j: 0 }], failed: {}, origin: O, spacing: 36, constructionRadius: 55, max: 10, logisticRadius: 25 }
  // Without supplies: 0,1 (10, 56) reaches the 900-tile module centred at (55, 95).
  eq(cellKey(nextCell(input)!), "0,1", "most uncovered area")
  // A provider at (-40, 15) is inside the hub's construction area (no module there is open) but out of its logistic
  // range; cell -1,0 (-26, 20) reaches it.
  const supplies = [{ x: -40, y: 15 }]
  eq(cellKey(nextCell({ ...input, supplies })!), "-1,0", "the supply point first")
  // With every module covered, an unreached provider still grows the network.
  const covered = { ...input, modules: base([[0, 0, 20, 20]]), supplies }
  eq(cellKey(nextCell(covered)!), "-1,0", "a provider alone is reason to grow")
  eq(nextCell({ ...covered, cells: [{ i: 0, j: 0 }, { i: -1, j: 0 }] }), undefined, "reached: done")
})

test("B222: a new roboport's window is anchored one link from its built neighbour", () => {
  // m7-b219 seed 222: ±8 around fixed grid points found no room three times in a row. Logistic radius 25: two
  // roboports link up to 50 apart; window 18 and margin 2 put the anchor 30 out, so the roboport lands 12..48 out.
  const a = stepAnchor({ x: 100, y: 200 }, 1, 0, 25, 18, 2)
  eq(`${a.x},${a.y}`, "130,200", "east")
  const b = stepAnchor({ x: 100, y: 200 }, 0, -1, 25, 18, 2)
  eq(`${b.x},${b.y}`, "100,170", "north")
  // Coverage follows the real positions: a hub that stands 30 tiles east of its grid point covers the module there.
  const modules = base([[60, 10, 10, 10]])
  const input = { modules, cells: [{ i: 0, j: 0 }], failed: {}, origin: O, spacing: 36, constructionRadius: 20, max: 10 }
  ok(nextCell(input) !== undefined, "at the grid point the module (65, 15) is open")
  eq(nextCell({ ...input, pointOf: () => ({ x: 60, y: 20 }) }), undefined, "at the real spot it is covered")
})

test("B226: the network bridges ground with no module until the whole base is covered", () => {
  // One module 300 tiles east of the hub, nothing between: each step must come nearer, and the chain ends covering it.
  const modules = base([[0, 0, 20, 20], [300, 15, 10, 10]])
  const cells = [{ i: 0, j: 0 }]
  const input = { modules, failed: {}, origin: O, spacing: 36, constructionRadius: 55, max: 200 }
  for (let k = 0; k < 20; k++) {
    const next = nextCell({ ...input, cells })
    if (next === undefined) break
    eq(next.j, 0, "straight east")
    cells.push(next)
  }
  // The module's centre is x 305: cell i covers x up to 10 + 36 i + 55, so i = 7 is the first that reaches it.
  eq(cells.length, 8, "the hub and seven cells")
  eq(nextCell({ ...input, cells }), undefined, "covered: the network stops")
  // A step that comes no nearer is never taken (a module behind a failed cell does not pull the network sideways).
  eq(nextCell({ ...input, cells: [{ i: 0, j: 0 }], failed: { "1,0": true } }), undefined, "no cell comes nearer")
})

test("P133: only the hub until the network has a robot", () => {
  eq(hubOnly(0, undefined), false, "the hub itself does not wait")
  eq(hubOnly(1, undefined), true, "never counted yet")
  eq(hubOnly(1, 0), true, "no robot")
  eq(hubOnly(1, 1), false, "one robot is enough")
  eq(hubOnly(12, 0), true, "a network that lost its robots stops growing too")
})

test("P134: a roboport aims at the farthest spot that still links", () => {
  const room = { w: 4, h: 4 }
  const a = farPoint({ x: 100, y: 200 }, 1, 0, 25, room, 2)
  eq(string.format("%g,%g", a.x, a.y), "146,200", "46 tiles on: its far edge is at 48, inside the window's edge and the link's 50")
  const b = farPoint({ x: 100, y: 200 }, 0, -1, 25, room, 2)
  eq(string.format("%g,%g", b.x, b.y), "100,154", "north")
})

/** Grows a network over scattered supply points and returns its size and the points nobody reaches. */
function grow(far: boolean, shift: (k: number) => { along: number; side: number }): { ports: number; missed: number; loose: number } {
  const supplies: { x: number; y: number }[] = []
  for (let k = 0; k < 60; k++) supplies.push({ x: (k * 97) % 400, y: (k * 61) % 400 })
  const modules = supplies.map((q) => ({ x: q.x - 5, y: q.y - 5, w: 10, h: 10 }))
  const placed: Record<string, { x: number; y: number }> = { "0,0": { x: 200, y: 200 } }
  const cells = [{ i: 0, j: 0 }]
  const at = (c: { i: number; j: number }, aim: boolean): { x: number; y: number } => {
    const have = placed[cellKey(c)]
    if (have !== undefined) return have
    for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const from = placed[cellKey({ i: c.i - di, j: c.j - dj })]
      if (from !== undefined) return aim ? farPoint(from, di, dj, 25, { w: 4, h: 4 }, 2) : stepAnchor(from, di, dj, 25, 18, 2)
    }
    return { x: 0, y: 0 }
  }
  let loose = 0
  for (let k = 0; k < 400; k++) {
    const next = nextCell({ modules, cells, failed: {}, origin: placed["0,0"], spacing: 36, constructionRadius: 55, logisticRadius: 25, supplies, max: 400, pointOf: (c) => at(c, far), windowOf: (c) => at(c, false) })
    if (next === undefined) break
    const mid = at(next, false)
    const aim = at(next, far)
    const s = shift(k)
    // Blocked ground moves it off its aim, inside its window (16 tiles each way for a 4-wide roboport).
    const q = { x: math.max(mid.x - 16, math.min(mid.x + 16, aim.x + s.along)), y: math.max(mid.y - 16, math.min(mid.y + 16, aim.y + s.side)) }
    placed[cellKey(next)] = q
    if (!cells.some((c) => math.max(math.abs(placed[cellKey(c)].x - q.x), math.abs(placed[cellKey(c)].y - q.y)) <= 50)) loose++
    cells.push(next)
  }
  let missed = 0
  for (const sp of supplies) if (!cells.some((c) => math.max(math.abs(placed[cellKey(c)].x - sp.x), math.abs(placed[cellKey(c)].y - sp.y)) <= 25)) missed++
  return { ports: cells.length, missed, loose }
}

// On blocked ground a supply point can stay unreached whichever way roboports aim (B595: the free grid cells beside it are
// taken); `far.missed` is held to one of the 60 here.
test("P134: farther roboports link and are fewer, on open and on blocked ground", () => {
  const none = (): { along: number; side: number } => ({ along: 0, side: 0 })
  const shifted = (k: number): { along: number; side: number } => ({ along: ((k * 7) % 33) - 16, side: ((k * 13) % 33) - 16 })
  for (const [name, shift] of [["open", none], ["blocked", shifted]] as [string, (k: number) => { along: number; side: number }][]) {
    const near = grow(false, (k) => shift(k))
    const far = grow(true, (k) => shift(k))
    eq(far.loose, 0, `${name}: every roboport links`)
    ok(far.missed <= (name === "open" ? 0 : 1), `${name}: supply points missed (${far.missed})`)
    ok(far.ports < near.ports, `${name}: fewer roboports (${far.ports} against ${near.ports})`)
  }
})

run("robot-grid")
