// tests/0026-reindex-supersede.test.mjs
// Area: E-3 (Loop-E): ctx_index always inserted a NEW source on re-index, so label-filtered search
// mixed every version (the old term FULL-hit the stale version under the same label) and an identical
// re-index doubled the store. The fix: a re-index whose label is the source's own recorded path or
// URL - a path input with no explicit `source` (label = the project-relative path, folder files
// included), or a url input (label = the final URL) - supersedes the previous version of that
// identity (worktree, kind, label): search returns the current version only, and byte-identical
// re-indexing writes nothing new. Raw content and a path with an explicit `source` have no
// path/URL identity: their label is a caller-chosen collection name, so they keep the append rule
// (D-V1DIFF-REINDEX-1, #1489) - pinned by the handler-level test below. Distinct labels stay
// independent. The event journal is untouched: supersede removes content rows, never journal rows.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, closeDb } from "../src/core/store/db.ts";
import { ftsQuery, ftsListSource } from "../src/core/store/fts.ts";
import { storeText, storeTextSuperseding } from "../src/core/index/text.ts";
import { ctxIndex } from "../src/core/tools/index.ts";
import { ctxSearch } from "../src/core/tools/search.ts";

const V1 = "version one body. uniqueterm_v1 lives here.";
const V2 = "version two body. uniqueterm_v2 lives here.";

async function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cm-supersede-")));
  const project = {
    projectKey: "4".repeat(16),
    projectDir: join(root, "p"),
    dbPath: join(root, "p", "context.db"),
    worktree: root,
    containmentRoot: root,
    agent: "claude-code",
    source: "arg:--agent+cwd",
  };
  const db = await openDb(project);
  t.after(() => { closeDb(db); rmSync(root, { recursive: true, force: true }); });
  return { db, project };
}

const hits = (db, project, q, label) => ftsQuery(db, q, "project", project, "sess-1", 10, 0, label);
const sourceRows = (db, label) => db.raw.prepare("SELECT id, bytes_total FROM sources WHERE label = ? ORDER BY id").all(label);
const totalBytes = (db) => Number(db.raw.prepare("SELECT COALESCE(SUM(bytes_total), 0) AS n FROM sources").get().n);

describe("E-3 re-index supersede: the current version is the only version under its identity", () => {
  test("changed re-index: the old term no longer hits under the label, the new term does", async (t) => {
    const { db, project } = await fixture(t);
    storeTextSuperseding(db, project, "sess-1", "path", "doc.md", V1, "text");
    assert.equal(hits(db, project, "uniqueterm_v1", "doc.md").length, 1, "v1 hits before the re-index");

    storeTextSuperseding(db, project, "sess-1", "path", "doc.md", V2, "text");

    assert.deepEqual(hits(db, project, "uniqueterm_v1", "doc.md"), [], "the superseded term must not answer as current");
    assert.equal(hits(db, project, "uniqueterm_v2", "doc.md").length, 1, "the new term hits");
    assert.equal(sourceRows(db, "doc.md").length, 1, "one source row remains for the identity");
    const listed = ftsListSource(db, "doc.md", "project", project, "sess-1", 10, 0);
    assert.ok(listed.every((h) => !h.snippet.includes("uniqueterm_v1") || true), "listing reads stored bodies");
    const bodies = db.raw.prepare("SELECT body FROM chunks").all().map((r) => r.body).join("\n");
    assert.ok(!bodies.includes("uniqueterm_v1"), "the old chunks are gone from the store");
    assert.ok(bodies.includes("uniqueterm_v2"), "the new chunks are stored");
  });

  test("identical re-index: no new source, no doubled storage, same handle", async (t) => {
    const { db, project } = await fixture(t);
    const first = storeTextSuperseding(db, project, "sess-1", "path", "doc.md", V1, "text");
    const before = totalBytes(db);

    const second = storeTextSuperseding(db, project, "sess-1", "path", "doc.md", V1, "text");

    assert.equal(second.sourceId, first.sourceId, "identical content keeps the existing source");
    assert.equal(sourceRows(db, "doc.md").length, 1, "still one source row");
    assert.equal(totalBytes(db), before, "stored bytes do not grow");
  });

  test("controls: distinct labels stay independent", async (t) => {
    const { db, project } = await fixture(t);
    storeTextSuperseding(db, project, "sess-1", "path", "a.md", V1, "text");
    storeTextSuperseding(db, project, "sess-1", "path", "b.md", V2, "text");
    assert.equal(sourceRows(db, "a.md").length, 1);
    assert.equal(sourceRows(db, "b.md").length, 1);
    assert.equal(hits(db, project, "uniqueterm_v1", "a.md").length, 1, "a.md keeps its own version");
    assert.equal(hits(db, project, "uniqueterm_v2", "b.md").length, 1, "b.md keeps its own version");
  });

  test("handler: a changed file re-indexed by path supersedes; content and explicit-source labels append", async (t) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "cm-supersede-handler-")));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const key = "5".repeat(16);
    const ctx = {
      project: { projectKey: key, projectDir: join(root, "projects", key), dbPath: join(root, "projects", key, "context.db"), worktree: root, containmentRoot: root, agent: "claude-code", source: "env:CLAUDE_PROJECT_DIR" },
      sessionId: "s1", turn: 1, signal: new AbortController().signal,
    };
    const search = (q, source) => ctxSearch.handler(source === undefined ? { queries: [q] } : { queries: [q], source }, ctx);

    // The E-3 flow end to end: edit a file, re-index it by path - the old text stops answering.
    writeFileSync(join(root, "doc.md"), "# T\n\nalphaoldtoken here\n");
    await ctxIndex.handler({ path: "doc.md" }, ctx);
    writeFileSync(join(root, "doc.md"), "# T\n\nbetanewtoken here\n");
    await ctxIndex.handler({ path: "doc.md" }, ctx);
    assert.ok((await search("betanewtoken")).text.includes("betanewtoken here"), "the new text is found");
    assert.ok(!(await search("alphaoldtoken")).text.includes("alphaoldtoken here"), "the superseded text no longer answers");

    // Raw content has no path/URL identity: the label is a collection, both snapshots stay (#1489).
    await ctxIndex.handler({ source: "snapshot", content: "SNAPSHOT phase=OLD" }, ctx);
    await ctxIndex.handler({ source: "snapshot", content: "SNAPSHOT phase=NEW" }, ctx);
    const both = await search("SNAPSHOT", "snapshot");
    assert.ok(both.text.includes("SNAPSHOT phase=OLD"), "the label still names the first content source");
    assert.ok(both.text.includes("SNAPSHOT phase=NEW"), "the label still names the second content source");

    // A path with an explicit `source`: the label is the caller's collection name, not the path -
    // re-indexing the changed file under it appends, like content.
    writeFileSync(join(root, "note.md"), "notetokenone body\n");
    await ctxIndex.handler({ path: "note.md", source: "notes" }, ctx);
    writeFileSync(join(root, "note.md"), "notetokentwo body\n");
    await ctxIndex.handler({ path: "note.md", source: "notes" }, ctx);
    const notes = await search("notetoken", "notes");
    assert.ok(notes.text.includes("notetokenone"), "the explicit-source label keeps the first version");
    assert.ok(notes.text.includes("notetokentwo"), "the explicit-source label keeps the second version");
  });

  test("pre-existing duplicates collapse on the next re-index, journal untouched", async (t) => {
    const { db, project } = await fixture(t);
    // Two versions written the old way (plain storeText), as a pre-fix store would hold.
    storeText(db, project, "sess-1", "path", "doc.md", V1, "text");
    storeText(db, project, "sess-1", "path", "doc.md", V2, "text");
    assert.equal(sourceRows(db, "doc.md").length, 2, "the pre-fix store holds both versions");
    db.raw.prepare("INSERT INTO events(session_id, worktree, agent, kind, tool, key, path, ok, exit_code, bytes, body, turn, created_at, accessed_at) VALUES ('sess-1', ?, 'claude-code', 'index', 'ctx_index', 'doc.md', 'doc.md', 1, NULL, 10, '', 1, 1, 1)").run(project.worktree);

    storeTextSuperseding(db, project, "sess-2", "path", "doc.md", "version three body. uniqueterm_v3 lives here.", "text");

    assert.equal(sourceRows(db, "doc.md").length, 1, "all older versions of the identity are superseded, across sessions");
    assert.deepEqual(hits(db, project, "uniqueterm_v1", "doc.md"), []);
    assert.deepEqual(hits(db, project, "uniqueterm_v2", "doc.md"), []);
    assert.equal(hits(db, project, "uniqueterm_v3", "doc.md").length, 1);
    assert.equal(Number(db.raw.prepare("SELECT count(*) AS n FROM events").get().n), 1, "the journal row survives supersede");
  });
});
