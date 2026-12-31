/**
 * B571 (user, in-session 2026-12-27: "If it can be proven that the supplier can grow, then it should count as available"):
 * by how many units each placed provider can grow where it stands, found with the growth planner's own checks. Before, the
 * units its shape allows counted, whatever lay around it: of ~3,650 growths refused in 172 games about 80% failed on the
 * ground. What is left (routes that find no way, too many pick-ups) shows when the growth is planned, before any new
 * consumer is connected (P122).
 */
import { prototypeFacts } from "../modules/prototype-facts"
import { findModule, growthDef } from "../planner/layout"
import { confirmUnits, groundUnits } from "../planner/placement"
import type { LayoutPolicy } from "../planner/policy"
import { claimView } from "../planner/runtime"
import { terrainView } from "../planner/terrain"
import type { FactoryState } from "./factory-state"

/** What was found for one provider: its units, and the module and ground they were found on. */
export interface GrowRoom {
  units: number
  on: string
}

/**
 * Checks every provider not looked at yet, and one of the others in turn (the ground and the ore change as the game goes
 * on): its tiles each time, the grown module itself where it was found to have room (what stops it need not stand on those
 * tiles, review) or where the module or the answer of the tiles is a new one.
 */
export function updateGrowRoom(f: FactoryState, surface: string, policy: LayoutPolicy): void {
  const t = storage.terrains?.[f.terrain]
  if (t === undefined) return
  const old = f.growRoom ?? {}
  const room: Record<string, GrowRoom> = {}
  const seen: string[] = []
  const look = (id: string): GrowRoom => {
    const m = findModule(f.layout, id)!
    const view = claimView(f.faction, surface, terrainView(t), false)
    const ground = groundUnits(f.layout, view, prototypeFacts, policy, m)
    const on = `${m.canonical.id}:${ground.head}:${ground.tail}`
    return old[id]?.on === on && old[id].units === 0 ? old[id] : { units: confirmUnits(f.layout, view, prototypeFacts, policy, m, ground), on }
  }
  for (const id of f.graph.nodeOrder) {
    const n = f.graph.nodes[id]
    // B641: one still being built too: its place in the layout is known, and it is booked from then on.
    if ((n.lifecycle !== "built" && n.lifecycle !== "building") || n.item === undefined || (n.kind !== "module" && n.kind !== "outpost")) continue
    const m = findModule(f.layout, id)
    if (m === undefined || (growthDef(m).expand?.maxUnits ?? 0) < 1) continue
    if (old[id] !== undefined) seen.push(id)
    room[id] = old[id] ?? look(id)
  }
  if (seen.length > 0) {
    const next = (f.growRoomNext ?? 0) % seen.length
    room[seen[next]] = look(seen[next])
    f.growRoomNext = next + 1
  }
  f.growRoom = room
}
