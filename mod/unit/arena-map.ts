// Synthetic starting area for the T1 build-out. The planner sees the resource type;
// amounts are scenario data, and the arena's scheduled events drive depletion.
import { keyX, keyY, rectContains, Rect, TerrainView, tkey, Vec } from "../src/planner/grid"
import { fixtureView } from "./replay-terrain"

export const MAP_REGION: Rect = { x: -256, y: -256, w: 512, h: 512 }
export const MAP_CENTER: Vec = { x: 0, y: 0 }
export const DEFAULT_SEED = 3333

interface Deposit extends Vec {
  item: string
  amount: number
  patch: string
}

interface Well extends Deposit {
  perSecond: number
}

export interface ArenaMap {
  view: TerrainView
  ore: Deposit[]
  water: Vec[]
  oil: Well[][]
  deplete(item: string, rect: Rect): number
}

// The large patches are the starting deposits. Smaller deposits give the exhaustion
// events a second site, with room for the planner to choose how to reach it.
const PATCHES: [string, number, number, number, number][] = [
  ["iron-ore", -48, -25, 23, 17], ["copper-ore", 44, -25, 20, 16],
  ["coal", -43, 42, 21, 16], ["stone", 38, 43, 14, 11],
  ["iron-ore", -113, 4, 23, 16], ["copper-ore", 110, 4, 21, 17],
  ["coal", -104, 77, 18, 15], ["stone", 96, 68, 15, 13],
]

export function newArenaMap(seed: number): ArenaMap {
  // Park–Miller. The multiplication stays below the exact-integer limit of Lua 5.2 doubles.
  let rng = seed % 2147483646 + 1
  const random = (): number => {
    rng = (rng * 16807) % 2147483647
    return rng / 2147483647
  }
  const offset = (radius: number): number => math.floor(random() * (2 * radius + 1)) - radius
  const ore: Deposit[] = []
  const resources: Record<number, Deposit> = {}
  const oreKeys: Record<string, number[]> = {}
  const add = (tile: Deposit): void => {
    const k = tkey(tile.x, tile.y)
    resources[k] = tile
    const keys = (oreKeys[tile.item] ??= [])
    keys.push(k)
  }
  for (let i = 0; i < PATCHES.length; i++) {
    const [item, x, y, rx, ry] = PATCHES[i]
    const cx = x + offset(5)
    const cy = y + offset(5)
    for (let dy = -ry; dy <= ry; dy++) {
      for (let dx = -rx; dx <= rx; dx++) {
        const dist = (dx / rx) ** 2 + (dy / ry) ** 2
        if (dist > 0.9 + random() * 0.1) continue
        const tile = { x: cx + dx, y: cy + dy, item, patch: `${item}-${i}`, amount: math.floor(200 + (1 - dist) * 600 + random() * 120) }
        ore.push(tile)
        add(tile)
      }
    }
  }

  const oil: Well[][] = []
  for (const [x, y] of [[77, -80], [120, -93], [151, -56]]) {
    const cx = x + offset(4)
    const cy = y + offset(4)
    const field: Well[] = []
    for (const [dx, dy] of [[0, 0], [7, -3], [10, 4], [3, 7], [-5, 5], [-7, -2]]) {
      const yieldPercent = 100 + math.floor(random() * 151)
      const well = { x: cx + dx, y: cy + dy, item: "crude-oil", patch: `oil-${oil.length}`, amount: yieldPercent * 3000, perSecond: yieldPercent / 10 }
      add(well)
      ore.push(well)
      field.push(well)
    }
    oil.push(field)
  }

  const water: Vec[] = []
  const blocks: string[] = []
  const { x, y, w, h } = MAP_REGION
  const northShore = 62 + offset(4)
  for (let ty = y; ty < y + h; ty++) {
    const row: string[] = []
    for (let tx = x; tx < x + w; tx++) {
      // A lake with a broad straight north shore for repeated steam blocks.
      const wet = ty >= northShore && (tx / 69) ** 2 + ((ty - northShore - 11) / 28) ** 2 <= 1
      row.push(wet ? "~" : ".")
      if (wet) {
        water.push({ x: tx, y: ty })
        delete resources[tkey(tx, ty)]
      }
    }
    blocks.push(row.join(""))
  }
  const landDeposits = ore.filter((tile) => resources[tkey(tile.x, tile.y)] !== undefined)
  const base = fixtureView({ origin: MAP_REGION, blocks, ores: [] })
  const view: TerrainView = {
    block: (tx, ty) => base.block(tx, ty),
    ore: (tx, ty) => resources[tkey(tx, ty)]?.item,
    oreTiles: (item, rect) => (oreKeys[item] ?? []).filter((k) => resources[k] !== undefined && rectContains(rect, keyX(k), keyY(k))),
  }
  return {
    view, ore: landDeposits, water, oil,
    deplete: (item, rect) => {
      // Exhaust the deposit tapped by the selected mine, including the patch outside its footprint.
      const source = landDeposits.find((tile) => tile.item === item && tile.amount > 0 && rectContains(rect, tile.x, tile.y))
      if (source === undefined) return 0
      let removed = 0
      for (const tile of landDeposits) {
        if (tile.patch !== source.patch || tile.amount === 0) continue
        tile.amount = 0
        delete resources[tkey(tile.x, tile.y)]
        removed++
      }
      return removed
    },
  }
}
