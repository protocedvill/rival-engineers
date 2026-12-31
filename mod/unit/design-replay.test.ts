import { design } from "../src/strategy/design"
import { captureContext as contextOf, loadCapture as load } from "./design-capture"
import { eq, ok, run, test } from "./harness"

// T1: B198. A design context captured in a soak (`design_debug(name, "dump:<file>")`, factory-debug.ts) replays here with
// the vanilla facts and generators; its curated modules come with the capture. Copy a capture into mod/unit/fixtures/
// and list it below. DESIGN_REPLAY=<absolute path> replays any capture and prints its nodes and edges
// (DESIGN_FILTER=<text> keeps the roles containing it). Loading lives in design-capture.ts (shared with arena.test.ts).

declare const os: { getenv(this: void, name: string): string | undefined }

/** Replays a capture's design. */
export function replayDesign(path: string): ReturnType<typeof design> {
  const c = load(path)
  return design(contextOf(c), c.target)
}

test("B199: cluster walks share a short built provider's capacity (seed 11, min 222)", () => {
  // Two clusters each walked half the target and both gave their consumers the built engine providers' full capacity:
  // the merged design asked them for twice what they make and planned no third provider. The factory idled.
  const c = load("m7-seed11-design-clusters")
  // Keep exercising two walks even when local producer and power capacity make one cluster sufficient.
  const d = design({ ...contextOf(c), cluster1Max: 0.5 }, c.target)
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

test("B531: the labs get a second red science row once their port may merge again (seed 8080808, 10 h)", () => {
  // One failed route at 0.8 h marked the port; the design then dropped what the only red row (0.3/s) could not make.
  const c = load("b531-seed8080808-sealed-labs")
  const port = "labs/2.in-automation-science-pack"
  ok(c.ctx.noMerge?.[port] === true, "the capture has the mark")
  const red = (marks: Record<string, boolean> | undefined): number => {
    let sum = 0
    for (const n of design({ ...contextOf(c), noMerge: marks ?? {} }, c.target).nodes) if (n.item === "automation-science-pack") sum += n.need
    return sum
  }
  ok(red(c.ctx.noMerge) < 0.3, "marked: the rest of the need is dropped")
  ok(red(undefined) > 0.6, "forgotten: the whole need is planned")
})

test("B609: the belts into a row are planned for what the row is planned to use", () => {
  // Before, a row raised for the crew's draw kept the belts of its first size (steel at 1.25 iron/s on a belt planned for
  // 0.017), and one with ore booked for the whole smelter lost that booking.
  for (const name of ["b450-seed3333-solar", "arena/b376-s11-min480", "arena/b376-s3333-min720"]) {
    const c = load(name)
    const d = design(contextOf(c), c.target)
    const bad: string[] = []
    let checked = 0
    for (const n of d.nodes) {
      const need: Record<string, number> = {}
      for (const p of n.inputs) need[p.item] = (need[p.item] ?? 0) + p.rate
      for (const item of Object.keys(need).sort()) {
        const feeds = d.edges.filter((e) => e.to === n.role && e.item === item)
        // No belt: the crew brings it. A supplier that cannot grow gives what it makes.
        if (feeds.length === 0 || feeds.some((e) => c.ctx.providerShort?.[e.from] === true)) continue
        checked++
        const planned = feeds.reduce((sum, e) => sum + e.rate, 0)
        if (math.abs(planned - need[item]) > (c.ctx.minTopUp ?? 0) + 1e-4) bad.push(`${n.role} ${item}: ${need[item]} on ${planned}`)
      }
    }
    ok(checked > 50, `${name}: ${checked} inputs checked`)
    eq(bad.join("; "), "", name)
  }
})

test("B450: a solar field brings the rows its buildings come from, whichever pass plans it (uf27 seed 3333, 5.25 h)", () => {
  // The steam design's extra stock rows raised its power need, and only then was solar the faster choice: the field came
  // without an accumulator row and its goal stood for 10 game-hours.
  const c = load("b450-seed3333-solar")
  const at = (coalDistance: number): string => {
    const d = design({ ...contextOf(c), coalDistance }, c.target)
    const has = (role: string): boolean => d.nodes.some((n) => n.role === role)
    return `${d.nodes.some((n) => n.generator === "solar-field")},${has("stock:accumulator")},${has("stock:solar-panel")}`
  }
  const same = contextOf(c)
  eq(at(same.coalDistance ?? 0), "false,false,false", "with the rows' power steam is faster: no field, no rows")
  eq(at(math.huge), "true,true,true", "no coal known: the field with its rows")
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

/** A capture whose mine `old` runs out while `smelter`'s one-belt port still hangs on it, with `room` free elsewhere. */
function runningOut(file: string, smelter: string, ore: string) {
  const c = load(file)
  const base = contextOf(c)
  const old = base.sharing!.keep[`${ore}@${smelter}@in-ore`]
  ok(base.retiring?.[old] === true, `${file}: the capture's mine is retiring`)
  return (o: { flagged?: boolean; open?: boolean; room?: Record<string, number>; next?: { role: string; rate: number; built: boolean }; cap?: number; gone?: boolean }) => {
    const keep = { ...base.sharing!.keep }
    const ctx = { ...base, retiring: { ...base.retiring }, runningOut: {} as Record<string, boolean>, providerCaps: { ...base.providerCaps }, providerFeeds: { ...base.providerFeeds } }
    if (o.flagged !== false && o.gone !== true) ctx.runningOut[old] = true
    if (o.gone === true) {
      for (const [k, v] of pairs(base.sharing!.keep)) if (v === old) delete keep[k]
      delete ctx.retiring[old]
      delete ctx.providerCaps[old]
      delete ctx.providerFeeds[old]
    }
    if (o.open === true) ctx.noMerge = {}
    if (o.next?.built === true) ctx.providerCaps[o.next.role] = o.cap!
    ctx.sharing = { ...base.sharing!, keep, spare: { ...base.sharing!.spare, [ore]: o.room ?? {} }, next: o.next !== undefined ? { [`${smelter}.in-ore`]: o.next } : {} }
    const d = design(ctx, c.target)
    return {
      ahead: d.nodes.filter((n) => (n.feedsNext ?? []).some((x) => x.to === smelter)),
      feeds: d.edges.filter((e) => e.to === smelter && e.toPort === "in-ore").map((e) => e.from).join(", "),
      from: (role: string): number => d.edges.filter((e) => e.from === role).length,
      old,
    }
  }
}

const RUNNING_OUT: [string, string, string][] = [
  ["m7-seed44444-retire-copper", "copper-plate*>logistic-science-pack>labs#2", "copper-ore"],
  ["m7-seed3333-sealed-iron", "iron-plate*>engine-unit>chemical-science-pack>labs/2~2", "iron-ore"],
]

test("B575: the mine that takes over a one-belt port is built before the old one goes (seeds 44444 and 3333)", () => {
  for (const [file, smelter, ore] of RUNNING_OUT) {
    const at = runningOut(file, smelter, ore)
    eq(at({ flagged: false }).ahead.length, 0, `${file}: not while the old mine has ore`)
    const d = at({})
    eq(d.ahead.length, 1, `${file}: one mine is ordered`)
    const n = d.ahead[0]
    eq(n.item, ore, "of its ore")
    ok(n.role !== d.old && n.newSite === true, "on a site of its own")
    eq(d.feeds, "", "no belt into the port yet")
    const next = { role: n.role, rate: n.feedsNext![0].rate, built: false }
    eq(at({ next }).ahead.map((x) => x.role).join(), n.role, `${file}: under way it keeps its name`)
    eq(at({ next, gone: true }).feeds, n.role, `${file}: the old one is gone early: its belt is planned to the one under way`)
  }
})

test("B575: once built it is not ordered again, and feeds the port when the old mine is gone", () => {
  for (const [file, smelter, ore] of RUNNING_OUT) {
    const at = runningOut(file, smelter, ore)
    const n = at({}).ahead[0]
    const next = { role: n.role, rate: n.feedsNext![0].rate, built: true }
    const built = at({ next, cap: n.capacity })
    eq(built.ahead.length, 0, `${file}: not ordered again`)
    eq(built.from(n.role), 0, `${file}: nor given to others`)
    eq(at({ next, cap: n.capacity, gone: true }).feeds, n.role, `${file}: it feeds the port`)
    eq(at({ next, cap: n.capacity, open: true }).feeds, n.role, `${file}: a port that takes a second belt after all gets this mine's, no other`)
    eq(at({ next, cap: next.rate / 2 }).ahead.map((x) => x.role).join(), n.role, `${file}: too small, it is asked to grow`)
  }
})

test("B575: room that stands elsewhere covers the port, several mines together too", () => {
  const at = runningOut(...RUNNING_OUT[0])
  eq(at({ room: { far: 500 } }).ahead.length, 0, "one with room")
  eq(at({ room: { a: 250, b: 250 } }).ahead.length, 0, "two with room")
  eq(at({ room: { a: 0.01 } }).ahead.length, 1, "too little")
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
    for (const e of d.edges) if (has(e.role)) print(string.format("edge %s %s -> %s.%s %.4g %s", e.role, e.from, e.to, e.toPort, e.rate, e.belt))
    print(`errors: ${d.errors.join("; ")}`)
    ok(d.nodes.length > 0, "a design")
  })
}


test("B443: a built smelter the design no longer runs gets the fuel belt it is asked for", () => {
  // mr23 seed 1376111, 9.6 h to the end: the coal mine ran dry, the design ran newer smelters, nothing asked fuel for n16
  // and the circuit row still on its belt starved. This capture has such a smelter.
  const role = "copper-plate>automation-science-pack>labs"
  const c = load("arena/b376-s3333-min840")
  const before = design(contextOf(c), c.target)
  ok(!before.nodes.some((n) => n.role === role) && !before.edges.some((e) => e.to === role), "the design leaves it out")
  const ctx = contextOf(c)
  ctx.feedAsks = [{ to: role, toPort: "in-fuel", rate: 0.036, item: "coal" }]
  const after = design(ctx, c.target)
  const fuel = after.edges.filter((e) => e.to === role)
  eq(fuel.length, 1, "one fuel edge")
  eq(`${fuel[0].item} ${fuel[0].toPort}`, "coal in-fuel")
  eq(after.errors.join("; "), before.errors.join("; "), "no new errors")
  const extra = after.nodes.filter((n) => !before.nodes.some((b) => b.role === n.role)).map((n) => n.role)
  print(`  fuel from ${fuel[0].from}; new modules: ${extra.join(", ")}`)
  // B447 (sf25 seed 46464): the same for its ore, when its mine was worked out.
  ctx.feedAsks = [{ to: role, toPort: "in-ore", rate: 1.26, item: "copper-ore" }]
  const fed = design(ctx, c.target)
  const ore = fed.edges.filter((e) => e.to === role)
  eq(ore.map((e) => `${e.item} ${e.toPort}`).join("; "), "copper-ore in-ore", "one ore edge")
  eq(fed.errors.join("; "), before.errors.join("; "), "no new errors for the ore")
  print(`  ore from ${ore[0].from}`)
  // A module the design runs asks for itself: not twice.
  const run = before.edges.find((e) => e.item === "coal" && e.toPort === "in-fuel")!
  ctx.feedAsks = [{ to: run.to, toPort: "in-fuel", rate: 1, item: "coal" }]
  eq(design(ctx, c.target).edges.filter((e) => e.to === run.to && e.item === "coal").length, before.edges.filter((e) => e.to === run.to && e.item === "coal").length, "not asked twice")
})

run("design-replay")
