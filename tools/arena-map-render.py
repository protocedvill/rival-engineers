#!/usr/bin/env python3
"""Render the T1 arena map snapshots, video and Markdown run report."""
import argparse
import colorsys
import hashlib
import json
import subprocess
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.patheffects as effects
import matplotlib.pyplot as plt
import numpy as np
from matplotlib.collections import LineCollection, PatchCollection
from matplotlib.patches import Rectangle

GROUND = "#202a26"
INK = "#e8eee8"
MUTED = "#a0b0a7"
NEW = "#ffeea6"
BELT = "#e2b65d"
PIPE = "#73d1df"
WATER = "#274e72"
ORE = {
    "iron-ore": "#688898", "copper-ore": "#ac684c", "coal": "#46484e",
    "stone": "#a69877", "crude-oil": "#864b8b",
}
ITEM = {
    **ORE, "electricity": "#e1aa60", "research-unit": "#9caac5",
    "automation-science-pack": "#ea827b", "logistic-science-pack": "#9dcb75",
    "chemical-science-pack": "#71b9e7", "iron-plate": "#8dbacb",
    "copper-plate": "#e69b72", "steel-plate": "#b1b7cd",
}
DIR = [(0, -1), (1, 0), (0, 1), (-1, 0)]
FRAME_SECONDS = 3
FPS = 24
FFMPEG = "/usr/bin/ffmpeg"


def item_color(item):
    if item in ITEM:
        return ITEM[item]
    hue = int.from_bytes(hashlib.blake2s(item.encode(), digest_size=2).digest(), "big") / 65536
    return colorsys.hsv_to_rgb(hue, 0.39, 0.84)


def center(tile, branch=False):
    if branch and tile["kind"] == "splitter":
        return tile["x2"] + 0.5, tile["y2"] + 0.5
    return tile["x"] + 0.5, tile["y"] + 0.5


def tile_key(route, tile):
    return route["id"], tile["x"], tile["y"], tile["kind"], tile["dir"], tile.get("x2"), tile.get("y2")


def route_tiles(route):
    yield from route["tiles"]
    if "blocker" in route:
        yield route["blocker"]


def rect_key(module):
    r = module["rect"]
    return module["id"], r["x"], r["y"], r["w"], r["h"], len(module["entities"])


def camera(steps):
    points = []
    for step in steps:
        points.extend((t["x"], t["y"]) for t in step["ore"] + step["water"])
        for module in step["modules"]:
            r = module["rect"]
            points.extend([(r["x"], r["y"]), (r["x"] + r["w"], r["y"] + r["h"])])
        for route in step["routes"]:
            points.extend((t["x"], t["y"]) for t in route["occupied"])
        points.extend((p["x"], p["y"]) for p in step["poles"])
    x, y = zip(*points)
    return min(x) - 10, max(x) + 10, max(y) + 10, min(y) - 10


def tile_layer(ax, tiles, color, zorder):
    patches = [Rectangle((t["x"], t["y"]), 1, 1) for t in tiles]
    ax.add_collection(PatchCollection(patches, facecolors=color, linewidths=0, zorder=zorder))


def draw_routes(ax, routes, previous):
    solid, tunnel, arrows = [], [], []
    symbols = {"splitter": [], "pump": [], "underground": [], "stub": []}
    arrow_colors = []
    for route in routes:
        fluid = "fluid" in route
        tone = PIPE if fluid else BELT
        highlight = "#baeff8" if fluid else NEW
        tiles = route["tiles"]
        for i, (a, b) in enumerate(zip(tiles, tiles[1:])):
            ca, cb = center(a, branch=True), center(b, branch=True)
            color = highlight if any(tile_key(route, t) not in previous for t in (a, b)) else tone
            if a["kind"].endswith("ug-in") and b["kind"].endswith("ug-out"):
                tunnel.append(([ca, cb], color))
            elif abs(ca[0] - cb[0]) + abs(ca[1] - cb[1]) == 1:
                solid.append(([ca, cb], color))
                if fluid and i % 11 == 4:
                    arrows.append((*ca, cb[0] - ca[0], cb[1] - ca[1]))
                    arrow_colors.append(color)
        for i, tile in enumerate(route_tiles(route)):
            x, y = center(tile)
            dx, dy = DIR[tile["dir"]]
            color = highlight if tile_key(route, tile) not in previous else tone
            kind = tile["kind"]
            if kind == "splitter":
                x2, y2 = tile["x2"] + 0.5, tile["y2"] + 0.5
                solid.append(([(x, y), (x2, y2)], color))
                symbols["splitter"].extend([(x, y, color), (x2, y2, color)])
            elif kind == "pump":
                symbols["pump"].append((x, y, color))
                solid.append(([(x, y), (x + dx, y + dy)], color))
            if kind.endswith("ug-in") or kind.endswith("ug-out"):
                symbols["underground"].append((x, y, color))
            if len(tiles) == 1 or tile is route.get("blocker"):
                symbols["stub"].append((x, y, color))
            if not fluid and (i % 9 == 0 or kind != "belt"):
                arrows.append((x, y, dx, dy))
                arrow_colors.append(color)
        if tiles and "merge" in route:
            solid.append(([center(tiles[-1]), center(route["merge"])], tone))
    for records, style, alpha, z in [(tunnel, "dashed", 0.66, 4), (solid, "solid", 0.92, 5)]:
        if records:
            paths, colors = zip(*records)
            ax.add_collection(LineCollection(paths, colors=colors, linewidths=1, linestyles=style, alpha=alpha, zorder=z))
    for name, marker, size in [("splitter", "s", 9), ("pump", "D", 10), ("underground", "s", 5), ("stub", ".", 7)]:
        if symbols[name]:
            x, y, colors = zip(*symbols[name])
            ax.scatter(x, y, s=size, marker=marker, c=colors, linewidths=0, zorder=6)
    if arrows:
        x, y, dx, dy = np.array(arrows).T
        ax.quiver(x, y, dx, -dy, color=arrow_colors, angles="uv", scale_units="dots", scale=0.11,
                  width=0.0021, pivot="middle", zorder=7)


def draw_modules(ax, modules, previous):
    for m in modules:
        r = m["rect"]
        color = item_color(m["item"])
        fresh = rect_key(m) not in previous
        ax.add_patch(Rectangle((r["x"], r["y"]), r["w"], r["h"], facecolor=color, edgecolor=NEW if fresh else color,
                               alpha=0.76 if fresh else 0.55, linewidth=1.3 if fresh else 0.55, zorder=3))
        machines = [e for e in m["entities"] if any(part in e["name"] for part in
                    ("assembling-machine", "mining-drill", "pumpjack", "furnace", "chemical-plant", "refinery", "lab", "steam-engine", "boiler"))]
        if machines:
            ax.scatter([e["x"] for e in machines], [e["y"] for e in machines], color="#18211f",
                       s=5 if m["kind"] == "outpost" else 3, marker="s", linewidths=0, alpha=0.7, zorder=4)


def label_modules(ax, modules, previous):
    renderer = ax.figure.canvas.get_renderer()
    used = []
    offsets = [(0, 0), (0, 7), (0, -7), (0, 13), (0, -13), (21, 0), (-21, 0), (25, 12), (-25, -12),
               (0, 23), (0, -23), (44, 0), (-44, 0)]
    for m in sorted(modules, key=lambda m: (rect_key(m) in previous, -m["rect"]["w"] * m["rect"]["h"])):
        r = m["rect"]
        x, y = r["x"] + r["w"] / 2, r["y"] + r["h"] / 2
        item = {"research-unit": "labs", "electricity": "steam power"}.get(m["item"], m["item"].replace("-", " "))
        label = ax.annotate(item, (x, y), xytext=(0, 0), textcoords="offset points", ha="center", va="center",
                            color=INK, fontsize=6, zorder=9,
                            path_effects=[effects.withStroke(linewidth=2, foreground="#18211f")])
        for dx, dy in offsets:
            label.set_position((dx, dy))
            bbox = label.get_window_extent(renderer).expanded(1.07, 1.25)
            if all(not bbox.overlaps(other) for other in used):
                if dx or dy:
                    ax.annotate("", (x, y), xytext=(dx, dy), textcoords="offset points",
                                arrowprops={"arrowstyle": "-", "color": MUTED, "lw": 0.5, "shrinkA": 3}, zorder=8)
                break
        used.append(bbox)


def render(step, prior, limits, output):
    prior_modules = {rect_key(m) for m in prior["modules"]} if prior else set()
    prior_tiles = {tile_key(r, t) for r in prior["routes"] for t in route_tiles(r)} if prior else set()
    prior_poles = {(p["x"], p["y"], p["name"]) for p in prior["poles"]} if prior else set()
    counts = step["counts"]
    fig = plt.figure(figsize=(16, 9), dpi=100, facecolor="#141d1a")
    ax = fig.add_axes((0.05, 0.095, 0.765, 0.762), facecolor=GROUND)
    ax.set_xlim(limits[:2])
    ax.set_ylim(limits[2:])
    ax.set_aspect("equal", adjustable="box")
    ax.tick_params(length=0, labelsize=8, colors=MUTED)
    ax.grid(color="#91a797", linewidth=0.45, alpha=0.2)
    for spine in ax.spines.values():
        spine.set_color("#42554a")
    tile_layer(ax, step["water"], WATER, 1)
    for item, color in ORE.items():
        tile_layer(ax, [t for t in step["ore"] if t["item"] == item and t["amount"] > 0], color, 2)
        tile_layer(ax, [t for t in step["ore"] if t["item"] == item and t["amount"] == 0], "#38413c", 2)
    draw_modules(ax, step["modules"], prior_modules)
    draw_routes(ax, step["routes"], prior_tiles)
    for fresh in (False, True):
        poles = [p for p in step["poles"] if ((p["x"], p["y"], p["name"]) not in prior_poles) == fresh]
        ax.scatter([p["x"] for p in poles], [p["y"] for p in poles], s=5 if fresh else 3,
                   color=NEW if fresh else "#dee4df", linewidths=0, zorder=8)
    fig.canvas.draw()
    label_modules(ax, step["modules"], prior_modules)

    fig.text(0.05, 0.952, "Rival Engineers  /  Planning arena", color=INK, fontsize=23, weight="bold")
    event = step["event"].split(" (", 1)[0]
    fig.text(0.05, 0.902, f"Stage {step['stage']}  ·  Step {step['step']}  ·  {event}", color=MUTED, fontsize=13)
    sidebar = 0.835
    fig.text(sidebar, 0.835, "Built layout", color=INK, fontsize=14, weight="bold")
    stats = [
        ("Modules", f"{counts['modules']}  (+{counts['added']})"), ("Routes", counts["routes"]),
        ("Route tiles", counts["routeTiles"]), ("Underground pairs", counts["undergrounds"]), ("Poles", counts["poles"]),
    ]
    for i, (title, value) in enumerate(stats):
        y = 0.793 - i * 0.034
        fig.text(sidebar, y, title, color=MUTED, fontsize=10)
        fig.text(0.968, y, str(value), color=INK, fontsize=10, ha="right")
    fig.text(sidebar, 0.592, "Goals this step", color=INK, fontsize=14, weight="bold")
    fig.text(sidebar, 0.552, f"{counts['success']} built   {counts['failed']} failed   {counts['blocked']} blocked", color=MUTED, fontsize=10)
    fig.text(sidebar, 0.492, "Map key", color=INK, fontsize=14, weight="bold")
    legend = [
        (NEW, "━", "New or changed"), (BELT, "━", "Belt"), (PIPE, "━", "Pipe"), ("#b9c0bd", "┄", "Underground"),
        (BELT, "▪", "Splitter"), (PIPE, "◆", "Pump"), (INK, "•", "Power pole"), (WATER, "━", "Lake"),
        *[(c, "━", k.replace("-", " ").capitalize()) for k, c in ORE.items()],
    ]
    for i, (color, mark, label) in enumerate(legend):
        y = 0.453 - i * 0.032
        fig.text(sidebar, y, mark, color=color, fontsize=12)
        fig.text(sidebar + 0.018, y, label, color=MUTED, fontsize=10)
    fig.text(0.05, 0.040, f"Synthetic terrain · Seed {step['seed']} · Grid coordinates in tiles", color=MUTED, fontsize=9)
    fig.savefig(output, facecolor=fig.get_facecolor())
    plt.close(fig)


def write_report(path, out, summary):
    rows = summary["steps"]
    repo = Path(__file__).resolve().parents[1]

    def display(file):
        return file.relative_to(repo) if file.is_relative_to(repo) else file

    try:
        revision = subprocess.run(["git", "rev-parse", "--verify", "HEAD"], cwd=repo, capture_output=True, text=True)
        source = f" The checkout base at render time was `{revision.stdout.strip()}`." if revision.returncode == 0 else ""
    except PermissionError:
        source = ""
    recovery = ("When a growth is impossible, the runner tries D103 replacement on a candidate layout and adopts it if "
                "all its connections route. If the rebuild is unavailable or fails, it records the provider as short. "
                "A proved missing tap start also sends the affected demand to another provider. It runs a fresh design "
                "after these decisions and skips identical attempts within that stage."
                if summary.get("recovery") == "D103"
                else "It runs each goal once in emitted order. Later stages can ask for their missing pieces again.")
    report = f"""# Planning arena map

Run `npm run arena:map` from the repository root. Use `-- --seed N` to change the synthetic terrain, `-- --no-build`
to reuse a T1 build, or `-- -o path/to/report.md` to write this report elsewhere. The command uses plain Lua, Python
with Matplotlib, and ffmpeg. To re-render the existing dumps, run `python3 tools/arena-map-render.py out/arena-map`.

The video is `{display(out / 'arena-map.mp4')}`. The eight stage snapshots are held for three seconds each, with a fixed map extent.
The JSON layouts and PNGs are `step-N.json` and `step-N.png` beside the video. `summary.json` has every goal's result,
reason, and available planner metrics.

## Model

This run uses synthetic seed **{summary['seed']}** and technology and mall data from `{summary['capture']}`.{source}
It follows the arena's stage targets, stock activation and scheduled iron, coal and copper events. Each step runs the real design
and diff over the adopted physical layout and its logical graph. The tool uses dependency-layer and stock grouping from
the first stage and exposes the entire synthetic region to the planner. It adopts successful plans and growth immediately.
Failed or blocked goals contribute no planned structures. {recovery}

The depletion events clear the selected mine's synthetic deposit and remove its exhausted mines and dependent routes before
redesign. The coal event reduces the selected provider's capacity in the design context. Resource amounts are static
between events. Built lab counts, oil capacities and transport assignments come from the adopted layout. The capture's
crew handcrafting and depot withdrawals are cleared. The tool models footprints, mine sites, belts, pipes,
undergrounds, splitters and electric pole placement.
The game supplies its own goal queue and ordering, scouting, research, build time, crew jobs, construction materials,
and runtime recovery. The video measures plan adoption, with no throughput or construction simulation.

## Stage results

Counts describe the accumulated layout. Route tiles count occupied inter-module tiles. Underground pairs count
inter-module belt and pipe pairs. Pole counts include poles inside modules. A blocked goal has an unbuilt dependency
or missing synthetic site. A failed goal gives the planner's placement, route, growth or adoption reason.

| Step | Stage | Event | Built | Failed | Blocked | Modules | New modules | Routes | Route tiles | Underground pairs | Poles |
|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
"""
    for row in rows:
        keys = ("step", "stage", "event", "success", "failed", "blocked", "modules", "added", "routes", "routeTiles", "undergrounds", "poles")
        report += "| " + " | ".join(str(row[key]) for key in keys) + " |\n"
    report += "\n## Failures\n\n"
    failures = []
    for row in rows:
        for error in row["designErrors"]:
            failures.append(f"- Step {row['step']} design error. {error}")
        for goal in row["goals"]:
            if goal["status"] == "success":
                continue
            dump = (f" See `{display(Path(goal['dump']) / 'summary.txt')}`." if "dump" in goal
                    else f" See `{display(out / f'step-{row["step"]}.json')}`.")
            recovery = f" Recovery decision: {goal['recovery']}." if "recovery" in goal else ""
            failures.append(f"- Step {row['step']}, `{goal['key']}` ({goal['status']}). {goal['reason']}.{recovery}{dump}")
    report += "\n".join(failures) + "\n" if failures else "Every goal succeeded and the design reported zero errors.\n"
    report += """
## Magic numbers for the user

| Input | Value | Rationale | Setting |
|---|---|---|---|
| Seed and extent | 3333, 512 × 512 tiles | Repeatable fixture with room around the hub | Seed is a command option |
| Solid deposits | Four near and four farther ellipses, radii 11–23 tiles, centres jittered ±5 tiles | Starting-scale resources and replacement sites | Fixture in `mod/unit/arena-map.ts` |
| Ore amounts | Approximately 200–920 units per tile, richer toward the centre | Starting-scale patch totals | Fixture in `mod/unit/arena-map.ts` |
| Oil | Three fields of six wells, 100–250% yield, centres jittered ±4 tiles | Route crude and allow multiple providers | Fixture in `mod/unit/arena-map.ts` |
| Lake | 138 tiles across, ellipse y radius 28 tiles, north shore at y = 62 ± 4 | Long shore for steam power and water feeds | Fixture in `mod/unit/arena-map.ts` |
| Planner batch | 100,000 work units, no total cap | Same batch as the plan replay runner | Tool constant |
| Video | 1600 × 900, 24 fps, three seconds per stage snapshot, 10-tile camera padding | Readable map and labels | Renderer constants |
| Encoding | CRF 18 for x264, 3 Mb/s for OpenH264, quality 3 for MPEG-4 fallback | Preserve thin route lines and text | Renderer constants |
"""
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(report)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("-o", "--report", type=Path)
    args = parser.parse_args()
    out = args.directory.resolve()
    summary = json.loads((out / "summary.json").read_text())
    steps = [json.loads((out / f"step-{row['step']}.json").read_text()) for row in summary["steps"]]
    limits = camera(steps)
    prior = None
    for step in steps:
        render(step, prior, limits, out / f"step-{step['step']}.png")
        prior = step
    video = out / "arena-map.mp4"
    encoders = subprocess.run([FFMPEG, "-hide_banner", "-encoders"], capture_output=True, text=True, check=True).stdout
    available = {fields[1] for line in encoders.splitlines() if line.startswith(" V") and len(fields := line.split()) > 1}
    # Some distributions ship OpenH264 with FFmpeg in place of x264.
    if "libx264" in available:
        encoding = ["-c:v", "libx264", "-crf", "18"]
    elif "libopenh264" in available:
        encoding = ["-c:v", "libopenh264", "-b:v", "3M"]
    else:
        encoding = ["-c:v", "mpeg4", "-q:v", "3"]
    subprocess.run([
        FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
        "-framerate", f"1/{FRAME_SECONDS}", "-start_number", str(steps[0]["step"]),
        "-i", str(out / "step-%d.png"), "-t", str(FRAME_SECONDS * len(steps)),
        "-vf", f"fps={FPS}", *encoding, "-pix_fmt", "yuv420p", "-movflags", "+faststart", str(video),
    ], check=True)
    report = args.report or out / "arena-map.md"
    write_report(report, out, summary)
    print(f"Video  {video}\nReport {report}")


if __name__ == "__main__":
    main()
