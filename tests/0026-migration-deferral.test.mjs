// tests/0026-migration-deferral.test.mjs
// Area: LF-S5 (Loop-F upgrade-path audit): the D-1457 deferral flags only steps 10/11 as
// indexesRows, but step 3 (DDL_V3) rebuilds the chunks FTS5 table over every row and step 4
// (DDL_V4) copies every chunk into the trigram table. Neither was flagged, so an open inside
// a hook or a ctx_* call (applyMigrations inCall, which db.ts also passes for inHook opens)
// ran both rebuilds synchronously: measured 6,720 ms in-call on a schema-v2 store with
// 20,000 chunk rows - inside a host hook budget of ~5 s, and re-paid on every open until a
// plain open happened to run first. The fix flags steps 3/4 indexesRows too, so the existing
// machinery (targetVersion, markPending, buildAfterReply) defers them exactly like 10/11,
// while a plain open still runs every step in place.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DDL, DDL_V2, DDL_V3, SCHEMA_VERSION, applyMigrations } from "../src/core/store/schema.ts";
import { closeDb, openDb } from "../src/core/store/db.ts";
import { buildAfterReply } from "../src/core/store/deferred.ts";
import { DB_TIMEOUT_MS, DEFERRED_STEP_DELAY_MS } from "../src/core/contracts/constants.ts";

const version = (db) => db.prepare("PRAGMA user_version").get().user_version;
const hasTable = (db, name) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
const chunkCols = (db) => db.prepare("SELECT name FROM pragma_table_info('chunks')").all().map((r) => r.name);

// A schema-v2 store as a pre-v3 build left it: v1 DDL + the v2 cost index, one source and
// `rows` chunk rows in the v1 chunks shape (no title column, no trigram table).
function seedV2(db, rows) {
  db.exec(DDL);
  db.exec(DDL_V2);
  db.exec("PRAGMA user_version = 2");
  db.prepare("INSERT INTO sources(id, session_id, worktree, agent, kind, label, bytes_total, chunk_count, created_ts, created_at, accessed_ts) VALUES (1, 's-w15', '/w', 'claude-code', 'content', 'w15', 1, ?, 1, '2026-01-01', 1)").run(rows);
  db.exec(`INSERT INTO chunks(source_id, session_id, worktree, agent, ord, body)
    WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ${rows})
    SELECT 1, 's-w15', '/w', 'claude-code', x, 'w15 chunk body ' || x FROM c`);
}

describe("LF-S5: the FTS rebuild steps (3, 4) defer for in-call/hook opens like the index steps (10, 11)", () => {
  test("a hook-semantics open of a v2 store with 20k chunk rows defers both rebuilds and answers inside a sane budget", () => {
    const db = new DatabaseSync(":memory:");
    try {
      seedV2(db, 20000);
      const t0 = performance.now();
      applyMigrations(db, 2, { inCall: true }); // db.ts passes inCall semantics for inHook opens too
      const ms = performance.now() - t0;
      assert.equal(version(db), 2, "the open stopped before step 3: the rebuild is pending, not run inside the hook");
      assert.ok(!chunkCols(db).includes("title"), "the chunks table keeps its v2 shape inside the call");
      assert.equal(hasTable(db, "chunks_tri"), false, "no trigram table built inside the call");
      assert.ok(ms < 3000, `the open took ${Math.round(ms)} ms: a hook budget is ~5 s and the base code paid ~6.7 s here`);
      assert.equal(db.isTransaction, false, "no transaction was opened for the deferred steps");
    } finally {
      db.close();
    }
  });

  test("an in-call open from v3 defers the trigram copy (step 4); a plain open from v3 runs it", () => {
    const inCallDb = new DatabaseSync(":memory:");
    const plainDb = new DatabaseSync(":memory:");
    try {
      for (const db of [inCallDb, plainDb]) {
        db.exec(DDL);
        db.exec(DDL_V2);
        db.prepare("INSERT INTO sources(id, session_id, worktree, agent, kind, label, bytes_total, chunk_count, created_ts, created_at, accessed_ts) VALUES (1, 's-w15', '/w', 'claude-code', 'content', 'w15', 1, 3, 1, '2026-01-01', 1)").run();
        db.exec("INSERT INTO chunks(source_id, session_id, worktree, agent, ord, body) SELECT 1, 's-w15', '/w', 'claude-code', x, 'w15 body ' || x FROM (SELECT 1 AS x UNION ALL SELECT 2 UNION ALL SELECT 3)");
        db.exec(DDL_V3);
        db.exec("PRAGMA user_version = 3");
      }
      applyMigrations(inCallDb, 3, { inCall: true });
      assert.equal(version(inCallDb), 3, "step 4 is pending after an in-call open from v3");
      assert.equal(hasTable(inCallDb, "chunks_tri"), false);
      applyMigrations(plainDb, 3);
      assert.equal(version(plainDb), SCHEMA_VERSION, "a plain open runs every remaining step");
      assert.equal(hasTable(plainDb, "chunks_tri"), true);
    } finally {
      inCallDb.close();
      plainDb.close();
    }
  });

  test("a plain open of a v2 store still runs every step in place and keeps every chunk row", () => {
    const db = new DatabaseSync(":memory:");
    try {
      seedV2(db, 500);
      applyMigrations(db, 2);
      assert.equal(version(db), SCHEMA_VERSION);
      assert.ok(chunkCols(db).includes("title"), "step 3 rebuilt chunks with the title column");
      assert.equal(hasTable(db, "chunks_tri"), true, "step 4 built the trigram table");
      assert.equal(db.prepare("SELECT count(*) AS n FROM chunks").get().n, 500, "every chunk row was copied");
      assert.equal(db.prepare("SELECT body FROM chunks WHERE rowid = 42").get().body, "w15 chunk body 42");
      assert.equal(db.prepare("SELECT count(*) AS n FROM chunks_tri").get().n, 500, "every chunk reached the trigram table");
    } finally {
      db.close();
    }
  });

  test("the after-reply build completes the steps an in-call openDb left pending on a v2 store", { timeout: 60000 }, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "cm-w15-")));
    const project = {
      projectKey: "c".repeat(16),
      projectDir: join(root, "projects", "c".repeat(16)),
      dbPath: join(root, "projects", "c".repeat(16), "context.db"),
      worktree: root,
      containmentRoot: root,
      agent: "claude-code",
      source: "env:CLAUDE_PROJECT_DIR",
    };
    try {
      mkdirSync(project.projectDir, { recursive: true });
      const seed = new DatabaseSync(project.dbPath);
      try {
        seedV2(seed, 2000);
      } finally {
        seed.close();
      }
      const db = await openDb(project, { inCall: true });
      assert.equal(version(db.raw), 2, "the in-call open left the store at v2 and registered it pending");
      closeDb(db);
      let failure;
      buildAfterReply(project.dbPath, (err) => { failure = err; });
      const deadline = Date.now() + DEFERRED_STEP_DELAY_MS + 4 * DB_TIMEOUT_MS;
      let at = 0;
      while (Date.now() < deadline) {
        // timeout: the seed store is not in WAL mode yet (no step ran on it), so a poll
        // during the build's transaction waits out the write lock instead of throwing.
        const ro = new DatabaseSync(project.dbPath, { readOnly: true, timeout: DB_TIMEOUT_MS });
        try {
          at = version(ro);
        } finally {
          ro.close();
        }
        if (at === SCHEMA_VERSION) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(failure, undefined, failure ? String(failure) : undefined);
      assert.equal(at, SCHEMA_VERSION, "the deferred build ran steps 3-11 after the reply");
      const done = new DatabaseSync(project.dbPath, { readOnly: true });
      try {
        assert.equal(done.prepare("SELECT count(*) AS n FROM chunks").get().n, 2000, "every chunk row survived the deferred rebuild");
        assert.equal(hasTable(done, "chunks_tri"), true);
      } finally {
        done.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });
});
