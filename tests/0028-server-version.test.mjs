// LH-6: ownVersion() reads the installed version from the bundle's package.json (the D1 source),
// so the MCP serverInfo can carry it instead of the literal "dev".
// Run: node --test tests/0028-server-version.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const probe = (bundleDir) => {
  const script = join(mkdtempSync(join(tmpdir(), "cm-ver-")), "probe.mts");
  writeFileSync(script, `
    process.argv[1] = ${JSON.stringify(join(bundleDir, "server.mjs"))};
    const { ownVersion } = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "src/core/ops/bundle-dir.ts")).href)});
    console.log(JSON.stringify(ownVersion() ?? null));
  `);
  return JSON.parse(execFileSync(process.execPath, [script], { encoding: "utf8" }).trim());
};

test("a bundle dir with a versioned package.json yields that version; without one, undefined", () => {
  const withVer = mkdtempSync(join(tmpdir(), "cm-bundle-"));
  writeFileSync(join(withVer, "server.mjs"), "");
  writeFileSync(join(withVer, "package.json"), JSON.stringify({ name: "context-mode", version: "9.9.9" }));
  assert.equal(probe(withVer), "9.9.9");
  const noVer = mkdtempSync(join(tmpdir(), "cm-bundle-"));
  writeFileSync(join(noVer, "server.mjs"), "");
  writeFileSync(join(noVer, "package.json"), JSON.stringify({ name: "context-mode" }));
  assert.equal(probe(noVer), null);
});
