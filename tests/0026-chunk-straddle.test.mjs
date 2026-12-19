// E-4: a token straddling the MAX_CHUNK_BYTES cut of a single over-cap block existed whole in
// NO chunk (porter holds the two halves, trigram MATCH needs every trigram in one row), so its
// full spelling was unfindable; short straddles were silently rescued by the typo corrector and
// flagged full=1. The chunker now backs a cut off to the straddling token's start when the whole
// token fits one chunk (D-E4-CHUNK-1 in src/core/index/chunk.ts); a token longer than the cap is
// still hard-cut at the cap. One file per area (docs/architecture/TEST-LAYOUT.md).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chunkText } from "../src/core/index/chunk.ts";
import { ftsInsert, ftsQuery } from "../src/core/store/fts.ts";
import { sourceText } from "../src/core/store/ordered-read.ts";
import { openDb, closeDb } from "../src/core/store/db.ts";
import { MAX_CHUNK_BYTES } from "../src/core/contracts/constants.ts";

const TOKEN = "zqxjkvbnmstraddlepqrstuvwx"; // 26 chars, the Loop-E repro token

// One single-line block: filler words, then TOKEN placed so `head` of its chars land before the
// cap and the rest after it, then more filler so the block continues past the token.
function straddlingLine(head) {
  const startAt = MAX_CHUNK_BYTES - head;
  const prefix = "x ".repeat(startAt / 2); // ends with a space, exactly startAt chars
  assert.equal(prefix.length, startAt);
  return prefix + TOKEN + " tail words follow here so the block runs on past the token end";
}

describe("E-4: a token straddling the chunk cut survives whole in one chunk", () => {
  test("chunk level: the full token is a substring of one chunk, chunks still partition the block", () => {
    const line = straddlingLine(18); // 18 chars before the cut, 8 after (Loop-E repro shape)
    const chunks = chunkText(line, "text");
    assert.ok(chunks.length >= 2, "block was cut");
    assert.ok(chunks.some((c) => c.text.includes(TOKEN)), "no chunk holds the whole token");
    assert.equal(chunks.map((c) => c.text).join(""), line, "chunks partition the block, nothing dropped or duplicated");
    for (const c of chunks) assert.ok(c.bytes <= MAX_CHUNK_BYTES, `chunk of ${c.bytes} bytes over the cap`);
  });

  test("search level: the full spelling finds the source, flagged full for a real full match", async () => {
    const root = mkdtempSync(join(tmpdir(), "cm-straddle-"));
    const project = {
      projectKey: "1".repeat(16),
      projectDir: join(root, "projects", "1".repeat(16)),
      dbPath: join(root, "projects", "1".repeat(16), "context.db"),
      worktree: root,
      containmentRoot: root,
      agent: "claude-code",
      source: "env:CLAUDE_PROJECT_DIR",
    };
    const db = await openDb(project);
    try {
      const line = straddlingLine(18);
      const chunks = chunkText(line, "text");
      const id = ftsInsert(db, {
        projectKey: project.projectKey, sessionId: "s1", worktree: root, agent: "claude-code",
        kind: "content", label: "one-line.log", bytes: 0, chunkCount: 0, createdAt: Date.now(),
      }, chunks);
      const hits = ftsQuery(db, TOKEN, "session", project, "s1", 10, 0);
      assert.ok(hits.length >= 1, "full spelling returned no hit");
      assert.equal(hits[0].sourceId, id);
      assert.equal(hits[0].full, true, "hit is a genuine all-terms match in one chunk, so full must be set");
    } finally {
      closeDb(db);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("ordered read round-trips straddling content byte for byte (no blank line inserted at a backed-off cut)", async () => {
    const root = mkdtempSync(join(tmpdir(), "cm-straddle-rt-"));
    const project = {
      projectKey: "2".repeat(16),
      projectDir: join(root, "projects", "2".repeat(16)),
      dbPath: join(root, "projects", "2".repeat(16), "context.db"),
      worktree: root,
      containmentRoot: root,
      agent: "claude-code",
      source: "env:CLAUDE_PROJECT_DIR",
    };
    const db = await openDb(project);
    try {
      // Multi-line single block (no blank lines), lines like the D-1372 corpus: the cap cut lands
      // mid-line and the back-off moves it to a token start inside the line.
      const lines = [];
      for (let i = 0; i < 400; i++) lines.push(`ORDLINE ${String(i).padStart(4, "0")} status=${i % 3 === 0 ? "closed" : "open"} owner=team-${i % 7}`);
      const text = lines.join("\n"); // no trailing newline: a block span ends at its last line's end
      const id = ftsInsert(db, {
        projectKey: project.projectKey, sessionId: "s1", worktree: root, agent: "claude-code",
        kind: "content", label: "ordered.log", bytes: 0, chunkCount: 0, createdAt: Date.now(),
      }, chunkText(text, "text"));
      assert.equal(sourceText(db, id), text, "the pages put together are the stored text, byte for byte");
      // And the one-line straddle shape itself.
      const line = straddlingLine(18);
      const id2 = ftsInsert(db, {
        projectKey: project.projectKey, sessionId: "s1", worktree: root, agent: "claude-code",
        kind: "content", label: "one-line.log", bytes: 0, chunkCount: 0, createdAt: Date.now(),
      }, chunkText(line, "text"));
      assert.equal(sourceText(db, id2), line);
    } finally {
      closeDb(db);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("pathological control: a 100 KB single token is still hard-cut at the cap", () => {
    const line = "q".repeat(100 * 1024);
    const chunks = chunkText(line, "text");
    assert.ok(chunks.length >= 25, "the unbroken token was cut into cap-sized pieces");
    assert.equal(chunks.map((c) => c.text).join(""), line, "hard cuts lose nothing");
    for (const c of chunks) assert.ok(c.bytes <= MAX_CHUNK_BYTES, `chunk of ${c.bytes} bytes over the cap`);
  });

  test("a token longer than the cap after normal content is hard-cut, content before it intact", () => {
    const big = "k".repeat(MAX_CHUNK_BYTES + 1000);
    const line = "lead in words here " + big + " trailing words";
    const chunks = chunkText(line, "text");
    assert.equal(chunks.map((c) => c.text).join(""), line);
    for (const c of chunks) assert.ok(c.bytes <= MAX_CHUNK_BYTES, `chunk of ${c.bytes} bytes over the cap`);
    assert.ok(chunks[0].text.startsWith("lead in words here"));
  });

  test("boundary cases: a token ending exactly at the cap or starting exactly at it stays whole", () => {
    const endAtCap = "x ".repeat((MAX_CHUNK_BYTES - TOKEN.length) / 2) + TOKEN + " more text here to push the block over the cap so it is cut at all and then some";
    const a = chunkText(endAtCap, "text");
    assert.ok(a.some((c) => c.text.includes(TOKEN)));
    assert.equal(a.map((c) => c.text).join(""), endAtCap);
    const startAtCap = "x ".repeat(MAX_CHUNK_BYTES / 2) + TOKEN + " trailing text";
    const b = chunkText(startAtCap, "text");
    assert.ok(b.some((c) => c.text.includes(TOKEN)));
    assert.equal(b.map((c) => c.text).join(""), startAtCap);
  });

  test("ordinary prose chunking is unchanged: blocks under the cap stay whole and in order", () => {
    const text = "first paragraph has ordinary words in it\n\nsecond paragraph follows with more prose\n\nthird and last block closes the text";
    const chunks = chunkText(text, "text");
    assert.deepEqual(chunks.map((c) => c.text), [
      "first paragraph has ordinary words in it",
      "second paragraph follows with more prose",
      "third and last block closes the text",
    ]);
  });
});
