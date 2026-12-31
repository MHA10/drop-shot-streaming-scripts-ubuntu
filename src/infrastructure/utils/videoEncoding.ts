import * as fs from "fs";
import { spawn } from "child_process";
import { Logger } from "../../application/interfaces/Logger";

/**
 * Hardware video encoding (Intel Quick Sync, via VAAPI) with a software fallback.
 *
 * ── IN SIMPLE WORDS ──
 * Encoding H.264 with libx264 is what maxes out a venue box: each live court
 * costs ~1.3 CPU cores (a 1440p decode plus two 1080p encodes), so three courts
 * fill a 4-core i5-6600 and leave nothing to cut reels with. Intel CPUs with
 * built-in graphics (e.g. HD Graphics 530) have a separate video engine that
 * encodes H.264 without using the CPU cores. This class decides, per box and
 * per court, whether to use it, and builds the matching ffmpeg arguments.
 *
 * ── BUSINESS RULES ──
 * - VIDEO_HW_ACCEL=auto (default): at startup, run a 1-second test encode on
 *   VIDEO_HW_DEVICE. Pass → hardware; fail → libx264 exactly as before. A box
 *   with no Intel graphics, no driver or no permission is unaffected.
 * - VIDEO_HW_ACCEL=off: always libx264.
 * - The test encode uses the live stream's bitrate settings. On Skylake
 *   (HD 530) that needs the intel-media-va-driver-non-free package: the free
 *   driver only does constant-quality encoding, so the test fails there and
 *   the box stays on libx264.
 * - Encode on the hardware; DECODE is only *offered* to it (`-hwaccel vaapi`
 *   without forcing hardware frames). ffmpeg falls back to software decoding by
 *   itself when the camera can't be decoded in hardware, e.g. Hello Padel's
 *   4256-wide cameras exceed this chip's 4096 limit.
 * - If a court's live ffmpeg dies twice with a hardware error, that court
 *   switches to libx264 until the next restart, so a hardware fault can never
 *   keep a stream in a restart loop.
 * - Only the live stream and its highlight buffer use the hardware. Reels stay
 *   on libx264 at low CPU priority: the video engine has no priorities, so a
 *   full-speed reel encode there would compete with the live streams.
 * - Overlays (logos, score, ads) and scaling stay on the CPU, unchanged. Only
 *   the finished frame is uploaded to the GPU for encoding (`hwupload`).
 */
export type EncodeProfile = "live" | "buffer";

/** ffmpeg filter that moves a CPU frame onto the GPU for h264_vaapi. */
export const HW_UPLOAD_FILTER = "format=nv12,hwupload";

/**
 * Error lines printed by the hardware parts themselves. Never match a bare
 * "vaapi": every healthy hardware run prints it in its stream list, and a
 * camera too wide for the hardware decoder prints it while falling back to
 * software decoding. Never match "libva:" lines either: libva prints "init
 * failed" for each driver it tries before finding the one that works.
 */
const HW_ERROR =
  /\[(?:h264_vaapi|Parsed_hwupload_\d+|AVHWDeviceContext|AVHWFramesContext) @ [^\]]+\](?! libva:)[^\r\n]*(?:fail|error|unable|cannot|invalid|not support|No VA display)/i;

/** YouTube wants a keyframe at least every 4 s; h264_vaapi's default is 120 frames. */
const LIVE_HW_KEYFRAME_ARGS = ["-force_key_frames", "expr:gte(t,n_forced*2)"];

/** Live rate control; also what the startup test encode must prove works. */
const LIVE_HW_RATE_ARGS = ["-b:v", "4500k", "-maxrate", "5000k", "-bufsize", "10000k"];

/** How many hardware-caused exits a court gets before it drops to libx264. */
const HW_FAILURES_BEFORE_FALLBACK = 2;

export type HwProbe = (device: string) => Promise<{ ok: boolean; detail?: string }>;

export class VideoEncoding {
  private hwAvailable = false;
  private ready: Promise<void> | null = null;
  private readonly softwareCourts = new Set<string>();
  private readonly hwFailures = new Map<string, number>();

  constructor(
    private readonly mode: "auto" | "off",
    private readonly device: string,
    private readonly logger: Logger,
    private readonly probe: HwProbe = probeVaapiEncode
  ) {}

  /** Run the startup test once. Safe to call repeatedly. Never throws. */
  public init(): Promise<void> {
    if (!this.ready) this.ready = this.detect();
    return this.ready;
  }

  /** Whether the hardware passed the startup test (after init). */
  public get hardwareAvailable(): boolean {
    return this.hwAvailable;
  }

  /** Whether to encode on the hardware, for this court if given. */
  public useHardware(courtId?: string): boolean {
    if (!this.hwAvailable) return false;
    return courtId === undefined || !this.softwareCourts.has(courtId);
  }

  /**
   * A live ffmpeg exited. If it was on the hardware and its stderr shows a
   * hardware error, count it; at the limit the court drops to libx264.
   */
  public reportStreamExit(courtId: string, usedHardware: boolean, stderrTail: string): void {
    if (!usedHardware || this.softwareCourts.has(courtId)) return;
    if (!HW_ERROR.test(stderrTail)) return;
    const n = (this.hwFailures.get(courtId) ?? 0) + 1;
    this.hwFailures.set(courtId, n);
    if (n >= HW_FAILURES_BEFORE_FALLBACK) {
      this.softwareCourts.add(courtId);
      this.logger.warn("Hardware encoding failing for this court; using software (libx264) until restart", {
        courtId,
        failures: n,
        lastError: stderrTail.slice(-300),
      });
    } else {
      this.logger.warn("Live ffmpeg exited with a hardware encoding error", {
        courtId,
        failures: n,
        of: HW_FAILURES_BEFORE_FALLBACK,
        lastError: stderrTail.slice(-300),
      });
    }
  }

  /** Global args that open the GPU for filters (put before every -i). */
  public deviceArgs(hw: boolean): string[] {
    return hw ? ["-init_hw_device", `vaapi=va:${this.device}`, "-filter_hw_device", "va"] : [];
  }

  /**
   * Input args for a camera: offer it to the hardware decoder. Frames come back
   * in system memory, so every CPU filter after it works unchanged, and an
   * undecodable stream silently falls back to software decoding.
   */
  public cameraDecodeArgs(hw: boolean): string[] {
    return hw ? ["-hwaccel", "vaapi", "-hwaccel_device", "va"] : [];
  }

  /** Video codec args for one output. */
  public codecArgs(profile: EncodeProfile, hw: boolean): string[] {
    if (hw) {
      switch (profile) {
        case "live":
          return ["-c:v", "h264_vaapi", ...LIVE_HW_RATE_ARGS, ...LIVE_HW_KEYFRAME_ARGS];
        case "buffer":
          return ["-c:v", "h264_vaapi", "-b:v", "800k"];
      }
    }
    switch (profile) {
      case "live":
        return ["-c:v", "libx264", "-preset", "veryfast", "-b:v", "4500k", "-maxrate", "5000k", "-bufsize", "10000k"];
      case "buffer":
        return ["-c:v", "libx264", "-preset", "ultrafast", "-b:v", "800k"];
    }
  }

  private async detect(): Promise<void> {
    if (this.mode === "off") {
      this.logger.info("Video encoding: software (libx264), VIDEO_HW_ACCEL=off");
      return;
    }
    let result: { ok: boolean; detail?: string };
    try {
      result = await this.probe(this.device);
    } catch (error) {
      result = { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
    this.hwAvailable = result.ok;
    if (result.ok) {
      this.logger.info("Video encoding: hardware (Intel Quick Sync / VAAPI)", { device: this.device });
    } else {
      this.logger.info("Video encoding: software (libx264), hardware test encode failed", {
        device: this.device,
        detail: result.detail?.slice(-300),
      });
    }
  }
}

/** Encode one second of test video on the GPU. ok=true only on a clean exit. */
export function probeVaapiEncode(device: string): Promise<{ ok: boolean; detail?: string }> {
  if (!fs.existsSync(device)) {
    return Promise.resolve({ ok: false, detail: `${device} does not exist` });
  }
  try {
    fs.accessSync(device, fs.constants.R_OK | fs.constants.W_OK);
  } catch {
    // The usual case on a venue box: the device is root:render and the
    // streamer's user isn't in the render group. ffmpeg would only say
    // "No VA display found", which doesn't point at the fix.
    return Promise.resolve({
      ok: false,
      detail: `no permission to open ${device}: add the streamer's user to its group (usually "render"), then restart the streamer`,
    });
  }
  return new Promise((resolve) => {
    const proc = spawn("ffmpeg", [
      "-hide_banner", "-v", "error",
      "-init_hw_device", `vaapi=va:${device}`,
      "-filter_hw_device", "va",
      "-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=25:duration=1",
      "-vf", HW_UPLOAD_FILTER,
      // The LIVE stream's rate control, not the encoder's default. Ubuntu's
      // free Intel driver encodes on Skylake (HD 530) in constant-quality
      // (CQP) mode only: a bare h264_vaapi test passes there, and then every
      // live stream fails with "Driver does not support any RC mode". Bitrate
      // control needs intel-media-va-driver-non-free (Padel One, 21 Dec 2026).
      ...LIVE_HW_RATE_ARGS,
      "-c:v", "h264_vaapi",
      "-f", "null", "-",
    ], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    proc.stderr?.on("data", (d) => (stderr += d.toString()));
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      resolve({ ok: false, detail: "test encode timed out" });
    }, 20_000);
    proc.on("exit", (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? { ok: true } : { ok: false, detail: stderr.trim() || `exit ${code}` });
    });
    proc.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, detail: err.message });
    });
  });
}

/**
 * The last ~2 KB of a live ffmpeg's stderr, for judging why it exited. Start-up
 * output is dropped at the first `frame=` report: once frames are flowing, the
 * hardware opened fine and anything printed before that is not why it died.
 */
export class HardwareErrorTail {
  private tail = "";
  private started = false;

  public feed(chunk: string): void {
    let s = this.tail + chunk;
    if (!this.started) {
      const firstFrame = s.search(/frame=\s*[1-9]/);
      if (firstFrame >= 0) {
        this.started = true;
        s = s.slice(firstFrame);
      }
    }
    this.tail = s.slice(-2048);
  }

  public get text(): string {
    return this.tail;
  }
}
