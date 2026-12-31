// B638 (`islet1b` seed 5387208, 480 min; user, in-session 2026-12-30): belts in a ring. A line split off a trunk and joined a
// belt whose goods came back to that trunk above the split: half of 14 ore/s went round and round, the full belt held the
// mines back, and the iron smelter at its end got 7/s of the 12.5/s it takes. A line may not join a belt whose goods can come
// back to where it splits off.
//
// Pure: no Factorio globals (T1: mod/unit/ring.test.ts).

import { DX, DY, tkey } from "./grid"
import { LayoutState, mergeJoinIndex, Route, tapJoinIndex } from "./layout"

/** Where the goods of each belt route go on: its splitter taps (`at`: the step they leave at) and the route it joins. */
interface BeltLinks {
  taps: Record<string, { id: string; at: number }[]>
  join: Record<string, { id: string; at: number }>
}

function joined(layout: LayoutState, r: Route): { id: string; at: number } | undefined {
  const j = r.mergeSplitter ?? r.merge
  const owner = j !== undefined ? layout.routeOcc[tkey(j.x, j.y)] : undefined
  const on = owner !== undefined && owner !== r.id ? layout.routes[owner] : undefined
  const at = on !== undefined ? mergeJoinIndex(on, r) : -1
  return on !== undefined && at >= 0 ? { id: on.id, at } : undefined
}

/** `without`: a route left out, with what hangs on it: laying it again takes its taps, and what joined it joins nothing. */
function beltLinks(layout: LayoutState, without?: string): BeltLinks {
  const links: BeltLinks = { taps: {}, join: {} }
  for (const id of layout.routeOrder) {
    const r = layout.routes[id]
    if (r === undefined || r.fluid !== undefined || id === without) continue
    const trunk = r.tapOf !== undefined ? layout.routes[r.tapOf] : undefined
    const at = trunk !== undefined ? tapJoinIndex(trunk, r) : -1
    if (trunk !== undefined && at >= 0 && trunk.id !== without) (links.taps[trunk.id] ??= []).push({ id, at })
    const j = joined(layout, r)
    if (j !== undefined && j.id !== without) links.join[id] = j
  }
  return links
}

/** The routes that goods on route `id` at step `at` reach, each with the first step they come onto it. */
function goodsReach(links: BeltLinks, id: string, at: number): Record<string, number> {
  const from: Record<string, number> = {}
  const todo: { id: string; at: number }[] = [{ id, at }]
  while (todo.length > 0) {
    const n = todo.pop()!
    const had: number | undefined = from[n.id]
    if (had !== undefined && had <= n.at) continue
    from[n.id] = n.at
    for (const t of links.taps[n.id] ?? []) if (t.at >= n.at) todo.push({ id: t.id, at: 0 })
    const j: { id: string; at: number } | undefined = links.join[n.id]
    if (j !== undefined) todo.push(j)
  }
  return from
}

/** The first step of `r` a tap's splitter could stand on (its belt runs straight through); the sides are not looked at. */
function firstTapStep(r: Route): number {
  let heading = r.tapOf === undefined && r.startDir !== undefined ? r.startDir : -1
  for (let i = 0; i + 1 < r.steps.length; i++) {
    const st = r.steps[i]
    const next = r.steps[i + 1]
    if (st.kind === "belt" && st.dir === heading && next.x === st.x + DX[st.dir] && next.y === st.y + DY[st.dir]) return i
    heading = st.dir
  }
  return r.steps.length
}

/**
 * For a line that is to split off one of the routes `trunks`: which of their steps goods put on route `r` at step `i` come back
 * to, as the first such step by trunk (a split there or further on would close a ring). `undefined`: none; "all": every split
 * would, so the line may not join there.
 */
export function backTo(layout: LayoutState, trunks: string[]): (this: void, r: Route, i: number) => Record<string, number> | "all" | undefined {
  const links = beltLinks(layout)
  const first: Record<string, number> = {}
  for (const id of trunks) if (layout.routes[id as never] !== undefined) first[id] = firstTapStep(layout.routes[id as never])
  const known: Record<string, { answer?: Record<string, number> | "all" }> = {}
  return (r, i) => {
    // Between two taps of `r` the goods go to the same places; on a trunk itself the step counts.
    const own = first[r.id] !== undefined
    let past = 0
    for (const t of links.taps[r.id] ?? []) if (t.at < i) past++
    const key = `${r.id}#${own ? i : past}`
    const had = known[key]
    if (had !== undefined) return had.answer
    const reach = goodsReach(links, r.id, i)
    const back: Record<string, number> = {}
    let any = false
    let all = true
    for (const id of trunks) {
      if (first[id] === undefined) continue
      const at: number | undefined = reach[id]
      if (at !== undefined) {
        back[id] = at
        any = true
      }
      if (at === undefined || at > first[id]) all = false
    }
    const answer = !any ? undefined : all ? "all" : back
    known[key] = { answer }
    return answer
  }
}

/** Whether two merge points leave the same splits open. */
export function sameBack(a: Record<string, number> | undefined, b: Record<string, number> | undefined): boolean {
  for (const [id, at] of pairs(a ?? {})) if (b === undefined || b[id as string] !== at) return false
  for (const [id] of pairs(b ?? {})) if (a === undefined || a[id as string] === undefined) return false
  return true
}

/** Whether route `r`, in `layout` or about to be (perhaps in place of an earlier one of its name), brings goods back to the splitter it leaves its trunk at. */
export function closesRing(layout: LayoutState, r: Route): boolean {
  const trunk = r.tapOf !== undefined && r.fluid === undefined ? layout.routes[r.tapOf] : undefined
  const at = trunk !== undefined ? tapJoinIndex(trunk, r) : -1
  if (trunk === undefined || at < 0) return false
  const there = layout.routes[r.id] === r
  const links = beltLinks(layout, there ? undefined : r.id)
  const comes = (id: string, step: number): boolean => {
    const back: number | undefined = goodsReach(links, id, step)[trunk.id]
    return back !== undefined && back <= at
  }
  if (there) return comes(r.id, 0)
  const j = joined(layout, r)
  return j !== undefined && comes(j.id, j.at)
}

/** The splitter taps of `layout` whose goods come back to them. */
export function beltRings(layout: LayoutState): string[] {
  return layout.routeOrder.filter((id) => closesRing(layout, layout.routes[id]))
}
