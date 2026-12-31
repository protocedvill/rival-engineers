// P88 (user, in-session 2026-12-30: "we can delete the starter sites after we have sufficient and stable supplies from the
// automatic stuff"): the bootstrap's burner drills and stone furnaces are fuelled by hand, and each was replaced when its ore
// ran out: 50 times after the second hour in nine games, up to minute 597. Pure: no Factorio globals (T1: starter-sites.test.ts).

import type { SupplyKind } from "../jobs/supply"
import type { BrainState, SiteKind } from "./types"

/** What the factory gives of one starter product (`<site kind>:<resource>`). */
export interface SelfSupply {
  /** Since when the crew has had enough of it without the starter sites. */
  since?: number
  /** The factory took over: the sites are taken down and no more are built. */
  on?: boolean
  /** Since when the crew has got none of it from the factory after that. */
  lost?: number
}

/** Ticks (30 game-min) the factory must cover the need without a break before the starter sites go (agent value; M7 report). */
export const SELF_SUPPLY_TICKS = 108000

/** The sources of the crew that are the factory's own. */
export const FACTORY_SOURCES: Partial<Record<SupplyKind, boolean>> = { "chest-out": true, "stock-out": true, buffer: true, "buffer-prod": true, "module-furnace": true, "module-out": true }

/** Whether the factory has taken over what starter sites of `kind` on `resource` made. */
export function selfSupplied(brain: Pick<BrainState, "selfSupply">, kind: SiteKind, resource: string | undefined): boolean {
  return brain.selfSupply?.[`${kind}:${resource}`]?.on === true
}

/**
 * One look at `s`. `covers`: the factory's stock and what is left without the sites meet everything asked now. `gives`: a
 * module makes it and the crew can take some. `lostTicks`: how long it may give none before starter sites are allowed again.
 */
export function selfSupplyStep(s: SelfSupply, covers: boolean, gives: boolean, tick: number, lostTicks: number): "over" | "lost" | undefined {
  if (s.on !== true) {
    if (!covers || !gives) s.since = undefined
    else if (s.since === undefined) s.since = tick
    else if (tick - s.since >= SELF_SUPPLY_TICKS) {
      s.on = true
      return "over"
    }
    return undefined
  }
  if (gives) s.lost = undefined
  else if (s.lost === undefined) s.lost = tick
  else if (tick - s.lost >= lostTicks) {
    s.on = undefined
    s.since = undefined
    s.lost = undefined
    return "lost"
  }
  return undefined
}
