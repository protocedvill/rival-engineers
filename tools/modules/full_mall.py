"""Builds data/modules/mall-full.json: the P135 mall (user, in-session 2026-12-28).

The gear and circuit works at the bottom are mall-polse's. The two-belt trunk above it (west belt: gears and circuits,
east belt: iron) is laid out again: two belt machines come first on the trunk, each hands belts on to the machine
behind it, and fast undergrounds, fast splitters and fast inserters join.

    python3 tools/modules/full_mall.py
"""
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
UP = 4  # one more pair of machines than mall-polse
WORKS = 28  # mall-polse's rows from here down are the gear and circuit works
N, E, S, W = 0, 4, 8, 12

# (west, east) from the start of the trunk: recipe, takes from the west belt, takes iron, hand-over from the machine
# "before" (nearer the start) or "after" it.
SLOTS = [
    (("transport-belt", True, True, None), ("transport-belt", True, True, None)),
    (("underground-belt", False, True, "before"), ("splitter", True, True, "before")),
    (("fast-underground-belt", True, False, "before"), ("fast-splitter", True, False, "before")),
    (("fast-inserter", True, True, "after"), ("assembling-machine-1", True, True, None)),
    (("inserter", True, True, None), ("electric-mining-drill", True, True, None)),
    (("long-handed-inserter", True, True, "before"), ("pipe", False, True, None)),
    (("iron-chest", False, True, None), ("pipe-to-ground", False, True, "before")),
    (("burner-inserter", True, True, None), ("iron-gear-wheel", False, True, None)),
]


def main() -> None:
    old = json.loads((ROOT / "data/modules/mall-polse.json").read_text())
    ents = [{**e, "y": e["y"] + UP} for e in old["entities"] if e["y"] >= WORKS]
    ports = [{**p, "pos": {"x": p["pos"]["x"], "y": p["pos"]["y"] + UP}} for p in old["ports"] if p["kind"] == "belt-in"]

    def add(name, x, y, d=None, **more):
        ents.append({"name": name, "x": x + 0.5, "y": y + 0.5, **({} if d is None else {"dir": d}), **more})

    for y in range(1, WORKS + UP):
        add("transport-belt", 6, y, N)
        add("transport-belt", 7, y, N)
    # The gear machines get a second iron inserter each: with one, a machine made 0.4 gears/s of the 1/s it can.
    add("transport-belt", 0, 33, N)
    for y in (33, 37, 40):
        add("inserter", 1, y, W)
    seen = {}
    for k, pair in enumerate(SLOTS):
        c = WORKS + UP - 3 - 4 * k
        for west, (recipe, mixed, iron, chain) in zip((True, False), pair):
            mid, near, out, chest = (3, 5, 1, 0) if west else (10, 8, 12, 13)
            add("assembling-machine-1", mid, c, recipe=recipe)
            # An inserter faces the belt it takes from; the belt beside it is one tile away, the other two.
            side = E if west else W
            if mixed:
                add("inserter" if west else "long-handed-inserter", near, c if west else c + 1, side)
            if iron:
                add("long-handed-inserter" if west else "inserter", near, c + 1 if west else c, side)
            add("inserter", out, c, side)
            add("iron-chest", chest, c)
            seen[recipe] = seen.get(recipe, 0) + 1
            pid = f"chest-{recipe}" + (f"-{seen[recipe]}" if seen[recipe] > 1 else "")
            ports.append({"id": pid, "kind": "chest-out", "pos": {"x": chest + 0.5, "y": c + 0.5}, "dir": 0, "item": recipe})
            if chain == "before":
                add("inserter", 4 if west else 9, c + 2, S)
            elif chain == "after":
                add("inserter", 4 if west else 9, c - 2, N)
        for x in (3, 10):
            add("small-electric-pole", x, c + 2)
    ports.insert(2, {"id": "power", "kind": "power", "pos": {"x": 3.5, "y": 3.5}, "dir": 0})
    taken = {}
    for e in ents:
        n = 3 if e["name"] == "assembling-machine-1" else 1
        w = 2 if e["name"] == "splitter" else n
        for i in range(w):
            for j in range(n):
                t = (int(e["x"] - w / 2 + i), int(e["y"] - n / 2 + j))
                assert t not in taken, (t, e, taken[t])
                assert 0 <= t[0] < 18 and 0 <= t[1] < 40 + UP, (t, e)
                taken[t] = e
    out = {
        "id": "mall-full",
        "provenance": 'Rival Engineers, on the gear and circuit works of "Mall (Early game)" by Pølse mølsen (see mall-polse)',
        "description": "The mall: two belt machines first on the trunk, then everything the crew builds with that iron and copper make",
        "footprint": {"w": 18, "h": 40 + UP},
        "entities": ents,
        "ports": ports,
        "rotatable": True,
        "mirrorable": True,
        "notes": ["written by tools/modules/full_mall.py"],
    }
    (ROOT / "data/modules/mall-full.json").write_text(json.dumps(out, indent=1, ensure_ascii=False) + "\n")
    print(len(ents), "entities,", len(ports), "ports")


if __name__ == "__main__":
    main()
