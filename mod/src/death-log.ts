// fx8 (2026-12-18): faction buildings were destroyed in 6 of 9 seeds with no enemies on the map, and nothing logged it
// (remnants in the frame dumps were the only trace; rx8 5387208 lost its only brick site's drill). Diagnostic only: it
// logs and decides nothing. Each death, and the first damage a building takes in a while, is logged with the engine's
// cause and the crew and cars nearby (what they were doing, how fast they moved), so the cause can be found even when
// the engine reports none.
import { LuaEntity, OnEntityDamagedEvent, OnEntityDiedEvent } from "factorio:runtime"
import { FORCE_PREFIX } from "./jobs/faction"

/** Tiles around the entity searched for crew members and cars (agent value, diagnostic only). */
const NEAR_TILES = 16
/** A damaged entity is logged again only after this many ticks (agent value: one game-minute; diagnostic only). */
const DAMAGE_LOG_TICKS = 3600

// Log rate limiting only (never read by decisions), so it may live outside `storage`.
const lastDamageLog: Record<number, number> = {}

function isFaction(e: LuaEntity): boolean {
  return string.sub(e.force.name, 1, FORCE_PREFIX.length) === FORCE_PREFIX
}

function describeCause(c: LuaEntity | undefined): string {
  if (c === undefined || !c.valid) return "unknown"
  const driver = c.type === "car" ? c.get_driver() : undefined
  return `${c.name} (${c.type}${driver !== undefined ? ", driven" : ""}${c.type === "car" ? string.format(", speed %.3f", c.speed ?? 0) : ""})`
}

/** The crew members and cars near `e`: distance, vehicle and speed, and the running action of each member. */
function nearby(e: LuaEntity): string {
  const p = e.position
  const parts: string[] = []
  const faction = storage.factions[string.sub(e.force.name, FORCE_PREFIX.length + 1)]
  for (const id of faction?.crew ?? []) {
    const m = storage.crew[id]
    if (m === undefined || m.dead || !m.character.valid) continue
    const q = m.character.position
    const d = math.sqrt((q.x - p.x) ** 2 + (q.y - p.y) ** 2)
    if (d > NEAR_TILES) continue
    const ctrl = storage.controllers[m.controller]
    const runId = ctrl?.queue[0]
    const run = runId !== undefined ? storage.actions[runId] : undefined
    const v = m.character.vehicle
    parts.push(string.format("crew %d %.1f tiles%s%s", id, d, v !== undefined && v.valid ? string.format(" in %s speed %.3f", v.name, v.speed ?? 0) : "", run !== undefined ? ` doing ${run.spec.kind}` : " idle"))
  }
  for (const car of e.surface.find_entities_filtered({ type: "car", position: p, radius: NEAR_TILES })) {
    const q = car.position
    parts.push(string.format("%s %.1f tiles speed %.3f%s", car.name, math.sqrt((q.x - p.x) ** 2 + (q.y - p.y) ** 2), car.speed ?? 0, car.get_driver() !== undefined ? " driven" : ""))
  }
  return parts.length > 0 ? parts.join("; ") : "no crew or car within " + NEAR_TILES
}

/** dv1 seed 222 / fx8: a character's or faction building's death, with its cause and damage type. */
export function logEntityDeath(e: OnEntityDiedEvent): void {
  const ent = e.entity
  if (!ent.valid || (ent.type !== "character" && !isFaction(ent))) return
  const p = ent.position
  const what = ent.type === "character" ? "CHARACTER DIED" : `ENTITY DIED ${ent.name}`
  log(`[rival-engineers] ${what}: ${ent.force.name} at ${string.format("%.1f,%.1f", p.x, p.y)} tick ${e.tick}: cause ${describeCause(e.cause)}, damage ${e.damage_type?.name ?? "-"}; near: ${nearby(ent)}`)
}

/** fx8: the first damage a faction building takes in `DAMAGE_LOG_TICKS` (a car that only dents it leaves no remnant). */
export function logEntityDamaged(e: OnEntityDamagedEvent): void {
  const ent = e.entity
  if (!ent.valid || ent.type === "character" || !isFaction(ent)) return
  const key = ent.unit_number
  if (key === undefined) return
  const last = lastDamageLog[key]
  if (last !== undefined && e.tick - last < DAMAGE_LOG_TICKS) return
  lastDamageLog[key] = e.tick
  const p = ent.position
  log(`[rival-engineers] ENTITY DAMAGED ${ent.name}: ${ent.force.name} at ${string.format("%.1f,%.1f", p.x, p.y)} tick ${e.tick}: ${string.format("%.1f", e.final_damage_amount)} ${e.damage_type.name} damage, health ${string.format("%.0f", e.final_health)}, cause ${describeCause(e.cause)}; near: ${nearby(ent)}`)
}
