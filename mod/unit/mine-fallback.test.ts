// B393 (fx8 seed 222 g104/g107): a mine that no known patch holds at its designed size falls back to smaller mines
// (user direction in-session 2026-12-18: "393, can fall back to multiple mines that merge together").

import { miningOutpost } from "../src/modules/generators"
import { asciiTerrain, TerrainView } from "../src/planner/grid"
import { newLayout } from "../src/planner/layout"
import { deadKey, freeOrePatches, freePatchRate, placeNow } from "../src/planner/placement"
import { LayoutPolicy, selectPolicy } from "../src/planner/policy"
import { mineFallbackParams } from "../src/strategy/design"
import { eq, ok, run, test } from "./harness"
import { vanillaFacts as F } from "./vanilla-facts"

function policy(): LayoutPolicy {
  return selectPolicy("early-compact", {})
}

function field(w: number, h: number): string[] {
  const rows: string[] = []
  for (let y = 0; y < h; y++) rows.push(string.rep(".", w))
  return rows
}

/** Iron in the rectangle x1..x2, y1..y2 (inclusive). */
function ore(rows: string[], x1: number, y1: number, x2: number, y2: number): void {
  for (let y = y1; y <= y2; y++) rows[y] = rows[y].substring(0, x1) + string.rep("i", x2 - x1 + 1) + rows[y].substring(x2 + 1)
}

const mine = (rows: number, sides = 2) => miningOutpost(F, { resource: "iron-ore", rows, sides })

test("B393: mineFallbackParams lists the smaller mine sizes, largest first", () => {
  const ids = (p: Record<string, unknown>) => mineFallbackParams(F, "mining-outpost", p).map((q) => `${q.rows}x${q.sides ?? 2}`).join(" ")
  eq(ids({ resource: "iron-ore", rows: 6, sides: 2, drill: "electric-mining-drill", belt: "transport-belt" }), "4x2 2x2 2x1")
  eq(ids({ resource: "iron-ore", rows: 2, sides: 2 }), "2x1", "electric by default")
  eq(ids({ resource: "coal", rows: 3, sides: 2, drill: "burner-mining-drill" }), "2x2 1x2", "burner drills a row at a time")
  eq(ids({ resource: "iron-ore", rows: 2, sides: 1 }), "", "the smallest mine has no fallback")
  eq(mineFallbackParams(F, "smelter-column", { rows: 6 }).length, 0, "only mines")
  const p = mineFallbackParams(F, "mining-outpost", { resource: "iron-ore", rows: 4, sides: 2, belt: "fast-transport-belt", pole: "medium-electric-pole" })[0]
  eq(`${p.belt} ${p.pole}`, "fast-transport-belt medium-electric-pole", "the other params are kept")
})

test("B393: a mine no patch holds falls back to the largest smaller size some patch holds", () => {
  // Near patch (14 tall): holds a 4x2 strip (13 tall) only; far patch (22 tall): a 6x2 (19 tall), not an 8x2 (25 tall).
  const rows = field(200, 60)
  ore(rows, 20, 10, 31, 23)
  ore(rows, 150, 10, 161, 31)
  const terrain = asciiTerrain(rows)
  const req = { id: "mine", def: mine(8), targets: {}, center: { x: 5, y: 20 }, region: { x: 0, y: 0, w: 200, h: 60 } }
  const none = placeNow(req, newLayout(), terrain, policy())
  eq(none.phase, "failed", "without fallbacks the 8x2 fits nowhere")
  eq(none.failure?.kind, "no-position", none.reason)
  const s = placeNow({ ...req, fallbacks: [mine(6), mine(4), mine(2), mine(2, 1)] }, newLayout(), terrain, policy())
  eq(s.phase, "done", `placed (${s.reason})`)
  eq(s.result!.canonical.id, mine(6).id, "the largest size that fits anywhere")
  ok(s.result!.origin.x >= 140, `on the far patch, the only one holding a 6x2 (x ${s.result!.origin.x})`)
  eq(s.fallbackIdx, 1, "one size down")
})

test("B393: the smallest fallback is used when only it fits; the failure names the sizes tried", () => {
  const rows = field(80, 40)
  ore(rows, 20, 10, 31, 17)
  const terrain = asciiTerrain(rows)
  const req = { id: "mine", def: mine(6), targets: {}, center: { x: 5, y: 20 }, region: { x: 0, y: 0, w: 80, h: 40 }, fallbacks: [mine(4), mine(2), mine(2, 1)] }
  const s = placeNow(req, newLayout(), terrain, policy())
  eq(s.phase, "done", `placed (${s.reason})`)
  eq(s.result!.canonical.id, mine(2).id, "the 2x2 strip")
  // A patch too small for any size: the search fails once every size was tried, saying so.
  const tiny = field(80, 40)
  ore(tiny, 20, 10, 23, 14)
  const f = placeNow(req, newLayout(), asciiTerrain(tiny), policy())
  eq(f.phase, "failed", "nothing fits")
  ok(string.find(f.reason ?? "", "4 mine sizes", 1, true)[0] !== undefined, f.reason ?? "")
})

test("B393: no room is remembered per mine size, so a smaller size still searches the patch", () => {
  // A 12x8 block with a one-tile ore line: enough ore tiles for a 6x2 (D57 b), so the 6x2 searches the patch and
  // finds no room; the 4x2 then fits turned across the block.
  const rows = field(260, 40)
  ore(rows, 20, 10, 31, 17)
  ore(rows, 32, 12, 251, 12)
  const base = asciiTerrain(rows)
  const terrain = { block: base.block, ore: base.ore, stamp: () => "s1" }
  const req = { id: "mine", def: mine(6), targets: {}, center: { x: 5, y: 20 }, region: { x: 0, y: 0, w: 260, h: 40 }, fallbacks: [mine(4), mine(2)] }
  const first = placeNow(req, newLayout(), terrain, policy())
  eq(first.phase, "done", `placed (${first.reason})`)
  const keys: string[] = []
  for (const [k] of pairs(first.deadFound ?? {})) keys.push(k as string)
  keys.sort()
  eq(first.result!.canonical.id, mine(4).id, "the 4x2 fits (turned across the block)")
  eq(keys.length, 1, `the 6x2 has no room (${keys.join(", ")})`)
  ok(keys.every((k) => string.find(k, "|mining-outpost/iron-ore/", 1, true)[0] !== undefined), "remembered under its def")
  // A dead entry for the larger sizes does not hide the patch from the 2x2.
  const again = placeNow({ ...req, dead: first.deadFound }, newLayout(), terrain, policy())
  eq(again.phase, "done", `placed again (${again.reason})`)
  eq(again.result!.origin.x, first.result!.origin.x, "same place")
  ok(again.candidates < first.candidates, `the known-full sizes are skipped (${again.candidates} < ${first.candidates})`)
  // A plain patch key (a useless site, `placedPatch`) still means no mine of any size.
  const plain: Record<string, string> = {}
  for (const k of keys) plain[string.match(k, "^(.*)|")[0]] = "s1"
  const skipped = placeNow({ ...req, dead: plain }, newLayout(), terrain, policy())
  eq(skipped.phase, "failed", "a useless site is skipped at every size")
  ok(deadKey("iron-ore:1,2,3,4", mine(2)) !== deadKey("iron-ore:1,2,3,4", mine(4)), "keys differ per size")
})

// P77 (a) (user-approved in-session 2026-12-19, "p77 sure"): P71 counted the ore of every free patch with the smallest
// mine's ore tiles. A field of ragged remains passes that and holds many minutes of ore, yet no drill reaches the
// placement's 60% coverage: the rate check sees it.
test("P77 (a): ragged remains hold ore tiles but no drill's coverage; a solid patch holds drills", () => {
  const rows = field(140, 60)
  // A 40x40 checkerboard: one patch (diagonal tiles join), 800 ore tiles, every 5x5 area 12 or 13 ore (< 15).
  for (let y = 10; y < 50; y++) {
    let row = ""
    for (let x = 0; x < 140; x++) row += x >= 10 && x < 50 && (x + y) % 2 === 0 ? "i" : rows[y].substring(x, x + 1)
    rows[y] = row
  }
  ore(rows, 80, 10, 91, 33)
  const terrain = asciiTerrain(rows)
  const state = newLayout()
  const p = policy()
  const found = freeOrePatches(state, terrain, p, "iron-ore", { x: 0, y: 0, w: 140, h: 60 }).patches
  eq(found.length, 2, "two patches")
  const ragged = found.find((q) => q.x1 < 60)!
  const solid = found.find((q) => q.x1 >= 60)!
  ok(ragged.keys.length >= 800, `the remains have many ore tiles (${ragged.keys.length}), enough for any mine's need`)
  const drill = F.entity("electric-mining-drill")!
  const r = freePatchRate(state, terrain, p, "iron-ore", [ragged.keys], drill, 0.5, math.huge)
  eq(r.drills, 0, "no drill reaches 60% coverage on them")
  const s = freePatchRate(state, terrain, p, "iron-ore", [solid.keys], drill, 0.5, math.huge)
  // 12x24: at least one lane of two drill columns, eight drills each.
  ok(s.drills >= 16 && s.drills <= 288 / 9, `the solid 12x24 block holds drills (${s.drills})`)
  // Largest first, stopping once the demand is met: the ragged patch (more tiles) adds nothing, the solid one covers it.
  const both = freePatchRate(state, terrain, p, "iron-ore", [solid.keys, ragged.keys, solid.keys], drill, 0.5, 5)
  eq(both.searched, 2, "stops after the solid patch")
  eq(both.rate, s.drills * 0.5, "at 0.5/s a drill")
})

// P100 / B495 (rr68 seed 1264816): copper mines kept going to the same 20x25 tiles, worked out hours before.
test("P100: a mine goes to ground that lasts, if there is any in the region; else where it went before", () => {
  // Near patch nearly emptied, far patch rich.
  const rows = field(200, 60)
  ore(rows, 20, 10, 31, 31)
  ore(rows, 150, 10, 161, 31)
  const amount = (near: number, far: number): TerrainView => ({ ...asciiTerrain(rows), oreLeft: (x, _y) => (x < 100 ? near : far) })
  const req = { id: "mine", def: mine(4), targets: {}, center: { x: 5, y: 20 }, region: { x: 0, y: 0, w: 200, h: 60 } }
  const keep = (): LayoutPolicy => ({ ...policy(), placement: { ...policy().placement, mineMinHours: 4 } })
  const at = (terrain: TerrainView, p: LayoutPolicy): number => {
    const s = placeNow(req, newLayout(), terrain, p)
    eq(s.phase, "done", `placed (${s.reason})`)
    return s.result!.origin.x
  }
  ok(at(amount(20, 3000), policy()) < 100, "off: the near patch, however little it holds")
  ok(at(amount(20, 3000), keep()) > 100, "on: the far patch")
  ok(at(amount(3000, 3000), keep()) < 100, "the near one while it is rich")
  ok(at(amount(20, 20), keep()) < 100, "nothing lasts: as before")
  ok(at(asciiTerrain(rows), keep()) < 100, "amounts not known: as before")
  // One patch, its west half emptied: the mine stands on the east half.
  const half = field(120, 60)
  ore(half, 20, 10, 61, 31)
  const split: TerrainView = { ...asciiTerrain(half), oreLeft: (x, _y) => (x < 40 ? 20 : 3000) }
  const r = { ...req, region: { x: 0, y: 0, w: 120, h: 60 } }
  const old = placeNow(r, newLayout(), split, policy()).result!.origin.x
  const now = placeNow(r, newLayout(), split, keep()).result!.origin.x
  ok(now > old && now >= 36, `on the full half (x ${now}, without the rule ${old})`)
})

run("mine-fallback")
