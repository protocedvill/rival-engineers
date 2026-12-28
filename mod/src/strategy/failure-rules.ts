// D69 (user decision in-session 2026-10-29, done in M7a): what a failed plan teaches the design, as one rule over typed
// failures. Each detector used to set its own flag map inside `factory.ts` `updatePlanning` (six of them, two reading
// the failure text); this returns the constraints to add and the factory stores them (`constraints.ts`).
//
// Pure: no Factorio globals (T1: mod/unit/failure-rules.test.ts).

import type { PlanFailure } from "../shared/plan-failure"
import type { ConstraintKind } from "./constraints"
import { feedKey, portKey } from "./constraints"
import type { TerrainView } from "../planner/grid"
import { findModule, sealedGoalPorts } from "../planner/layout"
import type { LayoutState, PortRef } from "../planner/layout"
import { sealedInputs } from "../planner/placement"

/** What a constraint change makes the next plan do; the factory logs the strongest one. */
export type Replan = "parallel providers" | "without that merge" | "a mine of its own" | "without taps"

export interface Learned {
  kind: ConstraintKind
  key: string
  replan: Replan
  /** Log line when the constraint is new (undefined: no line). */
  say?: string
}

export interface FailedPlanFacts {
  /** The plan's failures by key (a connection role, `module:<id>`, `power:<owner>`). */
  failures: { key: string; failure: PlanFailure }[]
  /** The goal's connections and modules. */
  edges: { role: string; from: string; to: string; toPort: string; item?: string }[]
  nodes: { id: string; role: string; item?: string }[]
  /** Whether provider `role` already has a node in the faction's graph, and whether it is built. */
  provider: (this: void, role: string) => "built" | "planned" | undefined
  /** Whether another belt already feeds consumer `to`'s port `port` (so a route there can only merge). */
  portFed: (this: void, to: string, port: string, conn: string) => boolean
  /** The shared mine a plan folded module `id` into, if any (D52). */
  aliasOf: (this: void, id: string) => string | undefined
  /** Whether new consumers of `item` could tap a built producer with capacity instead (D68). */
  fallbackFor: (this: void, item: string) => boolean
  /**
   * Whether built provider `role` has at least one belt edge in the graph. Absent: every provider counts as connected.
   * An unconnected built provider is idle capacity a previous layer goal built for this very route (D84), not a tap.
   */
  connected?: (this: void, role: string) => boolean
  /** Whether provider `role` is already marked not to be tapped again (`noTap`). Absent: never. */
  untappable?: (this: void, role: string) => boolean
  /** P98: the consumer ports (`role.port`) whose feed from provider `role` failed before (`providerNoTap`). Absent: P98 is off. */
  failedFeeds?: (this: void, role: string) => string[]
}

/** P98: a provider is not tapped again once its routes to this many consumers have failed. */
export const BAN_CONSUMERS = 2

/**
 * P98 (B491, `jj71` seed 6666666): whether a failed feed says something about the whole provider, not only about the feed.
 * One pipe that ran out of search steps kept every other consumer off an oil field with 99% of its crude to spare. So:
 * its port is walled in, the same feed has failed before, or routes to `BAN_CONSUMERS` consumers have failed.
 */
function bansProvider(f: FailedPlanFacts, e: { from: string; to: string; toPort: string }, failure: PlanFailure): boolean {
  if (f.failedFeeds === undefined) return true
  if (failure.reason === "no start" || failure.kind === "start-sealed") return true
  const before = f.failedFeeds(e.from)
  if (before.indexOf(portKey(e.to, e.toPort)) >= 0) return true
  const consumers: string[] = [e.to]
  const add = (to: string): void => {
    if (consumers.indexOf(to) < 0) consumers.push(to)
  }
  for (const port of before) add(string.match(port, "^(.*)%.[^.]*$")[0] ?? port)
  for (const x of f.failures) {
    if (x.failure.kind === "busy" || x.failure.kind === "belt-tier") continue
    for (const o of f.edges) if (o.role === x.key && o.from === e.from) add(o.to)
  }
  return consumers.length >= BAN_CONSUMERS
}

/** A built provider with no route out yet (see `FailedPlanFacts.connected`). */
function idle(f: FailedPlanFacts, role: string): boolean {
  return f.connected !== undefined && f.provider(role) === "built" && !f.connected(role)
}

/**
 * The constraints one failed plan teaches, in detection order:
 *
 * - B60/B61: a new shared provider whose site cannot reach several consumers → `providerSplit` (one provider each).
 * - B61: a failed feed from a provider the graph has → `providerNoTap` (reassign just that consumer).
 * - D68: a new producer that cannot be placed while a built one of its item has capacity → `fallback` (tap that one).
 * - B71/B80: a route into a port that found no merge target, or into a port another belt feeds → `noMerge`.
 * - B246: a route from a built provider already marked `noTap` that still finds no start (its port feeds another
 *   consumer, and taps are off) → `providerShort` (the design plans a parallel provider).
 * - B72: a new provider folded into a shared mine whose route failed → `ownSite`.
 * - B19: a failed connection from a provider the graph has → `noTap` (P98: only when `bansProvider`).
 */
export function learnFromFailure(f: FailedPlanFacts): Learned[] {
  const out: Learned[] = []
  for (const { key, failure } of f.failures) {
    // B316: a route that waits on another goal's build says nothing about the tap, merge or provider.
    if (failure.kind === "busy" || failure.kind === "belt-tier") continue
    const [module] = string.match(key, "^module:(.*)$")
    const v = failure.reason
    for (const e of f.edges) {
      if (e.role !== key) continue
      let outgoing = 0
      for (const other of f.edges) if (other.from === e.from) outgoing++
      if (outgoing >= 2 && f.nodes.some((n) => n.role === e.from) && f.provider(e.from) !== "built") {
        out.push({ kind: "providerSplit", key: e.from, replan: "parallel providers", say: `${e.from} cannot reach every consumer from one site; planning parallel providers per consumer` })
      }
    }
    // Review fix (M7d.5 Layers14): a failed route from an idle provider does not say tapping it is wrong. Forking one
    // for the consumer just builds another idle provider the same way (96 unconnected coal mines for one smelter).
    for (const e of f.edges) {
      if (e.role === key && f.provider(e.from) !== undefined && !idle(f, e.from)) out.push({ kind: "providerNoTap", key: feedKey(e.from, e.to, e.toPort), replan: "without taps" })
    }
    for (const n of f.nodes) {
      if (n.id !== module || n.item === undefined || !f.fallbackFor(n.item)) continue
      out.push({ kind: "fallback", key: n.item, replan: "without taps", say: `D68 ${n.role} can't be placed (${v}): new ${n.item} consumers tap a built producer with capacity` })
    }
    for (const e of f.edges) {
      if (e.role !== key) continue
      if (failure.kind !== "no-merge-target" && !f.portFed(e.to, e.toPort, e.role)) continue
      const port = portKey(e.to, e.toPort)
      out.push({ kind: "noMerge", key: port, replan: "without that merge", say: `${port} takes no merge (${v}); its provider keeps it whole` })
    }
    for (const e of f.edges) {
      if (e.role !== key || f.provider(e.from) !== undefined) continue
      for (const n of f.nodes) {
        const mine = n.role === e.from ? f.aliasOf(n.id) : undefined
        if (mine !== undefined) out.push({ kind: "ownSite", key: n.role, replan: "a mine of its own", say: `${n.role} shared mine ${mine} has no route (${v}); it gets a site of its own` })
      }
    }
    for (const e of f.edges) {
      if (e.role === key && f.provider(e.from) !== undefined && !idle(f, e.from) && bansProvider(f, e, failure)) out.push({ kind: "noTap", key: e.from, replan: "without taps", say: `${e.from} is not tapped again (${v})` })
    }
    // B246 (bench5 seed 44444, min 220): a built advanced-circuit provider fed one blue module; the design gave a second
    // blue module the same provider, whose port was taken, with taps off after the first "no start". Every replan
    // failed "no start" again (8 in a row, fail fast). Without taps such a provider can serve no one new.
    for (const e of f.edges) {
      // B299 (`v298b` seed 3333 g91): a pipe route says it as `start-sealed` (the oil
      // complex's petroleum port held by a built line, its tap spots walled in; 4 attempts failed the same way).
      const noStart = failure.reason === "no start" || failure.kind === "start-sealed"
      if (e.role !== key || !noStart || f.provider(e.from) !== "built" || f.untappable?.(e.from) !== true) continue
      out.push({ kind: "providerShort", key: e.from, replan: "parallel providers", say: `${e.from} cannot be tapped and its port is taken (${v}); planning a parallel provider` })
    }
  }
  return out
}

/**
 * Review fix (M7d.5 Layers14): after a goal spent its plans, the idle providers whose route to a **built** consumer
 * failed. Each was placed by an earlier layer goal before its consumer existed; moving it lets the design plan it again
 * together with that route (an edge to a built consumer belongs to the provider's goal), placed toward the consumer.
 * A consumer that is not built yet is the plan's own module: re-placing it is the plan's job (`tryReplace`).
 */
export function idleProviderMoves(f: FailedPlanFacts): string[] {
  const out: string[] = []
  for (const { key } of f.failures) {
    for (const e of f.edges) {
      if (e.role !== key || !idle(f, e.from) || f.provider(e.to) !== "built" || out.indexOf(e.from) >= 0) continue
      out.push(e.from)
    }
  }
  out.sort()
  return out
}

/** B580: whether a plan failed because a water pump found no shore (`failures`: by `module:<node id>`). */
export function waterless(failures: { key: string; failure: { kind: string } }[], nodes: { id: string; generator?: string }[]): boolean {
  return failures.some((x) => (x.failure.kind === "no-site" || x.failure.kind === "no-position") && nodes.some((n) => x.key === `module:${n.id}` && n.generator === "water-pump"))
}

/**
 * B191 (`m7-b186` seed 3333, min ~300): after a power goal spent its plans, the steam roles whose fuel route (`item`
 * `fuel`) found no path. The fuel's nearest free patch was thousands of tiles out (a 5760-tile plan region): no belt
 * reaches it, so new power comes from solar fields until the exploration finds another patch (as B185's no-patch).
 */
export function unreachableFuel(f: FailedPlanFacts, fuel: string, isPower: (this: void, role: string) => boolean): string[] {
  const out: string[] = []
  for (const { key } of f.failures) {
    for (const e of f.edges) {
      if (e.role !== key || e.item !== fuel || !isPower(e.to) || out.indexOf(e.to) >= 0) continue
      out.push(e.to)
    }
  }
  out.sort()
  return out
}

/** The strongest replan among the newly added constraints (the order the factory always reported them in). */
export function strongestReplan(added: Replan[]): Replan | undefined {
  for (const r of ["parallel providers", "without that merge", "a mine of its own", "without taps"] as Replan[]) if (added.indexOf(r) >= 0) return r
  return undefined
}

/**
 * B315 (organic2 seed 3333, g100/g102: 8 plans in a row): the pinned fields (pumpjack-field roles, placed `at` a field
 * the factory chose) whose own outgoing pipe failed with "no pipe path" in a goal that spent its attempts. The field does
 * not move between attempts, so the next goal would choose it again; its wells are marked bad instead
 * (`markUnreachableMinePatches`). A connection key reads `<source role>=><consumer role>.<port>`.
 */
export function unroutableFields(failures: { key: string; failure: { reason: string } }[], fieldRoles: string[]): string[] {
  const out: string[] = []
  for (const f of failures) {
    if (string.find(f.failure.reason, "no pipe path", 1, true)[0] === undefined) continue
    const [src] = string.match(f.key, "^(.-)=>")
    if (src !== undefined && fieldRoles.indexOf(src) >= 0 && out.indexOf(src) < 0) out.push(src)
  }
  out.sort()
  return out
}

/**
 * B467 (br40 seed 1459426, 688 failed plans in 13 game-hours): the new mines (outpost roles) whose own belt failed in a
 * goal that spent its attempts, with the search from the mine's side run out: no belt leads off that ground (water
 * around it), within the plan's window at least. Every later goal chose the same patch, the only free one; it is marked
 * dead instead (`markUnreachableMinePatches`), so the exploration looks for another. A failure at the consumer's end says
 * nothing about the mine.
 */
export function cutOffMines(failures: { key: string }[], evidence: { kind: string; subject: string; mode?: string; sealed?: { side: "start" | "goal" } }[], mineRoles: string[]): string[] {
  const out: string[] = []
  for (const ev of evidence) {
    if (ev.kind !== "route" || ev.mode === "pipe" || ev.sealed?.side !== "start" || !failures.some((x) => x.key === ev.subject)) continue
    const [src] = string.match(ev.subject, "^(.-)=>")
    if (src !== undefined && mineRoles.indexOf(src) >= 0 && out.indexOf(src) < 0) out.push(src)
  }
  out.sort()
  return out
}

/**
 * M7c.8: an outpost goal (one with a fixed site) whose only failures are pole lines (`power:<owner>`) fails the same way
 * on every attempt: the region radius ladder doesn't bound the pole search, the ground between site and base does.
 */
export function retryCannotHelp(outpost: boolean, failures: { key: string }[]): boolean {
  if (!outpost || failures.length === 0) return false
  for (const f of failures) if (string.find(f.key, "^power:")[0] === undefined) return false
  return true
}

/** What a failed plan attempt was: its reason, the layout revision it planned on and its region. */
export interface FailedAttempt {
  reason: string
  revision?: number
  region?: { x: number; y: number; w: number; h: number }
}

/**
 * B481 (`dg66`, `bg63` seed 3333, 6.9-7.4 h): a failed goal plans again with a 1.5 times wider radius, up to 4 attempts, but the
 * region stops growing at its cap (480). The same crude pipe search then ran 4 times, 75 s of computing each, to the same node
 * count. An attempt that fails for the same reason, on the same layout and region as the one before, will not do better.
 */
export function sameFailure(last: FailedAttempt | undefined, now: FailedAttempt): boolean {
  if (last === undefined || last.reason !== now.reason || last.revision === undefined || last.revision !== now.revision) return false
  const a = last.region
  const b = now.region
  return a !== undefined && b !== undefined && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h
}

/** A failed route's seal evidence, as `PlanEvidence` carries it (only the fields the no-feed rule reads). */
export interface SealEvidence {
  kind: string
  subject: string
  sealed?: { side: "start" | "goal"; port: PortRef; edge?: boolean }
}

/**
 * B57/B61 (review fix): the consumer ports a failed plan may mark `noFeed`. The evidence was proved on the **failed
 * plan's** layout, whose own routes can be what walled the port in (B63); those routes are discarded with the plan. A
 * port is only marked when the persistent `layout` still seals that very port (`sealedInputs`, unfed inputs only), not
 * when any other input of the module is sealed. `idOfRole` maps a connection subject's consumer role to its module id.
 */
export function noFeedPorts(layout: LayoutState, terrain: TerrainView, evidence: SealEvidence[], idOfRole: (this: void, role: string) => string | undefined, escape: number): PortRef[] {
  if (escape <= 0) return []
  const candidates: PortRef[] = []
  for (const { port } of sealedGoalPorts(layout, evidence)) candidates.push(port)
  for (const ev of evidence) {
    if (ev.kind !== "route" || ev.sealed === undefined || ev.sealed.edge === true) continue
    const m = string.match(ev.subject, "=>([^%.]+)%.([^%s]+)")
    if (m[0] === undefined || m[1] === undefined) continue
    const id = idOfRole(m[0])
    if (id !== undefined) candidates.push({ module: id as PortRef["module"], port: m[1] })
  }
  const sealedOf: Record<string, string[]> = {}
  const out: PortRef[] = []
  const seen: Record<string, boolean> = {}
  for (const c of candidates) {
    const key = `${c.module}.${c.port}`
    if (seen[key] === true || findModule(layout, c.module) === undefined) continue
    seen[key] = true
    const fed: Record<string, boolean> = {}
    for (const rid of layout.routeOrder) {
      const r = layout.routes[rid]
      if (r !== undefined && r.to.module === c.module) fed[r.to.port] = true
    }
    sealedOf[c.module] ??= sealedInputs(layout, terrain, c.module, fed, escape)
    if (sealedOf[c.module].indexOf(c.port) >= 0) out.push(c)
  }
  return out
}

/**
 * B281 (`acc6`/`acc7` seed 3333, labs' blue input): a belt route into a port whose window was already widened
 * (`widened`) that fails again in rip mode is enclosure: wider windows never proved the seal, every search failed
 * anyway (up to 13.5M work units each), and the goal looped (B279). An edge-cut goal seal on such a port loses its
 * `edge`; a rip-mode failure with no proof gets a goal seal (so `noFeed` and relocation act). Returns the subjects.
 */
export function escalateWidenedSeals(
  evidence: { kind: string; subject: string; mode?: string; rip?: boolean; reason?: string; sealed?: { side: "start" | "goal"; port: PortRef; edge?: boolean }; goal?: PortRef }[],
  widened: (this: void, port: PortRef) => boolean,
): string[] {
  const out: string[] = []
  for (const ev of evidence) {
    if (ev.kind !== "route" || ev.mode === "pipe") continue
    if (ev.sealed !== undefined) {
      if (ev.sealed.side !== "goal" || ev.sealed.edge !== true || !widened(ev.sealed.port)) continue
      ev.sealed.edge = false
      out.push(ev.subject)
    } else if (ev.rip === true && ev.goal !== undefined && widened(ev.goal) && out.indexOf(ev.subject) < 0) {
      ev.sealed = { side: "goal", port: ev.goal, edge: false }
      out.push(ev.subject)
    }
  }
  return out
}

/**
 * B387 (fx5 seed 44444, labs' blue input, 5.3-7.7 h): a belt route into a built module's input port that failed for
 * good in rip mode while the seal check never proved anything (its relaxed floods always met: the pocket in front of the
 * port opened only where a belt would feed a neighbour). Without a proof the port was never widened (B63), so B281 never
 * treated it as enclosed, and g64, g66 (3 attempts) and g68 failed the same way for 2.4 game-hours with no blue science.
 * Such a port gets the wider window like a proved one; failing again there, B281 treats it as sealed. Only subjects the
 * plan finally failed count (`failed`): evidence also keeps rungs that later recovered. Returns the goal ports.
 */
export function unprovenWalledGoals(
  layout: LayoutState,
  evidence: { kind: string; subject: string; mode?: string; rip?: boolean; reason?: string; sealed?: unknown; goal?: PortRef }[],
  failed: Record<string, boolean>,
): PortRef[] {
  const out: PortRef[] = []
  const seen: Record<string, boolean> = {}
  for (const ev of evidence) {
    if (ev.kind !== "route" || ev.mode === "pipe" || ev.rip !== true || ev.sealed !== undefined || ev.goal === undefined) continue
    if (ev.reason !== "no path" || failed[ev.subject] !== true || findModule(layout, ev.goal.module) === undefined) continue
    const key = `${ev.goal.module}.${ev.goal.port}`
    if (seen[key] === true) continue
    seen[key] = true
    out.push(ev.goal)
  }
  return out
}

/**
 * B60/B283: a built node whose growth has no expansion unit is an unexpandable provider (`providerShort`): the design
 * keeps it and plans a parallel one for the rest. Lab arrays count too (B247 plans `labs/2`); `acc7b` seed 222 skipped
 * them and stayed at 6 of 34 labs.
 */
export function unexpandableProvider(kind: string | undefined, growth: { units: number; upgrade?: boolean }): boolean {
  if (growth.units >= 1 || growth.upgrade === true) return false
  return kind === "module" || kind === "outpost" || kind === "labs"
}
