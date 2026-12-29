import { addEdge, addNode, fedAsPlanned, LogicalEdge, LogicalGraph, LogicalNode, markEdgesBuilt, newGraph, StateShares } from "../src/planner/logical"
import { classify, edgeVerdict, newReconcileState, reconcile, ReconcileParams, recordRemedy } from "../src/strategy/reconcile"
import { moduleId } from "../src/shared/ids"
import { eq, ok, run, test } from "./harness"

// T1: the reconciler (SPEC §5.8, D26): node classification from measured states and rates, the root-cause walk
// (upstream for starved, downstream for backed-up, to the power or fuel supply), hysteresis and remedy limits.

const P: ReconcileParams = {
  warmupTicks: 600,
  confirm: 3,
  shortfall: 1 - 1 / 1.1,
  badShare: 0.5,
  minActive: 0.1,
  busyShare: 0.85,
  edgeFull: 0.9,
  portFull: 0.5,
  arrivedShare: 0.75,
  probeTicks: 600,
  probeMaxAge: 3600,
  maxRemedies: 2,
  cooldownTicks: 1000,
}

const TICK = 10000

function st(x: Partial<StateShares>): StateShares {
  const s: StateShares = { working: 0, starved: 0, blocked: 0, unpowered: 0, unfuelled: 0, idle: 0, ...x }
  return s
}

function node(g: LogicalGraph, id: string, kind: LogicalNode["kind"], item: string, planned: number, states: StateShares, out: number, extra: Partial<LogicalNode> = {}): LogicalNode {
  return addNode(g, {
    id: moduleId(id),
    role: id,
    kind,
    item,
    capacity: { inputs: [], outputs: [{ item, perSecond: planned * 1.2 }] },
    planned: { inputs: [], outputs: [{ item, perSecond: planned }] },
    powerW: kind === "power" ? 1e6 : 0,
    lifecycle: "built",
    status: "unknown",
    createdTick: 0,
    builtTick: 0,
    measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item, perSecond: out }], machines: 4, states },
    ...extra,
  })
}

function belt(g: LogicalGraph, id: string, from: string | undefined, to: string, item: string, planned: number, measured?: { rate: number; from: number; to: number; cap?: number }): LogicalEdge {
  return addEdge(g, {
    id,
    role: id,
    kind: "belt",
    item,
    from: from !== undefined ? moduleId(from) : undefined,
    to: moduleId(to),
    plannedRate: planned,
    physical: [`route:${id}`],
    measuredRate: measured?.rate,
    measuredTick: measured !== undefined ? TICK : undefined,
    measuredFull: measured !== undefined ? { from: measured.from, to: measured.to } : undefined,
    capacityRate: measured?.cap ?? 15,
  })
}

const isFuel = (item: string): boolean => item === "coal"

/** Runs evaluations until statuses settle (unknown → first status at once). */
function settle(g: LogicalGraph, n = 1, clogged?: (this: void, e: LogicalEdge) => boolean) {
  const s = newReconcileState()
  let r = reconcile(g, s, { tick: TICK, params: P, isFuel, clogged })
  for (let i = 1; i < n; i++) r = reconcile(g, s, { tick: TICK, params: P, isFuel, clogged })
  return { s, r }
}

/** Outpost → smelter → gears, the usual chain. */
function chain(outpost: StateShares, outOut: number, smelter: StateShares, smOut: number, gears: StateShares, gOut: number) {
  const g = newGraph()
  node(g, "mine", "outpost", "iron-ore", outOut, outpost, outOut, { measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "iron-ore", perSecond: outOut }], machines: 4, states: outpost, estimated: true } })
  node(g, "smelt", "module", "iron-plate", 2, smelter, smOut, { measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "iron-plate", perSecond: smOut }], machines: 8, states: smelter, missing: { "iron-ore": 0.8 } } })
  node(g, "gears", "module", "iron-gear-wheel", 1, gears, gOut, { measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "iron-gear-wheel", perSecond: gOut }], machines: 2, states: gears, missing: { "iron-plate": 0.9 } } })
  return g
}

test("classify: on plan is ok; below plan the dominant state decides; no power marks a node even on plan; idle is ok", () => {
  const g = newGraph()
  const a = node(g, "a", "module", "x", 1, st({ working: 0.9, starved: 0.1 }), 0.95)
  eq(classify(a, P).status, "ok", "on plan")
  const b = node(g, "b", "module", "x", 1, st({ working: 0.3, starved: 0.6, blocked: 0.1 }), 0.3)
  eq(classify(b, P).status, "starved", "below plan, starved most")
  const c = node(g, "c", "module", "x", 1, st({ working: 0.3, starved: 0.1, blocked: 0.6 }), 0.3)
  eq(classify(c, P).status, "backed-up", "below plan, blocked most")
  const d = node(g, "d", "module", "x", 1, st({ working: 0.4, unpowered: 0.6 }), 1)
  eq(classify(d, P).status, "unpowered", "no power, even at plan")
  const e = node(g, "e", "labs", "research-unit", 1, st({ idle: 0.95, working: 0.05 }), 0.05)
  eq(classify(e, P).status, "ok", "labs without research are idle, not starved")
  const f = node(g, "f", "power", "electricity", 1e6, st({ working: 0.3, unfuelled: 0.7 }), 0)
  eq(classify(f, P).status, "unfuelled", "boilers without fuel")
  // B52 (seed 3333): 5 of 9 boilers dry starve 10 of 18 engines; over all 27 machines neither share reached badShare.
  const f2 = node(g, "f2", "power", "electricity", 1e6, st({ working: 0.35, starved: 0.43, unfuelled: 0.22 }), 0)
  eq(classify(f2, P).status, "unfuelled", "dry boilers and the engines they starve")
  const f3 = node(g, "f3", "power", "electricity", 1e6, st({ working: 0.4, starved: 0.6 }), 0)
  eq(classify(f3, P).status, "starved", "no water (no boiler dry)")
  const u = node(g, "u", "module", "x", 1, st({}), 0)
  u.measured = undefined
  eq(classify(u, P).status, "unknown", "not measured")
})

test("B329 (D91), P144: a sink that gets less than planned grows the provider that runs flat out; one fed as planned or full is ok", () => {
  const g = newGraph()
  node(g, "smelt", "module", "iron-plate", 1.54, st({ working: 1 }), 1.4)
  node(g, "mall", "sink", "mall", 0, st({ working: 0.05, starved: 0.6, blocked: 0.35 }), 0, { measured: { tick: TICK, window: 3600, inputs: [], outputs: [], machines: 20, states: st({ working: 0.05, starved: 0.6, blocked: 0.35 }), missing: { "iron-plate": 0.45, pipe: 0.05 } } })
  const plates = belt(g, "plates", "smelt", "mall", "iron-plate", 1.54, { rate: 1.4, from: 0, to: 0 })
  eq(classify(g.nodes[moduleId("mall")], P).status, "starved", "a starved sink")
  eq(settle(g, 4).r.remedies.length, 0, "it gets what the plan gives it: filling its chests faster is no shortage")
  plates.measuredRate = 1.1
  const { r } = settle(g, 4)
  eq(r.remedies.filter((x) => x.kind === "grow" && x.node === "smelt").length, 1, "grow the iron smelter")
  const full = node(g, "mall2", "sink", "mall", 0, st({ working: 0.05, starved: 0.2, blocked: 0.75 }), 0)
  eq(classify(full, P).status, "ok", "a sink whose chests are full is ok")
  // P136: a producer that fills the crew's chest and feeds nobody yet.
  const row = node(g, "row", "module", "steel-plate", 0.1, st({ working: 0, blocked: 1 }), 0, { crew: 0.1 })
  eq(classify(row, P).status, "ok", "its chest is full")
  eq(classify(row, P, 0.05).status, "backed-up", "with a consumer on its belt it is read like any producer")
})

test("B608: a row that makes less than the plan's margin allows is short, in whole items of the window", () => {
  const row = (out: number, planned = 33 / 60): string => classify(node(newGraph(), "blue", "module", "chemical-science-pack", planned, st({ working: 0.69, starved: 0.31 }), out), P).status
  eq(row(26 / 60), "starved", "26 of 33 a minute misses the goal of 30")
  eq(row(30 / 60), "ok", "the goal is met")
  eq(row(4 / 60, 5 / 60), "ok", "4.5 items are asked: 4 or 5 in a minute")
  eq(row(3 / 60, 5 / 60), "starved", "not 3")
  eq(row(0, 1 / 60), "starved", "nothing at all is never fine")
  eq(row(0.005, 0.005), "ok", "review: a row planned for less than one item a window, at its plan")
  const g = newGraph()
  node(g, "blue", "module", "chemical-science-pack", 0.55, st({ working: 1 }), 0.45)
  const labs = node(g, "labs", "labs", "research-unit", 0.55, st({ working: 0.7, starved: 0.3 }), 0.45)
  const packs = belt(g, "packs", "blue", "labs", "chemical-science-pack", 0.55, { rate: 0.5, from: 0, to: 0 })
  const fed = (): boolean => fedAsPlanned(g, labs, "chemical-science-pack", () => true, 1 / 1.1, 600)
  eq(fed(), true, "5 items in 10 s: 30 a minute")
  packs.measuredRate = 0.4
  eq(fed(), false, "4 items: 24 a minute")
  packs.measuredRate = 0
  packs.plannedRate = 0.1
  eq(fed(), false, "nothing arrives")
})

test("edge verdict: stale, full (at its belt's capacity), intake-limited, broken, sparse", () => {
  const g = newGraph()
  node(g, "a", "module", "x", 1, st({ working: 1 }), 1)
  node(g, "b", "module", "y", 1, st({ working: 1 }), 1)
  eq(edgeVerdict(belt(g, "e0", "a", "b", "x", 10), TICK, P), "stale", "never probed")
  eq(edgeVerdict(belt(g, "e1", "a", "b", "x", 20, { rate: 14.6, from: 1, to: 1 }), TICK, P), "full", "at capacity")
  eq(edgeVerdict(belt(g, "e2", "a", "b", "x", 5, { rate: 1.2, from: 1, to: 0.9 }), TICK, P), "intake", "waiting at the consumer")
  eq(edgeVerdict(belt(g, "e3", "a", "b", "x", 5, { rate: 0, from: 1, to: 0 }), TICK, P), "broken", "piles up at the producer only")
  eq(edgeVerdict(belt(g, "e4", "a", "b", "x", 5, { rate: 2, from: 0.1, to: 0 }), TICK, P), "sparse", "sparse")
  const old = belt(g, "e5", "a", "b", "x", 5, { rate: 2, from: 0, to: 0 })
  old.measuredTick = TICK - P.probeMaxAge - 1
  eq(edgeVerdict(old, TICK, P), "stale", "too old")
})

test("edge verdict B375: a reading whose window began before the edge's routes were (re)built is stale", () => {
  // b374s33 seed 3333, 9.75 h: g141 finished the trunk into red's iron smelter at 9.72 h; a shared-port reading of
  // 0/s from before then started a 1037-piece reroute three minutes later.
  const g = newGraph()
  node(g, "a", "module", "x", 1, st({ working: 1 }), 1)
  node(g, "b", "module", "y", 1, st({ working: 1 }), 1)
  const e = belt(g, "e0", "a", "b", "x", 5, { rate: 0, from: 1, to: 0 })
  e.measuredFrom = TICK - 600
  eq(edgeVerdict(e, TICK, P), "broken", "no build since: broken")
  markEdgesBuilt(g, { "route:e0": true }, TICK - 300)
  eq(e.builtTick, TICK - 300, "the route's edge is stamped")
  eq(edgeVerdict(e, TICK, P), "stale", "built during the window: stale")
  e.measuredFrom = TICK - 200
  eq(edgeVerdict(e, TICK, P), "broken", "a window after the build counts")
  const other = belt(g, "e1", "a", "b", "x", 5, { rate: 0, from: 1, to: 0 })
  markEdgesBuilt(g, { "route:e9": true }, TICK)
  eq(other.builtTick, undefined, "other routes leave it alone")
})

test("edge verdict B614: a reading from before items could come along the rebuilt belt is stale", () => {
  // power613 seed 7718665, 9.54 h: a repair closed a gap in a 926-tile ore belt; a reading 23 s later saw the gap pass by.
  const g = newGraph()
  node(g, "a", "module", "x", 1, st({ working: 1 }), 1)
  node(g, "b", "module", "y", 1, st({ working: 1 }), 1)
  const e = belt(g, "e0", "a", "b", "x", 5, { rate: 0, from: 1, to: 0 })
  e.measuredFrom = TICK - 200
  // The repaired route is a trunk this edge's own route merges into.
  markEdgesBuilt(g, { "route:trunk": true }, TICK - 300, (rids) => ({ routes: [...rids, "route:trunk"], ticks: 250 }))
  eq(e.builtTick, TICK - 300, "its items go along the rebuilt trunk")
  eq(edgeVerdict(e, TICK, P), "stale", "they cannot have arrived yet")
  e.measuredFrom = TICK - 50
  eq(edgeVerdict(e, TICK, P), "broken", "now a 0/s counts")
  markEdgesBuilt(g, { b: true }, TICK - 20)
  eq(edgeVerdict(e, TICK, P), "stale", "a belt inside the consumer was put back since")
  e.measuredFrom = TICK - 10
  eq(edgeVerdict(e, TICK, P), "broken", "its items wait right before it")
  markEdgesBuilt(g, { a: true }, TICK - 20, (rids) => ({ routes: rids, ticks: 250 }))
  eq(edgeVerdict(e, TICK, P), "stale", "from inside the producer they come the whole way")
})

test("B124: a starved consumer whose port is full while nothing goes in is a stopped lane: repair, not intake-limited", () => {
  // Seed 11 (min 610-770): iron ore stranded on a copper smelter's coal lane; coal waited at the port, 0/s went in.
  const g = chain(st({ working: 0.1, blocked: 0.9 }), 0.1, st({ working: 0.05, starved: 0.95 }), 0.1, st({ working: 0.1, starved: 0.9 }), 0.1)
  belt(g, "ore", "mine", "smelt", "iron-ore", 2, { rate: 0, from: 1, to: 1 })
  belt(g, "plates", "smelt", "gears", "iron-plate", 2, { rate: 0.1, from: 0, to: 0 })
  const { r } = settle(g)
  const c = g.nodes.smelt.cause!
  eq(c.what, "stopped", c.why)
  eq(c.id, "ore", "the ore edge")
  eq(r.remedies.filter((x) => x.kind === "repair" && x.edge === "ore").length, 1, "repair the ore edge")
  // Items still go in (slowly): the module's intake is the limit, nothing to repair.
  const g2 = chain(st({ working: 0.1, blocked: 0.9 }), 0.1, st({ working: 0.5, starved: 0.5 }), 1, st({ working: 0.1, starved: 0.9 }), 0.1)
  belt(g2, "ore", "mine", "smelt", "iron-ore", 2, { rate: 1.2, from: 1, to: 1 })
  belt(g2, "plates", "smelt", "gears", "iron-plate", 2, { rate: 0.1, from: 0, to: 0 })
  const r2 = settle(g2).r
  eq(g2.nodes.smelt.cause!.what, "intake-limited", g2.nodes.smelt.cause!.why)
  eq(r2.remedies.filter((x) => x.edge === "ore").length, 0, "no repair")
})

test("B128: a trickle into a full port is a slow consumer, not a stopped lane", () => {
  // Seed 11, the first blue line's lab port: full, but 0.1/s went in (the labs used packs faster than the provider made
  // them). LOST_MIN_ITEMS called it "stopped" and every unclog repair found nothing.
  const g = chain(st({ working: 0.1, blocked: 0.9 }), 0.1, st({ working: 0.5, starved: 0.5 }), 0.1, st({ working: 0.1, starved: 0.9 }), 0.1)
  belt(g, "ore", "mine", "smelt", "iron-ore", 2, { rate: 0.1, from: 1, to: 1 })
  belt(g, "plates", "smelt", "gears", "iron-plate", 2, { rate: 0.1, from: 0, to: 0 })
  const { r } = settle(g)
  eq(g.nodes.smelt.cause!.what, "intake-limited", g.nodes.smelt.cause!.why)
  eq(r.remedies.filter((x) => x.edge === "ore").length, 0, "no unclog repair for a trickle")
  eq(r.remedies.filter((x) => x.key.indexOf("unclog:") === 0).length, 0, "no unclog remedy at all")
})

test("B588: a trickle into a full port is a stopped lane when the belts behind it are held", () => {
  const g = chain(st({ working: 0.1, blocked: 0.9 }), 0.1, st({ working: 0.3, starved: 0.7 }), 0.5, st({ working: 0.1, starved: 0.9 }), 0.1)
  belt(g, "ore", "mine", "smelt", "iron-ore", 5, { rate: 1.85, from: 1, to: 1 })
  belt(g, "plates", "smelt", "gears", "iron-plate", 2, { rate: 0.1, from: 0, to: 0 })
  const asked: string[] = []
  const { r } = settle(g, 1, (e) => {
    asked.push(e.id)
    return e.id === "ore"
  })
  eq(g.nodes.smelt.cause!.what, "stopped", g.nodes.smelt.cause!.why)
  eq(r.remedies.filter((x) => x.kind === "repair" && x.edge === "ore").length, 1, "its belts are emptied")
  eq(asked.every((id) => id === "ore"), true, "only the full port's belts are looked at")
})

test("B127: a producer blocked inside itself while it starves for an input: trace the input, don't repair its belt out", () => {
  // m7c-cont12 seed 11: circuit module (cable assemblers full, circuit assemblers short of iron) read backed-up; its
  // intact circuit belt was "repaired" three times while the iron feed's ore lane was held.
  const g = chain(st({ working: 0.1, blocked: 0.9 }), 0.1, st({ working: 0.05, starved: 0.95 }), 0.1, st({ starved: 0.4, blocked: 0.6 }), 0)
  belt(g, "ore", "mine", "smelt", "iron-ore", 2, { rate: 0, from: 1, to: 1 })
  belt(g, "plates", "smelt", "gears", "iron-plate", 2, { rate: 0, from: 0, to: 0 })
  node(g, "lab", "labs", "research-unit", 1, st({ starved: 1 }), 0)
  belt(g, "out", "gears", "lab", "iron-gear-wheel", 1, { rate: 0, from: 0, to: 0 })
  g.nodes.gears.measured!.missing = { "iron-plate": 0.4 }
  const { r } = settle(g)
  eq(r.remedies.filter((x) => x.edge === "out").length, 0, "no repair of the module's own output belt")
  eq(r.remedies.filter((x) => x.kind === "repair" && x.edge === "ore").length, 1, "the held ore lane is repaired")
})

test("B130: a new feeder under construction does not keep a running consumer unclassified", () => {
  // Seed 11, minutes 100-110: n17's fifth copper-ore mine was still building; the smelter stayed "unknown / warming
  // up" for 70 game-min, so its four built mines backed up behind it with no status and no remedy.
  const g = chain(st({ working: 1 }), 0.1, st({ working: 0, starved: 1 }), 0, st({ starved: 1 }), 0)
  belt(g, "ore", "mine", "smelt", "iron-ore", 2, { rate: 0.1, from: 0, to: 0 })
  belt(g, "plates", "smelt", "gears", "iron-plate", 2, { rate: 0, from: 0, to: 0 })
  const newMine = node(g, "newmine", "outpost", "iron-ore", 1, st({ working: 0 }), 0)
  newMine.lifecycle = "building"
  newMine.builtTick = undefined
  belt(g, "ore2", "newmine", "smelt", "iron-ore", 1, { rate: 0, from: 0, to: 0 })
  const { r } = settle(g)
  eq(g.nodes.smelt.status, "starved", `classified, not warming up (${g.nodes.smelt.statusReason})`)
  ok(g.nodes.smelt.cause !== undefined, "the smelter has a cause")
  eq(r.remedies.filter((x) => x.kind === "grow" && x.node === "mine").length, 1, "the built mine is grown")
})

test("B131: an edge probe from before a status change is measured again before a repair", () => {
  // Seed 11, minute 60: n22's iron tap was probed at 0/s just before its smelter began producing; the repair ran on that
  // pre-warm-up sample and found nothing.
  const g = chain(st({ working: 1 }), 0.1, st({ working: 0, starved: 1 }), 0, st({ starved: 1 }), 0)
  const e = belt(g, "ore", "mine", "smelt", "iron-ore", 2, { rate: 0, from: 1, to: 0 })
  e.measuredTick = TICK - 1000
  belt(g, "plates", "smelt", "gears", "iron-plate", 2, { rate: 0, from: 0, to: 0 })
  const { r } = settle(g)
  eq(g.nodes.smelt.cause!.what, "probe", g.nodes.smelt.cause!.why)
  eq(r.remedies.filter((x) => x.edge === "ore").length, 0, "no repair from a pre-status-change probe")
  ok(r.probe.indexOf("ore") >= 0, "the edge is probed again")
})

test("B133: a backed-up feed is repaired before another feed's undersized producer is grown", () => {
  // Seed 11, minute 210: n22's iron arrived through four merged feeds. The first blamed n15 (flat out, unable to grow)
  // and returned; the backed-up smelters feeding the same port were never repaired.
  const g = newGraph()
  node(g, "smelt", "module", "iron-plate", 2, st({ starved: 1 }), 0)
  node(g, "a", "outpost", "iron-ore", 1, st({ working: 1 }), 0.5)
  node(g, "b", "outpost", "iron-ore", 1, st({ blocked: 1 }), 0)
  belt(g, "ea", "a", "smelt", "iron-ore", 1, { rate: 0.5, from: 0, to: 0 })
  belt(g, "eb", "b", "smelt", "iron-ore", 1, { rate: 0, from: 1, to: 0 })
  const { r } = settle(g)
  eq(g.nodes.smelt.cause!.what, "shared-port", g.nodes.smelt.cause!.why)
  eq(r.remedies.filter((x) => x.key === "shared:smelt:iron-ore").length, 1, "the blocked feed is acted on")
  eq(r.remedies.filter((x) => x.kind === "grow" && x.node === "a").length, 0, "the undersized feed is not grown first")
})

test("B140: several feeds into one starved port get one group repair", () => {
  // Seed 11 n22/n167 and the random seeds: every edge probe on a shared port reports the same total, so each feed
  // looks intact. The group remedy reroutes the merge tree once.
  const g = newGraph()
  node(g, "smelt", "module", "iron-plate", 3, st({ starved: 1 }), 0)
  node(g, "a", "outpost", "iron-ore", 1, st({ working: 1 }), 0.5)
  node(g, "b", "outpost", "iron-ore", 1, st({ blocked: 1 }), 0)
  belt(g, "ea", "a", "smelt", "iron-ore", 1, { rate: 0.5, from: 0, to: 0 })
  belt(g, "eb", "b", "smelt", "iron-ore", 1, { rate: 0.5, from: 0, to: 0 })
  const { r } = settle(g)
  eq(g.nodes.smelt.cause!.what, "shared-port", g.nodes.smelt.cause!.why)
  eq(r.remedies.filter((x) => x.key === "shared:smelt:iron-ore" && x.kind === "repair").length, 1, "one group repair")
  eq(r.remedies.filter((x) => x.kind === "repair" && (x.edge === "ea" || x.edge === "eb")).length, 1, "not one repair per feed")
  // B608 review: the feeds' readings are shares of the port's flow (B186), so together they bring all that is planned.
  g.edges["ea"].measuredRate = 1
  g.edges["eb"].measuredRate = 0.95
  eq(settle(g).r.remedies.filter((x) => x.key === "shared:smelt:iron-ore").length, 0, "no reroute of a port fed as planned")
})

test("B361: merged feeds whose consumer end is full are not rerouted (the consumer is the limit)", () => {
  // d98r44 seed 44444: the oil complex's crude port read 0/s used with full pipes, and the shared-port rule rerouted it.
  const g = newGraph()
  node(g, "smelt", "module", "iron-plate", 3, st({ starved: 1 }), 0)
  node(g, "a", "outpost", "iron-ore", 1, st({ working: 1 }), 0.5)
  node(g, "b", "outpost", "iron-ore", 1, st({ blocked: 1 }), 0)
  belt(g, "ea", "a", "smelt", "iron-ore", 1, { rate: 0, from: 0, to: 1 })
  belt(g, "eb", "b", "smelt", "iron-ore", 1, { rate: 0, from: 1, to: 1 })
  const { r } = settle(g)
  eq(r.remedies.filter((x) => x.key === "shared:smelt:iron-ore").length, 0, `no shared-port reroute (${g.nodes.smelt.cause?.why})`)
  ok(g.nodes.smelt.cause?.what !== "shared-port", g.nodes.smelt.cause?.why ?? "no cause")
})

test("starved chain: gears ← smelter ← outpost without power: the root cause is the outpost's power", () => {
  const g = chain(st({ working: 0.1, unpowered: 0.9 }), 0.2, st({ working: 0.1, starved: 0.9 }), 0.2, st({ working: 0.1, starved: 0.9 }), 0.1)
  belt(g, "ore", "mine", "smelt", "iron-ore", 2, { rate: 0.2, from: 0, to: 0 })
  belt(g, "plates", "smelt", "gears", "iron-plate", 2, { rate: 0.2, from: 0, to: 0 })
  const { r } = settle(g)
  eq(g.nodes.gears.status, "starved", "gears")
  eq(g.nodes.smelt.status, "starved", "smelter")
  eq(g.nodes.mine.status, "unpowered", "outpost")
  const c = g.nodes.gears.cause!
  eq(c.kind, "node", `gears' cause kind (${c.why})`)
  eq(c.id, "mine", "gears' cause is the outpost")
  eq(c.what, "no power node", c.why)
  eq(r.remedies.length, 0, "nothing to remedy without a power node")
  // With a power node that has spare capacity: the pole line is suspect (repair); at full load: grow the power.
  const g2 = chain(st({ working: 0.1, unpowered: 0.9 }), 0.2, st({ working: 0.1, starved: 0.9 }), 0.2, st({ working: 0.1, starved: 0.9 }), 0.1)
  belt(g2, "ore", "mine", "smelt", "iron-ore", 2, { rate: 0.2, from: 0, to: 0 })
  belt(g2, "plates", "smelt", "gears", "iron-plate", 2, { rate: 0.2, from: 0, to: 0 })
  const pw = node(g2, "pw", "power", "electricity", 1e6, st({ working: 1 }), 2e5)
  pw.measured!.load = 0.2
  addEdge(g2, { id: "p", role: "p", kind: "power", item: "electricity", from: moduleId("pw"), to: moduleId("mine"), plannedRate: 1e5, physical: ["line1"] })
  const r2 = settle(g2).r
  eq(g2.nodes.gears.cause!.what, "not connected", g2.nodes.gears.cause!.why)
  eq(r2.remedies.length, 1, "one remedy")
  eq(r2.remedies[0].kind, "repair", "repair the pole line")
  eq(r2.remedies[0].edge, "p", "the power edge")
  pw.measured!.load = 0.97
  g2.nodes.gears.status = "unknown"
  const r3 = settle(g2).r
  eq(r3.remedies[0].kind, "grow", "power at full load: grow it")
  eq(r3.remedies[0].node, "pw", "the power node")
})

test("starved by an undersized producer: the outpost runs flat out, the belt is sparse → grow the outpost", () => {
  const g = chain(st({ working: 0.97, blocked: 0.03 }), 1, st({ working: 0.5, starved: 0.5 }), 1, st({ working: 0.95 }), 1)
  belt(g, "ore", "mine", "smelt", "iron-ore", 2, { rate: 1, from: 0.05, to: 0 })
  const { r } = settle(g)
  eq(g.nodes.smelt.status, "starved", "smelter starved")
  eq(g.nodes.smelt.cause!.what, "undersized", g.nodes.smelt.cause!.why)
  eq(r.remedies.length, 1, "one remedy")
  eq(r.remedies[0].kind, "grow", "grow")
  eq(r.remedies[0].node, "mine", "the outpost")
})

test("depleted outpost: the drills ran out of ore → expand in place over the rest of the patch (D52/B21)", () => {
  const g = newGraph()
  node(g, "mine", "outpost", "iron-ore", 1, st({ starved: 1 }), 0, {
    measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "iron-ore", perSecond: 0 }], machines: 4, states: st({ starved: 1 }), missing: { depleted: 1 }, estimated: true },
  })
  node(g, "smelt", "module", "iron-plate", 2, st({ starved: 1 }), 0, {
    measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "iron-plate", perSecond: 0 }], machines: 8, states: st({ starved: 1 }), missing: { "iron-ore": 1 } },
  })
  belt(g, "ore", "mine", "smelt", "iron-ore", 1, { rate: 0, from: 0, to: 0 })
  const { r } = settle(g)
  eq(g.nodes.mine.status, "starved", "outpost starved (worked out)")
  eq(g.nodes.mine.cause!.what, "depleted", g.nodes.mine.cause!.why)
  const grow = r.remedies.filter((x) => x.kind === "deplete" && x.node === "mine")
  eq(grow.length, 1, "a deplete remedy for the worked-out outpost")
  ok(grow[0] !== undefined && grow[0].key === "deplete:mine", "keyed by the depletion")
})

test("B339: a mine whose drills are mostly dry is the cause of a starved consumer", () => {
  // b337f seed 44444, 6-13 h: n56 kept the 0.24/s it was built for while its smelter was asked for 4.2/s; at 1/s with 90%
  // of its drills dry it read "ok" and every trace stopped at it with no remedy.
  const mk = (dry: number): ReturnType<typeof reconcile> => {
    const g = newGraph()
    node(g, "mine", "outpost", "iron-ore", 0.25, st({ working: 1 - dry, starved: dry }), 0, {
      measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "iron-ore", perSecond: 1 }], machines: 21, states: st({ working: 1 - dry, starved: dry }), missing: { depleted: dry }, estimated: true },
    })
    node(g, "smelt", "module", "iron-plate", 4, st({ working: 0.25, starved: 0.75 }), 0, {
      measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "iron-plate", perSecond: 1 }], machines: 8, states: st({ working: 0.25, starved: 0.75 }), missing: { "iron-ore": 0.75 } },
    })
    belt(g, "ore", "mine", "smelt", "iron-ore", 4, { rate: 1, from: 0, to: 0 })
    const { r } = settle(g)
    eq(g.nodes.smelt.status, "starved", "the smelter starves")
    return r
  }
  const dry = mk(0.9).remedies.filter((x) => x.kind === "deplete" && x.node === "mine")
  eq(dry.length, 1, "a deplete remedy for the mostly dry mine")
  eq(mk(0.3).remedies.filter((x) => x.kind === "deplete").length, 0, "a few dry drills are not the cause")
  // Codex review: a shared, mostly dry mine whose other belt carries its output is not why this route gets nothing.
  const g = newGraph()
  node(g, "mine", "outpost", "iron-ore", 0.5, st({ working: 0.1, starved: 0.9 }), 0, {
    measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "iron-ore", perSecond: 2 }], machines: 21, states: st({ working: 0.1, starved: 0.9 }), missing: { depleted: 0.9 }, estimated: true },
  })
  node(g, "a", "module", "iron-plate", 1, st({ working: 1 }), 0, {
    measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "iron-plate", perSecond: 1 }], machines: 4, states: st({ working: 1 }) },
  })
  node(g, "b", "module", "iron-plate", 1, st({ starved: 1 }), 0, {
    measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "iron-plate", perSecond: 0 }], machines: 4, states: st({ starved: 1 }), missing: { "iron-ore": 1 } },
  })
  belt(g, "ore-a", "mine", "a", "iron-ore", 0.25, { rate: 1, from: 0, to: 0 })
  belt(g, "ore-b", "mine", "b", "iron-ore", 0.25, { rate: 0, from: 0, to: 0 })
  const { r } = settle(g)
  eq(r.remedies.filter((x) => x.kind === "deplete").length, 0, "no deplete remedy for a route that gets nothing")
  eq(r.remedies.filter((x) => x.kind === "repair" && x.edge === "ore-b").length, 1, "the route is repaired")
})

test("P144 review: a mine with a few dry drills whose belt lost a piece: the belt is repaired", () => {
  const g = newGraph()
  const m = (item: string, out: number, states: StateShares, missing: Record<string, number>): Partial<LogicalNode> => ({
    measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item, perSecond: out }], machines: 4, states, missing },
  })
  node(g, "mine", "outpost", "iron-ore", 2, st({ working: 0.55, starved: 0.3, blocked: 0.15 }), 0, m("iron-ore", 1.2, st({ working: 0.55, starved: 0.3, blocked: 0.15 }), { depleted: 0.3 }))
  node(g, "smelt", "module", "iron-plate", 2, st({ starved: 1 }), 0, m("iron-plate", 0, st({ starved: 1 }), { "iron-ore": 1 }))
  belt(g, "ore", "mine", "smelt", "iron-ore", 2, { rate: 0, from: 0, to: 0 })
  const { r } = settle(g)
  eq(r.remedies.map((x) => `${x.kind}:${x.edge ?? x.node}`).join(","), "repair:ore", g.nodes.smelt.cause?.why)
})

test("B463: a mine with a few dry drills whose others never stop runs flat out and grows", () => {
  // yf34 seed 46464, 8.2 h: 1 of n55's 4 drills dry, 1.5/s made against a stale plan of 0.68/s, its smelter 65% short.
  const mk = (working: number, dry: number): ReturnType<typeof reconcile> => {
    const g = newGraph()
    node(g, "mine", "outpost", "iron-ore", 0.68, st({ working, starved: dry }), 0, {
      capacity: { inputs: [], outputs: [{ item: "iron-ore", perSecond: 2 }] },
      measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "iron-ore", perSecond: 1.5 }], machines: 4, states: st({ working, starved: dry }), missing: { depleted: dry }, estimated: true },
    })
    node(g, "smelt", "module", "iron-plate", 2.5, st({ working: 0.35, starved: 0.65 }), 0, {
      measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "iron-plate", perSecond: 0.8 }], machines: 4, states: st({ working: 0.35, starved: 0.65 }), missing: { "iron-ore": 0.65 } },
    })
    belt(g, "ore", "mine", "smelt", "iron-ore", 2.5, { rate: 1.5, from: 0, to: 0 })
    return settle(g).r
  }
  const grows = (r: ReturnType<typeof reconcile>): number => r.remedies.filter((x) => x.kind === "grow" && x.node === "mine").length
  eq(grows(mk(0.75, 0.25)), 1, "one drill in four dry, the others always working: it grows")
  eq(grows(mk(0.5, 0.25)), 0, "the live drills work two thirds of the time: not flat out")
  const mostly = mk(0.4, 0.6)
  eq(grows(mostly), 0, "mostly dry: worked out, not undersized")
  eq(mostly.remedies.filter((x) => x.kind === "deplete").length, 1, "its own remedy covers it (B339)")
})

test("B546: a row that makes its full size runs flat out though some of its machines stand idle", () => {
  // c2fix seed 98765, 9.2 h: plastic row n97 made 0.9 of 0.9/s, 62% working and 38% idle; red circuits 54% short of it.
  const grows = (makes: number): number => {
    const g = newGraph()
    node(g, "plastic", "module", "plastic-bar", 0.55, st({ working: 0.62, idle: 0.38 }), 0, {
      capacity: { inputs: [], outputs: [{ item: "plastic-bar", perSecond: 0.9 }] },
      measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "plastic-bar", perSecond: makes }], machines: 8, states: st({ working: 0.62, idle: 0.38 }), missing: {}, estimated: false },
    })
    node(g, "circuits", "module", "advanced-circuit", 0.5, st({ working: 0.3, starved: 0.7 }), 0, {
      measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "advanced-circuit", perSecond: 0.2 }], machines: 6, states: st({ working: 0.3, starved: 0.7 }), missing: { "plastic-bar": 0.7 }, estimated: false },
    })
    belt(g, "bars", "plastic", "circuits", "plastic-bar", 1.3, { rate: makes, from: 0, to: 0 })
    return settle(g).r.remedies.filter((x) => x.kind === "grow" && x.node === "plastic").length
  }
  eq(grows(0.9), 1, "all it can make: it grows")
  eq(grows(0.6), 0, "two thirds of it: something else holds it")
})

test("B98: a depleted outpost that is retiring (D67, D76) gets no deplete remedy (its retirement owns it)", () => {
  // Seed 2034469: n32 ran out while its replacement (D67) was being built; the deplete remedy re-planned a 60-s
  // in-patch move every measurement and threw it away ("wait" for the replacement's goal), ~190 ms/tick for hours.
  const g = newGraph()
  node(g, "mine", "outpost", "iron-ore", 1, st({ starved: 1 }), 0, {
    measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "iron-ore", perSecond: 0 }], machines: 4, states: st({ starved: 1 }), missing: { depleted: 1 }, estimated: true },
  })
  node(g, "smelt", "module", "iron-plate", 2, st({ starved: 1 }), 0, {
    measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "iron-plate", perSecond: 0 }], machines: 8, states: st({ starved: 1 }), missing: { "iron-ore": 1 } },
  })
  belt(g, "ore", "mine", "smelt", "iron-ore", 1, { rate: 0, from: 0, to: 0 })
  const r = reconcile(g, newReconcileState(), { tick: TICK, params: P, isFuel, retiring: (n) => n.id === "mine" })
  eq(g.nodes.mine.cause!.what, "depleted", g.nodes.mine.cause!.why)
  eq(r.remedies.filter((x) => x.node === "mine").length, 0, "no remedy: its replacement is under way")
})

test("B346: a consumer fed by a depleted, retiring mine and by its flat-out replacement grows the replacement", () => {
  // b345r seed 3333, 9-10.5 h: every trace stopped at the first feed (the retiring mine, "replacement under way"), so the
  // replacement that ran flat out at 2/s of 4.7/s planned never grew and three iron smelters starved for hours.
  const g = newGraph()
  node(g, "old", "outpost", "iron-ore", 1, st({ working: 0.2, starved: 0.8 }), 0, {
    measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "iron-ore", perSecond: 0.5 }], machines: 4, states: st({ working: 0.2, starved: 0.8 }), missing: { depleted: 0.8 }, estimated: true },
  })
  node(g, "new", "outpost", "iron-ore", 1, st({ working: 1 }), 0, {
    measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "iron-ore", perSecond: 2 }], machines: 4, states: st({ working: 1 }), estimated: true },
  })
  node(g, "smelt", "module", "iron-plate", 5, st({ working: 0.5, starved: 0.5 }), 0, {
    measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "iron-plate", perSecond: 2.5 }], machines: 12, states: st({ working: 0.5, starved: 0.5 }), missing: { "iron-ore": 0.5 } },
  })
  belt(g, "ore-old", "old", "smelt", "iron-ore", 1, { rate: 0.5, from: 0, to: 0 })
  belt(g, "ore-new", "new", "smelt", "iron-ore", 4.7, { rate: 2, from: 0, to: 0 })
  const r = reconcile(g, newReconcileState(), { tick: TICK, params: P, isFuel, retiring: (n) => n.id === "old" })
  eq(g.nodes.smelt.cause!.id, "new", g.nodes.smelt.cause!.why)
  eq(r.remedies.filter((x) => x.kind === "grow" && x.node === "new").length, 1, "the replacement grows")
  eq(r.remedies.filter((x) => x.node === "old").length, 0, "no remedy for the retiring mine")
  // Alone, the retiring mine is still the cause (as B98).
  const h = newGraph()
  node(h, "old", "outpost", "iron-ore", 1, st({ working: 0.2, starved: 0.8 }), 0, {
    measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "iron-ore", perSecond: 0.5 }], machines: 4, states: st({ working: 0.2, starved: 0.8 }), missing: { depleted: 0.8 }, estimated: true },
  })
  node(h, "smelt", "module", "iron-plate", 5, st({ working: 0.1, starved: 0.9 }), 0, {
    measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "iron-plate", perSecond: 0.5 }], machines: 12, states: st({ working: 0.1, starved: 0.9 }), missing: { "iron-ore": 0.9 } },
  })
  belt(h, "ore-old", "old", "smelt", "iron-ore", 1, { rate: 0.5, from: 0, to: 0 })
  reconcile(h, newReconcileState(), { tick: TICK, params: P, isFuel, retiring: (n) => n.id === "old" })
  eq(h.nodes.smelt.cause!.what, "depleted", h.nodes.smelt.cause!.why)
})

test("B541: a retiring mine with a third of its drills dry does not hide the flat-out mine beside it", () => {
  // c1rand117 seed 3891760, 9.2-12.7 h: n49 starved with 33-40% of its drills dry (under `badShare`), so the trace ended at
  // it and n66 (1/s, flat out, belts planned for 16/s) was never asked to grow.
  const build = (withNew: boolean) => {
    const g = newGraph()
    node(g, "old", "outpost", "iron-ore", 2, st({ working: 0.66, starved: 0.34 }), 0, {
      measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "iron-ore", perSecond: 1.3 }], machines: 15, states: st({ working: 0.66, starved: 0.34 }), missing: { depleted: 0.34 }, estimated: true },
    })
    if (withNew) {
      node(g, "new", "outpost", "iron-ore", 1, st({ working: 1 }), 0, {
        measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "iron-ore", perSecond: 1 }], machines: 2, states: st({ working: 1 }), estimated: true },
      })
    }
    node(g, "smelt", "module", "iron-plate", 10, st({ working: 0.1, starved: 0.9 }), 0, {
      measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "iron-plate", perSecond: 1.2 }], machines: 16, states: st({ working: 0.1, starved: 0.9 }), missing: { "iron-ore": 0.9 } },
    })
    belt(g, "ore-old", "old", "smelt", "iron-ore", 0.6, { rate: 0.3, from: 0, to: 0 })
    if (withNew) belt(g, "ore-new", "new", "smelt", "iron-ore", 5.1, { rate: 0.9, from: 0, to: 0 })
    return g
  }
  const g = build(true)
  const r = reconcile(g, newReconcileState(), { tick: TICK, params: P, isFuel, retiring: (n) => n.id === "old" })
  eq(g.nodes.smelt.cause!.id, "new", g.nodes.smelt.cause!.why)
  eq(r.remedies.filter((x) => x.kind === "grow" && x.node === "new").length, 1, "the small mine grows")
  // Alone, the retiring mine is still the cause.
  const h = build(false)
  reconcile(h, newReconcileState(), { tick: TICK, params: P, isFuel, retiring: (n) => n.id === "old" })
  eq(h.nodes.smelt.cause!.what, "depleted", h.nodes.smelt.cause!.why)
})

test("B348: a producer partly short of an input is traced through that input (its flat-out supplier grows)", () => {
  // b346r seed 3333: a circuit block 77% working, 23% short of plates, read "below plan" (its belt brought more than its
  // stale plan) and the trace ended there with no remedy while the consumer starved.
  const g = newGraph()
  node(g, "mine", "outpost", "iron-ore", 1, st({ working: 1 }), 0, {
    measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "iron-ore", perSecond: 1 }], machines: 4, states: st({ working: 1 }), estimated: true },
  })
  node(g, "smelt", "module", "iron-plate", 0.5, st({ working: 0.75, starved: 0.25 }), 0, {
    measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "iron-plate", perSecond: 1 }], machines: 8, states: st({ working: 0.75, starved: 0.25 }), missing: { "iron-ore": 0.25 } },
  })
  node(g, "asm", "module", "iron-gear-wheel", 2, st({ working: 0.3, starved: 0.7 }), 0, {
    measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "iron-gear-wheel", perSecond: 0.5 }], machines: 4, states: st({ working: 0.3, starved: 0.7 }), missing: { "iron-plate": 0.7 } },
  })
  belt(g, "ore", "mine", "smelt", "iron-ore", 0.5, { rate: 1, from: 0, to: 0 })
  belt(g, "plates", "smelt", "asm", "iron-plate", 2, { rate: 1, from: 0, to: 0 })
  const { r } = settle(g)
  eq(g.nodes.asm.cause!.id, "mine", g.nodes.asm.cause!.why)
  eq(r.remedies.filter((x) => x.kind === "grow" && x.node === "mine").length, 1, "the flat-out mine grows")
})

test("B348: a 'filling' belt from a producer partly short of an input is traced through that input", () => {
  // b348r44 seed 44444, 16-17 h: an advanced-circuit block got 0.4 of 0.72/s from a circuit block 47% short of copper;
  // the trace said "the belt is filling" for hours.
  const g = newGraph()
  node(g, "cu", "module", "copper-plate", 1, st({ working: 1 }), 0, {
    measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "copper-plate", perSecond: 1.5 }], machines: 8, states: st({ working: 1 }) },
  })
  node(g, "ec", "module", "electronic-circuit", 1.1, st({ working: 0.53, starved: 0.47 }), 0, {
    measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "electronic-circuit", perSecond: 1.12 }], machines: 4, states: st({ working: 0.53, starved: 0.47 }), missing: { "copper-plate": 0.47 } },
  })
  node(g, "other", "module", "iron-chest", 0.1, st({ working: 1 }), 0, {
    measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "iron-chest", perSecond: 0.1 }], machines: 1, states: st({ working: 1 }) },
  })
  node(g, "adv", "module", "advanced-circuit", 0.3, st({ working: 0.4, starved: 0.6 }), 0, {
    measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "advanced-circuit", perSecond: 0.1 }], machines: 4, states: st({ working: 0.4, starved: 0.6 }), missing: { "electronic-circuit": 0.6 } },
  })
  belt(g, "cu-ec", "cu", "ec", "copper-plate", 1.5, { rate: 1.5, from: 0, to: 0 })
  belt(g, "ec-other", "ec", "other", "electronic-circuit", 0.06, { rate: 0.4, from: 0, to: 0 })
  belt(g, "ec-adv", "ec", "adv", "electronic-circuit", 0.55, { rate: 0.4, from: 0, to: 0 })
  const { r } = settle(g)
  eq(g.nodes.adv.cause!.id, "cu", g.nodes.adv.cause!.why)
  eq(r.remedies.filter((x) => x.kind === "grow" && x.node === "cu").length, 1, "the flat-out copper supply grows")
})

test("B357: a partly worked-out mine's 'depleted' share is not traced as an item", () => {
  // b355f11 seed 11, 12-14 h: the steel smelter starved of plates; the plate smelter was 25% short of ore; one of its two
  // mines was partly worked out (missing { depleted: 0.13 }). The trace looked for a producer of the item "depleted",
  // found none and ended at "n34 lacks depleted, which no graph node produces (crew-supplied)": no remedy for 2 game-h.
  const g = newGraph()
  node(g, "old", "outpost", "iron-ore", 0.4, st({ working: 0.8, starved: 0.15, blocked: 0.05 }), 0, {
    measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "iron-ore", perSecond: 0.42 }], machines: 4, states: st({ working: 0.8, starved: 0.15, blocked: 0.05 }), missing: { depleted: 0.13 }, estimated: true },
  })
  node(g, "new", "outpost", "iron-ore", 7, st({ working: 1 }), 0, {
    measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "iron-ore", perSecond: 7 }], machines: 14, states: st({ working: 1 }), estimated: true },
  })
  node(g, "smelt", "module", "iron-plate", 8, st({ working: 0.75, starved: 0.25 }), 0, {
    measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "iron-plate", perSecond: 7 }], machines: 16, states: st({ working: 0.75, starved: 0.25 }), missing: { "iron-ore": 0.25 } },
  })
  node(g, "steel", "module", "steel-plate", 0.2, st({ working: 0.4, starved: 0.6 }), 0, {
    measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "steel-plate", perSecond: 0.08 }], machines: 4, states: st({ working: 0.4, starved: 0.6 }), missing: { "iron-plate": 0.6 } },
  })
  belt(g, "ore-old", "old", "smelt", "iron-ore", 0.4, { rate: 0.42, from: 0.16, to: 0 })
  belt(g, "ore-new", "new", "smelt", "iron-ore", 7, { rate: 7, from: 0, to: 0 })
  belt(g, "plates", "smelt", "steel", "iron-plate", 1, { rate: 0.4, from: 0, to: 0 })
  settle(g)
  const c = g.nodes.steel.cause!
  ok(c.what !== "no producer", c.why)
  ok(c.why.indexOf("lacks depleted") < 0, c.why)
  eq(c.id, "new", `the flat-out second mine is the cause (${c.why}; old ${g.nodes.old.status}, smelt ${g.nodes.smelt.status} ${g.nodes.smelt.cause?.why})`)
})

test("B358: 'none reaches' waits for a reading of the producer's other belts", () => {
  // b357f11 seed 11, 14 h: a coal mine making 1/s fed four belts; three had no current reading (B351 drops old ones),
  // counted as 0/s, so the whole 1/s looked owed to the fourth belt and it was "repaired" again and again ("nothing
  // missing"). Where the output goes is unknown until those belts are measured.
  const g = newGraph()
  node(g, "coal", "outpost", "coal", 1, st({ working: 1 }), 0, {
    measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "coal", perSecond: 1 }], machines: 2, states: st({ working: 1 }), estimated: true },
  })
  for (const id of ["a", "b", "c"]) {
    node(g, id, "module", "iron-gear-wheel", 1, st({ working: 1 }), 0, {
      measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "iron-gear-wheel", perSecond: 1 }], machines: 2, states: st({ working: 1 }) },
    })
  }
  node(g, "smelt", "module", "iron-plate", 1, st({ working: 0.4, unfuelled: 0.6 }), 0, {
    measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "iron-plate", perSecond: 0.4 }], machines: 8, states: st({ working: 0.4, unfuelled: 0.6 }) },
  })
  belt(g, "to-a", "coal", "a", "coal", 0.3)
  belt(g, "to-b", "coal", "b", "coal", 0.3)
  belt(g, "to-c", "coal", "c", "coal", 0.3)
  belt(g, "to-smelt", "coal", "smelt", "coal", 0.3, { rate: 0, from: 0, to: 0 })
  const { r } = settle(g)
  eq(r.remedies.filter((x) => x.kind === "repair" && x.edge === "to-smelt").length, 0, "no repair before the other belts are read")
  eq(g.nodes.smelt.cause!.what, "probe", g.nodes.smelt.cause!.why)
})

test("B349: a pipe never 'fills': a flat-out well field whose other consumer overdraws grows", () => {
  // b349r seed 3333: 3 pumpjacks flat out at 42/s, an oil complex drew 20/s (0.34 planned), two plastic chains got 8.3 of
  // 12-14/s and their pipes read "filling" for game-hours.
  const mk = (fluid: boolean): ReturnType<typeof reconcile> => {
    const g = newGraph()
    node(g, "wells", "module", "crude-oil", 33, st({ working: 1 }), 0, {
      measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "crude-oil", perSecond: 42 }], machines: 3, states: st({ working: 1 }) },
    })
    node(g, "complex", "module", "petroleum-gas", 1, st({ working: 1 }), 0, {
      measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "petroleum-gas", perSecond: 9 }], machines: 1, states: st({ working: 1 }) },
    })
    node(g, "plastic", "module", "plastic-bar", 1, st({ working: 0.3, starved: 0.7 }), 0, {
      measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "plastic-bar", perSecond: 0.3 }], machines: 2, states: st({ working: 0.3, starved: 0.7 }), missing: { "crude-oil": 0.7 } },
    })
    belt(g, "to-complex", "wells", "complex", "crude-oil", 0.34, { rate: 20, from: 0, to: 0 })
    belt(g, "to-plastic", "wells", "plastic", "crude-oil", 14, { rate: 8.3, from: 0, to: 0 })
    const r = reconcile(g, newReconcileState(), { tick: TICK, params: P, isFuel, isFluid: fluid ? (i) => i === "crude-oil" : undefined })
    return r
  }
  const rf = mk(true)
  eq(rf.remedies.filter((x) => x.kind === "grow" && x.node === "wells").length, 1, `the well field grows: ${rf.remedies.map((x) => `${x.kind}:${x.node ?? x.edge}`).join(" ")}`)
  eq(mk(false).remedies.filter((x) => x.kind === "grow" && x.node === "wells").length, 0, "a belt of the same numbers is still filling")
})

test("B390: a module starved of piped water traces its water edge (a broken pipe is repaired), boilers without one do not", () => {
  // fx7 seed 11 (11-13 h): three oil complexes starved of water from the offshore pump n78; every trace said "boilers
  // without water" and nothing was repaired.
  const g = newGraph()
  // An offshore pump is never measured (no machine status, no output counter), and both ends of its pipe read empty.
  // (TSTL drops `measured: undefined` from an object literal: clear it after.)
  node(g, "pump", "module", "water", 100, st({}), 0).measured = undefined
  node(g, "complex", "module", "petroleum-gas", 10, st({ starved: 1 }), 0, {
    measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "petroleum-gas", perSecond: 0 }], machines: 2, states: st({ starved: 1 }), missing: { water: 1 } },
  })
  node(g, "boilers", "module", "steam", 10, st({ starved: 1 }), 0, {
    measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "steam", perSecond: 0 }], machines: 2, states: st({ starved: 1 }), missing: { water: 1 } },
  })
  belt(g, "water", "pump", "complex", "water", 20, { rate: 0, from: 0, to: 0 })
  const s = newReconcileState()
  let r = reconcile(g, s, { tick: TICK, params: P, isFuel, isFluid: (i) => i === "water" })
  r = reconcile(g, s, { tick: TICK, params: P, isFuel, isFluid: (i) => i === "water" })
  ok(g.nodes.complex.cause !== undefined && g.nodes.complex.cause.what !== "no water", `traced past "no water": ${g.nodes.complex.cause?.what} ${g.nodes.complex.cause?.why} status ${g.nodes.complex.status}`)
  ok(r.remedies.some((x) => x.kind === "repair" && x.edge === "water"), `the water pipe is repaired (${g.nodes.complex.status}: ${g.nodes.complex.cause?.what} ${g.nodes.complex.cause?.why}): ${r.remedies.map((x) => `${x.kind}:${x.edge ?? x.node}`).join(",")}`)
  eq(g.nodes.boilers.cause?.what, "no water", "boilers with no water edge keep their own cause")
  // DeepSeek review: a pump built a moment ago (awaiting its first sample) is not a broken pipe.
  g.nodes.pump.builtTick = TICK - 60
  const r2 = reconcile(g, newReconcileState(), { tick: TICK, params: P, isFuel, isFluid: (i) => i === "water" })
  eq(r2.remedies.filter((x) => x.kind === "repair" && x.edge === "water").length, 0, "no repair for a producer just built")
})

test("B99: a consumer fed by a node folded into a shared mine is traced through that mine (backed up, nothing arrives → repair)", () => {
  // Soak vps-b97b-7625436: cluster 3's coal came from n41, an alias of the power plant's whole-patch coal mine n15. n41
  // has no machines of its own, so it was never measured ("unknown") and the unfuelled smelter never got a remedy;
  // n15 was backed up behind a stray underground on its trunk.
  const g = newGraph()
  node(g, "mine", "outpost", "coal", 2, st({ working: 0.05, blocked: 0.95 }), 0)
  node(g, "alias", "outpost", "coal", 0.2, st({}), 0, { alias: moduleId("mine"), measured: undefined })
  node(g, "smelt", "module", "iron-plate", 1, st({ unfuelled: 1 }), 0, {
    measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "iron-plate", perSecond: 0 }], machines: 4, states: st({ unfuelled: 1 }), missing: { coal: 1 } },
  })
  node(g, "pw", "power", "electricity", 1, st({ working: 1 }), 1)
  belt(g, "trunk", "mine", "pw", "coal", 1.5, { rate: 0, from: 1, to: 0 })
  belt(g, "fuel", "alias", "smelt", "coal", 0.2, { rate: 0, from: 0, to: 0 })
  const { r } = settle(g, 2)
  eq(g.nodes.smelt.status, "unfuelled", "smelter unfuelled")
  ok(g.nodes.smelt.cause !== undefined && g.nodes.smelt.cause.what === "broken", `traced to a broken belt: ${g.nodes.smelt.cause?.why}`)
  ok(r.remedies.some((x) => x.kind === "repair" && x.edge === "fuel"), `the fuel belt is repaired: ${r.remedies.map((x) => `${x.kind}:${x.edge ?? x.node}`).join(",")}`)
})

test("a belt still filling: the producer makes much more than arrives → wait (no grow)", () => {
  const g = chain(st({ working: 0.97 }), 2, st({ working: 0.3, starved: 0.7 }), 0.4, st({ working: 0.95 }), 1)
  belt(g, "ore", "mine", "smelt", "iron-ore", 2, { rate: 0.4, from: 0, to: 0 })
  const { r } = settle(g)
  eq(g.nodes.smelt.cause!.what, "filling", g.nodes.smelt.cause!.why)
  eq(r.remedies.length, 0, "no remedy")
})

test("B69: nothing arrives while the producer makes the item (its other belts take it) → repair the route, not wait", () => {
  // Soak vps-d66 seed 5387208: the mall's iron smelter ran flat out for the mall, never backed up, while the tap to a red
  // science assembler had no splitter: the assembler starved for 150 game-min as a "filling" belt.
  const g = chain(st({ working: 0.97 }), 2, st({ starved: 1 }), 0, st({ working: 0.95 }), 1)
  belt(g, "ore", "mine", "smelt", "iron-ore", 0.2, { rate: 0, from: 0, to: 0 })
  const { r } = settle(g)
  eq(g.nodes.smelt.cause!.what, "broken", g.nodes.smelt.cause!.why)
  eq(r.remedies.length, 1, "one remedy")
  eq(r.remedies[0].kind, "repair", "repair")
  eq(r.remedies[0].edge, "ore", "the silent edge")
})

test("B445: a flat-out producer whose belts are planned for more than it makes grows, whatever one belt brings", () => {
  // mr23 seed 8646103, 9.8 h to the end: a steel smelter made its 1/s with belts planned for 2.09/s; the engine row at the end
  // of the line read "none reaches" or "filling" and the smelter never grew. The mine here makes 2/s at most.
  const mk = (rate: number, planned: number) => {
    const g = chain(st({ working: 0.97 }), 2, st({ starved: 1 }), rate, st({ working: 0.95 }), 1)
    belt(g, "ore", "mine", "smelt", "iron-ore", planned, { rate, from: 0, to: 0 })
    const { r } = settle(g)
    return { what: g.nodes.smelt.cause!.what, grow: r.remedies.filter((x) => x.kind === "grow" && x.node === "mine").length, repair: r.remedies.filter((x) => x.kind === "repair").length }
  }
  const trickle = mk(0.4, 5)
  eq(`${trickle.what} ${trickle.grow} ${trickle.repair}`, "undersized 1 0", "a trickle: not a filling belt")
  const none = mk(0, 5)
  eq(`${none.what} ${none.grow} ${none.repair}`, "broken 1 1", "nothing at all: the belt is checked and the producer grows")
  eq(mk(0.4, 2).grow, 0, "planned for what it makes: the belt fills")
})

test("B470: a slow row that runs flat out below what the current design wants grows, though its belt plan is old", () => {
  // bf42 seed 3333, 6-16 h: blue rows of 0.083 and 0.167/s fed the labs over belts laid for 0.03 and 0.15/s, a stage before
  // the design wanted 0.45/s. A 10 s probe saw no pack ("filling") or all that was planned ("fed"): no growth in 10 h.
  const mk = (rate: number, states: StateShares, short: boolean, retiring = false) => {
    const g = newGraph()
    node(g, "blue", "module", "chemical-science-pack", 0.15, states, 0.15, { measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "chemical-science-pack", perSecond: 0.15 }], machines: 4, states } })
    node(g, "labs", "labs", "research-unit", 0.45, st({ working: 0.1, starved: 0.9 }), 0.05, { measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "research-unit", perSecond: 0.05 }], machines: 28, states: st({ working: 0.1, starved: 0.9 }), missing: { "chemical-science-pack": 0.9 } } })
    belt(g, "packs", "blue", "labs", "chemical-science-pack", 0.15, { rate, from: 0, to: 0 })
    const r = reconcile(g, newReconcileState(), { tick: TICK, params: P, isFuel, designShort: (n) => short && n.id === "blue", retiring: (n) => retiring && n.id === "blue" })
    return `${g.nodes.labs.cause?.what} ${r.remedies.map((x) => x.key).join(",")}`
  }
  const busy = st({ working: 1 })
  eq(mk(0, busy, true), "undersized grow:blue", "no pack in the probe")
  eq(mk(0.15, busy, true), "undersized grow:blue", "all the old plan's packs arrive")
  eq(mk(0, busy, true, true), "filling ", "a retiring row is not grown")
  eq(mk(0, busy, false), "filling ", "the design wants no more: as before")
  eq(mk(0.15, busy, false), "fed ", "B367 as before")
  eq(mk(0.15, st({ working: 0.5, idle: 0.5 }), true), "fed ", "a row that does not run flat out is not the limit")
})

test("B447, B563: a module with no feed for an input, reached from a starved consumer, is asked one of the design", () => {
  // sf25 seed 46464, 10.5 h to the end: the copper mine was worked out and its belt went with it; the design ran another
  // smelter, and circuit rows starved on this one's empty belts ("no producer (crew-supplied)", no remedy).
  const mk = (generator: string, consumer: boolean, outside = true) => {
    const g = chain(st({ working: 1 }), 2, st({ starved: 1 }), 0, st({ starved: 1 }), 0)
    g.nodes.smelt.generator = generator
    g.nodes.smelt.capacity.inputs = outside ? [{ item: "iron-ore", perSecond: 2 }] : []
    if (consumer) belt(g, "plates", "smelt", "gears", "iron-plate", 2, { rate: 0, from: 0, to: 0 })
    return settle(g).r.remedies.filter((x) => x.item !== undefined).map((x) => `${x.kind} ${x.node} ${x.item} ${x.key}`).join("; ")
  }
  eq(mk("smelter-column", true), "upkeep smelt iron-ore feed:smelt:iron-ore", "asked, once")
  eq(mk("smelter-column", false), "", "nobody waits for it: left alone")
  // b531randb 1459426: two plastic rows stood without coal to the end after their mine went.
  eq(mk("chem-row", true), "upkeep smelt iron-ore feed:smelt:iron-ore", "any module")
  eq(mk("chem-row", false), "", "any module nobody waits for: left alone")
  // Review: coal is a fuel, and plastic's ingredient. Only the ingredient is measured as missing.
  const coal = (missing: boolean) => {
    const g = chain(st({ working: 1 }), 2, st({ starved: 1 }), 0, st({ starved: 1 }), 0)
    g.nodes.smelt.capacity.inputs = [{ item: "coal", perSecond: 1 }]
    g.nodes.smelt.planned.inputs = [{ item: "coal", perSecond: 1 }]
    g.nodes.smelt.measured!.missing = missing ? { coal: 1 } : {}
    belt(g, "plates", "smelt", "gears", "iron-plate", 2, { rate: 0, from: 0, to: 0 })
    return settle(g).r.remedies.filter((x) => x.item !== undefined).map((x) => x.key).join("; ")
  }
  eq(coal(true), "feed:smelt:coal", "coal it lacks as an ingredient")
  eq(coal(false), "", "coal it burns is B443's")
  eq(mk("assembler-row", true, false), "", "an intermediate made inside the module has no feed to lose")
})

test("D51 (c): nothing arrives while the producer's own buffer chest fills → filling, no repair", () => {
  // advprobe seed 44444: an advanced-circuit block's buffer chest took all 154 circuits it made for ~20 game-min while
  // three repairs re-laid the intact belt to the blue-science module ("makes 0.333/s but none reaches").
  const g = chain(st({ working: 0.97 }), 2, st({ starved: 1 }), 0, st({ working: 0.95 }), 1)
  belt(g, "ore", "mine", "smelt", "iron-ore", 0.2, { rate: 0, from: 0, to: 0 })
  g.nodes.mine.measured!.bufferIn = 1.9
  const { r } = settle(g)
  eq(g.nodes.smelt.cause!.what, "filling", g.nodes.smelt.cause!.why)
  eq(r.remedies.length, 0, "no remedy")
})

test("D87: a trickle into the producer's buffer does not hide a broken route", () => {
  const g = chain(st({ working: 0.97 }), 2, st({ starved: 1 }), 0, st({ working: 0.95 }), 1)
  belt(g, "ore", "mine", "smelt", "iron-ore", 0.2, { rate: 0, from: 0, to: 0 })
  g.nodes.mine.measured!.bufferIn = 0.05
  const { r } = settle(g)
  eq(g.nodes.smelt.cause!.what, "broken", g.nodes.smelt.cause!.why)
  eq(r.remedies.length, 1, "one remedy")
})

test("M7c.8: a trickle too thin for one probe to catch is not 'none reaches' (no repair of an intact route)", () => {
  // fixes-360 seed 11: the labs#2 iron-plate tap got 0.03-0.5/s; 10 s probes saw no plate and re-laid the route 3 times.
  const g = chain(st({ working: 0.97 }), 0.1, st({ starved: 1 }), 0, st({ working: 0.95 }), 1)
  belt(g, "ore", "mine", "smelt", "iron-ore", 0.2, { rate: 0, from: 0, to: 0 })
  const { r } = settle(g)
  eq(r.remedies.filter((x) => x.kind === "repair").length, 0, "no repair")
})

test("broken belt: items pile up at the producer and none arrive → repair the route; the producer is backed up for the same cause", () => {
  const g = chain(st({ working: 0.05, blocked: 0.95 }), 0.1, st({ working: 0.05, starved: 0.95 }), 0.1, st({ working: 0.95 }), 1)
  belt(g, "ore", "mine", "smelt", "iron-ore", 2, { rate: 0, from: 1, to: 0 })
  g.nodes.mine.planned.outputs = [{ item: "iron-ore", perSecond: 2 }]
  const { r } = settle(g)
  eq(g.nodes.mine.status, "backed-up", "outpost backed up")
  eq(g.nodes.smelt.cause!.kind, "edge", g.nodes.smelt.cause!.why)
  eq(g.nodes.smelt.cause!.what, "broken", "broken edge")
  eq(g.nodes.mine.cause!.id, "ore", "the outpost's cause is the same edge")
  eq(r.remedies.length, 1, "one remedy for both symptoms")
  eq(r.remedies[0].kind, "repair", "repair")
  eq(r.remedies[0].edge, "ore", "the ore edge")
})

test("an undersized belt into labs: the edge runs at its capacity → cause at-capacity, no remedy", () => {
  const g = newGraph()
  node(g, "red", "module", "automation-science-pack", 20, st({ working: 0.7, blocked: 0.3 }), 14)
  node(g, "labs", "labs", "research-unit", 20, st({ working: 0.7, starved: 0.3 }), 14, { measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "research-unit", perSecond: 14 }], machines: 20, states: st({ working: 0.7, starved: 0.3 }), missing: { "automation-science-pack": 0.3 } } })
  belt(g, "packs", "red", "labs", "automation-science-pack", 20, { rate: 14.7, from: 1, to: 1, cap: 14.85 })
  const { r } = settle(g)
  eq(g.nodes.labs.status, "starved", "labs starved")
  eq(g.nodes.labs.cause!.kind, "edge", g.nodes.labs.cause!.why)
  eq(g.nodes.labs.cause!.what, "at-capacity", "the belt is full")
  eq(r.remedies.length, 0, "no automatic remedy")
})

test("backed up by an unpowered consumer: the smelter's cause is the gear row's power", () => {
  const g = chain(st({ working: 0.9 }), 2, st({ working: 0.2, blocked: 0.8 }), 0.4, st({ working: 0.1, unpowered: 0.9 }), 0.1)
  belt(g, "ore", "mine", "smelt", "iron-ore", 2, { rate: 0.5, from: 1, to: 1 })
  belt(g, "plates", "smelt", "gears", "iron-plate", 2, { rate: 0.4, from: 1, to: 1 })
  settle(g)
  eq(g.nodes.smelt.status, "backed-up", "smelter backed up")
  eq(g.nodes.smelt.cause!.id, "gears", g.nodes.smelt.cause!.why)
  eq(g.nodes.smelt.cause!.what, "no power node", "gears without power")
})

test("unfuelled: a burner fed by the crew gets upkeep; one with a coal belt is traced to the coal outpost", () => {
  const g = newGraph()
  node(g, "steam-coal", "outpost", "coal", 1, st({ working: 0.1, unfuelled: 0.9 }), 0.1)
  const r1 = settle(g).r
  eq(g.nodes["steam-coal"].status, "unfuelled", "burner drills out of fuel")
  eq(r1.remedies[0].kind, "upkeep", "the crew refuels")
  const g2 = chain(st({ working: 0.9 }), 2, st({ working: 0.2, unfuelled: 0.8 }), 0.4, st({ working: 0.95 }), 1)
  node(g2, "coal", "outpost", "coal", 0.5, st({ working: 0.98 }), 0.5)
  belt(g2, "fuel", "coal", "smelt", "coal", 0.5, { rate: 0.5, from: 0, to: 0 })
  const r2 = settle(g2).r
  eq(g2.nodes.smelt.status, "unfuelled", "smelter unfuelled")
  eq(g2.nodes.smelt.cause!.id, "coal", g2.nodes.smelt.cause!.why)
  eq(r2.remedies[0].kind, "grow", "grow the coal outpost")
})

test("hysteresis: a known status changes only after `confirm` evaluations; warm-up keeps new nodes unknown", () => {
  const g = newGraph()
  const n = node(g, "a", "module", "x", 1, st({ working: 1 }), 1)
  const s = newReconcileState()
  reconcile(g, s, { tick: TICK, params: P, isFuel })
  eq(n.status, "ok", "first status at once")
  n.measured!.states = st({ working: 0.2, starved: 0.8 })
  n.measured!.outputs = [{ item: "x", perSecond: 0.2 }]
  reconcile(g, s, { tick: TICK, params: P, isFuel })
  eq(n.status, "ok", "1st evaluation")
  reconcile(g, s, { tick: TICK, params: P, isFuel })
  eq(n.status, "ok", "2nd")
  reconcile(g, s, { tick: TICK, params: P, isFuel })
  eq(n.status, "starved", "3rd: changed")
  // A one-off good sample doesn't flip it back.
  n.measured!.states = st({ working: 1 })
  n.measured!.outputs = [{ item: "x", perSecond: 1 }]
  reconcile(g, s, { tick: TICK, params: P, isFuel })
  n.measured!.states = st({ working: 0.2, starved: 0.8 })
  n.measured!.outputs = [{ item: "x", perSecond: 0.2 }]
  reconcile(g, s, { tick: TICK, params: P, isFuel })
  eq(n.status, "starved", "no flip-flop")
  const young = node(g, "b", "module", "x", 1, st({ working: 0, starved: 1 }), 0, { builtTick: TICK - 10 })
  reconcile(g, s, { tick: TICK, params: P, isFuel })
  eq(young.status, "unknown", "warming up")
})

test("a feeder being grown (the steam block gaining boilers) keeps its consumers classified (M5b soak finding)", () => {
  const g = newGraph()
  const pw = node(g, "pw", "power", "electricity", 1e6, st({ working: 1 }), 5e5, { builtTick: 0 })
  const a = node(g, "a", "module", "x", 1, st({ working: 1 }), 1)
  addEdge(g, { id: "p", role: "p", kind: "power", item: "electricity", from: moduleId("pw"), to: moduleId("a"), plannedRate: 1e5, physical: [] })
  pw.lifecycle = "building"
  settle(g)
  eq(a.status, "ok", "the consumer is still classified")
  eq(pw.status, "unknown", "the growing node itself is not")
  const b = node(g, "b", "module", "y", 1, st({ working: 1 }), 1)
  const c = node(g, "c", "module", "z", 1, st({ working: 1 }), 1, { lifecycle: "building" })
  c.builtTick = undefined
  belt(g, "cb", "c", "b", "z", 1)
  settle(g)
  eq(b.status, "unknown", "a feeder never built yet: wait")
})

test("remedy limits: at most maxRemedies per root cause, cooldown between them", () => {
  const g = chain(st({ working: 0.97 }), 1, st({ working: 0.5, starved: 0.5 }), 1, st({ working: 0.95 }), 1)
  belt(g, "ore", "mine", "smelt", "iron-ore", 2, { rate: 1, from: 0, to: 0 })
  const s = newReconcileState()
  const at = (tick: number) => {
    for (const e of [g.edges.ore]) e.measuredTick = tick
    return reconcile(g, s, { tick, params: P, isFuel }).remedies
  }
  const r1 = at(TICK)
  eq(r1.length, 1, "first")
  recordRemedy(s, r1[0], TICK, "started")
  eq(at(TICK + 10).length, 0, "cooldown")
  const r2 = at(TICK + P.cooldownTicks)
  eq(r2.length, 1, "after the cooldown")
  recordRemedy(s, r2[0], TICK + P.cooldownTicks, "started")
  eq(at(TICK + 3 * P.cooldownTicks).length, 0, "limit reached")
  ok(s.log.length === 2, "logged")
})

test("B312: a used-up root cause gets its remedies back forgetTicks after the last one, not before", () => {
  const g = chain(st({ working: 0.97 }), 1, st({ working: 0.5, starved: 0.5 }), 1, st({ working: 0.95 }), 1)
  belt(g, "ore", "mine", "smelt", "iron-ore", 2, { rate: 1, from: 0, to: 0 })
  const s = newReconcileState()
  const forget = 10 * P.cooldownTicks
  const params = { ...P, forgetTicks: forget }
  const at = (tick: number) => {
    for (const e of [g.edges.ore]) e.measuredTick = tick
    return reconcile(g, s, { tick, params, isFuel }).remedies
  }
  let tick = TICK
  for (let i = 0; i < P.maxRemedies; i++) {
    const r = at(tick)
    eq(r.length, 1, `try ${i + 1}`)
    recordRemedy(s, r[0], tick, "started")
    tick += P.cooldownTicks
  }
  const last = tick - P.cooldownTicks
  eq(at(last + forget - 1).length, 0, "used up until forgetTicks have passed")
  eq(at(last + forget).length, 1, "back after forgetTicks")
  // Without forgetTicks a used-up history stays used up.
  const kept = newReconcileState()
  const first = reconcile(g, kept, { tick: TICK, params: P, isFuel }).remedies[0]
  for (let i = 0; i < P.maxRemedies; i++) recordRemedy(kept, first, TICK, "started")
  eq(reconcile(g, kept, { tick: TICK + 1000 * forget, params: P, isFuel }).remedies.length, 0, "forgetTicks unset: never")
})

test("B253: a deferred remedy starts its cooldown but does not use up its tries", () => {
  const g = chain(st({ working: 0.97 }), 1, st({ working: 0.5, starved: 0.5 }), 1, st({ working: 0.95 }), 1)
  belt(g, "ore", "mine", "smelt", "iron-ore", 2, { rate: 1, from: 0, to: 0 })
  const s = newReconcileState()
  const at = (tick: number) => {
    for (const e of [g.edges.ore]) e.measuredTick = tick
    return reconcile(g, s, { tick, params: P, isFuel }).remedies
  }
  let tick = TICK
  for (let i = 0; i < P.maxRemedies + 2; i++) {
    const r = at(tick)
    eq(r.length, 1, `deferral ${i + 1} may act`)
    recordRemedy(s, r[0], tick, "rerouted after the current plan", false)
    eq(at(tick + 10).length, 0, "cooldown after a deferral")
    tick += P.cooldownTicks
  }
  const r = at(tick)
  eq(r.length, 1, "the real try still may act")
})

test("B102: a root cause whose node recovered starts a new history (its remedies can act again when it fails later)", () => {
  // Sweep 628fa29 seed 1264816: cluster 2's ore belt used up its repairs at ~90 min (nothing missing then); it worked from
  // ~125 min, lost a belt at ~150 min, and was never repaired again (300 game-min).
  const g = chain(st({ working: 0.97 }), 1, st({ working: 0.5, starved: 0.5 }), 1, st({ working: 0.95 }), 1)
  belt(g, "ore", "mine", "smelt", "iron-ore", 2, { rate: 1, from: 0, to: 0 })
  const s = newReconcileState()
  const at = (tick: number) => {
    g.edges.ore.measuredTick = tick
    for (const id of g.nodeOrder) if (g.nodes[id].measured !== undefined) g.nodes[id].measured!.tick = tick
    return reconcile(g, s, { tick, params: P, isFuel }).remedies
  }
  let t = TICK
  for (let i = 0; i < P.maxRemedies; i++) {
    const r = at(t)
    eq(r.length, 1, `remedy ${i + 1}`)
    recordRemedy(s, r[0], t, "nothing missing")
    t += P.cooldownTicks
  }
  eq(at(t).length, 0, "the limit is reached")
  // The smelter recovers (confirmed ok) ...
  const smelt = g.nodes.smelt
  const starved = smelt.measured!.states
  smelt.measured!.states = st({ working: 0.95 })
  smelt.measured!.missing = {}
  for (let i = 0; i < P.confirm; i++) at((t += 60))
  eq(smelt.status, "ok", "the smelter is ok again")
  // ... and fails again later: a new episode.
  smelt.measured!.states = starved
  smelt.measured!.missing = { "iron-ore": 0.8 }
  let again = 0
  for (let i = 0; i < P.confirm + 1; i++) again += at((t += P.cooldownTicks)).length
  ok(again > 0, "its repair can act again")
})

test("B103: a node's plan is at least what its belts are planned to carry (a shared smelter planned for one consumer)", () => {
  // 1264816 (B102 replay): cluster 1's iron smelter kept its first plan (0.37/s) while its belts were planned for 3.4/s;
  // making 0.63/s it was "ok", so the starved labs behind it got no remedy (science held at ~27/min of 30).
  const g = newGraph()
  node(g, "smelt", "module", "iron-plate", 0.37, st({ working: 0.17, starved: 0.83 }), 0.63, {
    measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "iron-plate", perSecond: 0.63 }], machines: 12, states: st({ working: 0.17, starved: 0.83 }), missing: { "iron-ore": 0.83 } },
  })
  node(g, "a", "module", "x", 1, st({ working: 1 }), 1)
  node(g, "b", "module", "y", 1, st({ working: 1 }), 1)
  belt(g, "ea", "smelt", "a", "iron-plate", 1.9)
  belt(g, "eb", "smelt", "b", "iron-plate", 1.5)
  settle(g, 2)
  eq(g.nodes.smelt.status, "starved", `starved against its belts' plan: ${g.nodes.smelt.statusReason}`)
})

test("B105: a passive verdict on one feed does not hide another feed of the same item that has a cause to act on", () => {
  // 1264816 (B104 replay): cluster 1's smelter took ore from three mines into one port; the trace stopped at the first
  // ("below plan", no remedy) and never reached the second, backed up 71% ("broken": repair).
  const g = newGraph()
  node(g, "m1", "outpost", "iron-ore", 0.37, st({ working: 0.8 }), 0.3)
  node(g, "m2", "outpost", "iron-ore", 1, st({ working: 0.29, blocked: 0.71 }), 0.29)
  node(g, "smelt", "module", "iron-plate", 3.4, st({ working: 0.17, starved: 0.83 }), 0.63, {
    measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "iron-plate", perSecond: 0.63 }], machines: 12, states: st({ working: 0.17, starved: 0.83 }), missing: { "iron-ore": 0.83 } },
  })
  belt(g, "a", "m1", "smelt", "iron-ore", 1.4, { rate: 0.6, from: 0, to: 0 })
  belt(g, "b", "m2", "smelt", "iron-ore", 2, { rate: 0.6, from: 0, to: 0 })
  const { r } = settle(g, 2)
  eq(g.nodes.m2.status, "backed-up", "the second mine is backed up")
  ok(r.remedies.some((x) => x.kind === "repair"), `the shared port is repaired: ${g.nodes.smelt.cause?.why} | ${r.remedies.map((x) => `${x.kind}:${x.edge ?? x.node}`).join(",")}`)
})

test("B11 / D49: hand-fed labs before automated science are expected (no cause, no remedy); everything else is still checked", () => {
  const automated: Record<string, boolean> = {}
  const crewSupplied = (n: LogicalNode, item: string): boolean => n.kind === "labs" && !automated[item]
  const g = newGraph()
  // Labs starved of red packs, nothing in the graph makes them yet (the crew hand-feeds them).
  const labs = node(g, "labs", "labs", "research-unit", 0.2, st({ working: 0.3, starved: 0.7 }), 0.06, {
    planned: { inputs: [{ item: "automation-science-pack", perSecond: 0.2 }], outputs: [{ item: "research-unit", perSecond: 0.2 }] },
    measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "research-unit", perSecond: 0.06 }], machines: 4, states: st({ working: 0.3, starved: 0.7 }), missing: { "automation-science-pack": 0.7 } },
  })
  // An unrelated starved node next to it: still reported, traced and remedied.
  const ch = chain(st({ working: 0.97 }), 1, st({ working: 0.5, starved: 0.5 }), 1, st({ working: 0.95 }), 1)
  for (const id of ch.nodeOrder) addNode(g, ch.nodes[id])
  belt(g, "ore", "mine", "smelt", "iron-ore", 2, { rate: 1, from: 0, to: 0 })
  const s = newReconcileState()
  const r = reconcile(g, s, { tick: TICK, params: P, isFuel, crewSupplied })
  eq(labs.status, "expected", "hand-fed labs are expected")
  eq(labs.cause, undefined, "no root cause")
  eq(g.nodes.smelt.status, "starved", "the smelter is still checked from the start")
  eq(r.remedies.length, 1, "one remedy, for the outpost")
  eq(r.remedies[0].node, "mine", "grow the outpost")
  // Without the predicate (M5b behaviour) the labs were starved with an external cause.
  const g2 = newGraph()
  const labs2 = node(g2, "labs", "labs", "research-unit", 0.2, st({ working: 0.3, starved: 0.7 }), 0.06, { measured: labs.measured })
  reconcile(g2, newReconcileState(), { tick: TICK, params: P, isFuel })
  eq(labs2.status, "starved", "without crew supply the labs starve")
  eq(labs2.cause!.kind, "external", "crew-supplied cause")
  // Once the pack is automated, a starved lab is a problem again (after hysteresis).
  automated["automation-science-pack"] = true
  for (let i = 0; i < P.confirm; i++) reconcile(g, s, { tick: TICK, params: P, isFuel, crewSupplied })
  eq(labs.status, "starved", "automated pack: starved again")
  // Labs short of an automated pack and a hand-fed one: not expected (the automated one is a problem).
  automated["automation-science-pack"] = false
  labs.measured!.missing = { "automation-science-pack": 0.3, "logistic-science-pack": 0.4 }
  automated["logistic-science-pack"] = true
  for (let i = 0; i < P.confirm; i++) reconcile(g, s, { tick: TICK, params: P, isFuel, crewSupplied })
  eq(labs.status, "starved", "a mixed shortage is still starved")
})

test("a stale edge asks for a probe instead of acting", () => {
  const g = chain(st({ working: 0.97 }), 1, st({ working: 0.5, starved: 0.5 }), 1, st({ working: 0.95 }), 1)
  belt(g, "ore", "mine", "smelt", "iron-ore", 2)
  const { r } = settle(g)
  eq(g.nodes.smelt.cause!.kind, "measuring", "measuring")
  eq(r.probe[0], "ore", "probe the ore edge")
  eq(r.remedies.length, 0, "no remedy yet")
})


test("B60 group remedy: a shared trunk at capacity asks for a parallel provider, not for one producer to grow", () => {
  const g = newGraph()
  const busy = st({ working: 1 })
  node(g, "p", "module", "iron-plate", 10, busy, 10)
  // Two consumers of the same provider; the first one's belt is at capacity.
  for (const c of ["a", "b"]) {
    node(g, c, "module", "gears", 2, st({ starved: 1 }), 0, {
      measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "gears", perSecond: 0 }], machines: 4, states: st({ starved: 1 }), missing: { "iron-plate": 1 } },
    })
  }
  belt(g, "pa", "p", "a", "iron-plate", 20, { rate: 14, from: 0, to: 0.1, cap: 15 })
  belt(g, "pb", "p", "b", "iron-plate", 20, { rate: 10, from: 0, to: 0.1, cap: 15 })
  const { r } = settle(g, 3)
  eq(r.remedies.length, 1, "one remedy")
  eq(r.remedies[0].kind, "parallel", "a shared trunk gets a parallel provider")
  eq(r.remedies[0].node, "p", "the shared provider")
})

test("B87: a module short of its own intermediate is traced through its belt inputs, not called crew-supplied", () => {
  // Soak vps-a06-r5387208: the red line (gears made inside the module) measured "missing gears" most. No edge carries
  // gears, so the trace stopped at "no producer (crew-supplied)" and never looked at its iron belt, where nothing
  // arrived while the smelter made 1.27/s: no remedy for 200 game-min.
  const g = newGraph()
  node(g, "smelt", "module", "iron-plate", 1, st({ working: 1 }), 1.27)
  node(g, "red", "module", "automation-science-pack", 0.2, st({ starved: 1 }), 0, {
    measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "automation-science-pack", perSecond: 0 }], machines: 3, states: st({ starved: 1 }), missing: { "iron-gear-wheel": 0.67, "iron-plate": 0.33 } },
  })
  belt(g, "plates", "smelt", "red", "iron-plate", 0.37, { rate: 0, from: 0, to: 0 })
  const { r } = settle(g)
  eq(g.nodes.red.cause!.what, "broken", g.nodes.red.cause!.why)
  eq(r.remedies.length, 1, "one remedy")
  eq(r.remedies[0].edge, "plates", "repair the silent plate belt")
  // Short of only an item no edge carries: still the external cause (hand-fed inputs keep their meaning).
  g.nodes.red.measured!.missing = { "iron-gear-wheel": 1 }
  const g2 = newGraph()
  node(g2, "red", "module", "automation-science-pack", 0.2, st({ starved: 1 }), 0, { measured: g.nodes.red.measured })
  settle(g2)
  eq(g2.nodes.red.cause!.kind, "external", "nothing else to trace")
})

test("B96: a shared producer's other belts carry the rest of its output: not 'filling', the producer flat out grows", () => {
  // Sweep 3e1c4d7 seed 1264816: the iron smelter made 0.633/s for three consumers; 0.3/s reached the green assembler, the
  // rest the others. Every evaluation called the green belt "filling" (0.3 < 0.75 x 0.633): no remedy for 300 game-min.
  const g = newGraph()
  node(g, "smelt", "module", "iron-plate", 0.6, st({ working: 0.97 }), 0.633)
  node(g, "green", "module", "logistic-science-pack", 0.2, st({ working: 0.3, starved: 0.7 }), 0.06, {
    measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "logistic-science-pack", perSecond: 0.06 }], machines: 2, states: st({ working: 0.3, starved: 0.7 }), missing: { "iron-plate": 0.7 } },
  })
  node(g, "red", "module", "automation-science-pack", 0.2, st({ working: 0.95 }), 0.2)
  belt(g, "to-green", "smelt", "green", "iron-plate", 0.5, { rate: 0.3, from: 0, to: 0 })
  belt(g, "to-red", "smelt", "red", "iron-plate", 0.4, { rate: 0.333, from: 0, to: 0 })
  const { r } = settle(g)
  ok(g.nodes.green.cause!.what !== "filling", `not filling: ${g.nodes.green.cause!.what} (${g.nodes.green.cause!.why})`)
  eq(g.nodes.green.cause!.what, "undersized", g.nodes.green.cause!.why)
  eq(r.remedies.length > 0 && r.remedies[0].kind === "grow" && r.remedies[0].node === "smelt", true, "grow the shared smelter")
})

test("B395: a steam block whose electric coal mine it powers is dark: an undersized mine grows; a big enough one waits for hand-fuelling", () => {
  // rx8 seed 2229258 (7.5-16 h): power n1 unfuelled; its coal came from n6 (worked out, retiring) and n57 (1/s built,
  // 3.17/s planned for n1), whose drills n1 powers. Every trace ran n1 -> n57 -> n1 and stopped at "cycle or depth limit".
  const build = (n57cap: number) => {
    const g = newGraph()
    node(g, "power", "power", "electricity", 1e7, st({ starved: 0.67, unfuelled: 0.33 }), 0)
    node(g, "coal-old", "outpost", "coal", 0.24, st({ starved: 0.78, unpowered: 0.22 }), 0, {
      measured: { tick: TICK, window: 3600, inputs: [], outputs: [{ item: "coal", perSecond: 0 }], machines: 9, states: st({ starved: 0.78, unpowered: 0.22 }), missing: { depleted: 0.78 }, estimated: true },
    })
    node(g, "coal-new", "outpost", "coal", 3.17, st({ unpowered: 1 }), 0, { capacity: { inputs: [], outputs: [{ item: "coal", perSecond: n57cap }] } })
    belt(g, "old>power", "coal-old", "power", "coal", 0.24, { rate: 0, from: 0, to: 0 })
    belt(g, "new>power", "coal-new", "power", "coal", 3.17, { rate: 0, from: 0, to: 0 })
    addEdge(g, { id: "p-old", role: "p-old", kind: "power", item: "electricity", from: moduleId("power"), to: moduleId("coal-old"), plannedRate: 1e5, physical: [] })
    addEdge(g, { id: "p-new", role: "p-new", kind: "power", item: "electricity", from: moduleId("power"), to: moduleId("coal-new"), plannedRate: 1e5, physical: [] })
    return g
  }
  const g = build(1)
  const s = newReconcileState()
  const r = reconcile(g, s, { tick: TICK, params: P, isFuel, retiring: (n) => n.id === "coal-old" })
  eq(g.nodes.power.status, "unfuelled", "the steam block is unfuelled")
  eq(g.nodes["coal-new"].status, "unpowered", "its coal mine is unpowered")
  eq(g.nodes.power.cause!.what, "undersized", g.nodes.power.cause!.why)
  eq(g.nodes.power.cause!.id, "coal-new", "the undersized mine is the cause")
  eq(g.nodes["coal-new"].cause!.what, "undersized", `traced from the mine too: ${g.nodes["coal-new"].cause!.why}`)
  ok(r.remedies.some((x) => x.kind === "grow" && x.node === "coal-new"), "grow the mine")
  const g2 = build(4)
  const r2 = reconcile(g2, newReconcileState(), { tick: TICK, params: P, isFuel, retiring: (n) => n.id === "coal-old" })
  eq(g2.nodes.power.cause!.what, "power spiral", g2.nodes.power.cause!.why)
  ok(r2.remedies.some((x) => x.kind === "upkeep" && x.node === "power"), "the crew refuels the boilers")
  ok(!r2.remedies.some((x) => x.kind === "grow"), "a big enough mine is not grown")
})

run("reconcile")
