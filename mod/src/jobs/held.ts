// B591 (user, in-session 2026-12-28: "Yes go ahead with all three", to: keep the old mine until ore from the new one is
// actually arriving). A consumer port that takes one belt only gets its new mine's belt once the old line is out of the way
// (B259). The old mine used to be picked up as soon as that was decided, and the consumer stood dry until the new line was
// planned and built: a median of 57 game-min in the 9 of 80 games that showed it. Replaying 34 recorded plans as if the old
// mine were gone, 495 of their 12,613 new belt tiles (median 14 a plan) lay on the old mine or its line. So the old mine leaves
// the layout at once, but its pick-up jobs are held and it keeps producing. Only a plan that feeds those ports may use its
// ground; that build lays everything that does not touch what still stands, then lets the old mine go (`planner/runtime.ts`).

import type { JobId } from "../shared/ids"
import { LuaEntity } from "factorio:runtime"
import { getJob } from "./board"
import { isLine } from "../world/line-pieces"
import { hasNetwork, orderRemoval, sweepOrders } from "./robot-orders"
import type { FactionState, JobPayload } from "./types"

/**
 * B614 (user, in-session 2026-12-29): the priority of the last pieces of a rebuilt line once the old one is cut: ahead of all
 * other building, just below power (`goal-holds.ts` `POWER_JOB_PRIORITY`).
 */
export const SWITCH_JOB_PRIORITY = 99

/**
 * B614: raises the open place jobs `ids` that close a cut line to `SWITCH_JOB_PRIORITY`: of belts and pipes, or those
 * `closes` picks. Poles go first anyway (B54).
 */
export function hurryLines(faction: FactionState, ids: JobId[], closes: (this: void, ghost: LuaEntity) => boolean = (g) => isLine(g.ghost_type)): void {
  for (const id of ids) {
    const j = getJob(faction.board, id)
    if (j === undefined || j.payload.kind !== "place" || !j.payload.ghost.valid || !closes(j.payload.ghost)) continue
    j.priority = math.max(j.priority, SWITCH_JOB_PRIORITY)
  }
}

/** An old provider that keeps producing until its consumers' new line stands. */
export interface Handover {
  /** Its role: gone from the graph already. */
  role: string
  /** The consumer ports (`node.port`) it still feeds. */
  ports: string[]
  /** Those whose new line stands but for what is in its way. */
  ready: string[]
  jobs: JobId[]
}

/** What a job takes away: the target of a pick-up, or the splitter a belt is swapped in over (B519, B623). */
export function removes(p: JobPayload | undefined): LuaEntity | undefined {
  const target = p !== undefined && (p.kind === "clear" || (p.kind === "upgrade" && p.at !== undefined)) ? p.target : undefined
  return target !== undefined && target.valid ? target : undefined
}

/** Holds the pick-up `jobs` of the old provider `role` that still feeds `ports`. */
export function hold(faction: FactionState, role: string, ports: string[], jobs: JobId[]): void {
  const held: JobId[] = []
  for (const id of jobs) {
    const j = getJob(faction.board, id)
    if (j === undefined || j.status !== "open" || removes(j.payload) === undefined) continue
    j.held = true
    // An entity marked for deconstruction stops working at once (B347).
    if (j.payload.kind === "clear" && j.payload.robotOrdered === true) {
      j.payload.robotOrdered = undefined
      if (j.payload.target.to_be_deconstructed()) j.payload.target.cancel_deconstruction(faction.force)
    }
    held.push(id)
  }
  if (held.length === 0) return
  const mine: Record<number, boolean> = {}
  for (const id of held) mine[id] = true
  if (faction.deconOrders !== undefined) faction.deconOrders = faction.deconOrders.filter((o) => mine[o.job] !== true)
  ;(faction.handovers ??= []).push({ role, ports, ready: [], jobs: held })
}

/** Lets the old provider `h` go: its pick-up jobs are ordinary ones from now on. */
export function release(faction: FactionState, h: Handover, why: string): void {
  let n = 0
  for (const id of h.jobs) {
    const j = getJob(faction.board, id)
    if (j === undefined || j.held !== true) continue
    j.held = undefined
    if (j.status !== "open" || removes(j.payload) === undefined) continue
    n++
    if (j.payload.kind === "clear" && hasNetwork(faction, j.payload.target.surface.name)) orderRemoval(faction, id, j.payload)
  }
  faction.handovers = (faction.handovers ?? []).filter((x) => x !== h)
  if (faction.handovers.length === 0) faction.handovers = undefined
  sweepOrders(faction)
  log(`[rival-engineers] faction ${faction.name}: ${h.role} is let go: ${why}; ${n} entities to deconstruct (B591)`)
}

/** The old providers that still feed one of `ports`. */
export function feeding(faction: FactionState, ports: Record<string, boolean>): Handover[] {
  return (faction.handovers ?? []).filter((h) => h.ports.some((p) => ports[p] === true))
}

/** Whether `e` is a piece of an old provider that is still held. */
export function holds(faction: FactionState, e: LuaEntity): boolean {
  for (const h of faction.handovers ?? []) for (const id of h.jobs) {
    const j = getJob(faction.board, id)
    if (j?.held === true && removes(j.payload) === e) return true
  }
  return false
}

/** Every port a held provider still feeds. */
export function heldPorts(faction: FactionState): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const h of faction.handovers ?? []) for (const p of h.ports) out[p] = true
  return out
}

/** Whether it still brings anything: a mining drill of it that has ore and power or fuel. */
export function produces(faction: FactionState, h: Handover): boolean {
  const s = defines.entity_status
  for (const id of h.jobs) {
    const j = getJob(faction.board, id)
    const t: LuaEntity | undefined = j !== undefined && j.payload.kind === "clear" && j.payload.target.valid ? j.payload.target : undefined
    if (t === undefined || t.type !== "mining-drill") continue
    if (t.status !== s.no_minable_resources && t.status !== s.no_fuel && t.status !== s.no_power) return true
  }
  return false
}
