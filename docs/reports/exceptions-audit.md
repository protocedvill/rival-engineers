# Exceptions audit: work list

**Decision (user, in-session 2026-12-27):** "Yes, let's slowly work through the entire list. Validate the one calculation with me, since it's
important to get that right. The rest of those can be fixed with the one rule." The first round, approved: entries 1, 2 (including its change of
crew priorities), 4 (keeping D103's rebuild) and 11. Entry 3 waits for the user's check of the calculation. 
**For all the others (user, in-session 2026-12-27):** "I more meant you would check with me on the proposed fix/problem pair and I would say if they
were good to go or not, in little batches." Nothing below is built before the user's yes.

| Entry | State |
|---|---|
| 5 | fixed as B562 (committed before the user was asked) |
| 1 | fixed as B563 |
| 2 | fixed as B566 |
| 11 | fixed as B565 |
| 4 | fixed as B576 (user, in-session 2026-12-27): "4: Yes"; the larger rebuild (D103) stays |
| new | fixed as B570: growths that feed an urgent goal are hurried too (user, in-session 2026-12-27: "Yes") |
| 3 | fixed as B571 (decisions below) |
| 6 | fixed as B567 with the review's additions (a car left parked is scanned again; the oil field's box check); user, in-session 2026-12-27: yes |
| 16 | fixed as B568, with the review's addition (claimed items); user, in-session 2026-12-27: yes |
| 17 | fixed as B569; user, in-session 2026-12-27: yes |
| 8 | fixed as B572 (user, in-session 2026-12-27): "8 is good, and in fact other things in the future may also be priority, so make it flexible. But yes, priority build counts everything up the chain." |
| 9 | fixed as B573 (user, in-session 2026-12-27): "9 yes handle those" |
| 12 | fixed as B574; its gap (nothing planned while the old mine stands) as B575 (user, in-session 2026-12-27): "12 go ahead" |
| 18 | fixed as B577 (user, in-session 2026-12-27): "18 yes" |
| 19 | closed, the wait stays for solar only; required solar's supply chain is priority, pinned as B578 (user, in-session 2026-12-27) |
| 20 | fixed as B579 (user, in-session 2026-12-27): "20 Sounds good"; machines are the last resort, finished smelters included |
| 14 | fixed as B583 (user, in-session 2026-12-27): "Yes on 14, 15, 22"; plans on saved games unchanged |
| 15 | fixed as B581 (user, in-session 2026-12-27): "Yes on 14, 15, 22"; the sharing part had gone with B571 |
| 22 | fixed as B582 (user, in-session 2026-12-27): "Yes on 14, 15, 22" |
| 28 | fixed as B596 (approved: user, in-session 2026-12-28); the rolled-back upgrade had a fourth copy |
| 24 | fixed as B597 (approved: user, in-session 2026-12-28); nine more places of the same kind converted |
| 10 | fixed as B598 (approved: user, in-session 2026-12-28); to be compared in full games |
| 7 | merged as P137 (user, in-session 2026-12-28: "Yeah the goal order looks good") |
| 13 | mine moves keep their lines (P138, merged); the 400-piece limit on them (P85) was tried and deleted with its setting (user, in-session 2026-12-30) |
| 25 | closed without a change (user, in-session 2026-12-30: "close 25"): the oil rebuild is gone (P143), and B481 already stops plans that keep failing |
| 27 | done (e4dce78b) |
| 29 | done: the hand-written list is gone (P135) |
| 31 | done: landfill has the same check |
| 33 | closed: 16 is the user's own decision, already made earlier (user, in-session 2026-12-30: "i already made that decision to set to 16"). Not to be asked again |
| 21, 23, 26, 30, 32 | closed without a change (user, in-session 2026-12-28: "Yeah go ahead"): swaps 0.08% of the crew's busy time (walking not counted); failed growths tried again failed again in the saves tried; other waits 14 min in the median; 0-5 lasting holes in factories of 167-318 modules; never seen in 589 designs |
| section 6 | `providers.ts` and the unused half of `growth-plan.ts` deleted (user, in-session 2026-12-28: "Yeah go ahead"); `OUTPOST_FAR_RADIUS` not looked at |
| section 3 | open: brought to the user three at a time |
| section 5 | the trial settings are gone but for `planForFinal` (P110), being played again (user, in-session 2026-12-30: "test plan for final again") |

**Entry 3, measured** (`out/checks/spare/`; 1,081 hourly graphs of 141 `c*` games, from 4 h). Correction to the audit: P96's approved text says the
last-resort list (D68) is unchanged and pumpjack fields are exempt, so those two were written down when the user approved it. The fallback was used
in 78 of 164 games, 96 times: iron ore 41, coal 40, copper ore 11, crude oil 4. Of 19,327 readings of built mines 5,387 were over 5% dry; in 902 the
fallback's formula finds 0.5/s or more to give and there is less. Machine modules: the fallback offers 1,249 that sharing does not, never the reverse.
Modules booked past their capacity (5,956 of 36,349): 41% stood blocked 20% of the time or more, against 71% of the others.

Worked examples (`out/checks/spare/examples.py`, 23,062 hourly readings of mines; in 465 the last resort sees 0.5/s or more and nothing is left):
`c3rand` 3891760 n36 at 9.0 h: 15 ore/s, 87% of its drills dry, 2.0/s asked: the last resort sees 13.0/s, sharing 0. `c1rand` 7718665 n18 at 10.0 h:
14 ore/s, 68% dry, 4.8/s asked by 5: 9.2/s against 0.

**Decided (user, in-session 2026-12-27):** "A mine is either fully booked or it is undersubscribed and has room for more connections. [...] I would not let
anything oversubscribe to anything." Oil fields: "Same logic applies." Growth: "If it can be proven that the supplier can grow, then it should count
as available. Growth should still be always prioritized instead of parallel providers." So: one number for every supplier and both offers, no
exemption; room to grow counts only as far as the growth planner's check of the real ground finds it possible, and P122 (the growth stands before
the new consumer is connected) becomes the only behaviour. That check sees the causes of about 80% of refused growths
(`out/checks/spare/growths.py`, 172 games); routes and too many pick-ups show only in the real plan, which P122 waits for.

Robot builds and supply repairs (user, in-session 2026-12-27, asked whether they stay first in line but also wait: "Yes that is correct. Their upstream
requirements are built first, they also have the priority of the robots."). Left as they are: labs and power goals are not held by P122 (labs take only
what is made; a power goal seldom shares a mine), and a goal is not held when nothing that would add supply is pending.

**The calculation as proposed:** left to give = made now - asked, plus room to grow in place. Made now: the machines' full rate without
the dry drills; for wells, their present output. Asked: the larger of what its belts draw and the demand counted up the chain. Nothing is offered when
more is asked than made. The last resort uses the same number. For the user: (1) whether the last resort refuses overbooked modules too (P96 left it
out); (2) whether the oil field's exemption becomes one for anything that delivers by pipe (a pipe has no full belt to join), and overbooked fields are
refused like the rest; (3) whether room to grow counts before the growth is built (today it does; see P122).

---

# Exceptions in the mod code that you did not clearly approve

Audit of `mod/src` at commit 5d75db2, read in `/home/louis/Documents/factorio-dev/re-b425`, 2026-12-27. Read-only: no code was changed, and no game, build or test was run. All paths are relative to `mod/src/`.

## Counts

- **33 entries** in the ranked table. Each groups all the places with the same pattern.
- **Approval of the exception itself:**
  - 18: no record found.
  - 14: mixed. You approved the wider feature or one part, but no approval was found for the special case inside it.
  - 1: proposed only.
- **Evidence:** 12 entries have support in recorded games or in a bug already logged. The other 21 are reasoning from the code. Each case is marked observed or reasoned.
- Section 3 lists rules that run by default although the spec still marks them "proposed" or "not approved".

"No record found" means I found no approval in the spec, bug list, milestone report, commits or your typed messages. It does not mean you rejected it. Your typed messages were only available from 2026-12-18; for earlier dates I relied on what the documents say you decided.

Every suggestion here is a proposal for you. Nothing should be removed on this audit alone.

## What was and was not covered

- **Read in full or nearly so:** almost all of `strategy/`; `planner/` plan, policy, placement, runtime, conflicts, power, grow, plan-delta; most of `jobs/`; `modules/buffers` and `modules/upgrade`; `config.ts`.
- **Partly read:** `design.ts` (about 140 lines not read), `hand-fed`, `sealed-supply`, `catalog`, `robot-grid`, `planner/logical.ts`.
- **Only searched for literal names and exemption words:** `planner/` layout, router, pipe-router, mine-plan, move, reroute, riders, whole-patch, merge, orphans, terrain, tunnel, fluids, claims, capacity and the small helpers; `modules/generators.ts`, poles, library, rates, build, stamp; `character/`; `world/`; `remote.ts`, `tick.ts`, `telemetry.ts`, `control.ts`. An exception written without an obvious keyword could still be in these.
- **Left out as you asked:** B555/B559 (belt margin) and B496/P101 (fast lines).
- **Game data:** 690 game logs and 589 end-of-game (or last) status files from the worktrees. These cover many different builds, so the counts show that something happens, not how often it happens today.

## 1. Ranked table

Ranked by my judgement of how likely each is to cause bugs and how much code a general rule would save.

| # | Exception | Where | Treated differently from what | Why it was added | Approval | Wrong case | Suggestion |
|---|---|---|---|---|---|---|---|
| 1 | Only smelters get a lost input belt back | `strategy/reconcile.ts:397` | A starved smelter with no belt for an input asks the design for one. Any other module is written off as "crew-supplied". | B447, 8031f96, 2026-12-22. The bug entry says "Smelters only". | No record found | **Observed state:** in 34 of 510 status files from builds with this fix, a non-smelter, non-oil module was named as a cause because it had no belt for an input. In `b531randb` 1459426 two plastic rows had no coal at 16 h, after coal mine n75 went. In `base24rand` 5480563 two plastic rows had no coal at 846 min; their coal mine went at 550 min. **Not shown:** that asking for the belt would have fixed it. Both games were also holding production for power. | Replace: any built module whose graph input has no feed asks for one. First separate inputs made inside the module, which rightly have no belt. |
| 2 | Power work is urgent on some paths only | Growth pick-ups `strategy/factory.ts:1621,1665,1672,1691`; boxed-in crew `jobs/crew.ts:724` (fixed 90); destroyed buildings `jobs/rebuild.ts:59` | New power plans and power upgrades do all work at power priority (150). A power *growth* places at 150 but picks up old pieces at about 90, and placing waits for the pick-ups. A boiler or engine put back after a boxed-in crew or a crash is also 90. Poles are the only pieces raised in one central place. | P78 (758db20) split the two priorities; crew.ts 6db6e37; rebuild c6e7bfb (B392) | Mixed: power first is approved (D61, B54). No record found for the lower pick-up priority. | **Observed:** 3,557 of 8,108 logged growths of power, its coal or its solid fuel had pieces to pick up; 9 were raised. Crews put back 105 steam engines through the 90 path. B501 is the same split in belt repairs: 15 old pieces at 90 held up a whole base. It was fixed for repairs only. **Reasoned:** the effect on power growths. | Replace with one function that gives a job's priority from what the piece serves, used by every path, pick-ups included. |
| 3 | Two different answers to "does this module have spare capacity?" | `strategy/stage.ts:168-215` against `:105`, `:416-460` and `planner/logical.ts:469` | Normal sharing counts dry drills, demand up the chain (B552) and overbooking (P96), and refuses a short module with a sealed input. The fallback used when a new producer cannot be placed checks none of these. | D68 (13c0929), B393 (eef6366); the newer rules went into the first path only | Mixed: D68 fallback approved. No record found for a second calculation. You said on 2026-12-27: "same rule everywhere". | **Reasoned:** an overbooked smelter that can still grow is refused by sharing and offered by the fallback, which is the P96 bug again. A half-dry mine counts at full size. | Replace: the fallback calls the sharing calculation. |
| 4 | The oil complex has its own copy of provider sharing | `strategy/design.ts:1826-1916` (`expandOilComplex`), `:1941` | Every other shared producer goes through `expandShared` (`:1571`). Oil has separate rules for reuse, shortage and size. A built complex is reused only if it covers the whole new need; otherwise a whole new one is planned. | 892c218, 2026-11-03, then patched for B193, B336, B359, B557 | Mixed: D81 (the complex) and D103 (rebuild larger, "only for oil") approved. No record found for separate sharing. | **Observed:** B464, 41 complexes built and 40 idle (`vf28` 44444). B193, B359 and B557 are also failures in this copy. **Reasoned:** petroleum need of 10 with 9 spare still plans a second complex. | Replace: use the common sharing code with two outputs per producer; keep only the D103 rebuild as special. |
| 5 | A fixed pipe bug remains in one of three places | `planner/placement.ts:1042`; correct at `:890` and `:1012` | A new module's own pipe ports are checked against underground *belts*, not underground pipes. | B364 (2026-12-07) fixed the other two; line 1042 is from 83c33a1 | No record found (a missed place, not a decision) | **Reasoned:** the module is placed where its pipe port looks open but runs into another pipe's underground, and its pipe plans then fail. That is the B364 failure (`b361full` seed 11). | Bug fix: pass the pipe flag at 1042, or build this check in one function. |
| 6 | Three lists of "things that are not in the way" | `planner/runtime.ts:802`, `planner/conflicts.ts:424-426`, `world/claims.ts:91` | Each list differs. Robots are in two, a driven car in one. | B453 (2a872fe), B411, B512, original claims code (2cd630d) | No record found | **Observed:** B453 fixed robots in one list; two days later B512 was the same bug in another, in a game that failed (`ch10fix` 6666666). **Reasoned:** a crew car over a ghost can still be queued for pick-up, and another faction's robot can block a tile. The logs show no car case. | Replace with one shared list. |
| 7 | Goal order is a stack of bypasses | `strategy/goal-selection.ts:124-127,144-145,167-225`; `strategy/factory.ts:1232,1260,1470` | One basic rule (what waits for what), then separate skips for urgent, robot, power, stalled, upgrade and "its turn" goals, some of them exceptions to other exceptions. | B29, B52, B60, B213, B276, B277, B288, B321, B249, B253, B558 | Mixed: D88, D92, D94, P78, P80, P94-P96 approved. P62 and P64 say "Not approved". B213 and B321: no record found. | **Observed history:** B213, B288 and B321 each fixed a deadlock left by earlier rules here. **Reasoned:** the next goal kind needs its own line in several of these. | Replace with a small table: for each pair of goal kinds, whether they can clash on the ground, plus one stall rule and one rank. Your approval needed, as it changes priority order. |
| 8 | "Robot row" is defined in four ways | `strategy/goal-holds.ts:402-440` and `:597`, `strategy/stock-yield.ts:19`, `strategy/design.ts:314` | One counts every stock row and its feeders. Two name only robots and roboports. One also has storage chests. | B271, B298, B326, B553, P97 | Mixed: D88 approved "stock rows first". No record found for the differing lists. | **Reasoned:** a battery row moves to the front of the queue, but for belt splits it may count as plain stock, because each rule uses its own list. | Replace with one function that follows the graph from the robot rows. |
| 9 | At least ten lists of belt and pipe types | `planner/runtime.ts:339,1203,1238,1386`; `planner/conflicts.ts:67,73`; `strategy/measure.ts:151`; `character/belt-items.ts:12`; `modules/rates.ts:58`; `strategy/goal-holds.ts:878` | Rules made for belts often leave out pipes. Belts waiting for pick-up may be planned over (`:339`); pipes in the same state stay walls. | 43d3421, B360, B56 and others | No record found | **Reasoned:** a new route detours around, or fails on, old pipes already queued for removal. | Replace with one table of line pieces and their properties. Decide per rule whether pipes truly differ. |
| 10 | Upgrades miss the priority that growths get | `strategy/factory.ts:1349` against `:1621`; `strategy/goal-holds.ts:782` | A small growth of a flat-out supplier goes ahead of other builds (P78). An upgrade of the same supplier does not. | P78, 758db20 | Mixed: P78 names growths. D82 quotes you: "make it eligible for upgrade just like growth". | **Reasoned:** a flat-out smelter that can only be upgraded waits behind a large build. | Replace: the same priority function for both. Your approval needed (priority). |
| 11 | Labs are left out of the walled-in check | `strategy/fuel.ts:311` | When a lost feed leaves a module's port walled in, the module moves at once. Labs, power and mines are skipped, with the comment that labs "have no such lane". | B51, b5c28c5, 2026-10-20 | No record found | **Observed:** the later safety net B256 logged 57 moves, 56 of them labs. So labs do have such ports. That net waits until nothing is being planned or built. | Delete the labs exemption; keep power, which has its own rule. |
| 12 | Handing over a worn-out mine has three rules | `strategy/fuel.ts:333`, `:577-620`; `strategy/retire.ts` (`replacement`) | The output check depends on whether ports are sealed: always on for sealed ports (B489), a setting for the rest (P92). What the replacement already supplies counts in one case only (B543). Power ports are exempt from the merge rule. | B259, B486, B489, B543, P92 | Mixed: P92 approved to test, off by default. P58/B259 says "Not approved". B489 and B543: no record found. | **Observed history:** B486's fix caused B489, and B543 followed. The rules held a mine back 338 times (P92) and 21 times (B489) in the logs. | Replace with one check for every mine: do not remove it until what it still makes is covered by free capacity. |
| 13 | Growth pick-up limit skips some work | `strategy/factory.ts:1599-1610` | A growth that would pick up over 400 pieces of others is refused. Moving a worn-out mine is not, unless a setting is on. Repairs and reroutes have no limit. | B242 (be70317), P85, P106 | Mixed: the counting (B342) and testing P85 are approved. The 400 and the exemption: no record found. | **Observed:** B455, one mine move picked up 3,530 pieces, power's coal lines among them (`vf28` 98765). | Ask: turn P85 on and delete the exemption? |
| 14 | Steam capacity is worked out in several forms | `strategy/stage.ts:476,492,526,549`; `strategy/design.ts:2528,2579,2609` | Separate lists for capped, blocked, fuelled and installed steam, and three ways to add more. | B66, B184, D85 work | Mixed: D85 approves one power pool. No record found for keeping the older paths beside it. | **Reasoned:** a block left out of one list is counted as available in another. | Replace with one record per steam block (built, fuelled, blocked, usable). |
| 15 | Pumpjack fields skip the sharing rules | `strategy/stage.ts:187,205,208,429`; `strategy/oil.ts:38,53` against `strategy/measure.ts:565` | Fields keep offering crude when marked short or overbooked. Two formulas give a well's output: one includes mining productivity, the other does not, and it names "pumpjack" directly. | B155, B318 (5dce6c0), B355, B467, P96 | No record found for the carve-outs | **Reasoned:** with mining productivity researched, the two formulas disagree about the same field. | Use the measured formula for both. Then test whether the carve-outs are still needed. |
| 16 | The crew sees small stocks that the planner does not | `jobs/supply.ts:113-136` against `:139-149` | The crew may take a small amount when no other source has the item (B311). The planner's count still ignores it, though a comment says both count the same. | B32 (e75e073), B311 | No record found | **Reasoned:** 4 splitters in a chest are usable, but the planner sees 0 and orders more by hand. | Bug fix: one function for both. |
| 17 | Hand list of jobs to keep when tidying the job board | `strategy/bootstrap.ts:2150-2162` | It keeps a goal's clear, place and upgrade jobs. It omits replacement-pole jobs (plan and growth) and rework clear jobs. | B139, B363, 81859ed | No record found | **Reasoned:** a failed pole job can be deleted before its retry. `planner/runtime.ts:1317` reads a missing job as done, so the old pole line may go early. The timing window is small. | Replace with one function that lists all jobs of a goal. |
| 18 | Walled-in modules are found by three copied blocks | `strategy/factory.ts:3578-3660` | Input side, output side, and a second input check. Only the output side makes other goals wait (B291). | B57, B61, B63, B291 | No record found | **Reasoned:** with a walled-in *input* and another goal busy, other goals keep planning into it and failing. | Merge into one block with one hold rule. |
| 19 | Only solar fields wait for their parts to be made | `strategy/goal-holds.ts:328`; `strategy/factory.ts:980` | A power goal waits for a stock row only if it has a solar field. Other buildings have their own rules elsewhere (steel furnaces, pumps, medium poles). | B185, B196 | Mixed: the solar wait follows B185, which you approved. The limit to solar: no record found. | **Observed history:** B450, the solar wait itself deadlocked with the battery row for 10.7 h (`uf27` 3333). | Replace: a goal waits for any part that only a planned row can make. |
| 20 | Five rules for where the crew may take items | `strategy/bootstrap.ts:1398-1467` | Furnaces of unfinished modules: always. Finished ones: only for items that cannot be hand-made or smelted at bootstrap. Assemblers: only items without a hand recipe. | B36, B134, M7c.8, B197 | Mixed: P39 decided by you (off) and D98 approved. B134, M7c.8 and B197: no record found. | **Reasoned:** the same steel furnace stops being a source when its module is finished, then returns under another rule. | Replace: one ordered list, with "nothing else has the item" as the only condition for last resorts. |
| 21 | Belt swaps are left out of crew and robot savings | `jobs/crew.ts:1439`; `jobs/crew.ts:1018-1038` | Crafted items are kept in the pocket for place jobs, not for swap jobs. Robots do place and clear jobs, never swaps, though they can upgrade chests (`strategy/provider-chests.ts:94,140`). | B303 (77ba8de); M7d.5 | No record found | **Observed:** B555, about 2,600 belt swaps in one game, all by crew. **Reasoned:** how much robots would have saved. | Ask: let robots do swaps in range? Treat place and swap alike in `keepCrafted`. |
| 22 | "Can machines make this?" is written twice | `strategy/design.ts:633` and `:3008-3029` | Producers and stock rows use different recursive checks. | B194, B401, B405 | No record found | **Reasoned:** an item can pass for a stock row and fail for the producer that must feed it. | Replace with one check. |
| 23 | Hand list of failures forgotten at a new stage | `strategy/constraints.ts:55` | Eight kinds are cleared. Tap refusals, own-site marks, wide-window marks, fallback items, inland steam and solar-only power are not cleared here. | B531 added a missing entry | No record found | **Observed history:** B531, one missing entry held red science at half rate for a whole game. **Reasoned:** the rest. | Replace: clear all by default and list the ones that must stay. |
| 24 | Decisions made by matching error text | `planner/grow.ts:521`, `strategy/explore.ts:742` | "Out of ore" and "arm cut off" are recognised by words in a message. | B262, M7c.8 | No record found | **Reasoned:** rewording a message silently turns the rule off. | Replace with typed reasons, as plan failures already have. |
| 25 | Some goals do not learn from failed plans | `strategy/factory.ts:2256-2264`, `:2427-2429` | Oil rebuild goals leave before any failure learning. Robot, power, mine and pumpjack goals have their own "retry cannot help" lists. | D103 (5038a61), B166-B171, B192, B481 | No record found | **Reasoned:** a rebuild fails the same way on every attempt. | Replace: base it on the kind of failure, not the kind of goal (B481 already does part). |
| 26 | Only an urgent goal can speed up the goal that blocks it | `strategy/factory.ts:2237` | A goal waiting on another's unbuilt route raises that goal only if it is itself restoring a supply. | P80 | Mixed: P80 approved for restoring goals. The limit to this case: no separate record. | **Reasoned:** a robot or bottleneck goal waits behind a slow build. | Ask: pass on the waiting goal's own priority in every case. |
| 27 | Labs exempt from the minimum top-up | `strategy/design.ts:1368-1371` | Joins below the minimum get no provider, except to labs. | f59cdd1, 2026-12-09 | Mixed: you asked for the minimum on 2026-11-03. The labs exemption: no record found. | **Reasoned:** a long belt for almost nothing, which the rule was meant to stop. | Ask. |
| 28 | Cleanup after an abandoned growth is copied three times | `strategy/factory.ts:1796,1826,1866` | The same steps, written per failure path. | M6-M7 fixes | No record found | **Observed:** B512 notes that after any abandoned growth the graph still counts the unit that was never built. | Merge into one function and fix the count there. |
| 29 | Hand-written list of "common" items | `strategy/mall-stock.ts:13` | Six items keep a full mall chest. | P112, f4c24b3; off by default | Mixed: you approved the idea ("only on materials that aren't used commonly"). The spec says the list is the agent's choice. | **Reasoned:** fast belts, the item crews waited for in B555, are not on the list. | Replace with measured peak use, which the code already records. |
| 30 | Lost ghosts are picked up again for poles only | `strategy/ghost-adopt.ts`; `strategy/factory.ts:564` | A planned pole whose job was lost gets a new one. Belts, pipes and machines wait for a repair check. | B67, 93edbf9 | No record found | **Reasoned:** a lost machine ghost stays until something starves. | Replace: adopt any planned ghost without a job. |
| 31 | Landfill has no "can we get it" check | `character/cliffs.ts:103`, `planner/runtime.ts:384` | Cliff explosives must have a source (B266); landfill only needs its recipe. | 87c58e4, B266 | No record found | **Reasoned, unlikely:** landfill can normally be made by hand from stone. | Use the same check for both. |
| 32 | Overfull shared power-fuel belts are noted, not acted on | `strategy/design.ts:2783-2793` | Other full belts lead to a split. These get a faster belt if there is one, else only a note. | "never a cluster split", M6-M7 | No record found | **Not observed:** none of the 589 final designs has the note. | Keep, but have it ask for another provider if it ever happens. |
| 33 | Higher routing cost over growth areas | `planner/policy.ts:341`, `settings.ts:744` | You set the router value at 8 (D86). The default is 16. | D97 work; the comment says "agent value" | Proposed only: D97 approves a higher cost as "a new number for the report". I found no row for it in the M7 report. | **Reasoned:** longer routes than you chose. | Ask: 8 or 16? |

## 2. The common causes

- **A fix goes into one copy of a rule.** Entries 3, 5, 6, 9, 16, 17 and 23. B453 then B512 is the clearest case.
- **A fix names the module it was found on.** Entries 1, 11, 15, 19 and 30.
- **Priority is set by the code path, not by what the piece is for.** Entries 2, 10 and 26. B501 is a base that stopped making science because of this.

## 3. Running by default, but never approved in the spec

These may be fine. They are listed because the spec text still says "proposed" or "Not approved".

Checked again 2026-12-30 against the spec and the 26 newest long games. Already decided or gone, not to be asked again:

- P58 (B259): replaced by one rule for every mine (user, in-session 2026-12-27; B574, B575).
- P62 (B276, B277) and P64 (B288): replaced by P137, the one goal order (user, in-session 2026-12-28).
- The 400-piece growth limit (B242, B342): the user kept it as a safety net (D97 (4), 2026-12-06).

Decided (user, in-session 2026-12-30: "yes you can close out that group"):

- P59 (B272): the 120-minute limit on waiting for the robot technologies (D93) deleted; it ended a stage in 0 of the 26 games.
- P61 (B275): medium poles start once the crew can take 20 steel: stays.
- P63 (B279): a plan is given up at 50 million work units: stays. It happened once in the 26 games (`approved-rand` 7718665, g186).

Open:

- P34 (B20, B22): a stuck build gives up its location (9 times in 7 of the 26 games, up to 1,851 built pieces taken down), and a boxed-in crew member picks up a piece to get out (266 times in the 26 games, 111 of them pipes). What causes both is being looked into.

Approved as they are (user, in-session 2026-12-30: "the old rules can count as approved"): P9, P22, P26, P27, P28, P30, P31, P32, P33, P35, P40.

- **Spec to correct:** the P111 heading says "not approved", but its text records your approval of the revised form on 2026-12-24 ("sure").

## 4. Checked and considered justified

- **You decided it:** power before other work (D61); robots and stock rows first (D88); robots only machine-made and unlimited (2026-12-27); mine lead times of 30 and 10 minutes (D67); oil rebuilt larger (D103); production buffers as last resort (D98); storage chests for depots (B203); maximum smelter stacks, ore-fed only (B175); solar when coal runs out (B185); smaller mines as a fallback (B393); mine growth counting (B437); skipping combat research (D74); belt reserve for a steam restart (P74 c); interrupting work for urgent refuels only (B31); mines feed new smelters at full rate (2026-12-27).
- **Game facts:** fluid lines have no belt limit; burner machines need fuel; poles before pick-up; radar and explosives handling for forces without players; ore, trees and rocks mined differently.
- **Labs take whatever arrives** (B366, B367, `planner/logical.ts:434`): a real property of labs. The later exception to it (B470) is worth remembering if labs misbehave.

## 5. Settings that are off by default

"Places" is the number of code lines that mention the setting, outside its definition and tests. It is a rough measure of added branches. Some branch further inside.

| Setting | Places | Note |
|---|---|---|
| `mineMinHours` | 9 | P100; about 8 further branches in placement |
| `upgradeGoalsAtOnce` | 9 | P93 |
| `stockHandMadeBelts`, `stockHandMadeBeltParts` | 7 each | |
| `powerFirstShare` | 7 | P105; 0.8 in the `cand2` test configs |
| `powerGrowsFirstShare`, `mallSpareOre` | 5 each | P117, P112 |
| `mineOutputKept` | 4 | P92; on in the `cand2` test configs |
| `logisticsSplitterCompare` | 4 | about 110 lines behind it in `plan.ts` |
| `factoryMaterialRows`, `factoryBesideItems`, `beltSwapsBackground`, `mineMovesCapped`, `newPiecesFirst`, `growthBeforeRows`, `banFailedFeedOnly`, `finishCutGrowths`, `foundSourceNext`, `sharedStockItems`, `planForFinal`, `plainRestoreBelts`, `supplyModuleFurnaces`, `researchSkipCombat` | 4 each | |

- **The acceptance configs differ:** `factoryMaterialRows` is on in the fixed-10 and two-faction `cand2` configs and off in the random-20 ones, so the three tests do not run the same rules.
- **Suggestion:** for each setting with a finished comparison, either turn it on and delete the old path, or delete the setting.

## 6. Code that nothing uses

- Deleted 2026-12-28: `strategy/providers.ts` (118 lines) and most of `strategy/growth-plan.ts` (`planGrowth`, `describeGrowth`): only their own unit tests use them.
- `planner/placement.ts:603,622` (`OUTPOST_FAR_RADIUS`): appears unreachable for mines, which search by patch. Not confirmed.
