import { eq, run, test } from "./harness"
import { cutOffMines, escalateWidenedSeals, unexpandableProvider, unprovenWalledGoals, FailedPlanFacts, idleProviderMoves, learnFromFailure, noFeedPorts, retryCannotHelp, sameFailure, SealEvidence, strongestReplan, unreachableFuel, waterless, unroutableFields } from "../src/strategy/failure-rules"
import { EAST, ModuleDef, Port, WEST } from "../src/modules/types"
import { IDENTITY } from "../src/modules/geometry"
import { asciiTerrain } from "../src/planner/grid"
import { commitModule, LayoutState, newLayout } from "../src/planner/layout"
import { moduleId } from "../src/shared/ids"
import { vanillaFacts as F } from "./vanilla-facts"
import { planFailure } from "../src/shared/plan-failure"

// T1: D69 failure rule. What a failed plan teaches the design, from typed failures (was six detectors in
// `factory.ts` `updatePlanning`, two of them reading the failure text).

function facts(over: Partial<FailedPlanFacts>): FailedPlanFacts {
  return {
    failures: [],
    edges: [],
    nodes: [],
    provider: () => undefined,
    portFed: () => false,
    aliasOf: () => undefined,
    fallbackFor: () => false,
    ...over,
  }
}

function kinds(f: FailedPlanFacts): string {
  return learnFromFailure(f)
    .map((l) => `${l.kind}:${l.key}`)
    .join(" ")
}

const A = { role: "coal*>a=>a.in", from: "coal*>a", to: "a", toPort: "in" }
const B = { role: "coal*>a=>b.in", from: "coal*>a", to: "b", toPort: "in" }

test("B60/B61: a new shared provider that can't reach every consumer splits", () => {
  const f = facts({ failures: [{ key: A.role, failure: planFailure("other", "no path") }], edges: [A, B], nodes: [{ id: "n1", role: "coal*>a" }] })
  eq(kinds(f), "providerSplit:coal*>a")
  // Built already: it is a provider with taps, not a new shared one.
  eq(kinds({ ...f, provider: () => "built" }), "providerNoTap:coal*>a=>a.in noTap:coal*>a")
})

test("review fix (Layers14): a failed route from an idle built provider forks nothing; a connected one still does", () => {
  const failures = [{ key: A.role, failure: planFailure("other", "no path") }]
  const builtBoth = (role: string): "built" => (role === "coal*>a" || role === "a" ? "built" : (undefined as never))
  const idleFacts = facts({ failures, edges: [A], provider: builtBoth, connected: () => false })
  eq(kinds(idleFacts), "", "no noTap/providerNoTap for an idle provider")
  eq(idleProviderMoves(idleFacts).join(","), "coal*>a", "after the attempts, the idle provider moves toward its built consumer")
  eq(kinds({ ...idleFacts, connected: () => true }), "providerNoTap:coal*>a=>a.in noTap:coal*>a", "a provider with routes keeps the B19/B61 rules")
  eq(idleProviderMoves({ ...idleFacts, connected: () => true }).join(","), "", "a connected provider is not moved")
  const consumerNew = facts({ failures, edges: [A], provider: (role) => (role === "coal*>a" ? "built" : role === "a" ? "planned" : undefined), connected: () => false })
  eq(idleProviderMoves(consumerNew).join(","), "", "a consumer still being planned is the plan's to re-place")
  // TSTL: `{ ...x, connected: undefined }` would keep the old value (CLAUDE.md); clear it on a copy.
  const legacy = { ...idleFacts }
  legacy.connected = undefined
  eq(kinds(legacy), "providerNoTap:coal*>a=>a.in noTap:coal*>a", "without the fact: the old rules")
})

test("B246: a built provider already not tapped whose route still finds no start gets a parallel provider", () => {
  const f = facts({ failures: [{ key: A.role, failure: planFailure("other", "its start is closed", undefined, undefined, "no-start") }], edges: [A], provider: (role) => (role === "coal*>a" ? "built" : undefined) })
  eq(kinds(f), "providerNoTap:coal*>a=>a.in noTap:coal*>a", "first failure: taps off")
  eq(kinds({ ...f, untappable: () => true }), "providerNoTap:coal*>a=>a.in noTap:coal*>a providerShort:coal*>a", "again with taps off: parallel provider")
  const noPath = facts({ failures: [{ key: A.role, failure: planFailure("other", "no path") }], edges: [A], provider: () => "built", untappable: () => true })
  eq(kinds(noPath).indexOf("providerShort") < 0, true, "a route that started (no path) is not this case")
  // B299 (v298b seed 3333 g91): a pipe route whose start side the search proved walled in.
  const sealed = facts({ failures: [{ key: A.role, failure: planFailure("start-sealed", "no pipe path (... sealed start 0 tiles)") }], edges: [A], provider: () => "built", untappable: () => true })
  eq(kinds(sealed).indexOf("providerShort:coal*>a") >= 0, true, "a sealed pipe start: parallel provider")
})

test("B71/B80: no merge target, or a port another belt feeds, takes no merge", () => {
  const f = facts({ failures: [{ key: A.role, failure: planFailure("no-merge-target", "no merge target for n1.in") }], edges: [A] })
  eq(kinds(f), "noMerge:a.in", "from the failure kind, not its text")
  eq(kinds({ ...f, failures: [{ key: A.role, failure: planFailure("other", "no merge target for n1.in") }] }), "", "the text alone does not count")
  eq(kinds({ ...f, failures: [{ key: A.role, failure: planFailure("other", "no path") }], portFed: () => true }), "noMerge:a.in")
})

test("D68: an unplaceable producer whose item has a built producer with capacity falls back to tapping it", () => {
  const f = facts({ failures: [{ key: "module:n7", failure: planFailure("no-position", "no feasible position", "coal") }], nodes: [{ id: "n7", role: "coal>power~2", item: "coal" }], fallbackFor: (item) => item === "coal" })
  eq(kinds(f), "fallback:coal")
  eq(kinds({ ...f, fallbackFor: () => false }), "")
})

test("B72: a new provider folded into a shared mine whose route failed gets a site of its own", () => {
  const f = facts({ failures: [{ key: A.role, failure: planFailure("other", "no path") }], edges: [A], nodes: [{ id: "n9", role: "coal*>a" }], aliasOf: (id) => (id === "n9" ? "n3" : undefined) })
  eq(kinds(f), "ownSite:coal*>a")
})

test("the strongest replan wins, in the order the factory always reported", () => {
  eq(strongestReplan(["without taps", "without that merge"]), "without that merge")
  eq(strongestReplan(["without taps", "parallel providers"]), "parallel providers")
  eq(strongestReplan([]), undefined)
})

test("M7c.8: an outpost whose only failure is its pole line is not retried", () => {
  eq(retryCannotHelp(true, [{ key: "power:n351" }]), true, "outpost, pole line only")
  eq(retryCannotHelp(false, [{ key: "power:n351" }]), false, "not an outpost: the region ladder may help")
  eq(retryCannotHelp(true, [{ key: "power:n351" }, { key: "module:n351" }]), false, "a placement failure too")
  eq(retryCannotHelp(true, []), false, "no failure recorded")
})

function box(id: string, w: number, h: number, ports: Port[]): ModuleDef {
  return { id, source: "generated", footprint: { w, h }, entities: [], ports, recipes: [], machines: [], rates: { inputs: [], outputs: [] }, requiresTech: [], rotatable: true, mirrorable: true }
}

function place(state: LayoutState, def: ModuleDef, x: number, y: number): void {
  commitModule(state, { id: moduleId(def.id), canonical: def, def, transform: IDENTITY, origin: { x, y }, rect: { x, y, w: def.footprint.w, h: def.footprint.h } }, F, 0)
}

test("review fix (B57/B61 noFeed): only the named port, and only while the persistent layout still seals it", () => {
  // dst's west crude port `in` is walled in (two 1x1 walls and another fluid's port moat); its east port `in2` is open.
  const rows: string[] = []
  for (let y = 0; y < 30; y++) rows.push(string.rep(".", 30))
  const terrain = asciiTerrain(rows)
  const state = newLayout()
  place(state, box("dst", 5, 5, [
    { id: "in", kind: "pipe-in", pos: { x: 0.5, y: 2.5 }, dir: EAST as 0, item: "crude-oil" },
    { id: "in2", kind: "pipe-in", pos: { x: 4.5, y: 2.5 }, dir: WEST as 0, item: "crude-oil" },
  ]), 10, 10)
  place(state, box("other", 1, 1, [{ id: "out", kind: "pipe-out", pos: { x: 0.5, y: 0.5 }, dir: EAST as 0, item: "water" }]), 6, 12)
  place(state, box("wall-n", 1, 1, []), 8, 11)
  place(state, box("wall-s", 1, 1, []), 8, 13)
  const id = (role: string): string | undefined => (role === "dst" ? "dst" : undefined)
  const sealedRoute = (port: string, side: "start" | "goal" = "goal"): SealEvidence => ({ kind: "route", subject: `crude>dst=>dst.${port}`, sealed: { side, port: { module: moduleId("dst"), port } } })
  const keys = (ev: SealEvidence[]): string => noFeedPorts(state, terrain, ev, id, 32).map((p) => `${p.module}.${p.port}`).join(",")
  eq(keys([sealedRoute("in")]), "dst.in", "the sealed port is marked")
  // The failed plan proved `in2` sealed, but only its own (discarded) routes walled it: the base leaves it open.
  eq(keys([sealedRoute("in2")]), "", "a port the persistent layout leaves open is not marked")
  // A start-side seal naming in2 as the subject's consumer: another input of dst being sealed is no reason to mark in2.
  eq(keys([{ ...sealedRoute("in2", "start"), sealed: { side: "start", port: { module: moduleId("src"), port: "out" } } }]), "", "not the port of another sealed input")
  eq(noFeedPorts(state, terrain, [sealedRoute("in")], id, 0).length, 0, "no escape distance: no proof, no mark")
})

test("B191: a power goal's fuel route with no path after every plan names its steam role", () => {
  const fuelEdge = { role: "coal>power", from: "coal>power", to: "power", toPort: "in-fuel", item: "coal" }
  const water = { role: "water>power", from: "water>power", to: "power", toPort: "in-water", item: "water" }
  const ore = { role: "coal>smelter", from: "coal>smelter", to: "smelter", toPort: "in", item: "coal" }
  const isPower = (role: string): boolean => role === "power" || string.find(role, "^power#")[0] !== undefined
  const failed = (key: string) => ({ key, failure: planFailure("other", "no path") })
  eq(unreachableFuel(facts({ failures: [failed("coal>power")], edges: [fuelEdge, water, ore] }), "coal", isPower).join(","), "power")
  eq(unreachableFuel(facts({ failures: [failed("water>power")], edges: [fuelEdge, water, ore] }), "coal", isPower).join(","), "", "water is not the fuel")
  eq(unreachableFuel(facts({ failures: [failed("coal>smelter")], edges: [fuelEdge, water, ore] }), "coal", isPower).join(","), "", "coal to a non-power consumer is not power's fuel")
  eq(unreachableFuel(facts({ failures: [failed("module:n1")], edges: [fuelEdge] }), "coal", isPower).join(","), "", "a placement failure is not a route failure")
})

test("B281: a goal seal cut by the window edge on an already widened port is escalated to enclosure", () => {
  const port = { module: "labs", port: "in-chemical-science-pack" } as never
  const other = { module: "labs", port: "in-automation-science-pack" } as never
  const ev = [
    { kind: "route", subject: "blue", sealed: { side: "goal" as const, port, edge: true } },
    { kind: "route", subject: "red", sealed: { side: "goal" as const, port: other, edge: true } },
    { kind: "route", subject: "pipe", mode: "pipe", sealed: { side: "goal" as const, port, edge: true } },
  ]
  const out = escalateWidenedSeals(ev, (p) => (p as { port: string }).port === "in-chemical-science-pack")
  eq(out.join(","), "blue", "only the widened belt port")
  eq(ev[0].sealed.edge, false, "its proof now counts as enclosure")
  eq(ev[1].sealed.edge, true, "a port not widened yet keeps the edge (the wider window answers it first)")
  eq(ev[2].sealed.edge, true, "pipes are not widened")
  // acc7 b281: the wider windows' searches carried no proof at all; the plan ended at the work cap (B279).
  const bare: { kind: string; subject: string; rip?: boolean; goal?: never; sealed?: { side: "start" | "goal"; port: never; edge?: boolean } }[] = [
    { kind: "route", subject: "blue", rip: false, goal: port },
    { kind: "route", subject: "blue", rip: true, goal: port },
    { kind: "route", subject: "red", rip: true, goal: other },
  ]
  eq(escalateWidenedSeals(bare, (p) => (p as { port: string }).port === "in-chemical-science-pack").join(","), "blue", "a rip-mode failure into the widened port")
  eq(bare[0].sealed === undefined, true, "not without rip mode")
  eq(bare[1].sealed?.side ?? "", "goal", "it gets a goal seal")
  eq(bare[1].sealed?.edge ?? true, false, "counted as enclosure")
  eq(bare[2].sealed === undefined, true, "a port not widened yet")
})

test("B387: a built port that failed for good in rip mode without a seal proof is widened (then B281 can seal it)", () => {
  const state = newLayout()
  place(state, box("labs", 3, 3, [{ id: "in-blue", kind: "belt-in", pos: { x: 1.5, y: 0.5 }, dir: EAST as 0, item: "chemical-science-pack" }]), 10, 10)
  const built = { module: moduleId("labs"), port: "in-blue" }
  const fresh = { module: moduleId("n78"), port: "in-sulfur" }
  const ev = [
    { kind: "route", subject: "blue>labs", rip: false, exhausted: true, goal: built },
    { kind: "route", subject: "blue>labs", rip: true, exhausted: true, goal: built },
    { kind: "route", subject: "blue>labs", rip: true, exhausted: true, goal: built },
    { kind: "route", subject: "sulfur>n78", rip: true, exhausted: true, goal: fresh },
    { kind: "route", subject: "red>labs", rip: true, exhausted: true, goal: { module: moduleId("labs"), port: "in-red" } },
    { kind: "route", subject: "proved>labs", rip: true, exhausted: true, goal: built, sealed: { side: "goal", port: built } },
    { kind: "route", subject: "pipe>labs", mode: "pipe", rip: true, exhausted: true, goal: built },
  ]
  const keys = (failed: Record<string, boolean>): string => unprovenWalledGoals(state, ev, failed).map((p) => `${p.module}.${p.port}`).join(",")
  eq(keys({ "blue>labs": true }), "labs.in-blue", "once, for the finally failed rip-mode subject into a built module")
  eq(keys({ "sulfur>n78": true }), "", "not a module of the plan (it is placed again instead)")
  eq(keys({ "red>labs": false }), "", "not a subject that later routed")
  eq(keys({ "proved>labs": true }), "", "a proved seal goes through B63 as before")
  eq(keys({ "pipe>labs": true }), "", "not a pipe")
})

test("B283: a lab array with no expansion unit is an unexpandable provider (a parallel lab array is planned)", () => {
  eq(unexpandableProvider("labs", { units: 0 }), true, "labs, no unit")
  eq(unexpandableProvider("module", { units: 0 }), true, "module, no unit")
  eq(unexpandableProvider("labs", { units: 2 }), false, "labs that can grow")
  eq(unexpandableProvider("labs", { units: 0, upgrade: true }), false, "an upgrade")
  eq(unexpandableProvider("power", { units: 0 }), false, "power blocks grow their own way")
})

test("B316: a route waiting on another goal's unbuilt route teaches nothing", () => {
  const busy = { key: A.role, failure: planFailure("busy", "port n20.out feeds a route another goal is still building") }
  const merge = { key: A.role, failure: planFailure("busy", "every merge target for n5.in is on a route another goal is still building") }
  const f = facts({ failures: [busy], edges: [A, B], nodes: [{ id: "n1", role: "coal*>a" }], provider: () => "built", portFed: () => true })
  eq(kinds(f), "", "no noTap, providerNoTap or noMerge from a busy tap")
  eq(kinds({ ...f, failures: [merge] }), "", "no noMerge from a busy merge")
  // The same edge failing for another reason still teaches the B19/B61 rules.
  eq(kinds({ ...f, portFed: () => false, failures: [{ key: A.role, failure: planFailure("other", "no path") }] }), "providerNoTap:coal*>a=>a.in noTap:coal*>a")
})

test("B315: a pinned crude field whose own pipe found no path is marked; other failures are not", () => {
  const pipe = planFailure("other", "the pipe search found nothing", undefined, undefined, "no-pipe-path")
  const failures = [
    { key: "crude-oil>oil-complex#4=>oil-complex#4.in-crude-oil", failure: pipe },
    { key: "crude-oil#2>oil-complex#2=>oil-complex#2.in-crude-oil", failure: planFailure("other", "blocked by x (ripped 3 times already)") },
    { key: "oil-complex#4=>plastic-bar>labs.in-petroleum-gas", failure: pipe },
    { key: "power:n113", failure: planFailure("other", "no pole path", undefined, undefined, "no-pole-path") },
  ]
  // Roles are named by the chain they feed: the field feeding oil complex #4 is `crude-oil>oil-complex#4`.
  eq(unroutableFields(failures, ["crude-oil>oil-complex#4", "crude-oil#2>oil-complex#2"]).join(","), "crude-oil>oil-complex#4", "only the field whose own pipe has no path")
  eq(unroutableFields(failures, []).length, 0, "no pinned fields: nothing")
})

test("B467: a new mine whose belt found no way off its ground is marked; a walled-in consumer is not its fault", () => {
  const key = "coal>power~2=>plastic-bar>labs.in-coal"
  const ev = { kind: "route", subject: key, mode: "belt", sealed: { side: "start" as const, port: { module: "n243", port: "out" } as never, edge: true } }
  const failures = [{ key }]
  eq(cutOffMines(failures, [ev, ev], ["coal>power~2"]).join(","), "coal>power~2", "the mine's side ran out")
  eq(cutOffMines(failures, [{ ...ev, sealed: { ...ev.sealed, side: "goal" as const } }], ["coal>power~2"]).length, 0, "the consumer's side ran out")
  eq(cutOffMines(failures, [{ kind: "route", subject: key, mode: "belt" }], ["coal>power~2"]).length, 0, "no proof")
  eq(cutOffMines([], [ev], ["coal>power~2"]).length, 0, "the route succeeded in the end")
  eq(cutOffMines(failures, [ev], ["iron-ore>x"]).length, 0, "a built provider is not this goal's mine")
})

test("B481: a plan that failed the same way on the same layout and region is a repeat; any change is not", () => {
  const region = { x: 0, y: 0, w: 960, h: 960 }
  const a = { reason: "no pipe path (budget exhausted, 543850 nodes)", revision: 7, region }
  eq(sameFailure(undefined, a), false, "the first failure")
  eq(sameFailure(a, { ...a, region: { ...region } }), true, "the same again")
  eq(sameFailure(a, { ...a, reason: "no pipe path (budget exhausted, 1 nodes)" }), false, "another reason")
  eq(sameFailure(a, { ...a, revision: 8 }), false, "the layout changed")
  eq(sameFailure(a, { ...a, region: { ...region, w: 1000 } }), false, "a wider region")
  eq(sameFailure({ reason: a.reason, region }, { reason: a.reason, region }), false, "layout unknown")
})

test("P98 (jj71 seed 6666666): one failed route rules out that feed; the provider only when it is walled in or fails again", () => {
  const f: FailedPlanFacts = facts({ edges: [A], provider: () => "built", failures: [{ key: A.role, failure: planFailure("other", "no pipe path (budget exhausted)") }] })
  const feed = "providerNoTap:coal*>a=>a.in"
  eq(kinds(f), `${feed} noTap:coal*>a`, "off: the first failure bans the provider")
  eq(kinds({ ...f, failedFeeds: () => [] }), feed, "on: only the feed")
  eq(kinds({ ...f, failedFeeds: () => ["a.in"] }), `${feed} noTap:coal*>a`, "the same feed again")
  eq(kinds({ ...f, failedFeeds: () => ["a.in-2"] }), feed, "another port of the same consumer is no second consumer")
  eq(kinds({ ...f, failedFeeds: () => ["b.in"] }), `${feed} noTap:coal*>a`, "a second consumer")
  eq(kinds({ ...f, failedFeeds: () => [], failures: [{ key: A.role, failure: planFailure("other", "its start is closed", undefined, undefined, "no-start") }] }), `${feed} noTap:coal*>a`, "its port is walled in")
})

test("B580: a power plan is short of water when its pump found no shore, not when its steam block or mine found no place", () => {
  const nodes = [{ id: "n1", generator: "steam-block" }, { id: "n2", generator: "water-pump" }, { id: "n3", generator: "mining-outpost" }]
  const of = (key: string, kind: string): boolean => waterless([{ key, failure: { kind } }], nodes)
  eq(of("module:n2", "no-site"), true)
  eq(of("module:n2", "no-position"), true, "every shore built out")
  eq(of("module:n1", "no-site"), false, "a steam block without a shore is planned inland first (B184)")
  eq(of("module:n3", "no-position"), false, "a mine's patches")
  eq(of("module:n2", "no-path"), false)
})

run("failure-rules")
