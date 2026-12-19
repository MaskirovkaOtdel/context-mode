// C-04: the Windows branch of killTree was force-only and fire-and-forget - `taskkill /F /T`
// spawned async and unref'd, so a tree got no graceful phase (no chance to flush output, release
// locks or remove temp files) while POSIX gets SIGTERM, then SIGKILL after KILL_GRACE_MS.
// The fix (D-C04-KILL-1 in src/core/sandbox/kill.ts) mirrors the POSIX shape: `taskkill /T`
// (no /F) asks the tree to terminate, and the /F pass follows after KILL_GRACE_MS - or at once
// when the graceful pass reports the tree cannot close on its own (non-zero exit / spawn error).
// killTree stays void and never blocks the host loop (D-1337-EXIT-SETTLE-1, #1337).
// These tests run on any OS: a fake `taskkill` on PATH records its argv, and process.platform
// is flipped to win32 for the call (the same trick prd9-sandbox uses). The real Windows
// behaviour of taskkill itself is not exercised here - no Windows host is available.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { killTree } from "../src/core/sandbox/kill.ts";
import { KILL_GRACE_MS } from "../src/core/contracts/constants.ts";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(pred, timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (pred()) return Date.now() - t0;
    await sleep(25);
  }
  return -1;
}

// Installs a fake `taskkill` that appends its argv (one line per call) to a log file and exits
// with the code in CM_FAKE_TASKKILL_EXIT. Flips process.platform to win32. The returned
// restore() puts PATH, env and platform back and removes the temp tree.
function fakeTaskkill() {
  const root = mkdtempSync(join(tmpdir(), "cm-killtree-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const logFile = join(root, "taskkill.log");
  writeFileSync(
    join(bin, "taskkill"),
    "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$CM_FAKE_TASKKILL_LOG\"\nexit \"${CM_FAKE_TASKKILL_EXIT:-0}\"\n",
    { mode: 0o755 },
  );
  const saved = {
    PATH: process.env.PATH,
    log: process.env.CM_FAKE_TASKKILL_LOG,
    exit: process.env.CM_FAKE_TASKKILL_EXIT,
    platform: Object.getOwnPropertyDescriptor(process, "platform"),
  };
  process.env.PATH = bin + delimiter + (saved.PATH ?? "");
  process.env.CM_FAKE_TASKKILL_LOG = logFile;
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  const lines = () => (existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean) : []);
  const restore = () => {
    if (saved.PATH === undefined) delete process.env.PATH; else process.env.PATH = saved.PATH;
    if (saved.log === undefined) delete process.env.CM_FAKE_TASKKILL_LOG; else process.env.CM_FAKE_TASKKILL_LOG = saved.log;
    if (saved.exit === undefined) delete process.env.CM_FAKE_TASKKILL_EXIT; else process.env.CM_FAKE_TASKKILL_EXIT = saved.exit;
    Object.defineProperty(process, "platform", saved.platform);
    rmSync(root, { recursive: true, force: true });
  };
  return { lines, restore };
}

describe("C-04: Windows killTree asks gracefully before it forces", () => {
  test("first pass is taskkill /T without /F; the /F pass follows after KILL_GRACE_MS", async () => {
    const fake = fakeTaskkill();
    try {
      process.env.CM_FAKE_TASKKILL_EXIT = "0"; // the tree accepts the graceful request
      assert.equal(killTree(4242), undefined, "killTree stays void (D-1337-EXIT-SETTLE-1)");
      const firstAt = await waitFor(() => fake.lines().length >= 1, 2000);
      assert.ok(firstAt >= 0, "taskkill was spawned");
      assert.equal(fake.lines()[0], "/T /PID 4242", "graceful pass carries no /F");
      const forceAt = await waitFor(() => fake.lines().some((l) => l.includes("/F")), KILL_GRACE_MS + 2500);
      assert.ok(forceAt >= 0, "force pass follows");
      assert.ok(fake.lines().includes("/F /T /PID 4242"), "force pass is the old /F /T shape");
      // The force pass is the SIGKILL analogue: it must not fire well before the grace expires.
      assert.ok(firstAt + forceAt >= KILL_GRACE_MS - 100, `force fired after only ${firstAt + forceAt} ms`);
    } finally {
      fake.restore();
    }
  });

  test("a tree that refuses the graceful pass (taskkill exits non-zero) is forced at once", async () => {
    const fake = fakeTaskkill();
    try {
      process.env.CM_FAKE_TASKKILL_EXIT = "1"; // "this process can only be terminated forcefully"
      killTree(4343);
      const firstAt = await waitFor(() => fake.lines().length >= 1, 2000);
      assert.ok(firstAt >= 0, "taskkill was spawned");
      assert.equal(fake.lines()[0], "/T /PID 4343", "graceful pass carries no /F");
      const forceIn = await waitFor(() => fake.lines().some((l) => l.includes("/F")), KILL_GRACE_MS);
      assert.ok(forceIn >= 0, "force pass follows the refusal");
      assert.ok(firstAt + forceIn < KILL_GRACE_MS, `force waited the full grace (${firstAt + forceIn} ms)`);
    } finally {
      fake.restore();
    }
  });

  test("win32 with no taskkill on PATH: still returns void and never throws", async () => {
    const fake = fakeTaskkill();
    try {
      const empty = join(tmpdir(), "cm-killtree-empty-bin");
      mkdirSync(empty, { recursive: true });
      process.env.PATH = empty; // no taskkill anywhere spawn can find it
      assert.equal(killTree(999999), undefined);
      await sleep(50); // a spawn error must stay swallowed, not surface as an unhandled error
    } finally {
      fake.restore();
    }
  });
});
