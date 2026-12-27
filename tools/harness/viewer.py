#!/usr/bin/env python3
"""A web page over the results database, for development only: python3 tools/harness/viewer.py, then open the address it prints.

It listens on this computer only and opens the database read-only. Every --refresh minutes (default 10; 0: never) it runs
`results_db.py refresh`, so running games show up and grow. The page is viewer.html next to this file.
"""
import argparse
import json
import sqlite3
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
SAMPLED = ("science", "flow")  # sections every game has; the others need the recorder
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
    games = [dict(zip(GAME, row)) | {"top": top.get(row[0])} for row in db.execute(f"select {', '.join(GAME)} from game order by started desc")]
    return {"games": games, **state}


def api_metrics(db, query):
    """Every section.key.sub these games recorded."""
    out = set()
    for g in ids(query):
        out |= {".".join(r).rstrip(".") for r in db.execute("select distinct section, key, sub from sample where game=?", (g,))}
    return {"metrics": sorted(out)}


def api_series(db, query):
    metric = query["metric"][0]
    out = {g: results_db.series(db, g, metric) for g in ids(query)}
    section, key, sub = (metric.split(".", 2) + ["*", "*"])[:3]
    if section not in SAMPLED and db.execute("select 1 from sample where section=? and key glob ? and sub glob ? limit 1", (section, key, sub)).fetchone():
        # The recorder leaves zeros out: a record without the value says 0 (a value no game ever had is a typing error).
        for g in out:
            have = dict(out[g])
            records = {m for (m,) in db.execute("select distinct minute from sample where game=? and section='machines'", (g,))}  # every record has machines
            out[g] = [(m, have.get(m, 0)) for m in sorted(records | set(have))]
    return {"series": out}


def api_sources(db, query):
    """Bottlenecks of the given games, or of every game when none is given by id but by run names."""
    wanted = [int(i) for i in query.get("games", [""])[0].split(",") if i]
    out = defaultdict(list)
    for start in range(0, len(wanted), 500):
        part = wanted[start:start + 500]
        for game, *rest in db.execute(f"select game, kind, role, packs, readings, detail from source where game in ({','.join('?' * len(part))}) order by packs desc", part):
            out[game].append(dict(zip(("kind", "role", "packs", "readings", "detail"), rest)))
    return {"sources": out}


API = {"/api/games": api_games, "/api/metrics": api_metrics, "/api/series": api_series, "/api/sources": api_sources}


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
