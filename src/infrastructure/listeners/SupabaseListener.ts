import { SupabaseService } from "../services/SupabaseService";
import * as fs from "fs/promises";
import * as path from "path";

import { createCanvas } from "@napi-rs/canvas";

/**
 * Supabase Real-time Listener
 * Listens to changes on a configurable table in Supabase
 * Uses a single channel with event routing to separate handlers
 */
export class SupabaseListener {
  private supabaseService: SupabaseService;
  private channelName: string;
  private tableName: string;
  private enabled: boolean;
  private readonly scoreImageDir: string;
  private lastRenderedTextByCourt: Map<string, string> = new Map();
  // One promise chain per court, so overlay writes for the SAME court run strictly
  // one-after-another. This is the load-bearing fix for the 8 Oct 2026 outage:
  // two score updates arriving together both raced on the single `<court>.png.tmp`
  // file — the first rename consumed it, the second threw ENOENT, and that
  // rejection reached the process-level handler and exited the WHOLE streamer.
  // Serialising per court means two writes can never touch the temp file at once,
  // and scores always land in order (no older score overwriting a newer one).
  private writeChainByCourt: Map<string, Promise<void>> = new Map();
  // Optional consumers for sending names to the physical scoreboard: the RAW
  // team-name columns (null = column missing/not text, never a "TEAM A"
  // placeholder), and — separately — the end of a court's subscription.
  private teamNamesListener:
    | ((courtId: string, red: string | null, blue: string | null) => void)
    | null = null;
  private courtEndedListener: ((courtId: string) => void) | null = null;
  // How many LIVE updates each court has had: a current-score read during which
  // this changed is older than what is on screen and is dropped. A counter, not
  // a clock time: the wall clock can step back (an NTP correction) and let an
  // older read through (CodeRabbit review 2026-11-30).
  private liveRevisionByCourt: Map<string, number> = new Map();
  // Courts that had a live score since they were (re)subscribed: only those get
  // the catch-up read (see loadCurrentScore).
  private liveThisSession: Set<string> = new Set();
  // Only the newest current-score read per court may draw.
  private readSeqByCourt: Map<string, number> = new Map();
  // Bumped each time a court is subscribed (a stream starts). Async work that
  // began under an earlier session — a stop's cleanup, a names read — checks it
  // after its await and stands down if a newer session has started meanwhile.
  // Stream start and stop events run in parallel, so a stop and the next start
  // of the same court can overlap (Hamza's probe, 2026-12-01).
  private sessionByCourt: Map<string, number> = new Map();
  // Only the newest names read per court may send (there are several per
  // subscribe: at subscribe, at SUBSCRIBED, and after each reconnect).
  private namesReadSeqByCourt: Map<string, number> = new Map();

  constructor(channelName: string, tableName: string) {
    this.supabaseService = SupabaseService.getInstance();
    this.channelName = channelName;
    this.tableName = tableName;
    this.enabled = this.supabaseService.isEnabled();
    this.scoreImageDir = path.resolve("./public/overlays");
  }

  /**
   * Receive each court's raw team names: on subscribe (from the current row)
   * and on every UPDATE. A missing name arrives as null — it means "no name",
   * NOT "stream ended" (that is onCourtEnded). The overlay is unaffected; a
   * throwing listener is caught and logged.
   */
  public onTeamNames(
    listener: (courtId: string, red: string | null, blue: string | null) => void,
  ): void {
    this.teamNamesListener = listener;
  }

  /** Called once when a court's subscription ends (its stream stopped). */
  public onCourtEnded(listener: (courtId: string) => void): void {
    this.courtEndedListener = listener;
  }

  private emitTeamNames(courtId: string, red: unknown, blue: unknown): void {
    if (!this.teamNamesListener) return;
    try {
      this.teamNamesListener(
        courtId,
        typeof red === "string" ? red : null,
        typeof blue === "string" ? blue : null,
      );
    } catch (err) {
      console.error(`❌ Team names listener failed for court ${courtId}:`, err);
    }
  }

  /**
   * Realtime only delivers UPDATEs, so names already on the row when a stream
   * starts would otherwise wait for the first score change. Read them at
   * subscribe, and again after every successful (re)subscribe, so names changed
   * while the link was down arrive without waiting for a point.
   * Fail-soft: any error just means the first UPDATE delivers them instead.
   *
   * A read that finishes late is dropped (never sent) when, meanwhile:
   * - the court was unsubscribed: it would put the previous players back on
   *   the board after the stop's clear;
   * - a newer session started: that session's own read decides;
   * - a live UPDATE arrived: it carries newer names than this read;
   * - a newer names read started: it saw the row later. Without this, a slow
   *   read from before a name change can land after a fast later one and put
   *   the old names back (Hamza's probe, 2026-12-01).
   */
  private async fetchInitialTeamNames(courtId: string, channelName: string): Promise<void> {
    if (!this.teamNamesListener) return;
    const sessionAtAsk = this.sessionByCourt.get(courtId) ?? 0;
    const revisionAtAsk = this.liveRevisionByCourt.get(courtId) ?? 0;
    const seq = (this.namesReadSeqByCourt.get(courtId) ?? 0) + 1;
    this.namesReadSeqByCourt.set(courtId, seq);
    try {
      const client = this.supabaseService.getClient?.();
      if (!client) return;
      const { data, error } = await client
        .from(this.tableName)
        .select("red_team, blue_team")
        .eq("court_id", courtId)
        .maybeSingle();
      if (error || !data) return;
      if ((this.sessionByCourt.get(courtId) ?? 0) !== sessionAtAsk) return;
      if (!this.supabaseService.isChannelActive(channelName)) return;
      if ((this.liveRevisionByCourt.get(courtId) ?? 0) !== revisionAtAsk) return;
      if (this.namesReadSeqByCourt.get(courtId) !== seq) return; // a newer read was started
      const row = data as Record<string, unknown>;
      this.emitTeamNames(courtId, row["red_team"], row["blue_team"]);
    } catch (err) {
      console.error(`❌ Initial team names fetch failed for court ${courtId}:`, err);
    }
  }

  /**
   * Subscribe to score updates for a specific court
   */
  public subscribeToCourt(courtId: string): void {
    if (!this.enabled) return;

    const channelName = `${this.channelName}-${courtId}`;
    const filter = `court_id=eq.${courtId}`;

    // Idempotent subscribe: if a live channel already exists for this court, do
    // NOT open a second one. Two channels on the same filter (court_id=eq.X) each
    // deliver every UPDATE, so the overlay renders twice per score — the duplicate
    // delivery seen in the 8 Oct incident (two identical UPDATE events at the same
    // timestamp). subscribeToTable's own "remove old, add new" path cannot prevent
    // this on its own: it removes the old channel WITHOUT awaiting, leaving a brief
    // window where both are live. Skipping here closes that window at the source.
    //
    // The live channel is kept, but this is still a NEW session (a new stream,
    // or a restart whose old stop has not unsubscribed yet: the old stream is
    // marked stopped before its ffmpeg exits, so the next start can finish
    // first). So bump the session (the old stop, holding the old number,
    // then stands down instead of unsubscribing this stream), reset the
    // per-session render state, and read the names.
    if (this.supabaseService.isChannelActive(channelName)) {
      console.log(`↩️  Already subscribed to court ${courtId}; keeping the channel for the new session`);
      this.beginSession(courtId);
      void this.fetchInitialTeamNames(courtId, channelName);
      return;
    }

    // Drop any cached render text from a previous session on this court so the
    // first update after (re)subscribing always redraws the (freshly reset)
    // transparent overlay, even if the score happens to match the old one.
    this.beginSession(courtId);

    console.log(`🎯 Subscribing to Supabase updates for court: ${courtId}`);

    this.supabaseService.subscribeToTable(
      channelName,
      this.tableName,
      this.handleAllEvents.bind(this),
      "UPDATE",
      "public",
      filter,
      0,
      // returns the read's promise (it never rejects); the service ignores it
      () => {
        void this.fetchInitialTeamNames(courtId, channelName);
        return this.loadCurrentScore(courtId, channelName);
      }
    );

    // Also now, not only once subscribed: the names should not wait on a slow
    // or failing subscribe. Repeats of the same names are deduped downstream.
    void this.fetchInitialTeamNames(courtId, channelName);
  }

  /** A stream on this court starts: a new session, fresh per-session state. */
  private beginSession(courtId: string): void {
    this.lastRenderedTextByCourt.delete(courtId);
    this.liveThisSession.delete(courtId);
    this.sessionByCourt.set(courtId, (this.sessionByCourt.get(courtId) ?? 0) + 1);
  }

  /**
   * The court's current session number. A stop reads it BEFORE it stops the
   * stream and hands it to unsubscribeFromCourt, so a start that completes
   * in between is not torn down by the old stop.
   */
  public courtSession(courtId: string): number {
    return this.sessionByCourt.get(courtId) ?? 0;
  }

  /**
   * After a successful (re)subscribe, read this court's current row once and draw
   * it, so a stream whose score link dropped catches up on the points it missed
   * instead of showing the old score until the next point (2026-11-30).
   *
   * Only for a court that already had a live score in this session: a stream
   * STARTS with a transparent scoreboard on purpose, so a stale score from a
   * previous match never shows (commit 264ad2d, NodeFFmpegService), and the saved
   * row at stream start may be that previous match (review 2026-11-30).
   * Also dropped when a live update arrived after the read began (that one is
   * newer), when a newer read for the court was started, or when the court was
   * unsubscribed meanwhile. Never throws.
   */
  private async loadCurrentScore(courtId: string, channelName: string): Promise<void> {
    if (!this.liveThisSession.has(courtId)) return;
    const revisionAtAsk = this.liveRevisionByCourt.get(courtId) ?? 0;
    const seq = (this.readSeqByCourt.get(courtId) ?? 0) + 1;
    this.readSeqByCourt.set(courtId, seq);
    try {
      const { data, error } = await this.supabaseService
        .getClient()
        .from(this.tableName)
        .select("*")
        .eq("court_id", courtId)
        .limit(1);
      if (error) {
        console.warn(`⚠️  Could not read the current score for court ${courtId}: ${error.message}`);
        return;
      }
      const row = Array.isArray(data) ? data[0] : null;
      if (!row) return;
      if ((this.liveRevisionByCourt.get(courtId) ?? 0) !== revisionAtAsk) return;
      if (this.readSeqByCourt.get(courtId) !== seq) return; // a newer read was started
      if (!this.supabaseService.isChannelActive(channelName)) return;
      if (!this.liveThisSession.has(courtId)) return; // unsubscribed (and maybe resubscribed) meanwhile
      console.log(`📥 Current score read for court ${courtId} after subscribing`);
      this.handleAllEvents({ eventType: "CURRENT", new: row });
    } catch (e) {
      console.warn(`⚠️  Could not read the current score for court ${courtId}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * Unsubscribe from score updates for a specific court
   */
  public async unsubscribeFromCourt(courtId: string, sessionAtStop?: number): Promise<void> {
    if (!this.enabled) return;

    const channelName = `${this.channelName}-${courtId}`;
    
    if (!this.supabaseService.isChannelActive(channelName)) {
      return;
    }

    // The stop began under an older session: a new stream on this court has
    // started since (and is using this channel). Leave it running.
    if (sessionAtStop !== undefined && this.courtSession(courtId) !== sessionAtStop) {
      console.log(`↪️  Court ${courtId} has a newer stream than this stop; keeping its subscription`);
      return;
    }

    console.log(`🛑 Unsubscribing from Supabase updates for court: ${courtId}`);
    sessionAtStop = this.courtSession(courtId);
    await this.supabaseService.unsubscribe(channelName);

    // A new stream on this court started while we were unsubscribing (stop and
    // start events run in parallel). Everything below belongs to the OLD
    // session: clearing the names now would blank the new stream's board until
    // its first point, and the render cache / live flag are the new session's.
    // Do NOT instead move courtEnded before the await: a late UPDATE from the
    // closing channel would then resend the old names after the clear.
    if ((this.sessionByCourt.get(courtId) ?? 0) !== sessionAtStop) {
      console.log(`↪️  Court ${courtId} was resubscribed during unsubscribe; leaving the new session alone`);
      return;
    }

    // Drop this court's cached render text so the first update after a later
    // resubscribe always redraws the (freshly reset) overlay.
    //
    // We deliberately do NOT delete the write chain here. A write may still be in
    // flight, and the chain tail must stay reachable so that a write enqueued after a
    // resubscribe chains BEHIND it rather than starting a fresh, parallel chain. If we
    // dropped it here, a stop + immediate resubscribe could run the old in-flight write
    // and the new write at the same time — both renaming the same `<court>.png.tmp`
    // file, which is exactly the race this PR removes. The chain cleans itself up once
    // it drains (see enqueueScoreWrite), so there is nothing to free here.
    this.lastRenderedTextByCourt.delete(courtId);
    this.liveThisSession.delete(courtId);

    // The stream is over: clear the names off the physical scoreboard so the
    // next booking never shows the previous players.
    if (this.courtEndedListener) {
      try {
        this.courtEndedListener(courtId);
      } catch (err) {
        console.error(`❌ Court-ended listener failed for court ${courtId}:`, err);
      }
    }
  }

  /**
   * Handle UPDATE events from Supabase
   */
  private handleAllEvents(payload: any): void {
    const live = payload?.eventType !== "CURRENT";
    if (live) console.log("✏️  UPDATE event received");
    const record = payload?.new;
    const courtOf = record?.court_id;
    if (live && typeof courtOf === "string") {
      this.liveRevisionByCourt.set(courtOf, (this.liveRevisionByCourt.get(courtOf) ?? 0) + 1);
      this.liveThisSession.add(courtOf);
    }
    if (record && typeof courtOf === "string") {
      // Raw columns, not extractScore's display placeholders. Independent of
      // the score fields: a row with names but a malformed score still counts.
      // Also from the catch-up read (eventType CURRENT): names that changed
      // while the link was down reach the board too; unchanged ones are deduped.
      this.emitTeamNames(courtOf, record["red_team"], record["blue_team"]);
    }
    const score = this.extractScore(payload.new);
    if (!score) {
      return;
    }
    this.enqueueScoreWrite(score);
  }

  /**
   * Queue a score-overlay write, serialised per court and guarded against failure.
   *
   * ── WHY THIS EXISTS (change at your peril) ──
   * writeScoreImage renders to one fixed temp file per court (`<court>.png.tmp`)
   * and renames it into place. Firing two of them at once for the same court
   * raced on that temp file: the losing rename threw ENOENT, and — called
   * fire-and-forget — that became an unhandled rejection that exited the WHOLE
   * streamer (8 Oct 2026 outage, 18 crashes in a day).
   *
   * Two guards here, both load-bearing:
   *  - serialise: each court's writes are chained, so only one runs at a time.
   *    No temp-file collision, and scores land in order (a slower older write can
   *    never finish last and leave a stale scoreboard on screen).
   *  - catch: an overlay write failing must NEVER reach the process. We log it and
   *    move on; the next update redraws. This alone turns a stream-killing crash
   *    into a logged warning.
   */
  private enqueueScoreWrite(score: {
    courtId: string;
    left: string;
    right: string;
    leftGames: string;
    rightGames: string;
    leftTeam: string;
    rightTeam: string;
  }): void {
    const run = () =>
      this.writeScoreImage(
        score.courtId,
        score.left,
        score.right,
        score.leftGames,
        score.rightGames,
        score.leftTeam,
        score.rightTeam,
      ).catch((err) => {
        console.error(
          `❌ Score overlay write failed for court ${score.courtId}; skipping this update:`,
          err,
        );
      });

    // Chain after this court's previous write. `run` always resolves (it catches),
    // so the chain never rejects and a failed write can't break the writes after it.
    const prev =
      this.writeChainByCourt.get(score.courtId) ?? Promise.resolve();
    const next = prev.then(run);
    this.writeChainByCourt.set(score.courtId, next);

    // Let the chain drop itself once it has fully drained — but ONLY if nothing new was
    // queued behind it (i.e. this is still the tail). Keeping the entry alive until it
    // settles is what preserves per-court serialisation across an unsubscribe +
    // resubscribe: a write still in flight when the court is torn down stays the tail,
    // so the next write chains behind it instead of racing it on the shared temp file.
    // Deleting only when still-current also stops the map leaking one settled promise
    // per court for the life of the process.
    void next.then(() => {
      if (this.writeChainByCourt.get(score.courtId) === next) {
        this.writeChainByCourt.delete(score.courtId);
      }
    });
  }

  private extractScore(record: Record<string, unknown>): {
    courtId: string;
    left: string;
    right: string;
    leftGames: string;
    rightGames: string;
    leftTeam: string;
    rightTeam: string;
  } | null {
    const courtId = record["court_id"];
    const leftValue = record["red_score"];
    const rightValue = record["blue_score"];
    const leftGamesValue = record["red_games"];
    const rightGamesValue = record["blue_games"];
    const leftTeamValue = record["red_team"];
    const rightTeamValue = record["blue_team"];

    if (
      typeof courtId !== "string" ||
      leftValue === undefined ||
      rightValue === undefined ||
      leftGamesValue === undefined ||
      rightGamesValue === undefined
    ) {
      return null;
    }

    // Team names are optional: older rows / other tables may not carry them,
    // so fall back to the previous generic labels when absent or blank.
    const leftTeam =
      typeof leftTeamValue === "string" && leftTeamValue.trim()
        ? leftTeamValue.trim()
        : "TEAM A";
    const rightTeam =
      typeof rightTeamValue === "string" && rightTeamValue.trim()
        ? rightTeamValue.trim()
        : "TEAM B";

    return {
      courtId,
      left: String(leftValue),
      right: String(rightValue),
      leftGames: String(leftGamesValue),
      rightGames: String(rightGamesValue),
      leftTeam,
      rightTeam,
    };
  }

  private async writeScoreImage(
    courtId: string,
    leftScore: string,
    rightScore: string,
    leftGames: string,
    rightGames: string,
    leftTeam: string,
    rightTeam: string,
  ): Promise<void> {
    const width = 420;
    const height = 120;

    const text = `${leftTeam}|${rightTeam} ${leftScore}-${rightScore} ${leftGames}-${rightGames}`;
    if (text === this.lastRenderedTextByCourt.get(courtId)) {
      return;
    }

    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');

    // Make transparent background
    ctx.clearRect(0, 0, width, height);

    // Color definitions
    const bgMain = "#010211"; // Dropshot black
    const redAccent = "#f8041d"; // Dropshot red
    const whiteBorder = "#FFFFFF";

    // Parallelogram properties
    const slantX = 12; // Amount of horizontal shift
    const redWidth = 8;
    
    // Draw red accent left border
    ctx.beginPath();
    ctx.moveTo(slantX, 0);
    ctx.lineTo(slantX + redWidth, 0);
    ctx.lineTo(redWidth, height);
    ctx.lineTo(0, height);
    ctx.closePath();
    ctx.fillStyle = redAccent;
    ctx.fill();

    // Draw main background
    const bgStartX = slantX + redWidth;
    const bgEndX = width;
    const bgBotStartX = redWidth;
    const bgBotEndX = width - slantX;
    
    ctx.beginPath();
    ctx.moveTo(bgStartX, 0);
    ctx.lineTo(bgEndX, 0);
    ctx.lineTo(bgBotEndX, height);
    ctx.lineTo(bgBotStartX, height);
    ctx.closePath();
    ctx.fillStyle = bgMain;
    ctx.fill();

    // The line widths
    const lineWidth = 2;
    ctx.strokeStyle = whiteBorder;
    ctx.lineWidth = lineWidth;

    // Draw horizontal separator
    ctx.beginPath();
    ctx.moveTo(slantX / 2 + redWidth, height / 2); // Middle roughly aligned to slant
    ctx.lineTo(width - slantX / 2, height / 2);
    ctx.stroke();

    // Measurements for columns
    const hasGames = leftGames !== "|" && rightGames !== "|";
    const namesWidth = 240;
    let pointsWidth = 90;
    let gamesWidth = 0;
    
    if (hasGames) {
        gamesWidth = width - namesWidth - pointsWidth;
    } else {
        // Distribute remaining space to points if no games
        pointsWidth = width - namesWidth;
    }

    // Draw vertical separators matching the slant
    const drawSlantedLine = (xOffset: number) => {
        ctx.beginPath();
        ctx.moveTo(slantX + xOffset, 0);
        ctx.lineTo(xOffset, height);
        ctx.stroke();
    };

    drawSlantedLine(namesWidth);
    if (hasGames) {
        drawSlantedLine(namesWidth + pointsWidth);
    }

    // Typography
    ctx.fillStyle = "#FFFFFF";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";

    // Team Names
    ctx.font = "300 28px sans-serif";
    const namePad = 40;
    // Clamp names to the width of the names column (up to the first slanted
    // separator) so a long name is ellipsized instead of bleeding over the
    // points/games columns. 8px right gap keeps it clear of the divider.
    const maxNameWidth = namesWidth - namePad - 8;
    const leftName = this.truncateToWidth(ctx, leftTeam.toUpperCase(), maxNameWidth);
    const rightName = this.truncateToWidth(ctx, rightTeam.toUpperCase(), maxNameWidth);
    ctx.fillText(leftName, namePad, height / 4 + 2);
    ctx.fillText(rightName, namePad - (slantX / 2), 3 * height / 4 + 2);

    // Points
    ctx.textAlign = "center";
    ctx.font = "500 42px sans-serif";
    const p1CenterX = namesWidth + pointsWidth / 2 + slantX / 2;
    const p2CenterX = namesWidth + pointsWidth / 2;
    ctx.fillText(leftScore, p1CenterX, height / 4 + 4);
    ctx.fillText(rightScore, p2CenterX, 3 * height / 4 + 4);

    // Games
    if (hasGames) {
        ctx.font = "400 36px sans-serif";
        const g1CenterX = namesWidth + pointsWidth + gamesWidth / 2 + slantX / 2;
        const g2CenterX = namesWidth + pointsWidth + gamesWidth / 2;
        ctx.fillText(leftGames, g1CenterX, height / 4 + 2);
        ctx.fillText(rightGames, g2CenterX, 3 * height / 4 + 2);
    }

    const scoreImagePath = this.getScoreImagePath(courtId);
    await fs.mkdir(path.dirname(scoreImagePath), { recursive: true });
    const buffer = canvas.encodeSync('png');
    
    // One fixed temp path per court is safe ONLY because writes are serialised per
    // court (see enqueueScoreWrite) — nothing else is touching this file right now.
    const tempPath = `${scoreImagePath}.tmp`;
    await fs.writeFile(tempPath, buffer);
    await fs.rename(tempPath, scoreImagePath);

    // Mark this score rendered only AFTER it has landed on disk. Serialisation
    // means the court's next update runs after this line, so an identical score is
    // correctly skipped by the guard above — while a write that FAILED never marks
    // itself done (the error is caught in enqueueScoreWrite), so it simply redraws
    // on the next update instead of being silently suppressed. This is why the
    // marker stays here and is not moved before the awaits.
    this.lastRenderedTextByCourt.set(courtId, text);
  }

  /**
   * Trim `text` with a trailing ellipsis until it fits within `maxWidth` at the
   * context's current font. Returns the text unchanged when it already fits.
   */
  private truncateToWidth(
    ctx: { measureText(text: string): { width: number } },
    text: string,
    maxWidth: number,
  ): string {
    if (ctx.measureText(text).width <= maxWidth) {
      return text;
    }
    const ellipsis = "…";
    let truncated = text;
    while (
      truncated.length > 0 &&
      ctx.measureText(truncated + ellipsis).width > maxWidth
    ) {
      truncated = truncated.slice(0, -1);
    }
    return truncated.length > 0 ? truncated + ellipsis : ellipsis;
  }

  private getScoreImagePath(courtId: string): string {
    return path.join(this.scoreImageDir, `${courtId}.png`);
  }

  /**
   * Stop listening to table changes
   */
  public async stop(): Promise<void> {
    if (!this.enabled) {
      return;
    }

    console.log("🛑 Stopping Supabase listener...");
    await this.supabaseService.unsubscribeAll();
    console.log("✅ All channels unsubscribed");
  }
}
