import { eq, run, test } from "./harness"
import { boilersCover, pickReserve } from "../src/strategy/reserve-pick"

test("B440: the fuelled boilers cover the load with one of them to spare", () => {
  const MW = 1000000
  eq(boilersCover(20, 1.8 * MW, 12 * MW), true, "a third of the output: the empty boiler waits for its belt")
  eq(boilersCover(8, 1.8 * MW, 12.6 * MW), true, "exactly one to spare")
  eq(boilersCover(8, 1.8 * MW, 12.7 * MW), false, "less than one to spare")
  eq(boilersCover(1, 1.8 * MW, 0), true, "no load: the one that burns is enough")
  eq(boilersCover(0, 1.8 * MW, 0), false, "a dead network is restarted by hand (D54)")
})

test("P74 (c): the reserve takes the nearest holders until they cover the need", () => {
  const cands = [
    { id: 7, dist: 30, amount: 8 },
    { id: 3, dist: 10, amount: 8 },
    { id: 5, dist: 10, amount: 8 },
    { id: 9, dist: 2, amount: 0 },
    { id: 1, dist: 50, amount: 40 },
  ]
  eq(pickReserve(cands, 20).join(","), "3,5,7", "nearest first, unit number on ties, empty ones left out, stops once covered")
  eq(pickReserve(cands, 16).join(","), "3,5", "exactly covered")
  eq(pickReserve(cands, 1000).join(","), "3,5,7,1", "everything when short")
  eq(pickReserve(cands, 0).length, 0, "nothing needed")
})

run("reserve-pick")
