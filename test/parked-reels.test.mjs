// Parked reels: a press's footage survives the buffer, and its reel is made
// once that court's stream has stopped (decided by Hassan, 2026-12-21).
//
// The incident this exists for (Padel One, 21 Dec 2026): three live courts held
// the CPU at 100%, all four presses timed out at extraction, and the buffer
// deleted their footage ~45 s later. The presses were lost for good.
//
// Run:  npm run build && node --test test/parked-reels.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync, unlinkSync, mkdirSync, readdirSync, statSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { ParkedReels } = require("../dist/src/infrastructure/services/ParkedReels.js");
const { ParkedReelWorker } = require("../dist/src/application/services/ParkedReelWorker.js");

function logger() {
  const lines = [];
  const push = (level) => (msg, meta) => lines.push({ level, msg, meta });
  return { lines, info: push("info"), warn: push("warn"), error: push("error"), debug: push("debug") };
}

async function withDirs(run) {
  const root = mkdtempSync(join(tmpdir(), "parked-"));
  const buffer = join(root, "buffer");
  const out = join(root, "out");
  mkdirSync(buffer);
  mkdirSync(out);
  const segs = [0, 2000, 4000].map((t, i) => {
    const p = join(buffer, `seg-x-${i}.ts`);
    writeFileSync(p, `segment-${i}`);
    return { path: p, startMs: 1000 + t, endMs: 3000 + t };
  });
  try {
    return await run({ buffer, out, segs });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ── the store ────────────────────────────────────────────────────────────────

test("parked footage survives the buffer deleting its segments", () =>
  withDirs(({ out, segs }) => {
    const store = new ParkedReels(out, logger());
    const parked = store.park("court-1", "key-1", segs, 1500, 6500);
    assert.ok(parked);
    for (const s of segs) unlinkSync(s.path); // the retention sweep
    const kept = store.segmentsOf(parked);
    assert.equal(kept.length, 3);
    kept.forEach((s, i) => {
      assert.equal(readFileSync(s.path, "utf8"), `segment-${i}`);
      assert.equal(s.startMs, segs[i].startMs);
    });
  }));

test("a parked reel lists back with everything needed to make and upload it", () =>
  withDirs(({ out, segs }) => {
    const store = new ParkedReels(out, logger());
    store.release(store.park("court-1", "key-1", segs, 1500, 6500));
    const [p] = store.list();
    assert.equal(p.job.courtId, "court-1");
    assert.equal(p.job.streamKey, "key-1");
    assert.equal(p.job.windowStartMs, 1500);
    assert.equal(p.job.windowEndMs, 6500);
    assert.equal(p.job.attempts, 0);
  }));

test("remove() deletes the footage; nothing else in the court dir is touched", async () =>
  withDirs(async ({ out, segs }) => {
    const store = new ParkedReels(out, logger());
    const parked = store.park("court-1", "key-1", segs, 1500, 6500);
    writeFileSync(join(out, "court-1", "reel-x.mp4"), "reel");
    store.remove(parked);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(existsSync(parked.dir), false);
    assert.deepEqual(readdirSync(join(out, "court-1")), ["reel-x.mp4"]);
    assert.equal(store.list().length, 0);
  }));

test("an interrupted park (no reel.json) is cleaned up, never processed", async () =>
  withDirs(async ({ out }) => {
    const half = join(out, "court-1", ".parked-123");
    mkdirSync(half, { recursive: true });
    writeFileSync(join(half, "seg-a.ts"), "x");
    const store = new ParkedReels(out, logger());
    assert.equal(store.list().length, 0);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(existsSync(half), false);
  }));

test("segments already swept before parking are skipped; none at all means nothing parked", () =>
  withDirs(({ out, segs }) => {
    const store = new ParkedReels(out, logger());
    unlinkSync(segs[0].path);
    assert.equal(store.park("c", "k", segs, 1500, 6500).job.segments.length, 2);
    for (const s of segs.slice(1)) unlinkSync(s.path);
    assert.equal(store.park("c", "k", segs, 9000, 9500), null);
  }));

test("parked reels list oldest first, across courts", () =>
  withDirs(({ out, segs }) => {
    const store = new ParkedReels(out, logger());
    store.release(store.park("court-2", "k", segs, 5000, 6000));
    store.release(store.park("court-1", "k", segs, 1000, 2000));
    assert.deepEqual(store.list().map((p) => p.job.windowStartMs), [1000, 5000]);
  }));

// The double reel (#61 review, 21 Dec 2026): the live attempt and the worker
// must never work on the same folder at once.
test("a folder is hidden from list() while its live attempt runs, and shown once it ends", () =>
  withDirs(({ out, segs }) => {
    const store = new ParkedReels(out, logger());
    const parked = store.park("court-1", "key-1", segs, 1500, 6500);
    assert.equal(store.list().length, 0, "the live attempt still holds it");
    store.release(parked);
    assert.equal(store.list().length, 1);
  }));

test("after a restart every parked folder is listed: no live attempt survives a restart", () =>
  withDirs(({ out, segs }) => {
    new ParkedReels(out, logger()).park("court-1", "key-1", segs, 1500, 6500);
    assert.equal(new ParkedReels(out, logger()).list().length, 1);
  }));

test("remove() keeps the folder hidden until it is really gone", async () =>
  withDirs(async ({ out, segs }) => {
    const store = new ParkedReels(out, logger());
    const parked = store.park("court-1", "key-1", segs, 1500, 6500);
    store.remove(parked);
    assert.equal(store.list().length, 0, "not listed while the delete runs");
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(existsSync(parked.dir), false);
    assert.equal(store.list().length, 0);
  }));

test("reel.json holds the stream key, so only the owner can read it (0600)", () =>
  withDirs(({ out, segs }) => {
    const store = new ParkedReels(out, logger());
    const parked = store.park("court-1", "key-1", segs, 1500, 6500);
    const jobPath = join(parked.dir, "reel.json");
    assert.equal(statSync(jobPath).mode & 0o777, 0o600);
    parked.job.attempts = 1;
    store.update(parked);
    assert.equal(statSync(jobPath).mode & 0o777, 0o600, "still 0600 after an update");
    // A folder parked by 1.0.55 was written 0644; listing it fixes that.
    chmodSync(jobPath, 0o644);
    store.release(parked);
    store.list();
    assert.equal(statSync(jobPath).mode & 0o777, 0o600);
  }));

// ── the worker ───────────────────────────────────────────────────────────────

/** An in-memory store and a scripted reel maker. */
function rig({ running = [], results = {} } = {}) {
  const items = [];
  const store = {
    list: () => items.filter((p) => !p.removed),
    update: (p) => (p.updates = (p.updates ?? 0) + 1),
    remove: (p) => (p.removed = true),
  };
  const made = [];
  const log = logger();
  const runningNow = new Set(running);
  const worker = new ParkedReelWorker({
    store,
    runningCourtIds: async () => [...runningNow],
    makeReel: async (p) => {
      made.push(p.job.courtId);
      const r = results[p.job.courtId];
      if (r instanceof Error) throw r;
      return r ?? true;
    },
    logger: log,
    maxAttempts: 3,
  });
  const add = (courtId, windowStartMs = items.length) =>
    items.push({ dir: `/x/${courtId}/${windowStartMs}`, job: { courtId, windowStartMs, windowEndMs: windowStartMs + 30000, segments: [], parkedAtMs: Date.now(), attempts: 0 } });
  return { worker, items, made, add, log, runningNow };
}

test("a court's reels wait while it streams, even if other courts have stopped", async () => {
  const r = rig({ running: ["c1"] });
  r.add("c1");
  r.add("c2");
  await r.worker.tick();
  assert.deepEqual(r.made, ["c2"], "only the stopped court's reel is made");
  assert.equal(r.items[0].removed, undefined);
  assert.equal(r.items[1].removed, true);
});

test("once the court stops, its reels are made and their footage dropped", async () => {
  const r = rig({ running: ["c1"] });
  r.add("c1", 1);
  r.add("c1", 2);
  await r.worker.tick();
  assert.equal(r.made.length, 0);
  r.runningNow.delete("c1");
  await r.worker.tick();
  assert.deepEqual(r.made, ["c1", "c1"]);
  assert.ok(r.items.every((p) => p.removed));
});

test("a court that goes live again mid-pass stops its remaining reels", async () => {
  const r = rig();
  r.add("c1", 1);
  r.add("c1", 2);
  const orig = r.worker.options.makeReel;
  r.worker.options.makeReel = async (p) => {
    r.runningNow.add("c1");
    return orig(p);
  };
  await r.worker.tick();
  assert.equal(r.made.length, 1);
});

test("a failed reel keeps its footage and retries; after 3 tries it's kept, flagged and logged", async () => {
  const r = rig({ results: { c1: false } });
  r.add("c1");
  for (let i = 0; i < 5; i++) await r.worker.tick();
  const p = r.items[0];
  assert.equal(r.made.length, 3, "stops after maxAttempts");
  assert.equal(p.job.attempts, 3);
  assert.equal(p.job.gaveUp, true);
  assert.equal(p.removed, undefined, "footage is never deleted unless the reel was made");
  assert.ok(r.log.lines.some((l) => l.level === "error"));
});

test("a reel that throws is a failed attempt, not a crash of the pass", async () => {
  const r = rig({ results: { c1: new Error("ffmpeg exploded") } });
  r.add("c1");
  r.add("c2");
  await r.worker.tick();
  assert.deepEqual(r.made, ["c1", "c2"]);
  assert.equal(r.items[0].job.lastError, "ffmpeg exploded");
  assert.equal(r.items[1].removed, true);
});

test("the attempt is saved before the reel runs, so a crash still uses it up", async () => {
  const r = rig();
  r.add("c1");
  let attemptsSeenDuringRun;
  r.worker.options.makeReel = async (p) => {
    attemptsSeenDuringRun = { attempts: p.job.attempts, updates: p.updates };
    return true;
  };
  await r.worker.tick();
  assert.deepEqual(attemptsSeenDuringRun, { attempts: 1, updates: 1 });
});

test("overlapping passes never make the same reel twice", async () => {
  const r = rig();
  r.add("c1");
  let release;
  const gate = new Promise((res) => (release = res));
  r.worker.options.makeReel = async () => {
    await gate;
    return true;
  };
  const a = r.worker.tick();
  const b = r.worker.tick();
  release();
  await Promise.all([a, b]);
  assert.equal(r.items[0].job.attempts, 1);
});
