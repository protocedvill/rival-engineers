# M8 report

M8 is fast blue science (SPEC §8 M8, D106): blue science within 5 game-hours on every map, modules and belts placed so
that fewer resources are used, better mine planning, train outposts, and the open bugs finished.

## Baseline: the M7 set (`full31-rand`, `full31-fixed`, 30 maps, 2026-12-31 to 2027-01-01)

Played on `proto/goals-first` (`4e13e175`), before the car, oil and pipe fixes (B651-B656). Game minutes; scripts
`m8base.py` and `layout8.lua` in `re-runs/probes/` (local).

| Step | Fastest | Median | Slowest | Maps |
|---|---|---|---|---|
| First green pack used | 56 | about 88 | | see note |
| First blue pack used | 153 | about 246 | | see note |
| 30/min of all three colours over 30 min | 301 | 456 | 944 | 28 |
| Research set done | 390 | 490 | 949 | 30 |
| Passed (both) | 390 | 498 | 944 | 28 |

Note: the telemetry keeps only the latest science samples, so "first pack" reads too late for the longest games and for the
two restarted ones. The row that counts for M8 is "30/min of all three colours over 30 min": fastest 301, median 456, slowest 944, 28 of 30 maps;
none within 300. No map met the M7 bar within 300 min either. The typical game needs about 200 min from its first blue pack to
30/min, as long as everything before it.

- **Crew time** (mean share): walk 36%, haul 25%, deposit 15%, clear 6%, craft 5%, no claim 5%, gather 4%, **place 3%**.
- **Belts** (route length in the last saved plan, undergrounds included): 23,000-49,000 tiles a base, typically about
  31,000; roughly two thirds of it in routes over 200 tiles (32-81 such routes a base). Pipes: 800-5,900 tiles.
- **Modules:** 18-41 mining outposts a base (typically about 25), 9-15 smelter columns, 11-23 assembler rows. Bases span
  700-1,600 by 800-2,000 tiles.

These are measurements, not causes: that shorter belts would save crew time follows from them, how much is not shown.

## Where the time goes (traced 2027-01-01 on the same 30 maps)

Scripts in `re-runs/probes/m8/` (local). Estimates are marked; none of this proves yet how much faster a fix makes a game.

- **Phases, median minute:** red science runs 28, green researched 34, green runs 88, blue researched 150, blue runs 245, last
  stage starts 263, 30/min of all three held for 30 min 456.
- **The crew's labour is the limit after blue starts.** It places 60-85 pieces a minute in every phase from 60 min on. Builds
  under way rise from about 3 to about 10 (half-built pieces from about 700 to 3,400-4,400), so a build takes 21 min
  instead of 8 (medians; slowest tenth 79 instead of 26).
- **Belts are most of the work.** Pieces in the plan (median): at the first blue pack 11,300 in belt lines against 4,900 in
  modules; at 30/min 26,100 against 8,300. Routes are only 3-6% longer than the straight line, so the router is not the
  cause: the distances and the number of lines are. Lines over 200 tiles are 64% of the belt length at 30/min.
- **The lines are nearly empty.** At 30/min, iron-ore lines are planned at 21% of what the belt carries on average, coal lines
  at 11%; half of the iron-ore pieces and two thirds of the coal pieces lie in lines under 10% full. Mine to smelter is 36%
  of all belt length, mine to steam block another 8%. Each consumer gets its own mine and line (D57, P40 (b)).
- **Blue rows wait for advanced circuits and engines.** From the first blue pack to the end of research they worked 58% of the
  time, lacked advanced circuits 27% and engines 11%. Labs are not the limit (about 90% starved on the maps traced).
- **One late growth can hold a game.** Seed 222 made exactly 18 engines a minute from 260 to 470 min. The growth to 45 (228 pieces)
  was planned at 321 min and stood at 470; the crew's rule for neglected builds (P131) had to send someone three times. A
  growth gets its priority once, when it starts (`goal-grow.ts`, `growJobPriority`), and that was before the blue rows
  starved for engines. 14 growths of the science chain on 12 of the 30 maps took over an hour, 9 of them engine or
  advanced-circuit rows (longest 237 min, seed 1376111); 12 of the 14 had started without going ahead of other builds.
- **The research set could not have fitted in 300 min at 30/min:** it takes about 10,400 red, 10,100 green and 5,050 blue packs,
  337 min of green alone.

- **From blue researched to blue running (median 85 min a map; traced 2027-01-01, `bluegap.py`, `bluecrew.py`, `blueother.py`, 30 maps).** Median
  minutes after the research, ordered / standing: sulfur 13 / 27, plastic 11 / 27, advanced circuits 47 / 59, blue row 61 / 73. Each stands about 12 min
  after its order, and it is ordered only when the layer before it is built (D84).
  - The crew is not waiting: 2% idle, as many pieces a minute as before and after (about 85).
  - 36% of the pieces built by goals in that stretch are the modules of the blue chain. Lines without a module of their own are 22% (some of them for
    blue, not told apart), modules for the crew's own stock and the mall about 30%, power 4%.
  - So ordering blue earlier helps only as far as it goes before that other work. Not shown: how much of the stock the blue
    chain itself is built from.

  - The stock modules built in that stretch are mostly for parts the crew places in it (median a map: 448 fast belts, 183 medium poles,
    46 steel furnaces, 9 assemblers 2), so leaving them out is no clear gain (`stock.py`).
- **From green researched to green running (median 56 min a map, `greengap.py`, 30 maps).** Smelters stand 21-22 min after the research, the first green
  row is ordered at 31 and stands at 50. The mall is planned at 26 and built at 55: about 1,150 pieces (21 maps) beside about
  2,500 of production. Shown: both are built at the same time. Not shown: how much sooner green runs if the mall waits.

## Found on the way

- `tools/harness/determinism.py` compares nothing: its `on_nth_tick(60)` is replaced by the one `soak.py` registers later, so no
  state files are written. Fix proposed: 1200 in `helper_lua`.
- The harness stops a game at `v1-done`, which needs the research set; the mod already marks `science-sustained`. Proposed:
  M8 run files stop there, and `goal30.py` scores the rate alone.

## Proposals (the user, in-session 2027-01-01, on all three: "Sounds good")

Approved: P152's first step only (offline, its result goes back to the user before anything is built), P153 and P154.

- **P152, shared mine lines.** One bigger mine and one line serve several consumers, instead of a mine and a line for each.
  Changes D57 and P40 (b). Ceiling, an estimate: with mine lines 60% full, iron ore and coal would need about 3,000
  pieces instead of 10,900, of about 36,000 in all. First step: work it out offline on the saved plans, no game.
- **P153, a growth's priority follows the measurements while it is being built**, by the rules that set it at its start (P78,
  P95). Changes what the crew builds first.
- **P154, harness:** the `determinism.py` fix and runs that stop and score on the rate alone (see "Found on the way").

### P152 step 1: what shared lines could save (offline, 2027-01-01)

Saved plans of 27-28 maps; `share.lua`, `near.lua`, `near2.lua` in `re-runs/probes/m8/`. Every module stays where it stands. Each line
is measured again from the nearest belt that already carried its item, if that belt had room and its source output to spare.

**Corrected 2027-01-01.** The first table here said 11,700 pieces saved. `near2.lua` let a line be replaced by the very trunk it joins,
and offered the same spare output again and again. `near4.lua` books every source's real draws first and every moved line on its new source:

| Belt-line pieces per map (mean) | As built | From the nearest belt with room and spare output |
|---|---|---|
| Mine lines, first blue pack | 6,500 | 4,300 |
| All other lines, first blue pack | 5,000 | 4,100 |
| Mine lines, 30/min | 13,300 | 7,700 |
| All other lines, 30/min | 14,500 | 11,700 |

- **About 8,400 of some 36,000 pieces at 30/min (estimate).** It is not only mines.
- **Why, judged on the plan each line was first laid in (`when.lua`, 6 maps, pieces a map):** a built source with spare output had a nearer belt than
  the source chosen, 4,200; a new source was built although such a belt was there, 2,900; the line could have left a nearer belt
  of its own source, 2,000. Nearer belts that were full: 400. The design ranks sources by where their buildings stand.
- **Bigger mines are not needed for it.** The same mines do; D57 and P40 can stay. With mines that fill a belt, mine lines alone
  would fall further, to about 2,800.
- **Limits of the estimate:** straight lines, the order lines have in the saved plan, sources at their size in that plan, and no
  cost for the splitters or for a longer wait when a shared belt is cut.
- **Proposed rule, one for every item (P152, not approved):** a new line starts at the nearest belt that carries its item, when
  that belt has room and its source has output to spare, whichever source it is. Otherwise as today.

### P153: built on `proto/live-priority`

- Seed 222's cause had two parts. The priority was set once, when the growth started. And a module being grown was neither measured
  nor ranked, so the engines and the blue rows, both growing, counted for nothing.
- **The rule now:** a module that runs is measured and ranked, also while it is being grown; once a minute every build under way
  takes the priority the existing rules give it, when that is higher. It is not lowered: new machines do not work yet near the
  end of a growth, and that would put it back in the queue. No new number.
- **Two replays from saves of the recorded games, 3 h each (one game a map; a replay also differs by chance):**
  - Seed 222 from min 300: 30/min held at 421 min, 502 recorded. The engine row's growth stood after about 60 min instead of 160.
  - Seed 1376111 from min 240: not at 30/min when the replay ended at 421 (recorded: 531). The engine row's growth stood after about 70 min instead
    of 230; blue averaged 24/min from 330 to 420 against 19 recorded, red and green there stay below 30.
- **Merged into `m8-fast-blue` 2027-01-01** (user, in-session, asked whether to merge it after both replays: "yes go ahead").

## Train outposts: what works, what they could save (2027-01-01)

**In the game** (`proto/train-crew`, `test/train-proto.test.ts`, a force with no players): the crew's ordinary place action fills ghosts of every rail shape,
stops and signals, and places locomotives and wagons, which couple by themselves. A train with a locomotive at each end shuttles on one straight track with a
schedule, no signals and no player. Twelve fast inserters fill or empty a wagon in 67 s.

| Track | Wagons | One round | Ore/s one train can carry |
|---|---|---|---|
| 300 tiles | 2 | 160 s | 25 |
| 600 tiles | 2 | 174 s | 23 |
| 600 tiles | 4 | 181 s | 44 |
| 1000 tiles | 4 | 200 s | 40 |

Belts pass under a track with an ordinary underground. A crew member walks across a track, but **one standing on it when a train comes is killed**.

**What belts do today** (`probes/m8/minedist.py`, `trainfit.py`, 30 maps, at 300 min): 8,780 of 15,990 belt tiles are mine lines. 9.7 lines a map are 300 tiles or
longer; they are 5,280 belts, planned for about 4/s each (a yellow belt carries 15). They join 7.6 pairs of places, so only a few run side by side. A track
needs one piece per two tiles: about 2,000 pieces for all of them, without stations and trains.

**Costs:** a rail piece is 2.75 iron, so a track costs about what a belt does per tile (1.4 against 1.5). Two locomotives and two wagons add roughly 1,000 iron. Technology:
logistics 2, engine, railway and automated rail, 575 red and green packs; 5.1 of the 9.7 long lines already stand at 180 min.

**P157 (approved by the user as a first version, in-session 2027-01-01: "sounds like a good initial start. would eventually want a more fleshed out system, but get it started"):** one far mine, one track, one train going back and forth between a loading and an unloading station. No signals and no
network. A new long line is planned both ways and the cheaper one is built; no distance rule. Belts go under tracks. The crew looks before it crosses, and never stops
on a track. Locomotives are refuelled by the crew.

## The placement and mall trials against the baseline (2027-01-01)

One game a map; minutes until 30 blue/min was held 30 min, and blue packs made by 300 min. `base152`, `near152` and `mall156` differ by one change only.

| Games | Changes | 222 | 3333 | 44444 | Packs by 300 min (222, 3333, 44444) |
|---|---|---|---|---|---|
| `base152` | none | 649 | 534 | 720 | 1,402, 1,276, 724 |
| `near152` | P152 nearest belt | 416 | 442 | 380 | 1,028, 1,684, 1,500 |
| `mall156` | P156 growing mall | 289 | 441 | 642 | 2,202, 2,088, 2,116 |
| `joint158` | P152, P153, P156, P158 | 379 | 516 | 506 | 1,804, 2,566, 1,596 |
| `field658` | P153, B658 | 330 | not played | 334 | 988, -, 2,360 |

Every version beats the baseline on every map, but the combination is not faster than its parts: on no map the best, and `mall156` and `joint158` booked 10 oil fields on 44444 (B658, fixed since).
Only `mall156` on 222 is under 300 min. Differences between the versions are within what one game a map can show.

## The search for new ore and oil waits for its turn (found 2027-01-01)

Map 3333 with the growing mall had blue packs at 162 min and 30/min only at 441. Blue stood at about 17/min from 180 to 430 min: the one plastic plant ran flat out
(0.9/s) and a new one needed a new oil field. The search for it took 164 min, 120 of them waiting: a radar had charted new ground at 223 min, and the goal
that tries to plan on it was next planned at 343. Only that plan tells the search whether to go on.

`probes/m8/searchwait.py`, all 30 recorded maps and the three `mall156` ones: 54 such waits that ended, 17 of them longer than 30 min, on 13 of the 30 recorded
maps (up to 212 min). Another 18 never saw a plan logged before the game ended; some of those may no longer have been needed.

**P158 (trial approved by the user, in-session 2027-01-01: "yes go ahead", to this and to playing P152, P156 and P158 together):** once a radar has charted its ground, the goal the search is for is planned next.

Seen beside it, not traced: that oil field made 14 to 17 crude/s of the 40/s it could, while the design booked all of it to two small refineries.

## P155 dropped (user, in-session 2027-01-01: "ok sounds good", to the proposal to drop it)

The first green row before the mall, tried on `proto/green-first` (`green155`, 4.5 h a game, against `base152`): green packs 4 min sooner, 8 later and 11 sooner on seeds 222, 3333
and 44444, where 15 to 30 min were hoped for. Not merged; the branch and its games are kept.

## Searches for ore and oil build their outposts one by one (measured 2027-01-01; P160 approved to build and try: user, in-session "Sounds like a plan")

- **Seed 3333, `joint158`:** blue stayed at about 18/min with the one plastic plant flat out. The second needed a new oil field: searched from 180 to 335 min, four outposts of about 28 pieces
  (25, 45, 10 and 16 min from plan to power), and 55 min between the third outpost, whose oil no ground leads to (P142), and the next one. Its second plant made plastic from about 410 min.
- **44 recorded games** (`probes/m8/radarwait.py`): 31 had such a search, median 80 min, the longest 408. An outpost takes a median of 18 min from plan to power, 87 of 183 over 20 min.
- **P160:** a search plans an outpost in each of its next four directions at once instead of waiting for each, and a find counts only if a belt or pipe can reach it (P142's own check).

## Blue science halves when rows join a red-circuit row that is already short (measured 2027-01-01; P161 approved to build and try: user, in-session "yes")

Maps 222 and 3333 lose blue science for an hour or more in nearly every version. Traced on `joint158` seed 3333:

- No crude oil was found from about 180 to 336 min, so the second plastic plant waited. The one red-circuit row made 26/min, which is what its plastic allows.
- At about 320 min the roboport and storage-chest rows were planned on that row, and stood by 340. They took 18 circuits/min, blue kept 6, and blue science fell from 16 to 4/min. Red and green fell with it because the research needed all three.
- P122 ("a supplier grows before new rows are connected to it") did not hold them, because supply that waits for a search is taken off the goal list before P122 looks.

178 games since 2026-12-29 (`re-runs/probes/m8/takeblue.py`, `takeblue2.py`, `joinsearch.py`; what a row can give is estimated from its machines and direct suppliers only): 10 such joins on red circuits by 480 min with blue running, in 8 games on 3 maps (222, 3333, 8080808), all 10 during a search. Blue science, hour before to hour after: median 16.5 to 8.5/min; it fell by a third or more in 7 of 10.
For all items there were 287 joins to a supplier already short, 115 of them during a search. The other 172 are not explained yet.

## B659 built: a producer that feeds something stays (2027-01-01, `proto/keep-feeding`, merged the same day: user, in-session "The rest is fine")

`relocateSealed` leaves a walled-in producer standing when a built belt or pipe of it reaches a module that runs, or the crew takes from its chest; it bans the one failed feed (`providerNoTap`) and ends the hold on the module. The design leaves out a surplus burner whose gas feed is banned. Based on `m8-fast-blue`. Type check, T1 95/95, T2 456/456. Outside review (DeepSeek) of `f68891bb..HEAD` in two rounds; from the first: the ban is set here too, the hold ends, a consumer being grown counts; from the second: only a connection that failed the plan is banned. No new number. No games of its own yet: 6 such tear-downs were found in 1,015 kept logs, so a few games would most likely not show it.

## Mines: one patch, one mine (measured 2027-01-01; P159 approved to build and try: user, in-session "Yup sounds like the correct fix. Go ahead.")

`probes/m8/mineuse.py`, built mines at 300 min. "Beside another" is within 8 tiles of a mine of the same ore, taken as the same patch.

| 30 maps (`full31`) | Mines a map | Each makes | Used | Feeds one consumer or none | Beside another |
|---|---|---|---|---|---|
| All | 20.5 | 6.1/s | 31% | 43% | 59% |
| Iron ore | 9.5 | 6.6/s | 40% | 36% | 74% |
| Copper ore | 3.2 | 7.1/s | 27% | 71% | 52% |
| Coal | 5.0 | 4.7/s | 34% | 21% | 54% |
| Stone | 2.9 | 5.9/s | 3% | 76% | 30% |

- D52 (cover the whole patch) is built only in part: under P40 a mine takes what one belt carries, or a single lane when it is planned for one consumer.
- P152 does not change this: 25.3 mines a map against 25.0 on the same three maps.

## Decided 2027-01-01 (user, in-session)

- **Trains (P157): "Yes, few pieces":** a mine gets a train when that takes fewer pieces to build than a belt, even if it costs more iron.
- **P159 (`proto/one-mine`): to be played on seeds 222, 3333 and 44444 once `joint158` has ended ("Go ahead", after the estimate).** Playing since 2027-01-01, 19:55.
- **Roboports: 0.5 a minute is booked, "but check usage"** (P162). **"The rest is fine":** B659 merged without games of its own; a working module also stays when only a new input cannot get in (design to be shown first); `m8-fast-blue` pushed.
- **Walled-in inputs: nothing is built** (user, in-session 2027-01-01: "sure"). In 1,019 logs 229 working modules were taken down because an input was walled in; 226 were lab blocks, nearly all for the blue port. Since the lab ports stay open (B432, merged 2026-12-31) it happened in 4 of 147 games, and a lab block without blue packs cannot do blue research.
- Baseline `base152` (before P152, P153, B658) is complete: 30/min held at 649 (222), 534 (3333) and 720 min (44444).
- **B659, B660/P162: "yes" (given in the M7 clean-up thread, checked there):** a module that still feeds something stays when only a new connection cannot get out; roboport circuits are booked in the plan and roboports go up only as fast as that allows.
- **B658 merged 2027-01-01** under the approval below. `field658`: 30/min held at 330 min on seed 222 (649 before) and 334 on 44444 (not at 670 before); 1 and 3 oil fields. One game a map.
- **B658 (`proto/field-limit`): "You can merge if it makes sense",** in reply to: if its two games show no flood of oil fields and nothing else gets worse.

## Why `mine159` is slow (measured 2027-01-01, games still playing)

Seed 3333, 2-8 blue/min from 250 to 340 min:

- **Oil came late.** One plastic row (54/min) from 160 min on; the second needed a new oil field. The search ended at 289 min after 88 min of exploring (`wait161`: 204 min after 31; `joint158`: 335 after 156), and plastic passed 70/min at 350 min (250; 410).
- **Roboports took the red circuits meanwhile (B660).** 250-340 min: 2,236 circuits used; 26 roboports took 1,170 (52%), 436 blue packs 654 (29%). P161 and P162 are aimed at this; `mine159` has neither.
- Seed 222 (400 min): red circuits short of plastic again, 2-8 blue/min from 300 to 330 min.

**P159 does not do what it was meant to** (`probes/m8/tinymine.py`, seeds 222 and 3333):

- 57 mines of all ores were built against 59 in `joint158`; 29 of them are small strips (most 2 drills, 1/s) against 15. 23 of the 29 stand within 12 tiles of an older mine of the same ore. At no such moment was the older mine's belt booked full by its connections.
- On 3333 the log shows where they come from: the design wants a little more from a mine than one belt carries (15.4 of 15/s, 14.4 of 14/s, 1.18 of 1/s), keeps the mine (B60) and plans a mine of its own for the rest. The large mine has claimed the patch, so the new one is a strip on what is left.
- Not traced: why the mall on 3333 stood at 122 min (69 in `joint158`), and the same chain on 222.

**Approved to build and replay on the same three maps (user, in-session 2027-01-01): "yes, and you should overhaul the mines. strive to have not more than two mines for each type of ore. that is pretty normal gameplay."** At most two mines an ore is an aim, not a hard limit. The fix it was said to: P159 is not merged as it is. What is over one belt is taken from a built mine of that ore with room; where none has room, the same mine gets a second output belt, not a second mine.

## `wait161` is complete; `mine159` on 3333; P163 queued (2027-01-01)

| Seed | `base152` | `field658` (B658) | `wait161` (B658, P161) | `mine159` (P152, P156, P158, B658, P159) |
|---|---|---|---|---|
| 222 | 649 | 330 | 330 | 400 |
| 3333 | 534 | not played | 349 | 387 |
| 44444 | 720 | 334 | 334 | playing |

Minutes until 30 blue/min is held, one game a map. P161 changed nothing measurable on the two maps with a game to compare it with: 222 played the
same game, 44444 ended at the same minute.

P163 (mines overhauled) is on `proto/two-mines` (`62cfb547`); its section of the report is on that branch. Type check clean, T1 96/96 files (three
tests changed or added for the new rule), T2 456/456. Outside review (DeepSeek) of `62cfb547`: 4 points, no change: a mine placed at 14/s is booked for
14/s from the moment it is placed (B641); the lane size is one belt lane, as meant; the other two concern plans and mines in old saves. Games
`mines163` start when `mine159` ends, before `wide160`.

## All three `mine159` games are in; blue science loses its engine units to belts that are filling (2027-01-02, B661)

`mine159` held 30/min at 400 (222), 387 (3333) and 497 min (44444). `pace162` (B658, B659, P162) is complete: 330, 542 and 436.

**Blue science stands at 20-27/min for an hour or more in four games, with enough engine units being made.** The row makes what the plan books
(0.75/s made; booked 0.605 blue, 0.056 pumps, 0.05 robots). When the belt to the pump or robot row is connected, its splitter gives it half until it is full.
A belt with one lane in use holds 4 items a tile.

| Game | Side belt | Tiles | Flat stretch | Engines made / used per min | Blue before, during, after |
|---|---|---|---|---|---|
| `pace162` 44444 | pumps | 284 | 312-372 min | 45 / 23 | 39, 23, 43 |
| `mine159` 44444 | pumps | 486 | 400-485 min | 42-54 / 21 | 37, 21, 38 |
| `pace162` 3333 | pumps, robots | 180, 263 | 410-535 min | 35-54 / 26-36 | 11, 16-27, 35 |
| `joint158` 222 | robots, then pumps | not measured, 283 | 275-345 min | 27-45 / 9-17 | 20, 9, 25 |

- Unused engines piled up by 1,212 (`pace162` 44444, 310 to 380 min) where the belt holds about 1,136, and by 1,888 (`mine159` 44444, 400 to 490 min) where it
  holds about 1,944. In both, blue recovers when the belt is full.
- On `pace162` 3333 the electric-engine row also takes 0.15/s where 0.05 is booked. Blue was low before the stretch there, for other reasons
  (steel), so not all of it is this.
- Each game has 29-76 side belts of 100 tiles or more (5,750-17,600 tiles). Only engine units were traced this closely so far.
- `probes/m8/overdraw.py`, 605 graphs of 15 games: in 578 some consumer gets over 1.5 times its booking while another on the same producer gets under
  three quarters of its own; in 396 a row of the blue chain is such a short one. This is an upper bound: a consumer that needs less than booked counts as short too.

P164 (SPEC §11): **approved to build 2027-01-02.**

## Why the mall comes late on 3333 with the mine branches (2027-01-02)

Mall planned / built at 76 / 122 min in `mine159` and 90 / 105 in `mines163`, against 53 / 69 in `joint158` and `mall156`. On 222 it is not late in
planning (43 and 47 against 41).

- In `joint158` the first green-science goal has 4 modules and 7 belts, and the mall is planned right after it. In both mine branches green science is
  one goal of 7-8 modules and 16-20 belts.
- The mall wants to join belts that goal is still building, and the rule against that (B316) makes it wait: twice in `mines163` (min 73 to 90), once
  in `mine159`, where it was first tried only after green science ran.
- Not traced: why the design makes one large green goal there. One map, two games. No fix proposed yet.

`mines163` so far: 30/min held at 381 min on 222 (`mine159` 400, `joint158` 379) and 357 on 3333 (387, 516) and 318 on 44444 (497, 506): complete. Mining sites an ore
(222 / 3333): iron 4 / 2 at 180 min and 5 / 3 at 300; coal 2 / 2 and 4 / 2; copper 1 / 1 at both; stone 1 / 3 at both. The aim of two is not met for iron.
On 222 the iron mines carry 30/s of the 61/s they could at 300 min, on 3333 23 of 69.

On 3333 blue science stood still from 290 to 330 min (B662): an iron mine shared by two lines was taken down when the first had its replacement; the second stood without ore.
On 222 blue is at 9-25/min from 230 to 320 min; one plastic row (54/min) limits red circuits to about 27/min until plastic rises at 300 min.

P163 opens fewer mines but still small ones. Mines opened by 350 min (222 / 3333): 24 / 19, against 29 / 28 in `mine159` and 27 / 34 in `joint158`; of these
12 / 7 gave 2/s or less when first seen. On 222 all but two started at 6/s or less, and a need 0.04/s over a 4/s mine plans another mine. So extra places open
while the ones in use give half of what they could.

**Why small mines cannot grow (2027-01-02, traced by resuming two saves with extra log lines):** a mine is planned for its whole patch, up to a belt's worth of
drills. If one tile of that plan lies on a neighbour's margin, a claim or a cliff, the whole plan was dropped and the mine stayed a strip of 1 to 8
drills that soon has no room. 16 of the 23 iron mines on 222 and 44444 were such strips.

**Changed on `proto/two-mines` (`9c296440`; part of the overhaul approved 2027-01-01):** the mine takes the largest part of the plan around its place that fits. No
new number. One replay (`rx12-seed3088988`, a crowded start) had to be pinned to another router weight: at the default weights it is not routed with the larger
stone mine. Under five rip-up limits, the default 3 included, it is routed in 2 cases with the change and in 1 without.

## `wide160` on 3333, and the mall on 222 (2027-01-02)

- **P160 on 222: 30/min held at 615 min (`mine159` 400); why is not traced.**
- **P160 (wide searches), seed 3333:** 30/min held at 366 min against 387 in `mine159` (the same code without P160; both games run alike up to blue science). The
  oil search took 78 game-min instead of 88. One map so far.
- **`mines163b` (P163 with part mines, `c371753f`), still playing:** iron sites at 300 min 4 on 222 and 2 on 3333 (5 and 3 in `mines163`). On 222, 3 of the 22 mines
  opened by then are strips (8 of 21 in `mines163`), on 3333 5 of 21 (7 of 19). So the count of mines did not fall. Copper has one site, coal 3 and 2, stone 3 and 3.
- **Mall on 222 at 96 min** (69 in `mines163`, 91 in `pace162`): first tried at about 53 min, it waited for the iron belt of a goal that was done at 73 min. It was tried
  again only at 92 min. In between its second iron smelter was being grown. That this growth held it is likely, not confirmed.

### `mines163b` on 222: 521 min, 140 later than `mines163` (2027-01-02)

- **390-430 min, blue 18/min:** the engine rows make 45-60/min together, 27 are used; one feeds blue, another the pump and robot rows. Same pattern as B661; the belts were not measured here.
- **450-470 min, blue 0:** the red-circuit row and the blue row were both being grown, and the plan had moved the red-circuit row's green circuits from the built row n35 to
  n227, which was still being built. Nothing arrived from n35 meanwhile, though it still stood and was backed up: no supplier was taken down, so this is not B662.
  Whether the old belt was cut or only ran empty is not traced.
- **3333, still playing at 530 min:** one plastic row (54/min) until 500 min. The oil search began at 259 min (191 in `mines163`) and took 85 min (60).
- So part mines did what they were built for (fewer strips and iron sites), and both games are slower, for reasons that do not come from the ore. One game a map does not show
  whether part mines play a role in that.

## Decided 2027-01-02 (user, in-session: "go ahead", to all four)

- P164 (splitters follow the plan) and P165 (a supplier goes only once its successor delivers): build, and play each on its own on the same three maps.
- Push `m8-fast-blue` (docs).
- Remove the setting `planner-placement-new-field` on `proto/two-mines`: it decides nothing there.

## Open from M7

- The two-faction games `full31-two` passed 3/3 (M7 report). Older recordings of worktree `re-alarm` are now in `re-runs`.
- Approved, to build: older growths pause during a new growth's one-minute turn (B650, `docs/BUGS.md`).
- Approved, to run: a fresh full set on the current code after that; it is also the true M8 baseline.
- Open bugs: `docs/BUGS.md`.

`mines163b` on 3333: 30/min held at 639 min (`mines163` 357). With part mines all three maps do worse than without: 521 / 639 / stopped, against 381 / 357 / 318.

### `mines163b` on 44444: stopped at 130 min (2027-01-02)

Eight plans in a row failed: no path for the steel belt into the engine row. The harness stops a game there. The steel smelter's output is walled in, and it is not moved because it
already feeds others; the plan was tried again unchanged each time. `mines163` held 30/min at 318 min on this map. What walled it in is not traced.

### Shared mines: booked in two halves (B663, 2027-01-02)

A mine that serves a second request had two records in the plan, each with a part of its output and its own bookings. Corrected numbers: the first version of this section
compared bookings with one record's outdated share, which overstated it. Against what the mine really makes (`probes/m8/shared2.py`): booked for more in 11 of 16 games with a
shared mine, mostly slightly; worst 27.1/s of 9.5 (`joint158` 44444) and 22.5 of 13.5 (3333). The opposite happens as well: free output nobody sees. On `mines163b` 222 at 300 min a
mine of 15/s showed 12, all booked, and a new mine was opened for 0.9/s.

### The mine overhaul, made to work (2027-01-02)

User, in-session 2027-01-02: **"can you fix the mine overhaul. Get it to a working state."** On `proto/two-mines`:

- **B663:** the second request becomes part of the mine it completed once it is built: one record with all the mine makes and every line it feeds. Until then its bookings count against
  the mine. Nothing in the design, the reconciler or the replacement rules needs to know about shared mines any more, once they are built.
- **B664, the stop on 44444:** the steel smelter of the engine row was walled in, and its blocked feed was asked of a new smelter under the same name, so the plan took it for the old one and
  failed eight times. A new supplier gets a name of its own (B235 did so for groups only). It is not caused by the mines: `m8-fast-blue` has it too.
- **P165** is merged in: no mine goes before its replacement delivers.
- No new tuning number.

### P164 and P165 built and playing (2027-01-02)

- **P165 `proto/supplier-delivers` (`55a29995`), games `supplier165`; P164 `proto/splitter-follows-plan` (`d6393313`), games `split164`.** Seeds 222, 3333, 44444, both from
  `m8-fast-blue`; compare with `field658` / `wait161` / `pace162`. Typecheck clean, T1 95/95 files, T2 456/456 and 457/457.
- Outside review (DeepSeek): the first versions (`out/p165.diff`, `out/p164.diff`, both on `eaf4f37c`). Fixed from it: P165 counted a belt nobody had read since it was laid, and kept
  records of sharers on their own; P164 left out lines that join a joining line. Not changed: the shared-mine booking (B663) and the kept priority (see SPEC P164). The fixes were not reviewed again.
- No new tuning number: P164 uses `measure-probe-slots` and `measure-probe-ticks`, and compares whole items.

### P166 built: a supplier keeps a way out (2027-01-02, `proto/way-out-all`, B665)

- **Plans:** after every round of belts the outputs in use of the modules a plan places itself are checked too, where the module has room for more (its full size less what the plan takes of it). If moving the plan's
  own belts does not open an output, its module is placed elsewhere (at most twice, as `tryReplace`); if that fails or helps nothing, the plan from before the move is taken. The plan is never lost for it.
- **Growths** go by the same rule: one that walls in a supplier with room is taken only when no other way to grow is found. The check is spread over several calls, one module at a time (B648).
- **Replayed on 1,462 recorded plans (21 games, first 72 each), old against new:** outputs of new suppliers with room left without a way out, in finished plans: **57 -> 5**. Failed plans 90 -> 90.
  Belts of the plans 282,900 -> 286,500 tiles (+1.3%), planning work +2%. 38 plans moved a module for it; now and then that costs a long belt (16 -> 259 tiles, 7 -> 506 in the worst cases). The steel smelter of
  `mines163b` 44444 g22 (n36) gets its way out, with 875 tiles of belt instead of 1,346. Growths cannot be replayed from the recordings; only the games show those.
- Outside review (DeepSeek, `out/p166.diff` on `e3b27f90`): fixed from it: the plan kept to fall back on shared tables with the one being planned; a growth's check could be matched to another size of the same
  growth; a mark for an unfinished check could stay. Not changed: a module already moved twice because its belts found no path stays where it is, walled in or not (as approved: at most twice).
- No new number: "room" is `factory-min-top-up`, as for standing suppliers.
- Probe: `re-runs/probes/m8/wayout/` (`run.py`, `an.py`). Commit `78c44d92`; typecheck clean, T1 95/95 files, T2 456/456. Games: `wayout166` on 222, 3333, 44444, one at a time (memory); compare with `field658` / `wait161` / `pace162`.

### P167 built: no output against a cliff (2027-01-02, `proto/port-ground`, B666)

- On top of P166. A module on a fixed spot needs two usable tiles straight out of each port, as any other placement (D34). The oil field's output goes on the side that has them and keeps the most wells, the east before
  the others; a field of an older save keeps its port. The way-out check (P150, P166) covers pipes: from the port, or from beside any plain pipe of its lines.
- Replayed on the 1,462 plans against P166: the same belts and work; 7 more plans fail, all on 222 and 44444: fields recorded with their output at the cliff (two looked at one by one). In a game the field's generator
  is asked first and takes another side.
- Found by a test: `laneWayOut` mistook tiles more than 32,768 from the origin (negative keys) for the end of its search. Fixed.
- Outside review (DeepSeek, `out/p167.diff`): fixed from it: a new side could cost wells; a field of an older save could get another port; undergrounds of lifted lines still stood in the way. Not changed: undergrounds of
  a kept pipe lane are not reserved (the lane is checked again after every round), and other ports' lanes block a pipe's.
- No new number. T1 95/95 files; T2 457/457 on the version before the review's fixes, run again on the final one before the games `ports167` (222, 3333, 44444) start.

### First results of P164 (2027-01-02)

- `split164` on 222: 30/min held at 407 min; the same map took 330 without it (`field658`, `wait161`, `pace162`). Blue science was automated at 296 instead of 241. One map.
- `supplier165` on 222: 415 min, likewise against 330.
- **Both wait for plastic.** The first oil field feeds one plastic plant (54/min). In `field658` a second plant got the field's last 1,359 crude/min (it asks for 1,200); in these two 1,100-1,300 stayed unused (why is
  not traced) and the next, larger plant waited for a second oil field. That field had been built against a cliff (B666) and was planned again: its petroleum came at ~390 min. So the two rules are not shown to be the cause.

### The mine overhaul's first full game (`mines163c`, 3333, 2027-01-02)

- 30/min held at 386 min (the same map: 349 to 542 in the versions without it). No stop. Mines at 340 min: iron 9 in 4 places, copper 2 in 1, coal 4 in 2, stone 1. Without it (`wait161`, `wide160`, `pace162`, `split164`):
  iron 12-17 in 6-7 places, coal 4-6 in 4-5. Iron and the user's "not more than two mines for each type of ore" are still apart: 4 places. 222 and 44444 are playing.

### Plastic waits for the second oil field (2027-01-02)

- `supplier165` 3333: 30/min at 450 min, `split164` 3333: 419, though blue science was automated at 188 and 183. In both, and in `supplier165` / `split164` 222, the one plastic plant makes 54/min from about 200 min until the second starts
  at about 350-390. 54 plastic give 27 advanced circuits, enough for 18 blue/min; 30 need 90. The advanced-circuit row stands grown to 75/min and lacks plastic 53-66% of the time.
- The second plant waits for a new oil field on 3333. The search started at 215, 203 and 225 min (`supplier165`, `split164`, `mines163c`): when the design first asked for the last stage's plastic. It took 112 and 120 min in the first two, over four
  outposts. Plastics were researched at 121-141 min, and what 30 blue/min needs was known then. Proposed: P168.
- On 222 the second field was known but built against the cliff (B666), or its first search was held by one for stone.

### P168 built (2027-01-02, `proto/search-early`)

- The search for more oil now starts when the first field cannot give what the last stage's design would ask for today. On saves of `joint158` at 120 min it starts at 125 min on 3333 (was 180) and 121 on 222 (was 198); 44444 needs none. On 222 the
  first outpost showed a field of 240/s.
- The same test covers every resource: each mine counts only while its own ore lasts. No tuning number was added. It costs 0.05-0.4 s of computing every 5 game-min (timed while nine games ran on the machine).
- Outside review: two rounds (`proto/port-ground..proto/search-early`). Fixed from the first: mines were judged by their summed ore; a wrong pole type for the trial field. The second round's four points were checked and changed nothing; one is watched in the games: the last stage's design is made again on each pass
  while new ground is still being scanned.
- T1 95/95, T2 458/458. Games `oil168b` (222, 3333, 44444) started 2027-01-02; compare with `ports167`.

### `wide160` is complete: 615, 366, never; a cut ore line (2027-01-02, B667)

- 44444 never held 30/min in 960 min. Red science stood still from about 450 min: its copper smelter's ore line was cut when a worn-out mine was replaced at 277 min. This is a fault of the line hand-over, in every
  version, not of the wide searches (P160). So this game does not judge P160.
- **Fix built on `proto/long-hop-kept` (approved to build: user, in-session 2027-01-02):** the long undergrounds are marked on the pieces themselves, as pieces of a faster belt already are (P101), instead of on the whole line. Every hand-over, upgrade and tunnel then keeps them by the
  rule that exists. No new rule, no number.
- `split164` is complete too: 407, 419, 385 min.
- B667's checks: T1 95/95, T2 456/456 before the review's fix. Outside review (`3d1f1551..proto/long-hop-kept`): one real fault, fixed (belts uncovered at an underground's entrance took the hop's tier). Lines already planned in an
  old save keep the old record; new games are not affected. No number added.
  After that fix: T1 95/95, T2 456/456.
- **Game `hop667`** (started 2027-01-02): `wide160` 44444 from its save of 180 min, the same code plus B667 (`proto/wide-hop-replay`). One line in that save already has long undergrounds in the old record (4 pieces near -715,652).
- **`mines163c` (P163, latest) on 222: 30/min at 597 min**, later than `mines163` (381) and `mines163b` (521). Its second oil search took 149 min, and red circuits were short; the iron-plate belt into red science brought nothing for hours: the
  mall-first splitter (P135) gave its branch everything (B668). 44444 is playing.

## Magic numbers for the user

| Name | Where | Value | Why | Setting? |
|---|---|---|---|---|

## Questions for the user

1. ~~Is the bar 30/min and the whole research set, or the rate alone?~~ **Answered (user, in-session 2027-01-01): "Yes 30/min
   goal, but not the completed science tree."** Recorded in D106.
2. ~~Which maps?~~ **Answered (user, in-session 2027-01-01):** 10 fixed, 20 random and the two-faction games.
