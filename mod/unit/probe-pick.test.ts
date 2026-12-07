import { addEdge, addNode, LogicalGraph, newGraph } from "../src/planner/logical"
import { expireReadings, pickProbe, probeMaxAgeFor, stalestEdge } from "../src/strategy/probe-pick"
import { eq, ok, run, test } from "./harness"

// T1 (B351): the flow probes' choice of edge and the age past which a reading is dropped. b350r seed 3333: the reconciler's
// requests always went first with one probe at a time, and 119 of 203 readings were over an hour old (one 7.3 h).

function graph(n: number): LogicalGraph {
  const g = newGraph()
  for (const id of ["a", "b"])
    addNode(g, {
      id,
      role: id,
      kind: "production",
      item: "x",
      capacity: { inputs: [], outputs: [] },
      planned: { inputs: [], outputs: [] },
      powerW: 0,
      physical: [],
      lifecycle: "built",
    } as never)
  for (let i = 1; i <= n; i++) addEdge(g, { id: `e${i}`, role: `e${i}`, kind: "belt", item: "x", from: "a", to: "b", toPort: "in", plannedRate: 1, physical: [] } as never)
  return g
}

test("B351: the stalest edge goes first (never measured before old), busy edges are skipped", () => {
  const g = graph(3)
  g.edges.e1.measuredTick = 500
  g.edges.e2.measuredTick = 100
  eq(stalestEdge(g, {})?.id, "e3", "never measured")
  g.edges.e3.measuredTick = 900
  eq(stalestEdge(g, {})?.id, "e2", "oldest reading")
  eq(stalestEdge(g, { e2: true })?.id, "e1", "e2 is being probed")
})

test("B351: requested edges and the stalest edge take turns, so a busy queue cannot freeze the other readings", () => {
  const g = graph(4)
  for (let i = 1; i <= 4; i++) g.edges[`e${i}`].measuredTick = i * 100
  const queue = ["e4", "e3", "e4"]
  let turn = true
  const got: string[] = []
  const busy: Record<string, boolean> = {}
  for (let i = 0; i < 4; i++) {
    const p = pickProbe(g, queue, busy, turn)
    ok(p !== undefined, "an edge each time")
    turn = !p!.fromQueue
    busy[p!.edge.id] = true
    got.push(p!.edge.id)
  }
  eq(got.join(","), "e4,e1,e3,e2", "queue, stalest, queue, stalest")
  eq(queue.length, 1, "the duplicate e4 is still queued")
  eq(pickProbe(g, queue, busy, true), undefined, "every edge busy: the queued e4 is dropped, nothing to probe")
  eq(queue.length, 0, "consumed")
})

test("B351: freshness covers a full round with the turns shared over the slots", () => {
  eq(probeMaxAgeFor(3600, 600, 30, 2, 4), 3600, "few belts: the node window")
  eq(probeMaxAgeFor(3600, 600, 30, 200, 4), 2 * 50 * 630, "200 belts on 4 slots")
  eq(probeMaxAgeFor(3600, 600, 30, 38, 1), 2 * 38 * 630, "one slot")
})

test("B351: readings older than the limit are dropped, the tick kept", () => {
  const g = graph(2)
  g.edges.e1.measuredRate = 20
  g.edges.e1.measuredTick = 0
  g.edges.e1.measuredFull = { from: 1, to: 0 }
  g.edges.e2.measuredRate = 5
  g.edges.e2.measuredTick = 9000
  eq(expireReadings(g, 10000, 3000), 1, "one dropped")
  eq(g.edges.e1.measuredRate, undefined, "old rate gone")
  eq(g.edges.e1.measuredFull, undefined, "old fullness gone")
  eq(g.edges.e1.measuredTick, 0, "tick kept")
  eq(g.edges.e2.measuredRate, 5, "fresh one kept")
})

run("probe-pick")
