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
two restarted ones. No map met the M7 bar within 300 min. The typical game needs about 200 min from its first blue pack to
30/min, as long as everything before it.

- **Crew time** (mean share): walk 36%, haul 25%, deposit 15%, clear 6%, craft 5%, no claim 5%, gather 4%, **place 3%**.
- **Belts** (route length in the last saved plan, undergrounds included): 23,000-49,000 tiles a base, typically about
  31,000; roughly two thirds of it in routes over 200 tiles (32-81 such routes a base). Pipes: 800-5,900 tiles.
- **Modules:** 18-41 mining outposts a base (typically about 25), 9-15 smelter columns, 11-23 assembler rows. Bases span
  700-1,600 by 800-2,000 tiles.

These are measurements, not causes: that shorter belts would save crew time follows from them, how much is not shown.

## Open from M7

- The two-faction games `full31-two` (worktree `re-alarm`) are still playing; result to be added to the M7 report.
- Approved, to build: older growths pause during a new growth's one-minute turn (B650, `docs/BUGS.md`).
- Approved, to run: a fresh full set on the current code after that; it is also the true M8 baseline.
- Open bugs: `docs/BUGS.md`.

## Magic numbers for the user

| Name | Where | Value | Why | Setting? |
|---|---|---|---|---|

## Questions for the user

1. Is the bar "30 of each colour and the whole research set within 300 min, on every map", or blue science alone?
