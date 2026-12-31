# How `factory.ts` would be split (approved by the user, in-session 2026-12-30: "yes to all four"; built and merged into
`m7-wt` 2026-12-31)

`mod/src/strategy/factory.ts` is 4,502 lines, 4,044 once the repair code is out. It holds eleven separate jobs, and it is
at the limit of names one Lua file may have (185 of 200), which is why new code there must be imported in odd ways.

## The parts

Sizes are for the version without repair code. Each file only calls files above it in the table, so nothing loads in a
circle. This was checked by listing every call between the 90-odd functions, not by eye.

| File | Lines | What goes there |
|---|---|---|
| `factory-state.ts` | ~420 | what a goal and a faction's factory are (the types), and the small questions everybody asks: is a plan running, what is built, end this goal |
| `factory-design.ts` | ~310 | asking the design what the factory should look like now |
| `upkeep.ts` | ~80 | keeping burners and boilers fuelled |
| `goal-build.ts` | ~650 | seeing a build through: placing, blocked spots, reroutes, leftover ghosts, finishing |
| `goal-grow.ts` | ~550 | growths and upgrades, from start to roll-back |
| `goal-plan.ts` | ~960 | planning a goal: trying places, handling failures, taking the plan over |
| `remedies.ts` | ~300 | measuring, and what the reconciler does about what it finds |
| `goals.ts` | ~230 | which goal starts next |
| `small-factories.ts` | ~70 | the early chest-fed cells and the radar |
| `stalls.ts` | ~70 | noticing that nothing moves any more |
| `factory-debug.ts` | ~130 | probes for tests and debugging |
| `factory.ts` | ~200 | start-up, the regular think step, test hooks |

Six functions move to a different job than the one they stand next to today, or the files would need each other:
`canMakeEntity` to the design, `clearObstacles`, `retireTemp`, `powerEdges` and `claimModuleFields` to the build, `growNode`
to the remedies.

`goal-plan.ts` stays large because of two functions: `updatePlanning` (397 lines) and `adoptPlan` (232). Cutting those up
changes code instead of moving it, so it would be a second step with its own review.

## How

1. Only after the open branches that change `factory.ts` are merged or dropped: repairs out, pole swap, lab lanes,
   split-held. Each would otherwise have to be redone by hand. `proto/biters` and the performance branch also touch it;
   they take the split over when they next update.
2. Move text only: no renamed functions, no changed lines but imports. The check is that the moved lines, sorted, are
   the same as before.
3. The 28 files that import from `factory.ts` import from the new files directly. No forwarding file is left behind.
4. All tests, then one game replayed from the start on the old and the new build: the logs must be the same line for
   line, as nothing may change in play.

## Not proposed

`design.ts` (3,790 lines) and `plan.ts` (2,684) are also large, but each does one job. They are left alone here.

## As built (2026-12-31)

The twelve files are as in the table, with what was added since (growths under way, B648/B650) placed by the same rule: the
"is the planner busy" questions in `factory-state.ts`, what an upgrade would give in `factory-design.ts`, going on with a
growth in `remedies.ts`. Every line is the old one apart from imports, the word `export`, section rulers and one opening
comment per file. No file loads in a circle. The most names in one file were 191 in `factory.ts`; none of the twelve is near the limit now.

Checked: T1 95/95, T2 453/453, and random map 8646103 played from the start for 5 game hours on both builds: all 1,458 log lines
of the mod are the same (`split31` against `full31-rand`; file names, line numbers and timings left out).

Afterwards the re-exports that only saved names in `factory.ts` went too (user, in-session 2026-12-31): T1 95/95, T2 453/453, and the
same map played again for 5 game hours line for line the same (`direct31`). Two stay, for `plan.ts` and `bootstrap.ts`, which are
close to the limit themselves (188 and 189 of 200).
