// tests/0026-upgrade-gate-verify.test.mjs
// Area: Loop-F LF-S3 + LF-S4 (CLI `context-mode upgrade`).
// LF-S3: upgrade() ran `npm i -g` before any Node-version gate - setup() and doctor() both refuse on
// nodeTooOld before writing, upgrade did not, so on an old-Node machine the working install was already
// replaced when the gate fired inside the child setup; the replaced version was never recorded either.
// LF-S4: upgrade() never verified the result - it checked only that cli.mjs exists, never read the
// installed version back (bundleVersion), so a silent downgrade from a lagging mirror passed.
// Fix: the same NODE_TOO_OLD gate at the START of upgrade(); the pre-upgrade version is recorded before
// npm runs; after install the version is read back - a downgrade or an unreadable version FAILs naming
// both versions and the previous version as the reinstall target, an unchanged version is reported
// plainly and repair still runs. No automatic rollback (recorded version + honest report only).
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = join(import.meta.dirname, "..");
const PREV = "2.2.22"; // the running / pre-upgrade version (repo package.json at the base commit)
const OLDER = "2.2.21";
const NEWER = "2.2.23";
const SKIP_WIN = process.platform === "win32" && "fake npm is an sh script";

describe("LF-S3/LF-S4 upgrade gate + version readback", () => {
  let root;
  let bundleDir;

  before(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "cm-upgrade-gate-")));
    bundleDir = join(root, "bundle");
    const r = spawnSync(process.execPath, [join(REPO, "build", "build.mjs"), "--out", bundleDir], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  // A sandbox: pkg = the running install (built cli.mjs + package.json at PREV), bin = fake npm,
  // npmroot/context-mode = the global install upgrade replaces (stub cli that logs a repair run).
  function sandbox(t, installVersion) {
    const dir = mkdtempSync(join(root, "sb-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const home = join(dir, "home");
    const bin = join(dir, "bin");
    const pkg = join(dir, "pkg");
    const npmroot = join(dir, "npmroot");
    const installed = join(npmroot, "context-mode");
    for (const d of [home, bin, pkg, installed]) mkdirSync(d, { recursive: true });
    copyFileSync(join(bundleDir, "cli.mjs"), join(pkg, "cli.mjs"));
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "context-mode", version: PREV, type: "module" }));
    writeFileSync(join(installed, "package.json"), JSON.stringify({ name: "context-mode", version: PREV, type: "module" }));
    writeFileSync(join(installed, "cli.mjs"), `import { appendFileSync } from "node:fs";\nappendFileSync(process.env.LOG, "repair " + process.argv.slice(2).join(" ") + "\\n");\n`);
    const npm = `echo "npm $*" >> "$LOG"
if [ "$1" = "root" ]; then echo "$NPMROOT"; exit 0; fi
if [ "$1" = "i" ]; then printf '{"name":"context-mode","version":"%s","type":"module"}' "$INSTALL_VERSION" > "$NPMROOT/context-mode/package.json"; exit 0; fi
exit 0`;
    const npmFile = join(bin, "npm");
    writeFileSync(npmFile, `#!/bin/sh\n${npm}\n`);
    chmodSync(npmFile, 0o755);
    const env = { PATH: [bin, "/usr/bin", "/bin"].join(":"), HOME: home, USERPROFILE: home, NO_COLOR: "1", LOG: join(dir, "calls.log"), NPMROOT: npmroot, INSTALL_VERSION: installVersion };
    return { dir, pkg, env, log: env.LOG };
  }

  function run(s, args, extraEnv = {}) {
    const r = spawnSync(process.execPath, [join(s.pkg, "cli.mjs"), ...args], { encoding: "utf8", timeout: 120_000, env: { ...s.env, ...extraEnv } });
    assert.equal(r.error, undefined, `upgrade did not finish: ${r.error}`);
    return r;
  }

  test("old Node: upgrade refuses with the NODE_TOO_OLD line before npm is ever spawned", { skip: SKIP_WIN, timeout: 120_000 }, (t) => {
    const s = sandbox(t, NEWER);
    const pre = join(s.dir, "oldnode.cjs");
    writeFileSync(pre, "Object.defineProperty(process, 'version', { value: 'v22.19.0' });");
    const r = run(s, ["upgrade", "--yes"], { NODE_OPTIONS: `--require ${pre}` });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.equal(r.stderr, `context-mode: Context Mode needs Node 24.15.0 or newer; you have v22.19.0 (${process.execPath}). Fix: nvm install 24, or install it from https://nodejs.org; put it first on PATH, then restart the agent.\n`);
    assert.ok(!existsSync(s.log), "npm must not be spawned at all on an old Node");
  });

  test("downgrade readback: a mirror serving an older version FAILs, names both versions and the reinstall target, and repair never runs", { skip: SKIP_WIN, timeout: 120_000 }, (t) => {
    const s = sandbox(t, OLDER);
    const r = run(s, ["upgrade", "--yes"]);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, new RegExp(OLDER.replaceAll(".", "\\.")));
    assert.match(r.stderr, new RegExp(PREV.replaceAll(".", "\\.")));
    assert.match(r.stderr, new RegExp(`npm i -g context-mode@${PREV.replaceAll(".", "\\.")}`));
    assert.ok(!readFileSync(s.log, "utf8").includes("repair"), "the downgraded install must not run setup --repair");
  });

  test("no advance: an unchanged version is reported plainly naming both versions, repair still runs", { skip: SKIP_WIN, timeout: 120_000 }, (t) => {
    const s = sandbox(t, PREV);
    const r = run(s, ["upgrade", "--yes"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout + r.stderr, /did not advance/);
    assert.match(r.stdout + r.stderr, new RegExp(PREV.replaceAll(".", "\\.")));
    assert.ok(readFileSync(s.log, "utf8").includes("repair"), "an already-current install still gets its repair run");
  });

  test("advance: a newer installed version is named with the previous one and repair runs", { skip: SKIP_WIN, timeout: 120_000 }, (t) => {
    const s = sandbox(t, NEWER);
    const r = run(s, ["upgrade", "--yes"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout + r.stderr, new RegExp(NEWER.replaceAll(".", "\\.")));
    assert.match(r.stdout + r.stderr, new RegExp(PREV.replaceAll(".", "\\.")));
    assert.ok(readFileSync(s.log, "utf8").includes("repair"));
  });
});
