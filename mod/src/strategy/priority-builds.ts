// B572 (user, in-session 2026-12-27: "8 is good, and in fact other things in the future may also be priority, so make it
// flexible. But yes, priority build counts everything up the chain."): what goes ahead of other builds, defined once. Four
// lists named "robot rows" and disagreed: a battery row went first when choosing the next build and was plain stock when
// belts were shared out. A new kind of priority is one more entry of `PRIORITY_TARGETS`; everything else follows the
// supply chain. Pure: no Factorio globals (T1: priority-builds.test.ts).

import * as LG from "../planner/logical"
import type { LogicalGraph } from "../planner/logical"
import type { GoalSpec } from "./design"

/** A module as the priority targets see it. */
export interface PriorityRow {
  role: string
  /** A stock row for the buildings the crew keeps hand-crafting (B205). */
  generatedStock?: boolean
  /** P136: what of its output is planned for the crew's chest. */
  crew?: number
  item?: string
}

export interface PriorityTarget {
  name: string
  /** Whether `row` is a target itself; what it needs follows. `robots`: the robot network stands or is being built. */
  row: (this: void, row: PriorityRow, robots: boolean) => boolean
}

/** Items whose stock rows make the robot network: `robotStock` (design.ts) plans exactly these. */
export const ROBOT_ITEMS = ["construction-robot", "roboport", "storage-chest"]

export const PRIORITY_TARGETS: PriorityTarget[] = [
  { name: "robots", row: (row) => ROBOT_ITEMS.some((item) => row.role === `stock:${item}`) },
  // D88 (user, 2026-12-01): every stock row serves construction (the crew's roboport waited 4 h for batteries, B298). The
  // rows for hand-crafted buildings do so once there are robots to use them (B326).
  { name: "construction supplies", row: (row, robots) => (string.sub(row.role, 1, 6) === "stock:" || (row.crew ?? 0) > 0) && (row.generatedStock !== true || robots) },
]

function robotsComing(g: LogicalGraph): boolean {
  for (const id of g.nodeOrder) {
    const by = g.nodes[id].generator
    if (by === "robot-cell" || by === "roboport") return true
  }
  return false
}

function isTarget(row: PriorityRow, robots: boolean): boolean {
  return PRIORITY_TARGETS.some((t) => t.row(row, robots))
}

/**
 * The roles that are priority builds: the targets and what they need, all the way up the chain, over the graph and the
 * goals not started yet (`specs`). `wanted` (P87): items an in-place upgrade waits for, whose stock rows are targets with or
 * without robots. A supplier counts when it is still to be built for a row that is still to be built, or
 * when everything it feeds is priority. A standing supplier that others use too does not: if it is too small, the
 * priority build waits for its growth, which takes its place in the queue (P122, B571). Counted as well, every new mine
 * of the shared iron would rank with the robots, which is how they came last before (B271).
 */
export function priorityRoles(g: LogicalGraph, specs: GoalSpec[], wanted?: (this: void, item: string | undefined) => boolean): Record<string, boolean> {
  const robots = robotsComing(g)
  const out: Record<string, boolean> = {}
  const built: Record<string, boolean> = {}
  const targets: string[] = []
  const target = (row: PriorityRow): boolean => isTarget(row, robots) || (wanted !== undefined && (string.sub(row.role, 1, 6) === "stock:" || (row.crew ?? 0) > 0) && wanted(row.item))
  for (const id of g.nodeOrder) {
    const n = g.nodes[id]
    if (n.lifecycle === "built") built[n.role] = true
    if (target(n)) targets.push(n.role)
  }
  for (const s of specs) for (const n of s.nodes) if (target(n)) targets.push(n.role)
  const feeds: Record<string, string[]> = {}
  const suppliers: string[] = []
  const link = (from: string, to: string): void => {
    if (feeds[from] === undefined) {
      feeds[from] = []
      suppliers.push(from)
    }
    feeds[from].push(to)
  }
  for (const id of g.edgeOrder) {
    const e = g.edges[id]
    if (e === undefined || e.kind === "power" || e.from === undefined) continue
    const from = g.nodes[e.from]
    const to = g.nodes[e.to]
    if (from !== undefined && to !== undefined) link(from.role, to.role)
  }
  for (const s of specs) for (const e of s.edges) link(e.from, e.to)
  // B575: a mine built before its belt can be laid.
  for (const id of g.nodeOrder) for (const x of g.nodes[id].feedsNext ?? []) link(g.nodes[id].role, x.to)
  for (const s of specs) for (const n of s.nodes) for (const x of n.feedsNext ?? []) link(n.role, x.to)
  // P136: a target that stands and has other consumers is a supplier like any other: decided below by what it feeds.
  for (const role of targets) if (!built[role] || feeds[role] === undefined) out[role] = true
  for (let changed = true; changed; ) {
    changed = false
    for (const from of suppliers) {
      if (out[from]) continue
      const to = feeds[from]
      if (!to.every((r) => out[r] === true) && (built[from] || !to.some((r) => out[r] === true && built[r] !== true))) continue
      out[from] = true
      changed = true
    }
  }
  return out
}

/** Failed or deferred goals over a spec's modules after which it is no longer moved to the front (B271, agent value, proposed). */
export const PRIORITY_MAX_FAILS = 2

/**
 * Per goal not started yet, whether it is a priority build that can start: every module it builds is one, and its other
 * inputs stand or come from such a goal before it (B271, B298, B300; D88).
 */
export function priorityGoals(g: LogicalGraph, goals: { status: string; deferred?: boolean; nodes: { role: string }[] }[], specs: GoalSpec[], roles = priorityRoles(g, specs)): boolean[] {
  const out: boolean[] = []
  const ready: Record<string, boolean> = {}
  for (const spec of specs) {
    let ok = spec.kind === "production" && (spec.nodes.length > 0 || spec.edges.length > 0)
    const own: Record<string, boolean> = {}
    for (const n of spec.nodes) {
      own[n.role] = true
      if (!roles[n.role]) ok = false
    }
    for (const e of spec.edges) {
      if (!ok) break
      // A goal with modules may also feed other consumers (a sulfur row feeds acid and science); one with belts only must
      // serve priority rows.
      if (spec.nodes.length === 0 && !roles[e.to]) ok = false
      else if (own[e.from] !== true && ready[e.from] !== true && LG.nodeByRole(g, e.from)?.lifecycle !== "built") ok = false
    }
    if (ok) {
      let fails = 0
      for (const o of goals) if ((o.status === "failed" || o.deferred === true) && o.nodes.some((n) => own[n.role] === true)) fails++
      if (fails >= PRIORITY_MAX_FAILS) ok = false
    }
    out.push(ok)
    if (ok) for (const n of spec.nodes) ready[n.role] = true
  }
  return out
}

/**
 * B652 (user, in-session 2026-12-31): the goals whose build sets off research that other goals wait for. No lab can research
 * a trigger technology: `oil-processing` needs a well that works, and plastic and sulfur need `oil-processing`. `full31-rand`
 * seed 7718665: the well stood two hours behind other production goals while the labs had nothing useful left to research.
 * `triggers`: the items whose first production a technology waits for. Not once something that makes the item stands or is
 * being built.
 */
export function unlockingGoals(g: LogicalGraph, specs: GoalSpec[], researched: Record<string, boolean>, triggers: (this: void, tech: string) => string[]): boolean[] {
  const wanted: Record<string, boolean> = {}
  for (const s of specs) for (const tech of s.techs) if (researched[tech] !== true) for (const item of triggers(tech)) wanted[item] = true
  for (const id of g.nodeOrder) {
    const item = g.nodes[id].item
    if (item !== undefined) delete wanted[item]
  }
  return specs.map((s) => s.techs.every((tech) => researched[tech] === true) && s.nodes.some((n) => wanted[n.item] === true))
}
