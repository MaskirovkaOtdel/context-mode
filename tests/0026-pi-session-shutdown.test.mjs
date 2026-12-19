// C-05: the Pi entry's session_shutdown handler swapped in fresh hook DBs and closed the
// journal - i.e. the instance is expected to keep serving after a session ends - but it reset
// no session state. sessionId and cwd are captured once and identify() only fills them while
// empty; project, payload and turn are cached for the life of the instance. So when the host
// reuses the instance for the next session, that session's calls journal under the previous
// session id, resolve the previous session's project/worktree, and reuse its payload bytes -
// contradicting the file header's "One instance per session (impl/12 A22)".
// The fix (D-C05-PI-SHUTDOWN-1 in src/entries/pi.ts) resets the session-scoped closure state
// in the session_shutdown handler: sessionId, cwd, project, payload, turn, compactPending,
// openPrompt and the per-session notice set. The tool registration state stays: the tools are
// registered with the host, not the session, and registerTools() at load is not undone.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import piExtension from "../src/entries/pi.ts";
import { resolveProject } from "../src/core/project/resolve.ts";
import { closeDb, openDb } from "../src/core/store/db.ts";
import { readSessionEvents } from "../src/core/journal/read.ts";

describe("C-05 pi session_shutdown resets session state", () => {
  let root, repoA, repoB, oldHome;

  before(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "cm-pi-shutdown-")));
    repoA = join(root, "repo-a");
    repoB = join(root, "repo-b");
    for (const repo of [repoA, repoB]) {
      mkdirSync(repo);
      execFileSync("git", ["init", "-q", repo]);
    }
    oldHome = process.env.HOME;
    process.env.HOME = root;
    process.env.USERPROFILE = root;
  });

  after(() => {
    process.env.HOME = oldHome;
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    } catch (err) {
      if (process.platform !== "win32" || err.code !== "EPERM") throw err;
    }
  });

  function fakePi() {
    const handlers = new Map();
    const tools = new Map();
    const pi = {
      on: (name, fn) => handlers.set(name, fn),
      registerTool: (t) => tools.set(t.name, t),
    };
    return { pi, handlers, tools };
  }
  const ctxFor = (sid, cwd) => ({ cwd, sessionManager: { getSessionId: () => sid } });

  async function eventsFor(repo, sid) {
    const project = resolveProject("pi", { env: process.env, argv: process.argv, cwd: repo, piCwd: repo });
    const db = await openDb(project, { readOnly: true });
    try {
      return readSessionEvents(db, sid);
    } finally {
      closeDb(db);
    }
  }

  test("the next session journals under its own id, in its own project, from turn 1", async () => {
    const { pi, handlers, tools } = fakePi();
    piExtension(pi);
    // Session A in repoA: two turns, one ctx_* call (journaled under sess-A in repoA's store).
    const ctxA = ctxFor("sess-A", repoA);
    await handlers.get("before_agent_start")({ systemPrompt: "" }, ctxA);
    await handlers.get("before_agent_start")({ systemPrompt: "" }, ctxA);
    await tools.get("ctx_execute").execute("a1", { language: "shell", code: "echo hi-a" });
    await handlers.get("session_shutdown")({ type: "session_shutdown" }, ctxA);

    // The host reuses the instance: session B starts in a different project.
    const ctxB = ctxFor("sess-B", repoB);
    await handlers.get("before_agent_start")({ systemPrompt: "" }, ctxB);
    await tools.get("ctx_execute").execute("b1", { language: "shell", code: "echo hi-b" });

    const bRows = await eventsFor(repoB, "sess-B");
    const bCalls = bRows.filter((r) => r.tool === "ctx_execute");
    assert.equal(bCalls.length, 1, "session B's ctx_execute row is in repoB's store under sess-B");
    assert.equal(bCalls[0].turn, 1, "session B's first call is turn 1, not a continuation of session A's turns");

    const aRows = await eventsFor(repoA, "sess-A");
    assert.equal(aRows.filter((r) => r.tool === "ctx_execute").length, 1, "repoA's store holds only session A's own call");
    assert.equal((await eventsFor(repoA, "sess-B")).length, 0, "no sess-B rows leaked into repoA's store");
  });

  test("a compact flag left by the old session does not leak into the next session", async () => {
    const { pi, handlers, tools } = fakePi();
    piExtension(pi);
    const ctxA = ctxFor("sess-A2", repoA);
    await handlers.get("before_agent_start")({ systemPrompt: "" }, ctxA);
    await handlers.get("input")({ text: "goal-a2-marker" }, ctxA);
    await handlers.get("session_compact")({}, ctxA); // flag set, never consumed by a turn
    await handlers.get("session_shutdown")({ type: "session_shutdown" }, ctxA);

    // Session B's first turn is a plain SessionStart, not a compact delivery: its payload is
    // built from its own start and must not carry session A's compact state block (which
    // renders A's history, including A's goal) as its prefix.
    const ctxB = ctxFor("sess-B2", repoA);
    const out = await handlers.get("before_agent_start")({ systemPrompt: "" }, ctxB);
    assert.equal(typeof out.systemPrompt, "string");
    assert.ok(!out.systemPrompt.includes("goal-a2-marker"), "session B's payload carries no state block from session A's compaction");
    await tools.get("ctx_execute").execute("b2", { language: "shell", code: "echo hi-b2" });
    const rows = await eventsFor(repoA, "sess-B2");
    assert.equal(rows.filter((r) => r.tool === "ctx_execute").length, 1, "session B2's call is journaled under its own id");
  });
});
