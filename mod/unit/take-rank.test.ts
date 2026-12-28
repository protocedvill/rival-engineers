import { eq, ok, run, test } from "./harness"
import { betterTake, craftableFrom, lastResort, offered, servesMall } from "../src/jobs/take-rank"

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

test("B579: a machine's output comes after every chest, before the fuel reserve", () => {
  ok(betterTake("buffer-prod", 100, "module-furnace", 1), "a far production buffer first")
  ok(betterTake("depot", 100, "module-out", 1), "and any chest")
  ok(betterTake("module-out", 100, "reserve-chest", 1), "the reserve last")
  eq(betterTake("module-out", 5, "module-furnace", 6), true, "between machines, the nearer")
})

test("B579: what the crew can craft from its chests is crafted; the fullest machines offer the rest", () => {
  const recipes: Record<string, { makes: number; needs: { item: string; count: number }[] }> = {
    gear: { makes: 1, needs: [{ item: "iron", count: 2 }] },
    cable: { makes: 2, needs: [{ item: "copper", count: 1 }] },
    circuit: { makes: 1, needs: [{ item: "iron", count: 1 }, { item: "cable", count: 3 }] },
  }
  const can = (item: string, held: Record<string, number>): boolean => craftableFrom(item, 1, held, (i) => recipes[i])
  eq(can("gear", { iron: 2 }), true)
  eq(can("gear", { iron: 1 }), false, "one plate short")
  eq(can("circuit", { iron: 1, copper: 2 }), true, "through the cable")
  eq(can("circuit", { iron: 1, copper: 1, cable: 1 }), true, "one cable held, two made")
  eq(can("circuit", { iron: 1, copper: 1 }), false, "one copper makes two cables")
  eq(can("iron", { ore: 9 }), false, "no hand recipe")
  const m = [{ amount: 2, unit: 1 }, { amount: 90, unit: 3 }, { amount: 90, unit: 2 }, { amount: 5, unit: 4 }]
  eq(offered(m, 100).map((x) => x.unit).join(), "2,3", "the fullest until there is enough")
  eq(offered(m, 1000).length, 4, "all when there is less")
})

run("take-rank")
