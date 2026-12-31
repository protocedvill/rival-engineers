import { findModule, newLayout } from "../src/planner/layout"
import { addNode, LogicalNode, newGraph, designGraphKey, outputShare, rateIn, setMineGain, setNodeDef, standingShare, withoutGain } from "../src/planner/logical"
import { diffDesign, outletAfter } from "../src/strategy/design"
import type { FactoryState } from "../src/strategy/factory-state"
import { builtLabCounts, providerCaps } from "../src/strategy/stage"
import { generate } from "../src/modules/generators"
import { ModuleDef } from "../src/modules/types"
import { commitModule } from "../src/planner/layout"
import { moduleId } from "../src/shared/ids"
import { beltTiers } from "../src/planner/capacity"
import { eq, near, ok, run, test } from "./harness"
import { vanillaFacts as F } from "./vanilla-facts"

// T1: B596, what a module counts for once its growth was given up (T2: conflicts "B596").

const rates = (n: number) => ({ inputs: [{ item: "plastic-bar", perSecond: 2 * n }], outputs: [{ item: "advanced-circuit", perSecond: n }] })

function node(id: string, def: ModuleDef, more: Partial<LogicalNode> = {}): LogicalNode {
  return { id: moduleId(id), role: id, kind: "module", item: "advanced-circuit", capacity: def.rates, planned: def.rates, powerW: 0, lifecycle: "built", status: "ok", createdTick: 0, ...more }
}

test("B596: a given-up growth counts what the module made before it, and what still stands", () => {
  const kind = { "assembling-machine-2": 20 }
  // ch10fix seed 6666666, 11.1 h: row n89 grew from 15 machines (0.75/s) to 20 (1/s); none of the 5 was built.
  near(standingShare(rates(1), rates(0.75), kind, { "assembling-machine-2": 5 }, false), 0.75, 1e-9, "15 of 20 machines")
  // All machines stand, but a belt between them does not: the new ones may be cut off.
  near(standingShare(rates(1), rates(0.75), kind, {}, false), 0.75, 1e-9, "a hole in the new unit")
  near(standingShare(rates(1), rates(0.75), kind, {}, true), 1, 1e-9, "nothing missing: all of it")
  // A mine's move picks its drills up first: what it made before is gone.
  near(standingShare(rates(1), rates(1), { "electric-mining-drill": 20 }, { "electric-mining-drill": 16 }, false), 0.2, 1e-9, "4 of 20 drills")
  // A save from before B596 does not know the rate before the growth.
  near(standingShare(rates(1), undefined, kind, { "assembling-machine-2": 5 }, false), 0.75, 1e-9, "by its machines alone")
  // Of several kinds of machine, the one most is missing of.
  near(standingShare(rates(1), undefined, { boiler: 10, "steam-engine": 20 }, { boiler: 5 }, false), 0.5, 1e-9, "half the boilers")
})

test("B596: capacity and supplied power follow what counts; the design sees neither the missing labs nor a full-size provider", () => {
  const block = generate(F, "steam-block", { boilers: 2 }) as ModuleDef
  const n = node("power", block, { kind: "power", item: "electricity", builtShare: 0.5 })
  setNodeDef(n, block)
  const full = block.rates.outputs.find((r) => r.item === "electricity")!.perSecond
  near(n.powerW, full / 2, 1e-6, "half the power")
  n.builtShare = undefined
  setNodeDef(n, block)
  near(n.powerW, full, 1e-6, "all of it once built")

  const labs = generate(F, "lab-array", { labs: 8, packs: ["automation-science-pack"], unitTime: 30 }) as ModuleDef
  const layout = newLayout()
  const origin = { x: 0, y: 0 }
  commitModule(layout, { id: moduleId("labs"), def: labs, canonical: labs, origin, rect: { ...origin, w: labs.footprint.w, h: labs.footprint.h }, transform: { rot: 0, mirror: false }, fixed: true }, F, 2)
  const graph = newGraph()
  const array = addNode(graph, node("labs", labs, { kind: "labs", item: "research-unit" }))
  const f = { graph, layout } as unknown as FactoryState
  eq(builtLabCounts(f, "lab").labs, 8, "8 labs built")
  array.builtShare = 0.75
  eq(builtLabCounts(f, "lab").labs, 6, "6 of them count")
  const want = { nodes: [{ role: "labs", kind: "labs", generator: "lab-array", params: { labs: 8 }, def: labs, item: "research-unit", need: 1, capacity: 1, inputs: [], powerW: 0, cluster: 1 }], edges: [] } as never
  eq(diffDesign(want, graph, (id) => findModule(layout, moduleId(id))?.canonical).grow[0]?.have, 6, "the design asks for the two missing")

  // A mine whose move was given up with no drill left: known to give nothing, not read as "not built yet".
  const gone = addNode(graph, node("mine", labs, { kind: "outpost", item: "iron-ore", capacity: { inputs: [], outputs: [{ item: "iron-ore", perSecond: 0 }] }, builtShare: 0 }))
  eq(providerCaps(f)[gone.role], 0, "a provider of nothing")
})

test("B610: a mine's capacity and measured output hold the force's mining productivity, up to what its belt carries", () => {
  const def = generate(F, "mining-outpost", { resource: "iron-ore", rows: 4, sides: 2 }) as ModuleDef
  const base = rateIn(def.rates.outputs, "iron-ore")
  const g = newGraph()
  const n = addNode(g, node("mine", def, { kind: "outpost", item: "iron-ore" }))
  const made = (): number => rateIn(n.capacity.outputs, "iron-ore")
  near(outputShare(n, 0.5), 0.5, 1e-9, "no research: the working share")
  const key = designGraphKey(g)
  setMineGain(n, 0.2, 15)
  near(made(), base * 1.2, 1e-9, "+20%")
  eq(designGraphKey(g) !== key, true, "the plan is made again")
  setMineGain(n, 0.2, 15)
  near(made(), base * 1.2, 1e-9, "not added twice")
  setMineGain(n, 0.3, 15)
  near(made(), base * 1.3, 1e-9, "the next level replaces the last")
  near(outputShare(n, 0.5), 0.5, 1e-9, "its drills work half the time: half of that")
  // Grown, or counted again after a build that was given up.
  setNodeDef(n, def)
  near(made(), base * 1.3, 1e-9, "a new module keeps the gain")
  near(rateIn(withoutGain(n).outputs, "iron-ore"), base, 1e-9, "and the module's own rate is known")
  // A belt that is full already: the drills stand idle part of the time, and it still carries all it can.
  setMineGain(n, 0.3, base)
  near(made(), base, 1e-9, "no more than the belt carries")
  near(outputShare(n, 1 / 1.3), 1, 1e-9, "drills working 77%: a full belt")
  near(outputShare(n, 1), 1, 1e-9, "never above what the belt carries")
  // Review: grown on the same belt, it makes no more than that belt carries, before it is measured again too.
  setMineGain(n, 0.5, base * 1.25)
  const grown = { ...def, rates: { ...def.rates, outputs: def.rates.outputs.map((r) => ({ ...r, perSecond: r.perSecond * 1.1 })) } }
  setNodeDef(n, grown)
  near(made(), base * 1.25, 1e-9, "the belt still limits it")
})

test("B610: a mine with a full belt is not grown by drills; a faster belt is worth the upgrade", () => {
  const def = generate(F, "mining-outpost", { resource: "iron-ore", rows: 4, sides: 2 }) as ModuleDef
  const base = rateIn(def.rates.outputs, "iron-ore")
  const g = newGraph()
  const n = addNode(g, node("mine", def, { kind: "outpost", item: "iron-ore" }))
  const want = { tiers: beltTiers(F), nodes: [{ role: "mine", kind: "outpost", generator: "mining-outpost", params: {}, def, item: "iron-ore", need: base * 1.4, capacity: base, inputs: [], powerW: 0, cluster: 1 }], edges: [] } as never
  setMineGain(n, 0.5, base * 1.25)
  eq(diffDesign(want, g, () => def).grow[0].units, -1, "more drills on a full belt add nothing: another mine makes the rest")
  const fast = { ...def, params: { ...def.params, belt: "fast-transport-belt" } }
  eq(diffDesign(want, g, () => def, () => fast).grow[0].upgrade, true, "on a belt twice as fast the same drills make more")
  // Its belt full without any bonus: the upgrade counts as soon as the module is the new one.
  setMineGain(n, 0.5, base)
  n.outlet = outletAfter(beltTiers(F), n, def, fast)
  setNodeDef(n, fast)
  near(rateIn(n.capacity.outputs, "iron-ore"), base * 1.5, 1e-9, "all of the bonus on the faster belt")
  setMineGain(n, 0.2, base * 3)
  ok(diffDesign(want, g, () => def).grow[0].units > 0, "with room on the belt it grows")
})

run("give-up")
