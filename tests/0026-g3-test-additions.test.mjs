// tests/0026-g3-test-additions.test.mjs
// Area: Lane G3 (zero-direct-test modules audit): the two PARTIAL verdicts were test-addition
// recommendations, not bugs - the modules' main paths are covered end to end through their only
// production callers, but specific semantics were asserted nowhere. This file pins them directly:
//   1. handle-query askedWords: rarest-first ordering, the HANDLE_PROMPT_WORDS cap, intent-word
//      exclusion and the alphabetical tie-break were unasserted; every covering test would also
//      pass with a naive "first prompt words found" implementation (G3 section 1).
//   2. omp-import ompImportsUs: the CLAUDE_CONFIG_DIR enabling branch was exercised by no test -
//      deleting it would have kept the suite green while OMP users with that env set got a
//      duplicate server (G3 section 3). Pinned here both directly and in the caller's own terms
//      (a setup run merging disabledServers), plus the yamlTopList edge shapes the audit named:
//      quoted entries, trailing comments, block-form disabledProviders, malformed .claude.json.
// Tests only: no src change. Every test passes on the base commit.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { askedWords } from "../src/core/hooks/handle-query.ts";
import { ompImportFiles, ompImportsUs, yamlTopList } from "../src/core/ops/omp-import.ts";
import { TOOL_ORDER } from "../src/core/contracts/constants.ts";
import { runSetup } from "../src/setup/index.ts";

describe("G3: askedWords picks the prompt words the output holds, rarest first (D-HA-GEMINI-HINT-1)", () => {
  test("rarest-first ordering with the alphabetical tie-break, intent words removed", () => {
    // Text counts: database 1, warning 1, migration 2, fatal 3, timeout 4, error 5.
    // "the"/"log" are intent words and leave the candidate set even though the text holds them.
    const prompt = "please find the fatal error in the database migration log and check the timeout warning";
    const text = "error error error error error fatal fatal fatal timeout timeout timeout timeout migration migration database warning the log log";
    assert.equal(askedWords("the log", prompt, text), "database warning migration");
  });

  test("the result is capped at HANDLE_PROMPT_WORDS (3) words", () => {
    // Five candidates tied at one occurrence each: the cap keeps the first three alphabetically.
    assert.equal(askedWords("", "alpha beta gamma delta epsilon", "epsilon delta gamma beta alpha alpha"), "beta delta epsilon");
  });

  test("no prompt, or no shared word, yields the empty string (the handle line is unchanged)", () => {
    assert.equal(askedWords("", "", "anything at all"), "");
    assert.equal(askedWords("", "zebra qux", "completely different words here"), "");
  });

  test("matching is case-insensitive across prompt, intent and text", () => {
    assert.equal(askedWords("", "Fatal ERROR", "fatal error error"), "fatal error");
  });

  test("a prompt word that is also an intent word never comes back", () => {
    assert.equal(askedWords("error", "error error error", "error error"), "");
  });
});

describe("G3: ompImportsUs - the CLAUDE_CONFIG_DIR branch and the yamlTopList edge shapes (ADR-0026 decision 11)", () => {
  const CLAUDE_JSON_WITH_US = JSON.stringify({ mcpServers: { "context-mode": { command: "node", args: ["server.mjs"] } } });

  function fixture(t, { config, claude } = {}) {
    const root = mkdtempSync(path.join(tmpdir(), "cm-g3-omp-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const home = path.join(root, "home");
    mkdirSync(home, { recursive: true });
    const files = ompImportFiles({}, home);
    mkdirSync(path.dirname(files.config), { recursive: true });
    if (config !== undefined) writeFileSync(files.config, config);
    if (claude !== undefined) writeFileSync(files.claude, claude);
    return files;
  }

  test("CLAUDE_CONFIG_DIR set enables the import with no enabledProviders entry; unset or empty does not", (t) => {
    const files = fixture(t, { claude: CLAUDE_JSON_WITH_US }); // no config.yml at all
    assert.equal(ompImportsUs(files, { CLAUDE_CONFIG_DIR: "/some/claude-dir" }), true);
    assert.equal(ompImportsUs(files, {}), false);
    assert.equal(ompImportsUs(files, { CLAUDE_CONFIG_DIR: "" }), false);
  });

  test("disabledProviders [claude] still wins over CLAUDE_CONFIG_DIR", (t) => {
    const files = fixture(t, { config: "disabledProviders: [claude]\n", claude: CLAUDE_JSON_WITH_US });
    assert.equal(ompImportsUs(files, { CLAUDE_CONFIG_DIR: "/some/claude-dir" }), false);
  });

  test("CLAUDE_CONFIG_DIR alone is not enough: .claude.json must hold a context-mode server", (t) => {
    const env = { CLAUDE_CONFIG_DIR: "/some/claude-dir" };
    assert.equal(ompImportsUs(fixture(t, {}), env), false); // no .claude.json
    assert.equal(ompImportsUs(fixture(t, { claude: JSON.stringify({ mcpServers: {} }) }), env), false);
    assert.equal(ompImportsUs(fixture(t, { claude: JSON.stringify({ mcpServers: { other: {} } }) }), env), false);
    assert.equal(ompImportsUs(fixture(t, { claude: "{ not json" }), env), false); // malformed -> false, never a throw
  });

  test("yamlTopList reads quoted entries and trailing comments in both documented shapes", () => {
    assert.deepEqual(yamlTopList("enabledProviders: ['claude', \"codex\"] # mine\n", "enabledProviders"), ["claude", "codex"]);
    assert.deepEqual(yamlTopList("disabledProviders:\n  - 'claude' # off\n  - codex\n", "disabledProviders"), ["claude", "codex"]);
  });

  test("yamlTopList reads any other shape as an empty list (the conservative direction)", () => {
    assert.deepEqual(yamlTopList("enabledProviders: claude\n", "enabledProviders"), []); // scalar is not a documented shape
    assert.deepEqual(yamlTopList("enabledProviders:\n", "enabledProviders"), []); // empty block
    assert.deepEqual(yamlTopList("theme: dark\n", "enabledProviders"), []); // key absent
  });

  test("block-form disabledProviders wins over an enabled claude, and '*' enables", (t) => {
    const blocked = fixture(t, { config: "enabledProviders: [claude]\ndisabledProviders:\n  - claude\n", claude: CLAUDE_JSON_WITH_US });
    assert.equal(ompImportsUs(blocked, {}), false);
    const starred = fixture(t, { config: "enabledProviders: ['*']\n", claude: CLAUDE_JSON_WITH_US });
    assert.equal(ompImportsUs(starred, {}), true);
  });
});

// The caller's own terms (0019 T25's sandbox, minimal copy): with CLAUDE_CONFIG_DIR set and no
// enabledProviders entry, setup still merges disabledServers; without the env var it writes nothing.
describe("G3: setup merges OMP disabledServers on the CLAUDE_CONFIG_DIR branch alone", () => {
  const CLAUDE_JSON_WITH_US = JSON.stringify({ mcpServers: { "context-mode": { command: "node", args: ["server.mjs"] } } });

  function fakePkg(root) {
    const dir = path.join(root, "pkg");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "server.mjs"), `
import { createInterface } from "node:readline";
const tools = ${JSON.stringify([...TOOL_ORDER])};
const rl = createInterface({ input: process.stdin });
rl.on("line", (l) => {
  const m = JSON.parse(l);
  if (m.id === undefined) return;
  const result = m.method === "initialize"
    ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "context-mode", version: "2.0.0" } }
    : { tools: tools.map((name) => ({ name, inputSchema: { type: "object" } })) };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n");
});
`);
    writeFileSync(path.join(dir, "hook.mjs"), `let s = ""; process.stdin.on("data", (d) => { s += d; }); process.stdin.on("end", () => { const p = JSON.parse(s); if (!JSON.stringify(p).includes("context-mode-doctor-hook-runs")) return; const t = "deny: run ctx_execute; ctx_search( finds the rest"; process.stderr.write(t + "\\n"); process.stdout.write(JSON.stringify({ decision: "deny", reason: t })); });\n`);
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "context-mode", version: "2.0.0" }));
    cpSync(path.join(import.meta.dirname, "..", "skills"), path.join(dir, "skills"), { recursive: true });
    cpSync(path.join(import.meta.dirname, "..", "skills"), path.join(dir, "pi", "skills"), { recursive: true });
    cpSync(path.join(import.meta.dirname, "..", "skills"), path.join(dir, "claude-code", "skills"), { recursive: true });
    return dir;
  }

  function ompSandbox(t) {
    const root = mkdtempSync(path.join(tmpdir(), "cm-g3-setup-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const home = path.join(root, "home");
    mkdirSync(home, { recursive: true });
    const bin = path.join(root, "bin");
    mkdirSync(bin, { recursive: true });
    const state = path.join(root, "omp.state");
    const omp = path.join(bin, "omp");
    writeFileSync(omp, `#!/bin/sh\ncase "$1 $2" in\n  "plugin list") if [ -f "${state}" ]; then echo "context-mode 2.0.0"; fi ;;\n  "plugin install") touch "${state}" ;;\n  "plugin uninstall") rm -f "${state}" ;;\nesac\nexit 0\n`);
    chmodSync(omp, 0o755);
    const agentDir = path.join(home, ".omp", "agent");
    return { root, home, pkgDir: fakePkg(root), agentDir, mcpJson: path.join(agentDir, "mcp.json"),
      env: { PATH: [bin, "/usr/bin", "/bin"].join(path.delimiter), HOME: home, USERPROFILE: home, CM_HOOK_OVERHEAD_BUDGET_MS: "60000" } };
  }

  function put(file, text) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file;
  }

  test("CLAUDE_CONFIG_DIR set, no enabledProviders: setup merges disabledServers; without the env var, no write", { skip: process.platform === "win32" && "fake agent binaries are sh scripts" }, async (t) => {
    const on = ompSandbox(t);
    put(path.join(on.home, ".claude.json"), CLAUDE_JSON_WITH_US); // no config.yml: no enabledProviders entry
    put(on.mcpJson, JSON.stringify({ mcpServers: { x: { command: "x" } }, disabledServers: ["other"] }, null, 2));
    const res = await runSetup({ home: on.home, pkgDir: on.pkgDir, env: { ...on.env, CLAUDE_CONFIG_DIR: path.join(on.home, ".claude") }, agents: ["omp"], runId: "r" });
    assert.equal(res.agents[0].status, "PASS", JSON.stringify(res.agents[0], null, 2));
    assert.deepEqual(JSON.parse(readFileSync(on.mcpJson, "utf8")), { mcpServers: { x: { command: "x" } }, disabledServers: ["other", "context-mode"] });

    const off = ompSandbox(t);
    put(path.join(off.home, ".claude.json"), CLAUDE_JSON_WITH_US);
    await runSetup({ home: off.home, pkgDir: off.pkgDir, env: off.env, agents: ["omp"], runId: "r" });
    assert.equal(existsSync(off.mcpJson), false);
  });
});
