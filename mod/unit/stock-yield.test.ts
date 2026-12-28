import { addEdge, addNode, LogicalGraph, newGraph } from "../src/planner/logical"
import type { LayoutState } from "../src/planner/layout"
import { tapSplitters, Use, uses } from "../src/strategy/stock-yield"
import { eq, run, test } from "./harness"

function node(g: LogicalGraph, id: string, role: string, kind = "module", generatedStock?: boolean): void {
  addNode(g, { id, role, kind, generatedStock, lifecycle: "built", capacity: { inputs: [], outputs: [] }, planned: { inputs: [], outputs: [] } } as never)
}
function edge(g: LogicalGraph, from: string, to: string, kind = "belt"): void {
  addEdge(g, { id: `${from}-${to}`, role: `${from}=>${to}`, kind, item: "steel-plate", from, to, toPort: "in" } as never)
}
/** `ll73` seed 4361783: one steel row feeds the engines of blue science and stock rows. */
function graph(): LogicalGraph {
  const g = newGraph()
  node(g, "steel", "steel")
  node(g, "eng", "engine-unit>chemical-science-pack")
  node(g, "blue", "chemical-science-pack")
  node(g, "labs", "labs", "labs")
  node(g, "power", "power", "power")
  node(g, "chests", "steel-chest>stock:radar")
  node(g, "storage", "stock:radar", "sink", true)
  node(g, "pump", "stock:pump", "sink", true)
  node(g, "port", "stock:roboport")
  for (const to of ["eng", "chests", "pump", "port"]) edge(g, "steel", to)
  edge(g, "eng", "blue")
  edge(g, "blue", "labs")
  edge(g, "chests", "storage")
  edge(g, "power", "pump", "power")
  return g
}
type Step = [number, number]
/** A route along y=0 (a trunk) or one that leaves another at `at`. */
function route(l: LayoutState, id: string, to: string, tapOf?: string, at?: Step): void {
  const steps = at === undefined ? [0, 1, 2, 3, 4, 5].map((x) => ({ kind: "belt", x, y: 0, dir: 1 })) : [{ kind: "splitter", x: at[0], y: at[1], dir: 1, x2: at[0], y2: at[1] + 1 }, ...[1, 2, 3].map((k) => ({ kind: "belt", x: at[0] + k, y: at[1] + 1, dir: 1 }))]
  l.routes[id as never] = { id, to: { module: to, port: "in" }, tapOf, steps } as never
  l.routeOrder.push(id as never)
}
const layout = (): LayoutState => ({ routes: {}, routeOrder: [] }) as unknown as LayoutState
const firsts = (l: LayoutState, g = graph()): string => tapSplitters(l, uses(g)).map((t) => `${t.x},${t.y}:${t.first ?? "even"}`).join(" ")

test("P97: a row serves science or power when anything it makes gets there; a power line is no supply", () => {
  const u = uses(graph())
  eq(u.steel, Use.Science)
  eq(u.eng, Use.Science)
  eq(u.chests, Use.Stock)
  eq(u.pump, Use.Stock)
  eq(u.port, Use.Priority)
})

test("P97 (ll73 seed 4361783): each split puts the science side first when the other side is stock only", () => {
  const l = layout()
  route(l, "trunk", "eng")
  route(l, "a", "chests", "trunk", [1, 0])
  route(l, "b", "pump", "trunk", [3, 0])
  eq(firsts(l), "1,0:trunk 3,0:trunk", "stock taps on the engines' belt")
  const m = layout()
  route(m, "trunk", "chests")
  route(m, "a", "pump", "trunk", [1, 0])
  route(m, "b", "eng", "trunk", [3, 0])
  eq(firsts(m), "1,0:trunk 3,0:tap", "the engines hang off a stock row's belt, past another stock tap")
})

test("P97: what hangs off a tap counts, and what the trunk served before the split does not", () => {
  const l = layout()
  route(l, "trunk", "chests")
  route(l, "a", "eng", "trunk", [1, 0])
  route(l, "b", "pump", "trunk", [3, 0])
  eq(firsts(l), "1,0:tap 3,0:even", "past the engines only stock is left")
  const m = layout()
  route(m, "trunk", "chests")
  route(m, "a", "pump", "trunk", [1, 0])
  route(m, "b", "eng", "a", [2, 1])
  eq(firsts(m), "1,0:tap 2,1:tap", "the engines tap the pump row's branch")
})

test("P97: robot rows keep an even share, and so does a split with a module the graph does not know", () => {
  const l = layout()
  route(l, "trunk", "eng")
  route(l, "a", "port", "trunk", [1, 0])
  route(l, "b", "gone", "trunk", [2, 0])
  route(l, "c", "pump", "trunk", [3, 0])
  eq(firsts(l), "1,0:even 2,0:even 3,0:trunk")
  eq(tapSplitters(l, {}).filter((t) => t.first !== undefined).length, 0, "no uses given: all even")
})

run("stock-yield")
