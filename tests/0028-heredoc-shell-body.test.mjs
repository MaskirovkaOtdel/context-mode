// Security family (heredoc bodies): a heredoc fed to a shell without -c is that shell's program,
// but the body token was skipped unread, so its commands were invisible to every check.
// Run: node --test tests/0028-heredoc-shell-body.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseShell } from "../src/core/policy/parse.ts";

const cmds = (src) => {
  const p = parseShell(src);
  assert.equal(p.ok, true);
  return p.commands.map((c) => [c.argv0, c.args]);
};

test("a heredoc fed to a stdin shell is parsed as shell; other heredocs stay data", () => {
  assert.deepEqual(cmds("sh <<'EOF'\nrm -rf /tmp/x\nEOF"), [["sh", []], ["rm", ["-rf", "/tmp/x"]]]);
  assert.deepEqual(cmds("bash -s <<'EOF'\ncat /tmp/big.log\nEOF"), [["bash", ["-s"]], ["cat", ["/tmp/big.log"]]]);
  assert.deepEqual(cmds("cat <<'EOF'\nrm -rf /tmp/x\nEOF"), [["cat", []]]);
  assert.deepEqual(cmds("sh -c 'echo hi' <<'EOF'\nrm x\nEOF"), [["sh", ["-c", "echo hi"]]]);
  assert.deepEqual(
    cmds("sh <<'OUTER'\nsh <<'INNER'\nrm y\nINNER\nOUTER"),
    [["sh", []], ["sh", []], ["rm", ["y"]]],
  );
});
