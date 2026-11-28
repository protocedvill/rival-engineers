// B262 (bench20 seed 44444): a built module whose input port takes no merge (B71) can only get that input from the
// providers already feeding the port. When they are all unexpandable (`providerShort`), the module can never make more
// than their supply allows, however big it is: the design kept asking it for its full rate, planned the parallel
// provider for the residual into the sealed port, and dropped it there (B71/B80). The copper smelter behind the blue
// chain ran at 1 of 7.5 plates/s for hours. Such a module's real capacity is what its sealed input carries; reported
// as short with that capacity, the design keeps it at that rate and plans the rest as a parallel module with its own
// supply (B60).
//
// Pure: no Factorio globals (T1: mod/unit/sealed-supply.test.ts).

import { rateIn } from "../planner/logical"
import type { LogicalEdge, LogicalGraph } from "../planner/logical"

/** A built module capped by a sealed input whose providers cannot grow. */
export interface SealedLimit {
  /** The module's output capacity given that input (items/s of its product). */
  cap: number
  /** Its full output capacity. */
  full: number
  /** The sealed input port. */
  port: string
  /** What that input carries (items/s) and what the module draws at full rate. */
  supply: number
  need: number
}

const EPS = 1e-6
const FUEL_PORT = "in-fuel"

/**
 * Built modules capped by a sealed input (by role). `noMerge` and `short` are keyed like the constraints (`role.port`,
 * `role`); `caps` holds each built provider's output capacity (items/s). A capped module is itself a short provider at
 * its capped rate, so a chain of sealed modules is capped down to its first short provider (iterated to a fixpoint;
 * Codex review). Steam blocks and labs are left out (one power pool; lab arrays have their own rule, B247).
 */
export function sealedLimits(g: LogicalGraph, noMerge: Record<string, boolean> | undefined, short: Record<string, boolean> | undefined, caps: Record<string, number>): Record<string, SealedLimit> {
  if (noMerge === undefined || short === undefined) return {}
  const shortNow: Record<string, boolean> = {}
  for (const [k, v] of pairs(short)) shortNow[k as string] = v
  const capsNow: Record<string, number> = {}
  for (const [k, v] of pairs(caps)) capsNow[k as string] = v
  // Perf: belt edges by target node, in edge order (each pass looked through every edge for every module, twice).
  const into: Record<string, LogicalEdge[]> = {}
  for (const id of g.edgeOrder) {
    const e = g.edges[id]
    if (e === undefined || e.kind !== "belt" || e.to === undefined) continue
    let list = into[e.to]
    if (list === undefined) {
      list = []
      into[e.to] = list
    }
    list.push(e)
  }
  let out = onePass(g, noMerge, shortNow, capsNow, into)
  for (let i = 0; i <= g.nodeOrder.length; i++) {
    let changed = false
    for (const [role, lim] of pairs(out)) {
      const r = role as string
      if (capsNow[r] === undefined || capsNow[r] > lim.cap + EPS) {
        capsNow[r] = lim.cap
        shortNow[r] = true
        changed = true
      }
    }
    if (!changed) break
    out = onePass(g, noMerge, shortNow, capsNow, into)
  }
  return out
}

function onePass(g: LogicalGraph, noMerge: Record<string, boolean>, short: Record<string, boolean>, caps: Record<string, number>, into: Record<string, LogicalEdge[]>): Record<string, SealedLimit> {
  const out: Record<string, SealedLimit> = {}
  // Each provider's planned belt draw, to share its capacity among its consumers.
  const drawn: Record<string, number> = {}
  for (const id of g.edgeOrder) {
    const e = g.edges[id]
    if (e === undefined || e.kind !== "belt" || e.from === undefined) continue
    drawn[e.from] = (drawn[e.from] ?? 0) + e.plannedRate
  }
  for (const id of g.nodeOrder) {
    const n = g.nodes[id]
    if (n === undefined || n.lifecycle !== "built" || n.item === undefined || n.kind !== "module") continue
    const full = rateIn(n.capacity.outputs, n.item)
    if (full <= EPS) continue
    let best: SealedLimit | undefined
    const ports: string[] = []
    const inEdges = into[n.id] ?? []
    for (const e of inEdges) {
      if (e.toPort === undefined) continue
      // A fuel port is left out (b263 replay): a short coal supply needs more coal, not a parallel module of what it
      // fuels. Fuel ports are `in-fuel` in every generator (modules/generators.ts).
      if (e.toPort === FUEL_PORT) continue
      if (noMerge[`${n.role}.${e.toPort}`] === true && ports.indexOf(e.toPort) < 0) ports.push(e.toPort)
    }
    ports.sort()
    for (const port of ports) {
      let supply = 0
      let item: string | undefined
      let open = false
      for (const e of inEdges) {
        if (e.toPort !== port) continue
        const p = e.from !== undefined ? g.nodes[e.from] : undefined
        // A provider that can still grow (or is not built yet) may still raise the supply: no limit from this port.
        if (p === undefined || p.lifecycle !== "built" || short[p.role] !== true || caps[p.role] === undefined) {
          open = true
          break
        }
        item = e.item
        // The provider's capacity shared by planned rate, or what its other consumers' plans leave, whichever is more
        // (Codex review: a big mine with two small edges can serve one of them far above its proportional share).
        const cap = caps[p.role]
        const d = drawn[p.id] ?? 0
        const prop = d > EPS ? (cap * e.plannedRate) / d : cap
        const rest = cap - (d - e.plannedRate)
        supply += math.min(cap, math.max(0, prop, rest))
      }
      if (open || item === undefined) continue
      const need = rateIn(n.capacity.inputs, item)
      if (need <= EPS || supply >= need - EPS) continue
      const cap = (full * supply) / need
      if (best === undefined || cap < best.cap) best = { cap, full, port, supply, need }
    }
    if (best !== undefined) out[n.role] = best
  }
  return out
}
