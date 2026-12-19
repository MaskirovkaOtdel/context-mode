// #1424 (D-1424-RETENTION-1): the retention the MCP server runs missed three things and one entry class.
// (a) events: retentionStatements() deleted only sources/chunks/line_units; the journal - one full-text
// row per ctx_* call and per host tool call - grew forever inside a live project.
// (b) cap accounting: the size cap summed sources.bytes_total + line_units bodies only, so a store whose
// real bytes sit in chunks/chunks_tri/events counted far below the cap while the file sat far above it
// (measured 2.24x under-count in the draft-02 repro). The cap now takes MAX(content sum, page_count x
// page_size): the fabricated-bytes_total cases in 0002-store keep the old behaviour (their files are tiny),
// and a store really over the cap on disk evicts even when its counted content is under it.
// (c) reclaim: no VACUUM anywhere, auto_vacuum off, so a store held its peak size after deletes. After a
// retention run whose deletes left more than a quarter of the file on the freelist, the deferred worker
// and cleanupProject return the pages (VACUUM after COMMIT, never inside the retention transaction).
// (d) coverage: the in-process journal (opencode/pi entries) never registered a retention plan, so stores
// written only through it got no row retention at all; ownJournal now plans once per path, like the server.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as C from "../src/core/contracts/constants.ts";
import { resolveConfigDir } from "../src/core/project/config-dir.ts";
import { closeDb, openDb } from "../src/core/store/db.ts";
import { cleanupProject } from "../src/core/store/cleanup.ts";
import { writeHostSession } from "../src/core/store/host-session.ts";
import { ownJournal } from "../src/core/journal/own-call.ts";
import { writeOwnerPid } from "../src/core/store/owners.ts";

const OLD = () => Date.now() - (C.RETENTION_IDLE_DAYS + 10) * C.MS_PER_DAY;

function fakeProject(root, projectKey) {
  return {
    projectKey,
    projectDir: join(root, "projects", projectKey),
    dbPath: join(root, "projects", projectKey, "context.db"),
    worktree: root,
    containmentRoot: root,
    agent: "claude-code",
    source: "env:CLAUDE_PROJECT_DIR",
  };
}

function insertEvent(db, session, createdAt, body = "x") {
  db.raw.prepare("INSERT INTO events(session_id, worktree, agent, kind, tool, body, turn, created_at, accessed_at) VALUES (?, 'w', 'claude-code', 'cmd', 'Bash', ?, 1, ?, ?)")
    .run(session, body, createdAt, createdAt);
}

function insertSource(db, session, bytesTotal, accessedTs) {
  db.raw.prepare("INSERT INTO sources(session_id, worktree, agent, kind, label, bytes_total, chunk_count, created_ts, created_at, accessed_ts) VALUES (?, 'w', 'claude-code', 'content', 'l', ?, 0, ?, '1970-01-01T00:00:00Z', ?)")
    .run(session, bytesTotal, accessedTs, accessedTs);
}

const eventSessions = (db) => db.raw.prepare("SELECT session_id FROM events ORDER BY session_id").all().map((r) => r.session_id);

describe("#1424 retention accounting", () => {
  test("(a) events older than RETENTION_IDLE_DAYS are deleted by retention; fresh events stay", async () => {
    const root = mkdtempSync(join(tmpdir(), "cm-1424-events-"));
    try {
      const project = fakeProject(root, "a".repeat(16));
      const db = await openDb(project);
      insertEvent(db, "old-sess", OLD(), "old journal body");
      insertEvent(db, "old-sess", OLD(), "another old row");
      insertEvent(db, "fresh-sess", Date.now(), "fresh journal body");
      cleanupProject(db, join(root, "cm-config"));
      assert.deepEqual(eventSessions(db), ["fresh-sess"]);
      closeDb(db);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("(a) with a live owner, a warm session's old events stay and a cold session's old events go", async () => {
    const root = mkdtempSync(join(tmpdir(), "cm-1424-warm-"));
    const configDir = join(root, "cm-config");
    try {
      const project = {
        ...fakeProject(root, "b".repeat(16)),
        projectDir: join(configDir, "projects", "b".repeat(16)),
        dbPath: join(configDir, "projects", "b".repeat(16), "context.db"),
      };
      const db = await openDb(project);
      writeOwnerPid(configDir, project.projectKey, "srv-live");
      const ownerFile = join(configDir, "projects", project.projectKey, "owners", "srv-live.pid");
      const hourAgo = new Date(Date.now() - 3600_000);
      utimesSync(ownerFile, hourAgo, hourAgo);
      writeHostSession(project.projectDir, process.pid, "warm-sess");
      insertEvent(db, "warm-sess", OLD(), "warm old row");
      insertEvent(db, "cold-sess", OLD(), "cold old row");
      cleanupProject(db, configDir);
      assert.deepEqual(eventSessions(db), ["warm-sess"]);
      closeDb(db);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("(b) the cap evicts when the file itself is over the cap, even if the counted content is under it", async () => {
    const root = mkdtempSync(join(tmpdir(), "cm-1424-cap-"));
    try {
      const project = fakeProject(root, "c".repeat(16));
      const db = await openDb(project);
      const now = Date.now();
      // Real store bytes the old cap never counted: fresh journal rows (kept by (a)) past the cap in total.
      const body = "y".repeat(185_000_000);
      for (let i = 0; i < 3; i += 1) insertEvent(db, "fresh-sess", now, body);
      db.raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      const pageBytes = db.raw.prepare("SELECT page_count * page_size AS n FROM pragma_page_count(), pragma_page_size()").get().n;
      assert.ok(pageBytes > C.RETENTION_SIZE_CAP_BYTES, "fixture file is really over the cap: " + pageBytes);
      insertSource(db, "s-old", 100, now - 3000);
      insertSource(db, "s-mid", 100, now - 2000);
      insertSource(db, "s-new", 100, now - 1000);
      const result = cleanupProject(db, join(root, "cm-config"));
      assert.ok(result.deletedSources >= 1, "the oldest source is evicted on real file size, deleted " + result.deletedSources);
      const left = db.raw.prepare("SELECT session_id FROM sources").all().map((r) => r.session_id);
      assert.ok(!left.includes("s-old"), "oldest-accessed goes first, left: " + left.join(","));
      closeDb(db);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("(c) after retention deletes most of a store, cleanupProject returns the freed pages to the filesystem", async () => {
    const root = mkdtempSync(join(tmpdir(), "cm-1424-vacuum-"));
    try {
      const project = fakeProject(root, "d".repeat(16));
      const db = await openDb(project);
      const body = "z".repeat(1_000_000);
      for (let i = 0; i < 30; i += 1) insertEvent(db, "old-sess", OLD(), body);
      insertSource(db, "keep", 100, Date.now());
      db.raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      const before = statSync(project.dbPath).size;
      assert.ok(before > 25_000_000, "fixture store grew: " + before);
      cleanupProject(db, join(root, "cm-config"));
      db.raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      const after = statSync(project.dbPath).size;
      assert.equal(eventSessions(db).length, 0, "the old journal rows are gone");
      assert.ok(after < before / 4, "file shrank from " + before + " to " + after);
      closeDb(db);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("(d) the in-process journal registers retention: an old journal row is deleted after a call, on the entry's own time", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "cm-1424-inproc-")));
    const prevHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const configDir = resolveConfigDir(process.env);
      const project = {
        projectKey: "e".repeat(16),
        projectDir: join(configDir, "projects", "e".repeat(16)),
        dbPath: join(configDir, "projects", "e".repeat(16), "context.db"),
        worktree: home,
        containmentRoot: home,
        agent: "pi",
        source: "pi:ctx.cwd",
      };
      const seed = await openDb(project);
      insertEvent(seed, "old-sess", OLD(), "stale journal row");
      closeDb(seed);
      const journal = ownJournal();
      const ctx = { project, sessionId: "s-now", turn: 1, signal: new AbortController().signal, protocolVersion: "" };
      await journal(project, ctx, "ctx_execute", { text: "f2 own call", isError: false, sandboxBytes: 0 });
      let left = -1;
      for (const end = Date.now() + 20_000; Date.now() < end; ) {
        const ro = new DatabaseSync(project.dbPath, { readOnly: true });
        try {
          left = ro.prepare("SELECT COUNT(*) AS n FROM events WHERE session_id = 'old-sess'").get().n;
        } finally {
          ro.close();
        }
        if (left === 0) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(left, 0, "the stale row is retained away after the in-process call");
      await journal.close();
    } finally {
      if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
      rmSync(home, { recursive: true, force: true });
    }
  });
});
