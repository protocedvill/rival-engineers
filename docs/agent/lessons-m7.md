# Lessons from finishing M7

Working principles that paid off, or cost days when skipped. The user's own rules are marked (user).

## Finding causes

- **Look in the game, not only in the plan.** The last failures were cases where the planner's model and the game
  disagreed (B654 pipes, B656 tank). Start a save for 0.01-0.02 game-hours with a small helper Lua (`soak.py --from-save ...
  --hours 0.02 --helper-lua X.lua`) and print what the game says; compare with the same number computed from the saved plan
  (`plans/<faction>/*.input.lua`, loaded offline with the T1 build). Both take under a minute.
- **Check the claim before the fix.** A booking that looked wrong (B657) was mostly belts filling up. Count first.
- **A symptom that stops by itself makes a useless comparison.** Check that the fault is still there in the save you
  start from (`mark655b` was started after it had ended).
- **Ask how common it is.** Scan the recorded games before calling a fault important; keep every recording (user).
- **Fix the class, at the root** (user): no throttle, no special case for one map. A repair that hides a fault hides the next one
  too; that is why the repair checker was switched off (P146).

## Design rules (user)

- The plan is the source; everything is derived from it. Nothing is booked past what it makes.
- Use standing capacity first, then proven growth, and only then build something new.
- Ask before changing the order of planning. No off-by-default trials: the branch is the switch.
- Prefer one mechanism over two: a guard and the router it guards should share the same code.

## Working

- One fault, one branch, one fix, one T1 test that fails without it. Then T1, T2 and the outside review at the same
  time, then a replay of the failing game from a save before the fault, then ask to merge.
- Never rebuild or switch a worktree while its tests or games run.
- `npm run build` must exit 0: more than 185 top-level names in one Lua file fails CI. Look at the GitHub run after a push.
- Games differ a lot from run to run after any change. One replay shows that a fault is gone, not that the game got faster:
  speed claims need several maps, same build otherwise.
- Propose a few problem/fix pairs at a time, in plain words, and wait for a yes (user). List what is built but not merged
  in every update (user). Write each decision into the docs the same turn (user).
