// B275: when the medium pole may replace the small pole (B205, B228 "medium once steel flows", B236).

import { LuaForce } from "factorio:runtime"
import { takeable } from "../jobs/supply"
import { FactionState } from "../jobs/types"

/** B275 (agent guess, proposed): poles' worth of each machine-only ingredient the crew can take before medium poles start. */
export const LATE_POLE_START_POLES = 10
/** B275: game ticks between stock checks while the medium pole has not started yet. */
const CHECK_TICKS = 600

export interface LatePoleState {
  /** B275: set once the crew could take enough of the pole's machine-only materials; never cleared. */
  latePoleOn?: boolean
  latePoleChecked?: number
}

/**
 * B275 (`acc4`/`acc5` seed 3333, 3.2-3.6 h): a built steel stock row switched new builds to medium poles at once, but its
 * smelter was fed from a mine running out and held 1-4 plates; 16-43 pole jobs and their crafts waited on steel and the
 * crew idled until fail fast. The medium pole starts only once the crew can take `LATE_POLE_START_POLES` poles' worth of
 * each machine-only ingredient (checked every `CHECK_TICKS`), and then stays (no design churn when the stock dips).
 */
export function latePoleFlowing(state: LatePoleState, faction: FactionState | undefined, force: LuaForce, machineOnly: { item: string; amount: number }[], minTake: number, tick: number): boolean {
  if (state.latePoleOn === true) return true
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
