import { LuaForce } from "factorio:runtime"
import { at, createLab, Lab } from "./lab"

function getOrCreateForce(name: string): LuaForce {
  return game.forces[name] ?? game.create_force(name)
}

/** A tiny burner line: drills on ore -> belt -> inserters -> furnaces. Used to exercise dump + render. */
function buildDemoLine(lab: Lab, force: LuaForce, dy: number): void {
  const s = lab.surface
  for (let x = -10; x <= -4; x++) for (let y = -2; y <= 1; y++) {
    s.create_entity({ name: "iron-ore", position: at(lab, x + 0.5, dy + y + 0.5), amount: 500 })
  }
  for (const x of [-9, -7, -5]) {
    const drill = s.create_entity({ name: "burner-mining-drill", position: at(lab, x, dy - 1), force, direction: defines.direction.south })!
    drill.insert({ name: "coal", count: 20 })
  }
  for (let x = -10; x <= 8; x++) {
    s.create_entity({ name: "transport-belt", position: at(lab, x + 0.5, dy + 0.5), force, direction: defines.direction.east })
  }
  for (const x of [0, 3, 6]) {
    s.create_entity({ name: "burner-inserter", position: at(lab, x + 0.5, dy + 1.5), force, direction: defines.direction.north })!
      .insert({ name: "coal", count: 5 })
    s.create_entity({ name: "stone-furnace", position: at(lab, x + 1, dy + 3), force })!.insert({ name: "coal", count: 20 })
  }
}

describe("remote interface", () => {
  test("memory_census sizes the mod's saved state by part", () => {
    const c = remote.call("rival-engineers", "memory_census", 3, 3) as {
      tick: number
      luaKiB?: number
      luaError?: string
      total: { bytes: number; tables: number }
      parts: { key: string; part: { bytes: number }; top?: { key: string }[] }[]
    }
    log(`[memory-census test] lua ${c.luaKiB ?? c.luaError} KiB; total ${c.total.bytes} bytes in ${c.total.tables} tables; parts ${c.parts.map((p) => `${p.key}=${p.part.bytes}`).join(" ")}`)
    assert(c.luaKiB !== undefined || c.luaError !== undefined, "the Lua heap or why it is not readable")
    assert(c.total.tables > 0 && c.parts.length > 0, "storage has parts")
    for (let i = 1; i < c.parts.length; i++) assert(c.parts[i - 1].part.bytes >= c.parts[i].part.bytes, "biggest first")
    assert(c.parts[0].top !== undefined, "the biggest part is split one level further")
  })

  test("memory_drill follows the biggest child of a storage part down its levels", () => {
    const st = storage as unknown as Record<string, unknown>
    st.testScratch = { big: { inner: { a: [1, 2, 3, 4, 5, 6, 7, 8], b: [1] } }, small: { x: 1 } }
    try {
      const d = remote.call("rival-engineers", "memory_drill", "testScratch", 4, 3) as { path: string; top: { key: string; part: { bytes: number } }[] }[]
      log(`[memory-drill test] ${d.map((l) => `${l.path}: ${l.top.map((t) => t.key).join(",")}`).join(" | ")}`)
      assert(d.length >= 3, `three levels: ${d.length}`)
      assert(d[0].path === "storage.testScratch" && d[0].top[0].key === "big", `level 0: ${d[0].top[0]?.key}`)
      assert(d[1].path === "storage.testScratch.big" && d[1].top[0].key === "inner", `level 1: ${d[1].path}`)
      assert(d[2].top[0].key === "a", `level 2: the bigger array first (${d[2].top[0]?.key})`)
      assert((remote.call("rival-engineers", "memory_drill", "no.such.part", 3, 3) as unknown[]).length === 0, "a missing path gives nothing")
    } finally {
      st.testScratch = undefined
    }
  })

  test("dump_entities writes entities in an area", () => {
    const lab = createLab(8)
    lab.surface.create_entity({ name: "stone-furnace", position: at(lab, 0, 0), force: "player" })
    const count = remote.call("rival-engineers", "dump_entities", "rival-engineers/test-dump.json", lab.origin, 8)
    assert(count === 1, `dumped ${count}`)
  })

  test("drives a character controller and config overrides", () => {
    const lab = createLab(8)
    const character = lab.surface.create_entity({ name: "character", position: lab.origin, force: "player" })!
    character.insert({ name: "iron-plate", count: 2 })
    const ctrl = remote.call("rival-engineers", "create_controller", character) as number
    const id = remote.call("rival-engineers", "enqueue", ctrl, { kind: "craft", recipe: "iron-gear-wheel", count: 1 }) as number
    remote.call("rival-engineers", "set_config_override", "stuckTicks", 123)
    assert((remote.call("rival-engineers", "get_config") as { stuckTicks: number }).stuckTicks === 123)
    remote.call("rival-engineers", "clear_config_overrides")
    after_ticks(40, () => {
      const a = remote.call("rival-engineers", "action", id) as { status: string }
      assert(a.status === "succeeded", `status ${a.status}`)
      assert(remote.call("rival-engineers", "is_idle", ctrl) === true)
    })
  })

  test("demo scene timelapse frames for the renderer", () => {
    const lab = createLab(16)
    buildDemoLine(lab, getOrCreateForce("rival-demo-a"), -6)
    buildDemoLine(lab, getOrCreateForce("rival-demo-b"), 6)
    // Closures in TSTL for-loops share one loop variable, so capture the frame number via a call.
    const dumpFrameAt = (frame: number) =>
      after_ticks(1 + frame * 300, () => {
        const n = remote.call("rival-engineers", "dump_entities", `rival-engineers/demo/frame-${frame}.json`, lab.origin, 16)
        assert((n as number) > 40, `dumped ${n}`)
      })
    for (let frame = 0; frame < 6; frame++) dumpFrameAt(frame)
  })
})
