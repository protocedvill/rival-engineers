import type { LuaEntity } from "factorio:runtime"
import { failJob } from "../jobs/board"
import { resetMember } from "../jobs/crew"
import * as RT from "../planner/runtime"
import * as GLC from "./goal-lifecycle"
import type { Ctx } from "./factory-state"
import { replanGhosts } from "./goal-build"

// Stalls (SPEC §3: no planner progress for stall-ticks). Before the bootstrap is done its own check runs.

export function checkStall(ctx: Ctx): void {
  const f = ctx.f
  const brain = ctx.faction.brain!
  // Research progress counts as progress (the plan is waiting on it).
  const units = ctx.force.research_progress + (ctx.force.current_research !== undefined ? 0 : 1)
  // An adopted plan counts too (the long plan that held an overdue stall has produced something). Planner work alone
  // does not: a replan loop works forever and places nothing (see `GLC.stallDecision` for the long-plan grace).
  const key = brain.steps * 1000 + math.floor(units * 100) + (f.adoptions ?? 0) * 1e9
  if (key !== f.progressSteps) {
    f.progressSteps = key
    f.progressTick = ctx.tick
    f.stallHold = undefined
    const last = brain.stalls[brain.stalls.length - 1]
    if (last !== undefined && last.recoveredTick === undefined && brain.done) last.recoveredTick = ctx.tick
    return
  }
  // Nothing left to do by design (final stage built, research goal done): idle, not stalled.
  if (f.idle) f.progressTick = ctx.tick
  if (!brain.done) return
  const running: string[] = []
  for (const g of f.goals) {
    if (g.status !== "planning" || g.plan === undefined) continue
    const phase = RT.getPlannerEntry(g.plan)?.phase
    if (phase === "scan" || phase === "plan") running.push(g.plan)
  }
  running.sort()
  const wasHeld = f.stallHold !== undefined
  const decision = GLC.stallDecision(ctx.tick - f.progressTick >= ctx.config.stallTicks, running, f.stallHold)
  f.stallHold = decision.hold
  if (decision.hold !== undefined && !wasHeld) log(`[rival-engineers] faction ${ctx.faction.name}: no progress for ${ctx.tick - f.progressTick} ticks; the stall waits for plan(s) ${decision.hold.join(", ")} to finish`)
  if (!decision.fire) return
  const goals: string[] = []
  for (const g of f.goals) if (g.status === "planning" || g.status === "building") goals.push(`${g.id} ${g.kind} ${g.status} (placed ${g.placed})`)
  // B256: Lua's `or` keeps "" (truthy): pick the fallbacks by length (bench17 logged "factory: ; waiting: ").
  const waits = f.waiting.length > 0 ? f.waiting.join("; ") : brain.waiting.length > 0 ? brain.waiting.join("; ") : "-"
  const reason = `factory: ${goals.length > 0 ? goals.join(", ") : "no active goal"}; waiting: ${waits}`
  brain.stalls.push({ tick: ctx.tick, idleFor: ctx.tick - f.progressTick, reason, goal: goals[0] })
  log(`[rival-engineers] faction ${ctx.faction.name}: STALL at tick ${ctx.tick}: ${reason}`)
  recover(ctx)
  f.progressTick = ctx.tick
  f.stallHold = undefined
}

/** Recovery: drop the crew's current work and every non-build job, and re-plan place jobs for leftover ghosts. */
function recover(ctx: Ctx): void {
  const faction = ctx.faction
  for (const id of faction.crew) {
    const m = storage.crew[id]
    if (!m.dead) resetMember(faction, m, ctx.tick)
  }
  for (const id of [...faction.board.active]) {
    const j = faction.board.jobs[id]
    if (j.payload.kind !== "place") failJob(faction.board, id, "replan", ctx.tick)
  }
  ctx.f.jobKeys = {}
  faction.brain!.jobKeys = {}
  for (const g of ctx.f.goals) {
    if (g.status !== "building") continue
    const entry = g.plan !== undefined ? RT.getPlannerEntry(g.plan) : undefined
    const b = entry?.build
    if (b === undefined) continue
    const left: LuaEntity[] = []
    for (const gh of b.ghosts ?? []) if (gh.valid) left.push(gh)
    if (left.length > 0) replanGhosts(ctx, g, b, left, entry!.job?.layout ?? ctx.f.layout)
  }
  faction.brain!.replans++
}
