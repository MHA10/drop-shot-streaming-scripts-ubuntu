// SupabaseService.subscribeToTable: a subscription keeps retrying while it is
// wanted, a stopped one stays stopped, and a replaced channel can't act.
//
// Incident (Hello Padel, 29 Nov 2026): the Court 1 stream's score subscription
// timed out 10 times at 18:56, gave up for good, and that stream showed no
// score for the 33 minutes it ran.
//
// Uses a fake Supabase client and node's mock timers (no network).
//
// Run:  npm run build && node --test test/supabase-subscribe-retry.test.mjs
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { SupabaseService } = require("../dist/src/infrastructure/services/SupabaseService.js");

// Like realtime-js 2.90.1 (probed in review 2026-11-30): removing a channel fires
// its CLOSED status at once, and the socket can be offline.
function fakeClient() {
  const channels = [];
  return {
    channels,
    removed: [],
    realtime: { connected: true, connects: 0, isConnected() { return this.connected; }, connect() { this.connects++; } },
    channel(name) {
      const ch = {
        name,
        statusCb: null,
        on() { return ch; },
        subscribe(cb) { ch.statusCb = cb; return ch; },
        fire(status) { ch.statusCb?.(status, status === "CHANNEL_ERROR" ? new Error("x") : undefined); },
      };
      channels.push(ch);
      return ch;
    },
    removeChannel(ch) { this.removed.push(ch); ch.fire("CLOSED"); return Promise.resolve("ok"); },
    removeAllChannels() { return Promise.resolve([]); },
  };
}

// A service wired to the fake client, without the real constructor (which
// would create a real Supabase client).
function newService() {
  const svc = Object.create(SupabaseService.prototype);
  const client = fakeClient();
  Object.assign(svc, { enabled: true, client, channels: new Map(), wanted: new Set(), retryTimers: new Map() });
  return { svc, client };
}

function quietConsole() {
  const errors = [];
  const orig = { log: console.log, error: console.error, warn: console.warn };
  console.log = () => {};
  console.warn = () => {};
  console.error = (...a) => errors.push(a.join(" "));
  return { errors, restore: () => Object.assign(console, orig) };
}

const sub = (svc, onSubscribed) =>
  svc.subscribeToTable("score-c1", "score_board", () => {}, "UPDATE", "public", "court_id=eq.c1", 0, onSubscribed);

test("a subscription that keeps timing out keeps retrying past 10 tries, and says so once", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const con = quietConsole();
  try {
    const { svc, client } = newService();
    sub(svc);
    for (let i = 0; i < 14; i++) {
      client.channels.at(-1).fire("TIMED_OUT");
      mock.timers.tick(30_000);
    }
    assert.equal(client.channels.length, 15, "first try + 14 retries");
    assert.equal(con.errors.filter((e) => /still not subscribed after 10 tries/.test(e)).length, 1);
    assert.ok(!con.errors.some((e) => /Giving up/.test(e)));
  } finally {
    con.restore();
    mock.timers.reset();
  }
});

test("unsubscribing cancels a waiting retry: a stopped stream's channel never comes back", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const con = quietConsole();
  try {
    const { svc, client } = newService();
    sub(svc);
    client.channels.at(-1).fire("TIMED_OUT"); // a retry is now waiting
    await svc.unsubscribe("score-c1");
    mock.timers.tick(120_000);
    assert.equal(client.channels.length, 1, "no retry ran after unsubscribe");
    assert.equal(svc.retryTimers.size, 0);
  } finally {
    con.restore();
    mock.timers.reset();
  }
});

test("a late error from a replaced channel is ignored (it must not tear down the new one)", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const con = quietConsole();
  try {
    const { svc, client } = newService();
    sub(svc);
    const first = client.channels[0];
    first.fire("TIMED_OUT");
    mock.timers.tick(1_000);
    const second = client.channels[1];
    assert.ok(second, "retried");
    assert.equal(svc.channels.get("score-c1"), second);
    first.fire("CHANNEL_ERROR"); // stale
    assert.equal(svc.retryTimers.size, 0, "no retry scheduled for the replaced channel");
    mock.timers.tick(60_000);
    assert.equal(client.channels.length, 2);
    assert.equal(svc.channels.get("score-c1"), second);
  } finally {
    con.restore();
    mock.timers.reset();
  }
});

test("only one retry waits at a time, even when a channel reports two failures", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const con = quietConsole();
  try {
    const { svc, client } = newService();
    sub(svc);
    client.channels[0].fire("CHANNEL_ERROR");
    client.channels[0].fire("TIMED_OUT");
    mock.timers.tick(60_000);
    assert.equal(client.channels.length, 2, "one retry, not two");
  } finally {
    con.restore();
    mock.timers.reset();
  }
});

test("onSubscribed runs on the first subscribe and again after a retry succeeds", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const con = quietConsole();
  try {
    const { svc, client } = newService();
    let calls = 0;
    sub(svc, () => { calls++; });
    client.channels[0].fire("SUBSCRIBED");
    assert.equal(calls, 1);
    client.channels[0].fire("CHANNEL_ERROR"); // connection lost later
    mock.timers.tick(1_000);
    client.channels[1].fire("SUBSCRIBED");
    assert.equal(calls, 2, "called again after reconnecting, to catch up");
    // a throwing hook can't break the subscription
    const { svc: svc2, client: c2 } = newService();
    sub(svc2, () => { throw new Error("boom"); });
    assert.doesNotThrow(() => c2.channels[0].fire("SUBSCRIBED"));
  } finally {
    con.restore();
    mock.timers.reset();
  }
});

test("a channel the server closes after subscribing is retried (it used to stay closed for good)", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const con = quietConsole();
  try {
    const { svc, client } = newService();
    sub(svc);
    client.channels[0].fire("SUBSCRIBED");
    client.channels[0].fire("CLOSED"); // the server closed it
    mock.timers.tick(1_000);
    assert.equal(client.channels.length, 2, "re-subscribed");
  } finally {
    con.restore();
    mock.timers.reset();
  }
});

test("our own close (unsubscribe, or replacing the channel on a retry) is not taken for a server close", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const con = quietConsole();
  try {
    const { svc, client } = newService();
    sub(svc);
    client.channels[0].fire("TIMED_OUT");
    mock.timers.tick(1_000); // the retry replaces channel 0: its CLOSED fires at once
    assert.equal(client.channels.length, 2);
    assert.equal(svc.retryTimers.size, 0, "replacing a channel scheduled no extra retry");
    client.channels[1].fire("SUBSCRIBED");
    await svc.unsubscribe("score-c1"); // fires channel 1's CLOSED
    mock.timers.tick(120_000);
    assert.equal(client.channels.length, 2, "unsubscribe did not bring it back");
  } finally {
    con.restore();
    mock.timers.reset();
  }
});

test("a rejoin by realtime-js itself cancels the waiting retry, and the next drop starts again at 1 s", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const con = quietConsole();
  try {
    const { svc, client } = newService();
    sub(svc);
    // build the delay up to 30 s
    for (let i = 0; i < 6; i++) { client.channels.at(-1).fire("TIMED_OUT"); mock.timers.tick(30_000); }
    const ch = client.channels.at(-1);
    ch.fire("SUBSCRIBED");
    ch.fire("CHANNEL_ERROR"); // network drop: a retry waits (1 s again after the reset)
    ch.fire("SUBSCRIBED"); // realtime-js rejoined by itself first
    assert.equal(svc.retryTimers.size, 0, "the waiting retry was cancelled");
    mock.timers.tick(60_000);
    assert.equal(client.channels.at(-1), ch, "the healthy channel was left alone");
    const before = client.channels.length;
    ch.fire("CHANNEL_ERROR");
    mock.timers.tick(1_000);
    assert.equal(client.channels.length, before + 1, "retried after 1 s, not 30 s");
  } finally {
    con.restore();
    mock.timers.reset();
  }
});

test("after an outage healed by realtime-js's own rejoin, the next drop starts again at 1 s", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const con = quietConsole();
  try {
    const { svc, client } = newService();
    sub(svc);
    const ch = client.channels[0];
    ch.fire("SUBSCRIBED");
    client.realtime.connected = false;
    ch.fire("CHANNEL_ERROR");
    for (let i = 0; i < 8; i++) mock.timers.tick(30_000); // a few minutes offline
    client.realtime.connected = true;
    ch.fire("SUBSCRIBED"); // realtime-js rejoined the same channel by itself
    ch.fire("CLOSED"); // later, the server closes it: only our retry brings it back
    mock.timers.tick(1_000);
    assert.equal(client.channels.length, 2, "retried after 1 s, not 30 s");
  } finally {
    con.restore();
    mock.timers.reset();
  }
});

test("while the socket is offline, retries wait instead of piling up new channels", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const con = quietConsole();
  try {
    const { svc, client } = newService();
    sub(svc);
    client.realtime.connected = false;
    client.channels[0].fire("CHANNEL_ERROR");
    // ten minutes offline, one 30 s step at a time (one tick runs only the
    // timers already due, not the ones they schedule)
    for (let i = 0; i < 20; i++) mock.timers.tick(30_000);
    assert.equal(client.channels.length, 1, "no new channel while offline");
    assert.equal(svc.retryTimers.size, 1, "but a retry is still waiting");
    // realtime-js shuts the socket down on purpose when its last channel goes, and
    // never reconnects by itself: each offline try asks it to (review 2026-11-30)
    assert.ok(client.realtime.connects >= 1, "asked the socket to reconnect");
    // ten minutes offline is a network outage, not "10 failed tries" (CodeRabbit 2026-11-30)
    assert.ok(!con.errors.some((e) => /still not subscribed/.test(e)), con.errors.join("\n"));
    client.realtime.connected = true;
    mock.timers.tick(30_000);
    assert.equal(client.channels.length, 2, "subscribed again once online");
  } finally {
    con.restore();
    mock.timers.reset();
  }
});
