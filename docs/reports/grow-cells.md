# Growable engine cells and chemistry rows

Branch `grow-cells-fixes`, based on `5c5960d28b3f`. The results below are for the uncommitted working tree. The baseline arena used the clean base commit.

| Review finding | Verified cause and change | Regression | What a soak should check |
| --- | --- | --- | --- |
| 1. Fluid route metadata | The 04ceda4 probe sent petroleum gas through the belt router after the gas port moved three tiles. The branch already uses `rerouteConnection` to recover fluid type, extent, underground reach and pump-pole settings, and includes old pump poles in the pickup diff. | T1 `grow`, “growth crossing: a built foreign pipe can be rerouted,” checks the same endpoints, fluid type and routing limits after a crossing route is rebuilt. | When a crossing pipe or a legacy feed is rerouted, verify that its old pump poles are accounted for, replacement pumps have power, and the consumer resumes flow. |
| 2. Fluid safety | Growth formerly bypassed the fresh-placement rim and port checks. It also kept a heavy-oil run that grew from 319 to 323 against an extent of 320. The proposed growth uses the shared rim and port checks and remeasures affected joined segments, including kept routes that touch the new rim. Unsafe plans return the base layout and an empty build diff. | T1 `grow`, “fluid growth” cases. The regressions cover different-fluid adjacency, an in-limit extension, an overlong kept endpoint route, and a same-fluid line that joins through the new rim. | Grow a supplied row by a live manifold. Check that the inserted plant fills from the correct lines, existing consumers keep flowing, and refused extensions leave the current network and job board intact. |
| 3. D82 upgrade cache | A grown yellow-belt plastic row and a grown red-belt plastic row shared an ID. A yellow-first lookup returned a yellow-belt definition for the red row. The cache now uses the regeneration parameters, stored geometry, available upgrade pairs and prototype facts. Cell generators persist their actual entity parameters and recover missing legacy parameters from stored entities. Upgrade plans validate the swaps against the current definition before adoption. | T1 `upgrade`, “D82 caches grown chem-row upgrades by their regeneration inputs in either lookup order.” Yellow and red rows each keep their own belts and swap only their inserters. | Observe upgrades across belt and inserter tiers after growth and after a reload. Compare port locations, swap prototypes, flow and measured rates. |
| 4. Buried ports | Forced lubricant head growth shifted both west pipe ports inside the footprint. The branch’s outside-tile guard checks pipe and belt ports. Chem rows are now tail-only, including stored tail-fed rows. | T1 `growth-ports` checks grown ports and their outside tiles. `growth-geometry` compares generated and grown modules across orientations. | If a chem row’s tail is blocked, verify refusal or a fresh site with a viable hookup. |
| 5. D97 / B344 head feeds | The review saw engine feed ports shift 16 tiles per unit and a plastic-row growth produce three pickups and 14 additions. New engine cells feed their separate plate belts from the west. New chem rows bring all belt and pipe feeds to the west. The `/head-fed` variant and stored `headFed` parameter identify the new geometry. | T1 `growth-ports` checks positions and directions for both generators, including buffered rows, dual fluid feeds and fluid output. `growth-geometry` checks that growth matches a larger fresh module in both layout versions. | On seed 3333, compare against six engine cells at 15 h and 0.1–0.2 engines/s each. Track successful growth, parallel copies, route pickups and delivered throughput. Check both plate belts and chemical feed lanes at the newly added machines. |
| 6. Pre-04ceda4 saves | The stored canonical engine and chem definitions had no `expand`. On the first factory design after resuming, matching cells recover tail-fed growth and soft claims. The comparison covers footprint, entities and recipes, and port IDs, positions, directions and items. A changed layout advances its revision. The factory reconsiders stale short marks for restored cells with room to grow, while respecting recorded sealing, no-tap and growth failures. | T1 `grow`, “legacy engine cells and chem rows regain growth only when their stored geometry matches.” It covers a buffered engine, a rotated chem row with nondefault belts, mismatched recipes and ports, restored claims and repeat adoption. | Resume a pre-04ceda4 save at the same mod version, then repeat with a configuration change. Check that matched tail-fed cells grow from their existing positions, mismatched cells keep their stored geometry, and occupied growth ground is still respected. |

## Validation

- The build counts 183 main-chunk locals in `factory.lua`. Goal selection and holds use the existing order.
- Targeted Factorio 2.0.77 lab, sulfuric acid (two solid inputs, water input and acid output). The legacy baseline delivered 12.4691 of 12.6 acid/s (99.0%). An initial head layout with unequal belt paths reached 11.1111/s (88.2%). The shared two-input head delivered 12.7778/s (101.4%) and passed the existing 90% threshold.
- On the fresh seed-3333 840-minute arena capture, chemistry templates grew from 180 to 220 entities and the engine template from 297 to 299. Other generator totals and the chosen production sizes match the baseline. These counts describe the larger fixed heads. Measuring avoided work from stationary production routes needs a soak or a replay of live growth.
- Targeted Factorio 2.0.77 lab, buffered plastic. The head-fed row delivered 2.4 of 2.4 bars/s (100%).
- The arena held all three requested scores. The larger heads add 212 module entities across the six fresh designs. The simulation places 20 more entities and still finishes at 26 modules against a minimum of 26, with zero errors.
- `npm run test:unit` passed all 73 files on the final sources. `npm run typecheck` and the standalone `npm run arena` passed. The sandbox reported `EPERM` for successful synchronous Node subprocesses. A temporary preload in `/tmp` accepted only those subprocesses with exit status zero.
- The targeted T2 labs ran one at a time. Full T2 and soak validation are outside these results.

| Arena score | Baseline | Updated |
| --- | ---: | ---: |
| Fresh `modulesAboveMinimum` | 0 | 0 |
| Fresh `minimumModules` | 120 | 120 |
| SIM final above minimum | 0 | 0 |
| Fresh module entities | 25,022 | 25,234 |
| SIM placed entities | 5,779 | 5,799 |

The T1 regressions were also run against the clean base in a temporary source tree. Temporary type declarations let the older generators accept the new test arguments, and a no-op shim exposed the absent compatibility entry point. The two fluid cases accepted unsafe growth, the first engine cell moved both plate ports, the cached red row received the wrong belts, and the compatibility case kept its missing expansion.

## Magic numbers for the user

| Name | Location | Value | Rationale | Setting |
| --- | --- | --- | --- | --- |
| None added | | | Layout coordinates implement the belt and pipe geometry. The 320-tile default pipeline extent is the existing Factorio mechanic for legacy routes. | |

## Follow-up review of 30a0d84

The review regressions ran against the clean combined-branch tip `e46814b3df28` and the fixes ran on the uncommitted tree based on that tip.

| Finding | Baseline evidence and correction |
| --- | --- |
| Growth diff and swaps | At `(100000, 20)`, the lubricant growth diff missed the pipe at `(100004.5, 20.5)`. A distant plastic row produced two swaps for one upgradable inserter. Growth, diffing, and D82 now share the lossless position key. T1 applies the growth diff to the old pieces and compares the result with the adopted layout. |
| Pipeline extent | The old check refused the heavy-oil segment at `321/320`, although it fit in 319 columns. The shared fluid geometry measures the maximum axis of each connected segment. T1 covers both the 319-column pass and an adjoining segment that grows to 321 columns and is refused. The search also accepts a 15-pipe bend within an eight-tile extent. [Factorio pipeline mechanics](https://wiki.factorio.com/Fluid_system#Pipelines) |
| Fluid contacts | A north-facing underground exit and an unindexed live neighbor at `(335, 29)` each let growth queue a heavy-oil pipe against another fluid. T1 covers facing and closed underground and pump sides, plus live unindexed plumbing. The runtime checks normal live fluid connections at the rim, where the layout alone cannot establish their fluid or extent. |
| Terminal pump | A 309-pipe upstream run inherited the destination manifold across the pump and growth refused it at `323/320`. The segment graph now connects only open faces and excludes both pump tiles. T1 keeps the upstream extent at 309 while the downstream manifold grows. |
| Legacy plan adoption | The first design check ran with an empty layout, then adoption installed a saved chem row with no expansion. Adoption now restores matching definitions and their soft reserves before publishing the candidate layout. T1 reproduces that ordering and checks the candidate revision and preserved geometry. |
| D82 cache | Looking up an engine cell with one changed assembler recipe first caused the valid cell to receive its cached miss. Every field is now encoded before it enters an array. T1 checks the two definitions in both lookup orders. |

### Magic numbers for the user

| Name | Location | Value | Rationale | Setting |
| --- | --- | --- | --- | --- |
| None added | | | Routing uses the pipeline extent directly. The former eight-tile margin belonged to the path-length calculation. | |

### Follow-up validation

The standalone arena matched the clean baseline on every deterministic score field. The B364 replay still places n188 at `(170, 56)` with the existing petroleum lane open.

| Arena score | Clean e46814b | Working tree |
| --- | ---: | ---: |
| Fresh modules above minimum | 0 | 0 |
| Fresh minimum modules | 120 | 120 |
| Fresh module entities | 25,234 | 25,234 |
| Fresh routes | 376 | 376 |
| SIM placed entities | 5,799 | 5,799 |
| SIM final modules / minimum / errors | 26 / 26 / 0 | 26 / 26 / 0 |

- The full `npm run test:unit` run passed all 73 files, including the captured planner replays. The focused review regressions failed on the clean baseline and passed on the fixed tree.
- The single targeted Factorio test, `npm test -- -j 1 "review2 plumbing"`, passed. The 12-pipe bend occupied 8 columns by 5 rows when rounded from the engine's collision-box bounds. The live probe confirmed normal connection directions for a plain pipe, an underground endpoint, and both pump faces.
- Typecheck passed. The Factorio build counted 183 main-chunk locals in `factory.lua` and 179 in `plan.lua`. The factory's goal order and persisted field names stayed the same.
- The pre-existing temporary Node preload restored subprocess output capture for this sandbox. T2 ran one shard at a time. Full T2 and soak results are outside this validation.
