// tests/0026-heal-concurrent-writes.test.mjs
// Area: LC-4 (store lifecycle audit): healLossless snapshots the store with VACUUM INTO, then spends
// seconds in REINDEX + integrity_check before it deletes the live -wal/-shm and renames the copy over
// context.db. Every row another process commits after the snapshot lived only in that WAL, so the swap
// silently discarded it (repro: 87 of 90 committed rows lost over one ~45 s heal). The "sole live owner"
// gate counts server owner files only; hook processes and in-process hosts hold none and write throughout
// any real doctor run.
// The fix (shape: abort on change): healLossless fingerprints the source (PRAGMA data_version on the held
// source handle + stat of context.db and its -wal) before the snapshot and re-checks after the copy is
// built; any foreign commit in between aborts the swap with HealConcurrentWriteError, the original file
// stays in place untouched, and healD8 reports the skip instead of falling into the rename-aside recreate.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as C from "../src/core/contracts/constants.ts";
import { healD8, healLossless, HealConcurrentWriteError } from "../src/core/ops/db-heal.ts";
import { applyMigrations } from "../src/core/store/schema.ts";
import { closeDb, openDb } from "../src/core/store/db.ts";
import { writeOwnerPid } from "../src/core/store/owners.ts";

const CHUNKS = 60000; // enough bulk that VACUUM INTO + REINDEX + integrity_check take seconds, not ms

const WRITER = `
import { DatabaseSync } from "node:sqlite";
import { appendFileSync } from "node:fs";
const [dbPath, log] = process.argv.slice(2);
const db = new DatabaseSync(dbPath, { timeout: 30000 });
const ins = db.prepare("INSERT INTO events(session_id, worktree, agent, kind, tool, turn, created_at, accessed_at) VALUES ('w11', 'w', 'writer', 'cmd', 'w11-marker', 0, 1, 1)");
const tick = () => {
  try { ins.run(); appendFileSync(log, "1\\n"); }
  catch (err) { appendFileSync(log, "E:" + (err instanceof Error ? err.message : String(err)) + "\\n"); }
};
tick();
setInterval(tick, 250);
`;

function seedBulkStore(dir) {
  const dbPath = join(dir, "context.db");
  const db = new DatabaseSync(dbPath, { timeout: 5000 });
  applyMigrations(db, 0);
  db.prepare("INSERT INTO sources(session_id, worktree, agent, kind, label, bytes_total, chunk_count, created_ts, created_at, accessed_ts) VALUES ('s', 'w', 'a', 'content', 'l', 1, 1, 0, 'x', 0)").run();
  const ins = db.prepare("INSERT INTO chunks(rowid, source_id, session_id, worktree, agent, ord, body, title) VALUES (?, 1, 's', 'w', 'a', 0, ?, '')");
  const ev = db.prepare("INSERT INTO events(session_id, worktree, agent, kind, tool, turn, created_at, accessed_at) VALUES ('s', 'w', 'a', 'cmd', 'pre-heal', 0, 1, 1)");
  db.exec("BEGIN");
  for (let i = 1; i <= CHUNKS; i += 1) ins.run(i, "chunk body number " + i + " lorem ipsum dolor sit amet consectetur adipiscing elit");
  ev.run(); ev.run(); ev.run(); // the 3 pre-heal rows of the LC-4 repro
  db.exec("COMMIT");
  db.close();
  return dbPath;
}

function startWriter(t, dir, dbPath) {
  const script = join(dir, "w11-writer.mjs");
  const log = join(dir, "w11-commits.log");
  writeFileSync(script, WRITER);
  const child = spawn(process.execPath, [script, dbPath, log], { stdio: "ignore" });
  t.after(() => child.kill("SIGKILL"));
  return { child, log };
}

function committedCount(log) {
  if (!existsSync(log)) return { ok: 0, errors: [] };
  const lines = readFileSync(log, "utf8").split("\n").filter((l) => l !== "");
  return { ok: lines.filter((l) => l === "1").length, errors: lines.filter((l) => l.startsWith("E:")) };
}

function markerCount(dbPath) {
  const d = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return {
      markers: d.prepare("SELECT count(*) AS n FROM events WHERE tool = 'w11-marker'").get().n,
      preHeal: d.prepare("SELECT count(*) AS n FROM events WHERE tool = 'pre-heal'").get().n,
    };
  } finally { d.close(); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe("LC-4: a heal never discards rows committed by other processes during it", () => {
  test("healLossless aborts the swap when a second process commits during the heal; every committed row survives in the original file", { timeout: 600000 }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "cm-heal-lc4-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = seedBulkStore(dir);
    const { child, log } = startWriter(t, dir, dbPath);
    await sleep(1500); // the writer is live and committing before the heal starts

    let err;
    try { await healLossless(dbPath); } catch (e) { err = e; }
    child.kill("SIGKILL");
    await sleep(300);

    const { ok, errors } = committedCount(log);
    assert.deepEqual(errors, [], "every writer commit succeeded while the heal ran");
    assert.ok(ok >= 3, `writer committed during the heal window (got ${ok})`);
    assert.ok(err instanceof HealConcurrentWriteError, `heal must abort on concurrent writes, got: ${err === undefined ? "no error (swap went through)" : String(err)}`);
    assert.equal(existsSync(dbPath + C.HEAL_TMP_SUFFIX), false, "the built copy is removed, never swapped in");
    const after = markerCount(dbPath);
    assert.equal(after.preHeal, 3, "pre-heal rows intact");
    // The kill can land between a commit and its log line, so the file may hold one unlogged marker;
    // what LC-4 forbids is the other direction: a logged commit missing from the file.
    assert.ok(after.markers >= ok, `every committed row survives: file has ${after.markers}, writer logged ${ok}`);
    assert.ok(after.markers - ok <= 1, `at most the one in-flight commit is unlogged: file ${after.markers}, logged ${ok}`);
  });

  test("control: a quiet store still heals losslessly", { timeout: 600000 }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "cm-heal-lc4-quiet-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = seedBulkStore(dir);
    await healLossless(dbPath); // must not throw: no foreign writer, no false abort
    const after = markerCount(dbPath);
    assert.equal(after.preHeal, 3);
    assert.equal(after.markers, 0);
    const d = new DatabaseSync(dbPath, { readOnly: true });
    try { assert.deepEqual(d.prepare(C.PRAGMA_INTEGRITY_CHECK).all().map((r) => r.integrity_check), [C.INTEGRITY_OK]); } finally { d.close(); }
  });

  test("healD8 reports the skip and does NOT rename-aside when the heal aborts on concurrent writes", { timeout: 600000 }, async (t) => {
    const configDir = mkdtempSync(join(tmpdir(), "cm-heal-lc4-d8-"));
    t.after(() => rmSync(configDir, { recursive: true, force: true }));
    const projectKey = "healproj00000000";
    const projectDir = join(configDir, "projects", projectKey);
    const p = { projectKey, projectDir, dbPath: join(projectDir, "context.db"), worktree: configDir, containmentRoot: configDir, agent: "claude-code", source: "spawn-cwd" };
    const db = await openDb(p);
    db.raw.exec("CREATE TABLE heal_rows(n INTEGER, s TEXT); CREATE INDEX heal_rows_s ON heal_rows(s);");
    const ins = db.raw.prepare("INSERT INTO heal_rows VALUES (?, ?)");
    for (let i = 1; i <= 400; i += 1) ins.run(i, "row" + String(i).padStart(4, "0"));
    // Bulk in the real chunks table so the heal window is wide enough for the writer to land commits.
    db.raw.prepare("INSERT INTO sources(session_id, worktree, agent, kind, label, bytes_total, chunk_count, created_ts, created_at, accessed_ts) VALUES ('s', 'w', 'a', 'content', 'l', 1, 1, 0, 'x', 0)").run();
    const ch = db.raw.prepare("INSERT INTO chunks(rowid, source_id, session_id, worktree, agent, ord, body, title) VALUES (?, 1, 's', 'w', 'a', 0, ?, '')");
    db.raw.exec("BEGIN");
    for (let i = 1; i <= CHUNKS; i += 1) ch.run(i, "chunk body number " + i + " lorem ipsum dolor sit amet consectetur adipiscing elit");
    db.raw.exec("COMMIT");
    closeDb(db);
    // Break the heal_rows index (last copy of the text lives in the index page), as in the 0010 D8 tests.
    const b = readFileSync(p.dbPath);
    const at = b.lastIndexOf(Buffer.from("row0399"));
    assert.ok(at > 0);
    b[at + 3] = 0x78;
    writeFileSync(p.dbPath, b);
    writeOwnerPid(configDir, projectKey, "srv-me");

    const { child, log } = startWriter(t, configDir, p.dbPath);
    await sleep(1500);
    const FAILED_ROW = Object.freeze({ id: "D8", label: "context.db", status: "FAIL", detail: C.D8_INTEGRITY_DETAIL, fixCommand: C.D8_INTEGRITY_FIX });
    const row = await healD8({ project: p, configDir, serverId: "srv-me", row: FAILED_ROW });
    child.kill("SIGKILL");
    await sleep(300);

    const { ok, errors } = committedCount(log);
    assert.deepEqual(errors, [], "every writer commit succeeded while the heal ran");
    assert.ok(ok >= 3, `writer committed during the heal window (got ${ok})`);
    assert.equal(row.status, "FAIL");
    assert.equal(row.detail, C.D8_HEAL_SKIPPED_CONCURRENT_DETAIL, "the row reports the skip, not a heal and not a recreate");
    assert.ok(!readdirSync(projectDir).some((n) => n.endsWith(C.HEAL_BACKUP_SUFFIX)), "nothing was renamed aside");
    assert.equal(existsSync(p.dbPath + C.HEAL_TMP_SUFFIX), false);
    const d = new DatabaseSync(p.dbPath, { readOnly: true });
    try {
      const markers = d.prepare("SELECT count(*) AS n FROM events WHERE tool = 'w11-marker'").get().n;
      assert.ok(markers >= ok && markers - ok <= 1, `every committed row survives: file has ${markers}, writer logged ${ok}`);
      assert.equal(d.prepare("SELECT count(*) AS n FROM heal_rows").get().n, 400, "the original store is untouched");
    } finally { d.close(); }
  });
});
