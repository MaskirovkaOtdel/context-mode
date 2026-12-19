// tests/0026-cli-small-fixes.test.mjs
// Loop-G nits G-5, G-8, G-7 (fork lane W14):
// G-5: `--agents ,` filters to an empty selection and doctor exits 0 with "No agents found" -
// an empty selection must be a usage error. G-8: the upgrade path's npm spawns have no timeout,
// so a hung npm hangs `context-mode upgrade` forever. G-7: ctx_purge deletes on one boolean
// with no way to ask what WOULD be deleted - a dry-run mode reports counts/bytes, deletes nothing.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseFlags, UsageError } from "../src/cli/args.ts";
import { NPM_INSTALL_TIMEOUT_MS, NPM_ROOT_TIMEOUT_MS, spawnNpm } from "../src/cli/commands.ts";
import { ctxPurge } from "../src/core/tools/purge.ts";
import { ctxIndex } from "../src/core/tools/index.ts";
import { appendEvent } from "../src/core/journal/append.ts";
import { openDb, closeDb } from "../src/core/store/db.ts";

describe("G-5: --agents with an empty filtered list is a usage error", () => {
  test("doctor --agents , throws a UsageError naming the empty list", () => {
    assert.throws(
      () => parseFlags("doctor", ["--agents", ","]),
      (e) => e instanceof UsageError && /no agents/.test(e.message),
    );
  });

  test("setup --agents ' , ' and upgrade --agents ,, throw too", () => {
    assert.throws(() => parseFlags("setup", ["--agents", " , "]), UsageError);
    assert.throws(() => parseFlags("upgrade", ["--agents", ",,"]), UsageError);
    assert.throws(() => parseFlags("doctor", ["--agents=,"]), UsageError);
  });

  test("a list with one real id among empties still parses to that id", () => {
    assert.deepEqual(parseFlags("doctor", ["--agents", "codex,,"]).agents, ["codex"]);
    assert.deepEqual(parseFlags("doctor", ["--agents", ",codex,"]).agents, ["codex"]);
  });
});

describe("G-8: upgrade npm spawns are time-bounded", { skip: process.platform === "win32" }, () => {
  function fakeNpm(script) {
    const dir = mkdtempSync(join(tmpdir(), "cm-fake-npm-"));
    writeFileSync(join(dir, "npm"), script, { mode: 0o755 });
    chmodSync(join(dir, "npm"), 0o755);
    return { PATH: `${dir}:${process.env.PATH ?? ""}` };
  }

  test("the bounds exist and the install bound is the larger one", () => {
    assert.equal(typeof NPM_INSTALL_TIMEOUT_MS, "number");
    assert.equal(typeof NPM_ROOT_TIMEOUT_MS, "number");
    assert.ok(NPM_ROOT_TIMEOUT_MS > 0, "root bound is positive");
    assert.ok(NPM_INSTALL_TIMEOUT_MS > NPM_ROOT_TIMEOUT_MS, "install gets the larger bound");
  });

  test("a hung npm is cut at the bound with an ETIMEDOUT error", () => {
    const env = fakeNpm("#!/bin/sh\nsleep 30\n");
    const t0 = Date.now();
    const r = spawnNpm("npm", ["i", "-g", "context-mode@latest"], env, 500);
    const ms = Date.now() - t0;
    assert.equal(r.error?.code, "ETIMEDOUT", `expected ETIMEDOUT, got ${r.error}`);
    assert.ok(ms < 10_000, `spawn returned after ${ms} ms, the bound did not cut it`);
  });

  test("a fast npm runs to completion through the same helper", () => {
    const env = fakeNpm("#!/bin/sh\necho fake-root\n");
    const r = spawnNpm("npm", ["root", "-g"], env, 10_000);
    assert.equal(r.error, undefined);
    assert.equal(r.status, 0);
    assert.match(`${r.stdout}`, /fake-root/);
  });

  test("upgrade() routes both npm spawns through the bounded helper", () => {
    const src = readFileSync(join(import.meta.dirname, "..", "src", "cli", "commands.ts"), "utf8");
    assert.ok(!src.includes('spawnSync(npm, ["i"') && !src.includes('spawnSync(npm, ["root"'), "upgrade() holds no raw npm spawnSync call (only the helper may spawn npm)");
    assert.match(src, /spawnNpm\(npm, \["i", "-g", spec\], ui\.ctx\.env, NPM_INSTALL_TIMEOUT_MS\)/);
    assert.match(src, /spawnNpm\(npm, \["root", "-g"\], ui\.ctx\.env, NPM_ROOT_TIMEOUT_MS\)/);
  });
});

describe("G-7: ctx_purge dry-run reports without deleting", () => {
  const KEY = "4".repeat(16);
  function ctxFor(root, sessionId = "s1") {
    const projectDir = join(root, "projects", KEY);
    return {
      project: { projectKey: KEY, projectDir, dbPath: join(projectDir, "context.db"), worktree: root, containmentRoot: root, agent: "claude-code", source: "env:CLAUDE_PROJECT_DIR" },
      sessionId, turn: 1, signal: new AbortController().signal, protocolVersion: "2025-06-18",
    };
  }

  async function withRoot(fn) {
    const root = mkdtempSync(join(tmpdir(), "cm-purge-dryrun-"));
    try { await fn(root); } finally { rmSync(root, { recursive: true, force: true }); }
  }

  async function seed(ctx) {
    const db = await openDb(ctx.project);
    try {
      for (let i = 0; i < 3; i++) {
        appendEvent(db, { session_id: "s1", worktree: ctx.project.worktree, agent: "claude-code", kind: "prompt", tool: null, key: null,
          path: null, ok: null, exit_code: null, bytes: 1, body: "dryrun-body-" + i, turn: 1, sandbox_bytes: 0, returned_bytes: 0 });
      }
    } finally { closeDb(db); }
    await ctxIndex.handler({ content: "dryrun canary words for the purge report", source: "note" }, ctx);
  }

  async function counts(ctx) {
    const db = await openDb(ctx.project);
    try {
      const one = (sql) => Number(db.raw.prepare(sql).get().n);
      return { events: one("SELECT COUNT(*) AS n FROM events"), sources: one("SELECT COUNT(*) AS n FROM sources"), chunks: one("SELECT COUNT(*) AS n FROM chunks") };
    } finally { closeDb(db); }
  }

  test("the schema accepts dryRun alongside a scope and still rejects unknown fields", () => {
    assert.equal(ctxPurge.schema.safeParse({ project: true, dryRun: true }).success, true);
    assert.equal(ctxPurge.schema.safeParse({ session: "s1", dryRun: true }).success, true);
    assert.equal(ctxPurge.schema.safeParse({ project: true, dryRun: true, bogus: 1 }).success, false);
  });

  test("dry-run on project scope reports rows and bytes and deletes nothing", () => withRoot(async (root) => {
    const ctx = ctxFor(root);
    await seed(ctx);
    const before = await counts(ctx);
    assert.ok(before.events > 0 && before.sources > 0 && before.chunks > 0, JSON.stringify(before));
    const out = await ctxPurge.handler({ project: true, dryRun: true }, ctx);
    assert.equal(out.isError, false, out.text);
    assert.match(out.text, /dry run/i);
    assert.match(out.text, /would delete/);
    const total = before.events + before.sources + before.chunks;
    assert.ok(out.text.includes(`${total} rows`), `report names the row total ${total}: ${out.text}`);
    assert.match(out.text, /bytes/);
    assert.deepEqual(await counts(ctx), before, "dry run deleted rows");
  }));

  test("dry-run on session scope counts only that session and deletes nothing", () => withRoot(async (root) => {
    const ctx = ctxFor(root);
    await seed(ctx);
    const before = await counts(ctx);
    const out = await ctxPurge.handler({ session: "s1", dryRun: true }, ctx);
    assert.equal(out.isError, false, out.text);
    assert.match(out.text, /scope: session/);
    assert.deepEqual(await counts(ctx), before, "dry run deleted rows");
  }));

  test("dry-run still enforces exactly one scope", () => withRoot(async (root) => {
    const ctx = ctxFor(root);
    const none = await ctxPurge.handler({ dryRun: true }, ctx);
    assert.equal(none.isError, true);
    const many = await ctxPurge.handler({ session: "s1", project: true, dryRun: true }, ctx);
    assert.equal(many.isError, true);
  }));

  test("without dryRun the default behaviour is unchanged: the purge deletes", () => withRoot(async (root) => {
    const ctx = ctxFor(root);
    await seed(ctx);
    const out = await ctxPurge.handler({ project: true }, ctx);
    assert.equal(out.isError, false, out.text);
    assert.match(out.text, /deleted \d+ rows/);
    assert.deepEqual(await counts(ctx), { events: 0, sources: 0, chunks: 0 });
  }));
});
