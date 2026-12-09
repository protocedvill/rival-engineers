import { EntitySpec, swapMatches, tierSwaps } from "../src/planner/build-list"
import { eq, run, test } from "./harness"

// T1: a reworked route's tier upgrade is an in-place swap (fast-replace), not a pick-up and a later build.

const TYPES: Record<string, string> = {
  "transport-belt": "transport-belt",
  "fast-transport-belt": "transport-belt",
  "underground-belt": "underground-belt",
  "fast-underground-belt": "underground-belt",
  splitter: "splitter",
  "fast-splitter": "splitter",
}
const typeOf = (name: string): string | undefined => TYPES[name]

function spec(name: string, x: number, y: number, dir = 4, extra: Partial<EntitySpec> = {}): EntitySpec {
  return { name, x, y, dir, owner: "r", carries: "iron-plate", ...extra }
}

test("a belt replaced by a faster one on the same tile is a swap", () => {
  const r = tierSwaps([spec("transport-belt", 1.5, 1.5), spec("transport-belt", 2.5, 1.5)], [spec("fast-transport-belt", 1.5, 1.5), spec("fast-transport-belt", 2.5, 1.5)], typeOf)
  eq(r.swaps.length, 2, "both belts swap")
  eq(r.remove.length + r.add.length, 0, "nothing picked up or built")
  eq(r.swaps[0].to.name, "fast-transport-belt", "to the faster belt")
})

test("undergrounds swap only with the same end; splitters with splitters", () => {
  const r = tierSwaps(
    [spec("underground-belt", 1.5, 1.5, 4, { ioType: "input" }), spec("underground-belt", 5.5, 1.5, 4, { ioType: "output" }), spec("splitter", 8, 1.5)],
    [spec("fast-underground-belt", 1.5, 1.5, 4, { ioType: "output" }), spec("fast-underground-belt", 5.5, 1.5, 4, { ioType: "output" }), spec("fast-splitter", 8, 1.5)],
    typeOf,
  )
  eq(r.swaps.length, 2, "the matching output end and the splitter swap")
  eq(r.remove.length, 1, "the input end whose new piece is an output end is picked up")
  eq(r.add.length, 1, "and its new piece is built")
})

test("a different direction, item or kind of entity is not a swap", () => {
  const r = tierSwaps(
    [spec("transport-belt", 1.5, 1.5, 4), spec("transport-belt", 2.5, 1.5, 4, { carries: "coal" }), spec("transport-belt", 3.5, 1.5)],
    [spec("fast-transport-belt", 1.5, 1.5, 8), spec("fast-transport-belt", 2.5, 1.5, 4), spec("fast-underground-belt", 3.5, 1.5, 4, { ioType: "input" })],
    typeOf,
  )
  eq(r.swaps.length, 0, "no swaps")
  eq(r.remove.length, 3, "all picked up")
  eq(r.add.length, 3, "all built")
})

test("one new piece pairs with one old piece; a same-name piece is not a swap", () => {
  const r = tierSwaps([spec("transport-belt", 1.5, 1.5), spec("transport-belt", 1.5, 1.5)], [spec("fast-transport-belt", 1.5, 1.5)], typeOf)
  eq(r.swaps.length, 1, "one swap")
  eq(r.remove.length, 1, "the duplicate old piece is picked up")
  const same = tierSwaps([spec("transport-belt", 1.5, 1.5)], [spec("transport-belt", 1.5, 1.5)], typeOf)
  eq(same.swaps.length, 0, "same name: no swap")
})

test("only a standing piece that faces and ends as planned is swapped (B52 misdirected pieces are rebuilt)", () => {
  eq(swapMatches({ direction: 4, type: "transport-belt" }, spec("transport-belt", 1.5, 1.5, 4)), true, "same direction")
  eq(swapMatches({ direction: 8, type: "transport-belt" }, spec("transport-belt", 1.5, 1.5, 4)), false, "another direction")
  eq(swapMatches({ direction: 4, type: "underground-belt", belt_to_ground_type: "input" }, spec("underground-belt", 1.5, 1.5, 4, { ioType: "input" })), true, "same end")
  eq(swapMatches({ direction: 4, type: "underground-belt", belt_to_ground_type: "output" }, spec("underground-belt", 1.5, 1.5, 4, { ioType: "input" })), false, "the other end")
})

run("tier-swap")
