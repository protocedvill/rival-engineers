import { dropHolds, goalJobs, feederGoals, feedsBuilt, hurryFeeders, growJobPriority, growthFirst, placingAtPort, rebuildTurn, rerouteWaiting, piecePriority, powerPriority, powerShort, servingPriority, raiseBuilds, raisePower, trimUnsourced, goalPriority, hurryGoal, growthPriority, restoresSupplyAll, heldBy, sealHeld, upgradeStalled, goalStalled, placingOwners, routeHolder, stockWaits, splitLate, withoutBusyEdges } from "../src/strategy/goal-holds"
import { priorityGoals } from "../src/strategy/priority-builds"
import { tkey } from "../src/planner/grid"
import { newGraph, addNode, addEdge } from "../src/planner/logical"
import type { GoalSpec } from "../src/strategy/design"
import type { FactoryGoal, FactoryState } from "../src/strategy/factory-state"
import { eq, run, test } from "./harness"

function goal(status: FactoryGoal["status"], extra: Partial<FactoryGoal> = {}): FactoryGoal {
  return { id: "g1", kind: "production", status, nodes: [], edges: [], techs: [], attempts: 1, radius: 112, createdTick: 0, placed: 0, rounds: 0, ...extra } as unknown as FactoryGoal
}

test("B558: an urgent goal's unbuilt feeders go with it, through any depth", () => {
  const node = (role: string): FactoryGoal["nodes"] => [{ role }] as unknown as FactoryGoal["nodes"]
  const edge = (from: string, to: string): FactoryGoal["edges"] => [{ role: `${from}=>${to}`, from, to }] as unknown as FactoryGoal["edges"]
  const oil = goal("building", { id: "g1" as FactoryGoal["id"], nodes: node("crude"), edges: edge("pump", "crude") })
  const pump = goal("planning", { id: "g2" as FactoryGoal["id"], nodes: node("pump"), edges: edge("crude", "pump") })
  const other = goal("building", { id: "g3" as FactoryGoal["id"], nodes: node("iron") })
  const complex = goal("planning", { id: "g4" as FactoryGoal["id"], nodes: node("complex"), edges: edge("crude", "complex"), priority: true })
  const ids = (l: FactoryGoal[]): string => l.map((g) => g.id as string).join(",")
  const within = (goals: FactoryGoal[]): Pick<FactoryState, "goals" | "graph"> => ({ goals, graph: { nodes: {}, nodeOrder: [], edges: {}, edgeOrder: [] } as unknown as FactoryState["graph"] })
  eq(ids(feederGoals(within([oil, pump, other, complex]), complex)), "g1,g2", "the oil field and its pump, once each; not the iron mine")
  eq(ids(feederGoals(within([{ ...oil, priority: true }, pump, complex]), complex)), "g2", "one already ahead is left as it is, its own feeder is not")
  eq(ids(feederGoals(within([{ ...oil, status: "done" }, { ...pump, kind: "power" }, complex]), complex)), "", "a built one needs nothing, power is above them")
})

test("B570: the growth of a module an urgent goal takes from goes with it, and what feeds that module", () => {
  const graph = {
    nodes: { n1: { id: "n1", role: "smelter" }, n2: { id: "n2", role: "mine" }, n3: { id: "n3", role: "wall" } }, nodeOrder: ["n1", "n2", "n3"],
    edges: { e1: { id: "e1", kind: "belt", from: "n2", to: "n1", item: "iron-ore" } }, edgeOrder: ["e1"],
  } as unknown as FactoryState["graph"]
  const grow = (id: string, node: string): FactoryGoal => goal("building", { id: id as FactoryGoal["id"], kind: "grow", nodes: [], edges: [], growth: { node, units: 1 }, growBuild: { phase: "clear", clearJobs: [Number(id.slice(1)) as never], add: [], ghosts: [], placeJobs: [], priority: 85 } })
  const urgent = goal("planning", { id: "g9" as FactoryGoal["id"], nodes: [], edges: [{ role: "smelter=>robots", from: "smelter", to: "robots" }] as unknown as FactoryGoal["edges"], priority: true })
  const f = { goals: [grow("g1", "n1"), grow("g2", "n2"), grow("g3", "n3"), urgent], graph }
  eq(feederGoals(f, urgent).map((g) => g.id as string).join(","), "g1,g2", "the smelter's growth and its mine's; not the wall row's")
  const jobs: Record<number, { status: string; priority: number }> = { 1: { status: "open", priority: 85 }, 2: { status: "open", priority: 85 }, 3: { status: "open", priority: 85 } }
  const said: string[] = []
  hurryFeeders(f, jobs, 85, 100, () => undefined, (t) => said.push(t))
  eq(jobs[1].priority > 85 && jobs[2].priority > 85 && jobs[3].priority === 85, true, "their jobs go ahead, the other growth's do not")
  hurryFeeders(f, jobs, 85, 100, () => undefined, (t) => said.push(t))
  eq(said.length, 2, "each once")
})

test("B547: an edge without a route of its own waits for the goal laying a line to its port", () => {
  const to = (module: string, port: string): { to: { module: string; port: string } } => ({ to: { module, port } })
  const routes = { "route:a": to("n64", "in-coal"), "route:b": to("n64", "in-petroleum-gas"), "route:c": to("n51", "in-fuel") }
  eq(placingAtPort(routes, { "route:a": "g89" }, "n64", "in-coal", []), "route:a", "a line to the port is being laid")
  eq(placingAtPort(routes, { "route:b": "g89", "n64": "g90" }, "n64", "in-coal", []), undefined, "another port's line")
  eq(placingAtPort(routes, { "route:c": "g89" }, "n64", "in-coal", ["route:c"]), "route:c", "the line it rides on")
  eq(placingAtPort(routes, {}, "n64", "in-coal", ["route:c"]), undefined, "nothing is being laid")
})

test("B545: a stuck build that meets a plan in progress keeps its turn, and new plans wait for it", () => {
  const f = {} as unknown as FactoryState
  eq(rebuildTurn(f, "g140", true, true, 100), false, "another goal is being planned")
  eq(rerouteWaiting(f, 200, 1000), "build:g140", "new plans wait")
  eq(rebuildTurn(f, "g140", true, true, 300), false, "still")
  eq(rerouteWaiting(f, 1100, 1000), undefined, "but no longer than stall-ticks since it first asked")
  eq(rebuildTurn(f, "g140", true, true, 1200), false, "it asks again")
  eq(rebuildTurn(f, "g140", true, false, 1300), true, "its turn")
  eq(rerouteWaiting(f, 1300, 1000), undefined, "nothing waits any more")
  rebuildTurn(f, "g141", true, true, 1400)
  eq(rebuildTurn(f, "g141", false, true, 1500), false, "its pieces were placed after all")
  eq(rerouteWaiting(f, 1500, 1000), undefined, "and it holds nothing")
})

test("M7c: a building goal with no placement for stall-ticks holds no lock (seed 11 blue line)", () => {
  const stall = 54000
  eq(goalStalled(1000, stall, goal("building", { plannedTick: 0, progressTick: 500 })), false, "recent progress")
  eq(goalStalled(60000, stall, goal("building", { plannedTick: 0, progressTick: 500 })), true, "no placement for longer than stall-ticks")
  eq(goalStalled(60000, stall, goal("building", { plannedTick: 10000 })), false, "an older save without progressTick counts from the plan")
  eq(goalStalled(90000, stall, goal("building", { plannedTick: 10000 })), true, "...and is stalled once stall-ticks passed since the plan")
  eq(goalStalled(1e9, stall, goal("planning")), false, "a planning goal is never stalled")
  eq(goalStalled(1e9, stall, undefined), false, "no goal")
})

test("B180 (m7-fresh6 seed 11, g111/g112): the parts building goals still place, so a look at a line waits for them", () => {
  const spec = (owner: string) => ({ name: "transport-belt", x: 0.5, y: 0.5, dir: 0, owner })
  const grow = goal("building", { id: "g111", kind: "grow", plannedTick: 1000, progressTick: 2000, growBuild: { phase: "place", clearJobs: [], add: [spec("route:a"), spec("n63")], ghosts: [], placeJobs: [] } } as never)
  const plan = goal("building", { id: "g120", plannedTick: 1000, progressTick: 2000, plan: "1:g120:1" } as never)
  const stalled = goal("building", { id: "g99", kind: "grow", plannedTick: 0, progressTick: 0, growBuild: { phase: "place", clearJobs: [], add: [spec("route:c")], ghosts: [], placeJobs: [] } } as never)
  const done = goal("done", { id: "g98", kind: "grow", growBuild: { phase: "done", clearJobs: [], add: [spec("route:d")], ghosts: [], placeJobs: [] } } as never)
  const f = { goals: [grow, plan, stalled, done] } as unknown as FactoryState
  const owners = placingOwners(f, 3000, 2500, (id) => (id === "1:g120:1" ? { parts: { modules: ["n200"], routes: ["route:b"], poles: [] }, extraAdd: [spec("route:below")] } : undefined) as never)
  eq(owners["route:a"], "g111", "a growth's route")
  eq(owners["n63"], "g111", "a growth's module poles")
  eq(owners["route:b"], "g120", "a plan's route")
  eq(owners["n200"], "g120", "a plan's module")
  eq(owners["route:below"], "g120", "a route the plan lays again to tunnel below it")
  eq(owners["route:c"], undefined, "a stalled goal holds nothing")
  eq(owners["route:d"], undefined, "a finished goal holds nothing")
})

test("P137: a stalled growth's pieces stay its own for another growth, and hold nothing for a look at a line", () => {
  const add = [{ name: "fast-transport-belt", x: 0.5, y: 0.5, dir: 0, owner: "route:grow" }]
  const growth = goal("building", { id: "g279", kind: "grow", plannedTick: 0, progressTick: 0, growth: { node: "n5" }, growBuild: { phase: "poles", clearJobs: [], add, ghosts: [], placeJobs: [] } } as never)
  const f = { goals: [growth] } as unknown as FactoryState
  eq(placingOwners(f, 3000, 2500, () => undefined)["route:grow"], undefined, "a stalled goal holds nothing")
  eq(placingOwners(f, 3000, 2500, () => undefined, true)["route:grow"], growth.id, "but another growth leaves its pieces alone")
})

test("B185 (user, 2026-11-11): a solar power goal waits for the stock rows making its buildings", () => {
  const field = { role: "power#2", generator: "solar-field", def: { entities: [{ name: "solar-panel" }, { name: "accumulator" }, { name: "medium-electric-pole" }] } }
  const power = { kind: "power", nodes: [field], edges: [], techs: [] } as unknown as GoalSpec
  const rows = { kind: "production", nodes: [{ role: "stock:solar-panel" }, { role: "stock:accumulator" }], edges: [], techs: [] } as unknown as GoalSpec
  const id = (e: string): string => e
  const empty = { graph: newGraph(), goals: [] } as unknown as FactoryState
  eq(stockWaits(empty, [power, rows], power, id).join(","), "stock:solar-panel,stock:accumulator", "rows still to build (no pole stock planned: no wait)")
  eq(stockWaits(empty, [power], power, id).length, 0, "no stock planned: nothing to wait for")
  const g = newGraph()
  addNode(g, { id: "n1", role: "stock:solar-panel", kind: "module", lifecycle: "built" } as never)
  addNode(g, { id: "n2", role: "stock:accumulator", kind: "module", lifecycle: "building" } as never)
  const f = { graph: g, goals: [] } as unknown as FactoryState
  eq(stockWaits(f, [power], power, id).join(","), "stock:accumulator", "only the row still building")
})

test("B196: a solar power goal waits for the research of a building whose recipe is still locked", () => {
  const field = { role: "power#2", generator: "solar-field", def: { entities: [{ name: "solar-panel" }, { name: "accumulator" }, { name: "medium-electric-pole" }] } }
  const power = { kind: "power", nodes: [field], edges: [], techs: [] } as unknown as GoalSpec
  const id = (e: string): string => e
  const empty = { graph: newGraph(), goals: [] } as unknown as FactoryState
  const locked = (item: string): boolean => item === "solar-panel" || item === "accumulator"
  eq(stockWaits(empty, [power], power, id, locked).join(","), "research:solar-panel,research:accumulator", "no stock row yet: the research")
  eq(stockWaits(empty, [power], power, id, () => false).length, 0, "all enabled, no rows planned: nothing to wait for")
})

test("B330 / D92 (c4 seed 3333): a goal restoring a built input fed only by retiring providers, or by nothing, restores supply", () => {
  const g = newGraph()
  addNode(g, { id: "n17", role: "plates", kind: "module", lifecycle: "built" } as never)
  addNode(g, { id: "n18", role: "ore", kind: "outpost", lifecycle: "built" } as never)
  addNode(g, { id: "n20", role: "ore~2", kind: "outpost", lifecycle: "built" } as never)
  addNode(g, { id: "n30", role: "wire", kind: "module", lifecycle: "built" } as never)
  addEdge(g, { id: "e1", role: "ore=>plates.in-ore", kind: "belt", item: "ore", from: "n18", to: "n17", toPort: "in-ore" } as never)
  const f = { graph: g, goals: [], retiring: { ore: { node: "n18" } } } as unknown as FactoryState
  const mine = { kind: "production", nodes: [{ role: "ore~3" }], edges: [{ from: "ore~3", to: "plates", toPort: "in-ore" }], techs: [] } as unknown as GoalSpec
  eq(restoresSupplyAll(f, [mine]).join(","), "true", "only the retiring mine feeds the port")
  const ahead = { kind: "production", nodes: [{ role: "ore~3", item: "ore", feedsNext: [{ port: "out", to: "plates", toPort: "in-ore", rate: 1 }] }], edges: [], techs: [] } as unknown as GoalSpec
  eq(restoresSupplyAll(f, [ahead]).join(","), "true", "B575: so does the mine built before the port is free")
  // B259: a port that takes no merge loses its retiring feed before the heir is planned: nothing feeds it now.
  const wire = { kind: "production", nodes: [{ role: "cable" }], edges: [{ from: "cable", to: "wire", toPort: "in-cable" }], techs: [] } as unknown as GoalSpec
  eq(restoresSupplyAll(f, [wire]).join(","), "false", "a built input that never had a feed (hand-fed labs, D49) is not a lost supply")
  ;(f as unknown as { lostFeeds: Record<string, number> }).lostFeeds = { "wire.in-cable": 100 }
  eq(restoresSupplyAll(f, [wire]).join(","), "true", "a built input whose feed was relocated (B259) is")
  const coal = { kind: "power", nodes: [{ role: "ore~4" }], edges: [{ from: "ore~4", to: "plates", toPort: "in-ore" }], techs: [] } as unknown as GoalSpec
  eq(restoresSupplyAll(f, [coal]).join(","), "true", "any goal kind (a steam block's coal mine is a power goal)")
  addEdge(g, { id: "e2", role: "ore~2=>plates.in-ore", kind: "belt", item: "ore", from: "n20", to: "n17", toPort: "in-ore" } as never)
  eq(restoresSupplyAll(f, [mine]).join(","), "false", "another live feed: it waits its turn")
  const f2 = { graph: g, goals: [], retiring: { ore: { node: "n99" } } } as unknown as FactoryState
  eq(restoresSupplyAll(f2, [mine]).join(","), "false", "a retiring record of another node of the role does not count")
  const building = newGraph()
  addNode(building, { id: "n1", role: "plates", kind: "module", lifecycle: "building" } as never)
  eq(restoresSupplyAll({ graph: building, goals: [] } as unknown as FactoryState, [mine]).join(","), "false", "a module still being built is feedsBuilding's case, not this")
})

test("B449 (sf25 seed 46464): a small live feed beside a retiring one does not hide the lost supply", () => {
  const mk = (cap: number, othersDraw: number, brings: number) => {
    const g = newGraph()
    const mineOf = (id: string, role: string, per: number) => addNode(g, { id, role, kind: "outpost", lifecycle: "built", capacity: { inputs: [], outputs: [{ item: "ore", perSecond: per }] } } as never)
    addNode(g, { id: "n65", role: "plates", kind: "module", lifecycle: "built" } as never)
    addNode(g, { id: "n66", role: "plates~2", kind: "module", lifecycle: "built" } as never)
    mineOf("n18", "ore", 3)
    mineOf("n67", "ore~2", cap)
    addEdge(g, { id: "e1", role: "ore=>plates.in-ore", kind: "belt", item: "ore", from: "n18", to: "n65", toPort: "in-ore", plannedRate: 0.25, measuredRate: brings } as never)
    addEdge(g, { id: "e2", role: "ore~2=>plates.in-ore", kind: "belt", item: "ore", from: "n67", to: "n65", toPort: "in-ore", plannedRate: 0.05, measuredRate: 0.38 } as never)
    addEdge(g, { id: "e3", role: "ore~2=>plates~2.in-ore", kind: "belt", item: "ore", from: "n67", to: "n66", toPort: "in-ore", plannedRate: othersDraw } as never)
    const f = { graph: g, goals: [], retiring: { ore: { node: "n18" } } } as unknown as FactoryState
    const spec = { kind: "production", nodes: [{ role: "ore~3" }], edges: [{ from: "ore~3", to: "plates", toPort: "in-ore" }], techs: [] } as unknown as GoalSpec
    return restoresSupplyAll(f, [spec]).join(",")
  }
  eq(mk(1, 0, 2.08), "true", "1/s left of the 2.08/s that arrive")
  eq(mk(12, 0, 2.08), "false", "the other mine can carry it all: it waits its turn")
  eq(mk(12, 11, 2.08), "true", "the other mine's output is spoken for")
  eq(mk(1, 0, 0.7), "false", "0.7/s and 0.38/s read at one port are not 1.08/s: 1/s covers it")
})

test("a replacement for a worn-out provider restores a supply that is running out", () => {
  const g = newGraph()
  addNode(g, { id: "n1", role: "battery", kind: "module", lifecycle: "built" } as never)
  addNode(g, { id: "n2", role: "oil", kind: "module", lifecycle: "built" } as never)
  addEdge(g, { id: "e1", role: "oil=>battery.in", kind: "belt", item: "petroleum-gas", from: "n2", to: "n1", toPort: "in" } as never)
  const spec = { kind: "production", nodes: [{ role: "oil~2" }], edges: [{ from: "oil~2", to: "battery", toPort: "in" }], techs: [] } as unknown as GoalSpec
  const dry = { graph: g, goals: [], retiring: { oil: { node: "n2" } } } as unknown as FactoryState
  eq(restoresSupplyAll(dry, [spec]).join(","), "true")
})

test("B518: the goal a busy connection waits for is the one re-laying its route, also when that is a growth", () => {
  const g = newGraph()
  for (const [id, role] of [["n1", "iron"], ["n2", "steel"], ["n3", "copper-ore"], ["n4", "copper-a"], ["n5", "copper-b"]]) addNode(g, { id, role, kind: "module", lifecycle: "built" } as never)
  const routes = { "route:i": { from: { module: "n1" }, to: { module: "n2" } }, "route:c": { from: { module: "n3" }, to: { module: "n4" } }, "route:p": { from: { module: "n1" }, to: { module: "n5" } } }
  const belts = { id: "g131", status: "building", edges: [{ from: "iron", to: "steel" }], growBuild: { add: [{ owner: "route:i" }] } }
  const grow = { id: "g137", status: "building", edges: [], growBuild: { add: [{ owner: "n3" }, { owner: "route:c" }] } }
  const wait = { id: "g143", status: "planning", edges: [{ from: "copper-ore", to: "copper-b" }] } as unknown as FactoryGoal
  const f = (goals: object[]): FactoryState => ({ graph: g, layout: { routes }, goals: [...goals, wait] }) as unknown as FactoryState
  const none = (): string[] => []
  eq(routeHolder(f([belts, grow]), wait, "copper-ore", "copper-b", none)?.id, "g137", "the growth, not the first building goal")
  eq(routeHolder(f([belts, { ...grow, status: "built" }]), wait, "copper-ore", "copper-b", none), undefined, "a finished one holds nothing")
  eq(routeHolder(f([belts, { ...grow, growBuild: undefined, rework: { add: [{ owner: "route:c" }] } }]), wait, "copper-ore", "copper-b", none)?.id, "g137", "a rework")
  const plan = { id: "g140", status: "building", edges: [], plan: "p1" }
  const planned = (id: string): string[] => (id === "p1" ? ["route:p"] : [])
  eq(routeHolder(f([belts, plan]), wait, "copper-ore", "copper-b", planned)?.id, "g140", "a plan's route into the same consumer")
  eq(routeHolder(f([plan, grow]), wait, "copper-ore", "copper-b", planned)?.id, "g137", "the source's route before the consumer's")
})

test("P80 (user, 2026-12-22): a wait for another goal's route is no failure; failures still count", () => {
  const g = newGraph()
  addNode(g, { id: "n1", role: "wire", kind: "module", lifecycle: "built" } as never)
  const spec = { kind: "production", nodes: [{ role: "cable" }], edges: [{ from: "cable", to: "wire", toPort: "in" }], techs: [] } as unknown as GoalSpec
  const three = (busyWait: boolean): FactoryState => ({ graph: g, lostFeeds: { "wire.in": 1 }, goals: [1, 2, 3].map(() => ({ status: "failed", deferred: true, busyWait, nodes: [{ role: "cable" }] })) }) as unknown as FactoryState
  eq(restoresSupplyAll(three(true), [spec]).join(","), "true", "three waits: still urgent")
  eq(restoresSupplyAll(three(false), [spec]).join(","), "false", "three failures: back in the queue")
})

test("P80: urgent goals' jobs, and those of a goal one waits for, go ahead of other builds, below power", () => {
  eq(goalPriority({}, 90, 100), 90, "an ordinary goal")
  eq(goalPriority({ restores: true }, 90, 100), 95, "an urgent one")
  eq(goalPriority({ hurried: true }, 90, 100), 95, "one it waits for")
  eq(goalPriority({ kind: "robots" }, 90, 100), 99, "B643: a roboport before both, below power")
  eq(goalPriority({ restores: true }, 98, 100), 99, "never at power's")
  eq(goalPriority({ restores: true, priority: true }, 98, 100), 99, "nor with the robot bonus")
  const jobs: Record<number, { status: string; priority: number }> = { 1: { status: "open", priority: 90 }, 2: { status: "done", priority: 90 }, 3: { status: "claimed", priority: 90 }, 4: { status: "open", priority: 100 } }
  const goal: { hurried?: boolean } = {}
  const build = { priority: 90, clearJobs: [1, 2], placeJobs: [3, 4, 5] }
  eq(hurryGoal(jobs, goal, 95, undefined, build), 2, "the open and the claimed job")
  eq(`${jobs[1].priority},${jobs[2].priority},${jobs[3].priority},${jobs[4].priority}`, "95,90,95,100", "raised, never lowered")
  eq(build.priority, 95, "and the jobs it makes later")
  eq(goal.hurried, true, "marked")
})

test("B330 (Codex review): urgency follows only the chain into the restoring edge, not every input of the goal", () => {
  const g = newGraph()
  addNode(g, { id: "n1", role: "circuits", kind: "module", lifecycle: "built" } as never)
  const f = { graph: g, goals: [], lostFeeds: { "circuits.in-copper": 1 } } as unknown as FactoryState
  // The restoring goal: a new copper smelter feeding the built circuit block, plus an unrelated gear row in the same goal.
  const smelter = { kind: "production", nodes: [{ role: "copper" }, { role: "gears" }], edges: [{ from: "copper", to: "circuits", toPort: "in-copper" }, { from: "copper-ore", to: "copper", toPort: "in-ore" }, { from: "iron", to: "gears", toPort: "in-iron" }], techs: [] } as unknown as GoalSpec
  const ore = { kind: "production", nodes: [{ role: "copper-ore" }], edges: [], techs: [] } as unknown as GoalSpec
  const iron = { kind: "production", nodes: [{ role: "iron" }], edges: [], techs: [] } as unknown as GoalSpec
  const other = { kind: "production", nodes: [{ role: "stone" }], edges: [], techs: [] } as unknown as GoalSpec
  eq(restoresSupplyAll(f, [smelter, ore, iron, other]).join(","), "true,true,false,false", "the copper mine is on the chain; the gear row's iron and stone are not")
})

test("D94 (user, 2026-12-05, P69): a new provider for a science-chain consumer whose flat-out provider leaves it short goes first", () => {
  const build = (working: number, missing: number, labs: boolean): FactoryState => {
    const g = newGraph()
    addNode(g, { id: "n118", role: "ac", kind: "module", lifecycle: "built", measured: { states: { working } } } as never)
    addNode(g, { id: "n120", role: "blue", kind: "module", lifecycle: "built", measured: { missing: { "advanced-circuit": missing } } } as never)
    addNode(g, { id: "n2", role: labs ? "labs" : "chest", kind: labs ? "labs" : "sink", lifecycle: "built" } as never)
    addEdge(g, { id: "e1", role: "ac=>blue.in-ac", kind: "belt", item: "advanced-circuit", from: "n118", to: "n120", toPort: "in-ac" } as never)
    addEdge(g, { id: "e2", role: "blue=>labs", kind: "belt", item: "chemical-science-pack", from: "n120", to: "n2", toPort: "in" } as never)
    return { graph: g, goals: [] } as unknown as FactoryState
  }
  const parallel = { kind: "production", nodes: [{ role: "ac~2" }], edges: [{ from: "ac~2", to: "blue", toPort: "in-ac~2", item: "advanced-circuit" }, { from: "plastic~2", to: "ac~2", toPort: "in-plastic", item: "plastic-bar" }], techs: [] } as unknown as GoalSpec
  const plastic = { kind: "production", nodes: [{ role: "plastic~2" }], edges: [], techs: [] } as unknown as GoalSpec
  const other = { kind: "production", nodes: [{ role: "gears" }], edges: [], techs: [] } as unknown as GoalSpec
  eq(restoresSupplyAll(build(0.97, 0.7, true), [parallel, plastic, other]).join(","), "true,true,false", "the parallel block and its plastic feeder go first")
  eq(restoresSupplyAll(build(0.6, 0.7, true), [parallel]).join(","), "false", "the provider is not flat out: no bottleneck")
  eq(restoresSupplyAll(build(0.97, 0.02, true), [parallel]).join(","), "false", "the consumer is not short")
  eq(restoresSupplyAll(build(0.97, 0.7, false), [parallel]).join(","), "false", "not in the science chain")
  const f = build(0.97, 0.7, true)
  addNode(f.graph, { id: "n200", role: "ac~2", kind: "module", lifecycle: "built" } as never)
  eq(restoresSupplyAll(f, [parallel]).join(","), "false", "a provider already built is not new supply")
  const failing = build(0.97, 0.7, true)
  ;(failing as unknown as { goals: unknown[] }).goals = [{ status: "failed", nodes: [{ role: "ac~2" }] }, { status: "failed", nodes: [{ role: "ac~2" }] }]
  eq(restoresSupplyAll(failing, [parallel, plastic]).join(","), "false,false", "failed twice (Codex review): it keeps its place in the queue")
})

const PG = (f: FactoryState, specs: GoalSpec[]): boolean[] => priorityGoals(f.graph, f.goals, specs)
test("B271 (acc2): the goals building the robot hub row and its own feeders, once their other inputs are built", () => {
  const g = newGraph()
  addNode(g, { id: "n1", role: "electronic-circuit*>stock:construction-robot", kind: "module", lifecycle: "built" } as never)
  addNode(g, { id: "n2", role: "iron-plate*>mall", kind: "module", lifecycle: "built" } as never)
  const f = { graph: g, goals: [] } as unknown as FactoryState
  const sp = (nodes: string[], edges: [string, string][]): GoalSpec => ({ kind: "production", nodes: nodes.map((role) => ({ role })), edges: edges.map(([from, to]) => ({ from, to })), techs: [] }) as unknown as GoalSpec
  const specs = [
    sp(["copper-plate>labs"], [["copper-ore>labs", "copper-plate>labs"]]),
    sp(["steel-plate>stock:construction-robot"], [["iron-plate*>mall", "steel-plate>stock:construction-robot"]]),
    sp(["stock:construction-robot"], [["steel-plate>stock:construction-robot", "stock:construction-robot"], ["electronic-circuit*>stock:construction-robot", "stock:construction-robot"]]),
    sp(["battery>stock:construction-robot"], [["sulfuric-acid>battery>stock:construction-robot", "battery>stock:construction-robot"]]),
  ]
  eq(PG(f, specs).join(","), "false,true,true,false", "the science goal no; the steel feeder and the row yes; the battery row waits for its unbuilt acid")
  const failed = { ...f, goals: [{ status: "failed", nodes: [{ role: "stock:construction-robot" }] }, { status: "done", deferred: true, nodes: [{ role: "stock:construction-robot" }] }] } as unknown as FactoryState
  eq(PG(failed, specs)[2], false, "a row that failed twice keeps its place in the order")
})

test("B298 (acc11 seed 3333): every stock row and its own feeders go first, not just the robots'", () => {
  const g = newGraph()
  addNode(g, { id: "n1", role: "iron-plate*>stock:battery", kind: "module", lifecycle: "built" } as never)
  addNode(g, { id: "n2", role: "copper-plate*>stock:battery", kind: "module", lifecycle: "built" } as never)
  const f = { graph: g, goals: [] } as unknown as FactoryState
  const sp = (nodes: string[], edges: [string, string][]): GoalSpec => ({ kind: "production", nodes: nodes.map((role) => ({ role })), edges: edges.map(([from, to]) => ({ from, to })), techs: [] }) as unknown as GoalSpec
  const specs = [
    sp(["advanced-circuit>chemical-science-pack*>labs"], [["copper-plate>labs", "advanced-circuit>chemical-science-pack*>labs"]]),
    sp(["stock:battery"], [["iron-plate*>stock:battery", "stock:battery"], ["copper-plate*>stock:battery", "stock:battery"]]),
    sp(["stock:storage-chest"], [["steel-plate>labs", "stock:storage-chest"]]),
  ]
  eq(PG(f, specs).join(","), "false,true,false", "the science row no; the battery stock row yes; a stock row fed by an unbuilt science node waits")
  // The chain under a stock row goes first too, from its first buildable layer: the battery row's acid comes from an
  // unbuilt sulfur row, whose water comes from a built pump.
  addNode(g, { id: "n3", role: "water>sulfur>chemical-science-pack*>labs", kind: "module", lifecycle: "built" } as never)
  const chain = [
    sp(["advanced-circuit>chemical-science-pack*>labs"], [["copper-plate>labs", "advanced-circuit>chemical-science-pack*>labs"]]),
    sp(["battery>stock:construction-robot"], [["sulfur>chemical-science-pack*>labs", "battery>stock:construction-robot"], ["iron-plate*>stock:battery", "battery>stock:construction-robot"]]),
    sp(["sulfur>chemical-science-pack*>labs"], [["water>sulfur>chemical-science-pack*>labs", "sulfur>chemical-science-pack*>labs"], ["sulfur>chemical-science-pack*>labs", "chemical-science-pack*>labs"]]),
    sp(["stock:construction-robot"], [["battery>stock:construction-robot", "stock:construction-robot"]]),
  ]
  eq(PG(f, chain).join(","), "false,false,true,false", "the unbuilt sulfur row under the battery row goes first (it may feed science too); the battery row waits for it")
})

test("B326 (Codex review): a generated stock row opened before robots keeps its place; once robots come it goes first", () => {
  const g = newGraph()
  addNode(g, { id: "n1", role: "iron-plate*>mall", kind: "module", lifecycle: "built" } as never)
  const f = { graph: g, goals: [] } as unknown as FactoryState
  const specs = [
    { kind: "production", nodes: [{ role: "stock:stone-furnace", generatedStock: true }], edges: [{ from: "iron-plate*>mall", to: "stock:stone-furnace" }], techs: [] },
    { kind: "production", nodes: [{ role: "stock:battery" }], edges: [{ from: "iron-plate*>mall", to: "stock:battery" }], techs: [] },
  ] as unknown as GoalSpec[]
  eq(PG(f, specs).join(","), "false,true", "no robots yet: the furnace mall row waits its turn; a supply stock row still goes first (B298)")
  const feeder = [{ kind: "production", nodes: [{ role: "stone-brick>stock:stone-furnace" }], edges: [{ from: "stone-brick>stock:stone-furnace", to: "stock:stone-furnace" }], techs: [] }] as unknown as GoalSpec[]
  addNode(g, { id: "n3", role: "stock:stone-furnace", kind: "sink", generatedStock: true, lifecycle: "built" } as never)
  eq(PG(f, feeder).join(","), "false", "nor does a feeder of a built generated row")
  addNode(g, { id: "n2", role: "stock:construction-robot", kind: "sink", generator: "robot-cell", lifecycle: "planned" } as never)
  eq(PG(f, specs).join(","), "true,true", "robots coming: generated rows serve construction (B205, D88)")
})

test("B285: an upgrade with open swap jobs and no progress for stallTicks is stuck", () => {
  const g = { createdTick: 100, plannedTick: 100, progressTick: undefined }
  eq(upgradeStalled(g, true, 100 + 999, 1000), false, "not yet")
  eq(upgradeStalled(g, true, 100 + 1000, 1000), true, "no progress for stallTicks")
  eq(upgradeStalled({ ...g, progressTick: 900 }, true, 1100, 1000), false, "a finished swap is progress")
  eq(upgradeStalled(g, false, 5000, 1000), false, "jobs through: the round count decides (stuckRound)")
})

test("B465: the modules only a field with no ground can feed wait with it; the rest of the goals go on", () => {
  const node = (role: string, item: string, generator = "chem-row") => ({ role, item, generator }) as never
  const edge = (from: string, to: string, toPort: string) => ({ role: `${from}=>${to}.${toPort}`, from, to, toPort }) as never
  const spec = (key: string, nodes: never[], edges: never[], kind = "production"): GoalSpec => ({ kind, key, nodes, edges, techs: [] }) as unknown as GoalSpec
  const graph = newGraph()
  addNode(graph, { id: "n1" as never, role: "water", kind: "module", item: "water", lifecycle: "built" } as never)
  addNode(graph, { id: "n2" as never, role: "field-a", kind: "module", item: "crude-oil", lifecycle: "built" } as never)
  const specs = [
    spec("raw", [node("field-b", "crude-oil", "pumpjack-field"), node("mine", "iron-ore", "mining-outpost")], []),
    spec("oil", [node("oil~2", "petroleum-gas", "oil-complex"), node("oil~3", "petroleum-gas", "oil-complex")], [
      edge("field-b", "oil~2", "in-crude-oil"), edge("water", "oil~2", "in-water"),
      edge("field-b", "oil~3", "in-crude-oil"), edge("field-a", "oil~3", "in-crude-oil"),
    ]),
    spec("chem", [node("plastic", "plastic-bar"), node("sulfur", "sulfur")], [
      edge("oil~2", "plastic", "in-gas"), edge("oil~3", "sulfur", "in-gas"), edge("oil~2", "sulfur", "in-gas"),
    ]),
    spec("parts", [node("red", "advanced-circuit")], [edge("plastic", "red", "in-plastic-bar")]),
  ]
  const search = (extra: object = {}) => ({ graph, explore: { resource: "crude-oil", kind: "production", since: 0, phase: "outpost", outposts: 0, ...extra } }) as unknown as FactoryState
  const r = trimUnsourced(search(), specs)
  eq(r.held.join(","), "oil~2,plastic,red", "the complex and what only it feeds")
  eq(r.specs.map((s) => `${s.key}:${s.nodes.map((n) => n.role).join("+")}:${s.edges.length}`).join(" "), "raw:field-b+mine:0 oil:oil~3:2 chem:sulfur:1", "the field's goal stays, the emptied goal goes")
  eq(specs[1].nodes.length, 2, "the design's own goals are not changed")
  eq(trimUnsourced(search({ ahead: true }), specs).held.length, 0, "a search started ahead holds nothing")
  const mall = [spec("mall", [node("mine", "iron-ore", "mining-outpost")], [], "mall"), spec("metals", [node("smelt", "iron-plate")], [edge("mine", "smelt", "in-ore")])]
  eq(trimUnsourced(search({ resource: "iron-ore", kind: "mall" }), mall).held.join(","), "smelt", "a production module behind another kind's held source")
  eq(trimUnsourced(search({ resource: "iron-ore" }), mall).held.length, 0, "a source the search does not hold still plans")
  eq(trimUnsourced(search({ resource: "coal" }), specs).held.length, 0, "no new source of it is wanted")
  eq(trimUnsourced(search({ resource: "coal" }), specs).wanted, false, "B521: and says so")
  eq(r.wanted, true, "B521: the crude is wanted")
  eq(trimUnsourced({ graph } as unknown as FactoryState, specs).held.length, 0, "no search")
  const fuel = [spec("raw", [node("coal", "coal", "mining-outpost")], []), spec("metals", [node("smelt", "iron-plate")], [edge("coal", "smelt", "in-fuel")])]
  eq(trimUnsourced(search({ resource: "coal" }), fuel).held.length, 0, "fuel can be brought by hand")
})

test("B442: a goal goes on without the connections another goal's unbuilt route blocks", () => {
  const plate = { role: "n84=>n49", from: "smelt~8", to: "circuits" }
  const ore = { role: "n185=>n77", from: "mine~5", to: "smelt~3" }
  const g = { kind: "production", nodes: [], edges: [plate, ore], techs: [] } as unknown as GoalSpec
  eq((withoutBusyEdges(g, { [plate.role]: true }) ?? []).map((e) => e.role).join(), "n185=>n77", "the ore link goes ahead")
  eq(withoutBusyEdges(g, { [plate.role]: true, [ore.role]: true }) === undefined, true, "nothing left: it waits")
  eq(withoutBusyEdges(g, {}) === undefined, true, "nothing blocked: nothing to leave out")
  const made = { kind: "production", nodes: [{ role: "circuits" }], edges: [plate, ore] } as unknown as GoalSpec
  eq(withoutBusyEdges(made, { [plate.role]: true }) === undefined, true, "a new module waits for its input")
  const none = { why: [undefined], late: [{}] }
  const [t, rest] = splitLate([g], none, { "smelt~8": "g165" })
  eq(t.edges.map((e) => e.role).join(), "n185=>n77", "a goal not started yet leaves a held provider's link out")
  eq(heldBy(t, { "smelt~8": "g165" }) ?? "-", "-", "and is not held")
  eq(`${rest.edges.map((e) => e.role).join()} ${heldBy(rest, { "smelt~8": "g165" }) ?? "-"}`, "n84=>n49 smelt~8's sealed output moves after goal g165 (B291)", "the link left out waits as a goal of its own")
  eq(g.edges.length, 2, "the design keeps both")
  const grow = { kind: "grow", nodes: [], edges: [plate, ore], techs: [] } as unknown as GoalSpec
  eq(splitLate([grow], none, { "smelt~8": "g165" })[0].edges.length, 2, "a growth is left alone")
})

test("P122: a row waits until its supplier, and what feeds that, can carry it", () => {
  const r = (item: string, perSecond: number) => ({ item, perSecond })
  const g = newGraph()
  const put = (id: string, role: string, item: string, out: number, input?: string) => addNode(g, { id, role, item, kind: "module", lifecycle: "built", capacity: { inputs: input !== undefined ? [r(input, out)] : [], outputs: [r(item, out)] }, planned: { inputs: [], outputs: [] } } as never)
  const mine = put("n1", "mine", "copper-ore", 3)
  const smelt = put("n2", "smelt", "copper-plate", 5, "copper-ore")
  put("n3", "old", "x", 1)
  addEdge(g, { id: "e1", role: "mine=>smelt.in", kind: "belt", item: "copper-ore", from: "n1", to: "n2", plannedRate: 1.85 } as never)
  addEdge(g, { id: "e2", role: "smelt=>old.in", kind: "belt", item: "copper-plate", from: "n2", to: "n3", plannedRate: 1.85 } as never)
  const f = { graph: g, goals: [] as unknown[] } as unknown as FactoryState
  const row = (to: string, rate: number, from = "smelt", item = from === "smelt" ? "copper-plate" : "copper-ore") => ({ kind: "production", nodes: [{ role: to }], edges: [{ from, to, rate, item }], techs: [] }) as unknown as GoalSpec
  const grow = (role: string, node: string) => ({ kind: "grow", nodes: [], edges: [], techs: [], growth: { role, node, units: 1, have: 1, need: 9 } }) as unknown as GoalSpec
  const why = (specs: GoalSpec[], fails = 0) => growthFirst(f, specs, () => fails, 3).why
  const specs = [row("a", 1), row("b", 2.6), grow("smelt", "n2")]
  eq(why(specs)[0] ?? "-", "-", "2.85/s of the 3/s its ore allows: fits")
  eq(why(specs)[1] ?? "-", "smelt grows first (P122)", "4.45/s: below the smelter's 5/s, but its mine gives 3")
  addEdge(g, { id: "e3", role: "mine=>smelt.in2", kind: "belt", item: "copper-ore", from: "n1", to: "n2", plannedRate: 0 } as never)
  eq(why(specs)[1] ?? "-", "smelt grows first (P122)", "two belts from one mine carry no more than it makes")
  eq(why([row("b", 2.6), grow("mine", "n1")])[0] ?? "-", "smelt grows first (P122)", "the mine's growth is waited for too")
  eq(why([row("b", 2.6), row("smelt", 5, "mine~2")])[0] ?? "-", "smelt grows first (P122)", "so is a new mine's belt into the smelter")
  eq(why([row("b", 2.6)])[0] ?? "-", "-", "nothing pending would help: it does not wait")
  eq(why(specs, 3)[1] ?? "-", "-", "a growth that keeps failing is not waited for")
  // P136: what the crew takes is booked like a belt.
  g.nodes["n2"].crew = 0.3
  eq(why(specs)[0] ?? "-", "smelt grows first (P122)", "3.15/s with the crew's 0.3")
  g.nodes["n2"].crew = undefined
  const repair = growthFirst(f, specs, () => 0, 3, undefined, undefined, [false, true, false])
  eq(`${repair.why[1]} ${repair.restoring.join(",")}`, "smelt grows first (P122) false,true,true", "B571: a supply repair waits too, and the growth has its turn")
  const ranked = growthFirst(f, specs, () => 0, 3, [0.1, 0.8, 0]).limits!
  eq(ranked.join(","), "0.1,0.8,0.8", "the growth takes the waiting row's rank")
  addEdge(g, { id: "e4", role: "smelt=>old.in2", kind: "belt", item: "slag", from: "n2", to: "n3", plannedRate: 9 } as never)
  eq(why(specs)[0] ?? "-", "-", "another product's belt books none of its plates")
  // The row waits for a new belt into the smelter, whose goal waits for the growth of the mine it comes from.
  const chain = growthFirst(f, [row("b", 2.6), row("smelt", 9, "mine"), grow("mine", "n1")], () => 0, 3, [0.7, 0.2, 0])
  eq(chain.limits!.join(","), "0.7,0.7,0.7", "the rank passes down the chain")
  const net = growthFirst(f, [row("b", 2.6), row("smelt", 9, "mine"), grow("mine", "n1"), grow("other", "n3")], () => 0, 3, undefined, [true, false, false, false])
  eq(net.priority.join(","), "true,true,true,false", "what a robot row waits for takes the robots' place, down the chain, ranked or not")
  eq(net.why[0] ?? "-", "smelt grows first (P122)", "B571: and it waits itself")
  const port = growthFirst(f, [row("cable", 2.6), grow("smelt", "n2"), row("stock:roboport", 1, "cable")], () => 0, 3)
  eq(`${port.why[0] ?? "-"} ${port.priority.join(",")}`, "smelt grows first (P122) true,true,false", "so does a row that only feeds the roboports, whatever else it lacks (B553)")
  eq(why([row("b>stock:pipe", 2.6), grow("smelt", "n2")])[0] ?? "-", "smelt grows first (P122)", "other stock rows wait")
  eq(growthFirst(f, specs, () => 0, 3, undefined, [true, false, false]).priority.join(","), "true,false,false", "a robot row that does not wait passes nothing on")
  // Two goals that feed each other's supplier: neither waits.
  const loop = [row("mine", 9), row("smelt", 9, "mine")]
  eq(why(loop)[0] ?? "-", "-", "no deadlock")
  eq(why(loop)[1] ?? "-", "-", "no deadlock")
  // The growth has started: its capacity counts at once, the row still waits for the machines.
  smelt.capacity.outputs[0].perSecond = 10
  mine.capacity.outputs[0].perSecond = 20
  smelt.lifecycle = "building"
  ;(f.goals as unknown[]).push({ id: "g1", kind: "grow", status: "building", growth: { node: "n2", units: 1 } })
  eq(why([row("b", 2.6)])[0] ?? "-", "smelt grows first (P122)", "growing: wait")
  ;(f.goals as unknown[]).pop()
  smelt.lifecycle = "built"
  eq(why([row("b", 2.6)])[0] ?? "-", "-", "grown: go")
})

test("B627: a late supplier holds only the rows that use it", () => {
  const node = (role: string, techs: string[] = [], crew?: number) => ({ role, crew, def: { requiresTech: techs } })
  const edge = (from: string, to: string) => ({ role: `${from}=>${to}`, from, to, toPort: "in", item: from, rate: 1 })
  // 7718665: acid (a built row that must grow) feeds only the processing units; `circuit` is new and feeds both rows.
  const parts = {
    kind: "production", techs: ["cpu-tech", "undergrounds"],
    nodes: [node("cpu", ["cpu-tech"]), node("blue"), node("circuit"), node("steel-chest"), node("chest")],
    edges: [edge("acid", "cpu"), edge("circuit", "cpu"), edge("circuit", "blue"), edge("engine", "blue"), edge("steel", "steel-chest"), edge("steel-chest", "chest"), edge("blue", "labs")],
  } as unknown as GoalSpec
  const first = (late: string[]) => ({ why: [late.length > 0 ? "x grows first (P122)" : undefined], late: [Object.fromEntries(late.map((r) => [r, true])) as Record<string, boolean>] })
  const show = (specs: GoalSpec[]): string => specs.map((s) => `${s.split ?? "whole"}: ${s.nodes.map((n) => n.role).join()} | ${s.edges.map((e) => e.role).join()} | ${s.techs.join()}`).join(" / ")
  eq(show(splitLate([parts], first(["acid"]), {})),
    "ready: blue,circuit,steel-chest,chest | circuit=>blue,engine=>blue,steel=>steel-chest,steel-chest=>chest,blue=>labs | undergrounds / rest: cpu | acid=>cpu,circuit=>cpu | cpu-tech,undergrounds",
    "the blue row goes on with the circuits both use")
  eq(splitLate([parts], first(["steel"]), {})[1].nodes.map((n) => n.role).join(), "steel-chest,chest", "what a waiting row feeds waits too")
  eq(splitLate([parts], first(["acid", "engine"]), {})[1].nodes.map((n) => n.role).join(), "cpu,blue,circuit", "a new supplier waits when all it feeds does")
  const stocked = { ...parts, nodes: parts.nodes.map((n) => (n.role === "circuit" ? { ...n, crew: 0.1 } : n)) } as GoalSpec
  eq(splitLate([stocked], first(["acid", "engine"]), {})[1].nodes.map((n) => n.role).join(), "cpu,blue", "not one the crew takes from")
  eq(show(splitLate([parts], first([]), {})).startsWith("whole"), true, "nothing late: one goal")
  eq(splitLate([parts], first(["acid", "engine", "steel"]), {}).length, 1, "all of it late: one goal")
  eq(splitLate([parts], first(["acid"]), {}, { circuit: "cpu" })[0].nodes.map((n) => n.role).join(), "steel-chest,chest", "B233: a provider planned with its consumer waits with it")
  eq(splitLate([{ ...parts, kind: "power" }], first(["acid"]), {}).length, 1, "a power plant is not parted")
  eq(parts.nodes.length, 5, "the design keeps all")
})

test("B627: the ready part of a goal does not wait for the other part", () => {
  const r = (item: string, perSecond: number) => ({ item, perSecond })
  const g = newGraph()
  const put = (id: string, role: string, item: string, out: number) => addNode(g, { id, role, item, kind: "module", lifecycle: "built", capacity: { inputs: [], outputs: [r(item, out)] }, planned: { inputs: [], outputs: [] } } as never)
  put("n1", "acid", "acid", 1)
  put("n2", "plate", "plate", 1)
  const f = { graph: g, goals: [] as unknown[] } as unknown as FactoryState
  const node = (role: string) => ({ role, def: { requiresTech: [] } })
  const e = (from: string, to: string, rate: number, item = from) => ({ role: `${from}=>${to}`, from, to, rate, item })
  // The plate row is overbooked too, and only a belt of the waiting part would help it.
  const spec = { kind: "production", techs: [], nodes: [node("cpu"), node("blue")], edges: [e("acid", "cpu", 5), e("cpu", "plate", 1), e("plate", "blue", 5)] } as unknown as GoalSpec
  const grow = { kind: "grow", nodes: [], edges: [], techs: [], growth: { role: "acid", node: "n1", units: 1, have: 1, need: 5 } } as unknown as GoalSpec
  const specs = [spec, grow]
  const split = splitLate(specs, growthFirst(f, specs, () => 0, 3), {})
  eq(split.map((s) => s.split ?? s.kind).join(), "ready,rest,grow", "in two")
  const why = growthFirst(f, split, () => 0, 3).why
  eq(`${why[0] ?? "-"},${why[1] ?? "-"},${why[2] ?? "-"}`, "-,acid grows first (P122),-", "only the rest waits")
})

test("B659: a producer feeds something while a built belt of it reaches a built module, or the crew takes from it", () => {
  const g = newGraph()
  const put = (id: string, lifecycle: string) => addNode(g, { id, role: id, item: "gas", kind: "module", lifecycle } as never)
  put("oil", "built")
  put("plastic", "building")
  eq(feedsBuilt(g, "oil"), false, "nothing connected: it may move")
  const e = addEdge(g, { id: "e1", role: "oil=>plastic.in", kind: "belt", item: "gas", from: "oil", to: "plastic", plannedRate: 1 } as never)
  eq(feedsBuilt(g, "oil"), false, "its consumer and the pipe still being built")
  g.nodes["plastic"].lifecycle = "built"
  eq(feedsBuilt(g, "oil"), false, "no pipe yet")
  e.builtTick = 10
  eq(feedsBuilt(g, "oil"), true, "a working consumer")
  g.nodes["plastic"].lifecycle = "building"
  eq(feedsBuilt(g, "oil"), false, "a consumer not built yet")
  g.nodes["plastic"].builtTick = 5
  eq(feedsBuilt(g, "oil"), true, "one that runs while it grows")
  eq(feedsBuilt(g, "plastic"), false, "what it is fed by does not count")
  g.nodes["plastic"].crew = 0.1
  eq(feedsBuilt(g, "plastic"), true, "the crew's chest does")
})

test("B291: a sealed provider's hold lasts while its goal builds, at most twice stall-ticks", () => {
  const f = { goals: [goal("building", { id: "g141" } as Partial<FactoryGoal>)], sealHolds: { "plastic-bar>x": { goal: "g141", tick: 1000 } } } as unknown as FactoryState
  eq(sealHeld(f, 1000 + 500, 600)["plastic-bar>x"] ?? "-", "g141", "held while g141 builds")
  const spec = { kind: "production", edges: [{ from: "plastic-bar>x", to: "advanced-circuit>x" }] } as unknown as GoalSpec
  eq(heldBy(spec, sealHeld(f, 1500, 600)) ?? "-", "plastic-bar>x's sealed output moves after goal g141 (B291)", "its consumer's goal waits")
  eq(heldBy({ kind: "grow", edges: spec.edges } as unknown as GoalSpec, { "plastic-bar>x": "g141" }) ?? "-", "-", "a growth does not")
  eq(heldBy({ kind: "power", edges: spec.edges } as unknown as GoalSpec, { "plastic-bar>x": "g141" }) ?? "-", "plastic-bar>x's sealed output moves after goal g141 (B291)", "B323: a power goal waits too")
  eq(sealHeld(f, 1000 + 1200, 600)["plastic-bar>x"] ?? "-", "-", "dropped after twice stall-ticks")
  eq(f.sealHolds?.["plastic-bar>x"] === undefined, true, "and forgotten")
  // B577: a walled-in input holds the goals that would feed that port, and only those.
  const into = (toPort: string): GoalSpec => ({ kind: "production", nodes: [], edges: [{ role: `p=>c.${toPort}`, from: "p", to: "c", toPort }, { role: "p=>d.in", from: "p", to: "d", toPort: "in" }] }) as unknown as GoalSpec
  eq(heldBy(into("in-ore"), { "c.in-ore": "g141" }) ?? "-", "c's walled-in in-ore moves after goal g141 (B577)", "its feeder's goal waits")
  eq(heldBy(into("in-fuel"), { "c.in-ore": "g141" }) ?? "-", "-", "another port of it does not")
  // B585: a goal whose plan failed is asked with its failed connections only: a held one that did route is no reason to wait.
  const failed = (role: string): GoalSpec => { const g = into("in-ore"); return { ...g, edges: g.edges.filter((e) => e.role === role) } }
  eq(heldBy(failed("p=>c.in-ore"), { "c.in-ore": "g141" }) ?? "-", "c's walled-in in-ore moves after goal g141 (B577)", "the held connection failed: wait")
  eq(heldBy(failed("p=>d.in"), { "c.in-ore": "g141" }) ?? "-", "-", "another failed: try again")
  const held = { sealHolds: { c: { goal: "g1", tick: 1 }, "c.in-ore": { goal: "g1", tick: 1 }, "c~2.in-ore": { goal: "g1", tick: 1 } } } as unknown as FactoryState
  dropHolds(held, "c")
  eq(Object.keys(held.sealHolds!).join(), "c~2.in-ore", "a module that moved is held no longer, its parallel is")
  const done = { goals: [goal("done", { id: "g141" } as Partial<FactoryGoal>)], sealHolds: { "plastic-bar>x": { goal: "g141", tick: 1000 } } } as unknown as FactoryState
  eq(sealHeld(done, 1100, 600)["plastic-bar>x"] ?? "-", "-", "dropped once g141 is built")
})

test("P78 (user, 2026-12-21): a growth of a flat-out producer whose consumer lacks its item goes ahead, below power", () => {
  const at = (working: number, lacks: number, build = 90, consumer = "built", power = 100): number => {
    const g = newGraph()
    addNode(g, { id: "n1", role: "steel", kind: "module", lifecycle: "building", measured: { states: { working }, missing: {} } } as never)
    addNode(g, { id: "n2", role: "engines", kind: "module", lifecycle: consumer, measured: { states: {}, missing: { steel: lacks, gear: 1 } } } as never)
    addEdge(g, { id: "e1", role: "steel=>engines.in-steel", kind: "belt", item: "steel", from: "n1", to: "n2", toPort: "in-steel" } as never)
    return growthPriority({ graph: g }, "n1", build, power)
  }
  eq(at(1, 0.6), 95, "fx10 seed 11's steel column: ahead of other builds, below power")
  eq(at(0.5, 0.6), 90, "a producer with capacity to spare")
  eq(at(1, 0), 90, "a consumer that lacks another item only")
  eq(at(1, 0.6, 90, "building"), 90, "a consumer still being built")
  eq(at(1, 0.6, 97), 99, "never at power's priority")
  eq(at(1, 0.6, 120), 120, "a build priority set above power's is not lowered")
})

test("B598: growing a module by units or by an upgrade has one priority: P78's, how far it limits science, or power's", () => {
  const EVEN = { working: 0, starved: 0, blocked: 0, unpowered: 0, unfuelled: 0, idle: 0 }
  const at = (role: string, working: number, score: number): number => {
    const g = newGraph()
    const n = addNode(g, { id: "n1", role, kind: "module", item: "steel", capacity: { inputs: [], outputs: [{ item: "steel", perSecond: 1 }] }, lifecycle: "built", measured: { states: { ...EVEN, working }, outputs: [{ item: "steel", perSecond: working }], missing: {} } } as never)
    addNode(g, { id: "n2", role: "engines", kind: "module", lifecycle: "built", capacity: { inputs: [], outputs: [] }, measured: { states: {}, outputs: [], missing: { steel: 0.6 } } } as never)
    addEdge(g, { id: "e1", role: "steel=>engines.in-steel", kind: "belt", item: "steel", from: "n1", to: "n2", toPort: "in-steel" } as never)
    const f = { graph: g, limits: [{ tick: 0, own: { [role]: score }, need: {}, gap: {} }] } as unknown as FactoryState
    return growJobPriority(f, n, { factoryBuildPriority: 90, powerFirstShare: 0 })
  }
  eq(at("steel", 1, 0), 95, "flat out, its consumer short: ahead of other builds")
  eq(at("steel", 0.5, 0), 90, "one with capacity to spare waits its turn")
  eq(at("steel", 0.5, 1), 94, "or by how far it limits science")
  eq(at("coal>power", 1, 0), 100, "power's fuel keeps power's own")
})

test("P80: a hurried build raises its open jobs, belt swaps too; finished ones are left alone", () => {
  const jobs: Record<number, { status: string; priority: number }> = { 1: { status: "open", priority: 90 }, 2: { status: "open", priority: 90 }, 3: { status: "done", priority: 90 } }
  eq(hurryGoal(jobs, {}, 95, { priority: 90, placeJobs: [1], upgradeJobs: [2, 3] }), 2)
  eq(jobs[1].priority, 95)
  eq(jobs[2].priority, 95)
  eq(jobs[3].priority, 90)
})

test("B569: a goal's jobs include its replacement poles, what they wait for, tap swaps and a reroute's pick-ups", () => {
  const build = { clearJobs: [1], placeJobs: [2], poleJobs: [3], upgradeJobs: [4], poleWait: { blockers: [5] }, tapSwaps: { 77: 6 } }
  const g = { growBuild: { clearJobs: [7], placeJobs: [], poleJobs: [8], poleWait: { specs: [], blockers: [9] } }, rework: { clearJobs: [10], add: [] } } as unknown as FactoryGoal
  eq(goalJobs(g, build).sort((a, b) => a - b).join(","), "1,2,3,4,5,6,7,8,9,10")
  eq(goalJobs({} as FactoryGoal, undefined).length, 0, "a goal still being planned has none")
})

test("B566: work goes by what it serves: power's pieces first while power is short, whoever places or picks them up", () => {
  const f = (mw: number): FactoryState => {
    const g = newGraph()
    const base = { lifecycle: "built", status: "ok", createdTick: 0, powerW: 0 }
    addNode(g, { ...base, id: "steam", role: "power", kind: "power", capacity: { inputs: [], outputs: [{ item: "electricity", perSecond: 20e6 }] }, measured: { outputs: [{ item: "electricity", perSecond: mw * 1e6 }], states: {} } } as never)
    addNode(g, { ...base, id: "gears", role: "gears", kind: "module", capacity: { inputs: [], outputs: [] } } as never)
    const rect = (x: number): object => ({ x, y: 0, w: 4, h: 4 })
    const routes = { coal: { to: { module: "steam" } }, iron: { to: { module: "gears" } }, trunk: { to: { module: "gears" } }, tap: { to: { module: "steam" }, tapOf: "trunk" } }
    return { goals: [], graph: g, layout: { modules: [{ id: "steam", rect: rect(0) }, { id: "gears", rect: rect(10) }], routes, routeOrder: ["coal", "iron", "trunk", "tap"], routeOcc: { [tkey(9, 1)]: "trunk", [tkey(6, 1)]: "coal", [tkey(8, 1)]: "iron" } } } as unknown as FactoryState
  }
  const at = (mw: number, x: number, other = 90): number => piecePriority(f(mw), x + 0.5, 1.5, 0.8, 100, other)
  eq([1, 6, 11, 8, 30].map((x) => at(19, x)).join(" "), "100 100 90 90 90", "short: the steam block and its coal belt; not the gears, their belt, or open ground")
  eq([1, 6, 11, 8, 30].map((x) => at(5, x)).join(" "), "90 90 90 90 90", "enough power: plain builds")
  eq(at(19, 9), 100, "a shared belt that a tap takes power's coal from")
  eq(at(5, 1, 95), 95, "never below what it would have had")
  eq(piecePriority(undefined, 1, 1, 0.8, 100, 90), 90, "no factory yet")
  const s = f(19)
  eq(servingPriority(s, s.graph.nodes["steam" as never], "power", 0.8, 100, 95), 100)
  eq(servingPriority(s, s.graph.nodes["gears" as never], "gears", 0.8, 100, 95), 95)
})

test("P105: power builds go first only while power is short (ch10fixb seed 11: 15.7 of 27 MW used)", () => {
  const plant = (mw: number): Record<string, unknown> => ({ id: "n1", role: "power", kind: "power", lifecycle: "built", capacity: { inputs: [], outputs: [{ item: "electricity", perSecond: 27e6 }] }, measured: { outputs: [{ item: "electricity", perSecond: mw * 1e6 }], states: {} } })
  const row = (lowPower: number): Record<string, unknown> => ({ id: "n2", role: "smelt", kind: "production", lifecycle: "built", capacity: { inputs: [], outputs: [] }, measured: { outputs: [], states: { unpowered: 0.5 }, lowPower } })
  const f = (mw: number, unpowered: number, goals: unknown[] = []): FactoryState => ({ goals, graph: { nodes: { n1: plant(mw), n2: row(unpowered) }, nodeOrder: ["n1", "n2"], edges: {}, edgeOrder: [] } }) as unknown as FactoryState
  eq(powerPriority(f(15.7, 0), 0.8, 90, 100), 90, "0.58 in use: a plain build")
  eq(powerPriority(f(22, 0), 0.8, 90, 100), 100, "0.81 in use: first")
  eq(powerPriority(f(5, 0.5), 0.8, 90, 100), 100, "the machines get too little power: first")
  eq(powerPriority(f(5, 0), 0.8, 90, 100), 90, "B642: half a module's machines without a pole: no reason for more plants")
  const dry = f(5, 0)
  dry.graph.nodes["n1" as never].measured!.states = { working: 0.2, starved: 0, blocked: 0, unpowered: 0, unfuelled: 0.8, idle: 0 }
  eq(powerPriority(dry, 0.8, 90, 100), 100, "four fifths of the plant without fuel: it gives nearly all it can")
  eq(powerPriority(f(5, 0), 0, 90, 100), 100, "off: always first")
  eq(powerShort({ graph: { nodes: {}, nodeOrder: [], edges: {}, edgeOrder: [] } } as never, 0.8), true, "no plant yet: first")
  const jobs = { 1: { status: "open", priority: 90 }, 2: { status: "done", priority: 90 }, 3: { status: "open", priority: 150 } } as Record<number, { status: string; priority: number }>
  const build = { priority: 90, placeJobs: [1, 2, 3] }
  const g = goal("building", { kind: "power", plan: "p1" as never })
  eq(raisePower(f(15.7, 0, [g]), 0.8, jobs, 90, 100, () => build), 0, "not short: nothing raised")
  eq(raisePower(f(25, 0, [g]), 0.8, jobs, 90, 100, () => build), 1, "short: the open job goes first")
  eq(jobs[1].priority, 100, "raised")
  eq(jobs[3].priority, 150, "a pole keeps its place")
  eq(build.priority, 100, "and the jobs still to be made")
  eq(g.hurried, undefined, "the goal is not marked as hurried")
  // B642: nothing put them back before: 636 solar panels and accumulators still went first three hours later.
  eq(raisePower(f(15.7, 0, [g]), 0.8, jobs, 90, 100, () => build), -1, "enough again: the open job goes back")
  eq(`${jobs[1].priority} ${jobs[3].priority} ${build.priority}`, "90 150 90", "a pole keeps its place; the jobs still to be made too")
})

test("P153: a growth started before its consumer was short goes ahead once it is, also while both are being grown (seed 222)", () => {
  const g = newGraph()
  const states = (working: number): Record<string, number> => ({ working, starved: 1 - working, blocked: 0, unpowered: 0, unfuelled: 0, idle: 0 })
  const row = (id: string, role: string, item: string, working: number, missing: Record<string, number>, builtTick?: number): void => {
    addNode(g, { id, role, item, kind: "module", lifecycle: "building", builtTick, capacity: { inputs: [], outputs: [{ item, perSecond: 1 }] }, measured: { states: states(working), outputs: [{ item, perSecond: working * 0.3 }], missing } } as never)
  }
  row("n1", "engines", "engine-unit", 1, {}, 10)
  row("n2", "blue", "chemical-science-pack", 1, {}, 10)
  addEdge(g, { id: "e1", role: "engines=>blue.in", kind: "belt", item: "engine-unit", from: "n1", to: "n2", toPort: "in" } as never)
  const jobs = { 1: { status: "open", priority: 90 }, 2: { status: "done", priority: 90 }, 3: { status: "open", priority: 99 }, 4: { status: "open", priority: 90 } } as Record<number, { status: string; priority: number }>
  const grow = goal("building", { id: "g1" as never, kind: "grow", growth: { node: "n1", units: 1 }, growBuild: { phase: "place", priority: 90, placeJobs: [1, 2, 3], clearJobs: [] } as never })
  const mine = goal("building", { id: "g2" as never, kind: "production", plan: "p2" as never, nodes: [{ role: "ore" }] as never, edges: [] })
  const f = { graph: g, goals: [grow, mine], limits: [] } as unknown as FactoryState
  const build = { priority: 90, placeJobs: [4] }
  const now = (specs: GoalSpec[] = []): string => raiseBuilds(f, specs, jobs, { factoryBuildPriority: 90, powerFirstShare: 0.8 }, () => build).map((r) => `${r.id}:${r.priority}:${r.jobs}`).join(" ")
  eq(now(), "", "nobody lacks engines yet")
  g.nodes["n2" as never].measured!.missing = { "engine-unit": 0.5 }
  eq(now(), "g1:95:1", "the blue row does now: the open job goes first")
  eq(`${jobs[1].priority} ${jobs[3].priority} ${grow.growBuild!.priority}`, "95 99 95", "a higher one keeps its place; later jobs go first too")
  g.nodes["n2" as never].measured!.missing = {}
  eq(now(), "", "never lowered")
  f.limits = [{ tick: 0, own: {}, need: { "blue|plates": 1 }, gap: {} }]
  const specs = [{ kind: "production", nodes: [{ role: "smelter" }], edges: [{ from: "ore", to: "smelter", item: "iron-ore" }, { from: "smelter", to: "blue", item: "plates" }], techs: [] }] as unknown as GoalSpec[]
  eq(now(specs), "g2:94:1", "a mine counts for the smelter still waiting to start")
})

run("goal-holds")
