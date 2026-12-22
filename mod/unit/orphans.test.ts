import { checkLayout, checkLayoutIndexes, commitRoute, newLayout, Route, RouteStep } from "../src/planner/layout"
import { routeEntities } from "../src/planner/build-list"
import { tkey } from "../src/planner/grid"
import { addEdge, addNode, LogicalGraph, LogicalNode, newGraph } from "../src/planner/logical"
import { dropOrphans, goalEdgeRoutes, rerootOutputs } from "../src/planner/orphans"
import { ConnectionId, moduleId, RouteId } from "../src/shared/ids"
import { eq, run, test } from "./harness"

// T1: B202 (`m7-b199` seed 44444, min 283-316). planner/orphans.ts `dropOrphans`.

function node(g: LogicalGraph, id: string): void {
  addNode(g, { id: moduleId(id), role: id, kind: "production", item: "x", lifecycle: "built", status: "unknown", createdTick: 0 } as unknown as LogicalNode)
}

function belt(g: LogicalGraph, id: string, from: string, to: string, route: string): void {
  addEdge(g, { id, role: id, kind: "belt", item: "iron-ore", from: moduleId(from), to: moduleId(to), plannedRate: 1, physical: [route as RouteId] })
}

test("B202: a dropped alias takes all its edges, their surviving routes and what taps them", () => {
  const g = newGraph()
  for (const id of ["n16", "n26", "labs", "n27", "n40", "n50"]) node(g, id)
  // The alias n26 lost its labs edge (over a tap on the retired mine's belt): the relocation removed it already.
  // Its other edge into the smelter n27 is healthy, and n40's route taps that one; n50's edge is unrelated.
  belt(g, "n26>n27.in-ore", "n26", "n27", "route:a")
  belt(g, "n16>n40.in-ore", "n16", "n40", "route:b")
  belt(g, "n16>n50.in-ore", "n16", "n50", "route:c")
  const layout = newLayout()
  const route = (id: string, conn: string, tapOf?: string): void => {
    layout.routes[id as RouteId] = { id, conn: conn as ConnectionId, tapOf: tapOf as RouteId | undefined } as unknown as Route
    layout.routeOrder.push(id as RouteId)
  }
  route("route:t", "n26>labs.in-ore")
  route("route:a", "n26>n27.in-ore")
  route("route:b", "n16>n40.in-ore", "route:a")
  route("route:c", "n16>n50.in-ore")
  const out = dropOrphans(g, layout, ["n26"], ["n26>labs.in-ore"], { "route:t": true })
  eq(out.routes.join(","), "route:a,route:b", "the alias's surviving route and its tap go; the abandoned one is not taken twice")
  eq(g.edgeOrder.join(","), "n16>n50.in-ore", "only the unrelated edge stays")
  const consumers = [...out.consumers]
  consumers.sort()
  eq(consumers.join(","), "n27,n40", "the consumers that lost an edge")
})

function laid(id: string, from: string, to: string, steps: RouteStep[], extra: Partial<Route> = {}): Route {
  const tiles: number[] = []
  for (const st of steps) tiles.push(st.kind === "splitter" ? tkey(st.x2!, st.y2!) : tkey(st.x, st.y))
  return {
    id: id as RouteId, conn: id as ConnectionId, item: "iron-ore", from: { module: moduleId(from), port: "out" }, to: { module: moduleId(to), port: "in" },
    steps, tiles, spans: [], belt: "transport-belt", underground: "underground-belt", splitter: "splitter", length: steps.length, undergrounds: 0, cost: steps.length, ripped: 0, ...extra,
  } as unknown as Route
}

test("B289: a replacement merging into a relocated mine's belt keeps the belt's tail past its join", () => {
  const layout = newLayout()
  // The old mine's trunk runs east along y = 0 to the consumer; a tap splits off at x = 2 (before the join) and one at x = 7.
  const trunk: RouteStep[] = []
  for (let x = 0; x < 10; x++) trunk.push({ kind: "belt", x, y: 0, dir: 1 })
  commitRoute(layout, laid("route:old", "old", "c", trunk))
  commitRoute(layout, laid("route:t2", "old", "d", [{ kind: "splitter", x: 2, y: 0, x2: 2, y2: -1, dir: 1 }, { kind: "belt", x: 3, y: -1, dir: 1 }], { tapOf: "route:old" as RouteId }))
  commitRoute(layout, laid("route:t7", "old", "e", [{ kind: "splitter", x: 7, y: 0, x2: 7, y2: -1, dir: 1 }, { kind: "belt", x: 8, y: -1, dir: 1 }], { tapOf: "route:old" as RouteId }))
  // The replacement runs along y = 1 and joins the trunk through a merge splitter at x = 5.
  const ms = { x: 5, y: 0, dir: 1, x2: 5, y2: 1 }
  const merge: RouteStep[] = []
  for (let x = 0; x < 5; x++) merge.push({ kind: "belt", x, y: 1, dir: 1 })
  merge.push({ kind: "splitter", ...ms })
  commitRoute(layout, laid("route:new", "new", "c", merge, { mergeSplitter: ms }))
  const before = routeEntities(layout).length
  const renamed = rerootOutputs(layout, "old")
  eq(renamed["route:old"] ?? "-", "route:new", "the merge takes over the trunk")
  const r = layout.routes["route:new" as RouteId]
  eq(r.to.module, "c", "it ends at the old consumer port")
  eq(r.mergeSplitter === undefined, true, "it joins nothing any more")
  eq(r.steps.length, 6 + 4, "its own steps, then the trunk's tail past the splitter")
  eq(layout.routeOcc[tkey(5, 0)] ?? "-", "route:new", "the splitter's trunk tile is its own now")
  eq(layout.routeOcc[tkey(9, 0)] ?? "-", "route:new", "so is the tail")
  eq(layout.routeOcc[tkey(1, 0)] ?? "-", "-", "the trunk's first part goes")
  eq(layout.routes["route:t2" as RouteId] === undefined, true, "the tap on the first part goes with it")
  eq(layout.routes["route:t7" as RouteId]?.tapOf ?? "-", "route:new", "the tap on the tail stays, on the merge route")
  // Pieces lost: trunk belts 0, 1, 3 and 4 and the t2 tap (splitter + belt); belts 2 and 5 stood under splitters.
  eq(before - routeEntities(layout).length, 4 + 2, "only the first part's pieces leave the world")
  eq(checkLayoutIndexes(layout).problems.join("; "), "", "the layout's indexes agree")
})

/** B427: a retired mine's belt (y = 0, x = 0-9 into consumer c) handed to a merge along y = 1 whose splitter is at x = `at`. */
function handedOver(at: number): string {
  const layout = newLayout()
  const box = (id: string, x: number, y: number, port: unknown): void => {
    layout.modules.push({ id: moduleId(id), origin: { x, y }, rect: { x, y, w: 1, h: 1 }, def: { footprint: { w: 1, h: 1 }, entities: [], ports: [port], rates: { inputs: [], outputs: [] } } } as never)
  }
  box("new", -1, 1, { id: "out", kind: "belt-out", pos: { x: 0.5, y: 0.5 }, dir: 4, item: "iron-ore" })
  box("c", 10, 0, { id: "in", kind: "belt-in", pos: { x: 0.5, y: 0.5 }, dir: 4, item: "iron-ore" })
  const trunk: RouteStep[] = []
  for (let x = 0; x < 10; x++) trunk.push({ kind: "belt", x, y: 0, dir: 1 })
  commitRoute(layout, laid("route:old", "old", "c", trunk))
  const ms = { x: at, y: 0, dir: 1, x2: at, y2: 1 }
  const merge: RouteStep[] = []
  for (let x = 0; x < at; x++) merge.push({ kind: "belt", x, y: 1, dir: 1 })
  merge.push({ kind: "splitter", ...ms })
  commitRoute(layout, laid("route:new", "new", "c", merge, { mergeSplitter: ms }))
  eq(rerootOutputs(layout, "old")["route:old"] ?? "-", "route:new", "the merge takes over the belt")
  const problems = (): string => checkLayout(layout, { block: () => 0 } as never, () => 5).problems.join("; ")
  const sound = problems()
  // Control: with a belt of the kept part a tile off, the check still says so.
  const steps = layout.routes["route:new" as RouteId].steps
  const last = steps[steps.length - 1]
  if (last.kind === "belt") {
    steps[steps.length - 1] = { ...last, y: last.y + 1 }
    eq(problems() !== "", true, "a real break is still found")
  }
  if (last.kind === "belt") steps[steps.length - 1] = last
  // Control: a splitter tile that belongs to another route is not this route's way on.
  layout.routeOcc[tkey(at, 0)] = "route:other" as RouteId
  eq(problems() !== "", true, "a splitter tile of another route is still a break")
  return sound
}

test("B427: a merge that took over a retired mine's belt passes the layout check", () => {
  eq(handedOver(5), "", "in on the splitter's branch side, out on its trunk side")
  eq(handedOver(9), "", "the splitter is the last piece before the port")
})

test("B289: a replacement merging into a tap of the relocated mine's belt keeps the tap's tail", () => {
  const layout = newLayout()
  const trunk: RouteStep[] = []
  for (let x = 0; x < 10; x++) trunk.push({ kind: "belt", x, y: 0, dir: 1 })
  commitRoute(layout, laid("route:old", "old", "c", trunk))
  // A tap splits off at x = 2 (north side) and runs north along x = 3 to consumer d; the replacement side-loads into it
  // at (3,-4) from the east.
  const tap: RouteStep[] = [{ kind: "splitter", x: 2, y: 0, x2: 2, y2: -1, dir: 1 }]
  for (let y = -1; y >= -8; y--) tap.push({ kind: "belt", x: 3, y, dir: 0 })
  commitRoute(layout, laid("route:tap", "old", "d", tap, { tapOf: "route:old" as RouteId }))
  const merge: RouteStep[] = []
  for (let x = 8; x >= 4; x--) merge.push({ kind: "belt", x, y: -4, dir: 3 })
  commitRoute(layout, laid("route:new", "new", "d", merge, { merge: { x: 3, y: -4, dir: 0, side: "right" } }))
  const renamed = rerootOutputs(layout, "old")
  eq(renamed["route:tap"] ?? "-", "route:new", "the merge takes over the tap")
  eq(layout.routes["route:old" as RouteId] !== undefined, true, "the trunk, which nothing joins, is left to the relocation")
  const r = layout.routes["route:new" as RouteId]
  eq(r.to.module, "d", "it ends at the tap's consumer")
  eq(r.steps.length, 5 + 5, "its own steps, then the tap's belt from the side-loaded tile on")
  eq(layout.routeOcc[tkey(3, -4)] ?? "-", "route:new", "the side-loaded belt stays, now its own")
  eq(layout.routeOcc[tkey(3, -3)] ?? "-", "-", "the tap's part before the join goes")
  eq(layout.routeOcc[tkey(2, -1)] ?? "-", "-", "so does its splitter's second tile")
  eq(checkLayoutIndexes(layout).problems.join("; "), "", "the layout's indexes agree")
})

test("B313: a merge that joins the trunk to reach one of its taps does not take over the trunk", () => {
  const layout = newLayout()
  const trunk: RouteStep[] = []
  for (let x = 0; x < 10; x++) trunk.push({ kind: "belt", x, y: 0, dir: 1 })
  commitRoute(layout, laid("route:old", "old", "c", trunk))
  commitRoute(layout, laid("route:t7", "old", "e", [{ kind: "splitter", x: 7, y: 0, x2: 7, y2: -1, dir: 1 }, { kind: "belt", x: 8, y: -1, dir: 1 }], { tapOf: "route:old" as RouteId }))
  // The merge feeds consumer e: it joins the trunk at x = 5, above e's tap.
  const ms = { x: 5, y: 0, dir: 1, x2: 5, y2: 1 }
  const merge: RouteStep[] = []
  for (let x = 0; x < 5; x++) merge.push({ kind: "belt", x, y: 1, dir: 1 })
  merge.push({ kind: "splitter", ...ms })
  commitRoute(layout, laid("route:new", "new", "e", merge, { mergeSplitter: ms }))
  const renamed = rerootOutputs(layout, "old")
  eq(renamed["route:old"] ?? "-", "-", "not re-rooted")
  eq(layout.routes["route:new" as RouteId].to.module, "e", "the merge still goes to its own consumer")
  eq(layout.routes["route:old" as RouteId] !== undefined, true, "the trunk is left to the relocation")
})

test("eff3 seed 11 g100: a relocated goal keeps an edge whose earlier routes still land, and drops the rest with their routes", () => {
  const layout = newLayout()
  const route = (id: string, conn: string, tapOf?: string): void => {
    layout.routes[id as RouteId] = { id, conn: conn as ConnectionId, tapOf: tapOf as RouteId | undefined } as unknown as Route
    layout.routeOrder.push(id as RouteId)
  }
  route("route:trunk", "n83>n78.in-ore")
  route("route:tap", "n83>n67.in-ore", "route:trunk")
  route("route:stale", "n90>n58.in-fuel")
  const landing: Record<string, boolean> = { n78: true, n67: true }
  const out = goalEdgeRoutes(
    layout,
    [
      { role: "n83>n78.in-ore", to: "n78", toPort: "in-ore", belt: true },
      { role: "n83>n67.in-ore", to: "n67", toPort: "in-ore", belt: true },
      { role: "n90>n58.in-fuel", to: "n58", toPort: "in-fuel", belt: true },
      { role: "n91>n59.in-ore", to: "n59", toPort: "in-ore", belt: true },
    ],
    (_rids, to) => landing[to] === true,
  )
  eq(out.keep["n83>n78.in-ore"]?.join(","), "route:trunk", "the landing trunk edge keeps its route")
  eq(out.keep["n83>n67.in-ore"]?.join(","), "route:trunk,route:tap", "a tap's edge keeps its parent first")
  eq(out.keep["n90>n58.in-fuel"], undefined, "a non-landing edge is not kept")
  eq(out.leftover.join(","), "route:stale", "its own leftover route goes; an edge with no routes leaves nothing")
})

test("eff3 seed 11 g100 (review D2): a kept tap whose trunk's edge fails goes with the trunk", () => {
  const layout = newLayout()
  const route = (id: string, conn: string, tapOf?: string): void => {
    layout.routes[id as RouteId] = { id, conn: conn as ConnectionId, tapOf: tapOf as RouteId | undefined } as unknown as Route
    layout.routeOrder.push(id as RouteId)
  }
  route("route:trunk", "n83>n78.in-ore")
  route("route:tap", "n83>n67.in-ore", "route:trunk")
  const out = goalEdgeRoutes(
    layout,
    [
      { role: "n83>n78.in-ore", to: "n78", toPort: "in-ore", belt: true },
      { role: "n83>n67.in-ore", to: "n67", toPort: "in-ore", belt: true },
    ],
    (_rids, to) => to === "n67",
  )
  eq(out.keep["n83>n67.in-ore"], undefined, "the tap's edge is not kept on a trunk that goes")
  eq(out.leftover.join(","), "route:trunk,route:tap", "the trunk and its tap are picked up")
  eq(out.dropped.join(","), "n83>n78.in-ore,n83>n67.in-ore", "both edges dropped")
})

run("orphans")
