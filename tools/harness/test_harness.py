#!/usr/bin/env python3
"""Tests of the soak harness's recorder check, sweep questions and results database: npm run test:harness"""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import results_db  # noqa: E402
import soak  # noqa: E402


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
                "nodes": [{"id": "a", "role": "x"}, {"id": "b", "role": "electric-engine-unit>stock:roboport~2", "item": "roboport"}],
                "edges": [{"from": "a", "to": "b", "item": "steel-plate", "measuredRate": 1.5}]}}))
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


if __name__ == "__main__":
    unittest.main()
