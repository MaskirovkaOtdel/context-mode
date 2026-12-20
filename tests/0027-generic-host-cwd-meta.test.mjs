// #1567: workspaceFromMeta() in src/entries/server.ts read ONLY the Codex key
// _meta["codex/sandbox-state-meta"].sandboxCwd. A host that keeps ONE shared server
// child for many projects (DeepSeek Harness, dsh: one stdio child for the whole app
// process) therefore collapses every project onto the child's spawn directory.
// DSH already sends its per-call working dir on every tools/call as the plain string
// _meta["dsh/cwd"] (@deepseek-ai/dsh-mcp-client, per the #1567 report; the reporter
// runs a vendored patch that prefers it) - the channel exists, the server ignored it.
// Fix (D-1567-GENERIC-CWD-1): workspaceFromMeta also honours _meta["dsh/cwd"],
// preferred over the Codex branch (the reporter's patched order: a host that sends
// an explicit per-call cwd means it for this call), with the same normalisation as
// the Codex value (plain path as-is, file: URL decoded, empty/non-string ignored).
// The Codex branch is byte-identical. A neutral key (the issue's "or a neutral
// host/cwd") is NOT implemented: no host sends one today - that naming is the
// maintainer's call on the needs-info thread, not something to invent fork-side.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { workspaceCwdOf } from "../src/entries/server.ts";

const SANDBOX_META = "codex/sandbox-state-meta";
const DSH_CWD = "dsh/cwd";
const SPAWN = "/spawn/dir";

describe("#1567 generic host cwd in _meta (dsh/cwd)", () => {
  test("a plain dsh/cwd names the workspace when no Codex key is sent", () => {
    assert.equal(workspaceCwdOf({ [DSH_CWD]: "/dsh/project" }, SPAWN, undefined), "/dsh/project");
  });

  test("dsh/cwd is preferred over the Codex sandbox-state workspace", () => {
    const meta = { [DSH_CWD]: "/dsh/project", [SANDBOX_META]: { sandboxCwd: "/codex/project" } };
    assert.equal(workspaceCwdOf(meta, SPAWN, undefined), "/dsh/project");
  });

  test("a file: URL dsh/cwd is decoded like the Codex value", () => {
    const meta = { [DSH_CWD]: pathToFileURL("/dsh/project dir").href };
    assert.equal(workspaceCwdOf(meta, SPAWN, undefined), "/dsh/project dir");
  });

  test("an empty dsh/cwd falls through to the Codex workspace", () => {
    const meta = { [DSH_CWD]: "", [SANDBOX_META]: { sandboxCwd: "/codex/project" } };
    assert.equal(workspaceCwdOf(meta, SPAWN, undefined), "/codex/project");
  });

  test("a non-string dsh/cwd is ignored, not coerced", () => {
    assert.equal(workspaceCwdOf({ [DSH_CWD]: 42 }, SPAWN, undefined), SPAWN);
    assert.equal(workspaceCwdOf({ [DSH_CWD]: { cwd: "/dsh/project" } }, SPAWN, undefined), SPAWN);
  });

  test("an undecodable file: URL dsh/cwd falls through to the Codex workspace", () => {
    const meta = { [DSH_CWD]: "file://%", [SANDBOX_META]: { sandboxCwd: "/codex/project" } };
    assert.equal(workspaceCwdOf(meta, SPAWN, undefined), "/codex/project");
  });

  // Regression pins: the Codex behaviour is byte-identical to the base.
  test("codex pin: a plain sandboxCwd is returned as-is", () => {
    assert.equal(workspaceCwdOf({ [SANDBOX_META]: { sandboxCwd: "/codex/project" } }, SPAWN, undefined), "/codex/project");
  });

  test("codex pin: a file: URL sandboxCwd is decoded", () => {
    const meta = { [SANDBOX_META]: { sandboxCwd: pathToFileURL("/codex/project dir").href } };
    assert.equal(workspaceCwdOf(meta, SPAWN, undefined), "/codex/project dir");
  });

  test("codex pin: no host workspace at all falls back to the spawn cwd", () => {
    assert.equal(workspaceCwdOf(undefined, SPAWN, undefined), SPAWN);
    assert.equal(workspaceCwdOf({}, SPAWN, undefined), SPAWN);
    assert.equal(workspaceCwdOf({ [SANDBOX_META]: { sandboxCwd: "" } }, SPAWN, undefined), SPAWN);
  });
});
