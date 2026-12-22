// Security family (multi-file dumps): the dump check sized exactly one file operand, so
// `cat a.log b.log` with each file under the cap but the sum over it was never checked.
// Run: node --test tests/0028-multi-file-dump.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide } from "../src/core/policy/decide.ts";
import { dumpTarget } from "../src/core/policy/decide.ts";

const row = { id: "gemini", toolNamePrefix: "", nativeTools: {} };
const bashEvent = (cwd, command) => ({ tool: { canonicalName: "Bash", input: { command } }, cwd, agent: "gemini" });

test("dumpTarget now returns every operand; stdin stays unsized", () => {
  assert.deepEqual(dumpTarget("cat", ["a.log", "b.log"]), { files: ["a.log", "b.log"], bounded: false });
  assert.deepEqual(dumpTarget("cat", ["a.log"]), { files: ["a.log"], bounded: false });
  assert.equal(dumpTarget("cat", ["a.log", "-"]), null);
  assert.deepEqual(dumpTarget("head", ["-n", "5", "a.log", "b.log"]), { files: ["a.log", "b.log"], bounded: true });
});

test("two under-cap files whose sum is over the cap are denied together", () => {
  const dir = mkdtempSync(join(tmpdir(), "cm-dump-"));
  writeFileSync(join(dir, "a.log"), "x".repeat(10_000));
  writeFileSync(join(dir, "b.log"), "y".repeat(10_000));
  writeFileSync(join(dir, "big.log"), "z".repeat(20_000));
  assert.equal(decide(bashEvent(dir, "cat a.log"), row, []).kind, "allow"); // one under-cap file
  assert.equal(decide(bashEvent(dir, "cat big.log"), row, []).kind, "deny"); // one over-cap file, as before
  assert.equal(decide(bashEvent(dir, "cat a.log b.log"), row, []).kind, "deny"); // the gap: sum over cap
  assert.equal(decide(bashEvent(dir, "cat a.log -"), row, []).kind, "allow"); // stdin operand: unsized
});
