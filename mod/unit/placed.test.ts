import { notePlaced, Placed, placeRate, placeRates } from "../src/strategy/placed"
import { eq, near, ok, run, test } from "./harness"

test("P87 (user, 2026-12-30): the average placement rate, never below it and in steps", () => {
  const all: Record<string, Placed> = {}
  for (let i = 0; i < 360; i++) notePlaced(all, "fast-transport-belt", 1000 + i)
  eq(all["fast-transport-belt"].since, 1000)
  near(placeRate(all["fast-transport-belt"], 1000 + 60 * 60, 1800), 0.25, 1e-9, "360 in the first half hour count over all of it: 0.2/s, planned at 0.25")
  near(placeRate({ n: 900, since: 0 }, 3600 * 60, 1800), 0.25, 1e-9, "exactly a step stays there")
  ok(placeRate({ n: 901, since: 0 }, 3600 * 60, 1800) >= 901 / 3600, "never below the average")
  near(placeRates(all, 1000 + 2 * 3600 * 60, 1800)["fast-transport-belt"], 0.0625, 1e-9, "0.05/s over two hours")
})

run("placed")
