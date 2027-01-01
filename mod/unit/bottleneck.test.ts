import { addEdge, addNode, LogicalGraph, newGraph } from "../src/planner/logical"
import { byLimit, limitOf, limitPriority, limitScores, LIMIT_READ_TICKS, partBonus, readLimits, trackLimits } from "../src/strategy/bottleneck"
import type { GoalSpec } from "../src/strategy/design"
import type { FactoryState } from "../src/strategy/factory-state"
import { GoalSelectionSpec, GoalSelectionState, selectGoals } from "../src/strategy/goal-selection"
import { goalPriority } from "../src/strategy/goal-holds"
import { eq, ok, run, test } from "./harness"

function node(g: LogicalGraph, id: string, role: string, item: string, made: number, cap: number, states: Record<string, number>, missing: Record<string, number> = {}): void {
  addNode(g, { id, role, item, kind: "module", lifecycle: "built", capacity: { inputs: [], outputs: [{ item, perSecond: cap }] }, planned: { inputs: [], outputs: [] }, measured: { outputs: [{ item, perSecond: made }], states, missing } } as never)
}
function edge(g: LogicalGraph, from: string, to: string, item: string): void {
  addEdge(g, { id: `${from}-${to}`, role: `${from}=>${to}`, kind: "belt", item, from, to, toPort: "in" } as never)
}

/** `rr68` seed 4819313 at 9 h: science waits for engines, engines for plates of a small smelter; a big one is backed up. */
function starved(): LogicalGraph {
  const g = newGraph()
  node(g, "sci", "blue", "chemical-science-pack", 0, 0.5, { working: 0.1, starved: 0.9 }, { "engine-unit": 0.8 })
  node(g, "eng", "engines", "engine-unit", 0.05, 0.2, { working: 0.4, starved: 0.4 }, { "iron-plate": 0.4 })
  node(g, "small", "plates", "iron-plate", 0.9, 1.25, { working: 0.8, starved: 0.2 }, { "iron-ore": 0.2 })
  node(g, "big", "plates~2", "iron-plate", 2, 15, { working: 0.1, blocked: 0.9 })
  node(g, "ore", "ore", "iron-ore", 1, 1, { working: 1 })
  node(g, "chest", "stock:lab", "lab", 0.1, 0.1, { working: 1 })
  edge(g, "eng", "sci", "engine-unit")
  edge(g, "small", "eng", "iron-plate")
  edge(g, "big", "eng", "iron-plate")
  edge(g, "ore", "small", "iron-ore")
  edge(g, "small", "chest", "iron-plate")
  // A loop must end.
  edge(g, "sci", "small", "iron-ore")
  return g
}
const TARGET = [{ item: "chemical-science-pack", perMinute: 30 }]
const close = (a: number, b: number, why: string): void => ok(math.abs(a - b) < 1e-6, `${why}: ${a}, not ${b}`)

test("P94: what limits science is found by following what the machines lack (rr68 seed 4819313)", () => {
  const r = readLimits(starved(), TARGET, 0)
  close(r.gap["chemical-science-pack"], 1, "no blue science yet")
  close(r.own.engines, 0.8 * 0.4, "engines")
  close(r.own.plates, 0.8 * 0.4 * 0.8, "the small smelter")
  close(r.own.ore, 0.8 * 0.4 * 0.2, "its ore")
  close(r.own["plates~2"], 0.8 * 0.4 * 0.1 * 0.1, "a backed-up smelter is not the limit")
  eq(r.own["stock:lab"], undefined, "a stock row holds no science back")
  close(r.need["engines|iron-plate"], 0.32, "more plates for the engines")
})

test("P94: at the target nothing limits; worn-out drills count as the mine's own limit", () => {
  const g = newGraph()
  node(g, "sci", "blue", "chemical-science-pack", 0.6, 0.6, { working: 1 })
  eq(readLimits(g, TARGET, 0).own.blue, undefined)
  const h = newGraph()
  node(h, "sci", "blue", "chemical-science-pack", 0, 0.5, { starved: 1 }, { "iron-ore": 1 })
  node(h, "mine", "mine", "iron-ore", 0.1, 1, { working: 0.1, starved: 0.9 }, { depleted: 0.9 })
  edge(h, "mine", "sci", "iron-ore")
  close(readLimits(h, TARGET, 0).own.mine, 0.9, "worn out")
})

test("P94: readings are taken every 10 game-min and averaged over three", () => {
  const f = { graph: starved(), goals: [] } as unknown as FactoryState
  trackLimits(f, TARGET, 0)
  trackLimits(f, TARGET, LIMIT_READ_TICKS - 1)
  eq(f.limits!.length, 1, "not due yet")
  f.graph.nodes.eng.measured!.missing = {}
  trackLimits(f, TARGET, LIMIT_READ_TICKS)
  close(limitOf(f, "plates"), 0.256 / 2, "mean of two")
  trackLimits(f, TARGET, 2 * LIMIT_READ_TICKS)
  trackLimits(f, TARGET, 3 * LIMIT_READ_TICKS)
  eq(f.limits!.length, 3)
  close(limitOf(f, "plates"), 0, "the first reading is gone")
})

test("P94: a goal counts as much as the consumer that needs it, through modules still to be built", () => {
  const f = { graph: starved(), goals: [] } as unknown as FactoryState
  trackLimits(f, TARGET, 0)
  const spec = (roles: string[], edges: [string, string, string][]): GoalSpec => ({ kind: "production", nodes: roles.map((role) => ({ role })), edges: edges.map(([from, to, item]) => ({ from, to, item })), techs: [] }) as unknown as GoalSpec
  const s = limitScores(f, [
    spec(["battery"], [["battery", "stock:lab", "battery"]]),
    spec(["new-ore"], [["new-ore", "new-plates", "iron-ore"]]),
    spec(["new-plates"], [["new-plates", "engines", "iron-plate"]]),
    { kind: "grow", nodes: [], edges: [], techs: [], growth: { role: "plates" } } as unknown as GoalSpec,
  ])
  eq(s[0], 0, "nothing for science")
  close(s[1], 0.32, "the ore of a smelter still to be built counts as much as the smelter")
  close(s[2], 0.32, "plates for the engines")
  close(s[3], 0.256, "the growth")
  const fresh = limitScores({ graph: newGraph(), goals: [] } as unknown as FactoryState, [spec(["a"], [])])
  eq(fresh[0], 0, "no reading yet: every goal equal")
})

test("P94: goals go by score; urgent, robot, power and labs goals keep their place, near-ties the design's order", () => {
  const st: GoalSelectionState = ({ busy: {}, planning: false, powerShort: true, growingPower: false, researched: {}, growMaxFails: 3 })
  const grow = (role: string, limits: number): GoalSelectionSpec => ({ kind: "grow", techs: [], limits, growth: { role, have: 1, need: 2, units: 1, power: false, failed: 0 } }) as GoalSelectionSpec
  const specs: GoalSelectionSpec[] = [
    { kind: "power", techs: [] },
    { kind: "production", techs: [], limits: 0.02 },
    { kind: "labs", techs: [], cluster: 1 },
    { kind: "production", techs: [], limits: 0 },
    { kind: "production", techs: [], limits: 0, priority: true },
    grow("engines", 0.31),
    grow("plates", 0.32),
    grow("plates~2", 0.6),
    { kind: "production", techs: [], limits: 0, restoresSupply: true },
  ]
  eq(selectGoals(specs, st).decisions.map((d) => d.index).join(","), "8,0,4,7,2,5,6,1,3")
  eq(byLimit([1, 2, 3], () => true, () => 0).join(","), "1,2,3")
})

test("P95: a build's jobs and its parts rise with its score, never to urgent, robot or feeding work", () => {
  eq(limitPriority(90, 0), 90)
  eq(limitPriority(90, 0.32), 91)
  eq(limitPriority(90, 1), 94)
  eq(goalPriority({ limits: 1 }, 90, 100), 94)
  eq(goalPriority({ limits: 1, priority: true }, 90, 100), 95, "robots keep theirs")
  eq(goalPriority({ limits: 0.1, restores: true }, 90, 100), 95)
  eq(partBonus(undefined, 90), 0)
  eq(partBonus(55, 90), 0)
  eq(partBonus(95, 90), 4, "crafts stay below hand-feeding (55)")
})

test("P153: a module being grown goes on and counts; one that never ran does not", () => {
  const g = starved()
  for (const id of ["sci", "eng", "small"]) {
    g.nodes[id as never].lifecycle = "building"
    g.nodes[id as never].builtTick = 5
  }
  const r = readLimits(g, TARGET, 0)
  close(r.own.engines, 0.32, "as when they stood")
  close(r.own.plates, 0.256, "and what feeds them")
  g.nodes["eng" as never].builtTick = undefined
  eq(readLimits(g, TARGET, 0).own.engines, undefined, "still being built")
})

run("bottleneck")
