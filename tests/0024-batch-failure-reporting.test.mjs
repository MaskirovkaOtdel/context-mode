// tests/0024-batch-failure-reporting.test.mjs
// Loop-G G-3 + G-4: ctx_batch_execute dropped every non-zero exit except the last command's,
// never named the commands a pool stop left un-run, and labelled a signal-killed shell
// SPAWN_FAILED ("check the command and PATH") because runProcess discarded the close event's
// signal. The fix: a signal field on RunResult, one exit line per failed command (the last
// command keeps the plain "exit N" form), a signal line instead of SPAWN_FAILED for a shell
// that started and died by a signal, and a "Not run:" line naming pool-stopped commands.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import * as C from "../src/core/contracts/constants.ts";
import { runProcess } from "../src/core/sandbox/spawn.ts";
import { runBatch } from "../src/core/tools/batch.ts";

function ctxFor(root) {
  return {
    project: { projectKey: "1".repeat(16), projectDir: join(root, "projects", "1".repeat(16)), dbPath: join(root, "projects", "1".repeat(16), "context.db"), worktree: root, containmentRoot: root, agent: "claude-code", source: "env:CLAUDE_PROJECT_DIR" },
    sessionId: "s1", turn: 1, signal: new AbortController().signal,
  };
}

const OPTS = (root) => ({ cwd: root, env: { PATH: process.env.PATH ?? "" }, signal: new AbortController().signal, timeoutMs: 20000 });

describe("W13: runProcess reports the killing signal", () => {
  test("a signal-killed child resolves with signal set and exitCode null", async () => {
    const root = mkdtempSync(join(tmpdir(), "cm-w13-sig-"));
    try {
      const r = await runProcess(["/bin/sh", "-c", "kill -9 $$"], OPTS(root));
      assert.equal(r.exitCode, null);
      assert.equal(r.signal, "SIGKILL");
      assert.equal(r.killed, null);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a normally exiting child resolves with signal null", async () => {
    const root = mkdtempSync(join(tmpdir(), "cm-w13-ok-"));
    try {
      const r = await runProcess(["/bin/sh", "-c", "exit 3"], OPTS(root));
      assert.equal(r.exitCode, 3);
      assert.equal(r.signal, null);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("W13: ctx_batch failure reporting (G-3 + G-4)", () => {
  test("G-3: a mid-batch non-zero exit is named in the reply, not only the last command's", async () => {
    const root = mkdtempSync(join(tmpdir(), "cm-w13-mid-"));
    try {
      const out = await runBatch({ commands: ["echo outA-w13; exit 3", "echo outB-w13"], queries: ["outA-w13", "outB-w13"] }, ctxFor(root), 20000, C.RETENTION_SIZE_CAP_BYTES);
      assert.ok(out.text.includes("outA-w13"), out.text);
      assert.ok(out.text.includes("outB-w13"), out.text);
      // The failed command is named with its exit code; on base no line mentions exit 3 at all.
      assert.ok(out.text.split("\n").some((l) => l.includes("echo outA-w13; exit 3") && l.includes("exit 3")), out.text);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("G-3: every failed command gets a line; the last keeps the plain exit N form", async () => {
    const root = mkdtempSync(join(tmpdir(), "cm-w13-all-"));
    try {
      const out = await runBatch({ commands: ["echo first-w13; exit 2", "echo mid-w13; exit 5", "echo end-w13; exit 7"], queries: ["first-w13"] }, ctxFor(root), 20000, C.RETENTION_SIZE_CAP_BYTES);
      const lines = out.text.split("\n");
      assert.ok(lines.some((l) => l.includes("echo first-w13; exit 2") && l.includes("exit 2")), out.text);
      assert.ok(lines.some((l) => l.includes("echo mid-w13; exit 5") && l.includes("exit 5")), out.text);
      assert.ok(lines.includes("exit 7"), out.text);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("G-4: a signal-killed shell is labelled by signal, not SPAWN_FAILED, and un-run commands are named", async () => {
    const root = mkdtempSync(join(tmpdir(), "cm-w13-kill-"));
    try {
      const out = await runBatch({ commands: ["kill -9 $$", "echo never-ran-w13"], queries: ["never-ran-w13"] }, ctxFor(root), 20000, C.RETENTION_SIZE_CAP_BYTES);
      assert.ok(out.text.includes("SIGKILL"), out.text);
      assert.ok(!out.text.includes("Failed to start the process"), out.text);
      assert.ok(!out.text.includes("check the command and PATH"), out.text);
      assert.ok(/Not run: 1 command skipped: echo never-ran-w13/.test(out.text), out.text);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
