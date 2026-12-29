import { Logger } from "../interfaces/Logger";
import { CourtScoreSignal } from "../../domain/services/HighlightSignalSource";

/** The one capability this needs from the backend client (HttpClient). */
export interface ScoreboardSink {
  postScoreboard(
    groundId: string,
    courtId: string,
    body: {
      mode?: string;
      redScore: string;
      blueScore: string;
      redGames?: number;
      blueGames?: number;
    }
  ): Promise<{ ok: boolean; status: number }>;
}

// Absolute state: identical repeats carry no information.
const fingerprintOf = (s: CourtScoreSignal): string =>
  JSON.stringify([s.mode, s.scoreA, s.scoreB, s.gamesA, s.gamesB]);

/**
 * Forwards score packets from the court hardware to the backend, which writes
 * them to Supabase: the single source of truth the scorecard overlay already
 * reads. The streamer is a bridge here, not a second source.
 *
 * ── IN SIMPLE WORDS ──
 * Each court has its own queue, like one till per court: a court's next score
 * waits until its previous one has been answered, so scores reach the backend
 * in the order they happened. Courts never wait for each other. The board
 * resends its current score every few seconds; a repeat of the last score the
 * backend confirmed is skipped, and after a failed send the next resend goes
 * out whatever it is.
 *
 * ── BUSINESS RULES ──
 * - In order per court, one send at a time: Farooq's handoff
 *   "streamer-score-sync-handoff.md" (WhatsApp, 29 Dec 2026; not in this
 *   repo), paired with ds-backend 21bb717, which also queues its own writes
 *   per court and answers 200 without writing for courts whose scoringMode is
 *   ui or off.
 * - A -> red (left/top), B -> blue (right/bottom), matching the overlay.
 * - Firmware mode AMER -> "americano", TENNIS -> "standard"; anything else is
 *   left out so the row keeps its mode rather than being forced to a guess.
 *
 * ── WHY IT'S BUILT THIS WAY (change at your peril) ──
 * - The per-court queue is the "score jumps back" guard. Without it, two quick
 *   points are two requests at once; if the first is slower, the older score
 *   lands last and the stream's score goes backwards. The backend's own queue
 *   can't fix that: it keeps the order requests ARRIVE in.
 * - The repeat check runs inside the queue, after the previous send finished.
 *   Run before it, a resend arriving mid-flight is sent twice, because a score
 *   only counts as sent once the backend has said OK.
 * - A resend equal to the score already waiting in the queue joins it instead
 *   of queueing again. Without that, a backend that accepts requests but never
 *   answers grows each court's queue by one entry per resend (~600 bytes each,
 *   measured: ~17 MB per court over a day at one resend every 3 s).
 * - The queue only works because every send finishes: HttpClient gives each
 *   request a time limit. A send we gave up on may still have been written, so
 *   a failure forgets the last confirmed score; otherwise a board corrected
 *   back to that score would have its resends skipped and the stream would
 *   keep the abandoned one until the next point.
 * - At a multi-court venue this ESP32 also relays the NEIGHBOURING court's
 *   traffic (shared mesh credentials; the firmware does no filtering). We can't
 *   filter locally, since we don't know which courts belong to this ground, so
 *   the backend validates it. Its first 400/404 for a court is logged, then
 *   that court is dropped silently; otherwise it would 400 on every packet,
 *   forever.
 * - Logging (Hassan 2026-11-30): a score the board sent but the stream never
 *   showed can be followed: board -> "ESP32 score received" (serial reader) ->
 *   "Score forwarded" (status + ms) -> Supabase -> the overlay. Failures log
 *   "Score forward failed" (status) or "Score forward errored" (the error).
 *   `ms` is the request alone, not the wait in the queue. Only changes are
 *   forwarded: one line per point, not one per resend.
 *
 * ── DO NOT ──
 * - Do NOT throw or reject from forward(). A scoring failure must never disturb
 *   the live stream: main.ts exits the process on an unhandled rejection.
 * - Do NOT share one queue across courts: one slow court would hold them all.
 * - Do NOT mark a score as sent before the backend says OK: the board's next
 *   resend is the only retry there is.
 * - Do NOT re-send an unchanged score on a timer to "heal" drift: on a court
 *   scored from both the remote and the app (scoringMode both), it would
 *   overwrite the app's score with the board's old one.
 * - Do NOT drop the time limit in HttpClient.postScoreboard: see above.
 */
export class ScoreForwarder {
  /** Last state the backend confirmed per court, to suppress redundant identical writes. */
  private readonly lastScoreByCourt = new Map<string, string>();
  /** Courts the backend has rejected, so we stop retrying them every packet. */
  private readonly rejectedScoreCourts = new Set<string>();
  /** Tail of each court's queue (the same pattern as SupabaseListener.writeChainByCourt). */
  private readonly chainByCourt = new Map<string, Promise<void>>();
  /** Each court's newest queued score while it still waits its turn. */
  private readonly waitingByCourt = new Map<string, { fingerprint: string; done: Promise<void> }>();

  constructor(
    private readonly groundId: string,
    private readonly sink: ScoreboardSink,
    private readonly logger: Logger
  ) {}

  /** Queue one packet behind that court's previous one. Resolves once it is handled; never rejects. */
  public forward(score: CourtScoreSignal): Promise<void> {
    const courtId = score.courtId;
    const fingerprint = fingerprintOf(score);
    const waiting = this.waitingByCourt.get(courtId);
    if (waiting?.fingerprint === fingerprint) return waiting.done;

    const prev = this.chainByCourt.get(courtId) ?? Promise.resolve();
    const entry = { fingerprint, done: Promise.resolve() };
    entry.done = prev
      .then(() => {
        if (this.waitingByCourt.get(courtId) === entry) this.waitingByCourt.delete(courtId);
        return this.send(score, fingerprint);
      })
      // a throwing logger must not break the queue or reach unhandledRejection
      .catch(() => undefined);
    this.waitingByCourt.set(courtId, entry);
    this.chainByCourt.set(courtId, entry.done);
    return entry.done;
  }

  private async send(score: CourtScoreSignal, fingerprint: string): Promise<void> {
    // outside the try: a rejected request logs its time too
    const sentAt = Date.now();
    try {
      if (this.rejectedScoreCourts.has(score.courtId)) return;
      if (this.lastScoreByCourt.get(score.courtId) === fingerprint) return;

      const mode =
        score.mode === "AMER"
          ? "americano"
          : score.mode === "TENNIS"
            ? "standard"
            : undefined;

      const res = await this.sink.postScoreboard(this.groundId, score.courtId, {
        mode,
        redScore: score.scoreA,
        blueScore: score.scoreB,
        redGames: score.gamesA,
        blueGames: score.gamesB,
      });

      if (res.ok) {
        // shortcut: the backend also answers 200 for a ui/off court it ignored, so that counts as sent; upgrade when it says "ignored"
        this.lastScoreByCourt.set(score.courtId, fingerprint);
        this.logger.info("Score forwarded", {
          courtId: score.courtId,
          mode,
          redScore: score.scoreA,
          blueScore: score.scoreB,
          redGames: score.gamesA,
          blueGames: score.gamesB,
          status: res.status,
          ms: Date.now() - sentAt,
        });
        return;
      }

      // 400/404 = this court isn't ours (mesh bleed from another ground).
      if (res.status === 400 || res.status === 404) {
        this.rejectedScoreCourts.add(score.courtId);
        this.logger.info(
          "Ignoring score for a court the backend does not recognise for this ground",
          { courtId: score.courtId, status: res.status }
        );
        return;
      }
      this.lastScoreByCourt.delete(score.courtId);
      this.logger.warn("Score forward failed", {
        courtId: score.courtId,
        status: res.status,
        ms: Date.now() - sentAt,
      });
    } catch (error) {
      this.lastScoreByCourt.delete(score.courtId);
      this.logger.warn("Score forward errored", {
        courtId: score.courtId,
        error: error instanceof Error ? error.message : String(error),
        ms: Date.now() - sentAt,
      });
    }
  }
}
