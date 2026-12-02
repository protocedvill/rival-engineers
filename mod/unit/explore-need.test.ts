import { exploreNeed, needsNewSource } from "../src/shared/explore-need"
import { eq, run, test } from "./harness"

test("D70: a search for an item the faction already makes is for extra capacity; otherwise it is required", () => {
  // Two factions, seed 3333: coal mines still worked while a third power block searched for more coal.
  const producers = [
    { item: "coal", built: true },
    { item: "iron-ore", built: false },
  ]
  eq(exploreNeed(producers, "coal"), "extra capacity")
  eq(exploreNeed(producers, "iron-ore"), "required", "a producer still being built makes nothing yet")
  eq(exploreNeed(producers, "copper-ore"), "required")
  eq(exploreNeed([], "coal"), "required")
})

test("B317: only a goal with an unbuilt mine or field of the searched resource waits for an extra-capacity search", () => {
  const built: Record<string, boolean> = { "crude-oil*>plastic-bar>labs": true }
  const isBuilt = (role: string): boolean => built[role] === true
  const field = { role: "crude-oil*>plastic-bar>labs#2", generator: "pumpjack-field", item: "crude-oil" }
  const circuits = { role: "advanced-circuit>chemical-science-pack>labs#3", generator: "circuit-block", item: "advanced-circuit" }
  const plastic = { role: "plastic-bar>advanced-circuit>labs#3", generator: "fluid-chain", item: "plastic-bar" }
  eq(needsNewSource([field, plastic, circuits], "crude-oil", isBuilt), true, "a new field of the resource")
  eq(needsNewSource([plastic, circuits], "crude-oil", isBuilt), false, "rows fed by the built field")
  eq(needsNewSource([{ ...field, role: "crude-oil*>plastic-bar>labs" }, circuits], "crude-oil", isBuilt), false, "the built field itself")
  const mine = { role: "copper-ore>copper-plate>labs~3", generator: "mining-outpost", item: "copper-ore" }
  eq(needsNewSource([mine], "copper-ore", isBuilt), true, "a new ore mine")
  eq(needsNewSource([mine], "crude-oil", isBuilt), false, "a mine of another resource")
})

run("explore-need")
