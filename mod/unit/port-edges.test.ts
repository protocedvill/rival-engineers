import { expandModule } from "../src/modules/build"
import { assemblerRow, bufferSink, circuitBlock, fluidChain, labArray, miningOutpost, pumpjackField, redLine, robotCell, smelterColumn, solarField, steamBlock, waterPump } from "../src/modules/generators"
import { portOutsideTile } from "../src/modules/geometry"
import { ModuleDef } from "../src/modules/types"
import { ok, run, test } from "./harness"
import { vanillaFacts as F } from "./vanilla-facts"

// T1: every belt and pipe port of every generator sits on its module's footprint and its outside tile (where a route
// starts or arrives) lies outside it. A port whose outside tile is inside the module can never be routed to (the first
// M7 soak: the three-ingredient row's lane input moved inside when the row grew a ninth row; engines "no path").

const RED = "automation-science-pack"
const GREEN = "logistic-science-pack"
const BLUE = "chemical-science-pack"

const samples: [string, ModuleDef][] = [
  ["smelter", smelterColumn(F, { recipe: "iron-plate", furnaces: 4 })],
  ["mine", miningOutpost(F, { resource: "iron-ore", rows: 2, sides: 2 })],
  ["steam", steamBlock(F, { boilers: 1 })],
  ["steam overflow (B336)", steamBlock(F, { boilers: 1, fuel: "solid-fuel", overflow: "iron-chest" })],
  ["row 1", assemblerRow(F, { recipe: "iron-gear-wheel", count: 2 })],
  ["row 2", assemblerRow(F, { recipe: "transport-belt", count: 2 })],
  ["row 3 engines", assemblerRow(F, { recipe: "engine-unit", count: 2, machine: "assembling-machine-2" })],
  ["row 3 advanced circuits", assemblerRow(F, { recipe: "advanced-circuit", count: 4, machine: "assembling-machine-2" })],
  ["red line", redLine(F, { units: 1 })],
  ["red line buffered", redLine(F, { recipe: "transport-belt", units: 1, buffer: "iron-chest" })],
  ["circuit block", circuitBlock(F, { units: 1 })],
  ["labs 2", labArray(F, { labs: 4, packs: [RED, GREEN] })],
  ["labs 3", labArray(F, { labs: 4, packs: [RED, GREEN, BLUE] })],
  ["plastic", fluidChain(F, { recipe: "plastic-bar", chemPlants: 2, refineries: 2 })],
  ["sulfur", fluidChain(F, { recipe: "sulfur", chemPlants: 1, refineries: 1 })],
  ["water", waterPump(F, {})],
  ["field", pumpjackField(F, { wells: [{ x: 0, y: 0, perSecond: 10 }, { x: 6, y: 1, perSecond: 10 }] })],
  ["robot cell", robotCell(F, { count: 2, buffer: "iron-chest", roboport: "roboport" })],
  ["solar", solarField(F, { units: 1 })],
  ["solar rows", solarField(F, { units: 8, rows: 2 })],
  ["solar rows grown", expandModule(solarField(F, { units: 8, rows: 2 }), 2, F)],
  ["buffer sink", bufferSink(F, { item: "plastic-bar", buffer: "iron-chest" })],
  ["solar grown", expandModule(solarField(F, { units: 1 }), 2, F)],
]

test("every belt and pipe port is on the footprint with its outside tile outside", () => {
  for (const [name, def] of samples) {
    const { w, h } = def.footprint
    for (const p of def.ports) {
      if (p.kind !== "belt-in" && p.kind !== "belt-out" && p.kind !== "pipe-in" && p.kind !== "pipe-out") continue
      const x = math.floor(p.pos.x)
      const y = math.floor(p.pos.y)
      ok(x >= 0 && y >= 0 && x < w && y < h, `${name} ${p.id}: port tile ${x},${y} inside ${w}x${h}`)
      const o = portOutsideTile(p)
      const ox = math.floor(o.x)
      const oy = math.floor(o.y)
      ok(ox < 0 || oy < 0 || ox >= w || oy >= h, `${name} ${p.id}: outside tile ${ox},${oy} is inside ${w}x${h}`)
    }
  }
})

/** B238 (open for these): modules known to have a sealed pocket, and how many tiles; any other pocket fails. */
const KNOWN_POCKETS: Record<string, number> = { "labs 2": 2, "labs 3": 2, plastic: 11, sulfur: 3, "robot cell": 8 }

/** Entity types a character walks over (belts). Everything else is treated as blocking: conservative. */
const WALKABLE: Record<string, boolean> = { "transport-belt": true }

test("no generated module has a walkable pocket the crew could seal itself into", () => {
  const bad: string[] = []
  // Bench seed 3333: the solar field's walkway between two poles was closed on every side; a member who went in to
  // place accumulators placed the closing pole, was boxed in, picked it up again, and looped. Every free tile of a
  // footprint must connect to its edge.
  for (const [name, def] of samples) {
    const { w, h } = def.footprint
    const blocked: Record<number, boolean> = {}
    for (const e of def.entities) {
      const f = F.entity(e.name)
      if (f === undefined || WALKABLE[f.type] === true) continue
      const turned = e.dir === 4 || e.dir === 12
      const ew = turned ? f.tileH : f.tileW
      const eh = turned ? f.tileW : f.tileH
      for (let x = math.floor(e.x - ew / 2 + 0.01); x < e.x + ew / 2 - 0.01; x++) for (let y = math.floor(e.y - eh / 2 + 0.01); y < e.y + eh / 2 - 0.01; y++) blocked[y * 10000 + x] = true
    }
    const seen: Record<number, boolean> = {}
    const queue: [number, number][] = []
    for (let x = 0; x < w; x++) for (let y = 0; y < h; y++) {
      if ((x === 0 || y === 0 || x === w - 1 || y === h - 1) && blocked[y * 10000 + x] !== true) {
        seen[y * 10000 + x] = true
        queue.push([x, y])
      }
    }
    for (let i = 0; i < queue.length; i++) {
      const [x, y] = queue[i]
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + dx
        const ny = y + dy
        const k = ny * 10000 + nx
        if (nx < 0 || ny < 0 || nx >= w || ny >= h || seen[k] === true || blocked[k] === true) continue
        seen[k] = true
        queue.push([nx, ny])
      }
    }
    const pockets: string[] = []
    for (let x = 0; x < w; x++) for (let y = 0; y < h; y++) if (blocked[y * 10000 + x] !== true && seen[y * 10000 + x] !== true) pockets.push(`${x},${y}`)
    if (pockets.length > (KNOWN_POCKETS[name] ?? 0)) bad.push(`${name}: ${pockets.length} sealed free tiles: ${pockets.slice(0, 8).join(" ")}`)
  }
  ok(bad.length === 0, bad.join("; "))
})

run("port-edges")
