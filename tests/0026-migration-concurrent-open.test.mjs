// tests/0026-migration-concurrent-open.test.mjs
// Area: LC-3 (store lifecycle audit): concurrent plain opens of a pre-migration store.
// applyMigrations used the user_version read BEFORE BEGIN IMMEDIATE and never re-read it
// inside the transaction, so two processes opening the same older store at once (the
// post-upgrade moment: server + doctor + in-process hosts) both ran the same steps; the
// loser re-ran non-idempotent steps (V7 ALTER TABLE ADD COLUMN) on the migrated schema
// and failed with a raw "duplicate column name: unit_lo". The deferred build worker
// already re-reads user_version under its lock; the plain-open path must too.
// This test: N child processes open one v6 store simultaneously; every opener must
// succeed and the schema must land exactly once.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { DDL, DDL_V2, DDL_V3, DDL_V4, DDL_V5, DDL_V6, SCHEMA_VERSION } from "../src/core/store/schema.ts";

const REPO = join(import.meta.dirname, "..");
const OPENERS = 4;

describe("LC-3: concurrent opens of a pre-migration store", () => {
  test("every opener succeeds and the schema lands once", { timeout: 300000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-migration-race-"));
    try {
      const dbPath = join(dir, "context.db");
      // A v6 store, seeded heavy enough that V7 (per-source span UPDATE over
      // line_units) holds the winner's write lock long enough for the other
      // openers to read version 6 and queue on BEGIN IMMEDIATE.
      const seed = new DatabaseSync(dbPath, { timeout: 5000 });
      for (const sql of [DDL, DDL_V2, DDL_V3, DDL_V4, DDL_V5, DDL_V6]) seed.exec(sql);
      seed.exec("PRAGMA user_version = 6");
      const src = seed.prepare("INSERT INTO sources(session_id, worktree, agent, kind, label, bytes_total, chunk_count, created_ts, created_at, accessed_ts) VALUES ('s','w','a','content','l',1,1,0,'x',0)");
      const unit = seed.prepare("INSERT INTO line_units(body, source_id, session_id, ord) VALUES ('some line body', ?, 's', 0)");
      seed.exec("BEGIN");
      for (let i = 0; i < 2000; i++) src.run();
      for (let i = 1; i <= 2000; i++) for (let j = 0; j < 30; j++) unit.run(i);
      seed.exec("COMMIT");
      seed.close();

      // Child opener: plain open + applyMigrations from the version it read, the
      // openWritable path in miniature. Prints OK/FAILED, never throws past main.
      const childPath = join(dir, "opener.mjs");
      writeFileSync(childPath, `
import { DatabaseSync } from "node:sqlite";
import { applyMigrations } from ${JSON.stringify(pathToFileURL(join(REPO, "src/core/store/schema.ts")).href)};
const db = new DatabaseSync(process.argv[2], { timeout: 5000 });
try {
  const v = db.prepare("PRAGMA user_version").get().user_version;
  applyMigrations(db, v);
  console.log("OK " + v + " -> " + db.prepare("PRAGMA user_version").get().user_version);
} catch (err) {
  console.log("FAILED: " + (err instanceof Error ? err.message : String(err)));
} finally {
  db.close();
}
`);
      const open = () => new Promise((resolve) => {
        const p = spawn(process.execPath, [childPath, dbPath], { stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        p.stdout.on("data", (d) => (out += d));
        p.stderr.on("data", (d) => (out += d));
        p.on("exit", () => resolve(out.trim()));
      });
      const results = await Promise.all(Array.from({ length: OPENERS }, open));
      for (const r of results) assert.ok(r.startsWith("OK"), `opener failed: ${r} (all: ${results.join(" | ")})`);

      const check = new DatabaseSync(dbPath, { readOnly: true });
      try {
        assert.equal(check.prepare("PRAGMA user_version").get().user_version, SCHEMA_VERSION);
        const cols = check.prepare("PRAGMA table_info(sources)").all().map((c) => c.name);
        assert.equal(cols.filter((n) => n === "unit_lo").length, 1, cols.join(","));
        assert.equal(cols.filter((n) => n === "unit_hi").length, 1, cols.join(","));
        assert.equal(check.prepare("SELECT count(*) AS n FROM sources").get().n, 2000);
      } finally {
        check.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
