import { selectGoals, GoalSelectionSpec, GoalSelectionState } from "../src/strategy/goal-selection"
import { eq, run, test } from "./harness"

function state(overrides: Partial<GoalSelectionState> = {}): GoalSelectionState {
  return {
    active: {},
    built: {},
    planning: false,
    powerNodeExists: false,
    growingPower: false,
    researched: {},
    growMaxFails: 3,
    ...overrides,
  }
}

function spec(kind: GoalSelectionSpec["kind"], extra: Partial<GoalSelectionSpec> = {}): GoalSelectionSpec {
  return { kind, techs: [], ...extra }
}

test("labs explain that first power must be built", () => {
  const result = selectGoals([spec("labs")], state())
  eq(result.decisions[0].action, "skip")
  eq(result.decisions[0].waiting, "labs wait for power")
})

test("production waits for active foundations and research", () => {
  const foundations = selectGoals([spec("production")], state({ active: { power: true, labs: true } }))
  eq(foundations.decisions[0].waiting, "production waits for power, labs")
  const research = selectGoals([spec("production", { techs: ["automation", "logistics"] })], state({ researched: { automation: true } }))
  eq(research.decisions[0].waiting, "production waits for research: logistics")
})

test("M7c: a production goal feeding a building goal's unfed input starts while that goal builds", () => {
  // Seed 11: the blue line (production, building) needed steel; its iron mine was retired and the replacement mine's
  // production goal waited for the blue line to finish: neither could move for ~6 game-hours.
  const plain = selectGoals([spec("production")], state({ active: { production: true } }))
  eq(plain.decisions[0].action, "skip", "another production still waits for the active one")
  const feeds = selectGoals([spec("production", { feedsBuilding: true })], state({ active: { production: true } }))
  eq(feeds.decisions[0].action, "start", "the replacement feed starts")
  const planningNow = selectGoals([spec("production", { feedsBuilding: true })], state({ active: { production: true }, planning: true }))
  eq(planningNow.decisions.length, 0, "never while a plan is running")
  const research = selectGoals([spec("production", { feedsBuilding: true, techs: ["steel-processing"] })], state({ active: { production: true } }))
  eq(research.decisions[0].waiting, "production waits for research: steel-processing", "research still gates it")
})

test("B271: the robot hub's goals go before the other production goals, and may start while one builds", () => {
  const specs = [spec("production"), spec("production"), spec("production", { buildsRobots: true })]
  const idle = selectGoals(specs, state())
  eq(idle.decisions[0].index, 2, "the robot row's goal is decided first")
  eq(idle.decisions[0].action, "start")
  const busy = selectGoals(specs, state({ active: { production: true } }))
  eq(busy.decisions.filter((d) => d.action === "start").map((d) => d.index).join(","), "2", "only the robot row's goal starts beside the active one")
  const research = selectGoals([spec("production", { buildsRobots: true, techs: ["robotics"] })], state())
  eq(research.decisions[0].waiting, "production waits for research: robotics", "it still waits for its research")
})

test("power growth goes before other growth and consumers", () => {
  const specs = [
    spec("grow", { growth: { role: "iron", have: 1, need: 2, units: 1, power: false, failed: 0 } }),
    spec("mall"),
    spec("grow", { growth: { role: "power", have: 1, need: 2, units: 1, power: true, failed: 0 } }),
  ]
  const result = selectGoals(specs, state())
  eq(result.decisions[0].action, "skip")
  eq(result.decisions[1].waiting, "mall waits for the steam block's growth")
  eq(result.decisions[2].action, "start")
})

test("P117: with power to spare a pending power growth waits its turn and holds nothing", () => {
  const iron = spec("grow", { growth: { role: "iron", have: 1, need: 2, units: 1, power: false, failed: 0 } })
  const power = spec("grow", { growth: { role: "power", have: 1, need: 2, units: 1, power: true, failed: 0 } })
  const spare = selectGoals([iron, spec("mall"), power], state({ powerToSpare: true }))
  eq(spare.decisions.map((d) => d.action).join(","), "start,start,start", "each may start, in the order of the list")
  eq(selectGoals([iron, power], state()).decisions[0].action, "skip", "short (or the setting off): power first, as before")
  const active = selectGoals([spec("mall")], state({ powerToSpare: true, growingPower: true, active: { grow: true } }))
  eq(active.decisions[0].waiting, "mall waits for the steam block's growth", "one under way still holds the rest: it re-lays belts")
  const busy = selectGoals([iron, power], state({ powerToSpare: true, active: { production: true } }))
  eq(busy.decisions.map((d) => d.action).join(","), "skip,start", "power growth still need not wait for production (B29)")
})

test("blocked growth is reported but does not hold another goal", () => {
  const specs = [
    spec("grow", { growth: { role: "copper", have: 2, need: 4, units: 0, power: false, failed: 1 } }),
    spec("mall"),
  ]
  const result = selectGoals(specs, state())
  eq(result.pending, 1)
  eq(result.waiting[0], "copper short (2/4): cannot grow (1 failed expansions)")
  eq(result.decisions[0].index, 1)
  eq(result.decisions[0].action, "start")
})

test("B60: an unexpandable provider is not grown; the design plans a parallel provider", () => {
  const grow = spec("grow", { growth: { role: "coal>power", have: 1, need: 3.47, units: -1, power: true, failed: 0 } })
  const result = selectGoals([grow], state())
  eq(result.decisions.length, 0)
  eq(result.pending, 0)
  eq(result.waiting[0], "coal>power short (1/3.47): cannot grow")
})

test("B60: a parallel power provider waits for the steam block's growth to finish", () => {
  const result = selectGoals([spec("power")], state({ active: { grow: true }, growingPower: true }))
  eq(result.decisions[0].action, "skip")
  eq(result.decisions[0].waiting, "power waits for the steam block's growth")
})

test("B29: power growth is not held up by an active production build", () => {
  const grow = spec("grow", { growth: { role: "coal>power", have: 1, need: 3.47, units: 2, power: true, failed: 0 } })
  const result = selectGoals([grow], state({ active: { production: true } }))
  eq(result.decisions[0].action, "start")
})

test("B52: a growth waits for any other goal still building (the mall's routes would be rerouted under it)", () => {
  const grow = spec("grow", { growth: { role: "power", have: 1, need: 2, units: 1, power: true, failed: 0 } })
  for (const kind of ["mall", "repair", "temp", "radar"] as GoalSelectionSpec["kind"][]) {
    const result = selectGoals([grow], state({ active: { [kind]: true } }))
    eq(result.decisions[0].action, "skip", kind)
    eq(result.decisions[0].waiting, `grow waits for ${kind}`, kind)
  }
  eq(selectGoals([grow], state({ active: { grow: false } })).decisions[0].action, "start", "nothing building")
})

test("B213: a growth does not wait for a kind whose active goals are all stalled", () => {
  const grow = spec("grow", { growth: { role: "iron", have: 1, need: 2, units: 1, power: false, failed: 0 } })
  eq(selectGoals([grow], state({ active: { production: true } })).decisions[0].action, "skip", "production building")
  eq(selectGoals([grow], state({ active: { production: true }, stalled: { production: true } })).decisions[0].action, "start", "production stalled")
  eq(selectGoals([grow], state({ active: { production: true, mall: true }, stalled: { production: true } })).decisions[0].waiting, "grow waits for mall", "mall still building")
})

test("B276 (acc5): a growth does not wait for roboport cells building (they lay no routes)", () => {
  const grow = spec("grow", { growth: { role: "iron", have: 1, need: 2, units: 1, power: false, failed: 0 } })
  eq(selectGoals([grow], state({ active: { robots: true } })).decisions[0].action, "start", "robot cells building")
  eq(selectGoals([grow], state({ active: { robots: true, radar: true } })).decisions[0].waiting, "grow waits for radar", "other kinds still hold it")
})

test("B277 (acc6): after the stage's time, a later cluster's labs wait only for active goals", () => {
  const labs2 = spec("labs", { cluster: 2 })
  const upkeep = [spec("production", { cluster: 1 }), spec("grow", { growth: { role: "iron", have: 1, need: 2, units: 1, power: false, failed: 0 } })]
  const before = selectGoals([...upkeep, labs2], state({ powerNodeExists: true, active: { production: true, grow: true } }))
  eq(before.decisions.find((d) => d.index === 2)?.action ?? "none", "skip", "pending and active upkeep hold labs #2")
  const pendingOnly = selectGoals([...upkeep, labs2], state({ powerNodeExists: true, active: { production: true, grow: true }, holdsExpired: true }))
  eq(pendingOnly.decisions.find((d) => d.index === 2)?.waiting ?? "", "labs #2 waits for the previous cluster's production, growth of the built modules", "active ones still hold it")
  const idle = selectGoals([labs2, ...upkeep], state({ powerNodeExists: true, holdsExpired: true, active: {} }))
  eq(idle.decisions[0].action, "start", "only pending upkeep: labs #2 starts")
})

test("B288 (b286): once growths have waited stall-ticks, new production waits for a growth's turn", () => {
  const grow = spec("grow", { growth: { role: "advanced-circuit", have: 1, need: 2, units: 1, power: false, failed: 0 } })
  const prod = spec("production")
  const fresh = selectGoals([prod, grow], state({ powerNodeExists: true }))
  eq(fresh.decisions[0].action, "start", "before: production starts first")
  eq(fresh.growPending, true, "a growth is pending")
  const starved = selectGoals([prod, grow], state({ powerNodeExists: true, growsStarved: true }))
  eq(starved.decisions[0].action, "skip", "starved growths: production waits")
  eq(starved.decisions[0].waiting ?? "", "production waits for the built modules' growth (its turn, B288)")
  eq(starved.decisions[1].action, "start", "and the growth starts")
  const noGrow = selectGoals([prod], state({ powerNodeExists: true, growsStarved: true }))
  eq(noGrow.decisions[0].action, "start", "no growth pending: nothing to wait for")
})

test("a planning goal freezes new starts", () => {
  const result = selectGoals([spec("power")], state({ planning: true }))
  eq(result.decisions.length, 0)
  eq(result.pending, 1)
})

test("B185: a power goal waiting for its stock rows is skipped; production may start", () => {
  const out = selectGoals([spec("power", { waitsFor: ["stock:solar-panel"] }), spec("production")], state())
  eq(out.decisions[0].action, "skip", "power waits")
  eq(out.decisions[0].waiting, "power waits for its machine-made buildings: stock:solar-panel")
  eq(out.decisions[1].action, "start", "the production goal building the rows starts")
})

test("B291: a production goal held by a sealed provider waits; others start", () => {
  const out = selectGoals([spec("production", { heldBy: "p's sealed output moves after goal g141 (B291)" }), spec("mall")], state({ powerNodeExists: true }))
  eq(out.decisions[0].action, "skip", "held production waits")
  eq(out.decisions[0].waiting ?? "", "production waits: p's sealed output moves after goal g141 (B291)")
  eq(out.decisions[1].action, "start", "the mall goal starts")
})

test("B321 (b320 seed 3333): production restoring an unfed input does not wait for stalled kinds or pending growths", () => {
  const restore = spec("production", { feedsBuilding: true })
  const grow = spec("grow", { growth: { role: "power", have: 1, need: 2, units: 1, power: true, failed: 0 } })
  const stuck = state({ active: { labs: true, radar: true }, stalled: { labs: true, radar: true }, growsStarved: true })
  eq(selectGoals([restore, grow], stuck).decisions.find((d) => d.index === 0)?.action, "start", "labs stalled, growths pending")
  eq(selectGoals([spec("production"), grow], stuck).decisions.find((d) => d.index === 0)?.action, "skip", "plain production still waits")
  eq(selectGoals([restore], state({ active: { labs: true } })).decisions[0].waiting, "production waits for labs", "labs still building")
  eq(selectGoals([restore], state({ growingPower: true, active: { grow: true }, stalled: { labs: true } })).decisions[0].waiting, "production waits for the steam block's growth", "an active steam growth")
  eq(selectGoals([restore], state({ growingPower: true, active: { grow: true }, stalled: { grow: true } })).decisions[0].action, "start", "a stalled steam growth")
  eq(selectGoals([spec("production")], state({ growingPower: true, active: { grow: true }, stalled: { grow: true } })).decisions[0].action, "skip", "plain production waits for it")
})

test("B330 / D92: a goal restoring supply starts while power, labs or other production build; others still wait", () => {
  const repl = spec("production", { restoresSupply: true })
  eq(selectGoals([repl], state({ active: { power: true } })).decisions[0].action, "start", "power building, not stalled")
  eq(selectGoals([repl], state({ active: { labs: true, production: true } })).decisions[0].action, "start", "labs and production building")
  eq(selectGoals([repl], state({ growingPower: true, active: { grow: true } })).decisions[0].action, "start", "the steam block growing")
  eq(selectGoals([spec("production", { feedsBuilding: true })], state({ active: { power: true } })).decisions[0].waiting, "production waits for power", "an unfed input of a module being built still waits for power (B321)")
  eq(selectGoals([spec("production")], state({ active: { production: true } })).decisions[0].action, "skip", "plain production waits for production")
  eq(selectGoals([repl], state({ active: { power: true }, planning: true })).decisions.length, 0, "a plan in progress still freezes starts")
  eq(selectGoals([repl], state({ active: { production: true }, restoring: true })).decisions[0].action, "skip", "one restoration at a time")
  const order = selectGoals([spec("power"), spec("labs"), repl], state({})).decisions.map((d) => `${d.index}:${d.action}`).join(",")
  eq(order.split(",")[0], "2:start", "the restoration is decided first, ahead of earlier pending goals")
  const grow = spec("grow", { growth: { role: "iron", have: 1, need: 2, units: 1, power: false, failed: 0 } })
  eq(selectGoals([grow, repl], state({ growsStarved: true })).decisions.find((d) => d.index === 1)!.action, "skip", "growth's B288 turn still holds it")
})

test("P93 (rr68 seed 4819313): an upgrade starts beside other builds, up to the limit; growths and plans still hold", () => {
  const up = (upgrade: boolean, power = false): GoalSelectionSpec => ({ kind: "grow", techs: [], growth: { role: "plates", have: 1, need: 2, units: upgrade ? 0 : 1, power, failed: 0, upgrade } }) as GoalSelectionSpec
  const act = (spec: GoalSelectionSpec, o: Partial<GoalSelectionState>): string => selectGoals([spec], state({ built: { power: true }, powerNodeExists: true, ...o })).decisions[0]?.action ?? "none"
  const building = { active: { production: true }, running: 1 }
  eq(act(up(true), building), "skip", "off: it waits")
  eq(act(up(true), { ...building, upgradeGoalsAtOnce: 2 }), "start", "one build and the upgrade")
  eq(act(up(false), { ...building, upgradeGoalsAtOnce: 2 }), "skip", "a growth moves belts and waits")
  eq(act(up(true), { active: { production: true, repair: true }, running: 2, upgradeGoalsAtOnce: 2 }), "skip", "two already run")
  eq(act(up(true), { active: { production: true, repair: true }, running: 2, upgradeGoalsAtOnce: 3 }), "start")
  eq(act(up(true), { active: { grow: true }, running: 1, upgradeGoalsAtOnce: 3 }), "skip", "one growth or upgrade at a time")
  eq(act(up(true), { ...building, planning: true, upgradeGoalsAtOnce: 2 }), "none", "not while a plan is searched")
  const power = spec("power")
  eq(act(power, { active: { grow: true }, running: 1 }), "skip", "power waits for a growth")
  eq(act(power, { active: { grow: true }, running: 1, upgradeGoalsAtOnce: 2 }), "skip")
  eq(act(power, { active: { grow: true }, running: 1, upgradeGoalsAtOnce: 2, growMovesNothing: true }), "start", "but not for an upgrade")
  eq(act(power, { active: { grow: true }, running: 1, upgradeGoalsAtOnce: 1, growMovesNothing: true }), "skip", "the upgrade alone fills a limit of 1")
  eq(act(power, { active: { grow: true, production: true }, running: 2, upgradeGoalsAtOnce: 2, growMovesNothing: true }), "skip", "no room beside the upgrade and a build")
  eq(act(spec("production", { cluster: 2 }), { active: { grow: true }, running: 1, upgradeGoalsAtOnce: 2, growMovesNothing: true }), "start")
})

test("P107: the goal whose ore or oil the search found goes after urgent and robot goals, before the rest", () => {
  const specs = [spec("production", { limits: 0.9 }), spec("power"), spec("production", { limits: 0.1, foundSource: true }), spec("production", { buildsRobots: true }), spec("production", { restoresSupply: true })]
  const order = (rankByLimit: boolean): string => selectGoals(specs, state({ rankByLimit })).decisions.map((d) => d.index).join(",")
  eq(order(true), "4,3,2,0,1", "whatever holds science back most")
  eq(order(false), "4,3,2,0,1", "in the design's order too")
  const busy = selectGoals(specs.slice(0, 3), state({ active: { production: true } }))
  eq(busy.decisions.filter((d) => d.action === "start").map((d) => d.index).join(","), "1", "it waits for the running production goal")
})

run("goal-selection")
