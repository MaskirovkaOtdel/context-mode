// F1 regression: sandbox collection is bounded (COLLECT_MAX_BYTES).
// Before the fix, runProcess collected every chunk in host memory (a 60 MiB print
// returned whole, host RSS +~124 MB) and fetch readBody did the same. The ceiling
// is generous (32 MiB per stream), so behaviour below it must stay byte-identical;
// past it, collection stops, the excess is drained and discarded, and the result
// is flagged capped so callers can say the rest does not exist.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, describe } from "node:test";
import * as C from "../src/core/contracts/constants.ts";
import { buildChildEnv } from "../src/core/sandbox/env.ts";
import { runProcess } from "../src/core/sandbox/spawn.ts";
import { readBody } from "../src/core/sandbox/fetch.ts";
import { ctxExecute } from "../src/core/tools/execute.ts";

const CAP = C.COLLECT_MAX_BYTES;
const opts = () => ({ cwd: process.cwd(), env: buildChildEnv(process.env), signal: new AbortController().signal, timeoutMs: 60000 });
const printer = (total, stream = "stdout") =>
  [process.execPath, "-e", `const c='x'.repeat(1048576);let n=0;while(n<${total}){process.${stream}.write(c);n+=1048576;}`];

describe("F1: runProcess collection ceiling", () => {
  test("COLLECT_MAX_BYTES exists and is generous (not the reply cap)", () => {
    assert.equal(typeof CAP, "number");
    assert.ok(CAP >= 16 * 1024 * 1024, "ceiling must leave room for legitimately large indexed outputs");
    assert.ok(CAP > C.OUTPUT_CAP * 100, "ceiling is a memory bound, not a reply cap");
  });

  test("output past the ceiling is cut at the ceiling and flagged capped", async () => {
    const total = CAP + 5 * 1024 * 1024;
    const r = await runProcess(printer(total), opts());
    assert.equal(r.stdout.length, CAP);
    assert.equal(r.capped, true);
    assert.equal(r.exitCode, 0, "the child still finishes: excess is drained, not held");
    assert.equal(r.killed, null);
  });

  test("stderr is capped on its own stream", async () => {
    const total = CAP + 1024 * 1024;
    const r = await runProcess(printer(total, "stderr"), opts());
    assert.equal(r.stderr.length, CAP);
    assert.equal(r.capped, true);
  });

  test("output below the ceiling is byte-identical and unflagged", async () => {
    const total = 1024 * 1024;
    const r = await runProcess(printer(total), opts());
    assert.equal(r.stdout.length, total);
    assert.equal(r.capped, undefined);
    assert.equal(r.exitCode, 0);
  });
});

describe("F1: ctx_execute surfaces the cut", () => {
  const ctxFor = (root) => ({
    project: { projectKey: "2".repeat(16), projectDir: join(root, "projects", "2".repeat(16)), dbPath: join(root, "projects", "2".repeat(16), "context.db"), worktree: root, containmentRoot: root, agent: "claude-code", source: "env:CLAUDE_PROJECT_DIR" },
    sessionId: "s1", turn: 1, signal: new AbortController().signal,
  });

  test("a capped run indexes the collected part and the reply names the cut", async () => {
    const root = mkdtempSync(join(tmpdir(), "cm-f1-exec-"));
    try {
      const code = `node -e "const c='x'.repeat(1048576);let n=0;while(n<${CAP + 5 * 1024 * 1024}){process.stdout.write(c);n+=1048576;}"`;
      const out = await ctxExecute.handler({ language: "shell", code }, ctxFor(root));
      assert.ok(out.text.includes("collection limit"), "reply carries the truncation marker");
      assert.ok(out.sandboxBytes <= CAP + 1024, `indexed bytes bounded, got ${out.sandboxBytes}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("F1: fetch readBody ceiling", () => {
  const fakeRes = (headers = {}) => {
    const s = new PassThrough();
    s.headers = headers;
    return s;
  };

  test("a body past the ceiling rejects instead of buffering whole", async () => {
    const res = fakeRes();
    const p = readBody(res);
    // Attach the rejection assertion before writing: readBody rejects mid-stream.
    const assertion = assert.rejects(p, (err) => {
      assert.match(String(err && err.message), /ERR_BODY_TOO_LARGE/);
      return true;
    });
    const chunk = Buffer.alloc(1024 * 1024, 120);
    // Write in slices and stop when the reader destroys the stream: readBody
    // rejects and destroys as soon as the ceiling is passed.
    for (let n = 0; n < CAP + 1024 * 1024 && !res.destroyed; n += chunk.length) {
      res.write(chunk);
      await new Promise((r) => setImmediate(r));
    }
    if (!res.destroyed) res.end();
    await assertion;
  });

  test("a declared content-length past the ceiling rejects before any data", async () => {
    const res = fakeRes({ "content-length": String(CAP + 1) });
    await assert.rejects(readBody(res), /ERR_BODY_TOO_LARGE/);
  });

  test("a body below the ceiling resolves whole and unchanged", async () => {
    const res = fakeRes({ "content-length": "5" });
    const p = readBody(res);
    res.end(Buffer.from("hello"));
    const body = await p;
    assert.equal(body.toString("utf8"), "hello");
  });
});
