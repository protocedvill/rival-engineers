import { organicRadii } from "../src/planner/placement"
import { EARLY_COMPACT, OrganicModule, organicPolicy } from "../src/planner/policy"
import { eq, ok, run, test } from "./harness"

// T1: D90 / P67 steps 1-2, organic growth (planner/policy.ts `organicPolicy`, planner/placement.ts `organicRadii`).

/** `n` built 4×4 modules on a line east of the centre, 10 tiles apart (centres at 10, 20, ...). */
function line(n: number, mining = false): OrganicModule[] {
  const out: OrganicModule[] = []
  for (let i = 1; i <= n; i++) out.push({ rect: { x: 10 * i - 2, y: -2, w: 4, h: 4 }, mining })
  return out
}

test("D90: a small base keeps the compact policy unchanged", () => {
  const p = organicPolicy(EARLY_COMPACT, line(29), { x: 0, y: 0 })
  eq(p === EARLY_COMPACT, true, "below organicMin: the same policy")
  eq(p.organic === undefined, true, "not organic")
})

test("D90: an organic base scans from its core's edge, its gaps grow and the hug bonus fades", () => {
  const p = organicPolicy(EARLY_COMPACT, line(40), { x: 0, y: 0 })
  ok(p.organic !== undefined, "organic")
  // 80% of 40 centres (10..400): the 32nd, at 320.
  eq(p.organic!.envelope, 320, "envelope: the distance that holds 80% of the core")
  eq(p.organic!.extra, 2, "40 built modules, one tile per 20")
  eq(p.corridor.preferred, EARLY_COMPACT.corridor.preferred + 2, "preferred gap grows")
  eq(p.corridor.min, EARLY_COMPACT.corridor.min + 1, "minimum gap grows by half that")
  eq(p.placement.adjacent, EARLY_COMPACT.placement.adjacent * 0.5, "hug bonus fades")
  eq(EARLY_COMPACT.corridor.preferred, 2, "the shared policy itself is untouched")
  const big = organicPolicy(EARLY_COMPACT, line(200), { x: 0, y: 0 })
  eq(big.organic!.extra, 4, "capped at spacingMax")
  eq(big.placement.adjacent, 0, "no hug bonus at the cap")
})

test("D90: mines count towards the size but not the core's edge", () => {
  const built = [...line(30), ...line(10, true).map((m) => ({ rect: { ...m.rect, x: m.rect.x + 1000 }, mining: true }))]
  const p = organicPolicy(EARLY_COMPACT, built, { x: 0, y: 0 })
  eq(p.organic!.extra, 2, "40 built modules")
  eq(p.organic!.envelope, 240, "far mines do not stretch the envelope (24th of 30 centres)")
})

test("D90: organic radii start past the edge and keep the wider ones", () => {
  const p = organicPolicy(EARLY_COMPACT, line(40), { x: 0, y: 0 })
  const r = organicRadii([24, 48, 96, 192, 384], p)
  eq(r.join(","), `${320 + 8},384`, "first window reaches past the core and its crowding ring")
  eq(organicRadii([24, 48], EARLY_COMPACT).join(","), "24,48", "compact policy: unchanged")
})

run("organic")
