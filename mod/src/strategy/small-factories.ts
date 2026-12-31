import { prototypeFacts } from "../modules/prototype-facts"
import * as LO from "../planner/layout"
import * as LF from "./lab-feed"
import * as LG from "../planner/logical"
import * as ST from "./stage"
import type { DesignNode } from "./design"
import * as GLC from "./goal-lifecycle"
import { activeGoal, makeModule, plannerBusy } from "./factory-state"
import type { Ctx, FactoryGoal, FactoryState } from "./factory-state"
import { retireTemp } from "./goal-build"
import { startGoal } from "./goals"

// D38: temporary factories. Once assemblers can be built and the steam block stands, the faction builds small
// chest-fed assembler cells (generator chest-cell) for the products in `bootstrap-factories` (gears, belts, red packs
// while the labs are hand-fed). The crew fills their input chests and empties their output chests through the bootstrap
// economy (bootstrap.ts `produce`: collect, then feed the cell, then hand-craft what the cell can't make in time). A
// cell is deconstructed once the real factory covers its product: the mall's chest for buildings and intermediates,
// automated science for packs. Its small poles stay (later pole lines may run through them).

/** A temp goal that failed this many plans is not tried again. */
const TEMP_MAX_FAILED = 2

function parseCounts(value: string): { item: string; count: number }[] {
  const out: { item: string; count: number }[] = []
  for (const [item, n] of string.gmatch(value, "([^=,%s]+)%s*=%s*(%d+)")) out.push({ item, count: tonumber(n)! })
  return out
}

/** Whether the real factory makes `item` now: a built mall chest of it, or (packs) automated science. */
function tempCovered(f: FactoryState, item: string): boolean {
  if (LF.packsAutomated(f)[item]) return true
  for (const n of LG.nodesOf(f.graph, "sink")) {
    if (n.lifecycle !== "built" || ST.isTempRole(n.role)) continue
    const m = LO.findModule(f.layout, n.id)
    if (m === undefined) continue
    for (const p of m.def.ports) if (p.kind === "chest-out" && p.item === item) return true
  }
  return false
}

export function tempFactories(ctx: Ctx): void {
  const f = ctx.f
  const want = parseCounts(ctx.config.bootstrapFactories)
  if (want.length === 0) return
  f.temp ??= { built: {}, retired: 0 }
  // Retire the cells whose product the real factory covers now.
  for (const n of LG.nodesOf(f.graph, "sink")) if (ST.isTempRole(n.role) && n.lifecycle === "built" && tempCovered(f, n.item!)) retireTemp(ctx, n)
  if (plannerBusy(f) || activeGoal(f, "temp") !== undefined) return
  if (!GLC.everDone(f.goals, "power")) return
  let failed = 0
  for (const g of f.goals) if (g.kind === "temp" && g.status === "failed") failed++
  if (failed >= TEMP_MAX_FAILED) return
  const machine = ctx.entities.assembler ?? "assembling-machine-1"
  const machineRecipe = ctx.force.recipes[prototypeFacts.recipeForItem(machine) ?? machine]
  if (machineRecipe === undefined || !machineRecipe.enabled) return
  const chest = ctx.entities.chest ?? "iron-chest"
  const nodes: DesignNode[] = []
  for (const w of want) {
    if (tempCovered(f, w.item)) continue
    const recipe = prototypeFacts.recipeForItem(w.item)
    if (recipe === undefined || !ctx.force.recipes[recipe]?.enabled) continue
    for (let k = (f.temp.built[w.item] ?? 0) + 1; k <= w.count; k++) {
      const params = { recipe, machine, chest, pole: ctx.entities["researched-pole"] }
      const def = makeModule("chest-cell", params)
      const cap = LG.rateIn(def.rates.outputs, w.item)
      const inputs = def.rates.inputs.filter((r) => r.item !== "electricity").map((r) => ({ item: r.item, rate: r.perSecond, port: `in-${r.item}` }))
      nodes.push({ role: `${ST.TEMP_PREFIX}${w.item}#${k}`, kind: "sink", generator: "chest-cell", params, def, item: w.item, need: cap, capacity: cap, inputs: inputs as never, powerW: LG.rateIn(def.rates.inputs, "electricity"), cluster: 1 })
    }
  }
  if (nodes.length === 0) return
  for (const n of nodes) {
    const item = n.item
    f.temp.built[item] = (f.temp.built[item] ?? 0) + 1
  }
  log(`[rival-engineers] faction ${ctx.faction.name}: D38 temporary factories: ${nodes.map((n) => n.role).join(", ")}`)
  startGoal(ctx, { kind: "temp", nodes, edges: [], techs: [] })
}

/** D56 / D62: starts a radar goal (the base radar, or an outpost at `site`); returns its id. */
export function startRadar(ctx: Ctx, role: string, site?: FactoryGoal["site"]): string | undefined {
  const radar = ctx.entities.radar ?? "radar"
  const params = { radar, pole: ctx.entities["researched-pole"] }
  const def = makeModule("radar", params)
  const node: DesignNode = { role, kind: "sink", generator: "radar", params, def, item: radar, need: 0, capacity: 0, inputs: [], powerW: LG.rateIn(def.rates.inputs, "electricity"), cluster: 1 }
  // B309: startGoal may decline (B253's reroute wait, a pending relocation); the previous goal's id is not this one's.
  if (!startGoal(ctx, { kind: "radar", nodes: [node], edges: [], techs: [] }, site)) return undefined
  return `g${ctx.f.nextGoal - 1}`
}
