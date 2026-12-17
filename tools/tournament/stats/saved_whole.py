"""Is a saved piece of the stats work complete, or did a power cut leave it short?

── IN SIMPLE WORDS ──
The stats for a match are worked out in steps, and the long steps save their work in
pieces (one folder per 10 minutes of video). After a restart, finished pieces are skipped
so no work is done twice. But when the power goes, the last few seconds of saving can be
lost while the file's name survives: the folder then looks finished but holds an empty or
cut-off file. These checks tell a really finished piece from one that only looks finished,
so the broken one is done again instead of crashing a later step.

── BUSINESS RULES ──
- Hello Padel box, 2026-12-09: three power cuts in one evening. One left a 0-byte
  looks.npz; the looks step skipped it as done and the grouping step crashed on it, so
  that match's stats failed until it was fixed by hand.
- Hamza, 2026-12-09: fix it on the box the same night, so the tournament's last matches
  heal themselves after a cut.

── WHY IT'S BUILT THIS WAY (change at your peril) ──
- part_whole cross-checks the three files of a piece against each other (dets.csv rows =
  crops.idx entries = DONE's people=, crops.bin long enough). Without that, a piece whose
  DONE survived a cut but whose crops.bin did not is skipped, and the looks step reads
  half a picture file.
- A piece with nobody in it (header-only dets.csv, empty crops.idx and crops.bin) is whole:
  rejecting it would redo it forever.
- looks_whole also checks the looks file describes the same number of sightings as the
  piece. Without that, a looks file left over from an earlier copy of the piece is skipped
  and the grouping step fails its own count check on every retry.
- No numpy at import: run_job.py imports this before every job, and only looks_whole needs it.

── DO NOT ──
- Don't loosen these to "the file exists": that is exactly the check that failed.
- Don't treat an error while checking as "whole": every error means "do it again".
"""
import os
import zipfile
from array import array


def part_whole(pdir):
    """True only if the piece's DONE and its three files are complete and agree."""
    try:
        f = open(os.path.join(pdir, "DONE")).read().split()
        float(f[0])
        float(f[1])  # group_people.py reads these two
        people = next((int(x[len("people="):]) for x in f[2:] if x.startswith("people=")), None)
        raw = open(os.path.join(pdir, "crops.idx"), "rb").read()
        if len(raw) % 16:
            return False  # pairs of 8-byte numbers (offset, length); a cut-off file breaks a pair
        idx = array("q")
        idx.frombytes(raw)
        n = len(idx) // 2
        with open(os.path.join(pdir, "dets.csv")) as fd:
            rows = sum(1 for _ in fd) - 1  # minus the header line
        need = max((idx[2 * i] + idx[2 * i + 1] for i in range(n)), default=0)
        return (rows == n and (people is None or people == n)
                and os.path.getsize(os.path.join(pdir, "crops.bin")) >= need)
    except Exception:
        return False


def npz_whole(path):
    """True if path is a complete .npz file (every byte read back and checked)."""
    try:
        with zipfile.ZipFile(path) as z:
            return z.testzip() is None
    except Exception:
        return False


def looks_whole(pdir):
    """True if the piece's looks.npz is complete and describes every sighting of the piece."""
    path = os.path.join(pdir, "looks.npz")
    if not npz_whole(path):
        return False
    try:
        import numpy as np
        with np.load(path) as z:
            n = z["ok"].shape[0]
        return n == os.path.getsize(os.path.join(pdir, "crops.idx")) // 16
    except Exception:
        return False
