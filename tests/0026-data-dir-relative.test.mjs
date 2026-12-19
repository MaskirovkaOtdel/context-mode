// LJ-1: dataRootOf() resolved a relative $CONTEXT_MODE_DATA_DIR with node:path resolve(),
// which anchors at process.cwd(). The MCP server, the hook and the CLI run with different
// cwds, so one relative value gave each process its own data root - the silent store split
// #1318 created the variable to prevent, reappearing through the variable itself.
// Fix (D-LJ1-DATA-DIR-REL-1): a relative value anchors at the home dir (the passed home,
// else the env's own home), so every process agrees; an absolute value is byte-identical
// to before; a relative value with no home anywhere is a loud error naming the variable,
// never a silent cwd anchor. CLI doctor prints the resolved root while the var is set.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { dataRootOf, dataRootNote, resolveConfigDir } from "../src/core/project/config-dir.ts";
import { hookLogPath } from "../src/core/hooks/fallback.ts";

const HOME = join(tmpdir(), "cm-home-lj1");

describe("LJ-1 relative CONTEXT_MODE_DATA_DIR", () => {
  test("the same env resolves to the same root from two different cwds", (t) => {
    const a = mkdtempSync(join(tmpdir(), "cm-lj1-a-"));
    const b = mkdtempSync(join(tmpdir(), "cm-lj1-b-"));
    t.after(() => { rmSync(a, { recursive: true, force: true }); rmSync(b, { recursive: true, force: true }); });
    const env = { HOME, CONTEXT_MODE_DATA_DIR: "relative-store" };
    const cwd = process.cwd();
    let fromA, fromB;
    try {
      process.chdir(a); fromA = dataRootOf(env, HOME);
      process.chdir(b); fromB = dataRootOf(env, HOME);
    } finally { process.chdir(cwd); }
    assert.equal(fromA, fromB, "server, hook and CLI must agree on one data root");
    assert.equal(fromA, join(HOME, "relative-store"), "a relative value anchors at the home dir");
  });

  test("an absolute value is unchanged, and unset/empty keep ~/.context-mode", () => {
    const abs = join(tmpdir(), "cm-lj1-abs");
    assert.equal(dataRootOf({ HOME, CONTEXT_MODE_DATA_DIR: abs }, HOME), resolve(abs));
    assert.equal(dataRootOf({ HOME }, HOME), join(HOME, ".context-mode"));
    assert.equal(dataRootOf({ HOME, CONTEXT_MODE_DATA_DIR: "" }, HOME), join(HOME, ".context-mode"));
  });

  test("a caller passing no home still anchors at the env home, not the cwd", () => {
    // fallback.ts hookLogPath and resolveConfigDir pass "" for home when the var is set.
    assert.equal(dataRootOf({ HOME, CONTEXT_MODE_DATA_DIR: "rel" }, ""), join(HOME, "rel"));
    assert.equal(hookLogPath({ HOME, CONTEXT_MODE_DATA_DIR: "rel" }), join(HOME, "rel", "hook-errors.log"));
  });

  test("resolveConfigDir creates the home-anchored root, not a cwd one", (t) => {
    const home = mkdtempSync(join(tmpdir(), "cm-lj1-home-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const dir = resolveConfigDir({ HOME: home, CONTEXT_MODE_DATA_DIR: "rel-store" });
    assert.equal(dir, join(home, "rel-store"));
  });

  test("a relative value with no home anywhere is a loud error naming the var", () => {
    assert.throws(
      () => dataRootOf({ CONTEXT_MODE_DATA_DIR: "rel" }, ""),
      (e) => e instanceof Error && e.message.includes("CONTEXT_MODE_DATA_DIR") && e.message.includes("absolute"),
    );
    // The hook's never-throw log path degrades to "" instead of throwing.
    assert.equal(hookLogPath({ CONTEXT_MODE_DATA_DIR: "rel" }), "");
  });

  test("doctor's note names the resolved root only while the var is set", () => {
    assert.equal(dataRootNote({ HOME, CONTEXT_MODE_DATA_DIR: "rel" }, HOME),
      `Data root: ${join(HOME, "rel")} (from CONTEXT_MODE_DATA_DIR)`);
    assert.equal(dataRootNote({ HOME, CONTEXT_MODE_DATA_DIR: join(tmpdir(), "x") }, HOME),
      `Data root: ${join(tmpdir(), "x")} (from CONTEXT_MODE_DATA_DIR)`);
    assert.equal(dataRootNote({ HOME }, HOME), undefined);
    assert.equal(dataRootNote({ HOME, CONTEXT_MODE_DATA_DIR: "" }, HOME), undefined);
  });
});
