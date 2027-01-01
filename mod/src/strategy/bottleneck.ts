// P94 (user, in-session 2026-12-23: "look into B C D and keep the robot priority. if they make sense implement them"):
// what holds science back. Goals were ordered by kind and layer only: in `rr68` seed 4819313 a smelter that starved the
// engine row all game stood 8th to 11th among the growths and never grew (B487). In 158 recorded games the growth that
// held science back most was first in line in 12% of the readings that had one.
//
// The score starts at each pack's gap to its target and follows what the machines lack upstream: a node that lacks an
// item 40% of the time passes 40% of its score to that item's providers (less the share they are backed up), and keeps
// the share it works itself, as that is where more machines would help. Readings are averaged: single ones jump around.

import { LogicalGraph, runs } from "../planner/logical"
import type { GoalSpec } from "./design"
import type { FactoryState } from "./factory-state"

/** Ticks between two readings, and how many are averaged (the best of 1, 3 and 6 that still reacts within half an hour). */
export const LIMIT_READ_TICKS = 36000
export const LIMIT_READS = 3
/** Scores this close count as equal, so near-ties keep the design's order. */
const LIMIT_STEP = 0.1
const LIMIT_MIN = 0.01
/** The most a score adds to a build's jobs: below urgent and robot builds (`RELIEF_JOB_BONUS`). */
const LIMIT_JOB_BONUS = 4

export interface LimitReading {
  tick: number
  /** Role -> how far more of its output would help science, 0-1. */
  own: Record<string, number>
  /** `role|item` -> how far more of that input would help. */
  need: Record<string, number>
  /** Pack -> its gap to the target, 0-1. */
  gap: Record<string, number>
}

export function readLimits(g: LogicalGraph, targets: { item: string; perMinute: number }[], tick: number): LimitReading {
  const r: LimitReading = { tick, own: {}, need: {}, gap: {} }
  const best: Record<string, number> = {}
  const open: { id: string; score: number }[] = []
  for (const t of targets) {
    let made = 0
    const rows: string[] = []
    for (const id of g.nodeOrder) {
      const n = g.nodes[id]
      if (n === undefined || n.item !== t.item || !runs(n)) continue
      rows.push(id)
      for (const o of n.measured?.outputs ?? []) if (o.item === t.item) made += o.perSecond * 60
    }
    const gap = t.perMinute > 0 ? math.max(0, 1 - made / t.perMinute) : 0
    r.gap[t.item] = gap
    for (const id of rows) open.push({ id, score: gap })
  }
  const feeds: Record<string, string[]> = {}
  for (const eid of g.edgeOrder) {
    const e = g.edges[eid]
    if (e === undefined || e.from === undefined || e.item === undefined || !runs(g.nodes[e.from])) continue
    const k = `${e.to}|${e.item}`
    feeds[k] ??= []
    if (feeds[k].indexOf(e.from) < 0) feeds[k].push(e.from)
  }
  // A node is visited again only with a higher score, and scores only shrink upstream, so this ends (loops included).
  for (let i = 0; i < open.length; i++) {
    const { id, score } = open[i]
    if (score < LIMIT_MIN || score <= (best[id] ?? 0)) continue
    best[id] = score
    const n = g.nodes[id]
    const m = n.measured
    if (m === undefined) continue
    let own = m.states?.working ?? 0
    const items: string[] = []
    for (const [item] of pairs(m.missing ?? {})) items.push(item as string)
    items.sort()
    for (const item of items) {
      const share = m.missing![item] ?? 0
      if (item === "depleted") {
        own = math.max(own, share)
        continue
      }
      const key = `${n.role}|${item}`
      r.need[key] = math.max(r.need[key] ?? 0, score * share)
      for (const from of feeds[`${id}|${item}`] ?? []) {
        const next = score * share * (1 - math.min(1, g.nodes[from].measured?.states?.blocked ?? 0))
        if (next > (best[from] ?? 0)) open.push({ id: from, score: next })
      }
    }
    r.own[n.role] = math.max(r.own[n.role] ?? 0, score * own)
  }
  return r
}

/** Takes a reading when one is due and keeps the last `LIMIT_READS`. */
export function trackLimits(f: FactoryState, targets: { item: string; perMinute: number }[], tick: number): void {
  const reads = (f.limits ??= [])
  const last = reads[reads.length - 1]
  if (last !== undefined && tick - last.tick < LIMIT_READ_TICKS) return
  reads.push(readLimits(f.graph, targets, tick))
  while (reads.length > LIMIT_READS) reads.shift()
}

function mean(reads: LimitReading[] | undefined, kind: "own" | "need" | "gap", key: string): number {
  if (reads === undefined || reads.length === 0) return 0
  let sum = 0
  for (const r of reads) sum += r[kind][key] ?? 0
  return sum / reads.length
}

/** How far more of `role`'s output would help science (mean of the last readings). */
export function limitOf(f: Pick<FactoryState, "limits">, role: string): number {
  return mean(f.limits, "own", role)
}

/** What `limitScores` reads of a goal, waiting or under way. */
export interface ScoredGoal {
  kind: GoalSpec["kind"]
  nodes: { role: string; item?: string }[]
  edges: Pick<GoalSpec["edges"][number], "from" | "to" | "item">[]
  growth?: { role: string }
}

/**
 * How far each goal would help science. A growth: its module's score. A goal with new modules or connections: the most
 * any consumer of what it adds needs it; a new provider of another waiting goal's module counts as much as that module.
 */
export function limitScores(f: Pick<FactoryState, "graph" | "limits">, specs: ScoredGoal[]): number[] {
  const built: Record<string, boolean> = {}
  for (const id of f.graph.nodeOrder) if (runs(f.graph.nodes[id])) built[f.graph.nodes[id].role] = true
  const score: Record<string, number> = {}
  for (const s of specs) for (const n of s.nodes) if (n.item !== undefined) score[n.role] = mean(f.limits, "gap", n.item)
  const worth = (e: ScoredGoal["edges"][number]): number => (built[e.to] === true ? mean(f.limits, "need", `${e.to}|${e.item}`) : (score[e.to] ?? 0))
  for (let changed = true; changed; ) {
    changed = false
    for (const s of specs) for (const e of s.edges) {
      const w = worth(e)
      if (built[e.from] === true || w <= (score[e.from] ?? 0) + 1e-9) continue
      score[e.from] = w
      changed = true
    }
  }
  return specs.map((s) => {
    if (s.kind === "grow") return s.growth !== undefined ? limitOf(f, s.growth.role) : 0
    let top = 0
    for (const n of s.nodes) top = math.max(top, score[n.role] ?? 0)
    for (const e of s.edges) top = math.max(top, worth(e))
    return top
  })
}

/**
 * P94: `list` with its movable entries sorted by score, highest first, in the places movable entries hold now; the others
 * (power, labs) and near-ties stay where they are.
 */
export function byLimit<T>(list: T[], movable: (this: void, x: T) => boolean, score: (this: void, x: T) => number): T[] {
  const moving: { x: T; s: number; i: number }[] = []
  for (let i = 0; i < list.length; i++) if (movable(list[i])) moving.push({ x: list[i], s: math.floor(score(list[i]) / LIMIT_STEP + 1e-6), i })
  moving.sort((a, b) => (a.s !== b.s ? b.s - a.s : a.i - b.i))
  let k = 0
  return list.map((x) => (movable(x) ? moving[k++].x : x))
}

/** P95: the priority of a build's jobs, raised by how far it would help science; stays below urgent and robot builds. */
export function limitPriority(build: number, score: number): number {
  return build + math.min(LIMIT_JOB_BONUS, math.floor((LIMIT_JOB_BONUS + 1) * score + 1e-6))
}

/** P95: what a craft or gather for a part gets on top of its usual priority, from the build that asked for it. */
export function partBonus(rank: number | undefined, build: number): number {
  return rank === undefined ? 0 : math.max(0, math.min(LIMIT_JOB_BONUS, rank - build))
}
