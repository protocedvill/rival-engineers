import { expandModule, expandMoves } from "../src/modules/build"
import { portOutsideTile } from "../src/modules/geometry"
import { assemblerRow, chemRow, circuitBlock, engineCell, labArray, miningOutpost, redLine, smelterColumn, steamBlock } from "../src/modules/generators"
import { connectionId, moduleId } from "../src/shared/ids"
import { beltTiers } from "../src/planner/capacity"
import { FREE, TerrainView, UNKNOWN } from "../src/planner/grid"
import { interruptingPickups, planGrowth } from "../src/planner/grow"
import { commitModule, LayoutState, newLayout, PlacedModule } from "../src/planner/layout"
import { ConnectionRequest, newRoutingJob, runJob } from "../src/planner/plan"
import { selectPolicy } from "../src/planner/policy"
import { ModuleDef } from "../src/modules/types"
import { eq, ok, run, test } from "./harness"
import { vanillaFacts as F } from "./vanilla-facts"

// proto/flexible-belts: one smelter feeds three gear rows over a splitter-tapped trunk. Each row grows by one unit; the
// pickups are compared for tail-fed (today) and head-fed rows, with the full tap-group rip (today) and tap-leg-only.

const TIER = beltTiers(F)[0]
const TAP = { ...selectPolicy("early-compact", {}), topology: "splitter-tap" as const }

function free(w: number, h: number): TerrainView {
  return { block: (x, y) => (x < 0 || y < 0 || x >= w || y >= h ? UNKNOWN : FREE), ore: () => undefined }
}

function place(l: LayoutState, id: string, def: ModuleDef, x: number, y: number): void {
  const m: PlacedModule = { id: moduleId(id), canonical: def, def, transform: { rot: 0, mirror: false }, origin: { x, y }, rect: { x, y, w: def.footprint.w, h: def.footprint.h }, fixed: true }
  commitModule(l, m, F, 2)
}

function scenario(headFed: boolean): LayoutState {
  const l = newLayout()
  place(l, "smelt", smelterColumn(F, { recipe: "iron-plate", furnaces: 8 }), 6, 10)
  for (const [i, id] of ["a", "b", "c"].entries()) place(l, id, assemblerRow(F, { recipe: "iron-gear-wheel", count: 2, headFed }), 40, 8 + i * 16)
  const conns: ConnectionRequest[] = ["a", "b", "c"].map((id) => ({ id: connectionId(`plates-${id}`), from: { module: "smelt", port: "out" }, to: { module: id, port: "in-iron-plate" } }))
  const job = runJob(newRoutingJob({ modules: [], connections: conns, center: { x: 50, y: 40 }, region: { x: 0, y: 0, w: 110, h: 80 } }, TIER, l), free(110, 80), F, TAP)
  eq(job.phase, "done", `routed (${headFed ? "head" : "tail"}-fed)`)
  return job.layout
}

// B344: [name, module, head-fed]. Head-fed generators keep every belt/pipe port where it is when they grow; the others
// (not converted yet) are listed so the table shows what is left.
const samples: [string, ModuleDef, boolean][] = [
  ["smelter", smelterColumn(F, { recipe: "iron-plate", furnaces: 4 }), true],
  ["smelter buffer", smelterColumn(F, { recipe: "copper-plate", furnaces: 4, buffer: "iron-chest" }), true],
  ["mine", miningOutpost(F, { resource: "iron-ore", rows: 2, sides: 2 }), true],
  ["row gear", assemblerRow(F, { recipe: "iron-gear-wheel", count: 2 }), true],
  ["row green", assemblerRow(F, { recipe: "logistic-science-pack", count: 2 }), true],
  ["row cable", assemblerRow(F, { recipe: "copper-cable", count: 2 }), true],
  ["row gear buffer", assemblerRow(F, { recipe: "iron-gear-wheel", count: 4, buffer: "iron-chest" }), true],
  ["row engines", assemblerRow(F, { recipe: "engine-unit", count: 2, machine: "assembling-machine-2" }), true],
  ["row adv circuits", assemblerRow(F, { recipe: "advanced-circuit", count: 4, machine: "assembling-machine-2" }), true],
  ["row blue", assemblerRow(F, { recipe: "chemical-science-pack", count: 2, machine: "assembling-machine-2" }), true],
  ["steam", steamBlock(F, { boilers: 1 }), true],
  ["steam inland", steamBlock(F, { boilers: 2, water: "pipe" }), true],
  ["red line", redLine(F, { units: 1 }), true],
  ["red line buffered", redLine(F, { units: 1, buffer: "iron-chest" }), true],
  ["circuit block", circuitBlock(F, { units: 1 }), true],
  ["labs 1", labArray(F, { labs: 4, packs: ["automation-science-pack"] }), true],
  ["labs 2", labArray(F, { labs: 4, packs: ["automation-science-pack", "logistic-science-pack"] }), true],
  ["labs 3", labArray(F, { labs: 4, packs: ["automation-science-pack", "logistic-science-pack", "chemical-science-pack"] }), true],
  ["row frames", assemblerRow(F, { recipe: "flying-robot-frame", count: 2, machine: "assembling-machine-2" }), true],
  ["row electric engines", assemblerRow(F, { recipe: "electric-engine-unit", count: 2, machine: "assembling-machine-2" }), true],
  ["circuit block buffer", circuitBlock(F, { units: 1, buffer: "iron-chest" }), true],
  ["adv circuit block", circuitBlock(F, { units: 1, recipe: "advanced-circuit", machine: "assembling-machine-2" }), true],
  ["engine cell", engineCell(F, { count: 2 }), true],
  ["engine cell buffer", engineCell(F, { count: 2, buffer: "iron-chest" }), true],
  ["chem plastic", chemRow(F, { recipe: "plastic-bar", chemPlants: 1 }), true],
  ["chem sulfur", chemRow(F, { recipe: "sulfur", chemPlants: 1 }), true],
  ["chem plastic buffer", chemRow(F, { recipe: "plastic-bar", chemPlants: 1, buffer: "iron-chest" }), true],
  ["chem lubricant", chemRow(F, { recipe: "lubricant", chemPlants: 1 }), true],
  ["chem sulfuric acid", chemRow(F, { recipe: "sulfuric-acid", chemPlants: 1 }), true],
]

test("B344: head-fed generators keep every port when they grow; ports stay on the edge, outside tiles outside", () => {
  const lines: string[] = []
  for (const [name, def, head] of samples) {
    const spec = def.expand
    if (spec === undefined || spec.maxUnits <= 0) {
      lines.push(`${name}: no growth`)
      continue
    }
    const grown = expandModule(def, 1, F)
    const shift = expandMoves(def, 1).originShift
    const moved: string[] = []
    for (const p of def.ports) {
      const q = grown.ports.find((x) => x.id === p.id)!
      // A head growth shifts the origin back: a port that stays in the world moves by the shift within the module.
      if (q.pos.x - shift.x !== p.pos.x || q.pos.y - shift.y !== p.pos.y) moved.push(p.id)
      eq(q.dir, p.dir, `${name}: ${p.id} direction stays fixed`)
      if (p.kind === "power") continue
      const o = portOutsideTile(q)
      ok(math.floor(o.x) < 0 || math.floor(o.y) < 0 || math.floor(o.x) >= grown.footprint.w || math.floor(o.y) >= grown.footprint.h, `${name}: ${p.id} outside tile ${o.x},${o.y} is outside the grown module`)
    }
    lines.push(`${name}: ${moved.length === 0 ? "no port moves" : `moves ${moved.join(" ")}`}${head ? "" : " (not head-fed yet)"}`)
    if (head) eq(moved.join(" "), "", `${name}: no port moves`)
  }
  print("[growth-ports]\n" + lines.join("\n"))
})

test("B343/B344: a head-fed row grows keeping every route; a tail-fed tap reroutes only its own leg", () => {
  const lines: string[] = []
  for (const headFed of [false, true]) {
    const l = scenario(headFed)
    for (const id of ["a", "b", "c"]) {
      const g = planGrowth(l, free(110, 80), F, TAP, TIER, id, 1)
      ok(g.ok, `${headFed ? "head" : "tail"}-fed ${id} grows: ${g.reason}`)
      lines.push(`${headFed ? "head-fed" : "tail-fed"} grow ${id}: picks up ${g.remove.length}, ${interruptingPickups(l, id, g.remove).length} of other flows, reroutes ${g.rerouted.join(" ")}${g.keptWhy !== undefined ? ` [${g.keptWhy}]` : " [routes kept]"}`)
      if (headFed) {
        eq(g.remove.length, 0, `head-fed ${id}: nothing picked up`)
        eq(g.rerouted.length, 0, `head-fed ${id}: no route rerouted`)
      } else {
        // B343: a tail-fed consumer fed by a tap reroutes its own leg (and the taps hanging off that leg); the trunk's
        // root connection stays.
        const mine = l.routeOrder.find((rid) => l.routes[rid].to.module === id)!
        const root = l.routeOrder.find((rid) => l.routes[rid].tapOf === undefined)!
        if (l.routes[mine].tapOf !== undefined) ok(g.rerouted.indexOf(l.routes[root].conn) < 0, `tail-fed ${id}: the trunk ${l.routes[root].conn} stays (${g.rerouted.join(" ")})`)
        ok(g.rerouted.indexOf(`plates-${id}`) >= 0, `tail-fed ${id}: its own connection rerouted`)
      }
    }
  }
  print("[growth-scenario]\n" + lines.join("\n"))
})

run("growth-ports")
