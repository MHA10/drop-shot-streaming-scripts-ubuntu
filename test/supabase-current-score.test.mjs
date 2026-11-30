// SupabaseListener: after a successful (re)subscribe it reads the court's current
// score once, so a stream whose score link dropped catches up on missed points
// (2026-11-30). A stream still STARTS blank (commit 264ad2d: never a stale score
// from a previous match), so the read is only drawn for a court that already had
// a live score this session. A read older than a live update, overtaken by a
// newer read, or finishing after the court was unsubscribed draws nothing.
//
// Run:  npm run build && node --test test/supabase-current-score.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { SupabaseListener } = require("../dist/src/infrastructure/listeners/SupabaseListener.js");
const SupaMod = require("../dist/src/infrastructure/services/SupabaseService.js");

const row = (court, a, b) => ({ court_id: court, red_score: String(a), blue_score: String(b), red_games: "1", blue_games: "0", red_team: "ALFA", blue_team: "BETA" });
const live = (court, a, b) => ({ eventType: "UPDATE", new: row(court, a, b) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A fake service: records the subscription; each current-row read takes the next
// answer from `answers` ({row, delayMs} or {error}).
function fakeService(answers = []) {
  const active = new Set();
  const svc = {
    subs: [],
    reads: 0,
    isEnabled() { return true; },
    subscribeToTable(name, _table, cb, _ev, _schema, _filter, _retry, onSubscribed) {
      active.add(name);
      svc.subs.push({ name, cb, onSubscribed });
      return {};
    },
    isChannelActive(name) { return active.has(name); },
    unsubscribe(name) { active.delete(name); return Promise.resolve(); },
    unsubscribeAll() { active.clear(); return Promise.resolve(); },
    getClient() {
      return {
        from: () => ({
          select: () => ({
            eq: () => ({
              // the first names read at subscribe (SupabaseListener.fetchInitialTeamNames)
              maybeSingle: async () => ({ data: null, error: null }),
              limit: async () => {
                const a = answers[svc.reads++] ?? { row: null };
                await sleep(a.delayMs ?? 0);
                return a.error ? { data: null, error: a.error } : { data: a.row ? [a.row] : [], error: null };
              },
            }),
          }),
        }),
      };
    },
  };
  return svc;
}

function newListener(svc) {
  SupaMod.SupabaseService.instance = svc;
  const l = new SupabaseListener("score", "score_board");
  l.scoreImageDir = mkdtempSync(join(tmpdir(), "ov-"));
  return l;
}
const settle = async (l, court) => { await sleep(20); await l.writeChainByCourt.get(court); };
const quiet = () => { const o = { log: console.log, warn: console.warn }; console.log = () => {}; console.warn = () => {}; return () => Object.assign(console, o); };

test("at stream start the saved row is NOT drawn: the scoreboard starts blank (it may be the last match)", async () => {
  const restore = quiet();
  try {
    const svc = fakeService([{ row: row("c1", 40, 30) }]);
    const l = newListener(svc);
    l.subscribeToCourt("c1");
    await svc.subs[0].onSubscribed();
    await sleep(20);
    assert.equal(svc.reads, 0, "not even read");
    assert.equal(l.lastRenderedTextByCourt.get("c1"), undefined);
    assert.ok(!existsSync(join(l.scoreImageDir, "c1.png")));
  } finally { restore(); }
});

test("after a reconnect, a stream that already showed a score catches up on the points it missed", async () => {
  const restore = quiet();
  try {
    const svc = fakeService([{ row: row("c1", 30, 15) }]);
    const l = newListener(svc);
    l.subscribeToCourt("c1");
    svc.subs[0].cb(live("c1", 15, 0));
    await settle(l, "c1");
    assert.equal(l.lastRenderedTextByCourt.get("c1"), "ALFA|BETA 15-0 1-0");
    // the link dropped, two points were played, the link is back
    await svc.subs[0].onSubscribed();
    await settle(l, "c1");
    assert.equal(l.lastRenderedTextByCourt.get("c1"), "ALFA|BETA 30-15 1-0");
  } finally { restore(); }
});

test("a live update that arrives during the read wins over the (older) read", async () => {
  const restore = quiet();
  try {
    const svc = fakeService([{ row: row("c1", 30, 0), delayMs: 50 }]);
    const l = newListener(svc);
    l.subscribeToCourt("c1");
    svc.subs[0].cb(live("c1", 15, 0));
    const reading = svc.subs[0].onSubscribed();
    await sleep(10);
    svc.subs[0].cb(live("c1", 40, 0)); // newer, live
    await reading;
    await settle(l, "c1");
    assert.equal(l.lastRenderedTextByCourt.get("c1"), "ALFA|BETA 40-0 1-0");
  } finally { restore(); }
});

test("a live update during the read wins even if the clock steps back meanwhile (NTP correction)", async () => {
  const restore = quiet();
  const realNow = Date.now;
  try {
    const svc = fakeService([{ row: row("c1", 30, 0), delayMs: 50 }]);
    const l = newListener(svc);
    l.subscribeToCourt("c1");
    svc.subs[0].cb(live("c1", 15, 0));
    const reading = svc.subs[0].onSubscribed();
    await sleep(10);
    const stepBack = realNow() - 60_000;
    Date.now = () => stepBack; // the clock is corrected backwards during the read
    svc.subs[0].cb(live("c1", 40, 0)); // newer, live
    await reading;
    Date.now = realNow;
    await settle(l, "c1");
    assert.equal(l.lastRenderedTextByCourt.get("c1"), "ALFA|BETA 40-0 1-0");
  } finally { Date.now = realNow; restore(); }
});

test("of two overlapping reads, only the newer one may draw", async () => {
  const restore = quiet();
  try {
    // read 1 is slow and returns an older row; read 2 is fast and newer
    const svc = fakeService([{ row: row("c1", 15, 15), delayMs: 60 }, { row: row("c1", 30, 15), delayMs: 5 }]);
    const l = newListener(svc);
    l.subscribeToCourt("c1");
    svc.subs[0].cb(live("c1", 0, 15));
    await settle(l, "c1");
    const first = svc.subs[0].onSubscribed();
    await sleep(2);
    const second = svc.subs[0].onSubscribed();
    await Promise.all([first, second]);
    await settle(l, "c1");
    assert.equal(l.lastRenderedTextByCourt.get("c1"), "ALFA|BETA 30-15 1-0");
  } finally { restore(); }
});

test("a read that finishes after the court was unsubscribed draws nothing", async () => {
  const restore = quiet();
  try {
    const svc = fakeService([{ row: row("c2", 40, 40), delayMs: 40 }]);
    const l = newListener(svc);
    l.subscribeToCourt("c2");
    svc.subs[0].cb(live("c2", 30, 30));
    await settle(l, "c2");
    const reading = svc.subs[0].onSubscribed();
    await l.unsubscribeFromCourt("c2");
    await reading;
    await sleep(20);
    assert.equal(l.lastRenderedTextByCourt.get("c2"), undefined, "nothing drawn after the unsubscribe");
  } finally { restore(); }
});

test("a failed read is only a warning: nothing thrown, nothing drawn", async () => {
  const restore = quiet();
  const warned = [];
  const w = console.warn;
  console.warn = (...a) => warned.push(a.join(" "));
  try {
    const svc = fakeService([{ error: { message: "permission denied" } }]);
    const l = newListener(svc);
    l.subscribeToCourt("c3");
    svc.subs[0].cb(live("c3", 15, 0));
    await settle(l, "c3");
    await assert.doesNotReject(svc.subs[0].onSubscribed());
    assert.ok(warned.some((x) => /Could not read the current score for court c3: permission denied/.test(x)));
    assert.equal(l.lastRenderedTextByCourt.get("c3"), "ALFA|BETA 15-0 1-0", "the live score stays");
  } finally { console.warn = w; restore(); }
});

test("the catch-up read also passes the row's team names on (names changed while the link was down)", async () => {
  const restore = quiet();
  try {
    const svc = fakeService([{ row: { ...row("c1", 30, 15), red_team: "NEW A", blue_team: "NEW B" } }]);
    const l = newListener(svc);
    const names = [];
    l.onTeamNames((court, red, blue) => names.push([court, red, blue]));
    l.subscribeToCourt("c1");
    svc.subs[0].cb(live("c1", 15, 0));
    await settle(l, "c1");
    await svc.subs[0].onSubscribed();
    await settle(l, "c1");
    assert.deepEqual(names, [["c1", "ALFA", "BETA"], ["c1", "NEW A", "NEW B"]]);
  } finally { restore(); }
});

test("stopping a stream ends its live session AND tells the names consumer, once", async () => {
  const restore = quiet();
  try {
    const svc = fakeService([{ row: row("c1", 30, 15) }]);
    const l = newListener(svc);
    const ended = [];
    l.onCourtEnded((court) => ended.push(court));
    l.subscribeToCourt("c1");
    svc.subs[0].cb(live("c1", 15, 0));
    await settle(l, "c1");
    await l.unsubscribeFromCourt("c1");
    await l.unsubscribeFromCourt("c1"); // already stopped: no second signal
    assert.deepEqual(ended, ["c1"]);
    // the stopped stream's live session is over: a late reconnect of its old
    // subscription reads nothing (this fails if the stop keeps the session)
    await svc.subs[0].onSubscribed();
    await sleep(20);
    assert.equal(svc.reads, 0, "no catch-up read after the stop");
  } finally { restore(); }
});
