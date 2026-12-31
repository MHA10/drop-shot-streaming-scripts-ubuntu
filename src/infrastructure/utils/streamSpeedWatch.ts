/**
 * Watches a live ffmpeg's progress and says when the stream runs slower than
 * real time.
 *
 * ── IN SIMPLE WORDS ──
 * A live stream has to turn 1 second of camera video into 1 second of YouTube
 * video every second ("1.0x"). On an overloaded box it falls behind: at 0.8x,
 * every 10 s on the clock carries only 8 s of video. Viewers see stutters, and
 * the reel buffer gets holes, so reels come out short or not at all. Nothing
 * noticed this before: Padel One ran at 0.61x on 21 Dec 2026 and no log said
 * so. This compares how far ffmpeg's `time=` moved with how far the clock
 * moved over the last minute, says "slow" below 0.97x, and says "back to
 * normal" once it recovers.
 *
 * ── BUSINESS RULES ──
 * - Warn below 0.97x: below that a stream keeps falling further behind (the
 *   Quick Sync handover, 21 Dec 2026). Decided by Hamza, 21 Dec 2026.
 * - Judged over a full 60 s, so start-up and short hiccups never warn.
 * - At most one "slow" warning every 5 minutes per stream while it stays slow,
 *   and one "recovered" line when it is back at 0.99x or better.
 *
 * ── WHY IT'S BUILT THIS WAY (change at your peril) ──
 * - Not ffmpeg's own `speed=`: that is the average since the process started.
 *   A few seconds spent connecting to the camera read as 0.95x a minute in (a
 *   false alarm), and a stream that slows down after an hour barely moves it.
 * - The 0.97 / 0.99 gap stops a stream hovering at 0.97x from logging
 *   slow / recovered / slow every few seconds.
 *
 * ── DO NOT ──
 * - Do NOT restart ffmpeg on a "slow" verdict: a restart drops the stream for
 *   viewers and the box is just as busy afterwards. This only reports.
 */

export type StreamSpeedVerdict = { kind: "slow" | "recovered"; speed: number };

export const SPEED_WINDOW_SEC = 60;
const WARN_BELOW = 0.97;
const RECOVER_AT = 0.99;
const WARN_EVERY_MS = 5 * 60_000;

// "time=00:01:23.45"; "time=-00:00:00.04" and "time=N/A" are skipped.
const TIME = /time=\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/g;

export class StreamSpeedWatch {
  private samples: Array<{ wallMs: number; mediaSec: number }> = [];
  private slow = false;
  private lastWarnMs = -Infinity;

  /** @param now the clock, injectable for tests */
  constructor(private readonly now: () => number = Date.now) {}

  /** Feed one stderr chunk. Returns a verdict only when there is news. */
  public feed(chunk: string): StreamSpeedVerdict | null {
    let mediaSec: number | null = null;
    for (const m of chunk.matchAll(TIME)) {
      mediaSec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
    }
    if (mediaSec === null) return null;

    const wallMs = this.now();
    const last = this.samples[this.samples.length - 1];
    if (last && mediaSec < last.mediaSec) {
      this.samples = []; // timestamps went back: start over
    }
    this.samples.push({ wallMs, mediaSec });

    // Keep one sample at or before the window's start, drop older ones.
    const windowStart = wallMs - SPEED_WINDOW_SEC * 1000;
    while (this.samples.length > 1 && this.samples[1].wallMs <= windowStart) {
      this.samples.shift();
    }
    const oldest = this.samples[0];
    const spanMs = wallMs - oldest.wallMs;
    if (spanMs < SPEED_WINDOW_SEC * 1000) return null; // not a full window yet

    const speed = +((mediaSec - oldest.mediaSec) / (spanMs / 1000)).toFixed(2);
    if (speed < WARN_BELOW) {
      if (wallMs - this.lastWarnMs >= WARN_EVERY_MS) {
        this.slow = true;
        this.lastWarnMs = wallMs;
        return { kind: "slow", speed };
      }
      return null;
    }
    if (this.slow && speed >= RECOVER_AT) {
      this.slow = false;
      return { kind: "recovered", speed };
    }
    return null;
  }
}
