import { expandModule } from "../src/modules/build"
import { generate } from "../src/modules/generators"
import { cachedUpgrade, inPlaceSwaps, upgradedDef, upgradePairs } from "../src/modules/upgrade"
import { planUpgrade, upgradeFor } from "../src/planner/grow"
import { commitModule, newLayout } from "../src/planner/layout"
import { moduleId } from "../src/shared/ids"
import { eq, run, test } from "./harness"
import { vanillaFacts as F } from "./vanilla-facts"

// T1: D82 a (user decision in-session 2026-11-03): a built module's in-place upgrade, from the prototypes' next_upgrade.

const all = (): boolean => true
const names = (d: { entities: { name: string }[] }): string => {
  const c: Record<string, number> = {}
  for (const e of d.entities) c[e.name] = (c[e.name] ?? 0) + 1
  return Object.keys(c).sort().map((k) => `${k}=${c[k]}`).join(" ")
}

test("D82 a: an assembler row upgrades its machines and inserters in place", () => {
  const row = generate(F, "assembler-row", { recipe: "iron-gear-wheel", count: 4 })
  const up = upgradedDef(row, F, all)
  eq(up !== undefined, true, "an upgrade exists")
  print(`row ${names(row)} -> ${names(up!.def)}; ${up!.swaps} swaps`)
  eq(up!.def.entities.filter((e) => e.name === "assembling-machine-2").length, 4, "every machine is an assembling machine 2")
  eq(up!.def.entities.filter((e) => e.name === "assembling-machine-1").length, 0, "no assembling machine 1 left")
  eq(inPlaceSwaps(row, up!.def, up!.pairs), up!.swaps, "it stands in place")
  const out = (d: typeof row): number => d.rates.outputs.filter((r) => r.item === "iron-gear-wheel").reduce((a, r) => a + r.perSecond, 0)
  eq(out(up!.def) > out(row) * 1.4, true, `faster: ${out(row)} -> ${out(up!.def)}/s`)
})

test("B589: a row is rated by what its own belts bring; faster belts go in with the faster machines", () => {
  const rate = (d: { rates: { inputs: { item: string; perSecond: number }[]; outputs: { item: string; perSecond: number }[] } }, item: string): number =>
    [...d.rates.inputs, ...d.rates.outputs].filter((r) => r.item === item).reduce((a, r) => a + r.perSecond, 0)
  const near = (a: number, b: number, what: string): void => eq(math.abs(a - b) < 0.01, true, `${what}: ${a}, expected ${b}`)
  const col = generate(F, "smelter-column", { recipe: "iron-plate", furnaces: 24 })
  near(rate(col, "iron-plate"), 7.5, "24 stone furnaces")
  const slow = upgradedDef(col, F, (e) => e === "steel-furnace")!.def
  near(rate(slow, "iron-plate"), 7.5, "24 steel furnaces, one yellow lane of ore")
  near(rate(slow, "iron-ore"), 7.5, "and no more ore asked")
  eq(slow.expand!.maxUnits, 0, "more furnaces would add nothing")
  const fast = upgradedDef(col, F, all)!.def
  near(rate(fast, "iron-plate"), 15, "with fast belts")
  eq(fast.entities.some((e) => e.name === "transport-belt"), false, "every belt of the column is fast")
  // Steel furnaces first, the belts once they can be made.
  near(rate(upgradedDef(slow, F, (e) => e !== "electric-furnace")!.def, "iron-plate"), 15, "the belts later")
  // A row that makes its own gears: ten units of the fast belt's need 20 iron plates a second, a yellow lane brings 7.5.
  const red = generate(F, "red-line", { recipe: "fast-transport-belt", units: 1 })
  const ten = generate(F, "red-line", { recipe: "fast-transport-belt", units: 10 })
  eq(rate(ten, "iron-plate") <= 7.5 + 1e-6, true, `ten units take ${rate(ten, "iron-plate")}/s`)
  eq(rate(red, "iron-plate") * (1 + red.expand!.maxUnits) <= 7.5 + 1e-6, true, `it grows by ${red.expand!.maxUnits} units at most`)
})

test("B589: a grown row upgrades like one built at its size, also past what its belts bring, and keeps to them when it grows", () => {
  const rate = (d: { rates: { outputs: { item: string; perSecond: number }[] } }): number => d.rates.outputs.filter((r) => r.item === "iron-plate").reduce((a, r) => a + r.perSecond, 0)
  const col = generate(F, "smelter-column", { recipe: "iron-plate", furnaces: 8 })
  const grown = expandModule(col, 2, F)
  const steel = upgradedDef(grown, F, (e) => e === "steel-furnace")
  eq(steel !== undefined, true, "16 stone furnaces take steel ones, though a yellow lane feeds only 12")
  eq(steel!.def.entities.filter((e) => e.name === "steel-furnace").length, 16, "all 16")
  eq(math.abs(rate(steel!.def) - 7.5) < 0.01, true, `rated by the lane of ore: ${rate(steel!.def)}`)
  eq(steel!.def.expand!.maxUnits, 0, "and not grown further")
  // The limits go with the module: grown units are counted against them.
  eq(expandModule(steel!.def, 1, F, true).rates.outputs[0].perSecond <= 7.5 + 1e-6, true, "a longer one makes no more")
  eq(expandModule(col, 1, F).limits !== undefined, true)
})

test("D82 a: a smelter column takes steel furnaces; nothing the faction cannot make is used", () => {
  const col = generate(F, "smelter-column", { recipe: "iron-plate", furnaces: 8 })
  const up = upgradedDef(col, F, (e) => e === "steel-furnace")
  eq(up !== undefined, true, "an upgrade exists")
  print(`column ${names(col)} -> ${names(up!.def)}`)
  eq(up!.def.entities.filter((e) => e.name === "stone-furnace").length, 0, "no stone furnace left")
  eq(up!.def.entities.filter((e) => e.name === "fast-inserter" || e.name === "fast-transport-belt").length, 0, "only what it can make")
  eq(upgradedDef(col, F, () => false) === undefined, true, "nothing to make: no upgrade")
  eq(up!.def.id !== col.id, true, `the upgraded module has its own id (${up!.def.id})`)
})

test("D82 a: a module grown by expansion upgrades at its grown size", () => {
  const col = generate(F, "smelter-column", { recipe: "iron-plate", furnaces: 4 })
  const grown = expandModule(col, 1, F)
  const up = upgradedDef(grown, F, (e) => e === "steel-furnace")
  eq(up !== undefined, true, "an upgrade exists")
  eq(up!.def.entities.filter((e) => e.name === "steel-furnace").length, 8, "all 8 furnaces")
  eq(up!.def.footprint.h, grown.footprint.h, "same size")
})

test("B331: an advanced-circuit block upgrades its assemblers in place (the long-handed inserters stay)", () => {
  const blk = generate(F, "circuit-block", { recipe: "advanced-circuit", units: 2, buffer: "iron-chest" })
  const up = upgradedDef(blk, F, (e) => e === "assembling-machine-2")
  eq(up !== undefined, true, "an upgrade exists")
  eq(up!.swaps, 10, "its 10 assemblers are swapped")
  eq(inPlaceSwaps(blk, up!.def, up!.pairs), up!.swaps, "it stands in place")
  const out = (d: typeof blk): number => d.rates.outputs.filter((r) => r.item === "advanced-circuit").reduce((a, r) => a + r.perSecond, 0)
  eq(out(up!.def) > out(blk) * 1.4, true, `faster: ${out(blk)} -> ${out(up!.def)}/s`)
})

test("B332: a module generated with medium poles upgrades too (its params do not record the pole)", () => {
  // b331r seed 44444: the advanced-circuit block was planned with medium poles (the design passes `pole` to every
  // generator), but no generator records `pole` in its params; regenerated with small poles, nothing stood in place.
  for (const [gen, params] of [["circuit-block", { recipe: "advanced-circuit", units: 2, buffer: "iron-chest" }], ["assembler-row", { recipe: "iron-gear-wheel", count: 4 }], ["smelter-column", { recipe: "iron-plate", furnaces: 8 }]] as [string, Record<string, unknown>][]) {
    const blk = generate(F, gen as never, { ...params, pole: "medium-electric-pole" })
    eq(blk.entities.some((e) => e.name === "medium-electric-pole"), true, `${gen}: medium poles`)
    eq(blk.params?.pole, undefined, `${gen}: the params do not record the pole`)
    const up = upgradedDef(blk, F, all)
    eq(up !== undefined, true, `${gen}: an upgrade exists`)
    eq(up!.def.entities.filter((e) => e.name === "medium-electric-pole").length, blk.entities.filter((e) => e.name === "medium-electric-pole").length, `${gen}: its poles stay`)
  }
})

test("D82 caches grown chem-row upgrades by their regeneration inputs in either lookup order", () => {
  const fastInserters = (e: string): boolean => e === "fast-inserter"
  for (const reverse of [false, true]) {
    const layout = newLayout()
    const recipe = reverse ? "battery" : "plastic-bar"
    const belts = ["transport-belt", "fast-transport-belt"]
    const defs = belts.map((belt) => expandModule(generate(F, "chem-row", { recipe, chemPlants: 1, belt }), 1, F))
    eq(defs[0].id, defs[1].id, "the canonical ids collide")
    for (const [i, def] of defs.entries()) {
      const origin = { x: 10, y: 10 + i * 20 }
      commitModule(layout, { id: moduleId(belts[i]), canonical: def, def, transform: { rot: 0, mirror: false }, origin,
        rect: { ...origin, ...def.footprint }, fixed: true }, F, 2)
    }
    const order = reverse ? [...belts].reverse() : belts
    for (const belt of order) {
      const up = upgradeFor(layout, belt, F, fastInserters)
      eq(up !== undefined, true, `${belt}: an upgrade exists`)
      eq(up!.entities.some((e) => e.name === belt), true, `${belt}: keeps its own belt tier`)
      eq(up!.entities.some((e) => e.name === belts[1 - belts.indexOf(belt)]), false, `${belt}: no belts from the other row`)
      const plan = planUpgrade(layout, belt, F, fastInserters, 2)
      eq(plan.ok, true, `${belt}: safe to adopt`)
      eq(plan.remove.length, 0, `${belt}: leaves the layout intact`)
      eq(plan.swaps.every((e) => e.from === "inserter" && e.to === "fast-inserter"), true, `${belt}: only inserters swap`)
    }
  }
})

test("review2 D82 keys keep optional entity recipes and later fields in both lookup orders", () => {
  const def = generate(F, "engine-cell", { count: 2 })
  const index = def.entities.findIndex((e) => e.recipe === "pipe")
  const bad = { ...def, entities: def.entities.map((e, i) => i === index ? { ...e, recipe: "iron-gear-wheel" } : e) }
  eq(upgradedDef(def, F, all) !== undefined, true, "valid cell upgrades")
  eq(upgradedDef(bad, F, all), undefined, "modified cell cannot be regenerated in place")
  for (const order of [[bad, def], [def, bad]]) {
    const facts = { ...F }
    for (const candidate of order) {
      eq(cachedUpgrade(candidate, facts, all) !== undefined, candidate === def, "cache result matches the requested geometry")
    }
  }
})

test("review2 distant D82 swap generation keeps adjacent entities distinct", () => {
  const layout = newLayout()
  const def = generate(F, "chem-row", { recipe: "plastic-bar", chemPlants: 1 })
  const origin = { x: 100000, y: 20 }
  commitModule(layout, { id: moduleId("distant"), canonical: def, def, transform: { rot: 0, mirror: false }, origin,
    rect: { ...origin, ...def.footprint }, fixed: true }, F, 2)
  const plan = planUpgrade(layout, "distant", F, (e) => e === "fast-inserter", 2)
  eq(plan.ok, true, "upgrade is valid")
  eq(plan.remove.length, 0, "no removals")
  eq(plan.swaps.length, def.entities.filter((e) => e.name === "inserter").length, "one swap per inserter")
  for (const swap of plan.swaps) eq(swap.from + ">" + swap.to, "inserter>fast-inserter", "the swap stays on its own tile")
})

test("B615: whether an entity can be made is asked for as many as the module has", () => {
  const def = generate(F, "smelter-column", { recipe: "iron-plate", furnaces: 4 })
  const asked: Record<string, number> = {}
  const pairs = upgradePairs(def, F, (e, n) => { asked[e] = n; return e !== "steel-furnace" || n <= 3 })
  eq(asked["steel-furnace"], 4, "four furnaces to swap")
  eq(pairs["stone-furnace"], undefined, "three are not enough")
})

run("upgrade")
