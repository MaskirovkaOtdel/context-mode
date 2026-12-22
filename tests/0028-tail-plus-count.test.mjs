// Security family (tail offset): `tail -n +1` is a start offset that prints the whole file, so the
// dump check must not read it as a bound. Byte counts already failed the digit check; line counts
// took any value. Run: node --test tests/0028-tail-plus-count.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { countFlag } from "../src/core/policy/decide.ts";

test("a +N line count is unbounded in every spelling; plain counts still bound", () => {
  assert.deepEqual(countFlag("-n", "+1"), { skip: 1, bounded: false });
  assert.deepEqual(countFlag("-n+1", undefined), { skip: 0, bounded: false });
  assert.deepEqual(countFlag("--lines=+1", undefined), { skip: 0, bounded: false });
  assert.deepEqual(countFlag("-n", "5"), { skip: 1, bounded: true });
  assert.deepEqual(countFlag("--lines=5", undefined), { skip: 0, bounded: true });
  assert.deepEqual(countFlag("-20", undefined), { skip: 0, bounded: true });
  assert.deepEqual(countFlag("-c", "100"), { skip: 1, bounded: true });
  assert.deepEqual(countFlag("-c", "+1"), { skip: 1, bounded: false });
  assert.deepEqual(countFlag("-c", "99999999"), { skip: 1, bounded: false });
  assert.equal(countFlag("-x", "5"), null);
});
