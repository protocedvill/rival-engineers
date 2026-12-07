// B351: which belt/pipe edge the next flow probe measures, and when a probe's reading stops counting. Pure (T1-tested).
//
// `b350r` seed 3333 (17.5 h): 119 of 203 measured edges held readings over an hour old (one 7.3 h). The reconciler's
// requests always went first and one probe ran at a time, so the round-robin never ran while traces kept asking; the
// design (B337 draws, B350) and the reconciler's other-feed sums read those old values as current. An oil complex that
// took 20/s of crude 7 h before (0/s now) made its pumpjack field look overdrawn.
//
// Now several probes run at once (`measure-probe-slots`), requested edges and the stalest edge take turns, and a reading
// older than the reconciler's freshness limit is dropped (`expireReadings`): no reading is better than an old one.

import type { LogicalEdge, LogicalGraph } from "../planner/logical"

/** A belt or pipe edge between two built nodes (one a probe can measure now). */
export function probeable(graph: LogicalGraph, e: LogicalEdge | undefined): boolean {
  if (e === undefined || e.kind !== "belt" || e.from === undefined || e.toPort === undefined) return false
  return graph.nodes[e.from]?.lifecycle === "built" && graph.nodes[e.to]?.lifecycle === "built"
}

export function probeableCount(graph: LogicalGraph): number {
  let n = 0
  for (const id of graph.edgeOrder) if (probeable(graph, graph.edges[id])) n++
  return n
}

/** The probeable edge measured longest ago (never measured first; ties in graph order), not one of `busy`. */
export function stalestEdge(graph: LogicalGraph, busy: Record<string, boolean>): LogicalEdge | undefined {
  let best: LogicalEdge | undefined
  let bestTick = math.huge
  for (const id of graph.edgeOrder) {
    const e = graph.edges[id]
    if (busy[id] || !probeable(graph, e)) continue
    const t = e.measuredTick ?? -math.huge
    if (t < bestTick) {
      best = e
      bestTick = t
    }
  }
  return best
}

/**
 * The next edge to probe: requested edges (front of `queue`, consumed) and the stalest edge take turns (`queueTurn`
 * says whose turn it is); either one goes when the other has nothing. Returns the edge and whether it came from the
 * queue (the caller flips the turn).
 */
export function pickProbe(graph: LogicalGraph, queue: string[], busy: Record<string, boolean>, queueTurn: boolean): { edge: LogicalEdge; fromQueue: boolean } | undefined {
  const fromQueue = (): LogicalEdge | undefined => {
    while (queue.length > 0) {
      const id = queue.shift()!
      const e = graph.edges[id]
      if (!busy[id] && probeable(graph, e)) return e
    }
    return undefined
  }
  if (queueTurn) {
    const q = fromQueue()
    if (q !== undefined) return { edge: q, fromQueue: true }
    const s = stalestEdge(graph, busy)
    return s === undefined ? undefined : { edge: s, fromQueue: false }
  }
  const s = stalestEdge(graph, busy)
  if (s !== undefined) return { edge: s, fromQueue: false }
  const q = fromQueue()
  return q === undefined ? undefined : { edge: q, fromQueue: true }
}

/**
 * How long a reading stays usable: a node window, but at least the time the probes take to come back to an edge. With
 * the queue and the stalest edge taking turns, the stalest gets every other probe on each of `slots` slots: a round over
 * `belts` edges takes 2 * ceil(belts / slots) probes of `probeTicks` plus up to `gapTicks` before a free slot refills.
 */
export function probeMaxAgeFor(windowTicks: number, probeTicks: number, gapTicks: number, belts: number, slots: number): number {
  return math.max(windowTicks, 2 * math.ceil(belts / math.max(1, slots)) * (probeTicks + gapTicks))
}

/** Drops readings older than `maxAge` (rate and fullness; the tick stays, to show when it was last read). */
export function expireReadings(graph: LogicalGraph, tick: number, maxAge: number): number {
  let n = 0
  for (const id of graph.edgeOrder) {
    const e = graph.edges[id]
    if (e === undefined || e.measuredRate === undefined || e.measuredTick === undefined) continue
    if (tick - e.measuredTick <= maxAge) continue
    e.measuredRate = undefined
    e.measuredFull = undefined
    n++
  }
  return n
}
