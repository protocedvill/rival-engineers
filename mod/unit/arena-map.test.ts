import { UNKNOWN, WATER } from "../src/planner/grid"
import { DEFAULT_SEED, MAP_REGION, newArenaMap } from "./arena-map"
import { ok, run, test } from "./harness"

test("synthetic deposits are repeatable and stay out of the lake", () => {
  // On seed 8 the uncut coal ellipse overlaps the lake.
  const a = newArenaMap(8)
  const b = newArenaMap(8)
  const c = newArenaMap(DEFAULT_SEED)
  const ore = (map: typeof a): string => map.ore.map((t) => `${t.x},${t.y}:${t.item}:${t.amount}`).join("|")
  ok(ore(a) === ore(b), "repeat the deposits for the same seed")
  ok(ore(a) !== ore(c), "a different seed changes the deposits")
  ok(a.ore.every((t) => a.view.block(t.x, t.y) !== WATER && a.view.ore(t.x, t.y) === t.item), "all deposits lie on land")
  ok(a.view.block(MAP_REGION.x - 1, MAP_REGION.y) === UNKNOWN, "outside of the map is unknown")
})

test("depletion removes a deposit from both planner ore lookups", () => {
  const map = newArenaMap(DEFAULT_SEED)
  const tile = map.ore[0]
  const patchCount = map.ore.filter((t) => t.patch === tile.patch).length
  const before = map.view.oreTiles!(tile.item, MAP_REGION).length
  ok(map.deplete(tile.item, { x: tile.x, y: tile.y, w: 1, h: 1 }) === patchCount, "the entire deposit is exhausted")
  ok(map.view.ore(tile.x, tile.y) === undefined, "point lookup sees the exhausted tile")
  ok(map.view.oreTiles!(tile.item, MAP_REGION).length === before - patchCount, "the other deposit stays visible")
})

run("arena-map terrain")
