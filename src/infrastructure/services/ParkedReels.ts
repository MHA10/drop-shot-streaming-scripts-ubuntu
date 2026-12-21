import * as fs from "fs";
import * as path from "path";
import { Logger } from "../../application/interfaces/Logger";
import { SegmentRecord } from "./HighlightBufferManager";
import { ensureDirSync, safeSegment } from "../utils/paths";

/**
 * Raw footage for a reel that couldn't be made yet, kept on disk until it can.
 *
 * ── IN SIMPLE WORDS ──
 * When someone presses the button, the footage for the reel only lives in the
 * rolling buffer for ~45 s. If the box is too busy to cut the reel in that
 * time (three live courts at 100% CPU), the press used to be lost for good.
 * Now the press's buffer segments are "parked" the moment the reel starts: a
 * private folder holds its own link to each segment plus a small reel.json
 * saying which court, which stream and which 30 s window. The buffer can
 * delete its copies; ours stay. When the reel is made the folder is deleted;
 * if it fails, the folder waits and the reel is made after that court's
 * stream has ended (see ParkedReelWorker).
 *
 * ── LAYOUT ──
 *   <outputDir>/<court>/.parked-<windowStartMs>/
 *     reel.json        what to cut, for which court and stream
 *     seg-*.ts         hardlinks to the buffer segments (same disk, no copy)
 *
 * ── WHY IT'S BUILT THIS WAY ──
 * - Hardlinks, as the extractor already uses: no copying, and the buffer's
 *   sweeper deleting its own name leaves ours intact. If the output dir is on
 *   a different disk (EXDEV), the segment is copied instead. It's a few MB.
 * - reel.json is written LAST, via temp file + rename. A folder without it is
 *   an interrupted park and is cleaned up, never half-processed.
 * - Everything is fail-soft: parking that fails only means the old behaviour
 *   (no second chance), never a thrown error into the capture.
 * - A folder is "in progress" from park() until the live attempt ends
 *   (release() or remove()), and list() skips it. Without that, a press just
 *   before a booking ends is made twice: the live attempt is still cutting
 *   when the stream stops, the ParkedReelWorker picks the same folder, and two
 *   ffmpegs write the same temp file (#61 review, 21 Dec 2026: a duplicate
 *   upload, or a short or broken reel). In memory on purpose: after a restart
 *   no live attempt is running, so every folder is fair game.
 * - reel.json holds the court's stream key, so it is owner-only (0600), as
 *   PendingReelUploads does. Folders that gave up keep it on disk for good.
 *
 * ── DO NOT ──
 * - Do NOT call list() expecting folders still in a live attempt: it hides
 *   them. Call release() when a live attempt ends without a reel, or the
 *   footage waits until the next restart.
 */
export interface ParkedReelJob {
  courtId: string;
  /** Needed to upload: the backend reads the video's privacy from it. */
  streamKey?: string;
  windowStartMs: number;
  windowEndMs: number;
  segments: Array<{ file: string; startMs: number; endMs: number }>;
  parkedAtMs: number;
  /** Deferred attempts made so far (the live attempt doesn't count). */
  attempts: number;
  /** Set once the deferred attempts are used up; the footage is kept. */
  gaveUp?: boolean;
  lastError?: string;
}

export interface ParkedReel {
  dir: string;
  job: ParkedReelJob;
}

export const PARKED_PREFIX = ".parked-";
const JOB_FILE = "reel.json";

export class ParkedReels {
  /** Folders whose live attempt is still running: list() skips them. */
  private readonly inProgress = new Set<string>();

  constructor(
    private readonly outputDir: string,
    private readonly logger: Logger
  ) {}

  /** Keep the window's segments. Returns null if nothing could be kept. */
  public park(
    courtId: string,
    streamKey: string | undefined,
    segments: SegmentRecord[],
    windowStartMs: number,
    windowEndMs: number
  ): ParkedReel | null {
    const dir = path.join(
      this.outputDir,
      safeSegment(courtId),
      `${PARKED_PREFIX}${windowStartMs}`
    );
    try {
      ensureDirSync(dir);
      const kept: ParkedReelJob["segments"] = [];
      for (const seg of segments) {
        const file = path.basename(seg.path);
        const dst = path.join(dir, file);
        try {
          fs.linkSync(path.resolve(seg.path), dst);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "EEXIST") {
            // already parked (same window pressed twice)
          } else if (code === "ENOENT") {
            continue; // swept before we got to it
          } else {
            fs.copyFileSync(path.resolve(seg.path), dst); // e.g. EXDEV
          }
        }
        kept.push({ file, startMs: seg.startMs, endMs: seg.endMs });
      }
      if (kept.length === 0) {
        fs.rmSync(dir, { recursive: true, force: true });
        return null;
      }
      const job: ParkedReelJob = {
        courtId,
        streamKey,
        windowStartMs,
        windowEndMs,
        segments: kept,
        parkedAtMs: Date.now(),
        attempts: 0,
      };
      this.writeJob(dir, job);
      this.inProgress.add(dir);
      return { dir, job };
    } catch (error) {
      this.logger.warn("Could not keep highlight footage for a later retry", {
        courtId,
        error: error instanceof Error ? error.message : String(error),
      });
      fs.rm(dir, { recursive: true, force: true }, () => {});
      return null;
    }
  }

  /** The parked segments, in the shape the extractor takes. */
  public segmentsOf(parked: ParkedReel): SegmentRecord[] {
    return parked.job.segments.map((s) => ({
      path: path.join(parked.dir, s.file),
      startMs: s.startMs,
      endMs: s.endMs,
    }));
  }

  /** The reel was made: drop the footage. */
  public remove(parked: ParkedReel): void {
    // Synchronous (a few hardlinks): the folder is gone before anyone can
    // list it. If the delete fails it stays hidden, or the worker would make
    // and upload the same reel again.
    try {
      fs.rmSync(parked.dir, { recursive: true, force: true });
      this.inProgress.delete(parked.dir);
    } catch (error) {
      // Hide it whoever called (the live path or the worker), or the next
      // worker pass would make and upload the same reel again.
      this.inProgress.add(parked.dir);
      this.logger.warn("Could not delete a made reel's footage; hidden until restart", {
        dir: parked.dir,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** The live attempt ended without a reel: the worker may take it now. */
  public release(parked: ParkedReel): void {
    this.inProgress.delete(parked.dir);
  }

  /** Save a changed job (attempt count, give-up flag). */
  public update(parked: ParkedReel): void {
    try {
      this.writeJob(parked.dir, parked.job);
    } catch (error) {
      this.logger.warn("Could not update parked reel", {
        dir: parked.dir,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Every parked reel on disk, oldest first. Interrupted parks are removed. */
  public list(): ParkedReel[] {
    const out: ParkedReel[] = [];
    let courts: string[] = [];
    try {
      courts = fs.readdirSync(this.outputDir);
    } catch {
      return out;
    }
    for (const court of courts) {
      const courtDir = path.join(this.outputDir, court);
      let entries: string[] = [];
      try {
        entries = fs.readdirSync(courtDir);
      } catch {
        continue; // a file, or gone
      }
      for (const name of entries) {
        if (!name.startsWith(PARKED_PREFIX)) continue;
        const dir = path.join(courtDir, name);
        if (this.inProgress.has(dir)) continue; // its live attempt is running
        const jobPath = path.join(dir, JOB_FILE);
        try {
          const job = JSON.parse(fs.readFileSync(jobPath, "utf8")) as ParkedReelJob;
          if (!job.courtId || !Array.isArray(job.segments)) throw new Error("bad reel.json");
          // Folders parked by 1.0.55 were written readable by every user.
          try {
            fs.chmodSync(jobPath, 0o600);
          } catch {
            /* best effort */
          }
          out.push({ dir, job });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            // No reel.json: an interrupted park. Nothing can be made from it.
            fs.rm(dir, { recursive: true, force: true }, () => {});
          } else {
            this.logger.warn("Unreadable parked reel left in place", {
              dir,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }
    }
    return out.sort((a, b) => a.job.windowStartMs - b.job.windowStartMs);
  }

  private writeJob(dir: string, job: ParkedReelJob): void {
    const tmp = path.join(dir, `${JOB_FILE}.tmp`);
    // 0600: this holds the court's stream key. chmod too, because mode only
    // applies when the file is created and a crash can leave an old tmp.
    fs.writeFileSync(tmp, JSON.stringify(job, null, 2), { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, path.join(dir, JOB_FILE));
  }
}
