// Greedy small-pole placement inside a module footprint: cover every electric entity, keep the poles connected
// (each new pole within wire reach of an earlier one). Deterministic (candidates scanned in row-major order).
// Pure: no Factorio globals.

import { ProtoFacts } from "./facts"
import { entityRect, tileKey } from "./geometry"
import { ModuleEntity } from "./types"

interface Box {
  x1: number
  y1: number
  x2: number
  y2: number
}

/** Approximate collision box: 1×1 entities are small (±0.15 around the centre), bigger ones fill their tiles less 0.3. */
function collisionBox(e: ModuleEntity, facts: ProtoFacts): Box {
  const r = entityRect(e, facts)
  if (r.w === 1 && r.h === 1) return { x1: e.x - 0.15, y1: e.y - 0.15, x2: e.x + 0.15, y2: e.y + 0.15 }
  return { x1: r.x + 0.3, y1: r.y + 0.3, x2: r.x + r.w - 0.3, y2: r.y + r.h - 0.3 }
}

function covers(cx: number, cy: number, d: number, b: Box): boolean {
  return b.x2 > cx - d && b.x1 < cx + d && b.y2 > cy - d && b.y1 < cy + d
}

/** Entities that need a pole: electric consumers and generators. */
export function needsPower(e: ModuleEntity, facts: ProtoFacts): boolean {
  const f = facts.entity(e.name)
  if (!f) return false
  return f.electric === true || f.type === "generator"
}

/** B469: the first tile of a shortest chain (wire hops) from the `linked` tiles to one that `powers`, or -1. Ties: tile order. */
function firstHop(tiles: { x: number; y: number }[], linked: boolean[], used: boolean[], powers: (this: void, ci: number) => boolean, reach: number): number {
  const first: number[] = []
  const queue: number[] = []
  for (let ci = 0; ci < tiles.length; ci++) {
    first[ci] = !used[ci] && linked[ci] ? ci : -1
    if (first[ci] >= 0) queue.push(ci)
  }
  for (let qi = 0; qi < queue.length; qi++) {
    const at = queue[qi]
    if (powers(at)) return first[at]
    for (let ci = 0; ci < tiles.length; ci++) {
      if (used[ci] || first[ci] >= 0) continue
      const dx = tiles[ci].x - tiles[at].x
      const dy = tiles[ci].y - tiles[at].y
      if (dx * dx + dy * dy > reach * reach + 1e-9) continue
      first[ci] = first[at]
      queue.push(ci)
    }
  }
  return -1
}

/**
 * Returns new pole entities (in module-local coordinates) covering every powered entity of `entities` inside
 * `footprint`, or errors if it can't. `blocked` tiles (keys "x,y") are never used.
 */
export function placePoles(
  footprint: { w: number; h: number },
  entities: ModuleEntity[],
  facts: ProtoFacts,
  pole = "small-electric-pole",
  blocked: Record<string, boolean> = {},
): ModuleEntity[] {
  const pf = facts.entity(pole)
  const d = pf?.supplyDistance ?? 2.5
  const reach = pf?.wireReach ?? 7.5
  const occupied: Record<string, boolean> = {}
  for (const e of entities) {
    const r = entityRect(e, facts)
    for (let x = r.x; x < r.x + r.w; x++) for (let y = r.y; y < r.y + r.h; y++) occupied[tileKey(x, y)] = true
  }
  const consumers: Box[] = []
  for (const e of entities) if (needsPower(e, facts)) consumers.push(collisionBox(e, facts))
  const covered: boolean[] = consumers.map(() => false)
  // Consumers already covered by poles present in the layout.
  const poles: { x: number; y: number }[] = []
  for (const e of entities) {
    if (facts.entity(e.name)?.type === "electric-pole") {
      poles.push({ x: e.x, y: e.y })
      const pd = facts.entity(e.name)?.supplyDistance ?? d
      for (let i = 0; i < consumers.length; i++) if (covers(e.x, e.y, pd, consumers[i])) covered[i] = true
    }
  }
  const candidates: { x: number; y: number }[] = []
  for (let y = 0; y < footprint.h; y++) {
    for (let x = 0; x < footprint.w; x++) {
      const k = tileKey(x, y)
      if (!occupied[k] && !blocked[k]) candidates.push({ x: x + 0.5, y: y + 0.5 })
    }
  }
  // M7: each pick used to test every free tile against every pole and every consumer. Per tile, whether a pole is in
  // wire reach is now kept as poles are added, and the consumers it would cover are listed once; the distance to the
  // nearest unpowered consumer is only needed when no tile covers one. The same tile wins every pick.
  const coverList: number[][] = []
  const linked: boolean[] = []
  const link = (p: { x: number; y: number }): void => {
    for (let ci = 0; ci < candidates.length; ci++) {
      if (linked[ci]) continue
      const dx = p.x - candidates[ci].x
      const dy = p.y - candidates[ci].y
      if (dx * dx + dy * dy <= reach * reach + 1e-9) linked[ci] = true
    }
  }
  for (let ci = 0; ci < candidates.length; ci++) {
    const c = candidates[ci]
    const list: number[] = []
    for (let i = 0; i < consumers.length; i++) if (covers(c.x, c.y, d, consumers[i])) list.push(i)
    coverList[ci] = list
    linked[ci] = false
  }
  for (const p of poles) link(p)
  const placed: ModuleEntity[] = []
  const used: boolean[] = []
  let left = 0
  for (const c of covered) if (!c) left++
  const remaining = (): number => left
  for (let guard = 0; guard < 1000 && left > 0; guard++) {
    let best = -1
    let bestGain = -1
    for (let ci = 0; ci < candidates.length; ci++) {
      if (used[ci] || (!linked[ci] && poles.length > 0)) continue
      let gain = 0
      for (const i of coverList[ci]) if (!covered[i]) gain++
      if (gain > bestGain) {
        best = ci
        bestGain = gain
      }
    }
    if (bestGain === 0) {
      // No tile in reach powers anything yet: take the first pole of a shortest chain, in wire hops over free tiles, to a
      // tile that does. B469 (`ar37` seed 6752307): stepping to the free tile nearest an unpowered drill filled the gap
      // between two drill columns with 19 poles on neighbouring tiles; all their wires went to each other, none was left
      // for the grid, and the mine stood 75% unpowered for 8 game-hours.
      best = firstHop(candidates, linked, used, (ci) => coverList[ci].some((i) => !covered[i]), reach)
    }
    if (best < 0) error(`placePoles: no connected free tile left; ${remaining()} consumers unpowered`)
    const c = candidates[best]
    used[best] = true
    poles.push(c)
    link(c)
    placed.push({ name: pole, x: c.x, y: c.y })
    for (const i of coverList[best]) {
      if (covered[i]) continue
      covered[i] = true
      left--
    }
  }
  if (remaining() > 0) error(`placePoles: gave up with ${remaining()} consumers unpowered`)
  return placed
}

/**
 * Power check for a layout: powered entities no pole covers, and the number of separate pole networks
 * (poles connect within wire reach). A well-formed module has no unpowered entities and at most one network.
 */
export function powerCheck(entities: ModuleEntity[], facts: ProtoFacts): { unpowered: string[]; networks: number } {
  const poles: { x: number; y: number; d: number; reach: number }[] = []
  for (const e of entities) {
    const f = facts.entity(e.name)
    if (f?.type === "electric-pole") poles.push({ x: e.x, y: e.y, d: f.supplyDistance ?? 2.5, reach: f.wireReach ?? 7.5 })
  }
  const unpowered: string[] = []
  for (const e of entities) {
    if (!needsPower(e, facts)) continue
    const b = collisionBox(e, facts)
    let ok = false
    for (const p of poles) if (covers(p.x, p.y, p.d, b)) ok = true
    if (!ok) unpowered.push(`${e.name}@${e.x},${e.y}`)
  }
  // Union-find over poles.
  const parent: number[] = poles.map((_, i) => i)
  const find = (i: number): number => {
    while (parent[i] !== i) i = parent[i]
    return i
  }
  for (let i = 0; i < poles.length; i++) {
    for (let j = i + 1; j < poles.length; j++) {
      const dx = poles[i].x - poles[j].x
      const dy = poles[i].y - poles[j].y
      const r = Math.min(poles[i].reach, poles[j].reach)
      if (dx * dx + dy * dy <= r * r + 1e-9) parent[find(i)] = find(j)
    }
  }
  let networks = 0
  for (let i = 0; i < poles.length; i++) if (find(i) === i) networks++
  return { unpowered, networks }
}
