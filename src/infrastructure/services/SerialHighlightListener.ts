import { EventEmitter } from "events";
import * as fs from "fs";
import type { SerialPort as SerialPortInstance } from "serialport";
import type { ReadlineParser as ReadlineParserInstance } from "@serialport/parser-readline";
import {
  CourtScoreSignal,
  HighlightSignal,
  HighlightSignalSource,
} from "../../domain/services/HighlightSignalSource";
import { Logger } from "../../application/interfaces/Logger";

/**
 * Reads the ESP32's USB-serial output to detect whether the highlight hardware
 * is attached and alive (presence detection). Presence drives automatic
 * enablement of the highlight buffer — see HighlightSignalSource.
 *
 * ── IN SIMPLE WORDS ──
 * The court ESP32 plugs into the box over USB and prints one JSON object per
 * line — a heartbeat every 5s, score updates, logs, and a `button` packet when
 * someone presses the physical highlight button. This class keeps the serial
 * port open and notes the last time it heard a valid line. If we've heard the
 * device recently, it's "present" and the box should record highlights; if the
 * box has no ESP32, we never hear it and `isDevicePresent()` stays false.
 *
 * Protocol contract: docs/esp32/STREAMER_INTEGRATION.md (authoritative — the
 * desk harness in lib/esp-serial-com is NOT the spec; it only pretty-prints
 * three of the four types).
 *
 * ── BUSINESS RULES ──
 * - Highlight capture is enabled per-box by HARDWARE PRESENCE (decision
 *   2026-07-18): a box with the ESP32 attached records the buffer; one without
 *   never does. `isDevicePresent()` is that signal.
 * - Presence is proven by the ESP32's own heartbeat, emitted every 5s
 *   unconditionally (needs no mesh, no court). Freshness window = 15s
 *   (tolerate 3 missed beats).
 * - A highlight is a `{"type":"button","event":"press"}` packet. It comes from
 *   a SEPARATE ESP8266 to the scoreboard one, on its own power and mesh nodeId,
 *   provisioned with the same courtId — that shared court ID is what correlates
 *   a press with the court it happened on.
 * - COURT FILTERING IS MANDATORY. All units share one set of mesh credentials,
 *   so at a venue with two courts in WiFi range this ESP32 relays the other
 *   court's traffic verbatim (the firmware does no filtering — by design; the
 *   spec puts it on the streamer). The courtId rides on HighlightSignal and is
 *   matched downstream before any clip is cut.
 *
 * ── WHY IT'S BUILT THIS WAY (change at your peril) ──
 * - Presence is CONTENT-based (a recognized packet seen recently), not merely
 *   port-open-based: an open port proves nothing about what's on the other end,
 *   so trusting it would let an unrelated serial gadget switch on the buffer.
 *   Content-gating means a wrong/other device reads as absent (no false
 *   positive) and we don't need the ESP32's USB vendor/product id (unconfirmed)
 *   to identify it. The ONE bounded exception is a short post-open grace (see
 *   OPEN_GRACE_MS) that bridges the gap before the first heartbeat on a fresh
 *   boot; it expires quickly and then content-gating governs.
 * - The native `serialport` module is loaded defensively (lazy require in a
 *   try/catch). If it can't load on a given box, highlights just stay off
 *   forever — the live streaming app must never fail to boot over this.
 *
 * ── DO NOT ──
 * - Do NOT make `isDevicePresent()` throw or do I/O — it's on the stream-start
 *   hot path. It is a couple of timestamp comparisons.
 * - Do NOT treat port-open as *durable* presence (only the bounded grace).
 * - Do NOT let a serial error/disconnect crash the process — port AND parser
 *   errors are handled and route to a backoff reconnect (mirrors NodeSSEService).
 *
 * ── SILENT PORT WATCHDOG ──
 * An open port can stay silent forever: after a venue power cut (Padel
 * Central, 21 Oct 2026, twice) the box rebooted, opened /dev/ttyUSB0, and the
 * ESP32 sent nothing — no heartbeat, no scores — until someone restarted the
 * streamer. A restart closes and reopens the port (which also resets the
 * ESP32 through the USB adapter); that is what brought it back every time.
 * So: if the port is open but no valid line has arrived for SILENCE_REOPEN_MS
 * (4 missed heartbeats), close it and reopen it via the normal reconnect path.
 * Repeated silent reopens back off (doubling, capped) so a non-ESP32 serial
 * device on the box doesn't churn forever; any valid line resets it.
 *
 * ── WHAT IT LOGS ABOUT THE BOARDS (Hassan 2026-11-30) ──
 * "Scoreboard & button logs are never logged, there is no way to know if
 * they're connected / working, or not." Until then only the FIRST line after
 * silence and button presses were logged, so a scoreboard (ARDUINO), its relay
 * (ESP8266) or a button node could be dead for hours with nothing in the log.
 * Now, kept small because every line is also shipped to the backend:
 * - a board (source + courtId) appearing, or coming back after BOARD_QUIET_MS:
 *   "ESP32 board seen"; one that stops heart-beating: "ESP32 board went quiet";
 * - every score that differs from that court's last one ("ESP32 score
 *   received"); the board resends its score every few seconds, repeats are
 *   only counted;
 * - every `log` packet from the boards (identical repeats within a minute are
 *   counted, not repeated; at most 5 lines per board per minute and 60 per
 *   hour, the rest counted in the summary), except names lines: those keep
 *   their own "Scoreboard names report from court hardware" line, every one,
 *   because they are the only trace a names send landed (see handleNamesReport);
 * - a board that keeps coming and going (3 quiet spells in an hour) is then
 *   only listed as flapping in the summary;
 * - nothing is called quiet while the USB port itself is down;
 * - once a minute while the port is open, a count of what each board sent
 *   ("ESP32 serial summary"): a board missing from it is not talking.
 * Heartbeats themselves (every 5 s per board) are only counted.
 */

// The ESP32 heartbeats every 5s (esp32-leader.ino). Allow ~3 missed beats
// before declaring the device gone, so a single dropped line doesn't flap.
const PRESENCE_FRESHNESS_MS = 15_000;

// Bounded startup grace: a freshly-opened matched device counts as present for
// just over one heartbeat interval, to bridge the window before the first
// heartbeat on a cold boot. After this, only real traffic keeps it present.
const OPEN_GRACE_MS = 7_000;

// Silent-port watchdog: reopen after this long with the port open and no valid
// line (4 missed 5s heartbeats). Doubles per consecutive silent reopen, capped.
const SILENCE_REOPEN_MS = 20_000;
const SILENCE_REOPEN_MAX_MS = 5 * 60_000;
const SILENCE_CHECK_MS = 5_000;

// Board logging (see class doc): a board is "quiet" after this long without a
// heartbeat (6 missed 5 s beats), and the per-board count is logged this often.
const BOARD_QUIET_MS = 30_000;
const SUMMARY_EVERY_MS = 60_000;
// An identical `log` packet from the same board is printed at most this often,
// and one board prints at most this many log lines per summary period and per
// hour (a faulty wire can make a board send a distinct garbage line every few ms;
// every printed line is also shipped to the backend: at most ~1,400 a day per
// board). The rest is counted in the summary.
const LOG_REPEAT_MS = 60_000;
const LOGS_PER_BOARD_PER_PERIOD = 5;
const LOGS_PER_BOARD_PER_HOUR = 60;
const HOUR_MS = 60 * 60_000;
// A board that goes quiet this many times within FLAP_WINDOW_MS (e.g. a
// neighbour court's node at the edge of mesh range) stops getting seen/quiet
// lines; it is listed as flapping in the summary instead.
const FLAPS_BEFORE_MUTE = 3;
const FLAP_WINDOW_MS = 60 * 60_000;

// Reconnect backoff bounds (mirror NodeSSEService.scheduleRetry).
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

export class SerialHighlightListener
  extends EventEmitter
  implements HighlightSignalSource
{
  private port: SerialPortInstance | null = null;
  private parser: ReadlineParserInstance | null = null;
  private lastTrafficAtMs = 0;
  private portOpenedAtMs = 0;
  private started = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;
  private triggerTimer: NodeJS.Timeout | null = null;
  // Last `seq` seen on a button packet, to spot presses lost in mesh transit.
  private lastButtonSeq: number | undefined;
  // Silent-port watchdog state.
  private watchdogTimer: NodeJS.Timeout | null = null;
  private silentReopens = 0;
  private openPath = "";
  // Board logging state (see class doc).
  private boards = new Map<string, { source: string; courtId?: string; lastMs: number; quiet: boolean; quietAt: number[] }>();
  private logsThisPeriod = new Map<string, number>();
  private logsThisHour = new Map<string, { since: number; n: number }>();
  private lastScoreTextByCourt = new Map<string, string>();
  private lastLogAtByText = new Map<string, number>();
  private counts = this.emptyCounts();
  private lastSummaryAtMs = Date.now();

  // Native serial libs, lazily required in start(). Null when unavailable, in
  // which case the listener is inert and isDevicePresent() stays false.
  private serialLib: typeof import("serialport") | null = null;
  private parserLib: typeof import("@serialport/parser-readline") | null = null;

  constructor(
    private readonly portPath: string, // "auto" or an explicit device path
    private readonly baudRate: number,
    private readonly logger: Logger,
    // Debug/test only (default off): force presence true, and/or fire a
    // highlight whenever `triggerFile` appears on disk — so the pipeline can be
    // exercised on a box without the ESP32 button hardware.
    private readonly forcePresent: boolean = false,
    private readonly triggerFile: string = "",
    // Watchdog and board-logging timings; overridable for tests only.
    private readonly watchdog: { silenceMs: number; maxSilenceMs: number; checkMs: number; quietMs?: number; summaryMs?: number } = {
      silenceMs: SILENCE_REOPEN_MS,
      maxSilenceMs: SILENCE_REOPEN_MAX_MS,
      checkMs: SILENCE_CHECK_MS,
    }
  ) {
    super();
  }

  public onHighlight(listener: (signal: HighlightSignal) => void): void {
    this.on("highlight", listener);
  }

  public onScore(listener: (signal: CourtScoreSignal) => void): void {
    this.on("score", listener);
  }

  public onCourtTraffic(listener: (courtId: string) => void): void {
    this.on("courtTraffic", listener);
  }

  public onNamesConfirmed(
    listener: (courtId: string, sideA: string, sideB: string) => void
  ): void {
    this.on("namesConfirmed", listener);
  }

  /** See HighlightSignalSource.sendNames. */
  public sendNames(courtId: string, sideA: string, sideB: string): boolean {
    const port = this.port;
    if (!port || !port.isOpen) return false;
    try {
      // An empty side goes out as null: that is the protocol's documented clear
      // (STREAMER_INTEGRATION.md, "send sideA/sideB as null or omit them").
      const line = JSON.stringify({
        type: "names",
        courtId,
        sideA: sideA === "" ? null : sideA,
        sideB: sideB === "" ? null : sideB,
      });
      // The leader reads newline-terminated JSON (esp32-leader handleSerialDownlink).
      port.write(line + "\n", (err) => {
        if (err) {
          this.logger.warn("Scoreboard names write failed", {
            courtId,
            error: err.message,
          });
        }
      });
      return true;
    } catch (error) {
      this.logger.warn("Scoreboard names write threw", {
        courtId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  public start(): void {
    if (this.started) return;
    this.started = true;

    this.startTriggerFileWatch();

    try {
      this.serialLib = require("serialport") as typeof import("serialport");
      this.parserLib = require("@serialport/parser-readline") as typeof import("@serialport/parser-readline");
    } catch (error) {
      this.logger.warn(
        "serialport module unavailable; highlight hardware detection disabled",
        { error: error instanceof Error ? error.message : String(error) }
      );
      return;
    }

    this.watchdogTimer = setInterval(() => this.tick(), this.watchdog.checkMs);
    void this.openPort();
  }

  public stop(): void {
    this.started = false;
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.triggerTimer) {
      clearInterval(this.triggerTimer);
      this.triggerTimer = null;
    }
    this.teardownPort();
    this.lastTrafficAtMs = 0;
  }

  // Debug/test: when a trigger file path is configured, fire a highlight
  // whenever that file appears (then remove it). Lets staging exercise the
  // capture pipeline without pressing the ESP32 button. No-op unless
  // HIGHLIGHT_TRIGGER_FILE is set.
  //
  // `touch <file>` is one press with no court (the first running court gets
  // it). To press specific buttons, write one court ID per line, as the button
  // would send it: each line is a separate press and goes through the button
  // map like a real one. Write it elsewhere and move it into place, or this
  // poll can catch the file half-written:
  // `printf 'id1\nid2\n' > <file>.tmp && mv <file>.tmp <file>`
  private startTriggerFileWatch(): void {
    if (!this.triggerFile) return;
    this.logger.info("Highlight manual trigger file watch enabled", {
      triggerFile: this.triggerFile,
    });
    this.triggerTimer = setInterval(() => {
      try {
        if (!fs.existsSync(this.triggerFile)) return;
        const courtIds = triggerFileCourtIds(fs.readFileSync(this.triggerFile, "utf8"));
        fs.unlinkSync(this.triggerFile);
        const receivedAtMs = Date.now();
        if (courtIds.length === 0) {
          this.logger.info("Highlight signal received (manual trigger file)");
          this.emit("highlight", { receivedAtMs } as HighlightSignal);
          return;
        }
        for (const courtId of courtIds) {
          this.logger.info("Highlight signal received (manual trigger file)", { courtId });
          this.emit("highlight", { receivedAtMs, courtId } as HighlightSignal);
        }
      } catch {
        /* transient fs error; retry next tick */
      }
    }, 1_000);
  }

  public isDevicePresent(): boolean {
    if (this.forcePresent) return true; // debug/test override
    const now = Date.now();
    // Durable presence: recognized traffic within the freshness window.
    if (now - this.lastTrafficAtMs <= PRESENCE_FRESHNESS_MS) return true;
    // Bounded startup grace: matched device just opened, first heartbeat not
    // yet due. Expires into content-gating.
    if (this.portOpenedAtMs && now - this.portOpenedAtMs <= OPEN_GRACE_MS) {
      return true;
    }
    return false;
  }

  private async openPort(): Promise<void> {
    if (!this.started || !this.serialLib || !this.parserLib) return;

    // Clear any lingering port/listeners before (re)opening so reconnects never
    // accumulate orphaned SerialPort/parser objects and their listeners.
    this.teardownPort();

    let path = "";
    try {
      path = await this.resolvePortPath();
    } catch (error) {
      this.scheduleReconnect(
        `serial discovery failed: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      return;
    }
    if (!path) {
      this.scheduleReconnect("no candidate serial device found");
      return;
    }

    try {
      const { SerialPort } = this.serialLib;
      const { ReadlineParser } = this.parserLib;

      const port = new SerialPort({
        path,
        baudRate: this.baudRate,
        autoOpen: false,
      });

      port.open((err) => {
        if (err) {
          this.scheduleReconnect(`open ${path} failed: ${err.message}`);
          return;
        }
        this.reconnectAttempts = 0;
        this.portOpenedAtMs = Date.now(); // start the bounded presence grace
        this.openPath = path;
        this.logger.info("Highlight serial port opened", { path });
      });

      // ESP32 uses println (\r\n); split on \n and trim the trailing \r.
      const parser = port.pipe(new ReadlineParser({ delimiter: "\n" }));
      parser.on("data", (line: unknown) => this.handleLine(String(line)));
      // A parser-side stream error would otherwise be an unhandled 'error'
      // event and crash the process — route it to the same reconnect path.
      parser.on("error", (err: Error) => {
        this.logger.warn("Highlight serial parser error", {
          error: err.message,
        });
        this.handlePortDown();
      });

      port.on("error", (err: Error) => {
        this.logger.warn("Highlight serial port error", { error: err.message });
        this.handlePortDown();
      });
      port.on("close", () => this.handlePortDown());

      this.port = port;
      this.parser = parser;
    } catch (error) {
      this.scheduleReconnect(
        `serial open threw: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }

  private handleLine(raw: string): void {
    // Trailing \r: the ESP32 uses Serial.println (CRLF) while we split on \n.
    const line = raw.trim();
    if (!line) return;

    // NOT every line is JSON. esp32-leader relays mesh messages it can't parse
    // verbatim rather than dropping them, and boot-time chatter appears on the
    // port too. A parse failure means "ignore this line" — never an error path,
    // or the first line of ESP8266 boot noise takes the streamer down.
    let msg: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        this.counts.other++;
        return;
      }
      msg = parsed as Record<string, unknown>;
    } catch {
      this.counts.other++;
      return;
    }

    const type = msg.type;
    if (typeof type !== "string") {
      this.counts.other++;
      return;
    }

    // PRESENCE: any line that parsed as JSON and carries a string `type` proves
    // the USB link is alive. Deliberately NOT gated on courtId — the ESP32's own
    // heartbeat is {"type":"heartbeat","source":"ESP32"} with no court (it is the
    // local leader), so requiring one would leave presence false forever.
    const now = Date.now();
    const wasFresh = now - this.lastTrafficAtMs <= PRESENCE_FRESHNESS_MS;
    this.lastTrafficAtMs = now;
    this.reconnectAttempts = 0;
    if (this.silentReopens > 0) {
      this.logger.info("ESP32 serial traffic resumed after reopening the port", {
        silentReopens: this.silentReopens,
      });
      this.silentReopens = 0;
    }
    if (!wasFresh) {
      this.logger.info("Highlight hardware detected (ESP32 serial traffic)", {
        type,
      });
    }

    // COURT TRAFFIC: a court-tagged packet from the court's SCOREBOARD node
    // (anything but the push-button node). The leader learns courtId → mesh
    // node from exactly these packets before relaying them, so once we see one
    // the leader can route a names command to that court. Used to resend names
    // a freshly reset leader could not route yet.
    const source = typeof msg.source === "string" ? msg.source : "";
    if (typeof msg.courtId === "string" && msg.courtId && source !== "BUTTON") {
      this.emit("courtTraffic", msg.courtId);
    }

    // Switch on `type` and IGNORE unknown types — the protocol reserves the
    // right to add more. Four exist today: score, button, heartbeat, log.
    if (type === "heartbeat") {
      this.noteHeartbeat(msg, now);
      return;
    }
    if (type === "log") {
      // Names lines get their own log and feed the names confirmation; every
      // other log packet goes through the capped board log, so none is printed twice.
      if (this.handleNamesReport(msg, source)) this.counts.log++;
      else this.handleBoardLog(msg, now);
      return;
    }
    if (type === "score") {
      this.counts.score++;
      this.handleScore(msg);
      return;
    }
    if (type !== "button") {
      this.counts.other++;
      return;
    }
    this.counts.button++;

    const courtId = typeof msg.courtId === "string" ? msg.courtId : undefined;
    const seq = typeof msg.seq === "number" ? msg.seq : undefined;

    // Press edge only, debounced 50ms in firmware — one physical click is one
    // message, so no debounce of our own is needed.
    if (typeof msg.event === "string" && msg.event !== "press") return;

    // `seq` is monotonic per boot, +1 per press. A gap means the mesh broadcast
    // was lost (best-effort, no retry); going backwards means the node rebooted.
    // Log it as a delivery signal — do not try to recover missed presses.
    if (seq !== undefined && this.lastButtonSeq !== undefined) {
      if (seq > this.lastButtonSeq + 1) {
        this.logger.warn("Highlight button presses lost in mesh transit", {
          courtId,
          expected: this.lastButtonSeq + 1,
          got: seq,
          missed: seq - this.lastButtonSeq - 1,
        });
      } else if (seq < this.lastButtonSeq) {
        this.logger.info("Highlight button node rebooted (seq reset)", {
          courtId,
          previous: this.lastButtonSeq,
          got: seq,
        });
      }
    }
    if (seq !== undefined) this.lastButtonSeq = seq;

    this.logger.info("Highlight signal received (button press)", {
      courtId,
      seq,
    });
    this.emit("highlight", { receivedAtMs: now, courtId } as HighlightSignal);
  }

  /**
   * A `score` packet: the board's current state, forwarded verbatim.
   *
   * Score packets are the one type that carries NO `source` field, so anything
   * keying on `source` being present would drop them — switch on `type` only.
   * Values are passed through untouched: interpreting "AD" or mapping the mode
   * is the consumer's job, not the transport's.
   */
  private handleScore(msg: Record<string, unknown>): void {
    const courtId = typeof msg.courtId === "string" ? msg.courtId : undefined;
    // Without a court we cannot address the write, and at a multi-court venue we
    // could not tell whose score it is — drop rather than guess.
    if (!courtId) return;

    const scoreA = msg.scoreA;
    const scoreB = msg.scoreB;
    if (scoreA === undefined || scoreB === undefined) return;

    // Log each new score once per court; the board resends the same one every
    // few seconds (counted in the summary only).
    const mode = typeof msg.mode === "string" ? msg.mode : undefined;
    const gamesA = typeof msg.gamesA === "number" ? msg.gamesA : undefined;
    const gamesB = typeof msg.gamesB === "number" ? msg.gamesB : undefined;
    const text = JSON.stringify([mode, String(scoreA), String(scoreB), gamesA, gamesB]);
    if (this.lastScoreTextByCourt.get(courtId) !== text) {
      this.lastScoreTextByCourt.set(courtId, text);
      this.logger.info("ESP32 score received", {
        courtId, mode, scoreA: String(scoreA), scoreB: String(scoreB), gamesA, gamesB,
      });
    }

    this.emit("score", {
      courtId,
      mode: typeof msg.mode === "string" ? msg.mode : undefined,
      // Coerced with String() rather than assumed: the firmware sends strings,
      // but a number here must not become "undefined" downstream.
      scoreA: String(scoreA),
      scoreB: String(scoreB),
      gamesA: typeof msg.gamesA === "number" ? msg.gamesA : undefined,
      gamesB: typeof msg.gamesB === "number" ? msg.gamesB : undefined,
    } as CourtScoreSignal);
  }

  private emptyCounts() {
    return { heartbeats: new Map<string, number>(), score: 0, button: 0, log: 0, logsHeldBack: new Map<string, number>(), other: 0 };
  }

  /** Has this board gone quiet often enough lately to stop logging its comings and goings? */
  private isFlapping(b: { quietAt: number[] }, now: number): boolean {
    while (b.quietAt.length && now - b.quietAt[0] > FLAP_WINDOW_MS) b.quietAt.shift();
    return b.quietAt.length >= FLAPS_BEFORE_MUTE;
  }

  /** "ARDUINO 1ffe7135-…" or "ESP32" (the leader has no court). */
  private boardKey(source: string, courtId?: string): string {
    return courtId ? `${source} ${courtId}` : source;
  }

  // A heartbeat: count it, and log a board that is new or back after being quiet.
  private noteHeartbeat(msg: Record<string, unknown>, now: number): void {
    const source = typeof msg.source === "string" ? msg.source : "unknown";
    const courtId = typeof msg.courtId === "string" ? msg.courtId : undefined;
    const key = this.boardKey(source, courtId);
    this.counts.heartbeats.set(key, (this.counts.heartbeats.get(key) ?? 0) + 1);
    const prev = this.boards.get(key);
    // Back after a gap: marked quiet by a tick, OR silent for the quiet interval
    // without a tick noticing (it came back between two ticks, or the USB port
    // was down, when nothing is marked quiet). Normal 5 s heartbeats never are.
    const quietMs = this.watchdog.quietMs ?? BOARD_QUIET_MS;
    const back = !!prev && (prev.quiet || now - prev.lastMs >= quietMs);
    if (!prev || (back && !this.isFlapping(prev, now))) {
      this.logger.info("ESP32 board seen", {
        source,
        courtId,
        nodeId: typeof msg.nodeId === "number" ? msg.nodeId : undefined,
        ...(prev ? { quietForS: Math.round((now - prev.lastMs) / 1000) } : {}),
      });
    }
    this.boards.set(key, { source, courtId, lastMs: now, quiet: false, quietAt: prev?.quietAt ?? [] });
  }

  // Board-side names diagnostics ("names written to arduino: A | B", the
  // Arduino's namesOk/namesBad counters, court-isolation rejections). The names
  // downlink has no ack of its own, so these lines are the only trace a send
  // landed: logged as their own line, not capped (as #55 had it). Returns false
  // for any other log packet.
  private handleNamesReport(msg: Record<string, unknown>, source: string): boolean {
    const message = typeof msg.message === "string" ? msg.message : "";
    if (!/names/i.test(message)) return false;
    const courtId = typeof msg.courtId === "string" ? msg.courtId : undefined;
    // A board's warning stays a warning: "names command for unknown courtId"
    // (the leader could not route a send yet) is the failure the names resend
    // exists for, and must stand out in the logs.
    const level = msg.level === "warn" || msg.level === "error" ? "warn" : "info";
    this.logger[level]("Scoreboard names report from court hardware", {
      courtId,
      source: source || undefined,
      level: msg.level,
      message,
    });
    // The ESP8266's own confirmation, verbatim from esp8266.ino:
    //   "names written to arduino: " + sideA + " | " + sideB
    // Names never contain "|" (the forwarder strips it), so the split is
    // unambiguous. Its reconciliation rewrite uses a different message
    // and is deliberately not treated as a confirmation.
    const m = /^names written to arduino: (.*) \| (.*)$/.exec(message);
    if (m && courtId && source === "ESP8266") {
      this.emit("namesConfirmed", courtId, m[1], m[2]);
    }
    return true;
  }

  // A `log` packet from a board: printed, except an identical repeat within a minute.
  private handleBoardLog(msg: Record<string, unknown>, now: number): void {
    this.counts.log++;
    const source = typeof msg.source === "string" ? msg.source : "unknown";
    const courtId = typeof msg.courtId === "string" ? msg.courtId : undefined;
    const text = typeof msg.message === "string" ? msg.message : JSON.stringify(msg);
    const board = this.boardKey(source, courtId);
    const level = msg.level === "warn" || msg.level === "error" ? "warn" : "info";
    // an info line and a warning with the same text are not repeats of each other
    const key = `${board}|${level}|${text}`;
    const last = this.lastLogAtByText.get(key);
    if (last !== undefined && now - last < LOG_REPEAT_MS) return;
    const printed = this.logsThisPeriod.get(board) ?? 0;
    let hour = this.logsThisHour.get(board);
    if (!hour || now - hour.since >= HOUR_MS) hour = { since: now, n: 0 };
    if (printed >= LOGS_PER_BOARD_PER_PERIOD || hour.n >= LOGS_PER_BOARD_PER_HOUR) {
      this.counts.logsHeldBack.set(board, (this.counts.logsHeldBack.get(board) ?? 0) + 1);
      return;
    }
    this.logsThisPeriod.set(board, printed + 1);
    this.logsThisHour.set(board, { since: hour.since, n: hour.n + 1 });
    this.lastLogAtByText.set(key, now);
    // keep the repeat filter small: drop entries older than the window
    if (this.lastLogAtByText.size > 200) {
      for (const [k, t] of this.lastLogAtByText) if (now - t >= LOG_REPEAT_MS) this.lastLogAtByText.delete(k);
    }
    this.logger[level]("ESP32 board log", { source, courtId, level: msg.level, message: text });
  }

  // Every watchdog tick: the silent-port check, quiet boards, and the summary.
  // Never throws: a logging problem must not touch the serial port or the stream.
  private tick(): void {
    this.checkSilence();
    try {
      this.checkBoards(Date.now());
    } catch {
      /* logging only */
    }
  }

  private checkBoards(now: number): void {
    const quietMs = this.watchdog.quietMs ?? BOARD_QUIET_MS;
    // Only while the port has been open long enough to hear every board: when the
    // USB link itself is down, the boards are not to blame (the port logs say why).
    const portUp = this.portOpenedAtMs > 0 && now - this.portOpenedAtMs >= quietMs;
    if (portUp) {
      for (const b of this.boards.values()) {
        if (b.quiet || now - b.lastMs < quietMs) continue;
        b.quiet = true;
        const muted = this.isFlapping(b, now);
        b.quietAt.push(now);
        if (muted) continue;
        this.logger.warn("ESP32 board went quiet", {
          source: b.source,
          courtId: b.courtId,
          lastHeardS: Math.round((now - b.lastMs) / 1000),
          ...(this.isFlapping(b, now) ? { note: "keeps coming and going: further changes only in the summary" } : {}),
        });
      }
    }
    const everyMs = this.watchdog.summaryMs ?? SUMMARY_EVERY_MS;
    if (now - this.lastSummaryAtMs < everyMs) return;
    const c = this.counts;
    this.counts = this.emptyCounts();
    this.logsThisPeriod.clear();
    this.lastSummaryAtMs = now;
    // nothing to report while the port is not open (the reconnect logs say why)
    if (!this.portOpenedAtMs) return;
    this.logger.info(`ESP32 serial summary (last ${Math.round(everyMs / 1000)} s)`, {
      heartbeats: Object.fromEntries(c.heartbeats),
      scores: c.score,
      buttons: c.button,
      logs: c.log,
      ...(c.logsHeldBack.size ? { logsHeldBack: Object.fromEntries(c.logsHeldBack) } : {}),
      otherLines: c.other,
      quietBoards: [...this.boards.entries()].filter(([, b]) => b.quiet).map(([k]) => k),
      flappingBoards: [...this.boards.entries()].filter(([, b]) => this.isFlapping(b, now)).map(([k]) => k),
    });
  }

  private async resolvePortPath(): Promise<string> {
    if (this.portPath && this.portPath !== "auto") {
      return this.portPath;
    }
    // Auto-discovery: open ONLY an ESP32-looking device. Deliberately no "first
    // available port" fallback — grabbing an arbitrary tty (e.g. a system debug
    // console) could disturb unrelated hardware. If nothing matches, return ""
    // so openPort() backs off and re-scans later (the ESP32 may be plugged in
    // after boot).
    //
    // Match on MANUFACTURER, not product id: the boards ship with either a
    // CP2102 (Silicon Labs) or a CH340 (wch.cn / QinHeng) bridge, so no single
    // PID covers the fleet. Path matching alone is not enough — on a box that
    // also has the ESP8266 debug cable or an Arduino FTDI attached, "first
    // USB-ish tty" can open the wrong device and then sit there hearing
    // nothing. Manufacturer is checked first for that reason.
    const { SerialPort } = this.serialLib!;
    const ports = await SerialPort.list();

    const isEsp32 = (p: {
      path: string;
      manufacturer?: string;
      vendorId?: string;
    }): boolean => {
      const mfr = p.manufacturer ?? "";
      if (/silicon labs|wch\.cn|qinheng/i.test(mfr)) return true;
      // Linux reports the bare USB vendor ID for the CH340 instead of a name.
      if (p.vendorId?.toLowerCase() === "1a86") return true;
      return /usbserial|ttyusb|ttyacm|cu\.usb|tty\.usb/i.test(p.path);
    };

    // Prefer a manufacturer/vendor match over a bare path match.
    const byIdentity = ports.find(
      (p) =>
        /silicon labs|wch\.cn|qinheng/i.test(p.manufacturer ?? "") ||
        p.vendorId?.toLowerCase() === "1a86"
    );
    return (byIdentity ?? ports.find(isEsp32))?.path ?? "";
  }

  private handlePortDown(reason = "serial port closed/errored"): void {
    this.teardownPort();
    this.scheduleReconnect(reason);
  }

  // Silent-port watchdog tick (see class doc). Never throws.
  private checkSilence(): void {
    if (!this.started || !this.port || !this.portOpenedAtMs) return;
    const now = Date.now();
    const quietSince = Math.max(this.lastTrafficAtMs, this.portOpenedAtMs);
    const limit = Math.min(
      this.watchdog.silenceMs * Math.pow(2, this.silentReopens),
      this.watchdog.maxSilenceMs
    );
    if (now - quietSince < limit) return;

    this.silentReopens++;
    this.logger.warn("ESP32 silent on open serial port; reopening it", {
      path: this.openPath,
      silentForMs: now - quietSince,
      silentReopens: this.silentReopens,
    });
    this.handlePortDown("ESP32 silent on open port");
  }

  // Remove listeners and close the current port/parser, resetting the grace.
  // Idempotent and never throws.
  private teardownPort(): void {
    if (this.parser) {
      try {
        this.parser.removeAllListeners();
      } catch {
        /* ignore */
      }
      this.parser = null;
    }
    if (this.port) {
      try {
        this.port.removeAllListeners();
        this.port.close(() => {});
      } catch {
        /* already closing/closed */
      }
      this.port = null;
    }
    this.portOpenedAtMs = 0;
  }

  private scheduleReconnect(reason: string): void {
    if (!this.started || this.reconnectTimer) return;

    this.reconnectAttempts = Math.min(this.reconnectAttempts + 1, 10);
    const delay = Math.min(
      RECONNECT_BASE_MS * Math.pow(2, this.reconnectAttempts - 1),
      RECONNECT_MAX_MS
    );
    this.logger.warn("Highlight serial reconnect scheduled", {
      reason,
      delayMs: delay,
    });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.openPort();
    }, delay);
  }
}

/** Court IDs in a manual trigger file: one per line, blanks and `#` comments skipped. */
export function triggerFileCourtIds(content: string): string[] {
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}
