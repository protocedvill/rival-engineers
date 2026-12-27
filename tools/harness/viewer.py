#!/usr/bin/env python3
"""A web page over the results database, for development only: python3 tools/harness/viewer.py, then open the address it prints.

It listens on this computer only and opens the database read-only. Every --refresh minutes (default 10; 0: never) it runs
`results_db.py refresh`, so running games show up and grow. The page is viewer.html next to this file.
"""
import argparse
import json
import sqlite3
import statistics
import subprocess
import sys
import threading
import time
from collections import defaultdict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import results_db  # noqa: E402

GAME = ("id", "run", "seed", "faction", "tree", "status", "commit_sha", "config", "question", "started", "minutes", "pass", "goal_min",
        "techs_min", "best_share", "records")
SAMPLED = ("science", "flow", "ratio")  # a missing value here is no zero; in the recorder's own sections it is
LATER = ("time", "removed", "travel")  # sections the first recorders did not have
MAX_GAMES = 8  # the page draws no more lines than it has distinct colours
state = {"refreshed": None, "refreshing": False, "problem": None}


def database():
    return sqlite3.connect(f"file:{results_db.db_path()}?mode=ro", uri=True, timeout=30)


def ids(query):
    return [int(i) for i in query.get("games", [""])[0].split(",") if i][:MAX_GAMES]


def api_games(db, _):
    top = {}
    for game, kind, role, packs, total in db.execute(
            "select game, kind, role, packs, sum(packs) over (partition by game) from source order by packs"):
        top[game] = {"kind": kind, "role": role, "share": packs / total if total else 0}
    has = {s: {g for (g,) in db.execute("select id from game where exists (select 1 from sample where game=game.id and section=?)", (s,))} for s in ("time", "travel")}
    has["robotTicks"] = {g for (g,) in db.execute("select id from game where exists (select 1 from sample where game=game.id and section='robots' and key='robotTicks')")}
    games = [dict(zip(GAME, row)) | {"top": top.get(row[0]), "has": [s for s in has if row[0] in has[s]]} for row in db.execute(f"select {', '.join(GAME)} from game order by started desc")]
    return {"games": games, **state}


def api_metrics(db, query):
    """Every section.key.sub these games recorded."""
    out = set()
    for g in ids(query):
        out |= {".".join(r).rstrip(".") for r in db.execute("select distinct section, key, sub from sample where game=?", (g,))}
    return {"metrics": sorted(out)}


def points(db, game, metric):
    """One game's [(minute, value)]. `a / b`: a in percent of b."""
    if " / " in metric:
        a, b = metric.split(" / ", 1)
        below = dict(points(db, game, b))
        return [(m, 100 * v / below[m]) for m, v in points(db, game, a) if below.get(m)]
    out = results_db.series(db, game, metric)
    section, key, sub = (metric.split(".", 2) + ["*", "*"])[:3]
    if section in SAMPLED or (not out and (section, key) == ("power", "capacity")):  # an older recorder did not write the capacity
        return out
    # The recorder leaves zeros out: a record without the value says 0, if its recorder had the section (a value no game
    # ever had is a typing error).
    have = dict(out)
    records = {m for (m,) in db.execute("select distinct minute from sample where game=? and section=?", (game, "travel" if section == "travel" else "time" if section in LATER else "machines"))}  # each is in every record of a recorder that has it
    if not out and not (records and known(db, section, key, sub)):
        return out
    return [(m, have.get(m, 0)) for m in sorted(records | set(have))]


seen = {}


def known(db, section, key, sub):
    """Whether any game recorded the value. Looks through all samples, so the answer is kept (a "no" for a minute)."""
    at = (str(results_db.db_path()), section, key, sub)
    if at not in seen or (not seen[at][0] and time.time() - seen[at][1] > 60):
        seen[at] = (db.execute("select 1 from sample where section=? and key glob ? and sub glob ? limit 1", at[1:]).fetchone() is not None, time.time())
    return seen[at][0]


def per_minute(pts):
    """A total's growth a minute, over the 30 minutes before (from the first point on)."""
    out, first = [], 0
    for i, (m, v) in enumerate(pts):
        while m - pts[first][0] > 31:
            first += 1
        if first < i and m > pts[first][0]:
            out.append((m, (v - pts[first][1]) / (m - pts[first][0])))
    return out


cache = {}  # (database, game, metric): its points; a refreshed game gets a new id


def series(db, game, metric):
    """`points`; a metric that ends in ~ is a total to be shown per minute."""
    at = (str(results_db.db_path()), game, metric)
    if at not in cache:
        if len(cache) > 20000:
            cache.clear()
        cache[at] = per_minute(points(db, game, metric[:-1])) if metric.endswith("~") else points(db, game, metric)
    return cache[at]


def api_series(db, query):
    return {"series": {g: series(db, g, query["metric"][0]) for g in ids(query)}}


def group(db, query):
    """The games an average is made of: without the compared ones and the short tests of the tools."""
    name, runs, own = query["group"][0], query.get("runs", [""])[0].replace(",", " ").split(), set(ids(query))
    rows = db.execute("select id, run, status, pass, seed from game where run not glob 'rtest*' order by started desc, id desc").fetchall()
    rows = [r for r in rows if r[0] not in own and (not runs or any(r[1].startswith(p) for p in runs))]
    if query.get("seed"):
        rows = [r for r in rows if r[4] == int(query["seed"][0])]
    if name == "last20":
        rows = rows[:20]
    elif name in ("passed", "missed"):
        rows = [r for r in rows if r[2] not in ("running", "stopped") and bool(r[3]) == (name == "passed")]
    elif name != "all":
        raise ValueError(f"no group {name}")
    return [r[0] for r in rows]


def api_average(db, query):
    """Per metric, every 10 game minutes: [minute, mean, games, lower quartile, upper quartile]."""
    games = group(db, query)
    out = {}
    for metric in query.get("metric", []):
        at = defaultdict(list)
        for g in games:
            for m, v in {int(m / 10 + 0.5) * 10: v for m, v in series(db, g, metric)}.items():
                at[m].append(v)
        rows = []
        for m in sorted(at):
            vs = sorted(at[m])
            q = statistics.quantiles(vs, n=4, method="inclusive") if len(vs) > 1 else [vs[0]] * 3
            rows.append([m, statistics.fmean(vs), len(vs), q[0], q[2]])
        out[metric] = rows
    return {"average": out, "games": len(games)}


def api_sources(db, query):
    """Bottlenecks of the given games, or of every game when none is given by id but by run names."""
    wanted = [int(i) for i in query.get("games", [""])[0].split(",") if i]
    out = defaultdict(list)
    for start in range(0, len(wanted), 500):
        part = wanted[start:start + 500]
        for game, *rest in db.execute(f"select game, kind, role, packs, readings, detail from source where game in ({','.join('?' * len(part))}) order by packs desc", part):
            out[game].append(dict(zip(("kind", "role", "packs", "readings", "detail"), rest)))
    return {"sources": out}


API = {"/api/games": api_games, "/api/metrics": api_metrics, "/api/series": api_series, "/api/sources": api_sources, "/api/average": api_average}


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        url = urlsplit(self.path)
        # Another site's page may not read this one through a name that points here.
        if self.headers.get("Host", "").rsplit(":", 1)[0] not in ("127.0.0.1", "localhost"):
            return self.reply(403, "text/plain", b"only by 127.0.0.1 or localhost")
        if url.path == "/":
            return self.reply(200, "text/html; charset=utf-8", (HERE / "viewer.html").read_bytes())
        if url.path not in API:
            return self.reply(404, "text/plain", b"not found")
        db = database()
        try:
            body, code = API[url.path](db, parse_qs(url.query)), 200
        except (KeyError, ValueError, sqlite3.Error) as e:
            body, code = {"error": repr(e)}, 400
        finally:
            db.close()
        self.reply(code, "application/json", json.dumps(body).encode())

    def reply(self, code, kind, body):
        self.send_response(code)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


def keep_fresh(minutes):
    while True:
        state["refreshing"] = True
        # A process of its own: reading the graphs would slow the page down.
        r = subprocess.run(["nice", sys.executable, str(HERE / "results_db.py"), "refresh"], capture_output=True, text=True)
        state.update(refreshing=False, refreshed=time.time() if r.returncode == 0 else state["refreshed"],
                     problem=None if r.returncode == 0 else r.stderr.strip().splitlines()[-1:] or ["failed"])
        time.sleep(minutes * 60)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--port", type=int, default=8770)
    ap.add_argument("--refresh", type=float, default=10, metavar="MIN")
    args = ap.parse_args()
    results_db.connect().close()  # makes the tables if the database is new
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    if args.refresh > 0:
        threading.Thread(target=keep_fresh, args=(args.refresh,), daemon=True).start()
    print(f"http://127.0.0.1:{args.port}/", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
