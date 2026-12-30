import { LayoutState, checkLayout, checkLayoutIndexes, commitRoute, innerFork, lineKey, newLayout, PortRef, renameRoute, rerootTap, Route, RouteStep } from "../src/planner/layout"
import { routeEntities } from "../src/planner/build-list"
import { tkey } from "../src/planner/grid"
import { cloneLayout } from "../src/planner/plan"
import { addEdge, addNode, LogicalGraph, LogicalNode, newGraph } from "../src/planner/logical"
import { handOver, adoptFeeds, dropOrphans, goalEdgeRoutes, rerootOutputs } from "../src/planner/orphans"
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
  eq(layout.routeOcc[tkey(ms.x2 + 1, ms.y2)] ?? "-", "route:new", "B590: no other line is laid at the splitter's open output")
  eq(r.steps.length, 6 + 4, "its own steps, then the trunk's tail past the splitter")
  eq(layout.routeOcc[tkey(5, 0)] ?? "-", "route:new", "the splitter's trunk tile is its own now")
  eq(layout.routeOcc[tkey(9, 0)] ?? "-", "route:new", "so is the tail")
  eq(layout.routeOcc[tkey(1, 0)] ?? "-", "-", "the trunk's first part goes")
  eq(layout.routes["route:t2" as RouteId] === undefined, true, "the tap on the first part goes with it")
  const t7 = renamed["route:t7"]
  eq(t7 !== undefined && layout.routes["route:t7" as RouteId] === undefined, true, "the tap on the tail stays under a name of its own")
  eq(layout.routes[t7]?.tapOf ?? "-", "route:new", "on the merge route")
  eq(layout.routes[t7]?.from?.module ?? "-", "new", "B430: and comes from the replacement, or the old mine's removal takes it")
  // Pieces lost: trunk belts 0, 1, 3 and 4 and the t2 tap (splitter + belt); belts 2 and 5 stood under splitters.
  eq(before - routeEntities(layout).length, 4 + 2, "only the first part's pieces leave the world")
  eq(checkLayoutIndexes(layout).problems.join("; "), "", "the layout's indexes agree")
})

test("B590: the tile at a leftover fork's open output is held as long as the fork stands", () => {
  // The old mine's belt (y = 0) was joined at x = 5 from y = 1, so the fork's open output is (6, 1).
  const start = (): LayoutState => {
    const layout = newLayout()
    const trunk: RouteStep[] = []
    for (let x = 0; x < 12; x++) trunk.push({ kind: "belt", x, y: 0, dir: 1 })
    commitRoute(layout, laid("route:old", "old", "c", trunk))
    commitRoute(layout, laid("route:tap", "old", "e", [{ kind: "splitter", x: 9, y: 0, x2: 9, y2: -1, dir: 1 }, { kind: "belt", x: 10, y: -1, dir: 1 }], { tapOf: "route:old" as RouteId }))
    const ms = { x: 5, y: 0, dir: 1, x2: 5, y2: 1 }
    const steps: RouteStep[] = []
    for (let x = 0; x < 5; x++) steps.push({ kind: "belt", x, y: 1, dir: 1 })
    commitRoute(layout, laid("route:new", "new", "c", [...steps, { kind: "splitter", ...ms }], { mergeSplitter: ms }))
    rerootOutputs(layout, "old")
    return layout
  }
  const open = tkey(6, 1)
  const one = start()
  eq(one.routeOcc[open] ?? "-", "route:new", "held")
  // A third mine joins past the fork and takes over: the fork goes, and its tile is free again.
  const ms = { x: 7, y: 0, dir: 1, x2: 7, y2: 1 }
  commitRoute(one, laid("route:third", "third", "c", [{ kind: "belt", x: 7, y: 2, dir: 0 }, { kind: "splitter", ...ms }], { mergeSplitter: ms }))
  rerootOutputs(one, "new")
  eq(one.routeOcc[open] ?? "-", "-", "free once the fork is gone")
  eq(one.routeOcc[tkey(8, 1)] ?? "-", "route:third", "the new fork's open output is held")
  eq(checkLayoutIndexes(one).problems.join("; "), "", "indexes agree")
  // The tap takes the line over: the fork stays inside it, with both its tiles and the open one.
  const two = start()
  const tap = two.routeOrder.find((id) => two.routes[id].tapOf === "route:new")!
  eq(rerootTap(two, "route:new" as RouteId, tap, true) !== undefined, true, "re-rooted")
  eq(`${two.routeOcc[tkey(5, 1)]} ${two.routeOcc[open]} ${two.routeOcc[tkey(10, 0)]}`, `${tap} ${tap} ${tap}`, "the fork's second tile, its open output and the tap's own open output")
  eq(checkLayoutIndexes(two).problems.join("; "), "", "indexes agree")
  // Two splitters in a row, one tile apart: the second takes the first one's output on its second tile.
  const r = { steps: [{ kind: "splitter", x: 1, y: 0, x2: 1, y2: 1, dir: 1 }, { kind: "splitter", x: 2, y: 2, x2: 2, y2: 1, dir: 1 }] } as unknown as Route
  eq(`${innerFork(one, r, 0)?.x2},${innerFork(one, r, 0)?.y2}`, "1,0", "the first splitter's other output is open")
})

// B584 review: a belt that joined the part of the old belt that goes brings nothing any more, and the caller must hear of it.
test("B584: a hand-over reports a belt left joining nothing", () => {
  const layout = newLayout()
  const box = (id: string, x: number, y: number, port: unknown): void => {
    layout.modules.push({ id: moduleId(id), origin: { x, y }, rect: { x, y, w: 1, h: 1 }, def: { footprint: { w: 1, h: 1 }, entities: [], ports: [port], rates: { inputs: [], outputs: [] } } } as never)
  }
  box("c", 10, 0, { id: "in", kind: "belt-in", pos: { x: 0.5, y: 0.5 }, dir: 4, item: "iron-ore" })
  const trunk: RouteStep[] = []
  for (let x = 0; x < 10; x++) trunk.push({ kind: "belt", x, y: 0, dir: 1 })
  commitRoute(layout, laid("route:old", "old", "c", trunk))
  // The replacement joins at x = 5; another provider, laid for a consumer that has gone, joined at x = 2.
  commitRoute(layout, laid("route:new", "new", "c", [{ kind: "belt", x: 5, y: 2, dir: 0 }, { kind: "belt", x: 5, y: 1, dir: 0 }], { merge: { x: 5, y: 0, dir: 1, side: "right" } }))
  commitRoute(layout, laid("route:q", "q", "gone", [{ kind: "belt", x: 2, y: 2, dir: 0 }, { kind: "belt", x: 2, y: 1, dir: 0 }], { merge: { x: 2, y: 0, dir: 1, side: "right" } }))
  const handed = handOver(layout, "old")
  eq(handed.renamed["route:old"] ?? "-", "route:new", "the replacement takes over the belt")
  eq(handed.dangling.join(","), "route:q", "the belt that joined the part that goes is reported, and no other")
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
  eq(layout.routeOcc[tkey(at + 1, 1)] ?? "-", "route:new", "B590: the splitter's open output is held, also when it is the line's last piece")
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

test("B430: taps of taps on a handed-over tail become the replacement's too, under free names of its connections", () => {
  const layout = newLayout()
  const trunk: RouteStep[] = []
  for (let x = 0; x < 10; x++) trunk.push({ kind: "belt", x, y: 0, dir: 1 })
  commitRoute(layout, laid("route:old=>c.in", "old", "c", trunk, { conn: "old=>c.in" as ConnectionId }))
  // The tap to d leaves the trunk at x = 7 and runs north; its own tap to e leaves it at (8,-4).
  const tap: RouteStep[] = [{ kind: "splitter", x: 7, y: 0, x2: 7, y2: -1, dir: 1 }]
  for (let y = -1; y >= -8; y--) tap.push({ kind: "belt", x: 8, y, dir: 0 })
  commitRoute(layout, laid("route:old=>d.in", "old", "d", tap, { conn: "old=>d.in" as ConnectionId, tapOf: "route:old=>c.in" as RouteId }))
  commitRoute(layout, laid("route:old=>e.in", "old", "e", [{ kind: "splitter", x: 8, y: -4, x2: 9, y2: -4, dir: 0 }, { kind: "belt", x: 9, y: -5, dir: 0 }], { conn: "old=>e.in" as ConnectionId, tapOf: "route:old=>d.in" as RouteId }))
  // The merge to c joins the trunk at x = 5; one for d, from the south, at x = 6.
  const join = (at: number, y: number, id: string, from: string, to: string): void => {
    const ms = { x: at, y: 0, dir: 1, x2: at, y2: y }
    const steps: RouteStep[] = []
    for (let x = 0; x < at; x++) steps.push({ kind: "belt", x, y, dir: 1 })
    steps.push({ kind: "splitter", ...ms })
    commitRoute(layout, laid(`route:${id}`, from, to, steps, { conn: id as ConnectionId, mergeSplitter: ms }))
  }
  join(5, 1, "new=>c.in", "new", "c")
  join(6, 2, "new=>d.in", "new", "d")
  const renamed = rerootOutputs(layout, "old")
  eq(renamed["route:old=>c.in"] ?? "-", "route:new=>c.in", "the merge to c takes over the trunk")
  eq(renamed["route:old=>e.in"] ?? "-", "route:new=>e.in", "the tap of the tap takes the connection's name")
  eq(renamed["route:old=>d.in"] ?? "-", "route:new+2=>d.in", "a taken name gets a number")
  const d = layout.routes["route:new+2=>d.in" as RouteId]
  const e = layout.routes["route:new=>e.in" as RouteId]
  eq(`${d.from!.module} ${d.tapOf} ${d.id} ${d.conn}`, "new route:new=>c.in route:new+2=>d.in new+2=>d.in", "d's tap")
  eq(`${e.from!.module} ${e.tapOf}`, "new route:new+2=>d.in", "e's tap hangs off d's")
  eq(layout.routeOcc[tkey(8, -7)] ?? "-", "route:new+2=>d.in", "its tiles carry the new name")
  eq(layout.routeOrder.some((id) => layout.routes[id].from?.module === "old"), false, "nothing is left for the old mine's removal to take")
  eq(checkLayoutIndexes(layout).problems.join("; "), "", "the layout's indexes agree")
})

test("B637: a trunk that only the old mine's own second belt joins is handed over once that belt is", () => {
  // `lanes9` seed 1212121 (min 455): one pass left the trunk to the old mine's removal, and all that joined it went too.
  const layout = newLayout()
  const trunk: RouteStep[] = []
  for (let x = 0; x < 10; x++) trunk.push({ kind: "belt", x, y: 0, dir: 1 })
  commitRoute(layout, laid("route:old=>c.in", "old", "c", trunk, { conn: "old=>c.in" as ConnectionId }))
  // The old mine's second belt splits off at x = 2 and joins the trunk again at x = 6; the new mine side-loads into it at x = 4.
  const back = { x: 6, y: 0, dir: 1, x2: 6, y2: -1 }
  const second: RouteStep[] = [{ kind: "splitter", x: 2, y: 0, x2: 2, y2: -1, dir: 1 }]
  for (let x = 3; x < 6; x++) second.push({ kind: "belt", x, y: -1, dir: 1 })
  second.push({ kind: "splitter", ...back })
  commitRoute(layout, laid("route:old+2=>c.in", "old", "c", second, { conn: "old+2=>c.in" as ConnectionId, tapOf: "route:old=>c.in" as RouteId, mergeSplitter: back }))
  const merge: RouteStep[] = []
  for (let y = -5; y < -1; y++) merge.push({ kind: "belt", x: 4, y, dir: 2 })
  commitRoute(layout, laid("route:new=>c.in", "new", "c", merge, { conn: "new=>c.in" as ConnectionId, merge: { x: 4, y: -1, dir: 1, side: "left" } }))
  const handed = handOver(layout, "old")
  eq(layout.routeOrder.some((id) => layout.routes[id].from?.module === "old"), false, "nothing is left for the old mine's removal to take")
  eq(handed.dangling.length, 0, "and no line joins nothing")
  const now = handed.renamed["route:old=>c.in"]
  eq(layout.routes[now]?.from?.module ?? "-", "new", "the trunk's name leads to the new mine's line")
  eq(handed.renamed["route:old+2=>c.in"] ?? "-", now, "so does the second belt's")
  eq(layout.routeOcc[tkey(9, 0)] ?? "-", now, "the belt to the consumer stays")
  eq(layout.routeOcc[tkey(1, 0)] ?? "-", "-", "the trunk's first part goes")
  eq(checkLayoutIndexes(layout).problems.join("; "), "", "the layout's indexes agree")
})

test("B507: a removed producer's connections go to the producer that took its belts over", () => {
  const { layout } = joinedForTap(5)
  const g = newGraph()
  for (const id of ["new", "c", "e"]) addNode(g, { id: id as never, role: id, kind: "module", item: "x", lifecycle: "built" } as never)
  const lost = (to: string): never => ({ id: `e:old=>${to}.in`, role: `old=>${to}.in`, kind: "belt", item: layout.routes[layout.routeOrder[0]].item, from: "old", to, toPort: "in", plannedRate: 3, physical: [] }) as never
  const known = addEdge(g, { id: "e:new=>e.in", role: "new=>e.in", kind: "belt", item: "x", from: "new" as never, to: "e" as never, toPort: "in", plannedRate: 1, physical: [] })
  const made = adoptFeeds(g, layout, [lost("c"), lost("e"), lost("gone")], 70)
  eq(made.map((e) => `${e.role} ${e.from} ${e.plannedRate} ${e.builtTick}`).join(", "), "new=>c.in new 3 70", "the trunk's consumer keeps a feed, from the new producer")
  eq(made[0].physical.every((p) => layout.routes[p as RouteId]?.to.module === "c"), true, "over the belt that stayed")
  eq(known.physical.length, 1, "a connection it had already gets the belt")
  eq(adoptFeeds(g, layout, [lost("c")], 80).length, 0, "once")
})

/** A trunk of the old mine to c (y = 0, x = 0-9) with a tap to e at x = 7, joined at x = `at` by the new mine's merge for e. */
function joinedForTap(at: number, provider = "new", second = false): { layout: LayoutState; renamed: Record<string, string> } {
  const layout = newLayout()
  const trunk: RouteStep[] = []
  for (let x = 0; x < 10; x++) trunk.push({ kind: "belt", x, y: 0, dir: 1 })
  commitRoute(layout, laid("route:old=>c.in", "old", "c", trunk, { conn: "old=>c.in" as ConnectionId }))
  commitRoute(layout, laid("route:old=>e.in", "old", "e", [{ kind: "splitter", x: 7, y: 0, x2: 7, y2: -1, dir: 1 }, { kind: "belt", x: 8, y: -1, dir: 1 }], { conn: "old=>e.in" as ConnectionId, tapOf: "route:old=>c.in" as RouteId }))
  const ms = { x: at, y: 0, dir: 1, x2: at, y2: 1 }
  const merge: RouteStep[] = []
  for (let x = 0; x < at; x++) merge.push({ kind: "belt", x, y: 1, dir: 1 })
  merge.push({ kind: "splitter", ...ms })
  commitRoute(layout, laid(`route:${provider}=>e.in`, "new", "e", merge, { conn: `${provider}=>e.in` as ConnectionId, mergeSplitter: ms }))
  if (second) {
    // A third mine's belt joins the tap itself, for the same port.
    const on = { x: 8, y: -1, dir: 1, x2: 8, y2: -2 }
    commitRoute(layout, laid("route:third=>e.in", "third", "e", [{ kind: "belt", x: 7, y: -2, dir: 1 }, { kind: "splitter", ...on }], { conn: "third=>e.in" as ConnectionId, mergeSplitter: on }))
  }
  return { layout, renamed: rerootOutputs(layout, "old") }
}

test("B313/B430: a merge that joins the trunk to reach one of its taps keeps both ends, each under its own name", () => {
  const { layout, renamed } = joinedForTap(5)
  eq(layout.routeOrder.some((id) => layout.routes[id].from?.module === "old"), false, "nothing is left for the old mine's removal to take")
  const trunk = layout.routes["route:new=>c.in" as RouteId]
  eq(`${trunk?.to.module} ${trunk?.conn} ${trunk?.steps.length} ${trunk?.mergeSplitter === undefined}`, "c new=>c.in 10 true", "the merge carries on along the trunk to c")
  const tap = layout.routes["route:new=>e.in" as RouteId]
  eq(`${tap?.to.module} ${tap?.from?.module} ${tap?.tapOf} ${tap?.steps.length}`, "e new route:new=>c.in 2", "e's connection is the tap now")
  eq(`${renamed["route:old=>c.in"]} ${renamed["route:new=>e.in"]} ${renamed["route:old=>e.in"]}`, "route:new=>c.in route:new=>c.in route:new=>e.in", "every old name leads to the belt that carries it")
  eq(layout.routeOcc[tkey(1, 0)] ?? "-", "-", "the trunk's first part goes")
  eq(checkLayoutIndexes(layout).problems.join("; "), "", "the layout's indexes agree")
})

test("B435: a tap another merge joins stays whole with the trunk that is handed over above it", () => {
  // bf21 seed 3333 (5.82 h): the tap went to the merge on it first, and then nothing could take the trunk over.
  const { layout } = joinedForTap(5, "new", true)
  eq(layout.routes["route:new=>c.in" as RouteId]?.steps.length ?? 0, 10, "the trunk is handed over")
  eq(layout.routes["route:new=>e.in" as RouteId]?.tapOf ?? "-", "route:new=>c.in", "with its tap")
  eq(layout.routes["route:third=>e.in" as RouteId]?.mergeSplitter?.x ?? 0, 8, "the third belt still joins the tap")
  eq(checkLayoutIndexes(layout).problems.join("; "), "", "the layout's indexes agree")
})

test("B435: renaming a route in a copy of the layout leaves the original's undergrounds alone", () => {
  const layout = newLayout()
  const line = lineKey(1, 0, 1)
  const steps: RouteStep[] = [{ kind: "belt", x: 0, y: 0, dir: 1 }, { kind: "ug-in", x: 1, y: 0, dir: 1 }, { kind: "ug-out", x: 4, y: 0, dir: 1 }]
  commitRoute(layout, laid("route:a=>c.in", "a", "c", steps, { conn: "a=>c.in" as ConnectionId, spans: [{ line, span: { a: 1, b: 4, route: "route:a=>c.in" as RouteId } }] }))
  eq(checkLayoutIndexes(layout).problems.join("; "), "", "before")
  const copy = cloneLayout(layout)
  renameRoute(copy, "route:a=>c.in" as RouteId, "b=>c.in" as ConnectionId)
  eq(checkLayoutIndexes(copy).problems.join("; "), "", "the copy")
  eq(checkLayoutIndexes(layout).problems.join("; "), "", "the original")
})

test("B430: a numbered merge names the trunk it takes over after its provider, without the number", () => {
  const { layout } = joinedForTap(5, "new+2")
  eq(layout.routes["route:new=>c.in" as RouteId]?.to.module ?? "-", "c", "the trunk")
  eq(layout.routes["route:new+2=>e.in" as RouteId]?.tapOf ?? "-", "route:new=>c.in", "the tap keeps the merge's own name")
})

test("B313: a merge that joins the trunk below the tap it was for leaves the trunk to the relocation", () => {
  const { layout, renamed } = joinedForTap(8)
  eq(renamed["route:old=>c.in"] ?? "-", "-", "not re-rooted")
  eq(layout.routes["route:new=>e.in" as RouteId].to.module, "e", "the merge still goes to its own consumer")
  eq(layout.routes["route:old=>c.in" as RouteId] !== undefined, true, "the trunk stays the old mine's")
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

test("B511: a belt whose joining mines are together too small passes to none of them; else to the first, as before", () => {
  // The old mine's trunk to c with a tap to e; two mines join it, at x = 3 and x = 6; a third joins the first one's belt.
  const build = () => {
    const layout = newLayout()
    const trunk: RouteStep[] = []
    for (let x = 0; x < 10; x++) trunk.push({ kind: "belt", x, y: 0, dir: 1 })
    commitRoute(layout, laid("route:old", "old", "c", trunk))
    commitRoute(layout, laid("route:t8", "old", "e", [{ kind: "splitter", x: 8, y: 0, x2: 8, y2: -1, dir: 1 }, { kind: "belt", x: 9, y: -1, dir: 1 }], { tapOf: "route:old" as RouteId }))
    const a = { x: 3, y: 0, dir: 1, x2: 3, y2: 1 }
    commitRoute(layout, laid("route:a", "a", "c", [{ kind: "belt", x: 1, y: 1, dir: 1 }, { kind: "belt", x: 2, y: 1, dir: 1 }, { kind: "splitter", ...a }], { mergeSplitter: a }))
    const b = { x: 6, y: 0, dir: 1, x2: 6, y2: 1 }
    commitRoute(layout, laid("route:b", "b", "c", [{ kind: "splitter", ...b }], { mergeSplitter: b }))
    const d = { x: 2, y: 1, dir: 1, x2: 2, y2: 2 }
    commitRoute(layout, laid("route:d", "d", "c", [{ kind: "splitter", ...d }], { mergeSplitter: d }))
    return layout
  }
  const asked: string[] = []
  const refuse = (joining: string[], ports: PortRef[]): boolean => {
    asked.push(`${[...joining].sort().join(",")} for ${ports.map((p) => p.module).sort().join(",")}`)
    return true
  }
  const refused = rerootOutputs(build(), "old", refuse)
  eq(asked.join("; "), "a,b,d for c,e", "asked once, for the whole belt")
  eq(refused["route:old"] ?? "-", "-", "the trunk passes to nobody")
  eq(refused["route:t8"] ?? "-", "-", "nor does its tap")
  eq(rerootOutputs(build(), "old", () => false)["route:old"] ?? "-", "route:a", "enough: the first to join")
  eq(rerootOutputs(build(), "old")["route:old"] ?? "-", "route:a", "no check: the same")
})

run("orphans")
