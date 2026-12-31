// Research and hand-fed labs (split out of `factory.ts`, M7a: its compiled chunk was at Lua's local-variable limit).
// Picks the next technology for the faction's labs and, until a pack is automated, has the crew hand-craft it and put
// it into the labs.

import { LuaEntity } from "factorio:runtime"
import { keyTaken } from "../jobs/keys"
import { addJob, failJob, JobSpec } from "../jobs/board"
import { JobPayload } from "../jobs/types"
import { prototypeFacts } from "../modules/prototype-facts"
import * as LO from "../planner/layout"
import * as LG from "../planner/logical"
import type { LogicalNode } from "../planner/logical"
import { findEntities } from "../work"
import type { Design } from "./design"
import type { Ctx, FactoryState } from "./factory-state"
import { pickResearch, startResearch } from "./research-queue"
import { mark } from "./milestone"
// B275: re-exported so factory.ts reaches it without another main-chunk local.
export { latePoleFlowing } from "./late-pole"

/** Hand-fed labs: a feed job when a lab holds fewer than `low` of a pack; each job brings `feed`. */
const LAB = { low: 2, feed: 5 }

/**
 * The packs a built row makes for the labs. B494 (`qq77all` seed 8080808): a built row that grows is "building" again but
 * keeps working; not counted, the labs went over to red and green research and used no blue for an hour.
 */
export function packsAutomated(f: FactoryState): Record<string, boolean> {
  // Perf: the nodes with an edge into labs in one pass over the edges (it was one pass per node).
  const toLabs: Record<string, boolean> = {}
  for (const id of f.graph.edgeOrder) {
    const e = f.graph.edges[id]
    if (e.from !== undefined && f.graph.nodes[e.to]?.kind === "labs") toLabs[e.from] = true
  }
  const out: Record<string, boolean> = {}
  for (const n of LG.nodesOf(f.graph)) {
    const made = n.lifecycle === "built" || (n.lifecycle === "building" && n.builtTick !== undefined)
    if (made && n.kind === "module" && n.item !== undefined && toLabs[n.id] === true) out[n.item] = true
  }
  return out
}

export function labsBuilt(f: FactoryState): LogicalNode[] {
  return LG.nodesOf(f.graph, "labs").filter((n) => n.lifecycle === "built")
}

/** Packs the labs get: automated ones, plus hand-fed (craftable) ones while hand-feeding is on. */
function packsAvailable(ctx: Ctx): Record<string, boolean> {
  const out = packsAutomated(ctx.f)
  if (ctx.config.factoryHandFeedLabs && labsBuilt(ctx.f).length > 0) {
    for (const [p] of string.gmatch(ctx.config.researchSciencePacks, "[^,%s]+")) {
      const r = ctx.force.recipes[prototypeFacts.recipeForItem(p) ?? p]
      if (r !== undefined && r.enabled) out[p] = true
    }
  }
  return out
}

/** B273: with robots on, the technologies that unlock the roboport and construction-robot recipes (from prototypes). */
export function robotTechs(ctx: Ctx): string[] {
  if (!ctx.config.factoryRobots) return []
  const out: string[] = []
  for (const item of [ctx.entities.roboport ?? "roboport", ctx.entities["construction-robot"] ?? "construction-robot"]) {
    const t = prototypeFacts.unlockedBy(prototypeFacts.recipeForItem(item) ?? item)
    if (t !== undefined && ctx.force.technologies[t] !== undefined && !ctx.force.technologies[t].researched) out.push(t)
  }
  return out
}

/** D93: whether some robot technology still to be researched takes only `packs`. */
export function robotTechsWithin(ctx: Ctx, packs: string[]): boolean {
  return robotTechs(ctx).some((t) => ctx.force.technologies[t].research_unit_ingredients.every((i) => packs.indexOf(i.name) >= 0))
}

/** Packs that some built lab holds now. */
function packsInLabs(ctx: Ctx): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const node of labsBuilt(ctx.f))
    for (const lab of labEntities(ctx, node)) {
      const inv = lab.get_inventory(defines.inventory.lab_input)
      if (inv === undefined) continue
      for (const it of inv.get_contents()) if (it.count > 0) out[it.name] = true
    }
  return out
}

/**
 * B292: research nothing waits on (the research goal, the throughput sink) that made no progress for `stall-ticks`
 * while the labs hold none of one of its packs gives way to a technology the labs can research with what they hold.
 * acc10 seed 3333 picked the blue throughput sink once a blue module was built, but it had no crude oil: the labs
 * used no red or green for over 2 game-hours. Factorio keeps a cancelled technology's progress.
 */
function switchStarved(ctx: Ctx, d: Design | undefined): void {
  const f = ctx.f
  const cur = ctx.force.current_research
  if (cur === undefined) return
  const progress = ctx.force.research_progress
  const s = f.research.stuck
  if (s === undefined || s.tech !== cur.name || s.progress !== progress) {
    f.research.stuck = { tech: cur.name, progress, tick: ctx.tick }
    return
  }
  if (ctx.tick - s.tick < ctx.config.stallTicks || f.research.unblocks === true) return
  const held = packsInLabs(ctx)
  let missing: string | undefined
  for (const ing of cur.research_unit_ingredients) if (held[ing.name] !== true) missing = ing.name
  if (missing === undefined) return
  const pick = pickResearch(ctx.force, d?.techs ?? [], held, held, ctx.config.debugInfiniteResearch, robotTechs(ctx))
  if (pick === undefined || pick.tech === cur.name) return
  ctx.force.cancel_current_research()
  if (!ctx.force.add_research(pick.tech)) return
  f.research.stuck = undefined
  f.research.current = pick.tech
  f.research.unblocks = pick.unblocks === true
  f.research.reason = `${pick.reason} (labs hold no ${missing} for ${cur.name})`
  f.research.started[pick.tech] ??= `${ctx.tick}: ${f.research.reason}`
  log(`[rival-engineers] faction ${ctx.faction.name}: research ${pick.tech} (${f.research.reason})`)
}

export function research(ctx: Ctx, d: Design | undefined): void {
  const f = ctx.f
  // A save from before B597 has only the text, and hand-feeding may be all that ends the research it is on.
  f.research.unblocks ??= (f.research.reason ?? "").startsWith("unblocks")
  switchStarved(ctx, d)
  const cur = ctx.force.current_research
  f.research.current = cur?.name
  if (cur !== undefined) return
  if (labsBuilt(f).length === 0) return
  const wanted = d?.techs ?? []
  const automated = packsAutomated(f)
  const held = packsInLabs(ctx)
  const sink: Record<string, boolean> = {}
  for (const [p] of pairs(automated)) if (held[p as string] === true) sink[p as string] = true
  const pick = startResearch(ctx.force, wanted, packsAvailable(ctx), automated, ctx.config.debugInfiniteResearch, robotTechs(ctx), sink)
  if (pick !== undefined) {
    f.research.current = pick.tech
    f.research.reason = pick.reason
    f.research.unblocks = pick.unblocks === true
    f.research.started[pick.tech] ??= `${ctx.tick}: ${pick.reason}`
    log(`[rival-engineers] faction ${ctx.faction.name}: research ${pick.tech} (${pick.reason})`)
  } else ctx.waiting.push("no researchable technology")
}

export function labEntities(ctx: Ctx, node: LogicalNode): LuaEntity[] {
  const m = LO.findModule(ctx.f.layout, node.id)
  if (m === undefined) return []
  return findEntities(ctx.surface, { type: "lab", force: ctx.faction.force, area: { left_top: { x: m.rect.x, y: m.rect.y }, right_bottom: { x: m.rect.x + m.rect.w, y: m.rect.y + m.rect.h } } })
}

export function addKeyed(ctx: Pick<Ctx, "faction" | "f" | "tick">, key: string, spec: JobSpec<JobPayload>): void {
  const job = addJob(ctx.faction.board, spec, ctx.tick)
  ctx.f.jobKeys[key] = job.id
}

/** Until a pack is automated, the crew hand-craft it and put it into the labs (the bootstrap crafts the materials). */
export function handFeed(ctx: Ctx): void {
  const f = ctx.f
  const cur = ctx.force.current_research
  const automated = packsAutomated(f)
  // Hand-feeding serves research that unblocks the factory's goals (the research goal waits for automated packs).
  const on = ctx.config.factoryHandFeedLabs && cur !== undefined && f.research.unblocks === true
  for (const node of labsBuilt(f)) {
    for (const lab of labEntities(ctx, node)) {
      const inv = lab.get_inventory(defines.inventory.lab_input)
      if (inv === undefined) continue
      for (const ing of cur?.research_unit_ingredients ?? []) {
        const key = `labfeed:${lab.unit_number}:${ing.name}`
        if (!on || automated[ing.name]) {
          // Automated now: drop open hand-feeding jobs.
          const id = f.jobKeys[key]
          const job = id !== undefined ? ctx.faction.board.jobs[id] : undefined
          if (job !== undefined && job.status === "open") failJob(ctx.faction.board, id!, "automated", ctx.tick)
          continue
        }
        if (inv.get_item_count(ing.name) >= LAB.low || keyTaken(ctx.f, ctx.faction.board.jobs, key, ctx.tick)) continue
        addKeyed(ctx, key, {
          kind: "fuel",
          pos: lab.position,
          materials: [{ item: ing.name, count: LAB.feed }],
          priority: 95,
          payload: { kind: "fuel", item: ing.name, count: LAB.feed, target: lab, partial: true },
        })
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------------------
// Milestones: first power and automated science

function moduleEntities(ctx: Ctx, node: LogicalNode, type: string): LuaEntity[] {
  const m = LO.findModule(ctx.f.layout, node.id)
  if (m === undefined) return []
  return findEntities(ctx.surface, { type, force: ctx.faction.force, area: { left_top: { x: m.rect.x, y: m.rect.y }, right_bottom: { x: m.rect.x + m.rect.w, y: m.rect.y + m.rect.h } } })
}

/** Research units done: progress of the current technology plus whole technologies finished since the last look. */
function researchUnits(ctx: Ctx, v: NonNullable<FactoryState["verify"]>): void {
  const cur = ctx.force.current_research
  const name = cur?.name
  const progress = ctx.force.research_progress
  if (name !== v.tech) {
    if (v.tech !== undefined) {
      const prev = ctx.force.technologies[v.tech]
      if (prev !== undefined && prev.researched) v.units += (1 - v.progress) * prev.research_unit_count
    }
    v.tech = name
    v.progress = progress
    return
  }
  if (cur !== undefined && progress > v.progress) {
    v.units += (progress - v.progress) * cur.research_unit_count
    v.progress = progress
  }
}

export function milestones(ctx: Ctx): void {
  const f = ctx.f
  const faction = ctx.faction
  const brain = faction.brain!
  // First power: a lab or other machine of a built node draws energy.
  if (brain.milestones["first-power"] === undefined) {
    for (const node of labsBuilt(f)) for (const lab of labEntities(ctx, node)) if (lab.energy > 0) mark(faction, "first-power")
  }
  // Automated science: after hand-feeding stopped (the pack's producer is built), the labs did more research units
  // than the packs left in them, while the producer made packs.
  const automated = packsAutomated(f)
  let producer: LogicalNode | undefined
  for (const n of LG.nodesOf(f.graph)) if (n.lifecycle === "built" && n.kind === "module" && n.item !== undefined && automated[n.item]) producer = n
  if (producer === undefined || brain.milestones["automated-science"] !== undefined) return
  if (f.verify === undefined) {
    let leftover = 0
    for (const node of labsBuilt(f)) for (const lab of labEntities(ctx, node)) leftover += lab.get_inventory(defines.inventory.lab_input)?.get_item_count(producer.item!) ?? 0
    f.verify = { tick: ctx.tick, leftover, units: 0, tech: ctx.force.current_research?.name, progress: ctx.force.research_progress, made: 0 }
    log(`[rival-engineers] faction ${faction.name}: ${producer.item} automated (node ${producer.id}); verifying with ${leftover} hand-fed packs left in the labs`)
    return
  }
  const v = f.verify
  researchUnits(ctx, v)
  let made = 0
  for (const a of moduleEntities(ctx, producer, "assembling-machine")) if (a.get_recipe()[0]?.name === producer.recipe) made += a.products_finished
  v.made = made
  if (v.units > v.leftover + 5 && made >= 10) {
    mark(faction, "automated-science")
    mark(faction, `automated:${producer.item}`)
    if (producer.item === "automation-science-pack") mark(faction, "automated-red-science")
  }
}
