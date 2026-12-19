// tests/0025-journal-timeout.test.mjs
// Area: C-03 (draft 07): the MCP dispatch returns a tool reply only after its journal row settles
// (src/entries/server.ts journal()), and the journal writer's append has no timeout: a writer thread
// that stalls without exiting (disk stall, wedged checkpoint) leaves the append pending forever, and
// a store write-lock stall rejects after the SQLite busy timeout and turns a good reply into an error.
// The fix bounds the wait at JOURNAL_TIMEOUT_MS: on timeout the reply goes out with the
// JOURNAL_SKIPPED_LINE note (the ctx_doctor pattern, D-ORPHAN-WAL-1) for every tool; the write itself
// is not cancelled, only the wait ends.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, realpathSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as C from "../src/core/contracts/constants.ts";
import { spawnBundle } from "../e2e/harness/mcp-client.mjs";

const REPO = join(import.meta.dirname, "..");
const SKIPPED = "Journal row for this call skipped:";
// A wedge that outlasts any patience bound in this file: the writer thread stays inside the events
// insert (the G2 repro trigger; the stall cause is synthetic, the writer and insert path are shipped).
const STALL_TRIGGER = `CREATE TRIGGER f7_stall AFTER INSERT ON events BEGIN
  SELECT count(*) FROM (WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < 20000000000) SELECT x FROM c);
END;`;

describe("C-03 journal timeout: a stalled journal never holds or fails a tool reply", () => {
  let root;
  let bundleDir;

  before(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "cm-journal-timeout-")));
    bundleDir = join(root, "bundle");
    const r = spawnSync(process.execPath, [join(REPO, "build", "build.mjs"), "--out", bundleDir], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  });

  after(() => {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    } catch (err) {
      if (process.platform !== "win32" || err.code !== "EPERM") throw err;
    }
  });

  // A fresh HOME + git project, seeded by one ordinary ctx_index call, so the project store exists and
  // its journal writer path is warm. Returns the store path and a helper to start a server on it.
  async function seedProject(name) {
    const home = join(root, name);
    const work = join(home, "repo");
    mkdirSync(work, { recursive: true });
    execFileSync("git", ["init", "-q", work]);
    const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH ?? "" };
    const client = spawnBundle(join(bundleDir, "server.mjs"), env, ["--agent", "opencode"], { cwd: work });
    await client.request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "f7-seed", version: "0" } });
    const r = await client.request("tools/call", { name: "ctx_index", arguments: { content: "F7_SEED_CANARY", source: "f7" } });
    assert.notEqual(r.isError, true, r.content[0].text);
    await client.close();
    const projects = join(home, ".context-mode", "projects");
    const keys = readdirSync(projects);
    assert.equal(keys.length, 1, keys.join(","));
    const dbPath = join(projects, keys[0], "context.db");
    assert.ok(existsSync(dbPath), dbPath);
    return { home, work, env, dbPath };
  }

  const serverOn = (env, work) => spawnBundle(join(bundleDir, "server.mjs"), env, ["--agent", "opencode"], { cwd: work });
  const init = (client) => client.request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "f7", version: "0" } });

  // A request raced against a patience bound: resolves { settled: false } instead of hanging the file.
  async function callWithPatience(client, name, args, patienceMs) {
    const t0 = Date.now();
    const outcome = await Promise.race([
      client.request("tools/call", { name, arguments: args }).then((r) => ({ settled: true, r })),
      new Promise((res) => setTimeout(() => res({ settled: false }), patienceMs)),
    ]);
    return { ...outcome, ms: Date.now() - t0 };
  }

  test("the bound exists and sits below the store busy timeout", () => {
    assert.equal(typeof C.JOURNAL_TIMEOUT_MS, "number");
    assert.ok(C.JOURNAL_TIMEOUT_MS > 0, "positive");
    assert.ok(C.JOURNAL_TIMEOUT_MS < C.DB_TIMEOUT_MS, "a lock stall is cut by the journal bound, not by the busy rejection");
  });

  test("happy path unchanged: a normal call is journaled and carries no skipped line", { timeout: 60000 }, async (t) => {
    const s = await seedProject("happy");
    const db = new DatabaseSync(s.dbPath, { readOnly: true });
    try {
      const row = db.prepare("SELECT count(*) AS n FROM events WHERE tool = 'ctx_index'").get();
      assert.equal(row.n, 1, "the seed call's journal row was written");
    } finally {
      db.close();
    }
    const client = serverOn(s.env, s.work);
    t.after(() => client.kill());
    await init(client);
    const r = await client.request("tools/call", { name: "ctx_stats", arguments: {} });
    assert.notEqual(r.isError, true, r.content[0].text);
    assert.ok(!r.content[0].text.includes(SKIPPED), r.content[0].text);
    await client.close();
  });

  test("wedged writer thread: the reply returns inside the bound with the skipped line", { timeout: 90000 }, async (t) => {
    const s = await seedProject("wedged");
    const db = new DatabaseSync(s.dbPath);
    try {
      db.exec(STALL_TRIGGER);
    } finally {
      db.close();
    }
    const client = serverOn(s.env, s.work);
    t.after(() => client.kill());
    await init(client);
    const patience = C.JOURNAL_TIMEOUT_MS + 15000;
    const { settled, r, ms } = await callWithPatience(client, "ctx_stats", {}, patience);
    assert.ok(settled, `no reply within ${patience} ms: the journal append held the call (ms=${ms})`);
    assert.notEqual(r.isError, true, r.content[0].text);
    assert.ok(r.content[0].text.includes(SKIPPED), r.content[0].text);
    assert.ok(ms < patience, `reply took ${ms} ms`);
    client.kill(); // drops the wedged writer thread with the server process
    const db2 = new DatabaseSync(s.dbPath, { timeout: 15000 }); // busy-wait: the killed server's write lock clears asynchronously
    try {
      db2.exec("DROP TRIGGER IF EXISTS f7_stall");
    } finally {
      db2.close();
    }
  });

  test("store write-lock stall: the reply returns inside the bound, not as the busy error", { timeout: 90000 }, async (t) => {
    const s = await seedProject("locked");
    const ext = new DatabaseSync(s.dbPath, { timeout: C.DB_TIMEOUT_MS });
    t.after(() => { if (ext.isOpen) ext.close(); });
    ext.exec("BEGIN IMMEDIATE"); // a hook or build holding the write lock past the busy timeout
    const client = serverOn(s.env, s.work);
    t.after(() => client.kill());
    await init(client);
    const patience = C.DB_TIMEOUT_MS + 15000;
    const { settled, r, ms } = await callWithPatience(client, "ctx_stats", {}, patience);
    assert.ok(settled, `no reply within ${patience} ms (ms=${ms})`);
    assert.notEqual(r.isError, true, r.content[0].text);
    assert.ok(r.content[0].text.includes(SKIPPED), r.content[0].text);
    assert.ok(ms < C.DB_TIMEOUT_MS, `reply took ${ms} ms: the busy rejection, not the journal bound, answered`);
    ext.exec("ROLLBACK");
    ext.close();
    await client.close();
  });
});
