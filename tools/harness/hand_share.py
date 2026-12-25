#!/usr/bin/env python3
"""How much of each build item the crew hand-crafted, per finished game: the crew's crafts (telemetry `craftedBy`) against
what machines made (the `[probe-made]` lines of probes/crew-board.lua). The force's production statistics leave out what
a character without a player crafts, but count what it uses up: by 1 h more gears are used than made. So a part the
crew crafts on the way (gears, cable, circuits) was hand-made at least as often as `used` exceeds `made`. Belts and
inserters also go into recipes (green science): `used` is what recipes took, `left` what machines made beyond that.

  python3 tools/harness/hand_share.py out/soak/<run>/seed-* ...
"""
import json
import re
import sys
from pathlib import Path

# Items per craft where it is not one (Factorio 2.0 recipes).
YIELD = {"transport-belt": 2, "underground-belt": 2, "fast-underground-belt": 2, "pipe-to-ground": 2, "copper-cable": 2, "small-electric-pole": 2}


def share(part: float, whole: float) -> str:
    return f"{100 * part / whole:.0f}%" if whole > 0 else "-"


def main() -> int:
    total: dict[str, list[int]] = {}
    games = 0
    for d in map(Path, sys.argv[1:]):
        log, tele = d / "factorio-current.log", d / "telemetry.json"
        if not log.exists() or not tele.exists():
            continue
        last = None
        for line in log.open(errors="replace"):
            if "[probe-made]" in line:
                last = line
        if last is None:
            continue
        games += 1
        hour = int(re.search(r"tick=(\d+)", last)[1]) / 216000
        hand: dict[str, int] = {}
        for faction in json.loads(tele.read_text())["factions"].values():
            for member in faction["crew"]:
                for recipe, n in (member["stats"].get("craftedBy") or {}).items():
                    hand[recipe] = hand.get(recipe, 0) + n * YIELD.get(recipe, 1)
        row = []
        for item, made, used in re.findall(r" ([a-z0-9-]+)=(\d+)/(\d+)", last):
            t = total.setdefault(item, [0, 0, 0])
            by_hand = max(hand.get(item, 0), int(used) - int(made))
            t[0] += by_hand
            t[1] += int(made)
            t[2] += int(used)
            if item in ("transport-belt", "fast-transport-belt"):
                row.append(f"{item} {by_hand}/{made}")
        print(f"{d.parent.name}/{d.name}: totals at {hour:.1f} h; hand/machines: {', '.join(row)}")
    if games == 0:
        print("no game with [probe-made] lines and telemetry")
        return 1
    print(f"\n{games} game(s), per game\n| Item | By hand | By machines | Used in recipes | Machine-made left for building | Hand share of all | Hand share of what is built |\n| --- | --- | --- | --- | --- | --- | --- |")
    for item, (h, m, u) in total.items():
        print(f"| {item} | {h / games:.0f} | {m / games:.0f} | {u / games:.0f} | {max(0, m - u) / games:.0f} | {share(h, h + m)} | {share(h, h + max(0, m - u))} |")
    return 0


if __name__ == "__main__":
    sys.exit(main())
