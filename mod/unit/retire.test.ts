import { eq, ok, run, test } from "./harness"
import { hasOpenPort, beginRetire, mineDrainRate, mineShortIn, pruneRetiring, replacement, RetireFeed, RetireRecord, shouldRebuild, shouldRetire, smallHeirs, stillMakes, takeOver } from "../src/strategy/retire"

// T1: D76 retirement (replaces goalpost 1's verified handover). A retiring provider keeps producing until its drills run
// dry or every consumer port it feeds is also fed by a built provider that did not feed that port when it began.

function feed(role: string, port: string, built = true): RetireFeed {
  return { role, port, built }
}

test("retire: a role is marked once and keeps its first reason and the feeds it already had", () => {
  const records: Record<string, RetireRecord> = {}
  const feeds = [feed("coal>power", "power.in-fuel"), feed("coal>power~2", "power.in-fuel"), feed("coal>mall", "mall.in-coal")]
  eq(beginRetire(records, "coal>power", "n27", 100, "worked out", feeds), true)
  eq(beginRetire(records, "coal>power", "n27", 900, "second reason", []), false)
  eq(records["coal>power"].since, 100)
  eq(records["coal>power"].why, "worked out")
  eq(records["coal>power"].had.join(","), "coal>power~2@power.in-fuel", "only feeds into its own ports")
})

test("retire: a provider that already fed its port when retirement began is not its replacement", () => {
  const records: Record<string, RetireRecord> = {}
  const feeds = [feed("coal>power", "power.in-fuel"), feed("coal>power~2", "power.in-fuel")]
  beginRetire(records, "coal>power", "n27", 100, "low", feeds)
  const r = records["coal>power"]
  eq(replacement(r, feeds), undefined)
  // The design's replacement (`~3`) is planned, not built: still waiting.
  eq(shouldRetire(r, false, [...feeds, feed("coal>power~3", "power.in-fuel", false)]), false)
  eq(replacement(r, [...feeds, feed("coal>power~3", "power.in-fuel")]), "coal>power~3")
})

test("retire: every port it feeds must be covered; dry drills retire it at once", () => {
  const records: Record<string, RetireRecord> = {}
  const feeds = [feed("ore", "smelt.in-ore"), feed("ore", "mall.in-ore")]
  beginRetire(records, "ore", "n5", 0, "lead", feeds)
  const r = records["ore"]
  eq(shouldRetire(r, false, [...feeds, feed("ore~2", "smelt.in-ore")]), false, "one port still waits")
  eq(shouldRetire(r, false, [...feeds, feed("ore~2", "smelt.in-ore"), feed("ore~3", "mall.in-ore")]), true)
  eq(shouldRetire(r, true, feeds), true, "dry")
  // A burner outpost whose replacement can never be built keeps producing (no time limit).
  eq(shouldRetire(r, false, feeds), false)
  eq(replacement(r, []), "", "it feeds nothing any more")
})

test("retire: a new provider of the same family feeding other consumers is not a replacement (fixed seed 222)", () => {
  // The family's first mine fed the first smelter; `~2` fed the parallel smelter. A new first-family mine for the
  // first smelter must not retire `~2`, whose smelter would starve.
  const records: Record<string, RetireRecord> = {}
  const feeds = [feed("ore>plate", "n15.in-ore"), feed("ore>plate~2", "n29.in-ore")]
  beginRetire(records, "ore>plate~2", "n25", 0, "lead", feeds)
  eq(shouldRetire(records["ore>plate~2"], false, [...feeds, feed("ore>plate~3", "n15.in-ore")]), false)
})

test("retire: records of roles gone from the graph are dropped", () => {
  const records: Record<string, RetireRecord> = {}
  beginRetire(records, "a", "n1", 0, "x", [])
  beginRetire(records, "b", "n2", 0, "y", [])
  eq(pruneRetiring(records, ["b"]).join(","), "a")
  eq(records.a, undefined)
  eq(pruneRetiring(records, []).join(","), "b")
  eq(pruneRetiring(records, []).length, 0)
})

test("B259: a depleting provider whose every port takes no merge goes without waiting", () => {
  const records: Record<string, RetireRecord> = {}
  const two = [feed("ore>plate", "n2.in-ore"), feed("ore>plate", "n3.in-ore")]
  beginRetire(records, "ore>plate", "n1", 0, "runs out", two, true)
  const burner = [feed("burner", "n2.in-ore")]
  beginRetire(records, "burner", "n9", 0, "electric drills", burner)
  const r = records["ore>plate"]
  eq(replacement(r, two), undefined, "without the constraint its ports wait")
  eq(replacement(r, two, { "n2.in-ore": true, "n3.in-ore": true }), "", "every port sealed: it goes now")
  eq(replacement(r, two, { "n2.in-ore": true }), undefined, "an open port without a new feed waits, and so does the sealed one")
  // B486 (ll73 seed 6752307).
  const fed = [...two, feed("ore~2", "n3.in-ore")]
  eq(replacement(r, fed, { "n2.in-ore": true }), "", "the open port is fed again: it goes, so the sealed one can be fed")
  eq(replacement(r, [...two, feed("ore~2", "n3.in-ore", false)], { "n2.in-ore": true }), undefined, "its new feed still being built")
  r.depleting = undefined
  eq(replacement(r, fed, { "n2.in-ore": true }), undefined, "not while it still mines well")
  r.depleting = true
  eq(replacement(records.burner, burner, { "n2.in-ore": true }), undefined, "a provider retired for a better one keeps producing")
})

test("D103: only a built short module without expansion and with a larger size rebuilds", () => {
  eq(shouldRebuild("module", true, false, false, 20, 26, 80), true)
  eq(shouldRebuild("module", true, true, false, 20, 26, 80), false, "expansion unit even at its cap")
  eq(shouldRebuild("module", true, false, false, 80, 90, 80), false, "largest generator size")
  eq(shouldRebuild("module", true, false, true, 20, 26, 80), false, "already retiring")
  eq(shouldRebuild("module", false, false, false, 20, 26, 80), false, "still building")
  eq(shouldRebuild("outpost", true, false, false, 20, 26, 80), false, "outposts use B60")
  eq(shouldRebuild("module", true, false, false, 20, 26, 80, 26), false, "same failed need")
  eq(shouldRebuild("module", true, false, false, 20, 25, 80, 26), false, "lower need")
  eq(shouldRebuild("module", true, false, false, 20, 27, 80, 26), true, "need grew")
})

test("D103: only the designated built successor counts on every port", () => {
  const records: Record<string, RetireRecord> = {}
  const feeds = [feed("oil", "plastic.in"), feed("oil", "sulfur.in")]
  beginRetire(records, "oil", "n1", 0, "D103 rebuilt larger", feeds)
  const r = records.oil
  r.rebuild = { role: "oil~2", generator: "oil-complex", item: "petroleum-gas", need: 30, demands: [] }
  eq(shouldRetire(r, true, feeds), false, "no mine anchor cannot make a D103 module dry")
  eq(replacement(r, [...feeds, feed("oil~2", "plastic.in"), feed("oil~3", "sulfur.in")]), undefined)
  eq(replacement(r, [...feeds, feed("oil~2", "plastic.in"), feed("oil~2", "sulfur.in")]), "oil~2")
})

test("retire: a mine drains its patch at what its drills mine, not at its planned belt rate (fx7 222 n115)", () => {
  const sevenDrills = [0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5]
  eq(mineDrainRate(14.66, sevenDrills), 3.5, "7 electric drills on iron cap the 14.66/s planned")
  eq(mineDrainRate(2, sevenDrills), 2, "consumers taking less than the drills mine")
  eq(mineDrainRate(0, sevenDrills), 3.5, "no belt rate: the drills")
  eq(mineDrainRate(5, []), 5, "no drill on ore read: the planned rate")
  eq(mineDrainRate(2.4, sevenDrills, 0.2), 2, "consumers taking 2.4 items/s with +20% mining productivity drain 2 ore/s")
  eq(mineDrainRate(14.66, sevenDrills, 0.2), 3.5, "productivity never lifts the drain above what the drills mine")
})

test("retire: a mine falls short when its first drills run dry, not when its last ore is gone (P68 b)", () => {
  const drill = (ore: number) => ({ ore, rate: 0.5 })
  // Ten drills, 5/s; two have 600 ore (20 min), the rest 6000 (200 min).
  const mine = [drill(600), drill(600), ...[1, 2, 3, 4, 5, 6, 7, 8].map(() => drill(6000))]
  eq(mineShortIn(mine, 5, 0, 0.1) / 60, 20, "all of it needed: short when the poor drills stop")
  eq(mineShortIn(mine, 4, 0, 0.1) / 60, 205, "80% needed: the eight good drills cover it to the end, the drills took turns before")
  eq(mineShortIn(mine, 20, 0, 0.1) / 60, 20, "more than it ever made counts as its full output")
  eq(mineShortIn([drill(0), ...mine.slice(1)], 5, 0, 0.1) / 60, 20, "one of ten dry is within the slack")
  eq(mineShortIn([drill(0), drill(0), ...mine.slice(2)], 5, 0, 0.1), 0, "two of ten dry: short now")
  eq(mineShortIn(mine, 6, 0.2, 0.1) / 60, 20, "productivity raises output, not how long the ore lasts at full speed")
  eq(mineShortIn([], 5, 0, 0.1), math.huge, "no drills")
})

test("P92: connected replacements take over only what they can make together, less what they took over before", () => {
  const records: Record<string, RetireRecord> = {}
  const feeds = [feed("ore~6", "a.in"), feed("ore~6", "b.in"), feed("old", "b.in")]
  beginRetire(records, "ore~6", "n147", 100, "falls short", feeds)
  const r = records["ore~6"]
  const now = [...feeds, feed("ore/3~2", "a.in"), feed("ore/3~2", "b.in")]
  eq(replacement(r, now), "ore/3~2", "connected to every port")
  eq(takeOver(r, now, 8, { "ore/3~2": 4, old: 20 }, {}), undefined, "4/s cannot replace 8/s, and the port's old feed does not count")
  eq(takeOver(r, now, 2, { "ore/3~2": 4 }, {})?.["ore/3~2"], 2)
  eq(takeOver(r, now, 3, { "ore/3~2": 4 }, { "ore/3~2": 2 }), undefined, "2 of its 4 are taken")
  const two = takeOver(r, [...now, feed("ore~11", "b.in")], 8, { "ore/3~2": 4, "ore~11": 10 }, {})
  eq(two?.["ore/3~2"], 4)
  eq(two?.["ore~11"], 4, "two replacements together")
  eq(takeOver(r, [...now, feed("ore~11", "b.in", false)], 8, { "ore/3~2": 4, "ore~11": 10 }, {}), undefined, "one still being built does not count")
  ok(takeOver(r, now, 0, {}, {}) !== undefined, "a mine that makes nothing goes")
  // B543 (c1keptfix seed 98765, 3.92 h): the 1/s mine ran flat out for others and counted as 1/s free.
  eq(takeOver(r, now, 1, { "ore/3~2": 1 }, {}, { "ore/3~2": 1 }), undefined, "what it makes for others is not free")
  eq(takeOver(r, now, 1, { "ore/3~2": 4 }, {}, { "ore/3~2": 3 })?.["ore/3~2"], 1, "the rest is")
  eq(takeOver(r, now, 1, { "ore/3~2": 4 }, { "ore/3~2": 2 }, { "ore/3~2": 3 })?.["ore/3~2"], 1, "what it took over is in what it makes: not counted twice")
})

test("B543: a retiring mine is judged by its best reading, less its dry drills", () => {
  eq(stillMakes(3.5, 5, 0.1), 3.5, "a standing belt does not make it worthless")
  eq(stillMakes(4.5, 5, 0.8) < 1.01, true, "eight of ten drills dry: 1/s is all it can make")
  eq(stillMakes(0, 5, 0), 0, "it never made anything")
})

test("B489 (pp76rand seed 6752307): a mine freed for its sealed ports first needs its open ports' new feeds to match it", () => {
  const records: Record<string, RetireRecord> = {}
  const feeds = [feed("ore", "a.in"), feed("ore", "b.in"), feed("ore", "c.in")]
  beginRetire(records, "ore", "n17", 0, "falls short", feeds, true)
  const r = records.ore
  const sealed = { "b.in": true, "c.in": true }
  const now = [...feeds, feed("ore~3", "a.in")]
  eq(replacement(r, now, sealed), "", "B486: free to go")
  ok(hasOpenPort(r, now, sealed))
  eq(takeOver(r, now, 6.5, { "ore~3": 2 }, {}), undefined, "6.5/s against 2/s: it stays")
  eq(takeOver(r, now, 1.5, { "ore~3": 2 }, {})?.["ore~3"], 1.5, "nearly dry: it goes")
  ok(!hasOpenPort(r, feeds, { "a.in": true, ...sealed }), "only sealed ports: B259 decides")
})

test("B511: mines that together spare less than half of what the one-feed ports need are too small (ch10fix seed 98765)", () => {
  const node = (need: number, makes: number): unknown => ({ capacity: { inputs: [{ item: "copper-ore", perSecond: need }], outputs: [{ item: "copper-ore", perSecond: makes }] } })
  const edge = (from: string, to: string, rate: number): unknown => ({ from, to, toPort: "in-ore", item: "copper-ore", plannedRate: rate })
  const g = (makes: number, owes: number): never => ({
    nodes: { old: node(0, 1), heir: node(0, makes), second: node(0, 3), smelt: node(7.5, 0), other: node(2, 0) },
    nodeOrder: ["old", "heir", "second", "smelt", "other"],
    edges: { a: edge("old", "smelt", 1), b: edge("heir", "smelt", 1), c: edge("heir", "other", owes) },
    edgeOrder: ["a", "b", "c"],
  }) as never
  const port = [{ module: "smelt", port: "in-ore" }]
  eq(smallHeirs(g(1, 1), "old", ["heir"], port), true, "nothing to spare for 7.5/s")
  eq(smallHeirs(g(8, 0.5), "old", ["heir"], port), false, "7.5/s to spare")
  eq(smallHeirs(g(1, 1), "old", ["heir", "second"], port), true, "3/s together")
  eq(smallHeirs(g(1, 0), "old", ["heir", "second"], port), false, "4/s together: over half")
  eq(smallHeirs(g(1, 1), "old", ["nobody"], port), false, "unknown: as before")
  eq(smallHeirs(g(1, 0), "old", ["heir", "second"], [...port, { module: "smelt", port: "in-ore-2" }]), false, "two ports of one consumer: its need counts once")
})

run("retire")
