// B596: a growth or an in-place upgrade that is given up ends here, whatever stopped it.

import { LuaSurface } from "factorio:runtime"
import type { FactionState } from "../jobs/types"
import { partEntities } from "../planner/build-list"
import type { EntitySpec } from "../planner/build-list"
import { checkBuild } from "../planner/conflicts"
import { findModule } from "../planner/layout"
import type { LayoutState } from "../planner/layout"
import * as LG from "../planner/logical"
import { destroyEntity } from "../planner/terrain"
import { moduleId } from "../shared/ids"
import * as CS from "./constraints"
import type { FactoryGoal, FactoryState } from "./factory-state"
import { MACHINE_TYPES } from "./measure"
import { GROW_MAX_FAILS } from "./stage"

interface GiveUpCtx {
  f: FactoryState
  faction: FactionState
  surface: LuaSurface
  tick: number
}

/** The pieces of module `id` in `layout` that do not stand, those of `but` left out. */
export function unbuiltPieces(ctx: GiveUpCtx, layout: LayoutState, id: string, but: EntitySpec[] = []): EntitySpec[] {
  const listed: Record<string, boolean> = {}
  for (const e of but) listed[`${e.name}@${e.x},${e.y}`] = true
  const check = checkBuild(ctx.surface, ctx.faction.force, layout, { modules: [moduleId(id)], routes: [], poles: [] }, undefined, ctx.faction)
  return check.missing.filter((e) => listed[`${e.name}@${e.x},${e.y}`] !== true)
}

/** Sets what `node` counts for from the pieces that stand; `before`: what it made before the build that was given up (`withoutGain`). */
function countStanding(ctx: GiveUpCtx, node: LG.LogicalNode, before: LG.LogicalNode["capacity"] | undefined): void {
  const def = findModule(ctx.f.layout, node.id)?.canonical
  if (def === undefined) return
  const counts = (specs: EntitySpec[]): Record<string, number> => {
    const out: Record<string, number> = {}
    for (const e of specs) {
      const type = prototypes.entity[e.name]?.type
      if (type !== undefined && (type === "inserter" || MACHINE_TYPES.indexOf(type) >= 0)) out[e.name] = (out[e.name] ?? 0) + 1
    }
    return out
  }
  const missing = unbuiltPieces(ctx, ctx.f.layout, node.id)
  const planned = partEntities(ctx.f.layout, { modules: [node.id], routes: [], poles: [] })
  const share = LG.standingShare(def.rates, before, counts(planned), counts(missing), missing.length === 0)
  node.builtShare = missing.length > 0 ? share : undefined
  LG.setNodeDef(node, def)
  if (missing.length > 0) log(string.format("[rival-engineers] faction %s: %s counts for %.0f%% of its module: %d of %d pieces were not built (B596)", ctx.faction.name, node.role, share * 100, missing.length, planned.length))
}

/**
 * B596 (review): a growth, upgrade or repair that finished may have built what an earlier one left out of a module, or made
 * it needless. Counts those of `owners` again that count for less than their whole module.
 */
export function recountBuilt(ctx: GiveUpCtx, owners: Record<string, boolean>): void {
  for (const node of LG.nodesOf(ctx.f.graph)) if (node.builtShare !== undefined && owners[node.id]) countStanding(ctx, node, LG.withoutGain(node))
}

/**
 * Ends growth, upgrade or repair goal `g` as failed (B20, B144, B338): its leftover ghosts go, and its module is built with
 * what stands and counts for no more than that. A grown module is not grown again this stage: it is a provider of fixed
 * size, and what it cannot make goes to a parallel one (D64). B512: by role, as every reader looks it up.
 *
 * `upgrade`: an upgrade that was rolled back is only kept from being upgraded again (`noUpgrade`, set at the rollback); the
 * module may still grow by units. A repair (`growBuild` without `growth`) has no module to count.
 */
export function giveUpGrowth(ctx: GiveUpCtx, g: FactoryGoal, fail: (this: void, g: FactoryGoal) => void, kind: "growth" | "upgrade" = "growth"): void {
  const b = g.growBuild!
  for (const gh of b.ghosts) if (gh.valid) destroyEntity(gh)
  b.phase = "done"
  fail(g)
  const node = ctx.f.graph.nodes[g.growth?.node ?? ""]
  if (node === undefined) return
  node.lifecycle = "built"
  node.builtTick = ctx.tick
  countStanding(ctx, node, kind === "upgrade" ? LG.withoutGain(node) : b.before)
  if (kind === "upgrade") return
  const c = (ctx.f.constraints ??= {})
  CS.setValue(c, "growFails", node.role, GROW_MAX_FAILS)
  CS.remove(c, "sealedShort", node.role)
  CS.add(c, "providerShort", node.role)
}
