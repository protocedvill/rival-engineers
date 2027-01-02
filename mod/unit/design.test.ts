import { generate, GeneratorName, miningOutpost, solarSizes } from "../src/modules/generators"
import { expandModule } from "../src/modules/build"
import { ModuleDef, Port } from "../src/modules/types"
import { rateOf } from "../src/modules/rates"
import { moduleId } from "../src/shared/ids"
import { beltTiers } from "../src/planner/capacity"
import { addEdge, addNode, connectModule, designGraphKey, LogicalGraph, applyPlan, fedAsPlanned, newGraph, sharersOf, edgeDraw } from "../src/planner/logical"
import { newLayout } from "../src/planner/layout"
import { LayoutPolicy, selectPolicy } from "../src/planner/policy"
import { StockItem, solarBuildable, stockMakeable, shortSplit, BUILD_STOCK, BUILD_STOCK_MIN, STOCK_FILL_SECONDS, STORAGE_STOCK, stockFillRate, buildMaterials, crewSourced, buildStock, Design, checkEdges, checkMergeLoads, checkSharedLoads, design, DesignContext, DesignEdge, DesignNode, diffDesign, trunkBelts, newDangling, generatorFor, goalsFrom, isOilComplexRole, mergeSharedEdges, NO_SOURCE, noteUnsourced, latePoleSourced, powerStock, producerFor, robotStock, stockRole, stuckRounds, supplyStock, unitsFor, finalTotals, isMaker } from "../src/strategy/design"
import { freeOutput, horizon, openSplits, passRate, fallbackProducers, parseStages, providerCaps, providerFeeds, providerOverdraw, sharing, spareForNode, stageOver } from "../src/strategy/stage"
import { add as markConstraint } from "../src/strategy/constraints"
import type { FactoryState } from "../src/strategy/factory-state"
import { nodeServes, rolePower as isPowerRole } from "../src/strategy/node-facts"
import { eq, near, ok, run, test } from "./harness"
import { vanillaFacts as F } from "./vanilla-facts"
import { upgradedDef } from "../src/modules/upgrade"

// T1: the factory design (module selection and sizing from the solver), the goal diff against the logical graph, and
// the D24 overflow remedies (SPEC §5.5, §5.8).

const RED = "automation-science-pack"

function ctx(changes: Partial<DesignContext> = {}, policy: Partial<LayoutPolicy> = {}): DesignContext {
  return {
    facts: F,
    make: (gen, params) => generate(F, gen as GeneratorName, params),
    researched: {},
    enabled: { "iron-plate": true, "copper-plate": true, "iron-gear-wheel": true, "transport-belt": true },
    plannable: { electronics: true, automation: true },
    resources: ["iron-ore", "copper-ore", "coal", "stone"],
    fuel: "coal",
    assembler: "assembling-machine-1",
    furnace: "stone-furnace",
    electricDrill: "electric-mining-drill",
    burnerDrill: "burner-mining-drill",
    lab: "lab",
    boiler: "boiler",
    engine: "steam-engine",
    packs: [RED, "logistic-science-pack"],
    researchUnitTime: 15,
    tiers: beltTiers(F),
    policy: { ...selectPolicy("early-compact", {}), ...policy },
    ...changes,
  }
}

/** After `electric-mining-drill` is researched (D54: the steam block gets its coal from an electric mine only then). */
const ELECTRIC = { "iron-plate": true, "copper-plate": true, "iron-gear-wheel": true, "transport-belt": true, "electric-mining-drill": true }

function byRole(nodes: DesignNode[], role: string): DesignNode | undefined {
  for (const n of nodes) if (n.role === role) return n
  return undefined
}

const SMELT_FE = `iron-plate>${RED}>labs`
const SMELT_CU = `copper-plate>${RED}>labs`

test("module selection by recipe structure: outposts, smelters, red line, circuit block, assembler row", () => {
  const c = ctx()
  eq(generatorFor(c, "iron-ore"), "mining-outpost", "ore")
  eq(generatorFor(c, "iron-plate"), "smelter-column", "plate")
  eq(generatorFor(c, RED), "red-line", "red science (gear intermediate)")
  eq(generatorFor(c, "electronic-circuit"), "circuit-block", "circuits (cable yields 2)")
  eq(generatorFor(c, "iron-gear-wheel"), "assembler-row", "gears")
  eq(tostring(generatorFor(c, "inserter")), "nil", "3 ingredients: no generator (curated, M6)")
})

test("10 red/min to labs: 4 labs, a red line, two smelters fed by ore and coal outposts, a hand-fed steam block", () => {
  const d = design(ctx(), { item: RED, perSecond: 10 / 60 })
  eq(d.errors.length, 0, d.errors.join("; "))
  eq(d.clusters, 1, "one cluster")
  const labs = byRole(d.nodes, "labs")!
  eq(labs.params.labs, 4, "labs = 2⌈R·15 s / 2⌉")
  const red = byRole(d.nodes, `${RED}>labs`)!
  eq(red.generator, "red-line", "red line")
  eq(red.params.units, 1, "one unit (0.2 red/s)")
  const chests = design({ ...ctx(), buffer: "iron-chest" }, { item: RED, perSecond: 10 / 60 })
  eq(byRole(chests.nodes, `${RED}>labs`)!.params.buffer, undefined, "P136: a science pack's row has no chest")
  eq(byRole(d.nodes, SMELT_FE)!.params.furnaces, 4, "iron smelter 4 furnaces")
  eq(byRole(d.nodes, SMELT_CU)!.params.furnaces, 4, "copper smelter 4 furnaces")
  const ironOre = byRole(d.nodes, `iron-ore>${SMELT_FE}`)!
  eq(ironOre.params.drill, "electric-mining-drill", "plannable research: electric drills")
  ok(byRole(d.nodes, `coal>${SMELT_FE}`) !== undefined, "coal outpost for the iron smelter (point-to-point)")
  ok(byRole(d.nodes, `coal>${SMELT_CU}`) !== undefined, "coal outpost for the copper smelter")
  const steam = byRole(d.nodes, "power")!
  eq(steam.params.boilers, 1, "one boiler")
  ok(d.electricW > 0 && d.electricW <= steam.capacity, `electric ${d.electricW} W within ${steam.capacity}`)
  // D54: before electric drills the crew hand-feeds the boilers: no burner coal mine, no belt to the steam block.
  eq(byRole(d.nodes, "coal>power"), undefined, "no coal supply for the steam block yet")
  eq(d.nodes.length, 9, `9 modules: ${d.nodes.map((n) => `${n.role}:${n.generator}`).join(" | ")}`)
  eq(d.edges.length, 7, "7 flows")
  // The plate flows agree with the solver: 1/3 Fe/s and 1/6 Cu/s for 10 red/min.
  for (const e of d.edges) {
    if (e.to === `${RED}>labs` && e.item === "iron-plate") near(e.rate, 1 / 3, 1e-9, "iron plate flow")
    if (e.to === `${RED}>labs` && e.item === "copper-plate") near(e.rate, 1 / 6, 1e-9, "copper plate flow")
    eq(e.decision.action, "none", `edge ${e.role} fits a yellow belt`)
  }
  near(d.solve.items["iron-plate"].produced, 1 / 3, 1e-9, "solver iron")
  ok(d.techs.indexOf("automation") >= 0, "needs automation")
})

test("P136: every assembler row carries a chest", () => {
  for (const item of ["iron-gear-wheel", "pipe"]) {
    const d = design(ctx({ buffer: "iron-chest", enabled: { ...ELECTRIC, pipe: true } }), { item: RED, perSecond: 1, stock: [{ item, perSecond: 0.1 }] })
    eq(d.errors.length, 0, d.errors.join("; "))
    const row = byRole(d.nodes, `stock:${item}`)
    ok(row !== undefined && row.generator === "assembler-row", `${item}: ${d.nodes.map((n) => `${n.role}:${n.generator}`).join(" | ")}`)
    eq(row!.params.buffer, "iron-chest", `${item} row buffer`)
  }
})

test("M7c.8, P136: engines, plastic and sulfur pass a chest, science packs do not", () => {
  const blue = ctx({
    buffer: "iron-chest",
    enabled: { ...ELECTRIC, "steel-plate": true, "engine-unit": true, "advanced-circuit": true, "plastic-bar": true, sulfur: true, "chemical-science-pack": true, "basic-oil-processing": true },
    resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"],
    assemblers: ["assembling-machine-1", "assembling-machine-2"],
    rowInputs: 3,
    packs: [RED, "logistic-science-pack", "chemical-science-pack"],
  })
  const d = design(blue, { item: "chemical-science-pack", perSecond: 10 / 60 })
  const engine = d.nodes.find((n) => n.item === "engine-unit")!
  eq(engine.params.buffer, "iron-chest", "the engine row has a buffer")
  for (const n of d.nodes) if (n.generator === "chem-row") eq(n.params.buffer, "iron-chest", `${n.role} has one`)
  const pack = d.nodes.find((n) => n.item === "chemical-science-pack")!
  eq(pack.params.buffer, "", "the pack row has none")
})

test("M7d.5: from the first blue stage on, a furnace stack is planned at its maximum size", () => {
  const d = design(ctx({ maxSmelters: true }), { item: RED, perSecond: 10 / 60 })
  eq(d.errors.length, 0, d.errors.join("; "))
  for (const role of [`iron-plate>${RED}>labs`, `copper-plate>${RED}>labs`]) {
    const smelter = byRole(d.nodes, role)!
    eq(smelter.params.furnaces, 24, `${role} is a full 24-furnace stack`)
  }
  // The rule is size-only: a small need still plans one stack, and the stage target never asks for a second one.
  eq(d.nodes.filter((n) => n.generator === "smelter-column").length, 2, "one iron and one copper stack")
})

test("a researched faster belt lets one smelter column feed more than a yellow ore lane", () => {
  const common = { enabled: { ...ELECTRIC, splitter: true }, researchUnitTime: 1, maxSmelters: true }
  const target = { item: "iron-plate", perSecond: 10 }
  const slow = design(ctx(common), target)
  const fast = design(ctx({ ...common, researched: { "logistics-2": true } }), target)
  eq(slow.nodes.filter((n) => n.item === "iron-plate").length, 2, "yellow-lane capacity needs two columns")
  const plates = fast.nodes.filter((n) => n.item === "iron-plate")
  eq(plates.length, 1, "one column on the faster lane")
  eq(plates[0].params.belt, "fast-transport-belt", "the internal ore lane uses the researched belt")
  ok(plates[0].capacity >= target.perSecond, "its throughput covers the demand")
  near(fast.edges.filter((e) => e.item === "iron-ore")[0].rate, plates[0].capacity, 1e-9, "B552: ore for all its furnaces")
})

test("B175 (user, 2026-11-09): the maximum stack size is for ore smelters only; steel is sized to its need", () => {
  const enabled = { ...ELECTRIC, "steel-plate": true, "engine-unit": true, "advanced-circuit": true, "plastic-bar": true, sulfur: true, "chemical-science-pack": true, "basic-oil-processing": true }
  const base = { enabled, resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"], assemblers: ["assembling-machine-1", "assembling-machine-2"], rowInputs: 4, packs: [RED, "logistic-science-pack", "chemical-science-pack"] }
  const steelOf = (d: ReturnType<typeof design>): DesignNode => d.nodes.find((n) => n.generator === "smelter-column" && n.item === "steel-plate")!
  const sized = design(ctx(base), { item: "chemical-science-pack", perSecond: 10 / 60 })
  const maxed = design(ctx({ ...base, maxSmelters: true }), { item: "chemical-science-pack", perSecond: 10 / 60 })
  eq(maxed.errors.length, 0, maxed.errors.join("; "))
  eq(steelOf(maxed).params.furnaces, steelOf(sized).params.furnaces, "the steel stack keeps its needed size")
  const iron = maxed.nodes.find((n) => n.generator === "smelter-column" && n.item === "iron-plate")!
  eq(iron.params.furnaces, 24, "an ore stack is still a full 24-furnace stack")
})

test("D54: once electric drills are researched the steam block's coal comes from an electric mine", () => {
  const d = design(ctx({ enabled: ELECTRIC }), { item: RED, perSecond: 10 / 60 })
  eq(d.errors.length, 0, d.errors.join("; "))
  const steamCoal = byRole(d.nodes, "coal>power")!
  eq(steamCoal.params.drill, "electric-mining-drill", "electric drills")
  ok(d.edges.some((e) => e.from === "coal>power" && e.to === "power"), "a belt to the steam block")
  // A built steam block without its coal: the diff plans the mine and its belt as a power goal.
  const g = graphWith(d, ["power", "labs"])
  const goals = goalsFrom(diffDesign(d, g, () => undefined), {})
  eq(goals[0].kind, "power", "a power goal first")
  eq(goals[0].nodes.map((n) => n.role).join(","), "coal>power", "for the coal mine")
  eq(goals[0].edges.length, 1, "and its belt")
})

test("B60 provider groups: an unexpandable fuel provider keeps its capacity and a parallel provider merges the residual", () => {
  const d = design(ctx({
    enabled: ELECTRIC,
    providerShort: { "coal>power": true },
    providerCaps: { "coal>power": 0.05 },
  }), { item: RED, perSecond: 1 })
  const old = byRole(d.nodes, "coal>power")!
  const parallel = byRole(d.nodes, "coal>power~2")!
  ok(old !== undefined && parallel !== undefined, `the old provider and a parallel provider: ${d.nodes.map((n) => `${n.role}=${n.need}`).join(",")}`)
  near(old.capacity, 0.05, 1e-9, "the old provider keeps exactly its real capacity")
  ok(old.need <= 0.05 + 1e-9, "the old provider is not asked to grow")
  ok(parallel.need > 0, "the parallel provider carries the residual")
  let merged = 0
  for (const e of d.edges) {
    if (e.from !== "coal>power~2" || e.to !== "power") continue
    eq(e.merge, true, "the residual merges into the existing power input")
    merged++
  }
  eq(merged, 1, "one merge edge")
  const g = graphWith(d, ["power", "labs", "coal>power"], { "coal>power": 0.05 })
  const diff = diffDesign(d, g, () => undefined)
  for (const gr of diff.grow) ok(gr.role !== "coal>power", "the unexpandable provider is never asked to grow")
  ok(diff.missing.some((n) => n.role === "coal>power~2"), "the parallel provider is missing and can be scheduled")
})

test("B641: a placed provider is booked up to what it can make where it stands; the rest is planned at another at once", () => {
  const plan = (limit?: number): Design => design(ctx({ enabled: ELECTRIC, providerLimits: limit !== undefined ? { "coal>power": limit } : undefined }), { item: RED, perSecond: 1 })
  const asked = byRole(plan().nodes, "coal>power")!.need
  // Still being built (no `providerCaps`), placed smaller than asked.
  const d = plan(asked / 4)
  near(byRole(d.nodes, "coal>power")!.need, asked / 4, 1e-6, "the small mine")
  near(byRole(d.nodes, "coal>power~2")!.need, asked * 3 / 4, 1e-6, "the second one, for what is left")
  eq(d.edges.filter((e) => e.from === "coal>power~2" && e.to === "power" && e.merge === true).length, 1, "it joins the belt")
  // Room to grow to the whole need: one mine, which grows.
  const g = plan(asked * 2)
  ok(byRole(g.nodes, "coal>power~2") === undefined, "no second one")
  near(byRole(g.nodes, "coal>power")!.need, asked, 1e-6, "all from the one")
})

test("B97: a built parallel provider whose group lost its first member keeps its consumer (Built first, user 2026-10-29)", () => {
  // Sweep 3e1c4d7 seed 7625436: the first iron smelter of a group was deconstructed; the design planned one new provider
  // under the base role for everything, and the built `~2` dropped out of the design and starved (nothing planned its
  // ore) for 300 game-min.
  const d = design(ctx({
    enabled: ELECTRIC,
    providerCaps: { "coal>power~2": 0.05 },
    providerFeeds: { "coal>power~2": { "power.in-fuel": true } },
  }), { item: RED, perSecond: 1 })
  const kept = byRole(d.nodes, "coal>power~2")
  ok(kept !== undefined, `the built provider stays in the design: ${d.nodes.map((n) => n.role).join(",")}`)
  near(kept!.capacity, 0.05, 1e-9, "at its real capacity")
  ok(kept!.need <= 0.05 + 1e-9, "not asked to grow")
  ok(d.edges.some((e) => e.from === "coal>power~2" && e.to === "power"), "it keeps feeding the steam block")
  const rest = byRole(d.nodes, "coal>power")
  ok(rest !== undefined && rest.need > 0, "the rest goes to a new provider")
  ok(d.edges.some((e) => e.from === "coal>power" && e.to === "power" && e.merge === true), "which joins the kept belt")
})

test("B386: a retiring parallel member's share gets a replacement; the healthy first member keeps its consumers", () => {
  // `fx5` seed 3333 (8.7-10.2 h): the copper mine `~2` of the red-science line was worked out. Only a retiring first
  // member got a replacement (D76): `~2`'s share fell back on the first mine, which could not grow, and no replacement
  // was planned until that mine retired too, 1.4 game-hours later.
  const d = design(ctx({
    enabled: ELECTRIC,
    providerCaps: { "coal>power": 0.03, "coal>power~2": 0.03 },
    providerFeeds: { "coal>power": { "power.in-fuel": true }, "coal>power~2": { "power.in-fuel": true } },
    retiring: { "coal>power~2": true },
  }), { item: RED, perSecond: 1 })
  const first = byRole(d.nodes, "coal>power")
  ok(first !== undefined, `the first mine stays: ${d.nodes.filter((n) => n.item === "coal").map((n) => `${n.role}=${n.need}`).join(",")}`)
  ok(first!.need <= 0.03 + 1e-9, `the first mine is not asked to grow past its capacity (${first!.need})`)
  const repl = d.nodes.find((n) => n.item === "coal" && n.role !== "coal>power" && n.role !== "coal>power~2" && d.edges.some((e) => e.from === n.role && e.to === "power"))
  ok(repl !== undefined, `a replacement provider feeds the steam block: ${d.nodes.filter((n) => n.item === "coal").map((n) => n.role).join(",")}`)
  eq(repl!.newSite, true, "on a site of its own")
  ok(d.edges.some((e) => e.from === repl!.role && e.to === "power" && e.merge === true), "merging into the belts the retiring mine still feeds")
  // Without a retiring member nothing changes: the first member is asked for the rest (B97 keeps ~2's share).
  const calm = design(ctx({
    enabled: ELECTRIC,
    providerCaps: { "coal>power": 0.03, "coal>power~2": 0.03 },
    providerFeeds: { "coal>power": { "power.in-fuel": true }, "coal>power~2": { "power.in-fuel": true } },
  }), { item: RED, perSecond: 1 })
  ok(!calm.nodes.some((n) => n.item === "coal" && n.newSite === true), `no replacement without a retiring member: ${calm.nodes.filter((n) => n.item === "coal").map((n) => n.role).join(",")}`)
})

test("B97: on the sharing path too, a built provider feeding the shared role's consumers keeps them first", () => {
  // Sweep 3e1c4d7 seed 7625436: the iron group was planned as a shared role (~3) for all three consumers, and the
  // built ~2 that fed the same ports dropped out of the design.
  const probe = design(ctx({ enabled: ELECTRIC }), { item: RED, perSecond: 1 })
  const ironEdge = probe.edges.find((e) => e.item === "iron-plate" && e.to === `${RED}>labs`)!
  const port = `${ironEdge.to}.${ironEdge.toPort}`
  const shared = "iron-plate>shared~3"
  const d = design(ctx({
    enabled: ELECTRIC,
    sharing: { keep: { [`iron-plate@${ironEdge.to}`]: shared }, spare: {} },
    providerCaps: { "iron-plate>shared~2": 0.05, [shared]: 5 },
    providerFeeds: { "iron-plate>shared~2": { [port]: true }, [shared]: { [port]: true } },
  }), { item: RED, perSecond: 1 })
  const kept = byRole(d.nodes, "iron-plate>shared~2")
  ok(kept !== undefined, `the built ~2 stays in the design: ${d.nodes.filter((n) => n.item === "iron-plate").map((n) => `${n.role}=${n.need}`).join(",")}`)
  near(kept!.capacity, 0.05, 1e-9, "at its real capacity")
  ok(d.edges.some((e) => e.from === "iron-plate>shared~2" && `${e.to}.${e.toPort}` === port), "it keeps feeding its consumer")
})

test("D99: a short provider's excess goes to a built provider with spare before a parallel provider", () => {
  // d98r44 seed 44444: a one-pumpjack field fed the sulfur row while a backed-up 8-pumpjack field had room; the design
  // planned a parallel field 1240 tiles out.
  const d = design(ctx({
    enabled: ELECTRIC,
    providerShort: { "coal>power": true },
    providerCaps: { "coal>power": 0.05, "coal*>other": 100 },
    sharing: { keep: { "coal@power": "coal>power" }, spare: { coal: { "coal*>other": 100 } } },
  }), { item: RED, perSecond: 1 })
  const kept = byRole(d.nodes, "coal>power")
  ok(kept !== undefined && kept.need <= 0.05 + 1e-9, `the short provider keeps its capacity: ${d.nodes.filter((n) => n.item === "coal").map((n) => `${n.role}=${n.need}`).join(",")}`)
  ok(d.edges.some((e) => e.from === "coal*>other" && e.to === "power" && e.merge === true), `the spare provider takes the rest, joining the belt: ${d.edges.filter((e) => e.to === "power").map((e) => `${e.from}${e.merge ? "(merge)" : ""}`).join(",")}`)
  ok(byRole(d.nodes, "coal>power~2") === undefined, "no parallel provider")
})

test("D99: clusters share one provider's spare, never claiming it twice (Codex review)", () => {
  // Room for one cluster's 1/s of ore, not two: before the fix each cluster tapped it (2/s booked on 1.5/s).
  const spareOre = 1.5
  const d = design(ctx({
    enabled: ELECTRIC,
    cluster1Max: 0.5,
    sharing: { keep: {}, spare: { "iron-ore": { "iron-ore*>other": spareOre } } },
  }), { item: RED, perSecond: 1 })
  ok(d.clusters >= 2, `two clusters: ${d.clusters}`)
  let tapped = 0
  for (const e of d.edges) if (e.from === "iron-ore*>other") tapped += e.rate
  ok(tapped > 0, `the spare provider is tapped: ${d.clusters} clusters; ${d.edges.filter((e) => e.item === "iron-ore").map((e) => `${e.from}->${e.to}@${e.rate}`).join(" ")}`)
  ok(tapped <= spareOre + 1e-9, `taps stay within its spare: ${tapped}`)
})

test("B71: a port that takes no merge stays whole on its short provider (no residual edge)", () => {
  // Soak vps-b69 seed 7718665: the residual merge into the mall's iron input had no side-load spot; 8 plans failed.
  const d = design(ctx({
    enabled: ELECTRIC,
    providerShort: { "coal>power": true },
    providerCaps: { "coal>power": 0.05 },
    noMerge: { "power.in-fuel": true },
  }), { item: RED, perSecond: 1 })
  ok(byRole(d.nodes, "coal>power") !== undefined, "the old provider stays")
  ok(!d.edges.some((e) => e.to === "power" && e.merge === true), `no merge edge into the power input: ${d.edges.filter((e) => e.to === "power").map((e) => e.from).join(",")}`)
  eq(d.errors.length, 0, d.errors.join("; "))
})

test("B72: a provider role marked ownSite asks for a new site (the plan does not fold it into a shared mine)", () => {
  // Soak vps-d67 seed 7718665: labs#3's copper mine completed a built whole-patch mine whose output was boxed in.
  const before = design(ctx({ enabled: ELECTRIC }), { item: RED, perSecond: 1 })
  const mine = before.nodes.find((n) => n.item === "copper-ore")!
  ok(mine !== undefined && mine.newSite === undefined, "a copper mine, free to share a patch")
  const after = design(ctx({ enabled: ELECTRIC, ownSite: { [mine.role]: true } }), { item: RED, perSecond: 1 })
  eq(byRole(after.nodes, mine.role)?.newSite, true, "the marked role needs its own site")
  ok(after.nodes.every((n) => n.role === mine.role || n.newSite === undefined), "no other provider is marked")
})

test("B60 provider groups: a short parallel provider gets its own next role without crashing", () => {
  const d = design(ctx({
    enabled: ELECTRIC,
    providerShort: { "coal>power": true, "coal>power~2": true },
    providerCaps: { "coal>power": 0.001, "coal>power~2": 0.001 },
  }), { item: RED, perSecond: 1 })
  ok(byRole(d.nodes, "coal>power") !== undefined, "first provider")
  ok(byRole(d.nodes, "coal>power~2") !== undefined, "second provider")
  ok(byRole(d.nodes, "coal>power~3") !== undefined, `third provider: ${d.nodes.map((n) => `${n.role}=${n.need}`).join(",")}`)
})

/** Built steam blocks that cannot grow, their fuel enough for all of it. */
const held = (caps: { role: string; capacity: number }[]): NonNullable<DesignContext["installedSteam"]> => caps.map((c) => ({ ...c, usable: c.capacity, grows: false }))

test("B66: steam blocks that cannot grow keep their capacity and the excess goes to the next steam block", () => {
  const one = design(ctx({ enabled: ELECTRIC, installedSteam: held([{ role: "power", capacity: 1e5 }]) }), { item: RED, perSecond: 1 })
  const second = byRole(one.nodes, "power#2")!
  ok(second !== undefined && second.need > 0, `power#2 takes the excess: ${one.nodes.map((n) => `${n.role}=${n.need}`).join(",")}`)
  eq(byRole(one.nodes, "power#3"), undefined, "no third block while power#2 can still grow")

  const two = design(ctx({ enabled: ELECTRIC, installedSteam: held([{ role: "power", capacity: 1e5 }, { role: "power#2", capacity: 1e5 }]) }), { item: RED, perSecond: 1 })
  const capped = byRole(two.nodes, "power#2")!
  const third = byRole(two.nodes, "power#3")!
  ok(third !== undefined, `power#3 once power#2 cannot grow either: ${two.nodes.map((n) => `${n.role}=${n.need}`).join(",")}`)
  near(capped.capacity, 1e5, 1e-6, "power#2 keeps exactly its real capacity")
  ok(capped.need <= 1e5 + 1e-6, "power#2 is not asked to grow")
  near(1e5 + capped.need + third.need, second.need + 1e5, 1, "the blocks together carry the same excess")
  ok(two.edges.some((e) => e.to === "power#3" && e.item === "coal"), "the third block gets coal")
})

test("a power load above one steam block adds power capacity to the same production cluster", () => {
  const c = ctx({ enabled: { ...ELECTRIC, splitter: true }, researchUnitTime: 120 })
  const d = design(c, { item: RED, perSecond: 5 })
  eq(d.errors.length, 0, d.errors.join("; "))
  eq(d.clusters, 1, "the electrical load does not split production")
  const blocks = d.nodes.filter((n) => n.kind === "power")
  ok(blocks.length > 1, "more than one steam block")
  let capacity = 0
  for (const n of blocks) {
    capacity += n.capacity
    ok(n.need <= n.capacity + 1e-6, `${n.role} covers its demand`)
    ok(d.edges.some((e) => e.to === n.role && e.item === "coal"), `${n.role} gets fuel`)
  }
  ok(capacity >= d.electricW, "the pool covers the full load including its coal mines")
})

test("B286: per-cluster steam blocks that cannot grow keep their capacity and a new block takes the rest", () => {
  // acc9 seed 44444, 12 h: three clusters, each with its own steam block (no single block was big enough); all three
  // failed to grow, the per-cluster path ignored the caps, kept asking them to grow, and planned no fourth block.
  const small = (gen: string, params: Record<string, unknown>): ModuleDef => {
    // Test equipment: one boiler is the biggest steam block there is, so the design gives every cluster its own.
    if (gen === "steam-block" && ((params.boilers as number | undefined) ?? 0) > 1) error("too big")
    return generate(F, gen as GeneratorName, params)
  }
  const show = (d: Design): string => d.nodes.filter((n) => n.kind === "power").map((n) => `${n.role}=${string.format("%.3g", n.need)}/${string.format("%.3g", n.capacity)}`).join(",")
  const base = design(ctx({ enabled: ELECTRIC, make: small }), { item: RED, perSecond: 5 })
  const blocked: Record<string, number> = {}
  let total = 0
  for (const n of base.nodes) {
    if (n.kind !== "power") continue
    total += n.need
    ok(n.need > n.capacity, `per-cluster blocks short of their need (the deadlock's shape): ${show(base)}`)
    blocked[n.role] = n.capacity
  }
  const d = design(ctx({ enabled: ELECTRIC, make: small, installedSteam: held(Object.keys(blocked).sort().map((role) => ({ role, capacity: blocked[role] }))) }), { item: RED, perSecond: 5 })
  let pooled = 0
  let extra = 0
  for (const n of d.nodes) {
    if (n.kind !== "power") continue
    pooled += n.need
    if (blocked[n.role] !== undefined) ok(n.need <= blocked[n.role] + 1e-6, `${n.role} is not asked to grow: ${show(d)}`)
    else {
      extra++
      ok(n.need <= n.capacity + 1e-6, `new ${n.role} needs no more than one block makes: ${show(d)}`)
      ok(d.edges.some((e) => e.to === n.role && e.item === "coal"), `${n.role} gets coal`)
    }
  }
  ok(extra > 0, `new blocks for the rest: ${show(d)}`)
  ok(math.abs(pooled - total) < 1, `the blocks together carry the same load (${pooled} vs ${total})`)
})

test("B200: a capped steam block is not asked for the excess the next block carries (steam mode)", () => {
  const d = design(ctx({ enabled: ELECTRIC, installedSteam: held([{ role: "power", capacity: 1e5 }]) }), { item: RED, perSecond: 1 })
  const main = byRole(d.nodes, "power")!
  const second = byRole(d.nodes, "power#2")!
  ok(main.need <= 1e5 + 1e-6, `power stays at its real capacity: ${main.need}`)
  let pooled = 0
  for (const n of d.nodes) if (n.kind === "power") pooled += n.need
  ok(math.abs(pooled - (1e5 + second.need)) < 1, `the pool asks for the load once: ${pooled}`)
})

test("B184 (user, 2026-11-11): a steam block that found no shore is planned inland, its water from a water pump", () => {
  const caps = [{ role: "power", capacity: 1e5 }]
  const d = design(ctx({ enabled: ELECTRIC, installedSteam: held(caps), inlandPower: { "power#2": true } }), { item: RED, perSecond: 1 })
  const inland = byRole(d.nodes, "power#2")!
  eq(inland.params.water, "pipe", "power#2 is the inland variant")
  eq(inland.def.site, undefined, "it needs no shore")
  ok(inland.capacity > 0, "it makes power without a pump of its own")
  const water = d.edges.find((e) => e.to === "power#2" && e.item === "water")
  ok(water !== undefined && water.rate > 0, `a water edge feeds it: ${d.edges.map((e) => `${e.from}->${e.to}:${e.item}`).join(",")}`)
  eq(byRole(d.nodes, water!.from)?.generator, "water-pump", "from a water pump")
  ok(d.edges.some((e) => e.to === "power#2" && e.item === "coal"), "it still gets coal")
  eq(byRole(d.nodes, "power")?.params.water, undefined, "the shore block is unchanged")
})

test("B184: the inland steam block's water input matches its steam", () => {
  const shore = generate(F, "steam-block", { boilers: 2 })
  const inland = generate(F, "steam-block", { boilers: 2, water: "pipe" })
  near(rateOf(inland.rates.outputs, "electricity"), rateOf(shore.rates.outputs, "electricity"), 1e-6, "the same power")
  ok(rateOf(inland.rates.inputs, "water") > 0, "it takes water")
  eq(inland.ports.find((p) => p.id === "in-water")?.kind, "pipe-in", "through a pipe port")
  eq(inland.entities.some((e) => e.name === "offshore-pump"), false, "no offshore pump")
})

test("B185: a solar field unit sustains its panels' daily average, carried through the night by its accumulators", () => {
  const one = generate(F, "solar-field", { units: 1 })
  // 6 panels × 60 kW × 0.7 = 252 kW by day on average; 5 × 5 MJ carry 5 × 50 kW = 250 kW through a Nauvis night.
  near(rateOf(one.rates.outputs, "electricity"), 250000, 1, "the accumulators bound it")
  eq(rateOf(one.rates.inputs, "electricity"), 0, "the accumulators' charging is no demand")
  eq(one.site, undefined, "no site")
  const two = generate(F, "solar-field", { units: 2 })
  near(rateOf(two.rates.outputs, "electricity"), 500000, 1, "units add up")
  ok(one.requiresTech.indexOf("solar-energy") >= 0 && one.requiresTech.indexOf("electric-energy-accumulators") >= 0, `needs both techs: ${one.requiresTech.join(",")}`)
})

test("B639 (user, in-session 2026-12-30): a big solar field stands in rows close to a square and grows by whole columns", () => {
  const most = generate(F, "solar-field", solarSizes()[solarSizes().length - 1] as never)
  eq(`${most.footprint.w}x${most.footprint.h}`, "60x72", "40 units in four rows, not a 240x18 strip")
  let last = 0
  for (const s of solarSizes()) {
    const def = generate(F, "solar-field", s as never)
    near(rateOf(def.rates.outputs, "electricity"), 250000 * s.units, 1, `${s.units} units`)
    if (s.units >= 3) ok(def.footprint.w <= 2 * def.footprint.h && def.footprint.h <= 2 * def.footprint.w, `${def.footprint.w}x${def.footprint.h}`)
    ok(s.units - last <= 4, `sizes without a gap: ${last}, ${s.units}`)
    last = s.units
  }
  const small = generate(F, "solar-field", { units: 8, rows: 2 } as never)
  near(rateOf(expandModule(small, 1, F).rates.outputs, "electricity"), 2500000, 1, "one step more is a column of two units")
  eq(small.expand!.maxUnits, 5, "up to 18 units: more asks for a third row")
  eq(generate(F, "solar-field", { units: 40 }).footprint.w, 240, "a field saved before rows is still the one that stands")
})

/** B194: solar fields machines can make: their recipes, plus the battery chain (advanced oil, crude) and 3-input rows. */
const OIL_CHAIN: Partial<DesignContext> = {
  enabled: { ...ELECTRIC, "solar-panel": true, accumulator: true, "medium-electric-pole": true, "iron-stick": true, "steel-plate": true, "plastic-bar": true, sulfur: true, "basic-oil-processing": true, "advanced-oil-processing": true, "sulfuric-acid": true, battery: true },
  resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"],
  rowInputs: 3,
}

test("B185 (user, 2026-11-11): in solar mode built steam blocks keep their capacity and the rest of the power is solar", () => {
  const caps = [{ role: "power", capacity: 1e5 }]
  const d = design(ctx({ ...OIL_CHAIN, installedSteam: held(caps), solarPower: true }), { item: RED, perSecond: 1 })
  const steam = byRole(d.nodes, "power")!
  ok(steam.need <= 1e5 + 1e-6, `the built block is not asked to grow: ${steam.need}`)
  const solar = d.nodes.filter((n) => n.generator === "solar-field")
  ok(solar.length >= 1, `a solar field: ${d.nodes.map((n) => `${n.role}:${n.generator}`).join(",")}`)
  eq(solar[0].role, "power#2", "as the next power role")
  eq(d.nodes.some((n) => n.role !== "power" && n.generator === "steam-block"), false, "no new steam block")
  eq(d.edges.some((e) => solar.some((n) => n.role === e.to)), false, "nothing feeds a solar field")
  let total = 0
  for (const n of d.nodes) if (n.kind === "power") total += math.min(n.need, n.capacity)
  ok(total + 1 >= d.electricW, `the power roles carry the demand: ${total} of ${d.electricW}`)
  ok(d.techs.indexOf("solar-energy") >= 0, "solar research comes with it")
})

/** Electric mining and every solar-field building's recipe. */
const SOLAR = { ...ELECTRIC, "solar-panel": true, accumulator: true, "medium-electric-pole": true, "iron-stick": true }

test("B185 (user, 2026-11-11) / B194: the factory makes and stocks every solar-field building machines can make", () => {
  const all = (): boolean => true
  // B194: accumulators only with a battery chain (oil); medium poles (user, 2026-11-12), not wooden small ones.
  eq(powerStock(ctx({ ...OIL_CHAIN, solarPower: true }), all).map((s) => s.item).join(","), "accumulator,medium-electric-pole,solar-panel", "panels, accumulators and poles")
  eq(powerStock(ctx({ ...OIL_CHAIN, solarPower: true }), (r) => r !== "accumulator").map((s) => s.item).join(","), "medium-electric-pole,solar-panel", "each once its recipe is enabled")
  eq(powerStock(ctx({ solarPower: true, rowInputs: 3 }), all).map((s) => s.item).join(","), "medium-electric-pole,solar-panel", "no batteries without oil: no accumulator row")
})

test("B194: forced solar that machines can't build yet (no battery chain) stays steam, at the steam-mode caps", () => {
  const d = design(ctx({ enabled: SOLAR, installedSteam: [{ role: "power", capacity: 1e5, usable: 1e4, grows: false }], solarPower: true }), { item: RED, perSecond: 1 })
  eq(d.nodes.some((n) => n.generator === "solar-field"), false, `no solar field: ${d.nodes.map((n) => `${n.role}:${n.generator}`).join(",")}`)
  eq(d.nodes.some((n) => string.sub(n.role, 1, 6) === "stock:"), false, "no stock rows")
  eq(byRole(d.nodes, "power#2")?.generator, "steam-block", "a steam block for the rest")
  const extra = byRole(d.nodes, "power#2")!.need
  ok(math.abs(extra - (d.electricW - 1e5)) < 1, `power#2 takes the rest past the steam-mode cap: ${extra} of ${d.electricW}`)
})

test("B185 (user, 2026-11-11): a design with a solar field adds machine-made stock rows for its buildings", () => {
  const d = design(ctx({ ...OIL_CHAIN, installedSteam: held([{ role: "power", capacity: 1e5 }]), solarPower: true }), { item: RED, perSecond: 1 })
  const rows = d.nodes.filter((n) => string.sub(n.role, 1, 6) === "stock:").map((n) => n.role)
  rows.sort()
  eq(rows.join(","), "stock:accumulator,stock:medium-electric-pole,stock:solar-panel", "one stock row per building of a field")
  const plain = design(ctx({ ...OIL_CHAIN }), { item: RED, perSecond: 1 })
  eq(plain.nodes.some((n) => string.sub(n.role, 1, 6) === "stock:"), false, "no solar field, no stock rows")
})

test("B185 (user, 2026-11-11): new power is solar only when it builds faster than a coal mine and a belt back", () => {
  const caps = [{ role: "power", capacity: 1e5 }]
  const gen = (c: Partial<DesignContext>): string => {
    const d = design(ctx({ ...OIL_CHAIN, installedSteam: held(caps), ...c }), { item: RED, perSecond: 1 })
    return byRole(d.nodes, "power#2")?.generator ?? "none"
  }
  eq(gen({ coalDistance: 30 }), "steam-block", "a coal patch 30 tiles away: steam")
  eq(gen({ coalDistance: 5000 }), "solar-field", "the nearest free coal 5000 tiles away: solar")
  eq(gen({ coalDistance: math.huge }), "solar-field", "no free coal known: solar")
  eq(gen({}), "steam-block", "not compared without a coal distance")
  const locked = design(ctx({ enabled: ELECTRIC, installedSteam: held(caps), coalDistance: 5000 }), { item: RED, perSecond: 1 })
  eq(byRole(locked.nodes, "power#2")?.generator, "steam-block", "solar recipes not enabled: steam")
})

test("D65: a module's power demand scales with its utilization, like its inputs", () => {
  const d = design(ctx({ enabled: ELECTRIC }), { item: RED, perSecond: 1 })
  let checked = 0
  for (const n of d.nodes) {
    if (n.kind === "power" || n.kind === "labs" || n.capacity <= 0) continue
    let nameplate = 0
    for (const r of n.def.rates.inputs) if (r.kind === "power" || r.item === "electricity") nameplate += r.perSecond
    if (nameplate <= 0) continue
    // B552: a smelter's need is its full rate; its power still follows what its consumers take.
    let taken = n.need
    if (n.generator === "smelter-column") taken = d.edges.filter((e) => e.from === n.role).reduce((sum, e) => sum + e.rate, 0)
    near(n.powerW, nameplate * math.min(1, taken / n.capacity), 1e-6, `${n.role}: ${n.powerW} W of ${nameplate} at ${taken}/${n.capacity}`)
    if (taken < n.capacity - 1e-9) checked++
  }
  ok(checked > 0, "at least one module runs below its capacity")
})

test("B61 provider groups: a shared provider that cannot reach all consumers gets one parallel provider per consumer", () => {
  const keep = { [`coal@${SMELT_FE}`]: "coal*>test", [`coal@${SMELT_CU}`]: "coal*>test" }
  const c = ctx({
    enabled: ELECTRIC,
    sharing: { keep, spare: { coal: { "coal*>test": 100 } }, split: { "coal*>test": true } },
  })
  const d = design(c, { item: RED, perSecond: 1 })
  const split = d.nodes.filter((n) => n.role === "coal*>test~2" || n.role === "coal*>test~3")
  eq(split.length, 2, `two parallel providers: ${d.nodes.map((n) => n.role).join(",")}`)
  let coalEdges = 0
  for (const e of d.edges) if (e.from === "coal*>test~2" || e.from === "coal*>test~3") coalEdges++
  eq(coalEdges, 2, "one consumer feed per parallel provider")
  ok(byRole(d.nodes, "coal*>test") === undefined, "the infeasible shared group itself is not planned")
})

test("B510: a provider's split mark ends once the provider stands", () => {
  // af07fix seed 44444: coal>stock:stone-brick~2 was marked at 6.20 h, built at 6.27 h with 12 coal/s of room, and every
  // later coal consumer still got a mine of its own.
  const graph = newGraph()
  addNode(graph, { id: "n90" as never, role: "coal>brick~2", kind: "module", item: "coal", lifecycle: "built" } as never)
  addNode(graph, { id: "n91" as never, role: "coal>brick~3", kind: "module", item: "coal", lifecycle: "building" } as never)
  addNode(graph, { id: "n92" as never, role: "coal>brick~4", kind: "module", item: "coal", lifecycle: "building", builtTick: 5 } as never)
  const f = { graph, constraints: { providerSplit: { "coal>brick~4": true, "coal>brick~2": true, "coal>brick~3": true, "coal*>new": true } } } as never
  const split = openSplits(f)!
  eq(split["coal>brick~2"], undefined, "built: tapped like any other")
  eq(split["coal>brick~3"], true, "still going up: its site may still fail")
  eq(split["coal>brick~4"], undefined, "built once and growing: still standing")
  eq(split["coal*>new"], true, "not built: one provider per consumer (B61)")
  eq(openSplits({ graph } as never), undefined, "no marks")
  eq(openSplits(undefined), undefined, "no factory")
})

test("B61 provider groups: a fresh shared group marked split also gets one provider per consumer", () => {
  const role = `coal*>${SMELT_FE}`
  const d = design(ctx({
    enabled: ELECTRIC,
    sharing: { keep: {}, spare: {}, split: { [role]: true } },
  }), { item: RED, perSecond: 1 })
  const split = d.nodes.filter((n) => n.role === `${role}~2` || n.role === `${role}~3`)
  eq(split.length, 2, `two parallel fresh providers: ${d.nodes.map((n) => n.role).join(",")}`)
  ok(byRole(d.nodes, role) === undefined, "the fresh shared group is not planned as one node")
})

test("B61 provider groups: an exact failed feed is not kept; another consumer gets its own provider", () => {
  const d = design(ctx({
    enabled: ELECTRIC,
    sharing: {
      keep: { [`coal@${SMELT_FE}@in-fuel`]: "coal>old" },
      spare: {},
    },
  }), { item: RED, perSecond: 1 })
  ok(byRole(d.nodes, "coal>old") !== undefined, "the exact kept feed")
  ok(byRole(d.nodes, `coal>${SMELT_CU}`) !== undefined, "the unkept consumer gets its own provider")
})

test("B61 provider groups: a blocked exact feed overrides exact and legacy kept assignments", () => {
  const role = "coal>old"
  const d = design(ctx({
    enabled: ELECTRIC,
    sharing: {
      keep: {
        [`coal@${SMELT_FE}@in-fuel`]: role,
        [`coal@${SMELT_FE}`]: role,
        [`coal@${SMELT_CU}@in-fuel`]: role,
        [`coal@${SMELT_CU}`]: role,
      },
      spare: {},
      blocked: { [`${role}=>${SMELT_CU}.in-fuel`]: true },
    },
  }), { item: RED, perSecond: 1 })
  ok(byRole(d.nodes, role) !== undefined, "the provider keeps its feasible consumer")
  ok(byRole(d.nodes, `coal>${SMELT_CU}`) !== undefined, "the blocked consumer gets a separate provider")
  for (const e of d.edges) ok(!(e.from === role && e.to === SMELT_CU), "the blocked feed is absent")
})

test("B61 provider groups: splitting a cluster-suffixed role does not reuse that role", () => {
  const role = "coal*>test#3"
  const oldParallel = "coal*>test#2"
  const d = design(ctx({
    enabled: ELECTRIC,
    providerCaps: { [oldParallel]: 1, [role]: 1 },
    sharing: {
      keep: { [`coal@${SMELT_FE}@in-fuel`]: role, [`coal@${SMELT_CU}@in-fuel`]: role },
      spare: {},
      split: { [role]: true },
    },
  }), { item: RED, perSecond: 1 })
  ok(byRole(d.nodes, role) === undefined, `the infeasible role is not reused: ${d.nodes.map((n) => n.role).join(",")}`)
  ok(byRole(d.nodes, oldParallel) === undefined, `another built parallel role is not reused: ${d.nodes.map((n) => n.role).join(",")}`)
  let split = 0
  for (const n of d.nodes) if (string.find(n.role, `${role}~`, 1, true)[0] === 1) split++
  eq(split, 2, `two fresh parallel roles: ${d.nodes.map((n) => n.role).join(",")}`)
  ok(byRole(d.nodes, `${role}~2`) !== undefined && byRole(d.nodes, `${role}~3`) !== undefined, "the next two fresh suffixes (B68: ~N, never a #N cluster suffix)")
})

test("power roles: the steam block and its fuel supply", () => {
  ok(isPowerRole("power") && isPowerRole("power#2") && isPowerRole("coal>power") && isPowerRole("coal>power#3"), "power roles")
  ok(!isPowerRole("power-armor>labs") && !isPowerRole("coal>iron-plate>labs"), "not power roles")
})

function graphWith(d: ReturnType<typeof design>, roles: string[], capacity: Record<string, number> = {}): LogicalGraph {
  const g = newGraph()
  for (const n of d.nodes) {
    if (roles.indexOf(n.role) < 0) continue
    const cap = capacity[n.role] ?? n.capacity
    addNode(g, {
      id: moduleId(`n${g.nextId++}`),
      role: n.role,
      kind: n.kind,
      item: n.item,
      capacity: { inputs: [], outputs: [{ item: n.item, perSecond: cap }] },
      planned: { inputs: [], outputs: [] },
      powerW: n.powerW,
      lifecycle: "built",
      status: "unknown",
      createdTick: 0,
    })
  }
  return g
}

test("goal diff: from nothing, power first (the steam block, hand-fed), then labs, then the production chain", () => {
  const d = design(ctx(), { item: RED, perSecond: 10 / 60 })
  const diff = diffDesign(d, newGraph(), () => undefined)
  eq(diff.missing.length, 9, "all missing")
  const goals = goalsFrom(diff, {})
  eq(goals.map((gs) => gs.kind).join(","), "power,labs,production", "order")
  eq(goals[0].nodes.map((n) => n.role).sort().join(","), "power", "power goal (D54: no coal mine yet)")
  eq(goals[0].edges.length, 0, "no coal belt")
  eq(goals[2].nodes.length, 7, "production modules")
  ok(goals[2].techs.indexOf("automation") >= 0, "production needs automation")
  eq(goals[2].edges.length, 7, "every other flow, including red → labs")
})

test("goal diff: built power and labs leave only production; a short smelter grows (expand-first)", () => {
  const c = ctx()
  const d = design(c, { item: RED, perSecond: 10 / 60 })
  const g = graphWith(d, ["power", "coal>power", "labs"])
  const goals = goalsFrom(diffDesign(d, g, () => undefined), {})
  eq(goals.map((gs) => gs.kind).join(","), "production", "only production")
  // A higher target: the existing 4-furnace iron smelter (1.25/s) is short of 2 Fe/s.
  const d2 = design(c, { item: RED, perSecond: 1 })
  const smelter = generate(F, "smelter-column", { recipe: "iron-plate", furnaces: 4 }) as ModuleDef
  const all: string[] = []
  for (const n of d2.nodes) all.push(n.role)
  const g2 = graphWith(d2, all, { [SMELT_FE]: 1.25 })
  let id = ""
  for (const nid of g2.nodeOrder) if (g2.nodes[nid].role === SMELT_FE) id = nid
  const diff = diffDesign(d2, g2, (node) => (node === id ? smelter : undefined))
  eq(diff.grow.length, 1, "one module to grow")
  eq(diff.grow[0].role, SMELT_FE, "the iron smelter")
  near(diff.grow[0].need, 2, 1e-9, "needs 2 Fe/s")
  eq(diff.grow[0].units, 1, "one more unit (4 furnaces, +1.25/s)")
  const goals2 = goalsFrom(diff, {})
  eq(goals2[goals2.length - 1].kind, "grow", "a grow goal")
})

test("B422 (fx12 seed 11): an edge whose end is neither built nor designed starts no goal and is reported once", () => {
  const d = design(ctx(), { item: RED, perSecond: 10 / 60 })
  const clean = diffDesign(d, newGraph(), () => undefined)
  eq(clean.danglingEdges!.length, 0, "a normal design has no dangling edge")
  const lost = { ...d.edges[0], role: "gone~9=>gone~8.in-ore", from: "gone~9", to: "gone~8" }
  const diff = diffDesign({ ...d, edges: [...d.edges, lost] }, newGraph(), () => undefined)
  eq(diff.danglingEdges!.map((e) => e.role).join(","), lost.role, "reported")
  eq(diff.missingEdges.length, clean.missingEdges.length, "not a missing edge")
  const inGoals = goalsFrom(diff, {}).some((g) => g.edges.some((e) => e.role === lost.role))
  eq(inGoals ? "yes" : "no", "no", "in no goal")
  eq(newDangling("t-b422", diff).length, 1, "logged the first time")
  eq(newDangling("t-b422", diff).length, 0, "and not again")
})

test("D82 a (user, 2026-11-03): a short built smelter that can be upgraded grows by upgrading in place, not by units", () => {
  const c = ctx()
  const d2 = design(c, { item: RED, perSecond: 1 })
  const smelter = generate(F, "smelter-column", { recipe: "iron-plate", furnaces: 4 }) as ModuleDef
  const all: string[] = []
  for (const n of d2.nodes) all.push(n.role)
  const g2 = graphWith(d2, all, { [SMELT_FE]: 1.25 })
  let id = ""
  for (const nid of g2.nodeOrder) if (g2.nodes[nid].role === SMELT_FE) id = nid
  const steel = upgradedDef(smelter, F, (e) => e === "steel-furnace")!.def
  const diff = diffDesign(d2, g2, (node) => (node === id ? smelter : undefined), (node) => (node === id ? steel : undefined))
  eq(diff.grow.length, 1, "one module to grow")
  eq(diff.grow[0].upgrade, true, "by an upgrade")
  eq(diff.grow[0].units, 0, "no expansion units")
  // An upgrade that adds nothing for the item is no growth: units again.
  const same = diffDesign(d2, g2, (node) => (node === id ? smelter : undefined), (node) => (node === id ? smelter : undefined))
  eq(same.grow[0].upgrade ?? false, false, "no gain: expansion")
})

test("M7d.5 (user): power is one pool, so a short cluster block does not grow while the pool covers the need", () => {
  const d = design(ctx(), { item: RED, perSecond: 10 / 60 })
  const first = byRole(d.nodes, "power")!
  d.nodes.push({ ...first, role: "power#2", need: 30e6, capacity: 10e6, powerW: 10e6 })
  const roles = d.nodes.map((n) => n.role)
  const caps: Record<string, number> = {}
  for (const n of d.nodes) caps[n.role] = n.capacity
  caps.power = 40e6
  caps["power#2"] = 10e6
  // Cluster 3's own block is short (30 MW > 10 MW), but the installed pool (40 + 10) covers the total need.
  const diff = diffDesign(d, graphWith(d, roles, caps), () => undefined)
  for (const gr of diff.grow) ok(gr.role !== "power#2", "the short per-cluster block is not grown while the pool covers it")
  // When the pool itself is short, a short power block still gets its grow goal.
  caps.power = 10e6
  const short = diffDesign(d, graphWith(d, roles, caps), () => undefined)
  ok(short.grow.some((gr) => gr.role === "power#2"), "a real pool shortfall still grows a power block")
})

test("goal diff: a built mall (a sink planned at a utilization, no output rate) is never a growth (M6a.2)", () => {
  const d = design(ctx(), { item: RED, perSecond: 10 / 60 })
  const base = d.nodes[0]
  d.nodes.push({ ...base, role: "mall", kind: "sink", item: "mall", need: 0.25, capacity: 1, inputs: [] })
  const roles: string[] = []
  for (const n of d.nodes) roles.push(n.role)
  const diff = diffDesign(d, graphWith(d, roles, { mall: 0 }), () => undefined)
  for (const gr of diff.grow) ok(gr.role !== "mall", "the mall does not grow")
  for (const n of diff.missing) ok(n.role !== "mall", "and is not missing")
})

test("D24: an edge over its usable capacity upgrades its belt tier when researched, else splits into clusters", () => {
  // A tiny utilization cap makes the 1/3 plate/s flows overflow a yellow belt (usable 0.3/s).
  const tight = { utilization: 0.02 }
  const split = design(ctx({}, tight), { item: RED, perSecond: 10 / 60 })
  eq(split.clusters, 2, "parallel-route × 2 → two production clusters")
  ok(byRole(split.nodes, "labs") !== undefined && byRole(split.nodes, "labs#2") !== undefined, "two lab arrays (cluster 1 keeps the plain roles)")
  for (const e of split.edges) if (!isPowerRole(e.to) && split.nodes.find((n) => n.role === e.to)?.generator !== "smelter-column") ok(e.rate <= 0.3 + 1e-9, `edge ${e.role} ${e.rate}/s fits after the split`)
  let remedies = 0
  for (const [, v] of pairs(split.overflow)) if (string.find(v as string, "parallel", 1, true)[0] !== undefined) remedies++
  ok(remedies > 0, "remedy recorded")
  const up = design(ctx({ researched: { "logistics-2": true } }, tight), { item: RED, perSecond: 10 / 60 })
  eq(up.clusters, 1, "no split with fast belts available")
  let fast = 0
  for (const e of up.edges) if (e.belt === "fast-transport-belt") fast++
  ok(fast > 0, "overflowing edges ride fast belts")
})

test("a module that cannot grow big enough splits the target into clusters", () => {
  // 300 red/min = 5/s; a red line tops out at 10 units = 2 red/s.
  const d = design(ctx(), { item: RED, perSecond: 5 })
  eq(d.clusters, 3, "three clusters")
  for (const n of d.nodes) if (n.generator === "red-line") ok(n.capacity + 1e-9 >= n.need, `${n.role} covers its share`)
})

test("B189: a node shared by cluster walks has one edge per role, at the summed rate", () => {
  // The robot chain's circuit row serves the stock rows of every walk (6 repeated edges before the fix).
  const enabled = { ...ELECTRIC, "steel-plate": true, "engine-unit": true, "advanced-circuit": true, "plastic-bar": true, sulfur: true, "chemical-science-pack": true, "basic-oil-processing": true, "advanced-oil-processing": true, lubricant: true, "sulfuric-acid": true, battery: true, "electric-engine-unit": true, "flying-robot-frame": true, "construction-robot": true, roboport: true }
  const c = ctx({ enabled, resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"], assemblers: ["assembling-machine-1", "assembling-machine-2"], rowInputs: 4, packs: [RED, "logistic-science-pack", "chemical-science-pack"] })
  const stock = robotStock((t) => t === "construction-robotics", (r) => enabled[r as keyof typeof enabled] === true)
  {
    const d = design(c, { item: "chemical-science-pack", perSecond: 10 / 60, stock })
    const seen: Record<string, boolean> = {}
    const dups: string[] = []
    for (const e of d.edges) {
      if (seen[e.role]) dups.push(e.role)
      seen[e.role] = true
    }
    eq(dups.length, 0, `no repeated edge: ${dups.slice(0, 2).join(", ")}`)
  }
})

test("B189: mergeSharedEdges adds the copies' rates and keeps a copy's faster belt", () => {
  const base = { item: "iron-plate", from: "a", fromPort: "out", to: "b", toPort: "in", belt: "transport-belt" }
  const edges: DesignEdge[] = [
    { ...base, role: "a=>b.in", rate: 1, headroomRate: 2, decision: { action: "none" } },
    { ...base, role: "c=>b.in", rate: 3, headroomRate: 6, decision: { action: "none" } },
    { ...base, role: "a=>b.in", rate: 2, headroomRate: 4, belt: "fast-transport-belt", decision: { action: "upgrade-tier", belt: "fast-transport-belt", usable: 30 } },
  ]
  mergeSharedEdges(edges)
  eq(edges.length, 2, "one edge per role")
  eq(edges[0].rate, 3, "rates add")
  eq(edges[0].headroomRate, 6, "headroom rates add")
  eq(edges[0].belt, "fast-transport-belt", "the upgraded copy's belt")
  eq(edges[1].role, "c=>b.in", "order kept")
})

test("splitter-tap topology: one producer per item, sized for every consumer", () => {
  const d = design(ctx({ enabled: ELECTRIC }, { topology: "splitter-tap" }), { item: RED, perSecond: 10 / 60 })
  let coal = 0
  for (const n of d.nodes) if (n.item === "coal") coal++
  eq(coal, 1, "one coal outpost")
  let coalEdges = 0
  for (const e of d.edges) if (e.item === "coal") coalEdges++
  eq(coalEdges, 3, "feeding both smelters and the steam block")
})

// M6: the green line is curated (an inserter has three ingredients); T1 uses a stub with its measured rates.
const GREEN = "logistic-science-pack"
const GREEN_ID = "green-line-hellpet"
function greenStub(): ModuleDef {
  return {
    id: GREEN_ID,
    source: "curated",
    footprint: { w: 19, h: 12 },
    entities: [],
    ports: [
      { id: "out", kind: "belt-out", pos: { x: 0.5, y: 6.5 }, dir: 12, item: GREEN },
      { id: "in-copper-plate", kind: "belt-in", pos: { x: 18.5, y: 0.5 }, dir: 12, item: "copper-plate" },
      { id: "in-iron-plate", kind: "belt-in", pos: { x: 18.5, y: 5.5 }, dir: 12, item: "iron-plate" },
    ],
    recipe: GREEN,
    machines: [{ name: "assembling-machine-1", count: 11 }],
    rates: {
      inputs: [
        { item: "iron-plate", perSecond: 0.28 * 5.5 },
        { item: "copper-plate", perSecond: 0.28 * 1.5 },
        { item: "electricity", perSecond: 900000, kind: "power" },
      ],
      outputs: [{ item: GREEN, perSecond: 0.28 }],
    },
    requiresTech: ["logistic-science-pack", "logistics"],
    rotatable: true,
  } as unknown as ModuleDef
}

function greenCtx(changes: Partial<DesignContext> = {}): DesignContext {
  const make = (gen: string, params: Record<string, unknown>): ModuleDef => (gen === "curated" ? greenStub() : (generate(F, gen as GeneratorName, params) as ModuleDef))
  return ctx({ curated: { [GREEN]: GREEN_ID }, researchUnitTime: 30, make, enabled: ELECTRIC, ...changes })
}

const STAGE2 = { item: RED, perSecond: 0.55, also: [{ item: GREEN, perSecond: 0.55 }] }

test("M6: green science comes from the curated line (its chain has no generator for inserters)", () => {
  const c = greenCtx()
  eq(producerFor(c, GREEN), "curated", "green: curated")
  eq(producerFor(c, RED), "red-line", "red: still the generator (generators first)")
  eq(producerFor(c, "iron-plate"), "smelter-column", "plates: generators")
})

test("a capped producer with merge routing adds capacity for its own item", () => {
  const c = greenCtx({ sharing: { keep: {}, spare: {} }, minTopUp: 0.05 })
  const d = design(c, { item: RED, perSecond: 0.2, also: [{ item: GREEN, perSecond: 0.3 }] })
  eq(d.errors.length, 0, d.errors.join("; "))
  eq(d.clusters, 1, "the red chain and labs stay together")
  eq(d.nodes.filter((n) => n.item === RED).length, 1, "one red line")
  const green = d.nodes.filter((n) => n.item === GREEN)
  eq(green.length, 2, "only green needs a parallel science producer")
  for (const n of green) ok(n.need <= n.capacity + 1e-9, n.role)
  const feeds = d.edges.filter((e) => e.item === GREEN && e.to === "labs")
  eq(feeds.length, 2, "two feeds to the same port")
  near(feeds[0].rate + feeds[1].rate, 0.3, 1e-9, "full target, including the small planned residual")
  eq(feeds[1].merge, true, "the residual joins the first feed")
})

test("M6: 30 + 30/min (+10%) splits into two clusters around one steam block; cluster 1 keeps the stage-1 roles", () => {
  const d = design(greenCtx(), STAGE2)
  eq(d.errors.length, 0, d.errors.join("; "))
  eq(d.clusters, 2, "a green line makes 0.28/s: two clusters")
  const labs = byRole(d.nodes, "labs")!
  eq(labs.params.labs, 10, "labs = 2⌈0.275 · 30 s / 2⌉")
  ok(byRole(d.nodes, "labs#2") !== undefined, "second lab array")
  eq(labs.inputs.length, 2, "labs take red and green")
  const g1 = byRole(d.nodes, `${GREEN}>labs`)!
  eq(g1.generator, "curated", "green line in cluster 1")
  ok(byRole(d.nodes, `${GREEN}>labs#2`) !== undefined, "green line in cluster 2")
  ok(byRole(d.nodes, `${RED}>labs`) !== undefined && byRole(d.nodes, `${RED}>labs#2`) !== undefined, "a red line per cluster")
  ok(byRole(d.nodes, `iron-plate>${GREEN}>labs`) !== undefined, "the green line's iron smelter")
  ok(byRole(d.nodes, "power") !== undefined, "one steam block")
  eq(byRole(d.nodes, "power#2"), undefined, "no second steam block")
  let demand = 0
  for (const n of d.nodes) if (n.kind !== "power") demand += n.powerW
  ok(byRole(d.nodes, "power")!.capacity + 1e-6 >= demand, `the steam block covers both clusters (${byRole(d.nodes, "power")!.capacity} W ≥ ${demand} W)`)
  for (const e of d.edges) if (e.item === GREEN) near(e.rate, 0.275, 1e-9, "each green line feeds its labs half the target")
})

test("M6: the stage-2 diff on a built stage-1 factory grows the labs and plans the green chain, then cluster 2", () => {
  const c = greenCtx()
  const s1 = design(greenCtx({ researchUnitTime: 15 }), { item: RED, perSecond: 10 / 60 })
  const all: string[] = []
  for (const n of s1.nodes) all.push(n.role)
  const g = graphWith(s1, all)
  const labDef = generate(F, "lab-array", byRole(s1.nodes, "labs")!.params) as ModuleDef
  let labsId = ""
  for (const id of g.nodeOrder) if (g.nodes[id].role === "labs") labsId = id
  const d = design(c, STAGE2)
  const diff = diffDesign(d, g, (node) => (node === labsId ? labDef : undefined))
  let labsGrow: { units: number; need: number; have: number } | undefined
  for (const gr of diff.grow) if (gr.role === "labs") labsGrow = gr
  ok(labsGrow !== undefined, "the labs grow")
  eq(labsGrow!.have, 4, "4 labs built")
  eq(labsGrow!.need, 10, "10 wanted")
  eq(labsGrow!.units, 3, "3 units of 2 labs")
  const goals = goalsFrom(diff, {})
  const kinds = goals.map((gs) => (gs.kind === "production" ? `production#${gs.cluster}` : gs.kind))
  ok(kinds.indexOf("production#1") >= 0 && kinds.indexOf("production#2") >= 0, `production per cluster: ${kinds.join(",")}`)
  ok(kinds.indexOf("production#1") < kinds.indexOf("production#2"), "cluster 1 first")
  for (const gs of goals) {
    if (gs.kind !== "production" || gs.cluster !== 1) continue
    for (const n of gs.nodes) ok(string.find(n.role, "#", 1, true)[0] === undefined, `cluster-1 goal holds only cluster-1 roles (${n.role})`)
    ok(byRole(gs.nodes, `${GREEN}>labs`) !== undefined, "cluster 1 builds its green line")
  }
})

function keepOf(d: ReturnType<typeof design>): Record<string, string> {
  const keep: Record<string, string> = {}
  for (const e of d.edges) keep[`${e.item}@${e.to}`] = e.from
  return keep
}

test("B19: new smelters share a coal outpost; stage-1 smelters keep theirs", () => {
  const s1 = design(greenCtx({ researchUnitTime: 15 }), { item: RED, perSecond: 10 / 60 })
  const d = design(greenCtx({ sharing: { keep: keepOf(s1), spare: {} } }), STAGE2)
  eq(d.errors.length, 0, d.errors.join("; "))
  const coal = d.nodes.filter((n) => n.item === "coal")
  const roles = coal.map((n) => n.role).sort()
  ok(byRole(d.nodes, `coal>${SMELT_FE}`) !== undefined && byRole(d.nodes, `coal>${SMELT_CU}`) !== undefined, "stage-1 smelters keep their own coal")
  ok(byRole(d.nodes, "coal>power") !== undefined, "power keeps its own")
  let shared = 0
  for (const n of coal) if (string.find(n.role, "coal*>", 1, true)[0] === 1) shared++
  eq(d.clusters, 1, "the second green line fits in the existing cluster")
  eq(shared, 1, `one shared coal producer for the new smelters: ${roles.join(" | ")}`)
  eq(coal.length, 4, "2 kept + power + 1 shared")
  const p2p = design(greenCtx(), STAGE2)
  ok(p2p.nodes.filter((n) => n.item === "coal").length >= 9, "point-to-point: one per smelter")
})

test("B19: one coal outpost feeds both smelter columns and the power block (power's outpost has room)", () => {
  // Power and its coal outpost are built (point-to-point, before splitters); production comes with splitters.
  const s0 = design(ctx({ enabled: ELECTRIC }), { item: RED, perSecond: 10 / 60 })
  const powerCoal = byRole(s0.nodes, "coal>power")!
  const keep = { "coal@power": "coal>power" }
  let used = 0
  for (const e of s0.edges) if (e.from === "coal>power") used += e.rate
  const room = powerCoal.capacity - used
  ok(room > 0.1, `the steam block's coal outpost has room (${room}/s)`)
  const d = design(ctx({ enabled: ELECTRIC, sharing: { keep, spare: { coal: { "coal>power": room } } } }), { item: RED, perSecond: 10 / 60 })
  eq(d.errors.length, 0, d.errors.join("; "))
  const coal = d.nodes.filter((n) => n.item === "coal")
  eq(coal.length, 1, `one coal producer: ${coal.map((n) => n.role).join(" | ")}`)
  eq(coal[0].role, "coal>power", "the steam block's")
  const fed = d.edges.filter((e) => e.from === "coal>power").map((e) => e.to).sort()
  eq(fed.join(","), [SMELT_CU, SMELT_FE, "power"].sort().join(","), "feeds both smelters and the steam block")
  near(coal[0].need, d.edges.filter((e) => e.from === "coal>power").reduce((a, e) => a + e.rate, 0), 1e-9, "sized for all three after accounting for mining power")
  // Without room the smelters share one new outpost: 2 mines instead of 3.
  const tight = design(ctx({ enabled: ELECTRIC, sharing: { keep, spare: {} } }), { item: RED, perSecond: 10 / 60 })
  eq(tight.nodes.filter((n) => n.item === "coal").length, 2, "power's own + one shared")
})

test("M7d.5: a pumpjack field's spare is its well capacity, not its planned draw", () => {
  // Measured on seed 11: 15 pumpjacks made ~210 crude/s while the six crude edges planned 42/s. Using `planned` made the
  // field look full and the design added another field for demand that did not exist.
  const node = {
    role: "crude-oil*>oil-complex",
    item: "crude-oil",
    generator: "pumpjack-field",
    capacity: { inputs: [], outputs: [{ item: "crude-oil", perSecond: 210 }] },
    planned: { inputs: [], outputs: [{ item: "crude-oil", perSecond: 42 }] },
  }
  near(spareForNode(node as never, 42), 168, 1e-9, "rated capacity minus draw")
  near(spareForNode(node as never, 42, 180), 138, 1e-9, "a live potential overrides the plan-time rating")
  const row = { ...node, generator: "assembler-row" }
  near(spareForNode(row as never, 42), 168, 1e-9, "B552: every producer offers its machines' full rate")
  const smelter = { ...node, generator: "smelter-column" }
  near(spareForNode(smelter as never, 42), 168, 1e-9, "B552: a smelter offers all its furnaces")
  near(spareForNode({ ...node, generator: "mining-outpost", measured: { missing: { depleted: 0.5 } } } as never, 42), 63, 1e-9, "B552: a mine offers its drills that still have ore")
  const water = { ...node, item: "water", generator: "water-pump", capacity: { inputs: [], outputs: [{ item: "water", perSecond: 1200 }] }, planned: { inputs: [], outputs: [{ item: "water", perSecond: 60 }] } }
  near(spareForNode(water as never, 60), 1140, 1e-9, "a water pump's spare is its pump capacity")
})

test("B552: a smelter and its ore are planned for all its furnaces; spare is taken from the nearest provider", () => {
  const d = design(ctx({ enabled: ELECTRIC, sharing: { keep: {}, spare: {} } }), { item: RED, perSecond: 10 / 60 })
  eq(d.errors.length, 0, d.errors.join("; "))
  const smelters = d.nodes.filter((n) => n.generator === "smelter-column")
  ok(smelters.length > 0, "there are smelters")
  for (const n of smelters) {
    const ore = n.def.rates.inputs.find((r) => r.item.endsWith("-ore"))!
    let fed = 0
    for (const e of d.edges) if (e.to === n.role && e.item === ore.item) fed += e.rate
    near(fed, ore.perSecond, 1e-6, `${n.role}'s ore belts bring all it can smelt`)
  }
  const spare = { coal: { "coal>a": 100, "coal>b": 100 } }
  const from = (a: number, b: number): string[] =>
    design(ctx({ enabled: ELECTRIC, sharing: { keep: {}, spare, at: { "coal>a": { x: a, y: 0 }, "coal>b": { x: b, y: 0 } }, center: { x: 0, y: 0 } } }), { item: RED, perSecond: 10 / 60 }).edges.filter((e) => e.item === "coal").map((e) => e.from)
  ok(from(500, 10).every((p) => p === "coal>b"), "the near one, not the first by name")
  ok(from(10, 500).every((p) => p === "coal>a"), "and the other way round")
})

test("B552: idle machines are used before a new producer is planned, and only real need goes up the chain", () => {
  const g = newGraph()
  const row = (id: string, kind: string, item: string, out: number, inp?: [string, number]) =>
    addNode(g, { id: moduleId(id), role: id, kind, item, capacity: { inputs: inp !== undefined ? [{ item: inp[0], perSecond: inp[1] }] : [], outputs: [{ item, perSecond: out }] }, planned: { inputs: [], outputs: [{ item, perSecond: 0.4 }] }, powerW: 0, lifecycle: "built" } as never)
  row("mine", "outpost", "iron-ore", 20)
  row("smelter", "module", "iron-plate", 15, ["iron-ore", 15])
  row("gears", "module", "iron-gear-wheel", 4, ["iron-plate", 8])
  row("rows", "module", "transport-belt", 1, ["iron-gear-wheel", 1])
  const belt = (from: string, to: string, item: string, plannedRate: number) => addEdge(g, { id: `${from}-${to}`, role: `${from}=>${to}.in`, kind: "belt", item, from: moduleId(from), to: moduleId(to), toPort: "in", plannedRate } as never)
  belt("mine", "smelter", "iron-ore", 0.4)
  belt("smelter", "gears", "iron-plate", 0.4)
  belt("gears", "rows", "iron-gear-wheel", 1)
  const s = sharing({ config: { factorySharedProviders: 1 } as never, force: {} as never }, { faction: "x", graph: g, layout: newLayout() } as never, 0, true)!
  near(s.spare["iron-gear-wheel"].gears, 3, 1e-9, "the gear row: its 4/s less the 1/s taken")
  near(s.spare["iron-plate"].smelter, 13, 1e-9, "the smelter: the gears made need 2/s, not the 0.4/s the belt was laid for nor the 8/s the row could use")
  near(s.spare["iron-ore"].mine, 5, 1e-9, "the mine is planned for the whole smelter")
})

test("M7d.5: a spare provider whose old consumer is not in this walk still takes a new consumer", () => {
  // The robot chain's new sulfur row needed water. A built water line with spare ran beside its port, but its old
  // consumer (an earlier sulfur row) was not part of the new goal, so `spare` was never offered and the design planned
  // a new water pump/line through the built block. Fresh demands now try every spare provider of the item.
  const d = design(ctx({ enabled: ELECTRIC, sharing: { keep: {}, spare: { coal: { "coal>power": 100 } } } }), { item: RED, perSecond: 10 / 60 })
  eq(d.errors.length, 0, d.errors.join("; "))
  const coal = d.nodes.filter((n) => n.item === "coal")
  eq(coal.length, 1, `one coal provider: ${coal.map((n) => n.role).join(" | ")}`)
  eq(coal[0].role, "coal>power", "the spare built provider")
  ok(d.edges.filter((e) => e.from === "coal>power").length >= 3, "it feeds the power block and the smelters")
})

test("P36 (b): when a new coal outpost can't be placed, new consumers tap the nearest built one, which grows", () => {
  const s1 = design(greenCtx({ researchUnitTime: 15 }), { item: RED, perSecond: 10 / 60 })
  const keep = keepOf(s1)
  const d = design(greenCtx({ sharing: { keep, spare: {}, fallback: { coal: ["coal>power", `coal>${SMELT_FE}`] } } }), STAGE2)
  eq(d.errors.length, 0, d.errors.join("; "))
  const coal = d.nodes.filter((n) => n.item === "coal")
  const roles = coal.map((n) => n.role).sort()
  for (const n of coal) ok(string.find(n.role, "coal*>", 1, true)[0] === undefined, `no new shared coal producer (${n.role})`)
  eq(coal.length, 3, `only the built ones: ${roles.join(" | ")}`)
  let seen = 0
  for (const n of d.nodes) if (n.role === "coal>power") seen++
  eq(seen, 1, "the tapped producer appears once")
  let fed = 0
  let into = 0
  for (const e of d.edges) {
    if (e.from !== "coal>power") continue
    fed += e.rate
    into++
  }
  ok(into >= 3, `the steam block's outpost feeds the new consumers (${into} edges)`)
  near(byRole(d.nodes, "coal>power")!.need, fed, 1e-6, "its need is every edge it feeds (the diff grows it)")
  // Unchanged without a fallback: new shared producers.
  const plain = design(greenCtx({ sharing: { keep, spare: {} } }), STAGE2)
  ok(plain.nodes.filter((n) => string.find(n.role, "coal*>", 1, true)[0] === 1).length >= 1, "without it, a new shared outpost")
})

test("M6: a steam block that can't grow gets a second one (power#2) for the excess, with its own coal", () => {
  const d0 = design(greenCtx(), STAGE2)
  const cap = 1.8e6
  ok(byRole(d0.nodes, "power")!.need > cap, "the design needs more than one boiler")
  const d = design(greenCtx({ installedSteam: held([{ role: "power", capacity: cap }]) }), STAGE2)
  eq(d.errors.length, 0, d.errors.join("; "))
  const p2 = byRole(d.nodes, "power#2")
  ok(p2 !== undefined, "second steam block")
  ok(p2!.capacity + 1e-6 >= byRole(d.nodes, "power")!.need - cap, `covers the excess (${p2!.capacity} W)`)
  ok(byRole(d.nodes, "coal>power#2") !== undefined, "its own coal")
  ok(isPowerRole("power#2") && isPowerRole("coal>power#2"), "power roles")
})

test("B247: a lab array that cannot grow keeps its built labs and parallel ones take the rest of the packs", () => {
  const full = design(greenCtx(), STAGE2)
  const labs = byRole(full.nodes, "labs")!
  ok(labs !== undefined && byRole(full.nodes, "labs/2") === undefined, "one lab array while it can grow")
  const want = labs.params.labs as number
  const d = design(greenCtx({ providerShort: { labs: true }, labCounts: { labs: 2 } }), STAGE2)
  eq(d.errors.length, 0, d.errors.join("; "))
  const a = byRole(d.nodes, "labs")!
  const b = byRole(d.nodes, "labs/2")
  ok(b !== undefined, "a parallel lab array")
  eq(a.params.labs, 2, "the built one keeps exactly its labs")
  ok(math.abs(a.need + b!.need - labs.need) < 1e-6, `together they take the whole target (${a.need} + ${b!.need})`)
  ok((b!.params.labs as number) + 2 >= want, `the second covers the rest (${b!.params.labs as number} + 2 of ${want})`)
  let wantRed = 0
  for (const e of full.edges) if (e.item === RED && e.to === "labs") wantRed += e.rate
  let red = 0
  for (const e of d.edges) if (e.item === RED && (e.to === "labs" || e.to === "labs/2")) red += e.rate
  ok(wantRed > 0 && math.abs(red - wantRed) < 1e-6, `cluster 1's red packs go to both arrays (${red} of ${wantRed}/s)`)
  // The second one short too: a third takes what is left.
  const d3 = design(greenCtx({ providerShort: { labs: true, "labs/2": true }, labCounts: { labs: 2, "labs/2": 2 } }), STAGE2)
  ok(byRole(d3.nodes, "labs/3") !== undefined, "a third array when the second is short too")
})

test("B68: a parallel fuel provider of power never shares a role with the coal supply of power#2", () => {
  // Seeds 5387208/8646103/7718665: parallelRole("coal>power") was "coal>power#2", the point-to-point role of power#2's
  // coal. The design merged the two into one node feeding both blocks, so the built parallel mine (which feeds power)
  // read as power#2's coal: "coal>power#2 short (2/3.33): cannot grow", and power#2 never got a coal belt of its own.
  const d = design(greenCtx({ installedSteam: held([{ role: "power", capacity: 1.8e6 }]), providerShort: { "coal>power": true }, providerCaps: { "coal>power": 0.05 } }), STAGE2)
  eq(d.errors.length, 0, d.errors.join("; "))
  ok(byRole(d.nodes, "power#2") !== undefined, "second steam block")
  const into: Record<string, string[]> = {}
  for (const e of d.edges) if (e.item === "coal" && isPowerRole(e.to) && string.match(e.to, "^power")[0] !== undefined) {
    into[e.from] ??= []
    into[e.from].push(e.to)
  }
  for (const [from, tos] of pairs(into)) ok((tos as string[]).length === 1, `${from as string} feeds one steam block: ${(tos as string[]).join(",")}`)
  ok(into["coal>power"] !== undefined, "the old provider feeds power")
  let parallel = 0
  let second = 0
  for (const [from, tos] of pairs(into)) {
    if (from === "coal>power") continue
    if ((tos as string[])[0] === "power") parallel++
    if ((tos as string[])[0] === "power#2") second++
  }
  ok(parallel >= 1, "a parallel provider feeds power")
  ok(second >= 1, "power#2 has its own coal")
  ok(isPowerRole("coal>power~2") && isPowerRole("coal>power#2~3"), "parallel fuel providers are power roles")
})

test("M6: a cluster-1 module that can't grow caps cluster 1's share; the other clusters make the rest", () => {
  // Cluster 1's labs stay at 4 of the 10 wanted: it takes 0.4 of its half, 0.2 of the target.
  const d = design(greenCtx({ cluster1Max: 0.2 }), STAGE2)
  eq(d.errors.length, 0, d.errors.join("; "))
  eq(byRole(d.nodes, "labs")!.params.labs, 4, "cluster 1 keeps 4 labs")
  let green1 = 0
  let rest = 0
  for (const e of d.edges) {
    if (e.item !== GREEN) continue
    if (e.to === "labs") green1 += e.rate
    else rest += e.rate
  }
  near(green1, 0.2 * 0.55, 1e-9, "cluster 1's green share")
  near(green1 + rest, 0.55, 1e-9, "the whole target is still planned")
  ok(d.clusters >= 3, `more clusters for the rest (${d.clusters}): a green line makes 0.28/s`)
})

test("B20: a build escalates after N leftover-ghost rounds that placed nothing; progress resets the count", () => {
  let stuck: number | undefined = undefined
  let last: number | undefined = undefined
  const seq = [5, 5, 5, 4, 4, 4, 4]
  const out: string[] = []
  for (const left of seq) {
    const r = stuckRounds(stuck, last, left, 3)
    stuck = r.stuck
    last = left
    out.push(r.escalate ? "E" : tostring(r.stuck))
  }
  eq(out.join(","), "0,1,2,0,1,2,E", "rounds 2-3 stuck, progress at 4 resets, escalates at the third stuck round")
  eq(stuckRounds(100, 1, 1, 0).escalate, false, "0 = never")
})

test("B77: the design cache key changes when a goal adds only connections (vps-b76-r4410923 g19 → g20)", () => {
  const d = design(ctx(), { item: RED, perSecond: 10 / 60 })
  const g = graphWith(d, d.nodes.map((n) => n.role))
  const e = d.edges[0]
  const before = designGraphKey(g)
  const from = g.nodeOrder.find((id) => g.nodes[id].role === e.from)!
  const to = g.nodeOrder.find((id) => g.nodes[id].role === e.to)!
  addEdge(g, { id: `flow:${e.role}`, role: e.role, kind: "belt", item: e.item, from: moduleId(from), fromPort: e.fromPort, to: moduleId(to), toPort: e.toPort, plannedRate: e.rate, physical: [] } as never)
  ok(designGraphKey(g) !== before, "a new edge changes the key")
  // The diff a stale key would have served lists the built edge as missing; the fresh one does not.
  const missing = diffDesign(d, g, () => undefined).missingEdges.map((x) => x.role)
  ok(missing.indexOf(e.role) < 0, "the built edge is not missing")
})

test("B78: a node folded into a shared mine connects through that mine's module (vps-b77a 2034469 n22 → n16)", () => {
  const g = newGraph()
  const node = (id: string, alias?: string) => addNode(g, { id: moduleId(id), role: id, kind: "outpost", item: "iron-ore", capacity: { inputs: [], outputs: [] }, planned: { inputs: [], outputs: [] }, powerW: 0, lifecycle: "built", status: "unknown", createdTick: 0, alias: alias !== undefined ? moduleId(alias) : undefined })
  node("n16")
  node("n22", "n16")
  node("n30")
  const layout: Record<string, boolean> = { n16: true }
  const has = (id: string): boolean => layout[id] === true
  eq(connectModule(g, "n22", has), "n16", "the alias's module")
  eq(connectModule(g, "n16", has), "n16", "a module of its own")
  eq(connectModule(g, "n30", has), undefined, "no module, no alias")
  // B431: they go with that mine, also through another shared node; nothing else does.
  node("n31", "n22")
  eq(sharersOf(g, ["n16"]).join(","), "n22,n31", "the nodes that shared the removed mine")
  eq(sharersOf(g, ["n30"]).length, 0, "a mine nobody shares")
})

test("B80: a consumer moved whole to a parallel provider stays on its short provider when its port takes no merge (vps-b79-r1459426)", () => {
  const keep = { [`coal@${SMELT_FE}`]: "coal*>test", [`coal@${SMELT_CU}`]: "coal*>test" }
  const base = { enabled: ELECTRIC, sharing: { keep, spare: {} }, providerShort: { "coal*>test": true }, providerCaps: { "coal*>test": 0.001 } }
  const before = design(ctx(base), { item: RED, perSecond: 1 })
  // The short provider keeps a sliver; the consumer past its capacity moves whole to coal*>test~2 (no merge flag).
  const whole = before.edges.find((e) => e.from === "coal*>test~2" && e.merge !== true)
  ok(whole !== undefined, `a consumer moved whole: ${before.edges.filter((e) => e.item === "coal").map((e) => `${e.from}->${e.to}${e.merge ? " (merge)" : ""}`).join(", ")}`)
  const port = `${whole!.to}.${whole!.toPort}`
  const after = design(ctx({ ...base, noMerge: { [port]: true } }), { item: RED, perSecond: 1 })
  ok(!after.edges.some((e) => e.from === "coal*>test~2" && e.to === whole!.to), "no second feed into the no-merge port")
  ok(after.edges.some((e) => e.from === "coal*>test" && e.to === whole!.to), "its short provider keeps it whole")
  eq(after.errors.length, 0, after.errors.join("; "))
})

test("D68: a split coal group taps the fallback producer instead of one new mine per consumer (vps-b80d 1264816)", () => {
  const keep = { [`coal@${SMELT_FE}`]: "coal*>test", [`coal@${SMELT_CU}`]: "coal*>test" }
  const split = design(ctx({ enabled: ELECTRIC, sharing: { keep, spare: {}, split: { "coal*>test": true } } }), { item: RED, perSecond: 1 })
  ok(split.nodes.some((n) => n.role === "coal*>test~2"), "without a fallback: parallel providers")
  const d = design(ctx({ enabled: ELECTRIC, sharing: { keep, spare: {}, split: { "coal*>test": true }, fallback: { coal: ["coal>power"] } } }), { item: RED, perSecond: 1 })
  ok(!d.nodes.some((n) => string.find(n.role, "coal*>test", 1, true)[0] !== undefined), `no parallel coal providers: ${d.nodes.map((n) => n.role).join(",")}`)
  for (const smelter of [SMELT_FE, SMELT_CU]) ok(d.edges.some((e) => e.from === "coal>power" && e.to === smelter), `${smelter} taps coal>power`)
  eq(d.errors.length, 0, d.errors.join("; "))
})

test("D68: a belt draws what is planned on it", () => {
  const g = newGraph()
  addNode(g, { id: moduleId("m"), role: "coal>power", kind: "outpost", item: "coal", capacity: { inputs: [], outputs: [{ item: "coal", perSecond: 1 }] }, planned: { inputs: [], outputs: [] }, powerW: 0, lifecycle: "built", status: "unknown", createdTick: 0 })
  addNode(g, { id: moduleId("p"), role: "power", kind: "power", item: "electricity", capacity: { inputs: [], outputs: [] }, planned: { inputs: [], outputs: [] }, powerW: 0, lifecycle: "built", status: "unknown", createdTick: 0 })
  addEdge(g, { id: "e", role: "coal>power=>power.in-fuel", kind: "belt", item: "coal", from: moduleId("m"), to: moduleId("p"), plannedRate: 0.189, physical: [] })
  near(edgeDraw(g.edges["e"], g), 0.189, 1e-9, "the plan")
})

test("M7c: a consumer's measured draw counts when it is above the plan (user-approved 2026-11-01)", () => {
  const g = newGraph()
  addNode(g, { id: moduleId("m"), role: "coal>power", kind: "outpost", item: "coal", capacity: { inputs: [], outputs: [{ item: "coal", perSecond: 1 }] }, planned: { inputs: [], outputs: [] }, powerW: 0, lifecycle: "built", status: "unknown", createdTick: 0 })
  addNode(g, { id: moduleId("p"), role: "power", kind: "power", item: "electricity", capacity: { inputs: [], outputs: [] }, planned: { inputs: [], outputs: [] }, powerW: 0, lifecycle: "built", status: "unknown", createdTick: 0 })
  addEdge(g, { id: "e", role: "coal>power=>power.in-fuel", kind: "belt", item: "coal", from: moduleId("m"), to: moduleId("p"), plannedRate: 0.189, physical: [] })
  g.edges["e"].measuredRate = 0.9
  near(edgeDraw(g.edges["e"], g), 0.9, 1e-9, "measured")
  g.edges["e"].measuredRate = 0.05
  near(edgeDraw(g.edges["e"], g), 0.189, 1e-9, "a draw below the plan still reserves the plan")
})

test("B366: labs take what arrives, so their draw above the plan is not demand (proposed)", () => {
  const g = newGraph()
  addNode(g, { id: moduleId("m"), role: `${RED}>labs`, kind: "module", item: RED, capacity: { inputs: [], outputs: [{ item: RED, perSecond: 1 }] }, planned: { inputs: [], outputs: [] }, powerW: 0, lifecycle: "built", status: "unknown", createdTick: 0 })
  addNode(g, { id: moduleId("l"), role: "labs", kind: "labs", item: "research-unit", capacity: { inputs: [], outputs: [] }, planned: { inputs: [], outputs: [] }, powerW: 0, lifecycle: "built", status: "unknown", createdTick: 0 })
  addEdge(g, { id: "e", role: `${RED}>labs=>labs.in-${RED}`, kind: "belt", item: RED, from: moduleId("m"), to: moduleId("l"), plannedRate: 0.5, physical: [] })
  g.edges["e"].measuredRate = 0.9
  near(edgeDraw(g.edges["e"], g), 0.5, 1e-9, "planned 0.5, not the 0.9 the labs took")
})

test("B367: labs fed what their feeds were planned for are not short, though they read starved (proposed)", () => {
  const g = newGraph()
  addNode(g, { id: moduleId("m"), role: `${RED}>labs`, kind: "module", item: RED, capacity: { inputs: [], outputs: [{ item: RED, perSecond: 1 }] }, planned: { inputs: [], outputs: [] }, powerW: 0, lifecycle: "built", status: "unknown", createdTick: 0 })
  addNode(g, { id: moduleId("m2"), role: `${RED}>labs~2`, kind: "module", item: RED, capacity: { inputs: [], outputs: [{ item: RED, perSecond: 1 }] }, planned: { inputs: [], outputs: [] }, powerW: 0, lifecycle: "built", status: "unknown", createdTick: 0 })
  addNode(g, { id: moduleId("l"), role: "labs", kind: "labs", item: "research-unit", capacity: { inputs: [], outputs: [] }, planned: { inputs: [], outputs: [] }, powerW: 0, lifecycle: "built", status: "unknown", createdTick: 0 })
  addEdge(g, { id: "a", role: "a", kind: "belt", item: RED, from: moduleId("m"), to: moduleId("l"), toPort: "in", plannedRate: 0.3, physical: [] })
  addEdge(g, { id: "b", role: "b", kind: "belt", item: RED, from: moduleId("m2"), to: moduleId("l"), toPort: "in", plannedRate: 0.25, physical: [] })
  const fresh = (e: { measuredRate?: number }): boolean => e.measuredRate !== undefined
  const labs = g.nodes[moduleId("l")]
  g.edges["a"].measuredRate = 0.3
  eq(fedAsPlanned(g, labs, RED, fresh, 0.9, 6000), false, "an unmeasured feed: no verdict")
  g.edges["b"].measuredRate = 0.24
  eq(fedAsPlanned(g, labs, RED, fresh, 0.9, 6000), true, "0.54 of 0.55 planned arrives: fed")
  g.edges["b"].measuredRate = 0.1
  eq(fedAsPlanned(g, labs, RED, fresh, 0.9, 6000), false, "0.4 of 0.55: really short")
  g.edges["b"].measuredRate = 0.24
  labs.kind = "module"
  eq(fedAsPlanned(g, labs, RED, fresh, 0.9, 6000), true, "P144: the same for any consumer")
  labs.planned.inputs = [{ item: RED, perSecond: 0.7 }]
  eq(fedAsPlanned(g, labs, RED, fresh, 0.9, 6000), false, "P144 review: it needs more than its belts were planned for")
  eq(fedAsPlanned(g, g.nodes[moduleId("m2")], RED, fresh, 0.9, 6000), false, "no feed planned: no verdict")
})

test("P144: the current plan's rates are written onto the rows and belts that stand", () => {
  const g = newGraph()
  const GEAR = "iron-gear-wheel"
  const PLATE = "iron-plate"
  addNode(g, { id: moduleId("s"), role: "plates", kind: "module", item: PLATE, capacity: { inputs: [], outputs: [{ item: PLATE, perSecond: 2 }] }, planned: { inputs: [], outputs: [{ item: PLATE, perSecond: 0.4 }] }, powerW: 0, lifecycle: "built", status: "ok" } as never)
  addNode(g, { id: moduleId("r"), role: "gears", kind: "module", item: GEAR, capacity: { inputs: [{ item: PLATE, perSecond: 4 }], outputs: [{ item: GEAR, perSecond: 2 }] }, planned: { inputs: [], outputs: [{ item: GEAR, perSecond: 0.2 }] }, powerW: 0, lifecycle: "built", status: "ok" } as never)
  addEdge(g, { id: "a", role: "plates=>gears.in", kind: "belt", item: PLATE, from: moduleId("s"), to: moduleId("r"), toPort: "in", plannedRate: 0.4, physical: [] })
  addEdge(g, { id: "b", role: "plates=>old.in", kind: "belt", item: PLATE, from: moduleId("s"), to: moduleId("r"), toPort: "in2", plannedRate: 0.1, physical: [] })
  // The gear row got two more consumers: 1.5/s of gears, 3/s of plates.
  const plan = {
    nodes: [{ role: "plates", item: PLATE, need: 3, inputs: [] }, { role: "gears", item: GEAR, need: 1.5, inputs: [{ item: PLATE, rate: 3 }] }, { role: "not built", item: GEAR, need: 1, inputs: [] }],
    edges: [{ role: "plates=>gears.in", rate: 3, headroomRate: 4 }, { role: "not laid", rate: 1, headroomRate: 1 }],
  }
  const first = applyPlan(g, plan)
  eq(first.changed, 1, "one belt changed")
  eq(first.unplanned, 1, "one belt the plan leaves out")
  near(g.edges["a"].plannedRate, 3, 1e-9)
  near(g.edges["b"].plannedRate, 0.1, 1e-9, "a belt the plan leaves out keeps its rate")
  near(g.nodes[moduleId("r")].planned.outputs[0].perSecond, 1.5, 1e-9)
  near(g.nodes[moduleId("r")].planned.inputs[0].perSecond, 3, 1e-9)
  near(g.nodes[moduleId("s")].planned.outputs[0].perSecond, 2, 1e-9, "never more than the row can make: the plan grows it")
  eq(applyPlan(g, plan).changed, 0, "the same plan again changes nothing")
  const mall = addNode(g, { id: moduleId("mall"), role: "mall", kind: "sink", item: "mall", capacity: { inputs: [], outputs: [] }, planned: { inputs: [], outputs: [] }, powerW: 0, lifecycle: "built", status: "ok" } as never)
  applyPlan(g, { nodes: [{ role: "mall", item: "mall", need: 0.25, inputs: [] }], edges: [] })
  near(mall.planned.outputs[0].perSecond, 0.25, 1e-9, "a sink's plan is a share of its full speed (review)")
  plan.edges[0].rate = 0.5
  applyPlan(g, plan)
  near(g.edges["a"].plannedRate, 0.5, 1e-9, "and a smaller plan lowers it")
})

test("B594 (user, in-session 2026-12-30): belts the plan leaves out carry only what a port's planned belts do not bring", () => {
  const g = newGraph()
  const ORE = "iron-ore"
  const mine = (id: string, makes: number): void => {
    addNode(g, { id: moduleId(id), role: id, kind: "outpost", item: ORE, capacity: { inputs: [], outputs: [{ item: ORE, perSecond: makes }] }, planned: { inputs: [], outputs: [] }, powerW: 0, lifecycle: "built", status: "ok" } as never)
  }
  mine("old", 15)
  mine("small", 1)
  mine("now", 8)
  for (const c of ["smelter", "unused"]) addNode(g, { id: moduleId(c), role: c, kind: "module", item: "iron-plate", capacity: { inputs: [], outputs: [] }, planned: { inputs: [], outputs: [] }, powerW: 0, lifecycle: "built", status: "ok" } as never)
  const feed = (from: string, to: string, rate: number): void => {
    addEdge(g, { id: `${from}-${to}`, role: `${from}=>${to}.in-ore`, kind: "belt", item: ORE, from: moduleId(from), to: moduleId(to), toPort: "in-ore", plannedRate: rate, physical: [] } as never)
  }
  feed("small", "smelter", 3.9)
  feed("old", "smelter", 3.9)
  feed("now", "smelter", 5)
  feed("old", "unused", 2)
  const plan = (rate: number) => ({ nodes: [{ role: "smelter", item: "iron-plate", need: 7.5, inputs: [{ item: ORE, rate: 7.5, port: "in-ore" }] }], edges: [{ role: "now=>smelter.in-ore", rate, headroomRate: rate }, { role: "next=>smelter.in-ore", rate: 7.5 - rate, headroomRate: 0 }] })
  const rates = (): string => ["small-smelter", "old-smelter", "now-smelter", "old-unused"].map((e) => string.format("%g", g.edges[e].plannedRate)).join(",")
  applyPlan(g, plan(7.5))
  eq(rates(), "0,0,7.5,2", "the planned mine brings all of it; a consumer outside the plan keeps its belt's rate")
  applyPlan(g, plan(4))
  eq(rates(), "1,2.5,4,2", "a planned mine that does not stand yet: the old ones carry its part, each no more than it makes")
  eq(applyPlan(g, plan(4)).changed, 0, "the same plan again changes nothing")
})

test("B81: a retiring provider's replacement never shares the provider it replaces (newSite; vps-d68a 5480563 n18)", () => {
  const d = design(ctx({ enabled: ELECTRIC, retiring: { "coal>power": true } }), { item: RED, perSecond: 10 / 60 })
  const repl = d.nodes.find((n) => n.item === "coal" && n.role !== "coal>power" && d.edges.some((e) => e.from === n.role && e.to === "power"))
  ok(repl !== undefined, `a replacement for the steam block's coal: ${d.nodes.map((n) => n.role).join(",")}`)
  eq(repl!.newSite, true, "on a site of its own, never folded into the retiring mine")
  // Shared providers: the consumers of a retiring provider get a replacement group on a site of its own too.
  const keep = { [`coal@${SMELT_FE}`]: "coal*>old", [`coal@${SMELT_CU}`]: "coal*>old" }
  const g = design(ctx({ enabled: ELECTRIC, retiring: { "coal*>old": true }, sharing: { keep, spare: {} } }), { item: RED, perSecond: 1 })
  const group = g.nodes.filter((n) => n.item === "coal" && g.edges.some((e) => e.from === n.role && (e.to === SMELT_FE || e.to === SMELT_CU)))
  ok(group.length > 0, `a replacement group: ${g.nodes.map((n) => n.role).join(",")}`)
  for (const n of group) eq(n.newSite, true, `${n.role} on a site of its own`)
})

test("M7 (seed 11 g78): a retiring provider's replacement split per consumer still merges into the old belts", () => {
  const keep = { [`coal@${SMELT_FE}`]: "coal*>old", [`coal@${SMELT_CU}`]: "coal*>old" }
  // The heirs of a retiring provider form their own group (M7 B), a parallel role of the retiring one.
  const role = "coal*>old~2"
  const g = design(ctx({ enabled: ELECTRIC, retiring: { "coal*>old": true }, sharing: { keep, spare: {}, split: { [role]: true } } }), { item: RED, perSecond: 1 })
  const feeds = g.edges.filter((e) => e.item === "coal" && (e.to === SMELT_FE || e.to === SMELT_CU) && e.from !== "coal*>old")
  eq(feeds.length, 2, `one replacement feed per smelter: ${g.edges.filter((e) => e.item === "coal").map((e) => e.role).join(", ")}`)
  for (const e of feeds) {
    eq(e.from === role, false, `${e.role}: from a parallel provider, not the split group`)
    eq(e.merge, true, `${e.role} side-loads into the belt the retiring mine still feeds`)
  }
})

test("M7 B (seed 11 g111): a retiring provider's consumers get one replacement of their own, merging into its belts", () => {
  const keep = { [`coal@${SMELT_FE}`]: "coal*>old", [`coal@${SMELT_CU}`]: "coal*>old" }
  const g = design(ctx({ enabled: ELECTRIC, retiring: { "coal*>old": true }, sharing: { keep, spare: {} } }), { item: RED, perSecond: 1 })
  const feeds = g.edges.filter((e) => e.item === "coal" && (e.to === SMELT_FE || e.to === SMELT_CU))
  eq(feeds.length, 2, `one feed per smelter: ${g.edges.filter((e) => e.item === "coal").map((e) => e.role).join(", ")}`)
  for (const e of feeds) {
    eq(e.from, "coal*>old~2", `${e.role}: from the retiring mine's one replacement`)
    eq(e.merge, true, `${e.role} side-loads into the belt the retiring mine still feeds`)
  }
  eq(byRole(g.nodes, "coal*>old~2")!.newSite, true, "on a site of its own")
})

test("M7 B: a retiring provider's consumer whose port took no merge keeps the old belt (no heir edge)", () => {
  const keep = { [`coal@${SMELT_FE}`]: "coal*>old", [`coal@${SMELT_CU}`]: "coal*>old" }
  const g = design(ctx({ enabled: ELECTRIC, retiring: { "coal*>old": true }, noMerge: { [`${SMELT_CU}.in-fuel`]: true }, sharing: { keep, spare: {} } }), { item: RED, perSecond: 1 })
  const feeds = g.edges.filter((e) => e.item === "coal" && e.merge === true)
  eq(feeds.map((e) => e.to).join(","), SMELT_FE, `only the iron smelter gets a replacement: ${g.edges.filter((e) => e.item === "coal").map((e) => e.role).join(", ")}`)
})

test("M7 C: a top-up into a belt that still feeds its consumer below factory-min-top-up gets no provider", () => {
  const keep = { [`coal@${SMELT_FE}`]: "coal*>old", [`coal@${SMELT_CU}`]: "coal*>old" }
  const base = { enabled: ELECTRIC, retiring: { "coal*>old": true }, sharing: { keep, spare: {} } }
  const all = design(ctx({ ...base, minTopUp: 0 }), { item: RED, perSecond: 1 })
  const rates = all.edges.filter((e) => e.item === "coal" && e.merge === true).map((e) => e.rate)
  eq(rates.length, 2, "both smelters get a top-up without a threshold")
  const cut = (rates[0] + rates[1]) / 2
  const some = design(ctx({ ...base, minTopUp: cut }), { item: RED, perSecond: 1 })
  const left = some.edges.filter((e) => e.item === "coal" && e.merge === true)
  eq(left.length, rates[0] === rates[1] ? 2 : 1, `only the top-up at or above ${cut}/s is planned: ${left.map((e) => `${e.role} ${e.rate}`).join(", ")}`)
  for (const e of left) ok(e.rate >= cut - 1e-9, `${e.role} at ${e.rate}/s`)
  const none = design(ctx({ ...base, minTopUp: 100 }), { item: RED, perSecond: 1 })
  eq(none.edges.filter((e) => e.item === "coal" && e.merge === true).length, 0, "no top-up below the threshold")
  eq(none.errors.length, 0, none.errors.join("; "))
})

test("B334 (user, 2026-12-05): before advanced oil processing, plastic is stocked by a buffer sink fed from the oil chain", () => {
  const c = ctx({
    enabled: { ...ELECTRIC, "steel-plate": true, "plastic-bar": true, "basic-oil-processing": true },
    resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"],
  })
  const d = design(c, { item: RED, perSecond: 0.1, stock: [{ item: "plastic-bar", perSecond: 0.05 }] })
  eq(d.errors.filter((e) => string.find(e, "plastic", 1, true)[0] !== undefined).join("; "), "", "no stock error")
  const sink = d.nodes.find((n) => n.role === "stock:plastic-bar")
  eq(sink?.generator, "buffer-sink", "a buffer sink, not a chemistry row")
  const feed = d.edges.find((e) => e.to === "stock:plastic-bar")
  ok(feed !== undefined && feed.item === "plastic-bar", "fed plastic by belt")
  const from = d.nodes.find((n) => n.role === feed?.from)
  eq(from?.generator, "fluid-chain", "from the basic-oil fluid chain")
  ok(sink!.def.entities.some((e) => e.buffer === true), "its chest is a buffer the crew takes from")
  // Codex review: after advanced oil processing a stock row could make plastic; the built sink keeps its generator.
  const adv = ctx({
    enabled: { ...ELECTRIC, "steel-plate": true, "plastic-bar": true, "basic-oil-processing": true, "advanced-oil-processing": true },
    resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"],
  })
  const fresh = design(adv, { item: RED, perSecond: 0.1, stock: [{ item: "plastic-bar", perSecond: 0.05 }] })
  const before = fresh.nodes.find((n) => n.role === "stock:plastic-bar")?.generator
  const kept = design({ ...adv, builtGenerators: { "stock:plastic-bar": "buffer-sink" } }, { item: RED, perSecond: 0.1, stock: [{ item: "plastic-bar", perSecond: 0.05 }] })
  eq(kept.nodes.find((n) => n.role === "stock:plastic-bar")?.generator, "buffer-sink", `a built sink stays a sink (a fresh design picks ${before})`)
})

test("B401: a stock row its machines cannot make yet waits instead of failing the design (battery before advanced oil)", () => {
  // fx10 seed 555555: battery researched, advanced oil processing not: no generator makes sulfuric acid yet.
  const c = ctx({
    enabled: { ...ELECTRIC, "steel-plate": true, "plastic-bar": true, battery: true, "basic-oil-processing": true },
    resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"],
  })
  const stock = [{ item: "battery", perSecond: 0.05 }, { item: "plastic-bar", perSecond: 0.05 }]
  const d = design(c, { item: RED, perSecond: 0.1, stock })
  eq(d.errors.join("; "), "", "no design error")
  eq(d.nodes.some((n) => n.role === "stock:battery"), false, "no battery row yet")
  eq(d.nodes.find((n) => n.role === "stock:plastic-bar")?.generator, "buffer-sink", "plastic is still stocked (B334)")
  // Once advanced oil processing is researched, the battery row is planned.
  const adv = ctx({
    enabled: { ...ELECTRIC, "steel-plate": true, "plastic-bar": true, battery: true, sulfur: true, "sulfuric-acid": true, "basic-oil-processing": true, "advanced-oil-processing": true },
    resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"],
  })
  const later = design(adv, { item: RED, perSecond: 0.1, stock })
  eq(later.nodes.find((n) => n.role === "stock:battery")?.generator, "chem-row", `a chemistry row then (${later.errors.join("; ")})`)
})

test("B582: one check for whether modules can make an item: production and stock rows agree", () => {
  // Plastic before advanced oil: a fluid chain makes its own petroleum. The stock check knew, the other said nothing makes it.
  const basic = { ...OIL_CHAIN.enabled, "advanced-oil-processing": false, "sulfuric-acid": false, battery: false }
  const early = ctx({ ...OIL_CHAIN, enabled: basic })
  eq(stockMakeable(early, "plastic-bar"), true, "plastic from a fluid chain")
  eq(stockMakeable(early, "accumulator"), false, "no batteries yet")
  eq(stockMakeable(ctx(OIL_CHAIN), "accumulator"), true, "with advanced oil")
  eq(solarBuildable(early), false, "solar waits for batteries too")
  eq(solarBuildable(ctx(OIL_CHAIN)), true)
})

test("B405: a stock row whose ingredient cannot be made yet waits too (an accumulator before batteries can be made)", () => {
  const base = { ...ELECTRIC, "steel-plate": true, "plastic-bar": true, battery: true, accumulator: true, "basic-oil-processing": true }
  const resources = ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"]
  const stock = [{ item: "accumulator", perSecond: 0.01 }, { item: "plastic-bar", perSecond: 0.05 }]
  const d = design(ctx({ enabled: base, resources }), { item: RED, perSecond: 0.1, stock })
  eq(d.errors.join("; "), "", "no design error")
  eq(d.nodes.some((n) => n.role === "stock:accumulator"), false, "no accumulator row yet")
  ok(d.nodes.some((n) => n.role === "stock:plastic-bar"), "plastic is still stocked")
  const later = design(ctx({ enabled: { ...base, sulfur: true, "sulfuric-acid": true, "advanced-oil-processing": true }, resources }), { item: RED, perSecond: 0.1, stock })
  ok(later.nodes.some((n) => n.role === "stock:accumulator"), `an accumulator row then (${later.errors.join("; ")})`)
})

test("M7c: blue packs: fluid chains for plastic and sulfur, a pumpjack field, a water pump, assembler-2 rows", () => {
  const blue = ctx({
    enabled: { ...ELECTRIC, "steel-plate": true, "engine-unit": true, "advanced-circuit": true, "plastic-bar": true, sulfur: true, "chemical-science-pack": true, "basic-oil-processing": true },
    resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"],
    assemblers: ["assembling-machine-1", "assembling-machine-2"],
    rowInputs: 3,
    packs: [RED, "logistic-science-pack", "chemical-science-pack"],
  })
  eq(generatorFor(blue, "crude-oil"), "pumpjack-field", "crude: pumped")
  eq(generatorFor(blue, "water"), "water-pump", "water: offshore pump")
  eq(tostring(generatorFor(blue, "petroleum-gas")), "nil", "petroleum is made inside a fluid chain")
  eq(generatorFor(blue, "plastic-bar"), "fluid-chain", "plastic")
  eq(generatorFor(blue, "sulfur"), "fluid-chain", "sulfur")
  eq(generatorFor(blue, "engine-unit"), "engine-cell", "engines: gears and pipes inside the cell")
  eq(generatorFor(blue, "steel-plate"), "smelter-column", "steel")
  const d = design(blue, { item: "chemical-science-pack", perSecond: 10 / 60 })
  const gens: Record<string, string[]> = {}
  for (const n of d.nodes) (gens[n.generator] ??= []).push(n.role)
  ok(gens["fluid-chain"] !== undefined && gens["fluid-chain"].length >= 2, `plastic and sulfur chains (${(gens["fluid-chain"] ?? []).join(", ")})`)
  ok(gens["pumpjack-field"] !== undefined, `a pumpjack field (errors: ${d.errors.join("; ")})`)
  ok(gens["water-pump"] !== undefined, "a water pump for sulfur")
  const engine = d.nodes.find((n) => n.item === "engine-unit")!
  eq(engine.params.machine, "assembling-machine-2", "engines need assembler 2 (advanced-crafting)")
  // Crude edges are fluid edges (pipe ports at both ends).
  const crude = d.edges.filter((e) => e.item === "crude-oil")
  ok(crude.length >= 1, "crude is delivered")
  eq(d.errors.length, 0, d.errors.join("; "))
})

test("M7d.5: advanced circuits and engines are self-contained cells (no cable, gear or pipe provider)", () => {
  const c = ctx({
    enabled: { ...ELECTRIC, "steel-plate": true, "engine-unit": true, "advanced-circuit": true, "plastic-bar": true, sulfur: true, "chemical-science-pack": true, "basic-oil-processing": true },
    resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"],
    assemblers: ["assembling-machine-1", "assembling-machine-2"],
    rowInputs: 3,
    packs: [RED, "logistic-science-pack", "chemical-science-pack"],
    buffer: "passive-provider-chest",
  })
  eq(generatorFor(c, "advanced-circuit"), "circuit-block", "advanced circuits: cable inside the block")
  eq(generatorFor(c, "engine-unit"), "engine-cell", "engines: gears and pipes inside the cell")
  const d = design(c, { item: "chemical-science-pack", perSecond: 10 / 60 })
  eq(d.errors.length, 0, d.errors.join("; "))
  const ac = d.nodes.find((n) => n.item === "advanced-circuit")!
  eq(ac.generator, "circuit-block", "advanced circuit block")
  ok(ac.def.recipes.indexOf("copper-cable") >= 0, "the advanced block makes its cable")
  eq(d.nodes.filter((n) => n.item === "copper-cable").length, 0, "no copper-cable provider")
  eq(d.edges.filter((e) => e.item === "copper-cable").length, 0, "no copper-cable route")
  const engine = d.nodes.find((n) => n.item === "engine-unit")!
  eq(engine.generator, "engine-cell", "engine cell")
  ok(engine.def.recipes.indexOf("iron-gear-wheel") >= 0 && engine.def.recipes.indexOf("pipe") >= 0, "the engine cell makes gears and pipes")
  eq(d.nodes.filter((n) => n.item === "iron-gear-wheel" || n.item === "pipe").length, 0, "no gear or pipe provider")
  eq(d.edges.filter((e) => e.item === "iron-gear-wheel" || e.item === "pipe").length, 0, "no gear or pipe route")
})

test("B57/B61: a sealed consumer port plans no provider until its module moves", () => {
  const blue = ctx({
    enabled: { ...ELECTRIC, "steel-plate": true, "engine-unit": true, "advanced-circuit": true, "plastic-bar": true, sulfur: true, "chemical-science-pack": true, "basic-oil-processing": true },
    resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"],
    assemblers: ["assembling-machine-1", "assembling-machine-2"],
    rowInputs: 3,
    packs: [RED, "logistic-science-pack", "chemical-science-pack"],
    noFeed: { "chemical-science-pack>labs.in-advanced-circuit": true },
  })
  const d = design(blue, { item: "chemical-science-pack", perSecond: 10 / 60 })
  eq(d.errors.length, 0, d.errors.join("; "))
  eq(d.edges.filter((e) => e.to === "chemical-science-pack>labs" && e.toPort === "in-advanced-circuit").length, 0, "no provider for the sealed port")
  ok(d.nodes.every((n) => n.item !== "advanced-circuit"), "no advanced-circuit provider at all")
})

test("M7d.5: a built pre-cell provider keeps its old generator until it is replaced", () => {
  const c = ctx({
    enabled: { ...ELECTRIC, "steel-plate": true, "engine-unit": true, "advanced-circuit": true, "plastic-bar": true, sulfur: true, "chemical-science-pack": true, "basic-oil-processing": true },
    resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"],
    assemblers: ["assembling-machine-1", "assembling-machine-2"],
    rowInputs: 3,
    packs: [RED, "logistic-science-pack", "chemical-science-pack"],
    builtGenerators: { "engine-unit>chemical-science-pack>labs": "assembler-row", "advanced-circuit>chemical-science-pack>labs": "assembler-row" },
  })
  const d = design(c, { item: "chemical-science-pack", perSecond: 10 / 60 })
  eq(d.errors.length, 0, d.errors.join("; "))
  const engine = d.nodes.find((n) => n.item === "engine-unit")!
  eq(engine.generator, "assembler-row", "the built engine row keeps its ports")
  const advanced = d.nodes.find((n) => n.item === "advanced-circuit")!
  eq(advanced.generator, "assembler-row", "the built advanced row keeps its ports")
})

test("M7c: two-input rows by default keep v1's curated green line (no three-ingredient rows)", () => {
  eq(tostring(generatorFor(ctx(), "inserter")), "nil", "inserter: still no generator at rowInputs 2")
})

test("M7c: with three-ingredient rows on, a curated module still keeps its item (the green line)", () => {
  const c = ctx({ rowInputs: 3, curated: { "logistic-science-pack": "green-line-hellpet" } })
  eq(generatorFor(c, "inserter"), "assembler-row", "an inserter row exists at 3")
  eq(producerFor(c, "logistic-science-pack"), "curated", "but green science stays on the curated line")
})

test("M7c: nodes behind an unresearched trigger technology go in a later goal; the pumpjack field first", () => {
  const blue = ctx({
    enabled: { ...ELECTRIC, "steel-plate": true, "engine-unit": true, "advanced-circuit": true, "plastic-bar": true, sulfur: true, "chemical-science-pack": true, "basic-oil-processing": true },
    resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"],
    assemblers: ["assembling-machine-1", "assembling-machine-2"],
    rowInputs: 3,
    packs: [RED, "logistic-science-pack", "chemical-science-pack"],
  })
  const d = design(blue, { item: "chemical-science-pack", perSecond: 10 / 60 })
  // Every module needs "tech:<generator>" in this test; fluid chains are behind the trigger.
  const diff = diffDesign(d, newGraph(), () => undefined)
  for (const n of diff.missing) n.def = { ...n.def, requiresTech: [`tech:${n.generator}`] }
  const goals = goalsFrom(diff, {}, (t) => t === "tech:fluid-chain")
  const prod = goals.filter((g) => g.kind === "production")
  ok(prod.length >= 2, `the production goal is split (${prod.length})`)
  const first = prod[0]
  ok(first.nodes.some((n) => n.generator === "pumpjack-field"), "the pumpjack field is in the first part")
  ok(!first.nodes.some((n) => n.generator === "fluid-chain"), "no fluid chain in the first part")
  const later = prod.find((g) => g.nodes.some((n) => n.generator === "fluid-chain"))!
  ok(later.edges.some((e) => e.item === "crude-oil"), "the crude edge belongs to the part that builds its consumer")
  // Without the callback (v1) nothing is split.
  eq(goalsFrom(diff, {}).filter((g) => g.kind === "production").length < prod.length, true, "v1: no split")
})

test("B267: nodes waiting on any research go in a later goal; the rest build now (acc1 seed 44444)", () => {
  const blue = ctx({
    enabled: { ...ELECTRIC, "steel-plate": true, "engine-unit": true, "advanced-circuit": true, "plastic-bar": true, sulfur: true, "chemical-science-pack": true, "basic-oil-processing": true },
    resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"],
    assemblers: ["assembling-machine-1", "assembling-machine-2"],
    rowInputs: 3,
    packs: [RED, "logistic-science-pack", "chemical-science-pack"],
  })
  const d = design(blue, { item: "chemical-science-pack", perSecond: 10 / 60 })
  const diff = diffDesign(d, newGraph(), () => undefined)
  // Plastic and what consumes it wait on a lab technology (no trigger); every other module needs nothing.
  for (const n of diff.missing) n.def = { ...n.def, requiresTech: n.item === "plastic-bar" ? ["tech:plastics"] : [] }
  const prod = goalsFrom(diff, {}, () => false).filter((g) => g.kind === "production")
  ok(prod.length >= 2, `the production goal is split (${prod.length})`)
  const free = prod.filter((g) => g.techs.length === 0)
  ok(free.length >= 1, "a part waits for no research")
  ok(free.some((g) => g.nodes.some((n) => n.item === "copper-plate")), "the copper smelting builds now")
  for (const g of prod) if (g.nodes.some((n) => n.item === "plastic-bar")) eq(g.techs.join(","), "tech:plastics", "plastic waits for its research")
  for (const g of free) for (const n of g.nodes) ok(n.item !== "plastic-bar", `no plastic in a free goal (${n.role})`)
  // Codex review: no buildable-now goal consumes from a gated one (it would start, and its input route would be dropped).
  for (const split of [false, true]) {
    // Labs and power goals are left alone (labs come first and are fed by hand at first; power is always first).
    const goals = goalsFrom(diff, {}, () => false, split).filter((g) => g.kind !== "grow" && g.kind !== "labs" && g.kind !== "power")
    const goalOf: Record<string, string> = {}
    for (const g of goals) for (const n of g.nodes) goalOf[n.role] = g.key ?? ""
    for (const e of diff.missingEdges) {
      const a = goalOf[e.from]
      const b = goalOf[e.to]
      if (a === undefined || b === undefined || a === b || string.find(a, "~", 1, true)[0] === undefined) continue
      ok(string.find(b, "~", 1, true)[0] !== undefined, `split ${split}: ${e.to} (${b}) is fed from gated ${e.from} (${a})`)
    }
  }
})

test("M7c.9: a crude edge over a belt's capacity is a pipe: it never splits the design into clusters", () => {
  const blue = ctx({
    enabled: { ...ELECTRIC, "steel-plate": true, "engine-unit": true, "advanced-circuit": true, "plastic-bar": true, sulfur: true, "chemical-science-pack": true, "basic-oil-processing": true },
    resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"],
    assemblers: ["assembling-machine-1", "assembling-machine-2"],
    rowInputs: 3,
    packs: [RED, "logistic-science-pack", "chemical-science-pack"],
  })
  const d = design(blue, { item: "chemical-science-pack", perSecond: 0.25 })
  let crude = 0
  for (const e of d.edges) if (e.item === "crude-oil") crude += e.rate
  ok(crude > 14.85, `the crude demand is over a yellow belt's usable 14.85/s (${crude})`)
  for (const [role, why] of pairs(d.overflow)) ok(string.find(role as string, "crude-oil", 1, true) === undefined, `no overflow on a crude edge: ${role} ${why}`)
  eq(d.clusters, 1, "one cluster")
})

test("M7c.9: an edge more clusters do not shrink stops the split", () => {
  // Seed 11: an edge fed by a provider every cluster shares kept its rate (54 → 65/s) while the clusters went 2 → 1250.
  const c = ctx()
  const edge = { role: "iron-plate>x", item: "iron-plate", from: "a", fromPort: "out", to: "x", toPort: "in", rate: 40, headroomRate: 40, belt: "transport-belt", decision: { action: "none" } } as unknown as DesignEdge
  const w = { ctx: c, cluster: 1, suffix: "", nodes: [], edges: [edge], demands: [], errors: [], short: false } as unknown as Parameters<typeof checkEdges>[1]
  const rates: Record<string, number> = {}
  const first = checkEdges(c, w, {}, false, rates)
  ok(first > 1, `40/s on a yellow belt splits (${first})`)
  near(rates[edge.role], 40, 1e-9, "the split edge's rate is recorded")
  const overflow: Record<string, string> = {}
  eq(checkEdges(c, w, overflow, false, {}, rates), 1, "the same rate after the split: no further split")
  ok(string.find(overflow[edge.role] ?? "", "more clusters do not split it", 1, true) !== undefined, `the overflow says why (${overflow[edge.role]})`)
  edge.rate = 20
  ok(checkEdges(c, w, {}, false, {}, rates) > 1, "a rate that did shrink may split again")
})

test("B559: any belt may be filled to its capacity, whatever it carries", () => {
  // c9rand seed 3891760: a 15/s iron mine on a yellow belt (15/s) was over a 0.99 cap, and 2600 belts went fast (B555). The
  // same cap took plate lines to fast belt for a smelter's full 15/s (c10rand 3891760).
  const c = ctx()
  const belt = (item: string, rate: number, share = 1): string => {
    const edge = { role: `${item}>x`, item, from: "a", fromPort: "out", to: "x", toPort: "in", rate, headroomRate: rate, belt: "transport-belt", decision: { action: "none" } } as unknown as DesignEdge
    checkEdges({ ...c, researched: { "logistics-2": true } }, { ctx: c, cluster: 1, suffix: "", nodes: [], edges: [edge], demands: [], errors: [], short: false } as unknown as Parameters<typeof checkEdges>[1], {}, false, {}, {}, { x: share })
    return edge.belt
  }
  for (const item of ["iron-ore", "iron-plate", "electronic-circuit", "coal"]) {
    eq(belt(item, 15), "transport-belt", `${item} at the belt's own limit`)
    eq(belt(item, 15.2), "fast-transport-belt", `${item} past it`)
  }
  // B552 plans ore at its smelter's full size; a made item's rate is already what is needed.
  eq(belt("iron-ore", 24, 0.5), "transport-belt", "a full-size mine whose smelter is half asked for")
  eq(belt("iron-ore", 24, 0.7), "fast-transport-belt", "and once more is asked for")
})

test("M7d.5: construction robots and roboports stocked: the robot frame chain is planned (engines on lubricant, batteries)", () => {
  const enabled = { ...ELECTRIC, "steel-plate": true, "engine-unit": true, "advanced-circuit": true, "plastic-bar": true, sulfur: true, "chemical-science-pack": true, "basic-oil-processing": true, "advanced-oil-processing": true, lubricant: true, "sulfuric-acid": true, battery: true, "electric-engine-unit": true, "flying-robot-frame": true, "construction-robot": true, roboport: true }
  const c = ctx({ enabled, resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"], assemblers: ["assembling-machine-1", "assembling-machine-2"], rowInputs: 4, packs: [RED, "logistic-science-pack", "chemical-science-pack"] })
  eq(generatorFor(c, "flying-robot-frame"), "assembler-row", "robot frames: a four-ingredient row")
  eq(generatorFor(c, "construction-robot"), "robot-cell", "construction robots: frames inside the cell")
  const stock = robotStock((t) => t === "construction-robotics", (r) => enabled[r as keyof typeof enabled] === true)
  eq(stock.map((s) => s.item).join(","), "construction-robot,roboport", "robots and roboports once researched")
  eq(robotStock(() => false, () => true).length, 0, "nothing before the research")
  const d = design(c, { item: "chemical-science-pack", perSecond: 10 / 60, stock })
  eq(d.errors.length, 0, d.errors.join("; "))
  const robots = d.nodes.find((n) => n.role === stockRole("construction-robot"))!
  ok(robots !== undefined && robots.kind === "sink" && robots.generator === "robot-cell", "a self-contained robot cell")
  ok((robots.params.buffer as string) !== "", "with buffer chests the crew collects from")
  ok(d.nodes.some((n) => n.role === stockRole("roboport")), "a roboport stock sink")
  ok(robots.def.recipes.indexOf("flying-robot-frame") >= 0, "the cell makes its frames")
  eq(d.nodes.filter((n) => n.item === "flying-robot-frame").length, 0, "no separate frame provider")
  eq(d.edges.filter((e) => e.item === "flying-robot-frame").length, 0, "no frame route")
  ok(d.nodes.some((n) => n.item === "electric-engine-unit" && n.generator === "assembler-row"), "an electric engine row")
  ok(d.nodes.some((n) => n.item === "battery" && n.generator === "chem-row"), "a battery row")
  ok(d.edges.some((e) => e.item === "lubricant"), "lubricant is piped")
  // M7d.5 (user, 2026-11-07): the first roboport is inside the same cell; the hub only names the entity.
  const hubbed = design({ ...c, buffer: "passive-provider-chest", robotHub: { robot: "construction-robot", roboport: "roboport", storageChest: "storage-chest", storage: 2 } }, { item: "chemical-science-pack", perSecond: 10 / 60, stock })
  eq(hubbed.errors.length, 0, hubbed.errors.join("; "))
  const hubRow = hubbed.nodes.find((n) => n.role === stockRole("construction-robot"))!
  eq(hubRow.generator, "robot-cell", "still one robot cell")
  eq(hubRow.params.roboport as string, "roboport", "the cell has the roboport")
  eq(hubRow.def.entities.filter((e) => e.name === "roboport").length, 1, "one roboport in it")
  // m7-b219 seed 222: the cell had no storage chests, so the network had nothing for robots to build from.
  eq(hubRow.def.entities.filter((e) => e.name === "storage-chest").length, 2, "the hub's two storage chests are in the cell")
  const portRow = hubbed.nodes.find((n) => n.role === stockRole("roboport"))!
  eq(portRow.params.roboport, undefined, "the roboport stock row has none")
})

test("B396: a stock row draws its tree at the rate that fills its buffer chests, and its providers are sized for it", () => {
  // `rx8` seed 8646103 (13-15.5 h): stock rows tapped off the blue circuit block were planned at their stock target (ten
  // in STOCK_FILL_SECONDS: 0.017-0.069 circuits/s each), but each runs until its buffer chests hold 2 x 50 items; while
  // they filled they took most of the block's circuits and the advanced-circuit block got 0.2-0.3 of its 0.55/s.
  const enabled = { ...ELECTRIC, "steel-plate": true, "engine-unit": true, "advanced-circuit": true, "plastic-bar": true, sulfur: true, "chemical-science-pack": true, "basic-oil-processing": true, "advanced-oil-processing": true, lubricant: true, "electronic-circuit": true, "copper-cable": true, "steel-chest": true, "storage-chest": true, "assembling-machine-1": true, "assembling-machine-2": true }
  const base = ctx({ enabled, resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"], assemblers: ["assembling-machine-1", "assembling-machine-2"], rowInputs: 4, packs: [RED, "logistic-science-pack", "chemical-science-pack"], buffer: "iron-chest" })
  const stock = [{ item: "storage-chest", perSecond: STORAGE_STOCK / STOCK_FILL_SECONDS }, { item: "assembling-machine-2", perSecond: BUILD_STOCK / STOCK_FILL_SECONDS }]
  const target = { item: "chemical-science-pack", perSecond: 10 / 60, stock }
  const circuitsInto = (d: Design, role: string): number => {
    let r = 0
    for (const e of d.edges) if (e.to === role && e.item === "electronic-circuit") r += e.rate
    return r
  }
  const old = design(base, target)
  eq(old.errors.length, 0, old.errors.join("; "))
  const d = design({ ...base, stockSlots: 2 }, target)
  eq(d.errors.length, 0, d.errors.join("; "))
  for (const item of ["storage-chest", "assembling-machine-2"]) {
    const row = d.nodes.find((n) => n.role === stockRole(item))!
    ok(row !== undefined, `a ${item} stock row`)
    const chests = row.def.entities.filter((e) => e.buffer === true).length
    ok(chests >= 1, `${item}: the row has a buffer chest`)
    // Each item takes 3 circuits; the row holds chests x 2 slots x 50.
    const fill = (chests * 2 * 50 * 3) / STOCK_FILL_SECONDS
    const got = circuitsInto(d, row.role)
    ok(math.abs(got - fill) < 1e-6, `${item}: draws ${got} circuits/s, its buffer fill ${fill}/s (stock target alone: ${circuitsInto(old, row.role)}/s)`)
    ok(got > circuitsInto(old, row.role) * 5, `${item}: well above its stock target's draw`)
    eq(stockFillRate(row.def, item, 2, 50), (chests * 2 * 50) / STOCK_FILL_SECONDS, `${item}: stockFillRate`)
  }
  // The providers of circuits carry every draw: the advanced circuits' and the stock rows' fills.
  let need = 0
  let carried = 0
  let iron = 0
  for (const n of d.nodes) if (n.item === "electronic-circuit" && n.kind !== "sink") {
    need += n.need
    for (const p of n.inputs) if (p.item === "iron-plate") iron += p.rate
  }
  for (const e of d.edges) if (e.item === "electronic-circuit") carried += e.rate
  ok(need + 1e-6 >= carried, `circuit providers need ${need}/s for ${carried}/s on their edges`)
  ok(iron + 1e-6 >= need, `and their iron feeds are sized for it (${iron}/s of iron for ${need}/s)`)
  // Unknown slots or stack size: the stock target's rate only.
  eq(stockFillRate(d.nodes.find((n) => n.role === stockRole("storage-chest"))!.def, "storage-chest", undefined, 50), 0, "no slots: no fill rate")
  eq(stockFillRate(d.nodes.find((n) => n.role === stockRole("storage-chest"))!.def, "storage-chest", 2, undefined), 0, "no stack size: no fill rate")
})

test("B396: a robot cell's fill is capped at its full speed", () => {
  const enabled = { ...ELECTRIC, "steel-plate": true, "engine-unit": true, "advanced-circuit": true, "plastic-bar": true, sulfur: true, "chemical-science-pack": true, "basic-oil-processing": true, "advanced-oil-processing": true, lubricant: true, "sulfuric-acid": true, battery: true, "electric-engine-unit": true, "flying-robot-frame": true, "construction-robot": true, roboport: true }
  const c = ctx({ enabled, resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"], assemblers: ["assembling-machine-1", "assembling-machine-2"], rowInputs: 4, packs: [RED, "logistic-science-pack", "chemical-science-pack"], buffer: "iron-chest", stockSlots: 2 })
  const stock = robotStock((t) => t === "construction-robotics", (r) => enabled[r as keyof typeof enabled] === true)
  const d = design(c, { item: "chemical-science-pack", perSecond: 10 / 60, stock })
  eq(d.errors.length, 0, d.errors.join("; "))
  const cell = d.nodes.find((n) => n.role === stockRole("construction-robot"))!
  // Two buffer chests of 2 x 50 robots in 1800 s (0.11/s) is more than the cell's two machines make: full speed.
  eq(cell.def.entities.filter((e) => e.buffer === true).length, 2, "two buffer chests (one per robot machine)")
  eq(stockFillRate(cell.def, "construction-robot", 2, 50), (2 * 2 * 50) / STOCK_FILL_SECONDS, "both chests count")
  eq(cell.need, 1, "the robot cell is planned at full speed while it fills")
  // TSTL: `{ ...c, stockSlots: undefined }` would keep the old value; copy, then clear.
  const bare = { ...c }
  bare.stockSlots = undefined
  const target = design(bare, { item: "chemical-science-pack", perSecond: 10 / 60, stock }).nodes.find((n) => n.role === stockRole("construction-robot"))!
  ok(target.need < 1, `without the slots: its stock target only (${target.need})`)
  const drawn: Record<string, number> = {}
  for (const p of cell.inputs) drawn[p.item] = (drawn[p.item] ?? 0) + p.rate
  for (const r of cell.def.rates.inputs) if (r.item !== "electricity") ok(math.abs((drawn[r.item] ?? 0) - r.perSecond) < 1e-9, `${r.item}: its full-speed draw (${drawn[r.item]} of ${r.perSecond})`)
})

test("B175 (user, 2026-11-09): the steel smelters are built before the pumpjack field (a pumpjack takes steel to craft)", () => {
  // m7-fresh4 seeds 11, 3333, 44444: the raw-oil goal came before metals-steel; its pumpjacks could not be crafted on a
  // map with no steel yet, the goal stayed "building", and every later production and growth goal waited on it.
  const enabled = { ...ELECTRIC, "steel-plate": true, "engine-unit": true, "advanced-circuit": true, "plastic-bar": true, sulfur: true, "chemical-science-pack": true, "basic-oil-processing": true }
  const c = ctx({ enabled, resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"], assemblers: ["assembling-machine-1", "assembling-machine-2"], rowInputs: 4, packs: [RED, "logistic-science-pack", "chemical-science-pack"] })
  const d = design(c, { item: "chemical-science-pack", perSecond: 10 / 60 })
  const prod = goalsFrom(diffDesign(d, newGraph(), () => undefined), {}, undefined, true).filter((g) => g.kind === "production")
  const at = (pred: (this: void, n: DesignNode) => boolean): number => prod.findIndex((g) => g.nodes.some((n) => pred(n)))
  const steel = at((n) => n.generator === "smelter-column" && n.item === "steel-plate")
  const oil = at((n) => n.generator === "pumpjack-field")
  ok(steel >= 0 && oil >= 0, `both layers planned (steel ${steel}, oil ${oil}: ${prod.map((g) => g.phase).join(",")})`)
  ok(steel < oil, `steel before the pumpjacks (${prod.map((g) => g.phase).join(",")})`)
})

test("B178 (user, 2026-11-10): providers of build materials the crew cannot hand-craft come before the oil field", () => {
  // m7-fresh6 seeds 11, 3333, 44444: the crude line's pumps take engine units, the engine cell was in a layer after the
  // oil goal, and that goal stayed "building" with "no source for engine-unit" until the soak stopped.
  const enabled = { ...ELECTRIC, "steel-plate": true, "engine-unit": true, "advanced-circuit": true, "plastic-bar": true, sulfur: true, "chemical-science-pack": true, "basic-oil-processing": true }
  const c = ctx({ enabled, resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"], assemblers: ["assembling-machine-1", "assembling-machine-2"], rowInputs: 4, packs: [RED, "logistic-science-pack", "chemical-science-pack"] })
  const d = design(c, { item: "chemical-science-pack", perSecond: 10 / 60 })
  const materials = buildMaterials(F, d.nodes, d.edges, ["pipe", "pipe-to-ground", "pump"])
  ok(materials["engine-unit"] === true, "engine units (a pump's) are a build material")
  ok(materials["steel-plate"] === true, "steel (a pumpjack's) is a build material")
  ok(materials["iron-gear-wheel"] !== true, "gears are hand-crafted, no build material")
  ok(materials["plastic-bar"] !== true, "nothing placed here takes plastic")
  const prod = goalsFrom(diffDesign(d, newGraph(), () => undefined), {}, undefined, true, materials).filter((g) => g.kind === "production")
  const at = (pred: (this: void, n: DesignNode) => boolean): number => prod.findIndex((g) => g.nodes.some((n) => pred(n)))
  const engines = at((n) => n.generator === "engine-cell")
  const oil = at((n) => n.generator === "pumpjack-field")
  const circuits = at((n) => n.generator === "circuit-block" && n.item === "advanced-circuit")
  ok(engines >= 0 && oil >= 0 && circuits >= 0, `all planned (engines ${engines}, oil ${oil}, circuits ${circuits}: ${prod.map((g) => g.phase).join(",")})`)
  ok(engines < oil, `the engine cell before the pumpjacks (${prod.map((g) => g.phase).join(",")})`)
  ok(circuits > oil, `the advanced-circuit block stays after the oil it needs (${prod.map((g) => g.phase).join(",")})`)
})

test("B178: a build-material provider fed by a later layer stays in its own layer", () => {
  // Advanced circuits build roboports, but their plastic comes from oil: moving the block before the oil field would
  // only plan it with no plastic.
  const enabled = { ...ELECTRIC, "steel-plate": true, "engine-unit": true, "advanced-circuit": true, "plastic-bar": true, sulfur: true, "chemical-science-pack": true, "basic-oil-processing": true }
  const c = ctx({ enabled, resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"], assemblers: ["assembling-machine-1", "assembling-machine-2"], rowInputs: 4, packs: [RED, "logistic-science-pack", "chemical-science-pack"] })
  const d = design(c, { item: "chemical-science-pack", perSecond: 10 / 60 })
  const prod = goalsFrom(diffDesign(d, newGraph(), () => undefined), {}, undefined, true, { "advanced-circuit": true, "engine-unit": true }).filter((g) => g.kind === "production")
  const phaseOf = (gen: string, item?: string): string => prod.find((g) => g.nodes.some((n) => n.generator === gen && (item === undefined || n.item === item)))?.phase ?? "none"
  eq(phaseOf("engine-cell"), "materials", "the engine cell moves")
  eq(phaseOf("circuit-block", "advanced-circuit"), "circuits", "the advanced-circuit block does not")
})

test("B209: a connection between two built modules is planned before every new production layer", () => {
  // m7-b208 seed 44444: the oil complex was rebuilt (output sealed) and the water routes to the built sulfur and acid
  // rows went with it. Their edges-only goal came last, behind a 12-module stock goal that planned ~33 game-minutes
  // per attempt and kept failing: no acid, no batteries, no construction robots for 80+ game-minutes.
  const enabled = { ...ELECTRIC, "steel-plate": true, "engine-unit": true, "advanced-circuit": true, "plastic-bar": true, sulfur: true, "chemical-science-pack": true, "basic-oil-processing": true }
  const c = ctx({ enabled, resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"], assemblers: ["assembling-machine-1", "assembling-machine-2"], rowInputs: 4, packs: [RED, "logistic-science-pack", "chemical-science-pack"] })
  const d = design(c, { item: "chemical-science-pack", perSecond: 10 / 60 })
  const full = diffDesign(d, newGraph(), () => undefined)
  const lost = full.missingEdges.find((e) => d.nodes.some((n) => n.role === e.from && n.item === "water"))
  ok(lost !== undefined, "a water edge")
  const built: Record<string, boolean> = { [lost!.from]: true, [lost!.to]: true }
  const diff = { ...full, missing: full.missing.filter((n) => !built[n.role]) }
  const prod = goalsFrom(diff, {}, undefined, true).filter((g) => g.kind === "production")
  ok(prod.length > 2, `several layers (${prod.map((g) => g.phase).join(",")})`)
  eq(prod[0].nodes.length, 0, "the first production goal places no module")
  ok(prod[0].edges.some((e) => e.role === lost!.role), `the lost connection is in it (${prod.map((g) => g.phase).join(",")})`)
})

test("M7d.5: a large robot production goal is split into dependency layers", () => {
  const enabled = { ...ELECTRIC, "steel-plate": true, "engine-unit": true, "advanced-circuit": true, "plastic-bar": true, sulfur: true, "chemical-science-pack": true, "basic-oil-processing": true, "advanced-oil-processing": true, lubricant: true, "sulfuric-acid": true, battery: true, "electric-engine-unit": true, "flying-robot-frame": true, "construction-robot": true, roboport: true }
  const c = ctx({ enabled, resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"], assemblers: ["assembling-machine-1", "assembling-machine-2"], rowInputs: 4, packs: [RED, "logistic-science-pack", "chemical-science-pack"] })
  const stock = robotStock((t) => t === "construction-robotics", (r) => enabled[r as keyof typeof enabled] === true)
  const d = design(c, { item: "chemical-science-pack", perSecond: 10 / 60, stock })
  const diff = diffDesign(d, newGraph(), () => undefined)
  const one = goalsFrom(diff, {})
  eq(one.filter((g) => g.kind === "production").length, 1, "the default is still one production goal")
  const split = goalsFrom(diff, {}, undefined, true)
  const prod = split.filter((g) => g.kind === "production")
  ok(prod.length >= 4, `the robot chain is split (${prod.length} production goals)`)
  const layerOf = (g: (typeof prod)[number]): string => {
    if (g.nodes.some((n) => n.generator === "mining-outpost" || n.generator === "pumpjack-field" || n.generator === "water-pump")) return "raw"
    if (g.nodes.some((n) => n.generator === "smelter-column")) return "metals"
    if (g.nodes.some((n) => n.generator === "oil-complex")) return "oil"
    if (g.nodes.some((n) => n.generator === "chem-row" || n.generator === "fluid-chain")) return "chemicals"
    if (g.nodes.some((n) => n.generator === "circuit-block" || n.generator === "engine-cell")) return "circuits"
    if (g.nodes.some((n) => n.generator === "robot-cell")) return "robot"
    return "parts/other"
  }
  const layers = prod.map((g) => layerOf(g))
  const pos = (l: string): number => layers.indexOf(l)
  ok(pos("raw") >= 0 && pos("metals") > pos("raw"), `raw before metals (${layers.join(",")})`)
  ok(pos("robot") > pos("parts/other") && pos("robot") > pos("circuits"), `the robot cell comes after its parts (${layers.join(",")})`)
  const robot = prod.find((g) => layerOf(g) === "robot")!
  ok(robot.nodes.some((n) => n.generator === "robot-cell"), "the robot cell is its own goal")
  ok(robot.edges.some((e) => e.to === stockRole("construction-robot")), "its input routes are planned with it")
  const metals = prod.find((g) => layerOf(g) === "metals")!
  ok(metals.edges.some((e) => e.item === "iron-ore"), "the ore edges are planned with the smelters")
})

test("M7d.4: after advanced oil processing: one oil complex, pipe-fed chemistry rows, no fluid chains", () => {
  const enabled = { ...ELECTRIC, "steel-plate": true, "engine-unit": true, "advanced-circuit": true, "plastic-bar": true, sulfur: true, "chemical-science-pack": true, "basic-oil-processing": true, "advanced-oil-processing": true, lubricant: true, "sulfuric-acid": true, battery: true, "electric-engine-unit": true }
  const blue = ctx({
    enabled,
    resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"],
    assemblers: ["assembling-machine-1", "assembling-machine-2"],
    rowInputs: 3,
    packs: [RED, "logistic-science-pack", "chemical-science-pack"],
  })
  eq(generatorFor(blue, "petroleum-gas"), "oil-complex", "petroleum")
  eq(generatorFor(blue, "lubricant"), "oil-complex", "lubricant")
  eq(generatorFor(blue, "plastic-bar"), "chem-row", "plastic")
  eq(generatorFor(blue, "sulfur"), "chem-row", "sulfur")
  eq(generatorFor(blue, "sulfuric-acid"), "chem-row", "sulfuric acid (a fluid)")
  eq(generatorFor(blue, "battery"), "chem-row", "batteries")
  eq(generatorFor(blue, "electric-engine-unit"), "assembler-row", "electric engines (lubricant by pipe)")
  const d = design(blue, { item: "chemical-science-pack", perSecond: 10 / 60 })
  eq(d.errors.length, 0, d.errors.join("; "))
  const gens: Record<string, string[]> = {}
  for (const n of d.nodes) (gens[n.generator] ??= []).push(n.role)
  eq(gens["fluid-chain"], undefined, "no fluid chains")
  eq((gens["oil-complex"] ?? []).join(","), "oil-complex", "one oil complex")
  ok((gens["chem-row"] ?? []).length >= 2, `plastic and sulfur rows (${(gens["chem-row"] ?? []).join(", ")})`)
  const complex = d.nodes.find((n) => n.generator === "oil-complex")!
  // Every petroleum edge comes from the complex's petroleum port; the complex takes crude and water.
  const pet = d.edges.filter((e) => e.item === "petroleum-gas")
  ok(pet.length >= 2, `petroleum to both rows (${pet.length})`)
  for (const e of pet) eq(`${e.from}.${e.fromPort}`, "oil-complex.out-petroleum-gas", e.role)
  let petNeed = 0
  for (const e of pet) petNeed += e.rate
  ok(rateOf(complex.def.rates.outputs, "petroleum-gas") + 1e-9 >= petNeed, `complex covers ${petNeed} petroleum/s`)
  ok(d.edges.some((e) => e.to === "oil-complex" && e.item === "crude-oil"), "crude into the complex")
  ok(d.edges.some((e) => e.to === "oil-complex" && e.item === "water"), "water into the complex")
  eq(complex.params.units, 1, "one block")
})

test("M7d.5: an oil family reuses its built complex instead of forking per design", () => {
  const blue = ctx({
    enabled: { ...ELECTRIC, "steel-plate": true, "engine-unit": true, "advanced-circuit": true, "plastic-bar": true, sulfur: true, "chemical-science-pack": true, "basic-oil-processing": true, "advanced-oil-processing": true, lubricant: true, "sulfuric-acid": true, battery: true, "electric-engine-unit": true },
    resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"],
    assemblers: ["assembling-machine-1", "assembling-machine-2"],
    rowInputs: 3,
    packs: [RED, "logistic-science-pack", "chemical-science-pack"],
    providerCaps: { "oil-complex": 5 },
    oilGrows: { "oil-complex": 100 },
  })
  const d = design(blue, { item: "chemical-science-pack", perSecond: 10 / 60 })
  eq(d.errors.length, 0, d.errors.join("; "))
  const complexes = d.nodes.filter((n) => n.generator === "oil-complex")
  eq(complexes.map((n) => n.role).join(","), "oil-complex", "one family member, no ~2")
  ok(complexes[0].need > 5, `it is asked for more than it makes, so it grows (P143): ${complexes[0].need}`)
})

test("B576: each oil consumer takes what a built complex has free; only what fits nowhere gets a new one", () => {
  const base = {
    enabled: { ...ELECTRIC, "steel-plate": true, "engine-unit": true, "advanced-circuit": true, "plastic-bar": true, sulfur: true, "chemical-science-pack": true, "basic-oil-processing": true, "advanced-oil-processing": true, lubricant: true, "electric-engine-unit": true },
    resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"], assemblers: ["assembling-machine-1", "assembling-machine-2"], rowInputs: 4, packs: [RED, "logistic-science-pack", "chemical-science-pack"],
  }
  const target = { item: "chemical-science-pack", perSecond: 33 / 60, stock: [{ item: "electric-engine-unit", perSecond: 0.1 }] }
  const GAS = "petroleum-gas"
  const rates = design(ctx(base), target).edges.filter((e) => e.item === GAS).map((e) => e.rate).sort((a, b) => a - b)
  ok(rates.length >= 2, "two consumers of petroleum")
  const all = rates.reduce((a, b) => a + b, 0)
  // Lubricant a block makes for one petroleum.
  const LUBE = 10 / 112
  const from = (caps: Record<string, { gas: number; grows?: number; booked?: number; lube?: number }>, short: Record<string, boolean> = {}): string => {
    const providerCaps: Record<string, number> = {}
    const oilGrows: Record<string, number> = {}
    const oilBooked: Record<string, Record<string, Record<string, number>>> = {}
    for (const [r, c] of pairs(caps)) {
      providerCaps[r] = c.gas
      oilGrows[r] = c.grows ?? 0
      oilBooked[r] = { [GAS]: { "elsewhere.in": c.booked ?? 0 }, lubricant: { "elsewhere.in": c.lube ?? 0 } }
    }
    const d = design(ctx({ ...base, providerCaps, oilGrows, oilBooked, providerShort: short }), target)
    eq(d.errors.length, 0, d.errors.join("; "))
    const given: Record<string, number> = {}
    for (const e of d.edges) if (e.item === GAS) given[e.from] = (given[e.from] ?? 0) + e.rate
    for (const [r, c] of pairs(caps)) ok((given[r] ?? 0) <= c.gas + (short[r] === true ? 0 : c.grows ?? 0) - (c.booked ?? 0) + 1e-6, `${r} is not booked past what it makes and can grow by`)
    const of = (item: string): string => [...new Set(d.edges.filter((e) => e.item === item && string.find(e.from, "oil-complex", 1, true)[0] !== undefined).map((e) => string.gsub(e.from, "#", "~")[0]))].sort().join(",")
    // (`#2`: this target takes two clusters.)
    return `gas ${of(GAS)}; lubricant ${of("lubricant")}`
  }
  eq(from({ "oil-complex": { gas: 2 * all } }), "gas oil-complex; lubricant oil-complex", "all fits")
  eq(from({ "oil-complex": { gas: all * 0.9 } }), "gas oil-complex,oil-complex~2; lubricant oil-complex", "nine tenths free: what fits stays, the rest gets the new one")
  eq(from({ "oil-complex": { gas: all * 0.9, grows: all } }), "gas oil-complex; lubricant oil-complex", "nine tenths free and room to grow: no new one (P143)")
  eq(from({ "oil-complex": { gas: 2 * all, lube: 2 * all * LUBE } }), "gas oil-complex; lubricant oil-complex~2", "its lubricant is all booked: its petroleum is used all the same")
  eq(from({ "oil-complex": { gas: 2 * all, booked: 2 * all } }), "gas oil-complex~2; lubricant oil-complex", "booked in full by what is not in this design")
  eq(from({ "oil-complex": { gas: all - rates[0], lube: (all - rates[0]) * LUBE }, "oil-complex~2": { gas: 2 * all, booked: 2 * all - rates[0] } }), "gas oil-complex,oil-complex~2; lubricant oil-complex~2", "two together")
  eq(from({ "oil-complex": { gas: all * 0.9, grows: all } }, { "oil-complex": true }), "gas oil-complex,oil-complex~2; lubricant oil-complex", "one that cannot grow gives what it has free (B599)")
})

test("B576 review: a port's booking counts once, a raised one on top of the others', and the nearest complex is the one that grows", () => {
  const base = {
    enabled: { ...ELECTRIC, "steel-plate": true, "engine-unit": true, "advanced-circuit": true, "plastic-bar": true, sulfur: true, "chemical-science-pack": true, "basic-oil-processing": true, "advanced-oil-processing": true },
    resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"], assemblers: ["assembling-machine-1", "assembling-machine-2"], rowInputs: 4, packs: [RED, "logistic-science-pack", "chemical-science-pack"],
  }
  const target = { item: "chemical-science-pack", perSecond: 10 / 60 }
  const GAS = "petroleum-gas"
  const gas = design(ctx(base), target).edges.filter((e) => e.item === GAS).sort((a, b) => b.rate - a.rate)
  ok(gas.length >= 2, "two consumers of petroleum")
  const all = gas.reduce((sum, e) => sum + e.rate, 0)
  const run = (caps: Record<string, number>, booked: Record<string, Record<string, number>>, more: Partial<DesignContext> = {}): ReturnType<typeof design> => {
    const oilBooked: Record<string, Record<string, Record<string, number>>> = {}
    for (const [r, ports] of pairs(booked)) oilBooked[r] = { [GAS]: ports }
    const d = design(ctx({ ...base, providerCaps: caps, oilBooked, ...more }), target)
    eq(d.errors.length, 0, d.errors.join("; "))
    return d
  }
  const from = (d: ReturnType<typeof design>): string => [...new Set(d.edges.filter((e) => e.item === GAS).map((e) => e.from))].sort().join(",")
  const big = `${gas[0].to}.${gas[0].toPort}`
  eq(from(run({ "oil-complex": all }, { "oil-complex": { [big]: gas[0].rate } })), "oil-complex", "sharing off: the feed it has is not counted twice")
  // The kept consumer was booked at a tenth of what it needs now; one outside the design takes the rest of the complex.
  const keep = { [`${GAS}@${gas[0].to}@${gas[0].toPort}`]: "oil-complex" }
  const raised = run({ "oil-complex": all }, { "oil-complex": { [big]: gas[0].rate / 10, "elsewhere.in": all - gas[0].rate } }, { sharing: { keep, spare: {} } })
  eq(from(raised), "oil-complex,oil-complex~2", "the raised consumer and the one outside fill it: no room for another")
  const grown = run({ "oil-complex": all / 2 }, { "oil-complex": Object.fromEntries(gas.map((e) => [`${e.to}.${e.toPort}`, e.rate / 2])) as Record<string, number> })
  ok(from(grown) !== "oil-complex", "ports it feeds may not ask for more than it makes")
  const short = run({ "oil-complex": all }, { "oil-complex": { [big]: gas[0].rate, "elsewhere.in": all - gas[0].rate / 2 } }, { providerShort: { "oil-complex": true }, sharing: { keep, spare: {} } })
  const moved = short.edges.filter((e) => e.from !== "oil-complex" && e.item === GAS && `${e.to}.${e.toPort}` === big).reduce((sum, e) => sum + e.rate, 0)
  near(moved, gas[0].rate / 2, 1e-6, "a short complex keeps its consumer only for what those outside the design leave")
  const at = { "oil-complex": { x: 900, y: 0 }, "oil-complex#2": { x: 10, y: 0 } }
  const far = run({ "oil-complex": 0.01, "oil-complex#2": 0.01 }, {}, { oilGrows: { "oil-complex": 1000, "oil-complex#2": 1000 }, sharing: { keep: {}, spare: {}, at, center: { x: 0, y: 0 } } })
  eq(from(far), "oil-complex#2", "the nearest complex with room to grow")
})

test("B336: a complex run for lubricant burns its surplus petroleum as solid fuel in a steam block of its own", () => {
  // `b335v` seed 44444: the lubricant-only complex's petroleum had no consumer; backed up, it stopped the refinery, so
  // no heavy oil and no lubricant (and no construction robots).
  const enabled = { ...ELECTRIC, "steel-plate": true, "engine-unit": true, "plastic-bar": true, "basic-oil-processing": true, "advanced-oil-processing": true, lubricant: true, "electric-engine-unit": true, "solid-fuel-from-petroleum-gas": true }
  const base = { enabled, resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"], assemblers: ["assembling-machine-1", "assembling-machine-2"], rowInputs: 3, packs: ["electric-engine-unit"], providerCaps: { "oil-complex": 10 } }
  // Second review: only a built complex gets a burner (its power goal would wait on the new complex's later goal).
  const fresh = design(ctx(base), { item: "electric-engine-unit", perSecond: 0.1 })
  eq(fresh.errors.length, 0, fresh.errors.join("; "))
  ok(!fresh.nodes.some((n) => string.find(n.role, ">burner", 1, true)[0] !== undefined), "a new complex: no burner yet")
  const planned = fresh.nodes.find((n) => n.role === "oil-complex~2")!
  const both = { "oil-complex": 10, "oil-complex~2": planned.capacity }
  const c = ctx({ ...base, providerCaps: both })
  const d = design(c, { item: "electric-engine-unit", perSecond: 0.1 })
  eq(d.errors.length, 0, d.errors.join("; "))
  const burner = d.nodes.find((n) => n.role === "oil-complex~2>burner")
  ok(burner !== undefined, `a burner block: ${d.nodes.map((n) => n.role).join(", ")}`)
  eq(burner!.generator, "steam-block", "a steam block")
  eq(burner!.params.fuel, "solid-fuel", "burning solid fuel only")
  ok(burner!.params.overflow === "iron-chest" || burner!.params.overflow === "steel-chest", "with an overflow chest")
  ok((burner!.params.boilers as number) > 1, `sized for the surplus, not the smallest block (${burner!.params.boilers})`)
  eq(burner!.need, 0, "it never asks the power pool to grow")
  const row = d.nodes.find((n) => n.role === "solid-fuel>oil-complex~2>burner")
  eq(row?.generator, "chem-row", "a chemistry row makes the fuel")
  eq(row?.params.recipe, "solid-fuel-from-petroleum-gas", "from petroleum")
  const pet = d.edges.filter((e) => e.from === "oil-complex~2" && e.item === "petroleum-gas")
  eq(pet.map((e) => e.to).join(","), "solid-fuel>oil-complex~2>burner", "the complex's petroleum goes to the row")
  const complex = d.nodes.find((n) => n.role === "oil-complex~2")!
  const lubeCap = complex.def.rates.outputs.find((r) => r.item === "lubricant")!.perSecond
  const petCap = complex.def.rates.outputs.find((r) => r.item === "petroleum-gas")!.perSecond
  let lube = 0
  for (const e of d.edges) if (e.from === "oil-complex~2" && e.item === "lubricant") lube += e.rate
  near(pet[0].rate, (lube / lubeCap) * petCap, 1e-6, "the row takes what the complex makes at its lubricant rate")
  const fuel = d.edges.find((e) => e.from === "solid-fuel>oil-complex~2>burner")
  eq(fuel?.to, "oil-complex~2>burner", "the fuel goes to the block")
  eq(fuel?.item, "solid-fuel", "as solid fuel")
  // B659: the complex has no way out for the burner's pipe; once it stands connected it stays planned.
  const gasPort = `${row!.role}.${pet[0].toPort}`
  const blocked = { [`oil-complex~2=>${gasPort}`]: true }
  const shut = design(ctx({ ...base, providerCaps: both, sharing: { keep: {}, spare: {}, blocked } }), { item: "electric-engine-unit", perSecond: 0.1 })
  ok(!shut.nodes.some((n) => string.find(n.role, ">burner", 1, true)[0] !== undefined), "no route for its gas: no burner")
  ok(shut.nodes.some((n) => n.role === "oil-complex~2"), "the complex stays")
  const fed = design(ctx({ ...base, providerCaps: both, sharing: { keep: { [`petroleum-gas@${row!.role}@${pet[0].toPort}`]: "oil-complex~2" }, spare: {}, blocked } }), { item: "electric-engine-unit", perSecond: 0.1 })
  ok(fed.nodes.some((n) => n.role === row!.role), "one that is connected stays")
  // Without the recipe nothing changes (B193's design), and a complex that only makes petroleum gets no burner.
  const plain = design(ctx({ ...base, enabled: { ...enabled, "solid-fuel-from-petroleum-gas": false }, providerCaps: both }), { item: "electric-engine-unit", perSecond: 0.1 })
  ok(!plain.nodes.some((n) => string.find(n.role, ">burner", 1, true)[0] !== undefined), "no recipe: no burner")
  const blue = design(ctx({ enabled: { ...ELECTRIC, "steel-plate": true, "engine-unit": true, "advanced-circuit": true, "plastic-bar": true, sulfur: true, "chemical-science-pack": true, "basic-oil-processing": true, "solid-fuel-from-petroleum-gas": true }, resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"], assemblers: ["assembling-machine-1", "assembling-machine-2"], rowInputs: 3, packs: [RED, "logistic-science-pack", "chemical-science-pack"] }), { item: "chemical-science-pack", perSecond: 10 / 60 })
  ok(!blue.nodes.some((n) => string.find(n.role, ">burner", 1, true)[0] !== undefined), "petroleum only: no burner")
  eq(burner!.powerW, 0, "outside the power pool")
  eq(nodeServes(burner!), "power", "the block plans in the power goal")
  eq(nodeServes(row!), "power", "and so does its fuel row (it feeds only the block)")
  for (const n of d.nodes) if (n !== burner && n !== row) eq(nodeServes(n) === "power", isPowerRole(n.role), `${n.role}: classified by its role as before`)
  // Review fix: once the complex's consumers are kept (built), the design does not plan the complex again; its burner
  // must stay in the design, sized from the kept demand and the built complex's capacity.
  const keep: Record<string, string> = {}
  for (const e of d.edges) if (e.from === "oil-complex~2" && e.item === "lubricant") keep[`${e.item}@${e.to}@${e.toPort}`] = "oil-complex~2"
  const again = design(ctx({ enabled, resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"], assemblers: ["assembling-machine-1", "assembling-machine-2"], rowInputs: 3, packs: ["electric-engine-unit"], providerCaps: both, sharing: { keep, spare: {} } }), { item: "electric-engine-unit", perSecond: 0.1 })
  eq(again.errors.length, 0, again.errors.join("; "))
  eq(again.nodes.filter((n) => n.generator === "oil-complex").map((n) => n.role).join(","), "oil-complex~2", "the complex that feeds them, and no other")
  const pet2 = again.edges.filter((e) => e.from === "oil-complex~2" && e.item === "petroleum-gas")
  eq(pet2.map((e) => e.to).join(","), "solid-fuel>oil-complex~2>burner", "its burner stays in the design")
  near(pet2[0].rate, pet[0].rate, 1e-6, "sized from the kept lubricant demand")
})

test("B464: an oil complex big enough for its petroleum and its lubricant is not judged short of their sum", () => {
  // `vf28` seed 44444: each new complex read as 18.7/19.2 as soon as it stood, was never given its consumers, and the
  // next design planned another one: 41 were built. Here one size of complex is asked for nearly all it makes.
  const enabled = { ...ELECTRIC, "steel-plate": true, "engine-unit": true, "plastic-bar": true, "basic-oil-processing": true, "advanced-oil-processing": true, lubricant: true, "electric-engine-unit": true }
  const base = { enabled, resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"], assemblers: ["assembling-machine-1", "assembling-machine-2"], rowInputs: 3, packs: ["electric-engine-unit", "plastic-bar"] }
  let tight = 0
  for (let i = 30; i <= 38; i++) {
    const d = design(ctx(base), { item: "electric-engine-unit", perSecond: 0.1, also: [{ item: "plastic-bar", perSecond: 0.1 * i }] })
    for (const n of d.nodes) {
      if (n.generator !== "oil-complex") continue
      const asked: Record<string, number> = {}
      for (const e of d.edges) if (e.from === n.role) asked[e.item] = (asked[e.item] ?? 0) + e.rate
      if (!n.def.rates.outputs.every((o) => (asked[o.item] ?? 0) <= o.perSecond + 1e-6)) continue
      if ((asked["petroleum-gas"] ?? 0) + (asked.lubricant ?? 0) > n.capacity + 1e-6) tight++
      ok(n.need <= n.capacity + 1e-6, `plastic ${0.1 * i}/s, ${n.role}: need ${n.need} of ${n.capacity}`)
    }
  }
  ok(tight > 0, "some size is asked for more than its petroleum capacity in total")
})

test("B337: the crew's measured draw from a module's depot counts as one more consumer, up its inputs", () => {
  // b335f seed 44444: the roboport rollout took 0.233/s of an advanced-circuit block's 0.25/s from its depot.
  const base = {
    enabled: { ...ELECTRIC, "steel-plate": true, "engine-unit": true, "advanced-circuit": true, "plastic-bar": true, sulfur: true, "chemical-science-pack": true, "basic-oil-processing": true },
    resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"],
    assemblers: ["assembling-machine-1", "assembling-machine-2"],
    rowInputs: 3,
    packs: [RED, "logistic-science-pack", "chemical-science-pack"],
  }
  const target = { item: "chemical-science-pack", perSecond: 10 / 60 }
  const first = design(ctx(base), target)
  const circuits = first.nodes.find((n) => n.item === "advanced-circuit")!
  const inputsOf = (d: typeof first): Record<string, number> => {
    const out: Record<string, number> = {}
    for (const e of d.edges) if (e.to === circuits.role) out[e.from] = (out[e.from] ?? 0) + 0
    for (const n of d.nodes) if (out[n.role] !== undefined) out[n.role] = n.need
    return out
  }
  const before = inputsOf(first)
  const drawn = design(ctx({ ...base, depotDraw: { [circuits.role]: 0.2 } }), target)
  const again = drawn.nodes.find((n) => n.role === circuits.role)!
  near(again.need, circuits.need + 0.2, 1e-6, "the module is sized for its consumers and the crew's draw")
  const after = inputsOf(drawn)
  let raised = 0
  for (const [role, need] of pairs(before)) if ((after[role as string] ?? 0) > (need as number) + 1e-6) raised++
  const show = (m: Record<string, number>): string => {
    const parts: string[] = []
    for (const [k, v] of pairs(m)) parts.push(string.format("%s=%.4g", k as string, v as number))
    parts.sort()
    return parts.join(", ")
  }
  ok(raised > 0, `its input providers are raised too: ${show(before)} -> ${show(after)}`)
  const none = design(ctx({ ...base, depotDraw: {} }), target)
  near(none.nodes.find((n) => n.role === circuits.role)!.need, circuits.need, 1e-9, "no draw: unchanged")
})

test("review fix: consumers kept by a parallel oil complex (oil-complex~2) are not planned again", () => {
  const base = {
    enabled: { ...ELECTRIC, "steel-plate": true, "engine-unit": true, "advanced-circuit": true, "plastic-bar": true, sulfur: true, "chemical-science-pack": true, "basic-oil-processing": true, "advanced-oil-processing": true, lubricant: true, "sulfuric-acid": true, battery: true, "electric-engine-unit": true },
    resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"],
    assemblers: ["assembling-machine-1", "assembling-machine-2"],
    rowInputs: 3,
    packs: [RED, "logistic-science-pack", "chemical-science-pack"],
  }
  const first = design(ctx(base), { item: "chemical-science-pack", perSecond: 10 / 60 })
  const keep: Record<string, string> = {}
  for (const e of first.edges) if (e.item === "petroleum-gas" || e.item === "lubricant") keep[`${e.item}@${e.to}@${e.toPort}`] = "oil-complex~2"
  ok(Object.keys(keep).length >= 2, "the first design has oil consumers")
  const again = design(ctx({ ...base, sharing: { keep, spare: {} } }), { item: "chemical-science-pack", perSecond: 10 / 60 })
  eq(again.nodes.filter((n) => n.generator === "oil-complex").map((n) => n.role).join(","), "oil-complex~2", "every oil consumer is kept: no new complex")
  const pet = "petroleum-gas"
  const target = { item: "chemical-science-pack", perSecond: 10 / 60 }
  const role = "oil-complex~2"
  const asked = first.edges.reduce((sum, e) => (e.item === pet ? sum + e.rate : sum), 0)
  const have = asked * 0.6
  const live = { ...base, sharing: { keep, spare: {} }, providerCaps: { [role]: have } }
  // P143: the plan asks it for more than it makes, so it grows (P144: what a consumer is measured taking raises nothing).
  const grown = design(ctx(live), target).nodes.filter((n) => n.generator === "oil-complex")
  eq(grown.map((n) => n.role).join(","), role, "no second complex")
  near(grown[0].need, asked, 1e-6, "sized for all the plan asks of it")
  // Review of the merge: a pipe measured carrying more than planned uses up room, but the plant stays the size of its plan.
  const booked = { [role]: { [pet]: { "elsewhere.in": 60 } } }
  const planned = { [role]: { [pet]: { "elsewhere.in": 5 } } }
  const measured = design(ctx({ ...live, oilBooked: booked, oilPlanned: planned }), target).nodes.filter((n) => n.role === role)
  near(measured[0].need, asked + 5, 1e-6, "planned rates only")
  const fallback = design(ctx({ ...live, providerShort: { [role]: true } }), target)
  const topUps = fallback.edges.filter((e) => e.from !== role && e.item === pet)
  near(topUps.reduce((sum, e) => sum + e.rate, 0), asked - have, 1e-6, "B60 parallel supplies only residual oil demand")
  ok(topUps.every((e) => e.merge === true), "residual routes join a port already supplied by the old complex")
  ok(isOilComplexRole("oil-complex") && isOilComplexRole("oil-complex~2") && isOilComplexRole("oil-complex#2~3"), "family roles")
  ok(!isOilComplexRole("oil-comple"), "not a prefix of the base name")
  // B359: a surplus burner's steam block and fuel row are named after their complex; they are not complexes.
  ok(!isOilComplexRole("oil-complex~3>burner") && !isOilComplexRole("solid-fuel>oil-complex~3>burner"), "burner roles are not complexes")
  // B359 (b355r/b357r/b358r seed 3333, 20 h): the family search reused a built role by prefix; the steam block
  // `oil-complex~3>burner` (3.6 MW of electricity read as petroleum capacity) was picked as the complex, given a crude
  // input it does not have, and 8 power plans failed "no pipe ports" (soak stopped).
  const caps: Record<string, number> = { "oil-complex~3>burner": 3600000 }
  const burner = design(ctx({ ...base, providerCaps: caps }), { item: "chemical-science-pack", perSecond: 10 / 60 })
  eq(burner.nodes.filter((n) => n.generator === "oil-complex" && n.role === "oil-complex~3>burner").length, 0, "the steam block is never the oil complex")
  eq(burner.edges.filter((e) => e.to === "oil-complex~3>burner" && e.item === "crude-oil").length, 0, "no crude into the steam block")
})

test("M7d.4: electric engines and plastic: one oil complex makes the lubricant and the petroleum", () => {
  const enabled = { ...ELECTRIC, "steel-plate": true, "engine-unit": true, "plastic-bar": true, "basic-oil-processing": true, "advanced-oil-processing": true, lubricant: true, "electric-engine-unit": true }
  const c = ctx({ enabled, resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"], assemblers: ["assembling-machine-1", "assembling-machine-2"], rowInputs: 3, packs: ["electric-engine-unit"] })
  const d = design(c, { item: "electric-engine-unit", perSecond: 0.1 })
  eq(d.errors.length, 0, d.errors.join("; "))
  const complexes = d.nodes.filter((n) => n.generator === "oil-complex")
  eq(complexes.map((n) => n.role).join(","), "oil-complex", "one oil complex")
  const lube = d.edges.filter((e) => e.item === "lubricant")
  ok(lube.length >= 1, "lubricant is delivered")
  for (const e of lube) eq(`${e.from}.${e.fromPort}`, "oil-complex.out-lubricant", e.role)
  let need = 0
  for (const e of lube) need += e.rate
  ok(rateOf(complexes[0].def.rates.outputs, "lubricant") + 1e-9 >= need, `lubricant ${need}/s covered`)
  const engines = d.nodes.find((n) => n.item === "electric-engine-unit" && n.generator === "assembler-row")
  ok(engines !== undefined, "an electric engine row")
})

test("M7d.4: a fluid chain already built keeps its role as a fluid chain after the switch", () => {
  const enabled = { ...ELECTRIC, "steel-plate": true, "engine-unit": true, "advanced-circuit": true, "plastic-bar": true, sulfur: true, "chemical-science-pack": true, "basic-oil-processing": true, "advanced-oil-processing": true }
  const base = { enabled, resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"], assemblers: ["assembling-machine-1", "assembling-machine-2"], rowInputs: 3, packs: [RED, "logistic-science-pack", "chemical-science-pack"] }
  const first = design(ctx(base), { item: "chemical-science-pack", perSecond: 10 / 60 })
  const plastic = first.nodes.find((n) => n.item === "plastic-bar")!
  eq(plastic.generator, "chem-row", "new: a chemistry row")
  const again = design(ctx({ ...base, builtGenerators: { [plastic.role]: "fluid-chain" } }), { item: "chemical-science-pack", perSecond: 10 / 60 })
  eq(again.nodes.find((n) => n.role === plastic.role)?.generator, "fluid-chain", "built: still a fluid chain")
  eq(again.errors.length, 0, again.errors.join("; "))
})

test("review fix (Layers14): a built provider with no belt edge is offered as spare, not skipped", () => {
  const g = newGraph()
  const coal = [{ item: "coal", perSecond: 2 }]
  addNode(g, { id: moduleId("idle"), role: "coal*>smelter", kind: "outpost", item: "coal", capacity: { inputs: [], outputs: coal }, planned: { inputs: [], outputs: coal }, powerW: 0, lifecycle: "built", status: "unknown", createdTick: 0 })
  addNode(g, { id: moduleId("planned"), role: "coal*>other", kind: "outpost", item: "coal", capacity: { inputs: [], outputs: coal }, planned: { inputs: [], outputs: coal }, powerW: 0, lifecycle: "planned", status: "unknown", createdTick: 0 })
  addNode(g, { id: moduleId("steam"), role: "power", kind: "power", item: "electricity", capacity: { inputs: [], outputs: [{ item: "electricity", perSecond: 1e6 }] }, planned: { inputs: [], outputs: [] }, powerW: 0, lifecycle: "built", status: "unknown", createdTick: 0 })
  const f = { faction: "x", graph: g, layout: newLayout() } as never
  const s = sharing({ config: { factorySharedProviders: 1 } as never, force: {} as never }, f, 0, true)!
  eq(s.spare.coal?.["coal*>smelter"], 2, "the idle built mine's planned output is spare")
  eq(s.spare.coal?.["coal*>other"], undefined, "a provider not built yet is not")
  eq(s.spare.electricity, undefined, "power is not a tap")
})

test("B575: what a mine built for a port will give it is booked, until another feeds that port", () => {
  const g = newGraph()
  const ore = (perSecond: number) => [{ item: "iron-ore", perSecond }]
  const mine = (id: string, out: number) =>
    addNode(g, { id: moduleId(id), role: id, kind: "outpost", item: "iron-ore", capacity: { inputs: [], outputs: ore(out) }, planned: { inputs: [], outputs: ore(out) }, powerW: 0, lifecycle: "built" } as never)
  mine("old", 4)
  mine("new", 5).feedsNext = [{ port: "out", to: "smelter", toPort: "in-ore", rate: 4 }]
  addNode(g, { id: moduleId("s"), role: "smelter", kind: "module", item: "iron-plate", capacity: { inputs: ore(4), outputs: [] }, planned: { inputs: [], outputs: [] }, powerW: 0, lifecycle: "built" } as never)
  addEdge(g, { id: "e", role: "old=>smelter.in-ore", kind: "belt", item: "iron-ore", from: moduleId("old"), to: moduleId("s"), toPort: "in-ore", plannedRate: 4 } as never)
  const f = { faction: "x", graph: g, layout: newLayout(), retiring: { old: { role: "old", node: "old", depleting: true } } } as unknown as FactoryState
  const s = () => sharing({ config: { factorySharedProviders: 1 } as never, force: {} as never }, f, 0, true)!
  eq(s().next?.["smelter.in-ore"]?.role, "new")
  near(s().spare["iron-ore"]?.new ?? 0, 1, 1e-9, "4 of its 5/s are booked")
  near(freeOutput(f, "iron-ore", { "s.in-ore": true }, []).free.new, 5, 1e-9, "all of it counts for the mine it replaces")
  near(freeOutput(f, "iron-ore", { "other.in-ore": true }, []).free.new, 1, 1e-9, "not for another")
  f.retiring = undefined
  eq(s().next?.["smelter.in-ore"], undefined, "the old mine stays after all: it is for anyone")
  near(s().spare["iron-ore"]?.new ?? 0, 5, 1e-9)
})

test("P96 (rr68 seed 4819313): a row planned to give more than it makes gets no new consumers until it has grown", () => {
  const spare = (cap: number): number | undefined => {
    const g = newGraph()
    const row = (id: string, item: string, out: number, planned: number) =>
      addNode(g, { id: moduleId(id), role: id, kind: "module", item, capacity: { inputs: [], outputs: [{ item, perSecond: out }] }, planned: { inputs: [], outputs: [{ item, perSecond: planned }] }, powerW: 0, lifecycle: "built" } as never)
    // The plan already counts on it growing to 4/s.
    row("smelter", "iron-plate", cap, 4)
    row("gears", "iron-gear-wheel", 1, 1)
    addEdge(g, { id: "e", role: "smelter=>gears.in", kind: "belt", item: "iron-plate", from: moduleId("smelter"), to: moduleId("gears"), toPort: "in", plannedRate: 1.7 } as never)
    const s = sharing({ config: { factorySharedProviders: 1 } as never, force: {} as never }, { faction: "x", graph: g, layout: newLayout() } as never, 0, true)!
    return s.spare["iron-plate"]?.smelter
  }
  eq(spare(1.25), undefined, "1.7/s promised of 1.25/s: only what its machines make counts, not a plan (B552)")
  near(spare(2.5) ?? 0, 0.8, 1e-9, "once it has grown it is offered again")
})

test("B571: the last resort offers what sharing does: nothing of a mine or field booked in full, whatever kind", () => {
  const offers = (generator: string, item: string, dry: number, asked: number): string => {
    const g = newGraph()
    addNode(g, { id: moduleId("src"), role: "src", kind: generator === "mining-outpost" ? "outpost" : "module", generator, item, capacity: { inputs: [], outputs: [{ item, perSecond: 15 }] }, planned: { inputs: [], outputs: [] }, measured: { missing: { depleted: dry }, states: {} }, powerW: 0, lifecycle: "built" } as never)
    addNode(g, { id: moduleId("use"), role: "use", kind: "module", item: "x", capacity: { inputs: [{ item, perSecond: asked }], outputs: [{ item: "x", perSecond: 1 }] }, planned: { inputs: [], outputs: [] }, powerW: 0, lifecycle: "built" } as never)
    addEdge(g, { id: "e", role: "src=>use.in", kind: "belt", item, from: moduleId("src"), to: moduleId("use"), toPort: "in", plannedRate: asked } as never)
    const module = { id: "src", rect: { x: 0, y: 0, w: 1, h: 1 }, def: { entities: [], ports: [] }, canonical: { expand: { maxUnits: 4, perUnit: { rates: { outputs: [{ item, perSecond: 1 }] } } } } }
    const f = { faction: "x", graph: g, layout: { ...newLayout(), modules: [module] }, center: { x: 0, y: 0 }, constraints: { fallback: { [item]: true } }, growRoom: { src: { units: 2, on: "" } } } as never
    const G = globalThis as Record<string, unknown>
    const saved = G.storage
    G.storage = { factions: {} }
    const s = sharing({ config: { factorySharedProviders: 1 } as never, force: {} as never }, f, 0, true)!
    G.storage = saved
    const room = (v: number | undefined): string => (v === undefined ? "-" : string.format("%g", math.floor(v * 100 + 0.5) / 100))
    return `${room(s.spare[item]?.src)} ${room(s.fallbackRoom?.src)}`
  }
  // c3rand 3891760 n36, 9 h: 15 ore/s, 87% of its drills dry, 2/s asked. The last resort counted 13/s and all its room to grow.
  eq(offers("mining-outpost", "iron-ore", 0.87, 2), "- -", "a mine booked past what is left of it")
  eq(offers("mining-outpost", "iron-ore", 0, 2), "15 15", "13/s free and 2 units its ground has room for, of the 4 its shape allows")
  eq(offers("pumpjack-field", "crude-oil", 0, 20), "- -", "an oil field too")
})

test("P149 (user, 2026-12-30): a provider that can be upgraded in place takes a new consumer before a new one is planned", () => {
  // `need9` seed 7718665, 198 min: 0.61 copper/s more got a new smelter and two mines; this one was upgraded 25 min later.
  const spare = (upgradeRoom?: Record<string, number>, constraints: object = {}): number | undefined => {
    const g = newGraph()
    addNode(g, { id: moduleId("n14"), role: "copper", kind: "module", item: "copper-plate", capacity: { inputs: [], outputs: [{ item: "copper-plate", perSecond: 5 }] }, planned: { inputs: [], outputs: [] }, powerW: 0, lifecycle: "built" } as never)
    addNode(g, { id: moduleId("use"), role: "use", kind: "module", item: "x", capacity: { inputs: [{ item: "copper-plate", perSecond: 4.79 }], outputs: [{ item: "x", perSecond: 1 }] }, planned: { inputs: [], outputs: [] }, powerW: 0, lifecycle: "built" } as never)
    addEdge(g, { id: "e", role: "copper=>use.in", kind: "belt", item: "copper-plate", from: moduleId("n14"), to: moduleId("use"), toPort: "in", plannedRate: 4.79 } as never)
    return sharing({ config: { factorySharedProviders: 1 } as never, force: {} as never }, { faction: "x", graph: g, layout: newLayout(), center: { x: 0, y: 0 }, constraints, upgradeRoom } as never, 0, true)!.spare["copper-plate"]?.copper
  }
  near(spare() ?? 0, 0.21, 1e-9, "what it makes now")
  near(spare({ n14: 5 }) ?? 0, 5.21, 1e-9, "10/s with steel furnaces")
  near(spare({ n14: 5 }, { providerShort: { copper: true } }) ?? 0, 0.21, 1e-9, "one that cannot give more offers what it makes")
})

test("B318, B599: a provider that cannot grow still offers what it makes and its belt carries, by pipe or belt", () => {
  const g = newGraph()
  const crude = [{ item: "crude-oil", perSecond: 50.7 }]
  const node = (id: string, role: string, item: string, out: { item: string; perSecond: number }[], generator?: string) =>
    addNode(g, { id: moduleId(id), role, kind: "module", item, generator: generator as never, capacity: { inputs: [], outputs: out }, planned: { inputs: [], outputs: [{ item, perSecond: 7.6 }] }, powerW: 0, lifecycle: "built", status: "unknown", createdTick: 0 })
  node("field", "crude-oil*>plastic", "crude-oil", crude, "pumpjack-field")
  node("plastic", "plastic>labs", "plastic-bar", [{ item: "plastic-bar", perSecond: 0.9 }])
  node("smelter", "iron-plate>labs", "iron-plate", [{ item: "iron-plate", perSecond: 4 }], "assembler-row")
  node("gears", "gear>labs", "iron-gear-wheel", [{ item: "iron-gear-wheel", perSecond: 1 }])
  addEdge(g, { id: "e1", role: "crude-oil*>plastic=>plastic>labs.in", kind: "belt", item: "crude-oil", from: moduleId("field"), to: moduleId("plastic"), toPort: "in", plannedRate: 24.6 } as never)
  addEdge(g, { id: "e2", role: "iron-plate>labs=>gear>labs.in", kind: "belt", item: "iron-plate", from: moduleId("smelter"), to: moduleId("gears"), toPort: "in", plannedRate: 2 } as never)
  const constraints = { providerShort: { "crude-oil*>plastic": true, "iron-plate>labs": true } }
  // The field's live potential needs a faction (`storage`); without one its rated capacity stands in.
  const G = globalThis as Record<string, unknown>
  const saved = G.storage
  G.storage = { factions: {} }
  // Crude comes out of a pipe, plates off a belt.
  const module = (id: string, kind: string, item: string) => ({ id, rect: { x: 0, y: 0, w: 1, h: 1 }, def: { entities: [], ports: [{ id: "out", kind, item }] }, canonical: {} })
  const layout = { ...newLayout(), modules: [module("field", "pipe-out", "crude-oil"), module("smelter", "belt-out", "iron-plate")] }
  const f = { faction: "x", graph: g, layout, constraints } as never
  const s = sharing({ config: { factorySharedProviders: 1 } as never, force: {} as never }, f, 0, true)!
  near(s.spare["crude-oil"]?.["crude-oil*>plastic"] ?? 0, 50.7 - 24.6, 1e-9, "the short field's unbooked crude is spare")
  near(s.spare["iron-plate"]?.["iron-plate>labs"] ?? 0, 2, 1e-9, "2 of the smelter's 4 plates/s are free (rand20 seed 7587711: 82% idle, offered nothing)")
  const belt = (carries: number): number | undefined => {
    g.edges["e2"].capacityRate = carries
    G.storage = { factions: {} }
    const left = sharing({ config: { factorySharedProviders: 1 } as never, force: {} as never }, f, 0, true)!.spare["iron-plate"]?.["iron-plate>labs"]
    G.storage = saved
    return left
  }
  near(belt(3) ?? 0, 1, 1e-9, "its belt carries 3/s: 1 more")
  eq(belt(2), undefined, "a full belt takes no one (B60)")
  near(providerCaps(f)["iron-plate>labs"], 2, 1e-9, "B601: nor do its own consumers get more than the belt carries")
  G.storage = saved
})

test("B467, B599: a mine that cannot grow is a fallback for new consumers while it has output free", () => {
  const g = newGraph()
  const layout = newLayout()
  const node = (id: string, role: string, x: number): void => {
    addNode(g, { id: moduleId(id), role, kind: "outpost", item: "coal", generator: "mining-outpost", capacity: { inputs: [], outputs: [{ item: "coal", perSecond: 4 }] }, planned: { inputs: [], outputs: [{ item: "coal", perSecond: 4 }] }, powerW: 0, lifecycle: "built", status: "unknown", createdTick: 0 } as never)
    layout.modules.push({ id: moduleId(id), def: { params: {}, ports: [] }, canonical: { params: {} }, transform: { rot: 0, mirror: false }, rect: { x, y: 0, w: 4, h: 4 }, fixed: true } as never)
  }
  node("near", "coal>power", 0)
  node("far", "coal>smelter", 100)
  node("idle", "coal>idle", 200)
  addNode(g, { id: moduleId("plates"), role: "smelter", kind: "module", item: "iron-plate", capacity: { inputs: [], outputs: [] }, planned: { inputs: [], outputs: [] }, powerW: 0, lifecycle: "built", status: "unknown", createdTick: 0 } as never)
  for (const id of ["near", "far"]) addEdge(g, { id: `e-${id}`, role: `${id}=>smelter.in-${id}`, kind: "belt", item: "coal", from: moduleId(id), to: moduleId("plates"), toPort: `in-${id}`, plannedRate: 0.1 } as never)
  const f = { faction: "x", graph: g, layout, center: { x: 0, y: 0 }, constraints: { fallback: { coal: true }, providerShort: { "coal>power": true, "coal>idle": true } } } as never
  eq(fallbackProducers(f)?.coal?.join(","), "coal>power,coal>smelter,coal>idle", "nearest first; the design gives it what fits (`shortSplit`)")
  g.edges["e-near"].plannedRate = 4
  eq(fallbackProducers(f)?.coal?.join(","), "coal>smelter,coal>idle", "booked in full: no fallback")
})

test("B205 (user, 2026-11-12): once medium poles are researched every new module but the solar field uses them", () => {
  const d = design(ctx({ pole: "medium-electric-pole" }), { item: RED, perSecond: 1 })
  ok(d.nodes.length > 0, "a design")
  for (const n of d.nodes) {
    if (n.generator === "solar-field") continue
    const small = n.def.entities.some((e) => e.name === "small-electric-pole")
    eq(small, false, `${n.role} (${n.generator}) has no small pole`)
  }
  const plain = design(ctx({}), { item: RED, perSecond: 1 })
  ok(plain.nodes.some((n) => n.def.entities.some((e) => e.name === "small-electric-pole")), "before the research: the generators' default")
})

/** A stand-in mall for T1: a gear row whose chest-out ports name what a mall makes. */
function fakeMall(products: string[]): ModuleDef {
  const def = generate(F, "assembler-row", { recipe: "iron-gear-wheel", count: 2 }) as ModuleDef
  return { ...def, ports: [...def.ports, ...products.map((item) => ({ id: `out-${item}`, kind: "chest-out", pos: { x: 0.5, y: 0.5 }, dir: 0, item }) as Port)] }
}

test("B205 (user, 2026-11-12): with the mall, buildings the design places in numbers get machine-made stock rows", () => {
  const mall = fakeMall(["transport-belt", "inserter", "assembling-machine-1", "electric-mining-drill", "pipe"])
  const c = ctx({
    enabled: { ...ELECTRIC, pipe: true, "stone-furnace": true, lab: true, "electronic-circuit": true, "copper-cable": true, inserter: true, "assembling-machine-1": true, boiler: true, "steam-engine": true },
    rowInputs: 3,
    make: (gen, params) => (gen === "curated" ? mall : (generate(F, gen as GeneratorName, params) as ModuleDef)),
  })
  const target = { item: RED, perSecond: 1, mall: { id: "fake-mall", utilization: 0.25 } }
  // Before robots are coming nothing builds from the stock: no generated rows.
  eq(design(c, target).nodes.some((n) => string.sub(n.role, 1, 6) === "stock:"), false, "no robots yet, no generated stock")
  c.builtGenerators = { "stock:construction-robot": "robot-cell" }
  const d = design(c, target)
  const rows = d.nodes.filter((n) => string.sub(n.role, 1, 6) === "stock:").map((n) => n.role)
  rows.sort()
  ok(rows.indexOf("stock:stone-furnace") >= 0, `the furnaces of its smelter columns: ${rows.join(",")}`)
  for (const item of ["transport-belt", "inserter", "assembling-machine-1", "electric-mining-drill", "pipe"]) ok(rows.indexOf(`stock:${item}`) < 0, `not ${item}: the mall makes it`)
  // Without the mall, or for buildings the design places fewer than BUILD_STOCK_MIN times, no generated rows.
  const plain = design(c, { item: RED, perSecond: 1 })
  eq(plain.nodes.some((n) => string.sub(n.role, 1, 6) === "stock:"), false, "no mall, no generated stock")
  const first = design(c, { ...target, stock: [{ item: "stone-furnace", perSecond: 0.01 }] })
  for (const st of buildStock(c, first, target, { "stone-furnace": true })) {
    let placed = 0
    for (const n of first.nodes) for (const e of n.def.entities) if ((F.itemToPlace(e.name) ?? e.name) === st.item) placed++
    ok(placed >= BUILD_STOCK_MIN, `${st.item}: placed ${placed} times`)
    ok(st.item !== "stone-furnace", "a building already stocked is not stocked twice")
  }
})

test("B326 (D91): before robots, a building the crew keeps hand-crafting gets a generated stock row at its hand rate", () => {
  // b325 soaks: the mall sat 93% blocked on full chests while the crew hand-crafted the furnaces, poles and chemical
  // plants it never makes; B205's rows waited for robots, which waited on the crew.
  const mall = fakeMall(["transport-belt", "inserter", "assembling-machine-1", "electric-mining-drill", "pipe"])
  const c = ctx({
    enabled: { ...ELECTRIC, pipe: true, "stone-furnace": true, lab: true, "electronic-circuit": true, "copper-cable": true, inserter: true, "assembling-machine-1": true, boiler: true, "steam-engine": true },
    rowInputs: 3,
    make: (gen, params) => (gen === "curated" ? mall : (generate(F, gen as GeneratorName, params) as ModuleDef)),
  })
  const target = { item: RED, perSecond: 1, mall: { id: "fake-mall", utilization: 0.25 } }
  c.handMade = { "stone-furnace": 0.05, "transport-belt": 0.2 }
  const d = design(c, target)
  const rows = d.nodes.filter((n) => string.sub(n.role, 1, 6) === "stock:").map((n) => n.role)
  eq(rows.indexOf("stock:stone-furnace") >= 0, true, `the hand-crafted furnace gets a row: ${rows.join(",")}`)
  eq(rows.indexOf("stock:transport-belt"), -1, "not a belt: the mall makes it")
  eq(rows.indexOf("stock:lab"), -1, "not a lab: never hand-crafted, and no robots yet")
  const first = design(c, { ...target, stock: [] })
  const st = buildStock(c, first, target, {}).find((x) => x.item === "stone-furnace")
  ok(st !== undefined && math.abs(st.perSecond - 0.05) < 1e-9, `planned at the hand rate: ${st?.perSecond ?? "none"}`)
  c.handMade = undefined
  eq(design(c, target).nodes.some((n) => string.sub(n.role, 1, 6) === "stock:"), false, "nothing hand-crafted: no generated stock before robots")
  // P91: a belt tier only the route planner chose.
  c.enabled["fast-transport-belt"] = true
  c.handMade = { "fast-transport-belt": 0.1 }
  const fast = () => buildStock(c, first, target, {}).find((x) => x.item === "fast-transport-belt")
  eq(first.edges.some((e) => e.belt === "fast-transport-belt"), false, "no design edge uses it")
  ok(math.abs((fast()?.perSecond ?? 0) - 0.1) < 1e-9, "a row at the hand rate")
  c.handMade = { "stone-furnace": 0.05 }
  eq(fast(), undefined, "a tier nobody hand-crafts gets none")
  // P121: undergrounds and splitters are only in routes.
  c.enabled["underground-belt"] = true
  c.enabled["fast-underground-belt"] = true
  c.enabled.splitter = true
  c.handMade = { "fast-underground-belt": 0.1, splitter: 0.02 }
  const parts = () => buildStock(c, first, target, {}).filter((x) => string.find(x.item, "underground-belt", 1, true)[0] !== undefined || x.item === "splitter").map((x) => `${x.item}=${string.format("%.3g", x.perSecond)}`).join(",")
  eq(parts(), "fast-underground-belt=0.2,splitter=0.02", "a row each at the hand rate (two undergrounds a craft); none for the tier nobody crafts")
  eq(buildStock(c, first, target, { "fast-underground-belt": true }).some((x) => x.item === "fast-underground-belt"), false, "not twice")
  c.enabled["fast-splitter"] = true
  c.handMade = { "fast-underground-belt": 0.01, splitter: 0.01, "fast-splitter": 0.01 }
  const full = design(c, target)
  eq(full.errors.length, 0, full.errors.join("; "))
  for (const item of ["fast-underground-belt", "splitter", "fast-splitter"]) ok(full.nodes.some((n) => n.role === `stock:${item}`), `a row for ${item}: ${full.nodes.map((n) => n.role).join(",")}`)
  // P135: the design names stone furnaces and plain inserters; the crew upgrades them in place.
  const smelt = { ...first, nodes: first.nodes.filter((n) => n.def.entities.some((e) => e.name === "stone-furnace")) }
  eq(smelt.nodes.length > 0, true, "a smelter of stone furnaces")
  c.enabled["steel-furnace"] = true
  c.handMade = { "steel-furnace": 0.02 }
  ok(buildStock(c, smelt, target, {}).some((x) => x.item === "steel-furnace"), "a row for the upgrade the crew makes by hand")
  c.handMade = { "stone-furnace": 0.02 }
  eq(buildStock(c, smelt, target, {}).some((x) => x.item === "steel-furnace"), false, "none for an upgrade nobody makes")
  // P87 (user, in-session 2026-12-30): one for an upgrade that waits for its parts, at once, and sized for what is placed.
  c.upgradeParts = { "steel-furnace": true }
  c.placed = { "steel-furnace": 0.25 }
  eq(buildStock(c, smelt, target, {}).find((x) => x.item === "steel-furnace")?.perSecond, 0.25, "a row at the placement rate")
  const sized = design(c, target)
  const row = sized.nodes.find((n) => n.item === "steel-furnace")
  ok(row !== undefined && (row.crew ?? 0) >= 0.25 - 1e-9, `as many machines as that takes, not the smallest row: ${row?.crew ?? "none"}`)
  c.upgradeParts = undefined
  c.placed = undefined
  c.rowInputs = 2
  eq(buildStock(c, first, target, {}).some((x) => x.item === "splitter"), false, "a splitter takes three ingredients: no row where rows take two")
})

test("B211: each generated stock row plans as its own goal, with the rows only it needs, after every production layer", () => {
  // m7-b208 seed 44444: the generated stock was one production goal of 12 modules and 21 connections. It planned ~33
  // game-minutes per attempt, failed on one row's connection, and held up every production goal behind it.
  const mall = fakeMall(["transport-belt", "inserter", "assembling-machine-1", "electric-mining-drill", "pipe"])
  const c = ctx({
    enabled: { ...ELECTRIC, pipe: true, "stone-furnace": true, lab: true, "electronic-circuit": true, "copper-cable": true, inserter: true, "assembling-machine-1": true, boiler: true, "steam-engine": true },
    rowInputs: 3,
    make: (gen, params) => (gen === "curated" ? mall : (generate(F, gen as GeneratorName, params) as ModuleDef)),
  })
  c.builtGenerators = { "stock:construction-robot": "robot-cell" }
  const d = design(c, { item: RED, perSecond: 1, mall: { id: "fake-mall", utilization: 0.25 } })
  ok((d.buildStock ?? []).length >= 2, `generated stock: ${(d.buildStock ?? []).join(",")}`)
  const prod = goalsFrom(diffDesign(d, newGraph(), () => undefined), {}, undefined, true).filter((g) => g.kind === "production")
  const phases = prod.map((g) => g.phase ?? "?")
  let firstStock = -1
  for (let i = 0; i < prod.length; i++) {
    const phase = phases[i]
    if (string.sub(phase, 1, 6) !== "stock:") {
      ok(firstStock < 0, `no production layer after a stock goal (${phases.join(",")})`)
      continue
    }
    if (firstStock < 0) firstStock = i
    const item = string.sub(phase, 7)
    ok((d.buildStock ?? []).indexOf(item) >= 0, `${item} is generated stock`)
    for (const n of prod[i].nodes) ok(string.sub(n.role, -(item.length + 6)) === `stock:${item}`, `${n.role} is ${item}'s own row`)
  }
  for (const item of d.buildStock ?? []) ok(phases.indexOf(`stock:${item}`) >= 0, `a goal for ${item} (${phases.join(",")})`)
})

test("m7-b222 (user, 2026-11-14): storage chests are stocked, and an item the crew has no source for gets a stock row", () => {
  const robots = robotStock((t) => t === "construction-robotics", (r) => r === "storage-chest" || r === "roboport")
  ok(robots.some((st) => st.item === "storage-chest"), "storage chests with the robots' stock")
  const unsourced: Record<string, number> = {}
  ok(noteUnsourced(unsourced, { "plastic-bar": { demand: 90, action: NO_SOURCE }, "iron-plate": { demand: 50, action: "gather 50" } }), "plastic noted")
  eq(unsourced["iron-plate"], undefined, "a gathered item is not")
  ok(!noteUnsourced(unsourced, { "plastic-bar": { demand: 30, action: NO_SOURCE } }), "a smaller demand changes nothing")
  eq(unsourced["plastic-bar"], 90, "the largest demand is kept")
  eq(supplyStock(unsourced, (r) => r === "plastic-bar").map((st) => st.item).join(","), "plastic-bar", "a plastic stock row")
  eq(supplyStock(unsourced, () => false).length, 0, "none while its recipe is locked")
  // The design places it as a buffered chemical plant row.
  const enabled = { ...ELECTRIC, "steel-plate": true, "engine-unit": true, "advanced-circuit": true, "plastic-bar": true, sulfur: true, "chemical-science-pack": true, "basic-oil-processing": true, "advanced-oil-processing": true, lubricant: true, "sulfuric-acid": true }
  const c = ctx({ enabled, resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"], assemblers: ["assembling-machine-1", "assembling-machine-2"], rowInputs: 4, packs: [RED, "logistic-science-pack", "chemical-science-pack"] })
  const d = design(c, { item: "chemical-science-pack", perSecond: 10 / 60, stock: supplyStock(unsourced, (r) => r === "plastic-bar") })
  const row = d.nodes.find((n) => n.role === stockRole("plastic-bar"))
  ok(row !== undefined, "a plastic stock node")
  eq(row!.generator, "chem-row", "a chemical plant row")
  ok(row!.def.entities.some((e) => e.buffer === true), "with a buffer chest (the supply point)")
})

test("B228: a smelted item the crew has no source for is stocked from a furnace column, not an assembler row", () => {
  const enabled = { ...ELECTRIC, "steel-plate": true }
  const c = ctx({ enabled, resources: ["iron-ore", "copper-ore", "coal", "stone"], assemblers: ["assembling-machine-1"] })
  const d = design(c, { item: RED, perSecond: 1, stock: supplyStock({ "steel-plate": 40 }, (r) => r === "steel-plate") })
  const row = d.nodes.find((n) => n.role === stockRole("steel-plate"))
  ok(row !== undefined, `a steel stock node (errors: ${(d.errors ?? []).join("; ")})`)
  eq(row!.generator, "smelter-column", "a furnace column")
  ok(row!.def.entities.some((e) => e.buffer === true), "with a buffer chest (the supply point)")
  ok(!row!.def.entities.some((e) => string.sub(e.name, 1, 18) === "assembling-machine"), "no assembling machine")
})

test("P76: a brick shortfall the crew handles still gets a furnace column with a buffer", () => {
  const short = { "stone-brick": { demand: 30, action: "smelt site for stone-brick on stone" }, "iron-plate": { demand: 50, action: "gather 50" } }
  const noted: Record<string, number> = {}
  ok(noteUnsourced(noted, short, { "stone-brick": "stone" }), "noted")
  eq(noted["iron-plate"], undefined, "only building materials")
  const c = ctx({ enabled: { ...ELECTRIC, "steel-plate": true, "stone-brick": true }, resources: ["iron-ore", "copper-ore", "coal", "stone"], assemblers: ["assembling-machine-1"] })
  const d = design(c, { item: RED, perSecond: 1, stock: supplyStock(noted, (r) => r === "stone-brick") })
  const row = d.nodes.find((n) => n.role === stockRole("stone-brick"))
  eq(d.errors.join("; "), "", "no design error")
  eq(row?.generator, "smelter-column", "a furnace column")
  ok(row!.def.entities.some((e) => e.buffer === true), "with a buffer chest (the supply point)")
  ok(d.edges.some((e) => e.to === row!.role && e.item === "stone"), "fed with stone")
})

test("B228 (user, 2026-11-17): the late pole waits until its machine-only materials have a built producer", () => {
  // A medium pole: copper cable and iron sticks by hand, steel only from a furnace.
  const ings = ["copper-cable", "iron-stick", "steel-plate"]
  const hand = (item: string): boolean => item !== "steel-plate"
  ok(!latePoleSourced(ings, hand, () => false), "no steel producer built: keep the small pole")
  ok(latePoleSourced(ings, hand, (item) => item === "steel-plate"), "a built steel producer: the medium pole")
  ok(latePoleSourced(["copper-cable", "iron-stick"], hand, () => false), "hand-craftable materials need no producer")
})

/** The B205 fixture: a red-science design with a stand-in mall and robots on the way. */
function stockFixture(): { c: DesignContext; target: { item: string; perSecond: number; mall: { id: string; utilization: number } } } {
  const mall = fakeMall(["transport-belt", "inserter", "assembling-machine-1", "electric-mining-drill", "pipe"])
  const c = ctx({
    enabled: { ...ELECTRIC, pipe: true, "stone-furnace": true, lab: true, "electronic-circuit": true, "copper-cable": true, inserter: true, "assembling-machine-1": true, boiler: true, "steam-engine": true },
    rowInputs: 3,
    make: (gen, params) => (gen === "curated" ? mall : (generate(F, gen as GeneratorName, params) as ModuleDef)),
    builtGenerators: { "stock:construction-robot": "robot-cell" },
  })
  return { c, target: { item: RED, perSecond: 1, mall: { id: "fake-mall", utilization: 0.25 } } }
}

test("M7d.6 (user, 2026-11-16: widen the generated stock): every building the design places gets a row", () => {
  const { c, target } = stockFixture()
  const d = design(c, target)
  const placed: Record<string, number> = {}
  for (const n of d.nodes) for (const e of n.def.entities) placed[e.name] = (placed[e.name] ?? 0) + 1
  // The steam block's boilers: 3 in this design, under B205's old threshold of 10.
  ok(placed["boiler"] !== undefined && placed["boiler"] < 10, `few boilers placed: ${placed["boiler"]}`)
  const row = d.nodes.find((n) => n.role === "stock:boiler")
  ok(row !== undefined && row.generatedStock === true, "a generated boiler row")
  for (const n of d.nodes) if (string.sub(n.role, 1, 6) !== "stock:") ok(n.generatedStock !== true, `${n.role} is not a generated row`)
})

test("M7d.6: route parts count for the generated stock (belts, pipe parts, poles)", () => {
  const { c, target } = stockFixture()
  c.make = (gen, params) => (gen === "curated" ? fakeMall(["inserter"]) : (generate(F, gen as GeneratorName, params) as ModuleDef))
  c.fluidParts = ["pipe"]
  // A stand-in pole item the facts have a recipe for.
  c.pole = "stone-furnace"
  const edge = (item: string): DesignEdge => ({ role: `${item}>x`, item, from: "a", fromPort: "out", to: "x", toPort: "in", rate: 1, headroomRate: 1, belt: "transport-belt", decision: { action: "none" } as DesignEdge["decision"] })
  // No module at all: only the routes place anything.
  const d = { nodes: [], edges: [edge("iron-plate"), edge("water")] } as unknown as Design
  const items = buildStock(c, d, target, {}).map((s) => s.item)
  items.sort()
  eq(items.join(","), "pipe,stone-furnace,transport-belt", "the belt edge's belt, the fluid edge's pipe, the pole lines' pole")
})


// B233 (user, in-session 2026-11-25): a consumer was built in an earlier goal than its unbuilt provider and starved
// (`design-222`: the robot chain's steel row and the mall's iron smelter).
function b233Diff(serves: Record<string, "mall">, techs: Record<string, string[]> = {}): ReturnType<typeof diffDesign> {
  const c = ctx()
  const d = design(c, { item: RED, perSecond: 10 / 60 })
  const g = graphWith(d, ["power", "coal>power", "labs"])
  const diff = diffDesign(d, g, () => undefined)
  diff.missing = diff.missing.map((n) => {
    if (serves[n.role] === undefined && techs[n.role] === undefined) return n
    const copy = { ...n, family: n.role, serves: serves[n.role] }
    if (techs[n.role] !== undefined) copy.def = { ...n.def, requiresTech: techs[n.role] }
    return copy
  })
  return diff
}

function goalWith(goals: ReturnType<typeof goalsFrom>, role: string): string {
  for (const gs of goals) for (const n of gs.nodes) if (n.role === role) return gs.kind
  return "none"
}

function edgeGoal(goals: ReturnType<typeof goalsFrom>, from: string, to: string): string {
  for (const gs of goals) for (const e of gs.edges) if (e.from === from && e.to === to) return gs.kind
  return "none"
}

test("B233: an unbuilt provider in a later goal than its consumer is pulled into the consumer's goal", () => {
  const diff = b233Diff({ [SMELT_FE]: "mall" })
  const consumers = diff.missingEdges.filter((e) => e.from === SMELT_FE).map((e) => e.to)
  ok(consumers.length > 0, "the iron smelter feeds something")
  const goals = goalsFrom(diff, {})
  eq(goalWith(goals, SMELT_FE), "production", "the mall-serving smelter is planned with its consumers")
  for (const to of consumers) eq(edgeGoal(goals, SMELT_FE, to), "production", `its edge to ${to} too`)
  eq(goals.filter((gs) => gs.kind === "mall").length, 0, "the emptied mall goal is dropped")
})

test("B233: a provider behind a trigger technology keeps its goal, and its consumer goes with it", () => {
  const diff = b233Diff({ [SMELT_FE]: "mall" }, { [SMELT_FE]: ["tech:late"] })
  const consumer = diff.missingEdges.filter((e) => e.from === SMELT_FE)[0].to
  const goals = goalsFrom(diff, {}, (t) => t === "tech:late")
  eq(goalWith(goals, SMELT_FE), "mall", "the provider waits where it was")
  eq(goalWith(goals, consumer), "mall", "the consumer waits with it")
  eq(edgeGoal(goals, SMELT_FE, consumer), "mall", "and so does their edge")
})

test("B233 (bug 4): a relocated provider with a sealed output is planned in its consumer's goal", () => {
  const base = b233Diff({})
  const consumers = base.missingEdges.filter((e) => e.from === SMELT_FE).map((e) => e.to)
  const target = consumers[0]
  const diff = b233Diff({ [target]: "mall" })
  const goals = goalsFrom(diff, {}, undefined, false, {}, { [SMELT_FE]: target })
  eq(goalWith(goals, SMELT_FE), "mall", "the provider moves to its consumer's goal")
  eq(edgeGoal(goals, SMELT_FE, target), "mall", "with the edge whose route was sealed")
  for (const to of consumers) eq(goalWith(goals, to), "mall", `and its other consumer ${to} follows instead of starving`)
})

test("B233 (review): a chain behind a trigger-blocked provider ends in one consistent order, every provider no later than its consumer", () => {
  const base = b233Diff({})
  const mine = base.missingEdges.filter((e) => e.to === SMELT_FE)[0].from
  const diff = b233Diff({ [mine]: "mall" }, { [mine]: ["tech:late"] })
  const goals = goalsFrom(diff, {}, (t) => t === "tech:late")
  const at: Record<string, number> = {}
  goals.forEach((gs, i) => gs.nodes.forEach((n) => (at[n.role] = i)))
  eq(goalWith(goals, SMELT_FE), "mall", "the smelter follows its blocked mine")
  for (const e of diff.missingEdges) {
    if (at[e.from] === undefined || at[e.to] === undefined) continue
    ok(at[e.from] <= at[e.to], `${e.from} (goal ${at[e.from]}) comes no later than ${e.to} (goal ${at[e.to]})`)
  }
})

test("B235: a new consumer whose feed from a built provider was blocked is not handed that provider's spare again", () => {
  const free = design(ctx({ enabled: ELECTRIC, sharing: { keep: {}, spare: { coal: { "coal*>test": 100 } } } }), { item: RED, perSecond: 1 })
  const tapped = free.edges.filter((e) => e.from === "coal*>test")
  ok(tapped.length > 0, "without a block, new coal consumers tap the built provider's spare")
  const port = tapped[0]
  const d = design(ctx({
    enabled: ELECTRIC,
    sharing: { keep: {}, spare: { coal: { "coal*>test": 100 } }, blocked: { [`coal*>test=>${port.to}.${port.toPort}`]: true } },
  }), { item: RED, perSecond: 1 })
  const again = d.edges.filter((e) => e.from === "coal*>test" && e.to === port.to && e.toPort === port.toPort)
  eq(again.length, 0, `${port.to}.${port.toPort} is not fed from the blocked provider again`)
  ok(d.edges.some((e) => e.to === port.to && e.toPort === port.toPort), "it still gets a coal feed from another provider")
  for (const e of tapped.slice(1)) ok(d.edges.some((x) => x.from === "coal*>test" && x.to === e.to && x.toPort === e.toPort), `${e.to} still taps it`)
})

test("B236: only a built stock row is a crew source for the late pole's machine-only materials", () => {
  const made = crewSourced([
    { role: "steel-plate>engine-unit>chemical-science-pack>labs", lifecycle: "built" },
    { role: "stock:plastic-bar", lifecycle: "building" },
    { role: "stock:battery~2", lifecycle: "built" },
  ])
  eq(made["steel-plate"], undefined, "a production steel column feeding its consumer is not a crew source")
  eq(made["plastic-bar"], undefined, "a stock row still building is not one yet")
  eq(made["battery"], true, "a built (parallel) stock row is")
  const ings = ["copper-cable", "iron-stick", "steel-plate"]
  const hand = (item: string): boolean => item !== "steel-plate"
  ok(!latePoleSourced(ings, hand, (item) => made[item] === true), "so the late pole waits for the steel stock row")
})

test("bench15 seed 44444: a provider asked for more than its remaining units grows by all of them", () => {
  const def = miningOutpost(F, { resource: "coal", rows: 2, sides: 2 })
  const per = def.expand!.perUnit.rates.outputs[0].perSecond
  const max = def.expand!.maxUnits
  eq(unitsFor(def, "coal", per * 1.5), 2, "a need of 1.5 units grows by 2")
  eq(unitsFor(def, "coal", per * (max + 5)), max, "a need past the ceiling grows by every unit left")
  eq(unitsFor({ ...def, expand: { ...def.expand!, maxUnits: 0 } }, "coal", per), undefined, "no unit left: unexpandable")
})


test("P116 (user, 2026-12-28): a stage ends as soon as its packs are automated, pending goals or not", () => {
  const stages = parseStages("a=10;a=30,b=30;a=30,b=30,c=10;a=30,b=30,c=30")
  eq(stageOver(stages, 1, { a: true }, "none"), false, "green not automated yet")
  eq(stageOver(stages, 1, { a: true, b: true }, "none"), true, "automated: at once")
  eq(stageOver(stages, 3, { a: true, b: true, c: true }, "none"), false, "the last stage never ends")
})

test("D93 (user, 2026-12-05): the small blue stage ends once the robot technologies are researched", () => {
  const stages = parseStages("a=10;a=30,b=30;a=30,b=30,c=10;a=30,b=30,c=30")
  const all = { a: true, b: true, c: true }
  eq(stageOver(stages, 2, { a: true, b: true }, "none"), false, "blue not automated yet")
  eq(stageOver(stages, 2, all, "robots"), false, "automated, the robot technologies not researched yet")
  eq(stageOver(stages, 2, all, "none"), true, "robots researched: at once")
})


test("B274 (acc4 seed 44444): a parallel provider's name is never another node's own provider name", () => {
  // Parallel providers and parallel consumers both take `~N`. A built second ore mine of the first iron smelter
  // (`iron-ore>iron-plate>…~2`, feeding that smelter) is the very name of a second smelter's own mine: the design bound
  // the new smelter's ore feed to the built mine whose port was taken.
  const probe = design(ctx({ enabled: ELECTRIC }), { item: RED, perSecond: 1 })
  const smelter = probe.nodes.find((n) => n.item === "iron-plate" && probe.edges.some((e) => e.from === n.role && e.to === `${RED}>labs`))!
  const ore = probe.edges.find((e) => e.to === smelter.role && e.item === "iron-ore")!
  const port = `${smelter.role}.${ore.toPort}`
  const d = design(ctx({
    enabled: ELECTRIC,
    providerShort: { [smelter.role]: true, [ore.from]: true },
    providerCaps: { [smelter.role]: 0.05, [ore.from]: 0.05, [`${ore.from}~2`]: 0.05 },
    providerFeeds: { [ore.from]: { [port]: true }, [`${ore.from}~2`]: { [port]: true } },
  }), { item: RED, perSecond: 1 })
  const roles: Record<string, boolean> = {}
  for (const n of d.nodes) roles[n.role] = true
  const parallel = d.nodes.filter((n) => n.item === "iron-plate" && n.role !== smelter.role && d.edges.some((e) => e.from === n.role && e.to === `${RED}>labs`))
  ok(parallel.length > 0, `a parallel smelter: ${d.nodes.map((n) => n.role).join(", ")}`)
  ok(roles[`${smelter.role}~2`] !== true, `not named ${smelter.role}~2, whose mine name is taken by the built mine of the first smelter`)
  let checked = 0
  for (const n of d.nodes) {
    const [rest] = string.match(n.role, "^[^>]+>(.+)$")
    if (rest === undefined || roles[rest] !== true) continue
    checked++
    ok(d.edges.some((e) => e.from === n.role && e.to === rest), `${n.role} feeds ${rest}: ${d.edges.filter((e) => e.from === n.role).map((e) => e.to).join(",")}`)
  }
  ok(checked >= 3, `checked ${checked} provider names`)
})

test("B305 (acc12 seed 44444): a built idle parallel provider is reused, its own input rows are no name clash", () => {
  // Nine engine cells were built before the blue row: each replan read cell ~2's own steel row (`steel-plate>…~2`) as
  // B274's clash, skipped ~2 and planned a new cell. None of them was ever connected.
  const blue = ctx({
    enabled: { ...ELECTRIC, "steel-plate": true, "engine-unit": true, "advanced-circuit": true, "plastic-bar": true, sulfur: true, "chemical-science-pack": true, "basic-oil-processing": true },
    resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"],
    assemblers: ["assembling-machine-1"],
    rowInputs: 3,
    packs: [RED, "logistic-science-pack", "chemical-science-pack"],
  })
  const target = { item: "chemical-science-pack", perSecond: 0.3 }
  const probe = design(blue, target)
  const engine = probe.nodes.find((n) => n.item === "engine-unit")!
  const steel = probe.edges.find((e) => e.to === engine.role && e.item === "steel-plate")!
  const iron = probe.edges.find((e) => e.to === engine.role && e.item === "iron-plate")
  const cell2 = `${engine.role}~2`
  const caps: Record<string, number> = { [engine.role]: 0.1, [cell2]: 0.1, [steel.from]: 1, [`steel-plate>${cell2}`]: 1 }
  const feeds: Record<string, Record<string, boolean>> = {
    [steel.from]: { [`${engine.role}.${steel.toPort}`]: true },
    [`steel-plate>${cell2}`]: { [`${cell2}.${steel.toPort}`]: true },
  }
  if (iron !== undefined) {
    caps[`iron-plate>${cell2}`] = 1
    feeds[`iron-plate>${cell2}`] = { [`${cell2}.${iron.toPort}`]: true }
  }
  const d = design({ ...blue, providerShort: { [engine.role]: true }, providerCaps: caps, providerFeeds: feeds }, target)
  const cells = d.nodes.filter((n) => n.item === "engine-unit").map((n) => n.role)
  ok(cells.indexOf(cell2) >= 0, `the built idle cell ~2 is used: ${cells.join(", ")}`)
  ok(cells.indexOf(`${engine.role}~3`) < 0 || d.nodes.find((n) => n.role === cell2) !== undefined, `no new cell skips past it: ${cells.join(", ")}`)
  ok(d.edges.some((e) => e.from === cell2 && e.item === "engine-unit"), "cell ~2 feeds the blue row")
})

test("B599, B301: a provider that cannot grow takes new consumers that fit; none when its port is walled in", () => {
  const plastic = { item: "petroleum-gas", rate: 4, to: "stock:plastic-bar", toPort: "in-petroleum-gas" }
  const sulfur = { item: "petroleum-gas", rate: 3, to: "sulfur>battery", toPort: "in-petroleum-gas" }
  const lube = { item: "petroleum-gas", rate: 1, to: "z", toPort: "in-petroleum-gas" }
  const fed = { "stock:plastic-bar.in-petroleum-gas": true }
  const show = (s: ReturnType<typeof shortSplit>): string => (s === undefined ? "all" : [s.keep, s.rest].map((l) => l.map((c) => `${c.to}:${c.rate}`).join(",")).join(" / "))
  eq(show(shortSplit([plastic, sulfur], 100, fed)), "all", "room for both: it feeds both (rand20 seed 7587711 built another smelter instead)")
  // v299 seed 3333: a walled-in oil complex had petroleum to spare, so the battery chain was drawn from its sealed port
  // three more times, and the output-seal remedy relocated the whole complex.
  eq(show(shortSplit([plastic, sulfur], 100, fed, true)), "stock:plastic-bar:4 / sulfur>battery:3", "walled in: only what it feeds")
  eq(show(shortSplit([sulfur, lube, plastic], 5.5, fed)), "stock:plastic-bar:4,z:1 / sulfur>battery:3", "the fed one first, then the new ones that fit whole")
  eq(show(shortSplit([plastic, sulfur], 100, undefined)), "all", "no feeds known: the capacity rule alone (B60)")
  eq(show(shortSplit([plastic, sulfur], 2, fed)), "stock:plastic-bar:2 / stock:plastic-bar:2,sulfur>battery:3", "over capacity: the fed consumer's excess moves too")
  const crew = { item: "plastic-bar", rate: 1, to: "<crew>", toPort: "chest" }
  const row = { item: "plastic-bar", rate: 2, to: "circuits", toPort: "in" }
  const both = { "circuits.in": true, "<crew>.chest": true }
  eq(show(shortSplit([row, crew], 2.5, both)), "circuits:2,<crew>:0.5 / ", "P136: the crew keeps what is left, no second row for the rest")
  const g = newGraph()
  addNode(g, { id: moduleId("s"), role: "steel>labs", kind: "module", item: "steel-plate", lifecycle: "built", crew: 0.1, capacity: { inputs: [], outputs: [] }, planned: { inputs: [], outputs: [] } } as never)
  eq(providerFeeds({ graph: g } as never)["steel>labs"]["<crew>.chest"], true, "P136: the crew is one of its consumers")
})

test("B475: a short provider whose taken port is not tapped again serves no new consumer, also when it feeds only a chest", () => {
  // fa60 seed 11: the plastic row's one belt went to its stock chest (no consumer of this list); the circuit row was
  // given to it again after every "no start".
  const circuits = { item: "plastic-bar", rate: 1, to: "advanced-circuit>blue", toPort: "in-plastic-bar" }
  const chest = { "stock:plastic-bar.in-plastic-bar": true }
  const s1 = shortSplit([circuits], 0.9, chest, true)!
  eq(`${s1.keep.length}/${s1.rest.map((c) => `${c.to}:${c.rate}`).join(",")}`, "0/advanced-circuit>blue:1", "all of it goes to the parallel provider")
  eq(shortSplit([circuits], 5, chest, true)!.keep.length, 0, "capacity to spare does not matter")
  eq(shortSplit([circuits], 5, chest), undefined, "it can still be tapped: the capacity rule (B60)")
  eq(shortSplit([circuits], 5, {}, true), undefined, "nothing on its port: a route can start there (D84)")
  eq(shortSplit([circuits], 5, { "advanced-circuit>blue.in-plastic-bar": true }, true), undefined, "a consumer it feeds stays")
  // The whole design: a second row makes the item.
  const target = { item: "iron-plate", perSecond: 2 }
  const base = ctx({ enabled: ELECTRIC, sharing: { keep: {}, spare: {} } })
  const role = design(base, target).nodes.find((n) => n.item === "iron-plate")!.role
  const marked = { ...base, providerShort: { [role]: true }, providerCaps: { [role]: 2.5 }, providerFeeds: { [role]: { "stock:iron-plate.in-iron-plate": true } } }
  const rows = (c: DesignContext): string => design(c, target).nodes.filter((n) => n.item === "iron-plate").map((n) => n.role).join(",")
  eq(rows(marked), role, "tapped while it can be")
  ok(rows({ ...marked, untappable: { [role]: true } }).split(",").indexOf(role) < 0, "else another row")
})

test("a retained producer books its generator capacity once across walks", () => {
  const role = "iron-plate>old"
  const d = design(ctx({
    cluster1Max: 0.5, enabled: ELECTRIC, providerCaps: { [role]: 7.5 },
    sharing: { keep: {}, spare: {}, fallback: { "iron-plate": [role] } },
  }), { item: RED, perSecond: 5 })
  const plates = d.edges.filter((e) => e.item === "iron-plate")
  const rate = (provider: string): number => plates.filter((e) => e.from === provider).reduce((sum, e) => sum + e.rate, 0)
  near(rate(role), 7.5, 1e-6, "the retained smelter covers one column's capacity")
  near(plates.reduce((sum, e) => sum + e.rate, 0), 10, 1e-6, "the residual still reaches science")
  for (const n of d.nodes) if (n.item === "iron-plate") ok(rate(n.role) <= n.capacity + 1e-6, n.role)
  eq(d.errors.length, 0, d.errors.join(", "))
})

test("P101: each line is raised for its own load only", () => {
  const base = ctx({ researched: { "logistics-2": true } })
  const edge = (role: string, from: string, to: string, rate: number, merge = false): DesignEdge => ({
    role, from, fromPort: "out", to, toPort: "in-ore", item: "iron-ore",
    rate, headroomRate: rate, belt: "transport-belt", decision: { action: "none" }, merge,
  })
  const belts = (lines: DesignContext["lines"], group: DesignEdge[], c = base): string => {
    checkSharedLoads({ ...c, lines }, group, {}, {}, {})
    return group.map((e) => e.belt === "fast-transport-belt" ? "fast" : "yellow").join(",")
  }
  // Two providers of one smelter.
  const joined = (): DesignEdge[] => [edge("main", "m1", "smelter", 14), edge("branch", "m2", "smelter", 2, true)]
  eq(belts(undefined, joined()), "fast,yellow", "still to be laid: the join carries its own")
  eq(belts({ main: { joins: "branch" }, branch: {} }, joined()), "yellow,fast", "built: the line at the port carries both")
  eq(belts({ main: {}, branch: { joins: "main" } }, [edge("main", "m1", "smelter", 7), edge("branch", "m2", "smelter", 7, true)]), "yellow,yellow", "14/s joined by a splitter fits both lanes")
  eq(belts({ main: {}, branch: { joins: "main", side: true } }, [edge("main", "m1", "smelter", 4), edge("branch", "m2", "smelter", 7, true)]), "fast,yellow", "7/s from the side overfill the lane 4/s already use")
  eq(belts({ main: {} }, [edge("main", "m1", "smelter", 10), edge("next", "m2", "smelter", 10)]), "fast,yellow", "a second provider counts, marked as a join or not")
  // One mine, 18/s: a trunk, a tap with a tap of its own, and a small tap (g108: a whole coal network went fast).
  const tree = [edge("trunk", "m", "a", 3), edge("tap", "m", "b", 8), edge("tip", "m", "c", 6), edge("small", "m", "d", 1)]
  eq(belts({ trunk: {}, tap: { tapOf: "trunk" }, tip: { tapOf: "tap" }, small: { tapOf: "trunk" } }, tree), "fast,yellow,yellow,yellow", "only the trunk is over 15/s")
  eq(belts({ trunk: {} }, [edge("trunk", "m", "a", 10), edge("next", "m", "b", 6)]), "fast,yellow", "a line still to be laid is counted at the port")
  ok(checkMergeLoads(base, joined(), {}, {}, {}) === 1, "the fast tier fits")
  ok(checkMergeLoads(ctx(), joined(), {}, {}, {}) > 1, "split without a researched tier")
})

test("B647: a built line the design books nothing on gets the belt the lines over it need", () => {
  // `mine644` seed 1212121: 12.9/s tapped from a line and 9/s that join it, its own customer booked at 0.
  const c = ctx({ researched: { "logistics-2": true } })
  const edge = (role: string, from: string, rate: number): DesignEdge => ({
    role, from, fromPort: "out", to: role, toPort: "in", item: "iron-plate", rate, headroomRate: rate, belt: "transport-belt", decision: { action: "none" },
  })
  const over = [edge("steel", "s", 12.9), edge("mall", "t", 9)]
  const lines = { trunk: {}, steel: { tapOf: "trunk" }, mall: { joins: "trunk" } }
  const belts = trunkBelts({ ...c, lines }, over, {})
  eq(belts.trunk, "fast-transport-belt", "the trunk")
  eq(Object.keys(belts).length, 1, "no other")
  eq(Object.keys(trunkBelts({ ...c, lines }, [edge("steel", "s", 5), edge("mall", "t", 9)], {})).length, 0, "14/s fit")
  const n = (id: string) => ({ id, role: `r-${id}`, kind: "module", capacity: { inputs: [], outputs: [] }, planned: { inputs: [], outputs: [] }, lifecycle: "built" })
  const e = { id: "e:trunk", role: "trunk", kind: "belt", item: "iron-plate", from: "a", fromPort: "out", to: "b", toPort: "in", plannedRate: 0, headroomRate: 0, physical: [], belt: "transport-belt" }
  const graph = { nodes: { a: n("a"), b: n("b") }, nodeOrder: ["a", "b"], edges: { "e:trunk": e }, edgeOrder: ["e:trunk"] }
  const d = { ...design(c, { item: RED, perSecond: 1 }), nodes: [], edges: [], trunks: belts }
  const asked = diffDesign(d, graph as never, () => undefined).missingEdges
  eq(asked.map((x) => `${x.role} ${x.from}>${x.to} ${x.rate} ${x.belt} ${x.upgrade}`).join("; "), "trunk r-a>r-b 0 fast-transport-belt true", "its belt is swapped, its rate stays")
  e.belt = "fast-transport-belt"
  eq(diffDesign(d, graph as never, () => undefined).missingEdges.length, 0, "done once it is fast")
})

test("a larger outpost uses a researched collector tier for its shared output", () => {
  const c = ctx({ enabled: ELECTRIC, researched: { "logistics-2": true }, sharing: { keep: {}, spare: {} } })
  const d = design(c, { item: "iron-plate", perSecond: 16 })
  const mines = d.nodes.filter((n) => n.item === "iron-ore")
  eq(mines.length, 1, "one faster collector covers both smelters")
  eq(mines[0].params.belt, "fast-transport-belt")
  const flows = d.edges.filter((e) => e.from === mines[0].role)
  eq(flows.length, 2, "both smelters tap the collector")
  ok(flows.every((e) => e.belt === "fast-transport-belt"), "both requests keep the shared output at the faster tier")
  eq(d.errors.length, 0, d.errors.join(", "))
})

test("only lab arrays with the required pack ports can take the research load", () => {
  const installed = { labs: [RED], "labs#2": [RED, GREEN] }
  const c = greenCtx({ labCounts: { labs: 18, "labs#2": 2 }, labPacks: installed, sharing: { keep: {}, spare: {} } })
  const d = design(c, STAGE2)
  eq(byRole(d.nodes, "labs"), undefined, "the single-pack layout cannot take green")
  ok(byRole(d.nodes, "labs#2") !== undefined, "grow an array that has both ports")
  const onlyRed = design(greenCtx({ ...c, labPacks: { labs: [RED], "labs#2": [RED] } }), STAGE2)
  const green = onlyRed.edges.filter((e) => e.item === GREEN)
  ok(green.every((e) => e.to === "labs/2"), "a new two-pack array")
  near(green.reduce((sum, e) => sum + e.rate, 0), STAGE2.perSecond, 1e-6, "the new array takes the target")
})

test("a fuelled standby steam block covers load before the pool adds capacity", () => {
  const installedSteam = [
    { role: "power", capacity: 1.8e6, usable: 1.8e6, grows: true },
    { role: "power#4", capacity: 18e6, usable: 18e6, grows: true },
  ]
  const d = design(greenCtx({ installedSteam, sharing: { keep: {}, spare: {} } }), STAGE2)
  const power = d.nodes.filter((n) => n.kind === "power")
  ok(power.some((n) => n.role === "power#4"), "use standby generation")
  ok(power.every((n) => installedSteam.some((s) => s.role === n.role && n.capacity === s.capacity)), "no new steam block")
  ok(power.reduce((sum, n) => sum + n.capacity, 0) >= d.electricW, "cover the final electric load")
})

test("short capacity charges a planned draw once and reserves draws outside the design", () => {
  const key = `iron-plate@${RED}>labs@in-iron-plate`
  const role = SMELT_FE
  const c = ctx({
    providerShort: { [role]: true }, providerCaps: { [role]: 2.75 },
    sharing: { keep: { [key]: role }, spare: {} },
    providerOverdraw: { [role]: { [key]: 0.5 } },
  })
  const target = { item: RED, perSecond: 1 }
  const booked = design(c, target).edges.filter((e) => e.from === role)
  near(booked.reduce((sum, e) => sum + e.rate, 0), 2, 1e-6, "represented draw is charged once")
  c.providerOverdraw![role]["iron-plate@another-consumer@in-iron-plate"] = 1
  const reserved = design(c, target)
  near(reserved.edges.filter((e) => e.from === role).reduce((sum, e) => sum + e.rate, 0), 1.75, 1e-6, "reserve for the consumer outside this design")
  near(reserved.edges.filter((e) => e.item === "iron-plate" && e.to === `${RED}>labs`).reduce((sum, e) => sum + e.rate, 0), 2, 1e-6, "another provider supplies the residual")
})

test("round 3: cross-walk mine flows fit their common trunk", () => {
  const role = "iron-ore>old"
  const d = design(ctx({
    cluster1Max: 0.5, enabled: ELECTRIC, researched: { "logistics-2": true },
    providerCaps: { [role]: 16 },
    sharing: { keep: {}, spare: {}, fallback: { "iron-ore": [role] } },
  }), { item: "iron-plate", perSecond: 16 })
  const flows = d.edges.filter((e) => e.from === role)
  eq(flows.length, 2)
  near(flows.reduce((sum, e) => sum + e.rate, 0), d.nodes.filter((n) => n.item === "iron-plate").reduce((sum, n) => sum + n.capacity, 0), 1e-6, "ore for every furnace (B552)")
  ok(flows.every((e) => e.belt === "fast-transport-belt"), "both walks share a fast trunk")
  eq(d.errors.length, 0, d.errors.join(", "))
})

// B393 (fx8 seed 222, 2171 s): D68's fallback put the mall's whole 12.5/s of ore on a 3.5/s mine with ~1.3/s spare
// (planned draw 14.66/s); it starved and iron collapsed. The fallback producer takes only what fits its room.
test("B393: a D68 fallback producer takes only the demand its capacity holds; the rest gets a new producer", () => {
  const role = "iron-ore>old"
  // 8 plates/s take 28 furnaces, planned for all their 8.75 ore/s (B552).
  const base = { enabled: ELECTRIC, researched: { "logistics-2": true } }
  const all = design(ctx({ ...base, sharing: { keep: {}, spare: {}, fallback: { "iron-ore": [role] } } }), { item: "iron-plate", perSecond: 8 })
  near(all.edges.filter((e) => e.from === role).reduce((sum, e) => sum + e.rate, 0), 8.75, 1e-6, "no room given: it takes every new consumer (as before)")
  const d = design(ctx({ ...base, sharing: { keep: {}, spare: {}, fallback: { "iron-ore": [role] }, fallbackRoom: { [role]: 1.3 } } }), { item: "iron-plate", perSecond: 8 })
  eq(d.errors.length, 0, d.errors.join(", "))
  const tapped = d.edges.filter((e) => e.from === role).reduce((sum, e) => sum + e.rate, 0)
  ok(tapped <= 1.3 + 1e-6, `the fallback takes at most its room (${tapped})`)
  const fresh = d.edges.filter((e) => e.item === "iron-ore" && e.from !== role).reduce((sum, e) => sum + e.rate, 0)
  near(fresh + tapped, 8.75, 1e-6, `a new iron-ore producer carries the rest (${fresh})`)
  ok(d.nodes.some((n) => n.item === "iron-ore" && n.role !== role && n.kind === "outpost"), "a new iron mine is planned")
  // B601: every feed from it failed: it is not handed the same consumers again.
  const blocked: Record<string, boolean> = {}
  for (const e of all.edges) if (e.from === role) blocked[`${role}=>${e.to}.${e.toPort}`] = true
  const again = design(ctx({ ...base, sharing: { keep: {}, spare: {}, blocked, fallback: { "iron-ore": [role] } } }), { item: "iron-plate", perSecond: 8 })
  eq(again.edges.filter((e) => e.from === role).length, 0, "a failed feed is not planned again")
})

// P77 (b) (user-approved in-session 2026-12-19, "p77 sure"): a demand larger than every fallback's room is split: the
// fallback producers are used to their capacity and the new producer's belt merges into the tap's (B60).
test("P77 (b): a D68 fallback tap takes part of a demand; the rest merges from a new producer", () => {
  const role = "iron-ore>old"
  const other = "iron-ore>far"
  const base = { enabled: ELECTRIC, researched: { "logistics-2": true } }
  const d = design(ctx({ ...base, minTopUp: 0.1, sharing: { keep: {}, spare: {}, fallback: { "iron-ore": [role, other] }, fallbackRoom: { [role]: 1.3, [other]: 0.05 } } }), { item: "iron-plate", perSecond: 8 })
  eq(d.errors.length, 0, d.errors.join(", "))
  const taps = d.edges.filter((e) => e.from === role)
  near(taps.reduce((sum, e) => sum + e.rate, 0), 1.3, 1e-6, "the fallback is used to its room")
  ok(taps.every((e) => e.merge !== true), "the tap is the port's trunk")
  eq(d.edges.filter((e) => e.from === other).length, 0, "a room below factory-min-top-up is not tapped")
  const fresh = d.edges.filter((e) => e.item === "iron-ore" && e.from !== role)
  near(fresh.reduce((sum, e) => sum + e.rate, 0) + 1.3, 8.75, 1e-6, "a new producer carries the rest")
  for (const t of taps) ok(fresh.some((e) => e.to === t.to && e.toPort === t.toPort && e.merge === true), `the rest side-loads into ${t.to}.${t.toPort}`)
  // Review: a later fallback whose room holds the whole rest takes it (rooms 3 and 6 for 8/s: no new producer).
  const two = design(ctx({ ...base, minTopUp: 0.1, sharing: { keep: {}, spare: {}, fallback: { "iron-ore": [role, other] }, fallbackRoom: { [role]: 3, [other]: 6 } } }), { item: "iron-plate", perSecond: 8 })
  const ore = two.edges.filter((e) => e.item === "iron-ore")
  near(ore.filter((e) => e.from === other).reduce((sum, e) => sum + e.rate, 0), 5.75, 1e-6, "the second fallback takes the whole rest")
  eq(ore.filter((e) => e.from !== role && e.from !== other).length, 0, "no new producer")
  ok(ore.filter((e) => e.from === other).every((e) => e.merge === true), "and side-loads into the first tap")
  // A port that takes no merge is never split: the whole demand goes to the new producer.
  const sealed = design(ctx({ ...base, sharing: { keep: {}, spare: {}, fallback: { "iron-ore": [role] }, fallbackRoom: { [role]: 1.3 } } }), { item: "iron-plate", perSecond: 8 })
  const port = sealed.edges.find((e) => e.item === "iron-ore")!
  const noMerge = design(ctx({ ...base, noMerge: { [`${port.to}.${port.toPort}`]: true }, sharing: { keep: {}, spare: {}, fallback: { "iron-ore": [role] }, fallbackRoom: { [role]: 1.3 } } }), { item: "iron-plate", perSecond: 8 })
  eq(noMerge.edges.filter((e) => e.from === role && e.to === port.to && e.toPort === port.toPort).length, 0, "no tap into a sealed port")
})

test("B515 / P124 (user, 2026-12-30): idle producers supply a demand none holds whole, as far as they have room", () => {
  // need9 seed 7718665: mines for 4.2 and 4.8/s stood without a consumer for 11 h; a smelter's 12.5/s got a new mine for all of it.
  const base = { enabled: ELECTRIC, researched: { "logistics-2": true }, minTopUp: 0.1 }
  const plan = (spare: Record<string, number>, idle: Record<string, boolean>, more: Partial<DesignContext> = {}): Design =>
    design(ctx({ ...base, ...more, sharing: { keep: {}, spare: { "iron-ore": spare }, idle } }), { item: "iron-plate", perSecond: 8 })
  const ore = (d: Design): DesignEdge[] => d.edges.filter((e) => e.item === "iron-ore")
  const from = (d: Design, role: string): number => ore(d).filter((e) => e.from === role).reduce((sum, e) => sum + e.rate, 0)
  const all = ore(plan({}, {})).reduce((sum, e) => sum + e.rate, 0)
  const A = "iron-ore>a"
  const B = "iron-ore>b"
  const one = plan({ [A]: 3 }, { [A]: true })
  near(from(one, A), 3, 1e-6, "the idle mine is used to its room")
  near(ore(one).filter((e) => e.from !== A).reduce((sum, e) => sum + e.rate, 0), all - 3, 1e-6, "a new one makes the rest only")
  ok(ore(one).filter((e) => e.from !== A).every((e) => e.merge === true), "and joins the same belt")
  const two = plan({ [A]: 3, [B]: 6 }, { [A]: true, [B]: true })
  near(from(two, A) + from(two, B), all, 1e-6, "two idle mines hold it together: no new one")
  eq(ore(two).filter((e) => e.from !== A && e.from !== B).length, 0)
  eq(from(plan({ [A]: 3 }, {}), A), 0, "one that has consumers is not split up for a part")
  eq(from(plan({ [A]: 0.05 }, { [A]: true }), A), 0, "no belt for less than factory-min-top-up")
  const port = ore(one)[0]
  eq(from(plan({ [A]: 3 }, { [A]: true }, { noMerge: { [`${port.to}.${port.toPort}`]: true } }), A), 0, "a port for one belt gets one producer")
})

test("B515: a port two producers of different families feed keeps both on the next pass", () => {
  const base = { enabled: ELECTRIC, researched: { "logistics-2": true }, minTopUp: 0.1 }
  const A = "iron-ore>gone"
  const first = design(ctx({ ...base, sharing: { keep: {}, spare: {} } }), { item: "iron-plate", perSecond: 8 }).edges.find((e) => e.item === "iron-ore")!
  const N = first.from
  const P = `${first.to}.${first.toPort}`
  const again = (rate: number, changes: Partial<DesignContext> = {}): string => design(ctx({
    ...base, providerCaps: { [A]: 3, [N]: 6 }, providerShort: { [N]: true }, providerFeeds: { [A]: { [P]: true }, [N]: { [P]: true } },
    sharing: { keep: { [`iron-ore@${first.to}@${first.toPort}`]: N }, spare: {}, feeders: { [P]: [{ role: A, rate: 3 }, { role: N, rate: 5.75 }] } }, ...changes,
  }), { item: "iron-plate", perSecond: rate }).edges.filter((e) => e.item === "iron-ore").map((e) => `${e.from}=${string.format("%.4g", e.rate)}`).sort().join(" ")
  eq(again(8), `${A}=3 ${N}=5.75`, "each its planned rate, no parallel mine")
  eq(again(4), `${A}=1.714 ${N}=3.286`, "less asked (5/s): each gives less")
  const other = again(8, { retiring: { [A]: true } })
  eq(other, `${N}=6 ${N}~2=2.75`, "the other one goes: the first is asked for no more than it makes, a new one for the rest")
  const gone = again(8, { retiring: { [N]: true } })
  ok(string.find(gone, `${A}=3`, 1, true)[0] !== undefined && string.find(gone, "=5.75", 1, true)[0] !== undefined, `one goes: only its share is planned anew (${gone})`)
})

test("round 3: a sealed fuel feed limits installed steam assignment", () => {
  const fuel = "coal>power"
  const d = design(ctx({
    enabled: ELECTRIC, researched: { splitter: true, logistics: true },
    sharing: { keep: { "coal@power": fuel }, spare: {} },
    installedSteam: [{ role: "power", capacity: 18e6, usable: 0.5e6, grows: true }],
    providerCaps: { [fuel]: 0.125 }, providerShort: { [fuel]: true },
    providerFeeds: { [fuel]: { "power.in-fuel": true } }, noMerge: { "power.in-fuel": true },
  }), { item: RED, perSecond: 1 })
  const steam = byRole(d.nodes, "power")!
  near(steam.need, 0.5e6, 1e-6)
  ok(d.nodes.some((n) => n.kind === "power" && n.role !== "power"), "book independently fuelled power for the residual")
  eq(d.errors.length, 0, d.errors.join(", "))
})

test("round 3: reservation includes the planned portion of a retained feed", () => {
  const g = newGraph()
  const from = moduleId("old")
  const to = moduleId("offline")
  const rates = { inputs: [{ item: "iron-plate", perSecond: 3 }], outputs: [] }
  addNode(g, { id: from, role: "old", kind: "module", module: "old", item: "iron-plate", capacity: rates, planned: rates, lifecycle: "built", powerW: 0, status: "unknown", createdTick: 0 })
  addNode(g, { id: to, role: "offline", kind: "module", module: "offline", capacity: rates, planned: rates, lifecycle: "built", powerW: 0, status: "unknown", createdTick: 0 })
  addEdge(g, { id: "feed", role: "feed", kind: "belt", item: "iron-plate", from, to, toPort: "in", plannedRate: 1, measuredRate: 2, physical: ["route:feed"] })
  const state = { graph: g, constraints: {} } as FactoryState
  markConstraint(state.constraints!, "providerShort", "old")
  near(providerOverdraw(state).old["iron-plate@offline@in"], 2, 1e-6)
})

test("B604: a boiler row built as an assembler row keeps its inputs; a new one makes one of its parts itself", () => {
  const c = ctx({ buffer: "iron-chest", enabled: { ...ELECTRIC, boiler: true, pipe: true, "stone-furnace": true }, resources: ["iron-ore", "copper-ore", "coal", "stone"], assemblers: ["assembling-machine-1"] })
  const goal = { item: RED, perSecond: 0.5, stock: [{ item: "boiler", perSecond: 0.01 }] }
  const row = (builtGenerators?: Record<string, string>): string => {
    const d = design({ ...c, builtGenerators }, goal)
    eq(d.errors.join("; "), "", "no design error")
    const n = byRole(d.nodes, "stock:boiler")!
    return `${n.generator}: ${n.inputs.map((p) => p.item).sort().join(", ")}`
  }
  eq(row(), "red-line: pipe, stone", "new")
  eq(row({ "stock:boiler": "assembler-row" }), "assembler-row: pipe, stone-furnace", "from an older save")
  eq(row({ "stock:boiler": "red-line" }), "red-line: pipe, stone", "built as a red line")
})

test("P136: the crew's stock is a demand on a producer with a chest, and its row feeds whoever comes later", () => {
  const blue = ctx({
    buffer: "iron-chest",
    enabled: { ...ELECTRIC, "steel-plate": true, "engine-unit": true, "advanced-circuit": true, "plastic-bar": true, sulfur: true, "chemical-science-pack": true, "basic-oil-processing": true, lab: true, "electronic-circuit": true, "copper-cable": true, "iron-gear-wheel": true, "transport-belt": true },
    resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"],
    assemblers: ["assembling-machine-1", "assembling-machine-2"],
    rowInputs: 3,
    packs: [RED, "logistic-science-pack", "chemical-science-pack"],
    sharing: { keep: {}, spare: {} },
  })
  const items = ["steel-plate", "engine-unit"]
  const stock: StockItem[] = [...items.map((item) => ({ item, perSecond: 0.01 })), { item: "lab", perSecond: 0.001, generated: true }]
  const early = { item: RED, perSecond: 0.5, stock }
  const makers = (d: Design, item: string): string => d.nodes.filter((n) => n.item === item && n.generator !== "buffer-sink").map((n) => n.role).join(" + ")
  // Alone, each gets a row under its old name: an ordinary producer with a chest.
  const now = design(blue, early)
  eq(now.errors.join("; "), "", "no design error")
  for (const item of [...items, "lab"]) {
    eq(makers(now, item), `stock:${item}`, `${item}: one row`)
    const n = byRole(now.nodes, `stock:${item}`)!
    eq(`${n.kind} ${n.params.buffer}`, "module iron-chest", `${item}: a producer with a chest`)
    ok((n.crew ?? 0) > 0 && n.crew! <= n.capacity + 1e-9, `${item}: ${n.crew} of ${n.capacity}/s is the crew's`)
    ok(now.edges.some((e) => e.to === n.role), `${item}: it is fed`)
  }
  eq(byRole(now.nodes, "stock:engine-unit")!.generator, "engine-cell", "made the way science's engines are")
  ok(now.edges.some((e) => e.item === "steel-plate" && e.from === "stock:steel-plate" && e.to === "stock:engine-unit"), "the steel row feeds the engines")
  ok(now.edges.every((e) => e.to !== "<crew>"), "no belt to the crew")
  eq(byRole(now.nodes, "stock:lab")!.generatedStock, true, "a generated row stays one")
  // User, in-session 2026-12-28 ("Make sure the chests are capped on capacity"): the slot limit goes by this mark.
  let chestsSeen = 0
  for (const n of now.nodes) for (const e of n.def.entities) if (string.find(e.name, "chest", 1, true)[0] !== undefined) {
    chestsSeen++
    eq(e.buffer, true, `${n.role} (${n.generator}): its chest is limited`)
  }
  ok(chestsSeen >= 5, `${chestsSeen} chests seen`)
  // Then blue science: with room to grow, the rows that stand take its demand too.
  const keep: Record<string, string> = {}
  for (const e of now.edges) keep[`${e.item}@${e.to}@${e.toPort}`] = e.from
  for (const n of now.nodes) if (n.crew !== undefined) keep[`${n.item}@<crew>@chest`] = n.role
  const generators: Record<string, string> = {}
  const chests: Record<string, boolean> = {}
  for (const n of now.nodes) generators[n.role] = n.generator
  for (const item of items) chests[`stock:${item}`] = true
  const both = { ...early, also: [{ item: "chemical-science-pack", perSecond: 0.5 }] }
  const later = design({ ...blue, builtGenerators: generators, chests, sharing: { keep, spare: { "steel-plate": { "stock:steel-plate": 5 }, "engine-unit": { "stock:engine-unit": 5 } } } }, both)
  eq(later.errors.join("; "), "", "no design error with blue")
  for (const item of items) {
    eq(makers(later, item), `stock:${item}`, `${item}: still one producer`)
    ok(byRole(later.nodes, `stock:${item}`)!.capacity > byRole(now.nodes, `stock:${item}`)!.capacity, `${item}: planned larger`)
  }
  // The other way round: science's producer stands, with a chest and room: the crew takes from it, no row is built.
  const theirs = (chest: boolean): string => makers(design({
    ...blue, builtGenerators: { "steel-plate>x": "smelter-column" }, chests: chest ? { "steel-plate>x": true } : {}, providerCaps: { "steel-plate>x": 0.5 },
    sharing: { keep: {}, spare: { "steel-plate": { "steel-plate>x": 0.5 } } },
  }, { item: RED, perSecond: 0.5, stock: [{ item: "steel-plate", perSecond: 0.01 }] }), "steel-plate")
  eq(theirs(true), "steel-plate>x", "the crew's steel comes from the chest that is there")
  eq(theirs(false), "stock:steel-plate", "a producer without a chest cannot serve it")
})

test("P110: a new producer's feeds are planned for the final total, so a later demand finds room in it", () => {
  const blue = ctx({
    enabled: { ...ELECTRIC, "steel-plate": true, "engine-unit": true, "advanced-circuit": true, "plastic-bar": true, sulfur: true, "chemical-science-pack": true, "basic-oil-processing": true },
    resources: ["iron-ore", "copper-ore", "coal", "stone", "crude-oil"],
    assemblers: ["assembling-machine-1", "assembling-machine-2"],
    rowInputs: 3,
    packs: [RED, "logistic-science-pack", "chemical-science-pack"],
    sharing: { keep: {}, spare: {} },
  })
  const first = { item: RED, perSecond: 0.2, also: [{ item: "chemical-science-pack", perSecond: 0.17 }] }
  const last = { item: RED, perSecond: 0.6, also: [{ item: "chemical-science-pack", perSecond: 0.6 }], stock: [{ item: "plastic-bar", perSecond: 0.13 }] }
  // The totals come from a design of the last stage on an empty map, whatever stands and whatever is researched now.
  const everything = blue.enabled
  const rates = finalTotals(blue, last, everything)!
  const early = { ...blue, enabled: { ...ELECTRIC }, builtGenerators: { "iron-plate*>labs": "smelter-column" }, providerShort: { "steel-plate>x": true }, solarPower: true, noFeed: { "a.b": true } }
  const same = finalTotals(early, last, everything)!
  for (const [item, r] of pairs(rates)) ok(math.abs((same[item as string] ?? 0) - r) < 1e-9, `${item}: the same total from the early factory`)
  ok(rates["plastic-bar"] > 0.13 && rates["iron-plate"] > 1, `plastic ${rates["plastic-bar"]}/s, iron ${rates["iron-plate"]}/s`)
  eq(finalTotals({ ...early, resources: ["iron-ore", "copper-ore", "coal", "stone"] }, last, { "iron-plate": true }) === undefined, true, "no totals when the last stage cannot be designed")
  const today = design(blue, first)
  const now = design({ ...blue, horizon: { rates, need: {}, have: {} } }, first)
  eq(now.errors.join("; "), "", "no design error")
  const plastic = (d: typeof now) => d.nodes.find((n) => n.item === "plastic-bar" && isMaker(n.generator))!
  const drawn = (d: typeof now): number => d.edges.filter((e) => e.item === "plastic-bar").reduce((sum, e) => sum + e.rate, 0)
  const packs = (d: typeof now): number => d.nodes.find((n) => n.item === "chemical-science-pack")!.capacity
  eq(packs(now), packs(today), "the pack row is no larger; what feeds it may be, for the row's full rate")
  ok(math.abs(plastic(today).need - drawn(today)) < 1e-9, "today it is planned for its consumers alone")
  ok(math.abs(plastic(now).need - math.min(plastic(now).capacity, rates["plastic-bar"])) < 1e-9, `now for its machines: ${plastic(now).need} of ${plastic(now).capacity}/s`)
  const crude = (d: typeof now): number => d.edges.filter((e) => e.item === "crude-oil" && e.to === plastic(d).role).reduce((sum, e) => sum + e.rate, 0)
  ok(crude(now) > crude(today) * 1.2, `and its crude with it: ${crude(today)} -> ${crude(now)}/s`)
  for (const n of now.nodes) if (n.kind !== "labs" && n.kind !== "power") ok(n.need <= n.capacity + 1e-6, `${n.role}: ${n.need} within ${n.capacity}/s`)
  // It stands; the crew's stock chest comes.
  const keep: Record<string, string> = {}
  for (const e of now.edges) keep[`${e.item}@${e.to}@${e.toPort}`] = e.from
  const generators: Record<string, string> = {}
  const need: Record<string, number> = {}
  const have: Record<string, number> = {}
  const spare: Record<string, Record<string, number>> = {}
  for (const n of now.nodes) {
    generators[n.role] = n.generator
    if (n.item === undefined || !isMaker(n.generator)) continue
    need[n.role] = n.need
    have[n.item] = (have[n.item] ?? 0) + n.need
    const used = now.edges.filter((e) => e.from === n.role).reduce((sum, e) => sum + e.rate, 0)
    if (n.need > used + 1e-9) (spare[n.item] ??= {})[n.role] = n.need - used
  }
  const later = design({ ...blue, builtGenerators: generators, sharing: { keep, spare }, horizon: { rates, need, have } }, { ...first, stock: [{ item: "plastic-bar", perSecond: 0.13 }] })
  eq(later.errors.join("; "), "", "no design error with the chest")
  eq(later.nodes.filter((n) => n.item === "plastic-bar" && isMaker(n.generator)).length, 1, "one plastic plant serves both")
  ok(math.abs(plastic(later).need - plastic(now).need) < 1e-9, `planned as before: ${plastic(now).need} -> ${plastic(later).need}`)
})

test("P110: the look ahead counts what the makers in the graph are planned for, and computes the totals once", () => {
  const node = (id: string, role: string, item: string, generator: string, rate: number) => ({ id, role, item, generator, planned: { inputs: [], outputs: [{ item, perSecond: rate }] } })
  const nodes = [node("n1", "iron-plate>a", "iron-plate", "smelter-column", 2), node("n2", "iron-plate>b", "iron-plate", "smelter-column", 3), node("n3", "iron-plate>old", "iron-plate", "smelter-column", 5), node("n4", "iron-ore>a", "iron-ore", "mining-outpost", 9), node("n5", "stock:pipe", "pipe", "assembler-row", 1)]
  const graph = { nodeOrder: nodes.map((n) => n.id), nodes: Object.fromEntries(nodes.map((n) => [n.id, n])) }
  const f = { graph, retiring: { "iron-plate>old": true } } as never
  let runs = 0
  const totals = (): Record<string, number> => {
    runs++
    return { "iron-plate": 20 }
  }
  eq(horizon(f, 0, "k", isMaker, totals) === undefined, true, "not in the first stage")
  eq(runs, 0, "and nothing computed")
  const h = horizon(f, 1, "k", isMaker, totals)!
  eq(h.have["iron-plate"], 5, "the retiring smelter is left out")
  eq(Object.keys(h.need).sort().join(","), "iron-plate>a,iron-plate>b,stock:pipe", "makers only; a row built for the crew is one (P136)")
  horizon(f, 2, "k", isMaker, totals)
  eq(runs, 1, "kept while the key is the same")
  horizon(f, 2, "k2", isMaker, totals)
  eq(runs, 2, "computed again for another target")
  eq(horizon(f, 2, "k3", isMaker, () => undefined) === undefined, true, "no totals: no look ahead")
})

test("B612: the goal passes at the passing rate, not at what the last stage is built for (P82)", () => {
  eq(passRate(33, 30), 30, "built for 33, passes at 30")
  eq(passRate(30, 30), 30, "built for the passing rate")
  eq(passRate(10, 30), 10, "a smaller last stage passes at its own target")
})

run("design")
