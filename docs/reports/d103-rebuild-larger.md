# D103 · Rebuild short modules at a larger size

D103 was approved in-session on 2026-12-09. This change is on branch `d103-rebuild-larger`, based on
`652fa217206e6d78e18b18cc71348d3d03641d09`. Validation of the change uses the uncommitted working tree.

## Evidence and implementation

The supplied b376p71 seed 3333 graph readings show single-refinery complexes at 5.8 h and 6.7 h using 20 crude/s
and producing about 19.5 petroleum/s. The repository's seed 3333 arena capture at minute 600 records five built
complexes. Four are rated at 19.5 petroleum/s and one at 18.67 petroleum/s plus 1.67 lubricant/s. The same
capture lists three plastic fluid chains at 0.9/s each and one sulfur fluid chain at 0.6/s. These figures
show the duplication. A rebuild is triggered by measured or planned demand above a built provider's capacity.
[Seed 3333 capture at minute 600](../../mod/unit/fixtures/arena/b376-s3333-min600.lua)

- The B60 decision offers D103 to a built module with live consumer ports when its growth definition lacks an
  expansion unit and its generator can produce a larger size for the short output. D82 upgrade offers still go through the normal
  diff. Expandable modules at their lane caps, outposts and generators at their largest size follow B60.
- Oil planning records the full demand of kept and incoming petroleum and lubricant consumers. The D76
  successor takes the existing ports and receives enough upstream supply for the new size. A single rebuild
  specification carries the demand across cluster walks.
- An exhausted plan or abandoned build returns the original module to B60. The failed rate is stored by
  node and item and survives stage changes. A subsequent attempt requires a larger need. A known sealed
  merge port uses B60 immediately. A failed merge leaves the old module supplying its consumers.
- Goal selection and holds use their existing rules. Rebuild plans use the existing attempt budget and
  radius ladder. A failed rebuild route leaves the original live feed available to the parallel fallback.

## Fluid handover

The B149 router already joins the new route to a free tile beside a plain pipe on a same-fluid line into
the destination port. Pipe connections are represented as material edges in the logical graph, so D76 can
match them by consumer port. D103 checks the designated successor on every live port. It also waits for
the relevant build goals to finish. A layout preview verifies that the successor can retain the original
downstream pipes and that removing the old module leaves the relevant routes connected. The handover transfers
the tail's tile claims, underground spans and pump pole ownership before scheduling pickup of the old module
and the discarded pipe head. A join can arrive through a plain pipe, a pipe-to-ground exit or a pump. The existing tail receives no pickup job.

When a route cannot preserve those feeds or a port is marked sealed, the original provider keeps supplying the
port and the design takes the B60 parallel fallback.

The first engine run kept the original complex online and reported that the successor had no retained route.
The directional endpoint fix let the cutover reach deconstruction. The next engine run then logged 184 pickups
for the old complex and zero routes dropped, followed by a B51 relocation of the sulfur row. Its separate water
source was live but supplied outside the graph. A verified D103 handover now finishes without invoking the
lost-input relocation on those consumers.

## Validation

- `npm run arena -- --no-build` passed. Every scored field matched across the 12 capture variants and the staged
  simulation, excluding wall-clock timings. The base scores totaled 135 modules above minimum, 148 duplicates
  and 866 routes. The fresh scores totaled 0 modules above minimum, 12 duplicates and 376 routes. The simulation
  completed with 5,779 placements and zero errors.
- `factory.lua` compiled with 183 main-chunk locals against the requested ceiling of 185.
- Git status and the runtime health checks were checked directly after the Node-based `status` and `doctor`
  scripts hit a sandbox `EPERM` starting Git. Branch and base commit are recorded above.

- `npm run test:unit` passed all 73 files. D103 regressions cover eligibility, the designated heir on each
  consumer port, full-demand oil sizing, residual B60 sizing, and directional fluid join rerooting.

- `npm test -- -j 1 "D103 oil handover"` passed on Factorio 2.0.77. A planned demand of 20.5 petroleum/s
  selected a two-refinery successor for the one-refinery complex rated at 19.5/s. Retirement waited while
  the successor goal was building, then scheduled 184 pickups and dropped zero routes. The fixture mined
  the scheduled entities, verified that the original consumer tail remained standing, and counted sulfur
  production rising from 34 to 88 completed cycles in the following game-minute. The lab used scripted
  inputs, power and output drainage so the measurement exercised the fluid path.
- The Factorio run was filtered to the single D103 test. Soak validation remains open.

## Soak risks and open questions

- The live handover is designed to preserve the pipe path. Recipe startup, oil balancing, upstream starvation,
  and the time until the new refinery reaches its useful rate still need a representative soak.
- Both sites exist while the crew supplies and builds the replacement. Measure elapsed rebuild time and the
  peak crew draw on refineries, chemical plants, pipes, undergrounds and pumps. Check whether cleanup follows
  promptly when several consumers or a surplus burner share the old complex.
- How often does a sealed or congested pipe send a rebuild back to B60, and how often does the parallel placement
  succeed on dense terrain?

## Magic numbers for the user

| Value | Location | Reason | Configurable |
|---|---|---|---|
| No new tuning values | D103 runtime | Reuses the design diff's `1e-6` rate tolerance, the four plan attempts and existing radius ladder, and D76's one-game-minute service cadence. Generator size limits are existing. | Existing constants |
