// Security family (${IFS}): an unquoted $IFS field-splits in the shell, but the parser kept the
// glued word, so `cat${IFS}/tmp/big.log` surfaced as a command named "big.log" (baseName of the
// glued token) and `rm${IFS}-rf${IFS}/x` as "x". Run: node --test tests/0028-ifs-word-split.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseShell } from "../src/core/policy/parse.ts";
import { splitIfs } from "../src/core/policy/lexer.ts";

const cmds = (src) => {
  const p = parseShell(src);
  assert.equal(p.ok, true);
  return p.commands.map((c) => [c.argv0, c.args]);
};

test("unquoted IFS splits words before argv is read; quoted IFS stays literal", () => {
  assert.deepEqual(cmds("rm${IFS}-rf${IFS}/tmp/x"), [["rm", ["-rf", "/tmp/x"]]]);
  assert.deepEqual(cmds("cat${IFS}/tmp/big.log"), [["cat", ["/tmp/big.log"]]]);
  assert.deepEqual(cmds("rm $IFS-rf /tmp/x"), [["rm", ["-rf", "/tmp/x"]]]);
  assert.deepEqual(cmds("echo '${IFS}'"), [["echo", ["${IFS}"]]]);
  assert.deepEqual(cmds('echo "a${IFS}b"'), [["echo", ["a${IFS}b"]]]);
  assert.deepEqual(splitIfs("plain"), ["plain"]);
  assert.deepEqual(splitIfs("a${IFS}b"), ["a", "b"]);
});
