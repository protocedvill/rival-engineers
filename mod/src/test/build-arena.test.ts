import { LuaEntity, LuaSurface, MapPosition } from "factorio:runtime"
import { addJob } from "../jobs/board"
import { addStockpile, createFaction, destroyFaction } from "../jobs/faction"
import { FactionState } from "../jobs/types"
import { EntitySpec } from "../planner/build-list"
import { applyDiff } from "../planner/conflicts"

// Build-speed arena (T2, user request 2026-12-01): a two-member crew builds fixed layouts through the factory's own path
// (ghosts + place jobs from `applyDiff`, the normal crew and controller), and the test reports how long it took and
// where the time went. Layouts: `dense` (a compact block of assembler rows), `sparse` (the same cells spread out),
// `long` (a belt and a pole line out to a far outpost: does the crew walk the distance more than once?). Material
// modes: `stocked` (every item in a chest at the hub), `carried` (in the crew's inventories), `craft` (plates in the
// chest, craft jobs for every item, as the brain posts them), `trickle` (the items reach the chest over 10 game-min, as
// assemblers would make them). Each run logs a "[build-arena]" line and writes its numbers to
// script-output/build-arena/<layout>-<mode>.json, for hill-climbing crew changes. Pass bar: everything gets built.

type Mode = "stocked" | "carried" | "craft" | "trickle"
type LayoutName = "dense" | "sparse" | "long"

/** Ticks a run may take before it fails (60 game-min). */
const RUN_LIMIT = 60 * 60 * 60
/** `trickle`: the bill reaches the chest in this many equal parts, one per game-minute. */
const TRICKLE_PARTS = 10
/** As the brain (bootstrap.ts `CRAFT_CHUNK_RAW`, `PRIORITY.craft`). */
const CRAFT_CHUNK_RAW = 60
const CRAFT_PRIORITY = 50
/** Arenas sit far from the labs (y = 2000) and from each other. */
const ARENA_Y = -3000
let nextArenaX = 0

interface Arena {
  surface: LuaSurface
  hub: MapPosition
  specs: EntitySpec[]
}

/** Clears and floors a rectangle of ground (chunks generated, entities removed, grass). */
function clearGround(surface: LuaSurface, x1: number, y1: number, x2: number, y2: number): void {
  for (let cx = math.floor(x1 / 32); cx <= math.floor(x2 / 32); cx++) {
    for (let cy = math.floor(y1 / 32); cy <= math.floor(y2 / 32); cy++) surface.request_to_generate_chunks({ x: cx * 32 + 16, y: cy * 32 + 16 }, 0)
  }
  surface.force_generate_chunk_requests()
  for (const e of surface.find_entities({ left_top: { x: x1, y: y1 }, right_bottom: { x: x2, y: y2 } })) if (e.valid && e.type !== "character") e.destroy()
  const tiles = []
  for (let x = x1; x < x2; x++) for (let y = y1; y < y2; y++) tiles.push({ name: "grass-1", position: { x, y } })
  surface.set_tiles(tiles)
}

/** One production cell at (x, y) (top left): belt, inserter, assembler, inserter, belt, and a pole. 4 wide, 9 tall. */
function cell(out: EntitySpec[], x: number, y: number, owner: string): void {
  out.push({ name: "transport-belt", x: x + 0.5, y: y + 0.5, dir: 4, owner })
  out.push({ name: "transport-belt", x: x + 1.5, y: y + 0.5, dir: 4, owner })
  out.push({ name: "transport-belt", x: x + 2.5, y: y + 0.5, dir: 4, owner })
  out.push({ name: "inserter", x: x + 1.5, y: y + 1.5, dir: 8, owner })
  out.push({ name: "assembling-machine-1", x: x + 1.5, y: y + 3.5, dir: 0, recipe: "iron-gear-wheel", owner })
  out.push({ name: "inserter", x: x + 1.5, y: y + 5.5, dir: 8, owner })
  out.push({ name: "transport-belt", x: x + 0.5, y: y + 6.5, dir: 4, owner })
  out.push({ name: "transport-belt", x: x + 1.5, y: y + 6.5, dir: 4, owner })
  out.push({ name: "transport-belt", x: x + 2.5, y: y + 6.5, dir: 4, owner })
  out.push({ name: "small-electric-pole", x: x + 3.5, y: y + 3.5, dir: 0, owner })
}

function makeArena(layout: LayoutName): Arena {
  const surface = game.surfaces[1]
  const w = layout === "long" ? 420 : layout === "sparse" ? 200 : 80
  const h = layout === "long" ? 40 : layout === "sparse" ? 200 : 80
  const x0 = nextArenaX
  nextArenaX += w + 96
  const hub = { x: x0 + 20.5, y: ARENA_Y + math.floor(h / 2) + 0.5 }
  clearGround(surface, x0, ARENA_Y, x0 + w, ARENA_Y + h)
  const specs: EntitySpec[] = []
  if (layout === "dense") {
    // 4 rows of 6 cells side by side: 24 assemblers in a 24 x 36 block next to the hub.
    for (let r = 0; r < 4; r++) for (let c = 0; c < 6; c++) cell(specs, x0 + 30 + c * 4, ARENA_Y + 20 + r * 9, `dense-${r}-${c}`)
  } else if (layout === "sparse") {
    // The same 24 cells, 36 tiles apart over the whole arena.
    for (let r = 0; r < 4; r++) for (let c = 0; c < 6; c++) cell(specs, x0 + 10 + c * 36, ARENA_Y + 20 + r * 45, `sparse-${r}-${c}`)
  } else {
    // A belt 360 tiles east from the hub, a small-pole line beside it, and one cell at the far end.
    const y = math.floor(hub.y)
    for (let i = 0; i < 360; i++) specs.push({ name: "transport-belt", x: x0 + 30 + i + 0.5, y: y + 0.5, dir: 4, owner: "long-belt" })
    for (let i = 0; i <= 360; i += 7) specs.push({ name: "small-electric-pole", x: x0 + 30 + i + 0.5, y: y + 1.5, dir: 0, owner: "long-poles" })
    cell(specs, x0 + 392, y - 4, "long-end")
  }
  return { surface, hub, specs }
}

function billOf(specs: EntitySpec[]): Record<string, number> {
  const bill: Record<string, number> = {}
  for (const s of specs) bill[s.name] = (bill[s.name] ?? 0) + 1
  return bill
}

/** Raw plates for `count` of `item` by its hand recipe (stops at items without a recipe, and at plates). */
function rawOf(item: string, count: number, out: Record<string, number>): void {
  const r = prototypes.recipe[item]
  if (r === undefined || item === "iron-plate" || item === "copper-plate") {
    out[item] = (out[item] ?? 0) + count
    return
  }
  const made = r.products[0].amount ?? 1
  const crafts = math.ceil(count / made)
  for (const ing of r.ingredients) rawOf(ing.name, ing.amount * crafts, out)
}

function makeChest(surface: LuaSurface, faction: FactionState, near: MapPosition, offset: number): LuaEntity {
  const p = surface.find_non_colliding_position("steel-chest", { x: near.x - 6 + offset, y: near.y + 4 }, 10, 1)!
  const chest = surface.create_entity({ name: "steel-chest", position: p, force: faction.force })!
  addStockpile(faction, chest)
  return chest
}

/** Puts `items` into the stockpile chests, adding chests as they fill. */
function stock(surface: LuaSurface, faction: FactionState, chests: LuaEntity[], hub: MapPosition, items: Record<string, number>): void {
  for (const [item, n] of pairs(items)) {
    let left = n
    for (const c of chests) {
      if (left <= 0) break
      left -= c.insert({ name: item as string, count: left })
    }
    while (left > 0) {
      const c = makeChest(surface, faction, hub, chests.length)
      chests.push(c)
      left -= c.insert({ name: item as string, count: left })
    }
  }
}

function runArena(layout: LayoutName, mode: Mode): void {
  const arena = makeArena(layout)
  // One faction name (so one force) for every run: Factorio allows 64 forces, and with every T2 file in one game (-j 1)
  // twelve per-run forces went past it ("Too many forces"). Each run destroys its faction and clears the area first.
  const name = "arena"
  const faction = createFaction(name, { surface: arena.surface.name, position: arena.hub, crew: 2 })
  // As a factory faction's crew works (they have a brain): background crafts (D38) and deposits between jobs.
  faction.depositBetweenJobs = true
  const force = game.forces[faction.force]
  for (const [, recipe] of pairs(force.recipes)) recipe.enabled = true
  const bill = billOf(arena.specs)
  const chests: LuaEntity[] = [makeChest(arena.surface, faction, arena.hub, 0)]
  if (mode === "stocked") stock(arena.surface, faction, chests, arena.hub, bill)
  if (mode === "carried") {
    let i = 0
    for (const [item, n] of pairs(bill)) {
      const half = math.ceil(n / 2)
      for (const id of faction.crew) {
        const inv = storage.crew[id].character.get_main_inventory()!
        const want = i % 2 === 0 ? half : n - half
        if (want > 0) inv.insert({ name: item as string, count: want })
        i++
      }
    }
  }
  if (mode === "craft") {
    const raw: Record<string, number> = {}
    for (const [item, n] of pairs(bill)) rawOf(item as string, n, raw)
    stock(arena.surface, faction, chests, arena.hub, raw)
    // As the brain posts them (bootstrap.ts): craft jobs of at most CRAFT_CHUNK_RAW raw items each, materials as raw
    // plates, delivered to the chest, at the brain's craft priority.
    for (const [item, n] of pairs(bill)) {
      const made = prototypes.recipe[item as string].products[0].amount ?? 1
      let crafts = math.ceil(n / made)
      const per: Record<string, number> = {}
      rawOf(item as string, made, per)
      let rawPer = 0
      for (const [, c] of pairs(per)) rawPer += c
      const chunk = math.max(1, math.floor(CRAFT_CHUNK_RAW / math.max(1, rawPer)))
      while (crafts > 0) {
        const k = math.min(chunk, crafts)
        crafts -= k
        const mats: Record<string, number> = {}
        rawOf(item as string, k * made, mats)
        const materials: { item: string; count: number }[] = []
        for (const [m, c] of pairs(mats)) materials.push({ item: m as string, count: c })
        addJob(faction.board, { kind: "craft", pos: chests[0].position, materials, priority: CRAFT_PRIORITY, payload: { kind: "craft", recipe: item as string, count: k, item: item as string, deliverTo: chests[0] } }, game.tick)
      }
    }
  }
  const startTick = game.tick
  const d = applyDiff(arena.surface, faction, [], arena.specs, { priority: 90 })
  assert(d.failed.length === 0, `ghosts refused: ${d.failed.join("; ")}`)
  const area = { left_top: { x: arena.hub.x - 30, y: arena.hub.y - 220 }, right_bottom: { x: arena.hub.x + 420, y: arena.hub.y + 220 } }
  const walked: Record<number, number> = {}
  /** Every member's position every 120 ticks, relative to the hub (where the time went, for hill-climbing). */
  const trace: Record<string, number[][]> = {}
  const last: Record<number, MapPosition> = {}
  let trickled = 0
  async(RUN_LIMIT + 600)
  on_tick(() => {
    const t = game.tick - startTick
    if (mode === "trickle" && trickled < TRICKLE_PARTS && t >= trickled * 3600) {
      const part: Record<string, number> = {}
      for (const [item, n] of pairs(bill)) {
        const share = math.floor((n * (trickled + 1)) / TRICKLE_PARTS) - math.floor((n * trickled) / TRICKLE_PARTS)
        if (share > 0) part[item as string] = share
      }
      stock(arena.surface, faction, chests, arena.hub, part)
      trickled++
    }
    for (const id of faction.crew) {
      const c = storage.crew[id].character
      if (!c.valid) continue
      const p = c.position
      const q = last[id]
      if (q !== undefined) walked[id] = (walked[id] ?? 0) + math.sqrt((p.x - q.x) ** 2 + (p.y - q.y) ** 2)
      last[id] = { x: p.x, y: p.y }
      if (t % 120 === 0) (trace[tostring(id)] ??= []).push([t, math.floor(p.x - arena.hub.x), math.floor(p.y - arena.hub.y)])
    }
    if (t % 3600 === 0) print(`[build-arena] ${layout}/${mode}: ${t / 3600} game-min`)
    const ghosts = arena.surface.count_entities_filtered({ area, type: "entity-ghost", force: faction.force })
    if (ghosts > 0 && t < RUN_LIMIT) return
    const byAction: Record<string, number> = {}
    const byKind: Record<string, number> = {}
    let idle = 0
    let busy = 0
    let dist = 0
    for (const id of faction.crew) {
      const st = storage.crew[id].stats
      idle += st.idleTicks
      busy += st.busyTicks
      dist += walked[id] ?? 0
      for (const [k, v] of pairs(st.byAction ?? {})) byAction[k as string] = (byAction[k as string] ?? 0) + v
      for (const [k, v] of pairs(st.byKind ?? {})) byKind[k as string] = (byKind[k as string] ?? 0) + v
    }
    const parts: string[] = []
    for (const [k, v] of pairs(byAction)) parts.push(`${k} ${string.format("%.0f", (100 * v) / math.max(1, busy))}%`)
    parts.sort()
    const result = { layout, mode, entities: arena.specs.length, ticks: t, built: ghosts === 0, ghostsLeft: ghosts, walkedTiles: math.floor(dist), busyTicks: busy, idleTicks: idle, byAction, byKind, trace, crewPlans: faction.diagnosticEvents?.buckets["crew-plan"] }
    helpers.write_file(`build-arena/${layout}-${mode}.json`, helpers.table_to_json(result))
    log(`[build-arena] ${layout}/${mode}: ${arena.specs.length} entities in ${t} ticks (${string.format("%.1f", t / 3600)} game-min), ${ghosts} ghosts left, walked ${math.floor(dist)} tiles, busy ${busy} idle ${idle}; ${parts.join(", ")}`)
    print(`[build-arena] ${layout}/${mode}: ${string.format("%.1f", t / 3600)} game-min, ${ghosts} ghosts left, walked ${math.floor(dist)} tiles`)
    destroyFaction(name)
    assert(ghosts === 0, `${ghosts} ghosts left after ${RUN_LIMIT} ticks`)
    done()
    return false
  })
}

describe("build arena", () => {
  for (const layout of ["dense", "sparse", "long"] as LayoutName[]) {
    for (const mode of ["stocked", "carried", "craft", "trickle"] as Mode[]) arenaTest(layout, mode)
  }
})

/** One test per layout and mode (a helper: TSTL loop closures share one binding). */
function arenaTest(layout: LayoutName, mode: Mode): void {
  test(`build arena: ${layout} layout, ${mode} materials`, () => runArena(layout, mode))
}
