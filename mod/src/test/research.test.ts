import { clearConfigOverrides } from "../config"
import { computeResearchGoal } from "../strategy/research"
import { packsAutomated } from "../strategy/lab-feed"
import { INFINITE_RESEARCH, INFINITE_RESEARCH_BLUE, pickResearch, researchGoal } from "../strategy/research-queue"

// SPEC §3.2 (D30): the v1 research goal is computed from prototypes, never hardcoded.

describe("research goal", () => {
  before_each(() => clearConfigOverrides())

  // 42 = 39 pack-researched techs + 3 trigger techs (steam-power, electronics, automation-science-pack). The M2
  // report said 43 because it counted the oil-processing trigger itself ("mine crude-oil") as reachable.
  test("is the 42 red/green technologies reachable without steel or oil (vanilla 2.0.77)", () => {
    if (script.active_mods["space-age"]) return // the count below is for vanilla
    const goal = computeResearchGoal()
    const has: Record<string, boolean> = {}
    for (const name of goal) has[name] = true
    log(`[m3] research goal (${goal.length}): ${goal.join(", ")}`)
    assert(goal.length === 42, `research goal has ${goal.length} technologies`)
    // The four reachable trigger technologies, and pack technologies of both colours.
    for (const name of ["steam-power", "electronics", "automation-science-pack", "logistic-science-pack", "automation", "steel-processing", "automation-2", "logistics-2"]) {
      assert(has[name], `${name} is in the goal`)
    }
    // Excluded: the steel and crude-oil triggers and everything behind them, and anything needing blue.
    for (const name of ["steel-axe", "oil-processing", "plastics", "advanced-circuit", "sulfur-processing", "modules", "chemical-science-pack", "logistics-3"]) {
      assert(!has[name], `${name} is not in the goal`)
    }
  })

  test("follows the configured packs and exclusions", () => {
    const redOnly = computeResearchGoal(["automation-science-pack"], ["steel-plate", "crude-oil"])
    const withSteelAxe = computeResearchGoal(["automation-science-pack", "logistic-science-pack"], ["crude-oil"])
    const full = computeResearchGoal()
    assert(redOnly.length > 0 && redOnly.length < full.length, `red only: ${redOnly.length}`)
    assert(withSteelAxe.length === full.length + 1, `allowing steel adds steel-axe: ${withSteelAxe.length} vs ${full.length}`)
  })

  test("D74 / P47: the M7 goal is every red/green/blue technology but the uranium chain and combat-only ones", () => {
    if (script.active_mods["space-age"]) return
    const packs = ["automation-science-pack", "logistic-science-pack", "chemical-science-pack"]
    const all = computeResearchGoal(packs, ["uranium-ore"], false)
    const goal = computeResearchGoal(packs, ["uranium-ore"], true)
    const has: Record<string, boolean> = {}
    for (const name of goal) has[name] = true
    const dropped = all.filter((n) => !has[n])
    log(`[m7] research goal (${goal.length} of ${all.length}); combat-only dropped: ${dropped.join(", ")}`)
    // Vanilla 2.0.77: 98 technologies with red, green and blue (no uranium chain); 9 are combat-only.
    assert(all.length === 98 && goal.length === 89, `M7 goal ${goal.length} of ${all.length}`)
    for (const name of ["chemical-science-pack", "oil-processing", "plastics", "advanced-circuit", "construction-robotics", "advanced-oil-processing", "steel-axe", "heavy-armor", "military", "production-science-pack", "utility-science-pack"]) {
      assert(has[name], `${name} is in the goal`)
    }
    for (const name of ["weapon-shooting-speed-1", "physical-projectile-damage-1", "gun-turret", "stone-wall", "military-science-pack", "uranium-processing"]) {
      assert(!has[name], `${name} is not in the goal`)
    }
  })

  test("B273: the robot network's technologies go before the rest of the research goal", () => {
    if (script.active_mods["space-age"]) return
    const force = game.forces["b273"] ?? game.create_force("b273")
    force.reset()
    // Everything blue science needs, as in acc3 at ~5 h.
    const done = (name: string): void => {
      const t = force.technologies[name]
      if (t.researched) return
      for (const [pre] of pairs(prototypes.technology[name].prerequisites ?? {})) done(pre as string)
      t.researched = true
    }
    done("chemical-science-pack")
    const packs = { "automation-science-pack": true, "logistic-science-pack": true, "chemical-science-pack": true }
    const need: Record<string, boolean> = {}
    const walk = (name: string): void => {
      if (need[name]) return
      need[name] = true
      for (const [pre] of pairs(prototypes.technology[name].prerequisites ?? {})) walk(pre as string)
    }
    walk("construction-robotics")
    const early = { "automation-science-pack": true, "logistic-science-pack": true }
    const before = pickResearch(force, [], early, early, false, ["construction-robotics"])
    assert(before === undefined || !before.reason.startsWith("robots first"), `not before blue is automated (${before?.tech}: ${before?.reason})`)
    const plain = pickResearch(force, [], packs, packs, false)
    assert(plain !== undefined && !need[plain.tech], `without it the cheapest goal technology goes first (${plain?.tech})`)
    // Research the chain as picked: every pick is in construction robotics' closure until it is done.
    for (let i = 0; i < 20 && !force.technologies["construction-robotics"].researched; i++) {
      const pick = pickResearch(force, [], packs, packs, false, ["construction-robotics"])
      assert(pick !== undefined && need[pick.tech], `pick ${i}: ${pick?.tech} (${pick?.reason}) is on the way to construction robotics`)
      force.technologies[pick!.tech].researched = true
    }
    assert(force.technologies["construction-robotics"].researched, "construction robotics within 20 picks")
    force.reset()
  })

  // B292: the throughput sink uses only packs the labs hold (`sinkPacks`), not every automated one. acc10 seed 3333
  // picked the blue sink once a blue module was built without crude oil, and its labs used nothing for 2 game-hours.
  test("B292: the throughput sink follows the packs in the labs", () => {
    const force = game.forces["b292"] ?? game.create_force("b292")
    const done = (name: string): void => {
      const t = force.technologies[name]
      if (t.researched) return
      for (const [pre] of pairs(prototypes.technology[name].prerequisites ?? {})) done(pre as string)
      t.researched = true
    }
    for (const name of researchGoal()) done(name)
    const all = { "automation-science-pack": true, "logistic-science-pack": true, "chemical-science-pack": true }
    const rg = { "automation-science-pack": true, "logistic-science-pack": true }
    const red = pickResearch(force, [], all, all, true, [], rg)
    assert(red?.tech === INFINITE_RESEARCH, `red + green in the labs: ${red?.tech}`)
    const blue = pickResearch(force, [], all, all, true, [], all)
    assert(blue?.tech === INFINITE_RESEARCH_BLUE, `blue too: ${blue?.tech}`)
    force.reset()
  })

  test("B494: a science row that grows is still automated; one built for the first time is not yet", () => {
    const blue = "chemical-science-pack"
    const row = { id: "n1", kind: "module", item: blue, role: "blue", lifecycle: "built", builtTick: 100 } as { lifecycle: string; builtTick?: number }
    const labs = { id: "n2", kind: "labs", role: "labs", lifecycle: "built" }
    const f = { graph: { nodes: { n1: row, n2: labs }, nodeOrder: ["n1", "n2"], edges: { e: { id: "e", from: "n1", to: "n2" } }, edgeOrder: ["e"] } } as never
    assert(packsAutomated(f)[blue] === true, "built: automated")
    row.lifecycle = "building"
    assert(packsAutomated(f)[blue] === true, "growing: still automated")
    row.builtTick = undefined
    assert(packsAutomated(f)[blue] === undefined, "never built: not automated")
  })
})
