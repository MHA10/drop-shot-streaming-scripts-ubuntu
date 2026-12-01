import { Logger } from "../interfaces/Logger";

/** The one capability this needs from the court device (SerialHighlightListener). */
export interface NamesSink {
  /** Empty string = clear that side; the sink writes it as null (the protocol's clear). */
  sendNames(courtId: string, sideA: string, sideB: string): boolean;
}

/**
 * Sends a court's team names to its PHYSICAL scoreboard while its stream runs,
 * and makes sure they actually land.
 *
 * ── IN SIMPLE WORDS ──
 * The score_board row in Supabase already carries red_team / blue_team (the
 * overlay draws them). We keep, per court, the names the board SHOULD show and
 * whether the board has CONFIRMED them. A send is confirmed when the court's
 * ESP8266 reports "names written to arduino: A | B". Until then, each time we
 * hear that court's scoreboard on the link we send again (rate-limited, capped).
 * A row with no names is just "show no names" — sent once as a clear. When the
 * court's stream ends we send a clear the same way.
 *
 * ── WHY CONFIRM-AND-RESEND (change at your peril) ──
 * The names downlink has no ack of its own, and a send can vanish with no error
 * here: a freshly reset ESP32 leader doesn't yet know which mesh node the court
 * is on, drops the routing ("names command for unknown courtId"), and never
 * pushes the names later on its own. Hearing the court's scoreboard proves the
 * leader has now learned the route (it learns from that very packet), so that
 * is exactly when a resend will get through. The same covers a closed port, a
 * lost mesh packet, and a dropped ESP8266 log line.
 *
 * ── WHY THE DEDUPE ──
 * Every score the board reports is forwarded to the backend, which writes this
 * SAME row, so every point comes back as an UPDATE with the names unchanged.
 * Unchanged names are never re-sent from an UPDATE — only the confirm-and-
 * resend path above repeats a send, and only until it is confirmed.
 *
 * ── WHY STATE IS NOT ASSUMED AFTER A RESTART ──
 * This map lives in memory and is empty after every streamer restart (Hello
 * Padel has near-daily power cuts). Nothing is skipped because it "was already
 * sent": the first row seen for a court is always sent — including an empty
 * row, which is what wipes names left over from before the restart.
 *
 * ── WHY THE SANITISING ──
 * The Arduino has a 96-byte line buffer for "NAMES|<A>|<B>", an ASCII-only
 * panel font, and uses "|" as its field separator. Each side is capped at
 * MAX_NAME_CHARS so the line always fits ("NAMES|" + 40 + "|" + 40 = 87).
 *
 * ── DO NOT ──
 * - Do NOT throw. A names failure must never disturb the stream or overlay.
 * - Do NOT send the overlay's "TEAM A"/"TEAM B" placeholders.
 */
export const MAX_NAME_CHARS = 40;
/** Minimum gap between resends of one unconfirmed send. */
export const NAMES_RESEND_MIN_GAP_MS = 15_000;
/** Give up on one unconfirmed send after this many attempts (until it changes). */
export const NAMES_MAX_ATTEMPTS = 10;

export function sanitizeScoreboardName(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[^\x20-\x7E]/g, "") // printable ASCII only (panel font)
    .replace(/\|/g, " ") // the Arduino's field separator
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_NAME_CHARS)
    .trim();
}

interface CourtNamesState {
  sideA: string;
  sideB: string;
  /** The board reported writing exactly these names. */
  confirmed: boolean;
  /**
   * Set by end(): a clear for a stream that is over. Kept after it is
   * confirmed, so an idle board that later reports other names (e.g. an
   * ESP8266 reboot answered from an old cache) is cleared again.
   */
  ended: boolean;
  attempts: number;
  lastAttemptAtMs: number;
}

export class ScoreboardNamesForwarder {
  private readonly stateByCourt = new Map<string, CourtNamesState>();

  constructor(
    private readonly sink: NamesSink,
    private readonly logger: Logger,
    private readonly now: () => number = Date.now
  ) {}

  /**
   * The court's current names from its score_board row. A missing (null) or
   * blank name is simply "no name"; both empty sends a clear.
   */
  public handle(courtId: string, red: string | null, blue: string | null): void {
    this.guard(courtId, () => {
      const sideA = sanitizeScoreboardName(red);
      const sideB = sanitizeScoreboardName(blue);
      const st = this.stateByCourt.get(courtId);
      if (st && !st.ended && st.sideA === sideA && st.sideB === sideB) return;
      this.setTarget(courtId, sideA, sideB, false);
    });
  }

  /** The court's stream is over: clear the board, and keep at it until confirmed. */
  public end(courtId: string): void {
    this.guard(courtId, () => this.setTarget(courtId, "", "", true));
  }

  /**
   * Traffic from the court's SCOREBOARD node reached us via the leader. That
   * proves the leader can route to the court right now, so retry an
   * unconfirmed send (rate-limited and capped).
   */
  public onCourtTraffic(courtId: string): void {
    this.guard(courtId, () => {
      const st = this.stateByCourt.get(courtId);
      if (!st || st.confirmed) return;
      if (st.attempts >= NAMES_MAX_ATTEMPTS) return;
      if (this.now() - st.lastAttemptAtMs < NAMES_RESEND_MIN_GAP_MS) return;
      this.attempt(courtId, st);
      if (st.attempts >= NAMES_MAX_ATTEMPTS && !st.confirmed) {
        this.logger.warn("Scoreboard names still unconfirmed; giving up until they change", {
          courtId,
          sideA: st.sideA,
          sideB: st.sideB,
          attempts: st.attempts,
        });
      }
    });
  }

  /**
   * The court's ESP8266 reported writing these names to its Arduino.
   *
   * A report of OTHER names than the target means the board does not show
   * what it should: before confirmation it is a stale ack of an earlier send
   * (ignored); after confirmation the board has since been given other names
   * (e.g. an older leader answering the ESP8266's boot request from a cache
   * that missed our send). Either way the court goes back to unconfirmed with a
   * fresh retry budget, so its next scoreboard traffic resends the target.
   */
  public onConfirmed(courtId: string, sideA: string, sideB: string): void {
    this.guard(courtId, () => {
      const st = this.stateByCourt.get(courtId);
      if (!st) return;
      if (st.sideA !== sideA.trim() || st.sideB !== sideB.trim()) {
        if (st.confirmed) {
          st.confirmed = false;
          st.attempts = 0;
          st.lastAttemptAtMs = 0; // the very next traffic may resend
          this.logger.warn("Scoreboard reports other names than sent; will resend", {
            courtId,
            reported: [sideA.trim(), sideB.trim()],
            target: [st.sideA, st.sideB],
          });
        }
        return;
      }
      if (st.confirmed) return;
      st.confirmed = true;
      this.logger.info("Scoreboard names confirmed by court hardware", {
        courtId,
        sideA,
        sideB,
        attempts: st.attempts,
      });
    });
  }

  private setTarget(courtId: string, sideA: string, sideB: string, ended: boolean): void {
    const st: CourtNamesState = {
      sideA,
      sideB,
      confirmed: false,
      ended,
      attempts: 0,
      lastAttemptAtMs: 0,
    };
    this.stateByCourt.set(courtId, st);
    this.attempt(courtId, st);
  }

  private attempt(courtId: string, st: CourtNamesState): void {
    st.attempts++;
    st.lastAttemptAtMs = this.now();
    const clearing = !st.sideA && !st.sideB;
    if (this.sink.sendNames(courtId, st.sideA, st.sideB)) {
      this.logger.info(clearing ? "Scoreboard names clear sent" : "Scoreboard names sent", {
        courtId,
        sideA: st.sideA,
        sideB: st.sideB,
        attempt: st.attempts,
      });
    } else {
      this.logger.warn("Scoreboard names not sent: court device unavailable; will retry", {
        courtId,
        attempt: st.attempts,
      });
    }
  }

  private guard(courtId: string, fn: () => void): void {
    try {
      fn();
    } catch (error) {
      this.logger.warn("Scoreboard names forwarding errored", {
        courtId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
