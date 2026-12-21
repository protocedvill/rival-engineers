import { LuaEntity } from "factorio:runtime"

// P74 (c) (user, in-session 2026-12-19: "p74 just (c), and a buffer is fine"): the crew picks fuel off its own belts
// like a player picking items up from a belt in reach. A leaf module (no project imports): the supply registry counts
// belt tiles and the controller's take step removes from them.
//
// Engine (T2 engine-capabilities "P74 finding"): a belt entity's `get_transport_line(i)` covers that tile only, so
// `LuaTransportLine.get_item_count` / `remove_item` count and take the items on that one tile (neighbouring tiles keep
// theirs).

/** Entity types that carry items on transport lines. */
const BELT_TYPES: Record<string, boolean> = {
  "transport-belt": true,
  "underground-belt": true,
  splitter: true,
  loader: true,
  "loader-1x1": true,
  "linked-belt": true,
  "lane-splitter": true,
}

export const BELT_TYPE_LIST: string[] = ["transport-belt", "underground-belt", "splitter"]

export function isBelt(entity: LuaEntity): boolean {
  return BELT_TYPES[entity.type] === true
}

/** Items of `item` on the belt tile's transport lines. */
export function beltCount(entity: LuaEntity, item: string): number {
  let n = 0
  const lines = entity.get_max_transport_line_index()
  for (let i = 1; i <= lines; i++) n += entity.get_transport_line(i as defines.transport_line).get_item_count(item)
  return n
}

/** Removes up to `count` of `item` from the belt tile's lines (first line first); returns how many were removed. */
export function takeFromBelt(entity: LuaEntity, item: string, count: number): number {
  let removed = 0
  const lines = entity.get_max_transport_line_index()
  for (let i = 1; i <= lines && removed < count; i++) {
    const line = entity.get_transport_line(i as defines.transport_line)
    const have = line.get_item_count(item)
    if (have <= 0) continue
    removed += line.remove_item({ name: item, count: math.min(have, count - removed) })
  }
  return removed
}
