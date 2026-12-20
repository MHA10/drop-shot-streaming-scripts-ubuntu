import { Logger } from "../interfaces/Logger";

/**
 * Turns raw highlight-button presses into reels, one court at a time.
 *
 * ── IN SIMPLE WORDS ──
 * The button is deliberately dumb: it relays every click, and a single push can
 * arrive as two packets a fraction of a second apart (contact bounce). This
 * class decides which clicks become reels:
 *
 *   1. A click on an idle court makes a reel straight away. A reel is the
 *      footage BEFORE the click (the point already happened), so the reel for
 *      a click at T covers roughly T-30s → T.
 *   2. Another click within that court's next 30s doesn't make its own reel. It
 *      books ONE follow-up reel covering the next 30s (T → T+30s), cut as soon
 *      as that footage exists. The two reels join with no gap and no overlap.
 *   3. Further clicks in the same 30s are ignored: the booked reel already
 *      covers them.
 *   4. The follow-up reel starts a new 30s period of its own, so a click during
 *      it books the next one. While people keep pressing, the reels keep
 *      chaining back to back.
 *   5. A click within 3s of the previous click is the same push (bounce), and
 *      is dropped before any of the above.
 *
 * ── BUSINESS RULES ──
 * - Decided by Hassan, 2026-12-20. The button firmware stays dumb, so filtering
 *   repeats lives here, never in the button node.
 * - Everything is per court: a click on Court 1 never affects Court 2.
 * - `reelSpanMs` must equal the reel's real length (pre-roll + post-roll), or
 *   chained reels overlap or leave gaps.
 * - A click counts toward rule 5 even if rules 2-3 dropped it. Otherwise a
 *   dropped click's own bounce, landing just after the next period starts,
 *   would book a reel nobody asked for.
 *
 * ── WHY IT'S BUILT THIS WAY ──
 * - The follow-up reel is passed a synthetic "press time" of periodStart + span,
 *   not the time of the click that booked it. The capture use case cuts the
 *   window ending at the press time, so this is what makes the reels join
 *   exactly back to back.
 * - Clock and timers are injectable so the rules can be tested without waiting
 *   in real time.
 */
export interface HighlightPressSchedulerOptions {
  /** Length of one reel (pre-roll + post-roll), and so of one press period. */
  reelSpanMs: number;
  /** Clicks this close to the previous click are the same push. */
  dedupeMs: number;
  /** Makes the reel whose window ends at `pressAtMs`. Must not throw. */
  makeReel: (courtId: string, pressAtMs: number, reason: ReelReason) => void;
  logger: Logger;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export type ReelReason = "press" | "chained";

export type PressOutcome =
  | "reel"
  | "queued"
  | "ignored-duplicate"
  | "ignored-covered";

interface CourtState {
  /** Time of the last click that wasn't itself a duplicate. */
  lastPushMs?: number;
  /** Press time of the reel whose period we're in (its window ends here). */
  periodStartMs?: number;
  /** A follow-up reel is booked for the end of the current period. */
  queued: boolean;
  timer?: unknown;
}

export class HighlightPressScheduler {
  private readonly courts = new Map<string, CourtState>();
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  constructor(private readonly options: HighlightPressSchedulerOptions) {
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer =
      options.clearTimer ??
      ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  /** Feed one click that was already routed to `courtId`. */
  public press(courtId: string, pressAtMs: number): PressOutcome {
    const { reelSpanMs, dedupeMs, logger } = this.options;
    const state = this.state(courtId);

    // Rule 5. Math.abs because two packets' handlers can resolve out of order.
    if (
      state.lastPushMs !== undefined &&
      Math.abs(pressAtMs - state.lastPushMs) < dedupeMs
    ) {
      logger.info("Highlight press ignored: same push as the previous click", {
        courtId,
        gapMs: Math.abs(pressAtMs - state.lastPushMs),
      });
      return "ignored-duplicate";
    }
    state.lastPushMs = Math.max(state.lastPushMs ?? pressAtMs, pressAtMs);

    // A booked follow-up whose time has come but whose timer hasn't fired yet:
    // run it now, so this click is judged against the period it really is in.
    if (state.queued && pressAtMs >= state.periodStartMs! + reelSpanMs) {
      this.fireFollowUp(courtId, state);
    }

    const inPeriod =
      state.periodStartMs !== undefined &&
      pressAtMs < state.periodStartMs + reelSpanMs;

    // Rule 1: idle court (or its period has run out with nothing booked).
    if (!inPeriod) {
      this.startPeriod(courtId, state, pressAtMs, "press");
      return "reel";
    }

    // Rule 3.
    if (state.queued) {
      logger.info("Highlight press ignored: the booked follow-up reel covers it", {
        courtId,
        followUpWindowEndMs: state.periodStartMs! + reelSpanMs,
      });
      return "ignored-covered";
    }

    // Rule 2.
    state.queued = true;
    const followUpAtMs = state.periodStartMs! + reelSpanMs;
    logger.info("Highlight press booked a follow-up reel", {
      courtId,
      followUpWindowStartMs: state.periodStartMs,
      followUpWindowEndMs: followUpAtMs,
    });
    state.timer = this.setTimer(
      () => this.fireFollowUp(courtId, state),
      Math.max(0, followUpAtMs - this.now())
    );
    return "queued";
  }

  /** Rule 4: the follow-up reel opens a new period of its own. */
  private fireFollowUp(courtId: string, state: CourtState): void {
    if (!state.queued) return;
    if (state.timer !== undefined) this.clearTimer(state.timer);
    state.timer = undefined;
    state.queued = false;
    this.startPeriod(
      courtId,
      state,
      state.periodStartMs! + this.options.reelSpanMs,
      "chained"
    );
  }

  /** Drop any booked follow-up reels (shutdown). */
  public stop(): void {
    for (const state of this.courts.values()) {
      if (state.timer !== undefined) this.clearTimer(state.timer);
      state.timer = undefined;
      state.queued = false;
    }
  }

  private startPeriod(
    courtId: string,
    state: CourtState,
    pressAtMs: number,
    reason: ReelReason
  ): void {
    state.periodStartMs = pressAtMs;
    this.options.makeReel(courtId, pressAtMs, reason);
  }

  private state(courtId: string): CourtState {
    let state = this.courts.get(courtId);
    if (!state) {
      state = { queued: false };
      this.courts.set(courtId, state);
    }
    return state;
  }
}
