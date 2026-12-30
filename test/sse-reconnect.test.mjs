// NodeSSEService: reconnects on clean server EOF (done: true) and on a stalled
// silent stream, while stop() permanently halts retries.
//
// Incident (staging, 30 Dec 2026): Render instance rotation closed the SSE
// response cleanly (done: true). NodeSSEService broke out of processEventStream
// without throwing, left connectionStatus="connected", and never reconnected —
// heartbeats kept reporting the box green while start/stop events were lost.
//
// Run:  npm run build && node --test test/sse-reconnect.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { NodeSSEService } = require("../dist/src/infrastructure/services/NodeSSEService.js");

function noopLogger() {
  return {
    info() {},
    warn() {},
    error() {},
    debug() {},
  };
}

const enc = new TextEncoder();

function makeSsePayload(obj) {
  return enc.encode(`data: ${JSON.stringify(obj)}\n\n`);
}

function makeConfig(retryInterval = 25) {
  return {
    groundId: "g-1",
    baseUrl: "http://127.0.0.1:4000",
    retryInterval,
    maxRetries: 5,
  };
}

test("reconnects automatically when the server closes the SSE stream cleanly (done: true)", async () => {
  const origFetch = globalThis.fetch;
  const events = [];
  const statuses = [];
  let attempt = 0;
  let releaseSecondStream;

  globalThis.fetch = async (_url, opts) => {
    attempt++;
    const current = attempt;
    const body = new ReadableStream({
      start(controller) {
        if (current === 1) {
          controller.enqueue(enc.encode('data: {"type":"connected"}\n\n'));
          // Simulate Render instance rotation closing the SSE stream cleanly.
          setTimeout(() => controller.close(), 15);
        } else {
          controller.enqueue(
            makeSsePayload({
              eventType: "start",
              courtId: "c-1",
              cameraUrl: "rtsp://cam/1",
              streamKey: "key-2",
            })
          );
          releaseSecondStream = () => {
            try {
              controller.close();
            } catch {}
          };
          opts?.signal?.addEventListener("abort", () => releaseSecondStream?.());
        }
      },
    });
    return new Response(body, { status: 200 });
  };

  const sse = new NodeSSEService(noopLogger(), 5_000);
  sse.onStreamEvent((ev) => events.push(ev));
  sse.onConnectionChange((st) => statuses.push(st));

  try {
    await sse.start(makeConfig(20));

    // Wait for attempt 1 EOF -> disconnected -> attempt 2 connected + start event.
    const deadline = Date.now() + 2000;
    while (events.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }

    assert.equal(attempt >= 2, true, "expected reconnect after clean EOF");
    assert.equal(events.length, 1);
    assert.equal(events[0].streamKey, "key-2");
    assert.ok(statuses.includes("disconnected"), "must report disconnected on EOF");
    assert.equal(sse.isConnected(), true);
  } finally {
    await sse.stop();
    releaseSecondStream?.();
    globalThis.fetch = origFetch;
  }
});

test("aborts and reconnects when an SSE stream stalls past inactivityTimeoutMs", async () => {
  const origFetch = globalThis.fetch;
  const events = [];
  let attempt = 0;

  globalThis.fetch = async (_url, opts) => {
    attempt++;
    const current = attempt;
    const body = new ReadableStream({
      start(controller) {
        if (current === 1) {
          // Hang silently until aborted by inactivity watchdog.
          opts?.signal?.addEventListener("abort", () => {
            controller.error(Object.assign(new Error("Aborted"), { name: "AbortError" }));
          });
        } else {
          controller.enqueue(
            makeSsePayload({
              eventType: "stop",
              courtId: "c-1",
              cameraUrl: "rtsp://cam/1",
              streamKey: "key-after-stall",
            })
          );
          opts?.signal?.addEventListener("abort", () => {
            try {
              controller.close();
            } catch {}
          });
        }
      },
    });
    return new Response(body, { status: 200 });
  };

  const sse = new NodeSSEService(noopLogger(), 60);
  sse.onStreamEvent((ev) => events.push(ev));

  try {
    await sse.start(makeConfig(20));

    const deadline = Date.now() + 2000;
    while (events.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }

    assert.equal(attempt >= 2, true, "expected reconnect after inactivity timeout");
    assert.equal(events.length, 1);
    assert.equal(events[0].streamKey, "key-after-stall");
  } finally {
    await sse.stop();
    globalThis.fetch = origFetch;
  }
});

test("stop() cancels pending retries and stays disconnected after clean EOF", async () => {
  const origFetch = globalThis.fetch;
  let attempts = 0;

  globalThis.fetch = async () => {
    attempts++;
    const body = new ReadableStream({
      start(controller) {
        setTimeout(() => {
          try {
            controller.close();
          } catch {}
        }, 10);
      },
    });
    return new Response(body, { status: 200 });
  };

  const sse = new NodeSSEService(noopLogger(), 5_000);
  try {
    await sse.start(makeConfig(50));
    await sse.stop();
    await new Promise((r) => setTimeout(r, 120));

    assert.equal(attempts, 1);
    assert.equal(sse.isConnected(), false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("reconnect() aborts a silent connection and delivers events from the new one", async () => {
  const origFetch = globalThis.fetch;
  const events = [];
  let attempt = 0;

  globalThis.fetch = async (_url, opts) => {
    attempt++;
    const current = attempt;
    const body = new ReadableStream({
      start(controller) {
        if (current === 1) {
          opts?.signal?.addEventListener("abort", () => {
            controller.error(Object.assign(new Error("Aborted"), { name: "AbortError" }));
          });
        } else {
          controller.enqueue(
            makeSsePayload({
              eventType: "start",
              courtId: "c-2",
              cameraUrl: "rtsp://cam/2",
              streamKey: "key-manual-reconnect",
            })
          );
          opts?.signal?.addEventListener("abort", () => {
            try {
              controller.close();
            } catch {}
          });
        }
      },
    });
    return new Response(body, { status: 200 });
  };

  const sse = new NodeSSEService(noopLogger(), 60_000);
  sse.onStreamEvent((ev) => events.push(ev));

  try {
    const startPromise = sse.start(makeConfig(50));
    // Give attempt 1 time to connect before calling manual reconnect().
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(sse.isConnected(), true);

    const reconnectPromise = sse.reconnect();
    const deadline = Date.now() + 2000;
    while (events.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }

    assert.equal(attempt, 2);
    assert.equal(events[0].streamKey, "key-manual-reconnect");
    await sse.stop();
    await Promise.allSettled([startPromise, reconnectPromise]);
  } finally {
    await sse.stop();
    globalThis.fetch = origFetch;
  }
});
