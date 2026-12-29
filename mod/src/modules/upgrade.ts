// D82 a (user decision in-session 2026-11-03: "make it eligible for upgrade just like growth"): a built module's
// in-place upgrade. Its generator is run again with each entity it uses replaced by the prototype's `next_upgrade` (the
// upgrade planner's chain: stone → steel furnace, assembling machine 1 → 2, inserter → fast inserter, belt tiers)
// wherever the faction can make the better entity. Only a result that stands exactly where the module stands (same
// footprint, ports and entity positions; names changed only along those upgrades) counts: it is built by swapping
// entities in place, with no plan or route change. Pure (no Factorio globals), so T1 tests it.

import { expandModule } from "./build"
import { ProtoFacts } from "./facts"
import { generate, GeneratorName, GENERATORS } from "./generators"
import { positionKey } from "./geometry"
import { ModuleDef, ModuleEntity, Port } from "./types"

/** Generator params that name an entity (`CommonParams` and the generators' own). */
const ENTITY_PARAMS = ["machine", "furnace", "drill", "inserter", "longInserter", "belt", "lab", "chemPlant", "refinery", "boiler", "engine", "pump"]

export interface Upgrade {
  def: ModuleDef
  /** Old entity name → new, for every entity the upgrade swaps. */
  pairs: Record<string, string>
  /** Entities swapped. */
  swaps: number
}

/** Whether the faction can make `count` of `entity` now. */
export type CanMake = (this: void, entity: string, count: number) => boolean

/** Old → new for each entity of `def` whose `next_upgrade` the faction can make (`canMake`). */
export function upgradePairs(def: ModuleDef, facts: ProtoFacts, canMake: CanMake): Record<string, string> {
  const out: Record<string, string> = {}
  const counts: Record<string, number> = {}
  const names: string[] = []
  for (const e of def.entities) {
    if (counts[e.name] === undefined) names.push(e.name)
    counts[e.name] = (counts[e.name] ?? 0) + 1
  }
  for (const name of names) {
    const next = facts.entity(name)?.nextUpgrade
    if (next !== undefined && facts.entity(next) !== undefined && canMake(next, counts[name])) out[name] = next
  }
  return out
}

/**
 * How many entities `b` swaps from `a` along `pairs`, or undefined when `b` does not stand where `a` does: the same
 * footprint and ports, and every entity of `b` where one of `a` stands (same direction; the same name or its upgrade).
 * Entities of `a` that `b` no longer has (a faster inserter does the work of two) are picked up (`removed`).
 */
export function inPlaceSwaps(a: ModuleDef, b: ModuleDef, pairs: Record<string, string>, removed?: { x: number; y: number; name: string }[]): number | undefined {
  if (a.footprint.w !== b.footprint.w || a.footprint.h !== b.footprint.h) return undefined
  if (b.entities.length > a.entities.length || a.ports.length !== b.ports.length) return undefined
  if (a.recipe !== b.recipe || a.recipes.length !== b.recipes.length || !a.recipes.every((r) => b.recipes.includes(r))) return undefined
  const ports: Record<string, Port> = {}
  for (const p of a.ports) ports[p.id] = p
  for (const p of b.ports) {
    const o: Port | undefined = ports[p.id]
    if (o === undefined || o.pos.x !== p.pos.x || o.pos.y !== p.pos.y || o.dir !== p.dir ||
        o.kind !== p.kind || o.item !== p.item || o.side !== p.side) return undefined
  }
  const at: Record<string, ModuleEntity> = {}
  for (const e of a.entities) at[positionKey(e.x, e.y)] = e
  const kept: Record<string, boolean> = {}
  let swaps = 0
  for (const e of b.entities) {
    const k = positionKey(e.x, e.y)
    const o: ModuleEntity | undefined = at[k]
    if (o === undefined || kept[k] || (o.dir ?? 0) !== (e.dir ?? 0) || o.recipe !== e.recipe ||
        o.ioType !== e.ioType || o.mines !== e.mines || o.perSecond !== e.perSecond || o.buffer !== e.buffer) return undefined
    kept[k] = true
    if (o.name === e.name) continue
    if (pairs[o.name] !== e.name) return undefined
    swaps++
  }
  if (removed !== undefined) for (const e of a.entities) if (!kept[positionKey(e.x, e.y)]) removed.push({ x: e.x, y: e.y, name: e.name })
  return swaps
}

/** The generated module, grown by `expandedBy` units like the built one was (`expandModule` records them). */
function build(facts: ProtoFacts, gen: GeneratorName, params: Record<string, unknown>, expandedBy: number): ModuleDef {
  const d = generate(facts, gen, params)
  return expandedBy > 0 ? expandModule(d, expandedBy, facts, true) : d
}

function tryGenerate(facts: ProtoFacts, gen: GeneratorName, params: Record<string, unknown>, expandedBy: number): ModuleDef | undefined {
  const [ok, def] = pcall(build, facts, gen, params, expandedBy)
  return ok ? (def as ModuleDef) : undefined
}

/** B589: the parameter that names a machine of this prototype type, for the generators that keep it out of `params`. */
const MACHINE_PARAMS: Record<string, string> = { furnace: "furnace", lab: "lab", "mining-drill": "drill", boiler: "boiler", generator: "engine" }

/** Recover entity parameters omitted by older generators from the entities already in the template. */
function regenerationParams(def: ModuleDef, facts: ProtoFacts): Record<string, number | string> {
  const params = { ...def.params }
  const cell = def.generator === "engine-cell" || def.generator === "chem-row"
  const chem = def.generator === "chem-row"
  for (const e of def.entities) {
    const f = facts.entity(e.name)
    if (f === undefined) continue
    // B589: a column whose furnaces are steel was generated again with stone ones, stood nowhere in place, and never got
    // the faster belts.
    const machine: string | undefined = MACHINE_PARAMS[f.type]
    if (machine !== undefined) params[machine] ??= e.name
    // B332: older definitions omitted the pole. Keep its type when regenerating.
    if (f.type === "electric-pole") params.pole ??= e.name
    if (!cell) {
      continue
    }
    if (f.type === "inserter") {
      if (math.abs(f.pickupVector?.y ?? 0) > 1) params.longInserter ??= e.name
      else params.inserter ??= e.name
    } else if (f.type === "transport-belt") params.belt ??= e.name
    else if (f.type === "pipe") params.pipe ??= e.name
    else if (f.type === "pipe-to-ground") params.pipeToGround ??= e.name
    else if (chem && e.recipe !== undefined) params.chemPlant ??= e.name
  }
  // B344: absence in a stored definition identifies the tail-fed layout.
  params.headFed ??= 0
  return params
}

/** Add growth metadata to a pre-expansion cell only when regeneration reproduces the stored layout. */
export function withLegacyCellGrowth(def: ModuleDef, facts: ProtoFacts): ModuleDef | undefined {
  const gen = def.generator
  if (def.expand !== undefined || def.source !== "generated" || def.params === undefined ||
      (gen !== "engine-cell" && gen !== "chem-row")) return undefined
  const params = regenerationParams(def, facts)
  const regenerated = tryGenerate(facts, gen, params, 0)
  if (regenerated?.expand === undefined || regenerated.entities.length !== def.entities.length ||
      inPlaceSwaps(def, regenerated, {}) !== 0) return undefined
  return { ...def, params: regenerated.params, expand: regenerated.expand }
}

type UpgradeInput = string | number | boolean | undefined

/** Scalar encoding keeps arbitrary names and delimiters distinct, including numeric vs string params. */
function encode(value: UpgradeInput): string {
  if (value === undefined) return "-"
  if (typeof value === "number") return string.format("n%.17g;", value)
  if (typeof value === "boolean") return value ? "t" : "f"
  return `s${value.length}:${value}`
}

function upgradeKey(def: ModuleDef, params: Record<string, number | string>, pairs: Record<string, string>): string {
  const parts = [encode(def.source), encode(def.id), encode(def.generator), encode(def.footprint.w),
    encode(def.footprint.h), encode(def.recipe), encode(def.recipes.length), ...def.recipes.map((recipe) => encode(recipe))]
  for (const k of Object.keys(params).sort()) parts.push(encode(k), encode(params[k]))
  parts.push("|")
  for (const k of Object.keys(pairs).sort()) parts.push(encode(k), encode(pairs[k]))
  parts.push("|")
  for (const e of def.entities) {
    parts.push([encode(e.name), encode(e.x), encode(e.y), encode(e.dir), encode(e.recipe),
      encode(e.ioType), encode(e.mines), encode(e.perSecond), encode(e.buffer)].join(""))
  }
  parts.push("|")
  for (const p of def.ports) parts.push([encode(p.id), encode(p.kind), encode(p.pos.x), encode(p.pos.y), encode(p.dir), encode(p.item), encode(p.side)].join(""))
  return parts.join("")
}

// Derived from immutable prototype facts. A different facts provider starts an independent cache.
let cachedFacts: ProtoFacts | undefined
let upgrades: Record<string, Upgrade | false> = {}

export function cachedUpgrade(def: ModuleDef, facts: ProtoFacts, canMake: CanMake): Upgrade | undefined {
  if (def.source !== "generated" || def.generator === undefined || def.params === undefined) return undefined
  const pairs = upgradePairs(def, facts, canMake)
  if (Object.keys(pairs).length === 0) return undefined
  if (cachedFacts !== facts) {
    cachedFacts = facts
    upgrades = {}
  }
  const params = regenerationParams(def, facts)
  const key = upgradeKey(def, params, pairs)
  const hit = (upgrades[key] ??= regenerateUpgrade(def, facts, params, pairs) ?? false)
  return hit === false ? undefined : hit
}

/**
 * The in-place upgrade of `def` (a generated module), or undefined when there is none. Each entity param is upgraded
 * when its value (or, unset, the generator's default) is an upgradable entity of the module and the result still
 * stands in place; params are tried one at a time, so one that would move the layout (a faster belt changing an
 * underground's reach) is left as it is while the others upgrade.
 */
export function upgradedDef(def: ModuleDef, facts: ProtoFacts, canMake: CanMake): Upgrade | undefined {
  return regenerateUpgrade(def, facts, regenerationParams(def, facts), upgradePairs(def, facts, canMake))
}

function regenerateUpgrade(def: ModuleDef, facts: ProtoFacts, baseParams: Record<string, number | string>, pairs: Record<string, string>): Upgrade | undefined {
  if (def.source !== "generated" || def.generator === undefined || def.params === undefined) return undefined
  const gen = def.generator as GeneratorName
  if (GENERATORS.indexOf(gen) < 0) return undefined
  const olds = Object.keys(pairs).sort()
  if (olds.length === 0) return undefined
  const params: Record<string, unknown> = { ...baseParams }
  // A grown module was generated at its first size and expanded since: regenerate that, then expand it the same way.
  const expandedBy = (params.expandedBy as number | undefined) ?? 0
  params.expandedBy = undefined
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
