// tests/0024-hook-bom-stdin.test.mjs
// Area: Loop-D D1: a UTF-8 BOM on the hook's stdin. entries/hook.ts parses stdin with JSON.parse;
// Buffer.toString("utf8") keeps a BOM as U+FEFF and JSON.parse rejects it, so the call falls into
// the stdin failure path with raw=undefined - and failureOutput can only allow an unparsed payload.
// The flooding-tool deny (and journaling) therefore never happens for BOM-prefixed payloads on any
// of the 8 spawn hosts (a known Windows-side emitter class: PowerShell 5.1 encodings, some hook
// runners). A BOM is an encoding artefact, not malformed JSON: the entry strips one leading U+FEFF
// before parsing. Scenario mirrors the Loop-D repro: a PreToolUse Read of a 200,000 B file in a git
// project is denied with the ctx_execute redirect; the BOM-prefixed twin must get the same deny.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = join(import.meta.dirname, "..");
const ENTRY = join(REPO, "src", "entries", "hook.ts");
const BOM = "\uFEFF";

describe("hook stdin BOM: a BOM-prefixed payload is handled like the plain payload", () => {
  let root;
  let repo;
  let bigFile;

  before(() => {
    root = mkdtempSync(join(tmpdir(), "cm-hook-bom-"));
    repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q", repo]);
    bigFile = join(repo, "big.log");
    writeFileSync(bigFile, "x".repeat(200_000));
  });

  after(() => rmSync(root, { recursive: true, force: true }));

  function run(input) {
    const env = { PATH: process.env.PATH ?? "", HOME: root, USERPROFILE: root, CLAUDE_PROJECT_DIR: repo };
    return spawnSync(process.execPath, [ENTRY, "--agent", "claude-code"], { input, cwd: repo, env, encoding: "utf8" });
  }

  const payload = () => JSON.stringify({
    hook_event_name: "PreToolUse",
    session_id: "s-bom",
    cwd: repo,
    tool_name: "Read",
    tool_input: { file_path: bigFile },
  });

  test("plain payload: the flooding Read is denied", () => {
    const r = run(payload());
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.hookSpecificOutput.permissionDecision, "deny", r.stdout);
    assert.ok(out.hookSpecificOutput.permissionDecisionReason.includes("ctx_execute"), r.stdout);
  });

  test("BOM-prefixed payload: the same deny fires (not a silent allow)", () => {
    const r = run(BOM + payload());
    assert.equal(r.status, 0, r.stderr);
    assert.notEqual(r.stdout, "", "BOM payload produced no output: the hook allowed a call it denies without the BOM");
    const out = JSON.parse(r.stdout);
    assert.equal(out.hookSpecificOutput.permissionDecision, "deny", r.stdout);
    assert.ok(out.hookSpecificOutput.permissionDecisionReason.includes("ctx_execute"), r.stdout);
  });

  test("BOM-prefixed ordinary payload: parsed and allowed, no error output", () => {
    const p = JSON.stringify({
      hook_event_name: "PreToolUse",
      session_id: "s-bom",
      cwd: repo,
      tool_name: "Bash",
      tool_input: { command: "true" },
    });
    const r = run(BOM + p);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "", r.stdout);
    assert.ok(!r.stderr.includes("stdin failed"), r.stderr);
  });

  test("malformed JSON still fails open: exit 0, empty stdout", () => {
    const r = run("{not json");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "", r.stdout);
  });
});
