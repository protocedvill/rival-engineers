import { selectGoals, GoalSelectionSpec, GoalSelectionState } from "../src/strategy/goal-selection"
import { eq, run, test } from "./harness"

// T1: P137, the goal order (user, in-session 2026-12-28): a ranking, what cannot run side by side, and one rule for stalled
// builds. The deadlocks that the rules before it each had an exception for are kept as cases.

function state(overrides: Partial<GoalSelectionState> = {}): GoalSelectionState {
  return { busy: {}, planning: false, powerShort: false, growingPower: false, researched: {}, growMaxFails: 3, ...overrides }
}

function spec(kind: GoalSelectionSpec["kind"], extra: Partial<GoalSelectionSpec> = {}): GoalSelectionSpec {
  return { kind, techs: [], ...extra }
}

function grow(role: string, extra: Partial<NonNullable<GoalSelectionSpec["growth"]>> = {}, more: Partial<GoalSelectionSpec> = {}): GoalSelectionSpec {
  return spec("grow", { growth: { role, have: 1, need: 2, units: 1, power: false, failed: 0, ...extra }, ...more })
}

/** The order the goals are tried in: `index+` may start, `index-` waits. */
const order = (specs: GoalSelectionSpec[], s: Partial<GoalSelectionState> = {}): string => selectGoals(specs, state(s)).decisions.map((d) => `${d.index}${d.action === "start" ? "+" : "-"}`).join(" ")
const why = (one: GoalSelectionSpec, s: Partial<GoalSelectionState> = {}): string => {
  const d = selectGoals([one], state(s)).decisions[0]
  return d === undefined ? "none" : d.action === "start" ? "start" : d.waiting ?? "skip"
}

test("rule 1: lost supply, power while short, robots, growth that runs flat out, then the rest by stage", () => {
  const specs = [
    spec("production", { cluster: 2 }),
    spec("labs"),
    spec("production"),
    grow("idle"),
    grow("iron", { flatOut: true }),
    spec("production", { priority: true }),
    spec("power"),
    grow("coal>power", { power: true }),
    spec("production", { restoresSupply: true }),
  ]
  eq(order(specs, { powerShort: true }), "8+ 6+ 7+ 5+ 4+ 1+ 2+ 3+ 0+")
  eq(order(specs), "8+ 5+ 4+ 1+ 2+ 3+ 6+ 7+ 0+", "power to spare: it takes its place with the rest (P117)")
  eq(order(specs, { powerShort: true, restoring: true }).split(" ")[0], "6+", "one restoration at a time")
})

test("rule 1, B652: what sets off research that others wait for goes before the rest, one of its kind at a time", () => {
  const specs = [spec("production", { limits: 1 }), spec("production", { unlocks: true, cluster: 2 }), grow("iron", { flatOut: true }), spec("production", { priority: true })]
  eq(order(specs), "3+ 2+ 1+ 0+")
  eq(order(specs, { busy: { production: true } }), "3+ 2+ 1- 0-")
})

test("rule 1: within a rank and stage what holds science back most goes first (P94); power and labs keep their place", () => {
  const specs = [spec("labs", { limits: 0 }), spec("production", { limits: 0.1 }), spec("mall", { limits: 0.9 }), spec("production", { cluster: 2, limits: 1 })]
  eq(order(specs), "0+ 2+ 1+ 3+", "a later stage stays behind")
})

test("rule 2: one of each kind at a time; anything may be built beside another kind", () => {
  const kinds: GoalSelectionSpec["kind"][] = ["power", "labs", "production", "mall"]
  for (const a of kinds) for (const b of [...kinds, "radar", "robots", "temp"] as GoalSelectionSpec["kind"][]) {
    eq(why(spec(a), { busy: { [b]: true } }), a === b ? "skip" : "start", `${a} beside ${b}`)
  }
  for (const b of ["power", "labs", "production", "mall", "radar", "robots", "temp"] as GoalSelectionSpec["kind"][]) {
    eq(why(grow("iron"), { busy: { [b]: true } }), "start", `a growth beside ${b}: startGrow looks at the pieces (B52, B276, B288)`)
    eq(why(spec("production", { cluster: 2 }), { busy: { [b]: true } }), b === "production" ? "skip" : "start", `a later stage beside ${b} (B277)`)
  }
  eq(why(grow("iron"), { busy: { grow: true } }), "skip", "one growth at a time")
})

test("rule 2: an upgrade runs beside a growth and anything else, but one upgrade at a time (P93)", () => {
  const up = grow("plates", { upgrade: true, units: 0 })
  eq(why(up, { busy: { grow: true, production: true, power: true } }), "start")
  eq(why(up, { busy: { upgrade: true } }), "skip")
  eq(why(grow("iron"), { busy: { upgrade: true } }), "start")
  eq(why(spec("power"), { busy: { upgrade: true } }), "start")
})

test("rule 2: a new power plant and a power plant's growth wait for each other (B60)", () => {
  eq(why(spec("power"), { busy: { grow: true }, growingPower: true }), "power waits for the power plant's growth")
  eq(why(spec("power"), { busy: { grow: true } }), "start", "another module's growth")
  eq(why(grow("coal>power", { power: true }), { busy: { power: true } }), "grow waits for power")
  eq(why(grow("coal>power", { power: true }), { busy: { production: true, mall: true } }), "start", "nothing else holds it (B29)")
})

test("rule 2: lost supply and priority builds start beside others of their kind", () => {
  eq(why(spec("production", { restoresSupply: true }), { busy: { production: true, labs: true, power: true, grow: true }, growingPower: true }), "start", "B330 / D92")
  eq(why(spec("production", { restoresSupply: true }), { busy: { production: true }, restoring: true }), "skip", "one restoration at a time")
  eq(why(spec("production", { priority: true }), { busy: { production: true } }), "start", "B271")
  eq(why(grow("steel", {}, { priority: true }), { busy: { grow: true } }), "start", "a growth robots wait for (B571)")
})

test("rule 3: a stalled build is not in `busy`, so what it waits for may start", () => {
  // B213: production stalled 7 h on a roboport, every growth waited. B321: labs waited for steel, its iron mine for the labs.
  // B450: a solar field waited for accumulators, their row for the field. M7c: the blue line waited 6 h for steel.
  for (const one of [grow("iron"), spec("production"), spec("labs"), spec("mall")]) eq(why(one, { busy: {} }), "start")
})

test("what a goal needs comes before any order", () => {
  eq(why(spec("labs"), { noPower: true }), "labs wait for power")
  eq(why(spec("production"), { firstPower: true, busy: { power: true } }), "production waits for the first power plant")
  eq(why(spec("labs"), { firstPower: true, busy: { power: true } }), "start", "the labs are laid out with the first plant")
  eq(why(spec("production", { techs: ["automation", "logistics"] }), { researched: { automation: true } }), "production waits for research: logistics")
  eq(why(spec("production", { restoresSupply: true, priority: true, techs: ["steel"] })), "production waits for research: steel", "whatever its rank")
  eq(why(spec("power", { waitsFor: ["stock:solar-panel"] })), "power waits for its machine-made buildings: stock:solar-panel", "B185")
  eq(why(spec("production", { heldBy: "p's sealed output moves after goal g141 (B291)" })), "production waits: p's sealed output moves after goal g141 (B291)")
  eq(order([spec("production", { heldBy: "x" }), spec("mall")]), "0- 1+", "it holds nobody else")
})

test("a growth that cannot happen is reported and holds nobody (B60)", () => {
  const result = selectGoals([grow("copper", { have: 2, need: 4, units: 0, failed: 1 }), spec("mall"), grow("coal>power", { need: 3.47, units: -1, power: true })], state())
  eq(result.pending, 1)
  eq(result.waiting.join("; "), "copper short (2/4): cannot grow (1 failed expansions); coal>power short (1/3.47): cannot grow")
  eq(result.decisions.map((d) => `${d.index}:${d.action}`).join(","), "1:start")
})

test("a planning goal freezes new starts", () => {
  const result = selectGoals([spec("power")], state({ planning: true }))
  eq(result.decisions.length, 0)
  eq(result.pending, 1)
})

run("goal-selection")
