// P138 / B455: plans recorded worn-out mine moves (D55) and growths again on captured layouts, and prints what each
// picks up, by whose line. MOVE_REPLAY=<file> names one per line: "<captures> <node> <label>"; captures are `.input.lua`
// paths, the newest first, separated by commas (older ones fill in ground the newest did not scan); a label
// "grow=<units>:..." is a growth, any other a mine's move. KEEP=1 plans with P138's `keepLines`. Without MOVE_REPLAY
// only a small self-check runs.
import { beltTiers, tierByBelt, BeltTier } from "../src/planner/capacity"
import { moduleId } from "../src/shared/ids"
import { rekeyLayout, rekeyRequest } from "../src/planner/rekey"
import { interruptingPickups, planGrowth } from "../src/planner/grow"
import { checkLayout, checkLayoutIndexes, findModule, landsDownstream, LayoutState, portOutside } from "../src/planner/layout"
import { PlanRequest } from "../src/planner/plan"
import { LayoutPolicy } from "../src/planner/policy"
import { TerrainView, UNKNOWN } from "../src/planner/grid"
import { fixtureView } from "./replay-terrain"
import { ok, run, test } from "./harness"
import { vanillaFacts as F } from "./vanilla-facts"

declare const os: { getenv(this: void, name: string): string | undefined; clock(this: void): number }
declare function loadfile(this: void, path: string): ((this: void) => unknown) | undefined
declare const io: { lines(this: void, path: string): LuaIterable<string> }

interface Cap { request: PlanRequest; belt: string; tiers: BeltTier[]; base?: LayoutState; policy: LayoutPolicy; origin: { x: number; y: number }; blocks: string[]; ores: string[]; rle?: boolean }
function unrle(row: string): string {
  const out: string[] = []
  for (const [n, c] of string.gmatch(row, "(%d+)(%D)")) out.push(string.rep(c, tonumber(n)!))
  return out.join("")
}

/** Index problems, and lines whose items no longer reach their consumer. */
function bad(base: LayoutState, l: LayoutState, view: TerrainView, covered: Record<string, unknown>): number {
  const was = checkLayoutIndexes(base).problems.length
  const now = checkLayoutIndexes(l).problems
  let n = math.max(0, now.length - was)
  if (n > 0) for (const q of now) print(`  INDEX ${q}`)
  // Geometry problems the base layout did not have (terrain aside: the capture shows its own belts as built ground).
  const open: TerrainView = { block: () => 0, ore: () => undefined }
  const old: Record<string, boolean> = {}
  const reach = (ug: string): number => beltTiers(F).find((t) => t.underground === ug)?.maxUnderground ?? 11
  for (const q of checkLayout(base, open, reach).problems) old[q] = true
  for (const q of checkLayout(l, open, reach).problems) if (!old[q]) { n++; print(`  GEO ${q}`) }
  for (const id of base.routeOrder) {
    const r = base.routes[id]
    if (covered[r.conn] !== undefined) continue
    if (r.fluid !== undefined || !landsDownstream(base, id, r.to)) continue
    const o = l.routes[id]
    if (o === undefined || !landsDownstream(l, id, o.to)) {
      n++
      const f = (r: typeof o): string => r === undefined ? "gone" : `tap=${r.tapOf ?? "-"} merge=${(r.merge ?? r.mergeSplitter)?.x ?? "-"} n=${r.steps.length} first=${r.steps[0].kind}@${r.steps[0].x},${r.steps[0].y} last=${r.steps[r.steps.length - 1].kind}@${r.steps[r.steps.length - 1].x},${r.steps[r.steps.length - 1].y}`
      print(`  CUT ${id} WAS ${f(r)} NOW ${f(o)}`)
    }
  }
  return n
}

function oreUnder(m: { rect: { x: number; y: number; w: number; h: number } }, v: TerrainView): number {
  let n = 0
  for (let x = m.rect.x; x < m.rect.x + m.rect.w; x++) for (let y = m.rect.y; y < m.rect.y + m.rect.h; y++) if (v.ore(x, y) !== undefined) n++
  return n
}

/** Captures in turn, newest first: ground the newest did not scan is read from the one before. */
function readCap(path: string): Cap | undefined {
  const chunk = loadfile(path)
  if (chunk === undefined) return undefined
  const fx = chunk() as Cap
  if (fx.rle === true) { fx.blocks = fx.blocks.map((r) => unrle(r)); fx.ores = fx.ores.map((r) => unrle(r)) }
  return fx
}
function layered(first: Cap, older: string[]): TerrainView {
  const seen = (c: Cap, x: number, y: number): boolean => y >= c.origin.y && y < c.origin.y + c.blocks.length && x >= c.origin.x && x < c.origin.x + c.blocks[0].length
  const caps = [first]
  for (const p of older) { const c = readCap(p); if (c !== undefined) caps.push(c) }
  const views = caps.map((c) => fixtureView(c))
  const at = (x: number, y: number): TerrainView | undefined => {
    for (let i = 0; i < caps.length; i++) if (seen(caps[i], x, y) && views[i].block(x, y) !== UNKNOWN) return views[i]
    return undefined
  }
  return { block: (x, y) => at(x, y)?.block(x, y) ?? UNKNOWN, ore: (x, y) => at(x, y)?.ore(x, y) }
}

function one(paths: string, node: string, label: string): void {
  const all: string[] = []
  for (const [q] of string.gmatch(paths, "[^,]+")) all.push(q)
  const fx = readCap(all[0])
  if (fx === undefined) { print(`MOVE ${label} noload`); return }
  if (fx.base === undefined) { print(`MOVE ${label} nobase`); return }
  rekeyLayout(fx.base)
  rekeyRequest(fx.request)
  const view = layered(fx, all.slice(1))
  const base = fx.base
  if (os.getenv("KEEP") !== undefined) fx.policy = { ...fx.policy, keepLines: true }
  const m = findModule(base, moduleId(node))
  if (m === undefined) { print(`MOVE ${label} nomodule`); return }
  const tier = tierByBelt(fx.tiers, fx.belt) ?? beltTiers(F)[0]
  const [how, k] = string.match(label, "^(%a+)=(%d+):")
  const reclaim = how !== "grow"
  const units = k !== undefined ? tonumber(k)! : 1
  const t0 = os.clock()
  const p = planGrowth(base, view, F, fx.policy, tier, node, units, "small-electric-pole", "poles:x:", units === 1 && reclaim, true, 400, [])
  const dt = os.clock() - t0
  if (!p.ok) { print(`MOVE ${label} FAIL ${string.format("%.1f", dt)}s ${p.reason ?? ""}`); return }
  const cnt = { own: 0, root: 0, taps: 0, joins: 0, poles: 0, other: 0 }
  const by: Record<string, number> = {}
  for (const e of p.remove) {
    const r = base.routes[e.owner as never] as LayoutState["routes"][string] | undefined
    if (e.owner === node) cnt.own++
    else if (r === undefined) cnt.poles++
    else if (r.from?.module === node && r.tapOf === undefined) cnt.root++
    else if (r.tapOf !== undefined) cnt.taps++
    else if (r.merge !== undefined || r.mergeSplitter !== undefined) cnt.joins++
    else cnt.other++
    by[e.owner] = (by[e.owner] ?? 0) + 1
  }
  // Removed pieces whose tile gets a belt again, turned or of another kind.
  const at: Record<string, boolean> = {}
  for (const e of p.add) at[`${math.floor(e.x)},${math.floor(e.y)}`] = true
  let same = 0
  for (const e of p.remove) if (at[`${math.floor(e.x)},${math.floor(e.y)}`]) same++
  const n = findModule(p.layout, moduleId(node))!
  const p1 = m.def.ports.find((q) => q.kind === "belt-out") ?? m.def.ports[0]
  const o1 = portOutside(m, p1)
  const o2 = portOutside(n, n.def.ports.find((q) => q.id === p1.id) ?? n.def.ports[0])
  print(`MOVE ${label} ok ${string.format("%.1f", dt)}s up=${p.remove.length} add=${p.add.length} other=${interruptingPickups(base, node, p.remove).length} own=${cnt.own} root=${cnt.root} taps=${cnt.taps} joins=${cnt.joins} poles=${cnt.poles} rest=${cnt.other} sametile=${same} len=${p.layout.routeOrder.reduce((n, id) => n + p.layout.routes[id].steps.length, 0)} bad=${bad(base, p.layout, view, p.job?.covered ?? {})} conns=${p.rerouted.length} complete=${m.minePlan?.complete === true ? 1 : 0} rect=${m.rect.x},${m.rect.y},${m.rect.w}x${m.rect.h}>${n.rect.x},${n.rect.y},${n.rect.w}x${n.rect.h} ore=${oreUnder(m, view)} portshift=${math.abs(o1.x - o2.x) + math.abs(o1.y - o2.y)}`)
}

const list = os.getenv("MOVE_REPLAY")
if (list !== undefined) {
  for (const line of io.lines(list)) {
    const [path, node, label] = string.match(line, "^(%S+) (%S+) (%S+)$")
    if (path !== undefined) test(`move ${label}`, () => one(path, node!, label!))
  }
}
test("a row of runs reads back", () => ok(unrle("3.2#") === "...##"))
run("move-replay")
