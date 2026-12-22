// LH-5: an unknown --agent value is reported once per process, not once per dispatch.
// Run: node --test tests/0028-agent-log-once.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveAgent } from "../src/entries/server.ts";

test("unknown --agent logs once per value; known values and env detection unchanged", () => {
  const lines = [];
  const orig = console.error;
  console.error = (...a) => lines.push(a.join(" "));
  try {
    assert.equal(resolveAgent(["--agent", "bogus-host"], {}), undefined);
    assert.equal(resolveAgent(["--agent", "bogus-host"], {}), undefined);
    assert.equal(resolveAgent(["--agent", "bogus-host"], {}), undefined);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /unknown --agent bogus-host/);
    assert.equal(resolveAgent(["--agent", "other-bogus"], {}), undefined);
    assert.equal(lines.length, 2); // a different value is a different fact
    assert.equal(resolveAgent(["--agent", "pi"], {}), "pi");
    assert.equal(resolveAgent([], { CLAUDE_PROJECT_DIR: "/x" }), "claude-code");
    assert.equal(lines.length, 2);
  } finally {
    console.error = orig;
  }
});
