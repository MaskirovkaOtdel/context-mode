// tests/0024-weekly-audit.test.mjs: build/check-weekly-audit.mjs - the weekly workflow's
// npm audit must audit a non-empty dependency set. This repo declares zero runtime
// dependencies (the shipped code is bundled devDependencies), so an --omit=dev audit
// audits nothing. Each case runs the real script in a throwaway fixture root.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(REPO, "build", "check-weekly-audit.mjs");

function run(pkg, weeklySteps) {
  const dir = mkdtempSync(path.join(tmpdir(), "check-weekly-audit-"));
  writeFileSync(path.join(dir, "package.json"), JSON.stringify(pkg) + "\n");
  mkdirSync(path.join(dir, ".github", "workflows"), { recursive: true });
  const weekly = ["name: weekly", "jobs:", "  weekly:", "    steps:", ...weeklySteps.map((s) => "      - run: " + s), ""].join("\n");
  writeFileSync(path.join(dir, ".github", "workflows", "weekly.yml"), weekly);
  const r = spawnSync(process.execPath, [SCRIPT], { cwd: dir, encoding: "utf8" });
  rmSync(dir, { recursive: true, force: true });
  return { status: r.status, lines: r.stdout.split("\n").filter((l) => l !== "") };
}

const DEV_ONLY = { devDependencies: { zod: "3.25.76", esbuild: "0.24.0" } };

describe("check-weekly-audit: the weekly npm audit audits a non-empty set", () => {
  test("the shipped defect: --omit=dev with zero runtime dependencies fails", () => {
    const r = run(DEV_ONLY, ["npm install && npm audit --omit=dev --audit-level=high"]);
    assert.equal(r.status, 1);
    assert.equal(r.lines.length, 1);
    assert.match(r.lines[0], /audits zero declared packages/);
  });

  test("a full-tree audit passes on the same package.json", () => {
    const r = run(DEV_ONLY, ["node scripts/ci-install.mjs", "npm audit --audit-level=high"]);
    assert.equal(r.status, 0, r.lines.join("\n"));
    assert.match(r.lines[0], /PASS check-weekly-audit/);
    assert.match(r.lines[0], /2 declared packages \(0 runtime, 2 dev\)/);
  });

  test("--omit=dev is fine when runtime dependencies exist to audit", () => {
    const r = run({ dependencies: { zod: "3.25.76" }, devDependencies: { esbuild: "0.24.0" } }, ["npm audit --omit=dev"]);
    assert.equal(r.status, 0, r.lines.join("\n"));
  });

  test("a weekly workflow with no audit step fails", () => {
    const r = run(DEV_ONLY, ["node scripts/ci-install.mjs"]);
    assert.equal(r.status, 1);
    assert.match(r.lines[0], /no npm audit step/);
  });

  test("the real repo tree passes", () => {
    const r = spawnSync(process.execPath, [SCRIPT], { cwd: REPO, encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout);
    assert.match(r.stdout, /PASS check-weekly-audit/);
  });
});
