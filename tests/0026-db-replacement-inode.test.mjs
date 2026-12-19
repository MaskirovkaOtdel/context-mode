// tests/0026-db-replacement-inode.test.mjs
// Area: LC-1 + LC-5 (Loop-C store lifecycle): a store file replaced under a live process - the
// ctx_doctor lossless heal renames a new file over context.db - must not strand cached journal
// connections on the unlinked old inode. hookDb already guards this (#1516: re-open when the
// file's inode no longer matches the cached handle's, "so a row never lands in a removed file");
// the MCP server's journal writer thread (LC-1) and the in-process ownJournal (LC-5) cache a
// connection per path with no such check, so every post-heal append resolves with a valid seq
// while landing in the removed file - the journal silently stops persisting until restart.
// The writer scenarios run in a child process: the writer thread has no close API (it dies with
// its process, as in the server), so the child exits explicitly when its checks are done.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { applyMigrations } from "../src/core/store/schema.ts";
import { healLossless } from "../src/core/ops/db-heal.ts";
import { ownJournal } from "../src/core/journal/own-call.ts";

const REPO = join(import.meta.dirname, "..");
const src = (rel) => pathToFileURL(join(REPO, "src", rel)).href;

function freshStore() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "cm-inode-")));
  const dbPath = join(dir, "context.db");
  const raw = new DatabaseSync(dbPath, { timeout: 5000 });
  applyMigrations(raw, 0);
  raw.close();
  return { dir, dbPath };
}

function toolsIn(dbPath) {
  const check = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return check.prepare("SELECT tool FROM events ORDER BY seq").all().map((r) => r.tool);
  } finally {
    check.close();
  }
}

// One child for both writer scenarios; prints one JSON line per scenario.
const WRITER_CHILD = `
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { applyMigrations } from ${JSON.stringify(src("core/store/schema.ts"))};
import { healLossless } from ${JSON.stringify(src("core/ops/db-heal.ts"))};
import { journalWriter } from ${JSON.stringify(src("core/journal/writer.ts"))};
const row = (dir, tool) => ({
  session_id: "s1", worktree: dir, agent: "claude-code", kind: "cmd", tool, key: null, path: null,
  ok: 1, exit_code: null, bytes: 0, body: "x", turn: 1, sandbox_bytes: 0, returned_bytes: 1,
  subagent: null, call_id: null,
});
function freshStore() {
  const dir = mkdtempSync(join(tmpdir(), "cm-inode-child-"));
  const dbPath = join(dir, "context.db");
  const raw = new DatabaseSync(dbPath, { timeout: 5000 });
  applyMigrations(raw, 0);
  raw.close();
  return { dir, dbPath };
}
function toolsIn(dbPath) {
  const check = new DatabaseSync(dbPath, { readOnly: true });
  try { return check.prepare("SELECT tool FROM events ORDER BY seq").all().map((r) => r.tool); }
  finally { check.close(); }
}
{
  const { dir, dbPath } = freshStore();
  const writer = journalWriter();
  writer.start();
  writer.open(dbPath);
  const seq1 = await writer.append(dbPath, row(dir, "before-heal"));
  await healLossless(dbPath);
  const seq2 = await writer.append(dbPath, row(dir, "after-heal"));
  console.log(JSON.stringify({ scenario: "heal", seq1, seq2, tools: toolsIn(dbPath) }));
  rmSync(dir, { recursive: true, force: true });
}
{
  const { dir, dbPath } = freshStore();
  const writer = journalWriter();
  writer.start();
  await writer.append(dbPath, row(dir, "before-remove"));
  rmSync(dbPath, { force: true });
  rmSync(dbPath + "-wal", { force: true });
  rmSync(dbPath + "-shm", { force: true });
  let outcome = "resolved";
  try { await writer.append(dbPath, row(dir, "after-remove")); }
  catch (err) { outcome = err?.code ?? (err instanceof Error ? err.message : String(err)); }
  console.log(JSON.stringify({ scenario: "remove", outcome }));
  rmSync(dir, { recursive: true, force: true });
}
process.exit(0);
`;

describe("DB replacement inode guards: journal connections follow the file at the path", () => {
  test("LC-1: writer thread appends land in the current file after a heal; a removed store stays DB_GONE", { timeout: 120000 }, async (t) => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "cm-inode-run-")));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const child = join(dir, "writer-child.mjs");
    writeFileSync(child, WRITER_CHILD);
    const r = spawnSync(process.execPath, [child], { encoding: "utf8", timeout: 110000 });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    const lines = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
    const heal = lines.find((l) => l.scenario === "heal");
    const remove = lines.find((l) => l.scenario === "remove");
    assert.ok(heal.seq1 >= 1 && heal.seq2 >= 1, JSON.stringify(heal));
    assert.deepEqual(heal.tools, ["before-heal", "after-heal"]);
    assert.match(remove.outcome, /DB_GONE/);
  });

  test("LC-5: ownJournal appends land in the healed file, not the removed one", { timeout: 60000 }, async (t) => {
    const { dir, dbPath } = freshStore();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const project = { projectKey: "k", projectDir: dir, dbPath, worktree: dir, containmentRoot: dir, agent: "opencode", source: "arg:--agent+cwd" };
    const ctx = { project, sessionId: "s1", turn: 1, signal: new AbortController().signal, protocolVersion: "" };
    const reply = { text: "r", isError: false, sandboxBytes: 0 };
    const journal = ownJournal();
    await journal(project, ctx, "ctx_stats", reply);
    await healLossless(dbPath);
    await journal(project, ctx, "ctx_stats", reply);
    await journal.close();
    assert.equal(toolsIn(dbPath).length, 2, "both own-journal rows are in the current file");
  });
});
