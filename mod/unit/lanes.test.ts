import { ModuleDef } from "../src/modules/types"
import { assemblerRow, chemRow, circuitBlock, engineCell, fluidChain, labArray, redLine, robotCell, smelterColumn, steamBlock } from "../src/modules/generators"
import { ok, run, test } from "./harness"
import { vanillaFacts as F } from "./vanilla-facts"

// B554: a module's input belts may bring their item on both lanes. Each lane of each belt inside the module must then
// still carry one input only: a second item that has to join a lane the first one fills waits at its port for good.

type Lanes = [Record<string, boolean>, Record<string, boolean>]
interface Tile {
  dir: number
  under?: "input" | "output"
  lanes: Lanes
}

const step: Record<number, [number, number]> = { [0]: [0, -1], [4]: [1, 0], [8]: [0, 1], [12]: [-1, 0] }
const key = (x: number, y: number) => `${Math.floor(x)},${Math.floor(y)}`

/** Every place where two inputs share a lane when all of them come on both lanes, as "x,y left|right: a+b". */
export function sharedLanes(def: ModuleDef): string[] {
  const tiles: Record<string, Tile> = {}
  const feeds: { x: number; y: number; dir: number; lanes: Lanes }[] = []
  const at: { x: number; y: number; t: Tile }[] = []
  for (const e of def.entities) {
    const kind = F.entity(e.name)?.type
    if (kind === "splitter" || e.name === "splitter") {
      // Two tiles across its direction; what comes in on either side leaves on both.
      const lanes: Lanes = [{}, {}]
      const [dx, dy] = step[e.dir ?? 0]
      for (const k of [-0.5, 0.5]) {
        const t: Tile = { dir: e.dir ?? 0, lanes }
        tiles[key(e.x + k * dy, e.y + k * dx)] = t
        at.push({ x: e.x + k * dy, y: e.y + k * dx, t })
      }
      continue
    }
    if (kind !== "transport-belt" && kind !== "underground-belt") continue
    const t: Tile = { dir: e.dir ?? 0, under: e.ioType, lanes: [{}, {}] }
    tiles[key(e.x, e.y)] = t
    at.push({ x: e.x, y: e.y, t })
  }
  for (const p of def.ports) {
    if (p.kind !== "belt-in") continue
    const both: Lanes = [{ [p.item!]: true }, { [p.item!]: true }]
    feeds.push({ x: p.pos.x, y: p.pos.y, dir: p.dir, lanes: both })
  }
  // Where each belt delivers: the next tile, or an underground entrance's exit.
  for (const { x, y, t } of at) {
    const [dx, dy] = step[t.dir]
    if (t.under !== "input") {
      if (tiles[key(x + dx, y + dy)] !== undefined) feeds.push({ x: x + dx, y: y + dy, dir: t.dir, lanes: t.lanes })
      continue
    }
    for (let k = 1; k <= 5; k++) {
      const o = tiles[key(x + k * dx, y + k * dy)]
      if (o !== undefined && o.under === "output" && o.dir === t.dir) {
        feeds.push({ x: x + k * dx, y: y + k * dy, dir: t.dir, lanes: t.lanes })
        break
      }
    }
  }
  const into: Record<string, { side: number; lanes: Lanes }[]> = {}
  for (const f of feeds) {
    const t = tiles[key(f.x, f.y)]
    if (t === undefined) continue
    const side = (f.dir - t.dir + 16) % 16 // 0 straight, 4 from the left, 12 from the right, 8 head on
    if (side !== 8) (into[key(f.x, f.y)] ??= []).push({ side, lanes: f.lanes })
  }
  for (let changed = true; changed; ) {
    changed = false
    for (const { x, y, t } of at) {
      const from = into[key(x, y)] ?? []
      const curve = from.length === 1 && t.under === undefined
      for (const f of from) {
        for (const lane of [0, 1]) {
          const to = f.side === 0 || curve ? lane : f.side === 4 ? 0 : 1
          for (const [item] of pairs(f.lanes[lane])) {
            if (t.lanes[to][item as string]) continue
            t.lanes[to][item as string] = true
            changed = true
          }
        }
      }
    }
  }
  const out: string[] = []
  for (const { x, y, t } of at) {
    for (const lane of [0, 1]) {
      const items: string[] = []
      for (const [item] of pairs(t.lanes[lane])) items.push(item as string)
      if (items.length > 1) out.push(`${x},${y} ${lane === 0 ? "left" : "right"}: ${items.sort().join("+")}`)
    }
  }
  return out
}

const report: string[] = []
function check(def: ModuleDef): void {
  const bad = sharedLanes(def)
  if (bad.length > 0) report.push(`${def.id}: ${bad.length} (${bad.slice(0, 2).join("; ")})`)
}

test("B554: the check finds a full belt that enters straight where another item joins from the side", () => {
  const belt = (x: number, y: number, dir: number) => ({ name: "transport-belt", x, y, dir })
  const port = (id: string, x: number, y: number, dir: number) => ({ id, kind: "belt-in", pos: { x, y }, dir, item: id })
  const def = (entities: unknown[], ports: unknown[]) => ({ id: "t", entities, ports }) as unknown as ModuleDef
  // The robot cell before the fix: steel straight, circuits from the south.
  const straight = def([belt(2.5, 0.5, 12), belt(1.5, 0.5, 12), belt(2.5, 1.5, 0)], [port("steel", 2.5, 0.5, 12), port("circuit", 2.5, 1.5, 0)])
  ok(sharedLanes(straight).join("; ") === "2.5,0.5 left: circuit+steel; 1.5,0.5 left: circuit+steel", sharedLanes(straight).join("; "))
  const sides = def([belt(2.5, 1.5, 12), belt(1.5, 1.5, 12), belt(2.5, 2.5, 0), belt(2.5, 0.5, 8)], [port("steel", 2.5, 0.5, 8), port("circuit", 2.5, 2.5, 0)])
  ok(sharedLanes(sides).length === 0, sharedLanes(sides).join("; "))
})

test("B554: with every input on both lanes, no lane of any generated module carries two inputs", () => {
  for (const headFed of [0, 1]) {
    for (const buffer of ["", "iron-chest"]) {
      const h = { headFed, buffer }
      for (const recipe of ["iron-gear-wheel", "copper-cable", "electronic-circuit", "transport-belt", "inserter", "automation-science-pack", "logistic-science-pack", "chemical-science-pack", "engine-unit", "advanced-circuit", "flying-robot-frame", "roboport", "passive-provider-chest", "storage-chest", "assembling-machine-1", "assembling-machine-2", "medium-electric-pole", "solar-panel", "pumpjack", "splitter", "fast-splitter", "electric-engine-unit"]) {
        for (const count of [2, 4]) check(assemblerRow(F, { recipe, count, machine: "assembling-machine-2", ...h }))
      }
      for (const units of [1, 2]) {
        check(circuitBlock(F, { units, ...h }))
        check(circuitBlock(F, { recipe: "advanced-circuit", units, machine: "assembling-machine-2", ...h }))
      }
      check(redLine(F, { units: 2, ...h }))
      for (const count of [2, 4]) check(engineCell(F, { count, machine: "assembling-machine-2", ...h }))
      for (const recipe of ["plastic-bar", "sulfur", "sulfuric-acid", "battery"]) check(chemRow(F, { recipe, chemPlants: 2, ...h }))
    }
    for (const recipe of ["iron-plate", "copper-plate", "steel-plate", "stone-brick"]) check(smelterColumn(F, { recipe, furnaces: 8, headFed }))
    for (const packs of [["automation-science-pack"], ["automation-science-pack", "logistic-science-pack"], ["automation-science-pack", "logistic-science-pack", "chemical-science-pack"]]) check(labArray(F, { labs: 4, packs, headFed }))
    check(steamBlock(F, { boilers: 2, headFed }))
  }
  for (const count of [2, 4]) check(robotCell(F, { count }))
  for (const recipe of ["plastic-bar", "sulfur"]) check(fluidChain(F, { recipe, chemPlants: 1, refineries: 1 }))
  const curated = require("modules.curated_data") as Record<string, ModuleDef>
  let hand = 0
  for (const [, def] of pairs(curated)) {
    check(def)
    hand++
  }
  ok(hand >= 3, `${hand} hand-designed modules`)
  for (const l of report) print(`  SHARED ${l}`)
  ok(report.length === 0, `${report.length} modules`)
})

run("lanes")
