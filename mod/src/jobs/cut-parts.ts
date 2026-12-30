// B624 (`cuts2` seed 1376111, 59 min): three of red science's feeds were cut for a crossing with no underground belt in stock
// and iron plates 1,100 short: the crew laid 1,700 belts of the same build before it made one, 15 min later. So a build asks
// for what closes a running line first, ahead of everything the crew makes, and cuts the line once that is in stock. The
// brain answers (`strategy/bootstrap.ts` `scanJobs`): it knows the whole stock, the crew's pockets too.

import { SWITCH_JOB_PRIORITY } from "./held"
import type { FactionState } from "./types"

/** What the parts rank at: the same as the jobs that place them. */
export const PARTS_RANK = SWITCH_JOB_PRIORITY

export interface CutParts {
  /** Items and how many. */
  need: Record<string, number>
  /** The brain found them all in stock when it last looked. */
  ready?: boolean
}

/**
 * Whether the parts for `specs`, which close what build `id` (a plan or a goal) is about to cut, are there; asks for them the
 * first time. A faction without a brain makes nothing: nothing to wait for.
 */
export function partsReady(faction: FactionState, id: string, specs: { name: string }[]): boolean {
  if (faction.brain === undefined) return true
  const asked = faction.cutParts?.[id]
  if (asked !== undefined) return asked.ready === true
  const need: Record<string, number> = {}
  let any = false
  for (const s of specs) {
    const item = prototypes.entity[s.name]?.items_to_place_this?.[0]?.name
    if (item === undefined) continue
    need[item] = (need[item] ?? 0) + 1
    any = true
  }
  if (!any) return true
  ;(faction.cutParts ??= {})[id] = { need }
  return false
}

/** Build `id` has its place jobs, which ask for the parts themselves from here on. */
export function partsPlaced(faction: FactionState, id: string): void {
  if (faction.cutParts !== undefined) delete faction.cutParts[id]
}

/**
 * The brain's side: the parts builds wait for, of those that still go on (`alive`), each marked ready if `stock` has it on
 * top of what the ones before it need.
 */
export function partsAsked(faction: FactionState, alive: (this: void, id: string) => boolean, stock: Record<string, number>): { item: string; count: number }[] {
  const out: { item: string; count: number }[] = []
  const used: Record<string, number> = {}
  for (const id of Object.keys(faction.cutParts ?? {}).sort()) {
    if (!alive(id)) {
      delete faction.cutParts![id]
      continue
    }
    const asked = faction.cutParts![id]
    let ready = true
    for (const item of Object.keys(asked.need).sort()) {
      used[item] = (used[item] ?? 0) + asked.need[item]
      if ((stock[item] ?? 0) < used[item]) ready = false
      out.push({ item, count: asked.need[item] })
    }
    asked.ready = ready
  }
  return out
}
