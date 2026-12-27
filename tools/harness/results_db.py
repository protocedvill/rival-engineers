#!/usr/bin/env python3
"""The results database: every soak game with its build, settings, seed and results, and what the recorder wrote.

soak.py adds each game when it ends. One file for all worktrees: <main checkout>/out/results.db ($RIVAL_RESULTS_DB
overrides it). It holds nothing the run directories don't, so it can be deleted and filled again.

  results_db.py add <out/soak/run>... [--live]       add or refresh runs (--live: games still running too)
  results_db.py refresh                              new and running games of every sweep (viewer.py does this)
  results_db.py list [--name GLOB]                   one line per game and faction
  results_db.py compare A B [--metric M] [--hour H]  two runs (GLOBs) seed by seed: goal, techs, best share, and metrics
  results_db.py show M --name GLOB [--seed N]        one metric over game time
  results_db.py sql "select ..."                     anything else

Tables: `game` (one row per run, seed and faction), `sample` (game, minute, section, key, sub, value) and `source` (what
cost each game its science packs, from bottleneck.py: game, kind, role, packs). Metrics are
section.key.sub with GLOBs, summed over what matches: robots.robotBuilt.*, machines.iron-plate.working,
items.advanced-circuit.made, crew.byKind.walk. Recorder counts are totals since the start. Sections made here, from files
that old games have too: `science` (packs made and used) and `flow` (measured belt flow per second of each item into
each kind of consumer: flow.advanced-circuit.stock:roboport).
"""
import argparse
import json
import os
import re
import sqlite3
import subprocess
import sys
import time
import tomllib
from collections import defaultdict
from fnmatch import fnmatchcase
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import bottleneck  # noqa: E402
import m6_scorecard  # noqa: E402

# D75: 30 of each pack a minute, used, over 30 game-minutes, within 16 game-hours.
BAR = {"automation-science-pack": 30.0, "logistic-science-pack": 30.0, "chemical-science-pack": 30.0}
WINDOW = 30
CAP_TICKS = 16 * 216000
SCHEMA = """
create table if not exists game (
  id integer primary key, run text, seed integer, faction text, tree text, status text, commit_sha text, build_sha text,
  config text, settings text, question text, metrics text, started text, minutes real, pass integer,
  goal_min real, techs_min real, best_share real, records integer, unique (tree, run, seed, faction));
create table if not exists sample (game integer, minute real, section text, key text, sub text, value real);
create table if not exists source (game integer, kind text, role text, packs real, readings integer, detail text);
create index if not exists sample_at on sample (game, section, key, minute);
"""


def db_path():
    if os.environ.get("RIVAL_RESULTS_DB"):
        return Path(os.environ["RIVAL_RESULTS_DB"])
    common = subprocess.run(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], check=True, text=True,
                            cwd=Path(__file__).resolve().parent, stdout=subprocess.PIPE).stdout.strip()
    return Path(common).parent / "out" / "results.db"


def connect():
    path = db_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(path, timeout=60)  # several sweeps end games at once
    db.executescript(SCHEMA)
    return db


def as_list(v):
    """Lua's empty table reads as {}; a list with holes as an object."""
    return v if isinstance(v, list) else [v[k] for k in sorted(v, key=int)] if v else []


WAITS = {"full_output": "output-full", "waiting_for_space_in_destination": "output-full", "item_ingredient_shortage": "input-short", "no_ingredients": "input-short",
         "fluid_ingredient_shortage": "input-short", "missing_science_packs": "input-short", "no_minable_resources": "ore-gone", "no_fuel": "no-fuel", "no_power": "no-power", "low_power": "low-power"}


def ratios(rec, prev):
    """Percentages, and distances in tiles, worked out from a record (and, for rates, the one before it)."""
    makers = {k: v for k, v in (rec.get("machines") or {}).items() if isinstance(v, dict) and k not in ("boiler", "steam-engine", "steam-turbine")}
    why = {"working": 0, **{w: 0 for w in WAITS.values()}, "other": 0}
    for what, states in makers.items():
        total = sum(states.values())
        if total:
            yield "ratio", "working", what, 100 * states.get("working", 0) / total
        for state, n in states.items():
            why["working" if state == "working" else WAITS.get(state, "other")] += n
    if sum(why.values()):
        for state, n in why.items():
            yield "ratio", "machines", state, 100 * n / sum(why.values())
    robots = rec.get("robots") or {}
    if robots.get("robots"):
        yield "ratio", "robots-busy", "", 100 * (robots["robots"] - robots.get("available", 0)) / robots["robots"]
    if prev is None or rec["tick"] <= prev["tick"]:
        return
    seconds = (rec["tick"] - prev["tick"]) / 60
    was = prev.get("robots") or {}
    had = (robots.get("robotTicks") or 0) - (was.get("robotTicks") or 0)
    if had > 0 and "robotTicks" in was:  # else the time before the count began would be left out unseen
        yield "ratio", "robots-used", "", 100 * ((robots.get("robotBusyTicks") or 0) - (was.get("robotBusyTicks") or 0)) / had
    power, before = rec.get("power") or {}, prev.get("power") or {}
    engines = (rec.get("machines") or {}).get("steam-engine") or {}
    capacity = power.get("capacity") or 900e3 * sum(engines.values())  # records from before `capacity`
    made = [sum(v for k, v in (p.get("made") or {}).items() if k.startswith("steam-")) for p in (power, before)]
    if capacity and made[0] >= made[1]:  # a lost network takes its count with it
        yield "ratio", "power-used", "", 100 * (made[0] - made[1]) / seconds / capacity
    now, then = rec.get("travel") or {}, prev.get("travel") or {}
    grew = lambda k: (now.get(k) or 0) - (then.get(k) or 0)  # noqa: E731
    tiles = grew("tilesWalked") + grew("tilesDriven")
    jobs = [sum((m.get("stats") or {}).get("jobsDone") or 0 for m in as_list(r.get("crew") or [])) for r in (rec, prev)]
    if "tilesWalked" in now and jobs[0] > jobs[1]:
        yield "ratio", "tiles-per-job", "", tiles / (jobs[0] - jobs[1])
    if grew("paths") > 0:
        yield "ratio", "path-length", "", grew("pathTiles") / grew("paths")


def flatten(rec):
    """A record's (section, key, sub, value) rows."""
    for sec in ("items", "fluids"):
        for name, pair in (rec.get(sec) or {}).items():
            yield sec, name, "made", pair[0]
            yield sec, name, "used", pair[1]
    for sec in ("built", "deaths"):
        for name, n in (rec.get(sec) or {}).items():
            yield sec, name, "", n
    for sec in ("time", "travel"):
        for key, v in (rec.get(sec) or {}).items():
            yield sec, key, "", v
    for how, names in (rec.get("removed") or {}).items():
        for name, n in (names.items() if isinstance(names, dict) else ()):
            yield "removed", how, name, n
    for key, v in (rec.get("robots") or {}).items():
        if isinstance(v, dict):
            for name, n in v.items():
                yield "robots", key, name, n
        elif isinstance(v, (int, float)):
            yield "robots", key, "", v
    for what, by in (rec.get("machines") or {}).items():
        for status, n in by.items():
            yield "machines", what, status, n
    power = rec.get("power") or {}
    yield "power", "networks", "", power.get("networks", 0)
    if "capacity" in power:  # an older recorder did not write it
        yield "power", "capacity", "", power["capacity"]
    for key in ("made", "used"):
        for name, j in (power.get(key) or {}).items():
            yield "power", key, name, j
    crew = defaultdict(float)
    for m in as_list(rec.get("crew") or []):
        for key, v in (m.get("stats") or {}).items():
            if isinstance(v, dict):
                for name, n in v.items():
                    if isinstance(n, (int, float)):
                        crew[key, name] += n
            elif isinstance(v, (int, float)) and not isinstance(v, bool):
                crew[key, ""] += v
    for (key, sub), v in crew.items():
        yield "crew", key, sub, v
    goals = rec.get("goals") or {}
    if "stage" in goals:
        yield "goals", "stage", "", goals["stage"]
    for key in ("active", "stalled"):
        for kind, on in (goals.get(key) or {}).items() if isinstance(goals.get(key), dict) else ():
            yield "goals", key, kind, int(bool(on))
    yield "crew", "dead", "", sum(1 for m in as_list(rec.get("crew") or []) if m.get("dead"))
    pending = defaultdict(int)
    for sp in as_list(goals.get("specs") or []):
        pending["pending", sp.get("kind", "?")] += 1
        if sp.get("held"):
            pending["held", re.sub(r".*\(((?:P|B|D)\d+)\)$", r"\1", sp["held"])] += 1
        if sp.get("robots"):
            pending["robots", "held" if sp.get("held") else "free"] += 1
    for (key, sub), n in pending.items():
        yield "goals", key, sub, n


def graph_flows(path):
    """Measured flow of each item to each kind of consumer in one exported graph."""
    g = json.loads(path.read_text())["logical"]
    nodes = {n["id"]: n for n in g["nodes"]}
    out = defaultdict(float)
    for e in g["edges"]:
        to = e.get("to")
        to = nodes.get(to["node"] if isinstance(to, dict) else to)
        if to is None or not e.get("measuredRate"):
            continue
        role = to.get("role", "?").split(">")[-1]
        out[e["item"], to["item"] if role.startswith("labs") and to.get("item") else re.sub(r"[~*].*$", "", role)] += e["measuredRate"]
    return [("flow", item, to, v) for (item, to), v in out.items()]


def tick_of(path):
    return int(re.findall(r"\d+", path.stem)[-1])


def run_config(run_dir, manifest):
    if manifest.get("config"):
        return manifest["config"]
    if (run_dir / "scorecard.json").exists():
        return json.loads((run_dir / "scorecard.json").read_text()).get("config") or {}
    argv = manifest.get("invocation") or []
    for i, a in enumerate(argv[:-1]):
        toml = run_dir.parents[2] / argv[i + 1]
        if a in ("-c", "--config") and toml.exists():
            return tomllib.loads(toml.read_text())
    return {}


def add(run_dir, seeds=None, live=False, db=None):
    """Adds or replaces the run's games. Returns how many game rows it wrote."""
    run_dir = Path(run_dir).resolve()
    tree = run_dir.parents[2]
    manifest = json.loads((run_dir / "run.json").read_text())
    cfg = run_config(run_dir, manifest)
    measure = cfg.get("measure") or {}
    own = db is None
    db = db or connect()
    added = 0
    for seed, info in manifest["seeds"].items():
        if seeds is not None and int(seed) not in [int(s) for s in seeds]:
            continue
        status = info.get("status", "?")
        data = run_dir / f"seed-{seed}"
        if status in ("pending", "running"):
            if not live or status == "pending":
                continue
            data = tree / ".factorio-test" / "soak" / run_dir.name / f"seed-{seed}" / "data" / "script-output" / "rival-engineers"
        try:
            scored = m6_scorecard.seed_result(data, BAR, WINDOW, CAP_TICKS)
            tele = json.loads((data / "telemetry.json").read_text()) if scored else None
        except ValueError:  # a running game was writing the file: the next refresh reads it
            continue
        if scored is None:
            continue
        try:
            traced = {t["faction"]: t["sources"] for t in bottleneck.analyse(data)}
        except (ArithmeticError, AttributeError, LookupError, TypeError, ValueError) as e:
            print(f"  WARNING: {run_dir.name} seed {seed}: bottlenecks not traced: {e!r}", flush=True)
            traced = {}
        for faction, f in scored["factions"].items():
            rows = []
            records = bad = odd = 0
            prev = None
            rec_file = data / "record" / f"{faction}.jsonl"
            if rec_file.exists():
                for line in rec_file.read_text().splitlines():
                    try:
                        rec = json.loads(line)
                    except ValueError:
                        bad += 1
                        continue
                    records += 1
                    flat = list(flatten(rec)) + list(ratios(rec, prev))
                    prev = rec
                    odd += sum(1 for r in flat if not isinstance(r[3], (int, float)))
                    rows += [(rec["tick"] / 3600, *r) for r in flat if isinstance(r[3], (int, float))]
            if bad > (1 if status == "running" else 0):  # a running game may be writing its last line
                print(f"  WARNING: {run_dir.name} seed {seed} faction {faction}: {bad} unreadable record line(s) left out", flush=True)
            if odd:
                print(f"  WARNING: {run_dir.name} seed {seed} faction {faction}: {odd} value(s) that are not numbers left out", flush=True)
            samples = as_list((((tele["factions"][faction].get("factory") or {}).get("science") or {}).get("samples")) or [])
            for s in samples[::10]:
                for key in ("made", "used"):
                    rows += [(s["tick"] / 3600, "science", pack, key, n) for pack, n in (s.get(key) or {}).items()]
            for g in sorted((data / "graphs" / faction).glob("*.json"), key=tick_of):
                try:
                    rows += [(tick_of(g) / 3600, *r) for r in graph_flows(g)]
                except (ValueError, KeyError, TypeError):
                    continue
            with db:
                old = db.execute("select id from game where tree=? and run=? and seed=? and faction=?", (tree.name, run_dir.name, int(seed), faction)).fetchone()
                if old:
                    db.execute("delete from sample where game=?", old)
                    db.execute("delete from source where game=?", old)
                    db.execute("delete from game where id=?", old)
                gid = db.execute(
                    "insert into game (run, seed, faction, tree, status, commit_sha, build_sha, config, settings, question, metrics, started, minutes,"
                    " pass, goal_min, techs_min, best_share, records) values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (run_dir.name, int(seed), faction, tree.name, status, manifest["repo"]["commit"], manifest["build"]["sha256"],
                     (cfg.get("run") or {}).get("config_stem"), json.dumps(cfg.get("mod") or {}, sort_keys=True), measure.get("question"),
                     ",".join(measure.get("metrics") or []), info.get("startedAt"), round(scored["tick"] / 3600, 1), int(f["pass"]),
                     f["sustained_minutes"], f["research_minutes"], f["best_window"], records)).lastrowid
                db.executemany("insert into source values (?,?,?,?,?,?)", [
                    (gid, kind, role, s["packs"], len(s["times"]), s["worst"][2]) for (kind, role), s in traced.get(faction, {}).items()])
                db.executemany("insert into sample values (?,?,?,?,?,?)", [(gid, *r) for r in rows])
            added += 1
    if own:
        db.close()
    return added


def refresh(max_age=900):
    """Every sweep of every worktree: games that ended since, and the running ones as they stand (a game whose telemetry is
    older than `max_age` seconds no longer runs). Returns the number of games read."""
    trees = subprocess.run(["git", "worktree", "list", "--porcelain"], check=True, text=True, cwd=Path(__file__).resolve().parent, stdout=subprocess.PIPE).stdout
    db = connect()
    count = 0
    for line in trees.splitlines():
        if not line.startswith("worktree "):
            continue
        tree = Path(line.split(" ", 1)[1])
        for manifest in sorted(tree.glob("out/soak/*/run.json")):
            run = manifest.parent
            try:
                seeds = json.loads(manifest.read_text())["seeds"]
            except (OSError, ValueError, KeyError):
                continue
            known = dict(db.execute("select seed, status from game where tree=? and run=?", (tree.name, run.name)))
            if not known and time.time() - manifest.stat().st_mtime > 86400:
                continue  # sweeps from before the database: `add` them by hand
            # A sweep started from older code stores its games without the newer rows when they end: read those again.
            old = {s for (s,) in db.execute("select seed from game where tree=? and run=? and records > 2 and not exists (select 1 from sample where game=game.id and section='crew' and key='dead')", (tree.name, run.name))}
            due = []
            for seed, info in seeds.items():
                if info.get("status") == "running":
                    tele = tree / ".factorio-test" / "soak" / run.name / f"seed-{seed}" / "data" / "script-output" / "rival-engineers" / "telemetry.json"
                    if tele.exists() and time.time() - tele.stat().st_mtime < max_age:
                        due.append(int(seed))
                    elif known.get(int(seed)) == "running":
                        with db:
                            db.execute("update game set status='stopped' where tree=? and run=? and seed=?", (tree.name, run.name, int(seed)))
                elif info.get("status") != "pending" and (known.get(int(seed)) != info.get("status") or int(seed) in old):
                    due.append(int(seed))
            if due:
                try:
                    count += add(run, due, live=True, db=db)
                except (OSError, LookupError, TypeError, ValueError) as e:
                    print(f"  WARNING: {run}: {e!r}", flush=True)
    db.close()
    return count


def games(db, name, seed=None):
    rows = db.execute("select id, run, seed, faction, status, minutes, pass, goal_min, techs_min, best_share, records from game order by run, seed, faction").fetchall()
    return [r for r in rows if fnmatchcase(r[1], name) and (seed is None or r[2] == seed)]


def series(db, gid, metric):
    """[(minute, value)]: the metric's matching rows summed at each minute."""
    sec, key, sub = (metric.split(".", 2) + ["*", "*"])[:3]
    out = defaultdict(float)
    for minute, value in db.execute("select minute, value from sample where game=? and section=? and key glob ? and sub glob ?", (gid, sec, key, sub)):
        out[minute] += value
    return sorted(out.items())


def at_hour(points, hour):
    before = [v for m, v in points if hour is None or m <= hour * 60 + 1]
    return before[-1] if before else None


def show(v):
    return "—" if v is None else f"{v:,.2f}".rstrip("0").rstrip(".") if isinstance(v, float) else str(v)


def table(head, rows):
    cells = [head] + [[show(c) for c in r] for r in rows]
    width = [max(len(r[i]) for r in cells) for i in range(len(head))]
    for r in cells:
        print("  ".join(c.ljust(w) for c, w in zip(r, width)).rstrip())


def compare(db, a, b, metrics, hour):
    """Seed by seed; `hour` cuts both games at the same game time, which counts of finished games need."""
    sides = [{(g[2], g[3]): g for g in games(db, n)} for n in (a, b)]
    both = sorted(set(sides[0]) & set(sides[1]))
    head = ["seed", "faction"] + [f"{m} {s}" for m in ["pass", "goal", "techs", "best"] + metrics for s in ("A", "B")]
    rows = []
    for k in both:
        row = [k[0], k[1]]
        for i in (6, 7, 8, 9):
            row += [sides[0][k][i], sides[1][k][i]]
        for m in metrics:
            row += [at_hour(series(db, s[k][0], m), hour) for s in sides]
        rows.append(row)
    print(f"A = {a}, B = {b}: {len(both)} game(s) in both" + (f"; metrics at {hour:g} h" if hour else "; metrics at each game's end"))
    table(head, rows)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("add")
    p.add_argument("runs", nargs="+")
    p.add_argument("--live", action="store_true")
    sub.add_parser("refresh")
    p = sub.add_parser("list")
    p.add_argument("--name", default="*")
    p = sub.add_parser("compare")
    p.add_argument("a")
    p.add_argument("b")
    p.add_argument("--metric", action="append", default=[])
    p.add_argument("--hour", type=float)
    p = sub.add_parser("show")
    p.add_argument("metric")
    p.add_argument("--name", default="*")
    p.add_argument("--seed", type=int)
    p = sub.add_parser("sql")
    p.add_argument("query")
    args = ap.parse_args()
    if args.cmd == "refresh":
        print(f"{refresh()} game(s) read")
        return
    db = connect()
    if args.cmd == "add":
        for run in args.runs:
            if (Path(run) / "run.json").exists():
                print(f"{run}: {add(run, live=args.live, db=db)} game(s)")
    elif args.cmd == "list":
        table(["run", "seed", "faction", "status", "minutes", "pass", "goal", "techs", "best", "records"], [g[1:] for g in games(db, args.name)])
    elif args.cmd == "compare":
        compare(db, args.a, args.b, args.metric, args.hour)
    elif args.cmd == "show":
        for g in games(db, args.name, args.seed):
            print(f"{g[1]} seed {g[2]} faction {g[3]}: " + " ".join(f"{m / 60:.1f}h:{show(float(v))}" for m, v in series(db, g[0], args.metric)))
    else:
        cur = db.execute(args.query)
        table([c[0] for c in cur.description or []], cur.fetchall())


if __name__ == "__main__":
    main()
