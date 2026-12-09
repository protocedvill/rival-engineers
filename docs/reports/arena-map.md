# Planning arena map

Run `npm run arena:map` from the repository root. Use `-- --seed N` to change the synthetic terrain, `-- --no-build`
to reuse a T1 build, or `-- -o path/to/report.md` to write this report elsewhere. The command uses plain Lua, Python
with Matplotlib, and ffmpeg. To re-render the existing dumps, run `python3 tools/arena-map-render.py out/arena-map`.

The video is `out/arena-map/arena-map.mp4`. The eight stage snapshots are held for three seconds each, with a fixed map extent.
The JSON layouts and PNGs are `step-N.json` and `step-N.png` beside the video. `summary.json` has every goal's result,
reason, and available planner metrics.

## Model

This run uses synthetic seed **3333** and technology and mall data from `arena/b376-s3333-min840`. The checkout base at render time was `664c95b3528c3e804b8478034fe862dcf0d17e4f`.
It follows the arena's stage targets, stock activation and scheduled iron, coal and copper events. Each step runs the real design
and diff over the adopted physical layout and its logical graph. The tool uses dependency-layer and stock grouping from
the first stage, runs each goal once in emitted order and exposes the entire synthetic region to the planner. It adopts
successful plans and growth immediately. Failed or blocked goals contribute no planned structures. Later stages can ask
for their missing pieces again.

The depletion events clear the selected mine's synthetic deposit and remove its exhausted mines and dependent routes before
redesign. The coal event reduces the selected provider's capacity in the design context. Resource amounts are static
between events. Built lab counts, oil capacities and transport assignments come from the adopted layout. The capture's
crew handcrafting and depot withdrawals are cleared. The tool models footprints, mine sites, belts, pipes,
undergrounds, splitters and electric pole placement.
The game supplies its own goal queue and ordering, scouting, research, build time, crew jobs, construction materials,
and runtime recovery. The video measures plan adoption, with no throughput or construction simulation.

## Stage results

Counts describe the accumulated layout. Route tiles count occupied inter-module tiles. Underground pairs count
inter-module belt and pipe pairs. Pole counts include poles inside modules. A blocked goal has an unbuilt dependency
or missing synthetic site. A failed goal gives the planner's placement, route, growth or adoption reason.

| Step | Stage | Event | Built | Failed | Blocked | Modules | New modules | Routes | Route tiles | Underground pairs | Poles |
|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 0 | 1 | Stage design | 4 | 0 | 0 | 9 | 9 | 10 | 350 | 12 | 111 |
| 1 | 2 | Stage design | 2 | 4 | 0 | 11 | 2 | 16 | 616 | 24 | 131 |
| 2 | 2 | iron-ore depleted (iron-ore>iron-plate*>mall, 1164 ore tiles) | 1 | 3 | 0 | 11 | 1 | 16 | 676 | 24 | 138 |
| 3 | 3 | Stage design | 10 | 7 | 1 | 25 | 14 | 40 | 1333 | 97 | 239 |
| 4 | 3 | coal capacity ×0.5 (coal>power) | 0 | 6 | 1 | 25 | 0 | 40 | 1333 | 97 | 239 |
| 5 | 4 | Stage design | 7 | 7 | 1 | 33 | 8 | 57 | 2551 | 157 | 347 |
| 6 | 4 | copper-ore depleted (copper-ore>copper-plate*>mall, 953 ore tiles) | 2 | 6 | 1 | 33 | 1 | 58 | 2712 | 155 | 351 |
| 7 | 4 | Stage design | 0 | 6 | 1 | 33 | 0 | 58 | 2712 | 155 | 351 |

Across eight steps, 26 goals were adopted, 39 failed and 5 were blocked. New mines on the second iron and copper deposits replaced the depleted mines.
The last layout has 33 modules, 58 routes, 2,712 occupied route tiles, 155 underground pairs and 351 poles.
The chemical-science pack row shared the failed parts goal and was never adopted.

## What the planner hit

- **Circuit fan-out in the first blue-science step.** The built circuit provider `n28` exits east. Its four-piece trunk
  begins with a belt that turns north, then an underground entrance and exit, then a terminal belt. The tap search
  needs a straight belt with a next piece in front, so neither requested circuit branch got a start. The two legs
  reported zero expansions even after four consumer re-placements in a 1,399,194-work-unit plan. The parts goal
  rolled back and the robot goal lost its electric-engine dependency. See `step-3.json` and
  `out/arena-map/failures/step-3-goal-11/summary.txt`. This is the same no-start symptom documented in B246. The offline run
  does not apply the live failure rules that can select a new provider.
- **Steam growth ran into the coal site.** The first two attempts met the footprint of coal outpost `n2` at
  `(-94, 61)`. From step 3, the farther extension hit coal at `(-110, 61)`, a tile holding 389 units on this map.
  A second steam module was adopted in step 3. See `step-1.json` and `step-3.json`.
- **Lab growth exhausted the available units.** The diff asked the existing 12-lab array to reach 34 labs and
  returned no usable expansion. The same condition motivates the parallel-lab recovery in B283. This run reports
  the raw growth goal and retains the existing footprint. See `step-1.json` and later step dumps.

## Failures

- Step 1, `grow labs` (failed). no expansion unit for 12 → 34. See `out/arena-map/step-1.json`.
- Step 1, `grow iron-ore>iron-plate*>mall` (failed). no expansion unit for 2.0 → 5.6652254464286. See `out/arena-map/step-1.json`.
- Step 1, `grow copper-ore>copper-plate*>mall` (failed). no expansion unit for 1.0 → 1.6067901785714. See `out/arena-map/step-1.json`.
- Step 1, `grow power` (failed). occupied at -94.0,61.0. See `out/arena-map/step-1.json`.
- Step 2, `grow labs` (failed). no expansion unit for 12 → 34. See `out/arena-map/step-2.json`.
- Step 2, `grow copper-ore>copper-plate*>mall` (failed). no expansion unit for 1.0 → 1.6067901785714. See `out/arena-map/step-2.json`.
- Step 2, `grow power` (failed). occupied at -94.0,61.0. See `out/arena-map/step-2.json`.
- Step 3, `production#1@parts` (failed). electronic-circuit*>stock:construction-robot=>electric-engine-unit>stock:construction-robot.in-electronic-circuit: no start; electronic-circuit*>stock:construction-robot=>stock:storage-chest.in-electronic-circuit: no start. See `out/arena-map/failures/step-3-goal-11/summary.txt`.
- Step 3, `production#1@robot` (blocked). unbuilt endpoints: electric-engine-unit>stock:construction-robot. See `out/arena-map/step-3.json`.
- Step 3, `grow labs` (failed). no expansion unit for 12 → 34. See `out/arena-map/step-3.json`.
- Step 3, `grow iron-plate*>mall` (failed). no expansion unit for 7.5 → 7.8485587797619. See `out/arena-map/step-3.json`.
- Step 3, `grow iron-ore>iron-plate*>mall` (failed). no expansion unit for 6.0 → 7.8485587797619. See `out/arena-map/step-3.json`.
- Step 3, `grow copper-ore>copper-plate*>mall` (failed). no expansion unit for 1.0 → 4.6040124007937. See `out/arena-map/step-3.json`.
- Step 3, `grow power` (failed). ore at -110.0,61.0. See `out/arena-map/step-3.json`.
- Step 3, `grow coal*>iron-plate*>mall` (failed). no expansion unit for 1.0 → 1.613585125. See `out/arena-map/step-3.json`.
- Step 4, `production#1@parts` (failed). electronic-circuit*>stock:construction-robot=>electric-engine-unit>stock:construction-robot.in-electronic-circuit: no start; electronic-circuit*>stock:construction-robot=>stock:storage-chest.in-electronic-circuit: no start. See `out/arena-map/failures/step-4-goal-1/summary.txt`.
- Step 4, `production#1@robot` (blocked). unbuilt endpoints: electric-engine-unit>stock:construction-robot. See `out/arena-map/step-4.json`.
- Step 4, `grow labs` (failed). no expansion unit for 12 → 34. See `out/arena-map/step-4.json`.
- Step 4, `grow iron-plate*>mall` (failed). no expansion unit for 7.5 → 7.8485587797619. See `out/arena-map/step-4.json`.
- Step 4, `grow copper-ore>copper-plate*>mall` (failed). no expansion unit for 1.0 → 4.6040124007937. See `out/arena-map/step-4.json`.
- Step 4, `grow power` (failed). ore at -110.0,61.0. See `out/arena-map/step-4.json`.
- Step 4, `grow coal*>iron-plate*>mall` (failed). no expansion unit for 1.0 → 1.613585125. See `out/arena-map/step-4.json`.
- Step 5, `production#1@parts` (failed). electronic-circuit*>stock:construction-robot=>electric-engine-unit>stock:construction-robot.in-electronic-circuit: no start; electronic-circuit*>stock:construction-robot=>stock:storage-chest.in-electronic-circuit: no start. See `out/arena-map/failures/step-5-goal-8/summary.txt`.
- Step 5, `production#1@robot` (blocked). unbuilt endpoints: electric-engine-unit>stock:construction-robot. See `out/arena-map/step-5.json`.
- Step 5, `grow labs` (failed). no expansion unit for 12 → 34. See `out/arena-map/step-5.json`.
- Step 5, `grow iron-ore>iron-plate*>steel-plate*>stock:construction-robot` (failed). no expansion unit for 4.0 → 6.1. See `out/arena-map/step-5.json`.
- Step 5, `grow copper-ore>copper-plate*>mall` (failed). no expansion unit for 1.0 → 4.8790124007937. See `out/arena-map/step-5.json`.
- Step 5, `grow power` (failed). ore at -110.0,61.0. See `out/arena-map/step-5.json`.
- Step 5, `grow power#2` (failed). ore at -61.0,38.0. See `out/arena-map/step-5.json`.
- Step 5, `grow coal*>iron-plate*>mall` (failed). no expansion unit for 1.0 → 1.3158. See `out/arena-map/step-5.json`.
- Step 6, `production#1@parts` (failed). electronic-circuit*>stock:construction-robot=>electric-engine-unit>stock:construction-robot.in-electronic-circuit: no start; electronic-circuit*>stock:construction-robot=>stock:storage-chest.in-electronic-circuit: no start. See `out/arena-map/failures/step-6-goal-2/summary.txt`.
- Step 6, `production#1@robot` (blocked). unbuilt endpoints: electric-engine-unit>stock:construction-robot. See `out/arena-map/step-6.json`.
- Step 6, `grow labs` (failed). no expansion unit for 12 → 34. See `out/arena-map/step-6.json`.
- Step 6, `grow iron-ore>iron-plate*>steel-plate*>stock:construction-robot` (failed). no expansion unit for 4.0 → 6.1. See `out/arena-map/step-6.json`.
- Step 6, `grow power` (failed). ore at -110.0,61.0. See `out/arena-map/step-6.json`.
- Step 6, `grow power#2` (failed). ore at -61.0,38.0. See `out/arena-map/step-6.json`.
- Step 6, `grow coal*>iron-plate*>mall` (failed). no expansion unit for 1.0 → 1.378185125. See `out/arena-map/step-6.json`.
- Step 7, `production#1@parts` (failed). electronic-circuit*>stock:construction-robot=>electric-engine-unit>stock:construction-robot.in-electronic-circuit: no start; electronic-circuit*>stock:construction-robot=>stock:storage-chest.in-electronic-circuit: no start. See `out/arena-map/failures/step-7-goal-1/summary.txt`.
- Step 7, `production#1@robot` (blocked). unbuilt endpoints: electric-engine-unit>stock:construction-robot. See `out/arena-map/step-7.json`.
- Step 7, `grow labs` (failed). no expansion unit for 12 → 34. See `out/arena-map/step-7.json`.
- Step 7, `grow iron-ore>iron-plate*>steel-plate*>stock:construction-robot` (failed). no expansion unit for 4.0 → 6.1. See `out/arena-map/step-7.json`.
- Step 7, `grow power` (failed). ore at -110.0,61.0. See `out/arena-map/step-7.json`.
- Step 7, `grow power#2` (failed). ore at -61.0,38.0. See `out/arena-map/step-7.json`.
- Step 7, `grow coal*>iron-plate*>mall` (failed). no expansion unit for 1.0 → 1.378185125. See `out/arena-map/step-7.json`.

## Magic numbers for the user

| Input | Value | Rationale | Setting |
|---|---|---|---|
| Seed and extent | 3333, 512 × 512 tiles | Repeatable fixture with room around the hub | Seed is a command option |
| Solid deposits | Four near and four farther ellipses, radii 11–23 tiles, centres jittered ±5 tiles | Starting-scale resources and replacement sites | Fixture in `mod/unit/arena-map.ts` |
| Ore amounts | Approximately 200–920 units per tile, richer toward the centre | Starting-scale patch totals | Fixture in `mod/unit/arena-map.ts` |
| Oil | Three fields of six wells, 100–250% yield, centres jittered ±4 tiles | Route crude and allow multiple providers | Fixture in `mod/unit/arena-map.ts` |
| Lake | 138 tiles across, ellipse y radius 28 tiles, north shore at y = 62 ± 4 | Long shore for steam power and water feeds | Fixture in `mod/unit/arena-map.ts` |
| Planner batch | 100,000 work units, no total cap | Same batch as the plan replay runner | Tool constant |
| Video | 1600 × 900, 24 fps, three seconds per stage snapshot, 10-tile camera padding | Readable map and labels | Renderer constants |
| Encoding | CRF 18 for x264, 3 Mb/s for OpenH264, quality 3 for MPEG-4 fallback | Preserve thin route lines and text | Renderer constants |

## Verification

The seed-3333 run took about 12 minutes of planning in this workspace while the T1 suite ran alongside part of it.
The archived video was encoded with OpenH264. It is 1600 × 900 at 24 fps, with 576 frames over 24 seconds.
The eight JSON layouts reconcile with the summary and all eight 1600 × 900 PNGs open.

`npm run typecheck` passed. `npm run test:unit` passed all 73 files, including the seeded terrain and
depletion regressions. All verification used plain Lua and host-side tools.
