#!/usr/bin/env node
// Planning-efficiency arena (mod/unit/arena.test.ts): replays blue-era design captures in plain Lua and scores the
// designs' complexity. `npm run arena` writes out/arena/score.json and prints the table (with totals against
// out/arena/baseline.json when present); `npm run arena -- --baseline` also stores this score as the new baseline.
// Other arguments go to the T1 runner (e.g. --no-build).
import { spawnSync } from "node:child_process"
import { copyFileSync, mkdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const args = process.argv.slice(2)
const baseline = args.includes("--baseline")
const pass = args.filter((a) => a !== "--baseline")
mkdirSync(join(root, "out", "arena"), { recursive: true })
const score = join(root, "out", "arena", "score.json")
const r = spawnSync("node", [join(root, "tools", "run-unit-tests.mjs"), ...pass, "arena"], {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, ARENA_OUT: score, TEST_JOBS: "1" },
})
if (r.status === 0 && baseline) {
  copyFileSync(score, join(root, "out", "arena", "baseline.json"))
  console.log("arena: baseline stored (out/arena/baseline.json)")
}
process.exit(r.status ?? 1)
