import { eq, ok, run, test } from "./harness"
import { betterTake, lastResort, servesMall } from "../src/jobs/take-rank"

test("D98: mall suppliers are told from production modules by role", () => {
  ok(servesMall("stock:roboport"), "a stock row")
  ok(servesMall("steel-plate>stock:medium-electric-pole"), "a stock row's provider")
  ok(!servesMall("steel-plate>engine-unit>chemical-science-pack*>labs~2"), "a science chain's module")
  ok(!servesMall("iron-plate*>mall~2"), "not by the word mall")
})

test("D98: the crew takes from a production buffer only when nothing else holds the item", () => {
  ok(lastResort("buffer-prod") && !lastResort("buffer") && !lastResort("depot"), "production buffers, not other buffers or the depot")
  ok(betterTake("buffer", 100, "buffer-prod", 5), "a far mall buffer before a near production buffer")
  ok(!betterTake("buffer-prod", 5, "buffer", 100), "and not the other way")
  eq(betterTake("buffer", 5, "buffer", 6), true, "between equals, the nearer")
})

test("P74 (c): the steam fuel reserve (belt tiles, chests) is a last resort", () => {
  ok(lastResort("reserve-belt") && lastResort("reserve-chest"), "both reserve kinds")
  ok(betterTake("depot", 300, "reserve-belt", 2), "the depot's fuel first, however far")
  eq(betterTake("reserve-belt", 5, "reserve-chest", 6), true, "between reserves, the nearer")
})

run("take-rank")
