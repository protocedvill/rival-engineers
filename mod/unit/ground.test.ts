// P142 (user, in-session 2026-12-28; B606): ore across water no belt can cross is no site for a mine, unless undergrounds
// or landfill get over it; unknown ground on the way is asked for first.

import { miningOutpost } from "../src/modules/generators"
import { asciiTerrain, TerrainView, Vec } from "../src/planner/grid"
import { groundBetween, GroundRules } from "../src/planner/ground"
import { newLayout } from "../src/planner/layout"
import { newPlacement, stepPlacement } from "../src/planner/placement"
import { selectPolicy } from "../src/planner/policy"
import { eq, ok, run, test } from "./harness"
import { vanillaFacts as F } from "./vanilla-facts"

const RULES: GroundRules = { margin: 64, crossing: 0, ask: true }

/** Land with `w` tiles of water from top to bottom at x = `at`. */
function river(w: number, at = 100, width = 256, height = 128): string[] {
  const rows: string[] = []
  for (let y = 0; y < height; y++) rows.push(string.rep(".", at) + string.rep("~", w) + string.rep(".", width - at - w))
  return rows
}
const A: Vec = { x: 20, y: 60 }
const B: Vec = { x: 230, y: 60 }
const status = (t: TerrainView, rules: Partial<GroundRules> = {}, from = A, to = B): string => groundBetween(t, from, to, { ...RULES, ask: false, ...rules }).status

test("P142: open ground joins two places, a river does not", () => {
  eq(status(asciiTerrain(river(0))), "connected")
  eq(status(asciiTerrain(river(1))), "cut")
  eq(status(asciiTerrain(river(1)), {}, B, A), "cut", "from the other side too")
})

test("P142: a ford anywhere in the window joins them, also across chunk borders", () => {
  for (const y of [0, 31, 32, 64, 127]) {
    const rows = river(40)
    rows[y] = string.rep(".", 256)
    eq(status(asciiTerrain(rows)), "connected", `ford at row ${y}`)
  }
})

test("P142: an underground passes as much water as it spans, no more", () => {
  for (const at of [100, 95, 62]) {
    eq(status(asciiTerrain(river(4, at)), { crossing: 4 }), "connected", `4 tiles at ${at}`)
    eq(status(asciiTerrain(river(5, at)), { crossing: 4 }), "cut", `5 tiles at ${at}`)
  }
})

test("P142: landfill crosses what the crew reaches from both shores", () => {
  for (const at of [100, 90]) {
    eq(status({ ...asciiTerrain(river(14, at)), fillReach: 7 }), "connected", `14 tiles at ${at}`)
    eq(status({ ...asciiTerrain(river(15, at)), fillReach: 7 }), "cut", `15 tiles at ${at}`)
  }
})

test("P142: an underground may start and end on filled water", () => {
  for (const at of [100, 90]) {
    eq(status({ ...asciiTerrain(river(18, at)), fillReach: 7 }, { crossing: 4 }), "connected", `18 tiles at ${at}`)
    eq(status({ ...asciiTerrain(river(19, at)), fillReach: 7 }, { crossing: 4 }), "cut", `19 tiles at ${at}`)
  }
})

test("P142: ground off the map that was looked at is closed, and never asked for again", () => {
  const t: TerrainView = { ...asciiTerrain(river(32, 96).map((r) => string.gsub(r, "~", "?")[0])), scanned: () => true }
  eq(groundBetween(t, A, B, RULES).status, "cut")
})

test("P142: unknown ground just past narrow water at a chunk's edge is asked for", () => {
  // Water at x 92-95, unknown from 96 on: an underground of 4 could come out at 96.
  const rows = river(4, 92).map((r) => r.substring(0, 96) + string.rep("?", 32) + r.substring(128))
  const r = groundBetween(asciiTerrain(rows), A, B, { ...RULES, margin: 0, crossing: 4 })
  eq(r.status, "unknown")
  eq(groundBetween(asciiTerrain(rows), A, B, { ...RULES, margin: 0 }).status, "cut", "no undergrounds: the water closes it")
})

test("P142: buildings, trees and cliffs are the router's to deal with", () => {
  for (const c of ["#", "T", "R", "C"]) eq(status(asciiTerrain(river(0).map((r) => r.substring(0, 100) + string.rep(c, 3) + r.substring(103)))), "connected", c)
})

test("P142: unknown ground is asked for where only it can join them, and nothing else is", () => {
  // Chunk column 3 (x 96-127) is not looked at yet.
  const rows = river(32, 96).map((r) => string.gsub(r, "~", "?")[0])
  const t = asciiTerrain(rows)
  const r = groundBetween(t, A, B, RULES)
  eq(r.status, "unknown")
  ok(r.chunks!.length > 0 && r.chunks!.some((c) => c.x === 3), "a chunk on the way")
  eq(status(t), "cut", "may not ask: as closed as water")
  // A known way round: no need to look.
  for (let y = 96; y < 128; y++) rows[y] = string.rep(".", 256)
  eq(groundBetween(asciiTerrain(rows), A, B, RULES).status, "connected")
})

test("P142: asking ends once the ground is known, with water there or not", () => {
  for (const land of [true, false]) {
    const rows = river(land ? 0 : 60, 96)
    const seen: Record<string, boolean> = {}
    const full = asciiTerrain(rows)
    const t: TerrainView = { block: (x, y) => (x >= 96 && x < 192 && seen[`${math.floor(x / 32)},${math.floor(y / 32)}`] !== true ? 7 : full.block(x, y)), ore: () => undefined }
    let rounds = 0
    let r = groundBetween(t, A, B, RULES)
    while (r.status === "unknown") {
      rounds++
      ok(rounds < 200, "it ends")
      let fresh = false
      for (const c of r.chunks!) {
        if (seen[`${c.x},${c.y}`] !== true) fresh = true
        seen[`${c.x},${c.y}`] = true
      }
      ok(fresh, "every round asks for something new")
      // What is off the map stays unknown: closed for good.
      r = groundBetween(t, A, B, { ...RULES, ask: r.chunks!.some((c) => c.x >= 3 && c.x < 6 && c.y >= 0 && c.y < 4) })
    }
    eq(r.status, land ? "connected" : "cut", land ? "land" : "water")
  }
})

test("P142: the kept memo gives the same answer and the same work", () => {
  const rows = river(40)
  rows[70] = string.rep(".", 256)
  const kept: Record<number, true | number[]> = {}
  const t: TerrainView = { ...asciiTerrain(rows), groundMemo: () => kept }
  const a = groundBetween(t, A, B, RULES)
  const b = groundBetween(t, A, B, RULES)
  eq(a.status, "connected")
  eq(b.status, "connected")
  eq(a.work, b.work, "work")
})

/** Iron at x1..x1+17 (rows 40-79). */
function iron(rows: string[], x1: number): void {
  for (let y = 40; y < 80; y++) rows[y] = rows[y].substring(0, x1) + string.rep("i", 18) + rows[y].substring(x1 + 18)
}

test("P142 / B606: a mine leaves out the ore across the water, and says there is none when that is all", () => {
  const p = selectPolicy("early-compact", {})
  const def = miningOutpost(F, { resource: "iron-ore", rows: 4, sides: 2 })
  const place = (rows: string[], extra: Partial<TerrainView> = {}, ask = false) => {
    const s = newPlacement({ id: "mine", def, targets: { out: { x: 20, y: 60 } }, center: { x: 20, y: 60 }, region: { x: 0, y: 0, w: 256, h: 128 }, ground: { ...RULES, ask } })
    const t = { ...asciiTerrain(rows), ...extra }
    for (let i = 0; i < 4000 && s.phase !== "done" && s.phase !== "failed" && s.wantGround === undefined; i++) stepPlacement(s, newLayout(), t, p, 2000)
    return s
  }
  // Near ore across the river, more of it farther away on this side.
  const both = river(20, 60)
  iron(both, 84)
  for (let y = 0; y < 128; y++) both[y] = y < 100 ? both[y] : string.rep(".", 256)
  eq(place(both).phase, "done", "a way round: the near ore")
  const cut = river(20, 60)
  iron(cut, 84)
  const none = place(cut)
  eq(none.phase, "failed")
  eq(none.failure!.kind, "no-patch", `so the search for ore goes on (${none.reason})`)
  eq(place(cut, { fillReach: 10 }).phase, "done", "landfill gets there")
  const far = river(20, 60, 256)
  iron(far, 84)
  iron(far, 2)
  const near = place(far)
  eq(near.phase, "done")
  ok(near.result!.origin.x < 60, "the ore on this side")
  // Ground nobody looked at between them: the plan waits for it.
  const unseen = cut.map((r) => string.gsub(r, "~", "?")[0])
  const w = place(unseen.map((r) => r.substring(0, 32) + string.rep("?", 32) + r.substring(64)), {}, true)
  ok(w.wantGround !== undefined && w.wantGround.length > 0, "asks for the ground first")
})

run("ground")
