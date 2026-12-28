// T1 planning-efficiency arena: a fresh map built out stage by stage, in plain Lua (user request, 2026-12-09: "it
// should go from a fresh simulated map to a fully built out one. we can add certain patches running out or low on
// capacity after a certain amount of steps to simulate that approximately").
//
// What it models: the design (strategy/design.ts) of each stage target in order, on top of what the earlier steps
// "built". After a step every designed module counts as built with the capacity it was designed at; the next design
// sees it like factory.ts would (builtGenerators, providerCaps, who feeds whom in `sharing.keep`, spare capacity in
// `sharing.spare`). Events at set steps make a mine run out (`retiring`, then gone) or fall to a fraction of its
// capacity (`providerShort` with a lower cap), and the stage is designed again.
// What it does not model: placement, routing and terrain (plan-replay covers those), the research order (the base
// context's technology is used throughout), build time, and the goal queue. Costs are counted in modules and entities.
import { design, DesignContext, DesignEdge, DesignTarget, robotStock, targetItems } from "../src/strategy/design"

import { complexity, Complexity } from "./arena-score"
import { rateIn } from "../src/planner/logical"

/** The M7 stage targets (tools/harness/m7.toml `factoryTargets`), per minute. */
export const M7_STAGES = "automation-science-pack=30;automation-science-pack=30,logistic-science-pack=30;automation-science-pack=30,logistic-science-pack=30,chemical-science-pack=10;automation-science-pack=30,logistic-science-pack=30,chemical-science-pack=30"
// Note: m7.toml's first stage is 10 red/min; kept at its file value below (STAGES_FROM_TOML) to stay faithful.
export const STAGES_FROM_TOML = "automation-science-pack=10;automation-science-pack=30,logistic-science-pack=30;automation-science-pack=30,logistic-science-pack=30,chemical-science-pack=10;automation-science-pack=30,logistic-science-pack=30,chemical-science-pack=30"
/** `factory-design-margin` default (settings.ts). */
export const DESIGN_MARGIN = 1.1
/** First stage (0-based) with robot stock rows: the stage after red and green (D93: the small blue stage). */
export const STOCK_FROM_STAGE = 2

/** Preferred technology captures for the stage simulation and its map view. */
export const SIM_BASES = ["arena/b376-s3333-min840", "arena/b376-s11-min600", "arena/b376-s11-min480"]

export interface SimEvent {
  /** Applied before this step's design (0-based step index). */
  step: number
  /** "deplete": the item's biggest mine runs out (retiring, then removed); "low": its capacity falls to `factor`. */
  kind: "deplete" | "low"
  /** The mined item (an ore, coal, stone, crude-oil). */
  item: string
  factor?: number
}

/** The steps: which stage each designs (an event step designs the same stage again). */
export interface SimPlan {
  stages: number[]
  events: SimEvent[]
}

/** Default plan: every stage once, a depletion in stage 2, a weak coal mine in stage 3, a copper depletion in stage 4. */
export const DEFAULT_PLAN: SimPlan = {
  stages: [0, 1, 1, 2, 2, 3, 3, 3],
  events: [
    { step: 2, kind: "deplete", item: "iron-ore" },
    { step: 4, kind: "low", item: "coal", factor: 0.5 },
    { step: 6, kind: "deplete", item: "copper-ore" },
  ],
}

interface Built {
  generator: string
  item: string
  kind: string
  capacity: number
  entities: number
  labs?: number
  packs?: string[]
  outputs: Record<string, number>
  lube?: boolean
}

export interface SimStep extends Complexity {
  step: number
  stage: number
  event?: string
  clusters: number
  /** Modules that did not exist before this step. */
  added: number
  /** Built modules designed bigger than they were (a growth: rework of a built module). */
  grown: number
  /** Built modules this step's design no longer has (orphaned or replaced). */
  dropped: number
  /** Entities placed this step: new modules whole, grown modules by their entity increase. */
  placed: number
  errors: number
  /** Science packs whose planned lab feeds miss the stage target. */
  short: string[]
}

export interface SimResult {
  steps: SimStep[]
  totals: { added: number; grown: number; dropped: number; placed: number; maxClusters: number; finalModules: number; finalMinimumModules: number; finalModulesAboveMinimum: number; finalDuplicates: number; errors: number }
}

export function parseStages(value: string): DesignTarget[] {
  const out: DesignTarget[] = []
  for (const [part] of string.gmatch(value, "[^;]+")) {
    const items: { item: string; perSecond: number }[] = []
    for (const [item, rate] of string.gmatch(part, "([^=,]+)=([%d%.]+)")) items.push({ item, perSecond: (tonumber(rate)! / 60) * DESIGN_MARGIN })
    out.push({ item: items[0].item, perSecond: items[0].perSecond, also: items.slice(1) })
  }
  return out
}

/**
 * Builds the map out from nothing: `base` carries the technology, entity choices and policy (no built base), `mall` the
 * mall to plan with (or none).
 */
export function simulate(base: DesignContext, mall: DesignTarget["mall"], plan: SimPlan = DEFAULT_PLAN, stagesSpec = STAGES_FROM_TOML): SimResult {
  const stages = parseStages(stagesSpec)
  const built: Record<string, Built> = {}
  const caps: Record<string, number> = {}
  const retiring: Record<string, boolean> = {}
  const short: Record<string, boolean> = {}
  let keep: Record<string, string> = {}
  let spare: Record<string, Record<string, number>> = {}
  let providerFeeds: NonNullable<DesignContext["providerFeeds"]> = {}
  let existingFuel: DesignEdge[] = []
  const steps: SimStep[] = []
  const totals = { added: 0, grown: 0, dropped: 0, placed: 0, maxClusters: 0, finalModules: 0, finalMinimumModules: 0, finalModulesAboveMinimum: 0, finalDuplicates: 0, errors: 0 }
  for (let i = 0; i < plan.stages.length; i++) {
    const stageIndex = math.min(plan.stages[i], stages.length - 1)
    let label: string | undefined
    for (const ev of plan.events) {
      if (ev.step !== i) continue
      // The biggest built mine of the item (deterministic: capacity, then role name).
      let pick: string | undefined
      for (const [role, b] of pairs(built)) {
        if (b.kind !== "outpost" || b.item !== ev.item || retiring[role as string] === true) continue
        if (pick === undefined || b.capacity > built[pick].capacity || (b.capacity === built[pick].capacity && (role as string) < pick)) pick = role as string
      }
      if (pick === undefined) continue
      if (ev.kind === "deplete") retiring[pick] = true
      else {
        short[pick] = true
        caps[pick] = built[pick].capacity * (ev.factor ?? 0.5)
      }
      label = `${ev.kind} ${pick}`
    }
    const target: DesignTarget = { ...stages[stageIndex], mall, stock: stageIndex >= STOCK_FROM_STAGE ? robotStock(() => true, () => true) : undefined }
    const builtGenerators: Record<string, string> = {}
    const labCounts: NonNullable<DesignContext["labCounts"]> = {}
    const labPacks: NonNullable<DesignContext["labPacks"]> = {}
    const oilCaps: NonNullable<DesignContext["oilCaps"]> = {}
    const oilLube: NonNullable<DesignContext["oilLube"]> = {}
    const installedSteam: NonNullable<DesignContext["installedSteam"]> = []
    for (const role of Object.keys(built).sort()) {
      const b = built[role]
      builtGenerators[role] = b.generator
      if (b.labs !== undefined && b.packs !== undefined) {
        labCounts[role] = b.labs
        labPacks[role] = b.packs
      }
      if (b.generator === "oil-complex") {
        oilCaps[role] = b.outputs
        oilLube[role] = b.lube === true
      }
      if (b.generator === "steam-block" && string.match(role, "^power#?%d*$")[0] !== undefined) {
        const delivered = existingFuel.filter((e) => e.to === role && retiring[e.from] !== true).reduce((sum, e) => {
          const total = existingFuel.filter((other) => other.from === e.from).reduce((rate, other) => rate + other.rate, 0)
          return sum + e.rate * math.min(1, (caps[e.from] ?? 0) / total)
        }, 0)
        const fuelled = base.enabled[base.facts.recipeForItem(base.electricDrill) ?? base.electricDrill] === true
        installedSteam.push({ role, capacity: b.capacity, usable: fuelled ? math.min(b.capacity, delivered * base.facts.fuelValue(base.fuel)) : b.capacity, grows: true })
      }
    }
    const ctx: DesignContext = {
      ...base, builtGenerators, providerCaps: caps, providerShort: short, retiring,
      labCounts, labPacks, oilCaps, oilLube, installedSteam, providerFeeds,
    }
    // A capture with splitters and sharing enabled can use both from the first step of this technology-fixed simulation.
    ctx.sharing = base.sharing !== undefined || stageIndex >= 1 ? { keep, spare } : undefined
    const d = design(ctx, target)
    const step: SimStep = { step: i, stage: stageIndex + 1, event: label, clusters: d.clusters, ...complexity(ctx, d), added: 0, grown: 0, dropped: 0, placed: 0, errors: d.errors.length, short: [] }
    for (const pack of targetItems(target)) {
      let rate = 0
      for (const edge of d.edges) {
        if (edge.item === pack.item && d.nodes.some((n) => n.role === edge.to && n.kind === "labs")) rate += edge.rate
      }
      if (rate * 60 + 1e-6 < pack.perSecond * 60 * 0.999) step.short.push(string.format("%s %.1f/%.1f", pack.item, rate * 60, pack.perSecond * 60))
    }
    const seen: Record<string, boolean> = {}
    for (const n of d.nodes) {
      seen[n.role] = true
      const entities = n.def.entities.length
      const old = built[n.role]
      const labs = n.kind === "labs" ? n.params.labs as number : undefined
      if (old === undefined) {
        step.added++
        step.placed += entities
      } else if (labs !== undefined ? labs > (old.labs ?? 0) : n.capacity > old.capacity + 1e-6) {
        step.grown++
        step.placed += math.max(0, entities - old.entities)
      }
      const capacity = old !== undefined ? math.max(old.capacity, n.capacity) : n.capacity
      const outputs: Record<string, number> = { ...old?.outputs }
      for (const r of n.def.rates.outputs) outputs[r.item] = math.max(outputs[r.item] ?? 0, rateIn(n.def.rates.outputs, r.item))
      built[n.role] = {
        generator: n.generator, item: n.item, kind: n.kind, capacity, outputs,
        entities: math.max(entities, old?.entities ?? 0),
        labs: labs !== undefined ? math.max(labs, old?.labs ?? 0) : undefined,
        packs: n.kind === "labs" ? (old?.packs ?? n.params.packs as string[]) : undefined,
        lube: outputs.lubricant !== undefined,
      }
      if (short[n.role] !== true) caps[n.role] = capacity
    }
    for (const [role] of pairs(built)) {
      if (seen[role as string] === true) continue
      step.dropped++
      // A retired mine is gone once its replacement is designed; another unused module stays built (it may be reused).
      if (retiring[role as string] === true) {
        delete built[role as string]
        delete caps[role as string]
      }
    }
    // What the next design sees: each consumer port's producer and each producer's spare capacity.
    existingFuel = d.edges.filter((e) => e.item === base.fuel && e.rate > 0)
    keep = {}
    spare = {}
    providerFeeds = {}
    const used: Record<string, number> = {}
    for (const e of d.edges) {
      keep[`${e.item}@${e.to}@${e.toPort}`] = e.from
      ;(providerFeeds[e.from] ??= {})[`${e.to}.${e.toPort}`] = true
      used[`${e.item}|${e.from}`] = (used[`${e.item}|${e.from}`] ?? 0) + e.rate
    }
    for (const n of d.nodes) {
      if (retiring[n.role] === true) continue
      const room = (caps[n.role] ?? n.capacity) - (used[`${n.item}|${n.role}`] ?? 0)
      if (room > 1e-6) (spare[n.item] ??= {})[n.role] = room
    }
    steps.push(step)
    totals.added += step.added
    totals.grown += step.grown
    totals.dropped += step.dropped
    totals.placed += step.placed
    totals.errors += step.errors
    totals.maxClusters = math.max(totals.maxClusters, step.clusters)
    totals.finalModules = step.modules
    totals.finalMinimumModules = step.minimumModules
    totals.finalModulesAboveMinimum = step.modulesAboveMinimum
    totals.finalDuplicates = step.duplicates
  }
  return { steps, totals }
}
