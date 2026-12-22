// Tunnels that a module's own underground pieces would cut (B406). A leaf: `layout.ts` and `fluids.ts` both import it.
// Pure: no Factorio globals.

import { ModuleDef, ModuleEntity } from "../modules/types"
import { tkey, Vec } from "./grid"
import type { LayoutState } from "./layout"

// B406 (rx10 seed 7587711, 6.7 h to the end): an underground end pairs with the nearest facing one on its line, so a
// module's own underground pieces standing between a route's two ends take over both and cut the tunnel. A sulfuric acid
// plant was placed over the crude trunk's pipe-to-ground pair (985,177)-(985,187) with its own pair at (985,179) and
// (985,181): every entity stood, no crude passed, sulfur and four oil complexes starved for 5 h. The router never tunnels
// under a module; nothing kept a module off a tunnel. Only pieces on the tunnel's line and axis cut it: a module without
// them may stand over any tunnel.

/** The module pipe's open direction, or -1 for all sides of a plain pipe. */
export function modulePipeDirection(def: ModuleDef, e: ModuleEntity): number | undefined {
  if (e.name === "pipe" || e.name === def.params?.pipe) return -1
  if (e.name === def.params?.pipeToGround || string.find(e.name, "pipe-to-ground", 1, true)[0] !== undefined) return math.floor((e.dir ?? 0) / 4) % 4
  return undefined
}

/** One underground piece of a module (belt or pipe): its local tile and the axis it runs along (0 = N/S, 1 = E/W). */
export interface TunnelEnd {
  x: number
  y: number
  axis: number
  pipe: boolean
}

/** The module's own underground ends, in local tiles. */
export function moduleTunnelEnds(def: ModuleDef): TunnelEnd[] {
  const out: TunnelEnd[] = []
  for (const e of def.entities) {
    const pipeDir = modulePipeDirection(def, e)
    const pipe = pipeDir !== undefined && pipeDir !== -1
    if (!pipe && e.ioType === undefined) continue
    const dir = pipe ? pipeDir : math.floor((e.dir ?? 0) / 4)
    out.push({ x: math.floor(e.x), y: math.floor(e.y), axis: dir % 2, pipe })
  }
  return out
}

/** The route whose tunnel covers a tile, by tile, for each kind and axis (`tunnelMap`). */
export type TunnelMaps = Record<number, string>[]

function tunnelMap(pipe: boolean, axis: number): number {
  return (pipe ? 2 : 0) + axis
}

/** Every tile the routes' tunnels cover, both ends included. */
export function routeTunnelMaps(state: LayoutState): TunnelMaps {
  const maps: TunnelMaps = [{}, {}, {}, {}]
  for (const rid of state.routeOrder) {
    const steps = state.routes[rid]?.steps
    if (steps === undefined) continue
    for (let i = 0; i + 1 < steps.length; i++) {
      const a = steps[i]
      if (a.kind !== "ug-in" && a.kind !== "pipe-ug-in") continue
      const b = steps[i + 1]
      const map = maps[tunnelMap(a.kind === "pipe-ug-in", a.dir % 2)]
      for (let x = math.min(a.x, b.x); x <= math.max(a.x, b.x); x++) for (let y = math.min(a.y, b.y); y <= math.max(a.y, b.y); y++) map[tkey(x, y)] = rid
    }
  }
  return maps
}

/** The first route whose tunnel the ends would cut with their module at `origin`, or undefined. */
export function tunnelCut(ends: TunnelEnd[], origin: Vec, maps: TunnelMaps): string | undefined {
  for (const e of ends) {
    const rid = maps[tunnelMap(e.pipe, e.axis)][tkey(origin.x + e.x, origin.y + e.y)]
    if (rid !== undefined) return rid
  }
  return undefined
}

/** Every route whose tunnel the ends cut, with the tile where. */
export function tunnelCuts(ends: TunnelEnd[], origin: Vec, maps: TunnelMaps): Record<string, Vec> {
  const out: Record<string, Vec> = {}
  for (const e of ends) {
    const at = { x: origin.x + e.x, y: origin.y + e.y }
    const rid = maps[tunnelMap(e.pipe, e.axis)][tkey(at.x, at.y)]
    if (rid !== undefined) out[rid] ??= at
  }
  return out
}
