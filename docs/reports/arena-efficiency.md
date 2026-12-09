# Arena efficiency

The planner allocates parallel capacity to the item that needs it and adds steam blocks to the existing power pool. Ore columns use a researched faster internal belt when a yellow lane cannot serve the assigned demand. The stage target, mall and robot stock requests drive the same recipe walk.

The final policy-matched fresh designs use **150 production modules instead of 376** and **17 duplicates instead of 243**. They need **40 mines instead of 93**, and their module entity estimate falls from **42,074 to 30,469**. All 12 capture replays and eight simulation steps meet their planned lab-feed targets. No final design reported an error.

Existing saves see smaller benefits. Across the six base replays, the planner goes from 294 modules to 281, 159 duplicates to 148, and 919 routes to 870. The new-module count falls from 50 to 46, while new module entities rise from 4,471 to 4,581 and mine plans rise from 72 to 76. That is a retrofit cost regression. Seed 11 at 8 hours improves from 1,210 new entities to 852. Seed 3333 at 10, 12 and 14 hours each asks for more new pieces, and its 10-hour and 12-hour bases plan more new modules. The seed 3333 10-hour extra work includes a fresh iron column and ore feed, an engine cell and two crude fields. This pass meets the science and design-error gates, with the base retrofit cost still unresolved.

The baseline is the clean `arena-efficiency` checkout at `c234de8`. Four captures were present when the baseline was first stored. The seed 3333 captures at 12 and 14 hours arrived during validation and were replayed with the original and revised planner. The legacy seed 11 capture predates mall export and replays without a mall. The arena measures planned science reaching lab ports and reports the 10% design margin in its targets, so the stage 3 target is 33 red, 33 green and 11 blue packs per minute and stage 4 is 33 of each. The captures all use the stage 4 target. The simulation exercises both blue-era stages.

## Capture scores

The score files include the full item-by-item duplicate counts and pack rates. [Original baseline](../../out/arena/baseline-all.json), [policy-matched baseline](../../out/arena/baseline-sharing-all.json), [final score](../../out/arena/score.json).

**Original baseline.** The original fresh replay stripped provider sharing along with the references to the built base.

| Capture | Mode | Clusters | Modules | Duplicates | Mines | New modules | New entities | Entities | Routes | MW | Pack target |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| Legacy seed 11 | base | 2 | 33 | 20 | 23 | 13 | 1340 | 4677 | 86 | 28.8 | chemical-science-pack 31.5/33.0 |
| Legacy seed 11 | fresh | 2 | 42 | 29 | 42 | 88 | 6540 | 6540 | 84 | 25.2 | OK |
| Seed 11, 8 h | base | 5 | 50 | 26 | 8 | 11 | 1210 | 6559 | 168 | 50.4 | OK |
| Seed 11, 8 h | fresh | 3 | 166 | 142 | 183 | 370 | 23929 | 23929 | 360 | 34.2 | OK |
| Seed 11, 10 h | base | 5 | 54 | 30 | 9 | 11 | 1315 | 7387 | 175 | 55.8 | OK |
| Seed 11, 10 h | fresh | 3 | 166 | 142 | 183 | 370 | 23929 | 23929 | 360 | 34.2 | OK |
| Seed 3333, 10 h | base | 5 | 47 | 23 | 12 | 3 | 219 | 5843 | 153 | 54 | OK |
| Seed 3333, 10 h | fresh | 3 | 174 | 150 | 192 | 388 | 24977 | 24977 | 376 | 34.2 | OK |
| Seed 3333, 12 h | base | 5 | 55 | 30 | 10 | 5 | 178 | 6642 | 173 | 66.6 | OK |
| Seed 3333, 12 h | fresh | 3 | 174 | 150 | 192 | 388 | 24977 | 24977 | 376 | 34.2 | OK |
| Seed 3333, 14 h | base | 5 | 55 | 30 | 10 | 7 | 209 | 6607 | 164 | 75.6 | OK |
| Seed 3333, 14 h | fresh | 3 | 174 | 150 | 192 | 388 | 24977 | 24977 | 376 | 34.2 | OK |
| **Total** | base | 27 | 294 | 159 | 72 | 50 | 4471 | 37715 | 919 | 331.2 | 1 short |
| **Total** | fresh | 17 | 896 | 763 | 984 | 1992 | 129329 | 129329 | 1932 | 196.2 | 0 short |

**Baseline with captured sharing.** The original planner ran with the same sharing eligibility as the final fresh replay. Base rows are identical to the original baseline.

| Capture | Mode | Clusters | Modules | Duplicates | Mines | New modules | New entities | Entities | Routes | MW | Pack target |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| Legacy seed 11 | fresh | 2 | 26 | 13 | 8 | 38 | 3648 | 3648 | 56 | 25.2 | OK |
| Seed 11, 8 h | fresh | 5 | 70 | 46 | 17 | 110 | 7648 | 7648 | 179 | 34.2 | OK |
| Seed 11, 10 h | fresh | 5 | 70 | 46 | 17 | 110 | 7648 | 7648 | 179 | 34.2 | OK |
| Seed 3333, 10 h | fresh | 5 | 70 | 46 | 17 | 111 | 7710 | 7710 | 182 | 34.2 | OK |
| Seed 3333, 12 h | fresh | 5 | 70 | 46 | 17 | 111 | 7710 | 7710 | 182 | 34.2 | OK |
| Seed 3333, 14 h | fresh | 5 | 70 | 46 | 17 | 111 | 7710 | 7710 | 182 | 34.2 | OK |
| **Total** | fresh | 27 | 376 | 243 | 93 | 591 | 42074 | 42074 | 960 | 196.2 | 0 short |

**Final.** Each design uses one production walk. An existing save can still use several built lab arrays and several power blocks.

| Capture | Mode | Clusters | Modules | Duplicates | Mines | New modules | New entities | Entities | Routes | MW | Pack target |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| Legacy seed 11 | base | 1 | 34 | 21 | 20 | 11 | 1314 | 4664 | 83 | 25.2 | OK |
| Legacy seed 11 | fresh | 1 | 15 | 2 | 5 | 23 | 2992 | 2992 | 35 | 23.4 | OK |
| Seed 11, 8 h | base | 1 | 47 | 23 | 9 | 8 | 852 | 7389 | 157 | 39.6 | OK |
| Seed 11, 8 h | fresh | 1 | 27 | 3 | 7 | 56 | 5437 | 5437 | 108 | 32.4 | OK |
| Seed 11, 10 h | base | 1 | 51 | 27 | 9 | 9 | 1370 | 8320 | 166 | 43.2 | OK |
| Seed 11, 10 h | fresh | 1 | 27 | 3 | 7 | 57 | 5564 | 5564 | 111 | 32.4 | OK |
| Seed 3333, 10 h | base | 1 | 49 | 25 | 13 | 6 | 443 | 7345 | 153 | 39.6 | OK |
| Seed 3333, 10 h | fresh | 1 | 27 | 3 | 7 | 56 | 5492 | 5492 | 108 | 32.4 | OK |
| Seed 3333, 12 h | base | 1 | 51 | 27 | 12 | 6 | 309 | 7509 | 158 | 40.1 | OK |
| Seed 3333, 12 h | fresh | 1 | 27 | 3 | 7 | 56 | 5492 | 5492 | 108 | 32.4 | OK |
| Seed 3333, 14 h | base | 1 | 49 | 25 | 13 | 6 | 293 | 7228 | 153 | 41.4 | OK |
| Seed 3333, 14 h | fresh | 1 | 27 | 3 | 7 | 56 | 5492 | 5492 | 108 | 32.4 | OK |
| **Total** | base | 6 | 281 | 148 | 76 | 46 | 4581 | 42455 | 870 | 229.1 | 0 short |
| **Total** | fresh | 6 | 150 | 17 | 40 | 304 | 30469 | 30469 | 578 | 185.4 | 0 short |

## Stage simulation

The 14-hour seed 3333 capture supplies the technology for all steps. Steps 2, 4 and 6 apply iron depletion, coal capacity loss and copper depletion. The raw baseline models the original startup policy. The step table compares the matched baseline with the final simulation. The matched baseline and final both start with the captured splitter-sharing policy.

| Run | Entities placed | Modules added | Modules grown | Roles dropped | Max clusters | Final modules | Final duplicates | Errors |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Original baseline | 10,285 | 144 | 24 | 10 | 2 | 65 | 40 | 0 |
| Matched baseline | 6,719 | 88 | 19 | 15 | 4 | 51 | 26 | 0 |
| Final | 6,247 | 65 | 27 | 24 | 1 | 30 | 6 | 0 |

| Step | Stage | Clusters | Modules | Duplicates | Added | Grown | Dropped | Entities placed | Final pack target |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| 0 | 1 | 1 → 1 | 16 → 16 | 0 → 0 | 31 → 33 | 0 → 0 | 0 → 0 | 1902 → 2350 | OK |
| 1 | 2 | 2 → 1 | 16 → 15 | 2 → 1 | 4 → 2 | 6 → 8 | 3 → 3 | 728 → 385 | OK |
| 2 | 2 | 2 → 1 | 19 → 19 | 2 → 2 | 1 → 2 | 0 → 0 | 1 → 0 | 39 → 170 | OK |
| 3 | 3 | 3 → 1 | 41 → 30 | 16 → 5 | 34 → 21 | 3 → 6 | 1 → 2 | 2542 → 1961 | OK |
| 4 | 3 | 3 → 1 | 42 → 30 | 17 → 5 | 4 → 3 | 1 → 1 | 2 → 1 | 189 → 140 | OK |
| 5 | 4 | 4 → 1 | 51 → 29 | 26 → 5 | 13 → 1 | 6 → 12 | 2 → 5 | 1214 → 950 | OK |
| 6 | 4 | 4 → 1 | 50 → 30 | 25 → 6 | 1 → 3 | 3 → 0 | 4 → 6 | 105 → 291 | OK |
| 7 | 4 | 4 → 1 | 51 → 30 | 26 → 6 | 0 → 0 | 0 → 0 | 2 → 7 | 0 → 0 | OK |

## Causes and experiments

- **A fixed stock load could clone unrelated science chains.** In the 8-hour seed 11 base capture, the iron-plate group that includes the medium-pole stock chain needed 13.32 plates/s on its first walk and 9.31 on its fourth, against 7.5/s per yellow-fed column. Cluster 1 gets the stock and mall demand on every attempt. The old counter reported five clusters after four walks. A saturated producer now takes its own share and sends the remaining demand to a parallel role. A demand served by both uses a merge, including a small residual required by a new design. A port that has already rejected a merge still follows the existing fallback. The counter reports the number of walks actually returned.
- **An 18 MW steam layout limit cloned the factory again.** After the producer-only experiment, the 8-hour seed 11 fresh replay still planned three clusters and 166 production modules. Its first walk needed 27.27 MW before the fuel mines and 28.66 MW with their first allocation. The design now adds power blocks to cover the pooled load in layouts with splitter routing. Each fixed-point attempt starts from the same built capacity and books all its power consumers together. Coal mines stay subject to the existing tap and placement policies.
- **Smelters were sized against the yellow internal ore lane at every tier.** The 8-hour capture already has `logistics-2`. A stone-furnace plate column fits 24 furnaces and 7.5 plates/s on yellow. The fast lane fits 48 and 15 plates/s. The design chooses the slowest researched tier that fits the assigned output and passes it to the generator, so the internal belt matches the calculated capacity. The test at 10 plates/s needs two yellow columns or one fast column. Low-demand columns keep the yellow belt and the existing full-column policy applies to the chosen tier. Steel keeps its demand-sized column.
- **A small top-up could erase part of a stage target.** The legacy seed 11 base needed 0.275 blue packs/s at the primary labs and received 0.25/s. The other array received its full 0.275/s. There was no blocked merge at the primary lab input, and the missing 0.025/s was below the existing 0.05/s maintenance threshold. Lab feeds now keep the full stage demand. The older capture supplies all 33 blue packs/min.
- **The fresh harness disabled a policy the live captures already had.** With baseline planner code, restoring empty sharing tables for the 8-hour seed 11 fresh run changes 52 iron columns to four, 28 copper columns to four, 13 circuit blocks to four, and 183 mines to 17. The baseline planner still clones four full production walks in that comparison. The harness now preserves sharing eligibility while clearing all existing connections and spare capacity. Its technology-fixed simulation uses captured sharing from the first step when available. The matched control uses the same policy. Both sets of baseline counters are retained.

- **One production walk can keep multiple lab arrays.** The 10-hour seed 3333 capture has 18, 18 and 10 built labs across three arrays. Allocating the full 18 packs/min to the first array forced a new 119-entity green line for a 1.2 packs/min residual. Dividing the stage load in proportion to existing lab capacity removes that line. The final replay plans 443 new entities there, down from 550 in the single-walk experiment that did not reuse the old arrays and up from 219 under the original planner.

## Rejected approaches

- Offering the largest new draws to built providers first was tested as a spare-capacity allocation variant. It left the six base scores and the simulation totals unchanged, so it did not resolve retrofit cost.
- Shipping the provider split by itself would leave the original fresh totals at 548 modules and 463 duplicates, while lifting simulated placements from 9,301 to 9,780. The power probe found the independent trigger.
- Shipping faster smelters by themselves would miss the point-to-point duplication. The provider-plus-tier run still had 548 modules and 463 duplicates in the original fresh mode. Its extra fast belt stock and taller columns also show why promoting all columns to the fastest available belt would spend more on small loads.
- Using the 166-module point-to-point baseline as the estimate of planner improvement would combine the harness correction with the code changes. The policy-matched comparison isolates the latter.
- Goal ordering, a global cluster cap, and blanket duplicate-module limits cannot provide missing capacity. Existing goal selection and holds continue to determine build order.

## Settings and magic numbers

No setting proposals or default changes. The design reuses belt prototype capacities, generator size and retry limits, and the existing maintenance threshold.

| Name | Where | New value | Rationale | Setting |
|---|---|---|---|---|
| None | — | — | No new production tuning constants | — |

## Soak checks

- Start fresh on seeds 11 and 3333 and resume the corresponding late saves. Measure sustained lab intake at 30/30/10 and 30/30/30, stock replenishment including the robot chain, and mall availability while the crew withdraws materials.
- Check the shared trunks and the merged single-item lab and stock feeds for actual compression and side-loading losses. Record path failures, no-merge fallbacks, and the length and tile count of feeder routes.
- Check that the crew can site and feed each steam block, reserve growth ground for the longer smelters, and obtain fast belts when the first large columns are built. Compare actual entities placed and time spent placing, hauling, clearing and researching.
- Trigger a weak coal mine and an exhausted copper patch while science is running. Verify that the replacement connects, lab intake recovers, and surviving rows keep serving their existing consumers.

The arena sums logical lab-feed rates. Placement, patch geometry, route capacity under simultaneous real flows, belt and inserter behaviour, construction time, stock fill under crew withdrawals, and research order need engine evidence. The simulation assumes immediate placement of its planned modules and uses the capture's technology throughout.

The fresh seed 11 8-hour graph still has two water pumps. One supplies 8.60/s to the sulphur and acid chain, while the oil complex adds a later demand for about 39.71/s. Each pump is rated at 1,200/s. A single pump has enough nominal capacity, but the arena has no coast, pipeline extent or placement evidence for selecting one shared site. The second green pack assembler is capacity-bound. The two rows are assigned 0.28 and 0.27 packs/s. The two iron columns cover 16.95 plates/s, beyond the 15 plates/s fast column.

The simulation's dropped counter can count the same unused role on later steps because only retired mines are removed from its built-state table. Treat dropped roles as potential reuse or redesign work. Actual clear jobs, rebuilds and deconstruction require a runtime check.


## Verification and handoff

- Replayed the frozen baseline and the final branch working tree under plain Lua. Compared every scenario and variant by name and checked unchanged pack targets, zero final design errors and zero simulation shortfalls.
- `npm run typecheck` and `npm run build` passed. The final plain-Lua unit suite passed all 72 files, including the design and placement replays.
- The B19 shared-coal and P36 fallback assertions now expect a single production walk with merge routing available. They still check retained supplies and complete consumer coverage. The B19 fuel check uses the final fuel rates after accounting for mining load. The B199 replay explicitly forces two walks so it continues to verify that shared built capacity is booked once across walks.
- `strategy/factory.ts` uses one module-library namespace for its existing lookups. Its Lua main chunk has 183 locals, below the requested 185.
- The sandbox mounts `.git` read-only. Staging failed on `.git/index.lock`, and the escalation request failed. The planner, harness and report remain in the `arena-efficiency` working tree. The proposed commit text includes the measured before-and-after totals. [Commit text](../../out/arena/commit-message.txt). The two newly arrived captures remain untouched. `npm run status` and `npm run doctor` were invoked, but their nested Git process returned `EPERM`. Direct Git status and the plain-Lua checks were available. Factorio was never started.
