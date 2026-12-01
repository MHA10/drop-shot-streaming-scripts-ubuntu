// Follow-up to #55 (Hamza's review, 2026-12-01): the races between a court's
// stream stop / start and its names read, and re-arming the resend when the
// board later reports other names. Each listener test wires the REAL
// SupabaseListener to the REAL ScoreboardNamesForwarder and checks what the
// physical board would be sent, in order.
//
// Run:  npm run build && node --test test/scoreboard-names-followup.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { ScoreboardNamesForwarder } = require("../dist/src/application/services/ScoreboardNamesForwarder.js");
const { SupabaseListener } = require("../dist/src/infrastructure/listeners/SupabaseListener.js");
const SupaMod = require("../dist/src/infrastructure/services/SupabaseService.js");

const COURT = "1ffe7135-b170-49f4-a433-6218d88c07d0";

function deferred() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
}

/**
 * A SupabaseService stand-in whose names reads and unsubscribes complete only
 * when the test says so. `row` is what a read returns at the moment it is
 * released; `onSubscribed` is the callback the service runs after a
 * (re)subscribe.
 */
function fakeService() {
  const active = new Set();
  const svc = {
    row: null,
    reads: [], // pending names reads, oldest first
    unsubs: [],
    autoReads: false,
    onSubscribed: null,
    isEnabled: () => true,
    subscribeToTable(name, _t, _cb, _e, _s, _f, _r, onSubscribed) {
      active.add(name);
      svc.onSubscribed = onSubscribed;
      return {};
    },
    isChannelActive: (name) => active.has(name),
    unsubscribe(name) {
      active.delete(name); // the real service drops the map entry before awaiting
      const d = deferred();
      svc.unsubs.push(d);
      return d.promise;
    },
    unsubscribeAll: () => Promise.resolve(),
    getClient() {
      const q = {
        from: () => q,
        select: () => q,
        eq: () => q,
        limit: () => Promise.resolve({ data: [], error: null }),
        maybeSingle() {
          if (svc.autoReads) return Promise.resolve({ data: svc.row, error: null });
          const d = deferred();
          svc.reads.push(d);
          return d.promise;
        },
      };
      return q;
    },
    /** Finish the oldest pending names read with the row as it is NOW. */
    releaseRead(row = svc.row) {
      svc.reads.shift().resolve({ data: row, error: null });
    },
  };
  return svc;
}

const tick = () => new Promise((r) => setImmediate(r));

async function quietly(fn) {
  const orig = { log: console.log, error: console.error, warn: console.warn };
  console.log = console.error = console.warn = () => {};
  try {
    return await fn();
  } finally {
    Object.assign(console, orig);
  }
}

function fakeLogger() {
  const noop = () => {};
  return { info: noop, warn: noop, error: noop, debug: noop };
}

/** Real listener + real forwarder; returns what the board is sent, as "A | B". */
function wired(svc) {
  SupaMod.SupabaseService.instance = svc;
  const l = new SupabaseListener("score", "score_board");
  l.scoreImageDir = mkdtempSync(join(tmpdir(), "names-fu-"));
  const board = [];
  const sink = {
    sendNames(_c, a, b) {
      board.push(`${a || "-"} | ${b || "-"}`);
      return true;
    },
  };
  const f = new ScoreboardNamesForwarder(sink, fakeLogger());
  l.onTeamNames((c, r, b) => f.handle(c, r, b));
  l.onCourtEnded((c) => f.end(c));
  return { l, f, board };
}

const names = (red, blue) => ({ court_id: COURT, red_team: red, blue_team: blue });

test("overlap: a stop that overlaps the next start does not blank the new stream's names", () => quietly(async () => {
  const svc = fakeService();
  const { l, board } = wired(svc);

  svc.row = names("PREV", "BOOKING");
  l.subscribeToCourt(COURT);
  svc.releaseRead();
  await tick();

  const stopping = l.unsubscribeFromCourt(COURT); // waits on the channel removal
  svc.row = names("NEXT", "BOOKING");
  l.subscribeToCourt(COURT); // the next stream starts meanwhile
  svc.releaseRead();
  await tick();
  svc.unsubs[0].resolve(); // the old stop finishes last
  await stopping;

  assert.deepEqual(board, ["PREV | BOOKING", "NEXT | BOOKING"]);
}));

test("overlap: a stop that does NOT overlap still clears the board", () => quietly(async () => {
  const svc = fakeService();
  const { l, board } = wired(svc);
  svc.row = names("ALI", "SAM");
  l.subscribeToCourt(COURT);
  svc.releaseRead();
  await tick();
  const stopping = l.unsubscribeFromCourt(COURT);
  svc.unsubs[0].resolve();
  await stopping;
  assert.deepEqual(board, ["ALI | SAM", "- | -"]);
}));

test("late read: a names read that finishes after the stop is dropped", () => quietly(async () => {
  const svc = fakeService();
  const { l, board } = wired(svc);
  svc.row = names("ALI", "SAM");
  l.subscribeToCourt(COURT); // its read is still in flight...
  const stopping = l.unsubscribeFromCourt(COURT);
  svc.unsubs[0].resolve();
  await stopping; // ...when the stream stops
  svc.releaseRead();
  await tick();
  assert.deepEqual(board, ["- | -"]); // not ["- | -", "ALI | SAM"]
}));

test("late read: a names read overtaken by a live UPDATE is dropped", () => quietly(async () => {
  const svc = fakeService();
  const { l, board } = wired(svc);
  l.subscribeToCourt(COURT);
  const oldRow = names("OLD", "PAIR"); // what the read saw
  l.handleAllEvents({ eventType: "UPDATE", new: names("NEW", "PAIR") });
  svc.releaseRead(oldRow); // ...but it lands after the UPDATE
  await tick();
  assert.deepEqual(board, ["NEW | PAIR"]); // not ["NEW | PAIR", "OLD | PAIR"]
}));

test("late read: a read from an earlier session is dropped once a new session starts", () => quietly(async () => {
  const svc = fakeService();
  const { l, board } = wired(svc);
  svc.row = names("PREV", "BOOKING");
  l.subscribeToCourt(COURT); // read #1 in flight
  const stopping = l.unsubscribeFromCourt(COURT);
  svc.unsubs[0].resolve();
  await stopping;
  svc.row = names("NEXT", "BOOKING");
  l.subscribeToCourt(COURT); // read #2 in flight, channel active again
  svc.releaseRead(names("PREV", "BOOKING")); // read #1 lands now
  svc.releaseRead(); // read #2
  await tick();
  assert.deepEqual(board, ["- | -", "NEXT | BOOKING"]);
}));

test("reconnect: names changed while the link was down arrive on resubscribe", () => quietly(async () => {
  const svc = fakeService();
  svc.autoReads = true;
  const { l, board } = wired(svc);
  svc.row = names("ALI", "SAM");
  l.subscribeToCourt(COURT);
  await tick();
  svc.onSubscribed(); // first SUBSCRIBED: same names, deduped
  await tick();
  svc.row = names("ALI", "ZAIN"); // changed during an outage, no point yet
  svc.onSubscribed(); // the channel rejoined
  await tick();
  assert.deepEqual(board, ["ALI | SAM", "ALI | ZAIN"]);
}));

// ── Forwarder: re-arm when the board reports other names ──────────────────

function forwarder() {
  const sent = [];
  const clock = { t: 1_000_000 };
  const f = new ScoreboardNamesForwarder(
    { sendNames: (_c, a, b) => (sent.push([a, b]), true) },
    fakeLogger(),
    () => clock.t
  );
  return { f, sent, clock };
}

test("forwarder: a confirmed board that later reports other names gets the target again", () => {
  const { f, sent, clock } = forwarder();
  f.handle(COURT, "Ali", "Sam");
  f.onConfirmed(COURT, "Ali", "Sam");
  clock.t += 60_000;
  f.onCourtTraffic(COURT);
  assert.equal(sent.length, 1); // confirmed: no resend

  f.onConfirmed(COURT, "Old", "Pair"); // e.g. an old leader's cache on ESP8266 reboot
  f.onCourtTraffic(COURT);
  assert.deepEqual(sent.at(-1), ["Ali", "Sam"]);
  assert.equal(sent.length, 2);

  f.onConfirmed(COURT, "Ali", "Sam");
  clock.t += 60_000;
  f.onCourtTraffic(COURT);
  assert.equal(sent.length, 2); // confirmed again: quiet
});

test("forwarder: a re-armed court gets a fresh retry budget", () => {
  const { f, sent, clock } = forwarder();
  f.handle(COURT, "Ali", "Sam");
  for (let i = 0; i < 20; i++) {
    clock.t += 15_000;
    f.onCourtTraffic(COURT);
  }
  f.onConfirmed(COURT, "Ali", "Sam"); // finally confirmed after the cap
  const before = sent.length;
  f.onConfirmed(COURT, "Other", "Names");
  f.onCourtTraffic(COURT);
  assert.equal(sent.length, before + 1);
});

test("forwarder: a matching report on a confirmed board changes nothing", () => {
  const { f, sent, clock } = forwarder();
  f.handle(COURT, "Ali", "Sam");
  f.onConfirmed(COURT, "Ali", "Sam");
  f.onConfirmed(COURT, "Ali", "Sam");
  clock.t += 60_000;
  f.onCourtTraffic(COURT);
  assert.equal(sent.length, 1);
});

test("forwarder: a confirmed re-arm resends within 15 s of the last send", () => {
  const { f, sent, clock } = forwarder();
  f.handle(COURT, "Ali", "Sam");
  f.onConfirmed(COURT, "Ali", "Sam");
  clock.t += 1_000;
  f.onConfirmed(COURT, "Old", "Pair");
  f.onCourtTraffic(COURT);
  assert.equal(sent.length, 2);
});

test("forwarder: an idle board (stream over, clear confirmed) that shows names again is cleared again", () => {
  const { f, sent, clock } = forwarder();
  f.handle(COURT, "Ali", "Sam");
  f.onConfirmed(COURT, "Ali", "Sam");
  f.end(COURT);
  f.onConfirmed(COURT, "", ""); // the clear landed
  clock.t += 60_000;
  f.onCourtTraffic(COURT);
  assert.equal(sent.length, 2); // quiet while it stays clear

  f.onConfirmed(COURT, "Ali", "Sam"); // the ESP8266 rebooted and got old names back
  f.onCourtTraffic(COURT);
  assert.deepEqual(sent.at(-1), ["", ""]);
  assert.equal(sent.length, 3);
});

test("listener: only the newest names read sends (a slow earlier read is dropped)", () => quietly(async () => {
  const svc = fakeService();
  const { l, board } = wired(svc);
  svc.row = names("OLD", "PAIR");
  l.subscribeToCourt(COURT); // read #1 sees OLD, but is slow
  svc.row = names("NEW", "PAIR"); // renamed before the channel joined: no UPDATE
  svc.onSubscribed(); // read #2 at SUBSCRIBED
  svc.reads[1].resolve({ data: svc.row, error: null }); // #2 lands first
  await tick();
  svc.reads[0].resolve({ data: names("OLD", "PAIR"), error: null }); // #1 lands last
  await tick();
  assert.deepEqual(board, ["NEW | PAIR"]); // not ["NEW | PAIR", "OLD | PAIR"]
}));

// ── Start before stop (Hamza's review of #56, 2026-12-01) ──────────────────
// The old stream is marked stopped before its ffmpeg exits, so the next start
// on the court can finish first. It finds the old channel still listed.

test("start before stop: the new stream keeps its live score and names; the old stop stands down", () => quietly(async () => {
  const svc = fakeService();
  svc.autoReads = true;
  const { l, board } = wired(svc);
  svc.row = names("PREV", "PAIR");
  l.subscribeToCourt(COURT);
  await tick();

  const sessionAtStop = l.courtSession(COURT); // handleStopEvent reads it first
  svc.row = names("NEXT", "PAIR");
  l.subscribeToCourt(COURT); // the new start completes while the old ffmpeg exits
  await tick();
  await l.unsubscribeFromCourt(COURT, sessionAtStop); // the old stop resumes

  assert.equal(svc.isChannelActive(`score-${COURT}`), true);
  assert.equal(svc.unsubs.length, 0);
  assert.deepEqual(board, ["PREV | PAIR", "NEXT | PAIR"]);
}));

test("start before stop: a stop with no newer start still unsubscribes and clears", () => quietly(async () => {
  const svc = fakeService();
  svc.autoReads = true;
  const { l, board } = wired(svc);
  svc.row = names("ALI", "SAM");
  l.subscribeToCourt(COURT);
  await tick();
  const stopping = l.unsubscribeFromCourt(COURT, l.courtSession(COURT));
  svc.unsubs[0].resolve();
  await stopping;
  assert.equal(svc.isChannelActive(`score-${COURT}`), false);
  assert.deepEqual(board, ["ALI | SAM", "- | -"]);
}));

test("start before stop: the kept channel's overlay redraws from scratch for the new stream", () => quietly(async () => {
  const svc = fakeService();
  svc.autoReads = true;
  const { l } = wired(svc);
  l.subscribeToCourt(COURT);
  l.lastRenderedTextByCourt.set(COURT, "old score");
  l.liveThisSession.add(COURT);
  l.subscribeToCourt(COURT);
  assert.equal(l.lastRenderedTextByCourt.has(COURT), false);
  assert.equal(l.liveThisSession.has(COURT), false);
}));
