// LJ-2: setup read Gemini/Qwen settings.json with strict JSON.parse (planHookFile in
// src/setup/engine.ts) while the same hosts' gates read the same files as JSONC
// (gemini-gate.ts / qwen-gate.ts via parseHostConfig(..., "jsonc")). A comment-bearing,
// host-valid settings.json made setup FAIL with "does not parse" and the promised v1
// hook cleanup (mode "drop") never ran. The fix reads those hook files with the shared
// host-config parser in the host's own format (D-LJ2-JSONC-1).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TOOL_ORDER } from "../src/core/contracts/constants.ts";
import { runSetup } from "../src/setup/index.ts";
import { parseHostConfig } from "../src/core/ops/host-config.ts";

const SKIP_SH = { skip: process.platform === "win32" && "fake agent binaries are sh scripts" };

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

function fakeBin(root, name, script) {
  const dir = path.join(root, "bin");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  writeFileSync(file, `#!/bin/sh\n${script}\n`);
  chmodSync(file, 0o755);
  return dir;
}

function sandbox(t) {
  const root = mkdtempSync(path.join(tmpdir(), "cm-jsonc-settings-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  mkdirSync(home, { recursive: true });
  const bin = path.join(root, "bin");
  mkdirSync(bin, { recursive: true });
  return { root, home, bin, pkgDir: fakePkg(root),
    env: { PATH: [bin, "/usr/bin", "/bin"].join(path.delimiter), HOME: home, USERPROFILE: home, CM_HOOK_OVERHEAD_BUDGET_MS: "60000" } };
}

function put(file, text) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

// A host-valid JSONC settings file: line comment, trailing commas, and a v1 hook entry
// setup promises to drop.
const jsoncSettings = (agent) => `{
  // my ${agent} settings - the host reads this file as JSONC
  "theme": "Default",
  "hooks": {
    "PreToolUse": [
      { "hooks": [{ "type": "command", "command": "context-mode hook ${agent} PreToolUse" }] },
    ],
  },
}
`;

describe("LJ-2 setup reads gemini/qwen settings.json as JSONC", () => {
  test("gemini: a commented settings.json no longer FAILs setup; the v1 hook is dropped, comments and other keys survive", SKIP_SH, async (t) => {
    const s = sandbox(t);
    const state = path.join(s.root, "gemini.state");
    fakeBin(s.root, "gemini", `case "$1 $2" in
  "extensions list") if [ -f "${state}" ]; then echo "context-mode (2.0.0)"; fi ;;
  "extensions link") touch "${state}" ;;
esac
exit 0`);
    const settings = put(path.join(s.home, ".gemini", "settings.json"), jsoncSettings("gemini"));
    const res = await runSetup({ home: s.home, pkgDir: s.pkgDir, env: s.env, agents: ["gemini"], runId: "r" });
    assert.equal(res.agents[0].status, "PASS", JSON.stringify(res.agents[0], null, 2));
    const after = readFileSync(settings, "utf8");
    assert.equal(after.includes("context-mode hook"), false, "setup dropped the v1 hook");
    assert.ok(after.includes("// my gemini settings"), "the comment survives the edit");
    assert.ok(after.includes('"theme": "Default"'), "unrelated keys survive the edit");
    const doc = parseHostConfig("gemini", settings, after, "jsonc");
    assert.equal(JSON.stringify(doc.hooks ?? {}).includes("context-mode hook"), false);
  });

  test("qwen: a commented settings.json no longer FAILs setup; the v1 hook is dropped", SKIP_SH, async (t) => {
    const s = sandbox(t);
    const state = path.join(s.root, "qwen.state");
    fakeBin(s.root, "qwen", `case "$1 $2" in
  "extensions list") if [ -f "${state}" ]; then echo "context-mode (2.0.0)"; fi ;;
  "extensions link") read a; touch "${state}" ;;
esac
exit 0`);
    const settings = put(path.join(s.home, ".qwen", "settings.json"), jsoncSettings("qwen"));
    const res = await runSetup({ home: s.home, pkgDir: s.pkgDir, env: s.env, agents: ["qwen"], runId: "r" });
    assert.equal(res.agents[0].status, "PASS", JSON.stringify(res.agents[0], null, 2));
    const after = readFileSync(settings, "utf8");
    assert.equal(after.includes("context-mode hook"), false, "setup dropped the v1 hook");
    assert.ok(after.includes("// my qwen settings"), "the comment survives the edit");
  });

  test("gemini: a settings.json that is invalid even as JSONC still FAILs with does-not-parse", SKIP_SH, async (t) => {
    const s = sandbox(t);
    const state = path.join(s.root, "gemini.state");
    fakeBin(s.root, "gemini", `case "$1 $2" in
  "extensions list") if [ -f "${state}" ]; then echo "context-mode (2.0.0)"; fi ;;
  "extensions link") touch "${state}" ;;
esac
exit 0`);
    put(path.join(s.home, ".gemini", "settings.json"), `{\n  "hooks": {\n`);
    const res = await runSetup({ home: s.home, pkgDir: s.pkgDir, env: s.env, agents: ["gemini"], runId: "r" });
    assert.notEqual(res.agents[0].status, "PASS", JSON.stringify(res.agents[0], null, 2));
    assert.match(JSON.stringify(res.agents[0]), /does not parse/);
  });
});
