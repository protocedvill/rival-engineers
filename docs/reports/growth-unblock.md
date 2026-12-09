# Growth unblock

## Soak evidence

The supplied 16-hour logs record 142 growth goals that reached the build plan and 108 rejected attempts. Repeated attempts are counted separately. The frame extracts sample two runs and locate nearby entities at different times from some of the failures.

| Run | Planned | Rejected | Blocked | Reserved | Occupied | Too close | No ore under drill |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| b376p71 seed 11 | 37 | 26 | 18 | 4 | 2 | 2 | 0 |
| b376p71 seed 3333 | 37 | 27 | 20 | 0 | 3 | 2 | 2 |
| b377 seed 11 | 31 | 25 | 20 | 4 | 0 | 1 | 0 |
| b377 seed 3333 | 37 | 30 | 25 | 0 | 3 | 0 | 2 |
| Total | 142 | 108 | 83 | 8 | 8 | 5 | 4 |

The 83 `blocked at` entries account for 77% of rejected attempts. For example, b377 seed 11 rejected a six-unit lab growth at (892, −54) twice, where the frame extract found a rival underground belt. It rejected a three-unit power growth at (892, 47) three times, where the extract found a rival pipe-to-ground. b376p71 seed 3333 also shows a drill at (919, 1), and some frame lookups found no entity. The extracts establish entity types and factions. They lack the route owner and layout revision at each attempt, so the exact number of recoverable attempts is unknown.

The original growth planner only considered routes that touched the growing module. Another connection's route could cross a soft growth claim and remain in both the route index and the terrain scan. The scan marked the built piece `OWN`, so the footprint check returned `blocked at` before reporting the indexed route. T1 isolated both forms of the failure.

| Other rejection | Evidence and disposition |
| --- | --- |
| Reserved | Both seed-11 logs repeat (919, −52) and (888, −120). The growth check rejects another module's port or approach reservation, including on empty terrain. The supplied artifacts lack the reservation owners and lane geometry. Growth clears a route from a required port lane when it can reconnect that route. Another module's reserved lane still has to remain usable. |
| Occupied | The logs repeat (781, −73) and (853, −8). These reports come from the module/interaction occupancy index after the terrain check. A physical drill and furnaces also appear in samples of the separate `blocked at` category. Indexed modules and inserter interaction ground require clearance. Pole lines have their existing eviction and re-power path. |
| Too close | The same neighboring module tags recur, `m:n15` in seed 11 and `m:n149` in seed 3333. The minimum corridor checks spacing between modules. Routes can use that corridor unless they occupy ground the growth needs for its footprint or a port. |
| No ore under a drill | Both seed-3333 logs report (918, 9) for a one-unit iron mine expansion. A strip of ore within reach of a drill does not satisfy the footprint check. Growth now probes both usable ends with the same route clearance as planning and refreshes both ends for mining growth. It still requires ore under every added drill. The captures contain too little ore geometry to confirm the opposite end had usable ore in these runs. |

## Planner and build

- Growth first tries to keep existing routes. When it needs their ground, it finds route owners on the added footprint or required port lane for that end, including on whole-patch mine completion ground. It reroutes affected tap groups and dependent joins. It checks the opposite end with its own blocker set when needed. The minimum module-spacing corridor remains available to routes.
- Built routes are fixed during ordinary routing. An explicit growth may select them for replacement, while unrelated routes stay fixed in the search. A rejected replacement search returns the original layout and empty build lists. Belt tiers, fluid routing parameters, endpoints and pump poles are carried through the replacement plan. Factory edge rates remain attached to the same edge roles.
- The growth build uses the existing B360 staging path for compatible belt, pipe and pole pieces. It waits to queue pickups while these replacements go up. Pieces that overlap or could connect to the live line wait for cutover, as do underground endpoints, splitters and pumps. Flows can pause during cutover. The existing B52 build wait and B342 disruption check still apply.

## Prevention measured

The archived B52 seed-3333 plan isolates the soft-claim behavior on a real captured layout. All three runs used decay 0.5 and finished with four searches and no rip-ups.

| Soft-claim cost | Target route tiles | Tiles in growth units 1–4 | Tiles in growth unit 5 | Routing work |
| ---: | ---: | ---: | ---: | ---: |
| 16 | 185 | 0 | 6 | 748,489 |
| 24 | 181 | 0 | 6 | 824,679 |
| 32 | 181 | 0 | 6 | 874,170 |

Higher weights increased routing work by about 10% and 17% and left the same unit blocked in this replay. B224 also records a captured plan whose outcome flips with small layout weight changes. Routing already penalizes near growth more than far growth. Design-requested units would be a better experimental input than a global increase, but the supplied logs lack a demand snapshot paired with the blocking route's placement. Measure that on captured plans first and compare future growth room, route length and work across seeds before proposing a setting change.

## Verification

Base commit `664c95b3528c3e804b8478034fe862dcf0d17e4f`. Revised results are from its uncommitted `growth-unblock` working tree. The compiled `factory.lua` has 183 main-chunk locals.

| T1 reproduction | Base commit | Revised |
| --- | --- | --- |
| Built underground belt on the growth strip | `blocked at 25,24` | Pass. 22 → 52 route pieces, 15 pickups and 72 additions including the module. |
| Built pipe on the growth strip | `blocked at 34,24` | Pass. 6 → 14 route pieces, 15 pickups and 50 additions including the module. |

Both T1 cases check the new physical route, endpoint rates and layout claims. Blocking the replacement endpoint also exercises rollback with a foreign blocker on an old route tile. The original layout and empty build lists are returned.

- Typecheck and architecture checks passed.
- The full T1 suite passed all 72 files, including the captured plan replays. The final run used a freshly built isolated output with the repository fixtures available. No pinned expectations changed.
- Five targeted Factorio tests passed with one game at a time. The new growth test verifies that the old belt still reaches its consumer while the replacement ghosts and place jobs exist, and that pickups wait. The other cases cover smelter throughput after growth, power-pole replacement, B360 staging eligibility and B365 hard blockers.
- The full T2 suite and soaks were outside the validation scope.

## Soak checks

- Compare rejection counts by cause, successful growths and new parallel providers on seeds 11 and 3333. Record the route and reservation owners at the blocking tile when a growth stays blocked.
- Track time from growth request to plan, time spent in the synchronous reroute search, and time from first pickup to restored flow. Include far shared trunks and power feeds. Verify the old belt/pipe stays live during staging, throughput recovers across the cutover, and no old ghost or pump pole survives without an owner.
- Watch the existing pickup limit and the number of routes ripped per growth. The narrower selection and duplicate-search check limit extra work in planner fixtures. A large real tap group can still take time to plan and rebuild.

## Magic numbers for the user

| Location | Value | Rationale | Configurable |
| --- | --- | --- | --- |
| None introduced | — | The weights above were replay inputs only. | — |

## Rejected ideas

- Raising one routing cost globally had no growth-room benefit in the measured replay.
- Hard-reserving all projected capacity would remove the flexibility approved in D48. A full reservation would also extend well beyond the next requested units in many layouts.
- Removing neighbor port clearance or moving built neighbors would trade an expansion rejection for a blocked or disrupted live connection. The evidence shows indexed port and corridor conflicts, with too little geometry to pick a safe alternative for those particular cases.
