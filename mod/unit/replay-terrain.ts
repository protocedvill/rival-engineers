import { FREE, TerrainView, UNKNOWN, Vec } from "../src/planner/grid"

export interface TerrainRows {
  origin: Vec
  blocks: string[]
  ores: string[]
}

const BLOCKS: Record<string, number> = { ".": 0, T: 1, R: 2, "#": 3, X: 4, "~": 5, C: 6, "?": 7 }
const ORES: Record<string, string> = { i: "iron-ore", c: "copper-ore", k: "coal", s: "stone" }

export function fixtureView(fx: TerrainRows): TerrainView {
  const at = (rows: string[], x: number, y: number): string | undefined => {
    const row = rows[y - fx.origin.y]
    const i = x - fx.origin.x
    if (row === undefined || i < 0 || i >= row.length) return undefined
    return string.sub(row, i + 1, i + 1)
  }
  return {
    block: (x, y) => {
      const c = at(fx.blocks, x, y)
      return c === undefined ? UNKNOWN : (BLOCKS[c] ?? FREE)
    },
    ore: (x, y) => {
      const c = at(fx.ores, x, y)
      return c === undefined ? undefined : ORES[c]
    },
  }
}
