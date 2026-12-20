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
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);

const FIXTURES = mkdtempSync(join(tmpdir(), "hw-fixtures-"));
writeFileSync(join(FIXTURES, "client.png"), "not-a-real-png");
process.env.CLIENT_IMAGES_PATH = process.env.CLIENT_IMAGES_PATH || join(FIXTURES, "client.png");
process.env.DROPSHOT_GROUND_ID = process.env.DROPSHOT_GROUND_ID || "test-ground";

const { VideoEncoding, HW_UPLOAD_FILTER } = require("../dist/src/infrastructure/utils/videoEncoding.js");
const { Config } = require("../dist/src/infrastructure/config/Config.js");
const { NodeFFmpegService } = require("../dist/src/infrastructure/services/NodeFFmpegService.js");
const { HighlightRendererService } = require("../dist/src/infrastructure/services/HighlightRendererService.js");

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
  enc.reportStreamExit("c1", true, "[h264_vaapi] Failed to upload frame: VA error 1");
  assert.equal(enc.useHardware("c1"), true, "one failure is not enough");
  enc.reportStreamExit("c1", true, "[AVHWFramesContext] Failed to sync surface");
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
  // Keyframes every segment are still forced, or the buffer can't be cut.
  assert.ok(args.some((a) => a.startsWith("expr:gte(t,n_forced*")));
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

// ── the reel render ──────────────────────────────────────────────────────────

test("reel render: hardware encodes uploaded frames; software is unchanged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hw-render-"));
  try {
    writeFileSync(join(dir, "ds.png"), "x");
    writeFileSync(join(dir, "client.png"), "x");
    const { enc } = await encoding();
    const r = new HighlightRendererService(join(dir, "ds.png"), join(dir, "client.png"), logger(), 1, 0.85, enc);

    const sw = r.buildRenderArgs("clip.mp4", 864, 1080, { width: 3504, height: 790 }, false);
    assert.deepEqual(codecs(sw), ["libx264"]);
    assert.equal(sw[sw.indexOf("-map") + 1], "[vout]");
    assert.ok(sw.includes("-pix_fmt"));

    const hw = r.buildRenderArgs("clip.mp4", 864, 1080, { width: 3504, height: 790 }, true);
    assert.deepEqual(codecs(hw), ["h264_vaapi"]);
    assert.ok(hw.indexOf("-init_hw_device") < hw.indexOf("-i"));
    assert.equal(hw[hw.indexOf("-map") + 1], "[vhw]");
    assert.ok(filterOf(hw).endsWith(`[vout] ${HW_UPLOAD_FILTER} [vhw]`), filterOf(hw));
    assert.ok(!hw.includes("-pix_fmt"), "pix_fmt conflicts with GPU frames");
    assert.ok(hw.includes("+faststart"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
