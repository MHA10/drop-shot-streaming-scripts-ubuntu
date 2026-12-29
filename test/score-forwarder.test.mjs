// ScoreForwarder: the court board's scores reach the backend one at a time per
// court, in the order they happened (Farooq's handoff, 29 Dec 2026). Runs the
// REAL forwarder against a fake backend whose answers we time by hand.
//
// Run:  npm run build && node --test test/score-forwarder.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { ScoreForwarder } = require("../dist/src/application/services/ScoreForwarder.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const GROUND = "ground-1";

function recordingLogger() {
  const lines = [];
  const rec = (level) => (msg, meta) => lines.push({ level, msg, meta });
  return { lines, info: rec("info"), warn: rec("warn"), error: rec("error"), debug: () => {} };
}

// A fake backend. `answer(call)` returns { delayMs, status } or throws.
// `landed` = the order the backend finished each write, which is what the
// overlay ends up showing.
function fakeBackend(answer = () => ({ delayMs: 0, status: 200 })) {
  const calls = [];
  const landed = [];
  return {
    calls,
    landed,
    async postScoreboard(groundId, courtId, body) {
      const call = { groundId, courtId, body, startedAt: Date.now() };
      calls.push(call);
      const { delayMs = 0, status = 200 } = answer(call, calls.length);
      await sleep(delayMs);
      landed.push(`${courtId}:${body.redScore}-${body.blueScore}`);
      return { ok: status >= 200 && status < 300, status };
    },
  };
}

const score = (courtId, scoreA, scoreB, extra = {}) => ({ courtId, scoreA, scoreB, mode: "TENNIS", gamesA: 0, gamesB: 0, ...extra });

test("two quick points on one court land in the order they happened, even when the first send is slower", async () => {
  // first send slow (60 ms), second fast (5 ms): sent together, the older lands last
  const backend = fakeBackend((_c, n) => ({ delayMs: n === 1 ? 60 : 5, status: 200 }));
  const f = new ScoreForwarder(GROUND, backend, recordingLogger());

  const a = f.forward(score("c1", "15", "0"));
  const b = f.forward(score("c1", "30", "0"));
  await Promise.all([a, b]);

  assert.deepEqual(backend.landed, ["c1:15-0", "c1:30-0"]);
});

test("a repeat of the same score that arrives while the first send is still going is not sent again", async () => {
  const backend = fakeBackend(() => ({ delayMs: 40, status: 200 }));
  const f = new ScoreForwarder(GROUND, backend, recordingLogger());

  const a = f.forward(score("c1", "15", "0"));
  await sleep(5); // the board resends its current score every few seconds
  const b = f.forward(score("c1", "15", "0"));
  await Promise.all([a, b]);

  assert.equal(backend.calls.length, 1);
});

test("a slow send on one court does not delay another court", async () => {
  const backend = fakeBackend((c) => ({ delayMs: c.courtId === "slow" ? 80 : 0, status: 200 }));
  const f = new ScoreForwarder(GROUND, backend, recordingLogger());

  const a = f.forward(score("slow", "15", "0"));
  const b = f.forward(score("fast", "15", "0"));
  await Promise.all([a, b]);

  // queued behind "slow", "fast" could only land after it
  assert.deepEqual(backend.landed, ["fast:15-0", "slow:15-0"]);
});

test("a failed send does not stop that court's later scores, and is logged", async () => {
  const backend = fakeBackend((_c, n) => {
    if (n === 1) throw new Error("timed out"); // e.g. the 5 s limit in HttpClient
    return { delayMs: 0, status: 200 };
  });
  const log = recordingLogger();
  const f = new ScoreForwarder(GROUND, backend, log);

  const a = f.forward(score("c1", "15", "0"));
  const b = f.forward(score("c1", "30", "0"));
  await Promise.all([a, b]); // forward() never rejects

  assert.deepEqual(backend.landed, ["c1:30-0"]);
  const errored = log.lines.filter((x) => x.msg === "Score forward errored");
  assert.equal(errored.length, 1);
  assert.equal(errored[0].meta.courtId, "c1");
  assert.equal(errored[0].meta.error, "timed out");
});

test("forward() never rejects, even if the logger throws", async () => {
  const backend = fakeBackend(() => { throw new Error("network down"); });
  const throwingLogger = { info() {}, debug() {}, error() {}, warn() { throw new Error("log shipping broke"); } };
  const f = new ScoreForwarder(GROUND, backend, throwingLogger);

  await f.forward(score("c1", "15", "0"));
  // the court's queue still works afterwards
  await f.forward(score("c1", "30", "0"));
  assert.equal(backend.calls.length, 2);
});

test("a court the backend rejects with 400/404 is ignored after the first rejection; a 5xx is tried again on the next new score", async () => {
  const rejects = { "neighbour-404": 404, "neighbour-400": 400 };
  const backend = fakeBackend((c) => ({ status: rejects[c.courtId] ?? (c.body.redScore === "15" ? 503 : 200) }));
  const log = recordingLogger();
  const f = new ScoreForwarder(GROUND, backend, log);

  for (const court of Object.keys(rejects)) {
    await f.forward(score(court, "15", "0"));
    await f.forward(score(court, "30", "0"));
    assert.equal(backend.calls.filter((c) => c.courtId === court).length, 1, court);
  }
  assert.equal(log.lines.filter((x) => x.msg === "Ignoring score for a court the backend does not recognise for this ground").length, 2);

  await f.forward(score("c1", "15", "0")); // 503
  await f.forward(score("c1", "15", "0")); // not marked sent, so tried again
  await f.forward(score("c1", "30", "0")); // 200
  assert.equal(backend.calls.filter((c) => c.courtId === "c1").length, 3);
  assert.equal(log.lines.filter((x) => x.msg === "Score forward failed").length, 2);
});

test("the request and the 'Score forwarded' line keep today's shape (A = red, mode mapped, ground passed)", async () => {
  const backend = fakeBackend(() => ({ status: 200 }));
  const log = recordingLogger();
  const f = new ScoreForwarder(GROUND, backend, log);

  await f.forward({ courtId: "c1", mode: "AMER", scoreA: "12", scoreB: "9", gamesA: 1, gamesB: 2 });
  await f.forward({ courtId: "c2", mode: "WHATEVER", scoreA: "0", scoreB: "15" });

  assert.equal(backend.calls[0].groundId, GROUND);
  assert.deepEqual(backend.calls[0].body, { mode: "americano", redScore: "12", blueScore: "9", redGames: 1, blueGames: 2 });
  assert.equal(backend.calls[1].body.mode, undefined); // unknown mode is left out, never guessed
  const fwd = log.lines.filter((x) => x.msg === "Score forwarded");
  assert.equal(fwd.length, 2);
  assert.deepEqual(Object.keys(fwd[0].meta).sort(), ["blueGames", "blueScore", "courtId", "mode", "ms", "redGames", "redScore", "status"]);
});

test("after a send we gave up on, a board corrected back to the last confirmed score is sent again", async () => {
  // 30-0 confirmed; 40-0 times out on our side (the backend may still write it);
  // the referee corrects the board back to 30-0: the stream must not keep 40-0.
  const backend = fakeBackend((c) => {
    if (c.body.redScore === "40") throw new Error("The operation was aborted due to timeout");
    return { status: 200 };
  });
  const f = new ScoreForwarder(GROUND, backend, recordingLogger());

  await f.forward(score("c1", "30", "0"));
  await f.forward(score("c1", "40", "0"));
  await f.forward(score("c1", "30", "0"));

  assert.deepEqual(backend.calls.map((c) => c.body.redScore), ["30", "40", "30"]);
});

test("after a 5xx (which the backend may still have written), a board corrected back to the last confirmed score is sent again", async () => {
  const backend = fakeBackend((c) => ({ status: c.body.redScore === "40" ? 503 : 200 }));
  const f = new ScoreForwarder(GROUND, backend, recordingLogger());

  await f.forward(score("c1", "30", "0"));
  await f.forward(score("c1", "40", "0"));
  await f.forward(score("c1", "30", "0"));

  assert.deepEqual(backend.calls.map((c) => c.body.redScore), ["30", "40", "30"]);
});

test("while sends are stuck, the board's resends of the same score do not pile up in the queue", async () => {
  // every send takes 60 ms and fails; the board resends the same score every 3 ms
  const backend = fakeBackend(() => ({ delayMs: 60, status: 503 }));
  const f = new ScoreForwarder(GROUND, backend, recordingLogger());

  const all = [];
  const t0 = Date.now();
  for (let i = 0; i < 40; i++) { all.push(f.forward(score("c1", "15", "0"))); await sleep(3); }
  const resendMs = Date.now() - t0;
  all.push(f.forward(score("c1", "30", "0"))); // a real change still goes out, after the 15-0
  await Promise.all(all);

  // one send of 15-0 per 60 ms while the resends last (one running, one waiting), not one per resend
  const sent = backend.calls.map((c) => c.body.redScore);
  const max = Math.ceil(resendMs / 60) + 1;
  assert.ok(sent.filter((s) => s === "15").length <= max, `15-0 was sent ${sent.length - 1} times in ${resendMs} ms (max ${max})`);
  assert.equal(sent.at(-1), "30");
});

test("a court id from the mesh cannot change which address the score goes to", async () => {
  const http = await import("node:http");
  const urls = [];
  const srv = http.createServer((req, res) => { urls.push(req.url); req.resume(); res.writeHead(200); res.end("{}"); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  process.env.BASE_URL = `http://127.0.0.1:${srv.address().port}`;
  process.env.DROPSHOT_GROUND_ID ??= "test-ground";
  const quiet = console.log; console.log = () => {}; // Config prints its settings
  try {
    const { HttpClient } = require("../dist/src/application/services/HttpClient.js");
    const client = new HttpClient();
    // Config is created once per process: never let this crafted id reach a real backend
    assert.equal(client.config.server.baseUrl, process.env.BASE_URL);
    const res = await client.postScoreboard("my-ground", "../../other-ground/courts/other-court", { redScore: "15", blueScore: "0" });
    assert.equal(res.status, 200);
  } finally {
    console.log = quiet;
    srv.close();
  }
  assert.equal(urls[0], "/api/v1/padel-grounds/my-ground/courts/..%2F..%2Fother-ground%2Fcourts%2Fother-court/scoreboard");
});
