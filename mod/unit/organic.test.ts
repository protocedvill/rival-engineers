import { EARLY_COMPACT, OrganicModule, organicFront, organicPolicy } from "../src/planner/policy"
import { organicFor } from "../src/planner/plan"
import { eq, ok, run, test } from "./harness"

// T1: D90 / P67 steps 1-2, organic growth (planner/policy.ts `organicPolicy`, planner/placement.ts `organicRadii`).

/** The plan centre: on the first module's left edge (inside the base's box), so centre distances are 10i - 8. */
const C = { x: 8, y: 0 }

/** `n` built 4×4 modules on a line east of the centre, 10 tiles apart (centres at 10, 20, ...). */
function line(n: number, mining = false): OrganicModule[] {
  const out: OrganicModule[] = []
  for (let i = 1; i <= n; i++) out.push({ rect: { x: 10 * i - 2, y: -2, w: 4, h: 4 }, mining })
  return out
}

test("D90: a small base keeps the compact policy unchanged", () => {
  const p = organicPolicy(EARLY_COMPACT, line(29), C)
  eq(p === EARLY_COMPACT, true, "below organicMin: the same policy")
  eq(p.organic === undefined, true, "not organic")
})

test("D90: an organic base scans from its core's edge, its gaps grow and the hug bonus fades", () => {
  const p = organicPolicy(EARLY_COMPACT, line(40), C)
  ok(p.organic !== undefined, "organic")
  // 40 distances 2..392, 10 apart: one unbroken core.
  eq(p.organic!.envelope, 392, "envelope: the farthest module of the unbroken core")
  eq(p.organic!.extra, 2, "40 built modules, one tile per 20")
  eq(p.corridor.preferred, EARLY_COMPACT.corridor.preferred + 2, "preferred gap grows")
  eq(p.corridor.min, EARLY_COMPACT.corridor.min + 1, "minimum gap grows by half that")
  eq(p.placement.adjacent, EARLY_COMPACT.placement.adjacent * 0.5, "hug bonus fades")
  eq(EARLY_COMPACT.corridor.preferred, 2, "the shared policy itself is untouched")
  const big = organicPolicy(EARLY_COMPACT, line(200), C)
  eq(big.organic!.extra, 4, "capped at spacingMax")
  eq(big.placement.adjacent, 0, "no hug bonus at the cap")
})

test("D90: mines count towards the size but not the core's edge", () => {
  const built = [...line(30), ...line(10, true).map((m) => ({ rect: { ...m.rect, x: m.rect.x + 1000 }, mining: true }))]
  const p = organicPolicy(EARLY_COMPACT, built, C)
  eq(p.organic!.extra, 2, "40 built modules")
  eq(p.organic!.envelope, 292, "far mines do not stretch the envelope (30 core distances, 2..292)")
})

test("D90: outposts past an empty band do not stretch the core's edge", () => {
  // Seed 11 (m7-seed11-crude): pumps, steam blocks and outpost smelters far out put a percentile edge at 433 tiles.
  const far = line(10).map((m) => ({ rect: { ...m.rect, x: m.rect.x + 600 }, mining: false }))
  const p = organicPolicy(EARLY_COMPACT, [...line(30), ...far], C)
  eq(p.organic!.envelope, 292, "the core ends where a gap wider than ORGANIC_CORE_GAP starts")
})

test("D90: the growth front lies on the side of the module's connections", () => {
  const c = { x: 100, y: 50 }
  const f = organicFront(c, 40, [{ x: 100, y: -200 }, { x: 101, y: -10 }])
  eq(`${f.x},${f.y}`, "100,10", "targets north: 40 tiles north")
  const d = organicFront(c, 40, [{ x: 300, y: 50 }, { x: 100, y: 250 }])
  eq(`${d.x},${d.y}`, "120,70", "east and south: diagonal, 40 Manhattan tiles out")
  const e = organicFront(c, 40, [{ x: 0, y: 50 }, { x: 200, y: 50 }, c])
  eq(`${e.x},${e.y}`, "140,50", "cancelling (or centred) targets: east")
})

test("D90: a plan centred outside the base (an outpost) is not organic", () => {
  eq(organicPolicy(EARLY_COMPACT, line(40), { x: 0, y: 500 }).organic === undefined, true, "outpost centre: compact")
  eq(organicPolicy(EARLY_COMPACT, line(40), { x: 200, y: 0 }).organic !== undefined, true, "centre inside: organic")
})

test("B320: a plan whose centre the factory pinned (an outpost target inside the base's box) is not organic", () => {
  const modules = line(40).map((m) => ({ fixed: true, rect: m.rect, canonical: {} }))
  const job = (pinned: boolean) => ({ layout: { modules }, request: { center: { x: 200, y: 0 }, pinnedCenter: pinned || undefined } }) as never
  ok(organicFor(job(false), EARLY_COMPACT).organic !== undefined, "a centre inside the base: organic")
  eq(organicFor(job(true), EARLY_COMPACT) === EARLY_COMPACT, true, "the same centre, pinned: the plain policy")
})

run("organic")
