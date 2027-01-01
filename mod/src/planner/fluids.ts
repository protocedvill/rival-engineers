// B157 phase 3: the fluid tiles a pipe of one item may not take. Placement lane checks used to treat a pipe port like a
// belt port: any free tile led out, even one that would join another fluid's line. These helpers give the lane probe the
// router's own mixing rule (B147/B151/B154), without the router's full map (own ports and trunk taps stay allowed).

import { DX, DY, opposite, tkey } from "./grid"
import { portOutside } from "./layout"
import { modulePipeDirection } from "./tunnel-cuts"
import type { LayoutState, PlacedModule, RouteStep } from "./layout"
import type { ModuleDef, Port } from "../modules/types"

/** Re-exported for `plan.ts`, which imports this module as a namespace (Lua's limit on locals per file). */
export { unionRect } from "./grid"

/** Engine default for fluid routes saved before their pipeline extent was recorded. */
export const DEFAULT_PIPELINE_EXTENT = 320

/** A normal connection on a route piece, with the tile it belongs to and the direction it opens. */
export function routePipeFaces(st: RouteStep): { x: number; y: number; dir: number }[] {
  if (st.kind === "pipe") return DX.map((_, dir) => ({ x: st.x, y: st.y, dir }))
  if (st.kind === "pipe-ug-in") return [{ x: st.x, y: st.y, dir: opposite(st.dir) }]
  if (st.kind === "pipe-ug-out") return [{ x: st.x, y: st.y, dir: st.dir }]
  if (st.kind === "pump") return [
    { x: st.x, y: st.y, dir: opposite(st.dir) },
    { x: st.x + DX[st.dir], y: st.y + DY[st.dir], dir: st.dir },
  ]
  return []
}

export function pipeFaceKey(x: number, y: number, dir: number): number {
  return tkey(x, y) * DX.length + dir
}

/** Open faces by tile and direction, including each pump's two independent sides. */
export function routePipeFluids(state: LayoutState): Record<number, string> {
  const out: Record<number, string> = {}
  for (const rid of state.routeOrder) {
    const r = state.routes[rid]
    if (r.fluid === undefined) continue
    for (const st of r.steps) {
      for (const face of routePipeFaces(st)) out[pipeFaceKey(face.x, face.y, face.dir)] = r.fluid.name
    }
  }
  return out
}

/** Both route maps for one pass over `state` (a growth checks them together, not once per map). */
export function routeFluidMaps(state: LayoutState, skip: Record<string, boolean> = {}): { tiles: Record<number, string>; faces: Record<number, string> } {
  const tiles: Record<number, string> = {}
  const faces: Record<number, string> = {}
  for (const rid of state.routeOrder) {
    if (skip[rid]) continue
    const r = state.routes[rid]
    if (r === undefined || r.fluid === undefined) continue
    for (const k of r.tiles) tiles[k] = r.fluid.name
    for (const st of r.steps) {
      for (const face of routePipeFaces(st)) faces[pipeFaceKey(face.x, face.y, face.dir)] = r.fluid.name
    }
  }
  return { tiles, faces }
}

export interface FluidBounds {
  minX: number
  maxX: number
  minY: number
  maxY: number
}

export function fluidTile(x: number, y: number): FluidBounds {
  return { minX: x, maxX: x, minY: y, maxY: y }
}

export function unionFluidBounds(a: FluidBounds | undefined, b: FluidBounds | undefined): FluidBounds | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  return { minX: math.min(a.minX, b.minX), maxX: math.max(a.maxX, b.maxX),
    minY: math.min(a.minY, b.minY), maxY: math.max(a.maxY, b.maxY) }
}

/** Factorio limits each axis of the inclusive bounding rectangle of a connected segment. */
export function fluidExtent(box: FluidBounds | undefined): number {
  return box === undefined ? 0 : math.max(box.maxX - box.minX, box.maxY - box.minY) + 1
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

/** The three tiles a boiler's water runs through: the row behind its steam side (south of a north-facing boiler's middle). */
function boilerWaterTiles(e: ModuleDef["entities"][number]): { x: number; y: number }[] {
  const d = math.floor((e.dir ?? 0) / 4) % 4
  const back = (d + 2) % 4
  const side = (d + 1) % 4
  const out: { x: number; y: number }[] = []
  for (let i = -1; i <= 1; i++) out.push({ x: math.floor(e.x + DX[back] * 0.5 + DX[side] * i), y: math.floor(e.y + DY[back] * 0.5 + DY[side] * i) })
  return out
}

/** A storage tank's four openings: its corner tile and the side it opens to. Unturned at the north-west and south-east corners. */
function tankOpenings(e: ModuleDef["entities"][number]): { x: number; y: number; dir: number }[] {
  const x = math.floor(e.x)
  const y = math.floor(e.y)
  const s = math.floor((e.dir ?? 0) / 4) % 2 === 0 ? 1 : -1
  return [{ x: x - s, y: y - 1, dir: 0 }, { x: x - s, y: y - 1, dir: s === 1 ? 3 : 1 },
    { x: x + s, y: y + 1, dir: 2 }, { x: x + s, y: y + 1, dir: s === 1 ? 1 : 3 }]
}

/** The pipes (and the boilers and tanks their fluid runs through) and bounding rectangle of a port segment, in module-local tile coordinates. */
export function defPortSegment(def: ModuleDef, p: Port): { bounds?: FluidBounds; tiles: Record<number, boolean> } {
  const pipes: Record<number, boolean> = {}
  // Pipe-to-ground ends by tile: their open side (the entity's direction, as the generators place them).
  const ug: Record<number, number> = {}
  // B656: a tank is part of the line it hangs on.
  const tanks: Record<number, ModuleDef["entities"][number]> = {}
  for (const e of def.entities) {
    const k = tkey(math.floor(e.x), math.floor(e.y))
    const dir = modulePipeDirection(def, e)
    if (e.name === (def.params?.tank ?? "storage-tank")) for (const o of tankOpenings(e)) tanks[tkey(o.x, o.y)] = e
    if (dir === -1) pipes[k] = true
    else if (dir !== undefined) ug[k] = dir
    // B488: water runs on through a boiler, in at one end of its back row and out at the other.
    else if (e.name === (def.params?.boiler ?? "boiler")) for (const b of boilerWaterTiles(e)) pipes[tkey(b.x, b.y)] = true
  }
  // An end's partner: the nearest end behind it facing the other way (span: tiles between, both ends included).
  const partner = (x: number, y: number, d: number): { x: number; y: number } | undefined => {
    for (let k = 1; k <= UG_PARTNER_REACH; k++) {
      const bx = x - DX[d] * k
      const by = y - DY[d] * k
      if (ug[tkey(bx, by)] === (d + 2) % 4) return { x: bx, y: by }
    }
    return undefined
  }
  let bounds: FluidBounds | undefined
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
      if (b !== undefined) queue.push({ x: b.x, y: b.y, from: k })
      bounds = unionFluidBounds(bounds, fluidTile(t.x, t.y))
      continue
    }
    const tank = tanks[k]
    if (tank !== undefined) {
      const openings = tankOpenings(tank)
      if (t.from !== undefined && !openings.some((o) => tkey(o.x, o.y) === k && tkey(o.x + DX[o.dir], o.y + DY[o.dir]) === t.from)) continue
      const x = math.floor(tank.x)
      const y = math.floor(tank.y)
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
        seen[tkey(x + dx, y + dy)] = true
        bounds = unionFluidBounds(bounds, fluidTile(x + dx, y + dy))
      }
      for (const o of openings) queue.push({ x: o.x + DX[o.dir], y: o.y + DY[o.dir], from: tkey(o.x, o.y) })
      continue
    }
    if (!pipes[k]) continue
    seen[k] = true
    bounds = unionFluidBounds(bounds, fluidTile(t.x, t.y))
    for (let i = 0; i < 4; i++) queue.push({ x: t.x + DX[i], y: t.y + DY[i], from: k })
  }
  return { bounds, tiles: seen }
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

export interface PipeRimFace {
  x: number
  y: number
  /** Direction the external pipe must open towards the module. */
  dir: number
  inside: number
}

/** Faces of module pipes that point out of the footprint. */
export function modulePipeRim(def: ModuleDef): PipeRimFace[] {
  const faces: PipeRimFace[] = []
  const { w, h } = def.footprint
  for (const e of def.entities) {
    const dir = modulePipeDirection(def, e)
    if (dir === undefined) continue
    const x = math.floor(e.x)
    const y = math.floor(e.y)
    if (x > 0 && y > 0 && x < w - 1 && y < h - 1) continue
    for (let d = 0; d < 4; d++) {
      if (dir !== -1 && dir !== d) continue
      const nx = x + DX[d]
      const ny = y + DY[d]
      if (nx >= 0 && ny >= 0 && nx < w && ny < h) continue
      faces.push({ x: nx, y: ny, dir: opposite(d), inside: tkey(x, y) })
    }
  }
  return faces
}

/** Bounds inside the module, shifted into world coordinates for routing. A port on a machine may have no pipes. */
export function worldPortBounds(m: PlacedModule, p: Port): FluidBounds | undefined {
  return worldBounds(m, defPortSegment(m.def, p).bounds)
}

function worldBounds(m: PlacedModule, bounds: FluidBounds | undefined): FluidBounds | undefined {
  if (bounds === undefined) return undefined
  return { minX: m.origin.x + bounds.minX, maxX: m.origin.x + bounds.maxX,
    minY: m.origin.y + bounds.minY, maxY: m.origin.y + bounds.maxY }
}

export interface FluidSegmentRim {
  module: string
  /** Filled with the joined segment roots that touch this module. */
  roots: Record<string, boolean>
}

/** Component bounds for each route step. A pump separates its inlet and outlet and belongs to neither. */
export function joinedFluidBounds(layout: LayoutState, lines: string[], roots?: Record<string, string[]>, rim?: FluidSegmentRim): Record<string, (FluidBounds | false)[]> {
  // Pre-soak review (DeepSeek): no lines (every route of the fluid skipped as over-long on its own, or a pipe port with no
  // route yet) has no segments. Said explicitly: `lines[0]` below reads `layout.routes[nil]`, which is nil in Lua (a
  // read, not the "table index is nil" write error the review expected), so this was safe but implicit.
  if (lines.length === 0) return {}
  const parent: Record<string, string> = {}
  const bounds: Record<string, FluidBounds | undefined> = {}
  const segmentOf: Record<string, string[]> = {}
  const faces: Record<number, string> = {}
  const open: { x: number; y: number; dir: number; segment: string }[] = []
  const find = (segment: string): string => {
    let root = segment
    while (parent[root] !== root) root = parent[root]
    parent[segment] = root
    return root
  }
  const union = (a: string, b: string): void => {
    const ra = find(a)
    const rb = find(b)
    if (ra === rb) return
    parent[rb] = ra
    bounds[ra] = unionFluidBounds(bounds[ra], bounds[rb])
  }
  for (const rid of lines) {
    const segments: string[] = []
    let index = 0
    for (const st of layout.routes[rid].steps) {
      if (st.kind === "pump") {
        segments.push("")
        index++
        continue
      }
      const segment = `${rid}|${index}`
      segments.push(segment)
      parent[segment] = segment
      bounds[segment] = unionFluidBounds(bounds[segment], fluidTile(st.x, st.y))
      for (const f of routePipeFaces(st)) {
        faces[pipeFaceKey(f.x, f.y, f.dir)] = segment
        open.push({ ...f, segment })
      }
    }
    segmentOf[rid] = segments
  }
  // Shared ports (B335) may reach the same in-module manifold. Use a tile of the connected component as its identity.
  const portNode = (m: PlacedModule, local: ReturnType<typeof defPortSegment>): string => {
    let first = math.huge
    for (const [tile] of pairs(local.tiles)) first = math.min(first, tile as number)
    const id = `port|${m.id}|${first}`
    if (parent[id] === undefined) {
      parent[id] = id
      bounds[id] = worldBounds(m, local.bounds)
    }
    return id
  }
  for (const f of open) {
    const other = faces[pipeFaceKey(f.x + DX[f.dir], f.y + DY[f.dir], opposite(f.dir))]
    if (other !== undefined) union(f.segment, other)
  }
  const touching: string[] = []
  const fluid = layout.routes[lines[0]]?.fluid?.name
  if (fluid !== undefined) {
    for (const m of layout.modules) {
      const ports = m.def.ports.filter((p) => (p.kind === "pipe-in" || p.kind === "pipe-out") && p.item === fluid)
      if (ports.length === 0) continue
      const contacts = modulePipeRim(m.def).filter((f) => faces[pipeFaceKey(m.origin.x + f.x, m.origin.y + f.y, f.dir)] !== undefined)
      if (contacts.length === 0) continue
      for (const p of ports) {
        const local = defPortSegment(m.def, p)
        for (const face of contacts) {
          if (!local.tiles[face.inside]) continue
          const segment = faces[pipeFaceKey(m.origin.x + face.x, m.origin.y + face.y, face.dir)]
          union(portNode(m, local), segment)
          if (rim?.module === m.id) touching.push(segment)
        }
      }
    }
  }
  if (rim !== undefined) for (const segment of touching) rim.roots[find(segment)] = true
  const out: Record<string, (FluidBounds | false)[]> = {}
  for (const rid of lines) {
    const ids = segmentOf[rid].map((segment) => segment === "" ? "" : find(segment))
    if (roots !== undefined) roots[rid] = ids
    out[rid] = ids.map((id) => id === "" ? false : bounds[id] ?? false)
  }
  return out
}
