// tests/0027-mcp-oversize-wedge.test.mjs
// Area: Loop-H LH-1 - one oversize frame (>10 MB SDK ReadBuffer cap) closes the stdio transport,
// the paused PassThrough backpressures process.stdin so its `end` never fires, and the exit guard
// (which starts only from stdin `end`) never runs: the server wedges - no replies, no log, no exit.
// The fix: serveStdio gets an onerror that logs to stderr, and a transport close becomes an exit
// trigger into the guard's EOF sequence.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { installExitGuard, requestDrain } from "../src/core/lifecycle/exit.ts";
import * as C from "../src/core/contracts/constants.ts";

describe("LH-1 oversize frame wedge: transport close is an exit trigger", () => {
  // serial: these tests mock process.kill / timers and emit on process.stdin
  test("installExitGuard returns a trigger that runs the EOF sequence without stdin 'end', once only", (t) => {
    const kills = [];
    t.mock.method(process, "kill", (pid, sig) => { kills.push([pid, sig]); return true; });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let shutdowns = 0;
    const trigger = installExitGuard({ onShutdown: () => { shutdowns++; }, isTTY: false });
    assert.equal(typeof trigger, "function", "installExitGuard must return the exit trigger");
    trigger();
    assert.equal(shutdowns, 1);
    assert.deepEqual(kills, [[process.pid, "SIGTERM"]]);
    // A second trigger and the real stdin 'end' afterwards must not re-run the sequence.
    trigger();
    process.stdin.emit("end");
    assert.equal(shutdowns, 1);
    assert.deepEqual(kills, [[process.pid, "SIGTERM"]]);
    t.mock.timers.tick(C.EXIT_SIGKILL_MS);
    assert.deepEqual(kills, [[process.pid, "SIGTERM"], [process.pid, "SIGKILL"]]);
  });

  test("installExitGuard on a TTY returns a no-op trigger and registers nothing", () => {
    const before = process.stdin.listenerCount("end");
    const trigger = installExitGuard({ onShutdown: () => { throw new Error("must not run"); }, isTTY: true });
    assert.equal(typeof trigger, "function");
    trigger();
    assert.equal(process.stdin.listenerCount("end"), before);
  });

  test("drainedTransport: transport.close() runs the SDK-assigned onclose and then the exit trigger", async () => {
    const { drainedTransport } = await import("../src/entries/server.ts");
    assert.equal(typeof drainedTransport, "function", "drainedTransport must be exported for this seam");
    const { PassThrough } = process.getBuiltinModule("node:stream");
    const fakeInput = new PassThrough();
    const realPipe = process.stdin.pipe;
    process.stdin.pipe = () => fakeInput;
    try {
      const order = [];
      const wire = drainedTransport(requestDrain(), () => { order.push("exit"); });
      // serveStdio assigns wire.onclose itself; the interception must chain it, not replace it.
      wire.onclose = () => { order.push("sdk"); };
      await wire.close();
      assert.deepEqual(order, ["sdk", "exit"]);
    } finally {
      process.stdin.pipe = realPipe;
    }
  });

  test("serveStdio is called with an onerror that logs the transport error to stderr", () => {
    const src = readFileSync(new URL("../src/entries/server.ts", import.meta.url), "utf8");
    assert.match(src, /onerror: \(err\) => console\.error\("context-mode: transport error: " \+ err\.message\)/);
  });
});
