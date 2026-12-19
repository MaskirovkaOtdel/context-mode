// tests/0026-opencode-compact-payload.test.mjs
// Area: LA-2 (loop audit, compaction/resume): OpenCode's post-compaction state block was
// undeliverable inside a live plugin instance. payloadFor memoises the system payload per
// session forever, and the pending-compact marker set by PreCompact is only consumed by the
// SessionStart dispatch inside that one payload computation - so after an in-instance
// compaction the payload stayed byte-identical, carried no state block, and the marker sat
// unconsumed in meta; only a fresh plugin instance delivered the block. The fix drops the
// memoised payload when the compaction hook fires, so the next payload computation in the
// SAME instance consumes the marker and delivers the block. Fresh-instance behaviour is
// unchanged (covered by tests/0021-cache-safety.test.mjs).
import { describe, test, after, before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as opencodePlugin from "../src/entries/opencode.ts";

// serial: sets process.env.HOME for the plugin's store resolution
describe("LA-2 OpenCode same-instance compaction delivery", () => {
  let root;
  let repo;
  let oldHome;
  let oldProject;

  before(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "cm-oc-compact-")));
    repo = join(root, "repo");
    mkdirSync(repo);
    execFileSync("git", ["init", "-q", repo]);
    oldHome = process.env.HOME;
    oldProject = process.env.CLAUDE_PROJECT_DIR;
    process.env.HOME = root; process.env.USERPROFILE = root;
    delete process.env.CLAUDE_PROJECT_DIR;
  });

  function rmTemp(dir) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch (err) {
      if (process.platform !== "win32" || err.code !== "EPERM") throw err;
    }
  }

  after(() => {
    process.env.HOME = oldHome;
    if (oldProject !== undefined) process.env.CLAUDE_PROJECT_DIR = oldProject;
    rmTemp(root);
  });

  async function systemOf(hooks, sessionID) {
    const out = { system: ["HOST SYSTEM"] };
    await hooks["experimental.chat.system.transform"]({ sessionID }, out);
    return out.system;
  }

  function pendingCompactKeys() {
    const projRoot = join(root, ".context-mode", "projects");
    const keys = [];
    for (const k of readdirSync(projRoot)) {
      const db = new DatabaseSync(join(projRoot, k, "context.db"), { readOnly: true });
      try {
        for (const row of db.prepare("SELECT key FROM meta WHERE key LIKE 'pending_compact:%'").all()) keys.push(row.key);
      } finally {
        db.close();
      }
    }
    return keys;
  }

  test("a compaction inside one live plugin instance delivers the state block in that instance's next payload and consumes the marker", async () => {
    const hooks = await opencodePlugin.setupLegacy({ directory: repo, tool: () => {} });
    const sid = "w6-s1";
    await hooks["chat.message"]({ sessionID: sid }, { parts: [{ type: "text", text: "fix the flaky test in parser" }] });
    await hooks["tool.execute.after"]({ sessionID: sid, tool: "bash", callID: "c1", args: { command: "npm test" } }, { output: "FAIL parser.test: expected 3 got 4", isError: true });

    const beforeCompact = await systemOf(hooks, sid);
    assert.ok(!beforeCompact.join("\n").includes("context_mode_state"), "payload before compaction unexpectedly carries a state block");

    await hooks["experimental.session.compacting"]({ sessionID: sid });
    assert.deepEqual(pendingCompactKeys(), ["pending_compact:w6-s1"], "PreCompact did not leave the pending-compact marker");

    const afterCompact = await systemOf(hooks, sid);
    assert.notDeepEqual(afterCompact, beforeCompact, "payload after an in-instance compaction is byte-identical: the state block was never delivered");
    const joined = afterCompact.join("\n");
    assert.ok(joined.includes("context_mode_state"), "payload after compaction carries no state block");
    assert.ok(joined.includes("flaky test in parser"), "state block does not carry the session's earlier request");
    assert.deepEqual(pendingCompactKeys(), [], "the pending-compact marker was not consumed by the delivery");

    // The recomputed payload is memoised again: a second transform returns the same bytes.
    assert.deepEqual(await systemOf(hooks, sid), afterCompact, "payload is not stable after the post-compact recompute");
  });
});
