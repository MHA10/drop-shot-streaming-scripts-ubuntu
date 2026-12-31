// Hardware video encoding (Intel Quick Sync via VAAPI) with a libx264 fallback.
//
// What has to hold:
//   - With the hardware off or unavailable, every command is exactly the
//     libx264 one it always was.
//   - With it on, every encoder is h264_vaapi and gets GPU frames: the device is
//     opened before the first input, and each encoder's frames pass through
//     hwupload. Overlays and scaling stay on the CPU, unchanged.
//   - A court whose hardware encode keeps failing drops to libx264; camera or
//     network failures never count toward that.
//
// Run:  npm run build && node --test test/hw-encoding.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);

const FIXTURES = mkdtempSync(join(tmpdir(), "hw-fixtures-"));
writeFileSync(join(FIXTURES, "client.png"), "not-a-real-png");
process.env.CLIENT_IMAGES_PATH = process.env.CLIENT_IMAGES_PATH || join(FIXTURES, "client.png");
process.env.DROPSHOT_GROUND_ID = process.env.DROPSHOT_GROUND_ID || "test-ground";

const { VideoEncoding, HardwareErrorTail, HW_UPLOAD_FILTER } = require("../dist/src/infrastructure/utils/videoEncoding.js");
const { Config, parseHwAccel } = require("../dist/src/infrastructure/config/Config.js");
const { NodeFFmpegService } = require("../dist/src/infrastructure/services/NodeFFmpegService.js");

function logger() {
  const lines = [];
  const push = (level) => (msg, meta) => lines.push({ level, msg, meta });
  return { lines, info: push("info"), warn: push("warn"), error: push("error"), debug: push("debug") };
}

async function encoding({ mode = "auto", ok = true } = {}) {
  const log = logger();
  const enc = new VideoEncoding(mode, "/dev/dri/renderD128", log, async () => ({ ok, detail: ok ? undefined : "no device" }));
  await enc.init();
  return { enc, log };
}

// ── the decision ─────────────────────────────────────────────────────────────

test("off: never hardware, and the probe is not even run", async () => {
  let probed = false;
  const enc = new VideoEncoding("off", "/dev/dri/renderD128", logger(), async () => {
    probed = true;
    return { ok: true };
  });
  await enc.init();
  assert.equal(probed, false);
  assert.equal(enc.useHardware("c1"), false);
});

test("auto: hardware only if the test encode passes", async () => {
  assert.equal((await encoding({ ok: true })).enc.useHardware("c1"), true);
  assert.equal((await encoding({ ok: false })).enc.useHardware("c1"), false);
});

test("auto: a probe that throws means software, never a crash", async () => {
  const enc = new VideoEncoding("auto", "/x", logger(), async () => {
    throw new Error("boom");
  });
  await enc.init();
  assert.equal(enc.useHardware(), false);
});

test("a court drops to software after two hardware errors; other courts keep the hardware", async () => {
  const { enc, log } = await encoding();
  enc.reportStreamExit("c1", true, "[h264_vaapi @ 0x55] Failed to end picture encode issue: 24 (internal encoding error).");
  assert.equal(enc.useHardware("c1"), true, "one failure is not enough");
  enc.reportStreamExit("c1", true, "[AVHWFramesContext @ 0x55] Failed to sync surface 0x3: 1 (operation failed).");
  assert.equal(enc.useHardware("c1"), false);
  assert.equal(enc.useHardware("c2"), true);
  assert.ok(log.lines.some((l) => l.level === "warn" && /using software/.test(l.msg)));
});

test("camera and network failures never count against the hardware", async () => {
  const { enc } = await encoding();
  for (let i = 0; i < 5; i++) {
    enc.reportStreamExit("c1", true, "rtsp://cam: Connection refused");
    enc.reportStreamExit("c1", true, "Error writing trailer of rtmp://a.rtmp.youtube.com: Broken pipe");
  }
  assert.equal(enc.useHardware("c1"), true);
});

// What a healthy hardware run prints before its first frame: the encoder's name
// in the stream list, and (Hello Padel's 4256-px cameras) the hardware decoder
// declining the camera while ffmpeg falls back to software decoding. The libva
// line is a box where the first driver tried isn't the one that fits.
const HEALTHY_START = [
  "[AVHWDeviceContext @ 0x55] libva: /usr/lib/x86_64-linux-gnu/dri/iHD_drv_video.so init failed",
  "Stream mapping:",
  "  Stream #0:0 (h264) -> scale:default",
  "  overlay:default -> Stream #0:0 (h264_vaapi)",
  "[h264 @ 0x55] Hardware does not support image size 4256x1888 (constraints: width 32-4096 height 32-4096).",
  "[h264 @ 0x55] Failed setup for format vaapi: hwaccel initialisation returned error.",
  "    encoder         : Lavc60.31.102 h264_vaapi",
].join("\n");
const PROGRESS = "frame=   13 fps=0.0 q=-0.0 size=     100kB time=00:00:00.48 bitrate=N/A speed=0.948x    \r";

test("a camera or YouTube drop just after start-up never counts against the hardware", async () => {
  for (const drop of [
    "[in#0 @ 0x55] Error opening input: Server returned 404 Not Found",
    "[out#0/flv @ 0x55] Error muxing a packet",
  ]) {
    const { enc } = await encoding();
    for (let i = 0; i < 3; i++) {
      for (const chunks of [[HEALTHY_START, drop], [HEALTHY_START, PROGRESS, drop]]) {
        const tail = new HardwareErrorTail();
        chunks.forEach((c) => tail.feed(c + "\n"));
        enc.reportStreamExit("c1", true, tail.text);
      }
    }
    assert.equal(enc.useHardware("c1"), true, drop);
  }
});

test("a real hardware fault counts, before or after the first frame", async () => {
  const atStart = "[AVHWDeviceContext @ 0x55] No VA display found for device /dev/dri/renderD128.";
  const noBitrate = "[h264_vaapi @ 0x55] Driver does not support any RC mode compatible with selected options (supported modes: CQP).";
  const later = "[h264_vaapi @ 0x55] Failed to upload encode parameters: 2 (resource allocation failed).";
  const noDriver = "[AVHWDeviceContext @ 0x55] Failed to initialise VAAPI connection: -1 (unknown libva error).";
  for (const chunks of [[atStart], [noDriver], [HEALTHY_START, noBitrate], [HEALTHY_START, PROGRESS, later, PROGRESS]]) {
    const { enc } = await encoding();
    for (let i = 0; i < 2; i++) {
      const tail = new HardwareErrorTail();
      chunks.forEach((c) => tail.feed(c + "\n"));
      enc.reportStreamExit("c1", true, tail.text);
    }
    assert.equal(enc.useHardware("c1"), false, chunks.at(-1));
  }
});

test("VIDEO_HW_ACCEL: every usual spelling of off means off, and so does a typo", () => {
  for (const v of ["off", "OFF", " false ", "0", "no", "disbaled"]) assert.equal(parseHwAccel(v), "off", v);
  for (const v of ["", "auto", "on", "true", "1"]) assert.equal(parseHwAccel(v), "auto", v);
});

// The service falls back to software when it isn't given an encoder, so losing
// this argument in a merge would switch the hardware off without any error.
test("main gives the live stream the encoder that ran the test encode", () => {
  const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  assert.match(main, /await videoEncoding\.init\(\)/);
  assert.match(main, /new NodeFFmpegService\(this\.logger, config, videoEncoding\)/);
});

test("software runs never count either", async () => {
  const { enc } = await encoding();
  enc.reportStreamExit("c1", false, "vaapi error");
  enc.reportStreamExit("c1", false, "vaapi error");
  assert.equal(enc.useHardware("c1"), true);
});

// ── the live command ─────────────────────────────────────────────────────────

function build(enc, hw, { buffer = true, hasAudio = true } = {}) {
  const bufferDir = buffer ? mkdtempSync(join(tmpdir(), "hw-buffer-")) : null;
  try {
    const svc = new NodeFFmpegService(logger(), Config.getInstance(), enc);
    return svc.buildStreamCommand(
      { value: "rtsp://camera/stream" },
      "stream-key",
      hasAudio,
      "court-1",
      false,
      undefined,
      bufferDir,
      hw
    ).args;
  } finally {
    if (bufferDir) rmSync(bufferDir, { recursive: true, force: true });
  }
}

const filterOf = (args) => args[args.indexOf("-filter_complex") + 1];
const codecs = (args) => args.flatMap((a, i) => (a === "-c:v" ? [args[i + 1]] : []));

test("software: the command is the libx264 one, with no GPU anywhere", async () => {
  const { enc } = await encoding({ mode: "off" });
  for (const buffer of [true, false]) {
    const args = build(enc, false, { buffer });
    assert.deepEqual(codecs(args), buffer ? ["libx264", "libx264"] : ["libx264"]);
    const s = args.join(" ");
    assert.ok(!/vaapi|hwupload|init_hw_device|hwaccel/.test(s), s);
    assert.ok(args.includes("veryfast"));
  }
});

test("hardware: GPU opened before the first input, camera offered to the hardware decoder", async () => {
  const { enc } = await encoding();
  const args = build(enc, true);
  const firstInput = args.indexOf("-i");
  const init = args.indexOf("-init_hw_device");
  assert.ok(init >= 0 && init < firstInput, "device must be opened before any input");
  assert.equal(args[init + 1], "vaapi=va:/dev/dri/renderD128");
  assert.equal(args[args.indexOf("-filter_hw_device") + 1], "va");
  // -hwaccel belongs to the CAMERA input, which is the first -i.
  const hwaccel = args.indexOf("-hwaccel");
  assert.ok(hwaccel >= 0 && hwaccel < firstInput);
  assert.equal(args[firstInput + 1], "rtsp://camera/stream");
  // Not forced to hardware frames: an undecodable camera must fall back.
  assert.ok(!args.includes("-hwaccel_output_format"));
});

test("hardware: both outputs encode on the GPU from uploaded frames", async () => {
  const { enc } = await encoding();
  const args = build(enc, true);
  assert.deepEqual(codecs(args), ["h264_vaapi", "h264_vaapi"]);
  assert.ok(!args.includes("libx264"));
  const f = filterOf(args);
  assert.ok(f.includes(`[voutsw] ${HW_UPLOAD_FILTER} [vout]`), f);
  assert.ok(f.includes(`[hlbufsw] ${HW_UPLOAD_FILTER} [hlbuf]`), f);
  assert.equal((f.match(/\[vout\]/g) || []).length, 1, "exactly one producer of [vout]");
  assert.ok(!/;\s*$/.test(f), "graph must not end with a dangling ';'");
  // Both outputs are mapped from the uploaded pads.
  assert.equal(args[args.indexOf("-map") + 1], "[vout]");
  assert.ok(args.includes("[hlbuf]"));
  // Forced keyframes on both: YouTube needs one every 4 s or less, and the
  // buffer can only be cut at them.
  assert.equal(args.filter((a) => a.startsWith("expr:gte(t,n_forced*")).length, 2);
});

test("hardware without a highlight buffer: the single output is still uploaded and mapped", async () => {
  const { enc } = await encoding();
  for (const hasAudio of [true, false]) {
    const args = build(enc, true, { buffer: false, hasAudio });
    const f = filterOf(args);
    assert.ok(f.endsWith(`[voutsw] ${HW_UPLOAD_FILTER} [vout]`), f);
    assert.deepEqual(codecs(args), ["h264_vaapi"]);
    assert.equal(args[args.indexOf("-map") + 1], "[vout]");
    // Audio: the camera's own, or the anullsrc filler (input 1) when it has none.
    assert.equal(args[args.indexOf("-map") + 3], hasAudio ? "0:a" : "1:a");
  }
});

test("the overlay chain is identical on hardware and software", async () => {
  const { enc } = await encoding();
  const strip = (f) =>
    f
      .replace(`[hlbufsw] ${HW_UPLOAD_FILTER} [hlbuf];`, "")
      .replace("[hlbufsw]", "[hlbuf]")
      .replace(/; \[voutsw\] [^;]+$/, "")
      .replace("[voutsw]", "[vout]")
      .replace(/\s+/g, " ")
      .trim();
  assert.equal(strip(filterOf(build(enc, true))), strip(filterOf(build(enc, false))));
});
