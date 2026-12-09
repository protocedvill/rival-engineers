// B157 phase 3: the fluid tiles a pipe of one item may not take. Placement lane checks used to treat a pipe port like a
// belt port: any free tile led out, even one that would join another fluid's line. These helpers give the lane probe the
// router's own mixing rule (B147/B151/B154), without the router's full map (own ports and trunk taps stay allowed).

import { DX, DY, tkey } from "./grid"
import { LayoutState, PlacedModule, PortRef, portOutside } from "./layout"
import type { ModuleDef, Port } from "../modules/types"

/** Engine default for fluid routes saved before their pipeline extent was recorded. */
export const DEFAULT_PIPELINE_EXTENT = 320

/** Plain pipes only. Underground ends and pumps connect along their own axis. */
export function plainRoutePipes(state: LayoutState): Record<number, string> {
  const out: Record<number, string> = {}
  for (const rid of state.routeOrder) {
    const r = state.routes[rid]
    if (r.fluid === undefined) continue
    for (const st of r.steps) if (st.kind === "pipe") out[tkey(st.x, st.y)] = r.fluid.name
  }
  return out
}

/** Plain pipe tiles of every fluid route, by tile → fluid name (the same map `PlacementSearch.fluidRoutes` caches). */
export function fluidRouteMap(state: LayoutState): Record<number, string> {
  const out: Record<number, string> = {}
  for (const rid of state.routeOrder) {
    const r = state.routes[rid]
    if (r === undefined || r.fluid === undefined) continue
    for (const k of r.tiles) out[k] = r.fluid.name
  }
  return out
}

/**
 * Tiles a pipe of `item` must not stand on: another fluid's route, and another fluid's pipe port outside tile plus its
 * one-tile moat (a plain pipe joins every neighbour, so a pipe beside it would mix — M7d.5 g198). The port tile itself is
 * inside its module's footprint. A same-item port is not a conflict: the pipe may join it.
 */
export function fluidConflicts(state: LayoutState, item: string, routes: Record<number, string> = fluidRouteMap(state)): Record<number, boolean> {
  const out: Record<number, boolean> = {}
  for (const [k, fluid] of pairs(routes)) if (fluid !== item) out[k as number] = true
  for (const m of state.modules) {
    for (const p of m.def.ports) {
      if ((p.kind !== "pipe-in" && p.kind !== "pipe-out") || p.item === undefined || p.item === item) continue
      const o = portOutside(m, p)
      out[tkey(o.x, o.y)] = true
      for (let d = 0; d < 4; d++) out[tkey(o.x + DX[d], o.y + DY[d])] = true
    }
  }
  return out
}

/** How far behind a pipe-to-ground end its partner may be (vanilla pipe-to-ground reach is 10 tiles between). */
const UG_PARTNER_REACH = 11

/** The pipes of module `def` in port `p`'s segment (module-local tile keys) and their run (plan.ts `moduleFluidRun`). */
export function defPortSegment(def: ModuleDef, p: Port): { run: number; tiles: Record<number, boolean> } {
  const pipes: Record<number, boolean> = {}
  // Pipe-to-ground ends by tile: their open side (the entity's direction, as the generators place them).
  const ug: Record<number, number> = {}
  for (const e of def.entities) {
    const k = tkey(math.floor(e.x), math.floor(e.y))
    if (e.name === "pipe" || e.name === def.params?.pipe) pipes[k] = true
    else if (e.name === def.params?.pipeToGround || string.find(e.name, "pipe-to-ground", 1, true)[0] !== undefined) ug[k] = math.floor((e.dir ?? 0) / 4) % 4
  }
  // An end's partner: the nearest end behind it facing the other way (span: tiles between, both ends included).
  const partner = (x: number, y: number, d: number): { x: number; y: number; span: number } | undefined => {
    for (let k = 1; k <= UG_PARTNER_REACH; k++) {
      const bx = x - DX[d] * k
      const by = y - DY[d] * k
      if (ug[tkey(bx, by)] === (d + 2) % 4) return { x: bx, y: by, span: k + 1 }
    }
    return undefined
  }
  let n = 0
  const seen: Record<number, boolean> = {}
  // Entries: a tile and the tile it is entered from (undefined for the port's own tile).
  const queue: { x: number; y: number; from?: number }[] = [{ x: math.floor(p.pos.x), y: math.floor(p.pos.y) }]
  while (queue.length > 0) {
    const t = queue.pop()!
    const k = tkey(t.x, t.y)
    if (seen[k]) continue
    const d = ug[k]
    if (d !== undefined) {
      const open = tkey(t.x + DX[d], t.y + DY[d])
      const b = partner(t.x, t.y, d)
      // An end joins above ground on its open side only (or through its partner).
      if (t.from !== undefined && t.from !== open && (b === undefined || t.from !== tkey(b.x, b.y))) continue
      seen[k] = true
      queue.push({ x: t.x + DX[d], y: t.y + DY[d], from: k })
      if (b !== undefined) {
        // Each end counts half the pair's span, as the engine counts the whole span.
        n += b.span / 2
        queue.push({ x: b.x, y: b.y, from: k })
      } else n += 1
      continue
    }
    if (!pipes[k]) continue
    seen[k] = true
    n++
    for (let i = 0; i < 4; i++) queue.push({ x: t.x + DX[i], y: t.y + DY[i], from: k })
  }
  return { run: math.ceil(n), tiles: seen }
}


/**
 * B295: the fluid each pipe of `def` carries, by module-local tile key, from its pipe ports' segments. A pipe in no
 * port's segment (a manifold between machines) is absent.
 */
export function defPipeFluids(def: ModuleDef): Record<number, string> {
  const out: Record<number, string> = {}
  for (const p of def.ports) {
    if ((p.kind !== "pipe-in" && p.kind !== "pipe-out") || p.item === undefined) continue
    for (const [k] of pairs(defPortSegment(def, p).tiles)) out[k as number] = p.item
  }
  return out
}

export interface PipeRimContact {
  tile: number
  /** Direction the external pipe must open towards the module. */
  dir: number
  side: "from" | "to"
  port: PortRef
}

/** Outside tiles where a route can also join an exposed manifold from the side. */
export function pipeRimContacts(m: PlacedModule): Record<string, PipeRimContact[]> {
  const out: Record<string, PipeRimContact[]> = {}
  for (const p of m.def.ports) {
    if ((p.kind !== "pipe-in" && p.kind !== "pipe-out") || p.item === undefined) continue
    const contacts = (out[p.item] ??= [])
    const { w, h } = m.def.footprint
    const { tiles } = defPortSegment(m.def, p)
    for (const e of m.def.entities) {
      if (e.name !== "pipe" && e.name !== m.def.params?.pipe) continue
      const x = math.floor(e.x)
      const y = math.floor(e.y)
      if (x > 0 && y > 0 && x < w - 1 && y < h - 1) continue
      if (!tiles[tkey(x, y)]) continue
      for (let d = 0; d < 4; d++) {
        const nx = x + DX[d]
        const ny = y + DY[d]
        if (nx >= 0 && ny >= 0 && nx < w && ny < h) continue
        contacts.push({ tile: tkey(m.origin.x + nx, m.origin.y + ny), dir: (d + 2) % 4,
          side: p.kind === "pipe-in" ? "to" : "from", port: { module: m.id, port: p.id } })
      }
    }
  }
  return out
}
