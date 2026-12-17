#!/usr/bin/env python3
"""Where players stand: each one's time at the net and at the back, and how partners play together.

── IN SIMPLE WORDS ──
Every fifth of a second we know where each player's feet are. This counts how often each
player is up at the net and how often at the back. And for each pair of partners, in the
moments both were seen on the same half: how far apart are they, and who is up? The app
shows the answers as "Court zones" and "With your partner". The step from picture to metres
(lines_for, metres, positions) is here too, and piece_numbers.py uses it for the distances.

── BUSINESS RULES ──
- Field names and meaning: ds-backend match-stats.dto.ts StreamerTeamStats (read 2026-12-16)
  and docs/v1-stats-spec.md section 3 (drop-shot-streaming-scripts-ubuntu repo). The gap is the typical (median) one, "biggest gap" the
  99th percentile, so one bad sighting can't set it.
- "At the net" = feet less than NET_LINE_M (6 m) from the net, about 1 m in front of the
  service line (Hamza, 2026-12-17). For the three formations everything else is "back", so
  they add up to 100%. For one player "back" is behind the service line, and the strip
  between the two is the app's "Middle".
- pct_time_gap_over_2m is left out on purpose: it was 97-100% for all 14 teams of 8 Dec,
  so it tells a player nothing. The app drops that half of the sentence when it's missing.

── WHY IT'S BUILT THIS WAY (change at your peril) ──
- 6 m, not the 3 m of player_stats.py: players stand in two clusters, about 2.5-5 m and
  7-9 m from the net, with the fewest around 5-6 m. 3 m cuts the net cluster: every team of
  8 Dec came out as "both at back" (81-95%). Against 23 moments of the 23 Oct 2026 final
  judged by eye, 3 m was right on 10, 6 m on 21, and 6 m with the painted-line correction
  below on 23. Half a metre either way moves "both at net" by about 5 points.
- Positions are corrected to the painted service lines (6.95 m from the net) and the far
  glass (10 m): courts.json lines_y. The players' distances use the same correction
  (piece_numbers.py). Without it Hello Padel court 1 read that line as 7.3-8.3 m at both ends
  (measured 2026-12-17), so players at 5.5 m counted as "back".
- Only moments with both partners seen on the same half count. Filling in a missing partner
  would invent a gap, and opposite halves means a change of ends or a wrong person.
- Under MIN_TOGETHER_S together there is no answer (None), not a guess from a few seconds.

── DO NOT ──
- Don't send net_s / back_s from people.json: player_stats.py counts those with 3 m. The
  who's-who page still shows them, so its net time is lower than the app's. In the app a
  player's 3 m number next to the team's 6 m one would contradict itself.
- Don't move a camera or redraw a court in courts.json without measuring lines_y again:
  the picture rows of those lines at 10%, 50% and 90% of the court's width.
- Don't use player_stats.py's team_stats() here: same field names, but the 3 m rule and no
  same-half check.
- Don't let a problem with the numbers here stop a match's player stats: make_payload.py notes it
  and goes on, and lines_for() answers None, never an error. (This file itself is needed:
  group_people.py can't start without it.)
"""
import csv
import json
import os

import numpy as np

from track_players import CourtModel

NET_M = 10.0            # net on the midline of a 20 m court
SERVICE_M = 6.95        # the painted service line, from the net
LINES_U = (0.1, 0.5, 0.9)   # where across the court lines_y was measured
NET_LINE_M = 6.0        # closer to the net than this = "at the net"
MIN_TOGETHER_S = 60.0   # less time seen together than this: no team numbers


def lines_for(outline, path=os.path.join(os.path.dirname(os.path.abspath(__file__)), "courts.json")):
    """The painted lines (lines_y) measured for this court outline, or None if missing or not usable."""
    try:
        with open(path) as fh:
            lines = next(c["lines_y"] for c in json.load(fh).values() if isinstance(c, dict) and c.get("court") == outline)
        court = CourtModel(*[float(v) for v in outline.split(",")])
        # Before correction, Hello Padel's two courts read 6.3-8.3 m on the service lines and 9.1-11.6 m at the
        # glass. Far outside that is a typing mistake (615 typed as 315) and would bend every distance. Slips
        # of up to about 100 rows can still get through, so always draw the lines on the picture to check them.
        for name, side, least, most in (("service_far", -1, 5.5, 9.0), ("service_near", 1, 5.5, 9.0), ("glass_far", -1, 8.5, 12.5)):
            reads = side * (depth(court, np.array(lines[name], float)) - NET_M)
            if reads.shape != (len(LINES_U),) or not ((reads > least) & (reads < most)).all():
                return None
        return lines
    except Exception:  # noqa: BLE001  whatever is wrong with that file, the match's stats must still go out
        return None


def part_dirs(parts, job):
    """Where the job's positions are: the box's own path, or <job>/people in a copy of the job elsewhere."""
    return [p if os.path.exists(os.path.join(p, "dets.csv")) else os.path.join(job, "people", os.path.basename(p))
            for p in parts]


def depth(court, y):
    """Metres along the court for a picture row (0 = far glass, 10 = net), before correction."""
    return NET_M * np.vectorize(court.v_of_y, otypes=[float])(y) / court.v_net


def to_painted_line(X, Y, far, court, lines_y):
    """Y stretched so the painted service lines read 6.95 m from the net and the far glass 10 m."""
    def reads(name, x):   # what we read on that line, straight across from x (the lens bends it)
        r = np.abs(depth(court, np.array(lines_y[name], float)) - NET_M)
        return np.polyval(np.polyfit(LINES_U, r, 2), np.clip(x / 10.0, 0.0, 1.0))
    out = Y.copy()
    for half, m in (("far", far), ("near", ~far)):
        d, line = np.abs(Y[m] - NET_M), reads("service_" + half, X[m])
        fixed = d * SERVICE_M / line
        if half == "far":   # the near glass is out of the picture: there the same stretch goes on
            back, glass = d > line, reads("glass_far", X[m])
            fixed[back] = SERVICE_M + (d - line)[back] * (10.0 - SERVICE_M) / np.maximum(0.5, glass - line)[back]
        fixed = np.minimum(fixed, 10.0)   # nobody stands past the glass
        out[m] = NET_M - fixed if half == "far" else NET_M + fixed
    return out


def metres(fx, fy, court, lines_y):
    """Feet in the picture -> metres: X across (0-10), Y along (0-20, net at 10). No lines_y = not corrected."""
    xl, xr = court.sides(fy)
    X = 10.0 * (fx - xl) / np.maximum(1.0, xr - xl)
    Y = depth(court, fy)
    return X, to_painted_line(X, Y, fy < court.y_net, court, lines_y) if lines_y else Y


def positions(dirs, piece_of, court, lines_y):
    """Every sighting as (frame, X m, Y m, on the far half?), in the order piece_of.npy uses."""
    frame, box = [], []
    for p in dirs:
        with open(os.path.join(p, "dets.csv")) as fh:
            for r in csv.DictReader(fh):
                frame.append(int(r["frame"]))
                box.append([float(r[c]) for c in ("x1", "x2", "y2")])
    if len(frame) != len(piece_of):
        raise ValueError(f"{len(frame)} sightings but {len(piece_of)} in piece_of.npy")
    frame, box = np.array(frame, int), np.array(box, float).reshape(-1, 3)
    fx, fy = (box[:, 0] + box[:, 1]) / 2, box[:, 2]
    return (frame, *metres(fx, fy, court, lines_y), fy < court.y_net)


def track(sightings, piece_of, piece_ids, n):
    """One player's row per frame: X, Y, far half (0/1); NaN where not seen."""
    frame, X, Y, far = sightings
    m = np.isin(piece_of, list(piece_ids))
    t = np.full((n, 3), np.nan)
    t[frame[m]] = np.stack([X[m], Y[m], far[m].astype(float)], 1)
    return t


def zones(t):
    """One player's share of the time seen at the net and at the back (0-1), or None if never seen."""
    d = np.abs(t[~np.isnan(t[:, 0]), 1] - NET_M)
    if not len(d):
        return None
    return {"net": float((d < NET_LINE_M).mean()), "back": float((d > SERVICE_M).mean())}


def pair_stats(A, B, fps):
    """The backend's team fields for two partners' tracks, or None when seen together too little."""
    same = ~np.isnan(A[:, 0]) & ~np.isnan(B[:, 0]) & (A[:, 2] == B[:, 2])
    if same.sum() < MIN_TOGETHER_S * fps:
        return None
    A, B = A[same], B[same]
    gap = np.hypot(A[:, 0] - B[:, 0], A[:, 1] - B[:, 1])
    up = (np.abs(A[:, 1] - NET_M) < NET_LINE_M).astype(int) + (np.abs(B[:, 1] - NET_M) < NET_LINE_M)
    net = round(100 * float((up == 2).mean()))
    back = min(100 - net, round(100 * float((up == 0).mean())))   # 45.5 + 54.5 must not make 101
    shape = {"both at net": net, "both at back": back, "one up, one back": 100 - net - back}
    return {
        "mean_separation_m": round(float(np.median(gap)), 1),
        "max_separation_m": round(float(np.percentile(gap, 99)), 1),
        "formation": {"both_at_net_pct": net, "both_at_back_pct": back,
                      "one_up_one_back_pct": shape["one up, one back"]},
        "dominant_formation": max(shape, key=shape.get),
    }
