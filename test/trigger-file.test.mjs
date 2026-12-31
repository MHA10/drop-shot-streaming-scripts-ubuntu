import test from "node:test";
import assert from "node:assert/strict";
import { triggerFileCourtIds } from "../dist/src/infrastructure/services/SerialHighlightListener.js";

test("an empty trigger file (touch) is one press with no court", () => {
  assert.deepEqual(triggerFileCourtIds(""), []);
  assert.deepEqual(triggerFileCourtIds("\n  \n"), []);
});

test("one court ID per line is one press per line, in order", () => {
  assert.deepEqual(triggerFileCourtIds("court-a\r\n  court-b \n\n# note\ncourt-c"), ["court-a", "court-b", "court-c"]);
});
