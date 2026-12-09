// T1: loading design captures (`design_debug(name, "dump:<file>")`, factory.ts) for replay in plain Lua with the vanilla
// facts and generators. Shared by design-replay.test.ts and the planning-efficiency arena (arena.test.ts).
import { generate, GeneratorName } from "../src/modules/generators"
import { ModuleDef } from "../src/modules/types"
import { DesignContext, DesignTarget, MakeModule } from "../src/strategy/design"
import { vanillaFacts as F, vanillaResources } from "./vanilla-facts"

declare const os: { getenv(this: void, name: string): string | undefined }
declare function loadfile(this: void, path: string): ((this: void) => unknown) | undefined

export interface Capture {
  ctx: Partial<DesignContext>
  target: DesignTarget
  curated: Record<string, ModuleDef>
}

/** Loads a capture: an absolute path, else a name under mod/unit/fixtures/ (without `.lua`). */
export function loadCapture(path: string): Capture {
  const full = string.sub(path, 1, 1) === "/" ? path : `${os.getenv("UNIT_SRC") ?? "../unit"}/fixtures/${path}.lua`
  const chunk = loadfile(full)
  if (chunk === undefined) error(`design capture ${full} not found`)
  return chunk() as Capture
}

/** The design context of a capture: its data plus the vanilla facts and generators (curated modules from the capture). */
export function captureContext(c: Capture): DesignContext {
  // Captures from before the mall was exported: replay without the mall.
  if (c.target.mall !== undefined && c.curated[c.target.mall.id] === undefined) {
    print(`(capture has no ${c.target.mall.id}: replayed without the mall)`)
    c.target.mall = undefined
  }
  const make: MakeModule = (gen, params) => (gen === "curated" ? c.curated[params.id as string] : (generate(F, gen as GeneratorName, params) as ModuleDef))
  return { ...(c.ctx as DesignContext), facts: F, make }
}

export function freshContext(c: Capture): DesignContext {
  // Arena round 2: an allowlist. The capture supplies technology and configuration; the map supplies none of the design
  // state (a blocklist leaked the capture's lab counts into "fresh" designs).
  const {
    facts, make, researched, enabled, plannable, policy, tiers, packs, researchUnitTime, pole, fluidParts,
    buffer, bufferRows, robotHub, fuel, assembler, assemblers, furnace, electricDrill, burnerDrill, lab, boiler,
    engine, rowInputs, fluidSource, refinery, chemPlant, pumpjack, pumpedFluid, advancedOil, oilComplexOutputs,
    curated, maxSmelters, minTopUp, sharing,
  } = captureContext(c)
  return {
    facts, make, researched, enabled, plannable, policy, tiers, packs, researchUnitTime, pole, fluidParts,
    buffer, bufferRows, robotHub, fuel, assembler, assemblers, furnace, electricDrill, burnerDrill, lab, boiler,
    engine, rowInputs, fluidSource, refinery, chemPlant, pumpjack, pumpedFluid, advancedOil, oilComplexOutputs,
    curated, maxSmelters, minTopUp, resources: vanillaResources,
    sharing: sharing !== undefined ? { keep: {}, spare: {} } : undefined,
  }
}
