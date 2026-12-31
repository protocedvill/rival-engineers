#!/usr/bin/env python3
"""Tests of the soak harness's recorder check, sweep questions and results database: npm run test:harness"""
import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import bottleneck  # noqa: E402
import results_db  # noqa: E402
import soak  # noqa: E402
import viewer  # noqa: E402


def record(tick, **changes):
    rec = {"v": 1, "tick": tick, "faction": "1", **{s: {} for s in soak.recorder_sections()}, **changes}
    return json.dumps({k: v for k, v in rec.items() if v is not None}) + "\n"


class Recorder(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name) / "record"
        self.addCleanup(self.tmp.cleanup)

    def write(self, text, name="1"):
        self.dir.mkdir(exist_ok=True)
        with open(self.dir / f"{name}.jsonl", "a") as f:
            f.write(text)

    def test_silent(self):
        c = soak.RecorderCheck(True, self.dir, 1)
        self.assertIsNone(c.poll(72000, 0))
        self.assertIn("silent", c.poll(93600, 0))
        self.assertIsNone(soak.RecorderCheck(False, self.dir, 1).poll(93600, 0))

    def test_one_of_two_factions_silent(self):
        self.write(record(36000))
        self.assertIsNone(soak.RecorderCheck(True, self.dir, 1).poll(93600, 0))
        self.assertIn("1 of 2", soak.RecorderCheck(True, self.dir, 2).poll(93600, 0))

    def test_missing_section_and_error(self):
        self.write(record(36000, power=None))
        self.assertIn("no power", soak.RecorderCheck(True, self.dir, 1).poll(39600, 0))
        self.write(record(36000, errors={"robots": "boom"}), "2")
        self.assertIn("boom", soak.RecorderCheck(True, self.dir, 1).check((self.dir / "2.jsonl").read_text()))

    def test_late_error_is_reported_not_fatal(self):
        c = soak.RecorderCheck(True, self.dir, 1)
        self.write(record(36000))
        self.assertIsNone(c.poll(39600, 0))
        self.write(record(720000, crew=None))
        self.assertIsNone(c.poll(723600, 0))
        self.assertEqual((c.lines, len(c.late)), (2, 1))

    def test_silent_later(self):
        c = soak.RecorderCheck(True, self.dir, 1)
        self.write("".join(record(36000 * i) for i in range(1, 5)))
        self.assertIsNone(c.poll(150000, 0))
        self.assertIsNone(c.gaps(190000, 0))
        self.assertIn("4 records of at least 9", c.gaps(360000, 0))

    def test_half_written_line_waits(self):
        c = soak.RecorderCheck(True, self.dir, 1)
        line = record(36000)
        self.write(line[:40])
        self.assertIsNone(c.poll(39600, 0))
        self.write(line[40:])
        self.assertIsNone(c.poll(39600, 0))
        self.assertEqual(c.lines, 1)

    def test_resumed_save_counts_from_its_start(self):
        self.assertIsNone(soak.RecorderCheck(True, self.dir, 1).poll(2000000, 1990000))
        self.assertIn("silent", soak.RecorderCheck(True, self.dir, 1).poll(2093600, 2000000))


class Measure(unittest.TestCase):
    def test_question(self):
        cfg = {"run": {}, "measure": {}}
        self.assertIsNone(soak.check_measure(cfg, 1))
        self.assertIn("--question", soak.check_measure(cfg, 3))
        cfg["measure"] = {"question": "?", "metrics": ["goal", "robots.robotBuilt"]}
        self.assertIsNone(soak.check_measure(cfg, 20))
        cfg["run"]["recorder"] = False
        self.assertIn("recorder is off", soak.check_measure(cfg, 20))
        cfg["measure"]["metrics"] = ["nonsense.x"]
        self.assertIn("not recorded", soak.check_measure(cfg, 20))


class Database(unittest.TestCase):
    def test_round_trip(self):
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["RIVAL_RESULTS_DB"] = f"{tmp}/r.db"
            run = Path(tmp) / "tree" / "out" / "soak" / "arm"
            seed = run / "seed-7"
            (seed / "record").mkdir(parents=True)
            (seed / "graphs" / "1").mkdir(parents=True)
            packs = {p: 0 for p in results_db.BAR}
            samples = [{"tick": 3600 * i, "made": packs, "used": {p: 31 * i for p in packs}} for i in range(40)]
            (seed / "telemetry.json").write_text(json.dumps({"tick": 144000, "factions": {"1": {
                "brain": {"milestones": {"research-goal-done": 90000}}, "factory": {"science": {"samples": samples}}}}}))
            (seed / "record" / "1.jsonl").write_text(
                record(36000, items={"iron-plate": [5, 2]}, crew=[{"stats": {"ticks": 9, "byKind": {"walk": 4}}}, {"stats": {"ticks": 1, "byKind": {"walk": 1}}}])
                + record(72000, items={"iron-plate": [50, 20]}, robots={"robotBuilt": {"pipe": 3, "lab": 1}, "robots": 2}))
            (seed / "graphs" / "1" / "t36000.json").write_text(json.dumps({"logical": {
                "nodes": [module("a", "steel-plate", 2, 1, working=1), {**module("b", "roboport", 1, 1, working=1), "role": "electric-engine-unit>stock:roboport~2"}],
                "edges": [{"id": "e", "kind": "belt", "plannedRate": 1, "from": "a", "to": "b", "item": "steel-plate", "measuredRate": 1.5}]}}))
            (run / "run.json").write_text(json.dumps({"config": {"run": {"config_stem": "m7"}, "mod": {"x": True}, "measure": {"question": "?", "metrics": ["goal"]}},
                "repo": {"commit": "c"}, "build": {"sha256": "b"}, "seeds": {"7": {"status": "passed"}, "8": {"status": "pending"}}}))
            for _ in range(2):  # adding again replaces
                self.assertEqual(results_db.add(run), 1)
            db = results_db.connect()
            [g] = results_db.games(db, "ar*")
            self.assertEqual((g[2], g[6], g[7], g[8], g[10]), (7, 1, 30.0, 25.0, 2))
            self.assertEqual(results_db.series(db, g[0], "items.iron-plate.made"), [(10.0, 5.0), (20.0, 50.0)])
            self.assertEqual(results_db.at_hour(results_db.series(db, g[0], "items.iron-plate.made"), 0.2), 5)
            self.assertEqual(results_db.series(db, g[0], "robots.robotBuilt"), [(20.0, 4.0)])
            self.assertEqual(results_db.series(db, g[0], "crew.byKind.walk"), [(10.0, 5.0)])
            self.assertEqual(results_db.series(db, g[0], "flow.steel-plate.stock:roboport"), [(10.0, 1.5)])
            db.close()


def module(nid, item, cap, made, inputs=(), missing=None, kind="module", **states):
    out = lambda v: [{"item": item, "perSecond": v, "kind": "item"}]  # noqa: E731
    known = {k: states.pop(k) for k in ("lifecycle", "builtTick", "goal") if k in states}
    return {"id": nid, "role": nid, "item": item, "kind": kind, "lifecycle": "built", "createdTick": 0, "builtTick": 1, **known,
            "capacity": {"inputs": [{"item": i, "perSecond": v} for i, v in inputs], "outputs": out(cap)},
            "measured": {"outputs": out(made), "states": states, "missing": missing or {}}}


def belt(a, b, item, planned, measured, port=None):
    return {"id": f"{a}>{b}:{item}", "kind": "belt", "item": item, "from": a, "to": b, "toPort": port or item, "plannedRate": planned, "measuredRate": measured}


class Ratios(unittest.TestCase):
    def test_ratios(self):
        crew = lambda jobs: [{"stats": {"jobsDone": jobs}}]  # noqa: E731
        a = {"tick": 0, "robots": {"robotTicks": 1000, "robotBusyTicks": 900}, "machines": {}, "power": {"made": {"steam-engine": 0}}, "crew": crew(10), "travel": {"tilesWalked": 100, "paths": 1, "pathTiles": 5}}
        b = {"tick": 36000, "robots": {"robots": 10, "available": 4, "robotTicks": 5000, "robotBusyTicks": 1900}, "power": {"made": {"steam-engine": 600 * 450e3, "solar-panel": 1e12}}, "crew": crew(30),
             "machines": {"lab": {"working": 1, "missing_science_packs": 3}, "iron-plate": {"working": 3, "full_output": 1}, "steam-engine": {"working": 1}, "boiler": {"working": 9}},
             "travel": {"tilesWalked": 180, "tilesDriven": 20, "paths": 5, "pathTiles": 45}}
        got = {(k, s): v for _, k, s, v in results_db.ratios(b, a)}
        want = {("working", "lab"): 25, ("working", "iron-plate"): 75, ("machines", "working"): 50, ("machines", "output-full"): 12.5, ("machines", "input-short"): 37.5,
                ("robots-busy", ""): 60, ("robots-used", ""): 25, ("power-used", ""): 50, ("tiles-per-job", ""): 5, ("path-length", ""): 10}
        self.assertEqual({k: got[k] for k in want}, want)
        first = {k for _, k, _, _ in results_db.ratios(b, None)}
        self.assertEqual(first, {"working", "machines", "robots-busy"})  # rates need a record before
        self.assertNotIn("tiles-per-job", {k for _, k, _, _ in results_db.ratios({**b, "travel": {}}, a)})  # an older recorder


class Viewer(unittest.TestCase):
    def test_answers_and_refuses(self):
        with tempfile.TemporaryDirectory() as tmp:
            old, os.environ["RIVAL_RESULTS_DB"] = os.environ.get("RIVAL_RESULTS_DB"), f"{tmp}/r.db"
            server = viewer.ThreadingHTTPServer(("127.0.0.1", 0), viewer.Handler)
            threading.Thread(target=server.serve_forever, daemon=True).start()
            base = f"http://127.0.0.1:{server.server_address[1]}"

            def get(path, host=None):
                try:
                    with urllib.request.urlopen(urllib.request.Request(base + path, headers={"Host": host} if host else {})) as r:
                        return r.status, r.read()
                except urllib.error.HTTPError as e:
                    with e:
                        return e.code, e.read()
            try:
                db = results_db.connect()
                with db:
                    db.execute("insert into game (id, run, seed, faction, tree, status, started) values (1, 'a', 7, '1', 't', 'passed', '2026')")
                    db.executemany("insert into sample values (1, ?, 'flow', 'coal', 'x', ?)", [(10, 1), (20, 3)])
                    db.executemany("insert into source values (1, ?, 'coal', ?, 1, 'd')", [("size", 30), ("taken", 10)])
                    db.execute("insert into game (id, run, seed, faction, tree, status, started) values (2, 'b', 7, '1', 't', 'running', '2025')")
                    db.executemany("insert into sample values (2, ?, ?, ?, ?, ?)", [(10, "machines", "lab", "working", 1), (20, "machines", "lab", "working", 1), (20, "robots", "robots", "", 5)])
                db.close()
                zeros = json.loads(get("/api/series?games=1,2&metric=robots.robots")[1])["series"]
                self.assertEqual(zeros, {"1": [], "2": [[10, 0], [20, 5]]})  # a record without the value is a zero
                with results_db.connect() as db:
                    db.executemany("insert into sample values (2, ?, ?, ?, ?, 1)", [(10, "time", "total", ""), (20, "time", "total", ""), (20, "removed", "deconstructed", "inserter")])
                self.assertEqual(json.loads(get("/api/series?games=2&metric=removed.deconstructed")[1])["series"], {"2": [[10, 0], [20, 1]]})
                self.assertEqual(json.loads(get("/api/series?games=2&metric=robots.typo")[1]), {"series": {"2": []}})
                with results_db.connect() as db:
                    db.executemany("insert into game (id, run, seed, faction, tree, status, pass, started) values (?, 'c', ?, '1', 't', ?, ?, ?)",
                                   [(i, i, "failed" if i == 5 else "passed", int(i != 5), f"2020-{i:02}") for i in range(3, 6)])
                    db.executemany("insert into sample values (?, ?, 'flow', 'ore', 'x', ?)", [(i, m, i * m) for i in range(3, 6) for m in (10, 20)])
                avg = lambda q: json.loads(get("/api/average?games=1,2&metric=flow.ore" + q)[1])  # noqa: E731
                self.assertEqual(avg("&group=last20"), {"average": {"flow.ore": [[10, 40, 3, 35, 45], [20, 80, 3, 70, 90]]}, "games": 3})
                self.assertEqual(avg("&group=passed")["average"]["flow.ore"][0][:3], [10, 35, 2])
                self.assertEqual(avg("&group=last20&seed=4"), {"average": {"flow.ore": [[10, 40, 1, 40, 40], [20, 80, 1, 80, 80]]}, "games": 1})
                self.assertEqual(avg("&group=all&runs=zz"), {"average": {"flow.ore": []}, "games": 0})
                self.assertEqual(json.loads(get("/api/average?games=3&metric=flow.ore~&group=all&runs=c")[1])["average"], {"flow.ore~": [[20, 4.5, 2, 4.25, 4.75]]})
                self.assertEqual(json.loads(get("/api/series?games=3&metric=flow.ore%20/%20flow.ore")[1])["series"], {"3": [[10, 100], [20, 100]]})
                self.assertEqual(get("/api/average?group=odd&metric=a")[0], 400)
                with results_db.connect() as db:
                    db.execute("delete from game where id > 2")
                games = json.loads(get("/api/games")[1])["games"]
                self.assertEqual([(g["run"], g["top"]) for g in games], [("a", {"kind": "size", "role": "coal", "share": 0.75}), ("b", None)])
                self.assertEqual(json.loads(get("/api/series?games=1&metric=flow.coal")[1]), {"series": {"1": [[10, 1], [20, 3]]}})
                self.assertEqual([s["packs"] for s in json.loads(get("/api/sources?games=1")[1])["sources"]["1"]], [30, 10])
                self.assertEqual(json.loads(get("/api/metrics?games=1")[1]), {"metrics": ["flow.coal.x"]})
                self.assertIn(b"<title>", get("/")[1])
                self.assertEqual(get("/api/series?games=x&metric=a")[0], 400)
                self.assertEqual(get("/../viewer.py")[0], 404)
                self.assertEqual(get("/api/games", "elsewhere.example")[0], 403)
            finally:
                server.shutdown()
                server.server_close()
                os.environ.pop("RIVAL_RESULTS_DB")
                if old:
                    os.environ["RIVAL_RESULTS_DB"] = old


class Bottleneck(unittest.TestCase):
    BLUE = "chemical-science-pack"

    def trace(self, nodes, edges, loss=100.0, pack=BLUE):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "t36000.json"
            p.write_text(json.dumps({"logical": {"nodes": nodes, "edges": edges}}))
            g = bottleneck.Graph(p, 36000)
        g.pack(pack, loss)
        self.assertAlmostEqual(sum(f[0] for f in g.found), loss)  # nothing is lost on the way
        return {(k, r): round(v) for v, k, r, _, _ in g.found}

    def blue(self, made=0.0):
        return module("blue", self.BLUE, 0.5, made, [("engine", 0.5)], {"engine": 1}, starved=1)

    def test_follows_the_shortage_to_its_source(self):
        nodes = [self.blue(), module("engines", "engine", 0.5, 0, [("steel", 0.5)], {"steel": 1}, starved=1),
                 module("steel", "steel", 2, 0, [("coal", 0.6)], {}, unfuelled=1), module("mine", "coal", 2, 2, working=1)]
        edges = [belt("engines", "blue", "engine", 0.5, 0), belt("steel", "engines", "steel", 0.5, 0),
                 belt("mine", "steel", "coal", 0.6, 0, "in-fuel"), belt("mine", "other", "coal", 6.8, 2)]
        self.assertEqual(self.trace(nodes, edges), {("size", "mine"): 100})

    def test_two_shortages_share_the_loss(self):
        nodes = [module("blue", self.BLUE, 0.5, 0, [("engine", 0.5), ("sulfur", 0.5)], {"engine": 0.75, "sulfur": 0.25}, starved=1),
                 module("engines", "engine", 0.2, 0.2, working=1), module("sulfur", "sulfur", 1, 1, lifecycle="building", builtTick=None)]
        edges = [belt("engines", "blue", "engine", 0.5, 0.2), belt("sulfur", "blue", "sulfur", 0.5, 0)]
        self.assertEqual(self.trace(nodes, edges), {("size", "engines"): 75, ("not built", "sulfur"): 25})

    def test_growing_taken_link_and_plan(self):
        grown = module("engines", "engine", 0.5, 0, lifecycle="building", goal="g7")
        self.assertEqual(self.trace([self.blue(), grown], [belt("engines", "blue", "engine", 0.5, 0)]), {("growing", "engines"): 100})
        nodes = [self.blue(), module("engines", "engine", 0.5, 0.5, working=1), module("robots", "robot", 1, 1, working=1)]
        edges = [belt("engines", "blue", "engine", 0.4, 0), belt("engines", "robots", "engine", 0.1, 0.6)]
        self.assertEqual(self.trace(nodes, edges), {("taken", "engines"): 100})
        nodes = [self.blue(), module("engines", "engine", 0.5, 0, blocked=1)]
        self.assertEqual(self.trace(nodes, [belt("engines", "blue", "engine", 0.5, 0)]), {("link", "engines"): 100})
        nodes = [self.blue(0.18), module("engines", "engine", 0.5, 0.18, blocked=1)]
        self.assertEqual(self.trace(nodes, [belt("engines", "blue", "engine", 0.18, 0.18)]), {("link", "engines"): 100})
        # The belt brings all it was planned for: the source is still upstream, where the engines are short of steel.
        nodes = [self.blue(0.18), module("engines", "engine", 0.5, 0.18, [("steel", 0.5)], {"steel": 1}, starved=0.64, working=0.36), module("steel", "steel", 0.18, 0.18, working=1)]
        edges = [belt("engines", "blue", "engine", 0.18, 0.18), belt("steel", "engines", "steel", 0.18, 0.18)]
        self.assertEqual(self.trace(nodes, edges), {("size", "steel"): 100})
        self.assertEqual(self.trace([self.blue()], []), {("no belt", "blue"): 100})

    def test_only_what_is_inside_the_time_counts(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp) / "run" / "seed-1"
            (d / "graphs" / "1").mkdir(parents=True)
            rows = [module(p, p, 0.5, 0.5, working=1) for p in bottleneck.PACKS[:2]] + [self.blue()]
            for t in (36000, 72000, 108000):
                (d / "graphs" / "1" / f"t{t}.json").write_text(json.dumps({"logical": {"nodes": rows, "edges": []}}))
            made = lambda i: {p: 30 * i if p != self.BLUE else 0 for p in bottleneck.PACKS}  # noqa: E731
            samples = [{"tick": 3600 * i, "made": made(i), "used": made(i)} for i in range(31)]
            samples.insert(5, samples[5])  # a sample written twice
            (d / "telemetry.json").write_text(json.dumps({"tick": 108000, "factions": {"1": {"factory": {"science": {"samples": samples}}}}}))
            self.assertAlmostEqual(bottleneck.analyse(d)[0]["lost"], 600)  # 20 minutes at 30 a minute
            self.assertAlmostEqual(bottleneck.analyse(d, start=0.25, stop=0.4)[0]["lost"], 270)

    def test_a_supplier_without_a_reading_of_why(self):
        nodes = [self.blue(), module("engines", "engine", 0.5, 0.2, working=0.8)]
        self.assertEqual(self.trace(nodes, [belt("engines", "blue", "engine", 0.5, 0.2)]), {("not known", "engines"): 100})

    def test_loop_ends(self):
        nodes = [self.blue(), module("engines", "engine", 0.5, 0, [("steel", 1)], {"steel": 1}, starved=1), module("steel", "steel", 1, 0, [("engine", 1)], {"engine": 1}, starved=1)]
        edges = [belt("engines", "blue", "engine", 0.5, 0), belt("steel", "engines", "steel", 1, 0), belt("engines", "steel", "engine", 0.0, 0), belt("steel", "steel", "engine", 1, 0)]
        self.assertEqual(sum(self.trace(nodes, edges).values()), 100)

    def test_a_full_row_waits_for_another_pack(self):
        red, green = "automation-science-pack", "logistic-science-pack"
        nodes = [module("red", red, 0.3, 0.3, working=1), module("green", green, 0.6, 0.3, blocked=0.5, working=0.5), module("blue", self.BLUE, 0.6, 0.0, blocked=1),
                 module("labs", "research-unit", 0.5, 0.3, kind="labs", missing={red: 0.4}, starved=0.4, working=0.6)]
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "t36000.json"
            p.write_text(json.dumps({"logical": {"nodes": nodes, "edges": []}}))
            g = bottleneck.Graph(p, 36000)
        self.assertEqual(g.holding({red: 0.3, green: 0.3, self.BLUE: 0.0}), red)


class Search(unittest.TestCase):
    """The clock on a search for ore stops once an outpost has found some, and goes on if another outpost is sent."""

    START = "[rival-engineers] faction 1: EXPLORING (D62) since tick 3600 (required): goal g73 (production) found no free crude-oil patch"
    FOUND = "[rival-engineers] faction 1: EXPLORING (D62): outpost radar at -13,1338 powered: its range is explored; production goals plan again"
    NEXT = "[rival-engineers] faction 1: EXPLORING (D62): radar outpost radar:S1 at -11,1339 (arm S, outpost 1) for crude-oil"

    def reason(self, *lines):
        with tempfile.TemporaryDirectory() as tmp:
            log = Path(tmp) / "factorio-current.log"
            log.write_text("".join(f"{line}\n" for line in lines))
            return soak.FailFast({"exploring_minutes": 300}, log, False).poll()

    def test_found(self):
        late = "[re-telemetry] tick=1200000 {}"
        self.assertIn("exploring for ore", self.reason(self.START, self.NEXT, late) or "")
        self.assertIsNone(self.reason(self.START, self.NEXT, self.FOUND, late))
        self.assertIn("since tick 3600", self.reason(self.START, self.NEXT, self.FOUND, self.NEXT, late) or "")


if __name__ == "__main__":
    unittest.main()
