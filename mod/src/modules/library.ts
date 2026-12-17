// The module library at runtime (SPEC §5.4): curated modules from data/modules/*.json (compiled into the mod by
// tools/build-mod.mjs as modules/curated_data.lua) and the generators, both completed with prototype-derived
// rates. Results are memoised per session (derived from prototypes only, rebuilt on demand: no game state).
//
// How the planner (M4b/M5) consumes a module: see docs/reports/M4-report.md "Interface for M4b" and the
// comments in types.ts (ports, expand, anchor) and geometry.ts (transforms).

import { finalizeModule } from "./build"
import { generate, GeneratorName } from "./generators"
import { prototypeFacts } from "./prototype-facts"
import { CuratedModuleFile, ModuleDef } from "./types"
import { cache as registerCache } from "../cache-registry"

/** @noSelf */
declare function require(this: void, module: string): unknown

// Factorio only allows `require` while control.lua is being parsed, so the data loads with this file.
const curatedFiles = require("modules.curated_data") as Record<string, CuratedModuleFile>
const curatedCache: Record<string, ModuleDef> = registerCache("library.curatedCache", {})
const generatedCache: Record<string, ModuleDef> = registerCache("library.generatedCache", {})

function files(): Record<string, CuratedModuleFile> {
  return curatedFiles
}

export function curatedIds(): string[] {
  const ids: string[] = []
  for (const [id] of pairs(files())) ids.push(id)
  ids.sort()
  return ids
}

export function curatedModule(id: string): ModuleDef {
  let def = curatedCache[id]
  if (def === undefined) {
    const f = files()[id]
    if (f === undefined) error(`unknown curated module ${id}`)
    def = finalizeModule(
      {
        id: f.id,
        source: "curated",
        provenance: f.provenance,
        description: f.description,
        footprint: f.footprint,
        entities: f.entities,
        ports: f.ports,
        recipe: f.recipe,
        rotatable: f.rotatable ?? true,
        mirrorable: f.mirrorable ?? true,
        site: f.site,
        anchor: f.anchor,
        params: f.params,
        expand: f.expand,
        notes: f.notes,
      },
      prototypeFacts,
    )
    curatedCache[id] = def
  }
  return def
}

function paramsKey(name: string, params: Record<string, unknown>): string {
  const keys: string[] = []
  for (const [k] of pairs(params)) keys.push(k as string)
  keys.sort()
  let s = name
  for (const k of keys) {
    const v = params[k]
    s += `|${k}=${Array.isArray(v) ? (v as unknown[]).join(",") : tostring(v)}`
  }
  return s
}

/** A generated module (memoised by generator and parameters). */
export function generatedModule(name: GeneratorName, params: Record<string, unknown>): ModuleDef {
  const key = paramsKey(name, params)
  let def = generatedCache[key]
  if (def === undefined) {
    def = generate(prototypeFacts, name, params)
    generatedCache[key] = def
  }
  return def
}

/** A representative instance of every generator plus every curated module: the v1 catalog the validation lab runs. */
export interface CatalogEntry {
  name: string
  generator?: GeneratorName
  params?: Record<string, unknown>
  curated?: string
  /** Slow to validate (long craft cycles): tagged so test runs can filter them. */
  slow?: boolean
}

export const V1_CATALOG: CatalogEntry[] = [
  { name: "smelter iron 12", generator: "smelter-column", params: { recipe: "iron-plate", furnaces: 12 }, slow: true },
  // D42: with a buffer depot (blocked during validation: stampModule bars every slot).
  { name: "smelter copper 4 buffer", generator: "smelter-column", params: { recipe: "copper-plate", furnaces: 4, buffer: "iron-chest" }, slow: true },
  { name: "smelter stone-brick 4", generator: "smelter-column", params: { recipe: "stone-brick", furnaces: 4 }, slow: true },
  { name: "mining iron 4x2 electric", generator: "mining-outpost", params: { resource: "iron-ore", rows: 4, sides: 2 } },
  { name: "mining coal 3x2 burner", generator: "mining-outpost", params: { resource: "coal", rows: 3, sides: 2, drill: "burner-mining-drill" } },
  { name: "steam 2 boilers", generator: "steam-block", params: { boilers: 2 } },
  // B184: the inland variant takes its water by pipe (an infinity pipe in the lab).
  { name: "steam 2 boilers inland", generator: "steam-block", params: { boilers: 2, water: "pipe" } },
  { name: "assembler-row gear 4", generator: "assembler-row", params: { recipe: "iron-gear-wheel", count: 4 } },
  // D51 / B14: buffer heads (validation bars them).
  { name: "assembler-row gear 4 buffer", generator: "assembler-row", params: { recipe: "iron-gear-wheel", count: 4, buffer: "iron-chest" } },
  { name: "circuit-block 1 buffer", generator: "circuit-block", params: { units: 1, buffer: "iron-chest" } },
  { name: "assembler-row cable 2", generator: "assembler-row", params: { recipe: "copper-cable", count: 2 } },
  { name: "assembler-row belt 2", generator: "assembler-row", params: { recipe: "transport-belt", count: 2 } },
  { name: "red-line 2", generator: "red-line", params: { units: 2 }, slow: true },
  { name: "circuit-block 1", generator: "circuit-block", params: { units: 1 } },
  // B205 (user, 2026-11-12): medium poles once researched.
  { name: "circuit-block 1 medium poles", generator: "circuit-block", params: { units: 1, pole: "medium-electric-pole" } },
  { name: "mining iron 4x2 medium poles", generator: "mining-outpost", params: { resource: "iron-ore", rows: 4, sides: 2, pole: "medium-electric-pole" } },
  { name: "lab-array 4", generator: "lab-array", params: { labs: 4, packs: ["automation-science-pack", "logistic-science-pack"] }, slow: true },
  { name: "curated red-tile-ramqvist", curated: "red-tile-ramqvist", slow: true },
  { name: "curated green-line-hellpet", curated: "green-line-hellpet", slow: true },
  { name: "curated mall-polse", curated: "mall-polse", slow: true },
  // M7b: refineries under chemical plants (crude and water from infinity pipes in the lab).
  { name: "fluid-chain plastic 2/2", generator: "fluid-chain", params: { recipe: "plastic-bar", chemPlants: 2, refineries: 2 } },
  { name: "fluid-chain sulfur 1/1", generator: "fluid-chain", params: { recipe: "sulfur", chemPlants: 1, refineries: 1 } },
  // M7d.3: chemistry rows fed by pipe (petroleum, water, sulfuric acid from infinity pipes; acid leaves by pipe).
  { name: "chem-row plastic 2", generator: "chem-row", params: { recipe: "plastic-bar", chemPlants: 2 } },
  // m7-b222 (user, 2026-11-14): a plastic stock row's buffer head.
  { name: "chem-row plastic 2 buffer", generator: "chem-row", params: { recipe: "plastic-bar", chemPlants: 2, buffer: "iron-chest" } },
  { name: "chem-row sulfur 2", generator: "chem-row", params: { recipe: "sulfur", chemPlants: 2 } },
  { name: "chem-row sulfuric-acid 2", generator: "chem-row", params: { recipe: "sulfuric-acid", chemPlants: 2 } },
  { name: "chem-row battery 2", generator: "chem-row", params: { recipe: "battery", chemPlants: 2 }, slow: true },
  { name: "assembler-row electric-engine 2 lubricant", generator: "assembler-row", params: { recipe: "electric-engine-unit", count: 2 }, slow: true },
  // M7c: three-ingredient rows (assembler 2; the third ingredient on its own belt).
  { name: "assembler-row engine 2", generator: "assembler-row", params: { recipe: "engine-unit", count: 2, machine: "assembling-machine-2" }, slow: true },
  { name: "lab-array 4 blue", generator: "lab-array", params: { labs: 4, packs: ["automation-science-pack", "logistic-science-pack", "chemical-science-pack"] }, slow: true },
  { name: "assembler-row advanced-circuit 2", generator: "assembler-row", params: { recipe: "advanced-circuit", count: 2, machine: "assembling-machine-2" } },
  // M7d.5: four ingredients (the two used most on row 7's lanes).
  // B344: four machines; with two, a 27 s craft makes the 5-min measurement a matter of where the crafts fall (the
  // head-fed row measured 89%, its tail-fed twin 96%; both 104% at four).
  { name: "assembler-row flying-robot-frame 4", generator: "assembler-row", params: { recipe: "flying-robot-frame", count: 4, machine: "assembling-machine-2" }, slow: true },
  // M7d.5: self-contained cells. The robot cell is validated without the roboport (the lab measures its chests; a
  // roboport would move robots out of them); the roboport variant is covered by the pure generator test.
  { name: "circuit-block advanced 1", generator: "circuit-block", params: { recipe: "advanced-circuit", units: 1, machine: "assembling-machine-2" } },
  { name: "engine-cell 2", generator: "engine-cell", params: { count: 2, machine: "assembling-machine-2" }, slow: true },
  { name: "robot-cell 2", generator: "robot-cell", params: { count: 2, machine: "assembling-machine-1" }, slow: true },
]

export function catalogModule(entry: CatalogEntry): ModuleDef {
  if (entry.curated !== undefined) return curatedModule(entry.curated)
  return generatedModule(entry.generator!, entry.params ?? {})
}
