import { addEdge, addNode, LogicalGraph, newGraph } from "../src/planner/logical"
import { applyConsumerDraw } from "../src/strategy/fluid-draw"
import { eq, run, test } from "./harness"

// T1 (B352): a pumpjack field's output from its consumers' counted intake (a pumpjack reads working behind full pipes).

const FLUIDS: Record<string, boolean> = { "crude-oil": true, water: true }
const isFluid = (item: string): boolean => FLUIDS[item] === true

function node(g: LogicalGraph, id: string, out: string, cap: number, measured: object, lifecycle = "built"): void {
  addNode(g, {
    id,
    role: id,
    kind: "production",
    item: out,
    capacity: { inputs: [], outputs: [{ item: out, perSecond: cap }] },
    planned: { inputs: [], outputs: [{ item: out, perSecond: cap }] },
    powerW: 0,
    physical: [],
    lifecycle,
    measured,
  } as never)
}

function pipe(g: LogicalGraph, id: string, from: string, to: string, planned: number): void {
  addEdge(g, { id, role: id, kind: "belt", item: "crude-oil", from, to, toPort: "in", plannedRate: planned, physical: [] } as never)
}

function field(): LogicalGraph {
  const g = newGraph()
  node(g, "field", "crude-oil", 42, { tick: 0, window: 600, inputs: [], outputs: [{ item: "crude-oil", perSecond: 42 }], estimated: true, states: { working: 1, starved: 0, blocked: 0, unpowered: 0, unfuelled: 0, idle: 0 } })
  node(g, "a", "plastic-bar", 1, { tick: 0, window: 600, inputs: [{ item: "crude-oil", perSecond: 6 }], outputs: [] })
  node(g, "b", "plastic-bar", 1, { tick: 0, window: 600, inputs: [{ item: "crude-oil", perSecond: 12 }], outputs: [] })
  pipe(g, "fa", "field", "a", 12)
  pipe(g, "fb", "field", "b", 14)
  return g
}

test("B352: a pumpjack field's output is what its consumers take; the rest of its working time is blocked", () => {
  const g = field()
  eq(applyConsumerDraw(g, isFluid).join(","), "field", "changed")
  const m = g.nodes.field.measured!
  eq(m.outputs[0].perSecond, 18, "6 + 12 taken")
  eq(string.format("%.3f", m.states!.working), string.format("%.3f", 18 / 42), "working share scaled")
  eq(string.format("%.3f", m.states!.blocked), string.format("%.3f", 24 / 42), "the rest blocked")
  eq(applyConsumerDraw(g, isFluid).join(","), "field", "again")
  eq(m.outputs[0].perSecond, 18, "idempotent")
})

test("B352: a consumer fed by two fields counts for each its planned share; an unmeasured consumer leaves the estimate", () => {
  const g = field()
  node(g, "field2", "crude-oil", 20, { tick: 0, window: 600, inputs: [], outputs: [{ item: "crude-oil", perSecond: 20 }], estimated: true, states: { working: 1, starved: 0, blocked: 0, unpowered: 0, unfuelled: 0, idle: 0 } })
  pipe(g, "f2b", "field2", "b", 14)
  applyConsumerDraw(g, isFluid)
  eq(g.nodes.field.measured!.outputs[0].perSecond, 12, "6 + half of b's 12")
  eq(g.nodes.field2.measured!.outputs[0].perSecond, 6, "half of b's 12")
  const h = field()
  h.nodes.b.measured = undefined
  eq(applyConsumerDraw(h, isFluid).length, 0, "b not measured yet: unchanged")
  eq(h.nodes.field.measured!.outputs[0].perSecond, 42, "estimate kept")
})

test("B352: consumers not built yet take nothing; a non-fluid drill is left alone", () => {
  const g = field()
  g.nodes.b.lifecycle = "building"
  applyConsumerDraw(g, isFluid)
  eq(g.nodes.field.measured!.outputs[0].perSecond, 6, "only a")
  const h = newGraph()
  node(h, "mine", "iron-ore", 10, { tick: 0, window: 600, inputs: [], outputs: [{ item: "iron-ore", perSecond: 10 }], estimated: true, states: { working: 1, starved: 0, blocked: 0, unpowered: 0, unfuelled: 0, idle: 0 } })
  eq(applyConsumerDraw(h, isFluid).length, 0, "ore mine untouched")
})

run("fluid-draw")
