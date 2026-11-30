import { Logger } from "../interfaces/Logger";

/** The one capability this needs from the court device (SerialHighlightListener). */
export interface NamesSink {
  sendNames(courtId: string, sideA: string, sideB: string): boolean;
}

/**
 * Sends a court's team names to its PHYSICAL scoreboard while its stream runs.
 *
 * ── IN SIMPLE WORDS ──
 * The score_board row in Supabase already carries red_team / blue_team (the
 * overlay draws them). Whenever we see that row, we make the names safe for the
 * Arduino and send them down the ESP32 serial link — but only when they changed.
 * When the court's stream ends we send empty names, so the board goes back to
 * its normal display.
 *
 * ── WHY THE DEDUPE (change at your peril) ──
 * Every score the board reports is forwarded to the backend, which writes this
 * SAME row, so every point comes back to us as an UPDATE with the names
 * unchanged. Without dedupe every point would re-send names over the slowest,
 * most fragile hop in the system (the ESP8266↔Arduino SoftwareSerial link).
 *
 * ── WHY "SENT" IS ONLY MARKED ON A SUCCESSFUL WRITE ──
 * If the serial port is down, the names are not marked sent, so the next UPDATE
 * (the next point) tries again. No timers needed.
 *
 * ── WHY THE SANITISING ──
 * The Arduino has 2KB of RAM and a 96-byte line buffer for "NAMES|<A>|<B>", an
 * ASCII-only panel font, and uses "|" as its field separator. Each side is
 * capped at MAX_NAME_CHARS so the whole line always fits ("NAMES|" + 40 + "|" +
 * 40 = 87).
 *
 * ── DO NOT ──
 * - Do NOT throw. A names failure must never disturb the stream or overlay.
 * - Do NOT send the overlay's "TEAM A"/"TEAM B" placeholders: a missing name
 *   is sent as empty, which the board treats as "no names".
 */
export const MAX_NAME_CHARS = 40;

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

export class ScoreboardNamesForwarder {
  /** Last pair successfully handed to the port, per court. */
  private readonly lastSentByCourt = new Map<string, string>();

  constructor(
    private readonly sink: NamesSink,
    private readonly logger: Logger
  ) {}

  /**
   * Feed a court's current names. `red`/`blue` both null means the court's
   * stream ended: clear the board (if we ever sent it anything).
   */
  public handle(courtId: string, red: string | null, blue: string | null): void {
    try {
      if (red === null && blue === null) {
        this.clear(courtId);
        return;
      }

      const sideA = sanitizeScoreboardName(red);
      const sideB = sanitizeScoreboardName(blue);
      const fingerprint = `${sideA}|${sideB}`;

      // Empty names on a court's first update are still sent (as empty): if an
      // earlier session crashed before clearing, the board is still showing
      // the previous players and this is what wipes them.
      if (this.lastSentByCourt.get(courtId) === fingerprint) return;

      if (this.sink.sendNames(courtId, sideA, sideB)) {
        this.lastSentByCourt.set(courtId, fingerprint);
        this.logger.info("Scoreboard names sent", { courtId, sideA, sideB });
      } else {
        this.logger.warn("Scoreboard names not sent: court device unavailable; will retry on next update", {
          courtId,
        });
      }
    } catch (error) {
      this.logger.warn("Scoreboard names forwarding errored", {
        courtId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private clear(courtId: string): void {
    if (!this.lastSentByCourt.has(courtId)) return;
    // Forget the court either way: the next stream starts from a clean slate.
    this.lastSentByCourt.delete(courtId);
    if (this.sink.sendNames(courtId, "", "")) {
      this.logger.info("Scoreboard names cleared", { courtId });
    } else {
      this.logger.warn("Scoreboard names not cleared: court device unavailable", { courtId });
    }
  }
}
