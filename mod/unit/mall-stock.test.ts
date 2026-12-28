import { mallSlots, notePeaks, stockChestSlots } from "../src/strategy/mall-stock"
import { eq, run, test } from "./harness"
import { vanillaFacts as F } from "./vanilla-facts"

// T1: P112 (B526): the mall's chests for rarely used items hold what the base needs, not 1,600.

test("P112: a rarely used item's chest holds the most needed at once and a spare the item's cost allows", () => {
  // Peaks from 13 games: 46 assemblers (26.5 ore each: 37 spare), 64 drills (27.5: 36 spare), 14 splitters (cheap: as many again).
  eq(mallSlots("assembling-machine-1", 46, 1000, 50, F), 2, "46 + 37 assemblers")
  eq(mallSlots("electric-mining-drill", 64, 1000, 50, F), 2, "64 + 36 drills")
  eq(mallSlots("splitter", 14, 1000, 50, F), 1, "14 + 14 splitters")
  eq(mallSlots("assembling-machine-1", 0, 1000, 50, F), 1, "nothing asked for yet: one stack")
})

test("P112: the dearer the item the smaller the spare", () => {
  eq(mallSlots("stone-furnace", 300, 1000, 50, F), 10, "300 + 200 at 5 ore")
  eq(mallSlots("assembling-machine-1", 300, 1000, 50, F), 7, "300 + 37 at 26.5 ore")
})

test("P135: every mall chest is limited, belts included, and two chests of one item share the limit", () => {
  // The most waiting at once in 13 games was 1,326 to 3,935 belts.
  eq(mallSlots("transport-belt", 1326, 1000, 100, F), 27, "belts keep as many again, whatever they cost")
  eq(mallSlots("transport-belt", 1326, 1000, 100, F, 2), 14, "half in each of two chests")
  eq(mallSlots("inserter", 181, 1000, 50, F) <= 8, true, "181 inserters and at most as many again")
  eq(mallSlots("iron-gear-wheel", 0, 1000, 100, F, 1), 1, "never placed: one stack")
  eq(mallSlots("transport-belt", 0, 1000, 100, F, 2), 1, "at least a stack in each")
  eq(mallSlots("splitter", 60, 0, 50, F), 2, "no spare ore: the need alone")
})

test("P112: a peak only rises", () => {
  const peaks: Record<string, number> = {}
  notePeaks(peaks, { splitter: 5 })
  notePeaks(peaks, { splitter: 2, pipe: 9 })
  eq(peaks.splitter, 5, "kept")
  eq(peaks.pipe, 9, "new")
})

test("P118 (B536): each chest of the roboport row keeps one stack; other stock rows keep their slots", () => {
  eq(stockChestSlots("roboport", 2), 1, "roboports: one stack of 10")
  eq(stockChestSlots("roboport", 0), 0, "never more than the setting")
  eq(stockChestSlots("construction-robot", 2), 2, "robots")
  eq(stockChestSlots("storage-chest", 2), 2, "storage chests")
})

run("mall-stock")
