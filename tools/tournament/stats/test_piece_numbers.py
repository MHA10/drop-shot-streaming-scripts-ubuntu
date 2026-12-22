#!/usr/bin/env python3
"""Tests for piece_numbers.py and the grouping step that uses it. Run from any folder: python3 test_piece_numbers.py (needs numpy and opencv)

The walks go between painted lines of court 1, so the right distance is known from the rules
of the game (service line 6.95 m from the net, glass 10 m), not from our own calculation."""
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
import piece_numbers as pn  # noqa: E402
import team_shape as ts  # noqa: E402
from track_players import CourtModel  # noqa: E402

with open(os.path.join(HERE, "courts.json")) as fh:
    COURTS = json.load(fh)
C1 = COURTS["court1"]
COURT = CourtModel(*[float(v) for v in C1["court"].split(",")])
FPS = 5.0
NO_LINES = "-0.7,850,0.7,970,160,852,295"   # a court outline nobody measured lines for


def feet(u, depth_m):
    """Picture position for a spot u (0-1) across and depth_m along the court, as read before correction."""
    rows = np.arange(0.0, 900.0, 0.5)
    y = np.interp(depth_m, ts.depth(COURT, rows), rows)
    xl, xr = COURT.sides(y)
    return xl + u * (xr - xl), y


def walk(y0, y1, seconds=6.0, u=0.5):
    """Feet standing a second at picture row y0, going steadily to row y1, standing a second there."""
    d = np.pad(np.linspace(*ts.depth(COURT, np.array([y0, y1], float)), int(seconds * FPS) + 1), 5, mode="edge")
    return feet(np.full(len(d), u), d)


def numbers(fx, fy, lines):
    X, Y = ts.metres(fx, fy, COURT, lines)
    return pn.piece_numbers(np.arange(len(fx)), X, Y, fy < COURT.y_net, FPS)


class Walks(unittest.TestCase):
    def test_a_walk_between_painted_lines_has_its_real_length(self):
        mid = {k: v[1] for k, v in C1["lines_y"].items()}
        for what, y0, y1, real, before in (
                ("net to the near service line", COURT.y_net, mid["service_near"], 6.95, 8.29),
                ("net to the far service line", COURT.y_net, mid["service_far"], 6.95, 8.27),
                ("far service line to the glass", mid["service_far"], mid["glass_far"], 3.05, 3.31)):
            with self.subTest(what):
                self.assertAlmostEqual(numbers(*walk(y0, y1), C1["lines_y"])["dist_m"], real, delta=0.1)
                self.assertAlmostEqual(numbers(*walk(y0, y1), None)["dist_m"], before, delta=0.1)

    def test_speed_and_position_are_corrected_too(self):
        q = numbers(*walk(COURT.y_net, C1["lines_y"]["service_near"][1]), C1["lines_y"])
        self.assertAlmostEqual(q["top_ms"], 6.95 / 6, delta=0.03)
        self.assertAlmostEqual(q["mean_ms"], 6.95 / 6, delta=0.03)
        self.assertAlmostEqual(q["sy"] / q["n"], 6.95 / 2, delta=0.05)       # halfway, on average
        self.assertEqual(sorted({int(c) // 10 for c in q["cells"]}), list(range(7)))   # the 7 metres next to the net

    def test_a_walk_across_the_court_is_left_alone(self):
        fx, fy = feet(np.pad(np.linspace(0.1, 0.9, 31), 5, mode="edge"), np.full(41, 10 + 8.0))
        for lines in (C1["lines_y"], None):
            q = numbers(fx, fy, lines)
            self.assertAlmostEqual(q["lat_m"], 8.0, delta=0.1)
            self.assertEqual((q["seen"], q["far"], q["left"]), (41, 0, 20))

    def test_a_sprint_is_more_than_3_m_in_a_second(self):
        for metres, want in ((2.8, 0), (3.2, 1), (4.5, 1)):
            with self.subTest(metres):   # standing, 2 seconds of running across at this speed, standing
                u = np.concatenate([np.full(15, 0.02), 0.02 + np.arange(1, 11) * metres / 10 / FPS, np.full(15, 0.02 + metres / 5)])
                self.assertEqual(numbers(*feet(u, np.full(len(u), 18.0)), C1["lines_y"])["sprints"], want)

    def test_one_sighting_has_no_distance(self):
        q = pn.piece_numbers(np.array([7]), np.array([5.0]), np.array([4.0]), np.array([True]), FPS)
        self.assertEqual(q, {"on_s": 0.2, "seen": 1, "far": 1})


class Redo(unittest.TestCase):
    """A finished match gets new numbers; who is who, the joins and the pictures stay."""

    def setUp(self):
        self.job = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.job)
        os.makedirs(os.path.join(self.job, "people", "part_000"))
        os.makedirs(os.path.join(self.job, "who"))
        near, far = walk(COURT.y_net, 615), walk(COURT.y_net, 176)
        n = len(near[0])
        self.film([near, far])
        np.save(os.path.join(self.job, "who", "piece_of.npy"), np.tile([0, 1], n))
        self.before = {"fps": FPS, "parts": ["/not/here/part_000"], "line": 1.23,
                       "pieces": [{"id": k, "start": 10, "end": 9 + n, "on_s": n / FPS, "seen": n, "far": int((far[1] < COURT.y_net).sum()) * k, "dist_m": 99.0, "sprints": 7} for k in (0, 1)],
                       "persons": [{"id": k + 1, "pieces": [k], "on_s": n / FPS, "start": 10, "end": 9 + n, "pictures": [[0, 5, 6, 12]]} for k in (0, 1)]}
        self.put("who/people.json", self.before)
        self.put("who/suggest.json", [{"ids": [1, 2], "by_hand": "x"}])
        self.put("job.json", {"court": C1["court"]})

    def film(self, walkers):
        """Save the walkers' positions the way the people step does, all on court at the same time."""
        with open(os.path.join(self.job, "people", "part_000", "dets.csv"), "w") as f:
            f.write("frame,t_sec,x1,y1,x2,y2,conf\n")
            for i in range(len(walkers[0][0])):
                for fx, fy in walkers:
                    f.write(f"{i + 10},{i / FPS},{fx[i] - 20},{fy[i] - 90},{fx[i] + 20},{fy[i]},0.9\n")

    def put(self, name, what):
        with open(os.path.join(self.job, name), "w") as f:
            json.dump(what, f)

    def get(self, name="who/people.json"):
        with open(os.path.join(self.job, name)) as f:
            return json.load(f)

    def run_it(self):
        return subprocess.run([sys.executable, "-I", os.path.join(HERE, "piece_numbers.py"), self.job], capture_output=True, text=True)

    def test_only_the_numbers_change_and_twice_is_the_same_as_once(self):
        r = self.run_it()
        self.assertEqual(r.returncode, 0, r.stderr)
        once = self.get()
        self.assertEqual({k: v for k, v in once.items() if k not in ("pieces", "lines_y")}, {k: v for k, v in self.before.items() if k != "pieces"})
        self.assertEqual(once["lines_y"], C1["lines_y"])
        for q, old in zip(once["pieces"], self.before["pieces"]):
            self.assertEqual({k: q[k] for k in ("id", "start", "end", "on_s", "seen", "far")}, {k: old[k] for k in ("id", "start", "end", "on_s", "seen", "far")})
            self.assertAlmostEqual(q["dist_m"], 6.95, delta=0.1)
        self.assertEqual(self.get("who/suggest.json"), [{"ids": [1, 2], "by_hand": "x"}])
        self.assertEqual(self.run_it().returncode, 0)
        self.assertEqual(self.get(), once)
        self.assertEqual(sorted(os.listdir(os.path.join(self.job, "who"))), ["people.json", "piece_of.npy", "suggest.json"])

    def test_a_new_match_gets_the_same_numbers_as_a_redo(self):
        part = os.path.join(self.job, "people", "part_000")
        walkers = [walk(COURT.y_net, 615, u=0.08 + 0.14 * k) for k in range(7)]   # grouping needs 20 pairs on court together
        self.film(walkers)
        n = 7 * len(walkers[0][0])
        np.zeros((n, 2), np.int64).tofile(os.path.join(part, "crops.idx"))
        look = np.tile(np.eye(7, 8, dtype=np.float32), (n // 7, 1))   # seven people who all look different
        np.savez(os.path.join(part, "looks.npz"), colour=look, model=look, ok=np.ones(n, bool))
        with open(os.path.join(part, "DONE"), "w") as f:
            f.write("part 60.0")
        for court, want in ((C1["court"], C1["lines_y"]), (NO_LINES, None)):
            with self.subTest(court):
                r = subprocess.run([sys.executable, "-I", os.path.join(HERE, "group_people.py"), os.path.join(self.job, "people"),
                                    os.path.join(self.job, "who"), f"--court={court}"], capture_output=True, text=True)
                self.assertEqual(r.returncode, 0, r.stderr)
                new = self.get()
                self.assertEqual(new["lines_y"], want)
                self.assertEqual(len(new["persons"]), 7)
                if want:
                    self.assertEqual(self.run_it().returncode, 0)
                    self.assertEqual(self.get(), new)

    def test_a_court_without_lines_is_refused_and_nothing_changes(self):
        self.put("job.json", {"court": NO_LINES})
        self.assertNotEqual(self.run_it().returncode, 0)
        self.assertEqual(self.get(), self.before)

    def test_positions_that_dont_fit_are_refused_and_nothing_changes(self):
        with open(os.path.join(self.job, "people", "part_000", "dets.csv"), "a") as f:
            f.write("50,10,1,2,3,4,0.9\n")
        self.assertNotEqual(self.run_it().returncode, 0)
        self.assertEqual(self.get(), self.before)


if __name__ == "__main__":
    unittest.main()
