// D100 (user, in-session 2026-12-08: "pumpjack early too"): the next stage's new raw resources are found and tapped
// during the current stage. Pure (T1-tested).
//
// `b366full`/`b366pair` (seeds 44444, 11, 3333): the crude search only started when the blue stage began and a production
// goal found no crude within its region; it took 72, 128 and 244 game-min (9-20 radar outposts). Blue research waited
// for it too: `oil-processing` is a trigger technology (mine crude), and plastics, advanced circuits, sulfur and the blue
// pack come after it, so the labs ran the debug filler research for 1.3-4.8 h. Blue packs came 4-7 h into their stage.
//
// Now the design of the next stage is read during the current one. Each raw-resource provider it plans (a mine or a
// pumpjack field) whose item nothing in the factory produces yet becomes an "ahead" goal of the current stage: the
// normal planning path finds its site (D62's radar search when none is known) and builds it, which fires any
// mine-entity trigger. It is the same node the next stage plans (same role and need), so that stage finds it built.
// Ahead goals never hold the current stage: it advances as if they were not there.

import type { DesignNode } from "./design"

/** The generators that take a raw resource from the map. */
const RAW_GENERATORS: Record<string, boolean> = { "mining-outpost": true, "pumpjack-field": true }

/**
 * The next stage's raw-resource providers to build now: those of `next` (its design's nodes) whose item `produced` says
 * the factory does not make yet, and none of whose roles `known` has in the graph already. One per item.
 */
export function aheadSources(next: readonly DesignNode[], produced: (this: void, item: string) => boolean, known: (this: void, role: string) => boolean): DesignNode[] {
  const out: DesignNode[] = []
  const seen: Record<string, boolean> = {}
  // One provider of an item is enough to find its site (and fire its trigger): an item with one of its roles in the graph
  // already (being built) gets no other.
  for (const n of next) if (RAW_GENERATORS[n.generator] && known(n.role)) seen[n.item] = true
  for (const n of next) {
    if (!RAW_GENERATORS[n.generator] || seen[n.item] || produced(n.item)) continue
    seen[n.item] = true
    out.push(n)
  }
  return out
}

/**
 * Session cache of the next stage's raw-resource providers, by `key` (rebuilt after a load: same inputs, same result).
 * `compute` returns the next design's nodes; only the raw providers are kept.
 */
const cache: Record<string, { key: string; nodes: DesignNode[] }> = {}

export function cachedAhead(faction: string, key: string, compute: (this: void) => DesignNode[]): DesignNode[] {
  const c = cache[faction]
  if (c !== undefined && c.key === key) return c.nodes
  const nodes = compute().filter((n) => RAW_GENERATORS[n.generator] === true)
  cache[faction] = { key, nodes }
  return nodes
}
