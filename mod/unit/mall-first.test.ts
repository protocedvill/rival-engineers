// T1: P135: the mall and the belt rows are first in line where a belt splits.
import { addEdge, addNode, LogicalGraph, newGraph } from "../src/planner/logical"
import type { LayoutState } from "../src/planner/layout"
import { tapSplitters, Use, uses } from "../src/strategy/mall-first"
import { eq, run, test } from "./harness"

function node(g: LogicalGraph, id: string, role: string, kind = "module"): void {
  addNode(g, { id, role, kind, lifecycle: "built", capacity: { inputs: [], outputs: [] }, planned: { inputs: [], outputs: [] } } as never)
}
function edge(g: LogicalGraph, from: string, to: string, kind = "belt"): void {
  addEdge(g, { id: `${from}-${to}`, role: `${from}=>${to}`, kind, item: "steel-plate", from, to, toPort: "in" } as never)
}
const ROWS = ["stock:fast-transport-belt"]
/** One smelter feeds the mall, a belt row, science, a pump row and the roboport row; a coal mine feeds the smelter and the boilers. */
function graph(): LogicalGraph {
  const g = newGraph()
  node(g, "coal", "coal")
  node(g, "iron", "iron-plate")
  node(g, "other", "iron-plate~2")
  node(g, "red", "automation-science-pack")
  node(g, "labs", "labs", "labs")
  node(g, "power", "power", "power")
  node(g, "gears", "iron-gear-wheel>stock:fast-transport-belt")
  node(g, "fast", "stock:fast-transport-belt")
  node(g, "mall", "mall", "sink")
  node(g, "pump", "stock:pump")
  node(g, "port", "stock:roboport")
  node(g, "chest", "stock:storage-chest")
  for (const to of ["mall", "gears", "pump", "port", "chest", "red"]) edge(g, "iron", to)
  for (const to of ["iron", "other", "power"]) edge(g, "coal", to)
  edge(g, "other", "red")
  edge(g, "gears", "fast")
  edge(g, "red", "labs")
  edge(g, "power", "red", "power")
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
const firsts = (l: LayoutState, g = graph()): string => tapSplitters(l, uses(g, ROWS)).map((t) => `${t.x},${t.y}:${t.first ?? "even"}`).join(" ")

test("P135: everything up the mall's and the belt rows' supply chain serves them; power and robot rows are kept", () => {
  const u = uses(graph(), ROWS)
  for (const id of ["mall", "fast", "gears", "iron", "coal"]) eq(u[id], Use.Mall, id)
  for (const id of ["power", "port", "chest"]) eq(u[id], Use.Kept, id)
  for (const id of ["red", "labs", "pump", "other"]) eq(u[id], Use.Other, id)
  eq(uses(graph(), []).gears, Use.Other, "a row that makes no belts")
})

test("P135: where a belt splits, the side that leads to the mall or a belt row goes first", () => {
  const l = layout()
  route(l, "trunk", "red")
  route(l, "a", "mall", "trunk", [1, 0])
  route(l, "b", "pump", "trunk", [3, 0])
  eq(firsts(l), "1,0:tap 3,0:even", "past the mall there is nothing to put first")
  const m = layout()
  route(m, "trunk", "gears")
  route(m, "a", "red", "trunk", [1, 0])
  route(m, "b", "mall", "trunk", [3, 0])
  eq(firsts(m), "1,0:trunk 3,0:even", "the belt row and the mall share evenly")
  const n = layout()
  route(n, "trunk", "red")
  route(n, "a", "pump", "trunk", [1, 0])
  route(n, "b", "mall", "a", [2, 1])
  eq(firsts(n), "1,0:tap 2,1:tap", "the mall hangs off another row's branch")
  const o = layout()
  route(o, "trunk", "other")
  route(o, "a", "iron", "trunk", [1, 0])
  eq(firsts(o), "1,0:tap", "the smelter behind the mall gets its ore and coal first")
})

test("P135: against power, the robots' rows or a module the graph does not know the split stays even", () => {
  const l = layout()
  route(l, "trunk", "mall")
  route(l, "a", "port", "trunk", [1, 0])
  route(l, "b", "power", "trunk", [2, 0])
  route(l, "c", "gone", "trunk", [3, 0])
  route(l, "d", "red", "trunk", [4, 0])
  eq(firsts(l), "1,0:even 2,0:even 3,0:even 4,0:trunk")
  eq(tapSplitters(l, {}).filter((t) => t.first !== undefined).length, 0, "no uses given: all even")
})

test("P135: a splitter another line merges on is the merge's", () => {
  const l = layout()
  route(l, "trunk", "red")
  route(l, "a", "mall", "trunk", [1, 0])
  route(l, "b", "mall", "trunk", [3, 0])
  l.routes["b" as never] = { ...(l.routes["b" as never] as object), mergeSplitter: { x: 3, y: 0, dir: 1, x2: 3, y2: 1 } } as never
  eq(tapSplitters(l, uses(graph(), ROWS)).map((t) => `${t.x}:${t.merge === true}`).join(" "), "1:false 3:true")
})

run("mall-first")
