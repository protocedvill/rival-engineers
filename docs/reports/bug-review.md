# Bug list review, 2026-12-30 (approved by the user, in-session 2026-12-30: "yes to all four"; the 36 rows are closed)

All 88 rows (86 bugs, 2 notes for later) of `docs/BUGS.md`, held against the nine comparison games that passed (`need9`, 8469c00e: belt sizing
on, repairs on). "Not seen" means not in these nine games, not proven gone.

## Close now: covered by a rule that came later (17)

The fault had a cause that has since been fixed or decided, under another number.

| Row | Why |
|---|---|
| B418 | an urgent build now goes ahead with all its pieces (P80), and swaps no longer block the crew (B429) |
| B433 | same place and likely the same cause as B505, fixed |
| B413 | a mine is replaced 30 min before it falls short, and keeps feeding until the new one stands (D67, B591) |
| B484 | a mine only goes when what it still makes is covered (B574); that rule held mines back in all nine games |
| B487 | upgrades run beside other builds (P137) |
| B550 | a power build no longer holds other kinds of builds (P137) |
| B534 | power growths hold others only while power is short (P105, P137) |
| B491 | a failed route rules out that one connection, not the supplier (B600) |
| B526 | chests have limits now: about 100 assemblers and 100 drills in stock instead of 1,600 |
| B556 | a cut line is the most urgent work (B614) |
| B468 | a line is cut only when all its parts are in stock, and then goes first (B614, B624): this is P86, drop it. The slow growths that remain cut nothing: see fix 2 |
| B585 | the repeated failures were stopped; the stall behind it was one game |
| B496 | fast belts only where needed (P101, B631), merged 2026-12-30; nine of nine games passed |
| B225 | storage was enlarged on your word (B232) |
| B426 | you withdrew the proposal it led to (P81) |
| B495 | you had the fix deleted after mixed results (P100) |
| B607 | you decided to leave it |

## Close now: not seen in the nine games (12)

Looked for in the logs and in the pictures of the factory taken every ten minutes.

| Row | Why |
|---|---|
| B29 | no game stalled |
| B143 | no row lacked a supplier the design had planned; 0 cases |
| B617 | same check, 0 cases |
| B110 | an early form of B413 |
| B141 | an early form of B413 |
| B214 | one old game; growth order has been replaced since (P94) |
| B420 | no game was stopped by eight failed plans in a row |
| B506 | same |
| B549 | no build ended stuck |
| B490 | stock rows took a starving science row's supply in 1 of 9 games, before in 12 of 44 |
| B456 | same fault as B490 |
| B619 | one game, cause never shown |

## Close as double (7)

The same fault has another row, which stays.

| Row | Why |
|---|---|
| B451 | B480 (new pieces wait behind belt swaps) |
| B523 | B530 (iron ore forecast) |
| B542 | B594 (small mines booked by many) |
| B593 | B627 (one late supplier holds a bundle) |
| B452 | B528 (the growth science waits for is not worked on) |
| B524 | B527 (urgent work waits for hand-made fast belts) |
| B533 | B471 (upgrade runs out of parts) |

## Close when an approved branch is merged (9)

| Row | Why |
|---|---|
| B136 | repairs out: it was a false alarm of the repair code |
| B458 | repairs out |
| B519 | repairs out; growths are covered by B614 |
| B389 | repairs out; its report stays |
| B432 | lab lanes |
| B632 | lab lanes |
| B551 | lab lanes: the labs' red science port closed for good |
| B633 | pole swap |
| B627 | split-held, if its two games are good |

## Worth fixing now (4)

| Row | Why |
|---|---|
| B515 | **fix 1**: whole mines and smelters are built and never used, in all nine games |
| B528 | **fix 2**: the growth that science waits for is not worked on |
| B471 | **fix 3**: upgrades that run out of parts are undone, 23 of 148 (P87) |
| B472 | **fix 4**: the crew runs out of coal beside full coal mines (P88) |

## Keep: real, but not first (27)

| Row | Why |
|---|---|
| B480 | new pieces wait behind belt swaps; look again now that there are fewer swaps |
| B482 | fast belts still made by hand; not counted since P101 |
| B527 | same subject, for coal lines |
| B434 | same subject: machines make too few building belts |
| B530 | iron search starts late (P113) |
| B594 | mines booked for more than they make: 198 of 1,099 readings, mostly on paper |
| B428 | a worn-out mine whose customers get no new one |
| B539 | idle refineries beside plastic rows without oil (P119) |
| B529 | a pipe that cannot join is planned again and again: 8 times in one game, twice in another |
| B279 | a plan that searches until the work limit: twice in nine games |
| B460 | walks that find no way: 5 to 18 a game, 140 in one |
| B630 | crew boxed in: 6 to 20 times a game, they free themselves |
| B440 | refuelling trips take much crew time |
| B538 | short freezes while belts are searched; parked by you |
| B616 | parked with B538 |
| B626 | belts with the wrong item; repairs used to empty them, so watch the games without repairs |
| B340 | same |
| B540 | same: smelters without fuel behind a held lane |
| B478 | a module left with missing pieces; the report will now name them |
| B520 | a plan that leaves someone without power still goes ahead |
| B412 | the planned rate of a belt is not raised when its customer grows |
| B592 | a row waits for a growth that cannot help it |
| B605 | a build waits for a stalled growth |
| B622 | a supplier's growth does not take over its customer's rank; part of fix 2 if you agree |
| B252 | a customer that does not fit a supplier whole gets a new one |
| B269 | should a large row move because one input lost its supply? |
| B493 | a belt joining from the side fills one lane; you allowed a balancer if a lane really runs over |

## Keep: small or for later (12)

| Row | Why |
|---|---|
| L1 | later |
| L2 | later |
| B40 | the graph window |
| B218 | a wrong "waits for power" message |
| B224 | one recorded plan that fails on new weights |
| B249 | long searches cost time; the performance branch may help |
| B323 | oil wells marked bad after one failed pipe |
| B473 | belts left joining nothing, old cause |
| B474 | same, after a teardown |
| B522 | a test that failed twice |
| B595 | a chest between roboports, never seen in a game |
| B621 | a new underground pairing with an old one, never seen in a game |

## The four fixes

**1. Use what stands idle before building new (B515; P124, proposed 2026-12-27).** The design builds a mine first and its
smelter in a later goal. In between it changes its mind, usually by growing an old smelter instead, and nobody uses the
mine again. Seed 7718665, the slowest game (895 min): copper mines n70 and n72 (8 ore/s together) stood without a customer
from minute 220 to the end, while new copper mines were built for the main smelter from minute 300 on. Seed 4361783: a full
copper smelter (7.5/s) had no customer from minute 110 to the end, with two mines laid to it. Fix: when a
module lacks an input, first connect it to a built, idle maker of that item if a belt can get there; only then grow or
build. No new number. The earlier check of P124 found that most idle capacity is machines above their own plan; this
proposal is only about makers with no customer at all, which is simpler.

**2. The growth science waits for goes first, whatever its size (B528; changes P78).** Such a growth goes ahead of other
builds only up to 80 pieces. One more unit of advanced circuits is 92 pieces, three of engines about 210. In the nine games
57 science-row growths of 81 to 250 pieces did not go ahead: median 14 min, a tenth over 57, against 5 min for those that
did (46; those under 80 pieces that did not go ahead also took 5, so part of it is size). The log shows them untouched for 30 to 72 min. Fix: no size limit for the row the reconciler names as holding
science back. Removes a number.

**3. An upgrade starts swapping when its parts are in stock (B471; P87).** 23 of 148 upgrades were undone after 15 min
without progress; in seed 8080808 five, three of them of science rows or their suppliers that ran flat out.

**4. The crew takes coal from its own mines' belts (B472; P88).** At the end of five of the nine games the crew had 0 to
180 coal, with up to 33 refuelling jobs open. In one of them (5387208) the mines had made 16,000 in the last 30 min. Only from mines whose
belt is backed up, so no customer loses any.
