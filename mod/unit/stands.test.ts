import { pickStands, Spot } from "../src/character/stands"
import { eq, ok, run, test } from "./harness"

// `xx95rand` seed 1376111, 4.0 h, rows y 42-54 from x 826: `#` steam engines, `~` water, `.` free ground.
const MAP = ["##.###.###~~~~", "##.###.###.~~~", "##.###.###..~~", "##.###.###..~~", "###########.~~", "##.###.###..~~", "##.###.###.~~~", ".......~~~..~~", "......~~~~~~~~", "......~~~~~~~~", "......~~~~~~~~", "......~~~~~~~~", "......~~~~~~~~"]

function spots(centre: { x: number; y: number }, reach: number, member: { x: number; y: number }): Spot[] {
  const out: Spot[] = []
  for (let r = 0; r < MAP.length; r++) {
    for (let c = 0; c < MAP[r].length; c++) {
      const x = 826.5 + c
      const y = 42.5 + r
      if (string.sub(MAP[r], c + 1, c + 1) !== "." || (x - centre.x) ** 2 + (y - centre.y) ** 2 > reach * reach) continue
      out.push({ x, y, d: (x - member.x) ** 2 + (y - member.y) ** 2 })
    }
  }
  return out
}

test("B497: open ground beyond a sealed strip is tried, right after the nearest spot of the strip", () => {
  const centre = { x: 837.5, y: 48.5 }
  const s = pickStands(spots(centre, 7, { x: 918.5, y: -54.5 }), centre)
  ok(s[0].x >= 836 && s[0].x <= 838, `the nearest is on the strip (${s[0].x},${s[0].y})`)
  // The gap at (832,47) between two engines opens onto it; the one above (y 42-45) is closed.
  const open = s.findIndex((p) => p.x < 833 && p.y >= 47)
  ok(open >= 1 && open <= 2, `open ground comes early (${open})`)
})

test("B497: on one patch of ground the directions decide, nearest first, none twice", () => {
  const centre = { x: 0.5, y: 0.5 }
  const all: Spot[] = []
  for (let x = -3; x <= 3; x++) for (let y = -3; y <= 3; y++) if (x !== 0 || y !== 0) all.push({ x: x + 0.5, y: y + 0.5, d: (x - 9) ** 2 + y ** 2 })
  const s = pickStands(all, centre)
  eq(s.length, 8)
  eq(`${s[0].x},${s[0].y}`, "3.5,0.5")
  eq(pickStands([], centre).length, 0)
})

run("stands")
