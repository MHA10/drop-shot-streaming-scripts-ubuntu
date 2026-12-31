import * as dotenv from "dotenv";
import { parseCourtRoiMap } from "../utils/courtRoi";
import { parseButtonCourtMap } from "../utils/buttonCourtMap";

// Load environment variables
dotenv.config();

export interface AppConfig {
  server: {
    baseUrl: string;
    // Server-to-server auth for the DropShot backend device routes (SSE,
    // heartbeat, go-live, logs, video upload-session). Sent as the
    // `x-streaming-api-key` header. Empty = not sent, which keeps older
    // backends working — but once the backend enforces the guard, an empty key
    // means every one of those calls gets a 401. It MUST be set on every box
    // before enforcement goes live.
    streamingApiKey: string;
  };
  images: {
    clientPath: string;
  };
  groundInfo: {
    groundId: string;
  };
  sse: {
    retryInterval: number;
    maxRetries: number;
  };
  stream: {
    persistentStateDir: string;
    healthCheckInterval: number;
    // RTMP ingest base the live output pushes to. Defaults to YouTube; override
    // (YOUTUBE_RTMP_BASE) to point at a local sink for end-to-end local testing.
    youtubeRtmpBase: string;
    // Hardware video encoding (Intel Quick Sync via VAAPI). "auto" (default)
    // uses it when a startup test encode on `hwDevice` succeeds and falls back
    // to libx264 otherwise; "off" always uses libx264. See
    // infrastructure/utils/videoEncoding.ts.
    hwAccel: "auto" | "off";
    hwDevice: string;
  };
  ads: {
    defaultDurationSec: number;
    minDurationSec: number;
    maxDurationSec: number;
    clipFps: number;
  };
  logging: {
    level: string;
    file?: string;
  };
  remoteLogging: {
    enabled: boolean;
    sourceId: string;
    batchSize: number;
    batchInterval: number;
    maxMemoryUsage: number;
    retryAttempts: number;
    retryDelay: number;
  };
  supabase: {
    enabled: boolean;
    url: string;
    anonKey: string;
    tableName: string;
    channelName: string;
  };
  cloudinary: {
    cloudName: string;
    apiKey: string;
    apiSecret: string;
  };
  highlight: {
    // Master enable for the highlight buffer. Ships DEFAULT FALSE for now: the
    // rolling buffer has no retention/cleanup yet (Phase 2), so auto-running it
    // could fill the disk — and because it's a second output of the live
    // ffmpeg, a full disk can take the live stream down too. Presence-based
    // auto-enable is already wired (isDevicePresent gates it too); once Phase 2
    // bounds the buffer, flip this default to true for the intended zero-config
    // behavior. Until then, set HIGHLIGHT_ENABLED=true only on a test box.
    enabled: boolean;
    bufferDir: string;
    bufferSegmentSec: number;
    // Window geometry: a highlight clip spans [event - preRoll, event + postRoll],
    // where event ≈ signal receipt - lagMargin (the mesh delay). The rolling
    // buffer must retain at least this whole span; bufferRetentionSec is that
    // span plus a safety pad, and bounds on-disk buffer size (retention/cleanup).
    preRollSec: number;
    postRollSec: number;
    lagMarginSec: number;
    // Clicks on one court closer together than this are one push (button
    // contact bounce) and only the first counts. See HighlightPressScheduler.
    pressDedupeSec: number;
    // Buttons mounted on the wrong court: {"<id the button sends>": "<court it
    // is mounted on>"}. List ONLY the wrong buttons; unset/empty = no remapping,
    // and an unlisted court passes straight through. Button presses only. See
    // utils/buttonCourtMap.ts.
    buttonCourtMap: Record<string, string>;
    bufferRetentionSec: number;
    outputDir: string;
    serialPortPath: string;
    serialBaudRate: number;
    // Debug/test knobs (default off) so the flow can be exercised on a box
    // WITHOUT the ESP32 button hardware. forcePresent makes isDevicePresent()
    // true; triggerFile, when set, fires a highlight whenever that file appears.
    forcePresent: boolean;
    triggerFile: string;
    // Ball-tracking reframe (Phase 5). Default OFF: the classical-CV reframer
    // is unvalidated without real padel footage, so by default the reel is the
    // full-frame clip with logos. When enabled it runs a Python/OpenCV pass
    // (requires python3 + opencv-python on the box) and falls back to full
    // frame on any failure. reelAspect is the target crop aspect: "4:5"
    // (default, uploaded as a Short) / "9:16" / "16:9" (full frame).
    ballTracking: {
      enabled: boolean;
      // Court boundary: the tracker ignores anyone whose feet are outside this
      // polygon (passers-by, neighbouring courts). Normalized "x,y;x,y;...".
      // "" = no boundary. See src/infrastructure/utils/courtRoi.ts.
      courtRoi: string;
      // Per-court overrides, keyed by courtId (a box with several cameras).
      courtRoiByCourt: Record<string, string>;
    };
    reelAspect: string;
    // Branding of the venue's logo on the reel. It sits under the DropShot
    // mark in the bottom-right corner; these control how much smaller and how
    // much fainter it is. Scale is a fraction of the DropShot logo's box,
    // opacity is an alpha multiplier. Both clamp to 0-1.
    clientLogoScale: number;
    clientLogoOpacity: number;
    // When true (and STREAMING_API_KEY is set), a finished reel is uploaded to
    // YouTube via the backend's resumable upload-session flow. Default OFF: the
    // reel is always written to disk regardless; upload is an additive step
    // that must never affect the live stream or lose the local clip.
    uploadEnabled: boolean;
    // Delete the local reel once YouTube has confirmed it (a videoId came
    // back). Default TRUE: these boxes have modest disks and reels accumulate
    // forever otherwise. Deletion happens ONLY on a confirmed upload — a failed
    // or disabled upload always keeps the file, so a reel is never lost with
    // nowhere to recover it from.
    deleteAfterUpload: boolean;
    // A reel whose upload failed is retried on this fixed interval until it
    // lands. There is deliberately no attempt limit and no age cap: a reel
    // must never be left on a box with nothing coming for it.
    uploadRetrySec: number;
  };
  esp32: {
    // Forward `type:"score"` packets read off the court ESP32 to the backend,
    // which writes them to Supabase (the single source of truth the scorecard
    // overlay already reads). Default OFF.
    //
    // NOTE this is independent of `highlight.enabled`: a box may forward scores
    // without recording highlight reels, or vice versa. The serial port is
    // opened if EITHER is on — one device, one reader.
    scoreForwardingEnabled: boolean;
    // Send each running court's team names (red_team/blue_team on its
    // score_board row) down to the physical scoreboard. Per ground, off by
    // default: a venue opts in once its scoreboard firmware shows names.
    // Also opens the serial port, like the two flags above.
    sendNamesEnabled: boolean;
  };
  environment: string;
}

/** VIDEO_HW_ACCEL. Off in any of the usual spellings; unknown values are off too. */
export function parseHwAccel(value: string): "auto" | "off" {
  const v = value.trim().toLowerCase();
  if (["", "auto", "on", "true", "1", "yes"].includes(v)) return "auto";
  if (!["off", "false", "0", "no"].includes(v)) {
    console.warn(`[CONFIG] VIDEO_HW_ACCEL="${value}" is not auto or off; using off`);
  }
  return "off";
}

export class Config {
  private static instance: Config;
  private config: AppConfig;

  private constructor() {
    console.log("[CONFIG] Initializing application configuration...");
    console.log(
      "[CONFIG] Note: dotenv.config() was called at module load time"
    );
    console.log(
      "[CONFIG] Environment variables from npx command will override .env file values"
    );
    this.config = this.loadConfig();
    this.validate();
    console.log("[CONFIG] Configuration loaded successfully");
  }

  public static getInstance(): Config {
    if (!Config.instance) {
      Config.instance = new Config();
    }
    return Config.instance;
  }

  public get(): AppConfig {
    return this.config;
  }

  private loadConfig(): AppConfig {
    // Highlight window values parsed once and reused (fields + derived
    // retention default) to avoid re-reading the same env vars.
    const hlPreRollSec = this.parseIntEnv("HIGHLIGHT_PRE_ROLL_SEC", 25);
    const hlPostRollSec = this.parseIntEnv("HIGHLIGHT_POST_ROLL_SEC", 5);
    const hlLagMarginSec = this.parseIntEnv("HIGHLIGHT_LAG_MARGIN_SEC", 5);

    return {
      server: {
        baseUrl: this.getEnvVar("BASE_URL", "https://api.drop-shot.live"),
        streamingApiKey: this.getEnvVar("STREAMING_API_KEY", ""),
      },
      images: {
        clientPath: this.getEnvVar("CLIENT_IMAGES_PATH", "./public/client.png"),
      },
      groundInfo: {
        groundId: this.getEnvVar("DROPSHOT_GROUND_ID", ""),
      },
      sse: {
        retryInterval: parseInt(this.getEnvVar("SSE_RETRY_INTERVAL", "5000")),
        maxRetries: parseInt(this.getEnvVar("SSE_MAX_RETRIES", "10")),
      },
      stream: {
        hwAccel: parseHwAccel(this.getEnvVar("VIDEO_HW_ACCEL", "auto")),
        hwDevice: this.getEnvVar("VIDEO_HW_DEVICE", "/dev/dri/renderD128"),
        persistentStateDir: this.getEnvVar(
          "PERSISTENT_STATE_DIR",
          "/var/tmp/stream_registry"
        ),
        healthCheckInterval: parseInt(
          this.getEnvVar("HEALTH_CHECK_INTERVAL", "30000")
        ),
        // Trailing slash trimmed so a base like ".../live2/" can't produce a
        // double slash when the stream key is appended.
        youtubeRtmpBase: this.getEnvVar(
          "YOUTUBE_RTMP_BASE",
          "rtmp://a.rtmp.youtube.com/live2"
        ).replace(/\/+$/, ""),
      },
      ads: {
        defaultDurationSec: this.parseIntEnv("AD_DEFAULT_DURATION_SEC", 12),
        minDurationSec: this.parseIntEnv("AD_MIN_DURATION_SEC", 5),
        maxDurationSec: this.parseIntEnv("AD_MAX_DURATION_SEC", 120),
        clipFps: this.parseIntEnv("AD_CLIP_FPS", 15),
      },
      logging: {
        level: this.getEnvVar("LOG_LEVEL", "info"),
        file: process.env.LOG_FILE,
      },
      remoteLogging: {
        enabled: this.getEnvVar("REMOTE_LOGGING_ENABLED", "false") === "true",
        sourceId: this.getEnvVar(
          "REMOTE_LOGGING_SOURCE_ID",
          "raspberry-pi-001"
        ),
        batchSize: parseInt(this.getEnvVar("REMOTE_LOGGING_BATCH_SIZE", "50")),
        batchInterval: parseInt(
          this.getEnvVar("REMOTE_LOGGING_BATCH_INTERVAL", "300000")
        ), // 5 minutes
        maxMemoryUsage: parseInt(
          this.getEnvVar("REMOTE_LOGGING_MAX_MEMORY", "512000")
        ), // 500KB
        retryAttempts: parseInt(
          this.getEnvVar("REMOTE_LOGGING_RETRY_ATTEMPTS", "999999")
        ), // Infinite for errors
        retryDelay: parseInt(
          this.getEnvVar("REMOTE_LOGGING_RETRY_DELAY", "5000")
        ), // 5 seconds
      },
      supabase: {
        enabled: this.getEnvVar("SUPABASE_ENABLED", "false") === "true",
        url: this.getEnvVar("SUPABASE_URL", ""),
        anonKey: this.getEnvVar("SUPABASE_ANON_KEY", ""),
        tableName: this.getEnvVar("SUPABASE_TABLE_NAME", "score_board"),
        channelName: this.getEnvVar("SUPABASE_CHANNEL_NAME", "score_board_channel"),
      },
      cloudinary: {
        cloudName: this.getEnvVar("REACT_APP_CLOUDINARY_CLOUD_NAME", "duca7omur"),
        apiKey: this.getEnvVar("CLOUDINARY_API_KEY", ""),
        apiSecret: this.getEnvVar("CLOUDINARY_API_SECRET", ""),
      },
      highlight: {
        // Default false until Phase 2 retention bounds the buffer (see the
        // interface comment). Strict: only the literal "true" enables it.
        enabled: this.getEnvVar("HIGHLIGHT_ENABLED", "false") === "true",
        bufferDir: this.getEnvVar("HIGHLIGHT_BUFFER_DIR", "./highlight-buffer"),
        // Floor at 2s: segment filenames use whole-second (%s) timestamps, so a
        // 1s segment length could emit two files in the same second and clobber
        // one, punching a gap in the buffer.
        bufferSegmentSec: Math.max(
          2,
          this.parseIntEnv("HIGHLIGHT_BUFFER_SEGMENT_SEC", 2)
        ),
        preRollSec: hlPreRollSec,
        postRollSec: hlPostRollSec,
        lagMarginSec: hlLagMarginSec,
        pressDedupeSec: Math.max(
          0,
          this.parseIntEnv("HIGHLIGHT_PRESS_DEDUPE_SEC", 3)
        ),
        buttonCourtMap: parseButtonCourtMap(
          this.getEnvVar("HIGHLIGHT_BUTTON_COURT_MAP", "")
        ),
        // Default = full window (pre + post + lag) + 10s safety pad. Overridable,
        // but must stay ≥ the window or extraction can lose the leading edge.
        bufferRetentionSec: this.parseIntEnv(
          "HIGHLIGHT_BUFFER_RETENTION_SEC",
          hlPreRollSec + hlPostRollSec + hlLagMarginSec + 10
        ),
        outputDir: this.getEnvVar("HIGHLIGHT_OUTPUT_DIR", "./highlights"),
        // "auto" → discover the ESP32 among connected serial devices; or an
        // explicit path like "/dev/ttyUSB0". Baud must match esp32-leader.ino.
        serialPortPath: this.getEnvVar("HIGHLIGHT_SERIAL_PORT", "auto"),
        serialBaudRate: this.parseIntEnv("HIGHLIGHT_SERIAL_BAUD", 115200),
        forcePresent: this.getEnvVar("HIGHLIGHT_FORCE_PRESENT", "false") === "true",
        triggerFile: this.getEnvVar("HIGHLIGHT_TRIGGER_FILE", ""),
        ballTracking: {
          enabled:
            this.getEnvVar("HIGHLIGHT_BALL_TRACKING_ENABLED", "false") === "true",
          courtRoi: this.getEnvVar("HIGHLIGHT_COURT_ROI", "").trim(),
          courtRoiByCourt: parseCourtRoiMap(
            this.getEnvVar("HIGHLIGHT_COURT_ROI_BY_COURT", "")
          ),
        },
        // 4:5 — the default since 2026-12-20 (Hassan's call). It crops a
        // 16:9 frame far less than 9:16, so more of the court stays in the
        // reel, and YouTube still shows it as a Short (vertical, ≤60s); the
        // backend accepts 9:16, 4:5 and 1:1 for isShort. Overridable per box:
        // "9:16" is full-screen vertical, "16:9" keeps the full landscape
        // frame (and then skips the reframe entirely — nothing to crop).
        reelAspect: this.getEnvVar("HIGHLIGHT_REEL_ASPECT", "4:5"),
        // Deliberately secondary to the DropShot mark: a bit over half its
        // size, and translucent. Raise these only if a venue's artwork is too
        // faint to read at these values.
        // 1 = the client's logo gets the same invisible box as the DropShot
        // mark: as long and as tall, never more. Lower it only for a venue
        // whose artwork wants to sit smaller than its box allows.
        clientLogoScale: this.parseRatioEnv("HIGHLIGHT_REEL_CLIENT_LOGO_SCALE", 1),
        clientLogoOpacity: this.parseRatioEnv("HIGHLIGHT_REEL_CLIENT_LOGO_OPACITY", 0.85),
        uploadEnabled:
          this.getEnvVar("HIGHLIGHT_UPLOAD_ENABLED", "false") === "true",
        // Opt OUT (set "false") to keep local copies after upload.
        deleteAfterUpload:
          this.getEnvVar("HIGHLIGHT_DELETE_AFTER_UPLOAD", "true") !== "false",
        // Every 10 minutes, indefinitely. Slow enough that an offline box is
        // not re-POSTing a 6 MB file at a venue's uplink, fast enough that a
        // recovered connection clears the backlog without anyone noticing.
        uploadRetrySec: Math.max(
          30,
          this.parseIntEnv("HIGHLIGHT_UPLOAD_RETRY_SEC", 600)
        ),
      },
      esp32: {
        scoreForwardingEnabled:
          this.getEnvVar("ESP32_SCORE_FORWARDING_ENABLED", "false") === "true",
        sendNamesEnabled:
          this.getEnvVar("ESP32_SEND_NAMES_ENABLED", "false") === "true",
      },
      environment: this.getEnvVar("NODE_ENV", "development"),
    };
  }

  // Parse a positive integer env var, falling back when missing/invalid. Guards
  // against NaN and non-positive values (a negative would otherwise pass through
  // and, e.g., let an ad duration clamp to a zero-length clip).
  // A 0-1 ratio from the environment. Anything unparseable or out of range
  // falls back rather than reaching ffmpeg, where a negative scale or an alpha
  // above 1 is a filtergraph error that would kill the whole render.
  private parseRatioEnv(key: string, fallback: number): number {
    const value = parseFloat(this.getEnvVar(key, String(fallback)));
    return Number.isFinite(value) && value > 0 && value <= 1 ? value : fallback;
  }

  private parseIntEnv(key: string, fallback: number): number {
    const value = parseInt(this.getEnvVar(key, String(fallback)), 10);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  }

  private getEnvVar(key: string, defaultValue: string): string {
    const value = process.env[key];

    // Special logging for DROPSHOT_GROUND_ID to confirm source
    if (key === "DROPSHOT_GROUND_ID") {
      console.log(`[CONFIG] Checking environment variable: ${key}`);
      console.log(`[CONFIG] Value from process.env: ${value || "undefined"}`);
      console.log(`[CONFIG] Default value: ${defaultValue}`);

      if (value === undefined) {
        console.log(
          `[CONFIG] WARNING: ${key} not found in environment, using default: ${defaultValue}`
        );
        return defaultValue;
      } else {
        console.log(
          `[CONFIG] CONFIRMED: ${key} loaded from environment (npx command): '${value}'`
        );
        console.log(
          `[CONFIG] This confirms the value is NOT from .env file but from OS environment`
        );
        return value;
      }
    }

    if (value === undefined) {
      return defaultValue;
    }
    return value;
  }

  public validate(): void {
    const errors: string[] = [];

    if (!this.config.groundInfo.groundId) {
      errors.push("GROUND_ID is required");
    }

    if (!this.config.images.clientPath) {
      errors.push("CLIENT_IMAGES_PATH is required");
    }

    if (errors.length > 0) {
      throw new Error(`Configuration validation failed: ${errors.join(", ")}`);
    }
  }
}
