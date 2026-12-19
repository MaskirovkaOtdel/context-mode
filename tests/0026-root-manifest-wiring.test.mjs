// LI-S1: the repo-root plugin manifests (.claude-plugin/plugin.json, .codex-plugin/mcp.json,
// .codex-plugin/hooks.json) still carried dead v1 wiring - the MCP server pointed at start.mjs
// (a v1 file deleted in v2, on build/check-removed.mjs's removed list) and every Codex hook
// pointed at hooks/codex/<event>.mjs (the exact V1_CODEX_HOOKS_DIR signature setup cleans out
// of user installs). build/main-tree.mjs rewrites the root gemini/qwen manifests from the
// shipped tree on every release but never these three, while dev-version.mjs keeps bumping
// their version fields, so they look maintained. The fix rewires the root manifests to the
// shipped v2 wiring the same way main-tree repoints gemini/qwen: the shipped manifest with
// every bundle name prefixed by plugins/claude-code/ (D-LI-S1-ROOT-WIRING-1).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.join(import.meta.dirname, "..");
const SHIPPED = path.join(ROOT, "plugins", "claude-code");
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

// Mirrors build/main-tree.mjs repoint(): every string naming a shipped bundle gets the
// built-copy folder in front of the bundle name.
const BUNDLES = ["server.mjs", "hook.mjs"];
function repoint(value) {
  if (typeof value === "string") {
    let out = value;
    for (const b of BUNDLES) out = out.split(b).join("plugins/claude-code/" + b);
    return out;
  }
  if (Array.isArray(value)) return value.map(repoint);
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, repoint(v)]));
  return value;
}

const rootClaude = readJson(path.join(ROOT, ".claude-plugin", "plugin.json"));
const shippedClaude = readJson(path.join(SHIPPED, ".claude-plugin", "plugin.json"));
const rootCodexMcp = readJson(path.join(ROOT, ".codex-plugin", "mcp.json"));
const shippedCodexMcp = readJson(path.join(SHIPPED, ".codex-plugin", "mcp.json"));
const rootCodexHooks = readJson(path.join(ROOT, ".codex-plugin", "hooks.json"));
const shippedCodexHooks = readJson(path.join(SHIPPED, ".codex-plugin", "hooks.json"));

describe("root plugin manifests carry the shipped v2 wiring (LI-S1)", () => {
  test("root .claude-plugin/plugin.json MCP server is the shipped server, repointed into plugins/claude-code", () => {
    assert.deepEqual(rootClaude.mcpServers, repoint(shippedClaude.mcpServers));
  });

  test("root .codex-plugin/mcp.json is the shipped Codex MCP manifest, repointed", () => {
    assert.deepEqual(rootCodexMcp, repoint(shippedCodexMcp));
  });

  test("root .codex-plugin/hooks.json is the shipped Codex hooks, repointed", () => {
    assert.deepEqual(rootCodexHooks, repoint(shippedCodexHooks));
  });

  test("no root manifest names a removed v1 target (start.mjs, hooks/codex/)", () => {
    for (const [name, manifest] of [["claude plugin.json", rootClaude], ["codex mcp.json", rootCodexMcp], ["codex hooks.json", rootCodexHooks]]) {
      const text = JSON.stringify(manifest);
      assert.ok(!text.includes("start.mjs"), `${name} still references start.mjs`);
      assert.ok(!text.includes("hooks/codex/"), `${name} still references hooks/codex/`);
    }
  });

  test("every bundle a root manifest names exists on disk under the repo root", () => {
    const refs = [
      ...rootClaude.mcpServers["context-mode"].args.filter((a) => a.endsWith(".mjs")).map((a) => a.replace("${CLAUDE_PLUGIN_ROOT}/", "")),
      ...rootCodexMcp.mcpServers["context-mode"].args.filter((a) => a.endsWith(".mjs")).map((a) => a.replace(/^\.\//, "")),
      ...Object.values(rootCodexHooks.hooks).flatMap((groups) => groups.flatMap((g) => g.hooks.map((h) => h.command.replace(/^node "/, "").replace(/".*$/, "").replace("${PLUGIN_ROOT}/", "")))),
    ];
    assert.ok(refs.length >= 3, `bundle refs found: ${refs.length}`);
    for (const ref of refs) assert.ok(existsSync(path.join(ROOT, ref)), `missing bundle: ${ref}`);
  });
});
