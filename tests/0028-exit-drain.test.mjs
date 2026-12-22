// LH-3 / LH-4: the EOF drain must count requests, not ids; a notification carrying an id is not a
// request; a batch frame is its elements. Run: node --test tests/0028-exit-drain.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { requestDrain } from "../src/core/lifecycle/exit.ts";

const idle = (d) => new Promise((res) => {
  let done = false;
  d.whenIdle(() => { done = true; res(true); });
  setTimeout(() => { if (!done) res(false); }, 250);
});

test("two in-flight requests sharing one id need two replies", async () => {
  const d = requestDrain();
  d.read({ jsonrpc: "2.0", id: 7, method: "tools/call" });
  d.read({ jsonrpc: "2.0", id: 7, method: "tools/call" });
  d.sent({ jsonrpc: "2.0", id: 7, result: {} });
  assert.equal(await idle(d), false); // one reply settles one request, not both
  d.sent({ jsonrpc: "2.0", id: 7, result: {} });
  assert.equal(await idle(d), true);
});

test("a notifications/* frame carrying an id does not hold the drain", async () => {
  const d = requestDrain();
  d.read({ jsonrpc: "2.0", id: 9, method: "notifications/progress", params: {} });
  assert.equal(await idle(d), true);
});

test("a batch frame tracks each element; a batch reply settles each", async () => {
  const d = requestDrain();
  d.read([{ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", id: 2, method: "ping" }]);
  assert.equal(await idle(d), false);
  d.sent([{ jsonrpc: "2.0", id: 1, result: {} }, { jsonrpc: "2.0", id: 2, result: {} }]);
  assert.equal(await idle(d), true);
});

test("a cancelled request still settles", async () => {
  const d = requestDrain();
  d.read({ jsonrpc: "2.0", id: 3, method: "tools/call" });
  d.read({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 3 } });
  assert.equal(await idle(d), true);
});
