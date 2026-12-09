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

## 2026-12-09 follow-up on `m7-efficiency`

The matched fresh comparison brings production modules above minimum from **5 → 0**. Production modules fall from **125 → 120**, mines from **35 → 24**, module entities from **25,137 → 25,022** and logical routes from **381 → 376**. All six fresh scenarios, six base replays and eight simulation steps cover their planned science targets with zero design errors.

### Capture scores

The reference is clean merge commit `664c95b`, which includes the previous planner at `f59cdd1`. The matched reference uses that planner with the corrected arena inputs and final score calculation. The after column uses the uncommitted implementation on `664c95b`. The target, mall and explicit stock workload come from each scenario. The old harness results are included to show how much of the apparent change came from cleaning up inputs. [Historical harness](../../out/arena/round2-before.json), [matched reference](../../out/arena/round2-before-matched-final.json), [after](../../out/arena/score.json).

For each item, the score sums the designs' requested rates and divides by the largest size available to its generator or curated layout. The minimum is the sum of the rounded-up counts. Modules above minimum sum positive excess per item, so a shortage of one item cannot cancel another item's excess. The score counts the production nodes in the active graph and reports mines and power separately. Lab arrays, the mall and stock sinks fall outside the production-module count. The bound assumes interchangeable capacity per item and omits geography, retained connections, goal dependencies and route length.

| Fresh capture | Above min | Min | Modules | Duplicates | Mines | Mine min | Power | Power min | Entities | Routes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Legacy seed 11 | 0 | 15 | 15 | 2 | 5 → 4 | 3 | 2 | 2 | 2,992 → 2,977 | 35 |
| Seed 11, 8 h | 1 → 0 | 21 | 22 → 21 | 3 → 2 | 6 → 4 | 3 | 2 | 2 | 4,468 → 4,448 | 71 → 70 |
| Seed 11, 10 h | 1 → 0 | 21 | 22 → 21 | 3 → 2 | 6 → 4 | 3 | 2 | 2 | 4,468 → 4,448 | 71 → 70 |
| Seed 3333, 10 h | 1 → 0 | 21 | 22 → 21 | 3 → 2 | 6 → 4 | 3 | 2 | 2 | 4,403 → 4,383 | 68 → 67 |
| Seed 3333, 12 h | 1 → 0 | 21 | 22 → 21 | 3 → 2 | 6 → 4 | 3 | 2 | 2 | 4,403 → 4,383 | 68 → 67 |
| Seed 3333, 14 h | 1 → 0 | 21 | 22 → 21 | 3 → 2 | 6 → 4 | 3 | 2 | 2 | 4,403 → 4,383 | 68 → 67 |
| **Total** | 5 → 0 | 120 | 125 → 120 | 17 → 12 | 35 → 24 | 18 | 12 | 12 | 25,137 → 25,022 | 381 → 376 |

| Base regression | Above min | Min | Modules | Duplicates | Mines | Mine min | Power | Power min | Entities | Routes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Legacy seed 11 | 19 | 15 | 34 | 21 | 20 → 17 | 3 | 4 | 2 | 4,664 → 4,631 | 83 → 79 |
| Seed 11, 8 h | 21 | 26 | 47 | 23 | 9 → 8 | 5 | 3 | 3 | 7,389 → 7,395 | 157 → 156 |
| Seed 11, 10 h | 24 | 27 | 51 | 27 | 9 | 6 → 5 | 3 | 3 | 8,320 → 8,269 | 166 |
| Seed 3333, 10 h | 23 | 26 | 49 | 25 | 13 | 5 | 3 | 2 | 7,345 → 7,309 | 153 |
| Seed 3333, 12 h | 25 | 26 | 51 | 27 | 12 → 11 | 5 | 4 → 3 | 3 → 2 | 7,509 → 7,466 | 158 → 157 |
| Seed 3333, 14 h | 23 | 26 | 49 | 25 | 13 → 12 | 5 → 4 | 4 | 3 → 2 | 7,228 → 7,178 | 153 → 155 |
| **Total** | 135 | 146 | 281 | 148 | 76 → 70 | 29 → 27 | 21 → 20 | 16 → 14 | 42,455 → 42,248 | 870 → 866 |

Every row plans 33 packs/min of each stage-4 pack with the existing 10% margin. The legacy capture predates mall export. Using the corrected inputs alone takes the frozen planner from 150 → 125 fresh production modules and 30,469 → 25,137 entities. That difference includes dropping captured lab layouts, withdrawal signals and hand-craft history. The matched table credits the planner only for changes after that correction.

### Stage simulation

The simulation starts empty and uses the 14-hour seed 3333 capture's technology and layout policy throughout. Steps 2, 4 and 6 apply iron depletion, weak coal and copper depletion. Installed labs and their port layouts, provider capacities and feeds, oil outputs, and steam supply are derived from the simulation's own builds. Both planners used this harness for the comparison. Summed across the eight steps, the excess falls from three modules to two.

| Run | Placed | Added | Grown | Dropped | Final modules | Final minimum | Final above minimum | Design errors |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Matched reference | 5,781 | 56 | 28 | 17 | 26 | 26 | 0 | 0 |
| After | 5,779 | 55 | 28 | 13 | 26 | 26 | 0 | 0 |

| Step | Stage | Modules above minimum | Minimum | Modules | Duplicates | Mines | Added | Grown | Dropped | Placed |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 0 | 1 | 0 | 3 | 3 | 0 | 4 | 10 | 0 | 0 | 852 |
| 1 | 2 | 0 | 5 | 5 | 1 | 4 | 2 | 6 | 0 | 664 |
| 2 | 2 | 0 | 5 | 5 | 1 | 4 | 1 | 0 | 1 | 39 |
| 3 | 3 | 2 → 1 | 20 | 22 → 21 | 3 → 2 | 5 | 22 → 21 | 5 | 0 | 1,751 → 1,749 |
| 4 | 3 | 1 | 23 | 24 | 2 | 7 | 16 | 3 | 3 → 2 | 892 |
| 5 | 4 | 0 | 26 | 26 | 2 | 7 | 4 | 14 | 3 → 2 | 1,532 |
| 6 | 4 | 0 | 24 | 24 | 2 | 7 | 1 | 0 | 7 → 6 | 51 |
| 7 | 4 | 0 | 26 | 26 | 2 | 7 | 0 | 0 | 3 → 2 | 0 |

### Causes and fixes

1. **Producer capacity across walks.** With a retained 7.5 plate/s column and two walks serving a 5 red/s target, the frozen planner assigned 10 plate/s to one role. Each walk fit its own slice. The design now books output per role across all walks, including newly planned roles, sizes against the cumulative booking and allocates excess to a parallel role. It checks actual summed outgoing rates after merging. The regression checks 7.5/s on the retained role and 10/s across all plate suppliers.
2. **Merge trunk capacity.** The seed 3333 12-hour base replay had a 14/s and a 1/s ore feed entering the same fast smelter through yellow routes. The joined lane can carry 8/s against the yellow lane's nominal 7.5/s. Combined flows now select tiers for both primary and incoming routes. The router checks the tier through the join and every downstream segment. A built slower route uses the existing no-merge fallback when it cannot carry a promoted request.
3. **Lab port compatibility.** A two-pack `labs#2` in the controlled replay received 0.275 blue packs/s on the old planner and zero after the change. The compatible array takes that research load. The new context reads available inputs from the installed module. The historical capture contains lab counts and logical edges but no canonical lab port layouts, so the two-pack case uses an explicit layout in the probe and is covered by a pure compatibility test.
4. **Installed power and fuel.** The controlled seed 3333 workload drew 28.76 MW against 36 MW of fuelled generation. With the first block capped at 18 MW and the standby installed at `power#4`, the old planner allocated a new 10.8 MW `power#2`. The revised pool uses 18 MW from the first block and about 10.76 MW from the standby. Available fuel from a shared source is apportioned by its outgoing draws and tied to live provider capacity. The pool restores or expands existing steam after using fuelled generation.
5. **State leaked from captures.** The 14-hour capture carried 18, 18 and 10 labs. The original fresh variant inherited all three counts. The corrected fresh context starts without built arrays. In the simulation it builds 12 labs at step 0 and grows to 34 at step 1, then uses its own capacity in later steps.
6. **Measured demand was charged twice.** A short provider with 2.75/s physical capacity and a consumer taking 2.50/s against a 2.00/s plan previously booked 2.25/s there and built a parallel 0.25/s feed. With raw capacity and the measured demand counted once, its existing feed covers the full 2.50/s. The regression also reserves 1.00/s of off-design overdraw and verifies that a parallel provider supplies the resulting 0.75/s residual.
7. **Late raw demands split shared sources.** The sulphur and acid chain had already requested its water pump when the oil complex added its draw. Deferring input-free sources until the demands are known gives sharing one pass over all of the consumers. This removes five excess water pumps across the late fresh captures. The affected routes can still split after a site or route failure.
8. **Some mine limits belonged to the belt tier.** The fresh 14-hour workload needed about 15.44 iron ore/s. A yellow collector on the electric outpost fits 14/s in whole drill units. A researched fast collector covers both smelters from one mine and carries the total through the shared output. The same blueprint rule works for any mined product. Two new parallel steam blocks can also share a fuel outpost. It remains independent of the production fuel group, and a failed common site goes back to individual feeds.

[Capture probe](../../out/arena/round2-probe-before.log), [controlled review probes](../../out/arena/round2-review-probe.log), [simulation trace](../../out/arena/round2-sim-probe.log).

### Remaining complexity and rejected approaches

- The science-only seed 3333 probe gives 15 production modules at the adjusted 33/33/33 target. The equivalent late capture with mall and robot-chain workloads gives 21. The two duplicated items each require two layouts. The green target is 0.55/s and the curated block makes 0.28/s. The iron target is about 15.44/s and one researched fast column makes 15/s. Replacing the curated green layout would reopen the known generated-inserter placement issue.
- Simulation steps 3 and 4 retain the original iron column and plan a second supply for the stock chain. Step 3 books 7.09 and 3.93 plates/s. Step 4 books 7.64 and 4.44 plates/s after the additional stock draws. The unconstrained minimum can put that total on one fast column. The simulation has no terrain, inventory or physical route-upgrade model to prove that replacing or upgrading the installed feeds is cheaper.
- The fresh mine bound combines all coal demand. The current designs keep power and production supplies independently buildable. Merging those dependencies solely to reach the arithmetic bound would need placement and construction evidence. A blanket tier upgrade similarly adds material cost on flows that already fit.

### Settings and magic numbers for the user

| Setting | Proposal | Evidence |
|---|---|---|
| None | — | The existing overflow order, tier availability and goal-selection policies govern the revised allocations. |

| Number | Where | Value | Rationale | Setting |
|---|---|---|---|---|
| None | — | — | The new capacity checks use existing size limits, tier capacities and drill or recipe mechanics. | — |

### Soak checks

- On fresh seeds 11 and 3333, check sustained intake through 30/30/10 and 30/30/30, using the actual pack ports of each installed lab array.
- Verify fast collectors, shared ore feeds and the chosen merge tier at every trunk, join and downstream belt. Resume a slow-trunk base to exercise the no-merge fallback.
- Record available versus assigned generation, coal available during build-out, solar reuse, and recovery after losing a supplying mine.
- Check that a shared source can find a site from which it reaches all consumers, and that the existing fallback splits the group after a placement failure. Validate mall, robot stock and the other M7 acceptance sub-goals before claiming milestone completion.

### Verification and handoff

- The before and after arena ran in plain Lua. All 12 capture variants and eight sim steps covered the target rates without design errors or crashes. The simulation estimates placement from module entities and assumes immediate construction, with captured technology available at each stage.
- The plain-Lua unit suite passed all 72 files. Typecheck and the mod build passed. The generated `factory.lua` main chunk has 183 locals.
- No existing pinned assertion was changed. The new T1 cases exercise cross-walk booking, merge load and downstream tier, mine collector sizing, pack compatibility, installed generation and overdraw accounting.
- `npm run status` and `npm run doctor` failed when their nested Git commands returned `EPERM`. Direct Git inspected `arena-efficiency` at `664c95b`. Changes remain uncommitted. [Commit message](../../out/arena/commit-message.txt).
- Factorio, `npm test` and soaks were outside this run.

## Round 3

Base `arena-efficiency` at `652fa217206e6d78e18b18cc71348d3d03641d09`. Both arenas start from this revision. The after runs use the uncommitted Round 3 changes.

### Capture scores and stage simulation

| Score | Before | After |
|---|---:|---:|
| Fresh production modules above minimum | 0 | 0 |
| Fresh production modules | 120 | 120 |
| Fresh mines | 24 | 24 |
| Fresh module entities | 25,022 | 25,022 |
| Fresh logical routes | 376 | 376 |
| Captured-base production modules above minimum | 135 | 135 |
| Captured-base production modules | 281 | 281 |
| Captured-base mines | 70 | 70 |
| Captured-base module entities | 42,248 | 42,248 |
| Captured-base logical routes | 866 | 866 |
| Stage simulation final production modules | 26 | 26 |
| Stage simulation final production modules above minimum | 0 | 0 |
| Stage simulation entities placed | 5,779 | 5,779 |

All six fresh designs, six captured-base designs and eight simulated stages covered their planned science targets with zero design errors. Belt capacity and route geometry are checked through placement, routing and the separate map arena. [Before score](../../out/arena/round3/score-before.json), [after score](../../out/arena/round3/score-after.json).

### Causes and fixes

1. **Installed merge trunks.** A new fast branch failed at `sink.in` with “no merge target” on an existing yellow trunk. The diff now requests an in-place promotion when an installed connection needs a faster tier. The plan promotes connected belts, undergrounds and splitters together, waits for affected routes that are still building and hands physical piece changes to the existing rework adapter. Tier failures have a separate code and leave merge feasibility open.
2. **Shared outputs.** Two separate walks each requested 8 ore/s from the same mine and originally emitted yellow routes, which put 16 ore/s through a 15 ore/s common segment. The design sizes deduplicated flows together and propagates the highest required tier across routes that share an output or input. The router also honours the actual tier of an installed belt network when adding a splitter.
3. **Steam assignment.** The controlled workload assigned about 3.876 MW to an 18 MW installed steam block whose sealed 0.125 coal/s feed supported 0.5 MW. The pool now checks the allocated fuel edges and sends unsupported load back through power allocation. The regression checks the 0.5 MW limit and an independent source for the residual.
4. **Retained feed commitments.** A feed planned at 1/s and drawing 2/s previously reserved 1/s when its consumer was outside the active design. It now reserves the full 2/s. Active coverage is checked against the provider that actually supplies the consumer. Retired providers and feeds that have no physical route leave this ledger.
5. **Whole-patch mine completion.** The 14.5/s fixture chooses a fast strip template, but can complete a reserved yellow mine rated at 15/s. Placement checks the completed output against committed and requested draw. A 15.5/s request still needs another site. Older requests without requested output can still use the prior template match.

### Physical map

The baseline re-run at step 3 found the steam growth at `(-110, 61)` on coal. Earlier growth hit the coal outpost at `(-94, 61)`. The circuit trunk from `n27` began with an underground at `(-27, -48)`, crossed the copper belt at `(-23, -48)`, exited at `(-22, -48)` and turned north at `(-21, -48)`. Both requested circuit taps found no start. The enclosing parts goal used 8,833,572 work units, 54 searches and five replacements before it rolled back. The first 12-lab array also had no permitted expansion to 34. [Baseline trace](../../out/arena/round3/map-before.log).

The router can shorten an underground from its entrance when the newly exposed ground can carry a splitter approach and the remaining underground still crosses the obstruction. The offline runner uses the same planned whole-patch growth definition as the game, can transactionally try a larger replacement and reroute its feeds under D103, and redesigns around short providers when growth or tapping fails on the static map.

The release map rebuilt the 12-lab array as 34 labs at step 1 and adopted a second steam block after growth of the first hit the coal outpost. At step 3 it adopted both parts and robot goals, including the chemical-science route to the labs. The parts goal used 10,580,037 work units on the changed map. Its electric-engine circuit feed taps the trunk at `(77, 15)`. The map comparison includes changes to the built base before these routes were planned. The buried-trunk regression isolates the narrower routing change. [Stage 1 map](../../out/arena/round3/map-after/step-1.json), [stage 3 map](../../out/arena/round3/map-after/step-3.json).

Across all eight steps, adopted goals rose from 26 to 54, failed attempts fell from 39 to 11, and blocked goals fell from five to zero. The final step went from six failures and one blocked goal to two successful grows. The final map contains the chemical-science feed to the labs, construction robot and roboport rows, and replacement iron and copper feeds. Design errors stayed at zero in every step. Calculated throughput is covered by the design arena. The physical map verifies adoption and routing under static terrain.

| Step | Stage | Adopted goals | Failed attempts | Blocked goals | Modules | Routes | Route tiles |
|---|---:|---:|---:|---:|---:|---:|---:|
| 0 | 1 | 4 → 4 | 0 → 0 | 0 → 0 | 9 → 9 | 10 → 10 | 350 → 350 |
| 1 | 2 | 2 → 6 | 4 → 2 | 0 → 0 | 11 → 12 | 16 → 17 | 616 → 781 |
| 2 | 2 | 1 → 1 | 3 → 0 | 0 → 0 | 11 → 12 | 16 → 17 | 676 → 837 |
| 3 | 3 | 10 → 24 | 7 → 3 | 1 → 0 | 24 → 47 | 40 → 93 | 1,614 → 8,014 |
| 4 | 3 | 0 → 0 | 6 → 1 | 1 → 0 | 24 → 47 | 40 → 93 | 1,614 → 8,014 |
| 5 | 4 | 7 → 13 | 7 → 4 | 1 → 0 | 32 → 53 | 57 → 106 | 3,195 → 9,755 |
| 6 | 4 | 2 → 4 | 6 → 1 | 1 → 0 | 32 → 53 | 58 → 107 | 3,300 → 9,740 |
| 7 | 4 | 0 → 2 | 6 → 0 | 1 → 0 | 32 → 53 | 58 → 107 | 3,300 → 9,772 |

The larger connected layout reflects the work that the baseline left unbuilt. Recorded placement and route-plan work rose from 30,482,266 to 32,089,659 work units across the eight steps. That comparison includes successful extra goals and excludes growths whose plans lack work metrics. Earlier attempts still record failures, including the mall coal tap in step 4 and the advanced-circuit growth reroute in step 5. The stage-batched runner also records one redundant grow attempt after another goal completed the same whole-patch mine. [Baseline map](../../out/arena/round3/map-before/summary.json), [release map](../../out/arena-map/summary.json), [map video](../../out/arena-map/arena-map.mp4).

### Placement trial

The experiment scored the shore module's remaining growth against permanent ore and kept the existing near-band treatment for other obstacles. It selected the same first steam block at `(-78, 61)` and raised first-stage map work from 368,376 to 384,504. The curved-shore T1 replay also chose the same location at `(434, 41)`, with work rising from 554,718 to 573,870. The design arena’s counts and the complete map’s final counts matched the release without the trial. I removed the scoring change. On the map, growth blocked by terrain can lead to another power site through the same short-provider recovery the runner uses for other modules. [Map trial](../../out/arena/round3/map-prefix/summary.json), [shore replay](../../out/arena/round3/replay-shore-trial.log).

### Settings and magic numbers for the user

| Setting | Proposal | Evidence |
|---|---|---|
| None | — | Uses researched belt tiers, prototype capacities and the approved D103 replacement policy. |

| Number | Where | Value | Rationale | Setting |
|---|---|---|---|---|
| None | — | — | No tuning values added. | — |

### Verification and handoff

- The five Round 2 review regressions failed against the clean planner and passed with the Round 3 changes. The additional buried-trunk test covers the new splitter approach and plan delta. [Red tests](../../out/arena/round3/red.log), [corrected mine fixture on baseline](../../out/arena/round3/mine-before.log), [release planner tests](../../out/arena/round3/release-planner.log).
- The full release T1 suite passed all 73 files. All 52 plan-replay tests passed. The 37 named replay cases that emit metrics matched the baseline work and geometry counters exactly. [Full T1](../../out/arena/round3/release-unit.log), [baseline replays](../../out/arena/round3/replay-before.log).
- Typecheck and the mod build passed. The generated `factory.lua` has 183 main-chunk locals. Factorio, `npm test` and soaks were outside this run. [Typecheck](../../out/arena/round3/release-typecheck.log), [build](../../out/arena/round3/release-build.log).
- Direct Git confirmed branch `arena-efficiency` at `652fa21`. `npm run status` and `npm run doctor` hit sandbox `EPERM` when spawning Git. Changes are uncommitted. [Commit message](../../out/arena/commit-message.txt).
