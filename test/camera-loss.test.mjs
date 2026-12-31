// Losing the camera must end ffmpeg, so the exit handler restarts the stream.
//
// Hello Padel, 31 Dec 2026: the camera's connection dropped for a moment. The
// looping scoreboard image kept the overlay chain alive, so ffmpeg repeated the
// last camera picture at full CPU speed instead of exiting, and viewers saw
// endless loading until someone restarted the streamer by hand.
//
// Run:  npm run build && node --test test/camera-loss.test.mjs
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const require = createRequire(import.meta.url);

const dir = mkdtempSync(join(tmpdir(), "camera-loss-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const file = (name) => {
  const p = join(dir, name);
  writeFileSync(p, "placeholder");
  return p;
};
process.env.CLIENT_IMAGES_PATH = file("client.png");
process.env.DROPSHOT_GROUND_ID = process.env.DROPSHOT_GROUND_ID || "test-ground";

const { Config } = require("../dist/src/infrastructure/config/Config.js");
const { NodeFFmpegService } = require("../dist/src/infrastructure/services/NodeFFmpegService.js");

const service = new NodeFFmpegService(
  { info() {}, warn() {}, error() {}, debug() {} },
  Config.getInstance()
);
service.scoreOverlayDir = dir; // keep the scoreboard placeholder out of the repo

const build = ({ score = false, ads, buffer = true, audio = true } = {}) =>
  service.buildStreamCommand(
    { value: "rtsp://camera.invalid/stream" }, "key", audio, "court", score, ads, buffer ? join(dir, "buf") : null
  ).args;

/** The filter steps, one per entry. */
const steps = (args) =>
  args[args.indexOf("-filter_complex") + 1].split(";").map((s) => s.trim());

/** Labels of every input that never ends by itself (looped image or video). */
function loopingLabels(args) {
  const looping = [];
  let input = -1;
  let loops = false;
  for (let i = 0; i < args.indexOf("-filter_complex"); i++) {
    if (args[i] === "-loop" || args[i] === "-stream_loop") loops = true;
    if (args[i] !== "-i") continue;
    input++;
    if (loops) {
      const step = steps(args).find((s) => s.startsWith(`[${input}:v]`));
      looping.push(step.match(/\[(\w+)\]$/)[1]);
    }
    loops = false;
  }
  return looping;
}

const png = { left: file("left.png"), right: file("right.png") };
const mp4 = { left: file("left.mp4"), right: file("right.mp4") };
const cases = [
  ["scoreboard", { score: true }, ["score"]],
  ["scoreboard, no camera audio", { score: true, audio: false }, ["score"]],
  ["scoreboard, no highlight buffer", { score: true, buffer: false }, ["score"]],
  ["still ads", { ads: png }, ["leftAd", "rightAd"]],
  ["scoreboard and video ads", { score: true, ads: mp4 }, ["score", "leftAd", "rightAd"]],
];

for (const [name, options, expected] of cases) {
  test(`looping overlays end with the camera: ${name}`, () => {
    const args = build(options);
    assert.deepEqual(loopingLabels(args), expected);
    for (const label of expected) {
      const overlay = steps(args).find((s) => s.includes(`[${label}] overlay=`));
      assert.match(overlay, /:shortest=1 /, `${label} would outlive the camera`);
      const scale = steps(args).find((s) => s.endsWith(`[${label}]`));
      assert.match(scale, /,tpad=stop=-1:stop_mode=clone /, `a bad ${label} file would end the stream`);
    }
  });
}

test("one-picture logos never carry shortest, which would end the stream at once", () => {
  const logos = steps(build({ score: true, ads: png })).filter((s) => /\[(ds|client)\] overlay=/.test(s));
  assert.equal(logos.length, 2);
  for (const step of logos) assert.doesNotMatch(step, /shortest/);
});

// ── sound survives a restart ─────────────────────────────────────────────────

const { StartStreamUseCase } = require("../dist/src/application/use-cases/StartStreamUseCase.js");
const { FileSystemStreamRepository } = require("../dist/src/infrastructure/repositories/FileSystemStreamRepository.js");
const quiet = { info() {}, warn() {}, error() {}, debug() {} };

/** The real use case around a pretend ffmpeg; `runs` collects each run's hasAudio. */
function pretendStreamer(detectAudio, { pauseMs = 0 } = {}) {
  const runs = [];
  let drop;
  const ffmpeg = {
    detectAudio: async () => detectAudio(runs.length),
    startStream: async (_url, _key, hasAudio, _court, retry) => {
      runs.push(hasAudio);
      drop = () => retry.onRetryStream(retry.event);
      return { pid: process.pid };
    },
    isProcessRunning: async () => false,
  };
  const repository = new FileSystemStreamRepository(mkdtempSync(join(dir, "registry-")), quiet);
  const useCase = new StartStreamUseCase(
    repository,
    ffmpeg, quiet, { goLiveYouTube: async () => {} },
    { hasAnimatedAds: () => false }, { stop() {}, set() {} }, { stop() {}, set() {} }
  );
  useCase.RETRY_PAUSE_MS = pauseMs;
  const start = () =>
    useCase.execute(
      { cameraUrl: "rtsp://camera.invalid/stream", streamKey: "key", courtId: "court", detectAudio: true },
      { execute: async () => {} }
    );
  return { runs, repository, useCase, start, drop: () => drop() };
}

/** Starts a stream, then drops it once per extra answer; returns each run's hasAudio. */
async function audioPerRun(answers) {
  const s = pretendStreamer((run) => answers[run]);
  await s.start();
  while (s.runs.length < answers.length) await s.drop();
  return s.runs;
}

test("a camera that is offline during the audio check keeps its sound", async () => {
  assert.deepEqual(await audioPerRun([true, null, null]), [true, true, true]);
});

test("a camera that answers is believed, so switching its microphone off still works", async () => {
  assert.deepEqual(await audioPerRun([true, null, false, null]), [true, true, false, false]);
});

test("a camera never heard from is treated as having no audio, as before", async () => {
  assert.deepEqual(await audioPerRun([null, true]), [false, true]);
});

test("audio check: yes, no, and no answer are three different results", async () => {
  const bin = mkdtempSync(join(dir, "bin-"));
  const realPath = process.env.PATH;
  const probe = async (stderr) => {
    writeFileSync(join(bin, "ffmpeg"), `#!/bin/sh\nprintf '%s\\n' "${stderr}" >&2\nexit 1\n`);
    chmodSync(join(bin, "ffmpeg"), 0o755);
    return service.detectAudio({ value: "rtsp://camera.invalid/stream" });
  };
  process.env.PATH = bin + delimiter + realPath;
  try {
    assert.equal(await probe("  Stream #0:0: Video: h264\n  Stream #0:1: Audio: pcm_mulaw, 8000 Hz"), true);
    assert.equal(await probe("  Stream #0:0: Video: h264"), false);
    assert.equal(await probe("Error opening input: No route to host"), null);
  } finally {
    process.env.PATH = realPath;
  }
});

// ── retry pace ───────────────────────────────────────────────────────────────

test("a run that died quickly is retried after a pause, a long one at once", async () => {
  const s = pretendStreamer(() => true, { pauseMs: 150 });
  await s.start();
  let t = Date.now();
  await s.drop();
  assert.ok(Date.now() - t >= 145, "an offline camera must not be retried in a tight loop");

  s.useCase.SHORT_RUN_MS = 0; // now every run counts as a long one
  t = Date.now();
  await s.drop();
  assert.ok(Date.now() - t < 145, "a real stream reconnects without waiting");
  assert.equal(s.runs.length, 3);
});

test("a stop during the pause wins: the stream is not started again", async () => {
  const s = pretendStreamer(() => true, { pauseMs: 100 });
  await s.start();
  const retry = s.drop();
  const [stream] = await s.repository.findRunning();
  stream.stop();
  await s.repository.save(stream);
  await retry;
  assert.equal(s.runs.length, 1);
});
