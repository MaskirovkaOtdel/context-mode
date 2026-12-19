// tests/0026-excludetools-parity.test.mjs
// Area: B1 (#1562 claude-code, #1511 copilot-cli, #1503 opencode; new: codex, gemini, qwen, vscode, kiro, zcode):
// contextMode.excludeTools existed only in the Pi family (entries/pi.ts reads Pi settings, adapters/pi.ts copies
// keep). Core dispatch honours result.keep for every host (postReplace), but no other entry ever set it: the
// generic hook entry read no settings and the OpenCode entry read no host config. The fix is one shared reader
// (src/core/policy/exclude-tools.ts) consulted in handleHook for every non-Pi host: the host's own settings
// files, the same contextMode.excludeTools key Pi reads, exact host tool names.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readExcludeTools } from "../src/core/policy/exclude-tools.ts";
import { handleHook } from "../src/core/hooks/dispatch.ts";

describe("B1: contextMode.excludeTools parity outside the Pi family", () => {
  const root = mkdtempSync(join(tmpdir(), "cm-excludetools-"));
  test.after(() => rmSync(root, { recursive: true, force: true }));

  let n = 0;
  function fresh() {
    n += 1;
    const home = join(root, "h" + n, "home");
    const proj = join(root, "h" + n, "proj");
    mkdirSync(home, { recursive: true });
    mkdirSync(proj, { recursive: true });
    return { home, proj, env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH ?? "" } };
  }
  function put(base, segs, text) {
    mkdirSync(join(base, ...segs.slice(0, -1)), { recursive: true });
    writeFileSync(join(base, ...segs), text);
  }
  const SET = (list) => JSON.stringify({ contextMode: { excludeTools: list } });

  test("claude-code: user settings.json and project .claude/settings.json both count", () => {
    const { home, proj, env } = fresh();
    put(home, [".claude", "settings.json"], SET(["Bash"]));
    assert.deepEqual(readExcludeTools(proj, "claude-code", env), ["Bash"]);
    put(proj, [".claude", "settings.local.json"], SET(["Read"]));
    assert.deepEqual(readExcludeTools(proj, "claude-code", env), ["Read", "Bash"]);
  });

  test("gemini and qwen: settings.json under the host dir", () => {
    const { home, proj, env } = fresh();
    put(home, [".gemini", "settings.json"], SET(["run_shell_command"]));
    put(home, [".qwen", "settings.json"], SET(["run_shell_command"]));
    assert.deepEqual(readExcludeTools(proj, "gemini", env), ["run_shell_command"]);
    assert.deepEqual(readExcludeTools(proj, "qwen", env), ["run_shell_command"]);
  });

  test("copilot-cli: settings.json under the copilot dir", () => {
    const { home, proj, env } = fresh();
    put(home, [".copilot", "settings.json"], SET(["bash"]));
    assert.deepEqual(readExcludeTools(proj, "copilot-cli", env), ["bash"]);
  });

  test("zcode: cli/config.json under the zcode dir", () => {
    const { home, proj, env } = fresh();
    put(home, [".zcode", "cli", "config.json"], SET(["Bash"]));
    assert.deepEqual(readExcludeTools(proj, "zcode", env), ["Bash"]);
  });

  test("codex: the [contextMode] table in config.toml", () => {
    const { home, proj, env } = fresh();
    put(home, [".codex", "config.toml"], "model = \"x\"\n\n[contextMode]\nexcludeTools = [\"Bash\", 'Read']\n\n[other]\nexcludeTools = [\"Nope\"]\n");
    assert.deepEqual(readExcludeTools(proj, "codex", env), ["Bash", "Read"]);
  });

  test("vscode: user settings (JSONC, comments and trailing commas) and workspace .vscode/settings.json", () => {
    const { home, proj, env } = fresh();
    put(home, [".config", "Code", "User", "settings.json"], "{\n  // a comment\n  \"contextMode\": { \"excludeTools\": [\"runInTerminal\"], },\n}\n");
    put(proj, [".vscode", "settings.json"], SET(["readFile"]));
    assert.deepEqual(readExcludeTools(proj, "vscode", env), ["readFile", "runInTerminal"]);
  });

  test("kiro: settings/cli.json under the kiro dir", () => {
    const { home, proj, env } = fresh();
    put(home, [".kiro", "settings", "cli.json"], SET(["execute_bash"]));
    assert.deepEqual(readExcludeTools(proj, "kiro", env), ["execute_bash"]);
  });

  test("opencode: opencode.json in the config dir and in the project", () => {
    const { home, proj, env } = fresh();
    put(home, [".config", "opencode", "opencode.json"], SET(["bash"]));
    put(proj, ["opencode.json"], SET(["read"]));
    assert.deepEqual(readExcludeTools(proj, "opencode", env), ["read", "bash"]);
  });

  test("missing, malformed or wrong-shaped values give the empty list (the default replace)", () => {
    const { home, proj, env } = fresh();
    assert.deepEqual(readExcludeTools(proj, "claude-code", env), []);
    put(home, [".claude", "settings.json"], "{ not json");
    assert.deepEqual(readExcludeTools(proj, "claude-code", env), []);
    put(home, [".claude", "settings.json"], JSON.stringify({ contextMode: { excludeTools: "Bash" } }));
    assert.deepEqual(readExcludeTools(proj, "claude-code", env), []);
    put(home, [".claude", "settings.json"], JSON.stringify({ contextMode: { excludeTools: ["Bash", 7, null] } }));
    assert.deepEqual(readExcludeTools(proj, "claude-code", env), ["Bash"]);
  });

  test("pi and omp keep their entry path: the shared reader is not consulted for them", () => {
    const { proj, env } = fresh();
    assert.deepEqual(readExcludeTools(proj, "pi", env), []);
    assert.deepEqual(readExcludeTools(proj, "omp", env), []);
  });

  test("hook integration (claude-code): a listed tool's large result stays whole, an unlisted one is still replaced", async () => {
    const { home, proj, env } = fresh();
    put(home, [".claude", "settings.json"], SET(["Bash"]));
    const big = "x".repeat(23000);
    const payload = (tool) => ({
      hook_event_name: "PostToolUse", session_id: "s-b1", cwd: proj, tool_name: tool,
      tool_input: tool === "Bash" ? { command: "ls" } : { file_path: join(proj, "a.txt") },
      tool_response: big,
    });
    const kept = await handleHook("claude-code", payload("Bash"), { ...env, CLAUDE_PROJECT_DIR: proj });
    assert.equal(kept.stdout, "", "an excludeTools result is never replaced: the hook answers allow (no updatedToolOutput)");
    const replaced = await handleHook("claude-code", payload("Read"), { ...env, CLAUDE_PROJECT_DIR: proj });
    assert.ok(replaced.stdout.includes("updatedToolOutput"), "an unlisted tool over the trigger is still replaced");
  });
});
