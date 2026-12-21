import { eq, run, test } from "./harness"
import { pickReserve } from "../src/strategy/reserve-pick"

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
