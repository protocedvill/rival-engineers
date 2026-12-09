import { Design, DesignContext, DesignNode, maximumModuleRate } from "../src/strategy/design"

export interface Complexity {
  modules: number
  minimumModules: number
  modulesAboveMinimum: number
  duplicates: number
  duplicated: Record<string, number>
  aboveByItem: Record<string, number>
  mines: number
  minimumMines: number
  powerBlocks: number
  minimumPowerBlocks: number
}

function production(n: DesignNode): boolean {
  return n.kind === "module" && n.generatedStock !== true
}

/** A capacity-only bound for the active graph, using its rates and the generator catalogue. */
export function complexity(ctx: DesignContext, d: Design): Complexity {
  const score: Complexity = {
    modules: 0, minimumModules: 0, modulesAboveMinimum: 0, duplicates: 0, duplicated: {}, aboveByItem: {},
    mines: 0, minimumMines: 0, powerBlocks: 0, minimumPowerBlocks: 0,
  }
  const groups: Record<string, { count: number; need: number; capacity: number; kind: string }> = {}
  const caps: Record<string, number> = {}
  for (const n of d.nodes) {
    const kind = production(n) ? "module" : n.kind
    if (kind !== "module" && kind !== "outpost" && kind !== "power") continue
    if (kind === "power" && n.need <= 0) continue
    const group = (groups[`${kind}|${n.item}`] ??= { count: 0, need: 0, capacity: 0, kind })
    const key = `${n.generator}|${n.item}`
    const cap = caps[key] ?? (caps[key] = maximumModuleRate(ctx, n.generator, n.item))
    group.count++
    group.need += n.need
    group.capacity = math.max(group.capacity, cap)
  }
  for (const key of Object.keys(groups).sort()) {
    const g = groups[key]
    const item = string.sub(key, g.kind.length + 2)
    const minimum = g.capacity > 0 ? math.ceil(g.need / g.capacity - 1e-9) : g.count
    if (g.kind === "outpost") {
      score.mines += g.count
      score.minimumMines += minimum
    } else if (g.kind === "power") {
      score.powerBlocks += g.count
      score.minimumPowerBlocks += minimum
    } else {
      score.modules += g.count
      score.minimumModules += minimum
      const excess = math.max(0, g.count - minimum)
      score.modulesAboveMinimum += excess
      if (excess > 0) score.aboveByItem[item] = excess
      if (g.count > 1) {
        score.duplicates += g.count - 1
        score.duplicated[item] = g.count
      }
    }
  }
  return score
}
