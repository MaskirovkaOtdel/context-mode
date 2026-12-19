// tests/0026-spool-drain-compact.test.mjs
// Area: LA-1 (Loop-A audit): a journal row still sitting in the hook spool when a compaction runs
// missed the state block (it was not in events yet) AND was excluded from recall forever after:
// markCompacted snapshots the boundary as MAX(seq), and the row, once it finally drained, landed
// above that boundary, so readRecallRows classified it as "still in live context". The fix drains
// the spool before the compact snapshot/boundary on both compact paths (PreCompact and
// SessionStart(compact), plus inside compactText for the pending-flag / cache deliveries), so a
// spooled row is either inside the block or below the boundary and recallable.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { handleHook } from "../src/core/hooks/dispatch.ts";
import { spool } from "../src/core/hooks/spool.ts";
import { resolveProject } from "../src/core/project/resolve.ts";
import { COMPACTED_META_PREFIX } from "../src/core/contracts/constants.ts";

const TOKEN = "spoolneedle row written before the compaction";

describe("LA-1: the spool drains before the compact snapshot and boundary", () => {
  let root;
  let repo;
  let env;
  let oldHome;

  before(() => {
    root = mkdtempSync(join(tmpdir(), "cm-spool-compact-"));
    repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q", repo]);
    oldHome = process.env.HOME;
    process.env.HOME = root;
    process.env.USERPROFILE = root;
    env = { HOME: root, USERPROFILE: root, CLAUDE_PROJECT_DIR: repo, PATH: process.env.PATH };
  });

  after(() => {
    process.env.HOME = oldHome;
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    } catch (err) {
      if (process.platform !== "win32" || err.code !== "EPERM") throw err;
    }
  });

  function dbFile() {
    const projects = join(root, ".context-mode", "projects");
    if (!existsSync(projects)) return null;
    const keys = readdirSync(projects);
    return keys.length === 0 ? null : join(projects, keys[0], "context.db");
  }

  function query(sql, ...args) {
    const f = dbFile();
    if (f === null || !existsSync(f)) return [];
    const db = new DatabaseSync(f, { readOnly: true });
    try {
      return db.prepare(sql).all(...args);
    } finally {
      db.close();
    }
  }

  async function waitRows(sql, args, n) {
    const end = Date.now() + 5000;
    for (;;) {
      const rows = query(sql, ...args);
      if (rows.length >= n || Date.now() > end) return rows;
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  function project() {
    return resolveProject("claude-code", { env, argv: [], cwd: repo });
  }

  function pendingFiles() {
    const dir = join(dirname(dbFile()), "pending");
    return existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith(".json")) : [];
  }

  // A journal row whose hook write hit a busy store: it waits in the spool as one pending file.
  function spoolPromptRow(sessionId, turn, agent = "claude-code") {
    const p = project();
    spool(p, {
      t: "row",
      at: Date.now(),
      row: {
        session_id: sessionId, worktree: p.worktree, agent, kind: "prompt", tool: null, key: null,
        path: null, ok: 1, exit_code: null, bytes: Buffer.byteLength(TOKEN), body: TOKEN, turn,
        sandbox_bytes: 0, returned_bytes: 0,
      },
    });
  }

  function context(out) {
    assert.equal(out.exitCode, 0);
    return out.stdout === "" ? null : JSON.parse(out.stdout).hookSpecificOutput.additionalContext;
  }

  const payload = (sessionId, fields) => ({ session_id: sessionId, cwd: repo, ...fields });
  const sid = () => "s-" + Math.random().toString(36).slice(2);

  test("PreCompact path: a spooled row lands before the boundary and reaches the state block", async () => {
    // vscode carries a real PreCompact event and the pending-flag delivery (claude-code has no
    // PreCompact hook at all; its only compact path is SessionStart(compact), covered below).
    const vsEnv = { ...env, CLAUDE_PROJECT_DIR: "" }; // a vscode hook resolves its project from the payload cwd
    const s = sid();
    await handleHook("vscode", payload(s, { hook_event_name: "UserPromptSubmit", prompt: "fix the flaky login test" }), vsEnv);
    await waitRows("SELECT seq FROM events WHERE session_id = ?", [s], 1);

    spoolPromptRow(s, 1, "vscode");
    assert.equal(pendingFiles().length, 1, "the row waits in the spool");
    assert.equal(query("SELECT seq FROM events WHERE session_id = ? AND body = ?", s, TOKEN).length, 0, "not in events yet");

    await handleHook("vscode", payload(s, { hook_event_name: "PreCompact" }), vsEnv);

    assert.equal(pendingFiles().length, 0, "the compaction drained the spool");
    const rows = query("SELECT seq FROM events WHERE session_id = ? AND body = ?", s, TOKEN);
    assert.equal(rows.length, 1, "the spooled row is in events after the compaction");
    const boundary = JSON.parse(query("SELECT value FROM meta WHERE key = ?", COMPACTED_META_PREFIX + s)[0].value);
    assert.ok(rows[0].seq <= boundary.seq, `row seq ${rows[0].seq} is at or below the compact boundary ${boundary.seq}: recallable, not lost`);

    const text = context(await handleHook("vscode", payload(s, { hook_event_name: "UserPromptSubmit", prompt: "go on" }), vsEnv));
    assert.ok(text !== null && text.includes(TOKEN), "the state block carries the spooled row: " + String(text));
  });

  test("SessionStart(compact) path: the snapshot itself drains first when no PreCompact ran", async () => {
    const s = sid();
    await handleHook("claude-code", payload(s, { hook_event_name: "UserPromptSubmit", prompt: "fix the flaky login test" }), env);
    await waitRows("SELECT seq FROM events WHERE session_id = ?", [s], 1);

    spoolPromptRow(s, 1);
    assert.equal(pendingFiles().length, 1, "the row waits in the spool");

    const text = context(await handleHook("claude-code", payload(s, { hook_event_name: "SessionStart", source: "compact" }), env));
    assert.ok(text !== null && text.includes(TOKEN), "the state block carries the spooled row: " + String(text));
    assert.equal(pendingFiles().length, 0, "the compact delivery drained the spool");
    const rows = query("SELECT seq FROM events WHERE session_id = ? AND body = ?", s, TOKEN);
    assert.equal(rows.length, 1, "the spooled row is in events");
    const boundary = JSON.parse(query("SELECT value FROM meta WHERE key = ?", COMPACTED_META_PREFIX + s)[0].value);
    assert.ok(rows[0].seq <= boundary.seq, `row seq ${rows[0].seq} is at or below the compact boundary ${boundary.seq}`);
  });
});
