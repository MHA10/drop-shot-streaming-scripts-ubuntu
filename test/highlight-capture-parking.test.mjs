// A press's footage is kept, and its reel made exactly once.
//
// Two bugs from the #61 / #60 reviews (21 Dec 2026), live in 1.0.55:
// - Double reel: a press just before a booking ends was cut by the live
//   attempt AND by the ParkedReelWorker at the same time (same temp files).
// - Press lost when a stream runs slow: a window with a short edge or a hole
//   over 1 s returned before parking, so the safety net never ran. At 0.61x
//   to 0.92x (Padel One, 21 Dec) that is every press.
//
// These run the real CaptureHighlightUseCase, ParkedReels, ParkedReelWorker
// and HighlightBufferManager; only ffmpeg (extract / reframe / render) is faked.
//
// Run:  npm run build && node --test test/highlight-capture-parking.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const FIXTURES = mkdtempSync(join(tmpdir(), "capture-fixtures-"));
writeFileSync(join(FIXTURES, "client.png"), "x");
process.env.CLIENT_IMAGES_PATH = process.env.CLIENT_IMAGES_PATH || join(FIXTURES, "client.png");
process.env.DROPSHOT_GROUND_ID = process.env.DROPSHOT_GROUND_ID || "test-ground";
const { Config } = require("../dist/src/infrastructure/config/Config.js");
const { CaptureHighlightUseCase } = require("../dist/src/application/use-cases/CaptureHighlightUseCase.js");
const { ParkedReels } = require("../dist/src/infrastructure/services/ParkedReels.js");
const { ParkedReelWorker } = require("../dist/src/application/services/ParkedReelWorker.js");
const { HighlightBufferManager } = require("../dist/src/infrastructure/services/HighlightBufferManager.js");
const { HighlightExtractorService } = require("../dist/src/infrastructure/services/HighlightExtractorService.js");

const hl = Config.getInstance().get().highlight;
const SEG_SEC = 2;

function logger() {
  const lines = [];
  const push = (level) => (msg, meta) => lines.push({ level, msg, meta });
  return { lines, info: push("info"), warn: push("warn"), error: push("error"), debug: push("debug") };
}

/** A press 2 minutes ago, so the use case doesn't wait for the post-roll. */
function pressWindow() {
  const receivedAtMs = Math.floor((Date.now() - 120_000) / 1000) * 1000;
  const eventMs = receivedAtMs - hl.lagMarginSec * 1000;
  return {
    receivedAtMs,
    startMs: eventMs - hl.preRollSec * 1000,
    endMs: eventMs + hl.postRollSec * 1000,
  };
}

/**
 * A real buffer folder covering the window with 2 s segments, minus the
 * segments whose numbers (0 = the first) are listed in `skipSegments`.
 * `keepSegments`, when given, keeps only those numbers.
 */
function rig({ skipSegments = [], keepSegments = null, noFootage = false, settleAt = "test" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "capture-"));
  const bufferDir = join(root, "buffer");
  const outDir = join(root, "out");
  mkdirSync(bufferDir);
  mkdirSync(outDir);
  const win = pressWindow();
  const firstSec = Math.floor(win.startMs / 1000) - SEG_SEC;
  const lastSec = Math.ceil(win.endMs / 1000) + SEG_SEC;
  if (!noFootage) {
    for (let t = firstSec, i = 0; t <= lastSec; t += SEG_SEC, i++) {
      if (skipSegments.includes(i)) continue;
      if (keepSegments && !keepSegments.includes(i)) continue;
      writeFileSync(join(bufferDir, `seg-run-${t}.ts`), `seg-${t}`);
    }
  }
  const log = logger();
  const manager = new HighlightBufferManager("c1", bufferDir, SEG_SEC, 600, log);
  const registry = { get: (id) => (id === "c1" ? manager : undefined) };
  const parkedReels = new ParkedReels(outDir, log);

  // Scripted ffmpeg: each extract call waits for the test to settle it, or
  // with settleAt "now" fails at once (for tests that expect no cut at all, so
  // a regression fails the test instead of hanging it).
  const extractCalls = [];
  const extractor = {
    extractWindow: (segments) =>
      new Promise((resolve, reject) => {
        extractCalls.push({ segments, resolve, reject });
        if (settleAt === "now") resolve(null);
      }),
  };
  const reframer = { reframe: async () => null };
  const renderer = { render: async () => null };
  const uc = new CaptureHighlightUseCase(registry, extractor, reframer, renderer, log, parkedReels);

  const workerCalls = [];
  const worker = new ParkedReelWorker({
    store: parkedReels,
    runningCourtIds: async () => [], // the booking has ended
    makeReel: async (parked) => {
      workerCalls.push(parked);
      return true;
    },
    logger: log,
  });
  const cleanup = () => rmSync(root, { recursive: true, force: true });
  return { win, uc, worker, parkedReels, extractCalls, workerCalls, log, outDir, bufferDir, cleanup };
}

async function until(cond) {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(cond(), "timed out waiting");
}

test("double reel: the worker leaves a press alone while its live attempt is still cutting", async () => {
  const r = rig();
  try {
    const live = r.uc.execute({ courtId: "c1", receivedAtMs: r.win.receivedAtMs, streamKey: "k" });
    await until(() => r.extractCalls.length === 1); // parked, live cut running

    await r.worker.tick(); // the stream has stopped; the worker's 30 s pass
    assert.equal(r.workerCalls.length, 0, "the worker must not cut the same press");

    r.extractCalls[0].resolve(null); // the live cut fails (box too busy)
    assert.equal(await live, null);
    await r.worker.tick();
    assert.equal(r.workerCalls.length, 1, "now the worker makes it, once");
  } finally {
    r.cleanup();
  }
});

test("a live reel that was made leaves nothing for the worker", async () => {
  const r = rig();
  try {
    const live = r.uc.execute({ courtId: "c1", receivedAtMs: r.win.receivedAtMs, streamKey: "k" });
    await until(() => r.extractCalls.length === 1);
    r.extractCalls[0].resolve(join(r.outDir, "c1", "highlight-1.mp4"));
    assert.ok(await live);
    await r.worker.tick();
    await new Promise((res) => setTimeout(res, 50));
    await r.worker.tick();
    assert.equal(r.workerCalls.length, 0);
  } finally {
    r.cleanup();
  }
});

test("a live attempt that throws still hands the press to the worker", async () => {
  const r = rig();
  try {
    const live = r.uc.execute({ courtId: "c1", receivedAtMs: r.win.receivedAtMs, streamKey: "k" });
    await until(() => r.extractCalls.length === 1);
    r.extractCalls[0].reject(new Error("spawn ENOMEM"));
    await assert.rejects(live, /ENOMEM/);
    await r.worker.tick();
    assert.equal(r.workerCalls.length, 1, "the footage was not stranded");
  } finally {
    r.cleanup();
  }
});

test("a window with a hole keeps the footage there is, and the press is parked", async () => {
  const r = rig({ skipSegments: [5, 6] }); // a 4 s hole mid-window, as at 0.61x
  try {
    const live = r.uc.execute({ courtId: "c1", receivedAtMs: r.win.receivedAtMs, streamKey: "k" });
    await until(() => r.extractCalls.length === 1);
    const cut = r.extractCalls[0].segments;
    assert.ok(cut.length > 0);
    assert.ok(
      r.log.lines.some((l) => l.level === "warn" && /missing some footage/.test(l.msg)),
      "says the reel will be shorter"
    );
    r.extractCalls[0].resolve(null);
    await live;
    const [parked] = r.parkedReels.list();
    assert.ok(parked, "the footage is parked for a later reel");
    assert.equal(parked.job.segments.length, cut.length);
    assert.ok(parked.job.segments.every((s) => existsSync(join(parked.dir, s.file))));
  } finally {
    r.cleanup();
  }
});

test("a window missing its last seconds (stream behind) is still parked", async () => {
  const win = pressWindow();
  const r = rig();
  try {
    // Drop the segments after the window's end and the last one inside it.
    for (const f of readdirSync(r.bufferDir)) {
      const t = Number(f.match(/-(\d+)\.ts$/)[1]) * 1000;
      if (t + SEG_SEC * 1000 > win.endMs - 1000) unlinkSync(join(r.bufferDir, f));
    }
    const live = r.uc.execute({ courtId: "c1", receivedAtMs: r.win.receivedAtMs, streamKey: "k" });
    await until(() => r.extractCalls.length === 1);
    r.extractCalls[0].resolve(null);
    await live;
    assert.equal(r.parkedReels.list().length, 1);
  } finally {
    r.cleanup();
  }
});

test("no footage at all in the window: nothing is parked, and it says why", async () => {
  const r = rig({ noFootage: true, settleAt: "now" });
  try {
    const result = await r.uc.execute({ courtId: "c1", receivedAtMs: r.win.receivedAtMs, streamKey: "k" });
    assert.equal(result, null);
    assert.equal(r.extractCalls.length, 0);
    assert.equal(r.parkedReels.list().length, 0);
    assert.ok(r.log.lines.some((l) => /too little buffer footage/.test(l.msg)));
  } finally {
    r.cleanup();
  }
});

test("under 10 s of footage in the window is not a reel: nothing cut, nothing parked", async () => {
  const r = rig({ keepSegments: [1, 2, 3], settleAt: "now" }); // about 6 s of a 30 s window
  try {
    const result = await r.uc.execute({ courtId: "c1", receivedAtMs: r.win.receivedAtMs, streamKey: "k" });
    assert.equal(result, null);
    assert.equal(r.extractCalls.length, 0);
    assert.equal(r.parkedReels.list().length, 0);
    const line = r.log.lines.find((l) => /too little buffer footage/.test(l.msg));
    assert.ok(line && line.meta.coveredSec < 10);
  } finally {
    r.cleanup();
  }
});

test("getSegmentsInWindow still refuses a window with a hole; getSegmentsOverlapping returns what exists", () => {
  const root = mkdtempSync(join(tmpdir(), "buffer-"));
  try {
    for (const t of [100, 102, 104, 110, 112]) writeFileSync(join(root, `seg-r-${t}.ts`), "x");
    const m = new HighlightBufferManager("c1", root, 2, 600, logger());
    assert.equal(m.getSegmentsInWindow(101_000, 113_000), null);
    assert.deepEqual(
      m.getSegmentsOverlapping(101_000, 113_000).map((s) => s.startMs / 1000),
      [100, 102, 104, 110, 112]
    );
    assert.deepEqual(m.getSegmentsOverlapping(200_000, 210_000), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── real ffmpeg: what the cut makes of footage with a hole ──────────────────

const HAVE_FFMPEG =
  spawnSync("ffmpeg", ["-version"]).status === 0 && spawnSync("ffprobe", ["-version"]).status === 0;

/** 2 s H.264 segments named like the live buffer's, starting at epoch second `base`. */
function realSegments(dir, base, count) {
  const tmp = join(dir, "tmp");
  mkdirSync(tmp);
  const r = spawnSync("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=25",
    "-t", String(count * 2), "-c:v", "libx264", "-preset", "ultrafast",
    "-force_key_frames", "expr:gte(t,n_forced*2)", "-f", "segment", "-segment_time", "2",
    "-reset_timestamps", "1", join(tmp, "s-%03d.ts"),
  ]);
  assert.equal(r.status, 0, String(r.stderr));
  readdirSync(tmp).sort().forEach((f, i) => renameSync(join(tmp, f), join(dir, `seg-run-${base + 2 * i}.ts`)));
  rmSync(tmp, { recursive: true, force: true });
}

function probeSec(file) {
  const r = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file]);
  return parseFloat(String(r.stdout));
}

test("a 30 s window with a 4 s hole cuts to a 26 s clip of the footage there is", { skip: !HAVE_FFMPEG && "ffmpeg not installed" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "realcut-"));
  try {
    const buf = join(root, "buffer");
    mkdirSync(buf);
    const base = 1_000_000;
    realSegments(buf, base, 20); // 40 s of footage
    unlinkSync(join(buf, `seg-run-${base + 10}.ts`)); // a 4 s hole mid-window
    unlinkSync(join(buf, `seg-run-${base + 12}.ts`));
    const log = logger();
    const m = new HighlightBufferManager("c1", buf, 2, 600, log);
    const start = (base + 4) * 1000;
    const end = (base + 34) * 1000;
    assert.equal(m.getSegmentsInWindow(start, end), null, "the strict check still refuses it");
    const clip = await new HighlightExtractorService(join(root, "out"), log).extractWindow(
      m.getSegmentsOverlapping(start, end), start, end, "c1"
    );
    assert.ok(clip, "a clip was made");
    const sec = probeSec(clip);
    assert.ok(Math.abs(sec - 26) < 0.6, `clip is ${sec} s`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a cut that leaves under 1 s of video is a failure, not a reel", { skip: !HAVE_FFMPEG && "ffmpeg not installed" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "realcut-"));
  try {
    const buf = join(root, "buffer");
    mkdirSync(buf);
    const base = 2_000_000;
    realSegments(buf, base, 1); // one 2 s segment
    const log = logger();
    const m = new HighlightBufferManager("c1", buf, 2, 600, log);
    const start = base * 1000 + 1900; // 0.1 s before the footage ends
    const clip = await new HighlightExtractorService(join(root, "out"), log).extractWindow(
      m.getSegmentsOverlapping(start, start + 30_000), start, start + 30_000, "c1"
    );
    assert.equal(clip, null);
    assert.ok(log.lines.some((l) => /under 1 second/.test(l.msg)));
    assert.deepEqual(readdirSync(join(root, "out", "c1")).filter((f) => f.endsWith(".mp4")), [], "no clip left behind");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
