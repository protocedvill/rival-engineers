// B352: a fluid-producing drill's (pumpjack field's) measured output and states from what its consumers take. Pure.
//
// Engine finding (T2 "B352 finding"): a pumpjack reads `working` all the time even when its pipes are full and only part
// of its crude leaves (8/s drained of a 30/s field: working 1.00; the wells deplete at the full rate too, and its own
// fluidbox reads empty, the crude sits in the pipe segment). The working-share estimate read a field at its full 42/s
// while its consumers took ~18/s and starved (`b350r` seed 3333), so the field looked flat out and was never seen as
// blocked behind its pipes. The consumers' intake is counted (crafting counters): it is the field's real output.

import { edgesFrom, LogicalGraph, rateIn, StateShares } from "../planner/logical"

/** Consumer intake of `item` through edge `e`'s share of that consumer's feeds of it (as the fluid edge probe reads it). */
function intakeShare(graph: LogicalGraph, to: string, edgeId: string, item: string): number | undefined {
  const c = graph.nodes[to]
  const m = c?.measured
  if (m === undefined || m.estimated === true) return undefined
  const used = rateIn(m.inputs, item)
  let planned = 0
  let mine = 0
  for (const id of graph.edgeOrder) {
    const o = graph.edges[id]
    if (o.kind !== "belt" || o.to !== to || o.item !== item) continue
    planned += o.plannedRate
    if (o.id === edgeId) mine = o.plannedRate
  }
  return planned > 0 ? (used * mine) / planned : used
}

/**
 * Replaces the estimated output of each node whose outputs are all fluids by its consumers' counted intake (never above
 * the estimate) and moves the difference from `working` to `blocked`. Skipped when any consumer is unmeasured.
 * Returns the ids it changed.
 */
export function applyConsumerDraw(graph: LogicalGraph, isFluid: (this: void, item: string) => boolean): string[] {
  const changed: string[] = []
  for (const id of graph.nodeOrder) {
    const n = graph.nodes[id]
    const m = n.measured
    if (m === undefined || m.estimated !== true || n.lifecycle !== "built" || n.capacity.outputs.length === 0) continue
    let fluids = true
    for (const r of n.capacity.outputs) if (!isFluid(r.item)) fluids = false
    if (!fluids) continue
    const took: Record<string, number> = {}
    let known = true
    let any = false
    for (const e of edgesFrom(graph, id)) {
      if (e.kind !== "belt" || !isFluid(e.item) || graph.nodes[e.to]?.lifecycle !== "built") continue
      const v = intakeShare(graph, e.to, e.id, e.item)
      if (v === undefined) known = false
      else {
        took[e.item] = (took[e.item] ?? 0) + v
        any = true
      }
    }
    if (!known || !any) continue
    let est = 0
    let real = 0
    for (const o of m.outputs) {
      const t = math.min(o.perSecond, took[o.item] ?? 0)
      est += o.perSecond
      real += t
      o.perSecond = t
    }
    if (est <= 0) continue
    const s: StateShares | undefined = m.states
    changed.push(id)
    if (s === undefined) continue
    const working = s.working * (real / est)
    s.blocked += s.working - working
    s.working = working
  }
  return changed
}
