#!/usr/bin/env node
import { spawn } from "node:child_process"
import { mkdirSync } from "node:fs"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { build, buildDir, findLua, luaInvocation, requireBuild, root, upToDate } from "./unit-lib.mjs"

const { values } = parseArgs({
  options: {
    seed: { type: "string" },
    directory: { type: "string" },
    output: { type: "string", short: "o" },
    "no-build": { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
})
if (values.help) {
  console.log("npm run arena:map -- [--seed N] [--directory DIR] [--no-build] [-o REPORT.md]")
  process.exit(0)
}
if (values.seed !== undefined && (!/^\d+$/.test(values.seed) || Number(values.seed) > 0xffffffff)) {
  throw new Error("--seed must be an unsigned 32-bit integer")
}

function run(cmd, args, options) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(cmd, args, { ...options, stdio: "inherit" })
    child.on("error", reject)
    child.on("exit", (code, signal) => code === 0 ? resolveRun() : reject(new Error(`${cmd} exited with ${signal ?? code}`)))
  })
}

const out = resolve(values.directory ?? join(root, "out", "arena-map"))
mkdirSync(out, { recursive: true })
const unit = buildDir()
if (values["no-build"]) requireBuild(unit)
else if (!upToDate(unit)) build(unit)
const replay = luaInvocation(findLua(), unit, "arena-map-run.lua", {
  ARENA_MAP_OUT: out,
  ARENA_MAP_SEED: values.seed ?? "",
  REPLAY_DUMP_DIR: join(out, "failures"),
})
await run(replay.cmd, replay.args, replay.options)
const report = resolve(values.output ?? join(out, "arena-map.md"))
await run("python3", [join(root, "tools", "arena-map-render.py"), out, "-o", report], { cwd: root })
