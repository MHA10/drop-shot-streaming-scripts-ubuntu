// Behavioural tests for sending team names to the physical scoreboard:
// ScoreboardNamesForwarder (sanitise, dedupe, clear, retry), SupabaseListener's
// raw-names hook, and SerialHighlightListener.sendNames / names log surfacing.
//
// Run:  npm run build && node --test test/scoreboard-names.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const {
  ScoreboardNamesForwarder,
  sanitizeScoreboardName,
  MAX_NAME_CHARS,
  NAMES_MAX_ATTEMPTS,
} = require("../dist/src/application/services/ScoreboardNamesForwarder.js");
const { SupabaseListener } = require("../dist/src/infrastructure/listeners/SupabaseListener.js");
const SupaMod = require("../dist/src/infrastructure/services/SupabaseService.js");
const { SerialHighlightListener } = require("../dist/src/infrastructure/services/SerialHighlightListener.js");

const COURT = "1ffe7135-b170-49f4-a433-6218d88c07d0";

function fakeLogger() {
  const lines = [];
  const rec = (level) => (msg, meta) => lines.push({ level, msg, meta });
  return { lines, info: rec("info"), warn: rec("warn"), error: rec("error"), debug: rec("debug") };
}

function fakeSink({ ok = true } = {}) {
  return {
    ok,
    sent: [],
    sendNames(courtId, a, b) {
      this.sent.push([courtId, a, b]);
      return this.ok;
    },
  };
}

// ── sanitising ──────────────────────────────────────────────────────────────

test("sanitize: ASCII only, no pipes, collapsed spaces, capped length", () => {
  assert.equal(sanitizeScoreboardName("  Ali  &   Omar "), "Ali & Omar");
  assert.equal(sanitizeScoreboardName("Zoë & José"), "Zo & Jos");
  assert.equal(sanitizeScoreboardName("A|B"), "A B");
  assert.equal(sanitizeScoreboardName("علی"), "");
  assert.equal(sanitizeScoreboardName(null), "");
  const long = sanitizeScoreboardName("X".repeat(100));
  assert.equal(long.length, MAX_NAME_CHARS);
  // The whole Arduino line must fit its 96-byte buffer.
  assert.ok(`NAMES|${long}|${long}`.length < 96);
});

// ── forwarder ───────────────────────────────────────────────────────────────

// Forwarder with a controllable clock.
function newForwarder(sink, log = fakeLogger()) {
  const clock = { t: 1_000_000 };
  const f = new ScoreboardNamesForwarder(sink, log, () => clock.t);
  return { f, clock, log };
}

test("forwarder: sends once, skips identical repeats, re-sends on change", () => {
  const sink = fakeSink();
  const { f } = newForwarder(sink);
  f.handle(COURT, "Ali & Omar", "Sam & Bilal");
  f.handle(COURT, "Ali & Omar", "Sam & Bilal"); // a score UPDATE, names unchanged
  f.handle(COURT, " Ali  & Omar", "Sam & Bilal"); // same after sanitising
  assert.equal(sink.sent.length, 1);
  f.handle(COURT, "Ali & Omar", "Sam & Zain");
  assert.deepEqual(sink.sent, [
    [COURT, "Ali & Omar", "Sam & Bilal"],
    [COURT, "Ali & Omar", "Sam & Zain"],
  ]);
});

test("forwarder: a row with no names clears once, never as placeholders (Hamza #2)", () => {
  const sink = fakeSink();
  const { f } = newForwarder(sink);
  // Fresh forwarder = right after a streamer restart: nothing known about the
  // board, so the empty row must still go out — that is what wipes old names.
  f.handle(COURT, null, null);
  f.handle(COURT, null, ""); // the next score UPDATE: same (empty) names
  assert.deepEqual(sink.sent, [[COURT, "", ""]]);
});

test("forwarder: a row's names going empty mid-stream clears the board", () => {
  const sink = fakeSink();
  const { f } = newForwarder(sink);
  f.handle(COURT, "Ali", "Sam");
  f.handle(COURT, null, null); // match ended: the row no longer has names
  assert.deepEqual(sink.sent, [
    [COURT, "Ali", "Sam"],
    [COURT, "", ""],
  ]);
});

test("forwarder: end() always clears, even with nothing known (restart), and the next stream starts fresh", () => {
  const sink = fakeSink();
  const { f } = newForwarder(sink);
  f.end(COURT); // streamer restarted mid-stream, then the stream stopped
  assert.deepEqual(sink.sent, [[COURT, "", ""]]);
  f.onConfirmed(COURT, "", ""); // board confirmed: court forgotten
  f.handle(COURT, "Ali", "Sam"); // next stream
  assert.deepEqual(sink.sent.at(-1), [COURT, "Ali", "Sam"]);
});

test("forwarder: unconfirmed send is retried on the court's traffic (restart drop)", () => {
  const sink = fakeSink();
  const { f, clock } = newForwarder(sink);
  f.handle(COURT, "Ali", "Sam"); // leader just reset: it can't route this yet
  f.onCourtTraffic(COURT); // too soon after the send: no resend
  assert.equal(sink.sent.length, 1);
  clock.t += 15_000;
  f.onCourtTraffic(COURT); // leader has now heard the court: resend
  assert.equal(sink.sent.length, 2);
  f.onConfirmed(COURT, "Ali", "Sam");
  clock.t += 60_000;
  f.onCourtTraffic(COURT); // confirmed: quiet from now on
  assert.equal(sink.sent.length, 2);
});

test("forwarder: a failed write (port down) is retried on traffic, not marked done", () => {
  const sink = fakeSink({ ok: false });
  const { f, clock, log } = newForwarder(sink);
  f.handle(COURT, "Ali", "Sam");
  sink.ok = true;
  clock.t += 15_000;
  f.onCourtTraffic(COURT);
  assert.equal(sink.sent.length, 2);
  assert.ok(log.lines.some((l) => l.level === "warn"));
});

test("forwarder: an unconfirmed clear after end() is retried too, then forgotten", () => {
  const sink = fakeSink();
  const { f, clock } = newForwarder(sink);
  f.handle(COURT, "Ali", "Sam");
  f.onConfirmed(COURT, "Ali", "Sam");
  f.end(COURT);
  clock.t += 15_000;
  f.onCourtTraffic(COURT);
  assert.deepEqual(sink.sent.slice(1), [[COURT, "", ""], [COURT, "", ""]]);
  f.onConfirmed(COURT, "", "");
  clock.t += 15_000;
  f.onCourtTraffic(COURT);
  assert.equal(sink.sent.length, 3);
});

test("forwarder: a stale confirmation (old names) does not confirm the new ones", () => {
  const sink = fakeSink();
  const { f, clock } = newForwarder(sink);
  f.handle(COURT, "Ali", "Sam");
  f.handle(COURT, "Ali", "Zain");
  f.onConfirmed(COURT, "Ali", "Sam"); // the earlier send's report
  clock.t += 15_000;
  f.onCourtTraffic(COURT);
  assert.deepEqual(sink.sent.at(-1), [COURT, "Ali", "Zain"]);
});

test("forwarder: retries are capped, and a change restarts them", () => {
  const sink = fakeSink();
  const { f, clock } = newForwarder(sink);
  f.handle(COURT, "Ali", "Sam");
  for (let i = 0; i < 20; i++) {
    clock.t += 15_000;
    f.onCourtTraffic(COURT);
  }
  assert.equal(sink.sent.length, NAMES_MAX_ATTEMPTS);
  f.handle(COURT, "Ali", "Zain");
  assert.equal(sink.sent.length, NAMES_MAX_ATTEMPTS + 1);
});

test("forwarder: traffic for a court with nothing pending sends nothing", () => {
  const sink = fakeSink();
  const { f, clock } = newForwarder(sink);
  clock.t += 60_000;
  f.onCourtTraffic(COURT);
  assert.equal(sink.sent.length, 0);
});

test("forwarder: never throws, even if the sink does", () => {
  const { f } = newForwarder({ sendNames() { throw new Error("boom"); } });
  assert.doesNotThrow(() => f.handle(COURT, "Ali", "Sam"));
  assert.doesNotThrow(() => f.end(COURT));
});

// ── SupabaseListener raw-names hook ────────────────────────────────────────

function fakeService(row) {
  const active = new Set();
  return {
    isEnabled() { return true; },
    subscribeToTable(name) { active.add(name); return {}; },
    isChannelActive(name) { return active.has(name); },
    unsubscribe(name) { active.delete(name); return Promise.resolve(); },
    unsubscribeAll() { active.clear(); return Promise.resolve(); },
    getClient() {
      const q = {
        from() { return q; },
        select() { return q; },
        eq() { return q; },
        maybeSingle() { return Promise.resolve({ data: row, error: null }); },
      };
      return q;
    },
  };
}

function newListener(svc) {
  SupaMod.SupabaseService.instance = svc;
  const l = new SupabaseListener("score", "score_board");
  l.scoreImageDir = mkdtempSync(join(tmpdir(), "names-ov-"));
  return l;
}

const tick = () => new Promise((r) => setImmediate(r));

// SupabaseListener narrates to stdout (emoji status lines). `node --test` reads
// its own message stream from the child's stdout and intermittently fails with
// "Unable to deserialize cloned data" when that output interleaves with it, so
// the listener tests run with console output captured instead of printed.
async function quietly(fn) {
  const orig = { log: console.log, error: console.error };
  const captured = [];
  console.log = (...a) => captured.push(["log", a.join(" ")]);
  console.error = (...a) => captured.push(["error", a.join(" ")]);
  try {
    return await fn(captured);
  } finally {
    console.log = orig.log;
    console.error = orig.error;
  }
}

test("listener: row names on subscribe and UPDATE; stream end is a separate signal", () => quietly(async () => {
  const l = newListener(fakeService({ red_team: "Ali & Omar", blue_team: "Sam & Bilal" }));
  const seen = [];
  const ended = [];
  l.onTeamNames((c, r, b) => seen.push([c, r, b]));
  l.onCourtEnded((c) => ended.push(c));

  l.subscribeToCourt(COURT);
  await tick();
  // An UPDATE with no team columns is "no names" (null), never "TEAM A"/"TEAM B",
  // and never mistaken for the stream ending.
  l.handleAllEvents({
    new: { court_id: COURT, red_score: "15", blue_score: "0", red_games: "0", blue_games: "0" },
  });
  await l.writeChainByCourt.get(COURT); // let the overlay render finish
  assert.deepEqual(ended, []);
  await l.unsubscribeFromCourt(COURT);

  assert.deepEqual(seen, [
    [COURT, "Ali & Omar", "Sam & Bilal"],
    [COURT, null, null],
  ]);
  assert.deepEqual(ended, [COURT]);
}));


test("listener: no names listener means no extra Supabase read and nothing breaks", () => quietly(async () => {
  let reads = 0;
  const svc = fakeService(null);
  const orig = svc.getClient;
  svc.getClient = () => { reads++; return orig(); };
  const l = newListener(svc);
  l.subscribeToCourt(COURT);
  await tick();
  await l.unsubscribeFromCourt(COURT);
  assert.equal(reads, 0);
}));

test("listener: a throwing names listener cannot break the overlay path", () => quietly(async (captured) => {
  const l = newListener(fakeService(null));
  l.onTeamNames(() => { throw new Error("boom"); });
  l.subscribeToCourt(COURT);
  assert.doesNotThrow(() =>
    l.handleAllEvents({
      new: { court_id: COURT, red_score: "1", blue_score: "0", red_games: "0", blue_games: "0" },
    })
  );
  await l.writeChainByCourt.get(COURT);
  assert.ok(captured.some(([level, msg]) => level === "error" && msg.includes("Team names listener failed")));
}));

// ── SerialHighlightListener ────────────────────────────────────────────────

test("serial: sendNames writes one JSON line to an open port; empty side is null (Hamza #1)", () => {
  const l = new SerialHighlightListener("auto", 115200, fakeLogger());
  assert.equal(l.sendNames(COURT, "A", "B"), false); // no port yet

  const writes = [];
  l.port = { isOpen: true, write(data, cb) { writes.push(data); cb && cb(); } };
  assert.equal(l.sendNames(COURT, "Ali & Omar", "Sam"), true);
  assert.equal(l.sendNames(COURT, "", ""), true);
  assert.ok(writes.every((w) => w.endsWith("\n")));
  assert.deepEqual(JSON.parse(writes[0]), {
    type: "names", courtId: COURT, sideA: "Ali & Omar", sideB: "Sam",
  });
  // The documented clear: sideA/sideB null, not "".
  assert.deepEqual(JSON.parse(writes[1]), {
    type: "names", courtId: COURT, sideA: null, sideB: null,
  });

  l.port = { isOpen: false, write() { throw new Error("must not write"); } };
  assert.equal(l.sendNames(COURT, "A", "B"), false);
});

test("serial: court traffic is reported for scoreboard packets, not button or leader packets", () => {
  const l = new SerialHighlightListener("auto", 115200, fakeLogger());
  const seen = [];
  l.onCourtTraffic((c) => seen.push(c));
  l.handleLine(JSON.stringify({ type: "heartbeat", source: "ESP8266", courtId: COURT }));
  l.handleLine(JSON.stringify({ type: "score", courtId: COURT, scoreA: "15", scoreB: "0" }));
  l.handleLine(JSON.stringify({ type: "heartbeat", source: "BUTTON", courtId: COURT }));
  l.handleLine(JSON.stringify({ type: "heartbeat", source: "ESP32" }));
  assert.deepEqual(seen, [COURT, COURT]);
});

test("serial: the ESP8266's 'names written' report becomes a confirmation", () => {
  const l = new SerialHighlightListener("auto", 115200, fakeLogger());
  const confirmed = [];
  l.onNamesConfirmed((c, a, b) => confirmed.push([c, a, b]));
  const log = (source, message) =>
    l.handleLine(JSON.stringify({ type: "log", source, courtId: COURT, level: "info", message }));
  log("ESP8266", "names written to arduino: ALI & OMAR | SAM");
  log("ESP8266", "names written to arduino:  | "); // a clear
  log("ESP8266", "arduino names diverged (it likely reset) - rewrote: A | B"); // not an ack
  log("ARDUINO", "namesOk=1|namesBad=0|A=ALI|B=SAM"); // not an ack
  assert.deepEqual(confirmed, [
    [COURT, "ALI & OMAR", "SAM"],
    [COURT, "", ""],
  ]);
});

test("serial: names log packets from the boards are surfaced; other logs go to the board log", () => {
  const log = fakeLogger();
  const l = new SerialHighlightListener("auto", 115200, log);
  l.handleLine(JSON.stringify({
    type: "log", source: "ESP8266", courtId: COURT, level: "info",
    message: "names written to arduino: ALI | SAM",
  }));
  l.handleLine(JSON.stringify({
    type: "log", source: "ESP8266", courtId: COURT, level: "info",
    message: "mesh topology changed, peers=4",
  }));
  const names = log.lines.filter((x) => x.msg === "Scoreboard names report from court hardware");
  assert.equal(names.length, 1);
  assert.equal(names[0].meta.message, "names written to arduino: ALI | SAM");
  // Rebase of #54: every other log packet is printed once, as "ESP32 board log".
  const other = log.lines.filter((x) => x.msg === "ESP32 board log");
  assert.equal(other.length, 1);
  assert.equal(other[0].meta.message, "mesh topology changed, peers=4");
});
