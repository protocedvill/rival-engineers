import { depthOrder, requiredRates, SupplyEdge, SupplyNode } from "../src/strategy/growth-plan"
import { eq, ok, run, test } from "./harness"

// T1, B65: demand propagated up a supply chain. Seed 3891760's copper chain is the fixture: a smelter
// planned/fed for 0.183/s that its consumers ask 0.827/s of, fed by one 0.183/s mine.

function chain(): { nodes: SupplyNode[]; edges: SupplyEdge[] } {
  const nodes: SupplyNode[] = [
    { role: "copper-ore>smelt", item: "copper-ore", inputs: [] },
    { role: "copper-plate>labs", item: "copper-plate", inputs: [{ item: "copper-ore", perOutput: 1 }] },
    // Consumers exist only as demand; their own supply is not modelled here.
    { role: "red>labs", item: "copper-plate", inputs: [] },
  ]
  const edges: SupplyEdge[] = [
    { from: "copper-ore>smelt", to: "copper-plate>labs", item: "copper-ore", rate: 0.183 },
    { from: "copper-plate>labs", to: "red>labs", item: "copper-plate", rate: 0.827 },
  ]
  return { nodes, edges }
}

test("demand propagates up the feed chain to a fixpoint", () => {
  const { nodes, edges } = chain()
  const req = requiredRates(nodes, edges)
  eq(req["copper-plate>labs"], 0.827, "the smelter must deliver what its consumer asks")
  ok(math.abs((req["copper-ore>smelt"] ?? 0) - 0.827) < 1e-6, `the mine must feed the smelter: ${req["copper-ore>smelt"]}`)
})

test("B199: parallel providers of one input share its requirement by their edges", () => {
  // seed 11 min 222: engine-unit main (0.2) and ~2 (0.05) feed one pack row. Each edge was raised to the row's whole
  // 0.25, so both short providers were asked to grow past what they make.
  const nodes: SupplyNode[] = [
    { role: "engine", item: "engine-unit", inputs: [] },
    { role: "engine~2", item: "engine-unit", inputs: [] },
    { role: "blue", item: "chemical-science-pack", inputs: [{ item: "engine-unit", perOutput: 1 }] },
  ]
  const fed = (blue: number): SupplyEdge[] => [
    { from: "engine", to: "blue", item: "engine-unit", rate: 0.2 },
    { from: "engine~2", to: "blue", item: "engine-unit", rate: 0.05 },
    { from: "blue", to: "labs", item: "chemical-science-pack", rate: blue },
  ]
  const exact = requiredRates(nodes, fed(0.25))
  ok(math.abs(exact["engine"] - 0.2) < 1e-9 && math.abs(exact["engine~2"] - 0.05) < 1e-9, `a fed row raises neither: ${exact["engine"]}, ${exact["engine~2"]}`)
  const more = requiredRates(nodes, fed(0.5))
  ok(math.abs(more["engine"] - 0.4) < 1e-9 && math.abs(more["engine~2"] - 0.1) < 1e-9, `a short row raises both by their share: ${more["engine"]}, ${more["engine~2"]}`)
})

test("B464: products made together are not added up", () => {
  // `vf28` seed 44444, 7.54 h: one complex, 18.67/s petroleum and 1.67/s lubricant, asked for 17.67/s and 1.58/s.
  const nodes = (): SupplyNode[] => [
    { role: "crude", item: "crude-oil", inputs: [] },
    { role: "oil", item: "petroleum-gas", inputs: [{ item: "crude-oil", perOutput: 20 / (56 / 3) }], alongside: { lubricant: 56 / 5 } },
  ]
  const asks = (pet: number, lube: number): SupplyEdge[] => [
    { from: "crude", to: "oil", item: "crude-oil", rate: 1 },
    { from: "oil", to: "plastic", item: "petroleum-gas", rate: pet },
    { from: "oil", to: "engines", item: "lubricant", rate: lube / 2 },
    { from: "oil", to: "robots", item: "lubricant", rate: lube / 2 },
  ]
  const both = requiredRates(nodes(), asks(17.67, 1.58))
  ok(math.abs(both["oil"] - (1.58 * 56) / 5) < 1e-6 && both["oil"] <= 56 / 3, `one complex covers both: ${both["oil"]}`)
  ok(math.abs(both["crude"] - (both["oil"] * 20) / (56 / 3)) < 1e-6, `its crude follows: ${both["crude"]}`)
  const pet = requiredRates(nodes(), asks(18, 0.5))
  ok(math.abs(pet["oil"] - 18) < 1e-6, `petroleum decides: ${pet["oil"]}`)
  const over = requiredRates(nodes(), asks(5, 2))
  ok(over["oil"] > 56 / 3, `too much lubricant alone is still short: ${over["oil"]}`)
})

test("B609: a supplier that cannot grow is asked for no more than it makes, on its belts and up its feeds", () => {
  const nodes = (limit?: number): SupplyNode[] => [
    { role: "mine", item: "iron-ore", inputs: [] },
    { role: "smelter", item: "iron-plate", inputs: [{ item: "iron-ore", perOutput: 1 }], limit },
    { role: "gears", item: "iron-gear-wheel", inputs: [{ item: "iron-plate", perOutput: 2 }] },
  ]
  const edges = (): SupplyEdge[] => [
    { from: "mine", to: "smelter", item: "iron-ore", rate: 5 },
    { from: "smelter", to: "gears", item: "iron-plate", rate: 2 },
    { from: "smelter", to: "labs", item: "iron-plate", rate: 3 },
    { from: "gears", to: "<crew>", item: "iron-gear-wheel", rate: 3 },
  ]
  const free = edges()
  eq(requiredRates(nodes(), free)["mine"], 9, "one that can grow is asked for all of it, its mine too")
  eq(free[1].rate, 6, "and the belt carries what the row needs")
  const held = edges()
  const req = requiredRates(nodes(6), held)
  eq(req["smelter"], 6, "no more than it makes")
  eq(req["mine"], 6, "nor its mine")
  ok(math.abs(held[1].rate - 3) < 1e-9, `the raised belt gets what is left: ${held[1].rate}`)
  eq(held[2].rate, 3, "the other keeps what it was laid for")
})

test("B609: what the plan leaves out of a feed on purpose is not asked for when the row rises", () => {
  // A row needs 2/s; a built complex outside the plan brings half of it.
  const nodes: SupplyNode[] = [
    { role: "gas", item: "petroleum-gas", inputs: [] },
    { role: "plastic", item: "plastic-bar", inputs: [{ item: "petroleum-gas", perOutput: 1 }], elsewhere: { "petroleum-gas": 1 } },
  ]
  const at = (rate: number): number => requiredRates(nodes, [{ from: "gas", to: "plastic", item: "petroleum-gas", rate: 1 }, { from: "plastic", to: "labs", item: "plastic-bar", rate }])["gas"]
  eq(at(2), 1, "as planned: nothing more")
  eq(at(3), 2, "raised by 1: 1 more")
})

test("deepest first, ore before plates before packs", () => {
  const { nodes, edges } = chain()
  const order = depthOrder(nodes, edges)
  eq(order[0], "copper-ore>smelt", "the mine resolves first")
  eq(order[1], "copper-plate>labs", "then the smelter")
  eq(order[2], "red>labs", "then the consumer")
})

run("growth-plan")
