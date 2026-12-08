import { addEdge, addNode, edgeDraw, newGraph } from "../src/planner/logical"
import { moduleId } from "../src/shared/ids"
import { eq, run, test } from "./harness"

// T1, B376 (b375s33 seed 3333, 12.4 h): M7c counts a consumer at its measured draw when that is above its plan, but
// never above what its machines take at full speed. A plastic row whose coal port uses at most 0.45/s read 12/s, and
// the rewire planned a 12/s coal feed for it.

function graph(measured: number | undefined, fullIn: number | undefined) {
  const g = newGraph()
  for (const [id, inputs] of [
    ["mine", []],
    ["row", fullIn === undefined ? [] : [{ item: "coal", perSecond: fullIn }]],
  ] as [string, { item: string; perSecond: number }[]][]) {
    addNode(g, {
      id: moduleId(id),
      role: id,
      kind: "module",
      item: id === "mine" ? "coal" : "plastic-bar",
      capacity: { inputs, outputs: [] },
      planned: { inputs: [], outputs: [] },
      powerW: 0,
      lifecycle: "built",
      status: "ok",
      createdTick: 0,
    })
  }
  addEdge(g, {
    id: "e",
    role: "e",
    kind: "belt",
    item: "coal",
    from: moduleId("mine"),
    fromPort: "out",
    to: moduleId("row"),
    toPort: "in-coal",
    plannedRate: 0.07,
    headroomRate: 0.07,
    measuredRate: measured,
    physical: [],
  })
  return g
}

test("B376: a measured draw is capped at the consumer's full-speed input", () => {
  const g = graph(12, 0.45)
  eq(edgeDraw(g.edges["e"], g), 0.45)
})

test("B376: a measured draw within capacity still counts (M7c)", () => {
  const g = graph(0.3, 0.45)
  eq(edgeDraw(g.edges["e"], g), 0.3)
})

test("B376: no capacity listed for the item leaves the reading alone", () => {
  const g = graph(12, undefined)
  eq(edgeDraw(g.edges["e"], g), 12)
})

test("B376: the plan wins over a lower reading", () => {
  const g = graph(0, 0.45)
  eq(edgeDraw(g.edges["e"], g), 0.07)
})

run("edge-draw")
