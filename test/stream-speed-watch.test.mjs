// A stream below real time is reported, never silently ignored.
//
// Padel One, 21 Dec 2026: three courts ran at 0.61x, 0.81x and 0.92x and no
// log said so. Viewers saw stutters; the reel buffer had holes; presses were lost.
//
// Run:  npm run build && node --test test/stream-speed-watch.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { StreamSpeedWatch } = require("../dist/src/infrastructure/utils/streamSpeedWatch.js");

/** ffmpeg's progress line for a media time in seconds. */
function progress(sec) {
  const h = String(Math.floor(sec / 3600)).padStart(2, "0");
  const m = String(Math.floor((sec % 3600) / 60)).padStart(2, "0");
  const s = (sec % 60).toFixed(2).padStart(5, "0");
  return `frame= 1234 fps= 25 q=23.0 q=23.0 size=    1024kB time=${h}:${m}:${s} bitrate=4500.0kbits/s speed=1.00x    \r`;
}

/** Feed `seconds` of wall clock at `rate` (media seconds per wall second), one line every 500 ms. */
function run(watch, clock, seconds, rate, startMedia = 0) {
  const verdicts = [];
  let media = startMedia;
  for (let i = 0; i < seconds * 2; i++) {
    clock.t += 500;
    media += 0.5 * rate;
    const v = watch.feed(progress(media));
    if (v) verdicts.push({ atSec: clock.t / 1000, ...v });
  }
  return { verdicts, media };
}

function setup() {
  const clock = { t: 0 };
  return { clock, watch: new StreamSpeedWatch(() => clock.t) };
}

test("a stream at 0.61x is reported as slow once a full minute is measured", () => {
  const { clock, watch } = setup();
  const { verdicts } = run(watch, clock, 90, 0.61);
  assert.equal(verdicts.length, 1);
  assert.equal(verdicts[0].kind, "slow");
  assert.equal(verdicts[0].speed, 0.61);
  assert.ok(verdicts[0].atSec >= 60, "never before a full minute");
});

test("a stream at real time is never reported", () => {
  const { clock, watch } = setup();
  assert.deepEqual(run(watch, clock, 600, 1.0).verdicts, []);
});

test("a slow start (connecting to the camera) does not warn once the stream keeps up", () => {
  const { clock, watch } = setup();
  clock.t += 5000; // 5 s connecting, no progress lines
  assert.deepEqual(run(watch, clock, 300, 1.0).verdicts, []);
});

test("while it stays slow, it warns at most every 5 minutes", () => {
  const { clock, watch } = setup();
  const { verdicts } = run(watch, clock, 60 + 11 * 60, 0.8);
  assert.equal(verdicts.filter((v) => v.kind === "slow").length, 3); // ~1 min, ~6 min, ~11 min
});

test("recovery is reported once, at 0.99x or better", () => {
  const { clock, watch } = setup();
  const a = run(watch, clock, 90, 0.8);
  const b = run(watch, clock, 120, 1.0, a.media);
  assert.deepEqual(b.verdicts.map((v) => v.kind), ["recovered"]);
});

test("the warning level is 0.97x: 0.96x warns, 0.975x does not", () => {
  const a = setup();
  assert.deepEqual(run(a.watch, a.clock, 90, 0.96).verdicts.map((v) => v.kind), ["slow"]);
  const b = setup();
  assert.deepEqual(run(b.watch, b.clock, 600, 0.975).verdicts, []);
});

test("between the two levels (0.98x) after a slow spell: no new warning, no recovery yet", () => {
  const { clock, watch } = setup();
  const a = run(watch, clock, 90, 0.9);
  assert.deepEqual(a.verdicts.map((v) => v.kind), ["slow"]);
  assert.deepEqual(run(watch, clock, 600, 0.98, a.media).verdicts, []);
});

test("lines without a time (N/A, negative start) are ignored; a time jump back starts over", () => {
  const { clock, watch } = setup();
  assert.equal(watch.feed("size=N/A time=N/A bitrate=N/A speed=N/A"), null);
  assert.equal(watch.feed("time=-00:00:00.04"), null);
  const a = run(watch, clock, 50, 1.0, 3000);
  const b = run(watch, clock, 50, 1.0, 0); // timestamps restart from 0
  assert.deepEqual([...a.verdicts, ...b.verdicts], []);
});
