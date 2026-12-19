// tests/0027-retention-warm-search.test.mjs
// Area: LC-2 (Loop-C store lifecycle audit): retention's warm-session detection (D-1559-RETENTION-SESSION-1)
// binary-searched `events` by seq for the first row with created_at >= the oldest live owner's start,
// on the stated assumption that created_at grows with seq. It does not: a spooled hook row keeps the
// time the hook took it (D-1401-SPOOL-1), not the drain time, so a row applied late lands with a later
// seq and an earlier created_at. The search can then jump past a live session's only recent row, the
// session is not marked warm, and retention deletes its idle-aged sources.
// Shape (the LC-2 repro, end to end through cleanupProject): one live owner (started 60 s ago), one
// idle-expired source of session LIVE, LIVE's warm row at seq 1 (since + 500 ms), then late spooled
// rows of an old session (created_at since - 9000 ms) at later seqs. Control without the spooled rows
// keeps the source; with them, base deleted it.
import { describe, test } from "node:test";
import { CONC } from "./_lib/concurrency.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as C from "../src/core/contracts/constants.ts";
import { closeDb, openDb } from "../src/core/store/db.ts";
import { writeOwnerPid } from "../src/core/store/owners.ts";
import { cleanupProject } from "../src/core/store/cleanup.ts";

describe("LC-2: retention warm-session search vs spooled rows", { concurrency: CONC }, () => {
  function fakeProjectUnderConfig(configDir, projectKey) {
    return {
      projectKey,
      projectDir: join(configDir, "projects", projectKey),
      dbPath: join(configDir, "projects", projectKey, "context.db"),
      worktree: configDir,
      containmentRoot: configDir,
      agent: "claude-code",
      source: "env:CLAUDE_PROJECT_DIR",
    };
  }

  function insertSource(db, session_id, accessed_ts) {
    const now = Date.now();
    db.raw.exec(
      `INSERT INTO sources(session_id, worktree, agent, kind, label, bytes_total, chunk_count, created_ts, created_at, accessed_ts)
       VALUES ('${session_id}', 'w', 'claude-code', 'content', 'l', 100, 0, ${now}, '1970-01-01T00:00:00Z', ${accessed_ts})`,
    );
  }

  function insertEvent(db, session_id, created_at) {
    db.raw
      .prepare("INSERT INTO events(session_id, worktree, agent, kind, turn, created_at, accessed_at) VALUES (?, 'w', 'claude-code', 'prompt', 1, ?, ?)")
      .run(session_id, created_at, created_at);
  }

  // One live owner started `ownerAgeMs` ago; LIVE and COLD each hold one idle-expired source.
  // `events` are inserted in array order, so array order is seq order.
  async function runCase(key, events) {
    const root = mkdtempSync(join(tmpdir(), "cm-warm-lc2-"));
    const configDir = join(root, "cm-config");
    try {
      const project = fakeProjectUnderConfig(configDir, key);
      const db = await openDb(project);
      const now = Date.now();
      const since = now - 60_000; // the oldest live owner started 60 s ago
      writeOwnerPid(configDir, project.projectKey, "srv-live");
      const ownerFile = join(configDir, "projects", project.projectKey, "owners", "srv-live.pid");
      assert.ok(existsSync(ownerFile));
      utimesSync(ownerFile, new Date(since), new Date(since));
      const expired = now - (C.RETENTION_IDLE_DAYS + 10) * C.MS_PER_DAY;
      insertSource(db, "LIVE", expired);
      insertSource(db, "COLD", expired);
      for (const [session_id, at] of events) insertEvent(db, session_id, at(since, now));
      cleanupProject(db, configDir);
      const left = db.raw.prepare("SELECT session_id FROM sources ORDER BY session_id").all().map((r) => r.session_id);
      closeDb(db);
      return left;
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  test("control: a live session's row since the owner started keeps its idle-aged source", async () => {
    const left = await runCase("a".repeat(16), [["LIVE", (since) => since + 500]]);
    assert.deepEqual(left, ["LIVE"], "LIVE is warm (kept), COLD has no row since the owner started (deleted)");
  });

  test("one late spooled row after the warm row does not un-warm the live session", async () => {
    const left = await runCase("b".repeat(16), [
      ["LIVE", (since) => since + 500], // seq 1: warm in reality
      ["OLD", (since) => since - 9000], // seq 2: spooled hook row, hook time before the owner started
    ]);
    assert.deepEqual(left, ["LIVE"], "the spooled row's early created_at at a later seq must not hide LIVE's warm row");
  });

  test("a burst of late spooled rows after the warm row does not un-warm the live session", async () => {
    const left = await runCase("c".repeat(16), [
      ["LIVE", (since) => since + 500],
      ["OLD", (since) => since - 9000],
      ["OLD", (since) => since - 8000],
      ["OLD", (since) => since - 7000],
      ["OLD", (since) => since - 6000],
    ]);
    assert.deepEqual(left, ["LIVE"]);
  });

  test("a warm row that itself arrived late (spooled, hook time since the owner started) still warms its session", async () => {
    const left = await runCase("d".repeat(16), [
      ["OLD", (since) => since - 9000], // seq 1: old direct row
      ["LIVE", (since) => since + 500], // seq 2: spooled, but its hook time is after the owner started
    ]);
    assert.deepEqual(left, ["LIVE"]);
  });

  test("no row since the owner started: the idle-aged sources still go", async () => {
    const left = await runCase("e".repeat(16), [
      ["LIVE", (since) => since - 9000],
      ["OLD", (since) => since - 8000],
    ]);
    assert.deepEqual(left, [], "neither session is warm; retention must not over-keep");
  });
});
