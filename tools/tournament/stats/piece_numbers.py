#!/usr/bin/env python3
"""Distance, speed, sprints and places for every piece of every person, corrected to the painted lines.

usage: piece_numbers.py <job_dir>     (redo the numbers of a match that is already grouped)

── IN SIMPLE WORDS ──
A "piece" is one unbroken stretch in which we followed one person. This works out what that
person did in it: metres run, speed, sprints, where they stood. A player's numbers are just
their pieces added up. The camera makes steps up and down the court look too long or too
short, so every position is first pulled onto the court's painted lines, whose real distance
we know.

── BUSINESS RULES ──
- All of a player's numbers come from corrected positions (Hamza, 2026-12-17). Before, Hello
  Padel court 1 showed distances 4-10% too long.
- A sprint is 3 m or more within one second (player_stats.SPRINT_M; Hamza, 2026-12-17). Our
  padel pro left the limit open on 2026-09-01 and confirmed 3 m on 2026-12-18 "for now",
  until it is tested against a real match.
- A court whose lines were never measured keeps its uncorrected numbers: people.json then says
  "lines_y": null and make_payload.py adds a note for us.

── WHY IT'S BUILT THIS WAY (change at your peril) ──
- One function for a new match (group_people.py) and for a redo, so both give the same numbers.
- The correction changes the numbers only, never who is who: group_people.py follows people
  with uncorrected positions. Correcting those too could give a finished match other person
  numbers, and joins made by hand (who/suggest.json) would point at the wrong people.
- The redo writes a new file and swaps it in: a power cut leaves the old or the new numbers,
  never half a file.

── DO NOT ──
- Don't run group_people.py again to get new numbers for a finished match: run this. Grouping
  again leads to the suggest step, which overwrites the joins made by hand.
- After a redo, run build_people_page.py and make_payload.py: the page and the payload still
  hold the old numbers until then.
- Don't redo a match with lines measured after its camera was moved: they don't fit its pictures.
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np  # noqa: E402
import player_stats as ps  # noqa: E402
import team_shape  # noqa: E402
from track_players import CourtModel  # noqa: E402


def piece_numbers(frames, X, Y, far, fps):
    """One piece's numbers in a form that adds up. One sighting per frame, in order, in metres.

    far = on the far half: feet above the net line in the picture (the camera is at the near end)."""
    first = int(frames[0])
    n = int(frames[-1]) - first + 1
    out = {"on_s": round(n / fps, 1), "seen": len(frames), "far": int(far.sum())}
    if len(frames) < 2:
        return out
    x, y, solid = np.full(n, np.nan), np.full(n, np.nan), np.zeros(n, bool)
    at = frames - first
    x[at], y[at], solid[at] = X, Y, True
    x, y = ps.steady(x, y, fps)
    st = ps.player_stats(x, y, solid, (0, n - 1), fps)
    XF, YF = ps.own_side(x, y, fps)
    Xs, Ys = XF[solid], YF[solid]
    gx = np.clip(Xs.astype(int), 0, 9)                 # 1 m squares on the player's own half
    gy = np.clip((Ys - 10).astype(int), 0, 9)
    cells = np.bincount(gy * 10 + gx, minlength=100)
    out.update({
        "dist_m": st["distance_m"], "lat_m": st["lateral_distance_m"], "sprints": st["sprints"],
        "top_ms": st["top_speed_ms"], "mean_ms": st["mean_speed_ms"],
        "net_s": st["time_at_net_s"], "back_s": st["time_at_back_s"],
        "n": int(solid.sum()), "sx": round(float(Xs.sum()), 1), "sy": round(float((Ys - 10).sum()), 1),
        "left": int((Xs < 5).sum()), "cells": {str(c): int(v) for c, v in enumerate(cells) if v},
    })
    return out


def redo(job):
    """Put new numbers into <job>/who/people.json. Who is who, the joins and the pictures stay."""
    def load(*path):
        with open(os.path.join(job, *path)) as fh:
            return json.load(fh)
    outline, people = load("job.json")["court"], load("who", "people.json")
    lines = team_shape.lines_for(outline)
    if not lines:
        sys.exit("nothing changed: this court's painted lines (courts.json lines_y) are missing or not usable")
    piece_of = np.load(os.path.join(job, "who", "piece_of.npy"))
    court = CourtModel(*[float(v) for v in outline.split(",")])
    frame, X, Y, far = team_shape.positions(team_shape.part_dirs(people["parts"], job), piece_of, court, lines)
    for q in people["pieces"]:
        i = np.flatnonzero(piece_of == q["id"])
        i = i[np.argsort(frame[i], kind="stable")]
        new = piece_numbers(frame[i], X[i], Y[i], far[i], float(people["fps"]))
        if (frame[i[0]], new["seen"]) != (q["start"], q["seen"]):
            sys.exit(f"nothing changed: the saved positions don't fit piece {q['id']} in people.json")
        q.update(new)
    people["lines_y"] = lines
    path = os.path.join(job, "who", "people.json")
    with open(path + ".new", "w") as fh:
        json.dump(people, fh)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(path + ".new", path)
    print(f"new numbers for {len(people['pieces'])} pieces, corrected to the painted lines")


if __name__ == "__main__":
    redo(sys.argv[1])
