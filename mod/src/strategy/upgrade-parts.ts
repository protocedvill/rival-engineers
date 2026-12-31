// P87: in-place upgrades that wait for their parts. Pure: no Factorio globals (T1: upgrade-parts.test.ts).

import type { FactoryState } from "./factory-state"

export { placeRates } from "./placed"

/**
 * P87 (user, in-session 2026-12-30: "sounds good"): an upgrade not started yet, waiting for its parts. In `need9` 20 of 23
 * upgrades undone half way had begun before any machine made their fast belts or assembler 2s.
 */
export interface UpgradeWait {
  parts: Record<string, number>
  /** When it was first offered: the order in which upgrades take scarce parts. */
  first: number
  /** When it was last offered; one the design no longer wants asks for nothing. */
  asked: number
  /** The most parts that lay ready at once, and since when. */
  had: number
  since: number
}

/** Whether a waiting upgrade needs `item`: its stock row is a priority build. */
export function partWanted(f: Pick<FactoryState, "upgradeWaits">, item: string | undefined): boolean {
  for (const [, w] of pairs(f.upgradeWaits ?? {})) if (item !== undefined && w.parts[item] !== undefined) return true
  return false
}

/** Drops the upgrades the design has not offered for `stallTicks`: nothing asks for their parts any more. */
function dropStale(f: Pick<FactoryState, "upgradeWaits">, tick: number, stallTicks: number): void {
  const waits = f.upgradeWaits
  if (waits !== undefined) for (const id of Object.keys(waits)) if (tick - waits[id].asked >= stallTicks) delete waits[id]
}

/** The parts all waiting upgrades ask for together: item -> how many. */
export function partsAsked(f: Pick<FactoryState, "upgradeWaits">, tick: number, stallTicks: number): Record<string, number> {
  dropStale(f, tick, stallTicks)
  const out: Record<string, number> = {}
  for (const [, w] of pairs(f.upgradeWaits ?? {})) for (const [item, n] of pairs(w.parts)) out[item] = (out[item] ?? 0) + n
  return out
}

/**
 * Whether the upgrade of `node` still waits for `parts` (`have`: what the crew could take now): what is missing; undefined when all are in stock; "never" when no
 * more of them came for `stallTicks` (nothing makes them: the module grows by units instead). One that needs an item an
 * earlier upgrade waits for lets that one go first, and asks for nothing yet.
 */
export function partsWait(f: Pick<FactoryState, "upgradeWaits">, node: string, parts: Record<string, number>, have: Record<string, number>, tick: number, stallTicks: number): string | undefined {
  const waits = (f.upgradeWaits ??= {})
  dropStale(f, tick, stallTicks)
  const own = waits[node]
  for (const id of Object.keys(waits).sort()) {
    const w = waits[id]
    if (id === node || (own !== undefined && (own.first < w.first || (own.first === w.first && node < id)))) continue
    for (const item of Object.keys(parts).sort()) if (w.parts[item] !== undefined) return `${item}, after ${id}`
  }
  let ready = 0
  const missing: string[] = []
  for (const item of Object.keys(parts).sort()) {
    ready += math.max(0, math.min(have[item] ?? 0, parts[item]))
    if ((have[item] ?? 0) < parts[item]) missing.push(`${item} ${math.max(0, have[item] ?? 0)}/${parts[item]}`)
  }
  if (missing.length === 0) {
    delete waits[node]
    return undefined
  }
  if (own === undefined) {
    waits[node] = { parts, first: tick, asked: tick, had: ready, since: tick }
    return missing.join(", ")
  }
  own.parts = parts
  own.asked = tick
  if (ready > own.had) {
    own.had = ready
    own.since = tick
  } else if (tick - own.since >= stallTicks) {
    delete waits[node]
    return "never"
  }
  return missing.join(", ")
}
