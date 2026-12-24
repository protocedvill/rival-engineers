import { ARM_COUNT, ARM_FIRST, ARM_SPACING, ARM_STRIP_HALF, armReach, armStrip, armStrips, armTarget, chunkKnown, chunksAround, freshChunks, homeRect, nextArm, rectUnion } from "../src/strategy/arms"
import { tkey } from "../src/planner/grid"
import { eq, ok, run, test } from "./harness"

/** Compares plain {x, y, w?, h?} records field by field (eq compares tables by identity). */
function same(actual: { x: number; y: number; w?: number; h?: number }, expected: { x: number; y: number; w?: number; h?: number }, what = "value"): void {
  eq(`${actual.x},${actual.y},${actual.w ?? "-"},${actual.h ?? "-"}`, `${expected.x},${expected.y},${expected.w ?? "-"},${expected.h ?? "-"}`, what)
}

const HUB = { x: -16.5, y: 452.5 }

test("D62: arm targets go N, E, S, W from the hub, the first at ARM_FIRST and then ARM_SPACING apart", () => {
  same(armTarget(HUB, 0, 0), { x: -17, y: 452 - ARM_FIRST })
  same(armTarget(HUB, 1, 0), { x: -17 + ARM_FIRST, y: 452 })
  same(armTarget(HUB, 2, 1), { x: -17, y: 452 + ARM_FIRST + ARM_SPACING })
  same(armTarget(HUB, 3, 2), { x: -17 - ARM_FIRST - 2 * ARM_SPACING, y: 452 })
})

test("D62: an arm's strip runs from the home edge to just past its target, ARM_STRIP_HALF either side", () => {
  const home = 384
  for (let arm = 0; arm < 4; arm++) {
    const t = armTarget(HUB, arm, 1)
    const s = armStrip(HUB, arm, home, t)
    const inside = (x: number, y: number): boolean => x >= s.x && y >= s.y && x < s.x + s.w && y < s.y + s.h
    ok(inside(t.x, t.y), `arm ${arm}: target inside`)
    // The target's neighbourhood (where the radar may be nudged) and the home edge along the arm are covered.
    const dx = t.x === -17 ? 0 : t.x > -17 ? 1 : -1
    const dy = t.y === 452 ? 0 : t.y > 452 ? 1 : -1
    ok(inside(t.x + dx * ARM_STRIP_HALF, t.y + dy * ARM_STRIP_HALF), `arm ${arm}: past the target`)
    ok(inside(-17 + dx * (home - ARM_STRIP_HALF), 452 + dy * (home - ARM_STRIP_HALF)), `arm ${arm}: from the home edge`)
    ok(!inside(-17 + dx * (home - ARM_STRIP_HALF - 1), 452 + dy * (home - ARM_STRIP_HALF - 1)), `arm ${arm}: not into the home zone`)
    ok(inside(t.x + (dy !== 0 ? ARM_STRIP_HALF : 0), t.y + (dx !== 0 ? ARM_STRIP_HALF : 0)), `arm ${arm}: full width`)
  }
})

test("D62: chunks are known in the home zone and explored strips; elsewhere only when charted", () => {
  const known = { home: homeRect({ x: 0, y: 0 }, 384), explored: [{ x: -32, y: -700, w: 65, h: 400 }] }
  const charted: Record<string, boolean> = { "20,20": true }
  const isCharted = (cx: number, cy: number): boolean => charted[`${cx},${cy}`] === true
  ok(chunkKnown(0, 0, known, isCharted), "hub chunk")
  ok(chunkKnown(11, -12, known, isCharted), "home corner chunk")
  ok(!chunkKnown(12, 0, known, isCharted), "just past the home zone")
  ok(chunkKnown(0, -20, known, isCharted), "in the explored strip")
  ok(!chunkKnown(5, -20, known, isCharted), "beside the strip")
  ok(chunkKnown(20, 20, known, isCharted), "charted")
  // P43 (a): chunks the faction's radars scanned (they chart nothing for a player-less force).
  const scanned = { ...known, scanned: { [tkey(30, 30)]: true } }
  ok(chunkKnown(30, 30, scanned, isCharted), "radar-scanned")
  ok(!chunkKnown(31, 30, scanned, isCharted), "next to a radar-scanned chunk")
})

test("D62: a radar's nearby square", () => {
  eq(chunksAround({ x: 40, y: -1 }, 1).length, 9)
  same(chunksAround({ x: 40, y: -1 }, 3)[0], { x: -2, y: -4 })
  same(rectUnion({ x: 0, y: 0, w: 10, h: 10 }, { x: -5, y: 20, w: 2, h: 2 }), { x: -5, y: 0, w: 15, h: 22 })
})

test("M7c.8: arms cut off by water are skipped in the round robin", () => {
  eq(nextArm(1, undefined), 1, "nothing cut")
  eq(nextArm(1, [false, true, true, false]), 3, "E and S cut: W")
  eq(nextArm(3, [false, true, true, false]), 3, "W itself")
  eq(nextArm(0, [true, true, true, false]), 3, "wraps past the cut arms")
  eq(nextArm(2, [true, true, true, true]), 4, "D89: the axes cut, a diagonal is next")
  eq(nextArm(2, [true, true, true, true, true, true, true, true]), undefined, "every arm cut")
  eq(nextArm(7, undefined), 7, "the last diagonal")
})

test("D89 (P66, seed 555555): diagonal arms just past the home square's corner, explored as squares along the diagonal", () => {
  eq(ARM_COUNT, 8)
  const nw = armTarget(HUB, 7, 0)
  same(nw, { x: -17 - ARM_FIRST, y: 452 - ARM_FIRST }, "NW first outpost")
  same(armTarget(HUB, 5, 1), { x: -17 + ARM_FIRST + ARM_SPACING, y: 452 + ARM_FIRST + ARM_SPACING }, "SE second outpost")
  // Seed 555555: crude at -480,-5 from a hub at -41,455 (offset -439,-460) is in the NW radar's nearby square (+-112).
  ok(math.abs(-439 + ARM_FIRST) <= 112 && math.abs(-460 + ARM_FIRST) <= 112, "the missed crude field is in range")
  const home = 384
  const rs = armStrips(HUB, 7, home, nw)
  ok(rs.length > 1, "several squares")
  const inAny = (x: number, y: number): boolean => rs.some((r) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h)
  ok(inAny(nw.x, nw.y), "covers the target")
  ok(inAny(-17 - 370, 452 - 370), "covers the diagonal from the home corner")
  ok(!inAny(-17 - 500, 452), "not the whole quadrant (the W axis)")
  ok(!inAny(-17, 452 - 500), "not the whole quadrant (the N axis)")
  same(armStrips(HUB, 0, home, armTarget(HUB, 0, 0))[0], armStrip(HUB, 0, home, armTarget(HUB, 0, 0)), "an axis keeps its one strip")
})

test("P73: a diagonal target inside the home zone still gets a strip (abarm crash: rectsBounds of no strips)", () => {
  const home = 384
  const inside = { x: -17 - 300, y: 452 - 300 }
  const rs = armStrips(HUB, 7, home, inside)
  eq(rs.length, 1, "one square")
  same(rs[0], { x: -17 - 300 - ARM_STRIP_HALF, y: 452 - 300 - ARM_STRIP_HALF, w: 2 * ARM_STRIP_HALF + 1, h: 2 * ARM_STRIP_HALF + 1 })
})

test("P73: armReach measures a diagonal by its larger offset and an axis by both", () => {
  eq(armReach(HUB, 7, { x: -17 - 300, y: 452 - 290 }), 300)
  eq(armReach(HUB, 0, { x: -17 + 10, y: 452 - 400 }), 410)
})

test("B521: only ground an outpost opened up counts as a find", () => {
  // Home: chunks -2..1 (64 tiles round 0,0). A square of 5x5 chunks round chunk (3,0); chunk (3,0) was scanned before.
  const home = homeRect({ x: 0, y: 0 }, 64)
  const square = chunksAround({ x: 3 * 32 + 5, y: 5 }, 2)
  const xs = (scanned?: Record<number, boolean>) => freshChunks(square, home, scanned).filter((c) => c.y === 0).map((c) => c.x).join(",")
  eq(xs(), "2,3,4,5", "home's own chunk does not count")
  const all: Record<number, boolean> = {}
  for (const c of square) all[tkey(c.x, c.y)] = true
  eq(xs(all), "", "all scanned before: nothing new")
  for (const c of square) if (c.x === 5) delete all[tkey(c.x, c.y)]
  eq(xs(all), "5", "only the last column is new")
})

run("arms")
