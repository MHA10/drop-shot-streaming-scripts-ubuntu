#!/usr/bin/env python3
"""Tests for make_payload.py: where players stood. Run from any folder: python3 test_make_payload.py (needs numpy and opencv)

A made-up 2-minute match on court 1. Far half: one partner at the net, one back, all match.
Near half: one always back; the other 60% of the time at a spot that only counts as "at the
net" once the distance is corrected to court 1's own painted lines, and back for the rest.
As in real matches, the video comes in two parts and each player has two person numbers."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from track_players import CourtModel  # noqa: E402

FPS, N = 5, 600
STOOD = ("time_at_net_pct", "time_at_back_pct", "time_at_net_s", "time_at_back_s")


def read(*path):
    with open(os.path.join(*path)) as fh:
        return json.load(fh)


def write(text, *path, mode="w"):
    with open(os.path.join(*path), mode) as fh:
        fh.write(text)


class Payload(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir)
        self.code, self.job = os.path.join(self.dir, "code"), os.path.join(self.dir, "job")
        parts = [os.path.join(self.job, "people", f"part_00{i}") for i in (0, 1)]
        for d in (self.code, *parts, os.path.join(self.job, "who")):
            os.makedirs(d)
        for f in ("make_payload.py", "team_shape.py", "track_players.py"):
            shutil.copy(os.path.join(HERE, f), self.code)
        self.courts = read(HERE, "courts.json")
        # another court first, with lines far from court 1's: using the wrong court's must show
        other = {**self.courts["court2"], "lines_y": {"service_far": [230, 230, 230], "service_near": [400, 400, 400], "glass_far": [149, 146, 158]}}
        write(json.dumps({"court2": other, "court1": self.courts["court1"]}), self.code, "courts.json")
        c = self.courts["court1"]
        court = CourtModel(*[float(v) for v in c["court"].split(",")])
        rows, piece_of = ([], []), []
        for f in range(N):
            half = int(f >= N // 2)
            seen = list(enumerate([(.3, 225), (.7, 165), (.3, 500 if f < .6 * N else 700), (.7, 700)]))
            for k, (u, y) in seen[::-1] if half else seen:   # another order in part 2: reading the parts swapped must show
                xl, xr = court.sides(y)
                x = xl + u * (xr - xl)
                rows[half].append(f"{f},{f / FPS:.2f},{x - 20:.1f},{y - 90},{x + 20:.1f},{y},0.9")
                piece_of.append(k + 4 * half)
        for part, lines in zip(parts, rows):
            write("frame,t_sec,x1,y1,x2,y2,conf\n" + "\n".join(lines) + "\n", part, "dets.csv")
        np.save(os.path.join(self.job, "who", "piece_of.npy"), np.array(piece_of))
        n = N // 2   # per half: piece k and k + 4 are the same player
        stats = dict(on_s=n / FPS, seen=n, dist_m=50.0, lat_m=25.0, sprints=1, top_ms=5.0, mean_ms=1.0, net_s=1.0,
                     back_s=2.0, n=n, sx=n * 3.0, sy=n * 5.0, cells={"5": n, "6": 1})
        when = [{"start": h * n, "end": h * n + n - 1} for h in (0, 1)]
        write(json.dumps({
            "fps": FPS, "parts": ["/not/here/part_000", "/not/here/part_001"], "lines_y": c["lines_y"],
            # "left" puts the one at the net first in each pair: A and C
            "pieces": [{"id": k, **when[k // 4], "far": n if k % 4 < 2 else 0, "left": n - k % 4, **stats} for k in range(8)],
            "persons": [{"id": k + 1, "pieces": [k], "on_s": n / FPS, **when[k // 4], "pictures": []} for k in range(8)],
        }), self.job, "who", "people.json")
        write(json.dumps([{"ids": [k + 1, k + 5]} for k in range(4)]), self.job, "who", "suggest.json")
        write(json.dumps({"id": "court1-test", "court": c["court"], "court_id": c["court_id"], "ground_id": c["court_id"],
                          "ws": 1796755248217, "we": 1796755368217, "duration_s": N / FPS, "fps": FPS}), self.job, "job.json")

    def run_it(self):
        r = subprocess.run([sys.executable, "-I", os.path.join(self.code, "make_payload.py"), self.job], capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        return read(self.job, "api", "payload.json")["stats"], read(self.job, "api", "slots.json")["checks"]

    def test_net_time_and_team_numbers(self):
        s, checks = self.run_it()
        self.assertEqual({k: tuple(p[f] for f in STOOD) for k, p in s["players"].items()}, {
            "A": (100.0, 0.0, 120.0, 0.0), "B": (0.0, 100.0, 0.0, 120.0),
            "C": (60.0, 40.0, 72.0, 48.0), "D": (0.0, 100.0, 0.0, 120.0)})
        self.assertEqual(s["teams"]["far"]["formation"], {"both_at_net_pct": 0, "both_at_back_pct": 0, "one_up_one_back_pct": 100})
        self.assertEqual(s["teams"]["near"]["formation"], {"both_at_net_pct": 0, "both_at_back_pct": 40, "one_up_one_back_pct": 60})
        self.assertEqual((s["teams"]["far"]["players"], s["teams"]["near"]["players"]), (["A", "B"], ["C", "D"]))
        self.assertEqual(s["players"]["A"]["court_coverage_pct"], 2.0)
        self.assertEqual(checks, [])

    def test_uncorrected_distances_are_sent_with_a_note(self):
        people = read(self.job, "who", "people.json")
        del people["lines_y"]
        for why, lines in (("grouped before the correction existed", {}), ("court without lines", {"lines_y": None})):
            with self.subTest(why):
                write(json.dumps({**people, **lines}), self.job, "who", "people.json")
                s, checks = self.run_it()
                self.assertEqual([p["distance_m"] for p in s["players"].values()], [100.0] * 4)
                self.assertEqual(len([c for c in checks if "not corrected to the painted lines" in c]), 1, checks)

    def test_anything_missing_sends_the_players_without_net_time_or_team_numbers(self):
        dets, code = os.path.join(self.job, "people", "part_000", "dets.csv"), os.path.join(self.code, "team_shape.py")
        courts = os.path.join(self.code, "courts.json")
        old = {k: {f: v for f, v in self.courts[k].items() if f != "lines_y"} for k in ("court1", "court2")}
        for why, path, text, mode in (
                ("code cut short", code, "def zones(", "w"), ("code missing", code, None, None),
                ("positions cut short", dets, "5,1.0,3", "a"), ("positions missing", dets, None, None),
                ("courts.json cut short", courts, '{"court1": {', "w"), ("courts.json missing", courts, None, None),
                ("courts.json from before the lines", courts, json.dumps(old), "w")):
            with self.subTest(why):
                shutil.copy(path, path + ".good")
                os.remove(path) if text is None else write(text, path, mode=mode)
                s, checks = self.run_it()
                os.replace(path + ".good", path)
                self.assertEqual([p["distance_m"] for p in s["players"].values()], [100.0] * 4)
                self.assertFalse([f for p in s["players"].values() for f in STOOD if f in p], "no net time is better than a wrong one")
                self.assertEqual(s["teams"], {"far": {"players": ["A", "B"]}, "near": {"players": ["C", "D"]}})
                self.assertTrue(any("missing" in c for c in checks), checks)


if __name__ == "__main__":
    unittest.main()
