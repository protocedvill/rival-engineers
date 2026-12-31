import type { LuaForce } from "factorio:runtime"
import type { Config } from "../config"
import type { FactionState } from "../jobs/types"
import { prototypeFacts } from "../modules/prototype-facts"
import type { ModuleDef } from "../modules/types"
import type { CanMake } from "../modules/upgrade"
import * as GROW from "../planner/grow"
import * as LO from "../planner/layout"
import { researchGoal } from "./research-queue"
import * as CS from "./constraints"
import * as FR from "./failure-rules"
import * as NF from "./node-facts"
import * as OIL from "./oil"
import * as LG from "../planner/logical"
import * as RT from "../planner/runtime"
import * as ST from "./stage"
import * as UP from "./upgrade-parts"
import * as DS from "./design"
import type { Design, DesignContext, GoalSpec } from "./design"
import { cache as registerCache } from "../cache-registry"
import { present } from "../shared/present"
import { getFactory, makeModule, policyFor, researchedTechs, unresearchedTech } from "./factory-state"
import type { Ctx } from "./factory-state"
import { bufferChest } from "./provider-chests"
import { robotHub } from "./robots"
import { placeRates } from "./placed"

// Asks the design what the factory should look like now.

export const designCache: Record<string, { key: string; design: Design; dctx?: DesignContext; target?: unknown }> = registerCache("factory.designCache", {})

function enabledRecipes(force: LuaForce): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const [name, r] of pairs(force.recipes)) if (r.enabled) out[name as string] = true
  return out
}

export function designContext(ctx: { faction: FactionState; force: LuaForce; config: Config; entities: Record<string, string> }, stage = 0, forceSharing = false): DesignContext {
  const brain = ctx.faction.brain!
  const researched = researchedTechs(ctx.force)
  const plannable: Record<string, boolean> = {}
  for (const t of researchGoal()) plannable[t] = true
  const resources: string[] = []
  for (const p of brain.patches) if (resources.indexOf(p.name) < 0) resources.push(p.name)
  // M7c: fluid resources (crude oil) are never bootstrap patches: count them always, so crude demand gets a pumpjack
  // field, whose goal explores for a field when none is known (`OIL.fieldModule`).
  for (const [name, proto] of pairs(prototypes.get_entity_filtered([{ filter: "type", type: "resource" }]))) {
    if (proto.mineable_properties.products?.[0]?.type === "fluid" && resources.indexOf(name as string) < 0) resources.push(name as string)
  }
  resources.sort()
  const packs: string[] = []
  for (const [p] of string.gmatch(ctx.config.researchSciencePacks, "[^,%s]+")) packs.push(p)
  const e = ctx.entities
  const factory = getFactory(ctx.faction.name)
  const depotDraw: Record<string, number> = {}
  if (factory !== undefined) {
    for (const id of factory.graph.nodeOrder) {
      const n = factory.graph.nodes[id]
      // B337: the crew's measured draw from a built module's depot.
      const draw = n.lifecycle === "built" ? n.measured?.depotDraw : undefined
      if (draw !== undefined && draw > 0) depotDraw[n.role] = draw
    }
  }
  return {
    facts: prototypeFacts,
    make: makeModule,
    researched,
    enabled: enabledRecipes(ctx.force),
    plannable,
    resources,
    // M7d.5: passive providers once researched (robots build from them).
    buffer: bufferChest(ctx),
    robotHub: robotHub(ctx, getFactory(ctx.faction.name)?.graph),
    chests: ST.chestRoles(factory),
    // B396: a stock row is sized to fill its buffer chests (D87: they keep these slots).
    stockSlots: ctx.config.moduleBufferSlots,
    fuel: brain.catalog.fuel,
    assembler: e.assembler ?? "assembling-machine-1",
    assemblers: [e.assembler ?? "assembling-machine-1", e["assembler-2"] ?? "assembling-machine-2"],
    rowInputs: ctx.config.factoryRowInputs,
    furnace: brain.catalog.furnace,
    electricDrill: e["electric-drill"] ?? "electric-mining-drill",
    burnerDrill: brain.catalog.drill,
    lab: e.lab ?? "lab",
    boiler: e.boiler ?? "boiler",
    engine: e.engine ?? "steam-engine",
    pole: e["researched-pole"],
    fluidParts: [OIL.FLUID_PARTS.pipe, OIL.FLUID_PARTS.underground, OIL.FLUID_PARTS.pump],
    packs,
    researchUnitTime: ST.labUnitTime(ctx.config, stage),
    tiers: RT.tiers(),
    policy: policyFor(ctx.config),
    lines: factory !== undefined ? LO.lineLinks(factory.layout) : undefined,
    curated: ST.curatedProducers(),
    sharing: ST.sharing(ctx, getFactory(ctx.faction.name), stage, forceSharing),
    retiring: ST.retiringRoles(factory),
    runningOut: ST.runningOut(factory),
    providerShort: CS.flags(getFactory(ctx.faction.name)?.constraints, "providerShort"),
    untappable: CS.flags(getFactory(ctx.faction.name)?.constraints, "noTap"),
    noMerge: CS.flags(getFactory(ctx.faction.name)?.constraints, "noMerge"),
    minTopUp: ctx.config.factoryMinTopUp,
    ownSite: CS.flags(getFactory(ctx.faction.name)?.constraints, "ownSite"),
    providerOverdraw: ST.providerOverdraw(factory),
    providerCaps: ST.providerCaps(getFactory(ctx.faction.name)),
    providerLimits: ST.providerLimits(factory),
    labPacks: ST.builtLabPacks(factory),
    installedSteam: ST.installedSteam(factory, brain.catalog.fuel, ctx.force.recipes[e["electric-drill"] ?? "electric-mining-drill"]?.enabled === true),
    labCounts: ST.builtLabCounts(getFactory(ctx.faction.name), ctx.entities.lab ?? "lab"),
    oilGrows: ST.oilGrows(factory),
    oilBooked: ST.oilBooked(factory),
    oilPlanned: ST.oilBooked(factory, true),
    depotDraw,
    builtGenerators: ST.builtGenerators(getFactory(ctx.faction.name)),
    providerFeeds: ST.providerFeeds(getFactory(ctx.faction.name)),
    solarPower: ST.noCoal(getFactory(ctx.faction.name), brain.patches),
    feedAsks: ST.feedAsks(factory, brain.catalog.fuel),
    coalDistance: ST.coalDistance(getFactory(ctx.faction.name), brain.patches, brain.hub ?? brain.base, brain.catalog.fuel),
    cluster1Max: ST.cluster1Max(getFactory(ctx.faction.name)),
    noFeed: CS.flags(getFactory(ctx.faction.name)?.constraints, "noFeed"),
    inlandPower: CS.flags(getFactory(ctx.faction.name)?.constraints, "inlandPower"),
    maxSmelters: stage >= 0 && ST.firstLateStage(ctx.config) >= 0 && stage >= ST.firstLateStage(ctx.config),
  }
}

/**
 * The design of the current stage: the labs consume every pack of the stage target (times the design margin).
 * `found`: the providers this call already found unable to grow (B631).
 */
export function designNow(ctx: Ctx, found: Record<string, boolean> = {}): Design | undefined {
  const f = ctx.f
  const stages = ST.parseStages(ctx.config.factoryTargets)
  const stageIndex = math.min(f.stage, stages.length - 1)
  const stage = stages[stageIndex]
  if (stage === undefined || stage.length === 0) return undefined
  const margin = ctx.config.factoryDesignMargin
  const items = stage.map((t) => ({ item: t.item, perSecond: (t.perMinute / 60) * margin }))
  const targetKey = items.map((t) => `${t.item}=${string.format("%.6g", t.perSecond)}`).join(",")
  // Ordinary save resumes rebuild this cache too. Recheck a short mark made while a legacy cell had no expansion.
  if (designCache[ctx.faction.name] === undefined) {
    for (const id of GROW.adoptLegacyCellGrowth(f.layout, prototypeFacts)) {
      const role = f.graph.nodes[id]?.role
      if (role === undefined || CS.has(f.constraints, "sealedShort", role) || CS.has(f.constraints, "noTap", role) ||
          (CS.value(f.constraints, "growFails", role) ?? 0) > 0) continue
      CS.remove(f.constraints, "providerShort", role)
    }
  }
  // The design is a pure function of the target, the force's tech and the graph: recompute it only when they change
  // (a session cache: rebuilt after load, same result, so it is deterministic).
  // B262: modules a sealed input caps are short providers too (Codex review: before this design and its key, so a
  // stage cannot advance on a design that never saw the mark).
  ST.markSealedShort(ctx.faction.name, f)
  let researchedCount = 0
  for (const [, t] of pairs(ctx.force.technologies)) if (t.researched) researchedCount++
  const c = f.constraints
  let blocked = ""
  for (const role of CS.keys(c, "growFails")) if ((CS.value(c, "growFails", role) ?? 0) >= ST.GROW_MAX_FAILS) blocked += `${role};`
  const caps = ST.providerCaps(f)
  let short = ""
  for (const role of CS.keys(c, "providerShort")) short += `${role}:${string.format("%.6g", caps[role] ?? 0)};`
  let retiring = ""
  for (const [role, rec] of pairs(f.retiring ?? {})) retiring += `${role as string}${rec.depleting === true ? "!" : ""};`
  const flagKey = ["fallback", "noTap", "providerSplit", "providerNoTap", "noMerge", "noFeed", "ownSite", "inlandPower", "solarPower", "noUpgrade"].map((k) => CS.keys(c, k as CS.ConstraintKind).join(";")).join("|")
  const key = `${flagKey}|${blocked}|${short}|${retiring}|${ST.designSignals(f)}|${f.needUndergrounds ?? ""}|${f.needSplitters ?? ""}|${ctx.faction.brain!.milestones["automated-science"] !== undefined}|${f.stage}|${targetKey}|${researchedCount}|${LG.designGraphKey(f.graph)}|${f.goals.length}|${ctx.faction.brain!.patches.length}|${ctx.config.factoryUpgrades}|${ctx.config.moduleBufferSlots}`
  // m7-b222 (user, 2026-11-14): storage chests and the items the crew has no source for (plastic) are stocked too.
  DS.noteUnsourced((f.unsourced ??= {}), ctx.faction.brain!.shortfalls, ctx.faction.brain!.catalog.materialSmelts)
  const madeBy = (item: string): boolean => ctx.force.recipes[prototypeFacts.recipeForItem(item) ?? item]?.enabled === true
  const stock = [...DS.robotStock((t) => ctx.force.technologies[t]?.researched === true, madeBy), ...DS.supplyStock(f.unsourced, madeBy)]
  // B326 (D91, b325 soaks: the mall 93% blocked on full chests while the crew hand-crafted chemical plants, medium poles
  // and labs it never makes): a building the crew keeps hand-crafting gets a generated stock row before robots come.
  const handMade = (f.handMade ??= {})
  const crafted: Record<string, number> = {}
  for (const id of ctx.faction.crew) {
    const by = storage.crew[id]?.stats.craftedBy
    if (by !== undefined) for (const [r, n] of pairs(by)) crafted[r] = (crafted[r] ?? 0) + n
  }
  // Codex review: the rate is the game-long average and follows it up (only when it doubles, so the design key rarely
  // changes); a recipe in the set stays in it.
  for (const [r, n] of pairs(crafted)) {
    const rate = n / math.max(60, game.tick / 60)
    if (handMade[r] === undefined ? n >= DS.BUILD_STOCK_HAND_MIN : rate >= 2 * handMade[r]) handMade[r] = rate
  }
  const handKeys: string[] = []
  for (const [r, v] of pairs(handMade)) handKeys.push(`${r}=${string.format("%.3g", v)}`)
  // P87: buildings are stocked at the rate they are placed, those a waiting upgrade needs at once.
  const placed = placeRates(f.placed, ctx.tick, DS.STOCK_FILL_SECONDS)
  const upgradeParts: Record<string, boolean> = {}
  for (const [item] of pairs(UP.partsAsked(f, ctx.tick, ctx.config.stallTicks))) upgradeParts[item] = true
  for (const [item, rate] of pairs(placed)) handKeys.push(`${item}@${string.format("%.3g", rate)}`)
  for (const [item] of pairs(upgradeParts)) handKeys.push(`${item}!`)
  handKeys.sort()
  const stockKey = `${stock.map((st) => `${st.item}=${string.format("%.6g", st.perSecond)}`).join(",")}|${handKeys.join(",")}`
  // A mall that stands stays (a save from before another became the default): what it makes counts, not what the setting's would.
  const stands = LG.nodeByRole(f.graph, "mall")
  const mallId = (stands !== undefined ? LO.findModule(f.layout, stands.id)?.canonical.id : undefined) ?? ctx.config.factoryMall
  const fullKey = `${key}|${stockKey}|${mallId}=${ctx.config.factoryMallUtilization}`
  const cached = designCache[ctx.faction.name]
  if (cached !== undefined && cached.key === fullKey) return cached.design
  // The mall joins the design once science is automated (the crew hand-craft buildings until then).
  const mall = mallId !== "" && ctx.faction.brain!.milestones["automated-science"] !== undefined ? { id: mallId, utilization: ctx.config.factoryMallUtilization } : undefined
  const dctx = designContext(ctx, stageIndex)
  dctx.handMade = handMade
  dctx.placed = placed
  dctx.upgradeParts = upgradeParts
  if (ctx.config.planForFinal) {
    const end = stages[stages.length - 1].map((t) => ({ item: t.item, perSecond: (t.perMinute / 60) * margin }))
    // The robot stock counts before its technology is researched: it always comes.
    const rows = [...stock]
    for (const st of DS.robotStock(() => true, () => true)) if (!rows.some((r) => r.item === st.item)) rows.push(st)
    const mallAt = mallId !== "" ? { id: mallId, utilization: ctx.config.factoryMallUtilization } : undefined
    const finalKey = `${end.map((t) => `${t.item}=${string.format("%.6g", t.perSecond)}`).join(",")}|${rows.map((st) => `${st.item}=${string.format("%.6g", st.perSecond)}`).join(",")}|${dctx.assembler}|${dctx.furnace}|${dctx.buffer ?? ""}|${mallId}|${dctx.resources.join(",")}`
    dctx.horizon = ST.horizon(f, stageIndex, finalKey, DS.isMaker, () => {
      const recipes: Record<string, boolean> = {}
      for (const [name] of pairs(ctx.force.recipes)) recipes[name as string] = true
      const rates = DS.finalTotals(dctx, { item: end[0].item, perSecond: end[0].perSecond, also: end.slice(1), mall: mallAt, stock: rows }, recipes)
      log(`[rival-engineers] faction ${ctx.faction.name}: P110 the last stage's totals ${rates === undefined ? "not known (its design has errors)" : `per second: ${["iron-plate", "copper-plate", "steel-plate", "electronic-circuit", "plastic-bar"].map((i) => `${i} ${string.format("%.3g", rates[i] ?? 0)}`).join(", ")}`}`)
      return rates
    })
  }
  // M7d.5 (D77): construction robots and roboports are stocked once their technology is researched.
  // B185: a design with a solar field adds the stock rows of its buildings itself (`DS.design`).
  const d = DS.design(dctx, { item: items[0].item, perSecond: items[0].perSecond, also: items.slice(1), mall, stock })
  // B264 (Codex review): a graph node keeps what the design last said it serves (a built `coal>power~N` mine that feeds
  // only a smelter is production, not a power supply, for its growth's priority and goal order).
  for (const dn of d.nodes) {
    const gn = LG.nodeByRole(f.graph, dn.role)
    if (gn !== undefined && gn.family !== undefined && gn.serves !== dn.serves) gn.serves = dn.serves
    // P136: a stock row of an older save is an ordinary producer now.
    if (gn !== undefined && gn.kind === "sink" && dn.crew !== undefined) gn.kind = dn.kind
  }
  // P144: the rows and belts that stand carry what this plan asks of them (one with errors may lack consumers).
  const applied = d.errors.length === 0 ? LG.applyPlan(f.graph, d) : undefined
  // P136: what each producer keeps for the crew; one the design no longer uses keeps nothing.
  for (const gn of LG.nodesOf(f.graph)) gn.crew = d.nodes.find((dn) => dn.role === gn.role)?.crew
  const canMake = canMakeEntity(ctx)
  const diff = DS.diffDesign(d, f.graph, (node) => { const m = LO.findModule(f.layout, node); return m !== undefined ? LO.growthDef(m) : undefined }, (node) => upgradeOf(ctx, node, canMake))
  for (const e of DS.newDangling(ctx.faction.name, diff)) log(`[rival-engineers] faction ${ctx.faction.name}: DANGLING DESIGN EDGE (B422): ${e.role} (${e.from} -> ${e.to}): an end is neither built nor designed; left out`)
  // B60: remember built providers with no expansion unit. The next design keeps their capacity and plans the
  // residual as a parallel provider; it never relocates this one.
  let again = false
  for (const gr of diff.grow) {
    if (gr.node === undefined) continue
    const node = f.graph.nodes[gr.node]
    if (node === undefined || !FR.unexpandableProvider(node.kind, gr) || f.retiring?.[node.role] !== undefined) continue
    // B262 (Codex review): this rule wants it short too; the sealed-input cleanup must not unmark it.
    CS.remove((f.constraints ??= {}), "sealedShort", gr.role)
    if (CS.add((f.constraints ??= {}), "providerShort", gr.role)) {
      log(`[rival-engineers] faction ${ctx.faction.name}: ${gr.role} is an unexpandable provider (${string.format("%.3g", gr.have)}/${string.format("%.3g", gr.need)}); keeping it and planning a parallel provider`)
      if (found[gr.role] !== true) again = true
      found[gr.role] = true
    }
  }
  // B631 (`split627` seed 8080808, 334 min): this design books such a provider for more than it can make. Goals were planned
  // from it all the same: 2,930 belt swaps for 22.5/s from a mine of 15/s. Nothing is planned before the design is right.
  if (again) return designNow(ctx, found)
  f.design = {
    stage: f.stage,
    nodes: d.nodes.length,
    edges: d.edges.length,
    electricW: d.electricW,
    techs: d.techs,
    errors: [...d.errors, ...d.powerShort],
    overflow: d.overflow,
    clusters: d.clusters,
    missing: diff.missing.length,
    grow: diff.grow.length,
    cluster1Share: DS.clusterFraction(dctx, 1, d.clusters),
    short: {},
    unplanned: applied?.unplanned,
  }
  for (const gr of diff.grow) f.design.short![gr.role] = true
  const researched = researchedTechs(ctx.force)
  // B19 (like D36): splitters first when sharing providers saves at least `logistics-share-min-modules` modules.
  const spTech = unresearchedTech(ctx, "splitter")
  if (f.needSplitters === undefined && spTech !== undefined && ctx.config.logisticsShareMinModules > 0) {
    const sc = designContext(ctx, stageIndex, true)
    if (sc.sharing !== undefined) {
      const alt = DS.design(sc, { item: items[0].item, perSecond: items[0].perSecond, also: items.slice(1), mall })
      const altDiff = DS.diffDesign(alt, f.graph, (node) => { const m = LO.findModule(f.layout, node); return m !== undefined ? LO.growthDef(m) : undefined })
      let fresh = 0
      for (const n of diff.missing) if (n.kind !== "power" && n.kind !== "labs" && NF.nodeServes(n) !== "power") fresh++
      const saved = diff.missing.length - altDiff.missing.length
      if (fresh > 0 && saved >= ctx.config.logisticsShareMinModules) {
        f.needSplitters = spTech
        log(`[rival-engineers] faction ${ctx.faction.name}: B19 sharing providers saves ${saved} modules: ${spTech} is now a prerequisite of production`)
      }
    }
  }
  // M7c: a technology no lab can research yet: an unresearched trigger technology, or one behind such a trigger.
  const triggerMemo: Record<string, boolean> = {}
  const waitsOnTrigger = (tech: string): boolean => {
    const known = triggerMemo[tech]
    if (known !== undefined) return known
    triggerMemo[tech] = false
    const t = ctx.force.technologies[tech]
    let blocked = t !== undefined && !t.researched && t.prototype.research_trigger !== undefined
    if (t !== undefined && !t.researched && !blocked) for (const [pre] of pairs(t.prerequisites)) if (waitsOnTrigger(pre as string)) blocked = true
    triggerMemo[tech] = blocked
    return blocked
  }
  // M7d.5 (user, 2026-11-07): once the design contains a cell, split a production goal by dependency layer, so no
  // plan carries the whole blue/robot chain (the 15-module g202 plan).
  const splitProduction = d.nodes.some((n) => n.generator === "engine-cell" || n.generator === "robot-cell")
  // B178: build materials the crew cannot hand-craft; their providers come before the oil field (`materials` layer).
  const fluidEdge = d.edges.find((e) => prototypeFacts.isFluid?.(e.item) === true)
  const fluid = fluidEdge !== undefined ? OIL.fluidConnection(fluidEdge.item, ctx.entities.pole ?? "small-electric-pole") : undefined
  const materials = splitProduction ? DS.buildMaterials(prototypeFacts, d.nodes, d.edges, fluid !== undefined ? [fluid.pipe, fluid.underground, fluid.pump] : []) : {}
  if (f.coPlan !== undefined) {
    // Kept until the replacement stands: an adopted node whose build is given up is relocated again (review, 2026-11-25).
    const built: Record<string, boolean> = {}
    for (const id of f.graph.nodeOrder) {
      const n = f.graph.nodes[id]
      if (n !== undefined && n.lifecycle === "built") built[n.role] = true
    }
    for (const role in f.coPlan) if (built[role]) delete f.coPlan[role]
  }
  const goals = DS.goalsFrom(diff, researched, waitsOnTrigger, splitProduction, materials, f.coPlan ?? {})
  for (const tech of present(f.needUndergrounds, f.needSplitters)) {
    if (researched[tech]) continue
    if (d.techs.indexOf(tech) < 0) d.techs = [...d.techs, tech]
    for (const spec of goals) if ((spec.kind === "production" || spec.kind === "mall") && spec.techs.indexOf(tech) < 0) spec.techs.push(tech)
    f.design.techs = d.techs
  }
  ;(d as Design & { goals?: GoalSpec[] }).goals = goals
  designCache[ctx.faction.name] = { key: fullKey, design: d, dctx, target: { item: items[0].item, perSecond: items[0].perSecond, also: items.slice(1), mall, stock } }
  return d
}

/**
 * Expand-first (LayoutPolicy.expansion): grow a built module that falls short of its design rate by whole units of its
 * `expand` axis. The moved entities and the belts of its rerouted ports are picked up, then the new entities built.
 * When it can't grow (no room, at its cap), the shortfall stays visible as a waiting reason (D24: a new producer
 * cluster is the remedy, M5b/M6).
 */
/**
 * D82 a: what an in-place upgrade may use: a better entity whose recipe is unlocked and whose parts are in stock or being made.
 * B615: the unlocked recipe alone was enough. Steel furnaces were asked for before anything made steel: the upgrades waited
 * `stall-ticks`, held everything planned after them, and were rolled back.
 */
export function canMakeEntity(ctx: Ctx): CanMake {
  let stock: Record<string, number> | undefined
  const known: Record<string, boolean> = {}
  return (name, count) => {
    const key = `${name}|${count}`
    if (known[key] === undefined) {
      const item = prototypes.entity[name]?.items_to_place_this?.[0]?.name
      const unlocked = item !== undefined && ctx.force.recipes[item]?.enabled === true
      known[key] = unlocked && RT.itemSourced(ctx.faction, ctx.force, item, count, { stock: (stock ??= RT.takeableStock(ctx.faction)), graph: ctx.f.graph })
    }
    return known[key]
  }
}

/** What built module `node` can be upgraded to in place now. */
function upgradeOf(ctx: Ctx, node: string, canMake: CanMake): ModuleDef | undefined {
  return ctx.config.factoryUpgrades && CS.value(ctx.f.constraints, "noUpgrade", node) === undefined ? GROW.upgradeFor(ctx.f.layout, node, prototypeFacts, canMake) : undefined
}

/**
 * P149 (user, in-session 2026-12-30: "a pass to see if there is any existing capacity that can be used instead, so we don't
 * build stuff for no reason"): what each built provider would make more once upgraded. `need9` seed 7718665: a 5/s smelter
 * with 0.2/s left got no further consumer, a new smelter and two mines were planned, and 25 min later it was upgraded to 10/s.
 */
export function upgradeRoom(ctx: Ctx): Record<string, number> {
  const out: Record<string, number> = {}
  const canMake = canMakeEntity(ctx)
  for (const n of LG.nodesOf(ctx.f.graph)) {
    if (n.lifecycle !== "built" || n.item === undefined || (n.kind !== "module" && n.kind !== "outpost")) continue
    const up = upgradeOf(ctx, n.id, canMake)
    if (up === undefined) continue
    let made = 0
    for (const r of n.capacity.outputs) if (r.item === n.item) made += r.perSecond
    const more = DS.upgradedRate(RT.tiers(), n, LO.findModule(ctx.f.layout, n.id)?.canonical, up) - made
    if (more > 1e-6) out[n.id] = more
  }
  return out
}
