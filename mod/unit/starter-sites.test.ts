import { SELF_SUPPLY_TICKS, SelfSupply, selfSupplyStep } from "../src/strategy/starter-sites"
import { eq, run, test } from "./harness"

test("P88 (user, 2026-12-30): starter sites go once the factory's supply has been enough without a break", () => {
  const s: SelfSupply = {}
  eq(selfSupplyStep(s, true, true, 0, 100), undefined)
  eq(selfSupplyStep(s, true, true, SELF_SUPPLY_TICKS - 1, 100), undefined, "not yet")
  eq(selfSupplyStep(s, false, true, SELF_SUPPLY_TICKS, 100), undefined, "short once: the time starts again")
  eq(selfSupplyStep(s, true, true, SELF_SUPPLY_TICKS + 10, 100), undefined)
  eq(selfSupplyStep(s, true, true, 2 * SELF_SUPPLY_TICKS + 10, 100), "over")
  eq(selfSupplyStep(s, false, true, 2 * SELF_SUPPLY_TICKS + 20, 100), undefined, "a large order alone brings none back")
  eq(s.on, true)
  eq(selfSupplyStep(s, false, false, 3 * SELF_SUPPLY_TICKS, 100), undefined)
  eq(selfSupplyStep(s, false, false, 3 * SELF_SUPPLY_TICKS + 100, 100), "lost", "the factory gives none any more")
  eq(s.on, undefined)
})

run("starter-sites")
