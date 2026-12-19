// tests/0026-upgrade-host-commands.test.mjs
// Area: LF-S1 + LF-S2 (Loop-F upgrade-path audit): the update command ctx_upgrade and doctor D1 print for a
// host must be the route that updates the copy that host actually loads, per docs/install/<host>.md.
// - zcode loads a native marketplace plugin (docs/install/zcode.md: Update = `zcode plugins update
//   context-mode@context-mode`); the npm+setup line updates only the standalone CLI and setup writes
//   nothing when the plugin is enabled, so the loaded copy never moved (stale-copy loop).
// - codex binds hook trust to the plugin contents, so docs/install/codex.md requires
//   `context-mode setup --agents codex` after the install AND after each plugin update; the printed
//   marketplace-upgrade-only line left hooks untrusted after an update.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { hostUpdateCommand } from "../src/core/project/config-dir.ts";
import * as C from "../src/core/contracts/constants.ts";

describe("upgrade host commands match the documented update routes (LF-S1/LF-S2)", () => {
  test("zcode: the printed update is the native plugin update, not npm+setup", () => {
    assert.equal(C.UPGRADE_HOST_COMMAND.zcode, "zcode plugins update context-mode@context-mode");
    assert.equal(hostUpdateCommand("zcode", {}, "darwin"), "zcode plugins update context-mode@context-mode");
  });

  test("codex: the printed update ends with the setup run hook trust needs", () => {
    assert.equal(C.UPGRADE_HOST_COMMAND.codex, "codex plugin marketplace upgrade context-mode && context-mode setup --agents codex");
    assert.equal(hostUpdateCommand("codex", {}, "darwin"), "codex plugin marketplace upgrade context-mode && context-mode setup --agents codex");
  });

  test("the other hosts' printed updates are unchanged", () => {
    assert.equal(C.UPGRADE_HOST_COMMAND["claude-code"], "claude plugin marketplace update context-mode && claude plugin update context-mode@context-mode");
    assert.equal(C.UPGRADE_HOST_COMMAND.gemini, "gemini extensions update context-mode");
    assert.equal(C.UPGRADE_HOST_COMMAND.qwen, "qwen extensions update context-mode");
    assert.equal(C.UPGRADE_HOST_COMMAND.pi, "pi update --extensions");
    assert.equal(C.UPGRADE_HOST_COMMAND.omp, "omp plugin upgrade context-mode");
    assert.equal(C.UPGRADE_HOST_COMMAND.opencode, "opencode plugin update");
    assert.equal(hostUpdateCommand("opencode", {}, "darwin", 1), "opencode plugin context-mode --global --force");
    assert.equal(C.UPGRADE_HOST_COMMAND["copilot-cli"], "npm i -g context-mode && context-mode setup --agents copilot-cli");
    assert.equal(C.UPGRADE_HOST_COMMAND.vscode, "npm i -g context-mode && context-mode setup --agents vscode");
    assert.equal(C.UPGRADE_HOST_COMMAND.kiro, "npm i -g context-mode && context-mode setup --agents kiro");
  });
});
