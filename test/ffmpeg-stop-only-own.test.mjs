// stopStream() on a process number this run did not start: stop it only if it is still our live ffmpeg.
//
// Why: after a crash or power cut the streamer stops every stream saved on disk by its saved process
// number, and that number may since belong to another program of the same user. Boxes also run
// camera recorders (seen on a box 29 Dec 2026) and camera previews with ffmpeg, as the streamer's user.
//
// Run:  npm run build && node --test test/ffmpeg-stop-only-own.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const FIXTURES = mkdtempSync(join(tmpdir(), "stop-own-"));
writeFileSync(join(FIXTURES, "client.png"), "x");
process.env.CLIENT_IMAGES_PATH = join(FIXTURES, "client.png");
process.env.DROPSHOT_GROUND_ID = process.env.DROPSHOT_GROUND_ID || "test-ground";
const { Config } = require("../dist/src/infrastructure/config/Config.js");
const { NodeFFmpegService } = require("../dist/src/infrastructure/services/NodeFFmpegService.js");

// Built from the settings (not hard-coded), so a local .env with its own YOUTUBE_RTMP_BASE still matches.
const OUR_OUTPUT = `${Config.getInstance().get().stream.youtubeRtmpBase}/test-stream-key`;

function recordingLogger() {
  const lines = [];
  const log = (level) => (msg, meta) => lines.push({ level, msg, meta: JSON.stringify(meta ?? {}) });
  return { lines, info: log("info"), warn: log("warn"), error: log("error"), debug: log("debug") };
}
const logText = (logger) => logger.lines.map((l) => l.msg + l.meta).join("\n");
const warnedNotStopping = (logger) => logger.lines.some((l) => l.level === "warn" && /Not stopping process/.test(l.msg));

const stillRunningAfter = (p, ms) => Promise.race([p.exited.then(() => false), new Promise((r) => setTimeout(() => r(true), ms))]);

/**
 * A harmless stand-in that `ps` shows as `<name> ... <args>`: it just waits until it is stopped.
 * `--` keeps node from reading ffmpeg-style flags (-f, -i) as its own and exiting at once.
 */
async function fakeProcess(name, args, { ignoreSigterm = false } = {}) {
  const code = ignoreSigterm ? 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)' : "setInterval(() => {}, 1000)";
  const child = spawn(process.execPath, ["-e", code, "--", ...args], { argv0: name, stdio: "ignore" });
  const p = { child, exited: new Promise((resolve) => child.once("exit", () => resolve(true))) };
  assert.equal(await stillRunningAfter(p, 300), true, "the stand-in process did not start");
  return p;
}

async function stopWithService(pid) {
  const logger = recordingLogger();
  await new NodeFFmpegService(logger, Config.getInstance()).stopStream(pid);
  return logger;
}

test("a home-camera recorder's ffmpeg (writes files, no stream) is left running, and its camera login is not logged", async () => {
  const p = await fakeProcess("ffmpeg", ["-rtsp_transport", "tcp", "-i", "rtsp://admin:secret-pass@cam.local/stream", "-c", "copy", "/var/lib/homecam/%H%M%S.ts"]);
  try {
    const logger = await stopWithService(p.child.pid);
    assert.equal(await stillRunningAfter(p, 800), true, "the recorder was stopped");
    assert.ok(warnedNotStopping(logger));
    assert.doesNotMatch(logText(logger), /secret-pass|rtsp:\/\//);
  } finally {
    p.child.kill("SIGKILL");
  }
});

test("a program that is not ffmpeg is left running, even if our address is in its arguments", async () => {
  const p = await fakeProcess("python3", ["relay.py", OUR_OUTPUT]);
  try {
    const logger = await stopWithService(p.child.pid);
    assert.equal(await stillRunningAfter(p, 800), true, "the other program was stopped");
    assert.ok(warnedNotStopping(logger));
  } finally {
    p.child.kill("SIGKILL");
  }
});

test("our own live ffmpeg from an earlier run (left behind by a crash) is still stopped, and its stream key is not logged", async () => {
  const p = await fakeProcess("ffmpeg", ["-i", "rtsp://cam.local/stream", "-f", "flv", OUR_OUTPUT]);
  try {
    const logger = await stopWithService(p.child.pid);
    assert.equal(await stillRunningAfter(p, 3000), false, "our leftover live stream kept running");
    assert.doesNotMatch(logText(logger), /test-stream-key/);
  } finally {
    p.child.kill("SIGKILL");
  }
});

test("our leftover that ignores the polite stop is force-stopped after 5 s", async () => {
  const p = await fakeProcess("ffmpeg", ["-f", "flv", OUR_OUTPUT], { ignoreSigterm: true });
  try {
    await stopWithService(p.child.pid);
    assert.equal(await stillRunningAfter(p, 1000), true, "expected it to survive the polite stop");
    assert.equal(await stillRunningAfter(p, 7000), false, "it was never force-stopped");
  } finally {
    p.child.kill("SIGKILL");
  }
});

test("a process number that no longer exists is ignored without an error", async () => {
  const p = await fakeProcess("ffmpeg", ["-f", "flv", OUR_OUTPUT]);
  p.child.kill("SIGKILL");
  await p.exited;
  const logger = await stopWithService(p.child.pid);
  assert.ok(warnedNotStopping(logger));
});
