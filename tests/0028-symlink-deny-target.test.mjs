// Security family (symlink evasion of Read deny): user deny rules matched only the path as
// spelled, so a symlink inside the project pointing at a denied file was read freely.
// Run: node --test tests/0028-symlink-deny-target.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide } from "../src/core/policy/decide.ts";

const row = { toolNamePrefix: "" };
const readEvent = (cwd, file) => ({ tool: { canonicalName: "Read", input: { file_path: file } }, cwd, agent: "claude-code" });

test("a Read through a symlink to a denied file is denied; other reads are untouched", () => {
  const dir = mkdtempSync(join(tmpdir(), "cm-link-"));
  const secret = join(dir, "secret.txt");
  const link = join(dir, "innocent.txt");
  const plain = join(dir, "plain.txt");
  writeFileSync(secret, "small");
  writeFileSync(plain, "small");
  symlinkSync(secret, link);
  const rules = ["Read(" + secret + ")"];
  assert.equal(decide(readEvent(dir, secret), row, rules).kind, "deny"); // direct, as before
  assert.equal(decide(readEvent(dir, link), row, rules).kind, "deny"); // through the link: the fix
  assert.equal(decide(readEvent(dir, plain), row, rules).kind, "allow");
  assert.equal(decide(readEvent(dir, join(dir, "missing.txt")), row, rules).kind, "allow"); // no target, lexical verdict
});
