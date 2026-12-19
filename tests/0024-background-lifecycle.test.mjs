// C-01 regression: ctx_execute background:true gets a bounded lifecycle.
// The background target must (1) die on its own once timeoutMs expires,
// (2) leave a pid record file (ctx-bg-<launcher pid>.json in tmpdir) that a
// parent can act on while it runs, and (3) remove that record on exit.
// Pattern follows tests/prd9-sandbox.test.mjs (direct handler call).
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ctxExecute } from "../src/core/tools/execute.ts";

function ctxFor(root) {
  return {
    project: { projectKey: "1".repeat(16), projectDir: join(root, "projects", "1".repeat(16)), dbPath: join(root, "projects", "1".repeat(16), "context.db"), worktree: root, containmentRoot: root, agent: "claude-code", source: "env:CLAUDE_PROJECT_DIR" },
    sessionId: "s1", turn: 1, signal: new AbortController().signal,
  };
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await sleep(100); }
  return fn();
}

test("C-01: background sleep with a short timeoutMs dies on its own and its pid record is cleaned up", async () => {
  if (process.platform === "win32") return; // record + group semantics verified on POSIX; Windows uses the same killTree path via taskkill
  const root = mkdtempSync(join(tmpdir(), "cm-bglife-"));
  let pid = null;
  let recordPath = null;
  try {
    const out = await ctxExecute.handler({ language: "shell", code: "sleep 30", background: true, timeoutMs: 4000 }, ctxFor(root));
    assert.equal(out.isError, false);
    pid = Number(out.text.replace("started in background, pid ", ""));
    assert.ok(Number.isSafeInteger(pid) && pid > 0, out.text);
    recordPath = join(tmpdir(), `ctx-bg-${pid}.json`);

    // (2) pid record exists while the target runs and names the tree.
    assert.ok(await waitFor(() => existsSync(recordPath), 5000), "pid record file appears");
    const record = JSON.parse(readFileSync(recordPath, "utf8"));
    assert.equal(record.pid, pid);
    assert.ok(Number.isSafeInteger(record.childPid) && record.childPid > 0, "record names the target child pid");
    assert.equal(record.timeoutMs, 4000);
    assert.ok(alive(pid), "background launcher alive before the timeout");

    // (1) the target dies on its own shortly after timeoutMs, with no external kill.
    assert.ok(await waitFor(() => !alive(pid), 15000), "background process dead after its timeout without external kill");

    // (3) the pid record is removed once the process is gone.
    assert.ok(await waitFor(() => !existsSync(recordPath), 5000), "pid record removed after exit");
  } finally {
    // Cleanup only: on the unfixed code the process is still alive here.
    if (pid !== null && alive(pid)) {
      try { process.kill(-pid, "SIGKILL"); } catch {}
      try { process.kill(pid, "SIGKILL"); } catch {}
      await sleep(300);
    }
    if (recordPath !== null) rmSync(recordPath, { force: true });
    rmSync(root, { recursive: true, force: true });
  }
});
