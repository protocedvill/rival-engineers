// D82 a (user decision in-session 2026-11-03: "make it eligible for upgrade just like growth"): a built module's
// in-place upgrade. Its generator is run again with each entity it uses replaced by the prototype's `next_upgrade` (the
// upgrade planner's chain: stone → steel furnace, assembling machine 1 → 2, inserter → fast inserter, belt tiers)
// wherever the faction can make the better entity. Only a result that stands exactly where the module stands (same
// footprint, ports and entity positions; names changed only along those upgrades) counts: it is built by swapping
// entities in place, with no plan or route change. Pure (no Factorio globals), so T1 tests it.

import { expandModule } from "./build"
import { ProtoFacts } from "./facts"
import { generate, GeneratorName, GENERATORS } from "./generators"
import { ModuleDef } from "./types"

/** Generator params that name an entity (`CommonParams` and the generators' own). */
const ENTITY_PARAMS = ["machine", "furnace", "drill", "inserter", "longInserter", "belt", "lab", "chemPlant", "refinery", "boiler", "engine", "pump"]

export interface Upgrade {
  def: ModuleDef
  /** Old entity name → new, for every entity the upgrade swaps. */
  pairs: Record<string, string>
  /** Entities swapped. */
  swaps: number
}

/** Old → new for each entity of `def` whose `next_upgrade` the faction can make (`canMake`). */
export function upgradePairs(def: ModuleDef, facts: ProtoFacts, canMake: (this: void, entity: string) => boolean): Record<string, string> {
  const out: Record<string, string> = {}
  for (const e of def.entities) {
    if (out[e.name] !== undefined) continue
    const next = facts.entity(e.name)?.nextUpgrade
    if (next !== undefined && facts.entity(next) !== undefined && canMake(next)) out[e.name] = next
  }
  return out
}

function key(x: number, y: number): string {
  return string.format("%g,%g", x, y)
}

/**
 * How many entities `b` swaps from `a` along `pairs`, or undefined when `b` does not stand where `a` does: the same
 * footprint and ports, and every entity of `b` where one of `a` stands (same direction; the same name or its upgrade).
 * Entities of `a` that `b` no longer has (a faster inserter does the work of two) are picked up (`removed`).
 */
export function inPlaceSwaps(a: ModuleDef, b: ModuleDef, pairs: Record<string, string>, removed?: { x: number; y: number; name: string }[]): number | undefined {
  if (a.footprint.w !== b.footprint.w || a.footprint.h !== b.footprint.h) return undefined
  if (b.entities.length > a.entities.length || a.ports.length !== b.ports.length) return undefined
  const ports: Record<string, string> = {}
  for (const p of a.ports) ports[p.id] = `${key(p.pos.x, p.pos.y)}:${p.dir}:${p.kind}`
  for (const p of b.ports) if (ports[p.id] !== `${key(p.pos.x, p.pos.y)}:${p.dir}:${p.kind}`) return undefined
  const at: Record<string, { name: string; dir: number }> = {}
  for (const e of a.entities) at[key(e.x, e.y)] = { name: e.name, dir: e.dir ?? 0 }
  const kept: Record<string, boolean> = {}
  let swaps = 0
  for (const e of b.entities) {
    const k = key(e.x, e.y)
    const o = at[k]
    if (o === undefined || o.dir !== (e.dir ?? 0)) return undefined
    kept[k] = true
    if (o.name === e.name) continue
    if (pairs[o.name] !== e.name) return undefined
    swaps++
  }
  if (removed !== undefined) for (const e of a.entities) if (!kept[key(e.x, e.y)]) removed.push({ x: e.x, y: e.y, name: e.name })
  return swaps
}

/** The generated module, grown by `expandedBy` units like the built one was (`expandModule` records them). */
function build(facts: ProtoFacts, gen: GeneratorName, params: Record<string, unknown>, expandedBy: number): ModuleDef {
  // B344: a module built before head-fed layouts has no `headFed` param: it is tail-fed, whatever today's default is.
  if (params.headFed === undefined) params = { ...params, headFed: 0 }
  const d = generate(facts, gen, params)
  return expandedBy > 0 ? expandModule(d, expandedBy, facts) : d
}

function tryGenerate(facts: ProtoFacts, gen: GeneratorName, params: Record<string, unknown>, expandedBy: number): ModuleDef | undefined {
  const [ok, def] = pcall(build, facts, gen, params, expandedBy)
  return ok ? (def as ModuleDef) : undefined
}

/**
 * The in-place upgrade of `def` (a generated module), or undefined when there is none. Each entity param is upgraded
 * when its value (or, unset, the generator's default) is an upgradable entity of the module and the result still
 * stands in place; params are tried one at a time, so one that would move the layout (a faster belt changing an
 * underground's reach) is left as it is while the others upgrade.
 */
export function upgradedDef(def: ModuleDef, facts: ProtoFacts, canMake: (this: void, entity: string) => boolean): Upgrade | undefined {
  if (def.source !== "generated" || def.generator === undefined || def.params === undefined) return undefined
  const gen = def.generator as GeneratorName
  if (GENERATORS.indexOf(gen) < 0) return undefined
  const pairs = upgradePairs(def, facts, canMake)
  const olds = Object.keys(pairs).sort()
  if (olds.length === 0) return undefined
  const params: Record<string, unknown> = {}
  for (const [k, v] of pairs_(def.params)) params[k] = v
  // A grown module was generated at its first size and expanded since: regenerate that, then expand it the same way.
  const expandedBy = (params.expandedBy as number | undefined) ?? 0
  params.expandedBy = undefined
  // B332 (b331r seed 44444): the design passes `pole` to every generator (the researched pole), but no generator records
  // it in its params. Regenerated with the default small pole, a module planned with medium poles never stood in place,
  // so no such module was ever upgraded (the advanced-circuit block capping blue science among them).
  if (params.pole === undefined) {
    for (const e of def.entities) {
      if (facts.entity(e.name)?.type !== "electric-pole") continue
      params.pole = e.name
      break
    }
  }
  let best: ModuleDef | undefined
  let bestSwaps = 0
  for (const k of ENTITY_PARAMS) {
    const cur = params[k]
    const tries: string[] = []
    if (typeof cur === "string") {
      if (pairs[cur] !== undefined) tries.push(pairs[cur])
    } else if (cur === undefined) for (const o of olds) tries.push(pairs[o])
    for (const next of tries) {
      params[k] = next
      const d = tryGenerate(facts, gen, params, expandedBy)
      const swaps = d !== undefined ? inPlaceSwaps(def, d, pairs) : undefined
      if (d !== undefined && swaps !== undefined && swaps > bestSwaps) {
        best = d
        bestSwaps = swaps
        break
      }
      params[k] = cur
    }
  }
  if (best === undefined) return undefined
  // Some generators leave an entity out of their id (a smelter column's furnace): an upgraded module must not share
  // the id of the module it replaces.
  if (best.id === def.id) {
    const used: string[] = []
    for (const o of olds) if (best.entities.some((e) => e.name === pairs[o])) used.push(pairs[o])
    best = { ...best, id: `${def.id}/${used.join("+")}` }
  }
  return { def: best, pairs, swaps: bestSwaps }
}

/** `pairs` over a params record, in key order (deterministic). */
function pairs_(r: Record<string, unknown>): [string, unknown][] {
  const keys = Object.keys(r).sort()
  return keys.map((k) => [k, r[k]] as [string, unknown])
}
