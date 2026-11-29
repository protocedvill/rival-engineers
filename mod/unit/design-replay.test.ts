import { generate, GeneratorName } from "../src/modules/generators"
import { ModuleDef } from "../src/modules/types"
import { design, DesignContext, DesignTarget, MakeModule } from "../src/strategy/design"
import { eq, ok, run, test } from "./harness"
import { vanillaFacts as F } from "./vanilla-facts"

// T1: B198. A design context captured in a soak (`design_debug(name, "dump:<file>")`, factory.ts) replays here with
// the vanilla facts and generators; its curated modules come with the capture. Copy a capture into mod/unit/fixtures/
// and list it below. DESIGN_REPLAY=<absolute path> replays any capture and prints its nodes and edges
// (DESIGN_FILTER=<text> keeps the roles containing it).

declare const os: { getenv(this: void, name: string): string | undefined }
declare function loadfile(this: void, path: string): ((this: void) => unknown) | undefined

interface Capture {
  ctx: Partial<DesignContext>
  target: DesignTarget
  curated: Record<string, ModuleDef>
}

function load(path: string): Capture {
  const full = string.sub(path, 1, 1) === "/" ? path : `${os.getenv("UNIT_SRC") ?? "../unit"}/fixtures/${path}.lua`
  const chunk = loadfile(full)
  if (chunk === undefined) error(`design capture ${full} not found`)
  return chunk() as Capture
}

function contextOf(c: Capture): DesignContext {
  // Captures from before the mall was exported: replay without the mall.
  if (c.target.mall !== undefined && c.curated[c.target.mall.id] === undefined) {
    print(`(capture has no ${c.target.mall.id}: replayed without the mall)`)
    c.target.mall = undefined
  }
  const make: MakeModule = (gen, params) => (gen === "curated" ? c.curated[params.id as string] : (generate(F, gen as GeneratorName, params) as ModuleDef))
  return { ...(c.ctx as DesignContext), facts: F, make }
}

/** Replays a capture's design. */
export function replayDesign(path: string): ReturnType<typeof design> {
  const c = load(path)
  return design(contextOf(c), c.target)
}

test("B199: cluster walks share a short built provider's capacity (seed 11, min 222)", () => {
  // Two clusters each walked half the target and both gave their consumers the built engine providers' full capacity:
  // the merged design asked them for twice what they make and planned no third provider. The factory idled.
  const c = load("m7-seed11-design-clusters")
  const d = design(contextOf(c), c.target)
  ok(d.clusters > 1, "the design has several clusters")
  const over: string[] = []
  for (const n of d.nodes) {
    const cap = c.ctx.providerCaps?.[n.role]
    // Labs and steam blocks are sized by their own rules (one power pool, M7d.5).
    if (n.kind === "labs" || n.kind === "power") continue
    if (cap !== undefined && c.ctx.providerShort?.[n.role] === true && n.need > cap + 1e-6) over.push(`${n.role} ${n.need}>${cap}`)
  }
  eq(over.join("; "), "", "no short built provider is asked for more than it makes")
  const engines = d.nodes.filter((n) => n.item === "engine-unit")
  ok(engines.some((n) => c.ctx.providerCaps?.[n.role] === undefined), "a new parallel engine provider")
  let made = 0
  let asked = 0
  for (const n of engines) made += math.max(n.need, 0)
  for (const e of d.edges) if (e.item === "engine-unit") asked += e.rate
  ok(made + 1e-6 >= asked, `the engine providers carry their edges: ${made} for ${asked}`)
})

test("B235: a member whose feed from the fresh group's built namesake was blocked gets its own provider (seed 222, min 78)", () => {
  // The mall's iron smelter (built before the mall, B233) named the fresh group {mall, labs~2} again after labs~2's
  // feed from it had no path, and every replan repeated that route until fail fast.
  const c = load("m7-b235-seed222-design")
  ok(c.ctx.sharing?.blocked?.["iron-plate*>mall=>logistic-science-pack>labs~2.in-iron-plate"] === true, "the capture has the blocked feed")
  const d = design(contextOf(c), c.target)
  const into = (to: string): string[] => d.edges.filter((e) => e.to === to && e.toPort === "in-iron-plate").map((e) => e.from)
  eq(into("logistic-science-pack>labs~2").join(","), "iron-plate>logistic-science-pack>labs~2", "labs~2 gets a provider of its own")
  eq(into("mall").join(","), "iron-plate*>mall", "the mall keeps the smelter built for it")
})

test("B259: a sealed port fed by a retiring provider gets no new feed while it lives (seed 44444, min 306)", () => {
  // The premise of B259: the copper smelter's in-ore port takes no merge and its mine is retiring, so the design plans
  // no copper-ore for it at all. The fix retires such a provider at once instead of waiting for a replacement.
  const c = load("m7-seed44444-retire-copper")
  const d = design(contextOf(c), c.target)
  const smelter = "copper-plate*>logistic-science-pack>labs#2"
  ok(d.nodes.some((n) => n.role === smelter), "the smelter is in the design")
  eq(d.edges.filter((e) => e.to === smelter && e.item === "copper-ore").length, 0, "no copper-ore feeds it")
  c.ctx.noMerge = { ...(c.ctx.noMerge ?? {}) }
  c.ctx.noMerge[`${smelter}.in-ore`] = undefined as unknown as boolean
  const open = design(contextOf(c), c.target)
  ok(open.edges.some((e) => e.to === smelter && e.item === "copper-ore"), "without the seal a replacement feeds it")
})

test("B260: a sealed port of a retiring provider is not handed to another provider's spare (seed 3333, min 489)", () => {
  // The engine smelter's in-ore port takes no merge and its mine is retiring. The port's demand went to a built mine's
  // spare before the sealed-port check, that mine was split, and two parallel mines were routed into the sealed port:
  // eight plans failed "no path" in a row.
  const c = load("m7-seed3333-sealed-iron")
  const d = design(contextOf(c), c.target)
  const port = "iron-plate*>engine-unit>chemical-science-pack>labs/2~2"
  eq(d.edges.filter((e) => e.to === port && e.toPort === "in-ore").map((e) => e.from).join(", "), "", "no new feed into the sealed port")
  ok(d.nodes.some((n) => n.role === port), "the smelter stays in the design")
})

test("B264: a coal mine of the power group that feeds no power node is no power supply (seed 3333, min 323)", () => {
  // bench22 seed 3333: per-consumer coal mines for stock rows and smelters, named `coal>power~N` after the shared group,
  // went into power goals before their consumers and were built with no connections; 25 such mines in a loop.
  const c = load("m7-seed3333-power-loop")
  const d = design(contextOf(c), c.target)
  const power: Record<string, boolean> = {}
  for (const n of d.nodes) if (n.kind === "power") power[n.role] = true
  const wrong: string[] = []
  let parallel = 0
  for (const n of d.nodes) {
    if (n.kind === "power" || n.serves !== "power") {
      if (string.find(n.role, "coal>power~", 1, true)[0] !== undefined) parallel++
      continue
    }
    if (!d.edges.some((e) => e.from === n.role && power[e.to] === true)) wrong.push(n.role)
  }
  eq(wrong.join(", "), "", "every power supply feeds a power node")
  ok(parallel > 0, "the fixture has power-group mines that feed other consumers")
})

const adhoc = os.getenv("DESIGN_REPLAY")
if (adhoc !== undefined) {
  test(`design replay ${adhoc}`, () => {
    const d = replayDesign(adhoc)
    const filter = os.getenv("DESIGN_FILTER") ?? ""
    const has = (r: string): boolean => filter === "" || string.find(r, filter, 1, true)[0] !== undefined
    for (const n of d.nodes) if (has(n.role)) print(string.format("node %s %s need=%.4g cap=%.4g", n.role, n.generator, n.need, n.capacity))
    for (const e of d.edges) if (has(e.role)) print(string.format("edge %s %s -> %s.%s %.4g", e.role, e.from, e.to, e.toPort, e.rate))
    print(`errors: ${d.errors.join("; ")}`)
    ok(d.nodes.length > 0, "a design")
  })
}

run("design-replay")
