// Which button clicks become reels (decided by Hassan, 2026-12-20).
//
// The button relays every click, and one push can arrive as two packets a few
// hundred ms apart (seen on all three Padel One buttons). The rules:
//   - first click on an idle court → reel now (window ends at the click)
//   - a click within the next 30s → books ONE follow-up reel for the next 30s
//   - more clicks in that 30s → ignored (the follow-up covers them)
//   - the follow-up opens its own 30s period, so clicks keep chaining
//   - a click within 3s of the previous click is the same push → dropped
//
// Run:  npm run build && node --test test/highlight-press-scheduler.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { HighlightPressScheduler } = require(
  "../dist/src/application/services/HighlightPressScheduler.js"
);

const SPAN = 30_000;
const DEDUPE = 3_000;
const T = 1_800_000_000_000;

/** A scheduler on a fake clock. `advance(ms)` fires any timers that come due. */
function rig() {
  let now = T;
  let timers = [];
  const reels = [];
  const logs = [];
  const log = (level) => (msg, meta) => logs.push({ level, msg, meta });
  const scheduler = new HighlightPressScheduler({
    reelSpanMs: SPAN,
    dedupeMs: DEDUPE,
    makeReel: (courtId, pressAtMs, reason) => reels.push({ courtId, at: pressAtMs - T, reason }),
    logger: { info: log("info"), warn: log("warn"), error: log("error"), debug: log("debug") },
    now: () => now,
    setTimer: (fn, ms) => {
      const t = { fn, at: now + ms };
      timers.push(t);
      return t;
    },
    clearTimer: (t) => {
      timers = timers.filter((x) => x !== t);
    },
  });
  const advance = (ms) => {
    const target = now + ms;
    for (;;) {
      const due = timers.filter((t) => t.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      timers = timers.filter((t) => t !== due);
      now = due.at;
      due.fn();
    }
    now = target;
  };
  /** Click on `court` at offset `ms` from T (advancing the clock to it first). */
  const click = (ms, court = "c1") => {
    advance(T + ms - now);
    return scheduler.press(court, T + ms);
  };
  return { scheduler, reels, logs, advance, click, pending: () => timers.length };
}

test("a single click makes exactly one reel, straight away", () => {
  const r = rig();
  assert.equal(r.click(0), "reel");
  r.advance(120_000);
  assert.deepEqual(r.reels, [{ courtId: "c1", at: 0, reason: "press" }]);
});

test("the Padel One bounce (second packet 0.27s later) does not make a second reel", () => {
  const r = rig();
  assert.equal(r.click(0), "reel");
  assert.equal(r.click(270), "ignored-duplicate");
  r.advance(120_000);
  assert.equal(r.reels.length, 1);
});

test("a click within 30s books one follow-up reel covering the next 30s, back to back", () => {
  const r = rig();
  r.click(0);
  assert.equal(r.click(12_000), "queued");
  assert.equal(r.reels.length, 1, "the follow-up waits for its footage");
  r.advance(T + SPAN - (T + 12_000) - 1);
  assert.equal(r.reels.length, 1);
  r.advance(1);
  // Window of reel 1 ends at 0, window of reel 2 ends at 30s: they join exactly.
  assert.deepEqual(r.reels, [
    { courtId: "c1", at: 0, reason: "press" },
    { courtId: "c1", at: SPAN, reason: "chained" },
  ]);
});

test("more clicks in the same 30s are covered by the booked follow-up", () => {
  const r = rig();
  r.click(0);
  assert.equal(r.click(5_000), "queued");
  assert.equal(r.click(15_000), "ignored-covered");
  assert.equal(r.click(25_000), "ignored-covered");
  r.advance(120_000);
  assert.equal(r.reels.length, 2);
});

test("reels keep chaining while people keep pressing", () => {
  const r = rig();
  r.click(0); // reel @0
  r.click(10_000); // books @30
  r.click(40_000); // in period @30 → books @60
  r.click(75_000); // in period @60 → books @90
  r.advance(200_000);
  assert.deepEqual(
    r.reels.map((x) => [x.at, x.reason]),
    [
      [0, "press"],
      [30_000, "chained"],
      [60_000, "chained"],
      [90_000, "chained"],
    ]
  );
});

test("the chain ends when the clicks stop, and the next click starts fresh", () => {
  const r = rig();
  r.click(0);
  r.click(10_000); // follow-up @30, period 30..60 with nothing booked
  assert.equal(r.click(65_000), "reel"); // period over → a fresh reel at the click
  r.advance(200_000);
  assert.deepEqual(r.reels.map((x) => [x.at, x.reason]), [
    [0, "press"],
    [30_000, "chained"],
    [65_000, "press"],
  ]);
});

test("a click 30s+ after an un-followed reel is a fresh reel, not a follow-up", () => {
  const r = rig();
  r.click(0);
  assert.equal(r.click(31_000), "reel");
  r.advance(200_000);
  assert.deepEqual(r.reels.map((x) => x.at), [0, 31_000]);
});

test("the bounce of a click that was itself ignored still counts as the same push", () => {
  const r = rig();
  r.click(0);
  r.click(10_000); // books @30
  assert.equal(r.click(29_900), "ignored-covered");
  // Its bounce lands just after the follow-up opened the next period. Without
  // the rule it would book a third reel nobody asked for.
  assert.equal(r.click(30_200), "ignored-duplicate");
  r.advance(200_000);
  assert.equal(r.reels.length, 2);
});

test("courts are independent", () => {
  const r = rig();
  assert.equal(r.click(0, "c1"), "reel");
  assert.equal(r.click(200, "c2"), "reel", "another court is never a bounce of c1");
  assert.equal(r.click(10_000, "c2"), "queued");
  r.advance(200_000);
  assert.deepEqual(
    r.reels.map((x) => [x.courtId, x.at]).sort(),
    [["c1", 0], ["c2", 200], ["c2", 30_200]].sort()
  );
});

test("a click arriving as its follow-up comes due, before the timer fires, does not double up", () => {
  const r = rig();
  r.click(0);
  r.click(10_000); // books @30
  // Click at exactly 30.5s, delivered BEFORE the clock has run the timer.
  assert.equal(r.scheduler.press("c1", T + 30_500), "queued");
  assert.equal(r.pending(), 1, "the old timer was replaced, not duplicated");
  r.advance(200_000);
  assert.deepEqual(r.reels.map((x) => [x.at, x.reason]), [
    [0, "press"],
    [30_000, "chained"],
    [60_000, "chained"],
  ]);
});

test("stop() drops booked follow-ups", () => {
  const r = rig();
  r.click(0);
  r.click(10_000);
  r.scheduler.stop();
  r.advance(200_000);
  assert.equal(r.reels.length, 1);
});

test("every dropped click is logged with its reason", () => {
  const r = rig();
  r.click(0);
  r.click(100);
  r.click(10_000);
  r.click(20_000);
  const msgs = r.logs.map((l) => l.msg);
  assert.ok(msgs.includes("Highlight press ignored: same push as the previous click"));
  assert.ok(msgs.includes("Highlight press booked a follow-up reel"));
  assert.ok(msgs.includes("Highlight press ignored: the booked follow-up reel covers it"));
});
