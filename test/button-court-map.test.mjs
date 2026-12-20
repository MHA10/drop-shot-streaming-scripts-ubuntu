// Buttons mounted on the wrong court (Padel One, Dec 2026): the button on
// Court 1 sends Court 2's ID. HIGHLIGHT_BUTTON_COURT_MAP corrects presses.
//
// Run:  npm run build && node --test test/button-court-map.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { parseButtonCourtMap, resolveButtonCourt } = require(
  "../dist/src/infrastructure/utils/buttonCourtMap.js"
);

const C1 = "b8f30ed4-818a-46f3-a953-ce71ae9152e3";
const C2 = "2873a5b7-5513-4ca4-b042-c20345cd37e6";
const C3 = "ab681770-68ad-4add-86ae-c8fb802114f9";

function parse(raw) {
  const warnings = [];
  const map = parseButtonCourtMap(raw, (m) => warnings.push(m));
  return { map, warnings };
}

test("unset means no remapping", () => {
  for (const raw of ["", "   ", undefined]) {
    const { map, warnings } = parse(raw);
    assert.deepEqual(map, {});
    assert.equal(warnings.length, 0);
  }
  assert.equal(resolveButtonCourt({}, C1), C1);
});

test("two swapped buttons are corrected both ways; other courts pass through", () => {
  const { map } = parse(JSON.stringify({ [C2]: C1, [C1]: C2 }));
  assert.equal(resolveButtonCourt(map, C2), C1);
  assert.equal(resolveButtonCourt(map, C1), C2);
  assert.equal(resolveButtonCourt(map, C3), C3);
});

test("bad JSON or the wrong shape is ignored with a warning, never a crash", () => {
  for (const raw of ["{not json", "[1,2]", '"text"', "42", "null"]) {
    const { map, warnings } = parse(raw);
    assert.deepEqual(map, {}, raw);
    assert.equal(warnings.length, 1, raw);
  }
});

test("unusable entries are dropped; good ones in the same map still apply", () => {
  const { map, warnings } = parse(JSON.stringify({ [C2]: C1, [C3]: "", x: 5 }));
  assert.deepEqual(map, { [C2]: C1 });
  assert.equal(warnings.length, 2);
});

test("ids are trimmed, and a court mapped to itself is a no-op", () => {
  const { map } = parse(JSON.stringify({ [` ${C2} `]: ` ${C1} `, [C3]: C3 }));
  assert.deepEqual(map, { [C2]: C1 });
});
