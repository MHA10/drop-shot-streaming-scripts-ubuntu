// SerialHighlightListener: what it logs about the boards (Hassan 2026-11-30:
// "Scoreboard & button logs are never logged, there is no way to know if
// they're connected / working, or not").
//
// Uses a fake `serialport` library (no hardware) and short timings.
//
// Run:  npm run build && node --test test/esp-board-logs.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";

const require = createRequire(import.meta.url);
const { SerialHighlightListener } = require("../dist/src/infrastructure/services/SerialHighlightListener.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeSerial() {
  const state = { parser: null };
  class FakePort extends EventEmitter {
    static async list() { return [{ path: "/dev/ttyACM0", manufacturer: "Silicon Labs" }]; }
    constructor(opts) { super(); this.path = opts.path; }
    open(cb) { setImmediate(() => cb(null)); }
    close(cb) { cb && cb(null); }
    pipe(parser) { state.parser = parser; return parser; }
  }
  class FakeParser extends EventEmitter {}
  return {
    serialLib: { SerialPort: FakePort },
    parserLib: { ReadlineParser: FakeParser },
    send(obj) { state.parser?.emit("data", JSON.stringify(obj) + "\r"); },
    sendRaw(line) { state.parser?.emit("data", line + "\r"); },
  };
}

function recordingLogger() {
  const lines = [];
  const rec = (level) => (msg, meta) => lines.push({ level, msg, meta });
  return { lines, info: rec("info"), warn: rec("warn"), error: rec("error"), debug: () => {} };
}

// Board-logging timings shortened; the silent-port watchdog kept out of the way.
function newListener(fake, logger) {
  const timings = { silenceMs: 60_000, maxSilenceMs: 60_000, checkMs: 20, quietMs: 200, summaryMs: 400 };
  const l = new SerialHighlightListener("auto", 115200, logger, false, "", timings);
  l.serialLib = fake.serialLib;
  l.parserLib = fake.parserLib;
  l.started = true;
  l.watchdogTimer = setInterval(() => l.tick(), timings.checkMs);
  void l.openPort();
  return l;
}

const C1 = "1ffe7135-b170-49f4-a433-6218d88c07d0";
const named = (log, msg) => log.lines.filter((x) => x.msg === msg);

test("each board is logged when it appears, once, and its heartbeats are only counted", async () => {
  const fake = fakeSerial();
  const log = recordingLogger();
  const l = newListener(fake, log);
  try {
    await sleep(30);
    for (let i = 0; i < 3; i++) {
      fake.send({ type: "heartbeat", source: "ESP32" });
      fake.send({ type: "heartbeat", source: "ARDUINO", courtId: C1, nodeId: 11 });
      fake.send({ type: "heartbeat", source: "ESP8266", courtId: C1, nodeId: 22 });
      await sleep(20);
    }
    const seen = named(log, "ESP32 board seen");
    assert.deepEqual(seen.map((x) => `${x.meta.source} ${x.meta.courtId ?? "-"}`).sort(), [`ARDUINO ${C1}`, "ESP32 -", `ESP8266 ${C1}`]);
    assert.equal(seen.find((x) => x.meta.source === "ARDUINO").meta.nodeId, 11);
  } finally {
    l.stop();
  }
});

test("a board that stops heart-beating is reported quiet, and seen again when it comes back", async () => {
  const fake = fakeSerial();
  const log = recordingLogger();
  const l = newListener(fake, log);
  // the relay keeps talking; the scoreboard stops after the first beat
  const relay = setInterval(() => fake.send({ type: "heartbeat", source: "ESP8266", courtId: C1 }), 40);
  try {
    await sleep(30);
    fake.send({ type: "heartbeat", source: "ARDUINO", courtId: C1 });
    await sleep(400);
    const quiet = named(log, "ESP32 board went quiet");
    assert.equal(quiet.length, 1, JSON.stringify(quiet));
    assert.equal(quiet[0].level, "warn");
    assert.equal(quiet[0].meta.source, "ARDUINO");
    assert.equal(quiet[0].meta.courtId, C1);
    fake.send({ type: "heartbeat", source: "ARDUINO", courtId: C1 });
    const back = named(log, "ESP32 board seen").filter((x) => x.meta.source === "ARDUINO");
    assert.equal(back.length, 2, "seen at first, and again when it came back");
    assert.ok(back[1].meta.quietForS >= 0);
    assert.equal(named(log, "ESP32 board went quiet").length, 1, "quiet is reported once, not every tick");
  } finally {
    clearInterval(relay);
    l.stop();
  }
});

test("a new score is logged once; the board's resends of the same score are not", async () => {
  const fake = fakeSerial();
  const log = recordingLogger();
  const l = newListener(fake, log);
  const forwarded = [];
  l.onScore((s) => forwarded.push(s));
  try {
    await sleep(30);
    for (let i = 0; i < 3; i++) fake.send({ type: "score", courtId: C1, mode: "TENNIS", scoreA: "15", scoreB: "00", gamesA: 1, gamesB: 0 });
    fake.send({ type: "score", courtId: C1, mode: "TENNIS", scoreA: "30", scoreB: "00", gamesA: 1, gamesB: 0 });
    const scores = named(log, "ESP32 score received");
    assert.deepEqual(scores.map((x) => `${x.meta.scoreA}-${x.meta.scoreB} ${x.meta.gamesA}-${x.meta.gamesB} ${x.meta.mode}`), ["15-00 1-0 TENNIS", "30-00 1-0 TENNIS"]);
    assert.equal(forwarded.length, 4, "every score packet still goes to the forwarder (it dedupes itself)");
  } finally {
    l.stop();
  }
});

test("board log packets are logged, warnings as warnings, identical repeats once a minute", async () => {
  const fake = fakeSerial();
  const log = recordingLogger();
  const l = newListener(fake, log);
  try {
    await sleep(30);
    fake.send({ type: "log", source: "ESP8266", courtId: C1, level: "info", message: "root (ESP32) reachable" });
    fake.send({ type: "log", source: "ESP8266", courtId: C1, level: "info", message: "root (ESP32) reachable" });
    fake.send({ type: "log", source: "ESP32", level: "warn", message: "mesh send failed" });
    const logs = named(log, "ESP32 board log");
    assert.equal(logs.length, 2, JSON.stringify(logs));
    assert.equal(logs[0].level, "info");
    assert.equal(logs[0].meta.message, "root (ESP32) reachable");
    assert.equal(logs[1].level, "warn");
    assert.equal(logs[1].meta.source, "ESP32");
  } finally {
    l.stop();
  }
});

test("names lines keep their own log (every one, not capped, warnings as warnings) and still confirm; never the board log", async () => {
  const fake = fakeSerial();
  const log = recordingLogger();
  const l = newListener(fake, log);
  const confirmed = [];
  l.onNamesConfirmed((courtId, a, b) => confirmed.push([courtId, a, b]));
  try {
    await sleep(30);
    for (let i = 0; i < 7; i++) {
      fake.send({ type: "log", source: "ESP8266", courtId: C1, level: "info", message: "names written to arduino: A | B" });
    }
    fake.send({ type: "log", source: "ESP32", level: "info", message: `names_request answered for ${C1}` });
    fake.send({ type: "log", source: "ESP32", level: "warn", message: "names command for unknown courtId: X" });
    const names = named(log, "Scoreboard names report from court hardware");
    assert.equal(names.length, 9);
    assert.equal(named(log, "ESP32 board log").length, 0);
    // a board's warning stays a warning (the leader could not route a names send yet)
    assert.equal(names[8].level, "warn");
    assert.equal(names[7].level, "info");
    assert.equal(confirmed.length, 7);
    assert.deepEqual(confirmed[0], [C1, "A", "B"]);
  } finally {
    l.stop();
  }
});

test("a board back after a gap is logged even when no tick marked it quiet (between ticks, or USB port down)", () => {
  const log = recordingLogger();
  const timings = { silenceMs: 60_000, maxSilenceMs: 60_000, checkMs: 20, quietMs: 200, summaryMs: 400 };
  const l = new SerialHighlightListener("auto", 115200, log, false, "", timings);
  const hb = { type: "heartbeat", source: "ESP8266", courtId: C1 };
  l.noteHeartbeat(hb, 1_000);
  l.noteHeartbeat(hb, 1_150); // normal beat: counted only
  l.noteHeartbeat(hb, 1_400); // 250 ms gap >= quietMs, never marked quiet
  const seen = named(log, "ESP32 board seen");
  assert.equal(seen.length, 2, JSON.stringify(seen));
  assert.equal(seen[1].meta.quietForS, 0);
});

test("an info line and a warning with the same text are both printed (not repeats)", async () => {
  const fake = fakeSerial();
  const log = recordingLogger();
  const l = newListener(fake, log);
  try {
    await sleep(30);
    fake.send({ type: "log", source: "ESP8266", courtId: C1, level: "info", message: "mesh send failed" });
    fake.send({ type: "log", source: "ESP8266", courtId: C1, level: "warn", message: "mesh send failed" });
    fake.send({ type: "log", source: "ESP8266", courtId: C1, level: "warn", message: "mesh send failed" });
    const logs = named(log, "ESP32 board log");
    assert.deepEqual(logs.map((x) => x.level), ["info", "warn"]);
  } finally {
    l.stop();
  }
});

test("a summary of what each board sent is logged once a minute while the port is open", async () => {
  const fake = fakeSerial();
  const log = recordingLogger();
  const l = newListener(fake, log);
  try {
    await sleep(30);
    for (let i = 0; i < 4; i++) {
      fake.send({ type: "heartbeat", source: "ESP32" });
      fake.send({ type: "heartbeat", source: "ARDUINO", courtId: C1 });
    }
    fake.send({ type: "score", courtId: C1, scoreA: "15", scoreB: "00" });
    fake.send({ type: "button", source: "BUTTON", courtId: C1, event: "press", seq: 1 });
    fake.send({ type: "log", source: "ESP32", message: "hello" });
    fake.sendRaw("ets Jun  8 2016 00:22:57 boot noise");
    await sleep(450);
    const sum = log.lines.find((x) => x.msg.startsWith("ESP32 serial summary"));
    assert.ok(sum, "summary logged");
    assert.equal(sum.level, "info");
    assert.deepEqual(sum.meta.heartbeats, { ESP32: 4, [`ARDUINO ${C1}`]: 4 });
    assert.equal(sum.meta.scores, 1);
    assert.equal(sum.meta.buttons, 1);
    assert.equal(sum.meta.logs, 1);
    assert.equal(sum.meta.otherLines, 1, "a line that isn't JSON is counted");
    assert.ok(Array.isArray(sum.meta.quietBoards));
    // the counts start again for the next minute
    await sleep(450);
    const next = log.lines.filter((x) => x.msg.startsWith("ESP32 serial summary")).at(-1);
    assert.notEqual(next, sum);
    assert.deepEqual(next.meta.heartbeats, {});
  } finally {
    l.stop();
  }
});

test("a board flooding distinct log lines is held to 5 a minute; the rest is counted", async () => {
  const fake = fakeSerial();
  const log = recordingLogger();
  const l = newListener(fake, log);
  try {
    await sleep(30);
    for (let i = 0; i < 50; i++) fake.send({ type: "log", source: "ESP8266", courtId: C1, level: "warn", message: `unrecognized arduino line: garbage ${i}` });
    fake.send({ type: "log", source: "ESP32", message: "another board still gets through" });
    const printed = named(log, "ESP32 board log");
    assert.equal(printed.filter((x) => x.meta.source === "ESP8266").length, 5);
    assert.equal(printed.filter((x) => x.meta.source === "ESP32").length, 1);
    await sleep(450);
    const sum = log.lines.find((x) => x.msg.startsWith("ESP32 serial summary"));
    assert.deepEqual(sum.meta.logsHeldBack, { [`ESP8266 ${C1}`]: 45 });
    // the next period prints again
    fake.send({ type: "log", source: "ESP8266", courtId: C1, message: "after the limit reset" });
    assert.equal(named(log, "ESP32 board log").at(-1).meta.message, "after the limit reset");
  } finally {
    l.stop();
  }
});

test("while the USB port itself is down, no board is called quiet and no summary is logged", async () => {
  const fake = fakeSerial();
  const log = recordingLogger();
  const l = newListener(fake, log);
  try {
    await sleep(30);
    fake.send({ type: "heartbeat", source: "ARDUINO", courtId: C1 });
    l.teardownPort(); // the port dropped (the reconnect path would reopen it later)
    await sleep(600);
    assert.equal(named(log, "ESP32 board went quiet").length, 0, "the boards are not blamed for the port");
    assert.ok(!log.lines.some((x) => x.msg.startsWith("ESP32 serial summary")), "no empty summary while the port is down");
  } finally {
    l.stop();
  }
});

test("a board that keeps coming and going is muted after 3 quiet spells, and listed as flapping", async () => {
  const fake = fakeSerial();
  const log = recordingLogger();
  const l = newListener(fake, log);
  try {
    await sleep(30);
    for (let i = 0; i < 5; i++) {
      fake.send({ type: "heartbeat", source: "ESP8266", courtId: "neighbour-court" });
      await sleep(260); // quiet after 200 ms
    }
    const quiet = named(log, "ESP32 board went quiet");
    assert.equal(quiet.length, 3, JSON.stringify(quiet.map((x) => x.meta)));
    assert.match(quiet[2].meta.note, /keeps coming and going/);
    assert.equal(named(log, "ESP32 board seen").length, 3, "first sight + 2 returns, then muted");
    const sum = log.lines.filter((x) => x.msg.startsWith("ESP32 serial summary")).at(-1);
    assert.deepEqual(sum.meta.flappingBoards, ["ESP8266 neighbour-court"]);
  } finally {
    l.stop();
  }
});
