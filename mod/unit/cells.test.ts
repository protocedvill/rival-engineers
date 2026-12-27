import { assemblerRow, circuitBlock, engineCell, robotCell, smelterMaxFurnaces } from "../src/modules/generators"
import { portsOffEdge } from "../src/modules/geometry"
import { rateOf } from "../src/modules/rates"
import { expandModule } from "../src/modules/build"
import { interactionTiles, spillTiles } from "../src/planner/layout"
import { eq, ok, run, test } from "./harness"
import { vanillaFacts as F } from "./vanilla-facts"

// M7d.5: self-contained production cells. A cell takes only its raw/other inputs through ports; the intermediate
// (copper cable, gears, pipes, robot frames) is made and consumed inside one module, so the design and planner see one
// provider and no intermediate route.

test("advanced-circuit block contains its copper cable", () => {
  const block = circuitBlock(F, { recipe: "advanced-circuit", units: 1 })
  ok(block.recipes.indexOf("copper-cable") >= 0, "the cable recipe runs inside the module")
  ok(block.recipes.indexOf("advanced-circuit") >= 0, "the final recipe runs inside the module")
  eq(rateOf(block.rates.inputs, "copper-cable"), 0, "no cable input port")
  eq(rateOf(block.rates.outputs, "copper-cable"), 0, "no cable output port")
  ok(rateOf(block.rates.inputs, "copper-plate") > 0, "copper plates feed the internal cable machines")
  ok(rateOf(block.rates.inputs, "electronic-circuit") > 0, "electronic circuits are an input")
  ok(rateOf(block.rates.inputs, "plastic-bar") > 0, "plastic is an input")
  ok(rateOf(block.rates.outputs, "advanced-circuit") > 0, "advanced circuits leave the module")
})

test("B258: an offshore pump keeps the tile its collision box reaches into, in every direction", () => {
  const box = F.entity("offshore-pump")!.box!
  // North-facing at (0.5, 0.5): the box reaches 0.55 into the tile north of it (y = -1), and only 0.1 east and west.
  const key = (v: { x: number; y: number }) => `${v.x},${v.y}`
  eq(spillTiles(box, 0.5, 0.5, 0).map((v) => key(v)).join(" "), "0,-1 0,0", "north: its own tile and the one it faces")
  eq(spillTiles(box, 0.5, 0.5, 4).map((v) => key(v)).join(" "), "0,0 1,0", "east: the tile east of it")
  eq(spillTiles(box, 0.5, 0.5, 8).map((v) => key(v)).join(" "), "0,0 0,1", "south")
  eq(spillTiles(box, 0.5, 0.5, 12).map((v) => key(v)).join(" "), "-1,0 0,0", "west")
  // A one-tile module holding an east-facing pump keeps (1, 0) free of routes (the b257fix replay's underground end).
  const def = { id: "pump", footprint: { w: 1, h: 1 }, entities: [{ name: "offshore-pump", x: 0.5, y: 0.5, dir: 4 }], ports: [] } as never
  eq(interactionTiles(def, F).map((v) => key(v)).join(" "), "1,0", "the faced tile is an interaction tile")
})

test("B508: a shore module keeps all the water its pump draws from, however it is turned", () => {
  const at = (def: unknown): Record<string, boolean> => {
    const out: Record<string, boolean> = {}
    for (const v of interactionTiles(def as never, F)) out[`${v.x},${v.y}`] = true
    return out
  }
  const pump = { id: "pump", footprint: { w: 4, h: 15 }, entities: [{ name: "offshore-pump", x: 0.5, y: 11.5, dir: 12 }], ports: [], anchor: { water: [{ x: -2, y: 10, w: 2, h: 3 }] } }
  const west = at(pump)
  for (const x of [-2, -1]) for (const y of [10, 11, 12]) ok(west[`${x},${y}`], `water tile ${x},${y} is kept`)
  ok(!west["-1,9"] && !west["-3,11"], "no more than that")
  const east = at({ ...pump, entities: [{ name: "offshore-pump", x: 3.5, y: 3.5, dir: 4 }], anchor: { water: [{ x: 4, y: 2, w: 2, h: 3 }] } })
  for (const x of [4, 5]) for (const y of [2, 3, 4]) ok(east[`${x},${y}`], `turned: ${x},${y}`)
})

test("B255 (bench16 seed 3333): a grown split circuit block's copper belt reaches every unit's cable machines", () => {
  for (const buffer of ["", "iron-chest"]) {
    const block = circuitBlock(F, { recipe: "advanced-circuit", units: 1, buffer })
    const grown = expandModule(block, 3, F)
    const port = grown.ports.find((q) => q.id === "in-copper-plate")!
    const y = port.pos.y
    const belts: Record<string, string> = {}
    for (const e of grown.entities) if (e.name === "transport-belt" && e.y === y) belts[`${e.x}`] = `${e.dir ?? 0}`
    // Every long-handed inserter picks from row y: the belt must run east without a break from the port to the last one.
    let last = -1
    for (const e of grown.entities) if (e.name === "long-handed-inserter" && e.x > last) last = e.x
    ok(last > 60, `long-handed inserters in all four units (last at ${last})`)
    for (let x = port.pos.x; x <= last; x++) ok(belts[`${x}`] === "4", `${buffer}: copper belt at x=${x} flows east (${belts[`${x}`] ?? "no belt"})`)
    // Where it ends, the next tile holds no belt that would take copper (the tail's inputs stay copper-free).
    let end = last
    while (belts[`${end + 1}`] !== undefined) end++
    const next = grown.entities.find((e) => e.x === end + 1 && e.y === y)
    eq(next, undefined, `${buffer}: nothing east of the copper belt's end at x=${end}`)
    eq(grown.footprint.w, circuitBlock(F, { recipe: "advanced-circuit", units: 4, buffer }).footprint.w, `${buffer}: the grown block is as wide as a 4-unit one`)
  }
})

test("B177 (m7-fresh6 seed 222, g126/g127): a buffered advanced-circuit block keeps its copper input on the edge", () => {
  const block = circuitBlock(F, { recipe: "advanced-circuit", units: 1, buffer: "iron-chest" })
  const copper = block.ports.find((p) => p.id === "in-copper-plate")
  ok(copper !== undefined, "a copper input port")
  eq(copper!.pos.x, 0.5, "on the west edge, not two columns in behind the buffer head")
  const belts = block.entities.filter((e) => e.name === "transport-belt" && e.y === copper!.pos.y && e.x < 3)
  eq(belts.length, 3, "the copper belt runs through the head columns to the port")
  eq(portsOffEdge(block).join("; "), "", "every port attaches outside the footprint")
})

test("B177: every row module, with and without a head, attaches its belt ports outside its footprint", () => {
  const heads: [string, { buffer?: string; roboport?: string }][] = [["none", {}], ["buffer", { buffer: "iron-chest" }], ["roboport", { buffer: "iron-chest", roboport: "roboport" }]]
  for (const [head, h] of heads) {
    const mods = [
      circuitBlock(F, { recipe: "electronic-circuit", units: 1, ...h }),
      circuitBlock(F, { recipe: "advanced-circuit", units: 1, ...h }),
      engineCell(F, { count: 2, ...h }),
      robotCell(F, { count: 2, ...h }),
      assemblerRow(F, { recipe: "iron-gear-wheel", count: 2, ...h }),
    ]
    for (const m of mods) eq(portsOffEdge(m).join("; "), "", `${m.id} (head ${head})`)
  }
})

test("engine cell contains its gears and pipes", () => {
  const cell = engineCell(F, { count: 2 })
  ok(cell.recipes.indexOf("iron-gear-wheel") >= 0, "gears run inside the module")
  ok(cell.recipes.indexOf("pipe") >= 0, "pipes run inside the module")
  eq(rateOf(cell.rates.inputs, "iron-gear-wheel"), 0, "no gear input port")
  eq(rateOf(cell.rates.inputs, "pipe"), 0, "no pipe input port")
  eq(rateOf(cell.rates.outputs, "iron-gear-wheel"), 0, "no gear output port")
  eq(rateOf(cell.rates.outputs, "pipe"), 0, "no pipe output port")
  ok(rateOf(cell.rates.inputs, "iron-plate") > 0, "iron plates feed gears and pipes")
  ok(rateOf(cell.rates.inputs, "steel-plate") > 0, "steel plates feed engines")
  ok(rateOf(cell.rates.outputs, "engine-unit") > 0, "engines leave the module")
})

test("robot cell contains its flying robot frames", () => {
  const cell = robotCell(F, { count: 2 })
  ok(cell.recipes.indexOf("flying-robot-frame") >= 0, "frames run inside the module")
  eq(rateOf(cell.rates.inputs, "flying-robot-frame"), 0, "no frame input port")
  eq(rateOf(cell.rates.outputs, "flying-robot-frame"), 0, "no frame output port")
  ok(rateOf(cell.rates.inputs, "electric-engine-unit") > 0, "electric engines are an input")
  ok(rateOf(cell.rates.inputs, "battery") > 0, "batteries are an input")
  ok(rateOf(cell.rates.inputs, "steel-plate") > 0, "steel plates are an input")
  ok(rateOf(cell.rates.inputs, "electronic-circuit") > 0, "electronic circuits are an input")
  ok(rateOf(cell.rates.outputs, "construction-robot") > 0, "construction robots leave the module")
})

test("B554: both items of each of the robot cell's frame belts come from the side, with nothing behind the merge", () => {
  for (const count of [2, 4]) {
    const cell = robotCell(F, { count })
    eq(portsOffEdge(cell).join("; "), "", "ports on the edge")
    const belt = (x: number, y: number) => cell.entities.find((e) => e.name === "transport-belt" && e.x === x && e.y === y)?.dir
    const e = 4 * count + 1.5
    eq([belt(e, 16.5), belt(e, 15.5), belt(e, 17.5), belt(e + 1, 16.5)].join(","), [12, 8, 0, undefined].join(","), "steel from the north, circuits from the south")
    eq([belt(1.5, 17.5), belt(1.5, 16.5), belt(1.5, 18.5), belt(0.5, 17.5)].join(","), [4, 8, 0, undefined].join(","), "engines from the north, batteries from the south")
    eq(belt(2.5, 16.5), undefined, "steel and circuits do not run on into the engines")
  }
})

test("robot cell includes the first roboport and still rates its robots", () => {
  const cell = robotCell(F, { count: 2, buffer: "iron-chest", roboport: "roboport" })
  eq(cell.entities.filter((e) => e.name === "roboport").length, 1, "one roboport")
  eq(cell.entities.filter((e) => e.buffer === true).length, 2, "a buffer chest per robot assembler")
  ok(rateOf(cell.rates.outputs, "construction-robot") > 0, "robots still leave into the buffer chests")
  ok(rateOf(cell.rates.inputs, "electricity") > 0, "the roboport draws power")
  const hub = robotCell(F, { count: 2, buffer: "iron-chest", roboport: "roboport", storage: 2 })
  eq(hub.entities.filter((e) => e.name === "storage-chest").length, 2, "P53: the hub cell holds two storage chests")
  eq(hub.footprint.w, cell.footprint.w, "beside the roboport, in the same footprint")
})

test("a smelter's maximum is the input lane's ore rate, rounded to furnace units", () => {
  eq(smelterMaxFurnaces(F, "iron-plate", "stone-furnace"), 24, "yellow belt, stone furnace: 24")
  eq(smelterMaxFurnaces(F, "copper-plate", "stone-furnace"), 24, "copper: 24")
  eq(smelterMaxFurnaces(F, "steel-plate", "stone-furnace"), 24, "steel (5 plates per craft): 24")
})

run("cells")
