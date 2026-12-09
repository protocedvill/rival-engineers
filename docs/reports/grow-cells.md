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
