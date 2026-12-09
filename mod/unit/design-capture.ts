// T1: loading design captures (`design_debug(name, "dump:<file>")`, factory.ts) for replay in plain Lua with the vanilla
// facts and generators. Shared by design-replay.test.ts and the planning-efficiency arena (arena.test.ts).
import { generate, GeneratorName } from "../src/modules/generators"
import { ModuleDef } from "../src/modules/types"
import { DesignContext, DesignTarget, MakeModule } from "../src/strategy/design"
import { vanillaFacts as F } from "./vanilla-facts"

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

/** Context keys that describe the built base; the fresh variant drops them. */
const BASE_KEYS = [
  "builtGenerators", "providerCaps", "providerShort", "providerFeeds", "sharing", "powerCaps", "steamCaps", "noMerge",
  "cluster1Max", "retiring", "ownSite", "taps", "noFeed", "blockedSteam", "inlandPower", "plannable",
]

export function freshContext(c: Capture): DesignContext {
  const ctx = captureContext(c)
  const out: Record<string, unknown> = {}
  for (const [k, v] of pairs(ctx as unknown as Record<string, unknown>)) out[k as string] = v
  for (const k of BASE_KEYS) out[k] = undefined
  // Sharing is a planning capability. A new map has no retained connections or spare built capacity.
  if (ctx.sharing !== undefined) out.sharing = { keep: {}, spare: {} }
  return out as unknown as DesignContext
}
