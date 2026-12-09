// T1 planning-efficiency arena (user request, 2026-12-09: "build a sort of planning efficiency arena ... with a focus
// on the blue science era ... the arena shouldnt run in factorio, just a simulation, so we can iterate faster").
//
// Each scenario is a design capture from a soak (mod/unit/fixtures/arena/*.lua, `design_debug(name, "dump:<file>")`)
// replayed in plain Lua twice:
//   - "base": as captured, on top of the faction's built base (built providers, caps, sharing);
//   - "fresh": the same target with every base-specific input removed, i.e. the base the planner would want from a clean
//     slate.
// The design's complexity is scored (clusters, production modules, duplicate modules per item, entities, routes, power)
// next to its correctness (science covered, errors). Lower complexity at equal correctness is better.
//
// Run: `npm run arena` (writes out/arena/score.json and prints the table; compares with out/arena/baseline.json when it
// exists; `npm run arena -- --baseline` stores the current score as the baseline).
import { design, DesignContext } from "../src/strategy/design"
import { Capture, captureContext, loadCapture } from "./design-capture"
import { DEFAULT_PLAN, simulate, SimResult } from "./arena-sim"
import { complexity, Complexity } from "./arena-score"
import { vanillaResources } from "./vanilla-facts"
import { ok, run, test } from "./harness"

declare const os: { getenv(this: void, name: string): string | undefined; clock(this: void): number }
declare function loadfile(this: void, path: string): unknown
declare const io: {
  open(this: void, path: string, mode: string): LuaFile | undefined
}
interface LuaFile {
  write(this: LuaFile, s: string): void
  read(this: LuaFile, fmt: string): string | undefined
  close(this: LuaFile): void
}

/** Scenario captures under mod/unit/fixtures/arena/ (blue-science era first). */
const SCENARIOS = [
  "m7-seed11-design-clusters",
  "arena/b376-s11-min480",
  "arena/b376-s11-min600",
  "arena/b376-s3333-min600",
  "arena/b376-s3333-min720",
  "arena/b376-s3333-min840",
]

/** The capture supplies technology and configuration. The map supplies none of the design state. */
function fresh(c: Capture): DesignContext {
  const {
    facts, make, researched, enabled, plannable, policy, tiers, packs, researchUnitTime, pole, fluidParts,
    buffer, bufferRows, robotHub, fuel, assembler, assemblers, furnace, electricDrill, burnerDrill, lab, boiler,
    engine, rowInputs, fluidSource, refinery, chemPlant, pumpjack, pumpedFluid, advancedOil, oilComplexOutputs,
    curated, maxSmelters, minTopUp, sharing,
  } = captureContext(c)
  return {
    facts, make, researched, enabled, plannable, policy, tiers, packs, researchUnitTime, pole, fluidParts,
    buffer, bufferRows, robotHub, fuel, assembler, assemblers, furnace, electricDrill, burnerDrill, lab, boiler,
    engine, rowInputs, fluidSource, refinery, chemPlant, pumpjack, pumpedFluid, advancedOil, oilComplexOutputs,
    curated, maxSmelters, minTopUp, resources: vanillaResources,
    sharing: sharing !== undefined ? { keep: {}, spare: {} } : undefined,
  }
}

const SCIENCE = ["automation-science-pack", "logistic-science-pack", "chemical-science-pack"]

interface Score extends Complexity {
  scenario: string
  variant: "base" | "fresh"
  ms: number
  clusters: number
  /** Modules (any kind) that are not built yet. */
  newModules: number
  /** Entities of the modules not built yet: what the crew must place (routes excluded). */
  newEntities: number
  entities: number
  routes: number
  powerMW: number
  /** Science packs/min the labs are planned for, per pack. */
  science: Record<string, number>
  targetPerMin: Record<string, number>
  errors: string[]
  /** Packs the labs are planned below target for (non-empty: the design is invalid). */
  short: string[]
}

function score(name: string, variant: "base" | "fresh"): Score {
  const c = loadCapture(name)
  const ctx = variant === "base" ? captureContext(c) : fresh(c)
  const built = variant === "base" ? (c.ctx.builtGenerators ?? {}) : {}
  const t0 = os.clock()
  const d = design(ctx, c.target)
  const ms = (os.clock() - t0) * 1000
  let newModules = 0
  let newEntities = 0
  let entities = 0
  let powerW = 0
  const science: Record<string, number> = {}
  for (const n of d.nodes) {
    const count = n.def.entities.length
    entities += count
    if ((built as Record<string, unknown>)[n.role] === undefined) {
      newModules++
      newEntities += count
    }
    if (n.kind === "power") powerW += n.capacity
  }
  for (const e of d.edges) {
    if (SCIENCE.indexOf(e.item) >= 0 && d.nodes.some((n) => n.role === e.to && n.kind === "labs")) science[e.item] = (science[e.item] ?? 0) + e.rate * 60
  }
  const targetPerMin: Record<string, number> = {}
  targetPerMin[c.target.item] = c.target.perSecond * 60
  for (const a of c.target.also ?? []) targetPerMin[a.item] = a.perSecond * 60
  return {
    scenario: name, variant, ms, clusters: d.clusters, ...complexity(ctx, d), newModules, newEntities,
    entities, routes: d.edges.filter((e) => e.item !== "electricity").length, powerMW: powerW / 1e6, science, targetPerMin, errors: d.errors, short: [],
  }
}

function json(v: unknown): string {
  if (v === undefined) return "null"
  if (typeof v === "number") return string.format("%.6g", v)
  if (typeof v === "string") return `"${string.gsub(string.gsub(v, "\\", "\\\\")[0], "\"", "\\\"")[0]}"`
  if (typeof v === "boolean") return tostring(v)
  const t = v as Record<string | number, unknown>
  if (Array.isArray(v) || (t as unknown as unknown[]).length > 0) return `[${(v as unknown[]).map((x) => json(x)).join(",")}]`
  const keys: string[] = []
  for (const [k] of pairs(t)) keys.push(tostring(k))
  keys.sort()
  return `{${keys.map((k) => `${json(k)}:${json(t[k])}`).join(",")}}`
}

function readNumber(text: string, scenario: string, variant: string, field: string): number | undefined {
  // The baseline is our own JSON, one scenario object per line: find the line, then the field.
  for (const [line] of string.gmatch(text, "[^\n]+")) {
    if (string.find(line, `"scenario":"${scenario}"`, 1, true)[0] === undefined) continue
    if (string.find(line, `"variant":"${variant}"`, 1, true)[0] === undefined) continue
    const m = string.match(line, `"${field}":([-%d%.e]+)`)[0]
    return m !== undefined ? tonumber(m) : undefined
  }
  return undefined
}

const FIELDS = ["modulesAboveMinimum", "minimumModules", "modules", "duplicates", "mines", "minimumMines", "powerBlocks", "minimumPowerBlocks", "clusters", "newModules", "newEntities", "entities", "routes", "powerMW"]

const results: Score[] = []
function present(name: string): boolean {
  return loadfile(`${os.getenv("UNIT_SRC") ?? "../unit"}/fixtures/${name}.lua`) !== undefined
}

for (const name of SCENARIOS) {
  if (!present(name)) {
    print(`arena: no capture ${name} (skipped)`)
    continue
  }
  for (const variant of ["base", "fresh"] as const) {
    test(`${name} ${variant}`, () => {
      const s = score(name, variant)
      results.push(s)
      // Keep the failed score for diagnosis even if the correctness gate fails.
      for (const [item, want] of pairs(s.targetPerMin)) {
        const got = s.science[item as string] ?? 0
        if (got + 1e-6 < (want as number) * 0.999) s.short.push(string.format("%s %.1f/%.1f", item as string, got, want as number))
      }
      ok(s.errors.length === 0 && s.short.length === 0, [...s.errors, ...s.short].join(", "))
    })
  }
}

/** The fresh-map simulation: the latest capture's technology and choices, no built base, stages built out in order. */
const SIM_BASES = ["arena/b376-s3333-min840", "arena/b376-s11-min600", "arena/b376-s11-min480"]
let sim: SimResult | undefined
let simBase: string | undefined
test("sim: fresh map built out stage by stage", () => {
  const name = SIM_BASES.find((n) => present(n))
  if (name === undefined) {
    print("arena: no capture for the simulation (skipped)")
    return
  }
  simBase = name
  const c = loadCapture(name)
  sim = simulate(fresh(c), c.target.mall, DEFAULT_PLAN)
  for (const st of sim.steps) ok(st.errors === 0 && st.short.length === 0, `simulation step ${st.step}: ${st.errors} errors, ${st.short.join(", ")}`)
})

test("arena summary", () => {
  const root = os.getenv("UNIT_ROOT") ?? "../.."
  const out = os.getenv("ARENA_OUT")
  let base: string | undefined
  const bf = io.open(`${root}/out/arena/baseline.json`, "r")
  if (bf !== undefined) {
    base = bf.read("a")
    bf.close()
  }
  const lines: string[] = []
  lines.push(string.format("%-28s %-5s %4s %4s %4s %4s %4s %5s %4s %6s %6s %5s %6s %s", "scenario", "var", "over", "min", "clus", "mods", "dup", "mines", "new", "newEnt", "ent", "route", "MW", "duplicated items"))
  const totals: Record<string, number> = {}
  for (const s of results) {
    const dup: string[] = []
    for (const [item, k] of pairs(s.duplicated)) dup.push(`${item}×${k}`)
    dup.sort()
    let row = string.format("%-28s %-5s %4d %4d %4d %4d %4d %5d %4d %6d %6d %5d %6.1f %s", s.scenario, s.variant, s.modulesAboveMinimum, s.minimumModules, s.clusters, s.modules, s.duplicates, s.mines, s.newModules, s.newEntities, s.entities, s.routes, s.powerMW, dup.join(" "))
    if (s.errors.length > 0) row += `  errors: ${s.errors.length}`
    if (s.short.length > 0) row += `  INVALID (science short: ${s.short.join(", ")})`
    lines.push(row)
    for (const f of FIELDS) {
      const key = `${s.variant}.${f}`
      totals[key] = (totals[key] ?? 0) + ((s as unknown as Record<string, number>)[f] ?? 0)
      if (base !== undefined) {
        const b = readNumber(base, s.scenario, s.variant, f)
        if (b !== undefined) totals[`${key}.base`] = (totals[`${key}.base`] ?? 0) + b
      }
    }
  }
  for (const variant of ["base", "fresh"]) {
    const parts: string[] = []
    for (const f of FIELDS) {
      const now = totals[`${variant}.${f}`] ?? 0
      const was = totals[`${variant}.${f}.base`]
      parts.push(was !== undefined ? string.format("%s %g (was %g)", f, now, was) : string.format("%s %g", f, now))
    }
    lines.push(`TOTAL ${variant}: ${parts.join(", ")}`)
  }
  if (sim !== undefined) {
    lines.push("")
    lines.push(`SIM (fresh map, technology of ${simBase}): step stage over min clusters modules dup added grown dropped placed errors event`)
    for (const st of sim.steps) {
      const short = st.short.length > 0 ? ` INVALID (science short: ${st.short.join(", ")})` : ""
      lines.push(string.format("  %d %d %d %d %d %d %d %d %d %d %d %d %s%s", st.step, st.stage, st.modulesAboveMinimum, st.minimumModules, st.clusters, st.modules, st.duplicates, st.added, st.grown, st.dropped, st.placed, st.errors, st.event ?? "", short))
    }
    const t = sim.totals
    lines.push(string.format("SIM TOTAL: placed %d, added %d, grown %d, dropped %d, max clusters %d, final modules %d, final minimum %d, final above minimum %d, final duplicates %d, errors %d", t.placed, t.added, t.grown, t.dropped, t.maxClusters, t.finalModules, t.finalMinimumModules, t.finalModulesAboveMinimum, t.finalDuplicates, t.errors))
  }
  print(lines.join("\n"))
  if (out !== undefined) {
    const f = io.open(out, "w")
    ok(f !== undefined, `can write ${out}`)
    const rows = results.map((s) => json(s))
    if (sim !== undefined) rows.push(json({ scenario: "sim", variant: "fresh", ...sim.totals, steps: sim.steps }))
    f!.write(`[\n${rows.join(",\n")}\n]\n`)
    f!.close()
  }
})

run("arena")
