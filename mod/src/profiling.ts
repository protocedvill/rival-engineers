import { LuaProfiler } from "factorio:runtime"

// Measurement only (no gameplay effect): when set, on_tick accumulates all AI time (brains, crew and
// controllers) into `total`. Kept in its own module so tick.ts and telemetry.ts don't require each other.

export let aiProfiler: { total: LuaProfiler; tick: LuaProfiler } | undefined

export function setAiProfiler(total: LuaProfiler | undefined): void {
  aiProfiler = total ? { total, tick: helpers.create_profiler(true) } : undefined
}

/** The on_tick subsystems timed one by one (soaks: `[re-profile]` lines, `tools/harness/soak.py` sums them). */
export const PROFILE_PARTS = ["brain", "factory", "factory-meter", "planner", "terrain", "crew", "controller", "telemetry", "review", "planner.scan", "planner.view", "planner.step"]

/** B249: sub-parts of `planner` (also counted in it): terrain rescans, the claim view's construction, the plan step. */
export const PART_PLANNER_SCAN = 9
export const PART_PLANNER_VIEW = 10
export const PART_PLANNER_STEP = 11

/** Starts sub-part `part`'s profiler (measurement only); returns false when not profiling. */
export function partStart(part: number): boolean {
  const parts = partProfilers
  if (parts === undefined) return false
  parts[part].restart()
  return true
}

/** Stops sub-part `part`'s profiler. */
export function partStop(part: number): void {
  partProfilers?.[part].stop()
}

/** Per-subsystem time since the last telemetry write, by `PROFILE_PARTS` index; undefined: not profiling. */
export let partProfilers: LuaProfiler[] | undefined

export function setPartProfilers(parts: LuaProfiler[] | undefined): void {
  partProfilers = parts
}
