// B275: when the medium pole may replace the small pole (B205, B228 "medium once steel flows", B236).

import { LuaForce } from "factorio:runtime"
import { takeable } from "../jobs/supply"
import { FactionState } from "../jobs/types"

/** B275 (user, in-session 2026-12-30: 20 steel stays): poles' worth of each machine-only ingredient the crew can take before medium poles start. */
export const LATE_POLE_START_POLES = 10
/** B275: game ticks between stock checks while the medium pole has not started yet. */
const CHECK_TICKS = 600

export interface LatePoleState {
  /** B275: set once the crew could take enough of the pole's machine-only materials. B325: cleared when they dry up. */
  latePoleOn?: boolean
  latePoleChecked?: number
  /** B325: the first check since which the crew could not take one pole's worth of a machine-only material. */
  latePoleDry?: number
}

/**
 * B275 (`acc4`/`acc5` seed 3333, 3.2-3.6 h): a built steel stock row switched new builds to medium poles at once, but its
 * smelter was fed from a mine running out and held 1-4 plates; 16-43 pole jobs and their crafts waited on steel and the
 * crew idled until fail fast. The medium pole starts only once the crew can take `LATE_POLE_START_POLES` poles' worth of
 * each machine-only ingredient (checked every `CHECK_TICKS`), and then stays (no design churn when the stock dips).
 *
 * B325 (`b324r3333`, seed 3333 6-11 h): it stayed after the steel row's iron supply ran dry. Every goal restoring that
 * supply was planned with medium poles, waited for steel, and the crew idled 5 game-hours. With `dryTicks`, it turns off
 * once the crew could not take one pole's worth of some machine-only material for that long (B228, user: "medium once
 * steel flows"), and on again only at `LATE_POLE_START_POLES`.
 */
export function latePoleFlowing(state: LatePoleState, faction: FactionState | undefined, force: LuaForce, machineOnly: { item: string; amount: number }[], minTake: number, tick: number, dryTicks?: number): boolean {
  if (state.latePoleOn === true) {
    if (dryTicks === undefined || faction === undefined) return true
    if (state.latePoleChecked !== undefined && tick - state.latePoleChecked < CHECK_TICKS) return true
    state.latePoleChecked = tick
    const left: Record<string, number> = {}
    for (const h of takeable(faction, minTake)) left[h.item] = (left[h.item] ?? 0) + h.amount
    let dry = false
    for (const i of machineOnly) if ((left[i.item] ?? 0) < i.amount) dry = true
    if (!dry) {
      state.latePoleDry = undefined
      return true
    }
    state.latePoleDry ??= tick
    if (tick - state.latePoleDry < dryTicks) return true
    state.latePoleOn = undefined
    state.latePoleDry = undefined
    log(`[rival-engineers] faction ${faction.name}: small poles again (B325: the crew could take less than one pole's worth of ${machineOnly.map((i) => `${i.item} (${left[i.item] ?? 0})`).join(", ")} for ${dryTicks} ticks; force ${force.name})`)
    return false
  }
  if (faction === undefined) return false
  if (state.latePoleChecked !== undefined && tick - state.latePoleChecked < CHECK_TICKS) return false
  state.latePoleChecked = tick
  const have: Record<string, number> = {}
  for (const h of takeable(faction, minTake)) have[h.item] = (have[h.item] ?? 0) + h.amount
  for (const i of machineOnly) if ((have[i.item] ?? 0) < i.amount * LATE_POLE_START_POLES) return false
  state.latePoleOn = true
  log(`[rival-engineers] faction ${faction.name}: medium poles from now on (B275: the crew can take ${machineOnly.map((i) => `${have[i.item] ?? 0} ${i.item}`).join(", ")}; force ${force.name})`)
  return true
}
