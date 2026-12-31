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
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
