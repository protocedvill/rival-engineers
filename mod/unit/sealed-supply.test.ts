import { addEdge, addNode, newGraph } from "../src/planner/logical"
import type { LogicalGraph, NodeKind } from "../src/planner/logical"
import { moduleId } from "../src/shared/ids"
import { sealedLimits } from "../src/strategy/sealed-supply"
import { eq, ok, run, test } from "./harness"

// T1, B262 (bench20 seed 44444): a smelter whose ore port takes no merge, fed only by a mine that cannot grow, makes
// what that mine delivers, whatever its own size.

function node(g: LogicalGraph, id: string, role: string, item: string, out: number, inputs: { item: string; perSecond: number }[], kind: NodeKind = "module", built = true) {
  addNode(g, {
    id: moduleId(id),
    role,
    kind,
    item,
    capacity: { inputs, outputs: [{ item, perSecond: out }] },
    planned: { inputs, outputs: [{ item, perSecond: out }] },
    powerW: 0,
    lifecycle: built ? "built" : "building",
    status: "ok",
    createdTick: 0,
  })
}

function edge(g: LogicalGraph, id: string, from: string, to: string, port: string, item: string, rate: number) {
  addEdge(g, { id, role: id, kind: "belt", item, from: moduleId(from), fromPort: "out", to: moduleId(to), toPort: port, plannedRate: rate, headroomRate: rate, physical: [] })
}

function smelter(): LogicalGraph {
  const g = newGraph()
  node(g, "n39", "mine", "copper-ore", 1, [], "outpost")
  node(g, "n38", "smelter", "copper-plate", 7.5, [{ item: "copper-ore", perSecond: 7.5 }])
  edge(g, "e1", "n39", "n38", "in-ore", "copper-ore", 4.16)
  return g
}

test("B262: a sealed input fed only by an unexpandable provider caps its module", () => {
  const lim = sealedLimits(smelter(), { "smelter.in-ore": true }, { mine: true }, { mine: 1, smelter: 7.5 })
  ok(lim.smelter !== undefined, "the smelter is capped")
  eq(string.format("%.3g", lim.smelter.cap), "1", "at what the mine delivers")
  eq(lim.smelter.port, "in-ore")
})

test("B262: no cap while the port is open, the provider can grow, or another provider is not short", () => {
  eq(sealedLimits(smelter(), undefined, { mine: true }, { mine: 1 }).smelter, undefined, "no sealed port")
  eq(sealedLimits(smelter(), { "smelter.in-ore": true }, {}, { mine: 1 }).smelter, undefined, "the mine can grow")
  const g = smelter()
  node(g, "n40", "mine~2", "copper-ore", 8, [], "outpost")
  edge(g, "e2", "n40", "n38", "in-ore", "copper-ore", 3)
  eq(sealedLimits(g, { "smelter.in-ore": true }, { mine: true }, { mine: 1, "mine~2": 8 }).smelter, undefined, "a second feed may still grow")
  eq(sealedLimits(smelter(), { "smelter.in-ore": true }, { mine: true }, { mine: 9, smelter: 7.5 }).smelter, undefined, "enough supply")
})

test("B262: a provider's capacity is shared among its consumers by planned rate", () => {
  const g = smelter()
  node(g, "n50", "other", "copper-plate", 7.5, [{ item: "copper-ore", perSecond: 7.5 }])
  edge(g, "e3", "n39", "n50", "in-ore", "copper-ore", 4.16)
  const lim = sealedLimits(g, { "smelter.in-ore": true }, { mine: true }, { mine: 1 })
  eq(string.format("%.3g", lim.smelter.supply), "0.5", "half the mine")
})

test("B262: a capped module caps the sealed module it feeds (chain, Codex review)", () => {
  const g = smelter()
  node(g, "n41", "gears", "iron-gear-wheel", 5, [{ item: "copper-plate", perSecond: 7.5 }])
  edge(g, "e4", "n38", "n41", "in-plate", "copper-plate", 7.5)
  const lim = sealedLimits(g, { "smelter.in-ore": true, "gears.in-plate": true }, { mine: true }, { mine: 1, smelter: 7.5, gears: 5 })
  eq(string.format("%.3g", lim.smelter.cap), "1")
  ok(lim.gears !== undefined, "the second module is capped through the first")
  eq(string.format("%.3g", lim.gears.supply), "1", "by what the capped smelter delivers")
})

test("B262: a big provider serves one consumer above its proportional share (Codex review)", () => {
  const g = newGraph()
  node(g, "m", "mine", "copper-ore", 10, [], "outpost")
  node(g, "a", "a", "copper-plate", 7.5, [{ item: "copper-ore", perSecond: 7.5 }])
  node(g, "b", "b", "copper-plate", 1, [{ item: "copper-ore", perSecond: 1 }])
  edge(g, "ea", "m", "a", "in-ore", "copper-ore", 1)
  edge(g, "eb", "m", "b", "in-ore", "copper-ore", 1)
  eq(sealedLimits(g, { "a.in-ore": true }, { mine: true }, { mine: 10 }).a, undefined, "9/s are left for a")
})

test("B262: a sealed fuel port caps nothing (more coal is the remedy)", () => {
  const g = newGraph()
  node(g, "c", "coal", "coal", 0.1, [], "outpost")
  node(g, "s", "smelter", "iron-plate", 7.5, [{ item: "coal", perSecond: 0.54 }])
  edge(g, "ef", "c", "s", "in-fuel", "coal", 0.54)
  eq(sealedLimits(g, { "smelter.in-fuel": true }, { coal: true }, { coal: 0.1 }).smelter, undefined)
})

run("sealed-supply")
