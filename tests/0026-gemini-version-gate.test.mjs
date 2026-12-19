// tests/0026-gemini-version-gate.test.mjs
// B4 (Deep Audit Lane B): Gemini version detection fails open to "newest". When the version
// doctor reads is missing or unparseable, hookKeys() picks the 0.28+ key set, so a settings
// file that disables hooks on every older era (tools.enableHooks=false on 0.21-0.27,
// hooks.enabled=false on 0.24-0.25) still gets a PASS-shaped answer - on a pre-0.28 host in
// that state no context-mode hook ever runs. The gate must apply the older eras' explicit
// disables when the version is unknown, while a KNOWN 0.28+ version keeps ignoring them.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { geminiSettingsGate } from "../src/setup/gemini-gate.ts";

function sandbox(t, { user, system } = {}) {
  const root = mkdtempSync(join(tmpdir(), "cm-gemver-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const cwd = join(root, "project");
  mkdirSync(join(home, ".gemini"), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const sysFile = join(root, "system", "settings.json");
  mkdirSync(join(root, "system"), { recursive: true });
  const env = {
    GEMINI_CLI_SYSTEM_SETTINGS_PATH: sysFile,
    GEMINI_CLI_SYSTEM_DEFAULTS_PATH: join(root, "system", "system-defaults.json"),
  };
  if (user !== undefined) writeFileSync(join(home, ".gemini", "settings.json"), JSON.stringify(user));
  if (system !== undefined) writeFileSync(sysFile, JSON.stringify(system));
  return { env, home, cwd };
}

describe("B4: an unreadable Gemini version must not fail open to the newest keys", () => {
  test("version undefined + tools.enableHooks=false -> a line naming tools.enableHooks (0.21-0.27 read it)", (t) => {
    const s = sandbox(t, { user: { tools: { enableHooks: false } } });
    const line = geminiSettingsGate(s.env, s.home, s.cwd, undefined);
    assert.ok(line !== undefined && line.includes("tools.enableHooks"), line);
  });

  test("version undefined + hooks.enabled=false -> a line naming hooks.enabled (0.24-0.25 read it)", (t) => {
    const s = sandbox(t, { user: { hooks: { enabled: false } } });
    const line = geminiSettingsGate(s.env, s.home, s.cwd, undefined);
    assert.ok(line !== undefined && line.includes("hooks.enabled"), line);
  });

  test("an unparseable version string gets the same treatment as a missing one", (t) => {
    const s = sandbox(t, { user: { tools: { enableHooks: false } } });
    const line = geminiSettingsGate(s.env, s.home, s.cwd, "unknown");
    assert.ok(line !== undefined && line.includes("tools.enableHooks"), line);
  });

  test("version undefined + plain settings -> no line (the deliberate newest-keys baseline stays)", (t) => {
    const s = sandbox(t, { user: { theme: "dark", hooksConfig: { enabled: true } } });
    assert.equal(geminiSettingsGate(s.env, s.home, s.cwd, undefined), undefined);
  });

  test("version undefined: the merge winner decides - a system hooks.enabled=true wins over a user false, so no line", (t) => {
    // Gemini merges system above user (gemini-gate.ts header), so the system true is the winning value here.
    const s = sandbox(t, { user: { hooks: { enabled: false } }, system: { hooks: { enabled: true } } });
    assert.equal(geminiSettingsGate(s.env, s.home, s.cwd, undefined), undefined);
  });

  test("a KNOWN 0.28+ version still ignores tools.enableHooks=false (that era does not read the key)", (t) => {
    const s = sandbox(t, { user: { tools: { enableHooks: false } } });
    assert.equal(geminiSettingsGate(s.env, s.home, s.cwd, "0.73.0"), undefined);
  });

  test("a KNOWN 0.24-0.25 version already failed on tools.enableHooks=false before this fix (regression guard)", (t) => {
    const s = sandbox(t, { user: { tools: { enableHooks: false } } });
    const line = geminiSettingsGate(s.env, s.home, s.cwd, "0.25.2");
    assert.ok(line !== undefined && line.includes("tools.enableHooks"), line);
  });
});
