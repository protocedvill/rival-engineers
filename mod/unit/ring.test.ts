import { tkey } from "../src/planner/grid"
import { LayoutState, Route, RouteStep, commitRoute, newLayout } from "../src/planner/layout"
import { mergeGoals } from "../src/planner/merge"
import { backTo, beltRings, closesRing } from "../src/planner/ring"
import { ConnectionId, moduleId, RouteId } from "../src/shared/ids"
import { eq, run, test } from "./harness"

// T1: B638 (`islet1b` seed 5387208, 480 min). Half of an ore line split off below the smelter's mines, ran to another
// mine's line, and came back with it onto the first line above the split.

function laid(id: string, from: string, to: string, steps: RouteStep[], extra: Partial<Route> = {}): Route {
  const tiles: number[] = []
  for (const st of steps) tiles.push(st.kind === "splitter" ? tkey(st.x2!, st.y2!) : tkey(st.x, st.y))
  return {
    id: `route:${id}` as RouteId, conn: id as ConnectionId, item: "iron-ore", from: { module: moduleId(from), port: "out" }, to: { module: moduleId(to), port: "in" },
    steps, tiles, spans: [], startDir: 1, belt: "transport-belt", underground: "underground-belt", splitter: "splitter", length: steps.length, undergrounds: 0, cost: steps.length, ripped: 0, ...extra,
  } as unknown as Route
}

function east(y: number, len: number): RouteStep[] {
  const out: RouteStep[] = []
  for (let x = 0; x < len; x++) out.push({ kind: "belt", x, y, dir: 1 })
  return out
}

/** Line `a` (y = 0) and line `b` (y = 8), both 20 long; b's tap at x = 10 comes up and joins a at x = `onto`, from the south. */
function twoLines(onto: number): LayoutState {
  const layout = newLayout()
  commitRoute(layout, laid("a", "mineA", "smelter", east(0, 20)))
  commitRoute(layout, laid("b", "mineB", "mall", east(8, 20)))
  const steps: RouteStep[] = [{ kind: "splitter", x: 10, y: 8, x2: 10, y2: 7, dir: 1 }, { kind: "belt", x: 11, y: 7, dir: 0 }]
  for (let x = 11; x > onto; x--) steps.push({ kind: "belt", x, y: 6, dir: 3 })
  for (let y = 6; y > 0; y--) steps.push({ kind: "belt", x: onto, y, dir: 0 })
  commitRoute(layout, laid("b2", "mineB", "smelter", steps, { tapOf: "route:b" as RouteId, merge: { x: onto, y: 0, dir: 1, side: "right" } }))
  return layout
}

/** A tap of a at x = `at` that goes down and joins b at x = `into`. */
function tapInto(at: number, into: number): Route {
  const steps: RouteStep[] = [{ kind: "splitter", x: at, y: 0, x2: at, y2: -1, dir: 1 }]
  for (let y = -1; y < 8; y++) steps.push({ kind: "belt", x: into, y, dir: 2 })
  return laid("a2", "mineA", "mall", steps, { tapOf: "route:a" as RouteId, merge: { x: into, y: 8, dir: 1, side: "left" } })
}

test("B638: a tap whose goods come back above its splitter closes a ring", () => {
  eq(closesRing(twoLines(5), tapInto(15, 3)), true, "onto b above its tap, which joins a above the split")
  eq(closesRing(twoLines(5), tapInto(15, 14)), false, "onto b past its tap: the goods go on to the mall only")
  eq(closesRing(twoLines(5), tapInto(4, 3)), false, "split off a above where they come back")
  eq(closesRing(twoLines(5), laid("a3", "mineA", "x", [{ kind: "splitter", x: 15, y: 0, x2: 15, y2: -1, dir: 1 }], { tapOf: "route:a" as RouteId })), false, "a tap that joins nothing")
})

test("B638: a line laid again is judged as it will be, not as it was", () => {
  // Replay `m7d5-g110-two-joins`: the same connection routed a second time in one plan.
  const ring = twoLines(5)
  commitRoute(ring, tapInto(15, 3))
  eq(closesRing(ring, tapInto(15, 14)), false, "was a ring, is none")
  const fine = twoLines(5)
  commitRoute(fine, tapInto(15, 14))
  eq(closesRing(fine, tapInto(15, 3)), true, "was none, is one")
})

test("B638: rings already built are found", () => {
  const layout = twoLines(5)
  eq(beltRings(layout).length, 0, "none before")
  commitRoute(layout, tapInto(15, 14))
  eq(beltRings(layout).length, 0, "nor by a harmless join")
  const ring = twoLines(5)
  commitRoute(ring, tapInto(15, 3))
  // Each of the two taps gets its own goods back.
  eq(beltRings(ring).join(","), "route:b2,route:a2")
})

test("B638: where goods come back to, by the spot they are put on", () => {
  const layout = twoLines(5)
  const back = backTo(layout, ["route:a"])
  const b = layout.routes["route:b" as RouteId]
  const early = back(b, 3)
  eq(early !== undefined && early !== "all" ? early["route:a"] : -1, 5, "above b's tap: onto a at x = 5, so a split above it stays open")
  eq(back(b, 14) === undefined, true, "past the tap: nowhere on a")
  eq(backTo(twoLines(0), ["route:a"])(b, 3) === "all", true, "back at a's first belt: every split would close a ring")
})

test("B638: a line that can only split off below where the goods come back is offered no spot above", () => {
  const TO = { module: "mall", port: "in" }
  const xs = (layout: LayoutState, taps?: string[]): number[] => mergeGoals(layout, TO, undefined, undefined, undefined, undefined, taps).filter((g) => g.y === 8).map((g) => g.x)
  eq(xs(twoLines(0)).some((x) => x < 10), true, "without the tapped routes: all of b")
  const kept = xs(twoLines(0), ["route:a"])
  eq(kept.length > 0 && !kept.some((x) => x <= 10), true, "with them: only past b's tap")
  const open = mergeGoals(twoLines(5), TO, undefined, undefined, undefined, undefined, ["route:a"]).filter((g) => g.y === 8 && g.x < 10)
  eq(open.length > 0 && open.every((g) => g.back?.["route:a"] === 5), true, "a split above x = 5 stays open, and the spot says so")
})

run("ring")
