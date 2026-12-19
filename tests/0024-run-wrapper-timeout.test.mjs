// C-02: run.mjs (ADR-0016 case B) must take a caller-settable timeout and wire process signals to its
// AbortController. On the base tree the wrapper creates a controller nothing aborts and hard-codes
// EXEC_TIMEOUT_MS, so a rerouted command can only be stopped from outside (SIGKILL) and the caller
// waits the full 600000 ms. Fixture pattern follows tests/0016-subagent.test.mjs (run.mjs shim).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CONC } from "./_lib/concurrency.mjs";
import * as C from "../src/core/contracts/constants.ts";

const ENTRY = resolve(fileURLToPath(import.meta.url), "../../src/entries/run.ts");
const b64 = (s) => Buffer.from(s, "utf8").toString("base64url");
// The env var name is part of the fix's contract; the literal is used so this file also runs on the base tree.
const TIMEOUT_ENV = "CTX_RUN_TIMEOUT_MS";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "cm-v2-run-timeout-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ws = join(dir, "ws");
  const bundle = join(dir, "bundle");
  for (const d of [ws, bundle]) mkdirSync(d, { recursive: true });
  spawnSync("git", ["init", "-q"], { cwd: ws });
  writeFileSync(join(bundle, "run.mjs"), `import ${JSON.stringify(pathToFileURL(ENTRY).href)};\n`);
  const baseEnv = { PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, TMPDIR: tmpdir() };
  const start = (args, extraEnv = {}) => {
    const child = spawn(process.execPath, [join(bundle, "run.mjs"), ...args], {
      cwd: ws, env: { ...baseEnv, ...extraEnv },
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    return { child, out: () => ({ stdout, stderr }) };
  };
  const runSync = (args, extraEnv = {}) => spawnSync(process.execPath, [join(bundle, "run.mjs"), ...args], {
    cwd: ws, encoding: "utf8", env: { ...baseEnv, ...extraEnv },
  });
  return { ws, bundle, start, runSync };
}

// Resolve on close (stdio drained, so out() is complete); if the child outlives ms, SIGKILL it
// and report watchdog: true (the base behaviour for the timeout case).
function waitExit(child, ms) {
  return new Promise((resolveWait) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolveWait({ watchdog: true, code: null, signal: "SIGKILL" });
    }, ms);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolveWait({ watchdog: false, code, signal });
    });
  });
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

describe("C-02: run wrapper timeout and cancel", { concurrency: CONC }, () => {
  test("[C-02] run.mjs: CTX_RUN_TIMEOUT_MS cuts a long command at the caller's bound, exit 124", async (t) => {
    const { start } = fixture(t);
    const t0 = Date.now();
    const { child, out } = start([b64("sleep 30"), b64("[]")], { [TIMEOUT_ENV]: "1000" });
    const r = await waitExit(child, 20000);
    const elapsed = Date.now() - t0;
    assert.equal(r.watchdog, false, "wrapper did not exit within 20 s: the env timeout was ignored");
    assert.equal(r.code, C.RUN_TIMEOUT_EXIT, `exit ${JSON.stringify(r)}`);
    assert.ok(elapsed < 20000, `took ${elapsed} ms`); // startup alone is seconds-scale on a loaded VM; the 20 s watchdog above is the hard bound
    assert.ok(out().stdout.includes("Timed out after 1000 ms"), out().stdout);
  });

  test("[C-02] run.mjs: SIGTERM to the wrapper cancels the command, kills the child, exit 143", async (t) => {
    const { ws, start } = fixture(t);
    const pidFile = join(ws, "sleep.pid");
    const { child, out } = start([b64("echo $$ > sleep.pid; exec sleep 30"), b64("[]")]);
    let cmdPid = null;
    for (let i = 0; i < 50 && cmdPid === null; i++) {
      await sleepMs(200);
      try { cmdPid = Number(readFileSync(pidFile, "utf8").trim()) || null; } catch { /* not written yet */ }
    }
    assert.ok(cmdPid !== null && cmdPid > 0, "the rerouted command started and wrote its pid");
    child.kill("SIGTERM");
    const r = await waitExit(child, 15000);
    assert.equal(r.watchdog, false, "wrapper did not exit promptly after SIGTERM");
    assert.equal(r.code, 143, `wrapper exit ${JSON.stringify(r)} (128 + SIGTERM, the POSIX convention)`);
    assert.ok(out().stdout.includes(C.CANCELLED_LINE), out().stdout);
    await sleepMs(300);
    let alive = true;
    try { process.kill(cmdPid, 0); } catch { alive = false; }
    if (alive) { try { process.kill(cmdPid, "SIGKILL"); } catch { /* already gone */ } }
    assert.equal(alive, false, "the rerouted command survived the wrapper's cancel");
  });

  test("[C-02] run.mjs: no env timeout keeps the default behaviour for a short command", (t) => {
    const { runSync } = fixture(t);
    const r = runSync([b64("echo hi"), b64("[]")]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "exit 0 · 3 B\nhi\n");
  });

  test("[C-02] run.mjs: an invalid CTX_RUN_TIMEOUT_MS falls back to the default, short command unchanged", (t) => {
    const { runSync } = fixture(t);
    const r = runSync([b64("echo hi"), b64("[]")], { [TIMEOUT_ENV]: "abc" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "exit 0 · 3 B\nhi\n");
  });
});
