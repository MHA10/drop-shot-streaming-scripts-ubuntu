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

test("forwarder: sends once, skips identical repeats, re-sends on change", () => {
  const sink = fakeSink();
  const f = new ScoreboardNamesForwarder(sink, fakeLogger());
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

test("forwarder: missing names are sent empty, never as placeholders", () => {
  const sink = fakeSink();
  const f = new ScoreboardNamesForwarder(sink, fakeLogger());
  f.handle(COURT, "", null);
  assert.deepEqual(sink.sent, [[COURT, "", ""]]);
});

test("forwarder: clear sends empty names once, then forgets the court", () => {
  const sink = fakeSink();
  const f = new ScoreboardNamesForwarder(sink, fakeLogger());
  f.handle(COURT, "Ali", "Sam");
  f.handle(COURT, null, null);
  f.handle(COURT, null, null); // second stop: nothing to clear
  assert.deepEqual(sink.sent, [
    [COURT, "Ali", "Sam"],
    [COURT, "", ""],
  ]);
  // Next stream starts clean: the same names go out again.
  f.handle(COURT, "Ali", "Sam");
  assert.equal(sink.sent.length, 3);
});

test("forwarder: clear is a no-op for a court never sent anything", () => {
  const sink = fakeSink();
  const f = new ScoreboardNamesForwarder(sink, fakeLogger());
  f.handle(COURT, null, null);
  assert.equal(sink.sent.length, 0);
});

test("forwarder: a failed write is not marked sent, so the next update retries", () => {
  const sink = fakeSink({ ok: false });
  const log = fakeLogger();
  const f = new ScoreboardNamesForwarder(sink, log);
  f.handle(COURT, "Ali", "Sam");
  sink.ok = true;
  f.handle(COURT, "Ali", "Sam");
  assert.equal(sink.sent.length, 2);
  assert.ok(log.lines.some((l) => l.level === "warn"));
});

test("forwarder: never throws, even if the sink does", () => {
  const f = new ScoreboardNamesForwarder(
    { sendNames() { throw new Error("boom"); } },
    fakeLogger()
  );
  assert.doesNotThrow(() => f.handle(COURT, "Ali", "Sam"));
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

test("listener: emits row names on subscribe, raw names on UPDATE, null on unsubscribe", () => quietly(async () => {
  const l = newListener(fakeService({ red_team: "Ali & Omar", blue_team: "Sam & Bilal" }));
  const seen = [];
  l.onTeamNames((c, r, b) => seen.push([c, r, b]));

  l.subscribeToCourt(COURT);
  await tick();
  // An UPDATE with no team columns must not turn into "TEAM A"/"TEAM B".
  l.handleAllEvents({
    new: { court_id: COURT, red_score: "15", blue_score: "0", red_games: "0", blue_games: "0" },
  });
  await l.writeChainByCourt.get(COURT); // let the overlay render finish
  await l.unsubscribeFromCourt(COURT);

  assert.deepEqual(seen, [
    [COURT, "Ali & Omar", "Sam & Bilal"],
    [COURT, null, null],
    [COURT, null, null],
  ]);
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

test("serial: sendNames writes one JSON line to an open port, false when closed", () => {
  const l = new SerialHighlightListener("auto", 115200, fakeLogger());
  assert.equal(l.sendNames(COURT, "A", "B"), false); // no port yet

  const writes = [];
  l.port = { isOpen: true, write(data, cb) { writes.push(data); cb && cb(); } };
  assert.equal(l.sendNames(COURT, "Ali & Omar", "Sam"), true);
  assert.equal(writes.length, 1);
  assert.ok(writes[0].endsWith("\n"));
  assert.deepEqual(JSON.parse(writes[0]), {
    type: "names", courtId: COURT, sideA: "Ali & Omar", sideB: "Sam",
  });

  l.port = { isOpen: false, write() { throw new Error("must not write"); } };
  assert.equal(l.sendNames(COURT, "A", "B"), false);
});

test("serial: names log packets from the boards are surfaced; other logs stay quiet", () => {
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
});
