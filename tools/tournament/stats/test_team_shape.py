#!/usr/bin/env python3
"""Tests for team_shape.py. Run from any folder: python3 test_team_shape.py (needs numpy and opencv)"""
import json
import os
import sys
import tempfile
import unittest

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import team_shape as ts  # noqa: E402
from track_players import CourtModel  # noqa: E402

with open(os.path.join(HERE, "courts.json")) as fh:
    COURTS = {k: v for k, v in json.load(fh).items() if k != "_about"}
FPS = 5.0


def player(depths, far=0.0, x=2.0):
    """A track standing `depths` metres from the net, one per frame; None = not seen."""
    t = np.full((len(depths), 3), np.nan)
    for i, d in enumerate(depths):
        if d is not None:
            t[i] = x, (10 - d if far else 10 + d), far
    return t


class Lines(unittest.TestCase):
    def test_painted_lines_and_glass_read_their_real_distance(self):
        for name, c in COURTS.items():
            court = CourtModel(*[float(v) for v in c["court"].split(",")])
            for line, want in (("service_far", 6.95), ("service_near", 6.95), ("glass_far", 10.0)):
                y = np.array(c["lines_y"][line], float)
                X, far = np.array([1.0, 5.0, 9.0]), np.full(3, line != "service_near")
                got = np.abs(ts.to_painted_line(X, ts.depth(court, y), far, court, c["lines_y"]) - 10)
                np.testing.assert_allclose(got, want, atol=0.01, err_msg=f"{name} {line}")

    def test_the_net_stays_at_zero_and_nobody_is_past_the_glass(self):
        c = COURTS["court1"]
        court = CourtModel(*[float(v) for v in c["court"].split(",")])
        Y = ts.to_painted_line(np.array([5., 5., 5.]), np.array([10., -5., 25.]), np.array([True, True, False]), court, c["lines_y"])
        np.testing.assert_allclose(Y, [10, 0, 20])


    def test_lines_are_found_by_the_outline(self):
        for c in COURTS.values():
            self.assertEqual(ts.lines_for(c["court"]), c["lines_y"])
        self.assertIsNone(ts.lines_for("1,2,3,4,5,6,7"))

    def test_damaged_or_mistyped_lines_are_not_used_and_never_crash(self):
        c, good = COURTS["court1"], COURTS["court1"]["lines_y"]
        near, far, glass = good["service_near"], good["service_far"], good["glass_far"]
        entry = lambda **lines: json.dumps({"_about": "x", "other": COURTS["court2"], "this": {**c, "lines_y": {**good, **lines}}})
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "courts.json")
            for why, text, want in (
                    ("good", entry(), good), ("empty file", "", None), ("cut short", '{"court1": {', None), ("zeros", "\0" * 40, None),
                    ("a list", "[]", None), ("null", "null", None), ("a number", "5", None),
                    ("no lines", json.dumps({"court1": {"court": c["court"]}}), None),
                    ("lines are a list", json.dumps({"court1": {**c, "lines_y": [1, 2, 3]}}), None),
                    ("a line missing", json.dumps({"court1": {**c, "lines_y": {"service_far": far, "glass_far": glass}}}), None),
                    ("two numbers", entry(service_far=far[:2]), None),
                    ("two numbers everywhere", entry(service_far=far[:2], service_near=near[:2], glass_far=glass[:2]), None),
                    ("a word", entry(glass_far=[155, "l47", 157]), None),
                    ("615 typed as 315", entry(service_near=[583, 315, 582]), None),
                    ("582 typed as 982", entry(service_near=[583, 615, 982]), None),
                    ("176 typed as 276", entry(service_far=[183, 276, 186]), None),
                    ("far and near swapped", entry(service_far=near, service_near=far), None),
                    ("glass and service line swapped", entry(service_far=glass, glass_far=far), None)):
                with self.subTest(why):
                    with open(path, "w") as fh:
                        fh.write(text)
                    self.assertEqual(ts.lines_for(c["court"], path), want)
            self.assertIsNone(ts.lines_for(c["court"], os.path.join(d, "not-here.json")))


class Pair(unittest.TestCase):
    def test_formation_and_gap(self):
        # 80 s: a quarter each of both up, both back, and one up one back twice
        a = player([4] * 100 + [8] * 100 + [4] * 100 + [8] * 100, x=2)
        b = player([4] * 100 + [8] * 100 + [8] * 100 + [4] * 100, x=7)
        s = ts.pair_stats(a, b, FPS)
        self.assertEqual(s["formation"], {"both_at_net_pct": 25, "both_at_back_pct": 25, "one_up_one_back_pct": 50})
        self.assertEqual(s["dominant_formation"], "one up, one back")
        self.assertEqual(s["max_separation_m"], 6.4)   # 5 m across and 4 m deep
        self.assertEqual(s["mean_separation_m"], 5.7)  # half the time 5.0, half 6.4

    def test_rounding_never_makes_a_negative_share(self):
        s = ts.pair_stats(player([4] * 182 + [8] * 218), player([4] * 182 + [8] * 218, x=7), FPS)   # 45.5% and 54.5%
        self.assertEqual(s["formation"]["one_up_one_back_pct"], 0)
        self.assertEqual(sum(s["formation"].values()), 100)

    def test_seen_together_too_little_gives_no_answer(self):
        self.assertIsNone(ts.pair_stats(player([4] * 299), player([4] * 299, x=7), FPS))
        self.assertIsNone(ts.pair_stats(player([4] * 900), player([None] * 900), FPS))
        self.assertIsNone(ts.pair_stats(player([4] * 900), player([4] * 900, far=1.0), FPS), "opposite halves")


class Zones(unittest.TestCase):
    def test_net_back_and_the_middle_strip(self):
        t = player([5.9] * 30 + [6.5] * 10 + [7.0] * 60 + [None] * 50)
        self.assertEqual(ts.zones(t), {"net": 0.3, "back": 0.6})
        self.assertEqual(ts.zones(player([5.9] * 30 + [7.0] * 70, far=1.0)), {"net": 0.3, "back": 0.7})

    def test_never_seen(self):
        self.assertIsNone(ts.zones(player([None] * 10)))


if __name__ == "__main__":
    unittest.main()
