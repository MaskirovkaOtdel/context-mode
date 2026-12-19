// B2: a FAIL from a read-only gate (gemini, pi, vscode, zcode settings gates) must not print
// "Fix: context-mode setup" - setup only reads the same host setting, fails identically, and the
// loop repeats. The gate detail already names the user edit. A gate that returns its own fix
// (qwen) keeps that fix line. One file per area (docs/architecture/TEST-LAYOUT.md).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TOOL_ORDER } from "../src/core/contracts/constants.ts";
import { generateManifests } from "../build/manifests.ts";
import { runDoctor, runSetup } from "../src/setup/index.ts";
import { runCommand } from "../src/cli/commands.ts";

// serial: every test spawns a doctor MCP probe with a fixed answer timeout; parallel probes starve each other
describe("B2: doctor never names setup as the fix for a read-only gate FAIL", () => {
  const REPO = path.resolve(import.meta.dirname, "..");

  function stubPkg(pkgDir) {
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(path.join(pkgDir, "server.mjs"), `
import { createInterface } from "node:readline";
const tools = ${JSON.stringify([...TOOL_ORDER])};
createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l);
  if (m.id === undefined) return;
  const result = m.method === "initialize"
    ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "context-mode", version: "2.0.0" } }
    : { tools: tools.map((name) => ({ name, inputSchema: { type: "object" } })) };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n");
});
`);
    writeFileSync(path.join(pkgDir, "hook.mjs"), `let s = ""; process.stdin.on("data", (d) => { s += d; }); process.stdin.on("end", () => { const p = JSON.parse(s); if (!JSON.stringify(p).includes("context-mode-doctor-hook-runs")) return; const t = "deny: run ctx_execute; ctx_search( finds the rest"; process.stderr.write(t + "\\n"); process.stdout.write(JSON.stringify({ decision: "deny", reason: t })); });\n`);
    writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "context-mode", version: "2.0.0" }));
    generateManifests(pkgDir);
    for (const rel of ["skills", path.join("pi", "skills"), path.join("claude-code", "skills")]) {
      for (const k of ["ctx-doctor", "ctx-stats", "ctx-upgrade"]) cpSync(path.join(REPO, "skills", k), path.join(pkgDir, rel, k), { recursive: true });
    }
  }

  function sandbox(t) {
    const root = mkdtempSync(path.join(tmpdir(), "cm-gatefix-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const home = path.join(root, "home");
    const pkgDir = path.join(root, "pkg");
    const bin = path.join(root, "bin");
    mkdirSync(home, { recursive: true });
    mkdirSync(bin, { recursive: true });
    stubPkg(pkgDir);
    return { root, home, pkgDir, bin,
      env: { PATH: [bin, "/usr/bin", "/bin"].join(path.delimiter), HOME: home, USERPROFILE: home, CM_HOOK_OVERHEAD_BUDGET_MS: "60000" } };
  }

  function fakeBin(s, name, nodeScript) {
    const file = path.join(s.bin, name);
    writeFileSync(file, `#!/usr/bin/env node\n${nodeScript}\n`);
    chmodSync(file, 0o755);
    return file;
  }

  const zfile = (home) => path.join(home, ".zcode", "cli", "config.json");

  async function zcodeBadConfig(t) {
    const s = sandbox(t);
    await runSetup({ home: s.home, pkgDir: s.pkgDir, env: s.env, agents: ["zcode"], runId: "z" });
    const doc = JSON.parse(readFileSync(zfile(s.home), "utf8"));
    doc.ui = { locale: "fr-FR" }; // not auto|en-US|zh-CN: zcode drops the whole config, hooks included
    writeFileSync(zfile(s.home), JSON.stringify(doc, null, 2));
    return s;
  }

  test("B2: a read-only gate FAIL (zcode) is marked as not fixable by setup, with no fix line", async (t) => {
    const s = await zcodeBadConfig(t);
    const a = (await runDoctor({ home: s.home, pkgDir: s.pkgDir, env: s.env, agents: ["zcode"] })).agents[0];
    assert.equal(a.status, "FAIL", JSON.stringify(a));
    const reg = a.checks.find((c) => c.name === "hook-registered");
    assert.equal(reg.ok, false, JSON.stringify(a.checks));
    assert.ok(reg.detail.includes("ui.locale"), reg.detail);
    assert.equal(a.fix, undefined, JSON.stringify(a));
    assert.equal(a.noSetupFix, true, JSON.stringify(a));
    assert.equal(reg.noSetupFix, true, JSON.stringify(reg));
  });

  test("B2: the doctor CLI prints no setup Fix line for a read-only gate FAIL", async (t) => {
    const s = await zcodeBadConfig(t);
    const saved = { HOME: process.env.HOME, PATH: process.env.PATH, BUDGET: process.env.CM_HOOK_OVERHEAD_BUDGET_MS };
    process.env.HOME = s.home;
    process.env.PATH = s.env.PATH;
    process.env.CM_HOOK_OVERHEAD_BUDGET_MS = "60000";
    let outText = "";
    let errText = "";
    const so = process.stdout.write.bind(process.stdout);
    const se = process.stderr.write.bind(process.stderr);
    process.stdout.write = (c, ...rest) => { outText += String(c); return so(c, ...rest); };
    process.stderr.write = (c, ...rest) => { errText += String(c); return se(c, ...rest); };
    let code;
    try {
      code = await runCommand("doctor", ["--agents", "zcode"], { pkgDir: s.pkgDir, version: "2.2.22", argv: [] });
    } finally {
      process.stdout.write = so;
      process.stderr.write = se;
      if (saved.HOME === undefined) delete process.env.HOME; else process.env.HOME = saved.HOME;
      if (saved.PATH === undefined) delete process.env.PATH; else process.env.PATH = saved.PATH;
      if (saved.BUDGET === undefined) delete process.env.CM_HOOK_OVERHEAD_BUDGET_MS; else process.env.CM_HOOK_OVERHEAD_BUDGET_MS = saved.BUDGET;
    }
    const printed = outText + errText;
    assert.equal(code, 1, printed);
    assert.ok(printed.includes("FAIL zcode:"), printed);
    assert.ok(printed.includes("ui.locale"), printed);
    assert.ok(!printed.includes("Fix: context-mode setup"), printed);
  });

  test("B2: a gate with its own fix (qwen disableAllHooks) keeps that fix and is not marked no-setup-fix", { skip: process.platform === "win32" && "fake agent binaries are shell scripts" }, async (t) => {
    const s = sandbox(t);
    const list = "\u2713 other (1.0.0)\n Path: /x/other\n Enabled (User): true\n MCP servers:\n  context-mode\n\u2713 context-mode (2.0.0)\n Path: /h/extensions/context-mode\n Source: /x (Type: local)\n Enabled (User): true\n Enabled (Workspace): true\n MCP servers:\n  context-mode\n";
    fakeBin(s, "qwen", `const a = process.argv.slice(2).join(" ");\nif (a === "extensions list") process.stdout.write(${JSON.stringify(list)});\nelse if (a === "extensions link") process.exit(7);`);
    const file = path.join(s.home, ".qwen", "settings.json");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, '{\n  // hooks off\n  "disableAllHooks": true\n}\n');
    const a = (await runDoctor({ home: s.home, pkgDir: s.pkgDir, env: s.env, agents: ["qwen"] })).agents[0];
    assert.equal(a.status, "FAIL", JSON.stringify(a, null, 2));
    assert.equal(a.fix, `set "disableAllHooks" to false in ${file}`, JSON.stringify(a, null, 2));
    assert.notEqual(a.noSetupFix, true, JSON.stringify(a, null, 2));
  });
});
