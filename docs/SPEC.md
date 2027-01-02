# Rival Engineers — Spec

Status: **Draft v0.50** (2027-01-01; decisions through D106). Mod internal name / repo / remote interface: `rival-engineers`. This document is the source of truth for the buildout.
Agents: if the code and this spec disagree, either fix the code or propose a spec change in your
milestone report. Never silently diverge.

---

## 1. Vision

AI factions that play Factorio the way players do: physical characters that walk, mine, hand-craft
and place entities, cooperating as a crew to build a real factory from a burner start. Later phases add
defense, biters, and war between factions (inspiration: Biter Battles).

Two layers, by analogy:

- **Micro (the "baritone" layer):** a deterministic controller that drives a character body. It moves along a
  path, mines a rock, crafts 10 gears, and places a belt at (x, y) facing east.
- **Macro (the "player brain"):** a recipe-graph planner that decides *what* the faction needs next. A base
  planner places **modules** (smelter array, gear line, science line) compactly on the real terrain and
  **auto-routes belts** between their ports through narrow corridors.

## 2. Decisions (from interview, 2026-10-14)

| # | Topic | Decision |
|---|-------|----------|
| D1 | Brain location | **Pure Lua in-mod.** Deterministic, no runtime LLM, no RCON dependency. LLMs are used only to *develop* the mod. |
| D2 | Body | **Physical character entities** with **strict player parity**: real pathfinding and walking, vanilla reach distances, real mining and hand-craft times, inventory limits. Teleport exists only as a debug option. |
| D3 | Crew | Each faction has a **fixed, configurable crew** (default 2, range 1–8) of characters sharing one factory. |
| D4 | Multi-faction | Multiple AI factions from v1 (default 2), each its own `LuaForce` with its own separate factory. All systems are per-faction from day one. |
| D5 | Start | **Player-like start** for each faction: vanilla starter items, burner phase, no head-start kit. |
| D6 | World (v1) | **No biters** (v1 test maps disable enemy bases). AI factions are **neutral** to the human player and each other. |
| D7 | v1 scope | Vanilla Nauvis progression **through red + green science** (automation + logistic science packs fully automated). |
| D8 | Layout | **Modules + routed belts.** Modules placed compactly on the real terrain (§5.3), with belts A*-routed between tagged ports through corridors. No main bus. Layout style is a pluggable `LayoutPolicy` per game stage (§5.3). |
| D9 | Module source | **Both**: curated modules (from the user's library, saves and online) with tagged ports, plus **procedurally generated** fallback modules for any recipe without a curated one. |
| D10 | Strategy | **Recipe-graph planner** driven by prototype data (recipes, techs, entities read at runtime), not a hardcoded build order. |
| D11 | Language | **TypeScript → Lua** (TypeScriptToLua + `typed-factorio`). |
| D12 | Hard constraints | **Multiplayer-safe** (deterministic, save/load-safe, no desyncs). **Must not break with Space Age enabled**, though v1 plays only Nauvis and vanilla tech. |
| D13 | UPS | Soft target, not a gate: all AI work combined should average under 2 ms/tick for 2 factions × 2 characters. Measure and report it. |
| D14 | Dev host | **Both**: cloud agents for code and fast tests, this machine for long soak simulations. |
| D15 | Visuals | **Custom map renderer**: the mod dumps entity JSON and a Python tool renders top-down PNGs and timelapse GIFs. |
| D16 | VCS | **Private GitHub repo**. Agents commit freely on branches and open **one PR per milestone** with a report. Milestone PRs are **stacked**, and prototypes live on unmerged `proto/*` branches (§9). The user merges. |
| D17 | Reporting | **Per-milestone reports** with renders and timelapses. No other routine check-ins. |
| D18 | Configurability | **Config over constants.** Anything a player or tester might reasonably want to vary (faction count, crew size, spawn placement, targets, budgets, debug toggles) is a mod setting or a scenario/remote-interface parameter, not a hardcoded value. See §5.7. |
| D19 | Module sourcing | Agents choose the sources (§5.4). Usable: any of the user's saves not modded in a way that changes early-game recipes, the user's blueprint library, and online blueprints (attribution required). Modules are prototype-grade. The user may replace them with custom modules later, so the module format must make swapping cheap. |
| D20 | Steel (2026-10-14) | **v1 does not build steel production.** Steel smelting and every module or building that needs steel belong to a higher research tier (post-v1, P3). v1 still *researches* `steel-processing` (a pack technology) as part of the research goal (§3.2, D30). |
| D21 | Solver (2026-10-14) | Recursive **ratio solver** for v1 behind a `Solver` interface; an in-Lua LP solver can replace it in P3. Resumable and tick-budgeted (§5.8). |
| D22 | Topology | How one producer feeds many consumers is a **LayoutPolicy** decision: point-to-point belts early, per-item trunks with splitter taps later; A/B-tested (§5.8). |
| D23 | Belts between nodes | **One item type per belt between graph nodes.** Mixed lanes only inside a module/generator; ports are single-item; no lane-preserving routing between modules (§5.8). |
| D24 | Capacity overflow | When demand exceeds an edge's capacity: upgrade belt tier, add parallel belts/routes, or build a new producer cluster sized for growth. The choice is a policy decision (§5.8). |
| D25 | Utilization target | Edges are planned up to a configurable fraction of nominal capacity, **default 100%** (user, in-session 2026-12-27: "100% is fine as a belt limit"; was 99%, B559), the same for every item (user, 2026-12-27), tuned from soak evidence (§5.8). |
| D26 | Plan vs reality | Nodes and edges store planned and **measured** per-module rates; a reconciler classifies nodes (ok/starved/backed up/unpowered/unfuelled) and replans the root cause (§5.8). |
| D27 | Horizon | **Staged targets with headroom:** build for the current stage target, size trunks, space and corridors for the next (default 2×, per policy) (§5.8). |
| D28 | Disruption | Deferred to P2: v1 assumes a static world (no depletion relocation, no rebuilding destroyed modules) (§5.8). |
| D29 | Visibility | Graph export to JSON with a `tools/render` overlay, plus an in-game `rendering` debug overlay (§5.8). |
| D30 | Research goal (2026-10-14) | v1 researches **only the red/green technologies reachable without steel production or crude oil** (§3.2). No one-off steel smelt, so `steel-axe` is out, and nothing behind `oil-processing`. The set is computed from prototypes at runtime: **42** technologies in vanilla 2.0.77. |
| D31 | Hand speed (2026-10-14) | Crew place entities at a **configurable human pace**: `place-delay-ticks` (default 8) per entity once in reach, `belt-place-delay-ticks` (default 3) for belts, which players drag (§5.1, §5.7). |
| D32 | Faction starting areas (2026-10-14) | With `spawn-mode = auto-distance`, each faction's spawn is registered as a **map-gen starting point** (`MapGenSettings.starting_points`, as the vanilla PvP scenario does for teams) before its surroundings are generated, so it gets starting-area resources like a player. Setting `spawn-starting-area` (default on); off = search naturally generated land only. Proposed during M3 and confirmed by the user on 2026-10-14 (default on). Later milestones assume it. |
| D33 | Module validation (2026-10-14, user decision on M4a proposals P1 and P3) | Modules are fed **exactly 1.0× their declared input rates** throughout (no over-feeding, no priming) and measured only once they reach a **steady state** (detected automatically, with a generous cap on the warm-up; the detection rule is an implementation parameter, §7). A module that never stabilises is reported as a finding, not papered over. Each output must then reach **≥ 90% of declared**. **Malls** (outputs into chests) are judged on the **plate value of all products together (≥ 90% of declared)** plus a **product-coverage run** (chests capped at one slot, every product appears). Decided by the user via the manager; P1 accepted as proposed, P3 changed from "1.1× after a 3× primed warm-up" to this rule. |
| D34 | M4b proposals (2026-10-14, user decision via manager) | **Approved: P4** LayoutPolicy fields (`topology`, `protectOre`, `minOreCoverage`, `searchRadii`, `utilization`, `overflow { order, maxParallel }`, `headroom`, router/placement weights; `mod/src/planner/policy.ts`); **P5** every belt port keeps 2 free tiles straight out; **P6** module footprints never cover needed ore (mining modules excepted) but belts may cross ore at a policy cost; **P7** `planner-work-per-tick` default 100 (≈1 ms/tick while planning); **P8** optional `Port.lanes` (1 \| 2, default 2) for edge capacity. |
| D35 | Smelter placement (2026-10-14, user decision via manager) | "Smelting near its ore patch" vs "compact core" is a **LayoutPolicy option**, not a fixed rule. Both are implemented, and **M6 soak runs A/B them** to pick the early-game default. The M4 real-terrain bar (lab 5 modules + steam block, 5/5 seeds) is accepted. |
| D36 | Undergrounds (2026-10-15, user decision on P16, changed) | Research `logistics` (hand-fed packs, like the other unblocking techs) **before** a production/mall plan only when a route using underground belts would be **at least 50 tiles shorter** in total than the best plan without them (setting, default 50). Otherwise it waits for the normal research order. A plan that has no routing at all without undergrounds counts as infinitely longer, so the seed-222 case still researches it first. **Same rule for splitters** (user, 2026-10-15): if a plan using splitters (e.g. one producer feeding several consumers through splits instead of separate long belts) is at least n tiles shorter (own setting), research the technology that unlocks them first instead of building the long belts. |
| D37 | Stage 1 target (2026-10-15, user decision) | P11 approved: default `factory-targets` = 10 red/min, labs sized for the research goal's mean unit time. M6 adds the 30 + 30 stage. |
| D38 | Bootstrap intermediates (2026-10-15, user decision on P10, changed) | Hand-crafting everything before the mall is discouraged. Once assemblers are available, factions build **temporary factories**: simple chest-fed assemblers (a chest feeding an assembler making gears, another making belts, and so on, including packs while hand-feeding labs) that are **marked for deconstruction once the real mall covers their product**. The crew also **hand-craft opportunistically** (queue crafts while walking or waiting). Hand-feeding labs for unblocking techs (P10) stays; before `automation` (no assemblers yet) the packs are still hand-crafted. B18: cells are **kept stocked proactively** — every think tops the input chests up to the same buffer the demand feed uses (`bootstrap-factory-wait-seconds` of output) from the depot's surplus, so an output chest always holds a buffer that serves any later request; `bootstrap-temp-cell-feed-priority` (0 = off) decides how the refills compete with other work. |
| D39 | Crew pace (2026-10-15, user) | No artificial "think time" slowdown: the crews are already slower than a human because they work inefficiently. Efficiency improvements (batching, crafting while walking) are wanted, not throttling. |
| D40 | Bootstrap sizing (2026-10-15, user) | Bootstrap drill/furnace counts are **settings**, with the current values as defaults. |
| D41 | "Module" (2026-10-15, user) | **Module** means both kinds: hand-made / imported (curated) modules and generated ones (§5.4 `source`). Code and docs use "module" for either and say "curated" or "generated" only when the difference matters. |
| D42 | Buffer depots on modules (2026-10-15, user) | Modules may carry a small **buffer**: an inserter into a chest at the end of a line (e.g. a furnace stack) that the crew treats as a depot to collect from. Not every module gets one; agents use judgement and list each module's choice in the milestone report for the user to verify. A buffer is **not** an extra demand in the factory graph or module rates (it fills up and stops). For throughput validation (D33) the buffer chest starts full or its slots are blocked (chest bar) so it takes nothing. |
| D43 | Bootstrap depletion (2026-10-15, user; exception to D28) | Bootstrap mining sites that deplete (or are about to) are deconstructed and rebuilt on remaining ore, so runs don't die. D28's static-world assumption still holds for the planned factory. |
| D44 | Spawn distance (2026-10-15, user decision on P17, changed; changed again 2026-12-08) | Factions spawn as far out as the config says (`spawn-min-distance`), **default 900+ tiles** (was 450; user, in-session 2026-12-08: "spawn far"), which is beyond the chunks a new game queues around the origin, so starting points get their lakes from normal map generation. At 450 the faction's starting area overlapped the origin's: map generation keeps crude out of both, so the nearest crude was 620-810 tiles from the faction (seeds 11, 3333, 44444) instead of 360-550 for its starting area alone; from 900 tiles the origin's area no longer moves it (map previews, `--generate-map-preview`). The lake repair from M5a.2 stays only as a fallback for configs that spawn inside the queued area. |
| D45 | Ground claims (2026-10-15, user decision on P18) | P18 approved, **including the 1-tile margins** for other factions, provided it costs no noticeable performance (measure it). |
| D46 | Ore fields (2026-10-15, user) | **Factions never share an ore field.** A patch (connected ore field) that another faction mines or has claimed is off limits for bootstrap sites, mining modules and growth; spawn placement must give each faction its own fields. |
| D47 | Conflict repair (2026-10-15, user decision on P19) | P19 approved as built: blocked routes are rerouted, a blocked module or pole moves its whole goal, at most `conflict-max-repairs` (3) per goal. **M6:** relocate only the blocked module (and its routes) instead of the whole goal. |
| D48 | Growth by belts, upgrades, soft claims (2026-10-15, user direction; later stage) | (1) Plan raw-material modules in **whole belts of I/O** (e.g. 48 stone furnaces fill one yellow belt; ratios as in https://factoriocheatsheet.com/#material-processing): an expandable module (`ModuleDef.expand`) has a full size of N belts. (2) Early on, build only **part** of a module for current needs, and **finish it** later when demand grows. (3) Prefer **in-place upgrades** of existing modules when more is needed (stone → steel furnaces, yellow → red belts, other same-footprint replacements) before building new ones; this extends D24's `upgrade-tier`. (4) **Soft claims:** when an expandable module is placed, the area it can grow into gets a placement/routing cost for anything else (a weight, not a hard block). Schedule: soft claims with the planner work (backlog B9); partial-then-finish and in-place upgrades after M5 (M6 where in v1 scope; steel furnaces need steel, so post-v1 per D20). |
| D49 | Reconciler remedies (2026-10-15, user decision on P21) | P21 approved, including the D28 exception: the crew re-place missing **belts and poles** (never machines). **Belt capacity** (D24 tier upgrade / parallel route) is decided **only in planning**, and only when adding a consumer or producer would take an edge above its limit (D25); the reconciler never upgrades a belt at runtime. The reconciler **runs from the start**, but nodes supplied by the crew by design (hand-fed labs before automated science) are expected: neither reported as problems nor remedied. |
| D50 | Planner weights as settings (2026-10-16, user decisions via the manager) | (1) The placement soft-claim weight (B9, D48 (4)) is a setting, **default 0.5** (`planner-placement-soft-claim`); the planner must work at 0.5. (2) Also settings, current values as defaults: the least comparison work `planner-compare-min-work` (5,000), router `planner-router-bundle-factor` (0.9) and router `planner-router-soft-claim` (0.5). The work-count tolerance (15%) and the reference-base size stay tooling, not settings. (3) P23 approved: the D36 / B2 comparison reroutes the same placement. (4) The splitter comparison (B2) gets an enable setting `logistics-splitter-compare`, **default off**; the code stays. *Deleted 2026-12-28 (user, in-session: "Yeah go ahead and delete"): no game used it, and splitters are researched early for shared providers anyway (B19).* |
| D51 | Buffers, D36 per attempt, bootstrap on production patches (2026-10-16, user decisions via the manager) | (1) P25 changed: module buffer depots hold **2 slots** (`module-buffer-slots` default 2) and go on **smelter columns, circuit blocks and gear rows** (change their layouts as needed). (2) P29 approved: a plan that fails to route without undergrounds but routes the same placement with them defers to `logistics` at once. (3) Bootstrap mining sites **may be placed on a production outpost's ore patch**, as long as they can be deconstructed when something more important needs that ground (as D43 does for depleted sites). P26 (temporary factories on by default?) is pending: the user is checking it in game. |
| D52 | Whole-patch mines (2026-10-17, user decision via the manager; approved) | User: "mines should be designed in a way to be maximally efficient, covering the entire patch, always. its still fine to only build a part of it first, but it should be expamdable. sometimes I see power poles blocking mine expansion". (1) Every mining outpost's planned layout covers the whole ore patch (or the part of it the outpost claims) at maximum drill coverage. (2) It may be built partially first, then expanded in place. (3) Nothing else may be placed on the unbuilt part of that planned footprint: no poles, no routes, no other modules, no bootstrap sites (D51 (3) eviction still applies to bootstrap sites). Poles must avoid the reserved footprint, or be moved when expansion needs the ground (a user-observed bug). Supersedes L3 (now B21). |
| D53 | Factory-graph navigation (2026-10-19, user decision) | The in-game factory graph is an **exact module-to-module topology**, not an item-level aggregate. Every logical node remains individually identifiable even when several nodes have the same role or output item, and every displayed relationship preserves its actual `from` and `to`; the GUI must never imply a shared stream or all-to-all connectivity that is absent from the logical graph. The primary view is a deterministic left-to-right topology with explicit fan-in/fan-out, plus selection-based focus: selecting a node highlights only that node, its direct neighbours and their exact edges, while an inspector lists each incoming and outgoing edge separately and lets the user traverse to the neighbour. “Show all” restores the full topology; “Locate selected” opens the physical base context. Initial implementation does not collapse nodes. Any later collapsing may combine only structurally equivalent nodes with identical neighbour sets and must remain expandable. See B40. |
| D54 | Steam-block coal: hand-fed, then electric mines (2026-10-19, user decision, approved in-session) | User: "the burner miners should be replaced by the electric miner system … when power plants lack coal, they should be fueled by hand, putting in an entire stack. We can skip the burner mine and belt going to the power plant." Answers to the follow-up questions: (1) **Plant fuel:** "Hand-feed until electric. However, if power goes out, that would create a spiral, so hand feeding is the backup." A steam block gets **no coal outpost or fuel belt before electric mining drills are researched**; the crew hand-feeds its boilers. Once electric drills are researched, the design plans the steam block's coal supply as an electric mine with a belt, and hand-feeding stays on as the backup (an outage stops the electric mine that would refuel the boilers). (2) **Scope:** factory outposts only; bootstrap burner sites (D43) stay. Once electric drills are researched, a built factory outpost that uses burner drills is replaced, one at a time and only while no plan runs, by an electric one (the P36 relocation path: given up, out of the layout and graph, re-planned by the design). (3) **Trigger:** a boiler is refuelled only when its fuel slot is **empty**, with a **whole stack** of the fuel item (stack size from game data). (4) **Coal source:** the existing haul sourcing (depot or any supply). Supersedes P36 (a)'s hand-fuelling rule (no longer skipped while the fuel producer grows; boilers no longer use the FUEL_LOW/TOP thresholds). |
| D55 | Depleted mines (2026-10-20, user decision, approved in-session; exception to D28) | Asked how a worked-out factory mine should be handled, the user chose "Claim more of same field": "A worked-out mine claims the next free part of its own patch and is rebuilt/extended there, keeping its output route; only when the patch is exhausted does it move to another patch." A strip outpost still first expands in place (D52). A completed whole-patch mine whose ore under its drills is used up re-plans its mine over the free part of the same patch it can reach (at most as many drills as its whole-patch plan, its output port kept and its route re-laid); this is accepted only when the new drills cover more ore tiles than the current ones still do. When the patch has nothing better left (or a strip has no ore left in its growth area), the mine is given up (the P36/D54 relocation path: deconstructed, out of the layout and graph) and the design plans the producer again on fresh ore. A relocation waits while a plan is in flight or a goal builds a connection from the mine. |
| D56 | Radar (2026-10-20, user decision, approved in-session; was P41) | The user: "We can keep the existing chunk generation exploration system, and just have them place a radar for realism for a human player observing." Plans keep using the chunks the planner asks the engine to generate; once a radar can be built and the faction has power, it places one radar at its base. The radar is for show (a player-like base): no plan depends on what it charts. |
| D57 | Faster mine site search (2026-10-20, user decision, approved in-session; was P42) | The user approved P42 (a)-(d): "Go with the proposed spec to make the mine search faster. 1, 2, 3, 4." (a) A **patch index** of free ore (not built over, not in a drill area or mine claim) ranks the patches a new mine may use; the window search runs only over a patch's box plus a margin. (b) A summed-area pre-check skips patches and windows without enough free ore for one drill area. (c) A patch found to have no room is remembered until the ground near it changes (terrain rescan). (d) A new patch's mine is laid out by the D52 whole-patch planner. Ranking (asked in-session, the user chose "New field costs +50"): a patch where the faction already has a mine is preferred over opening a fresh field unless the fresh field is 50+ tiles closer (setting, magic-numbers table). Each consumer still gets its own mine (point-to-point, B33). |
| D58 | Long routes and the planner budget (2026-10-20, user decision, approved in-session) | Shown that seed 3333's far-mine routes took ~3.6M router expansions, the user chose: "Let's do two-level routing for long distances and do (3), but in a flexible way where any planning entry can take the entire mod's budget if there is nothing competing. Otherwise, they share." (1) A connection whose ends are `longRoute` (128) tiles or more apart is routed over `coarseCell` (8) tile cells first, then tile by tile inside a corridor of those cells (`corridorCells` 1 around the path, one more at the ends) with a weighted heuristic (`corridorWeight` 1.5); with no way through the corridor, the whole window is searched. (2) `planner-work-per-tick` is the whole mod's planner budget: the plans running share it equally, work one leaves passes to the next, and one plan alone gets all of it (default raised 100 → 400). |
| D59 | Soft-claim cost by growth unit (2026-10-20, user decision, approved in-session) | B52: a route crossed the steam block's next growth unit for 0.5 a tile. The user: "I would set it to 10 or so depending on testing which can be done later. What would be even better, is have it diminish a bit every after every single expansion unit, so there more incentive to not block the most immediate and closest to expansion units." The router's soft-claim cost (`planner-router-soft-claim`) defaults to **10** (was 0.5, D50) for a tile in another module's next growth unit, multiplied by `planner-router-soft-claim-decay` for each unit farther out. The decay's default **0.5** is the agent's choice from a replay sweep (proposed; the user asked for "a bit"): an underground crossing pays only its ends, and on seed 3333's g20 replay 10 / 0.55–0.8 still put 4 underground ends in the next unit. Placement's soft-claim weight is unchanged. |
| D60 | Site-retry pause (2026-10-20, user decision, approved in-session) | B53: a goal whose module finds no site in its region (e.g. no shore for a steam block) failed all its plans and an identical goal started at once, forever, spinning the planner. Proposed a back-off; the user: "Yeah the 5 minute backoff is fine" and "it should also log pretty clearly so we aren't surprised later". After a goal fails all its plans with "no … site in the region", goals of its kind wait `factory-site-retry-minutes` (default **5**, 0 = retry at once); the pause and its end are logged as "SITE RETRY PAUSE (B53)" and shown in the factory's waiting list. |
| D61 | Power first (2026-10-21, user decision, approved in-session) | B54: a goal that re-laid a built module's pole line placed the new poles among its other work and left the module unpowered for 25–30 game-min. The user: "make placing any new power networks the first priority". A factory build's electric-pole place jobs (new, re-laid and module poles), hand-crafts of poles and the gathering of their materials (wood) get `factory-power-build-priority` (default **150**; the bootstrap's highest is fuel 100), never below the build's own priority. |
| D62 | Radar exploration arms (2026-10-21, user decision, approved in-session; extends D56) | Seed 46464 failed at ~115 game-min: the only copper patch within 384 tiles was mined out and nothing looked farther. The user: "what should happen in a case like this is what a normal human player would do. They would string a power line out into the distance, placing down a radar so the area is explored." (1) **Home zone:** within 3 × `scan-radius` (384 tiles) of the hub, plans and the bootstrap keep generating and scanning chunks themselves ("Keep the cheaty scan for the home base, since failures would be unrecoverable at that stage of the game"); the plan region ladder is capped at the same radius. Beyond it, the planner knows only chunks the faction's force has charted (radars, `on_sector_scanned`) and ground its crew explores while building (2). (2) **Trigger and arms:** when a mine module finds no free patch of its ore, the faction builds a **radar outpost**: one radar module plus a pole line from the base network, on one arm (N, E, S, W round robin, one outpost at a time). The first outpost of an arm goes ~400 tiles from the hub, each later one ~200 tiles farther along the arm. The crew explores the strip of the pole line and the radar site as it builds ("The player should just explore the terrain while building it"); a cliff or water at the spot moves the radar a little. (3) **Next arm:** once the new radar's nearby square is charted and scanned and still shows no usable patch, the next arm gets an outpost; earlier radars keep sector-scanning and a patch they find later is used by the next retry. Outposts stay (a later mine reuses the pole line). (4) **Search:** one mine search over the home square plus all charted ground, patches still ranked by distance from the hub. Ore found far away gets a plain mine with a long belt to the existing smelters ("Keep using belts for this implementation even though pathfinding will be rough"); remote outposts with trains are a later phase. (5) **Waiting:** the blocked goal waits on "exploring" and does not count toward fail-fast; in a normal game exploration goes on forever ("shouldn't fail in a normal game, just go forever, since eventually it will run into a success"). Soaks fail fast after 1 game-hour stuck exploring. Distances are agent guesses the user accepted ("Spacing is fine"); listed in the M6 report's magic numbers. **Radars (P43 → (a), the user in-session 2026-10-21: "go with (a)"):** a radar charts nothing for a force with no players (our factions), but its sector scan still runs and raises `on_sector_scanned`: each scanned chunk becomes known ground for the faction's plans, and a powered outpost radar's nearby square counts as explored at once. |
| D63 | Mixed-ore drill spots / P20 (2026-10-23, user decision, approved in principle; deferred beyond v1) | The user: "approve but defer to a much later milestone, it's a nice to have." P20 (allow a mixed-ore drill spot when the module has a sorting stage, with the extra belt length in its placement cost) is approved as a later nice-to-have, **not** part of v1/M6, the seed sweep or the current B6 work. The B6 minimum fix (never place a drill that can mine a foreign ore onto an unsorted single-item line) stays in force. No implementation is scheduled; revisit after v1. |
| D64 | Verified provider handover: kept for M6, evaluated in M7 (2026-10-24, user decision in-session) | The user: "you can keep it for now but add it to m7 to determine if it's needed or to refactor to better fit." The M6 slice keeps `strategy/handover.ts`, `planAdoption`/`adoptRoute` and `abandonParts(adopt)` as they are, and the seed sweep runs with them. **The provider-group rule of this milestone is not handover:** a provider that cannot grow is kept at its real capacity and serves the consumers it has, and new or residual demand goes to parallel providers or merged inputs (`providerShort`, `parallelRole`, `providerNoTap`; `Growth.replace` removed). Handover only touches the *depletion* paths (D55 worked-out mine, P36 fuel running low, D54 burner-drill outpost), never the unexpandable case. **M7 must decide** whether verified handover is needed at all or should be refactored to fit the provider-group model, using the M6 evidence recorded in the M6 report (M6b.47): no route was ever adopted in a soak, one handover completed instantly because another built provider already fed the port, and one stalled at the 10-minute valve and fell back to the old deconstruct-then-plan. |
| D65 | Power demand scales with utilization (2026-10-28, user decision in-session) | The user chose "Scale by utilization" over nameplate or measured load. A designed module's `powerW` is its nameplate electric draw times `need / capacity`, exactly as its inputs already were (`design.addProducer`; the mall by its utilization). Cause: nameplate sizing put the design ~7x above the measured load (8646103: steam block at 14%), and once B66 let the excess plan real steam blocks it used up the coal patches (5387208 `vps-b68`: a fourth parallel coal mine for power at 98 min, then 60 game-min of fruitless exploration). |
| D66 | Crew prefetch for far builds (2026-10-28, user decision in-session) | The user chose "Yes, prefetch" when asked whether a member hauling for a far build should also carry materials for the upcoming place jobs nearby. A place batch whose nearest source is far also hauls for the ready place jobs that are nearer to the batch than that source, nearest first, while the load fits the existing `trip-inventory-fill` share of empty stacks (`board.prefetchJobs`). No new tuning number: the source distance sets the reach. Cause: seed 8646103 (`vps-b68`) fetched ~10 belts per 500-tile walk for a 300-belt outpost route and stalled twice. |
| D67 | Factory mines replaced before they run dry (2026-10-28, user decision in-session; exception to D28, extends P36 (a)) | Asked whether every factory mine should be replaced ahead of time like the power fuel mine, the user chose "Yes, own lead setting": a factory mine (an `outpost` node) whose drills have less than `factory-mine-lead-minutes` (default **30**, 0 = never) of ore left at its planned rate starts a provider handover (goalpost 1): a replacement on fresh ore is planned and connected before the old mine is deconstructed. Steam-block fuel mines keep `factory-power-fuel-minutes` (10). A mine that runs dry first is still D55's (claim more of its patch, else relocate). Cause: seed 8646103 (`vps-d66`): three science mines ran dry 200-220 game-min after being built and each handover began only then, so lab clusters starved for the whole move. |
| D68 | Tap a built producer with capacity first (2026-10-28, user decision in-session; replaces P36 (b), before D62) | Seed 1264816 (`vps-b80d`): lab cluster 3's smelters needed a third parallel coal provider (~0.1 coal/s), the only coal patch within 384 tiles was full, and four D62 radar outposts found no more coal: the soak failed after an hour of exploring while built coal mines had 0.1–0.96/s spare each. Asked what a fuel provider should do when it finds no free patch, the user: "tap first is best as long as there is capacity", then: "should be agnostic, we should always try to build rules that aren't a bunch of hacks but apply to everything to keep it clean". **Rule, for every item:** a new producer that cannot be placed makes its consumers tap the nearest built producer of the same item that has capacity (spare full-speed output over its planned draw, or room to grow in place), at once and before D62 explores; consumers of a split shared group (B61) tap it too. Without such a producer, D62 explores. P36 (b)'s fuel-only, after-2-failures rule is gone. Setting `factory-fuel-fallback` (id kept) switches it. |
| D69 | Conditional-logic refactor deferred to M7 (2026-10-29, user decision in-session) | A code audit (agent-run, 2026-10-29) found the branching hot spots where special cases pile up on the generic rules. The agent proposed three refactors: (1) a typed planner failure plus one constraint store, instead of failure strings parsed downstream; (2) node fields instead of parsing role strings; (3) one remedy handler per kind in the reconciler. The user: "push the refactor to m7". M6 ships without them; M7 does them. |
| D70 | Exploring for extra capacity never fails a soak (2026-10-30, user decision in-session) | Two factions, seed 3333: faction 2's third power block searched for coal (D62) from 142 min and never found it, while the faction met the science bar at 213 min and reached `v1-done` at 252; the 60-min exploring fail-fast stopped the run at 202. Asked how the fail-fast should work, the user chose "Exploring for optional growth doesn't count": only exploration for something the factory can't run without (a first power block, a missing ore) starts the clock. The mod tags each search `required` or `extra capacity` (extra capacity when the faction already has a built node or bootstrap site making the item searched for; `shared/explore-need.ts`), and `soak.py` starts its `exploring_minutes` clock only for required searches. |
| D71 | Two M6 findings deferred to M7 (2026-10-30, user decision in-session) | The user: "yes put both of those suggestions to m7". (a) **Fixed seed 222** (`m6-fixed10-845a46b`): cluster 1's iron smelter cannot grow (blocked site), the design caps cluster 1 and plans a parallel provider, yet the green line stays short of iron plates and science holds ~18/min to the cap; growth also keeps retrying the blocked tile after the provider is marked short. (b) **Make before break for evicted pole lines** (two factions, seed 222): a goal that evicts a pole line (B37) places the replacement poles with the rest of its build, leaving modules unpowered meanwhile (~30 game-min there); proposed remedy: place the replacement poles before any other entity of the build. Neither blocks M6 acceptance. |
| D72 | M7 goal and order (2026-10-30, user decisions in-session) | The user: draft M7 with "whatever refactors and bugfixes you think are still warranted and then the goal is to finish blue science at the same 30/minute rate". M7 refactors first, then builds blue science, and **sets up construction robots and the full mall before the 30/min bar** (the user: "i suspect that the base will be unable to grow fast enough unless its build so it should be implemented before trying to hit the 30/sec bar" (per minute is meant)). This replaces the v1 non-goals for bots and oil (§4) and D20 (steel production is built from M7). |
| D73 | Crude is piped home (2026-10-30, user decision in-session) | Crude oil has no starting-area placement, so it is always outside the start area. The user chose a **long crude pipeline** from the oil field to refineries in the main base (over refining at the field and belting plastic and sulfur home). |
| D74 | M7 research set (2026-10-30, user decision in-session) | The user: "selected red/green and then all blue to not waste time on red green on soaks", and "for red/green keep the important techs but you can skip stuff like shooting speed or damage". Every blue technology (red + green + blue packs) is in the set, except the uranium chain (`uranium-processing` needs uranium mined with sulfuric acid), plus every red/green technology except combat-only ones. The set is still derived from prototypes at runtime (D30). |
| D75 | M7 acceptance bar (2026-10-30, user decision in-session) | The same pass rates as v1 (≥ 18/20 random seeds, ≥ 9/10 fixed seeds, two factions), with the time limit raised from 8 to **16 game-hours**. The pass rule counts packs **used** by the labs, not packs made (user, in-session 2026-12-24: "Keep packs used"). |
| D76 | Verified provider handover is removed (2026-10-30, user decision in-session; resolves D64) | The user approved removing `strategy/handover.ts`, `planAdoption`/`adoptRoute` and `abandonParts(adopt)` in the M7 refactor. Depletion paths (D55 worked-out mine, P36 low coal, D54 burner outpost) use the provider-group rule: build a parallel provider, then retire the old one. |
| D77 | Construction robots, both kinds (2026-10-30, user decision in-session) | The user: "i do want a construction robot build set up when it's unlocked", and chose **both** a roboport network over the base (the mall fills provider/storage chests; robots build ghosts in coverage) and personal roboports on the crew (modular armour, for work outside coverage such as the oil field). |
| D78 | Advanced oil processing with cracking (2026-10-30, user decision in-session) | Robots need lubricant, which needs heavy oil. Once `advanced-oil-processing` is researched, refineries switch to it; heavy oil feeds a lubricant plant and the rest is cracked to light oil and then to petroleum gas. |
| D79 | The mall builds everything the faction builds with (2026-10-30, user decision in-session) | The user: "mall expansion to include everything we use to build with". On the mall's form the user said "You can prototype generated but curated might make more sense": a generated mall (products derived at runtime from what the factory places) is prototyped on a `proto/*` branch and compared with curated malls; the user then picks. |
| D80 | Engine units for building (2026-11-02, user decision in-session) | Approved by the user in-session: an item the crew needs to build with but cannot hand-craft (engine units for pumps) may be taken from the output slots of the faction's own production assemblers making it, at any amount, as the last source (`module-out` supply points; agent proposal from M7c.8, seed 11 minute 657–743). The user added: "having a engine supply point would be appropriate as well": engine-unit assembler rows get a buffer depot like gear rows (D51 (1) extended; setting `module-buffer-rows`, default `iron-gear-wheel,engine-unit`). |
| D81 | A central oil complex (2026-11-03, user decision in-session) | The user chose, for advanced oil processing with cracking (D78), **one generated oil-complex module**: advanced-oil refineries, heavy→light and light→petroleum cracking and a lubricant plant, with crude and water piped in and petroleum gas and lubricant piped out to consumer modules (plastic, sulfur, sulfuric acid and batteries, electric engines). The other options were fused blocks with their own refineries per product, and a lubricant-only advanced block beside the basic-oil blocks. |
| D82 | M7d scope: in-place upgrades, armour, solar (2026-11-03, user request in-session) | The user added to M7d: (a) **upgrade existing modules in place** once the better entity is researched and in the mall stockpile: red belts (30/s) throughout a belt that needs them, steel furnaces in furnace stacks, assembling machine 2, fast inserters "and such"; steel (medium) power poles so the crew stops mining wood; research mining productivity (the free +10% per level for mines) and research productivity. (b) **Modular armour, batteries and an exoskeleton** so the crew runs faster. (c) **Solar panels and accumulators** where building or upgrading the steam power is too expensive; solar panels "should be able to be pretty easily relocated". The user also noted that assembling machine 2s can be rotated when placing (fluid input side). How each is done (when an upgrade pays, which modules first, solar sizing) is the agent's proposal in the M7 report until the user decides. **User decision (in-session 2026-11-03), on the agent's proposal of entity-for-entity swap jobs:** "sounds good. just make it eligible for upgrade just like growth, so it also upgrades upstream and such or pulls in more input": an upgrade is a way to grow a module in place, offered like expansion units (`growableInPlace`); the extra output raises the module's draw, and the supply pass grows, upgrades or forks its providers (or pulls in more input) as it does for any growth. |
| D83 | M7d scope: cliffs and landfill (2026-11-04, user request in-session) | The user: "add cliff explosives and destroying cliffs and landfill creation to the end of m7". At the end of M7d the faction researches and makes **cliff explosives** and uses them to **destroy cliffs** that block placement or routes, and researches and makes **landfill** to fill water (lake-cut arms, routes and sites blocked by water). When a cliff or a water tile is worth removing (cost against a detour or another site) and how the crew does it are the agent's proposal in the M7 report until the user decides. **User decision (in-session 2026-11-25):** the crew fills water only within reach of standable land; wider water is routed around (B241, M7 report "Wide water crossings"). The distance was 8 tiles (reach − 2) when the user decided; B245 (2026-11-26, agent change) made it 7 (reach − 3) to match the build walk's reach. |
| D84 | Self-contained blue/robot cells (2026-11-07, user decisions in-session) | From the first blue stage on, every new furnace stack is planned at its maximum feasible size (the input ore lane, rounded to furnace units). Advanced-circuit modules make their copper cable internally; engine-unit modules make their gears and pipes internally; flying-robot-frame and construction-robot production, including the first roboport, are one module. The expansion and growth policy is unchanged: a later stage still grows or forks providers exactly as before. Stage sizing is not changed to the final target (user: "keep as is"). Once the design contains a cell, a production goal is split by dependency layer (raw-ore, raw-coal, raw-oil, raw-water, metals-iron, metals-copper, metals-steel, oil, chemicals, circuits/gears, parts, robot) so each plan carries only its own providers and waits for the previous layer to be built. **Amended 2026-11-09 (user decisions in-session, B175):** the metal layers (iron, copper, steel, other) come before raw-oil and raw-water ("make steel first before hunting for oil": a pumpjack takes steel to craft), and the maximum stack size applies only to stacks smelting ore ("steel doesn't need max size modules"); a steel stack is sized to its need. **Amended 2026-11-10 (user decision in-session, B178, "general rule"):** a `materials` layer before raw-oil holds the providers of build materials the crew cannot hand-craft (worked out from everything the design places, pumps on fluid lines included), when their own unbuilt providers all come from earlier layers: the engine cell, for the crude line's pumps. |
| D85 | Power is one pool (2026-11-08, user decision in-session) | The user: "obviously it should be one large pool." Electricity from every steam block feeds one grid and is planned as one pool: a cluster's steam block is not asked to grow while the **total installed power capacity** covers the design's total need. A per-cluster block can stay below its own cluster's design estimate (e.g. 9 MW built against 15.1 MW allocated) as long as the other blocks' spare capacity covers it. A real pool shortfall still grows a power block as before. |
| D86 | Growth-area weights (2026-10-19 values, applied 2026-11-16, user decision in-session) | The values from branch `b37-pole-eviction` (commit `ce4f9fc`, 2026-10-19, "growth weight defaults set by the user"), which never reached `main` (its D53 number went to another decision). The user chose in-session on 2026-11-16 to apply them: `planner-placement-soft-claim` **2** (was 0.5, D50), `planner-placement-growth-band` **8** (was 4), `planner-placement-growth-band-units` **4** (was 2), `planner-placement-growth-blocked` **20** per blocked unit (was 3), `planner-router-soft-claim` **8** (now **16**, the user's decision, D97). The router value supersedes D59's 10 (D59's decay per growth unit stays). P38's mechanism is unchanged; its values are these. |
| D87 | Buffers on slow products (2026-11-26, user decision in-session) | D51 is kept, with option (c) of the M7 report: the reconciler reads a belt whose producer's own buffer chest is taking items in as "filling", not broken, and repairs nothing (`strategy/reconcile.ts`; `measure.ts` counts what a module's buffer chests take in). The user also asked for smaller buffers on very slow products: a production module's buffer chest gets only the whole stacks that hold `module-buffer-minutes` (agent value 5) of its planned output, at least one slot and at most `module-buffer-slots`; stock rows keep their full slots. |
| D88 | Robot chain first (2026-12-01, user decision in-session on P65) | Now one entry of a table of priority builds, each with everything up its chain (user, in-session 2026-12-27; B572, `strategy/priority-builds.ts`). Approved by the user in-session ("the other two are fine"): (a) the robot-first goal ordering (B271) also covers stock rows and every unbuilt row feeding one (B298); (b) the build jobs of such a goal get `factory-build-priority` + `ROBOT_JOB_BONUS` (5), below power (B300). |
| D89 | Diagonal exploration arms (2026-12-01, user decision in-session on P66; extends D62 (2)) | Approved by the user in-session ("p66 is fine"): radar outposts go round robin on 8 arms, N, E, S, W, then NE, SE, SW, NW. A diagonal outpost sits as far along each axis as an axis outpost does along its own (just past the home square's corner); the crew explores squares along the diagonal, not its bounding box. `acc12` seed 555555 missed a crude field between the N and W arms for 372 game-min. |
| D90 | Organic growth (2026-12-02, user decision in-session on P67) | The user: "growth should look and feel organic. this means placing stuff on the outside of the base, and increasing the amount of space inbetween modules as complexity increases." New modules go on the outside of the base, not into gaps in its core, and the space between modules grows as the base gets more complex. The user also suggested moving blocker belts locally (pin a stretch of the belt's start and end and route just that part around), noting it is more flexible but more complex and bug-prone; the plan for it is P67 (proposed). |
| D91 | Mall efficiency is the M7 throughput fix; soaks may raise the crew (2026-12-02, user decision in-session) | After the agent reported that blue science capped at ~6/min because the 2-member crew spends ~2-3% of its time placing and most of it walking, hauling materials from machines across the base and hand-crafting, the user: "for benchmark mode you can increase the amount of crew but the actual solution is to make the mall better and more efficient". (a) Soak/benchmark configs may set a larger crew (`crewSize`); D3's default (2) is unchanged. (b) The fix is a better, more efficient mall (building items made near where the crew picks them up, less hand-crafting and hauling). The soak crew size and the mall design are agent proposals until the user decides them. |
| D92 | Restore supply first (2026-12-05, user decision in-session) | Asked whether goals that restore a running-out or lost supply may jump the goal-order holds (seed 3333: the copper supply was dead 4.7 game-hours while its replacement waited 1.5 h behind a power build and 1.8 h behind other production), the user chose "Yes, restore supply first": a goal that replaces a depleting provider, or feeds a built module that lost its only feed, starts ahead of the queue even while power, labs or other production goals build; done properly, with unit tests and soaks on several seeds (B330). |
| D93 | The small blue stage ends once the robot technologies are researched (2026-12-05, user decision in-session) | Asked how the approved 10-blue stage (P46, "so the robot techs get researched before the base grows to 30") should end, given that the agent's 120-game-minute timer (P59, unapproved) kept the blue chain sized for ~10/min until 12.7 h on seed 44444 while the research goal needs ~5,100 blue packs by 16 h, the user chose "When robot techs are done": once a stage's packs are automated and the technologies unlocking the roboport and construction robots are researched, the stage ends and the next stage's rates are planned. The timer stayed as the fallback until 2026-12-30, when the user had it deleted with its setting (in-session: "yes you can close out that group"): it never ran in the 26 newest long games. |
| D94 | A goal relieving the science chain's measured bottleneck goes first (2026-12-05, user decision in-session, P69) | Asked how a goal that relieves the measured bottleneck of the science chain should be ordered (b329r seed 44444: the parallel advanced-circuit block waited 2.4 game-hours behind ten production goals and radars while the first block ran flat out), the user chose "Bottleneck goes first": a goal adding a new provider of an item for a built consumer that feeds the labs, still lacks that item (missing share ≥ the reconciler's `minActive`, 0.1) while a built provider of it into that consumer runs flat out (working ≥ `busyShare`, 0.85), starts ahead of the queue like D92's restorations, together with the goals upstream on its chain, sharing D92's one-at-a-time urgent turn. |
| D95 | An oil complex burns its surplus petroleum as solid fuel in a steam block of its own (2026-12-06, user decisions in-session, B336) | Asked how an oil complex's by-products should be handled when it runs for another output (seed 44444: a lubricant-only complex's petroleum had no consumer, backed up and stopped the refinery, so no lubricant), the user chose "Solid fuel to boilers" over moving petroleum consumers to the complex or one complex for everything; asked how the solid fuel reaches boilers, the user chose "Its own steam block" (one item per belt, D23) over mixing it into coal belts. The burner's sizing load (0.5) is an agent guess. Tested on the seed-44444 save (`b336v`, 2026-12-06), the burner was built but the grid ran at 18% load, so it burned 0.13 of 0.23 solid fuel/s and its row backed up 75% (the surplus, ~2.8 MW, is about the whole factory's draw); asked again, the user chose "Burner + overflow chest": what the boilers do not take goes into a chest at the end of their fuel belt (it blocks again once the chest is full; nothing empties it). |
| D96 | A module is sized for the crew's measured draw from its depot (2026-12-06, user decisions in-session, B337) | Asked how construction and science should share materials (b335f/b335h: after the robot technologies the roboport rollout planned 38-97 roboports; the crew took their advanced circuits, steel and engines from the science lines' depots, and blue science fell to 0-4/min), the user answered "more production", then chose "size for crew draws" over planning the rollout's materials as stock ahead; told that a depot inserter sits upstream of the module's port (so a drain still takes the whole output while it lasts, and sizing only shortens it), the user chose "size only, as chosen" over also making depots yield to the module's consumers or taking from stock rows first. The draw window (10 game-minutes) is an agent guess. |
| D97 | Growth that does not rip up lines (2026-12-06, user decision in-session: "go with the recommendations") | Asked for a more flexible belt system after the B242/B342 cap kept refusing growths (a growth survey of two 8-10 h saves: 78% of what a one-unit growth picked up was other modules' trunks, ~55 entities per game-minute to rebuild), the user approved the agent's recommendations from the prototype write-up: (1) every expandable generator is fed at its head, so tail growth moves no port (B344); (2) a growth reroutes only the module's own tap legs, with the whole tap group as the fallback (B343), and later a trunk into the module is cut only past its last foreign junction; (3) other modules' growth ground costs more to route over (`planner-router-soft-claim` **16**: the user's own decision, confirmed in-session 2026-12-30: "i already made that decision to set to 16"); (4) the B342 cap stays as a safety net; (5) a main bus, city blocks and trains wait until after M7. |
| D98 | The crew takes from mall suppliers first (2026-12-07, user decision in-session) | Told that on seed 11 both blue engine rows took steel from a steel smelter that also supplies the mall (`steel-plate>stock:medium-electric-pole`), whose buffer chest the crew kept emptying (blue 2.7/min for 2 game-h), the user answered: "if there isn't enough steel production then make more steel for the crew to take; add a priority withdrawal for that buffer vs the others", and chose "crew takes from it first": when the crew needs an item, it takes it from the buffer of a module that supplies the mall (a stock row or a stock row's provider) before any buffer of a module that feeds production; a production module's buffer is the last resort (`jobs/take-rank.ts`, supply kind `buffer-prod`). The mall supplier is sized for the crew's draw (D96/B337). Extends D96, where the user had chosen sizing only. |
| D99 | A short provider's excess goes to built providers with spare first (2026-12-07, user decision in-session) | Told that seed 44444's sulfur row and an oil complex ran on a one-pumpjack crude field while an 8-pumpjack field ~30 tiles away had half its pumpjacks stopped on full outputs, and that the design answered with a parallel field ~1240 tiles out, the user approved ("yes that's fine") the proposed rule: when a built provider that cannot grow (`providerShort`) is short, what it can't carry goes to built providers of the same item with spare (`sharing.spare`, after new consumers' taps), joining the port's existing belt or pipe; only the rest gets a parallel provider (`design.ts` `shortToSpare`). Item-agnostic. |
| D101 | The crew drives cars while exploring (2026-12-08, user request in-session: "i want the crew to use cars while exploring") | Each crew member fetches a car (`crew-vehicle`, default `car`) once its recipe is enabled, plus fuel for it (`crew-vehicle-fuel` coal x `crew-vehicle-fuel-count` 20, topped up below half), as equip jobs; both stay in its pocket. A walk at least `crew-drive-min-tiles` (100) long is driven like a player would: the member asks the pathfinder for a route the car fits, places the car beside itself, fuels it, drives the route with `riding_state`, then stops within 8 tiles of the goal, gets out and picks the car up again (`character/drive.ts`). No car route, a stuck car or a cancelled action ends the drive where the member is and it walks on. The rule is distance-based, so it also covers any other long trip (far mines), not only radar outposts. How it is done (settings, thresholds, steering) is the agent's proposal until the user decides. Measured (T2, 2026-12-08): 18 trips of ~320 tiles on seeds 3333/11/44444 took 41,884 ticks walking and 24,371 driving (-42%); 17 drove, 1 found no car route and walked; none stuck. |
| D102 | Outpost radars explore their whole range (2026-12-09, user request in-session: "have the radar generate the entire large range") | A radar charts nothing for a player-less force (D62), so an outpost radar used to count only its nearby square (7x7 chunks) as explored, plus one chunk per sector scan (~33 s). Now a powered outpost radar's whole sector range (game data: 14 chunks around its own, 29x29 chunks, ~928 tiles across) is generated and becomes explored ground at once; the resource check covers that range. Ground still generating when the outpost's wait ends stays unknown. Arm spacing (`ARM_FIRST` 400, `ARM_SPACING` 200) is unchanged, so neighbouring outposts' ranges overlap. |
| D103 | **Replaced by P143 (user, in-session 2026-12-28): the plant grows in place.** A short oil complex is rebuilt larger, not copied (2026-12-09, user approved in-session: "I would rebuild into a larger complex usually"; scoped the same day: "keeping the existing work is better, but only for oil since it can't be grown") | An oil complex has no growth unit (its crackers per refinery are fractional, so it has no repeating unit). When a built one falls short, the factory regenerates it at the needed size and replaces it, instead of planning a parallel complex with its own water, power and crude routes (b376p71 seed 3333 at 15 h: single-refinery complexes). A parallel complex stays the fallback when the rebuild cannot be placed. Every other module keeps its existing work: modules with a repeating unit grow (engine cells and chem rows got one, 04ceda4), and the rest keep the parallel-provider rule (B60). |
| D104 | Dead crew members respawn (2026-12-17, user approved in-session: "Respawning dead crewmates is fine on a cooldown, just like in the actual game") | A crew member who dies is replaced, like a player's respawn: a new engineer appears at the faction's spawn (the position its crew was created at) `crew-respawn-seconds` after the death, with an empty inventory (the old inventory stays in the corpse). The dead member's open equip jobs end; the new member gets its own. Before this, B377's deaths left the crew short for the rest of the game. The delay value (10 s) is the agent's proposal until the user sets it. |
| D105 | Stacked crew members step apart by a short teleport (2026-12-17, user approved in-session: "Teleport is fine if that's the best way to resolve the bug") | An exception to D2's "teleport exists only as a debug option", for one state a player can never be in: two characters overlapping (characters walk through each other). When a walker's path request fails while another character overlaps it, it teleports to the nearest spot the pathfinder can start from, at most `UNSTACK_TILES` (3) away (B378, `character/walk.ts` `unstack`). Walking out is not possible: the engine refuses the path request while another character stands on its start (engine test "B378 finding"). |
| D106 | M8 is fast blue science, with train outposts (2027-01-01, user decision in-session) | The user: "for m8, I want to get every blue science to under 5 hours, [...] finish up any bug fixes. I would start with trying to more optimally place modules and belts so that less resources are used and better mine planning. I also want train outposts working." So M8 has four parts: (1) blue science within 5 game-hours on every map; (2) first, modules and belts placed so that fewer resources are used, and better mine planning; (3) working train outposts (until now a later phase, §8); (4) the open bugs finished. **The bar (user, in-session 2027-01-01: "Yes 30/min goal, but not the completed science tree."):** at least 30 red, 30 green and 30 blue science a minute within 5 game-hours; the research set does not have to be done by then. **Maps (user, in-session 2027-01-01):** "Milestone means 10 fixed seed maps, 20 random seeds, and the two faction games." Asked in the same question whether the rate is held over 30 minutes as in M7: "Sounds good." The same message: "keep it simple, and try to avoid special rules for certain parts of the system." The wording for trains and resources in §8 M8 is still proposed. Biters and defence stay a later phase on their own branch. |

## 3. v1 Definition of Done

All three must hold:

1. **Sustained throughput:** from a fresh random seed (vanilla, biters off), each faction with the default crew
   reaches **≥ 30 red + 30 green science/min sustained over 30 game-minutes** within **8 game-hours**.
   The target must pass on **≥ 9 of 10 fixed CI seeds** and **≥ 18 of 20 random seeds**.
2. **Research:** each faction autonomously researches **every red/green technology reachable without steel
   production or crude oil** (D30). The set is derived from prototypes at runtime, never hardcoded
   (`mod/src/strategy/research.ts`). A technology is in it when it is not hidden, all its prerequisites are in
   it, and either (a) every research-unit ingredient is one of the configured packs (`research-science-packs`,
   default red + green), or (b) it is a trigger technology whose trigger is a plain craft/build/mine trigger on
   something not in `research-excluded-triggers` (default `steel-plate`, `crude-oil`). Orbit, space-platform,
   spawner-capture and scripted triggers are out. In vanilla 2.0.77 that is **42** technologies: 39 researched
   with packs plus the `steam-power`, `electronics` and `automation-science-pack` triggers. It excludes
   `steel-axe` (craft 50 steel plates), `oil-processing` (mine crude oil) and the 22 pack technologies behind
   it. A T2 test pins the count.
3. **Looks like a player base:** timelapse renders are approved by the user in the final v1 milestone report.
   Modules should be recognisable, belts tidy, and there should be no belt spaghetti through other modules.

Also required throughout:
- **No permanent stalls.** A stall is no planner progress for 15 game-minutes. Any stall must be detected,
  logged with a reason, and recovered from by re-planning.
- **Determinism:** the same seed and config produce an identical state hash at tick N. Save, load and
  continue produces the same hash as an uninterrupted run.
- **Space Age smoke test:** with the DLC mods enabled on Nauvis, the mod loads and an AI crew reaches first
  electricity.

All numbers in §3 are initial guesses. Tune them via the spec-change process (§10) with evidence.

## 4. Non-goals for v1

Out of scope for v1: biters, turrets, walls, combat, faction diplomacy, trains, bots
(construction and logistic), oil and anything past green science, Space Age planets, modded recipe support
(it should be data-driven but is untested), LLM strategist, human–AI interaction UI beyond a debug overlay,
and recruiting new crew members.

## 5. Architecture

```
┌────────────────────────────── per faction (LuaForce) ─────────────────────────────┐
│ Strategy   recipe graph + tech tree → Goals ("12 red sci/min", "research X")        │
│     ↓                                                                               │
│ Base Planner   goals → ModuleInstances on real terrain + belt/pole/pipe routes      │
│     ↓          (LayoutPolicy, module library, sites, A* router, power planner)      │
│ Build Plan     ordered entity placements + deps + material bill                     │
│     ↓                                                                               │
│ Job Board      decomposes into Jobs: gather, craft, haul, place, fuel, clear        │
│     ↓          assigns to crew members (claims, priorities, reach-aware batching)   │
│ Character Controllers (one per body): Action state machines                         │
│                walk(path) · mine(target) · craft(recipe,n) · place(item,pos,dir)    │
│                insert/take(entity,item,n) · pick-up(entity)                         │
└─────────────────────────────────────────────────────────────────────────────────────┘
Shared services: Scheduler (tick budget), Telemetry, Debug overlay, Prototype index
```

### 5.1 Character Controller (the baritone layer)

There are no `LuaPlayer`s. Each crew member is a bare `character` entity on the faction's force.
The controller drives it only through player-equivalent APIs:

- **Walk:** `surface.request_path` (async, the result arrives via `on_script_path_request_finished`). Follow
  waypoints by setting `character.walking_state` each tick. Detect stuck movement and re-path. If the pathfinder finds no path from where the character stands
  (e.g. wedged in the 0.6-tile gap between two machines, which the grid pathfinder treats as blocked), step
  straight to a free spot about a tile away and ask again, up to 3 times, as a player would.
- **Mine:** set `character.update_selected_entity` and `character.mining_state`. Resources, trees and rocks
  are mined at real speed, and products go to the character inventory.
- **Craft:** `character.begin_crafting` uses the real crafting queue and real times.
- **Place:** validate with `surface.can_place_entity` and `character.can_reach`/`build_distance` and the
  inventory count, then remove the item and `surface.create_entity{..., force, raise_built=true}`.
  This is the one place we emulate the player "build" action. Its rule checks must match the player's.
  Filling a ghost runs the same check (ghosts don't collide), then consumes the item and `revive`s the ghost,
  so the entity keeps the ghost's settings, as when a player builds over a ghost.
- **Hand speed:** a placement takes `place-delay-ticks` (default 8) once in reach, `belt-place-delay-ticks`
  (default 3) for belts (D31). Insert, take and pick-up have no extra delay (mining has its real time).
- **Insert / take / pick up:** reach-checked inventory transfers. `take` is strict by default; with
  `allowPartial` it takes whatever is there up to the count, like a player grabbing a stack. Pick-up (mining a
  placed entity) returns the item. Cancelling a craft also cancels the crafts it queued (ingredients return).

M0 is a spike to verify that every one of these works on a character with no attached player.
Fallbacks must still respect parity: the same timing and reach.

Debug options (off by default, never used in acceptance runs): teleport-when-stuck, instant craft, and a
reach multiplier (scales build, reach and resource reach through the character's
`character_*_distance_bonus` fields, the same per-character bonuses research grants).

### 5.2 Job Board (multi-agent)

- A job has `kind`, `target`, `materials`, `deps[]`, `priority`, `claimedBy`, and a `status`.
- Crew members claim the nearest highest-priority ready job. Jobs are batched by locality: a crew
  member places all reachable ghosts from one standing spot.
- Material flow: haul jobs move items between crew inventories and factory chests. In the burner phase,
  gather/craft jobs feed build jobs.
- Planned entities are shown as **ghosts on the faction's force** so humans and renders can see intent.
  Crew members fill them physically.
- Claims are exclusive and all-or-nothing per batch. A failed attempt releases the job with exponential back-off
  and fails it with a reason after `job-max-attempts` (dependents fail too). Transient blocks (a character
  standing in the footprint) and crew death release without spending an attempt. Stockpile takes in flight are
  reserved so crew members don't plan with the same items.
- (M3) Haul jobs come in three payloads: a member's own **haul** of materials for its batch, a **deposit** of what
  it carries into the depot (brain-driven factions empty their pockets between jobs), and a **transfer** that
  moves items from one entity to another. B32 (user, 2026-10-19): a haul takes the batch's materials straight from
  the depot and the faction's **supply points** (bootstrap furnace outputs and chests, a coal pair's surplus, the
  factory's output chests, module buffers), several in one trip, reserved per source; the brain no longer creates
  transfers that shuffle machine output to the depot. Fuel jobs
  also feed ore into furnaces. Deliveries (gather → furnace, craft → depot) insert what fits; leftovers are
  deposited.

### 5.3 Base Planner

- **Real-terrain, compact placement** (replaces the coarse 8×8 grid of ≤ v0.5): placement works on the real
  map and respects obstructions: **cliffs, water, resource patches** (never build over ore the faction will
  need; mining modules are the exception), **trees and rocks** (clearable, at a cost: crew time plus the
  clear job), and the faction's **own existing structures**. Bases are **compact like real play**, grown
  outward from existing production, not modules floating in empty space. The gap between neighbouring
  modules is a reserved **routing corridor** whose width is a **policy parameter** (`LayoutPolicy.corridor`):
  about 1–2 tiles early game, growing later (4, 6, …). The best values are found empirically by tests and
  soak runs (§7), not fixed here.
- **Layout policies (pluggable strategy).** Different game stages and conditions need different layout
  designs, so layout is a `LayoutPolicy` chosen per faction from the stage and conditions (terrain, free
  space, researched tech):

  ```ts
  interface LayoutPolicy {
    id: string;                          // "early-compact", "mid-blocks", …
    applies(ctx: LayoutContext): number; // suitability score for stage/terrain/free space/tech; highest wins
    corridor: { min: number; preferred: number };      // tiles between modules
    moduleSelection: { preferGenerated: boolean; variants?: string[] }; // generator vs curated, variants
    packing: "compact-cluster" | "blocks" | string;    // packing strategy (registered function)
    expansion: "expand-first" | "new-module-first";    // grow an existing module (ModuleDef.expand) vs place a copy
    obstacles: { trees: "clear" | "avoid"; rocks: "clear" | "avoid"; maxClearCost: number };
  }
  ```

  Policies are **data plus small registered strategy functions** (packing, scoring), selected through config
  (§5.7: a per-faction `layout-policy` setting, `auto` by default, or a remote-interface override), so new
  policies can be added without touching the planner and **A/B-tested in soak runs** whose scorecards
  compare policies (§7). v1 ships at least an **early-game compact policy** (compact cluster around existing
  production, 1–2-tile corridors, expand-first, clear trees/rocks under a cost cap).
- **Sites:** modules with `site` set are anchored by terrain (steam block at the shore, mines on a patch).
  Resource patches get mining modules (drills → belt) sized to the needed rate. The smelting and
  production core sits near the patches and grows outward.
- **Router:** A* on tiles with belts, undergrounds (respecting max length) and turns. Belts between modules carry
  one item type (D23, §5.8), so the router does not preserve lane assignment between modules. It only respects
  which side of a port a belt must arrive on (`Port.side`). Rip-up-and-reroute when a route fails. Routes must not cross module footprints.
- **Power:** steam power module(s) sized to the demand, plus a pole-network planner (MST over consumers,
  pole reach-aware).
- **Splitting and merging:** splitters for fan-out to multiple consumers.
- **Incremental expansion:** existing modules are never torn down in v1, only added. Growth either
  **expands an existing module** along its declared axis (`ModuleDef.expand`, e.g. lengthen a smelter column)
  or places a new copy; the active `LayoutPolicy.expansion` decides which is tried first.

### 5.4 Module Library

Module = a blueprint plus metadata:

```ts
interface ModuleDef {
  id: string;                  // "smelt-iron-24f-yellow"
  source: "curated" | "generated";
  provenance?: string;         // save name / URL / author, for attribution
  footprint: { w: number; h: number };
  entities: BlueprintEntity[]; // normalized to origin, north-facing
  ports: Port[];               // where belts/pipes/power attach
  recipe?: string; machines: { name: string; count: number }[];
  rates: { inputs: Rate[]; outputs: Rate[] }; // items/s at full speed
  requiresTech: string[];      // must be researched before use
  rotatable: boolean;
  site?: "shore" | "resource-patch"; // terrain-anchored modules (steam block at the shore, mines on a patch)
  params?: Record<string, number>;   // generator parameters (e.g. furnace count) for source = "generated"
  expand?: ModuleExpand;             // makes the module auto-expandable (a curated module promoted to a generator)
}
interface ModuleExpand {
  unit: { footprint: { w: number; h: number }; entities: BlueprintEntity[] }; // the repeatable slice
  axis: "x" | "y" | ("x" | "y")[];   // growth direction(s), in module-local coordinates
  maxUnits: number;                  // cap (belt throughput, corridor length, …)
  perUnit: { rates: { inputs: Rate[]; outputs: Rate[] }; machines: { name: string; count: number }[] };
  ports: "shift" | Port[];           // ports move with the far end ("shift") or are given per unit
}
interface Port { id: string; kind: "belt-in"|"belt-out"|"pipe-in"|"pipe-out"|"power"|"chest-out";
  pos: {x:number;y:number}; dir: Direction; item?: string; // single-item (D23)
  side?: "left"|"right"; } // which side a belt must arrive on (side-loading), if it matters
```

Fields added in M4a (accepted by the user 2026-10-14, M4a proposal P2; the code's `mod/src/modules/types.ts` is
the reference):

- **Port kind `chest-out`:** a chest the crew empties (malls). `power` is a small pole *inside* the module: **modules
  carry their own small poles** (periodic, so growing never moves one), and the planner's pole network connects to
  the `power` port.
- `generator` (generator name for generated modules), `recipes` (every recipe run inside), `mirrorable` (false when
  the layout depends on handedness), `notes` (normalisation notes).
- **`anchor`** for site modules: `water` rectangles (shore: must be water, the footprint land) and `miningAreas` +
  `resource` (patch: drill mining areas that must cover ore).
- **`upkeep.fuel`:** burners the crew must refuel by hand (not fed from a port).
- **`Rate.kind`:** `item`, `power` (`electricity` in W) or `research` (`research-unit`/s).
- **`ModuleExpand.insertAt`:** the coordinate on the axis where units are inserted (entities and ports beyond it shift).

Pipelines (`tools/modules/`, Python or TS, run offline):
1. **Import** from three kinds of source. Every module records `provenance`.
   - **Blueprint library:** `~/.factorio/blueprint-storage-2.dat` is an undocumented binary format. No 2.0
     parser decodes blueprint bodies (a Go decoder reads the book structure and labels only). A mod can export
     the library through `LuaPlayer.blueprints` / `LuaRecord.export_record()`, but **only in the graphical
     client**: headless has no player library. The export mod exists on the `proto/module-sourcing` branch
     (`tools/modules/library-export-mod`; not in this checkout). The library holds 195 blueprints (5 large late-game builds plus a
     ~190-blueprint balancer book) and **no early-game modules**, so it is not a module source. The balancer
     book may help the router later.
   - **Built bases in saves:** load the save with a dump mod, export entities, and cluster them into candidate
     modules (connected components of machines + inserters + belts by recipe). Proven on
     `proto/module-sourcing` for furnace columns, assembler rows and direct-insertion chains.
     **2.0.77 refuses saves older than 1.0** (its minimum map input version is 1.0.0). Pre-1.0 saves need
     conversion through official 1.1 headless first (and maybe 0.18 before that, if 1.1's own minimum input
     version is above 0.17). Old headless builds are downloadable from factorio.com; no Steam beta is needed.
     Save inventory (versions verified by loading where marked ✓, 2026-10-14):

     | Save(s) | Version | Mods | Use? |
     |---|---|---|---|
     | `My First Base*`, `My First Based1–13*`, `MyFirstBase14/15/15.2` | 0.16–0.17 (`MyFirstBase15.2` is **0.17.43** ✓) | vanilla | yes after 1.1 conversion (latest of the series first) |
     | `Caden`, `Mazeorio` | 0.16–0.17 (unverified) | vanilla | yes after 1.1 conversion |
     | `1.17 Base` (**0.17.34** ✓), `Kevins Base` (**0.17.68** ✓), `Multiplayer`, `Campain` | 0.17.x | vanilla | yes after 1.1 conversion |
     | `FactorySimulator2024` | 1.1.109 ✓ | QoL only (YARM, helmod, Bottleneck…) | yes: loads directly, 131k entities (megabase-ish; machine tiers need downgrading) |
     | `minecraft` | 2.0.47 ✓ | aai-loaders + QoL | **no**: it has no crafting machines |
     | `space-exploration` (actually Space Age) | 2.0.28 ✓ | Space Age | yes, loads without `space-age`; Nauvis early-game builds only |
     | `The modded planet` | 0.16–0.17 (unverified) | alien-biomes (cosmetic) | yes after 1.1 conversion |
     | `warptorio`, `warp drive` | 2.0.47 | warp gameplay mods | no |
     | `py`, `_autosave1–3` | 2.0.76 | Pyanodon | no (recipes changed) |
     | tutorial/campaign autosaves | 0.17 | campaign | no |

     The dump format is version-independent JSON. Old layouts need **normalization to 2.0** (entity renames,
     which 2.0's own migration does on load, plus recipe and ratio checks) and to v1 tech (AM1, stone
     furnaces), which changes rates. Validation (step 4) is the final judge.
   - **Online:** factorioprints, factoriobin and similar sites are fine for prototype modules. **Attribution is
     mandatory** (author, URL, licence if stated) in `provenance` and in `data/modules/ATTRIBUTION.md`.
2. **Tag:** infer ports automatically: belts leaving the footprint and the item type from the recipe. A
   human-readable review file is produced for anything ambiguous.
3. **Filter:** drop modules that need tech beyond v1 (bots, beacons, modules, oil).
4. **Validate:** every module gets an in-game test. It is stamped into a lab, fed exactly its declared input rates,
   and once its outputs reach a steady state it must reach ≥ 90% of its declared output rate (malls: of the plate
   value of all products, plus a product-coverage run). See D33.

**Sourcing recommendation for M4** (from `docs/reports/proto-module-sourcing.md` on `proto/module-sourcing`; that
branch and report are not in this checkout):
curated modules come mostly from **curated early-game blueprints on factorioprints** (small, tileable,
designed ports; attribution recorded, licence "none stated"), plus **smelting columns and intermediates
harvested from saves**, plus the **parametric generators** below. Everything goes through the same
tag → filter → in-game validation gate.

**Module catalog** (estimate: `docs/analysis/module-catalog-estimate.md`):

- A module is a **production unit**, and it may fuse several recipes: smelter column, steam block
  (pump + boilers + engines), red science line (gear → red), green science line (the whole chain from plates),
  circuit block (cable + circuit, 3:2), lab array, mall. Pole networks, pipes and belts between modules belong
  to the planner, not to modules.
- **Parametric generators are first-class**, not just a fallback: about 7–8 for v1 (mine outpost, smelter
  column, steam block, red line, circuit block, lab array, crew depot, and the green line on a template). Only
  about 2–3 layouts are curated: the green-science template, the mall and maybe the steam-block pipework.
  A generic "N assemblers in a row, input belt / inserters / output belt" generator still covers any recipe
  without a module. Generated modules go through the same validation.
- **Generators vs curated modules:** generators are the **default for simple recipes at any stage**, early or
  late. Curated modules are used where a generator can't express the layout (the green-science template, the
  mall, tricky pipework). During planning a curated module can be **promoted to a generator**: when it declares
  `expand` (a repeatable unit plus expansion axis/axes, a unit cap and per-unit rates and ports), the planner
  can grow it in place (e.g. extend a column) instead of placing another copy.
- **Scale by replication, not size variants:** each module defines one base unit (e.g. 12 furnaces, 5 red
  assemblers, 6 green assemblers) and the planner places k copies. Parameter tiers exist only where
  granularity matters (smelter 6/12/24, steam 1–4 boilers).
- The **mall is one fused module** (about 10 AM1 with gears and circuits made inside, fed by iron and copper
  belts) that outputs to **chests the crew empties**. No filter inserters are needed.
- **Belt lanes:** mixed lanes (ore + coal for a smelter column, red + green for a lab array) exist only **inside** a
  module or generator, which merges single-item inputs at its boundary. Ports are single-item and belts between
  modules carry one item (D23, §5.8).
- **Site-anchored modules:** `ModuleDef.site` says where terrain fixes the placement (§5.3 Sites), so the planner
  places them by terrain rather than by the packing strategy.
- **Wood** for small electric poles is not a belt resource. The crew gathers it (gather job on trees).
- **Growth after v1 is roughly linear:** about 18–25 distinct modules through blue science, and about 40–60
  through the rocket.
- **No steel production in v1** (D20): steel and everything that needs it are modules of a later tier.

### 5.5 Strategy

- **Prototype index:** read recipes, techs and entities from `prototypes` at init. No hardcoded vanilla names
  except in tests and config defaults.
- **Goal graph:** from the target (e.g. 30 red + green/min) compute the needed rates and walk the recipe graph
  back to raw resources. Then diff against the current production and emit build goals.
- **Phases:** burner bootstrap → first electricity → automated smelting → automated red → labs and
  research → green. These phases come out of the graph and current tech, not a script. Scripted heuristics
  are allowed only for the burner bootstrap if the planner can't express it cleanly. Document them if used.
- **Research queue:** choose techs that unblock goals first, then the remaining red/green techs.
- **Burner bootstrap (M3, `mod/src/strategy/bootstrap.ts`):** the first, simple strategy layer. Each faction's
  brain runs every `brain-interval-ticks` (30) and turns goals into Job Board jobs; the crew does everything
  physically. Entities and items come from prototypes (`strategy/catalog.ts`: the cheapest hand-craftable burner
  drill, burner furnace and chest, the fuel = a resource product with a fuel value, ore → plate furnace recipes).
  Scripted heuristics (allowed here, documented):
  - **H1 goal list:** a depot chest, then burner sites interleaved by resource (lowest built/target ratio first,
    targets from `bootstrap-sites`, default `iron-ore=8,coal=4,stone=2,copper-ore=4`). A fuel resource gets
    self-feeding drill **pairs**, an ore gets a drill feeding a **furnace**, anything else a drill feeding a
    **chest**. The first-electricity kit (`first-electricity-items`, default offshore pump, boiler, steam engine,
    10 small poles) comes once every resource has half its sites; the remaining sites follow.
  - **H2** at most 2 goals in progress, so materials go to the earliest goals.
  - **H3** everything gathered or crafted goes to the depot; crew empty their pockets there between
    jobs. Craft jobs take raw materials; the crafting queue makes intermediates.
  - **H4 demand-driven production:** the materials of active jobs and the goal's items are the demand. A
    shortfall beyond what the depot and the supply points hold (B32: the crew takes from them directly) is met by
    temporary cells, then hand-crafting, then hand-mining (ore goes
    straight into a furnace of its kind), with at most one hand-mining job per crew member.
  - **H5** burners are refuelled below 2 minutes of fuel, up to 8 minutes. Outputs are taken by the jobs that need them (B32), never moved to the depot.
  - **H6** sites go on the patch chosen by distance and size from the depot, on the patch tiles nearest it,
    facing it, one tile apart, on tiles free of trees, rocks and active hand-mining.
  - **H7 exploration:** when a needed resource (or trees) has no known patch, the area around the base is
    generated 64 tiles farther (up to 3 × `scan-radius`) and rescanned. Past that home zone, radar outposts explore (D62).
- **World knowledge:** crew don't chart. At start the chunks within `scan-radius` (128) of the base are generated,
  as for a player exploring, and scanned into resource patches (clusters of one resource, tiles within 2 of each
  other); exploration (H7) and replanning rescan.
- **Stall detection:** progress = plan steps (a goal done, a site part placed, a plan craft done). No progress for
  `stall-ticks` (54000 = 15 game-minutes) logs a stall with a reason (current goal, what the plan waits for,
  failure reasons since the last progress, job counts) and **replans**: every job is dropped, unbuilt site ghosts
  are removed (partly built sites keep their built part and re-plan the rest), the surroundings are rescanned and
  planning starts again from what exists. A stall counts as recovered at the next progress.
- **Space Age compatibility (verified against 2.0.77 data, 2026-10-14):** Space Age does **not** change the
  ingredients of any red/green-chain recipe. It does move belts, undergrounds and splitters into a
  `pressing` category, and electronic circuits and electric poles into `electronics`. So the planner must
  resolve "which machine can craft this" through recipe category → entity `crafting_categories` (and the
  character's own categories for hand-crafting). It must never assume `crafting`.

### 5.7 Configuration

Default to configurable (D18). Settings live in three places:

- **Map/startup settings** (`settings.lua`, startup or runtime-global): faction count; crew size per faction;
  spawn placement mode (`auto-distance` | `fixed-offsets` | `random-ring` | `scenario-defined`) with a minimum
  distance from players and between factions (default 450 tiles, D44) and a resource-richness check radius;
  faction names and colours; diplomacy defaults (neutral in v1); player-parity toggles (debug only:
  teleport-when-stuck, instant-craft, reach multiplier); planner targets (SPM goal, which science packs);
  layout policy per faction (`auto` or a policy id, §5.3) and policy parameters such as corridor widths;
  per-tick CPU budget; telemetry and render-dump interval; **hand speed** (`place-delay-ticks` 8,
  `belt-place-delay-ticks` 3, D31); the **research goal** inputs (`research-science-packs`,
  `research-excluded-triggers`, D30).
- **Spawning (M3):** `auto-spawn` (default on, never under factorio-test) creates `faction-count` factions on the
  first tick. `spawn-mode`: `auto-distance` (default; with `spawn-starting-area`, the first not-yet-generated spot
  on rings from `spawn-min-distance` becomes a map-gen starting point (D32); otherwise generated regions are
  searched for a spot with iron, copper, coal and stone within `spawn-resource-radius`, 96), `fixed-offsets`
  (`spawn-fixed-offsets`), `scenario-defined` (only the `spawn_faction` remote). `random-ring` is not implemented.
  With a starting area, a spawn also needs water within `spawn-water-radius` (96), and a starting lake the engine
  generated before the point existed is repainted from the elevation noise (`spawn-lake-repair`,
  `spawn-lake-repair-min-tiles` 50; P17).
  Each crew member gets the freeplay starter items (read from the `freeplay` remote interface when present, else
  the freeplay defaults); factions start with no research.
- **Measurement and reconciler (M5b, §5.8):** `measure-interval-ticks` (300), `measure-window-samples` (12: a 1-min
  window), `measure-probe-ticks` (600), `reconcile-remedies` (on), `reconcile-warmup-ticks` (18000), `reconcile-confirm`
  (3), `reconcile-cooldown-ticks` (18000), `reconcile-max-remedies` (3). **D35:**
  `layout-smelting` (`compact-core` | `near-ore`; empty = the policy's choice, `compact-core` in `early-compact`).
- **Logistics first (M5c, D36):** `logistics-underground-min-saving` (50 tiles; 0 = off),
  `planner-compare-work-factor` (2: each comparison may use at most twice
  the plan's own routing work).
- **Planner weights (M5d, D50; D59; D86):** `planner-placement-soft-claim` (2, D86), `planner-router-soft-claim` (16, user, D97; D86 had 8, D59 10),
  `planner-router-soft-claim-decay` (0.5 per growth unit, D59),
  `planner-router-bundle-factor` (0.9), `planner-compare-min-work` (5,000).
  B26 (P38, values D86): `planner-placement-growth-band` (8), `planner-placement-growth-band-units` (4),
  `planner-placement-growth-blocked` (20).
- **M6 (v1 target):** `factory-design-margin` (1.1), `factory-lab-sizing` (`mean;max`), `factory-sustain-minutes` (30),
  `factory-shared-providers` (1), `logistics-share-min-modules` (1), `build-stuck-rounds` (10),
  `factory-site-retry-minutes` (5, D60), `factory-power-build-priority` (150, D61).
- **Buffers and bootstrap factories (M5d, D42 / D38):** `module-buffer` (`iron-chest`; empty = no buffers),
  `module-buffer-slots` (2, D51), `bootstrap-factories` (`iron-gear-wheel=1,transport-belt=1,automation-science-pack=1`; empty
  = none), `bootstrap-factory-wait-seconds` (60), `bootstrap-temp-cell-feed-priority` (40, B18; 0 = off),
  `crew-background-crafts` (8 since B304, 2026-12-01, agent value pending the user; was 1; 0 = craft standing).
- **Remote interface** (`remote.call("rival-engineers", ...)`): everything the test harness needs, including spawning
  a faction at a position with a config, pausing a faction, forcing goals, dumping state and reading the
  state hash. Tests and soak runs drive the mod only through this, plus settings.
- **Harness config** (`tools/harness/*.toml`): seeds, map-gen settings, run length, mod config overrides.

Every setting has a documented default that the v1 acceptance runs use. Settings must be read through one
typed config module so tests can override them.

### 5.6 Determinism and engine rules

- All persistent state lives in `storage`. No upvalue or local caches that survive across ticks unless they
  can be rebuilt in `on_load`.
- No `os`, `io`, or wall-clock time. No `math.random`; use `game.create_random_generator` with a seed in storage.
  Lua coroutines are unavailable in Factorio, so long computations are **resumable state machines** run by the
  Scheduler under a per-tick budget.
- Entity references are re-validated (`.valid`) before every use.
- Telemetry output goes through `helpers.write_file` (server-side only, no gameplay effect).

### 5.8 Factory Graph and throughput (interview 2026-10-14)

The planner tracks the whole factory of each faction as a **two-layer graph** stored in `storage`.

**Logical layer: what flows.** Nodes are production units (module instances, each running one or more
recipes; mining outposts; power; labs; sinks such as crew-supplied chests). Edges are item flows with
**planned rate** and **measured rate** (items/s). The planner reasons here: targets, ratios, deficits.

**Physical layer: how it's built.** Nodes are module instances with their **ports**, plus belt
infrastructure: belt segments, splitters, undergrounds and side-load points. Edges are physical connections
with **capacity**, derived from belt tier (yellow 15/s, red 30/s, blue 45/s, so 7.5/15/22.5 per lane) and
from the rates of inserters at the endpoints. Every logical edge maps to one or more physical paths. The
router and throughput checks work here.

**Solver (D21):** a recursive **ratio solver** for v1. The red/green chain has no byproducts or loops.
It sits behind a `Solver` interface so an in-Lua **LP solver** (cf. the Factory Solver mod) can replace it in
P3, when oil cracking and byproducts arrive. Solving is a resumable, tick-budgeted job like all heavy work
(§5.6).

**Topology (D22):** how one producer feeds many consumers is decided by the **LayoutPolicy**. Early
policies use short point-to-point belts. Later policies use per-item trunk lines with splitter taps between
blocks. Policies are A/B-tested in soak runs.

**One item per belt between nodes (D23):** belts transiting **between** graph nodes carry exactly one
item type. Mixed lanes (ore + coal for a smelter column, red + green for labs) are allowed only **inside** a
module or generator, which may merge single-item inputs at its boundary. So module ports are single-item,
and the router does not need lane-preserving routing between modules. It only respects which side of
a port a belt must arrive on. (This replaces the earlier "router must preserve lane assignment" note.)

**Capacity overflow (D24):** when planned demand on an edge exceeds its usable capacity, the planner may:
(1) **upgrade the belt tier** once researched, (2) **add parallel belts / routes**, or (3) **create new
producers and new connections**, building another production cluster sized for future growth rather
than stretching one supply line. Picking between them is a policy decision. Fused modules still use
direct insertion internally; that's a module design choice, not an overflow remedy.

**Utilization target (D25):** edges are planned up to a configurable fraction of nominal capacity,
**default 100%** (was 99% until B559). Measurement plus reconciliation (below) catches the cases where real throughput
(compression gaps, inserter timing) falls short. Soak scorecards report how often that happens, so the default
can be tuned with evidence.

**Plan vs reality (D26):** nodes and edges store planned and **measured** rates. Measurements are sampled
every few game-seconds (configurable) from machine output counters (`products_finished` deltas), inserter
and belt sampling at ports, and input/output buffer fullness. Per-faction flow statistics are too coarse;
we need per-module numbers. The reconciler classifies each node: *ok*, *starved* (input shortfall,
traced upstream to the root cause), *backed up* (output blocked), *unpowered* or *unfuelled*. A node short only of what the crew
supplies by design (hand-fed labs before their pack is automated) is *expected* (D49): neutral, no root cause, no
remedy. It then
emits replanning goals for the root cause, not the symptom.

**Horizon (D27): staged targets with headroom.** Plan and build for the current stage target (e.g.
30 SPM in v1), but size trunk belts and reserve space and corridor width for the next stage target (default
2×, configurable per policy). Build incrementally toward it.

**Disruption (D28):** deferred to P2. v1 assumes a static world: no rebuilding destroyed modules. The stored graph
plus build plan is what P2's rebuild will use. Exceptions: bootstrap sites are rebuilt on remaining ore (D43), and
worked-out factory mines expand, move within their patch, or are relocated (D52, D55).

**Visibility (D29):**
- **Graph export:** the graph (both layers, planned and measured rates, node status) is dumped to JSON
  next to entity dumps. `tools/render` overlays nodes and edges coloured by utilization (planned vs measured)
  and status.
- **In-game overlay:** a debug setting draws module boxes, edges, rates and node status using the
  `rendering` API in the live game.
- **Factory-graph window (B16, B40, D53):** a per-player GUI screen (`Ctrl+Shift+G`) beside the overlay: an exact
  module-to-module topology laid out by dataflow depth (not real positions). Distinct logical nodes and their
  actual directed edges remain distinct even when their roles or items match. Explicit fan-in/fan-out shows which
  providers feed which consumers. Selecting a node focuses its immediate neighbourhood and fills an exact
  incoming/outgoing edge inspector; neighbour rows traverse the graph, “Show all” restores the full topology and
  “Locate selected” jumps to the module in the physical base. Nodes and edges retain reconciler status,
  measured/planned rates, probe verdicts and cause information.
- **Review toolbar and reports (B35, B34):** the review hotkeys (Ctrl+Shift+I/G/R) are enabled while spectating;
  a top-left toolbar (sandbox and spectators) opens the inspector, the graph window, the overlay with one toggle per
  registered layer, and the report dialog, which writes a diagnostic bundle (`script-output/rival-engineers/reports/`)
  and saves the game (`_autosave-re-report-*`) for a later diagnosis.

**Testing:** T1 tests cover the solver (ratios for the red/green chain against hand-computed values,
e.g. 30+30 SPM → 3.75 Fe/s, 1.25 Cu/s), capacity math and overflow decisions. T2 tests cover measurement
(a deliberately starved module gets classified *starved* with the right upstream cause), and so does a
lab with a deliberately undersized belt.

**Milestones:** the solver and logical graph come with **M5** (planner). The physical layer and capacity
math come with **M4** (routing). Measurement, the reconciler and the overlay come with **M5**, with scorecard
metrics in **M6**.

## 6. Repository layout (target)

```
/docs/SPEC.md            this file
/docs/reports/           milestone reports (Mx-report.md + renders)
/CLAUDE.md               agent operating instructions (points here)
/mod/                    the mod (TSTL src → build/)
  src/{control,strategy,planner,router,jobs,character,modules,telemetry}/
  test/                  factorio-test integration tests
/tools/
  modules/               blueprint import/tag/filter
  harness/               headless runner, seed sweeps, scorecards
  render/                JSON dump → PNG/GIF renderer
/data/modules/           module library (JSON)
/ci/                     GitHub Actions workflows
```

## 7. Test and autonomy infrastructure

| Tier | What | Where | Runtime |
|------|------|-------|---------|
| T0 | Typecheck and lint (TSTL) | cloud + local | seconds |
| T1 | Pure-logic unit tests (router, planner math, job board) compiled to Lua and run outside the game | cloud + local | seconds |
| T2 | In-game integration tests with **factorio-test** on headless Factorio: character actions, module validation, routing in a real world | cloud + local | minutes |
| T3 | **Soak runs**: fresh seeds, N factions, run at high `game.speed` for up to 8 game-hours. Outputs telemetry JSON, a scorecard, a state hash and render frames | local (long), cloud (short) | ~tens of min |
| T4 | **Determinism**: run the same seed twice and compare hashes. Save at tick N, load, run to M and compare against the uninterrupted run | local + nightly | minutes |

- **Headless binary:** use the official headless Linux build in CI (free, no DLC needed for v1). Locally,
  the Steam install at `~/.steam/steam/steamapps/common/Factorio` (2.0.77, Space Age owned) is used for the
  Space Age smoke test. The user's `~/.factorio` is **never** used for test runs. Use an isolated
  `--config`/write-data dir.
- **Soak harness (M3, `tools/harness/soak.py`, `npm run soak`):** per seed it creates a map (`--create`, biters
  off), runs it with `--benchmark` (as fast as the CPU allows) in an isolated write-data dir
  (`.factorio-test/soak/`), stops early once every faction is done, and writes `out/soak/<run>/scorecard.{md,json}`
  plus entity frames for `tools/render/render.py --gif`. Config overrides reach the mod through a generated
  helper mod calling `set_config_override` at map init; telemetry (`telemetry-interval-ticks`) and frame dumps
  (`frame-dump-interval-ticks`) are mod settings, off by default.
- **Scorecard** (per run, JSON + markdown): SPM over time, research completed, stall events and reasons,
  per-job-type time breakdown, ms/tick (avg and p99), entity counts, router failures.
- **Layout policies:** T1 tests for each policy's pure parts (selection by stage/conditions, packing on
  synthetic obstacle grids, corridor widths, expand-vs-new decisions). T2 tests place and route on **real
  generated terrain** (cliffs, water, trees, existing structures). T3 **policy A/B soak runs**: the same seeds
  with different policies (or corridor widths), scorecards compared side by side (time-to-milestone, SPM,
  router failures, clearing cost, base area).
- **Module validation (D33):** fed at 1.0× declared; steady state = after a minimum warm-up, two consecutive groups
  of 3 sampling windows (30 s, 60 s for slow modules) agree within 3% on each output rate (malls: on their plate
  value) and every input port took its full feed over the last group. Warm-up cap 15 game-min (fast) / 60 (slow).
  Then ≥ 90% per output; malls: ≥ 90% of total plate value (measured over 15 min) plus product coverage (20 min,
  chests capped at one slot). Long warm-ups are tagged `validation slow`.
- **Renderer:** top-down schematic with a colour per entity category (belts show direction) and per
  faction. One frame every 5 game-minutes, assembled into a GIF.
- **Regression gate:** a PR can't merge if T0–T2 fail. T3 scorecards are compared to `main`. A >10%
  regression in time-to-milestone must be explained in the PR.

## 8. Milestones

Each milestone ends with a PR and a report (§9). Acceptance criteria are tests, not prose.

| M | Name | Acceptance |
|---|------|-----------|
| M0 | **Foundations and spike** | Repo, TSTL build, factorio-test running headless in CI. Spike proves walk, mine, craft, place, insert and pick-up on a player-less character, or documents the fallback. Renderer produces a PNG from a dump. |
| M1 | **Body** | Character Controller with all actions, path following and stuck recovery. T2 tests: a crew member walks 200 tiles around obstacles, mines 50 iron ore, crafts 10 gears, places a burner drill on ore and fuels it. |
| M2 | **Crew and jobs** | Job Board with claims and batching. Two characters jointly build a ghost layout of 40 entities from a material stockpile, with no double-claims and no idle time over 10% while jobs exist. |
| M3 | **Burner bootstrap** | From a vanilla start, one faction reaches self-sustaining burner mining of iron, copper, coal and stone plus stone furnaces. Done when the "first electricity" materials have been gathered. |
| M4 | **Modules and routing** | Module library pipeline: generators for simple recipes plus curated modules where needed (≥ 10 modules total), at least one curated module with `expand`, all passing validation. The router connects 5 modules in a lab with no crossings through footprints, **and** the early-game compact `LayoutPolicy` places and routes them on **real generated terrain with cliffs, water, trees and existing structures** (not only clean labs). Factory Graph **physical layer** and **capacity math** (§5.8): T1 capacity/overflow tests and a T2 lab with a deliberately undersized belt. |
| M5 | **Power and planner** | Steam power + pole planner. Recipe-graph planner drives a faction from first electricity to automated red science feeding labs, placing and routing on **real generated terrain with cliffs, water and existing structures** through the active `LayoutPolicy`. Factory Graph **solver** and **logical layer**, **measurement**, **reconciler** and **in-game overlay** (§5.8): T1 solver ratio tests, and a T2 test where a deliberately starved module is classified *starved* with the right upstream cause. |
| M6 | **v1** | Green science, full red/green research, multi-faction runs, all of §3 green on the seed sweep, Space Age smoke test, final timelapses for user approval. Conflict repair relocates only the blocked module and its routes (D47). Factory Graph **scorecard metrics** (§5.8: utilization, starved/backed-up node counts, how often measured throughput falls short of plan). |
| M7 | **Blue science** | Decisions D72–D79, phases P45. Each faction sustains **≥ 30 red + 30 green + 30 blue science/min over 30 game-minutes** within **16 game-hours** and researches the D74 set, on ≥ 18/20 random seeds, ≥ 9/10 fixed seeds and two factions (D75). Crude piped home (D73); advanced oil processing with cracking (D78); construction robots, network and personal (D77), and the full mall (D79) in place before the 30/min bar (D72). Verified handover removed (D76), the D69 refactor and the D71 fixes done first. Determinism, Space Age smoke test and timelapse approval as in v1. |
| M8 | **Fast blue science** | D106. **Decided (user, in-session 2027-01-01):** ≥ 30 red + 30 green + 30 blue science/min within **5 game-hours** (300 game-min); the D74 research set is not part of the bar. Held over 30 game-minutes, on **every** map: 20/20 random, 10/10 fixed and the two-faction games. **Proposed wording, not confirmed:** train outposts: a far ore field is mined, loaded, carried by train and unloaded into the factory without hand-feeding, built by the crew, in a full game. Fewer resources: belt tiles and crew walking/hauling per game fall against the M7 baseline (`docs/reports/M8-report.md`). Determinism, Space Age smoke test and timelapse approval as in M7. |
Later phases (P3, oil, blue science and bots, became M7): **P2** biters + defense (turrets, walls, ammo
logistics) · **P4** inter-faction diplomacy and war
(Biter Battles-style arenas as test maps) · **P5** Space Age · optional **external strategist**
(LLM over RCON) for server-only experiments.

**Deferred to M7 (D64):** decide whether verified provider handover is needed at all, or refactor it to fit the
provider-group model. It is kept in M6 and its evaluation is not part of v1 acceptance.

**Deferred to M7 (D71):** (a) fixed seed 222's iron shortfall when cluster 1's smelter cannot grow; (b) make before
break for evicted pole lines (replacement poles placed first).

**Deferred to M7 (D69):** the conditional-logic refactor from the 2026-10-29 audit (typed planner failures with one
constraint store, node fields instead of role-string parsing, one reconciler remedy handler per kind).

## 9. Agent operating model

- Work milestone by milestone, on branch `mN-<slug>`. Commit freely. Open one PR per milestone.
- **Stack the PRs.** Each milestone branch starts from the previous milestone's branch, not from `main`, and
  its PR targets that branch. Work can continue on M(N+1) while the M(N) PR waits for review. When a lower PR
  merges, rebase the stack onto `main` yourself and retarget the next PR. The user should only ever need to
  review and merge, never resolve conflicts. Keep at most one open PR per milestone. No side PRs for small
  fixes: fold them into the current milestone branch.
- **Prototypes go on separate branches** named `proto/<topic>` (e.g. `proto/headless-character-api`,
  `proto/router-astar`), branched from wherever is convenient. They are throwaway: no PR, no review. Write up
  the findings in the milestone report, and re-implement whatever survives cleanly on the milestone branch
  rather than merging the prototype. Delete stale `proto/*` branches once their findings are recorded.
- **Milestone report** (`docs/reports/MN-report.md`, linked in the PR) contains: what was built, acceptance
  test results, the scorecard summary, renders and timelapse, deviations from spec, **questions for the user**,
  and the plan for the next milestone.
- **Questions don't block.** When the spec is ambiguous, pick the most conservative reasonable option, record
  it under "Assumptions" in the report and keep going. Stop and wait only for decisions that are hard to
  reverse or that change §2 or §3.
- Never weaken an acceptance test to make it pass. Changing an acceptance threshold is a spec change.
- **Long runs belong to the manager (user, 2026-10-19).** A subagent's prompt cache expires after 5 minutes, the
  manager's after an hour, so a subagent never runs or waits on anything that can take longer than about 5 minutes:
  soaks, acceptance rounds, the full T2 suite (parallel or serial, over 5 min since 2026-10-19), benchmarks. It may
  run unit tests and filtered T2 tests (`npm test -- "pattern"`) covering what it changed. For a longer run it commits, returns the exact command and what to look for, and the manager runs
  it and briefs a **new** agent with the result. The manager never resumes a finished agent (user, 2026-10-19).
- **Finishing a task (user, 2026-10-15; amended 2026-10-19).** The working agent runs the unit tests and the filtered T2 tests for
  what it changed on its final code commit, writes its report, pushes and hands off. The **manager** then runs the
  full T2 suite and the single-faction acceptance soak, checks the work-count gate (below), starts the next agent and, in parallel, does the final
  validation: GitHub CI on the pushed commit and the **two-faction soak**. A failure there becomes the first item of the running or next
  agent's work (or a new agent if it is small). Wall-clock numbers from runs that overlap are not
  performance evidence.
- **Performance gates (user, 2026-10-15).** (1) **Work counts** (planner work units, path requests, entity scans,
  jobs, candidates scored, per tick and per run) are deterministic per seed and act as a **soft gate** in every
  validation: a rise beyond a tolerance is flagged in the report, not a hard failure. (2) **Benchmarks** measure AI
  time as a percentage of the update time of a fixed reference vanilla save, benchmarked in the same session, to
  confirm whether a flagged regression is real. The manager runs them when there is time, on an idle machine.
  Absolute ms/tick is informational only.
- Never use the user's `~/.factorio` directory, saves or blueprint file in place. Copy inputs into
  `/tools/modules/input/` first (ignored by git if it contains personal data).

## 10. Spec change process

Propose changes in a milestone report with evidence (scorecards, failing cases). The user approves by
merging the PR that edits this file. Bump the version and add an entry to the changelog below.

## 11. Open questions (for the user)

This section is the **proposal register**, not a list of things the code still has to do. Entries explicitly marked
resolved/approved/decided have moved into §2 and are kept here only for provenance. **“Proposed” means the user has not
formally approved it**; several M6 proposals were implemented to generate evidence and are waiting for that decision.

Quick index as of 2026-11-06, P9–P40 (read the entry below only if it is still open or you need its history; later
entries carry their status in their own heading):

| Proposal | Current status |
|---|---|
| P9 crafting triggers | approved (user, in-session 2026-12-30); crew emulation implemented |
| P12 goal build order | proposed; the M5/M6 design follows it |
| P13 material supply | proposed; superseded in practice by B32 direct sourcing |
| P14 M5 acceptance wording | historical; replaced by P31's measurement |
| P15 port approach tiles | proposed; B45/B57 implement stronger lane/seal checks |
| P22 edge flow probes | approved (user, in-session 2026-12-30); implemented (`strategy/measure.ts`) |
| P26 temporary factories | approved (user, in-session 2026-12-30); implemented (D38/B18) |
| P27 opportunistic crafting | approved (user, in-session 2026-12-30); implemented (D38) |
| P28 soft claims and partners | approved (user, in-session 2026-12-30); implemented (D50/B12) |
| P30 30 + 30 stage | approved (user, in-session 2026-12-30); implemented (M6) |
| P31 sustained-throughput measure | approved (user, in-session 2026-12-30); implemented (M6) |
| P32 shared providers | approved (user, in-session 2026-12-30); implemented (B19) |
| P33 module that cannot grow | approved (user, in-session 2026-12-30); implemented (`power#2`, parallel roles) |
| P34 stuck builds and boxed-in crews | proposed; implemented (B20/B22) |
| P35 bootstrap eviction | approved (user, in-session 2026-12-30); implemented (B15) |
| P36 coal running out | superseded by D54/D55/D64 and the provider-group work |
| P37 no mine-site credit for head growth | proposed; **not implemented** |
| P38 growth bands at placement | mechanism implemented (B26); values decided → D86 (2026-11-16) |
| P40 part of a patch a mine claims | approved (user, in-session 2026-12-30); implemented (B33) |

M7a triage (2026-10-30, agent): every entry below still marked "proposed" is listed with its status in the code and a
recommendation in `docs/reports/M7-report.md` M7a.6. None of them is approved until the user says so.

The proposal entries below are the original text and evidence. M5a proposals (P9, P12–P15; P10, P11, P16 decided
2026-10-15; details and evidence in `docs/reports/M5-report.md`):

- **P9, crafting triggers for the crew (approved: user, in-session 2026-12-30; proposed):** the engine does not fire `craft-item` research triggers for a
  player-less character's hand-crafting (pinned by a T2 engine test), so `automation-science-pack` (craft a lab) never
  completes. The controller emulates the trigger for crew crafts, as it already emulates the build action (§5.1).
- **P10, research before automated science (resolved → D38, changed):** until a pack is automated, the crew hand-craft it and put it
  into the labs, but only for technologies that unblock a goal (`automation`, `electric-mining-drill`); the rest of the
  D30 set waits for automated packs (`factory-hand-feed-labs`).
- **P11, stage 1 target and lab sizing (approved → D37):** default `factory-targets` = 10 red/min; labs sized for the mean
  unit time of the research goal's pack technologies (4 labs). M6 adds the 30 + 30 stage.
- **P12, build order of goals (proposed):** power (steam block + its burner-drill coal outpost) → labs → production
  (gated on the research it needs) → mall → growth; one goal planned at a time on top of the faction's layout, any
  number building.
- **P13, material supply (proposed):** the bootstrap economy keeps supplying every build (hand-craft, collect,
  hand-mine); once science is automated, the curated mall joins the design at `factory-mall-utilization` (0.25) and
  its output chests become the first collect source.
- **P14, M5 acceptance milestone (proposed):** "automated red science feeding labs with research progressing" =
  after hand-feeding stops, the labs complete more research units than the hand-fed packs left in them (+5), and the
  red producer made ≥ 10 packs (`automated-red-science`).
- **P15, port approach tiles (proposed, extends D34/P5):** the tile beyond each belt port's outside tile stays reserved
  for that port's route after placement, so later plans cannot box in an unconnected port of a built module.
- **P16, undergrounds when boxed in (resolved → D36, changed):** when a production or mall goal fails every plan attempt
  without undergrounds (belts can't cross; seed 222 rip-up cycled for 2 game-hours), the technology that unlocks the
  underground belt (`logistics`) becomes a prerequisite of those goals and is researched with hand-fed packs like the
  other unblocking techs. Alternative: always research it before the first production plan (shorter, simpler routes
  on every seed, at about 3–5 game-minutes of extra hand-crafting and research).

M5a.2 proposals (2026-10-15, all **proposed**; evidence in `docs/reports/M5-report.md` "M5a.2"):

- **P17, starting-lake repair (resolved → D44, changed):** a new game queues ~10 chunks around the origin for background
  generation before any script runs, so a faction starting point appended there gets its starting ores but not its
  lake. After generating a starting-area spawn, tiles the surface's own elevation noise makes water but that are land
  are repainted (water/deepwater, as map generation would), only when at least `spawn-lake-repair-min-tiles` (50)
  disagree. A starting-area spawn also needs water within `spawn-water-radius` (96), else the next spot is tried.
  Alternative: register starting points only beyond the queued area (spawns ~450+ tiles out instead of ~336).
- **P18, ground claims (approved → D45):** a faction's reserved tiles (bootstrap sites + 1-tile margin, every adopted plan's
  modules + 1-tile margin, routes, poles) are its claim; other factions' planners, bootstrap site placement and growth
  treat them, and other factions' ghosts, as foreign structures. First come, first served. A finished plan whose tiles
  another faction claimed meanwhile (or a foreign entity stands on) counts as a failed attempt. Open: whether margins
  should count for other factions (they cost space where two factions share an ore field).
- **P19, conflict repair (approved → D47):** before a build's retry
  round and before it counts as built, its parts are checked against the world. A route blocked by another force's
  entity is rerouted (old pieces the crew picks up first, then new ghosts); a blocked module or pole gives up the whole
  goal's location (built entities deconstructed, parts dropped from the layout and graph, the design plans it again).
  At most `conflict-max-repairs` (3) per goal. Refinement left for M6: relocate only the blocked module.

M5a.3 proposals (2026-10-15, **proposed**; evidence in `docs/reports/M5-report.md` "M5a.3"):

- **P20, mixed-ore drill spots (approved in principle, deferred beyond v1 → D63; B6):** today a drill whose mining
  area holds a second ore is never placed (mining modules, growth and bootstrap drills; the minimum fix). The
  sorting-stage extension (filter inserters or a splitter filter off the line into a belt to a consumer or a chest,
  with that belt length in the placement cost; pure spots win otherwise) is approved as a later nice-to-have, not
  part of v1/M6. Not built: no seed in the M5 acceptance set needed a mixed spot, and no implementation is scheduled.

M5b proposals (2026-10-15, **proposed**; evidence in `docs/reports/M5-report.md` "M5b"):

- **P21, reconciler remedies (approved → D49):** the reconciler acts on three root causes only: an **undersized producer**
  (it runs flat out, everything it makes arrives, its consumer still starves) grows by one `expand` unit; a **broken
  route or pole line** (items pile up at the producer and don't arrive; a consumer without power while the steam block
  has spare capacity) gets its missing pieces re-placed by the crew (a `repair` goal); a **crew-fuelled burner** without
  fuel gets an upkeep pass at once. Belts at their capacity, modules whose own inserters limit intake, depleted ore (D28)
  and low demand are classified and reported but not remedied (D24 remedies stay design-time). Each root cause gets at
  most `reconcile-max-remedies` (3) remedies, `reconcile-cooldown-ticks` (5 game-min) apart, and only after a warm-up of
  `reconcile-warmup-ticks` (5 game-min) since the node and its feeders were built. B312 (proposed, agent value pending
  the user): a root cause whose remedies are used up gets them back `reconcile-forget-ticks` (1 game-hour) after its last
  remedy while its node has not recovered. Re-placing missing route pieces
  touches D28 (no rebuilding destroyed modules in v1): it is limited to belts and poles, never machines.
- **P22, edge flow probes (approved: user, in-session 2026-12-30; proposed, extends D26):** a belt edge's measured rate is the flow arriving at the consumer's
  port, counted from belt items' unique ids on that tile (one edge probed at a time per faction, 10 s each), not derived
  from machine counters; node rates come from `products_finished` (crafting machines) or the working share (drills, labs).

M5d proposals (2026-10-16, **proposed**; evidence in `docs/reports/M5-report.md` "M5d"):

- **P25, which modules get a buffer (changed by the user → D51, 2026-10-16: 2 slots; smelter columns, circuit blocks and gear rows):** only **smelter columns**: an inserter in the column's head
  takes plates off the west output belt into an iron chest the crew collects from (before hand-mining or hand-crafting),
  limited to `module-buffer-slots` (1 slot = 100 plates) so it fills up and stops. Not mining outposts (the crew needs
  ore only to hand-feed bootstrap furnaces), not the red line (its packs go to the labs by belt), not the circuit block,
  gear rows or the mall (no free tile on the output belt's side without changing their layouts; the mall already outputs
  to chests), not the steam block or labs. The buffer competes with the column's consumer until it is full (at 1 slot a
  few minutes of half the west row's output). Later: fill it only from surplus with a priority splitter once `logistics`
  is researched.
- **P26, temporary factories (approved: user, in-session 2026-12-30; proposed, D38):** a "chest cell" (chest → inserter → assembler → inserter → chest, two
  small poles, 7×3) per product of `bootstrap-factories` (gears, belts, red packs), planned as a goal of its own once the
  steam block is built and assemblers are enabled, joined to the power network by the pole planner. The crew fills the
  input chest and empties the output chest through the bootstrap economy: collect first, then feed the cell (it waits
  for at most `bootstrap-factory-wait-seconds` of the cell's output), then hand-craft the rest. A cell is deconstructed
  (its small poles stay, as later pole lines may run through them) once the mall's chest makes its product, or for packs
  once the pack is automated; it is never rebuilt.
- **P27, opportunistic crafting (approved: user, in-session 2026-12-30; proposed, D38):** a crew member that hauls materials at the depot for a batch also
  claims up to `crew-background-crafts` open craft jobs, queues them, does the batch and only then waits for the queue
  (usually empty by then) and delivers the products; a craft job picked first takes the next other work along.
- **P28, soft claims and partners (approved: user, in-session 2026-12-30; proposed, D50):** at placement, a module ignores the soft claims of the modules it
  connects to (their ports sit at their growing end, and growth reroutes the connection anyway). With it, 0.5 plans both
  replays that failed in M5c.
- **P29, D36 per attempt (approved → D51, 2026-10-16):** a production or mall plan that fails to route without undergrounds routes the same
  placement with them; if that works, it counts as infinitely shorter and the goal defers to the technology at once
  (instead of after four failed attempts; the four-attempt rule stays as a fallback).

M5c proposals (2026-10-16, **proposed**; evidence in `docs/reports/M5-report.md` "M5c"):

- **P23, how D36 / B2 compare (approved → D50, 2026-10-16):** a production or mall plan made without undergrounds / splitters (their
  technology not researched) routes its *same placement* again with them (routing only, no new placement: at most
  `planner-compare-work-factor` × its routing work, at least 5,000 units). Length = entities placed (belt tiles,
  underground ends, +1 per splitter). Splitter alternative: per item made by several new point-to-point producers, the
  producer nearest to all their consumers is kept and feeds the others' consumers through splitter taps; the dropped
  producers and their own supply chains vanish (the kept one is not re-sized: an estimate). The power node's fuel is
  never tapped (the power goal must not wait for production). When an alternative is at least the setting shorter, the
  goal is given up as *deferred* (not a failure), the technology becomes a prerequisite of production and mall goals
  (hand-fed packs), and after it the goal is planned from scratch (with undergrounds; splitter taps for the recorded
  consumers). A capped or failed alternative counts as no evidence. Alternative: compare full plans (placement too),
  ~10× the extra work.
- **P24, bundling and soft-claim weights (decided → D50, 2026-10-16: settings; placement soft-claim default 0.5, not 0.1):** `RouterWeights.bundleFactor` 0.9 (a tile next to
  another route's belt costs 0.9×); soft claims (D48 (4)) cost 0.5 per tile for routes (a module's own routes are exempt:
  its ports move when it grows) and 0.1 per footprint tile for placement. At 0.5 the placement weight made production
  clusters 10–30% longer in belts and broke two no-underground plan replays; 0.1 is a mild preference.

M6a proposals (2026-10-16/17, all **proposed**; evidence in `docs/reports/M6-report.md` "M6a"):

- **P30, the 30 + 30 stage (approved: user, in-session 2026-12-30; proposed, D37):** default `factory-targets` = `automation-science-pack=10;automation-science-pack=30,logistic-science-pack=30`,
  every stage designed at `factory-design-margin` (1.1) × its target so the measured rate reaches it. Green science
  comes from the curated green line (an inserter has three ingredients, no generator makes it); one line makes 0.28/s, so
  the stage splits into two **production clusters** (D24). Cluster 1 keeps the stage-1 roles (its modules grow in place:
  labs, red line, smelters), cluster 2 is new; one steam block serves both. Labs are sized per stage by
  `factory-lab-sizing` (`mean;max`: stage 1 the mean unit time as D37 says, stage 2 the slowest, 30 s, so the labs never
  cap the 30 + 30 rate). Cluster 1's goals come first (power growth, its green chain, its grows), then cluster 2's labs and
  production.
- **P31, how "30 + 30 sustained" is measured (approved: user, in-session 2026-12-30; proposed, §3):** packs **consumed by the labs** (force item statistics),
  sampled every game-minute; the bar holds once every pack of the last stage averaged at least `factory-pass-rate` (30,
  D75; its own target when that is lower, B612) over
  `factory-sustain-minutes` (30) consecutive minutes (`science-sustained`). With `research-goal-done` that is `v1-done`.
  The scorecard recomputes it from the samples.
- **P32, shared providers (approved: user, in-session 2026-12-30; proposed, B19):** from stage `factory-shared-providers` (1) on and once splitters can be built,
  a new consumer of an item first taps a built producer of it that has spare capacity (its planned output minus what its
  edges carry; the steam block's coal outpost included), else the new consumers of a cluster share one new producer; a
  tap on a built route has the crew pick up the belt under the splitter first. Splitters are researched before production
  when sharing saves at least `logistics-share-min-modules` (1) modules (like D36). No distance check yet: a tap may run a
  long belt.
- **P33, when the factory can't grow a module (approved: user, in-session 2026-12-30; proposed):** a growth whose expansion fails 3 times no longer holds its
  stage; a steam block that can't grow gets a second one (`power#2`) for the excess, labs a second array (`labs+`).
- **P34, stuck builds and boxed-in crews (proposed, B20):** a build whose leftover ghosts placed nothing for
  `build-stuck-rounds` (10, 30 s apart) gives up its location (a growth is abandoned with what stands); a crew member that
  finds no path 3 times in a row picks up the nearest small entity around it and leaves a ghost for it (a player walled in
  by their own build does the same).
- **P35, bootstrap eviction (approved: user, in-session 2026-12-30; proposed, B15, implements D51 (3)):** plans see the faction's bootstrap mining sites as
  clearable ground (like trees); a plan or growth that takes their tiles evicts them: built sites are retired and picked
  up before the build, planned ones dropped, and the bootstrap gets a replacement goal elsewhere. M6a.2 (seed 222):
  the depot is evicted too (an extra depot built over a factory port's approach tiles read as unevictable OWN ground and
  walled the port in for good; the bootstrap rebuilds the depot near the hub), and a retired site releases its tiles as
  soon as it is picked up.
- **P36, coal running out for power and the green clusters (proposed, M6a close-out; hand-off to M6b):** two of the five
  acceptance seeds fail on coal, not on planning. Seed 555555: the first steam block's coal outpost depletes at ~150
  game-min and the steam block starves (D28 defers relocation to P2). Seed 3333: the only coal patch within 168 tiles of
  the hub is ~70% built over (power, bootstrap pairs, earlier outposts) and the new cluster's shared coal outpost has no
  feasible position on four region sizes. Proposed: (a) a depleted (or nearly depleted) coal supply of a steam block
  gets a replacement outpost elsewhere, like D43 for bootstrap sites (an exception to D28 limited to power fuel);
  (b) when a fuel producer can't be placed, the consumers tap the nearest built coal producer and that producer grows
  (or the cluster waits) instead of failing the goal. Not implemented. M6a.2 (seed 222): (a)'s hand-fuelling skips a
  steam block whose fuel producer is currently being grown (the built drills run through the growth) — at the build
  priority it starved the growth's own craft jobs and stalled the stage.
- **P37, no mine-site credit for head growth (proposed, B25):** since B25, `tryExpand(..., "head")` refuses growth that
  would run a belt out of the module, and that covers every mining outpost: its head holds the output port. Placement's
  D52 site check (`firstGrowthCoverage`) still accepts a mine whose only ore-bearing growth unit is at the head.
  Proposed: count the tail only for modules that can't grow at the head. This changes mine placement, so it needs
  replays first. Not implemented (M6 report, M6b.3).
- **P38, growth bands at placement (mechanism proposed, B26; M6 report M6b.6; values decided → D86: 2, band 8, 4 units, blocked 20, router 8, since D97 16):** (a) a module placed in the **near band** of another
  expandable module (its first `planner-placement-growth-band-units` = **2** growth units, on the end `tryExpand` grows)
  pays `planner-placement-growth-band` = **4** per footprint tile on top of the 0.5 soft claim (D50 unchanged); a direct
  partner stays exempt, as from the soft claim (P28): applying it to partners pushed feeders off the smelter's input side
  and broke the seed 11 replay. (b) An expandable non-mining module scores each candidate site by its own near band:
  `planner-placement-growth-blocked` = **3** per near unit that `tryExpand` would refuse there (terrain, ore, other
  modules and their corridor ring, routes, port reservations, interaction tiles, mine and soft claims; units past the
  first refused one count too). Only the near band counts: checking every unit up to the cap (a smelter's band is 20
  tiles deep) and 8 per unit pulled the seed 222 cluster apart and its iron feed failed even with undergrounds. Cost:
  with (b) on, the seed 11 and 3333 stage-1 clusters no longer route **without** undergrounds (a smelter's growth end is
  its input side, which now turns away from ore, so feeds wrap round it); they do route with them, and both seeds decide
  "undergrounds first" under D36 / D51 anyway. Values are guesses tuned on six replays; a soak decides.
- **P39, take from smelter modules' furnaces (decided by the user in-session 2026-10-19: keep the implemented setting, default off, no further work; B36; M6 report M6b.8):** with `supply-module-furnaces` on
  (default **off**), the result slots of built smelter modules' furnaces are supply points too (registered last, after
  buffers and bootstrap furnaces). Their plates pile up when the output belt backs up, but taking them can starve the
  module's belt and its consumers, and the buffer head (D42/D51) already holds the surplus the crew should take. Open
  question for the user: turn it on, or rather raise `module-buffer-slots` (2)?
  **Replaced (user, in-session 2026-12-27: "20 Sounds good", B579):** the output of any module's machine is the crew's last resort, when no chest
  or other normal source has the item. The setting is removed.
- **P40, the part of a patch a mine claims (approved: user, in-session 2026-12-30; proposed, B33; M6 report M6b.9):** D52 whole-patch plans now apply in every
  plan topology (before, only splitter-tap plans got them, so point-to-point mines stayed strips whose growth claim ran
  off the patch). "The part it claims" (D52 (1)) is: (a) a **shared** (splitter-tap) mine: as many drills of the
  whole-patch grid as its one output belt carries (both lanes; 30 electric drills on iron with yellow belts; a starting
  iron patch holds 67-69), whole lanes nearest the consumer first; (b) a **point-to-point** mine (it only ever feeds
  one consumer): **one lane** of the grid, at most the drills its strip template could grow to (14 for a 1-side
  electric 2-row outpost). Two lanes or more made the second coal outpost of the seed 11 / 3333 stage-1 clusters
  unplaceable (one small coal field). (c) A mine whose plan does not fit (its entities on water, cliffs, other modules'
  ground or claims, its output port facing built structures) stays a strip, and its growth claim stops at the last unit
  whose drills all have ore under them (was: the belt-limited cap, 36 tiles for an electric strip). (d) Strip growth
  needs ore under each new drill's body, not just in its mining area (the whole-patch plan's own test). (e) A partial
  stage starts with drills whose mining area meets `minOreCoverage` (0.6), not on the thin edge nearest the consumer.
  (f) A route that crossed itself is retried with that tile blocked, not just costed. Not done:
  balancing the two lanes of the collector belt (the part is capped at the belt's total).
- **P41, radar exploration (resolved → D56, 2026-10-20):** once a radar can be
  built, the faction places one to discover more of the map passively, like a player. Open: (a) whether plans may
  only use charted chunks (the radar is then the only way to find far fields; today the planner asks the engine to
  generate the chunks of its search region, which is free exploration), or the radar only adds to that; (b) whether
  one radar goes up early at the base or only when the home fields run low.
- **P43, faction radars don't chart (resolved → D62 (a), 2026-10-21):** in 2.0 a radar charts nothing for a force with
  no players: no chart, no chunk generation, and `force.chart` only marks chunks requested. The radar still sector-scans
  (`on_sector_scanned`, one chunk per ~33 s at full power, nearest first in rings, no chunk twice: 53 scans in 30
  game-min reached ring 4). The user chose (a), the scan event as the faction's exploration, over emulating the radar
  in script or counting an outpost's whole reach at once.
- **P42, faster mine site search (resolved → D57, 2026-10-20):** a mine's placement now goes on from a dead ore
  site to the next one (B50), but each site still costs a window search of up to ~430² tiles, 4 plan attempts per
  goal (seed 3333: ~200 s wall per attempt). Proposed: (a) a per-faction **patch index** (connected patches from
  `world/resources.ts` with their free ore: not built over, not in a drill area) ranked by free ore and distance, the
  window search only over a patch's box plus a margin; (b) a summed-area pre-check that skips windows without enough
  free ore for one drill area; (c) remember patches with no room until the ground near them changes (`markDirty`);
  (d) lay out a new patch's mine with the D52 whole-patch planner instead of sliding a template.

Resolved 2026-10-16 (user, via the manager): P23 → D50 (approved), P24 → D50 (weights are settings; placement soft claim default 0.5), splitter comparison off by default (D50).

Resolved 2026-10-15 (user, via the manager): P21 → D49 (belt capacity only in planning, when a new consumer/producer exceeds the limit; belt/pole re-placement OK).

Resolved 2026-10-15 (user, via the manager): P17 → D44 (spawn 450+ tiles out, repair only a fallback), P18 → D45 (margins count if cheap), shared ore fields → D46 (never), P19 → D47 (approved; blocked-module-only relocation in M6).

Resolved 2026-10-15 (user, via the manager): P10 → D38 (changed: temporary chest-fed factories, opportunistic crafting), P11 → D37, P16 → D36 (changed: 50-tile rule), think time → D39 (no slowdown), bootstrap counts → D40 (settings), terminology → D41.

Resolved 2026-10-14 (user, via the manager): M4b proposals P4–P8 → D34; smelter placement question → D35 (policy option, A/B in M6); M4 real-terrain bar accepted.

Resolved 2026-10-14 (user, via the manager): M4a proposals P1 (mall validation) and P3 (validation feed, changed)
→ D33; P2 (ModuleDef schema) → §5.4.

Resolved 2026-10-14: blueprint sources → D19 and §5.4 (agents decide, attribution required). Online sources
are OK. Spawn placement → configurable (§5.7). §3 numbers accepted. CI runner choice → agent decides
(GitHub-hosted for T0–T2, local for T3/T4). Steel in v1 → D20 (no steel production; still researched).

- **P44, avoid side-loading belts (user guidance in-session 2026-10-28; implementation proposed):** the user: "side loading belts is not great to do. Because belts have two lanes that each take 7.5 items per second, when throughput starts getting high it does work great [does not work great]. Using balancers and sometimes even lane balancers are useful depending on the output situation of the module. Within modules sometimes it's useful to sideload, but it's best to avoid it. I know the mine generator has that problem and it might appear in some other places." Places that side-load today: provider-group merges (`planner/merge.ts` `mergeGoals` tries up to 12 side-load spots before any splitter merge, with no lane-capacity check; B60/B75/B79 rely on them), the mine generator's collector belts, the smelter column's output (both sides side-load onto the output belt) and the two-input module joins (`modules/generators.ts`). **Proposed:** (a) merges try the splitter merge first and side-load only when the merged flow plus what is already on that lane fits one lane with margin; (b) generators replace side-loads with splitters/lane balancers where the module's output rate can exceed one lane. Timing (user, in-session 2026-10-28): after the running `m6-random20-eecca19` sweep finishes, then re-sweep. The design of (a)/(b) above is still the agent's proposal. **(a) implemented** (after the sweep, as decided): `mergeGoals` tries splitter merges first and offers side-loads only when the consumer port's rate is at most `router.sideLoadLaneShare` (0.8, proposed) of one lane. **(b) audit:** the smelter column's two output belts side-load from opposite sides (one lane each, balanced) and its ore/fuel join uses the two lanes on purpose, so neither needs a change. The whole-patch mine's collector does: every drill row's belt joins the collector from the same side, so all rows but the farthest share one lane of the output belt, and B33 sizes the mine for two lanes. **User decision (in-session 2026-10-28):** "Splitters, cap before": once splitters are researched, each drill row joins the collector through a splitter merge (both lanes of the output belt usable; one extra tile row on the footprint, a splitter per row); before splitters, the mine is capped at what its output can really carry. **Implemented:** `materializeMinePlan(..., "splitter")` puts one splitter per row but the farthest on the collector (moved one row out; each row turns into its splitter's second input, the splitter's other output stays unbuilt) and the output leaves two tiles past the output row; the style is stored in the mine's params, so a reclaim keeps it. Without splitters (`PlanRequest.splitters`, set from the splitter recipe's technology), a whole-patch mine is one row.
M7 plan proposals (2026-10-30; the user decided D72–D79 in-session and approved P45–P49 in-session the same day, "looks good"):

- **P45, M7 phases (approved 2026-10-30):** M7a refactor and hardening (D69 three refactors; split `strategy/factory.ts`, whose
  compiled chunk sits at the Lua locals limit; remove handover (D76); D71a/b; check and close B29 and B65; triage this
  section). Gate: random20 ≥ 18/20 on the refactored code before blue work. M7b fluids (pipe ports, a fluid router that
  never lets two fluids touch, machine fluid connections by facing, fluid-flow measurement; a T2 engine test of how much
  a long 2.0 pipeline delivers and where it needs pumps). M7c a first blue line (oil field, pipeline, refineries,
  plastic and sulfur, steel, engines, advanced circuits, blue packs) at a small stage, enough to research robotics.
  M7d advanced oil and cracking, lubricant, batteries, robots (network and personal) and the full mall. M7e scale to
  30 + 30 + 30 and acceptance.
- **P46, a 10 blue/min stage first (approved 2026-10-30, D37 style):** `factory-targets` gains a stage with 10 blue/min so the
  robot techs get researched before the base grows to 30.
- **P47, which red/green techs are "combat-only" (approved 2026-10-30, D74):** a red/green technology is dropped when every effect
  is a combat modifier (ammo damage, gun speed, turret attack) or unlocks only combat items (weapons, ammo, turrets,
  walls, gates, military science), unless a kept technology needs it as a prerequisite (`military` stays for
  `heavy-armor` → `modular-armor`, which personal roboports need).
- **P48, robot acceptance (approved 2026-10-30, D77):** after `construction-robotics` each faction builds a roboport network over
  its base and personal roboports for its crew, and robots place most entities built later inside coverage. Engine
  tests first: robots and personal roboports must work for a force with no players (radars do not, D62).
- **P49, robot count (approved 2026-10-30, magic number):** about 50 construction robots per faction.
- **P50, extra-capacity searches and production growth (withdrawn by the agent, 2026-11-03):** proposed that an extra
  capacity search not hold unrelated production goals. The user asked for the root cause instead: a free crude field
  read as none because the pumpjack-field generator faced every pumpjack north (fixed, `docs/reports/M7-report.md`).
- **P51, outposts on lake-cut arms (proposed, M7c.8, 2026-11-03):** an arm whose outpost has no pole path from the base is
  skipped from then on (in code). Proposed on top: place the outpost at the last land the base's poles reach, so the
  arm is still explored up to its lake.
- **P52, the roboport network's shape (proposed, M7d.5, 2026-11-04):** one connected network per faction: a hub roboport
  with two storage chests near the base centre (the chests are the crew's depot, so robots build from what the crew
  brings), then roboports on a 36-tile grid next to the network where they cover the most uncovered base, up to 10
  (settings `factory-roboport-spacing`, `factory-roboports-max`, `factory-network-robots`). Personal roboports wait for
  modular armour with a power source (D82 b).
- **P53, the hub in the robot row (approved in-session 2026-11-04):** the user asked in-session (2026-11-04) that the
  construction-robot row put its robots straight into a roboport and keep a supply chest for the crew. That roboport is
  the network's hub (P52's hub roboport and storage chests, moved into the robot row; agent proposal, approved by the
  user in-session 2026-11-04: "roboport can be the new hub"), so no separate hub is built; a faction whose hub already
  exists keeps it. The roboport takes robots until its slots are full, with no cap at `factory-network-robots` (user
  in-session 2026-11-04: "there is no need for a cap").
- **P54, power past the shore and coal (approved in-session 2026-11-11, triggers proposed):** the user asked in-session
  (2026-11-11) for both solar power and steam blocks "placed anywhere" that "take water from a water producer module",
  with "all stuff for the solar fields ... crafted automatically". A steam block that finds no shore is replanned as an
  inland block fed by the water-pump module (B184). New power comes from solar fields only when they build faster than a
  steam block with a coal mine and a belt back from the nearest free coal patch, or when no coal can be found (user
  in-session 2026-11-11: "I don't want always to use solar panels"); their panels, accumulators and poles have
  machine-made stock rows, and power goals wait for those rows (B185). Proposed: the triggers (first `no-site` /
  `no-patch`), the build-time estimate (`strategy/power-choice.ts`) and the numbers in the M7 report table, and that
  built steam blocks are capped at their built size while no coal is found. B191 adds a trigger: a power goal whose
  fuel route found no path after every plan counts as "no coal can be found" (approved by the user in-session
  2026-11-11); in that mode a built steam block counts only for what its built fuel supply can burn (proposed).
  B194: solar fields use medium poles, made and stocked by machines like the panels and accumulators (the small pole
  needs wood, from trees only; approved by the user in-session 2026-11-12: "medium poles are fine"); forced solar whose
  buildings machines can't make yet (accumulators before a battery chain: advanced oil and crude) plans steam until
  they can (proposed).
- **P55, the depot's chests (approved in-session 2026-11-11, changed 2026-11-12):** the user asked in-session (2026-11-11) for iron chests
  whenever the faction has the materials and passive provider chests once researched (B183). On 2026-11-12 the user
  asked in-session for storage chests instead ("for robots we need the depots to actually be storage chests", B203):
  new depot chests are storage chests once researched, and built ones inside the robot network are upgraded in place. Proposed: the depot grows
  when it has fewer than 3 free stacks plus what the crew carries to deposit.
- **P56, no cluster-1 cap (approved in-session 2026-11-11):** B182 removed the cluster-1 cap as a user-directed
  experiment; B60 parallel providers cover a module that can't grow. The user confirmed in-session (2026-11-11) that the
  cap stays off.
- **P57, medium poles and the generated stock (user requests in-session 2026-11-12):** the user approved medium poles
  "everywhere once researched": once the `late-pole` of `factory-entities` (default medium-electric-pole) is enabled,
  every new module (generator param `pole`), pole line and solar field uses it; built modules keep their small poles.
  **B228 refinement (user in-session 2026-11-17: "medium once steel flows"):** the late pole becomes the default only
  once every ingredient of its recipe that the crew cannot hand-craft (steel for the medium pole) has a built producer
  (`design.ts` `latePoleSourced`, checked in `factory.ts` `parsePairs`).
  The user also asked to "get the rest higher up so we can have bots actually building" (an audit of two late soak
  bases found 93-95% of entities, 87-90% of materials, made by the mall). Proposed (B205, part of D79's generated
  mall): once the mall is in the design, every building its modules place at least `BUILD_STOCK_MIN` (10) times that
  neither the mall nor another stock row makes, and that machines can make, gets a stock row (`BUILD_STOCK` = 10 of
  it). Its buffer head is a passive provider once researched, so robots build from it. Only once a robot-cell or
  roboport module is in the factory: before robots come nothing builds from the stock, and its rows slowed the robot
  chain's own planning (B205 amendment).
  **M7d.6 (user in-session 2026-11-16: "widen generated stock", chosen over running the D79 comparison first):** the
  threshold is 1, so every building the design places gets a row, route parts included (belts, pipe parts, poles).
  Generated rows plan last, one goal per row (B211). Proposed with it: the crew waits for a generated row only while it
  is not starved and beats a hand-craft (`strategy/stock-wait.ts`). The robot gate
  stays (proposed). D79's comparison with a curated or fused generated mall is still open.

- **Replaced by one rule for every mine (user, in-session 2026-12-27; B574): it stays until free capacity elsewhere covers what it still makes. For a port that takes one belt only, the next mine is built before the old one goes (B575, user, same day).** **P58, a dying provider behind a sealed port goes first (proposed 2026-11-28, B259; changes D76):** D76 keeps a
  retiring provider producing until a replacement feeds every port it fed, or its drills run dry. A port that takes no
  merge (B71) can only get a new feed once the old belt is gone, so such a provider always ran until dry, its consumer
  on a trickle (bench19b seed 44444: a copper smelter for over an hour). Proposed: a provider retiring because its ore
  runs out (D55, D67) whose every consumer port takes no merge is deconstructed at once, and its consumers are fed again
  like any other; they go without that input while the new feed is planned and built (5 game-min in the replay).
  Unchanged: steam blocks keep their dying fuel supply; a provider retired for a better one (D54) or that also feeds an
  open port still waits. Alternative: keep D76 as is and accept the starvation. Not approved.
- **P59, a stage ends on a timer once its packs are automated (replaced by D93 and P116; the last of the timer deleted: user, in-session 2026-12-30; proposed 2026-11-30, B272; changes the stage rule):** a
  production stage ended only when nothing was pending and every node was built. On a large base at crew speed, mine
  replacements, repairs and growths never all finish: both acceptance seeds (`acc2`) sat in stage 3 (10 blue/min) from
  ~6 h to 16 h and never planned stage 4's 30 blue. Proposed: once every pack of the stage is automated, the stage ends
  after `factory-stage-max-minutes` (default 120, a setting; 0 = the old rule only), pending goals or not. Alternatives:
  end the stage when its target rate is met (it was not met either: blue topped out near 8/min), or plan the last
  stage's rates from the start. Not approved.
  Evidence 2026-12-05 (`b332r`, seed 44444, B330-B332): stage 4 began at 12.7 h, 120 game-min after stage 3's packs
  were automated (31 goals pending). Until then the design sized the blue chain for stage 3's 10/min (the blue-pack
  row's advanced-circuit feed planned at 0.275/s, about 11 blue/min), and the parallel advanced-circuit provider for
  30/min was only decided at 14.0 h. The D74 research goal needs ~5,100 blue packs by 16 h (M7 report), so blue has
  to run near 30/min for ~3 game-hours: a 10-blue stage that lasts until ~12.7 h leaves too little time. "Plan the last
  stage's rates from the start" (or a shorter `factory-stage-max-minutes`) would size the blue chain for 30/min at once.
  **Partly decided (D93, user in-session 2026-12-05):** the small blue stage ends once the robot technologies are
  researched; the timer stays as the fallback (its 120 game-min value is still an agent value).
- **P60, the robot hub's goals go first (proposed 2026-11-30, B271):** with construction robotics researched, the goals
  building the construction-robot stock row (the network's hub) and its own feeders go before every other production
  goal once their other inputs are built, and may start while another production goal builds. Before, neither
  acceptance seed built a roboport in 16 game-hours. Not approved.
- **P61, the steel smelter switches builds to medium poles only once steel flows (approved, 20 steel included: user, in-session 2026-12-30; proposed 2026-11-30, B275):** builds
  used medium poles as soon as the recipe was researched; a stock row holding a few steel plates starved every pole job
  and the factory deadlocked (`acc5` seed 3333). Proposed: switch once the crew can take 20 steel (10 poles' worth,
  `LATE_POLE_START_POLES`), then stay switched.
- **P62, growths and later clusters wait less (replaced by P137, user, in-session 2026-12-28; proposed 2026-11-30, B276/B277; changes goal ordering):** a growth no
  longer waits for robot cell goals (they lay no routes), and once the current stage has run
  `factory-stage-max-minutes`, a later cluster's labs and production wait only for *active* growths and production,
  not pending ones. `acc5`/`acc6` seed 44444 spent 3 game-hours at 5/5/5 science with labs #2/#3 waiting for upkeep that
  never ends. Not approved.
- **P63, a cap on one plan's work (approved with its value: user, in-session 2026-12-30; proposed 2026-11-30, B279):** `planner-max-plan-work` (default 50 million units, ~35
  game-min at the default budget; 0 = no cap). A plan past it fails and its goal takes the next attempt. One plan
  (`acc6` seed 3333 g66) planned for over an hour of game time while every goal waited.
- **P64, a turn for waiting growths (replaced by P137, user, in-session 2026-12-28; proposed 2026-11-30, B288):** growths that have waited `stall-ticks` with none
  started get a turn: new production and mall goals wait until one starts, at most `stall-ticks` per `2 × stall-ticks`.
  `b286` seed 44444: an always-active production goal held every growth (B52) and the advanced-circuit row capping blue
  science at 5/min never grew. Not approved.
- **P65, the robot chain's own feeders and jobs go first (proposed 2026-12-01, B298/B300; approved in-session 2026-12-01 → D88):** (a) the robot-first goal
  ordering (B271) also covers every stock row (`stock:` role) and the unbuilt rows feeding it (a dependency closure:
  the sulfur row under the battery row), not only the robot row's direct inputs; (b) the build jobs of such a goal get
  `factory-build-priority` + 5 so the crew place them before the rest of the backlog. `acc11` seed 3333: the battery
  rows were planned at 11 h and built at 15 h behind ~1,900 jobs of equal priority; robots never worked.
- **P66, diagonal exploration arms (proposed 2026-12-01; approved in-session 2026-12-01 → D89):** `acc12` seed 555555 explored for a second crude
  oil field (its first gave 37/s of the 62/s needed) for 372 game-min (14 radar outposts on the N/E/S/W arms, out to
  1,455 tiles) and found none. A probe of the
  11 h save found 36 crude-oil entities in generated chunks, the nearest at -480,-5, about 640 tiles north-west of the
  hub (-41,455), between the N and W arms and beyond each outpost's nearby square. Proposal: the round robin covers
  NE/SE/SW/NW arms too (8 arms), so the second ring of outposts reaches the diagonals before the third ring of the
  axes.
- **P67, organic growth: the plan (direction approved as D90 on 2026-12-02; the steps are proposed):** b310r seed
  44444 ended as one packed block ~240 tiles across with open land on every side (science ~10/min, clusters 3-5 never
  built: "no feasible position" / "no path" from game-minute ~650); b313 seed 3333 stopped at 8 h when a retired
  smelter's six consumers could not be re-routed through the core. Cause: one layout policy (`early-compact`: corridors
  1-2, a bonus for hugging other modules, a pull to the faction centre) runs the whole game. Steps, cheapest and safest
  first, each judged on the failed-plan replays and soaks of all five seeds before the next:
  1. **Outward placement.** Past a base size, a new module's centre pull stops at the base's edge: inside the built
     envelope a candidate pays for its crowding (the share of module and route tiles in a ring around it), outside it
     pays only its distance from the edge, and its ports still pull it towards its partners. Gaps in the core stay for
     growths and routes.
  2. **Space grows with complexity.** The preferred corridor (and the minimum gap) grows with the module count (e.g.
     +1 tile per 20 modules, capped), and the "hug other modules" bonus fades as it grows, so later rings of the base
     leave room for the belts between them. Settings for the step and the cap.
  3. **Local detours for blocker belts.** When a new route's search is blocked only by another route, rip just the
     stretch of that route inside the blocked window: pin its last step before and first step after the window and
     route that stretch again around the new route, instead of ripping the whole route (and its taps). v1 is limited to
     stretches with no taps, merges or splitters on them and the same belt tier; anything else falls back to today's
     whole-route rip. Behind a setting; most bug-prone, so it comes last and only if steps 1-2 leave "no path" failures.
     Inside a plan the base's built routes are `fixed` and never ripped; the only local edit today is a tunnel crossing
     (`tunnel.ts`: three straight tiles become an underground pair, rebuilt through `plan-delta.ts`). Step 3 generalises
     it: the same safety conditions (no tap, join or port on the stretch, not a route another goal is building) and the
     same rebuild path, but the pinned stretch is routed again overground (curves and bundles of belts allowed) where no
     tunnel fits.
     **Prototype result (2026-12-02, `proto/local-detours`, proposed: not merged).** Built and unit-tested (a sink behind a
     built belt is reached by moving that belt's stretch around it), but on five real "no path" captures (seed 3333 g123,
     seed 44444 g130/g139/g211/g220) every detour failed "no path": the new belt crosses the built one mid-route, and a
     surface detour can only go around the new belt's end, never across it (crossing needs an underground: the tunnel).
     The sealed-consumer captures are better served by moving the consumer (B256), which the soak harness's fail-fast
     cut off in seed 3333. Proposal: drop step 3 unless a capture shows a pocket goal a short detour opens.
- **P68, mines: saturate, then one growing heir (user direction in-session; not yet a decision):** two user remarks
  that no decision row records. (a) 2026-11-26, on far suppliers delivering little: "those outputs seem really small.
  why aren't the mines expanded? it should be pretty easy to saturate. a trunk is a valid solution but it's brittle so i
  would want a lot of thought and tests put into it". Expand a mine until it fills its belt before planning a distant
  supplier; a trunk bus needs a design write-up and tests before any code. (b) 2026-11-18, on depleting mines: the user
  wants parallel providers ("yeah thats what I actually want. parallel providers"), but questioned "a bunch of small
  providers when we should just create a large provider", found the alternative "also inefficient", and asked to
  prototype "starting the fade by ore left" (`proto/mine-fade`, not merged). Open: how a worked-out mine's heir is sized
  and when it starts. B330 (D92, committed e80aed7) starts the heir's goal ahead of the queue; the trigger by ore left is still unbuilt.
  Evidence for (a), 2026-12-05 (`c4` seed 3333, crew 4, graph at 8 h): of the 13 mines with drills measured, 12 were
  blocked 40-100% of the time (belts backed up); the one exception (n109, 2 drills) ran flat out. Before a mine runs
  dry, consumers, not mine size, cap throughput there; saturation matters after depletion (that run's copper mine ran dry
  at 9.6 h and copper stopped).
  **(b) decided by the user, in-session 2026-12-21** ("mine change is ok", to the agent's proposal: one larger replacement,
  started 30 minutes before a mine's output falls below what its consumers need; the old mine runs until the new one is
  connected; some ore is left behind). Evidence, `fx10`/`rx10`: D67's lead counted the minutes until the *whole* mine is
  empty, but drills run dry one by one: 11 mines were replaced ahead of time and 58 only once worked out, a median 110
  game-min (at most 527) after their first drills ran dry, typically with 40% of the drills dry. Implemented:
  `retire.ts` `mineShortIn` (per-drill ore) in `fuel.ts` `checkMineOre`, at the existing lead settings. The replacement is
  one group for all the old mine's consumers, sized for their whole demand (as D76 already did). Agent's details, not
  reviewed by the user: "short" is 10% under the need (`MIN_ACTIVE`, as D94); a mine younger than the lead is not replaced
  this way (a new mine on uneven ore would be replaced again and again); a mine whose consumers take no second belt stays
  with D55/B259, which would otherwise take it down before its replacement stands.
- **P78, a small growth waits behind a large build (proposed by the agent; decided by the user in-session 2026-12-21: small growths of a flat-out supplier go ahead of other building work, below power):** `fx10` seed 11: at 9.0 h three new
  stock rows (roboports, solar panels, storage chests) tapped the steel column (planned 0.64/s of its 0.50/s); its growth
  g145 (47 pieces) started at 9.23 h and was finished only at 12.32 h, just after the 2511-piece production goal g142
  (12.0 h), while the blue line's engine row lacked steel 60-100% of the time. Over `fx8`/`rx8`/`fx10`/`rx10`, 361 growths
  of at most 80 pieces took a median 3 min (p90 10); 4 took over an hour, and a build of 800+ pieces finished during each.
  D94 lets a goal relieving the science chain's bottleneck *start* first, but a growth's jobs have the same crew priority as
  every other build. Option: the jobs of a growth the reconciler asked for (its provider runs flat out and a consumer
  lacks the item) go ahead of other builds, below power. Implemented: `goal-holds.ts` `growthPriority`, for the place,
  pick-up and clearing jobs of a growth by units, whoever asked for it (the design or the reconciler), judged on the
  measured graph when it starts. Agent's details, not reviewed by the user: "flat out" is `BUSY_SHARE` (85% working), "lacks" is `MIN_ACTIVE` (10% of the time) at a built consumer, the
  jobs go 5 above other builds. **No size limit any more (user, in-session 2026-12-30: "yes to all four"; B528):** it was 80
  pieces, and 57 growths of the science rows above it waited 14 min in the median, 90 at worst; in-place upgrades follow the same rule. Of 546 growths in the four sweeps 114 would
  have qualified, five of those that took over 50 min among them.
- **P80, a build that an urgent goal waits for becomes urgent (user-approved in-session 2026-12-22, on condition that its assumptions are checked first; the user wrote "p70", read as P80; extended the same day, see the end; built 2026-12-22; B413).** Check over the finished `fx12`, `fx12b`, `rx12`, `fx13`, `nx14` and `nx15` runs: 236 goals were deferred for a route another goal was building; for 26 the first and last deferral lay 30 min or more apart, for 13 an hour or more. So it is rare but long. The logs do not say which of them were D92 goals. A gap in the proposal: a D92 goal only *starts* first, its own pieces are placed at the normal build priority (`startBuild` in `factory.ts`), so raising only the build it waits for would put that build ahead of the urgent goal itself: D92 starts a goal that **Extension (user-approved in-session 2026-12-22, "sure"):** asked whether both the urgent supply job's own pieces and the build it is waiting on should go ahead of other construction, still below power. **Built:** `goalPriority` gives a goal marked `restores`, and one it waits for (`hurryGoal`), `RELIEF_JOB_BONUS` over the build priority, capped below power's; the jobs already on the board are raised too. A deferral for another goal's route (`busyWait`) no longer counts as one of the two failures that end a goal's urgency.
- **P81, a growth that only adds pieces need not wait for other builds when it relieves the science chain (proposed and withdrawn 2026-12-22, never approved; B426).** *Withdrawn: the user doubted its premise and the data does not support it. In the seed it came from, the engine row feeding blue ran flat out as well at a declared 0.45/s, and a blue pack needs one engine, so enlarging blue alone could not have held 30/min.* Original text: A growth waits for all other active goals because it may reroute belts another goal is still placing (B52). A growth that picks up and reroutes nothing has no such conflict. Proposed: such a growth of a science-chain row that runs flat out while a built consumer lacks its item (D94's measured conditions) starts at once. All others wait as now. Changes the planning order. No new number. Evidence covers blue-science rows only: 2 of 41 seeds lost an hour or more, so the gain is small but the cost is about 30-110 pieces.
  restores a lost supply ahead of the queue, but if one of its routes may only start on a route another goal is still
  building it is deferred (B316) until that whole goal is done. `rx12` seed 7587711: the goal restoring blue science's
  copper was deferred four times behind g150, a 1,845-piece build at normal priority (9.8 to 12.9 h). Over the finished
  `fx12`, `fx12b` and `rx12` runs, 8 of 101 such waits lasted an hour or more. Option: while a D92 goal waits for a route, the open jobs of
  that route (or of the goal building it) go ahead of other builds, below power, as P78 does for small growths; and
  such a wait does not count as a failure that costs the goal its first turn. Changes what the crew builds first, so
  nothing is built until the user decides.
- **P82, build the last stage for a little more than the pass mark (user-approved in-session 2026-12-22, "P82 is fine").** *Done:* the m7 soak configs ask for 33/min in the last stage; the comparison with 30 runs on the same build. `factoryTargets` asks
  for exactly 30/min of each science, the same number D75 requires to be *used* for 30 game-minutes, so a science whose
  rows add up to exactly 30 passes only with no interruption at all. In 14 of the best games checked, 6 had red or blue
  capacity of exactly 30/min at their best half hour (red: `cf20` 8080808, `mr23` 2034469, `fx12` 8080808; blue: `mf23`
  555555, `mf23` 8080808, `fx12` 6666666); `cf20` 8080808 made 30.0/min of red and blue for two hours and used about that.
  Some of the six passed. Proposed: 33/min in the last stage only (agent guess, a magic number), pass mark unchanged. Cost:
  more ore, smelting and power on seeds that are short of them; compare with and without before adopting.
- **P83, stop long belts from swallowing steel chests (option (a) user-approved for building and testing in-session 2026-12-22, "use your judgement that's fine"; whether it becomes the default is open until the comparison; B446).** **Deleted 2026-12-28 (user, in-session: "Yeah go ahead and delete").** It worked only for items named in a list, against the rule that no part of the base gets rules of its own; whether filling belts costs anything is being measured first. *As built (setting `factory-beside-items`, a list of items, default empty; the comparison uses `steel-chest`):* whichever of the two rows is placed second, or placed again, searches around the other's port instead of the base's growth edge (D90); without room there the search widens as usual. Cause of the long belts: D90 sends each row to the edge on the side of its own connections. Seven captured plans replayed: gaps of 199-382 tiles became 3-9 in five and 38 in one, the seventh was 3 already; total belt about the same. No new tuning number. Options were: (a) place a
  steel-chest row directly beside the chest row it feeds, so the belt between them is a few tiles (recommended: the row
  stops within minutes and no recipe or rate changes); (b) let the mall make storage and provider chests instead of
  separate rows (bases hold tens of them; not checked whether the mall has room); (c) weigh belt tiles by what the
  items on them cost, for every route (general, but it moves other modules too, and needs a new weight).
- **Deleted 2026-12-28 with its setting (user, in-session, asked which losing options to delete: "Yeah delete all of those, except for p108 and p110").** **P84, belt upgrades do not hold a goal up (proposed 2026-12-22; the user approved testing it in-session 2026-12-22, "sure you can test belt swaps"; compared 2026-12-22 on 56d13e6: seeds 222, 3333, 6666666, 8080808 passed 3 of 4 with it off and 1 of 4 with it on, agent recommends leaving it off, default for the user to decide; B451).** A goal that raises the tier of built routes counts as built once its new pieces stand; its swaps go on in the background at normal build priority, and only as fast belts are in stock (D82 a: "in the mall stockpile"), so the crew no longer hand-crafts thousands of them. The lines run at the old speed until swapped. Alternative: plan a higher tier only once the stock covers it, which changes what the design builds instead (more parallel routes). *As built (setting `belt-swaps-background`, default off):* a built line that only changes tier is swapped by background jobs; the crew uses only belts no open build needs; both ends of an underground go in one job; lines that also gain or lose pieces swap as before. Because the crew no longer hand-crafts these belts, nothing would have asked for a fast-belt row (B326), so waiting swaps ask for one.
- **P138, a growth or a mine's move keeps the lines it does not have to move (the user approved trying options, in-session 2026-12-28: "I'm not against trying other options to maybe try and reduce the amount of pieces torn up in the first place"; merged 2026-12-29 (user, in-session: "go ahead", to merging it before more games); B455).** A growth that could not leave every line alone, and every move of a worn-out mine (D55), ripped each line of the module with everything tapped off it and routed all of it again from end to end; in a base that has filled up since, the lines come out elsewhere. Rule: once the module has its new ground, each ripped line goes back where it stood. A line whose port moved, or with a piece on the new ground, gets only that stretch laid again, joined to the nearest pieces that can stay; what cannot be put back is routed as before, and a plan that fails with lines put back is planned as before. Pipe lines and side-loaded ports are not put back in part. For any growing module, no case for mines. No setting: `proto/mine-move-limit` always does it and is merged or dropped as a whole (user, in-session 2026-12-28: "can we quit doing this off by default thing"; `planner/keep-lines.ts`). **Evidence (planned again on layouts saved by games, not played):** 192 distinct moves in 1,139 kept logs, 50 of them over 400 pieces. 45 could be planned again to within 25% of the pieces the game counted: 13,526 pieces picked up become 1,085, those of other modules' lines 12,719 become 278, moves over the cap 16 become 0, and all belts together get 0.4% longer. The port had moved by 0-12 tiles. 30 ordinary growths: 5,775 become 1,051. **Played, one game (seed 1459426 resumed at 360 min, games not finished):** the same move at 384 min is planned with 671 pieces to pick up and 604 to build without it, 9 and 13 with it. It was not quick: 93 min from plan to end, nearly all of it waiting for the crew (30 min, then 32 min). The smelter it feeds lacked no ore meanwhile (0% starved, 25-42% of its furnaces backed up), so nothing was lost by the wait. The control was stopped 31 min after its plan. The resumed games also meet B604, so their times do not count. Number for the user: 8 joins tried per line (`JOIN_TRIES`).
- **P85, a worn-out mine's move obeys the pick-up cap (dropped and deleted: user, in-session 2026-12-30: "delete"; P138 made such moves small; proposed 2026-12-22; the user approved testing it in-session 2026-12-22, doubting it is of much use: "you can test the piece limit, my gut says this isn't super useful but go ahead and try it out"; whether it becomes the default is open until the comparison; B455; changes D55).** D55 moves a worn-out mine to the next free part of its own patch before any other patch. When that move would take up more than `factory-grow-max-pickup` (400) pieces of other modules' lines, as B342 counts them, the mine is instead replaced by a new one (on the same patch or another) that is built and connected first, and the old one is retired after. No new number. *As built (setting `mine-moves-capped`, default off):* a move over the cap is refused and the mine retires as one with no better part of its patch does (D55, D76): it keeps producing until its replacement is connected. Its own output lines count (B437).
- **P89, the row built in place of a refused growth takes that growth's turn (proposed 2026-12-23, not approved; B452).** Today a flat-out row whose consumer starves grows ahead of other builds (P78). When it cannot grow (walled in, or the growth would move too many pieces of other lines), "a parallel provider is planned", but as an ordinary production goal in the usual order. Proposed: the design's new row for that shortfall is planned next and built at the priority the growth would have had. Power stays first. No new number. Changes what is planned first. Evidence: `fa60` seed 6666666 (missed at 0.81): the only advanced-circuit row (0.5/s of 0.91 wanted) was refused at 10.3 h; over 20 other production goals were started before its second row was planned at 13.5 h; it ran from 14.5 h. `dc46` 3333 and `df44` 46464: engine rows, the same (B452). Advanced-circuit rows on 0b26fb8, first refusal → next row built: `fa60` 46464 9.2 → 12.8 h, 222 7.6 → 10.3 h, 6666666 10.2 → 14.5 h, `rn60` 5387208 10.1 → 14.8 h (3333 9.8 → 13.0 h, with another row built at 9.7 h). `dg66` 222 (16f7d4d; passed at 1.005, then lost it): the only engine row (12/min) was refused at 10.7 h (2,904 pieces of other lines); ten production goals were planned after that and none was its second row; blue science ran at about 10/min from 10.8 h to 16 h. `p112fix` 98765 (f4c24b3): the only blue row (0.33/s for labs planned at 0.45/s and more) was refused at 6.23-6.35 h; its second row appeared at 10.33 h, after over ten production goals (a robot chain with lubricant that failed four plans among them); science stood at 20/min from 8.2 to 10.7 h. Not checked: from when the design asked for the row (the goal probe does not name it). `p91all` 6666666 (dfbb48c, P91 on; missed at 0.753, 690.0 plain): the only advanced-circuit row (0.5/s) was refused at 7.95-8.03 h; its next row was begun at 14.17 h; blue science made about 10/min from 11 to 13.5 h, waiting for circuits.
- **P90, a goal places its new pieces before its belt swaps (dropped and deleted: user, in-session 2026-12-30: "delete"; swaps are 0.1-1% of the crew's busy time; proposed 2026-12-23, approved by the user in-session 2026-12-23 to build and test, off by default ("P90 and P91 are good"); B480, B451).** A goal that adds pieces and also raises built lines a tier gives both the same priority today, so a 15-piece ore link can wait hours behind thousands of swaps on lines that already run. Its swaps would rank just below its new pieces, and the crew would make the parts for new pieces first. Unlike P84 the swaps stay part of the goal, which still counts as built only when they are done, and nothing changes in what is planned. **Built 2026-12-23** (`rival-engineers-new-pieces-first`, off): swaps get the goal's priority less 1, and what only they need is crafted after the rest. Not applied when pick-ups wait for the swaps, as the new pieces then wait for them too. **Correction 2026-12-30 (agent; the user has not decided on it again):** the 0.1-1% above, on which it was deleted, counted only the swap action itself, not the walks, hauls and hand-crafting for it. By pieces placed after minute 180, swaps are 3-32% in the long games of the last days (mostly 10-25%). `split627` seed 8080808: of 5,453 pieces placed from minute 350 to 430, 5,165 were swaps on lines that already ran, while urgent goal g108's 983-piece copper ore belt, planned at 334, stood at 495; the old copper mine ran dry at 449 and science went to 0. The branch `proto/new-pieces-first` still exists. Proposed: decide P90 again.
- **P91, fast belts the crew keeps hand-making get their stock row (proposed 2026-12-23, approved by the user in-session 2026-12-23 to build and test, off by default ("P90 and P91 are good"); B482).** B326 already gives such a row to any building the crew hand-crafts 10 times or more, but only if the design itself places it, and it does not see belts the route planner raised a tier. `buildStock` would also count a belt tier whose recipe is in `handMade`. That adds one row, with its feeds, to most games, and it draws iron plates, gears and basic belts. No new tuning number. Off by default until compared on the same build and seeds. **Built 2026-12-23** (`rival-engineers-stock-hand-made-belts`, off). Measured 2026-12-24 (user asked how much is hand-made; `re-soak/out/byhand.py`, 27 finished games): the crew hand-made 5825 fast belts a game on average (1518-14501); 13 of 27 games never had a fast-belt row, and most of the other 14 got it after 4.5 h. All fast undergrounds and fast splitters were hand-made. The machine side is sampled one minute in ten and the curated mall's per-item figures exceed its capacity, so shares for mall items are not reliable: an exact count needs the force's production statistics logged in a probe. **First soak (`p91fix`, 816d2bf):** 1212121 reached the science goal at 421.7 min (31.2/min), techs 550.9, then fell to 1-12/min from 10 h (iron, B523). Exact shares at 16 h: 27% of fast belts by hand (100% in games without a row: 3 of them, `hand_share.py`), 30% of ordinary belts. 98765 568.3 (585.3 without, `base24fix`), techs 602.5 (514.0), 0/min at 8.6-9.1 h; 34% of fast belts by hand (100% without). With P110 (`pa91`) 2034469 fell from 30/min (10.8 h) to 0 (12.3 h) in a blackout: coal mined at 7-8.5/s from 8.5 h against a draw of 23.7/s (P71's line at 9.85 h), no new coal mine building until 10.8 h (B527). 3333 720.0 (467.0 plain), techs 719.1. `pa91` 2034469 had passed at 630.1 (599.1 plain, 424.1 with P110 alone) before its blackout. 46464 690.8 (missed at 0.975 plain), techs 605.5 (627.4); 33% of fast belts by hand. So 4 of 4, against 2 of 4 plain on the same seeds and commit. On the B531 build (dfbb48c, `p91all`): 555555 554.1 (388.1 plain on 816d2bf), techs 531.0, but P91 did nothing there: no fast-belt row was ever built and all 4,722 fast belts were made by hand. Whether the row waited in the queue or was never asked for is not known (the goal probe left out the names; it logs them from now on). Found (`p91why`, fafc3de, the same seed): the row was asked for from 2.5 h and stood in the queue: 7th of 8 at 2.50 h, 3rd at 3.83 h, 12th at 4.17 h when the robot chain and the bigger science target came in. See P114. 6666666 missed at 0.753 (690.0 plain), techs 785.6: circuits (P89) and the oil field without power from 8.3 to 9.4 h (B532); machines made 250 fast belts there. Random 2034469 462.1 (599.1 plain), techs 556.0. 8080808 491.9 (618.9 without P91 on the same build), techs 594.5. Seed 11 854.7 (489.7 without). **On dfbb48c, four fixed seeds with and without: worse on three (11, 555555 554.1 for 388.1, 6666666 missed for 690.0), better on 8080808.** `p91all` stopped there (222 and 44444 unfinished; 1212121, 46464, 98765, 3333 not played): it cannot reach the 10 of 10 of the plain build. Recommended: stays off. Random 4361783: science goal 497.8 (556.8 plain on 816d2bf), techs 559.7; `p91rand` stopped after two seeds.
- **Now the only behaviour (user, in-session 2026-12-27: "Go ahead with those four settings"); the setting is gone.** **P92, an old mine stays until its replacements can make what it still makes (proposed 2026-12-23, approved by the user in-session 2026-12-23 to build and test, off by default ("p92 is fine"); B484; changes D76 and P68 (b)).** Today a retiring mine goes once new providers are connected to every consumer it fed. It would also have to be matched in output: the providers that replaced it, taken together and after what other retiring mines were already let go against them, can make at least what it is measured making. Otherwise it keeps producing beside them until its drills run dry, and the design plans another provider for the rest, as now. Cost: an old mine holds its ground and its belts longer. A mine that is nearly dry makes little, so it still goes early. No new tuning number. **Built 2026-12-23** (`rival-engineers-mine-output-kept`, off): each replacement's capacity is booked as it takes a mine over, and a replacement that is retiring itself counts for nothing. A mine whose ports take no merge still goes at once (B259), and any mine goes once dry. **First comparison** (`pp76mine` against `pp76base`, 6869fef): seed 1212121 held the mark from 576 min against 695 without it; seed 8080808 from 700 min, its base game had no science at the mark by 8.7 h (still running 2026-12-23). Soak (2026-12-24, 9cb7e05, `p92b`): seed 1212121, which fails without it (best 26.2/min, B523), reached the science goal at 362.2 and all techs at 621.9, but stood at 8-9/min from 7 to 11.5 h before it ended at 33/min. **More evidence (2026-12-27):** B543. B543 also corrected what counts as able to take over: a replacement's size less what it already makes, not its full size.
- **Replaced 2026-12-28 by P137, its setting deleted.** **P93, an in-place upgrade does not wait for other builds (user, in-session 2026-12-23: "YOu can try P93, but I would limit it to goals at a time. I worry that distant work will be forgotten about."; B487; changes B52 for upgrades).** A queued upgrade (D82 a: faster machines swapped in where the old ones stand) waited, like a growth, until no power, lab, production, mall, repair or radar goal was active. With `rival-engineers-upgrade-goals-at-once` it starts beside them, as it moves no belt, as long as no more goals than the setting then run at once, itself included; robot cells and stalled goals are not counted. The number was missing from the user's message; 2, the agent's choice for the first comparison, was confirmed by the user in-session 2026-12-23 ("sure on both"). 0, the default, is off. Still one growth or upgrade at a time, and not while a plan is being searched. Power and later clusters, which wait for a growth, do not wait for an upgrade while there is room under the limit. The limit holds back only what this proposal lets through: goals that never waited for a growth start as before. In 190 recorded games, of the readings with an upgrade queued, another growth ran in 50%, one other goal in 23%, two in 15%, three or more in 7%. Distant work: within one priority a waiting job counts as nearer the longer it waits (B374), but not across priorities; ready build work with its parts in stock waited 43 game-min at most in the first game with P95 on (`qq77all` 1212121), 44 and 65 in two without. To be measured again with this on. Risk: more upgrades running out of parts halfway (B471, P87). **First results** (partly on different builds, so not a verdict): `rr80rand` seed 4819313 (eebd26c) passed, at the mark from 485 min; with P94-P96 only (`qq79rand`, 12dd619) it was at 20/min at 9.3 h when the computer went down. `rr80up` seed 1212121 never passed 24/min (B492) and was stopped at 8.4 h; `qq77all` (6ad1c15, without it) held the mark from 398 min.
- **P94, builds start in the order of what holds science back (user, in-session 2026-12-23: "look into B C D and keep the robot priority. if they make sense implement them").** Goals were ordered by kind and layer, growths last in the design's order. Now, with `rival-engineers-rank-by-bottleneck`, production, mall and growth goals go by a score: each pack's gap to its target, followed upstream through what the machines lack (`strategy/bottleneck.ts`), averaged over three readings 10 min apart. Unchanged: a lost supply first (D92), then the robot hub (B271), and the places of power and labs. It orders goals only: which kinds wait for each other (B52) stays, so a growth still needs its turn (P93 lifts it for upgrades). Checked first on 158 recorded runs: when a queued growth held science back (score 0.1 or more), it was first in line in 12% of readings, and the first in line scored under 0.01 in 82%; the top cause was the same 10 min later in 64% of single readings and 80% of means of three. Off until compared. **On by default since 2026-12-24 (user, in-session: "BCD on by default is fine").**
- **P95, the crew's jobs, crafts and gathers follow that rank (user, in-session 2026-12-23: "look into B C D and keep the robot priority. if they make sense implement them").** With `rival-engineers-parts-follow-rank`, a build's jobs get 0-4 on top of 90 by its score, below urgent and robot builds (95), and crafts and gathers for a build's parts get 0-4 on top of 50 and 20 by the rank of the build that asks, below hand-feeding (55) and equipment (30). Before, all parts but power poles were crafted at one priority in job order: in 54% of the recorded readings with urgent builds short of parts, those parts stood among other crafts. Off until compared. **On by default since 2026-12-24 (user, in-session: "BCD on by default is fine").**
- **Now the only behaviour, oil fields and the last resort included (user, in-session 2026-12-27; B571); the setting is gone.** **P96, no new consumers for a module that is promised to more than it makes (user, in-session 2026-12-23: "look into B C D and keep the robot priority. if they make sense implement them").** With `rival-engineers-no-overbooking`, a built module whose planned draws exceed its present capacity is offered to no new consumer until it has grown (B65 and B254 offer it on room to grow, again and again: B487's smelter, 1.25/s, got to 6/s). The consumer goes to another module with spare output or gets its own. Not for pumpjack fields; the last-resort list (D68) is unchanged. A row booked over what it makes held science back in 21% of recorded readings. Instead of tying the growth to its consumers' goal, which would hold most production goals back. Off until compared. **On by default since 2026-12-24 (user, in-session: "BCD on by default is fine").**
- **Deleted (user, in-session 2026-12-27: "Go ahead and delete"); the first test was slower with it, and most stock rows are priority builds since B572.** **P97, science is served before stock on a shared supply (approved by the user in-session 2026-12-23 to build and test, off by default: "sure on both"; B490).** With `rival-engineers-science-before-stock`, each splitter where one consumer's belt leaves another's gives output priority to the side that leads to science or power when the other side leads only to stock rows (chests of parts); the stock rows take what backs up. A row counts as science when anything it makes gets there. Rows for construction robots and roboports count as neither and keep an even share ("keep the robot priority"). While any building goal is stalled every split is even, as it may wait for what a stock row makes. It moves no belt and changes no build order. This is P75's option (a), which the user declined on 2026-12-19 ("if everything is sized correctly there shouldn't be any problems"); the agent did not say so when asking about P97. New evidence since: B490 (science starved beside stock rows in 80 of 414 readings, 58 of them on a provider booked over its capacity, 22 not). No new number. Off until compared. **First results:** seed 4361783 reached the mark at 450 min with it (`tt83rand`, 5ec6607) and at 407 min without (`ss82rand`, 7170efb); seed 1212121 was at 19/min at best by 7.8 h (`tt83fix`), without it at the mark from 398 min (`qq77all`, 6ad1c15). All to be repeated on one build (`xx95*`, b39fd0b).
  A case for it: `xx95fix` seed 3333 (b39fd0b). The growth of red-circuit module n57 (goal g135, 11.88 h) had its new
  assemblers by 13.3 h, then 46 belt pieces, all in stock, stayed unbuilt for an hour while the crew laid lines some
  450 tiles away at the same priority; blue science lacked red circuits 54% of the time.
- **Made the rule 2026-12-28, simplified, as B600 (user, in-session, on the suppliers passed over: "that needs to be tackled and simplified"); its setting and its count of two consumers are gone. Not yet compared in full games.** **P98, a failed route bans only that feed, not the whole provider (approved by the user in-session 2026-12-23 to build and test, off by default: "sure test it"; B491; changes B19/B61).** When a route from a built provider to one consumer cannot be found, the planner marks that feed (`providerNoTap`) and also the provider (`noTap`), so no new consumer taps it for the rest of the game. With `rival-engineers-ban-failed-feed-only` only the feed is marked, unless the provider's own port is walled in (no start), the same feed failed before, or routes to 2 consumers have failed (`BAN_CONSUMERS`, new number); then the provider is banned as today. In 37 finished games 110 providers were banned, 74 of them for one "no path" (`re-soak/out/bans.py`). Risk: more failed plans before a parallel provider is built. Off until compared.
- **P99, a new mine gets a few drills more than its consumers need (proposed 2026-12-23, not approved).** A mine is planned with just enough drills for the demand, so the first drill to run dry puts it below need, and P68 (b) starts replacing the whole mine. In 37 finished games (`hh67`, `rr68`, `jj71`, `ll73`, `kk72`) 289 iron and copper mines were given up as "falls short": at a median age of 2.1 h, with a median of 149 min of ore left in all, 176 of them with over 2 h; 211 of 289 needed 95% or more of what the mine could make. 230 were later removed, a median 1.0 h after; 109 of those still had three quarters or more of their drills on ore. Of 276 iron mines built after 1.5 h with 3 h or more of game left, 37% began retiring within 2 h. Proposed: where the patch has room, plan spare drills, so that single dry drills do not count. Needs one new number (the spare share) and costs drills, power and belts at build time. P92 deals with the other half (the old mine is kept while it still makes something) and is being tested first; if P92 is enough, this is not needed. Scripts: `re-soak/out/{minelife,shortlife,afterlife}.py`.
- **P100, a mine's site must hold enough ore for a set time (proposed 2026-12-23, approved 2026-12-24, built off by default: `mineMinHours`; B495; changes D57's patch choice).** **Deleted 2026-12-28 (user, in-session: "Yeah go ahead and delete").** Mixed results (below), and the two seeds it rescued (3333, 1212121) reach the goal without it since (539 and 612 min, `fix10s`). The map scan would keep the amount of ore per tile, and a patch or site whose ore under the drills lasts less than a minimum time at the mine's planned rate would be passed over while a better one is in reach; if there is none, the best of the poor ones is used, as now. Bootstrap mining sites already have such a rule (`SITE_MIN_LIFE`). Needs one new number (the minimum time; the agent suggests 4 h, or what is left of the run if less) and may lead to longer belts. Would be built off by default and compared. Evidence, `xx95fix` seed 1212121 (b39fd0b; failed: best 0.96 of the mark at 12.2 h, then out of iron): seventeen iron mines were planned in 16 h. Replacement mine n153 was built by 10.2 h, 30% of its drills were dry by 10.5 h and it was declared worked out at 10.37 h, with 141 ore tiles left in its patch; its successor n162 was built by 11.5 h, judged to fall short in 8.5 min at 11.97 h, and 30% dry by 13.0 h. **More evidence (2026-12-24):** `ch10fix` seed 44444 fell from 26 to 7 blue/min between 11.1 and 11.8 h. Its main copper smelter n38 (12.5 plates/s) was planned 10.8 ore/s from mine n105, which could make 2/s, made 0.5/s and ran dry at 11.07 h; the last other feed, n35, was gone by 11.33 h. The two replacement mines the search found (n272, n273) make 1 ore/s each and feed other smelters. At 11.67 h n38 had no ore feed, while a new 4.5/s mine (n274) stood unused; the design had been asked for a new belt (B447). **Approved (user, in-session 2026-12-24: "P100 is good"); being built, off by default.** **First comparison (b6103d2, `cmp24rich`, seed 11):** missed, best 22.5/min; iron mines n62 (75% worked out at 8 h) and later others still ran dry, and smelters stood without coal after 13.7 h. The same seed without it was at 18/min at 14.8 h, not finished: both weak, so this says nothing for P100 yet. Soaks (2026-12-24; science goal min with / without): seed 11 failed at 22.5/min / 389.7 (touched once), 98765 674.3 / 594.3, 1212121 569.2 / failed (`p100b`, 9cb7e05); 46464 751.8 / 538.8; 3333 717.1 / failed (`p100b`; 889.1 on d06ef92). 4 of 5 pass; the comparison is complete.
  Also `xx95rand` seed 8033112 (b39fd0b, 29.2/min at best, 1/min at 11.4 h): the worked-out mines n96 (built for 6/s) and
  n63 (5.45/s needed) were both replaced by n124, a 2-drill mine (1/s) that cannot grow ("its growth area is blocked");
  smelter n71 then lacked iron ore 58% of the time, and with it steel, engines and blue science.
- **P101, only the shared stretch of joined belts gets the faster tier (proposed 2026-12-23; approved by the user in-session 2026-12-27: "yes, build p101"; B496).** **Deleted 2026-12-28 with its setting (user, in-session, asked whether to delete it: "3. Sure."): with it 8 of the 10 fixed seeds passed, with one tier for joined belts all 10 (ed0331f). Joined belts share the fastest tier among them again.** **Was built 2026-12-27, off by default (`rival-engineers-belt-per-line`).** A line gets the tier its own load needs. A port's shared load raises its trunk over the whole length, not only from the joint on: a trunk is a built line that others hang on (`lineKinds`), or the main line of a join still to be laid. A joint splitter takes the faster of its two lines (`splitterName`) and is swapped when its trunk is. A line that takes over part of another keeps every piece at the tier it was built with (`RouteStep.tier`) and is named by its slowest part, so a later upgrade reaches all of it. As proposed: today all belts connected by taps or merges get the tier of the fastest among them. Proposed: a route keeps the tier its own load needs; the splitter where it joins or leaves another route, and the trunk from there on, keep the trunk's tier, so nothing on a trunk gets slower. Needs a tier per piece of a route in the planner (today one per route), in the design's tier choice, the in-place belt upgrades and the build checks. No new number. A route whose load later outgrows yellow is raised in place, as now. Would be built off by default and compared. **Another case (`ac04rand` seed 3088988, f6580b7; best 10.8/min by 7.9 h):** at 6.48 h one goal (g130, 2 modules) switched 35 iron plate lines, 2,281 pieces, to fast belt in place. The planned load of routes with 1,954 of those pieces is at most the 15/s an ordinary belt carries. At about 11.5 iron plates a belt that is some 26,000 plates. At 7.8 h the mall took 11.7 iron plates/s, against 2.5 planned, engine units starved for steel, and blue science made almost nothing with only 87 jobs open. **The clearest case (`ad05randb` seed 6752307, 085d3cc):** at 5.33 h goal g59 joined two ore mines to a shared belt (2 routes) and with that swapped 2,462 built pieces to fast belt; 2,232 of them (91%) lie on routes planned at 15/s or less, among them two mine lines of 1,342 and 754 pieces at 6.5/s and 8/s. It was still placing at 7.2 h, the crew hand-crafting the belts, and every other production goal and growth waited for it: red and green ran at 48/min and no blue science module had been planned. **After sharing (B552) it costs more, as shared providers join most iron lines into one network (`c10rand` seed 3891760, 4761b85, 2026-12-27):** the goal was met at 382 min; at 476 min urgent goal g138 (2 modules, 4 connections) queued 4,340 belt swaps on 40 lines, among them plate lines planned at 0.1-1.5/s. From 490 to 600 min the crew spent 44-50% of its time fetching and finished 640-970 jobs each, almost every sampled claim a swap, while the ore mines the design asked to grow (12 to 22.5/s, 1 to 4.9/s) waited. Blue science stayed at 0-5/min. That build had only the first half of B555; the rule that raises the whole network is unchanged by the second half. **Built again 2026-12-30, always on, on `proto/belt-need` (user, in-session: "yes build the supplier cap and P101, and check the joined-line rule. If there does end up being a lane that runs over capacity we can use a lane balancer."); merged 2026-12-30 (user, in-session: "Yes to your questions", asked whether to merge belt sizing).** **Compared (`need9`, nine seeds, 8469c00e):** all nine passed, at 383, 403, 408, 435, 496, 585, 600, 610 and 895 min (16 h allowed). Changed from the first build: a line is raised for its own load and what is tapped from or joined to it (`lineLoads`), not every trunk of a port whose total is high. **The joined-line rule** took the worst case, all of a joined feed on one lane, and raised at 7.5/s. That cannot happen: a side join is offered only while the port takes at most 6/s (P44), all others join by a splitter, which keeps both lanes (engine, T2 "merge splitter": 7.50 + 7.50/s). Joined feeds now count over both lanes; a side join that stands counts twice. **Lanes in five recorded games** (60 s each, `tools/harness/probes/lanes.lua`): of 104 joins in use, 74 carry more than twice as much on one lane as on the other, 2 had a lane at its limit while the other had room. The user's lane balancer is for those; not built.
- **Deleted 2026-12-28 with its setting (user, in-session, asked which losing options to delete: "Yeah delete all of those, except for p108 and p110").** **P102, a growth that has begun to take up a running line finishes first (proposed 2026-12-23, approved 2026-12-24 (user, in-session: "P102 is fine"), built off by default: `finishCutGrowths`; B502).** A growth places what it can beside the old line, picks the old line up, then places the rest. From the first pick-up until the last piece the line is cut, yet its jobs keep the plain build priority (90) and wait behind urgent builds (95, P80), as repairs did (B501). Proposed: from the moment a growth starts to pick up standing belts, its remaining jobs get the priority of a goal that restores a supply. Until then nothing changes, so it does not decide which growth or build starts first. Measured over 234 games: 1,677 growths that rerouted lines (20 or more pieces) finished in a median of 0.15 h; 220 took over 0.5 h, 90 over 1 h (67 games), 4.9 h at most. These times include the part before the line is cut, so the cuts are shorter. The 20 growths P78 put ahead took a median of 0.03 h, but those are small ones (`re-soak/out/growcut.py`). No new number. **More evidence (2026-12-24, `ad05rand` seed 1459426, 085d3cc):** at 13.38 h g176 began to grow plastic plant n126 (415 entities picked up, its belt to advanced-circuit row n143 rerouted). It was still building at 15.5 h, while a dozen other goals had about 15,000 placements waiting. n143 read 0.83/s at 14.2 h and 0/s, 100% short of plastic, at 15.5 h; blue science fell from 24.5/min (13.8 h) to 6.6/min (15.2 h). The growth itself was ordered as B445/B470 intend. **And (`af07fixb` seed 46464, a498530):** at 6.00 h g111 began to grow the only advanced-circuit row n65 (162 pieces to pick up, 229 to build, its plastic belt rerouted); it was still building at 7.43 h, and blue science fell from 13.6/min (6.1 h) to 0-3/min (from 6.95 h) with the blue row 100% short of advanced circuits. `ch10fix` 46464 (d389c69) repeats it, and its job board shows why: of the growth's 162 pick-ups (priority 90), 41 transport belts were left at 6.5 h and 18 from 7.0 to 7.42 h (ready, unclaimed, the oldest waiting 82 min), while 95-priority work never ran out (about 230 to 4,000 jobs, mostly belts for replacement mines). The 229 new pieces cannot be placed before those 18 belts are gone. **More evidence (2026-12-24):** `ch10p92` seed 46464: the growth of its only advanced-circuit row (g111, ordered at 6.00 h) was still open at 7.08 h, with blue science at 0; the same growth stalled in `ch10fix`. `di13fix` seed 98765: growth g137 (581 pieces) took from 8.17 h to 10.72 h, and an urgent goal waited for its belt (B518). Soaks (2026-12-24, b6103d2; science goal min with / without): seed 11 931.7 / 389.7 (d06ef92, touched once, then collapsed), 98765 935.3 / 594.3 (d06ef92), 46464 693.8 / 682 (an earlier build). All pass, all later; 3333 not run. The agent recommends leaving it off.
- **P103, while no new source can be found, new consumers are sized to what the built sources have spare, science first (proposed 2026-12-24, not approved; B465).** Today a new consumer group that needs more than a built provider's spare gets a whole new provider chain; when the search (D62) finds no ground for it, nothing of the group is built (B465 holds it; before B465 it was built without a feed). Proposed: while a search for extra capacity of a resource is on, the design plans no new source of it; it hands the built sources' spare to the consumers that lead to science first, then to the rest, and sizes the new rows to that. When the search finds a source, the design plans the remainder as today. No new number. **Case:** `ae06fix` seed 3333 (d328d3d), 8.0 h: the only advanced-circuit row (0.33/s) holds blue science at 13-14/min; it cannot grow (ground blocked). The built crude field has 21.3/s spare by the design's own count, but the second row's plastic, the roboports' and the robots' share one new oil complex needing 34.6/s, so all of it has waited for a new field since 4.58 h; the search (from 3.32 h) has found none. A row of 0.57 circuits/s needs about 25 crude/s by the plain plastic recipe chain, so the spare would carry most of it.
- **P104, an inherited belt that leaves its consumer starved gives way to a better feed (proposed 2026-12-24, not built as such: the assignment itself is fixed, B511; B511).** When a mine retired for its sealed ports' sake (B259) has its belt handed to a mine that merged into it (B289), and the consumer is then measured starved of that item for a while with the heir running flat out and unable to grow, while another built mine of the item has room, the inherited belt is taken up and the port counts as unfed, so the design connects it to the mine with room. Judged on measured supply, not planned rates: in `bg09rand` 1677299 the heir was booked over its capacity and the consumer was never starved. New number: how long starved (suggest the 30 min the supply forecast already uses). **Case:** `ch10fix` seed 98765, one of the 6 belts handed on at 9 such retirements in 13 games. There the heir was itself retired 2.3 h later and the belt passed to the mine with room, so this rule would save that delay, not a lost game. **More evidence (2026-12-24, `di13fix` seed 98765, 5fe8bed):** the main copper smelter n47 (7.5/s; it feeds the older science rows) was 80-94% short of ore from 7.8 h to 12.0 h, with blue science at 0-0.5/min. Its feed was a mine of 1 ore/s (n102, on the belt inherited from n54), replaced at 9.25 h by another of 1/s (n155), which got the same belt and still fed n47 at 12.0 h. New mine n129 (15/s after its growth) delivered 2.2/s to the newer smelter n128 at 12.0 h and was not connected to n47. The design plans only 1.05 ore/s for n47. On d389c69 (`ch10fix`) the same belt went to n129 instead, and the seed got to 29.2/min. So here the rule would save more than a delay. **User, in-session 2026-12-24: "104 seems like a bug with how it's being assigned": to be fixed as a bug in the hand-over (B511), not built as this rule.**
- **On at 0.8 by default, no off value (user, in-session 2026-12-27).** **P105, power builds go first only while power is short (proposed 2026-12-24, approved the same day, built off by default: `powerFirstShare`; B517).** A power goal keeps its priority (100, poles 150) while the grid is short or nearly so; otherwise its jobs are placed like a plain build's (90), so repairs and restored supplies (95) go before them. New number: the share of capacity in use above which power counts as short (suggest 0.8). **Case:** `ch10fixb` seed 11, one game of 22; at 0.58 in use, 1,166 solar panels and accumulators held a cut engine line for 2 h. **Approved (user, in-session 2026-12-24: "P105 is good"); built off by default, `rival-engineers-power-first-share`; poles keep their priority of 150, as in every build.** Soaks (2026-12-24, b6103d2; science goal min with / without on d06ef92): 11 510.7 / 389.7 (touched once), 46464 394.8 / 538.8, 98765 668.3 / 594.3, 3333 508.1 / 889.1: 4 of 4 pass, all techs by 512-526. One game each way per seed; seeds vary by hours between builds.
- **P106, a repair may not re-lay more of other lines than a growth may (proposed 2026-12-24, not approved; B519).** A growth that would pick up more than 400 pieces of other flows is refused and a parallel provider is planned instead (B242, B342). A reroute repair has no such limit. Proposed: the same limit for repairs; over it, the repair is not started and the starved consumer gets a new feed from the design. No new number. **Evidence:** all logs on disk (repeats of a seed count each time; `re-soak/out/bigrepair.py`): 66 reroute repairs of 1,000 pieces or more in 58 games, 29 of them with no finish in the log (abandoned, or the game ended first), the others a median of 1.0 h and up to 3.0 h; repairs under 100 pieces: 479, 29 without a finish, median under 0.01 h. **Case:** `ej14fix` seed 3333, g137: 3,225 pieces on 22 routes for one smelter short of 0.6 coal/s; the plastic row's coal was cut for 2 h. Not known: how often such a repair did good, and whether the ports can take a new feed without it. **User, in-session 2026-12-24: "with the repair, what caused it in the first place": a one-belt hole left by a removed splitter (B519, fixed there); the limit is on hold.**
- **Deleted 2026-12-28 with its setting (user, in-session, asked which losing options to delete: "Yeah delete all of those, except for p108 and p110").** **P107, a goal whose search has found its ore or oil is planned next (proposed 2026-12-24, approved the same day (user, in-session: "p107 is fine"), built off by default: `foundSourceNext`; B521).** After an outpost finds the resource (`EXPLORING`, phase `retry`), the goal that needs the new source waits for its turn among the others. Of 120 games' searches 97 such waits ended in the goal's plan, 23 of them after more than 1 h; `gn24fix` seed 3333 waited 3.3 h (7.28 to 10.58 h) with every blue-science expansion held for that crude (B465). Proposed: while the search is in `retry` and the design still asks for the source, that goal is selected before the other goals that are not urgent (P80). As built: after urgent goals and the robot hub's (the user kept the robot priority on 2026-12-23), once per outpost, and it still waits for a running production goal. Risk: an expansion goes ahead of something that matters more. Off by default, with a comparison run. Soaks (2026-12-24): with B521's fix it changed nothing on 3333 (`p107fix`) and 1459426 (`p107rand`): the logs equal `ho24`'s line for line to 10.6 h, both stopped; the wait from the find to the plan was 0.4 h without it. 1212121 failed with it too (`p107b`, best 22.9/min; 26.2 without). The agent recommends leaving it off.
- **Replaced 2026-12-28 by P136, which has no list of items; its setting is deleted (user, in-session: "Yeah p108, do the general idea").** **P108, no separate stock rows for steel and engines (idea by the user, in-session 2026-12-24: "maybe instead of having specific modules for engines and stuff to be stored for engineer use, just add x extra capacity to whatever is planned first and then have a chest to store it, with a capacity limit on the chest"; scope and details below proposed by the agent, approved the same day (user, in-session: "sounds good"), built off by default: `sharedStockItems`; B515).** Measured (20 recent games): 13.7 stock rows a game; the science chain also makes the item of 2.6 of them: steel, engine units and plastic (plastic's row is already a chest on the producer's line). Labs, furnaces, poles and the rest are made for building only and have no other producer to join. After 4 h the engine stock row (0.1/s) stood blocked in 97% of snapshots and the steel one (0.25/s) in 56%; in 19% and 17% another module lacked the item at the same time. Both stand at about 2 h, usually before science's own row (steel in 15 of 17 games, engines in 11 of 17). Proposed: the design plans one producer per item, sized for its consumers plus the stock row's present rate (engines 0.1/s, steel 0.25/s), with the capped chest at its head (D42/D51, 2 slots); the first one planned serves the crew alone and later consumers join it. The chest fills first, then everything goes to science. Risk: the first row must grow in place or get a parallel row when science comes, and one broken producer stops both. **As built:** the chest is not at the producer's head but the small chest module on a belt from it (`buffer-sink`, B334), which the crew's supply rules already know; its demand is at least what the two-machine (four-furnace) stock row made, so x follows from that row and is no new number. A splitter shares the belt, so the chest fills beside science, not strictly first. A stock row that stands stays. **Correction:** plastic has the chest but not the sharing: in the two games looked at (`gn24rand` 7741326, `gn24fix` 98765) its chest had a plastic producer of its own (0.9/s for a 0.13/s demand). Soaks (2026-12-24): 98765 failed (best 26.3/min; without it 594.3 on d06ef92), from B524's copper cut, not traced to the sharing. 3333 passed at 813.1 (failed without it, `ho24fix`). 46464 passed at 584.8 (538.8 without). 11 passed at 918.7 (techs 587.2; 2-16/min for most of 9-15 h, 33/min at the end). Complete: 3 of 4; no clear gain. The agent recommends leaving it off.
- **P109, idle machines count as spare (proposed 2026-12-24, REJECTED the same day (user, in-session: "no p109 isn't a good solution. the fix should be more intelligent planning in the first place"); do not build; B515).** A built producer offers new or short consumers only what it was planned to make (B65), because its own feed was sized for that. So a 0.9/s plastic plant planned for a 0.13/s stock chest offers nothing while a red-circuit row next in line starves for plastic (`ho24fix` seed 3333). Proposed: a producer that is measured blocked, and whose inputs' suppliers have room, offers its machines' full rate; its feeds' planned rates are raised with it, as they are when a module grows. Only blocked producers, so B65's case (an under-fed smelter that looks half free) stays out. Off by default, with a comparison run. Of 127 idle producers beside a starved science consumer in 43 games, 96 had under half their machines' rate booked.
- **P110, plan producers for the final target (direction by the user, in-session 2026-12-24: "the fix should be more intelligent planning in the first place"; experiment approved: "go ahead and experiment"; no design decided yet; B515).** Measured (`re-soak/out/dupplan.py`, 23 recent games): 68 new makers of non-raw items a game; 12 of them were planned while producers of the item already in the graph had enough machines free (6.7 before 6 h; iron plate, gears, circuits, belts most; distance not looked at), and such a one is planned at 21% of its machines' rate (median). Cause: the design sizes a producer's feeds for the demand it sees now, `spare` counts the planned rate (B65), and the stages raise the target step by step (blue 10, then 33/min). Experiment: the design replayed stage by stage offline, with and without the final totals. **Offline result (worktree re-plan, `re-soak/out/p110-experiment.diff`, test `plan-ahead`; the real design code over seven steps from 10 red/min to 33 of each with all stock rows, each step taken as built, five saved contexts: 3333, 44444, 98765, 1459426, 6752307; the design graph only: no map, distances, routes, build time or research):** when blue starts, today's planner has 304 crafting machines on average; with each new producer's feeds planned for its machines' full rate, up to what the final total leaves over after the other producers (not in the first stage), 238 (-22%); at the end 555 and 480 (-14%), makers 46 and 40. New makers beside enough free machines: 11 today, 2-4. Cost: mines are planned for 21/s instead of 10/s of ore, coal and the rest at 30 red and green, 32/s instead of 17/s when blue starts, 53/s instead of 47/s at the end; power 35 instead of 29 MW when blue starts. Filling already in the first stage saves most machines (413 at the end) but plans 17/s of mines instead of 1/s at the very start. Looking one stage ahead saves less when blue starts (281). Sizing buildings for the later total needs 406 machines when blue starts: worse. Recommended: the first of these. **Built off by default (approved 2026-12-24, user, in-session: "go ahead"): `planForFinal`.** `DS.finalTotals` designs the last stage on an empty map with every recipe enabled (mall, known stock and the robot stock included), again when the target, the stock, the known resources or the machines' tiers change; `ST.horizon` adds what the makers in the graph are planned for. From the second stage a new maker is planned for its machines' full rate, up to what is left of the total; one that stands keeps its plan. The last module of a chain is no larger than before, but what feeds it can be (plastic 0.9 to 1.2/s in the T1 case). Comparison: `m7-*-planahead.toml` on 3333, 98765, 46464, 11. Baseline on the same mod code without it: `ho24fix` (7976bac) seed 3333 failed, best 23.1/min. Red circuits held blue back throughout: short of plastic at 9-10.7 h (n56 0.9/s, the next plant not built), of green circuits at 12.5 h, of copper plates at 14.5-15.8 h (the one large copper smelter 3.6-3.7 of 12.5/s; copper mines made 4-5/s from 5 to 10 h, the final total is 9.9 plates/s). Soaks (2026-12-24, 9cb7e05; science goal min with / without): 1212121 629.2 / failed, 3333 849.1 / failed (`ho24fix`), 98765 789.3 / 594.3 (d06ef92), 5387208 516.5 / none; 6752307 stopped by fail-fast at 107 min (B525). 46464 579.8 / 538.8, 1459426 603.1 / 742.1, 11 511.7 / 389.7 (d06ef92, touched once). 6752307 stalled at 107 min (B525); with that fix 465.2. Full sweeps on 816d2bf with B525's fix: `pa24fix`, `pa24rand`. **On 816d2bf (P110 on):** 44444 372.2 (470.2 on `ho24fix`), 3333 540.0, 222 729.9 (724.9). The coal fix (B525) changes games from minute 4, so the fair baseline is `base24fix` (same commit, option off), running. 98765 465.3 (then ~30/min to 13.7 h). 1212121 is failing at 12 h (0-9/min since 7 h): engines lack iron plate, smelters lack ore, small mines work out one after another (B523). Fair baseline for 98765 (`base24fix`): 585.3, so 120 min sooner with P110. 46464 441.8. Random seeds (`pa24rand`): 2034469 424.1 (blackout from 14 h, B527). `base24fix` (option off) 3333: science goal 467.0, techs 664.1 (P110: 540.0, 538.0); so against the fair baseline P110 is 73 min later to the goal and 126 min sooner to all techs there. 6666666 629.0 (689.0 on `ho24fix`). 1212121 failed on 816d2bf (best 21.2/min, 84 of 89 techs). Random seed 4361783 445.8 (techs 472.0). 11 675.7 (techs 606.0; 0-8/min from 9.3 to 10.3 h, 34/min at the end). Plain runs of the random seeds: `base24rand`. 555555 failed at 28.8/min (543.1 on `ho24fix`; B528). Random 8646103 574.0 (techs 597.3; stopped at 629 min by fail-fast, B529). 5480563 452.4 (techs 516.3). Plain (`base24rand`) 4361783: 556.8 (techs 558.5) against 445.8 (472.0) with P110. Plain (`base24fixb`) 555555 passes at 388.1 (techs 454.3), where P110 failed. 8080808 stopped at 13.9 h, 18/min flat since 7.9 h: one red row at 0.3/s, a planning bug not tied to P110 (B531). So 7 of the 10 fixed seeds, 2 missed, 1 stopped short. Plain (`base24rand`) 2034469: 599.1 (techs 541.9). Final: fixed 7 passed, 2 missed, 8080808 stopped; random 7 of 8: 1376111 682.5, 5581724 447.6, 2229258 704.1, 3088988 547.2 pass, 7587711 missed (0.808; 498.4 plain). Plain on 816d2bf: fixed 11 489.7, 222 491.9, 3333 467.0, 98765 585.3, 555555 388.1, 6666666 690.0 pass, 46464 (0.975) and 1212121 (0.908) miss, 44444 and 8080808 to come; random 5 of 5: 2034469 599.1, 4361783 556.8, 5480563 592.4, 7587711 498.4, 8646103 647.0. Plain 44444 404.2 (techs 597.3; 372/472 with P110). Random 1264816 483.4 (1.016; techs 706.1), then 2-5/min from 9.5 to 14.5 h (steel starved of iron). Random total 8 of 9; the P110 sweeps are finished. Plain on 816d2bf is complete: 8 of 10 fixed (8080808 551.9), misses 46464 and 1212121. With P91 (`pa91`, 816d2bf): 2034469 630.1; 1212121 missed at 0.996 (best at 408.7 min), techs 748.2. Stopped there (98765, 3333, 46464 not played): it changes no recommendation.
- **Deleted 2026-12-28 with its setting (user, in-session, asked which losing options to delete: "Yeah delete all of those, except for p108 and p110").** **P111, a belt that restores a lost supply is built of belts the crew has (proposed 2026-12-24, not approved; B524).** A goal that feeds a starved port again (D92) plans its belts at the tier the rate asks for, and takes in-place upgrades of other belts along. On `p108fix` seed 98765 the main copper smelter then stood without ore for 2.3 h, most of it waiting for some 400 fast belts to be crafted. Proposed: such a goal's new belt is planned at the best tier the stock can cover for the whole route, even if it carries less than planned, and in-place upgrades are left to a later goal; the belt is upgraded in place once the fast belts are there. To check first: how often restoring goals wait for belts in the finished games, and whether slower belts were in stock then. Cost: a second pass over the belt, and less than the full rate until then. Checked (2026-12-24, 27 finished games, 5-min board samples): 410 samples had 20 or more fast-belt jobs at priority 95 ready with none in stock (`p108fix` 98765 77, `ho24fix` 1212121 50, both fails); not every such job restores a feed. In 218 of them ordinary-belt jobs were open too, and in at most 115 the crew had ordinary belts (the board counts a job as stocked when one belt is there, not enough for all); 1 of 24 on 1212121. So the stock alone would often not cover the route. An ordinary belt takes 1.5 iron and 0.5 s by hand from plates, a fast one 11.5 iron and 3.5 s: 400 are 600 iron and 3.3 min against 4600 and 23. The rule would therefore be: always the ordinary belt for such a route, crafted if need be. **Revised form (always ordinary belts for the restoring route, other upgrades left to a later goal) approved 2026-12-24 (user, in-session: "sure") to build off by default and compare on 98765, 1212121, 3333, 46464. Not built yet.** Reading for it: `goal.restores` (`GH.restoringEdges`) marks such goals; P84's background swaps already take tier-only reworks out of a goal. *As built (`plainRestoreBelts`, off):* `GH.plainEdges` recognises a goal that feeds a port with no feed left, or only retiring ones; its new belts ask for the first tier and its upgrades are dropped, and the next design asks for the faster tier again. A belt that joins a fast line still takes that line's tier. D94's relief of a bottleneck is not such a goal. `m7-*-plainbelts.toml`. **First result (`p111fix`, 816d2bf):** 98765 passed, science goal 585.3 min (694.3 on `ho24fix`, 594.3 on `gn24fix`); 13 supplies restored, belt upgrades held back in 1 of them. 3333 passed at 467.0 (one half hour at 30 or more, then 9/min from 8.6 to 10.6 h; 31/min at 11.1 h); techs 664.1; failed on `ho24fix`, 889.1 on `gn24fix`; 8 supplies restored, no belt upgrade held back in any. With P91 on 1212121 (`p91p111`, stopped at 11.5 h for memory) the game equals P91 alone to 9.15 h: 31 of 33 restored supplies had no belt upgrade to hold back. The option-off run (`base24fix`) of 3333 and 98765 gives the same science rates as the P111 games as far as it has played (7.1 h, 8.1 h). **Outcome (2026-12-24):** `base24fix` (same commit, option off) passed 98765 at the same 585.3 min, techs 514.0 against 514.2; the games are alike. `p111fix` stopped (1212121 at ~13 h, 0-1/min; 46464 at ~9 h). The agent recommends leaving it off. 3333 is the same with and without it too (467.0 / 664.1).
- **P112, a limit on the mall's output chests (proposed 2026-12-24; approved with changes by the user, in-session 2026-12-24; B526).** Today each mall chest fills all 32 slots: 1,600 assemblers, 1,600 drills. Proposed: a mall chest holds `module-buffer-slots` stacks (the existing setting, 2: 100 assemblers or drills), except ordinary belts and pipes, which the crew uses by the thousand and which keep the full chest. Plates then pass on to the splitter and underground machines behind. No new number. Would be built off by default and compared on 98765, 1212121, 3333 and 46464. **Decision (user, in-session 2026-12-24):** "p112 is fine, but only on materials that aren't used commonly. size the limits to how much we need the materials and how expensive it is to maek them". So the flat 2 stacks are dropped. **Built (`rival-engineers-mall-spare-ore`, 0 = off):** a chest holds the most of its item the open jobs ever asked for at once, plus a spare of at most as much again and at most `mall-spare-ore` raw ore's worth (the dearer the item, the smaller), in whole stacks, at least one. Not limited: ordinary belts, underground belts, pipes, underground pipes, inserters and gears. Which items count as common, and the 1,000 ore of the comparison run, are the agent's choice from the peaks waiting to be placed in 13 games of 816d2bf: belts 1,326-3,935, underground pipes up to 708, pipes 473, underground belts 258, inserters 181; against drills 64, assemblers 46, long-handed inserters 22, splitters 14, iron chests 13, burner inserters 11. At those peaks: 2 stacks of assemblers and drills, 1 of the rest. Compared as `mallcap` with `base24fix`. Built f4c24b3; `p112fix` runs on 1212121, 98765, 3333, 46464. **Results so far** (plain in brackets): 3333 433.0 (467.0), techs 667.5 (664.1); 98765 803.3 (585.3), techs 555.8 (514.0), 20/min from 8 to 11.5 h with one blue row (P89); 1212121 missed at 0.379, techs unfinished (missed at 0.908, techs 687.7), iron 8-18/s. By hand: ordinary belts 13/14/24% (55/42/29%), underground belts 23/16/19% (100/100/38%), underground pipes 2/6/11% (100/100/21%), for 3333/98765/1212121. Machines made 211-277 drills (774-1,902) and 243-761 assemblers (1,655-1,787); first underground belts by 3-4 h (9 h or never). 46464 missed at 0.917 (0.975 plain), techs 804.7 (627.4). **All four played: 2 pass, 2 miss, the same seeds as plain;** the handwork and the hoard of drills and assemblers fall clearly, science does not come sooner. Recommended: stays off. **On for every mall chest (user, in-session 2026-12-28: "Yes every mall chest should be limited", "Belts can have a larger limit", "Make sure the chests are capped on capacity"):** the list of common items that kept a whole chest is gone; belts keep as much again as the most ever needed at once, whatever they cost. In the last picture of `rand20` seed 3891760 the mall still held 1,600 drills and 1,600 assemblers. Rows' chests were limited already (2 stacks; D51, D87). The spare of 1,000 ore is the agent's number.
- **P113, the ore forecast asks what the factory needs and what really fits (proposed 2026-12-25, not approved; B530, B523).** P71 decides whether to look for new ore by comparing the free ore with what the mines in service give. Proposed: (a) compare with what the built and planned consumers of that ore are planned to use, so mines that are retiring or running dry still count as need; (b) count for each free patch only what a mine placed there would give (the placement search with its own size steps, as when a mine is really planned), not single drill spots; (c) check this also while the present mines still have ore, against the ore they will still give at the end of the lead time. The radar search, its lead time (120 min, `factory-explore-ahead-minutes`) and what it blocks stay as they are. No new number. Cost: a placement search per patch and check (B393's g107 search alone visited 26,712 candidates), so it needs spreading over ticks or remembering per patch. Limit: it finds iron earlier; it does not make small mines last longer (P92, P100). **More evidence (2026-12-27, `re-soak/out/explore.py`, 82 games on dfbb48c, 29dcc1d and 002e08f):** after 4 h a search for new ground held a goal for 30 min or more in 36 games (39 searches: crude oil 16, iron 10, coal 8, copper 5; the longest 501, 331 and 306 min). `c1rand` seed 7718665: the copper planned for rose from 5 to 22 ore/s at 10-11 h, and the search ahead began at 11.17 h with 64 min of ore left under the mines and nothing free on known ground; copper plates fell to 1.2/s. A longer lead time alone, an existing setting, is compared as `m7-*-powergrow-ahead.toml` (240 min). The search ahead never covers crude oil (`oreReserves`: "fluid wells have no entry"), the most frequent of the 39. Added to the proposal: (d) crude too: search ahead when the free fields on known ground cannot give what the design still wants of it.
- **P114, a row that takes over hand-crafting counts by the crew time it frees (proposed 2026-12-25, not approved; P91, P94).** P94 ranks production goals by how far each holds science back (`limits`). A stock row (fast belts, boilers, medium poles) feeds no science row, so it scores 0 and waits behind everything that scores and, among zeros, in design order behind the robot chain; each new stage puts more goals before it. Evidence: `p91why` 555555 (P91's line); in `p91all` 555555 the fast-belt row was never built and the crew made 4,722 fast belts by hand. Proposed: a stock row's score is the share of the crew's working time spent hand-crafting its item (and the parts crafted for it) over the last game-hour, on the same 0-1 scale as `limits`; so a row that would free a tenth of the crew goes before one that holds science back by less than that. Power, restored supplies and rows science waits for fully still go first. One new number: the one-hour window. Changes what is planned first.
- **P115** (proposed 2026-12-25, not approved): **an in-place upgrade swaps only what the new rate needs.** A row's belts and inserters stay as they are when their tier already carries the upgraded rate; only the machines are swapped. Case: B533 (109 fast belts and 25 fast inserters for a row going from 0.2 to 0.3/s; nothing in stock; rolled back; blue science capped at 12/min for four hours). To check first: which of the row's belts really carry more than a plain belt can, and whether an inserter limits the faster machine. Off by default, tested separately.
- **B608, a row further below its plan than the plan's margin is short (user, in-session 2026-12-28: "Yeah go ahead" to
  building it on its own branch and comparing it in full games; to be merged only after that and a new yes):** the
  tolerance is `1 - 1 / factory-design-margin` (9%), counted in whole items of a reading. It was a setting of its own
  (`reconcile-shortfall`, 25%), so blue science at 26/min of 33 planned read as fine: `base137` seed 3891760 stayed there
  for hours and missed the goal; 88 of 555 half-hours of the last stage were at 24.7-30/min (55 games).
- **P150, a maker with room keeps a way out (user, in-session 2026-12-30: "yes build the walled-in fix"; `proto/way-out`,
  merged 2026-12-31; B634).** The makers that can still take a consumer (room of at least `factory-min-top-up`) count in the check
  of P147: a finished plan that closes the last way out from their belts is planned again with that way kept clear. The
  agent had proposed a lane reserved for every such maker; checking each plan instead takes no ground from plans that close
  nothing. A maker whose belts are 160 tiles or longer in all is not checked. One a plan places and closes in itself is not
  covered: moving its belts was tried on the recorded plans and freed none of the three.
  The check takes one module of the base a planner step, within the per-tick budget. A growth still checks unused ports only:
  it is planned in one go.
- **P144, one set of numbers: the current plan (user, in-session 2026-12-28: "the plan should always be accurate since
  everything else should be derived from the plan. we should try and minimize the amount of growth that happens that
  deviates from the plan, ideally none"; built to compare in full games, to be merged only after that and a new yes):**
  every new plan writes what it asks onto the rows and belts that stand (`logical.ts` `applyPlan`). Before, a belt kept
  the rate of the day it was laid (142 of 39,787 hourly readings ever changed), so a row with more consumers than on that
  day looked as if it took more than planned, and smelters grew from measurements: 42% of the iron added between the
  green and blue stages (36 games). With it: a consumer that gets what the plan gives it is not short, whatever it could
  use (B367 had that for labs only; now for the mall and the stock rows too, which narrows D91's B329), and what a
  consumer was measured taking no longer raises the plan (this replaces M7c's rule of 2026-11-01, approved by the user
  then). A consumer that gets less than planned is still traced and its cause repaired or grown. Measured use still counts
  against what a provider offers new consumers. A belt the plan leaves out carries
  what the planned belts that stand do not bring to its port (B594; user, in-session 2026-12-30; before, it kept its rate);
  `design.unplanned` counts them.
- **P116, the next stage starts as soon as the packs of the present one are automated** (proposed 2026-12-25 as a shorter wait; the user, in-session 2026-12-28, agreed to "testing the earlier blue start" in full games ("Yeah go ahead"); to be merged only after the comparison and a new yes). Before, stage 2 (red and green) ended when nothing at all was pending, or 120 minutes after its packs were automated (an agent value from B272). Each finished build asks for the next, so in 47 games the wait was 82 game-min in the median; 12 of 40 waited for the timer with 1-4 goals left. In the 35 games that waited 30 min or more, blue was automated 100 min after the stage began, whenever that was. During the wait the crew places as many pieces as later (51 against 49 a minute): 28% for more red and green, 23% for the mall, 10% for the stock of engines, the rest poles, power, steel. The labs have no useful research left from about 60 min after green: `oil-processing` is unlocked by pumping crude, and the oil field belongs to the blue stage; in none of the 35 games was the blue pack researched before that stage began (`out/checks/between.py`, `between2.py`). What is left of a stage stays in the design of the next. The small blue stage still ends with the robot technologies (D93), 120 minutes the fallback. Built always-on on `proto/stage-when-automated`. No new tuning number.
- **Replaced 2026-12-28 by P137, its setting deleted.** **P117** (proposed 2026-12-25, approved the same day (user, in-session: "yeah go ahead with p117"), built off by default: `powerGrowsFirstShare`): **a power growth holds other growths only while power is short** (extends P105 from the crew's jobs to the growth queue; B534). Today, while any growth of a power plant or its coal mine is pending, `selectGoals` starts no other growth. With the setting on, that holds only while the share of power capacity in use is at or above `powerFirstShare` (P105's number, 0.8 suggested); below it power growths are ranked like the rest. Off by default, tested separately. Risk: power is planned for machines that are about to start, so the load may rise faster than a late plant can be built. **Built (2026-12-25):** below the share a pending power growth also holds no new production or mall goal (it did before), or those would wait longer while other rows take their turns; one under way still does. In 681 samples of `b531*`/`b532*` with both kinds waiting, the power growth stood behind the others in the list every time. Comparison `m7-*-powergrow.toml`.
- **P118** (proposed and approved 2026-12-25; user, in-session: "yeah just set the limit to one stack of 10 no need for testing"): **the roboport row's chests hold the stock it is sized for** (B536). The row is planned to stock 10 roboports, but its two chests take 65. Each chest would hold one stack (10), the smallest limit there is, so 20 and what is in the machines. The robot goals, the grid and the row's even share of the circuits stay as they are. Built as the plain behaviour, with no setting and no comparison runs, as the user asked (`stockChestSlots`); the row's planned draw follows the smaller chests.
- **P119** (proposed 2026-12-27, not approved): **a plastic row that finds no crude oil takes gas from a refinery complex with gas to spare** (B539). Today such a row is planned on a crude field of its own; with no free field it waits (B465), however much gas the built complexes leave unused. With the setting on, a plastic row about to wait for crude is planned on the petroleum of a built complex whose planned consumers leave enough of its gas, if there is one. Nothing changes for a row that finds crude. To check first: that the gas-fed plastic row can be planned beside a complex built for something else, and that a pipe finds a way (one from the same field did not). Off by default, compared on 8080808 and 1376111. No new number.
- **P120** (proposed 2026-12-27; **rejected by the user in-session 2026-12-28: "robots keep priority"**): **while blue science lacks red circuits, the roboport row gets only what blue science leaves.** Evidence (64 `c1*`-`c3*` games, `re-soak/out/acsplit.py`, 10 s belt readings): in the 163 h (44 games) when a blue row stood at least half starved of red circuits, 32% of its provider's circuits went to the roboport row, 63% to blue science. Cross-check by count (`roboac.py`, 46 games): 2,650 roboports at 45 circuits are 17% of all red circuits made, 33-41% in games that missed (`c1rand105` 1677299 and 7718665, `c1rand` 7718665). Cost: roboports, and so robot building, come later. Proposed: a priority split at the circuit row's output, blue science first; the roboport row keeps its place in the build order; off by default. Not known: how much science the later robots would cost. **One game step by step (`c3fix` seed 8080808, 7d24e22):** blue row n102 worked 100% on 0.7-1.1 red circuits/s until 7.83 h; at 8.0 h the roboport row n138 joined the same circuit row n95 (planned 0.28/s to blue, 0.25/s to roboports) and n102 fell to 10-20%, science from 33 to 5/min. Two drains: the roboport row's belt (0.1-0.2/s), and n95's own chest, which the crew takes parts from (0.63 of 0.75/s made, 8.5 h; 12 roboport goals from 7.6 h). n95 also lacked copper 30-53% of the time. So the priority must cover the chest too, which reopens D96's "size only" choice.
- **P121** (proposed 2026-12-27, approved the same day with splitters added (user, in-session: "yes have machine for underground belts and splitters"), built off by default: `stockHandMadeBeltParts`; compared together with P91 as `m7-*-cand2-parts`): **machines also make the underground belts the crew keeps hand-making** (extends P91, which covers only plain belts of a raised tier). Evidence (`re-soak/out/ugwait.py`, `ugsplit.py`; 73 `c1*`-`c4*` games with P91 off, job board every 5 game minutes from 4 h on, 540 h): undergrounds were short (to place, unclaimed, none in stock) in 41% of the snapshots, and were the only belt piece short in 15% (83 h): fast ones 56 h, basic ones 24 h, both 2.5 h; median 20 pieces short. No graph of 84 games shows a row for either (the curated mall's own products are not nodes, so basic ones may be made there). Case: `c3rand` 1376111, g196, the copper line that replaces a worn-out mine: 54 fast undergrounds short at 9.17 h with the fast belts nearly done (19 of 55 left unclaimed, in stock), 37 at 9.42 h, science at 3/min. Not measured: how much science the wait costs; whether the short pieces held up the goal in the other games. Proposed: `buildStock` counts an underground belt whose recipe is in `handMade`, as P91 does for belts (splitters too, by the user; they take three ingredients, so they need `factoryRowInputs` 3 or more: default 2, candidate 4); its own setting, off by default. Cost: up to two more rows a game, drawing gears and plates (a fast underground takes 20 gears and a basic underground).
- **Now the only behaviour (user, in-session 2026-12-27); the setting is gone, and robot builds and supply repairs wait too (B571).** **P122** (proposed 2026-12-27; changed by the user the same day, in-session: "can't we just make it so the growth is required to happen first before assigning to the plan"): **a supplier grows before new rows are connected to it** (extends P96). Built off by default: `growthBeforeRows` (`goal-holds.ts` `growthFirst`): a production or mall goal waits while its supplier, less what the modules feeding it lack, cannot carry it and something that adds supply is pending or building; that growth takes the waiting row's rank (P94); a growth that keeps failing is not waited for (the design then picks another supplier, B227); goals that restore supply never wait. In the case below the growth (5 to 9.8/s) was queued at 7.50 h, last, at rank 0. The proposal as first written: P96 refuses a module already booked past its capacity, but still offers one below it with all its room to grow in place (`stage.ts`, `room + growableInPlace`), so one design step can book far past it. Case: `c3fix` (7d24e22) 46464, copper smelter n54 (5/s, fed by three mines of 1/s): at 7.5 h red-circuit row n132 (2.6/s) and circuit row n133 (4.56/s) were booked on it together, 1.85 -> 9.01/s, though mine n82 had just reported no ore in its growth area (7.47 h) and n55 was running out (7.42 h). It never grew; it made 1.5-3.8/s, circuits starved for copper, and blue science was 0 from 9.8 h, while smelters n16, n47 and n49 (3.75/s) stood 75-97% blocked at 10 h. Count (`re-soak/out/promised.py`, 21 `c3*`/`c4*` games, finished and running): 58 such jumps past 1.25x capacity in 20 games; 31 were covered later (median 0.5 h), 27 were still open at the last reading (median 4.5 h). Not measured: what it costs science; games that passed have them too (3891760: two iron smelters, 1.2/s booked to 4.7-4.9, open 11-12 h). Proposed: offer `room` plus only a growth already being built; a consumer that does not fit goes to another module with spare output or gets its own. Its own setting, off by default. Cost: more separate smelters and mines (B65 chose growth to avoid that), so more building and land; a milder form offers growth only as far as the module's own feeds (mines with ore and room) can follow.
  Measured 2026-12-27 on 22 finished games (tracker P123): after the 30/min stage begins, the last expansion of blue's
  engines is asked for after 1.4 h and of its red circuits after 1.8 h (medians; 4-9 h in the worst), then planned at
  once and built in 0.2-0.3 h. In 8646103 the engine expansion was pending in the queue 0.1 h after the stage began and was
  started 7.8 h after it; with this rule the same seed had full engines after 1.3 h instead of 9.1 h (one pair of games).
- **P124** (proposed 2026-12-27, not approved; revives the idea noted under B515): **a module that lacks an input is first connected to a module of that item that stands idle, before its own supplier is grown or a parallel one is planned.** Evidence (24 finished `c3*`/`c5*`/`c6*` games, 490 graphs from 5 h on): 43% of all machines in modules stand with a full output, 71% of that is capacity above what the connected consumers were planned for (furnace stacks at full size, D84; whole-patch mines, D52). At the same time consumers lack 3.2 iron plates/s, 5.2 iron ore/s and 0.7 copper plates/s on average, and the idle capacity of *other* modules of the item would cover 89-100%, 90-97% and 76-87% of it. In 47% (iron plates), 45% (iron ore) and 22% (copper plates) of the shortage the consumer's own supplier runs flat out. Not measured: how far the idle modules stand from the consumers, whether a route exists, and what it would give science: most missing iron plates are the mall's (78% where the supplier is flat out) and steel's. **Checked the same day (45 finished and unfinished games of the same sweeps, from 5 h on):** (1) the planner sees 6-7% of the idle capacity as spare: `spareForNode` offers planned rate minus booked draws (B65), plus growth in place; the rest is machines above their own plan. So this needs what P109 (rejected) proposed, or better plans (P110). (2) 73% of the missing iron plates, 54% of the ore and 83% of the copper plates are above what the consumer itself was planned to get: its machines are oversized too, so the shortage quoted above overstates the need. (3) Idle capacity within 150 tiles covers 69% of the missing iron plates, 34% of the copper plates and 26% of the ore. Routes not checked. **Replaced by B552, for every producer (user, in-session 2026-12-27).** **Approved for makers with no customer at all (user, in-session 2026-12-30: "yes to all four, with the idle mines, figure out why they are idle first since they should only be reassigned if the plan says there is capacity"):** the cause first; an idle maker is given a customer only where the plan has capacity for it. **Found 2026-12-30 (`need9`, nine games):** 52 modules stood an hour or more without a consumer. About half waited for the next module of their chain. Of the 17 mines among them 14 had lost the smelter they were built for: the design gives a consumer only to a producer that holds its whole demand, and these gave less than a smelter's full draw, so another mine was built. **Built on `proto/four-fixes`:** a demand no producer holds whole is supplied by the ones that stand idle, each as far as the plan says it has room (`roomLeft`), and only the rest by a new one (P77 (b)'s rule); a port that producers of different families feed keeps all of them on the next pass (before, one was asked for the whole demand and got a parallel mine). No new number. A consumer with a supplier of its own still has that one grown first: the other half of P124 is not built.
- **P125** (REJECTED by the user, in-session 2026-12-27; proposed the same day as an exception to D52): **a stone or coal mine grows by the drills it needs, not by its whole patch.** Evidence (24 finished games): stone mines grew 19 times, 1 to 10/s (medians) for 0.28/s asked, and none ever delivered more than the old size could; 34 of the 71 coal growths from the plan that could be followed were never used either. Cost of all unused mine growths: 267 structures a game, about 1% of what is built, so a small gain. Iron and copper mines are left alone: 37 of 42 and 16 of 16 growths that could be followed did deliver more than the old size could.
- **P126** (idea by the user, in-session 2026-12-27: "other modules that are potential targets for larger discrete sizing? I'm thinking stuff like green circuits"; scope proposed by the agent; approved 2026-12-27 (user, in-session: "yes, build p126 once sharing is tested") for red circuits, engines and blue science, off by default, after B552's full games): **build the blue chain's makers at one standard size, for the final target, instead of growing them.** 28 games of 8 h or more (`c3*`, `c5*`, `c6*`), growths per game after a module was first built: red circuits 3.4 (1.6 modules, can make 1.2/s, make 0.9), blue science 3.7 (1.1 modules), engines 2.8 (2.0 modules, 0.8/s, 0.6), steel 3.8 (2.4 modules, 2.8/s, 1.5), green circuits 1.0 (2.3 modules, 5.9/s, 2.6). P123: red circuits and engines cost 23% and 16% of the packs lost, blue rows 28%. Not measured: the later start of a bigger first build.
- **P127, robots come from machines only, without a limit (user, in-session 2026-12-27; replaces P49's "about 50"):** "robots don't need to be handcrafted as a priority, waste of time. Let them only be automated. There should be no limit to the amount of robots in the network." The crew never hand-crafts a construction robot; its own ten (D82 b) come from the row once they are there, and the rest of its equipment does not wait for them. `factory-network-robots` defaults to 0, no limit: the crew puts every robot the row makes into the hub until the roboport is full. Agent choice: robots owed to the crew's personal roboports stay in the row's chests; the first chest feeds the hub either way.
- **P128, the roboport network grows towards the work (proposed 2026-12-27, not approved).** The next grid cell is chosen by the modules and supply chests already standing, one step from the network, starting at the robot row. Measured in `c10rand` seed 7741326 (4761b85), every piece the crew placed: 360-385 min 1,246 of 1,275 (98%) outside every built roboport's range with 11 roboports; 420-435 min 917 of 1,401 (65%) with 26. The row stands at x ~1100, the building went on at x 600-900. Proposed: choose the next cell by the pieces waiting to be placed and the regions of the goals planned next, and take the shortest chain of roboports there.
- **P129, the network holds what the next builds need (proposed 2026-12-27, not approved).** In the same game, 420-435 min, 374 of the 484 pieces placed inside the range (77%) were not in the network (367 fast belts); at 385 min the whole network held no belts, inserters or machines. Proposed: the mall's and stock rows' output chests come into the network first, and the crew stores building materials in its storage chests.
- **P123, find the bottleneck at its source (asked for by the user in-session 2026-12-27; approved the same day, "yes, build the bottleneck tracker next"; built: "a way to more intelligently track bottlenecks. I keep seeing during development you think its one thing, and look into, wasting a bunch of time, only to find out it was something upstream"). **`tools/harness/bottleneck.py`; its sources also go into the results database (table `source`). On 23 finished games 97% of the packs missed after the first blue row trace to a named source: science rows 35%, red circuits 23%, engines 16%, copper plates 8%. It gives the known answer for 8646103 (one red row, 62%), 1459426 (one engine row, 67%), 46464 (copper asked 9/s of a 5/s smelter, among others) and 11 (a 2/s coal mine far overbooked, among others). Limits: a shortage is charged to what the first source costs now, and mending it shows the next; machines slowed by low power read as working; the time before every pack has a row is not counted. As proposed:** A development tool over the saved graphs and the recorder (`tools/harness/`), so it can run on finished games; the mod's play does not change. Today the reconciler gives a starved module one `cause`, for that moment, and scripts such as `chain.py` print the shortages level by level; which of them is the source is left to the reader. Wrong first answers it would have to get right: seed 11's coal lines (called broken; the coal mine was booked for 7.4/s and makes 2), seed 1459426's solar field (called a big cause; 10 of 208 power goals), 46464's circuits (short of copper: two rows connected to one 5/s smelter). Proposed: (1) at each graph, walk up from the labs along the missing input until a module that is not itself short: too small, not built yet (and what its goal waits for), out of ore, without fuel or power, or cut off; (2) follow every missing input, not only the largest, and stop at loops (power, coal); (3) charge the packs missed in that interval to the source found, and add them up over the game, so causes are ranked by packs lost and not by how often they show; (4) print the whole chain with its numbers, and say "not known" where a reading is missing; (5) before a fix is built, check the same source over all games in the results database. Test it first on games whose cause is already known (the three above, 8646103's red science port, B551).
- **P131, a build nobody works on gets a turn (user-approved in-session 2026-12-27: "Yeah that sounds like a good plan"; replaces P130, which is deleted).** The user on P130's purpose, the same day: "P130 is to prevent distant goals from being forgotten because we have multiple goals enabled. Try and figure out an optimal solution for this." **Built, on (`crew-neglected-build-minutes`, 30).** A build none of whose jobs was done for 30 game-min gets one crew member. While the parts at hand make no full load it crafts or gathers the missing ones first (for 30 min at most), then takes one full load there; then the turn is over and the build's clock starts again. One build at a time, the longest neglected first; one nothing can be done for is passed over. The others work as usual, and power, refuelling (feeding labs by hand included) and repairs still go first; robot builds do not. A batch dropped for a refuel or an escape leaves the turn open. Evidence (280 recorded games, 15,233 builds, `out/checks/distant/goals.py`): open for over an hour 7.1% of the builds 200 tiles or more out against 0.9% of the nearer ones; over two hours 1.3% against 0.1%. Of the 209 far builds open for over 90 min the job board shows a main reason for 91: 42 waited for parts, 25 had them but other work was picked, 24 were being worked on (`tail.py`). P130 (every waiting job rises in priority) raised single jobs, so it could draw the whole crew away, did nothing for missing parts, and decided 0.3-2.4% of the picks. To be judged by the share of far builds open for over an hour, with science as a check, over many seeds: two games from one save differ by as much as the effect.
- **P133, only the first roboport until the network has a robot (user-approved in-session 2026-12-28: "yeah go ahead and do both of those").** The network covered the whole base whether or not a robot existed. `rand20` seed 3891760 never made a battery, so no robot, and made 201 roboports (about 150 standing) from 39% of its advanced circuits, and missed the goal. In 18 of the 80 newest games 10 or more roboports were made before the first robot. No setting. It only stops the placing: the roboport row still fills its chests.
- **P134, a roboport goes as far out as it still links (user-approved in-session 2026-12-28, the same answer: build it on a trial branch and compare it on a few games).** Each one was aimed at the middle of its allowed area, 30 tiles from the last, although two link at 50. The area stays; the plan's target moves to its far edge. Becomes the default if the games are good. **Decided 2026-12-28 (user, in-session: "Keep wider roboports"): the rule, although all three comparison games were later with it (5387208 620 against 611 min, 4819313 640 against 595, 4361783 not there at 590 against 535).** **Kept for good (user, in-session 2026-12-28, after seeing all three pairs: "keep the wider version having the network setup is more important than short term wins").** The pairs reached the goal later with it (535/695, 595/640, 611/620 min, old/wider) with about as many roboports, so spread over more ground; goal minutes alone are no reason to undo it.
- **P142, a mine or oil field only goes where a belt or pipe can reach the base (user-approved in-session 2026-12-28; B606).** The user: "So if it's on an island, yet it should be skipped and blocked, unless there's landfill that could rescue it. If it's ungenerated terrain, then the terrain should be generated to allow a plan to path". *As built (`planner/ground.ts`):* before a patch of ore is tried, a search over the ground looks for a way from it to what the mine feeds, as far round as the widest belt search goes. Water counts as ground where the plan's undergrounds span it, or where landfill reaches from its shores once the crew can make it (7 tiles from each side, B241); buildings, trees and cliffs are left to the router. Undergrounds may start and end on filled water. Land already known to be an island (B243, B448) still reads as water, so landfill does not rescue ore there yet (B607). A patch with no way is left out, and when no other patch holds the mine the search for ore goes on (D62). Where only ground nobody has looked at could join the two, the chunks on the way are generated and scanned, also outside the home zone (this widens D62 for that ground only), and the plan waits for them (at most a game-minute a round, B383). The ore counted as left on known ground (P71) and oil fields follow the same rule. When landfill becomes available or water is filled, the next plan asks again. No tuning number.
- **P135, the mall gets iron first and makes everything commonly used (direction by the user, in-session 2026-12-28: "Yes fix the mall. Stuff like belts and such should be first in line to get iron, and also everything else used commonly should also go in the mall. Honestly even give it two belt machines."; built on `proto/full-mall`, merged 2026-12-29 (user, in-session: "go ahead", to merging it before more games)).** Measured: a base places 41 belts a minute on average (74 games; 92 in the busiest tenth of half-hours), and machines made at most 19% of them; the mall's belt machine stood near the far end of the iron, the mall was planned at a quarter of its draw (1.5 iron/s against 2-3 used, 4.5 at the busiest), and its chests held 167,000 iron plates' worth of unused machines (median of 32 games). Built: (1) `mall-full` (`tools/modules/full_mall.py`): two belt machines first on the trunk, a second iron inserter for the gear machines, fast undergrounds, fast splitters and fast inserters added; 101 belts a minute in the lab. (2) Where a belt splits, the side that leads to the mall, or to a row that makes belts, goes first, its whole supply chain included; against power and the robots' rows the split stays even (`strategy/mall-first.ts`). (3) The mall is planned at its full draw, 4.7 iron/s. (4) P91 and P121 are the rule, their settings deleted; upgrades the crew places by hand (steel furnaces, assembler 2s) get a row too. (5) Every mall chest is limited (user, in-session 2026-12-28: "Yes every mall chest should be limited"): P112's rule, without the six items the agent had left out; belts keep a larger one, twice the most needed at once (user, the same day: "Belts can have a larger limit"), shared by the two belt chests. (6) A mall no longer waits for its products' research. Agent choices, not yet confirmed by the user: the split against power stays even; which items join the mall and their order. *Review (2026-12-28):* the storage chests' row counts as the robots' too; a splitter reused from an old merge loses its filter; a save with another mall keeps it, and its design counts what that one makes.
- **P149, existing capacity before a new chain (user, in-session 2026-12-30: "before going bottom up, maybe there should be
  a pass to see if there is any existing capacity that can be used instead, so we don't build stuff for no reason").** The
  design already gave a new consumer to a standing maker with room, or with proven ground to grow on (B552, B571). What an
  in-place upgrade would add now counts too; the consumer is connected once the upgrade stands (P122). Counted in `need9`
  (nine games): 146 of 512 new modules were built while a maker of the same item stood. 46 fitted its room as it was, 30
  more fitted after an upgrade or growth it got within three hours.
- **P148, repairs and base defence on a branch of their own (user, in-session 2026-12-30: "can you take it out to a different branch since at some point in the future I intend to enable biters which will attack the base"; `proto/biters`).** The repair code leaves the main line instead of being switched off there; `proto/biters` starts from the last commit that has it, for when biters can break any part of the base. Thinking ahead only, "still a long way off before it becomes the priority"; D6 (no biters) stands until then. What the user wants there: repair of arbitrary parts of the base; engineers able to fight, "potentially using a combat arena to test them"; "little pockets of turrets surrounded by walls around the exterior of the base". A DeepSeek agent drafts the implementation (asked for by the user); its choices are proposals. **Decided on the first draft (user, in-session 2026-12-30):** "turret pockets should have like 4 turrets per pocket, yes mod repairing is fine. Separate pockets is better for early game and late game walls are better. Might as well also do some work to try and figure out full enclosure walls. Manual ammo is good for now, but on a wall then we can have automatic ammo. Also would need to figure out military science, which would be done in parallel as blue." So: about four turrets a pocket; the mod restores health by hand repair and charges a repair pack; pockets early, a full enclosing wall late; crew-filled ammo for pockets, automatic ammo on the wall; military science beside blue science. A DeepSeek thread the user talks to works on it, on the same separate branch, at most two games at a time.
- **P147, unused lab inputs keep a way in (user, in-session 2026-12-30: "having the guard and the actual router use the same router. and the other bug fixes you proposed are good too"; `proto/lab-lanes`, merged 2026-12-31).** (1) The check that a plan leaves unused ports reachable runs the router's own search from the port outwards, instead of a second path finder with looser rules; a growth is checked too. (2) Each science input of a lab block that nothing feeds yet has a lane out to open ground reserved in the plan until it is fed; other belts pass under it. (3) A belt boxed in with plain undergrounds is routed again with the longest the force can build, before built belts are moved or the labs are torn down. Chosen by the agent: a belt with no other way pushes a reserved lane aside, and the lane finds another way; when no plan can keep a lane, the plan that closes it is taken rather than none; a growth that closes one is taken only when there is no other way to grow. Reroutes of built belts are not checked, but they cannot use a reserved lane.
- **P146, the repair checker goes off (user, in-session 2026-12-30: "ok when it's appropriate turn it off"; played as `norep9` against `need9`).** First tried 2026-12-29 at the user's request (`proto/no-repair-2`, `norepair` games): a belt has no intended way to break by now, so repairs cost time and hide the bug that broke it. Repairs then only report what they find. The agent chose the moment: after the one-goal comparison (P145), whose two sides both have repairs on. **Taken out (user, in-session 2026-12-30: "yes go ahead with all three"; `proto/repairs-out`):** goals of kind `repair` are gone, with their hand-over, waits and priority. `strategy/line-fault.ts` says what is wrong with a line (`wrong: ...` in the log) and changes nothing. That also ends three things the repair did besides mending: rerouting a line whose layout does not reach its port (B83), rerouting pipes past the extent (B248), and a pole plan for a module the layout leaves off the grid (B229). They are only reported now; `proto/biters` keeps the old code. **Decided (user, in-session 2026-12-30: "we are still removing the repair checker but we also need to tackle any remaining bugs it's obscuring"):** it is taken out (`proto/repairs-out`), and the faults it still mended are found and fixed at their cause (B626, B633, B635, and the ones listed with them in `BUGS.md`). **Merged (user, in-session 2026-12-31: "yes to all four")** after `combr2`: with everything else combined, 3 of 3 seeds passed at 455, 546 and 561 min; with the checker on (`comb2`) at 521, 482 and 593.
- **P145, one goal at a time (a test, asked for by the user in-session 2026-12-30: "start testing having just one goal running at a time"; `proto/one-goal`, not merged).** Nothing starts beside another goal, whatever its kind or rank; it replaces rule 2 of P137 on that branch. Chosen by the agent: a stalled build still holds nobody (P137 rule 3); roboports, radars and temporary cells take turns with the design's goals; a repair waits too and gets the next turn. Compared on the nine seeds of `need9`, the same build with several goals. Bugs that need two goals under way at once (all 624 rows sorted by an outside model, its list corrected by the agent): 15% strictly, 25% with those that several goals only make worse; by date reported 8% strictly until 11-24 (19 of 231), 18% from 11-25 to 12-28 (68 of 373), 20% since P137 (4 of 20, too few to tell). Goals of different kinds ran side by side from the start (M5a). **Stopped (user, in-session 2026-12-30: "yes we can stop one goal at a time"); several goals stay.** When stopped, one goal at a time had passed 1 of 6 maps started (1376111 at 639 min); 5387208, 7718665 and 8080808 had not passed at 781, 609 and 632 min (several goals: passed at 435, not passed at 658, passed at 585). 1212121 stopped at 107 min after two stalls (several goals: passed at 496); 1459426 was at 67 min. On 1376111 the several-goals game was still at 489 min and not passed. The recordings (`one9`) are kept.
- **P143, an oil plant that grows in place (approved by the user in-session 2026-12-28: "Yes the new plant is fine. But even better would be to use pumps and circuit wiring to make sure certain networks aren't overflowing and others starving. So pump is only on if a tank reads as less than 80% capacity."; replaces the layout of D81 and the rebuild of D103).** The earlier plan, to replace an oil plant only on its measured use, was dropped by the user the same day ("2. Sure"): a replacement started when planned consumers did not fit, so waiting for use meant overbooking the plant or a second one. In 30 games 48 replacements were started, 25 finished. **Layout** (`oilComplex` in `generators.ts`): equal blocks of two refineries, two light crackers, one heavy cracker and one lubricant plant, 14 tiles wide, 1 to 6 of them (twelve refineries, as before); every connection on the west edge, so a new block at the east end moves nothing. One block is rated for 37.3 petroleum gas and 3.3 lubricant a second. **Pumps:** light oil, petroleum gas and lubricant each have a tank; the light crackers get oil only through a pump that runs while the petroleum tank is under 80%, the heavy cracker through one that runs while the light oil tank is under 80%. The mod lays the wires and sets the conditions once the pieces stand, and again after a pump is rebuilt (`modules/circuits.ts`, in the pass that caps the chests). **Measured (T2, one block, per second, petroleum/lubricant):** both drained: 36.5/5.0, the same as without control, and lubricant over its 3.3; nearly only lubricant drained (petroleum 5/s): lubricant 1.1 against 0.7 without control, still filling its tanks. A variant that gives lubricant the heavy oil first made 34.0/10.0 and 5.0/2.3; not used, since the rule as asked already gives lubricant its rate. A plant asked for lubricant alone still needs its surplus burner (D95). **Sizing:** one number for all consumers, as each block makes both; a plant short of room grows like every other row, a second one comes only when it cannot (`providerShort`, B60). It is sized for planned rates only (P144); what a consumer is measured taking uses up room but raises nothing, and it grows only at the end away from its ports (review of the merge, 2026-12-29). The rebuild (D103), the plants without lubricant (B557) and the sizing by two numbers are gone. **Differences:** the smallest plant has two refineries (was one); every plant needs lubricant and circuit-network researched, two pumps (engine units) and three tanks before it is finished. The 80% is the user's number; no other new tuning number. **Saves from before this change** with an oil complex are not converted: such a complex keeps its old module, cannot grow, may have no lubricant port, and one caught in the middle of a D103 replacement is taken away at once (DeepSeek review of 41de8c9..02e87a2; new games are not affected).
- **P136, every row has a chest and can feed whatever is downstream (user, in-session 2026-12-28: "Yeah p108, do the general idea. Generally everything should count to have a chest, and be able to feed downstream", then "go ahead with the general version of p108").** Before, what the crew keeps in stock had rows of its own that fed nothing else. In the 13 finished `rand20` games there were 15.4 a game; for steel, engines, plastic and stone furnaces (nearly every game) and batteries (half of them) another module made the same item. After 4 h the engine row stood full in every snapshot; in 13% of them a consumer of engines went short at the same time. **Rule:** the stock is a demand like any other, by the crew (`crew-stock.ts` `CREW`; `design.ts` `addStock`). It stays with the producer that has it, else goes to the nearest one with a chest and output free, else to a new row (`stock:<item>`), an ordinary producer: later consumers join it and it grows. What is planned for the crew's chest (what fills it, B396; at most the smallest row's rate) is booked like a belt (B571), on the graph node as `crew`. Every row that makes a solid item gets the chest; `module-buffer-rows` is deleted. **Left out, chosen by the agent:** science packs' rows (the crew needs no packs, and two slots took 400 of a starved row's packs before the labs saw one, M7c.8); the robots' cell, which fills its own roboport; items whose producer has no chest (plastic from the basic-oil chain), which keep the small chest module (B334). No new tuning number. Not yet compared in full games. **After the review (2026-12-28):** the crew's share counts in every booking (`crewTakes`: also what waits for a supplier's growth, P122, and what makes one oversold, B445), never as a belt load. A row still to be built for the crew is a priority build (D88) whatever its name; one that stands and feeds others is a supplier like any other (B572's rule). A stock row of an older save becomes an ordinary producer. Accepted: a crew share that joins a producer on its proven growth takes from its chest before that growth is built, as from every chest today.
- **P137, one goal order: a ranking, what cannot run side by side, one rule for stalled builds (user-approved in-session 2026-12-28: "Yeah the goal order looks good", to the ranking and table below; exceptions audit 7; built 2026-12-28, `goal-selection.ts`, merged 2026-12-29 (user, in-session: "go ahead", to merging it before more games)).** `selectGoals` had one rule and seven ways round it, each from a deadlock the rules before it had caused (B29, B198/M7c, B213, B277, B288, B321, B450). Now: **(1) order:** lost supply restored (D92, one at a time); power while it is short (P105's test, `power-first-share`); priority builds, robots, with all that feeds them (B271, P122); growth of what runs flat out; the rest by stage, within a stage by what holds science back (P94). **(2) side by side:** one goal of each kind at a time (power, labs, production, mall, growth, upgrade); those of the first and third rank start beside others of their kind; a new power plant and the growth of a power plant wait for each other (B60). Nothing else is held by kind: a growth waits only for a build that is placing the very belts or modules it changes (B52, B479), a plan that meets a route under construction for that route (B316). **(3) stalled:** a build that has placed nothing for `stall-ticks` holds nobody. What a goal needs first is apart from the order: research, a supplier's growth (P122), machine-made parts (B185), the first power plant. An upgrade waits for a build of the same module, and a growth leaves the pieces of a stalled growth alone (nothing ends that one). Read as one growth at a time (as before) by the agent; the table says "anything not touching the same belts or ground". Gone: `growsStarved` turns, `holdsExpired`, `feedsBuilding`, the settings of P93 (`upgrade-goals-at-once`; its limit is one upgrade at a time) and P117 (`power-grows-first-share`). Risks to watch: more builds at once share four crew members; a stalled production build no longer keeps the next one from starting (in M7c that planned a second copy of a stalled chain).
- **P151, what sets off research goes before the rest (user, in-session 2026-12-31: "yes go ahead"; B652; adds a place to the order of P137; merged 2026-12-31).** Some technologies are not researched in a lab but set off by the first item of a kind that is made or mined (`oil-processing`: crude oil). A goal that makes such an item for the first time, while another goal waits for research behind it, is planned after growth of what runs flat out and before the rest of the builds (`priority-builds.ts` `unlockingGoals`). It still takes its turn behind a build of its kind that is under way.
- **P153, a build's priority follows the measurements while it is under way (user, in-session 2027-01-01: "Sounds good" to building it, "yes go
  ahead" to merging it).** A module that runs is measured and ranked also while it is being grown, and once a game-minute each build under way takes the
  priority the existing rules (P78, P95) give it, when that is higher; it is never lowered. Before, a growth got its priority once, at its start: seed
  222's engine row took about 160 min to grow while blue starved for engines. Two replays: `docs/reports/M8-report.md`. No tuning number.
- **P157, train outposts: one far mine, one track, one train (proposed by the agent; approved by the user as a first version, in-session 2027-01-01: "sounds like a good initial start. would eventually want a more fleshed out system, but get it started").** A fuller rail system comes later; its shape is not decided. A train with a locomotive at each end goes back and forth between a loading and an unloading station; no signals, no network. A new long line is planned as a belt and as a track and the cheaper one is built. Measurements and what the crew can do: `docs/reports/M8-report.md`, "Train outposts".
  **When a mine gets a train (decided by the user, in-session 2027-01-01: "Yes, few pieces"):** when the line takes fewer pieces to build than a
  belt, whether or not it costs more iron.
- **P158, the goal a search is for is planned next (proposed by the agent; trial approved by the user, in-session 2027-01-01: "yes go ahead").** After a radar outpost has charted its ground, the search for new ore or oil only goes on once that goal is planned again, and it waits its turn among the others: longer than 30 min on 13 of 30 maps, 120 min on map 3333. Proposed: it is planned next. Evidence: `docs/reports/M8-report.md`, "The search for new ore and oil waits for its turn".
- **P159, one mine for a patch (proposed by the agent; approved by the user to build and try, in-session 2027-01-01: "Yup sounds like the correct fix. Go ahead."; completes D52,
  changes P40).** When an item's ore is short, the mine already on a patch grows over more of that patch, with another output belt
  once the first is full, and the new consumer joins it (P152). A new mine is planned only when no patch in use has ore left. Evidence: M8 report.
- **P162, roboport circuits are booked in the plan (approved by the user in-session 2027-01-01, in the M7 clean-up thread: "yes", to: the plan builds enough red circuits for science and roboports, and roboports go up only as fast as that allows; B660).** Roboports are not cut to help science. **Pace: 0.5 roboports a minute (0.375 red circuits/s), to be checked against their use (user, in-session 2027-01-01: "i would go with 0.5 roboports a minute, but check usage").** Before, the median game reached 0.85 in its best hour. Put to the user with the same plan: a roboport goal starts only at that pace and with a machine-made roboport in stock, and that the crew no longer hand-makes roboports once the row stands.
- **P164, a splitter follows the plan (proposed by the agent 2027-01-02; approved to build and play on the three maps: user, in-session 2027-01-02: "go ahead"; B661).** A splitter halves its belt whatever the two sides are booked for, so a side belt that is still filling, or a row with more machines than booked, takes up to half. The rule: when a belt reading shows one side of a splitter getting less than booked while the other gets more, the short side goes first; when neither holds, the split is even again. **Built so that the short side stays first until the other side is the short one** (an even split again would halve the belt at once and the shortage would come back with every reading; told to the user as a difference from the approved wording). The items are counted on the splitter's own two outputs, since a filling belt does not show at its consumer's port. It is the same for every item and consumer, robots included: a robot row that is short goes first too. P135's mall-first splits stay. Related: P75 (declined 2026-12-19: "if everything is sized correctly there shouldn't be any problems") and P97 (deleted) always put science before stock; this one has no order between uses, and B661 happens with everything sized correctly.
- **P168, the search for more oil starts when oil is first planned (proposed by the agent 2027-01-02; approved to build on its own branch and play on the three maps: user, in-session 2027-01-02: "Yes sounds good").** The factory works out what crude the last stage's packs need as soon as it plans its first oil field.
  When the known fields cannot give that, it searches for more at once, not when the last stage is planned. It is P110's rule (plan for the final target) applied to the search ahead (P71). The same for every resource the search ahead
  looks at. Costs a few radar outposts (about 28 pieces each) 60-90 min earlier, while the crew is building the first oil works. No new number. Evidence: M8 report, "Plastic waits for the second oil field".
  **Built 2027-01-02 on `proto/search-early`** (on top of P167; not merged). Every 5 game-min the last stage's design is made for what stands and the recipes at hand; for each resource, what its lasting mines and fields cannot give of
  that must lie on known free ground, else the radar search starts. Checked on saves at 120 min: 222 and 3333 need 67-73 crude/s, their first field gives 52-57, no other field is known: the search starts at 121 and 125 min (198 and 180 min before). 44444's
  first field gives 104: no search. Costs 0.05-0.4 s of computing every 5 game-min. P110's totals were tried first and are wrong for this: 40 crude/s, for an empty map with advanced oil.
- **P167, every output has a tile to start from, pipes too (proposed by the agent 2027-01-02; approved to build on its own branch and play on the three maps: user, in-session 2027-01-02: "go ahead"; B666).** (a) A module put on a fixed spot has its ports checked like any other placement: the tile outside each must be usable. (b) The oil
  field's generator tries every side of its box for such a tile, not the east side only. (c) P166's check covers pipe outputs as well as belts. For every module. No new number. **Built on `proto/port-ground` (on top of P166), not merged:** the field takes the side that keeps the most wells, the east before the others.
- **P166, the way out of a supplier is checked in every plan, for every output (proposed by the agent 2027-01-02; approved to build on its own branch and play on the three maps: user, in-session 2027-01-02: "Yes, go ahead"; completes P150; B665).** (a) The modules a plan places itself are checked
  like standing ones: each output with room for another consumer, after every change of its belts. When moving the belts does not open it, the module is placed somewhere else, as one whose
  belt finds no path is today (at most twice). (b) A growth is checked by the same rule: the form that closes a supplier in is taken only when there is no other. P150 left growths out because they were
  planned in one go; they are planned in steps since B648. For every module and item. No new number. **Built on `proto/way-out-all`, not merged:** where no move helps or the plan would fail for it, the plan from before the move is taken. Measurements in the M8 report.
- **P165, a supplier goes only once its successor delivers (proposed by the agent 2027-01-02; approved to build and play on the three maps: user, in-session 2027-01-02: "go ahead"; B662).** A mine
  or row that is replaced keeps working, belts and all, until the new one's goods arrive at its consumers at the booked rate. Before, it was taken down when the new one counted as built (D76). The
  same for every item. **Built on `proto/supplier-delivers`:** each port it feeds needs a new supplier whose goods have had the time to arrive and which was
  measured since and runs, or stands only because its output is full; that it can make enough is B574's check, as before. Lines that share one mine count as
  that mine's (B662): their replacement is planned with it, and it stays for them too. One whose drills are dry goes as before. No new number.
- **P161, a row also waits for supply that is waiting for a new source (proposed by the agent; approved by the user to build and try, in-session 2027-01-01: "yes", told that roboports will wait for the oil as well).** P122 lets a row wait until its supplier can carry it, but only while the added supply is pending or being built. While a search for ore or oil is on, `trimUnsourced` (B465) takes that supply off the goal list first, so `growthFirst` sees nothing to wait for and connects the row. Case: `joint158` seed 3333: red-circuit row n57 could give 0.45/s for want of plastic (second plastic plant waiting for crude) with 0.91/s booked; the roboport and storage-chest rows joined it at ~320 min, took 18 of its 26 circuits a minute, and blue science fell from 16 to 4/min. Proposed: `growthFirst` counts the held supply as pending too. Cost: these rows, roboports included, wait until the source is found. No new number. Measurements in the M8 report.
- **P160, a search for ore or oil looks in several directions at once (proposed by the agent; approved by the user to build and try, in-session 2027-01-01: "Sounds like a
  plan"; changes D62's one outpost at a time).** (1) A search plans the outposts of up to four next directions together. (2) A find counts only if a belt or pipe
  can reach it (P142's check); otherwise the search goes on at once. Evidence: M8 report.
- **P88, the crew takes coal from its own coal mine's belts (proposed 2026-12-23, not approved; B472).** Today the crew hand-mines coal, and may take it from belts only to restart dead steam power (P74 c). Proposed: while the coal stock does not cover the open jobs, the belts of a built coal mine whose output is backed up count as a source for the crew; a mine that is not backed up is left alone, so no consumer loses coal it needs. It reuses P74 (c)'s belt takes; no new number. Evidence: `rn60` seed 6752307 stalled for want of 361 coal beside a mine blocked 87-89% of the time. **Approved to build (user, in-session 2026-12-30: "yes to all four [...] for the coal, why are we still hand feeding stuff?"):** first find what is still fuelled by hand and why. **Replaced (user, in-session 2026-12-30: "yes we can delete the starter sites after we have sufficient and stable supplies from the automatic stuff"):** what is still fed by hand is the starter sites (burner drills on stone furnaces), replaced each time their ore ran out: 50 times after 2 h in nine games, up to minute 597. Once the factory's own supply of a product is sufficient and stable, its starter sites are not replaced and are taken down. Coal from belts is not built; boilers keep their hand-fed backup (D54). **Built on `proto/four-fixes`:** `starter-sites.ts`: once a running module makes the product, the crew can take it, and the stock without the sites covers all that is asked for 30 game-min without a break, the sites are taken down and none is built or replaced. If the factory gives none for `stall-ticks`, a site may be built again when the crew runs short. The coal pairs stay (they feed themselves, and no coal mine has a chest for the crew), and so do stone drills while no module with a chest makes stone.
- **P87, an in-place upgrade starts swapping only once its parts are in stock (proposed 2026-12-23, not approved; B471).** Today an upgrade starts at once, swaps what the crew has, and is rolled back when nothing was swapped for `stall-ticks` (15 game-min): the finished swaps are undone and the module may not upgrade for a while. Proposed: the upgrade's parts are asked for first (crafts and stock rows as today) and the swap begins when the crew can take all of them; until then the upgrade holds no other growth back. The roll-back stays for upgrades that stall anyway. No new number. Changes when the crew builds what. Evidence: in the 14 games of 2026-12-22 on builds up to c036866, 42 of about 195 upgrades were rolled back; at the last job-board reading before it, fast belts were missing in 23 and fast inserters in 23. **Approved to build (user, in-session 2026-12-30: "yes to all four [...] figure out what stock is missing"):** first find which parts were missing. **Found 2026-12-30 (`need9`):** 20 of 23 undone upgrades began before a machine row for fast belts or for assembler 2s existed: a row is asked for only once the crew has hand-made 10 of the item. **Widened (user, in-session 2026-12-30: "sounds good. Also make sure to plan the rows big enough for the consumption based on average placement rates"):** a wanted upgrade asks for the rows of its parts at once and starts when the parts are in stock; such a row is sized for the average rate the crew places the item at. **Built on `proto/four-fixes`:** `upgrade-parts.ts` (the wait; its parts are demand for the crew and rank their stock rows as priority builds, with or without robots; of two upgrades that need the same part the first goes first; no more parts for `stall-ticks`: the module grows by units instead) and `placed.ts` (items placed by crew and robots since the first one, over half an hour at least, rounded up to a power of two). A row may now be larger than the smallest: 0.076 fast belts/s before, up to 0.5 now; nine games placed 0.05-0.17/s on average, counted by what stood at the end.
- **P86, a growth that has cut a running line is finished first (proposed 2026-12-22, not approved; B468).** P78 lets a growth of a flat-out producer go ahead of other builds when it is at most 80 pieces in all. A growth over that which picked up part of a working line leaves the line cut until its turn comes. Proposed: once a growth has picked up pieces of a built line on the science chain, its remaining jobs go ahead of other builds (P78's priority, below power), whatever its size. Growths that cut nothing keep their place. Changes what the crew builds first; no new number. Evidence: over 60 games 7 had such a growth last over an hour on the blue chain. **Dropped 2026-12-30 (user, in-session: "yes to all four"):** a line is cut only once its parts are in stock and then goes first (B614, B624).
- **P79, a one-unit growth that tears up hundreds of pieces (user-approved in-session 2026-12-22, on condition that its assumptions are checked first; the check failed, so not built).** The cap exists already: `factory-grow-max-pickup` (B242), which by the user's decision of 2026-12-06 (B342) counts only what a growth interrupts for other modules. Nor is the alternative faster: growths picking up 300-499 pieces finished in a median 15 min (48 of 52 finished), mine growths of 500 or more in 28 min (p90 85, 36 of 45 finished), new mines in 18 min (p90 148). The proposal as it was: over 720 growths in `fx12`,
  `fx12b`, `rx12`, `fx13` and `nx14`, 549 picked up fewer than 50 pieces (median 3 min to finish), but 25 picked up 500 or
  more, 24 of them to add a single unit, and 8 of those 25 did not finish. `rx12` seed 3891760 (0.96 of the target at 16 h)
  had two on its iron: g93 (820 picked up, given up, B410) and g141 (1795 picked up, still open 147 min later at the end).
  The module, and what it feeds, is short while its routes are apart. Option: a growth that would pick up more than some number of pieces
  (200 to 500) builds a parallel provider instead and leaves the working one alone. Changes the planning order, so nothing
  is built until the user decides.
- **P69, the bottleneck's provider waits its turn in a serial production queue (agent proposal, not approved):**
  `b329r` seed 44444 (crew 4, B329, resumed at 8 h): blue is capped at 4-13/min because the advanced-circuit block
  (n118, planned 0.275/s, built at 0.333/s with assembling-machine-1) runs flat out while the blue-pack row lacks
  advanced circuits 71% of the time. Its in-place growth hits terrain (failure 3 at 10.58 h), so the design plans a
  parallel provider at once, but production goals build one at a time (10-25 game-min each) and about ten production
  goals plus a string of radar goals went first: the parallel block's goal started near 13.0 h, 2.4 game-hours later.
  Options for the user: (a) a goal whose provider is the measured bottleneck of the science chain (the reconciler's
  `undersized` cause) is decided first, like D92's restorations; (b) let more than one production goal build at a time
  when the crew is idle; (c) leave the order and size first-cluster blocks for the final target. Any of these changes the
  planning order, so nothing is built until the user decides.
  **Decided (D94, user in-session 2026-12-05): option (a).**
- **P74, steam fuel that does not depend on the grid it powers (proposed by the agent, B395, 2026-12-19; decided by the user in-session 2026-12-19: "p74 just (c), and a buffer is fine": option (c), the crew's hand restart may take coal from any own belt or buffer; (a) and (b) are not built):**
  `rx8` seed 2229258 died at 7.5-8.3 h: both steam blocks burned coal from electric mines on their own grid. The main
  coal mine n6 wore out (retiring, no replacement built); the design had moved the rest of the boilers' coal (3.93/s
  planned) to n57, a 2x1 mine built for 1/s. Short of coal, the grid browned out, the electric drills slowed, less coal
  came, and every machine went dark by 8.3 h. Such a loop has no stable point below full supply. The B395 fix grows
  an undersized fuel mine in that loop (or queues the crew's hand restart), but a grown mine is still powered by a dead
  grid until the boilers get coal by hand, and the crew's hand-mining (one gather per member, "no coal within 384
  tiles" while a coal belt stood backed up at the mall) never restarted it in 8 game-hours. Options for the user:
  (a) the coal a steam block burns comes from burner drills (self-fed), or from electric mines with at least one burner
  pair feeding the boilers' belt so the grid can restart itself; (b) power fuel gets a capacity margin: the design
  never assigns a steam block coal beyond the providers' built capacity (it grows or adds one first); (c) the crew's
  D54 hand restart may take coal from any own belt or buffer (the mall's coal line, a backed-up mine's belt), not only
  from what it mines. (b) and (c) are agent-preferred together; (a) costs more drills. Nothing is built until the user
  decides.
  **Implemented on `m7-p74` (option (c) only; reviewed, not soaked):** while a steam block's D54 refuel jobs wait for fuel the
  depot and supply points cannot cover, own belt tiles of routes carrying the fuel and the belts and chests of modules
  producing it (not those feeding the dead blocks) become last-resort supply points, nearest first, until they cover
  the jobs; the crew picks the fuel off the belts (`strategy/fuel-reserve.ts`, B395 row).
- **P75, splitter taps to stock rows take only surplus (proposed by the agent, B396, 2026-12-19; declined by the user in-session 2026-12-19: "if everything is sized correctly there shouldn't be any problems, no need for this": splitters stay even, option (c), and the fix for B396 is to size the provider for the whole tree):**
  `rx8` seed 8646103, 9-16 h: the advanced-circuit block n95 (blue science) starved while the circuit block n96 made
  0.3-0.5/s. Its 209-tile trunk is intact (every planned entity built, B389's snapshot showed empty port belts), but
  it carries seven splitter taps: two at its head (785,-65 to the robot-frame row n144, 785,-62 to the
  `assembling-machine-1>stock:assembling-machine-2` row n148, which feeds three more stock rows) and taps to
  `stock:storage-chest` and the electric-engine row. A tap's splitter splits 50/50 whatever the plan (n95 planned
  0.55/s, the stock rows 0.017-0.069/s each), and a stock row takes everything until its chests fill, so n95 got at
  most an eighth of a short supply (consumption from 9 h: n148 0.1-0.2/s, n126 0.07-0.33/s, n170 0.08/s, n95
  0-0.07/s). Options for the user: (a) a tap whose consumer is a stock row (or any consumer planned at a small share of
  the trunk) gets splitter output priority on the trunk side, so it takes only what the trunk leaves (its row fills
  while the trunk backs up); (b) also the reverse for D88's robot chain (robot rows ahead of science while robots are
  missing); (c) leave splitters even and size the provider for the whole tree. (a) is agent-preferred; it changes
  supply order (stock rows wait while science runs short), so nothing is built until the user decides.
- **P76, building materials when every patch of their ore is taken (agent proposal, not approved; B399):** `rx8` seed
  3891760 failed fast at 6.7 h: its oil refineries waited for 30 stone bricks with 1777 stone in the depot. The bootstrap
  makes bricks only with a drill + furnace site on a stone patch in the home zone (M7c.8), and both patches there were
  taken (bootstrap chest sites on the 26-tile one, the factory's stone mine on the 204-tile one); the next stone lies
  441 tiles from the hub, outside the 384-tile home square. Implemented on `m7-b399` as the fix: a smelt goal with no
  placeable patch left plans a lone furnace near the hub that the crew feeds from the depot, only as much ore as the
  shortfall needs (the hand-feeding plates already had, B38); with no ore in stock either, the shortfall reads "no
  source", which gives the factory a stock row for the material (m7-b222). Open for the user: whether a building
  material should rather come from the factory (a brick smelter fed by its stone mine) as soon as anything needs it,
  instead of from bootstrap sites.
  **User, in-session 2026-12-21:** "Hand fed bricks are fine but also automating it isn't that hard. Try both ways and see
  what's faster. It'll need to be automated eventually regardless." Implemented behind `factory-material-rows` (off by
  default): a brick shortfall also asks for a stock row (a furnace column fed with stone); the crew's brick site covers it
  until the row is built. To be compared on the same seeds and commit, setting off against on.
  **Always on since 2026-12-28, its setting deleted (user, in-session, asked whether to make machine-made bricks always on:
  "4 Sure"):** the three acceptance sets now run the same rule (it was on in the fixed-10 and two-faction sets only).
- **P77, mines that fit the patches (B393; direction user-approved in-session 2026-12-18: "393, can fall back to
  multiple mines that merge together"; the mechanism below is the agent's, not yet reviewed by the user; proposals (a)
  and (b) approved by the user in-session 2026-12-19: "p77 sure"):** `fx8` seed
  222: a 24-drill iron mine fitted on neither known patch's free remains while 10x2, 6x2 and smaller mines did, and D68
  piled 12.5/s on a 3.5/s mine. **Implemented (`m7-b393`):** a mine that no known patch holds at its designed size tries
  each smaller size (the design's own size steps) on every patch, largest first; the smaller mine is adopted at its
  real capacity and the next design plans a parallel provider for the rest (B60 merge), so several mines merge into
  one supply. D68's fallback taps a built producer only as far as its capacity (spare plus growth in place); the rest
  gets a new producer, and D62 explores when that cannot be placed. **Proposed, not changed:** (a) P71's free-ore
  estimate counts the ore of every free patch with at least the smallest built mine's ore tiles; it does not check that
  a mine fits there, nor how fast the ore could be mined. With the size fallback, a patch holding even the smallest mine
  is usable, so the count is closer to right, but a field of small remains can hold many minutes of ore at a rate far
  below the demand. Option: compare the rate the free patches could deliver (a placement search per patch at the
  smallest size, or tiles / drill area as an estimate) with the demand, and explore ahead when it falls short. (b) A
  D68 tap could take part of a demand (split it, the rest merged from a new producer) instead of whole demands only.
  **Implemented on `m7-p77` (reviewed, not soaked):** (a) P71 also estimates the rate the free patches could deliver and
  explores ahead when it is below the built mines' draw, however much ore they hold (and an ahead search ends only when
  both hold). The estimate (`mine-plan.ts` `patchDrillCount`, `placement.ts` `freePatchRate`) counts, over the
  whole-patch planner's grid phases (paired drill rows beside a belt, both axes), the drills of the fastest built drill
  of that ore whose body stands on free ground over the patch and whose mining area meets the placement's per-drill
  `minOreCoverage`, times the drill's rate with the force's mining productivity; largest patch first, stopping once the
  draw is reached. Chosen over a placement search per patch (that gives one mine's fit, not a rate, and the B393 g107
  search alone visited 26,712 candidates) and over tiles / drill area (that ignores shape, so ragged remains count in
  full): it applies the placement's own per-drill rule at about 2 µs per bounding-box tile (T1: all 7 free iron patches
  of the B393 capture, 1888 tiles, 25-30 ms; one patch reaches the draw there, ~6 ms). Finding on the B393 capture
  (seed 222, 2195 s): those remains are not ragged: 135 drills, 67.5/s, against a 15.21/s draw (the largest, 865 tiles,
  holds 64 drills where the placement fits a 10x2 strip and grows it); seed 222's shortage was the fixed mine size (fixed
  by B393), so (a) would not have explored there. It covers fields of remains whose drills reach too little ore (T1: a
  40x40 checkerboard, 800 ore tiles, no drill). (b) `design.ts` `expandShared`: a demand no fallback producer holds whole
  is split: each fallback producer, nearest first, gives the room it has left (`fallbackRoom` minus what this design
  booked, at least `factory-min-top-up`), and the rest stays a fresh demand marked `merge`, so its new producer's belt
  side-loads into the tap's (B60; `addProducer` now honours a demand's `merge`). A port that takes no merge (`noMerge`)
  is never split; a later producer whose room holds the whole rest takes it. No new tuning numbers. Review (DeepSeek,
  `git diff e28d27f -- mod`): acted on "a later fallback that holds the whole rest is skipped", "a patch's known part
  below the smallest mine's need still counts" and "an ahead search kept going on the rate alone after the built mines
  last the lead time again"; not acted on: "per-patch drill counts can overlap between patches" (patches are more than
  PATCH_JOIN apart and each drill needs 60% of its own patch's ore, so overlaps are at most marginal edge drills).

## 12. References

- Factorio Learning Environment (LLM agents via RCON/Python, NeurIPS 2025): https://arxiv.org/abs/2503.09617.
  Lesson: LLMs struggle with spatial layout, so spatial work stays deterministic here.
- Proliferation mod (economy-driven machine faction stamping staged base blueprints): https://mods.factorio.com/mod/proliferation
- AutoPrint (A* belt autorouter with undergrounds plus rip-up-and-reroute): https://mods.factorio.com/mod/autoprint
- BeltRouter: https://mods.factorio.com/mod/BeltRouter
- Towards Automatic Design of Factorio Blueprints: https://research-portal.st-andrews.ac.uk/en/publications/towards-automatic-design-of-factorio-blueprints/
- factorio-test (GlassBricks): https://mods.factorio.com/mod/factorio-test
- Finite Biter Battles: https://mods.factorio.com/mod/finite-biter-battles · Biter Clash: https://mods.factorio.com/mod/biter-clash
- Factorio Lua API: https://lua-api.factorio.com/latest/

## Changelog

- v0.34 (2026-10-28, user decision in-session): D67 (every factory mine starts its handover at `factory-mine-lead-minutes`, default 30).
- v0.35 (2026-10-29, user decision in-session): D69 (the conditional-logic refactor proposed after the 2026-10-29 audit is deferred to M7).
- v0.36 (2026-10-30, user decision in-session): D70 (exploring for extra capacity never fails a soak; only required searches start the fail-fast clock).
- v0.37 (2026-10-30, user decision in-session): D71 (fixed seed 222's iron shortfall and make-before-break pole eviction deferred to M7).
- v0.39 (2026-11-03, user decisions in-session): D81 (one central oil complex for advanced oil and cracking, piping petroleum and lubricant to consumer modules).
- v0.40 (2026-11-03, user request in-session): D82 (M7d adds in-place module upgrades, mining and research productivity, modular armour with an exoskeleton, and relocatable solar).
- v0.41 (2026-11-04, user request in-session): D83 (M7d ends with cliff explosives to destroy cliffs, and landfill).
- v0.42 (2026-11-07, user decisions in-session): D84 (maximum furnace stacks from the first blue stage; advanced-circuit cable, engine gears/pipes and the robot frame/robot/roboport in self-contained cells; growth policy unchanged).
- v0.43 (2026-11-08, user decision in-session): D85 (electricity is one pool: no per-cluster steam block grows while total installed capacity covers the total design need).
- v0.44 (2026-11-09, user decisions in-session): D84 amended (B175): metal layers before the oil field and its water; maximum furnace stacks for ore smelters only, steel sized to need.
- v0.45 (2026-11-10, user decision in-session): D84 amended (B178): providers of build materials the crew cannot hand-craft (engine units for pumps) come before the oil field.
- v0.46 (2026-11-16, user decisions in-session): P57 widened (M7d.6: every building gets a generated stock row); D86 (the 2026-10-19 growth-area weights from `b37-pole-eviction` applied).
- v0.47 (2026-12-17, user decisions in-session): D104 (dead crew members respawn after `crew-respawn-seconds`), D105 (stacked members step apart by a short teleport, an exception to D2).
- v0.48 (2026-12-28, user approved in-session): "Later phases" no longer lists oil, blue science and bots, which became M7. No decision changed.
- v0.38 (2026-10-30, user decisions in-session): D72–D79 (M7: blue science at 30/min, crude piped home, research set without combat-only red/green techs, 16 game-hours, handover removed, construction robots network and personal, advanced oil with cracking, full mall). M7 row; P45–P49 approved in-session.
- v0.33 (2026-10-28, user decisions in-session): D65 (module power demand scales with utilization) and D66 (crew prefetch for far builds).
- v0.32 (2026-10-24, user decision in-session): D64 (verified provider handover kept for M6, its necessity or refactor decided in M7; the provider-group rule stays "keep the short provider, add parallel providers").
- v0.31 (2026-10-23, user decision via the manager): D63 (mixed-ore drill spots / P20 approved in principle but deferred beyond v1; the B6 minimum fix stays in force).
- v0.30 (2026-10-21, user decision in-session): P43 → D62 (a): faction radars explore through `on_sector_scanned` (they chart nothing: no players on the force).
- v0.29 (2026-10-21, user decision in-session): D62 (radar outposts on N/E/S/W arms explore past the 384-tile home zone when a mine finds no ore; the home zone keeps chunk generation).
- v0.28 (2026-10-21, user decision in-session): D61 (a factory build's poles are placed and crafted before every other job).
- v0.27 (2026-10-20, user decision in-session): D60 (a goal with no site in its region pauses its kind for 5 game-minutes, logged).
- v0.26 (2026-10-20, user decision in-session): D59 (router soft-claim cost 10 next to a module, lower for each growth unit farther out).
  The router's seal check (a cost-free flood from both ends that proves "no path" when one end is boxed in) is the
  approach the user picked in-session the same day. A retry after "no path" runs it to the end (the user: "if either
  end are enclosed, then consider it done and a fail"); the first search's cap `router.sealCheck` (2000 states) is
  proposed.
- v0.25 (2026-10-20, user decision in-session): D58 (two-level routing for long connections; one planner budget for the whole mod, shared by the plans running).
- v0.24 (2026-10-20, user decisions in-session): D56 (a radar for realism; chunk-generation exploration stays), D57 (faster mine site search: patch index, pre-check, dead-patch memory, whole-patch layout; a fresh field costs +50 tiles).
- v0.23 (2026-10-20, user decision in-session): D55 (a worked-out whole-patch mine moves to the next free part of its own patch; with none left, the mine is relocated and re-planned on fresh ore).
- v0.22 (2026-10-19, user decision in-session): D54 (steam-block boilers hand-fed with a whole stack when empty; electric coal mines for power once electric drills are researched; factory burner outposts replaced by electric ones).
- v0.21 (2026-10-17, user decision via the manager): D52 (whole-patch mining outposts, built partially and expanded in place; nothing else on their unbuilt footprint).
- v0.20 (2026-10-16/17, M6a): §11 P30–P36 proposed (30 + 30 stage and clusters, sustained-throughput measure, shared
  providers, second steam block / lab array, stuck builds and boxed-in crews, bootstrap eviction); §5.7 M6 settings.
- v0.19 (2026-10-16, user decisions via the manager): D51 (buffers 2 slots on smelter columns, circuit blocks and gear rows; P29 approved; bootstrap sites allowed on production patches, deconstructible); P26 pending the user's in-game check.
- v0.18 (2026-10-16, M5d): §11 P25–P29 proposed (buffers on smelter columns, temporary factories, opportunistic
  crafting, soft claims and partners, D36 per attempt); §5.7 planner weight, buffer and bootstrap-factory settings; D49 "expected"
  node status implemented.
- v0.17 (2026-10-16, user decisions via the manager): D50 (planner weights as settings, placement soft claim 0.5, splitter
  comparison off by default); §11 P23 approved, P24 decided.
- v0.14 (2026-10-15, user): §9 task hand-off (manager runs CI + two-faction soak) and performance gates (work counts soft gate, reference-save benchmarks).
- v0.16 (2026-10-16, M5c): §11 P23–P24 proposed (D36 / B2 comparison, bundling and soft-claim weights); §5.7
  logistics-first settings.
- v0.15 (2026-10-15, M5b): §11 P21–P22 proposed (reconciler remedies, edge flow probes); §5.7 measurement, reconciler
  and `layout-smelting` (D35) settings.
- v0.13 (2026-10-15, user decisions on M5a.2 questions): D44–D47; §11 P17–P19 resolved.
- v0.12 (2026-10-15, M5a.2): §11 P17–P19 proposed (starting-lake repair, ground claims, conflict repair); §5.7 spawn water settings.
- v0.11 (2026-10-15, user decisions on M5a questions): D36–D41; §11 P10, P11, P16 resolved.
- v0.10 (2026-10-14, user decisions on M4a proposals): D33 module validation (1.0× feed, steady-state detection,
  mall plate value + coverage); ModuleDef schema additions in §5.4 (chest-out, anchor, upkeep, mirrorable, insertAt,
  Rate.kind, modules carry their own poles); §11 P1–P3 resolved.

- v0.1 (2026-10-14): initial draft from research + interview.
- v0.2 (2026-10-14): stacked milestone PRs; prototypes on throwaway `proto/*` branches (§9, D16).
- v0.3 (2026-10-14): D18 config-first + §5.7; D19 module sourcing + save inventory; Space Age recipe-category note; resolved open questions.
- v0.4 (2026-10-14): project named **Rival Engineers** (`rival-engineers`).
- v0.5 (2026-10-14): §5.4 save inventory corrected from the module-sourcing prototype (verified versions,
  2.0.77 refuses pre-1.0 saves, `minecraft` save unusable, blueprint library is GUI-only and has no early-game
  modules) and M4 sourcing recommendation; module catalog summary (fused production units, first-class
  parametric generators, replication over size variants, lane-preserving router, `ModuleDef.site`, crew
  gathers wood, one fused mall); D20: no steel production in v1 (steel-processing is still researched).
- v0.6 (2026-10-14, user guidance): generators are the default for simple recipes at any stage; curated modules
  can be promoted to generators via `ModuleDef.expand` (§5.4). §5.3 grid replaced by real-terrain compact
  placement (cliffs, water, ore, trees/rocks, own structures) with policy-defined corridor widths. New pluggable
  `LayoutPolicy` (§5.3, §5.7) with policy tests and soak A/B comparison (§7). M4/M5 acceptance now requires
  placement and routing on real generated terrain (§8).
- v0.9 (2026-10-14, M3): burner bootstrap documented in §5.5 (heuristics H1–H7, world knowledge, stall
  detection and replanning); spawning settings in §5.7; D32 faction starting areas via map-gen starting
  points; soak harness in §7.
- v0.8 (2026-10-14, user decisions): D30 research goal = red/green technologies reachable without steel or crude
  oil, computed from prototypes (42 in vanilla 2.0.77; §3.2 rewritten). D31 configurable hand speed (§5.1, §5.7).
- v0.7 (2026-10-14): factory graph + throughput, from interview. New §5.8 (two-layer Factory Graph, ratio solver
  behind a `Solver` interface, topology by policy, one item per belt between nodes, capacity overflow remedies,
  99% utilization target, measured vs planned rates with a reconciler, staged targets with headroom, disruption
  deferred to P2, graph export and in-game overlay); decisions D21–D29; lane-preserving routing between modules
  removed (`Port.lanes` → single-item ports with `Port.side`); M4/M5/M6 acceptance reference the graph work.
- v0.11 (2026-10-14): D34 (M4b proposals P4–P8 approved), D35 (smelter placement as A/B policy option; M4 bar accepted).
- **P70, crew draws from a module's buffer starve its graph consumers (resolved by the user in-session 2026-12-06:
  "build more production is the correct solution": none of (a)-(c); the factory adds production for the draws):** `b348r` seed 3333 (resumed at 8 h, 10.6 h): the advanced-circuit block n89 makes 0.52/s; its buffer
  chest takes 0.47/s "while it fills" and 0/s reach the chemical-science row, because the crew keeps emptying the
  chest for the roboport rollout (42+ roboports, 45 circuits each). The block cannot grow (blocked), so D96's sizing
  for crew draws does not help, and blue science stays near 0 for game-hours (B337's recorded limit). Options:
  **(a)** the buffer becomes an *overflow*: its inserter takes from the module's output only past the port (it fills
  when the line backs up), so graph consumers always come first (changes D51's "buffer first until full");
  **(b)** the crew may not take an item from a buffer while that module's graph consumers of the item are starved
  (the rollout waits for surplus); **(c)** the roboport rollout pauses while a science line is starved of an item a
  roboport needs. Agent recommendation: (a), with (b) as the cheaper first step.
  **Correction (agent, same day, after a probe of the 10 h save):** the premise was wrong for this case. The buffer
  chest was full (200 circuits, its one slot) and took nothing; the crew only places roboports, which the
  `stock:roboport` row makes. n89's advanced-circuit assemblers were short of *electronic circuits* (their shared
  belt carried plastic along its whole length), so the real limit is the electronic-circuit supply (n90, itself short of
  iron plate: B348). The reconciler's "buffer chest takes 0.467/s" reading is to be checked.
- **Default 240, no off value (user, in-session 2026-12-27).** **P71, finding the next ore patch before the last one runs dry (decided: (a), user in-session 2026-12-08, "Explore ahead"; implemented as `factory-explore-ahead-minutes`, default 120, value proposed):** `b372s44` seed 44444
  (B372 build, resumed at 6 h): both copper mines feeding red retired dry at about 8 h; science fell to 0/min of every
  colour by 8.7 h and stayed there (10.7 h and on). Goal g170 found "no free copper-ore patch within 480 tiles or on
  explored ground" and D62 radar outposts went out N, E, S, W (about 50 game-min each; none found copper by 10.6 h).
  A probe that generated the map around the base: within 480 tiles only 316k copper (the used-up starting patch); the
  nearest real patch is 754k at about 490 tiles (-1114,433), inside the mine search square but in chunks the base
  radar had not scanned yet (its last, 14th ring: the full square takes ~7.7 h at one chunk per 33 s); the next ones
  are 850-900 tiles away. The rules worked as written; the search was just too late and too slow. Options:
  **(a)** explore ahead: start the D62 search for an ore while its built mines still have some horizon of ore left
  (the retirement code already computes "29.6 min of copper-ore left"), so the search overlaps the last mine's life;
  **(b)** crew scouting: a crew member walks out and the ground within some distance of its path counts as known, as
  for a player exploring on foot (a new fairness rule beside D62's radars);
  **(c)** radar outposts aimed at the nearest unscanned ground in the search square first, not the fixed N, E, S, W
  order. Agent recommendation: (a) first (no new rule, only earlier use of D62), then (c).
  **Correction (agent, 2026-12-08, from the run's own data):** the premise above was wrong. In `b372s44` the copper
  mines did not run dry before science stopped: at 8 h their drills still held 41k copper (n11 38.6k mining 1.17/s, n67
  2.5k at 1.5/s), and only n67 retired (D67 at 8.38 h, dry at 9.13 h). Science stopped because every lab group lacked
  blue packs: the blue block (n103) was starved, behind the copper smelter n10 (flat out at 1.23/s of 2.08/s planned)
  that also feeds the blue chain's circuits. n10 could not grow ("reserved at -651,633", failure 3 at 7.98 h), the
  design planned a parallel copper smelter, and its mine found no free copper patch within 480 tiles (g170, 9.15 h):
  the D62 search began there. So more copper was needed, not a replacement for exhausted ore; (a) as implemented
  (depletion lookahead) would not have fired on this seed. The search's own pace (outposts N, E, S, W: 8, 48, 106
  game-min; the nearest patch ~560 tiles west of the base) is what (c) addresses.
- **P72, later clusters' production vs. growth turns (proposed, agent, 2026-12-08; ordering, so the user decides):**
  `b376s33` seed 3333 (12-13 h): science peaked at ~27/min each on stored blue packs, then fell to ~3/min; blue was made
  at 1-7/min. The blue chain's built blocks were sized for the stage-2 plan (packs 0.275/s at most 0.25/s of capacity,
  advanced circuits planned 0.069/s, the electronic-circuit block flat out and its one growth blocked at 9.57 h, the
  copper smelter feeding it owed 7.8/s for 2.5/s from 8.5 h on). The stage-3 design has 16 nodes still unbuilt. A probe
  of goal selection every 5 game-min (12.1-12.7 h): 13 production goals and 13 growths pending; in 6 of 8 samples a
  growth was active, and `goal-selection.ts` holds every production goal of a cluster above 1 while any growth is
  active (B52: a growth reroutes around its module). With a growth queue that never empties, the blue cluster's
  production got no turn. Options: **(a)** a later cluster's production waits for an active growth only when the growth
  reroutes something its plan touches (a conflict check, as B52 does for growths against building goals); **(b)** turns:
  after `stall-ticks` of waiting, later clusters' production gets the next slot even with growths pending (the mirror of
  B288, which gives starved growths a turn against production); **(c)** keep the order. Agent recommendation: (a), with
  (b) as a backstop if (a)'s conflict check is not precise enough.

- **P73, radar outposts on ground that does not exist yet (user chose option (c) in-session on 2026-12-09; the prototype's numbers are agent proposals):**
  traced on b376p71 seed 3333 (faithful replays from its 4 h and 8 h saves). Of the four outposts that failed, three
  failed planning with "no pole path" because the target, or the only land route to it, lies in chunks that were never
  generated (radars chart nothing for a player-less force, so the map does not grow): E3 and NE2 targets sit in
  ungenerated chunks; the SE target (1275, 393) is on land closed by lakes to the west and north and by ungenerated
  chunks to the east (x >= 1376) and south (y >= 480), and the pole search (625 sources, 570,728 expansions) got no
  closer than 55 tiles. The planner's view along six lines into it matched the real map exactly. The fourth (g152,
  radar at 1665, -808) was planned (a pole line wires across a narrow lake channel) but never built: the engine
  pathfinder finds no walking path from the base to any of its four ghosts or to (1600, -760), while (1540, -780) is
  reachable. Its land touches only water and ungenerated chunks, which the island check (`ISLAND_MAX_TILES` 256,
  unscanned ground assumed mainland) reads as mainland. Options: (a) generate the arm strip and the target's
  surroundings (plus a margin) before planning an outpost, the ground a player walking the arm would see; (b) before
  planning, check the target with a real walking-path request from the base and move it along the arm to reachable land
  if there is none; (c) both. The agent recommended (c); the user chose (c) in-session on 2026-12-09. Prototype on
  `proto/arm-ground` (c7eed62): generate and scan the arm strips plus a 96-tile margin around the target, request a
  walking path from the hub, and move an unreachable target 48 tiles toward the hub, up to 4 times, then plan anyway.
  On the M7 branch since 3806254 (2026-12-09). The walk check also re-asks once ground a walk crossed is generated
  (the pathfinder crosses ungenerated chunks: SE1's first walk did), and a target moves back only while its radar's
  nearby square still reaches past the home zone. A/B replays with cars (D101), cars only vs cars + P73: seed 3333 4 h
  to 10 h, outposts failing "no pole path" 3 (3 of 8 arms cut off) vs 0; seed 11 10 h to 14 h, 0 vs 0. The checks
  add 0-3 game-min before an outpost. Neither found its resource in those windows: whether P73 finds oil sooner is not
  shown yet.
- v0.49 (2027-01-01, user decision in-session): D106 and M8 (fast blue science, cheaper placement, better mine planning, train outposts); remote outposts leave "Later phases". M8's exact pass criteria are proposed.
- v0.50 (2027-01-01, user decision in-session): M8's bar is 30/min of all three colours within 5 game-hours, without the research set (D106, §8).
