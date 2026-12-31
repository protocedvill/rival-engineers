// M7d.5/B67: a planned electric-pole ghost whose place job was dropped or never made keeps the *layout's* power graph
// connected, so `unpoweredModules` says the module is powered and no power repair runs. The world is an island. Adopt
// those orphans: a ghost the live layout plans and no open job builds gets a place job again.

import { LuaSurface } from "factorio:runtime"
import { failJob, getJob } from "../jobs/board"
import { addClearJob, addPlaceJob, clearJobFor } from "../jobs/faction"
import type { FactionState } from "../jobs/types"
import { prototypeFacts } from "../modules/prototype-facts"
import type { BuildParts, EntitySpec } from "../planner/build-list"
import { bumpLayout, LayoutState, PlannedPole, releasePoleTile } from "../planner/layout"
import type { PlannerEntry, TakenOver } from "../planner/runtime"
import { destroyEntity } from "../planner/terrain"
import type { JobId, PoleId, PoleLineId } from "../shared/ids"
import { tkey } from "../planner/grid"
import type { FactoryGoal } from "./factory-state"
import { findEntities } from "../work"
import { obstacleTypes } from "../character/cliffs"

/** Own pole ghosts the live layout plans, keyed name@tile. A module's own poles and the layout's line poles count. */
function plannedPoles(layout: LayoutState): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const p of layout.poles ?? []) out[`${p.name}@${p.x},${p.y}`] = true
  for (const m of layout.modules) {
    for (const e of m.def.entities) {
      if (prototypeFacts.entity(e.name)?.type !== "electric-pole") continue
      out[`${e.name}@${math.floor(m.origin.x + e.x)},${math.floor(m.origin.y + e.y)}`] = true
    }
  }
  return out
}

/**
 * Gives a place job back to every planned pole ghost without a live one. Returns how many were adopted. B219: run at
 * every factory upkeep, not only once per save: an orphan still appears whenever a place job fails and is pruned.
 * Ghosts in `owned` (unit numbers of a running build's ghosts) are left to that build's retry rounds.
 */
export function adoptPlannedPoles(surface: LuaSurface, faction: FactionState, layout: LayoutState, priority: number, owned: Record<number, boolean> = {}): number {
  const planned = plannedPoles(layout)
  let adopted = 0
  for (const gh of surface.find_entities_filtered({ type: "entity-ghost", force: faction.force })) {
    const proto = gh.ghost_prototype
    if (proto?.type !== "electric-pole" || gh.unit_number === undefined) continue
    const key = `${gh.ghost_name}@${math.floor(gh.position.x)},${math.floor(gh.position.y)}`
    if (planned[key] !== true || owned[gh.unit_number]) continue
    const old = faction.ghostJobs[gh.unit_number]
    let why = "no job"
    if (old !== undefined) {
      const j = getJob(faction.board, old)
      if (j !== undefined && j.status !== "failed" && j.status !== "done") continue
      why = j === undefined ? `job ${old} pruned` : `job ${old} ${j.status}${j.reason !== undefined ? `: ${j.reason}` : ""}`
      delete faction.ghostJobs[gh.unit_number]
    }
    // B219 (m7-b215 seed 3333): a pole ghost over a big rock lost its place job (the placement never succeeded) and cut
    // the only line to the oil outposts for hours. Trees and rocks in its footprint are cleared first.
    const deps: JobId[] = []
    for (const o of surface.find_entities_filtered({ area: gh.bounding_box, type: obstacleTypes(game.forces[faction.force]) })) {
      if (!o.valid) continue
      const existing = clearJobFor(faction, o)
      deps.push(existing !== undefined ? (existing as JobId) : addClearJob(faction, o, priority))
    }
    if (addPlaceJob(faction, gh, { priority, deps: deps.length > 0 ? deps : undefined }) === undefined) continue
    adopted++
    log(`[rival-engineers] faction ${faction.name}: adopts ${key} (${why}, ${deps.length} clear job(s)) (B219)`)
  }
  return adopted
}

/**
 * B158: a pole dropped from a building goal's plan by B46 must leave the world too. The goal's ghost (and its place
 * job) was stamped before the drop; leaving it behind is an orphan: the layout no longer plans the pole, the build no
 * longer owns it, and nothing gives it a job. It then blocks the crew, reads as a leftover and is never rebuilt, while
 * the layout's power graph still counted it (consumers read "powered" and the world is an island).
 */
export function dropEvictedPoleGhosts(surface: LuaSurface, faction: FactionState, dropped: PlannedPole[], placeJobs?: JobId[]): number {
  let removed = 0
  for (const p of dropped) {
    for (const gh of findEntities(surface, { ghost_name: p.name, position: { x: p.x + 0.5, y: p.y + 0.5 }, force: faction.force, limit: 1 })) {
      const unit = gh.unit_number
      destroyEntity(gh)
      removed++
      if (unit === undefined) continue
      const job = faction.ghostJobs[unit]
      delete faction.ghostJobs[unit]
      if (job !== undefined && placeJobs !== undefined) {
        const i = placeJobs.indexOf(job)
        if (i >= 0) placeJobs.splice(i, 1)
      }
    }
  }
  return removed
}

/** B633: nor is an old pole swapped into a dropped one any more: its job leaves `poleJobs`, open or waiting for another try. */
export function dropPoleSwaps(faction: FactionState, dropped: PlannedPole[], poleJobs: JobId[]): void {
  for (let i = poleJobs.length - 1; i >= 0; i--) {
    const u = getJob(faction.board, poleJobs[i])?.payload
    if (u?.kind !== "upgrade" || !u.target.valid) continue
    const at = u.target.position
    if (!dropped.some((p) => p.name === u.name && p.x === math.floor(at.x) && p.y === math.floor(at.y))) continue
    failJob(faction.board, poleJobs[i], "B633: its pole left the plan", game.tick)
    poleJobs.splice(i, 1)
  }
}

/** B46: removes the poles at `gone` (`name@x,y`) from a building goal's own layout and parts; returns how many. */
export function dropPlannedPoles(layout: LayoutState, parts: BuildParts | undefined, gone: Record<string, boolean>): PlannedPole[] {
  const drop: Record<string, boolean> = {}
  const kept: PlannedPole[] = []
  const dropped: PlannedPole[] = []
  for (const p of layout.poles ?? []) {
    if (!gone[`${p.name}@${p.x},${p.y}`]) {
      kept.push(p)
      continue
    }
    drop[p.id] = true
    dropped.push(p)
    releasePoleTile(layout, tkey(p.x, p.y), p.line)
  }
  if (dropped.length === 0) return dropped
  layout.poles = kept
  if (parts !== undefined) parts.poles = parts.poles.filter((id) => !drop[id])
  // B158: a line must not keep the id of a pole that no longer exists (`checkLayoutIndexes`: "names missing pole").
  if (layout.poleLines !== undefined) {
    const lines: typeof layout.poleLines = []
    for (const line of layout.poleLines) {
      const poles = line.poles.filter((id) => drop[id] !== true)
      if (poles.length > 0) lines.push({ ...line, poles })
    }
    layout.poleLines = lines
  }
  bumpLayout(layout)
  return dropped
}

/** What `dropPolesFromBuilding` reads of a goal. */
type BuildingGoal = Pick<FactoryGoal, "id" | "status" | "plan" | "growBuild">

/**
 * B46: a goal still building may have planned some of the poles `layout` evicted for `by`. Its own copy of its plan drops
 * them, so it neither ghosts them once its clearing is done nor re-places them in a leftover round (seed 11: g10's route
 * evicted the mall's pole line while the mall was still clearing; the mall then ghosted a pole onto g10's built belt).
 * B477 (`fa60`, `bg63`, `hh67` seed 98765, 0.4 h): only plans were covered. Growth g7 of the first steam block had a pole
 * at 894,7 in its `growBuild.add` when the lab plan g9 evicted it; g7 then met g9's planned inserter there and was
 * abandoned ("growth blocked"), and the block's five later boilers stood without water for 15 game-hours. Growths and
 * repairs drop them too.
 */
export function dropPolesFromBuilding(surface: LuaSurface, faction: FactionState, goals: BuildingGoal[], by: BuildingGoal, layout: LayoutState, entryOf: (this: void, id: string) => PlannerEntry | undefined, adds: EntitySpec[]): void {
  if ((layout.evictedPoles?.length ?? 0) === 0) return
  // A pole the new lines place at the same spot stays.
  const stays: Record<string, boolean> = {}
  for (const p of layout.poles ?? []) stays[`${p.name}@${p.x},${p.y}`] = true
  const gone: Record<string, boolean> = {}
  for (const p of layout.evictedPoles ?? []) if (!stays[`${p.name}@${p.x},${p.y}`]) gone[`${p.name}@${p.x},${p.y}`] = true
  // B625: what `by` places instead, which the builds that lose poles wait for before they take their old lines down.
  const instead = adds.filter((e) => prototypes.entity[e.name]?.type === "electric-pole").map((e) => ({ name: e.name, x: e.x, y: e.y }))
  const takeOver = (b: { takenOver?: TakenOver[] } | undefined, lost: number): void => {
    if (b === undefined || instead.length === 0) return
    // The poles it waits for already may be the ones taken over now.
    if (lost === 0 && !(b.takenOver ?? []).some((t) => t.poles.some((p) => gone[`${p.name}@${math.floor(p.x)},${math.floor(p.y)}`] === true))) return
    b.takenOver = [...(b.takenOver ?? []).map((t) => ({ goal: t.goal, poles: t.poles.filter((p) => gone[`${p.name}@${math.floor(p.x)},${math.floor(p.y)}`] !== true) })), { goal: by.id, poles: instead }]
  }
  for (const other of goals) {
    if (other === by || other.status !== "building") continue
    let dropped: PlannedPole[] = []
    let ghosts = 0
    const entry = other.plan !== undefined ? entryOf(other.plan) : undefined
    if (entry?.job !== undefined) {
      dropped = dropPlannedPoles(entry.job.layout, entry.build?.parts, gone)
      ghosts = dropEvictedPoleGhosts(surface, faction, dropped, entry.build?.placeJobs)
      dropPoleSwaps(faction, dropped, entry.build?.poleJobs ?? [])
    }
    const b = other.growBuild
    if (b !== undefined && b.phase !== "done") {
      const isGone = (e: EntitySpec): boolean => gone[`${e.name}@${math.floor(e.x)},${math.floor(e.y)}`] === true
      const poles: PlannedPole[] = []
      for (const e of b.add) if (isGone(e)) poles.push({ id: e.owner as PoleId, name: e.name, x: math.floor(e.x), y: math.floor(e.y), line: e.owner as PoleLineId })
      if (poles.length > 0) {
        b.add = b.add.filter((e) => !isGone(e))
        ghosts += dropEvictedPoleGhosts(surface, faction, poles, b.placeJobs)
        dropPoleSwaps(faction, poles, b.poleJobs ?? [])
        for (const p of poles) dropped.push(p)
      }
    }
    takeOver(entry?.build, dropped.length)
    takeOver(b, dropped.length)
    if (dropped.length > 0) log(`[rival-engineers] faction ${faction.name}: goal ${by.id} evicts ${dropped.length} poles goal ${other.id} has not built yet (B46)${ghosts > 0 ? ` (removes ${ghosts} ghost(s))` : ""}`)
  }
}
