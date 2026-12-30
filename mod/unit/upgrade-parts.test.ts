import { partsAsked, partsWait, partWanted, UpgradeWait } from "../src/strategy/upgrade-parts"
import { eq, run, test } from "./harness"

const BELT = "fast-transport-belt"
const ASM = "assembling-machine-2"

test("P87 (user, 2026-12-30): an upgrade starts once its parts are in stock, and asks for them until then", () => {
  const f: { upgradeWaits?: Record<string, UpgradeWait> } = {}
  const parts = { [BELT]: 109, [ASM]: 9 }
  eq(partsWait(f, "n1", parts, { [BELT]: 10 }, 0, 900), `${ASM} 0/9, ${BELT} 10/109`)
  eq(partsAsked(f, 100, 900)[BELT], 109)
  eq(partWanted(f, ASM), true)
  eq(partsWait(f, "n2", { [BELT]: 20 }, { [BELT]: 30 }, 10, 900), `${BELT}, after n1`, "one that needs the same waits, though its few are there")
  eq(partsAsked(f, 100, 900)[BELT], 109, "and asks for nothing")
  eq(partsWait(f, "n3", { "steel-furnace": 4 }, { "steel-furnace": 4 }, 10, 900), undefined, "one with other parts goes")
  eq(partsWait(f, "n1", parts, { [BELT]: 109, [ASM]: 9 }, 500, 900), undefined, "all there")
  eq(partWanted(f, BELT), false)
})

test("P87: no parts coming ends the wait; progress prolongs it; one no longer wanted asks for nothing", () => {
  const f: { upgradeWaits?: Record<string, UpgradeWait> } = {}
  const parts = { [BELT]: 100 }
  partsWait(f, "n1", parts, {}, 0, 900)
  partsWait(f, "n1", parts, { [BELT]: 5 }, 800, 900)
  eq(partsWait(f, "n1", parts, { [BELT]: 5 }, 1600, 900), `${BELT} 5/100`)
  eq(partsWait(f, "n1", parts, { [BELT]: 5 }, 1700, 900), "never")
  partsWait(f, "n4", parts, {}, 2000, 900)
  eq(partsAsked(f, 2900, 900)[BELT], undefined)
  eq(partsWait(f, "n5", { [BELT]: 1 }, { [BELT]: 1 }, 2900, 900), undefined, "it holds nobody either")
})

run("upgrade-parts")
