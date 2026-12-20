import { Logger } from "../interfaces/Logger";
import type { ParkedReel } from "../../infrastructure/services/ParkedReels";

/**
 * Makes parked reels once their court has stopped streaming.
 *
 * ── IN SIMPLE WORDS ──
 * A press whose reel couldn't be made live (the box was out of CPU) leaves its
 * footage parked on disk. Every 30 s this looks at the parked reels and, for
 * any court that is NOT streaming right now, makes its reels one at a time:
 * cut, ball tracking, logos, upload. Other courts can still be live; only the
 * reel's own court has to have stopped.
 *
 * ── BUSINESS RULES ──
 * - Decided by Hassan, 2026-12-21: wait for that camera's stream to end, not
 *   for every stream on the box.
 * - One reel at a time, box-wide, so deferred work never piles onto the CPU.
 * - A reel gets `maxAttempts` deferred tries. After that it's marked given-up
 *   and logged as an error, and its footage stays on disk for a manual look.
 *   It's never deleted unless the reel was made.
 * - The attempt is counted BEFORE it runs, so a reel that crashes the process
 *   every time still runs out of attempts instead of looping forever.
 * - Leftovers from before a restart are picked up on the first pass, since the
 *   parked footage and its reel.json are on disk.
 */
export interface ParkedReelStore {
  list(): ParkedReel[];
  update(parked: ParkedReel): void;
  remove(parked: ParkedReel): void;
}

export interface ParkedReelWorkerOptions {
  store: ParkedReelStore;
  /** Court IDs with a live stream right now. */
  runningCourtIds: () => Promise<string[]>;
  /** Make and deliver one reel. Resolves true only if the reel was made. */
  makeReel: (parked: ParkedReel) => Promise<boolean>;
  logger: Logger;
  pollMs?: number;
  maxAttempts?: number;
}

export class ParkedReelWorker {
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private readonly pollMs: number;
  private readonly maxAttempts: number;

  constructor(private readonly options: ParkedReelWorkerOptions) {
    this.pollMs = options.pollMs ?? 30_000;
    this.maxAttempts = options.maxAttempts ?? 3;
  }

  public start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.pollMs);
    void this.tick();
  }

  public stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One pass. Public for tests; overlapping calls are skipped. */
  public async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    const { store, logger } = this.options;
    try {
      const pending = store.list().filter((p) => !p.job.gaveUp);
      for (const parked of pending) {
        // Re-read before each reel: a court can go live again while an
        // earlier reel was being made, and then its reels wait again.
        const running = new Set(await this.options.runningCourtIds());
        if (running.has(parked.job.courtId)) continue;

        parked.job.attempts += 1;
        store.update(parked);

        let made = false;
        let failure: string | undefined;
        try {
          made = await this.options.makeReel(parked);
        } catch (error) {
          failure = error instanceof Error ? error.message : String(error);
        }

        if (made) {
          store.remove(parked);
          logger.info("Parked highlight reel made", {
            courtId: parked.job.courtId,
            windowStartMs: parked.job.windowStartMs,
            attempts: parked.job.attempts,
            waitedSec: Math.round((Date.now() - parked.job.parkedAtMs) / 1000),
          });
          continue;
        }

        parked.job.lastError = failure ?? "no clip could be cut";
        if (parked.job.attempts >= this.maxAttempts) {
          parked.job.gaveUp = true;
          logger.error("Parked highlight reel failed on every attempt; footage kept for a manual look", {
            courtId: parked.job.courtId,
            dir: parked.dir,
            attempts: parked.job.attempts,
            lastError: parked.job.lastError,
          });
        } else {
          logger.warn("Parked highlight reel failed; will retry", {
            courtId: parked.job.courtId,
            attempts: parked.job.attempts,
            of: this.maxAttempts,
            lastError: parked.job.lastError,
          });
        }
        store.update(parked);
      }
    } catch (error) {
      logger.warn("Parked reel pass failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.busy = false;
    }
  }
}
