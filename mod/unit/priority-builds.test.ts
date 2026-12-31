import { addEdge, addNode, LogicalGraph, newGraph } from "../src/planner/logical"
import type { GoalSpec } from "../src/strategy/design"
import { PRIORITY_TARGETS, priorityRoles, unlockingGoals } from "../src/strategy/priority-builds"
import { eq, run, test } from "./harness"

function node(g: LogicalGraph, role: string, lifecycle = "built", more: object = {}): void {
  addNode(g, { id: role, role, kind: "module", lifecycle, ...more } as never)
}
const edge = (g: LogicalGraph, from: string, to: string): void => {
  addEdge(g, { id: `${from}-${to}`, role: `${from}=>${to}`, kind: "belt", item: "x", from, to, toPort: "in" } as never)
}
const goal = (roles: string[], edges: [string, string][]): GoalSpec =>
  ({ kind: "production", nodes: roles.map((role) => ({ role })), edges: edges.map(([from, to]) => ({ from, to })), techs: [] }) as unknown as GoalSpec
const names = (r: Record<string, boolean>): string => {
  const out: string[] = []
  for (const [k] of pairs(r)) out.push(k as string)
  return out.sort().join(" ")
}

test("B572: what a priority row still needs counts, through every unbuilt step", () => {
  const g = newGraph()
  node(g, "iron")
  const specs = [
    goal(["stock:roboport"], [["battery", "stock:roboport"], ["iron", "stock:roboport"]]),
    goal(["battery"], [["acid", "battery"], ["iron", "battery"]]),
    goal(["acid"], [["sulfur", "acid"]]),
    // It feeds science as well: unbuilt, so the robots wait for it all the same.
    goal(["sulfur"], [["iron", "sulfur"], ["sulfur", "science"]]),
    goal(["science"], [["iron", "science"]]),
  ]
  eq(names(priorityRoles(g, specs)), "acid battery stock:roboport sulfur")
})

test("B572: a standing supplier others share is no priority build, one that only serves priority rows is", () => {
  const g = newGraph()
  for (const r of ["iron", "gears", "labs"]) node(g, r)
  node(g, "stock:construction-robot", "built", { generator: "robot-cell" })
  edge(g, "iron", "gears")
  edge(g, "iron", "labs")
  edge(g, "gears", "stock:construction-robot")
  // B271: were the shared iron counted, every new mine would rank with the robots.
  const mine = goal(["ore~7"], [["ore~7", "iron"]])
  const parallel = goal(["gears~2"], [["iron", "gears~2"], ["gears~2", "stock:construction-robot"]])
  const both = goal(["gears~3"], [["gears~3", "stock:construction-robot"], ["gears~3", "labs"]])
  eq(names(priorityRoles(g, [mine, parallel, both])), "gears gears~2 stock:construction-robot")
})

test("P136: a row built for the crew counts, by any name; once it stands and feeds others it is a supplier like any other", () => {
  const g = newGraph()
  for (const r of ["iron", "labs"]) node(g, r)
  edge(g, "iron", "labs")
  eq(names(priorityRoles(g, [goal(["stock:steel"], [["iron", "stock:steel"]])])), "stock:steel", "to be built")
  const shared = { ...goal(["steel*>mall"], [["iron", "steel*>mall"], ["steel*>mall", "labs"]]), nodes: [{ role: "steel*>mall", crew: 0.1 }] } as unknown as GoalSpec
  eq(names(priorityRoles(g, [shared])), "steel*>mall", "the crew's share makes it one, whatever its name")
  node(g, "stock:steel", "built", { crew: 0.1 })
  edge(g, "iron", "stock:steel")
  const grow = goal(["stock:steel"], [])
  eq(names(priorityRoles(g, [grow])), "stock:steel", "it serves the crew alone")
  edge(g, "stock:steel", "labs")
  eq(names(priorityRoles(g, [grow])), "", "science takes from it too: its growth is no priority build")
})

test("B575: a mine built for a priority row before its belt can be laid is a priority build", () => {
  const g = newGraph()
  node(g, "gears")
  node(g, "stock:roboport")
  edge(g, "gears", "stock:roboport")
  const mine = { kind: "production", nodes: [{ role: "ore~2", feedsNext: [{ port: "out", to: "gears", toPort: "in", rate: 1 }] }], edges: [], techs: [] } as unknown as GoalSpec
  eq(names(priorityRoles(g, [mine])), "gears ore~2 stock:roboport")
})

test("B572: a new kind of priority build is one more target, and its whole chain follows", () => {
  const g = newGraph()
  node(g, "iron")
  const specs = [goal(["walls"], [["bricks", "walls"]]), goal(["bricks"], [["iron", "bricks"]])]
  eq(names(priorityRoles(g, specs)), "")
  PRIORITY_TARGETS.push({ name: "test", row: (row) => row.role === "walls" })
  eq(names(priorityRoles(g, specs)), "bricks iron walls", "the iron serves nothing else")
  PRIORITY_TARGETS.pop()
})

test("B578: when solar is required, what makes its parts is a priority build, all the way up", () => {
  // User, in-session 2026-12-27: "if solar is decided as required because of problems with coal or water supply, then
  // it's \"supply chain\" should count as priority". Its rows are stock rows (design.ts `powerStock`), so D88 covers them.
  const specs = [goal(["stock:solar-panel"], [["silicon", "stock:solar-panel"]]), goal(["silicon"], [["mine", "silicon"]]),
    goal(["stock:accumulator"], [["battery", "stock:accumulator"]]), goal(["battery"], [["acid", "battery"]]), goal(["acid"], [])]
  const g = newGraph()
  eq(names(priorityRoles(g, specs)), "acid battery mine silicon stock:accumulator stock:solar-panel", "without any robots")
})

test("B572: rows for hand-crafted buildings count once robots are coming (B326)", () => {
  const g = newGraph()
  node(g, "stock:stone-furnace", "built", { generatedStock: true })
  node(g, "stock:battery")
  eq(priorityRoles(g, [])["stock:battery"], true)
  eq(priorityRoles(g, [])["stock:stone-furnace"], undefined, "no robots yet")
  g.nodes[g.nodeOrder[0]].item = "stone-furnace"
  eq(priorityRoles(g, [], (item) => item === "stone-furnace")["stock:stone-furnace"], true, "P87: an upgrade waits for it")
  node(g, "stock:roboport", "planned", { generator: "roboport" })
  eq(priorityRoles(g, [])["stock:stone-furnace"], true, "robots are coming")
})

test("B652: the well that sets off the research other goals wait for", () => {
  const g = newGraph()
  node(g, "iron", "built", { item: "iron-ore" })
  const make = (item: string, techs: string[] = []): GoalSpec => ({ kind: "production", nodes: [{ role: item, item }], edges: [], techs }) as unknown as GoalSpec
  const triggers = (tech: string): string[] => (tech === "plastics" || tech === "oil-processing" ? ["crude-oil"] : [])
  const specs = [make("copper-ore"), make("crude-oil"), make("plastic-bar", ["oil-processing", "plastics"])]
  const marks = (list: GoalSpec[], researched: Record<string, boolean> = {}): string => unlockingGoals(g, list, researched, triggers).map((x) => (x ? "1" : "0")).join("")
  eq(marks(specs), "010")
  eq(marks([specs[0], specs[1]]), "00", "nothing waits for it")
  eq(marks(specs, { "oil-processing": true, plastics: true }), "000", "researched")
  eq(marks([specs[0], make("crude-oil", ["oil-gathering"]), specs[2]]), "000", "it waits for research itself")
  node(g, "well", "building", { item: "crude-oil" })
  eq(marks(specs), "000", "a well is being built")
})

run("priority-builds")
