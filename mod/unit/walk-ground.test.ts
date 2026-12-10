import { ungeneratedChunksAround } from "../src/character/steering"
import { eq, run, test } from "./harness"

// T1: the ground a long walk asks the engine to generate before it gives up (eff2 seed 3333).

test("only ungenerated chunks in the widened box, nearest the line first", () => {
  const generated = (cx: number, cy: number): boolean => cy <= 0
  const got = ungeneratedChunksAround({ x: 16, y: 16 }, { x: 16, y: 160 }, 32, 100, generated)
  eq(got.every((c) => c.y > 0), true, "no generated chunk")
  eq(got.length, 3 * 6, "x -1..1, y 1..6 (the margin reaches y 192)")
  eq(got[0].x, 0, "the line's own column first")
})

test("the cap keeps the chunks nearest the line", () => {
  const got = ungeneratedChunksAround({ x: 0, y: 0 }, { x: 640, y: 0 }, 320, 21, () => false)
  eq(got.length, 21, "capped")
  eq(got.every((c) => c.y === 0 || c.y === -1), true, "the rows the line runs along")
})

test("all generated: nothing to do", () => {
  eq(ungeneratedChunksAround({ x: 0, y: 0 }, { x: 900, y: 900 }, 200, 50, () => true).length, 0, "empty")
})

test("the scan cap shrinks the box", () => {
  const all = ungeneratedChunksAround({ x: 0, y: 0 }, { x: 0, y: 3200 }, 3200, 100000, () => false)
  const capped = ungeneratedChunksAround({ x: 0, y: 0 }, { x: 0, y: 3200 }, 3200, 100000, () => false, 4000)
  eq(all.length > 4000, true, "the full box is large")
  eq(capped.length <= 4000 && capped.length > 0, true, `capped box (${capped.length})`)
})

run("walk-ground")
