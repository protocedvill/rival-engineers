// Line pieces whose ghosts wait for a pick-up or a swap (`FactionState.pendingGhosts`).

import { routeEntities } from "../planner/build-list"
import type { LayoutState } from "../planner/layout"
import { findEntities } from "../work"
import { failJob, getJob } from "./board"
import { addClearJob, addPlaceJob, clearJobFor, factionSurface } from "./faction"
import type { FactionState, PendingGhost } from "./types"

/**
 * B635 (user, in-session 2026-12-30): the line piece `p` was held for is gone from the plan. When another line has a piece
 * on that spot now, `p` becomes that one: `norep9` 8080808's coal line changed name while a splitter on it was picked up,
 * its belt was dropped, and two smelters stood without coal for the rest of the game. A swap under way (B519) goes on only
 * for the same piece; otherwise it ends first.
 */
function handOver(faction: FactionState, layout: LayoutState, p: PendingGhost): void {
  const now = routeEntities(layout).find((e) => e.x === p.x && e.y === p.y)
  if (now === undefined) return
  if (p.swap !== undefined && (now.name !== p.name || now.dir !== p.dir || now.ioType !== p.ioType)) return
  log(`[rival-engineers] faction ${faction.name}: the pending ${p.name} at ${p.x},${p.y} goes to ${now.owner ?? "?"}: ${p.owner} is gone (B635)`)
  p.name = now.name
  p.dir = now.dir
  p.ioType = now.ioType
  p.owner = now.owner
}

/** B102: each faction's `pendingGhosts` whose clear jobs are over get their ghost and place job. */
export function placePendingGhosts(): void {
  for (const name of storage.factionOrder) {
    const faction = storage.factions[name]
    const list = faction.pendingGhosts
    if (list === undefined || list.length === 0) continue
    const f = storage.factories?.[name]
    const left: typeof list = []
    for (const p of list) {
      if (p.owner !== undefined && f !== undefined && f.layout.routes[p.owner as never] === undefined) handOver(faction, f.layout, p)
      let waiting = false
      for (const id of p.after) {
        const j = getJob(faction.board, id)
        if (j !== undefined && j.status !== "done" && j.status !== "failed") waiting = true
      }
      if (p.swap !== undefined) {
        // B519: the belt is swapped in over the splitter. The line was dropped meanwhile, or the swap ended without its
        // belt: the splitter is picked up as before.
        const dropped = p.owner !== undefined && f !== undefined && f.layout.routes[p.owner as never] === undefined
        if (waiting && !dropped) {
          left.push(p)
          continue
        }
        const surface = factionSurface(faction)
        const stands = findEntities(surface, { name: p.name, position: { x: p.x, y: p.y }, force: faction.force, limit: 1 })[0]
        if (!waiting && stands !== undefined && stands.direction === p.dir) continue
        if (waiting) for (const id of p.after) failJob(faction.board, id, "its line was dropped", game.tick)
        const old = p.swap
        p.swap = undefined
        if (old.valid) {
          p.after = [(clearJobFor(faction, old) as typeof p.after[0] | undefined) ?? addClearJob(faction, old, p.priority)]
          left.push(p)
          continue
        }
        waiting = false
        // The swap is over: another piece may stand there in the plan now.
        if (dropped && f !== undefined) handOver(faction, f.layout, p)
      }
      if (waiting) {
        left.push(p)
        continue
      }
      // B158: a piece held for a kept route must not come back if that route was dropped or rerouted away from the
      // tile in the meantime; it would be an unplanned ghost with a job.
      if (p.owner !== undefined && f !== undefined && f.layout.routes[p.owner as never] === undefined) {
        // B158: the kept route was dropped; a piece held for it must not come back as an unplanned ghost. (Do not require
        // the tile in `route.tiles`: while the splitter is cleared, the head tile is owned by the tap, not the trunk —
        // the B102 splitter-hole case.)
        log(`[rival-engineers] faction ${faction.name}: dropping the pending ${p.name} at ${p.x},${p.y}: ${p.owner} is gone`)
        continue
      }
      // B635: the line it was handed over to may have its piece there already.
      const there = findEntities(factionSurface(faction), { position: { x: p.x, y: p.y }, force: faction.force })
      if (there.some((e) => (e.name === p.name || (e.type === "entity-ghost" && e.ghost_name === p.name && faction.ghostJobs[e.unit_number ?? 0] !== undefined)) && e.direction === p.dir)) continue
      const params: Record<string, unknown> = { name: "entity-ghost", inner_name: p.name, position: { x: p.x, y: p.y }, direction: p.dir, force: faction.force }
      if (p.ioType !== undefined) params.type = p.ioType
      const ghost = factionSurface(faction).create_entity(params as never)
      log(`[rival-engineers] faction ${faction.name}: B102 puts ${p.name} back at ${p.x},${p.y} under a picked-up splitter${ghost === undefined ? ": ghost failed" : ""}`)
      if (ghost !== undefined) addPlaceJob(faction, ghost, { priority: p.priority })
    }
    faction.pendingGhosts = left
  }
}
